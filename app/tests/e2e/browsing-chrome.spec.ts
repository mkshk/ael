// Chrome as installed here (main/browsing/chrome.ts, docs/decisions/0024): the task of browsing.spec.ts with
// Settings → Browser set to Google Chrome. AEL starts Chrome with a profile of its own and drives it over the protocol
// pipe; AEL's bar is a small window beside Chrome's; the person signs in in Chrome's window and presses Hand back in
// the bar. The test reaches Chrome's pages through a debugging port that only an unpackaged build opens
// (AEL_BROWSER_DEBUG_PORT), as the person's part of the task. Skipped where Chrome is not installed (GitHub's Linux and
// Windows runners have it); on macOS the owner's check covers it, since Chrome there asks for the keychain.
import net from 'node:net';
import os from 'node:os';
import { expect } from '@playwright/test';
import { findBrowsers } from '../../src/main/browsing/chrome';
import { engineState, launchDemo, nav, screenshots, sleep, test } from './helpers';
import { barShots, PASSWORD, scriptedModel, site, USER, windowPage } from './fixtures/shop';

const chrome = findBrowsers(process.platform, process.env, os.homedir()).find((b) => b.id === 'chrome');

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The pages Chrome shows now (its /json/list). */
async function chromePages(port: number): Promise<Array<{ url: string; webSocketDebuggerUrl: string; type: string }>> {
  try {
    const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ url: string; webSocketDebuggerUrl: string; type: string }>;
    return list.filter((p) => p.type === 'page');
  } catch {
    return [];
  }
}

/** Evaluates `script` in Chrome's page at `prefix`, as the person's part of the task. */
async function inChrome<T>(port: number, prefix: string, script: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const page = (await chromePages(port)).find((p) => p.url.startsWith(prefix));
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('no connection to the page'));
      });
      try {
        const answer = await new Promise<{ result?: { result?: { value?: unknown } }; error?: { message: string } }>((resolve) => {
          ws.onmessage = (event) => resolve(JSON.parse(String(event.data)));
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: script, returnByValue: true, awaitPromise: true, userGesture: true } }));
        });
        if (answer.error) throw new Error(answer.error.message);
        return answer.result?.result?.value as T;
      } finally {
        ws.close();
      }
    }
    await sleep(200);
  }
  throw new Error(`Chrome shows no page at ${prefix}; open: ${(await chromePages(port)).map((p) => p.url).join(', ')}`);
}

test.skip(!chrome, 'Google Chrome is not installed here');
test.skip(process.platform === 'darwin', 'Chrome asks for the macOS keychain on its first start; the owner’s Mac check covers it');

test('Browser in Chrome: the person signs in in Chrome’s window, the agent fills in the form, Save approved', async () => {
  test.setTimeout(300_000);
  const shop = await site();
  const model = await scriptedModel(() => shop.port);
  const debugPort = await freePort();
  try {
    const { app, page } = await launchDemo({
      policyExtra: `[models]\nurl = "${model.url}"\n\n[models.roles]\ndefault = "scripted:1"\nplanner = "scripted:1"\n\n[web]\nmin_interval = "0s"`,
      env: { AEL_BROWSER_DEBUG_PORT: String(debugPort) },
    });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const where = `localhost:${shop.port}`;

    // ---- Settings → Browser: task windows open in Chrome, with AEL's profile of it.
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const card = page.getByTestId('settings-browser');
    await card.scrollIntoViewIfNeeded();
    const choice = card.getByTestId('browser-choice');
    await expect(choice.locator('option[value="chrome"]')).toHaveCount(1);
    await choice.selectOption('chrome');
    await expect(choice).toHaveValue('chrome');

    // ---- The task, as in AEL's browser.
    await nav(page).getByRole('link', { name: 'Tasks' }).click();
    const screen = page.getByTestId('tasks-screen');
    const input = screen.getByTestId('tasks-input');
    await input.fill(`Update my address on ${where}: sign in, set my name to Ada Lovelace and my address to 12 Analytical Way, and save`);
    await input.press('Enter');
    const thread = screen.getByTestId('tasks-thread-view');
    const plan = thread.getByTestId('plan-card');
    await expect(plan).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await plan.getByTestId('plan-start').click();
    const run = thread.getByTestId('run-card');
    const handoff = run.locator('[data-testid="question-card"][data-kind="handoff"]');
    await expect(handoff).toContainText('Sign in to the test shop', { timeout: 120_000 });

    // AEL's bar is a window of its own beside Chrome's; Chrome shows the sign-in page.
    const bar = await windowPage(app, (url) => url.endsWith('/browser-bar.html'));
    await expect(bar.locator('body')).toHaveClass(/\bperson\b/);
    await expect(bar.locator('body')).toHaveClass(/\bexternal\b/);
    await expect(bar.locator('#label')).toHaveText(/Update my address/);
    await expect(bar.locator('#address')).toBeHidden(); // Chrome has its own
    expect(await inChrome<string>(debugPort, `http://${where}/login`, 'document.title')).toBe('Sign in · Test shop');
    await barShots(bar, 'browsing-chrome-bar-person');

    // ---- The person signs in, in Chrome's window.
    await inChrome(
      debugPort,
      `http://${where}/login`,
      `document.querySelector('input[name="username"]').value = ${JSON.stringify(USER)};
       document.querySelector('input[name="password"]').value = ${JSON.stringify(PASSWORD)};
       document.querySelector('form').requestSubmit(); true`,
    );
    await expect.poll(() => shop.log.includes('GET /account (signed in)'), { timeout: 30_000 }).toBe(true);
    await bar.locator('#hand').click();
    await expect(bar.locator('body')).toHaveClass(/\bagent\b/, { timeout: 30_000 });

    // ---- The agent fills in the form over the pipe; Save asks.
    const approval = run.getByTestId('approval-card');
    await expect(approval).toBeVisible({ timeout: 90_000 });
    await expect(approval.getByTestId('browser-preview')).toContainText("button 'Save changes'");
    const values = await inChrome<string[]>(debugPort, `http://${where}/account`, `[...document.querySelectorAll('input')].map((i) => i.value)`);
    expect(values).toEqual(['Ada Lovelace', '12 Analytical Way']);
    expect(shop.saved).toBeNull();
    await barShots(bar, 'browsing-chrome-bar-agent');
    await approval.getByTestId('approval-approve').click();
    await expect(run).toHaveAttribute('data-phase', 'succeeded', { timeout: 90_000 });
    await expect(run.getByTestId('run-result')).toContainText('Saved the new address');

    // ---- The ground truth, and Chrome's window gone with the run.
    expect(shop.saved).toEqual({ name: 'Ada Lovelace', address: '12 Analytical Way' });
    expect(shop.log).toContain('POST /account (signed in)');
    expect(model.bodies.join('\n')).not.toContain(PASSWORD);
    await expect.poll(async () => (await chromePages(debugPort)).some((p) => p.url.startsWith(`http://${where}`)), { timeout: 30_000 }).toBe(false);

    // ---- Settings → Browser lists AEL's profile of Chrome, which keeps the sign-in.
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const profile = page.getByTestId('settings-browser').getByTestId('browser-profile');
    await expect(profile).toHaveAttribute('data-id', 'chrome');
    await profile.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'browsing-chrome-settings');
  } finally {
    await model.close();
    await shop.close();
  }
});
