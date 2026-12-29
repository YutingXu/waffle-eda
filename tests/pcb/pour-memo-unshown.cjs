"use strict";
// inspectCopper remembers the report of a board the undo store follows whether or not the editor
// shows it (a second board in a split view, which every connectivity pass reads through
// contactRegions), one report a board, so the shown board and another one do not push each other
// out. A board changed while not shown (its objects, a pour's settings, its copper, an Undo, its
// rules) is never answered from the memo: each answer equals a fresh evaluation.
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
for (const f of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "stackup", "net-intent", "signals", "rules", "viastack",
  "board-shape", "undo-store", "polygon-pour"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const via = (id, x, y, net) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .8, drill: .3});

const project = A.project("Two boards"), a = project.documents.find(d => d.kind === "pcb"), b = A.sheet("pcb", "Second");
project.documents.push(b);
for (const [doc, k] of [[a, 0], [b, 1]]) {
  doc.outline = rect(0, 0, 40, 30);
  doc.items = [P.make(rect(1, 1, 30, 25), {id: "fill" + k, net: "GND", layer: "Top", removeDeadCopper: false}),
    via("g" + k, 7, 7, "GND"), via("h" + k, 12, 7, "GND"), via("s" + k, 20, 14, "SIG")];
}
const defs = new Map(), history = [], future = [];
let revision = 0;
U.reset(); P.live.reset(); P.live.setMode("manual");
const host = {project: () => project, doc: () => a, defs: () => defs, revision: () => revision, derive(f) { f(); }};
const previous = globalThis.WaffleNavHost;
globalThis.WaffleNavHost = host;
try {
  WaffleFollowHost.attach(host); P.live.attach(host);
  P.apply(a, defs, {project}); P.apply(b, defs, {project});
  J.record(project);
  const edit = change => { const before = U.mark(project); J.duringEdit(change); U.checkpoint(history, future, before, "edit"); J.record(project); revision++; };
  const jump = d => { assert.ok(U.jump(history, future, U.mark(project), d)); J.touch(project); revision++; };
  // A fresh evaluation: an option besides the project keeps inspectCopper from its memo.
  const fresh = doc => P.inspectCopper(doc, defs, {project, noMemo: true});
  const verdict = r => JSON.stringify({state: r.state, reason: r.reason || "", stale: r.stale, verified: r.verified, unpoured: r.unpoured, regions: r.regions.length});
  const same = (label, doc) => {
    const r = P.inspectCopper(doc, defs, {project});
    assert.equal(verdict(r), verdict(fresh(doc)), label + ": the answer equals a fresh evaluation");
    return r;
  };

  // The board not shown is remembered, and two boards read in turn keep their reports.
  const rb = same("unshown board", b);
  assert.equal(P.inspectCopper(b, defs, {project}), rb, "an unshown board's report is remembered");
  const ra = same("shown board", a);
  assert.equal(P.inspectCopper(b, defs, {project}), rb, "reading the shown board keeps the other board's report");
  assert.equal(P.inspectCopper(a, defs, {project}), ra, "and reading that board keeps the shown board's");
  assert.equal(P.contactRegions(b, defs, {project}).length, rb.regions.length, "contactRegions reads the remembered report");
  assert.equal(rb.state, "current");

  // Changes to the unshown board while it is not shown.
  const fill = b.items.find(i => i.id === "fill1"), sig = b.items.find(i => i.id === "s1");
  edit(() => { sig.x += 3; });
  let r = same("a via of the unshown board moved", b);
  assert.notEqual(r, rb); assert.equal(r.state, "stale");
  assert.equal(P.inspectCopper(b, defs, {project}), r, "remembered again");
  edit(() => { fill.clearance = .4; });
  same("the unshown board's pour setting changed", b);
  edit(() => { P.apply(b, defs, {project}); });
  r = same("the unshown board repoured", b);
  assert.equal(r.state, "current");
  jump(-1);
  r = same("Undo of the repour", b);
  assert.equal(r.state, "stale");
  jump(1);
  same("Redo", b);
  // An edit of the shown board, then the unshown one read again.
  edit(() => { a.items.find(i => i.id === "s0").y += 2; });
  same("after an edit of the shown board", b);
  same("the shown board", a);
  // The unshown board's rules replaced while it is not shown.
  edit(() => { b.rules = {format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: .6, trackWidth: .15, viaDrill: .3}, nets: {}}; });
  same("the unshown board's rules changed", b);
  same("the shown board", a);
  // The copper a board came with: what an output takes from a remembered report does not cover an object that changed
  // with nobody told.
  edit(() => {
    const d = a.pcbDrawing;
    P.apply(a, defs, {project});
    for (const k of ["pourSignatures", "pourSignatureVersion"]) delete d[k];
    for (const i of a.items) delete i.copperBasis;
    d.sourceFill = true; a.sourcePourSignature = WafflePCBPours.signature(a, defs, project);
  });
  const told = P.inspectCopper(a, defs, {project}), filled = () => P.outputCopper(a, defs, {project}).filled;
  assert.equal(told.reason, "source-adoption");
  assert.deepEqual(filled(), []);
  a.items.find(i => i.id === "s0").x += 2;
  assert.equal(P.inspectCopper(a, defs, {project}), told, "remembered");
  assert.deepEqual(filled(), ["fill0"]);
  console.log("pour-memo-unshown: an unshown board's copper verdict is remembered, and never stale after a change");
} finally {
  globalThis.WaffleNavHost = previous;
  P.live.reset(); U.reset();
}
