import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redact, RotatingLog, secretParts } from '../../src/main/log';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-log-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const fixed = () => new Date('2026-12-22T12:00:00.000Z');

describe('secretParts', () => {
  it('is the value itself, plus the tokens and passwords of a JSON session', () => {
    expect(secretParts('plain-key-123')).toEqual(['plain-key-123']);
    expect(secretParts('{not json')).toEqual(['{not json']);
    const session = JSON.stringify({
      access_token: 'eyJ-access-0123456789',
      refresh_token: 'refresh-0123456789',
      expires_at: 1767000000,
      user: { email: 'someone@example.com', role: 'authenticated', identities: [{ provider_token: 'provider-0123' }] },
      code_verifier: 'verifier-0123456789',
    });
    expect(secretParts(session).sort()).toEqual([session, 'eyJ-access-0123456789', 'refresh-0123456789', 'provider-0123', 'verifier-0123456789'].sort());
  });

  it('masks a session token on its own in the log', () => {
    const file = path.join(dir, 'app.log');
    const log = new RotatingLog(file, { now: fixed });
    for (const part of secretParts(JSON.stringify({ access_token: 'eyJ-access-0123456789' }))) log.addSecret(part);
    log.info('auth', 'request with Bearer eyJ-access-0123456789 failed');
    expect(fs.readFileSync(file, 'utf8')).toContain('Bearer [redacted] failed');
  });
});

describe('redact', () => {
  it('masks every occurrence of each secret', () => {
    expect(redact('a SECRET-123 b SECRET-123', ['SECRET-123'])).toBe('a [redacted] b [redacted]');
  });

  it('ignores secrets shorter than 8 characters', () => {
    expect(redact('the cat', ['cat'])).toBe('the cat');
  });
});

describe('RotatingLog', () => {
  it('writes timestamped lines, creating the folder', () => {
    const file = path.join(dir, 'nested', 'app.log');
    const log = new RotatingLog(file, { now: fixed });
    log.info('engine', 'ready');
    log.warn('ipc', 'refused');
    expect(fs.readFileSync(file, 'utf8')).toBe(
      '2026-12-22T12:00:00.000Z INFO  [engine] ready\n2026-12-22T12:00:00.000Z WARN  [ipc] refused\n',
    );
  });

  it('masks registered secrets', () => {
    const file = path.join(dir, 'app.log');
    const log = new RotatingLog(file, { now: fixed });
    const token = 'x'.repeat(43);
    log.addSecret(token);
    log.info('engine', `echo ${token}`);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(token);
    expect(text).toContain('echo [redacted]');
  });

  it('indents continuation lines so each entry stays one record', () => {
    const file = path.join(dir, 'app.log');
    new RotatingLog(file, { now: fixed }).error('app', 'first\nsecond');
    expect(fs.readFileSync(file, 'utf8')).toBe('2026-12-22T12:00:00.000Z ERROR [app] first\n    second\n');
  });

  it('rotates by size and keeps the configured number of files', () => {
    const file = path.join(dir, 'app.log');
    const log = new RotatingLog(file, { now: fixed, maxBytes: 100, keep: 2 });
    for (let i = 0; i < 10; i++) log.info('t', `line ${i} ${'.'.repeat(30)}`);
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(['app.log', 'app.log.1', 'app.log.2']);
    for (const name of files) expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(100);
    expect(fs.readFileSync(file, 'utf8')).toContain('line 9');
  });

  it.skipIf(process.platform === 'win32')('creates owner-only files and folders', () => {
    const file = path.join(dir, 'logs', 'app.log');
    new RotatingLog(file).info('t', 'x');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('never throws when the file cannot be written', () => {
    const blocker = path.join(dir, 'not-a-folder');
    fs.writeFileSync(blocker, '');
    const log = new RotatingLog(path.join(blocker, 'app.log'));
    expect(() => log.info('t', 'x')).not.toThrow();
  });
});
