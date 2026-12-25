// The Modules screen (docs/modules.md; docs/decisions/0016): the catalogue the app ships, as it fits this
// computer; licences open in the browser after a click; an installed module (laid out in the data folder as
// an install leaves it) has its models changed in the form and is removed. Nothing is downloaded here: real
// installs run in app/tests/integration/modules.test.ts and CI's modules job.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { engineState, launch, nav, removeLater, screenshots } from './helpers';

const CATALOG = path.resolve(__dirname, '..', '..', '..', 'modules');
const TARGET = process.platform === 'win32' ? 'win-x64' : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64') : 'linux-x64';

/** What an install of the Voice module leaves in <data>/modules/voice (main/modules/manager.ts). */
function seedVoice(dataDir: string): void {
  const base = path.join(dataDir, 'modules', 'voice');
  const home = path.join(base, '1.0.0');
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true });
  for (const file of ['module.json', 'runner.py', `locks/${TARGET}.txt`]) fs.copyFileSync(path.join(CATALOG, 'voice', file), path.join(home, file));
  const python = process.platform === 'win32' ? path.join(home, 'venv', 'Scripts', 'python.exe') : path.join(home, 'venv', 'bin', 'python');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '');
  fs.mkdirSync(path.join(base, 'models'), { recursive: true });
  const record = { schema: 'ael-module-install/1', id: 'voice', version: '1.0.0', variant: TARGET, models: ['kokoro-82m'], installed_at: '2026-12-25T10:00:00Z' };
  fs.writeFileSync(path.join(base, 'installed.json'), JSON.stringify(record));
}

test('modules: the catalogue as it fits this computer, licences, an installed module changed and removed', async () => {
  test.setTimeout(180_000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-modules-'));
  removeLater(dataDir);
  seedVoice(dataDir);
  const { app, page } = await launch({}, dataDir);
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Modules' }).click();
  await expect(page.getByRole('heading', { name: 'Modules', level: 1 })).toBeVisible();

  // ---- Every module in the catalogue, each with how it fits here and why.
  await expect(page.getByTestId('modules-machine')).toContainText('This computer:', { timeout: 60_000 });
  for (const id of ['comfyui', 'ocr', 'speech', 'voice']) await expect(page.getByTestId(`module-${id}`)).toBeVisible();
  const ocrFit = page.getByTestId('module-ocr-fit');
  if (process.platform === 'linux') {
    await expect(ocrFit).toHaveAttribute('data-state', 'compatible');
  } else {
    await expect(ocrFit).toHaveAttribute('data-state', 'unsupported');
    await expect(page.getByTestId('module-ocr-reasons')).toContainText('macOS and Windows read text with their own OCR');
    await expect(page.getByTestId('module-ocr-install')).toHaveCount(0);
  }
  // The large video models are listed, marked as not verified.
  const comfy = page.getByTestId('module-comfyui');
  await expect(comfy.locator('[data-testid^="model-comfyui-"][data-testid$="-check"]')).toHaveCount(4);
  await expect(comfy.getByTestId('model-comfyui-wan22-14b-gguf-unverified')).toBeVisible();
  await expect(comfy.getByTestId('model-comfyui-ltx-23-unverified')).toBeVisible();
  await expect(comfy.getByTestId('model-comfyui-z-image-turbo-unverified')).toHaveCount(0);
  await screenshots(app, page, 'modules-list');

  // ---- A licence opens in the browser, after a click.
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { opened?: string[] }).opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as typeof shell.openExternal;
  });
  await comfy.getByRole('button', { name: 'Licence of ComfyUI: GPL-3.0' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened?.[0])).toBe('https://github.com/Comfy-Org/ComfyUI');

  // ---- The installed Voice module: its model is checked; leaving none out asks to remove the module instead.
  const voice = page.getByTestId('module-voice');
  await voice.scrollIntoViewIfNeeded();
  await expect(voice.getByTestId('module-voice-installed')).toHaveText('Installed 1.0.0');
  await expect(voice.getByTestId('module-voice-fit')).toHaveAttribute('data-state', 'compatible');
  const kokoro = voice.getByTestId('model-voice-kokoro-82m-check');
  await expect(kokoro).toBeChecked();
  await expect(voice.getByTestId('module-voice-install')).toHaveCount(0); // nothing to change
  await kokoro.uncheck();
  await expect(voice).toContainText('Keep at least one model, or remove the module.');
  await expect(voice.getByTestId('module-voice-install')).toBeDisabled();
  await kokoro.check();
  await screenshots(app, page, 'modules-installed');

  // ---- Removed after a confirmation: its folder goes, and the card offers to install it again.
  await voice.getByTestId('module-voice-remove').click();
  const confirm = page.getByTestId('module-remove-confirm');
  await expect(confirm).toContainText('Remove Voice?');
  await confirm.getByTestId('module-remove-yes').click();
  await expect(voice.getByTestId('module-voice-installed')).toHaveCount(0, { timeout: 30_000 });
  await expect(voice.getByTestId('module-voice-install')).toHaveText('Install');
  expect(fs.existsSync(path.join(dataDir, 'modules', 'voice'))).toBe(false);
  await expect(voice).toContainText(/Downloads \d/);
});
