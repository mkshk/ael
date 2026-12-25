// Unpacking the downloaded archives with the system's own tar: GNU tar on Linux, bsdtar on
// macOS (/usr/bin/tar) and Windows 10+ (System32\tar.exe, which also reads zip). On macOS
// bsdtar restores the code-signature attributes Ollama's Metal libraries carry, which a
// JavaScript unpacker would drop. Both tars refuse entries that climb out of the target
// folder with `..` and strip leading slashes. The archives are SHA-256-checked before this.
// zstd (Ollama for Linux) is decoded here with Node's zlib and piped into tar.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export type ArchiveFormat = 'tar.gz' | 'tar.zst' | 'zip';

export class ArchiveError extends Error {
  override name = 'ArchiveError';
}

export type Spawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** The tar to use on this platform. */
export function tarCommand(platform: NodeJS.Platform, env: Record<string, string | undefined> = process.env): string {
  if (platform === 'win32') return path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  if (platform === 'darwin') return '/usr/bin/tar';
  for (const candidate of ['/usr/bin/tar', '/bin/tar']) if (fs.existsSync(candidate)) return candidate;
  return 'tar';
}

/**
 * tar's arguments for one archive format, reading the archive from `source` ('-' for stdin).
 * `strip` drops that many leading folders from every entry (GNU tar and bsdtar both take
 * --strip-components): a source archive's top folder, such as ComfyUI-0.50.0/.
 */
export function tarArgs(format: ArchiveFormat, source: string, dest: string, platform: NodeJS.Platform, strip = 0): string[] {
  const args = ['-x', '-f', source, '-C', dest];
  if (format === 'tar.gz') args.splice(1, 0, '-z');
  if (format === 'zip' && platform === 'linux') throw new ArchiveError('zip archives are not used on Linux');
  if (platform === 'linux') args.push('--no-same-owner');
  if (strip > 0) args.push(`--strip-components=${Math.floor(strip)}`);
  return args;
}

export async function extract(
  archive: string,
  format: ArchiveFormat,
  dest: string,
  options: { platform?: NodeJS.Platform; spawn?: Spawner; signal?: AbortSignal; strip?: number } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const run = options.spawn ?? spawn;
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const viaStdin = format === 'tar.zst';
  const child = run(tarCommand(platform), tarArgs(format, viaStdin ? '-' : archive, dest, platform, options.strip ?? 0), {
    stdio: [viaStdin ? 'pipe' : 'ignore', 'ignore', 'pipe'],
    windowsHide: true,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', (error) => reject(new ArchiveError(`could not run tar: ${error.message}`)));
    child.once('close', (code) => resolve(code));
  });
  if (viaStdin && child.stdin) {
    const decoder = zlib.createZstdDecompress();
    let damaged = false;
    // zstd's own errors (ZSTD_error_*), not an error the pipeline passed on from tar's side.
    decoder.on('error', (error: NodeJS.ErrnoException) => {
      if (typeof error.code === 'string' && error.code.startsWith('ZSTD_error')) damaged = true;
    });
    try {
      await pipeline(fs.createReadStream(archive), decoder, child.stdin);
    } catch (error) {
      // GNU tar stops reading at the end-of-archive blocks and may exit while the padding after
      // them is still being written; its pipe then closes early. That is success if tar says so.
      // Not when the zstd data itself is bad: bsdtar (macOS) takes the empty input for an empty
      // archive and exits 0.
      const settled = await Promise.race([exited.catch(() => null), new Promise((resolve) => setTimeout(() => resolve('running'), 5_000))]);
      if (settled === 0 && !damaged && !options.signal?.aborted) return;
      child.kill();
      await exited.catch(() => undefined);
      throw new ArchiveError(`could not decompress ${path.basename(archive)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const code = await exited;
  if (options.signal?.aborted) throw new ArchiveError('stopped');
  if (code !== 0) throw new ArchiveError(`tar could not unpack ${path.basename(archive)} (exit ${code}): ${stderr.trim()}`);
}
