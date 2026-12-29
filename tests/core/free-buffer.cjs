"use strict";
// Waffle.freeBuffer: immediate release via ArrayBuffer.transfer, closed MessagePort fallback, and no-op host.
const {assert, eq, load, withProps, withGlobals} = require("../support/kernel-test.cjs");
load("model");
const proto = ArrayBuffer.prototype, native = Object.getOwnPropertyDescriptor(proto, "transfer"), held = () => globalThis.process?.memoryUsage?.().arrayBuffers ?? null, SIZE = 4 << 20;
async function freed(how) {
  for (let k = 0; k < 3; k++) {
    const rings = new Int32Array(SIZE / 4).fill(7), view = rings.subarray(8, 16), before = held();
    Waffle.freeBuffer(rings.buffer); eq([rings.buffer.byteLength, rings.length, view.length], [0, 0, 0], how);
    if (before !== null) { if (!k) await new Promise(setImmediate); assert.ok(before - held() >= SIZE, how); }
    Waffle.freeBuffer(rings.buffer);
  }
}
require("../support/async-suite.cjs")(async () => {
  let ways = 0; if (native) { await freed("transfer"); ways++; }
  await withProps(proto, {transfer: undefined}, async () => {
    if (globalThis.MessageChannel) { await freed("a closed port"); ways++; }
    withGlobals({MessageChannel: undefined}, () => { const rings = new Int32Array(4).fill(7); Waffle.freeBuffer(rings.buffer); assert.equal(rings.length, 4); });
  });
  assert.ok(ways); console.log("free-buffer: " + ways + " way(s) ok");
});
