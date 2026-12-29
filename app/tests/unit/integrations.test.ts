// Settings → API keys and MCP servers (main/integrations/manager.ts): keys as [keys.<name>] tables with
// the value only in the key store and the engine's environment; servers as [mcp.servers.<name>] tables
// with their grant, in one policy change with the presence token; AEL's list; signing in with OAuth and
// answering the engine's token jobs.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountsManager } from '../../src/main/accounts/manager';
import type { KeyStore } from '../../src/main/cloud/cloud';
import { EngineRequestError } from '../../src/main/engine/client';
import {
  checkKeyUrls,
  checkServerUrl,
  integrationsHandlers,
  IntegrationsManager,
  keyEnv,
  keyTable,
  NODE_PROGRAM,
  serverGrantLine,
  serverTable,
  withApiKeys,
  type IntegrationsDeps,
} from '../../src/main/integrations/manager';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import type { IntegrationsInfo } from '../../src/shared/integrations';
import { ApiKeySaveSchema } from '../../src/shared/integrations';
import { FakeAs } from './fixtures/fake-as';
import { NOTES_SERVER } from './fixtures/tgz';
import { tempDir } from './setup/helpers';

// AEL's list, with one more local server whose packages these tests can serve.
vi.mock('../../src/main/integrations/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/integrations/catalog')>();
  const { NOTES_SERVER: notes } = await import('./fixtures/tgz');
  const catalog = { ...actual.MCP_CATALOG, servers: [...actual.MCP_CATALOG.servers, notes.entry] };
  return { ...actual, MCP_CATALOG: catalog, catalogEntry: (id: string) => catalog.servers.find((s) => s.id === id) };
});

const SECRET = 'test-key-0123456789abcdef';

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["~/notes"]  # my notes
"web.fetch" = ["*"]

