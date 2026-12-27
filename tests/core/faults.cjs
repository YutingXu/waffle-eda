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
const off = F.on(({row, stopped}) => heard.push((row?.kind ?? "-") + (stopped ? " stopped" : "")));
const rows = () => F.record().map(r => [r.service, r.kind, r.attempt, r.outcome, r.revision].join(" "));
const open = (o = {}) => F.service({id: "check", owner: "test", recovery: "rebuild", restarts: 2, name: "board worker", says: "Checks stopped.", ...o});
const again = {do: "restart", again: true}, drop = {do: "drop", again: true}, fail = {do: "fail", again: false};
const ask = (...ids) => ids.map(id => ({id, says: id + " stopped."}));

{
  let retried = 0;
  const a = open({retried: () => retried++}), b = open({recovery: "discard", restarts: 0}), c = open({id: "folder", recovery: "replay", restarts: Infinity});
  assert.notEqual(a, b, "two boards' checks are two services");
  assert.deepEqual(F.lost(a, "crash", 7), again);
  assert.equal(F.state(a), "restarting");
  F.ok(a);
  assert.equal(F.state(a), "ready");
  assert.deepEqual([F.lost(a, "crash"), F.lost(a, "silent"), F.lost(a, "start", 9)], [again, again, fail], "a success began the count anew");
  assert.equal(F.state(a), "failed");
  F.ok(a); F.calm(a);
  assert.equal(F.state(a), "failed", "a late answer does not bring it back");
  assert.deepEqual(F.lost(a, "crash"), fail);
  assert.deepEqual(F.failed(), [{key: a, id: "check", says: "Checks stopped."}]);
  assert.deepEqual([F.refused(a, "x"), F.refused(b, "x")], ["Checks stopped.", null]);
  assert.equal(F.state(b), "ready", "one that fails leaves the others alone");
  F.retry(b); assert.equal(retried, 0, "only what was given up is tried again");
  F.retry(a);
  assert.deepEqual([F.state(a), retried, F.refused(a, "x")], ["ready", 1, null]);
  assert.deepEqual(F.lost(a, "crash"), again, "with all its restarts");
  assert.deepEqual(F.lost(b, "crash"), fail);
  for (let k = 0; k < 50; k++) assert.deepEqual(F.lost(c, "crash"), again);
  assert.deepEqual(F.lost(open({recovery: "discard"}), "crash"), {do: "restart", again: false}, "what was asked of it is given up");
  assert.deepEqual(rows().slice(0, 6), ["check crash 1 restarted 7", "check crash 1 restarted ", "check silent 2 restarted ", "check start 3 failed 9", "check crash 4 failed ", "check crash 1 restarted "]);
  assert.deepEqual(heard.slice(0, 7), ["crash", "crash", "silent", "start stopped", "crash", "-", "crash"], "that it stopped is said once");
  F.close(b);
  assert.deepEqual([F.state(b), heard.at(-1), F.lost(b, "crash")], ["closed", "-", {do: "fail"}]);
  F.close(a); F.close(c);
}
{
  // One request that always loses its worker is given up alone. That is one loss for the service, however often it is tried.
  const a = open({restarts: 1});
  assert.deepEqual(F.lost(a, "crash", 1, ask("live", "search")), again);
  assert.deepEqual([F.suspect(a, "live"), F.suspect(a, "search"), F.suspect(a, "other")], [true, true, false]);
  assert.deepEqual(F.lost(a, "crash", 1, ask("live")), drop);
  assert.deepEqual([F.refused(a, "live"), F.refused(a, "search"), F.state(a), heard.at(-1)], ["live stopped.", null, "restarting", "crash stopped"]);
  assert.deepEqual(F.failed(), [{key: a, id: "check:live", says: "live stopped."}]);
  F.ok(a, "search"); assert.deepEqual([F.state(a), F.suspect(a, "search"), F.failed().length], ["ready", false, 1]);
  for (let k = 0; k < 3; k++) {
    F.retry(a);
    assert.deepEqual([F.refused(a, "live"), F.suspect(a, "live"), F.failed()], [null, true, []], "tried again, alone from the start");
    assert.deepEqual(F.lost(a, "crash", 1, ask("live")), drop);
  }
  // Two of them, one after the other, and nothing that works: it is the service.
  assert.deepEqual([F.lost(a, "crash", 1, ask("search")), F.state(a)], [again, "restarting"]);
  assert.deepEqual([F.lost(a, "crash", 1, ask("search")), F.failed()], [fail, [{key: a, id: "check", says: "Checks stopped."}]]);
  F.retry(a); F.ok(a, "search"); F.ok(a, "live");
  assert.deepEqual(F.lost(a, "crash", 1, ask("live")), again, "one that worked is like any other");
  F.close(a);
  // A request without words of its own is given up once: whoever asks anew is not refused.
  const c = open({recovery: "replay", restarts: Infinity});
  F.lost(c, "crash", 1, [{id: 1}]); assert.deepEqual(F.lost(c, "crash", 1, [{id: 1}]), drop);
  assert.deepEqual([F.refused(c, 1), F.failed(), heard.at(-1)], [null, [], "crash"]); F.close(c);
}
{
  // What does not count: a worker lost at rest, and one whose request nobody waits for any more.
  const a = open({id: "rest", restarts: 1});
  for (let k = 0; k < 5; k++) assert.deepEqual(F.lost(a, "crash", 1, []), again);
  assert.equal(F.record().filter(r => r.service === "rest").length, 5, "but it is recorded");
  F.lost(a, "crash", 1, ask("x")); F.calm(a);
  assert.deepEqual([F.state(a), F.suspect(a, "x"), F.lost(a, "crash", 1, ask("x"))], ["ready", false, again]);
  F.close(a);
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
  try { assert.deepEqual(F.lost(a, "crash"), again); } finally { globalThis.console = console; bad(); good(); }
  assert.deepEqual([said, heard.length - before, heard.at(-1)], [["bad listener"], 2, "after"]);
  off(); F.lost(a, "crash");
  assert.equal(heard.length - before, 2, "a listener that left hears nothing");
}
Promise.prototype.then = then;
Object.assign(globalThis, kept);
console.log("faults: ok");
