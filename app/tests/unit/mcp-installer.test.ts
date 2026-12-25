// Installing a local MCP server from AEL's list (main/integrations/installer.ts) and the list itself
// (main/integrations/catalog.ts): integrity first, files and folders only, nothing outside the package
// folder, and the old tree replaced only when the new one is complete.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalogEntry, MCP_CATALOG, McpCatalogSchema } from '../../src/main/integrations/catalog';
import { installTree, integrityMatches, InstallError, lockFolder, readTar, REGISTRY, unpackPackage, type BytesFetch, type LockEntry } from '../../src/main/integrations/installer';
import { sri, tar, tgz } from './fixtures/tgz';
import { tempDir } from './setup/helpers';

function registry(files: Record<string, Buffer>): { fetch: BytesFetch; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(url);
      const bytes = files[url];
      if (!bytes) return { status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return { status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer };
    },
  };
}

describe('the archive reader', () => {
  it('reads files and folders, with pax and GNU long names', () => {
    const long = `package/${'d'.repeat(120)}/file.js`;
    const pax = `${String(long.length + 9 + String(long.length + 9).length + 1)} path=${long}\n`;
    const entries = readTar(
      tar([
        { name: 'package/', type: '5', mode: 0o755 },
        { name: 'package/index.js', body: 'x', mode: 0o755 },
        { name: 'PaxHeader', type: 'x', body: pax },
        { name: 'ignored', body: 'pax' },
        { name: '././@LongLink', type: 'L', body: `${long}\0` },
        { name: 'ignored-too', body: 'gnu' },
      ]),
    );
    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['package/', 'dir'],
      ['package/index.js', 'file'],
      [long, 'file'],
      [long, 'file'],
    ]);
    expect(entries[1]?.mode).toBe(0o755);
  });

  it('refuses links and damaged archives', () => {
    expect(() => readTar(tar([{ name: 'package/evil', type: '2' }]))).toThrow(/link or a special file/);
    expect(() => readTar(tar([{ name: 'package/a', body: 'x'.repeat(2000) }]).subarray(0, 1024))).toThrow(/damaged/);
  });

  it('unpacks the package folder, never outside it, with plain modes', () => {
    const dir = tempDir('ael-mcp-unpack-');
    const dest = path.join(dir, 'node_modules', 'pkg');
    unpackPackage(tgz([{ name: 'package/package.json', body: '{}' }, { name: 'package/dist/index.js', body: 'run', mode: 0o4777 }, { name: 'stray.txt', body: 'top level' }]), dest);
    expect(fs.readFileSync(path.join(dest, 'dist', 'index.js'), 'utf8')).toBe('run');
    expect(fs.existsSync(path.join(dir, 'node_modules', 'stray.txt'))).toBe(false);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dest, 'dist', 'index.js')).mode & 0o7777).toBe(0o755);
    expect(() => unpackPackage(tgz([{ name: 'package/../../escape.js', body: 'x' }]), dest)).toThrow(/climbs out/);
    expect(fs.existsSync(path.join(dir, 'escape.js'))).toBe(false);
    expect(() => unpackPackage(Buffer.from('not gzip'), dest)).toThrow(/not a gzip/);
  });
});

describe('integrity and lock paths', () => {
  it('compares SHA-512 as npm writes it', () => {
    const bytes = Buffer.from('hello');
    expect(integrityMatches(bytes, sri(bytes))).toBe(true);
    expect(integrityMatches(bytes, `sha1-abc ${sri(bytes)}`)).toBe(true);
    expect(integrityMatches(bytes, sri(Buffer.from('other')))).toBe(false);
    expect(integrityMatches(bytes, 'sha1-abc')).toBe(false);
  });

  it('accepts node_modules paths only', () => {
    expect(lockFolder('node_modules/@scope/pkg/node_modules/dep')).toBe(path.join('node_modules', '@scope', 'pkg', 'node_modules', 'dep'));
    for (const bad of ['lib/pkg', 'node_modules/../x', 'node_modules//x', 'node_modules/a\\b']) expect(() => lockFolder(bad), bad).toThrow(InstallError);
  });
});

