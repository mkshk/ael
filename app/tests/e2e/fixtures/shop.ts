// The test shop and the scripted model of the browser specs (browsing.spec.ts for AEL's browser,
// browsing-chrome.spec.ts for Chrome; scripts/test-shop.py is the same site): / links to /account, which needs a
// sign-in at /login, and its form saves a name and an address;
// the planner plans one browser block, and the agent opens the account page, hands the window over to sign in, reads
// the page, fills in the form, saves it and reads the result.
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication, Page } from '@playwright/test';
import { appDir, expectAccessible, sleep } from '../helpers';

export const USER = 'ada';
export const PASSWORD = 'correct-horse-battery';
const SESSION = 'sid-7f3a9c';

export interface Site {
  port: number;
  log: string[];
  saved: { name: string; address: string } | null;
  close(): Promise<void>;
}

/** The test shop: /account needs a sign-in at /login; its form saves a name and an address. */
export async function site(): Promise<Site> {
  const state: Site = { port: 0, log: [], saved: null, close: async () => {} };
  const sockets = new Set<import('node:net').Socket>();
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${body}</main></body></html>`;
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const signedIn = (request.headers.cookie ?? '').includes(`sid=${SESSION}`);
      state.log.push(`${request.method} ${url.pathname}${signedIn ? ' (signed in)' : ''}`);
      const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(body);
      const go = (to: string, headers: Record<string, string> = {}) => response.writeHead(303, { Location: to, ...headers }).end();
      const form = new URLSearchParams(text);
      switch (`${request.method} ${url.pathname}`) {
        case 'GET /robots.txt':
          return response.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nAllow: /\n');
        case 'GET /':
          return html(page('Test shop', `<h1>Test shop</h1><nav aria-label="Shop"><a href="/account">Your account</a> <a href="/login">Sign in</a></nav>`));
        case 'GET /login':
          return html(
            page(
              'Sign in · Test shop',
              `<h1>Sign in</h1><form method="post" action="/login" aria-label="Sign in">
<label>Username <input name="username" autocomplete="username"></label>
<label>Password <input name="password" type="password" autocomplete="current-password"></label>
<button type="submit">Sign in</button></form>`,
            ),
          );
        case 'POST /login':
          if (form.get('username') === USER && form.get('password') === PASSWORD) return go('/account', { 'Set-Cookie': `sid=${SESSION}; Path=/; HttpOnly; SameSite=Lax` });
          return go('/login?wrong=1');
        case 'GET /account':
          if (!signedIn) return go('/login');
          return html(
            page(
              'Your account · Test shop',
              `<h1>Your account</h1>${url.searchParams.has('saved') ? '<p role="status">Saved your details.</p>' : ''}
<form method="post" action="/account" aria-label="Your details">
<label>Full name <input name="name" value="${state.saved?.name ?? ''}"></label>
<label>Address <input name="address" value="${state.saved?.address ?? ''}"></label>
<button type="submit">Save changes</button></form>`,
            ),
          );
        case 'POST /account':
          if (!signedIn) return go('/login');
          state.saved = { name: form.get('name') ?? '', address: form.get('address') ?? '' };
          return go('/account?saved=1');
        default:
          return html(page('Not found', '<p>Nothing here.</p>'), 404);
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = (server.address() as AddressInfo).port;
  state.close = () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  return state;
}

type Message = { role: string; content: string };

/** The planner and the task's agent, as Ollama's /api/chat, told apart by their prompts. The agent goes by turn. */
function reply(messages: Message[], port: number): unknown {
  const system = messages[0]?.content ?? '';
  const site = `localhost:${port}`;
  if (system.startsWith('You plan tasks for AEL')) {
    return {
      name: 'update_address',
      description: 'Update the address on the test shop',
      inputs: [],
      permissions: [{ scope: 'web.act', resources: [site] }],
      blocks: [{ name: 'update', objective: 'Sign in to the test shop, set the full name and the address, and save them', tools: ['browser.*'], ask: true, after: [], output: 'String', turns: 12 }],
      outputs: [{ name: 'result', value: 'update' }],
    };
  }
  if (!system.startsWith('You are an agent inside an AEL task')) return { error: 'unexpected prompt' };
  const last = messages.at(-1)?.content ?? '';
  const turn = Number(/Turn (\d+) of/.exec(last)?.[1] ?? '1');
  const seen = messages.map((m) => m.content).join('\n'); // the snapshot came some turns before
  const ref = (label: string): string | null => new RegExp(`${label}\\\\?" \\[(e\\d+)\\]`).exec(seen)?.[1] ?? null;
  const call = (say: string, tool: string, args: Record<string, unknown>) => ({ say, action: 'call', calls: [{ tool, args }] });
  switch (turn) {
    case 1:
      return call('Opening the account page', 'browser.open', { url: `http://${site}/account` });
    case 2:
      return call('The site wants a sign-in: handing you the window', 'human.handoff', { reason: 'Sign in to the test shop, then press Hand back.' });
    case 3:
      return call('Reading the account page', 'browser.snapshot', {});
    case 4: {
      const name = ref('Full name');
      const address = ref('Address');
      if (!name || !address) return { say: 'No form', action: 'finish', result: `no form in: ${last.slice(0, 300)}` };
      return call('Filling in the details', 'browser.fill', { fields: [{ ref: name, value: 'Ada Lovelace' }, { ref: address, value: '12 Analytical Way' }] });
    }
    case 5: {
      const save = ref('Save changes');
      if (!save) return { say: 'No button', action: 'finish', result: 'no Save button' };
      return call('Saving', 'browser.click', { ref: save });
    }
    case 6:
      return call('Checking it saved', 'browser.read', {});
    default:
      return { say: 'Done', action: 'finish', result: last.includes('Saved your details') ? 'Saved the new address' : 'It did not save' };
  }
}

