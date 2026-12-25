// Desktop jobs (main/desktop.ts): notifications for notify.send, and PDFs printed in a locked-down view for
// document.export, sent back to the engine one at a time.
import { describe, expect, it } from 'vitest';
import { DesktopJobs, DesktopJobSchema, PdfPrinter, PRINT_CSP, PRINT_PARTITION, printDocument, type DesktopJob } from '../../src/main/desktop';

function jobs(printer: { print(html: string, size: 'A4' | 'Letter' | 'Legal' | 'A5'): Promise<Buffer> }) {
  const posted: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const notes: { title: string; body: string; click: () => void }[] = [];
  const desktop = new DesktopJobs({
    client: {
      stream: async () => new ReadableStream(),
      request: async (_m, path, options) => {
        posted.push({ path, body: options?.body });
        return {};
      },
    },
    log: { info: () => {}, warn: () => {} },
    notify: (title, body, click) => notes.push({ title, body, click }),
    showRun: (id) => shown.push(id),
    printer,
  });
  return { desktop, posted, shown, notes };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('DesktopJobs', () => {
  it('reads the two kinds of job, with their limits', () => {
    expect(DesktopJobSchema.parse({ id: 'job-12345678', op: 'notify', title: 'Done' })).toMatchObject({ body: '' });
    expect(DesktopJobSchema.parse({ id: 'job-12345678', op: 'pdf', html: '<p>x</p>' })).toMatchObject({ page_size: 'A4' });
    expect(DesktopJobSchema.safeParse({ id: 'job-12345678', op: 'pdf', html: '<p>x</p>', page_size: 'A0' }).success).toBe(false);
    expect(DesktopJobSchema.safeParse({ id: '../x', op: 'notify', title: 'x' }).success).toBe(false);
    expect(DesktopJobSchema.safeParse({ id: 'job-12345678', op: 'shell', command: 'rm' }).success).toBe(false);
  });

  it('shows a notification, and a click on it opens the run', () => {
    const { desktop, notes, shown, posted } = jobs({ print: async () => Buffer.from('') });
    desktop.handle(DesktopJobSchema.parse({ id: 'job-12345678', op: 'notify', title: 'Weekly report', body: 'Ready', run_id: 'r1' }));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'Weekly report', body: 'Ready' });
    notes[0]!.click();
    expect(shown).toEqual(['r1']);
    expect(posted).toEqual([]);
    desktop.handle(DesktopJobSchema.parse({ id: 'job-22345678', op: 'notify', title: 'No run' }));
    notes[1]!.click();
    expect(shown).toEqual(['r1']);
  });

  it('prints PDFs one at a time and sends each back, or why it failed', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const { desktop, posted } = jobs({
      print: async (html, size) => {
        order.push(`start ${html}`);
        if (html === 'one') await first;
        if (html === 'bad') throw new Error('the page crashed');
        order.push(`end ${html}`);
        return Buffer.from(`%PDF-${size}`);
      },
    });
    const pdf = (id: string, html: string): DesktopJob => DesktopJobSchema.parse({ id, op: 'pdf', html, page_size: 'Letter' });
    desktop.handle(pdf('job-00000001', 'one'));
    desktop.handle(pdf('job-00000002', 'bad'));
    await settle();
    expect(order).toEqual(['start one']);
    release();
    await settle();
    expect(order).toEqual(['start one', 'end one', 'start bad']);
    expect(posted).toEqual([
      { path: '/v1/desktop/jobs/job-00000001', body: { pdf: Buffer.from('%PDF-Letter').toString('base64') } },
      { path: '/v1/desktop/jobs/job-00000002', body: { error: { code: 'print_failed', message: 'the page crashed' } } },
    ]);
  });
});

describe('PdfPrinter', () => {
  it('puts the CSP before the document', () => {
    const doc = printDocument('<img src="https://tracker.example/x.png">');
    expect(doc.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(doc.indexOf(PRINT_CSP)).toBeLessThan(doc.indexOf('tracker.example'));
    expect(PRINT_CSP).toContain("default-src 'none'");
  });

  function fakes() {
    const state = {
      partition: '',
      beforeRequest: null as null | ((details: { url: string }, cb: (r: { cancel: boolean }) => void) => void),
      handler: null as null | ((request: { url: string }) => Response),
      permission: null as null | ((c: unknown, p: string, cb: (ok: boolean) => void) => void),
      check: null as null | (() => boolean),
      cleared: 0,
      options: null as unknown,
      loaded: [] as string[],
      closed: 0,
      served: '' as string,
    };
    const session = {
      webRequest: { onBeforeRequest: (fn: typeof state.beforeRequest) => (state.beforeRequest = fn) },
      protocol: { handle: (_scheme: string, fn: typeof state.handler) => (state.handler = fn) },
      setPermissionRequestHandler: (fn: typeof state.permission) => (state.permission = fn),
      setPermissionCheckHandler: (fn: typeof state.check) => (state.check = fn),
      clearStorageData: async () => void (state.cleared += 1),
    };
    const contents = {
      setAudioMuted: () => {},
      setWindowOpenHandler: () => {},
      on: () => {},
      loadURL: async (url: string) => {
        state.loaded.push(url);
        state.served = await state.handler!({ url }).text();
      },
      printToPDF: async () => new Uint8Array(Buffer.from('%PDF-1.7')),
      isDestroyed: () => false,
      close: () => void (state.closed += 1),
    };
    const printer = new PdfPrinter({
      fromPartition: (p) => {
        state.partition = p;
        return session as never;
      },
      createView: (options) => {
        state.options = options;
        return { webContents: contents } as never;
      },
    });
    return { state, printer, contents };
  }

  it('serves only the one document, in its own session with scripts off, and refuses everything else', async () => {
    const { state, printer, contents } = fakes();
    const pdf = await printer.print('<h1>Guide</h1>', 'A4');
    expect(pdf.toString()).toBe('%PDF-1.7');
    expect(state.partition).toBe(PRINT_PARTITION);
    expect(state.loaded).toEqual(['ael-print://document/']);
    expect(state.served).toContain('<h1>Guide</h1>');
    expect(state.served).toContain(PRINT_CSP);
    expect((state.options as { webPreferences: Record<string, unknown> }).webPreferences).toMatchObject({ javascript: false, sandbox: true, contextIsolation: true });
    expect(printer.owns(contents)).toBe(true);
    expect(printer.owns({})).toBe(false);
    expect(state.closed).toBe(1);
    expect(state.cleared).toBe(1);

    // After printing, even the document's own address is refused, and so is anything else at any time.
    const cancelled = (url: string): boolean => {
      let answer = false;
      state.beforeRequest!({ url }, (r) => (answer = r.cancel));
      return answer;
    };
    expect(cancelled('ael-print://document/')).toBe(true);
    expect(cancelled('https://tracker.example/x.png')).toBe(true);
    expect(cancelled('file:///etc/passwd')).toBe(true);
    expect(state.handler!({ url: 'ael-print://document/' }).status).toBe(404);
    let allowed = true;
    state.permission!(null, 'media', (ok) => (allowed = ok));
    expect(allowed).toBe(false);
    expect(state.check!()).toBe(false);
  });

  it('stops after a minute and still cleans up', async () => {
    const { state, printer, contents } = fakes();
    contents.printToPDF = () => new Promise(() => {});
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      await expect(printer.print('<p>x</p>', 'A4')).rejects.toThrow('longer than a minute');
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(state.closed).toBe(1);
  });
});
