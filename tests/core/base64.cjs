"use strict";
const assert = require("node:assert/strict");
require("../../app/shared/encoding-crypto/base64.js");
const {encode, decode, pngDataUri} = WaffleBase64;
const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfL8AAAAASUVORK5CYII=";
const withPngIhdr = (w, h, {sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], len = 13} = {}) => {
  const bytes = new Uint8Array(24);
  bytes.set(sig, 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, len);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, w);
  view.setUint32(20, h);
  return "data:image/png;base64," + encode(bytes) + "AAAAAAAAAAAAAAAAAAAAAAAA";
};

const vectors = [0,1,2,3,8191,8192,8193,24575,24576,24577,32767,32768,32769,49151,49152,49153,1048576,1048577].map(length => {
  const backing = Uint8Array.from({length:length + 8}, (_, i) => (173 * i + 7) & 255);
  const input = backing.subarray(4, 4 + length);
  return [input, Buffer.from(input).toString("base64")];
});

for (const mode of ["native", "fallback"]) {
  const savedTo = Uint8Array.prototype.toBase64, savedFrom = Uint8Array.fromBase64;
  const savedBtoa = globalThis.btoa, savedAtob = globalThis.atob;
  try {
    if (mode === "fallback") {
      Uint8Array.prototype.toBase64 = undefined;
      Uint8Array.fromBase64 = undefined;
      globalThis.btoa = undefined;
      globalThis.atob = undefined;
    }
    for (const [input, expected] of vectors) {
      assert.equal(encode(input), expected);
      assert.equal(encode(input.slice().buffer), expected);
      assert.deepEqual(decode(expected), input);
    }
    assert.deepEqual(decode("  +/8=\n"), new Uint8Array([251,255]));
    assert.deepEqual(decode("+/8"), new Uint8Array([251,255]));
    assert.throws(() => decode("+/!"));
    assert.throws(() => decode("A"));
    assert.throws(() => decode("AA="));
    assert.throws(() => decode("===="));
    assert.throws(() => decode(null), TypeError);
    assert.throws(() => decode(123), TypeError);
    assert.equal(pngDataUri(png1x1), png1x1);
    assert.equal(pngDataUri(png1x1, {maxLength: png1x1.length - 1}), null);
    assert.equal(pngDataUri(withPngIhdr(513, 1), {maxSide: 512}), null);
    assert.equal(pngDataUri(png1x1, {minEncodedLength: 200}), null);
    assert.equal(pngDataUri("https://example.invalid/a.png"), null);
    assert.equal(pngDataUri(withPngIhdr(1, 1, {sig: [0, 0, 0, 0, 0, 0, 0, 0]})), null);
    assert.equal(pngDataUri(withPngIhdr(1, 1, {len: 12})), null);
    assert.equal(pngDataUri(withPngIhdr(0, 1)), null);
  } finally {
    if (savedTo !== undefined) Uint8Array.prototype.toBase64 = savedTo; else delete Uint8Array.prototype.toBase64;
    if (savedFrom !== undefined) Uint8Array.fromBase64 = savedFrom; else delete Uint8Array.fromBase64;
    if (savedBtoa !== undefined) globalThis.btoa = savedBtoa; else delete globalThis.btoa;
    if (savedAtob !== undefined) globalThis.atob = savedAtob; else delete globalThis.atob;
  }
}
console.log("Standard Base64 is exact across byte views, ArrayBuffers, and fallback chunk boundaries.");
