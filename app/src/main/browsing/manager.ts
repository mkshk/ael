// The run's browser windows in the app (decision 0024): follows the engine's GET /v1/browsing/jobs and does each
// job in the run's window (./window.ts, or Chrome and Edge through ./chrome.ts), one job at a time per run.
//
// - A window is labelled with its task and shows who has it: the agent (the bar covers the page, with Take over
//   and Stop), or the person (Hand back). While the person has it, the agent's steps are refused (`taken_over`).
// - human.handoff gives the window to the person: they sign in, pay or solve a check, then press Hand back, which
//   answers the question with the presence token (a click in the bar). The agent learns only that they are done.
// - Take over pauses the run (at its next turn); Hand back resumes it. Stop cancels it.
// - The person closing the window is final for the run: its later steps fail with `closed`, until it hands the
//   window to the person again.
// - Settings → Browser lists the sites the profile has sign-ins (cookies) for, and clears any of them.
import fs from 'node:fs';
import path from 'node:path';
import type { Session, WebContents } from 'electron';
import { z } from 'zod';
import { EngineRequestError, type EngineClient } from '../engine/client';
import { EngineJobStream, type JobStreamOptions } from '../engine/jobs';
import type { RotatingLog } from '../log';
import type { PresenceGrant } from '../presence';
import { BrowsingJobSchema, ERROR_CODES, type Act, type BrowsingJob, type JobError, type Rules } from './protocol';
import { installRules } from './rules';
import { TabError, type Tab } from './tab';
import { RunWindow, type BarState, type WindowDeps } from './window';
import type { BrowserChoice, BrowsingInfo, SignedInSite } from '../../shared/browsing';

const LOAD_MS = 45_000;
const ANSWER_TIMEOUT_MS = 30_000;

export class BrowsingError extends Error {
  constructor(
    readonly code: 'no_window' | 'no_handoff' | 'presence_required' | 'bad_request' | 'not_available',
    message: string,
  ) {
    super(message);
  }
}

export interface BrowsingDeps {
  client: Pick<EngineClient, 'request' | 'stream'>;
  log: Pick<RotatingLog, 'info' | 'warn'>;
  window: Omit<WindowDeps, 'changed' | 'closed'>;
  session: () => Session;
  /** The task a run belongs to, for the window's label. */
  labelOf: (runId: string) => string | null;
  /** Sends the bar its state (to that bar's contents only). */
  sendBar: (contents: WebContents, state: BarState) => void;
  broadcast: (info: BrowsingInfo) => void;
  settingsFile: string;
  /** Chrome or Edge as installed here (./chrome.ts), when the person chose one. */
  chrome?: ChromeLike | null;
  /** Makes a run's window in place of AEL's own (tests). */
  makeRun?: (runId: string, label: string, rules: Rules, events: RunEvents) => RunLike;
  streamOptions?: JobStreamOptions;
}

export interface RunEvents {
  changed: (win: RunLike) => void;
  closed: (win: RunLike) => void;
}

/** What the manager needs of the Chrome and Edge backend (./chrome.ts). */
export interface ChromeLike {
  available: () => Array<{ id: 'chrome' | 'edge'; name: string }>;
  open: (choice: 'chrome' | 'edge', runId: string, label: string, rules: Rules, events: RunEvents, gate: (rules: Rules, url: string, method: string) => Promise<string | null>) => Promise<RunLike>;
  hasProfile: (id: 'chrome' | 'edge') => boolean;
  inUse: (id: 'chrome' | 'edge') => boolean;
  clearProfile: (id: 'chrome' | 'edge') => Promise<void>;
  stop: () => void;
}

