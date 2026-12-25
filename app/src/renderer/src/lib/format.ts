// Dates, times and durations for people, through Intl. Pure, so unit tests run in Node.
import { t } from '../i18n';

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'long' });
const absolute = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const clock = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

/** "5 minutes ago", "yesterday", or "just now" under a minute. Invalid dates print as given. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.round((then - now) / 1000);
  if (Math.abs(seconds) < 60) return t('time.justNow');
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return t('time.justNow');
}

/** "Dec 22, 2026, 9:35 PM". */
export function dateTime(iso: string): string {
  const then = Date.parse(iso);
  return Number.isNaN(then) ? iso : absolute.format(then);
}

/** "21:35:00". */
export function clockTime(iso: string): string {
  const then = Date.parse(iso);
  return Number.isNaN(then) ? iso : clock.format(then);
}

/** "0.4 ms", "12 ms", "2.3 s", "1 min 5 s", "2 h 3 min". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '–';
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const totalSeconds = Math.round(s);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} min ${totalSeconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A value from a workflow (argument, result, input) as text: strings raw, the rest JSON. */
export function valueText(value: unknown, limit = 20_000): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}

/** "980 MB", "1.8 GB", "17 GB": decimal units, as Ollama and download pages show sizes. */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return '–';
  if (n < 1e3) return `${n} B`;
  const units: [number, string][] = [
    [1e12, 'TB'],
    [1e9, 'GB'],
    [1e6, 'MB'],
    [1e3, 'kB'],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const value = n / size;
      return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
    }
  }
  return `${n} B`;
}

/** Memory and graphics memory, in binary units as the OS shows them: "16 GB", "8.0 GB". */
export function memory(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return '–';
  const gib = n / 1024 ** 3;
  if (gib >= 1) return `${gib < 10 ? gib.toFixed(1) : Math.round(gib)} GB`;
  return `${Math.round(n / 1024 ** 2)} MB`;
}

/** "12 MB/s". */
export function rate(bytesPerSecond: number | undefined): string {
  return bytesPerSecond === undefined ? '' : `${bytes(Math.round(bytesPerSecond))}/s`;
}

/**
 * Reasons from the engine ("needs 16 GB of memory") as sentences: each starts with a capital and ends
 * with a full stop. A first word that already mixes cases ("macOS", "iPhone") is left as it is.
 */
export function sentences(reasons: readonly string[]): string {
  return reasons
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const first = r.split(/\s/, 1)[0] ?? '';
      const keep = /[A-Z]/.test(first.slice(1));
      return `${keep ? r.charAt(0) : r.charAt(0).toUpperCase()}${r.slice(1)}${/[.!?]$/.test(r) ? '' : '.'}`;
    })
    .join(' ');
}
