import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthCallback } from '../../../src/main/auth/callback';
import { LoopbackServer, page } from '../../../src/main/auth/loopback';

const servers: LoopbackServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

function server(onCallback = vi.fn(async (_: AuthCallback) => ({ ok: true, title: 'You are signed in', message: 'Close this tab.' }))) {
  const s = new LoopbackServer({ onCallback, log: () => {} });
  servers.push(s);
  return { s, onCallback };
}

/** A raw request, so the test controls the Host header (fetch does not let it). */
function request(port: number, path: string, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const CODE = '6c4b1f0e-1f7a-4c9e-a1f2-3b4c5d6e7f80';

describe('LoopbackServer', () => {
  it('listens on 127.0.0.1 and hands the code over', async () => {
    const { s, onCallback } = server();
    const port = await s.start();
    expect(await s.start()).toBe(port);
    const res = await request(port, `/auth/callback?code=${CODE}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain('You are signed in');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(onCallback).toHaveBeenCalledWith({ kind: 'code', code: CODE });
  });

  it('answers a failed sign-in with 400 and the reason', async () => {
    const { s } = server(vi.fn(async () => ({ ok: false, title: 'This link did not work', message: 'Send a new one.' })));
    const port = await s.start();
    const res = await request(port, `/auth/callback?code=${CODE}`);
    expect(res.status).toBe(400);
    expect(res.body).toContain('Send a new one.');
  });

  it('refuses another Host (DNS rebinding), path or method, and links that are not sign-in links', async () => {
    const { s, onCallback } = server();
    const port = await s.start();
    expect((await request(port, `/auth/callback?code=${CODE}`, { host: `evil.example:${port}` })).status).toBe(421);
    expect((await request(port, `/auth/callback?code=${CODE}`, { host: '127.0.0.1:1' })).status).toBe(421);
    expect((await request(port, `/other?code=${CODE}`)).status).toBe(404);
    expect((await request(port, `/auth/callback?code=${CODE}`, { method: 'POST' })).status).toBe(405);
    expect((await request(port, '/auth/callback?nothing=1')).status).toBe(400);
    expect((await request(port, `/auth/callback?code=${CODE}`, { method: 'HEAD' })).status).toBe(200);
    expect(onCallback).not.toHaveBeenCalled();
    expect((await request(port, `/auth/callback?code=${CODE}`, { host: `localhost:${port}` })).status).toBe(200);
    expect(onCallback).toHaveBeenCalledTimes(1);
  });

  it('stops listening when told, and after its time limit', async () => {
    const { s } = server();
    const port = await s.start();
    s.stop();
    expect(s.port).toBeNull();
    await expect(request(port, `/auth/callback?code=${CODE}`)).rejects.toThrow();
    const timed = new LoopbackServer({ onCallback: vi.fn(), log: () => {}, timeoutMs: 50 });
    servers.push(timed);
    await timed.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(timed.port).toBeNull();
  });

  it('escapes the message on its page', () => {
    expect(page({ ok: false, title: '<b>', message: '"x" & <script>' })).toContain('&quot;x&quot; &amp; &lt;script&gt;');
  });
});
