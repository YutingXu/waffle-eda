"use strict";
// Dynamic re-route on component drag (app/packages/pcb-routing/drag-reroute.js, WaffleDragReroute). Clearances are verified
// with an independent geometry checker; DRC runs WaffleRules.drc on the result.
const assert = require("node:assert/strict");
const {audit} = require("../support/placed-route-clearance.cjs");
const {pointSeg} = require("../support/segment-distance.cjs");
const {publicPiDP} = require("../support/public-pidp.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/connectivity/connectivity.js");
require("../../app/packages/drc/rules.js");
require("../../app/packages/drc/drc.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/diffpair.js");
require("../../app/packages/pcb-routing/drag-reroute.js");
require("./dense-board.js");
const {now: timer} = require("../analysis/timing-check.js");
// Work spent by fn, read on the router's work clock (milliseconds of work at its reference rate).
const workMs = fn => { const c = R.core.clock(); fn(); return R.core.clock() - c; };
const R = globalThis.WaffleRouter, D = globalThis.WaffleDragReroute;
const cases = [];
const test = (name, run) => cases.push({name, run});
const clone = o => JSON.parse(JSON.stringify(o));
const sortedTimes = samples => samples.slice().sort((a, b) => a - b);

// ---------------------------------------------------------------- independent checker
const octilinear = pts => pts.every((p, i) => !i || (() => { const dx = Math.abs(p[0] - pts[i - 1][0]), dy = Math.abs(p[1] - pts[i - 1][1]); return dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6; })());
// Every net's copper is still one connected piece that touches each of its pads (an open shows up here).
function connected(board, defs, net) {
  const items = board.items.filter(i => i.kind === "track" && i.net === net), pads = [];
  for (const p of board.items.filter(i => i.kind === "part")) for (const pd of defs.get(p.def).footprint.pads) if (p.pinNets?.[pd.number] === net) pads.push([p.x + pd.x, p.y + pd.y, pd.w / 2, pd.h / 2]);
  for (const v of board.items.filter(i => i.kind === "via" && i.net === net)) pads.push([v.x, v.y, v.diameter / 2, v.diameter / 2]);
  const ends = items.map(t => [t.points[0], t.points.at(-1)]);
  const onPad = (p, q) => Math.abs(p[0] - q[0]) <= q[2] + 1e-6 && Math.abs(p[1] - q[1]) <= q[3] + 1e-6;
  const touches = (p, t) => t.points.some((q, k) => k && pointSeg(p, t.points[k - 1], q) < 1e-6);
  const nodes = [...items.map((t, k) => ({t, k})), ...pads.map(p => ({p}))], seen = new Set([0]), stack = [0];
  while (stack.length) {
    const a = nodes[stack.pop()];
    nodes.forEach((b, j) => {
      if (seen.has(j)) return;
      let link = false;
      if (a.t && b.t) link = ends[a.k].some(e => touches(e, b.t)) || ends[b.k].some(e => touches(e, a.t));
      else if (a.t && b.p) link = ends[a.k].some(e => onPad(e, b.p));
      else if (a.p && b.t) link = ends[b.k].some(e => onPad(e, a.p));
      if (link) { seen.add(j); stack.push(j); }
    });
  }
  return seen.size === nodes.length;
}

// ---------------------------------------------------------------- fixtures
const pad = (number, x, y, w = .8, h = .8) => ({number, x, y, w, h, shape:"rect", layer:"Top"});
const defs = new Map([["d2", {id:"d2", footprint:{pads:[pad("1", -1, 0), pad("2", 1, 0)]}}]]);
// A QFN with `n` pads a side at 0.5 mm pitch; each pad has a 0.6 mm escape, a 45° bend and a via.
function qfn(n = 6, opt = {}) {
  const pads = [], pitch = .5, half = (n - 1) * pitch / 2, edge = half + 1;
  let k = 1;
  for (let i = 0; i < n; i++) pads.push({...pad(String(k++), -edge, -half + i * pitch, .8, .25), side:"W"});
  for (let i = 0; i < n; i++) pads.push({...pad(String(k++), -half + i * pitch, edge, .25, .8), side:"S"});
  for (let i = 0; i < n; i++) pads.push({...pad(String(k++), edge, half - i * pitch, .8, .25), side:"E"});
  for (let i = 0; i < n; i++) pads.push({...pad(String(k++), half - i * pitch, -edge, .25, .8), side:"N"});
  const def = {id:"qfn", footprint:{pads:pads.map(({side, ...p}) => p)}};
  const items = [], pinNets = {}, x0 = opt.x || 0, y0 = opt.y || 0;
  for (const p of pads) {
    const net = (opt.netOf ? opt.netOf(p) : null) || "S" + p.number; pinNets[p.number] = net;
    const out = {W:[-1, 0], S:[0, 1], E:[1, 0], N:[0, -1]}[p.side], along = {W:[0, 1], S:[1, 0], E:[0, -1], N:[-1, 0]}[p.side];
    const c = [x0 + p.x, y0 + p.y], e = [c[0] + out[0] * .6, c[1] + out[1] * .6];
    const idx = (+p.number - 1) % n - (n - 1) / 2, fan = idx * .5;
    const b = [e[0] + out[0] * Math.abs(fan) + along[0] * fan, e[1] + out[1] * Math.abs(fan) + along[1] * fan];
    const v = [b[0] + out[0] * 1.6, b[1] + out[1] * 1.6];
    items.push({id:"t" + p.number, kind:"track", net, layer:"Top", width:.15, points:[c, e, b, v].filter((q, i, a) => !i || Math.hypot(q[0] - a[i - 1][0], q[1] - a[i - 1][1]) > 1e-9)});
    items.push({id:"v" + p.number, kind:"via", net, x:v[0], y:v[1], diameter:.45, drill:.2, layer:"Multi"});
  }
  items.unshift({id:"U1", kind:"part", def:"qfn", x:x0, y:y0, angle:0, pinNets, ref:"U1"});
  return {def, items};
}
function qfnBoard(n = 6, opt = {}) {
  const {def, items} = qfn(n, opt);
  const s = 12;
  return {board:{kind:"pcb", items:[...items, ...(opt.extra || [])], outline:[[-s, -s], [s, -s], [s, s], [-s, s]], ...(opt.board || {})}, defs:new Map([["qfn", def]])};
}
const applied = (board, plan) => { const b = clone(board); R.apply(b, plan); return b; };
const moveParts = (b, ids, d) => { for (const it of b.items) if (ids.includes(it.id)) { it.x += d[0]; it.y += d[1]; } return b; };

