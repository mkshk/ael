import { describe, expect, it } from 'vitest';
import { EngineClient, EngineRequestError } from '../../src/main/engine/client';
import { RunStream, SseParser } from '../../src/main/engine/sse';
import type { RunStreamMessage } from '../../src/shared/views';

describe('SseParser', () => {
  it('parses frames split across chunks, with CRLF, comments and multi-line data', () => {
    const parser = new SseParser();
    expect(parser.feed(': keep-alive\n\nid: 1.0\nda')).toEqual([]);
    expect(parser.feed('ta: {"a":\r\ndata: 1}\r\n\r')).toEqual([]);
    expect(parser.feed('\nevent: end\ndata: {"status":"succeeded"}\n\n')).toEqual([
      { id: '1.0', data: '{"a":\n1}' },
      { event: 'end', data: '{"status":"succeeded"}' },
    ]);
  });

  it('ignores unknown fields and ids with NUL', () => {
    const parser = new SseParser();
    expect(parser.feed('retry: 10\nid: a\0b\ndata:x\n\n')).toEqual([{ data: 'x' }]);
  });
});

/** A fake engine: each connection gets the next script of chunks (or an error). */
function fakeEngine(scripts: (string[] | Error)[]) {
  const seen: Record<string, string>[] = [];
  const client = {
    stream: async (_path: string, headers: Record<string, string>) => {
      seen.push(headers);
      const script = scripts.shift();
      if (!script) throw new EngineRequestError('network', 'gone');
      if (script instanceof Error) throw script;
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of script) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
    },
  } as unknown as EngineClient;
  return { client, seen };
}

const frame = (seq: number, event: string, extra = '') => `id: 1.${seq}\ndata: {"seq": ${seq}, "event": "${event}"${extra}}\n\n`;
const noSleep = async () => {};

describe('RunStream', () => {
  it('emits events in order and ends with the status', async () => {
    const { client } = fakeEngine([[frame(0, 'run_started'), frame(1, 'node_started', ', "node": "a"'), 'event: end\ndata: {"run_id": "r", "status": "succeeded"}\n\n']]);
    const messages: RunStreamMessage[] = [];
    const stream = new RunStream(client, 'r', 'w1', (m) => messages.push(m), { sleep: noSleep });
    await stream.done;
    expect(messages.map((m) => (m.kind === 'event' ? m.event.event : m.kind))).toEqual(['run_started', 'node_started', 'end']);
    expect(messages[1]).toMatchObject({ kind: 'event', watchId: 'w1', event: { id: '1.1', data: { node: 'a' } } });
    expect(messages[2]).toEqual({ kind: 'end', watchId: 'w1', status: 'succeeded' });
  });

  it('reconnects after a break and resumes after the last event it saw', async () => {
    const { client, seen } = fakeEngine([
      [frame(0, 'run_started'), frame(1, 'node_started')],
      new EngineRequestError('engine_unavailable', 'restarting'),
      [frame(2, 'node_succeeded'), 'event: end\ndata: {"status": "failed"}\n\n'],
    ]);
    const messages: RunStreamMessage[] = [];
    await new RunStream(client, 'r', 'w1', (m) => messages.push(m), { sleep: noSleep }).done;
    expect(messages.map((m) => (m.kind === 'event' ? m.event.id : m.kind))).toEqual(['1.0', '1.1', 'reconnecting', 'reconnecting', '1.2', 'end']);
    expect(seen.map((h) => h['Last-Event-ID'])).toEqual([undefined, '1.1', '1.1']);
  });

  it('stops for good when the run does not exist', async () => {
    const { client, seen } = fakeEngine([new EngineRequestError('not_found', 'no such run', 404)]);
    const messages: RunStreamMessage[] = [];
    await new RunStream(client, 'r', 'w1', (m) => messages.push(m), { sleep: noSleep }).done;
    expect(messages).toEqual([{ kind: 'end', watchId: 'w1', status: 'not_found' }]);
    expect(seen).toHaveLength(1);
  });

  it('reconnects when the stream goes silent', async () => {
    let connections = 0;
    const client = {
      stream: async (_p: string, _h: Record<string, string>, signal: AbortSignal) => {
        connections += 1;
        if (connections > 1) return new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('event: end\ndata: {"status":"cancelled"}\n\n')), c.close()) });
        return new ReadableStream({ start: (c) => signal.addEventListener('abort', () => c.error(new Error('aborted'))) });
      },
    } as unknown as EngineClient;
    const messages: RunStreamMessage[] = [];
    await new RunStream(client, 'r', 'w1', (m) => messages.push(m), { sleep: noSleep, idleMs: 30 }).done;
    expect(messages.map((m) => m.kind)).toEqual(['reconnecting', 'end']);
  });

  it('stop() ends it without further messages', async () => {
    const client = { stream: () => new Promise(() => {}) } as unknown as EngineClient;
    const messages: RunStreamMessage[] = [];
    const stream = new RunStream(client, 'r', 'w1', (m) => messages.push(m), { sleep: noSleep });
    stream.stop();
    expect(stream.stopped).toBe(true);
    expect(messages).toEqual([]);
  });
});
