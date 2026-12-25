// Mail in the person's own accounts (main/accounts; engine mail.*, decision 0013): an IMAP account is
// added in Settings with its password, which never reaches the renderer or the policy; a workflow's
// message waits for approval with every recipient and the whole text; the send goes out once approved and
// counts against the day's cap; the do-not-mail list shows what workflows added, and only a click takes
// an address off; removing the account takes its grants and password with it.
//
// No mail leaves this computer: IMAP and SMTP are the engine's own test fakes, on loopback.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { expect, test, type Page } from '@playwright/test';
import { baseEngineCommand } from './fixtures/demo.cjs';
import { engineState, launchDemo, nav, screenshots, sleep } from './helpers';

const PASSWORD = 'app-pass';

const HELLO = `workflow hello {
  input { to: String }
  permissions { mail.send: ["work"] }
  step sent { use mail.send  to: [input.to]  subject: "Lunch on Friday"  text: "Hi Ada,\\n\\nShall we have lunch on Friday?\\n\\nMe" }
  output { recipients = sent.recipients  left = sent.left_today }
}
`;

const UNSUBSCRIBE = `workflow unsubscribe {
  permissions { mail.suppress: ["*"] }
  step listed { use mail.suppress  addresses: ["gone@example.org"]  reason: "replied unsubscribe" }
  output { added = listed.added }
}
`;

interface FakeMail {
  imap: number;
  smtp: number;
  sent(): Promise<{ from: string; to: string[]; data: string }[]>;
  close(): void;
}

/** engine/tests/fake_mail.py's IMAP and SMTP servers, through fixtures/fake_mail_server.py. */
async function fakeMail(): Promise<FakeMail> {
  const python = baseEngineCommand()[0] as string;
  const child: ChildProcessWithoutNullStreams = spawn(python, ['-I', path.join(__dirname, 'fixtures', 'fake_mail_server.py')]);
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => {
    const line = await lines.next();
    if (line.done) throw new Error('the fake mail servers stopped');
    return line.value;
  };
  const ports = JSON.parse(await next()) as { imap: number; smtp: number };
  return {
    ...ports,
    sent: async () => {
      child.stdin.write('sent\n');
      return JSON.parse(await next());
    },
    close: () => child.stdin.end(),
  };
}

async function start(page: Page, source: string, workflow: string, inputs: Record<string, unknown> = {}): Promise<string> {
  const started = (await page.evaluate((r) => window.ael.runs.start({ ...r, mode: 'run' }), { source, workflow, inputs })) as {
    ok: boolean;
    value?: { runId: string };
    error?: unknown;
  };
  if (!started.ok || !started.value) throw new Error(`the run did not start: ${JSON.stringify(started.error)}`);
  return started.value.runId;
}

async function run(page: Page, id: string): Promise<{ status: string; error?: { type: string; message: string }; outputs: any }> {
  const detail = (await page.evaluate((runId) => window.ael.runs.get(runId), id)) as { ok: boolean; value?: any };
  return detail.ok ? { ...detail.value.run, outputs: detail.value.outputs } : { status: 'unknown', outputs: {} };
}

async function until(page: Page, id: string, statuses: string[]): Promise<Awaited<ReturnType<typeof run>>> {
  for (let i = 0; i < 300; i++) {
    const r = await run(page, id);
    if (statuses.includes(r.status)) return r;
    await sleep(200);
  }
  // Say where it stopped: the run's state and its steps.
  const detail = await page.evaluate((runId) => window.ael.runs.get(runId), id);
  throw new Error(`run ${id} did not reach ${statuses.join(' or ')}: ${JSON.stringify(detail).slice(0, 2000)}`);
}

const policyText = async (page: Page): Promise<string> => ((await page.evaluate(() => window.ael.policy.get())) as { ok: true; value: { text: string } }).value.text;

