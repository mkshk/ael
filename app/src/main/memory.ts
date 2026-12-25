// The Memory screen's main-process side (plan section 7.1; docs/desktop-app.md, "Memory").
//
// - Reads, searches, edits and deletes go to the engine's /v1/memory endpoints with the app token.
// - Watched folders live in the policy's [[memory.watch]] tables. Adding or removing one rewrites
//   only those tables, through PUT /v1/policy with the presence token, after a click in the app.
//   The folder comes from the system's folder dialog, never from the renderer.
// - Export writes the collection's items as JSON Lines to a file the person picks in the save
//   dialog. Embeddings are not exported: they belong to the model that made them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  MEMORY_PAGE,
  MemoryHitSchema,
  MemoryItemSchema,
  MemoryItemsSchema,
  MemoryViewSchema,
  type MemoryDelete,
  type MemoryEdit,
  type MemoryExported,
  type MemoryHit,
  type MemoryItem,
  type MemoryItems,
  type MemoryItemsRequest,
  type MemorySearch,
  type MemoryView,
} from '../shared/memory';
import type { IpcResult } from '../shared/ipc';
import { EngineRequestError } from './engine/client';
import type { InvokeContext } from './ipc';
import type { PresenceGate, PresenceGrant } from './presence';
import { splitTables, tableNamed, withTables } from './setup/policy-models';

export class MemoryError extends Error {
  constructor(
    readonly code: 'too_wide' | 'policy' | 'not_watched' | 'already_watched',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string>;
  presence?: PresenceGrant;
  timeoutMs?: number;
}

export interface MemoryDeps {
  client: { request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown> };
  /** The system's folder dialog; null when the person cancels. */
  chooseFolder(): Promise<string | null>;
  /** The system's save dialog for an export; null when the person cancels. */
  chooseExportFile(suggestedName: string): Promise<string | null>;
  log: { info(area: string, message: string): void };
  home?: string;
  platform?: NodeJS.Platform;
}

// The engine's answers, in its own field names.
const EngineCollection = z.looseObject({
  name: z.string(),
  model: z.string(),
  dimensions: z.number(),
  count: z.number(),
  created_ms: z.number(),
  updated_ms: z.number(),
  agent: z.string().nullish(),
});
const EngineWatch = z.looseObject({
  key: z.string(),
  folder: z.string(),
  written: z.string().nullish(),
  collection: z.string(),
  pattern: z.string(),
  recursive: z.boolean(),
  state: z.string(),
  error: z.string().nullish(),
  files: z.looseObject({ indexed: z.number().optional(), failed: z.number().optional(), skipped: z.number().optional() }),
  pending: z.number().optional(),
  last_scan_ms: z.number().nullish(),
  problems: z.array(z.looseObject({ file: z.string(), error: z.string().nullish() })).optional(),
});
const EngineView = z.looseObject({
  available: z.boolean(),
  backend: z.enum(['sqlite', 'postgres']).nullish(),
  error: z.string().nullish(),
  collections: z.array(EngineCollection),
  watches: z.array(EngineWatch).optional(),
  watch_error: z.string().nullish(),
});
const EngineItem = z.looseObject({
  id: z.string(),
  text: z.string(),
  source: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  created_ms: z.number(),
  updated_ms: z.number(),
});
const EngineItems = z.looseObject({ collection: EngineCollection, items: z.array(EngineItem), offset: z.number(), sources: z.array(z.string()) });
const EngineHits = z.looseObject({
  hits: z.array(z.looseObject({ id: z.string(), text: z.string(), source: z.string().nullish(), metadata: z.record(z.string(), z.unknown()).nullish(), score: z.number() })),
});
const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  memory: z
    .looseObject({
      watch: z.array(z.looseObject({ written: z.string(), folder: z.string(), collection: z.string(), pattern: z.string(), recursive: z.boolean(), key: z.string() })),
    })
    .nullish(),
});

type PolicyWatch = { written: string; folder: string; collection: string; pattern: string; recursive: boolean; key: string };

const collectionOf = (c: z.infer<typeof EngineCollection>) => ({
  name: c.name,
  model: c.model,
  dimensions: c.dimensions,
  count: c.count,
  createdMs: c.created_ms,
  updatedMs: c.updated_ms,
  agent: c.agent ?? (c.name.startsWith('agent.') ? c.name.slice('agent.'.length) : null),
});
const itemOf = (i: z.infer<typeof EngineItem>): MemoryItem =>
  MemoryItemSchema.parse({ id: i.id, text: i.text, source: i.source ?? null, metadata: i.metadata ?? null, createdMs: i.created_ms, updatedMs: i.updated_ms });

const at = (name: string): string => `/v1/memory/collections/${encodeURIComponent(name)}`;

