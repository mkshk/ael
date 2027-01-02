// The Tasks screen in the main process (docs/decisions/0022): threads in which each request is a task.
//
// - A request goes to the planner (POST /v1/draft, a server-sent event stream): as blocks for a task, as
//   one reusable workflow for "Build a tool". The plan is kept on its entry and pushed to the renderer as
//   it comes. Nothing the planner writes is run here: the person presses Start on the plan card, and every
//   call of the run is checked by the engine against the policy, with approvals as usual.
// - Files and folders the person attaches are granted to that run only (POST /v1/runs `grants`). Only paths
//   the person picked in a native dialog or dropped on the window are accepted: the main process keeps
//   them, so the page cannot attach a path of its own choosing. Documents of AEL's (decision 0025) are attached
//   from the app's own list: the run may read and change them without asking, as the ones it creates.
// - Messages to a running task, follow-up questions after it, answers to its questions, the credential
//   card, and starting a real run need a click or a key press just before (the presence token).
// - Threads: the last 100, each up to 200 entries, in one owner-only JSON file in the app's data folder,
//   per profile. The Assistant's history (before M13) is moved into it once.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AssistantItemSchema } from '../shared/assistant';
import type { IpcResult } from '../shared/ipc';
import {
  EntrySchema,
  MAX_ENTRIES,
  MAX_THREADS,
  NO_ATTACHMENTS,
  ThreadSchema,
  planOf,
  titleOf,
  type Attachments,
  type Entry,
  type FollowupEntry,
  type PickFiles,
  type PlanClarify,
  type PlanCloud,
  type PlanEntry,
  type PlanRef,
  type RequestEntry,
  type RunEntry,
  type TaskAnswer,
  type TaskAsk,
  type TaskCreate,
  type TaskCredential,
  type TaskEdit,
  type TaskMessage,
  type TaskProcess,
  type TaskRequest,
  type TaskStart,
  type TasksInfo,
  type Thread,
} from '../shared/tasks';
import { EngineRequestError } from './engine/client';
import { SseParser } from './engine/sse';
import type { InvokeContext } from './ipc';
import type { PresenceGate, PresenceGrant } from './presence';
import { writePrivate } from './setup/fs-util';
import { previewAddress } from './workspace/urls';

/** What the planner is told in "Build a tool" mode, as the draft's context. */
export const TOOL_CONTEXT = [
  'Write exactly one workflow: a reusable tool that will be saved and called again with other values.',
  'Its inputs are the values that change from one use to the next (files, folders, names, topics, numbers), each with a type and a default where one makes sense.',
  'Hard-code nothing the person would change. Give the workflow a short snake_case name and a one-line description.',
].join(' ');

export class TasksError extends Error {
  constructor(
    readonly code: 'not_found' | 'busy' | 'bad_request' | 'presence_required' | 'full' | 'not_offered' | 'not_local',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  timeoutMs?: number;
  presence?: PresenceGrant;
}

export interface TasksDeps {
  client: {
    stream(path: string, headers: Record<string, string>, signal: AbortSignal, body?: unknown, presence?: PresenceGrant): Promise<ReadableStream<Uint8Array>>;
    request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown>;
  };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: TasksInfo): void;
  /** The open profile's threads file (in the app's data folder), or null while nobody is signed in. */
  file(): string | null;
  /** The open profile's Assistant history from before M13, moved into the threads file once. */
  legacyFile(): string | null;
  /** Settings → API keys, for a credential card (main/integrations/manager.ts). */
  saveCardKey(card: { name: string; urls: string[]; secret: string }, grant: PresenceGrant): Promise<void>;
  /** Native pickers: the paths the person chose, or none. */
  pickFiles(options: PickFiles): Promise<string[]>;
  pickFolder(): Promise<string | null>;
  /** The system browser, behind the link check (./external.ts): for a dev server's local address only. */
  openExternal(url: string): Promise<void>;
  now?: () => Date;
}

const RawProcess = z.looseObject({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  run_id: z.string(),
  where: z.string(),
  status: z.enum(['running', 'exited']),
  exit_code: z.number().int().nullable(),
  urls: z.array(z.string()),
  started: z.string(),
  stopped_by: z.string().nullish(),
  lines: z.number().int(),
  output: z.string().optional(),
});

function toProcess(raw: z.infer<typeof RawProcess>): TaskProcess {
  return {
    id: raw.id,
    command: raw.command,
    cwd: raw.cwd,
    runId: raw.run_id,
    where: raw.where,
    status: raw.status,
    exitCode: raw.exit_code,
    // only addresses of this computer: what the engine read in a process's output is not trusted
    urls: [...new Set(raw.urls.map((u) => previewAddress(u)).filter((u): u is string => u !== null))].slice(0, 10),
    started: raw.started,
    stoppedBy: raw.stopped_by ?? null,
    lines: raw.lines,
    ...(raw.output !== undefined ? { output: raw.output } : {}),
  };
}

