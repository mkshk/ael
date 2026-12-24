// Assembles the Workspace editor bundle for one target: the folder the desktop app ships in
// resources/editor and starts the editor server from (docs/desktop-app.md, "Workspace").
//
//   node scripts/bundle.mjs --target <linux-x64|win-x64|mac-x64|mac-arm64> [--out DIR] [--offline]
//
// Run `pnpm build` and `pnpm plugins` first. The bundle holds:
//   package.json  the application's name, version and Theia settings (no dependencies)
//   lib/          the built frontend and backend, with the target's native parts:
//                 lib/prebuilds/<platform>-<arch>/ (node-pty), lib/backend/native/watcher.node
//                 (@parcel/watcher) and lib/backend/native/rg (ripgrep)
//   plugins/      the built-in VS Code extensions (plugins.json)
//   node/         the Node.js binary that runs the editor server (node.json) and its licence
//   licences/     the licences of Theia (licences/ here), Monaco, node-pty, @parcel/watcher and ripgrep
//   EDITOR.json   what is inside, for the app and for scripts/check-package.mjs
//
// The native packages for other targets are fetched from the npm registry and checked against
// the integrity pnpm-lock.yaml records, so any machine can assemble any target. Downloads are
// cached under .cache/editor-bundle.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { cached, cacheRoot, hashFile, repoRoot, tar, unzip, workspaceDir } from './common.mjs';

const TARGETS = {
  'linux-x64': { platform: 'linux', arch: 'x64', watcher: 'linux-x64-glibc', exe: '' },
  'win-x64': { platform: 'win32', arch: 'x64', watcher: 'win32-x64', exe: '.exe' },
  'mac-x64': { platform: 'darwin', arch: 'x64', watcher: 'darwin-x64', exe: '' },
  'mac-arm64': { platform: 'darwin', arch: 'arm64', watcher: 'darwin-arm64', exe: '' },
};

function fail(message) {
  console.error(`bundle: ${message}`);
  process.exit(1);
}

const { values } = parseArgs({
  options: { target: { type: 'string' }, out: { type: 'string' }, offline: { type: 'boolean', default: false } },
  strict: true,
});
const target = values.target;
if (!target || !(target in TARGETS)) fail(`--target must be one of ${Object.keys(TARGETS).join(', ')}`);
const spec = TARGETS[target];
const out = path.resolve(values.out ?? path.join(repoRoot, 'app', 'build', 'editor'));
const offline = values.offline;
const cacheDir = path.join(cacheRoot, 'editor-bundle');

const pkg = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'package.json'), 'utf8'));
const nodePins = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'node.json'), 'utf8'));
const pluginPins = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'plugins.json'), 'utf8'));
// A Windows checkout may have CRLF line endings (git's autocrlf): the lookups below expect LF.
const lockfile = fs.readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8').replace(/\r\n/g, '\n');
const lib = path.join(workspaceDir, 'lib');
const plugins = path.join(workspaceDir, 'plugins');
if (!fs.existsSync(path.join(lib, 'backend', 'main.js'))) fail('run `pnpm build` in editor/workspace first');
for (const plugin of pluginPins.plugins) {
  if (!fs.existsSync(path.join(plugins, plugin.id, 'extension', 'package.json'))) fail(`plugin ${plugin.id} is missing: run \`pnpm plugins\` first`);
}

/** Where pnpm installed `name` for the workspace package (a symlink into node_modules/.pnpm). */
function installed(name) {
  return fs.realpathSync(path.join(workspaceDir, 'node_modules', ...name.split('/')));
}

/** Downloads `name@version` from the npm registry, checks it against the lockfile, unpacks it. */
async function npmPackage(name, version) {
  const entry = lockfile.match(new RegExp(`\\n  '${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}@${version}':\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`));
  if (!entry) fail(`pnpm-lock.yaml has no integrity for ${name}@${version}`);
  const integrity = entry[1].slice('sha512-'.length);
  const base = name.split('/').pop();
  const { file } = await cached({
    dir: path.join(cacheDir, 'npm'),
    name: `${base}-${version}.tgz`,
    url: `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`,
    check: (f) => hashFile(f, 'sha512', 'base64') === integrity,
    offline,
  });
  const dir = path.join(cacheDir, 'unpacked', `${base}-${version}`);
  if (!fs.existsSync(path.join(dir, 'package', 'package.json'))) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    tar(['-xzf', file, '-C', dir]);
  }
  return path.join(dir, 'package');
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

