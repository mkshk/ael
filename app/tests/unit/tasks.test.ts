// The Tasks screen in the main process (main/tasks.ts, decision 0022): threads kept per profile in a private
// file, the planner's events on the plan entry, Start only after a click, attachments only as picked or
// dropped, messages, follow-ups, answers, the credential card, and the Assistant's history moved in once.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineRequestError } from '../../src/main/engine/client';
import { PresenceGate, type PresenceGrant } from '../../src/main/presence';
import { TOOL_CONTEXT, TasksManager, contextOf, draftContext } from '../../src/main/tasks';
import { ToolsClient } from '../../src/main/tools';
import { AttachmentsSchema, MAX_THREADS, NO_ATTACHMENTS, type PlanEntry, type RequestEntry, type TasksInfo, type Thread } from '../../src/shared/tasks';
import { tempDir } from './setup/helpers';

const SOURCE = 'workflow sort_files {\n  description: "Sorts files"\n}\n';
const HASH = 'a'.repeat(64);

function sse(frames: { event: string; data: unknown }[]): string {
  return frames.map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`).join('');
}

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

const READY = [
  { event: 'started', data: { model: 'qwen3.5:9b' } },
  { event: 'result', data: { ok: true, source: SOURCE, model: 'qwen3.5:9b' } },
];

type Call = { method: string; path: string; body?: unknown; presence: boolean };

function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

type Frames = { event: string; data: unknown }[];

function setup(options: { frames?: Frames | ((body: unknown) => Frames); open?: boolean; streamError?: Error } = {}) {
  const dir = tempDir('ael-tasks-');
  let file: string | null = path.join(dir, 'tasks', 'threads.json');
  let legacy: string | null = path.join(dir, 'assistant', 'history.json');
  const bodies: { body: unknown; presence: boolean }[] = [];
  const calls: Call[] = [];
  const emitted: TasksInfo[] = [];
  const cards: { name: string; urls: string[]; secret: string }[] = [];
  const answers = new Map<string, unknown>();
  const picked = { files: [] as string[], folder: null as string | null };
  const opened: string[] = [];
  const manager = new TasksManager({
    client: {
      stream: async (_path, _headers, signal, body, presence) => {
        bodies.push({ body, presence: presence !== undefined });
        if (options.streamError) throw options.streamError;
        const frames = typeof options.frames === 'function' ? options.frames(body) : options.frames;
        return streamOf(sse(frames ?? READY), options.open, signal);
      },
      request: async (method, p, o) => {
        calls.push({ method, path: p, body: o?.body, presence: o?.presence !== undefined });
        const key = `${method} ${p}`;
        if (answers.has(key)) {
          const value = answers.get(key);
          if (value instanceof Error) throw value;
          return value;
        }
        if (method === 'POST' && p === '/v1/runs') return { run_id: 'run_1', mode: (o?.body as { mode: string }).mode, workflow: 'sort_files' };
        if (method === 'POST' && p.endsWith('/messages')) return { run_id: 'run_1', seq: 1, status: 'queued' };
        if (method === 'POST' && p.includes('/questions/')) return { run_id: 'run_1', node: 'q', status: 'answered', resumed: true };
        return {};
      },
    },
    log: { info: () => {}, warn: () => {} },
    emit: (info) => emitted.push(info),
    file: () => file,
    legacyFile: () => legacy,
    saveCardKey: async (card) => {
      cards.push(card);
    },
    pickFiles: async () => picked.files,
    pickFolder: async () => picked.folder,
    openExternal: async (url) => void opened.push(url),
    now: () => new Date('2026-12-27T10:00:00Z'),
  });
  return { manager, dir, bodies, calls, emitted, cards, answers, picked, opened, setFile: (f: string | null) => (file = f), setLegacy: (f: string | null) => (legacy = f), file: () => file };
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

const plan = (thread: Thread): PlanEntry => thread.entries.find((e): e is PlanEntry => e.kind === 'plan')!;
const latest = (m: TasksManager, id: string): Thread => m.info().threads.find((t) => t.id === id)!;
async function ready(m: TasksManager, text = 'Sort my downloads'): Promise<Thread> {
  const thread = m.create({ text, mode: 'task', attachments: NO_ATTACHMENTS });
  await until(() => plan(latest(m, thread.id)).status !== 'drafting');
  return latest(m, thread.id);
}

describe('TasksManager: requests and plans', () => {
  it('starts a thread with the request and its plan, drafted as blocks, in a private file', async () => {
    const { manager, bodies, file, emitted } = setup();
    const thread = manager.create({ text: '  Sort my downloads by type\nand tell me  ', mode: 'task', attachments: NO_ATTACHMENTS });
    expect(thread.id).toMatch(/^t[0-9a-f]{12}$/);
    expect(thread.title).toBe('Sort my downloads by type');
    expect(thread.entries.map((e) => e.kind)).toEqual(['request', 'plan']);
    expect(plan(thread)).toMatchObject({ status: 'drafting', blocks: true, cloud: null });
    await until(() => plan(latest(manager, thread.id)).status === 'ready');
    expect(plan(latest(manager, thread.id))).toMatchObject({ status: 'ready', source: SOURCE, model: 'qwen3.5:9b', error: null });
    expect(bodies[0]).toEqual({ body: { objective: 'Sort my downloads by type\nand tell me', policy_hint: true, repairs: 2, blocks: true }, presence: false });
    const saved = JSON.parse(fs.readFileSync(file()!, 'utf8')) as { version: number; threads: Thread[] };
    expect(saved.version).toBe(1);
    expect(saved.threads[0]!.id).toBe(thread.id);
    if (process.platform !== 'win32') expect(fs.statSync(file()!).mode & 0o077).toBe(0);
    expect(emitted.length).toBeGreaterThan(1);
  });

  it('plans "Build a tool" as one workflow, and tells the planner about attachments and the task before', () => {
    const request: RequestEntry = {
      kind: 'request',
      id: 'e000000000001',
      at: 'x',
      text: 'Summarize',
      mode: 'tool',
      attachments: { files: ['/n/a.txt'], folders: [{ path: '/n/out', write: true }, { path: '/n/site', write: false, code: true }] },
      context: 'Earlier: 3 files.',
    };
    const context = draftContext(request)!;
    expect(context.startsWith(TOOL_CONTEXT)).toBe(true);
    expect(context).toContain('may read each of them: /n/a.txt.');
    expect(context).toContain('/n/out (read and write)');
    expect(context).toContain("/n/site (for code: the coding agent's tools");
    expect(context.endsWith('Earlier: 3 files.')).toBe(true);
    expect(draftContext({ ...request, mode: 'task', attachments: NO_ATTACHMENTS, context: null })).toBeUndefined();
    expect(contextOf({ total: 3 }, 'Send it.')).toBe('Send it.\n\nThe task before this one produced:\n{\n "total": 3\n}');
    expect(contextOf('x'.repeat(9000), 'a').length).toBe(8000);
  });

  it('says why a plan failed: none that checks, an error, no model, no cloud key, or a stream cut short', async () => {
    const cases: [Parameters<typeof setup>[0], RegExp][] = [
      [{ frames: [{ event: 'result', data: { ok: false, source: 'workflow x {', errors: [{ message: 'E101 unknown tool' }] } }] }, /E101 unknown tool/],
      [{ frames: [{ event: 'error', data: { message: 'the model server stopped' } }] }, /model server stopped/],
      [{ streamError: new EngineRequestError('no_models', 'no models', 409) }, /Settings → Models/],
      [{ streamError: new EngineRequestError('no_cloud_key', 'no key', 409) }, /Anthropic API key/],
      [{ frames: [{ event: 'started', data: { model: 'm' } }] }, /stopped before the plan was ready/],
      [{ frames: [{ event: 'result', data: { nonsense: true } }] }, /does not understand/],
    ];
    for (const [options, text] of cases) {
      const { manager } = setup(options);
      const thread = manager.create({ text: 'Do it', mode: 'task', attachments: NO_ATTACHMENTS });
      await until(() => plan(latest(manager, thread.id)).status === 'failed');
      expect(plan(latest(manager, thread.id)).error).toMatch(text);
    }
  });

  it('refuses an empty request and a second draft at once; stops, edits and drafts again; cloud drafts need a click', async () => {
    const { manager, bodies } = setup({ frames: [{ event: 'started', data: { model: 'm' } }], open: true });
    expect(() => manager.create({ text: '   ', mode: 'task', attachments: NO_ATTACHMENTS })).toThrow(/Describe/);
    const thread = manager.create({ text: 'Do it', mode: 'task', attachments: NO_ATTACHMENTS });
    const ref = { thread: thread.id, plan: plan(thread).id };
    expect(() => manager.redraft(ref, null)).toThrow(/already on it/);
    expect(() => manager.edit({ thread: thread.id, request: thread.entries[0]!.id, text: 'Other' })).toThrow(/Wait for the plan/);
    expect(plan(manager.stopDraft(ref))).toMatchObject({ status: 'failed', error: 'Stopped.' });
    expect(manager.edit({ thread: thread.id, request: thread.entries[0]!.id, text: 'Do it better' }).title).toBe('Do it better');
    manager.setCloud({ ...ref, cloud: 'claude-opus-5-5' });
    expect(() => manager.redraft(ref, null)).toThrow(/click or a key press/);
    manager.redraft(ref, click());
    expect(bodies.at(-1)).toEqual({ body: { objective: 'Do it better', policy_hint: true, repairs: 2, blocks: true, cloud: { model: 'claude-opus-5-5' } }, presence: true });
    manager.stopDraft(ref);
    expect(() => manager.redraft({ thread: 't000000000000', plan: ref.plan }, null)).toThrow(/no longer in the list/);
  });

  it('shows the planner’s question, drafts again with the answer, and keeps it with the plan (decision 0031)', async () => {
    const question = {
      text: 'notes.md is there already. Should the task read it, or write its result to it, replacing what it holds?',
      path: '/d/notes.md',
      options: [
        { label: 'Read notes.md', clarify: '/d/notes.md is a file to read, not the file to write the result to.' },
        { label: 'Write to notes.md', clarify: '/d/notes.md is the file to write the result to, replacing what it holds, not a file to read.' },
      ],
    };
    // the engine asks until the answer is in the context
    const asking = (body: unknown): Frames => {
      const b = body as { objective: string; context?: string };
      return b.objective.includes('notes.md') && !b.context ? [READY[0]!, { event: 'result', data: { ok: true, source: SOURCE, model: 'm', question } }] : READY;
    };
    const { manager, bodies } = setup({ frames: asking });
    const thread = await ready(manager, 'List each problem reported in /d/notes.md.');
    const ref = { thread: thread.id, plan: plan(thread).id };
    expect(plan(thread).question).toEqual({ ...question, chosen: null });
    expect(() => manager.clarify({ ...ref, option: 3 }, null)).toThrow(/no such question/);
    manager.clarify({ ...ref, option: 1 }, null);
    expect(bodies.at(-1)!.body).toMatchObject({ objective: 'List each problem reported in /d/notes.md.', context: question.options[1]!.clarify });
    await until(() => plan(latest(manager, thread.id)).status === 'ready');
    // drafted again with the answer: the planner asks nothing more, and the answer stays with the plan
    expect(plan(latest(manager, thread.id)).question).toMatchObject({ chosen: 1 });
    manager.setCloud({ ...ref, cloud: 'claude-opus-5-5' });
    expect(() => manager.clarify({ ...ref, option: 0 }, null)).toThrow(/click or a key press/);
    const plain = await ready(manager, 'Sort my downloads');
    expect(() => manager.clarify({ thread: plain.id, plan: plan(plain).id, option: 0 }, null)).toThrow(/no such question/);
  });

  it('keeps each profile’s threads apart, the last hundred, and marks work cut off by closing the app', () => {
    const { manager, dir, setFile } = setup({ open: true, frames: [] });
    manager.create({ text: 'Default profile', mode: 'task', attachments: NO_ATTACHMENTS });
    const other = path.join(dir, 'profiles', 'work', 'tasks', 'threads.json');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    const cut: Thread = { id: 't111111111111', title: 'Work', created: 'x', updated: 'x', entries: [
      { kind: 'request', id: 'e000000000001', at: 'x', text: 'Work', mode: 'task', attachments: NO_ATTACHMENTS, context: null },
      { kind: 'plan', id: 'e000000000002', at: 'x', request: 'e000000000001', status: 'drafting', source: null, model: null, error: null, attempts: [], blocks: true, cloud: null, tool: null },
      { kind: 'followup', id: 'e000000000003', at: 'x', runId: 'run_1', question: 'why?', status: 'asking', route: null, answer: null, model: null, error: null },
    ] };
    fs.writeFileSync(other, JSON.stringify({ version: 1, threads: [cut, { broken: true }] }));
    setFile(other);
    const [work] = manager.info().threads;
    expect(work!.entries.map((e) => ('status' in e ? e.status : e.kind))).toEqual(['request', 'failed', 'failed']);
    setFile(path.join(dir, 'tasks', 'threads.json'));
    expect(manager.info().threads.map((t) => t.title)).toEqual(['Default profile']);
    for (let i = 0; i < MAX_THREADS + 3; i += 1) manager.create({ text: `task ${i}`, mode: 'task', attachments: NO_ATTACHMENTS });
    expect(manager.info().threads).toHaveLength(MAX_THREADS);
    expect(manager.info().threads[0]!.title).toBe(`task ${MAX_THREADS + 2}`);
    setFile(null);
    expect(manager.info().threads).toEqual([]);
    expect(() => manager.create({ text: 'x', mode: 'task', attachments: NO_ATTACHMENTS })).toThrow(/Sign in/);
  });

  it('moves the Assistant’s history into threads once, and keeps its file', () => {
    const { manager, dir, file } = setup();
    const legacy = path.join(dir, 'assistant', 'history.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    const items = [
      { id: 'a222222222222', objective: 'Sort files', mode: 'tool', created: 'c', updated: 'u', status: 'ready', source: SOURCE, model: 'm', error: null, attempts: [], runs: [{ runId: 'run_2', mode: 'run', at: 'r2' }, { runId: 'run_1', mode: 'dry_run', at: 'r1' }], tool: 'sort_files' },
      { id: 'a333333333333', objective: 'Not drafted', mode: 'task', created: 'c', updated: 'u', status: 'editing', source: null, model: null, error: null, attempts: [], runs: [], tool: null },
      { nonsense: true },
    ];
    fs.writeFileSync(legacy, JSON.stringify({ items }));
    const threads = manager.info().threads;
    expect(threads.map((t) => t.id)).toEqual(['t222222222222', 't333333333333']);
    expect(threads[0]!.entries.map((e) => e.kind)).toEqual(['request', 'plan', 'run', 'run']);
    expect(plan(threads[0]!)).toMatchObject({ status: 'ready', source: SOURCE, tool: 'sort_files', blocks: false });
    expect(threads[0]!.entries.slice(2).map((e) => (e.kind === 'run' ? e.runId : ''))).toEqual(['run_1', 'run_2']);
    expect(plan(threads[1]!)).toMatchObject({ status: 'failed', error: 'Not drafted yet.' });
    expect(fs.existsSync(file()!)).toBe(true);
    expect(fs.existsSync(legacy)).toBe(true);
  });
});

describe('TasksManager: attachments', () => {
  it('accepts only files and folders the person picked or dropped, and grants them to the real run only', async () => {
    const { manager, dir, picked, calls } = setup();
    const notes = path.join(dir, 'notes.txt');
    fs.writeFileSync(notes, 'n');
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const attachments = { files: [notes], folders: [{ path: out, write: true }] };
    expect(() => manager.create({ text: 'Read it', mode: 'task', attachments })).toThrow(/with the buttons/);
    picked.files = [notes];
    expect(await manager.pickFiles({ multiple: true })).toEqual([notes]);
    expect(manager.offer([out, path.join(dir, 'gone'), 'relative/path', ''])).toEqual({ files: [], folders: [out] });
    const thread = manager.create({ text: 'Read it', mode: 'task', attachments });
    await until(() => plan(latest(manager, thread.id)).status === 'ready');
    const ref = { thread: thread.id, plan: plan(thread).id };
    await manager.start({ ...ref, workflow: 'sort_files', inputs: {}, mode: 'dry_run' }, null);
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/runs', body: { source: SOURCE, workflow: 'sort_files', inputs: {}, mode: 'dry_run' }, presence: false });
    await manager.start({ ...ref, workflow: 'sort_files', inputs: {}, mode: 'run' }, click());
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/runs', body: { source: SOURCE, workflow: 'sort_files', inputs: {}, mode: 'run', grants: attachments }, presence: true });
  });

  it('tells the block planner which folders were given for code, and grants them for code', async () => {
    const { manager, dir, bodies, calls } = setup();
    const site = path.join(dir, 'site');
    fs.mkdirSync(site);
    manager.offer([site]);
    const attachments = { files: [], folders: [{ path: site, write: false, code: true }] };
    const thread = manager.create({ text: 'Make a website for my bakery', mode: 'task', attachments });
    await until(() => plan(latest(manager, thread.id)).status === 'ready');
    expect(bodies[0]!.body).toMatchObject({ blocks: true, code_folders: [site] });
    expect((bodies[0]!.body as { context: string }).context).toContain(`${site} (for code:`);
    await manager.start({ thread: thread.id, plan: plan(thread).id, workflow: 'sort_files', inputs: {}, mode: 'run' }, click());
    expect(calls.at(-1)).toMatchObject({ path: '/v1/runs', body: { grants: attachments } });
  });

  it('attaches AEL documents from the app: the planner is told their ids, and the real run gets them by id', async () => {
    const { manager, bodies, calls } = setup();
    const report = { id: 'd0123456789', title: 'Weekly "report"' };
    const attachments = { files: [], folders: [], documents: [report, { id: 'd0123456789', title: 'Again' }, { id: 'dabcdefghij', title: 'Notes' }] };
    const thread = manager.create({ text: 'Write the report into my document', mode: 'task', attachments });
    expect(thread.entries[0]).toMatchObject({ kind: 'request', attachments: { documents: [report, { id: 'dabcdefghij', title: 'Notes' }] } });
    await until(() => plan(latest(manager, thread.id)).status === 'ready');
    expect((bodies[0]!.body as { context: string }).context).toContain('"Weekly \\"report\\"" (document d0123456789), "Notes" (document dabcdefghij)');
    const ref = { thread: thread.id, plan: plan(thread).id };
    await manager.start({ ...ref, workflow: 'sort_files', inputs: {}, mode: 'dry_run' }, null);
    expect(calls.at(-1)!.body).not.toHaveProperty('grants');
    await manager.start({ ...ref, workflow: 'sort_files', inputs: {}, mode: 'run' }, click());
    expect(calls.at(-1)).toMatchObject({ body: { grants: { files: [], folders: [], documents: ['d0123456789', 'dabcdefghij'] } }, presence: true });
    expect(AttachmentsSchema.safeParse({ files: [], folders: [], documents: [{ id: '../x', title: 'x' }] }).success).toBe(false);
    expect(AttachmentsSchema.safeParse({ files: [], folders: [] }).success).toBe(true); // requests from before M16
  });
});

describe('TasksManager: runs', () => {
  it('starts a real run only after a click, with the cloud choice, and records it in the thread', async () => {
    const { manager, calls } = setup();
    const thread = await ready(manager);
    const ref = { thread: thread.id, plan: plan(thread).id };
    await expect(manager.start({ ...ref, workflow: 'sort_files', inputs: { n: 1 }, mode: 'run' }, null)).rejects.toMatchObject({ code: 'presence_required' });
    manager.setCloud({ ...ref, cloud: 'claude-sonnet-5-5' });
    const next = await manager.start({ ...ref, workflow: 'sort_files', inputs: { n: 1 }, mode: 'run' }, click());
    expect(calls.at(-1)).toMatchObject({ body: { cloud: { model: 'claude-sonnet-5-5' } }, presence: true });
    expect(next.entries.at(-1)).toMatchObject({ kind: 'run', runId: 'run_1', mode: 'run', workflow: 'sort_files', cloud: 'claude-sonnet-5-5', plan: ref.plan });
    await manager.start({ ...ref, workflow: 'sort_files', inputs: {}, mode: 'dry_run' }, null);
    expect(calls.at(-1)!.body).not.toHaveProperty('cloud'); // a dry run touches nothing, and sends nothing away
  });

  it('sends messages and stops, pauses and continues the run', async () => {
    const { manager, calls } = setup();
    const thread = await ready(manager);
    await manager.start({ thread: thread.id, plan: plan(thread).id, workflow: 'sort_files', inputs: {}, mode: 'run' }, click());
    await expect(manager.message({ thread: thread.id, runId: 'run_1', text: 'Use the EU site' }, null)).rejects.toMatchObject({ code: 'presence_required' });
    await expect(manager.message({ thread: thread.id, runId: 'run_9', text: 'x' }, click())).rejects.toMatchObject({ code: 'not_found' });
    const next = await manager.message({ thread: thread.id, runId: 'run_1', text: 'Use the EU site' }, click());
    expect(next.entries.at(-1)).toMatchObject({ kind: 'message', runId: 'run_1', text: 'Use the EU site', seq: 1 });
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/runs/run_1/messages', body: { text: 'Use the EU site' }, presence: true });
    await manager.pause('run_1');
    await manager.continue('run_1', true);
    await manager.stop('run_1');
    expect(calls.slice(-3).map((c) => [c.path, c.body])).toEqual([
      ['/v1/runs/run_1/pause', undefined],
      ['/v1/runs/run_1/resume', { force: true }],
      ['/v1/runs/run_1/cancel', undefined],
    ]);
  });

  it('lists the processes a run started, shows their output, stops one, and opens only local pages', async () => {
    const { manager, calls, answers, opened } = setup();
    const raw = (status: string, extra: Record<string, unknown> = {}) => ({
      id: 'p0123abcd',
      command: 'npm run dev',
      cwd: 'site',
      run_id: 'run_1',
      where: 'host',
      pid: 4242,
      status,
      exit_code: status === 'running' ? null : -15,
      urls: ['http://localhost:5173/', 'https://evil.example/', 'http://127.0.0.1:8000'],
      ports: [5173, 8000],
      started: '2026-12-27T10:00:00Z',
      lines: 3,
      ...extra,
    });
    answers.set('GET /v1/processes?all=1&run_id=run_1', { processes: [raw('exited', { id: 'p00000001' }), raw('running')] });
    const list = await manager.processes('run_1');
    expect(list.map((p) => [p.id, p.status])).toEqual([
      ['p0123abcd', 'running'],
      ['p00000001', 'exited'],
    ]);
    expect(list[0]).toEqual({
      id: 'p0123abcd',
      command: 'npm run dev',
      cwd: 'site',
      runId: 'run_1',
      where: 'host',
      status: 'running',
      exitCode: null,
      urls: ['http://localhost:5173/', 'http://127.0.0.1:8000/'],
      started: '2026-12-27T10:00:00Z',
      stoppedBy: null,
      lines: 3,
    });
    answers.set('GET /v1/processes/p0123abcd/logs?lines=400', raw('running', { output: '  VITE ready\n  ➜  Local: http://localhost:5173/' }));
    expect((await manager.processOutput('p0123abcd')).output).toContain('VITE ready');
    answers.set('POST /v1/processes/p0123abcd/stop', raw('exited', { stopped_by: 'person', output: '' }));
    expect(await manager.stopProcess('p0123abcd')).toMatchObject({ status: 'exited', stoppedBy: 'person', exitCode: -15 });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/v1/processes/p0123abcd/stop', presence: false });
    await manager.openLocal('http://localhost:5173/');
    await manager.openLocal('127.0.0.1:8000/docs');
    for (const url of ['https://example.com/', 'file:///etc/passwd', 'http://192.168.1.2:80/', 'javascript:alert(1)']) {
      await expect(manager.openLocal(url)).rejects.toMatchObject({ code: 'not_local' });
    }
    expect(opened).toEqual(['http://localhost:5173/', 'http://127.0.0.1:8000/docs']);
  });

  it('answers a follow-up from the record, and drafts a request to do more as a new plan that waits for Start', async () => {
    const { manager, answers, calls, bodies } = setup();
    const thread = await ready(manager);
    await manager.start({ thread: thread.id, plan: plan(thread).id, workflow: 'sort_files', inputs: {}, mode: 'run' }, click());
    expect(() => manager.ask({ thread: thread.id, runId: 'run_1', question: 'why?' }, null)).toThrow(/click/);
    answers.set('POST /v1/runs/run_1/ask', { run_id: 'run_1', route: 'answer', answer: 'It sorted 3 files.', model: 'qwen3.5:9b', role: 'default' });
    manager.ask({ thread: thread.id, runId: 'run_1', question: 'what did it do?' }, click());
    await until(() => latest(manager, thread.id).entries.at(-1)?.kind === 'followup' && (latest(manager, thread.id).entries.at(-1) as { status: string }).status !== 'asking');
    expect(latest(manager, thread.id).entries.at(-1)).toMatchObject({ kind: 'followup', status: 'answered', route: 'answer', answer: 'It sorted 3 files.', model: 'qwen3.5:9b' });
    expect(calls.at(-1)).toMatchObject({ path: '/v1/runs/run_1/ask', body: { question: 'what did it do?' }, presence: true });

    answers.set('POST /v1/runs/run_1/ask', { run_id: 'run_1', route: 'new_task', answer: 'Send the sorted list to Ada.' });
    answers.set('GET /v1/runs/run_1', { run: { status: 'succeeded', outputs: { files: 3 } }, questions: [] });
    manager.ask({ thread: thread.id, runId: 'run_1', question: 'now send it to Ada' }, click());
    await until(() => latest(manager, thread.id).entries.filter((e) => e.kind === 'plan').length === 2 && plan({ ...latest(manager, thread.id), entries: latest(manager, thread.id).entries.filter((e) => e.kind === 'plan').slice(1) }).status === 'ready');
    const kinds = latest(manager, thread.id).entries.map((e) => e.kind);
    expect(kinds).toEqual(['request', 'plan', 'run', 'followup', 'followup', 'request', 'plan']);
    const request = latest(manager, thread.id).entries[5] as RequestEntry;
    expect(request).toMatchObject({ text: 'Send the sorted list to Ada.', mode: 'task', attachments: NO_ATTACHMENTS });
    expect(request.context).toContain('"files": 3');
    expect(bodies.at(-1)!.body).toMatchObject({ objective: 'Send the sorted list to Ada.', blocks: true });
    expect(calls.filter((c) => c.path === '/v1/runs' && c.method === 'POST')).toHaveLength(1); // nothing new ran

    answers.set('POST /v1/runs/run_1/ask', new EngineRequestError('no_cloud_key', 'no key', 409));
    manager.ask({ thread: thread.id, runId: 'run_1', question: 'and?' }, click());
    await until(() => latest(manager, thread.id).entries.at(-1)?.kind === 'followup' && (latest(manager, thread.id).entries.at(-1) as { status: string }).status === 'failed');
    expect((latest(manager, thread.id).entries.at(-1) as { error: string }).error).toMatch(/cloud model/);
  });
});

describe('TasksManager: questions', () => {
  const pending = (capability: string, request: Record<string, unknown> = {}) => ({ run: { status: 'waiting' }, questions: [{ path: 'q', capability: `${capability}@1.0.0`, request, status: 'pending', args_hash: HASH }] });

  it('answers with a click, declines, and takes files and folders only as picked or dropped', async () => {
    const { manager, answers, calls, dir, picked } = setup();
    answers.set('GET /v1/runs/run_1', pending('human.choose'));
    await expect(manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: 'md' }, null)).rejects.toMatchObject({ code: 'presence_required' });
    expect(await manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: 'md' }, click())).toEqual({ status: 'answered', resumed: true });
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/runs/run_1/questions/q', body: { answer: 'md', args_hash: HASH, resume: true }, presence: true });
    await manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, decline: { note: 'not now' } }, click());
    expect(calls.at(-1)!.body).toEqual({ decline: true, note: 'not now', args_hash: HASH });

    const file = path.join(dir, 'report.pdf');
    fs.writeFileSync(file, 'x');
    answers.set('GET /v1/runs/run_1', pending('human.request_files'));
    await expect(manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: [file] }, click())).rejects.toMatchObject({ code: 'not_offered' });
    picked.files = [file];
    await manager.pickFiles({ multiple: false, extensions: ['pdf'] });
    await manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: [file] }, click());
    answers.set('GET /v1/runs/run_1', pending('human.request_folder'));
    await expect(manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: { path: dir, write: true } }, click())).rejects.toMatchObject({ code: 'not_offered' });
    picked.folder = dir;
    await manager.pickFolder();
    await manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: { path: dir, write: true } }, click());
    answers.set('GET /v1/runs/run_1', { run: { status: 'waiting' }, questions: [] });
    await expect(manager.answer({ runId: 'run_1', node: 'q', argsHash: HASH, answer: 'x' }, click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('saves a credential card’s key where the card says, then answers with its name only', async () => {
    const { manager, answers, calls, cards } = setup();
    const secret = 'ghp_' + 'x'.repeat(36);
    answers.set('GET /v1/runs/run_1', pending('human.request_credential', { service: 'GitHub', key: 'github', urls: ['https://api.github.com/user/repos'] }));
    await expect(manager.credential({ runId: 'run_1', node: 'q', argsHash: HASH, secret }, null)).rejects.toMatchObject({ code: 'presence_required' });
    await manager.credential({ runId: 'run_1', node: 'q', argsHash: HASH, secret }, click());
    expect(cards).toEqual([{ name: 'github', urls: ['https://api.github.com/user/repos'], secret }]);
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/runs/run_1/questions/q', body: { answer: { key: 'github' }, args_hash: HASH, resume: true }, presence: true });
    expect(JSON.stringify(calls)).not.toContain(secret);
    answers.set('GET /v1/runs/run_1', pending('human.ask', { question: 'Which?' }));
    await expect(manager.credential({ runId: 'run_1', node: 'q', argsHash: HASH, secret }, click())).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('ToolsClient', () => {
  it('saves a tool with its title and summary, and marks the plan it came from', async () => {
    const { manager } = setup();
    const thread = await ready(manager);
    const requests: { method: string; path: string; body?: unknown }[] = [];
    let answer: unknown = { name: 'sort_files', version: '1.0.0', previous: null, change: 'new' };
    const tools = new ToolsClient({
      client: { request: async (method, p, o) => (requests.push({ method, path: p, body: o?.body }), answer) },
      log: { info: () => {} },
      saved: (from, name) => manager.markTool(from, name),
    });
    expect(await tools.plan({ name: 'sort_files', source: SOURCE, title: 'Sort files' })).toEqual({ name: 'sort_files', version: '1.0.0', previous: null, change: 'new' });
    expect(requests[0]).toEqual({ method: 'POST', path: '/v1/tools/plan', body: { name: 'sort_files', source: SOURCE, ui: { display_name: 'Sort files' } } });
    answer = { name: 'sort_files', version: '1.0.0', warnings: [{ code: 'W1', severity: 'warning', message: 'unused input', line: 2, col: 1, end_line: 2, end_col: 5 }] };
    const saved = await tools.save({ name: 'sort_files', source: SOURCE, summary: 'Sorts files by type' }, { thread: thread.id, plan: plan(thread).id });
    expect(saved.warnings[0]).toMatchObject({ code: 'W1', message: 'unused input' });
    expect(plan(latest(manager, thread.id)).tool).toBe('sort_files');
    answer = { name: 'sort_files', versions: [{ version: '1.1.0', updated: '2026-12-25T10:00:00Z', current: true }, { version: '1.0.0' }] };
    expect((await tools.versions('sort_files')).versions).toEqual([
      { version: '1.1.0', updated: '2026-12-25T10:00:00Z', current: true },
      { version: '1.0.0', updated: null, current: false },
    ]);
    answer = { name: 'sort_files', version: '1.2.0' };
    expect(await tools.restore('sort_files', '1.0.0')).toEqual({ name: 'sort_files', version: '1.2.0' });
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/tools/sort_files/restore', body: { version: '1.0.0' } });
  });

  it('removes one thread or all of them', async () => {
    const { manager } = setup();
    const a = await ready(manager, 'A');
    const b = await ready(manager, 'B');
    expect(manager.remove(b.id).threads.map((t) => t.id)).toEqual([a.id]);
    expect(manager.clear().threads).toEqual([]);
  });
});
