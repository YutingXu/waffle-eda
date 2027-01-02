"use strict";
if (!globalThis.WaffleZip && typeof require === "function") require("./zip.js");
if (!globalThis.WaffleZipDeflate && typeof require === "function") require("./vendor/zipjs-deflate.js");

// Raw DEFLATE (RFC 1951) codec for binary transport payloads.
// Uses native CompressionStream/DecompressionStream("deflate-raw") when supported, with a
// pull-paced zip-bomb-safe streaming reader; for WebKit runtimes that lack "deflate-raw",
// compressFallback yields with WaffleZipDeflate and decompressFallback uses bounded WaffleZip.inflate.
globalThis.WaffleDeflateRaw = (() => {
  const G = globalThis;
  const DEFAULT_MAX_OUT = 8 * 1024 * 1024;
  const COMPRESS_SLICE = 64 * 1024;
  const FALLBACK_SLICE = 256 * 1024;
  const YIELD_MS = 8;

  const now = () => G.performance?.now?.() ?? Date.now();
  let nativeCached = null;

  function hasNative() {
    if (nativeCached !== null) return nativeCached;
    try {
      new CompressionStream("deflate-raw");
      new DecompressionStream("deflate-raw");
      nativeCached = true;
    } catch { /* silent: probe */
      nativeCached = false;
    }
    return nativeCached;
  }

  function asBytes(input) {
    if (input instanceof Uint8Array) return input;
    throw Error("Expected Uint8Array input.");
  }

  function checkMaxOut(maxOut) {
    const limit = maxOut === undefined ? DEFAULT_MAX_OUT : maxOut;
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid maxOut limit.");
    return limit;
  }

  function concat(parts, total) {
    if (parts.length === 1 && parts[0].byteLength === total) return parts[0];
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.byteLength; }
    return out;
  }

  function pullSource(bytes, sliceBytes, aborted) {
    let offset = 0;
    return new ReadableStream({
      pull(controller) {
        if (aborted.flag || offset >= bytes.byteLength) { controller.close(); return; }
        const end = Math.min(bytes.byteLength, offset + sliceBytes);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      },
      cancel() { aborted.flag = true; }
    });
  }

  async function compressNative(bytes, sliceBytes) {
    const aborted = {flag: false};
    const reader = pullSource(bytes, sliceBytes, aborted).pipeThrough(new CompressionStream("deflate-raw")).getReader();
    const parts = [];
    let total = 0;
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (value && value.byteLength) { parts.push(value); total += value.byteLength; }
      }
    } finally {
      aborted.flag = true;
      reader.releaseLock();
    }
    return concat(parts, total);
  }

  async function decompressNative(bytes, maxOut) {
    const aborted = {flag: false};
    const sliceBytes = Math.min(4096, Math.max(512, Math.ceil(maxOut / 512)));
    const reader = pullSource(bytes, sliceBytes, aborted).pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const parts = [];
    let total = 0;
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          total += value.byteLength;
          if (total > maxOut) {
            aborted.flag = true;
            await reader.cancel().catch(() => { /* silent: best-effort-cleanup */ });
            throw Error("Decompressed payload exceeds limit.");
          }
          parts.push(value);
        }
      }
    } finally {
      aborted.flag = true;
      reader.releaseLock();
    }
    return concat(parts, total);
  }

  async function compressFallback(input, opts = {}) {
    const bytes = asBytes(input);
    const level = opts.level ?? (bytes.byteLength >= 256 * 1024 ? 1 : 6);
    const sliceBytes = Number.isSafeInteger(opts.sliceBytes) && opts.sliceBytes > 0 ? opts.sliceBytes : FALLBACK_SLICE;
    const def = new G.WaffleZipDeflate({level, chunkSize: Math.min(sliceBytes, 64 * 1024)});
    const parts = [];
    let total = 0, lastYield = now();
    for (let offset = 0; offset < bytes.byteLength; offset += sliceBytes) {
      const chunk = def.append(bytes.subarray(offset, Math.min(bytes.byteLength, offset + sliceBytes)));
      if (chunk && chunk.byteLength) { parts.push(chunk); total += chunk.byteLength; }
      if (offset + sliceBytes < bytes.byteLength && now() - lastYield > YIELD_MS) {
        await new Promise(r => setTimeout(r, 0));
        lastYield = now();
      }
    }
    const tail = def.flush();
    if (tail && tail.byteLength) { parts.push(tail); total += tail.byteLength; }
    return concat(parts, total);
  }

  async function decompressFallback(input, opts = {}) {
    const bytes = asBytes(input);
    const maxOut = checkMaxOut(opts.maxOut);
    return G.WaffleZip.inflate(bytes, null, maxOut, true);
  }

  async function compress(input, opts = {}) {
    const bytes = asBytes(input);
    if (opts.forceFallback === true || !hasNative()) return compressFallback(bytes, opts);
    const sliceBytes = Number.isSafeInteger(opts.sliceBytes) && opts.sliceBytes > 0 ? opts.sliceBytes : COMPRESS_SLICE;
    return compressNative(bytes, sliceBytes);
  }

  async function decompress(input, opts = {}) {
    const bytes = asBytes(input);
    const maxOut = checkMaxOut(opts.maxOut);
    if (opts.forceFallback === true || !hasNative()) return decompressFallback(bytes, {maxOut});
    return decompressNative(bytes, maxOut);
  }

  return Object.freeze({
    get native() { return hasNative(); },
    compress,
    decompress,
    compressFallback,
    decompressFallback
  });
})();
