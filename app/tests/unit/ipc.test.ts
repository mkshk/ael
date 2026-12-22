import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Invoke } from '../../src/shared/channels';
import { invokeContract } from '../../src/shared/ipc';
import { IpcRefused, registerInvokeHandlers, trustedSender, wrapInvokeHandler, type InvokeHandlers } from '../../src/main/ipc';
import { RotatingLog } from '../../src/main/log';

const dirs: string[] = [];
function tempLog(): RotatingLog {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-ipc-'));
  dirs.push(dir);
  return new RotatingLog(path.join(dir, 'app.log'));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const isTrusted = trustedSender(new Set(['app://ael']));
const appFrame = { url: 'app://ael/index.html', parent: null };
const status = { state: 'ready' as const, restarts: 0, version: '0.7.0', irVersion: 'ael-ir/1', pid: 42 };

describe('trustedSender', () => {
  it("accepts only the main frame of the app's own origin", () => {
    expect(isTrusted(appFrame)).toBe(true);
    expect(isTrusted({ url: 'app://ael/index.html', parent: {} })).toBe(false);
    expect(isTrusted({ url: 'https://example.com/', parent: null })).toBe(false);
    expect(isTrusted({ url: 'file:///x/index.html', parent: null })).toBe(false);
    expect(isTrusted(null)).toBe(false);
    expect(isTrusted(undefined)).toBe(false);
  });
});

describe('wrapInvokeHandler', () => {
  it('runs the handler for a trusted sender with valid arguments', async () => {
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, () => status, isTrusted, tempLog());
    await expect(wrapped({ senderFrame: appFrame })).resolves.toEqual(status);
  });

  it('refuses an untrusted sender without running the handler', async () => {
    let ran = false;
    const wrapped = wrapInvokeHandler(Invoke.engineRestart, () => ((ran = true), status), isTrusted, tempLog());
    await expect(wrapped({ senderFrame: { url: 'https://evil.example/', parent: null } })).rejects.toBeInstanceOf(IpcRefused);
    expect(ran).toBe(false);
  });

  it('refuses unexpected arguments without running the handler', async () => {
    let ran = false;
    const wrapped = wrapInvokeHandler(Invoke.engineRestart, () => ((ran = true), status), isTrusted, tempLog());
    await expect(wrapped({ senderFrame: appFrame }, { force: true })).rejects.toThrow('engine:restart: invalid arguments');
    expect(ran).toBe(false);
  });

  it("validates the handler's answer against the contract", async () => {
    const broken = (() => ({ state: 'exploded', restarts: 0 })) as unknown as InvokeHandlers['engine:status'];
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, broken, isTrusted, tempLog());
    await expect(wrapped({ senderFrame: appFrame })).rejects.toThrow();
  });

  it('refuses answers with fields outside the contract (no token can slip through)', async () => {
    const leaky = (() => ({ ...status, token: 'x'.repeat(43) })) as unknown as InvokeHandlers['engine:status'];
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, leaky, isTrusted, tempLog());
    await expect(wrapped({ senderFrame: appFrame })).rejects.toThrow();
  });
});

describe('registerInvokeHandlers', () => {
  it('registers every channel of the contract', () => {
    const registered: string[] = [];
    const handlers: InvokeHandlers = {
      'app:info': () => ({
        appVersion: '0.1.0',
        electronVersion: '45.8.2',
        chromeVersion: '156',
        platform: 'linux',
        arch: 'x64',
        packaged: false,
        dataDir: '/d',
        logsDir: '/d/logs',
      }),
      'app:open-logs': () => undefined,
      'engine:status': () => status,
      'engine:restart': () => status,
    };
    registerInvokeHandlers({ handle: (channel: string) => void registered.push(channel) }, handlers, isTrusted, tempLog());
    expect(registered.sort()).toEqual(Object.keys(invokeContract).sort());
  });
});
