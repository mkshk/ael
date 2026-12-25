// npm-style tarballs for the MCP installer tests: a small ustar writer, so the tests can also make what a
// real archive must never hold (links, paths that climb out, long names).
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';

export interface TarEntrySpec {
  name: string;
  body?: string;
  /** '0' file, '5' folder, '2' symlink, 'x' pax header, 'L' GNU long name. */
  type?: string;
  mode?: number;
}

function header(name: string, size: number, type: string, mode: number): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

export function tar(entries: TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    blocks.push(header(e.name, body.length, e.type ?? '0', e.mode ?? 0o644), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export const tgz = (entries: TarEntrySpec[]): Buffer => zlib.gzipSync(tar(entries));

/** The integrity string npm writes for these bytes. */
export const sri = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

export const REGISTRY_URL = 'https://registry.npmjs.org/';

/** A local MCP server package with one dependency, as AEL's list would pin it. */
export const NOTES_SERVER = (() => {
  const main = tgz([
    { name: 'package/package.json', body: '{"name":"@test/notes-server","version":"1.0.0"}' },
    { name: 'package/dist/index.js', body: '#!/usr/bin/env node\n', mode: 0o755 },
  ]);
  const dep = tgz([{ name: 'package/package.json', body: '{"name":"dep","version":"2.0.0"}' }]);
  const lock = [
    { path: 'node_modules/@test/notes-server', version: '1.0.0', resolved: `${REGISTRY_URL}@test/notes-server/-/notes-server-1.0.0.tgz`, integrity: sri(main) },
    { path: 'node_modules/dep', version: '2.0.0', resolved: `${REGISTRY_URL}dep/-/dep-2.0.0.tgz`, integrity: sri(dep) },
  ];
  return {
    tarballs: { [lock[0]!.resolved]: main, [lock[1]!.resolved]: dep } as Record<string, Buffer>,
    entry: {
      id: 'notes_test',
      name: 'Notes (test)',
      publisher: 'Test',
      description: 'A server for the tests.',
      kind: 'local' as const,
      package: '@test/notes-server',
      version: '1.0.0',
      bin: 'dist/index.js',
      args: ['--root', '{folder}'],
      env: { NOTES_FILE: '{dir}/notes.jsonl' },
      licence: 'MIT',
      source: 'https://example.com/notes',
      size_bytes: 1234,
      lock,
    },
  };
})();
