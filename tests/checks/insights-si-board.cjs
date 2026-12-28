"use strict";
// The board the kept signal-integrity analysis keeps from pass to pass (app/packages/si/si.js kept,
// K.board: every analysed segment and plated hole, gridded) against a context of the whole board
// made afresh (si.js contextSteps). Seeded random edits, made the way the editor makes them (moves,
// adds and deletes, layer and net changes, a replaced object, a renamed id, an object removed and
// put back, Undo and Redo, refills, a stackup change and a rule change, which start the analysis
// again), on a board of signal layers between planes, differential pairs, partial vias, parts with
// plated holes and poured copper. After every pass, the kept board answers each neighbour search as
// the fresh context does, every field and in the same order:
//   * near: the segments within a distance of a segment, on a range of layers (also passing over
//     nets, and ending when a visit says so);
//   * nearNet: a net's segments within a distance (a pair's partner search), on any layer or one;
//   * holesNear: the plated holes within a distance of a point;
// for searches around each edited object, along every segment of the pairs, and at random places.
// Some passes make the board's grids again first (as many edits do), so that both the grids made
// from the board and those an edit adds to are read. At the end, the kept board holds as many live
// segments and holes as one made on the final board. Then tracks put in one after another right
// after the same track, until the room between their places in the board's order runs out.
// Run: node tests/checks/insights-si-board.cjs [--quick]
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules",
  "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "si", "return-path", "erc", "design-query", "undo-store", "edit-summary", "insights", "insights-pcb", "insights-sch"]) require(P.appFile(m + ".js"));
const A = Waffle, I = WaffleInsights, U = WaffleUndoStore, J = WaffleJournal, S = WaffleStackup, PP = WafflePolygonPour, SI = WaffleSI, SG = WaffleSignals, R = WaffleRules;
const quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

// ---------------------------------------------------------------- the board
const tht = {id: "tht", name: "Header", prefix: "J", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}, {number: "2", x: 2.54, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round"}]}};
const cap = {id: "c0402", name: "C", prefix: "C", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
const library = [tht, cap], defs = new Map(library.map(d => [d.id, d]));
const PAIRS = [["USB_P", "USB_N"], ["ETH_P", "ETH_N"]], NETS = ["USB_P", "USB_N", "ETH_P", "ETH_N", "CLK0", "CLK1", "SDA", "RESET", "GND", "P3V3"];
const SIGNAL = ["Top", "Inner 2", "Inner 4", "Bottom"];
let uid = 0;
const fresh = p => p + "-x" + (++uid);
function makeProject(count, seed) {
  const r = rng(seed), d = A.sheet("pcb", "Board"), W = Math.max(40, Math.sqrt(count) * 5), H = W * .6;
  d.outline = rect(0, 0, W, H);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Plane", "Signal", "Signal"]).layers};
  d.items.push({id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, W, H)},
    {id: "p3", kind: "polygon", net: "P3V3", layer: "Inner 3", points: rect(0, 0, W * .7, H)},
    {id: "gt", kind: "polygon", net: "GND", layer: "Top", points: rect(W * .6, H * .5, W, H)});
  const track = (net, layer, x, y) => {
    // (a few segments, one of them a point twice: a segment the analysis leaves out)
    const pts = [[x, y]], n = 2 + Math.floor(r() * 4);
    for (let k = 0; k < n; k++) { const q = pts.at(-1); pts.push(r() < .08 ? q.slice() : [q[0] + 1 + r() * 5, q[1] + (r() - .5) * (r() < .5 ? 0 : 3)]); }
    return {id: fresh("t"), kind: "track", net, layer, width: pick(r, [.1, .15, .2, .4]), points: pts};
  };
  const make = {
    track: () => track(pick(r, NETS), pick(r, SIGNAL), r() * (W - 20), r() * H),
    pair: () => { const [p, n] = pick(r, PAIRS), layer = pick(r, SIGNAL), x = r() * (W - 20), y = r() * (H - 2), t = track(p, layer, x, y), g = pick(r, [.25, .3, .5]);
      return [t, {...t, id: fresh("t"), net: n, points: t.points.map(q => [q[0], q[1] + g])}]; },
    via: () => ({id: fresh("v"), kind: "via", net: pick(r, NETS), x: r() * W, y: r() * H, diameter: pick(r, [.45, .6]), drill: .25, layer: "Multi", ...(r() < .2 && {fromLayer: "Top", toLayer: pick(r, ["Inner 2", "Inner 4"])})}),
    header: () => ({id: fresh("j"), kind: "part", def: "tht", ref: "J" + (++uid), value: "J", x: r() * W, y: r() * H, angle: pick(r, [0, 90]), pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}}),
    cap: () => ({id: fresh("c"), kind: "part", def: "c0402", ref: "C" + (++uid), value: "100n", x: r() * W, y: r() * H, angle: 0, pinNets: {"1": "GND", "2": "P3V3"}}),
    pad: () => ({id: fresh("d"), kind: "pad", number: "1", net: pick(r, NETS), layer: "Multi", x: r() * W, y: r() * H, w: 1.2, h: 1.2, shape: "round", drill: .6})
  };
  const share = {track: .5, pair: .08, via: .2, header: .05, cap: .05, pad: .04};
  for (const [kind, f] of Object.entries(share)) for (let k = 0; k < Math.max(2, Math.round(count * f)); k++) d.items.push(...[make[kind]()].flat());
  // (the board's order mixed: a track's place among the others is not the order it was made in)
  for (let k = d.items.length - 1; k > 3; k--) { const j = 3 + Math.floor(r() * (k - 2)); [d.items[k], d.items[j]] = [d.items[j], d.items[k]]; }
  const p = A.project("Board"); p.documents = [d]; p.library = library.slice();
  p.signals = {version: 1, tags: [], nets: {}, signals: PAIRS.map(([a, b], k) => ({id: "s" + k, name: "P" + k, kind: "diff", legs: [{polarity: 1, nets: [a]}, {polarity: -1, nets: [b]}]}))};
  SG.attach(p);
  return {project: p, make, W, H};
}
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
const CHECKS = ["returnPlane", "diffPair", "crosstalk"];

