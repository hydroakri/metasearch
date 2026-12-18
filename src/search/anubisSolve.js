// Proof-of-work solver for Anubis ("fast" algorithm): find a nonce so that
// sha256(randomData + nonce), as hex, starts with `difficulty` zeros.
//
// randomData is 128 characters, two whole SHA-256 blocks, so the state after
// them is computed once and each try compresses only the last block. A
// general hash call (crypto.createHash) redoes all three blocks and builds a
// hex string every time: about 1.8us a try against 0.4us here, which is 0.6s
// instead of 3s for the difficulty-5 challenges Startpage sometimes sends.
// Plain JS, so it needs no nodejs_compat. Checked against crypto in its test.

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
];
const W = new Int32Array(64);

// one block, already in W[0..15], from state s into o
function compress(s, o) {
  for (let i = 16; i < 64; i++) {
    const a = W[i - 15];
    const b = W[i - 2];
    W[i] =
      (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)) +
        W[i - 7] +
        ((((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) |
          0) +
        W[i - 16] |
      0;
  }
  let a = s[0];
  let b = s[1];
  let c = s[2];
  let d = s[3];
  let e = s[4];
  let f = s[5];
  let g = s[6];
  let h = s[7];
  for (let i = 0; i < 64; i++) {
    const t1 =
      (h +
        (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) +
        ((e & f) ^ (~e & g)) +
        K[i] +
        W[i]) |
      0;
    const t2 =
      ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) +
        ((a & b) ^ (a & c) ^ (b & c))) |
      0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  o[0] = (s[0] + a) | 0;
  o[1] = (s[1] + b) | 0;
  o[2] = (s[2] + c) | 0;
  o[3] = (s[3] + d) | 0;
  o[4] = (s[4] + e) | 0;
  o[5] = (s[5] + f) | 0;
  o[6] = (s[6] + g) | 0;
  o[7] = (s[7] + h) | 0;
}

const load = (bytes, at) => {
  for (let i = 0; i < 16; i++) {
    const o = at + i * 4;
    W[i] =
      (bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3];
  }
};

const SLICE = 1 << 16;
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

// Returns { hash, nonce }; throws if nothing is found below maxNonce. Hands the
// event loop back every SLICE tries so other requests and timers keep running.
export async function solveAnubis(randomData, difficulty, maxNonce = 4_000_000) {
  if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 64)
    throw new Error("bad anubis difficulty");
  const bytes = new TextEncoder().encode(randomData);
  const whole = bytes.length >> 6;
  const rest = bytes.length & 63;
  const mid = new Int32Array(IV);
  const next = new Int32Array(8);
  for (let b = 0; b < whole; b++) {
    load(bytes, b * 64);
    compress(mid, next);
    mid.set(next);
  }
  const tail = new Uint8Array(128);
  tail.set(bytes.subarray(whole * 64));
  const out = new Int32Array(8);
  const between = new Int32Array(8);

  for (let from = 0; from < maxNonce; from += SLICE) {
    if (from) await turn();
    const to = Math.min(from + SLICE, maxNonce);
    for (let nonce = from; nonce < to; nonce++) {
      const digits = String(nonce);
      const len = rest + digits.length;
      for (let i = 0; i < digits.length; i++)
        tail[rest + i] = digits.charCodeAt(i);
      tail[len] = 0x80;
      const blocks = len + 9 <= 64 ? 1 : 2;
      const total = blocks * 64;
      for (let i = len + 1; i < total; i++) tail[i] = 0;
      const bits = (bytes.length + digits.length) * 8;
      tail[total - 4] = bits >>> 24;
      tail[total - 3] = bits >>> 16;
      tail[total - 2] = bits >>> 8;
      tail[total - 1] = bits;
      if (blocks === 1) {
        load(tail, 0);
        compress(mid, out);
      } else {
        load(tail, 0);
        compress(mid, between);
        load(tail, 64);
        compress(between, out);
      }
      let ok = true;
      for (let d = 0; d < difficulty; d++) {
        if (((out[d >> 3] >>> (28 - 4 * (d & 7))) & 15) !== 0) {
          ok = false;
          break;
        }
      }
      if (ok) {
        let hash = "";
        for (let i = 0; i < 8; i++)
          hash += (out[i] >>> 0).toString(16).padStart(8, "0");
        return { hash, nonce };
      }
    }
  }
  throw new Error("anubis challenge unsolved");
}
