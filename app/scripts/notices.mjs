// THIRD_PARTY_NOTICES.txt and a CycloneDX 1.6 SBOM for one packaged target (plan M9;
// docs/RELEASING.md, "Notices and SBOM"). scripts/package.mjs calls writeNotices() before it builds,
// and both files ship in resources/notices with Chromium's own licence list.
//
// Bundled (in the download):
//   - the app's own bundles: every package Vite put in them (out/*/third-party-licenses.md);
//   - Electron (Chromium's own list, LICENSES.chromium.html, ships next to it: electron-builder keeps it
//     beside the program on Windows and Linux, and in AEL.app/Contents/Resources on macOS);
//   - the engine bundle: CPython (python-build-standalone), each Python package (BUNDLE.json, with the
//     licence files from its dist-info), the native libraries the Python build links and the ones
//     psycopg-binary vendors (packaging/native-components.json; an unknown vendored library fails);
//   - the Workspace editor: Theia, Monaco, node-pty, @parcel/watcher, ripgrep, its Node.js, every npm
//     package in editor/workspace's production dependency tree, and the VS Code built-in extensions;
//   - pgvector.
// Downloaded only when the person asks (listed with licence and source; their texts come with them):
//   Ollama, PostgreSQL, the Workspace runtimes, the models in catalog/models.json, the local MCP
//   servers in catalog/mcp.json, and each module's components, models and locked Python packages
//   for this target.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense)(\.(md|txt|markdown|rst))?$|^licen[cs]e[-_.]/i;

const read = (file) => fs.readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const exists = (file) => fs.existsSync(file);

/** Where electron-builder leaves Chromium's licence list (app-builder-lib, retainElectronLicenseFiles). */
const CHROMIUM_LIST_PLACE = 'in the folder of the AEL program on Windows and Linux, and in AEL.app/Contents/Resources on macOS';

/** `os` of a target: linux, mac or win. */
const osOf = (target) => target.split('-')[0];

/** Licence files at the top of a package folder, as { label, text }; else the README's licence section. */
function licenceTexts(dir) {
  if (!exists(dir)) return [];
  const names = fs.readdirSync(dir);
  const files = names
    .filter((name) => LICENCE_FILE.test(name) && fs.statSync(path.join(dir, name)).isFile())
    .sort()
    .map((name) => ({ label: name, text: read(path.join(dir, name)) }));
  if (files.length) return files;
  const readme = names.find((name) => /^readme(\.(md|markdown|txt))?$/i.test(name));
  const section = readme ? readmeLicence(read(path.join(dir, readme))) : null;
  return section ? [{ label: `${readme}, licence section`, text: section }] : [];
}

