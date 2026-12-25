// BLAKE2b (RFC 7693), unkeyed, for minisign's prehashed signatures (./minisign.ts).
//
// Electron's crypto is BoringSSL, which has no BLAKE2b ("Digest method not supported"), so the app
// carries its own. 64-bit words are pairs of 32-bit halves (low, high) in a Uint32Array, as in the
// RFC's reference code. tests/unit/blake2b.test.ts checks it against the RFC's vector and Node's
// OpenSSL `blake2b512`.

const IV = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
  0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);

const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
/** The 12 rounds' message word indexes, doubled (each 64-bit word is two 32-bit ones). */
const SIGMA2 = new Uint8Array(Array.from({ length: 12 }, (_, r) => SIGMA[r % 10]!.map((i) => i * 2)).flat());

/** v[a] += v[b] (64-bit). */
function add(v: Uint32Array, a: number, b: number): void {
  const lo = v[a]! + v[b]!;
  let hi = v[a + 1]! + v[b + 1]!;
  if (lo >= 0x100000000) hi += 1;
  v[a] = lo;
  v[a + 1] = hi;
}

/** v[a] += (hi:lo) (64-bit). */
function addWord(v: Uint32Array, a: number, lo: number, hi: number): void {
  let low = v[a]! + lo;
  let high = v[a + 1]! + hi;
  if (low >= 0x100000000) {
    low -= 0x100000000;
    high += 1;
  }
  v[a] = low;
  v[a + 1] = high;
}

/** The mixing function G on v[a], v[b], v[c], v[d] with message words m[x], m[y]. */
function mix(v: Uint32Array, m: Uint32Array, a: number, b: number, c: number, d: number, x: number, y: number): void {
  add(v, a, b);
  addWord(v, a, m[x]!, m[x + 1]!);
  let lo = v[d]! ^ v[a]!;
  let hi = v[d + 1]! ^ v[a + 1]!;
  v[d] = hi; // rotate right 32
  v[d + 1] = lo;
  add(v, c, d);
  lo = v[b]! ^ v[c]!;
  hi = v[b + 1]! ^ v[c + 1]!;
  v[b] = (lo >>> 24) ^ (hi << 8); // rotate right 24
  v[b + 1] = (hi >>> 24) ^ (lo << 8);
  add(v, a, b);
  addWord(v, a, m[y]!, m[y + 1]!);
  lo = v[d]! ^ v[a]!;
  hi = v[d + 1]! ^ v[a + 1]!;
  v[d] = (lo >>> 16) ^ (hi << 16); // rotate right 16
  v[d + 1] = (hi >>> 16) ^ (lo << 16);
  add(v, c, d);
  lo = v[b]! ^ v[c]!;
  hi = v[b + 1]! ^ v[c + 1]!;
  v[b] = (hi >>> 31) ^ (lo << 1); // rotate right 63
  v[b + 1] = (lo >>> 31) ^ (hi << 1);
}

export class Blake2b {
  private readonly h = new Uint32Array(16);
  private readonly block = new Uint8Array(128);
  private readonly v = new Uint32Array(32);
  private readonly m = new Uint32Array(32);
  private filled = 0;
  /** Bytes compressed so far (below 2^53, which is far more than a pack holds). */
  private count = 0;
  private finished = false;

  constructor(private readonly outLength = 64) {
    if (!Number.isInteger(outLength) || outLength < 1 || outLength > 64) throw new RangeError('BLAKE2b gives 1 to 64 bytes');
    this.h.set(IV);
    this.h[0] = this.h[0]! ^ 0x01010000 ^ outLength; // parameter block: no key, fanout 1, depth 1
  }

  update(data: Uint8Array): this {
    if (this.finished) throw new Error('the hash was already finished');
    for (let i = 0; i < data.length; i += 1) {
      if (this.filled === 128) {
        this.count += 128;
        this.compress(false);
        this.filled = 0;
      }
      this.block[this.filled++] = data[i]!;
    }
    return this;
  }

  digest(): Uint8Array {
    if (this.finished) throw new Error('the hash was already finished');
    this.finished = true;
    this.count += this.filled;
    this.block.fill(0, this.filled);
    this.compress(true);
    const out = new Uint8Array(this.outLength);
    for (let i = 0; i < this.outLength; i += 1) out[i] = this.h[i >> 2]! >>> (8 * (i & 3));
    return out;
  }

  private compress(last: boolean): void {
    const { v, m, h, block } = this;
    for (let i = 0; i < 16; i += 1) {
      v[i] = h[i]!;
      v[i + 16] = IV[i]!;
    }
    v[24] = v[24]! ^ this.count % 0x100000000;
    v[25] = v[25]! ^ Math.floor(this.count / 0x100000000);
    if (last) {
      v[28] = ~v[28]!;
      v[29] = ~v[29]!;
    }
    for (let i = 0; i < 32; i += 1) {
      const at = i * 4;
      m[i] = block[at]! | (block[at + 1]! << 8) | (block[at + 2]! << 16) | (block[at + 3]! << 24);
    }
    for (let r = 0; r < 12; r += 1) {
      const s = r * 16;
      mix(v, m, 0, 8, 16, 24, SIGMA2[s]!, SIGMA2[s + 1]!);
      mix(v, m, 2, 10, 18, 26, SIGMA2[s + 2]!, SIGMA2[s + 3]!);
      mix(v, m, 4, 12, 20, 28, SIGMA2[s + 4]!, SIGMA2[s + 5]!);
      mix(v, m, 6, 14, 22, 30, SIGMA2[s + 6]!, SIGMA2[s + 7]!);
      mix(v, m, 0, 10, 20, 30, SIGMA2[s + 8]!, SIGMA2[s + 9]!);
      mix(v, m, 2, 12, 22, 24, SIGMA2[s + 10]!, SIGMA2[s + 11]!);
      mix(v, m, 4, 14, 16, 26, SIGMA2[s + 12]!, SIGMA2[s + 13]!);
      mix(v, m, 6, 8, 18, 28, SIGMA2[s + 14]!, SIGMA2[s + 15]!);
    }
    for (let i = 0; i < 16; i += 1) h[i] = h[i]! ^ v[i]! ^ v[i + 16]!;
  }
}

/** BLAKE2b-512 of `data`. */
export function blake2b512(data: Uint8Array): Uint8Array {
  return new Blake2b(64).update(data).digest();
}
