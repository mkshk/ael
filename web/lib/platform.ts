// Which download to offer first. Detection only reorders the list: every download stays on
// the page, and the page works without JavaScript.

export type Os = 'mac' | 'windows' | 'linux';
export type Arch = 'arm64' | 'x64';

export interface ClientHints {
  userAgent: string;
  /** navigator.userAgentData.platform, where the browser has it (Chromium). */
  platform?: string;
  /** navigator.maxTouchPoints: iPadOS reports itself as a Mac. */
  maxTouchPoints?: number;
}

/** The desktop system the visitor is on; null for phones, tablets and anything unknown. */
export function detectOs({ userAgent, platform, maxTouchPoints = 0 }: ClientHints): Os | null {
  const ua = userAgent.toLowerCase();
  const hint = (platform ?? '').toLowerCase();
  if (/android|iphone|ipad|ipod|mobile/.test(ua) || hint === 'android' || hint === 'ios') return null;
  if (hint === 'macos' || /macintosh|mac os x/.test(ua)) return maxTouchPoints > 1 ? null : 'mac';
  if (hint === 'windows' || /windows nt/.test(ua)) return 'windows';
  if (hint === 'linux' || hint === 'chrome os' || /linux|x11|cros/.test(ua)) return /cros/.test(ua) || hint === 'chrome os' ? null : 'linux';
  return null;
}

/**
 * The CPU, from navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness']),
 * where the browser has it. Safari and Firefox do not say, and report Intel even on Apple
 * Silicon, so the Mac page lists Apple Silicon first.
 */
export function detectArch(architecture: string | undefined): Arch | null {
  if (architecture === 'arm') return 'arm64';
  if (architecture === 'x86') return 'x64';
  return null;
}
