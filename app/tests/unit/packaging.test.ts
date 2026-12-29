// Packaging (scripts/package.mjs, notices.mjs, check-installers.mjs; docs/RELEASING.md): signing switches on
// only with complete secrets, installer names match what the website reads, licence texts match their
// pinned hashes, and notices and the SBOM come out as the release expects.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { artifactName, FUSES, PUBLISH, signingPlan, TARGETS } from '../../scripts/package.mjs';
import { parseUpdateYaml } from '../../scripts/check-installers.mjs';
import { downloadedComponents, lockPackages, missingTexts, parseViteLicences, readmeLicence, renderNotices, renderSbom, type Component } from '../../scripts/notices.mjs';
import { changesFile, checksums, expectedInstallers, mergeMacYaml, releaseNotes } from '../../scripts/release.mjs';
import os from 'node:os';

const packaging = path.resolve(import.meta.dirname, '../../packaging');
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(packaging, file), 'utf8'));

describe('signingPlan', () => {
  it('builds the unsigned beta when no secrets are set', () => {
    expect(signingPlan('mac-arm64', {})).toEqual({ mac: 'ad-hoc', notarize: false, win: null, signed: false });
    expect(signingPlan('win-x64', {})).toEqual({ mac: null, notarize: false, win: 'unsigned', signed: false });
    expect(signingPlan('linux-x64', { CSC_LINK: 'x' })).toEqual({ mac: null, notarize: false, win: null, signed: false });
  });

  it('signs macOS with a Developer ID, and notarises only with the whole App Store Connect key', () => {
    expect(signingPlan('mac-x64', { CSC_LINK: 'cert' })).toMatchObject({ mac: 'developer-id', notarize: false, signed: true });
    expect(signingPlan('mac-x64', { CSC_LINK: 'cert', APPLE_API_KEY: '/k.p8', APPLE_API_KEY_ID: 'id' })).toMatchObject({ notarize: false });
    expect(signingPlan('mac-x64', { CSC_LINK: 'cert', APPLE_API_KEY: '/k.p8', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'iss' })).toMatchObject({ notarize: true });
    // GitHub passes an unset secret as an empty string.
    expect(signingPlan('mac-x64', { CSC_LINK: '  ', APPLE_API_KEY: '' })).toMatchObject({ mac: 'ad-hoc', signed: false });
  });

  it('signs Windows with Azure Artifact Signing when all of it is set, else with a certificate', () => {
    const azure = { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's', AEL_AZURE_ENDPOINT: 'e', AEL_AZURE_ACCOUNT: 'a', AEL_AZURE_PROFILE: 'p', AEL_AZURE_PUBLISHER: 'CN=x' };
    expect(signingPlan('win-x64', azure)).toMatchObject({ win: 'azure', signed: true });
    expect(signingPlan('win-x64', { ...azure, AEL_AZURE_PROFILE: '' })).toMatchObject({ win: 'unsigned', signed: false });
    expect(signingPlan('win-x64', { WIN_CSC_LINK: 'pfx' })).toMatchObject({ win: 'certificate', signed: true });
  });
});

describe('the release layout', () => {
  it('names installers AEL-<version>-<target>.<ext>, as the website reads them (web/tests/releases.test.ts)', () => {
    expect(artifactName('win-x64')).toBe('AEL-${version}-win-x64.${ext}');
  });

  it('publishes drafts to this repository, which the updater reads', () => {
    expect(PUBLISH).toEqual({ provider: 'github', owner: 'mkshk', repo: 'ael', releaseType: 'draft' });
  });

  it('keeps Node.js out of the packaged app (fuses)', () => {
    expect(FUSES).toMatchObject({ runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, onlyLoadAppFromAsar: true, enableEmbeddedAsarIntegrityValidation: true });
  });

  it('has a size budget for every installer of every target', () => {
    const budget = readJson('size-budget.json');
    const ext: Record<string, string> = { nsis: 'exe', AppImage: 'AppImage', deb: 'deb', 'tar.gz': 'tar.gz', zip: 'zip', dmg: 'dmg' };
    for (const [target, { installers }] of Object.entries(TARGETS)) {
      expect(Object.keys(budget.targets[target]).sort(), target).toEqual(installers.map((i) => ext[i]).sort());
      for (const mib of Object.values(budget.targets[target])) expect(mib).toBeGreaterThan(100);
    }
  });
});

