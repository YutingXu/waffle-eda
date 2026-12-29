"use strict";
// A chosen short's light follows edits (drc-markers.js lightShort, query-view.js applyIds/amendIds and the
// kept shapes of an applied set, connectivity-live.js copperOf): after every step of seeded random edits
// made the way the editor makes them (declared edits, Undo, Redo, objects added, removed, moved, given
// another net, parts moved), on a small board and on one of thousands of objects, what the Filter's
// highlight draws must equal the light of the same finding chosen afresh: the copper its island has now
// (copperOf without an earlier answer), outlined by shapesOf; and the paths the overlay strokes must
// hold those shapes. An edit away from the island reads none of the highlight's objects.
// Run: node tests/checks/drc-short-light.cjs [--quick]
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-appearance", "net-ties", "viastack", "connectivity", "connectivity-live", "rules",
  "undo-store", "edit-summary", "query", "theme", "query-view", "problem-marks", "drc-markers"]) require(P.appFile(m + ".js"));
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, L = WaffleConnectivityLive, R = WaffleRules, Q = WaffleQuery, V = WaffleQueryView, M = WaffleDRCMarkers;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];

// Paths that record what they hold.
class Path { constructor() { this.ops = []; } rect(x, y, w, h) { this.ops.push(["rect", x, y, w, h].join()); } moveTo(x, y) { this.at = [x, y]; } lineTo(x, y) { this.ops.push(["line", ...this.at, x, y].join()); this.at = [x, y]; } }
globalThis.Path2D = Path;
// Timers the test runs itself.
const timers = new Map();
let timerId = 0;
globalThis.setTimeout = (fn) => { timers.set(++timerId, fn); return timerId; };
globalThis.clearTimeout = id => { timers.delete(id); };
const flush = () => { for (let n = 0; timers.size && n < 100; n++) { const [[id, fn]] = timers; timers.delete(id); fn(); } };

const r2 = {id: "r2", name: "R", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
const NETS = ["GND", "S1", "S2", "S3", "VCC", ""];
let uid = 0;
const fresh = p => p + (++uid);
function board(r, count) {
  const d = A.sheet("pcb", "Light"), W = Math.max(30, Math.sqrt(count) * 3), H = W * .7;
  d.outline = [[0, 0], [W, 0], [W, H], [0, H]];
  const track = () => { const x = r() * (W - 4), y = r() * (H - 2); return {id: fresh("t"), kind: "track", net: pick(r, NETS), layer: pick(r, ["Top", "Bottom"]), width: .2, points: [[x, y], [x + 1 + r() * 3, y + r() * 2]]}; };
  const via = () => ({id: fresh("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: r() * W, y: r() * H, diameter: .6, drill: .3});
  const part = () => ({id: fresh("p"), kind: "part", def: "r2", ref: "R" + uid, value: "", x: r() * W, y: r() * H, angle: 0, layer: "Top", pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}});
  for (let k = 0; k < count; k++) { const x = r(); d.items.push(x < .6 ? track() : x < .85 ? via() : part()); }
  // A GND fill over a corner of the board, across the nets there: the short to light.
  const F = count > 1000 ? .6 : 1 / 3;
  d.items.push({id: "fill", kind: "graphic", net: "GND", layer: "Top", fill: true, closed: true, width: 0, points: [[1, 1], [W * F, 1], [W * F, H * F], [1, H * F]]});
  const project = A.project("Light"); project.documents = [d]; project.library = [r2];
  return {project, W, H, F, track, via, part};
}
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    // (touched: the objects of the board the edit changed, added or removed)
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, {doc: project.documents[0], items: touched}); J.sync(project); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); J.sync(project); return true; }
  };
}
// A host as the editor gives the Filter and the DRC view.
function hostOf(ed, defs) {
  const listeners = new Map(), renderers = [];
  const doc = () => ed.project.documents[0];
  const host = {doc, docById: id => ed.project.documents.find(d => d.id === id), currentId: () => doc().id, defs: () => defs, project: () => ed.project, revision: () => 0,
    select() {}, zoomTo() {}, invalidate() {}, info() {}, selectDocument() {}, registerAction() {}, addRenderer: fn => renderers.push(fn),
    on: (type, fn) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    emit: type => { for (const fn of listeners.get(type) || []) fn({}); },
    // What the overlay strokes: every op of every path, with the stroke width of a line.
    stroked() {
      const d = doc(), ops = [];
      const ctx = {save() {}, restore() {}, setTransform() {}, stroke(p) { for (const op of p.ops) ops.push(op.startsWith("line") ? "w" + this.lineWidth.toFixed(4) + ":" + op : op); }};
      for (const f of renderers) f(d)?.overlay?.(ctx, {scale: 1});
      return ops.sort();
    }};
  return host;
}
// The light of finding v chosen afresh: shapesOf the copper its island has now, and the ops of paths of them.
function freshLight(d, defs, v) {
  const copper = L.copperOf(d, defs, J, v);
  assert.ok(copper, "the pass is of the board as it is");
  const byId = new Map(d.items.map(i => [i.id, i])), ids = new Set(), subs = [];
  for (const e of copper) { const item = byId.get(e.id); if (!item) continue; if (item.kind !== "part") ids.add(e.id); else if (e.at && e.box.every(Number.isFinite)) subs.push({id: e.id, at: e.at, w: e.box[2] - e.box[0], h: e.box[3] - e.box[1], ownerId: e.id}); }
  const shapes = Q.shapesOf(d, defs, [...ids], subs), ops = [];
  for (const b of shapes.boxes) ops.push(["rect", b[0], b[1], b[2] - b[0], b[3] - b[1]].join());
  for (const l of shapes.lines) for (let k = 1; k < l.points.length; k++) ops.push("w" + (Math.round(l.w * 100) / 100 + 4).toFixed(4) + ":" + ["line", ...l.points[k - 1], ...l.points[k]].join());
  return {shapes, ops: ops.sort(), count: ids.size + subs.length};
}
const shapeKeys = s => s ? [...s.lines.map(l => "L" + l.w + ":" + JSON.stringify(l.points)), ...s.boxes.map(b => "B" + b.join())].sort() : [];