/** The [[memory.watch]] tables the app writes. */
export function memorySection(watches: readonly Pick<PolicyWatch, 'written' | 'collection' | 'pattern' | 'recursive'>[]): string {
  const lines = [
    '# Folders AEL keeps indexed in memory (the Memory screen). AEL writes these tables when you add',
    '# or remove a folder there; you can change them here too. Only the files in these folders are',
    '# read, and only into their collection. Workflows still need memory.read to search them.',
  ];
  for (const w of watches) {
    lines.push('[[memory.watch]]', `folder = ${JSON.stringify(w.written)}`, `collection = ${JSON.stringify(w.collection)}`);
    if (w.pattern !== '*') lines.push(`pattern = ${JSON.stringify(w.pattern)}`);
    if (!w.recursive) lines.push('recursive = false');
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** A collection name for a folder: its name, in the characters collections allow, unique among `taken`. */
export function collectionFor(folder: string, taken: ReadonlySet<string>): string {
  let base = path
    .basename(folder)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_.:-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .toLowerCase()
    .slice(0, 100);
  if (!base || base.startsWith('agent.')) base = `folder-${base || 'notes'}`.replace(/\.+/g, '-');
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

export class MemoryManager {
  constructor(private readonly deps: MemoryDeps) {}

  async view(): Promise<MemoryView> {
    const raw = EngineView.parse(await this.deps.client.request('GET', '/v1/memory'));
    return MemoryViewSchema.parse({
      available: raw.available,
      backend: raw.backend ?? null,
      error: raw.error ?? null,
      collections: raw.collections.map(collectionOf),
      watches: (raw.watches ?? []).map((w) => ({
        key: w.key,
        folder: w.folder,
        collection: w.collection,
        pattern: w.pattern,
        recursive: w.recursive,
        state: w.state === 'watching' || w.state === 'error' ? w.state : 'starting',
        error: w.error ?? null,
        files: { indexed: w.files.indexed ?? 0, failed: w.files.failed ?? 0, skipped: w.files.skipped ?? 0 },
        pending: w.pending ?? 0,
        lastScanMs: w.last_scan_ms ?? null,
        problems: (w.problems ?? []).map((p) => ({ file: p.file, error: p.error ?? null })),
      })),
      watchError: raw.watch_error ?? null,
    });
  }

  async items(request: MemoryItemsRequest): Promise<MemoryItems> {
    const query: Record<string, string> = { offset: String(request.offset), limit: String(MEMORY_PAGE) };
    if (request.source) query.source = request.source;
    const raw = EngineItems.parse(await this.deps.client.request('GET', at(request.collection), { query }));
    return MemoryItemsSchema.parse({ collection: collectionOf(raw.collection), items: raw.items.map(itemOf), offset: raw.offset, sources: raw.sources });
  }

  async search(request: MemorySearch): Promise<MemoryHit[]> {
    // Embedding the query can wait for the model to load.
    const raw = EngineHits.parse(
      await this.deps.client.request('POST', `${at(request.collection)}/search`, { body: { query: request.query, top_k: 20 }, timeoutMs: 120_000 }),
    );
    return raw.hits.map((h) => MemoryHitSchema.parse({ ...h, source: h.source ?? null, metadata: h.metadata ?? null }));
  }

  async edit(request: MemoryEdit): Promise<MemoryItem> {
    const raw = EngineItem.parse(
      await this.deps.client.request('PUT', `${at(request.collection)}/items/${encodeURIComponent(request.id)}`, { body: { text: request.text }, timeoutMs: 120_000 }),
    );
    return itemOf(raw);
  }

  async remove(request: MemoryDelete): Promise<number> {
    const body = 'ids' in request ? { ids: request.ids } : { source: request.source };
    const raw = z.looseObject({ deleted: z.number() }).parse(await this.deps.client.request('POST', `${at(request.collection)}/delete`, { body }));
    this.deps.log.info('memory', `deleted ${raw.deleted} item(s) of a collection in the Memory screen`);
    return raw.deleted;
  }

  async drop(name: string): Promise<null> {
    await this.deps.client.request('DELETE', at(name));
    this.deps.log.info('memory', 'deleted a memory collection in the Memory screen');
    return null;
  }

  /** Every item of the collection as JSON Lines, to a file the person picks. null: cancelled. */
  async export(name: string): Promise<MemoryExported | null> {
    const file = await this.deps.chooseExportFile(`${name.replace(/[:]/g, '-')}.jsonl`);
    if (!file) return null;
    const lines: string[] = [];
    for (let offset = 0; ; ) {
      const raw = EngineItems.parse(await this.deps.client.request('GET', at(name), { query: { offset: String(offset), limit: '500' } }));
      for (const i of raw.items) {
        lines.push(JSON.stringify({ id: i.id, text: i.text, source: i.source ?? null, metadata: i.metadata ?? null, created_ms: i.created_ms, updated_ms: i.updated_ms }));
      }
      if (raw.items.length < 500) break;
      offset += raw.items.length;
    }
    fs.writeFileSync(file, lines.length ? lines.join('\n') + '\n' : '', { mode: 0o600 });
    return { path: file, count: lines.length };
  }

  /** "Add folder": the folder dialog, then a [[memory.watch]] table for it. Needs a click (grant). */
  async addWatch(grant: PresenceGrant): Promise<MemoryView | null> {
    const folder = await this.deps.chooseFolder();
    if (!folder) return null;
    const resolved = path.resolve(folder);
    const home = path.resolve(this.deps.home ?? os.homedir());
    if (this.same(resolved, home) || path.parse(resolved).root === resolved) {
      throw new MemoryError('too_wide', 'Choose a folder of documents or notes, not your whole home folder or disk.');
    }
    const policy = await this.policy();
    if (policy.watches.some((w) => this.same(w.folder, resolved))) {
      throw new MemoryError('already_watched', 'That folder is already kept in memory.');
    }
    const taken = new Set(policy.watches.map((w) => w.collection));
    const added = { written: resolved, collection: collectionFor(resolved, taken), pattern: '*', recursive: true };
    await this.write(policy.text, [...policy.watches, added], grant);
    this.deps.log.info('memory', 'the policy now keeps a folder indexed in memory (a click in the Memory screen)');
    return this.view();
  }

  /** "Stop watching": removes the folder's table. Its collection stays until the person deletes it. */
  async removeWatch(key: string, grant: PresenceGrant): Promise<MemoryView> {
    const policy = await this.policy();
    const kept = policy.watches.filter((w) => w.key !== key);
    if (kept.length === policy.watches.length) throw new MemoryError('not_watched', 'That folder is no longer watched.');
    await this.write(policy.text, kept, grant);
    this.deps.log.info('memory', 'the policy no longer keeps a folder indexed (a click in the Memory screen)');
    return this.view();
  }

  private async policy(): Promise<{ text: string; watches: PolicyWatch[] }> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.memory) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new MemoryError('policy', `Fix the policy first (Settings): ${problem}`);
    }
    return { text: answer.text ?? '', watches: answer.memory.watch };
  }

  private async write(text: string, watches: Pick<PolicyWatch, 'written' | 'collection' | 'pattern' | 'recursive'>[], grant: PresenceGrant): Promise<void> {
    const section = watches.length ? memorySection(watches) : '';
    const next = section ? withTables(text, tableNamed('memory'), section).text : withoutTables(text);
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
  }

  private same(a: string, b: string): boolean {
    const norm = (p: string): string => {
      let out = path.resolve(p);
      try {
        out = fs.realpathSync.native(out);
      } catch {
        // A folder that no longer exists compares by its path.
      }
      return (this.deps.platform ?? process.platform) === 'win32' ? out.toLowerCase() : out;
    };
    return norm(a) === norm(b);
  }
}

