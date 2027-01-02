// Settings → Backups (main/data/backups.ts; docs/backups.md), with the real engine: Back up now writes an
// archive of the profile, a restore needs a real click, backs the current state up first, stops and starts
// the engine and brings the profile back as it was; Export writes the same archive where the person chose,
// and Restore from a file checks it and says what it holds before anything is replaced.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { engineState, launch, mainNow, nav, removeLater, screenshots, waitOnMainClock, test } from './helpers';

test('backups: back up now, restore with a click, export, and a file checked before a restore', async () => {
  test.setTimeout(240_000);
  const { app, page, dataDir } = await launch();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const profile = path.join(dataDir, 'profiles', 'default');
  const work = path.join(profile, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'before.txt'), 'kept by the backup');

  await nav(page).getByRole('link', { name: 'Settings' }).click();
  const card = page.getByTestId('settings-backups');
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByTestId('backups-empty')).toBeVisible();

  // Back up now: one archive in the profile's backups folder.
  await card.getByTestId('backups-now').click();
  const rows = card.getByTestId('backup-row');
  await expect(rows).toHaveCount(1, { timeout: 60_000 });
  const made = await rows.first().getAttribute('data-name');
  expect(made).toMatch(/^AEL-\d{4}-\d{2}-\d{2}-\d{6}-manual\.aelbackup$/);
  expect(fs.statSync(path.join(profile, 'backups', made!)).size).toBeGreaterThan(0);
  await screenshots(app, page, 'settings-backups');

  // The profile changes after the backup.
  fs.rmSync(path.join(work, 'before.txt'));
  fs.writeFileSync(path.join(work, 'after.txt'), 'gone after the restore');

  // A restore the page asks for without a click or key press is refused (the click on Back up now is
  // older than the gate's 1.5 s window, measured on the clock the gate reads).
  await waitOnMainClock(app, await mainNow(app), 1_800);
  const scripted = await page.evaluate((name) => window.ael.backups.restore(`list:${name}` as never), made);
  expect(scripted).toMatchObject({ ok: false, error: { code: 'presence_required' } });
  expect(fs.existsSync(path.join(work, 'after.txt'))).toBe(true);

  // Restore: the dialog says what the backup holds; the click restores it.
  await rows.first().getByTestId('backup-restore').click();
  const dialog = page.getByTestId('restore-dialog');
  await expect(dialog.getByTestId('restore-summary')).toContainText('by AEL 0.10.0');
  await expect(dialog).not.toContainText('another account');
  await dialog.getByTestId('restore-confirm').click();
  await expect(dialog).toBeHidden({ timeout: 120_000 });
  // The window reloads after a restore; the engine is back.
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 90_000 });
  expect(fs.readFileSync(path.join(work, 'before.txt'), 'utf8')).toBe('kept by the backup');
  expect(fs.existsSync(path.join(work, 'after.txt'))).toBe(false);
  // The current state was backed up first, so the restore can be undone.
  const names = fs.readdirSync(path.join(profile, 'backups')).sort();
  expect(names).toHaveLength(2);
  expect(names.some((n) => n.endsWith('-before-restore.aelbackup'))).toBe(true);
  expect(fs.readdirSync(path.dirname(profile)).sort()).toEqual(['default']);

  // Export: the same archive, where the person chose.
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await page.getByTestId('settings-backups').scrollIntoViewIfNeeded();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-export-'));
  removeLater(outDir);
  const exported = path.join(outDir, 'my backup');
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as unknown as typeof dialog.showSaveDialog;
  }, exported);
  await page.getByTestId('backups-export').click();
  await expect(page.getByTestId('backups-exported')).toContainText('my backup.aelbackup', { timeout: 60_000 });
  expect(fs.statSync(`${exported}.aelbackup`).size).toBeGreaterThan(0);

  // Restore from a file: checked and described first; cancelling changes nothing.
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as unknown as typeof dialog.showOpenDialog;
  }, `${exported}.aelbackup`);
  await page.getByTestId('backups-choose').click();
  await expect(page.getByTestId('restore-dialog')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('restore-dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('restore-dialog')).toBeHidden();

  // Not a backup: refused with the engine's reason.
  const junk = path.join(outDir, 'junk.aelbackup');
  fs.writeFileSync(junk, 'PK not a zip');
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as unknown as typeof dialog.showOpenDialog;
  }, junk);
  await page.getByTestId('backups-choose').click();
  await expect(page.getByTestId('backups-error')).toContainText('not an AEL backup', { timeout: 30_000 });
});
