'use client';

import { useEffect } from 'react';
import { detectArch, detectOs } from '../lib/platform';
import type { Target } from '../lib/releases';

interface UaData {
  platform?: string;
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
}

/** Marks the download for the visitor's computer and moves it to the top. Without JavaScript the list stays as it is. */
export function SuggestedPlatform({ targets }: { targets: Target[] }) {
  useEffect(() => {
    const data = (navigator as Navigator & { userAgentData?: UaData }).userAgentData;
    const os = detectOs({ userAgent: navigator.userAgent, platform: data?.platform, maxTouchPoints: navigator.maxTouchPoints });
    if (!os) return;
    let cancelled = false;
    const mark = (arch: string | null) => {
      if (cancelled) return;
      const order: Target[] = os === 'mac' ? (arch === 'x64' ? ['mac-x64', 'mac-arm64'] : ['mac-arm64', 'mac-x64']) : [`${os}-${arch ?? 'x64'}` as Target];
      const target = order.find((candidate) => targets.includes(candidate));
      if (!target) return;
      const section = document.querySelector<HTMLElement>(`.platform[data-target="${target}"]`);
      if (!section) return;
      section.dataset.suggested = 'true';
      section.querySelector<HTMLElement>('[data-suggested-badge]')?.removeAttribute('hidden');
      section.style.order = '-1';
    };
    const hints = data?.getHighEntropyValues?.(['architecture']);
    if (hints) hints.then((values) => mark(detectArch(values.architecture)), () => mark(null));
    else mark(null);
    return () => {
      cancelled = true;
    };
  }, [targets]);
  return null;
}
