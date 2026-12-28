// Documents (decision 0025), M16's "done when": a report is written into a document while the person watches it
// in the editor, and the document is exported to Word and to PDF. The person types in the same document while
// the task writes: both edits stay. The document is the person's and the task's request did not attach it, so
// the task's first write asks: the person approves it on the document itself, and the task then writes freely in
// it. Then the task's edits are undone from the history, and the document is deleted. A second test attaches a
// document to a request on the Tasks screen: the task writes in it without asking, and its run card links to it.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots, sleep, test } from './helpers';
import type { Tap } from './fixtures/demo.cjs';

const REPORT = `workflow weekly_report {
  input {
    doc: String
  }

  step heading {
    use document.insert
    document: input.doc
    markdown: "# Weekly report\\n\\nSales grew in every region this week."
  }

  step regions {
    use document.insert
    document: input.doc
    markdown: "## Regions\\n\\n- North: up 12%\\n- South: up 8%\\n- West: up 5%"
    after: [heading]
  }

  step chart {
    use document.insert_chart
    document: input.doc
    kind: "bar"
    title: "Sales by region"
    labels: ["North", "South", "West"]
    series: [{name: "Sales", values: [112, 108, 105]}]
    y_label: "Index (last week = 100)"
    after: [regions]
  }

  step plan {
    use document.insert
    document: input.doc
    markdown: "## Next week\\n\\n| Region | Goal |\\n| --- | --- |\\n| North | 15% |\\n| South | 10% |"
    after: [chart]
  }

  output {
    blocks = plan.blocks
  }
}
`;

type Message = { role: string; content: string };

/** The planner and the task's agent, as Ollama's /api/chat: the plan writes into the attached document, by the id
 * the planner was told. */
function attachedReply(messages: Message[]): unknown {
  const system = messages[0]?.content ?? '';
  const doc = /document (d[0-9a-z]{10})/.exec(messages.map((m) => m.content).join('\n'))?.[1] ?? 'dmissing000';
  if (system.startsWith('You plan tasks for AEL')) {
    return {
      name: 'meeting_notes',
      description: 'Write the meeting notes into the attached document',
      inputs: [],
      permissions: [],
      blocks: [{ name: 'notes', objective: `Write the meeting notes into document ${doc}`, tools: ['document.insert'], ask: false, after: [], output: 'String', turns: 4 }],
      outputs: [{ name: 'done', value: 'notes' }],
    };
  }
  if (system.startsWith('You are an agent inside an AEL task')) {
    if (!messages.some((m) => m.role === 'assistant')) {
      return { say: 'Writing the notes', action: 'call', calls: [{ tool: 'document.insert', args: { document: doc, markdown: '## Meeting notes\n\n- Ship the report on Friday' } }] };
    }
    return { say: 'Wrote the notes', action: 'finish', result: 'The notes are in the document.' };
  }
  return { error: 'unexpected prompt' };
}

