// Downloads for the setup wizard (docs/desktop-app.md, "Setup"): Ollama and PostgreSQL
// archives from GitHub Releases, each pinned by SHA-256 in catalog/runtimes.json.
//
// - Resumable: bytes arrive in DEST.part; a later call continues with an HTTP Range request.
//   A server that ignores the range (200 instead of 206) restarts the file from zero.
// - Checked: the SHA-256 covers the whole file, including bytes kept from an earlier
//   attempt. A mismatch deletes the part file; nothing unchecked is ever renamed into place.
// - Pausable: aborting the signal stops the transfer and keeps the part file.
// - Allowlisted: every hop, redirects included, must be HTTPS to a GitHub release host, to
//   nodejs.org/dist/ for the Workspace's Node.js (official binaries are published only there), or,
//   for the optional modules (../modules/manager.ts), to a Hugging Face file at a pinned commit
//   (huggingface.co/<owner>/<repo>/resolve/<40 hex>/...; it redirects to its *.hf.co CDN, or for a
//   small file to /api/resolve-cache/models/<owner>/<repo>/<40 hex>/... on huggingface.co) or a
//   GitHub source archive (github.com/.../archive/..., served by codeload.github.com), or an npm
//   package tarball (registry.npmjs.org/<package>/-/<file>.tgz) for the language-server modules.
//   Nothing else is fetched (plan section 4: model and module downloads, verified by SHA-256).
import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'nodejs.org',
  'huggingface.co',
  'codeload.github.com',
  'registry.npmjs.org',
]);

/** Hosts that serve downloads under one path only. */
const HOST_PATHS: Readonly<Record<string, RegExp>> = {
  'nodejs.org': /^\/dist\//,
  // a package's tarball (the language-server modules: TypeScript's native compiler, Pyright), never metadata
  'registry.npmjs.org': /^\/(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*\/-\/[\w.-]+\.tgz$/,
  // a file of a model repository at a pinned commit, never a branch name; a small (non-LFS) file
  // redirects to the same commit under /api/resolve-cache/models/<owner>/<repo>/<commit>/
  'huggingface.co':
    /^\/(?:[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*\/resolve|api\/resolve-cache\/models\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\/[0-9a-f]{40}\//,
};

/** Hugging Face's download CDN: its hosts vary by region and storage (us.aws.cdn.hf.co, cas-bridge.xethub.hf.co). */
const HOST_SUFFIXES: readonly string[] = ['.hf.co'];

function allowedHost(hostname: string): boolean {
  return DOWNLOAD_HOSTS.has(hostname) || HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix) && hostname.length > suffix.length);
}

export type DownloadErrorCode = 'bad_host' | 'http' | 'checksum' | 'size' | 'aborted' | 'network' | 'disk';

export class DownloadError extends Error {
  override name = 'DownloadError';
  constructor(
    readonly code: DownloadErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface DownloadRequest {
  url: string;
  sha256: string;
  size: number;
  dest: string;
  signal?: AbortSignal;
  /** Bytes on disk so far (kept bytes included) and the expected total. */
  onProgress?: (done: number, total: number) => void;
}

export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
}

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; redirect: 'manual'; signal?: AbortSignal },
) => Promise<ResponseLike>;

const MAX_REDIRECTS = 5;
const PROGRESS_EVERY_MS = 200;

/** The URL a redirect points to, checked against the allowlist. */
export function checkedUrl(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new DownloadError('bad_host', `not a URL: ${raw}`);
  }
  const prefix = HOST_PATHS[url.hostname];
  if (url.protocol !== 'https:' || !allowedHost(url.hostname) || url.username || url.password || url.port || (prefix && !prefix.test(url.pathname))) {
    throw new DownloadError('bad_host', `downloads come only from GitHub, Hugging Face (pinned files), nodejs.org/dist and npm package tarballs over HTTPS, not ${url.protocol}//${url.hostname}${url.pathname}`);
  }
  return url;
}

async function hashFile(file: string, hash: Hash, signal?: AbortSignal): Promise<number> {
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
    if (signal?.aborted) throw new DownloadError('aborted', 'paused');
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return bytes;
}

/** True if `file` exists with exactly this SHA-256. */
export async function fileMatches(file: string, sha256: string, signal?: AbortSignal): Promise<boolean> {
  if (!fs.existsSync(file)) return false;
  const hash = createHash('sha256');
  await hashFile(file, hash, signal);
  return hash.digest('hex') === sha256;
}