// ---------------------------------------------------------------- tests
// Runs fn with a clock that jumps `ms` at every read: a machine so slow or loaded that any time budget runs out at once.
function withSlowClock(ms, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let t = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => t += ms}});
  try { return fn(); } finally { Object.defineProperty(globalThis, "performance", saved); }
}

test("re-route budgets count work, not time: moves and the drop are the same on a slow clock", () => {
  const run = () => {
    const {board, defs:qd} = qfnBoard(10, {extra:[{id:"wall", kind:"track", points:[[-9, 7.5], [9, 7.5]], width:.25, layer:"Top", net:"W"}]});
    const s = D.dragSession(board, qd, ["U1"], {revision:"slow", frameMs:1.5, cap:40});
    const out = [];
    for (let i = 1; i <= 6; i++) out.push(s.move([i * .1, i * .15]).pushed.map(p => [p.id, p.status, p.points]));
    const plan = s.commit();
    return JSON.stringify([out, plan.modify, plan.remove, plan.routed, plan.rubber]);
  };
  const fast = run();
  assert.equal(withSlowClock(50, run), fast);
});

test("a dragged part's copper moves as copies of its own features: same shapes, owners and nets", () => {
  const board = {kind:"pcb", items:[{id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}}], outline:[[-10, -10], [10, -10], [10, 10], [-10, 10]]};
  const W = R.world(board, defs, {revision:"shift"});
  const own = [];
  for (let o = 0; o < W.owners.length; o++) if (W.owners[o].id === "U1") for (let f = W.owners[o].first; f < W.owners[o].first + W.owners[o].count; f++) own.push(f);
  const s = D.dragSession(board, defs, ["U1"], {revision:"shift"});
  try {
    s.move([.3, .2]);
    const moved = Array.from({length:W.n - W.nPersist}, (_, i) => W.nPersist + i);
    assert.equal(moved.length, own.length, "one copy per feature (the two rect pads were " + own.length + " polygons)");
    moved.forEach((f, i) => {
      const g = own[i];
      assert.deepEqual([W.kind[f], W.own[f], W.net[f], W.lo[f], W.hi[f], W.r[f], W.plen[f]], [W.kind[g], W.own[g], W.net[g], W.lo[g], W.hi[g], W.r[g], W.plen[g]]);
      assert.ok(Math.abs(W.ax[f] - W.ax[g] - .3) < 1e-9 && Math.abs(W.ay[f] - W.ay[g] - .2) < 1e-9, "moved by the offset");
    });
  } finally { s.cancel(); }
});

test("a push or hug re-route keeps clear of the dragged part's own other-net pads", () => {
  // The moved pads were scene lines with no owner, which a shove reads as route copper and passes through.
  for (const [mode, ex, ey, d] of [["push", 6, 1, [-.7, .9]], ["hug", 5.3, 2.8, [.9, 2.7]]]) {
    const board = {kind:"pcb", items:[
      {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
      {id:"t", kind:"track", points:[[-1, 0], [-1, ey], [ex, ey]], width:.3, layer:"Top", net:"A"},
      {id:"v", kind:"via", x:ex, y:ey, diameter:.6, drill:.3, layer:"Multi", net:"A"}], outline:[[-15, -10], [15, -10], [15, 10], [-15, 10]]};
    const s = D.dragSession(board, defs, ["U1"], {revision:"own-pads-" + mode, mode});
    for (let i = 1; i <= 6; i++) s.move([d[0] * i / 6, d[1] * i / 6]);
    assert.equal(s.flush().routed, 1, mode);
    const after = applied(board, s.commit()), a = audit(after.items, defs);
    assert.ok(a.worst >= -1e-6, mode + ": " + JSON.stringify(a) + " " + JSON.stringify(after.items.find(i => i.id === "t").points));
    assert.ok(connected(after, defs, "A"), mode);
  }
});

test("a push re-route reaches its own pad past the moved pad's drill hole (same-net hole exemption)", () => {
  const th = new Map([["th2", {id:"th2", footprint:{pads:[{number:"1", x:-1.5, y:0, w:1, h:1, shape:"circle", drill:.8, layer:"Multi"}, {number:"2", x:1.5, y:0, w:1, h:1, shape:"circle", drill:.8, layer:"Multi"}]}}]]);
  const board = {kind:"pcb", items:[
    {id:"J1", kind:"part", def:"th2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"t", kind:"track", points:[[-1.5, 0], [-6, 0]], width:.25, layer:"Bottom", net:"A"},
    {id:"v", kind:"via", x:-6, y:0, diameter:.6, drill:.3, layer:"Multi", net:"A"},
    {id:"u", kind:"track", points:[[1.5, 0], [6, 0]], width:.25, layer:"Bottom", net:"B"},
    {id:"w", kind:"via", x:6, y:0, diameter:.6, drill:.3, layer:"Multi", net:"B"}], outline:[[-15, -10], [15, -10], [15, 10], [-15, 10]]};
  const s = D.dragSession(board, th, ["J1"], {revision:"holes", mode:"push", holes:true});
  for (let i = 1; i <= 5; i++) s.move([0, .6 * i]);
  const r = s.flush();
  assert.equal(r.routed, 2, r.statusText);
  assert.deepEqual(r.pushed.map(p => [p.id, p.points[0]]), [["t", [-1.5, 3]], ["u", [1.5, 3]]], "each track ends on its moved pad");
  s.cancel();
});

test("re-route keeps the layer, width and corner style, and clears other copper", () => {
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"t", kind:"track", points:[[-1, 0], [-4, 0], [-8, 0]], width:.3, layer:"Top", net:"A"},
    {id:"v", kind:"via", x:-8, y:0, diameter:.6, drill:.3, layer:"Multi", net:"A"},
    {id:"b", kind:"track", points:[[1, 0], [6, 0]], width:.4, layer:"Top", net:"B"},
    {id:"wall", kind:"track", points:[[-3.5, 1.2], [-3.5, 6]], width:.25, layer:"Top", net:"C"}
  ], outline:[[-15, -10], [10, -10], [10, 10], [-15, 10]]};
  const before = JSON.stringify(board);
  const s = D.dragSession(board, defs, ["U1"], {revision:1, depth:3});
  assert.equal(s.state.connections, 2);
  s.move([0, 3]); const r = s.flush();
  assert.equal(r.routed, 2, r.statusText);
  for (const id of ["t", "b"]) {
    const p = r.pushed.find(q => q.id === id), orig = board.items.find(i => i.id === id);
    assert.equal(p.layer, orig.layer); assert.equal(p.width, orig.width);
    assert.ok(octilinear(p.points), id + " keeps 45° corners: " + JSON.stringify(p.points));
  }
  assert.deepEqual(r.pushed.find(q => q.id === "t").points.at(-1), [-8, 0], "ends on the via");
  const plan = s.commit();
  assert.equal(JSON.stringify(board), before, "the session never writes to the board");
  const after = applied(board, plan);
  for (const id of ["t", "b"]) { const t = after.items.find(i => i.id === id), o = board.items.find(i => i.id === id); assert.equal(t.layer, o.layer); assert.equal(t.width, o.width); assert.ok(octilinear(t.points)); }
  assert.deepEqual(after.items.find(i => i.id === "U1").y, 3);
  assert.deepEqual(after.items.find(i => i.id === "wall"), board.items.find(i => i.id === "wall"), "unaffected copper never moves");
  const a = audit(after.items, defs); assert.ok(a.worst >= -1e-6, JSON.stringify(a));
  assert.ok(connected(after, defs, "A") && connected(after, defs, "B"));
});