/** A run's window, AEL's own or Chrome's: what the jobs use. */
export interface RunLike {
  readonly runId: string;
  label: string;
  mode: 'agent' | 'person';
  reason: string | null;
  handoff: { node: string; argsHash?: string } | null;
  rules: Rules;
  blocked: string | null;
  readonly closed: boolean;
  setStatus: (status: string) => void;
  setLabel: (label: string) => void;
  setMode: (mode: 'agent' | 'person', reason?: string | null) => void;
  show: (focus: boolean) => void;
  tabInfos: () => Array<{ tab: string; url: string; title: string; active: boolean }>;
  tab: (id: string | null | undefined) => Tab;
  hasTab: (id: string) => boolean;
  openTab: () => Promise<Tab>;
  switchTo: (id: string) => void;
  closeTab: (id: string) => void;
  close: () => void;
  expectDownload: (dir: string, timeoutMs: number, start: () => Promise<unknown>) => Promise<{ file: string; name: string; mime: string | null; url: string; size: number }>;
  startDownload: (tab: Tab, url: string) => Promise<void>;
  /** The bar's state. `browser` is 'ael' for AEL's own window; Chrome's and Edge's windows give their own. */
  state: (browser: string) => BarState;
  barOwns: (contentsId: number) => boolean;
  bar?: { webContents: WebContents };
}

const SettingsSchema = z.object({ browser: z.enum(['ael', 'chrome', 'edge']) }).partial();

type Answer = Record<string, unknown>;

function fail(code: string, message: string): { error: JobError } {
  return { error: { code: ERROR_CODES.has(code) ? code : 'failed', message: message.slice(0, 500) } };
}

/** The electron AEL window as a RunLike. */
class AelRun extends RunWindow implements RunLike {
  openTab(): Promise<Tab> {
    return Promise.resolve(this.newTab().tab);
  }

  startDownload(tab: Tab, url: string): Promise<void> {
    this.contentsOf(tab.id).downloadURL(url);
    return Promise.resolve();
  }
}

export class BrowsingManager {
  private stream: EngineJobStream<BrowsingJob> | null = null;
  private readonly windows = new Map<string, RunLike>();
  /** Runs whose window the person closed: their steps fail until they hand the window over again. */
  private readonly closedRuns = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();
  private rulesInstalled = false;
  private choice: BrowserChoice = 'ael';

  constructor(private readonly deps: BrowsingDeps) {
    this.choice = this.readChoice();
  }

  start(): void {
    this.installRules();
    this.stream ??= new EngineJobStream(
      {
        path: '/v1/browsing/jobs',
        schema: BrowsingJobSchema,
        area: 'browsing',
        connected: 'following the engine\'s browser windows',
        refused: 'the engine refused the app\'s browser windows',
        malformed: 'ignored a browser job the app does not understand',
      },
      this.deps.client,
      (job) => void this.handle(job),
      this.deps.log,
      this.deps.streamOptions,
    );
  }

  stop(): void {
    this.stream?.stop();
    this.stream = null;
    for (const win of this.windows.values()) win.close();
    this.windows.clear();
    this.deps.chrome?.stop();
  }

  private installRules(): void {
    if (this.rulesInstalled) return;
    this.rulesInstalled = true;
    const session = this.deps.session();
    installRules(session, {
      windowOf: (id) => (id === undefined ? null : this.aelWindowOf(id)),
      gate: (rules, url, method) => this.gate(rules, url, method),
      resolveHost: async (host) => (await session.resolveHost(host)).endpoints.map((e) => e.address),
      log: this.deps.log,
    });
    // security.ts cancels every other download (allowsDownload below)
    session.on('will-download', (_event, item, contents) => {
      const win = contents ? this.aelWindowOf(contents.id) : null;
      if (win && win.wantsDownload(contents)) win.takeDownload(item);
    });
  }

  /** For security.ts's download hook: a download browser.download waits for in a tab of AEL's browser. */
  allowsDownload(contents: WebContents | null | undefined): boolean {
    if (!contents) return false;
    const win = this.aelWindowOf(contents.id);
    return !!win && win.wantsDownload(contents);
  }

  private aelWindowOf(contentsId: number): AelRun | null {
    for (const win of this.windows.values()) if (win instanceof AelRun && !win.closed && win.ownsContents(contentsId)) return win;
    return null;
  }

  /** For hardenWebContents: a tab of a run's window may navigate over http(s); ./rules.ts decides each request. */
  allowsNavigation(contents: WebContents, url: string, mainFrame: boolean): boolean {
    if (this.aelWindowOf(contents.id) === null) return false;
    return mainFrame ? /^(https?:|about:blank$)/i.test(url) : /^(https?:|about:|data:|blob:)/i.test(url);
  }

