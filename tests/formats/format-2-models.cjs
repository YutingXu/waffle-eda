"use strict";
const {eq, deq, ok, throwsAll, rejectsAll, load, utf8, hex} = require("../support/format2-test.cjs");
load("zip", "source-file", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models");
const {encode, decode, verify, inflateLegacy} = WaffleFormat2Models, {sha256} = WaffleSourceFile;
const step = utf8("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
const ref = {byteLength: 62, sha256: "26bc00aab228090c3200c04badb0b00620df848f2fef515cd61dff8a07e85a7c"};
const gzip = encode(step), origHex = hex(gzip), legacy = Uint8Array.of(0x78, 0xda, ...gzip.subarray(10, -8), 0xc2, 0x4f, 0x0e, 0x08);
const badLegacy = legacy.slice(); badLegacy[badLegacy.length - 1] ^= 1;
deq([origHex, decode(gzip, ref), decode(Uint8Array.of(...gzip.subarray(0, 10), 1, 62, 0, 193, 255, ...step, ...gzip.subarray(-8)), ref),
  inflateLegacy(legacy), hex(encode(new ArrayBuffer(0)))],
["1f8b08000000000002fff30cf6d73534303630d63532b4e6f2707574710db2e672f573097675b6e672710c7144f080b4ae278a7a00ff45e3cd3e000000",
  step, step, step, "1f8b08000000000002ff03000000000000000000"]);
for (const [length, kind, expected] of [
  [0, "repeat", "9ceffb7310338057cfe71a4ae1e2c98d2c485d81cdef906532a801f457a38d64"], [16383, "random", "ee4ecc28cc406f8f1bbddceae03761b237933ad7e458cc9fc0877ad08b9bea18"],
  [16384, "random", "1c1b90476933fcfe138bad54a18921642b9824a278ab589e9b89623c0948fd7f"], [32768, "repeat", "e6ca9ffe477adde00551aa50bfc4e27a16a20bcaaf8fbb7a5a86afbab85b9001"],
  [65537, "mixed", "498db70c1fadfb4cdba050f36a55c793a26c6f6d5dfccea2a5e1cfefd47ebdcf"], [131073, "mixed", "738b59ec31ca7e1d92e1e00d05a69549caf521c8d06edae616bce37ef6cb9129"],
]) {
  const bytes = new Uint8Array(length + 4).subarray(2, length + 2);
  for (let i = 0, seed = 0x27892ae3; i < length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    if (kind === "random" || (kind === "mixed" && i % 2048 < 512)) bytes[i] = seed >>> 24; else if (kind === "repeat") bytes[i] = i % 251;
  }
  const orig = sha256(bytes), comp = encode(bytes), padded = new Uint8Array(comp.length + 4); eq(sha256(comp), expected); padded.set(comp, 2);
  const res = decode(padded.subarray(2, -2), {sha256: orig, byteLength: length});
  ok(res.every((v, i) => v === bytes[i]) && res.length === length && sha256(bytes) === orig);
}
const small = gzip.slice(); new DataView(small.buffer).setUint32(small.length - 4, 1, true); const surplus = Uint8Array.of(...gzip, ...gzip);
throwsAll([[() => inflateLegacy(Uint8Array.of(...legacy, ...legacy)), /trailing/], [() => inflateLegacy(badLegacy), /checksum/],
  ...[0, 3, 4, 8, 9, gzip.length - 8, gzip.length - 4].map(at => [() => { const b = gzip.slice(); b[at] ^= 1; decode(b, ref); }, /gzip/i]),
  [() => decode(gzip, {...ref, sha256: "0".repeat(64)}), /SHA-256/], [() => decode(gzip, {...ref, byteLength: -1}), /length/],
  [() => decode(gzip, {...ref, byteLength: 32 * 1048576 + 1}), /oversized/], [() => decode(small, {...ref, byteLength: 1}), /declared size/],
  [() => decode(surplus, ref), /trailing/], [() => decode(Uint8Array.of(...gzip.subarray(0, -8), 0, ...gzip.subarray(-8)), ref), /trailing/],
  [() => decode(gzip.subarray(0, -1), ref), undefined], [() => encode(step, {signal: {aborted: true}}), /cancelled/], [() => decode(gzip, {...ref, signal: {aborted: true}}), /cancelled/]]);
eq(hex(gzip), origHex);
require("../support/async-suite.cjs")(async () => {
  const crc = gzip.slice(); crc[crc.length - 8] ^= 1; deq(await verify(gzip, ref), {length: step.length, sha256: ref.sha256});
  await rejectsAll([[() => verify(gzip, {...ref, sha256: "0".repeat(64)}), /SHA-256/], [() => verify(crc, ref), /CRC32/],
    [() => verify(surplus, ref), /trailing/], [() => verify(gzip, {...ref, signal: {aborted: true}}), /cancelled/]]);
  console.log("ok - canonical model gzip, bounded single-member decoding and exact source bytes");
});
