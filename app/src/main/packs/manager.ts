// The Packs screen (engine/docs/PACKS.md; docs/decisions/0015, items 2 and 4–8).
//
// - Import: the person picks a .aelpack file or a pack folder with the system dialog, or one of the
//   app's built-in packs. The engine inspects it (POST /v1/packs/inspect) and this checks its signature
//   (./minisign.ts) against the keys the person trusts (./trusted.ts). Nothing is installed yet.
// - Install and grant are one click: the engine installs exactly the manifest the person saw (its
//   SHA-256 goes with the install), then this writes [packs.<id>] in the policy through PUT /v1/policy.
//   Both carry the presence token. The grant holds only what the person picked in the form, checked
//   here against the pack's requests: fixed values as the pack names them, folders and files only from
//   this process's own dialogs, accounts the person has, web addresses as hosts.
// - Removing a pack removes its folder and its grant, again with the presence token.
// - The renderer refers to a pack file only by an inspection id: it never names a path to read.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { IpcResult } from '../../shared/ipc';
import {
  PACK_ID,
  type BuiltInPack,
  type PackGrant,
  type PackInspection,
  type PacksInfo,
  type PackSummary,
  type PackTestResults,
  type PermissionRequest,
  type RequestKind,
  type RowSave,
  type Signature,
  type SuggestedAutomation,
  type TablePage,
  type TableSummary,
  type TrustKey,
} from '../../shared/packs';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate, PresenceGrant } from '../presence';
import { splitTables, tableNamed, withTables } from '../setup/policy-models';
import { MinisignError, parsePublicKey, parseSignature, verifyMinisign } from './minisign';
import type { TrustedKeys } from './trusted';

export class PacksError extends Error {
  constructor(
    readonly code: 'policy' | 'bad_request' | 'not_found' | 'bad_pack' | 'signature' | 'grant',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string>;
  presence?: PresenceGrant;
  timeoutMs?: number;
}

export interface PacksDeps {
  client: {
    request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown>;
    text(path: string, options?: RequestOptions): Promise<string>;
  };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: PacksInfo): void;
  trusted: TrustedKeys;
  /** The app's built-in packs (resources/packs when packaged, the checkout's packs/ in development); null for none. */
  builtInDir: string | null;
  /** The system dialog for a .aelpack file or a pack folder. */
  chooseImport(): Promise<string | null>;
  choosePath(kind: 'folder' | 'file', title: string): Promise<string | null>;
  /** The system save dialog for a CSV file. */
  chooseSave(defaultName: string): Promise<string | null>;
  now?: () => Date;
}

// ---------------------------------------------------------------- what the engine says

const str = z.string();
const nstr = z.string().nullish().transform((v) => v ?? null);

const RawRequest = z.looseObject({
  scope: str,
  values: z.array(str).nullish(),
  choose: nstr,
  ask: nstr,
  why: nstr,
  optional: z.boolean().default(false),
  needed_by: z.array(str).default([]),
});

const RawAutomation = z.looseObject({
  title: str,
  workflow: str,
  kind: z.enum(['schedule', 'folder', 'webhook', 'mail']),
  schedule: nstr,
  input: nstr,
  pattern: nstr,
});

const RawGrant = z.looseObject({ version: str, sha256: str, permissions: z.record(str, z.array(str)).default({}) }).nullish();

const RawReport = z.looseObject({
  id: z.unknown(),
  name: z.unknown(),
  version: z.unknown(),
  summary: z.unknown(),
  publisher: z.unknown(),
  licence: z.unknown().optional(),
  homepage: z.unknown().optional(),
  sha256: str,
  manifest: str,
  signature: z.string().nullish(),
  readme: z.string().default(''),
  workflows: z
    .array(
      z.looseObject({
        file: z.unknown(),
        workflow: z.unknown(),
        title: z.unknown(),
        summary: z.unknown().optional(),
        inputs: z.array(z.looseObject({ name: str, type: str, required: z.boolean(), prompt: nstr })).default([]),
        effect: nstr,
        scopes: z.array(str).default([]),
        plan: nstr,
        ok: z.boolean().default(false),
      }),
    )
    .default([]),
  permissions: z.array(RawRequest).default([]),
  setup: z.array(z.unknown()).default([]),
  automations: z.array(z.unknown()).default([]),
  tests: z.array(z.unknown()).default([]),
  files: z.number().default(0),
  bytes: z.number().default(0),
  problems: z.array(str).default([]),
  warnings: z.array(str).default([]),
  ok: z.boolean(),
  installed: z.looseObject({ version: z.unknown(), sha256: z.unknown() }).nullish(),
  grant: RawGrant,
  folder: z.string().optional(),
});
type RawReport = z.infer<typeof RawReport>;

