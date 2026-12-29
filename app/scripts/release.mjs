// Gathers what CI built for every target into one folder for a draft GitHub Release (docs/RELEASING.md).
//
//   node scripts/release.mjs --artifacts DIR --out DIR --version 0.1.0 [--notes FILE]
//
// DIR holds one folder per target, as actions/download-artifact leaves the "ael-installers-<version>-<target>"
// artifacts: release/ (installers, blockmaps, latest*.yml) and build/generated/<target>/ (build.json and
// notices/). The out folder gets:
// - every installer and its blockmap, named AEL-<version>-<target>.<ext>, and latest.yml, latest-linux.yml;
// - latest-mac.yml, merged from the Intel and Apple silicon builds (electron-updater picks the file whose
//   name has arm64 on Apple silicon);
// - per target, AEL-<version>-<target>-THIRD_PARTY_NOTICES.txt and AEL-<version>-<target>.cdx.json (SBOM);
// - SHA256SUMS over all of them, in the format `sha256sum -c` and `shasum -a 256 -c` read.
// It fails when a target or an installer is missing, or when a version does not match.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliArgs } from './cli-args.mjs';
import { parseUpdateYaml } from './check-installers.mjs';
import { TARGETS } from './package.mjs';

/** The file extension electron-builder gives each installer kind. */
export const EXTENSIONS = { AppImage: 'AppImage', deb: 'deb', 'tar.gz': 'tar.gz', nsis: 'exe', zip: 'zip', dmg: 'dmg' };

/** Every installer a release must carry. */
export function expectedInstallers(version) {
  return Object.entries(TARGETS).flatMap(([target, { installers }]) => installers.map((kind) => `AEL-${version}-${target}.${EXTENSIONS[kind]}`));
}

/**
 * One latest-mac.yml from the Intel and Apple silicon ones: the same version, the files of both. The top-level
 * path and sha512 (read only by old electron-updater versions) stay those of the Intel zip.
 */
export function mergeMacYaml(texts) {
  const parsed = texts.map(parseUpdateYaml);
  const versions = new Set(parsed.map((p) => p.version));
  if (versions.size !== 1) throw new Error(`release: the macOS update files name different versions: ${[...versions].join(', ')}`);
  const date = texts.map((t) => t.match(/^releaseDate:\s*'?([^'\n]+)'?$/m)?.[1]).find(Boolean) ?? new Date().toISOString();
  const files = parsed.flatMap((p) => p.files).sort((a, b) => Number(a.url.includes('arm64')) - Number(b.url.includes('arm64')) || a.url.localeCompare(b.url));
  const top = files.find((f) => !f.url.includes('arm64') && f.url.endsWith('.zip')) ?? files[0];
  if (!top) throw new Error('release: the macOS update files list no files');
  const lines = [`version: ${[...versions][0]}`, 'files:'];
  for (const f of files) {
    lines.push(`  - url: ${f.url}`, `    sha512: ${f.sha512}`, `    size: ${f.size}`);
    if (f.blockMapSize !== undefined) lines.push(`    blockMapSize: ${f.blockMapSize}`);
  }
  lines.push(`path: ${top.url}`, `sha512: ${top.sha512}`, `releaseDate: '${date}'`);
  return `${lines.join('\n')}\n`;
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** SHA256SUMS for every file in dir but itself, sorted by name. */
export function checksums(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name !== 'SHA256SUMS' && fs.statSync(path.join(dir, name)).isFile())
    .sort()
    .map((name) => `${sha256(path.join(dir, name))}  ${name}\n`)
    .join('');
}

const SYSTEMS = { 'mac-arm64': 'macOS, Apple silicon', 'mac-x64': 'macOS, Intel', 'win-x64': 'Windows, x64', 'linux-x64': 'Linux, x64' };
const KINDS = { dmg: 'disk image', zip: 'zip archive', exe: 'installer', AppImage: 'AppImage', deb: 'Debian and Ubuntu package', 'tar.gz': 'archive' };

/** The draft's description: written for the people who download AEL; the owner reviews it before publishing. */
// What a version changes, written by hand for each release: docs/releases/v<version>.md, when it exists.
export function changesFile(version) {
  return path.resolve(import.meta.dirname, '..', '..', 'docs', 'releases', `v${version}.md`);
}

