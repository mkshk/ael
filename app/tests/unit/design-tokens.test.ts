// The design tokens (src/renderer/src/styles/tokens.css; docs/accessibility.md): every text colour
// meets WCAG 2.2 AA (4.5:1) on every background it can sit on, in light and dark, and the Workspace
// editor's copy of the palette (editor/ael-theia/src/browser/ael-themes.ts) matches the app's.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../../..');
const css = fs.readFileSync(path.join(root, 'app/src/renderer/src/styles/tokens.css'), 'utf8');
const editor = fs.readFileSync(path.join(root, 'editor/ael-theia/src/browser/ael-themes.ts'), 'utf8');

function block(source: string, start: string): string {
  const from = source.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  return source.slice(from, source.indexOf('\n}', from));
}

function tokens(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block(css, `${selector} {`).matchAll(/--ael-([a-z-]+):\s*(#[0-9a-f]{6});/g)) out[m[1]!] = m[2]!;
  return out;
}

function palette(name: 'light' | 'dark'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block(editor, `const ${name}: Palette = {`).matchAll(/(\w+): '(#[0-9a-f]{6})'/g)) {
    out[m[1]!.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)] = m[2]!;
  }
  return out;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const themes = { light: tokens(':root'), dark: tokens("[data-theme='dark']") };
const TEXT = ['fg', 'fg-muted', 'fg-subtle', 'accent-text', 'info', 'success', 'warning', 'danger', 'violet'];
const BACKGROUNDS = ['canvas', 'panel', 'hover', 'active', 'accent-subtle', 'info-subtle', 'success-subtle', 'warning-subtle', 'danger-subtle', 'violet-subtle'];

describe('design tokens', () => {
  for (const [name, t] of Object.entries(themes)) {
    it(`every text colour has 4.5:1 on every background (${name})`, () => {
      const low: string[] = [];
      for (const fg of TEXT) {
        for (const bg of BACKGROUNDS) {
          // the light theme's canvas is white and not a token of its own
          const back = t[bg] ?? (bg === 'canvas' ? '#ffffff' : undefined);
          expect(t[fg], fg).toBeDefined();
          expect(back, bg).toBeDefined();
          const ratio = contrast(t[fg]!, back!);
          if (ratio < 4.5) low.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
        }
      }
      expect(low).toEqual([]);
    });

    it(`the accent button's text has 4.5:1 (${name})`, () => {
      expect(contrast(t['accent-fg']!, t.accent!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['accent-fg']!, t['accent-hover']!)).toBeGreaterThanOrEqual(4.5);
    });

    it(`a control's border has 3:1 against the canvas (${name}, WCAG 1.4.11)`, () => {
      expect(contrast(t['control-line']!, t.canvas ?? '#ffffff')).toBeGreaterThanOrEqual(3);
    });

    it(`the editor's ${name} palette matches the app's`, () => {
      const copy = palette(name as 'light' | 'dark');
      const shared = Object.keys(copy).filter((key) => key in t);
      expect(shared.length).toBeGreaterThan(15);
      for (const key of shared) expect(copy[key], key).toBe(t[key]);
    });
  }
});
