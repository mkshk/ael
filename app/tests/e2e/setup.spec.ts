// End-to-end tests of first-run setup (M3) on a fresh data folder, with the person's "own"
// Ollama played by a fake on loopback (fixtures/fake-ollama.ts): the real engine scans the
// computer, the wizard installs a plan into that Ollama, the model settings are applied to the
// policy with a click, running setup again changes nothing, and Reset removes everything.
// Downloads of AEL's own Ollama and PostgreSQL are tested by the provisioning job in CI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startFakeOllama } from './fixtures/fake-ollama';
import { engineState, launch, mainNow, nav, removeLater, screenshots, waitOnMainClock } from './helpers';

test('setup with my own Ollama: plan, install, apply, run again, then reset', async () => {
  test.setTimeout(180_000); // on Windows, Reset's last folder goes some seconds after AEL exits
  const ollama = await startFakeOllama({ holdPulls: true });
  try {
    // Linux: the autostart entry (start at login) lives in XDG_CONFIG_HOME; Reset must remove it.
    const xdgConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-xdg-'));
    removeLater(xdgConfig);
    const autostart = path.join(xdgConfig, 'autostart', 'ael.desktop');
    const { app, page, dataDir } = await launch({ OLLAMA_HOST: ollama.host, ...(process.platform === 'linux' ? { XDG_CONFIG_HOME: xdgConfig } : {}) }, undefined, { firstRun: true });
    const setup = page.getByTestId('setup');

    // A fresh install opens on the wizard.
    await expect(setup).toHaveAttribute('data-stage', 'welcome', { timeout: 30_000 });
    await expect(page.getByRole('list', { name: 'Setup steps' })).toBeVisible();
    await screenshots(app, page, 'setup-welcome');
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });

    // The scan and the plans.
    await page.getByRole('button', { name: 'Check this computer' }).click();
    await expect(page.getByTestId('setup-machine')).toHaveAttribute('data-tier', /^T[0-3]$/, { timeout: 60_000 });
    await expect(page.getByTestId('setup-tier-describe')).not.toBeEmpty();
    await page.getByRole('radio', { name: /^Minimal/ }).check();
    await page.getByRole('radio', { name: /^Use my Ollama at/ }).check();
    const items = page.getByTestId('setup-items');
    await expect(items).toContainText('qwen3-embedding:0.6b-q8_0');
    await expect(items.locator('[data-item="ollama"]')).toHaveCount(0);
    await expect(items.locator('[data-item="postgres"]')).toHaveCount(0);
    await expect(page.getByTestId('setup-total')).toContainText('To download');
    // The Minimal card's size is for this model server: the same download as the total.
    const download = /To download: (.+?)\. Disk/.exec(await page.getByTestId('setup-total').innerText())?.[1];
    await expect(page.getByText(`${download} to download`, { exact: true })).toBeVisible();
    await screenshots(app, page, 'setup-plan');

    // The install, held half-way through the first model's download.
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(setup).toHaveAttribute('data-stage', 'install');
    const install = page.getByTestId('setup-install');
    await expect(install.locator('[data-step^="model:"][data-state="running"]').getByRole('progressbar')).toBeVisible();
    await expect(install.locator('[data-step="space"]')).toHaveAttribute('data-state', 'done');
    await expect(install.locator('[data-step="ollama-check"]')).toHaveAttribute('data-state', 'done');
    await screenshots(app, page, 'setup-install');
    ollama.release();
    await expect(install).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
    await expect(install.locator('[data-step="warm"]')).toHaveAttribute('data-state', 'done');
    expect(ollama.pulls).toHaveLength(2);

    // The model settings: shown, refused without a click, applied with one.
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(setup).toHaveAttribute('data-stage', 'apply');
    const after = page.getByTestId('setup-policy-after');
    await expect(after).toContainText(`url = "${ollama.url}"`);
    await expect(after).toContainText('embed = { model = "qwen3-embedding:0.6b-q8_0", options = {} }');
    await waitOnMainClock(app, await mainNow(app), 1_600); // the Continue click's grant has expired
    const refused = await page.evaluate(() => window.ael.setup.applyPolicy());
    expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    await screenshots(app, page, 'setup-apply');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByTestId('setup-done')).toHaveAttribute('data-applied', 'true');
    await screenshots(app, page, 'setup-done');
    const policy = fs.readFileSync(path.join(dataDir, 'profiles', 'default', 'ael.toml'), 'utf8');
    expect(policy).toContain('[models.roles]');
    expect(policy).toContain(ollama.url);

    // Settings: the roles answer from the model server, and setup is ready.
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const models = page.getByRole('region', { name: 'Models' });
    await expect(models).toContainText(ollama.url);
    await expect(models).toContainText('qwen3-embedding:0.6b-q8_0');
    await expect(models).not.toContainText('Not on the server');
    await expect(page.getByTestId('setup-status')).toHaveText('Ready');
    await expect(page.getByTestId('setup-models')).toContainText('qwen3-embedding:0.6b-q8_0');
    await page.getByTestId('settings-setup').scrollIntoViewIfNeeded();
    await screenshots(app, page, 'settings-setup');

    // Running setup again changes nothing.
    await page.getByRole('link', { name: 'Run setup again' }).click();
    await expect(setup).toHaveAttribute('data-stage', 'welcome');
    await page.getByRole('button', { name: 'Check this computer' }).click();
    await page.getByRole('radio', { name: /^Minimal/ }).check({ timeout: 60_000 });
    await page.getByRole('radio', { name: /^Use my Ollama at/ }).check();
    await expect(page.getByTestId('setup-total')).toHaveText('Everything in this plan is already installed.');
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(install).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
    await expect(install.locator('[data-step^="model:"][data-state="skipped"]')).toHaveCount(2);
    await expect(install.locator('[data-step="warm"]')).toHaveAttribute('data-state', 'skipped');
    expect(ollama.pulls).toHaveLength(2);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByTestId('setup-applied')).toBeVisible();
    expect(fs.readFileSync(path.join(dataDir, 'profiles', 'default', 'ael.toml'), 'utf8')).toBe(policy);

    // Reset: everything AEL made goes, start at login included, and AEL closes.
    if (process.platform === 'linux') {
      fs.mkdirSync(path.dirname(autostart), { recursive: true });
      fs.writeFileSync(autostart, '[Desktop Entry]\nType=Application\nName=AEL\n');
    }
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByTestId('setup-status')).toHaveText('Ready');
    await page.getByRole('button', { name: 'Reset AEL…' }).click();
    const dialog = page.getByTestId('reset-dialog');
    await expect(dialog).toBeVisible();
    await screenshots(app, page, 'reset');
    const exited = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await dialog.getByRole('button', { name: 'Delete everything and close' }).click();
    await expect(page.getByTestId('reset-done')).toBeVisible();
    await exited;
    // What is left, if anything: the folder and up to 20 paths in it. Reset's helper may still be
    // deleting, so a folder can vanish while it is listed; look again on the next poll.
    const left = (): string[] => {
      if (!fs.existsSync(dataDir)) return [];
      try {
        return [dataDir, ...fs.readdirSync(dataDir, { recursive: true }).map(String).slice(0, 20)];
      } catch {
        return [dataDir, '(being deleted)'];
      }
    };
    await expect.poll(left, { timeout: 70_000 }).toEqual([]);
    expect(fs.existsSync(autostart)).toBe(false);
  } finally {
    await ollama.close();
  }
});

test('"Set up later" opens Home, which offers setup, and the wizard does not come back', async () => {
  const first = await launch({ OLLAMA_HOST: '127.0.0.1:9' }, undefined, { firstRun: true });
  await expect(first.page.getByTestId('setup')).toHaveAttribute('data-stage', 'welcome', { timeout: 30_000 });
  await first.page.getByRole('button', { name: 'Set up later' }).click();
  await expect(first.page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(first.page.getByTestId('home-setup-prompt')).toContainText('Set up models');
  await first.app.close();

  const again = await launch({ OLLAMA_HOST: '127.0.0.1:9' }, first.dataDir, { firstRun: true });
  await expect(again.page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(again.page.getByTestId('home-setup-prompt')).toBeVisible({ timeout: 30_000 });
  await expect(again.page.getByTestId('setup')).toHaveCount(0);
});
