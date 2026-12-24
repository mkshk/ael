// Server-Sent Events from the engine (engine/docs/EVENTS.md): a parser, and RunStream, which
// follows one run's events, reconnects after a break and resumes after the last event it saw
// (`Last-Event-ID`), so the renderer gets every event once and in order.
import type { RunEvent, RunStreamMessage } from '../../shared/views';
import { EngineRequestError, type EngineClient } from './client';

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/** An incremental parser for the text/event-stream format (WHATWG HTML, section 9.2). */
export class SseParser {
  private buffer = '';
  private frame: { id?: string; event?: string; data: string[] } = { data: [] };

  /** Feeds decoded text; returns the frames it completed. Comment lines count as activity only. */
  feed(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let index: number;
    while ((index = this.buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = this.buffer.slice(0, index);
      const newline = this.buffer.startsWith('\r\n', index) ? 2 : 1;
      // A lone \r at the very end may be the first half of \r\n: wait for more.
      if (newline === 1 && this.buffer[index] === '\r' && index === this.buffer.length - 1) break;
      this.buffer = this.buffer.slice(index + newline);
      const done = this.line(line);
      if (done) frames.push(done);
    }
    return frames;
  }

  private line(line: string): SseFrame | null {
    if (line === '') {
      const { id, event, data } = this.frame;
      this.frame = { data: [] };
      if (data.length === 0 && id === undefined && event === undefined) return null;
      const frame: SseFrame = { data: data.join('\n') };
      if (id !== undefined) frame.id = id;
      if (event !== undefined) frame.event = event;
      return frame;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.frame.data.push(value);
    else if (field === 'event') this.frame.event = value;
    else if (field === 'id' && !value.includes('\0')) this.frame.id = value;
    return null;
  }
}

export interface RunStreamOptions {
  /** Reconnect if nothing, not even a keep-alive comment, arrives for this long. */
  idleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type Emit = (message: RunStreamMessage) => void;

/** Codes after which reconnecting cannot help. */
const FINAL_CODES = new Set(['not_found', 'unauthorized', 'forbidden', 'bad_request']);

/**
 * Follows `/v1/runs/{id}/events` until the engine sends `end`, the run cannot be found, or
 * stop() is called. Emits event, reconnecting and end messages.
 */
export class RunStream {
  private readonly controller = new AbortController();
  private lastId: string | undefined;
  private readonly idleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly done: Promise<void>;

  constructor(
    private readonly client: EngineClient,
    private readonly runId: string,
    private readonly watchId: string,
    private readonly emit: Emit,
    options: RunStreamOptions = {},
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

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      let ended: string | null = null;
      try {
        ended = await this.follow(() => {
          failures = 0;
        });
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof EngineRequestError && FINAL_CODES.has(error.code)) {
          this.emit({ kind: 'end', watchId: this.watchId, status: error.code });
          return;
        }
      }
      if (this.stopped) return;
      if (ended !== null) {
        this.emit({ kind: 'end', watchId: this.watchId, status: ended });
        return;
      }
      failures += 1;
      this.emit({ kind: 'reconnecting', watchId: this.watchId });
      const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(failures - 1, 10));
      await this.sleep(delay, this.controller.signal).catch(() => {});
    }
  }

  /** One connection. Returns the run's status on `end`, or null if the stream broke off. */
  private async follow(onOpen: () => void): Promise<string | null> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, attempt.signal]);
    const headers: Record<string, string> = {};
    if (this.lastId !== undefined) headers['Last-Event-ID'] = this.lastId;
    const body = await this.client.stream(`/v1/runs/${encodeURIComponent(this.runId)}/events`, headers, signal);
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
        if (done) return null;
        armIdle();
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          const ended = this.handle(frame);
          if (ended !== null) return ended;
        }
      }
    } finally {
      clearTimeout(idle);
      reader.cancel().catch(() => {});
    }
  }

  private handle(frame: SseFrame): string | null {
    let data: unknown;
    try {
      data = JSON.parse(frame.data);
    } catch {
      return null; // not an engine event; skip it
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    if (frame.event === 'end') return typeof record.status === 'string' ? record.status : 'unknown';
    if (frame.id === undefined) return null;
    this.lastId = frame.id;
    const event: RunEvent = {
      id: frame.id,
      event: typeof record.event === 'string' ? record.event : (frame.event ?? 'message'),
      data: record,
    };
    this.emit({ kind: 'event', watchId: this.watchId, event });
    return null;
  }
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}