describe('installing a tree', () => {
  const a = tgz([{ name: 'package/package.json', body: '{"name":"a"}' }, { name: 'package/dist/index.js', body: 'a', mode: 0o755 }]);
  const b = tgz([{ name: 'package/package.json', body: '{"name":"b"}' }]);
  const lock: LockEntry[] = [
    { path: 'node_modules/a', version: '1.0.0', resolved: `${REGISTRY}a/-/a-1.0.0.tgz`, integrity: sri(a) },
    { path: 'node_modules/a/node_modules/b', version: '2.0.0', resolved: `${REGISTRY}b/-/b-2.0.0.tgz`, integrity: sri(b) },
  ];

  it('downloads, checks and unpacks every package, then replaces the old tree', async () => {
    const dir = tempDir('ael-mcp-tree-');
    fs.mkdirSync(path.join(dir, 'node_modules', 'old'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory.jsonl'), 'kept');
    const { fetch, asked } = registry({ [lock[0]!.resolved]: a, [lock[1]!.resolved]: b });
    const progress: number[] = [];
    await installTree({ dir, lock, fetch, onProgress: (done) => progress.push(done) });
    expect(asked).toEqual(lock.map((l) => l.resolved));
    expect(progress).toEqual([1, 2]);
    expect(fs.readFileSync(path.join(dir, 'node_modules', 'a', 'dist', 'index.js'), 'utf8')).toBe('a');
    expect(fs.existsSync(path.join(dir, 'node_modules', 'a', 'node_modules', 'b', 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'node_modules', 'old'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'memory.jsonl'), 'utf8')).toBe('kept');
    expect(fs.readdirSync(dir).sort()).toEqual(['memory.jsonl', 'node_modules']);
  });

  it('installs nothing when a package does not match the list, or does not come from the registry', async () => {
    const dir = tempDir('ael-mcp-tree-');
    fs.mkdirSync(path.join(dir, 'node_modules', 'old'), { recursive: true });
    const { fetch } = registry({ [lock[0]!.resolved]: a, [lock[1]!.resolved]: a });
    await expect(installTree({ dir, lock, fetch })).rejects.toThrow(/does not match the integrity/);
    expect(fs.readdirSync(dir)).toEqual(['node_modules']);
    expect(fs.existsSync(path.join(dir, 'node_modules', 'old'))).toBe(true);
    await expect(installTree({ dir, lock: [{ ...lock[0]!, resolved: 'https://example.com/a.tgz' }], fetch })).rejects.toThrow(/npm registry/);
    const missing = registry({});
    await expect(installTree({ dir, lock, fetch: missing.fetch })).rejects.toThrow(/answered 404/);
    expect(fs.readdirSync(dir)).toEqual(['node_modules']);
  });
});

describe('AEL’s list of MCP servers', () => {
  it('pins each local server by package, version and a lock that holds it', () => {
    const local = MCP_CATALOG.servers.filter((s) => s.kind === 'local');
    expect(local.map((s) => s.id).sort()).toEqual(['filesystem', 'memory', 'sequential_thinking']);
    for (const s of local) {
      expect(s.lock.find((l) => l.path === `node_modules/${s.package}`)?.version, s.id).toBe(s.version);
      expect(s.size_bytes, s.id).toBeGreaterThan(0);
      for (const l of s.lock) {
        expect(l.resolved.startsWith(REGISTRY), l.path).toBe(true);
        expect(() => lockFolder(l.path)).not.toThrow();
      }
    }
    expect(catalogEntry('filesystem')).toMatchObject({ args: ['{folder}'] });
  });

  it('names remote servers by https address, with the way each signs in', () => {
    const remote = MCP_CATALOG.servers.filter((s) => s.kind === 'remote');
    expect(Object.fromEntries(remote.map((s) => [s.id, s.auth]))).toMatchObject({ linear: 'oauth', notion: 'oauth', github: 'key', deepwiki: 'none' });
    expect(catalogEntry('nope')).toBeUndefined();
  });

  it('refuses a list with a lock that does not hold the package, or repeated ids', () => {
    const local = MCP_CATALOG.servers.find((s) => s.kind === 'local')!;
    const base = { schema: 'ael-mcp-catalog/1', version: 'x', note: 'x' };
    expect(McpCatalogSchema.safeParse({ ...base, servers: [{ ...local, version: '0.0.1' }] }).success).toBe(false);
    expect(McpCatalogSchema.safeParse({ ...base, servers: [local, local] }).success).toBe(false);
    expect(McpCatalogSchema.safeParse({ ...base, servers: [local] }).success).toBe(true);
  });
});
