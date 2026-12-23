import { describe, expect, it } from 'vitest';
import { EngineClient, EngineRequestError, type FetchLike } from '../../src/main/engine/client';
import { PresenceGate } from '../../src/main/presence';

const endpoint = { url: 'http://127.0.0.1:4321', appToken: 'A'.repeat(43), presenceToken: 'P'.repeat(43) };

function recorder(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, fetch };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function grant() {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1)!;
}

describe('EngineClient', () => {
  it('sends the app token, and the presence token only with a grant', async () => {
    const { calls, fetch } = recorder(() => json(200, { ok: true }));
    const client = new EngineClient({ endpoint: () => endpoint, fetch });
    await client.request('GET', '/v1/runs', { query: { limit: '200' } });
    await client.request('POST', '/v1/runs/r1/approvals/flagged', { body: { decision: 'approve' }, presence: grant() });
    const [list, decide] = calls;
    expect(list!.url).toBe('http://127.0.0.1:4321/v1/runs?limit=200');
    const listHeaders = list!.init.headers as Record<string, string>;
    expect(listHeaders.Authorization).toBe(`Bearer ${endpoint.appToken}`);
    expect(listHeaders['X-AEL-Presence']).toBeUndefined();
    expect(list!.init.body).toBeUndefined();
    const decideHeaders = decide!.init.headers as Record<string, string>;
    expect(decideHeaders['X-AEL-Presence']).toBe(endpoint.presenceToken);
    expect(decide!.init.body).toBe('{"decision":"approve"}');
    expect(decide!.init.redirect).toBe('error');
  });

  it('refuses a presence option that is not a real grant', async () => {
    const { fetch } = recorder(() => json(200, {}));
    const client = new EngineClient({ endpoint: () => endpoint, fetch });
    const fake = { senderId: 1, inputAt: 0 } as never;
    await expect(client.request('POST', '/v1/policy', { presence: fake })).rejects.toThrow('presence needs a PresenceGrant');
  });

  it('sends an empty JSON body with a POST that has none', async () => {
    const { calls, fetch } = recorder(() => json(200, { run_id: 'r1', status: 'cancelled' }));
    await new EngineClient({ endpoint: () => endpoint, fetch }).request('POST', '/v1/runs/r1/cancel');
    expect(calls[0]!.init.body).toBe('{}');
  });

  it('reports a stopped engine without trying to connect', async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = new EngineClient({ endpoint: () => null, fetch });
    await expect(client.request('GET', '/v1/runs')).rejects.toMatchObject({ code: 'engine_unavailable' });
    expect(calls).toHaveLength(0);
  });

  it("passes the engine's error code and message on", async () => {
    const { fetch } = recorder(() => json(409, { error: { status: 409, code: 'args_changed', message: 'review it again' } }));
    const error = await new EngineClient({ endpoint: () => endpoint, fetch }).request('GET', '/v1/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineRequestError);
    expect(error).toMatchObject({ code: 'args_changed', message: 'review it again', status: 409, details: {} });
  });

  it('keeps what an error answer carries beside the error', async () => {
    const diagnostics = [{ code: 'E0301', line: 3 }];
    const { fetch } = recorder(() => json(422, { error: { status: 422, code: 'invalid_source', message: 'the source has errors' }, ok: false, diagnostics }));
    const error = await new EngineClient({ endpoint: () => endpoint, fetch }).request('POST', '/v1/compile').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'invalid_source', details: { ok: false, diagnostics } });
  });

  it('maps a non-JSON answer, a refused connection and a timeout', async () => {
    const bad = new EngineClient({ endpoint: () => endpoint, fetch: async () => new Response('<html>', { status: 200 }) });
    await expect(bad.request('GET', '/v1/x')).rejects.toMatchObject({ code: 'bad_response' });
    const refused = new EngineClient({
      endpoint: () => endpoint,
      fetch: async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      },
    });
    await expect(refused.request('GET', '/v1/x')).rejects.toMatchObject({ code: 'network', message: 'Could not reach the engine (ECONNREFUSED).' });
    const slow = new EngineClient({
      endpoint: () => endpoint,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
      timeoutMs: 20,
    });
    await expect(slow.request('GET', '/v1/x')).rejects.toMatchObject({ code: 'timeout' });
  });

  it('only talks to /v1 paths', async () => {
    const client = new EngineClient({ endpoint: () => endpoint, fetch: async () => json(200, {}) });
    await expect(client.request('GET', 'http://evil.example/')).rejects.toThrow('engine paths start with /v1/');
  });
});
