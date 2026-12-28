// The coding tools in a task (M14, docs/decisions/0023), with a scripted model: a folder attached to the request
// for code; the planned block scaffolds a static site there (the new project asks, with its files), changes its
// page without a click (a project the task created), runs its tests (the command asks, and its card shows that
// change), and starts its dev server (asks; keeps running). The run card lists the server: its page opens in the
// browser, its output shows, Stop stops it. Light and dark screenshots, each checked with axe.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { engineState, launchDemo, nav, removeLater, screenshots, test } from './helpers';

type Message = { role: string; content: string };

const INTRO = 'A new site. Edit public/index.html to change this page.';
const CHANGED = 'Fresh bread every morning, from 7 o’clock.';

/** The planner and the block's loop agent, as Ollama's /api/chat: the agent's next call follows its last result. */
function reply(messages: Message[], work: string, port: number): unknown {
  const system = messages[0]?.content ?? '';
  const site = path.join(work, 'bakery');
  if (system.startsWith('You plan tasks for AEL'))
    return {
      name: 'bakery_site',
      description: 'Make a small website for the bakery in the attached folder and show it',
      inputs: [],
      permissions: ['workspace.read', 'workspace.write', 'terminal.run'].map((scope) => ({ scope, resources: [work] })),
      blocks: [
        {
          name: 'site',
          objective: 'Make a static website for the bakery in the attached folder, say when it opens, test it and start its preview',
          tools: ['code.new_project', 'code.edit', 'code.test', 'process.start'],
          after: [],
          output: 'String',
          turns: 8,
        },
      ],
      outputs: [{ name: 'report', value: 'site' }],
    };
  if (system.startsWith('You are an agent inside an AEL task')) {
    const turns = messages.filter((m) => m.role === 'assistant').length;
    const calls = [
      { say: 'Creating the site', calls: [{ tool: 'code.new_project', args: { template: 'static-site', name: 'bakery', path: work, title: 'The Bakery' } }] },
      { say: 'Saying when it opens', calls: [{ tool: 'code.edit', args: { path: path.join(site, 'public', 'index.html'), edits: [{ old: INTRO, new: CHANGED }] } }] },
      { say: 'Running its tests', calls: [{ tool: 'code.test', args: { path: site } }] },
      { say: 'Starting its preview', calls: [{ tool: 'process.start', args: { command: `npm run dev -- ${port}`, cwd: site, ready_port: port } }] },
    ];
    const next = calls[turns];
    if (next) return { ...next, action: 'call' };
    return { say: 'The site is running', action: 'finish', result: `The bakery's site is running at http://localhost:${port}/` };
  }
  return { error: 'unexpected prompt' };
}

async function scriptedModel(work: string, port: number): Promise<{ url: string; close(): Promise<void> }> {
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
      const answer = reply(body.messages, work, port);
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content: JSON.stringify(answer) }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 40 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: modelPort } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${modelPort}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A free port on this machine for the dev server (`npm run dev -- <port>`). */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test('Tasks: a site scaffolded in a folder given for code, changed, tested and previewed, its server stopped', async () => {
  test.setTimeout(240_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-code-'));
  removeLater(root);
  const work = fs.realpathSync(root);
  const port = await freePort();
  const model = await scriptedModel(work, port);
  try {
    const { app, page } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"` });
    await app.evaluate(({ dialog, shell }, chosen) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
      const opened: string[] = [];
      (globalThis as { opened?: string[] }).opened = opened;
      shell.openExternal = (async (url: string) => void opened.push(url)) as typeof shell.openExternal;
    }, work);
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const screen = page.getByTestId('tasks-screen');
    const composer = screen.getByTestId('tasks-composer');

    // ---- The folder, attached for code: "may write" no longer applies, the coding tools do.
    await composer.getByTestId('tasks-attach-folder').click();
    const chip = composer.getByTestId('composer-attachments').locator('li');
    await expect(chip).toContainText(path.basename(work));
    await chip.getByTestId('composer-folder-code').check();
    await expect(chip.getByTestId('composer-folder-write')).toBeDisabled();
    await composer.getByTestId('tasks-input').fill('Make a small website for my bakery in this folder and show it to me');
    await composer.getByTestId('tasks-input').press('Enter');
    const thread = screen.getByTestId('tasks-thread-view');
    await expect(thread.getByTestId('request-attachments')).toContainText('for code');
    const plan = thread.getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await plan.getByTestId('plan-start').click();
    const run = thread.getByTestId('run-card');

    // ---- The new project asks, with the files it will create.
    const approval = run.getByTestId('approval-card');
    await expect(approval.getByTestId('new-project-preview')).toBeVisible({ timeout: 60_000 });
    await expect(approval.getByTestId('new-project-files')).toContainText('public/index.html');
    await approval.getByTestId('approval-approve').click();

    // ---- Its change goes in without a click; the test command asks and shows it.
    const command = run.getByTestId('approval-card').getByTestId('command-preview');
    await expect(command).toBeVisible({ timeout: 60_000 });
    await expect(command.getByTestId('command-text')).toHaveText('npm test');
    await expect(command).toHaveAttribute('data-where', 'host');
    await expect(command.getByTestId('command-changes-files')).toContainText('index.html');
    await expect(command.getByTestId('command-changes')).toContainText('Fresh bread every morning');
    await expect(run.getByTestId('run-block-unreviewed')).toContainText('1 change went in without a click');
    expect(fs.readFileSync(path.join(work, 'bakery', 'public', 'index.html'), 'utf8')).toContain(CHANGED);
    await screenshots(app, page, 'tasks-code-command');
    await run.getByTestId('approval-card').getByTestId('approval-approve').click();

    // ---- The dev server asks (it keeps running), then the run card lists it.
    const start = run.getByTestId('approval-card').getByTestId('command-preview');
    await expect(start.getByTestId('command-text')).toHaveText(`npm run dev -- ${port}`, { timeout: 60_000 });
    await run.getByTestId('approval-card').getByTestId('approval-approve').click();
    await expect(run).toHaveAttribute('data-phase', 'succeeded', { timeout: 60_000 });
    await expect(run.getByTestId('run-result')).toContainText(`http://localhost:${port}/`);
    const server = run.getByTestId('run-process');
    await expect(server).toHaveAttribute('data-status', 'running', { timeout: 30_000 });
    await expect(server.getByTestId('run-process-command')).toHaveText(`npm run dev -- ${port}`);
    const served = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    expect(served).toContain(CHANGED);
    await server.getByTestId('run-process-output-toggle').click();
    await expect(server.getByTestId('run-process-output')).toContainText(`localhost:${port}`);
    await screenshots(app, page, 'tasks-code-server');

    // ---- Its page opens in the browser; Stop stops it.
    await server.getByTestId('run-process-open').click();
    await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])).toEqual([`http://localhost:${port}/`]);
    await server.getByTestId('run-process-stop').click();
    await expect(server).toHaveAttribute('data-status', 'exited', { timeout: 30_000 });
    await expect(server.getByTestId('run-process-state')).toHaveText('stopped by you');
    await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'up', () => 'down'), { timeout: 15_000 }).toBe('down');
  } finally {
    await model.close();
  }
});
