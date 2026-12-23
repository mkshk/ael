// Shared by the setup unit tests: temporary folders and logs, removed after each test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { RotatingLog } from '../../../src/main/log';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

export function tempDir(prefix = 'ael-setup-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function tempLog(dir = tempDir('ael-log-')): RotatingLog {
  return new RotatingLog(path.join(dir, 'app.log'));
}

export function readLog(log: RotatingLog): string {
  return fs.existsSync(log.file) ? fs.readFileSync(log.file, 'utf8') : '';
}

/** An async iterable over the given chunks, like a fetch body. */
export async function* chunks(...parts: (string | Uint8Array)[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield typeof part === 'string' ? Buffer.from(part) : part;
}
