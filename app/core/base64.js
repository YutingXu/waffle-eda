"use strict";
// Standard Base64 for byte payloads. Wire framing, limits, and authorization belong to callers.
globalThis.AtriumBase64 = (() => {
  // Encode complete triples at each boundary so only the last piece can have padding.
  const CHUNK = 24 * 1024;
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let inv = null;
  function decodeTable() {
    if (!inv) {
      inv = new Int16Array(128).fill(-1);
      for (let i = 0; i < 64; i++) inv[B64.charCodeAt(i)] = i;
    }
    return inv;
  }

  /** @param {Uint8Array | ArrayBuffer} input */
  function encode(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    if (typeof btoa === "function") {
      const pieces = [];
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        pieces.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + CHUNK))));
      }
      return pieces.join("");
    }
    const pieces = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      const end = Math.min(bytes.length, offset + CHUNK);
      let chunk = "";
      for (let i = offset; i < end; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64[n & 63] : "=");
      }
      pieces.push(chunk);
    }
    return pieces.join("");
  }

  /** @param {string} text */
  function decode(text) {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
    if (typeof atob === "function") {
      const raw = atob(text), bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
    const clean = String(text).replace(/[\t\n\f\r ]+/g, ""), len = clean.length;
    if (len % 4 === 1) throw Error("Invalid Base64.");
    let pad = 0;
    if (len >= 2 && clean[len - 1] === "=") { pad++; if (clean[len - 2] === "=") pad++; }
    if (pad > 0 && len % 4 !== 0) throw Error("Invalid Base64.");
    const n = len - pad, out = new Uint8Array(Math.floor(n * 3 / 4)), table = decodeTable();
    let bits = 0, value = 0, o = 0;
    for (let i = 0; i < n; i++) {
      const c = clean.charCodeAt(i), v = c < 128 ? table[c] : -1;
      if (v < 0) throw Error("Invalid Base64.");
      value = ((value << 6) | v) & 0xffffff; bits += 6;
      if (bits >= 8) { bits -= 8; out[o++] = (value >> bits) & 255; }
    }
    return out;
  }

  return Object.freeze({encode, decode});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.AtriumBase64;
