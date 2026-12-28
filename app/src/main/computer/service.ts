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
// - The clipboard needs no session (the engine asks the person for each read and write, decision 0024), but
//   not after Stop; a read is refused when a password manager marked what is on it as secret.
import type { EngineClient } from '../engine/client';
import { EngineJobStream, type JobStreamOptions } from '../engine/jobs';
import type { RotatingLog } from '../log';
import { HelperError, type HandsHelper, type HelperAnswer } from './helper';
import { checkScope, ComputerJobSchema, displayAt, displaysOf, ERROR_CODES, HelperTargetSchema, imageSize, MAX_CLIPBOARD, type ComputerJob, type HelperDisplay, type JobError, type Scope } from './protocol';
import type { SessionStore } from './sessions';
import type { Frame, ShotStore } from './shots';

/** The engine refuses a scaled screenshot over 4,000,000 base64 characters. */
const MAX_IMAGE_CHARS = 3_900_000;
const TREE_LIMIT = 400;
/** Wayland: the person answers the desktop's dialog and clicks the window they shared (ael.hands.wayland). */
const BEGIN_TIMEOUT_MS = 330_000;
const FRAME_TIMEOUT_MS = 20_000;

export interface ComputerServiceDeps {
  client: Pick<EngineClient, 'request' | 'stream'>;
  helper: Pick<HandsHelper, 'request' | 'start' | 'stop' | 'hello' | 'startError'>;
  sessions: SessionStore;
  /** A screenshot of one display (helper coordinates); `all` are every display, for a capture that spans them. */
  grab: (display: HelperDisplay, all: readonly HelperDisplay[]) => Promise<Frame>;
  /** A PNG as a frame (Wayland: the helper sends the shared window's picture); null when it is not one. */
  decode?: (png: Buffer) => Frame | null;
  /** The desktop stopped sharing the window (Wayland, its own indicator): Stop, as if the person pressed it. */
  onDesktopStop?: () => void;
  shots: Pick<ShotStore, 'save'>;
  presence: { hold: () => () => void };
  log: Pick<RotatingLog, 'info' | 'warn'>;
  actions: Pick<RotatingLog, 'info'>;
  clipboard: Clipboard;
  streamOptions?: JobStreamOptions;
}

/** Electron's clipboard (its promise API, Electron 45), as much as the service needs. */
export interface Clipboard {
  readText: () => Promise<string>;
  writeText: (text: string) => Promise<void>;
  has: (mimetype: string) => Promise<boolean>;
}

/**
 * The formats password managers add to mark what they copied as secret: macOS's (nspasteboard.org), KDE's, and
 * Windows' (kept out of clipboard monitors). Electron names a raw OS format through its osclipboard type.
 */
export const CONCEALED_FORMATS = ['org.nspasteboard.ConcealedType', 'x-kde-passwordManagerHint', 'ExcludeClipboardContentFromMonitorProcessing'];

