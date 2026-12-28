// Serves this folder's site at http://127.0.0.1:4173 (`npm run dev -- 5000` or PORT changes the port). Only this
// computer can reach it.
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webp': 'image/webp',
};

export function handler(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  if (rel === '' || rel.endsWith(sep)) rel += 'index.html';
  const file = join(root, rel);
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  stat(file)
    .then((s) => (s.isDirectory() ? join(file, 'index.html') : file))
    .then(async (path) => {
      const body = await readFile(path);
      res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body);
    })
    .catch(() => res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'));
}

export function serve(port = Number(process.env.PORT ?? 4173)) {
  return new Promise((resolve) => {
    const server = createServer(handler).listen(port, '127.0.0.1', () => resolve(server));
  });
}

// run as `node server.mjs [port]`, not imported by the tests (paths compared with symlinks resolved)
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const server = await serve(Number(process.argv[2] ?? process.env.PORT ?? 4173));
  console.log(`Serving on http://localhost:${server.address().port}/`);
}
