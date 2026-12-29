// Settings → Connectors (main/integrations/connectors.ts; docs/decisions/0026-m17-connectors.md):
// - an account with a key: the policy gets its table and its name in the service's grant; the key stays out of the
//   policy, the renderer and the data folder;
// - an account that signs in with OAuth: the person's own developer app, the fixed redirect address, and a sign-in
//   the person cancels in the browser (the "browser" goes straight back to the redirect: nothing leaves this computer);
// - an API key a terminal command may get, in the variable the person chose;
// - the Tools screen groups the connectors' operations by service.
//
// Nothing here contacts a service: Test is not pressed, and the sign-in never reaches the service.
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { engineState, expectNoSecretOnDisk, launchDemo, nav, screenshots, sleep, test } from './helpers';

const TOKEN = 'ghp_e2eTestToken000000000000000000000000';
const CLIENT_SECRET = 'e2e-client-secret-0000000000';

async function policyText(page: Page): Promise<string> {
  for (let i = 0; ; i++) {
    const answer = (await page.evaluate(() => window.ael.policy.get())) as { ok: boolean; value?: { text: string }; error?: unknown };
    if (answer.ok && answer.value) return answer.value.text;
    if (i >= 150) throw new Error(`the policy cannot be read: ${JSON.stringify(answer.error)}`);
    await sleep(200);
  }
}