  /** Whether these contents are a tab of a run's window (no client certificate is ever offered to one). */
  owns(contents: WebContents | null): boolean {
    return !!contents && this.aelWindowOf(contents.id) !== null;
  }

  /** Whether these contents are the bar of a run's window: its IPC calls are the app's own. */
  barOf(contentsId: number): RunLike | null {
    for (const win of this.windows.values()) if (!win.closed && win.barOwns(contentsId)) return win;
    return null;
  }

  private async gate(rules: Rules, url: string, method: string): Promise<string | null> {
    try {
      const answer = z
        .object({ allow: z.boolean(), reason: z.string().optional() })
        .parse(await this.deps.client.request('POST', '/v1/browsing/gate', { body: { gate: rules.gate, url, method }, timeoutMs: ANSWER_TIMEOUT_MS }));
      return answer.allow ? null : (answer.reason ?? 'refused by the engine');
    } catch (error) {
      return `the engine did not answer (${error instanceof EngineRequestError ? error.code : 'error'})`;
    }
  }

  // ------------------------------------------------------------ jobs

  /** Does one job of the engine's, after the run's earlier jobs; resolves once it is answered. */
  handle(job: BrowsingJob): Promise<void> {
    if (job.op === 'end') {
      this.end(job.run_id);
      return Promise.resolve();
    }
    const work = job.op === 'handoff' ? () => this.handoff(job) : () => this.run(job);
    const before = this.queues.get(job.run_id) ?? Promise.resolve();
    const next = before
      .then(work)
      .catch((error: unknown) => this.deps.log.warn('browsing', `a browser job failed: ${String(error)}`))
      .finally(() => {
        if (this.queues.get(job.run_id) === next) this.queues.delete(job.run_id);
      });
    this.queues.set(job.run_id, next);
    return next;
  }

  private async run(job: Exclude<BrowsingJob, { op: 'end' | 'handoff' }>): Promise<void> {
    let answer: Answer;
    try {
      answer = await this.do(job);
    } catch (error) {
      answer = this.errorOf(error, job);
    }
    const win = this.windows.get(job.run_id);
    if (win && !win.closed && win.mode === 'agent') win.setStatus('Working');
    try {
      await this.deps.client.request('POST', `/v1/browsing/jobs/${encodeURIComponent(job.id)}`, { body: answer, timeoutMs: ANSWER_TIMEOUT_MS });
    } catch (error) {
      this.deps.log.warn('browsing', `could not send a step's result to the engine (${error instanceof EngineRequestError ? error.code : 'error'})`);
    }
    // the step and its outcome, never the text typed or the page
    const outcome = 'error' in answer ? (answer.error as JobError).code : 'ok';
    this.deps.log.info('browsing', `run ${job.run_id.slice(0, 8)}: ${job.op}${job.op === 'act' ? ` ${job.action}` : ''} -> ${outcome}`);
  }

  private errorOf(error: unknown, job: BrowsingJob): Answer {
    if (error instanceof TabError) {
      if (error.code === 'blocked') {
        const win = this.windows.get(job.run_id);
        return fail('blocked', win?.blocked ?? 'the page was refused');
      }
      return fail(error.code, error.message);
    }
    if (error instanceof JobFailure) return fail(error.code, error.message);
    return fail('failed', error instanceof Error ? error.message : String(error));
  }

  private async window(job: { run_id: string; rules: Rules }, create: boolean): Promise<RunLike> {
    if (this.closedRuns.has(job.run_id)) throw new JobFailure('closed', 'the person closed this task\'s browser window; ask them (human.ask) before you open it again');
    let win = this.windows.get(job.run_id);
    if (win && win.closed) {
      this.windows.delete(job.run_id);
      win = undefined;
    }
    if (!win) {
      if (!create) throw new JobFailure('no_window', 'this run has no browser window: call browser.open first');
      win = await this.openWindow(job.run_id, job.rules);
    }
    win.rules = job.rules;
    if (win.handoff) {
      // The run asks again, so its handoff was answered elsewhere (declined on the Tasks screen): the agent has it.
      win.handoff = null;
      win.setMode('agent');
    }
    return win;
  }

