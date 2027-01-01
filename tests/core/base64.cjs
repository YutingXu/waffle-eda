"use strict";
// Standard Base64 (app/shared/encoding-crypto/base64.js) across native and fallback paths + pngDataUri checks.
const {assert, eq, load, withProps, withGlobals} = require("../support/kernel-test.cjs");
load("base64");
const {encode, decode, pngDataUri} = WaffleBase64, png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfL8AAAAASUVORK5CYII=";
const withPngIhdr = (w, h, {sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], len = 13} = {}) => {
  const bytes = new Uint8Array(24), v = new DataView(bytes.buffer);
  bytes.set(sig, 0); v.setUint32(8, len); v.setUint32(12, 0x49484452); v.setUint32(16, w); v.setUint32(20, h);
  return "data:image/png;base64," + encode(bytes) + "AAAAAAAAAAAAAAAAAAAAAAAA";
};
const vectors = [0, 1, 2, 3, 8191, 8192, 8193, 24575, 24576, 24577, 32767, 32768, 32769, 49151, 49152, 49153, 1048576, 1048577].map(len => {
  const input = Uint8Array.from({length: len + 8}, (_, i) => (173 * i + 7) & 255).subarray(4, 4 + len);
  return [input, Buffer.from(input).toString("base64")];
});
const checkAll = () => {
  for (const [input, exp] of vectors) { assert.equal(encode(input), exp); assert.equal(encode(input.slice().buffer), exp); eq(decode(exp), input); }
  for (const s of ["  +/8=\n", "+/8"]) eq(decode(s), new Uint8Array([251, 255]));
  for (const bad of ["+/!", "A", "AAAAA", " AAAA A\n", "AA=", "===="]) assert.throws(() => decode(bad));
  for (const bad of [null, 123]) assert.throws(() => decode(bad), TypeError);
  assert.equal(pngDataUri(png1x1), png1x1);
  for (const args of [[png1x1, {maxLength: png1x1.length - 1}], [withPngIhdr(513, 1), {maxSide: 512}], [png1x1, {minEncodedLength: 200}],
    ["https://example.invalid/a.png"], [withPngIhdr(1, 1, {sig: [0, 0, 0, 0, 0, 0, 0, 0]})], [withPngIhdr(1, 1, {len: 12})], [withPngIhdr(0, 1)]])
    assert.equal(pngDataUri(...args), null);
};
checkAll();
// The native decoder of Safari 18 (macOS 15) takes text whose last character stands alone, and drops it.
const loose = text => { const s = text.replace(/\s/g, ""), raw = atob(s.length % 4 === 1 ? s.slice(0, -1) : s); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
withProps(Uint8Array, {fromBase64: loose}, checkAll);
withProps(Uint8Array, {fromBase64: undefined}, () =>
  withProps(Uint8Array.prototype, {toBase64: undefined}, () =>
    withGlobals({btoa: undefined, atob: undefined}, checkAll)));
console.log("Standard Base64: ok");
