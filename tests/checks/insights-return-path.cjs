"use strict";
// Design Insights, the checks that read more than the edited net: the return path and crosstalk
// after a change that is not on the net itself
// (app/packages/insights/insights.js, insights-pcb.js, app/packages/si/si.js; issue #291):
//  * a stitching via, a plated hole or a stitching capacitor that is added, moved, renamed or
//    removed re-checks the layer changes it serves, and only those;
//  * a polygon drawn as copper, and a refill of poured copper (which edits no object), re-check
//    the nets routed over what changed;
//  * a track that is edited re-checks the nets routed beside its old and new place, and a pair
//    of nets is reported once whichever of the two was edited;
//  * after every step the incremental result equals a from-scratch pass: the same insights,
//    fields and order, also in Efficiency mode after its heavy pass;
//  * the analysis yields between segments, so a pass can stop every few milliseconds;
//  * the copper index answers as a plain edge-by-edge reading of the same rings does.
// Run: node tests/checks/insights-return-path.cjs [--quick]
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules",
  "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "si", "return-path", "erc", "design-query", "undo-store", "insights", "insights-pcb", "insights-sch"]) require(P.appFile(m + ".js"));
const A = Waffle, I = WaffleInsights, U = WaffleUndoStore, J = WaffleJournal, S = WaffleStackup, PP = WafflePolygonPour, SI = WaffleSI;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const shown = x => JSON.stringify([x.key, x.check, x.severity, x.title, x.message, x.why, x.objects, x.at, x.net, x.netPair, x.line, x.land, x.box, x.layer, x.value, x.subject, x.fix?.label, x.dismissalKeys]);
const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };

// ---------------------------------------------------------------- the board
// Six clock nets, each a Top track into a via and a Bottom track out. Top runs over GND on
// Inner 1. Bottom runs over Inner 2: GND on the left half (the layer change needs a GND
// stitching via within 2 mm), P3V3 on the right half (it needs a capacitor between GND and P3V3
// within 5 mm).
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const cap = {id: "c0402", name: "C", prefix: "C", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
const tht = {id: "tht", name: "Header", prefix: "J", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}, {number: "2", x: 2.54, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}]}};
// A connector placed with one of two footprints: surface pads, or (footprintName "holes") plated holes.
const smdPads = {name: "smd", shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1, h: 1.7, shape: "rect"}, {number: "2", x: 2.54, y: 0, w: 1, h: 1.7, shape: "rect"}]};
const alt = {id: "alt", name: "Connector", prefix: "J", footprint: smdPads, footprints: [smdPads, {...tht.footprint, name: "holes"}]};
const library = [cap, tht, alt], defs = new Map(library.map(d => [d.id, d]));
const X = k => 8 + k * 13;
let uid = 0;
const fresh = p => p + "-x" + (++uid);
function makeProject() {
  const d = A.sheet("pcb", "Board");
  d.outline = rect(0, 0, 84, 40);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"]).layers};
  d.items.push({id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, 84, 40)},
    {id: "g2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(0, 0, 40, 40)},
    {id: "p2", kind: "polygon", net: "P3V3", layer: "Inner 2", points: rect(40.5, 0, 84, 40)});
  for (let k = 0; k < 6; k++) d.items.push(
    {id: "top" + k, kind: "track", net: "CLK" + k, layer: "Top", width: .2, points: [[X(k), 5], [X(k), 20]]},
    {id: "via" + k, kind: "via", net: "CLK" + k, x: X(k), y: 20, diameter: .6, drill: .3, layer: "Multi"},
    {id: "bot" + k, kind: "track", net: "CLK" + k, layer: "Bottom", width: .2, points: [[X(k), 20], [X(k), 35]]});
  // CLK0 has its stitching via, CLK2 a plated GND pin beside it, CLK4 its capacitor.
  d.items.push({id: "s0", kind: "via", net: "GND", x: X(0) + 1.2, y: 20, diameter: .6, drill: .3, layer: "Multi"},
    {id: "j1", kind: "part", def: "tht", ref: "J1", value: "J1", x: X(2) + 1.5, y: 20, angle: 0, pinNets: {"1": "GND", "2": "AUX"}},
    {id: "c1", kind: "part", def: "c0402", ref: "C1", value: "100n", x: X(4) + 2, y: 21, angle: 0, pinNets: {"1": "GND", "2": "P3V3"}});
  const p = A.project("Return"); p.documents = [d]; p.library = library.slice();
  return p;
}
// A small editor over the undo store, as editor.js uses it, and the editor's insights client.
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, touched); },
    derive(fn, touched) { fn(project); J.touch(project, touched); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); return true; }
  };
}
function client(ed, docOf, efficient = false) {
  const e = I.engine();
  return {
    pass(o = {}) {
      return drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, skipHeavy: efficient && !o.heavy}));
    }, engine: e};
}
const full = (ed, doc) => I.analyze(ed.project, doc, defs, {}).insights;
function same(label, res, ed, doc, light = false) {
  const keep = x => !light || !I.check(x.check)?.heavy;
  const a = res.insights.filter(keep).map(shown), b = full(ed, doc).filter(keep).map(shown);
  if (a.join("\n") === b.join("\n")) return;
  const as = new Set(a), bs = new Set(b);
  assert.fail(label + " (" + res.mode + (res.why ? " " + res.why : "") + "): incremental differs from a full pass\n  only incremental: " + a.filter(x => !bs.has(x)).slice(0, 3).join("\n    ") +
    "\n  only full: " + b.filter(x => !as.has(x)).slice(0, 3).join("\n    "));
}
const about = (res, net, re) => res.insights.filter(x => x.check === "returnPlane" && x.net === net && (!re || re.test(x.message)));
const ranReturn = res => (res.ran || []).some(x => x.id === "returnPlane");
// How many nets the return-path check was asked about (undefined: it did not run; null: all of them).
const asked = res => { const x = (res.ran || []).find(x => x.id === "returnPlane"); return x ? x.nets ?? null : undefined; };
// A live refill: the stale pours, repoured as a derived change (no object is edited).
function refill(ed, doc) {
  const stale = PP.inspectCopper(doc, defs, {project: ed.project}).stale.slice();
  if (stale.length) ed.derive(() => PP.apply(doc, defs, {project: ed.project, only: stale, derived: true}));
  return stale.length;
}
function session(make = makeProject) {
  const ed = editor(make()), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  return {ed, get doc() { return docOf(); }, c, touched: items => ({doc: docOf(), items})};
}