const FileSchema = z.object({ threads: z.array(z.unknown()) }).loose();
const LegacySchema = z.object({ items: z.array(z.unknown()) }).loose();
const RawAttempt = z.looseObject({ mode: z.string().default('source'), round: z.number().default(0), errors: z.array(z.unknown()).default([]), warnings: z.array(z.unknown()).default([]), seconds: z.number().default(0) });
const RawQuestionOption = z.looseObject({ label: z.string().min(1), clarify: z.string().min(1) });
const RawPlanQuestion = z.looseObject({ text: z.string().min(1), path: z.string(), options: z.array(RawQuestionOption).min(2).max(4) });
const RawResult = z.looseObject({
  ok: z.boolean(),
  source: z.string().nullish(),
  model: z.string().nullish(),
  errors: z.array(z.looseObject({ message: z.string().optional() })).default([]),
  question: RawPlanQuestion.nullish().catch(null),
});
const RawQuestion = z.looseObject({ path: z.string(), capability: z.string(), request: z.record(z.string(), z.unknown()).nullish(), status: z.string() });
const RawRun = z.looseObject({ run: z.looseObject({ status: z.string(), outputs: z.unknown().optional() }), questions: z.array(RawQuestion).default([]) });
const RawAsk = z.looseObject({ route: z.enum(['answer', 'new_task']), answer: z.string(), model: z.string().nullish() });

const run = (id: string): string => `/v1/runs/${encodeURIComponent(id)}`;
const hex = (): string => randomBytes(6).toString('hex');
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the task before produced, for the planner when a follow-up asks for more (8,000 characters at most). */
export function contextOf(outputs: unknown, answer: string): string {
  let text = '';
  try {
    text = typeof outputs === 'string' ? outputs : JSON.stringify(outputs ?? null, null, 1);
  } catch {
    text = '';
  }
  const out = `${answer}\n\nThe task before this one produced:\n${text}`;
  return out.length > 8000 ? `${out.slice(0, 7999)}…` : out;
}

/** The planner's context for a request: tool mode, the attachments, and the task before it. */
export function draftContext(request: RequestEntry): string | undefined {
  const parts: string[] = [];
  if (request.mode === 'tool') parts.push(TOOL_CONTEXT);
  if (request.attachments.files.length) {
    parts.push(`The person attached these files to the request; the run may read each of them: ${request.attachments.files.join(', ')}.`);
  }
  if (request.attachments.folders.length) {
    const folders = request.attachments.folders.map(
      (f) => `${f.path} (${f.code ? "for code: the coding agent's tools (code.*, git.*, process.*, terminal.run) may work there, each change and command approved" : f.write ? 'read and write' : 'read only'})`,
    );
    parts.push(`The person attached these folders; the run may work in them as said: ${folders.join(', ')}.`);
  }
  if (request.attachments.documents?.length) {
    const docs = request.attachments.documents.map((d) => `${JSON.stringify(d.title)} (document ${d.id})`);
    parts.push(`The person attached these AEL documents; the run may read and change each of them with the document tools, giving its id as the document input: ${docs.join(', ')}.`);
  }
  if (request.context) parts.push(request.context);
  return parts.length ? parts.join('\n\n') : undefined;
}

export class TasksManager {
  private threads: Thread[] = [];
  private loadedFrom: string | null = null;
  private readonly drafting = new Map<string, AbortController>();
  /** Paths the person picked or dropped during this session: the only ones that may be attached or given. */
  private readonly offered = new Set<string>();

  constructor(private readonly deps: TasksDeps) {}

  /** After a restore (./data/backups.ts): read the threads from their file again. */
  forget(): void {
    this.stopAll();
    this.loadedFrom = null;
    this.threads = [];
  }