test('connectors: an account with a key, an OAuth account with the person’s own app, a key for commands, and the Tools screen by service', async () => {
  test.setTimeout(180_000);
  const { app, page, dataDir } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  // The system browser: note each page AEL opens; a sign-in goes straight back to AEL as if the person said no.
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { __opened?: string[] }).__opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
      const asked = new URL(url);
      const back = asked.searchParams.get('redirect_uri');
      if (back) await fetch(`${back}?error=access_denied&state=${encodeURIComponent(asked.searchParams.get('state') ?? '')}`);
    }) as typeof shell.openExternal;
  });
  const opened = (): Promise<string[]> => app.evaluate(() => [...((globalThis as { __opened?: string[] }).__opened ?? [])]);
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  const card = page.getByTestId('settings-connectors');
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByTestId('connectors-empty')).toBeVisible();
  await expect(card).toContainText('29 services');

  // ---- GitHub, with a personal access token.
  await card.getByTestId('connector-add').click();
  const picker = card.getByTestId('connector-picker');
  await expect(picker.getByTestId('connector-domain')).toHaveCount(14);
  await picker.getByTestId('connector-search').fill('git');
  await expect(picker.getByTestId('connector-service')).toHaveCount(2);
  await screenshots(app, page, 'settings-connectors-pick');
  await picker.locator('[data-service="github"]').click();
  const form = card.getByTestId('connector-form');
  await expect(form).toHaveAttribute('data-service', 'github');
  await expect(form.getByTestId('connector-name')).toHaveValue('github');
  await form.getByTestId('connector-label').fill('Work');
  await form.locator('[data-field="token"]').fill('not a token');
  await form.getByTestId('connector-save').click();
  await expect(form.getByTestId('connector-error')).toBeVisible();
  await form.locator('[data-field="token"]').fill(TOKEN);
  await form.getByTestId('connector-save').click();
  await expect(form).toHaveCount(0);
  const github = card.locator('[data-testid="connector-row"][data-name="github"]');
  await expect(github).toHaveAttribute('data-ready', 'true');
  await expect(github).toContainText('GitHub · Work');
  let policy = await policyText(page);
  expect(policy).toContain('[connectors.github]\nservice = "github"\nlabel = "Work"\n');
  expect(policy).toContain('"connector.github" = ["github"]');
  expect(policy).not.toContain(TOKEN);
  expect(JSON.stringify(await page.evaluate(() => window.ael.connectors.info()))).not.toContain(TOKEN);

  // ---- QuickBooks: the person's own developer app, and the redirect address to register for it.
  await card.getByTestId('connector-add').click();
  await picker.getByTestId('connector-search').fill('quickbooks');
  await picker.locator('[data-service="quickbooks"]').click();
  await expect(form.getByTestId('connector-redirect')).toHaveText('http://127.0.0.1:47817/connectors/callback');
  await form.getByTestId('connector-register').click();
  await expect.poll(opened).toContain('https://developer.intuit.com/app/developer/dashboard');
  await form.locator('[data-field="host"]').selectOption('sandbox-quickbooks.api.intuit.com');
  await form.getByTestId('connector-client-id').fill('ABe2eClientId0000');
  await form.getByTestId('connector-client-secret').fill(CLIENT_SECRET);
  await screenshots(app, page, 'settings-connector-oauth');
  await form.getByTestId('connector-save').click();
  await expect(form).toHaveCount(0);
  const books = card.locator('[data-testid="connector-row"][data-name="quickbooks"]');
  await expect(books).toHaveAttribute('data-ready', 'false');
  await expect(books).toContainText('Not signed in');
  await expect(books.getByTestId('connector-test')).toBeDisabled();
  policy = await policyText(page);
  expect(policy).toContain('[connectors.quickbooks]\nservice = "quickbooks"\nhost = "sandbox-quickbooks.api.intuit.com"\n');
  expect(policy).toContain('"connector.quickbooks" = ["quickbooks"]');

  // The sign-in opens the service's page with the person's app and the fixed redirect; here the person says no.
  await books.getByTestId('connector-sign-in').click();
  await expect(books.getByTestId('connector-row-error')).toContainText('cancelled');
  const authorize = new URL((await opened()).find((u) => u.startsWith('https://appcenter.intuit.com/'))!);
  expect(authorize.searchParams.get('client_id')).toBe('ABe2eClientId0000');
  expect(authorize.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:47817/connectors/callback');
  expect(authorize.searchParams.get('scope')).toBe('com.intuit.quickbooks.accounting');
  await expect(books).toContainText('Not signed in');
  await screenshots(app, page, 'settings-connectors');

  // ---- Disconnecting takes the account out of the policy and its key out of the key store.
  await github.getByTestId('connector-remove').click();
  await expect(github).toHaveCount(0);
  policy = await policyText(page);
  expect(policy).not.toContain('[connectors.github]');
  expect(policy).not.toContain('"connector.github"');

  // ---- An API key a terminal command may get as GITHUB_TOKEN (decision 0026, item 4).
  const keys = page.getByTestId('settings-keys');
  await keys.scrollIntoViewIfNeeded();
  await keys.getByTestId('key-add').click();
  const keyForm = keys.getByTestId('key-form');
  await keyForm.getByTestId('key-name').fill('gh');
  await keyForm.getByTestId('key-urls').fill('https://api.github.com');
  await keyForm.getByTestId('key-env').fill('path');
  await keyForm.getByTestId('key-value').fill(TOKEN);
  await keyForm.getByTestId('key-save').click();
  await expect(keyForm.getByTestId('key-error')).toBeVisible();
  await keyForm.getByTestId('key-env').fill('github token');
  await expect(keyForm.getByTestId('key-env')).toHaveValue('GITHUB_TOKEN');
  await keyForm.getByTestId('key-save').click();
  await expect(keyForm).toHaveCount(0);
  await expect(keys.locator('[data-testid="key-row"][data-name="gh"]').getByTestId('key-env-shown')).toHaveText('commands get it as $GITHUB_TOKEN');
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  expect(await policyText(page)).toContain('[keys.gh]\nurls = ["https://api.github.com"]\nenv = "GITHUB_TOKEN"\n');

  // ---- The Tools screen: the connectors' operations, one closed group per service.
  await nav(page).getByRole('link', { name: 'Tools' }).click();
  await page.getByRole('button', { name: /^Connectors/ }).click();
  const services = page.getByTestId('tool-service');
  await expect(services).toHaveCount(29);
  await expect(page.getByTestId('tool-card')).toHaveCount(0);
  const githubTools = page.locator('[data-testid="tool-service"][data-service="github"]');
  await githubTools.getByRole('button').first().click();
  await expect(githubTools).toHaveAttribute('data-open', 'true');
  await expect(githubTools.locator('[data-tool="github.get_me"]')).toBeVisible();
  await expect(githubTools.locator('[data-tool="github.merge_pull_request"] [data-effect="external"]')).toBeVisible();
  await screenshots(app, page, 'tools-connectors');

  expectNoSecretOnDisk(dataDir, [TOKEN, CLIENT_SECRET]);
});