// ---------------------------------------------------------------- stitching
test("a stitching via that is added, moved away and removed re-checks the layer change it serves, and no other net", () => {
  const s = session(), doc = s.doc;
  let res = s.c.pass();
  same("open", res, s.ed, doc);
  assert.equal(about(res, "CLK0", /stitching via/).length, 0, "CLK0 has its via");
  assert.equal(about(res, "CLK1", /stitching via/).length, 1, "CLK1 has none");
  const v = {id: "s1", kind: "via", net: "GND", x: X(1) + 1.2, y: 20, diameter: .6, drill: .3, layer: "Multi"};
  s.ed.edit(() => { doc.items.push(v); });
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(asked(res), 2, "the via's own net and the one layer change in its reach");
  assert.equal(about(res, "CLK1", /stitching via/).length, 0, "the new via stitches CLK1");
  same("via added", res, s.ed, doc);
  s.ed.edit(() => { v.x += 6; }, s.touched([v]));
  res = s.c.pass();
  assert.equal(about(res, "CLK1", /stitching via/).length, 1, "moved out of reach");
  same("via moved away", res, s.ed, doc);
  s.ed.edit(() => { v.x -= 6; }, s.touched([v]));
  res = s.c.pass();
  assert.equal(about(res, "CLK1", /stitching via/).length, 0, "moved back");
  same("via moved back", res, s.ed, doc);
  const s0 = doc.items.find(i => i.id === "s0");
  s.ed.edit(() => { doc.items.splice(doc.items.indexOf(s0), 1); });
  res = s.c.pass();
  assert.equal(about(res, "CLK0", /stitching via/).length, 1, "CLK0 lost its via");
  same("via removed", res, s.ed, doc);
  // A via far from every layer change concerns no clock net: the check does not run.
  const far = {id: "s9", kind: "via", net: "GND", x: 2, y: 38, diameter: .6, drill: .3, layer: "Multi"};
  s.ed.edit(() => { doc.items.push(far); });
  res = s.c.pass();
  assert.equal(asked(res), 1, "a via out of reach of every layer change concerns its own net only");
  same("far via", res, s.ed, doc);
});

test("a plated hole and a stitching capacitor count while they are in reach and are what they were", () => {
  const s = session(), doc = s.doc;
  let res = s.c.pass();
  assert.equal(about(res, "CLK2", /stitching via/).length, 0, "the header's GND pin stitches CLK2");
  assert.equal(about(res, "CLK4").length, 0, "C1 serves CLK4");
  assert.equal(about(res, "CLK5", /capacitor/).length, 1, "CLK5 has no capacitor");
  const j1 = doc.items.find(i => i.id === "j1"), c1 = doc.items.find(i => i.id === "c1");
  s.ed.edit(() => { j1.y += 8; }, s.touched([j1]));
  res = s.c.pass();
  assert.equal(about(res, "CLK2", /stitching via/).length, 1, "the header moved away");
  same("header moved", res, s.ed, doc);
  s.ed.edit(() => { c1.x += 13; }, s.touched([c1]));
  res = s.c.pass();
  assert.equal(about(res, "CLK4", /capacitor/).length, 1, "CLK4 lost its capacitor");
  assert.equal(about(res, "CLK5", /capacitor/).length, 0, "CLK5 gained it");
  same("capacitor moved", res, s.ed, doc);
  // No longer a capacitor (by its designator, as the analysis reads it), where it stands.
  s.ed.edit(() => { c1.ref = "R1"; }, s.touched([c1]));
  res = s.c.pass();
  assert.equal(about(res, "CLK5", /capacitor/).length, 1, "a resistor stitches nothing");
  same("capacitor renamed", res, s.ed, doc);
  s.ed.edit(() => { c1.ref = "C7"; }, s.touched([c1]));
  res = s.c.pass();
  assert.equal(about(res, "CLK5", /capacitor/).length, 0, "a capacitor again");
  same("renamed back", res, s.ed, doc);
  // A part that stitches nothing concerns no other net.
  s.ed.edit(() => { c1.ref = "R2"; }, s.touched([c1]));
  s.c.pass();
  s.ed.edit(() => { c1.y += .5; }, s.touched([c1]));
  res = s.c.pass();
  assert.equal(asked(res), 2, "moving a resistor concerns its own two nets only");
  same("resistor moved", res, s.ed, doc);
});

