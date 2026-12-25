// Settings → LinkedIn (main/accounts/linkedin.ts; docs/decisions/0015, item 9): without a client ID the card
// points to the drafts table; with one, "Sign in" opens LinkedIn's native PKCE authorization in the browser (here
// a stub that keeps the URL) with a loopback redirect, and the wait can be cancelled. A real sign-in needs
// LinkedIn itself, so it is not driven here.
import { expect, test } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots } from './helpers';

test('Settings → LinkedIn: the client ID, the PKCE sign-in it opens, a cancelled wait', async () => {
  const { app, page } = await launchDemo();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  const card = page.getByTestId('settings-linkedin');
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByTestId('linkedin-state')).toHaveAttribute('data-state', 'no-client');
  await expect(card).toContainText('never sends invitations or messages');

  // A client ID: not a secret, kept on this computer.
  await card.getByTestId('linkedin-client-id').fill('86exampleclient');
  await card.getByTestId('linkedin-client-save').click();
  await expect(card.getByTestId('linkedin-state')).toHaveAttribute('data-state', 'signed-out');
  await expect(card.getByTestId('linkedin-client-save')).toBeDisabled();

  // "Sign in" opens LinkedIn's authorization page with a PKCE challenge and a loopback redirect.
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { opened?: string[] }).opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as typeof shell.openExternal;
  });
  await card.getByTestId('linkedin-sign-in').click();
  await expect(card.getByTestId('linkedin-sign-in')).toHaveText('Waiting for LinkedIn in your browser…');
  await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened?.length ?? 0)).toBe(1);
  const opened = new URL(await app.evaluate(() => (globalThis as { opened?: string[] }).opened![0]!));
  expect(`${opened.origin}${opened.pathname}`).toBe('https://www.linkedin.com/oauth/native-pkce/authorization');
  expect(opened.searchParams.get('client_id')).toBe('86exampleclient');
  expect(opened.searchParams.get('response_type')).toBe('code');
  expect(opened.searchParams.get('code_challenge_method')).toBe('S256');
  expect(opened.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(opened.searchParams.get('scope')).toBe('openid profile w_member_social');
  expect(opened.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/);
  await screenshots(app, page, 'settings-linkedin');

  // The wait can be cancelled, and the redirect stops listening.
  const redirect = opened.searchParams.get('redirect_uri')!;
  await card.getByTestId('linkedin-cancel').click();
  await expect(card.getByTestId('linkedin-error')).toContainText('The sign-in was cancelled.');
  await expect(card.getByTestId('linkedin-sign-in')).toHaveText('Sign in with LinkedIn');
  await expect.poll(() => fetch(redirect).then(() => 'open', () => 'closed')).toBe('closed');

  // Without the client ID again, the card points to the drafts table.
  await card.getByTestId('linkedin-client-id').fill('');
  await card.getByTestId('linkedin-client-save').click();
  await expect(card.getByTestId('linkedin-state')).toHaveAttribute('data-state', 'no-client');
  await card.getByRole('link', { name: 'open the drafts' }).click();
  await expect(page).toHaveURL(/#\/packs\?tab=tables&table=linkedin_posts/);
});
