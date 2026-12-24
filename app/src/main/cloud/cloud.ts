// Cloud model providers, bring your own key (plan D8; docs/desktop-app.md, "Cloud providers").
//
// - A key is kept by SecretStore (Electron safeStorage, so the OS keychain) and reaches only the
//   engine, as an environment variable when the engine starts. Never the renderer, a log, the
//   policy, the editor or a terminal command (the engine gives commands an allowlisted environment).
// - A role uses a cloud model only after the person switches it in Settings: one click, one
//   policy change through PUT /v1/policy with the presence token. The role's line says
//   `allow_remote = true` for that role alone, so the engine's local-only check stays in force for
//   every other role.
// - Switching back puts the role's earlier line back, as it was.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CloudInfo, CloudModel, CloudProvider, CloudRole, CloudUse } from '../../shared/cloud';
import type { PresenceGrant } from '../presence';
import { writePrivate } from '../setup/fs-util';
import { HEADER } from '../setup/policy-models';

/** The engine's environment variable for each provider's key. Inherited ones are dropped (see engineKeys). */
export const KEY_ENV: Record<CloudProvider, string> = { anthropic: 'AEL_KEY_ANTHROPIC' };
export const KEY_ENV_PREFIX = 'AEL_KEY_';
/** The coding agent's role: offered even when a minimal setup has none. */
export const CODER_ROLE = 'coder';
const MARK = '# Anthropic, with your key: what this role reads leaves this machine (Settings → Models)';

export class CloudError extends Error {
  constructor(
    readonly code: 'bad_key' | 'no_key' | 'in_use' | 'policy' | 'not_plain' | 'no_local',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export interface KeyStore {
  readonly protected: boolean;
  get(name: string): string | null;
  set(name: string, value: string): void;
  delete(name: string): void;
  names(): string[];
}

export interface CloudDeps {
  client: { request(method: 'GET' | 'PUT', path: string, options?: RequestOptions): Promise<unknown> };
  keys: KeyStore;
  /** The profile's folder (profiles/<id>), or null without a profile. */
  profileDir(): string | null;
  /** Restarts the engine, so that it starts with the keys saved now. */
  restartEngine(): Promise<unknown>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: CloudInfo): void;
}

const ModelsAnswer = z.looseObject({
  roles: z.array(z.looseObject({ name: z.string(), model: z.string(), provider: z.string() })),
  remote: z.array(z.string()).nullish(),
});
const PolicyAnswer = z.looseObject({ text: z.string().nullish(), problem: z.unknown().optional() });
/** The lines the roles had before Settings switched them; null: the role was not there. */
const StateFile = z.looseObject({ version: z.literal(1), local: z.record(z.string(), z.string().nullable()) });

/** The engine's environment with the saved keys: inherited AEL_KEY_* variables are dropped, so only Settings decides. */
export function withEngineKeys(env: Record<string, string | undefined>, keys: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) if (!name.startsWith(KEY_ENV_PREFIX)) out[name] = value;
  return { ...out, ...keys };
}

/** A key as pasted: printable ASCII, no spaces. Anthropic's keys start sk-ant-, but other formats are not refused. */
export function plausibleKey(key: string): boolean {
  return /^[\x21-\x7e]{8,1024}$/.test(key);
}

/** The policy line that gives `role` an Anthropic model. */
export function cloudRoleLine(role: string, model: CloudModel): string {
  // Agentic coding gains from deeper reasoning; other roles keep the model's default effort.
  const options = role === CODER_ROLE ? '{ effort = "high" }' : '{}';
  return (
    `${role} = { model = "${model}", provider = "anthropic", api_key_env = "${KEY_ENV.anthropic}", ` +
    `allow_remote = true, options = ${options} }  ${MARK}`
  );
}

/**
 * The policy with `role`'s line in [models.roles] replaced by `line` (removed when null, added at
 * the end of the table when the role has none). `before` is the line it replaced, if any.
 */
