import { describe, expect, it } from 'vitest';
import { duration, timeAgo, valueText } from '../../src/renderer/src/lib/format';

describe('format', () => {
  it('prints durations at a useful precision', () => {
    expect(duration(0.4)).toBe('0.4 ms');
    expect(duration(12.4)).toBe('12 ms');
    expect(duration(2_300)).toBe('2.3 s');
    expect(duration(42_000)).toBe('42 s');
    expect(duration(65_000)).toBe('1 min 5 s');
    expect(duration(2 * 3_600_000 + 3 * 60_000)).toBe('2 h 3 min');
    expect(duration(-1)).toBe('–');
  });

  it('prints relative times', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(timeAgo('2026-12-22T11:59:30Z', now)).toBe('just now');
    expect(timeAgo('2026-12-22T11:55:00Z', now)).toBe('5 minutes ago');
    expect(timeAgo('2026-12-21T12:00:00Z', now)).toBe('yesterday');
    expect(timeAgo('not a date', now)).toBe('not a date');
  });

  it('shows values as text: strings raw, the rest as JSON, capped', () => {
    expect(valueText('a\nb')).toBe('a\nb');
    expect(valueText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(valueText('x'.repeat(30), 10)).toBe(`${'x'.repeat(10)}\n…`);
  });
});
