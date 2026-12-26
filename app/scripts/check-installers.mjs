// Checks the installers scripts/package.mjs --installers built for one target (docs/RELEASING.md).
//
//   node scripts/check-installers.mjs --target linux-x64 [--launch] [--install]
//
// 1. Every installer the target ships is in release/, named AEL-<version>-<target>.<ext>, and
//    within its size budget (packaging/size-budget.json). The sizes go to the job summary in CI.
// 2. The update metadata (latest*.yml) names this version, and each file it lists is there with
//    the size and SHA-512 it says.
// 3. What each installer produces passes scripts/check-package.mjs (--dir), with --launch where the
//    machine can run it:
//    - linux: the AppImage extracted (and, with --launch, the AppImage itself run once), the deb's
//      files (control fields, the desktop file with the ael:// link, icons, the AppArmor profile),
//      the tar.gz extracted;
//    - win: the zip extracted; with --install, the NSIS installer run silently for this user, its
//      uninstall entry and shortcut checked, then uninstalled twice: silently, which must remove what
//      the app registered (login item, ael:// link, cache) and keep the data, and with
//      --delete-app-data, which must remove the data too without following a junction out of it;
//    - mac: the dmg mounted and the zip extracted, each AEL.app checked for a valid signature on
//      every Mach-O file (ad hoc, or Developer ID and notarised when build.json says so) and, with
//      --launch, its engine's Python run under that signature and the hardened runtime.
//    With --install on Linux the deb is also installed with apt and removed again (CI only: it
//    needs sudo).
//
// --install changes the machine (a per-user install on Windows, a system package on Linux), so only
// CI passes it.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs } from './cli-args.mjs';
import { TARGETS } from './package.mjs';

const appDir = path.resolve(import.meta.dirname, '..');
const release = path.join(appDir, 'release');

const EXT = { AppImage: 'AppImage', deb: 'deb', 'tar.gz': 'tar.gz', nsis: 'exe', zip: 'zip', dmg: 'dmg' };

/** The update metadata electron-builder writes for each OS. */
const UPDATE_FILE = { linux: 'latest-linux.yml', win: 'latest.yml', mac: 'latest-mac.yml' };

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`[check] ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mib = (bytes) => bytes / 1024 / 1024;

function hash(file, algorithm, encoding) {
  const h = crypto.createHash(algorithm);
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(8 * 1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      h.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest(encoding);
}

/** The few fields of electron-builder's update YAML that matter: version, and each file's url, sha512, size. */
export function parseUpdateYaml(text) {
  const out = { version: null, files: [], path: null, sha512: null };
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    let m;
    if ((m = line.match(/^version:\s*'?([^']+?)'?$/))) out.version = m[1];
    else if ((m = line.match(/^path:\s*(.+)$/))) out.path = m[1];
    else if ((m = line.match(/^sha512:\s*(.+)$/))) out.sha512 = m[1];
    else if ((m = line.match(/^\s+-\s+url:\s*(.+)$/))) {
      current = { url: m[1] };
      out.files.push(current);
    } else if (current && (m = line.match(/^\s+(sha512|size|blockMapSize):\s*(.+)$/))) current[m[1]] = m[1] === 'sha512' ? m[2] : Number(m[2]);
  }
  return out;
}

function runCheckPackage(target, dir, launch) {
  const args = [path.join(appDir, 'scripts', 'check-package.mjs'), '--target', target, '--dir', dir, ...(launch ? ['--launch'] : [])];
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: appDir });
  return check(`check-package passes on ${path.basename(dir) || dir}`, result.status === 0, `exit ${result.status}`);
}

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ael-installer-${label}-`));
}

function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

