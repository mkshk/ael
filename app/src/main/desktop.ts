// What the app does for the engine besides pages and computer use (engine/docs/SERVE.md, "Desktop jobs";
// docs/decisions/0015, item 10): desktop notifications for notify.send, PDF printing for
// document.export, and pictures of charts (an SVG drawn as a PNG) for Word files (decision 0025).
//
// - Jobs come from GET /v1/desktop/jobs (an EngineJobStream). A notification needs no answer; a click on
//   it shows the run. A PDF or a PNG goes back with POST /v1/desktop/jobs/{id} as base64.
// - The PDF is printed in a WebContentsView that is in no window, in its own in-memory session
//   ("ael-print"), with scripts off. The HTML is served by that session's own protocol handler at one
//   address. Every other request of the session is refused (webRequest), and the document carries a
//   Content-Security-Policy of default-src 'none' (inline styles and data: images only), so neither a
//   web address nor a local file can reach the PDF. A PNG is drawn the same way, in a hidden window that
//   renders off screen (an off-screen view in no window never paints), and taken from its first full frame.
import type { BrowserWindow, BrowserWindowConstructorOptions, Session, WebContents, WebContentsView, WebContentsViewConstructorOptions } from 'electron';
import { z } from 'zod';
import { EngineRequestError } from './engine/client';
import { EngineJobStream, type JobStreamOptions } from './engine/jobs';

export const PRINT_PARTITION = 'ael-print';
const SCHEME = 'ael-print';
const DOCUMENT_URL = `${SCHEME}://document/`;
export const PRINT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const PRINT_TIMEOUT_MS = 60_000;
const MAX_PDF = 32 * 1024 * 1024;
const MAX_PNG = 16 * 1024 * 1024;
const MAX_SIDE = 4000;

const JobId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const DesktopJobSchema = z.discriminatedUnion('op', [
  z.looseObject({ id: JobId, op: z.literal('notify'), title: z.string().max(500), body: z.string().max(5000).default(''), run_id: z.string().max(64).nullish() }),
  z.looseObject({ id: JobId, op: z.literal('pdf'), html: z.string().max(8 * 1024 * 1024), page_size: z.enum(['A4', 'Letter', 'Legal', 'A5']).default('A4') }),
  z.looseObject({
    id: JobId,
    op: z.literal('png'),
    svg: z.string().max(2 * 1024 * 1024),
    width: z.number().int().min(1).max(MAX_SIDE),
    height: z.number().int().min(1).max(MAX_SIDE),
  }),
]);
export type DesktopJob = z.infer<typeof DesktopJobSchema>;

export interface DesktopDeps {
  client: {
    stream(path: string, headers: Record<string, string>, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
    request(method: 'POST', path: string, options?: { body?: unknown; timeoutMs?: number }): Promise<unknown>;
  };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  /** Shows a desktop notification; `onClick` runs when the person clicks it. */
  notify(title: string, body: string, onClick: () => void): void;
  /** Brings the app's window forward on the run's page. */
  showRun(runId: string): void;
  printer: {
    print(html: string, pageSize: 'A4' | 'Letter' | 'Legal' | 'A5'): Promise<Buffer>;
    picture(svg: string, width: number, height: number): Promise<Buffer>;
  };
  streamOptions?: JobStreamOptions;
}

export class DesktopJobs {
  private stream: EngineJobStream<DesktopJob> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DesktopDeps) {}

  start(): void {
    this.stream ??= new EngineJobStream(
      {
        path: '/v1/desktop/jobs',
        schema: DesktopJobSchema,
        area: 'desktop',
        connected: 'showing the engine\u2019s notifications and printing its PDFs and pictures',
        refused: 'the engine refused the desktop jobs; notifications and PDF export will not work',
        malformed: 'the engine sent a desktop job the app does not understand; skipped',
      },
      this.deps.client,
      (job) => this.handle(job),
      this.deps.log,
      this.deps.streamOptions,
    );
  }

  stop(): void {
    this.stream?.stop();
    this.stream = null;
  }

