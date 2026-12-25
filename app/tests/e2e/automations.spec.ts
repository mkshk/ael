// The Automations screen (main/automations.ts, main/background.ts; docs/decisions/0014, items 7–13):
// a schedule saved with the SHA-256 of its workflow and run now; a webhook whose token is shown once,
// kept only as its SHA-256, and that starts a run when called with it; an edited workflow waits until
// confirmed again; turning one off, pausing all, removing them.
//
// "Start AEL when I log in" is not clicked here: it would add a real login item on the test machine.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots, sleep } from './helpers';

const WORKFLOW = `workflow note {
  input { path: String = "none"  word: String = "hi" }
  output { got = input.path  word = input.word }
}
`;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The policy text, once the engine answers (saving or removing a key restarts it). */
async function policyText(page: Page): Promise<string> {
  for (let i = 0; ; i++) {
    const answer = (await page.evaluate(() => window.ael.policy.get())) as { ok: boolean; value?: { text: string }; error?: unknown };
    if (answer.ok && answer.value) return answer.value.text;
    if (i >= 150) throw new Error(`the policy cannot be read: ${JSON.stringify(answer.error)}`);
    await sleep(200);
  }
}

async function finished(page: Page, id: string): Promise<{ status: string; outputs: Record<string, unknown>; error?: unknown }> {
  for (let i = 0; i < 150; i++) {
    const detail = (await page.evaluate((runId) => window.ael.runs.get(runId), id)) as { ok: boolean; value?: any };
    if (detail.ok && ['succeeded', 'failed', 'cancelled'].includes(detail.value.run.status)) return { ...detail.value.run, outputs: detail.value.outputs };
    await sleep(200);
  }
  throw new Error(`run ${id} did not finish`);
}

