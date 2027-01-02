// The Tasks screen (screens/tasks.tsx, main/tasks.ts; docs/decisions/0022), with a scripted model: a request
// planned in blocks, the plan card, Start pressed with the keyboard, the task's question answered in the thread
// while a message to it waits for its next turn, the result, a follow-up answered from the run's record and one
// that becomes a new task, old Assistant links, and a thread deleted; then a tool built and saved with the
// version it gets, and its versions in Tools with one brought back; and the plan card's question when a file the
// request names after "in" is there already (decision 0031). Light and dark screenshots, each checked with axe.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots, test } from './helpers';

const OUTLINE = {
  name: 'month_report',
  description: 'Ask which month and report its total',
  inputs: [],
  permissions: [],
  blocks: [{ name: 'totals', objective: "Ask the person which month, then report that month's total", tools: [], ask: true, after: [], output: 'String', turns: 6 }],
  outputs: [{ name: 'report', value: 'totals' }],
};

/** The plan for "list each problem reported in <file>" (decision 0031), which reads the file or writes to it. */
function problemsOutline(file: string): unknown {
  return {
    name: 'reported_problems',
    description: 'List each problem reported',
    inputs: [],
    permissions: [],
    blocks: [{ name: 'problems', objective: `List each problem reported in ${file}`, tools: ['filesystem.read'], ask: false, after: [], output: 'String', turns: 6 }],
    outputs: [{ name: 'problems', value: 'problems' }],
  };
}

const TOOL = `workflow notes_digest {
  description: "Copy a notes file into out/digest.txt"

  input {
    notes: Path
  }

  permissions {
    filesystem.read: [input.notes]
    filesystem.write: ["out/digest.txt"]
  }

  step text {
    use filesystem.read
    description: "Read the notes"
    path: input.notes
  }

  step saved {
    use filesystem.write
    description: "Write the digest"
    path: "out/digest.txt"
    content: text.content
  }

  output {
    written: Bool = true
  }
}
`;

type Message = { role: string; content: string };

/** The planner, the task's loop agent and the follow-up role, as Ollama's /api/chat, told apart by their prompts. */
function reply(messages: Message[]): unknown {
  const system = messages[0]?.content ?? '';
  // A message sent while the task waits is delivered at the first turn of the resumed run: in the task's text.
  const later = messages.slice(1).map((m) => m.content).join('\n');
  if (system.startsWith('You plan tasks for AEL')) {
    const file = /^Task: List each problem reported in (\S+\.md)/.exec(messages[1]?.content ?? '')?.[1];
    return file ? problemsOutline(file) : OUTLINE;
  }
  if (system.startsWith('You write AEL workflows')) return `Here is the tool.\n\n\`\`\`ael\n${TOOL}\`\`\`\n`;
  if (system.startsWith('You are an agent inside an AEL task')) {
    if (!messages.some((m) => m.role === 'assistant')) return { say: 'Asking you which month', action: 'call', calls: [{ tool: 'human.ask', args: { question: 'Which month should I total?' } }] };
    const month = /March|April/.exec(later)?.[0] ?? 'the month';
    const euros = later.includes('Messages from the person') && later.includes('euros');
    return { say: `Totalled ${month}`, action: 'finish', result: `Total for ${month}${euros ? ' in euros' : ''}: 42` };
  }
  if (system.startsWith('You answer questions about a task')) {
    const question = messages.at(-1)?.content ?? '';
    if (question.includes('April')) return { route: 'new_task', answer: 'Ask the person which month, then report the total for April' };
    return { route: 'answer', answer: 'It totalled March, in euros, as you asked: 42.' };
  }
  return { error: 'unexpected prompt' };
}

