"use strict";
// UUIDv7 layout (RFC 9562 Appendix A.6), monotonic rollback/overflow, durable identities & revision ids.
const {assert, eq, appFile, load} = require("../support/kernel-test.cjs");
load("model");
const {create, isV7} = WaffleUUID, ts = id => parseInt(id.slice(0, 8) + id.slice(9, 13), 16), maxTail = (1n << 74n) - 1n;
const vec = create(() => 1645557742000, () => 0xcc3n << 62n | 0x18c4dc0c0c07398fn);
eq([vec(), vec(), isV7("017f22e2-79b0-4cc3-98c4-dc0c0c07398f"), isV7("017f22e2-79b0-7cc3-48c4-dc0c0c07398f")],
  ["017f22e2-79b0-7cc3-98c4-dc0c0c07398f", "017f22e2-79b0-7cc3-98c4-dc0c0c073990", false, false]);
let now = 42, seeds = 0;
const rolling = create(() => now, () => maxTail), first = rolling(); assert.equal(first, "00000000-002a-7fff-bfff-ffffffffffff");
now = 12; const second = rolling(); assert.ok(second > first && ts(second) === 43); now = 50; assert.equal(ts(rolling()), 50);
const last = create(() => 0xffffffffffff, () => maxTail); assert.equal(ts(last()), 0xffffffffffff);
const noEntropy = create(() => 42, () => { throw Error("No entropy"); }), exhausted = create(() => 42, () => { if (seeds++) throw Error("No entropy"); return maxTail; }); exhausted();
for (const [fn, re] of [[last, /timestamp and counter exhausted/], [create(() => NaN, () => 0n), /Invalid UUIDv7 timestamp/],
  [noEntropy, /No entropy/], [noEntropy, /No entropy/], [exhausted, /No entropy/], [exhausted, /No entropy/]]) assert.throws(fn, re);
const ids = Array.from({length: 2048}, () => Waffle.id());
assert.ok(ids.every(isV7) && Math.abs(ts(ids[0]) - Date.now()) < 1000); eq(ids, [...new Set(ids)].sort());
const project = Waffle.project("Durable identity"), frame = {id: Waffle.id(), kind: "textframe", x: 0, y: 0, text: "Draft"};
assert.ok([project.id, ...project.documents.map(d => d.id)].every(isV7)); project.documents[0].items.push(frame);
const before = Waffle.clone(project); frame.text = "Edited";
eq([frame.id, Waffle.clone(before).documents[0].items[0].id], [before.documents[0].items[0].id, frame.id]); assert.notEqual(Waffle.id(), frame.id);
const digest = "a".repeat(64), snapIds = () => Waffle.withRevisionIds(digest, () => [Waffle.id(), Waffle.id()]);
eq(snapIds(), snapIds()); assert.throws(() => Waffle.withRevisionIds(digest, () => { throw Error("aborted"); }), /aborted/); assert.ok(isV7(Waffle.id()));
// RFC 4122 UUIDv5: deterministic ASCII, multi-byte UTF-8 and surrogate pairs without host TextEncoder.
assert.equal(WaffleUUID.v5("assembly:demo"), WaffleUUID.v5("assembly:demo"));
assert.match(WaffleUUID.v5("héllo 🚀"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
if (typeof process !== "undefined" && process.versions?.node) {
  const fs = require("node:fs"), vm = require("node:vm"), sandbox = {__waffleUUIDSeed: "0123456789abcdef0123"};
  vm.runInNewContext(fs.readFileSync(appFile("uuid-v7.js"), "utf8"), sandbox);
  assert.equal(typeof sandbox.TextEncoder, "undefined", "sandbox has no TextEncoder");
  assert.ok(sandbox.WaffleUUID.isV7(sandbox.WaffleUUID.next()), "UUIDv7 loads without TextEncoder");
  eq([sandbox.WaffleUUID.v5("assembly:demo"), sandbox.WaffleUUID.v5("héllo 🚀")], [WaffleUUID.v5("assembly:demo"), WaffleUUID.v5("héllo 🚀")]);
}
console.log("UUIDv7: ok");
