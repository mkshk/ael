// A stand-in for an Ollama the person already runs, for the setup wizard's end-to-end test:
// the endpoints setup and the engine use, on 127.0.0.1, with pulls that report progress and
// can be held at half-way until the test lets them finish. Nothing is downloaded.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeOllama {
  url: string;
  host: string;
  /** Models pulled so far, in order (a second pull of one counts again). */
  pulls: string[];
  models: Set<string>;
  /** Pulls wait at half-way until this is called. */
  release(): void;
  close(): Promise<void>;
}

/** A deterministic embedding: word counts hashed into 64 dimensions, plus a constant so none is zero. */
export function bagOfWords(text: string): number[] {
  const v = new Array<number>(64).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of word) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    v[h % 63] = (v[h % 63] ?? 0) + 1;
  }
  v[63] = 0.1;
  return v;
}

export async function startFakeOllama(options: { holdPulls?: boolean } = {}): Promise<FakeOllama> {
  const pulls: string[] = [];
  const models = new Set<string>();
  let release: () => void = () => {};
  const released = options.holdPulls ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();

  const body = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      req.on('end', () => {
        try {
          resolve(JSON.parse(text || '{}') as Record<string, unknown>);
        } catch {
          resolve({});
        }
      });
    });
  const json = (res: http.ServerResponse, value: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };

  const server = http.createServer(async (req, res) => {
    const route = `${req.method} ${req.url?.split('?')[0]}`;
    if (route === 'GET /api/version') return json(res, { version: '0.40.25' });
    if (route === 'GET /api/tags') {
      return json(res, {
        models: [...models].map((name) => ({ name, model: name, size: 1_000_000, digest: 'f'.repeat(64) })),
      });
    }
    if (route === 'POST /api/pull') {
      const model = String((await body(req)).model ?? '');
      pulls.push(model);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const total = 400_000_000;
      const send = (event: Record<string, unknown>): void => void res.write(`${JSON.stringify(event)}\n`);
      send({ status: 'pulling manifest' });
      send({ status: `pulling ${model}`, digest: 'sha256:aa', total, completed: total / 2 });
      await released;
      send({ status: `pulling ${model}`, digest: 'sha256:aa', total, completed: total });
      send({ status: 'verifying sha256 digest' });
      send({ status: 'writing manifest' });
      models.add(model);
      send({ status: 'success' });
      res.end();
      return;
    }
    if (route === 'POST /api/generate') {
      await body(req);
      return json(res, { model: 'x', response: '', done: true });
    }
    if (route === 'POST /api/embed') {
      // One vector per input: hashed word counts, so texts that share words are close (memory.spec.ts).
      const request = await body(req);
      const inputs = Array.isArray(request.input) ? request.input.map(String) : [String(request.input ?? '')];
      return json(res, { model: String(request.model ?? 'x'), embeddings: inputs.map(bagOfWords), prompt_eval_count: inputs.length });
    }
    json(res, { error: `not found: ${route}` }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    pulls,
    models,
    release: () => release(),
    close: () =>
      new Promise<void>((resolve) => {
        release();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
