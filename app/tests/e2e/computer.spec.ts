// Computer use on a real X11 desktop (main/computer/, engine ael.computer and ael.hands, decision 0012).
// A separate app (fixtures/computer-target) plays the app the workflow works in; its event log is the
// ground truth: a click or a key in the log reached it through the helper's real X11 input.
//
// It needs an X server with the accessibility bus on, so it runs only where AEL_E2E_COMPUTER=1: CI's
// Linux computer-use step starts a D-Bus session, turns accessibility on, and runs this file under xvfb.
// Clicks in AEL itself go through DevTools, like a person's (the presence gate counts them).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { baseEngineCommand } from './fixtures/demo.cjs';
import { engineState, launchDemo, screenshots, sleep, test } from './helpers';

test.skip(process.platform !== 'linux' || process.env.AEL_E2E_COMPUTER !== '1', 'needs an X11 desktop with the accessibility bus on (CI: the computer-use step)');

const LOOK = `workflow look {
  permissions { computer.control: ["*"] }
  step seen { use computer.observe }
  output { elements = seen.elements  app = seen.app  note = seen.note }
}
`;

const FILL = `workflow fill {
  input { email: String  save: String  remove: String }
  permissions { computer.control: ["*"] }
  step seen { use computer.observe }
  step pick { use computer.click  target: input.email  after: [seen] }
  step typed { use computer.type  text: "ada@example.com" }
  step saved { use computer.click  target: input.save }
  step gone { use computer.click  target: input.remove }
  output { done = gone.action }
}
`;

// decision 0024: an app opened by its name (a desktop entry, as a launcher lists it), and the clipboard,
// which needs no session and asks for each read and write.
const OPEN = `workflow opened {
  permissions { computer.control: ["*"] }
  step o { use computer.open_app  app: "AEL Invoice Target" }
  step seen { use computer.observe  after: [o] }
  step w { use computer.clipboard_write  text: "INV-2042"  after: [seen] }
  step r { use computer.clipboard_read  after: [w] }
  output { how = o.how  elements = seen.elements  clip = r.text }
}
`;

interface Target {
  pid: number;
  events(): { type: string; id: string; trusted: boolean; key?: string; value?: string }[];
  focus(): Promise<void>;
  close(): void;
}