async function scriptedModel(reply: (messages: Message[]) => unknown): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      const route = `${req.method} ${req.url?.split('?')[0]}`;
      res.setHeader('content-type', 'application/json');
      if (route === 'GET /api/version') return res.end(JSON.stringify({ version: '0.40.25' }));
      if (route === 'GET /api/tags') return res.end(JSON.stringify({ models: [{ name: 'scripted:1', model: 'scripted:1', size: 1, digest: 'f'.repeat(64) }] }));
      if (route !== 'POST /api/chat') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'not found' }));
      }
      const body = JSON.parse(text) as { model: string; messages: Message[] };
      const answer = reply(body.messages);
      const content = typeof answer === 'string' ? answer : JSON.stringify(answer);
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 40 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function api(tap: Tap, method: string, route: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${tap.url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${tap.app}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(answer)}`);
  return answer;
}

/** One file of a zip (a .docx), from its local headers: the engine writes sizes there. */
function zipEntry(zip: Buffer, name: string): Buffer | null {
  for (let at = 0; at + 30 <= zip.length && zip.readUInt32LE(at) === 0x04034b50; ) {
    const method = zip.readUInt16LE(at + 8);
    const size = zip.readUInt32LE(at + 18);
    const nameLength = zip.readUInt16LE(at + 26);
    const extra = zip.readUInt16LE(at + 28);
    const entry = zip.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + extra;
    if (entry === name) {
      const data = zip.subarray(start, start + size);
      return method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    }
    at = start + size;
  }
  return null;
}

/** Answers the next save dialog with `file`. */
async function saveTo(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: chosen })) as unknown as typeof dialog.showSaveDialog;
  }, file);
}

async function exportAs(page: Page, app: ElectronApplication, name: RegExp, file: string): Promise<Buffer> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await saveTo(app, file);
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name }).click();
  await expect.poll(() => fs.existsSync(file) && fs.statSync(file).size > 0, { timeout: 90_000 }).toBe(true);
  await sleep(200);
  return fs.readFileSync(file);
}

test('a report is written into a document while the person watches, then exported to Word and PDF', async () => {
  test.setTimeout(240_000);
  const { app, page, tap, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });

  // The person makes a document and opens it.
  await nav(page).getByRole('link', { name: 'Documents' }).click();
  await expect(page.getByRole('heading', { name: 'Documents', level: 1 })).toBeVisible();
  await expect(page.getByText('No documents yet')).toBeVisible();
  await page.getByRole('button', { name: 'New document' }).click();
  await page.getByRole('dialog').getByRole('textbox', { name: 'Title' }).fill('Weekly report');
  await page.getByRole('button', { name: 'Create' }).click();
  const editor = page.getByTestId('doc-editor');
  await expect(editor).toBeVisible({ timeout: 30_000 });
  const docId = /#\/docs\/(d[0-9a-z]{10})/.exec(page.url())?.[1];
  expect(docId, page.url()).toBeTruthy();

  // They type a line of their own; it reaches the engine's copy.
  await editor.click();
  await page.keyboard.type('Notes from me.');
  await expect
    .poll(async () => String((await api(tap, 'GET', `/v1/documents/${docId}`)).markdown), { timeout: 15_000 })
    .toContain('Notes from me.');

  // A task starts writing the report into it. The document is not the task's: its first write asks, on the
  // document the person is watching, and shows what it would add.
  const started = (await page.evaluate((r) => window.ael.runs.start({ source: r.source, workflow: 'weekly_report', inputs: { doc: r.doc }, mode: 'run' }), {
    source: REPORT,
    doc: docId!,
  })) as { ok: boolean; value?: { runId: string }; error?: unknown };
  expect(started.ok, JSON.stringify(started.error)).toBe(true);
  const runId = started.value!.runId;
  const request = page.getByTestId('doc-request');
  await expect(request).toBeVisible({ timeout: 30_000 });
  await expect(request.getByTestId('doc-preview')).toContainText('# Weekly report');
  await expect(request).toContainText('asks to change this document');
  await screenshots(app, page, 'docs-request');
  await request.getByRole('button', { name: 'Approve' }).click();
  await expect(request).toHaveCount(0, { timeout: 15_000 });
  // Then it writes the rest freely, and the person watches it arrive.
  await expect(page.getByTestId('doc-writing')).toBeVisible({ timeout: 30_000 });
  await expect(editor.locator('h1', { hasText: 'Weekly report' })).toBeVisible({ timeout: 60_000 });
  await expect(editor.locator('li', { hasText: 'North: up 12%' })).toBeVisible();
  await expect(editor.getByRole('img', { name: 'Sales by region' })).toBeVisible({ timeout: 30_000 });
  await expect(editor.locator('td', { hasText: '15%' })).toBeVisible({ timeout: 30_000 });
  // The person's line is still there, and no page was reloaded to show the task's text.
  await expect(editor.getByText('Notes from me.')).toBeVisible();
  await expect
    .poll(async () => String(((await api(tap, 'GET', `/v1/runs/${runId}`)).run as { status: string }).status), { timeout: 60_000 })
    .toBe('succeeded');
  const stored = String((await api(tap, 'GET', `/v1/documents/${docId}`)).markdown);
  expect(stored).toContain('Notes from me.');
  expect(stored).toContain('# Weekly report');
  expect(stored).toContain('| North | 15% |');
  // Every block keeps an id of its own (the tools name blocks by id).
  const ids = await editor.locator(':scope > [data-block-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-block-id')));
  expect(ids.length).toBeGreaterThanOrEqual(8);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(/^b[0-9a-z]{6}$/);
  // The run is over: the editor stops showing it writing (no highlighted block, no badge).
  await expect(page.getByTestId('doc-writing')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('[data-ael-writing]')).toHaveCount(0);
  await screenshots(app, page, 'docs-editor');

  // Exported to Word: the text, the chart as a picture (SVG with a PNG for older Word), and a table.
  const docx = await exportAs(page, app, /Word document/, path.join(workDir, 'out', 'Weekly report.docx'));
  expect(docx.subarray(0, 2).toString()).toBe('PK');
  const xml = zipEntry(docx, 'word/document.xml')?.toString('utf8') ?? '';
  expect(xml).toContain('Weekly report');
  expect(xml).toContain('Notes from me.');
  expect(xml).toContain('<w:tbl>');
  expect(xml).toContain('svgBlip');
  const png = zipEntry(docx, 'word/media/image1.png');
  expect(png?.subarray(1, 4).toString()).toBe('PNG');
  // Drawn by the app (desktop job "png"), not the blank stand-in the engine uses when it cannot be.
  expect(png!.length).toBeGreaterThan(1_000);

  // Exported to PDF, printed by the app.
  const pdf = await exportAs(page, app, /^PDF$/, path.join(workDir, 'out', 'Weekly report.pdf'));
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  expect(pdf.length).toBeGreaterThan(5_000);

  // The history shows the task; undoing it takes its blocks out and leaves the person's line.
  await page.getByRole('button', { name: 'History' }).click();
  const entry = page.getByTestId('doc-history-run');
  await expect(entry).toHaveCount(1);
  await screenshots(app, page, 'docs-history');
  await entry.getByRole('button', { name: 'Undo' }).click();
  await expect(editor.locator('h1', { hasText: 'Weekly report' })).toHaveCount(0, { timeout: 15_000 });
  await expect(editor.getByText('Notes from me.')).toBeVisible();
  await expect(entry).toHaveCount(0, { timeout: 15_000 });

  // The list, then a delete (it asks first).
  await nav(page).getByRole('link', { name: 'Documents' }).click();
  await expect(page.getByTestId('doc-row')).toHaveCount(1);
  await screenshots(app, page, 'docs-list');
  await page.getByRole('button', { name: 'Delete Weekly report' }).click();
  await page.getByTestId('doc-delete-confirm').click();
  await expect(page.getByText('No documents yet')).toBeVisible({ timeout: 15_000 });
  expect(((await api(tap, 'GET', '/v1/documents')).documents as unknown[]).length).toBe(0);
});

test('a document attached to a task on the Tasks screen: the task writes in it without asking, and its run card links to it', async () => {
  test.setTimeout(240_000);
  const model = await scriptedModel(attachedReply);
  try {
    const { app, page, tap } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const created = (await api(tap, 'POST', '/v1/documents', { title: 'Team meeting', markdown: '# Team meeting' })).document as { id: string };
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const composer = page.getByTestId('tasks-composer');
    await composer.getByTestId('tasks-attach-docs').click();
    const picker = page.getByTestId('attach-docs');
    await picker.getByRole('checkbox', { name: /Team meeting/ }).check();
    await screenshots(app, page, 'tasks-attach-docs');
    await picker.getByTestId('attach-docs-done').click();
    await expect(composer.getByTestId('composer-document')).toContainText('Team meeting');
    await composer.getByTestId('tasks-input').fill('Write the meeting notes into my document');
    await composer.getByTestId('tasks-send').click();
    await expect(page.getByTestId('request-document')).toHaveText('Team meeting');
    // The plan card names the document Start lets the task change.
    await expect(page.getByTestId('plan-document')).toHaveText('Team meeting', { timeout: 60_000 });
    await page.getByTestId('plan-start').click();
    const run = page.getByTestId('run-card');
    await expect(run).toHaveAttribute('data-phase', 'succeeded', { timeout: 90_000 });
    await expect(page.getByTestId('approval-card')).toHaveCount(0); // attached: it never asked
    await expect(run.getByTestId('run-document')).toHaveText('Team meeting', { timeout: 15_000 });
    await run.getByTestId('run-document').click();
    await expect(page.getByTestId('doc-editor').getByRole('heading', { name: 'Meeting notes' })).toBeVisible({ timeout: 15_000 });
    const stored = String((await api(tap, 'GET', `/v1/documents/${created.id}`)).markdown);
    expect(stored).toBe('# Team meeting\n\n## Meeting notes\n\n- Ship the report on Friday');
  } finally {
    await model.close();
  }
});
