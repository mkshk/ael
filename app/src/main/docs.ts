// The Documents screen's main-process side (decision 0025; docs/desktop-app.md, "Documents").
//
// - Lists, creates, renames, exports and reads the history of AEL's documents through the engine's
//   /v1/documents endpoints, with the app token. Deleting a document and undoing a task's edits
//   carry the presence token, after a click or key press in the app.
// - Import reads the file the person picked in the open dialog (the engine reads it; the renderer
//   never names a path). Export asks the engine for the file's bytes and writes them where the
//   person chose in the save dialog.
// - An open editor follows the document live: DocWatches relays GET /v1/documents/{id}/live to the
//   page that opened it (Events.docsLive), reconnecting after a break; the first message of each
//   connection is the whole document, which Yjs merges. The person's edits go to the engine as Yjs
//   updates (POST /v1/documents/{id}/live).
import fs from 'node:fs';
import { z } from 'zod';
import { Events } from '../shared/channels';
import {
  DocInfoSchema,
  DocLiveMessageSchema,
  DocRunSchema,
  DocUndoneSchema,
  type DocCreate,
  type DocExport,
  type DocExported,
  type DocFormat,
  type DocInfo,
  type DocListRequest,
  type DocLiveMessage,
  type DocPresence,
  type DocRename,
  type DocRun,
  type DocUndo,
  type DocUndone,
  type DocUpdate,
} from '../shared/docs';
import type { IpcResult } from '../shared/ipc';
import { EngineRequestError } from './engine/client';
import { abortableSleep, SseParser, type SseFrame } from './engine/sse';
import type { InvokeContext, SenderLike } from './ipc';
import type { PresenceGate, PresenceGrant } from './presence';

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string>;
  presence?: PresenceGrant;
  timeoutMs?: number;
}

export interface DocsClient {
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown>;
  stream(path: string, headers: Record<string, string>, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}

export interface DocsDeps {
  client: DocsClient;
  /** The system's open dialog for a file to import; null when the person cancels. */
  chooseImportFile(): Promise<string | null>;
  /** The system's save dialog for an export; null when the person cancels. */
  chooseExportFile(suggestedName: string, format: DocFormat): Promise<string | null>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
}

// The engine's answers, in its own field names.
const EngineDoc = z.looseObject({
  id: z.string(),
  title: z.string(),
  created: z.string(),
  updated: z.string(),
  created_by: z.string(),
  size: z.number(),
});
const EnginePresence = z.looseObject({ run: z.string(), block: z.string(), label: z.string() });

export const docOf = (d: z.infer<typeof EngineDoc>): DocInfo =>
  DocInfoSchema.parse({
    id: d.id,
    title: d.title,
    created: d.created,
    updated: d.updated,
    createdBy: d.created_by === 'you' ? 'you' : 'task',
    run: d.created_by.startsWith('run:') ? d.created_by.slice(4) : null,
    size: Math.trunc(d.size),
  });

const presenceOf = (items: z.infer<typeof EnginePresence>[]): DocPresence[] =>
  items.map((p) => ({ run: p.run, block: p.block, label: p.label.slice(0, 120) }));

const at = (id: string): string => `/v1/documents/${encodeURIComponent(id)}`;

export const EXTENSIONS: Record<DocFormat, string> = { docx: 'docx', pdf: 'pdf', md: 'md', html: 'html' };

/** A file name for an export: the title, without characters file systems refuse. */
export function exportName(title: string, format: DocFormat): string {
  const base =
    title
      .normalize('NFC')
      .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+/, '')
      .slice(0, 120)
      .trim() || 'Document';
  return `${base}.${EXTENSIONS[format]}`;
}

export class DocsManager {
  constructor(private readonly deps: DocsDeps) {}

  async list(request: DocListRequest): Promise<DocInfo[]> {
    const query: Record<string, string> = { limit: '500' };
    if (request.query?.trim()) query.query = request.query.trim();
    if (request.run) query.run = request.run;
    const raw = z.looseObject({ documents: z.array(EngineDoc) }).parse(await this.deps.client.request('GET', '/v1/documents', { query }));
    return raw.documents.map(docOf);
  }

  async create(request: DocCreate): Promise<DocInfo> {
    const raw = z.looseObject({ document: EngineDoc }).parse(await this.deps.client.request('POST', '/v1/documents', { body: { title: request.title } }));
    this.deps.log.info('docs', 'created a document in the Documents screen');
    return docOf(raw.document);
  }

  async rename(request: DocRename): Promise<DocInfo> {
    const raw = z.looseObject({ document: EngineDoc }).parse(await this.deps.client.request('PATCH', at(request.id), { body: { title: request.title } }));
    return docOf(raw.document);
  }

  async remove(id: string, grant: PresenceGrant): Promise<null> {
    await this.deps.client.request('DELETE', at(id), { presence: grant });
    this.deps.log.info('docs', 'deleted a document (a click in the Documents screen)');
    return null;
  }

