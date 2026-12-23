// End-to-end tests of the editor (M2c) on the demo profile: files come through native
// dialogs (stubbed here in the main process, where they are shown), the engine checks the
// text as it is typed, and runs start from the editor, with approvals clicked in the app.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { settle } from './fixtures/demo.cjs';
import { engineState, launch, launchDemo, nav, screenshots } from './helpers';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** The next Open dialog answers `file`; the next Save dialog answers `saveAs`. */
async function answerDialogs(app: ElectronApplication, answers: { open?: string; saveAs?: string }): Promise<void> {
  await app.evaluate(({ dialog }, { open, saveAs }) => {
    if (open) dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [open] })) as typeof dialog.showOpenDialog;
    if (saveAs) dialog.showSaveDialog = (async () => ({ canceled: false, filePath: saveAs })) as typeof dialog.showSaveDialog;
  }, answers);
}

const content = (page: Page) => page.getByTestId('code-editor').locator('.cm-content');
const problems = (page: Page) => page.getByTestId('problems');
const problemsStatus = (page: Page) => page.getByTestId('problems-status');

/** Replaces the editor's whole text, as a paste would. */
async function replaceText(page: Page, text: string): Promise<void> {
  await content(page).click();
  await page.keyboard.press(`${mod}+A`);
  await page.keyboard.insertText(text);
}

