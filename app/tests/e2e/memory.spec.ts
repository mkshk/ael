// The Memory screen (main/memory.ts, engine ael.ingest): a folder added with a click is kept
// indexed by the engine, searched by meaning, edited and deleted from; the policy changes only
// on a click; and stopping the watch takes the folder out of the policy again.
//
// The embedding model is a fake Ollama on loopback (fixtures/fake-ollama.ts): nothing is downloaded.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startFakeOllama } from './fixtures/fake-ollama';
import { engineState, launchDemo, mainNow, nav, screenshots, waitOnMainClock } from './helpers';

test('a watched folder is indexed, searched, edited and forgotten', async () => {
  const ollama = await startFakeOllama();
  try {
    const models = `[models]\nurl = "${ollama.url}"\ntimeout = "10s"\n\n[models.roles]\ndefault = "chat:1"\nembed = "embed:1"`;
    const { app, page, workDir } = await launchDemo({ policyExtra: models });
    const notes = path.join(workDir, 'notes');
    fs.mkdirSync(path.join(notes, 'trips'), { recursive: true });
    fs.writeFileSync(path.join(notes, 'cats.md'), '# Cats\n\nCats purr when they are happy and warm.\n');
    fs.writeFileSync(path.join(notes, 'trips', 'lisbon.txt'), 'Lisbon trip: trams, tiles and custard tarts in March.\n');
    // Not a document or an image, so skipped whether or not this machine has OCR.
    fs.writeFileSync(path.join(notes, 'song.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x04]));
    const old = new Date(Date.now() - 60_000);
    for (const f of ['cats.md', 'trips/lisbon.txt', 'song.mp3']) fs.utimesSync(path.join(notes, f), old, old);
    await app.evaluate(({ dialog }, chosen) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
    }, notes);

    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Memory' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Memory');
    await expect(page.getByText('Nothing in memory yet')).toBeVisible();
    await screenshots(app, page, 'memory-empty');

    // Without a click the policy does not change (the click on Memory is older than the gate's 1.5 s
    // window, measured on the clock the gate reads).
    await waitOnMainClock(app, await mainNow(app), 1_800);
    const refused = (await page.evaluate(() => window.ael.memory.addWatch())) as { ok: boolean; error?: { code: string } };
    expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });

    await page.getByRole('button', { name: 'Add folder' }).click();
    const watch = page.getByTestId('memory-watch');
    // The app keeps the folder's real path: on Windows that is the long form of an 8.3 temp path.
    await expect(watch).toContainText(fs.realpathSync.native(notes));
    await expect(watch).toContainText('into notes');
    await expect(watch).toContainText('2 files indexed', { timeout: 45_000 });
    await expect(watch).toContainText('1 skipped');
    await expect(watch).toContainText('Watching');
    const policy = (await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } };
    expect(policy.value.text).toContain('[[memory.watch]]');
    expect(policy.value.text).toContain('collection = "notes"');

    const collection = page.getByTestId('memory-collection');
    await expect(collection.getByRole('heading', { name: 'notes' })).toBeVisible();
    await expect(collection.getByTestId('memory-item')).toHaveCount(2);

    // Search by meaning.
    await collection.getByRole('searchbox', { name: 'Search this collection' }).fill('why do cats purr');
    await collection.getByRole('button', { name: 'Search', exact: true }).click();
    const results = collection.getByRole('list', { name: 'Search results' });
    await expect(results.getByTestId('memory-item').first()).toContainText('Cats purr when they are happy');
    await expect(results.getByTestId('memory-item').first()).toContainText('match');
    await screenshots(app, page, 'memory');
    await collection.getByRole('button', { name: 'Clear' }).click();

    // Edit an item: the new text is embedded again.
    const lisbon = collection.getByTestId('memory-item').filter({ hasText: 'Lisbon' });
    await lisbon.getByRole('button', { name: 'Edit' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit memory' });
    await editor.getByRole('textbox', { name: 'Text' }).fill('Lisbon trip: trams and tiles, in April.');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toHaveCount(0);
    await expect(collection.getByTestId('memory-item').filter({ hasText: 'in April' })).toHaveCount(1);

    // Delete it.
    await collection.getByTestId('memory-item').filter({ hasText: 'in April' }).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog', { name: 'Delete this item?' }).getByRole('button', { name: 'Delete' }).click();
    await expect(collection.getByTestId('memory-item')).toHaveCount(1);

    // A deleted file loses its items.
    fs.rmSync(path.join(notes, 'cats.md'));
    await expect(collection.getByTestId('memory-item')).toHaveCount(0, { timeout: 30_000 });

    // Stop watching: the policy no longer names the folder; the collection stays until deleted.
    await watch.getByRole('button', { name: 'Stop watching' }).click();
    await expect(page.getByTestId('memory-watch')).toHaveCount(0);
    const after = (await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } };
    expect(after.value.text).not.toContain('[[memory.watch]]');
    await collection.getByRole('button', { name: 'Delete collection' }).click();
    await page.getByRole('dialog', { name: 'Delete notes?' }).getByRole('button', { name: 'Delete collection' }).click();
    await expect(page.getByText('Nothing in memory yet')).toBeVisible();
  } finally {
    await ollama.close();
  }
});
