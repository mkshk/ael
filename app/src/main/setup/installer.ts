// Runs setup's steps in order, with progress, pause, resume and cancel.
//
// Every step can run again safely: it first checks whether its work is already done, and says
// "skipped" if so. That is what makes resuming (after Pause, a failure or a crash) and running
// setup a second time cheap: nothing finished is downloaded or built twice.
//
// Pause aborts the current step and keeps its partial work (a part file, Ollama's partial
// blobs); Resume runs that step again from the top, which picks the partial work up. Cancel
// does the same and ends the run.
import type { InstallStatus, Progress, Step } from '../../shared/setup';

export interface StepReport {
  detail?: string;
  bytesDone?: number;
  bytesTotal?: number;
}

export interface StepContext {
  signal: AbortSignal;
  report(update: StepReport): void;
}

export interface StepDef {
  id: string;
  label: string;
  /** 'skipped' when the work was already done. */
  run(context: StepContext): Promise<'done' | 'skipped'>;
}

/** Thrown by a step that stopped because its signal was aborted. */
export class Aborted extends Error {
  override name = 'Aborted';
}

export function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof Aborted) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'aborted';
}

interface Live extends Step {
  samples: Array<[number, number]>;
}

export class Installer {
  private defs: StepDef[] = [];
  private steps: Live[] = [];
  private statusValue: InstallStatus = 'idle';
  private errorValue: { code: string; message: string } | undefined;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private stopAs: 'paused' | 'cancelled' | null = null;

  constructor(
    private readonly emit: (progress: Progress) => void,
    private readonly now: () => number = Date.now,
    /** Runs once every step has finished, before the run reports done. Its errors are ignored. */
    private readonly onDone?: () => Promise<void>,
  ) {}

  get status(): InstallStatus {
    return this.statusValue;
  }

  get busy(): boolean {
    return this.running !== null;
  }

  progress(): Progress {
    const out: Progress = {
      status: this.statusValue,
      steps: this.steps.map(({ samples: _samples, ...step }) => ({ ...step })),
    };
    if (this.errorValue) out.error = { ...this.errorValue };
    return out;
  }

  /** Replaces the steps; only while nothing runs. */
  load(defs: StepDef[]): void {
    if (this.running) throw new Error('setup is already running');
    this.defs = defs;
    this.steps = defs.map((d) => ({ id: d.id, label: d.label, state: 'pending', samples: [] }));
    this.statusValue = 'idle';
    this.errorValue = undefined;
    this.publish();
  }

  /** Runs the steps that are not finished yet. Resolves when the run ends, however it ends. */
  start(): Promise<void> {
    if (this.running) return this.running;
    this.stopAs = null;
    this.errorValue = undefined;
    this.statusValue = 'running';
    for (const step of this.steps) if (step.state === 'paused' || step.state === 'failed') step.state = 'pending';
    this.publish();
    this.running = this.loop().finally(() => {
      this.running = null;
      this.controller = null;
      this.publish();
    });
    return this.running;
  }

  pause(): void {
    this.stop('paused');
  }

  cancel(): void {
    if (!this.running && (this.statusValue === 'paused' || this.statusValue === 'failed')) {
      this.statusValue = 'cancelled';
      this.publish();
      return;
    }
    this.stop('cancelled');
  }

  private stop(as: 'paused' | 'cancelled'): void {
    if (!this.running) return;
    this.stopAs = as;
    if (as === 'paused') this.statusValue = 'pausing';
    this.publish();
    this.controller?.abort();
  }

  private async loop(): Promise<void> {
    for (let i = 0; i < this.defs.length; i++) {
      const def = this.defs[i] as StepDef;
      const step = this.steps[i] as Live;
      if (step.state === 'done' || step.state === 'skipped') continue;
      if (this.stopAs) return this.finishStopped(step);
      const controller = new AbortController();
      this.controller = controller;
      step.state = 'running';
      delete step.detail;
      step.samples = [];
      this.publish();
      try {
        const outcome = await def.run({
          signal: controller.signal,
          report: (update) => this.report(step, update),
        });
        step.state = outcome;
        delete step.rate;
        if (step.bytesTotal !== undefined) step.bytesDone = step.bytesTotal;
        this.publish();
      } catch (error) {
        if (isAbort(error, controller.signal) && this.stopAs) return this.finishStopped(step);
        step.state = 'failed';
        delete step.rate;
        const message = error instanceof Error ? error.message : String(error);
        const code = typeof (error as { code?: unknown }).code === 'string' ? String((error as { code: string }).code) : 'failed';
        this.errorValue = { code, message };
        this.statusValue = 'failed';
        return;
      }
    }
    await this.onDone?.().catch(() => undefined);
    this.statusValue = 'done';
  }

  private finishStopped(step: Live): void {
    if (step.state === 'running') step.state = 'paused';
    delete step.rate;
    this.statusValue = this.stopAs === 'cancelled' ? 'cancelled' : 'paused';
  }

  private report(step: Live, update: StepReport): void {
    if (update.detail !== undefined) step.detail = update.detail;
    if (update.bytesTotal !== undefined) step.bytesTotal = update.bytesTotal;
    if (update.bytesDone !== undefined) {
      step.bytesDone = update.bytesDone;
      const t = this.now();
      step.samples.push([t, update.bytesDone]);
      while (step.samples.length > 2 && t - (step.samples[0] as [number, number])[0] > 5_000) step.samples.shift();
      const [t0, b0] = step.samples[0] as [number, number];
      if (t - t0 >= 500) step.rate = Math.max(0, ((update.bytesDone - b0) * 1000) / (t - t0));
    }
    this.publish();
  }

  private lastEmit = 0;
  private pending: NodeJS.Timeout | null = null;

  /** Sends progress, at most about five times a second while bytes flow. */
  private publish(): void {
    const t = this.now();
    const send = (): void => {
      this.pending = null;
      this.lastEmit = this.now();
      this.emit(this.progress());
    };
    const flowing = this.steps.some((s) => s.state === 'running') && this.statusValue === 'running';
    if (!flowing || t - this.lastEmit >= 200) {
      if (this.pending) clearTimeout(this.pending);
      send();
    } else if (!this.pending) {
      this.pending = setTimeout(send, 200);
      this.pending.unref?.();
    }
  }
}
