// The Automations screen (main/automations.ts): one [[triggers]] table per automation, written into the
// policy with the presence token while the rest of the policy stays as written; the workflow's SHA-256
// taken when saved; a webhook token made here, shown once, kept only as its SHA-256.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { automationsHandlers, AutomationsManager, triggerTable, tomlValue, withTrigger } from '../../src/main/automations';
import { EngineRequestError } from '../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import type { AutomationsInfo, TriggerSave } from '../../src/shared/automations';
import { tempDir } from './setup/helpers';

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["~/notes"]  # my notes

# Mail
[accounts.work]
kind = "imap"

[approvals]
effects = ["irreversible"]
`;

function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The [[triggers]] tables of a policy, read the way these tests write them. */
function triggersOf(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let current: Record<string, unknown> | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (/^\[\[\s*triggers\s*\]\]$/.test(line)) {
      current = {};
      out.push(current);
      continue;
    }
    if (/^\[/.test(line)) {
      current = null;
      continue;
    }
    if (!current || !line || line.startsWith('#')) continue;
    const kv = /^([a-z_0-9]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const value = kv[2]!;
    if (value.startsWith('{')) {
      const inner: Record<string, unknown> = {};
      for (const m of value.matchAll(/([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|true|false|-?\d+(?:\.\d+)?)/g)) inner[m[1]!] = JSON.parse(m[2]!);
      current[kv[1]!] = inner;
    } else current[kv[1]!] = JSON.parse(value);
  }
  return out;
}

class FakeEngine {
  text = POLICY;
  readonly calls: { method: string; url: string; body?: unknown; presence: boolean }[] = [];
  paused = false;
  compile: unknown = { ir: { workflows: { main: { inputs: { path: { type: 'string', required: true }, n: { type: 'int', required: false } } }, helper: { inputs: {} } } }, plan: { main: {} } };

  triggers() {
    return triggersOf(this.text).map((t) => {
      const kind = t.schedule ? 'schedule' : t.folder ? 'folder' : t.webhook ? 'webhook' : 'mail';
      return { ...t, kind, on: t.on ?? true };
    });
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, url, body: options.body, presence: options.presence instanceof PresenceGrant });
    if (method === 'GET' && url === '/v1/policy') {
      return { text: this.text, accounts: { accounts: { work: { services: ['mail'] }, home: { services: ['calendar'] } } }, integrations: { triggers: this.triggers(), keys: {}, mcp: {}, webhook_port: 47100 } };
    }
    if (method === 'GET' && url === '/v1/triggers') return { paused: this.paused, webhook_port: 47100, webhooks_listening: true, triggers: this.triggers().map((t) => ({ ...t, fired: 0 })) };
    const needsPresence = (): void => {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
    };
    if (method === 'PUT' && url === '/v1/policy') {
      needsPresence();
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    if (method === 'POST' && url === '/v1/compile') {
      if (this.compile instanceof Error) throw this.compile;
      return this.compile;
    }
    if (method === 'POST' && url === '/v1/triggers/pause') {
      needsPresence();
      this.paused = (options.body as { paused: boolean }).paused;
      return { paused: this.paused };
    }
    if (method === 'POST' && /^\/v1\/triggers\/[^/]+\/run$/.test(url)) {
      needsPresence();
      return { run_id: 'run-1' };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
}

function rig() {
  const engine = new FakeEngine();
  const emitted: AutomationsInfo[] = [];
  const logs: string[] = [];
  let atLogin = false;
  const manager = new AutomationsManager({
    client: engine,
    log: { info: (_, m) => logs.push(m), warn: (_, m) => logs.push(`warn: ${m}`) },
    emit: (info) => emitted.push(info),
    chooseWorkflow: async () => null,
    chooseFolder: async () => null,
    loginItem: { get: () => atLogin, set: (on) => (atLogin = on) },
  });
  const dir = tempDir('ael-automations-');
  const workflow = path.join(dir, 'note.ael');
  fs.writeFileSync(workflow, 'workflow main {}\n');
  return { engine, manager, emitted, logs, workflow, dir };
}

describe('the policy text', () => {
  it('writes TOML values for inputs', () => {
    expect(tomlValue('a "quoted"\nline')).toBe('"a \\"quoted\\"\\nline"');
    expect(tomlValue([1, true, 'x'])).toBe('[1, true, "x"]');
    expect(tomlValue({ simple: 1, 'needs quotes': { deep: false } })).toBe('{ simple = 1, "needs quotes" = { deep = false } }');
    expect(() => tomlValue(Number.NaN)).toThrow();
    expect(() => tomlValue(null)).toThrow();
  });

  it('writes one table per kind', () => {
    const base = { name: 'daily', workflow: '/w/a.ael', on: true, inputs: {} } satisfies Partial<TriggerSave>;
    expect(triggerTable({ ...base, kind: 'schedule', schedule: '0 8 * * *', entry: 'main', inputs: { n: 3 } }, 'f'.repeat(64))).toBe(
      [
        "# Automations: runs on a schedule. sha256 is the workflow file's, when you saved it.",
        '[[triggers]]',
        'name = "daily"',
        'workflow = "/w/a.ael"',
        `sha256 = "${'f'.repeat(64)}"`,
        'entry = "main"',
        'schedule = "0 8 * * *"',
        'inputs = { n = 3 }',
        '',
      ].join('\n'),
    );
    const folder = triggerTable({ ...base, kind: 'folder', on: false, folder: '/in', pattern: '*.pdf', recursive: true, input: 'path' }, 'a'.repeat(64));
    expect(folder).toContain('on = false\nfolder = "/in"\npattern = "*.pdf"\nrecursive = true\ninput = "path"\n');
    expect(triggerTable({ ...base, kind: 'webhook' }, 'a'.repeat(64), 'b'.repeat(64))).toContain(`webhook = true\ntoken_sha256 = "${'b'.repeat(64)}"\n`);
    expect(triggerTable({ ...base, kind: 'mail', account: 'work', mailbox: 'Invoices', input: 'id' }, 'a'.repeat(64))).toContain('mail = { account = "work", folder = "Invoices" }\ninput = "id"\n');
    expect(triggerTable({ ...base, kind: 'mail', account: 'work', mailbox: 'INBOX', input: 'id' }, 'a'.repeat(64))).toContain('mail = { account = "work" }\n');
  });

  it('adds, replaces and removes one [[triggers]] table, leaving the rest as written', () => {
    const one = '[[triggers]]\nname = "one"\nschedule = "hourly"\n';
    const two = '[[triggers]]\nname = "two"\nschedule = "daily"\n';
    let text = withTrigger(POLICY, 'one', `# first\n${one}`);
    text = withTrigger(text, 'two', two);
    expect(text).toBe(`${POLICY}\n# first\n${one}\n${two}`);
    const replaced = withTrigger(text, 'one', '[[triggers]]\nname = "one"\nschedule = "weekly"\n');
    expect(replaced).toContain('name = "one"\nschedule = "weekly"\n\n[[triggers]]\nname = "two"');
    expect(replaced).not.toContain('# first');
    expect(replaced.startsWith(POLICY)).toBe(true);
    const removed = withTrigger(text, 'one', null);
    expect(removed).toBe(`${POLICY}\n${two}`);
    expect(withTrigger(removed, 'two', null)).toBe(POLICY);
    expect(withTrigger(POLICY, 'missing', null)).toBe(POLICY);
  });

  it('keeps the comments above the next table with that table, and skips multi-line strings', () => {
    const text = `[[triggers]]\nname = "a"\nschedule = "hourly"\n\n# about b\n[[triggers]]\nname = "b"\nschedule = "daily"\n`;
    expect(withTrigger(text, 'a', null)).toBe(`# about b\n[[triggers]]\nname = "b"\nschedule = "daily"\n`);
    const tricky = `[notes]\ntext = """\n[[triggers]]\nname = "a"\n"""\n`;
    expect(withTrigger(tricky, 'a', null)).toBe(tricky);
    expect(withTrigger('[[triggers]]\nname = "a-b"\n', 'a-b', null)).toBe('\n');
  });
});