export function releaseNotes({ version, builds, changes = '' }) {
  const signedMac = Object.entries(builds).filter(([t, b]) => t.startsWith('mac-') && b.signing?.mac === 'developer-id' && b.signing?.notarized).length;
  const signedWin = builds['win-x64']?.signing?.win && builds['win-x64'].signing.win !== 'unsigned';
  const engine = Object.values(builds)[0]?.engine;
  const lines = [`AEL ${version}: the desktop app for macOS, Windows and Linux.`, ''];
  if (changes.trim()) lines.push('## What is new', '', changes.trim(), '');
  lines.push('## Downloads', '', '| System | Files |', '| --- | --- |');
  for (const [target, { installers }] of Object.entries(TARGETS)) {
    const files = installers.map((kind) => {
      const ext = EXTENSIONS[kind];
      return `[${KINDS[ext]}](https://github.com/mkshk/ael/releases/download/v${version}/AEL-${version}-${target}.${ext})`;
    });
    lines.push(`| ${SYSTEMS[target] ?? target} | ${files.join(', ')} |`);
  }
  lines.push('', '## Opening AEL the first time', '');
  if (signedMac === 2) lines.push('- **macOS:** the app is signed with a Developer ID and notarised by Apple.');
  else
    lines.push(
      '- **macOS:** this build is not signed by Apple yet. Open the disk image, drag AEL to Applications and open it. When macOS says it cannot check AEL, open System Settings, then Privacy & Security, and click **Open Anyway** next to the message about AEL (it shows for about an hour after you tried).',
    );
  if (signedWin) lines.push('- **Windows:** the installer and the app are signed.');
  else
    lines.push(
      '- **Windows:** this build is not signed yet. When SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**. Smart App Control, when it is on, blocks apps that are not signed and offers no exception for one app.',
    );
  lines.push('- **Linux:** `chmod +x AEL-*.AppImage` and run it; or `sudo apt install ./AEL-*.deb`; or unpack the archive and run `ael`.');
  lines.push(
    '',
    '## Updates',
    '',
    'The Windows installer, the AppImage and a signed macOS app download a new version when you click Download in Settings, Updates, and install it when AEL restarts. The other downloads (the portable zip, the .deb, the archive and an unsigned macOS app) tell you when a new version is out.',
    '',
    '## Check your download',
    '',
    '`SHA256SUMS` lists the SHA-256 of every file here. On macOS and Linux: `shasum -a 256 -c SHA256SUMS --ignore-missing` in the folder you downloaded to. On Windows (PowerShell): `Get-FileHash <file>`, and compare.',
    '',
    '## What is inside',
    '',
    `The AEL engine${engine ? ` ${engine}` : ''} and its Python runtime, the Workspace editor with Node.js and ripgrep, and pgvector. \`AEL-${version}-<target>-THIRD_PARTY_NOTICES.txt\` lists every third-party component with its licence, and \`AEL-${version}-<target>.cdx.json\` is the same list as a CycloneDX SBOM. Models and modules are not in these downloads: AEL downloads them only when you ask, each checked against its SHA-256.`,
    '',
  );
  return lines.join('\n');
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function main() {
  const usage = 'node scripts/release.mjs --artifacts DIR --out DIR --version VERSION [--notes FILE]';
  const values = parseCliArgs('release', usage, {
    artifacts: { type: 'string' },
    out: { type: 'string' },
    version: { type: 'string' },
    notes: { type: 'string' },
  });
  if (!values.artifacts || !values.out || !values.version) fail(`usage: ${usage}`);
  const { version } = values;
  const out = path.resolve(values.out);
  fs.mkdirSync(out, { recursive: true });
  if (fs.readdirSync(out).length) fail(`${out} is not empty`);

  const builds = {};
  const macYaml = [];
  for (const target of Object.keys(TARGETS)) {
    const dir = path.resolve(values.artifacts, `ael-installers-${version}-${target}`);
    if (!fs.existsSync(dir)) fail(`no artifact for ${target} (${dir})`);
    const release = path.join(dir, 'release');
    const generated = path.join(dir, 'build', 'generated', target);
    const build = JSON.parse(fs.readFileSync(path.join(generated, 'build.json'), 'utf8'));
    if (build.version !== version || build.target !== target) fail(`${target}: build.json says ${build.version} for ${build.target}`);
    builds[target] = build;
    for (const name of fs.readdirSync(release)) {
      const from = path.join(release, name);
      if (name === 'latest-mac.yml') macYaml.push(fs.readFileSync(from, 'utf8'));
      else if (name.startsWith(`AEL-${version}-${target}.`) || name === 'latest.yml' || name === 'latest-linux.yml') fs.copyFileSync(from, path.join(out, name));
    }
    fs.copyFileSync(path.join(generated, 'notices', 'THIRD_PARTY_NOTICES.txt'), path.join(out, `AEL-${version}-${target}-THIRD_PARTY_NOTICES.txt`));
    fs.copyFileSync(path.join(generated, 'notices', 'sbom.cdx.json'), path.join(out, `AEL-${version}-${target}.cdx.json`));
  }
  if (macYaml.length !== 2) fail(`expected latest-mac.yml from two macOS builds, found ${macYaml.length}`);
  fs.writeFileSync(path.join(out, 'latest-mac.yml'), mergeMacYaml(macYaml));

  const present = new Set(fs.readdirSync(out));
  const missing = [...expectedInstallers(version), 'latest.yml', 'latest-linux.yml', 'latest-mac.yml'].filter((name) => !present.has(name));
  if (missing.length) fail(`missing: ${missing.join(', ')}`);
  for (const yml of ['latest.yml', 'latest-linux.yml', 'latest-mac.yml']) {
    const parsed = parseUpdateYaml(fs.readFileSync(path.join(out, yml), 'utf8'));
    if (parsed.version !== version) fail(`${yml} names version ${parsed.version}`);
    for (const f of parsed.files) {
      if (!present.has(f.url)) fail(`${yml} names ${f.url}, which is not in the release`);
      const actual = crypto.createHash('sha512').update(fs.readFileSync(path.join(out, f.url))).digest('base64');
      if (actual !== f.sha512) fail(`${yml}: the SHA-512 of ${f.url} does not match`);
    }
  }
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), checksums(out));
  const changes = fs.existsSync(changesFile(version)) ? fs.readFileSync(changesFile(version), 'utf8') : '';
  if (values.notes) fs.writeFileSync(values.notes, releaseNotes({ version, builds, changes }));
  for (const name of fs.readdirSync(out).sort()) console.log(`${String(fs.statSync(path.join(out, name)).size).padStart(12)}  ${name}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) main();
