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
  const FALLBACK_SLICE = 256 * 1024;
  const SMALL_DECOMPRESS_BYTES = 4096;
  const SMALL_DECOMPRESS_MAX_OUT = 65536;
  const YIELD_MS = 16;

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

  function yieldTurn() {
    if (typeof G.MessageChannel === "function") {
      return new Promise(resolve => {
        const ch = new G.MessageChannel();
        ch.port1.onmessage = () => { ch.port1.close(); ch.port2.close(); resolve(); };
        ch.port2.postMessage(null);
      });
    }
    return new Promise(r => setTimeout(r, 0));
  }

  function inflateBounded(bytes, maxOut) {
    try {
      return G.WaffleZip.inflate(bytes, null, maxOut, true);
    } catch (err) {
      if (/expands beyond/i.test(err?.message)) throw Error("Decompressed payload exceeds limit.");
      throw err;
    }
  }

  async function compressNative(bytes) {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const writeP = bytes.byteLength ? writer.write(bytes) : Promise.resolve();
    const closeP = writer.close();
    writeP.catch(() => { /* silent: best-effort-cleanup */ });
    closeP.catch(() => { /* silent: best-effort-cleanup */ });
    const parts = [];
    let total = 0;
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (value && value.byteLength) { parts.push(value); total += value.byteLength; }
      }
      await writeP;
      await closeP;
    } finally {
      writer.releaseLock();
      reader.releaseLock();
    }
    return concat(parts, total);
  }

  async function decompressNative(bytes, maxOut) {
    let offset = 0, total = 0, aborted = false;
    const source = new ReadableStream({
      pull(controller) {
        if (aborted || offset >= bytes.byteLength) { controller.close(); return; }
        const remaining = maxOut - total;
        const sliceBytes = Math.min(65536, Math.max(512, Math.floor(remaining / 1032)));
        const end = Math.min(bytes.byteLength, offset + sliceBytes);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      },
      cancel() { aborted = true; }
    });
    const reader = source.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const parts = [];
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          total += value.byteLength;
          if (total > maxOut) {
            aborted = true;
            await reader.cancel().catch(() => { /* silent: best-effort-cleanup */ });
            throw Error("Decompressed payload exceeds limit.");
          }
          parts.push(value);
        }
      }
    } finally {
      aborted = true;
      reader.releaseLock();
    }
    return concat(parts, total);
  }

  async function compressFallback(input, opts = {}) {
    const bytes = asBytes(input);
    const level = opts.level ?? (bytes.byteLength >= 256 * 1024 ? 1 : 6);
    const sliceBytes = Number.isSafeInteger(opts.sliceBytes) && opts.sliceBytes > 0 ? opts.sliceBytes : FALLBACK_SLICE;
    const chunkSize = Math.max(1024, Math.min(bytes.byteLength, sliceBytes, 64 * 1024));
    const def = new G.WaffleZipDeflate({level, chunkSize});
    const parts = [];
    let total = 0, lastYield = now();
    for (let offset = 0; offset < bytes.byteLength; offset += sliceBytes) {
      const chunk = def.append(bytes.subarray(offset, Math.min(bytes.byteLength, offset + sliceBytes)));
      if (chunk && chunk.byteLength) { parts.push(chunk); total += chunk.byteLength; }
      if (offset + sliceBytes < bytes.byteLength && now() - lastYield > YIELD_MS) {
        await yieldTurn();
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
    return inflateBounded(bytes, maxOut);
  }

  async function compress(input, opts = {}) {
    const bytes = asBytes(input);
    if (opts.forceFallback === true || !hasNative()) return compressFallback(bytes, opts);
    return compressNative(bytes);
  }

  async function decompress(input, opts = {}) {
    const bytes = asBytes(input);
    const maxOut = checkMaxOut(opts.maxOut);
    if (opts.forceFallback === true || !hasNative()) return inflateBounded(bytes, maxOut);
    if (bytes.byteLength <= SMALL_DECOMPRESS_BYTES) {
      if (maxOut <= SMALL_DECOMPRESS_MAX_OUT) return inflateBounded(bytes, maxOut);
      try { return inflateBounded(bytes, SMALL_DECOMPRESS_MAX_OUT); }
      catch (err) { if (/exceeds limit/i.test(err?.message)) return decompressNative(bytes, maxOut); throw err; }
    }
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
