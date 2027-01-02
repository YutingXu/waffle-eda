"use strict";
// Raw DEFLATE (RFC 1951) codec (app/shared/encoding-crypto/deflate-raw.js): native
// CompressionStream/DecompressionStream("deflate-raw"), pure-JS fallback (WaffleZipDeflate +
// WaffleZip.inflate), cross-interop, zip-bomb maxOut cap, trailing-byte and input validation.
const assert = require("node:assert/strict");
const {loadApp} = require("../support/project-test.cjs");
loadApp("base64", "zip", "zipjs-deflate", "deflate-raw");
const D = globalThis.WaffleDeflateRaw;

function prngBytes(len, seed = 0x12345678) {
  const out = new Uint8Array(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function makeSamples() {
  const empty = new Uint8Array(0);
  const tiny = new TextEncoder().encode("Waffle-DEFLATE-17");
  assert.equal(tiny.byteLength, 17);

  const repPattern = new TextEncoder().encode('{"kind":"track","layer":"Top","width":0.2,"net":"GND","points":[[0,0],[10,0]]},');
  const repetitive = new Uint8Array(128 * 1024);
  for (let i = 0; i < repetitive.byteLength; i++) repetitive[i] = repPattern[i % repPattern.byteLength];

  const random = prngBytes(64 * 1024, 0xCAFEBABE);

  const large = new Uint8Array(1200 * 1024);
  for (let i = 0; i < large.byteLength; i++) {
    large[i] = (i & 1023) < 768 ? repPattern[i % repPattern.byteLength] : ((i * 73 + (i >>> 8)) & 0xff);
  }
  return [
    ["empty (0 B)", empty, false],
    ["tiny (17 B)", tiny, false],
    ["repetitive (128 KiB)", repetitive, true],
    ["random (64 KiB)", random, false],
    ["large (1.2 MiB)", large, true]
  ];
}

require("../support/async-suite.cjs")(async () => {
  const isNode = typeof process === "object" && !!process.versions?.node;
  if (isNode) assert.equal(D.native, true, "Node must expose native deflate-raw streams");

  const samples = makeSamples();

  for (const [label, raw, expectSmall] of samples) {
    // 1. Default path (native in Node/browsers, fallback in JSC)
    const cDef = await D.compress(raw);
    assert.ok(cDef instanceof Uint8Array, label + ": default compress returns Uint8Array");
    const dDef = await D.decompress(cDef, {maxOut: Math.max(1024, raw.byteLength + 1024)});
    assert.ok(bytesEqual(dDef, raw), label + ": default round-trip");
    if (expectSmall) assert.ok(cDef.byteLength < raw.byteLength / 4, label + ": default compresses well");

    // 2. Pure-JS fallback path
    const cFb = await D.compress(raw, {forceFallback: true});
    assert.ok(cFb instanceof Uint8Array, label + ": fallback compress returns Uint8Array");
    const dFb = await D.decompress(cFb, {forceFallback: true, maxOut: Math.max(1024, raw.byteLength + 1024)});
    assert.ok(bytesEqual(dFb, raw), label + ": fallback round-trip");
    if (expectSmall) assert.ok(cFb.byteLength < raw.byteLength / 4, label + ": fallback compresses well");

    // 3. Cross-interop when native CompressionStream/DecompressionStream("deflate-raw") is available
    if (D.native) {
      const natToFb = await D.decompress(cDef, {forceFallback: true, maxOut: Math.max(1024, raw.byteLength + 1024)});
      assert.ok(bytesEqual(natToFb, raw), label + ": native compress -> fallback decompress");
      const fbToNat = await D.decompress(cFb, {maxOut: Math.max(1024, raw.byteLength + 1024)});
      assert.ok(bytesEqual(fbToNat, raw), label + ": fallback compress -> native decompress");
    }
  }

  // 4. Zip-bomb defense: 2 MiB of zeros compresses to ~2 KiB; must reject at maxOut = 64 KiB on BOTH paths.
  const bombPlain = new Uint8Array(2 * 1024 * 1024);
  const bombFallback = await D.compress(bombPlain, {forceFallback: true});
  assert.ok(bombFallback.byteLength < 16 * 1024, "2 MiB zeros compresses to a small zip-bomb (fallback)");
  await assert.rejects(
    D.decompress(bombFallback, {maxOut: 64 * 1024, forceFallback: true}),
    /exceeds limit|expands beyond/i,
    "fallback rejects 2 MiB zip-bomb past 64 KiB maxOut"
  );
  if (D.native) {
    const bombNative = await D.compress(bombPlain);
    assert.ok(bombNative.byteLength < 4 * 1024, "native 2 MiB zeros compresses to a tiny zip-bomb");
    await assert.rejects(
      D.decompress(bombNative, {maxOut: 64 * 1024}),
      /exceeds limit/i,
      "native rejects 2 MiB zip-bomb past 64 KiB maxOut"
    );
    await assert.rejects(
      D.decompress(bombNative, {maxOut: 64 * 1024, forceFallback: true}),
      /exceeds limit|expands beyond/i,
      "fallback rejects native-compressed 2 MiB zip-bomb past 64 KiB maxOut"
    );
    await assert.rejects(
      D.decompress(bombFallback, {maxOut: 64 * 1024}),
      /exceeds limit/i,
      "native rejects fallback-compressed 2 MiB zip-bomb past 64 KiB maxOut"
    );
  }

  // Exact boundary check: payload of exact maxOut size succeeds, maxOut - 1 rejects.
  const exact = new Uint8Array(4096).fill(0x41);
  const exactComp = await D.compress(exact);
  assert.ok(bytesEqual(await D.decompress(exactComp, {maxOut: 4096, forceFallback: true}), exact), "fallback accepts exact maxOut");
  await assert.rejects(D.decompress(exactComp, {maxOut: 4095, forceFallback: true}), /exceeds limit|expands beyond/i, "fallback rejects maxOut - 1");
  if (D.native) {
    assert.ok(bytesEqual(await D.decompress(exactComp, {maxOut: 4096}), exact), "native accepts exact maxOut");
    await assert.rejects(D.decompress(exactComp, {maxOut: 4095}), /exceeds limit/i, "native rejects maxOut - 1");
  }

  // 5. Trailing garbage bytes & single trailing 0x00 byte rejected.
  const valid = await D.compress(new TextEncoder().encode("hello waffle"), {forceFallback: true});
  const withGarbage = new Uint8Array(valid.byteLength + 4);
  withGarbage.set(valid, 0);
  withGarbage.set([0xde, 0xad, 0xbe, 0xef], valid.byteLength);
  const withZero = new Uint8Array(valid.byteLength + 1);
  withZero.set(valid, 0);
  withZero[valid.byteLength] = 0x00;
  for (const [label, bad] of [["trailing garbage", withGarbage], ["single trailing 0x00", withZero]]) {
    await assert.rejects(
      D.decompress(bad, {forceFallback: true}),
      /trailing|invalid|corrupt|junk/i,
      "fallback rejects " + label
    );
    if (D.native) {
      await assert.rejects(
        D.decompress(bad),
        /trailing|junk|invalid|corrupt/i,
        "native rejects " + label
      );
    }
  }

  // 5b. Non-zero byteOffset subarrays round-trip cleanly on both paths.
  {
    const backing = new Uint8Array(256).fill(0xaa);
    const payload = new TextEncoder().encode("subarray-offset-payload-0123456789-repeat-repeat-repeat");
    backing.set(payload, 37);
    const subPlain = backing.subarray(37, 37 + payload.byteLength);
    assert.equal(subPlain.byteOffset, 37);
    for (const forceFallback of (D.native ? [false, true] : [true])) {
      const comp = await D.compress(subPlain, {forceFallback});
      const compBacking = new Uint8Array(comp.byteLength + 40).fill(0x55);
      compBacking.set(comp, 19);
      const subComp = compBacking.subarray(19, 19 + comp.byteLength);
      assert.equal(subComp.byteOffset, 19);
      const dec = await D.decompress(subComp, {forceFallback, maxOut: 4096});
      assert.ok(bytesEqual(dec, payload), "non-zero byteOffset subarray round-trip (fallback=" + forceFallback + ")");
    }
  }

  // 5c. Empty and corrupt compressed inputs rejected on both paths.
  for (const [label, bad] of [
    ["empty compressed input", new Uint8Array(0)],
    ["corrupt bytes", new Uint8Array([0xff, 0xff, 0xff, 0xff])],
    ["truncated stream", valid.subarray(0, valid.byteLength - 1)]
  ]) {
    await assert.rejects(D.decompress(bad, {forceFallback: true}), Error, "fallback rejects " + label);
    if (D.native) await assert.rejects(D.decompress(bad), Error, "native rejects " + label);
  }

  // 6. Invalid maxOut and non-Uint8Array inputs rejected.
  for (const badLimit of [0, -1, NaN, Infinity, 1.5, "64"]) {
    await assert.rejects(D.decompress(valid, {maxOut: badLimit}), /Invalid maxOut/i, "rejects maxOut=" + String(badLimit));
    await assert.rejects(D.decompress(valid, {maxOut: badLimit, forceFallback: true}), /Invalid maxOut/i, "fallback rejects maxOut=" + String(badLimit));
  }
  await assert.rejects(D.compress("not-bytes"), /Uint8Array/i, "compress rejects string");
  await assert.rejects(D.decompress(null), /Uint8Array/i, "decompress rejects null");

  console.log("deflate-raw: ok (native=" + D.native + ", 5 buffer classes, fallback + cross-interop, zip-bomb cap, trailing garbage, invalid maxOut)");
});