test("a part with a keep-out shape dragged in push mode re-routes and shoves exactly as before route corridors", () => {
  // Recorded on main before route corridors (router.js WALL): the drag's moved keep-out and the shoved
  // track must not be mistaken for corridor walls.
  const kd = new Map([["dk", {id:"dk", footprint:{pads:[pad("1", -1, 0), pad("2", 1, 0)], shapes:[{layer:"Keepout", width:.1, closed:true, points:[[-.4, -.6], [.4, -.6], [.4, .6], [-.4, .6]]}]}}]]);
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"dk", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"t", kind:"track", points:[[-1, 0], [-4, 0], [-8, 0]], width:.3, layer:"Top", net:"A"},
    {id:"v", kind:"via", x:-8, y:0, diameter:.6, drill:.3, layer:"Multi", net:"A"},
    {id:"b", kind:"track", points:[[1, 0], [6, 0]], width:.4, layer:"Top", net:"B"},
    {id:"x", kind:"track", points:[[-6, 1.6], [-2, 1.6]], width:.25, layer:"Top", net:"C"},
    {id:"y", kind:"track", points:[[2.5, -3], [2.5, 4]], width:.25, layer:"Top", net:"C"}
  ], outline:[[-15, -10], [10, -10], [10, 10], [-15, 10]]};
  const want = {
    "0,2.5":[{id:"t", points:[[-1, 2.5], [-1, 1.927966], [-2.927966, 0], [-8, 0]]}, {id:"b", points:[[1, 2.5], [3.5, 0], [6, 0]]},
      {id:"y", points:[[2.5, -3], [2.5, 0.257255], [3.282455, -0.5252], [6.217545, -0.5252], [6.5252, -0.217545], [6.5252, 0.217545], [6.217545, 0.5252], [3.717545, 0.5252], [2.5, 1.742745], [2.5, 4]]}, {id:"U1", x:0, y:2.5}],
    "-1,3.2":[{id:"t", points:[[-2, 3.2], [-2, 2.272034], [-1.5248, 1.796834], [-1.5248, 1.403166], [-2.927966, 0], [-8, 0]]}, {id:"b", points:[[0, 3.2], [3.2, 0], [6, 0]]},
      {id:"y", points:[[2.5, -3], [2.5, -0.042745], [2.982455, -0.5252], [6.217545, -0.5252], [6.5252, -0.217545], [6.5252, 0.217545], [6.217545, 0.5252], [3.417545, 0.5252], [2.5, 1.442745], [2.5, 4]]}, {id:"U1", x:-1, y:3.2}]};
  for (const [key, modify] of Object.entries(want)) {
    const s = D.dragSession(board, kd, ["U1"], {revision:1, depth:3, mode:"push"});
    s.move(key.split(",").map(Number)); const r = s.flush();
    assert.equal(r.statusText, "Drag re-route · 2 re-routed · 1 shoved", key);
    const plan = s.commit();
    assert.deepEqual([plan.add, plan.remove], [[], []], key);
    assert.deepEqual(plan.modify, modify, key);
  }
});

test("90° corner style and arcs come from the router's current style", () => {
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"t", kind:"track", points:[[-1, 0], [-6, 0]], width:.25, layer:"Top", net:"A"},
    {id:"v", kind:"via", x:-6, y:0, diameter:.6, drill:.3, layer:"Multi", net:"A"}], outline:[[-15, -10], [10, -10], [10, 10], [-15, 10]]};
  let s = D.dragSession(board, defs, ["U1"], {corner:"90", depth:10}); s.move([1, 2.5]);
  let t = s.flush().pushed.find(p => p.id === "t");
  assert.ok(t.points.every((p, i) => !i || Math.abs(p[0] - t.points[i - 1][0]) < 1e-6 || Math.abs(p[1] - t.points[i - 1][1]) < 1e-6), "90°: " + JSON.stringify(t.points));
  s.cancel();
  s = D.dragSession(board, defs, ["U1"], {corner:"45arc", depth:10}); s.move([1, 2.5]);
  t = s.flush().pushed.find(p => p.id === "t");
  assert.ok(t.points.length > 4 && !octilinear(t.points), "arc corners are polylines: " + t.points.length);
  s.cancel();
});

test("Esc restores everything exactly: the board is untouched and the routing world is as before", () => {
  const {board, defs:qd} = qfnBoard(6, {extra:[{id:"x1", kind:"track", net:"Z", layer:"Top", width:.2, points:[[-6, 6], [6, 6]]}]});
  const json = JSON.stringify(board);
  const W = R.world(board, qd, {revision:"esc"}), dead0 = W.dead.slice(0, W.nPersist), n0 = W.n, pn0 = W.pn;
  const fresh = () => { const s = D.dragSession(board, qd, ["U1"], {revision:"esc", mode:"push"}); s.move([.7, 1.9]); const r = s.flush(); s.cancel(); return JSON.stringify(r.pushed); };
  const first = fresh();
  const s = D.dragSession(board, qd, ["U1"], {revision:"esc", mode:"push"});
  for (let i = 1; i <= 25; i++) s.move([i * .1, i * .08]);
  s.flush(); s.setShift(true); s.cancel();
  assert.equal(JSON.stringify(board), json, "board unchanged");
  assert.deepEqual(Array.from(W.dead.slice(0, W.nPersist)), Array.from(dead0), "world flags restored");
  assert.equal(W.n, n0); assert.equal(W.pn, pn0);
  assert.equal(fresh(), first, "a new session after cancel sees the same world");
  assert.throws(() => s.move([0, 0]), /ended/);
});

