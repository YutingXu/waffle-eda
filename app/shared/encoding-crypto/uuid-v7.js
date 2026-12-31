"use strict";

// RFC 9562 UUIDv7. The logical clock never moves backwards, even on counter overflow.
globalThis.WaffleUUID = (() => {
  const maxTime = 0xffffffffffff;
  const maxTail = (1n << 74n) - 1n;
  const LO_MAX = 0xffffffffffff;
  const HI_MAX = 0x3ffffff;

  function create(now, tailSeed) {
    let time = -1, hi = 0, lo = 0, stampPrefix = "";
    const setTail = seed => {
      const t = seed & maxTail;
      lo = Number(t & 0xffffffffffffn);
      hi = Number(t >> 48n);
    };
    const updateStamp = () => {
      const s = time.toString(16).padStart(12, "0");
      stampPrefix = s.slice(0, 8) + "-" + s.slice(8) + "-";
    };
    return () => {
      const ms = now();
      if (!Number.isFinite(ms)) throw new RangeError("Invalid UUIDv7 timestamp.");
      const measured = Math.max(0, Math.min(maxTime, Math.trunc(ms)));
      if (measured > time) {
        setTail(tailSeed());
        time = measured;
        updateStamp();
      } else if (lo < LO_MAX) {
        lo++;
      } else if (hi < HI_MAX) {
        lo = 0;
        hi++;
      } else {
        if (time === maxTime) throw new RangeError("UUIDv7 timestamp and counter exhausted.");
        setTail(tailSeed());
        time++;
        updateStamp();
      }
      const version = 0x7000 | (hi >>> 14);
      const variant = 0x8000 | (hi & 0x3fff);
      return stampPrefix + version.toString(16) + "-" + variant.toString(16) + "-" + lo.toString(16).padStart(12, "0");
    };
  }

  // Bare headless engines start with independent OS entropy supplied by their host.
  const seed = globalThis.__waffleUUIDSeed;
  delete globalThis.__waffleUUIDSeed;
  const initial = typeof seed === "string" && /^[0-9a-f]{20}$/.test(seed) ? BigInt("0x" + seed) : null;
  let crypto = globalThis.crypto;
  if (!crypto && initial === null && typeof require === "function") {
    const nodeRequire = require;
    crypto = /** @type {{webcrypto: Crypto}} */ (nodeRequire("node:crypto")).webcrypto;
  }
  const pool = new Uint8Array(256);
  let poolPos = pool.length;
  const next = create(() => Date.now(), () => {
    if (crypto?.getRandomValues) {
      if (poolPos + 10 > pool.length) { crypto.getRandomValues(pool); poolPos = 0; }
      let tail = 0n;
      for (let i = 0; i < 10; i++) tail = tail << 8n | BigInt(pool[poolPos++]);
      return tail;
    }
    if (initial !== null) return initial;
    throw Error("Secure UUIDv7 entropy is unavailable.");
  });
  const isV7 = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

  // Deterministic RFC 4122 UUIDv5 under Waffle's namespace (2777f222-749b-4685-a1d8-4996d0fa5821).
  // Pure-JS UTF-8 avoids requiring TextEncoder in bare headless/JSC/vm contexts.
  function utf8(s) {
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00); i++; }
        else c = 0xfffd;
      } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return Uint8Array.from(out);
  }
  const NS = Uint8Array.from([0x27, 0x77, 0xf2, 0x22, 0x74, 0x9b, 0x46, 0x85, 0xa1, 0xd8, 0x49, 0x96, 0xd0, 0xfa, 0x58, 0x21]);
  const W = new Int32Array(80), HEX = Array.from({length: 256}, (_, i) => (i < 16 ? "0" : "") + i.toString(16));
  let block = new Uint8Array(128), blockView = new DataView(block.buffer);
  const byteHex = (v, s) => HEX[(v >>> s) & 255];
  function v5(name) {
    const text = utf8(String(name ?? "")), length = 16 + text.length, size = Math.ceil((length + 9) / 64) * 64;
    if (block.length < size) { block = new Uint8Array(size * 2); blockView = new DataView(block.buffer); }
    const input = block, view = blockView;
    input.fill(0, 0, size); input.set(NS); input.set(text, 16); input[length] = 128; view.setUint32(size - 4, length * 8);
    let h0 = 0x67452301, h1 = 0xefcdab89 | 0, h2 = 0x98badcfe | 0, h3 = 0x10325476, h4 = 0xc3d2e1f0 | 0;
    for (let p = 0; p < size; p += 64) {
      for (let i = 0; i < 16; i++) W[i] = view.getInt32(p + i * 4);
      for (let i = 16; i < 80; i++) { const x = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16]; W[i] = (x << 1) | (x >>> 31); }
      let a = h0, b = h1, c = h2, d = h3, e = h4, t = 0;
      for (let i = 0; i < 20; i++) { t = (((a << 5) | (a >>> 27)) + ((b & c) | (~b & d)) + e + 0x5a827999 + W[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 20; i < 40; i++) { t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ed9eba1 + W[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 40; i < 60; i++) { t = (((a << 5) | (a >>> 27)) + ((b & c) | (b & d) | (c & d)) + e + 0x8f1bbcdc + W[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      for (let i = 60; i < 80; i++) { t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0xca62c1d6 + W[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    return byteHex(h0, 24) + byteHex(h0, 16) + byteHex(h0, 8) + byteHex(h0, 0) + "-" +
      byteHex(h1, 24) + byteHex(h1, 16) + "-" + HEX[((h1 >>> 8) & 15) | 80] + byteHex(h1, 0) + "-" +
      HEX[((h2 >>> 24) & 63) | 128] + byteHex(h2, 16) + "-" +
      byteHex(h2, 8) + byteHex(h2, 0) + byteHex(h3, 24) + byteHex(h3, 16) + byteHex(h3, 8) + byteHex(h3, 0);
  }
  return {next, isV7, v5, create};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleUUID;
