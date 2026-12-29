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
// Then edits undone before any caller asks again: the journal has moved on and names no change (an object that
// came and went) or one that ended as it began, and what a scope measured before the edit, or while it stood,
// is not what the board holds. Last, a refill that writes the poured copper alone.
// Run: node tests/checks/rules-compile-kept.cjs [--quick]
const assert = require("node:assert/strict");
const B = require("./support/scope-board.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["geometry", "land-contours", "edit-summary", "dfa", "viastack"]) require(appFile(m + ".js"));
const {rng, pick, rec, defs, rule, narrow, NETS} = B;
const R = WaffleRules, K = R.kit, U = WaffleUndoStore, J = WaffleJournal, quick = process.argv.includes("--quick");
// Another library: its resistor's pads lie farther out, so a scope that measures from a part's copper
// answers otherwise with it.
const other = new Map(defs), r0 = defs.get("std-r");
other.set("std-r", {...r0, footprint: {...r0.footprint, pads: r0.footprint.pads.map(q => ({...q, x: q.x * 4, w: q.w * 3}))}});

// Compiled afresh by the same path: where the journal cannot say where it is, nothing is kept.
const afresh = (doc, o) => { const E = globalThis.WaffleEditSummary; globalThis.WaffleEditSummary = {...E, cursor: () => null}; try { return R.compiled(doc, o); } finally { globalThis.WaffleEditSummary = E; } };
const dragging = fn => { const h = {drag: () => ({kind: "move"})}; globalThis.WaffleNavHost = h; const prev = WaffleKernelHost.provide("editor", h); try { return fn(); } finally { delete globalThis.WaffleNavHost; WaffleKernelHost.provide("editor", prev); } };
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
let kept = 0, again = 0, keptDragging = 0, freshDragging = 0, steps = 0, undone = 0, unnamed = 0;
for (const [kind, list] of Object.entries(boards)) for (const seed of quick ? [1] : [1, 2, 3]) {
  const r = rng(seed * 31 + kind.length), S = B.board(r, list), {doc, project} = S;
  const ops = B.operations(S, r);
  const store = book(doc, project);
  U.reset(); store(); J.touch(project); J.sync(project);
  assert.ok(R.compiled(doc, {project}).byType.clearance.length > 3 && R.compiled(doc, {}).byType.clearance.length > 3, "the board's rules are the book's");
  const callers = [{defs, project}, {project}, {}, {defs: other, project}];
  let last = callers.map(o => R.compiled(doc, o));
  for (let step = 0; step < (quick ? 40 : 90); step++) {
    const [name, apply] = pick(r, ops);
    if (apply() === undefined) continue;
    store(); J.touch(project); J.sync(project); steps++;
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
  // A compile first asked while an edit stood, and kept past its undo: what it measured then is not the board's.
  {
    const undo = change => { const history = [], future = [], before = U.mark(project); change(); U.checkpoint(history, future, before, "edit"); J.record(project);
      return () => { assert.ok(U.jump(history, future, U.mark(project), -1)); J.record(project); }; };
    pick(r, doc.items.filter(i => i.kind === "part")).x += 1; J.touch(project); J.sync(project);
    const held = callers.map(o => R.compiled(doc, o));
    const back = undo(() => { for (const net of NETS) doc.items.push({id: "long-" + net, kind: "track", layer: "Top", net, width: .2, points: [[1, 1], [59, 39]]}); });
    for (const c of held) says(c, doc);
    back();
    callers.forEach((o, k) => assert.equal(says(R.compiled(doc, o), doc), says(afresh(doc, o), doc), kind + " seed " + seed + " caller " + k + ": asked while an edit stood, answers as a fresh compile does after its undo"));
  }
  // Edits of the board's objects, each undone with no compile asked for in between. After every other one, a
  // caller that still held its compile asked it while the edit stood.
  const edits = ops.filter(([name]) => /^(add|remove|move|part|track|two|rename)/.test(name));
  for (let step = 0; step < (quick ? 16 : 40); step++) {
    const [name, apply] = pick(r, edits), at = J.recordedChanges(doc, null).seq, history = [], future = [], before = U.mark(project);
    const held = callers.map(o => R.compiled(doc, o));
    if (apply() === undefined) continue;
    U.checkpoint(history, future, before, name); J.record(project);
    if (step % 2) for (const c of held) try { says(c, doc); } catch (e) { assert.match(e.message, /anchor is unavailable/); }
    assert.ok(U.jump(history, future, U.mark(project), -1), name + " is undone"); J.record(project);
    undone++; if (!J.recordedSides(doc, at).sides.length) unnamed++;
    callers.forEach((o, k) => assert.equal(says(R.compiled(doc, o), doc), says(afresh(doc, o), doc),
      kind + " seed " + seed + " undone step " + step + " (" + name + ") caller " + k + ": answers as a fresh compile does"));
  }
}
assert.ok(undone > (quick ? 40 : 300) && unnamed > (quick ? 5 : 60), JSON.stringify({undone, unnamed}));
// An anchor deleted and brought back by Undo, with the rules asked in between: the scope binds again. (An
// anchor can be any named object: a part coming or going compiles the rules again in any case.)
{
  const S = B.board(rng(7), [...named(), rule("clearance", "near", 'object near "Fence" within 6 mm', {scope2: rec("object"), gap: .45})]), {doc, project} = S, o = {defs, project};
  const store = book(doc, project), anchor = doc.items.find(i => i.kind === "track"), history = [], future = [];
  anchor.name = "Fence";
  U.reset(); store(); J.touch(project); J.sync(project);
  const near = () => R.compiled(doc, o).byType.clearance.some(x => x.id === "near");
  assert.ok(near(), "the rule is bound to its anchor");
  const before = U.mark(project); doc.items.splice(doc.items.indexOf(anchor), 1); U.checkpoint(history, future, before, "delete"); J.record(project);
  assert.ok(!near() && R.compiled(doc, o).diagnostics.length === 1, "without its anchor the rule has no scope");
  assert.ok(U.jump(history, future, U.mark(project), -1)); J.record(project);
  assert.ok(near(), "the anchor is back, and the rule with it");
  assert.equal(says(R.compiled(doc, o), doc), says(afresh(doc, o), doc));
}
// A rule whose scope names nothing is not compiled again for each edit, only for one that may give it its object.
{
  const S = B.board(rng(7), [...named(), rule("clearance", "near", "object near Nothing within 6 mm", {scope2: rec("object"), gap: .45})]), {doc, project} = S, o = {defs, project};
  const store = book(doc, project), track = doc.items.find(i => i.kind === "track"), part = doc.items.find(i => i.kind === "part");
  U.reset(); store(); J.touch(project); J.sync(project);
  let last = R.compiled(doc, o);
  assert.ok(last.diagnostics.length);
  const again = change => { change(); J.touch(project); J.record(project); const now = R.compiled(doc, o), fresh = now !== last; last = now; return fresh; };
  assert.equal(again(() => { track.points = track.points.map(([x, y]) => [x + .5, y]); }), false, "a track moved");
  assert.equal(again(() => { part.x += 1; }), false, "a part moved");
  assert.equal(again(() => { part.value = "typed"; }), false, "a value typed");
  assert.equal(again(() => { doc.items.push({...track, id: "came"}); }), true, "an object came");
  assert.equal(again(() => { doc.items.pop(); }), true, "an object went");
  assert.equal(again(() => { track.name = "Nothing"; }), true, "an object was named");
  assert.equal(last.diagnostics.length, 0, "and the scope is bound");
  assert.equal(again(() => { delete track.name; }), true, "its name went");
  assert.ok(last.diagnostics.length);
  assert.equal(again(() => { track.ref = "Nothing"; }), true, "it got a designator");
  assert.equal(last.diagnostics.length, 0, "which binds the scope as well");
}
// One whose anchor has no geometry may have it after any edit.
{
  const S = B.board(rng(7), [...named(), rule("clearance", "near", 'object near "Fence" within 6 mm', {scope2: rec("object"), gap: .45})]), {doc, project} = S, o = {defs, project};
  const store = book(doc, project), track = doc.items.find(i => i.kind === "track"), points = track.points;
  track.name = "Fence"; track.points = [points[0]];
  U.reset(); store(); J.touch(project); J.sync(project);
  assert.deepEqual(R.compiled(doc, o).diagnostics.map(d => d.code), ["geometry"]);
  track.points = points; J.touch(project); J.record(project);
  assert.equal(R.compiled(doc, o).diagnostics.length, 0, "the track has its line, and the rule its scope");
}
// The poured copper alone (live pours write no object) can bring the board another copper layer, where a
// stacked land has another shape: what measured one measures again. The rules' compile and a query's own plan
// both ask, and neither lists the board's objects for it.
for (const asked of ["rules", "query"]) {
  const S = B.board(rng(5), [...named(), rule("clearance", "near", "object near origin of R2 within 6 mm", {scope2: rec("object"), gap: .45})]), {doc, project} = S;
  const store = book(doc, project), via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.ref === "R2");
  // Its land is within 6 mm of R2 on an inner layer alone.
  Object.assign(via, {x: part.x, y: part.y + 7, stackMode: "tmb", padStack: {Top: {diameter: .6}, Mid: {diameter: 4}, Bottom: {diameter: .6}}});
  for (const i of doc.items) if (i.layer === "Inner 1") i.layer = "Top";
  const region = layer => ({layer, outer: [[0, 0], [1, 0], [1, 1]]});
  (doc.pcbDrawing ||= {}).pours = [region("Top")];
  U.reset(); store(); J.touch(project); J.sync(project);
  let passes = 0;
  Object.defineProperty(doc.items, Symbol.iterator, {configurable: true, value() { passes++; return Array.prototype[Symbol.iterator].call(this); }});
  const near = () => {
    const from = passes, test = asked === "rules" ? R.compiled(doc, {defs, project}).byType.clearance.find(x => x.id === "near").m1 :
      WaffleDesignQuery.compile("object near origin of R2 within 6 mm", {project, doc, domain: "pcb"}).plan.matches;
    return {passes: passes - from, near: test({...via})};
  };
  assert.equal(near().near, false, "the stacked via is not near R2 on the outer layers");
  for (const [pours, want] of [[[region("Top"), region("Inner 1")], true], [[region("Top"), region("Inner 1")], true], [[region("Top")], false]]) {
    const at = J.documentVersions(doc, project, true);
    doc.pcbDrawing.pours = pours; J.touch(project); J.sync(project);
    const now = J.documentVersions(doc, project, true), got = near();
    assert.ok(now.pours > at.pours && now.seq === at.seq && now.outer === at.outer, "only the poured copper changed");
    assert.deepEqual(got, {passes: 0, near: want}, asked + " after a refill on " + pours.map(x => x.layer).join(" and "));
  }
}
assert.ok(kept > (quick ? 100 : 400) && again > (quick ? 50 : 200), JSON.stringify({kept, again}));
assert.ok(keptDragging > (quick ? 30 : 100) && freshDragging > (quick ? 10 : 40), JSON.stringify({keptDragging, freshDragging}));
console.log("rules-compile-kept: ok (" + steps + " edits; compiles kept " + kept + ", made again " + again + "; during drags kept " + keptDragging + ", made afresh " + freshDragging + "; edits undone " + undone + ", " + unnamed + " of them leaving no object named)");
