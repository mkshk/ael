import { describe, expect, it } from 'vitest';
import { detectArch, detectOs } from '../lib/platform';

const UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0',
  android: 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
  chromeos: 'Mozilla/5.0 (X11; CrOS x86_64 16000.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
};

describe('which download to suggest', () => {
  it('recognises the three desktop systems', () => {
    expect(detectOs({ userAgent: UA.mac })).toBe('mac');
    expect(detectOs({ userAgent: UA.windows })).toBe('windows');
    expect(detectOs({ userAgent: UA.linux })).toBe('linux');
  });

  it('prefers the browser platform hint', () => {
    expect(detectOs({ userAgent: UA.linux, platform: 'Windows' })).toBe('windows');
    expect(detectOs({ userAgent: '', platform: 'macOS' })).toBe('mac');
  });

  it('suggests nothing on phones, tablets and ChromeOS', () => {
    expect(detectOs({ userAgent: UA.android })).toBeNull();
    expect(detectOs({ userAgent: UA.iphone })).toBeNull();
    expect(detectOs({ userAgent: UA.mac, maxTouchPoints: 5 })).toBeNull();
    expect(detectOs({ userAgent: UA.chromeos })).toBeNull();
    expect(detectOs({ userAgent: 'curl/8.0' })).toBeNull();
  });

  it('reads the CPU only from the high-entropy hint', () => {
    expect(detectArch('arm')).toBe('arm64');
    expect(detectArch('x86')).toBe('x64');
    expect(detectArch(undefined)).toBeNull();
  });
});