/** The policy without its [memory] tables (the last watched folder was removed). */
function withoutTables(text: string): string {
  const { rest } = splitTables(text, tableNamed('memory'));
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof MemoryError || error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message, ...(error instanceof EngineRequestError && error.status !== undefined ? { status: error.status } : {}) } };
    }
    throw error;
  }
}

/** The Memory screen's handlers. The two that change the policy need a click just before (presence). */
export function memoryHandlers(memory: MemoryManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const clicked = (sender: InvokeContext['sender'], what: string): PresenceGrant => {
    const grant = presence.consume(sender.id);
    if (!grant) {
      log.warn('memory', `refused to ${what}: no click or key press in the app just before`);
      throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
    }
    return grant;
  };
  return {
    memoryView: () => guard(() => memory.view()),
    memoryItems: (_: InvokeContext, request: MemoryItemsRequest) => guard(() => memory.items(request)),
    memorySearch: (_: InvokeContext, request: MemorySearch) => guard(() => memory.search(request)),
    memoryEdit: (_: InvokeContext, request: MemoryEdit) => guard(() => memory.edit(request)),
    memoryDelete: (_: InvokeContext, request: MemoryDelete) => guard(() => memory.remove(request)),
    memoryDrop: (_: InvokeContext, name: string) => guard(() => memory.drop(name)),
    memoryExport: (_: InvokeContext, name: string) => guard(() => memory.export(name)),
    memoryAddWatch: ({ sender }: InvokeContext) => guard(() => memory.addWatch(clicked(sender, 'keep a folder in memory'))),
    memoryRemoveWatch: ({ sender }: InvokeContext, key: string) =>
      guard(() => memory.removeWatch(key, clicked(sender, 'stop keeping a folder in memory'))),
  };
}