test('a workflow opened in the editor is checked as it is typed, fixed, saved and run for real with an approval', async () => {
  const { app, page, tap, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const file = path.join(workDir, 'review_invoice.ael');
  const original = fs.readFileSync(file, 'utf8');

  await nav(page).getByRole('link', { name: 'Editor' }).click();
  await expect(page.getByText('No workflow open')).toBeVisible();
  await answerDialogs(app, { open: file });
  await page.getByTestId('documents').locator('..').getByRole('button', { name: 'Open…' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('review_invoice.ael');
  await expect(problemsStatus(page)).toHaveText('No problems', { timeout: 15_000 });
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-dirty', 'false');

  // A typo in a tool name: marked in the text and listed under Problems, with the line.
  await replaceText(page, original.replace('use filesystem.copy', 'use filesystem.cpy'));
  // (An unknown tool also makes the step look read-only, so its unused result is a warning.)
  await expect(problems(page).getByTestId('problem')).toHaveCount(2, { timeout: 15_000 });
  await expect(problemsStatus(page)).toHaveText('2 problems');
  const problem = problems(page).locator('[data-code="E0301"]');
  await expect(problem).toContainText("unknown capability 'filesystem.cpy'");
  await expect(problem).toContainText("did you mean 'filesystem.copy'?");
  await expect(problem).toContainText('Line 21, column 9');
  await expect(problems(page).locator('[data-code="W0202"]')).toContainText('Line 20, column 3');
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-dirty', 'true');
  await expect(page.getByTestId('documents').getByText('Unsaved changes')).toBeAttached();
  await screenshots(app, page, 'editor-problems');

  // Problems jumps to the place; the mark's tooltip offers the hint's fix.
  await problem.click();
  await expect(page.getByTestId('code-editor').locator('.cm-activeLine')).toContainText('use filesystem.cpy');
  await page.getByTestId('code-editor').locator('.cm-lintRange-error').hover();
  const tooltip = page.getByTestId('code-editor').locator('.cm-tooltip-lint');
  await expect(tooltip).toContainText("did you mean 'filesystem.copy'?");
  await tooltip.getByRole('button', { name: 'Use filesystem.copy' }).click();
  await expect(problemsStatus(page)).toHaveText('No problems', { timeout: 15_000 });

  // Save writes the file the person opened; the draft goes.
  await page.keyboard.press(`${mod}+S`);
  await expect(page.getByTestId('editor-notice')).toHaveText('Saved review_invoice.ael.');
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-dirty', 'false');
  expect(fs.readFileSync(file, 'utf8')).toBe(original);

  // Run: the engine compiles it; the form shows the input, the effect and the working folder.
  await page.getByRole('button', { name: 'Run…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run review_invoice' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole('radio', { name: 'Run', exact: true })).toHaveAttribute('data-state', 'on');
  await expect(dialog.getByLabel(/^invoice/)).toHaveAttribute('placeholder', 'data/invoices/acme-2026-11.txt');
  await expect(dialog).toContainText('Default: "data/invoices/acme-2026-11.txt"');
  await expect(dialog.locator('[data-effect="write"]')).toBeVisible();
  await expect(dialog.getByTestId('run-workdir')).toHaveText(workDir);
  await dialog.getByText('Plan').click();
  await expect(dialog.getByTestId('run-plan')).toContainText('filesystem.copy');
  await screenshots(app, page, 'editor-run');
  await dialog.getByRole('button', { name: 'Run', exact: true }).click();

  // The run detail opens; the copy waits for an approval clicked in the app.
  await expect(page).toHaveURL(/#\/runs\/[0-9a-f-]+/);
  const runId = /#\/runs\/([^?]+)/.exec(page.url())![1]!;
  await expect(page.getByTestId('graph-node-reviewed')).toHaveAttribute('data-state', 'waiting', { timeout: 30_000 });
  await page.getByTestId('run-waiting').getByRole('link', { name: 'Review' }).click();
  await page.getByTestId('approval').getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');
  expect(await settle(tap, runId)).toBe('succeeded');
  // It ran in the file's folder: the copy is next to the workflow.
  expect(fs.readFileSync(path.join(workDir, 'out', 'reviewed', 'acme-2026-11.txt'), 'utf8')).toContain('ACME');
});

test('a new workflow dry-runs, its draft survives a restart, and Save as names it', async () => {
  const { app, page, dataDir, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Editor' }).click();
  await page.getByRole('button', { name: 'New workflow' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Untitled 1');
  await expect(problemsStatus(page)).toHaveText('No problems', { timeout: 15_000 });

  // Dry run: the template needs no input; nothing real is touched.
  await page.getByRole('button', { name: 'Dry run' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run untitled' });
  await expect(dialog.getByTestId('run-mode-help')).toHaveText('Tries the workflow on sample results. Nothing is read, written or sent.');
  await dialog.getByRole('button', { name: 'Start dry run' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Succeeded', { timeout: 30_000 });

  // Unsaved text is a draft on disk shortly after typing stops.
  await nav(page).getByRole('link', { name: 'Editor' }).click();
  await content(page).click();
  await page.keyboard.press(`${mod}+End`);
  await page.keyboard.insertText('\n// kept as a draft\n');
  const id = await page.evaluate(async () => {
    const list = await window.ael.editor.list();
    return list.ok ? list.value[0]!.id : '';
  });
  const draft = path.join(dataDir, 'editor', 'drafts', `${id}.ael`);
  await expect.poll(() => fs.existsSync(draft) && fs.readFileSync(draft, 'utf8').includes('// kept as a draft')).toBe(true);
  await app.close();

  const again = await launch({}, dataDir);
  await nav(again.page).getByRole('link', { name: 'Editor' }).click();
  await expect(again.page.getByRole('heading', { level: 1 })).toHaveText('Untitled 1');
  await expect(content(again.page)).toContainText('// kept as a draft');
  await expect(again.page.getByTestId('save-state')).toHaveAttribute('data-dirty', 'true');

  // Closing it asks first; Cancel keeps it.
  await again.page.getByRole('button', { name: 'Close Untitled 1' }).click();
  const confirm = again.page.getByRole('dialog', { name: 'Close Untitled 1 without saving?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();

  // Save on an untitled workflow asks where, suggesting its workflow's name.
  const target = path.join(workDir, 'hello.ael');
  await answerDialogs(again.app, { saveAs: target });
  await again.page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(again.page.getByRole('heading', { level: 1 })).toHaveText('hello.ael');
  await expect(again.page.getByTestId('save-state')).toHaveAttribute('data-dirty', 'false');
  expect(fs.readFileSync(target, 'utf8')).toContain('// kept as a draft');
  expect(fs.existsSync(draft)).toBe(false);

  // Closing a saved workflow needs no question.
  await again.page.getByRole('button', { name: 'Close hello.ael' }).click();
  await expect(again.page.getByText('No workflow open')).toBeVisible();
  await screenshots(again.app, again.page, 'editor-empty');
});

test('the editor bridge takes document ids, never paths', async () => {
  const { page } = await launch();
  await expect(engineState(page)).toBeVisible();
  const answers = await page.evaluate(async () => {
    const outcome = async (work: () => Promise<unknown>) => {
      try {
        return { value: await work() };
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const editor = window.ael.editor as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const runs = window.ael.runs as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    return {
      unknown: await outcome(() => editor.read!('d000000000000')),
      path: await outcome(() => editor.read!('/etc/passwd')),
      draftPath: await outcome(() => editor.draft!({ id: 'd000000000000', source: 'x', path: '/tmp/x.ael' })),
      runWorkdir: await outcome(() => runs.start!({ source: 'workflow w {}', workflow: 'w', inputs: {}, mode: 'run', workdir: '/' })),
    };
  });
  expect(answers.unknown).toEqual({ value: { ok: false, error: { code: 'not_found', message: 'That document is not open any more.' } } });
  // (Open takes no arguments at all: the bridge passes none on, so a path cannot get through.)
  for (const refused of [answers.path, answers.draftPath, answers.runWorkdir]) {
    expect(refused).toMatchObject({ thrown: expect.stringContaining('invalid arguments') });
  }
});

test('typing over a selection replaces it in the editor, not through the browser', async () => {
  const { page } = await launch();
  await nav(page).getByRole('link', { name: 'Editor' }).click();
  await page.getByRole('button', { name: 'New workflow' }).click();
  await expect(content(page)).toContainText('workflow untitled');
  await content(page).click();
  // A typed character over the whole text (Chromium's own edit would add a blocked style).
  await page.keyboard.press(`${mod}+A`);
  await page.keyboard.press('x');
  await expect(content(page)).toHaveText('x');
  await page.keyboard.press(`${mod}+Z`);
  await expect(content(page)).toContainText('workflow untitled');
  // An opening bracket wraps the selection, as it does when CodeMirror reads typed text.
  await page.keyboard.press(`${mod}+Home`);
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('(');
  await expect(content(page).locator('.cm-line').first()).toHaveText('(// A new workflow. The editor checks it as you type; Dry run tries it on sample results.)');
});