function run(label, seed, count, steps) {
  const r = rng(seed), {project, W, H, F, track, via, part} = board(r, count), defs = new Map([[r2.id, r2]]);
  const ed = editor(project), host = hostOf(ed, defs);
  V.attach(host);
  const pass = () => L.inspect(ed.project.documents[0], defs, J, {project: ed.project});
  let conn = pass();
  const found = R.shortFindings(ed.project.documents[0], defs, R.defaults(), conn).filter(x => !x.subject.bridge);
  assert.ok(found.length, label + ": the board has a short");
  // The finding with the most copper.
  const sizes = found.map(v => L.copperOf(ed.project.documents[0], defs, J, v).length);
  const v = found[sizes.indexOf(Math.max(...sizes))];
  M.lightShort(host, v);
  flush();
  const doc = () => ed.project.documents[0];
  let most = 0, quiet = 0, lit = 0;
  const compare = (step, kind) => {
    const d = doc(), want = freshLight(d, defs, v);
    assert.deepEqual(shapeKeys(V.appliedShapes()), shapeKeys(want.shapes), label + " seed " + seed + " step " + step + " (" + kind + "): the highlight is the light chosen afresh");
    assert.deepEqual(host.stroked(), want.ops, label + " seed " + seed + " step " + step + " (" + kind + "): the overlay strokes the shapes of the light");
    most = Math.max(most, want.count);
    if (want.count) lit++;
  };
  compare(0, "chosen");
  // Objects on the island, and those far from it (beyond the fill).
  const island = () => new Set(L.copperOf(doc(), defs, J, v).map(e => e.id));
  const far = () => { const ids = island(); return doc().items.filter(i => i.kind !== "part" && !ids.has(i.id) && (i.points ? i.points[0][0] : i.x) > W * F + 3); };
  const ops = [
    ["move a track", () => { const t = pick(r, doc().items.filter(i => i.kind === "track")); ed.edit(() => { t.points = t.points.map(q => [q[0] + (r() - .5), q[1] + (r() - .5)]); }, [t]); }],
    ["move a via", () => { const o = pick(r, doc().items.filter(i => i.kind === "via")); ed.edit(() => { o.x += (r() - .5) * .6; o.y += (r() - .5) * .6; }, [o]); }],
    ["move a part", () => { const o = pick(r, doc().items.filter(i => i.kind === "part")); ed.edit(() => { o.x += (r() - .5); o.y += (r() - .5); }, [o]); }],
    ["move an island object a little", () => { const ids = island(), list = doc().items.filter(i => ids.has(i.id) && i.kind === "via"); const o = pick(r, list); if (!o) return; ed.edit(() => { o.x += .01; }, [o]); }],
    ["move an island part a little", () => { const ids = island(), o = pick(r, doc().items.filter(i => ids.has(i.id) && i.kind === "part")); if (!o) return; ed.edit(() => { o.x += .01; }, [o]); }],
    ["add a track over the fill", () => { const t = track(); t.points = t.points.map(q => [q[0] % (W * F), q[1] % (H * F)]); ed.edit(() => { doc().items.push(t); }, [t]); }],
    ["add a via", () => { const o = via(); ed.edit(() => { doc().items.push(o); }, [o]); }],
    ["add a part", () => { const o = part(); ed.edit(() => { doc().items.push(o); }, [o]); }],
    ["delete an object", () => { const o = pick(r, doc().items.filter(i => i.kind === "track" || i.kind === "via")); ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }, [o]); }],
    ["net change", () => { const o = pick(r, doc().items.filter(i => i.kind === "track" || i.kind === "via")); ed.edit(() => { o.net = pick(r, NETS); }, [o]); }],
    ["replace an object", () => { const o = pick(r, doc().items.filter(i => i.kind === "track")); const n = {...o, width: .3}; ed.edit(() => { doc().items[doc().items.indexOf(o)] = n; }, [o, n]); }],
    // (the short's own objects: another net, or a move that keeps their contacts)
    ["net change of the short's object", () => { const o = doc().items.find(i => i.id === pick(r, [v.id, v.otherId])); if (!o || o.kind === "part") return; ed.edit(() => { o.net = pick(r, NETS); }, [o]); }],
    ["move the short's object a little", () => { const o = doc().items.find(i => i.id === pick(r, [v.id, v.otherId])); if (!o) return; ed.edit(() => { if (o.points) o.points = o.points.map(q => [q[0] + .01, q[1]]); else o.x += .01; }, [o]); }],
    // (more objects than the pass brings up to date: it assembles the board again)
    ["move 300 objects", () => { const list = doc().items.filter(i => i.kind === "track" || i.kind === "via").slice(0, 300); ed.edit(() => { for (const o of list) if (o.points) o.points = o.points.map(q => [q[0] + .002, q[1]]); else o.x += .002; }, list); }],
    ["undo", () => { ed.go(-1); }],
    ["redo", () => { ed.go(1); }],
    ["an edit away from the island", () => { const o = pick(r, far()); if (!o) return "none"; ed.edit(() => { if (o.points) o.points = o.points.map(q => [q[0] + .05, q[1]]); else o.x += .05; }, [o]); return o.id; }]];
  for (let s = 1; s <= steps; s++) {
    const [kind, op] = pick(r, ops), before = doc();
    const far = op();
    assert.equal(doc(), before, "the board stays the same object");
    // The editor emits the change at once and the connectivity pass comes later, or the pass has run.
    // The light's own work (the Filter's and the DRC view's) is counted in the reads of object
    // geometry, apart from the pass.
    const early = r() < .5;
    let reads = 0;
    const bounds = A.bounds, points = A.itemPoints, counted = fn => { A.bounds = (...a) => { reads++; return bounds(...a); }; A.itemPoints = (...a) => { reads++; return points(...a); }; try { fn(); } finally { A.bounds = bounds; A.itemPoints = points; } };
    if (early) counted(() => host.emit("change"));
    conn = pass();
    counted(() => { if (!early) host.emit("change"); flush(); });
    // (an object off the island before the edit and after it)
    if (typeof far === "string" && !island().has(far)) { quiet++; assert.equal(reads, 0, label + " step " + s + ": an edit away from the island reads none of the highlight's objects"); }
    compare(s, kind + (early ? " (change before the pass)" : ""));
  }
  M.lightShort(host, null);
  assert.equal(V.appliedShapes(), null, "no short chosen: no light");
  return {most, quiet, lit};
}

