"use strict";
// The kernel's trace (app/kernel/trace/trace.js) and the recorder that reads it (performance-diagnostics.js): work
// belongs to what asked for it, also across a timer or a frame; a recording starts empty and ends with its lease.
const assert = require("node:assert/strict");
require("../../app/shell/problems-diagnostics/diagnostics.js");
const D = globalThis.WaffleDiagnostics, T = globalThis.WaffleTrace;
const shape = text => text.replace(/\d+ ms/g, "N ms");
const lease = D.startPerformance(), P = D.performance;

{ // An edit, the check it asked for in a later turn, that check's request, and the next slices of the same check.
  let timer, check, frame;
  const slice = n => {
    if (n === 1) check.start();
    if (n < 3) timer = P.carry(() => check.turn(slice, n + 1)); else { P.queue("drc", "request").end("cancelled"); check.end(); }
  };
  P.begin("editor", "edit", "undo").run(() => {
    check = P.queue("drc", "check", "drc");
    timer = P.carry(() => check.turn(slice, 1));
    frame = P.carry(zoom => { P.begin("pcb", "draw").end("visible"); return zoom; });
  });
  assert.equal(T.current, 0, "nothing runs between the turns");
  while (timer) { const fire = timer; timer = null; fire(); assert.equal(T.current, 0); }
  assert.equal(frame(2), 2); assert.equal(T.current, 0);
  assert.equal(shape(T.tree()), "edit undo (editor), completed, N ms, held N ms\n" +
    "  check drc (drc), completed, N ms, held N ms, steps 3, longest N ms\n    request (drc), cancelled, N ms\n  draw (pcb), visible, N ms");
}
{ // Work that asks for its own next step stands beside it, not under it; equal lines are one with their number.
  const from = T.spans().at(-1).id;
  const step = n => P.begin("idle", "idle").run(() => { if (n) step(n - 1); });
  P.begin("pcb", "command", "again").run(() => step(3));
  assert.equal(shape(T.tree(from + 1)), "command again (pcb), completed, N ms, held N ms\n  idle (idle) x4, completed, N ms, held N ms");
}
{ // A failure ends the span and gives back the one around it.
  const outer = P.begin("editor", "command", "outer");
  outer.run(() => {
    const id = T.current;
    assert.throws(() => P.begin("pours", "build").run(() => { throw Error("no"); }), /^Error: no$/);
    assert.equal(T.current, id);
  });
  assert.equal(T.spans().at(-1).outcome, "failed");
  assert.equal(P.begin("editor", "command").end("lost"), false, "an outcome of another name is refused");
}
{ // A name comes from code. Whoever owns more than one plain word is an extension; anything but text is no name.
  P.begin("search", "search", {name: "private"}).end();
  assert.equal(T.spans().at(-1).name, "");
  const id = T.open("job", "sum", {owner: "publisher.private"});
  assert.equal(T.spans().at(-1).owner, "extension"); T.close(id, "done");
}
{ // Only so many are kept. What is still open stays, whatever its age.
  const open = P.queue("library", "load");
  for (let i = 0; i < 9000; i++) P.begin("idle", "idle").end();
  const kept = T.spans();
  assert.ok(kept.length <= 4097, kept.length + " spans kept"); assert.ok(kept.some(s => s.type === "load" && !s.ended));
  assert.equal(D.performanceSnapshot().rows.find(r => r.component === "idle").counts.completed, 9004, "a row counts them all");
  assert.equal(open.end(), true);
}
{ // The end of a recording. What it left open is not in the next one; a job that runs is, without counting in it.
  const late = P.queue("drc", "request"), job = T.open("job", "sum", {owner: "test"}), carried = P.carry(() => T.current);
  assert.equal(lease.stop(), true);
  const rows = JSON.stringify(D.performanceSnapshot().rows), size = T.spans().length;
  assert.equal(late.end(), false); assert.equal(late.turn(() => T.current), 0, "after the end nothing is measured");
  assert.equal(carried(), 0); assert.equal(D.performance, null);
  assert.equal(JSON.stringify(D.performanceSnapshot().rows), rows); assert.equal(T.spans().length, size);
  const next = D.startPerformance();
  assert.deepEqual(T.spans().map(s => s.id), [job], "the next recording starts with the work that is still running");
  assert.equal(late.end(), false); T.close(job, "done");
  assert.deepEqual(D.performanceSnapshot().rows, []); assert.deepEqual(T.openSpans(), []);
  next.stop();
}
console.log("trace: causes, steps, failures, names, what is kept and the end of a recording OK");