[approvals]
effects = ["irreversible"]
`;

type Value = string | boolean | string[] | Record<string, string>;

/** Enough TOML for the tables these tests write. */
function parsePolicy(text: string): Record<string, Record<string, Value>> {
  const tables: Record<string, Record<string, Value>> = { '': {} };
  let current = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      current = header[1]!;
      tables[current] ??= {};
      continue;
    }
    const kv = /^("[^"]+"|[A-Za-z0-9_]+)\s*=\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*"|true|false|\{[^}]*\})/.exec(line);
    if (!kv) continue;
    const value = kv[2]!;
    let parsed: Value;
    if (value.startsWith('{')) {
      parsed = {};
      for (const m of value.matchAll(/("[^"]*"|[A-Za-z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*")/g)) parsed[m[1]!.replace(/"/g, '')] = JSON.parse(m[2]!) as string;
    } else parsed = JSON.parse(value) as Value;
    tables[current]![kv[1]!.replace(/"/g, '')] = parsed;
  }
  return tables;
}

class FakeEngine {
  text = POLICY;
  readonly calls: { method: string; url: string; body?: unknown; presence: boolean }[] = [];
  readonly tools = new Map<string, { synced: string; tools: { capability: string; tool: string; effect: string; description: string }[] }>();
  broken = false;
  /** Keys handed to the running engine (PUT /v1/keys); false: an engine from before M13, which answers 404. */
  takesKeys = true;
  readonly live = new Map<string, string>();

  integrations() {
    const tables = parsePolicy(this.text);
    const grants = (tables.permissions ?? {}) as Record<string, string[]>;
    const keys: Record<string, unknown> = {};
    const mcp: Record<string, unknown> = {};
    for (const [header, t] of Object.entries(tables)) {
      if (header.startsWith('keys.')) {
        const name = header.slice(5);
        const h = (t.header as string | undefined) ?? 'Authorization';
        keys[name] = { name, urls: t.urls, header: h, prefix: (t.prefix as string | undefined) ?? (h === 'Authorization' ? 'Bearer ' : ''), env: (t.env as string | undefined) ?? null };
      }
      if (header.startsWith('mcp.servers.')) {
        const name = header.slice(12);
        const url = t.url as string | undefined;
        mcp[name] = {
          name,
          transport: t.command ? 'stdio' : 'http',
          where: url ? new URL(url).host : 'a program on this computer',
          remote: !!url && !url.startsWith('http://127.0.0.1'),
          command: t.command ?? [],
          url: url ?? null,
          env: t.env ?? {},
          key: t.key ?? null,
          oauth: t.oauth === true,
          trust_annotations: t.trust_annotations === true,
          effects: t.effects ?? {},
          timeout_ms: t.timeout ? parseInt(t.timeout as string, 10) * 1000 : 60_000,
          grants: grants[`mcp.${name}`] ?? [],
        };
      }
    }
    return { keys, mcp, triggers: [], webhook_port: 47100 };
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, url, body: options.body, presence: options.presence instanceof PresenceGrant });
    if (this.broken) throw new Error('the engine is not running');
    const needsPresence = (): void => {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
    };
    if (method === 'GET' && url === '/v1/policy') return { text: this.text, integrations: this.integrations() };
    if (method === 'GET' && url === '/v1/mcp') return { servers: Object.keys(this.integrations().mcp).map((name) => ({ name, synced: this.tools.get(name)?.synced ?? null, tools: this.tools.get(name)?.tools ?? [] })) };
    if (method === 'PUT' && url === '/v1/policy') {
      needsPresence();
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    const sync = /^\/v1\/mcp\/([a-z0-9_]+)\/sync$/.exec(url);
    if (method === 'POST' && sync) {
      needsPresence();
      this.tools.set(sync[1]!, { synced: '2026-12-25T10:00:00Z', tools: [{ capability: `mcp.${sync[1]}.search`, tool: 'search', effect: 'read', description: 'Searches' }] });
      return { synced: true };
    }
    if (method === 'POST' && /^\/v1\/mcp\/[a-z0-9_]+\/check$/.test(url)) {
      return { name: 'docs', era: '2025-06-18', version: '2025-06-18', server: { name: 'Docs', version: '1.0', extra: 'x' }, synced: null, tools: [{ tool: 'search', status: 'new', schema: {} }], excluded: { bad_tool: 'its annotations break the rules' }, drift: true };
    }
    if (method === 'POST' && (url === '/v1/accounts/forget' || url.startsWith('/v1/accounts/jobs/'))) return { ok: true };
    const key = /^\/v1\/keys\/([a-z0-9_]+)$/.exec(url);
    if (key && (method === 'PUT' || method === 'DELETE')) {
      if (!this.takesKeys) throw new EngineRequestError('not_found', 'no such route', 404);
      needsPresence();
      if (method === 'PUT') this.live.set(key[1]!, (options.body as { value: string }).value);
      else this.live.delete(key[1]!);
      return { name: key[1], set: method === 'PUT' };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
}

class MemoryKeys implements KeyStore {
  readonly values = new Map<string, string>();
  get protected(): boolean {
    return true;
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

/** fetch for loopback only: nothing in these tests may reach the network, the npm registry included. */
function loopbackFetch(registry: Record<string, Buffer> = {}): IntegrationsDeps['fetch'] {
  return (async (url: string, init: RequestInit) => {
    const bytes = registry[url];
    if (bytes) return { status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), json: async () => ({}), text: async () => '', headers: new Headers() };
    if (!url.startsWith('http://127.0.0.1:')) throw new Error(`no network in tests: ${url}`);
    return fetch(url, init);
  }) as unknown as IntegrationsDeps['fetch'];
}

const servers: FakeAs[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function rig(registry: Record<string, Buffer> = {}) {
  const engine = new FakeEngine();
  const keys = new MemoryKeys();
  const logs: string[] = [];
  const emitted: IntegrationsInfo[] = [];
  const opened: string[] = [];
  let restarts = 0;
  let now = 1_000_000;
  const mcpDir = tempDir('ael-mcp-');
  const deps: IntegrationsDeps = {
    client: engine,
    keys,
    restartEngine: async () => {
      restarts += 1;
    },
    log: { info: (a, m) => logs.push(`${a}: ${m}`), warn: (a, m) => logs.push(`${a}: ${m}`) },
    emit: (info) => emitted.push(info),
    openExternal: async (url) => {
      opened.push(url);
    },
    chooseFolder: async () => null,
    fetch: loopbackFetch(registry),
    mcpDir,
    now: () => now,
  };
  const manager = new IntegrationsManager(deps);
  return { engine, keys, logs, emitted, opened, manager, deps, mcpDir, restarts: () => restarts, advance: (ms: number) => (now += ms) };
}

describe('the policy text', () => {
  it('names the engine’s variable for a key, and passes only the keys Settings saved', () => {
    expect(keyEnv('search-api')).toBe('AEL_APIKEY_SEARCH_API');
    expect(withApiKeys({ PATH: '/bin', AEL_APIKEY_OLD: 'leaked' }, { AEL_APIKEY_NEW: 'v' })).toEqual({ PATH: '/bin', AEL_APIKEY_NEW: 'v' });
  });

  it('takes key addresses that name a site', () => {
    expect(checkKeyUrls([' https://api.example.com/v1 ', '*.example.com'])).toEqual(['https://api.example.com/v1', '*.example.com']);
    for (const bad of ['*', '*.com', 'ftp://x.example.com', '', 'https://', 'exa mple.com']) expect(() => checkKeyUrls([bad]), bad).toThrow();
  });

  it('writes a key table without the key, with header and prefix only when not the default', () => {
    expect(keyTable({ name: 'search', urls: ['https://api.example.com'] })).toBe(
      '# Settings → API keys. The key itself is not in this file: AEL keeps it encrypted with the OS keychain.\n[keys.search]\nurls = ["https://api.example.com"]\n',
    );
    expect(keyTable({ name: 'x', urls: ['a.example.com'], header: 'X-Api-Key' })).toContain('header = "X-Api-Key"\nprefix = ""\n');
    expect(keyTable({ name: 'x', urls: ['a.example.com'], prefix: 'Token ' })).toContain('prefix = "Token "\n');
  });

  it('takes server addresses over https, or plain http to this computer', () => {
    expect(checkServerUrl(' https://mcp.example.com/mcp ')).toBe('https://mcp.example.com/mcp');
    expect(checkServerUrl('http://127.0.0.1:8080/mcp')).toBe('http://127.0.0.1:8080/mcp');
    for (const bad of ['http://mcp.example.com/mcp', 'https://u:p@mcp.example.com', 'https://mcp.example.com/#x', 'mcp.example.com']) expect(() => checkServerUrl(bad), bad).toThrow();
  });

  it('writes a server table and its grant', () => {
    expect(serverTable({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', auth: 'key', key: 'docs', trustAnnotations: false, timeoutS: 30 }, { effects: { search: 'read', 'a b': 'write' } })).toBe(
      [
        '# Settings → MCP servers. No secret is in this file.',
        '[mcp.servers.docs]',
        'url = "https://mcp.example.com/mcp"',
        'key = "docs"',
        'timeout = "30s"',
        'effects = { "a b" = "write", "search" = "read" }',
        '',
      ].join('\n'),
    );
    expect(serverTable({ name: 'fs', transport: 'stdio', command: [NODE_PROGRAM, '/a b/index.js', '/f'], auth: 'none', trustAnnotations: true }, { env: { X: 'y' }, from: 'Files' })).toBe(
      ['# Settings → MCP servers: Files, from AEL\'s list.', '[mcp.servers.fs]', 'command = ["ael-node", "/a b/index.js", "/f"]', 'env = { X = "y" }', 'trust_annotations = true', ''].join('\n'),
    );
    expect(serverGrantLine('docs')).toBe('"mcp.docs" = ["*"]  # Settings → MCP servers: workflows may use this server\'s tools');
  });
});

describe('API keys', () => {
  it('keeps the value in the key store, hands it to the running engine, and never shows it', async () => {
    const r = rig();
    await expect(r.manager.saveKey({ name: 'search', urls: ['https://api.example.com'] }, click())).rejects.toMatchObject({ code: 'no_key' });
    const info = await r.manager.saveKey({ name: 'search', urls: ['https://api.example.com'], secret: ` ${SECRET} ` }, click());
    expect(r.keys.get('apikey:search')).toBe(SECRET);
    expect(r.engine.live.get('search')).toBe(SECRET);
    expect(r.restarts()).toBe(0);
    const order = r.engine.calls.filter((c) => c.method === 'PUT').map((c) => c.url);
    expect(order).toEqual(['/v1/policy', '/v1/keys/search']); // the policy names where it may go first
    expect(r.engine.calls.filter((c) => c.method === 'PUT').every((c) => c.presence)).toBe(true);
    expect(r.manager.engineKeys()).toEqual({ AEL_APIKEY_SEARCH: SECRET });
    expect(info.keys).toEqual([{ name: 'search', urls: ['https://api.example.com'], header: 'Authorization', prefix: 'Bearer ', env: null, set: true, usedBy: [] }]);
    expect(r.engine.text).toContain('[keys.search]');
    for (const seen of [r.engine.text, JSON.stringify(info), JSON.stringify(r.emitted), r.logs.join('\n')]) expect(seen).not.toContain(SECRET);
    // Changing where it may go keeps the value and sends it nowhere again.
    await r.manager.saveKey({ name: 'search', urls: ['https://api2.example.com'] }, click());
    expect(r.engine.calls.filter((c) => c.url === '/v1/keys/search')).toHaveLength(1);
    expect(parsePolicy(r.engine.text)['keys.search']).toEqual({ urls: ['https://api2.example.com'] });
  });

  it('names the variable a command may get the key in, and keeps it when a card saves the key again (decision 0026, item 4)', async () => {
    const r = rig();
    const info = await r.manager.saveKey({ name: 'github', urls: ['https://api.github.com'], env: 'GITHUB_TOKEN', secret: SECRET }, click());
    expect(parsePolicy(r.engine.text)['keys.github']).toEqual({ urls: ['https://api.github.com'], env: 'GITHUB_TOKEN' });
    expect(info.keys[0]?.env).toBe('GITHUB_TOKEN');
    await r.manager.saveCardKey({ name: 'github', urls: ['https://uploads.github.com'], secret: 'other' }, click());
    expect(parsePolicy(r.engine.text)['keys.github']).toMatchObject({ env: 'GITHUB_TOKEN' });
    for (const bad of ['PATH', 'LD_PRELOAD', 'AEL_APIKEY_GITHUB', 'github_token', 'A B', 'NODE_OPTIONS']) {
      expect(ApiKeySaveSchema.safeParse({ name: 'github', urls: ['https://api.github.com'], env: bad }).success, bad).toBe(false);
    }
  });

  it('restarts an engine that cannot take a key while it runs', async () => {
    const r = rig();
    r.engine.takesKeys = false;
    await r.manager.saveKey({ name: 'search', urls: ['https://api.example.com'], secret: SECRET }, click());
    expect(r.restarts()).toBe(1);
    await r.manager.removeKey('search', click());
    expect(r.restarts()).toBe(2);
  });

  it('saves a credential card’s key with the card’s URLs added, and hands it over at once', async () => {
    const r = rig();
    await r.manager.saveKey({ name: 'github', urls: ['https://api.github.com/user'], header: 'X-Token', prefix: '', secret: 'old' }, click());
    await r.manager.saveCardKey({ name: 'github', urls: ['https://api.github.com/user/repos', 'https://api.github.com/user'], secret: SECRET }, click());
    expect(parsePolicy(r.engine.text)['keys.github']).toEqual({ urls: ['https://api.github.com/user', 'https://api.github.com/user/repos'], header: 'X-Token', prefix: '' });
    expect(r.keys.get('apikey:github')).toBe(SECRET);
    expect(r.engine.live.get('github')).toBe(SECRET);
    await r.manager.saveCardKey({ name: 'fresh', urls: ['https://api.example.org/v1'], secret: SECRET }, click());
    expect(parsePolicy(r.engine.text)['keys.fresh']).toEqual({ urls: ['https://api.example.org/v1'] });
    expect(r.restarts()).toBe(0);
  });

  it('removes a key unless a server signs in with it', async () => {
    const r = rig();
    await r.manager.saveServer({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', auth: 'key', key: 'docs', secret: SECRET, trustAnnotations: false }, click());
    await expect(r.manager.removeKey('docs', click())).rejects.toMatchObject({ code: 'in_use' });
    await r.manager.removeServer('docs', click());
    const info = await r.manager.removeKey('docs', click());
    expect(info.keys).toEqual([]);
    expect(r.keys.get('apikey:docs')).toBeNull();
    expect(r.engine.text).toBe(POLICY);
    expect(r.engine.live.has('docs')).toBe(false);
    expect(r.restarts()).toBe(0);
  });
});

describe('MCP servers', () => {
  it('adds a server that signs in with a new key: the key table, the server table and its grant in one change', async () => {
    const r = rig();
    const info = await r.manager.saveServer({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', auth: 'key', key: 'docs', secret: SECRET, trustAnnotations: false }, click());
    expect(r.engine.calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual(['/v1/policy', '/v1/keys/docs']); // one policy change
    const tables = parsePolicy(r.engine.text);
    expect(tables['keys.docs']).toEqual({ urls: ['https://mcp.example.com'] });
    expect(tables['mcp.servers.docs']).toEqual({ url: 'https://mcp.example.com/mcp', key: 'docs' });
    expect(tables.permissions?.['mcp.docs']).toEqual(['*']);
    expect(r.keys.get('apikey:docs')).toBe(SECRET);
    expect(r.engine.live.get('docs')).toBe(SECRET);
    expect(r.restarts()).toBe(0);
    expect(info.servers[0]).toMatchObject({ name: 'docs', auth: 'key', key: 'docs', granted: true, remote: true, catalog: null });
    expect(info.keys[0]?.usedBy).toEqual(['docs']);
    expect(r.engine.text).not.toContain(SECRET);
  });

  it('refuses what the engine would refuse', async () => {
    const r = rig();
    await expect(r.manager.saveServer({ name: 'x', transport: 'stdio', command: ['node', 's.js'], auth: 'key', key: 'k', trustAnnotations: false }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.saveServer({ name: 'x', transport: 'stdio', command: [' '], auth: 'none', trustAnnotations: false }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.saveServer({ name: 'x', transport: 'http', url: 'http://mcp.example.com', auth: 'none', trustAnnotations: false }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.saveServer({ name: 'x', transport: 'http', url: 'https://mcp.example.com', auth: 'key', key: 'new', trustAnnotations: false }, click())).rejects.toMatchObject({ code: 'no_key' });
    expect(r.engine.text).toBe(POLICY);
  });

  it('writes the person’s classification of the tools, then syncs with the same click', async () => {
    const r = rig();
    await r.manager.saveServer({ name: 'docs', transport: 'stdio', command: ['node', '/srv/s.js'], auth: 'none', trustAnnotations: false }, click());
    const info = await r.manager.setEffects('docs', { search: 'read', publish: 'irreversible' }, click());
    expect(parsePolicy(r.engine.text)['mcp.servers.docs']?.effects).toEqual({ publish: 'irreversible', search: 'read' });
    const last = r.engine.calls.slice(-4).map((c) => `${c.method} ${c.url} ${c.presence}`);
    expect(last).toContain('POST /v1/mcp/docs/sync true');
    expect(info.servers[0]?.tools).toEqual([{ capability: 'mcp.docs.search', tool: 'search', effect: 'read', description: 'Searches' }]);
    expect(info.servers[0]?.synced).toBe('2026-12-25T10:00:00Z');
    await expect(r.manager.setEffects('nope', {}, click())).rejects.toMatchObject({ code: 'not_found' });
    expect(await r.manager.check('docs')).toEqual({
      name: 'docs',
      era: '2025-06-18',
      version: '2025-06-18',
      server: { name: 'Docs', version: '1.0' },
      synced: null,
      tools: [{ tool: 'search', status: 'new' }],
      excluded: [{ tool: 'bad_tool', reason: 'its annotations break the rules' }],
      drift: true,
    });
  });

  it('removes a server, its grant and its sign-in', async () => {
    const r = rig();
    await r.manager.saveServer({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', auth: 'oauth', clientId: 'my-client', trustAnnotations: false }, click());
    expect(JSON.parse(r.keys.get('mcp-own:docs')!)).toEqual({ clientId: 'my-client' });
    r.keys.set('mcp:docs', '{}');
    await r.manager.removeServer('docs', click());
    expect(r.engine.text).toBe(POLICY);
    expect(r.keys.names()).toEqual([]);
    expect(r.engine.calls).toContainEqual(expect.objectContaining({ url: '/v1/accounts/forget', body: { mcp: 'docs' } }));
    await expect(r.manager.removeServer('docs', click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('says what is wrong when the policy cannot be read', async () => {
    const r = rig();
    r.engine.broken = true;
    expect(await r.manager.info()).toMatchObject({ servers: [], keys: [], problem: 'the engine is not running' });
    expect((await r.manager.info()).catalog.length).toBeGreaterThan(5);
  });
});

describe('AEL’s list', () => {
  it('adds a remote server in one step and shows it as added', async () => {
    const r = rig();
    const info = await r.manager.addFromCatalog({ id: 'deepwiki', name: 'deepwiki' }, click());
    expect(parsePolicy(r.engine.text)['mcp.servers.deepwiki']).toEqual({ url: 'https://mcp.deepwiki.com/mcp' });
    expect(r.engine.text).toContain("# Settings → MCP servers: DeepWiki, from AEL's list.");
    expect(info.servers[0]).toMatchObject({ catalog: 'deepwiki', installed: null });
    expect(info.catalog.find((c) => c.id === 'deepwiki')?.added).toBe('deepwiki');
    await expect(r.manager.addFromCatalog({ id: 'deepwiki', name: 'deepwiki' }, click())).rejects.toMatchObject({ code: 'exists' });
    await expect(r.manager.addFromCatalog({ id: 'nope', name: 'nope' }, click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('adds a server that signs in with a key under a key of its own name', async () => {
    const r = rig();
    await expect(r.manager.addFromCatalog({ id: 'github', name: 'github' }, click())).rejects.toMatchObject({ code: 'no_key' });
    const info = await r.manager.addFromCatalog({ id: 'github', name: 'github', secret: SECRET }, click());
    expect(info.servers[0]).toMatchObject({ auth: 'key', key: 'github' });
    expect(r.keys.get('apikey:github')).toBe(SECRET);
  });

  it('installs a local server into its own folder and runs it on the app’s Node.js', async () => {
    const r = rig(NOTES_SERVER.tarballs);
    const folder = tempDir('ael-notes-');
    await expect(r.manager.addFromCatalog({ id: 'notes_test', name: 'notes' }, click())).rejects.toMatchObject({ code: 'bad_request' });
    const info = await r.manager.addFromCatalog({ id: 'notes_test', name: 'notes', folder }, click());
    const dir = path.join(r.mcpDir, 'notes');
    const program = path.join(dir, 'node_modules', '@test', 'notes-server', 'dist', 'index.js');
    expect(fs.existsSync(program)).toBe(true);
    expect(parsePolicy(r.engine.text)['mcp.servers.notes']).toEqual({ command: [NODE_PROGRAM, program, '--root', folder], env: { NOTES_FILE: `${dir}/notes.jsonl` } });
    expect(info.servers[0]).toMatchObject({ name: 'notes', catalog: 'notes_test', installed: true, transport: 'stdio' });
    expect(r.emitted.some((e) => e.busy === 'notes')).toBe(true);
    expect(info.busy).toBeNull();
    // Removing it takes the packages and keeps the files the server wrote.
    fs.writeFileSync(path.join(dir, 'notes.jsonl'), 'kept');
    await r.manager.removeServer('notes', click());
    expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8')).toBe('kept');
  });

  it('adds nothing when a package does not match the list', async () => {
    const tampered = { ...NOTES_SERVER.tarballs };
    const first = Object.keys(tampered)[0]!;
    tampered[first] = Buffer.concat([tampered[first]!, Buffer.from('x')]);
    const r = rig(tampered);
    await expect(r.manager.addFromCatalog({ id: 'notes_test', name: 'notes', folder: tempDir('ael-notes-') }, click())).rejects.toMatchObject({ code: 'install', message: expect.stringContaining('integrity') });
    expect(r.engine.text).toBe(POLICY);
    expect(fs.existsSync(path.join(r.mcpDir, 'notes', 'node_modules'))).toBe(false);
  });
});

describe('signing in to an MCP server', () => {
  async function signedIn(options: ConstructorParameters<typeof FakeAs>[0] = {}) {
    const as = await new FakeAs({ iss: true, scope: 'read', ...options }).start();
    servers.push(as);
    const r = rig();
    // The "browser": asks the authorization server, which sends it straight back to AEL's loopback address.
    r.deps.openExternal = async (url) => {
      r.opened.push(url);
      const answer = await fetch(url, { redirect: 'manual' });
      const back = answer.headers.get('location');
      if (back) await fetch(back);
    };
    await r.manager.saveServer({ name: 'tracker', transport: 'http', url: `${as.base}/mcp`, auth: 'oauth', trustAnnotations: false }, click());
    const info = await r.manager.signIn('tracker');
    return { as, r, info };
  }

  it('discovers, registers, signs in with PKCE and keeps the tokens in the key store only', async () => {
    const { as, r, info } = await signedIn();
    expect(info.servers[0]).toMatchObject({ name: 'tracker', auth: 'oauth', signedIn: true, needsSignIn: false });
    const saved = JSON.parse(r.keys.get('mcp:tracker')!);
    expect(saved).toMatchObject({ url: `${as.base}/mcp`, resource: `${as.base}/mcp`, issuer: as.base, clientId: 'dcr-1', how: 'dcr', refreshToken: 'rt-1', accessToken: 'at-1', scopes: ['read'] });
    const opened = new URL(r.opened[0]!);
    expect(opened.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(opened.searchParams.get('resource')).toBe(`${as.base}/mcp`);
    expect(r.engine.calls).toContainEqual(expect.objectContaining({ url: '/v1/accounts/forget', body: { mcp: 'tracker' } }));
    for (const seen of [r.engine.text, JSON.stringify(info), r.logs.join('\n')]) expect(seen).not.toMatch(/rt-1|at-1|code-1/);
  });

  it('refuses a code without the right iss', async () => {
    const as = await new FakeAs({ iss: 'wrong' }).start();
    servers.push(as);
    const r = rig();
    r.deps.openExternal = async (url) => {
      const back = (await fetch(url, { redirect: 'manual' })).headers.get('location');
      if (back) await fetch(back);
    };
    await r.manager.saveServer({ name: 'tracker', transport: 'http', url: `${as.base}/mcp`, auth: 'oauth', trustAnnotations: false }, click());
    await expect(r.manager.signIn('tracker')).rejects.toMatchObject({ code: 'sign_in', message: expect.stringContaining('iss') });
    expect(r.keys.get('mcp:tracker')).toBeNull();
    expect(as.issued).toBe(0);
  });

  it('answers the engine’s token jobs: the saved token, a refresh once at a time, and more scope on the next sign-in', async () => {
    const { as, r } = await signedIn();
    const accounts = new AccountsManager({
      client: r.engine as never,
      keys: r.keys,
      restartEngine: async () => {},
      log: { info: () => {}, warn: () => {} },
      emit: () => {},
      openExternal: async () => {},
      chooseFolder: async () => null,
      fetch: async () => ({ status: 500, json: async () => ({}) }),
      mcpToken: (job) => r.manager.tokenAnswer(job),
    });
    const answered = async (job: Record<string, unknown>) => {
      await accounts.answer({ id: 'job-00000001', op: 'token', kind: 'mcp', server: 'tracker', ...job } as never);
      return r.engine.calls.filter((c) => c.url === '/v1/accounts/jobs/job-00000001').at(-1)!.body;
    };
    expect(await answered({})).toEqual({ access_token: 'at-1', expires_in: 3600 });
    const tokenCalls = () => as.seen.filter((s) => s.path === '/token').length;
    const before = tokenCalls();
    const [a, b] = await Promise.all([r.manager.accessToken('tracker', true), r.manager.accessToken('tracker', true)]);
    expect(a.token).toBe('at-2');
    expect(b.token).toBe('at-2');
    expect(tokenCalls()).toBe(before + 1);
    expect(JSON.parse(r.keys.get('mcp:tracker')!).refreshToken).toBe('rt-2');

    expect(await answered({ scope: 'read write' })).toMatchObject({ error: { code: 'refused', message: expect.stringContaining('more access') } });
    expect((await r.manager.info()).servers[0]).toMatchObject({ signedIn: true, needsSignIn: true });
    await r.manager.signIn('tracker');
    expect(new URL(r.opened.at(-1)!).searchParams.get('scope')).toBe('read write');

    // A refused refresh token is dropped: Settings shows the server as signed out.
    r.keys.set('mcp:tracker', JSON.stringify({ ...JSON.parse(r.keys.get('mcp:tracker')!), refreshToken: 'bad', accessToken: null, expiresAt: null }));
    expect(await answered({})).toMatchObject({ error: { code: 'refused', message: expect.stringContaining('sign in again') } });
    expect((await r.manager.info()).servers[0]?.signedIn).toBe(false);
    await r.manager.signOut('tracker');
    expect(await answered({})).toMatchObject({ error: { code: 'not_signed_in' } });
  });

  it('is not answered without the integrations manager', async () => {
    const r = rig();
    const accounts = new AccountsManager({
      client: r.engine as never,
      keys: r.keys,
      restartEngine: async () => {},
      log: { info: () => {}, warn: () => {} },
      emit: () => {},
      openExternal: async () => {},
      chooseFolder: async () => null,
      fetch: async () => ({ status: 500, json: async () => ({}) }),
    });
    await accounts.answer({ id: 'job-00000009', op: 'token', kind: 'mcp', server: 'tracker' } as never);
    expect(r.engine.calls.at(-1)?.body).toMatchObject({ error: { code: 'not_signed_in' } });
  });
});

describe('the handlers', () => {
  it('refuse every change, sync, install and sign-in without a click just before', async () => {
    const r = rig();
    const gate = new PresenceGate();
    const warnings: string[] = [];
    const h = integrationsHandlers(r.manager, gate, { warn: (_, m) => warnings.push(m) });
    const ctx = { sender: { id: 1 } as SenderLike } as InvokeContext;
    const results = [
      await h.apiKeySave(ctx, { name: 'k', urls: ['a.example.com'], secret: SECRET }),
      await h.apiKeyRemove(ctx, 'k'),
      await h.mcpSave(ctx, { name: 'docs', transport: 'stdio', command: ['node'], auth: 'none', trustAnnotations: false }),
      await h.mcpRemove(ctx, 'docs'),
      await h.mcpEffects(ctx, { name: 'docs', effects: {} }),
      await h.mcpSync(ctx, 'docs'),
      await h.mcpAddFromCatalog(ctx, { id: 'deepwiki', name: 'deepwiki' }),
      await h.mcpSignIn(ctx, 'docs'),
    ];
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(warnings).toHaveLength(8);
    expect(r.engine.text).toBe(POLICY);
    expect(r.keys.names()).toEqual([]);
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(await h.mcpAddFromCatalog(ctx, { id: 'deepwiki', name: 'deepwiki' })).toMatchObject({ ok: true });
  });
});
