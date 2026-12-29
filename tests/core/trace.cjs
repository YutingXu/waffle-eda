"use strict";
// WaffleTrace & performance diagnostics: causality across turns/frames, coalescing, failures,
// owner redaction, bounded retention, tree truncation, unknown names & recording lease end.
const {assert, load, withGlobals} = require("../support/kernel-test.cjs");
load("diagnostics");
const D = globalThis.WaffleDiagnostics, T = globalThis.WaffleTrace, shape = s => s.replace(/\d+ ms/g, "N ms");
const lease = D.startPerformance(), P = D.performance;
{ // Causality across turns/frames & sibling coalescing.
  let timer, check, frame;
  const slice = n => { if (n === 1) check.start(); if (n < 3) timer = P.carry(() => check.turn(slice, n + 1)); else { P.queue("drc", "request").end("cancelled"); check.end(); } };
  P.begin("editor", "edit", "undo").run(() => {
    check = P.queue("drc", "check", "drc"); timer = P.carry(() => check.turn(slice, 1)); frame = P.carry(zoom => (P.begin("pcb", "draw").end("visible"), zoom));
  });
  assert.equal(T.current, 0); while (timer) { const fire = timer; timer = null; fire(); assert.equal(T.current, 0); }
  assert.deepEqual([frame(2), T.current], [2, 0]);
  assert.equal(shape(T.tree()), "edit undo (editor), completed, N ms, held N ms\n"
    + "  check drc (drc), completed, N ms, held N ms, steps 3, longest N ms\n    request (drc), cancelled, N ms\n  draw (pcb), visible, N ms");
  const from = T.spans().at(-1).id, step = n => P.begin("idle", "idle").run(() => { if (n) step(n - 1); });
  P.begin("pcb", "command", "again").run(() => step(3));
  assert.equal(shape(T.tree(from + 1)), "command again (pcb), completed, N ms, held N ms\n  idle (idle) x4, completed, N ms, held N ms");
}
// Failures, outcome validation, owner redaction, retention cap, cycle cut & open-span scaling.
P.begin("editor", "command", "outer").run(() => {
  const id = T.current; assert.throws(() => P.begin("pours", "build").run(() => { throw Error("no"); }), /^Error: no$/); assert.equal(T.current, id);
});
const failOut = T.spans().at(-1).outcome, badEnd = P.begin("editor", "command").end("lost");
P.begin("search", "search", {name: "private"}).end(); const privName = T.spans().at(-1).name;
const extId = T.open("job", "sum", {owner: "publisher.private"}), extOwner = T.spans().at(-1).owner; T.close(extId, "done");
assert.deepEqual([failOut, badEnd, privName, extOwner], ["failed", false, "", "extension"]);
const openOne = P.queue("library", "load"); for (let i = 0; i < 9000; i++) P.begin("idle", "idle").end();
assert.ok(T.spans().length <= 4097 && T.spans().some(s => s.type === "load" && !s.ended));
assert.deepEqual([D.performanceSnapshot().rows.find(r => r.component === "idle").counts.completed, openOne.end()], [9004, true]);
let next = P.carry(f => f()); for (let i = 0; i < 6000; i++) next(() => P.begin(...i % 2 ? ["idle", "idle"] : ["editor", "request"]).run(() => { next = P.carry(f => f()); }));
const tree = T.tree(); assert.ok(tree.split("\n").some(l => /^ +\(and what these asked for\)$/.test(l)) && tree.length < 40000);
const openMany = Array.from({length: 9000}, () => P.queue("library", "load")), keys = Map.prototype.keys; let walks = 0;
Map.prototype.keys = function () { if (this.size > 4096) walks++; return keys.call(this); };
try { for (let i = 0; i < 5000; i++) P.begin("idle", "idle").end(); } finally { Map.prototype.keys = keys; }
assert.ok(walks < 5); for (const s of openMany) s.end(); assert.ok(T.spans().length <= 6145);
const said = [];
withGlobals({console: {...console, warn: t => said.push(t)}, ATRIUM_DEV: true}, () => {
  assert.equal(P.queue("workers", "eco-compare"), null); globalThis.ATRIUM_DEV = false; assert.equal(P.queue("workers", "eco-compare"), null);
});
const reqId = T.open("request", "sum", {owner: "workers"}); T.count(reqId, "lost"); T.close(reqId, "completed");
const late = P.queue("drc", "request"), job = T.open("job", "sum", {owner: "test"}), carried = P.carry(() => T.current);
assert.deepEqual([said, Object.keys(D.performanceSnapshot().rows.find(r => r.component === "workers").counts), lease.stop()],
  [["Not a performance name: workers eco-compare"], ["queued", "started", "ready", "visible", "durable", "completed", "cancelled", "failed"], true]);
const snapRows = JSON.stringify(D.performanceSnapshot().rows), spanSize = T.spans().length;
assert.deepEqual([late.end(), late.turn(() => T.current), carried(), D.performance, JSON.stringify(D.performanceSnapshot().rows), T.spans().length], [false, 0, 0, null, snapRows, spanSize]);
const nextLease = D.startPerformance(); assert.deepEqual([T.spans().map(s => s.id), late.end()], [[job], false]); T.close(job, "done");
assert.deepEqual([D.performanceSnapshot().rows, T.openSpans()], [[], []]); nextLease.stop();
console.log("trace: ok");
