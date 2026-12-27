// Cloud providers with the person's own key (plan D8; main/cloud/cloud.ts): the key is saved and
// reaches the engine, a role switches to a Claude model with one click, the banner shows on every
// screen while it does, and everything goes back.
//
// No request leaves this computer: the engine's HTTPS proxy is a closed local port, so the model
// list that Settings asks for ends in "cannot reach", which also shows that the key arrived.
import { expect, test } from '@playwright/test';
import { engineState, expectNoSecretOnDisk, launchDemo, nav, screenshots } from './helpers';

const KEY = 'sk-ant-e2e-0000-not-a-real-key';
const MODELS = '[models]\nurl = "http://127.0.0.1:9"\ntimeout = "5s"\n\n[models.roles]\ndefault = "local-chat:1"\ncoder = "local-coder:1"\nembed = "local-embed:1"';
const NO_INTERNET = { HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };

test('a role switches to Anthropic with your key, the banner says so, and it all goes back', async () => {
  const { app, page, dataDir } = await launchDemo({ policyExtra: MODELS, env: NO_INTERNET });
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  const card = page.getByTestId('settings-cloud');
  await card.scrollIntoViewIfNeeded();
  await expect(page.getByTestId('remote-banner')).toHaveCount(0);
  const rows = card.getByTestId('cloud-role');
  await expect(rows).toHaveCount(2); // default and coder; embed stays local
  const coder = card.locator('[data-testid="cloud-role"][data-role="coder"]');
  await expect(coder.getByTestId('cloud-role-where')).toHaveText('This computer: local-coder:1');
  await expect(coder.getByRole('option', { name: 'Anthropic: Claude Opus 5.5' })).toBeDisabled();

  // The key: saved, never shown again, and the engine restarts with it.
  await card.getByTestId('cloud-key-input').fill(KEY);
  await card.getByTestId('cloud-key-save').click();
  await expect(card.getByTestId('cloud-key-status')).toHaveAttribute('data-saved', 'true', { timeout: 30_000 });
  await expect(card.getByTestId('cloud-key-input')).toHaveValue('');
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  expect(await page.content()).not.toContain(KEY);

  // One click switches the role; the policy names the role's permission, never the key.
  await coder.getByTestId('cloud-role-select').selectOption('claude-opus-5-5');
  await coder.getByTestId('cloud-role-switch').click();
  const banner = page.getByTestId('remote-banner');
  await expect(banner).toHaveAttribute('data-roles', 'coder', { timeout: 15_000 });
  await expect(banner).toContainText('coder (claude-opus-5-5)');
  await expect(coder).toHaveAttribute('data-cloud', 'true');
  await expect(coder.getByTestId('cloud-role-where')).toHaveText('Anthropic: Claude Opus 5.5');
  await expect(coder.getByTestId('cloud-role-remote')).toBeVisible();
  const policy = (await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } };
  expect(policy.value.text).toContain('coder = { model = "claude-opus-5-5", provider = "anthropic", api_key_env = "AEL_KEY_ANTHROPIC", allow_remote = true');
  expect(policy.value.text).not.toContain(KEY);

  // The engine has the key: asking Anthropic for its models fails at the closed proxy, not for a missing key.
  const modelRow = page.getByRole('row', { name: /coder/ });
  await expect(modelRow).toContainText('cannot reach https://api.anthropic.com', { timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();
  await screenshots(app, page, 'settings-cloud');

  // The banner is on every screen.
  await nav(page).getByRole('link', { name: 'Runs' }).click();
  await expect(banner).toBeVisible();
  await banner.getByRole('link', { name: 'Change in Settings' }).click();
  await expect(card).toBeVisible();

  // A key in use stays; back to this computer, then it can go.
  await card.getByTestId('cloud-key-remove').click();
  await expect(card.getByTestId('cloud-key-error')).toContainText('Switch coder back to this computer first');
  await coder.getByTestId('cloud-role-select').selectOption('local');
  await coder.getByTestId('cloud-role-switch').click();
  await expect(banner).toHaveCount(0, { timeout: 15_000 });
  await expect(coder.getByTestId('cloud-role-where')).toHaveText('This computer: local-coder:1');
  const restored = (await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } };
  expect(restored.value.text).toContain('\ncoder = "local-coder:1"\n');
  expect(restored.value.text).not.toContain('anthropic');
  await card.getByTestId('cloud-key-remove').click();
  await expect(card.getByTestId('cloud-key-status')).toHaveAttribute('data-saved', 'false', { timeout: 30_000 });
  // The engine ran with the key and failed to reach Anthropic with it: no log or file holds it.
  expectNoSecretOnDisk(dataDir, [KEY]);
});
