// The Automations screen (docs/decisions/0014-integrations-and-triggers.md, items 7–13): workflows that
// run on a schedule, for each new file in a folder, when a webhook is called, or for each new message.
//
// - An automation is a [[triggers]] table in the profile's policy. Saving, changing or removing one is
//   one policy change through PUT /v1/policy with the presence token; the other tables of the policy,
//   other automations included, stay as the person wrote them.
// - It names the workflow file and the SHA-256 of its bytes, taken here when the person saves it. The
//   engine runs it only while the file still has those bytes; after an edit the person confirms it again.
// - A webhook's token is made here (32 random bytes) and shown once; the policy keeps only its SHA-256.
// - Running one now and pausing all of them go to the engine with the presence token too.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  TriggerSaveSchema,
  type AutomationsInfo,
  type TriggerSave,
  type TriggerSaved,
  type TriggerSummary,
  type WorkflowFile,
} from '../shared/automations';
import type { IpcResult } from '../shared/ipc';
import { EngineRequestError } from './engine/client';
import type { InvokeContext } from './ipc';
import type { PresenceGate, PresenceGrant } from './presence';
import { HEADER } from './setup/policy-models';

const MARK = '# Automations';

export class AutomationsError extends Error {
  constructor(
    readonly code: 'policy' | 'bad_request' | 'not_found' | 'exists' | 'workflow',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export interface AutomationsDeps {
  client: { request(method: 'GET' | 'POST' | 'PUT', path: string, options?: RequestOptions): Promise<unknown> };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: AutomationsInfo): void;
  chooseWorkflow(): Promise<string | null>;
  chooseFolder(): Promise<string | null>;
  /** Start AEL when the person logs in. */
  loginItem: { get(): boolean; set(on: boolean): void };
}

// ---------------------------------------------------------------- the policy text

/** A TOML value for a JSON value (strings with JSON's escapes, which TOML basic strings share). */
export function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AutomationsError('bad_request', 'An input value is not a number AEL can save.');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  if (value && typeof value === 'object') {
    const parts = Object.entries(value as Record<string, unknown>).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlValue(v)}`);
    return parts.length ? `{ ${parts.join(', ')} }` : '{}';
  }
  throw new AutomationsError('bad_request', 'An input value cannot be saved: give text, a number, true or false, or a list.');
}

/** The [[triggers]] table for an automation as the screen saves it. */
export function triggerTable(save: TriggerSave, sha256: string, tokenSha256?: string): string {
  const what = { schedule: 'runs on a schedule', folder: 'runs for each new file in a folder', webhook: 'runs when its webhook is called', mail: 'runs for each new message' }[save.kind];
  const lines = [`${MARK}: ${what}. sha256 is the workflow file's, when you saved it.`, '[[triggers]]', `name = ${JSON.stringify(save.name)}`, `workflow = ${JSON.stringify(save.workflow)}`, `sha256 = "${sha256}"`];
  if (save.entry) lines.push(`entry = ${JSON.stringify(save.entry)}`);
  if (!save.on) lines.push('on = false');
  switch (save.kind) {
    case 'schedule':
      lines.push(`schedule = ${JSON.stringify(save.schedule ?? '')}`);
      break;
    case 'folder':
      lines.push(`folder = ${JSON.stringify(save.folder ?? '')}`);
      if (save.pattern && save.pattern !== '*') lines.push(`pattern = ${JSON.stringify(save.pattern)}`);
      if (save.recursive) lines.push('recursive = true');
      lines.push(`input = ${JSON.stringify(save.input ?? '')}`);
      break;
    case 'webhook':
      lines.push('webhook = true', `token_sha256 = "${tokenSha256 ?? ''}"`);
      break;
    case 'mail':
      lines.push(`mail = { account = ${JSON.stringify(save.account ?? '')}${save.mailbox && save.mailbox !== 'INBOX' ? `, folder = ${JSON.stringify(save.mailbox)}` : ''} }`, `input = ${JSON.stringify(save.input ?? '')}`);
      break;
  }
  const inputs = Object.entries(save.inputs ?? {});
  if (inputs.length) lines.push(`inputs = ${tomlValue(Object.fromEntries(inputs))}`);
  return lines.join('\n') + '\n';
}

