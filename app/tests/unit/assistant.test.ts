// The Assistant (main/assistant.ts): objectives kept as typed, the planner's event stream turned into the
// history item, "Build a tool" mode, the history per profile in a private file, and saving a tool.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AssistantManager, TOOL_CONTEXT } from '../../src/main/assistant';
import { EngineRequestError } from '../../src/main/engine/client';
import { MAX_HISTORY, type AssistantInfo, type AssistantItem } from '../../src/shared/assistant';
import { tempDir } from './setup/helpers';

const SOURCE = 'workflow sort_files {\n  description: "Sorts files"\n}\n';

function sse(frames: { event: string; data: unknown }[]): string {
  return frames.map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`).join('');
}

/** A stream that sends `text` in two pieces, then closes (or stays open until aborted). */
function streamOf(text: string, open = false, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const middle = Math.floor(bytes.length / 2);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, middle));
      controller.enqueue(bytes.slice(middle));
      if (!open) controller.close();
      signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
    },
  });
}

function setup(options: { frames?: { event: string; data: unknown }[]; open?: boolean; streamError?: Error } = {}) {
  const dir = tempDir('ael-assistant-');
  let file: string | null = path.join(dir, 'assistant', 'history.json');
  const bodies: unknown[] = [];
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const emitted: AssistantInfo[] = [];
  let answer: unknown = { name: 'sort_files', version: '1.0.0', previous: null, change: 'new', warnings: [] };
  const manager = new AssistantManager({
    client: {
      stream: async (_path, _headers, signal, body) => {
        bodies.push(body);
        if (options.streamError) throw options.streamError;
        return streamOf(sse(options.frames ?? []), options.open, signal);
      },
      request: async (method, p, o) => {
        requests.push({ method, path: p, body: o?.body });
        return answer;
      },
    },
    log: { info: () => {}, warn: () => {} },
    emit: (info) => emitted.push(info),
    file: () => file,
    now: () => new Date('2026-12-25T10:00:00Z'),
  });
  return { manager, dir, bodies, requests, emitted, setFile: (f: string | null) => (file = f), answer: (a: unknown) => (answer = a), file: () => file };
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe('AssistantManager', () => {
  it('keeps an objective as it is typed, newest first, in a private file', () => {
    const { manager, file } = setup();
    const item = manager.save({ objective: 'Sort my downloads', mode: 'task' });
    expect(item).toMatchObject({ status: 'editing', source: null, mode: 'task' });
    expect(item.id).toMatch(/^a[0-9a-f]{12}$/);
    manager.save({ id: item.id, objective: 'Sort my downloads by type', mode: 'tool' });
    manager.save({ objective: 'Second', mode: 'task' });
    expect(manager.info().items.map((i) => i.objective)).toEqual(['Second', 'Sort my downloads by type']);
    const saved = JSON.parse(fs.readFileSync(file()!, 'utf8')) as { items: AssistantItem[] };
    expect(saved.items[1]).toMatchObject({ id: item.id, mode: 'tool' });
    if (process.platform !== 'win32') expect(fs.statSync(file()!).mode & 0o077).toBe(0);
  });

  it('keeps the last hundred objectives', () => {
    const { manager } = setup();
    for (let i = 0; i < MAX_HISTORY + 5; i += 1) manager.save({ objective: `objective ${i}`, mode: 'task' });
    const items = manager.info().items;
    expect(items).toHaveLength(MAX_HISTORY);
    expect(items[0]!.objective).toBe(`objective ${MAX_HISTORY + 4}`);
  });

  it('turns the planner\u2019s events into the item: the model, each attempt, then the source', async () => {
    const { manager, bodies, emitted } = setup({
      frames: [
        { event: 'started', data: { model: 'qwen3:8b' } },
        { event: 'attempt', data: { round: 0, mode: 'source', errors: [{ message: 'x' }], warnings: [], seconds: 2.5, source: 'workflow broken {' } },
        { event: 'attempt', data: { round: 1, mode: 'repair', errors: [], warnings: [{ message: 'w' }], seconds: 1.25 } },
        { event: 'result', data: { ok: true, source: SOURCE, model: 'qwen3:8b' } },
      ],
    });
    const item = manager.save({ objective: '  Sort my downloads  ', mode: 'task' });
    expect(manager.draft(item.id).status).toBe('drafting');
    await until(() => manager.info().items[0]!.status !== 'drafting');
    const done = manager.info().items[0]!;
    expect(done).toMatchObject({ status: 'ready', source: SOURCE, model: 'qwen3:8b', error: null });
    expect(done.attempts).toEqual([
      { round: 0, mode: 'source', errors: 1, warnings: 0, seconds: 2.5 },
      { round: 1, mode: 'repair', errors: 0, warnings: 1, seconds: 1.25 },
    ]);
    expect(bodies[0]).toEqual({ objective: 'Sort my downloads', policy_hint: true, repairs: 2 });
    expect(emitted.length).toBeGreaterThan(3);
  });

  it('asks for one reusable workflow in "Build a tool" mode', async () => {
    const { manager, bodies } = setup({ frames: [{ event: 'result', data: { ok: true, source: SOURCE } }] });
    const item = manager.save({ objective: 'Summarize a folder of notes', mode: 'tool' });
    manager.draft(item.id);
    await until(() => manager.info().items[0]!.status === 'ready');
    expect(bodies[0]).toMatchObject({ context: TOOL_CONTEXT });
  });

  it('says why a draft failed: no checking workflow, an error event, no model, or a stream that ends early', async () => {
    const cases: [Parameters<typeof setup>[0], RegExp][] = [
      [{ frames: [{ event: 'result', data: { ok: false, source: 'workflow x {', errors: [{ message: 'E101 unknown tool' }] } }] }, /E101 unknown tool/],
      [{ frames: [{ event: 'error', data: { message: 'the model server stopped' } }] }, /model server stopped/],
      [{ streamError: new EngineRequestError('no_models', 'no models', 409) }, /Settings → Models/],
      [{ frames: [{ event: 'started', data: { model: 'm' } }] }, /stopped before the draft finished/],
      [{ frames: [{ event: 'result', data: { nonsense: true } }] }, /does not understand/],
    ];
    for (const [options, message] of cases) {
      const { manager } = setup(options);
      const item = manager.save({ objective: 'Do it', mode: 'task' });
      manager.draft(item.id);
      await until(() => manager.info().items[0]!.status === 'failed');
      expect(manager.info().items[0]!.error).toMatch(message);
    }
  });

  it('refuses an empty objective, a second draft at once, and changes while drafting; stops on request', async () => {
    const { manager } = setup({ frames: [{ event: 'started', data: { model: 'm' } }], open: true });
    const empty = manager.save({ objective: '   ', mode: 'task' });
    expect(() => manager.draft(empty.id)).toThrow(/Describe/);
    const item = manager.save({ objective: 'Do it', mode: 'task' });
    manager.draft(item.id);
    expect(() => manager.draft(item.id)).toThrow(/already drafting/);
    expect(() => manager.save({ id: item.id, objective: 'Other', mode: 'task' })).toThrow(/Wait for the draft/);
    expect(() => manager.setSource(item.id, SOURCE)).toThrow(/Wait for the draft/);
    expect(manager.stop(item.id)).toMatchObject({ status: 'editing', error: 'Stopped.' });
    expect(() => manager.draft('a000000000000')).toThrow(/no longer in the history/);
  });

  it('keeps each profile\u2019s history apart, and a draft cut off by closing the app as unfinished', () => {
    const { manager, dir, setFile } = setup();
    manager.save({ objective: 'Default profile', mode: 'task' });
    const other = path.join(dir, 'profiles', 'work', 'assistant', 'history.json');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, JSON.stringify({ items: [{ id: 'a111111111111', objective: 'Work', mode: 'task', created: 'x', updated: 'x', status: 'drafting', source: null, model: null, error: null, attempts: [], runs: [], tool: null }, { broken: true }] }));
    setFile(other);
    expect(manager.info().items).toEqual([expect.objectContaining({ objective: 'Work', status: 'editing' })]);
    setFile(path.join(dir, 'assistant', 'history.json'));
    expect(manager.info().items.map((i) => i.objective)).toEqual(['Default profile']);
    setFile(null);
    expect(manager.info().items).toEqual([]);
    expect(() => manager.save({ objective: 'x', mode: 'task' })).toThrow(/Sign in/);
  });

  it('records runs, an edited source, and removes one objective or all of them', () => {
    const { manager } = setup();
    const a = manager.save({ objective: 'A', mode: 'task' });
    const b = manager.save({ objective: 'B', mode: 'task' });
    expect(manager.setSource(a.id, SOURCE)).toMatchObject({ status: 'ready', source: SOURCE });
    expect(manager.addRun(a.id, 'run_1', 'dry_run').runs).toEqual([{ runId: 'run_1', mode: 'dry_run', at: '2026-12-25T10:00:00.000Z' }]);
    expect(manager.remove(b.id).items.map((i) => i.id)).toEqual([a.id]);
    expect(manager.clear().items).toEqual([]);
  });

  it('saves a tool with its title and summary, and remembers which objective it came from', async () => {
    const { manager, requests, answer } = setup();
    const item = manager.save({ objective: 'Tool', mode: 'tool' });
    answer({ name: 'sort_files', version: '1.0.0', previous: null, change: 'new' });
    expect(await manager.planTool({ name: 'sort_files', source: SOURCE, title: 'Sort files' })).toEqual({ name: 'sort_files', version: '1.0.0', previous: null, change: 'new' });
    expect(requests[0]).toEqual({ method: 'POST', path: '/v1/tools/plan', body: { name: 'sort_files', source: SOURCE, ui: { display_name: 'Sort files' } } });
    answer({ name: 'sort_files', version: '1.0.0', warnings: [{ code: 'W1', severity: 'warning', message: 'unused input', line: 2, col: 1, end_line: 2, end_col: 5 }] });
    const saved = await manager.saveTool({ name: 'sort_files', source: SOURCE, summary: 'Sorts files by type' }, item.id);
    expect(saved.name).toBe('sort_files');
    expect(saved.warnings[0]).toMatchObject({ code: 'W1', message: 'unused input' });
    expect(requests[1]).toEqual({ method: 'POST', path: '/v1/tools', body: { name: 'sort_files', source: SOURCE, ui: { summary: 'Sorts files by type' } } });
    expect(manager.info().items[0]!.tool).toBe('sort_files');

    answer({ name: 'sort_files', versions: [{ version: '1.1.0', updated: '2026-12-25T10:00:00Z', current: true }, { version: '1.0.0' }] });
    expect((await manager.toolVersions('sort_files')).versions).toEqual([
      { version: '1.1.0', updated: '2026-12-25T10:00:00Z', current: true },
      { version: '1.0.0', updated: null, current: false },
    ]);
    answer({ name: 'sort_files', version: '1.2.0' });
    expect(await manager.restoreTool('sort_files', '1.0.0')).toEqual({ name: 'sort_files', version: '1.2.0' });
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/tools/sort_files/restore', body: { version: '1.0.0' } });
  });
});
