// The editor's live copy of a document (renderer/src/docs/live.ts): the engine's whole document first, then
// its edits; the person's edits sent in batches, kept and sent again when sending fails, and what the engine
// missed sent after a reconnect. The engine here is a Yjs document with AEL's layout.
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { DocLiveMessage, DocUpdate } from '../../../src/shared/docs';
import type { IpcResult } from '../../../src/shared/ipc';
import { fromBase64, LiveDoc, REMOTE, toBase64 } from '../../../src/renderer/src/docs/live';
import { newBlockId } from '../../../src/renderer/src/docs/editor';

const DOC = { id: 'd0123456789', title: 'Report', created: '2026-12-28T10:00:00Z', updated: '2026-12-28T10:00:00Z', createdBy: 'you' as const, run: null, size: 10 };

/** The engine's document: a root fragment whose first child is the editor's XmlText, holding one paragraph. */
function engineDoc(): Y.Doc {
  const doc = new Y.Doc();
  const root = new Y.XmlText();
  doc.getXmlFragment('doc').insert(0, [root]);
  const p = new Y.XmlText();
  p.insert(0, 'Hello');
  root.insertEmbed(0, p, { type: 'p', id: 'b000001' });
  return doc;
}

function fakeApi(options: { failUpdates?: number } = {}) {
  const listeners = new Set<(m: DocLiveMessage) => void>();
  const sent: DocUpdate[] = [];
  let fail = options.failUpdates ?? 0;
  return {
    sent,
    emit: (m: DocLiveMessage) => listeners.forEach((l) => l(m)),
    unwatched: [] as string[],
    api: {
      watch: async (): Promise<IpcResult<{ watchId: string }>> => ({ ok: true, value: { watchId: 'dw1' } }),
      unwatch: async function (this: void, id: string) {
        void id;
      },
      onLive: (listener: (m: DocLiveMessage) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      update: async (request: DocUpdate): Promise<IpcResult<null>> => {
        if (fail > 0) {
          fail -= 1;
          return { ok: false, error: { code: 'engine_unavailable', message: 'The engine is not running.' } };
        }
        sent.push(request);
        return { ok: true, value: null };
      },
    },
  };
}

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (doc: Y.Doc): string => doc.getXmlFragment('doc').toJSON();

describe('LiveDoc', () => {
  it('base64 round-trips large updates', () => {
    const bytes = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });

  it('takes the whole document, then the engine’s edits, and sends none of them back', async () => {
    const engine = engineDoc();
    const { api, emit, sent } = fakeApi();
    const live = new LiveDoc(api, DOC.id, { flushMs: 1 });
    await live.open();
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engine)), presence: [], document: DOC });
    expect(live.state.status).toBe('ready');
    expect(live.root).toBeInstanceOf(Y.XmlText);
    expect(text(live.ydoc)).toBe(text(engine));

    const before = Y.encodeStateVector(engine);
    (engine.getXmlFragment('doc').get(0) as Y.XmlText).insertEmbed(1, new Y.XmlText(), { type: 'p', id: 'b000002' });
    // The edit's time is on the page's monotonic clock: a wall clock set back once kept "AEL is writing" on.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1234.5);
    emit({ kind: 'update', watchId: 'dw1', update: toBase64(Y.encodeStateAsUpdate(engine, before)), by: 'task', run: '0123456789ab' });
    clock.mockRestore();
    expect(text(live.ydoc)).toBe(text(engine));
    expect(live.state.taskEditAt).toBe(1234.5);
    // Messages for another editor are not this one's.
    emit({ kind: 'deleted', watchId: 'dw9' });
    expect(live.state.status).toBe('ready');
    await wait();
    expect(sent).toEqual([]);
    await live.close();
  });

  it('sends the person’s edits in one batch, and the engine ends up with the same document', async () => {
    const engine = engineDoc();
    const { api, emit, sent } = fakeApi();
    const live = new LiveDoc(api, DOC.id, { flushMs: 5 });
    await live.open();
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engine)), presence: [], document: DOC });
    const first = (live.root!.toDelta() as { insert: Y.XmlText }[])[0]!.insert;
    first.insert(5, ',');
    first.insert(6, ' world');
    await wait();
    expect(sent).toHaveLength(1);
    Y.applyUpdate(engine, fromBase64(sent[0]!.update));
    expect(text(engine)).toBe(text(live.ydoc));
    expect(text(engine)).toContain('Hello, world');
    // The echo of the person's own edit changes nothing and is not sent again.
    emit({ kind: 'update', watchId: 'dw1', update: sent[0]!.update, by: 'you', run: null });
    await wait();
    expect(sent).toHaveLength(1);
    await live.close();
  });

  it('keeps an edit the engine could not take, and sends it again', async () => {
    const engine = engineDoc();
    const { api, emit, sent } = fakeApi({ failUpdates: 1 });
    const live = new LiveDoc(api, DOC.id, { flushMs: 1, retryMs: 5 });
    await live.open();
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engine)), presence: [], document: DOC });
    live.ydoc.getMap('comments').set('c0123456789', { block: 'b000001', text: 'Check this', by: 'you', at: '', resolved: false });
    await wait(5);
    expect(live.state.error).toContain('not running');
    await wait(40);
    expect(sent).toHaveLength(1);
    expect(live.state.error).toBeNull();
    Y.applyUpdate(engine, fromBase64(sent[0]!.update));
    expect(engine.getMap('comments').get('c0123456789')).toMatchObject({ text: 'Check this' });
    await live.close();
  });

  it('after a reconnect, sends what the engine missed while the stream was down', async () => {
    const engine = engineDoc();
    const { api, emit, sent } = fakeApi({ failUpdates: 100 });
    const live = new LiveDoc(api, DOC.id, { flushMs: 1, retryMs: 10_000 });
    await live.open();
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engine)), presence: [], document: DOC });
    emit({ kind: 'reconnecting', watchId: 'dw1' });
    expect(live.state.status).toBe('reconnecting');
    const first = (live.root!.toDelta() as { insert: Y.XmlText }[])[0]!.insert;
    first.insert(0, 'Typed offline. ');
    await wait(5);
    expect(sent).toEqual([]); // the engine is away
    // The engine meanwhile took a task's edit; the stream comes back with the whole document.
    (engine.getXmlFragment('doc').get(0) as Y.XmlText).insertEmbed(1, new Y.XmlText(), { type: 'p', id: 'b000003' });
    (api as { update: typeof api.update }).update = async (request) => {
      sent.push(request);
      return { ok: true, value: null };
    };
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engine)), presence: [], document: DOC });
    await wait(5);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    for (const s of sent) Y.applyUpdate(engine, fromBase64(s.update));
    expect(text(engine)).toBe(text(live.ydoc));
    expect(text(engine)).toContain('Typed offline. Hello');
    await live.close();
  });

  it('handles the stream’s ends and early messages', async () => {
    const { api, emit } = fakeApi();
    const live = new LiveDoc(api, DOC.id);
    const opening = live.open();
    // Sent before watch() answered: kept until it does.
    emit({ kind: 'state', watchId: 'dw1', state: toBase64(Y.encodeStateAsUpdate(engineDoc())), presence: [{ run: 'r', block: 'b000001', label: 'AEL task' }], document: DOC });
    await opening;
    expect(live.state).toMatchObject({ status: 'ready', presence: [{ block: 'b000001' }] });
    emit({ kind: 'meta', watchId: 'dw1', document: { ...DOC, title: 'Renamed' } });
    expect(live.state.document?.title).toBe('Renamed');
    emit({ kind: 'deleted', watchId: 'dw1' });
    expect(live.state).toMatchObject({ status: 'deleted', presence: [] });
    await live.close();
  });

  it('does not send the engine’s own changes even when applied by hand with its origin', () => {
    const { api } = fakeApi();
    const live = new LiveDoc(api, DOC.id);
    Y.applyUpdate(live.ydoc, Y.encodeStateAsUpdate(engineDoc()), REMOTE);
    expect((live as unknown as { pending: unknown[] }).pending).toEqual([]);
  });
});

describe('newBlockId', () => {
  it('makes ids in the engine’s form, drawing again for bytes that would skew the letters', () => {
    expect(newBlockId()).toMatch(/^b[0-9a-z]{6}$/);
    const bytes = [255, 253, 252, 0, 1, 35, 36, 71, 251, 100];
    const id = newBlockId((n) => new Uint8Array(bytes.splice(0, n)));
    expect(id).toBe('b01z0zz');
    const seen = new Set(Array.from({ length: 2000 }, () => newBlockId()));
    expect(seen.size).toBeGreaterThan(1990);
  });
});