  private async openWindow(runId: string, rules: Rules): Promise<RunLike> {
    const label = this.deps.labelOf(runId) ?? `run ${runId.slice(0, 8)}`;
    const events: RunEvents = { changed: (w) => this.barChanged(w), closed: (w) => this.closedByPerson(w) };
    let win: RunLike;
    if (this.deps.makeRun) {
      win = this.deps.makeRun(runId, label, rules, events);
    } else if (this.choice !== 'ael' && this.deps.chrome) {
      win = await this.deps.chrome.open(this.choice, runId, label, rules, events, (r, url, method) => this.gate(r, url, method));
    } else {
      win = new AelRun({ ...this.deps.window, changed: (w) => events.changed(w as AelRun), closed: (w) => events.closed(w as AelRun) }, runId, label, rules);
    }
    this.windows.set(runId, win);
    win.show(false);
    this.changed();
    return win;
  }

  private agentHas(win: RunLike): void {
    if (win.mode === 'person') throw new JobFailure('taken_over', 'the person has the window now: wait until they hand it back');
  }

  private page(win: RunLike, tab: Tab): Answer {
    return { tab: tab.id, url: tab.url(), title: tab.title(), dialogs: tab.takeDialogs() };
  }

  private async do(job: Exclude<BrowsingJob, { op: 'end' | 'handoff' }>): Promise<Answer> {
    if (job.op === 'navigate') {
      const win = await this.window(job, true);
      this.agentHas(win);
      const tab = job.new_tab || win.tabInfos().length === 0 ? await win.openTab() : win.tab(job.tab);
      win.blocked = null;
      win.setStatus(`Opening ${hostOf(job.url)}`);
      const { status } = await tab.navigate(job.url, LOAD_MS);
      return { ...this.page(win, tab), status };
    }
    if (job.op === 'close') {
      const win = this.windows.get(job.run_id);
      if (win && !win.closed) win.close();
      this.windows.delete(job.run_id);
      this.changed();
      return { closed: true };
    }
    const win = await this.window(job, false);
    if (job.op === 'tabs') return { tabs: win.tabInfos() };
    this.agentHas(win);
    switch (job.op) {
      case 'history': {
        const tab = win.tab(job.tab);
        win.blocked = null;
        await tab.history(job.direction, LOAD_MS);
        return { ...this.page(win, tab), status: 0 };
      }
      case 'switch_tab': {
        if (!win.hasTab(job.tab)) throw new JobFailure('no_tab', `no tab ${job.tab} (see browser.tabs)`);
        win.switchTo(job.tab);
        return { ...this.page(win, win.tab(job.tab)), status: 0 };
      }
      case 'close_tab': {
        if (!win.hasTab(job.tab)) throw new JobFailure('no_tab', `no tab ${job.tab} (see browser.tabs)`);
        win.closeTab(job.tab);
        return { tabs: win.tabInfos() };
      }
      case 'snapshot': {
        const tab = win.tab(job.tab);
        win.setStatus('Reading the page');
        const out = await tab.snapshot(job.max_chars, job.filter);
        return { ...this.page(win, tab), text: out.text, elements: out.elements, truncated: out.truncated, note: out.note };
      }
      case 'read': {
        const tab = win.tab(job.tab);
        win.setStatus('Reading the page');
        const out = await tab.read(job.ref, job.max_chars);
        return { tab: tab.id, url: tab.url(), title: tab.title(), text: out.text, truncated: out.truncated };
      }
      case 'inspect': {
        const tab = win.tab(job.tab);
        const element = await tab.inspect(job.ref);
        return { tab: tab.id, url: tab.url(), title: tab.title(), element };
      }
      case 'act':
        return this.act(win, job);
      case 'wait': {
        const tab = win.tab(job.tab);
        win.setStatus('Waiting for the page');
        const found = await tab.wait({ text: job.text, ref: job.ref, url: job.url, gone: job.gone }, job.timeout_ms);
        return { tab: tab.id, url: tab.url(), title: tab.title(), found };
      }
      case 'screenshot': {
        const tab = win.tab(job.tab);
        const shot = await tab.screenshot(job.full_page, job.inline);
        const out: Answer = { tab: tab.id, url: tab.url(), title: tab.title(), width: shot.width, height: shot.height };
        if (job.inline) out.image = shot.data;
        else if (job.dir) {
          const dir = checkedDir(job.dir);
          await fs.promises.writeFile(path.join(dir, 'page.png'), Buffer.from(shot.data, 'base64'), { mode: 0o600 });
        } else throw new JobFailure('failed', 'no folder for the image');
        return out;
      }
      case 'download': {
        const tab = win.tab(job.tab);
        const dir = checkedDir(job.dir);
        win.setStatus('Downloading');
        const file = await win.expectDownload(dir, job.timeout_ms, async () => {
          if (job.ref) {
            await tab.expect(job.ref, job.expect);
            await tab.click(job.ref, 'left', 1);
          } else if (job.url) {
            await win.startDownload(tab, job.url);
          }
        });
        return { file: file.file, name: file.name, mime: file.mime, url: file.url };
      }
    }
  }

