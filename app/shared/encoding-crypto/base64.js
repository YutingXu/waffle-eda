"use strict";
// Standard Base64 for byte payloads and bounded PNG data-URI header checks.
globalThis.WaffleBase64 = (() => {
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
    if (typeof text !== "string") throw new TypeError("Invalid Base64.");
    if (typeof Uint8Array.fromBase64 === "function") {
      const bytes = Uint8Array.fromBase64(text), groups = bytes.length / 3;
      // Safari 18 (macOS 15) drops a last character that stands alone and returns the rest: such text was cut off.
      if (Number.isInteger(groups) && text.length > 4 * groups && text.replace(/[\t\n\f\r ]+/g, "").length % 4 === 1) throw Error("Invalid Base64.");
      return bytes;
    }
    if (typeof atob === "function") {
      const raw = atob(text), bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
    const clean = text.replace(/[\t\n\f\r ]+/g, ""), len = clean.length;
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

  /** @param {Uint8Array | ArrayBuffer} input */
  function encodeUrl(input) {
    return encode(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /** @param {string} text @param {{canonical?: boolean}} [opts] */
  function decodeUrl(text, opts) {
    if (typeof text !== "string") throw new TypeError("Invalid base64url.");
    const canonical = opts?.canonical === true, len = text.length;
    if (len % 4 === 1) throw Error("Invalid base64url.");
    if (canonical) {
      if (!/^[A-Za-z0-9-_]*$/.test(text)) throw Error("Invalid base64url.");
    } else {
      if (!/^[A-Za-z0-9-_]*={0,2}$/.test(text)) throw Error("Invalid base64url.");
      if (len > 0 && text.charCodeAt(len - 1) === 61 && len % 4 !== 0) throw Error("Invalid base64url.");
    }
    if (len === 0) return new Uint8Array(0);
    const std = text.replace(/-/g, "+").replace(/_/g, "/");
    if (canonical) {
      const rem = len & 3;
      if (rem === 2 || rem === 3) {
        const last = decodeTable()[std.charCodeAt(len - 1)];
        if (last < 0 || (last & (rem === 2 ? 15 : 3)) !== 0) throw Error("Invalid base64url.");
      }
    }
    return decode(std);
  }

  function pngDataUri(uri, {maxLength = 1000000, maxSide = 512, minEncodedLength = 32} = {}) {
    const prefix = "data:image/png;base64,";
    if (typeof uri !== "string" || uri.length > maxLength || !uri.startsWith(prefix)) return null;
    const data = uri.slice(prefix.length);
    if (data.length < minEncodedLength || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
    try {
      const bytes = decode(data.slice(0, 32));
      if (bytes.length < 24) return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
          view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
      const w = view.getUint32(16), h = view.getUint32(20);
      return w > 0 && w <= maxSide && h > 0 && h <= maxSide ? uri : null;
    } catch { return null; }
  }

  // The character code of each 6-bit value, for a reader that hashes or scans the encoding of bytes
  // without building its text (callers must not write to it).
  const codes = Uint8Array.from(B64, ch => ch.charCodeAt(0));

  return Object.freeze({encode, decode, encodeUrl, decodeUrl, pngDataUri, codes});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleBase64;
