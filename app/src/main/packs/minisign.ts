// minisign signatures of a pack's manifest.json (docs/decisions/0015, item 4; https://jedisct1.github.io/minisign/).
//
// - A public key is base64("Ed" ‖ key id (8 bytes) ‖ Ed25519 public key (32 bytes)), after an optional
//   "untrusted comment:" line.
// - A signature file is four lines: "untrusted comment: …", base64("ED" ‖ key id ‖ Ed25519 signature of
//   BLAKE2b-512(file)), "trusted comment: …", and the global signature: Ed25519 over the 64 signature
//   bytes followed by the trusted comment's text.
// - Only the prehashed "ED" form is accepted; the legacy "Ed" form (the file itself signed) is refused,
//   as are minisign 2's post-quantum keys.
// - Ed25519 comes from Node's crypto (BoringSSL in Electron has it); BLAKE2b-512 from ./blake2b.ts.
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { blake2b512 } from './blake2b';

export class MinisignError extends Error {
  constructor(
    /** bad_key, bad_signature (cannot be read), legacy, wrong_key, invalid (does not verify). */
    readonly code: 'bad_key' | 'bad_signature' | 'legacy' | 'wrong_key' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

export interface PublicKey {
  /** The 8-byte key id, as minisign prints it: hexadecimal of the little-endian number, upper case. */
  keyId: string;
  key: Uint8Array;
  /** The key's base64 line, as `minisign -P` takes it. */
  text: string;
}

export interface Signature {
  keyId: string;
  untrustedComment: string;
  trustedComment: string;
  signature: Uint8Array;
  globalSignature: Uint8Array;
}

/** Ed25519 SubjectPublicKeyInfo, before the 32 key bytes (RFC 8410). */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_COMMENT = 1024;

function keyIdOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).reverse().toString('hex').toUpperCase();
}

function decode(line: string, what: string, code: 'bad_key' | 'bad_signature'): Buffer {
  const text = line.trim();
  if (!BASE64.test(text) || text.length % 4 !== 0) throw new MinisignError(code, `The ${what} is not base64.`);
  return Buffer.from(text, 'base64');
}

/** A public key, from its base64 line or a minisign .pub file. */
export function parsePublicKey(text: string): PublicKey {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0]?.startsWith('untrusted comment:')) lines.shift();
  if (lines.length !== 1) throw new MinisignError('bad_key', 'Paste the public key: one line of base64, such as RWQf6LRCGA9i5…');
  const line = lines[0]!;
  const bytes = decode(line, 'public key', 'bad_key');
  if (bytes.length !== 42) {
    throw new MinisignError('bad_key', bytes.length > 42 ? 'This is not an Ed25519 key: make one with minisign -G -E.' : 'The public key is too short.');
  }
  if (bytes[0] !== 0x45 || bytes[1] !== 0x64) throw new MinisignError('bad_key', 'This is not an Ed25519 minisign key.'); // "Ed"
  return { keyId: keyIdOf(bytes.subarray(2, 10)), key: new Uint8Array(bytes.subarray(10)), text: line };
}

/** A signature file's four lines. */
export function parseSignature(text: string): Signature {
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length !== 4) throw new MinisignError('bad_signature', 'The signature file is not in minisign format (four lines).');
  const [untrusted, sig, trusted, global] = lines as [string, string, string, string];
  if (!untrusted.startsWith('untrusted comment:')) throw new MinisignError('bad_signature', 'The signature file does not start with an untrusted comment.');
  if (!trusted.startsWith('trusted comment: ')) throw new MinisignError('bad_signature', 'The signature file has no trusted comment.');
  const bytes = decode(sig, 'signature', 'bad_signature');
  if (bytes.length !== 74) throw new MinisignError('bad_signature', 'The signature is not an Ed25519 minisign signature.');
  const algorithm = bytes.subarray(0, 2).toString('latin1');
  if (algorithm === 'Ed') throw new MinisignError('legacy', 'The pack is signed in minisign\u2019s legacy format: sign it again with a current minisign.');
  if (algorithm !== 'ED') throw new MinisignError('bad_signature', 'The signature is not an Ed25519 minisign signature.');
  const globalBytes = decode(global, 'global signature', 'bad_signature');
  if (globalBytes.length !== 64) throw new MinisignError('bad_signature', 'The global signature is not 64 bytes.');
  const trustedComment = trusted.slice('trusted comment: '.length);
  if (trustedComment.length > MAX_COMMENT || untrusted.length > MAX_COMMENT) throw new MinisignError('bad_signature', 'A comment in the signature file is too long.');
  return {
    keyId: keyIdOf(bytes.subarray(2, 10)),
    untrustedComment: untrusted.slice('untrusted comment:'.length).trim(),
    trustedComment,
    signature: new Uint8Array(bytes.subarray(10)),
    globalSignature: new Uint8Array(globalBytes),
  };
}

function keyObject(key: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, key]), format: 'der', type: 'spki' });
}

/**
 * Checks `signature` (a .minisig file's text) for `data` with `key`. Returns the trusted comment;
 * throws MinisignError when the signature is for another key or does not verify.
 */
export function verifyMinisign(data: Uint8Array, signature: string | Signature, key: PublicKey): { trustedComment: string } {
  const sig = typeof signature === 'string' ? parseSignature(signature) : signature;
  if (sig.keyId !== key.keyId) throw new MinisignError('wrong_key', `The signature is by key ${sig.keyId}, not ${key.keyId}.`);
  const pub = keyObject(key.key);
  if (!verifySignature(null, blake2b512(data), pub, sig.signature)) {
    throw new MinisignError('invalid', 'The signature does not match the file: the pack was changed after it was signed.');
  }
  const signed = Buffer.concat([Buffer.from(sig.signature), Buffer.from(sig.trustedComment, 'utf8')]);
  if (!verifySignature(null, signed, pub, sig.globalSignature)) {
    throw new MinisignError('invalid', 'The trusted comment was changed after the pack was signed.');
  }
  return { trustedComment: sig.trustedComment };
}