test("the drop is one plan: applying it once gives the whole result, restoring the snapshot undoes all of it", () => {
  const {board, defs:qd} = qfnBoard(6);
  const snapshot = JSON.stringify(board);
  const s = D.dragSession(board, qd, ["U1"], {revision:"undo"});
  for (let i = 1; i <= 10; i++) s.move([i * .06, i * .045]);
  const plan = s.commit();
  assert.ok(plan.modify.some(m => m.id === "U1" && Math.abs(m.x - .6) < 1e-9 && Math.abs(m.y - .45) < 1e-9));
  assert.equal(plan.routed, 24); assert.ok(plan.glossed);
  // The editor applies the plan inside one edit() after its checkpoint: one undo entry.
  const history = [snapshot]; let doc = JSON.parse(snapshot);
  R.apply(doc, plan); history.push(JSON.stringify(doc));
  assert.equal(history.length, 2);
  doc = JSON.parse(history[0]);
  assert.equal(JSON.stringify(doc), snapshot, "undo restores the exact board");
  const after = JSON.parse(history[1]);
  for (const n of Object.values(after.items[0].pinNets)) assert.ok(connected(after, qd, n), n + " stays connected");
});

test("the live cap is honoured: the rest show as connection lines and are routed on the drop", () => {
  const {board, defs:qd} = qfnBoard(6);
  const s = D.dragSession(board, qd, ["U1"], {revision:"cap", cap:5});
  assert.equal(s.state.connections, 24); assert.equal(s.state.live, 5);
  s.move([.5, .8]); const r = s.flush();
  assert.equal(r.routed, 5, r.statusText); assert.equal(r.airwires.length, 19);
  assert.ok(r.airwires.every(a => a.live === false));
  assert.match(r.statusText, /live limit 5; routed on drop/);
  assert.equal(r.pushed.filter(p => p.status === "routed" || p.status === "pushed").length, 5);
  const plan = s.commit();
  assert.equal(plan.routed, 24); assert.equal(plan.rubber, 0);
  const after = applied(board, plan); moveParts(after, [], [0, 0]);
  const a = audit(after.items, qd, .2); assert.ok(a.worst >= -1e-6, JSON.stringify(a));
  // Raising the cap mid-drag makes more connections live.
  const s2 = D.dragSession(board, qd, ["U1"], {cap:2}); s2.setMaxConnections(30); s2.move([.2, .2]);
  assert.equal(s2.flush().routed, 24); s2.cancel();
  // The preference wins over the editor's default.
  globalThis.WafflePref = {get:k => ({"routing.dragRerouteCap":7, "routing.dragRerouteDepth":1.5})[k]};
  try { const s3 = D.dragSession(board, qd, ["U1"], {maxConnections:32}); assert.equal(s3.state.cap, 7); assert.equal(s3.state.depth, 1.5); s3.cancel(); }
  finally { delete globalThis.WafflePref; }
});

test("each move stays inside its time slice; latest wins and nothing starves", () => {
  const {board, defs:qd} = qfnBoard(10);
  const s = D.dragSession(board, qd, ["U1"], {revision:"slice", frameMs:1.5, cap:40});
  const work = [], seen = new Set();
  try {
    for (let i = 1; i <= 40; i++) {
      let r;
      work.push(workMs(() => { r = s.move([i * .02, .5 * Math.sin(i / 5)]); }));
      for (const p of r.pushed) if (p.status === "routed" || p.status === "pushed") seen.add(p.id);
    }
    assert.equal(seen.size, 40, "every connection is re-routed at some point (" + seen.size + ")");
    const r = s.flush(); assert.equal(r.pending, false); assert.equal(r.routed, 40);
  } finally { s.cancel(); }
  // A slice ends after the unit that crosses it, and a unit's own budget is the slice.
  const max = Math.max(...work);
  console.log("  QFN-40 drag in 1.5 ms slices: worst move " + max.toFixed(2) + " ms of work");
  assert.ok(max <= 2 * 1.5 + .5, "worst drag move " + max.toFixed(2) + " ms of work (slice 1.5 ms)");
});

test("chains of one-segment tracks are followed through plain joints to the via; branch points anchor", () => {
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"s1", kind:"track", points:[[-1, 0], [-1.6, 0]], width:.2, layer:"Top", net:"A"},
    {id:"s2", kind:"track", points:[[-2.4, 0], [-1.6, 0]], width:.2, layer:"Top", net:"A"},
    {id:"s3", kind:"track", points:[[-2.4, 0], [-3.4, -1]], width:.2, layer:"Top", net:"A"},
    {id:"s4", kind:"track", points:[[-3.4, -1], [-9, -1]], width:.2, layer:"Top", net:"A"},
    {id:"v", kind:"via", x:-9, y:-1, diameter:.6, drill:.3, layer:"Multi", net:"A"},
    // B: a branch at (3, 0) (a T to a second pad elsewhere).
    {id:"b1", kind:"track", points:[[1, 0], [3, 0]], width:.2, layer:"Top", net:"B"},
    {id:"b2", kind:"track", points:[[3, 0], [8, 0]], width:.2, layer:"Top", net:"B"},
    {id:"b3", kind:"track", points:[[3, 0], [3, 5]], width:.2, layer:"Top", net:"B"}], outline:[[-15, -10], [10, -10], [10, 10], [-15, 10]]};
  const s = D.dragSession(board, defs, ["U1"], {depth:20});
  assert.equal(s.state.connections, 2);
  s.move([0, 2]); const r = s.flush();
  const a = r.pushed.find(p => p.id === "s1");
  assert.deepEqual(a.points.at(-1), [-9, -1], "followed to the via: " + JSON.stringify(a.points));
  assert.deepEqual(r.pushed.find(p => p.id === "b1").points.at(-1), [3, 0], "the branch point anchors");
  for (const id of ["s1", "s2", "s3", "s4", "b1"]) assert.ok(r.hidden.includes(id));
  assert.ok(!r.hidden.includes("b2") && !r.hidden.includes("b3"), "copper past a branch is not touched");
  const plan = s.commit();
  assert.deepEqual(plan.remove.sort(), ["s2", "s3", "s4"]);
  const after = applied(board, plan);
  assert.ok(connected(after, defs, "A") && connected(after, defs, "B"));
  assert.deepEqual(after.items.find(i => i.id === "b2"), board.items.find(i => i.id === "b2"));
  // A short depth stops the re-route part-way along a long straight piece; the rest is kept.
  const s2 = D.dragSession(board, defs, ["U1"], {depth:5}); s2.move([0, 1]);
  const p2 = s2.commit(), a2 = applied(board, p2);
  assert.ok(a2.items.some(i => i.id === "s4"), "the far piece stays");
  assert.ok(connected(a2, defs, "A"));
});

