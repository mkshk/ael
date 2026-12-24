// End-to-end tests of the Workspace (M5): a folder opens in the code editor (Eclipse Theia on its
// own editor server), with AEL's language support, a terminal and git; the editor is locked to
// the app; it follows the app's theme; its AEL commands lead into the app.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots, sleep } from './helpers';

const screenshotDir = path.join(__dirname, '..', '..', 'test-results', 'screenshots');

/**
 * Light and dark screenshots of the Workspace with the editor (or a preview) in it. The editor is
 * a separate page over the window, so its picture is drawn onto the app's at the editor area's place.
 */
async function workspaceScreenshots(page: Page, editor: Page, name: string, isTheia = true): Promise<void> {
  fs.mkdirSync(screenshotDir, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await editor.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    if (isTheia) await expect(editor.locator('body')).toHaveClass(new RegExp(`theia-${scheme}`));
    await sleep(400);
    const box = await page.getByTestId('workspace-editor-area').boundingBox();
    if (!box) throw new Error('no editor area');
    const shell = (await page.screenshot()).toString('base64');
    const inner = (await editor.screenshot()).toString('base64');
    const combined = await page.evaluate(
      async ({ shell, inner, x, y }) => {
        const load = (b64: string) =>
          new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = `data:image/png;base64,${b64}`;
          });
        const [a, b] = await Promise.all([load(shell), load(inner)]);
        const canvas = document.createElement('canvas');
        canvas.width = a.width;
        canvas.height = a.height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(a, 0, 0);
        ctx.drawImage(b, Math.round(x * (a.width / window.innerWidth)), Math.round(y * (a.height / window.innerHeight)));
        return canvas.toDataURL('image/png').split(',')[1]!;
      },
      { shell, inner, x: box.x, y: box.y },
    );
    fs.writeFileSync(path.join(screenshotDir, `${name}-${scheme}.png`), Buffer.from(combined, 'base64'));
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await editor.emulateMedia({ colorScheme: null });
}

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** The next folder dialog answers `folder`. */
async function answerFolder(app: ElectronApplication, folder: string): Promise<void> {
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, folder);
}

/** The editor's page: the WebContentsView the app lays over its window. */
async function editorPage(app: ElectronApplication): Promise<Page> {
  for (let i = 0; i < 120; i++) {
    const page = app.windows().find((p) => p.url().startsWith('http://localhost:'));
    if (page) return page;
    await sleep(500);
  }
  throw new Error('the editor page did not appear');
}

/** GET on the editor server without the app's cookie, as another local program would. */
function probe(port: number, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', headers: { host: `localhost:${port}`, ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
  });
}

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** A small web server for the Servers and preview tests: it writes the port it listens on. */
const SERVER_JS = `const http = require('node:http');
const fs = require('node:fs');
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/two') return res.end('<!doctype html><title>Page two</title><h1>Page two</h1>');
  res.end('<!doctype html><title>Hello preview</title><style>body{font:16px system-ui;margin:2rem}@media (prefers-color-scheme:dark){body{background:#1b1b1f;color:#eee}a{color:#9cf}}</style>' +
    '<h1>Hello from the dev server</h1><p><a id="two" href="/two">Page two</a></p><p><a id="away" href="https://example.com/">A page elsewhere</a></p>');
});
server.listen(0, () => fs.writeFileSync('server-port.txt', String(server.address().port)));
`;

/** A folder with an AEL workflow, a Python file and (where git is installed) a repository. */
function makeFolder(workDir: string): string {
  const folder = path.join(workDir, 'project');
  fs.mkdirSync(folder, { recursive: true });
  fs.copyFileSync(path.join(workDir, 'review_invoice.ael'), path.join(folder, 'review_invoice.ael'));
  // The example with a mistyped tool: the engine's checker reports E0301 on line 21.
  const example = fs.readFileSync(path.join(workDir, 'review_invoice.ael'), 'utf8');
  fs.writeFileSync(path.join(folder, 'broken.ael'), example.replace('use filesystem.copy', 'use filesystem.cpy'));
  fs.writeFileSync(path.join(folder, 'app.py'), 'def greet(name: str) -> str:\n    return f"hello {name}"\n');
  fs.writeFileSync(path.join(folder, 'server.js'), SERVER_JS);
  if (hasGit()) {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', ...args], { cwd: folder, stdio: 'ignore' });
    git('init', '-q');
    git('add', 'app.py');
    git('commit', '-qm', 'init');
  }
  return folder;
}

const area = (page: Page) => page.getByTestId('workspace-editor-area');

