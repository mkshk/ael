// Helpers shared by fetch-plugins.mjs and bundle.mjs: pinned downloads into the checkout's cache,
// hashing, and zip extraction that refuses entries outside the destination.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import yauzl from 'yauzl';

export const workspaceDir = path.resolve(import.meta.dirname, '..');
export const repoRoot = path.resolve(workspaceDir, '..', '..');
export const cacheRoot = path.join(process.env.AEL_ROOT ?? repoRoot, '.cache');

export function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);
}

/**
 * Runs tar. On Windows this is the system's bsdtar (System32\tar.exe): the GNU tar of Git for
 * Windows, first on PATH in Git Bash, takes "C:\..." for a remote host.
 */
export function tar(args) {
  const system = process.platform === 'win32' && path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(system && fs.existsSync(system) ? system : 'tar', args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

async function download(url, dest) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { headers: { 'user-agent': 'ael-build' }, redirect: 'follow', signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      const tmp = `${dest}.part`;
      fs.writeFileSync(tmp, Buffer.from(await response.arrayBuffer()));
      fs.renameSync(tmp, dest);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
    }
  }
  throw lastError;
}

/**
 * Returns the path of `name` in the cache folder `dir`, downloading it from `url` first when it is
 * missing or does not match. `check(file)` returns true when the file is the pinned one.
 */
export async function cached({ dir, name, url, check, offline = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  let fetched = false;
  if (!fs.existsSync(file) || !check(file)) {
    if (offline) throw new Error(`${name} is not cached and --offline was given`);
    await download(url, file);
    fetched = true;
  }
  if (!check(file)) {
    fs.rmSync(file, { force: true });
    throw new Error(`${name} from ${url} does not match its pinned checksum`);
  }
  return { file, fetched };
}

function inside(dest, target) {
  return target === dest || target.startsWith(dest + path.sep);
}

/**
 * Unpacks a zip into dest. Entries that would land outside dest are refused. `pick(name)` returns
 * the path to write the entry to (relative to dest), or null to skip it; by default every entry is
 * written under its own name.
 */
export function unzip(file, dest, pick = (name) => name) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        const isDir = entry.fileName.endsWith('/');
        const relative = isDir ? null : pick(entry.fileName);
        if (relative === null) return zip.readEntry();
        const target = path.resolve(dest, relative);
        if (!inside(dest, target)) return reject(new Error(`${path.basename(file)}: entry outside the folder: ${entry.fileName}`));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          const out = fs.createWriteStream(target);
          stream.on('error', reject);
          out.on('error', reject);
          out.on('close', () => zip.readEntry());
          stream.pipe(out);
        });
      });
      zip.readEntry();
    });
  });
}
