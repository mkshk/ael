// Secrets, the setup state file, Reset, ownership markers, pgvector lookup and the doctor view.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineRequestError } from '../../../src/main/engine/client';
import { ensureOwnedDir, isOwned, OWNED_MARKER, treeSize, writePrivate } from '../../../src/main/setup/fs-util';
import { resolvePgvectorDir } from '../../../src/main/setup/pgvector';
import { cleanupAfterExit, resetFiles, SETTINGS_FILES } from '../../../src/main/setup/reset';
import { commandRunner } from '../../../src/main/setup/run';
import { newPassword, safeStorageCipher, SecretStore, type Cipher } from '../../../src/main/setup/secrets';
import { emptySetup, SetupStateStore, setupPaths } from '../../../src/main/setup/state';
import { toMachine } from '../../../src/main/setup/views';
import { tempDir } from './helpers';

const posix = process.platform !== 'win32';

const xor: Cipher = {
  available: () => true,
  protected: () => true,
  encrypt: (v) => Buffer.from(Buffer.from(v).map((b) => b ^ 0x5a)),
  decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
};

describe('fs-util', () => {
  it('marks only the folders it creates', () => {
    const dir = tempDir();
    const fresh = path.join(dir, 'a', 'b');
    expect(ensureOwnedDir(fresh)).toBe(true);
    expect(isOwned(fresh)).toBe(true);
    const existing = path.join(dir, 'existing');
    fs.mkdirSync(existing);
    expect(ensureOwnedDir(existing)).toBe(false);
    expect(fs.existsSync(path.join(existing, OWNED_MARKER))).toBe(false);
  });

  it('writes owner-only files atomically and measures trees', () => {
    const dir = tempDir();
    const file = path.join(dir, 'f.json');
    writePrivate(file, '12345');
    writePrivate(file, '1234567890');
    expect(fs.readFileSync(file, 'utf8')).toBe('1234567890');
    if (posix) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
    expect(treeSize(dir)).toBe(10);
    expect(treeSize(path.join(dir, 'missing'))).toBe(0);
  });
});

describe('SecretStore', () => {
  it('keeps secrets encrypted in an owner-only file', () => {
    const dir = tempDir();
    const file = path.join(dir, 'settings', 'secrets.json');
    const store = new SecretStore(file, xor);
    expect(store.get('pg')).toBeNull();
    const made = store.getOrCreate('pg');
    expect(made).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.getOrCreate('pg')).toBe(made);
    expect(new SecretStore(file, xor).get('pg')).toBe(made);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(made);
    if (posix) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(store.protected).toBe(true);
  });

  it('falls back to plain text when the OS offers no encryption, and says so', () => {
    const dir = tempDir();
    const plain: Cipher = { ...xor, available: () => false, protected: () => false };
    const store = new SecretStore(path.join(dir, 's.json'), plain);
    store.set('k', 'value-123');
    expect(store.get('k')).toBe('value-123');
    expect(store.protected).toBe(false);
  });

  it('shows every value it reads or saves to its observer, encrypted or not', () => {
    const dir = tempDir();
    const seen: string[] = [];
    const store = new SecretStore(path.join(dir, 's.json'), xor, (value) => seen.push(value));
    store.set('a', 'saved-value-1');
    expect(new SecretStore(path.join(dir, 's.json'), xor, (value) => seen.push(value)).get('a')).toBe('saved-value-1');
    const plain = new SecretStore(path.join(dir, 'p.json'), { ...xor, available: () => false, protected: () => false }, (value) => seen.push(value));
    plain.set('b', 'plain-value-2');
    plain.get('b');
    expect(store.get('missing')).toBeNull();
    expect(seen).toEqual(['saved-value-1', 'saved-value-1', 'plain-value-2', 'plain-value-2']);
  });

  it('reports a damaged file', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 's.json'), '{nope');
    expect(() => new SecretStore(path.join(dir, 's.json'), xor).get('k')).toThrow('damaged');
  });

  it("knows when Electron's safeStorage is not really protected", () => {
    const storage = (backend: string) => ({
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(v),
      decryptString: (b: Buffer) => b.toString(),
      getSelectedStorageBackend: () => backend,
    });
    expect(safeStorageCipher(storage('basic_text'), 'linux').protected()).toBe(false);
    expect(safeStorageCipher(storage('gnome_libsecret'), 'linux').protected()).toBe(true);
    expect(safeStorageCipher(storage('unknown'), 'darwin').protected()).toBe(true);
    expect(newPassword()).not.toBe(newPassword());
  });
});

