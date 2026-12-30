"use strict";
// The exact local pour solve (polygon-pour.js areaPatch and areaKeep, the area sessions of the live
// pour worker) against a fresh full repour, byte for byte, after seeded random edit sequences made
// through the undo store as the editor makes them: moves inside pours and beside their outlines,
// rotations, bends, widths, net changes, adds, deletes, a paste of four, pour outline, clearance,
// connect style and neck width edits, Undo and Redo. The boards hold Remove Necks and Outlines Only
// pours, pours with dead copper removal, a variable (auto) connect style, and two dependent pours on
// each layer (small pours inside the large ones, poured after them). Sometimes several edits land
// before a refill, as when the worker is busy. After each refill the stored regions (rings, holes,
// true arcs, links, bounds) and the polygon signatures equal a full repour of the same board.
// Refills are repourAll with the sessions (every pour), or, in the worker test, the live worker's own
// jobs (liveWorkerSteps on a mirror with replaced rows: its choice of stale pours, committed as the
// editor commits, then the follow-up jobs for the dependent pours it names in `next`); after those no
// pour may be stale and the stored copper must equal a full repour.
// Reports how each kind of edit reached the solver. SEEDS=n adds seeds; --quick runs fewer steps;
// --large adds the 25,600-object benchmark board of scripts/perf-sch.sh --board pours; SEED_BASE
// shifts the extra seeds; ONLY_SEED (worker test), VIA_SEED (via board) and STEPS rerun one seed;
// ONLY_TEST=text runs the tests whose name holds that text.
// Run: node tests/pcb/pour-area-random.cjs [--quick] [--large]
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs");
// The tests run as four suites, each within a suite's time limit: this file's own, tests/pcb/pour-area-worker.cjs for
// the worker's jobs and the island settings, tests/pcb/pour-area-kept.cjs for the one that goes through a holder kept as
// the refill worker keeps one, and tests/pcb/pour-area-solvers.cjs for the one whose solves are answered by solve workers.
const part = process.env.POUR_AREA_PART || "area", walk = part === "solvers" ? require("../support/freed-rings.cjs") : null;
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "rules", "viastack", "polygon-pour", "undo-store"]) require(P.appFile(m + ".js"));
// What a refill is compared with is poured by the Rust core where it is built, the refill itself by the JS core. The two
// give the same bytes (tests/pcb/engine-pour.cjs), and the Rust one takes about a quarter of the time.
try { require("../../app/engine-core.js"); } catch { /* the JS core for both */ }
const rust = globalThis.WaffleEngine?.available ? globalThis.WaffleEngine : undefined;
globalThis.WaffleEngine = undefined;
async function reference(pour) { globalThis.WaffleEngine = rust; try { return await pour(); } finally { globalThis.WaffleEngine = undefined; } }
walk?.loaded();
require("../pcb/dense-board.js");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, PP = WafflePolygonPour, I = PP._internal;
// (This file's own suite and the worker's take the quick run's steps under JavaScriptCore: with all of them they reach a suite's time limit there.)
const quick = process.argv.includes("--quick") || (part === "area" || part === "worker") && !process.versions.node, large = process.argv.includes("--large");
const arcRuns = {found: 0, tested: 0};
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
let uid = 0;
const fresh = p => p + "-r" + (++uid);

// A small editor over the undo store (tests/checks/drc-copper-incremental.cjs).
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project); },
    derive(fn) { fn(project); J.touch(project); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); return true; }
  };
}
const rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
// dense-board.js with 64 nets and ten pours: four large ones (dead copper removal, a variable connect
// style, Remove Necks, Outlines Only) and six small ones inside them, poured later (dependent).
function bench(n) {
  const {d, defs} = makeWaffleBenchmarkBoard(n);
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else if (i.kind !== "track") i.net = "N" + (k % 64); else if (k % 3 === 0) i.net = "N" + (k % 64); k++; }
  const w = d.outline[1][0], h = d.outline[2][1];
  const big = [["Top", "GND", rect(1, 1, w / 2, h - 1), {removeDeadCopper: true}], ["Top", "VCC", rect(w / 2, 1, w - 1, h - 1), {connectStyle: "auto", clearance: .1}],
    ["Bottom", "GND", rect(1, 1, w - 1, h / 2), {neckWidth: .3}], ["Bottom", "VCC", rect(1, h / 2, w - 1, h - 1), {fillMode: "outline", hatchWidth: .4}]];
  const small = [];
  for (let j = 0; j < 6; j++) small.push([j % 2 ? "Top" : "Bottom", "N" + j, rect(3 + j * w / 7, 3 + (j % 3) * h / 4, w / 7 * (j + 1) - 1, (j % 3) * h / 4 + h / 5), {removeDeadCopper: j === 1}]);
  [...big, ...small].forEach(([layer, net, o, extra], j) => d.items.push({...PP.make(o, {layer, net, pourIndex: j, removeDeadCopper: false, ...extra}), id: "poly" + j}));
  const p = A.project("Copper"); p.documents = [d]; p.library = [...defs.values()];
  return p;
}
// The board of tests/pcb/pour-area.cjs: two overlapping pours over a grid of vias, a relief via.
function viaGrid() {
  const project = A.project("Local polygon refill"), doc = project.documents.find(d => d.kind === "pcb");
  const via = (id, x, y, net = "SIG") => ({kind: "via", id, layer: "Multi", x, y, net, diameter: 1.1, drill: .45});
  const pour = (id, points, settings) => Object.assign(PP.make(points, {layer: "Top", removeDeadCopper: false, arcApproximation: .008, ...settings}), {id});
  doc.outline = rect(0, 0, 90, 64);
  doc.items = [pour("upper", rect(1, 1, 89, 63), {net: "GND", clearance: 1.18, pourIndex: 0, viaConnectStyle: "relief", removeDeadCopper: true}),
    pour("lower", rect(7, 5, 83, 59), {net: "VCC", clearance: .16, pourIndex: 1}), pour("inner", rect(20, 15, 40, 30), {net: "SIG2", clearance: .3, pourIndex: 2, neckWidth: .5}),
    via("relief", 29.85, 32.8, "GND"), via("right-anchor", 61.3, 26.3, "GND")];
  for (let y = 5; y <= 59; y += 5) for (let x = 5; x <= 85; x += 5) doc.items.push(via("via-" + x + "-" + y, x + (y % 3) * .11, y + (x % 3) * .13, (x + y) % 20 ? "SIG" : "GND"));
  for (let k = 0; k < 12; k++) doc.items.push({id: "t" + k, kind: "track", layer: "Top", net: k % 4 ? "SIG" : "GND", width: .25, points: [[6 + k * 6.5, 8], [9 + k * 6.5, 30], [6 + k * 6.5, 55]]});
  return project;
}
// The perf-sch.sh --board pours board (tests/editor/perf-interact.js polygons).
function perfBoard() {
  const {d, defs} = makeWaffleBenchmarkBoard();
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else if (i.kind !== "track") i.net = "N" + (k % 64); k++; }
  const polys = [["Top", "GND", rect(1, 1, 180, 270)], ["Top", "VCC", rect(180, 1, 367, 270)], ["Bottom", "GND", rect(1, 1, 367, 140)], ["Bottom", "VCC", rect(1, 140, 367, 270)]];
  for (let j = 0; j < 6; j++) polys.push([j % 2 ? "Top" : "Bottom", "N" + j, rect(10 + j * 55, 10, 50 + j * 55, 40)]);
  polys.forEach(([layer, net, o], j) => d.items.push({...PP.make(o, {layer, net, pourIndex: j, removeDeadCopper: false}), id: "poly" + j}));
  const p = A.project("Pours"); p.documents = [d]; p.library = [...defs.values()];
  return p;
}
const defsCache = new WeakMap();
const defsOf = p => { let d = defsCache.get(p.library); if (!d) defsCache.set(p.library, d = new Map(p.library.map(x => [x.id, x]))); return d; };

