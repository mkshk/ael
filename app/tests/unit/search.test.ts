// Web search for workflows (main/search.ts): keys stay in the key store and reach only the engine's
// environment; choosing a provider is one policy change ([web.search] and one web.search grant).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EngineRequestError } from '../../src/main/engine/client';
import type { KeyStore } from '../../src/main/cloud/cloud';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import { grantLine, isPrivateAddress, SearchError, SearchManager, searchHandlers, searchSection, searxngAddress, withGrant } from '../../src/main/search';
import { SEARCH_ENDPOINTS, SEARCH_KEY_ENV, type SearchInfo } from '../../src/shared/search';

const KEY = 'BSA-test-key-0123456789';

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["~/notes"]  # my notes
"web.fetch" = ["*"]

[approvals]
effects = ["irreversible"]
`;

/** The engine's policy, with [web.search] and the web.search grant read back from the text. */
class FakeEngine {
  text = POLICY;
  readonly puts: string[] = [];

  view() {
    const table = /\n\[web\.search\]\n([\s\S]*?)(?:\n\[|$)/.exec(this.text)?.[1] ?? null;
    const provider = table ? (/provider = "([^"]+)"/.exec(table)?.[1] ?? null) : null;
    const url = table ? (/url = "([^"]+)"/.exec(table)?.[1] ?? null) : null;
    const grants = JSON.parse(/^"web\.search" = (\[.*?\])/m.exec(this.text)?.[1] ?? '[]') as string[];
    if (!provider) return { search: null, search_grants: grants, search_granted: false };
    const endpoint = provider === 'searxng' ? `${url}/search` : SEARCH_ENDPOINTS[provider as 'brave' | 'mojeek'];
    return { search: { provider, url, endpoint }, search_grants: grants, search_granted: grants.includes(endpoint) || grants.includes('*') };
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    if (method === 'GET' && url === '/v1/policy') return { text: this.text, web: this.view() };
    if (method === 'PUT' && url === '/v1/policy') {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      this.text = (options.body as { text: string }).text;
      this.puts.push(this.text);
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

function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

function rig(lookup: (host: string) => Promise<string[]> = async () => ['93.184.215.14']) {
  const engine = new FakeEngine();
  const keys = new MemoryKeys();
  const logs: string[] = [];
  const emitted: SearchInfo[] = [];
  let restarts = 0;
  const search = new SearchManager({
    client: engine,
    keys,
    restartEngine: async () => {
      restarts += 1;
    },
    log: { info: (_a, m) => logs.push(m), warn: (_a, m) => logs.push(m) },
    emit: (info) => emitted.push(info),
    lookup,
  });
  return { engine, keys, search, logs, emitted, restarts: () => restarts };
}

describe('the policy edits', () => {
  it('writes the [web.search] table for each provider', () => {
    expect(searchSection({ provider: 'brave' })).toContain('[web.search]\nprovider = "brave"\n');
    expect(searchSection({ provider: 'searxng', url: 'x' }, 'https://s.example.org')).toContain('provider = "searxng"\nurl = "https://s.example.org"\n');
  });

  it('adds, replaces and removes the web.search grant in [permissions], and nothing else', () => {
    const line = grantLine(SEARCH_ENDPOINTS.brave);
    const added = withGrant(POLICY, line);
    expect(added).toBe(POLICY.replace('"web.fetch" = ["*"]\n', `"web.fetch" = ["*"]\n${line}\n`));
    const replaced = withGrant(added, grantLine(SEARCH_ENDPOINTS.mojeek));
    expect(replaced).toContain('"web.search" = ["https://api.mojeek.com/search"]');
    expect(replaced).not.toContain('api.search.brave.com');
    expect(withGrant(replaced, null)).toBe(POLICY);
    expect(withGrant(POLICY, null)).toBe(POLICY);
  });

  it('starts a [permissions] table when the policy has none', () => {
    const line = grantLine(SEARCH_ENDPOINTS.brave);
    expect(withGrant('[approvals]\neffects = []\n', line)).toBe(`[permissions]\n${line}\n\n[approvals]\neffects = []\n`);
    expect(withGrant('# empty\n', line)).toBe(`# empty\n\n[permissions]\n${line}\n`);
  });

  it('leaves a grant written over several lines to the person', () => {
    const policy = '[permissions]\n"web.search" = [\n  "api.mojeek.com",\n]\n';
    expect(() => withGrant(policy, grantLine(SEARCH_ENDPOINTS.brave))).toThrow(SearchError);
  });

  it('keeps a SearXNG address plain: http(s), no credentials, query or trailing slash', () => {
    expect(searxngAddress(' https://Search.Example.org/searx/ ')).toBe('https://search.example.org/searx');
    expect(searxngAddress('http://localhost:8888')).toBe('http://localhost:8888');
    for (const bad of ['search.example.org', 'ftp://s.example.org', 'https://u:p@s.example.org', 'https://s.example.org/?q=1', 'https://s.example.org/#x']) {
      expect(() => searxngAddress(bad)).toThrow(SearchError);
    }
  });

  it('knows private and loopback addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.9', '::1', 'fd00::1', '::ffff:192.168.0.2', '[::1]']) expect(isPrivateAddress(a)).toBe(true);
    for (const a of ['8.8.8.8', '172.32.0.1', '2001:4860::8888', 'example.org']) expect(isPrivateAddress(a)).toBe(false);
  });

  it('uses the same endpoints and key variables as the engine', () => {
    const engine = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'engine', 'src', 'ael', 'search.py'), 'utf8');
    for (const p of ['brave', 'mojeek'] as const) {
      expect(engine).toContain(`"${SEARCH_ENDPOINTS[p]}", "${SEARCH_KEY_ENV[p]}"`);
    }
  });
});

