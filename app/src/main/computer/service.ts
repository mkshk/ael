// Computer use in the app (docs/decisions/0012): follows the engine's GET /v1/computer/jobs and does each
// job, one at a time, through the helper process (./helper.ts), for runs whose session the person approved
// (./sessions.ts).
//
// - Every job of a run without an active session is refused (no_session, expired, stopped).
// - The scope the engine sends is narrowed to the apps the person approved for the session: the engine
//   cannot widen it. The helper checks the scope again at the moment it acts.
// - No screenshot while AEL itself, a denied app or an app outside the grant has the keyboard.
// - While an action runs, and for a moment after, clicks and key presses in the app's window do not count
//   as the person's presence (../presence.ts): an injected click must never approve anything.
// - Every action goes into the computer log (logs/computer.log): run, action, app, element and result,
//   but not the text typed.
import type { EngineClient } from '../engine/client';
import { EngineJobStream, type JobStreamOptions } from '../engine/jobs';
import type { RotatingLog } from '../log';
import { HelperError, type HandsHelper, type HelperAnswer } from './helper';
import { checkScope, ComputerJobSchema, ERROR_CODES, HelperTargetSchema, imageSize, type ComputerJob, type JobError, type Scope } from './protocol';
import type { SessionStore } from './sessions';
import type { Frame, ShotStore } from './shots';

/** The engine refuses a scaled screenshot over 4,000,000 base64 characters. */
const MAX_IMAGE_CHARS = 3_900_000;
const TREE_LIMIT = 400;

export interface ComputerServiceDeps {
  client: Pick<EngineClient, 'request' | 'stream'>;
  helper: Pick<HandsHelper, 'request' | 'start' | 'stop' | 'hello' | 'startError'>;
  sessions: SessionStore;
  grab: () => Promise<Frame>;
  shots: Pick<ShotStore, 'save'>;
  presence: { hold: () => () => void };
  log: Pick<RotatingLog, 'info' | 'warn'>;
  actions: Pick<RotatingLog, 'info'>;
  streamOptions?: JobStreamOptions;
}

type Answer = Record<string, unknown>;

function fail(code: string, message: string): { error: JobError } {
  return { error: { code: ERROR_CODES.has(code) ? code : 'failed', message: message.slice(0, 300) } };
}

function fromHelper(answer: HelperAnswer): { error: JobError } | null {
  return answer.ok ? null : fail(answer.code, answer.error);
}

/** The engine's scope, narrowed to the apps the session was approved for. */
export function narrow(scope: Scope, approved: readonly string[]): Scope {
  const ok = approved.map((a) => a.toLowerCase());
  if (ok.includes('*')) return scope;
  const apps = scope.apps.filter((a) => a !== '*' && ok.includes(a.toLowerCase()));
  return { ...scope, apps: scope.apps.includes('*') ? [...ok] : apps };
}