function ops(docOf, island = false, zones = false) {
  const kinds = (ed, k) => docOf(ed).items.filter(i => i.kind === k);
  const polys = ed => kinds(ed, "polygon");
  // inside a pour, away from its outline, or within 1 mm of one
  const near = (ed, r, kind, inside) => {
    const list = kinds(ed, kind), outlines = polys(ed).map(p => p.points);
    const at = i => i.points ? i.points[0] : [i.x, i.y];
    const edge = q => outlines.some(o => o.some((a, j) => { const b = o[(j + 1) % o.length]; return (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(q[0] - a[0]) < 1 && q[1] >= Math.min(a[1], b[1]) - 1 && q[1] <= Math.max(a[1], b[1]) + 1) ||
      (Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(q[1] - a[1]) < 1 && q[0] >= Math.min(a[0], b[0]) - 1 && q[0] <= Math.max(a[0], b[0]) + 1); }));
    const sel = list.filter(i => inside ? !edge(at(i)) : edge(at(i)));
    return pick(r, sel.length ? sel : list);
  };
  const nudge = (r, s = 2) => (r() - .5) * s;
  // A point on a pour outline: {x, y, layer, tx, ty (along the edge), nx, ny (across it)}.
  const spot = (ed, r) => {
    const list = polys(ed).filter(p => !p.cutout); if (!list.length) return null;
    const p = pick(r, list), o = p.points, k = Math.floor(r() * o.length), a = o[k], b = o[(k + 1) % o.length], t = .05 + .9 * r(), len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const tx = (b[0] - a[0]) / len, ty = (b[1] - a[1]) / len;
    return {x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, layer: p.layer, tx, ty, nx: -ty, ny: tx};
  };
  const addTrack = (ed, r, layer, points) => { const t = {id: fresh("t"), kind: "track", net: pick(r, ["GND", "VCC", "N3", "SIG", ""]), layer, width: pick(r, [.15, .2, .3]), points}; ed.edit(() => { docOf(ed).items.push(t); }); };
  const list = [
    ["move part (inside a pour)", (ed, r) => { const p = near(ed, r, "part", true); if (!p) return false; ed.edit(() => { p.x += nudge(r); p.y += nudge(r); }); return true; }],
    ["move part (near an outline)", (ed, r) => { const p = near(ed, r, "part", false); if (!p) return false; ed.edit(() => { p.x += nudge(r); p.y += nudge(r); }); return true; }],
    ["rotate part", (ed, r) => { const p = pick(r, kinds(ed, "part")); if (!p) return false; ed.edit(() => { p.angle = ((p.angle || 0) + 90) % 360; }); return true; }],
    ["move via", (ed, r) => { const v = near(ed, r, "via", r() < .7); if (!v) return false; ed.edit(() => { v.x += nudge(r); v.y += nudge(r); }); return true; }],
    ["bend track", (ed, r) => { const t = near(ed, r, "track", r() < .7); if (!t) return false; ed.edit(() => { const k = 1 + Math.floor(r() * (t.points.length - 1)); t.points[k] = [t.points[k][0] + nudge(r), t.points[k][1] + nudge(r)]; }); return true; }],
    ["track width", (ed, r) => { const t = pick(r, kinds(ed, "track")); if (!t) return false; ed.edit(() => { t.width = pick(r, [.1, .15, .22, .3, .6]); }); return true; }],
    ["net change", (ed, r) => { const t = pick(r, docOf(ed).items.filter(i => i.kind === "track" || i.kind === "via")); if (!t) return false; ed.edit(() => { t.net = pick(r, ["GND", "VCC", "N1", "N2", "SIG", ""]); }); return true; }],
    ["add track", (ed, r) => { const o = near(ed, r, "via", r() < .7); if (!o) return false; const t = {id: fresh("t"), kind: "track", net: pick(r, [o.net, "GND", "N3"]), layer: pick(r, ["Top", "Bottom"]), width: pick(r, [.15, .22]), points: [[o.x, o.y], [o.x + 1 + r() * 2, o.y + nudge(r)]]};
      ed.edit(() => { docOf(ed).items.push(t); }); return true; }],
    ["add via", (ed, r) => { const o = near(ed, r, "track", true); if (!o) return false; const q = o.points.at(-1), v = {id: fresh("v"), kind: "via", net: pick(r, [o.net || "N3", "GND", "VCC"]), x: q[0] + nudge(r, 1), y: q[1] + nudge(r, 1), diameter: .6, drill: .3, layer: "Multi"};
      ed.edit(() => { docOf(ed).items.push(v); }); return true; }],
    ["delete", (ed, r) => { const doc = docOf(ed), o = pick(r, doc.items.filter(i => ["track", "via", "part"].includes(i.kind))); if (!o) return false; ed.edit(() => { doc.items.splice(doc.items.indexOf(o), 1); }); return true; }],
    ["paste 4", (ed, r) => { const doc = docOf(ed), start = Math.floor(r() * doc.items.length), src = doc.items.slice(start, start + 8).filter(i => ["track", "via", "part"].includes(i.kind)).slice(0, 4); if (!src.length) return false;
      ed.edit(() => { for (const s of src) { const c = JSON.parse(JSON.stringify(s)); c.id = fresh(s.kind); if (c.points) c.points = c.points.map(q => [q[0] + .7, q[1] + 1.3]); else { c.x += .7; c.y += 1.3; } if (c.ref) c.ref += "_" + uid; doc.items.push(c); } }); return true; }],
    ["pour outline", (ed, r) => { const p = pick(r, polys(ed)); if (!p) return false; ed.edit(() => { const k = Math.floor(r() * p.points.length); p.points = p.points.map((q, j) => j === k ? [q[0] + nudge(r, 3), q[1] + nudge(r, 3)] : q); }); return true; }],
    ["pour clearance", (ed, r) => { const p = pick(r, polys(ed)); if (!p) return false; ed.edit(() => {
      if (p.clearanceMode) { delete p.clearance; delete p.clearanceMode; } else if (p.clearance) Object.assign(p, {clearance: pick(r, [.12, .4]), clearanceMode: "minimum"}); else p.clearance = .12; }); return true; }],
    ["connect style", (ed, r) => { const p = pick(r, polys(ed)); if (!p) return false; ed.edit(() => { if (r() < .5) p.connectStyle = pick(r, ["relief", "direct", "none", "auto"]); else { p.viaConnectStyle = pick(r, ["relief", "direct"]); p.reliefConductorWidth = pick(r, [.2, .254, .3]); } }); return true; }],
    ["neck width", (ed, r) => { const p = pick(r, polys(ed)); if (!p) return false; ed.edit(() => { if (p.neckWidth) delete p.neckWidth; else p.neckWidth = pick(r, [.2, .4]); }); return true; }],
    // Along outlines and split lines (where two pours' outlines coincide): the long rings of the
    // polygon outline, and in stage 2 of a later pour the large islands of an earlier one.
    ["track across an outline", (ed, r) => { const s = spot(ed, r), d = 1 + 2 * r(); if (!s) return false; addTrack(ed, r, s.layer, [[s.x - s.nx * d, s.y - s.ny * d], [s.x + s.nx * d, s.y + s.ny * d]]); return true; }],
    ["track ending on an outline", (ed, r) => { const s = spot(ed, r), d = (r() < .5 ? -1 : 1) * (1 + 2 * r()); if (!s) return false; addTrack(ed, r, s.layer, [[s.x + s.nx * d, s.y + s.ny * d], [s.x, s.y]]); return true; }],
    ["track along an outline", (ed, r) => { const s = spot(ed, r), o = (r() < .5 ? -1 : 1) * pick(r, [0, .1, .2, .25, .3, .35, .5]), l = 1 + 3 * r(); if (!s) return false;
      addTrack(ed, r, s.layer, [[s.x + s.nx * o - s.tx * l, s.y + s.ny * o - s.ty * l], [s.x + s.nx * o + s.tx * l, s.y + s.ny * o + s.ty * l]]); return true; }],
    ["via on an outline", (ed, r) => { const s = spot(ed, r), o = pick(r, [0, .05, -.05, .3, -.3, .45]); if (!s) return false; const v = {id: fresh("v"), kind: "via", net: pick(r, ["GND", "VCC", "N2", "SIG"]), x: s.x + s.nx * o, y: s.y + s.ny * o, diameter: pick(r, [.6, 1.1]), drill: .3, layer: "Multi"};
      ed.edit(() => { docOf(ed).items.push(v); }); return true; }],
    ["via at an outline corner", (ed, r) => { const p = pick(r, polys(ed)); if (!p) return false; const q = pick(r, p.points), v = {id: fresh("v"), kind: "via", net: pick(r, ["GND", "N2", "SIG"]), x: q[0] + nudge(r, .6), y: q[1] + nudge(r, .6), diameter: .8, drill: .3, layer: "Multi"};
      ed.edit(() => { docOf(ed).items.push(v); }); return true; }],
    ["move part onto an outline", (ed, r) => { const s = spot(ed, r); if (!s) return false; const parts = kinds(ed, "part"); if (!parts.length) return false;
      const p = parts.reduce((a, i) => Math.hypot(i.x - s.x, i.y - s.y) < Math.hypot(a.x - s.x, a.y - s.y) ? i : a); ed.edit(() => { p.x = s.x + nudge(r, .4); p.y = s.y + nudge(r, .4); }); return true; }],
    ["cutout across an outline", (ed, r) => { const s = spot(ed, r), a = .5 + r(), b = .3 + r(); if (!s) return false;
      const c = {id: fresh("cut"), kind: "polygon", cutout: true, layer: pick(r, [s.layer, "Multi"]), points: [[s.x - a, s.y - b], [s.x + a, s.y - b], [s.x + a, s.y + b], [s.x - a, s.y + b]]};
      ed.edit(() => { docOf(ed).items.push(c); }); return true; }],
    ["small pour over a large one's edge", (ed, r) => { const small = polys(ed).filter(p => !p.cutout && Math.abs(p.points[1][0] - p.points[0][0]) < 60); if (!small.length) return false;
      const p = pick(r, small), dx = nudge(r, 8), dy = nudge(r, 8); ed.edit(() => { p.points = p.points.map(q => [q[0] + dx, q[1] + dy]); }); return true; }],
    // A cutout that becomes a polygon to pour, and back: the row enters and leaves the pours' own list.
    ["cutout becomes a pour, or a pour a cutout", (ed, r) => { const cuts = polys(ed).filter(p => /^cut/.test(p.id)); if (!cuts.length) return false; const p = pick(r, cuts); ed.edit(() => { p.cutout = !p.cutout; }); return true; }],
    ["undo", ed => ed.go(-1)], ["redo", ed => ed.go(1)], ["undo", ed => ed.go(-1)]
  ];
  // The island settings (polygon-pour.js ISLAND_SETTINGS), alone and together: read only by the island
  // tests, so a pour whose only change they are keeps its preparation. Three times as likely as an
  // edit of the list above each, so they also land beside other edits in one refill.
  if (island) {
    const setting = (name, change) => [name, (ed, r) => { const p = pick(r, polys(ed).filter(q => !q.cutout)); if (!p) return false; islandTouched.add(p.id); ed.edit(() => change(p, r)); return true; }];
    const dead = (p, r) => { p.removeDeadCopper = !p.removeDeadCopper; }, area = (p, r) => { p.islandAreaThreshold = pick(r, [0, .01, .1, .5, 2, 8, 40]); }, prim = (p, r) => { p.minPrimLength = pick(r, [0, .0762, .2, .5, 1.5]); };
    const own = [setting("island: remove dead copper", dead), setting("island: min island area", area), setting("island: min primitive", prim),
      setting("island: all three", (p, r) => { dead(p, r); area(p, r); prim(p, r); })];
    for (let k = 0; k < 3; k++) list.push(...own);
  }
  // Zones of a KiCad board (zoneBench): their keep-outs, and the rule that a wider one below it lets go below the
  // zones' own clearance (rules.js replaces): on its own, by its gap, and by the wider rule turned off.
  if (zones) {
    const rule = (ed, id) => docOf(ed).rules.list.find(r => r.id === id), shapes = ed => docOf(ed).items.filter(i => /^ko-/.test(i.id));
    list.push(["keep-out moved", (ed, r) => { const k = pick(r, shapes(ed)), dx = nudge(r, 4), dy = nudge(r, 4); ed.edit(() => { k.points = k.points.map(q => [q[0] + dx, q[1] + dy]); }); return true; }],
      ["keep-out turned on or off", (ed, r) => { const k = pick(r, shapes(ed)); ed.edit(() => { k.keepout = !k.keepout; }); return true; }],
      ["gap of the lower rule", (ed, r) => { ed.edit(() => { rule(ed, "low").gap = pick(r, [.1, .15, .5]); }); return true; }],
      ["wider rule on or off", ed => { ed.edit(() => { const w = rule(ed, "wide"); w.enabled = w.enabled === false; }); flips++; return true; }]);
  }
  return list;
}
// The pours an island-setting edit changed since the last refill.
const islandTouched = new Set();
const islandStats = {refills: 0, kept: 0, full: {}, dependents: 0, saved: 0};
// The board of bench(40) with a pour without a net poured last over the others, a keep-out region
// and a keep-out track (island settings test).
function islandBench() {
  const p = bench(40), d = p.documents[0], w = d.outline[1][0], h = d.outline[2][1];
  d.items.push({...PP.make(rect(w / 4, h / 4, w * .75, h * .75), {layer: "Top", net: "", pourIndex: 20, removeDeadCopper: true, islandAreaThreshold: .2}), id: "netless"});
  d.items.push({id: "ko-region", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: rect(w * .3, h * .3, w * .36, h * .4)});
  d.items.push({id: "ko-track", kind: "track", layer: "Bottom", keepout: true, width: .5, points: [[w * .2, h * .6], [w * .7, h * .62]]});
  return p;
}
// That board as KiCad's zones: every pour's clearance a least one, a footprint with keep-outs, and rules below it.
let flips = 0;
function zoneBench() {
  const p = islandBench(), d = p.documents[0], R = WaffleRules, Q = WaffleDesignQueryRecord, all = Q.selector("all"), set = R.migrate(R.defaults()), base = set.list.find(r => r.type === "clearance");
  for (const i of d.items) if (i.kind === "polygon") Object.assign(i, {clearance: .3, clearanceMode: "minimum"});
  for (const def of p.library) if (def.footprint) (def.footprint.shapes ||= []).push({kind: "circle", layer: "Top", x: 0, y: 0, r: .3, fill: true, keepout: true});
  Object.assign(base, {gap: .1, priority: 5});
  set.list.push({...base, id: "low", name: "Low", priority: 1, gap: .12, scope: Q.selector("net", "N3"), scope2: all}, {...base, id: "wide", name: "Wide", priority: 2, gap: .4, scope: Q.selector("net", "N5"), scope2: all});
  d.rules = set;
  return p;
}
// What a save writes for each pour (format-2-model.js certifyCopper): its record, copperBasis included.
function savedPours(project) {
  for (const name of ["source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models"]) require(P.appFile(name + ".js"));
  const doc = project.documents.find(d => d.kind === "pcb"), file = WaffleFormat2Model.fromEditor(project).files.find(m => m.file.header.id === doc.id).file;
  return doc.items.filter(i => i.kind === "polygon").map(i => JSON.stringify(file.get(i.id)));
}