async function open(fetchFn: FetchLike, url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<ResponseLike> {
  let current = checkedUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: ResponseLike;
    try {
      response = await fetchFn(current.href, { headers, redirect: 'manual', ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw new DownloadError('aborted', 'paused');
      throw new DownloadError('network', `could not reach ${current.hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new DownloadError('http', `a redirect from ${current.hostname} without a location`);
      current = checkedUrl(location, current.href);
      continue;
    }
    return response;
  }
  throw new DownloadError('http', 'too many redirects');
}

/** Downloads `url` to `dest`, resuming a part file if there is one. */
export async function download(request: DownloadRequest, fetchFn: FetchLike, now: () => number = Date.now): Promise<void> {
  const { url, sha256, size, dest, signal } = request;
  if (await fileMatches(dest, sha256, signal)) {
    request.onProgress?.(size, size);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const part = `${dest}.part`;
  let hash = createHash('sha256');
  let offset = 0;
  if (fs.existsSync(part)) {
    if (fs.statSync(part).size > size) fs.rmSync(part, { force: true });
    else offset = await hashFile(part, hash, signal);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    if (offset === size) break;
    const headers: Record<string, string> = { 'user-agent': 'AEL-setup', accept: 'application/octet-stream' };
    if (offset > 0) headers.range = `bytes=${offset}-`;
    const response = await open(fetchFn, url, headers, signal);
    if (response.status === 416 && offset > 0) {
      // The part file is longer than the server thinks the file is: start over.
      fs.rmSync(part, { force: true });
      hash = createHash('sha256');
      offset = 0;
      continue;
    }
    if (response.status === 200 && offset > 0) {
      fs.rmSync(part, { force: true }); // the server ignored the range: the body is the whole file
      hash = createHash('sha256');
      offset = 0;
    } else if (response.status === 206) {
      const range = /^bytes (\d+)-/.exec(response.headers.get('content-range') ?? '');
      if (!range || Number(range[1]) !== offset) throw new DownloadError('http', 'the server resumed at the wrong place');
    } else if (response.status !== 200) {
      throw new DownloadError('http', `${new URL(url).hostname} answered ${response.status} for ${path.basename(dest)}`);
    }
    if (!response.body) throw new DownloadError('http', 'the response had no body');

    const out = fs.createWriteStream(part, { flags: offset > 0 ? 'a' : 'w', mode: 0o600 });
    const failed = new Promise<never>((_, reject) => out.once('error', (e) => reject(new DownloadError('disk', `could not write ${part}: ${e.message}`))));
    failed.catch(() => undefined);
    let last = 0;
    try {
      for await (const chunk of response.body) {
        if (signal?.aborted) throw new DownloadError('aborted', 'paused');
        offset += chunk.length;
        if (offset > size) throw new DownloadError('size', `${path.basename(dest)} is larger than the catalog says`);
        hash.update(chunk);
        if (!out.write(chunk)) await Promise.race([new Promise<void>((r) => out.once('drain', () => r())), failed]);
        const t = now();
        if (t - last >= PROGRESS_EVERY_MS) {
          last = t;
          request.onProgress?.(offset, size);
        }
      }
    } catch (error) {
      if (signal?.aborted && !(error instanceof DownloadError && error.code !== 'aborted')) {
        await new Promise((r) => out.end(r));
        throw new DownloadError('aborted', 'paused');
      }
      await new Promise((r) => out.end(r));
      if (error instanceof DownloadError) throw error;
      throw new DownloadError('network', `the download of ${path.basename(dest)} broke off: ${error instanceof Error ? error.message : String(error)}`);
    }
    await Promise.race([new Promise((r) => out.end(r)), failed]);
    break;
  }

  if (offset !== size) throw new DownloadError('size', `${path.basename(dest)} ended after ${offset} of ${size} bytes; try again to resume`);
  const actual = hash.digest('hex');
  if (actual !== sha256) {
    fs.rmSync(part, { force: true });
    throw new DownloadError('checksum', `${path.basename(dest)} does not match its SHA-256 (got ${actual.slice(0, 16)}…); it was deleted`);
  }
  fs.renameSync(part, dest);
  request.onProgress?.(size, size);
}

/** Free bytes for an unprivileged user on the volume holding `dir` (or its nearest parent). */
export function freeBytes(dir: string): number | null {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const stats = fs.statfsSync(current);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}
