import { describe, expect, it } from 'vitest';
import { parseEditorMessage } from '../../../src/main/workspace/protocol';

describe('parseEditorMessage (messages from the editor server are untrusted)', () => {
  it('accepts the messages it knows', () => {
    expect(parseEditorMessage({ type: 'ael:ready', port: 40123, ipv6: 'bound' })).toEqual({ type: 'ael:ready', port: 40123, ipv6: 'bound' });
    expect(parseEditorMessage({ type: 'ael:open', target: 'approvals' })).toEqual({ type: 'ael:open', target: 'approvals' });
    expect(parseEditorMessage({ type: 'ael:open', target: 'workflow', path: '/w/a.ael' })).toEqual({ type: 'ael:open', target: 'workflow', path: '/w/a.ael' });
    expect(parseEditorMessage({ type: 'ael:secrets', id: 3, op: 'get', service: 's', account: 'a' })).toEqual({
      type: 'ael:secrets',
      id: 3,
      op: 'get',
      service: 's',
      account: 'a',
    });
  });

  it('drops anything else', () => {
    for (const raw of [
      null,
      'ael:ready',
      { type: 'ael:ready', port: 80, ipv6: 'bound' },
      { type: 'ael:ready', port: 40123 },
      { type: 'ael:ready', port: 40123, ipv6: 'maybe' },
      { type: 'ael:ready', port: 40123, ipv6: 'bound', token: 'x' },
      { type: 'ael:open', target: 'settings' },
      { type: 'ael:open', target: 'workflow', path: '' },
      { type: 'ael:open', target: 'workflow', path: 'x'.repeat(5000) },
      { type: 'ael:secrets', id: -1, op: 'get', service: 's', account: 'a' },
      { type: 'ael:secrets', id: 1, op: 'list-all' },
      { type: 'ael:secrets', id: 1, op: 'set', service: 's', account: 'a', password: '' },
      { type: 'ael:secrets', id: 1, op: 'set', service: 's', account: 'a', password: 'x'.repeat(64 * 1024 + 1) },
      { type: 'ael:secrets', id: 1, op: 'get', service: 's', account: 'a', extra: true },
      { type: 'ael:engine', engine: null },
    ]) {
      expect(parseEditorMessage(raw), JSON.stringify(raw)?.slice(0, 80)).toBeNull();
    }
  });
});