test("a part's plated holes are those of the footprint it is placed with", () => {
  const s = session(), doc = s.doc;
  const j2 = {id: "j2", kind: "part", def: "alt", footprintName: "holes", ref: "J2", value: "J2", x: X(1) + 1.5, y: 20, angle: 0, pinNets: {"1": "GND", "2": "AUX"}};
  s.ed.edit(() => { doc.items.push(j2); });
  let res = s.c.pass();
  assert.equal(about(res, "CLK1", /stitching via/).length, 0, "the connector's GND hole stitches CLK1");
  same("connector placed", res, s.ed, doc);
  s.ed.edit(() => { j2.y += 8; }, s.touched([j2]));
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(about(res, "CLK1", /stitching via/).length, 1, "the connector moved away");
  same("connector moved", res, s.ed, doc);
  s.ed.edit(() => { j2.y -= 8; }, s.touched([j2]));
  same("connector moved back", s.c.pass(), s.ed, doc);
  // Placed with its surface pads it stitches nothing, and moving it concerns its own nets only.
  s.ed.edit(() => { delete j2.footprintName; }, s.touched([j2]));
  res = s.c.pass();
  assert.equal(about(res, "CLK1", /stitching via/).length, 1, "surface pads stitch nothing");
  same("surface pads", res, s.ed, doc);
  s.ed.edit(() => { j2.y += .5; }, s.touched([j2]));
  res = s.c.pass();
  assert.equal(asked(res), 2, "moving it concerns its own two nets only");
  same("surface pads moved", res, s.ed, doc);
});

// ---------------------------------------------------------------- copper
test("a polygon drawn as copper re-checks the nets routed over it when it is reshaped", () => {
  const s = session(), doc = s.doc, g1 = doc.items.find(i => i.id === "g1");
  let res = s.c.pass();
  const before = res.insights.map(shown);
  assert.equal(about(res, "CLK4", /gap/).length, 0);
  // Inner 1 now ends at x = 44: the Top tracks of CLK3..CLK5 run over nothing.
  s.ed.edit(() => { g1.points = rect(0, 0, 44, 40); }, s.touched([g1]));
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(about(res, "CLK4", /gap/).length, 1, "the tracks beyond the new edge are reported");
  assert.equal(about(res, "CLK2", /gap/).length, 0, "the others are not");
  same("polygon reshaped", res, s.ed, doc);
  s.ed.edit(() => { g1.points = rect(0, 0, 84, 40); }, s.touched([g1]));
  res = s.c.pass();
  same("polygon restored", res, s.ed, doc);
  assert.deepEqual(res.insights.map(shown), before);
});

test("a refill re-checks the nets routed over the copper it changed, and nothing when it changed none", () => {
  const s = session(), doc = s.doc;
  for (const i of doc.items) if (i.kind === "polygon") i.removeDeadCopper = false;
  s.ed.edit(() => { PP.apply(doc, defs, {project: s.ed.project}); });
  assert.ok(doc.pcbDrawing.pours.length >= 3, "the planes are poured");
  let res = s.c.pass();
  same("poured", res, s.ed, doc);
  const before = about(res, "CLK1").map(shown);
  // A wide via of another net under CLK1's Top track: its antipad opens Inner 1 there, but only
  // once the copper is refilled.
  const hole = {id: "h1", kind: "via", net: "AUX", x: X(1), y: 10, diameter: 2.4, drill: 1.2, layer: "Multi"};
  s.ed.edit(() => { doc.items.push(hole); });
  res = s.c.pass();
  same("via added, copper not refilled yet", res, s.ed, doc);
  assert.deepEqual(about(res, "CLK1").map(shown), before, "the copper has not changed yet");
  assert.ok(refill(s.ed, doc) > 0, "the planes are stale");
  res = s.c.pass();
  assert.equal(res.mode, "incremental", "a refill is not a reason to start over");
  assert.ok(ranReturn(res), "the return-path check ran for the refill");
  assert.ok(about(res, "CLK1").length > before.length, "the opening under CLK1 is reported");
  same("refilled", res, s.ed, doc);
  // The same copper again (every region replaced by an equal one): nothing to do.
  s.ed.derive(() => { doc.pcbDrawing.pours = doc.pcbDrawing.pours.map(r => r); });
  res = s.c.pass();
  assert.equal(res.mode, "none", "unchanged copper runs nothing");
  s.ed.edit(() => { doc.items.splice(doc.items.indexOf(hole), 1); });
  s.c.pass();
  refill(s.ed, doc);
  res = s.c.pass();
  assert.deepEqual(about(res, "CLK1").map(shown), before, "the opening is closed again");
  same("refilled closed", res, s.ed, doc);
});