test("push mode shoves other copper; walkaround leaves it alone", () => {
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"t", kind:"track", points:[[-1, 0], [-6, 0]], width:.2, layer:"Top", net:"A"},
    {id:"v", kind:"via", x:-6, y:0, diameter:.5, drill:.25, layer:"Multi", net:"A"},
    {id:"n", kind:"via", x:-3.4, y:1.1, diameter:.5, drill:.25, layer:"Multi", net:"N"}, {id:"n2", kind:"via", x:-4.6, y:1.4, diameter:.5, drill:.25, layer:"Multi", net:"N"},
    {id:"far", kind:"track", points:[[5, 5], [8, 5]], width:.2, layer:"Top", net:"F"}], outline:[[-15, -10], [10, -10], [10, 10], [-15, 10]]};
  const s = D.dragSession(board, defs, ["U1"], {mode:"push", depth:8}); s.move([-1, 2.5]);
  const r = s.flush();
  assert.ok(r.shoved >= 1, r.statusText);
  const plan = s.commit(), after = applied(board, plan);
  const nv = after.items.find(i => i.id === "n"); assert.ok(Math.hypot(nv.x + 3.4, nv.y - 1.1) > .05, "the via was shoved");
  assert.deepEqual(after.items.find(i => i.id === "far"), board.items.find(i => i.id === "far"));
  const a = audit(after.items, defs); assert.ok(a.worst >= -1e-6, JSON.stringify(a));
  const s2 = D.dragSession(board, defs, ["U1"], {mode:"walkaround", depth:8}); s2.move([-1, 2.5]);
  assert.equal(s2.flush().shoved, 0);
  const a2 = applied(board, s2.commit());
  assert.deepEqual(a2.items.find(i => i.id === "n"), board.items.find(i => i.id === "n"));
});

test("diff pairs stay coupled at their gap", () => {
  const P = "USB_P", N = "USB_N";
  const {board, defs:qd} = qfnBoard(6, {netOf:p => p.number === "3" ? P : p.number === "4" ? N : null});
  // Re-wire pads 3 and 4 (west side, 0.5 mm pitch) as a coupled pair to two vias 6 mm out.
  const [p3, p4] = ["3", "4"].map(n => qd.get("qfn").footprint.pads.find(p => p.number === n));
  board.items = board.items.filter(i => !["t3", "t4", "v3", "v4"].includes(i.id));
  const w = .15, gap = .2, y0 = (p3.y + p4.y) / 2;
  for (const [id, net, side] of [["t3", P, -1], ["t4", N, 1]]) {
    const pd = side < 0 ? p3 : p4, y = y0 + side * (gap + w) / 2;
    board.items.push({id, kind:"track", net, layer:"Top", width:w, points:[[pd.x, pd.y], [pd.x - .5, pd.y], [pd.x - .5 - Math.abs(pd.y - y), y], [-9, y], [-9.6, y + side * .6]]});
    board.items.push({id:"v" + id, kind:"via", net, x:-9.6, y:y + side * .6, diameter:.45, drill:.2, layer:"Multi"});
  }
  board.diffPairs = [{name:"USB", positive:P, negative:N}];
  const s = D.dragSession(board, qd, ["U1"], {depth:4});
  assert.equal(s.state.pairs, 1);
  s.move([-.4, .9]); const r = s.flush();
  const a = r.pushed.find(p => p.net === P).points, b = r.pushed.find(p => p.net === N).points;
  const plan = s.commit(); assert.equal(plan.coupled, 1, plan.statusText);
  const after = applied(board, plan), tp = after.items.find(i => i.id === "t3"), tn = after.items.find(i => i.id === "t4");
  // Sample the coupled run (away from the pad gathers): the centre-to-centre distance is gap + width.
  const samples = [];
  const L = tp.points.reduce((s, q, i, arr) => i ? s + Math.hypot(q[0] - arr[i - 1][0], q[1] - arr[i - 1][1]) : 0, 0);
  for (let f = .25; f <= .75; f += .05) {
    let s0 = f * L, q = null;
    for (let i = 1; i < tp.points.length; i++) { const A = tp.points[i - 1], B = tp.points[i], l = Math.hypot(B[0] - A[0], B[1] - A[1]); if (s0 <= l) { q = [A[0] + (B[0] - A[0]) * s0 / l, A[1] + (B[1] - A[1]) * s0 / l]; break; } s0 -= l; }
    if (q) samples.push(Math.min(...tn.points.slice(1).map((B, i) => pointSeg(q, tn.points[i], B))));
  }
  assert.ok(samples.length >= 5);
  for (const d of samples) assert.ok(Math.abs(d - (gap + w)) < .02, "coupled pitch " + d.toFixed(3) + " (want " + (gap + w) + ") " + JSON.stringify(a) + " / " + JSON.stringify(b));
  assert.ok(connected(after, qd, P) && connected(after, qd, N));
  const au = audit(after.items, qd, .15); assert.ok(au.worst >= -1e-6, JSON.stringify(au));
});

test("tracks stay as they stand while what holds them is in its place, before the first offset and brought back, in every mode", () => {
  // Beside the QFN, a part with a track between its own two pads: that one is carried along.
  const {board, defs:qd} = qfnBoard(4, {extra:[{id:"P", kind:"part", def:"d2", x:0, y:9, angle:0, pinNets:{1:"L", 2:"L"}},
    {id:"span", kind:"track", net:"L", layer:"Top", width:.2, points:[[-1, 9], [1, 9]]}]});
  const L0 = globalThis.WaffleLength, parts = new Map([...qd, ...defs]);
  globalThis.WaffleLength = {targetFor:() => ({target:6, tolerance:.1}), matchLength:() => ({length:6})};
  try {
    for (const o of [{}, {cap:3}, {dragMode:"shift"}, {enabled:false}, {mode:"push"}, {lengths:true}]) {
      const told = [], s = D.dragSession(board, parts, ["U1", "P"], {...o, onUpdate:p => told.push(p)}), label = JSON.stringify(o);
      assert.ok(s.state.connections === 16 && s.state.rigid === 1, label);
      s.setShift(true);
      for (const p of [s.preview(), ...told]) assert.deepEqual([p.pushed, p.hidden, p.airwires, p.labels, p.statusText], [[], [], [], [], ""], label);
      assert.deepEqual(s.lengthLabels(), [], label);
      s.move([.5, .5]); const p = s.flush();
      assert.equal(p.hidden.length, 17, label); assert.match(p.statusText, /^Drag re-route/, label);
      assert.equal(p.labels.length > 0, !!o.lengths, label);
      s.move([0, 0]); const back = s.flush();
      assert.deepEqual([back.pushed, back.hidden, back.airwires, back.labels, back.statusText], [[], [], [], [], ""], label + " brought back");
      const {add, remove, modify, message} = s.commit(); assert.deepEqual([add, remove, modify, message, s.alive], [[], [], [], "", false], label + " dropped in its place");
    }
  } finally { globalThis.WaffleLength = L0; }
});

