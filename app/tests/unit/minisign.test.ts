// BLAKE2b-512 and minisign verification (main/packs): the RFC's vector, Node's OpenSSL for many lengths,
// and a real minisign 2.0.1 signature (tests/unit/fixtures/minisign: a throwaway key made with
// `minisign -G -E -W`; the manifest is a copy of packs/lead_magnets/manifest.json).
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Blake2b, blake2b512 } from '../../src/main/packs/blake2b';
import { MinisignError, parsePublicKey, parseSignature, verifyMinisign } from '../../src/main/packs/minisign';

const FIXTURES = path.join(__dirname, 'fixtures', 'minisign');
const read = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const manifest = fs.readFileSync(path.join(FIXTURES, 'manifest.json'));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function code(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof MinisignError) return error.code;
    throw error;
  }
  return 'none';
}

describe('BLAKE2b-512', () => {
  it('matches RFC 7693, appendix A ("abc")', () => {
    expect(hex(blake2b512(Buffer.from('abc')))).toBe(
      'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923',
    );
  });

  it.each([0, 1, 3, 63, 64, 127, 128, 129, 255, 256, 257, 1000, 4096, 100_001])('matches OpenSSL for %i bytes', (length) => {
    const data = randomBytes(length);
    expect(hex(blake2b512(data))).toBe(createHash('blake2b512').update(data).digest('hex'));
  });

  it('gives the same hash fed in pieces', () => {
    const data = randomBytes(1000);
    const hash = new Blake2b().update(data.subarray(0, 1)).update(data.subarray(1, 128)).update(data.subarray(128, 129)).update(data.subarray(129)).digest();
    expect(hex(hash)).toBe(hex(blake2b512(data)));
  });

  it('refuses to be used after digest', () => {
    const h = new Blake2b();
    h.digest();
    expect(() => h.update(new Uint8Array(1))).toThrow();
  });
});

describe('minisign', () => {
  const publisher = parsePublicKey(read('publisher.pub'));
  const other = parsePublicKey(read('other.pub'));
  const signature = read('manifest.json.minisig');

  it('reads a public key as minisign prints it', () => {
    expect(publisher.keyId).toBe('F556EDDBDF141DFE');
    expect(publisher.text).toBe('RWT+HRTf2+1W9URNRTCEt3RND6/XN50zw5PcWVhPuAM7nbsphID/e4pU');
    expect(parsePublicKey(publisher.text).keyId).toBe(publisher.keyId);
    expect(publisher.key).toHaveLength(32);
  });

  it('verifies a minisign 2.0.1 signature and gives the trusted comment', () => {
    expect(parseSignature(signature).keyId).toBe('F556EDDBDF141DFE');
    expect(verifyMinisign(manifest, signature, publisher)).toEqual({ trustedComment: 'AEL test publisher: lead_magnets 1.0.0' });
  });

  it('verifies the minisign release key\u2019s own signature form', () => {
    // minisign's release key (https://github.com/jedisct1/minisign): its id, read the same way.
    expect(parsePublicKey('RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3').keyId).toMatch(/^[0-9A-F]{16}$/);
  });

  it('refuses a changed file', () => {
    const changed = Buffer.from(manifest);
    changed[10] = changed[10]! ^ 1;
    expect(code(() => verifyMinisign(changed, signature, publisher))).toBe('invalid');
    expect(code(() => verifyMinisign(Buffer.concat([manifest, Buffer.from('\n')]), signature, publisher))).toBe('invalid');
  });

  it('refuses a changed trusted comment', () => {
    const lines = signature.split('\n');
    lines[2] = 'trusted comment: AEL test publisher: lead_magnets 9.9.9';
    expect(code(() => verifyMinisign(manifest, lines.join('\n'), publisher))).toBe('invalid');
  });

  it('refuses a signature by another key, and another key with the same id', () => {
    expect(code(() => verifyMinisign(manifest, signature, other))).toBe('wrong_key');
    expect(code(() => verifyMinisign(manifest, signature, { ...other, keyId: publisher.keyId }))).toBe('invalid');
  });

  it('refuses the legacy form', () => {
    expect(code(() => parseSignature(read('manifest.json.legacy.minisig')))).toBe('legacy');
  });

  it.each([
    ['', 'bad_signature'],
    ['untrusted comment: x\nnot base64!\ntrusted comment: y\nAAAA', 'bad_signature'],
    ['untrusted comment: x\nRUQ=\ntrusted comment: y\nAAAA', 'bad_signature'],
    ['comment\nRUQ=\ntrusted comment: y\nAAAA', 'bad_signature'],
  ])('refuses a malformed signature file %#', (text, expected) => {
    expect(code(() => parseSignature(text))).toBe(expected);
  });

  it.each(['', 'two\nlines', 'RWQ=', 'not base64!', Buffer.from('xx' + 'a'.repeat(40)).toString('base64')])('refuses a malformed public key %#', (text) => {
    expect(code(() => parsePublicKey(text))).toBe('bad_key');
  });
});
