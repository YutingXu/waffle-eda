"use strict";
// What is decided when a service fails (app/kernel/faults/faults.js): how often it is started again, that it stays failed
// until someone has it tried again, and the one bounded record of failures. The suite runs with every timer and
// Promise.then removed, in Node and under JavaScriptCore (jobs.cjs checks what the file may name). Workers are in
// tests/workers/lasting-worker.cjs.
const assert = require("node:assert/strict");
const kept = {};
for (const name of ["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "queueMicrotask"]) { kept[name] = globalThis[name]; delete globalThis[name]; }
const then = Promise.prototype.then;
Promise.prototype.then = () => { throw Error("the kernel waits for nothing"); };
require("../../app/kernel/faults/faults.js");
const F = WaffleFaults, heard = [];
const off = F.on(({key, id, says, state, row}) => heard.push([key, id, says, state, row?.kind].join(" ")));
const rows = () => F.record().map(r => [r.service, r.kind, r.attempt, r.outcome, r.revision].join(" "));
const open = (o = {}) => F.service({id: "check", owner: "test", recovery: "rebuild", restarts: 2, name: "board worker", says: "Checks stopped.", ...o});

{
  let retried = 0;
  const a = open({retried: () => retried++}), b = open({recovery: "discard", restarts: 0}), c = open({id: "folder", recovery: "replay", restarts: Infinity});
  assert.notEqual(a, b, "two boards' checks are two services");
  assert.deepEqual(F.lost(a, "crash", 7), {do: "restart", again: true});
  assert.equal(F.state(a), "restarting");
  F.ok(a);
  assert.equal(F.state(a), "ready");
  assert.deepEqual([F.lost(a, "crash"), F.lost(a, "silent"), F.lost(a, "start", 9)], [{do: "restart", again: true}, {do: "restart", again: true}, {do: "fail"}], "a success began the count anew");
  assert.equal(F.state(a), "failed");
  F.ok(a);
  assert.equal(F.state(a), "failed", "a late answer does not bring it back");
  assert.deepEqual(F.lost(a, "crash"), {do: "fail"});
  assert.deepEqual(F.failed(), [{key: a, id: "check", says: "Checks stopped."}]);
  assert.equal(F.state(b), "ready", "one that fails leaves the others alone");
  F.retry(b); assert.equal(retried, 0, "only a failed service is tried again");
  F.retry(a);
  assert.deepEqual([F.state(a), retried], ["ready", 1]);
  assert.deepEqual(F.lost(a, "crash"), {do: "restart", again: true}, "with all its restarts");
  assert.deepEqual(F.lost(b, "crash"), {do: "fail"});
  for (let k = 0; k < 50; k++) assert.deepEqual(F.lost(c, "crash"), {do: "restart", again: true});
  assert.deepEqual(F.lost(open({recovery: "discard"}), "crash"), {do: "restart", again: false}, "what was asked of it is given up");
  assert.deepEqual(rows().slice(0, 6), ["check crash 1 restarted 7", "check crash 1 restarted ", "check silent 2 restarted ", "check start 3 failed 9", "check crash 3 failed ", "check crash 1 restarted "]);
  assert.deepEqual(heard.slice(0, 5), [a + " check Checks stopped. restarting crash", a + " check Checks stopped. ready ", a + " check Checks stopped. restarting crash",
    a + " check Checks stopped. restarting silent", a + " check Checks stopped. failed start"]);
  F.close(b);
  assert.deepEqual([F.state(b), heard.at(-1), F.lost(b, "crash")], ["closed", b + " check Checks stopped. closed ", {do: "fail"}]);
}
{
  // The record is bounded, holds nothing but its six fields, and is nobody's to change.
  const from = Date.now();
  for (let k = 0; k < 200; k++) F.note({service: "pool", kind: "silent", outcome: "restarted", revision: k % 2 ? k : "a name", text: "Private"});
  const list = F.record();
  assert.equal(list.length, 64);
  assert.deepEqual(Object.keys(list[0]), ["service", "kind", "attempt", "outcome", "revision", "time"]);
  assert.deepEqual(list.slice(-2).map(r => r.revision), [null, 199]);
  assert.ok(list.at(-1).time >= from && Object.isFrozen(list[0]));
  list.length = 0;
  assert.equal(F.record().length, 64);
  assert.throws(() => F.note({service: "pool", kind: "Out of memory in Board.wpcb"}), /not a kind/);
  assert.throws(() => open({recovery: "hope"}), /how it recovers/);
  assert.throws(() => open({restarts: undefined}), /how it recovers/);
}
{
  // One listener that throws stops neither the decision nor the next listener.
  const said = [], {console} = globalThis;
  globalThis.console = {...console, error: e => said.push(e.message)};
  const bad = F.on(() => { throw Error("bad listener"); }), a = open(), before = heard.length;
  const good = F.on(() => heard.push("after"));
  try { assert.deepEqual(F.lost(a, "crash"), {do: "restart", again: true}); } finally { globalThis.console = console; bad(); good(); }
  assert.deepEqual([said, heard.length - before, heard.at(-1)], [["bad listener"], 2, "after"]);
  off(); F.lost(a, "crash");
  assert.equal(heard.length - before, 2, "a listener that left hears nothing");
}
Promise.prototype.then = then;
Object.assign(globalThis, kept);
console.log("faults: ok");