async function startTarget(): Promise<Target> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-target-'));
  const electron = require('electron') as unknown as string;
  const child: ChildProcess = spawn(electron, [path.join(__dirname, 'fixtures', 'computer-target', 'main.js')], {
    env: { ...process.env, TARGET_DIR: dir, ELECTRON_ENABLE_LOGGING: '' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const ready = path.join(dir, 'ready');
  for (let i = 0; i < 120 && !fs.existsSync(ready); i++) await sleep(250);
  if (!fs.existsSync(ready)) throw new Error('the target app did not start');
  return {
    pid: Number(fs.readFileSync(ready, 'utf8')),
    events: () =>
      fs
        .readFileSync(path.join(dir, 'events.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    focus: async () => {
      fs.writeFileSync(path.join(dir, 'focus'), '');
      for (let i = 0; i < 40 && fs.existsSync(path.join(dir, 'focus')); i++) await sleep(50);
      await sleep(400);
    },
    close: () => {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function start(page: Page, source: string, workflow: string, inputs: Record<string, unknown> = {}): Promise<string> {
  const started = (await page.evaluate((r) => window.ael.runs.start({ ...r, mode: 'run' }), { source, workflow, inputs })) as { ok: boolean; value?: { runId: string }; error?: unknown };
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
  throw new Error(`run ${id} did not reach ${statuses.join(' or ')}`);
}

/** Waits until the run asks for approval at `node` (a step, or the step's session: `step@session1`). */
async function asked(page: Page, runId: string, node: RegExp): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const list = (await page.evaluate(() => window.ael.approvals.list())) as { ok: boolean; value?: { runId: string; node: string; status: string }[] };
    if (list.value?.some((a) => a.runId === runId && node.test(a.node) && a.status === 'pending')) return;
    const r = await run(page, runId);
    if (['failed', 'cancelled', 'succeeded'].includes(r.status)) throw new Error(`run ${runId} ended (${r.status}) before it asked: ${JSON.stringify(r.error ?? r.outputs)}`);
    await sleep(200);
  }
  throw new Error(`run ${runId} did not ask at ${node}`);
}

async function openApproval(page: Page, runId: string) {
  await page.goto(`app://ael/index.html#/approvals?run=${runId}`);
  const approval = page.getByTestId('approval');
  await expect(approval).toBeVisible();
  return approval;
}

const overlayTitles = (app: import('@playwright/test').ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible()).map((w) => w.getTitle()));

test('computer use: a session asked once, actions in another app, an irreversible one approved with its picture, and Stop', async () => {
  test.setTimeout(240_000);
  const target = await startTarget();
  let dataDir: string | undefined;
  let passed = false;
  try {
    const python = baseEngineCommand()[0] as string;
    const launched = await launchDemo({
      // The policy grants computer use in any app but the denied ones; each workflow asks for it too.
      policyEdit: (policy) => policy.replace('[permissions]\n', '[permissions]\n"computer.control" = ["*"]\n'),
      env: { AEL_HANDS_COMMAND: JSON.stringify([python, '-I', '-m', 'ael.hands']) },
    });
    const { app, page } = launched;
    dataDir = launched.dataDir;
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });

    // Settings: the helper said hello on X11, with the accessibility tree.
    await expect.poll(async () => ((await page.evaluate(() => window.ael.computer.info())) as any).value?.backend, { timeout: 30_000 }).toBe('x11');
    expect(((await page.evaluate(() => window.ael.computer.info())) as any).value).toMatchObject({ accessibility: true, sessions: [], problem: null });

    // The first computer call asks for the session: these apps, this long, as its own approval.
    const lookId = await start(page, LOOK, 'look');
    await asked(page, lookId, /^seen@session1$/);
    let approval = await openApproval(page, lookId);
    await expect(approval.getByTestId('computer-session')).toContainText('any app except the denied ones, for up to 30 minutes');
    await screenshots(app, page, 'computer-session');
    await target.focus();
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');
    const look = await until(page, lookId, ['succeeded', 'failed']);
    expect(look.status, JSON.stringify(look.error)).toBe('succeeded');
    const elements = look.outputs.elements as { id: string; role: string; name: string | null }[];
    const id = (name: string) => elements.find((e) => e.name === name)?.id;
    expect(id('Save invoice'), JSON.stringify(look.outputs)).toBeTruthy();
    expect(id('Delete invoice')).toBeTruthy();
    expect(id('Email address')).toBeTruthy();
    // The run is over: so is its session, and the overlay is gone.
    await expect.poll(() => overlayTitles(app)).not.toContain('AEL is controlling this computer');

    // A new run asks again. Clicking, typing and a harmless click run without asking; Delete asks. The targets
    // are names, which the run finds in its own observation (ids belong to the observation that gave them).
    const fillId = await start(page, FILL, 'fill', { email: 'Email address', save: 'Save invoice', remove: 'Delete invoice' });
    await asked(page, fillId, /@session1$/);
    approval = await openApproval(page, fillId);
    await target.focus();
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');
    // The overlay is up while the session lasts.
    await expect.poll(() => overlayTitles(app)).toContain('AEL is controlling this computer');

    await asked(page, fillId, /^gone$/);
    const typed = target.events().filter((e) => e.type === 'input' && e.id === 'f-email');
    expect(typed.at(-1)?.value).toBe('ada@example.com');
    expect(typed.every((e) => e.trusted)).toBe(true);
    expect(target.events().some((e) => e.type === 'click' && e.id === 'b-save' && e.trusted)).toBe(true);
    expect(target.events().some((e) => e.id === 'b-delete')).toBe(false);

    approval = await openApproval(page, fillId);
    const preview = approval.getByTestId('computer-preview');
    await expect(preview).toHaveAttribute('data-action', 'click');
    await expect(approval.getByTestId('computer-irreversible')).toContainText('Delete');
    await expect(preview).toContainText("button 'Delete invoice'");
    await expect(approval.getByTestId('computer-shot').locator('img')).toBeVisible();
    await screenshots(app, page, 'computer-action');
    await approval.getByRole('button', { name: 'Approve' }).click();
    const fill = await until(page, fillId, ['succeeded', 'failed']);
    expect(fill.status, JSON.stringify(fill.error)).toBe('succeeded');
    await expect.poll(() => target.events().filter((e) => e.type === 'click' && e.id === 'b-delete' && e.trusted).length).toBe(1);

    // The computer log has each action, but not the text typed.
    const actions = fs.readFileSync(path.join(dataDir, 'logs', 'computer.log'), 'utf8');
    expect(actions).toContain('type (15 characters)');
    expect(actions).not.toContain('ada@example.com');

    // Stop: while a run waits inside its session, Stop in Settings ends the session and cancels the run.
    const haltId = await start(page, FILL.replace('workflow fill', 'workflow halt'), 'halt', { email: 'Email address', save: 'Save invoice', remove: 'Delete invoice' });
    await asked(page, haltId, /@session1$/);
    approval = await openApproval(page, haltId);
    await target.focus();
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');
    await asked(page, haltId, /^gone$/);
    await page.goto('app://ael/index.html#/settings#computer');
    const card = page.getByTestId('settings-computer');
    await expect(card.getByTestId('computer-sessions')).toHaveAttribute('data-count', '1');
    await card.scrollIntoViewIfNeeded();
    await screenshots(app, page, 'computer-settings');
    await card.getByRole('button', { name: 'Stop' }).click();
    await expect(card.getByTestId('computer-sessions')).toHaveAttribute('data-count', '0');
    expect((await until(page, haltId, ['cancelled', 'failed'])).status).toBe('cancelled');
    await expect.poll(() => overlayTitles(app)).not.toContain('AEL is controlling this computer');
    expect(target.events().filter((e) => e.type === 'click' && e.id === 'b-delete').length).toBe(1);
    passed = true;
  } finally {
    if (!passed) keepLogs(dataDir, target);
    target.close();
  }
});

test('computer use: an app opened by its name from its desktop entry, and the clipboard asked each time', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-apps-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-opened-'));
  const electron = require('electron') as unknown as string;
  const main = path.join(__dirname, 'fixtures', 'computer-target', 'main.js');
  fs.mkdirSync(path.join(home, 'applications'));
  fs.writeFileSync(
    path.join(home, 'applications', 'ael-invoice-target.desktop'),
    `[Desktop Entry]\nType=Application\nName=AEL Invoice Target\nExec=env TARGET_DIR="${dir}" "${electron}" "${main}" %U\n`,
  );
  let dataDir: string | undefined;
  let passed = false;
  try {
    const python = baseEngineCommand()[0] as string;
    const launched = await launchDemo({
      policyEdit: (policy) => policy.replace('[permissions]\n', '[permissions]\n"computer.control" = ["*"]\n'),
      env: { AEL_HANDS_COMMAND: JSON.stringify([python, '-I', '-m', 'ael.hands']), XDG_DATA_HOME: home },
    });
    const { app, page } = launched;
    dataDir = launched.dataDir;
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await expect.poll(async () => ((await page.evaluate(() => window.ael.computer.info())) as any).value?.backend, { timeout: 30_000 }).toBe('x11');

    const runId = await start(page, OPEN, 'opened');
    await asked(page, runId, /^o@session1$/);
    let approval = await openApproval(page, runId);
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');

    // The helper started the app from its entry, without a shell, and brought its window to the front.
    await asked(page, runId, /^w$/);
    expect(fs.existsSync(path.join(dir, 'ready'))).toBe(true);
    approval = await openApproval(page, runId);
    const preview = approval.getByTestId('computer-preview');
    await expect(preview).toHaveAttribute('data-action', 'clipboard_write');
    await expect(preview).toContainText('INV-2042');
    await screenshots(app, page, 'computer-clipboard');
    await approval.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('approval-outcome')).toHaveText('Approved. The run continues.');

    await asked(page, runId, /^r$/);
    approval = await openApproval(page, runId);
    await expect(approval.getByTestId('computer-preview')).toHaveAttribute('data-action', 'clipboard_read');
    await approval.getByRole('button', { name: 'Approve' }).click();
    const done = await until(page, runId, ['succeeded', 'failed']);
    expect(done.status, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.outputs.how).toBe('launched');
    expect((done.outputs.elements as { name: string | null }[]).some((e) => e.name === 'Save invoice'), JSON.stringify(done.outputs.elements)).toBe(true);
    expect(done.outputs.clip).toBe('INV-2042');
    const actions = fs.readFileSync(path.join(dataDir, 'logs', 'computer.log'), 'utf8');
    expect(actions).toContain('open AEL Invoice Target: launched');
    expect(actions).toContain('clipboard read (8 characters)');
    expect(actions).not.toContain('INV-2042');
    passed = true;
  } finally {
    const ready = path.join(dir, 'ready');
    if (fs.existsSync(ready)) {
      try {
        process.kill(Number(fs.readFileSync(ready, 'utf8')));
      } catch {
        // gone already
      }
    }
    if (!passed) keepLogs(dataDir, null);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** After a failure: the app's logs (computer.log has each job and action, never typed text) and what the
 * target app saw, into test-results/, which CI uploads. */
function keepLogs(dataDir: string | undefined, target: Target | null): void {
  const out = path.join(__dirname, '..', '..', 'test-results', 'computer-logs');
  fs.mkdirSync(out, { recursive: true });
  if (dataDir && fs.existsSync(path.join(dataDir, 'logs'))) fs.cpSync(path.join(dataDir, 'logs'), path.join(out, 'logs'), { recursive: true });
  if (target) fs.writeFileSync(path.join(out, 'target-events.json'), JSON.stringify(target.events(), null, 1));
}