async function nodeRuntime() {
  const archive = nodePins.archives[target];
  const { file } = await cached({
    dir: path.join(cacheDir, 'node'),
    name: archive.asset,
    url: `https://nodejs.org/dist/v${nodePins.version}/${archive.asset}`,
    check: (f) => fs.statSync(f).size === archive.size_bytes && hashFile(f) === archive.sha256,
    offline,
  });
  const top = archive.asset.replace(/\.(tar\.gz|zip)$/, '');
  const dest = path.join(out, 'node');
  fs.mkdirSync(dest, { recursive: true });
  if (archive.format === 'zip') {
    const wanted = { [`${top}/node.exe`]: 'node.exe', [`${top}/LICENSE`]: 'LICENSE' };
    await unzip(file, dest, (name) => wanted[name] ?? null);
  } else {
    const tmp = fs.mkdtempSync(path.join(cacheDir, 'node-x-'));
    try {
      tar(['-xzf', file, '-C', tmp, `${top}/bin/node`, `${top}/LICENSE`]);
      fs.copyFileSync(path.join(tmp, top, 'bin', 'node'), path.join(dest, 'node'));
      fs.chmodSync(path.join(dest, 'node'), 0o755);
      fs.copyFileSync(path.join(tmp, top, 'LICENSE'), path.join(dest, 'LICENSE'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  for (const f of [`node${spec.exe}`, 'LICENSE']) {
    if (!fs.existsSync(path.join(dest, f))) fail(`${archive.asset} has no ${f}`);
  }
}

async function nativeParts() {
  const backend = path.join(out, 'lib', 'backend');
  // node-pty ships N-API prebuilds for every platform; keep only the target's, without debug symbols.
  const pty = installed('node-pty');
  const ptyPrebuilds = path.join(out, 'lib', 'prebuilds');
  fs.rmSync(ptyPrebuilds, { recursive: true, force: true });
  copy(path.join(pty, 'prebuilds', `${spec.platform}-${spec.arch}`), path.join(ptyPrebuilds, `${spec.platform}-${spec.arch}`));
  for (const f of fs.readdirSync(path.join(ptyPrebuilds, `${spec.platform}-${spec.arch}`))) {
    if (f.endsWith('.pdb')) fs.rmSync(path.join(ptyPrebuilds, `${spec.platform}-${spec.arch}`, f));
  }
  if (spec.platform === 'darwin') fs.chmodSync(path.join(ptyPrebuilds, `${spec.platform}-${spec.arch}`, 'spawn-helper'), 0o755);

  const watcherName = `@parcel/watcher-${spec.watcher}`;
  const watcher = await npmPackage(watcherName, pkg.optionalDependencies[watcherName]);
  fs.copyFileSync(path.join(watcher, 'watcher.node'), path.join(backend, 'native', 'watcher.node'));

  const rgName = `@vscode/ripgrep-${spec.platform}-${spec.arch}`;
  const rg = await npmPackage(rgName, pkg.optionalDependencies[rgName]);
  for (const f of fs.readdirSync(path.join(backend, 'native'))) {
    if (/^rg(\.exe)?$/.test(f)) fs.rmSync(path.join(backend, 'native', f));
  }
  fs.copyFileSync(path.join(rg, 'bin', `rg${spec.exe}`), path.join(backend, 'native', `rg${spec.exe}`));
  fs.chmodSync(path.join(backend, 'native', `rg${spec.exe}`), 0o755);

  const licences = path.join(out, 'licences');
  fs.mkdirSync(licences, { recursive: true });
  // Theia's packages carry no licence file; licences/ holds the texts from its repository at the tag.
  for (const f of fs.readdirSync(path.join(workspaceDir, 'licences')).filter((n) => n !== 'README.md')) fs.copyFileSync(path.join(workspaceDir, 'licences', f), path.join(licences, f));
  const monaco = installed('@theia/monaco-editor-core');
  fs.copyFileSync(path.join(monaco, 'LICENSE'), path.join(licences, 'monaco-editor-core.txt'));
  fs.copyFileSync(path.join(monaco, 'ThirdPartyNotices.txt'), path.join(licences, 'monaco-editor-core-ThirdPartyNotices.txt'));
  fs.copyFileSync(path.join(pty, 'LICENSE'), path.join(licences, 'node-pty.txt'));
  fs.copyFileSync(path.join(watcher, 'LICENSE'), path.join(licences, 'parcel-watcher.txt'));
  fs.copyFileSync(path.join(rg, 'LICENSE'), path.join(licences, 'ripgrep.txt'));
  return { watcher: pkg.optionalDependencies[watcherName], ripgrep: pkg.optionalDependencies[rgName], nodePty: pkg.dependencies['node-pty'] };
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
copy(lib, path.join(out, 'lib'));
copy(plugins, path.join(out, 'plugins'));
const { dependencies, devDependencies, optionalDependencies, scripts, ...app } = pkg;
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(app, null, 2)}\n`);
const native = await nativeParts();
await nodeRuntime();
const theia = JSON.parse(fs.readFileSync(path.join(installed('@theia/core'), 'package.json'), 'utf8')).version;
const manifest = {
  schema: 'ael-editor-bundle/1',
  target,
  theia,
  node: nodePins.version,
  native,
  plugins: { source: `${pluginPins.source.repo}@${pluginPins.source.tag}`, count: pluginPins.plugins.length },
};
fs.writeFileSync(path.join(out, 'EDITOR.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`bundle: editor for ${target} (Theia ${theia}, Node ${nodePins.version}, ${pluginPins.plugins.length} plugins) in ${path.relative(process.cwd(), out) || '.'}`);