test("On with Shift: tracks stretch until Shift is held, then re-route", () => {
  const {board, defs:qd} = qfnBoard(4);
  const s = D.dragSession(board, qd, ["U1"], {dragMode:"shift"});
  let r = s.move([.4, .4]); r = s.flush();
  assert.equal(r.enabled, false); assert.equal(r.routed, 0); assert.match(r.statusText, /hold Shift/);
  assert.ok(r.pushed.every(p => p.status === "rubber"));
  s.setShift(true); r = s.flush();
  assert.equal(r.enabled, true); assert.equal(r.routed, 16);
  s.setShift(false);
  const plan = s.commit();
  assert.equal(plan.routed, 0, "released before the drop: stretched");
  const t = applied(board, plan).items.find(i => i.id === "t1"), o = board.items.find(i => i.id === "t1");
  assert.deepEqual(t.points.slice(1), o.points.slice(1), "only the pad end moved");
  // Off: the same stretch, and the toggle from the editor maps to Off.
  const s2 = D.dragSession(board, qd, ["U1"], {enabled:false}); assert.equal(s2.state.mode, "off"); s2.cancel();
});

test("DRC is clean after the drop on fixtures (synthetic QFN, and the real Altium PiDP-11 import)", () => {
  // Synthetic: 40 escapes off a QFN-40 between neighbours' vias.
  const {board, defs:qd} = qfnBoard(10);
  const drc = b => WaffleRules.drc(b, qd).violations.filter(v => ["clearance", "short", "width"].includes(v.type));
  assert.equal(drc(board).length, 0, "fixture starts clean");
  for (const d of [[.5, 0], [0, -.8], [1.1, .7], [-1.4, 1.2]]) {
    const s = D.dragSession(board, qd, ["U1"], {mode:"walkaround"}); s.move(d);
    const after = applied(board, s.commit());
    const v = drc(after); assert.equal(v.length, 0, "after " + d + ": " + JSON.stringify(v.slice(0, 3)));
  }
  // Real design: drag parts a little. The moved part itself may now sit on other copper (that is the
  // user's move); the re-routed tracks must add no clearance or short violations of their own.
  const project = publicPiDP();
  const pcb = project.documents.find(d => d.kind === "pcb"), lib = new Map((project.library || []).map(c => [c.id, c]));
  const copper = b => WaffleRules.drc(b, lib, b.rules || undefined).violations.filter(v => ["clearance", "short"].includes(v.type));
  const before = copper(pcb);
  let dragged = 0, routed = 0;
  for (const part of pcb.items.filter(i => i.kind === "part").slice(0, 12)) {
    const s = D.dragSession(pcb, lib, [part.id], {revision:"pidp-" + part.id});
    if (!s.state.connections) { s.cancel(); continue; }
    s.move([0.254, 0.254]);
    const plan = s.commit(), after = applied(pcb, plan);
    dragged++; routed += plan.routed;
    const ids = new Set(plan.modify.filter(m => m.points).map(m => m.id)), mine = v => (ids.has(v.id) || ids.has(v.otherId)) && v.id !== part.id && v.otherId !== part.id;
    const n = copper(after).filter(mine), was = before.filter(mine);
    assert.ok(n.length <= was.length, part.ref + ": " + n.length + " violations on re-routed tracks after the drop, " + was.length + " before: " + JSON.stringify(n.slice(0, 2).map(v => v.title)));
  }
  assert.ok(dragged >= 5 && routed >= 10, dragged + " parts, " + routed + " connections");
});

test("length-matched nets report their live Δ (label data), approximate until routed", () => {
  const {board, defs:qd} = qfnBoard(4);
  const targets = {S1:{target:6, tolerance:.1}, S2:{target:3, tolerance:.5}};
  const L0 = globalThis.WaffleLength;
  globalThis.WaffleLength = {targetFor:(b, d, net) => targets[net] || {target:null}, matchLength:(b, d, net) => ({length:b.items.filter(i => i.kind === "track" && i.net === net).reduce((s, t) => s + t.points.reduce((u, q, i, a) => i ? u + Math.hypot(q[0] - a[i - 1][0], q[1] - a[i - 1][1]) : 0, 0), 0)})};
  try {
    const s = D.dragSession(board, qd, ["U1"], {lengths:true, depth:1});
    s.move([0, 1.5]); const r = s.flush();
    assert.equal(r.labels.length, 2);
    const l1 = r.labels.find(l => l.net === "S1"), track = r.pushed.find(p => p.id === "t1").points;
    const len = track.reduce((u, q, i, a) => i ? u + Math.hypot(q[0] - a[i - 1][0], q[1] - a[i - 1][1]) : 0, 0);
    assert.ok(Math.abs(l1.length - len) < 1e-6, l1.length + " vs " + len);
    assert.ok(Math.abs(l1.delta - (len - 6)) < 1e-6); assert.equal(l1.band, Math.abs(l1.delta) <= .1 ? "ok" : Math.abs(l1.delta) <= .2 ? "close" : "out");
    assert.equal(l1.approx, false);
    const plan = s.commit(); assert.equal(plan.labels.length, 2);
  } finally { globalThis.WaffleLength = L0; }
});

