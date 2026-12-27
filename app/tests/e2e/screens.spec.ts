// End-to-end tests of the M2b screens on the demo profile (fixtures/demo.cjs): a real engine,
// real runs of engine/examples, and approvals decided by clicking in the app.
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { settle, startDryRun, startTriageRun, type Tap } from './fixtures/demo.cjs';
import { engineState, launchDemo, mainNow, nav, screenshots, waitOnMainClock, test } from './helpers';

const approvalsLink = (page: Page) => nav(page).getByRole('link', { name: /^Approvals/ });

async function engineGet(tap: Tap, route: string): Promise<any> {
  const response = await fetch(`${tap.url}${route}`, { headers: { Authorization: `Bearer ${tap.app}` } });
  return response.json();
}

test('a run waits for approval, and Approve in the app lets it finish', async () => {
  const { app, page, tap, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await settle(tap, await startDryRun(tap));
  const runId = await startTriageRun(tap, workDir);
  expect(await settle(tap, runId)).toBe('waiting');

  // Home shows the pending approval and the runs; the rail shows the count.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Waiting for you' })).toContainText('Copy file');
  await expect(page.getByRole('region', { name: 'Recent runs' })).toContainText('triage_invoices');
  await expect(page.getByRole('region', { name: 'Recent runs' })).toContainText('summarize_documents');
  await screenshots(app, page, 'home');

  // Runs: the list, filtered by status.
  await nav(page).getByRole('link', { name: 'Runs' }).click();
  await expect(page.getByTestId('runs-table')).toContainText('triage_invoices');
  await page.getByRole('radio', { name: 'Waiting for you' }).click();
  await expect(page.getByTestId('runs-table').locator('tbody tr')).toHaveCount(1);
  await page.getByRole('radio', { name: 'All' }).click();
  await screenshots(app, page, 'runs');

  // The waiting run: graph, the waiting node, and a link to review it.
  await page.getByRole('link', { name: 'triage_invoices' }).click();
  await expect(page.getByTestId('graph-node-flagged')).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 });
  await expect(page.getByTestId('graph-node-text')).toHaveAttribute('data-state', 'succeeded');
  await expect(page.getByTestId('graph-node-filed')).toHaveAttribute('data-state', 'skipped');
  // it is not executing, but it can be ended; it resumes by itself once the approval is decided
  await expect(page.getByRole('button', { name: 'Cancel run' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);
  await page.getByTestId('graph-node-flagged').click();
  await expect(page.getByTestId('inspector')).toHaveAttribute('data-node', 'flagged');
  await expect(page.getByTestId('inspector')).toContainText('filesystem.copy@1.0.0');
  await expect(page.getByTestId('inspector')).toContainText('input.invoice');
  await screenshots(app, page, 'run-waiting');

  // Approvals: the focused request with its exact arguments.
  await page.getByTestId('run-waiting').getByRole('link', { name: 'Review' }).click();
  const approval = page.getByTestId('approval');
  await expect(approval).toHaveAttribute('data-node', 'flagged');
  await expect(approval).toContainText('Allow Copy file?');
  await expect(approval).toContainText('out/reviewed/ACME-acme-2026-11.txt');
  await expect(approval.locator('[data-effect="write"]')).toContainText('Write');
  await screenshots(app, page, 'approval');

  await approval.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');
  await expect(page.getByText('Nothing to approve')).toBeVisible();
  expect(await settle(tap, runId)).toBe('succeeded');
  expect(fs.existsSync(path.join(workDir, 'out', 'reviewed', 'ACME-acme-2026-11.txt'))).toBe(true);
  const decided = await engineGet(tap, `/v1/runs/${runId}`);
  expect(decided.approvals[0]).toMatchObject({ status: 'approved', decided_by: 'app-user' });

  // The run detail updates from its event stream: graph, timeline, outputs.
  await page.goto(`app://ael/index.html#/runs/${runId}`);
  await expect(page.getByTestId('graph-node-flagged')).toHaveAttribute('data-state', 'succeeded', { timeout: 15_000 });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Succeeded');
  await screenshots(app, page, 'run-succeeded');
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await expect(page.getByTestId('timeline')).toContainText('Approved flagged');
  await expect(page.getByTestId('timeline')).toContainText('Run finished: succeeded');
  await expect(page.getByTestId('timeline')).toContainText('Execution 2');
  await screenshots(app, page, 'run-timeline');
  await page.getByRole('tab', { name: 'Inputs and outputs' }).click();
  await expect(page.getByRole('tabpanel')).toContainText('needs_review');
});

test('a decision without a click or key press in the app is refused', async () => {
  const { app, page, tap, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const runId = await startTriageRun(tap, workDir);
  expect(await settle(tap, runId)).toBe('waiting');
  const [request] = (await engineGet(tap, '/v1/approvals')).approvals;

  // Script in the page (like a compromised renderer) calls the bridge directly. No input
  // event reached the window, so the main process does not attach the presence token.
  const decide = () =>
    page.evaluate(
      (r) => window.ael.approvals.decide({ runId: r.run_id, node: r.path, decision: 'approve', argsHash: r.args_hash }),
      request,
    );
  const refused = await decide();
  expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });

  // A click elsewhere does not count once it is older than the window (1.5 s), measured on
  // the clock the gate reads.
  await nav(page).getByRole('link', { name: 'Tools' }).click();
  await waitOnMainClock(app, await mainNow(app), 1_800);
  expect(await decide()).toMatchObject({ ok: false, error: { code: 'presence_required' } });

  // Synthetic clicks from script never reach the main process either.
  // Wait for the request itself first: the screen can show the rail's cached list (polled
  // every 5 s) until its own fetch returns. Waiting for it makes no input events.
  await approvalsLink(page).click();
  const clicked = await mainNow(app);
  const approve = page.getByTestId('approval').getByRole('button', { name: 'Approve' });
  await expect(approve).toBeVisible({ timeout: 15_000 });
  await waitOnMainClock(app, clicked, 1_800);
  const synthetic = await page.evaluate(async () => {
    const approval = document.querySelector('[data-testid="approval"]');
    const button = [...(approval?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.includes('Approve'));
    button?.click();
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    return Boolean(button);
  });
  expect(synthetic).toBe(true);
  await expect(page.getByTestId('approval-outcome')).toHaveText('Click Approve or Deny (or press Enter on it) to decide.');

  const still = await engineGet(tap, '/v1/approvals');
  expect(still.approvals).toHaveLength(1);
  expect(still.approvals[0].status).toBe('pending');
});

test('Deny from the keyboard stops the run at that step', async () => {
  const { page, tap, workDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const runId = await startTriageRun(tap, workDir);
  expect(await settle(tap, runId)).toBe('waiting');
  await approvalsLink(page).click();
  const deny = page.getByTestId('approval').getByRole('button', { name: 'Deny' });
  await deny.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('approval-outcome')).toHaveText('Denied. The run stops at this step.');
  expect(await settle(tap, runId)).toBe('failed');
  const detail = await engineGet(tap, `/v1/runs/${runId}`);
  expect(detail.run.error.type).toBe('ApprovalDenied');
  expect(fs.existsSync(path.join(workDir, 'out', 'reviewed'))).toBe(false);
});

test('a run that asks the person a question waits, shows the question on its page, is answered there; another is cancelled', async () => {
  const { app, page } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const source = 'workflow ask_month {\n  step month { use human.ask question: "Which month?" }\n  output { month = month }\n}\n';
  const start = async (): Promise<string> => {
    const started = (await page.evaluate((s) => window.ael.runs.start({ source: s, workflow: 'ask_month', inputs: {}, mode: 'run' }), source)) as {
      ok: boolean;
      value?: { runId: string };
      error?: unknown;
    };
    if (!started.ok || !started.value) throw new Error(`the run did not start: ${JSON.stringify(started.error)}`);
    return started.value.runId;
  };
  await page.goto(`app://ael/index.html#/runs/${await start()}`);
  // it says what the run waits for, shows the question (decision 0022), and offers no Resume
  const asking = page.getByTestId('run-asking');
  await expect(asking).toContainText('waiting for your answer (month)', { timeout: 15_000 });
  const card = asking.locator('[data-testid="question-card"][data-kind="ask"]');
  await expect(card).toContainText('Which month?');
  await expect(page.getByTestId('graph-node-month')).toHaveAttribute('data-state', 'waiting');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Waiting for you');
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);
  await screenshots(app, page, 'run-asking');
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await expect(page.getByTestId('timeline')).toContainText('month asks you a question');
  await expect(page.getByTestId('timeline')).toContainText('Waiting for your answer to month');
  await card.getByTestId('question-text').fill('March');
  await card.getByTestId('question-text').press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Succeeded', { timeout: 15_000 });
  await expect(asking).toHaveCount(0);

  await page.goto(`app://ael/index.html#/runs/${await start()}`);
  await expect(asking).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Cancel run' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Cancelled', { timeout: 15_000 });
  await expect(asking).toHaveCount(0);
});