export function withRole(policy: string, role: string, line: string | null): { text: string; before: string | null } {
  const lines = policy.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i] ?? '';
    if (fence) {
      if (current.includes(fence)) fence = null;
      continue;
    }
    const header = HEADER.exec(current);
    if (header) {
      const name = (header[1] ?? '').replace(/["']/g, '');
      if (name === `models.roles.${role}`) {
        throw new CloudError('not_plain', `The policy writes role ${role} as a table of its own: change it in the policy file.`);
      }
      if (start >= 0 && end === lines.length) end = i;
      if (name === 'models.roles') start = i;
    }
    const quotes = (current.match(/"""|'''/g) ?? []).length;
    if (quotes % 2 === 1) fence = current.includes('"""') ? '"""' : "'''";
  }
  if (start < 0) throw new CloudError('policy', 'The policy has no [models.roles]: set up the local models first (Settings → Setup).');
  const key = new RegExp(`^\\s*(?:${role}|"${role}"|'${role}')\\s*=`);
  const at = lines.findIndex((l, i) => i > start && i < end && key.test(l));
  const out = [...lines];
  if (at >= 0) {
    const before = (out[at] ?? '').trim();
    if (line === null) out.splice(at, 1);
    else out[at] = line;
    return { text: out.join('\n'), before };
  }
  if (line !== null) {
    let last = start;
    for (let i = start + 1; i < end; i += 1) if (/^\s*[^\s#]/.test(lines[i] ?? '')) last = i;
    out.splice(last + 1, 0, line);
  }
  return { text: out.join('\n'), before: null };
}

export class CloudManager {
  constructor(private readonly deps: CloudDeps) {}

  /** The keys the engine starts with: AEL_KEY_* variables, from the key store only. */
  engineKeys(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [provider, name] of Object.entries(KEY_ENV) as [CloudProvider, string][]) {
      try {
        const key = this.deps.keys.get(provider);
        if (key) out[name] = key;
      } catch (error) {
        this.deps.log.warn('cloud', `the saved ${provider} key cannot be read (${error instanceof Error ? error.message : String(error)}); save it again in Settings`);
      }
    }
    return out;
  }

  private hasKey(provider: CloudProvider): boolean {
    try {
      return this.deps.keys.names().includes(provider);
    } catch {
      return false;
    }
  }

  async info(): Promise<CloudInfo> {
    const base = { keysProtected: this.deps.keys.protected, keys: { anthropic: this.hasKey('anthropic') } };
    try {
      const answer = ModelsAnswer.parse(await this.deps.client.request('GET', '/v1/models'));
      const remote = answer.remote ?? [];
      const roles: CloudRole[] = answer.roles
        .filter((r) => r.name !== 'embed')
        .map((r) => ({ name: r.name, model: r.model, provider: r.provider, remote: remote.includes(r.name), cloud: r.provider === 'anthropic', present: true }));
      if (roles.length > 0 && !roles.some((r) => r.name === CODER_ROLE)) {
        roles.push({ name: CODER_ROLE, model: '', provider: '', remote: false, cloud: false, present: false });
      }
      return { ...base, roles, remote };
    } catch (error) {
      return { ...base, roles: [], remote: [], problem: error instanceof Error ? error.message : String(error) };
    }
  }

  async setKey(provider: CloudProvider, key: string): Promise<CloudInfo> {
    const value = key.trim();
    if (!plausibleKey(value)) throw new CloudError('bad_key', 'That does not look like an API key. Paste the key alone, without spaces.');
    this.deps.keys.set(provider, value);
    this.deps.log.info(
      'cloud',
      `saved the ${provider} API key (${this.deps.keys.protected ? 'encrypted with the OS keychain' : 'this system has no keychain: kept in an owner-only file'}); restarting the engine to pass it on`,
    );
    await this.deps.restartEngine();
    return this.changed();
  }

  async removeKey(provider: CloudProvider): Promise<CloudInfo> {
    const using = (await this.info()).roles.filter((r) => r.provider === provider).map((r) => r.name);
    if (using.length > 0) {
      throw new CloudError('in_use', `Switch ${using.join(', ')} back to this computer first.`);
    }
    this.deps.keys.delete(provider);
    this.deps.log.info('cloud', `removed the ${provider} API key; restarting the engine`);
    await this.deps.restartEngine();
    return this.changed();
  }

  /** Switches a role to a cloud model, or back to what it was. One click, one policy change. */
  async useRole(request: CloudUse, grant: PresenceGrant): Promise<CloudInfo> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (typeof answer.text !== 'string') throw new CloudError('policy', 'Fix the policy first (Settings → Policy).');
    const state = this.readState();
    let text: string;
    if (request.use === 'local') {
      if (!(request.role in state.local)) {
        throw new CloudError('no_local', `There is no earlier model for ${request.role} to go back to: run setup again, or change it in the policy file.`);
      }
      text = withRole(answer.text, request.role, state.local[request.role] ?? null).text;
      delete state.local[request.role];
    } else {
      if (!this.hasKey('anthropic')) throw new CloudError('no_key', 'Save your Anthropic API key first.');
      const result = withRole(answer.text, request.role, cloudRoleLine(request.role, request.use));
      text = result.text;
      // Keep the local line; switching from one cloud model to another keeps the first one saved.
      if (!(request.role in state.local)) state.local[request.role] = result.before;
    }
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    this.writeState(state);
    this.deps.log.info(
      'cloud',
      request.use === 'local' ? `role ${request.role} is back on this computer (a click in Settings)` : `role ${request.role} now uses ${request.use} at Anthropic (a click in Settings)`,
    );
    return this.changed();
  }

  async changed(): Promise<CloudInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }

  private stateFile(): string {
    const dir = this.deps.profileDir();
    if (!dir) throw new CloudError('policy', 'Sign in first.');
    return path.join(dir, 'cloud.json');
  }

  private readState(): z.infer<typeof StateFile> {
    try {
      return StateFile.parse(JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')));
    } catch (error) {
      if (error instanceof CloudError) throw error;
      return { version: 1, local: {} };
    }
  }

  private writeState(state: z.infer<typeof StateFile>): void {
    const file = this.stateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivate(file, JSON.stringify(state, null, 2) + '\n');
  }
}