test("a bus ribbon re-routes as a group through bus-route.js's API; without it, members re-route one by one", () => {
  const {board, defs:qd} = qfnBoard(4);
  const B0 = globalThis.WaffleBusRoute, members = ["t1", "t2", "t3"];
  let calls = 0;
  const rec = {ids:members.slice()};
  globalThis.WaffleBusRoute = {owns:id => members.includes(id), recordOf:(b, id) => members.includes(id) ? rec : null,
    reroutePlan:(b, d, r) => { calls++; const u = b.items.find(i => i.id === "U1"); return {r:{plan:{add:r.ids.map((id, k) => ({id:"bus" + k, kind:"track", net:"S" + (k + 1), layer:"Top", width:.15, points:[[u.x, u.y], [u.x + 1, u.y]]})), modify:[]}}, remove:r.ids}; }};
  try {
    const s = D.dragSession(board, qd, ["U1"], {});
    assert.equal(s.state.buses, 1); assert.equal(s.state.busTracks, 3);
    s.move([1, 1]); s.flush();
    const plan = s.commit();
    assert.equal(calls, 1);
    assert.deepEqual(plan.remove.filter(id => members.includes(id)).sort(), members);
    assert.ok(plan.add.some(i => i.id === "bus0" && i.points[0][0] === 1 && i.points[0][1] === 1), "routed from the moved part");
    assert.ok(!plan.modify.some(m => members.includes(m.id)), "members are not also re-routed one by one");
    // An older bus-route.js (owns only): members re-route as ordinary tracks.
    globalThis.WaffleBusRoute = {owns:id => members.includes(id)};
    const s2 = D.dragSession(board, qd, ["U1"], {}); s2.move([1, 1]);
    const p2 = s2.commit(); assert.equal(p2.buses, 0); assert.ok(members.every(id => p2.modify.some(m => m.id === id)));
  } finally { globalThis.WaffleBusRoute = B0; }
});

test("tracks between two moving parts translate rigidly; locked tracks are left in place", () => {
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"U2", kind:"part", def:"d2", x:6, y:0, angle:0, pinNets:{1:"B", 2:"C"}},
    {id:"ab", kind:"track", points:[[1, 0], [3, 0]], width:.2, layer:"Top", net:"B"},
    {id:"ab2", kind:"track", points:[[3, 0], [5, 0]], width:.2, layer:"Top", net:"B"},
    {id:"L", kind:"track", points:[[-1, 0], [-5, 0]], width:.2, layer:"Top", net:"A", locked:true}], outline:[[-15, -10], [15, -10], [15, 10], [-15, 10]]};
  const s = D.dragSession(board, defs, ["U1", "U2"], {});
  assert.equal(s.state.rigid, 2); assert.equal(s.state.locked, 1);
  const plan = s.commit([1, 2]);
  assert.deepEqual(plan.modify.find(m => m.id === "ab").points, [[2, 2], [4, 2]]);
  assert.deepEqual(plan.modify.find(m => m.id === "ab2").points, [[4, 2], [6, 2]]);
  assert.ok(!plan.modify.some(m => m.id === "L"));
});

function measureDenseDrag() {
  const {d, defs:bd} = makeWaffleBenchmarkBoard();
  let k = 0; for (const i of d.items) if (i.kind === "via" || i.kind === "track") i.net = "N" + (k++ % 400);
  // A cleared pocket mid-board for the QFN and its escapes.
  const cx = 184, cy = 137, inPocket = p => Math.abs(p[0] - cx) < 10.5 && Math.abs(p[1] - cy) < 10.5;
  d.items = d.items.filter(i => !(i.points || [[i.x, i.y]]).some(inPocket) && !(i.kind === "part" && inPocket([i.x, i.y])));
  const {def, items} = qfn(12, {x:cx, y:cy});
  bd.set("qfn", def); d.items.push(...items);
  const t0 = timer(); R.world(d, bd, {revision:"dense"}); const build = timer() - t0;
  const t1 = timer(), s = D.dragSession(d, bd, ["U1"], {revision:"dense", frameMs:3}); const start = timer() - t1;
  assert.equal(s.state.connections, 48); assert.equal(s.state.live, 32);
  const times = [];
  for (let i = 1; i <= 80; i++) times.push(workMs(() => s.move([0.015 * i, 0.01 * i * Math.cos(i / 9)])));
  const r = s.flush();
  const sorted = sortedTimes(times);
  const med = sorted[times.length >> 1], p95 = sorted[Math.floor(times.length * .95)], max = sorted.at(-1);
  console.log("  dense drag: world " + build.toFixed(1) + " ms, session " + start.toFixed(2) + " ms; move median " + med.toFixed(2) + " ms of work, p95 " + p95.toFixed(2) + ", max " + max.toFixed(2) + "; " + r.routed + " routed, " + r.rubber + " as lines");
  assert.equal(r.routed, 32); assert.equal(r.airwires.length, 16);
  const t2 = timer(), plan = s.commit(), drop = timer() - t2;
  console.log("  drop: " + drop.toFixed(1) + " ms, " + plan.routed + " routed, " + plan.rubber + " rubber");
  assert.equal(plan.routed + plan.unrouted, 48);
  assert.ok(plan.routed >= 44, plan.message);
  return times;
}

test("a re-route unit that cannot route spends no more than the frame budget", () => {
  // A wall of 14 other-net tracks across the east escapes: 12 to 14 connections cannot be re-routed. Measured: the drag
  // and the flush take 35.8 ms of work with 2 ms frames and 8.9 ms with 0.25 ms frames.
  const work = frameMs => {
    const extra = Array.from({length:14}, (_, k) => ({id:"w" + k, kind:"track", net:"W" + k, layer:"Top", width:.15, points:[[5.2 + k * .3, -9], [5.2 + k * .3, 9]]}));
    const {board, defs:qd} = qfnBoard(10, {extra});
    const s = D.dragSession(board, qd, ["U1"], {revision:"unit" + frameMs, frameMs, cap:40});
    try { return workMs(() => { for (let i = 1; i <= 10; i++) s.move([.15 * i, .05 * i]); assert.ok(s.flush().routed >= 26); }); } finally { s.cancel(); }
  };
  const wide = work(2), tight = work(.25);
  assert.ok(wide > 3 * tight, "2 ms frames " + wide.toFixed(2) + ", 0.25 ms frames " + tight.toFixed(2) + " ms of work");
});

