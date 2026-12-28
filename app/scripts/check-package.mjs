// Checks an unpacked build from scripts/package.mjs, or an installed or extracted copy of it.
//
//   node scripts/check-package.mjs --target linux-x64 [--launch] [--dir DIR]
//
// --dir checks the app in DIR (the folder holding the executable, or AEL.app on macOS) instead of
// release/<target>; scripts/check-installers.mjs uses it on what each installer produces.
//
// 1. The layout: app.asar (and no loose app folder), the engine bundle in resources/engine,
//    the Workspace editor bundle in resources/editor (its Node.js and native parts built for
//    the target's platform and architecture), pgvector in resources/pgvector, the built-in packs
//    in resources/packs, the module manifests (with their files and locks) in resources/modules.
// 2. app.asar carries no Supabase secret or service_role key (scripts/secret-scan.mjs).
// 3. The Electron fuses match scripts/package.mjs.
// 3a. resources/build.json names this target and version; resources/notices holds the third-party
//     notices, the CycloneDX SBOM and Chromium's licence list (scripts/notices.mjs).
// 4. With --launch (only for the machine's own platform and architecture): start the
//    packaged app with an empty data folder, wait until its log says the bundled engine is
//    ready, kill the app hard, and check that the engine exits on its own because its stdin
//    closed. Then start the bundled editor server on its own Node.js as the app does (config
//    over the IPC channel), check its access gate, and check that it exits when the channel
//    closes. On Linux CI, run it under xvfb-run.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { parseCliArgs } from './cli-args.mjs';
import { findSecretKeys } from './secret-scan.mjs';

const appDir = path.resolve(import.meta.dirname, '..');
const release = path.join(appDir, 'release');

const LAYOUT = {
  'linux-x64': { dir: 'linux-unpacked', exe: 'ael', resources: 'resources', host: 'linux-x64', native: 'linux-x64', suffix: '' },
  'win-x64': { dir: 'win-unpacked', exe: 'AEL.exe', resources: 'resources', host: 'win32-x64', native: 'win32-x64', suffix: '.exe' },
  'mac-x64': { dir: 'mac', exe: 'AEL.app/Contents/MacOS/AEL', resources: 'AEL.app/Contents/Resources', host: 'darwin-x64', native: 'darwin-x64', suffix: '', bundle: 'AEL.app' },
  'mac-arm64': { dir: 'mac-arm64', exe: 'AEL.app/Contents/MacOS/AEL', resources: 'AEL.app/Contents/Resources', host: 'darwin-arm64', native: 'darwin-arm64', suffix: '', bundle: 'AEL.app' },
};

/** The platform and architecture a binary (ELF, Mach-O or PE) was built for, as `<platform>-<arch>`. */
function binaryTarget(file) {
  const head = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.readUInt32BE(0) === 0x7f454c46) return { 0x3e: 'linux-x64', 0xb7: 'linux-arm64' }[head.readUInt16LE(18)] ?? 'linux-other';
  if (head.readUInt32LE(0) === 0xfeedfacf) return { 0x01000007: 'darwin-x64', 0x0100000c: 'darwin-arm64' }[head.readUInt32LE(4)] ?? 'darwin-other';
  if (head.readUInt32BE(0) === 0xcafebabe) return 'darwin-universal';
  if (head.readUInt16LE(0) === 0x5a4d) {
    const pe = head.readUInt32LE(0x3c);
    if (pe + 6 <= head.length && head.readUInt32LE(pe) === 0x00004550) return { 0x8664: 'win32-x64', 0xaa64: 'win32-arm64' }[head.readUInt16LE(pe + 4)] ?? 'win32-other';
  }
  return 'unknown';
}

