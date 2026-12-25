// Renders browser.fetch pages in the app's own Chromium, for the engine (docs/decisions/0011).
//
// - Jobs come from the engine's GET /v1/browser/jobs (./jobs.ts); the page goes back with
//   POST /v1/browser/jobs/{id}. One page at a time, in an offscreen WebContentsView that is in no window.
// - The view has its own in-memory session ("ael-render"), cleared before and after each page. Every request
//   of that session goes through ./gate.ts, which asks the engine's Gate, so the rules are those of web.fetch.
//   That covers cross-origin frames, workers and redirects, which a CDP hook on the page would miss.
// - The app's own hardening still applies (security.ts): permissions and downloads refused, no new windows,
//   no <webview>. This session's request hook replaces the app's (app origins only): a session keeps one
//   listener per webRequest event, the last one set. hardenWebContents lets the view navigate to http(s)
//   through allowsNavigation(); the gate decides each navigation.
// - Every document gets `Content-Security-Policy: sandbox allow-scripts allow-same-origin`: without
//   allow-modals, print(), alert() and confirm() do nothing (print() would open the system print dialog),
//   and frames inherit the flags. Dialogs are also off in webPreferences.
// - Service workers are refused, WebRTC sends no UDP outside a proxy, audio is muted, client certificates
//   are never offered, and the text is read in an isolated world, where the page cannot redefine innerText.
import type { Session, WebContents, WebContentsView, WebContentsViewConstructorOptions } from 'electron';
import { z } from 'zod';
import { EngineRequestError, type EngineClient } from '../engine/client';
import type { RotatingLog } from '../log';
import { fitText, MAX_TEXT_BYTES, PageGate, type RenderAnswer, type RenderJob } from './gate';
import { JobStream } from './jobs';

/** In memory: no "persist:" prefix. */
export const RENDER_PARTITION = 'ael-render';
const SANDBOX = 'sandbox allow-scripts allow-same-origin';
/** An isolated world of our own: 0 is the page's, 999 Electron's preload world. */
const WORLD = 1307;
const READ_PAGE = '({ title: document.title, text: document.body ? document.body.innerText : "" })';
const IDLE_MS = 500;
const READ_TIMEOUT_MS = 10_000;

const GateAnswerSchema = z.object({ allow: z.boolean(), reason: z.string().optional() });
const PageSchema = z.object({ title: z.string(), text: z.string() });

export interface PageRendererDeps {
  client: Pick<EngineClient, 'request' | 'stream'>;
  log: RotatingLog;
  fromPartition: (partition: string) => Session;
  createView: (options: WebContentsViewConstructorOptions) => WebContentsView;
}

interface Current {
  job: RenderJob;
  gate: PageGate;
  contents: WebContents | null;
  inflight: Set<number>;
}

export class PageRenderer {
  private stream: JobStream | null = null;
  private queue: Promise<void> = Promise.resolve();
  private session: Session | null = null;
  private current: Current | null = null;
  /** Every view this renderer made, for the app's render-process-gone log. */
  private readonly made = new WeakSet<WebContents>();

  constructor(private readonly deps: PageRendererDeps) {}

  /** Follows the engine's jobs until stop(); reconnects when the engine restarts. */
  start(): void {
    this.stream ??= new JobStream(this.deps.client, (job) => this.enqueue(job), this.deps.log);
  }

  stop(): void {
    this.stream?.stop();
    this.stream = null;
  }

  /** For hardenWebContents: the page being rendered may navigate over http(s); the gate decides. */
  allowsNavigation(contents: WebContents, url: string): boolean {
    return this.current?.contents === contents && /^https?:/i.test(url);
  }

  /** Whether these contents are a page this renderer made (a timed-out page's renderer is stopped on purpose). */
  owns(contents: WebContents): boolean {
    return this.made.has(contents);
  }

  /** Whether these contents are the page being rendered (app.on('select-client-certificate') offers it none). */
  renders(contents: WebContents | null): boolean {
    return contents !== null && this.current?.contents === contents;
  }

  private enqueue(job: RenderJob): void {
    this.queue = this.queue
      .then(() => this.run(job))
      .catch((error: unknown) => this.deps.log.warn('browser', `a page job failed: ${String(error)}`));
  }

  private async run(job: RenderJob): Promise<void> {
    const started = Date.now();
    const answer = await this.render(job);
    try {
      await this.deps.client.request('POST', `/v1/browser/jobs/${encodeURIComponent(job.id)}`, { body: answer, timeoutMs: 30_000 });
    } catch (error) {
      const code = error instanceof EngineRequestError ? error.code : 'error';
      this.deps.log.warn('browser', `could not send a page back to the engine (${code})`);
      return;
    }
    // Only the outcome and the time: the URL may hold personal data.
    const outcome = 'error' in answer ? answer.error.code : `HTTP ${answer.status}, ${answer.blocked_count} requests blocked here`;
    this.deps.log.info('browser', `rendered a page in ${Date.now() - started} ms (${outcome})`);
  }