  private async act(win: RunLike, job: Act): Promise<Answer> {
    const tab = win.tab(job.tab);
    const ref = job.ref;
    if (job.action !== 'fill' && ref) await tab.expect(ref, job.expect);
    win.setStatus(job.action === 'type' || job.action === 'fill' ? 'Filling in the page' : job.action === 'click' ? 'Clicking' : 'Working');
    const need = (r: string | null): string => {
      if (!r) throw new JobFailure('failed', `${job.action} needs an element ref`);
      return r;
    };
    const { navigated } = await tab.step(async () => {
      switch (job.action) {
        case 'click':
          return tab.click(need(ref), job.button ?? 'left', job.count ?? 1);
        case 'type':
          return tab.type(need(ref), job.text ?? '', job.clear !== false, job.submit === true);
        case 'select':
          return tab.select(need(ref), job.values ?? []);
        case 'check':
          return tab.check(need(ref), job.checked !== false);
        case 'press':
          return tab.press(ref, job.keys ?? []);
        case 'hover':
          return tab.hover(need(ref));
        case 'scroll':
          return tab.scroll(ref, job.direction ?? 'down', job.amount ?? 1);
        case 'upload':
          return tab.upload(need(ref), job.files ?? []);
        case 'fill':
          for (const f of job.fields ?? []) {
            const facts = await tab.expect(f.ref, f.expect ?? null);
            if (facts.editable) await tab.type(f.ref, f.value, true, false);
            else if (facts.tag === 'select') await tab.select(f.ref, [f.value]);
            else if (facts.checked !== null) await tab.check(f.ref, /^(true|yes|on|1|checked)$/i.test(f.value.trim()));
            else throw new JobFailure('failed', `${f.ref} is not a field`);
          }
          return;
      }
    });
    return { ...this.page(win, tab), navigated, note: null };
  }

  // ------------------------------------------------------------ the person

  private async handoff(job: Extract<BrowsingJob, { op: 'handoff' }>): Promise<void> {
    this.closedRuns.delete(job.run_id); // handing the window over opens it again
    const win = await this.window(job, true);
    win.handoff = { node: job.node, argsHash: job.args_hash };
    if (job.url) {
      const tab = win.tabInfos().length === 0 ? await win.openTab() : win.tab(null);
      win.setMode('person', job.reason || 'The task needs you here.');
      await tab.navigate(job.url, LOAD_MS).catch(() => undefined);
    } else {
      if (win.tabInfos().length === 0) await win.openTab();
      win.setMode('person', job.reason || 'The task needs you here.');
    }
    this.changed();
  }