const how = new Map();
const note = (kind, mode) => { let h = how.get(kind); if (!h) how.set(kind, h = {}); h[mode] = (h[mode] || 0) + 1; };
// A wide region names the widest input it took: its class (0 polygon, 1 board, 2 obstacle, 3-5
// relief, 6.. earlier pour; * a changed one) and the share of the pour's box its box covers.
const modeOf = s => s ? (s.mode === "full" ? "full:" + s.reason + (s.reason === "wide-neighbourhood" && s.widest && process.env.WIDEST ? " cls" + s.widest.cls + (s.widest.changed ? "*" : "") + " " + (s.widest.a / s.frameArea >= .2 ? "big" : "small") : "") : s.mode + (s.arcsMoved ? " (arcs moved)" : "")) : null;
const regionKey = r => JSON.stringify(r);
// The live pour worker's job (live-pour-worker.js refill: liveWorkerSteps, its own choice of stale
// pours) committed as the editor commits it (polygon-pour.js run()), then the jobs the editor runs
// for the pours the worker names in `next` (dependent pours whose earlier copper changed), until none.
// The worker solves its own mirror of the board (`mirror`), whose rows are replaced for every item the
// journal names, as live-pour-worker.js patch() replaces them; the editor's items are edited in place
// here and Undo restores them in place, so the worker must not see the editor's objects.
async function workerRefill(ed, doc, mirror, area, mirrorSignatures, resend, hold, pool = null) {
  const defs = defsOf(ed.project), polygons = {};let jobs = 0, v;
  // A board sent whole again (resend) gives every job new rows and no list of changed items.
  for (let useArea = area; ;) {
    if (resend && jobs) mirror = resend();
    const project = {...ed.project, documents: ed.project.documents.map(d => d === doc ? mirror : d)};
    mirror.pcbDrawing = doc.pcbDrawing; if (doc.sourcePourSignature) mirror.sourcePourSignature = doc.sourcePourSignature; else delete mirror.sourcePourSignature;
    // A mirror kept as the worker keeps it (hold): what its refill adds to each job's area state.
    if (hold) hold(useArea, mirror, defs, project);
    const g = I.liveWorkerSteps(mirror, defs, {project, known: new Set(), failed: {}, area: useArea, mirrorSignatures: resend ? new WeakMap() : mirrorSignatures, parallel: !!pool});
    if (pool) {
      v = await pool.refill(g, mirror, defs, pool.stop()); jobs++;
      walk.check({area, doc, mirror, mirrorSignatures, kept: I.keptState()}, "job " + jobs);
      // Stopped by a newer edit: the worker forgets the sessions and refills the board (live-pour-worker.js forget).
      if (!v) { area.sessions.clear(); area.basis?.clear(); useArea = {...area, dirtyBoxes: null, changedItems: null}; continue; }
    } else {
      let x = g.next();
      while (!x.done) x = x.value?.task ? g.next(I.core.solve(x.value.task)) : g.next();
      v = x.value; jobs++;
    }
    assert.ok(!v.unsupported, "the worker path supports the board");
    if (v.drawing) ed.derive(() => {
      const drawing = doc.pcbDrawing ||= {annotations: {}};
      for (const key of ["importedPourSignature", "sourceHatchSignature", "pourSignatures", "pourSignatureVersion"]) if (Object.hasOwn(v.drawing, key)) drawing[key] = v.drawing[key]; else delete drawing[key];
      WaffleCopper.setUnverified(drawing, v.unverified);
      if (v.drawing.pours) drawing.pours = v.drawing.pours; else delete drawing.pours;
      if (v.stamp) doc.sourcePourSignature = v.stamp; else delete doc.sourcePourSignature;
    });
    Object.assign(polygons, v.stats?.polygons || {});
    if (!v.next?.length) break;
    useArea = {sessions: area.sessions, dirtyBoxes: [], changedItems: resend ? null : new Set()};
    assert.ok(jobs < 12, "the dependency chain ends");
  }
  return {jobs, polygons, failed: v.failed || []};
}
// What the live pour worker adds to the area state of a job (live-pour-worker.js refill): the rows the
// rules kit names beside the edited ones (narrowed), the job's number, and since(seq), the rows changed
// in every job after that one, from a log kept while each job lists its own. With it a pour keeps its
// preparation when no changed row gives it anything (prepareSteps: stands) and prepares only the
// changed rows again when each gives as many shapes as before (mended).
const prepared = {mended: 0, stands: 0, full: 0};
// Sessions the bound dropped (run's bound option).
const bounded = {dropped: 0};
// What the bound kept of a run's sessions: they fit it, or one is left, and the last refill's largest is
// among them.
function checkBound(before, kept, bound, refilled) {
  const bytes = before.map(([, s]) => s.bytes), last = new Set(refilled);
  assert.ok(bytes.every(n => Number.isFinite(n) && n >= 0), "every session has its size");
  const total = [...kept.values()].reduce((sum, s) => sum + s.bytes, 0);
  assert.ok(total <= bound || kept.size === 1, "the kept sessions fit the bound");
  const refilledSizes = before.filter(([id]) => last.has(id)).map(([, s]) => s.bytes);
  if (refilledSizes.length) assert.ok([...kept].some(([id, s]) => last.has(id) && s.bytes === Math.max(...refilledSizes)), "the largest session of the last refill is kept");
}
function holder() {
  const table = I.scopeTable();
  const hold = {log: null, unlisted: false};
  let jobs = 0;
  return (area, doc, defs, project, extra, unlisted = false) => {
    Object.assign(area, extra);
    const ids = area.changedItems instanceof Set && Array.isArray(area.dirtyBoxes) ? area.changedItems : null, items = new Map();
    delete area.narrowed; delete area.since;
    if (ids) for (const i of doc.items) if (ids.has(i.id)) items.set(i.id, i);
    const touched = table ? I.scopeTouched(table, doc, defs, project, ids ? {ids, items} : null) : null;
    if (touched) { for (const id of touched) ids.add(id); area.narrowed = true; }
    hold.unlisted = unlisted;
    I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
  };
}
// The mirror as live-pour-worker.js keeps it: one board object; a row the journal names is replaced
// where it is, and a list that gained, lost or moved a row is another list (order, a stamp). With the
// holder's log, the kit's narrowing and the signing's kept table of rows (polygonBasisSteps), as
// refill() gives them to each job.
function keptMirror() {
  let mirror = null, order = 0, unlisted = false;
  const rows = new Map(), hold = holder(), basis = new Map(), fresh = i => JSON.parse(JSON.stringify(i));
  return {
    of(doc, ids) {
      if (!mirror || !ids) { rows.clear(); mirror = {...doc, items: doc.items.map(i => { const m = fresh(i); rows.set(i.id, m); return m; })}; order++; basis.clear(); return mirror; }
      // The board's own fields (the worker's "fields" message): in no list of changed rows.
      for (const key of Object.keys(doc)) if (key !== "items" && key !== "pcbDrawing" && key !== "sourcePourSignature" && mirror[key] !== doc[key]) { mirror[key] = doc[key]; basis.clear(); unlisted = true; }
      if (mirror.items.length === doc.items.length && doc.items.every((i, k) => mirror.items[k].id === i.id)) doc.items.forEach((i, k) => { if (ids.has(i.id)) { const m = fresh(i); rows.set(i.id, m); mirror.items[k] = m; } });
      else { mirror.items = doc.items.map(i => { let m = rows.get(i.id); if (!m || ids.has(i.id)) { m = fresh(i); rows.set(i.id, m); } return m; }); order++; }
      return mirror;
    },
    hold(area, board, defs, project) {
      const at = new Map(board.items.map((i, k) => [i.id, k]));
      hold(area, board, defs, project, {basis, order, position: id => at.get(id), rowBoxes: Array.isArray(area.dirtyBoxes)}, unlisted);
      unlisted = false;
    },
    forget() { basis.clear(); }
  };
}
async function run(label, project, {seed, steps, worker = false, resend = false, kinds = null, kept = false, bound = null, island = false, zones = false, pool = null}) {
  const ed = editor(project), docOf = e => e.project.documents.find(d => d.kind === "pcb"), list = ops(docOf, island, zones).filter(k => !kinds || kinds.test(k[0])), r = rng(seed);
  let lastCopper = null;
  // The worker's area state (live-pour-worker.js): sessions, the changed items and their old and new boxes.
  const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null}, rows = new Map(), mirrorSignatures = new WeakMap();
  let chained = 0;
  const keeper = kept ? keptMirror() : null;
  // The worker's mirror: a fresh row for every item the journal names (all of them without a journal).
  const mirrorOf = (doc, ids) => ({...doc, items: doc.items.map(i => {
    let m = rows.get(i.id);
    if (!m || !ids || ids.has(i.id)) { m = JSON.parse(JSON.stringify(i)); rows.set(i.id, m); }
    return m;
  })});
  let at = J.changed(docOf(ed)).seq, boxes = new Map(), pendingKinds = [];
  const snapshot = () => { const defs = defsOf(ed.project); boxes = new Map(docOf(ed).items.map(i => [i.id, I.itemBox(i, defs)])); };
  const refill = async step => {
    const doc = docOf(ed), defs = defsOf(ed.project), ch = J.changed(doc, at);
    if (!area.sessions.size || !ch.ids && !resend) { area.dirtyBoxes = null; area.changedItems = null; }
    // The whole board sent again while the sessions are kept (live-pour-worker.js, a board whose rules
    // read other objects): no changed items and no boxes, only what each pour's inputs show.
    else if (resend) { area.dirtyBoxes = []; area.changedItems = null; }
    else {
      const byId = new Map(doc.items.map(i => [i.id, i]));
      area.changedItems = new Set(ch.ids); area.dirtyBoxes = [];
      for (const id of ch.ids) for (const b of [boxes.get(id), byId.has(id) ? I.itemBox(byId.get(id), defs) : null]) if (b) { if (b.every(Number.isFinite)) area.dirtyBoxes.push(b); else area.dirtyBoxes = null; if (!area.dirtyBoxes) break; }
    }
    at = ch.seq;
    // repourAll with the sessions (every pour), or the worker's own choice of pours and follow-up jobs.
    let inc, regions, signatures;
    if (worker) {
      const w = keeper ? await workerRefill(ed, doc, keeper.of(doc, area.changedItems), area, mirrorSignatures, null, keeper.hold, pool) :
        await workerRefill(ed, doc, mirrorOf(doc, area.changedItems), area, mirrorSignatures, resend ? () => mirrorOf(doc, null) : null, undefined, pool);
      // The worker bounds its sessions after every refill (live-pour-worker.js SESSION_BYTES).
      if (bound != null) {
        const before = [...area.sessions], refilled = Object.keys(w.polygons);
        I.boundSessions(area.sessions, bound, refilled);
        checkBound(before, area.sessions, bound, refilled);
        bounded.dropped += before.length - area.sessions.size;
      }
      if (keeper) for (const s of Object.values(w.polygons)) { const p = s?.preparedItems; if (p) { prepared[p.mended ? "mended" : p.stands ? "stands" : "full"]++; if (p.full) prepared[p.full] = (prepared[p.full] || 0) + 1; } }
      inc = {failed: w.failed, stats: {polygons: w.polygons}};
      regions = doc.pcbDrawing?.pours || []; signatures = doc.pcbDrawing?.pourSignatures;
      chained += w.jobs - 1;
      // The worker left no pour stale.
      assert.deepEqual(PP.inspectCopper(doc, defs, {project: ed.project}).stale, [], label + " seed " + seed + " step " + step + ": stale after the worker's jobs");
      at = J.changed(doc, at).seq;
    } else {
      inc = PP.repourAll(doc, defs, {project: ed.project, reuse: false, area});
      regions = inc.regions; signatures = inc.signatures;
    }
    const full = await reference(() => PP.repourAll(doc, defs, {project: ed.project, reuse: false}));
    assert.equal(inc.failed.length, 0, label + " seed " + seed + " step " + step + ": failed " + JSON.stringify(inc.failed));
    const a = regions.map(regionKey), b = full.regions.map(regionKey);
    if (a.length !== b.length || a.some((x, k) => x !== b[k])) {
      const k = a.findIndex((x, j) => x !== b[j]), id = (regions[k] || full.regions[k])?.polygon, st = inc.stats.polygons[id]?.area;      assert.fail(label + " seed " + seed + " step " + step + " (" + pendingKinds.join(", ") + "): pour " + id + " differs from a full repour (region " + k + " of " + a.length + "/" + b.length +
        "; stage 1 " + modeOf(st?.stage1) + ", stage 2 " + modeOf(st?.stage2) + ")");
    }
    assert.deepEqual(signatures, full.signatures, label + " seed " + seed + " step " + step + " signatures");
    if (island) {
      const byPour = list => { const m = new Map(); for (const x of list) m.set(x.polygon, (m.get(x.polygon) || "") + regionKey(x)); return m; };
      const now = byPour(regions), onlyIsland = pendingKinds.length && pendingKinds.every(k => k.startsWith("island:"));
      if (islandTouched.size) {
        islandStats.refills++;
        // How each pour whose island settings changed was prepared (a worker job on a kept mirror
        // lists what changed: its preparation stands or is mended).
        for (const id of islandTouched) { const p = inc.stats.polygons[id]?.preparedItems; if (!p || !kept) continue; if (p.stands || p.mended) islandStats.kept++; else islandStats.full[p.full || "?"] = (islandStats.full[p.full || "?"] || 0) + 1; }
        // A later pour fills what an earlier one's island tests left: its copper changes with them.
        if (onlyIsland && lastCopper) for (const [id, key] of now) if (!islandTouched.has(id) && lastCopper.get(id) !== key) islandStats.dependents++;
        // The saved pour records (copperBasis, settings) equal the ones saved after the worker refills a
        // copy of the board from no copper and no sessions (every pour prepared in full, committed as the
        // editor commits a live refill).
        if (worker) {
          const copy = A.clone(ed.project), d2 = docOf({project: copy});
          d2.pcbDrawing = {annotations: {}}; delete d2.sourcePourSignature;
          const w2 = await reference(() => workerRefill({project: copy, derive: fn => fn()}, d2, {...d2, items: d2.items.map(i => JSON.parse(JSON.stringify(i)))}, {sessions: new Map(), dirtyBoxes: null, changedItems: null}, new WeakMap()));
          assert.equal(w2.failed.length, 0);
          assert.deepEqual(savedPours(ed.project), savedPours(copy), label + " seed " + seed + " step " + step + ": saved pour records differ from a full refill's");
          islandStats.saved++;
        }
      }
      lastCopper = now;
      islandTouched.clear();
    }
    for (const s of Object.values(inc.stats.polygons)) { arcRuns.found += s?.arcRuns || 0; arcRuns.tested += s?.arcRunsTested || 0; }
    for (const [id, s] of Object.entries(inc.stats.polygons)) if (s?.area) for (const stage of ["stage1", "stage2"]) {
      const m = modeOf(s.area[stage]); if (!m || m === "unchanged") continue;
      for (const kind of pendingKinds) note(kind + " " + stage, m);
    }
    pendingKinds = [];
    area.dirtyBoxes = []; area.changedItems = new Set();
    snapshot();
  };
  snapshot(); await refill(0);
  for (let s = 1; s <= steps; s++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](ed, r) && ++guard < 20);
    pendingKinds.push(kind[0]);
    // Sometimes the worker is still busy: the next edits land before its refill.
    if (s === steps || r() < .8) await refill(s);
  }
  console.log("  " + label + " seed " + seed + ": " + steps + " steps byte-identical" + (worker ? " through the worker's jobs (" + chained + " follow-up jobs for dependent pours)" : ""));
}