// Must match FUSES in scripts/package.mjs.
const EXPECTED = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
};

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`[check] ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitFor(predicate, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await sleep(250);
  }
  return predicate();
}

async function launch(exe, layout) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-package-check-'));
  const logFile = path.join(dataDir, 'logs', 'app.log');
  const env = { ...process.env, AEL_DATA_DIR: dataDir };
  delete env.AEL_ENGINE_COMMAND;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(exe, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  app.stdout.on('data', (chunk) => (output += chunk));
  app.stderr.on('data', (chunk) => (output += chunk));
  const read = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
  try {
    // A build with sign-in (the release; supabase/SETUP.md) starts no engine until someone signs in.
    const first = await waitFor(() => read().match(/\[engine\] ready: pid (\d+), version (\S+?),|\[auth\] sign-in with ([^\s,]+)/), 120_000);
    if (first?.[3]) {
      await sleep(5_000);
      const log = read();
      check('the packaged app with sign-in starts and waits for sign-in', app.exitCode === null && app.signalCode === null, `sign-in with ${first[3]}`);
      check('it starts no engine before sign-in', !/\[engine\] starting/.test(log));
      check('the app log holds no token-like secrets', !/[A-Za-z0-9_-]{43}/.test(log.replace(/[^\s]*[\\/][^\s]*/g, '')));
      return;
    }
    const ready = first;
    const log = read();
    check('the packaged app starts the bundled engine', /\[engine\] starting \(bundle\): /.test(log),
      (log.match(/\[engine\] starting \((\w[\w-]*)\)/) ?? [])[1] ?? 'no start line');
    check('the engine reports ready', Boolean(ready), ready ? `pid ${ready[1]}, version ${ready[2]}` : 'no ready line');
    if (!ready) {
      console.log(`--- app.log ---\n${log}\n--- app output ---\n${output.slice(-4000)}`);
      return;
    }
    const enginePid = Number(ready[1]);
    // Kill the app hard (no graceful quit): the engine must notice stdin closing and exit.
    app.kill('SIGKILL');
    const gone = await waitFor(() => !alive(enginePid), 20_000);
    check('the engine exits when the app is killed', gone);
    if (!gone) process.kill(enginePid, 'SIGKILL');
    check('the app log holds no token-like secrets', !/[A-Za-z0-9_-]{43}/.test(read().replace(/[^\s]*[\\/][^\s]*/g, '')));
  } finally {
    if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
    await sleep(500);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function probe(port, headers) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `localhost:${port}`, ...headers }, timeout: 10_000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve(error.message));
  });
}

/** Starts the bundled editor server the way the app does (app/src/main/workspace/server.ts). */
async function launchEditor(editorRoot, layout) {
  const rg = path.join(editorRoot, 'lib', 'backend', 'native', `rg${layout.suffix}`);
  let rgVersion = '';
  try {
    rgVersion = execFileSync(rg, ['--version'], { encoding: 'utf8' }).split('\n')[0];
  } catch (error) {
    rgVersion = error.message;
  }
  check('the editor\'s ripgrep runs', rgVersion.startsWith('ripgrep '), rgVersion);

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-editor-check-'));
  const port = await freePort();
  const token = randomBytes(32).toString('base64url');
  const env = { ...process.env, THEIA_APP_PROJECT_PATH: editorRoot, THEIA_CONFIG_DIR: configDir };
  for (const name of Object.keys(env)) if (/^(NODE_OPTIONS|ELECTRON_|AEL_)/i.test(name)) delete env[name];
  const node = path.join(editorRoot, 'node', `node${layout.suffix}`);
  const started = Date.now();
  const server = spawn(node, [path.join(editorRoot, 'lib', 'backend', 'main.js'), '--hostname=127.0.0.1', `--port=${port}`, `--plugins=local-dir:${path.join(editorRoot, 'plugins')}`], {
    cwd: editorRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  let output = '';
  server.stdout.on('data', (chunk) => (output += chunk));
  server.stderr.on('data', (chunk) => (output += chunk));
  let exited = false;
  server.on('exit', () => (exited = true));
  let ready = null;
  server.on('message', (message) => {
    if (message?.type === 'ael:ready') ready = message;
  });
  try {
    server.send({ type: 'ael:config', token, port, engine: null });
    await waitFor(() => ready || exited, 120_000);
    check('the bundled editor server starts on its own Node.js', ready?.port === port,
      ready ? `ready in ${((Date.now() - started) / 1000).toFixed(1)} s, IPv6 loopback ${ready.ipv6}` : exited ? 'it exited' : 'no ready message');
    if (!ready) {
      console.log(`--- editor server output ---\n${output.slice(-4000)}`);
      return;
    }
    check('the editor server took [::1] as well, or there is none', ready.ipv6 === 'bound' || ready.ipv6 === 'none', ready.ipv6);
    check('the editor serves its page with the access cookie', (await probe(port, { cookie: `ael-workspace=${token}` })) === 200);
    check('the editor refuses a request without the access cookie', (await probe(port, {})) === 401);
    check('the editor refuses another host name', (await probe(port, { host: `attacker.example:${port}`, cookie: `ael-workspace=${token}` })) === 421);
    server.disconnect();
    const gone = await waitFor(() => exited, 20_000);
    check('the editor server exits when its channel to the app closes', gone);
  } finally {
    if (!exited) server.kill('SIGKILL');
    await sleep(500);
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

async function main() {
  const usage = `node scripts/check-package.mjs --target <${Object.keys(LAYOUT).join('|')}> [--launch] [--dir DIR]`;
  const values = parseCliArgs('check-package', usage, {
    target: { type: 'string' },
    launch: { type: 'boolean', default: false },
    dir: { type: 'string' },
  });
  const layout = LAYOUT[values.target];
  if (!layout) {
    console.error(`check-package: --target must be one of ${Object.keys(LAYOUT).join(', ')}`);
    console.error(`usage: ${usage}`);
    process.exit(2);
  }
  const root = values.dir ? path.resolve(values.dir) : path.join(release, layout.dir);
  const resources = path.join(root, layout.resources);
  const exe = path.join(root, layout.exe);
  check('the executable exists', fs.existsSync(exe), path.relative(appDir, exe));
  check('the app is packed in app.asar', fs.existsSync(path.join(resources, 'app.asar')));
  check('there is no loose app folder', !fs.existsSync(path.join(resources, 'app')));
  const asar = path.join(resources, 'app.asar');
  if (fs.existsSync(asar)) {
    const secrets = findSecretKeys(fs.readFileSync(asar).toString('latin1'));
    check('app.asar carries no Supabase secret or service_role key', secrets.length === 0, secrets.join(', '));
  }
  const version = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version;
  const buildPath = path.join(resources, 'build.json');
  const build = fs.existsSync(buildPath) ? JSON.parse(fs.readFileSync(buildPath, 'utf8')) : null;
  check('resources/build.json names this target and version', build?.schema === 'ael-build/1' && build.target === values.target && build.version === version,
    build ? `${build.target} ${build.version}, signing ${JSON.stringify(build.signing)}` : 'missing');
  const noticesDir = path.join(resources, 'notices');
  const noticesFile = path.join(noticesDir, 'THIRD_PARTY_NOTICES.txt');
  const notices = fs.existsSync(noticesFile) ? fs.readFileSync(noticesFile, 'utf8') : '';
  check('the third-party notices are in resources/notices', notices.startsWith(`AEL ${version} for ${values.target}: third-party notices`), notices ? `${Math.round(notices.length / 1024)} KiB` : 'missing');
  let sbom = null;
  try {
    sbom = JSON.parse(fs.readFileSync(path.join(noticesDir, 'sbom.cdx.json'), 'utf8'));
  } catch {
    sbom = null;
  }
  check('the CycloneDX SBOM is in resources/notices', sbom?.bomFormat === 'CycloneDX' && sbom.specVersion === '1.6' && sbom.metadata?.component?.version === version && sbom.components?.length > 100,
    sbom ? `${sbom.components?.length} components` : 'missing or not JSON');
  // electron-builder keeps Electron's LICENSE and Chromium's list beside the program, or in Contents/Resources on macOS.
  const electronLicences = values.target.startsWith('mac-') ? resources : path.dirname(resources);
  check("Electron's licence and Chromium's licence list ship with the app",
    fs.existsSync(path.join(electronLicences, 'LICENSE.electron.txt')) && fs.existsSync(path.join(electronLicences, 'LICENSES.chromium.html')));
  if (values.target.startsWith('linux-')) check('the window icon is in resources', fs.existsSync(path.join(resources, 'icon.png')));
  const packsDir = path.join(resources, 'packs');
  const shipped = fs.existsSync(packsDir) ? fs.readdirSync(packsDir).filter((name) => fs.existsSync(path.join(packsDir, name, 'manifest.json'))).sort() : [];
  const expected = fs.readdirSync(path.join(appDir, '..', 'packs')).filter((name) => fs.existsSync(path.join(appDir, '..', 'packs', name, 'manifest.json'))).sort();
  check('the built-in packs are in resources/packs', shipped.join(',') === expected.join(','), shipped.join(', ') || 'none');
  check('no built-in pack carries a run folder (.ael)', !shipped.some((name) => fs.existsSync(path.join(packsDir, name, '.ael'))));
  const modulesDir = path.join(resources, 'modules');
  const source = path.join(appDir, '..', 'modules');
  const listModules = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'module.json'))).sort() : []);
  const modules = listModules(modulesDir);
  check('the module manifests are in resources/modules', modules.join(',') === listModules(source).join(','), modules.join(', ') || 'none');
  // every file a manifest names (its own files, graphs and every variant's lock) is there, byte for byte
  const missing = [];
  for (const id of modules) {
    const manifest = JSON.parse(fs.readFileSync(path.join(modulesDir, id, 'module.json'), 'utf8'));
    const named = [
      'module.json',
      ...(manifest.files ?? []),
      ...Object.values(manifest.variants ?? {}).flatMap((v) => (v.lock ? [v.lock] : [])), // a language server has none
      ...(manifest.models ?? []).flatMap((m) => Object.values(m.workflows ?? {}).map((w) => w.file)),
    ];
    for (const rel of named) {
      const shippedFile = path.join(modulesDir, id, ...rel.split('/'));
      const sourceFile = path.join(source, id, ...rel.split('/'));
      if (!fs.existsSync(shippedFile) || !fs.readFileSync(shippedFile).equals(fs.readFileSync(sourceFile))) missing.push(`${id}/${rel}`);
    }
  }
  check('each module\'s files and locks are shipped as in the checkout', missing.length === 0, missing.slice(0, 5).join(', '));
  const manifestPath = path.join(resources, 'engine', 'BUNDLE.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  check('the engine bundle is in resources/engine', manifest?.target === values.target, manifest ? `${manifest.name} ${manifest.version} ${manifest.target}` : 'missing');
  const editorRoot = path.join(resources, 'editor');
  const editorPath = path.join(editorRoot, 'EDITOR.json');
  const editor = fs.existsSync(editorPath) ? JSON.parse(fs.readFileSync(editorPath, 'utf8')) : null;
  check('the editor bundle is in resources/editor', editor?.schema === 'ael-editor-bundle/1' && editor?.target === values.target,
    editor ? `Theia ${editor.theia}, Node.js ${editor.node}, ${editor.target}` : 'missing');
  if (editor) {
    check('the editor server is there', fs.existsSync(path.join(editorRoot, 'lib', 'backend', 'main.js')) && fs.existsSync(path.join(editorRoot, 'lib', 'frontend', 'index.html')));
    const plugins = path.join(editorRoot, 'plugins');
    const count = fs.existsSync(plugins) ? fs.readdirSync(plugins).filter((d) => fs.existsSync(path.join(plugins, d, 'extension', 'package.json'))).length : 0;
    check('the built-in extensions are there', count === editor.plugins?.count, `${count} of ${editor.plugins?.count}`);
    const binaries = [
      `node/node${layout.suffix}`,
      `lib/backend/native/rg${layout.suffix}`,
      'lib/backend/native/watcher.node',
      // node-pty: ConPTY on Windows (its own conpty.dll and OpenConsole.exe), a pty elsewhere.
      ...(layout.native.startsWith('win32')
        ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe'].map((f) => `lib/prebuilds/${layout.native}/${f}`)
        : [`lib/prebuilds/${layout.native}/pty.node`]),
      ...(layout.native.startsWith('darwin') ? [`lib/prebuilds/${layout.native}/spawn-helper`] : []),
    ];
    for (const relative of binaries) {
      const file = path.join(editorRoot, ...relative.split('/'));
      const built = fs.existsSync(file) ? binaryTarget(file) : 'missing';
      check(`editor ${relative} is built for ${layout.native}`, built === layout.native, built);
    }
    check('the editor carries the licences of what it ships', ['theia-LICENSE-EPL', 'theia-NOTICE.md', 'monaco-editor-core.txt', 'node-pty.txt', 'parcel-watcher.txt', 'ripgrep.txt'].every((f) =>
      fs.existsSync(path.join(editorRoot, 'licences', f))) && fs.existsSync(path.join(editorRoot, 'node', 'LICENSE')));
  }
  const pgvectorPath = path.join(resources, 'pgvector', 'PGVECTOR.json');
  const pgvector = fs.existsSync(pgvectorPath) ? JSON.parse(fs.readFileSync(pgvectorPath, 'utf8')) : null;
  check('pgvector for setup is in resources/pgvector', pgvector?.target === values.target,
    pgvector ? `pgvector ${pgvector.pgvector} for PostgreSQL ${pgvector.postgres}, ${pgvector.target}` : 'missing');

  const wire = await getCurrentFuseWire(layout.bundle ? path.join(root, layout.bundle) : exe);
  for (const [option, enabled] of Object.entries(EXPECTED)) {
    const state = wire[option];
    const want = enabled ? FuseState.ENABLE : FuseState.DISABLE;
    check(`fuse ${FuseV1Options[option]} is ${enabled ? 'on' : 'off'}`, state === want, `state ${JSON.stringify(state)}`);
  }

  if (values.launch) {
    const host = `${process.platform}-${process.arch}`;
    if (host !== layout.host) check(`--launch needs a ${layout.host} machine`, false, `this is ${host}`);
    else {
      await launch(exe, layout);
      if (editor) await launchEditor(editorRoot, layout);
    }
  }

  if (failures) {
    console.error(`[check] ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('[check] all package checks passed');
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exit(1);
});
