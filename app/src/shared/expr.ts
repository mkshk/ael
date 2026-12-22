// Prints an AEL IR expression (engine/docs/IR.md) the way it reads in AEL source, for the
// run inspector: `{"get": {"ref": "input"}, "field": "invoice"}` becomes `input.invoice`.
// Pure and total: an unknown shape prints as compact JSON instead of throwing.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const MAX_LENGTH = 400;

/** Binding strength of binary operators; higher binds tighter. */
const PRECEDENCE: Record<string, number> = {
  or: 1,
  and: 2,
  '==': 3,
  '!=': 3,
  '<': 3,
  '<=': 3,
  '>': 3,
  '>=': 3,
  in: 3,
  '+': 4,
  '-': 4,
  '*': 5,
  '/': 5,
  '%': 5,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function literal(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

function print(e: unknown, parent: number): string {
  if (!isObject(e)) return literal(e);
  if ('lit' in e) return literal(e.lit);
  if (typeof e.ref === 'string') return e.ref;
  if ('get' in e && typeof e.field === 'string') return `${print(e.get, 9)}.${e.field}`;
  if ('index' in e && 'at' in e) return `${print(e.index, 9)}[${print(e.at, 0)}]`;
  if (typeof e.schema === 'string') return e.schema;
  if (typeof e.failed === 'string') return `failed(${e.failed})`;
  if (typeof e.error === 'string') return `error(${e.error})`;
  if (typeof e.call === 'string' && Array.isArray(e.args)) {
    return `${e.call}(${e.args.map((a) => print(a, 0)).join(', ')})`;
  }
  if (typeof e.op === 'string' && Array.isArray(e.args)) {
    const args = e.args as unknown[];
    if (e.op === 'not' && args.length === 1) return wrap(`not ${print(args[0], 6)}`, 6, parent);
    if (e.op === 'neg' && args.length === 1) return `-${print(args[0], 8)}`;
    const own = PRECEDENCE[e.op];
    if (own !== undefined && args.length === 2) {
      return wrap(`${print(args[0], own)} ${e.op} ${print(args[1], own + 1)}`, own, parent);
    }
  }
  if (Array.isArray(e.list)) return `[${e.list.map((a) => print(a, 0)).join(', ')}]`;
  if (isObject(e.map)) {
    const entries = Object.entries(e.map).map(([k, v]) => `${JSON.stringify(k)}: ${print(v, 0)}`);
    return `{${entries.join(', ')}}`;
  }
  if (Array.isArray(e.concat)) {
    const parts = e.concat.map((p) =>
      isObject(p) && typeof p.lit === 'string' ? p.lit.replace(/[\\"{]/g, (c) => `\\${c}`) : `{${print(p, 0)}}`,
    );
    return `"${parts.join('')}"`;
  }
  return JSON.stringify(e as Json);
}

function wrap(text: string, own: number, parent: number): string {
  return own < parent ? `(${text})` : text;
}

/** The expression as AEL-like source text, at most a few hundred characters. */
export function printExpr(e: unknown): string {
  const text = print(e, 0);
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text;
}

/** Prints an IR type (`{"list": "String"}`) as AEL writes it (`List<String>`). */
export function printType(t: unknown): string {
  if (typeof t === 'string') return t;
  if (!isObject(t)) return 'Any';
  if ('optional' in t) return `${printType(t.optional)}?`;
  if ('list' in t) return `List<${printType(t.list)}>`;
  if (Array.isArray(t.map) && t.map.length === 2) return `Map<${printType(t.map[0])}, ${printType(t.map[1])}>`;
  if (typeof t.record === 'string') return t.record;
  if (isObject(t.fields)) {
    return `{${Object.entries(t.fields)
      .map(([k, v]) => `${k}: ${printType(v)}`)
      .join(', ')}}`;
  }
  return 'Any';
}
