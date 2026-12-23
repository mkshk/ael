// Cloud model providers (main/cloud/cloud.ts): keys stay in the key store and reach only the
// engine's environment, and a role changes to a cloud model and back through one policy change each.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CloudError, CloudManager, cloudRoleLine, plausibleKey, withEngineKeys, withRole, type KeyStore } from '../../src/main/cloud/cloud';
import { cloudHandlers } from '../../src/main/cloud/handlers';
import { EngineRequestError } from '../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import type { CloudInfo } from '../../src/shared/cloud';
import { tempDir } from './setup/helpers';

const KEY = 'sk-ant-api03-test-key-0123456789';

const POLICY = `# My policy
[grants]
"filesystem.read" = ["~/notes"]

# Model roles, written by AEL setup for tier T1 (catalog 3).
[models]
provider = "ollama"
url = "http://127.0.0.1:11434"
options = { num_ctx = 8192 }

[models.roles]
default = "qwen3.5:9b-q4_K_M"
coder = "qwen2.5-coder:7b-instruct-q4_K_M"
embed = { model = "qwen3-embedding:0.6b-q8_0", options = {} }

[approvals]
effects = ["irreversible"]
`;

/** The engine's policy and its model roles, read back from the [models.roles] lines. */
class FakeEngine {
  text = POLICY;
  down = false;
  readonly calls: { method: string; path: string; presence: boolean }[] = [];

  roles(): { name: string; model: string; provider: string; remote: boolean }[] {
    const table = this.text.slice(this.text.indexOf('[models.roles]')).split('\n[')[0] ?? '';
    return table
      .split('\n')
      .slice(1)
      .map((line) => /^(\w+) = (.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => {
        const value = m[2] ?? '';
        const model = value.startsWith('"') ? JSON.parse(value) : (/model = "([^"]+)"/.exec(value)?.[1] ?? '');
        const provider = /provider = "([^"]+)"/.exec(value)?.[1] ?? 'ollama';
        return { name: m[1] ?? '', model, provider, remote: provider === 'anthropic' && value.includes('allow_remote = true') };
      });
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, path: url, presence: options.presence instanceof PresenceGrant });
    if (this.down) throw new EngineRequestError('unavailable', 'The engine is not running.');
    if (method === 'GET' && url === '/v1/models') {
      const roles = this.roles();
      return { roles: roles.map(({ remote: _, ...r }) => r), allow_remote: false, remote: roles.filter((r) => r.remote).map((r) => r.name) };
    }
    if (method === 'GET' && url === '/v1/policy') return { text: this.text };
    if (method === 'PUT' && url === '/v1/policy') {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
}

class MemoryKeys implements KeyStore {
  readonly values = new Map<string, string>();
  constructor(readonly isProtected = true) {}
  get protected(): boolean {
    return this.isProtected;
  }
  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }
  set(name: string, value: string): void {
    this.values.set(name, value);
  }
  delete(name: string): void {
    this.values.delete(name);
  }
  names(): string[] {
    return [...this.values.keys()];
  }
}

/** A presence grant, as a click on a button gives one. */
function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

function rig(keys = new MemoryKeys()) {
  const engine = new FakeEngine();
  const profile = path.join(tempDir('ael-cloud-'), 'profiles', 'p1');
  const logs: string[] = [];
  const emitted: CloudInfo[] = [];
  let restarts = 0;
  const cloud = new CloudManager({
    client: engine,
    keys,
    profileDir: () => profile,
    restartEngine: async () => {
      restarts += 1;
    },
    log: { info: (area, message) => logs.push(`${area}: ${message}`), warn: (area, message) => logs.push(`${area}: ${message}`) },
    emit: (info) => emitted.push(info),
  });
  return { engine, cloud, keys, profile, logs, emitted, restarts: () => restarts };
}