test('Tools lists the capabilities by category, with a ranked search and what is ready here', async () => {
  const { app, page } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Tools' }).click();
  await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeVisible();
  await expect(page.locator('[data-tool="filesystem.delete"] [data-effect="irreversible"]')).toContainText('Irreversible');
  // the demo profile names no models: what needs them says so, and why
  const generate = page.locator('[data-tool="llm.generate"]');
  await expect(generate.getByTestId('tool-status')).toHaveAttribute('data-state', 'needs_setup');
  await expect(generate.getByTestId('tool-status-reasons')).toContainText('Setup installs them');
  await expect(page.locator('[data-tool="filesystem.copy"] [data-testid="tool-status"]')).toHaveText('Ready');
  // the human.* tools (M12) are a group of their own, first in the list
  await expect(page.getByRole('heading', { name: 'Asking you', exact: true })).toBeVisible();
  await expect(page.locator('[data-tool="human.ask"]')).toContainText('Ask you');
  await screenshots(app, page, 'tools');
  // Search matches names and descriptions: "filesystem.co" only filesystem.copy.
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('filesystem.co');
  await expect(page.getByTestId('tool-card')).toHaveCount(1);
  await expect(page.getByTestId('tool-card')).toHaveAttribute('data-tool', 'filesystem.copy');
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('');
  await page.getByRole('button', { name: /^Web/ }).click();
  await expect(page.getByTestId('tool-card')).toHaveCount(3);
  await expect(page.locator('[data-tool="feed.read"] [data-testid="tool-status"]')).toHaveText('Ready');
  await expect(page.locator('[data-tool="web.search"]')).toContainText('Needs setup');
  await expect(page.locator('[data-tool="web.search"]')).toContainText('Settings → Web search');
  const fetchCard = page.locator('[data-tool="web.fetch"]');
  await fetchCard.getByRole('button', { name: 'Show details' }).click();
  await expect(fetchCard).toContainText('Returns');
  // browser.fetch renders in the app's own Chromium, so it is ready with nothing to install
  await page.getByRole('button', { name: /^Browser/ }).click();
  await expect(page.locator('[data-tool="browser.fetch"] [data-testid="tool-status"]')).toHaveAttribute('data-state', 'ready');
  // A search in words ranks the engine's tool index: the best matches first. The demo profile has no embed
  // model, so the ranking goes by the words alone, and says so.
  await page.getByRole('button', { name: /^All/ }).click();
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('rename a file');
  await expect(page.getByTestId('tool-ranked')).toHaveAttribute('data-mode', 'keyword');
  await expect(page.getByTestId('tool-ranked-mode')).toHaveText('Ranked by the words of your search');
  await expect(page.getByTestId('tool-card').first()).toHaveAttribute('data-tool', 'filesystem.move');
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('make a zip of my invoices');
  await expect(page.getByTestId('tool-card').first()).toHaveAttribute('data-tool', 'filesystem.zip');
  await screenshots(app, page, 'tools-search');
});