describe('the manager', () => {
  it('reads a workflow file: its SHA-256 and the inputs of each entry workflow', async () => {
    const r = rig();
    expect(await r.manager.inspect(r.workflow)).toEqual({
      path: r.workflow,
      sha256: sha('workflow main {}\n'),
      workflows: [{ name: 'main', inputs: [{ name: 'path', type: 'string', required: true }, { name: 'n', type: 'int', required: false }] }],
    });
    await expect(r.manager.inspect('relative.ael')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.inspect(path.join(r.dir, 'missing.ael'))).rejects.toMatchObject({ code: 'workflow' });
    r.engine.compile = new EngineRequestError('compile_error', 'bad', 400);
    await expect(r.manager.inspect(r.workflow)).rejects.toThrow(/does not compile/);
  });

  it('saves a schedule with the SHA-256 of the workflow, through one policy change with the click', async () => {
    const r = rig();
    const { info, token } = await r.manager.save({ name: 'daily', kind: 'schedule', on: true, workflow: r.workflow, schedule: '0 8 * * *', inputs: {} }, click());
    expect(token).toBeNull();
    expect(r.engine.text.startsWith(POLICY)).toBe(true);
    expect(triggersOf(r.engine.text)).toEqual([{ name: 'daily', workflow: r.workflow, sha256: sha('workflow main {}\n'), schedule: '0 8 * * *' }]);
    expect(info.triggers.map((t) => [t.name, t.kind, t.on])).toEqual([['daily', 'schedule', true]]);
    expect(info.mailAccounts).toEqual(['work']);
    expect(r.emitted).toHaveLength(1);
    expect(r.engine.calls.filter((c) => c.method === 'PUT').every((c) => c.presence)).toBe(true);
  });

  it('checks what each kind needs', async () => {
    const r = rig();
    const base = { name: 'x', on: true, workflow: r.workflow, inputs: {} } as const;
    await expect(r.manager.save({ ...base, kind: 'schedule', schedule: ' ' }, click())).rejects.toThrow(/schedule/);
    await expect(r.manager.save({ ...base, kind: 'folder', folder: 'rel', input: 'path' }, click())).rejects.toThrow(/folder/);
    await expect(r.manager.save({ ...base, kind: 'folder', folder: r.dir }, click())).rejects.toThrow(/input/);
    await expect(r.manager.save({ ...base, kind: 'mail', input: 'id' }, click())).rejects.toThrow(/account/);
    await expect(r.manager.save({ ...base, kind: 'schedule', schedule: 'hourly', workflow: 'note.ael' }, click())).rejects.toMatchObject({ code: 'bad_request' });
    expect(r.engine.text).toBe(POLICY);
  });

  it('gives a new webhook a token once, keeps it across changes, and makes a new one only when asked', async () => {
    const r = rig();
    const hook = { name: 'hook', kind: 'webhook', on: true, workflow: r.workflow, inputs: {} } as const;
    const first = await r.manager.save(hook, click());
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(r.engine.text).not.toContain(first.token!);
    expect(triggersOf(r.engine.text)[0]).toMatchObject({ webhook: true, token_sha256: sha(first.token!) });
    expect(first.info.triggers[0]?.url).toBe('http://127.0.0.1:47100/hooks/hook');

    const changed = await r.manager.save({ ...hook, entry: 'main' }, click());
    expect(changed.token).toBeNull();
    expect(triggersOf(r.engine.text)[0]).toMatchObject({ entry: 'main', token_sha256: sha(first.token!) });

    const renewed = await r.manager.save(hook, click(), { newToken: true });
    expect(renewed.token).not.toBe(first.token);
    expect(triggersOf(r.engine.text)[0]).toMatchObject({ token_sha256: sha(renewed.token!) });
    expect(triggersOf(r.engine.text)).toHaveLength(1);
  });

  it('turns one off, confirms its workflow again after an edit, and removes it', async () => {
    const r = rig();
    await r.manager.save({ name: 'mail', kind: 'mail', on: true, workflow: r.workflow, account: 'work', mailbox: 'Invoices', input: 'id', inputs: { n: 2 } }, click());
    await r.manager.update('mail', { on: false }, click());
    expect(triggersOf(r.engine.text)[0]).toMatchObject({ on: false, mail: { account: 'work', folder: 'Invoices' }, input: 'id', inputs: { n: 2 }, sha256: sha('workflow main {}\n') });

    fs.writeFileSync(r.workflow, 'workflow main { edited }\n');
    await r.manager.update('mail', { on: false }, click());
    expect(triggersOf(r.engine.text)[0]?.sha256).toBe(sha('workflow main {}\n'));
    await r.manager.update('mail', { confirm: true }, click());
    expect(triggersOf(r.engine.text)[0]).toMatchObject({ on: false, sha256: sha('workflow main { edited }\n') });

    await expect(r.manager.update('nope', { on: true }, click())).rejects.toMatchObject({ code: 'not_found' });
    const info = await r.manager.remove('mail', click());
    expect(info.triggers).toEqual([]);
    expect(r.engine.text).toBe(POLICY);
    await expect(r.manager.remove('mail', click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('runs one now and pauses all, with the click; starting at login needs none', async () => {
    const r = rig();
    expect(await r.manager.runNow('daily', click())).toEqual({ runId: 'run-1' });
    expect((await r.manager.pause(true, click())).paused).toBe(true);
    expect((await r.manager.setOpenAtLogin(true)).openAtLogin).toBe(true);
  });

  it('says what is wrong when the engine cannot answer', async () => {
    const r = rig();
    r.engine.request = async () => {
      throw new Error('the engine is not running');
    };
    expect(await r.manager.info()).toMatchObject({ triggers: [], problem: 'the engine is not running' });
  });

  it('refuses every change without a click just before', async () => {
    const r = rig();
    const gate = new PresenceGate();
    const handlers = automationsHandlers(r.manager, gate, { warn: (_, m) => r.logs.push(`warn: ${m}`) });
    const ctx = { sender: { id: 1 } as SenderLike } as InvokeContext;
    const save = { trigger: { name: 'daily', kind: 'schedule', on: true, workflow: r.workflow, schedule: 'hourly', inputs: {} } as TriggerSave };
    for (const result of [await handlers.automationsSave(ctx, save), await handlers.automationsRemove(ctx, 'daily'), await handlers.automationsRunNow(ctx, 'daily'), await handlers.automationsPause(ctx, true)]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    }
    expect(r.engine.text).toBe(POLICY);
    gate.noteInput(1, { type: 'keyDown', key: 'Enter' });
    expect(await handlers.automationsSave(ctx, save)).toMatchObject({ ok: true, value: { token: null } });
    expect(r.logs.filter((l) => l.startsWith('warn:'))).toHaveLength(4);
  });
});
