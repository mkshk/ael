// document.export to PDF (docs/decisions/0015, item 10): the engine hands the HTML to the app as a desktop job,
// and the app prints it in its private "ael-print" session with scripts and the network off (main/desktop.ts).
// This runs on every OS in CI, so the print itself is checked on Linux, macOS and Windows.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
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

test('document.export prints a PDF in the app', async () => {
  const { page, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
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
  const pdf = fs.readFileSync(target);
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(pdf.length).toBeGreaterThan(1000);
  // Letter is 612 × 792 points.
  expect(pdf.toString('latin1')).toMatch(/\/MediaBox\s*\[\s*0 0 612 792\s*\]/);
});
