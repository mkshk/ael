// Web search for workflows (main/search.ts; engine web.search, decision 0010): a key is saved and
// never shown, a provider is chosen with one click, the banner says where searches go, a real run
// searches your SearXNG, and Off puts the policy back as it was.
//
// No search leaves this computer: SearXNG is a fake one on loopback, and Brave is chosen but never
// asked (no workflow runs while it is the provider).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import {
  engineState,
  expectNoSecretOnDisk,
  launchDemo,
  mainNow,
  nav,
  screenshots,
  sleep,
  waitOnMainClock,
  test,
} from './helpers';

const KEY = 'BSA-e2e-0000-not-a-real-key';

const SOURCE = `workflow find {
  input { query: String }
  permissions { web.search: ["*"] }
  step found { use web.search  query: input.query  count: 2 }
  output { first = found.results[0].url  title = found.results[0].title  provider = found.provider }
}
`;

/** A SearXNG with its JSON format on: answers /search?format=json, and records the queries. */
async function fakeSearxng(): Promise<{ url: string; queries: string[]; close(): Promise<void> }> {
  const queries: string[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/search' || url.searchParams.get('format') !== 'json') {
      response.writeHead(403).end('Forbidden');
      return;
    }
    queries.push(url.searchParams.get('q') ?? '');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        query: url.searchParams.get('q'),
        results: [
          { url: 'https://example.org/tiles', title: 'Lisbon tiles', content: 'Azulejos on every street.', engine: 'fake' },
          { url: 'https://example.org/trams', title: 'Trams', content: 'Line 28.', engine: 'fake' },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, queries, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** A real run through the app's own bridge (the engine restarts when a key is saved, on a new port). */
async function runToEnd(page: Page): Promise<any> {
  const started = (await page.evaluate(
    (source) => window.ael.runs.start({ source, workflow: 'find', inputs: { query: 'lisbon tiles' }, mode: 'run' }),
    SOURCE,
  )) as { ok: boolean; value?: { runId: string }; error?: unknown };
  if (!started.ok || !started.value) throw new Error(`the run did not start: ${JSON.stringify(started.error)}`);
  const runId = started.value.runId;
  for (let i = 0; i < 150; i += 1) {
    const detail = (await page.evaluate((id) => window.ael.runs.get(id), runId)) as { ok: boolean; value?: any };
    const run = detail.ok ? detail.value?.run : undefined;
    if (run && !['pending', 'queued', 'running'].includes(run.status)) return { ...run, outputs: detail.value.outputs };
    await sleep(200);
  }
  throw new Error('the run did not finish');
}

test('web search: a key, a provider chosen with a click, the banner, a real search of your SearXNG, and off again', async () => {
  const searxng = await fakeSearxng();
  try {
    const { app, page, dataDir } = await launchDemo();
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const before = ((await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } }).value.text;
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const card = page.getByTestId('settings-search');
    await card.scrollIntoViewIfNeeded();
    const state = card.getByTestId('search-state');
    await expect(state).toHaveAttribute('data-provider', 'none');
    await expect(page.getByTestId('remote-banner')).toHaveCount(0);
    const select = card.getByTestId('search-provider-select');
    await expect(select.getByRole('option', { name: 'Brave Search API' })).toBeDisabled();

    // Without a provider there is no grant either: a workflow that searches is refused before it starts.
    const off = await runToEnd(page);
    expect(off.status).toBe('failed');
    expect(off.error).toMatchObject({ type: 'PermissionDenied' });
    expect(off.error.message).toContain("needs 'web.search', but the policy grants nothing for it");

    // The Brave key: saved, never shown again; the engine restarts with it.
    const brave = card.locator('[data-testid="search-key"][data-provider="brave"]');
    await brave.getByTestId('search-key-input').fill(KEY);
    await brave.getByTestId('search-key-save').click();
    await expect(brave.getByTestId('search-key-status')).toHaveAttribute('data-saved', 'true', { timeout: 30_000 });
    await expect(brave.getByTestId('search-key-input')).toHaveValue('');
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    expect(await page.content()).not.toContain(KEY);

    // One click chooses Brave: [web.search] and a grant for its endpoint alone; never the key.
    await select.selectOption('brave');
    await card.getByTestId('search-use').click();
    await expect(state).toHaveAttribute('data-provider', 'brave', { timeout: 15_000 });
    await expect(state).toHaveAttribute('data-granted', 'true');
    const banner = page.getByTestId('remote-banner');
    await expect(banner).toHaveAttribute('data-search', 'brave');
    await expect(banner).toContainText('What workflows search for goes to Brave Search API.');
    let policy = ((await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } }).value.text;
    expect(policy).toContain('[web.search]\nprovider = "brave"');
    expect(policy).toContain('"web.search" = ["https://api.search.brave.com/res/v1/web/search"]');
    expect(policy).not.toContain(KEY);
    await expect(brave.getByTestId('search-key-remove')).toBeVisible();
    await brave.getByTestId('search-key-remove').click();
    await expect(brave.getByTestId('search-key-error')).toContainText('choose another provider, or Off, first');

    // Your SearXNG: the address, one click, and a real run searches it.
    await select.selectOption('searxng');
    await card.getByTestId('search-url-input').fill(`${searxng.url}/`);
    await card.getByTestId('search-use').click();
    await expect(state).toHaveAttribute('data-provider', 'searxng', { timeout: 15_000 });
    await expect(state).toContainText(`Workflows search with your SearXNG at ${searxng.url}.`);
    await expect(banner).toHaveAttribute('data-search', 'searxng');
    await expect(brave.getByTestId('search-key-error')).toHaveCount(0); // stale once the provider changed
    await card.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'settings-search');
    const run = await runToEnd(page);
    expect(run.status).toBe('succeeded');
    expect(run.outputs).toEqual({ first: 'https://example.org/tiles', title: 'Lisbon tiles', provider: 'searxng' });
    expect(searxng.queries).toEqual(['lisbon tiles']);

    // Off: the policy is as it was, the banner goes, and the key can be removed.
    await select.selectOption('none');
    await card.getByTestId('search-use').click();
    await expect(state).toHaveAttribute('data-provider', 'none', { timeout: 15_000 });
    await expect(banner).toHaveCount(0);
    policy = ((await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } }).value.text;
    expect(policy).toBe(before);
    await brave.getByTestId('search-key-remove').click();
    await expect(brave.getByTestId('search-key-status')).toHaveAttribute('data-saved', 'false', { timeout: 30_000 });

    // A policy change without a click is refused (the last click is older than the gate's 1.5 s window).
    await waitOnMainClock(app, await mainNow(app), 1_800);
    const refused = (await page.evaluate(() => window.ael.search.use({ provider: 'searxng', url: 'https://s.example.org' }))) as { ok: boolean; error?: { code: string } };
    expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expectNoSecretOnDisk(dataDir, [KEY]);
  } finally {
    await searxng.close();
  }
});
