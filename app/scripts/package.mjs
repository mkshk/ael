// Builds the unpacked desktop app for one target, with the engine and editor bundles inside it.
//
//   node scripts/package.mjs --target linux-x64 --engine-dir build/engine [--editor-dir build/editor] [--pgvector-dir build/pgvector]
//
// --engine-dir is an extracted engine bundle (docs/engine-bundle.md) for the same target.
// --editor-dir is the Workspace editor bundle for the same target (editor/workspace/scripts/bundle.mjs).
// --pgvector-dir is pgvector built for the same target (scripts/pgvector/build.py); setup adds
// it to the PostgreSQL it installs. Without it, setup offers no PostgreSQL (docs/catalog.md).
// Run `pnpm build` first. The result lands in release/ (linux-unpacked, win-unpacked, mac,
// mac-arm64). Installers, signing and updates are M9; this only proves the packaged layout
// and the Electron fuses (docs/desktop-app.md).
import fs from 'node:fs';
import path from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import { parseCliArgs } from './cli-args.mjs';

const TARGETS = {
  'linux-x64': { platform: Platform.LINUX, arch: Arch.x64 },
  'win-x64': { platform: Platform.WINDOWS, arch: Arch.x64 },
  'mac-x64': { platform: Platform.MAC, arch: Arch.x64 },
  'mac-arm64': { platform: Platform.MAC, arch: Arch.arm64 },
};

/** The fuses every packaged build gets (https://www.electronjs.org/docs/latest/tutorial/fuses). */
export const FUSES = {
  runAsNode: false,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
  loadBrowserProcessSpecificV8Snapshot: false,
  grantFileProtocolExtraPrivileges: false,
};

const appDir = path.resolve(import.meta.dirname, '..');

function fail(message) {
  console.error(`package: ${message}`);
  process.exit(1);
}

async function main() {
  const usage = `node scripts/package.mjs --target <${Object.keys(TARGETS).join('|')}> [--engine-dir DIR] [--editor-dir DIR] [--pgvector-dir DIR]`;
  const values = parseCliArgs('package', usage, {
    target: { type: 'string' },
    'engine-dir': { type: 'string' },
    'editor-dir': { type: 'string' },
    'pgvector-dir': { type: 'string' },
  });
  const target = values.target;
  if (!target || !(target in TARGETS)) fail(`--target must be one of ${Object.keys(TARGETS).join(', ')}\nusage: ${usage}`);
  const engineDir = path.resolve(values['engine-dir'] ?? path.join(appDir, 'build', 'engine'));
  const manifestPath = path.join(engineDir, 'BUNDLE.json');
  if (!fs.existsSync(manifestPath)) fail(`no engine bundle at ${engineDir} (BUNDLE.json is missing)`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.target !== target) fail(`the engine bundle is for ${manifest.target}, not ${target}`);
  const editorDir = path.resolve(values['editor-dir'] ?? path.join(appDir, 'build', 'editor'));
  const editorManifestPath = path.join(editorDir, 'EDITOR.json');
  if (!fs.existsSync(editorManifestPath)) fail(`no editor bundle at ${editorDir} (EDITOR.json is missing; see editor/workspace/scripts/bundle.mjs)`);
  const editor = JSON.parse(fs.readFileSync(editorManifestPath, 'utf8'));
  if (editor.schema !== 'ael-editor-bundle/1') fail(`the editor bundle in ${editorDir} has schema ${editor.schema}, not ael-editor-bundle/1`);
  if (editor.target !== target) fail(`the editor bundle is for ${editor.target}, not ${target}`);
  if (!fs.existsSync(path.join(appDir, 'out', 'main', 'index.js'))) fail('run `pnpm build` first');
  const pgvectorDir = path.resolve(values['pgvector-dir'] ?? path.join(appDir, 'build', 'pgvector'));
  const pgvectorManifest = path.join(pgvectorDir, 'PGVECTOR.json');
  let pgvector = null;
  if (fs.existsSync(pgvectorManifest)) {
    pgvector = JSON.parse(fs.readFileSync(pgvectorManifest, 'utf8'));
    if (pgvector.target !== target) fail(`pgvector in ${pgvectorDir} is for ${pgvector.target}, not ${target}`);
  } else if (values['pgvector-dir']) {
    fail(`no pgvector build at ${pgvectorDir} (PGVECTOR.json is missing)`);
  } else {
    console.warn(`package: no pgvector at ${pgvectorDir}; this build will not offer PostgreSQL`);
  }

  const { platform, arch } = TARGETS[target];
  const mac = platform === Platform.MAC;
  await build({
    projectDir: appDir,
    targets: platform.createTarget('dir', arch),
    config: {
      appId: 'io.github.mkshk.ael',
      productName: 'AEL',
      copyright: 'Copyright © 2026 mkshk',
      directories: { output: 'release' },
      files: ['out/**/*', 'package.json'],
      asar: true,
      extraResources: [
        { from: engineDir, to: 'engine', filter: ['**/*'] },
        { from: editorDir, to: 'editor', filter: ['**/*'] },
        ...(pgvector ? [{ from: pgvectorDir, to: 'pgvector', filter: ['**/*'] }] : []),
        // The built-in packs (engine/docs/PACKS.md), as folders; a run's .ael folder is never shipped.
        { from: path.join(appDir, '..', 'packs'), to: 'packs', filter: ['*/**/*', '!**/.ael', '!**/.ael/**'] },
        // The optional modules' manifests, locks, runners and graphs (docs/modules.md): what to install,
        // not the modules themselves, which download only when the person asks for one.
        { from: path.join(appDir, '..', 'modules'), to: 'modules', filter: ['**/*', '!**/__pycache__', '!**/__pycache__/**'] },
      ],
      electronLanguages: ['en-US'],
      npmRebuild: false,
      nodeGypRebuild: false,
      publish: null,
      // Unsigned builds re-sign ad hoc after the fuses are flipped, which Apple Silicon requires.
      electronFuses: { ...FUSES, resetAdHocDarwinSignature: mac },
      // The sign-in link (ael://auth/callback). On macOS this goes into Info.plist, which
      // macOS needs before it hands the link to the app; the app registers itself at runtime.
      protocols: [{ name: 'AEL sign-in link', schemes: ['ael'] }],
      mac: { identity: null, category: 'public.app-category.developer-tools' },
      linux: { executableName: 'ael', category: 'Development' },
    },
  });
  const extras = pgvector ? `, pgvector ${pgvector.pgvector} for PostgreSQL ${pgvector.postgres}` : '';
  console.log(`package: built ${target} with engine ${manifest.version}, editor Theia ${editor.theia} on Node.js ${editor.node}${extras} in ${path.join(appDir, 'release')}`);
}

main().catch((error) => fail(error?.stack ?? String(error)));
