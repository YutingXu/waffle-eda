"use strict";
// The pour state a frame reads after an edit (WafflePolygonPour.displayState, staleStands in
// polygon-pour.js): on a board that came with its copper, a report that said "stale" stands over
// edits of the board's objects, and no report signs the board again until the objects are those of
// a board a report found not stale, or anything outside the objects changes. Seeded random edits run through the real undo journal (moves, new and removed
// objects, objects replaced under their ids, pour edits, rule edits, undo and redo, objects put back by hand), on a small board and
// on one of thousands of objects; after every step the state must equal the one a report made
// afresh gives. The two cases the kept state cannot see are shown at the end.
// Run: node tests/pcb/pour-stale-stands.cjs [--quick]
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "impedance",
  "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "design-query-record",
  "query", "net-intent", "signals", "rules", "viastack", "undo-store", "edit-summary", "polygon-pour"]) require(appFile(name + ".js"));
const {board} = require("../support/stitched-ground.cjs");
const A = Waffle, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// imported: the copper came with the board (the importer's artwork); else the engine poured it.
function setup(extra, seed, imported = true) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const {project, doc, defs} = board({imported});
  let uid = 0;
  for (let k = 0; k < extra; k++) {
    const x = 29 + r() * 10, y = 1 + r() * 18;
    doc.items.push(k % 3 ? {id: "xt" + k, kind: "track", layer: pick(["Top", "Bottom"]), net: "S" + (k % 7), width: .15, points: [[x, y], [x + r(), y + r() * .3]]}
      : k % 2 ? {id: "xv" + k, kind: "via", x, y, diameter: .5, drill: .25, layer: "Multi", net: "S" + (k % 7)}
        : {id: "xg" + k, kind: "graphic", layer: "Top Silk", width: .1, points: [[x, y], [x + .4, y]]});
  }
  // The copper came with this board: its stamp is of the board as it is now.
  if (extra && imported) WafflePCBPours.storeSignature(doc, defs, project);
  let revision = 0;
  const host = {project: () => project, doc: () => doc, defs: () => defs, revision: () => revision, isDirty: () => true, info() {}, registerAction() {},
    invalidate() {}, redraw() {}, on: () => () => {}, selection: () => [], drag: () => null, derive(fn) { fn(); }};
  P.live.reset(); globalThis.WaffleNavHost = host; WaffleFollowHost.attach(host); P.live.attach(host); P.live.setMode("manual");
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [], moved = [];
  const kinds = k => doc.items.filter(i => i.kind === k);
  const ops = [
    ["move a via", () => { const v = pick(kinds("via")); moved.push([v, v.x, v.y]); v.x += (r() - .5); v.y += (r() - .5) * .4; return [v]; }],
    ["move a track", () => { const t = pick(kinds("track")); t.points = t.points.map(p => [p[0] + .05, p[1]]); return [t]; }],
    ["move a silk line", () => { const g = pick(kinds("graphic")); if (!g) return undefined; g.points = g.points.map(p => [p[0], p[1] + .05]); return [g]; }],
    ["a field no copper reads", () => { const i = pick(doc.items); i.note = "n" + (++uid); return [i]; }],
    ["a label off the copper", () => { let l = doc.items.find(i => i.kind === "label"); if (!l) { l = {id: "lab", kind: "label", layer: "Top Silk", x: 30, y: 5, text: "A"}; doc.items.push(l); } else l.x += .1; return [l]; }],
    ["a via comes", () => { const v = {id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S1"}; doc.items.push(v); return [v]; }],
    ["a via goes", () => { const l = kinds("via").filter(v => String(v.id).startsWith("nv")); if (!l.length) return undefined; const v = pick(l); doc.items.splice(doc.items.indexOf(v), 1); return [v]; }],
    // Another object put in its place under its id (both are named, as the journal asks).
    ["a via is replaced under its id", () => { const v = pick(kinds("via")), now = {...v, x: v.x + (r() - .5) * .4}; doc.items[doc.items.indexOf(v)] = now; return [v, now]; }],
    // By hand, not by undo: the object is given the place it had.
    ["a via is put back where it was", () => { const m = moved.pop(); if (!m || !doc.items.includes(m[0])) return undefined; m[0].x = m[1]; m[0].y = m[2]; return [m[0]]; }],
    ["a pour's outline", () => { if (r() < .7) return undefined; const p = pick(kinds("polygon")); p.points = p.points.map((q, k) => k === 2 ? [q[0], q[1] + (r() < .5 ? .1 : -.1)] : q); return [p]; }],
    ["a pour's setting", () => { if (r() < .7) return undefined; const p = pick(kinds("polygon")); p.clearance = pick([undefined, .3, .4]); return [p]; }],
    ["a rule", () => { if (r() < .8) return undefined; const book = R.migrate(R.stored(doc, project)); book.list.find(x => x.type === "clearance").gap = pick([.2, .25, .3]); R.store(doc, project, book); return null; }],
    ["the outline", () => { if (r() < .85) return undefined; doc.outline = doc.outline.map((q, k) => k === 1 ? [q[0] + .01, q[1]] : q); return null; }],
    ["the copper is stamped again", () => { if (!imported || r() < .85) return undefined; WafflePCBPours.storeSignature(doc, defs, project); return null; }],
    ["every moved via is put back", () => { if (r() < .5 || !moved.length) return undefined; const told = new Set(); while (moved.length) { const m = moved.pop(); if (doc.items.includes(m[0])) { m[0].x = m[1]; m[0].y = m[2]; told.add(m[0]); } } return [...told]; }],
    ["undo to the start", () => { if (r() < .6 || !history.length) return undefined; while (history.length) assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  function edit(name, apply, declared = r() < .5) {
    const before = U.mark(project), told = apply();
    if (told === undefined) return null;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && declared) J.record(project, {doc, items: told}); else J.record(project);
    revision++;
    return Array.isArray(told) ? "objects" : told === "jump" ? "jump" : "outside";
  }
  // The state as the frame asks it, and as a report made afresh gives it (an option beyond the
  // project: such a report is neither kept nor read from the kept one).
  const shown = report => report.reason === "source-adoption" || report.state === "current" ? "source" : report.state === "none" ? "none" : "stale";
  const afresh = () => P.inspectCopper(doc, defs, {project, afresh: true});
  const fresh = () => shown(afresh());
  // The report the live refill asks for after an edit: where the stale verdict stands, the board is not signed again.
  const refill = () => P.inspectCopper(doc, defs, {project}, "live");
  // Whether the frame's answer made a report: one made for this position is then the kept one.
  const reported = () => !!P.inspectCopper(doc, defs, {}, true);
  return {r, pick, doc, defs, project, ops, edit, fresh, afresh, refill, shown, reported, kept: () => P.displayState(doc, defs), kinds, bytes: () => JSON.stringify(project)};
}

// live: the refill's report is asked first at every step, as the live refill does after an edit.
function run(extra, steps, seed, label, imported = true, live = false) {
  const S = setup(extra, seed, imported), seen = new Set(), unread = new Set();
  let apart = false;
  let stood = 0, reports = 0, stale = 0, unseen = 0, n = 0, before = null;
  const check = (name, step) => {
    const report = S.afresh(), want = S.shown(report), mine = live ? S.refill() : null, got = S.kept(), was = before;
    before = want;
    if (mine && S.shown(mine) === want) {
      // The pours the refill is to pour again are those of a report made afresh.
      assert.deepEqual([[...mine.stale].sort(), [...mine.unpoured].sort(), [...mine.verified].sort()], [[...report.stale].sort(), [...report.unpoured].sort(), [...report.verified].sort()], label + ", " + name + ": the refill's report names the pours a fresh one names");
      assert.equal(got, want, label + ", " + name + ": the frame reads the refill's report");
    }
    n++; if (S.reported()) reports++; else stood++;
    const bytes = S.bytes(), known = seen.has(bytes);
    if (want !== "stale") seen.add(bytes); else stale++;
    if (got === want) { apart = false; return; }
    // With the live refill no other report is made: a board it left as stale reads so until
    // something outside the objects changes, over further edits of objects and when an undo returns to it.
    if (live && (unread.has(bytes) || apart && step === "objects")) { assert.equal(got, "stale"); unread.add(bytes); apart = true; unseen++; return; }
    // The one difference allowed: an edit of objects gave a stale board the objects its copper was
    // made for, and the board is not, byte for byte with what surrounds it, any board a report
    // found not stale (the two cases shown below).
    assert.ok(imported && got === "stale" && was === "stale" && step === "objects", label + ", " + name + ": the kept state is " + got + ", a report made afresh says " + want);
    assert.ok(!known, label + ", " + name + ": a board a report found not stale reads as stale");
    unseen++;
    // With the live refill the copper that reads as stale is poured again. Without it, the next
    // report that is made (the Pour Manager asks for one) puts the frame's answer right.
    if (live) { unread.add(bytes); apart = true; return; }
    P.inspectCopper(S.doc, S.defs);
    assert.equal(S.kept(), want, label + ", " + name + ": after a report the frame agrees");
  };
  check("first");
  for (let k = 0; k < steps; k++) { const [name, apply] = S.pick(S.ops), step = S.edit(name, apply); if (step) check(name + " (step " + k + ")", step); }
  console.log("ok - " + label + ": " + S.doc.items.length + " objects, " + n + " states equal a fresh report's (" + stale + " stale), " + stood + " without a report, " + reports + " with one, " + unseen + " stale where a fresh report was not (the cases shown at the end)");
  // Copper the engine poured is stale pour by pour: its state is asked of a report every time.
  if (live) assert.equal(stood, 0, label + ": the refill made a report at every step");
  else if (imported) assert.ok(stood > n * .3, label + ": the stale state stood without a report (" + stood + " of " + n + ")");
  else assert.equal(stood, 0, label + ": every state came from a report");
  assert.ok(stale < n && stale > 0, label + ": the board was stale at some steps and not at others");
  U.reset();
}
run(0, quick ? 150 : 600, 3, "small board");
run(0, quick ? 150 : 600, 77, "small board, another seed");
run(3000, quick ? 40 : 160, 5, "board of thousands");
run(0, quick ? 150 : 500, 9, "copper the engine poured", false);
run(0, quick ? 150 : 600, 14, "small board, with the live refill's report", true, true);
run(3000, quick ? 40 : 120, 6, "board of thousands, with the live refill's report", true, true);
run(0, quick ? 100 : 300, 15, "copper the engine poured, with the live refill's report", false, true);

// What the kept state cannot see.
{
  const S = setup(0, 1), via = S.kinds("via").find(v => v.id === "s1"), x = via.x;
  assert.equal(S.kept(), "source");
  S.edit("move", () => { via.x += 1; return [via]; }, true);
  assert.equal(S.kept(), "stale");
  // Put back by hand: the objects are those of the board the first report found not stale.
  S.edit("back", () => { via.x = x; return [via]; }, true);
  assert.equal(S.kept(), "source", "the objects of a board found not stale are recognised");
  // 1. The same, with a field no copper reads changed in between: the board signs as the copper's
  // does, its objects are not byte for byte those of the first board.
  S.edit("move", () => { via.x += 1; return [via]; }, true);
  S.edit("a field no copper reads", () => { via.note = "checked"; return [via]; }, true);
  assert.equal(S.kept(), "stale");
  S.edit("back", () => { via.x = x; return [via]; }, true);
  assert.equal(S.fresh(), "source");
  assert.equal(S.kept(), "stale", "known: stale stands until a report is made");
  P.inspectCopper(S.doc, S.defs);
  assert.equal(S.kept(), "source");
  U.reset();
}
{
  // 2. A board opened stale (its copper was made for objects no report of this session has seen),
  // then given those objects by hand.
  const S = setup(0, 2), via = S.kinds("via").find(v => v.id === "s1"), x = via.x;
  via.x += 1; U.reset(); J.touch(S.project); J.sync(S.project);
  assert.equal(S.kept(), "stale");
  S.edit("to the place the copper was made for", () => { via.x = x; return [via]; }, true);
  assert.equal(S.fresh(), "source");
  assert.equal(S.kept(), "stale", "known: stale stands until a report is made");
  P.inspectCopper(S.doc, S.defs);
  assert.equal(S.kept(), "source");
  U.reset();
}
// The live refill adopts copper that came with the board when a report finds it current (runLegacy:
// adopt): the board then keeps its own copper and signs it as the engine's. A stale verdict that
// stands only spares the refill that adoption where there is nothing to adopt.
require("../support/async-suite.cjs")(async () => {
  const S = setup(0, 3);
  assert.equal(S.fresh(), "source");
  assert.ok(S.doc.pcbDrawing.sourceFill && !S.doc.pcbDrawing.pourSignatures, "the board's copper is the source file's");
  P.live.setMode("live");
  P.live.schedule();
  await P.live.pendingSave(S.doc);
  assert.ok(!S.doc.pcbDrawing.sourceFill && S.doc.pcbDrawing.pourSignatures, "the live refill adopted the copper");
  assert.equal(S.fresh(), "source");
  P.live.setMode("manual"); U.reset();
  console.log("PASS the stale pour state stands over edits of the board's objects");
});