// A set applied without query text (the Navigator's, a saved view's) follows edits by itself: the
// objects of it an edit changed take their shapes now, and what it draws equals shapesOf the set.
function plain(label, seed, count, steps) {
  const r = rng(seed), {project, track, via, part} = board(r, count), defs = new Map([[r2.id, r2]]);
  const ed = editor(project), host = hostOf(ed, defs), doc = () => ed.project.documents[0];
  V.attach(host);
  // Objects of the board and ids of objects to come; a part's pads as subs.
  const ids = doc().items.filter(() => r() < .4).map(i => i.id).concat(["t-later1", "v-later2"]);
  const p = doc().items.find(i => i.kind === "part"), subs = p ? [{id: p.id, at: [p.x, p.y], w: .5, h: .6, ownerId: p.id}] : [];
  V.applyIds(doc().id, ids, subs, {select: false, zoom: false, mask: false, highlight: true});
  const set = new Set(ids);
  const compare = (step, kind) => {
    const d = doc(), present = d.items.filter(i => set.has(i.id)).map(i => i.id), want = Q.shapesOf(d, defs, present, subs), ops = [];
    for (const b of want.boxes) ops.push(["rect", b[0], b[1], b[2] - b[0], b[3] - b[1]].join());
    for (const l of want.lines) for (let k = 1; k < l.points.length; k++) ops.push("w" + (Math.round(l.w * 100) / 100 + 4).toFixed(4) + ":" + ["line", ...l.points[k - 1], ...l.points[k]].join());
    assert.deepEqual(shapeKeys(V.appliedShapes()), shapeKeys(want), label + " seed " + seed + " step " + step + " (" + kind + "): the set draws shapesOf its objects");
    assert.deepEqual(host.stroked(), ops.sort(), label + " seed " + seed + " step " + step + " (" + kind + "): the overlay strokes them");
  };
  const ops = [
    ["move an object of the set", () => { const o = pick(r, doc().items.filter(i => set.has(i.id) && i.kind !== "part")); if (!o) return; ed.edit(() => { if (o.points) o.points = o.points.map(q => [q[0] + r() - .5, q[1]]); else o.x += r() - .5; }, [o]); }],
    ["move a part of the set", () => { const o = pick(r, doc().items.filter(i => set.has(i.id) && i.kind === "part")); if (!o) return; ed.edit(() => { o.x += r() - .5; }, [o]); }],
    ["move another object", () => { const o = pick(r, doc().items.filter(i => !set.has(i.id))); if (!o || o.kind === "part") return; ed.edit(() => { if (o.points) o.points = o.points.map(q => [q[0] + .1, q[1]]); else o.x += .1; }, [o]); }],
    ["delete an object of the set", () => { const o = pick(r, doc().items.filter(i => set.has(i.id))); if (!o) return; ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }, [o]); }],
    ["an object comes under an id of the set", () => { const id = pick(r, ["t-later1", "v-later2"]); if (doc().items.some(i => i.id === id)) return; const o = id[0] === "t" ? track() : via(); o.id = id; ed.edit(() => { doc().items.push(o); }, [o]); }],
    ["replace an object of the set", () => { const o = pick(r, doc().items.filter(i => set.has(i.id) && i.kind === "track")); if (!o) return; const n = {...o, width: .4}; ed.edit(() => { doc().items[doc().items.indexOf(o)] = n; }, [o, n]); }],
    ["add objects", () => { const list = [track(), via(), part()]; ed.edit(() => { doc().items.push(...list); }, list); }],
    ["undo", () => { ed.go(-1); }],
    ["redo", () => { ed.go(1); }]];
  compare(0, "applied");
  for (let s = 1; s <= steps; s++) { const [kind, op] = pick(r, ops); op(); host.emit("change"); compare(s, kind); }
  V.clear(true);
}
test("a set applied without query text follows edits (a small board, and one of thousands)", () => {
  for (const seed of [21, 22, 23, 24]) plain("board 60", seed, 60, quick ? 25 : 60);
  plain("board 3000", 25, 3000, quick ? 10 : 30);
});

const steps = quick ? 25 : 80;
test("a chosen short's light equals the light chosen afresh after every random edit (a small board)", () => {
  let most = 0, quiet = 0;
  let lit = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) { const f = run("board 60", seed, 60, steps); most = Math.max(most, f.most); quiet += f.quiet; lit += f.lit; }
  console.log("  8 seeds, " + steps + " steps each: up to " + most + " objects lit, " + lit + " steps with a light, " + quiet + " edits away from it");
  assert.ok(most > 3 && quiet > 0, "lights of several objects, and edits away from them " + JSON.stringify({most, quiet}));
});
test("a board of thousands of objects", () => {
  let most = 0;
  for (const seed of [11, 12]) { const f = run("board 3000", seed, 3000, quick ? 10 : 30); most = Math.max(most, f.most); console.log("  seed " + seed + ": up to " + f.most + " objects lit, " + f.quiet + " edits away from it"); }
  assert.ok(most > 256, "a light of several groups of shapes: " + most);
});
console.log(passed + " drc-short-light tests passed");
