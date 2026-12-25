// Installing a local MCP server from AEL's list (catalog/mcp.json; decision 0014, item 6): the exact
// package tree the list pins, into <data>/mcp/<name>/.
//
// - Each package comes from registry.npmjs.org, as the list names it, and must match the list's
//   integrity (SHA-512, as npm records it) before anything is unpacked.
// - The tarballs are read here, not by npm or tar: regular files and folders only, under the package's
//   own folder. Links, devices and paths that climb out are refused. Nothing runs: no install
//   scripts, no native builds (the list holds no package that needs them).
// - The new tree goes into a temporary folder first and replaces the old one only when complete.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const REGISTRY = 'https://registry.npmjs.org/';
const MAX_TARBALL = 64 * 1024 * 1024;

export interface LockEntry {
  path: string;
  version: string;
  resolved: string;
  integrity: string;
}

export class InstallError extends Error {}

export type BytesFetch = (url: string, init: { signal?: AbortSignal; redirect?: 'error' | 'follow' }) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Checks the bytes against an npm integrity string (sha512-<base64>, or several separated by spaces). */
export function integrityMatches(bytes: Buffer, integrity: string): boolean {
  const options = integrity.split(/\s+/).filter((s) => s.startsWith('sha512-'));
  if (options.length === 0) return false;
  const digest = createHash('sha512').update(bytes).digest('base64');
  return options.some((o) => o.slice('sha512-'.length) === digest);
}

/** The lock path as a relative folder, refused if it is not node_modules/<name>[/node_modules/<name>…]. */
export function lockFolder(lockPath: string): string {
  const parts = lockPath.split('/');
  if (parts[0] !== 'node_modules' || parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\'))) {
    throw new InstallError(`the list has a package at an unexpected place (${lockPath.slice(0, 200)})`);
  }
  return path.join(...parts);
}

interface TarEntry {
  name: string;
  type: 'file' | 'dir';
  mode: number;
  data: Buffer;
}

function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8');
}

/** The entries of a tar archive (ustar, with pax and GNU long names), files and folders only. */
export function readTar(tar: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0x30);
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tar.length) throw new InstallError('a package archive is damaged');
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    const prefix = field(header, 345, 155);
    let name = longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longName = null;
    if (type === 'x') {
      // pax extended header: "<len> path=<value>\n" records; only the path matters here.
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (match) longName = match[1] ?? null;
      continue;
    }
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'g') continue;
    if (type !== '0' && type !== '\0' && type !== '5') throw new InstallError(`a package holds a link or a special file (${name.slice(0, 200)}), which AEL does not install`);
    name = name.replace(/\\/g, '/');
    out.push({ name, type: type === '5' ? 'dir' : 'file', mode: parseInt(field(header, 100, 8).trim() || '644', 8), data });
  }
  return out;
}

/** Unpacks an npm tarball into `dest`: the archive's first folder (package/) becomes `dest`. */
export function unpackPackage(tgz: Buffer, dest: string): void {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(tgz, { maxOutputLength: 512 * 1024 * 1024 });
  } catch {
    throw new InstallError('a package archive is not a gzip file');
  }
  const root = path.resolve(dest);
  for (const entry of readTar(tar)) {
    const parts = entry.name.split('/').filter((p) => p !== '' && p !== '.');
    if (parts.length < 2 && entry.type === 'file') continue; // nothing outside the package folder
    const rest = parts.slice(1);
    if (rest.length === 0) continue;
    if (rest.some((p) => p === '..') || path.isAbsolute(entry.name)) throw new InstallError(`a package path climbs out of its folder (${entry.name.slice(0, 200)})`);
    const target = path.resolve(root, ...rest);
    if (target !== root && !target.startsWith(root + path.sep)) throw new InstallError(`a package path climbs out of its folder (${entry.name.slice(0, 200)})`);
    if (entry.type === 'dir') {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Executable bits as the archive has them; never setuid or group/other write.
    fs.writeFileSync(target, entry.data, { mode: (entry.mode & 0o111) !== 0 ? 0o755 : 0o644 });
  }
}

export interface InstallRequest {
  /** <data>/mcp/<name>: the folder the tree goes into. */
  dir: string;
  lock: LockEntry[];
  fetch: BytesFetch;
  onProgress?(done: number, total: number): void;
  signal?: AbortSignal;
}

/** Downloads, checks and unpacks every package of the lock; replaces `dir`'s node_modules when all is done. */
export async function installTree(request: InstallRequest): Promise<void> {
  const { dir, lock } = request;
  fs.mkdirSync(dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(dir, '.installing-'));
  try {
    let done = 0;
    for (const entry of lock) {
      if (!entry.resolved.startsWith(REGISTRY)) throw new InstallError(`${entry.path} does not come from the npm registry`);
      const folder = lockFolder(entry.path);
      let response: Awaited<ReturnType<BytesFetch>>;
      try {
        response = await request.fetch(entry.resolved, { signal: request.signal ?? AbortSignal.timeout(120_000), redirect: 'error' });
      } catch (error) {
        throw new InstallError(`${entry.path.replace(/^.*node_modules\//, '')} cannot be downloaded (${error instanceof Error ? error.message : String(error)})`);
      }
      if (response.status !== 200) throw new InstallError(`the npm registry answered ${response.status} for ${entry.path.replace(/^.*node_modules\//, '')}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_TARBALL) throw new InstallError(`${entry.path} is larger than AEL accepts`);
      if (!integrityMatches(bytes, entry.integrity)) {
        throw new InstallError(`${entry.path.replace(/^.*node_modules\//, '')}@${entry.version} does not match the integrity AEL's list pins: nothing was installed`);
      }
      unpackPackage(bytes, path.join(staging, folder));
      done += 1;
      request.onProgress?.(done, lock.length);
    }
    const target = path.join(dir, 'node_modules');
    const old = path.join(dir, `.old-${process.pid}-${Date.now()}`);
    if (fs.existsSync(target)) fs.renameSync(target, old);
    fs.renameSync(path.join(staging, 'node_modules'), target);
    fs.rmSync(old, { recursive: true, force: true });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