/** Whether a password manager marked the clipboard's content as secret. */
export async function concealed(clipboard: Pick<Clipboard, 'has'>): Promise<boolean> {
  for (const format of CONCEALED_FORMATS) {
    try {
      if (await clipboard.has(`electron application/osclipboard;format="${format}"`)) return true;
    } catch {
      // not a format this platform can name
    }
  }
  return false;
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
    if (job.op === 'clipboard') {
      if (state.state === 'stopped') return fail('stopped', 'the person pressed Stop');
      return this.clipboard(job);
    }
    if (state.state !== 'active') {
      const code = state.state === 'none' || state.state === 'ended' ? 'no_session' : state.state;
      const message =
        code === 'expired' ? 'the computer-use session reached its time limit' : code === 'stopped' ? 'the person pressed Stop' : 'this run has no computer-use session in the app';
      return fail(code, message);
    }
    const scope = narrow(job.scope, state.session.apps);
    const begun = await this.begin();
    if (begun) return begun;
    if (job.op === 'target') return this.target(job.x, job.y);
    if (job.op === 'observe') return this.observe(job, scope);
    if (job.op === 'apps') {
      const answer = await this.ask('apps', { query: job.query }, 90_000);
      if (!answer.ok) return fail(answer.code, answer.error);
      return { apps: Array.isArray(answer.apps) ? answer.apps.slice(0, 20) : [] };
    }
    return this.act(job, scope);
  }

  private async clipboard(job: Extract<ComputerJob, { op: 'clipboard' }>): Promise<Answer> {
    if (job.action === 'write') {
      if (!job.text) return fail('bad_request', 'a clipboard write needs text');
      await this.deps.clipboard.writeText(job.text);
      this.deps.actions.info('computer', `run ${job.run_id}: clipboard written (${job.text.length} characters)`);
      return { ok: true };
    }
    if (await concealed(this.deps.clipboard)) {
      this.deps.actions.info('computer', `run ${job.run_id}: clipboard read refused: a password manager marked it as secret`);
      return fail('password', 'a password manager marked what is on the clipboard as secret, and AEL never reads one');
    }
    const text = await this.deps.clipboard.readText();
    this.deps.actions.info('computer', `run ${job.run_id}: clipboard read (${text.length} characters)`);
    return { text: text.slice(0, MAX_CLIPBOARD), truncated: text.length > MAX_CLIPBOARD };
  }

  /** A helper request. A Wayland session the desktop closed (its own Stop) stops computer use in the app too. */
  private async ask(op: string, fields: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperAnswer> {
    const answer = await this.deps.helper.request(op, fields, timeoutMs);
    if (!answer.ok && answer.code === 'stopped' && this.deps.helper.hello?.portal) this.deps.onDesktopStop?.();
    return answer;
  }

  /**
   * Wayland: the desktop asks the person to share one window, once per helper run; the helper keeps the
   * session and answers again at once. Nothing to do elsewhere. Null when there is nothing to report.
   */
  private async begin(): Promise<Answer | null> {
    const hello = await this.deps.helper.start();
    if (!hello.portal) return null;
    const answer = await this.ask('begin', {}, BEGIN_TIMEOUT_MS);
    return answer.ok ? null : fail(answer.code, answer.error);
  }

  private async target(x: number | null, y: number | null): Promise<Answer> {
    const fields = x === null || y === null ? {} : { x, y };
    const answer = await this.ask('target', fields);
    const error = fromHelper(answer);
    if (error) return error;
    const target = HelperTargetSchema.safeParse(answer);
    if (!target.success) return fail('failed', 'the helper sent a target the app does not understand');
    const { ok: _ok, id: _id, ms: _ms, ...rest } = target.data as Record<string, unknown>;
    return rest;
  }

  private async observe(job: Extract<ComputerJob, { op: 'observe' }>, scope: Scope): Promise<Answer> {
    const sized = await this.ask('size');
    if (!sized.ok) return fail(sized.code, sized.error);
    const displays = displaysOf(sized);
    if (displays.length === 0) return fail('failed', 'the helper did not say how large the screen is');
    const focusAnswer = await this.target(null, null);
    if ('error' in focusAnswer) return focusAnswer;
    const focus = HelperTargetSchema.parse(focusAnswer);
    // The display asked for, else the one with the focused element, else the primary one.
    let display: HelperDisplay | undefined;
    if (job.display) {
      display = displays.find((d) => d.id === job.display);
      if (!display) return fail('bad_request', `there is no display ${job.display}: this computer has ${displays.length}`);
    } else {
      const box = focus.focus.element?.box;
      const centre = Array.isArray(box) && box.length === 4 ? { x: Number(box[0]) + Number(box[2]) / 2, y: Number(box[1]) + Number(box[3]) / 2 } : null;
      display = displayAt(displays, centre && Number.isFinite(centre.x) && Number.isFinite(centre.y) ? centre : null);
    }
    if (!display) return fail('failed', 'the helper did not say how large the screen is');
    const screen = { width: display.width, height: display.height, x: display.x, y: display.y, display: display.id };
    const refused: JobError | null = focus.protected ? { code: 'protected', message: "AEL's own window has the keyboard" } : checkScope(focus, scope);
    const out: Answer = { screen, displays, focus: focusAnswer, elements: [] };
    if (refused) {
      // Show none of it, and take no screenshot.
      out.note = refused.message;
      return out;
    }
    if (job.tree) {
      const tree = await this.ask('tree', { limit: TREE_LIMIT, scope });
      if (!tree.ok) return fail(tree.code, tree.error);
      out.elements = Array.isArray(tree.elements) ? tree.elements : [];
      if (typeof tree.note === 'string') out.note = tree.note;
      if (tree.refused) return out; // the helper found the window out of scope: no screenshot either
    }
    let frame: Frame;
    if (this.deps.helper.hello?.portal) {
      // Wayland: the shared window's own picture, from the helper; never a capture of the whole screen
      const got = await this.ask('frame', {}, FRAME_TIMEOUT_MS);
      if (!got.ok) return fail(got.code, got.error);
      const decoded = typeof got.png === 'string' && this.deps.decode ? this.deps.decode(Buffer.from(got.png, 'base64')) : null;
      if (!decoded) return fail('failed', 'the picture of the shared window could not be read');
      frame = decoded;
    } else {
      frame = await this.deps.grab(display, displays);
    }
    const aspect = (w: number, h: number): number => w / h;
    if (Math.abs(aspect(frame.width, frame.height) - aspect(screen.width, screen.height)) > 0.02) {
      // The screenshot is not of this display: points found on it would land in the wrong place.
      const note = `AEL could not take a screenshot of display ${display.id} alone`;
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
      // an app the helper starts may take seconds to show its window
      answer = await this.ask('act', { ...job.action, expect: job.expect ?? null, scope }, job.action.action === 'open' ? 45_000 : undefined);
    } finally {
      release();
    }
    const target = answer.ok ? HelperTargetSchema.safeParse(answer.target) : null;
    const app = target?.success ? (target.data.name ?? target.data.app ?? 'an unknown app') : 'an unknown app';
    const detail = job.action.action === 'type' ? ` (${job.action.text.length} characters)` : job.action.action === 'key' ? ` ${job.action.keys.join('+')}` : '';
    if (job.action.action === 'open') {
      const opened = answer.ok && answer.app && typeof answer.app === 'object' ? String((answer.app as { name?: unknown }).name ?? job.action.app) : job.action.app;
      this.deps.actions.info('computer', `run ${job.run_id}: open ${opened}: ${answer.ok ? String(answer.how ?? 'done') : `refused (${answer.code}: ${answer.error})`}`);
      if (!answer.ok) return fail(answer.code, answer.error);
      return { how: answer.how ?? null, note: answer.note ?? null, app: answer.app ?? null, target: target?.success ? target.data : null };
    }
    this.deps.actions.info('computer', `run ${job.run_id}: ${job.action.action}${detail} in ${app}: ${answer.ok ? 'done' : `refused (${answer.code}: ${answer.error})`}`);
    const error = fromHelper(answer);
    if (error) return error;
    return { target: target?.success ? target.data : null };
  }
}
