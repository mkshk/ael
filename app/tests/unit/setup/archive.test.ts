import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ArchiveError, extract, tarArgs, tarCommand } from '../../../src/main/setup/archive';
import { tempDir } from './helpers';

describe('tarCommand and tarArgs', () => {
  it("uses the system's own tar", () => {
    expect(tarCommand('win32', { SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarCommand('darwin')).toBe('/usr/bin/tar');
  });

  it('builds the arguments for each format', () => {
    expect(tarArgs('tar.gz', 'a.tgz', 'out', 'darwin')).toEqual(['-x', '-z', '-f', 'a.tgz', '-C', 'out']);
    expect(tarArgs('tar.zst', '-', 'out', 'linux')).toEqual(['-x', '-f', '-', '-C', 'out', '--no-same-owner']);
    expect(tarArgs('zip', 'a.zip', 'out', 'win32')).toEqual(['-x', '-f', 'a.zip', '-C', 'out']);
    expect(() => tarArgs('zip', 'a.zip', 'out', 'linux')).toThrow(ArchiveError);
    expect(tarArgs('tar.gz', 'a.tgz', 'out', 'linux', 1)).toEqual(['-x', '-z', '-f', 'a.tgz', '-C', 'out', '--no-same-owner', '--strip-components=1']);
    expect(tarArgs('tar.gz', 'a.tgz', 'out', 'win32', 2)).toEqual(['-x', '-z', '-f', 'a.tgz', '-C', 'out', '--strip-components=2']);
  });
});

/** A folder with a file in a subfolder and an executable, packed with the system tar. */
function sample(dir: string): { src: string; tar: (args: string[]) => void } {
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'bin', 'tool'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(src, 'README'), 'hello');
  const tar = (args: string[]): void => {
    const result = spawnSync(tarCommand(process.platform), args, { cwd: dir });
    if (result.status !== 0) throw new Error(`tar failed: ${result.stderr?.toString()}`);
  };
  return { src, tar };
}

function expectUnpacked(out: string): void {
  expect(fs.readFileSync(path.join(out, 'README'), 'utf8')).toBe('hello');
  expect(fs.readFileSync(path.join(out, 'bin', 'tool'), 'utf8')).toContain('echo hi');
  if (process.platform !== 'win32') expect(fs.statSync(path.join(out, 'bin', 'tool')).mode & 0o111).not.toBe(0);
}

describe('extract', () => {
  it('unpacks a tar.gz', async () => {
    const dir = tempDir();
    const { tar } = sample(dir);
    tar(['-c', '-z', '-f', 'a.tar.gz', '-C', 'src', '.']);
    const out = path.join(dir, 'out');
    await extract(path.join(dir, 'a.tar.gz'), 'tar.gz', out);
    expectUnpacked(out);
  });

  it('unpacks a tar.zst, decoding zstd in the app', async () => {
    const dir = tempDir();
    const { tar } = sample(dir);
    tar(['-c', '-f', 'a.tar', '-C', 'src', '.']);
    fs.writeFileSync(path.join(dir, 'a.tar.zst'), zlib.zstdCompressSync(fs.readFileSync(path.join(dir, 'a.tar'))));
    const out = path.join(dir, 'out');
    await extract(path.join(dir, 'a.tar.zst'), 'tar.zst', out);
    expectUnpacked(out);
  });

  it('takes a tar that exits successfully before reading the padding at the end as done', async () => {
    const dir = tempDir();
    // Far more than a pipe holds, so the writes outlive the "tar" below.
    fs.writeFileSync(path.join(dir, 'a.tar.zst'), zlib.zstdCompressSync(Buffer.alloc(8 * 1024 * 1024)));
    const early = () => spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    await expect(extract(path.join(dir, 'a.tar.zst'), 'tar.zst', path.join(dir, 'out'), { spawn: early })).resolves.toBeUndefined();
    const failing = () => spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    await expect(extract(path.join(dir, 'a.tar.zst'), 'tar.zst', path.join(dir, 'out2'), { spawn: failing })).rejects.toThrow(ArchiveError);
  });

  it.skipIf(process.platform === 'linux')('unpacks a zip with bsdtar', async () => {
    const dir = tempDir();
    const { tar } = sample(dir);
    tar(['-a', '-c', '-f', 'a.zip', '-C', 'src', '.']);
    const out = path.join(dir, 'out');
    await extract(path.join(dir, 'a.zip'), 'zip', out);
    expect(fs.readFileSync(path.join(out, 'README'), 'utf8')).toBe('hello');
  });

  it('reports a damaged archive', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'bad.tar.gz'), 'not an archive');
    await expect(extract(path.join(dir, 'bad.tar.gz'), 'tar.gz', path.join(dir, 'out'))).rejects.toThrow();
    fs.writeFileSync(path.join(dir, 'bad.tar.zst'), 'not zstd either');
    await expect(extract(path.join(dir, 'bad.tar.zst'), 'tar.zst', path.join(dir, 'out2'))).rejects.toBeInstanceOf(ArchiveError);
    // bsdtar (macOS) reads the empty input as an empty archive and exits 0: still damaged.
    const content = () =>
      spawn(process.execPath, ['-e', "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], {
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    await expect(extract(path.join(dir, 'bad.tar.zst'), 'tar.zst', path.join(dir, 'out3'), { spawn: content })).rejects.toThrow('could not decompress bad.tar.zst');
  });
});