/**
 * The policy with the [[triggers]] table named `name` replaced by `block` (removed when null; appended
 * when there is none). The comment lines just above it go with it. Multi-line strings are skipped, so a
 * `[` inside one is not a header.
 */
export function withTrigger(policy: string, name: string, block: string | null): string {
  const lines = policy.split(/\r?\n/);
  const tables: { start: number; end: number; triggers: boolean }[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (fence) {
      if (line.includes(fence)) fence = null;
      continue;
    }
    const header = HEADER.exec(line);
    if (header) {
      if (tables.length) tables[tables.length - 1]!.end = i;
      tables.push({ start: i, end: lines.length, triggers: /^\s*\[\[\s*triggers\s*\]\]/.test(line) });
    }
    const quotes = (line.match(/"""|'''/g) ?? []).length;
    if (quotes % 2 === 1) fence = line.includes('"""') ? '"""' : "'''";
  }
  const nameLine = new RegExp(`^\\s*name\\s*=\\s*(?:"${name.replace(/[-]/g, '\\-')}"|'${name.replace(/[-]/g, '\\-')}')\\s*(?:#.*)?$`);
  const found = tables.find((t) => t.triggers && lines.slice(t.start + 1, t.end).some((l) => nameLine.test(l)));
  const blockLines = block === null ? [] : block.trimEnd().split('\n');
  if (!found) {
    if (block === null) return policy;
    const out = [...lines];
    while (out.length && out[out.length - 1] === '') out.pop();
    return [...out, ...(out.length ? [''] : []), ...blockLines].join('\n') + '\n';
  }
  let start = found.start;
  while (start > 0 && /^\s*#/.test(lines[start - 1] ?? '')) start -= 1;
  // Blank lines, and comments just above the next table (which belong to it), stay.
  let end = found.end;
  while (end > found.start + 1 && /^\s*(#.*)?$/.test(lines[end - 1] ?? '')) end -= 1;
  const out = [...lines.slice(0, start), ...blockLines, ...lines.slice(end)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

export function sha256Of(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------- what the engine says

const TriggerAnswer = z.looseObject({
  name: z.string(),
  kind: z.enum(['schedule', 'folder', 'webhook', 'mail']),
  on: z.boolean(),
  workflow: z.string(),
  sha256: z.string().nullish(),
  entry: z.string().nullish(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  input: z.string().nullish(),
  schedule: z.string().nullish(),
  folder: z.string().nullish(),
  pattern: z.string().nullish(),
  recursive: z.boolean().default(false),
  mail: z.looseObject({ account: z.string(), folder: z.string().nullish() }).nullish(),
  fired: z.number().default(0),
  last_fired: z.string().nullish(),
  last_run: z.looseObject({ id: z.string(), status: z.string() }).nullish(),
  skipped: z.array(z.string()).default([]),
  missed: z.array(z.string()).default([]),
  problem: z.string().nullish(),
  changed: z.boolean().default(false),
  next: z.string().nullish(),
});
type TriggerAnswer = z.infer<typeof TriggerAnswer>;

const TriggersAnswer = z.looseObject({
  paused: z.boolean(),
  webhook_port: z.number(),
  webhooks_listening: z.boolean().default(false),
  triggers: z.array(TriggerAnswer),
});

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  accounts: z.looseObject({ accounts: z.record(z.string(), z.looseObject({ services: z.array(z.string()) })) }).nullish(),
  integrations: z.looseObject({ triggers: z.array(TriggerAnswer.partial({ fired: true })) }).nullish(),
});

const CompileAnswer = z.looseObject({
  ir: z.looseObject({ workflows: z.record(z.string(), z.looseObject({ inputs: z.record(z.string(), z.looseObject({ type: z.string(), required: z.boolean() })).default({}) })) }),
  plan: z.record(z.string(), z.unknown()).default({}),
});

function summary(t: TriggerAnswer, port: number): TriggerSummary {
  return {
    name: t.name,
    kind: t.kind,
    on: t.on,
    workflow: t.workflow,
    entry: t.entry ?? null,
    inputs: t.inputs,
    input: t.input ?? null,
    schedule: t.schedule ?? null,
    folder: t.folder ?? null,
    pattern: t.pattern ?? null,
    recursive: t.recursive,
    mail: t.mail ? { account: t.mail.account, folder: t.mail.folder ?? null } : null,
    url: t.kind === 'webhook' ? `http://127.0.0.1:${port}/hooks/${t.name}` : null,
    fired: t.fired,
    lastFired: t.last_fired ?? null,
    lastRun: t.last_run ?? null,
    skipped: t.skipped,
    missed: t.missed,
    problem: t.problem ?? null,
    changed: t.changed,
    next: t.next ?? null,
  };
}

// ---------------------------------------------------------------- the manager

export class AutomationsManager {
  constructor(private readonly deps: AutomationsDeps) {}

  private loginItem(): boolean {
    try {
      return this.deps.loginItem.get();
    } catch {
      return false;
    }
  }

  async info(): Promise<AutomationsInfo> {
    const base: AutomationsInfo = { paused: false, webhookPort: 47100, webhooksListening: false, triggers: [], mailAccounts: [], openAtLogin: this.loginItem() };
    try {
      const answer = TriggersAnswer.parse(await this.deps.client.request('GET', '/v1/triggers'));
      let mailAccounts: string[] = [];
      try {
        const policy = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
        mailAccounts = Object.entries(policy.accounts?.accounts ?? {})
          .filter(([, a]) => a.services.includes('mail'))
          .map(([n]) => n)
          .sort();
      } catch {
        // the accounts are only offered for mail automations
      }
      return {
        ...base,
        paused: answer.paused,
        webhookPort: answer.webhook_port,
        webhooksListening: answer.webhooks_listening,
        triggers: answer.triggers.map((t) => summary(t, answer.webhook_port)),
        mailAccounts,
      };
    } catch (error) {
      return { ...base, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  private async policy(): Promise<{ text: string; triggers: Map<string, Partial<TriggerAnswer>> }> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.integrations) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new AutomationsError('policy', `Fix the policy first (Settings → Policy): ${problem}`);
    }
    return { text: answer.text ?? '', triggers: new Map(answer.integrations.triggers.map((t) => [t.name ?? '', t])) };
  }

  /** Reads a workflow file: its SHA-256, and each workflow in it with its inputs (the engine compiles it). */
  async inspect(file: string): Promise<WorkflowFile> {
    if (!path.isAbsolute(file) || !file.endsWith('.ael')) throw new AutomationsError('bad_request', 'Choose an .ael file with the button.');
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      throw new AutomationsError('workflow', `${path.basename(file)} cannot be read.`);
    }
    let compiled: z.infer<typeof CompileAnswer>;
    try {
      compiled = CompileAnswer.parse(await this.deps.client.request('POST', '/v1/compile', { body: { source } }));
    } catch (error) {
      if (error instanceof EngineRequestError) throw new AutomationsError('workflow', `${path.basename(file)} does not compile: fix it in the editor first.`);
      throw error;
    }
    const entries = Object.keys(compiled.plan).length ? Object.keys(compiled.plan) : Object.keys(compiled.ir.workflows);
    return {
      path: file,
      sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
      workflows: entries.map((name) => ({
        name,
        inputs: Object.entries(compiled.ir.workflows[name]?.inputs ?? {}).map(([input, spec]) => ({ name: input, type: spec.type, required: spec.required })),
      })),
    };
  }

  chooseWorkflow(): Promise<string | null> {
    return this.deps.chooseWorkflow();
  }

  chooseFolder(): Promise<string | null> {
    return this.deps.chooseFolder();
  }

  /** Adds or changes an automation. A new webhook gets a new token, given back once. */
  async save(request: TriggerSave, grant: PresenceGrant, options: { newToken?: boolean } = {}): Promise<TriggerSaved> {
    const save = TriggerSaveSchema.parse(request);
    if (!path.isAbsolute(save.workflow) || !save.workflow.endsWith('.ael')) throw new AutomationsError('bad_request', 'Choose the workflow file with the button.');
    if (save.kind === 'schedule' && !save.schedule?.trim()) throw new AutomationsError('bad_request', 'Give the schedule.');
    if (save.kind === 'folder') {
      if (!save.folder || !path.isAbsolute(save.folder)) throw new AutomationsError('bad_request', 'Choose the folder with the button.');
      if (!save.input) throw new AutomationsError('bad_request', "Choose the input that gets the new file's path.");
    }
    if (save.kind === 'mail') {
      if (!save.account) throw new AutomationsError('bad_request', 'Choose the account to watch.');
      if (!save.input) throw new AutomationsError('bad_request', "Choose the input that gets the message's id.");
    }
    let sha256: string;
    try {
      sha256 = sha256Of(save.workflow);
    } catch {
      throw new AutomationsError('workflow', `${path.basename(save.workflow)} cannot be read.`);
    }
    const { text, triggers } = await this.policy();
    const current = triggers.get(save.name);
    let token: string | null = null;
    let tokenSha256: string | undefined;
    if (save.kind === 'webhook') {
      const kept = current?.kind === 'webhook' && !options.newToken ? this.tokenShaIn(text, save.name) : null;
      if (kept) tokenSha256 = kept;
      else {
        token = randomBytes(32).toString('hex');
        tokenSha256 = createHash('sha256').update(token).digest('hex');
      }
    }
    const next = withTrigger(text, save.name, triggerTable(save, sha256, tokenSha256));
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('automations', `${current ? 'changed' : 'added'} the automation ${save.name} (${save.kind}${save.on ? '' : ', off'}) for ${path.basename(save.workflow)}${token ? '; made a new webhook token' : ''} (a click in Automations)`);
    return { info: await this.changed(), token };
  }

  /** The token_sha256 the policy keeps for a webhook automation, to keep its token when other settings change. */
  private tokenShaIn(text: string, name: string): string | null {
    const lines = text.split(/\r?\n/);
    let inside = false;
    let hit: string | null = null;
    let token: string | null = null;
    for (const line of lines) {
      if (HEADER.test(line)) {
        if (inside && hit === name && token) return token;
        inside = /^\s*\[\[\s*triggers\s*\]\]/.test(line);
        hit = null;
        token = null;
        continue;
      }
      if (!inside) continue;
      const n = /^\s*name\s*=\s*["']([^"']+)["']/.exec(line);
      if (n) hit = n[1] ?? null;
      const t = /^\s*token_sha256\s*=\s*["']([0-9a-f]{64})["']/.exec(line);
      if (t) token = t[1] ?? null;
    }
    return inside && hit === name ? token : null;
  }

  async remove(name: string, grant: PresenceGrant): Promise<AutomationsInfo> {
    const { text, triggers } = await this.policy();
    if (!triggers.has(name)) throw new AutomationsError('not_found', `There is no automation named ${name}.`);
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: withTrigger(text, name, null) }, presence: grant });
    this.deps.log.info('automations', `removed the automation ${name} (a click in Automations)`);
    return this.changed();
  }

  /** Turns one automation on or off, or confirms its workflow again after an edit (a new SHA-256). */
  async update(name: string, change: { on?: boolean; confirm?: boolean }, grant: PresenceGrant): Promise<AutomationsInfo> {
    const { text, triggers } = await this.policy();
    const current = triggers.get(name);
    if (!current || !current.kind || !current.workflow) throw new AutomationsError('not_found', `There is no automation named ${name}.`);
    const save: TriggerSave = {
      name,
      kind: current.kind,
      on: change.on ?? current.on ?? true,
      workflow: current.workflow,
      ...(current.entry ? { entry: current.entry } : {}),
      inputs: (current.inputs ?? {}) as TriggerSave['inputs'],
      ...(current.input ? { input: current.input } : {}),
      ...(current.schedule ? { schedule: current.schedule } : {}),
      ...(current.folder ? { folder: current.folder } : {}),
      ...(current.pattern ? { pattern: current.pattern } : {}),
      ...(current.recursive ? { recursive: true } : {}),
      ...(current.mail ? { account: current.mail.account, ...(current.mail.folder ? { mailbox: current.mail.folder } : {}) } : {}),
    };
    const workflow = path.isAbsolute(save.workflow) ? save.workflow : null;
    if (!workflow) throw new AutomationsError('bad_request', 'This automation names its workflow by a relative path: change it in the policy file.');
    let sha256: string;
    if (change.confirm) {
      try {
        sha256 = sha256Of(workflow);
      } catch {
        throw new AutomationsError('workflow', `${path.basename(workflow)} cannot be read.`);
      }
    } else sha256 = current.sha256 ?? '';
    const tokenSha256 = current.kind === 'webhook' ? (this.tokenShaIn(text, name) ?? undefined) : undefined;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: withTrigger(text, name, triggerTable(save, sha256, tokenSha256)) }, presence: grant });
    this.deps.log.info('automations', change.confirm ? `confirmed the workflow of ${name} again (a click in Automations)` : `turned the automation ${name} ${save.on ? 'on' : 'off'} (a click in Automations)`);
    return this.changed();
  }

  async runNow(name: string, grant: PresenceGrant): Promise<{ runId: string }> {
    const answer = z.looseObject({ run_id: z.string() }).parse(await this.deps.client.request('POST', `/v1/triggers/${encodeURIComponent(name)}/run`, { body: {}, presence: grant }));
    this.deps.log.info('automations', `ran the automation ${name} now (a click in Automations)`);
    void this.changed().catch(() => {});
    return { runId: answer.run_id };
  }

  async pause(paused: boolean, grant: PresenceGrant): Promise<AutomationsInfo> {
    await this.deps.client.request('POST', '/v1/triggers/pause', { body: { paused }, presence: grant });
    this.deps.log.info('automations', paused ? 'paused every automation' : 'automations run again');
    return this.changed();
  }

  setOpenAtLogin(on: boolean): Promise<AutomationsInfo> {
    this.deps.loginItem.set(on);
    this.deps.log.info('automations', on ? 'AEL now starts when you log in' : 'AEL no longer starts when you log in');
    return this.changed();
  }

  async changed(): Promise<AutomationsInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof AutomationsError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** The Automations screen. Every change, run and pause needs a click or a key press on the button just before. */
export function automationsHandlers(automations: AutomationsManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: (grant: PresenceGrant) => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      const grant = presence.consume(sender.id);
      if (!grant) {
        log.warn('automations', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work(grant);
    });
  return {
    automationsInfo: () => guard(() => automations.info()),
    automationsInspect: (_: InvokeContext, file: string) => guard(() => automations.inspect(file)),
    automationsChooseWorkflow: () => guard(() => automations.chooseWorkflow()),
    automationsChooseFolder: () => guard(() => automations.chooseFolder()),
    automationsSave: ({ sender }: InvokeContext, request: { trigger: TriggerSave; newToken?: boolean }) =>
      withPresence(sender, 'save an automation', (grant) => automations.save(request.trigger, grant, { newToken: request.newToken === true })),
    automationsRemove: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'remove an automation', (grant) => automations.remove(name, grant)),
    automationsUpdate: ({ sender }: InvokeContext, request: { name: string; on?: boolean; confirm?: boolean }) =>
      withPresence(sender, 'change an automation', (grant) => automations.update(request.name, { ...(request.on !== undefined ? { on: request.on } : {}), ...(request.confirm ? { confirm: true } : {}) }, grant)),
    automationsRunNow: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'run an automation now', (grant) => automations.runNow(name, grant)),
    automationsPause: ({ sender }: InvokeContext, paused: boolean) => withPresence(sender, 'pause or resume automations', (grant) => automations.pause(paused, grant)),
    // Starting at login is a setting of this computer, not of the policy: no presence needed.
    automationsOpenAtLogin: (_: InvokeContext, on: boolean) => guard(() => automations.setOpenAtLogin(on)),
  };
}