function readBuild(resources) {
  const file = path.join(resources, 'build.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

// ------------------------------------------------------------------------------------------ Linux

/** Runs the AppImage once (extract-and-run, so FUSE is not needed) until the engine is ready. */
async function runAppImage(file) {
  const data = tempDir('appimage-data');
  // Extract-and-run unpacks into $TMPDIR and cleans up only after a normal exit; this run is killed.
  const tmp = tempDir('appimage-tmp');
  const log = path.join(data, 'logs', 'app.log');
  const env = { ...process.env, AEL_DATA_DIR: data, APPIMAGE_EXTRACT_AND_RUN: '1', TMPDIR: tmp };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(file, [], { env, stdio: 'ignore', detached: true });
  try {
    const end = Date.now() + 120_000;
    let ready = null;
    while (Date.now() < end && !ready) {
      // A build with sign-in starts no engine until someone signs in.
      ready = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').match(/\[engine\] ready: pid (\d+)|\[auth\] sign-in with ([^\s,]+)/) : null;
      if (!ready) await sleep(500);
    }
    if (ready?.[2]) {
      check('the AppImage runs and waits for sign-in', true, `sign-in with ${ready[2]}`);
      return;
    }
    check('the AppImage runs and starts its engine', Boolean(ready), ready ? `engine pid ${ready[1]}` : 'no ready line');
    if (ready) {
      try {
        process.kill(Number(ready[1]), 'SIGTERM');
      } catch {
        // already gone
      }
    }
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    await sleep(1000);
    rm(data);
    rm(tmp);
  }
}

async function checkAppImage(target, file, launch) {
  const work = tempDir('appimage');
  try {
    execFileSync(file, ['--appimage-extract'], { cwd: work, stdio: 'ignore', env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '' } });
    const root = path.join(work, 'squashfs-root');
    check('the AppImage extracts', fs.existsSync(path.join(root, 'ael')) && fs.existsSync(path.join(root, 'AppRun')));
    const desktop = fs.readdirSync(root).find((f) => f.endsWith('.desktop'));
    check('the AppImage carries a desktop file', Boolean(desktop), desktop ?? 'none');
    runCheckPackage(target, root, launch);
    if (launch) await runAppImage(file);
  } finally {
    rm(work);
  }
}

function checkDebFiles(target, file, launch) {
  const work = tempDir('deb');
  try {
    const info = execFileSync('dpkg-deb', ['-f', file, 'Package', 'Version', 'Maintainer', 'Architecture'], { encoding: 'utf8' });
    const version = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version;
    check('the deb is package ael at this version for amd64', /Package: ael\n/.test(info) && info.includes(`Version: ${version}\n`) && /Architecture: amd64/.test(info), info.replace(/\n/g, '; '));
    execFileSync('dpkg-deb', ['-x', file, work]);
    const desktop = path.join(work, 'usr', 'share', 'applications', 'ael.desktop');
    const entry = fs.existsSync(desktop) ? fs.readFileSync(desktop, 'utf8') : '';
    check('the deb\'s desktop file opens ael:// links in the app', /^MimeType=.*x-scheme-handler\/ael;/m.test(entry) && /^Exec=\/opt\/AEL\/ael %U$/m.test(entry));
    const icons = [16, 32, 48, 64, 128, 256, 512].filter((n) => !fs.existsSync(path.join(work, 'usr', 'share', 'icons', 'hicolor', `${n}x${n}`, 'apps', 'ael.png')));
    check('the deb installs the icon at every size', icons.length === 0, icons.length ? `missing ${icons.join(', ')}` : '');
    check('the deb carries the AppArmor profile for Ubuntu 24.04 and later', fs.existsSync(path.join(work, 'opt', 'AEL', 'resources', 'apparmor-profile')));
    runCheckPackage(target, path.join(work, 'opt', 'AEL'), launch);
  } finally {
    rm(work);
  }
}

function checkDebInstall(target, file, launch) {
  const sudo = (args) => spawnSync('sudo', args, { stdio: 'inherit', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
  check('apt installs the deb', sudo(['apt-get', 'install', '-y', '-q', path.resolve(file)]).status === 0);
  try {
    check('/usr/bin/ael runs the app', fs.existsSync('/usr/bin/ael') && fs.realpathSync('/usr/bin/ael') === '/opt/AEL/ael');
    const apparmor = spawnSync('sudo', ['aa-status', '--enabled']).status === 0;
    if (apparmor) check('the AppArmor profile is installed', fs.existsSync('/etc/apparmor.d/ael'));
    runCheckPackage(target, '/opt/AEL', launch);
  } finally {
    check('apt removes it again', sudo(['apt-get', 'remove', '-y', '-q', 'ael']).status === 0 && !fs.existsSync('/opt/AEL/ael'));
  }
}

function checkTarGz(target, file, launch) {
  const work = tempDir('targz');
  try {
    execFileSync('tar', ['-xzf', file, '-C', work]);
    const dirs = fs.readdirSync(work);
    check('the tar.gz holds one folder', dirs.length === 1, dirs.join(', '));
    if (dirs.length === 1) runCheckPackage(target, path.join(work, dirs[0]), launch);
  } finally {
    rm(work);
  }
}

// ------------------------------------------------------------------------------------------ Windows

function checkWinZip(target, file, launch) {
  const work = tempDir('zip');
  try {
    // Windows 10 and later ship bsdtar, which reads zip files. Call it by its full path: the first tar on
    // the PATH can be Git's GNU tar, which takes "D:\..." for a remote host and cannot read zip files.
    const bsdtar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(bsdtar, ['-xf', file, '-C', work]);
    const root = fs.existsSync(path.join(work, 'AEL.exe')) ? work : path.join(work, fs.readdirSync(work)[0] ?? '');
    check('the zip holds AEL.exe', fs.existsSync(path.join(root, 'AEL.exe')));
    runCheckPackage(target, root, launch);
  } finally {
    rm(work);
  }
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const LINK_KEY = 'HKCU\\Software\\Classes\\ael';
const LOGIN_VALUE = 'io.github.mkshk.ael';
const FOREIGN_VALUE = 'AEL check: another program';

/** Writes registry values from a .reg file (UTF-16 with a byte order mark, as regedit writes them). */
function regImport(lines) {
  const dir = tempDir('reg');
  try {
    const file = path.join(dir, 'values.reg');
    fs.writeFileSync(file, Buffer.from(`\ufeff${['Windows Registry Editor Version 5.00', '', ...lines, ''].join('\r\n')}`, 'utf16le'));
    return spawnSync('reg', ['import', file], { encoding: 'utf8' }).status === 0;
  } finally {
    rm(dir);
  }
}

const regString = (text) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const regHas = (key, value) => spawnSync('reg', ['query', key, ...(value ? ['/v', value] : [])], { encoding: 'utf8' }).status === 0;

function listedUninstall(installDir) {
  const query = spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'AEL', '/d'], { encoding: 'utf8' });
  return { listed: query.status === 0 && query.stdout.toLowerCase().includes(path.join(installDir, 'Uninstall AEL.exe').toLowerCase()), stdout: query.stdout ?? '' };
}

/** What the app registers for this user (src/main/background.ts, src/main/auth/registrar.ts), as Electron writes it. */
function registerLikeTheApp(installDir) {
  const exe = path.join(installDir, 'AEL.exe');
  return regImport([
    `[${RUN_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}]`,
    `${regString(LOGIN_VALUE)}=${regString(`"${exe}" --background`)}`,
    `${regString(FOREIGN_VALUE)}=${regString(`"${path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'notepad.exe')}"`)}`,
    '',
    `[${APPROVED_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}]`,
    `${regString(LOGIN_VALUE)}=hex:02,00,00,00,00,00,00,00,00,00,00,00`,
    '',
    `[${LINK_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}]`,
    `@=${regString('URL:ael')}`,
    `"URL Protocol"=""`,
    '',
    `[${LINK_KEY.replace('HKCU', 'HKEY_CURRENT_USER')}\\shell\\open\\command]`,
    `@=${regString(`"${exe}" "%1"`)}`,
  ]);
}

async function install(file, installDir) {
  const started = Date.now();
  const result = spawnSync(file, ['/S'], { stdio: 'inherit' });
  return check('the installer runs silently, for this user, without admin', result.status === 0 && fs.existsSync(path.join(installDir, 'AEL.exe')), `exit ${result.status} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

async function uninstall(installDir, args) {
  const uninstaller = path.join(installDir, 'Uninstall AEL.exe');
  if (!fs.existsSync(uninstaller)) return false;
  spawnSync(uninstaller, args, { stdio: 'inherit' });
  // The uninstaller copies itself elsewhere and returns at once. Its last step removes the uninstall
  // entry: wait for that, and for the app to be gone.
  const end = Date.now() + 120_000;
  while (Date.now() < end && (fs.existsSync(path.join(installDir, 'AEL.exe')) || listedUninstall(installDir).listed)) await sleep(1000);
  await sleep(2000);
  return !fs.existsSync(path.join(installDir, 'AEL.exe'));
}

/** Files standing in for the person's data, the cache and electron-updater's downloads. */
function placeData(local, roaming) {
  const files = {
    profile: path.join(local, 'AEL', 'profiles', 'default', 'work', 'kept.txt'),
    settings: path.join(roaming, 'AEL', 'settings-kept.txt'),
    cache: path.join(local, 'AEL', 'Cache', 'gone.txt'),
    updates: path.join(local, '@aelapp-updater', 'pending', 'gone.txt'),
  };
  for (const file of Object.values(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'AEL installer check');
  }
  return files;
}

// The NSIS installer and uninstaller (packaging/installer.nsh; docs/desktop-app.md, "Uninstalling").
// Installs, checks, then uninstalls twice: once silently, which keeps the data and removes what the app
// registered; once with --delete-app-data, which also removes the data but does not follow a junction
// out of it. The question a person gets when they uninstall needs a click, so CI cannot answer it.
async function checkNsis(target, file, launch) {
  const local = process.env.LOCALAPPDATA;
  const roaming = process.env.APPDATA;
  const installDir = path.join(local, 'Programs', 'AEL');
  if (!check('no AEL is installed for this user yet', !fs.existsSync(installDir), installDir)) return;
  // The data checks delete %LOCALAPPDATA%\AEL and %APPDATA%\AEL: only where there was none before.
  const dataBefore = [path.join(local, 'AEL'), path.join(roaming, 'AEL')].filter((dir) => fs.existsSync(dir));
  const dataChecks = dataBefore.length === 0;
  if (!dataChecks) console.log(`[check] note: the data checks are skipped, AEL data is here already: ${dataBefore.join(', ')}`);
  const outside = tempDir('outside');
  try {
    if (!(await install(file, installDir))) return;
    const uninstaller = path.join(installDir, 'Uninstall AEL.exe');
    check('the uninstaller is there', fs.existsSync(uninstaller));
    const { listed, stdout } = listedUninstall(installDir);
    check('Windows lists AEL under this user\'s installed apps, in that folder', listed, listed ? installDir : (stdout.match(/UninstallString\s+REG_SZ\s+(.*)/i) ?? ['', 'not found'])[1].trim());
    const shortcut = path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'AEL.lnk');
    check('the Start menu has AEL', fs.existsSync(shortcut));
    runCheckPackage(target, installDir, launch);

    // 1. A silent uninstall: what the app registered goes, the data stays.
    check('the login item and the ael:// link are registered as the app does', registerLikeTheApp(installDir) && regHas(RUN_KEY, LOGIN_VALUE) && regHas(LINK_KEY));
    const placed = dataChecks ? placeData(local, roaming) : null;
    check('uninstalling removes the app', await uninstall(installDir, ['/S']));
    check('uninstalling removes the Start menu shortcut', !fs.existsSync(shortcut));
    check('uninstalling removes the login item', !regHas(RUN_KEY, LOGIN_VALUE) && !regHas(APPROVED_KEY, LOGIN_VALUE));
    check('uninstalling removes the ael:// link handler', !regHas(LINK_KEY));
    check('uninstalling leaves another program\'s login item alone', regHas(RUN_KEY, FOREIGN_VALUE));
    if (placed) {
      check('a silent uninstall keeps the data and the settings', fs.existsSync(placed.profile) && fs.existsSync(placed.settings));
      check('uninstalling removes the cache and downloaded updates', !fs.existsSync(placed.cache) && !fs.existsSync(path.dirname(placed.updates)));

      // 2. --delete-app-data: the data goes too, and a link in it is removed, not followed: a junction in
      // %LOCALAPPDATA%\AEL, and a directory symbolic link in %APPDATA%\AEL, which electron-builder's own
      // deletion would follow if packaging/installer.nsh had not removed the folder first.
      if (await install(file, installDir)) {
        const canary = path.join(outside, 'junction', 'canary.txt');
        const symCanary = path.join(outside, 'symlink', 'canary.txt');
        for (const marker of [canary, symCanary]) {
          fs.mkdirSync(path.dirname(marker), { recursive: true });
          fs.writeFileSync(marker, 'outside the data folder');
        }
        const mklink = (kind, link, target) => {
          fs.mkdirSync(path.dirname(link), { recursive: true });
          return spawnSync('cmd.exe', ['/d', '/c', 'mklink', kind, link, target], { encoding: 'utf8' }).status === 0;
        };
        const junction = path.join(local, 'AEL', 'models', 'outside-link');
        check('a junction out of the data folder is made', mklink('/J', junction, path.dirname(canary)) && fs.existsSync(path.join(junction, 'canary.txt')));
        // a symbolic link needs the right to make one (an administrator or Developer Mode); CI has it
        const symlink = path.join(roaming, 'AEL', 'outside-link');
        const symlinked = mklink('/D', symlink, path.dirname(symCanary)) && fs.existsSync(path.join(symlink, 'canary.txt'));
        if (!symlinked) console.log('[check] note: no directory symbolic link could be made here, that check is skipped');
        check('uninstalling with --delete-app-data removes the app', await uninstall(installDir, ['/S', '--delete-app-data']));
        check('--delete-app-data removes %LOCALAPPDATA%\\AEL and %APPDATA%\\AEL', !fs.existsSync(path.join(local, 'AEL')) && !fs.existsSync(path.join(roaming, 'AEL')));
        check('deleting the data does not follow a junction out of it', fs.existsSync(canary));
        if (symlinked) check('deleting the settings does not follow a symbolic link out of them', fs.existsSync(symCanary));
      }
    }
  } finally {
    if (fs.existsSync(path.join(installDir, 'Uninstall AEL.exe'))) await uninstall(installDir, ['/S']);
    check('nothing of AEL is left installed', !fs.existsSync(path.join(installDir, 'AEL.exe')));
    spawnSync('reg', ['delete', RUN_KEY, '/v', FOREIGN_VALUE, '/f'], { stdio: 'ignore' });
    if (dataChecks) for (const dir of [path.join(local, 'AEL'), path.join(roaming, 'AEL'), path.join(local, '@aelapp-updater')]) rm(dir);
    rm(outside);
  }
}

// ------------------------------------------------------------------------------------------ macOS

function isMachO(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(4);
  try {
    if (fs.readSync(fd, head, 0, 4, 0) < 4) return false;
  } finally {
    fs.closeSync(fd);
  }
  const le = head.readUInt32LE(0);
  const be = head.readUInt32BE(0);
  return le === 0xfeedfacf || le === 0xfeedface || be === 0xcafebabe || be === 0xcafebabf;
}

function machOFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...machOFiles(full));
    else if (entry.isFile() && isMachO(full)) out.push(full);
  }
  return out;
}

function checkMacSignature(app) {
  const build = readBuild(path.join(app, 'Contents', 'Resources'));
  const want = build?.signing?.mac ?? 'ad-hoc';
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { encoding: 'utf8' });
  check('codesign verifies the app (deep, strict)', verify.status === 0, (verify.stderr || '').trim().split('\n').slice(-1)[0]);
  const unsigned = [];
  const files = machOFiles(app);
  for (const file of files) {
    const r = spawnSync('codesign', ['-d', '--verbose=2', file], { encoding: 'utf8' });
    if (r.status !== 0) unsigned.push(path.relative(app, file));
  }
  check(`every Mach-O file is signed (${files.length})`, unsigned.length === 0, unsigned.slice(0, 5).join(', '));
  const info = spawnSync('codesign', ['-d', '--verbose=4', app], { encoding: 'utf8' }).stderr ?? '';
  check('the app runs with the hardened runtime', /flags=0x[0-9a-f]*\(.*runtime.*\)/.test(info), (info.match(/flags=\S+/) ?? [''])[0]);
  if (want === 'developer-id') {
    check('it is signed with a Developer ID', /Authority=Developer ID Application:/.test(info));
    if (build?.signing?.notarized) {
      const staple = spawnSync('xcrun', ['stapler', 'validate', app], { encoding: 'utf8' });
      check('the notarisation ticket is stapled', staple.status === 0);
      const assess = spawnSync('spctl', ['--assess', '--type', 'execute', '--verbose=2', app], { encoding: 'utf8' });
      check('Gatekeeper accepts it', assess.status === 0, (assess.stderr || '').trim());
    }
  } else {
    check('it is signed ad hoc (no Developer ID in this build)', /Signature=adhoc/.test(info));
  }
}

// The engine's Python under the app's signature and hardened runtime: the sign-in build's launch check
// starts no engine before sign-in, so this runs the bundled Python with its native modules directly.
const ENGINE_PROBE = 'import ael, ael.serve, psycopg, pydantic_core, jiter, dateutil.rrule; print(ael.__version__, psycopg.pq.__impl__)';

function checkMacEngine(app) {
  const python = path.join(app, 'Contents', 'Resources', 'engine', 'python', 'bin', 'python3');
  const r = spawnSync(python, ['-I', '-B', '-c', ENGINE_PROBE], { encoding: 'utf8', timeout: 180_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-1)[0];
  check('the signed engine runs under the hardened runtime, with its native modules', r.status === 0 && / binary$/.test((r.stdout ?? '').trim()), out);
}

function checkDmg(target, file, launch) {
  const work = tempDir('dmg');
  const mount = path.join(work, 'mnt');
  fs.mkdirSync(mount);
  let attached = false;
  try {
    attached = spawnSync('hdiutil', ['attach', file, '-nobrowse', '-readonly', '-noverify', '-mountpoint', mount, '-quiet']).status === 0;
    check('the dmg mounts', attached);
    if (!attached) return;
    check('the dmg holds AEL.app and a link to Applications', fs.existsSync(path.join(mount, 'AEL.app')) && fs.lstatSync(path.join(mount, 'Applications')).isSymbolicLink());
    const copy = path.join(work, 'app');
    fs.mkdirSync(copy);
    execFileSync('ditto', [path.join(mount, 'AEL.app'), path.join(copy, 'AEL.app')]);
    spawnSync('hdiutil', ['detach', mount, '-quiet']);
    attached = false;
    checkMacSignature(path.join(copy, 'AEL.app'));
    if (launch) checkMacEngine(path.join(copy, 'AEL.app'));
    runCheckPackage(target, copy, launch);
  } finally {
    if (attached) spawnSync('hdiutil', ['detach', mount, '-force', '-quiet']);
    rm(work);
  }
}

function checkMacZip(target, file, launch) {
  const work = tempDir('maczip');
  try {
    execFileSync('ditto', ['-x', '-k', file, work]);
    check('the zip holds AEL.app', fs.existsSync(path.join(work, 'AEL.app')));
    checkMacSignature(path.join(work, 'AEL.app'));
    if (launch) checkMacEngine(path.join(work, 'AEL.app'));
    runCheckPackage(target, work, launch);
  } finally {
    rm(work);
  }
}

// ------------------------------------------------------------------------------------------ main

async function main() {
  const usage = `node scripts/check-installers.mjs --target <${Object.keys(TARGETS).join('|')}> [--launch] [--install]`;
  const values = parseCliArgs('check-installers', usage, {
    target: { type: 'string' },
    launch: { type: 'boolean', default: false },
    install: { type: 'boolean', default: false },
  });
  const target = values.target;
  if (!TARGETS[target]) {
    console.error(`check-installers: --target must be one of ${Object.keys(TARGETS).join(', ')}\nusage: ${usage}`);
    process.exit(2);
  }
  const version = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version;
  const budget = JSON.parse(fs.readFileSync(path.join(appDir, 'packaging', 'size-budget.json'), 'utf8')).targets[target] ?? {};
  const host = `${process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch}`;
  const launch = values.launch && host === target;
  if (values.launch && !launch) console.log(`[check] note: --launch skipped, this is ${host}`);

  // 1. The files and their sizes.
  const rows = [];
  const files = {};
  for (const kind of TARGETS[target].installers) {
    const name = `AEL-${version}-${target}.${EXT[kind]}`;
    const file = path.join(release, name);
    files[kind] = file;
    if (!check(`${name} is there`, fs.existsSync(file))) continue;
    const size = fs.statSync(file).size;
    const limit = budget[EXT[kind]];
    check(`${name} is within its size budget`, limit !== undefined && mib(size) <= limit, `${mib(size).toFixed(1)} MiB of ${limit ?? '?'} MiB`);
    rows.push(`| ${name} | ${mib(size).toFixed(1)} MiB | ${limit ?? '?'} MiB |`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Installers for ${target}\n\n| File | Size | Budget |\n|---|---|---|\n${rows.join('\n')}\n\n`);
  }

  // 2. The update metadata.
  const updateName = UPDATE_FILE[target.split('-')[0]];
  const updateFile = path.join(release, updateName);
  if (check(`${updateName} is there`, fs.existsSync(updateFile))) {
    const update = parseUpdateYaml(fs.readFileSync(updateFile, 'utf8'));
    check(`${updateName} names version ${version}`, update.version === version, update.version ?? 'none');
    check(`${updateName} lists files`, update.files.length > 0);
    for (const entry of update.files) {
      const file = path.join(release, entry.url);
      const ok = fs.existsSync(file) && fs.statSync(file).size === entry.size && hash(file, 'sha512', 'base64') === entry.sha512;
      check(`${updateName}: ${entry.url} has the size and SHA-512 it gives`, ok);
    }
  }

  // 3. What each installer produces.
  if (target === 'linux-x64') {
    if (fs.existsSync(files.AppImage)) await checkAppImage(target, files.AppImage, launch);
    if (fs.existsSync(files.deb)) {
      checkDebFiles(target, files.deb, launch);
      if (values.install) checkDebInstall(target, files.deb, launch);
    }
    if (fs.existsSync(files['tar.gz'])) checkTarGz(target, files['tar.gz'], launch);
  } else if (target === 'win-x64') {
    if (fs.existsSync(files.zip)) checkWinZip(target, files.zip, launch);
    if (fs.existsSync(files.nsis)) {
      if (values.install) await checkNsis(target, files.nsis, launch);
      else console.log('[check] note: the NSIS installer is not run without --install');
    }
  } else {
    if (process.platform !== 'darwin') console.log('[check] note: dmg and zip contents are checked on macOS only');
    else {
      if (fs.existsSync(files.dmg)) checkDmg(target, files.dmg, launch);
      if (fs.existsSync(files.zip)) checkMacZip(target, files.zip, launch);
    }
  }

  if (failures) {
    console.error(`[check] ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('[check] all installer checks passed');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