  /** "Import": the open dialog, then the engine reads the file into a new document. null: cancelled. */
  async import(): Promise<DocInfo | null> {
    const file = await this.deps.chooseImportFile();
    if (!file) return null;
    const raw = z
      .looseObject({ document: EngineDoc })
      .parse(await this.deps.client.request('POST', '/v1/documents/import', { body: { path: file }, timeoutMs: 180_000 }));
    this.deps.log.info('docs', 'imported a file as a document');
    return docOf(raw.document);
  }

  /** "Export": the engine makes the file; it is written where the person chose. null: cancelled. */
  async export(request: DocExport): Promise<DocExported | null> {
    const meta = z.looseObject({ document: EngineDoc }).parse(await this.deps.client.request('GET', at(request.id)));
    const file = await this.deps.chooseExportFile(exportName(meta.document.title, request.format), request.format);
    if (!file) return null;
    // A PDF is printed by the app itself (desktop jobs), which can take a while.
    const raw = z
      .looseObject({ format: z.string(), data: z.string() })
      .parse(await this.deps.client.request('POST', `${at(request.id)}/export`, { body: { format: request.format }, timeoutMs: 180_000 }));
    try {
      fs.writeFileSync(file, Buffer.from(raw.data, 'base64'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error';
      throw new EngineRequestError('write_failed', `The file could not be saved there (${code}). Choose another folder.`);
    }
    this.deps.log.info('docs', `exported a document as ${request.format}`);
    return { path: file, format: request.format };
  }

  async history(id: string): Promise<DocRun[]> {
    const raw = z.looseObject({ runs: z.array(z.looseObject({ run: z.string(), blocks: z.number(), added: z.number(), first: z.string(), last: z.string() })) });
    return raw.parse(await this.deps.client.request('GET', `${at(id)}/history`)).runs.map((r) => DocRunSchema.parse({ ...r, blocks: Math.trunc(r.blocks), added: Math.trunc(r.added) }));
  }

  async undo(request: DocUndo, grant: PresenceGrant): Promise<DocUndone> {
    const raw = z.looseObject({ undone: z.looseObject({ removed: z.number(), restored: z.number(), reinserted: z.number() }) });
    const answer = raw.parse(await this.deps.client.request('POST', `${at(request.id)}/undo`, { body: { run: request.run }, presence: grant }));
    this.deps.log.info('docs', 'undid a task\u2019s edits of a document (a click in the editor)');
    return DocUndoneSchema.parse({ removed: answer.undone.removed, restored: answer.undone.restored, reinserted: answer.undone.reinserted });
  }

  async update(request: DocUpdate): Promise<null> {
    await this.deps.client.request('POST', `${at(request.id)}/live`, { body: { update: request.update }, timeoutMs: 60_000 });
    return null;
  }
}

// ---------------------------------------------------------------- the live stream

export interface DocStreamOptions {
  /** Reconnect if nothing, not even a keep-alive comment, arrives for this long. */
  idleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Codes after which reconnecting cannot help. */
const FINAL_CODES = new Set(['not_found', 'unauthorized', 'forbidden', 'bad_request', 'no_documents']);

type Emit = (message: DocLiveMessage) => void;
type Payload = Record<string, unknown>;
// Distributive, so each kind keeps its own fields.
type Body<M> = M extends unknown ? Omit<M, 'watchId'> : never;

/** Follows one document's /live stream until it is deleted, cannot be found, or stop() is called. */
export class DocStream {
  private readonly controller = new AbortController();
  readonly done: Promise<void>;
  private readonly idleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(
    private readonly client: Pick<DocsClient, 'stream'>,
    private readonly docId: string,
    private readonly watchId: string,
    private readonly emit: Emit,
    options: DocStreamOptions = {},
  ) {
    this.idleMs = options.idleMs ?? 45_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.backoffMaxMs = options.backoffMaxMs ?? 10_000;
    this.sleep = options.sleep ?? abortableSleep;
    this.done = this.loop();
  }

  stop(): void {
    this.controller.abort();
  }

  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  private send(message: Body<DocLiveMessage>): void {
    this.emit(DocLiveMessageSchema.parse({ ...message, watchId: this.watchId }));
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      try {
        if (await this.follow(() => (failures = 0))) return;
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof EngineRequestError && FINAL_CODES.has(error.code)) {
          this.send({ kind: 'end', code: error.code });
          return;
        }
      }
      if (this.stopped) return;
      failures += 1;
      this.send({ kind: 'reconnecting' });
      const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(failures - 1, 10));
      await this.sleep(delay, this.controller.signal).catch(() => {});
    }
  }

