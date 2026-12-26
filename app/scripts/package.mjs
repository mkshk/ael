// Builds the desktop app for one target, with the engine and editor bundles inside it.
//
//   node scripts/package.mjs --target linux-x64 [--installers] [--engine-dir build/engine] [--editor-dir build/editor] [--pgvector-dir build/pgvector]
//
// --engine-dir is an extracted engine bundle (docs/engine-bundle.md) for the same target.
// --editor-dir is the Workspace editor bundle for the same target (editor/workspace/scripts/bundle.mjs).
// --pgvector-dir is pgvector built for the same target (scripts/pgvector/build.py); setup adds
// it to the PostgreSQL it installs. Without it, setup offers no PostgreSQL (docs/catalog.md).
// Run `pnpm build` first. The unpacked app lands in release/ (linux-unpacked, win-unpacked, mac,
// mac-arm64). With --installers it also builds what a release ships (docs/RELEASING.md):
//
//   linux-x64   AEL-<version>-linux-x64.AppImage, .deb and .tar.gz
//   win-x64     AEL-<version>-win-x64.exe (NSIS, per user, no admin) and .zip (portable)
//   mac-*       AEL-<version>-mac-<arch>.dmg and .zip
//
// plus electron-builder's update metadata (latest*.yml, .blockmap files) for electron-updater.
//
// Signing switches itself on when the release workflow passes credentials, and is off otherwise
// (docs/decisions/0017-packaging-signing-updates.md):
//   macOS    CSC_LINK + CSC_KEY_PASSWORD (Developer ID Application, .p12); notarisation with
//            APPLE_API_KEY (path to the .p8), APPLE_API_KEY_ID and APPLE_API_ISSUER. Without them
//            every Mach-O file is signed ad hoc, which Apple Silicon needs to run it at all.
//   Windows  Azure Artifact Signing (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET with
//            AEL_AZURE_ENDPOINT, AEL_AZURE_ACCOUNT, AEL_AZURE_PROFILE, AEL_AZURE_PUBLISHER), or a
//            certificate in WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD. Without them, unsigned.
//
// The Electron fuses are set on every build (docs/desktop-app.md). THIRD_PARTY_NOTICES.txt and a
// CycloneDX SBOM of everything inside are generated first (scripts/notices.mjs) and ship in
// resources/notices, with resources/build.json saying what this build is.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Arch, build, Platform } from 'electron-builder';
import { parseCliArgs } from './cli-args.mjs';
import { writeNotices } from './notices.mjs';

export const TARGETS = {
  'linux-x64': { platform: Platform.LINUX, arch: Arch.x64, installers: ['AppImage', 'deb', 'tar.gz'] },
  'win-x64': { platform: Platform.WINDOWS, arch: Arch.x64, installers: ['nsis', 'zip'] },
  'mac-x64': { platform: Platform.MAC, arch: Arch.x64, installers: ['dmg', 'zip'] },
  'mac-arm64': { platform: Platform.MAC, arch: Arch.arm64, installers: ['dmg', 'zip'] },
};

/** Where releases and update checks come from (plan section 4: the only update traffic). */
export const PUBLISH = { provider: 'github', owner: 'mkshk', repo: 'ael', releaseType: 'draft' };

/** The deb's Maintainer field; a project address, see docs/RELEASING.md. */
const MAINTAINER = 'AEL <support@ael.run>';

// Files that are not code, so not signed on macOS (osx-sign would otherwise sign every non-text
// file, storing signatures of .pyc files and pictures in extended attributes).
const MAC_SIGN_IGNORE = ['\\.(pyc|png|jpe?g|gif|svg|ico|icns|woff2?|ttf|otf|eot|wasm|gz|zip|pak|dat|bin|db|sqlite)$'];

// Signing credentials. CI passes an empty string when a secret is not set; that means "not set".
const SIGNING_ENV = [
  'CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD',
  'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER',
  'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET',
  'AEL_AZURE_ENDPOINT', 'AEL_AZURE_ACCOUNT', 'AEL_AZURE_PROFILE', 'AEL_AZURE_PUBLISHER',
];