const RawSummary = z.looseObject({
  id: str,
  name: z.unknown(),
  version: z.unknown(),
  summary: z.unknown(),
  publisher: z.unknown(),
  sha256: z.string().nullish(),
  signed: z.boolean().default(false),
  folder: str,
  ok: z.boolean().default(false),
  problems: z.array(str).default([]),
  workflows: z.array(z.looseObject({ workflow: z.unknown(), title: z.unknown(), summary: z.unknown().optional(), file: z.unknown() })).default([]),
  automations: z.array(z.unknown()).default([]),
  granted: z.boolean().default(false),
  changed: z.boolean().default(false),
  grant: RawGrant,
});

const RawList = z.looseObject({ packs: z.array(RawSummary), granted_not_installed: z.array(str).default([]) });

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  accounts: z.looseObject({ accounts: z.record(str, z.looseObject({ kind: str, services: z.array(str).default([]) })) }).nullish(),
});

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const ntext = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function automationsOf(raw: unknown[], folder: string | null, workflows: { workflow: string; file: string }[]): SuggestedAutomation[] {
  const out: SuggestedAutomation[] = [];
  for (const item of raw) {
    const a = RawAutomation.safeParse(item);
    if (!a.success) continue;
    const file = workflows.find((w) => w.workflow === a.data.workflow)?.file;
    out.push({
      title: a.data.title,
      workflow: a.data.workflow,
      kind: a.data.kind,
      schedule: a.data.schedule,
      input: a.data.input,
      pattern: a.data.pattern,
      file: folder && file ? path.join(folder, ...file.split('/')) : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------- grants

/** Scopes whose values are account names, and the service an account needs for them. */
const ACCOUNT_SCOPES: Record<string, string> = {
  'mail.read': 'mail',
  'mail.draft': 'mail',
  'mail.send': 'mail',
  'mail.organize': 'mail',
  'calendar.read': 'calendar',
  'calendar.write': 'calendar',
  'contacts.read': 'contacts',
  'notes.read': 'notes',
  'notes.write': 'notes',
};
/** Scopes whose values are web addresses, granted as hosts (the engine's URL scopes that packs ask about by address). */
const HOST_SCOPES = new Set(['web.fetch', 'web.browse', 'web.request']);
const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$|^\[[0-9a-f:.]+\](:[0-9]{1,5})?$/;
const ACCOUNT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function requestKind(scope: string, request: { values?: string[] | null; choose?: string | null; ask?: string | null }): RequestKind {
  if (request.values) return 'fixed';
  if (request.choose === 'folder' || request.choose === 'file') return request.choose;
  if (scope in ACCOUNT_SCOPES) return 'account';
  if (HOST_SCOPES.has(scope)) return 'host';
  return 'text';
}

/** A typed web address as the host a web.fetch grant holds ("https://news.example/feed.xml" → "news.example"). */
export function hostOf(value: string): string | null {
  const typed = value.trim();
  if (!typed || typed === '*') return null;
  let host = typed.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed)) {
    try {
      const url = new URL(typed);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      host = url.host.toLowerCase();
    } catch {
      return null;
    }
  } else host = host.replace(/\/.*$/, '');
  return HOST.test(host) ? host : null;
}

const toml = (value: string): string => JSON.stringify(value);

/** The [packs.<id>] table for a grant (engine/docs/SERVE.md, "Packs"). */
export function grantTable(pack: { id: string; name: string; version: string; sha256: string }, permissions: Record<string, string[]>, today: string): string {
  const entries = Object.entries(permissions).map(([scope, values]) => `${toml(scope)} = [${values.map(toml).join(', ')}]`);
  return [
    `# Packs → ${pack.name.replace(/[\r\n]+/g, ' ')}: what you granted this pack on ${today}. Only its own workflows get these,`,
    '# and only while its files are the ones you granted (sha256 is its manifest\u2019s).',
    `[packs.${pack.id}]`,
    `version = ${toml(pack.version)}`,
    `sha256 = ${toml(pack.sha256)}`,
    `permissions = ${entries.length ? `{ ${entries.join(', ')} }` : '{}'}`,
  ].join('\n') + '\n';
}

export function withoutGrant(policy: string, id: string): string {
  const { rest } = splitTables(policy, tableNamed(`packs.${id}`));
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

// ---------------------------------------------------------------- the manager

interface Inspection {
  id: string;
  source: 'file' | 'builtin' | 'installed';
  /** The pack file or folder: what the engine installs. */
  path: string;
  sha256: string;
  view: PackInspection;
  /** Folders and files the person picked with this process's dialogs, per scope. */
  chosen: Map<string, Set<string>>;
}

const MAX_INSPECTIONS = 12;

export class PacksManager {
  private readonly inspections = new Map<string, Inspection>();

  constructor(private readonly deps: PacksDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  // ---------------------------------------------------------------- built-in packs

  /** The app's built-in packs: each folder of builtInDir with a manifest.json. */
  builtIns(): (BuiltInPack & { folder: string; sha256: string })[] {
    const dir = this.deps.builtInDir;
    if (!dir) return [];
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return [];
    }
    const out: (BuiltInPack & { folder: string; sha256: string })[] = [];
    for (const name of names) {
      if (!PACK_ID.test(name)) continue;
      const folder = path.join(dir, name);
      try {
        const bytes = fs.readFileSync(path.join(folder, 'manifest.json'));
        const m = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
        if (m.id !== name) continue;
        out.push({ id: name, name: text(m.name, name), version: text(m.version), summary: text(m.summary), folder, sha256: createHash('sha256').update(bytes).digest('hex') });
      } catch {
        // not a pack folder
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- the list

  async info(): Promise<PacksInfo> {
    const base: PacksInfo = { packs: [], builtIn: [], trustedKeys: this.deps.trusted.list(), orphanGrants: [] };
    const builtIns = this.builtIns();
    try {
      const answer = RawList.parse(await this.deps.client.request('GET', '/v1/packs'));
      const packs: PackSummary[] = answer.packs
        .filter((p) => PACK_ID.test(p.id))
        .map((p) => {
          const shipped = builtIns.find((b) => b.id === p.id);
          const workflows = p.workflows.map((w) => ({ workflow: text(w.workflow), title: text(w.title, text(w.workflow)), summary: ntext(w.summary), file: text(w.file) }));
          return {
            id: p.id,
            name: text(p.name, p.id),
            version: text(p.version),
            summary: text(p.summary),
            publisher: text(p.publisher),
            sha256: p.sha256 ?? '',
            signed: p.signed,
            ok: p.ok,
            problems: p.problems,
            workflows,
            automations: automationsOf(p.automations, p.folder, workflows),
            granted: p.granted,
            changed: p.changed,
            grant: p.grant ? { version: p.grant.version, sha256: p.grant.sha256, permissions: p.grant.permissions } : null,
            builtIn: !!shipped && shipped.sha256 === p.sha256,
            update: shipped && shipped.sha256 !== p.sha256 && text(p.publisher) === 'AEL' ? shipped.version : null,
          };
        });
      const installed = new Set(packs.map((p) => p.id));
      return {
        ...base,
        packs,
        builtIn: builtIns.filter((b) => !installed.has(b.id)).map(({ id, name, version, summary }) => ({ id, name, version, summary })),
        orphanGrants: answer.granted_not_installed.filter((id) => PACK_ID.test(id)),
      };
    } catch (error) {
      return { ...base, builtIn: builtIns.map(({ id, name, version, summary }) => ({ id, name, version, summary })), problem: error instanceof Error ? error.message : String(error) };
    }
  }

  async changed(): Promise<PacksInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }

  // ---------------------------------------------------------------- inspecting

  /** Opens the system dialog and inspects the chosen pack; null when the person cancelled. */
  async importFromDialog(): Promise<PackInspection | null> {
    const chosen = await this.deps.chooseImport();
    if (!chosen) return null;
    return this.inspectPath(chosen, 'file');
  }

  async inspectBuiltIn(id: string): Promise<PackInspection> {
    const pack = this.builtIns().find((b) => b.id === id);
    if (!pack) throw new PacksError('not_found', `AEL has no built-in pack ${id}.`);
    return this.inspectPath(pack.folder, 'builtin');
  }

  /** The installed pack, to grant it again (after it changed, or to change what it may do). */
  async inspectInstalled(id: string): Promise<PackInspection> {
    if (!PACK_ID.test(id)) throw new PacksError('not_found', `There is no installed pack ${id}.`);
    const report = RawReport.parse(await this.deps.client.request('GET', `/v1/packs/${id}`, { timeoutMs: 60_000 }));
    return this.remember('installed', report.folder ?? '', report);
  }

  private async inspectPath(file: string, source: 'file' | 'builtin'): Promise<PackInspection> {
    if (!path.isAbsolute(file)) throw new PacksError('bad_request', 'Choose the pack with the button.');
    let report: RawReport;
    try {
      report = RawReport.parse(await this.deps.client.request('POST', '/v1/packs/inspect', { body: { path: file }, timeoutMs: 60_000 }));
    } catch (error) {
      if (error instanceof EngineRequestError && error.code === 'bad_pack') {
        const problems = Array.isArray(error.details.problems) ? (error.details.problems as unknown[]).filter((p): p is string => typeof p === 'string') : [];
        throw new PacksError('bad_pack', `${error.message}${problems.length ? `: ${problems.slice(0, 3).join('; ')}` : ''}`);
      }
      throw error;
    }
    return this.remember(source, file, report);
  }

  private signatureOf(report: RawReport, source: Inspection['source']): Signature {
    const none = { keyId: null, publisher: null, trustedComment: null, message: null };
    const manifest = Buffer.from(report.manifest, 'utf8');
    if (createHash('sha256').update(manifest).digest('hex') !== report.sha256) {
      return { ...none, state: 'invalid', message: 'The engine\u2019s report does not match the manifest.' };
    }
    if (!report.signature) {
      const shipped = this.builtIns().find((b) => b.id === report.id);
      if (source === 'builtin' || (shipped && shipped.sha256 === report.sha256)) return { ...none, state: 'builtin' };
      return { ...none, state: 'unsigned' };
    }
    let sig: ReturnType<typeof parseSignature>;
    try {
      sig = parseSignature(report.signature);
    } catch (error) {
      return { ...none, state: 'invalid', message: error instanceof Error ? error.message : String(error) };
    }
    const trusted = this.deps.trusted.find(sig.keyId);
    if (!trusted) return { ...none, state: 'unknown', keyId: sig.keyId, message: 'Signed by a key you have not added: its signature cannot be checked until you add the publisher\u2019s public key.' };
    try {
      const { trustedComment } = verifyMinisign(manifest, sig, trusted.key);
      return { state: 'trusted', keyId: sig.keyId, publisher: trusted.name, trustedComment, message: null };
    } catch (error) {
      return { ...none, state: 'invalid', keyId: sig.keyId, publisher: trusted.name, message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async accounts(): Promise<Record<string, { kind: string; services: string[] }>> {
    try {
      const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
      return answer.accounts?.accounts ?? {};
    } catch {
      return {};
    }
  }

  private async remember(source: Inspection['source'], file: string, report: RawReport): Promise<PackInspection> {
    const accounts = await this.accounts();
    const accountsFor = (scope: string): string[] =>
      Object.entries(accounts)
        .filter(([, a]) => a.services.includes(ACCOUNT_SCOPES[scope] ?? '') && (scope !== 'mail.organize' || a.kind !== 'google' || a.services.includes('organize')))
        .map(([name]) => name)
        .sort();
    const permissions: PermissionRequest[] = report.permissions.map((r) => {
      const kind = requestKind(r.scope, r);
      return { scope: r.scope, kind, values: r.values ?? null, ask: r.ask, why: r.why, optional: r.optional, neededBy: r.needed_by, accounts: kind === 'account' ? accountsFor(r.scope) : [] };
    });
    const signature = this.signatureOf(report, source);
    const workflows = report.workflows.map((w) => ({
      file: text(w.file),
      workflow: text(w.workflow),
      title: text(w.title, text(w.workflow)),
      summary: ntext(w.summary),
      inputs: w.inputs,
      effect: (['read', 'write', 'external', 'irreversible'] as const).find((e) => e === w.effect) ?? null,
      scopes: w.scopes,
      plan: w.plan,
      ok: w.ok,
    }));
    const installedSha = typeof report.installed?.sha256 === 'string' ? report.installed.sha256 : null;
    const id = `i${randomBytes(8).toString('hex')}`;
    const view: PackInspection = {
      inspection: id,
      source,
      id: text(report.id),
      name: text(report.name, text(report.id)),
      version: text(report.version),
      summary: text(report.summary),
      publisher: text(report.publisher),
      licence: ntext(report.licence),
      homepage: ntext(report.homepage),
      sha256: report.sha256,
      readme: report.readme.slice(0, 200_000),
      workflows,
      permissions,
      setup: report.setup.flatMap((s) => {
        const hint = z.looseObject({ kind: str, name: nstr, why: nstr }).safeParse(s);
        return hint.success ? [{ kind: hint.data.kind, name: hint.data.name, why: hint.data.why }] : [];
      }),
      automations: automationsOf(report.automations, source === 'installed' ? file : null, workflows),
      tests: report.tests.filter((t): t is string => typeof t === 'string'),
      files: report.files,
      bytes: report.bytes,
      problems: report.problems,
      warnings: report.warnings,
      signature,
      installed: source === 'installed' ? { version: text(report.version), same: true } : report.installed ? { version: text(report.installed.version), same: installedSha === report.sha256 } : null,
      grant: report.grant ? { version: report.grant.version, sha256: report.grant.sha256, permissions: report.grant.permissions } : null,
      installable: report.ok && signature.state !== 'invalid' && PACK_ID.test(text(report.id)),
    };
    this.inspections.set(id, { id, source, path: file, sha256: report.sha256, view, chosen: new Map() });
    while (this.inspections.size > MAX_INSPECTIONS) this.inspections.delete(this.inspections.keys().next().value as string);
    return view;
  }

  private inspection(id: string): Inspection {
    const found = this.inspections.get(id);
    if (!found) throw new PacksError('not_found', 'Open the pack again: this view of it has expired.');
    return found;
  }

  /** Opens the system dialog for a request that asks for a folder or a file; remembers the answer for the grant. */
  async choose(inspectionId: string, scope: string): Promise<string | null> {
    const found = this.inspection(inspectionId);
    const request = found.view.permissions.find((p) => p.scope === scope);
    if (!request || (request.kind !== 'folder' && request.kind !== 'file')) throw new PacksError('bad_request', `The pack does not ask you to choose a ${request ? 'path' : 'thing'} for ${scope}.`);
    const picked = await this.deps.choosePath(request.kind, `${found.view.name}: ${request.why ?? scope}`);
    if (!picked) return null;
    const set = found.chosen.get(scope) ?? new Set<string>();
    set.add(picked);
    found.chosen.set(scope, set);
    return picked;
  }

  /** Adds the publisher's key, once the pack's signature verifies with it. */
  async trustKey(request: TrustKey): Promise<PackInspection> {
    const found = this.inspection(request.inspection);
    let key: ReturnType<typeof parsePublicKey>;
    try {
      key = parsePublicKey(request.publicKey);
    } catch (error) {
      throw new PacksError('signature', error instanceof Error ? error.message : String(error));
    }
    if (found.view.signature.state !== 'unknown' || found.view.signature.keyId !== key.keyId) {
      throw new PacksError('signature', `This key (${key.keyId}) did not sign the pack${found.view.signature.keyId ? `: it was signed by ${found.view.signature.keyId}` : ''}.`);
    }
    const report = RawReport.parse(
      found.source === 'installed'
        ? await this.deps.client.request('GET', `/v1/packs/${found.view.id}`, { timeoutMs: 60_000 })
        : await this.deps.client.request('POST', '/v1/packs/inspect', { body: { path: found.path }, timeoutMs: 60_000 }),
    );
    if (report.sha256 !== found.sha256 || !report.signature) throw new PacksError('bad_pack', 'The pack changed on disk: open it again.');
    try {
      verifyMinisign(Buffer.from(report.manifest, 'utf8'), report.signature, key);
    } catch (error) {
      if (error instanceof MinisignError) throw new PacksError('signature', `The signature does not verify with this key: ${error.message}`);
      throw error;
    }
    this.deps.trusted.add(key, request.name, this.now());
    this.deps.log.info('packs', `now trusting the publisher key ${key.keyId} (a click in Packs)`);
    const view = await this.remember(found.source, found.path, report);
    const again = this.inspection(view.inspection);
    again.chosen = found.chosen;
    void this.changed().catch(() => {});
    return view;
  }

  async untrustKey(keyId: string): Promise<PacksInfo> {
    this.deps.trusted.remove(keyId);
    this.deps.log.info('packs', `no longer trusting the publisher key ${keyId} (a click in Packs)`);
    return this.changed();
  }

  // ---------------------------------------------------------------- installing and granting

  /** The grant the person asked for, checked against the pack's requests. */
  checkGrant(found: Inspection, grants: PackGrant['grants']): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const g of grants) {
      const request = found.view.permissions.find((p) => p.scope === g.scope);
      if (!request) throw new PacksError('grant', `The pack does not ask for ${g.scope}.`);
      if (g.scope in out) throw new PacksError('grant', `${g.scope} is in the grant twice.`);
      const values = [...new Set(g.values.map((v) => v.trim()).filter(Boolean))];
      if (values.length === 0) continue;
      if (values.length > 20) throw new PacksError('grant', `Grant at most 20 values for ${g.scope}.`);
      switch (request.kind) {
        case 'fixed': {
          const asked = [...(request.values ?? [])].sort();
          if (values.length !== asked.length || [...values].sort().some((v, i) => v !== asked[i])) {
            throw new PacksError('grant', `${g.scope} is granted as the pack asks (${asked.join(', ')}) or not at all.`);
          }
          break;
        }
        case 'folder':
        case 'file': {
          // Picked with this process's dialog now, or granted to this pack before (granting it again).
          const before = found.view.grant?.permissions[g.scope] ?? [];
          for (const v of values) if (!found.chosen.get(g.scope)?.has(v) && !before.includes(v)) throw new PacksError('grant', `Choose the ${request.kind} for ${g.scope} with the button.`);
          break;
        }
        case 'account':
          for (const v of values) {
            if (!ACCOUNT.test(v)) throw new PacksError('grant', `${v} is not an account name.`);
            if (!request.accounts.includes(v)) throw new PacksError('grant', `There is no account ${v} that can do ${g.scope}: add it in Settings → Accounts first.`);
          }
          break;
        case 'host':
          for (let i = 0; i < values.length; i += 1) {
            const host = hostOf(values[i]!);
            if (!host) throw new PacksError('grant', `Give a web address for ${g.scope}, such as https://news.example/feed.xml.`);
            values[i] = host;
          }
          break;
        case 'text':
          for (const v of values) if (v.length > 200 || /[\r\n]/.test(v)) throw new PacksError('grant', `A value for ${g.scope} is too long.`);
          break;
      }
      out[g.scope] = [...new Set(values)];
    }
    for (const request of found.view.permissions) {
      if (!request.optional && !(request.scope in out)) throw new PacksError('grant', `Grant ${request.scope}: the pack cannot run without it.`);
    }
    return out;
  }

  /** Installs the inspected pack (unless it is the installed one) and writes its grant, for one click. */
  async installAndGrant(request: PackGrant, grant: PresenceGrant): Promise<PacksInfo> {
    const found = this.inspection(request.inspection);
    const view = found.view;
    if (!view.installable) throw new PacksError('bad_pack', view.signature.state === 'invalid' ? `The pack\u2019s signature does not verify: ${view.signature.message ?? ''}` : 'The pack has problems and cannot be installed.');
    const permissions = this.checkGrant(found, request.grants);
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (typeof answer.text !== 'string' || answer.problem) {
      throw new PacksError('policy', `Fix the policy first (Settings → Policy): ${typeof answer.problem === 'string' ? answer.problem : 'it cannot be read'}`);
    }
    if (found.source === 'installed') {
      const current = RawReport.parse(await this.deps.client.request('GET', `/v1/packs/${view.id}`, { timeoutMs: 60_000 }));
      if (current.sha256 !== found.sha256) throw new PacksError('bad_pack', 'The installed pack changed: open it again.');
    } else {
      await this.deps.client.request('POST', '/v1/packs/install', { body: { path: found.path, sha256: found.sha256 }, presence: grant, timeoutMs: 120_000 });
      this.deps.log.info('packs', `installed the pack ${view.id} ${view.version} (${view.signature.state}; a click in Packs)`);
    }
    const today = this.now().toISOString().slice(0, 10);
    const next = withTables(answer.text, tableNamed(`packs.${view.id}`), grantTable(view, permissions, today)).text;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('packs', `granted the pack ${view.id}: ${Object.keys(permissions).join(', ') || 'nothing'} (a click in Packs)`);
    this.inspections.delete(found.id);
    return this.changed();
  }

  /** Removes the installed pack and its grant. */
  async remove(id: string, grant: PresenceGrant): Promise<PacksInfo> {
    if (!PACK_ID.test(id)) throw new PacksError('not_found', `There is no installed pack ${id}.`);
    try {
      await this.deps.client.request('DELETE', `/v1/packs/${id}`, { presence: grant });
    } catch (error) {
      if (!(error instanceof EngineRequestError && error.code === 'no_pack')) throw error; // a grant left behind still goes
    }
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (typeof answer.text === 'string') {
      const next = withoutGrant(answer.text, id);
      if (next !== answer.text) await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    }
    this.deps.log.info('packs', `removed the pack ${id} and its grant (a click in Packs)`);
    return this.changed();
  }

  // ---------------------------------------------------------------- running and testing

  async run(request: { pack: string; workflow: string; inputs: Record<string, unknown>; mode: 'run' | 'dry_run' }): Promise<{ runId: string; workflow: string }> {
    const answer = z.looseObject({ run_id: str, workflow: str }).parse(
      await this.deps.client.request('POST', '/v1/runs', { body: { pack: request.pack, workflow: request.workflow, inputs: request.inputs, mode: request.mode } }),
    );
    this.deps.log.info('runs', `${request.mode === 'run' ? 'run' : 'dry run'} ${answer.run_id} of the pack ${request.pack}'s ${request.workflow} started in Packs`);
    return { runId: answer.run_id, workflow: answer.workflow };
  }

  async test(id: string): Promise<PackTestResults> {
    const answer = z
      .looseObject({ ok: z.boolean(), results: z.array(z.looseObject({ name: str, workflow: str, ok: z.boolean(), status: nstr, message: nstr })) })
      .parse(await this.deps.client.request('POST', `/v1/packs/${id}/test`, { body: {}, timeoutMs: 300_000 }));
    return { ok: answer.ok, results: answer.results.map((r) => ({ name: r.name, workflow: r.workflow, ok: r.ok, status: r.status, message: r.message })) };
  }

  // ---------------------------------------------------------------- tables

  async tables(): Promise<TableSummary[]> {
    const answer = z.looseObject({ tables: z.array(z.looseObject({ table: str, rows: z.number(), updated: nstr })) }).parse(await this.deps.client.request('GET', '/v1/tables'));
    return answer.tables.filter((t) => /^[a-z][a-z0-9_]{0,63}$/.test(t.table)).map((t) => ({ table: t.table, rows: t.rows, updated: t.updated }));
  }

  async tablePage(request: { table: string; offset: number; orderBy?: string }): Promise<TablePage> {
    const query: Record<string, string> = { offset: String(request.offset), limit: '100' };
    if (request.orderBy) query.order_by = request.orderBy;
    const answer = z
      .looseObject({ table: str, total: z.number(), offset: z.number(), rows: z.array(z.looseObject({ key: str, row: z.record(str, z.unknown()), created: str, updated: str })) })
      .parse(await this.deps.client.request('GET', `/v1/tables/${request.table}`, { query }));
    return { table: request.table, total: answer.total, offset: answer.offset, rows: answer.rows.map((r) => ({ key: r.key, row: r.row, created: r.created, updated: r.updated })) };
  }

  async saveRow(request: RowSave): Promise<null> {
    await this.deps.client.request('PUT', `/v1/tables/${request.table}/rows/${encodeURIComponent(request.key)}`, { body: { row: request.row, merge: false } });
    this.deps.log.info('packs', `changed a row of the table ${request.table} (in Packs)`);
    return null;
  }

  async deleteRow(table: string, key: string): Promise<null> {
    await this.deps.client.request('DELETE', `/v1/tables/${table}/rows/${encodeURIComponent(key)}`);
    this.deps.log.info('packs', `deleted a row of the table ${table} (in Packs)`);
    return null;
  }

  async dropTable(table: string, grant: PresenceGrant): Promise<null> {
    await this.deps.client.request('DELETE', `/v1/tables/${table}`, { presence: grant });
    this.deps.log.info('packs', `emptied the table ${table} (a click in Packs)`);
    return null;
  }

  /** Writes the table as CSV where the person chooses; null when they cancelled. */
  async exportCsv(table: string): Promise<string | null> {
    const file = await this.deps.chooseSave(`${table}.csv`);
    if (!file) return null;
    const csv = await this.deps.client.text(`/v1/tables/${table}`, { query: { format: 'csv' }, timeoutMs: 60_000 });
    fs.writeFileSync(file, csv, 'utf8');
    this.deps.log.info('packs', `exported the table ${table} to CSV`);
    return file;
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof PacksError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** The Packs screen. Installing, granting, removing, trusting a key and emptying a table need a click or key press just before. */
export function packsHandlers(packs: PacksManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: (grant: PresenceGrant) => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      const grant = presence.consume(sender.id);
      if (!grant) {
        log.warn('packs', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work(grant);
    });
  return {
    packsInfo: () => guard(() => packs.info()),
    packsImport: () => guard(() => packs.importFromDialog()),
    packsInspectBuiltIn: (_: InvokeContext, id: string) => guard(() => packs.inspectBuiltIn(id)),
    packsInspectInstalled: (_: InvokeContext, id: string) => guard(() => packs.inspectInstalled(id)),
    packsChoose: (_: InvokeContext, request: { inspection: string; scope: string }) => guard(() => packs.choose(request.inspection, request.scope)),
    packsInstall: ({ sender }: InvokeContext, request: PackGrant) => withPresence(sender, 'install or grant a pack', (grant) => packs.installAndGrant(request, grant)),
    packsRemove: ({ sender }: InvokeContext, id: string) => withPresence(sender, 'remove a pack', (grant) => packs.remove(id, grant)),
    packsTrustKey: ({ sender }: InvokeContext, request: TrustKey) => withPresence(sender, 'trust a publisher key', () => packs.trustKey(request)),
    packsUntrustKey: ({ sender }: InvokeContext, keyId: string) => withPresence(sender, 'remove a publisher key', () => packs.untrustKey(keyId)),
    packsRun: (_: InvokeContext, request: { pack: string; workflow: string; inputs: Record<string, unknown>; mode: 'run' | 'dry_run' }) => guard(() => packs.run(request)),
    packsTest: (_: InvokeContext, id: string) => guard(() => packs.test(id)),
    tablesList: () => guard(() => packs.tables()),
    tablesPage: (_: InvokeContext, request: { table: string; offset: number; orderBy?: string }) => guard(() => packs.tablePage(request)),
    tablesSaveRow: (_: InvokeContext, request: RowSave) => guard(() => packs.saveRow(request)),
    tablesDeleteRow: (_: InvokeContext, request: { table: string; key: string }) => guard(() => packs.deleteRow(request.table, request.key)),
    tablesDrop: ({ sender }: InvokeContext, table: string) => withPresence(sender, 'empty a table', (grant) => packs.dropTable(table, grant)),
    tablesExport: (_: InvokeContext, table: string) => guard(() => packs.exportCsv(table)),
  };
}