describe('licence texts', () => {
  it('match the SHA-256 their JSON pins, and every text is used', () => {
    const native = readJson('native-components.json');
    const overrides = readJson('licence-overrides.json');
    const pinned = { ...native.texts, ...overrides.texts } as Record<string, { sha256: string }>;
    for (const [file, { sha256 }] of Object.entries(pinned)) {
      const text = fs.readFileSync(path.join(packaging, 'licences', file));
      expect(crypto.createHash('sha256').update(text).digest('hex'), file).toBe(sha256);
    }
    const files = fs.readdirSync(path.join(packaging, 'licences')).filter((f) => f.endsWith('.txt'));
    expect(files.sort()).toEqual(Object.keys(pinned).sort());
  });

  it('name a text for every native library the engine bundle links', () => {
    const native = readJson('native-components.json');
    for (const c of [...native.python, ...native.psycopg]) {
      expect(c.texts.length, c.name).toBeGreaterThan(0);
      for (const t of c.texts) expect(native.texts[t], `${c.name}: ${t}`).toBeDefined();
    }
  });
});

describe('notices helpers', () => {
  it('reads a README licence section only when it holds a licence text', () => {
    expect(readmeLicence('# x\n\n## License\n\nMIT © 2020 Someone\n\nCopyright (c) 2020 Someone\n\n## Other\n')).toBe('MIT © 2020 Someone\n\nCopyright (c) 2020 Someone');
    expect(readmeLicence('License\n-------\n\nPermission is hereby granted, free of charge\n')).toBe('Permission is hereby granted, free of charge');
    expect(readmeLicence('## License\n\nMIT\n')).toBeNull();
    expect(readmeLicence('no licence here')).toBeNull();
  });

  it("reads Vite's licence output", () => {
    const md = '# Licenses\n\n## react - 19.2.0 (MIT)\n\nMIT License\n\nCopyright (c) Meta\n\n## @scope/pkg - 1.0.0-beta.1 (Apache-2.0 OR MIT)\n';
    expect(parseViteLicences(md)).toEqual([
      { name: 'react', version: '19.2.0', licence: 'MIT', text: 'MIT License\n\nCopyright (c) Meta' },
      { name: '@scope/pkg', version: '1.0.0-beta.1', licence: 'Apache-2.0 OR MIT', text: '' },
    ]);
    expect(() => parseViteLicences('## nonsense\n')).toThrow(/cannot read/);
    // The Blue Oak Model License has sections of its own.
    const blueOak = '## graceful-fs - 4.2.12 (BlueOak-1.0.0)\n\n# Blue Oak Model License\n\n## Purpose\n\nThis license gives everyone...\n\n## sax - 1.8.1 (BlueOak-1.0.0)\n\nsame\n';
    expect(parseViteLicences(blueOak).map((p) => [p.name, p.text.split('\n')[0]])).toEqual([
      ['graceful-fs', '# Blue Oak Model License'],
      ['sax', 'same'],
    ]);
    expect(parseViteLicences(blueOak)[0]?.text).toContain('## Purpose');
  });

  it('reads the pinned versions of a uv lock', () => {
    expect(lockPackages('# comment\nnumpy==2.3.0 \\\n    --hash=sha256:aa\ntorch==2.9.1+cu128 ; sys_platform == "linux"\n-e ./local\n')).toEqual([
      { name: 'numpy', version: '2.3.0' },
      { name: 'torch', version: '2.9.1+cu128' },
    ]);
  });

  const lib = (name: string, texts: string[] = ['MIT text']): Component => ({ part: 'app', name, version: '1.0.0', licence: 'MIT', purl: `pkg:npm/${name}@1.0.0`, texts: texts.map((text) => ({ label: 'LICENSE', text })) });

  it('finds bundled components without a text, Chromium aside', () => {
    expect(missingTexts([lib('a'), lib('b', []), { ...lib('Chromium', []), part: 'electron' }]).map((c) => c.name)).toEqual(['b']);
  });

  it('writes each licence text once, and the SBOM with bundled and downloaded parts', () => {
    const downloaded: Component[] = [{ part: 'download', group: 'Setup', name: 'Ollama', version: '0.13.0', licence: 'MIT', texts: [] }];
    const notices = renderNotices({ version: '0.1.0', target: 'linux-x64', bundled: [lib('a'), lib('b')], downloaded });
    expect(notices.startsWith('AEL 0.1.0 for linux-x64: third-party notices')).toBe(true);
    expect(notices.match(/MIT text/g)).toHaveLength(1);
    expect(notices).toContain('a 1.0.0: MIT, text [1]');
    expect(notices).toContain('Ollama 0.13.0: MIT');
    const sbom = renderSbom({ version: '0.1.0', target: 'linux-x64', commit: 'abc', timestamp: '2026-12-25T00:00:00.000Z', bundled: [lib('a')], downloaded });
    expect(sbom).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.6', metadata: { component: { name: 'AEL', version: '0.1.0' } } });
    expect(sbom.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(renderSbom({ version: '0.1.0', target: 'linux-x64', commit: 'abc', timestamp: 'x', bundled: [], downloaded: [] }).serialNumber).toBe(sbom.serialNumber);
    expect(sbom.components.map((c) => [c.name, c.scope, c.properties[0]?.value])).toEqual([
      ['a', 'required', 'bundled'],
      ['Ollama', 'optional', 'downloaded'],
    ]);
  });

  it("lists what each target downloads from the repository's own catalogs and modules", () => {
    const repoDir = path.resolve(import.meta.dirname, '../../..');
    for (const target of Object.keys(TARGETS)) {
      const downloaded = downloadedComponents(repoDir, target);
      const ts = downloaded.filter((c) => c.group === 'Module: TypeScript language server, archives');
      const platform = { 'linux-x64': 'linux-x64', 'win-x64': 'win32-x64', 'mac-x64': 'darwin-x64', 'mac-arm64': 'darwin-arm64' }[target];
      // a language server has no Python lock: its pinned archive is listed with its hash and licence
      expect(ts.map((c) => [c.name, c.version, c.licence, c.purl])).toEqual([
        [`@typescript/typescript-${platform}`, '7.1.2', 'Apache-2.0', `pkg:npm/%40typescript/typescript-${platform}@7.1.2`],
      ]);
      expect(ts[0]?.hashes?.['SHA-256']).toMatch(/^[0-9a-f]{64}$/);
      const pyright = downloaded.find((c) => c.group === 'Module: Python language server, archives');
      expect(pyright).toMatchObject({ name: 'pyright', version: '1.1.414', licence: 'MIT', purl: 'pkg:npm/pyright@1.1.414' });
      const comfy = downloaded.find((c) => c.group === 'Module: Images and video, archives');
      expect(comfy).toMatchObject({ name: 'Comfy-Org/ComfyUI', version: '0.50.0', purl: 'pkg:github/Comfy-Org/ComfyUI@v0.50.0' });
      expect(comfy?.licence).toBeTruthy();
    }
  });
});

describe('parseUpdateYaml', () => {
  it("reads electron-builder's latest*.yml", () => {
    const yml = [
      'version: 0.1.0',
      'files:',
      '  - url: AEL-0.1.0-linux-x64.AppImage',
      '    sha512: f5ZaQQ==',
      '    size: 252990573',
      '    blockMapSize: 264817',
      '  - url: AEL-0.1.0-linux-x64.deb',
      '    sha512: FJTCBw==',
      '    size: 213958172',
      'path: AEL-0.1.0-linux-x64.AppImage',
      'sha512: f5ZaQQ==',
      "releaseDate: '2026-12-25T19:32:38.677Z'",
      '',
    ].join('\n');
    expect(parseUpdateYaml(yml)).toEqual({
      version: '0.1.0',
      path: 'AEL-0.1.0-linux-x64.AppImage',
      sha512: 'f5ZaQQ==',
      files: [
        { url: 'AEL-0.1.0-linux-x64.AppImage', sha512: 'f5ZaQQ==', size: 252990573, blockMapSize: 264817 },
        { url: 'AEL-0.1.0-linux-x64.deb', sha512: 'FJTCBw==', size: 213958172 },
      ],
    });
    expect(parseUpdateYaml("version: '0.2.0-beta.1'\n").version).toBe('0.2.0-beta.1');
  });
});

describe('the draft release (scripts/release.mjs)', () => {
  it('expects every installer of every target', () => {
    expect(expectedInstallers('0.1.0').sort()).toEqual(
      [
        'AEL-0.1.0-linux-x64.AppImage',
        'AEL-0.1.0-linux-x64.deb',
        'AEL-0.1.0-linux-x64.tar.gz',
        'AEL-0.1.0-mac-arm64.dmg',
        'AEL-0.1.0-mac-arm64.zip',
        'AEL-0.1.0-mac-x64.dmg',
        'AEL-0.1.0-mac-x64.zip',
        'AEL-0.1.0-win-x64.exe',
        'AEL-0.1.0-win-x64.zip',
      ].sort(),
    );
  });

  it('merges the Intel and Apple silicon update files into one latest-mac.yml', () => {
    const yml = (arch: string, sha: string, size: number) =>
      `version: 0.1.0\nfiles:\n  - url: AEL-0.1.0-mac-${arch}.zip\n    sha512: ${sha}\n    size: ${size}\n    blockMapSize: 9\npath: AEL-0.1.0-mac-${arch}.zip\nsha512: ${sha}\nreleaseDate: '2026-12-25T10:00:00.000Z'\n`;
    const merged = mergeMacYaml([yml('arm64', 'ARM==', 2), yml('x64', 'X64==', 1)]);
    expect(parseUpdateYaml(merged)).toEqual({
      version: '0.1.0',
      path: 'AEL-0.1.0-mac-x64.zip',
      sha512: 'X64==',
      files: [
        { url: 'AEL-0.1.0-mac-x64.zip', sha512: 'X64==', size: 1, blockMapSize: 9 },
        { url: 'AEL-0.1.0-mac-arm64.zip', sha512: 'ARM==', size: 2, blockMapSize: 9 },
      ],
    });
    expect(merged).toContain("releaseDate: '2026-12-25T10:00:00.000Z'");
    expect(() => mergeMacYaml([yml('x64', 'A', 1), yml('arm64', 'B', 1).replace('0.1.0', '0.2.0')])).toThrow(/different versions/);
  });

  it('writes SHA256SUMS that sha256sum -c reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-sums-'));
    try {
      fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), 'old');
      expect(checksums(dir)).toBe(
        'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb  a.txt\n3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d  b.txt\n',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says in the notes whether this build is signed, and links every installer', () => {
    const unsigned = { engine: '0.7.0', signing: { mac: 'ad-hoc', notarized: false, win: null } };
    const notes = releaseNotes({ version: '0.1.0', builds: { 'linux-x64': { ...unsigned, signing: { mac: null, notarized: false, win: null } }, 'win-x64': { ...unsigned, signing: { mac: null, notarized: false, win: 'unsigned' } }, 'mac-x64': unsigned, 'mac-arm64': unsigned } });
    expect(notes).toContain('this build is not signed by Apple yet');
    expect(notes).toContain('**Open Anyway**');
    expect(notes).toContain('**Run anyway**');
    expect(notes).toContain('The AEL engine 0.7.0 and');
    for (const name of expectedInstallers('0.1.0')) expect(notes).toContain(`https://github.com/mkshk/ael/releases/download/v0.1.0/${name}`);
    const signed = { engine: '0.7.0', signing: { mac: 'developer-id', notarized: true, win: null } };
    const signedNotes = releaseNotes({ version: '0.1.0', builds: { 'mac-x64': signed, 'mac-arm64': signed, 'win-x64': { engine: '0.7.0', signing: { mac: null, notarized: false, win: 'azure' } } } });
    expect(signedNotes).toContain('notarised by Apple');
    expect(signedNotes).toContain('the installer and the app are signed');
    expect(signedNotes).not.toContain('Open Anyway');
    expect(signedNotes).not.toContain('## What is new');
  });

  it('puts what the version changes first, from docs/releases', () => {
    const builds = { 'linux-x64': { engine: '0.8.0', signing: { mac: null, notarized: false, win: null } } };
    const notes = releaseNotes({ version: '0.2.0', builds, changes: '- Tasks across your accounts.\n' });
    const at = notes.indexOf('## What is new\n\n- Tasks across your accounts.');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(notes.indexOf('## Downloads'));
    expect(changesFile('0.2.0')).toBe(path.resolve(import.meta.dirname, '../../../docs/releases/v0.2.0.md'));
    expect(fs.existsSync(changesFile(JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')).version))).toBe(true);
  });
});

describe('uninstalling (packaging/installer.nsh)', () => {
  const nsh = fs.readFileSync(path.join(packaging, 'installer.nsh'), 'utf8');

  it('names electron-updater\'s download folder as electron-builder does, here and in paths.ts', async () => {
    // app-builder-lib's AppInfo.updaterCacheDirName: the sanitized package name, lower case, "-updater"
    const { createRequire } = await import('node:module');
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
    const { sanitizeFileName } = createRequire(builder.resolve('app-builder-lib'))('builder-util/out/filename') as { sanitizeFileName(name: string): string };
    const name = JSON.parse(fs.readFileSync(path.resolve(packaging, '../package.json'), 'utf8')).name as string;
    const { UPDATER_CACHE_NAME } = await import('../../src/main/paths');
    expect(UPDATER_CACHE_NAME).toBe(`${sanitizeFileName(name).toLowerCase()}-updater`);
    expect(nsh).toContain(`!insertmacro aelRemoveTree "$LOCALAPPDATA\\${UPDATER_CACHE_NAME}"`);
  });

  it('asks before deleting the data, No by default, and never during an update', () => {
    const unInit = nsh.slice(nsh.indexOf('!macro customUnInit'), nsh.indexOf('!macroend', nsh.indexOf('!macro customUnInit')));
    expect(unInit).toContain('${IfNot} ${isUpdated}');
    expect(unInit).toMatch(/MessageBox MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON2 "Also delete your AEL data\?.*\/SD IDNO IDNO aelKeepData/);
    const unInstall = nsh.slice(nsh.indexOf('!macro customUnInstall'));
    expect(unInstall.indexOf('${IfNot} ${isUpdated}')).toBeLessThan(unInstall.indexOf('DeleteRegValue'));
    expect(unInstall).toMatch(/\$\{If\} \$aelDeleteData == 1\s+!insertmacro aelRemoveTree "\$LOCALAPPDATA\\AEL"\s+!insertmacro aelRemoveTree "\$APPDATA\\AEL"/);
  });

  it('deletes folders without following a junction or symbolic link in them', () => {
    // NSIS's RMDir /r follows junctions (the Windows installer check found it): the uninstall itself
    // never uses it, and removes its folders before electron-builder's own RMDir /r of %APPDATA%\AEL
    const code = nsh.split('\n').filter((line) => !line.trim().startsWith(';')).join('\n');
    expect(code.slice(code.indexOf('!macro customUnInstall'))).not.toMatch(/RMDir \/r/);
    const remove = code.slice(code.indexOf('!macro aelRemoveTree'), code.indexOf('!macroend', code.indexOf('!macro aelRemoveTree')));
    expect(remove).toContain("System::Call 'kernel32::GetFileAttributes(t \"${DIR}\")i .R5'");
    expect(remove).toMatch(/IntOp \$R4 \$R5 & 0x400\s+\$\{If\} \$R4 != 0\s+RMDir "\$\{DIR\}"/);
    expect(remove).toContain(`nsExec::Exec '"$SYSDIR\\cmd.exe" /d /c rd /s /q "\${DIR}"'`);
    expect(remove).not.toMatch(/RMDir \/r/);
  });

  it('removes only the login item and link handler that start this install', () => {
    const unInstall = nsh.slice(nsh.indexOf('!macro customUnInstall'));
    expect(unInstall).toContain('EnumRegValue $R7 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" $R6');
    expect(unInstall).toContain('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" $R7');
    expect(unInstall).toContain('DeleteRegKey HKCU "Software\\Classes\\ael"');
    expect(unInstall.match(/!insertmacro aelPointsIntoInstall/g)).toHaveLength(2);
  });
});