/** A preview's page: the WebContentsView showing `prefix`. */
async function previewPage(app: ElectronApplication, prefix: string): Promise<Page> {
  for (let i = 0; i < 60; i++) {
    const page = app.windows().find((p) => p.url().startsWith(prefix));
    if (page) return page;
    await sleep(500);
  }
  throw new Error(`no preview of ${prefix}`);
}

/** Opens the folder in the Workspace and answers Theia's trust question; returns the editor's page. */
async function openWorkspace(app: ElectronApplication, page: Page, folder: string): Promise<Page> {
  await nav(page).getByRole('link', { name: 'Workspace' }).click();
  await answerFolder(app, folder);
  await page.getByRole('button', { name: 'Open folder…' }).first().click();
  await expect(area(page)).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  const editor = await editorPage(app);
  await editor.getByRole('button', { name: /Yes, I trust the authors/ }).click({ timeout: 60_000 });
  await expect(editor.locator('#files').getByText('server.js')).toBeVisible({ timeout: 30_000 });
  return editor;
}

/** Runs a command from the editor's command palette, by its exact label. */
async function command(editor: Page, label: string): Promise<void> {
  const input = editor.locator('.quick-input-widget input');
  // The palette closes when focus moves, as it can just after a file opens: open it again then.
  for (let attempt = 1; ; attempt++) {
    await editor.keyboard.press('F1');
    await expect(input).toBeVisible();
    try {
      await input.fill(`>${label}`, { timeout: 5_000 });
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
  const exact = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const row = editor.locator('.quick-input-list .monaco-list-row').filter({ has: editor.locator('.label-name', { hasText: exact }) }).first();
  await expect(row).toBeAttached();
  // Enter runs the focused row. (On CI a focused row was once never "visible" to a click.)
  if (/\bfocused\b/.test((await row.getAttribute('class')) ?? '')) await input.press('Enter');
  else await row.click();
}

test('a folder opens in the Workspace editor: AEL checks, a terminal, git, the app theme, Open in AEL', async () => {
  test.setTimeout(240_000);
  const { app, page, workDir, dataDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const folder = makeFolder(workDir);

  await nav(page).getByRole('link', { name: 'Workspace' }).click();
  await expect(page.getByText('No folder open')).toBeVisible();
  await screenshots(app, page, 'workspace-empty');

  await answerFolder(app, folder);
  await page.getByRole('button', { name: 'Open folder…' }).first().click();
  await expect(area(page)).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('project');
  // CI points AEL_EDITOR_DIR at the assembled bundle, so this runs the editor on the Node.js it ships with.
  const appLog = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  expect(appLog).toContain(`starting the editor server (${process.env.AEL_EDITOR_DIR ? 'override' : 'dev-checkout'})`);

  const editor = await editorPage(app);
  const port = Number(new URL(editor.url()).port);

  // Theia asks before it trusts a folder; extensions start once it is answered.
  await editor.getByRole('button', { name: /Yes, I trust the authors/ }).click({ timeout: 60_000 });
  await expect(editor.locator('#files').getByText('review_invoice.ael')).toBeVisible({ timeout: 30_000 });

  // The editor server answers only the app's page: no cookie, no access; a foreign host is refused.
  expect(await probe(port)).toBe(401);
  expect(await probe(port, { host: `evil.example:${port}` })).toBe(421);

  // AEL support: highlighting, and the engine's checker through the editor token.
  await editor.locator('#files').getByText('broken.ael').dblclick();
  await expect(editor.locator('#theia-statusBar')).toContainText('AEL', { timeout: 30_000 });
  await expect(editor.locator('.view-lines')).toContainText('workflow');
  await expect(editor.locator('#theia-statusBar')).toContainText(/1\s/, { timeout: 30_000 });

  // A terminal, in the folder. (xterm draws on a canvas, so the command leaves a file to check.)
  await command(editor, 'Terminal: Create New Terminal');
  await expect(editor.locator('.terminal-container .xterm').first()).toBeVisible({ timeout: 30_000 });
  await sleep(2000);
  // Theia's terminal on Windows is cmd.exe (it has no default profile), so the check uses node there.
  await editor.keyboard.type(
    process.platform === 'win32'
      ? `node -e "require('fs').writeFileSync('terminal-check.txt', 'ael-' + (40 + 2))"`
      : 'echo ael-$((40+2)) > terminal-check.txt',
  );
  await editor.keyboard.press('Enter');
  const check = path.join(folder, 'terminal-check.txt');
  await expect.poll(() => (fs.existsSync(check) ? fs.readFileSync(check, 'utf8').trim() : ''), { timeout: 30_000 }).toBe('ael-42');
  if (hasGit()) await expect(editor.locator('#theia-statusBar')).toContainText(/main|master/);
  await editor.locator('.theia-tabBar-tab-row .lm-TabBar-tab', { hasText: 'broken.ael' }).first().click();
  await workspaceScreenshots(page, editor, 'workspace-editor');

  // The app's theme reaches the editor (Playwright's own colour-scheme emulation is turned off,
  // so the editor sees what the main process sets).
  await editor.emulateMedia({ colorScheme: null });
  await page.evaluate(() => window.ael.app.setTheme('dark'));
  await expect(editor.locator('body')).toHaveClass(/theia-dark/, { timeout: 15_000 });
  await page.evaluate(() => window.ael.app.setTheme('light'));
  await expect(editor.locator('body')).toHaveClass(/theia-light/, { timeout: 15_000 });

  // A dialog in the app hides the editor (it cannot be drawn over it).
  await page.keyboard.press(`${mod}+K`);
  await expect(page.getByText('The editor is hidden while this dialog is open.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('The editor is hidden while this dialog is open.')).toBeHidden();

  // "Open in AEL" from the editor opens the workflow in the app's own editor.
  // Its tab must be the current one first: broken.ael, open beside it, has the same text.
  await editor.locator('#files').getByText('review_invoice.ael').dblclick();
  await expect(editor.locator('#theia-main-content-panel .lm-TabBar-tab.lm-mod-current')).toContainText('review_invoice.ael', {
    timeout: 15_000,
  });
  await expect(editor.locator('.view-lines')).toContainText('workflow', { timeout: 15_000 });
  // The palette can still close while focus settles on the new editor, and Enter then runs
  // nothing: run the command again until the app shows the file. Opening it twice is harmless.
  await expect(async () => {
    await command(editor, 'AEL: Open in AEL to Run');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('review_invoice.ael', { timeout: 5_000 });
  }).toPass({ timeout: 45_000 });

  // Back to the Workspace, then close the folder: the editor server stops.
  await nav(page).getByRole('link', { name: 'Workspace' }).click();
  await expect(area(page)).toHaveAttribute('data-state', 'ready');
  await page.getByRole('button', { name: 'Close folder' }).click();
  await expect(page.getByText('No folder open')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('workspace-recent')).toContainText('project');
  await expect.poll(() => probe(port).then(() => 'up', () => 'down'), { timeout: 15_000 }).toBe('down');
});

test('a server started in the terminal: Servers lists it, a preview tab shows it, Show output, Stop; Runtimes', async () => {
  test.setTimeout(240_000);
  const { app, page, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const folder = makeFolder(workDir);
  const editor = await openWorkspace(app, page, folder);
  await expect(page.getByTestId('workspace-tab-editor')).toHaveAttribute('aria-current', 'true');

  // A dev server, started in the editor's terminal.
  await command(editor, 'Terminal: Create New Terminal');
  await expect(editor.locator('.terminal-container .xterm').first()).toBeVisible({ timeout: 30_000 });
  await sleep(2000);
  await editor.keyboard.type('node server.js');
  await editor.keyboard.press('Enter');
  const portFile = path.join(folder, 'server-port.txt');
  await expect.poll(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim() !== '', { timeout: 30_000 }).toBe(true);
  const port = Number(fs.readFileSync(portFile, 'utf8').trim());
  expect(await probe(port)).toBe(200);

  // The Servers panel finds it: a descendant of the terminal, listening on this computer.
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  const panel = page.getByTestId('workspace-servers');
  const entry = panel.getByTestId('workspace-server').filter({ hasText: `Port ${port}` });
  await expect(entry).toBeVisible({ timeout: 20_000 });
  await expect(entry).toContainText('node');

  // Preview: a tab of its own, with an address bar; the page is the server's.
  await entry.getByRole('button', { name: 'Preview' }).click();
  await expect(area(page)).toHaveAttribute('data-active', 'p1');
  const tab = page.getByTestId('workspace-tab-p1');
  await expect(tab).toHaveText('Hello preview', { timeout: 15_000 });
  await expect(page.getByLabel('Address of the preview')).toHaveValue(`http://localhost:${port}/`);
  const preview = await previewPage(app, `http://localhost:${port}/`);
  await expect(preview.locator('h1')).toHaveText('Hello from the dev server');
  await workspaceScreenshots(page, preview, 'workspace-preview', false);

  // A local link stays in the preview; Back returns.
  await preview.locator('#two').click();
  await expect(tab).toHaveText('Page two', { timeout: 15_000 });
  await expect(page.getByLabel('Address of the preview')).toHaveValue(`http://localhost:${port}/two`);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(tab).toHaveText('Hello preview', { timeout: 15_000 });

  // A link to another site goes to the system browser; the preview stays where it is.
  await app.evaluate(({ shell }) => {
    (globalThis as { opened?: string[] }).opened = [];
    shell.openExternal = (async (url: string) => {
      (globalThis as { opened?: string[] }).opened!.push(url);
    }) as typeof shell.openExternal;
  });
  // (Clicked from the page: Playwright's click would wait for the navigation the app cancels.)
  await preview.evaluate(() => document.getElementById('away')?.click());
  await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])).toEqual(['https://example.com/']);
  expect(preview.url()).toBe(`http://localhost:${port}/`);

  // Only addresses of this computer open in a preview.
  await panel.getByLabel('Preview an address').fill('example.com');
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Previews show pages of this computer only' })).toBeVisible();

  // Show output: back to the editor, with the server's terminal in view.
  await entry.getByRole('button', { name: 'Show output' }).click();
  await expect(area(page)).toHaveAttribute('data-active', 'editor');
  await expect(page.getByTestId('workspace-tab-editor')).toHaveAttribute('aria-current', 'true');
  await expect(editor.locator('.terminal-container .xterm').first()).toBeVisible();

  // Stop: the server ends, and leaves the list.
  await entry.getByRole('button', { name: `Stop Port ${port}` }).click();
  await expect(entry).toBeHidden({ timeout: 15_000 });
  await expect.poll(() => probe(port).then(() => 'up', () => 'down'), { timeout: 15_000 }).toBe('down');
  await expect(panel).toContainText('No servers yet');

  // The preview of a stopped server says so, with Try again.
  await tab.click();
  await expect(area(page)).toHaveAttribute('data-active', 'p1');
  await page.getByRole('button', { name: 'Reload' }).click();
  await expect(area(page).getByRole('alert')).toContainText('The page did not load', { timeout: 15_000 });
  await expect(area(page).getByRole('button', { name: 'Try again' })).toBeVisible();

  // Closing the tab returns to the editor.
  await page.getByRole('button', { name: /Close the preview of / }).click();
  await expect(tab).toBeHidden();
  await expect(area(page)).toHaveAttribute('data-active', 'editor');

  // Runtimes: Node.js, Python and uv for the terminal, and git (no download here).
  await page.getByRole('button', { name: 'Runtimes', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Runtimes for the terminal' });
  await expect(dialog).toBeVisible();
  for (const id of ['node', 'python', 'uv']) {
    await expect(dialog.getByTestId(`runtime-${id}`)).toHaveAttribute('data-state', 'not-installed');
    await expect(dialog.getByTestId(`runtime-${id}`).getByRole('button', { name: 'Install' })).toBeVisible();
  }
  await expect(dialog.getByTestId('runtime-node')).toContainText('24.24.0');
  if (hasGit()) await expect(dialog.getByTestId('runtime-git')).toContainText(/git version/);
  await expect(page.getByText('The editor is hidden while this dialog is open.')).toBeVisible();
  await screenshots(app, page, 'workspace-runtimes');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
});

/**
 * A model for the coding agent's test: answers turn n of a conversation with replies[n] (the
 * number of the agent's earlier replies in the request), as Ollama's /api/chat does.
 */
async function scriptedModel(replies: unknown[]): Promise<{ url: string; requests: number; close(): Promise<void> }> {
  const state = { requests: 0 };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      const route = `${req.method} ${req.url?.split('?')[0]}`;
      res.setHeader('content-type', 'application/json');
      if (route === 'GET /api/version') return res.end(JSON.stringify({ version: '0.40.25' }));
      if (route === 'GET /api/tags') return res.end(JSON.stringify({ models: [{ name: 'scripted-coder:1', model: 'scripted-coder:1', size: 1, digest: 'f'.repeat(64) }] }));
      if (route !== 'POST /api/chat') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'not found' }));
      }
      state.requests++;
      const body = JSON.parse(text) as { model: string; messages: { role: string }[] };
      const turn = body.messages.filter((m) => m.role === 'assistant').length;
      const reply = replies[Math.min(turn, replies.length - 1)];
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content: JSON.stringify(reply) }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 20 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    get requests() {
      return state.requests;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('the coding agent: allow the folder, approve a diff, always allow a command, the result', async () => {
  test.setTimeout(240_000);
  const echo = 'echo hello-from-agent';
  const model = await scriptedModel([
    { action: 'call', tool: 'workspace.edit', args: { path: 'app.py', edits: [{ old: 'hello {name}', new: 'hi {name}' }] } },
    { action: 'call', tool: 'terminal.run', args: { command: echo } },
    { action: 'call', tool: 'terminal.run', args: { command: echo } },
    { action: 'finish', result: { summary: 'Changed the greeting to hi.', files: ['app.py'] } },
  ]);
  try {
    const { app, page, workDir, dataDir } = await launchDemo({ policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ncoder = "scripted-coder:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const folder = makeFolder(workDir);
    const editor = await openWorkspace(app, page, folder);
    const policyFile = path.join(dataDir, 'profiles', 'default', 'ael.toml');

    // The agent may not work in a folder until the person lets it, with a click.
    await page.getByRole('button', { name: 'Agent', exact: true }).click();
    const panel = page.getByTestId('workspace-agent');
    await expect(panel.getByTestId('agent-intro')).toContainText('You approve each change (as a diff), each commit and each command first');
    await panel.getByRole('button', { name: 'Let the agent work in this folder' }).click();
    await expect(panel.getByLabel('Ask the agent')).toBeVisible();
    const policy = fs.readFileSync(policyFile, 'utf8');
    expect(policy).toContain('[workspace]');
    expect(policy).toContain(JSON.stringify(fs.realpathSync(folder)));
    expect(policy).toContain('[models.roles]');

    // A request: the agent's edit waits, with its diff, before anything is written.
    await panel.getByLabel('Ask the agent').fill('Make the greeting shorter');
    await panel.getByRole('button', { name: 'Send' }).click();
    const turn = panel.getByTestId('agent-turn').first();
    await expect(turn).toContainText('Make the greeting shorter');
    const editApproval = turn.getByTestId('agent-approval').filter({ hasText: 'Change app.py?' });
    await expect(editApproval).toBeVisible({ timeout: 30_000 });
    const diff = editApproval.getByTestId('diff');
    await expect(diff.locator('[data-line="del"]')).toHaveText(['-    return f"hello {name}"']);
    await expect(diff.locator('[data-line="add"]')).toHaveText(['+    return f"hi {name}"']);
    expect(fs.readFileSync(path.join(folder, 'app.py'), 'utf8')).toContain('hello {name}');
    await workspaceScreenshots(page, editor, 'workspace-agent-diff');

    // The same request on the Approvals screen shows the diff too; approved there, the run goes on.
    await nav(page).getByRole('link', { name: 'Approvals' }).click();
    const request = page.getByTestId('approval');
    await expect(request.getByRole('heading', { name: 'Allow Edit a workspace file?' })).toBeVisible();
    await expect(request.getByTestId('diff').locator('[data-line="add"]')).toHaveText(['+    return f"hi {name}"']);
    await screenshots(app, page, 'approvals-diff');
    await request.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toContainText('Approved');
    await expect.poll(() => fs.readFileSync(path.join(folder, 'app.py'), 'utf8'), { timeout: 15_000 }).toContain('hi {name}');

    // Back in the Workspace: the command waits; "Always allow" writes a rule, and Approve runs it.
    await nav(page).getByRole('link', { name: 'Workspace' }).click();
    await page.getByRole('button', { name: 'Agent', exact: true }).click();
    const runApproval = panel.getByTestId('agent-approval').filter({ hasText: 'Run this command?' });
    await expect(runApproval).toBeVisible({ timeout: 30_000 });
    await expect(runApproval.locator('pre')).toHaveText(echo);
    await runApproval.getByRole('button', { name: 'Always allow this command' }).click();
    await expect(runApproval.getByRole('status')).toContainText('Allowed from now on');
    expect(fs.readFileSync(policyFile, 'utf8')).toContain(JSON.stringify(echo));
    await runApproval.getByRole('button', { name: 'Approve' }).click();

    // The same command again runs without asking (the rule); the result ends the request.
    const result = panel.getByTestId('agent-result');
    await expect(result).toContainText('Changed the greeting to hi.', { timeout: 30_000 });
    await expect(result).toContainText('app.py');
    const commands = panel.getByTestId('agent-step').and(page.locator('[data-tool="terminal.run"]'));
    await expect(commands).toHaveCount(2);
    for (const step of await commands.all()) {
      await expect(step).toHaveAttribute('data-state', 'done');
      await expect(step.getByTestId('agent-output')).toContainText('hello-from-agent');
    }
    await expect(panel.getByTestId('agent-step').first()).toHaveAttribute('data-tool', 'workspace.edit');
    await expect(panel.getByTestId('agent-approval')).toHaveCount(0);
    expect(model.requests).toBeGreaterThanOrEqual(4);
    await workspaceScreenshots(page, editor, 'workspace-agent-done');

    // The request is over: the panel offers Send again, not Stop.
    await expect(panel.getByRole('button', { name: 'Send' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  } finally {
    await model.close();
  }
});