async function scriptedModel(): Promise<{ url: string; prompts: string[]; asked: string[]; close(): Promise<void> }> {
  const prompts: string[] = [];
  const asked: string[] = []; // what each chat was asked, after its system prompt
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
      prompts.push((body.messages[0]?.content ?? '').slice(0, 40));
      asked.push(body.messages[1]?.content ?? '');
      const answer = reply(body.messages);
      const content = typeof answer === 'string' ? answer : JSON.stringify(answer);
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 40 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, prompts, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('Tasks: a request planned, started with the keyboard, its question answered in the thread, a message, the result, follow-ups', async () => {
  test.setTimeout(240_000);
  const model = await scriptedModel();
  try {
    const { app, page } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const screen = page.getByTestId('tasks-screen');
    await expect(screen.getByTestId('tasks-welcome')).toBeVisible();
    await expect(screen.getByTestId('tasks-list')).toContainText('What you ask for is kept here');
    const composer = screen.getByTestId('tasks-composer');
    const input = composer.getByTestId('tasks-input');
    await expect(composer).toHaveAttribute('data-target', 'new');

    // ---- The request, sent with Enter: a thread, planned in blocks.
    await input.fill('Ask me which month, then report its total');
    await input.press('Enter');
    await expect(page).toHaveURL(/#\/tasks\?thread=t[0-9a-f]{12}/);
    const thread = screen.getByTestId('tasks-thread-view');
    await expect(thread.getByTestId('request-entry')).toContainText('Ask me which month');
    const plan = thread.getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(plan).toHaveAttribute('data-workflow', 'month_report');
    await expect(input).toHaveValue('');
    await expect(composer).toHaveAttribute('data-target', 'request');
    await expect(screen.locator('[data-testid="tasks-thread"][data-status="ready"]')).toHaveCount(1);
    await screenshots(app, page, 'tasks-plan');

    // ---- Start, with the keyboard: nothing ran before it.
    await expect(thread.getByTestId('run-card')).toHaveCount(0);
    await plan.getByTestId('plan-start').focus();
    await page.keyboard.press('Enter');
    const run = thread.getByTestId('run-card');
    await expect(run).toHaveAttribute('data-phase', 'asking', { timeout: 60_000 });
    await expect(run.locator('[data-testid="run-block"][data-node="totals"]')).toBeVisible();
    const question = run.locator('[data-testid="question-card"][data-kind="ask"]');
    await expect(question).toContainText('Which month should I total?');

    // ---- A message while it waits: queued for its next turn.
    await expect(composer).toHaveAttribute('data-target', 'message');
    await input.fill('Give the total in euros, please');
    await composer.getByTestId('tasks-send').click();
    const message = thread.getByTestId('message-entry');
    await expect(message).toContainText('in euros');
    await expect(message.getByTestId('message-status')).toHaveAttribute('data-delivered', 'false');
    await screenshots(app, page, 'tasks-question');

    // ---- The answer, in the thread: the task goes on, reads the message, finishes.
    await question.getByTestId('question-text').fill('March');
    await question.getByTestId('question-send').click();
    await expect(run).toHaveAttribute('data-phase', 'succeeded', { timeout: 60_000 });
    await expect(run.getByTestId('run-result')).toContainText('Total for March in euros: 42');
    await expect(run.getByTestId('question-answered')).toContainText('March');
    await expect(message.getByTestId('message-status')).toHaveAttribute('data-delivered', 'true');
    await expect(page.getByTestId('tasks-announcer')).toContainText(/done/i);

    // ---- A follow-up about it, answered from the run's record.
    await expect(composer).toHaveAttribute('data-target', 'followup');
    await input.fill('Which month did it total?');
    await input.press('Enter');
    const answer = thread.getByTestId('followup-answer');
    await expect(answer).toHaveAttribute('data-status', 'answered', { timeout: 60_000 });
    await expect(answer).toHaveAttribute('data-route', 'answer');
    await expect(answer).toContainText('It totalled March');
    await screenshots(app, page, 'tasks-result');

    // ---- One that is a new task: its own request and plan, in the same thread, not started.
    await input.fill('Now do the same for April');
    await input.press('Enter');
    await expect(answer.nth(1)).toHaveAttribute('data-route', 'new_task', { timeout: 60_000 });
    await expect(thread.getByTestId('request-entry')).toHaveCount(2);
    await expect(thread.getByTestId('request-entry').nth(1)).toContainText('April');
    await expect(thread.getByTestId('plan-card').nth(1)).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(thread.getByTestId('run-card')).toHaveCount(1);

    // ---- The run stays reachable from the thread.
    await run.getByTestId('run-open').click();
    await expect(page).toHaveURL(/#\/runs\/[A-Za-z0-9_-]+/);

    // ---- Old Assistant links land on Tasks; the thread is kept, then deleted.
    await page.evaluate(() => (window.location.hash = '#/assistant'));
    await expect(page).toHaveURL(/#\/tasks/);
    const threads = screen.getByTestId('tasks-thread');
    await expect(threads).toHaveCount(1);
    await threads.first().hover();
    await threads.first().getByTestId('tasks-remove').click();
    await expect(threads).toHaveCount(0);
    expect(model.prompts.filter((p) => p.startsWith('You are an agent')).length).toBeGreaterThanOrEqual(2);
  } finally {
    await model.close();
  }
});

test('Tasks: a file named after "in" that is there already: the plan card asks whether to read it or write to it', async () => {
  // decision 0031: "list each problem reported in notes.md" reads notes.md, or writes the list to it
  test.setTimeout(180_000);
  const model = await scriptedModel();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-notes-'));
  const notes = path.join(folder, 'notes.md');
  fs.writeFileSync(notes, '- The checkout is slow on phones.\n');
  try {
    const { app, page } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const screen = page.getByTestId('tasks-screen');
    const input = screen.getByTestId('tasks-composer').getByTestId('tasks-input');
    await input.fill(`List each problem reported in ${notes}.`);
    await input.press('Enter');
    const plan = screen.getByTestId('tasks-thread-view').getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    const question = plan.getByTestId('plan-question');
    await expect(question).toContainText('notes.md is there already. Should the task read it, or write its result to it');
    await expect(question).toHaveAttribute('data-chosen', '');
    await expect(question.getByTestId('plan-question-option')).toHaveText(['Read notes.md', 'Write to notes.md']);
    const needs = plan.getByTestId('plan-need');
    await expect(needs.and(page.locator('[data-scope="filesystem.write"]'))).toHaveCount(0); // read, as drafted
    await screenshots(app, page, 'tasks-plan-question');

    // ---- The answer: planned again with it, which the planner is told; the choice stays on the card
    await question.locator('[data-testid="plan-question-option"][data-option="1"]').click();
    await expect(question).toHaveAttribute('data-chosen', '1', { timeout: 60_000 });
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(question).toContainText('Planned as you chose: Write to notes.md.');
    await expect(question.getByTestId('plan-question-option')).toHaveText(['Read notes.md']);
    await expect(needs.and(page.locator('[data-scope="filesystem.write"]'))).toHaveCount(1); // now it writes the list
    await screenshots(app, page, 'tasks-plan-question-chosen');
    const planned = model.asked.filter((a) => a.startsWith('Task: List each problem'));
    expect(planned.length).toBe(2);
    expect(planned[1]).toContain(`${notes} is the file to write the result to`);
  } finally {
    await model.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Tasks: a tool built and saved with the version it gets, its versions in Tools, one brought back', async () => {
  test.setTimeout(180_000);
  const model = await scriptedModel();
  try {
    const { app, page } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const composer = page.getByTestId('tasks-composer');
    await composer.getByRole('radio', { name: 'Build a tool' }).click();
    await composer.getByTestId('tasks-input').fill('A tool that copies a notes file into a digest');
    await composer.getByTestId('tasks-send').click();
    const plan = page.getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(plan.getByTestId('plan-step')).toHaveCount(2);
    await expect(plan.locator('[data-testid="plan-step"][data-step="text"] [data-testid="plan-need"]')).toHaveAttribute('data-granted', 'depends');
    const save = plan.getByTestId('save-tool');
    await expect(save.getByTestId('save-tool-name')).toHaveValue('notes_digest');
    await save.getByTestId('save-tool-title').fill('Notes digest');
    await expect(save.getByTestId('save-tool-version')).toHaveAttribute('data-change', 'new');
    await expect(save.getByTestId('save-tool-version')).toContainText('version 1.0.0');
    await screenshots(app, page, 'tasks-tool');
    await save.getByTestId('save-tool-save').click();
    await expect(save.getByTestId('save-tool-saved')).toContainText('Saved notes_digest 1.0.0');
    await expect(save.getByTestId('save-tool-version')).toHaveAttribute('data-change', 'same');

    // A second version, then the first brought back from Tools.
    const second = await page.evaluate((source) => window.ael.tools.save({ tool: { name: 'notes_digest', source: source.replace('into out/digest.txt', 'into the digest') } }), TOOL);
    expect(second).toMatchObject({ ok: true, value: { version: '1.0.1' } });
    await save.getByRole('link', { name: 'Open in Tools' }).click();
    const tool = page.locator('[data-testid="tool-card"][data-tool="tool.notes_digest"]');
    await tool.getByTestId('tool-versions-open').click();
    const versions = page.getByTestId('tool-versions');
    await expect(versions.getByTestId('tool-version')).toHaveCount(2);
    await versions.locator('[data-testid="tool-version"][data-version="1.0.0"]').click();
    await expect(versions.getByTestId('tool-version-source')).toContainText('into out/digest.txt');
    await screenshots(app, page, 'tools-versions');
    await versions.getByTestId('tool-version-restore').click();
    await expect(versions.getByTestId('tool-version-restored')).toContainText('Brought back as version 1.0.2');
    await expect(versions.getByTestId('tool-version')).toHaveCount(3);
  } finally {
    await model.close();
  }
});