test("restart() mid-drag after footprint flip preserves same-layer connections and restores live positions", () => {
  const fdefs = new Map([["f2", {id:"f2", footprint:{pads:[
    {number:"1", x:-1, y:0, w:.6, h:.6, shape:"round", drill:.3, layer:"Multi"},
    {number:"2", x:1, y:0, w:.6, h:.6, shape:"round", drill:.3, layer:"Multi"}
  ]}}]]);
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"f2", x:0, y:0, angle:0, pinNets:{1:"A", 2:"B"}},
    {id:"ta", kind:"track", points:[[-1, 0], [-6, 0]], width:.2, layer:"Top", net:"A"},
    {id:"tb", kind:"track", points:[[1, 0], [6, 0]], width:.2, layer:"Top", net:"B"}
  ], outline:[[-15, -10], [15, -10], [15, 10], [-15, 10]]};
  let s = D.dragSession(board, fdefs, ["U1"], {});
  s.move([0, 2]); s.flush();
  // Simulate live drag position + mid-drag flip (mirror:true swaps x of pins 1 and 2).
  const u1 = board.items[0];
  u1.y = 2; u1.mirror = true;
  s = s.restart(board, fdefs); const pv = s.preview();
  assert.equal(u1.y, 2, "live part y restored after restart()");
  assert.equal(s.state.connections, 2, "both through-hole connections kept after flip");
  assert.ok(pv.pushed.length >= 2);
  // Again and again: each restart continues the last, and the tracks first held come back when a pad does.
  const pad = fdefs.get("f2").footprint.pads[0];
  Object.assign(pad, {layer:"Bottom", drill:0}); s = s.restart(board, fdefs);
  assert.equal(s.state.connections, 1); assert.match(s.preview().statusText, /1 track left behind/);
  Object.assign(pad, {layer:"Multi", drill:.3}); s = s.restart(board, fdefs);
  assert.equal(s.state.connections, 2); assert.doesNotMatch(s.preview().statusText, /left behind/);
  s.cancel();
});

test("bus record sync calls updateRecord on commit with new tracks and hops", () => {
  const {board, defs:qd} = qfnBoard(4);
  board.id = "pcb1";
  const project = {name:"P", documents:[board, {id:"sch1", kind:"schematic", items:[]}]};
  const B0 = globalThis.WaffleBusRoute, members = ["t1", "t2", "t3"];
  let gotBoard = null, gotOpts = null, updated = null;
  const rec = {ids:members.slice()};
  globalThis.WaffleBusRoute = {
    owns:id => members.includes(id),
    recordOf:(b, id) => members.includes(id) ? rec : null,
    reroutePlan:(b, d, r, opts) => {
      gotBoard = b; gotOpts = opts;
      const u = b.items.find(i => i.id === "U1");
      return {r:{plan:{add:r.ids.map((id, k) => ({id:"bus" + k, kind:"track", net:"S" + (k + 1), layer:"Top", width:.15, points:[[u.x, u.y], [u.x + 1, u.y]]})), modify:[], hops:[["bus0", "bus1", "bus2"]]}}, remove:r.ids};
    },
    updateRecord:(b, r, add, hops) => { updated = {b, r, add, hops}; }
  };
  try {
    const s = D.dragSession(board, qd, ["U1"], {project});
    s.move([1, 1]); s.flush();
    s.commit();
    assert.ok(gotOpts && gotOpts.project?.name === "P", "project forwarded to reroutePlan");
    assert.equal(gotOpts.project.documents.length, 2, "shadow project has no duplicate PCB document");
    assert.equal(gotOpts.project.documents.filter(d => d.kind === "pcb").length, 1, "exactly one PCB document in shadow project");
    assert.equal(gotOpts.project.documents[0], gotBoard, "shadow board replaces original PCB document");
    assert.equal(gotOpts.project.documents[1].id, "sch1", "sibling schematic document preserved");
    assert.equal(typeof gotOpts.rules?.clearance, "function", "resolved rules forwarded to reroutePlan");
    assert.ok(updated && updated.r === rec && updated.add.length === 3 && updated.hops?.length === 1, "updateRecord called with rec, add, hops");
  } finally { globalThis.WaffleBusRoute = B0; }
});

test("pairsCached forwards {project, rules} and keys cache by them so project-declared diff pairs are picked up", () => {
  require("../../app/kernel/model/signals.js");
  const pdefs = new Map([["dp2", {id:"dp2", footprint:{pads:[pad("1", 0, -0.3, .4, .3), pad("2", 0, 0.3, .4, .3)]}}]]);
  const board = {id:"pcb-dp", kind:"pcb", items:[
    {id:"U1", kind:"part", def:"dp2", x:0, y:0, angle:0, pinNets:{1:"ALPHA", 2:"BETA"}},
    {id:"ta", kind:"track", points:[[0, -0.3], [6, -0.3]], width:.15, layer:"Top", net:"ALPHA"},
    {id:"tb", kind:"track", points:[[0, 0.3], [6, 0.3]], width:.15, layer:"Top", net:"BETA"},
    {id:"va", kind:"via", x:6, y:-0.3, diameter:.45, drill:.2, layer:"Multi", net:"ALPHA"},
    {id:"vb", kind:"via", x:6, y:0.3, diameter:.45, drill:.2, layer:"Multi", net:"BETA"}
  ], outline:[[-5, -5], [12, -5], [12, 5], [-5, 5]]};
  // Without project/rules, non-suffix-matched nets ALPHA/BETA are not detected as a diff pair.
  const s0 = D.dragSession(board, pdefs, ["U1"], {revision:7});
  assert.equal(s0.state.pairs, 0, "no diff pair without project signals");
  s0.cancel();
  // Same board & revision, now with project-signal diff pair: cache must not return stale [].
  const project = {name:"DP", documents:[board], library:[], signals:{version:1, tags:[], nets:{},
    signals:[{id:"sig-link0", name:"LINK0", kind:"diff", legs:[{polarity:1, nets:["ALPHA"]}, {polarity:-1, nets:["BETA"]}]}]}};
  const s1 = D.dragSession(board, pdefs, ["U1"], {revision:7, project});
  assert.equal(s1.state.pairs, 1, "project-signal diff pair picked up at same revision");
  s1.cancel();
  // Explicit rules override also misses the old cache key and detects the pair.
  const rules = {format:"atrium-rules", version:2, list:[], diffPairs:[{name:"LINK1", positive:"ALPHA", negative:"BETA"}]};
  const s2 = D.dragSession(board, pdefs, ["U1"], {revision:7, rules});
  assert.equal(s2.state.pairs, 1, "explicit rules diff pair picked up at same revision");
  s2.cancel();
});

test("dense 25.6k-object board: a QFN-48 with 48 tracks, cap 32, move budget", () => {
  const p95 = sortedTimes(measureDenseDrag())[Math.floor(80 * .95)];
  console.log("  dense QFN-48 drag: p95 move " + p95.toFixed(2) + " ms of work");
  // Work is counted, not timed: a band of 1.5x either side of the measured 3.62 ms fails when the clock stops counting too.
  assert.ok(p95 > 3.62 / 1.5 && p95 < 3.62 * 1.5, "p95 drag move " + p95.toFixed(2) + " ms of work, measured 3.62");
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message || e)); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " drag-reroute test(s) failed"); }
