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
 * Light and dark screenshots of the Workspace with the editor in it. The editor is a separate
 * page over the window, so its picture is drawn onto the app's at the editor area's place.
 */
async function workspaceScreenshots(page: Page, editor: Page, name: string): Promise<void> {
  fs.mkdirSync(screenshotDir, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await editor.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await expect(editor.locator('body')).toHaveClass(new RegExp(`theia-${scheme}`));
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

/** A folder with an AEL workflow, a Python file and (where git is installed) a repository. */
function makeFolder(workDir: string): string {
  const folder = path.join(workDir, 'project');
  fs.mkdirSync(folder, { recursive: true });
  fs.copyFileSync(path.join(workDir, 'review_invoice.ael'), path.join(folder, 'review_invoice.ael'));
  // The example with a mistyped tool: the engine's checker reports E0301 on line 21.
  const example = fs.readFileSync(path.join(workDir, 'review_invoice.ael'), 'utf8');
  fs.writeFileSync(path.join(folder, 'broken.ael'), example.replace('use filesystem.copy', 'use filesystem.cpy'));
  fs.writeFileSync(path.join(folder, 'app.py'), 'def greet(name: str) -> str:\n    return f"hello {name}"\n');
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

/** Runs a command from the editor's command palette, by its exact label. */
async function command(editor: Page, label: string): Promise<void> {
  await editor.keyboard.press('F1');
  const input = editor.locator('.quick-input-widget input');
  await expect(input).toBeVisible();
  await input.fill(`>${label}`);
  const exact = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  await editor.locator('.quick-input-list .monaco-list-row').filter({ has: editor.locator('.label-name', { hasText: exact }) }).first().click();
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
  await editor.keyboard.type(
    process.platform === 'win32' ? '"ael-" + (40+2) | Out-File -Encoding ascii terminal-check.txt' : 'echo ael-$((40+2)) > terminal-check.txt',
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
  await editor.locator('#files').getByText('review_invoice.ael').dblclick();
  await expect(editor.locator('.view-lines')).toContainText('workflow', { timeout: 15_000 });
  await command(editor, 'AEL: Open in AEL to Run');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('review_invoice.ael', { timeout: 15_000 });

  // Back to the Workspace, then close the folder: the editor server stops.
  await nav(page).getByRole('link', { name: 'Workspace' }).click();
  await expect(area(page)).toHaveAttribute('data-state', 'ready');
  await page.getByRole('button', { name: 'Close folder' }).click();
  await expect(page.getByText('No folder open')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('workspace-recent')).toContainText('project');
  await expect.poll(() => probe(port).then(() => 'up', () => 'down'), { timeout: 15_000 }).toBe('down');
});