test("the first pour of a board, and unpouring it, check every net again", () => {
  const s = session(), doc = s.doc;
  for (const i of doc.items) if (i.kind === "polygon") i.removeDeadCopper = false;
  let res = s.c.pass();
  s.ed.derive(() => { PP.apply(doc, defs, {project: s.ed.project, derived: true}); });
  res = s.c.pass();
  same("first pour", res, s.ed, doc);
  s.ed.derive(() => { doc.pcbDrawing.pours = []; });
  res = s.c.pass();
  same("unpoured", res, s.ed, doc);
});

test("copper that is not a polygon's: the first region on a bare plane layer checks every net, wherever it lies", () => {
  const s = session(), doc = s.doc;
  // Inner 2 without any copper object counts as a solid plane.
  s.ed.edit(() => { for (const id of ["g2", "p2"]) doc.items.splice(doc.items.findIndex(i => i.id === id), 1); doc.pcbDrawing = {pours: []}; });
  let res = s.c.pass();
  same("bare plane layer", res, s.ed, doc);
  assert.equal(about(res, "CLK0", /gap/).length, 0, "the bare layer counts as solid");
  // A region of imported copper (no polygon) in a corner, far from every track.
  const other = makeProject(), board = other.documents[0];
  board.items = [{id: "q", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(70, 36, 83, 39), removeDeadCopper: false}];
  const region = JSON.parse(JSON.stringify(PP.repourAll(board, defs, {reuse: false}).regions[0]));
  delete region.polygon;
  s.ed.derive(() => { doc.pcbDrawing.pours = [region]; });
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(asked(res), null, "every net is asked about");
  assert.ok(about(res, "CLK0", /gap/).length > 0, "the rest of the layer is now bare");
  same("first region", res, s.ed, doc);
  s.ed.derive(() => { doc.pcbDrawing.pours = []; });
  res = s.c.pass();
  assert.equal(about(res, "CLK0", /gap/).length, 0, "solid again");
  same("last region gone", res, s.ed, doc);
});

test("a polygon that loses its regions is copper as drawn again, over its whole outline", () => {
  const s = session(), doc = s.doc;
  // Inner 1 in two polygons. A wide track of another net cuts the left one in two, and only its
  // left island holds a GND via: the right island, under CLK2, is dead copper and is removed.
  s.ed.edit(() => {
    doc.items.find(i => i.id === "g1").points = rect(0, 0, 60, 40);
    doc.items.find(i => i.id === "j1").pinNets = {"1": "AUX", "2": "AUX"}; // no GND hole in the right island
    doc.items.push({id: "q", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(62, 0, 84, 40), removeDeadCopper: false},
      {id: "cut", kind: "track", net: "AUX", layer: "Inner 1", width: 1, points: [[30, -1], [30, 41]]},
      {id: "gv", kind: "via", net: "GND", x: 3, y: 3, diameter: .6, drill: .3, layer: "Multi"});
    for (const i of doc.items) if (i.kind === "polygon" && i.id !== "g1") i.removeDeadCopper = false;
    PP.apply(doc, defs, {project: s.ed.project});
  });
  const mine = doc.pcbDrawing.pours.filter(r => r.polygon === "g1");
  assert.ok(mine.length === 1 && Math.max(...Array.from(WafflePCBPours.contours(mine[0])[0]).filter((v, k) => !(k & 1))) < 30, "only the island with the via is left of g1");
  let res = s.c.pass();
  same("poured, one island removed", res, s.ed, doc);
  assert.ok(about(res, "CLK2", /gap/).length > 0, "CLK2 runs over the removed island");
  // The regions of g1 go (the polygon is unpoured): it counts as drawn, solid to x = 60. The
  // copper that went lies left of x = 30, CLK2 at x = 34 is over the outline only.
  s.ed.derive(() => { doc.pcbDrawing.pours = doc.pcbDrawing.pours.filter(r => r.polygon !== "g1"); });
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(about(res, "CLK2", /gap/).length, 0, "the outline covers CLK2 again");
  same("regions gone", res, s.ed, doc);
  s.ed.derive(() => { doc.pcbDrawing.pours = doc.pcbDrawing.pours.concat(mine); });
  res = s.c.pass();
  assert.ok(about(res, "CLK2", /gap/).length > 0, "poured again: the island is gone again");
  same("regions back", res, s.ed, doc);
});

test("Efficiency mode: a refill owes the return-path check to the next heavy pass", () => {
  const ed = editor(makeProject()), docOf = () => ed.project.documents[0], c = client(ed, docOf, true), doc = docOf();
  for (const i of doc.items) if (i.kind === "polygon") i.removeDeadCopper = false;
  ed.edit(() => { PP.apply(doc, defs, {project: ed.project}); });
  let res = c.pass({heavy: true});
  const before = about(res, "CLK1").length;
  ed.edit(() => { doc.items.push({id: "h1", kind: "via", net: "AUX", x: X(1), y: 10, diameter: 2.4, drill: 1.2, layer: "Multi"}); });
  res = c.pass({heavy: true});
  assert.deepEqual(res.owed, [], "nothing owed after a heavy pass");
  assert.ok(refill(ed, doc) > 0);
  res = c.pass();
  assert.ok(res.owed.includes("returnPlane") && res.owed.includes("neck"), "the checks that read copper are owed: " + res.owed);
  assert.ok(!res.owed.includes("crosstalk"), "one that does not is not");
  assert.equal(about(res, "CLK1").length, before, "the light pass leaves the heavy check's result as it was");
  res = c.pass({heavy: true});
  assert.ok(about(res, "CLK1").length > before, "the heavy pass reports the opening");
  same("heavy pass after a refill", res, ed, doc);
});

