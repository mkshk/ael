// The app's page renderer (decision 0011): the job format, the page gate and the job stream.
// The Electron side is covered by tests/e2e/browser.spec.ts.
import { describe, expect, it } from 'vitest';
import { fitText, isLocalAddress, PageGate, RenderJobSchema, type RenderJob } from '../../src/main/browser/gate';
import { JobStream } from '../../src/main/browser/jobs';
import { EngineRequestError, type EngineClient } from '../../src/main/engine/client';

const JOB: RenderJob = {
  id: 'job_0123456789',
  gate: 'gate_0123456789abcdef',
  url: 'https://example.com/app',
  timeout_ms: 30_000,
  max_bytes: 2_000_000,
  wait_until: 'load',
  user_agent: 'ael-runtime/0.7',
  allow_private: false,
};

describe('RenderJobSchema', () => {
  it('takes a job from the engine and refuses anything else', () => {
    expect(RenderJobSchema.parse(JOB)).toEqual(JOB);
    for (const bad of [
      { ...JOB, url: 'file:///etc/passwd' },
      { ...JOB, url: 'javascript:alert(1)' },
      { ...JOB, id: '../../x' },
      { ...JOB, gate: 'short' },
      { ...JOB, wait_until: 'forever' },
      { ...JOB, timeout_ms: 0 },
      { ...JOB, allow_private: 'yes' },
    ]) {
      expect(RenderJobSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('fitText', () => {
  it('cuts by UTF-8 bytes, never inside a character', () => {
    expect(fitText('hello', 10)).toEqual({ text: 'hello', truncated: false });
    expect(fitText('é'.repeat(10), 11)).toEqual({ text: 'é'.repeat(5), truncated: true });
    expect(fitText('a😀b', 3)).toEqual({ text: 'a', truncated: true });
  });
});

describe('isLocalAddress', () => {
  it('knows private, loopback, link-local and unspecified addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', '[::1]', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isLocalAddress(a), a).toBe(true);
    }
    for (const a of ['93.184.216.34', '1.1.1.1', '2606:4700::1111', 'example.com']) expect(isLocalAddress(a), a).toBe(false);
  });
});

/** A gate whose engine answers from a table, and whose DNS answers from another. */
function gate(engine: Record<string, string | null | Error>, dns: Record<string, string[]> = {}, job: Partial<RenderJob> = {}) {
  const asked: string[] = [];
  const resolved: string[] = [];
  const g = new PageGate(
    { ...JOB, ...job },
    async (url, method, navigation) => {
      asked.push(`${method} ${navigation ? 'nav' : 'sub'} ${url}`);
      const answer = engine[url] ?? null;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async (host) => {
      resolved.push(host);
      return dns[host] ?? ['93.184.216.34'];
    },
  );
  return { g, asked, resolved };
}

describe('PageGate', () => {
  it('asks the engine about http(s) requests once each, and decides other schemes itself', async () => {
    const { g, asked } = gate({ 'https://ads.example.net/t.js': 'no web.browse grant' });
    expect(await g.decide('https://example.com/app', 'GET', 'mainFrame')).toBeNull();
    expect(await g.decide('https://example.com/app.js', 'get', 'script')).toBeNull();
    expect(await g.decide('https://example.com/app.js', 'GET', 'script')).toBeNull();
    expect(await g.decide('https://ads.example.net/t.js', 'GET', 'script')).toBe('no web.browse grant');
    expect(await g.decide('data:image/png;base64,AAAA', 'GET', 'image')).toBeNull();
    expect(await g.decide('blob:https://example.com/1', 'GET', 'xhr')).toBeNull();
    expect(await g.decide('wss://example.com/live', 'GET', 'webSocket')).toBe('scheme wss');
    expect(await g.decide('file:///etc/passwd', 'GET', 'subFrame')).toBe('scheme file');
    expect(asked).toEqual(['GET nav https://example.com/app', 'GET sub https://example.com/app.js', 'GET sub https://ads.example.net/t.js']);
    // the engine counts its own refusals; only those made here are listed here
    expect(g.count).toBe(2);
    expect(g.blocked).toEqual(['GET wss://example.com/live: scheme wss', 'GET file:///etc/passwd: scheme file']);
  });

  it('refuses a host that resolves to a private address, unless web.allow_private', async () => {
    const dns = { 'internal.example.com': ['93.184.216.34', '10.0.0.5'], 'rebind.example.com': ['127.0.0.1'] };
    const { g, resolved } = gate({}, dns);
    expect(await g.decide('https://internal.example.com/a', 'GET', 'script')).toBe('internal.example.com resolves to a private or local address (web.allow_private is off)');
    expect(await g.decide('https://internal.example.com/b', 'GET', 'script')).not.toBeNull();
    expect(await g.decide('https://rebind.example.com/', 'GET', 'xhr')).not.toBeNull();
    expect(await g.decide('https://example.com/', 'GET', 'xhr')).toBeNull();
    expect(resolved).toEqual(['internal.example.com', 'rebind.example.com', 'example.com']);
    expect(g.count).toBe(3);
    const open = gate({}, dns, { allow_private: true });
    expect(await open.g.decide('https://internal.example.com/a', 'GET', 'script')).toBeNull();
    expect(open.resolved).toEqual([]);
  });

  it('remembers why the page itself was refused, and refuses what it cannot check', async () => {
    const { g } = gate({ 'https://example.com/private': 'robots.txt does not allow it', 'https://example.com/down': new Error('engine gone') });
    expect(await g.decide('https://example.com/private', 'GET', 'mainFrame')).toBe('robots.txt does not allow it');
    expect(g.main).toBe('GET https://example.com/private: robots.txt does not allow it');
    expect(await g.decide('https://example.com/down', 'GET', 'xhr')).toBe('the engine did not answer');
    expect(await g.decide('not a url', 'GET', 'xhr')).toBe('not a valid URL');
    expect(g.refuse('https://example.com/sw.js', 'GET', 'service workers are not allowed')).toBe('service workers are not allowed');
    expect(g.count).toBe(3); // the engine counted the robots refusal
  });
});

/** A fake engine for the job stream: each connection gets the next script of chunks, or an error. */
function engine(scripts: (string[] | Error)[]) {
  let connections = 0;
  const client = {
    stream: async (path: string, _headers: Record<string, string>, signal: AbortSignal) => {
      expect(path).toBe('/v1/browser/jobs');
      connections += 1;
      const script = scripts.shift();
      // no more scripts: the connection stays open until the stream is stopped, as a real one would
      if (!script) return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new EngineRequestError('aborted', 'cancelled'))));
      if (script instanceof Error) throw script;
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of script) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
    },
  } as unknown as Pick<EngineClient, 'stream'>;
  return { client, connections: () => connections };
}

