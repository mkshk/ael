// Checks an unpacked build from scripts/package.mjs.
//
//   node scripts/check-package.mjs --target linux-x64 [--launch]
//
// 1. The layout: app.asar (and no loose app folder), the engine bundle in resources/engine,
//    pgvector in resources/pgvector.
// 2. app.asar carries no Supabase secret or service_role key (scripts/secret-scan.mjs).
// 3. The Electron fuses match scripts/package.mjs.
// 4. With --launch (only for the machine's own platform and architecture): start the
//    packaged app with an empty data folder, wait until its log says the bundled engine is
//    ready, kill the app hard, and check that the engine exits on its own because its stdin
//    closed. On Linux CI, run it under xvfb-run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { parseCliArgs } from './cli-args.mjs';
import { findSecretKeys } from './secret-scan.mjs';

const appDir = path.resolve(import.meta.dirname, '..');
const release = path.join(appDir, 'release');

const LAYOUT = {
  'linux-x64': { dir: 'linux-unpacked', exe: 'ael', resources: 'resources', host: 'linux-x64' },
  'win-x64': { dir: 'win-unpacked', exe: 'AEL.exe', resources: 'resources', host: 'win32-x64' },
  'mac-x64': { dir: 'mac', exe: 'AEL.app/Contents/MacOS/AEL', resources: 'AEL.app/Contents/Resources', host: 'darwin-x64', bundle: 'AEL.app' },
  'mac-arm64': { dir: 'mac-arm64', exe: 'AEL.app/Contents/MacOS/AEL', resources: 'AEL.app/Contents/Resources', host: 'darwin-arm64', bundle: 'AEL.app' },
};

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
    const ready = await waitFor(() => read().match(/\[engine\] ready: pid (\d+), version (\S+?),/), 120_000);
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

async function main() {
  const usage = `node scripts/check-package.mjs --target <${Object.keys(LAYOUT).join('|')}> [--launch]`;
  const values = parseCliArgs('check-package', usage, {
    target: { type: 'string' },
    launch: { type: 'boolean', default: false },
  });
  const layout = LAYOUT[values.target];
  if (!layout) {
    console.error(`check-package: --target must be one of ${Object.keys(LAYOUT).join(', ')}`);
    console.error(`usage: ${usage}`);
    process.exit(2);
  }
  const root = path.join(release, layout.dir);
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
  const manifestPath = path.join(resources, 'engine', 'BUNDLE.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  check('the engine bundle is in resources/engine', manifest?.target === values.target, manifest ? `${manifest.name} ${manifest.version} ${manifest.target}` : 'missing');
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
    else await launch(exe, layout);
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