// ---------------------------------------------------------------- random edits against a full pass
function ops(s, poured) {
  const doc = () => s.doc, of = k => doc().items.filter(i => i.kind === k), t = items => s.touched(items);
  const list = [
    ["move stitching via", r => { const v = pick(r, of("via").filter(i => i.net === "GND")); if (!v) return false; s.ed.edit(() => { v.x += (r() - .5) * 6; v.y += (r() - .5) * 3; }, t([v])); return true; }],
    ["add stitching via", r => { const k = Math.floor(r() * 6); s.ed.edit(() => { doc().items.push({id: fresh("s"), kind: "via", net: r() < .8 ? "GND" : "P3V3", x: X(k) + (r() - .5) * 5, y: 20 + (r() - .5) * 5, diameter: .6, drill: .3, layer: "Multi"}); }); return true; }],
    ["delete stitching via", r => { const v = pick(r, of("via").filter(i => !/^CLK/.test(i.net))); if (!v) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(v), 1); }); return true; }],
    ["move clock via", r => { const k = Math.floor(r() * 6), v = doc().items.find(i => i.id === "via" + k), a = doc().items.find(i => i.id === "top" + k), b = doc().items.find(i => i.id === "bot" + k); if (!v || !a || !b) return false;
      s.ed.edit(() => { const dy = (r() - .5) * 4; v.y += dy; a.points[1] = [v.x, v.y]; b.points[0] = [v.x, v.y]; }, t([v, a, b])); return true; }],
    ["bend clock track", r => { const tr = pick(r, of("track")); if (!tr) return false; s.ed.edit(() => { const e = tr.layer === "Top" ? 0 : tr.points.length - 1; tr.points[e] = [tr.points[e][0] + (r() - .5) * 4, tr.points[e][1]]; }, t([tr])); return true; }],
    ["move part", r => { const p = pick(r, of("part")); if (!p) return false; s.ed.edit(() => { p.x += (r() - .5) * 10; p.y += (r() - .5) * 4; }, t([p])); return true; }],
    ["add capacitor", r => { const k = 3 + Math.floor(r() * 3); s.ed.edit(() => { doc().items.push({id: fresh("c"), kind: "part", def: "c0402", ref: "C" + (20 + uid), value: "100n", x: X(k) + (r() - .5) * 8, y: 20 + (r() - .5) * 8, angle: 0, pinNets: {"1": "GND", "2": "P3V3"}}); }); return true; }],
    ["rename part", r => { const p = pick(r, of("part")); if (!p) return false; s.ed.edit(() => { p.ref = (/^C/.test(p.ref) ? "R" : "C") + p.ref.slice(1); }, t([p])); return true; }],
    ["part nets", r => { const p = pick(r, of("part").filter(i => i.def === "c0402")); if (!p) return false; s.ed.edit(() => { p.pinNets = r() < .5 ? {"1": "GND", "2": "P3V3"} : {"1": "GND", "2": "AUX"}; }, t([p])); return true; }],
    ["delete part (no hint)", r => { const p = pick(r, of("part")); if (!p || of("part").length < 2) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(p), 1); }); return true; }],
    ["add wide via", r => { const k = Math.floor(r() * 6); s.ed.edit(() => { doc().items.push({id: fresh("h"), kind: "via", net: "AUX", x: X(k) + (r() - .5), y: 6 + r() * 28, diameter: 1.2 + r() * 1.5, drill: .8, layer: "Multi"}); }); return true; }],
    ["undo", () => s.ed.go(-1)], ["redo", () => s.ed.go(1)]
  ];
  if (poured) list.push(["refill", () => refill(s.ed, doc()) > 0], ["refill", () => refill(s.ed, doc()) > 0], ["refill", () => refill(s.ed, doc()) > 0]);
  else list.push(["reshape polygon", r => { const p = pick(r, of("polygon")); if (!p) return false; s.ed.edit(() => { const q = p.points.map(x => x.slice()); const k = Math.floor(r() * 4); q[k] = [q[k][0] + (r() - .5) * 12, q[k][1] + (r() - .5) * 8]; p.points = q; }, t([p])); return true; }],
    ["filled shape", r => { s.ed.edit(() => { const x = r() * 70, y = r() * 30; doc().items.push({id: fresh("f"), kind: "graphic", fill: true, net: "GND", layer: r() < .5 ? "Inner 1" : "Inner 2", points: rect(x, y, x + 4 + r() * 10, y + 3 + r() * 6)}); }); return true; }],
    ["delete polygon", r => { const p = pick(r, of("polygon")); if (!p || of("polygon").length < 2) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(p), 1); }); return true; }]);
  return list;
}
const how = new Map();
function soak(label, seed, steps, {poured = false, efficient = false, make = makeProject, opsOf = ops} = {}) {
  const ed = editor(make()), docOf = () => ed.project.documents[0], c = client(ed, docOf, efficient);
  const s = {ed, get doc() { return docOf(); }, c, touched: items => ({doc: docOf(), items})};
  if (poured) { for (const i of s.doc.items) if (i.kind === "polygon") i.removeDeadCopper = false; ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); }); }
  const r = rng(seed), list = opsOf(s, poured);
  let res = c.pass(), most = res.insights.length;
  same(label + " seed " + seed + " open", res, ed, s.doc);
  for (let step = 1; step <= steps; step++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
    res = c.pass();
    const h = how.get(kind[0]) || {incremental: 0, none: 0, full: 0, ran: 0};
    how.set(kind[0], h); h[res.mode]++; if (ranReturn(res)) h.ran++;
    const where = label + " seed " + seed + " step " + step + " (" + kind[0] + ")";
    if (efficient) { same(where + " efficient", res, ed, s.doc, true); if (step % 3) continue; res = c.pass({heavy: true}); }
    same(where, res, ed, s.doc);
    most = Math.max(most, res.insights.length);
  }
  return most;
}
const steps = quick ? 25 : 80, seeds = n => Array.from({length: (quick ? 2 : n) + +(process.env.SEEDS || 0)}, (_, i) => i + 1);
test("random edits on polygons drawn as copper: incremental equals full after every step", () => {
  let most = 0;
  for (const seed of seeds(6)) most = Math.max(most, soak("drawn", seed, steps));
  assert.ok(most > 2, "the board has insights to compare");
});
test("random edits and refills on poured copper: incremental equals full after every step", () => {
  let most = 0;
  for (const seed of seeds(5)) most = Math.max(most, soak("poured", 100 + seed, steps, {poured: true}));
  assert.ok(most > 2, "the board has insights to compare");
});
test("Efficiency mode: after each heavy pass the result equals a full pass, refills included", () => {
  for (const seed of seeds(3)) soak("efficient", 200 + seed, steps, {poured: true, efficient: true});
});