test('automations: a schedule run now, a webhook called with its token, an edited workflow confirmed again, off, paused and removed', async () => {
  test.setTimeout(240_000);
  const port = await freePort();
  const { app, page, workDir } = await launchDemo({ policyExtra: `[webhooks]\nport = ${port}` });
  const file = path.join(workDir, 'note.ael');
  fs.writeFileSync(file, WORKFLOW);
  // The system's file dialog answers with the workflow (it is shown in the main process).
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as unknown as typeof dialog.showOpenDialog;
  }, file);
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Automations' }).click();
  const screen = page.getByTestId('automations-screen');
  await expect(screen.getByTestId('automations-empty')).toBeVisible();
  await expect(screen.getByTestId('automations-at-login')).not.toBeChecked();

  // ---- A schedule, with one input fixed.
  await screen.getByTestId('automation-add').click();
  const form = screen.getByTestId('automation-form');
  await form.getByTestId('automation-name').fill('Morning');
  await expect(form.getByTestId('automation-name')).toHaveValue('morning');
  await form.getByTestId('automation-choose-workflow').click();
  await expect(form.getByTestId('automation-workflow')).toHaveText(file);
  await form.getByTestId('automation-preset').selectOption('0 9 * * 1-5');
  await expect(form.getByTestId('automation-schedule')).toHaveValue('0 9 * * 1-5');
  await form.locator('[data-testid="automation-input-value"][data-input="word"]').fill('morning');
  await screenshots(app, page, 'automations-form');
  await form.getByTestId('automation-save').click();
  await expect(form).toHaveCount(0);
  const morning = screen.locator('[data-testid="automation"][data-name="morning"]');
  await expect(morning).toHaveAttribute('data-on', 'true');
  const policy = await policyText(page);
  expect(policy).toContain(
    [
      '[[triggers]]',
      'name = "morning"',
      `workflow = ${JSON.stringify(file)}`,
      `sha256 = "${sha(WORKFLOW)}"`,
      'schedule = "0 9 * * 1-5"',
      'inputs = { word = "morning" }',
    ].join('\n'),
  );

  // Run it now: the run gets the fixed input.
  await morning.getByTestId('automation-run').click();
  await expect(morning.getByTestId('automation-started')).toBeVisible();
  await expect(morning.getByTestId('automation-last-run')).toBeVisible({ timeout: 30_000 });
  const info = (await page.evaluate(() => window.ael.automations.info())) as { ok: true; value: { triggers: { name: string; lastRun: { id: string } | null }[] } };
  const ranId = info.value.triggers.find((t) => t.name === 'morning')!.lastRun!.id;
  const ran = await finished(page, ranId);
  expect(ran.status, JSON.stringify(ran.error)).toBe('succeeded');
  expect(ran.outputs).toEqual({ got: 'none', word: 'morning' });

  // ---- A webhook: the token is shown once and only its SHA-256 is kept.
  await screen.getByTestId('automation-add').click();
  await form.getByTestId('automation-name').fill('hook');
  await form.getByTestId('automation-kind').selectOption('webhook');
  await form.getByTestId('automation-choose-workflow').click();
  await expect(form.getByTestId('automation-workflow')).toHaveText(file);
  await form.getByTestId('automation-save').click();
  const notice = screen.getByTestId('automation-token');
  await expect(notice).toBeVisible();
  const token = (await notice.getByTestId('automation-token-value').textContent())!.trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  const withHook = await policyText(page);
  expect(withHook).toContain(`webhook = true\ntoken_sha256 = "${sha(token)}"`);
  expect(withHook).not.toContain(token);
  await screenshots(app, page, 'automations-token');
  await notice.getByTestId('automation-token-done').click();
  await expect(notice).toHaveCount(0);

  const hookUrl = `http://127.0.0.1:${port}/hooks/hook`;
  const call = (bearer: string, body: unknown) =>
    fetch(hookUrl, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let answer: Response | null = null;
  for (let i = 0; i < 50; i++) {
    try {
      answer = await call('0'.repeat(64), {});
      break;
    } catch {
      await sleep(200); // the engine starts listening when it applies the policy
    }
  }
  expect(answer?.status).toBe(401);
  answer = await call(token, { path: '/tmp/in.txt' });
  expect(answer.status).toBe(202);
  const called = await finished(page, ((await answer.json()) as { run_id: string }).run_id);
  expect(called.status, JSON.stringify(called.error)).toBe('succeeded');
  expect(called.outputs).toEqual({ got: '/tmp/in.txt', word: 'hi' });

  // ---- An edited workflow waits until the person confirms it again.
  fs.writeFileSync(file, `${WORKFLOW}# edited\n`);
  await expect(morning.getByTestId('automation-confirm')).toBeVisible({ timeout: 30_000 });
  await expect(morning.getByTestId('automation-problem')).toContainText('changed since the automation was saved');
  await expect(morning.getByTestId('automation-run')).toBeDisabled();
  await morning.getByTestId('automation-confirm').click();
  await expect(morning.getByTestId('automation-confirm')).toHaveCount(0);
  // The webhook names the same file: it waits too, until confirmed.
  const hook = screen.locator('[data-testid="automation"][data-name="hook"]');
  await hook.getByTestId('automation-confirm').click();
  await expect(hook.getByTestId('automation-confirm')).toHaveCount(0);
  expect(await policyText(page)).toContain(`sha256 = "${sha(`${WORKFLOW}# edited\n`)}"`);
  // The webhook keeps its token when the other automation changes.
  expect(await policyText(page)).toContain(`token_sha256 = "${sha(token)}"`);

  // ---- Off, paused, removed.
  await morning.getByTestId('automation-toggle').click();
  await expect(morning).toHaveAttribute('data-on', 'false');
  expect(await policyText(page)).toMatch(/name = "morning"[^[]*\non = false\n/);
  await screen.getByTestId('automations-pause').click();
  await expect(screen.getByTestId('automations-paused')).toBeVisible();
  await screenshots(app, page, 'automations');
  await screen.getByTestId('automations-resume').click();
  await expect(screen.getByTestId('automations-paused')).toHaveCount(0);
  for (const name of ['morning', 'hook']) {
    await screen.locator(`[data-testid="automation"][data-name="${name}"]`).getByTestId('automation-remove').click();
    await expect(screen.locator(`[data-testid="automation"][data-name="${name}"]`)).toHaveCount(0);
  }
  await expect(screen.getByTestId('automations-empty')).toBeVisible();
  expect(await policyText(page)).not.toContain('[[triggers]]');
});