describe('SetupStateStore', () => {
  it('starts fresh, saves changes, and treats a damaged file as fresh', () => {
    const dir = tempDir();
    const file = path.join(dir, 'settings', 'setup.json');
    const store = new SetupStateStore(file, () => new Date('2026-12-23T00:00:00Z'));
    expect(store.read()).toEqual(emptySetup());
    store.update((s) => {
      s.status = 'incomplete';
      s.roles = { default: 'qwen3:1.7b-q4_K_M' };
    });
    const again = new SetupStateStore(file).read();
    expect(again.status).toBe('incomplete');
    expect(again.updatedAt).toBe('2026-12-23T00:00:00.000Z');
    expect(() => store.update((s) => void (s.ollama.port = 80))).toThrow();
    expect(new SetupStateStore(file).read().ollama.port).toBeNull();

    fs.writeFileSync(file, '{"schema": 2}');
    const damaged: string[] = [];
    expect(new SetupStateStore(file).read((m) => damaged.push(m)).status).toBe('new');
    expect(damaged[0]).toContain('could not be read');
  });

  it('derives every folder from the data root', () => {
    const p = setupPaths('/d');
    expect(p.ollamaRoot('0.40.25')).toBe(path.join('/d', 'bin', 'ollama', '0.40.25'));
    expect(p.postgresRoot('17.12.0', 'pg-root')).toBe(path.join('/d', 'bin', 'postgres', '17.12.0', 'pg-root'));
    expect(p.cluster).toBe(path.join('/d', 'pg', 'data'));
    expect(p.backups('default')).toBe(path.join('/d', 'profiles', 'default', 'backups'));
  });
});