export async function scriptedModel(port: () => number): Promise<{ url: string; prompts: string[]; bodies: string[]; close(): Promise<void> }> {
  const prompts: string[] = [];
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      const route = `${req.method} ${req.url?.split('?')[0]}`;
      res.setHeader('content-type', 'application/json');
      if (route === 'GET /api/version') return res.end(JSON.stringify({ version: '0.40.25' }));
      if (route === 'GET /api/tags') return res.end(JSON.stringify({ models: [{ name: 'scripted:1', model: 'scripted:1', size: 1, digest: 'f'.repeat(64) }] }));
      if (route !== 'POST /api/chat') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'not found' }));
      }
      bodies.push(text);
      const body = JSON.parse(text) as { model: string; messages: Message[] };
      prompts.push((body.messages[0]?.content ?? '').slice(0, 40));
      const answer = reply(body.messages, port());
      const content = typeof answer === 'string' ? answer : JSON.stringify(answer);
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 40 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: own } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${own}`, prompts, bodies, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A page of the app's windows: the task window's bar, or a tab showing the site. */
export async function windowPage(app: ElectronApplication, match: (url: string) => boolean): Promise<Page> {
  for (let i = 0; i < 150; i += 1) {
    const found = app.windows().find((p) => match(p.url()));
    if (found) return found;
    await sleep(200);
  }
  throw new Error(`no page matched; open: ${app.windows().map((p) => p.url()).join(', ')}`);
}

/**
 * The site's tab: it is in AEL's browser profile, a Chromium context of its own that Playwright does not reach, so
 * the person's part runs in it through the main process. Returns what `script` evaluates to in the page.
 */
export async function inTab<T>(app: ElectronApplication, prefix: string, script: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const found = await app.evaluate(
      async ({ webContents }, { prefix, script }) => {
        const tab = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(prefix));
        return tab ? { value: (await tab.executeJavaScript(script, true)) as unknown } : null;
      },
      { prefix, script },
    );
    if (found) return found.value as T;
    await sleep(200);
  }
  const open = await app.evaluate(({ webContents }) => webContents.getAllWebContents().map((c) => c.getURL()));
  throw new Error(`no tab at ${prefix}; open: ${open.join(', ')}`);
}

/** The bar's light and dark screenshots (it has no app theme attribute of its own: the system's scheme decides). */
export async function barShots(bar: Page, name: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await bar.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await sleep(150);
    await bar.screenshot({ path: path.join(appDir, 'test-results', 'screenshots', `${name}-${scheme}.png`) });
    await expectAccessible(bar, `${name}-${scheme}`);
  }
  await bar.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
}
