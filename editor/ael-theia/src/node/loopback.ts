// Chromium resolves `localhost` (and `*.webview.localhost`) to both 127.0.0.1 and ::1, and may try
// IPv6 first. The editor server binds 127.0.0.1, so it also takes [::1]:<port> on the same HTTP
// server: otherwise another local program listening there would receive the editor's requests,
// access cookie included. The desktop app does not load the editor from a port that is taken.
import net from 'node:net';
import type { Server } from 'node:http';

export type Ipv6Loopback = 'bound' | 'none' | 'in-use';

/** Listens on [::1]:port and hands each connection to `server`. Resolves with what happened. */
export function listenIpv6Loopback(server: Server, port: number): Promise<{ result: Ipv6Loopback; close(): void }> {
  return new Promise((resolve) => {
    const relay = net.createServer((socket) => server.emit('connection', socket));
    relay.once('error', (error: NodeJS.ErrnoException) => {
      relay.close();
      // No IPv6 loopback on this machine: Chromium cannot reach [::1] either.
      const none = error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT' || error.code === 'EPROTONOSUPPORT' || error.code === 'EINVAL';
      resolve({ result: none ? 'none' : 'in-use', close: () => {} });
    });
    relay.listen({ host: '::1', port, ipv6Only: true, exclusive: true }, () => {
      server.once('close', () => relay.close());
      resolve({ result: 'bound', close: () => relay.close() });
    });
  });
}
