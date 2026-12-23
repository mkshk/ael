import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { engineHandlers, RunWatches } from '../../src/main/engine/api';
import { EngineClient, type FetchLike } from '../../src/main/engine/client';
import type { SenderLike } from '../../src/main/ipc';
import { RotatingLog } from '../../src/main/log';
import { PresenceGate } from '../../src/main/presence';

const dirs: string[] = [];
function tempLog(): RotatingLog {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-api-'));
  dirs.push(dir);
  return new RotatingLog(path.join(dir, 'app.log'));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const endpoint = { url: 'http://127.0.0.1:4321', appToken: 'A'.repeat(43), presenceToken: 'P'.repeat(43) };

function sender(id: number) {
  const sent: unknown[][] = [];
  let destroyed: (() => void) | undefined;
  const s: SenderLike & { sent: unknown[][]; destroy(): void } = {
    id,
    sent,
    send: (...args: unknown[]) => void sent.push(args),
    isDestroyed: () => false,
    once: (_event, listener) => {
      destroyed = listener;
    },
    destroy: () => destroyed?.(),
  };
  return s;
}

const decision = { runId: 'r1', node: 'flagged', decision: 'approve' as const, argsHash: 'c'.repeat(64) };

function setup() {
  const calls: { url: string; headers: Record<string, string>; body?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
    return new Response(JSON.stringify({ run_id: 'r1', node: 'flagged', decision: 'approved', resumed: true }), { status: 200 });
  };
  const client = new EngineClient({ endpoint: () => endpoint, fetch });
  const presence = new PresenceGate();
  const log = tempLog();
  const watches = new RunWatches(client, log);
  return { calls, presence, log, handlers: engineHandlers(client, presence, watches, log), watches };
}

describe('approvalsDecide', () => {
  it('refuses a decision with no activation in that window, without calling the engine', async () => {
    const { calls, handlers } = setup();
    const result = await handlers.approvalsDecide({ sender: sender(1) }, decision);
    expect(result).toEqual({ ok: false, error: { code: 'presence_required', message: 'Decide with a click or a key press on Approve or Deny.' } });
    expect(calls).toHaveLength(0);
  });

  it('sends the decision with the presence token after a click, once', async () => {
    const { calls, presence, handlers } = setup();
    presence.noteInput(1, { type: 'mouseUp', button: 'left' });
    const result = await handlers.approvalsDecide({ sender: sender(1) }, decision);
    expect(result).toEqual({ ok: true, value: { decision: 'approved', resumed: true } });
    expect(calls[0]!.url).toBe('http://127.0.0.1:4321/v1/runs/r1/approvals/flagged');
    expect(calls[0]!.headers['X-AEL-Presence']).toBe(endpoint.presenceToken);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ decision: 'approve', args_hash: 'c'.repeat(64), resume: true });
    const again = await handlers.approvalsDecide({ sender: sender(1) }, decision);
    expect(again).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(calls).toHaveLength(1);
  });

  it('does not accept a click in another window', async () => {
    const { presence, handlers } = setup();
    presence.noteInput(2, { type: 'mouseUp', button: 'left' });
    expect(await handlers.approvalsDecide({ sender: sender(1) }, decision)).toMatchObject({ ok: false });
  });

  it('escapes node paths in the URL', async () => {
    const { calls, presence, handlers } = setup();
    presence.noteInput(1, { type: 'mouseUp', button: 'left' });
    await handlers.approvalsDecide({ sender: sender(1) }, { ...decision, node: 'for#1[0]/copy' });
    expect(calls[0]!.url).toBe('http://127.0.0.1:4321/v1/runs/r1/approvals/for%231%5B0%5D%2Fcopy');
  });
});

describe('RunWatches', () => {
  it('belong to their window: another window cannot stop them, and closing the window stops them', () => {
    const { watches } = setup();
    const a = sender(1);
    const b = sender(2);
    const id = watches.watch(a, 'r1');
    watches.watch(a, 'r2');
    expect(watches.size).toBe(2);
    watches.unwatch(b, id);
    expect(watches.size).toBe(2);
    watches.unwatch(a, id);
    expect(watches.size).toBe(1);
    a.destroy();
    expect(watches.size).toBe(0);
    watches.stopAll();
  });

  it('caps the streams per window', () => {
    const { client, log } = (() => {
      const c = new EngineClient({ endpoint: () => null, fetch: async () => new Response('{}') });
      return { client: c, log: tempLog() };
    })();
    const watches = new RunWatches(client, log, { maxPerSender: 3, sleep: () => new Promise(() => {}) });
    const s = sender(1);
    for (let i = 0; i < 5; i++) watches.watch(s, `r${i}`);
    expect(watches.size).toBe(3);
    watches.stopAll();
    expect(watches.size).toBe(0);
  });
});