// ---------------------------------------------------------------- what is compared
const segText = s => JSON.stringify([s.id, s.net, s.layer, s.li, s.w, s.a, s.b, s.len, s.k]);
const holeText = h => JSON.stringify([h.id, h.net, h.at, h.r, h.span, !!h.via, h.pad ?? null]);
function answers(where, K, ctx, doc, r) {
  const Bd = K.board, L = ctx.keys.length;
  let n = 0;
  const near = (a, b, m, lo, hi) => {
    const x = [], y = [];
    Bd.near(a, b, m, s => x.push(s), lo, hi);
    ctx.near(a, b, m, s => y.push(s), lo, hi);
    const xs = x.map(segText), ys = y.map(segText);
    assert.deepEqual(xs, ys, where + ": near " + JSON.stringify([a, b, m, lo, hi]) + " differs from a whole-board context");
    x.forEach((s, k) => assert.equal(s.item, y[k].item, where + ": near gives another object for " + s.id));
    n++;
  };
  // (li: on that layer alone, as the whole board's search meets the net's segments there)
  const nearNet = (net, a, b, m, li) => {
    const x = [], y = [];
    Bd.nearNet(net, a, b, m, s => x.push(segText(s)), li);
    ctx.nearNet(net, a, b, m, s => { if (li === undefined || s.li === li) y.push(segText(s)); });
    assert.deepEqual(x, y, where + ": nearNet " + net + " " + JSON.stringify([a, b, m, li]) + " differs from a whole-board context");
    n++;
  };
  const holes = (p, rad) => {
    const x = [], y = [];
    Bd.holesNear(p, rad, h => x.push(holeText(h)));
    ctx.holesNear(p, rad, h => y.push(holeText(h)));
    assert.deepEqual(x, y, where + ": holesNear " + JSON.stringify([p, rad]) + " differs from a whole-board context");
    n++;
  };
  const W = Math.max(...doc.outline.map(q => q[0])), H = Math.max(...doc.outline.map(q => q[1]));
  const at = () => [r() * W, r() * H];
  // Around the board's segments of the pairs and some others, and at random places.
  for (const [net, list] of ctx.byNet) {
    const pair = PAIRS.some(p => p.includes(net));
    for (const s of list) if (pair || r() < .05) {
      const m = pick(r, [0, .3, 1.2, 3.5]), li = ctx.order.get(s.layer);
      near(s.a, s.b, m, li - 1, li + 1);
      if (pair) { const mate = PAIRS.find(p => p.includes(net)).find(x => x !== net); nearNet(mate, s.a, s.b, m + s.w + 1); nearNet(mate, s.a, s.b, m + s.w + 1, s.li); }
      holes(s.a, pick(r, [.5, 2]));
    }
  }
  for (let k = 0; k < 30; k++) {
    const a = at(), b = r() < .5 ? a : [a[0] + (r() - .5) * 10, a[1] + (r() - .5) * 4], lo = Math.floor(r() * L), hi = lo + Math.floor(r() * (L - lo));
    near(a, b, r() * 4, lo, hi);
    near(a, b, r() * 2);
    // (nets passed over, and a visit that ends the search after some segments)
    const n1 = pick(r, NETS), n2 = pick(r, [...NETS, undefined]), m = r() * 4, stop = Math.floor(r() * 6) + 1, x = [], y = [];
    K.board.near(a, b, m, q => { x.push(segText(q)); return x.length >= stop; }, lo, hi, n1, n2);
    ctx.near(a, b, m, q => { if (q.net === n1 || q.net === n2) return; y.push(segText(q)); return y.length >= stop; }, lo, hi, n1, n2);
    assert.deepEqual(x, y, where + ": near " + JSON.stringify([a, b, m, lo, hi]) + " passing over " + n1 + " and " + n2 + ", ending after " + stop + ", differs from a whole-board context");
    nearNet(pick(r, NETS), a, b, r() * 4);
    nearNet(pick(r, NETS), a, b, r() * 4, Math.floor(r() * L));
    holes(a, r() * 3);
  }
  return n;
}
// The places an edit touched, searched as well.
function around(where, K, ctx, items, r) {
  let n = 0;
  for (const i of items) {
    const pts = i.kind === "track" && Array.isArray(i.points) ? i.points : Number.isFinite(i.x) ? [[i.x, i.y]] : [];
    for (const q of pts) {
      const x = [], y = [];
      K.board.near(q, q, 2, s => x.push(segText(s)));
      ctx.near(q, q, 2, s => y.push(segText(s)));
      assert.deepEqual(x, y, where + ": near the edited " + i.id + " differs from a whole-board context");
      const hx = [], hy = [];
      K.board.holesNear(q, 2, h => hx.push(holeText(h)));
      ctx.holesNear(q, 2, h => hy.push(holeText(h)));
      assert.deepEqual(hx, hy, where + ": holes near the edited " + i.id + " differ from a whole-board context");
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- edits
function ops(Bp, s) {
  const doc = () => s.doc, of = k => doc().items.filter(i => i.kind === k), on = (...items) => ({doc: doc(), items}), {make} = Bp, parked = [];
  const tracks = () => of("track").filter(t => t.points?.length > 1);
  const touched = list => { s.touched = list; return true; };
  return [
    ["move track", r => { const t = pick(r, tracks()), dx = (r() - .5) * 3, dy = (r() - .5) * 2; s.ed.edit(() => { t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); }, on(t)); return touched([t]); }],
    ["move track in place", r => { const t = pick(r, tracks()), dx = (r() - .5) * .4; s.ed.edit(() => { for (const q of t.points) q[0] += dx; }, on(t)); return touched([t]); }],
    ["nudge end", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.points[0] = [t.points[0][0] + (r() - .5), t.points[0][1] + (r() - .5)]; }, on(t)); return touched([t]); }],
    ["fold a segment away", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.points[1] = t.points[0].slice(); }, on(t)); return touched([t]); }],
    ["track layer", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.layer = pick(r, [...SIGNAL, "Inner 1"]); }, on(t)); return touched([t]); }],
    ["track net", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.net = pick(r, [...NETS, ""]); }, on(t)); return touched([t]); }],
    ["track width", r => { const t = pick(r, tracks()); s.ed.edit(() => { t.width = pick(r, [.1, .2, .6, 1.5]); }, on(t)); return touched([t]); }],
    ["add track", r => { const t = make.track(); s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, t); }, on(t)); return touched([t]); }],
    ["add pair", r => { const ts = make.pair(); s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, ...ts); }, on(...ts)); return touched(ts); }],
    ["add track at the end", r => { const t = make.track(); s.ed.edit(() => { doc().items.push(t); }, on(t)); return touched([t]); }],
    ["delete track", r => { const t = pick(r, tracks()); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(t), 1); }, on(t)); return touched([t]); }],
    ["move via", r => { const v = pick(r, of("via")); if (!v) return false; s.ed.edit(() => { v.x += (r() - .5) * 3; v.y += (r() - .5) * 3; }, on(v)); return touched([v]); }],
    ["via net and span", r => { const v = pick(r, of("via")); if (!v) return false; s.ed.edit(() => { v.net = pick(r, NETS); if (r() < .4) { v.fromLayer = "Top"; v.toLayer = pick(r, ["Inner 2", "Bottom"]); } else { delete v.fromLayer; delete v.toLayer; } }, on(v)); return touched([v]); }],
    ["add via", r => { const v = make.via(); s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, v); }, on(v)); return touched([v]); }],
    ["delete via", r => { const v = pick(r, of("via")); if (!v) return false; s.ed.edit(() => { doc().items.splice(doc().items.indexOf(v), 1); }, on(v)); return touched([v]); }],
    ["move part", r => { const p = pick(r, of("part")); if (!p) return false; s.ed.edit(() => { p.x += (r() - .5) * 4; p.y += (r() - .5) * 4; p.angle = pick(r, [0, 90, 180]); }, on(p)); return touched([p]); }],
    ["part nets", r => { const p = pick(r, of("part")); if (!p) return false; s.ed.edit(() => { p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, [...NETS, ""])}; }, on(p)); return touched([p]); }],
    ["add part", r => { const p = r() < .5 ? make.header() : make.cap(); s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, p); }, on(p)); return touched([p]); }],
    ["move pad", r => { const d = pick(r, of("pad")); if (!d) return false; s.ed.edit(() => { d.x += (r() - .5) * 3; d.net = pick(r, NETS); }, on(d)); return touched([d]); }],
    ["replace object", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))), at = doc().items.indexOf(o), c = JSON.parse(JSON.stringify(o));
      if (c.points) c.points = c.points.map(q => [q[0] + .3, q[1]]); else c.x += .3;
      s.ed.edit(() => { doc().items[at] = c; }, on(o, c)); return touched([c]); }],
    ["rename id", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { o.id = o.id + "r" + (++uid); }, on(o)); return touched([o]); }],
    ["remove for later", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }, on(o)); parked.push(o); return touched([o]); }],
    ["put back", r => { const o = parked.pop(); if (!o || doc().items.some(i => i.id === o.id)) return false; s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, o); }, on(o)); return touched([o]); }],
    ["to the back", r => { const o = pick(r, tracks()); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); doc().items.splice(Math.floor(r() * 4) + 3, 0, o); }, on(o)); return touched([o]); }],
    ["undo", () => s.ed.go(-1) && touched([])], ["undo", () => s.ed.go(-1) && touched([])], ["redo", () => s.ed.go(1) && touched([])],
    ["refill", () => { const stale = PP.inspectCopper(s.doc, defs, {project: s.ed.project}).stale.slice(); if (!stale.length) return false; s.ed.derive(() => PP.apply(s.doc, defs, {project: s.ed.project, only: stale, derived: true})); return touched([]); }],
    ["stackup", r => { s.ed.edit(() => { const l = doc().stackup.layers.find(x => x.thickness > 0 && !S.isCopper(x)); if (l) l.thickness = pick(r, [.1, .2, .3]); }); return touched([]); }],
    ["rule", r => { s.ed.edit(() => { const b = R.create(); b.list.push({id: "dp", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, widthMin: .1, widthPreferred: .15, widthMax: .3, gapMin: .1, gapPreferred: .15, gapMax: pick(r, [.2, .4, .6]), maxUncoupled: 3, layers: {}}); R.store(doc(), s.ed.project, b); }); return touched([]); }]
  ];
}

