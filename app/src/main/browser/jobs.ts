// Follows the engine's GET /v1/browser/jobs (docs/decisions/0011): one `job` event per browser.fetch
// call. It reconnects after a break or an engine restart, quickly, because a call waits for the app
// to connect for only a few seconds after the engine starts.
import { EngineRequestError, type EngineClient } from '../engine/client';
import { abortableSleep, SseParser } from '../engine/sse';
import type { RotatingLog } from '../log';
import { RenderJobSchema, type RenderJob } from './gate';

export interface JobStreamOptions {
  /** Reconnect if nothing, not even a keep-alive comment, arrives for this long (the engine sends one every 15 s). */
  idleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Codes after which this engine will never take a renderer: stop, and say so once. */
const FINAL_CODES = new Set(['unauthorized', 'forbidden']);

export class JobStream {
  private readonly controller = new AbortController();
  private readonly idleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly done: Promise<void>;

  constructor(
    private readonly client: Pick<EngineClient, 'stream'>,
    private readonly onJob: (job: RenderJob) => void,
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
          if (!connected) this.log.info('browser', 'rendering pages for the engine');
          connected = true;
        });
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof EngineRequestError && FINAL_CODES.has(error.code)) {
          this.log.warn('browser', `the engine refused the page renderer (${error.code}); browser.fetch will not render in the app`);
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
    const body = await this.client.stream('/v1/browser/jobs', {}, signal);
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
          const job = RenderJobSchema.safeParse(data);
          if (job.success) this.onJob(job.data);
          else this.log.warn('browser', 'the engine sent a page job the app does not understand; skipped');
        }
      }
    } finally {
      clearTimeout(idle);
      reader.cancel().catch(() => {});
    }
  }
}
