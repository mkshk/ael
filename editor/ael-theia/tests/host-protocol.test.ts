import { describe, expect, it } from 'vitest';
import { parseHostMessage } from '../src/common/host-protocol.js';

const token = 'k'.repeat(43);
const engine = { url: 'http://127.0.0.1:7000', token: 'e'.repeat(43) };

describe('parseHostMessage (messages from the app are checked too)', () => {
  it('accepts the messages it knows', () => {
    expect(parseHostMessage({ type: 'ael:config', token, port: 41000, engine })).toEqual({ type: 'ael:config', token, port: 41000, engine });
    expect(parseHostMessage({ type: 'ael:config', token, port: 41000, engine: null })).toMatchObject({ engine: null });
    expect(parseHostMessage({ type: 'ael:engine', engine: null })).toEqual({ type: 'ael:engine', engine: null });
    expect(parseHostMessage({ type: 'ael:secrets-reply', id: 4, ok: true, value: ['a'] })).toEqual({ type: 'ael:secrets-reply', id: 4, ok: true, value: ['a'] });
    expect(parseHostMessage({ type: 'ael:secrets-reply', id: 4, ok: false, error: 'no' })).toEqual({ type: 'ael:secrets-reply', id: 4, ok: false, error: 'no' });
    expect(parseHostMessage({ type: 'ael:processes', id: 7 })).toEqual({ type: 'ael:processes', id: 7 });
    expect(parseHostMessage({ type: 'ael:reveal-terminal', terminalId: 3 })).toEqual({ type: 'ael:reveal-terminal', terminalId: 3 });
  });

  it('drops anything else', () => {
    for (const raw of [
      null,
      'ael:config',
      { type: 'ael:config', token: 'short', port: 41000, engine },
      { type: 'ael:config', token, port: 80, engine },
      { type: 'ael:config', token, port: 41000.5, engine },
      { type: 'ael:config', token, port: 41000, engine: { url: 'http://attacker.example:7000', token: engine.token } },
      { type: 'ael:config', token, port: 41000, engine: { url: 'http://127.0.0.1:7000/x', token: engine.token } },
      { type: 'ael:config', token, port: 41000, engine: { url: engine.url, token: 'short' } },
      { type: 'ael:config', token, port: 41000 },
      { type: 'ael:secrets-reply', id: '4', ok: true },
      { type: 'ael:secrets-reply', id: 4, ok: false },
      { type: 'ael:secrets-reply', id: 4, ok: 'yes' },
      { type: 'ael:ready', port: 41000, ipv6: 'bound' },
      { type: 'ael:processes', id: -1 },
      { type: 'ael:reveal-terminal', terminalId: '3' },
      { type: 'ael:reveal-terminal', terminalId: 1.5 },
    ]) {
      expect(parseHostMessage(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});
