// The Packs screen (main/packs/manager.ts; docs/decisions/0015, items 2 and 4–8): a built-in pack granted
// with a folder from the system dialog and written into the policy, tested and dry-run; a signed copy whose
// publisher key is added; a suggested automation that opens the Automations form filled in; a table edited,
// copied, exported and emptied; removing a pack takes its grant out of the policy.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots } from './helpers';

const PACKS = path.resolve(__dirname, '..', '..', '..', 'packs');
const FIXTURES = path.resolve(__dirname, '..', 'unit', 'fixtures', 'minisign');
const keyOf = (file: string): string => fs.readFileSync(path.join(FIXTURES, file), 'utf8').trim().split('\n').pop()!;
const PUBLISHER_KEY = keyOf('publisher.pub');
const OTHER_KEY = keyOf('other.pub');

/** The system's dialogs answer as the person would. */
async function answerDialogs(app: ElectronApplication, open: string, save: string): Promise<void> {
  await app.evaluate(
    ({ dialog }, chosen) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen.open] })) as unknown as typeof dialog.showOpenDialog;
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: chosen.save })) as unknown as typeof dialog.showSaveDialog;
      // "Is the pack a .aelpack file or a folder?": a folder.
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox;
    },
    { open, save },
  );
}

test('packs: a built-in pack granted, tested and dry-run; a signed pack’s publisher trusted; a suggested automation; a table; removed', async () => {
  test.setTimeout(300_000);
  const { app, page, workDir, dataDir } = await launchDemo();
  const out = path.join(workDir, 'out');
  fs.mkdirSync(out, { recursive: true });
  const csv = path.join(out, 'leads.csv');
  await answerDialogs(app, out, csv);
  const policyFile = path.join(dataDir, 'profiles', 'default', 'ael.toml');
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Packs' }).click();
  const list = page.getByTestId('packs-list');
  await expect(list.locator('[data-testid="builtin-pack"]')).toHaveCount(6);
  await expect(list.getByTestId('publishers-empty')).toBeVisible();
  await screenshots(app, page, 'packs-list');

  // ---- A built-in pack: what it asks for, a folder chosen in the system dialog, one click to install and grant.
  await list.locator('[data-testid="builtin-pack"][data-pack="lead_magnets"]').getByTestId('builtin-pack-open').click();
  const inspection = page.getByTestId('pack-inspection');
  await expect(inspection.getByTestId('pack-signature')).toHaveAttribute('data-state', 'builtin');
  await expect(inspection.locator('[data-testid="pack-workflow"]')).toHaveCount(2);
  const folder = inspection.locator('[data-testid="pack-request"][data-scope="filesystem.write"]');
  await expect(folder).toHaveAttribute('data-kind', 'folder');
  await expect(inspection.getByTestId('pack-install')).toBeDisabled();
  await folder.getByTestId('pack-request-choose').click();
  await expect(folder.getByTestId('pack-request-path')).toHaveText(out);
  await expect(inspection.getByTestId('pack-install')).toBeEnabled();
  await screenshots(app, page, 'packs-grant');
  await inspection.getByTestId('pack-install').click();
  await expect(page.getByTestId('packs-notice')).toContainText('Lead magnets is installed');
  const magnets = page.locator('[data-testid="pack"][data-pack="lead_magnets"]');
  await expect(magnets).toHaveAttribute('data-granted', 'true');
  const policy = fs.readFileSync(policyFile, 'utf8');
  expect(policy).toContain('[packs.lead_magnets]');
  expect(policy).toContain(`permissions = { "filesystem.write" = [${JSON.stringify(out)}] }`);

  // ---- Its tests, with their mocks.
  await magnets.getByTestId('pack-test').click();
  await expect(magnets.getByTestId('pack-test-results')).toHaveAttribute('data-ok', 'true', { timeout: 90_000 });

  // ---- A pack whose requests are all optional, granted nothing; its suggested automation opens the form filled in.
  await list.locator('[data-testid="builtin-pack"][data-pack="automation_starters"]').getByTestId('builtin-pack-open').click();
  await expect(inspection.locator('[data-testid="pack-request"]')).toHaveCount(8);
  await inspection.getByTestId('pack-install').click();
  const starters = page.locator('[data-testid="pack"][data-pack="automation_starters"]');
  await expect(starters).toHaveAttribute('data-granted', 'true');
  expect(fs.readFileSync(policyFile, 'utf8')).toContain('[packs.automation_starters]\nversion = ');
  await starters.getByTestId('pack-suggested').getByTestId('pack-set-up').first().click();
  const form = page.getByTestId('automation-form');
  await expect(form.getByTestId('automation-name')).toHaveValue('automation-starters-daily-briefing');
  await expect(form.getByTestId('automation-schedule')).toHaveValue('0 7 * * 1-5');
  await expect(form.getByTestId('automation-workflow')).toContainText(path.join('packs', 'automation_starters', 'workflows'));
  await expect(form.getByTestId('automation-entry')).toHaveValue('daily_briefing');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await nav(page).getByRole('link', { name: 'Packs' }).click();

  // ---- A dry run of one of its workflows, from the Packs list.
  await magnets.locator('[data-testid="pack-workflow-row"][data-workflow="write_guide"]').getByTestId('pack-dry-run').click();
  const run = page.getByTestId('pack-run-dialog');
  await run.getByRole('textbox', { name: /^topic/ }).fill('Customer email for small shops');
  await expect(run.getByText("Leave empty to use the pack's prompt.")).toBeVisible();
  await run.getByTestId('pack-run-start').click();
  await expect(page).toHaveURL(/#\/runs\/[A-Za-z0-9_-]+/);
  await nav(page).getByRole('link', { name: 'Packs' }).click();

  // ---- A signed copy: the publisher's key is unknown until added, and is checked against the signature first.
  const signed = path.join(workDir, 'signed', 'lead_magnets');
  fs.cpSync(path.join(PACKS, 'lead_magnets'), signed, { recursive: true, filter: (src) => !src.split(path.sep).includes('.ael') });
  fs.copyFileSync(path.join(FIXTURES, 'manifest.json.minisig'), path.join(signed, 'manifest.json.minisig'));
  await answerDialogs(app, signed, csv);
  await page.getByTestId('packs-import').click();
  await expect(inspection.getByTestId('pack-signature')).toHaveAttribute('data-state', 'unknown');
  await expect(inspection.getByTestId('pack-installed-note')).toContainText('installed already');
  await inspection.getByTestId('pack-trust-key').fill(OTHER_KEY);
  await inspection.getByTestId('pack-trust').click();
  await expect(inspection.getByTestId('pack-trust-error')).toContainText('did not sign the pack');
  await inspection.getByTestId('pack-trust-key').fill(PUBLISHER_KEY);
  await inspection.getByTestId('pack-trust-name').fill('AEL test publisher');
  await inspection.getByTestId('pack-trust').click();
  await expect(inspection.getByTestId('pack-signature')).toHaveAttribute('data-state', 'trusted');
  await expect(inspection.getByTestId('pack-signature')).toContainText('Signed by AEL test publisher (key F556EDDBDF141DFE)');
  await screenshots(app, page, 'packs-signed');
  await inspection.getByRole('button', { name: 'Cancel' }).click();
  const publisher = list.locator('[data-testid="publisher"][data-key="F556EDDBDF141DFE"]');
  await expect(publisher).toContainText('AEL test publisher');
  await publisher.getByTestId('publisher-remove').click();
  await expect(list.getByTestId('publishers-empty')).toBeVisible();

  // ---- Tables: a row edited, its text copied, the table exported and emptied.
  const seeded = await page.evaluate(() => window.ael.tables.saveRow({ table: 'leads', key: 'acme.example', row: { company: 'Acme', score: 8, text: 'Hello Acme' } }));
  expect(seeded.ok).toBe(true);
  await page.getByTestId('tables-tab').click();
  const detail = page.getByTestId('table-detail');
  await expect(detail).toHaveAttribute('data-table', 'leads');
  const row = detail.locator('[data-testid="table-row"][data-key="acme.example"]');
  await expect(row).toContainText('Acme');
  await row.getByTestId('table-row-edit').click();
  const editor = page.getByTestId('row-editor');
  await editor.getByTestId('row-json').fill('{"company": "Acme Ltd", "score": 9, "text": "Hello Acme Ltd"}');
  await editor.getByTestId('row-save').click();
  await expect(row).toContainText('Acme Ltd');
  await row.getByTestId('table-row-copy').click();
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Hello Acme Ltd');
  await screenshots(app, page, 'packs-tables');
  await detail.getByTestId('table-export').click();
  await expect(detail.getByTestId('table-exported')).toContainText(csv);
  const exported = fs.readFileSync(csv, 'utf8');
  expect(exported).toContain('Acme Ltd');
  await detail.getByTestId('table-drop').click();
  await page.getByTestId('table-drop-yes').click();
  await expect(page.getByRole('tabpanel', { name: 'Tables' })).toContainText('No tables yet');

  // ---- Removing a pack removes its grant.
  await page.getByTestId('packs-tab').click();
  await magnets.getByTestId('pack-remove').click();
  await page.getByTestId('pack-remove-yes').click();
  await expect(list.locator('[data-testid="builtin-pack"][data-pack="lead_magnets"]')).toBeVisible();
  expect(fs.readFileSync(policyFile, 'utf8')).not.toContain('[packs.lead_magnets]');
});
