import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkedUrl, download, DownloadError, fileMatches, freeBytes, type FetchLike, type ResponseLike } from '../../../src/main/setup/download';
import { chunks, tempDir } from './helpers';

const URL0 = 'https://github.com/owner/repo/releases/download/v1/file.bin';
const CDN = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/file.bin?sig=x';
const DATA = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'.repeat(100));
const SHA = createHash('sha256').update(DATA).digest('hex');

function response(status: number, body: Uint8Array | null, headers: Record<string, string> = {}): ResponseLike {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (name) => lower[name.toLowerCase()] ?? null }, body: body ? chunks(body.subarray(0, 100), body.subarray(100)) : null };
}

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** GitHub: a redirect to the CDN, which serves the file and honours `Range: bytes=N-`. */
function github(data = DATA, options: { ignoreRange?: boolean; rangeStatus?: number } = {}): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    expect(init.redirect).toBe('manual');
    if (url === URL0) return response(302, null, { location: CDN });
    if (url === CDN) {
      const range = /^bytes=(\d+)-$/.exec(init.headers.range ?? '');
      if (range && options.rangeStatus) return response(options.rangeStatus, null);
      if (range && !options.ignoreRange) {
        const from = Number(range[1]);
        return response(206, data.subarray(from), { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` });
      }
      return response(200, data);
    }
    return response(404, null);
  };
  return { fetch, calls };
}

describe('checkedUrl', () => {
  it('allows only HTTPS to GitHub release hosts, and to nodejs.org/dist/', () => {
    expect(checkedUrl(URL0).hostname).toBe('github.com');
    expect(checkedUrl(CDN).hostname).toBe('release-assets.githubusercontent.com');
    expect(checkedUrl('https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz').hostname).toBe('nodejs.org');
    for (const bad of [
      'http://github.com/x',
      'https://example.com/x',
      'https://github.com.evil.example/x',
      'https://user:pw@github.com/x',
      'file:///etc/passwd',
      'not a url',
      'https://nodejs.org/en/download',
      'http://nodejs.org/dist/v24.24.0/x.tar.gz',
      'https://nodejs.org.evil.example/dist/x',
    ]) {
      expect(() => checkedUrl(bad), bad).toThrow(DownloadError);
    }
  });

  it('allows npm only for package tarballs (the language-server modules)', () => {
    for (const ok of [
      'https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz',
      'https://registry.npmjs.org/@typescript/typescript-darwin-arm64/-/typescript-darwin-arm64-7.1.2.tgz',
    ]) {
      expect(checkedUrl(ok).hostname).toBe('registry.npmjs.org');
    }
    for (const bad of [
      'https://registry.npmjs.org/pyright',
      'https://registry.npmjs.org/pyright/1.1.414',
      'https://registry.npmjs.org/-/v1/search?text=x',
      'https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz/../../x',
      'http://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz',
      'https://registry.npmjs.org.evil.example/pyright/-/pyright-1.1.414.tgz',
      'https://registry.yarnpkg.com/pyright/-/pyright-1.1.414.tgz',
    ]) {
      expect(() => checkedUrl(bad), bad).toThrow(DownloadError);
    }
  });

  it('allows Hugging Face only for files at a pinned commit, its download CDN, and GitHub source archives', () => {
    const pinned = `https://huggingface.co/Comfy-Org/z_image_turbo/resolve/${'0123456789abcdef'.repeat(2)}01234567/split_files/vae/ae.safetensors`;
    expect(checkedUrl(pinned).hostname).toBe('huggingface.co');
    // a small file redirects to the same commit in Hugging Face's resolve cache (seen in CI, 2026-12-25)
    const cached = `https://huggingface.co/api/resolve-cache/models/Systran/faster-whisper-small/${'0123456789abcdef'.repeat(2)}01234567/config.json?%2FSystran=&etag=%22e5%22`;
    expect(checkedUrl(cached).hostname).toBe('huggingface.co');
    expect(checkedUrl('https://us.aws.cdn.hf.co/repos/ab/cd/file?X-Amz-Signature=1').hostname).toBe('us.aws.cdn.hf.co');
    expect(checkedUrl('https://cas-bridge.xethub.hf.co/xet-bridge-us/abc').hostname).toBe('cas-bridge.xethub.hf.co');
    expect(checkedUrl('https://codeload.github.com/city96/ComfyUI-GGUF/tar.gz/6ea2651').hostname).toBe('codeload.github.com');
    for (const bad of [
      'https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/vae/ae.safetensors',
      'https://huggingface.co/Comfy-Org/z_image_turbo/blob/0123456789abcdef0123456789abcdef01234567/ae.safetensors',
      'https://huggingface.co/api/models/Comfy-Org/z_image_turbo',
      'https://huggingface.co/api/resolve-cache/models/Systran/faster-whisper-small/main/config.json',
      'https://huggingface.co/api/resolve-cache/datasets/x/y/0123456789abcdef0123456789abcdef01234567/z',
      'https://hf.co/x',
      'https://evilhf.co/x',
      'https://hf.co.evil.example/x',
      'https://us.aws.cdn.hf.co:8443/x',
      'http://us.aws.cdn.hf.co/x',
    ]) {
      expect(() => checkedUrl(bad), bad).toThrow(DownloadError);
    }
  });

  it('resolves a relative redirect against the current URL', () => {
    expect(checkedUrl('/a/b', URL0).href).toBe('https://github.com/a/b');
  });
});