let tests = 0;
function soak(count, seed, steps) {
  const Bp = makeProject(count, seed), ed = editor(Bp.project), docOf = () => ed.project.documents[0], e = I.engine();
  const s = {ed, touched: [], get doc() { return docOf(); }};
  ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); });
  const r = rng(seed * 31 + 7), list = ops(Bp, s), pass = () => drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: CHECKS}));
  const K0 = () => e.state(docOf().id)?.memo?.get("si.kept") || null;
  pass();
  let compared = 0, kept = 0, settled = 0;
  const modes = {};
  for (let step = 1; step <= steps; step++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
    const res = pass(), K = K0(), where = "seed " + seed + " step " + step + " (" + kind[0] + ", " + res.mode + ")";
    modes[res.mode] = (modes[res.mode] || 0) + 1;
    if (!K || K.dead) continue;
    kept++;
    if (r() < .2) { K.board.settle(true); settled++; }
    const st = I.settingsFor(I.check("returnPlane"), {prefs: false});
    const ctx = drain(SI.contextSteps(s.doc, defs, {project: ed.project, returnRadius: st.viaDistance, capRadius: st.capDistance, minVoid: st.minVoid}));
    compared += around(where, K, ctx, s.touched, r) + answers(where, K, ctx, s.doc, r);
    // The kept board holds the board's segments and holes, nothing more.
    const live = K.board.stats(), segs = ctx.segs.length, holes = new Set(ctx.holes.map(h => h.id)).size;
    assert.equal(live.slots - live.dead, segs, where + ": the kept board has " + (live.slots - live.dead) + " live segments, the board " + segs);
    assert.equal(live.holes, holes, where + ": the kept board has the holes of " + live.holes + " objects, the board of " + holes);
  }
  assert.ok(kept > steps / 2, "seed " + seed + ": the analysis kept its board through " + kept + " of " + steps + " passes");
  assert.ok((modes.incremental || 0) > steps / 2, "seed " + seed + ": " + JSON.stringify(modes));
  console.log("  seed " + seed + ": " + steps + " steps " + JSON.stringify(modes) + ", " + kept + " passes on the kept board (" + settled + " made again first), " + compared + " searches compared");
  tests++;
}