describe('the policy line of a role', () => {
  it('replaces, adds and removes one role and keeps the rest of the file', () => {
    const line = cloudRoleLine('coder', 'claude-opus-5-5');
    const replaced = withRole(POLICY, 'coder', line);
    expect(replaced.before).toBe('coder = "qwen2.5-coder:7b-instruct-q4_K_M"');
    expect(replaced.text).toBe(POLICY.replace('coder = "qwen2.5-coder:7b-instruct-q4_K_M"', line));

    const added = withRole(POLICY, 'vision', 'vision = "x"');
    expect(added.before).toBeNull();
    expect(added.text).toContain('embed = { model = "qwen3-embedding:0.6b-q8_0", options = {} }\nvision = "x"\n\n[approvals]');

    const removed = withRole(POLICY, 'coder', null);
    expect(removed.text).not.toContain('coder =');
    expect(removed.text.split('\n').length).toBe(POLICY.split('\n').length - 1);
  });

  it('finds quoted keys and refuses what it cannot change safely', () => {
    expect(withRole('[models.roles]\n"coder" = "a"\n', 'coder', 'coder = "b"').text).toBe('[models.roles]\ncoder = "b"\n');
    expect(() => withRole('[models]\nurl = "x"\n', 'coder', 'coder = "b"')).toThrow(/no \[models\.roles\]/);
    expect(() => withRole('[models.roles]\ndefault = "a"\n[models.roles.coder]\nmodel = "b"\n', 'coder', 'coder = "c"')).toThrow(CloudError);
  });

  it('gives the role, and only the role, permission to leave this machine', () => {
    const line = cloudRoleLine('coder', 'claude-sonnet-5-5');
    expect(line).toMatch(/^coder = \{ model = "claude-sonnet-5-5", provider = "anthropic", api_key_env = "AEL_KEY_ANTHROPIC", allow_remote = true, options = \{ effort = "high" \} \}  # /);
    expect(cloudRoleLine('default', 'claude-haiku-5-5')).toContain('options = {} }');
  });
});

describe('keys', () => {
  it('accepts a pasted key and refuses other text', () => {
    expect(plausibleKey(KEY)).toBe(true);
    for (const bad of ['', 'short', 'two words here', 'line\nbreak', 'ünïcode-key-1234']) expect(plausibleKey(bad)).toBe(false);
  });

  it('reach the engine as AEL_KEY_* variables, and inherited ones are dropped', async () => {
    const { cloud } = rig();
    expect(cloud.engineKeys()).toEqual({});
    await cloud.setKey('anthropic', `  ${KEY}\n`);
    expect(cloud.engineKeys()).toEqual({ AEL_KEY_ANTHROPIC: KEY });
    expect(withEngineKeys({ PATH: '/bin', AEL_KEY_ANTHROPIC: 'from-the-shell', AEL_KEY_OTHER: 'x' }, cloud.engineKeys())).toEqual({
      PATH: '/bin',
      AEL_KEY_ANTHROPIC: KEY,
    });
  });

  it('are saved, restart the engine and are never logged or shown', async () => {
    const r = rig();
    await expect(r.cloud.setKey('anthropic', 'not a key')).rejects.toMatchObject({ code: 'bad_key' });
    const info = await r.cloud.setKey('anthropic', KEY);
    expect(info.keys).toEqual({ anthropic: true });
    expect(r.restarts()).toBe(1);
    expect(r.keys.get('anthropic')).toBe(KEY);
    expect(r.logs.join('\n')).not.toContain(KEY);
    expect(JSON.stringify(r.emitted)).not.toContain(KEY);
    expect(r.logs.join('\n')).toContain('encrypted with the OS keychain');
    expect((await rig(new MemoryKeys(false)).cloud.info()).keysProtected).toBe(false);
  });
});

describe('roles', () => {
  it('lists the chat roles, and the coding agent role when setup made none', async () => {
    const r = rig();
    expect((await r.cloud.info()).roles.map((x) => [x.name, x.present])).toEqual([
      ['default', true],
      ['coder', true],
    ]);
    r.engine.text = POLICY.replace('coder = "qwen2.5-coder:7b-instruct-q4_K_M"\n', '');
    expect((await r.cloud.info()).roles.map((x) => [x.name, x.present])).toEqual([
      ['default', true],
      ['coder', false],
    ]);
    r.engine.down = true;
    const down = await r.cloud.info();
    expect(down.roles).toEqual([]);
    expect(down.problem).toMatch(/not running/);
  });

  it('switch to Anthropic and back with one presence-checked policy change each', async () => {
    const r = rig();
    await expect(r.cloud.useRole({ role: 'coder', use: 'claude-opus-5-5' }, click())).rejects.toMatchObject({ code: 'no_key' });
    await r.cloud.setKey('anthropic', KEY);

    const cloudInfo = await r.cloud.useRole({ role: 'coder', use: 'claude-opus-5-5' }, click());
    expect(cloudInfo.remote).toEqual(['coder']);
    expect(cloudInfo.roles.find((x) => x.name === 'coder')).toMatchObject({ cloud: true, remote: true, model: 'claude-opus-5-5' });
    expect(r.engine.text).toContain(cloudRoleLine('coder', 'claude-opus-5-5'));
    expect(r.engine.text).not.toContain(KEY);
    expect(r.engine.calls.filter((c) => c.method === 'PUT')).toEqual([{ method: 'PUT', path: '/v1/policy', presence: true }]);

    // Another cloud model keeps the local line saved the first time.
    await r.cloud.useRole({ role: 'coder', use: 'claude-sonnet-5-5' }, click());
    const back = await r.cloud.useRole({ role: 'coder', use: 'local' }, click());
    expect(r.engine.text).toBe(POLICY);
    expect(back.remote).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(r.profile, 'cloud.json'), 'utf8'))).toEqual({ version: 1, local: {} });
    await expect(r.cloud.useRole({ role: 'coder', use: 'local' }, click())).rejects.toMatchObject({ code: 'no_local' });
  });

  it('a role setup did not make is added, and removed again on the way back', async () => {
    const r = rig();
    r.engine.text = POLICY.replace('coder = "qwen2.5-coder:7b-instruct-q4_K_M"\n', '');
    const before = r.engine.text;
    await r.cloud.setKey('anthropic', KEY);
    await r.cloud.useRole({ role: 'coder', use: 'claude-haiku-5-5' }, click());
    expect(r.engine.text).toContain(cloudRoleLine('coder', 'claude-haiku-5-5'));
    await r.cloud.useRole({ role: 'coder', use: 'local' }, click());
    expect(r.engine.text).toBe(before);
  });

  it('a key in use is not removed until its roles are back on this computer', async () => {
    const r = rig();
    await r.cloud.setKey('anthropic', KEY);
    await r.cloud.useRole({ role: 'default', use: 'claude-opus-5-5' }, click());
    await expect(r.cloud.removeKey('anthropic')).rejects.toMatchObject({ code: 'in_use', message: expect.stringContaining('default') });
    await r.cloud.useRole({ role: 'default', use: 'local' }, click());
    expect((await r.cloud.removeKey('anthropic')).keys.anthropic).toBe(false);
    expect(r.restarts()).toBe(2);
  });
});

describe('the IPC handlers', () => {
  const sender: SenderLike = { id: 3, send: () => undefined, isDestroyed: () => false, once: () => undefined };
  const context: InvokeContext = { sender };

  it('switch a role only right after a click or key press', async () => {
    const r = rig();
    await r.cloud.setKey('anthropic', KEY);
    let now = 1000;
    const presence = new PresenceGate({ now: () => now });
    const warnings: string[] = [];
    const handlers = cloudHandlers(r.cloud, presence, { warn: (_, message) => warnings.push(message) });
    const refused = await handlers.cloudUseRole(context, { role: 'coder', use: 'claude-opus-5-5' });
    expect(refused).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(warnings[0]).toMatch(/refused to switch role coder/);
    presence.noteInput(sender.id, { type: 'mouseUp', button: 'left' });
    now += 10;
    expect(await handlers.cloudUseRole(context, { role: 'coder', use: 'claude-opus-5-5' })).toMatchObject({ ok: true, value: { remote: ['coder'] } });
    expect(await handlers.cloudSetKey(context, { provider: 'anthropic', key: 'x y' })).toMatchObject({ ok: false, error: { code: 'bad_key' } });
  });
});