test('accounts: an IMAP account with its password, a message approved with all it says, the daily cap, the do-not-mail list, and removal', async () => {
  test.setTimeout(180_000);
  const mail = await fakeMail();
  try {
    const { app, page, dataDir } = await launchDemo();
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Settings' }).click();
    const card = page.getByTestId('settings-accounts');
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('accounts-none')).toBeVisible();

    // Add the account: the form starts with reading ticked, nothing that changes or sends.
    await card.getByTestId('account-add').click();
    const form = card.getByTestId('account-form');
    await expect(form.getByTestId('account-kind')).toHaveValue('imap');
    await form.getByTestId('account-name').fill('Work');
    await expect(form.getByTestId('account-name')).toHaveValue('work');
    await form.getByTestId('account-address').fill('me@example.org');
    await form.getByTestId('account-display-name').fill('Me');
    await form.getByTestId('account-imap-host').fill('127.0.0.1');
    await form.getByTestId('account-imap-port').fill(String(mail.imap));
    await form.getByTestId('account-smtp-host').fill('127.0.0.1');
    await form.getByTestId('account-smtp-port').fill(String(mail.smtp));
    await expect(form.locator('[data-grant="mail.read"]')).toBeChecked();
    await expect(form.locator('[data-grant="mail.send"]')).not.toBeChecked();
    await form.locator('[data-grant="mail.send"]').check();
    // Without a password a new account is not saved.
    await form.getByTestId('account-save').click();
    await expect(form.getByTestId('account-error')).toContainText('Enter the password');
    await form.getByTestId('account-password').fill(PASSWORD);
    await screenshots(app, page, 'settings-account-form');
    await form.getByTestId('account-save').click();
    await expect(form).toHaveCount(0);
    const row = card.locator('[data-testid="account"][data-name="work"]');
    await expect(row.getByTestId('account-status')).toHaveAttribute('data-ok', 'true');
    await expect(row.getByTestId('account-where')).toHaveText('me@example.org · 127.0.0.1');
    await expect(row.getByTestId('account-grants')).toHaveText('Workflows may: search and read mail, send mail (each message asks you first)');
    // The password went to the engine (it restarted with it), not to the policy or the renderer.
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const policy = await policyText(page);
    expect(policy).toContain('[accounts.work]');
    expect(policy).toMatch(/^"mail\.send" = \["work"\]/m);
    expect(policy).toMatch(/^"mail\.suppress" = \["\*"\]/m);
    expect(policy).not.toContain(PASSWORD);
    expect(JSON.stringify(await page.evaluate(() => window.ael.accounts.info()))).not.toContain(PASSWORD);
    expect(fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8')).not.toContain(PASSWORD);

    // Settings → Email: a lower cap, and the postal address marketing mail carries.
    const email = page.getByTestId('settings-email');
    await email.scrollIntoViewIfNeeded();
    await email.getByTestId('email-limit').fill('5');
    await email.getByTestId('email-postal').fill('1 Example Street, Springfield');
    await email.getByTestId('email-save').click();
    await expect(email.getByTestId('email-save')).toBeDisabled();
    await expect(email.locator('[data-testid="email-sent"][data-account="work"]')).toHaveText('work: 0 of 5');
    expect(await policyText(page)).toContain('[mail]\ndaily_limit = 5\npostal_address = "1 Example Street, Springfield"');

    // A workflow's message waits for approval, showing every recipient and the whole text.
    const helloId = await start(page, HELLO, 'hello', { to: 'Ada <ada@example.org>' });
    for (let i = 0; i < 150 && (await run(page, helloId)).status !== 'waiting'; i++) await sleep(200);
    await page.goto(`app://ael/index.html#/approvals?run=${helloId}`);
    const approval = page.getByTestId('approval');
    const preview = approval.getByTestId('mail-preview');
    // The engine sends bare addresses: the preview shows the To line as it goes out.
    await expect(preview.getByTestId('mail-to')).toHaveText('ada@example.org');
    await expect(preview.getByTestId('mail-subject')).toHaveText('Lunch on Friday');
    await expect(preview.getByTestId('mail-text')).toContainText('Shall we have lunch on Friday?');
    await expect(preview.getByTestId('mail-left')).toHaveText('After this message, this account may send to 4 more recipients today (of 5).');
    expect(await mail.sent()).toEqual([]);
    await screenshots(app, page, 'approval-mail');
    await approval.getByRole('button', { name: 'Approve' }).click();
    const hello = await until(page, helloId, ['succeeded', 'failed']);
    expect(hello.status, JSON.stringify(hello.error)).toBe('succeeded');
    expect(hello.outputs).toEqual({ recipients: 1, left: 4 });
    const sent = await mail.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: 'me@example.org', to: ['ada@example.org'] });
    expect(sent[0]!.data).toContain('Subject: Lunch on Friday');
    // An ordinary message carries no marketing footer.
    expect(sent[0]!.data).not.toContain('Springfield');

    // A workflow adds an address to the do-not-mail list; only a click in Settings takes it off.
    const listedId = await start(page, UNSUBSCRIBE, 'unsubscribe');
    const listed = await until(page, listedId, ['succeeded', 'failed']);
    expect(listed.status, JSON.stringify(listed.error)).toBe('succeeded');
    await page.goto('app://ael/index.html#/settings#email');
    await email.scrollIntoViewIfNeeded();
    await expect(email.locator('[data-testid="email-sent"][data-account="work"]')).toHaveText('work: 1 of 5');
    const suppressed = email.locator('[data-testid="suppressed"][data-address="gone@example.org"]');
    await expect(suppressed).toContainText('replied unsubscribe');
    await screenshots(app, page, 'settings-email');
    const refused = await until(page, await start(page, HELLO, 'hello', { to: 'gone@example.org' }), ['succeeded', 'failed']);
    expect(refused.status).toBe('failed');
    expect(refused.error?.message).toContain('gone@example.org');
    expect(await mail.sent()).toHaveLength(1);
    await suppressed.getByTestId('unsuppress').click();
    await expect(email.getByTestId('email-suppressed-none')).toBeVisible();

    // Removing the account takes its table, its grants and its password.
    await page.goto('app://ael/index.html#/settings#accounts');
    await card.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'settings-accounts');
    await row.getByTestId('account-remove').click();
    await row.getByTestId('account-remove-confirm').click();
    await expect(card.getByTestId('accounts-none')).toBeVisible();
    const after = await policyText(page);
    expect(after).not.toContain('accounts.work');
    expect(after).not.toMatch(/"mail\./);
    const secrets = path.join(dataDir, 'account-secrets.json');
    if (fs.existsSync(secrets)) expect(Object.keys(JSON.parse(fs.readFileSync(secrets, 'utf8')).values ?? {})).toEqual([]);
  } finally {
    mail.close();
  }
});
