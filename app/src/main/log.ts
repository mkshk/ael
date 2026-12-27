// Local log files with size-based rotation. Logs never leave the machine (plan section 4:
// no telemetry), and secrets registered with the logger are masked before anything is written.
import fs from 'node:fs';
import path from 'node:path';

export interface LogOptions {
  /** Rotate when the file would grow past this many bytes. */
  maxBytes?: number;
  /** Rotated files to keep: name.1 (newest) … name.N. */
  keep?: number;
  /** Clock, for tests. */
  now?: () => Date;
}

export type Level = 'INFO' | 'WARN' | 'ERROR';

const MASK = '[redacted]';

/** Replaces every occurrence of each secret (8 characters or longer) with a mask. */
export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 8 && out.includes(secret)) out = out.split(secret).join(MASK);
  }
  return out;
}

/**
 * What to mask in the logs for a stored secret: the value, and, when it is a JSON object (a sign-in
 * session), every string under a name such as access_token, refresh_token, password, secret or key.
 */
export function secretParts(value: string): string[] {
  const parts = [value];
  if (!value.startsWith('{')) return parts;
  try {
    const walk = (node: unknown, depth: number): void => {
      if (depth > 8 || node === null || typeof node !== 'object') return;
      for (const [name, child] of Object.entries(node)) {
        if (typeof child === 'string' && /token|secret|password|passwd|key|code_verifier/i.test(name)) parts.push(child);
        else walk(child, depth + 1);
      }
    };
    walk(JSON.parse(value), 0);
  } catch {
    // not JSON: the value as a whole
  }
  return parts;
}

export class RotatingLog {
  readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly now: () => Date;
  private readonly secrets = new Set<string>();
  private size = -1;
  private muted = false;

  constructor(file: string, options: LogOptions = {}) {
    this.file = file;
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.keep = options.keep ?? 3;
    this.now = options.now ?? (() => new Date());
  }

  /** Masks `secret` in everything written from now on. */
  addSecret(secret: string): void {
    this.secrets.add(secret);
  }

  removeSecret(secret: string): void {
    this.secrets.delete(secret);
  }

  info(scope: string, message: string): void {
    this.write('INFO', scope, message);
  }

  warn(scope: string, message: string): void {
    this.write('WARN', scope, message);
  }

  error(scope: string, message: string): void {
    this.write('ERROR', scope, message);
  }

  /** Stops writing for good: Reset deleted the log folder, which must stay gone. */
  mute(): void {
    this.muted = true;
  }

  write(level: Level, scope: string, message: string): void {
    if (this.muted) return;
    const text = redact(message, this.secrets).replace(/\r?\n/g, '\n    ');
    const line = `${this.now().toISOString()} ${level.padEnd(5)} [${scope}] ${text}\n`;
    try {
      this.append(line);
    } catch {
      // A full disk or a removed folder must never take the app down with it.
    }
  }

  private append(line: string): void {
    const bytes = Buffer.byteLength(line);
    if (this.size < 0) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      this.size = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    }
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    fs.appendFileSync(this.file, line, { mode: 0o600 });
    this.size += bytes;
  }

  private rotate(): void {
    fs.rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${this.file}.${i + 1}`);
    }
    if (this.keep >= 1) fs.renameSync(this.file, `${this.file}.1`);
    else fs.rmSync(this.file, { force: true });
    this.size = 0;
  }
}
