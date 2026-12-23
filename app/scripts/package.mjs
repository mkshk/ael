// Builds the unpacked desktop app for one target, with the engine bundle inside it.
//
//   node scripts/package.mjs --target linux-x64 --engine-dir build/engine
//
// --engine-dir is an extracted engine bundle (docs/engine-bundle.md) for the same target.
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
  const usage = `node scripts/package.mjs --target <${Object.keys(TARGETS).join('|')}> [--engine-dir DIR]`;
  const values = parseCliArgs('package', usage, { target: { type: 'string' }, 'engine-dir': { type: 'string' } });
  const target = values.target;
  if (!target || !(target in TARGETS)) fail(`--target must be one of ${Object.keys(TARGETS).join(', ')}\nusage: ${usage}`);
  const engineDir = path.resolve(values['engine-dir'] ?? path.join(appDir, 'build', 'engine'));
  const manifestPath = path.join(engineDir, 'BUNDLE.json');
  if (!fs.existsSync(manifestPath)) fail(`no engine bundle at ${engineDir} (BUNDLE.json is missing)`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.target !== target) fail(`the engine bundle is for ${manifest.target}, not ${target}`);
  if (!fs.existsSync(path.join(appDir, 'out', 'main', 'index.js'))) fail('run `pnpm build` first');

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
      extraResources: [{ from: engineDir, to: 'engine', filter: ['**/*'] }],
      electronLanguages: ['en-US'],
      npmRebuild: false,
      nodeGypRebuild: false,
      publish: null,
      // Unsigned builds re-sign ad hoc after the fuses are flipped, which Apple Silicon requires.
      electronFuses: { ...FUSES, resetAdHocDarwinSignature: mac },
      mac: { identity: null, category: 'public.app-category.developer-tools' },
      linux: { executableName: 'ael', category: 'Development' },
    },
  });
  console.log(`package: built ${target} with engine ${manifest.version} in ${path.join(appDir, 'release')}`);
}

main().catch((error) => fail(error?.stack ?? String(error)));