// ---------------------------------------------------------------- crosstalk between neighbours
// A bus on Top, 0.1 mm apart, each net in two pieces (5..45 and 45..75 mm): CLK_A, CLK_B, the
// slow net LED_EN, CLK_C. CLK_B also has a piece far from everything.
const bus = ["CLK_A", "CLK_B", "LED_EN", "CLK_C"];
function busProject() {
  const d = A.sheet("pcb", "Bus");
  d.outline = rect(0, 0, 80, 40);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"]).layers};
  d.items.push({id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, 80, 40)}, {id: "g2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(0, 0, 80, 40)});
  bus.forEach((net, k) => {
    const y = 10 + k * .3;
    d.items.push({id: net + "-1", kind: "track", net, layer: "Top", width: .2, points: [[5, y], [45, y]]}, {id: net + "-2", kind: "track", net, layer: "Top", width: .2, points: [[45, y], [75, y]]});
  });
  d.items.push({id: "CLK_B-far", kind: "track", net: "CLK_B", layer: "Top", width: .2, points: [[5, 30], [30, 30]]});
  const p = A.project("Bus"); p.documents = [d]; p.library = library.slice();
  return p;
}
const pairOf = (res, a, b) => res.insights.filter(x => x.check === "crosstalk" && x.netPair?.join() === [a, b].sort().join());
test("crosstalk: an edited track re-checks the nets beside it, and the pair's figures follow", () => {
  const s = session(busProject), doc = s.doc;
  let res = s.c.pass();
  same("open", res, s.ed, doc);
  assert.equal(pairOf(res, "CLK_A", "CLK_B").length, 1);
  assert.match(pairOf(res, "CLK_A", "CLK_B")[0].message, /70 mm/);
  // The second piece of CLK_B leaves the bus. The pair is reported under CLK_A, which is not edited.
  const b2 = doc.items.find(i => i.id === "CLK_B-2");
  s.ed.edit(() => { b2.points = [[45, 10.3], [47, 20], [75, 20]]; }, s.touched([b2]));
  res = s.c.pass();
  assert.equal(res.mode, "incremental");
  assert.equal(pairOf(res, "CLK_A", "CLK_B").length, 1, "the pair is reported once");
  assert.match(pairOf(res, "CLK_A", "CLK_B")[0].message, /40 mm/, "with the length that is left");
  same("piece moved away", res, s.ed, doc);
  s.ed.edit(() => { b2.points = [[45, 10.3], [75, 10.3]]; }, s.touched([b2]));
  res = s.c.pass();
  assert.match(pairOf(res, "CLK_A", "CLK_B")[0].message, /70 mm/);
  same("piece moved back", res, s.ed, doc);
});
test("crosstalk: a slow net's track is an aggressor, and editing it re-checks its fast neighbours", () => {
  const s = session(busProject), doc = s.doc;
  let res = s.c.pass();
  assert.equal(pairOf(res, "CLK_B", "LED_EN").length, 1);
  const l1 = doc.items.find(i => i.id === "LED_EN-1"), l2 = doc.items.find(i => i.id === "LED_EN-2");
  s.ed.edit(() => { for (const t of [l1, l2]) t.points = t.points.map(q => [q[0], q[1] + 12]); }, s.touched([l1, l2]));
  res = s.c.pass();
  assert.equal(pairOf(res, "CLK_B", "LED_EN").length + pairOf(res, "CLK_C", "LED_EN").length, 0, "LED_EN is beside nothing now");
  same("slow net moved away", res, s.ed, doc);
});
test("crosstalk: editing a net far from its partner does not report the pair a second time", () => {
  const s = session(busProject), doc = s.doc;
  let res = s.c.pass();
  // CLK_B's far piece is beside nothing: only CLK_B is re-checked, and CLK_A keeps the pair.
  const far = doc.items.find(i => i.id === "CLK_B-far");
  s.ed.edit(() => { far.points = [[5, 31], [30, 31]]; }, s.touched([far]));
  res = s.c.pass();
  assert.equal(res.ran.find(x => x.id === "crosstalk")?.nets, 1, "only the edited net is asked about");
  assert.equal(pairOf(res, "CLK_A", "CLK_B").length, 1, "the pair is still reported once");
  assert.equal(pairOf(res, "CLK_B", "LED_EN").length, 1, "and the pair CLK_B itself reports is there");
  same("far piece moved", res, s.ed, doc);
});
function busOps(s) {
  const doc = () => s.doc, tracks = () => doc().items.filter(i => i.kind === "track"), t = items => s.touched(items);
  return [
    ["shift track", r => { const tr = pick(r, tracks()); if (!tr) return false; s.ed.edit(() => { const dy = pick(r, [-.6, -.3, .3, .6, 5, -5]); tr.points = tr.points.map(q => [q[0], q[1] + dy]); }, t([tr])); return true; }],
    ["bend track", r => { const tr = pick(r, tracks()); if (!tr) return false; s.ed.edit(() => { const k = Math.floor(r() * tr.points.length); tr.points[k] = [tr.points[k][0] + (r() - .5) * 6, tr.points[k][1] + (r() - .5) * 2]; }, t([tr])); return true; }],
    ["track width", r => { const tr = pick(r, tracks()); if (!tr) return false; s.ed.edit(() => { tr.width = pick(r, [.1, .15, .2, .25]); }, t([tr])); return true; }],
    ["track net", r => { const tr = pick(r, tracks()); if (!tr) return false; s.ed.edit(() => { tr.net = pick(r, [...bus, "CLK_D", "SLOW2"]); }, t([tr])); return true; }],
    ["track layer", r => { const tr = pick(r, tracks()); if (!tr) return false; s.ed.edit(() => { tr.layer = tr.layer === "Top" ? "Bottom" : "Top"; }, t([tr])); return true; }],
    ["add track", r => { s.ed.edit(() => { const y = 9.4 + Math.floor(r() * 12) * .3, x = 5 + r() * 30; doc().items.push({id: fresh("t"), kind: "track", net: pick(r, [...bus, "CLK_D", "SLOW2"]), layer: r() < .8 ? "Top" : "Bottom", width: .2, points: [[x, y], [x + 8 + r() * 30, y]]}); }); return true; }],
    ["delete track (no hint)", r => { const tr = pick(r, tracks()); if (!tr || tracks().length < 4) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(tr), 1); }); return true; }],
    ["undo", () => s.ed.go(-1)], ["redo", () => s.ed.go(1)]
  ];
}
test("crosstalk: random edits of a bus, incremental equals full after every step", () => {
  let most = 0;
  for (const seed of seeds(6)) most = Math.max(most, soak("bus", 300 + seed, steps, {make: busProject, opsOf: busOps}));
  assert.ok(most > 2, "the bus has insights to compare");
  for (const seed of seeds(2)) soak("bus efficient", 400 + seed, steps, {make: busProject, opsOf: busOps, efficient: true});
});

