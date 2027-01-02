"use strict";

// Synchronous SHA-256 for byte views and persistent text identities.
globalThis.WaffleSHA256 = (() => {
  const K = Int32Array.of(
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2);
  const words = new Int32Array(64), padded = new Uint8Array(128); // Every digest's own scratch, cleared before use.
  const utf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  const nodeProcess = /** @type {any} */ (globalThis).process;
  let nodeHash = null;
  if (typeof require === "function" && nodeProcess?.versions?.node) {
    const nodeRequire = require;
    nodeHash = /** @type {{createHash: (alg: string) => any}} */ (nodeRequire("node:crypto")).createHash;
  }
  function bytes(input) {
    if (nodeHash) return nodeHash("sha256").update(input).digest("hex");
    const len = input.length, rest = len % 64, last = len - rest;
    const padLen = rest < 56 ? 64 : 128;
    const padding = padded.subarray(0, padLen);
    padding.fill(0);
    padding.set(input.subarray(last));
    padding[rest] = 0x80;
    const bits = len * 8;
    const hi = Math.floor(bits / 0x100000000), lo = bits >>> 0;
    padding[padLen - 8] = hi >>> 24; padding[padLen - 7] = hi >>> 16; padding[padLen - 6] = hi >>> 8; padding[padLen - 5] = hi;
    padding[padLen - 4] = lo >>> 24; padding[padLen - 3] = lo >>> 16; padding[padLen - 2] = lo >>> 8; padding[padLen - 1] = lo;

    let s0h = 0x6a09e667, s1h = 0xbb67ae85, s2h = 0x3c6ef372, s3h = 0xa54ff53a;
    let s4h = 0x510e527f, s5h = 0x9b05688c, s6h = 0x1f83d9ab, s7h = 0x5be0cd19;
    // Use the original view for complete blocks and at most two blocks of scratch padding.
    for (let offset = 0; offset < last + padLen; offset += 64) {
      const src = offset < last ? input : padding;
      let p = offset < last ? offset : offset - last;
      for (let i = 0; i < 16; i++, p += 4)
        words[i] = (src[p] << 24) | (src[p + 1] << 16) | (src[p + 2] << 8) | src[p + 3];
      for (let i = 16; i < 64; i++) {
        const x = words[i - 15], y = words[i - 2];
        const s0 = (x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ x >>> 3;
        const s1 = (y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ y >>> 10;
        words[i] = (words[i - 16] + s0 + words[i - 7] + s1) | 0;
      }
      let a = s0h, b = s1h, c = s2h, d = s3h, e = s4h, f = s5h, g = s6h, h = s7h;
      for (let i = 0; i < 64; i++) {
        const s1 = (e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7);
        const s0 = (a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10);
        const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + words[i]) | 0;
        const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      s0h = (s0h + a) | 0; s1h = (s1h + b) | 0; s2h = (s2h + c) | 0; s3h = (s3h + d) | 0;
      s4h = (s4h + e) | 0; s5h = (s5h + f) | 0; s6h = (s6h + g) | 0; s7h = (s7h + h) | 0;
    }
    const hex = x => (x >>> 0).toString(16).padStart(8, "0");
    return hex(s0h) + hex(s1h) + hex(s2h) + hex(s3h) + hex(s4h) + hex(s5h) + hex(s6h) + hex(s7h);
  }

  function utf8(s) {
    if (utf8Encoder) return utf8Encoder.encode(s);
    // Standalone JavaScriptCore historically hashes unpaired code units as
    // written. TextEncoder runtimes continue to use its replacement behavior.
    const out = new Uint8Array(s.length * 3);
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d < 0xe000) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out[n++] = c;
      else if (c < 0x800) { out[n++] = 0xc0 | c >> 6; out[n++] = 0x80 | c & 63; }
      else if (c < 0x10000) { out[n++] = 0xe0 | c >> 12; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
      else { out[n++] = 0xf0 | c >> 18; out[n++] = 0x80 | c >> 12 & 63; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
    }
    return out.subarray(0, n);
  }

  async function bytesAsync(input) {
    const data = input instanceof Uint8Array ? input
      : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    if (globalThis.crypto?.subtle) {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    }
    return bytes(data);
  }

  const text = value => bytes(utf8(value));
  return Object.freeze({bytes, bytesAsync, text});
})();

if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleSHA256;
