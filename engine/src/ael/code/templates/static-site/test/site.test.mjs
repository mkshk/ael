import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '../server.mjs';

test('the home page is served', async () => {
  const server = await serve(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<title>[^<]+<\/title>/);
  } finally {
    server.close();
  }
});

test('files outside the site are not served', async () => {
  const server = await serve(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/..%2fpackage.json`);
    assert.notEqual(res.status, 200);
  } finally {
    server.close();
  }
});