/** The licence section of a README ("## License" or "License" underlined), when it holds a licence text. */
export function readmeLicence(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const atx = lines[i].match(/^(#{1,4})\s*licen[cs]e\b.*$/i);
    const setext = /^licen[cs]e\b/i.test(lines[i]) && /^(-{3,}|={3,})\s*$/.test(lines[i + 1] ?? '');
    if (!atx && !setext) continue;
    const level = atx ? atx[1].length : lines[i + 1].startsWith('=') ? 1 : 2;
    const body = [];
    for (let j = i + (setext ? 2 : 1); j < lines.length; j += 1) {
      const heading = lines[j].match(/^(#{1,6})\s/);
      if (heading && heading[1].length <= level) break;
      if (/^\S/.test(lines[j]) && /^(-{3,}|={3,})\s*$/.test(lines[j + 1] ?? '') && j > i + 1) break;
      body.push(lines[j]);
    }
    const text = body.join('\n').trim();
    // A text, not only "MIT" or a link: a copyright line or the licence's own words.
    if (/copyright|permission is hereby granted|redistribution and use/i.test(text)) return text;
  }
  return null;
}

function purlNpm(name, version) {
  return `pkg:npm/${name.startsWith('@') ? `%40${name.slice(1)}` : name}@${version}`;
}

/** What a module's archive URL names: an npm registry tarball (`<package>/-/<file>.tgz`) or a GitHub tag's
 *  source archive; null for others. */
function archiveRef(url) {
  const npm = /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)\.tgz$/.exec(url);
  if (npm) {
    const base = npm[1].split('/').pop();
    if (!npm[2].startsWith(`${base}-`)) return null;
    const version = npm[2].slice(base.length + 1);
    return { name: npm[1], version, purl: purlNpm(npm[1], version) };
  }
  const gh = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/archive\/refs\/tags\/([^/]+?)\.(?:tar\.gz|zip)$/.exec(url);
  if (gh) return { name: `${gh[1]}/${gh[2]}`, version: gh[3].replace(/^v(?=\d)/, ''), purl: `pkg:github/${gh[1]}/${gh[2]}@${gh[3]}` };
  return null;
}

function purlPypi(name, version) {
  return `pkg:pypi/${name.toLowerCase().replace(/[-_.]+/g, '-')}@${version}`;
}

/** Texts from packaging/licences, checked against the SHA-256 their JSON records. */
function packagedText(packagingDir, file, record) {
  const text = read(path.join(packagingDir, 'licences', file));
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  if (sha !== record?.sha256) throw new Error(`notices: packaging/licences/${file} does not match its SHA-256`);
  return text;
}

/** Fills in licence texts for npm packages that ship none (packaging/licence-overrides.json). */
function applyOverrides(components, packagingDir, theiaTexts) {
  const overrides = json(path.join(packagingDir, 'licence-overrides.json'));
  for (const c of components) {
    if (c.texts.length || !c.purl?.startsWith('pkg:npm/')) continue;
    const rule = overrides.packages.find((r) => new RegExp(r.match).test(c.name));
    if (!rule) continue;
    c.texts = rule.editor === 'theia' ? [...theiaTexts] : rule.texts.map((f) => ({ label: f, text: packagedText(packagingDir, f, overrides.texts[f]) }));
    c.note = rule.note ?? (rule.editor === 'theia' ? 'the Theia licence texts, from its repository' : `the licence text from the project's repository (packaging/licences/${rule.texts[0]})`);
  }
  return components;
}

// ------------------------------------------------------------------------------------------ app

/** Packages from Vite's licence output: "## name - version (licence)" then the licence text. */
export function parseViteLicences(markdown) {
  const out = [];
  let current = null;
  const finish = () => {
    if (current) out.push({ ...current, text: current.lines.join('\n').trim(), lines: undefined });
  };
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    // A package heading; npm names and versions have no spaces. Other "## " lines belong to a licence
    // text (the Blue Oak Model License has its own sections).
    const match = line.match(/^## (\S+) - (\S+) \((.*)\)\s*$/);
    if (match) {
      finish();
      current = { name: match[1], version: match[2], licence: match[3], lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.startsWith('## ')) {
      throw new Error(`notices: cannot read the licence heading "${line.slice(3).trim()}"`);
    }
  }
  finish();
  return out.map(({ name, version, licence, text }) => ({ name, version, licence, text }));
}

function appComponents(appDir) {
  const seen = new Map();
  for (const bundle of ['main', 'preload', 'renderer']) {
    const file = path.join(appDir, 'out', bundle, 'third-party-licenses.md');
    if (!exists(file)) continue;
    for (const pkg of parseViteLicences(read(file))) {
      const key = `${pkg.name}@${pkg.version}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        part: 'app',
        name: pkg.name,
        version: pkg.version,
        licence: pkg.licence,
        source: `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`,
        purl: purlNpm(pkg.name, pkg.version),
        texts: pkg.text ? [{ label: 'LICENSE', text: pkg.text }] : [],
        note: pkg.text ? undefined : 'the package carries no licence file',
      });
    }
  }
  if (seen.size === 0) throw new Error('notices: no out/*/third-party-licenses.md; run `pnpm build` first');
  return [...seen.values()];
}

function electronComponents(appDir) {
  const electronDir = path.join(appDir, 'node_modules', 'electron');
  const version = json(path.join(electronDir, 'package.json')).version;
  return [
    {
      part: 'electron',
      name: 'Electron',
      version,
      licence: 'MIT',
      source: `https://github.com/electron/electron/releases/tag/v${version}`,
      purl: `pkg:github/electron/electron@v${version}`,
      // The npm package carries the same LICENSE as the release zips, so no Electron download is needed here.
      texts: [{ label: 'LICENSE', text: read(path.join(electronDir, 'LICENSE')) }],
    },
    {
      part: 'electron',
      name: 'Chromium (inside Electron)',
      version: `as in Electron ${version}`,
      licence: 'BSD-3-Clause and others',
      source: 'https://www.chromium.org/',
      texts: [],
      note: `Chromium and the libraries it includes are listed with their licence texts in LICENSES.chromium.html, ${CHROMIUM_LIST_PLACE}`,
    },
  ];
}

// ------------------------------------------------------------------------------------------ engine

function sitePackages(engineDir) {
  const unix = path.join(engineDir, 'python', 'lib');
  if (exists(unix)) {
    for (const name of fs.readdirSync(unix)) {
      const dir = path.join(unix, name, 'site-packages');
      if (/^python3\.\d+$/.test(name) && exists(dir)) return dir;
    }
  }
  const win = path.join(engineDir, 'python', 'Lib', 'site-packages');
  if (exists(win)) return win;
  throw new Error(`notices: no site-packages in ${engineDir}`);
}

/** The native libraries psycopg-binary vendors, matched to native-components.json by file name. */
export function vendoredLibraries(site, rules) {
  const dirs = [path.join(site, 'psycopg_binary.libs'), path.join(site, 'psycopg_binary', '.dylibs')];
  const files = dirs.filter(exists).flatMap((dir) => fs.readdirSync(dir));
  const found = new Map();
  const unknown = [];
  for (const file of files) {
    const rule = rules.find((r) => r.files.some((pattern) => new RegExp(pattern).test(file)));
    if (!rule) unknown.push(file);
    else found.set(rule.name, rule);
  }
  if (unknown.length) throw new Error(`notices: psycopg-binary vendors ${unknown.join(', ')}, which packaging/native-components.json does not list`);
  return [...found.values()];
}

function engineComponents(engineDir, target, packagingDir) {
  const bundle = json(path.join(engineDir, 'BUNDLE.json'));
  const site = sitePackages(engineDir);
  const native = json(path.join(packagingDir, 'native-components.json'));
  const nativeText = (file) => packagedText(packagingDir, file, native.texts[file]);
  const out = [];
  const python = bundle.python;
  const pythonLicence = [path.join(engineDir, 'python', 'lib', `python${python.version.split('.').slice(0, 2).join('.')}`, 'LICENSE.txt'), path.join(engineDir, 'python', 'LICENSE.txt')].find(exists);
  out.push({
    part: 'engine',
    name: 'CPython',
    version: python.version,
    licence: 'PSF-2.0',
    source: `https://github.com/astral-sh/python-build-standalone/releases/tag/${python.release}`,
    purl: `pkg:generic/cpython@${python.version}`,
    hashes: python.sha256 ? { 'SHA-256': python.sha256 } : undefined,
    texts: pythonLicence ? [{ label: 'LICENSE.txt', text: read(pythonLicence) }] : [],
    note: `built by python-build-standalone ${python.release} (${python.triple}, ${python.flavour}); the archive's SHA-256 is the hash given`,
  });
  for (const pkg of bundle.packages) {
    const texts = (pkg.license_files ?? []).map((rel) => ({ label: path.basename(rel), text: read(path.join(site, ...rel.split('/'))) }));
    out.push({
      part: 'engine',
      name: pkg.name,
      version: pkg.version,
      licence: pkg.license,
      source: pkg.source,
      purl: purlPypi(pkg.name, pkg.version),
      texts,
      note: texts.length ? undefined : 'the package carries no licence file',
    });
  }
  const os = osOf(target);
  for (const lib of native.python.filter((l) => l.os.includes(os))) {
    out.push({ part: 'engine', name: lib.name, version: lib.version, licence: lib.licence, source: lib.source, texts: lib.texts.map((f) => ({ label: f, text: nativeText(f) })), note: `linked into ${lib.in}` });
  }
  for (const lib of vendoredLibraries(site, native.psycopg)) {
    const version = os === 'win' && lib.version_win !== undefined ? lib.version_win : lib.version;
    out.push({
      part: 'engine',
      name: lib.name,
      version: version ?? `as vendored in ${lib.in}`,
      licence: lib.licence,
      source: lib.source,
      texts: lib.texts.map((f) => ({ label: f, text: nativeText(f) })),
      note: `vendored by ${lib.in}`,
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ editor

/** Finds an installed package from a folder, the way Node.js does (pnpm links each dependency next to it). */
function findPackage(fromDir, name) {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...name.split('/'));
    if (exists(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Every package in a package's production dependency tree (dependencies and installed optional ones). */
export function npmTree(rootDir, { skip = () => false } = {}) {
  const found = new Map();
  const queue = [rootDir];
  const visited = new Set();
  while (queue.length) {
    const dir = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const pkg = json(path.join(dir, 'package.json'));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
    for (const name of Object.keys(deps).sort()) {
      const location = findPackage(dir, name);
      if (!location) {
        if (pkg.optionalDependencies?.[name]) continue;
        throw new Error(`notices: ${pkg.name} depends on ${name}, which is not installed (run pnpm install)`);
      }
      const dep = json(path.join(location, 'package.json'));
      if (!skip(dep.name)) {
        const key = `${dep.name}@${dep.version}`;
        if (!found.has(key)) found.set(key, { name: dep.name, version: dep.version, licence: licenceField(dep), dir: location, repository: repositoryUrl(dep) });
      }
      queue.push(location);
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function licenceField(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(' OR ');
  return 'NOASSERTION';
}

function repositoryUrl(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!repo) return undefined;
  return repo.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^github:/, 'https://github.com/');
}

function editorComponents(editorDir, repoDir) {
  const editor = json(path.join(editorDir, 'EDITOR.json'));
  const licences = path.join(editorDir, 'licences');
  const text = (file) => ({ label: file, text: read(path.join(licences, file)) });
  const theiaTexts = fs.readdirSync(licences).filter((f) => f.startsWith('theia-')).sort().map(text);
  const out = [
    {
      part: 'editor',
      name: 'Eclipse Theia',
      version: editor.theia,
      licence: 'EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0',
      source: `https://github.com/eclipse-theia/theia/releases/tag/v${editor.theia}`,
      purl: `pkg:npm/%40theia/core@${editor.theia}`,
      texts: theiaTexts,
    },
    {
      part: 'editor',
      name: 'Node.js (runs the editor server)',
      version: editor.node,
      licence: 'MIT and others',
      source: `https://nodejs.org/dist/v${editor.node}/`,
      purl: `pkg:generic/node@${editor.node}`,
      texts: [{ label: 'LICENSE', text: read(path.join(editorDir, 'node', 'LICENSE')) }],
    },
    { part: 'editor', name: 'ripgrep', version: editor.native?.ripgrep ?? '', licence: 'MIT OR Unlicense', source: 'https://github.com/BurntSushi/ripgrep', texts: [text('ripgrep.txt')] },
    { part: 'editor', name: 'node-pty', version: editor.native?.nodePty ?? '', licence: 'MIT', source: 'https://github.com/microsoft/node-pty', purl: purlNpm('node-pty', editor.native?.nodePty ?? ''), texts: [text('node-pty.txt')] },
    { part: 'editor', name: '@parcel/watcher', version: editor.native?.watcher ?? '', licence: 'MIT', source: 'https://github.com/parcel-bundler/watcher', purl: purlNpm('@parcel/watcher', editor.native?.watcher ?? ''), texts: [text('parcel-watcher.txt')] },
  ];
  const monaco = ['monaco-editor-core.txt', 'monaco-editor-core-ThirdPartyNotices.txt'].filter((f) => exists(path.join(licences, f)));
  // The npm packages compiled into the editor: editor/workspace's production tree. Packages this
  // repository owns (@ael/*) are AEL's own code.
  const workspaceDir = path.join(repoDir, 'editor', 'workspace');
  const tree = npmTree(workspaceDir, { skip: (name) => name.startsWith('@ael/') });
  for (const pkg of tree) {
    const texts = licenceTexts(pkg.dir);
    if (pkg.name === '@theia/monaco-editor-core') texts.push(...monaco.map(text));
    out.push({
      part: 'editor',
      name: pkg.name,
      version: pkg.version,
      licence: pkg.licence,
      source: pkg.repository ?? `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`,
      purl: purlNpm(pkg.name, pkg.version),
      texts,
      note: texts.length ? undefined : 'the package carries no licence file',
    });
  }
  // The VS Code built-in extensions (plugins/<id>/extension), each with its own licence and the
  // licences its bundled code lists in *.LICENSE.txt files.
  const plugins = path.join(editorDir, 'plugins');
  if (exists(plugins)) {
    for (const id of fs.readdirSync(plugins).sort()) {
      const ext = path.join(plugins, id, 'extension');
      if (!exists(path.join(ext, 'package.json'))) continue;
      const pkg = json(path.join(ext, 'package.json'));
      const texts = licenceTexts(ext);
      const dist = path.join(ext, 'dist');
      if (exists(dist)) {
        for (const f of fs.readdirSync(dist).filter((n) => n.endsWith('.LICENSE.txt')).sort()) texts.push({ label: `dist/${f}`, text: read(path.join(dist, f)) });
      }
      out.push({
        part: 'editor',
        name: `${pkg.publisher ?? 'vscode'}.${pkg.name}`,
        version: pkg.version,
        licence: licenceField(pkg),
        source: editor.plugins?.source ? `https://github.com/${editor.plugins.source.split('@')[0]}` : 'https://github.com/microsoft/vscode',
        texts,
        note: texts.length ? `a VS Code built-in extension (${editor.plugins?.source ?? 'vscode'})` : 'a VS Code built-in extension; the VS Code licence (MIT) applies',
      });
    }
  }
  return out;
}

function pgvectorComponents(pgvectorDir) {
  if (!pgvectorDir) return [];
  const pg = json(path.join(pgvectorDir, 'PGVECTOR.json'));
  return [
    {
      part: 'pgvector',
      name: 'pgvector',
      version: pg.pgvector,
      licence: 'PostgreSQL',
      source: `https://github.com/pgvector/pgvector/tree/v${pg.pgvector}`,
      purl: `pkg:github/pgvector/pgvector@v${pg.pgvector}`,
      texts: licenceTexts(pgvectorDir),
      note: `built for PostgreSQL ${pg.postgres} from commit ${pg.commit}`,
    },
  ];
}

// ------------------------------------------------------------------------------------------ downloads

/** `name==version` lines of a uv lock. */
export function lockPackages(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)/);
    if (match) out.push({ name: match[1], version: match[2] });
  }
  return out;
}

/** What AEL downloads only when the person asks, for one target: setup, runtimes, models, MCP servers, modules. */
export function downloadedComponents(repoDir, target) {
  const out = [];
  const runtimes = json(path.join(repoDir, 'catalog', 'runtimes.json'));
  const add = (group, c) => out.push({ part: 'download', group, texts: [], ...c });
  add('Setup', { name: 'Ollama', version: runtimes.ollama.version, licence: runtimes.ollama.licence, source: runtimes.ollama.page, purl: `pkg:github/ollama/ollama@${runtimes.ollama.tag}` });
  add('Setup', { name: 'PostgreSQL', version: runtimes.postgres.version, licence: runtimes.postgres.licence, source: runtimes.postgres.page, note: 'binaries built by theseus-rs/postgresql-binaries' });
  for (const [id, rt] of Object.entries(runtimes.workspace ?? {})) {
    if (!rt || typeof rt !== 'object' || !rt.version) continue;
    add('Workspace runtimes', { name: { node: 'Node.js', uv: 'uv', python: 'CPython (python-build-standalone)' }[id] ?? id, version: rt.version, licence: rt.licence, source: rt.page });
  }
  const models = json(path.join(repoDir, 'catalog', 'models.json'));
  for (const [tag, model] of Object.entries(models.models)) {
    add('Models (Ollama)', { name: `${model.family} (${tag})`, version: tag.split(':')[1] ?? '', licence: model.licence, source: model.page, hashes: model.weights ? { 'SHA-256': model.weights.replace(/^sha256:/, '') } : undefined });
  }
  const mcp = json(path.join(repoDir, 'catalog', 'mcp.json'));
  for (const server of mcp.servers.filter((s) => s.kind === 'local')) {
    add('MCP servers (npm)', { name: server.package, version: server.version, licence: server.licence, source: server.source, purl: purlNpm(server.package, server.version), note: `with the ${server.lock?.length ?? 0} packages of its locked tree` });
  }
  const modulesDir = path.join(repoDir, 'modules');
  for (const id of fs.readdirSync(modulesDir).sort()) {
    const file = path.join(modulesDir, id, 'module.json');
    if (!exists(file)) continue;
    const module = json(file);
    const group = `Module: ${module.name}`;
    for (const c of module.components ?? []) add(group, { name: c.name, version: c.version ?? '', licence: c.licence, source: c.url });
    for (const m of module.models ?? []) add(group, { name: `${m.name} (model)`, version: '', licence: m.licence?.name ?? '', source: m.licence?.url ?? '' });
    const locked = new Map();
    const archives = [...(module.archives ?? [])];
    for (const [variant, v] of Object.entries(module.variants ?? {})) {
      if (!variant.startsWith(`${target}-`) && variant !== target) continue;
      archives.push(...(v.archives ?? []));
      if (!v.lock) continue; // a language server has no Python environment
      for (const pkg of lockPackages(read(path.join(modulesDir, id, ...v.lock.split('/'))))) locked.set(`${pkg.name}@${pkg.version}`, pkg);
    }
    for (const a of archives) {
      const ref = archiveRef(a.url);
      const version = ref?.version ?? '';
      const licence = (module.components ?? []).find((c) => version && c.version === version)?.licence ?? '';
      add(`${group}, archives`, {
        name: ref?.name ?? decodeURIComponent(a.url.split('/').pop() ?? a.url),
        version,
        licence,
        source: a.url,
        purl: ref?.purl,
        hashes: a.sha256 ? { 'SHA-256': a.sha256 } : undefined,
      });
    }
    for (const pkg of locked.values()) {
      add(`${group}, Python packages`, { name: pkg.name, version: pkg.version, licence: 'NOASSERTION', source: `https://pypi.org/project/${pkg.name}/${pkg.version}/`, purl: purlPypi(pkg.name, pkg.version), quiet: true });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------ output

export function collect({ appDir, target, engineDir, editorDir, pgvectorDir }) {
  const repoDir = path.resolve(appDir, '..');
  const packagingDir = path.join(appDir, 'packaging');
  const editor = editorComponents(editorDir, repoDir);
  const theiaTexts = editor.find((c) => c.name === 'Eclipse Theia')?.texts ?? [];
  const bundled = applyOverrides(
    [...appComponents(appDir), ...electronComponents(appDir), ...engineComponents(engineDir, target, packagingDir), ...editor, ...pgvectorComponents(pgvectorDir)],
    packagingDir,
    theiaTexts,
  );
  return { bundled, downloaded: downloadedComponents(repoDir, target) };
}

/** Bundled components without a licence text, which a release must not have (scripts/check-installers.mjs). */
export function missingTexts(bundled) {
  return bundled.filter((c) => !c.texts.length && !/^Chromium/.test(c.name));
}

const PARTS = {
  app: "The app's interface (npm packages bundled into it)",
  electron: 'Electron',
  engine: 'The AEL engine: Python, its packages and native libraries',
  editor: 'The Workspace editor',
  pgvector: 'pgvector (added to the PostgreSQL that setup installs)',
};

const normalise = (text) => text.replace(/\r\n/g, '\n').trim();

export function renderNotices({ version, target, bundled, downloaded }) {
  const lines = [];
  const rule = '='.repeat(78);
  lines.push(`AEL ${version} for ${target}: third-party notices`, rule, '');
  lines.push(
    'AEL includes software written by other people. This file lists it with its licences, and the',
    'licence texts follow at the end. Chromium and the libraries inside it are listed in',
    'LICENSES.chromium.html, in the folder of the AEL program on Windows and Linux, and in',
    'AEL.app/Contents/Resources on macOS. A machine-readable list (a CycloneDX SBOM) is in',
    'sbom.cdx.json, next to this file.',
    '',
    'Part 2 lists what AEL downloads only when you ask for it (setup, Modules, MCP servers). Those',
    'downloads come with their own licence texts.',
    '',
  );
  // Licence texts, deduplicated: [n] refers to the n-th text in part 3.
  const texts = new Map();
  const textRef = (text) => {
    const key = crypto.createHash('sha256').update(normalise(text)).digest('hex');
    if (!texts.has(key)) texts.set(key, { n: texts.size + 1, text: normalise(text), users: [] });
    return texts.get(key);
  };
  lines.push('PART 1. IN THIS DOWNLOAD', '-'.repeat(78), '');
  for (const [part, title] of Object.entries(PARTS)) {
    const items = bundled.filter((c) => c.part === part);
    if (!items.length) continue;
    lines.push(`${title} (${items.length})`, '');
    for (const c of items) {
      const refs = c.texts.map((t) => {
        const ref = textRef(t.text);
        ref.users.push(`${c.name} ${c.version}`.trim());
        return `[${ref.n}]`;
      });
      lines.push(`  ${c.name}${c.version ? ` ${c.version}` : ''}: ${c.licence}${refs.length ? `, text ${[...new Set(refs)].join(' ')}` : ''}`);
      if (c.source) lines.push(`      ${c.source}`);
      if (c.note) lines.push(`      (${c.note})`);
    }
    lines.push('');
  }
  lines.push('PART 2. DOWNLOADED ONLY WHEN YOU ASK', '-'.repeat(78), '');
  const groups = [...new Set(downloaded.map((c) => c.group))];
  for (const group of groups) {
    const items = downloaded.filter((c) => c.group === group);
    if (items.every((c) => c.quiet)) {
      lines.push(`${group} (${items.length}): the exact versions its lock pins, each under the licence in its own`, '  package metadata, which the module keeps in its folder after it installs:', '');
      for (let i = 0; i < items.length; i += 4) lines.push(`  ${items.slice(i, i + 4).map((c) => `${c.name} ${c.version}`).join(', ')}`);
      lines.push('');
      continue;
    }
    lines.push(`${group} (${items.length})`, '');
    for (const c of items) {
      lines.push(`  ${c.name}${c.version ? ` ${c.version}` : ''}: ${c.licence || 'see the source'}`);
      if (c.source) lines.push(`      ${c.source}`);
      if (c.note) lines.push(`      (${c.note})`);
    }
    lines.push('');
  }
  lines.push('PART 3. LICENCE TEXTS', '-'.repeat(78), '');
  for (const t of texts.values()) {
    const users = [...new Set(t.users)];
    const shown = users.length > 12 ? `${users.slice(0, 12).join(', ')} and ${users.length - 12} more` : users.join(', ');
    lines.push(`[${t.n}] Used by: ${shown}`, '', t.text, '', rule, '');
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

/** An SPDX expression when the licence looks like one; otherwise a name. */
function cdxLicence(licence) {
  if (!licence || licence === 'NOASSERTION') return undefined;
  const id = '[A-Za-z0-9][A-Za-z0-9.+-]*';
  const expression = new RegExp(`^\\(?${id}( (AND|OR|WITH) \\(?${id}\\)?)*\\)?$`);
  return expression.test(licence) && !/\s(License|Licence)$/i.test(licence) ? [{ expression: licence }] : [{ license: { name: licence } }];
}

export function renderSbom({ version, target, commit, timestamp, bundled, downloaded }) {
  const refs = new Set();
  const ref = (c) => {
    let base = `${c.part}:${c.name}@${c.version}`.replace(/\s+/g, '-');
    let candidate = base;
    for (let i = 2; refs.has(candidate); i += 1) candidate = `${base}#${i}`;
    refs.add(candidate);
    return candidate;
  };
  const component = (c, delivery) => {
    const out = {
      type: /^(CPython|Node\.js|ripgrep|Ollama|PostgreSQL|uv|Electron|Chromium)/.test(c.name) ? 'application' : c.group?.startsWith('Models') || c.name.endsWith('(model)') ? 'machine-learning-model' : 'library',
      'bom-ref': ref(c),
      name: c.name,
      ...(c.version ? { version: c.version } : {}),
      scope: delivery === 'bundled' ? 'required' : 'optional',
      ...(cdxLicence(c.licence) ? { licenses: cdxLicence(c.licence) } : {}),
      ...(c.purl ? { purl: c.purl } : {}),
      ...(c.hashes ? { hashes: Object.entries(c.hashes).map(([alg, content]) => ({ alg, content })) } : {}),
      ...(c.source && /^https?:\/\//.test(c.source) ? { externalReferences: [{ type: 'website', url: c.source }] } : {}),
      properties: [
        { name: 'ael:delivery', value: delivery },
        { name: 'ael:part', value: c.group ?? c.part },
      ],
    };
    return out;
  };
  const serial = crypto.createHash('sha1').update(`${version}|${target}|${commit ?? ''}`).digest('hex');
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: `urn:uuid:${serial.slice(0, 8)}-${serial.slice(8, 12)}-5${serial.slice(13, 16)}-${((parseInt(serial[16], 16) & 3) | 8).toString(16)}${serial.slice(17, 20)}-${serial.slice(20, 32)}`,
    version: 1,
    metadata: {
      timestamp,
      tools: { components: [{ type: 'application', name: 'AEL scripts/notices.mjs' }] },
      component: {
        type: 'application',
        'bom-ref': 'ael-app',
        name: 'AEL',
        version,
        supplier: { name: 'mkshk', url: ['https://github.com/mkshk/ael'] },
        licenses: [{ license: { name: 'All rights reserved (the AEL engine in engine/ is MIT)' } }],
        properties: [{ name: 'ael:target', value: target }, ...(commit ? [{ name: 'ael:commit', value: commit }] : [])],
      },
    },
    components: [...bundled.map((c) => component(c, 'bundled')), ...downloaded.map((c) => component(c, 'downloaded'))],
  };
}

function commitTime(appDir) {
  if (process.env.SOURCE_DATE_EPOCH) return new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString();
  try {
    return new Date(execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: appDir, encoding: 'utf8' }).trim()).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

/** Writes THIRD_PARTY_NOTICES.txt and sbom.cdx.json into outDir. */
export function writeNotices({ appDir, target, version, engineDir, editorDir, pgvectorDir, outDir, commit }) {
  const { bundled, downloaded } = collect({ appDir, target, engineDir, editorDir, pgvectorDir });
  const missing = missingTexts(bundled);
  if (missing.length) throw new Error(`notices: no licence text for ${missing.map((c) => `${c.name} ${c.version}`).join(', ')}; add one to packaging/licence-overrides.json`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'THIRD_PARTY_NOTICES.txt'), renderNotices({ version, target, bundled, downloaded }));
  const sbom = renderSbom({ version, target, commit: commit ?? process.env.GITHUB_SHA ?? null, timestamp: commitTime(appDir), bundled, downloaded });
  fs.writeFileSync(path.join(outDir, 'sbom.cdx.json'), `${JSON.stringify(sbom, null, 2)}\n`);
  return { components: bundled.length + downloaded.length, bundled: bundled.length, downloaded: downloaded.length };
}
