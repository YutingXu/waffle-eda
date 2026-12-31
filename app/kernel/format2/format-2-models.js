"use strict";
// Deterministic gzip codec for native 3D models & revision chunk packs.
globalThis.WaffleFormat2Models = (() => {
  const G = globalThis, HEADER = Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255);
  const MAX_BYTES = 32 * 1048576, MAX_STORED = HEADER.length + MAX_BYTES + 5 * (Math.floor(MAX_BYTES / 16383) + 1) + 8;
  const check = s => { if (s?.aborted) throw Object.assign(Error("Model operation cancelled."), {name: "AbortError"}); };
  const bytes = v => v instanceof ArrayBuffer ? new Uint8Array(v)
    : ArrayBuffer.isView(v) && v.BYTES_PER_ELEMENT === 1 ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    : (() => { throw Error("Expected binary model bytes."); })();
  function encode(input, {signal} = {}) {
    check(signal);
    const raw = bytes(input);
    if (raw.length > MAX_BYTES) throw Error("The model exceeds the STEP byte limit.");
    const w = new G.WaffleZipDeflate({level: 9}), first = w.append(raw, signal && (() => check(signal))), last = w.flush();
    const stored = new Uint8Array(HEADER.length + (first?.length || 0) + last.length + 8);
    stored.set(HEADER); if (first) stored.set(first, HEADER.length); stored.set(last, stored.length - 8 - last.length);
    const trailer = new DataView(stored.buffer, stored.length - 8);
    trailer.setUint32(0, G.WaffleZip.crc32(raw), true); trailer.setUint32(4, raw.length, true);
    check(signal); return stored;
  }
  function inflate(input, {sha256, byteLength, signal}) {
    check(signal);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw Error("Expected the model's full lowercase SHA-256.");
    const hasLen = byteLength !== undefined;
    if (hasLen && (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > MAX_BYTES)) throw Error("Invalid or oversized model byte length.");
    const stored = bytes(input);
    if (stored.length < HEADER.length + 10 || stored.length > MAX_STORED || !HEADER.every((v, i) => stored[i] === v))
      throw Error("Invalid native model gzip header or stored size.");
    const trailer = new DataView(stored.buffer, stored.byteOffset + stored.length - 8, 8);
    const expected = hasLen ? byteLength : trailer.getUint32(4, true);
    if (expected > MAX_BYTES || hasLen && trailer.getUint32(4, true) !== byteLength) throw Error("The model gzip size differs from its reference.");
    const raw = G.WaffleZip.inflate(stored.subarray(HEADER.length, -8), expected, expected, true);
    if (G.WaffleZip.crc32(raw) !== trailer.getUint32(0, true)) throw Error("Invalid model gzip CRC32.");
    return raw;
  }
  const verifyDigest = (actual, {sha256, signal}) => { if (actual !== sha256) throw Error("The model bytes differ from their SHA-256 filename."); check(signal); };
  const decode = (input, opts = {}) => { const raw = inflate(input, opts); verifyDigest(G.WaffleSourceFile.sha256(raw), opts); return raw; };
  async function verify(input, opts = {}) {
    const raw = inflate(input, opts), subtle = G.crypto?.subtle;
    const sha256 = subtle ? Array.from(new Uint8Array(await subtle.digest("SHA-256", raw)), b => b.toString(16).padStart(2, "0")).join("") : G.WaffleSourceFile.sha256(raw);
    verifyDigest(sha256, opts); return {length: raw.length, sha256};
  }
  function inflateLegacy(input) {
    const stored = bytes(input);
    if (stored.length > MAX_STORED) throw Error("The legacy model exceeds the STEP byte limit.");
    return G.WaffleZip.inflateStepBytes(stored, true);
  }
  return Object.freeze({encode, decode, verify, inflateLegacy});
})();