// Tracks put in one after another right after the same track, each between that track and the one
// put in before it: the room between their places in the board's order runs out, and the grids are
// made again.
function crowd(seed) {
  const Bp = makeProject(60, seed), ed = editor(Bp.project), docOf = () => ed.project.documents[0], e = I.engine(), r = rng(seed);
  const pass = () => drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: CHECKS}));
  pass();
  const anchor = docOf().items.find(i => i.kind === "track" && i.net && SIGNAL.includes(i.layer));
  let compared = 0;
  for (let k = 0; k < 70; k++) {
    const q = anchor.points[0], t = {id: fresh("t"), kind: "track", net: pick(r, NETS), layer: anchor.layer, width: .15, points: [[q[0] + r() * .5, q[1] + r() * .5], [q[0] + 2, q[1] + r()]]};
    ed.edit(() => { const d = docOf(); d.items.splice(d.items.indexOf(anchor) + 1, 0, t); }, {doc: docOf(), items: [t]});
    const res = pass(), K = e.state(docOf().id)?.memo?.get("si.kept");
    assert.ok(K && !K.dead && res.mode === "incremental", "crowd " + k + ": the analysis follows the edit (" + res.mode + ")");
    const st = I.settingsFor(I.check("returnPlane"), {prefs: false});
    const ctx = drain(SI.contextSteps(docOf(), defs, {project: ed.project, returnRadius: st.viaDistance, capRadius: st.capDistance, minVoid: st.minVoid}));
    compared += around("crowd " + k, K, ctx, [anchor, t], r);
  }
  console.log("  crowded after one track: 70 tracks, " + compared + " searches compared");
  tests++;
}
// Tracks taken out, put back and replaced many times over on a board kept that long. Then a search
// over the whole board right after the grids are made, and as many more as bring a slot's search
// mark round (it counts to 0xffff), then one over the whole board again: no slot is passed over as
// met already.
function churn(seed) {
  const Bp = makeProject(60, seed), ed = editor(Bp.project), docOf = () => ed.project.documents[0], e = I.engine(), r = rng(seed);
  const pass = () => drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: CHECKS}));
  pass();
  const parked = [];
  let compared = 0, steps = 0;
  // (items: the objects edited, null for a pass with none)
  const check = (where, items) => {
    const res = pass(), K = e.state(docOf().id)?.memo?.get("si.kept");
    assert.ok(K && !K.dead && res.mode === (items ? "incremental" : "none"), where + ": the analysis follows the edit (" + res.mode + ")");
    const st = I.settingsFor(I.check("returnPlane"), {prefs: false});
    const ctx = drain(SI.contextSteps(docOf(), defs, {project: ed.project, returnRadius: st.viaDistance, capRadius: st.capDistance, minVoid: st.minVoid}));
    const live = K.board.stats();
    assert.equal(live.slots - live.dead, ctx.segs.length, where + ": the kept board has " + (live.slots - live.dead) + " live segments, the board " + ctx.segs.length);
    compared += around(where, K, ctx, items || [], r);
    return {K, ctx};
  };
  for (let k = 0; k < 240; k++) {
    const d = docOf(), tracks = d.items.filter(i => i.kind === "track" && i.net && i.points?.length > 1);
    if (parked.length && (r() < .5 || tracks.length < 20)) {
      const t = parked.splice(Math.floor(r() * parked.length), 1)[0];
      ed.edit(() => { d.items.push(t); }, {doc: d, items: [t]});
      check("churn " + k + " (put back)", [t]);
    } else if (r() < .5) {
      const t = pick(r, tracks);
      ed.edit(() => { d.items.splice(d.items.indexOf(t), 1); }, {doc: d, items: [t]});
      parked.push(t);
      check("churn " + k + " (taken out)", []);
    } else {
      const t = pick(r, tracks), c = {...t, points: t.points.map(q => [q[0] + (r() - .5) * .2, q[1]])};
      ed.edit(() => { d.items[d.items.indexOf(t)] = c; }, {doc: d, items: [c]});
      check("churn " + k + " (replaced)", [c]);
    }
    steps++;
  }
  const {K, ctx} = check("churn end", null);
  const all = [[-1e3, -1e3], [1e3, 1e3]], x = [], y = [];
  K.board.settle(true);
  K.board.near(...all, 0, () => {});
  for (let k = 0; k < 0xfffe; k++) K.board.near([-1e4, -1e4], [-1e4, -1e4], 0, () => {});
  K.board.near(...all, 0, s => x.push(segText(s)));
  ctx.near(...all, 0, s => y.push(segText(s)));
  assert.ok(x.length > 0);
  assert.deepEqual(x, y, "churn: after many searches the kept board meets what a whole-board context does");
  console.log("  churned: " + steps + " tracks taken out, put back or replaced, " + compared + " searches compared, then " + x.length + " segments met after the search marks came round");
  tests++;
}