  /** The bar's Take over: the person has the window; the run pauses at its next turn. */
  async takeOver(contentsId: number): Promise<void> {
    const win = this.barOf(contentsId);
    if (!win) throw new BrowsingError('no_window', 'This is not a task\'s browser window.');
    if (win.mode === 'person') return;
    win.setMode('person', 'You took over: the task is paused.');
    try {
      await this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(win.runId)}/pause`, {});
    } catch (error) {
      if (!(error instanceof EngineRequestError && error.code === 'not_active')) throw error;
    }
    this.changed();
  }

  /** The bar's Hand back: answers the run's human.handoff (with the click's presence), or resumes a paused run. */
  async handBack(contentsId: number, note: string | null, grant: PresenceGrant | null): Promise<void> {
    const win = this.barOf(contentsId);
    if (!win) throw new BrowsingError('no_window', 'This is not a task\'s browser window.');
    if (win.mode === 'agent') return;
    if (win.handoff) {
      if (!grant) throw new BrowsingError('presence_required', 'Hand it back with a click on Hand back.');
      const { node, argsHash } = win.handoff;
      const hash = argsHash ?? (await this.pendingHash(win.runId, node));
      await this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(win.runId)}/questions/${node.split('/').map(encodeURIComponent).join('/')}`, {
        body: { answer: { done: true, ...(note ? { note } : {}) }, args_hash: hash },
        presence: grant,
      });
      win.handoff = null;
      win.setMode('agent');
    } else {
      win.setMode('agent');
      try {
        await this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(win.runId)}/resume`, {});
      } catch (error) {
        if (!(error instanceof EngineRequestError && (error.code === 'active' || error.code === 'not_resumable'))) throw error;
      }
    }
    this.changed();
  }

  private async pendingHash(runId: string, node: string): Promise<string> {
    const answer = z
      .object({ questions: z.array(z.looseObject({ run_id: z.string(), node: z.string(), args_hash: z.string() })) })
      .parse(await this.deps.client.request('GET', '/v1/questions', {}));
    const q = answer.questions.find((x) => x.run_id === runId && x.node === node);
    if (!q) throw new BrowsingError('no_handoff', 'The task is no longer waiting for this window.');
    return q.args_hash;
  }

  /** The bar's Stop: the run is cancelled; its window closes when it ends. */
  async stopTask(contentsId: number): Promise<void> {
    const win = this.barOf(contentsId);
    if (!win) throw new BrowsingError('no_window', 'This is not a task\'s browser window.');
    win.setStatus('Stopping');
    await this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(win.runId)}/cancel`, {});
  }

  /** In the person's hands, the bar's address box, Back and Reload. */
  async personGo(contentsId: number, action: { go?: string; back?: boolean; reload?: boolean; tab?: string }): Promise<void> {
    const win = this.barOf(contentsId);
    if (!win || win.mode !== 'person') throw new BrowsingError('bad_request', 'Take over first.');
    if (action.tab) {
      win.switchTo(action.tab);
      return;
    }
    const tab = win.tab(null);
    if (action.back) await tab.history('back', LOAD_MS).catch(() => undefined);
    else if (action.reload) await tab.history('reload', LOAD_MS).catch(() => undefined);
    else if (action.go) {
      const url = /^[a-z][a-z0-9+.-]*:/i.test(action.go) ? action.go : `https://${action.go}`;
      if (!/^https?:/i.test(url)) throw new BrowsingError('bad_request', 'Only http and https addresses open here.');
      await tab.navigate(url, LOAD_MS).catch(() => undefined);
    }
  }

  barState(contentsId: number): BarState {
    const win = this.barOf(contentsId);
    if (!win) throw new BrowsingError('no_window', 'This is not a task\'s browser window.');
    return win.state('ael');
  }

  private barChanged(win: RunLike): void {
    const contents = win.bar?.webContents;
    if (contents && !contents.isDestroyed()) this.deps.sendBar(contents, win.state('ael'));
  }

  private closedByPerson(win: RunLike): void {
    if (this.windows.get(win.runId) === win) {
      this.windows.delete(win.runId);
      this.closedRuns.add(win.runId);
      this.deps.log.info('browsing', `the person closed the window of run ${win.runId.slice(0, 8)}`);
    }
    this.changed();
  }

  /** The run is over: its window closes. */
  end(runId: string): void {
    const win = this.windows.get(runId);
    this.windows.delete(runId);
    this.closedRuns.delete(runId);
    if (win && !win.closed) win.close();
    this.changed();
  }

  /** From the Tasks screen: bring a run's window forward (and to the person if the run waits for them there). */
  async show(runId: string): Promise<void> {
    const win = this.windows.get(runId);
    if (!win || win.closed) throw new BrowsingError('no_window', 'This task has no browser window open.');
    win.show(true);
  }

  // ------------------------------------------------------------ settings

  private readChoice(): BrowserChoice {
    try {
      const parsed = SettingsSchema.safeParse(JSON.parse(fs.readFileSync(this.deps.settingsFile, 'utf8')));
      return parsed.success ? (parsed.data.browser ?? 'ael') : 'ael';
    } catch {
      return 'ael';
    }
  }

  async setChoice(choice: BrowserChoice): Promise<BrowsingInfo> {
    if (choice !== 'ael' && !(this.deps.chrome?.available() ?? []).some((b) => b.id === choice)) throw new BrowsingError('not_available', `${choice === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'} is not installed here.`);
    this.choice = choice;
    await fs.promises.mkdir(path.dirname(this.deps.settingsFile), { recursive: true });
    await fs.promises.writeFile(this.deps.settingsFile, JSON.stringify({ browser: choice }), { mode: 0o600 });
    this.deps.log.info('browsing', `tasks now use ${choice === 'ael' ? "AEL's browser" : choice} for new windows`);
    return this.info();
  }

  async info(): Promise<BrowsingInfo> {
    return {
      browser: this.choice,
      available: this.deps.chrome?.available() ?? [],
      sites: await this.sites(),
      profiles: (['chrome', 'edge'] as const)
        .filter((id) => this.deps.chrome?.hasProfile(id))
        .map((id) => ({ id, name: id === 'chrome' ? 'Google Chrome' : 'Microsoft Edge', inUse: this.deps.chrome?.inUse(id) ?? false })),
      windows: [...this.windows.values()].filter((w) => !w.closed).map((w) => ({ runId: w.runId, label: w.label, mode: w.mode })),
    };
  }

  private changed(): void {
    void this.info()
      .then((info) => this.deps.broadcast(info))
      .catch(() => undefined);
  }

  /** The sites AEL's browser profile has cookies for (sign-ins), by host. */
  async sites(): Promise<SignedInSite[]> {
    const cookies = await this.deps.session().cookies.get({});
    const by = new Map<string, number>();
    for (const c of cookies) {
      const host = (c.domain ?? '').replace(/^\./, '').toLowerCase();
      if (host) by.set(host, (by.get(host) ?? 0) + 1);
    }
    return [...by.entries()].map(([host, count]) => ({ host, cookies: count })).sort((a, b) => a.host.localeCompare(b.host)).slice(0, 500);
  }

  /** Forgets a site: its cookies (for it and its subdomains) and what its pages stored. */
  async clearSite(host: string): Promise<BrowsingInfo> {
    const h = host.toLowerCase().replace(/^\./, '');
    if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(h)) throw new BrowsingError('bad_request', 'Not a site.');
    const session = this.deps.session();
    const cookies = await session.cookies.get({});
    for (const c of cookies) {
      const domain = (c.domain ?? '').replace(/^\./, '').toLowerCase();
      if (domain === h || domain.endsWith(`.${h}`)) {
        const url = `${c.secure ? 'https' : 'http'}://${domain}${c.path ?? '/'}`;
        await session.cookies.remove(url, c.name).catch(() => undefined);
      }
    }
    for (const scheme of ['https', 'http']) await session.clearStorageData({ origin: `${scheme}://${h}` }).catch(() => undefined);
    this.deps.log.info('browsing', `cleared what AEL's browser kept for ${h}`);
    return this.info();
  }

  async clearAll(): Promise<BrowsingInfo> {
    const session = this.deps.session();
    await Promise.all([session.clearStorageData(), session.clearCache(), session.clearAuthCache()]);
    this.deps.log.info('browsing', "cleared everything AEL's browser kept");
    return this.info();
  }

  /** Deletes AEL's profile of Chrome or Edge, with every sign-in made there. */
  async clearProfile(id: 'chrome' | 'edge'): Promise<BrowsingInfo> {
    if (!this.deps.chrome) throw new BrowsingError('not_available', 'Chrome and Edge are not used here.');
    try {
      await this.deps.chrome.clearProfile(id);
    } catch (error) {
      throw new BrowsingError('bad_request', error instanceof Error ? error.message : String(error));
    }
    this.deps.log.info('browsing', `deleted AEL's profile of ${id}`);
    return this.info();
  }
}

class JobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the page';
  }
}

/** A folder the engine made for one step (a download, a screenshot): absolute, there, and not a link. */
function checkedDir(dir: string): string {
  if (!path.isAbsolute(dir)) throw new JobFailure('failed', 'the folder must be an absolute path');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new JobFailure('failed', 'the folder is not there');
  return dir;
}