describe('download', () => {
  it('follows the redirect, writes the file and checks its SHA-256', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    const { fetch, calls } = github();
    const seen: number[] = [];
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest, onProgress: (done) => seen.push(done) }, fetch);
    expect(fs.readFileSync(dest)).toEqual(DATA);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([URL0, CDN]);
    expect(calls[0]?.headers.range).toBeUndefined();
    expect(seen.at(-1)).toBe(DATA.length);
  });

  it('does nothing when the file is already there and matches', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    fs.writeFileSync(dest, DATA);
    const { fetch, calls } = github();
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest }, fetch);
    expect(calls).toHaveLength(0);
    expect(await fileMatches(dest, SHA)).toBe(true);
  });

  it('resumes a part file with a Range request and checks the whole file', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    fs.writeFileSync(`${dest}.part`, DATA.subarray(0, 1000));
    const { fetch, calls } = github();
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest }, fetch);
    expect(calls.every((c) => c.headers.range === 'bytes=1000-')).toBe(true);
    expect(fs.readFileSync(dest)).toEqual(DATA);
  });

  it('starts over when the server ignores the range', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    fs.writeFileSync(`${dest}.part`, DATA.subarray(0, 1000));
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest }, github(DATA, { ignoreRange: true }).fetch);
    expect(fs.readFileSync(dest)).toEqual(DATA);
  });

  it('starts over after 416 (the part file does not fit the file)', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    fs.writeFileSync(`${dest}.part`, DATA.subarray(0, 1000));
    const { fetch, calls } = github(DATA, { rangeStatus: 416 });
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest }, fetch);
    expect(calls.at(-1)?.headers.range).toBeUndefined();
    expect(fs.readFileSync(dest)).toEqual(DATA);
  });

  it('deletes a part file that is larger than the file', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    fs.writeFileSync(`${dest}.part`, Buffer.concat([DATA, DATA]));
    await download({ url: URL0, sha256: SHA, size: DATA.length, dest }, github().fetch);
    expect(fs.readFileSync(dest)).toEqual(DATA);
  });

  it('deletes what it got when the checksum does not match', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    const wrong = Buffer.from(DATA);
    wrong[5] = 0;
    const attempt = download({ url: URL0, sha256: SHA, size: DATA.length, dest }, github(wrong).fetch);
    await expect(attempt).rejects.toMatchObject({ code: 'checksum' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  it('refuses a file larger than the catalog says', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    const attempt = download({ url: URL0, sha256: SHA, size: 100, dest }, github().fetch);
    await expect(attempt).rejects.toMatchObject({ code: 'size' });
  });

  it('reports a file that ended early, keeping it to resume', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    const attempt = download({ url: URL0, sha256: SHA, size: DATA.length, dest }, github(DATA.subarray(0, 2000)).fetch);
    await expect(attempt).rejects.toMatchObject({ code: 'size' });
    expect(fs.statSync(`${dest}.part`).size).toBe(2000);
  });

  it('never leaves GitHub: a redirect elsewhere is refused before it is fetched', async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const fetch: FetchLike = async (url) => {
      calls.push(url);
      return response(302, null, { location: 'https://mirror.example/file.bin' });
    };
    const attempt = download({ url: URL0, sha256: SHA, size: DATA.length, dest: path.join(dir, 'f') }, fetch);
    await expect(attempt).rejects.toMatchObject({ code: 'bad_host' });
    expect(calls).toEqual([URL0]);
  });

  it('gives up after too many redirects', async () => {
    const dir = tempDir();
    const fetch: FetchLike = async () => response(302, null, { location: URL0 });
    await expect(download({ url: URL0, sha256: SHA, size: DATA.length, dest: path.join(dir, 'f') }, fetch)).rejects.toMatchObject({ code: 'http' });
  });

  it('reports an HTTP error with its status', async () => {
    const dir = tempDir();
    const fetch: FetchLike = async () => response(503, null);
    await expect(download({ url: URL0, sha256: SHA, size: DATA.length, dest: path.join(dir, 'f') }, fetch)).rejects.toThrow('503');
  });

  it('stops when the signal aborts and keeps the part file', async () => {
    const dir = tempDir();
    const dest = path.join(dir, 'file.bin');
    const controller = new AbortController();
    const fetch: FetchLike = async () => ({
      status: 200,
      headers: { get: () => null },
      body: (async function* () {
        yield DATA.subarray(0, 500);
        controller.abort();
        yield DATA.subarray(500, 1000);
      })(),
    });
    const attempt = download({ url: URL0, sha256: SHA, size: DATA.length, dest, signal: controller.signal }, fetch);
    await expect(attempt).rejects.toMatchObject({ code: 'aborted' });
    expect(fs.statSync(`${dest}.part`).size).toBe(500);
  });

  it('wraps network errors', async () => {
    const dir = tempDir();
    const fetch: FetchLike = async () => {
      throw new Error('ECONNRESET');
    };
    await expect(download({ url: URL0, sha256: SHA, size: DATA.length, dest: path.join(dir, 'f') }, fetch)).rejects.toMatchObject({ code: 'network' });
  });
});

describe('freeBytes', () => {
  it('measures the nearest existing folder', () => {
    const dir = tempDir();
    const free = freeBytes(path.join(dir, 'not', 'yet', 'there'));
    expect(free).toBeGreaterThan(0);
  });
});
