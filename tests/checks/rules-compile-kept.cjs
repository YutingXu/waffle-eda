"use strict";
// A board's compiled rules are kept across edits (rules.js compiledRules) for each library and project a
// caller asks with, a caller without a project among them, and through a drag that moves objects the
// journal has not recorded. Seeded random edits through the real journal: rule values, priorities, order,
// rules added and taken off, net classes, component classes, pairs, rooms, parameters, parts renamed,
// re-pinned, added and removed, and objects moved, on boards whose scopes read named sets only, the
// geometry around an anchor (its origin, or its copper as the library draws it), a room, or a net's length. After each edit, every caller's compile must
// answer as one made afresh: the same rows, and the same verdict of every row on every object. Then a
// drag moves a part and a via, and stretches a track, without recording it, and each compile asked during it must answer
// as one made afresh from the board as the drag left it; once the drag is over, as one made from the board.
// Run: node tests/checks/rules-compile-kept.cjs [--quick]
const assert = require("node:assert/strict");
const B = require("./support/scope-board.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["geometry", "land-contours", "edit-summary"]) require(appFile(m + ".js"));
const {rng, pick, rec, defs, rule, narrow, NETS} = B;
const R = WaffleRules, K = R.kit, U = WaffleUndoStore, quick = process.argv.includes("--quick");
// Another library: its resistor's pads lie farther out, so a scope that measures from a part's copper
// answers otherwise with it.
const other = new Map(defs), r0 = defs.get("std-r");
other.set("std-r", {...r0, footprint: {...r0.footprint, pads: r0.footprint.pads.map(q => ({...q, x: q.x * 4, w: q.w * 3}))}});

// Compiled afresh by the same path: where the journal cannot say where it is, nothing is kept.
const afresh = (doc, o) => { const E = globalThis.WaffleEditSummary; globalThis.WaffleEditSummary = {...E, cursor: () => null}; try { return R.compiled(doc, o); } finally { globalThis.WaffleEditSummary = E; } };
const dragging = fn => { globalThis.WaffleNavHost = {drag: () => ({kind: "move"})}; try { return fn(); } finally { delete globalThis.WaffleNavHost; } };
// Every rule subject of every object and every net, and what each rule row says of it.
const subjects = doc => { const out = [];
  for (const i of doc.items) K.ruleSubjects(i, defs, doc).forEach(base => { const at = i.kind === "part" ? [i.x, i.y] : i.points ? i.points[0] : [i.x, i.y];
    if (!base.box) Object.assign(base, {at, box: [at[0], at[1], at[0], at[1]]}); out.push(base); });
  // And every net, as a length rule asks of one.
  for (const n of [...NETS, "N20", "N21"]) out.push({kind: "net", name: n, net: n});
  return out; };
const rowJSON = row => JSON.stringify(row, (k, v) => k === "m1" || k === "m2" || k === "scopePlan" || k === "scope2Plan" ? undefined : v);
const says = (C, doc) => { const rows = Object.values(C.byType).flat(), list = subjects(doc);
  return JSON.stringify([rows.map(rowJSON), list.map(s => rows.map(row => (row.m1(s) ? "1" : "0") + (row.m2 ? row.m2(s) ? "1" : "0" : "")).join(""))]); };
const long = (id, source) => ({id, name: id, type: "length", priority: 1, enabled: true, scope: rec(source), min: 6, max: null});
// The named-set scopes without the one that reads a track's length (any edit of an object compiles that again).
const named = () => narrow().filter(x => x.id !== "long-tracks");
const boards = {
  "named sets": () => named(),
  "near an anchor": () => [...named(), rule("clearance", "near", "object near origin of R1 within 6 mm", {scope2: rec("object"), gap: .5}),
    rule("clearance", "near-copper", "object near R2 within 2 mm", {scope2: rec("object"), gap: .45})],
  "in a room": () => [...named(), rule("clearance", "room", 'object in room "A"', {scope2: rec("object"), gap: .35})],
  "a net's length": () => [...named(), long("long-power", 'net in class "Power" and length > 4 mm'), long("long", "net where length > 14 mm")]};
// The stored rules of a board in a project are the project rule book's. The test board keeps its rules on
// the board, so they are written to the book whenever they change.
const P = WaffleProjectRules;
const book = (doc, project) => { let was = null; return () => { const now = JSON.stringify(doc.rules); if (now === was) return; was = now;
  P.edit(project, b => P.setBoard(b, project, doc, JSON.parse(now))); }; };
let kept = 0, again = 0, keptDragging = 0, freshDragging = 0, steps = 0;
for (const [kind, list] of Object.entries(boards)) for (const seed of quick ? [1] : [1, 2, 3]) {
  const r = rng(seed * 31 + kind.length), S = B.board(r, list), {doc, project} = S;
  const ops = B.operations(S, r);
  const store = book(doc, project);
  U.reset(); store(); U.touch(project); U.sync(project);
  assert.ok(R.compiled(doc, {project}).byType.clearance.length > 3 && R.compiled(doc, {}).byType.clearance.length > 3, "the board's rules are the book's");
  const callers = [{defs, project}, {project}, {}, {defs: other, project}];
  let last = callers.map(o => R.compiled(doc, o));
  for (let step = 0; step < (quick ? 40 : 90); step++) {
    const [name, apply] = pick(r, ops);
    if (apply() === undefined) continue;
    store(); U.touch(project); U.sync(project); steps++;
    const label = kind + " seed " + seed + " step " + step + " (" + name + ")";
    const now = callers.map(o => R.compiled(doc, o));
    callers.forEach((o, k) => {
      assert.equal(R.compiled(doc, o), now[k], label + ": the same compile until the journal moves");
      assert.equal(says(now[k], doc), says(afresh(doc, o), doc), label + " caller " + k + ": answers as a fresh compile does");
      if (now[k] === last[k]) kept++; else again++;
    });
    last = now;
    if (step % 3) continue;
    // A drag: objects move that the journal has not recorded.
    const part = pick(r, doc.items.filter(i => i.kind === "part")), via = pick(r, doc.items.filter(i => i.kind === "via")), track = pick(r, doc.items.filter(i => i.kind === "track"));
    const was = [part.x, part.y, via.x, track.points];
    part.x = r() * 60; part.y = r() * 40; via.x = r() * 60; track.points = track.points.map((q, i) => i ? [q[0] + 9, q[1] - 3] : q);
    callers.forEach((o, k) => {
      const during = dragging(() => R.compiled(doc, o));
      assert.equal(says(during, doc), says(afresh(doc, o), doc), label + " caller " + k + ": during a drag, answers as a fresh compile of the board as the drag left it");
      if (during === now[k]) keptDragging++; else freshDragging++;
    });
    [part.x, part.y, via.x, track.points] = was;
    callers.forEach((o, k) => assert.equal(says(R.compiled(doc, o), doc), says(afresh(doc, o), doc), label + " caller " + k + ": after the drag, answers as a fresh compile does"));
  }
}
assert.ok(kept > (quick ? 100 : 400) && again > (quick ? 50 : 200), JSON.stringify({kept, again}));
assert.ok(keptDragging > (quick ? 30 : 100) && freshDragging > (quick ? 10 : 40), JSON.stringify({keptDragging, freshDragging}));
console.log("rules-compile-kept: ok (" + steps + " edits; compiles kept " + kept + ", made again " + again + "; during drags kept " + keptDragging + ", made afresh " + freshDragging + ")");
