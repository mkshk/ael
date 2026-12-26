// Settings → API keys and MCP servers (main/integrations; docs/decisions/0014, items 1, 2, 5 and 6):
// - an API key saved in Settings stays out of the policy, the renderer and the log, reaches the engine,
//   and goes only into the header its [keys] table names when a workflow calls the API;
// - a program on this computer added as an MCP server is checked, synced and its tools classified;
// - a server over HTTP that signs in with OAuth: the browser is stubbed, the authorization server is a
//   fake on loopback (tests/unit/fixtures/fake-as.ts);
// - AEL's list adds a remote server in one step (nothing is contacted until it is synced).
//
// Nothing leaves this computer: every server here listens on 127.0.0.1.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { FakeAs } from '../unit/fixtures/fake-as';
import { baseEngineCommand, repoRoot } from './fixtures/demo.cjs';
import { engineState, expectNoSecretOnDisk, launchDemo, nav, screenshots, sleep } from './helpers';

const SECRET = 'test-key-e2e-0123456789abcdef';

/** An API on loopback that records the headers of each request. */
async function api(): Promise<{ url: string; seen: http.IncomingHttpHeaders[]; close(): Promise<void> }> {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"temperature": 21}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const WEATHER = (url: string) => `workflow weather {
  permissions { web.request: ["${url}"] }
  step answer {
    use http.request
      url: "${url}/today"
  }
  output { status = answer.status  temperature = answer.json.temperature }
}
`;

/** The policy text, once the engine answers (saving or removing a key restarts it). */
async function policyText(page: Page): Promise<string> {
  for (let i = 0; ; i++) {
    const answer = (await page.evaluate(() => window.ael.policy.get())) as { ok: boolean; value?: { text: string }; error?: unknown };
    if (answer.ok && answer.value) return answer.value.text;
    if (i >= 150) throw new Error(`the policy cannot be read: ${JSON.stringify(answer.error)}`);
    await sleep(200);
  }
}

async function run(page: Page, id: string): Promise<{ status: string; error?: { message: string }; outputs: Record<string, unknown> }> {
  const detail = (await page.evaluate((runId) => window.ael.runs.get(runId), id)) as { ok: boolean; value?: any };
  return detail.ok ? { ...detail.value.run, outputs: detail.value.outputs } : { status: 'unknown', outputs: {} };
}

