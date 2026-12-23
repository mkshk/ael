// Sign-in end to end (plan M4a), against the fake Supabase (tests/support/fake-supabase.ts): the
// email link through the loopback address and as a deep link (a second instance with the link on
// its command line, as Windows and Linux deliver it), the code, a profile per account, offline
// start, sign-out and account deletion.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import electronPath from 'electron';
import { FAKE_PUBLISHABLE_KEY, FakeSupabase } from '../support/fake-supabase';
import { appDir, launch, mainNow, nav, screenshots, waitOnMainClock } from './helpers';

test.setTimeout(150_000);

let fake: FakeSupabase;
test.beforeEach(async () => {
  fake = await new FakeSupabase().start();
});
test.afterEach(async () => {
  await fake.stop();
});

const signInEnv = () => ({ AEL_SUPABASE_URL: fake.url, AEL_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE_KEY });
const ADA = 'ada@example.com';
const BOB = 'bob@example.com';

async function askForLink(page: Page, email: string): Promise<void> {
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-send').click();
  await expect(page.getByTestId('sign-in-waiting')).toBeVisible();
  await expect(page.getByText(`AEL sent a sign-in link to ${email}.`)).toBeVisible();
}

const profileDir = (dataDir: string, email: string) => path.join(dataDir, 'profiles', fake.userId(email)!);

test('sign in by the link and by the code: a profile per account, kept after sign-out', async () => {
  const { app, page, dataDir } = await launch(signInEnv());
  await expect(page.getByTestId('sign-in')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in to AEL' })).toBeVisible();
  await expect(nav(page)).toHaveCount(0);
  await screenshots(app, page, 'sign-in');

  await page.getByTestId('sign-in-email').fill('not an email');
  await page.getByTestId('sign-in-send').click();
  await expect(page.getByTestId('sign-in-error')).toHaveText('Enter a valid email address.');

  // The link, as the browser opens it: Supabase redirects to the app's loopback address.
  await askForLink(page, ADA);
  await screenshots(app, page, 'sign-in-waiting');
  const target = await fake.followLink(ADA);
  expect(target).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback\?code=/);
  const answer = await fetch(target);
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('You are signed in');

  // The window reloads on the account's profile; the engine runs it.
  await expect(nav(page)).toBeVisible();
  await expect(page.getByTestId('engine-state')).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await expect.poll(() => fs.existsSync(path.join(profileDir(dataDir, ADA), 'ael.toml'))).toBe(true);
  const adaDoc = await page.evaluate(async () => {
    const created = await window.ael.editor.create();
    return created.ok ? created.value.document.id : null;
  });
  expect(adaDoc).not.toBeNull();

  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByTestId('account-email')).toHaveText(ADA);
  await expect(page.getByTestId('account-status')).toContainText('Reached');
  await screenshots(app, page, 'settings-account');

  // Sign out: the sign-in screen again, and the profile stays.
  await page.getByTestId('sign-out').click();
  await expect(page.getByTestId('sign-out-dialog')).toBeVisible();
  await page.getByTestId('sign-out-confirm').click();
  await expect(page.getByTestId('sign-in')).toHaveAttribute('data-reason', 'signed-out');
  await expect(page.getByTestId('sign-in-signed-out')).toBeVisible();
  expect(fs.existsSync(profileDir(dataDir, ADA))).toBe(true);
  expect(fake.activeSessions(ADA)).toBe(0);

  // Another account by the code from the email: its own profile, without Ada's documents.
  await askForLink(page, BOB);
  await page.getByTestId('sign-in-code').fill(fake.mail(BOB)!.code);
  await page.getByTestId('sign-in-verify').click();
  await expect(nav(page)).toBeVisible();
  await expect.poll(() => fs.existsSync(path.join(profileDir(dataDir, BOB), 'ael.toml'))).toBe(true);
  const bobDocs = await page.evaluate(async () => {
    const list = await window.ael.editor.list();
    return list.ok ? list.value.length : -1;
  });
  expect(bobDocs).toBe(0);
  expect(fs.existsSync(profileDir(dataDir, ADA))).toBe(true);
});

test('a deep link from a second instance, offline start, and deleting the account', async () => {
  const first = await launch(signInEnv());
  const { page, dataDir } = first;
  await askForLink(page, ADA);
  const code = new URL(await fake.followLink(ADA)).searchParams.get('code')!;

  // Windows and Linux start a second instance with the link; it hands the link over and quits.
  const second = spawn(electronPath as unknown as string, [appDir, `ael://auth/callback?code=${code}`], {
    env: { ...process.env, AEL_DATA_DIR: dataDir, ...signInEnv() },
    stdio: 'ignore',
  });
  const exit = await new Promise<number | null>((resolve) => second.once('exit', resolve));
  expect(exit).toBe(0);
  await expect(nav(page)).toBeVisible();
  await expect.poll(() => fs.existsSync(profileDir(dataDir, ADA))).toBe(true);
  await first.app.close();

  // Offline: AEL opens on the account's profile at once and says it is offline.
  await fake.goOffline();
  const again = await launch(signInEnv(), dataDir);
  await expect(nav(again.page)).toBeVisible();
  await nav(again.page).getByRole('link', { name: 'Settings' }).click();
  await expect(again.page.getByTestId('settings-account')).toHaveAttribute('data-connection', 'offline', { timeout: 30_000 });
  await expect(again.page.getByTestId('account-status')).toContainText('Offline');

  // Online again; then delete the account (a real click, checked by the main process).
  await fake.goOnline();
  await again.page.getByRole('button', { name: 'Check now' }).click();
  await expect(again.page.getByTestId('settings-account')).toHaveAttribute('data-connection', 'online');
  await again.page.getByTestId('delete-account').click();
  const dialog = again.page.getByTestId('delete-account-dialog');
  await expect(dialog).toBeVisible();
  await expect(again.page.getByTestId('delete-account-confirm')).toBeDisabled();
  await again.page.getByTestId('delete-account-email').fill(ADA);
  await screenshots(again.app, again.page, 'delete-account');
  const userId = fake.userId(ADA);
  await again.page.getByTestId('delete-account-confirm').click();
  await expect(again.page.getByTestId('sign-in')).toHaveAttribute('data-reason', 'deleted');
  expect(fake.deletedUsers).toEqual([userId]);
  // Local data stays.
  expect(fs.existsSync(path.join(dataDir, 'profiles', userId!))).toBe(true);
});

test('deleting the account needs a real click', async () => {
  const { app, page } = await launch(signInEnv());
  await askForLink(page, ADA);
  await fetch(await fake.followLink(ADA));
  await expect(nav(page)).toBeVisible();
  // Past the presence window of the last real click (Send), so only script is left.
  await waitOnMainClock(app, await mainNow(app), 2_000);
  const result = await page.evaluate(() => window.ael.auth.deleteAccount());
  expect(result).toMatchObject({ ok: false, error: { code: 'presence_required' } });
  expect(fake.deletedUsers).toEqual([]);
});
