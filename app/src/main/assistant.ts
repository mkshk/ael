// The Assistant and the tool builder (docs/decisions/0015, items 1, 12 and 13).
//
// - An objective goes to the planner (POST /v1/draft, a server-sent event stream). Each attempt and the
//   result are kept on the history item and pushed to the renderer as they come. Nothing the planner
//   writes is run here: a run is a separate request the person starts (runs:start), and every call in
//   it is checked by the engine against the policy, with approvals as usual.
// - "Build a tool" asks for one workflow whose inputs are what varies, and "Save as a tool" saves it
//   (POST /v1/tools); /v1/tools/plan shows the version it will get first.
// - History: the last 100 objectives, with their drafts and the runs they started, in one JSON file in
//   the app's data folder. The person can delete one or all of them.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  AssistantItemSchema,
  MAX_HISTORY,
  type AssistantInfo,
  type AssistantItem,
  type AssistantSave,
  type ToolPlan,
  type ToolSave,
  type ToolVersion,
  type ToolVersions,
} from '../shared/assistant';
import type { Diagnostic } from '../shared/editor';
import type { IpcResult } from '../shared/ipc';
import { EngineRequestError } from './engine/client';
import { SseParser } from './engine/sse';
import { toDiagnostics } from './engine/views';
import type { InvokeContext } from './ipc';
import { writePrivate } from './setup/fs-util';

/** What the planner is told in "Build a tool" mode, as the draft's context. */
export const TOOL_CONTEXT = [
  'Write exactly one workflow: a reusable tool that will be saved and called again with other values.',
  'Its inputs are the values that change from one use to the next (files, folders, names, topics, numbers), each with a type and a default where one makes sense.',
  'Hard-code nothing the person would change. Give the workflow a short snake_case name and a one-line description.',
].join(' ');

export class AssistantError extends Error {
  constructor(
    readonly code: 'not_found' | 'busy' | 'bad_request',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  timeoutMs?: number;
}

export interface AssistantDeps {
  client: {
    stream(path: string, headers: Record<string, string>, signal: AbortSignal, body?: unknown): Promise<ReadableStream<Uint8Array>>;
    request(method: 'GET' | 'POST', path: string, options?: RequestOptions): Promise<unknown>;
  };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: AssistantInfo): void;
  /** The open profile's history file (in the app's data folder), or null while nobody is signed in. */
  file(): string | null;
  now?: () => Date;
}

const HistorySchema = z.object({ items: z.array(z.unknown()) }).loose();
const RawAttempt = z.looseObject({ mode: z.string().default('source'), round: z.number().default(0), errors: z.array(z.unknown()).default([]), warnings: z.array(z.unknown()).default([]), seconds: z.number().default(0) });
const RawResult = z.looseObject({ ok: z.boolean(), source: z.string().nullish(), model: z.string().nullish(), errors: z.array(z.looseObject({ message: z.string().optional() })).default([]) });

export class AssistantManager {
  private items: AssistantItem[] = [];
  private loadedFrom: string | null = null;
  private readonly drafting = new Map<string, AbortController>();

  constructor(private readonly deps: AssistantDeps) {}

  /** After a restore (./data/backups.ts): read the history from its file again. */
  forget(): void {
    this.stopAll();
    this.loadedFrom = null;
    this.items = [];
  }

