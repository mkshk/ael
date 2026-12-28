// AEL's browser (main/browsing/, engine ael.browsing, docs/decisions/0024), with a scripted model and a local test
// site: a task planned with the site on its plan card, Start, the agent opens the site and hands the window over to
// sign in (human.handoff), the person signs in in the task's window and presses Hand back, the agent fills in the
// form and asks before saving it, the person approves in the thread, the site has the new address, and the window
// closes with the run. Then Settings → Browser lists the site's sign-in and clears it. The site's log is the ground
// truth: what reached it, with which cookie. Light and dark screenshots, each checked with axe.
import { expect } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots, test } from './helpers';
import { barShots, inTab, PASSWORD, scriptedModel, site, USER, windowPage } from './fixtures/shop';

test('Browser: the site on the plan, a sign-in by the person in the task’s window, a form filled by the agent, Save approved', async () => {
  test.setTimeout(300_000);
  const shop = await site();
  const model = await scriptedModel(() => shop.port);
  try {
    const { app, page } = await launchDemo({
      policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"\n\n[web]\nmin_interval = "0s"`,
    });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const site = `localhost:${shop.port}`;

    // ---- The request: a plan with the site on it.
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const screen = page.getByTestId('tasks-screen');
    const input = screen.getByTestId('tasks-input');
    await input.fill(`Update my address on ${site}: sign in, set my name to Ada Lovelace and my address to 12 Analytical Way, and save`);
    await input.press('Enter');
    const thread = screen.getByTestId('tasks-thread-view');
    const plan = thread.getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(plan.getByTestId('plan-site')).toHaveText([site]);
    await expect(plan.getByTestId('plan-missing')).toHaveCount(0); // Start grants the site
    await screenshots(app, page, 'browsing-plan');

    // ---- Start: the agent opens the site, which wants a sign-in, and hands the window over.
    await plan.getByTestId('plan-start').click();
    const run = thread.getByTestId('run-card');
    const handoff = run.locator('[data-testid="question-card"][data-kind="handoff"]');
    await expect(handoff).toContainText('Sign in to the test shop', { timeout: 90_000 });
    await expect(handoff.getByTestId('question-site')).toHaveCount(0); // no address given: the page it is on
    const bar = await windowPage(app, (url) => url.endsWith('/browser-bar.html'));
    expect(await inTab<string>(app, `http://${site}/login`, 'document.title')).toBe('Sign in · Test shop');
    await expect(bar.locator('body')).toHaveClass('person');
    await expect(bar.locator('#label')).toHaveText(/Update my address/);
    await expect(bar.locator('#status')).toContainText('Sign in to the test shop');
    await expect(bar.locator('#hand')).toBeVisible();
    await handoff.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'browsing-handoff');
    await barShots(bar, 'browsing-bar-person');
    expect(shop.log).toContain('GET /account');
    expect(shop.log).toContain('GET /login');

    // ---- The person signs in, in the task's window; the agent never sees the password.
    await inTab(
      app,
      `http://${site}/login`,
      `document.querySelector('input[name="username"]').value = ${JSON.stringify(USER)};
       document.querySelector('input[name="password"]').value = ${JSON.stringify(PASSWORD)};
       document.querySelector('form').requestSubmit(); true`,
    );
    await expect.poll(() => shop.log.includes('GET /account (signed in)'), { timeout: 30_000 }).toBe(true);
    await bar.locator('#hand').click(); // Hand back: the click is the presence for the answer
    await expect(bar.locator('body')).toHaveClass('agent', { timeout: 30_000 });

    // ---- The agent reads the page and fills in the form freely; Save submits it, so it asks.
    const approval = run.getByTestId('approval-card');
    await expect(approval).toBeVisible({ timeout: 90_000 });
    const preview = approval.getByTestId('browser-preview');
    await expect(preview).toHaveAttribute('data-action', 'click');
    await expect(preview).toContainText("button 'Save changes'");
    await expect(preview.getByTestId('browser-risk')).toContainText(`submits a form to localhost`);
    await expect(preview).toContainText(site);
    const values = await inTab<string[]>(app, `http://${site}/account`, `[...document.querySelectorAll('input')].map((i) => i.value)`);
    expect(values).toEqual(['Ada Lovelace', '12 Analytical Way']);
    expect(shop.saved).toBeNull(); // nothing was sent before the person said yes
    await approval.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'browsing-approval');
    await barShots(bar, 'browsing-bar-agent');

    await approval.getByTestId('approval-approve').click();
    await expect(run).toHaveAttribute('data-phase', 'succeeded', { timeout: 90_000 });
    await expect(run.getByTestId('run-result')).toContainText('Saved the new address');
    await expect(run.getByTestId('question-answered')).toContainText('handed back');

    // ---- The ground truth: the site has the new details, sent with the person's sign-in; the agent never had the password.
    expect(shop.saved).toEqual({ name: 'Ada Lovelace', address: '12 Analytical Way' });
    expect(shop.log).toContain('POST /account (signed in)');
    expect(model.bodies.join('\n')).not.toContain(PASSWORD);
    // the window closes with the run
    await expect
      .poll(() => app.evaluate(({ webContents }, prefix) => webContents.getAllWebContents().some((c) => !c.isDestroyed() && c.getURL().startsWith(prefix)), `http://${site}`), { timeout: 30_000 })
      .toBe(false);

    // ---- Settings → Browser: the sign-in is kept for later tasks with this site, and is cleared here.
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const card = page.getByTestId('settings-browser');
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('browser-site')).toHaveAttribute('data-host', 'localhost');
    await card.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'browsing-settings');
    await card.getByTestId('browser-clear-site').click();
    await expect(card.getByTestId('browser-sites')).toHaveAttribute('data-count', '0');
  } finally {
    await model.close();
    await shop.close();
  }
});
