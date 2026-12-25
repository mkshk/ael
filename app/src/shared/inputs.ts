// Workflow inputs in the run form: which control each declared type gets, and how the text
// typed into it becomes the JSON value the engine checks. The conversion follows the
// engine's `coerce_text` (engine/src/ael/runtime/values.py), which `ael run -i name=value`
// uses, so the form and the command line accept the same text.
import type { InputKind } from './editor';

/** The control for an IR type, and whether null is allowed (`T?`). */
export function inputKind(type: unknown): { kind: InputKind; optional: boolean } {
  if (type !== null && typeof type === 'object' && 'optional' in type) {
    return { kind: inputKind((type as { optional: unknown }).optional).kind, optional: true };
  }
  switch (type) {
    case 'String':
      return { kind: 'text', optional: false };
    case 'Path':
      return { kind: 'path', optional: false };
    case 'Int':
      return { kind: 'int', optional: false };
    case 'Float':
      return { kind: 'float', optional: false };
    case 'Bool':
      return { kind: 'bool', optional: false };
    case 'Duration':
      return { kind: 'duration', optional: false };
    case 'Any':
      return { kind: 'any', optional: false };
    default:
      // Lists, maps, records and schemas are typed as JSON.
      return { kind: 'json', optional: false };
  }
}

export type Coerced = { ok: true; value: unknown } | { ok: false; message: string };

const DURATION_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * The value for `text`, or why it is not one. Empty text gives `undefined`: the input is left
 * out, so the engine uses its default (or, in a dry run, a sample).
 */
export function coerceInput(text: string, kind: InputKind, optional: boolean): Coerced {
  if (text.trim() === '') return { ok: true, value: undefined };
  if (optional && text.trim() === 'null') return { ok: true, value: null };
  const value = text.trim();
  switch (kind) {
    case 'text':
    case 'path':
      return { ok: true, value: text };
    case 'int':
      return /^-?\d+$/.test(value) ? { ok: true, value: Number.parseInt(value, 10) } : { ok: false, message: 'Enter a whole number.' };
    case 'duration': {
      if (/^\d+$/.test(value)) return { ok: true, value: Number.parseInt(value, 10) };
      const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value);
      if (match) return { ok: true, value: Math.round(Number(match[1]) * DURATION_MS[match[2]!]!) };
      return { ok: false, message: 'Enter milliseconds, or a duration such as 30s, 5m or 2h.' };
    }
    case 'float': {
      const ok = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(value);
      return ok ? { ok: true, value: Number(value) } : { ok: false, message: 'Enter a number.' };
    }
    case 'bool': {
      const lower = value.toLowerCase();
      if (['true', 'yes', '1'].includes(lower)) return { ok: true, value: true };
      if (['false', 'no', '0'].includes(lower)) return { ok: true, value: false };
      return { ok: false, message: 'Choose true or false.' };
    }
    case 'any':
      // As the engine reads Any: a list or a map is JSON, anything else is the text itself.
      if (!/^[[{]/.test(value)) return { ok: true, value: text };
      return json(value);
    case 'json':
      return json(value);
  }
}

function json(value: string): Coerced {
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch {
    return { ok: false, message: 'Enter JSON, such as ["a", "b"] or {"key": 1}.' };
  }
}

const NAMED_KINDS: Record<string, InputKind> = { String: 'text', Path: 'path', Int: 'int', Float: 'float', Bool: 'bool', Duration: 'duration', Any: 'any' };

/**
 * The control for a type printed as AEL, as pack reports give it ("String", "Int?", "List<String>"):
 * a trailing `?` allows null; lists, maps, records and schemas are typed as JSON.
 */
export function inputKindOfText(type: string): { kind: InputKind; optional: boolean } {
  const trimmed = type.trim();
  const optional = trimmed.endsWith('?');
  const base = optional ? trimmed.slice(0, -1).trim() : trimmed;
  return { kind: NAMED_KINDS[base] ?? 'json', optional };
}