  private sync(): void {
    const file = this.deps.file();
    if (file === this.loadedFrom) return;
    this.stopAll();
    this.loadedFrom = file;
    this.threads = file ? this.load(file) : [];
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  private load(file: string): Thread[] {
    if (!fs.existsSync(file)) {
      const migrated = this.migrate();
      if (migrated.length) {
        this.threads = migrated;
        this.persistTo(file);
      }
      return migrated;
    }
    try {
      const raw = FileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      const out: Thread[] = [];
      for (const entry of raw.threads) {
        const thread = ThreadSchema.safeParse(entry);
        if (!thread.success) continue;
        // A draft that was running when the app closed did not finish.
        const entries = thread.data.entries.map((e): Entry => {
          if (e.kind === 'plan' && e.status === 'drafting') return { ...e, status: 'failed', error: 'The app closed before the plan was ready.' };
          if (e.kind === 'followup' && e.status === 'asking') return { ...e, status: 'failed', error: 'The app closed before the answer came.' };
          return e;
        });
        out.push({ ...thread.data, entries });
      }
      return out.slice(0, MAX_THREADS);
    } catch {
      return [];
    }
  }

  /** The Assistant's history as threads: each objective a request with its draft and its runs. */
  private migrate(): Thread[] {
    const legacy = this.deps.legacyFile();
    if (!legacy || !fs.existsSync(legacy)) return [];
    try {
      const raw = LegacySchema.parse(JSON.parse(fs.readFileSync(legacy, 'utf8')));
      const threads: Thread[] = [];
      for (const value of raw.items) {
        const item = AssistantItemSchema.safeParse(value);
        if (!item.success) continue;
        const a = item.data;
        const request: RequestEntry = { kind: 'request', id: `e${hex()}`, at: a.created, text: a.objective, mode: a.mode, attachments: NO_ATTACHMENTS, context: null };
        const plan: PlanEntry = {
          kind: 'plan',
          id: `e${hex()}`,
          at: a.updated,
          request: request.id,
          status: a.status === 'ready' && a.source ? 'ready' : 'failed',
          source: a.source,
          model: a.model,
          error: a.status === 'ready' ? null : (a.error ?? (a.source ? null : 'Not drafted yet.')),
          attempts: a.attempts,
          blocks: false,
          cloud: null,
          tool: a.tool,
        };
        const runs: RunEntry[] = [...a.runs].reverse().map((r) => ({ kind: 'run', id: `e${hex()}`, at: r.at, plan: plan.id, runId: r.runId, mode: r.mode, workflow: '', cloud: null }));
        threads.push({ id: `t${a.id.slice(1)}`, title: titleOf(a.objective) || 'Untitled', created: a.created, updated: a.updated, entries: [request, plan, ...runs] });
      }
      this.deps.log.info('tasks', `moved ${threads.length} objective${threads.length === 1 ? '' : 's'} from the Assistant's history into Tasks`);
      return threads.slice(0, MAX_THREADS);
    } catch (error) {
      this.deps.log.warn('tasks', `the Assistant's history could not be read: ${message(error)}`);
      return [];
    }
  }

  private persistTo(file: string): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writePrivate(file, JSON.stringify({ version: 1, threads: this.threads }) + '\n');
    } catch (error) {
      this.deps.log.warn('tasks', `the threads could not be saved: ${message(error)}`);
    }
  }

  info(): TasksInfo {
    this.sync();
    return { threads: this.threads };
  }

  private changed(): TasksInfo {
    if (this.loadedFrom) this.persistTo(this.loadedFrom);
    const info = this.info();
    this.deps.emit(info);
    return info;
  }

  private thread(id: string): Thread {
    this.sync();
    const found = this.threads.find((t) => t.id === id);
    if (!found) throw new TasksError('not_found', 'That task is no longer in the list.');
    return found;
  }

  private entry<K extends Entry['kind']>(thread: Thread, id: string, kind: K): Extract<Entry, { kind: K }> {
    const found = thread.entries.find((e) => e.id === id && e.kind === kind);
    if (!found) throw new TasksError('not_found', 'That part of the task is no longer there.');
    return found as Extract<Entry, { kind: K }>;
  }

  /** Changes an entry in place and moves its thread to the top. */
  private put(threadId: string, entry: Entry): Thread {
    const at = this.threads.findIndex((t) => t.id === threadId);
    if (at < 0) throw new TasksError('not_found', 'That task is no longer in the list.');
    const current = this.threads[at]!;
    const index = current.entries.findIndex((e) => e.id === entry.id);
    const entries = index < 0 ? [...current.entries, EntrySchema.parse(entry)] : current.entries.map((e, i) => (i === index ? EntrySchema.parse(entry) : e));
    if (entries.length > MAX_ENTRIES) throw new TasksError('full', 'This thread is full: start a new task.');
    const next = { ...current, entries, updated: this.now() };
    this.threads = [next, ...this.threads.filter((t) => t.id !== threadId)];
    return next;
  }

  private checkAttachments(attachments: Attachments): Attachments {
    for (const p of [...attachments.files, ...attachments.folders.map((f) => f.path)]) {
      if (!this.offered.has(path.resolve(p))) throw new TasksError('not_offered', 'Attach files and folders with the buttons, or drop them on the window.');
    }
    const documents = (attachments.documents ?? []).filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i);
    return { files: [...new Set(attachments.files)], folders: attachments.folders, ...(documents.length ? { documents } : {}) };
  }

  // ---------------------------------------------------------------- requests and plans

  /** A new thread with its first request; the planner starts on it at once. */
  create(request: TaskCreate): Thread {
    this.sync();
    if (!this.loadedFrom) throw new TasksError('bad_request', 'Sign in first.');
    if (!request.text.trim()) throw new TasksError('bad_request', 'Describe what you want done first.');
    const now = this.now();
    const thread: Thread = { id: `t${hex()}`, title: titleOf(request.text), created: now, updated: now, entries: [] };
    const attachments = this.checkAttachments(request.attachments);
    this.threads = [thread, ...this.threads].slice(0, MAX_THREADS);
    return this.addRequest(thread.id, request.text, request.mode, attachments, null, null);
  }

  /** Another request in a thread: a new task, planned afresh. */
  request(request: TaskRequest): Thread {
    this.thread(request.thread);
    if (!request.text.trim()) throw new TasksError('bad_request', 'Describe what you want done first.');
    return this.addRequest(request.thread, request.text, request.mode, this.checkAttachments(request.attachments), null, null);
  }

  private addRequest(threadId: string, text: string, mode: RequestEntry['mode'], attachments: Attachments, context: string | null, grant: PresenceGrant | null): Thread {
    const now = this.now();
    const request: RequestEntry = { kind: 'request', id: `e${hex()}`, at: now, text: text.trim(), mode, attachments, context };
    const plan: PlanEntry = { kind: 'plan', id: `e${hex()}`, at: now, request: request.id, status: 'drafting', source: null, model: null, error: null, attempts: [], blocks: mode === 'task', cloud: null, tool: null };
    this.put(threadId, request);
    const thread = this.put(threadId, plan);
    this.changed();
    this.follow(threadId, plan.id, grant);
    return thread;
  }

  /** Changes a request's text before it ran; the person drafts its plan again after. */
  edit(edit: TaskEdit): Thread {
    const thread = this.thread(edit.thread);
    const request = this.entry(thread, edit.request, 'request');
    const plan = planOf(thread, request.id);
    if (plan && this.drafting.has(plan.id)) throw new TasksError('busy', 'Wait for the plan, or stop it, first.');
    if (thread.entries.some((e) => e.kind === 'run' && e.plan === plan?.id)) throw new TasksError('busy', 'This task has run: ask for the change as a new request.');
    if (!edit.text.trim()) throw new TasksError('bad_request', 'Describe what you want done first.');
    const next = this.put(thread.id, { ...request, text: edit.text.trim() });
    if (thread.entries[0]?.id === request.id) next.title = titleOf(edit.text);
    this.changed();
    return next;
  }

  /** Asks the planner again (after an edit, a failure, or the cloud model was chosen). */
  redraft(ref: PlanRef, grant: PresenceGrant | null): Thread {
    const thread = this.thread(ref.thread);
    const plan = this.entry(thread, ref.plan, 'plan');
    if (this.drafting.has(plan.id)) throw new TasksError('busy', 'The planner is already on it.');
    if (plan.cloud && !grant) throw new TasksError('presence_required', 'Draft it with a click or a key press: the plan will be drafted on the cloud model.');
    const next = this.put(thread.id, { ...plan, status: 'drafting', error: null, attempts: [], model: null });
    this.changed();
    this.follow(thread.id, plan.id, grant);
    return next;
  }

  stopDraft(ref: PlanRef): Thread {
    const thread = this.thread(ref.thread);
    const plan = this.entry(thread, ref.plan, 'plan');
    this.drafting.get(plan.id)?.abort();
    this.drafting.delete(plan.id);
    if (plan.status !== 'drafting') return thread;
    const next = this.put(thread.id, { ...plan, status: plan.source ? 'ready' : 'failed', error: 'Stopped.' });
    this.changed();
    return next;
  }

  /** The plan card's cloud offer: this task's planning and run on the person's cloud model, or local again. */
  setCloud(choice: PlanCloud): Thread {
    const thread = this.thread(choice.thread);
    const plan = this.entry(thread, choice.plan, 'plan');
    const next = this.put(thread.id, { ...plan, cloud: choice.cloud });
    this.deps.log.info('tasks', choice.cloud ? `a task will run on ${choice.cloud} (chosen on its plan card)` : 'a task is back on the local models');
    this.changed();
    return next;
  }

  /** The person's answer to the plan's question: the plan is drafted again with it (decision 0031). */
  clarify(choice: PlanClarify, grant: PresenceGrant | null): Thread {
    const thread = this.thread(choice.thread);
    const plan = this.entry(thread, choice.plan, 'plan');
    const question = plan.question;
    if (!question || !question.options[choice.option]) throw new TasksError('bad_request', 'This plan has no such question.');
    if (this.drafting.has(plan.id)) throw new TasksError('busy', 'The planner is already on it.');
    if (thread.entries.some((e) => e.kind === 'run' && e.plan === plan.id)) throw new TasksError('busy', 'This task has run: ask for the change as a new request.');
    if (plan.cloud && !grant) throw new TasksError('presence_required', 'Draft it with a click or a key press: the plan will be drafted on the cloud model.');
    this.put(thread.id, { ...plan, question: { ...question, chosen: choice.option } });
    return this.redraft(choice, grant);
  }

  private follow(threadId: string, planId: string, grant: PresenceGrant | null): void {
    const thread = this.thread(threadId);
    const plan = this.entry(thread, planId, 'plan');
    const request = this.entry(thread, plan.request, 'request');
    const controller = new AbortController();
    this.drafting.set(planId, controller);
    const body: Record<string, unknown> = { objective: request.text, policy_hint: true, repairs: 2 };
    if (plan.blocks) body.blocks = true;
    // folders given for code: the block planner is shown the coding tools and told where they may work
    const codeFolders = request.attachments.folders.filter((f) => f.code).map((f) => f.path);
    if (plan.blocks && codeFolders.length) body.code_folders = codeFolders;
    const answer = plan.question?.chosen != null ? plan.question.options[plan.question.chosen]?.clarify : undefined;
    const context = [draftContext(request), answer].filter(Boolean).join('\n\n');
    if (context) body.context = context;
    if (plan.cloud) body.cloud = { model: plan.cloud };
    this.deps.log.info('tasks', `drafting a ${request.mode === 'tool' ? 'tool' : 'task'} with the planner${plan.cloud ? ` on ${plan.cloud}` : ''}`);
    void this.stream(threadId, planId, body, controller, grant ?? undefined).finally(() => {
      if (this.drafting.get(planId) === controller) this.drafting.delete(planId);
    });
  }

  private current(threadId: string, planId: string): PlanEntry | null {
    const thread = this.threads.find((t) => t.id === threadId);
    const plan = thread?.entries.find((e) => e.id === planId);
    return plan?.kind === 'plan' ? plan : null;
  }

  private async stream(threadId: string, planId: string, body: Record<string, unknown>, controller: AbortController, grant?: PresenceGrant): Promise<void> {
    const update = (change: Partial<PlanEntry>): void => {
      const plan = this.current(threadId, planId);
      if (plan) this.put(threadId, { ...plan, ...change });
    };
    const fail = (text: string): void => {
      if (!this.current(threadId, planId)) return;
      update({ status: 'failed', error: text.slice(0, 1000) });
      this.changed();
    };
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await this.deps.client.stream('/v1/draft', {}, controller.signal, body, grant);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof EngineRequestError && error.code === 'no_models') return fail('Set up a model first (Settings → Models): the planner needs one.');
      if (error instanceof EngineRequestError && error.code === 'no_cloud_key') return fail('Save your Anthropic API key in Settings → Models first, or plan this task on the local models.');
      return fail(message(error));
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          const plan = this.current(threadId, planId);
          if (!plan) return; // deleted while drafting
          let data: unknown;
          try {
            data = JSON.parse(frame.data);
          } catch {
            continue;
          }
          if (frame.event === 'started') {
            const model = z.looseObject({ model: z.string() }).safeParse(data);
            if (model.success) update({ model: model.data.model.slice(0, 200) });
          } else if (frame.event === 'attempt') {
            const a = RawAttempt.safeParse(data);
            if (!a.success) continue;
            const attempts = [...plan.attempts, { round: a.data.round, mode: a.data.mode, errors: a.data.errors.length, warnings: a.data.warnings.length, seconds: a.data.seconds }].slice(-10);
            const source = typeof (data as { source?: unknown }).source === 'string' ? (data as { source: string }).source.slice(0, 1_000_000) : plan.source;
            update({ attempts, source });
          } else if (frame.event === 'result') {
            finished = true;
            const r = RawResult.safeParse(data);
            if (!r.success) {
              fail('The planner answered something the app does not understand.');
              continue;
            }
            const source = r.data.source ? r.data.source.slice(0, 1_000_000) : null;
            const q = r.data.question;
            update({
              status: r.data.ok && source ? 'ready' : 'failed',
              source,
              // the planner's question (decision 0031); once answered, the answer stays with the plan drafted from it
              question: q
                ? { text: q.text.slice(0, 500), path: q.path.slice(0, 4096), options: q.options.map((o) => ({ label: o.label.slice(0, 200), clarify: o.clarify.slice(0, 5000) })), chosen: null }
                : plan.question?.chosen != null
                  ? plan.question
                  : null,
              ...(r.data.model ? { model: r.data.model.slice(0, 200) } : {}),
              error: r.data.ok ? null : (r.data.errors[0]?.message ?? 'The planner could not write a plan that checks. Change the request and try again.').slice(0, 1000),
            });
            this.deps.log.info('tasks', r.data.ok ? 'the planner wrote a plan that checks' : 'the planner did not write a plan that checks');
          } else if (frame.event === 'error') {
            finished = true;
            const e = z.looseObject({ message: z.string() }).safeParse(data);
            fail(e.success ? e.data.message : 'The planner failed.');
            continue;
          }
          this.changed();
        }
      }
      if (!finished && !controller.signal.aborted) fail('The engine stopped before the plan was ready.');
    } catch (error) {
      if (!controller.signal.aborted) fail(message(error));
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  // ---------------------------------------------------------------- runs

  /** Start on the plan card: a dry run, or a real run (a click just before), with the attachments and the cloud choice. */
  async start(start: TaskStart, grant: PresenceGrant | null): Promise<Thread> {
    const thread = this.thread(start.thread);
    const plan = this.entry(thread, start.plan, 'plan');
    const request = this.entry(thread, plan.request, 'request');
    if (plan.status !== 'ready' || !plan.source) throw new TasksError('busy', 'Wait for a plan that checks first.');
    const real = start.mode === 'run';
    if (real && !grant) throw new TasksError('presence_required', 'Start it with a click or a key press on Start.');
    const body: Record<string, unknown> = { source: plan.source, workflow: start.workflow, inputs: start.inputs, mode: start.mode };
    // The sites the plan card lists (web.act, decision 0024): Start grants them, as it grants the attachments.
    const sites = real ? await this.sitesOf(plan.source, start.workflow) : [];
    const documents = (request.attachments.documents ?? []).map((d) => d.id);
    if (real && (request.attachments.files.length || request.attachments.folders.length || sites.length || documents.length)) {
      const { files, folders } = request.attachments;
      body.grants = { files, folders, ...(sites.length ? { sites } : {}), ...(documents.length ? { documents } : {}) };
    }
    if (real && plan.cloud) body.cloud = { model: plan.cloud };
    const answer = z
      .looseObject({ run_id: z.string(), mode: z.enum(['run', 'dry_run']), workflow: z.string() })
      .parse(await this.deps.client.request('POST', '/v1/runs', { body, ...(real && grant ? { presence: grant } : {}) }));
    this.deps.log.info('tasks', `${real ? 'run' : 'dry run'} ${answer.run_id} of ${answer.workflow} started on the Tasks screen${body.cloud ? ` on ${plan.cloud}` : ''}`);
    const entry: RunEntry = { kind: 'run', id: `e${hex()}`, at: this.now(), plan: plan.id, runId: answer.run_id, mode: answer.mode, workflow: answer.workflow.slice(0, 200), cloud: body.cloud ? plan.cloud : null };
    const next = this.put(thread.id, entry);
    this.changed();
    return next;
  }

  /** The sites a plan's workflow acts on, as the engine lists them on the plan card. */
  private async sitesOf(source: string, workflow: string): Promise<string[]> {
    const compiled = z
      .looseObject({ sites: z.record(z.string(), z.array(z.string().max(260)).max(20)).optional() })
      .parse(await this.deps.client.request('POST', '/v1/compile', { body: { source } }));
    return compiled.sites?.[workflow] ?? [];
  }

  /** The title of the task a run belongs to (a browser window's label), or null. */
  titleOfRun(runId: string): string | null {
    this.sync();
    return this.threads.find((t) => t.entries.some((e) => e.kind === 'run' && e.runId === runId))?.title ?? null;
  }

  private runEntry(thread: Thread, runId: string): RunEntry {
    const found = thread.entries.find((e): e is RunEntry => e.kind === 'run' && e.runId === runId);
    if (!found) throw new TasksError('not_found', 'That run is not part of this task.');
    return found;
  }

  /** A message to a running task's agents, delivered at their next turn (TASKS.md). */
  async message(request: TaskMessage, grant: PresenceGrant | null): Promise<Thread> {
    const thread = this.thread(request.thread);
    this.runEntry(thread, request.runId);
    if (!grant) throw new TasksError('presence_required', 'Send it with a click or a key press: a message instructs the task.');
    const answer = z.looseObject({ seq: z.number().int() }).parse(await this.deps.client.request('POST', `${run(request.runId)}/messages`, { body: { text: request.text }, presence: grant }));
    const next = this.put(thread.id, { kind: 'message', id: `e${hex()}`, at: this.now(), runId: request.runId, text: request.text, seq: answer.seq });
    this.deps.log.info('tasks', `a message to ${request.runId}, sent on the Tasks screen`);
    this.changed();
    return next;
  }

  /** A follow-up after a task ended: answered from its record, or drafted as a new plan in the thread. */
  ask(request: TaskAsk, grant: PresenceGrant | null): Thread {
    const thread = this.thread(request.thread);
    const runEntry = this.runEntry(thread, request.runId);
    if (!grant) throw new TasksError('presence_required', 'Ask it with a click or a key press.');
    const entry: FollowupEntry = { kind: 'followup', id: `e${hex()}`, at: this.now(), runId: request.runId, question: request.question, status: 'asking', route: null, answer: null, model: null, error: null };
    const next = this.put(thread.id, entry);
    this.changed();
    void this.answerFollowup(thread.id, entry, runEntry, grant);
    return next;
  }

  private async answerFollowup(threadId: string, entry: FollowupEntry, runEntry: RunEntry, grant: PresenceGrant): Promise<void> {
    const settle = (change: Partial<FollowupEntry>): void => {
      if (!this.threads.some((t) => t.id === threadId && t.entries.some((e) => e.id === entry.id))) return;
      this.put(threadId, { ...entry, ...change });
      this.changed();
    };
    try {
      const reply = RawAsk.parse(await this.deps.client.request('POST', `${run(entry.runId)}/ask`, { body: { question: entry.question }, presence: grant, timeoutMs: 180_000 }));
      settle({ status: 'answered', route: reply.route, answer: reply.answer.slice(0, 4000), model: reply.model?.slice(0, 200) ?? null });
      if (reply.route !== 'new_task') return;
      // A request to do more: a new task in the thread, planned with what this one produced. Nothing runs until Start.
      const detail = RawRun.parse(await this.deps.client.request('GET', run(entry.runId)));
      const thread = this.thread(threadId);
      const from = this.entry(thread, runEntry.plan, 'plan');
      const before = this.entry(thread, from.request, 'request');
      this.addRequest(threadId, reply.answer.slice(0, 4000), before.mode, NO_ATTACHMENTS, contextOf(detail.run.outputs, `This continues an earlier request: ${before.text.slice(0, 1000)}`), null);
    } catch (error) {
      const text = error instanceof EngineRequestError && error.code === 'no_cloud_key' ? 'This task ran on the cloud model: save your Anthropic API key in Settings → Models again to ask about it.' : message(error);
      settle({ status: 'failed', error: text.slice(0, 1000) });
    }
  }

  /** The person's answer to a question the run asked; files and folders only as picked or dropped. */
  async answer(answer: TaskAnswer, grant: PresenceGrant | null): Promise<{ status: string; resumed: boolean }> {
    if (!grant) throw new TasksError('presence_required', 'Answer with a click or a key press.');
    const question = await this.question(answer.runId, answer.node);
    if (answer.answer !== undefined && (question.capability === 'human.request_files' || question.capability === 'human.request_folder')) {
      const given = Array.isArray(answer.answer) ? answer.answer : [answer.answer];
      const paths = given.map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' && 'path' in v ? String((v as { path: unknown }).path) : ''));
      if (paths.some((p) => !p || !this.offered.has(path.resolve(p)))) throw new TasksError('not_offered', 'Choose them with the button, or drop them on the window.');
    }
    const body = answer.decline ? { decline: true, note: answer.decline.note, args_hash: answer.argsHash } : { answer: answer.answer, args_hash: answer.argsHash, resume: true };
    const reply = z.looseObject({ status: z.string(), resumed: z.boolean().nullish() }).parse(await this.deps.client.request('POST', `${run(answer.runId)}/questions/${encodeURIComponent(answer.node)}`, { body, presence: grant }));
    this.deps.log.info('tasks', `${answer.decline ? 'declined' : 'answered'} ${question.capability} at ${answer.runId}/${answer.node} on the Tasks screen`);
    return { status: reply.status, resumed: reply.resumed ?? false };
  }

  /** A credential card: the key saved where the card says it may go, handed to the engine, and named in the answer. */
  async credential(card: TaskCredential, grant: PresenceGrant | null): Promise<{ status: string; resumed: boolean }> {
    if (!grant) throw new TasksError('presence_required', 'Save it with a click or a key press.');
    const question = await this.question(card.runId, card.node);
    if (question.capability !== 'human.request_credential') throw new TasksError('bad_request', 'That question does not ask for a key.');
    const request = z.looseObject({ key: z.string(), urls: z.array(z.string()).min(1).max(20) }).parse(question.request ?? {});
    await this.deps.saveCardKey({ name: request.key, urls: request.urls, secret: card.secret }, grant);
    return this.answer({ runId: card.runId, node: card.node, argsHash: card.argsHash, answer: { key: request.key } }, grant);
  }

  private async question(runId: string, node: string): Promise<z.infer<typeof RawQuestion>> {
    const detail = RawRun.parse(await this.deps.client.request('GET', run(runId)));
    const found = detail.questions.find((q) => q.path === node && q.status === 'pending');
    if (!found) throw new TasksError('not_found', 'That question has been answered, or the run no longer asks it.');
    return { ...found, capability: found.capability.split('@')[0] ?? found.capability };
  }

  async pause(runId: string): Promise<void> {
    await this.deps.client.request('POST', `${run(runId)}/pause`);
    this.deps.log.info('tasks', `pause ${runId} requested on the Tasks screen`);
  }

  /** Continues a paused, stopped or failed run from its checkpoints; `force` for one the engine lost when it stopped. */
  async continue(runId: string, force: boolean): Promise<void> {
    await this.deps.client.request('POST', `${run(runId)}/resume`, { body: force ? { force: true } : {} });
    this.deps.log.info('tasks', `continue ${runId}${force ? ' (interrupted)' : ''} requested on the Tasks screen`);
  }

  async stop(runId: string): Promise<void> {
    await this.deps.client.request('POST', `${run(runId)}/cancel`);
    this.deps.log.info('tasks', `stop ${runId} requested on the Tasks screen`);
  }

  // ---------------------------------------------------------------- processes (process.start)

  /** The processes a run started, the running ones first. */
  async processes(runId: string): Promise<TaskProcess[]> {
    const reply = z.looseObject({ processes: z.array(RawProcess) }).parse(await this.deps.client.request('GET', `/v1/processes?all=1&run_id=${encodeURIComponent(runId)}`));
    return reply.processes.map(toProcess).sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
  }

  async processOutput(id: string): Promise<TaskProcess> {
    return toProcess(RawProcess.parse(await this.deps.client.request('GET', `/v1/processes/${encodeURIComponent(id)}/logs?lines=400`)));
  }

  async stopProcess(id: string): Promise<TaskProcess> {
    const stopped = toProcess(RawProcess.parse(await this.deps.client.request('POST', `/v1/processes/${encodeURIComponent(id)}/stop`)));
    this.deps.log.info('tasks', `stopped process ${id} on the Tasks screen`);
    return stopped;
  }

  /** A dev server's page in the browser: an address of this computer only. */
  async openLocal(url: string): Promise<void> {
    const local = previewAddress(url);
    if (!local) throw new TasksError('not_local', 'Only pages of this computer open from here: localhost, 127.0.0.1 or [::1].');
    await this.deps.openExternal(local);
  }

  // ---------------------------------------------------------------- files and folders

  async pickFiles(options: PickFiles): Promise<string[]> {
    const picked = (await this.deps.pickFiles(options)).map((p) => path.resolve(p));
    for (const p of picked) this.offered.add(p);
    return picked;
  }

  async pickFolder(): Promise<string | null> {
    const picked = await this.deps.pickFolder();
    if (!picked) return null;
    const resolved = path.resolve(picked);
    this.offered.add(resolved);
    return resolved;
  }

  /** Files and folders dropped on the window, as the preload script read their paths: those that exist. */
  offer(paths: string[]): { files: string[]; folders: string[] } {
    const files: string[] = [];
    const folders: string[] = [];
    for (const raw of paths) {
      if (!raw || !path.isAbsolute(raw)) continue;
      const p = path.resolve(raw);
      try {
        const stat = fs.statSync(p);
        if (stat.isFile()) files.push(p);
        else if (stat.isDirectory()) folders.push(p);
        else continue;
        this.offered.add(p);
      } catch {
        // gone, or not readable: not offered
      }
    }
    return { files, folders };
  }

  // ---------------------------------------------------------------- threads

  /** After "Save as a tool": the plan's tool. */
  markTool(ref: PlanRef, name: string): void {
    this.sync();
    const thread = this.threads.find((t) => t.id === ref.thread);
    const plan = thread?.entries.find((e) => e.id === ref.plan);
    if (!thread || plan?.kind !== 'plan') return;
    this.put(thread.id, { ...plan, tool: name });
    this.changed();
  }

  remove(id: string): TasksInfo {
    this.sync();
    const thread = this.threads.find((t) => t.id === id);
    for (const e of thread?.entries ?? []) if (e.kind === 'plan') this.drafting.get(e.id)?.abort();
    this.threads = this.threads.filter((t) => t.id !== id);
    return this.changed();
  }

  clear(): TasksInfo {
    this.sync();
    this.stopAll();
    this.threads = [];
    this.deps.log.info('tasks', 'cleared the task list');
    return this.changed();
  }

  stopAll(): void {
    for (const controller of this.drafting.values()) controller.abort();
    this.drafting.clear();
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof TasksError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export function tasksHandlers(tasks: TasksManager, presence: PresenceGate) {
  const grantOf = (ctx: InvokeContext): PresenceGrant | null => presence.consume(ctx.sender.id);
  return {
    tasksInfo: () => guard(() => tasks.info()),
    tasksCreate: (_: InvokeContext, request: TaskCreate) => guard(() => tasks.create(request)),
    tasksRequest: (_: InvokeContext, request: TaskRequest) => guard(() => tasks.request(request)),
    tasksEdit: (_: InvokeContext, edit: TaskEdit) => guard(() => tasks.edit(edit)),
    tasksRedraft: (ctx: InvokeContext, ref: PlanRef) => guard(() => tasks.redraft(ref, grantOf(ctx))),
    tasksStopDraft: (_: InvokeContext, ref: PlanRef) => guard(() => tasks.stopDraft(ref)),
    tasksSetCloud: (_: InvokeContext, choice: PlanCloud) => guard(() => tasks.setCloud(choice)),
    tasksClarify: (ctx: InvokeContext, choice: PlanClarify) => guard(() => tasks.clarify(choice, grantOf(ctx))),
    tasksStart: (ctx: InvokeContext, start: TaskStart) => guard(() => tasks.start(start, start.mode === 'run' ? grantOf(ctx) : null)),
    tasksMessage: (ctx: InvokeContext, request: TaskMessage) => guard(() => tasks.message(request, grantOf(ctx))),
    tasksAsk: (ctx: InvokeContext, request: TaskAsk) => guard(() => tasks.ask(request, grantOf(ctx))),
    tasksAnswer: (ctx: InvokeContext, answer: TaskAnswer) => guard(() => tasks.answer(answer, grantOf(ctx))),
    tasksCredential: (ctx: InvokeContext, card: TaskCredential) => guard(() => tasks.credential(card, grantOf(ctx))),
    tasksPause: (_: InvokeContext, ref: { runId: string }) => guard(() => tasks.pause(ref.runId).then(() => null)),
    tasksContinue: (_: InvokeContext, ref: { runId: string; force: boolean }) => guard(() => tasks.continue(ref.runId, ref.force).then(() => null)),
    tasksStop: (_: InvokeContext, ref: { runId: string }) => guard(() => tasks.stop(ref.runId).then(() => null)),
    tasksProcesses: (_: InvokeContext, ref: { runId: string }) => guard(() => tasks.processes(ref.runId)),
    tasksProcessOutput: (_: InvokeContext, ref: { id: string }) => guard(() => tasks.processOutput(ref.id)),
    tasksProcessStop: (_: InvokeContext, ref: { id: string }) => guard(() => tasks.stopProcess(ref.id)),
    tasksOpenLocal: (_: InvokeContext, address: { url: string }) => guard(() => tasks.openLocal(address.url).then(() => null)),
    tasksPickFiles: (_: InvokeContext, options: PickFiles) => guard(() => tasks.pickFiles(options)),
    tasksPickFolder: () => guard(() => tasks.pickFolder()),
    tasksOffer: (_: InvokeContext, paths: string[]) => guard(() => tasks.offer(paths)),
    tasksRemove: (_: InvokeContext, id: string) => guard(() => tasks.remove(id)),
    tasksClear: () => guard(() => tasks.clear()),
  };
}
