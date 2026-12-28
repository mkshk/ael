// One document open in the editor, kept in step with the engine (decision 0025).
//
// The engine holds the document as a Yjs document; this is the editor's copy. The first message of the
// live stream is the whole document, later ones are edits (the person's own come back too: Yjs applies an
// update once, so an echo changes nothing). The person's edits are Yjs updates, sent in small batches.
// After a reconnect the whole document arrives again: what the engine lacks (edits made while the
// stream was down) is worked out from it and sent.
import * as Y from 'yjs';
import type { DocInfo, DocLiveMessage, DocPresence, DocUpdate } from '../../../shared/docs';
import type { IpcResult } from '../../../shared/ipc';

/** The origin of updates that came from the engine: they are not sent back. */
export const REMOTE = 'ael-engine';

export interface LiveApi {
  watch(id: string): Promise<IpcResult<{ watchId: string }>>;
  unwatch(watchId: string): Promise<void>;
  onLive(listener: (message: DocLiveMessage) => void): () => void;
  update(request: DocUpdate): Promise<IpcResult<null>>;
}

export type LiveStatus = 'connecting' | 'ready' | 'reconnecting' | 'deleted' | 'ended';

export interface LiveState {
  status: LiveStatus;
  document: DocInfo | null;
  presence: DocPresence[];
  /** Why the last edit could not be sent (it is sent again), or why the stream ended. */
  error: string | null;
  /** When a task last changed the document, for "AEL is writing": performance.now(), which a clock change cannot move. */
  taskEditAt: number | null;
}

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** An update that changes nothing (Yjs encodes "no structs, empty delete set" as two zero bytes). */
const isEmpty = (update: Uint8Array): boolean => update.length <= 2 && update.every((b) => b === 0);

export class LiveDoc {
  readonly ydoc = new Y.Doc();
  private watchId: string | null = null;
  private early: DocLiveMessage[] = [];
  private unsubscribe: (() => void) | null = null;
  private pending: Uint8Array[] = [];
  private sending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private hadState = false;
  private readonly listeners = new Set<() => void>();
  state: LiveState = { status: 'connecting', document: null, presence: [], error: null, taskEditAt: null };

  constructor(
    private readonly api: LiveApi,
    readonly id: string,
    private readonly options: { flushMs?: number; retryMs?: number } = {},
  ) {
    this.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE && !this.closed) this.queue(update);
    });
  }

  /** The editor's shared root: the first child of the "doc" fragment (decision 0025's layout). */
  get root(): Y.XmlText | null {
    const first = this.ydoc.getXmlFragment('doc').get(0);
    return first instanceof Y.XmlText ? first : null;
  }

  get comments(): Y.Map<unknown> {
    return this.ydoc.getMap('comments');
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async open(): Promise<void> {
    // Messages can arrive before watch() answers with the id; they wait here until it does.
    this.unsubscribe = this.api.onLive((message) => {
      if (this.watchId === null) {
        if (this.early.length < 1000) this.early.push(message);
      } else if (message.watchId === this.watchId) this.handle(message);
    });
    const answer = await this.api.watch(this.id);
    if (!answer.ok) {
      this.set({ status: 'ended', error: answer.error.message });
      return;
    }
    if (this.closed) {
      void this.api.unwatch(answer.value.watchId);
      return;
    }
    this.watchId = answer.value.watchId;
    for (const message of this.early.splice(0)) if (message.watchId === this.watchId) this.handle(message);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe?.();
    if (this.watchId) void this.api.unwatch(this.watchId);
    if (this.timer) clearTimeout(this.timer);
    // What the person typed last still goes to the engine.
    if (this.pending.length && !this.sending) await this.flush(true);
    this.ydoc.destroy();
  }

  private set(change: Partial<LiveState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  handle(message: DocLiveMessage): void {
    switch (message.kind) {
      case 'state': {
        const state = fromBase64(message.state);
        Y.applyUpdate(this.ydoc, state, REMOTE);
        if (this.hadState) {
          // A reconnect: send what the engine does not have yet, now rather than at the next retry.
          const missing = Y.encodeStateAsUpdate(this.ydoc, Y.encodeStateVectorFromUpdate(state));
          if (!isEmpty(missing)) this.pending.push(missing);
          if (this.pending.length && !this.sending) {
            if (this.timer) clearTimeout(this.timer);
            void this.flush();
          }
        }
        this.hadState = true;
        this.set({ status: 'ready', document: message.document, presence: message.presence });
        return;
      }
      case 'update':
        Y.applyUpdate(this.ydoc, fromBase64(message.update), REMOTE);
        if (message.by === 'task') this.set({ taskEditAt: performance.now() });
        return;
      case 'presence':
        this.set({ presence: message.presence });
        return;
      case 'meta':
        this.set({ document: message.document });
        return;
      case 'deleted':
        this.set({ status: 'deleted', presence: [] });
        return;
      case 'reconnecting':
        this.set({ status: 'reconnecting' });
        return;
      case 'end':
        this.set({ status: 'ended', error: message.code, presence: [] });
        return;
    }
  }

  private queue(update: Uint8Array): void {
    this.pending.push(update);
    if (this.timer === null && !this.sending) this.timer = setTimeout(() => void this.flush(), this.options.flushMs ?? 60);
  }

  private async flush(last = false): Promise<void> {
    this.timer = null;
    if (this.sending || !this.pending.length) return;
    this.sending = true;
    try {
      while (this.pending.length) {
        const merged = this.pending.length === 1 ? this.pending[0]! : Y.mergeUpdates(this.pending);
        this.pending = [];
        const answer = await this.api.update({ id: this.id, update: toBase64(merged) });
        if (answer.ok) {
          if (this.state.error) this.set({ error: null });
          continue;
        }
        // Kept, and sent again in a moment (the engine may be restarting).
        this.pending.unshift(merged);
        this.set({ error: answer.error.message });
        if (!last && !this.closed) this.timer = setTimeout(() => void this.flush(), this.options.retryMs ?? 2_000);
        return;
      }
    } finally {
      this.sending = false;
    }
    if (this.pending.length && !this.closed && this.timer === null) this.timer = setTimeout(() => void this.flush(), this.options.flushMs ?? 60);
  }
}