const quiet = { info: () => {}, warn: () => {} };
const noSleep = async () => {};
const jobFrame = (job: unknown) => `event: job\ndata: ${JSON.stringify(job)}\n\n`;

describe('JobStream', () => {
  it('hands over valid jobs, skips others, and reconnects after a break', async () => {
    const warnings: string[] = [];
    const { client, connections } = engine([
      [': connected\n\n', jobFrame(JOB), jobFrame({ ...JOB, url: 'file:///x' }), 'event: job\ndata: {not json\n\n'],
      new EngineRequestError('engine_unavailable', 'restarting'),
      [jobFrame({ ...JOB, id: 'job_second_one' })],
    ]);
    const jobs: string[] = [];
    const stream = new JobStream(client, (job) => jobs.push(job.id), { info: () => {}, warn: (_s, m) => warnings.push(m) }, { sleep: noSleep });
    await expect.poll(() => jobs).toEqual(['job_0123456789', 'job_second_one']);
    expect(warnings).toEqual(['the engine sent a page job the app does not understand; skipped']);
    expect(connections()).toBe(4);
    stream.stop();
    await stream.done;
  });

  it('stops for good when the engine refuses the app token', async () => {
    const warnings: string[] = [];
    const { client, connections } = engine([new EngineRequestError('forbidden', 'no', 403)]);
    await new JobStream(client, () => {}, { info: () => {}, warn: (_s, m) => warnings.push(m) }, { sleep: noSleep }).done;
    expect(connections()).toBe(1);
    expect(warnings[0]).toContain('refused the page renderer');
  });

  it('stop() ends it', async () => {
    const { client } = engine([]);
    const stream = new JobStream(client, () => {}, quiet, { sleep: noSleep });
    stream.stop();
    await stream.done;
  });
});
