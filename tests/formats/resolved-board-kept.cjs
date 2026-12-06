"use strict";
// The board row of the editor's resolved geometry after an edit of items (resolved-geometry.js,
// sourceBoardAgain): a board with poured copper keeps its other fields, its layers and its rules,
// and reads only its copper afresh. Seeded random edits run through the real undo journal (moves,
// new and removed objects, layers, pour edits, a refill, field and rule edits, undo and redo), on a
// small board and on one of thousands of objects; after every step the editor's view must equal a
// fresh snapshot of the same project: its features in board order, its bores and its layers.
// Run: node tests/formats/resolved-board-kept.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "impedance",
  "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "design-query-record",
  "query", "net-intent", "signals", "rules", "viastack", "undo-store", "edit-summary", "polygon-pour"]) require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");
const {board} = require("../support/stitched-ground.cjs");
const P = WafflePolygonPour, U = WaffleUndoStore, R = WaffleRules, G = WaffleResolvedGeometry, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

function run(extra, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const {project, doc, defs} = board({twoNets: seed % 2 === 0});
  let uid = 0;
  for (let k = 0; k < extra; k++) {
    const x = 29 + r() * 10, y = 1 + r() * 18;
    doc.items.push(k % 3 ? {id: "xt" + k, kind: "track", layer: pick(["Top", "Bottom"]), net: "S" + (k % 7), width: .15, points: [[x, y], [x + r(), y + r() * .3]]}
      : k % 2 ? {id: "xv" + k, kind: "via", x, y, diameter: .5, drill: .25, layer: "Multi", net: "S" + (k % 7)}
        : {id: "xg" + k, kind: "graphic", layer: pick(["Top Silk", "Mechanical 3"]), width: .1, points: [[x, y], [x + .4, y]]});
  }
  // A part whose footprint draws on a layer no other object uses.
  const pkg = {id: "pkg-own-layer", name: "PKG", footprint: {pads: [{number: "1", x: 0, y: 0, w: .6, h: .6, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", layer: "Mechanical 5", width: .1, points: [[-1, -1], [1, -1]]}]}};
  project.library.push(pkg); defs.set(pkg.id, pkg);
  if (extra) P.apply(doc, defs, {project});
  P.live.reset(); U.reset(); U.touch(project); U.sync(project);
  const history = [], future = [];
  const kinds = k => doc.items.filter(i => i.kind === k);
  const ops = [
    ["move a via", () => { const v = pick(kinds("via")); v.x += (r() - .5); return [v]; }],
    ["move a track", () => { const t = pick(kinds("track")); t.points = t.points.map(p => [p[0] + .05, p[1]]); return [t]; }],
    ["a track changes layer", () => { const t = pick(kinds("track")); t.layer = pick(["Top", "Bottom"]); return [t]; }],
    ["a graphic on a layer of its own comes", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9", "Top Silk", "Bottom Paste"]), width: .1, points: [[30, 2 + r() * 10], [31, 3]]}; doc.items.push(g); return [g]; }],
    ["a graphic comes in the middle of the list", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9", "Top Silk"]), width: .1, points: [[30, 2 + r() * 10], [31, 3]]}; doc.items.splice(Math.floor(r() * doc.items.length), 0, g); return [g]; }],
    ["a graphic changes layer", () => { const l = kinds("graphic"); if (!l.length) return undefined; const g = pick(l); g.layer = pick(["Mechanical 3", "Mechanical 9", "Top", "Bottom Paste"]); return [g]; }],
    ["a part comes", () => { if (r() < .5) return undefined; const part = {id: "np" + (++uid), kind: "part", def: pkg.id, ref: "U" + uid, x: 31 + r() * 6, y: 3 + r() * 12, pinNets: {"1": "S1"}}; doc.items.push(part); return [part]; }],
    ["a part goes", () => { const l = kinds("part"); if (!l.length) return undefined; const part = pick(l); doc.items.splice(doc.items.indexOf(part), 1); return [part]; }],
    ["a graphic goes", () => { const l = kinds("graphic"); if (!l.length) return undefined; const g = pick(l); doc.items.splice(doc.items.indexOf(g), 1); return [g]; }],
    ["a via comes", () => { const v = {id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S1"}; doc.items.push(v); return [v]; }],
    ["a via comes in the middle of the list", () => { const v = {id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S2"}; doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return [v]; }],
    // The order of the board's layers of their own is the order their first objects are met in.
    ["a graphic comes first on a layer of its own", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9"]), width: .1, points: [[30, 3], [31, 3]]}; doc.items.splice(Math.floor(r() * 3), 0, g); return [g]; }],
    ["the first object on a layer of its own goes", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; const g = l[0]; doc.items.splice(doc.items.indexOf(g), 1); return [g]; }],
    ["the first object on a layer of its own changes layer", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; l[0].layer = pick(["Mechanical 3", "Mechanical 9", "Top"]); return [l[0]]; }],
    ["objects come at the start of the list", () => { const l = [0, 1, 2].map(() => ({id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S1"})); doc.items.unshift(...l); return l; }],
    ["a graphic comes just before or after the first on its layer", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; const g = {id: "ng" + (++uid), kind: "graphic", layer: l[0].layer, width: .1, points: [[30, 4], [31, 4]]}; doc.items.splice(doc.items.indexOf(l[0]) + (r() < .5 ? 0 : 1), 0, g); return [g]; }],
    ["the first object on a layer of its own moves later in the list", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; doc.items.splice(doc.items.indexOf(l[0]), 1); doc.items.push(l[0]); return [l[0]]; }],
    ["a track moves to a layer of its own", () => { const t = pick(kinds("track")); t.layer = pick(["Mechanical 3", "Mechanical 9", "Top"]); return [t]; }],
    ["two objects change places in the list", () => { const k = Math.floor(r() * (doc.items.length - 1)), a = doc.items[k], b = doc.items[k + 1]; doc.items[k] = b; doc.items[k + 1] = a; return [a, b]; }],
    ["an object moves elsewhere in the list", () => { const k = Math.floor(r() * doc.items.length), i = doc.items[k]; doc.items.splice(k, 1); doc.items.splice(Math.floor(r() * doc.items.length), 0, i); return [i]; }],
    ["a via goes", () => { const l = kinds("via").filter(v => String(v.id).startsWith("nv")); if (!l.length) return undefined; const v = pick(l); doc.items.splice(doc.items.indexOf(v), 1); return [v]; }],
    ["a pour's outline", () => { if (r() < .6) return undefined; const p = pick(kinds("polygon")); p.points = p.points.map((q, k) => k === 2 ? [q[0], q[1] + (r() < .5 ? .1 : -.1)] : q); return [p]; }],
    // The copper is poured again: the pours and their record change, with no item.
    ["a refill", () => { if (r() < .5) return undefined; P.apply(doc, defs, {project}); return null; }],
    ["a rule", () => { if (r() < .8) return undefined; const book = R.migrate(R.stored(doc, project)); book.list.find(x => x.type === "clearance").gap = pick([.2, .25, .3]); R.store(doc, project, book); return null; }],
    ["the outline", () => { if (r() < .85) return undefined; doc.outline = doc.outline.map((q, k) => k === 1 ? [q[0] + .01, q[1]] : q); return null; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  let n = 0, incremental = 0, copper = 0, since = null, firsts = 0;
  const check = name => {
    const view = G.readEditor(project, doc);
    assert.ok(view, label + ", " + name + ": the editor's view is read");
    const fresh = G.read({kind: "snapshot", project, root: doc, revision: view.revision});
    const mine = [...view.features()], theirs = [...fresh.features()];
    assert.deepEqual(mine, theirs, label + ", " + name + ": the features are a fresh snapshot's");
    assert.deepEqual([...view.bores()], [...fresh.bores()], label + ", " + name + ": the bores");
    assert.deepEqual(view.layers, fresh.layers, label + ", " + name + ": the layers");
    // The first object met on each layer of its own, kept from edit to edit, where it stood when last brought up to date.
    const kept = G.keptFirsts(project, doc);
    if (kept && kept.seq === U.recordedChanges(doc, null).seq) {
      const M = WaffleGeometryMaterial, PCB = WafflePCBAppearance, first = new Map();
      const own = name => !!name && name !== "Multi" && PCB.index(name) < 0 && !["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"].includes(name);
      doc.items.forEach((item, k) => M.itemLayers(doc, defs, item, name => { if (own(name) && !first.has(name)) first.set(name, [name, item.id, k]); }));
      assert.deepEqual(kept.rows.sort(), [...first.values()].sort(), label + ", " + name + ": the first object on each layer of its own");
      firsts++;
    }
    if (since && view.changes(since).kind === "incremental") incremental++;
    if (mine.some(f => f.key.role === "pour")) copper++;
    since = view.revision; n++;
  };
  check("first");
  for (let k = 0; k < steps; k++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .6) U.record(project, {doc, items: told}); else U.record(project);
    check(name + " (step " + k + ")");
  }
  console.log("ok - " + label + ": " + doc.items.length + " objects, " + n + " views equal a fresh snapshot, " + incremental + " brought up to date from the journal, " + copper + " with current copper, " + firsts + " kept first objects checked");
  assert.ok(firsts > 10, label + ": the first objects of the layers of their own were kept and checked");
  assert.ok(incremental > n * .5, label + ": most views were brought up to date, not rebuilt");
  assert.ok(copper > 0 && copper < n, label + ": the copper was current at some steps and not at others");
  U.reset();
}
run(0, quick ? 80 : 300, 3, "small board");
run(0, quick ? 80 : 300, 8, "small board, two nets");
run(2500, quick ? 25 : 90, 5, "board of thousands");
console.log("PASS the board row of the editor's geometry equals a fresh snapshot after every edit");