// ---------------------------------------------------------------- slices
test("the analysis yields between segments, and not at all when no time passes", () => {
  const p = makeProject(), doc = p.documents[0];
  // A long clock net: 60 segments.
  const pts = Array.from({length: 61}, (_, k) => [3 + k, 30 + (k & 1) * .4]);
  doc.items.push({id: "long", kind: "track", net: "CLK9", layer: "Top", width: .2, points: pts});
  const count = it => { let n = 0, r = it.next(); while (!r.done) { n++; r = it.next(); } return {n, value: r.value}; };
  const real = performance.now.bind(performance), desc = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let tick = 0;
  const clock = step => { Object.defineProperty(globalThis, "performance", {configurable: true, value: {now: () => (tick += step)}}); };
  try {
    clock(5); // every look at the clock sees 5 ms more
    const built = count(SI.contextSteps(doc, defs, {project: p})), ctx = built.value;
    const net = count(SI.netSteps(ctx, "CLK9"));
    assert.ok(net.n >= 120, "a yield after each of the 60 segments, in the analysis and in the crosstalk search (" + net.n + ")");
    assert.equal(net.value.segments, 60);
    clock(0); // time stands still
    const still = count(SI.netSteps(drain(SI.contextSteps(doc, defs, {project: p})), "CLK9"));
    assert.equal(still.n, 0, "no time, no yield");
    assert.deepEqual(JSON.parse(JSON.stringify({...still.value, results: null, ms: 0})), JSON.parse(JSON.stringify({...net.value, results: null, ms: 0})), "the slices do not change the result");
    assert.deepEqual(JSON.parse(JSON.stringify({...SI.analyzeNet(ctx, "CLK9"), results: null, ms: 0})), JSON.parse(JSON.stringify({...net.value, results: null, ms: 0})), "analyzeNet is the same analysis");
    // The engine's first walk of the board yields too, and a check may ask whether it is time.
    clock(5);
    for (let k = 0; k < 600; k++) doc.items.push({id: "line" + k, kind: "graphic", layer: "Top Overlay", width: .1, points: [[k % 80, 1], [k % 80, 2]]});
    const e = I.engine(), it = e.update(p, doc, defs, null, {prefs: false, checks: ["returnPlane"]});
    let snapshots = 0, r = it.next();
    while (!r.done) { if (r.value?.phase === "snapshot") snapshots++; r = it.next(); }
    assert.ok(snapshots >= 4, "the snapshot of the board is cut into slices (" + snapshots + ")");
  } finally { Object.defineProperty(globalThis, "performance", desc || {configurable: true, value: {now: real}}); }
});

