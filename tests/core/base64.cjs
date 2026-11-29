"use strict";
const assert = require("node:assert/strict");
require("../../app/core/base64.js");
const {encode, decode} = AtriumBase64;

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
  } finally {
    if (savedTo !== undefined) Uint8Array.prototype.toBase64 = savedTo; else delete Uint8Array.prototype.toBase64;
    if (savedFrom !== undefined) Uint8Array.fromBase64 = savedFrom; else delete Uint8Array.fromBase64;
    if (savedBtoa !== undefined) globalThis.btoa = savedBtoa; else delete globalThis.btoa;
    if (savedAtob !== undefined) globalThis.atob = savedAtob; else delete globalThis.atob;
  }
}
console.log("Standard Base64 is exact across byte views, ArrayBuffers, and fallback chunk boundaries.");
