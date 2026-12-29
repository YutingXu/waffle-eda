"use strict";

const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
const {create, isV7} = WaffleUUID;
const timestamp = id => parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
const maxTail = (1n << 74n) - 1n;

// RFC 9562 Appendix A.6 checks the time, version, variant and both random fields.
const vector = create(() => 1645557742000, () => 0xcc3n << 62n | 0x18c4dc0c0c07398fn);
assert.equal(vector(), "017f22e2-79b0-7cc3-98c4-dc0c0c07398f");
assert.equal(vector(), "017f22e2-79b0-7cc3-98c4-dc0c0c073990");
assert.equal(isV7("017f22e2-79b0-4cc3-98c4-dc0c0c07398f"), false);
assert.equal(isV7("017f22e2-79b0-7cc3-48c4-dc0c0c07398f"), false);

let now = 42;
const rolling = create(() => now, () => maxTail);
const first = rolling();
assert.equal(first, "00000000-002a-7fff-bfff-ffffffffffff");
now = 12;
const second = rolling();
assert.ok(second > first);
assert.equal(timestamp(second), 43, "rollback and random-counter exhaustion advance without waiting");
now = 50;
assert.equal(timestamp(rolling()), 50, "the logical clock converges with wall time");
const last = create(() => 0xffffffffffff, () => maxTail);
assert.equal(timestamp(last()), 0xffffffffffff);
assert.throws(last, /timestamp and counter exhausted/);
assert.throws(create(() => NaN, () => 0n), /Invalid UUIDv7 timestamp/);
const noEntropy = create(() => 42, () => { throw Error("No entropy"); });
assert.throws(noEntropy, /No entropy/);
assert.throws(noEntropy, /No entropy/, "a failed seed leaves the clock uninitialized for retry");
let seeds = 0;
const exhausted = create(() => 42, () => {
  if (seeds++) throw Error("No entropy");
  return maxTail;
});
exhausted();
assert.throws(exhausted, /No entropy/);
assert.throws(exhausted, /No entropy/, "a failed seed leaves the clock and counter at their previous boundary");

const ids = Array.from({length: 2048}, () => Waffle.id());
assert.ok(ids.every(isV7));
assert.deepEqual(ids, [...new Set(ids)].sort());
assert.ok(Math.abs(timestamp(ids[0]) - Date.now()) < 1000);

const project = Waffle.project("Durable identity");
assert.ok([project.id, ...project.documents.map(doc => doc.id)].every(isV7));
const frame = {id: Waffle.id(), kind: "textframe", x: 0, y: 0, text: "Draft"};
project.documents[0].items.push(frame);
const before = Waffle.clone(project);
frame.text = "Edited";
assert.equal(frame.id, before.documents[0].items[0].id);
assert.equal(Waffle.clone(before).documents[0].items[0].id, frame.id);
assert.notEqual(Waffle.id(), frame.id, "an actual copy gets a new identity");

const digest = "a".repeat(64);
const snapshotIds = () => Waffle.withRevisionIds(digest, () => [Waffle.id(), Waffle.id()]);
assert.deepEqual(snapshotIds(), snapshotIds(), "repeated read-only history projection remains deterministic");
assert.throws(() => Waffle.withRevisionIds(digest, () => { throw Error("aborted"); }), /aborted/);
assert.ok(isV7(Waffle.id()), "leaving the read-only revision restores the durable allocator");

// RFC 4122 UUIDv5 works deterministically on ASCII, multi-byte UTF-8 and surrogate pairs without host TextEncoder.
assert.equal(WaffleUUID.v5("assembly:demo"), WaffleUUID.v5("assembly:demo"));
assert.match(WaffleUUID.v5("héllo 🚀"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
if (typeof process !== "undefined" && process.versions?.node) {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const code = fs.readFileSync(path.join(__dirname, "../../app/shared/encoding-crypto/uuid-v7.js"), "utf8");
  const sandbox = {__waffleUUIDSeed: "0123456789abcdef0123"};
  vm.runInNewContext(code, sandbox);
  assert.equal(typeof sandbox.TextEncoder, "undefined", "sandbox has no TextEncoder");
  assert.ok(sandbox.WaffleUUID.isV7(sandbox.WaffleUUID.next()), "UUIDv7 loads without TextEncoder");
  assert.equal(sandbox.WaffleUUID.v5("assembly:demo"), WaffleUUID.v5("assembly:demo"), "ASCII v5 matches without TextEncoder");
  assert.equal(sandbox.WaffleUUID.v5("héllo 🚀"), WaffleUUID.v5("héllo 🚀"), "UTF-8/surrogate v5 matches without TextEncoder");
}

console.log("UUIDv7 layout, ordering, rollback, overflow, fresh durable identities and history separation passed");