// ---------------------------------------------------------------- the copper index against a plain reading
test("copper index: at() and cuts() answer as an edge-by-edge reading of the same rings", () => {
  const r = rng(77), rings = [], W = 60, H = 40;
  // A plane with round and square holes, islands inside holes, and a second net beside it.
  const circle = (cx, cy, rad, n) => Array.from({length: n}, (_, k) => [cx + rad * Math.cos(2 * Math.PI * k / n), cy + rad * Math.sin(2 * Math.PI * k / n)]);
  const doc = {kind: "pcb", outline: rect(0, 0, W, H), items: [], pcbDrawing: {pours: []}};
  doc.items.push({id: "a", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, 30, H)}, {id: "b", kind: "polygon", net: "PWR", layer: "Inner 1", points: rect(30.25, 0, W, H)});
  for (let k = 0; k < (quick ? 150 : 400); k++) {
    const cx = 1 + r() * (W - 2), cy = 1 + r() * (H - 2), rad = .2 + r() * .8;
    doc.items.push({id: "f" + k, kind: "graphic", fill: true, net: "N" + (k % 7), layer: "Inner 1", points: r() < .7 ? circle(cx, cy, rad, 12 + Math.floor(r() * 20)) : rect(cx - rad, cy - rad, cx + rad, cy + rad)});
  }
  const index = SI.copperIndex(doc, defs, "Inner 1", "Plane", new Set());
  for (const i of doc.items) rings.push({net: i.net, pts: i.points});
  assert.equal(index.regions, rings.length);
  // Plain readings: the lowest region with an odd number of edges right of the point; every edge crossed.
  const plainAt = (x, y) => { for (let g = 0; g < rings.length; g++) { const q = rings[g].pts; let odd = false; for (let i = 0, j = q.length - 1; i < q.length; j = i++) { const [x1, y1] = q[j], [x2, y2] = q[i]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) odd = !odd; } if (odd) return g; } return -1; };
  const plainCuts = (ax, ay, bx, by) => { const out = [], dx = bx - ax, dy = by - ay; for (const g of rings) { const q = g.pts; for (let i = 0; i < q.length; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length], ex = x2 - x1, ey = y2 - y1, den = dx * ey - dy * ex; if (Math.abs(den) < 1e-15) continue;
    const wx = x1 - ax, wy = y1 - ay, t = (wx * ey - wy * ex) / den, u = (wx * dy - wy * dx) / den; if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-12 && u <= 1 + 1e-12) out.push(t); } } return out.sort((a, b) => a - b); };
  const n = quick ? 20000 : 80000;
  for (let k = 0; k < n; k++) {
    // Points anywhere, on the grid lines objects are drawn on, and just outside the copper.
    const x = k % 5 === 0 ? Math.round(r() * W * 4) / 4 : -1 + r() * (W + 2), y = k % 7 === 0 ? Math.round(r() * H * 4) / 4 : -1 + r() * (H + 2);
    assert.equal(index.at(x, y), plainAt(x, y), "at(" + x + ", " + y + ")");
  }
  for (let k = 0; k < n / 10; k++) {
    const ax = -1 + r() * (W + 2), ay = -1 + r() * (H + 2), long = r() < .2, len = long ? 5 + r() * 40 : r() * 3, ang = k % 3 === 0 ? Math.round(r() * 4) * Math.PI / 2 : r() * 2 * Math.PI;
    const bx = ax + len * Math.cos(ang), by = ay + len * Math.sin(ang);
    assert.deepEqual(index.cuts(ax, ay, bx, by, []).sort((a, b) => a - b), plainCuts(ax, ay, bx, by), "cuts(" + [ax, ay, bx, by] + ")");
  }
});

console.log("how each kind of edit reached the engine (incremental / none / full, and how often the return-path check ran):");
for (const [kind, h] of [...how].sort()) console.log("  " + kind.padEnd(24) + " incremental " + String(h.incremental).padStart(3) + "  none " + String(h.none).padStart(3) + "  full " + String(h.full).padStart(3) + "  ran " + String(h.ran).padStart(3));
console.log(passed + " return-path insight tests passed");
