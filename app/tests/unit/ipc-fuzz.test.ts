// IPC fuzzing (plan M10, "IPC fuzzing"; docs/security/electron-checklist.md): random arguments and senders
// against every channel of the contract, through the same wrapper the app registers (src/main/ipc.ts).
//
// What must hold for any input a hostile page can send:
// - a handler runs only for the app's own main frame, and only with arguments its schema accepts;
// - anything else is an IpcRefused, never another error and never a crash;
// - nothing reaches Object.prototype;
// - arguments nested too deeply or too large are refused before the schema runs (zod would overflow
//   its stack: a RangeError, found by this file).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { InvokeChannel } from '../../src/shared/channels';
import { Invoke } from '../../src/shared/channels';
import { invokeContract } from '../../src/shared/ipc';
import { IpcRefused, MAX_DEPTH, MAX_NODES, trustedSender, withinShape, wrapInvokeHandler, type InvokeHandlers } from '../../src/main/ipc';
import { RotatingLog } from '../../src/main/log';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-ipc-fuzz-'));
const log = new RotatingLog(path.join(dir, 'app.log'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const isTrusted = trustedSender(new Set(['app://ael']));
const appFrame = { url: 'app://ael/index.html', parent: null };
const sender = { id: 1, send: () => {}, isDestroyed: () => false, once: () => {} };
const channels = Object.keys(invokeContract) as InvokeChannel[];

class Reached extends Error {}

/** The wrapped handler for `channel`; the handler itself only records that it ran, with what. */
function probe(channel: InvokeChannel) {
  const seen: unknown[][] = [];
  const handler = ((_context: unknown, ...args: unknown[]) => {
    seen.push(args);
    throw new Reached();
  }) as unknown as InvokeHandlers[typeof channel];
  return { seen, call: wrapInvokeHandler(channel, handler, isTrusted, log) };
}

/** Values a page can send over structured clone, with the awkward ones weighted in. */
const value = fc.oneof(
  { weight: 3, arbitrary: fc.anything({ maxDepth: 3, maxKeys: 4, withBigInt: true, withDate: true, withMap: true, withSet: true, withTypedArray: true, withSparseArray: true, withNullPrototype: true, withObjectString: true, stringUnit: 'binary' }) },
  { weight: 1, arbitrary: fc.constantFrom('../../etc/passwd', '..\\..\\Windows', '/etc/passwd', 'C:\\Windows\\System32', 'file:///etc/passwd', '\u0000', 'a'.repeat(100_000), '__proto__', 'constructor') },
  { weight: 1, arbitrary: fc.constant(JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}')) },
);

/** Whether `schema` accepts `args`; a schema that throws accepts nothing (src/main/ipc.ts). */
function accepts(schema: { safeParse(value: unknown): { success: boolean } }, args: unknown[]): boolean {
  try {
    return schema.safeParse(args).success;
  } catch {
    return false;
  }
}

async function outcome(call: (event: never, ...args: unknown[]) => Promise<unknown>, frame: unknown, args: unknown[]) {
  try {
    await call({ senderFrame: frame, sender } as never, ...args);
    return 'answered';
  } catch (error) {
    if (error instanceof Reached) return 'reached';
    if (error instanceof IpcRefused) return 'refused';
    throw error;
  }
}

describe('arguments that make a schema throw', () => {
  // Found by the fuzzing below on CI: zod runs a length check after the type check failed, and comparing a
  // `length` without a prototype raised a TypeError out of safeParse.
  it.each(channels)('%s refuses a value whose length has no prototype', async (channel) => {
    const { call } = probe(channel);
    const args = [{ length: Object.create(null) }];
    expect(await outcome(call, appFrame, args)).toBe('refused');
  });
});

describe('every channel, random arguments from the app page', () => {
  it.each(channels)('%s runs its handler only with arguments its schema accepts', async (channel) => {
    const { call, seen } = probe(channel);
    const schema = invokeContract[channel].args;
    await fc.assert(
      fc.asyncProperty(fc.array(value, { maxLength: 4 }), async (args) => {
        const result = await outcome(call, appFrame, args);
        expect(result).not.toBe('answered');
        const accepted = accepts(schema, args);
        if (result === 'reached') {
          expect(accepted).toBe(true);
          // the handler gets the schema's output, not the page's objects
          expect(seen.at(-1)).toEqual(schema.parse(args));
        } else {
          expect(accepted && withinShape(args)).toBe(false);
        }
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { numRuns: 150 },
    );
  });
});

describe('senders', () => {
  const frame = fc.record({
    url: fc.oneof(
      fc.webUrl(),
      fc.string(),
      fc.constantFrom('app://ael/index.html', 'app://ael/', 'app://ael.evil/', 'app://ael@evil/', 'app://evil/ael', 'APP://AEL/index.html', 'app://ael:80/', 'file:///index.html', 'devtools://devtools/', 'chrome-error://chromewebdata/', 'about:blank', 'data:text/html,x'),
    ),
    parent: fc.oneof(fc.constant(null), fc.constant(undefined), fc.object()),
  });

  it('only the main frame of app://ael reaches a handler', async () => {
    const { call } = probe(Invoke.engineStatus);
    await fc.assert(
      fc.asyncProperty(fc.option(frame, { nil: null }), async (f) => {
        const result = await outcome(call, f, []);
        const origin = (() => {
          try {
            const u = new URL(f?.url ?? '');
            return `${u.protocol}//${u.host}`;
          } catch {
            return null;
          }
        })();
        expect(result === 'reached').toBe(f !== null && f.parent === null && origin === 'app://ael');
      }),
      { numRuns: 2000 },
    );
  });
});

describe('the shape check before the schema', () => {
  it('refuses 200,000 nested arrays with an IpcRefused, not a stack overflow', async () => {
    const deep: unknown[] = [];
    let current = deep;
    for (let i = 0; i < 200_000; i++) {
      const next: unknown[] = [];
      current.push(next);
      current = next;
    }
    const { call, seen } = probe(Invoke.runsStart);
    const args = [{ source: 'workflow x() {}', workflow: 'x', mode: 'run', inputs: { a: deep } }];
    await expect(outcome(call, appFrame, args)).resolves.toBe('refused');
    expect(seen).toHaveLength(0);
  });

  it('refuses too many values, and lets ordinary arguments through', () => {
    expect(withinShape(Array.from({ length: MAX_NODES }, () => 1))).toBe(false);
    expect(withinShape([{ a: [1, 2, { b: 'c' }] }, 'x', null])).toBe(true);
    const atLimit: unknown[] = [];
    let current = atLimit;
    for (let i = 1; i < MAX_DEPTH; i++) {
      const next: unknown[] = [];
      current.push(next);
      current = next;
    }
    expect(withinShape(atLimit)).toBe(true);
    expect(withinShape([atLimit])).toBe(false);
  });

  it('measures any value without recursing (property)', () => {
    fc.assert(
      fc.property(fc.anything({ maxDepth: 8 }), (v) => {
        expect(typeof withinShape(v)).toBe('boolean');
      }),
      { numRuns: 1000 },
    );
  });
});