/** What signing this build gets, from the environment (empty values count as unset). */
export function signingPlan(target, env) {
  const set = (name) => typeof env[name] === 'string' && env[name].trim() !== '';
  const mac = target.startsWith('mac-');
  const win = target.startsWith('win-');
  const macIdentity = mac && (set('CSC_LINK') || set('CSC_NAME'));
  const notarize = macIdentity && ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'].every(set);
  const azure = win && ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AEL_AZURE_ENDPOINT', 'AEL_AZURE_ACCOUNT', 'AEL_AZURE_PROFILE', 'AEL_AZURE_PUBLISHER'].every(set);
  const certificate = win && !azure && (set('WIN_CSC_LINK') || set('CSC_LINK'));
  return {
    mac: mac ? (macIdentity ? 'developer-id' : 'ad-hoc') : null,
    notarize: Boolean(notarize),
    win: win ? (azure ? 'azure' : certificate ? 'certificate' : 'unsigned') : null,
    signed: Boolean(macIdentity || azure || certificate),
  };
}

/** The artifact file name pattern: AEL-<version>-<target>.<ext>, which web/lib/releases.ts expects. */
export function artifactName(target) {
  return `AEL-\${version}-${target}.\${ext}`;
}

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
  const usage = `node scripts/package.mjs --target <${Object.keys(TARGETS).join('|')}> [--installers] [--engine-dir DIR] [--editor-dir DIR] [--pgvector-dir DIR]`;
  const values = parseCliArgs('package', usage, {
    target: { type: 'string' },
    installers: { type: 'boolean', default: false },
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

  const { platform, arch, installers } = TARGETS[target];
  const mac = platform === Platform.MAC;
  const version = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version;

  // Empty secrets from CI are unset; signing then stays off (or ad hoc on macOS).
  for (const name of SIGNING_ENV) if (name in process.env && !process.env[name]?.trim()) delete process.env[name];
  const signing = signingPlan(target, process.env);
  // electron-builder skips macOS signing in pull-request builds unless CSC_FOR_PULL_REQUEST is set, to
  // keep a certificate away from forks. An ad hoc signature uses no certificate, and the pull-request
  // checks (scripts/check-installers.mjs) must see the signature a release gets, so it is forced there.
  if (signing.mac === 'ad-hoc' && values.installers) process.env.CSC_FOR_PULL_REQUEST = 'true';
  if (signing.win === 'certificate' && !process.env.WIN_CSC_LINK) process.env.WIN_CSC_LINK = process.env.CSC_LINK;

  // What this build is, for the app's updater (src/main/updates) and for anyone reading it.
  const generated = path.join(appDir, 'build', 'generated', target);
  fs.rmSync(generated, { recursive: true, force: true });
  fs.mkdirSync(path.join(generated, 'notices'), { recursive: true });
  const buildInfo = {
    schema: 'ael-build/1',
    version,
    target,
    commit: process.env.GITHUB_SHA || gitCommit(),
    engine: manifest.version,
    signing: { mac: signing.mac, notarized: signing.notarize, win: signing.win },
    installers: values.installers ? installers : [],
  };
  fs.writeFileSync(path.join(generated, 'build.json'), `${JSON.stringify(buildInfo, null, 2)}\n`);
  const notices = writeNotices({ appDir, target, version, engineDir, editorDir, pgvectorDir: pgvector ? pgvectorDir : null, outDir: path.join(generated, 'notices') });

  await build({
    projectDir: appDir,
    targets: platform.createTarget(values.installers ? installers : 'dir', arch),
    // Update metadata is written, never uploaded: the release workflow uploads it (docs/RELEASING.md).
    publish: 'never',
    config: {
      appId: 'io.github.mkshk.ael',
      productName: 'AEL',
      copyright: 'Copyright © 2026 mkshk',
      directories: { output: 'release', buildResources: 'packaging' },
      files: ['out/**/*', 'package.json'],
      asar: true,
      artifactName: artifactName(target),
      extraResources: [
        { from: engineDir, to: 'engine', filter: ['**/*'] },
        { from: editorDir, to: 'editor', filter: ['**/*'] },
        ...(pgvector ? [{ from: pgvectorDir, to: 'pgvector', filter: ['**/*'] }] : []),
        // The built-in packs (engine/docs/PACKS.md), as folders; a run's .ael folder is never shipped.
        { from: path.join(appDir, '..', 'packs'), to: 'packs', filter: ['*/**/*', '!**/.ael', '!**/.ael/**'] },
        // The optional modules' manifests, locks, runners and graphs (docs/modules.md): what to install,
        // not the modules themselves, which download only when the person asks for one.
        { from: path.join(appDir, '..', 'modules'), to: 'modules', filter: ['**/*', '!**/__pycache__', '!**/__pycache__/**'] },
        // build.json, the notices and the SBOM, written above.
        { from: generated, to: '.', filter: ['build.json', 'notices/**/*'] },
        // The window icon on Linux, where the window manager takes it from the window.
        { from: path.join(appDir, 'packaging', 'icon.png'), to: 'icon.png' },
      ],
      electronLanguages: ['en-US'],
      npmRebuild: false,
      nodeGypRebuild: false,
      publish: PUBLISH,
      // Ad hoc or Developer ID signatures are made after the fuses are flipped; an unsigned dir build
      // (no installers) still needs the ad hoc signature Apple Silicon requires.
      electronFuses: { ...FUSES, resetAdHocDarwinSignature: mac },
      // The sign-in link (ael://auth/callback). On macOS this goes into Info.plist, which
      // macOS needs before it hands the link to the app; the deb's desktop file registers it on Linux.
      protocols: [{ name: 'AEL sign-in link', schemes: ['ael'] }],
      // The static AppImage runtime: no libfuse2 needed on the computer (Ubuntu 22.04 and later do
      // not install it). Labelled beta by electron-builder 26.18.0; see decision 0017.
      toolsets: { appimage: '1.0.3' },
      mac: {
        category: 'public.app-category.developer-tools',
        darkModeSupport: true,
        minimumSystemVersion: '13.0',
        hardenedRuntime: true,
        // Developer ID from CSC_LINK when the release workflow has it; otherwise an ad hoc signature
        // on every Mach-O file. electron-builder's default entitlements (JIT, unsigned executable memory
        // and no library validation) apply to the app and every program inside it.
        ...(signing.mac === 'ad-hoc' ? { identity: '-' } : {}),
        notarize: signing.notarize,
        signIgnore: MAC_SIGN_IGNORE,
        // An unsigned dir build for a quick check needs no signing pass at all.
        ...(!values.installers && signing.mac === 'ad-hoc' ? { identity: null } : {}),
      },
      dmg: { writeUpdateInfo: false },
      win: {
        legalTrademarks: 'AEL',
        ...(signing.win === 'azure'
          ? {
              azureSignOptions: {
                endpoint: process.env.AEL_AZURE_ENDPOINT,
                codeSigningAccountName: process.env.AEL_AZURE_ACCOUNT,
                certificateProfileName: process.env.AEL_AZURE_PROFILE,
                publisherName: process.env.AEL_AZURE_PUBLISHER,
              },
            }
          : {}),
        // When signing: the Python, Node.js and native modules inside too, not only .exe files.
        ...(signing.win !== 'unsigned' ? { signExts: ['.dll', '.node', '.pyd'] } : {}),
      },
      nsis: {
        // Per user, no admin, ever (plan M9): %LOCALAPPDATA%\Programs\AEL. packaging/installer.nsh names
        // the folder AEL; electron-builder would name it after package.json's "name".
        include: 'packaging/installer.nsh',
        oneClick: true,
        perMachine: false,
        allowElevation: false,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: 'AEL',
        // Uninstalling asks whether to delete the person's data, No by default, and removes what AEL
        // registered (packaging/installer.nsh; docs/desktop-app.md, "Uninstalling"). electron-builder's own
        // deletion stays off: it would delete without asking.
        deleteAppDataOnUninstall: false,
      },
      linux: {
        executableName: 'ael',
        icon: 'packaging/icons',
        category: 'Development',
        maintainer: MAINTAINER,
        vendor: 'AEL',
        synopsis: 'Agent Execution Language: local AI agents you can read and approve',
        description: 'The AEL desktop app: write, check and run AEL workflows and agents with local models.',
      },
      deb: { packageName: 'ael', priority: 'optional' },
    },
  });
  const extras = pgvector ? `, pgvector ${pgvector.pgvector} for PostgreSQL ${pgvector.postgres}` : '';
  const signed = signing.mac ? `macOS signature ${signing.mac}${signing.notarize ? ', notarised' : ''}` : signing.win ? `Windows signature ${signing.win}` : 'Linux';
  console.log(`package: built ${target} ${version} with engine ${manifest.version}, editor Theia ${editor.theia} on Node.js ${editor.node}${extras}; ${signed}; ${notices.components} third-party components in the notices; in ${path.join(appDir, 'release')}`);
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appDir, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error) => fail(error?.stack ?? String(error)));
}
