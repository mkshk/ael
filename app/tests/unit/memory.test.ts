// The Memory screen's main-process side (main/memory.ts): the engine's answers as views, watched
// folders as [[memory.watch]] tables written with the presence token, and exports.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineRequestError } from '../../src/main/engine/client';
import type { InvokeContext } from '../../src/main/ipc';
import { MemoryError, MemoryManager, collectionFor, memoryHandlers, memorySection } from '../../src/main/memory';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import { tempDir } from './setup/helpers';

const POLICY = `# My policy
[permissions]
"memory.read" = ["notes"]

[approvals]
effects = ["irreversible"]
`;

function grant(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

/** The engine: its policy (whose [[memory.watch]] tables it reads back) and one collection. */
type EngineItem = { id: string; text: string; source: string | null; metadata: Record<string, unknown> | null; created_ms: number; updated_ms: number };

class FakeEngine {
  text = POLICY;
  readonly calls: { method: string; path: string; presence: boolean; body?: unknown; query?: Record<string, string> }[] = [];
  items: EngineItem[] = Array.from({ length: 3 }, (_, i) => ({ id: `id${i}`, text: `note ${i}`, source: i ? '/n/a.md' : null, metadata: null, created_ms: 1, updated_ms: 2 }));

  watches(): { written: string; folder: string; collection: string; pattern: string; recursive: boolean; key: string }[] {
    const out = [];
    for (const block of this.text.split('[[memory.watch]]').slice(1)) {
      const folder = JSON.parse(/folder = (".*")/.exec(block)?.[1] ?? '""') as string;
      const collection = JSON.parse(/collection = (".*")/.exec(block)?.[1] ?? '""') as string;
      out.push({ written: folder, folder, collection, pattern: '*', recursive: !block.includes('recursive = false'), key: createHash('sha256').update(folder).digest('hex').slice(0, 16) });
    }
    return out;
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant; query?: Record<string, string> } = {}): Promise<unknown> {
    this.calls.push({ method, path: url, presence: options.presence instanceof PresenceGrant, body: options.body, ...(options.query ? { query: options.query } : {}) });
    if (method === 'GET' && url === '/v1/policy') return { text: this.text, memory: { watch: this.watches() } };
    if (method === 'PUT' && url === '/v1/policy') {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    if (method === 'GET' && url === '/v1/memory') {
      return {
        available: true,
        backend: 'sqlite',
        error: null,
        collections: [
          { name: 'agent.helper', model: 'emb:1', dimensions: 4, count: 1, created_ms: 1, updated_ms: 2, agent: 'helper' },
          { name: 'notes', model: 'emb:1', dimensions: 4, count: 3, created_ms: 1, updated_ms: 2, agent: null },
        ],
        watches: this.watches().map((w) => ({ ...w, state: 'watching', error: null, files: { indexed: 2, failed: 0, skipped: 1 }, pending: 0, last_scan_ms: 5, problems: [] })),
        watch_error: null,
      };
    }
    if (method === 'GET' && url === '/v1/memory/collections/notes') {
      const offset = Number(options.query?.offset ?? 0);
      const limit = Number(options.query?.limit ?? 50);
      return {
        collection: { name: 'notes', model: 'emb:1', dimensions: 4, count: this.items.length, created_ms: 1, updated_ms: 2, agent: null },
        items: this.items.slice(offset, offset + limit),
        offset,
        sources: ['/n/a.md'],
      };
    }
    if (method === 'POST' && url === '/v1/memory/collections/notes/search') return { hits: [{ id: 'id1', text: 'note 1', source: '/n/a.md', metadata: null, score: 0.9 }] };
    if (method === 'POST' && url === '/v1/memory/collections/notes/delete') return { deleted: 1 };
    if (method === 'DELETE' && url === '/v1/memory/collections/agent.helper') return { deleted: true };
    throw new Error(`unexpected ${method} ${url}`);
  }
}

function manager(engine: FakeEngine, answers: { folder?: string | null; file?: string | null; home?: string } = {}): MemoryManager {
  return new MemoryManager({
    client: engine,
    chooseFolder: async () => answers.folder ?? null,
    chooseExportFile: async () => answers.file ?? null,
    log: { info: () => {} },
    home: answers.home ?? '/home/someone',
    platform: 'linux',
  });
}

describe('the policy tables', () => {
  it('writes one [[memory.watch]] table per folder', () => {
    const text = memorySection([
      { written: '/n', collection: 'n', pattern: '*', recursive: true },
      { written: 'C:\\Users\\x\\Docs', collection: 'docs', pattern: '*.md', recursive: false },
    ]);
    expect(text).toContain('[[memory.watch]]\nfolder = "/n"\ncollection = "n"\n');
    expect(text).toContain('folder = "C:\\\\Users\\\\x\\\\Docs"\ncollection = "docs"\npattern = "*.md"\nrecursive = false');
    expect(text.startsWith('# Folders AEL keeps indexed')).toBe(true);
  });

  it('names a collection after its folder, uniquely', () => {
    expect(collectionFor('/home/a/My Notes', new Set())).toBe('my-notes');
    expect(collectionFor('/home/a/notes', new Set(['notes', 'notes-2']))).toBe('notes-3');
    expect(collectionFor('/home/a/agent.x', new Set())).toBe('folder-agent-x');
    expect(collectionFor('/home/a/日本', new Set())).toBe('folder-notes');
    expect(collectionFor('/home/a/Café', new Set())).toBe('cafe');
  });
});

describe('MemoryManager', () => {
  it('maps the engine view, items and search to the screen', async () => {
    const engine = new FakeEngine();
    const m = manager(engine);
    const view = await m.view();
    expect(view.collections.map((c) => [c.name, c.agent, c.count])).toEqual([
      ['agent.helper', 'helper', 1],
      ['notes', null, 3],
    ]);
    expect(view.backend).toBe('sqlite');
    const items = await m.items({ collection: 'notes', offset: 0 });
    expect(items.items[0]).toEqual({ id: 'id0', text: 'note 0', source: null, metadata: null, createdMs: 1, updatedMs: 2 });
    expect(engine.calls.at(-1)?.query).toEqual({ offset: '0', limit: '50' });
    await m.items({ collection: 'notes', offset: 50, source: '/n/a.md' });
    expect(engine.calls.at(-1)?.query).toEqual({ offset: '50', limit: '50', source: '/n/a.md' });
    expect((await m.search({ collection: 'notes', query: 'note' }))[0]?.score).toBe(0.9);
    expect(await m.remove({ collection: 'notes', ids: ['id1'] })).toBe(1);
    expect(engine.calls.at(-1)?.body).toEqual({ ids: ['id1'] });
    expect(await m.drop('agent.helper')).toBeNull();
  });

  it('adds and removes watched folders with the presence grant, keeping the rest of the policy', async () => {
    const engine = new FakeEngine();
    const notes = tempDir();
    const m = manager(engine, { folder: notes });
    const view = await m.addWatch(grant());
    expect(view?.watches).toHaveLength(1);
    const put = engine.calls.find((c) => c.method === 'PUT');
    expect(put?.presence).toBe(true);
    expect(engine.text).toContain('[[memory.watch]]');
    expect(engine.text).toContain(`folder = ${JSON.stringify(path.resolve(notes))}`);
    expect(engine.text).toContain('[approvals]\neffects = ["irreversible"]');
    expect(engine.text.startsWith('# My policy\n[permissions]')).toBe(true);
    await expect(m.addWatch(grant())).rejects.toThrow(MemoryError);
    const second = tempDir();
    await manager(engine, { folder: second }).addWatch(grant());
    expect(engine.watches().map((w) => w.collection)).toEqual([path.basename(notes).toLowerCase(), collectionFor(second, new Set([path.basename(notes).toLowerCase()]))]);
    const key = engine.watches()[0]?.key ?? '';
    await m.removeWatch(key, grant());
    expect(engine.watches()).toHaveLength(1);
    await m.removeWatch(engine.watches()[0]?.key ?? '', grant());
    expect(engine.text).toBe(POLICY); // the last folder gone: the policy is as the person wrote it
    await expect(m.removeWatch('0123456789abcdef', grant())).rejects.toThrow('no longer watched');
  });

  it('refuses a home folder or a disk, and does nothing when the dialog is cancelled', async () => {
    const engine = new FakeEngine();
    await expect(manager(engine, { folder: '/home/someone', home: '/home/someone' }).addWatch(grant())).rejects.toMatchObject({ code: 'too_wide' });
    await expect(manager(engine, { folder: path.parse(process.cwd()).root }).addWatch(grant())).rejects.toMatchObject({ code: 'too_wide' });
    expect(await manager(engine, { folder: null }).addWatch(grant())).toBeNull();
    expect(engine.calls.filter((c) => c.method === 'PUT')).toEqual([]);
  });

  it('exports every item as JSON Lines, page by page', async () => {
    const engine = new FakeEngine();
    engine.items = Array.from({ length: 1203 }, (_, i) => ({ id: `id${i}`, text: `note ${i}`, source: null, metadata: { i }, created_ms: 1, updated_ms: 2 }));
    const file = path.join(tempDir(), 'notes.jsonl');
    const done = await manager(engine, { file }).export('notes');
    expect(done).toEqual({ path: file, count: 1203 });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1203);
    expect(JSON.parse(lines[1202] ?? '')).toEqual({ id: 'id1202', text: 'note 1202', source: null, metadata: { i: 1202 }, created_ms: 1, updated_ms: 2 });
    if (os.platform() !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await manager(engine, { file: null }).export('notes')).toBeNull();
  });
});

describe('memoryHandlers', () => {
  it('changes the policy only right after a click', async () => {
    const engine = new FakeEngine();
    const presence = new PresenceGate();
    const warnings: string[] = [];
    const handlers = memoryHandlers(manager(engine, { folder: tempDir() }), presence, { warn: (_, m) => warnings.push(m) });
    const ctx = { sender: { id: 1 } } as unknown as InvokeContext;
    const refused = await handlers.memoryAddWatch(ctx);
    expect(refused).toEqual({ ok: false, error: { code: 'presence_required', message: expect.any(String) } });
    expect(warnings[0]).toContain('no click');
    presence.noteInput(1, { type: 'mouseUp', button: 'left' });
    const added = await handlers.memoryAddWatch(ctx);
    expect(added.ok && added.value?.watches.length).toBe(1);
    const view = await handlers.memoryView();
    expect(view.ok).toBe(true);
  });
});