describe('resetFiles', () => {
  function layout() {
    const root = tempDir();
    const dataDir = path.join(root, 'data');
    const t = {
      dataDir,
      settingsDir: path.join(dataDir, 'settings'),
      cacheDir: path.join(dataDir, 'cache'),
      logsDir: path.join(dataDir, 'logs'),
      electronDir: path.join(dataDir, 'settings', 'electron'),
      modelsDir: path.join(dataDir, 'models'),
      updatesCacheDir: path.join(root, 'os-cache', '@aelapp-updater'),
    };
    for (const owned of ['bin', 'pg', 'ollama', 'downloads']) ensureOwnedDir(path.join(dataDir, owned));
    for (const ael of ['profiles/default', 'editor', 'assistant', 'tasks', 'computer/shots', 'mcp']) fs.mkdirSync(path.join(dataDir, ael), { recursive: true });
    fs.mkdirSync(t.electronDir, { recursive: true });
    for (const f of SETTINGS_FILES) fs.writeFileSync(path.join(t.settingsDir, f), '{}');
    fs.mkdirSync(t.logsDir);
    for (const f of ['app.log', 'app.log.1', 'engine.log', 'ollama.log', 'postgres.log', 'computer.log']) fs.writeFileSync(path.join(t.logsDir, f), 'x');
    fs.mkdirSync(t.cacheDir);
    fs.mkdirSync(path.join(t.updatesCacheDir, 'pending'), { recursive: true });
    return { root, t };
  }

  it('removes everything AEL made, and nothing else', () => {
    const { root, t } = layout();
    ensureOwnedDir(t.modelsDir);
    fs.writeFileSync(path.join(t.logsDir, 'ollama-dev.log'), 'the dev Ollama, not AEL');
    fs.mkdirSync(path.join(t.dataDir, 'backups'));
    const unowned = path.join(t.dataDir, 'bin-mine');
    fs.mkdirSync(unowned);
    const result = resetFiles(t);
    expect(fs.readdirSync(t.dataDir).sort()).toEqual(['backups', 'bin-mine', 'logs', 'settings']);
    expect(fs.readdirSync(t.logsDir)).toEqual(['ollama-dev.log']);
    expect(fs.readdirSync(t.settingsDir)).toEqual(['electron']);
    expect(result.kept.sort()).toEqual([path.join(t.dataDir, 'backups'), unowned, t.logsDir].sort());
    expect(result.removed).toContain(t.modelsDir);
    expect(fs.existsSync(t.updatesCacheDir)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('removes a link in a folder it deletes, never what the link points to', () => {
    // a models or profile folder moved to another disk through a link: Reset deletes the link only
    const { root, t } = layout();
    const outside = path.join(root, 'other-disk');
    fs.mkdirSync(path.join(outside, 'models'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'models', 'keep.gguf'), 'not AEL\'s to delete');
    fs.writeFileSync(path.join(outside, 'notes.txt'), 'not AEL\'s either');
    // a junction on Windows (no privilege needed), a symbolic link elsewhere
    fs.symlinkSync(path.join(outside, 'models'), path.join(t.dataDir, 'profiles', 'default', 'linked-models'), 'junction');
    try {
      fs.symlinkSync(path.join(outside, 'notes.txt'), path.join(t.dataDir, 'editor', 'notes.txt'));
    } catch (error) {
      // a file link on Windows needs the right to make one (an administrator or Developer Mode)
      if (process.platform !== 'win32') throw error;
    }
    fs.symlinkSync(outside, path.join(t.cacheDir, 'linked'), 'junction');
    resetFiles(t);
    expect(fs.existsSync(path.join(t.dataDir, 'profiles'))).toBe(false);
    expect(fs.existsSync(path.join(t.dataDir, 'editor'))).toBe(false);
    expect(fs.existsSync(t.cacheDir)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'models', 'keep.gguf'), 'utf8')).toBe('not AEL\'s to delete');
    expect(fs.readFileSync(path.join(outside, 'notes.txt'), 'utf8')).toBe('not AEL\'s either');
  });

  it('knows every file AEL keeps in the settings folder', () => {
    // Each `path.join(paths.settingsDir, '<file>')` in the main process is one Reset must remove.
    const main = fs.readFileSync(path.resolve(import.meta.dirname, '../../../src/main/index.ts'), 'utf8');
    const written = [...main.matchAll(/path\.join\(paths\.settingsDir, '([^']+)'\)/g)].map((m) => m[1]!).filter((name) => name !== 'electron');
    expect(written.length).toBeGreaterThan(5);
    for (const name of written) expect(SETTINGS_FILES, name).toContain(name);
  });

  it('keeps a models folder that was there before AEL used it', () => {
    const { t } = layout();
    fs.mkdirSync(t.modelsDir);
    fs.mkdirSync(path.join(t.modelsDir, 'blobs'));
    fs.mkdirSync(path.join(t.dataDir, 'bin', 'nested'));
    const result = resetFiles(t);
    expect(fs.existsSync(path.join(t.modelsDir, 'blobs'))).toBe(true);
    expect(result.kept).toContain(t.modelsDir);
    expect(fs.existsSync(t.logsDir)).toBe(false); // empty, so it went too
  });

  it('a models folder outside the data folder is listed as kept unless AEL made it', () => {
    const { t } = layout();
    const elsewhere = path.join(tempDir(), 'models');
    fs.mkdirSync(elsewhere);
    expect(resetFiles({ ...t, modelsDir: elsewhere }).kept).toContain(elsewhere);
  });
});

describe('cleanupAfterExit', () => {
  it('hands the Electron profile to a detached shell that waits for the app to exit', () => {
    const calls: { command: string; args: string[]; detached: unknown }[] = [];
    const run = (command: string, args: string[], options: { detached?: boolean }) => {
      calls.push({ command, args, detached: options.detached });
      return { unref: () => {} };
    };
    cleanupAfterExit({ electronDir: '/d/settings/electron', settingsDir: '/d/settings', dataDir: '/d' }, 4242, 'linux', run);
    expect(calls[0]?.command).toBe('/bin/sh');
    expect(calls[0]?.args.slice(3)).toEqual(['4242', '/d/settings/electron', '/d/settings', '/d']);
    expect(calls[0]?.detached).toBe(true);
    cleanupAfterExit({ electronDir: "C:\\it's\\electron", settingsDir: 'C:\\s', dataDir: 'C:\\d' }, 7, 'win32', run);
    // On Windows: PowerShell as a grandchild (cmd's start), so it outlives the app; never detached.
    expect(calls[1]?.command).toBe('cmd.exe');
    expect(calls[1]?.args.slice(0, -1)).toEqual(['/d', '/c', 'start', '""', '/b', 'powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(calls[1]?.detached).toBeUndefined();
    const script = Buffer.from(calls[1]?.args.at(-1) ?? '', 'base64').toString('utf16le');
    expect(script).toContain("'C:\\it''s\\electron'");
    expect(script).toContain('Wait-Process -Id 7');
    // not Remove-Item -Recurse, which in Windows PowerShell 5.1 follows a junction out of the folder
    expect(script).toContain("[System.IO.Directory]::Delete('C:\\it''s\\electron', $true)");
    expect(script).not.toContain('-Recurse');
  });
});

describe('resolvePgvectorDir', () => {
  it('uses only a build for this target, PostgreSQL major and pgvector version', () => {
    const app = tempDir();
    const dir = path.join(app, 'build', 'pgvector');
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { target: 'linux-x64', pgvector: '1.0.0', postgres: '17.12.0', postgres_major: 17, commit: 'c' };
    fs.writeFileSync(path.join(dir, 'PGVECTOR.json'), JSON.stringify(manifest));
    const look = { packaged: false, resourcesPath: '/r', appPath: app, env: {}, target: 'linux-x64', pgvectorVersion: '1.0.0', postgresMajor: 17 };
    expect(resolvePgvectorDir(look)).toBe(dir);
    expect(resolvePgvectorDir({ ...look, target: 'mac-arm64' })).toBeNull();
    expect(resolvePgvectorDir({ ...look, postgresMajor: 18 })).toBeNull();
    expect(resolvePgvectorDir({ ...look, target: null })).toBeNull();
    expect(resolvePgvectorDir({ ...look, packaged: true })).toBeNull();
    expect(resolvePgvectorDir({ ...look, appPath: '/nowhere', env: { AEL_PGVECTOR_DIR: dir } })).toBe(dir);
  });
});

describe('commandRunner', () => {
  it('feeds stdin, collects output and the exit code', async () => {
    const run = commandRunner();
    const result = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout); process.stdin.on("end", () => { console.error("err"); process.exitCode = 3; })'], { input: 'hello', timeoutMs: 20_000 });
    expect(result).toEqual({ code: 3, stdout: 'hello', stderr: 'err\n' });
  });

  it('stops a command that runs too long, and reports one that cannot start', async () => {
    const run = commandRunner();
    const slow = await run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 });
    expect(slow.code).toBeNull();
    expect(slow.stderr).toContain('did not finish');
    const missing = await run(path.join(tempDir(), 'no-such-program'), [], { timeoutMs: 5_000 });
    expect(missing.code).toBeNull();
  });
});

describe('toMachine', () => {
  const raw = {
    schema: 'ael-doctor/1',
    os: { system: 'Linux', name: 'Ubuntu 24.04.5 LTS', version: '24.04', arch: 'x64', wsl: true },
    cpu: { model: 'AMD Ryzen 9 5900HS', cores: 8, threads: 16, avx2: true },
    memory: { total_bytes: 15_600_000_000, available_bytes: 12_000_000_000 },
    disk: { path: '/data', total_bytes: 1e12, free_bytes: 8e11 },
    gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3070 Laptop GPU', vram_bytes: 8_589_934_592, driver: '592.00', cuda: '13.1', usable: true }],
    containers: { docker: { present: true, running: true, version: '29.10.2' }, podman: { present: false, version: null } },
    display: { server: 'wayland', xwayland: true },
    ollama: { binary: null, servers: [{ url: 'http://127.0.0.1:11434', source: 'default', version: '0.40.25', models: [{ name: 'qwen3:1.7b', size_bytes: 1, digest: 'x' }] }], not_probed: [] },
    tier: { id: 'T1', level: 1, accelerator: 'cuda', memory_bytes: 8_589_934_592, reason: 'r', describe: 'NVIDIA with 6–11 GB' },
    warnings: [],
    took_ms: 900,
  };

  it("reshapes the engine's report", () => {
    const m = toMachine(raw);
    expect(m.gpus[0]).toMatchObject({ vendor: 'nvidia', vramBytes: 8_589_934_592, unifiedMemoryBytes: null, metal: null, note: null });
    expect(m.ollama.servers[0]?.models).toEqual(['qwen3:1.7b']);
    expect(m.tier).toEqual({ id: 'T1', accelerator: 'cuda', reason: 'r', describe: 'NVIDIA with 6–11 GB' });
    expect(m.os.translated).toBe(false);
  });

  it('refuses a report it does not understand', () => {
    expect(() => toMachine({ ...raw, schema: 'ael-doctor/2' })).toThrow(EngineRequestError);
    expect(() => toMachine(null)).toThrow(EngineRequestError);
  });
});