// The board's table of tracks by id, against a Map: numbers put in under ids that share a few
// hashes' places, taken out, put in again under the same id, so that a search for one passes
// places of others taken out before it.
function ids(seed) {
  const r = rng(seed), keys = [], live = new Set(), M = new Map();
  const T = SI.idTable(t => keys[t], visit => { for (const t of live) visit(t); });
  let checks = 0;
  for (let k = 0; k < 20000; k++) {
    const id = "t" + Math.floor(r() * 300), x = r();
    if (x < .55) { const t = keys.length; keys.push(id); const old = M.get(id); if (old !== undefined) live.delete(old); M.set(id, t); live.add(t); T.put(t); }
    else if (x < .9) { const t = M.get(id); if (t !== undefined) { T.drop(t); live.delete(t); M.delete(id); } }
    for (let j = 0; j < 4; j++) { const q = "t" + Math.floor(r() * 300); assert.equal(T.get(q), M.get(q) ?? -1, "ids step " + k + ": " + q); checks++; }
  }
  console.log("  ids: " + checks + " lookups against a Map");
  tests++;
}
ids(7);

// The suggested stitching vias by where they are (si.js spots), against a Map read whole: those whose
// reach meets a box, in the Map's order, through ids put in, moved, taken out and put in again.
function spotsTest(seed) {
  const r = rng(seed), reach = s => 1.25 * Math.max(s.r + .5, Math.min(2, s.r + .8) * .9) + .5 + 1e-3, T = SI.spots(reach), M = new Map();
  const meets = (s, b) => { const d = reach(s); return s.at[0] - d <= b[2] && b[0] <= s.at[0] + d && s.at[1] - d <= b[3] && b[1] <= s.at[1] + d; };
  let checks = 0;
  for (let k = 0; k < 6000; k++) {
    const id = "v" + Math.floor(r() * 80), x = r();
    if (x < .5) { const s = {at: [r() * 60, r() * 40], r: .15 + r() * .4}; T.set(id, s); M.set(id, s); }
    else if (x < .8) assert.equal(T.delete(id), M.delete(id));
    else if (x < .801) { T.clear(); M.clear(); }
    const boxes = Array.from({length: 1 + Math.floor(r() * 3)}, () => { const x0 = r() * 60, y0 = r() * 40, big = r() < .05 ? 400 : 0; return [x0 - big, y0 - big, x0 + r() * 6 + big, y0 + r() * 2 + big]; });
    const want = [...M].filter(([, s]) => boxes.some(b => meets(s, b))).map(([i]) => i), got = [...T.near(boxes)].filter(([, s]) => boxes.some(b => meets(s, b))).map(([i]) => i);
    assert.deepEqual(got, want, "spots step " + k);
    assert.equal(T.size, M.size);
    assert.deepEqual([...T].map(([i]) => i), [...M.keys()]);
    checks++;
  }
  console.log("  spots: " + checks + " searches against a Map");
  tests++;
}
spotsTest(8);
crowd(5);
churn(6);
const seeds = quick ? [1] : [1, 2, 3, 4];
for (const seed of seeds) soak(quick ? 120 : 300, seed, quick ? 30 : 80);
console.log(tests + " kept-board differential runs passed");