  /** Each profile has its own history: read it again when the open profile changed. */
  private sync(): void {
    const file = this.deps.file();
    if (file === this.loadedFrom) return;
    this.stopAll();
    this.loadedFrom = file;
    this.items = file ? this.load(file) : [];
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  private load(file: string): AssistantItem[] {
    try {
      const raw = HistorySchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      const items: AssistantItem[] = [];
      for (const entry of raw.items) {
        const item = AssistantItemSchema.safeParse(entry);
        if (!item.success) continue;
        // A draft that was running when the app closed did not finish.
        items.push(item.data.status === 'drafting' ? { ...item.data, status: item.data.source ? 'failed' : 'editing', error: item.data.source ? 'The app closed before the draft finished.' : null } : item.data);
      }
      return items.slice(0, MAX_HISTORY);
    } catch {
      return [];
    }
  }

  private persist(): void {
    const file = this.loadedFrom;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writePrivate(file, JSON.stringify({ items: this.items }) + '\n');
    } catch (error) {
      this.deps.log.warn('assistant', `the history could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  info(): AssistantInfo {
    this.sync();
    return { items: this.items };
  }

  private changed(): AssistantInfo {
    this.persist();
    const info = this.info();
    this.deps.emit(info);
    return info;
  }

  private item(id: string): AssistantItem {
    this.sync();
    const found = this.items.find((i) => i.id === id);
    if (!found) throw new AssistantError('not_found', 'That objective is no longer in the history.');
    return found;
  }

  private update(id: string, change: Partial<AssistantItem>): AssistantItem {
    const at = this.items.findIndex((i) => i.id === id);
    if (at < 0) throw new AssistantError('not_found', 'That objective is no longer in the history.');
    const next = { ...this.items[at]!, ...change, updated: this.now() };
    this.items[at] = next;
    return next;
  }

  /** Adds an objective, or changes one as it is typed (not while it is being drafted). */
  save(request: AssistantSave): AssistantItem {
    this.sync();
    if (!this.loadedFrom) throw new AssistantError('bad_request', 'Sign in first.');
    const objective = request.objective;
    if (request.id) {
      const current = this.item(request.id);
      if (current.status === 'drafting') throw new AssistantError('busy', 'Wait for the draft, or stop it, before changing the objective.');
      const item = this.update(request.id, { objective, mode: request.mode });
      this.changed();
      return item;
    }
    const now = this.now();
    const item: AssistantItem = { id: `a${randomBytes(6).toString('hex')}`, objective, mode: request.mode, created: now, updated: now, status: 'editing', source: null, model: null, error: null, attempts: [], runs: [], tool: null };
    this.items = [item, ...this.items].slice(0, MAX_HISTORY);
    this.changed();
    return item;
  }

  /** Asks the planner for a draft; the attempts and the result arrive as `assistant:changed` events. */
  draft(id: string): AssistantItem {
    const current = this.item(id);
    if (!current.objective.trim()) throw new AssistantError('bad_request', 'Describe what you want done first.');
    if (this.drafting.has(id)) throw new AssistantError('busy', 'The planner is already drafting this.');
    const controller = new AbortController();
    this.drafting.set(id, controller);
    const item = this.update(id, { status: 'drafting', error: null, attempts: [], model: null });
    this.changed();
    const body: Record<string, unknown> = { objective: current.objective.trim(), policy_hint: true, repairs: 2 };
    if (current.mode === 'tool') body.context = TOOL_CONTEXT;
    this.deps.log.info('assistant', `drafting a ${current.mode === 'tool' ? 'tool' : 'workflow'} with the planner`);
    void this.follow(id, body, controller).finally(() => this.drafting.delete(id));
    return item;
  }

  stop(id: string): AssistantItem {
    this.drafting.get(id)?.abort();
    const current = this.item(id);
    if (current.status !== 'drafting') return current;
    const item = this.update(id, { status: current.source ? 'ready' : 'editing', error: 'Stopped.' });
    this.changed();
    return item;
  }

  private async follow(id: string, body: Record<string, unknown>, controller: AbortController): Promise<void> {
    const fail = (message: string): void => {
      if (!this.items.some((i) => i.id === id)) return;
      this.update(id, { status: 'failed', error: message.slice(0, 1000) });
      this.changed();
    };
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await this.deps.client.stream('/v1/draft', {}, controller.signal, body);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof EngineRequestError && error.code === 'no_models') return fail('Set up a model first (Settings → Models): the planner needs one.');
      return fail(error instanceof Error ? error.message : String(error));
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
          if (!this.items.some((i) => i.id === id)) return; // deleted while drafting
          let data: unknown;
          try {
            data = JSON.parse(frame.data);
          } catch {
            continue;
          }
          if (frame.event === 'started') {
            const model = z.looseObject({ model: z.string() }).safeParse(data);
            if (model.success) this.update(id, { model: model.data.model.slice(0, 200) });
          } else if (frame.event === 'attempt') {
            const a = RawAttempt.safeParse(data);
            if (!a.success) continue;
            const attempts = [...this.item(id).attempts, { round: a.data.round, mode: a.data.mode, errors: a.data.errors.length, warnings: a.data.warnings.length, seconds: a.data.seconds }].slice(-10);
            const source = typeof (data as { source?: unknown }).source === 'string' ? ((data as { source: string }).source.slice(0, 1_000_000)) : this.item(id).source;
            this.update(id, { attempts, source });
          } else if (frame.event === 'result') {
            finished = true;
            const r = RawResult.safeParse(data);
            if (!r.success) {
              fail('The planner answered something the app does not understand.');
              continue;
            }
            const source = r.data.source ? r.data.source.slice(0, 1_000_000) : null;
            this.update(id, {
              status: r.data.ok && source ? 'ready' : 'failed',
              source,
              ...(r.data.model ? { model: r.data.model.slice(0, 200) } : {}),
              error: r.data.ok ? null : (r.data.errors[0]?.message ?? 'The planner could not write a workflow that checks. Edit the objective and try again.').slice(0, 1000),
            });
            this.deps.log.info('assistant', r.data.ok ? 'the planner wrote a workflow that checks' : 'the planner did not write a workflow that checks');
          } else if (frame.event === 'error') {
            finished = true;
            const e = z.looseObject({ message: z.string() }).safeParse(data);
            fail(e.success ? e.data.message : 'The planner failed.');
            continue;
          }
          this.changed();
        }
      }
      if (!finished && !controller.signal.aborted) fail('The engine stopped before the draft finished.');
    } catch (error) {
      if (!controller.signal.aborted) fail(error instanceof Error ? error.message : String(error));
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  /** The person edited the draft (or it came back from the editor). */
  setSource(id: string, source: string): AssistantItem {
    const current = this.item(id);
    if (current.status === 'drafting') throw new AssistantError('busy', 'Wait for the draft, or stop it, first.');
    const item = this.update(id, { source, status: 'ready', error: null });
    this.changed();
    return item;
  }

  addRun(id: string, runId: string, mode: 'run' | 'dry_run'): AssistantItem {
    const current = this.item(id);
    const item = this.update(id, { runs: [{ runId, mode, at: this.now() }, ...current.runs].slice(0, 50) });
    this.changed();
    return item;
  }

  remove(id: string): AssistantInfo {
    this.sync();
    this.drafting.get(id)?.abort();
    this.items = this.items.filter((i) => i.id !== id);
    return this.changed();
  }

  clear(): AssistantInfo {
    this.sync();
    for (const controller of this.drafting.values()) controller.abort();
    this.items = [];
    this.deps.log.info('assistant', 'cleared the history');
    return this.changed();
  }

  stopAll(): void {
    for (const controller of this.drafting.values()) controller.abort();
  }

  // ---------------------------------------------------------------- saved tools

  private ui(save: ToolSave): Record<string, string> | undefined {
    const ui: Record<string, string> = {};
    if (save.title) ui.display_name = save.title;
    if (save.summary) ui.summary = save.summary;
    return Object.keys(ui).length ? ui : undefined;
  }

  async planTool(save: ToolSave): Promise<ToolPlan> {
    const answer = z
      .looseObject({ name: z.string(), version: z.string(), previous: z.string().nullish(), change: z.enum(['new', 'given', 'major', 'minor', 'patch', 'same']) })
      .parse(await this.deps.client.request('POST', '/v1/tools/plan', { body: { name: save.name, source: save.source, ...(this.ui(save) ? { ui: this.ui(save) } : {}) } }));
    return { name: answer.name, version: answer.version, previous: answer.previous ?? null, change: answer.change };
  }

  async saveTool(save: ToolSave, from?: string): Promise<{ name: string; version: string; warnings: Diagnostic[] }> {
    const answer = z
      .looseObject({ name: z.string(), version: z.string(), warnings: z.array(z.unknown()).default([]) })
      .parse(await this.deps.client.request('POST', '/v1/tools', { body: { name: save.name, source: save.source, ...(this.ui(save) ? { ui: this.ui(save) } : {}) }, timeoutMs: 60_000 }));
    this.deps.log.info('assistant', `saved the tool ${answer.name} ${answer.version}`);
    if (from && this.items.some((i) => i.id === from)) {
      this.update(from, { tool: answer.name });
      this.changed();
    }
    let warnings: Diagnostic[] = [];
    try {
      warnings = toDiagnostics(answer.warnings);
    } catch {
      // warnings are only shown
    }
    return { name: answer.name, version: answer.version, warnings };
  }

  async toolVersions(name: string): Promise<ToolVersions> {
    const answer = z
      .looseObject({ name: z.string(), versions: z.array(z.looseObject({ version: z.string(), updated: z.string().nullish(), current: z.boolean().default(false) })) })
      .parse(await this.deps.client.request('GET', `/v1/tools/${name}/versions`));
    return { name: answer.name, versions: answer.versions.map((v) => ({ version: v.version, updated: v.updated ?? null, current: v.current })) };
  }

  async toolVersion(name: string, version: string): Promise<ToolVersion> {
    const answer = z.looseObject({ name: z.string(), version: z.string(), source: z.string(), updated: z.string().nullish() }).parse(await this.deps.client.request('GET', `/v1/tools/${name}/versions/${version}`));
    return { name: answer.name, version: answer.version, source: answer.source, updated: answer.updated ?? null };
  }

  async restoreTool(name: string, version: string): Promise<{ name: string; version: string }> {
    const answer = z.looseObject({ name: z.string(), version: z.string() }).parse(await this.deps.client.request('POST', `/v1/tools/${name}/restore`, { body: { version }, timeoutMs: 60_000 }));
    this.deps.log.info('assistant', `brought back version ${version} of the tool ${name} as ${answer.version}`);
    return { name: answer.name, version: answer.version };
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof AssistantError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export function assistantHandlers(assistant: AssistantManager) {
  return {
    assistantInfo: () => guard(() => assistant.info()),
    assistantSave: (_: InvokeContext, request: AssistantSave) => guard(() => assistant.save(request)),
    assistantDraft: (_: InvokeContext, id: string) => guard(() => assistant.draft(id)),
    assistantStop: (_: InvokeContext, id: string) => guard(() => assistant.stop(id)),
    assistantSetSource: (_: InvokeContext, request: { id: string; source: string }) => guard(() => assistant.setSource(request.id, request.source)),
    assistantAddRun: (_: InvokeContext, request: { id: string; runId: string; mode: 'run' | 'dry_run' }) => guard(() => assistant.addRun(request.id, request.runId, request.mode)),
    assistantRemove: (_: InvokeContext, id: string) => guard(() => assistant.remove(id)),
    assistantClear: () => guard(() => assistant.clear()),
    toolsPlan: (_: InvokeContext, save: ToolSave) => guard(() => assistant.planTool(save)),
    toolsSave: (_: InvokeContext, request: { tool: ToolSave; from?: string }) => guard(() => assistant.saveTool(request.tool, request.from)),
    toolsVersions: (_: InvokeContext, name: string) => guard(() => assistant.toolVersions(name)),
    toolsVersion: (_: InvokeContext, request: { name: string; version: string }) => guard(() => assistant.toolVersion(request.name, request.version)),
    toolsRestore: (_: InvokeContext, request: { name: string; version: string }) => guard(() => assistant.restoreTool(request.name, request.version)),
  };
}
