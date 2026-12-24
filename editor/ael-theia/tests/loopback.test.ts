import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { listenIpv6Loopback } from '../src/node/loopback.js';

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

function server(): Promise<http.Server> {
  const s = http.createServer((_req, res) => res.end('editor'));
  closers.push(() => s.close());
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

function get(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    http.get({ host, port, path: '/', family: host.includes(':') ? 6 : 4 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

describe('the IPv6 loopback relay', () => {
  it('serves [::1]:<port> from the same server, or says there is no IPv6 loopback', async () => {
    const s = await server();
    const port = (s.address() as net.AddressInfo).port;
    const { result, close } = await listenIpv6Loopback(s, port);
    closers.push(close);
    expect(['bound', 'none']).toContain(result);
    if (result === 'none') return;
    expect(await get('::1', port)).toBe('editor');
    expect(await get('127.0.0.1', port)).toBe('editor');
  });

  it('reports a port that another program holds on [::1]', async () => {
    const squatter = net.createServer((socket) => socket.end('squatter'));
    closers.push(() => squatter.close());
    const listening = await new Promise<boolean>((resolve) => {
      squatter.once('error', () => resolve(false));
      squatter.listen({ host: '::1', port: 0, ipv6Only: true }, () => resolve(true));
    });
    if (!listening) return; // no IPv6 loopback here
    const port = (squatter.address() as net.AddressInfo).port;
    const s = http.createServer();
    closers.push(() => s.close());
    const free4 = await new Promise<boolean>((resolve) => {
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!free4) return; // the IPv4 side happens to be taken too
    expect((await listenIpv6Loopback(s, port)).result).toBe('in-use');
  });
});
