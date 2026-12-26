// Settings → Updates (main/updates/; docs/decisions/0017): AEL asks GitHub's releases API (here a loopback
// server standing in for it) for the latest release, says a newer one is out, in the rail and in Settings,
// shows its notes as plain text and opens its release page after a click. An unpackaged build counts as the
// download that cannot replace itself on each system (the .tar.gz, the portable zip, the unsigned beta),
// so it only points to the release page. Real downloads and installs need a published release: they are
// on the owner's release checklist (docs/RELEASING.md).
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { engineState, launch, nav, screenshots } from './helpers';

const WHY = process.platform === 'win32' ? 'portable' : process.platform === 'darwin' ? 'unsigned-mac' : 'archive';

const RELEASE = {
  tag_name: 'v99.0.0',
  name: 'AEL 99.0.0',
  body: 'What changed:\n- Faster runs\n- <b>not HTML</b> and **not Markdown** either',
  published_at: '2027-01-10T12:00:00Z',
  draft: false,
  prerelease: false,
  html_url: 'https://evil.example/not-this-one',
};

test('Settings → Updates: a newer release on GitHub, its plain-text notes, the release page, automatic checks', async () => {
  test.setTimeout(150_000);
  const requests: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(RELEASE));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/mkshk/ael/releases/latest`;
  try {
    const { app, page, dataDir } = await launch({ AEL_UPDATES_API: api });
    const version = await app.evaluate(({ app }) => app.getVersion());
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const card = page.getByTestId('settings-updates');
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('updates-state')).toHaveAttribute('data-mode', 'notify');
    await expect(card.getByTestId('updates-state')).toHaveAttribute('data-why', WHY);
    await expect(card.getByTestId('updates-automatic')).toBeChecked();

    // Check now: GitHub (the stand-in) has a newer release.
    await card.getByTestId('updates-check').click();
    await expect(card.getByTestId('updates-state')).toHaveAttribute('data-state', 'available');
    await expect(card.getByTestId('updates-status')).toContainText('AEL 99.0.0 is available.');
    // The request names AEL's version and nothing else about this computer or person.
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r.url).toBe('/repos/mkshk/ael/releases/latest');
      expect(r.headers['user-agent']).toBe(`AEL/${version}`);
      expect(r.headers.cookie).toBeUndefined();
      expect(r.headers.authorization).toBeUndefined();
    }

    // The notes are plain text: no element from them reaches the page.
    await card.getByTestId('updates-notes').locator('summary').click();
    const notes = card.getByTestId('updates-notes').locator('pre');
    await expect(notes).toContainText('<b>not HTML</b> and **not Markdown** either');
    await expect(notes.locator('b')).toHaveCount(0);

    // The rail says so too, and leads here.
    const indicator = page.getByTestId('update-indicator');
    await expect(indicator).toHaveAttribute('data-state', 'available');
    await expect(indicator).toContainText('AEL 99.0.0 is available');
    await screenshots(app, page, 'settings-updates');

    // This copy cannot replace itself: it opens the release page, built from the version (not GitHub's link).
    await expect(card.getByTestId('updates-download')).toHaveCount(0);
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { opened?: string[] }).opened = opened;
      shell.openExternal = (async (url: string) => {
        opened.push(url);
      }) as typeof shell.openExternal;
    });
    await card.getByTestId('updates-open-release').click();
    await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])).toEqual(['https://github.com/mkshk/ael/releases/tag/v99.0.0']);

    // A script in the page cannot open it without a click (the presence gate).
    const refused = await page.evaluate(() => window.ael.updates.openRelease());
    expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });

    // Automatic checks can be turned off; the choice is kept.
    await card.getByTestId('updates-automatic').click();
    await expect(card.getByTestId('updates-automatic')).not.toBeChecked();
    await expect.poll(() => fs.readFileSync(path.join(dataDir, 'settings', 'updates.json'), 'utf8')).toContain('"automatic": false');

    // The rail's notice leads back to this card.
    await nav(page).getByRole('link', { name: 'Home', exact: true }).click();
    await page.getByTestId('update-indicator').click();
    await expect(page).toHaveURL(/#\/settings#updates$/);
    await expect(page.getByTestId('settings-updates')).toBeInViewport();
  } finally {
    server.close();
  }
});
