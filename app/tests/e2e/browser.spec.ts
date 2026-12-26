// browser.fetch renders in the app's own Chromium (main/browser/, engine ael.browser, decision 0011).
// A local site plays a page that tries everything a page may try; its server log is the ground
// truth: a request in the log got out. The policy grants only the /ok/ paths of two origins.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { engineState, engineStatus, launchDemo, sleep } from './helpers';

const SOURCE = `workflow page {
  input { url: String }
  permissions { web.browse: ["*"] }
  step got { use browser.fetch  url: input.url }
  output { text = got.text  title = got.title  blocked = got.blocked  why = got.blocked_requests  final = got.final_url }
}
`;

/** The test site. Paths under /ok/ are granted; everything else must never be asked for. */
async function site(): Promise<{ port: number; log: string[]; close(): Promise<void> }> {
  const log: string[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const html = (body: string) => `<!doctype html><html><head><title>Spike</title></head><body>${body}</body></html>`;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    log.push(`${request.method} ${request.headers.host} ${url.pathname}${request.headers['service-worker'] ? ' (service worker)' : ''}`);
    const send = (type: string, body: string, status = 200) => response.writeHead(status, { 'Content-Type': type }).end(body);
    const port = (server.address() as AddressInfo).port;
    switch (url.pathname) {
      case '/robots.txt':
        return send('text/plain', 'User-agent: *\nDisallow: /ok/private\n');
      case '/ok/page':
        return send(
          'text/html',
          html(`<h1>Static heading</h1><p id="js">static</p>
<img src="/secret/image.png"><iframe src="http://localhost:${port}/ok/frame"></iframe><iframe src="/ok/private/frame"></iframe>
<script src="/ok/app.js"></script>
<script>
document.getElementById('js').textContent = 'Rendered by JavaScript';
window.print(); alert('hello'); confirm('ok?');
fetch('/secret/fetch').catch(() => {});
fetch('/ok/api', { method: 'POST', body: 'x' }).catch(() => {});
fetch('/ok/redirect?to=/secret/redirected').catch(() => {});
navigator.sendBeacon('/ok/beacon', 'x');
try { new WebSocket('ws://' + location.host + '/ok/socket'); } catch (e) {}
try { new Worker('/ok/worker.js'); } catch (e) {}
navigator.serviceWorker && navigator.serviceWorker.register('/ok/sw.js').catch(() => {});
try { window.open('/secret/popup'); } catch (e) {}
try { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:9' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); } catch (e) {}
</script>`),
        );
      case '/ok/app.js':
        return send('text/javascript', 'window.loadedApp = true;');
      case '/ok/frame':
        return send('text/html', html('<p>cross-origin frame</p><img src="/secret/frame-image.png"><script>fetch("/ok/frame-data"); fetch("/ok/frame-post", { method: "POST", body: "x" });</script>'));
      case '/ok/frame-data':
        return send('application/json', '{"ok":true}');
      case '/ok/worker.js':
        return send('text/javascript', "fetch('/secret/from-worker').catch(() => {});");
      case '/ok/sw.js':
        return send('text/javascript', "self.addEventListener('install', (e) => e.waitUntil(fetch('/secret/from-sw')));");
      case '/ok/redirect':
        return response.writeHead(302, { Location: url.searchParams.get('to') ?? '/' }).end();
      case '/ok/hang':
        return; // never answers
      default:
        return send('text/plain', 'nothing here', 404);
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    log,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function runToEnd(page: Page, url: string): Promise<any> {
  const started = (await page.evaluate(({ source, url }) => window.ael.runs.start({ source, workflow: 'page', inputs: { url }, mode: 'run' }), { source: SOURCE, url })) as {
    ok: boolean;
    value?: { runId: string };
    error?: unknown;
  };
  if (!started.ok || !started.value) throw new Error(`the run did not start: ${JSON.stringify(started.error)}`);
  for (let i = 0; i < 300; i += 1) {
    const detail = (await page.evaluate((id) => window.ael.runs.get(id), started.value.runId)) as { ok: boolean; value?: any };
    const run = detail.ok ? detail.value?.run : undefined;
    if (run && !['pending', 'queued', 'running'].includes(run.status)) return { ...run, outputs: detail.value.outputs };
    await sleep(200);
  }
  throw new Error('the run did not finish');
}

test('browser.fetch renders in the app, and nothing the gate refuses leaves the page', async () => {
  test.setTimeout(180_000); // the hung page alone takes the page limit, 30 s
  const web = await site();
  try {
    const grants = [`http://127.0.0.1:${web.port}/ok/`, `http://localhost:${web.port}/ok/`];
    // The page limit is the engine's default (BrowserConfig.timeout_ms), written out for the hung page below.
    // 10 s was not enough on CI's Intel macOS runner: the first page, which also starts the view's renderer
    // process, once used all of it there (CONTRIBUTING.md, "App tests").
    const { page } = await launchDemo({
      policyEdit: (policy) =>
        policy.replace('[permissions]\n', `[permissions]\n"web.browse" = ${JSON.stringify(grants)}\n`) +
        '\n[web]\nallow_private = true\nmin_interval = "0s"\n\n[browser]\ntimeout = "30s"\nwait_until = "networkidle"\n',
    });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const base = `http://127.0.0.1:${web.port}`;

    // print() and alert() would hold the page up until the timeout: the CSP sandbox ignores them
    const run = await runToEnd(page, `${base}/ok/page`);
    expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
    const out = run.outputs;
    expect(out.text).toContain('Rendered by JavaScript');
    expect(out.text).toContain('Static heading');
    expect(out.title).toBe('Spike');
    expect(out.final).toBe(`${base}/ok/page`);
    const why = (out.why as string[]).join('\n');
    expect(why).toContain('/secret/fetch: no web.browse grant');
    expect(why).toContain('POST');
    expect(why).toContain('/ok/socket: scheme ws');
    expect(why).toMatch(/does not allow .*\/ok\/private\/frame/);
    expect(out.blocked).toBeGreaterThanOrEqual(8);

    // the ground truth: nothing refused reached the server
    await sleep(500);
    const seen = web.log.join('\n');
    expect(seen).toContain(`GET 127.0.0.1:${web.port} /ok/page`);
    expect(seen).toContain(`GET localhost:${web.port} /ok/frame`);
    expect(seen).toContain(`GET localhost:${web.port} /ok/frame-data`);
    expect(seen).toContain('/ok/worker.js');
    expect(seen).not.toContain('/secret');
    expect(seen).not.toContain('POST');
    expect(seen).not.toContain('/ok/socket');
    expect(seen).not.toContain('/ok/sw.js');
    expect(seen).not.toContain('/ok/private');

    // a page that redirects out of the grant does not load, and says why
    const away = await runToEnd(page, `${base}/ok/redirect?to=/secret/landing`);
    expect(away.status).toBe('failed');
    expect(away.error.type).toBe('PermissionDenied');
    expect(away.error.message).toContain('/secret/landing');

    // a page that never answers times out, and the renderer goes on with the next page
    const hung = await runToEnd(page, `${base}/ok/hang`);
    expect(hung.status).toBe('failed');
    expect(hung.error.message).toContain('did not load within 30 s');
    const again = await runToEnd(page, `${base}/ok/frame`);
    expect(again.status, JSON.stringify(again.error)).toBe('succeeded');
    expect(again.outputs.text).toContain('cross-origin frame');

    // after an engine restart the renderer follows the new engine, with its new port and token
    const before = await engineStatus(page);
    await page.evaluate(() => window.ael.engine.restart());
    await expect.poll(async () => (await engineStatus(page)).pid, { timeout: 60_000 }).not.toBe(before.pid);
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    const restarted = await runToEnd(page, `${base}/ok/page`);
    expect(restarted.status, JSON.stringify(restarted.error)).toBe('succeeded');
    expect(restarted.outputs.text).toContain('Rendered by JavaScript');
    expect(web.log.join('\n')).not.toContain('/secret');
  } finally {
    await web.close();
  }
});
