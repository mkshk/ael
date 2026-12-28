// The Documents screen's main-process side (main/docs.ts): the engine's answers as views, delete and undo
// only with the presence token, import and export through the dialogs, and the live stream relayed to the
// page that opened it, reconnecting after a break.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Events } from '../../src/shared/channels';
import { DocListRequestSchema, DocLiveMessageSchema, type DocLiveMessage } from '../../src/shared/docs';
import { invokeContract } from '../../src/shared/ipc';
import { Invoke } from '../../src/shared/channels';
import { EngineRequestError } from '../../src/main/engine/client';
import { DocStream, DocWatches, DocsManager, docsHandlers, exportName, type DocsClient } from '../../src/main/docs';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import { tempDir } from './setup/helpers';

const DOC = { id: 'd0123456789', title: 'Weekly report', created: '2026-12-28T10:00:00Z', updated: '2026-12-28T10:05:00Z', created_by: 'run:0123456789ab', size: 812 };

function grant(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

type Call = { method: string; path: string; body?: unknown; query?: Record<string, string>; presence: boolean };

function engine(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const client: DocsClient = {
    request: async (method, p, options = {}) => {
      calls.push({ method, path: p, body: options.body, query: options.query, presence: options.presence instanceof PresenceGrant });
      const key = `${method} ${p}`;
      if (key in answers) return answers[key];
      throw new EngineRequestError('not_found', `no answer for ${key}`, 404);
    },
    stream: async () => new ReadableStream(),
  };
  return { client, calls };
}

const log = { info: () => {}, warn: () => {} };

describe('DocsManager', () => {
  it('turns the engine’s documents into the screen’s, telling the person’s from a task’s', async () => {
    const { client, calls } = engine({ 'GET /v1/documents': { documents: [DOC, { ...DOC, id: 'd1111111111', created_by: 'you' }] } });
    const docs = new DocsManager({ client, chooseImportFile: async () => null, chooseExportFile: async () => null, log });
    const list = await docs.list({ query: '  report ' });
    expect(list[0]).toEqual({ id: DOC.id, title: 'Weekly report', created: DOC.created, updated: DOC.updated, createdBy: 'task', run: '0123456789ab', size: 812 });
    expect(list[1]).toMatchObject({ createdBy: 'you', run: null });
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/v1/documents', query: { limit: '500', query: 'report' } });
    await docs.list({ run: '0123456789ab' }); // a run card: the documents that run created or changed
    expect(calls[1]).toMatchObject({ method: 'GET', path: '/v1/documents', query: { limit: '500', run: '0123456789ab' } });
    expect(DocListRequestSchema.safeParse({ run: '../x' }).success).toBe(false);
  });

  it('creates and renames with the app token alone, deletes and undoes with the presence token', async () => {
    const { client, calls } = engine({
      'POST /v1/documents': { document: { ...DOC, created_by: 'you' } },
      [`PATCH /v1/documents/${DOC.id}`]: { document: { ...DOC, title: 'Renamed' } },
      [`DELETE /v1/documents/${DOC.id}`]: { deleted: DOC.id },
      [`POST /v1/documents/${DOC.id}/undo`]: { undone: { removed: 2, restored: 1, reinserted: 0 } },
      [`POST /v1/documents/${DOC.id}/live`]: { ok: true },
    });
    const docs = new DocsManager({ client, chooseImportFile: async () => null, chooseExportFile: async () => null, log });
    expect((await docs.create({ title: 'Notes' })).createdBy).toBe('you');
    expect((await docs.rename({ id: DOC.id, title: 'Renamed' })).title).toBe('Renamed');
    await docs.remove(DOC.id, grant());
    expect(await docs.undo({ id: DOC.id, run: '0123456789ab' }, grant())).toEqual({ removed: 2, restored: 1, reinserted: 0 });
    await docs.update({ id: DOC.id, update: 'AAA=' });
    expect(calls.map((c) => [c.method, c.path, c.presence])).toEqual([
      ['POST', '/v1/documents', false],
      ['PATCH', `/v1/documents/${DOC.id}`, false],
      ['DELETE', `/v1/documents/${DOC.id}`, true],
      ['POST', `/v1/documents/${DOC.id}/undo`, true],
      ['POST', `/v1/documents/${DOC.id}/live`, false],
    ]);
    expect(calls[3]!.body).toEqual({ run: '0123456789ab' });
  });

  it('imports the file the person picked, and nothing when they cancel', async () => {
    const { client, calls } = engine({ 'POST /v1/documents/import': { document: { ...DOC, created_by: 'you' } } });
    let picked: string | null = null;
    const docs = new DocsManager({ client, chooseImportFile: async () => picked, chooseExportFile: async () => null, log });
    expect(await docs.import()).toBeNull();
    expect(calls).toEqual([]);
    picked = '/home/someone/report.docx';
    expect((await docs.import())?.id).toBe(DOC.id);
    expect(calls[0]).toMatchObject({ path: '/v1/documents/import', body: { path: '/home/someone/report.docx' } });
  });

  it('writes the exported file where the person chose, named after the title', async () => {
    const dir = tempDir();
    const target = path.join(dir, 'out.docx');
    const { client, calls } = engine({
      [`GET /v1/documents/${DOC.id}`]: { document: { ...DOC, title: 'Q4: plan / draft' }, markdown: '', blocks: 0 },
      [`POST /v1/documents/${DOC.id}/export`]: { format: 'docx', title: 'Q4', data: Buffer.from('PK\x03\x04 word').toString('base64') },
    });
    const suggested: string[] = [];
    let answer: string | null = null;
    const docs = new DocsManager({
      client,
      chooseImportFile: async () => null,
      chooseExportFile: async (name) => {
        suggested.push(name);
        return answer;
      },
      log,
    });
    expect(await docs.export({ id: DOC.id, format: 'docx' })).toBeNull();
    expect(calls.filter((c) => c.path.endsWith('/export'))).toEqual([]);
    answer = target;
    expect(await docs.export({ id: DOC.id, format: 'docx' })).toEqual({ path: target, format: 'docx' });
    expect(fs.readFileSync(target, 'latin1')).toBe('PK\x03\x04 word');
    expect(suggested).toEqual(['Q4 plan draft.docx', 'Q4 plan draft.docx']);
    answer = path.join(dir, 'missing', 'out.docx');
    await expect(docs.export({ id: DOC.id, format: 'docx' })).rejects.toMatchObject({ code: 'write_failed' });
  });

  it('names exports safely', () => {
    expect(exportName('Report', 'pdf')).toBe('Report.pdf');
    expect(exportName('../../etc/passwd', 'md')).toBe('etc passwd.md');
    expect(exportName('a<b>c:d"e|f?g*h', 'html')).toBe('a b c d e f g h.html');
    expect(exportName('   ', 'docx')).toBe('Document.docx');
    expect(exportName('x'.repeat(300), 'docx')).toHaveLength(125);
  });
});

describe('docsHandlers', () => {
  it('refuses to delete or undo without a click just before', async () => {
    const { client, calls } = engine({});
    const docs = new DocsManager({ client, chooseImportFile: async () => null, chooseExportFile: async () => null, log });
    const handlers = docsHandlers(docs, new DocWatches(client, log), new PresenceGate(), log);
    const ctx = { sender: { id: 7 } } as unknown as InvokeContext;
    expect(await handlers.docsDelete(ctx, DOC.id)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(await handlers.docsUndo(ctx, { id: DOC.id, run: '0123456789ab' })).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(calls).toEqual([]);
  });

  it('checks what the renderer sends', () => {
    const update = invokeContract[Invoke.docsUpdate].args;
    expect(update.safeParse([{ id: DOC.id, update: 'AAEC' }]).success).toBe(true);
    expect(update.safeParse([{ id: DOC.id, update: 'not base64!' }]).success).toBe(false);
    expect(update.safeParse([{ id: '../x', update: 'AAEC' }]).success).toBe(false);
    expect(invokeContract[Invoke.docsExport].args.safeParse([{ id: DOC.id, format: 'exe' }]).success).toBe(false);
    expect(invokeContract[Invoke.docsUndo].args.safeParse([{ id: DOC.id, run: 'run:abc' }]).success).toBe(false);
    expect(invokeContract[Invoke.docsCreate].args.safeParse([{ title: '' }]).success).toBe(false);
  });
});

// ---------------------------------------------------------------- the live stream

function sse(...frames: { event: string; data: unknown }[]): string {
  return frames.map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`).join('');
}

/** A stream client whose connections the test feeds: each connect() takes the next script. */
function streams(scripts: (string | Error)[]) {
  const opened: string[] = [];
  return {
    opened,
    client: {
      stream: async (p: string, _headers: Record<string, string>, signal: AbortSignal) => {
        opened.push(p);
        const next = scripts.shift();
        if (next instanceof Error) throw next;
        const text = next ?? '';
        return new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(new TextEncoder().encode(text));
            if (scripts.length || !text.includes('event: deleted')) {
              // Ends this connection (as a dropped stream would) unless the test keeps it open.
              if (!text.endsWith(': open\n\n')) controller.close();
            }
            signal.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                // already closed
              }
            });
          },
        });
      },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const noSleep = async () => {};

describe('DocStream', () => {
  it('relays the document, edits, presence and a new title, then stops when it is deleted', async () => {
    const { client, opened } = streams([
      sse(
        { event: 'state', data: { state: 'AAA=', presence: [{ run: '0123456789ab', block: 'b123456', label: 'AEL task', at: 1 }], document: DOC } },
        { event: 'update', data: { update: 'AQI=', by: 'run:0123456789ab' } },
        { event: 'update', data: { update: 'AwQ=', by: 'you' } },
        { event: 'presence', data: { presence: [] } },
        { event: 'meta', data: { document: { ...DOC, title: 'New' } } },
        { event: 'bogus', data: {} },
        { event: 'deleted', data: { document: DOC.id } },
      ),
    ]);
    const got: DocLiveMessage[] = [];
    const stream = new DocStream(client, DOC.id, 'dw1', (m) => got.push(m), { sleep: noSleep });
    await stream.done;
    expect(opened).toEqual([`/v1/documents/${DOC.id}/live`]);
    expect(got.map((m) => m.kind)).toEqual(['state', 'update', 'update', 'presence', 'meta', 'deleted']);
    expect(got[0]).toMatchObject({ presence: [{ run: '0123456789ab', block: 'b123456', label: 'AEL task' }], document: { createdBy: 'task' } });
    expect(got[1]).toMatchObject({ update: 'AQI=', by: 'task', run: '0123456789ab' });
    expect(got[2]).toMatchObject({ by: 'you', run: null });
    expect(got[4]).toMatchObject({ document: { title: 'New' } });
    for (const m of got) expect(DocLiveMessageSchema.safeParse(m).success).toBe(true);
  });

  it('reconnects after a break and starts again from the whole document', async () => {
    const { client, opened } = streams([
      sse({ event: 'state', data: { state: 'AAA=', presence: [], document: DOC } }),
      new EngineRequestError('network', 'down'),
      sse({ event: 'state', data: { state: 'AQI=', presence: [], document: DOC } }, { event: 'deleted', data: {} }),
    ]);
    const got: DocLiveMessage[] = [];
    await new DocStream(client, DOC.id, 'dw1', (m) => got.push(m), { sleep: noSleep }).done;
    expect(opened).toHaveLength(3);
    expect(got.map((m) => m.kind)).toEqual(['state', 'reconnecting', 'reconnecting', 'state', 'deleted']);
  });

  it('stops for good when the document cannot be found', async () => {
    const { client } = streams([new EngineRequestError('not_found', 'no document', 404)]);
    const got: DocLiveMessage[] = [];
    await new DocStream(client, DOC.id, 'dw1', (m) => got.push(m), { sleep: noSleep }).done;
    expect(got).toEqual([{ kind: 'end', watchId: 'dw1', code: 'not_found' }]);
  });
});

describe('DocWatches', () => {
  function sender(id: number) {
    const sent: { channel: string; message: DocLiveMessage }[] = [];
    let destroyed = false;
    const onDestroyed: (() => void)[] = [];
    const s = {
      id,
      send: (channel: string, message: DocLiveMessage) => sent.push({ channel, message }),
      isDestroyed: () => destroyed,
      once: (_event: 'destroyed', fn: () => void) => onDestroyed.push(fn),
      destroy: () => {
        destroyed = true;
        for (const fn of onDestroyed) fn();
      },
    };
    return { s: s as unknown as SenderLike & { destroy(): void }, sent };
  }

  it('sends each page only its own documents, and stops them when the page goes', async () => {
    const open = sse({ event: 'state', data: { state: 'AAA=', presence: [], document: DOC } }) + ': open\n\n';
    const { client } = streams([open, open, open]);
    const watches = new DocWatches(client, log, { sleep: noSleep });
    const a = sender(1);
    const b = sender(2);
    const wa = watches.watch(a.s, DOC.id);
    watches.watch(b.s, DOC.id);
    await settle();
    expect(a.sent.map((x) => [x.channel, x.message.watchId])).toEqual([[Events.docsLive, wa]]);
    expect(watches.size).toBe(2);
    watches.unwatch(b.s, wa); // not b's to stop
    expect(watches.size).toBe(2);
    a.s.destroy();
    expect(watches.size).toBe(1);
    watches.stopAll();
    expect(watches.size).toBe(0);
  });
});
