import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECRETS_TIMEOUT_MS, type EditorMessage } from '../src/common/host-protocol.js';
import { HostLinkCore } from '../src/node/host-link-core.js';

function channel(connected = true) {
  const sent: EditorMessage[] = [];
  let listener: (raw: unknown) => void = () => {};
  return {
    sent,
    fromApp: (raw: unknown) => listener(raw),
    channel: {
      send: connected ? (message: EditorMessage) => void sent.push(message) : undefined,
      on: (_event: 'message', l: (raw: unknown) => void) => void (listener = l),
    },
  };
}

const token = 'k'.repeat(43);
const engine = { url: 'http://127.0.0.1:7000', token: 'e'.repeat(43) };

afterEach(() => void vi.useRealTimers());

describe('the link to the desktop app', () => {
  it('stays locked until the app sends the config, then follows the engine', () => {
    const c = channel();
    const link = new HostLinkCore(c.channel);
    const seen: unknown[] = [];
    link.onEngine((e) => seen.push(e));
    expect(link.gateConfig()).toBeNull();
    c.fromApp({ type: 'ael:config', token: 'short', port: 41000, engine });
    expect(link.gateConfig()).toBeNull();
    c.fromApp({ type: 'ael:config', token, port: 41000, engine });
    expect(link.gateConfig()).toEqual({ token, port: 41000 });
    expect(link.engine()).toEqual(engine);
    c.fromApp({ type: 'ael:engine', engine: null });
    expect(link.engine()).toBeNull();
    expect(seen).toEqual([engine, null]);
  });

  it('tells the app it is ready, and what to open', () => {
    const c = channel();
    const link = new HostLinkCore(c.channel);
    link.ready(41000, 'bound');
    link.open({ target: 'workflow', path: '/w/a.ael' });
    expect(c.sent).toEqual([
      { type: 'ael:ready', port: 41000, ipv6: 'bound' },
      { type: 'ael:open', target: 'workflow', path: '/w/a.ael' },
    ]);
  });

  it('tells the app which terminals run, and shows the one it asks for', () => {
    const c = channel();
    const link = new HostLinkCore(c.channel);
    c.fromApp({ type: 'ael:processes', id: 1 });
    link.provideProcesses(() => [{ terminalId: 2, pid: 4100 }]);
    c.fromApp({ type: 'ael:processes', id: 2 });
    link.provideProcesses(() => {
      throw new Error('broken');
    });
    c.fromApp({ type: 'ael:processes', id: 3 });
    expect(c.sent).toEqual([
      { type: 'ael:processes-reply', id: 1, processes: [] },
      { type: 'ael:processes-reply', id: 2, processes: [{ terminalId: 2, pid: 4100 }] },
      { type: 'ael:processes-reply', id: 3, processes: [] },
    ]);
    const shown: number[] = [];
    const stop = link.onRevealTerminal((id) => shown.push(id));
    c.fromApp({ type: 'ael:reveal-terminal', terminalId: 2 });
    stop();
    c.fromApp({ type: 'ael:reveal-terminal', terminalId: 5 });
    expect(shown).toEqual([2]);
  });

  it('asks the app for secrets and matches the answers by id', async () => {
    const c = channel();
    const link = new HostLinkCore(c.channel);
    const first = link.secrets({ op: 'get', service: 's', account: 'a' });
    const second = link.secrets({ op: 'delete', service: 's', account: 'b' });
    expect(c.sent).toEqual([
      { type: 'ael:secrets', id: 1, op: 'get', service: 's', account: 'a' },
      { type: 'ael:secrets', id: 2, op: 'delete', service: 's', account: 'b' },
    ]);
    c.fromApp({ type: 'ael:secrets-reply', id: 2, ok: false, error: 'the key store is full' });
    c.fromApp({ type: 'ael:secrets-reply', id: 99, ok: true, value: 'stray' });
    c.fromApp({ type: 'ael:secrets-reply', id: 1, ok: true, value: 'pw' });
    await expect(first).resolves.toBe('pw');
    await expect(second).rejects.toThrow('the key store is full');
  });

  it('gives up on secrets when the app is not there or does not answer', async () => {
    await expect(new HostLinkCore(channel(false).channel).secrets({ op: 'find', service: 's' })).rejects.toThrow(/not connected/);
    vi.useFakeTimers();
    const link = new HostLinkCore(channel().channel);
    const pending = link.secrets({ op: 'find', service: 's' });
    vi.advanceTimersByTime(SECRETS_TIMEOUT_MS + 1);
    await expect(pending).rejects.toThrow(/did not answer/);
  });
});