test('Settings shows models, policy and data folder; theme and density apply', async () => {
  const { app, page, dataDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByText('No model roles are configured in this profile')).toBeVisible();
  await expect(page.getByTestId('policy-describe')).toContainText('approval required for: filesystem.copy, filesystem.write');
  await expect(page.getByTestId('data-folder')).toHaveText(dataDir);
  await screenshots(app, page, 'settings');

  await page.getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('radio', { name: 'Compact' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');

  await page.getByRole('button', { name: 'Third-party licences' }).click();
  await expect(page.getByRole('dialog', { name: 'Third-party licences' })).toContainText('@xyflow/react');
  await page.keyboard.press('Escape');
  await page.getByRole('radio', { name: 'System' }).click();
  await page.getByRole('radio', { name: 'Comfortable' }).click();
});

test('the command palette opens with Ctrl+K and reaches every screen', async () => {
  const { app, page } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  const palette = page.getByRole('dialog');
  await expect(palette.getByPlaceholder('Type a command or search…')).toBeFocused();
  await page.keyboard.type('tools');
  await screenshots(app, page, 'palette');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.getByRole('heading', { level: 1, name: 'Tools' })).toBeVisible();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  await page.keyboard.type('automations');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('automations-screen')).toBeVisible();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  await page.keyboard.type('theme: dark');
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the keyboard reaches the rail with a visible focus ring, and reduced motion stops the transitions', async () => {
  const { page } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  // Tab from the top of the page reaches the rail's links in order, and each one shows the focus ring
  // (styles/app.css, :focus-visible): docs/accessibility.md, "Keyboard".
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const links = nav(page).getByRole('link');
  const first = (await links.first().textContent())?.trim();
  let reached = false;
  for (let i = 0; i < 20 && !reached; i += 1) {
    await page.keyboard.press('Tab');
    reached = await links.first().evaluate((el) => el === document.activeElement);
  }
  expect(reached, `Tab reaches the rail's first link (${first})`).toBe(true);
  for (const link of [links.nth(0), links.nth(1)]) {
    await expect(link).toBeFocused();
    const ring = await link.evaluate((el) => {
      const style = getComputedStyle(el);
      return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });
    expect(ring.style).toBe('solid');
    expect(ring.width).toBeGreaterThanOrEqual(2);
    await page.keyboard.press('Tab');
  }
  await page.keyboard.press('Shift+Tab');
  await expect(links.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const durations = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    return [root.getPropertyValue('--ael-duration-fast').trim(), root.getPropertyValue('--ael-duration-normal').trim()];
  });
  expect(durations.map((d) => parseFloat(d)), `durations with reduced motion: ${durations.join(', ')}`).toEqual([0, 0]);
});