describe('SearchManager', () => {
  it('saves a key for the engine only, and restarts the engine with it', async () => {
    const { search, keys, logs, emitted, restarts } = rig();
    expect(search.engineKeys()).toEqual({});
    const info = await search.setKey('brave', `  ${KEY}\n`);
    expect(keys.get('brave')).toBe(KEY);
    expect(search.engineKeys()).toEqual({ AEL_KEY_BRAVE: KEY });
    expect(info).toMatchObject({ keys: { brave: true, mojeek: false }, provider: null, granted: false });
    expect(restarts()).toBe(1);
    expect(emitted).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(KEY);
    await expect(search.setKey('mojeek', 'two words')).rejects.toMatchObject({ code: 'bad_key' });
  });

  it('chooses Brave with one policy change: the table and a grant for its endpoint alone', async () => {
    const { search, engine } = rig();
    await expect(search.use({ provider: 'brave' }, click())).rejects.toMatchObject({ code: 'no_key' });
    expect(engine.puts).toHaveLength(0);
    await search.setKey('brave', KEY);
    const info = await search.use({ provider: 'brave' }, click());
    expect(info).toMatchObject({ provider: 'brave', endpoint: SEARCH_ENDPOINTS.brave, granted: true });
    expect(engine.puts).toHaveLength(1);
    expect(engine.text).toContain(`"web.search" = ["${SEARCH_ENDPOINTS.brave}"]`);
    expect(engine.text).toContain('[web.search]\nprovider = "brave"\n');
    expect(engine.text).not.toContain(KEY);
    await expect(search.removeKey('brave')).rejects.toMatchObject({ code: 'in_use' });
    const off = await search.use({ provider: 'none' }, click());
    expect(off).toMatchObject({ provider: null, granted: false });
    expect(engine.text).toBe(POLICY);
    await search.removeKey('brave');
    expect(search.engineKeys()).toEqual({});
  });

  it('chooses your SearXNG: https anywhere, plain http only on this machine or a private network', async () => {
    const { search, engine } = rig(async (host) => (host === 'searx.lan' ? ['192.168.1.20'] : ['93.184.215.14']));
    const info = await search.use({ provider: 'searxng', url: 'https://search.example.org/' }, click());
    expect(info).toMatchObject({ provider: 'searxng', url: 'https://search.example.org', endpoint: 'https://search.example.org/search', granted: true });
    await search.use({ provider: 'searxng', url: 'http://searx.lan:8080' }, click());
    expect(engine.text).toContain('"web.search" = ["http://searx.lan:8080/search"]');
    expect((engine.text.match(/\[web\.search\]/g) ?? []).length).toBe(1);
    await search.use({ provider: 'searxng', url: 'http://127.0.0.1:8888' }, click());
    await expect(search.use({ provider: 'searxng', url: 'http://search.example.org' }, click())).rejects.toMatchObject({ code: 'bad_url' });
    expect(engine.puts).toHaveLength(3);
  });

  it('reports a policy that names a provider without the grant for it', async () => {
    const { search, engine } = rig();
    engine.text = `${POLICY}\n[web.search]\nprovider = "mojeek"\n`;
    expect(await search.info()).toMatchObject({ provider: 'mojeek', granted: false });
  });

  it('needs a click for the policy change, through the IPC handler', async () => {
    const { search, engine } = rig();
    const presence = new PresenceGate();
    const warnings: string[] = [];
    const handlers = searchHandlers(search, presence, { warn: (_a, m) => warnings.push(m) });
    const sender: SenderLike = { id: 7 } as SenderLike;
    const context = { sender } as InvokeContext;
    expect(await handlers.searchUse(context, { provider: 'searxng', url: 'https://s.example.org' })).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(engine.puts).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    presence.noteInput(7, { type: 'mouseUp', button: 'left' });
    expect(await handlers.searchUse(context, { provider: 'searxng', url: 'https://s.example.org' })).toMatchObject({ ok: true, value: { provider: 'searxng' } });
  });
});
