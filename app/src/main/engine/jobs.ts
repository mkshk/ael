// Follows one of the engine's app job streams (engine/src/ael/appjobs.py): `GET /v1/<name>/jobs`, a
// server-sent event stream with one `job` event per piece of work the engine asks the app to do
// (browser.fetch pages, decision 0011; computer use, decision 0012). It reconnects after a break or an
// engine restart, quickly, because a call waits for the app to connect for only a few seconds after the
// engine starts.
import { z } from 'zod';
import type { RotatingLog } from '../log';
import { EngineRequestError, type EngineClient } from './client';
import { abortableSleep, SseParser } from './sse';

export interface JobStreamOptions {
  /** Reconnect if nothing, not even a keep-alive comment, arrives for this long (the engine sends one every 15 s). */
  idleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface JobStreamSpec<T> {
  /** For example /v1/browser/jobs. */
  path: string;
  schema: z.ZodType<T>;
  /** The log's area, for example "browser". */
  area: string;
  /** Logged once, at the first connection. */
  connected: string;
  /** Logged when the engine refuses the app for good (the code follows in parentheses). */
  refused: string;
  /** Logged for a job that does not match the schema. */
  malformed: string;
}

/** Codes after which this engine will never take the app's work: stop, and say so once. */
const FINAL_CODES = new Set(['unauthorized', 'forbidden']);

export class EngineJobStream<T> {
  private readonly controller = new AbortController();
  private readonly idleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly done: Promise<void>;

  constructor(
    private readonly spec: JobStreamSpec<T>,
    private readonly client: Pick<EngineClient, 'stream'>,
    private readonly onJob: (job: T) => void,
    private readonly log: Pick<RotatingLog, 'info' | 'warn'>,
    options: JobStreamOptions = {},
  ) {
    this.idleMs = options.idleMs ?? 45_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 250;
    this.backoffMaxMs = options.backoffMaxMs ?? 2_000;
    this.sleep = options.sleep ?? abortableSleep;
    this.done = this.loop();
  }

  stop(): void {
    this.controller.abort();
  }

  private get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  private async loop(): Promise<void> {
    let failures = 0;
    let connected = false;
    while (!this.stopped) {
      try {
        await this.follow(() => {
          failures = 0;
          if (!connected) this.log.info(this.spec.area, this.spec.connected);
          connected = true;
        });
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof EngineRequestError && FINAL_CODES.has(error.code)) {
          this.log.warn(this.spec.area, `${this.spec.refused} (${error.code})`);
          return;
        }
      }
      if (this.stopped) return;
      failures += 1;
      const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(failures - 1, 10));
      await this.sleep(delay, this.controller.signal).catch(() => {});
    }
  }

  /** One connection, until it breaks off. */
  private async follow(onOpen: () => void): Promise<void> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, attempt.signal]);
    const body = await this.client.stream(this.spec.path, {}, signal);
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
        if (done) return;
        armIdle();
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          if (frame.event !== 'job') continue;
          let data: unknown;
          try {
            data = JSON.parse(frame.data);
          } catch {
            continue;
          }
          const job = this.spec.schema.safeParse(data);
          if (job.success) this.onJob(job.data);
          else this.log.warn(this.spec.area, this.spec.malformed);
        }
      }
    } finally {
      clearTimeout(idle);
      reader.cancel().catch(() => {});
    }
  }
}
