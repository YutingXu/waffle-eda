"use strict";
// Raw DEFLATE (RFC 1951) codec (app/shared/encoding-crypto/deflate-raw.js), WaffleZip.inflate
// edge cases, and WaffleBase64 URL-safe codec: native CompressionStream/DecompressionStream,
// pure-JS fallback, cross-interop, zip-bomb maxOut cap, trailing-byte and input validation.
const assert = require("node:assert/strict");
const {loadApp} = require("../support/project-test.cjs");
const {prngBytes, bytesEqual} = require("../support/collab-test.cjs");
loadApp("base64", "zip", "zipjs-deflate", "deflate-raw");
const D = globalThis.WaffleDeflateRaw;
const B64 = globalThis.WaffleBase64;
const enc = new TextEncoder();

function makeSamples() {
  const empty = new Uint8Array(0);
  const tiny = enc.encode("Waffle-DEFLATE-17");
  assert.equal(tiny.byteLength, 17);

  const repPattern = enc.encode('{"kind":"track","layer":"Top","width":0.2,"net":"GND","points":[[0,0],[10,0]]},');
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

// Build an RFC 1951 non-final stored block (BFINAL=0, BTYPE=00) around `bytes` (<= 65535 B).
function storedBlock(bytes, final = false) {
  const n = bytes.byteLength;
  assert.ok(n <= 65535, "storedBlock chunk <= 65535 B");
  const out = new Uint8Array(5 + n);
  out[0] = final ? 0x01 : 0x00;
  out[1] = n & 0xff;
  out[2] = (n >>> 8) & 0xff;
  out[3] = (~n) & 0xff;
  out[4] = ((~n) >>> 8) & 0xff;
  out.set(bytes, 5);
  return out;
}

function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

// Build an RFC 1951 fixed-Huffman block (BTYPE=01) emitting `seedLen` literal bytes (0x20 + i)
// followed by an overlapping copy of length 258 at distance `dist` (1 <= dist <= seedLen).
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7];
function fixedOverlapBlock(dist, copyLen = 258) {
  assert.ok(dist >= 1 && dist <= 128 && copyLen === 258);
  const bytes = [];
  let bitbuf = 0, bitcnt = 0;
  const putBits = (v, n) => {
    bitbuf |= v << bitcnt;
    bitcnt += n;
    while (bitcnt >= 8) { bytes.push(bitbuf & 0xff); bitbuf >>>= 8; bitcnt -= 8; }
  };
  const putRev = (v, n) => {
    let r = 0;
    for (let i = 0; i < n; i++) r = (r << 1) | ((v >>> i) & 1);
    putBits(r, n);
  };
  putBits(1, 1); // BFINAL = 1
  putBits(1, 2); // BTYPE = 01 (fixed Huffman)
  const expected = new Uint8Array(dist + copyLen);
  for (let i = 0; i < dist; i++) {
    const ch = 0x20 + (i % 95); // strictly < 144 -> 8-bit fixed Huffman code (0x30 + ch)
    expected[i] = ch;
    putRev(0x30 + ch, 8);
  }
  putRev(0xc5, 8); // symbol 285 -> length 258 (0 extra bits)
  let dk = 0;
  while (dk + 1 < DBASE.length && DBASE[dk + 1] <= dist) dk++;
  putRev(dk, 5);
  if (DEXT[dk]) putBits(dist - DBASE[dk], DEXT[dk]);
  putRev(0, 7); // symbol 256 -> EOB
  if (bitcnt > 0) bytes.push(bitbuf & 0xff);
  for (let i = 0; i < copyLen; i++) expected[dist + i] = expected[i];
  return {stream: Uint8Array.from(bytes), expected};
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
      /exceeds limit|expands beyond/i,
      "native rejects 2 MiB zip-bomb past 64 KiB maxOut"
    );
    await assert.rejects(
      D.decompress(bombNative, {maxOut: 64 * 1024, forceFallback: true}),
      /exceeds limit|expands beyond/i,
      "fallback rejects native-compressed 2 MiB zip-bomb past 64 KiB maxOut"
    );
    await assert.rejects(
      D.decompress(bombFallback, {maxOut: 64 * 1024}),
      /exceeds limit|expands beyond/i,
      "native rejects fallback-compressed 2 MiB zip-bomb past 64 KiB maxOut"
    );
  }

  // 4b. Small (<= 4 KiB compressed) fast-path & exact maxOut boundary enforcement, plus > 4 KiB native pacing.
  {
    const smallPlain = new Uint8Array(16 * 1024).fill(0x41);
    const smallComp = await D.compress(smallPlain);
    assert.ok(smallComp.byteLength <= 4096, "16 KiB repetitive payload compresses <= 4 KiB (" + smallComp.byteLength + " B)");
    assert.ok(bytesEqual(await D.decompress(smallComp, {maxOut: 16 * 1024}), smallPlain), "small fast-path accepts exact maxOut");
    await assert.rejects(D.decompress(smallComp, {maxOut: 16 * 1024 - 1}), /exceeds limit|expands beyond/i, "small fast-path rejects maxOut - 1");
    await assert.rejects(D.decompress(smallComp, {maxOut: 4096}), /exceeds limit|expands beyond/i, "small fast-path rejects 4 KiB maxOut on 16 KiB expansion");
    assert.ok(bytesEqual(await D.decompress(smallComp, {maxOut: 16 * 1024, forceFallback: true}), smallPlain), "fallback accepts exact maxOut");
    await assert.rejects(D.decompress(smallComp, {maxOut: 16 * 1024 - 1, forceFallback: true}), /exceeds limit|expands beyond/i, "fallback rejects maxOut - 1");

    // > 4 KiB compressed input exercises native DecompressionStream remaining-budget pacing.
    const medPlain = concat(prngBytes(10 * 1024, 0x3333), new Uint8Array(32 * 1024).fill(0x42));
    const medComp = await D.compress(medPlain);
    assert.ok(medComp.byteLength > 4096, "medium payload compresses > 4 KiB (" + medComp.byteLength + " B)");
    assert.ok(bytesEqual(await D.decompress(medComp, {maxOut: medPlain.byteLength}), medPlain), "native > 4 KiB accepts exact maxOut");
    await assert.rejects(D.decompress(medComp, {maxOut: medPlain.byteLength - 1}), /exceeds limit|expands beyond/i, "native > 4 KiB rejects maxOut - 1");
  }

  // 5. Trailing garbage bytes & single trailing 0x00 byte rejected.
  const valid = await D.compress(enc.encode("hello waffle"), {forceFallback: true});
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
    const payload = enc.encode("subarray-offset-payload-0123456789-repeat-repeat-repeat");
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

  // 7. WaffleBase64.encodeUrl / decodeUrl (including canonical rejection of padding & non-zero trailing bits)
  {
    const cases = [
      new Uint8Array(0),
      Uint8Array.of(0x00),
      Uint8Array.of(0xfb, 0xff),
      Uint8Array.of(0xfb, 0xff, 0xfe),
      Uint8Array.of(0xef, 0xbe, 0xad, 0xde, 0xff, 0xfe, 0xfd),
      prngBytes(16, 0x1111),
      prngBytes(17, 0x2222),
      prngBytes(18, 0x3333),
      prngBytes(65, 0x4444)
    ];
    for (const raw of cases) {
      const encoded = B64.encodeUrl(raw);
      assert.equal(typeof encoded, "string");
      assert.ok(!/[+/=]/.test(encoded), "encodeUrl omits +, /, and = padding");
      assert.ok(bytesEqual(B64.decodeUrl(encoded), raw), "decodeUrl round-trip len=" + raw.byteLength);
      assert.ok(bytesEqual(B64.decodeUrl(encoded, {canonical: true}), raw), "decodeUrl canonical round-trip len=" + raw.byteLength);
    }
    // Canonical mode rejects padding, non-zero trailing bits, standard base64 chars, whitespace, and length % 4 === 1.
    for (const [label, bad] of [
      ["double padding", "AA=="],
      ["single padding", "AAA="],
      ["non-zero trailing bits (len%4=2)", "AB"],   // 0x00 is "AA"; low 4 bits of 'B' are 0001
      ["non-zero trailing bits (len%4=3)", "AAB"],  // 0x00,0x00 is "AAA"; low 2 bits of 'B' are 01
      ["non-zero trailing bits (16 B)", B64.encodeUrl(new Uint8Array(16)).slice(0, -1) + "B"],
      ["standard '+' char", "ab+d"],
      ["standard '/' char", "ab/d"],
      ["whitespace", "AA AA"],
      ["length % 4 === 1", "A"]
    ]) {
      assert.throws(() => B64.decodeUrl(bad, {canonical: true}), /base64/i, "canonical decodeUrl rejects " + label);
    }
    assert.throws(() => B64.decodeUrl(null, {canonical: true}), TypeError, "decodeUrl rejects non-string");
  }

  // 8. RFC 1951 non-final stored-block prepend decoded by BOTH native & fallback WaffleDeflateRaw.decompress
  {
    const prefix = enc.encode('{"to":"pAAAAAAAAAAAAAAAAAAAAAA","joinRound":1,"snap":');
    const suffix = enc.encode('{"name":"Shared","items":[' + '{"id":"v","x":1,"y":2},'.repeat(400) + '{"id":"end"}]}' + "}");
    const expected = concat(prefix, suffix);
    const compSuffixes = [
      ["fallback-suffix", await D.compress(suffix, {forceFallback: true})],
      ...(D.native ? [["native-suffix", await D.compress(suffix)]] : [])
    ];
    for (const [label, compSuffix] of compSuffixes) {
      const prepended = concat(storedBlock(prefix, false), compSuffix);
      const multiPrepended = concat(storedBlock(new Uint8Array(0), false), storedBlock(prefix.subarray(0, 17), false), storedBlock(prefix.subarray(17), false), compSuffix);
      for (const [variant, stream] of [["single stored-block", prepended], ["empty + multi stored-block", multiPrepended]]) {
        assert.ok(bytesEqual(await D.decompress(stream, {forceFallback: true, maxOut: expected.byteLength + 1024}), expected),
          label + " " + variant + " -> fallback decompress");
        if (D.native) {
          assert.ok(bytesEqual(await D.decompress(stream, {maxOut: expected.byteLength + 1024}), expected),
            label + " " + variant + " -> native decompress");
        }
      }
    }
  }

  // 9. WaffleZip.inflate 9-bit LUT edge cases: fixed, dynamic (>9-bit codes), stored, overlap d=1..n-1, >25% slack trim
  {
    // 9a. Fixed Huffman with overlap distances d = 1..65 (including powers of 2 +/- 1 and copyLen = 258 > d)
    for (const d of [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127]) {
      const {stream, expected} = fixedOverlapBlock(d, 258);
      const out = WaffleZip.inflate(stream, null, expected.byteLength + 16, true);
      assert.ok(bytesEqual(out, expected), "WaffleZip.inflate fixed Huffman overlap d=" + d);
      if (D.native) {
        assert.ok(bytesEqual(await D.decompress(stream, {maxOut: expected.byteLength + 16}), expected),
          "native decompress fixed Huffman overlap d=" + d);
      }
    }

    // 9b. Dynamic Huffman with deeply skewed frequencies forcing > 9-bit Huffman code lengths (11-15 bits)
    const skewedParts = [];
    for (let sym = 0; sym < 256; sym++) {
      // Exponentially skewed counts (1..2048) create code lengths spanning 1..15 bits in dynamic Huffman trees.
      const count = sym < 12 ? (1 << (11 - sym)) : 1;
      const chunk = new Uint8Array(count).fill(sym);
      skewedParts.push(chunk);
    }
    // Interleave slightly so compressor uses literal/dynamic Huffman rather than only RLE back-references.
    const skewedRaw = concat(...skewedParts);
    for (let i = 0; i < skewedRaw.byteLength; i += 13) {
      const j = (i * 37) % skewedRaw.byteLength;
      const tmp = skewedRaw[i]; skewedRaw[i] = skewedRaw[j]; skewedRaw[j] = tmp;
    }
    for (const forceFallback of (D.native ? [false, true] : [true])) {
      const cSkew = await D.compress(skewedRaw, {forceFallback});
      const out = WaffleZip.inflate(cSkew, null, skewedRaw.byteLength + 1024, true);
      assert.ok(bytesEqual(out, skewedRaw), "WaffleZip.inflate dynamic >9-bit Huffman (fallback=" + forceFallback + ")");
    }

    // 9c. Stored blocks (block type 0): empty stored block + multi-block stored stream (> 65535 B)
    const bigStored = prngBytes(70000, 0x9999);
    const storedStream = concat(
      storedBlock(new Uint8Array(0), false),
      storedBlock(bigStored.subarray(0, 65535), false),
      storedBlock(bigStored.subarray(65535), true)
    );
    assert.ok(bytesEqual(WaffleZip.inflate(storedStream, null, 80000, true), bigStored), "WaffleZip.inflate multi-block stored");

    // 9d. >25% slack trim: when output length is just above a doubling threshold (e.g. 33 KiB in a 64 KiB backing buffer),
    //     WaffleZip.inflate trims excessive unused backing capacity instead of retaining ~50% slack.
    const slackRaw = new Uint8Array(33 * 1024);
    for (let i = 0; i < slackRaw.byteLength; i++) slackRaw[i] = (i * 17 + (i >>> 5)) & 0xff;
    const slackComp = await D.compress(slackRaw, {forceFallback: true});
    const inflated = WaffleZip.inflate(slackComp, null, 1024 * 1024, true);
    assert.ok(bytesEqual(inflated, slackRaw), "WaffleZip.inflate 33 KiB round-trip");
    assert.ok(inflated.buffer.byteLength <= Math.ceil(inflated.byteLength * 1.25),
      "WaffleZip.inflate trims >25% slack (buffer=" + inflated.buffer.byteLength + ", len=" + inflated.byteLength + ")");
  }

  console.log("deflate-raw: ok (native=" + D.native + ", base64url canonical, stored-block prepend, 9-bit LUT edge cases, fast-path maxOut, zip-bomb cap, trailing garbage)");
});
