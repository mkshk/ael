// The Packs screen's main process (main/packs/manager.ts): what a grant may hold, the [packs.<id>] table it
// writes with the presence token, signatures checked against the keys the person trusts, removing a pack and
// its grant, and the built-in packs' folder.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineRequestError } from '../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { builtInPacksDir } from '../../src/main/packs/builtin';
import { grantTable, hostOf, packsHandlers, PacksManager, requestKind, withoutGrant } from '../../src/main/packs/manager';
import { TrustedKeys } from '../../src/main/packs/trusted';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import type { PacksInfo } from '../../src/shared/packs';
import { tempDir } from './setup/helpers';

const FIXTURES = path.join(__dirname, 'fixtures', 'minisign');
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["~/notes"]

[accounts.work]
kind = "imap"
`;

const MANIFEST = JSON.stringify({ id: 'feeds', name: 'Feeds', version: '1.2.0' });

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const manifest = (overrides.manifest as string | undefined) ?? MANIFEST;
  return {
    id: 'feeds',
    name: 'Feeds',
    version: '1.2.0',
    summary: 'Reads feeds.',
    publisher: 'Someone',
    sha256: sha(manifest),
    manifest,
    signature: null,
    readme: '# Feeds',
    workflows: [{ file: 'workflows/feeds.ael', workflow: 'digest', title: 'Digest', inputs: [{ name: 'topic', type: 'String', required: true, prompt: null }], effect: 'write', scopes: ['web.fetch', 'filesystem.write', 'mail.read', 'table.write', 'notify.send'], plan: 'plan', ok: true }],
    permissions: [
      { scope: 'web.fetch', ask: 'Feed address', why: 'To read the feed', needed_by: ['digest'] },
      { scope: 'filesystem.write', choose: 'folder', why: 'Where the digest goes', needed_by: ['digest'] },
      { scope: 'mail.read', ask: 'Mail account', optional: true, needed_by: ['digest'] },
      { scope: 'table.write', values: ['feeds'], needed_by: ['digest'] },
      { scope: 'notify.send', values: ['*'], optional: true, needed_by: ['digest'] },
    ],
    setup: [{ kind: 'model', name: 'writer', why: 'Writes the digest' }],
    automations: [{ title: 'Every morning', workflow: 'digest', kind: 'schedule', schedule: '0 8 * * *' }],
    tests: ['digest'],
    files: 4,
    bytes: 2048,
    problems: [],
    warnings: [],
    ok: true,
    installed: null,
    grant: null,
    ...overrides,
  };
}

class FakeEngine {
  text = POLICY;
  installed: Record<string, Record<string, unknown>> = {};
  inspected: Record<string, unknown> = report();
  readonly calls: { method: string; url: string; body?: unknown; presence: boolean }[] = [];
  list: unknown = { packs: [], granted_not_installed: [] };
  fail: Error | null = null;

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant; query?: Record<string, string> } = {}): Promise<unknown> {
    this.calls.push({ method, url, body: options.body, presence: options.presence instanceof PresenceGrant });
    if (this.fail) throw this.fail;
    if (method === 'GET' && url === '/v1/policy') return { text: this.text, accounts: { accounts: { work: { kind: 'imap', services: ['mail'] }, home: { kind: 'google', services: ['mail', 'calendar'] } } } };
    if (method === 'PUT' && url === '/v1/policy') {
      this.text = (options.body as { text: string }).text;
      return { ok: true };
    }
    if (method === 'POST' && url === '/v1/packs/inspect') return this.inspected;
    if (method === 'POST' && url === '/v1/packs/install') {
      this.installed.feeds = { ...this.inspected, folder: '/data/packs/feeds' };
      return { ok: true };
    }
    if (method === 'GET' && url === '/v1/packs') return this.list;
    const one = /^\/v1\/packs\/([a-z_]+)$/.exec(url);
    if (one && method === 'GET') {
      const found = this.installed[one[1]!];
      if (!found) throw new EngineRequestError('no_pack', 'no such pack', 404);
      return found;
    }
    if (one && method === 'DELETE') {
      if (!this.installed[one[1]!]) throw new EngineRequestError('no_pack', 'no such pack', 404);
      delete this.installed[one[1]!];
      return { ok: true };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }

  async text_(): Promise<string> {
    return '';
  }
}

function setup(options: { builtInDir?: string | null; chosen?: string | null; picked?: string | null } = {}) {
  const engine = new FakeEngine();
  const dir = tempDir('ael-packs-');
  const trusted = new TrustedKeys(path.join(dir, 'trusted-publishers.json'));
  const emitted: PacksInfo[] = [];
  const logs: string[] = [];
  const manager = new PacksManager({
    client: { request: (m, u, o) => engine.request(m, u, o), text: () => engine.text_() },
    log: { info: (_a, m) => logs.push(m), warn: (_a, m) => logs.push(m) },
    emit: (info) => emitted.push(info),
    trusted,
    builtInDir: options.builtInDir ?? null,
    chooseImport: async () => (options.chosen === undefined ? '/home/me/feeds.aelpack' : options.chosen),
    choosePath: async () => (options.picked === undefined ? '/home/me/Digests' : options.picked),
    chooseSave: async () => null,
    now: () => new Date('2026-12-25T10:00:00Z'),
  });
  return { engine, manager, trusted, emitted, logs, dir };
}

describe('grant helpers', () => {
  it('says how the form asks for each request', () => {
    expect(requestKind('table.write', { values: ['leads'] })).toBe('fixed');
    expect(requestKind('filesystem.write', { choose: 'folder' })).toBe('folder');
    expect(requestKind('filesystem.read', { choose: 'file' })).toBe('file');
    expect(requestKind('mail.read', { ask: 'Mail account' })).toBe('account');
    expect(requestKind('mail.organize', {})).toBe('account');
    expect(requestKind('web.fetch', { ask: 'Feed' })).toBe('host');
    expect(requestKind('web.browse', {})).toBe('host');
    expect(requestKind('memory.read', { ask: 'Collection' })).toBe('text');
  });

  it('keeps only the host of a typed web address', () => {
    expect(hostOf('https://news.example/feed.xml')).toBe('news.example');
    expect(hostOf('HTTP://News.Example:8080/x?y')).toBe('news.example:8080');
    expect(hostOf('news.example/feed')).toBe('news.example');
    expect(hostOf('*.news.example')).toBe('*.news.example');
    expect(hostOf('*')).toBeNull();
    expect(hostOf('')).toBeNull();
    expect(hostOf('ftp://news.example/')).toBeNull();
    expect(hostOf('not a host')).toBeNull();
    expect(hostOf('javascript:alert(1)')).toBeNull();
  });

  it('writes the [packs.<id>] table and takes it out again', () => {
    const table = grantTable({ id: 'feeds', name: 'Feeds\nevil = 1', version: '1.2.0', sha256: 'ab'.repeat(32) }, { 'web.fetch': ['news.example'], 'table.write': ['feeds'] }, '2026-12-25');
    expect(table).toContain('[packs.feeds]\nversion = "1.2.0"\n');
    expect(table).toContain(`sha256 = "${'ab'.repeat(32)}"`);
    expect(table).toContain('permissions = { "web.fetch" = ["news.example"], "table.write" = ["feeds"] }');
    // A pack's name is one comment line: it cannot start a TOML line of its own.
    expect(table.split('\n').filter((l) => l.startsWith('evil'))).toEqual([]);
    expect(grantTable({ id: 'x', name: 'X', version: '1.0.0', sha256: 'c' }, {}, '2026-12-25')).toContain('permissions = {}');

    const policy = `${POLICY}\n${table}\n[approvals]\neffects = ["irreversible"]\n`;
    const without = withoutGrant(policy, 'feeds');
    expect(without).not.toContain('[packs.feeds]');
    expect(without).toContain('"filesystem.read" = ["~/notes"]');
    expect(without).toContain('[approvals]\neffects = ["irreversible"]');
    expect(withoutGrant(POLICY, 'feeds')).toBe(POLICY);
  });
});

describe('PacksManager: importing and granting', () => {
  it('shows what an imported pack asks for, with the accounts that can do it', async () => {
    const { manager } = setup();
    const view = await manager.importFromDialog();
    expect(view).not.toBeNull();
    expect(view!.source).toBe('file');
    expect(view!.signature.state).toBe('unsigned');
    expect(view!.installable).toBe(true);
    expect(view!.permissions.map((p) => [p.scope, p.kind])).toEqual([
      ['web.fetch', 'host'],
      ['filesystem.write', 'folder'],
      ['mail.read', 'account'],
      ['table.write', 'fixed'],
      ['notify.send', 'fixed'],
    ]);
    expect(view!.permissions.find((p) => p.scope === 'mail.read')!.accounts).toEqual(['home', 'work']);
    expect(view!.automations[0]).toMatchObject({ title: 'Every morning', kind: 'schedule', file: null });
    expect(view!.inspection).toMatch(/^i[0-9a-f]{16}$/);
  });

  it('returns null when the person cancels the dialog, and refuses a relative path', async () => {
    expect(await setup({ chosen: null }).manager.importFromDialog()).toBeNull();
    await expect(setup({ chosen: 'feeds.aelpack' }).manager.importFromDialog()).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('installs exactly the manifest it showed and writes only what the person granted, with the presence token', async () => {
    const { engine, manager, emitted } = setup();
    const view = (await manager.importFromDialog())!;
    expect(await manager.choose(view.inspection, 'filesystem.write')).toBe('/home/me/Digests');
    await manager.installAndGrant(
      {
        inspection: view.inspection,
        grants: [
          { scope: 'web.fetch', values: ['https://news.example/feed.xml', 'news.example'] },
          { scope: 'filesystem.write', values: ['/home/me/Digests'] },
          { scope: 'table.write', values: ['feeds'] },
        ],
      },
      click(),
    );
    const install = engine.calls.find((c) => c.url === '/v1/packs/install')!;
    expect(install).toMatchObject({ method: 'POST', presence: true, body: { path: '/home/me/feeds.aelpack', sha256: sha(MANIFEST) } });
    const put = engine.calls.find((c) => c.method === 'PUT')!;
    expect(put.presence).toBe(true);
    expect(engine.text).toContain('[packs.feeds]');
    expect(engine.text).toContain('permissions = { "web.fetch" = ["news.example"], "filesystem.write" = ["/home/me/Digests"], "table.write" = ["feeds"] }');
    expect(engine.text).toContain('"filesystem.read" = ["~/notes"]');
    expect(emitted).toHaveLength(1);
    // The inspection is used up.
    await expect(manager.installAndGrant({ inspection: view.inspection, grants: [] }, click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a grant the pack did not ask for, or asked for differently', async () => {
    const { engine, manager } = setup();
    const view = (await manager.importFromDialog())!;
    const base = [
      { scope: 'web.fetch', values: ['news.example'] },
      { scope: 'table.write', values: ['feeds'] },
    ];
    const attempt = (grants: { scope: string; values: string[] }[]) => manager.installAndGrant({ inspection: view.inspection, grants }, click());
    await expect(attempt(base)).rejects.toThrow(/Grant filesystem\.write/);
    await manager.choose(view.inspection, 'filesystem.write');
    const folder = { scope: 'filesystem.write', values: ['/home/me/Digests'] };
    await expect(attempt([...base, { scope: 'filesystem.write', values: ['/etc'] }])).rejects.toThrow(/with the button/);
    await expect(attempt([...base, folder, { scope: 'filesystem.delete', values: ['/'] }])).rejects.toThrow(/does not ask for filesystem\.delete/);
    await expect(attempt([{ scope: 'web.fetch', values: ['news.example'] }, folder, { scope: 'table.write', values: ['feeds', 'leads'] }])).rejects.toThrow(/as the pack asks/);
    await expect(attempt([...base, folder, { scope: 'mail.read', values: ['other'] }])).rejects.toThrow(/no account other/);
    await expect(attempt([{ scope: 'web.fetch', values: ['ftp://news.example'] }, folder, { scope: 'table.write', values: ['feeds'] }])).rejects.toThrow(/web address/);
    await expect(attempt([...base, folder, folder])).rejects.toThrow(/twice/);
    expect(engine.calls.some((c) => c.url === '/v1/packs/install')).toBe(false);
    expect(engine.text).toBe(POLICY);
  });

  it('refuses a pack with problems, and a policy it cannot read', async () => {
    const broken = setup();
    broken.engine.inspected = report({ ok: false, problems: ['bad'] });
    const view = (await broken.manager.importFromDialog())!;
    expect(view.installable).toBe(false);
    await expect(broken.manager.installAndGrant({ inspection: view.inspection, grants: [] }, click())).rejects.toMatchObject({ code: 'bad_pack' });

    const { engine, manager } = setup();
    const ok = (await manager.importFromDialog())!;
    await manager.choose(ok.inspection, 'filesystem.write');
    engine.text = 'not toml [';
    const original = engine.request.bind(engine);
    engine.request = async (m, u, o) => (m === 'GET' && u === '/v1/policy' ? { text: null, problem: 'line 1: invalid' } : original(m, u, o));
    await expect(
      manager.installAndGrant({ inspection: ok.inspection, grants: [{ scope: 'web.fetch', values: ['a.example'] }, { scope: 'filesystem.write', values: ['/home/me/Digests'] }, { scope: 'table.write', values: ['feeds'] }] }, click()),
    ).rejects.toMatchObject({ code: 'policy' });
    expect(engine.calls.some((c) => c.url === '/v1/packs/install')).toBe(false);
  });

  it('grants an installed pack again without installing it, keeping folders granted before', async () => {
    const { engine, manager } = setup();
    engine.installed.feeds = report({ folder: '/data/packs/feeds', grant: { version: '1.1.0', sha256: 'old', permissions: { 'filesystem.write': ['/home/me/Old'] } } });
    const view = await manager.inspectInstalled('feeds');
    expect(view.source).toBe('installed');
    expect(view.installed).toEqual({ version: '1.2.0', same: true });
    expect(view.automations[0]!.file).toBe(path.join('/data/packs/feeds', 'workflows', 'feeds.ael'));
    await manager.installAndGrant({ inspection: view.inspection, grants: [{ scope: 'web.fetch', values: ['a.example'] }, { scope: 'filesystem.write', values: ['/home/me/Old'] }, { scope: 'table.write', values: ['feeds'] }] }, click());
    expect(engine.calls.some((c) => c.url === '/v1/packs/install')).toBe(false);
    expect(engine.text).toContain('"filesystem.write" = ["/home/me/Old"]');
  });

  it('refuses to grant an installed pack that changed since it was shown', async () => {
    const { engine, manager } = setup();
    engine.installed.feeds = report({ folder: '/data/packs/feeds' });
    const view = await manager.inspectInstalled('feeds');
    await manager.choose(view.inspection, 'filesystem.write');
    engine.installed.feeds = report({ folder: '/data/packs/feeds', manifest: JSON.stringify({ id: 'feeds', version: '9' }) });
    await expect(manager.installAndGrant({ inspection: view.inspection, grants: [{ scope: 'web.fetch', values: ['a.example'] }, { scope: 'filesystem.write', values: ['/home/me/Digests'] }, { scope: 'table.write', values: ['feeds'] }] }, click())).rejects.toThrow(/installed pack changed/);
    expect(engine.text).toBe(POLICY);
  });

  it('removes a pack and its grant, and a grant left behind by a pack that is gone', async () => {
    const { engine, manager } = setup();
    engine.installed.feeds = report({ folder: '/data/packs/feeds' });
    engine.text = POLICY + '\n' + grantTable({ id: 'feeds', name: 'Feeds', version: '1.2.0', sha256: 'x' }, {}, '2026-12-25') + grantTable({ id: 'gone', name: 'Gone', version: '1.0.0', sha256: 'y' }, {}, '2026-12-25');
    await manager.remove('feeds', click());
    expect(engine.installed.feeds).toBeUndefined();
    expect(engine.text).not.toContain('[packs.feeds]');
    expect(engine.text).toContain('[packs.gone]');
    await manager.remove('gone', click());
    expect(engine.text).not.toContain('[packs.gone]');
    expect(engine.calls.filter((c) => c.method === 'DELETE' || c.method === 'PUT').every((c) => c.presence)).toBe(true);
    await expect(manager.remove('../x', click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('needs a click for install, remove and trusting a key', async () => {
    const { manager } = setup();
    const view = (await manager.importFromDialog())!;
    const handlers = packsHandlers(manager, new PresenceGate(), { warn: () => {} });
    const context = { sender: { id: 1 } as SenderLike } as InvokeContext;
    for (const result of [
      await handlers.packsInstall(context, { inspection: view.inspection, grants: [] }),
      await handlers.packsRemove(context, 'feeds'),
      await handlers.packsTrustKey(context, { inspection: view.inspection, publicKey: 'x', name: 'x' }),
      await handlers.tablesDrop(context, 'leads'),
    ]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    }
  });
});

describe('PacksManager: signatures', () => {
  const signed = () => report({ id: 'lead_magnets', manifest: fixture('manifest.json'), signature: fixture('manifest.json.minisig') });

  it('treats a signature by a key the person has not added as unknown, then trusts it once the key checks', async () => {
    const { engine, manager, trusted } = setup();
    engine.inspected = signed();
    const view = (await manager.importFromDialog())!;
    expect(view.signature).toMatchObject({ state: 'unknown', keyId: 'F556EDDBDF141DFE' });
    expect(view.installable).toBe(true);
    await expect(manager.trustKey({ inspection: view.inspection, publicKey: fixture('other.pub').trim().split('\n').pop()!, name: 'Other' })).rejects.toMatchObject({ code: 'signature' });
    await expect(manager.trustKey({ inspection: view.inspection, publicKey: 'not a key', name: 'X' })).rejects.toMatchObject({ code: 'signature' });
    const again = await manager.trustKey({ inspection: view.inspection, publicKey: fixture('publisher.pub').trim().split('\n').pop()!, name: 'AEL test publisher' });
    expect(again.signature).toMatchObject({ state: 'trusted', publisher: 'AEL test publisher', trustedComment: 'AEL test publisher: lead_magnets 1.0.0' });
    expect(trusted.list().map((k) => k.keyId)).toEqual(['F556EDDBDF141DFE']);
    // Imported again later: trusted straight away.
    expect((await manager.importFromDialog())!.signature.state).toBe('trusted');
  });

  it('refuses a pack whose signature does not match, and a report whose manifest is not its hash', async () => {
    const { engine, manager, trusted } = setup();
    trusted.add((await import('../../src/main/packs/minisign')).parsePublicKey(fixture('publisher.pub').trim().split('\n').pop()!), 'Publisher');
    const changed = fixture('manifest.json').replace('"1.0.0"', '"1.0.1"');
    engine.inspected = report({ id: 'lead_magnets', manifest: changed, signature: fixture('manifest.json.minisig') });
    const view = (await manager.importFromDialog())!;
    expect(view.signature.state).toBe('invalid');
    expect(view.installable).toBe(false);
    await expect(manager.installAndGrant({ inspection: view.inspection, grants: [] }, click())).rejects.toThrow(/signature does not verify/);

    engine.inspected = report({ sha256: 'f'.repeat(64) });
    expect((await manager.importFromDialog())!.signature.state).toBe('invalid');

    engine.inspected = report({ id: 'lead_magnets', manifest: fixture('manifest.json'), signature: fixture('manifest.json.legacy.minisig') });
    expect((await manager.importFromDialog())!.signature.state).toBe('invalid');
  });
});

describe('PacksManager: the list and built-in packs', () => {
  function builtIns(): string {
    const dir = tempDir('ael-builtin-');
    for (const [id, version] of [
      ['feeds', '1.3.0'],
      ['notes', '1.0.0'],
    ] as const) {
      fs.mkdirSync(path.join(dir, id));
      fs.writeFileSync(path.join(dir, id, 'manifest.json'), JSON.stringify({ id, name: id.toUpperCase(), version, summary: `${id} pack` }));
    }
    fs.mkdirSync(path.join(dir, 'Not-A-Pack'));
    fs.mkdirSync(path.join(dir, 'mismatch'));
    fs.writeFileSync(path.join(dir, 'mismatch', 'manifest.json'), JSON.stringify({ id: 'other' }));
    return dir;
  }

  it('lists installed packs, the built-in ones not installed, updates and grants left behind', async () => {
    const dir = builtIns();
    const { engine, manager } = setup({ builtInDir: dir });
    engine.list = {
      packs: [{ id: 'feeds', name: 'Feeds', version: '1.2.0', summary: '', publisher: 'AEL', sha256: 'old', folder: '/data/packs/feeds', ok: true, workflows: [{ workflow: 'digest', title: 'Digest', file: 'workflows/feeds.ael' }], automations: [{ title: 'Daily', workflow: 'digest', kind: 'schedule', schedule: '0 8 * * *' }], granted: true, changed: false }],
      granted_not_installed: ['gone', 'Bad-Id'],
    };
    const info = await manager.info();
    expect(info.packs).toHaveLength(1);
    expect(info.packs[0]).toMatchObject({ id: 'feeds', builtIn: false, update: '1.3.0', granted: true });
    expect(info.packs[0]!.automations[0]!.file).toBe(path.join('/data/packs/feeds', 'workflows', 'feeds.ael'));
    expect(info.builtIn.map((b) => b.id)).toEqual(['notes']);
    expect(info.orphanGrants).toEqual(['gone']);
    expect((await manager.inspectBuiltIn('notes')).source).toBe('builtin');
    await expect(manager.inspectBuiltIn('nope')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('marks a built-in pack as such, signed by the app', async () => {
    const dir = builtIns();
    const { engine, manager } = setup({ builtInDir: dir });
    const manifest = fs.readFileSync(path.join(dir, 'notes', 'manifest.json'), 'utf8');
    engine.inspected = report({ id: 'notes', manifest });
    expect((await manager.inspectBuiltIn('notes')).signature.state).toBe('builtin');
  });

  it('still lists the built-in packs when the engine is not answering', async () => {
    const { engine, manager } = setup({ builtInDir: builtIns() });
    engine.fail = new EngineRequestError('engine_unavailable', 'The engine is not running.');
    const info = await manager.info();
    expect(info.problem).toBe('The engine is not running.');
    expect(info.builtIn.map((b) => b.id)).toEqual(['feeds', 'notes']);
  });

  it('finds the built-in packs: resources/packs when packaged, the checkout in development', () => {
    const yes = () => true;
    expect(builtInPacksDir({ packaged: true, resourcesPath: '/opt/AEL/resources', appPath: '/x', env: { AEL_PACKS_DIR: '/evil' }, exists: yes })).toBe(path.join('/opt/AEL/resources', 'packs'));
    expect(builtInPacksDir({ packaged: false, resourcesPath: '/r', appPath: '/src/ael/app', env: {}, exists: yes })).toBe(path.resolve('/src/ael/app', '..', 'packs'));
    expect(builtInPacksDir({ packaged: false, resourcesPath: '/r', appPath: '/src/ael/app', env: { AEL_PACKS_DIR: '/tmp/packs' }, exists: yes })).toBe('/tmp/packs');
    expect(builtInPacksDir({ packaged: false, resourcesPath: '/r', appPath: '/src/ael/app', env: { AEL_PACKS_DIR: 'relative' }, exists: yes })).toBe(path.resolve('/src/ael/app', '..', 'packs'));
    expect(builtInPacksDir({ packaged: true, resourcesPath: '/r', appPath: '/x', env: {}, exists: () => false })).toBeNull();
  });
});

describe('TrustedKeys', () => {
  it('keeps keys by id in a private file and drops entries that do not parse', async () => {
    const dir = tempDir('ael-trusted-');
    const file = path.join(dir, 'settings', 'trusted.json');
    const keys = new TrustedKeys(file);
    const { parsePublicKey } = await import('../../src/main/packs/minisign');
    const key = parsePublicKey(fixture('publisher.pub').trim().split('\n').pop()!);
    keys.add(key, '  Publisher  ', new Date('2026-12-25T00:00:00Z'));
    keys.add(key, 'Publisher again');
    expect(keys.list()).toHaveLength(1);
    expect(keys.find('F556EDDBDF141DFE')!.name).toBe('Publisher again');
    expect(keys.find('0000000000000000')).toBeNull();
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
    keys.remove('F556EDDBDF141DFE');
    expect(keys.list()).toEqual([]);
    fs.writeFileSync(file, '{"keys": [{"keyId": "nope"}]}');
    expect(keys.list()).toEqual([]);
  });
});