let passed = 0;
// ONLY_TEST=text runs the tests whose name holds it (and skips the summary's own check).
const only = process.env.ONLY_TEST || "";
const tests = [], test = (name, fn, group = "area") => { if (group === part && (!only || name.includes(only))) tests.push([name, fn]); };
// SEEDS=n extra seeds per board, from 100, 200, ... plus SEED_BASE.
const more = (from, n = +(process.env.SEEDS || 0)) => Array.from({length: n}, (_, i) => from + (+process.env.SEED_BASE || 0) + i);
test("netted board with ten pours (1,600 objects): every refill equals a full repour", async () => {
  for (const seed of [1, 2, 3, 4, ...(quick ? [] : [5, 6, 7, 8]), ...more(100)]) await run("board 40", bench(40), {seed, steps: quick ? 10 : 25});
});
test("board of tests/pcb/pour-area.cjs (vias, relief, Remove Necks): every refill equals a full repour", async () => {
  for (const seed of process.env.VIA_SEED ? [+process.env.VIA_SEED] : [11, 12, 13, ...(quick ? [] : [14, 15, 16]), ...more(300)]) await run("via grid", viaGrid(), {seed, steps: +process.env.STEPS || (quick ? 12 : 30)});
});
test("the worker's own jobs (its choice of stale pours, then the dependent pours it names): stored copper equals a full repour", async () => {
  for (const seed of process.env.ONLY_SEED ? [+process.env.ONLY_SEED] : [41, 42, ...(quick ? [] : [43, 44]), ...more(500)]) await run("board 40, worker", bench(40), {seed, steps: +process.env.STEPS || (quick ? 10 : 20), worker: true});
  for (const seed of [51, ...(quick ? [] : [52]), ...more(600)]) await run("via grid, worker", viaGrid(), {seed, steps: quick ? 10 : 20, worker: true});
}, "worker");
test("the board sent whole before every job, the sessions kept: stored copper equals a full repour", async () => {
  for (const seed of process.env.ONLY_SEED ? [+process.env.ONLY_SEED] : [61, 62, ...(quick ? [] : [63, 64]), ...more(700)]) await run("board 40, resent", bench(40), {seed, steps: +process.env.STEPS || (quick ? 10 : 20), worker: true, resend: true});
  for (const seed of [71, ...(quick ? [] : [72]), ...more(800)]) await run("via grid, resent", viaGrid(), {seed, steps: quick ? 10 : 20, worker: true, resend: true});
  for (const seed of [81, ...more(900)]) await run("board 40, resent, every pour", bench(40), {seed, steps: quick ? 10 : 20, resend: true});
}, "worker");
test("the worker's jobs on a mirror kept as the worker keeps it (rows replaced in place, the log, the signing's table of rows)", async () => {
  const before = {...prepared};
  for (const seed of process.env.ONLY_SEED ? [+process.env.ONLY_SEED] : [131, 132, ...(quick ? [] : [133, 134]), ...more(1400)]) await run("board 40, kept mirror", bench(40), {seed, steps: +process.env.STEPS || (quick ? 12 : 25), worker: true, kept: true});
  for (const seed of [141, ...(quick ? [] : [142]), ...more(1500)]) await run("via grid, kept mirror", viaGrid(), {seed, steps: quick ? 12 : 25, worker: true, kept: true});
  const moves = /^(move|rotate|bend|track width|undo|redo|net change)/;
  for (const seed of [151, ...(quick ? [] : [152]), ...more(1600)]) await run("board 40, kept mirror, moves", bench(40), {seed, steps: quick ? 16 : 40, worker: true, kept: true, kinds: moves});
  console.log("  preparations: " + JSON.stringify(Object.fromEntries(Object.entries(prepared).map(([k, n]) => [k, n - (before[k] || 0)]))));
  assert.ok(prepared.mended - before.mended > 10 && prepared.stands - before.stands > 10 && prepared.full - before.full > 5,
    "the worker's jobs mended and kept preparations, and prepared in full where they could not: " + JSON.stringify(prepared));
}, "kept");
test("which sessions the bound drops: the last refill's stay first, the largest of them first, then the newest of the others", async () => {
  const kept = (sizes, bytes, refilled) => {
    const sessions = new Map(Object.entries(sizes).map(([id, n]) => [id, {bytes: n}]));
    I.boundSessions(sessions, bytes, refilled);
    return [...sessions.keys()].join("");
  };
  // Oldest to newest, as the map keeps them; "c", "d" and "e" are the last refill's.
  const sizes = {a: 10, b: 20, c: 50, d: 5, e: 30};
  assert.equal(kept(sizes, 115, ["c", "d", "e"]), "abcde", "everything fits");
  assert.equal(kept(sizes, 105, ["c", "d", "e"]), "bcde", "the oldest is dropped");
  assert.equal(kept(sizes, 95, ["c", "d", "e"]), "acde", "a smaller one stays where the one before it does not fit");
  assert.equal(kept(sizes, 80, ["c", "d", "e"]), "ce", "the last refill's largest take the room, whatever their order");
  assert.equal(kept(sizes, 55, ["c", "d", "e"]), "cd", "then its smaller ones");
  assert.equal(kept(sizes, 1, ["c", "d", "e"]), "c", "the first stays however large it is");
  assert.equal(kept(sizes, 35, []), "de", "a refill of no pour keeps the newest");
  assert.equal(kept({}, 10, ["a"]), "", "no session");
}, "worker");
test("the worker's sessions bounded to a few pours' (live-pour-worker.js SESSION_BYTES): stored copper equals a full repour", async () => {
  const before = bounded.dropped;
  for (const seed of [161, ...(quick ? [] : [162]), ...more(1700)]) await run("board 40, bounded sessions", bench(40), {seed, steps: quick ? 10 : 20, worker: true, kept: true, bound: 600000});
  for (const seed of [171, ...more(1800)]) await run("via grid, bounded sessions", viaGrid(), {seed, steps: quick ? 10 : 20, worker: true, bound: 0});
  console.log("  sessions dropped: " + (bounded.dropped - before));
  assert.ok(bounded.dropped - before > 10, "the bound dropped sessions");
}, "worker");
test("island settings (remove dead copper, min island area, min primitive) alone, together and beside other edits: every refill equals a full repour, the saved pour records too", async () => {
  for (const seed of [181, ...(quick ? [] : [182, 183]), ...more(1900)]) await run("board 40 + netless, islands", islandBench(), {seed, steps: quick ? 12 : 25, island: true});
  for (const seed of [191, ...(quick ? [] : [192, 193]), ...more(2000)]) await run("board 40 + netless, islands, kept mirror", islandBench(), {seed, steps: quick ? 12 : 25, worker: true, kept: true, island: true});
  for (const seed of [201, ...(quick ? [] : [202]), ...more(2100)]) await run("via grid, islands, kept mirror", viaGrid(), {seed, steps: quick ? 12 : 25, worker: true, kept: true, island: true});
  console.log("  island-setting refills " + islandStats.refills + ": the changed pour kept its preparation " + islandStats.kept + " times, prepared in full " + JSON.stringify(islandStats.full) +
    "; later pours' copper changed with an earlier one's island tests " + islandStats.dependents + " times; saved records compared " + islandStats.saved + " times");
  assert.ok(islandStats.kept >= (quick ? 4 : 15), "island-setting changes kept their preparations");
  assert.ok(islandStats.dependents > 0, "an earlier pour's island tests changed a later pour's copper");
  assert.ok(islandStats.saved > 5, "saved records compared");
}, "worker");
test("zones of a KiCad board, their keep-outs and a rule below another: every refill equals a full repour", async () => {
  const its = /keep-out|rule|move|bend|net change|clearance|undo|redo/;
  for (const seed of [241, ...more(2400)]) await run("board 40, zones", zoneBench(), {seed, steps: quick ? 12 : 25, zones: true, kinds: its});
  for (const seed of [251, ...more(2500)]) await run("board 40, zones, kept mirror", zoneBench(), {seed, steps: quick ? 12 : 25, worker: true, kept: true, zones: true, kinds: its});
  assert.ok(flips > 1, "the rule was let below the zones' clearance and held to it again");
}, "kept");
// The solves answered as the live refill's workers answer them (tests/support/solve-pool.cjs), whose buffers are freed
// when nothing kept lies in them. A ring read after that throws in one run and reads as empty in the other, as in the
// app; after every job nothing kept may still reach a freed ring (tests/support/freed-rings.cjs). Some jobs are
// stopped at an answer, and some answers are said to have needed snap rounding.
test("the worker's jobs answered by solve workers: stored copper equals a full repour, and no freed ring is kept", async () => {
  const loud = require("../support/loud-rings.cjs"), solvePool = require("../support/solve-pool.cjs"), counts = {freed: 0, answers: 0, stopped: 0};
  const go = async (label, project, seed, steps, view) => {
    const pool = solvePool(I, view), r = rng(seed + 7);
    pool.rounded = () => r() < .2;
    pool.stop = () => { if (r() >= .1) return Infinity; counts.stopped++; return 1 + Math.floor(r() * 5); };
    await run(label + (view ? ", freed rings throw" : ", freed rings read as empty"), project, {seed, steps, worker: true, kept: true, pool});
    counts.answers += pool.answers; counts.freed += pool.sent.filter(b => b.detached).length;
  };
  for (const view of [loud, undefined]) {
    for (const seed of process.env.ONLY_SEED ? [+process.env.ONLY_SEED] : [221, ...(quick ? [] : [222]), ...more(2200)]) await go("board 40, solve workers", bench(40), seed, +process.env.STEPS || (quick ? 10 : 20), view);
    for (const seed of [231, ...(quick ? [] : [232]), ...more(2300)]) await go("via grid, solve workers", viaGrid(), seed, quick ? 10 : 20, view);
  }
  console.log("  " + JSON.stringify(counts) + "; freed rings were met at: " + [...walk.met].map(([where, n]) => where + " " + n).join("; "));
  assert.ok(counts.freed > 10 && counts.stopped > 0 && walk.met.size, "solutions were freed, jobs stopped");
}, "solvers");
test("larger board (6,400 objects)", async () => {
  for (const seed of [21, ...(quick ? [] : [22]), ...more(200)]) await run("board 80", bench(80), {seed, steps: quick ? 5 : 10});
});
if (large) test("benchmark board with pours (25,600 objects)", async () => {
  for (const seed of [31, 32, ...more(400)]) await run("perf board", perfBoard(), {seed, steps: 8});
});
require("../support/async-suite.cjs")(async () => {
  for (const [name, fn] of tests) { await fn(); passed++; console.log("ok - " + name); }
  // The arc scan of an island the area patch changed tests the runs near the rings that changed and keeps
  // the verdicts of the others (polygon-pour.js trueArcSteps): the arcs above equal a full repour's.
  console.log("arc runs tested again: " + arcRuns.tested + " of " + arcRuns.found);
  if (!only && part === "area") assert.ok(arcRuns.found > 0 && arcRuns.tested < arcRuns.found, "a local refill keeps arc verdicts");
  console.log("how each kind of edit reached the solver (stage: modes):");
  for (const [kind, h] of [...how].sort()) console.log("  " + kind.padEnd(40) + JSON.stringify(h));
  console.log(passed + " pour-area-random tests passed (compared with the " + (rust ? "Rust" : "JS") + " core's copper)");
});