  /** One connection. true when the stream ended for good (the document was deleted). */
  private async follow(onOpen: () => void): Promise<boolean> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, attempt.signal]);
    const body = await this.client.stream(`${at(this.docId)}/live`, {}, signal);
    onOpen();
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => attempt.abort(), this.idleMs);
    };
    armIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return false;
        armIdle();
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          if (this.handle(frame)) return true;
        }
      }
    } finally {
      clearTimeout(idle);
      reader.cancel().catch(() => {});
    }
  }

  /** true when the document was deleted. Frames the app does not understand are skipped. */
  private handle(frame: SseFrame): boolean {
    let data: Payload;
    try {
      const parsed: unknown = JSON.parse(frame.data);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
      data = parsed as Payload;
    } catch {
      return false;
    }
    const presence = (): DocPresence[] => presenceOf(z.array(EnginePresence).parse(data.presence ?? []));
    try {
      switch (frame.event) {
        case 'state':
          this.send({ kind: 'state', state: z.string().parse(data.state), presence: presence(), document: docOf(EngineDoc.parse(data.document)) });
          return false;
        case 'update': {
          const by = z.string().parse(data.by);
          this.send({ kind: 'update', update: z.string().parse(data.update), by: by === 'you' ? 'you' : 'task', run: by.startsWith('run:') ? by.slice(4) : null });
          return false;
        }
        case 'presence':
          this.send({ kind: 'presence', presence: presence() });
          return false;
        case 'meta':
          this.send({ kind: 'meta', document: docOf(EngineDoc.parse(data.document)) });
          return false;
        case 'deleted':
          this.send({ kind: 'deleted' });
          return true;
        default:
          return false;
      }
    } catch {
      return false; // a malformed frame; skipped
    }
  }
}

/**
 * The documents open in editors. Each stream belongs to the page that opened it and stops when that
 * page asks, is destroyed, or opens too many.
 */
export class DocWatches {
  private next = 1;
  private readonly streams = new Map<string, { stream: DocStream; senderId: number }>();
  private readonly watchedSenders = new Set<number>();

  constructor(
    private readonly client: Pick<DocsClient, 'stream'>,
    private readonly log: { warn(area: string, message: string): void },
    private readonly options: DocStreamOptions & { maxPerSender?: number } = {},
  ) {}

  watch(sender: SenderLike, docId: string): string {
    const watchId = `dw${this.next++}`;
    const owned = [...this.streams.entries()].filter(([, s]) => s.senderId === sender.id);
    const max = this.options.maxPerSender ?? 4;
    for (const [id] of owned.slice(0, Math.max(0, owned.length - max + 1))) this.stop(id);
    if (!this.watchedSenders.has(sender.id)) {
      this.watchedSenders.add(sender.id);
      const id = sender.id;
      sender.once('destroyed', () => {
        this.watchedSenders.delete(id);
        for (const [wid, s] of this.streams) if (s.senderId === id) this.stop(wid);
      });
    }
    const emit = (message: DocLiveMessage): void => {
      if (sender.isDestroyed()) return this.stop(watchId);
      sender.send(Events.docsLive, message);
      if (message.kind === 'end' || message.kind === 'deleted') this.streams.delete(watchId);
    };
    const stream = new DocStream(this.client, docId, watchId, emit, this.options);
    this.streams.set(watchId, { stream, senderId: sender.id });
    stream.done.catch((error: unknown) => this.log.warn('docs', `a document's live stream failed: ${String(error)}`));
    return watchId;
  }

  unwatch(sender: SenderLike, watchId: string): void {
    const entry = this.streams.get(watchId);
    if (entry && entry.senderId === sender.id) this.stop(watchId);
  }

  stopAll(): void {
    for (const id of [...this.streams.keys()]) this.stop(id);
  }

  get size(): number {
    return this.streams.size;
  }

  private stop(watchId: string): void {
    this.streams.get(watchId)?.stream.stop();
    this.streams.delete(watchId);
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message, ...(error.status !== undefined ? { status: error.status } : {}) } };
    }
    throw error;
  }
}

/** The Documents screen's handlers. Deleting and undoing need a click or key press just before. */
export function docsHandlers(docs: DocsManager, watches: DocWatches, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const clicked = (sender: InvokeContext['sender'], what: string): PresenceGrant => {
    const grant = presence.consume(sender.id);
    if (!grant) {
      log.warn('docs', `refused to ${what}: no click or key press in the app just before`);
      throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
    }
    return grant;
  };
  return {
    docsList: (_: InvokeContext, request: DocListRequest) => guard(() => docs.list(request)),
    docsCreate: (_: InvokeContext, request: DocCreate) => guard(() => docs.create(request)),
    docsRename: (_: InvokeContext, request: DocRename) => guard(() => docs.rename(request)),
    docsDelete: ({ sender }: InvokeContext, id: string) => guard(() => docs.remove(id, clicked(sender, 'delete a document'))),
    docsImport: () => guard(() => docs.import()),
    docsExport: (_: InvokeContext, request: DocExport) => guard(() => docs.export(request)),
    docsHistory: (_: InvokeContext, id: string) => guard(() => docs.history(id)),
    docsUndo: ({ sender }: InvokeContext, request: DocUndo) => guard(() => docs.undo(request, clicked(sender, 'undo a task\u2019s edits'))),
    docsUpdate: (_: InvokeContext, request: DocUpdate) => guard(() => docs.update(request)),
    docsWatch: ({ sender }: InvokeContext, id: string) => guard(() => ({ watchId: watches.watch(sender, id) })),
    docsUnwatch: ({ sender }: InvokeContext, watchId: string) => watches.unwatch(sender, watchId),
  };
}