  private renderSession(): Session {
    if (this.session) return this.session;
    const session = this.deps.fromPartition(RENDER_PARTITION);
    session.webRequest.onBeforeRequest((details, callback) => {
      const current = this.current;
      if (current === null) {
        callback({ cancel: true }); // nothing is being rendered: whatever this is, it does not go out
        return;
      }
      current.inflight.add(details.id); // open from now: a request waiting for the gate is not idle
      void current.gate.decide(details.url, details.method, details.resourceType).then((why) => {
        if (why !== null) current.inflight.delete(details.id);
        callback({ cancel: why !== null });
      });
    });
    session.webRequest.onBeforeSendHeaders((details, callback) => {
      const worker = Object.keys(details.requestHeaders).some((name) => name.toLowerCase() === 'service-worker');
      if (worker) {
        this.current?.gate.refuse(details.url, details.method, 'service workers are not allowed');
        callback({ cancel: true });
        return;
      }
      callback({ requestHeaders: details.requestHeaders });
    });
    session.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...(details.responseHeaders ?? {}) };
      if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
        const name = Object.keys(headers).find((key) => key.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy';
        headers[name] = [...(headers[name] ?? []), SANDBOX]; // policies combine: the page can only narrow it
      }
      callback({ responseHeaders: headers });
    });
    session.webRequest.onCompleted((details) => this.current?.inflight.delete(details.id));
    session.webRequest.onErrorOccurred((details) => this.current?.inflight.delete(details.id));
    this.session = session;
    return session;
  }

  private async render(job: RenderJob): Promise<RenderAnswer> {
    const session = this.renderSession();
    await clear(session);
    const gate = new PageGate(
      job,
      (url, method, navigation) => this.ask(job, url, method, navigation),
      async (host) => (await session.resolveHost(host)).endpoints.map((endpoint) => endpoint.address),
    );
    const current: Current = { job, gate, contents: null, inflight: new Set() };
    this.current = current;
    const deadline = Date.now() + job.timeout_ms;
    let view: WebContentsView | null = null;
    let hung = false;
    try {
      view = this.deps.createView({
        webPreferences: {
          session,
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          nodeIntegrationInWorker: false,
          webviewTag: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          navigateOnDragDrop: false,
          spellcheck: false,
          disableDialogs: true,
          webgl: false,
          enableWebSQL: false,
          devTools: false,
          backgroundThrottling: false,
          autoplayPolicy: 'document-user-activation-required',
        },
      });
      const contents = view.webContents;
      current.contents = contents;
      this.made.add(contents);
      contents.setAudioMuted(true);
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      contents.setUserAgent(job.user_agent);
      view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
      let status = 0;
      contents.on('did-navigate', (_event, _url, code) => {
        status = code;
      });
      const failed = await this.load(contents, current, deadline);
      if (failed) {
        hung = failed.error.code === 'timeout';
        return failed;
      }
      const left = Math.max(1_000, Math.min(READ_TIMEOUT_MS, deadline - Date.now()));
      const read = await withTimeout(contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: READ_PAGE }]), left);
      if (read === TIMED_OUT) {
        hung = true;
        return { error: { code: 'timeout', message: 'the page did not let its text be read in time' } };
      }
      const page = PageSchema.safeParse(read);
      const text = fitText(page.success ? page.data.text : '', Math.min(job.max_bytes, MAX_TEXT_BYTES));
      return {
        final_url: contents.getURL(),
        status,
        title: page.success && page.data.title ? page.data.title : null,
        text: text.text,
        truncated: text.truncated,
        blocked: gate.blocked,
        blocked_count: gate.count,
      };
    } catch (error) {
      return { error: { code: 'load_failed', message: describe(error) } };
    } finally {
      this.current = null;
      const contents = view?.webContents;
      if (contents && !contents.isDestroyed()) {
        if (hung) contents.forcefullyCrashRenderer(); // a page stuck in a loop would not close
        contents.close();
      }
      await clear(session).catch(() => {});
    }
  }

  /** Loads the page as the job's wait_until says. Null when loaded, else why not. */
  private load(contents: WebContents, current: Current, deadline: number): Promise<Extract<RenderAnswer, { error: unknown }> | null> {
    const { job, gate } = current;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (answer: Extract<RenderAnswer, { error: unknown }> | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        contents.stop();
        finish({ error: { code: 'timeout', message: `the page did not load within ${job.timeout_ms / 1000} s` } });
      }, Math.max(0, deadline - Date.now()));
      const loaded = (): void => {
        if (job.wait_until !== 'networkidle') finish(null);
        else void this.idle(current, deadline).then(() => finish(null));
      };
      contents.once('render-process-gone', () => finish({ error: { code: 'gone', message: "the page's renderer stopped" } }));
      if (job.wait_until === 'domcontentloaded') contents.once('dom-ready', () => finish(null));
      contents.loadURL(job.url).then(loaded, (error: unknown) => {
        const code = (error as { code?: unknown }).code;
        if (code === 'ERR_ABORTED') {
          // The page went somewhere else while loading (a script or meta refresh): wait for that.
          contents.once('did-stop-loading', loaded);
        } else if (code === 'ERR_BLOCKED_BY_CLIENT') {
          finish({ error: { code: 'blocked', message: gate.main ?? 'the page itself was refused' } });
        } else {
          finish({ error: { code: 'load_failed', message: typeof code === 'string' ? code : describe(error) } });
        }
      });
    });
  }

  /** Waits until no request of the page has been open for IDLE_MS, or the deadline. */
  private async idle(current: Current, deadline: number): Promise<void> {
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      if (current.inflight.size > 0) quietSince = Date.now();
      else if (Date.now() - quietSince >= IDLE_MS) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async ask(job: RenderJob, url: string, method: string, navigation: boolean): Promise<string | null> {
    const answer = await this.deps.client.request('POST', '/v1/browser/gate', { body: { gate: job.gate, url, method, navigation }, timeoutMs: 30_000 });
    const parsed = GateAnswerSchema.safeParse(answer);
    if (!parsed.success) return 'the engine sent an answer the app does not understand';
    return parsed.data.allow ? null : (parsed.data.reason ?? 'refused by the engine');
  }
}

async function clear(session: Session): Promise<void> {
  await Promise.all([session.clearStorageData(), session.clearCache(), session.clearHostResolverCache(), session.clearAuthCache()]);
}

const TIMED_OUT = Symbol('timed out');

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