  handle(job: DesktopJob): void {
    if (job.op === 'notify') {
      const runId = job.run_id ?? null;
      try {
        this.deps.notify(job.title.slice(0, 200), job.body.slice(0, 1000), () => {
          if (runId) this.deps.showRun(runId);
        });
      } catch (error) {
        this.deps.log.warn('desktop', `a notification could not be shown: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    // One PDF or picture at a time.
    this.queue = this.queue.then(() => this.print(job)).catch(() => {});
  }

  private async print(job: Extract<DesktopJob, { op: 'pdf' | 'png' }>): Promise<void> {
    const started = Date.now();
    const what = job.op === 'pdf' ? 'a PDF' : 'a picture';
    let body: unknown;
    try {
      if (job.op === 'pdf') {
        const pdf = await this.deps.printer.print(job.html, job.page_size);
        if (pdf.length > MAX_PDF) throw new Error('the PDF is larger than 32 MiB');
        body = { pdf: pdf.toString('base64') };
      } else {
        const png = await this.deps.printer.picture(job.svg, job.width, job.height);
        if (png.length > MAX_PNG) throw new Error('the picture is larger than 16 MiB');
        body = { png: png.toString('base64') };
      }
    } catch (error) {
      body = { error: { code: 'print_failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) } };
    }
    try {
      await this.deps.client.request('POST', `/v1/desktop/jobs/${encodeURIComponent(job.id)}`, { body, timeoutMs: 60_000 });
    } catch (error) {
      this.deps.log.warn('desktop', `could not send ${what} back to the engine (${error instanceof EngineRequestError ? error.code : 'error'})`);
      return;
    }
    this.deps.log.info('desktop', `${job.op === 'pdf' ? 'printed a PDF' : 'drew a picture'} in ${Date.now() - started} ms${'error' in (body as object) ? ' (failed)' : ''}`);
  }
}

/** Every page a printer made (print views and picture windows), so the app leaves them out of its own windows. */
const printContents = new WeakSet<object>();
export const isPrintContents = (contents: object): boolean => printContents.has(contents);

export interface PdfPrinterDeps {
  fromPartition(partition: string): Session;
  createView(options: WebContentsViewConstructorOptions): WebContentsView;
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
}

/** The document as served: a CSP meta tag first, so the parser applies it before anything else in the HTML. */
export function printDocument(html: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}">${html}`;
}

/** The page that shows an SVG for a picture: as an image (an <img> runs no script in the SVG), at its size. */
export function pictureDocument(svg: string, width: number, height: number): string {
  const src = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  return (
    `<style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}img{display:block}</style>` +
    `<img src="${src}" width="${width}" height="${height}" alt="">`
  );
}

export class PdfPrinter {
  private session: Session | null = null;
  private current: string | null = null;
  /**
   * The view being printed, held until its page is closed. It is in no window, so nothing else holds it, and
   * Electron destroys a WebContentsView's page when the view is garbage-collected: a collection in the main
   * process during the load then failed the print with "ERR_FAILED (-2) loading 'ael-print://document/'".
   * A local variable is not enough, since the bundle keeps only `createView(...).webContents`.
   */
  private view: WebContentsView | null = null;
  /** The hidden window a picture is drawn in, held for the same reason. */
  private window: BrowserWindow | null = null;
  private readonly made = new WeakSet<object>();

  constructor(private readonly deps: PdfPrinterDeps) {}

  /** Whether these contents are a print view (the app's hardening lets it load its one address). */
  owns(contents: object): boolean {
    return this.made.has(contents);
  }

  private printSession(): Session {
    if (this.session) return this.session;
    const session = this.deps.fromPartition(PRINT_PARTITION);
    session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== DOCUMENT_URL || this.current === null }));
    session.protocol.handle(SCHEME, (request) => {
      if (request.url !== DOCUMENT_URL || this.current === null) return new Response('', { status: 404 });
      return new Response(printDocument(this.current), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PRINT_CSP, 'cache-control': 'no-store' },
      });
    });
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    this.session = session;
    return session;
  }

  async print(html: string, pageSize: 'A4' | 'Letter' | 'Legal' | 'A5'): Promise<Buffer> {
    return this.render(html, null, async (contents) => {
      await contents.loadURL(DOCUMENT_URL);
      return Buffer.from(await contents.printToPDF({ pageSize, printBackground: true }));
    });
  }

  /** The SVG drawn as a PNG of width x height pixels. */
  async picture(svg: string, width: number, height: number): Promise<Buffer> {
    if (!(width >= 1 && width <= MAX_SIDE && height >= 1 && height <= MAX_SIDE)) throw new Error('the picture is too large to draw');
    return this.render(pictureDocument(svg, width, height), { width, height }, async (contents) => {
      contents.setFrameRate(10);
      const painted = new Promise<Electron.NativeImage>((resolve) => {
        const onPaint = (_event: unknown, _dirty: unknown, image: Electron.NativeImage): void => {
          const size = image.getSize();
          if (size.width >= width && size.height >= height && !image.isEmpty()) {
            contents.off('paint', onPaint);
            resolve(image);
          }
        };
        contents.on('paint', onPaint);
      });
      await contents.loadURL(DOCUMENT_URL);
      contents.invalidate();
      const image = await painted;
      const size = image.getSize();
      const exact = size.width === width && size.height === height ? image : image.crop({ x: 0, y: 0, width, height });
      return exact.toPNG();
    });
  }

  /** Loads `html` in a print view (picture: null) or a hidden off-screen window of the picture's size, and runs `work`. */
  private async render(html: string, picture: { width: number; height: number } | null, work: (contents: WebContents) => Promise<Buffer>): Promise<Buffer> {
    const session = this.printSession();
    const webPreferences = {
      session,
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      webgl: false,
      spellcheck: false,
      images: true,
      disableDialogs: true,
      safeDialogs: true,
      navigateOnDragDrop: false,
    };
    let contents: WebContents;
    if (picture) {
      const window = this.deps.createWindow({
        width: picture.width,
        height: picture.height,
        useContentSize: true,
        show: false,
        frame: false,
        skipTaskbar: true,
        focusable: false,
        paintWhenInitiallyHidden: true,
        webPreferences: { ...webPreferences, offscreen: true },
      });
      this.window = window;
      contents = window.webContents;
    } else {
      const view = this.deps.createView({ webPreferences });
      this.view = view;
      contents = view.webContents;
    }
    const offscreen = picture !== null;
    this.made.add(contents);
    printContents.add(contents);
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    this.current = html;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(offscreen ? 'drawing took longer than a minute' : 'printing took longer than a minute')), PRINT_TIMEOUT_MS);
      });
      return await Promise.race([work(contents), timeout]);
    } finally {
      clearTimeout(timer);
      this.current = null;
      if (this.window && !this.window.isDestroyed()) this.window.destroy();
      else if (!contents.isDestroyed()) contents.close();
      this.view = null;
      this.window = null;
      await session.clearStorageData().catch(() => {});
    }
  }
}
