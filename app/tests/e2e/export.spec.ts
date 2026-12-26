// document.export to PDF (docs/decisions/0015, item 10): the engine hands the HTML to the app as a desktop job,
// and the app prints it in its private "ael-print" session with scripts and the network off (main/desktop.ts).
// This runs on every OS in CI, so the print itself is checked on Linux, macOS and Windows.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { engineState, launchDemo, sleep } from './helpers';

const SOURCE = `workflow guide {
  input {
    target: Path
  }

  permissions {
    filesystem.write: [input.target]
  }

  step pdf {
    use document.export
    text: "# A short guide\\n\\nOne paragraph, with a [link](https://example.com) the print must not follow.\\n\\n- one\\n- two\\n\\n<img src=\\"https://example.com/pixel.png\\">"
    path: input.target
    page_size: "Letter"
  }

  output {
    file = pdf.path
  }
}
`;

/**
 * Collects garbage in the app's main process as the print view starts loading its address, and again once it
 * has loaded (while it prints). The view is in no window, so only the printer's own reference keeps it, and
 * Electron destroys a WebContentsView's page when the view is collected: without that reference the load failed
 * with "ERR_FAILED (-2) loading 'ael-print://document/'" whenever a collection fell inside it, now and then in
 * CI. Returns how many collections ran.
 */
async function collectGarbageWhilePrinting(app: ElectronApplication): Promise<() => Promise<number>> {
  await app.evaluate(({ app: main }) => {
    process.getBuiltinModule('node:v8').setFlagsFromString('--expose-gc');
    const gc = process.getBuiltinModule('node:vm').runInNewContext('gc') as () => void;
    const counts = { collections: 0 };
    (globalThis as { aelPrintGc?: typeof counts }).aelPrintGc = counts;
    const collect = (): void => {
      setImmediate(() => {
        gc();
        counts.collections += 1;
      });
    };
    main.on('web-contents-created', (_event, contents) => {
      contents.on('did-start-navigation', (details) => {
        if (details.url.startsWith('ael-print:')) collect();
      });
      contents.on('did-finish-load', () => {
        if (contents.getURL().startsWith('ael-print:')) collect();
      });
    });
  });
  return () => app.evaluate(() => (globalThis as { aelPrintGc?: { collections: number } }).aelPrintGc?.collections ?? 0);
}

test('document.export prints a PDF in the app', async () => {
  const { app, page, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const collections = await collectGarbageWhilePrinting(app);
  const target = path.join(workDir, 'out', 'guide.pdf');
  const started = (await page.evaluate((r) => window.ael.runs.start({ source: r.source, workflow: 'guide', inputs: { target: r.target }, mode: 'run' }), { source: SOURCE, target })) as {
    ok: boolean;
    value?: { runId: string };
    error?: unknown;
  };
  expect(started.ok, JSON.stringify(started.error)).toBe(true);
  let run: { status: string; error?: unknown } | undefined;
  for (let i = 0; i < 300; i += 1) {
    const detail = (await page.evaluate((id) => window.ael.runs.get(id), started.value!.runId)) as { ok: boolean; value?: { run: { status: string; error?: unknown } } };
    run = detail.ok ? detail.value?.run : undefined;
    if (run && !['pending', 'queued', 'running'].includes(run.status)) break;
    await sleep(200);
  }
  expect(run?.status, JSON.stringify(run?.error)).toBe('succeeded');
  // One collection while the page loaded and one while it printed.
  expect(await collections()).toBeGreaterThanOrEqual(2);
  const pdf = fs.readFileSync(target);
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(pdf.length).toBeGreaterThan(1000);
  // Letter is 612 × 792 points.
  expect(pdf.toString('latin1')).toMatch(/\/MediaBox\s*\[\s*0 0 612 792\s*\]/);
});
