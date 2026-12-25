import { describe, expect, it } from 'vitest';
import { bytes, duration, memory, rate, sentences, timeAgo, valueText } from '../../src/renderer/src/lib/format';

describe('format', () => {
  it('prints download and disk sizes in decimal units, memory in binary units', () => {
    expect(bytes(0)).toBe('0 B');
    expect(bytes(980_000_000)).toBe('980 MB');
    expect(bytes(1_756_992_961)).toBe('1.8 GB');
    expect(bytes(17_000_000_000)).toBe('17 GB');
    expect(bytes(2_500)).toBe('2.5 kB');
    expect(bytes(1.2e12)).toBe('1.2 TB');
    expect(bytes(null)).toBe('–');
    expect(bytes(-1)).toBe('–');
    expect(memory(8_589_934_592)).toBe('8.0 GB');
    expect(memory(17_179_869_184)).toBe('16 GB');
    expect(memory(512 * 1024 ** 2)).toBe('512 MB');
    expect(memory(undefined)).toBe('–');
    expect(rate(12_400_000)).toBe('12 MB/s');
    expect(rate(undefined)).toBe('');
  });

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

  it('turns reasons into sentences without changing words such as macOS', () => {
    expect(sentences(['needs 16 GB of memory'])).toBe('Needs 16 GB of memory.');
    expect(sentences(['macOS and Windows read text with their own OCR'])).toBe('macOS and Windows read text with their own OCR.');
    expect(sentences(['the NVIDIA driver is too old: install one for CUDA 13 (version 580 or later)', ' done! ', ''])).toBe(
      'The NVIDIA driver is too old: install one for CUDA 13 (version 580 or later). Done!',
    );
    expect(sentences(['AMD GPUs are not supported yet'])).toBe('AMD GPUs are not supported yet.');
  });
});
