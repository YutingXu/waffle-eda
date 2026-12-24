"use strict";
// Waffle.freeBuffer (app/kernel/model/model.js) gives a buffer's memory back at once in every host: with
// ArrayBuffer.transfer, and without it (macOS before Safari 17.4) by a message to a closed port. A host with
// neither keeps the buffer as it was.
// Run: node tests/core/free-buffer.cjs   (also in scripts/test-jsc.sh)
const assert = require("node:assert/strict");
require(require("../support/app-source-paths.cjs").appFile("model.js"));
const proto = ArrayBuffer.prototype, native = Object.getOwnPropertyDescriptor(proto, "transfer"), Channel = globalThis.MessageChannel;
const held = () => globalThis.process?.memoryUsage?.().arrayBuffers ?? null, SIZE = 4 << 20;
async function freed(how) {
  for (let k = 0; k < 3; k++) {
    const rings = new Int32Array(SIZE / 4).fill(7), view = rings.subarray(8, 16), before = held();
    Waffle.freeBuffer(rings.buffer);
    assert.equal(rings.buffer.byteLength, 0, how); assert.equal(rings.length, 0, how); assert.equal(view.length, 0, how);
    // Without a collection. (Node closes a port a turn after it is told to: the first buffer waits for that.)
    if (before !== null) { if (!k) await new Promise(setImmediate); assert.ok(before - held() >= SIZE, how + ": the memory is back at once"); }
    Waffle.freeBuffer(rings.buffer); // again: nothing to do
  }
}
require("../support/async-suite.cjs")(async () => {
  let ways = 0;
  if (native) { await freed("transfer"); ways++; }
  try {
    delete proto.transfer;
    if (Channel) { await freed("a closed port"); ways++; }
    globalThis.MessageChannel = undefined;
    const rings = new Int32Array(4).fill(7);
    Waffle.freeBuffer(rings.buffer);
    // (the port made above, where there was one, still serves)
    assert.equal(rings.length, 4, "a host with neither");
  } finally {
    if (native) Object.defineProperty(proto, "transfer", native);
    globalThis.MessageChannel = Channel;
  }
  assert.ok(ways, "this host frees");
  console.log("free-buffer: " + ways + " way(s) of giving a buffer back, each at once");
});