test('integrations: an API key the workflow never sees, an MCP program checked, synced and classified, an OAuth sign-in, and AEL’s list', async () => {
  test.setTimeout(240_000);
  const weather = await api();
  const as = await new FakeAs({ iss: true, scope: 'read' }).start();
  try {
    const { app, page, dataDir } = await launchDemo({
      policyEdit: (policy) => policy.replace('[permissions]\n', `[permissions]\n"web.request" = ["${weather.url}"]\n`),
      policyExtra: '[web]\nallow_private = true',
    });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Settings' }).click();

    // ---- An API key: the value goes to the key store and the engine, nowhere else.
    const keys = page.getByTestId('settings-keys');
    await keys.scrollIntoViewIfNeeded();
    await expect(keys.getByTestId('keys-empty')).toBeVisible();
    await keys.getByTestId('key-add').click();
    const keyForm = keys.getByTestId('key-form');
    await keyForm.getByTestId('key-name').fill('Weather');
    await expect(keyForm.getByTestId('key-name')).toHaveValue('weather');
    await keyForm.getByTestId('key-urls').fill(weather.url.replace('http://', ''));
    await keyForm.getByTestId('key-header').fill('X-Api-Key');
    await expect(keyForm.getByTestId('key-prefix')).toHaveValue('');
    await keyForm.getByTestId('key-value').fill(SECRET);
    await screenshots(app, page, 'settings-key-form');
    await keyForm.getByTestId('key-save').click();
    await expect(keyForm).toHaveCount(0);
    await expect(keys.locator('[data-testid="key-row"][data-name="weather"]')).toHaveAttribute('data-set', 'true');
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const policy = await policyText(page);
    expect(policy).toContain(`[keys.weather]\nurls = ["${weather.url.replace('http://', '')}"]\nheader = "X-Api-Key"\nprefix = ""\n`);
    expect(policy).not.toContain(SECRET);
    expect(JSON.stringify(await page.evaluate(() => window.ael.integrations.info()))).not.toContain(SECRET);

    // A workflow calls the API: the engine adds the header; the run's record does not hold the key.
    const started = (await page.evaluate((r) => window.ael.runs.start({ ...r, mode: 'run' }), { source: WEATHER(weather.url), workflow: 'weather', inputs: {} })) as { ok: boolean; value?: { runId: string }; error?: unknown };
    expect(started.ok, JSON.stringify(started.error)).toBe(true);
    const runId = started.value!.runId;
    let state = await run(page, runId);
    for (let i = 0; i < 150 && !['succeeded', 'failed', 'waiting'].includes(state.status); i++) {
      await sleep(200);
      state = await run(page, runId);
    }
    if (state.status === 'waiting') {
      await page.goto(`app://ael/index.html#/approvals?run=${runId}`);
      await page.getByTestId('approval').getByRole('button', { name: 'Approve' }).click();
      for (let i = 0; i < 150 && !['succeeded', 'failed'].includes(state.status); i++) {
        await sleep(200);
        state = await run(page, runId);
      }
    }
    expect(state.status, JSON.stringify(state.error)).toBe('succeeded');
    expect(state.outputs).toEqual({ status: 200, temperature: 21 });
    expect(weather.seen.at(-1)?.['x-api-key']).toBe(SECRET);
    expect(JSON.stringify(await page.evaluate((id) => window.ael.runs.get(id), runId))).not.toContain(SECRET);

    // ---- A program on this computer as an MCP server: checked, synced, its tools classified.
    await page.goto('app://ael/index.html#/settings#mcp');
    const mcp = page.getByTestId('settings-mcp');
    await mcp.scrollIntoViewIfNeeded();
    await expect(mcp.getByTestId('mcp-empty')).toBeVisible();
    await mcp.getByTestId('mcp-add').click();
    const form = mcp.getByTestId('mcp-form');
    await form.getByTestId('mcp-name').fill('notes');
    await form.getByTestId('mcp-transport').selectOption('stdio');
    const python = baseEngineCommand()[0] as string;
    await form.getByTestId('mcp-command').fill([python, '-I', path.join(repoRoot, 'engine', 'tests', 'fake_mcp_server.py')].join('\n'));
    await form.getByTestId('mcp-save').click();
    await expect(form).toHaveCount(0);
    const notes = mcp.locator('[data-testid="mcp-server"][data-name="notes"]');
    await expect(notes).toHaveAttribute('data-synced', 'false');
    expect(await policyText(page)).toMatch(/^"mcp\.notes" = \["\*"\]/m);
    await notes.getByTestId('mcp-check').click();
    await expect(notes.getByTestId('mcp-check-result')).toHaveAttribute('data-drift', 'true', { timeout: 30_000 });
    await notes.getByTestId('mcp-sync').click();
    await expect(notes).toHaveAttribute('data-synced', 'true', { timeout: 30_000 });
    const remove = notes.locator('[data-testid="mcp-tool"][data-tool="delete_note"]');
    await expect(remove).toBeVisible();
    await remove.getByTestId('mcp-tool-effect').selectOption('irreversible');
    await notes.locator('[data-testid="mcp-tool"][data-tool="searchNotes"]').getByTestId('mcp-tool-effect').selectOption('read');
    await notes.getByTestId('mcp-effects-save').click();
    await expect(notes.getByTestId('mcp-effects-save')).toBeDisabled({ timeout: 30_000 });
    // Every tool's classification is written, so a later change in the server's annotations cannot change it.
    expect(await policyText(page)).toContain('effects = { "ask_back" = "external", "delete_note" = "irreversible", "env" = "external", "fail" = "external", "searchNotes" = "read", "slow" = "external" }');
    await expect(remove.getByTestId('mcp-tool-effect')).toHaveValue('irreversible');

    // ---- A server that signs in with OAuth. The "browser" follows the authorization server's redirect.
    await app.evaluate(({ shell }) => {
      shell.openExternal = (async (url: string) => {
        const answer = await fetch(url, { redirect: 'manual' });
        const back = answer.headers.get('location');
        if (back) await fetch(back);
      }) as typeof shell.openExternal;
    });
    await mcp.getByTestId('mcp-add').click();
    await form.getByTestId('mcp-name').fill('tracker');
    await form.getByTestId('mcp-url').fill(`${as.base}/mcp`);
    await form.getByTestId('mcp-auth').selectOption('oauth');
    await form.getByTestId('mcp-save').click();
    await expect(form).toHaveCount(0);
    const tracker = mcp.locator('[data-testid="mcp-server"][data-name="tracker"]');
    await expect(tracker.getByTestId('mcp-not-signed-in')).toBeVisible();
    await tracker.getByTestId('mcp-sign-in').click();
    await expect(tracker.getByTestId('mcp-signed-in')).toBeVisible({ timeout: 30_000 });
    await expect(tracker.getByTestId('mcp-sign-out')).toBeVisible();
    expect(as.issued).toBe(1);
    const appLog = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
    expect(appLog).toContain('signed in to the MCP server tracker');
    for (const secret of [SECRET, 'at-1', 'rt-1', 'code-1']) expect(appLog).not.toContain(secret);
    expect(await policyText(page)).not.toMatch(/at-1|rt-1/);
    await screenshots(app, page, 'settings-mcp');

    // ---- AEL's list: a remote server in one step.
    await mcp.getByTestId('mcp-catalog').click();
    const dialog = page.getByTestId('catalog-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-testid="catalog-entry"][data-kind="local"]')).toHaveCount(3);
    await screenshots(app, page, 'settings-mcp-catalog');
    const deepwiki = dialog.locator('[data-testid="catalog-entry"][data-id="deepwiki"]');
    await deepwiki.getByTestId('catalog-add').click();
    await deepwiki.getByTestId('catalog-confirm').click();
    await expect(dialog).toHaveCount(0);
    const added = mcp.locator('[data-testid="mcp-server"][data-name="deepwiki"]');
    await expect(added).toHaveAttribute('data-remote', 'true');
    await expect(added.getByTestId('mcp-remote-note')).toBeVisible();
    expect(await policyText(page)).toContain("# Settings → MCP servers: DeepWiki, from AEL's list.\n[mcp.servers.deepwiki]\nurl = \"https://mcp.deepwiki.com/mcp\"\n");

    // Removing takes each table and grant; the key goes last, once no server uses it.
    for (const name of ['deepwiki', 'tracker', 'notes']) {
      await mcp.locator(`[data-testid="mcp-server"][data-name="${name}"]`).getByTestId('mcp-remove').click();
      await expect(mcp.locator(`[data-testid="mcp-server"][data-name="${name}"]`)).toHaveCount(0);
    }
    await expect(mcp.getByTestId('mcp-empty')).toBeVisible();
    await keys.locator('[data-testid="key-row"][data-name="weather"]').getByTestId('key-remove').click();
    await expect(keys.getByTestId('keys-empty')).toBeVisible();
    // Removing a saved key restarts the engine, so that it no longer holds it.
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const after = await policyText(page);
    expect(after).not.toMatch(/\[mcp\.servers\.|"mcp\.|\[keys\./);
    // The key went to the weather API in a header: no log, run or file holds it.
    expectNoSecretOnDisk(dataDir, [SECRET]);
  } finally {
    await as.stop();
    await weather.close();
  }
});