export class ComputerService {
  private stream: EngineJobStream<ComputerJob> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ComputerServiceDeps) {}

  start(): void {
    this.stream ??= new EngineJobStream(
      {
        path: '/v1/computer/jobs',
        schema: ComputerJobSchema,
        area: 'computer',
        connected: 'taking computer-use jobs from the engine',
        refused: 'the engine refused computer use',
        malformed: 'the engine sent a computer-use job the app does not understand; skipped',
      },
      this.deps.client,
      (job) => this.enqueue(job),
      this.deps.log,
      this.deps.streamOptions,
    );
  }

  stop(): void {
    this.stream?.stop();
    this.stream = null;
    this.deps.helper.stop('stopped', 'the app stopped computer use');
  }

  /** Jobs run one at a time, in order: two actions never overlap. */
  enqueue(job: ComputerJob): Promise<void> {
    const next = this.queue.then(() => this.process(job));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async process(job: ComputerJob): Promise<void> {
    let answer: Answer | null;
    try {
      answer = await this.run(job);
    } catch (error) {
      answer = error instanceof HelperError ? { error: error.toJob() } : fail('failed', error instanceof Error ? error.message : String(error));
    }
    if (answer === null) return;
    try {
      await this.deps.client.request('POST', `/v1/computer/jobs/${encodeURIComponent(job.id)}`, { body: answer });
    } catch (error) {
      this.deps.log.warn('computer', `could not answer a ${job.op} job: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One job's answer; null for `end`, which needs none. */
  async run(job: ComputerJob): Promise<Answer | null> {
    if (job.op === 'end') {
      if (this.deps.sessions.end(job.run_id, 'ended')) this.deps.log.info('computer', `session of run ${job.run_id} ended with the run`);
      return null;
    }
    const state = this.deps.sessions.state(job.run_id);
    if (state.state !== 'active') {
      const code = state.state === 'none' || state.state === 'ended' ? 'no_session' : state.state;
      const message =
        code === 'expired' ? 'the computer-use session reached its time limit' : code === 'stopped' ? 'the person pressed Stop' : 'this run has no computer-use session in the app';
      return fail(code, message);
    }
    const scope = narrow(job.scope, state.session.apps);
    if (job.op === 'target') return this.target(job.x, job.y);
    if (job.op === 'observe') return this.observe(job, scope);
    return this.act(job, scope);
  }

  private async target(x: number | null, y: number | null): Promise<Answer> {
    const fields = x === null || y === null ? {} : { x, y };
    const answer = await this.deps.helper.request('target', fields);
    const error = fromHelper(answer);
    if (error) return error;
    const target = HelperTargetSchema.safeParse(answer);
    if (!target.success) return fail('failed', 'the helper sent a target the app does not understand');
    const { ok: _ok, id: _id, ms: _ms, ...rest } = target.data as Record<string, unknown>;
    return rest;
  }

  private async observe(job: Extract<ComputerJob, { op: 'observe' }>, scope: Scope): Promise<Answer> {
    const sized = await this.deps.helper.request('size');
    if (!sized.ok) return fail(sized.code, sized.error);
    const screen = { width: Number(sized.width), height: Number(sized.height) };
    if (!(screen.width > 0 && screen.height > 0)) return fail('failed', 'the helper did not say how large the screen is');
    const focusAnswer = await this.target(null, null);
    if ('error' in focusAnswer) return focusAnswer;
    const focus = HelperTargetSchema.parse(focusAnswer);
    const refused: JobError | null = focus.protected ? { code: 'protected', message: "AEL's own window has the keyboard" } : checkScope(focus, scope);
    const out: Answer = { screen, focus: focusAnswer, elements: [] };
    if (refused) {
      // Show none of it, and take no screenshot.
      out.note = refused.message;
      return out;
    }
    if (job.tree) {
      const tree = await this.deps.helper.request('tree', { limit: TREE_LIMIT, scope });
      if (!tree.ok) return fail(tree.code, tree.error);
      out.elements = Array.isArray(tree.elements) ? tree.elements : [];
      if (typeof tree.note === 'string') out.note = tree.note;
      if (tree.refused) return out; // the helper found the window out of scope: no screenshot either
    }
    const frame = await this.deps.grab();
    const aspect = (w: number, h: number): number => w / h;
    if (Math.abs(aspect(frame.width, frame.height) - aspect(screen.width, screen.height)) > 0.02) {
      // The helper's screen spans more displays than the screenshot: points would land in the wrong place.
      const note = 'AEL sees one display for now, and this desktop spans more than one';
      if (job.image) return fail('unsupported', note);
      out.note = out.note ? `${String(out.note)}; ${note}` : note;
      return out;
    }
    out.shot = { id: this.deps.shots.save(frame, screen, job.run_id) };
    if (job.image) {
      let size = imageSize(frame.width, frame.height, job.image.longest, job.image.grid);
      let data = frame.jpeg(size.width, size.height, 80).toString('base64');
      if (data.length > MAX_IMAGE_CHARS) {
        size = imageSize(frame.width, frame.height, Math.floor(job.image.longest * 0.7), job.image.grid);
        data = frame.jpeg(size.width, size.height, 60).toString('base64');
      }
      if (data.length > MAX_IMAGE_CHARS) return fail('failed', 'the screenshot is too large to send');
      out.image = { data, width: size.width, height: size.height };
    }
    return out;
  }

  private async act(job: Extract<ComputerJob, { op: 'act' }>, scope: Scope): Promise<Answer> {
    const release = this.deps.presence.hold();
    let answer: HelperAnswer;
    try {
      answer = await this.deps.helper.request('act', { ...job.action, expect: job.expect ?? null, scope });
    } finally {
      release();
    }
    const target = answer.ok ? HelperTargetSchema.safeParse(answer.target) : null;
    const app = target?.success ? (target.data.name ?? target.data.app ?? 'an unknown app') : 'an unknown app';
    const detail = job.action.action === 'type' ? ` (${job.action.text.length} characters)` : job.action.action === 'key' ? ` ${job.action.keys.join('+')}` : '';
    this.deps.actions.info('computer', `run ${job.run_id}: ${job.action.action}${detail} in ${app}: ${answer.ok ? 'done' : `refused (${answer.code}: ${answer.error})`}`);
    const error = fromHelper(answer);
    if (error) return error;
    return { target: target?.success ? target.data : null };
  }
}
