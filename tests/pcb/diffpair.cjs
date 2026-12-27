"use strict";
// Differential-pair routing: coupled gap through bends, inner/outer bend lengths,
// skew and uncoupled length, walkaround and push as a unit, layer changes.
const assert = require("node:assert/strict");
const {pointSeg, segSeg} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/diffpair.js");
const DP = globalThis.WaffleDiffPair, R = globalThis.WaffleRouter;
const cases = [];
const test = (name, run) => cases.push({name, run});

const len = pts => pts.reduce((s, p, i) => i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0, 0);
function polyGap(P, N) { let m = Infinity; for (let i = 1; i < P.length; i++) for (let j = 1; j < N.length; j++) m = Math.min(m, segSeg(P[i - 1], P[i], N[j - 1], N[j])); return m; }
// Min centre-line distance from each vertex of A to polyline B.
function vertexGaps(A, B) { return A.map(p => { let m = Infinity; for (let j = 1; j < B.length; j++) m = Math.min(m, pointSeg(p, B[j - 1], B[j])); return m; }); }
function shapes(i) {
  if (i.kind === "track") return i.points.slice(1).map((p, k) => [i.points[k], p, i.width / 2]);
  return [[[i.x, i.y], [i.x, i.y], (i.diameter || i.w) / 2]];
}
function audit(items, clr) {
  let worst = Infinity;
  for (let a = 0; a < items.length; a++) for (let b = a + 1; b < items.length; b++) {
    if (items[a].net === items[b].net || (items[a].layer && items[b].layer && items[a].layer !== items[b].layer && items[a].kind === "track" && items[b].kind === "track")) continue;
    for (const x of shapes(items[a])) for (const y of shapes(items[b])) worst = Math.min(worst, segSeg(x[0], x[1], y[0], y[1]) - x[2] - y[2] - clr);
  }
  return worst;
}
const pads = (extra = []) => ({kind:"pcb", items:[
  {id:"pp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
  {id:"pn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
  {id:"ep", kind:"pad", x:22, y:7.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
  {id:"en", kind:"pad", x:22, y:8.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
  ...extra], outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]});
const GAP = .2, W = .2, PITCH = GAP + W, D = PITCH / 2;
const open = (board, o = {}) => DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], gap:GAP, width:W, rules:{clearance:.2}, ...o});

test("pairs are found from rules, the board, or net names", () => {
  assert.deepEqual(DP.pairs(pads()).map(p => [p.name, p.positive, p.negative]), [["USB", "USB_P", "USB_N"]]);
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {diffPairs:() => [{name:"LVDS0", positive:"A+", negative:"A-"}]};
  try { assert.equal(DP.find({kind:"pcb", items:[]}, "A-").name, "LVDS0"); } finally { globalThis.WaffleRules = saved; }
  assert.equal(DP.find({kind:"pcb", items:[{net:"CLK+"}, {net:"CLK-"}]}, "CLK+").negative, "CLK-");
});

test("coupled section keeps the gap through 45 degree bends; skew follows the bend geometry", () => {
  const board = pads();
  const s = open(board);
  const r = s.move([12, 6]);          // leaves right, then a 45 degree bend
  assert.equal(r.status, "ok");
  const [P, N] = r.preview.map(p => p.points);
  const centre = r.centre[0];
  assert.ok(centre.length >= 3, "the centreline bends");
  // Coupled offsets: each straight segment runs exactly one pitch from its partner
  // (centre to centre), mitred bend corners are never closer, and the edge gap is the rule gap.
  const cP = DP.offset(centre, D), cN = DP.offset(centre, -D);
  for (const g of [...vertexGaps(cP, cN), ...vertexGaps(cN, cP)]) assert.ok(g >= PITCH - 1e-9, "pitch " + g);
  for (let i = 1; i < cP.length; i++) {
    const mid = [(cP[i - 1][0] + cP[i][0]) / 2, (cP[i - 1][1] + cP[i][1]) / 2];
    assert.ok(Math.abs(pointSeg(mid, cN[i - 1], cN[i]) - PITCH) < 1e-9, "parallel segment " + i);
  }
  assert.ok(Math.abs(polyGap(cP, cN) - PITCH) < 1e-9, "minimum centre distance = pitch, so the edge gap = rule gap");
  // The traces contain the coupled offsets.
  const contains = (T, q) => T.some((p, i) => i && pointSeg(q, T[i - 1], p) < 1e-6);
  for (const q of cP) assert.ok(contains(P, q) || contains(N, q));
  // Inner/outer trace lengths: each bend of angle t changes the offset lengths by -/+ 2 d tan(t/2).
  let expected = 0;
  for (let i = 1; i < centre.length - 1; i++) {
    const a = centre[i - 1], b = centre[i], c = centre[i + 1];
    const t = Math.atan2((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]), (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]));
    expected += 2 * D * Math.tan(t / 2);
  }
  assert.ok(Math.abs((len(cN) - len(cP)) - 2 * expected) < 1e-9, "outer longer than inner by 4 d tan(t/2) per bend");
  assert.ok(Math.abs(DP.bendSkew(centre, D) + expected) < 1e-9);
  // Reported skew = P length - N length, including breakouts.
  assert.ok(Math.abs(r.skew - (len(P) - len(N))) < 1e-9);
  assert.ok(Math.abs(r.lengthP - len(P)) < 1e-9 && Math.abs(r.lengthN - len(N)) < 1e-9);
  // Symmetric breakout from pads 1 mm apart to a 0.4 mm pitch.
  assert.ok(Math.abs(r.uncoupledP - r.uncoupledN) < 1e-9);
  assert.ok(Math.abs(r.uncoupledP - .3 * Math.SQRT2) < 1e-6, "45 degree fan of 0.3 mm lateral " + r.uncoupledP);
  assert.ok(Math.abs(r.skew - (len(cP) - len(cN))) < 1e-9, "skew comes from the coupled bends only");
});

test("routing to the partner pads finishes with an end breakout and zero skew for mirrored bends", () => {
  const board = pads();
  const s = open(board);
  const r = s.move([22, 7.5]);
  assert.ok(r.reached);
  const [P, N] = r.preview.map(p => p.points);
  assert.deepEqual(P[0], [0, -.5]); assert.deepEqual(N[0], [0, .5]);
  assert.ok(Math.hypot(P.at(-1)[0] - 22, P.at(-1)[1] - 7.5) < 1e-9 && Math.hypot(N.at(-1)[0] - 22, N.at(-1)[1] - 8.5) < 1e-9);
  assert.ok(Math.abs(r.skew) < 1e-9, "opposite bends cancel: " + r.skew);
  assert.ok(Math.abs(r.uncoupled - 2 * .3 * Math.SQRT2) < 1e-6);
  assert.ok(audit([...board.items, {kind:"track", points:P, width:W, net:"USB_P"}, {kind:"track", points:N, width:W, net:"USB_N"}], .2) >= -1e-6);
  assert.ok(s.click().done);
  const plan = s.commit();
  assert.equal(plan.add.length, 2);
  assert.deepEqual(plan.add.map(t => t.net).sort(), ["USB_N", "USB_P"]);
});

test("the pair walks around obstacles as a unit and every trace keeps clearance", () => {
  const obstacles = [
    {id:"v", kind:"via", x:8, y:.2, diameter:.8, drill:.4, layer:"Multi", net:"GND"},
    {id:"t", kind:"track", points:[[13, -6], [13, 3]], width:.3, layer:"Top", net:"VCC"}];
  const board = pads(obstacles);
  for (const corner of ["45", "90", "45arc"]) {
    const s = open(board, {corner, mode:"walkaround"});
    const r = s.move([22, 7.5]);
    assert.equal(r.status, "ok", corner);
    assert.ok(r.reached, corner);
    const traces = r.preview.map(p => ({kind:"track", points:p.points, width:W, net:p.net}));
    assert.ok(audit([...board.items, ...traces], .2) >= -1e-6, corner + " clearance");
    // Coupling holds along the whole coupled section (edge gap = rule gap).
    const c = r.centre[0];
    assert.ok(Math.abs(polyGap(DP.offset(c, D), DP.offset(c, -D)) - PITCH) < 1e-6, corner);
    assert.ok(r.breakoutOk);
  }
});

test("push shoves other-net copper away from both traces", () => {
  const board = pads([{id:"t", kind:"track", points:[[10, -6], [10, 6]], width:.25, layer:"Top", net:"VCC"},
    {id:"v", kind:"via", x:6, y:.3, diameter:.6, drill:.3, layer:"Multi", net:"GND"}]);
  const s = open(board, {mode:"push"});
  const r = s.move([14, 0]);
  assert.equal(r.status, "pushed");
  const moved = new Map(r.pushed.map(p => [p.id, p]));
  assert.ok(moved.has("t") && moved.has("v"));
  const items = board.items.map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i);
  const traces = r.preview.map(p => ({kind:"track", points:p.points, width:W, net:p.net}));
  assert.ok(audit([...items, ...traces], .2) >= -1e-6);
  assert.ok(s.click().anchored);
  const plan = s.commit();
  assert.deepEqual(plan.modify.map(m => m.id).sort(), ["t", "v"]);
});

test("push keeps pushing after anchored corners: the pair's own earlier copper is not a corridor wall", () => {
  // The pair's earlier legs are scene keep-outs owned by no item (diffpair.js selfObstacles); route corridor
  // walls must stay distinguishable from them (router.js WALL), or push falls back to walkaround here.
  for (const [name, track, clicks, to] of [
    ["after a corner", [[3, 7], [9, 7]], [[6, 0], [6, 4]], [6, 10]],
    ["U-turn over the pair's own leg", [[3, 2], [3, 9]], [[6, 0], [6, 5]], [1, 5]],
    ["third segment", [[10, 3], [16, 3]], [[6, 0], [12, 0]], [12, 6]]]) {
    const board = {kind:"pcb", items:[
      {id:"pp", kind:"pad", x:0, y:-.2, w:.3, h:.3, shape:"round", layer:"Top", net:"USB_P"},
      {id:"pn", kind:"pad", x:0, y:.2, w:.3, h:.3, shape:"round", layer:"Top", net:"USB_N"},
      {id:"t", kind:"track", points:track, width:.25, layer:"Top", net:"VCC"}], outline:[[-3, -8], [26, -8], [26, 11], [-3, 11]]};
    const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.2], gap:GAP, width:W, rules:{clearance:.2}, mode:"push", moveBudgetMs:1e5, pushBudgetMs:1e5});
    for (const c of clicks) { s.move(c); s.click(); }
    const r = s.move(to);
    assert.equal(r.status, "pushed", name);
    assert.deepEqual(r.pushed.map(p => p.id), ["t"], name);
    const moved = new Map(r.pushed.map(p => [p.id, p]));
    const traces = r.preview.map(p => ({kind:"track", points:p.points, width:W, net:p.net}));
    assert.ok(audit([...board.items.filter(i => i.kind !== "pad").map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i), ...traces], .2) >= -1e-6, name);
  }
});

// Spends `ms` on the router's work clock (its budgets count spatial queries, not time).
function spendWork(world, ms) {
  const end = R.core.clock() + ms;
  for (let i = 0; i < 1e7 && R.core.clock() < end; i++) R.core.candidates(world, 0, 0, 0, 0, 0, 0, 0);
}

function crossedBusSession() {
  const bus = Array.from({length:4}, (_, k) => ({id:"b" + k, kind:"track", layer:"Top", width:.2, net:"B" + k, points:[[0, 2 + k * .45], [12, 2 + k * .45]]}));
  const board = {kind:"pcb", items:[...bus, {id:"pp", kind:"pad", x:5.7, y:-2, w:.4, h:.4, shape:"round", layer:"Top", net:"D_P"},
    {id:"pn", kind:"pad", x:6.3, y:-2, w:.4, h:.4, shape:"round", layer:"Top", net:"D_N"}]};
  const s = DP.begin(board, new Map(), {pair:{name:"D", positive:"D_P", negative:"D_N"}, layer:"Top", start:[5.7, -2], gap:GAP, width:W, mode:"push", rules:{clearance:.2}});
  return {board, s};
}

test("push: a crossed bus nests around the pair's tip and the pair stays coupled", () => {
  const {board, s} = crossedBusSession();
  const r = s.move([6, 2.8]);
  assert.equal(r.status, "pushed");
  assert.equal(r.pushed.length, 4, "the whole bus moves");
  const [P, N] = ["D_P", "D_N"].map(n => r.preview.find(p => p.net === n).points);
  // Coupled run: the two traces stay exactly one pitch apart along the shove.
  const g = vertexGaps(P.slice(1), N);
  assert.ok(g.every(x => Math.abs(x - PITCH) < 1e-6), "pair pitch " + g);
  for (const p of r.pushed) {
    assert.deepEqual([p.points[0][0], p.points.at(-1)[0]], [0, 12], "ends fixed");
    assert.ok(Math.min(...p.points.map(q => q[1])) >= 2 - 1e-6, p.id + " never wraps around the pads");
  }
  const items = board.items.map(i => r.pushed.find(p => p.id === i.id) ? {...i, ...r.pushed.find(p => p.id === i.id)} : i);
  assert.ok(audit([...items.filter(i => i.kind === "track"), ...r.preview.map(p => ({kind:"track", points:p.points, width:W, net:p.net}))], .2) >= -1e-6);
});

// Runs fn with a clock that jumps `ms` at every read: a machine so slow or loaded that any time budget runs out at once.
function withSlowClock(ms, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let t = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => t += ms}});
  try { return fn(); } finally { Object.defineProperty(globalThis, "performance", saved); }
}

test("pair budgets count work, not time: a slow clock still nests the crossed bus", () => {
  const {s} = crossedBusSession();
  const r = withSlowClock(50, () => s.move([6, 2.8]));
  assert.equal(r.status, "pushed");
  assert.equal(r.pushed.length, 4);
  s.cancel();
});

test("a pair move that runs out of work stops short of the cursor", () => {
  for (const [moveBudgetMs, status] of [[undefined, "pushed"], [1e-9, "blocked"]]) {
    const board = crossedBusSession().board;
    const s = DP.begin(board, new Map(), {pair:{name:"D", positive:"D_P", negative:"D_N"}, layer:"Top", start:[5.7, -2], gap:GAP, width:W, mode:"push", rules:{clearance:.2}, moveBudgetMs});
    assert.equal(s.move([6, 2.8]).status, status, "move budget " + moveBudgetMs);
    s.cancel();
  }
});

// Runs fn as in a browser, where the interactive entry points arm the router's real-time backstop, with a backstop
// clock that reads a whole cap later at every call.
function withCap(fn) {
  const cap = R.core.cap, saved = {browser:cap.browser, now:cap.now};
  let t = 0;
  cap.browser = true; cap.now = () => t += R.core.CAPS.move;
  try { return fn(); } finally { Object.assign(cap, saved); }
}

test("the real-time backstop stops an interactive pair move and says so; a headless one ignores it", () => {
  const go = (o, capped) => {
    const board = crossedBusSession().board;
    const s = DP.begin(board, new Map(), {pair:{name:"D", positive:"D_P", negative:"D_N"}, layer:"Top", start:[5.7, -2], gap:GAP, width:W, mode:"push", rules:{clearance:.2}, ...o});
    const said = r => r.timeout ? "timeout: " + r.statusText.split(":")[0] : r.status;
    try { return capped ? withCap(() => said(s.move([6, 2.8]))) : said(s.move([6, 2.8])); } finally { s.cancel(); }
  };
  const trips = R.core.cap.trips;
  assert.equal(go({interactive:true}, true), "timeout: Stopped at the time limit (200 ms)");
  assert.equal(R.core.cap.trips, trips + 1);
  assert.equal(go({}, true), "pushed");
  assert.equal(go({interactive:true}, false), "pushed");
  assert.equal(R.core.cap.trips, trips + 1);
});

test("push: a crossed bus rolls back when the deadline expires mid-shove", () => {
  const {board, s} = crossedBusSession();
  const before = JSON.stringify(board.items);
  const scene = s.world.scene, set = scene.set;
  let writes = 0;
  scene.set = (owner, geometry) => {
    set(owner, geometry);
    writes++;
    if (writes === 1) spendWork(s.world, 5);
  };
  let r;
  try {
    r = s.move([6, 2.8]);
  } finally {
    scene.set = set;
  }

  assert.equal(writes, 1, "one tentative shove precedes deadline expiry");
  assert.equal(r.status, "blocked");
  assert.equal(r.pushed.length, 0);
  assert.equal(scene.mods.size, 0);
  assert.equal(s.world.n, s.world.nPersist);
  assert.ok(s.world.dead.subarray(0, s.world.nPersist).every(flags => flags === 0), "original copper is active again");
  assert.equal(JSON.stringify(board.items), before);
  assert.equal(r.preview.length, 2);
  assert.ok(Math.abs(r.pairGap - GAP) < 1e-6);
  const traces = r.preview.map(p => ({kind:"track", points:p.points, width:W, net:p.net}));
  assert.ok(audit([...board.items.filter(i => i.kind === "track"), ...traces], .2) >= -1e-6);
});

test("a layer change drops a via for each net and the pair continues coupled", () => {
  const board = pads([{id:"ep2", kind:"pad", x:20, y:-.5, w:.6, h:.6, drill:.3, shape:"round", layer:"Multi", net:"USB_P"},
    {id:"en2", kind:"pad", x:20, y:.5, w:.6, h:.6, drill:.3, shape:"round", layer:"Multi", net:"USB_N"}]);
  const s = open(board);
  s.move([6, 0]); assert.ok(s.click().anchored);
  const sw = s.switchLayer("Bottom", {diameter:.5, drill:.25});
  assert.ok(sw.ok, sw.message);
  const r = s.move([20, -.5]);
  assert.ok(r.reached);
  assert.equal(r.vias.length, 2);
  assert.deepEqual(r.vias.map(v => v.net).sort(), ["USB_N", "USB_P"]);
  assert.ok(Math.hypot(r.vias[0].x - r.vias[1].x, r.vias[0].y - r.vias[1].y) >= .5 + .2 - 1e-9, "via pitch clears");
  assert.deepEqual(r.preview.map(p => p.layer), ["Top", "Top", "Bottom", "Bottom"]);
  for (const p of r.preview) {
    const v = r.vias.find(x => x.net === p.net);
    const ends = [p.points[0], p.points.at(-1)];
    assert.ok(ends.some(e => Math.hypot(e[0] - v.x, e[1] - v.y) < 1e-9), "each trace lands on its own via");
  }
  s.click();
  const plan = s.commit();
  assert.equal(plan.add.filter(i => i.kind === "via").length, 2);
  assert.equal(plan.add.filter(i => i.kind === "track").length, 4);
});

test("back retracts and the pair session is fast", () => {
  const board = pads();
  const s = open(board);
  s.move([5, 0]); s.click(); s.move([9, 4]); s.click();
  assert.ok(s.back());
  const r = s.move([9, 4]);
  assert.equal(r.status, "ok");
  const c = R.core.clock();
  for (let i = 0; i < 200; i++) s.move([9 + i * .05, 4 + (i % 7) * .1]);
  const per = (R.core.clock() - c) / 200;
  console.log("  diff pair move: " + per.toFixed(3) + " ms of work on average");
  // Work is counted, not timed: a band of 1.5x either side of the measured 0.014 ms fails when the clock stops counting too.
  assert.ok(per > .014 / 1.5 && per < .014 * 1.5, "measured 0.014");
});

// Exact P/N edge gap over every committed track of the pair.
function pairGapOf(plan, P, N) {
  const A = plan.add.filter(i => i.kind === "track" && i.net === P), B = plan.add.filter(i => i.kind === "track" && i.net === N);
  let m = Infinity;
  for (const a of A) for (const b of B) if (a.layer === b.layer) for (let i = 1; i < a.points.length; i++) for (let j = 1; j < b.points.length; j++)
    m = Math.min(m, segSeg(a.points[i - 1], a.points[i], b.points[j - 1], b.points[j]) - (a.width + b.width) / 2);
  return m;
}

test("regression: a short last segment never folds P onto N (review #1)", () => {
  const board = {kind:"pcb", items:[{id:"sp", kind:"pad", x:1, y:1, w:.5, h:.5, shape:"round", layer:"Top", net:"D_P"}, {id:"sn", kind:"pad", x:1, y:2, w:.5, h:.5, shape:"round", layer:"Top", net:"D_N"}], outline:[[0, 0], [20, 0], [20, 20], [0, 20]]};
  for (const [corner, p] of [["90", [11.286, 1.49]], ["90", [8, 1.45]], ["45", [11.286, 1.49]], ["45", [8, 1.6]]]) {
    const s = DP.begin(board, new Map(), {net:"D_P", layer:"Top", start:[1, 1], corner, gap:.2, width:.2, rules:{clearance:.2}});
    const r = s.move(p);
    const P = r.preview.filter(t => t.net === "D_P"), N = r.preview.filter(t => t.net === "D_N");
    let m = Infinity; for (const a of P) for (const b of N) m = Math.min(m, polyGap(a.points, b.points) - .2);
    assert.ok(m >= .2 - 1e-6 || r.status === "violation", corner + " " + p + ": gap " + m + " status " + r.status);
    s.click();
    assert.ok(pairGapOf(s.commit(), "D_P", "D_N") >= .2 - 1e-5);
  }
});

test("regression: a pair cannot cross or crowd its own anchored section (review #2)", () => {
  const s = open(pads());
  for (const p of [[10, 0], [10, 6], [5, 6], [5, -4]]) { s.move(p); s.click(); }
  assert.ok(pairGapOf(s.commit(), "USB_P", "USB_N") >= GAP - 1e-5);
});

test("regression fuzz: 150 random sessions, 3 clicks each, commit 0 P/N gap violations", () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let bad = 0, worst = Infinity;
  for (let trial = 0; trial < 150; trial++) {
    const items = [{id:"sp", kind:"pad", x:1, y:1, w:.5, h:.5, shape:"round", layer:"Top", net:"D_P"}, {id:"sn", kind:"pad", x:1, y:2, w:.5, h:.5, shape:"round", layer:"Top", net:"D_N"}];
    for (let k = 0; k < 25; k++) {
      const x = 4 + rnd() * 14, y = 2 + rnd() * 16;
      if (rnd() < .5) { const w = .4 + rnd(); items.push({id:"o" + k, kind:"pad", x, y, w, h:w, shape:"round", layer:"Top", net:"N" + k}); }
      else items.push({id:"t" + k, kind:"track", points:[[x, y], [x + (rnd() - .5) * 6, y + (rnd() - .5) * 6]], width:.2 + rnd() * .3, layer:"Top", net:"N" + k});
    }
    const board = {kind:"pcb", items, outline:[[0, 0], [20, 0], [20, 20], [0, 20]]};
    const mode = ["walkaround", "push", "hug", "stop"][trial % 4], corner = ["45", "90", "any", "45arc"][(trial >> 2) % 4];
    const s = DP.begin(board, new Map(), {net:"D_P", layer:"Top", start:[1, 1], mode, corner, gap:.2, width:.2, rules:{clearance:.2}});
    for (let c = 0; c < 3; c++) { s.move([1 + rnd() * 18, 1 + rnd() * 18]); s.click(); }
    const g = pairGapOf(s.commit(), "D_P", "D_N");
    worst = Math.min(worst, g);
    if (g < .2 - 1e-4) bad++;
  }
  assert.equal(bad, 0, "worst P/N edge gap " + worst);
});

test("diff-pair sessions cycle width and via presets and drop via pairs (keys 2/3/4)", () => {
  const board = pads();
  const s = open(board);
  assert.equal(typeof s.addVia, "function"); assert.equal(typeof s.nextWidth, "function"); assert.equal(typeof s.nextVia, "function");
  const w0 = s.state.width, w1 = s.nextWidth(1);
  assert.ok(w1 !== w0 && w1 > 0); s.nextWidth(-1);
  assert.equal(s.state.width, w0);
  assert.ok(s.nextVia(1).diameter > 0);
  s.move([6, 0]); s.click();
  const v = s.addVia({diameter:.5, drill:.25});
  assert.ok(v.ok, v.message); assert.equal(s.state.layer, "Bottom");
});

const slot = s => pads([
  {id:"w1", kind:"track", points:[[8, -8], [8, -s]], width:.25, layer:"Top", net:"GND"},
  {id:"w2", kind:"track", points:[[8, s], [8, 11]], width:.25, layer:"Top", net:"GND"}]);
const traceItems = r => r.preview.map(p => ({kind:"track", points:p.points, width:p.width, net:p.net, layer:p.layer}));

test("auto-shrink necks the pair down through a constriction only as far as needed, then restores it", () => {
  const board = slot(.55);
  const s = open(board, {minWidth:.1, minGap:.1});
  const r = s.move([14, 0]);
  assert.equal(r.status, "ok", JSON.stringify(r.notes));
  assert.ok(Math.hypot(r.centre[0].at(-1)[0] - 14, r.centre[0].at(-1)[1]) < 1e-6, "goes straight through the slot");
  assert.ok(r.shrink.active && r.shrink.zones === 1, JSON.stringify(r.shrink));
  assert.ok(r.shrink.width >= .1 - 1e-9 && r.shrink.width < .2 && r.shrink.gap < .2, "shrinks toward the minimums");
  assert.ok(r.shrink.width > .1 + 1e-3, "but no further than needed: " + r.shrink.width);
  assert.match(r.shrink.text, /Auto-shrink/);
  assert.ok(r.necks.length === 1 && r.necks[0].points.length >= 2);
  const widths = new Set(r.preview.map(p => p.width));
  assert.ok(widths.has(.2) && [...widths].some(w => w < .2), "full width either side, narrow in the slot");
  for (const net of ["USB_P", "USB_N"]) assert.ok(audit([...board.items, ...traceItems(r).filter(t => t.net === net)], .2) >= -1e-6, "clearance to the board holds");
  assert.ok(r.pairGap >= r.shrink.gap - 1e-6);
  // The end of the route is back at full size and gap.
  const lastP = r.preview.filter(p => p.net === "USB_P").at(-1);
  assert.equal(lastP.width, .2);
  s.click();
  const plan = s.commit();
  assert.ok(plan.add.filter(t => t.net === "USB_P").length >= 3, "full / taper / neck / taper / full pieces");
  // Toggle off: the full-size pair cannot pass.
  const off = open(board, {minWidth:.1, minGap:.1, autoShrink:false});
  const r2 = off.move([14, 0]);
  assert.ok(!r2.shrink.active);
  assert.ok(r2.status !== "ok" || Math.hypot(r2.centre[0].at(-1)[0] - 14, r2.centre[0].at(-1)[1]) > 1e-6 || r2.centre[0].length > 3);
  assert.equal(off.toggleAutoShrink(), true);
});

test("transitions: mitered and rounded tapers between sizes", () => {
  const centre = [[0, 0], [10, 0]], base = {width:.2, gap:.2}, zones = [{s0:4, s1:6, width:.1, gap:.1}];
  const m = DP.sizeProfile(centre, base, zones, "mitered", 3), rd = DP.sizeProfile(centre, base, zones, "rounded", 3);
  // 45° ramp: the half-pitch changes by 0.1 over 0.1 mm, outside the zone.
  const at = (p, x) => { const i = p.pts.findIndex(q => Math.abs(q[0] - x) < 1e-9); return i < 0 ? null : {d:p.d[i], w:p.w[i]}; };
  assert.ok(Math.abs(at(m, 4).w - .1) < 1e-9 && Math.abs(at(m, 6).w - .1) < 1e-9 && Math.abs(at(m, 3.9).w - .2) < 1e-9);
  assert.ok(m.w.some(w => w > .1 && w < .2), "intermediate widths in the taper");
  assert.ok(rd.pts.length > m.pts.length, "rounded transitions are sampled more finely");
  const mono = p => { for (let i = 1; i < p.pts.length; i++) if (p.pts[i][0] <= 4 && p.d[i] > p.d[i - 1] + 1e-12) return false; return true; };
  assert.ok(mono(m) && mono(rd), "the taper narrows monotonically into the neck");
  const step = DP.sizeProfile(centre, base, zones, "step", 3);
  assert.ok(step.pts.length <= m.pts.length);
});

test("retrace re-gaps a routed pair with ramps from the unchanged breakouts", () => {
  const board = pads();
  const s = open(board);
  s.move([22, 7.5]); s.click();
  R.apply(board, s.commit());
  R.invalidate(board);
  const ids = board.items.filter(i => i.kind === "track").map(i => i.id);
  for (const [mode, gap, pitch] of [["custom", .3, .5], ["preferred", null, .4]]) {
    const plan = DP.retrace(board, new Map(), {pair:"USB", ids, gapMode:mode, gap, rules:{clearance:.2}});
    assert.ok(plan.ok, mode + JSON.stringify(plan.failed)); assert.ok(plan.runs >= 1, "runs " + plan.runs);
    const b2 = JSON.parse(JSON.stringify(board)); R.apply(b2, plan);
    const T = b2.items.filter(i => i.kind === "track"), P = T.find(t => t.net === "USB_P"), N = T.find(t => t.net === "USB_N");
    // Ends stay on the pads; the middle of the longest coupled segment sits at the new pitch.
    assert.deepEqual(P.points[0], [0, -.5]); assert.deepEqual(N.points[0], [0, .5]);
    let best = null; for (let i = 1; i < P.points.length; i++) { const l = Math.hypot(P.points[i][0] - P.points[i - 1][0], P.points[i][1] - P.points[i - 1][1]); if (!best || l > best.l) best = {l, m:[(P.points[i][0] + P.points[i - 1][0]) / 2, (P.points[i][1] + P.points[i - 1][1]) / 2]}; }
    assert.ok(Math.abs(vertexGaps([best.m], N.points)[0] - pitch) < 1e-4, mode + " pitch " + vertexGaps([best.m], N.points)[0]);
    assert.ok(polyGap(P.points, N.points) - W >= .2 - 1e-5, mode + " never below the old gap");
    assert.ok(audit([...b2.items.filter(i => i.kind === "pad"), ...T], .2) >= -1e-5);
  }
  // A gap that collides with an obstacle is refused unless forced.
  const blocked = pads([{id:"v", kind:"via", x:15, y:9.6, diameter:.6, drill:.3, layer:"Multi", net:"GND"}]);
  blocked.items.push(...board.items.filter(i => i.kind === "track"));
  const bad = DP.retrace(blocked, new Map(), {pair:"USB", gapMode:"custom", gap:3, rules:{clearance:.2}});
  assert.ok(!bad.ok && bad.failed.length && !bad.modify.length);
});

test("gloss tapers width steps and smooths lateral jogs", () => {
  const board = {kind:"pcb", items:[
    {id:"a", kind:"track", points:[[0, 0], [5, 0]], width:.3, layer:"Top", net:"USB_P"},
    {id:"b", kind:"track", points:[[5, 0], [10, 0]], width:.15, layer:"Top", net:"USB_P"},
    {id:"j", kind:"track", points:[[0, 3], [4, 3], [4, 3.4], [10, 3.4]], width:.15, layer:"Top", net:"USB_N"}]};
  const plan = DP.gloss(board, new Map(), {pair:"USB", rules:{clearance:.2}});
  const a = plan.modify.find(m => m.id === "a"), tapers = plan.add.filter(t => t.net === "USB_P");
  assert.ok(a && a.points.at(-1)[0] < 5, "the wide track stops short of the junction");
  assert.equal(tapers.length, 3);
  assert.ok(tapers.every(t => t.width < .3 && t.width > .15));
  assert.ok(Math.abs(tapers.at(-1).points[1][0] - 5) < 1e-6, "the taper ends at the junction");
  const j = plan.modify.find(m => m.id === "j").points;
  for (let i = 1; i < j.length; i++) { const dx = Math.abs(j[i][0] - j[i - 1][0]), dy = Math.abs(j[i][1] - j[i - 1][1]); assert.ok(dy < 1e-9 || Math.abs(dx - dy) < 1e-6, "45° jog"); }
  const round = DP.gloss(board, new Map(), {pair:"USB", transition:"rounded", rules:{clearance:.2}});
  assert.ok(round.modify.find(m => m.id === "j").points.length > j.length);
});

test("impedance-profile rule values (min/preferred/max per layer) bound auto-shrink and width presets", () => {
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {types:{diffPairsRouting:{}, clearance:{}}, resolver:() => (t, ctx) => t === "diffPairsRouting" ? {widthMin:.12, widthPreferred:.2, widthMax:.24, gapMin:.11, gapPreferred:.2, gapMax:.3, impedance:{profile:"z90"}} : t === "clearance" ? {gap:.2} : null};
  try {
    const board = slot(.55);
    const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5]});
    assert.equal(s.state.width, .2); assert.equal(s.state.gap, .2);
    assert.equal(s.state.minWidth, .12); assert.equal(s.state.minGap, .11);
    const r = s.move([14, 0]);
    assert.ok(r.shrink.active && r.shrink.width >= .12 - 1e-9 && r.shrink.gap >= .11 - 1e-9, JSON.stringify(r.shrink));
    assert.ok(s.presets().widths.every(w => w >= .12 - 1e-9 && w <= .24 + 1e-9), JSON.stringify(s.presets().widths));
  } finally { globalThis.WaffleRules = saved; }
});

test("staggered HDI diff-pair switchLayer resolves staggered microvias, bridge tracks, back/undo, and full DRC", () => {
  for (const m of ["parts", "pcb-appearance", "stackup", "viastack", "component-classes", "query", "rules", "connectivity", "hdi"]) {
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  }
  const p = Waffle.project("DPHDI", WaffleParts.catalogue), board = p.documents.find(d => d.kind === "pcb");
  board.outline = [[0, -10], [40, -10], [40, 20], [0, 20]];
  const stack = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of stack.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  board.stackup = {version: 1, layers: stack.layers, drillPairs: []};
  WaffleHDI.apply(board, new Map(), {config: {top: 2, bottom: 2, stacking: "staggered", microvia: {diameter: .25, drill: .1, ipc4761: "VII"}}}, p);
  board.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
  board.items.push(
    {id: "pp", kind: "pad", x: 5, y: 4.6, w: .4, h: .4, shape: "round", layer: "Top", net: "USB_P"},
    {id: "pn", kind: "pad", x: 5, y: 5.4, w: .4, h: .4, shape: "round", layer: "Top", net: "USB_N"},
    {id: "ep", kind: "pad", x: 25, y: 4.6, w: .4, h: .4, shape: "round", layer: "Inner 2", net: "USB_P"},
    {id: "en", kind: "pad", x: 25, y: 5.4, w: .4, h: .4, shape: "round", layer: "Inner 2", net: "USB_N"}
  );
  const s = DP.begin(board, new Map(), {net: "USB_P", layer: "Top", start: [5, 4.6], gap: .2, width: .15, project: p});
  s.move([12, 5]); assert.ok(s.click().anchored);
  const sw = s.switchLayer("Inner 2");
  assert.ok(sw.ok, sw.message);
  // Undo removes all staggered vias and Inner 1 bridge legs cleanly.
  assert.equal(s.back(), true);
  assert.equal(s.state.layer, "Top");
  assert.equal(s.move([12, 5]).vias.length, 0);

  assert.ok(s.switchLayer("Inner 2").ok);
  const pre = s.move([20, 5]);
  assert.equal(pre.vias.length, 4, "preview expands both staggered microvia chains");
  assert.ok(pre.preview.some(t => t.layer === "Inner 1"), "preview includes Inner 1 bridge tracks");
  const fin = s.move([25, 4.6]);
  assert.ok(fin.reached, "reaches Inner 2 destination pads");
  s.click();
  const plan = s.commit();
  const vias = plan.add.filter(i => i.kind === "via");
  const bridges = plan.add.filter(i => i.kind === "track" && i.layer === "Inner 1");
  assert.equal(vias.length, 4);
  assert.equal(bridges.length, 2);
  assert.ok(vias.every(v => v.microvia && v.diameter === .25 && v.drill === .1 && v.ipc4761 === "VII"));
  for (const net of ["USB_P", "USB_N"]) {
    const nv = vias.filter(v => v.net === net);
    assert.deepEqual(nv.map(v => v.fromLayer + "-" + v.toLayer), ["Top-Inner 1", "Inner 1-Inner 2"]);
    assert.ok(Math.hypot(nv[1].x - nv[0].x, nv[1].y - nv[0].y) >= 0.354 - 1e-6);
  }
  const after = {...board, items: [...board.items, ...plan.add]};
  const drc = WaffleRules.drc(after, new Map(), WaffleRules.effective(after, p), {project: p, types: ["layerPairs", "hdiVias", "holeToHole", "clearance", "viaStyle", "annularRing", "diffPairsRouting"]});
  assert.deepEqual(drc.violations, [], JSON.stringify(drc.violations));
  const conn = WaffleConnectivity.inspect(after, new Map());
  assert.equal(conn.airwires.length, 0); assert.equal(conn.shorts.length, 0);

  // Joint symmetric stagger: an obstacle pad near P's +x stagger site causes BOTH P and N to step in the same clear direction (zero skew).
  const bObs = {...board, items: [
    ...board.items,
    {id: "obs-p", kind: "pad", x: 12.6, y: 4.7, w: .35, h: .35, shape: "round", layer: "Inner 2", net: "OTHER"}
  ]};
  const sObs = DP.begin(bObs, new Map(), {net: "USB_P", layer: "Top", start: [5, 4.6], gap: .2, width: .15, project: p});
  sObs.move([12, 5]); assert.ok(sObs.click().anchored);
  const swObs = sObs.switchLayer("Inner 2");
  assert.ok(swObs.ok, "joint stagger finds symmetric clear direction: " + swObs.message);
  const obsPlan = sObs.commit();
  const obsVias = obsPlan.add.filter(i => i.kind === "via");
  const pv = obsVias.filter(v => v.net === "USB_P"), nv = obsVias.filter(v => v.net === "USB_N");
  assert.equal(pv.length, 2); assert.equal(nv.length, 2);
  const dpVec = [pv[1].x - pv[0].x, pv[1].y - pv[0].y], dnVec = [nv[1].x - nv[0].x, nv[1].y - nv[0].y];
  assert.ok(Math.hypot(dpVec[0] - dnVec[0], dpVec[1] - dnVec[1]) < 1e-4, "P and N stagger symmetrically in the same direction: " + JSON.stringify([dpVec, dnVec]));
  const obsAfter = {...bObs, items: [...bObs.items, ...obsPlan.add]};
  const obsDrc = WaffleRules.drc(obsAfter, new Map(), WaffleRules.effective(obsAfter, p), {project: p, types: ["layerPairs", "hdiVias", "holeToHole", "clearance"]});
  assert.deepEqual(obsDrc.violations, [], JSON.stringify(obsDrc.violations));

  // 45-degree diff-pair layer switch on empty non-HDI and staggered HDI boards (round6 quantization vs clearance)
  // AND staggered bridge tracks inherit diff-pair width (widthOverride: true) instead of single-ended width.
  {
    const set = Waffle.clone(WaffleRules.effective(board, p));
    const dpRule = set.list.find(r => r.type === "diffPairsRouting");
    if (dpRule) { dpRule.widthMin = 0.1; dpRule.widthPreferred = 0.12; dpRule.widthMax = 0.15; }
    WaffleRules.store(board, p, set);
    const s45 = DP.begin(board, new Map(), {net: "USB_P", layer: "Top", start: [5, 4.6], gap: .2, width: .12, project: p});
    s45.move([10, 5]); assert.ok(s45.click().anchored);
    s45.move([15, 10]); assert.ok(s45.click().anchored);
    const sw45 = s45.switchLayer("Inner 2");
    assert.ok(sw45.ok, "45-deg staggered HDI diff-pair switchLayer succeeds: " + sw45.message);
    const p45 = s45.commit();
    const b45 = p45.add.filter(i => i.kind === "track" && i.layer === "Inner 1");
    assert.equal(b45.length, 2);
    assert.ok(b45.every(t => Math.abs(t.width - 0.12) < 1e-6), "bridge tracks use diff-pair width 0.12: " + JSON.stringify(b45.map(t => t.width)));
    const a45 = {...board, items: [...board.items, ...p45.add]};
    const d45 = WaffleRules.drc(a45, new Map(), WaffleRules.effective(a45, p), {project: p, types: ["diffPairsRouting", "holeToHole", "clearance", "hdiVias"]});
    assert.deepEqual(d45.violations, [], "45-deg HDI diff-pair DRC clean: " + JSON.stringify(d45.violations));

    const pPlain = Waffle.project("DP45Plain", WaffleParts.catalogue), bPlain = pPlain.documents.find(d => d.kind === "pcb");
    bPlain.outline = [[0, -10], [40, -10], [40, 30], [0, 30]];
    bPlain.diffPairs = [{name: "D", positive: "D_P", negative: "D_N"}];
    bPlain.items.push(
      {id: "pp", kind: "pad", x: 5, y: 4.6, w: .4, h: .4, shape: "round", layer: "Top", net: "D_P"},
      {id: "pn", kind: "pad", x: 5, y: 5.4, w: .4, h: .4, shape: "round", layer: "Top", net: "D_N"}
    );
    const sp = DP.begin(bPlain, new Map(), {net: "D_P", layer: "Top", start: [5, 4.6], gap: .15, width: .15, clearance: .15, via: {diameter: .6, drill: .3}, project: pPlain});
    sp.move([10, 5]); assert.ok(sp.click().anchored);
    sp.move([15, 10]); assert.ok(sp.click().anchored);
    const swp = sp.switchLayer("Bottom");
    assert.ok(swp.ok, "45-deg non-HDI diff-pair switchLayer succeeds: " + swp.message);

    // Single-microvia Top -> Inner 1 switch with mechanical via style (0.6/0.3) uses span.extra (0.25/0.1) in spansClear & viaP.
    const sMicro1 = DP.begin(board, new Map(), {net: "USB_P", layer: "Top", start: [5, 4.6], gap: .2, width: .12, viaStyle: {diameter: .6, drill: .3}, project: p});
    sMicro1.move([12, 5]); assert.ok(sMicro1.click().anchored);
    const swM1 = sMicro1.switchLayer("Inner 1");
    assert.ok(swM1.ok, "single-microvia Top -> Inner 1 switch succeeds with mechanical viaStyle: " + swM1.message);

    // Stacked HDI diff-pair switchLayer with minStagger > via pitch does not falsely enforce same-net minStagger between P and N.
    const pStack = Waffle.project("DPStackMinStag", WaffleParts.catalogue), bStack = pStack.documents.find(d => d.kind === "pcb");
    bStack.outline = [[0, -10], [40, -10], [40, 30], [0, 30]];
    bStack.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Plane", "Plane", "Signal", "Signal", "Signal"]);
    bStack.hdi = {...Waffle.clone(board.hdi), stacking: "stacked"};
    bStack.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
    bStack.items.push(
      {id: "pp", kind: "pad", x: 5, y: 4.6, w: .4, h: .4, shape: "round", layer: "Top", net: "USB_P"},
      {id: "pn", kind: "pad", x: 5, y: 5.4, w: .4, h: .4, shape: "round", layer: "Top", net: "USB_N"}
    );
    const setSt = Waffle.clone(WaffleRules.effective(board, p));
    setSt.list = setSt.list.filter(r => r.type !== "hdiVias");
    setSt.list.push({id: "hv-st", name: "HDI", type: "hdiVias", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), minStagger: 0.5, maxStacked: 2});
    const clrSt = setSt.list.find(r => r.type === "clearance"); if (clrSt) clrSt.gap = 0.1;
    const h2hSt = setSt.list.find(r => r.type === "holeToHole"); if (h2hSt) h2hSt.gap = 0.254;
    WaffleRules.store(bStack, pStack, setSt);
    const sSt = DP.begin(bStack, new Map(), {net: "USB_P", layer: "Top", start: [5, 4.6], gap: .2, width: .12, project: pStack});
    sSt.move([12, 5]); assert.ok(sSt.click().anchored);
    const swSt = sSt.switchLayer("Inner 2");
    assert.ok(swSt.ok, "stacked HDI diff-pair switchLayer succeeds when minStagger > via pitch: " + swSt.message);
  }
});

test("outer bend miter clearance: 90° and 45° outer miters never falsely report ok or commit violations", () => {
  // Centreline bends 90° at (10, 0) heading down to (10, 8): outer trace miter protrudes by d*(√2-1) ≈ 0.0828 mm
  // in the (+1, -1)/√2 direction from (10, 0). Place a round pad of radius 0.25 just past hw+clr (0.3+0.2+0.25=0.75)
  // at distance 0.77 along (+1,-1)/√2 so the centreline clears by 0.02 mm but the 90° outer miter would clip by ~0.06 mm.
  const k90 = .77 / Math.SQRT2;
  const board90 = pads([{id:"m90", kind:"pad", x:10 + k90, y:-k90, w:.5, h:.5, shape:"round", layer:"Top", net:"GND"}]);
  for (const mode of ["walkaround", "stop"]) {
    const s = open(board90, {corner:"90", mode, autoShrink:false});
    const r = s.move([10, 8]);
    if (r.status === "ok") {
      const traces = r.preview.map(p => ({kind:"track", points:p.points, width:p.width, net:p.net}));
      assert.ok(audit([...board90.items, ...traces], .2) >= -1e-6, "90° " + mode + " clearance holds");
    } else {
      assert.ok(r.status === "blocked" || r.status === "violation", "90° " + mode + " status: " + r.status);
    }
    s.click();
    const plan = s.commit();
    assert.ok(audit([...board90.items, ...plan.add], .2) >= -1e-6, "90° " + mode + " committed route is clean");
  }
  // 45° bend at (6, 0) turning down-right toward (12, 6): bisector points at angle -67.5° (cos=0.3827, sin=-0.9239).
  // Outer miter protrudes by d*(sec(22.5°)-1) ≈ 0.0165 mm. Place obstacle at distance 0.755 (0.005 mm past centreline hw+clr+r).
  const a45 = -Math.PI * 3 / 8;
  const board45 = pads([{id:"m45", kind:"pad", x:6 + .755 * Math.cos(a45), y:.755 * Math.sin(a45), w:.5, h:.5, shape:"round", layer:"Top", net:"GND"}]);
  const s45 = open(board45, {corner:"45", mode:"walkaround", autoShrink:false});
  const r45 = s45.move([12, 6]);
  if (r45.status === "ok") {
    assert.ok(audit([...board45.items, ...traceItems(r45)], .2) >= -1e-6, "45° walkaround clearance holds");
  }
  s45.click();
  assert.ok(audit([...board45.items, ...s45.commit().add], .2) >= -1e-6, "45° committed route is clean");
  // Push mode: a movable via clipped only by the 90° outer miter is shoved out of the way.
  const boardPush = pads([{id:"mv", kind:"via", x:10 + k90, y:-k90, diameter:.5, drill:.25, layer:"Multi", net:"GND"}]);
  const sPush = open(boardPush, {corner:"90", mode:"push", autoShrink:false});
  const rPush = sPush.move([10, 8]);
  assert.ok(rPush.status === "pushed" || rPush.status === "ok", "push resolves 90° miter: " + rPush.status);
  const moved = new Map(rPush.pushed.map(p => [p.id, p]));
  const items = boardPush.items.map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i);
  assert.ok(audit([...items, ...traceItems(rPush)], .2) >= -1e-6, "pushed 90° miter clearance holds");
});

test("start-breakout stub clearance is checked and handled cleanly in walkaround and push", () => {
  // Start pads at (0, ±0.5), w=0.6 (ext=0.3); br.b=0.3, stub runs from x=0.3 to x=0.8.
  // Place an immovable obstacle right on the stub [0.3, 0.8] at (0.65, 0) offset slightly above y=-0.45.
  const board = pads([{id:"blk", kind:"pad", x:.7, y:-.2, w:.4, h:.4, shape:"round", layer:"Top", net:"GND"}]);
  const s = open(board, {mode:"walkaround", autoShrink:false});
  const r = s.move([10, 4]);
  assert.notEqual(r.status, "ok", "blocked stub cannot silently claim ok while colliding");
  s.click();
  assert.ok(audit([...board.items, ...s.commit().add], .2) >= -1e-6, "walkaround never commits stub collision");
  // Movable track blocking the stub in push mode gets pushed cleanly.
  const boardMov = pads([{id:"mt", kind:"track", points:[[.7, -5], [.7, 5]], width:.2, layer:"Top", net:"VCC"}]);
  const sp = open(boardMov, {mode:"push", autoShrink:false});
  const rp = sp.move([10, 0]);
  assert.equal(rp.status, "pushed");
  assert.ok(rp.pushed.some(p => p.id === "mt"), "stub obstacle is pushed");
  const moved = new Map(rp.pushed.map(p => [p.id, p]));
  const items = boardMov.items.map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i);
  assert.ok(audit([...items, ...traceItems(rp)], .2) >= -1e-6, "pushed stub clearance holds");
});

test("switchLayer: allowsLayer, per-layer diffPair rules & presets, and clean rollback on failure", () => {
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {
    types:{diffPairsRouting:{}, clearance:{}, routingLayers:{}},
    resolver:() => (t, ctx) => {
      if (t === "routingLayers") return ctx.net === "USB_N" ? {excluded:["Inner 1"]} : null;
      if (t === "diffPairsRouting") return ctx.layer === "Bottom"
        ? {widthMin:.12, widthPreferred:.16, widthMax:.22, gapMin:.12, gapPreferred:.18, gapMax:.25, maxUncoupled:3}
        : {widthMin:.15, widthPreferred:.25, widthMax:.35, gapMin:.15, gapPreferred:.22, gapMax:.35, maxUncoupled:2};
      if (t === "clearance") return {gap:.2};
      return null;
    }
  };
  try {
    const board = pads([{id:"blkB", kind:"pad", x:6, y:0, w:2.2, h:2.2, shape:"round", layer:"Bottom", net:"GND"}]);
    const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5]});
    assert.equal(s.state.width, .25); assert.equal(s.state.gap, .22);
    // 1. Disallowed layer (Inner 1 excluded for USB_N) is rejected cleanly.
    s.move([12, 0]); s.click();
    const denied = s.switchLayer("Inner 1", {diameter:.5, drill:.25});
    assert.ok(!denied.ok && /not allowed/i.test(denied.message), JSON.stringify(denied));
    assert.equal(s.state.layer, "Top");
    // 2. Failed switchLayer (blocked on Bottom at x=6) rolls back completely without leaking an anchor.
    s.back();
    assert.equal(s.state.anchors, 0);
    s.move([6, 0]);
    const failSw = s.switchLayer("Bottom", {diameter:.5, drill:.25});
    assert.ok(!failSw.ok, "blocked on Bottom");
    assert.equal(s.state.anchors, 0, "failed switchLayer must not leak an anchor");
    assert.equal(s.state.layer, "Top");
    // 3. Valid switchLayer to Bottom re-queries per-layer diffPair rules & presets.
    s.move([12, 0]);
    const okSw = s.switchLayer("Bottom", {diameter:.5, drill:.25});
    assert.ok(okSw.ok, okSw.message);
    assert.equal(s.state.layer, "Bottom");
    assert.equal(s.state.width, .16); assert.equal(s.state.gap, .18);
    assert.equal(s.state.minWidth, .12); assert.equal(s.state.minGap, .12);
    assert.equal(s.presets().preferredWidth, .16);
    assert.ok(s.presets().widths.every(w => w >= .12 - 1e-9 && w <= .22 + 1e-9));
    // 4. back() restores Top layer's width and gap.
    assert.ok(s.back());
    assert.equal(s.state.layer, "Top");
    assert.equal(s.state.width, .25); assert.equal(s.state.gap, .22);
  } finally { globalThis.WaffleRules = saved; }
});

test("switchLayer: typed via-via pitch, own-via protection, and HDI span.parts & span.extra", () => {
  // 1. Own-via protection: switching back right on top of our own vias is rejected.
  const board = pads();
  const s = open(board);
  s.move([8, 0]); s.click();
  assert.ok(s.switchLayer("Bottom", {diameter:.6, drill:.3}).ok);
  s.move([8.3, 0]);
  const dup = s.switchLayer("Top", {diameter:.6, drill:.3});
  assert.ok(!dup.ok, "duplicate stacked vias on same spot must be rejected");
  assert.equal(s.state.layer, "Bottom", "state rolled back cleanly");
  // 2. Spanned-layer clearance: if an inner layer has a larger P/N clearance (0.45 mm), pitch respects it.
  const board4 = pads([{id:"in1", kind:"track", points:[[-2, -7], [-1, -7]], width:.2, layer:"Inner 1", net:"GND"}]);
  const s4 = open(board4, {rules:{clearance:(a, b, lay) => lay === "Inner 1" ? .45 : .2}});
  s4.move([8, 0]); s4.click();
  const sw4 = s4.switchLayer("Bottom", {diameter:.6, drill:.3});
  assert.ok(sw4.ok, sw4.message);
  const vdist = Math.hypot(sw4.vias[0][0] - sw4.vias[1][0], sw4.vias[0][1] - sw4.vias[1][1]);
  assert.ok(vdist >= .6 + .45 - 1e-9, "via pitch uses max clearance across spanned layers: " + vdist);
  // 3. HDI stacked span.parts & span.extra: viaClear checks each part and commit emits all parts.
  const savedVS = globalThis.WaffleViaStack;
  globalThis.WaffleViaStack = {
    ...savedVS,
    hdi:{
      ...savedVS?.hdi,
      routeSpan:() => ({
        lo:0, hi:127,
        parts:[
          {fromLayer:"Top", toLayer:"Inner 1", extra:{diameter:.3, drill:.15, microvia:true}},
          {fromLayer:"Inner 1", toLayer:"Bottom", extra:{diameter:.5, drill:.25}}
        ]
      })
    }
  };
  try {
    const hdiRules = (() => {
      const WR = globalThis.WaffleRules;
      if (!WR?.create) return undefined;
      const set = WR.create();
      Object.assign(set.list.find(r => r.type === "viaStyle"), {diameterMin:.2, holeMin:.08});
      const ann = set.list.find(r => r.type === "annularRing"); if (ann) ann.min = .05;
      return WR.normalize(set);
    })();
    const boardHdi = {...pads(), hdi:{preset:"1-N-1"}, ...(hdiRules ? {rules:hdiRules} : {})};
    const sh = open(boardHdi);
    sh.move([8, 0]); sh.click();
    const swh = sh.switchLayer("Bottom", {diameter:.6, drill:.3});
    assert.ok(swh.ok, swh.message);
    const plan = sh.commit();
    const vias = plan.add.filter(i => i.kind === "via");
    assert.equal(vias.length, 4, "2 nets x 2 stacked HDI parts = 4 vias");
    assert.equal(vias.filter(v => v.microvia && v.diameter === .3 && v.fromLayer === "Top" && v.toLayer === "Inner 1").length, 2);
    assert.equal(vias.filter(v => !v.microvia && v.diameter === .5 && v.fromLayer === "Inner 1" && v.toLayer === "Bottom").length, 2);
  } finally { globalThis.WaffleViaStack = savedVS; }
});

test("retrace: N-only selection, N-via clearance protection, arc skipping, and multi-pair ids", () => {
  const board = pads();
  const s = open(board);
  s.move([22, 7.5]); s.click();
  R.apply(board, s.commit());
  R.invalidate(board);
  const tP = board.items.find(i => i.kind === "track" && i.net === "USB_P");
  const tN = board.items.find(i => i.kind === "track" && i.net === "USB_N");
  // 1. Selecting only N-net track ID works.
  const onlyN = DP.retrace(board, new Map(), {ids:[tN.id], gapMode:"custom", gap:.3, rules:{clearance:.2}});
  assert.ok(onlyN.ok && onlyN.runs >= 1 && onlyN.modify.length === 2, JSON.stringify(onlyN));
  // 2. Partner N-net via near P's expanded trace must NOT be exempted by net2.
  const bVia = JSON.parse(JSON.stringify(board));
  bVia.items.push({id:"vn", kind:"via", x:15, y:6.7, diameter:.6, drill:.3, layer:"Multi", net:"USB_N"});
  const hitN = DP.retrace(bVia, new Map(), {pair:"USB", gapMode:"custom", gap:2.2, rules:{clearance:.2}});
  assert.ok(!hitN.ok && hitN.failed.some(f => /vn/.test(f.reason)), "N-net via blocks P retrace: " + JSON.stringify(hitN.failed));
  // 3. Curved (arc) tracks are skipped so stale arc metadata is never corrupted.
  const arcSpec = {kind:"arc", c:[5, 0], r:5, start:180, end:0, ccw:false};
  const arcTrack = {id:"ap", kind:"track", points:[[0, 0], [5, -5], [10, 0]], width:.2, layer:"Top", net:"USB_P", arc:arcSpec};
  assert.ok(globalThis.Waffle.pathArc(arcTrack), "fixture is a valid native arc");
  const bArc = {kind:"pcb", items:[
    arcTrack,
    {id:"an", kind:"track", points:[[0, .4], [5, -4.6], [10, .4]], width:.2, layer:"Top", net:"USB_N"}
  ]};
  const rArc = DP.retrace(bArc, new Map(), {pair:"USB", gapMode:"custom", gap:.3, rules:{clearance:.2}});
  assert.equal(rArc.runs, 0, "arc track skipped");
  // 4. Multiple pairs in ids are retraced cleanly in one call.
  const bMulti = {kind:"pcb", items:[
    {id:"p1", kind:"track", points:[[0, 0], [10, 0]], width:.2, layer:"Top", net:"A_P"},
    {id:"n1", kind:"track", points:[[0, .4], [10, .4]], width:.2, layer:"Top", net:"A_N"},
    {id:"p2", kind:"track", points:[[0, 4], [10, 4]], width:.2, layer:"Top", net:"B_P"},
    {id:"n2", kind:"track", points:[[0, 4.4], [10, 4.4]], width:.2, layer:"Top", net:"B_N"}
  ]};
  const rMulti = DP.retrace(bMulti, new Map(), {ids:["n1", "p2"], gapMode:"custom", gap:.3, rules:{clearance:.2}});
  assert.ok(rMulti.ok && rMulti.runs === 2 && rMulti.modify.length === 4, JSON.stringify(rMulti));
});

test("gloss: no 180° fold-back, single-track taper, junction guards, scene commit & dp.minGap, arc skip", () => {
  // 1. Short trailing segment L2=0.1 after a 0.4 mm jog must NOT fold back 180°.
  const bFold = {kind:"pcb", items:[
    {id:"j1", kind:"track", points:[[0, 0], [4, 0], [4, .4], [4.1, .4]], width:.15, layer:"Top", net:"USB_P"}
  ]};
  const pFold = DP.gloss(bFold, new Map(), {pair:"USB", rules:{clearance:.2}});
  assert.equal(pFold.modify.length, 0, "short L2 jog is skipped rather than folding back 180°");
  // Already-gentle jog (along > want) is not steepened.
  const bGentle = {kind:"pcb", items:[
    {id:"jg", kind:"track", points:[[0, 0], [4, 0], [5, .4], [10, .4]], width:.15, layer:"Top", net:"USB_P"}
  ]};
  assert.equal(DP.gloss(bGentle, new Map(), {pair:"USB", rules:{clearance:.2}}).modify.length, 0);
  // 2. Single-track ids selection expands to abutting same-net track to taper width steps.
  const bSingle = {kind:"pcb", items:[
    {id:"w", kind:"track", points:[[0, 0], [5, 0]], width:.3, layer:"Top", net:"USB_P"},
    {id:"n", kind:"track", points:[[5, 0], [10, 0]], width:.15, layer:"Top", net:"USB_P"}
  ]};
  const pSingle = DP.gloss(bSingle, new Map(), {ids:["n"], rules:{clearance:.2}});
  assert.ok(pSingle.modify.some(m => m.id === "w") && pSingle.add.length === 3, "single-track click tapers abutting wide track");
  // 3. Rejects T-junctions, pads, vias, locked tracks, and arc tracks at junction J.
  const bTee = {kind:"pcb", items:[
    {id:"w", kind:"track", points:[[0, 0], [5, 0]], width:.3, layer:"Top", net:"USB_P"},
    {id:"n", kind:"track", points:[[5, 0], [10, 0]], width:.15, layer:"Top", net:"USB_P"},
    {id:"t", kind:"track", points:[[5, 0], [5, 3]], width:.15, layer:"Top", net:"USB_P"}
  ]};
  assert.equal(DP.gloss(bTee, new Map(), {ids:["w", "n"], rules:{clearance:.2}}).add.length, 0, "T-junction rejected");
  const bViaJ = {kind:"pcb", items:[
    {id:"w", kind:"track", points:[[0, 0], [5, 0]], width:.3, layer:"Top", net:"USB_P"},
    {id:"n", kind:"track", points:[[5, 0], [10, 0]], width:.15, layer:"Top", net:"USB_P"},
    {id:"vj", kind:"via", x:5, y:0, diameter:.5, drill:.25, layer:"Multi", net:"USB_P"}
  ]};
  assert.equal(DP.gloss(bViaJ, new Map(), {ids:["w", "n"], rules:{clearance:.2}}).add.length, 0, "via at junction rejected");
  const gArc = {id:"w", kind:"track", points:[[0, 0], [2.5, -2.5], [5, 0]], width:.3, layer:"Top", net:"USB_P", arc:{kind:"arc", c:[2.5, 0], r:2.5, start:180, end:0, ccw:false}};
  assert.ok(globalThis.Waffle.pathArc(gArc), "gloss arc fixture is a valid native arc");
  const bArcJ = {kind:"pcb", items:[
    gArc,
    {id:"n", kind:"track", points:[[5, 0], [5, 5]], width:.15, layer:"Top", net:"USB_P"}
  ]};
  assert.equal(DP.gloss(bArcJ, new Map(), {ids:["w", "n"], rules:{clearance:.2}}).add.length, 0, "arc track skipped");
  // 4. dp.minGap check & W.scene commit: rounded jogs that satisfy clearance (0.20) but violate dp.minGap (0.40) are rejected.
  const bGap = {kind:"pcb", items:[
    {id:"tp", kind:"track", points:[[0, 0], [4, 0], [4, .6], [10, .6]], width:.2, layer:"Top", net:"USB_P"},
    {id:"tn", kind:"track", points:[[0, .61], [3.35, .61], [3.35, 1.21], [10, 1.21]], width:.2, layer:"Top", net:"USB_N"}
  ]};
  const savedR = globalThis.WaffleRules;
  globalThis.WaffleRules = {
    types:{diffPairsRouting:{}, clearance:{}},
    resolver:() => t => t === "diffPairsRouting" ? {widthMin:.15, widthPreferred:.2, gapMin:.4, gapPreferred:.4} : t === "clearance" ? {gap:.2} : null
  };
  try {
    const pGap = DP.gloss(bGap, new Map(), {pair:{name:"USB", positive:"USB_P", negative:"USB_N"}, transition:"rounded"});
    const bAfter = JSON.parse(JSON.stringify(bGap));
    R.apply(bAfter, pGap);
    const P2 = bAfter.items.find(i => i.id === "tp"), N2 = bAfter.items.find(i => i.id === "tn");
    assert.ok(polyGap(P2.points, N2.points) - .2 >= .4 - 1e-6, "gloss respects dp.minGap: " + (polyGap(P2.points, N2.points) - .2));
  } finally { globalThis.WaffleRules = savedR; }
});

test("sizeProfile wide-to-narrow manual zones never shrink at s=0 or pinch between abutting zones; back() restores width/gap", () => {
  const centre = [[0, 0], [15, 0]];
  const prof = DP.sizeProfile(centre, {width:.15, gap:.15}, [
    {s0:0, s1:5, width:.3, gap:.3, kind:"manual"},
    {s0:5, s1:10, width:.2, gap:.2, kind:"manual"}
  ], "mitered", 3);
  // Start s=0 stays at first zone's size (0.3/0.3), never shrunk to base 0.15.
  assert.ok(Math.abs(prof.w[0] - .3) < 1e-9 && Math.abs(prof.d[0] - .3) < 1e-9, "s=0 stays 0.3: " + prof.w[0]);
  // No pinch below 0.2 anywhere in [0, 5.5] (transitions directly from 0.3 to 0.2, never dipping to 0.15).
  for (let i = 0; i < prof.pts.length; i++) {
    if (prof.pts[i][0] <= 5.5) assert.ok(prof.w[i] >= .2 - 1e-9, "no pinch at x=" + prof.pts[i][0] + ": w=" + prof.w[i]);
  }
  // End s=15 is at base 0.15.
  assert.ok(Math.abs(prof.w.at(-1) - .15) < 1e-9);
  // Session back() restores width and gap.
  const s = open(pads());
  s.move([5, 0]); s.click();
  s.setWidth(.3); s.setGap(.25);
  s.move([10, 0]); s.click();
  s.setWidth(.15); s.setGap(.15);
  assert.ok(s.back());
  assert.equal(s.state.width, .3); assert.equal(s.state.gap, .25);
  assert.ok(s.back());
  assert.equal(s.state.width, W); assert.equal(s.state.gap, GAP);
});

test("pairs/find forward project and rules options and deduplicate both positive and negative nets", () => {
  const saved = globalThis.WaffleRules;
  let seenOpts = null;
  globalThis.WaffleRules = {
    diffPairs:(b, opts) => { seenOpts = opts; return [{name:"SIG", positive:"P1", negative:"N1"}]; }
  };
  try {
    const project = {id:"proj-1"}, rules = {version:2};
    const board = {kind:"pcb", diffPairs:[{name:"DUP", positive:"OTHER", negative:"N1"}], items:[]};
    const list = DP.pairs(board, {project, rules});
    assert.deepEqual(seenOpts, {project, rules});
    assert.equal(list.length, 1, "board.diffPairs sharing negative net N1 is deduplicated");
    assert.equal(DP.find(board, "N1", {project}).name, "SIG");
  } finally { globalThis.WaffleRules = saved; }
});

test("fanClear does not let selfObstacles (W.own < 0) mask a real board obstacle further along the fan", () => {
  // Route out and click to populate selfObstacles (W.own < 0), then arrive at end pads where a real
  // GND pad sits right on the end fan path (clear of ep/en themselves): breakoutOk must be false, never masked by selfObstacles.
  const board = {kind:"pcb", items:[
    {id:"sp", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"USB_N"},
    {id:"ep", kind:"pad", x:14, y:-1.2, w:.4, h:.4, shape:"round", layer:"Top", net:"USB_P"},
    {id:"en", kind:"pad", x:14, y:1.2, w:.4, h:.4, shape:"round", layer:"Top", net:"USB_N"},
    // Obstacle on P's 45° end fan from (13, -0.2) to (14, -1.2), clear of ep (dist ≈ 0.71 > 0.2+0.15+0.2=0.55).
    {id:"obs", kind:"pad", x:13.5, y:-.7, w:.3, h:.3, shape:"round", layer:"Top", net:"GND"}
  ], outline:[[-3, -8], [20, -8], [20, 11], [-3, 11]]};
  const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], width:.2, gap:.2, minWidth:.2, minGap:.2, rules:{clearance:.2}, autoShrink:false, maxUncoupled:.1});
  s.move([6, 0]); s.click();
  s.move([10, 0]); s.click();
  const r = s.move([14, -1.2]);
  assert.ok(!r.reached && (r.status === "violation" || r.status === "blocked"), "real obstacle on fan not masked: " + r.status);
  assert.ok(audit([...board.items, ...s.commit().add], .2) >= -1e-6);
});

test("shiftPolyline clamps extreme hairpin miter spikes", () => {
  // Hairpin turn (~175°): without clamp, miter shoots off > 20 * offset.
  const pts = [[0, 0], [10, 0], [0, .5]];
  const out = DP.shiftPolyline(pts, [.2, .2]);
  const d = Math.hypot(out[1][0] - pts[1][0], out[1][1] - pts[1][1]);
  assert.ok(d <= 5 * .2 + 1e-6, "miter distance clamped to <= 5*off: " + d);
});

test("pushed preview includes net and drill; commit({keepScene: true}) preserves scene mods", () => {
  const board = pads([
    {id:"t", kind:"track", points:[[10, -6], [10, 6]], width:.25, layer:"Top", net:"VCC"},
    {id:"v", kind:"via", x:6, y:.3, diameter:.6, drill:.3, layer:"Multi", net:"GND"}
  ]);
  const s = open(board, {mode:"push"});
  const r = s.move([14, 0]);
  assert.equal(r.status, "pushed");
  const pt = r.pushed.find(p => p.id === "t"), pv = r.pushed.find(p => p.id === "v");
  assert.equal(pt.net, "VCC");
  assert.equal(pv.net, "GND");
  assert.equal(pv.drill, .3);
  s.click();
  s.commit({keepScene:true});
  assert.ok(s.world.scene.mods.size > 0, "keepScene preserves W.scene.mods");
  s.world.scene.reset();
});

test("start and finish on existing open track endpoints (BGA fanout resumption)", () => {
  const board = {kind:"pcb", items:[
    {id:"sp", kind:"pad", x:0, y:-.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_P"},
    {id:"sn", kind:"pad", x:0, y:.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_N"},
    {id:"fp", kind:"track", points:[[0, -.5], [3, -.5]], width:.2, layer:"Top", net:"USB_P"},
    {id:"fn", kind:"track", points:[[0, .5], [3, .5]], width:.2, layer:"Top", net:"USB_N"},
    {id:"ep", kind:"pad", x:18, y:-.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_P"},
    {id:"en", kind:"pad", x:18, y:.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_N"},
    {id:"tp", kind:"track", points:[[15, -.5], [18, -.5]], width:.2, layer:"Top", net:"USB_P"},
    {id:"tn", kind:"track", points:[[15, .5], [18, .5]], width:.2, layer:"Top", net:"USB_N"}
  ], outline:[[-3, -8], [22, -8], [22, 8], [-3, 8]]};
  const s = DP.begin(board, new Map(), {net:"USB_P", layer:"Top", start:[3, -.5], gap:GAP, width:W, rules:{clearance:.2}});
  const r = s.move([15, -.5]);
  assert.equal(r.status, "ok", JSON.stringify(r.notes));
  assert.ok(r.reached, "finishes on open fanout track endpoints");
  const P = r.preview.find(p => p.net === "USB_P").points, N = r.preview.find(p => p.net === "USB_N").points;
  assert.deepEqual(P[0], [3, -.5]); assert.deepEqual(N[0], [3, .5]);
  assert.ok(Math.hypot(P.at(-1)[0] - 15, P.at(-1)[1] + .5) < 1e-6);
  assert.ok(Math.hypot(N.at(-1)[0] - 15, N.at(-1)[1] - .5) < 1e-6);
});

test("timing-vision liveRoute filters diff-pair preview vias by active net", () => {
  require(require("../support/app-source-paths.cjs").appFile("timing-vision.js"));
  const TV = globalThis.WaffleTiming;
  const doc = {id:"b-tv", kind:"pcb", items:[
    {id:"pp", kind:"pad", x:0, y:-.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_P"},
    {id:"pn", kind:"pad", x:0, y:.5, w:.5, h:.5, shape:"round", layer:"Top", net:"USB_N"}
  ]};
  const makeRoute = vias => ({
    net:"USB_P",
    preview:{
      preview:[
        {points:[[0, -.5], [10, -.5]], width:.2, layer:"Top", net:"USB_P"},
        {points:[[0, .5], [10, .5]], width:.2, layer:"Top", net:"USB_N"}
      ],
      vias
    }
  });
  let curRoute = makeRoute([{x:5, y:-.5, diameter:.5, drill:.25, net:"USB_P"}]);
  TV.attach({doc:() => doc, defs:() => new Map(), revision:() => 1, liveRoute:() => curRoute, liveTune:() => null,
    registerAction:() => {}, addRenderer:() => {}, on:() => {}, invalidate:() => {}});
  const oneVia = TV.liveState(doc);
  curRoute = makeRoute([
    {x:5, y:-.5, diameter:.5, drill:.25, net:"USB_P"},
    {x:5, y:.5, diameter:.5, drill:.25, net:"USB_N"}
  ]);
  const twoVias = TV.liveState(doc);
  assert.ok(Math.abs(oneVia.length - twoVias.length) < 1e-9, "USB_N via not double-counted in USB_P length");
  assert.ok(Math.abs(oneVia.delay - twoVias.delay) < 1e-9, "USB_N via not double-counted in USB_P delay");
});

test("commands-headless diffpair_retrace and diffpair_gloss invalidate router world and forward width/pair", () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  const savedContract = globalThis.WaffleLegacyCommandContract;
  if (!globalThis.WaffleLegacyCommandContract) {
    try { require(appFile("legacy-command-contract.js")); } catch {}
    if (!globalThis.WaffleLegacyCommandContract) globalThis.WaffleLegacyCommandContract = {read:[]};
  }
  try {
    require(appFile("proposal.js"));require(appFile("commit.js"));require(appFile("headless-keeper.js"));
    require(appFile("commands-headless.js"));
    const H = require("../support/command-host.cjs");
    const doc = {id:"pcb1", kind:"pcb", items:[
      {id:"tp", kind:"track", points:[[0, 0], [10, 0]], width:.2, layer:"Top", net:"USB_P"},
      {id:"tn", kind:"track", points:[[0, .5], [10, .5]], width:.2, layer:"Top", net:"USB_N"},
      {id:"gw", kind:"track", points:[[0, 5], [5, 5]], width:.3, layer:"Top", net:"CLK_P"},
      {id:"gn", kind:"track", points:[[5, 5], [10, 5]], width:.15, layer:"Top", net:"CLK_P"}
    ]};
    const proj = {format:"atrium", version:1, name:"T", library:[], documents:[doc]};
    const wBefore = R.world(doc, new Map());
    const r1 = H.run(proj, "diffpair_retrace", {document_id:"pcb1", pair:"USB", gap_mode:"custom", gap:.3, width:.25});
    assert.ok(r1.runs >= 1 && r1.modified >= 2);
    assert.ok(doc.items.some(i => i.net === "USB_P" && Math.abs(i.width - .25) < 1e-6), "width arg forwarded");
    assert.notStrictEqual(R.world(doc, new Map()), wBefore, "diffpair_retrace invalidates router world cache");
    const wMid = R.world(doc, new Map());
    const r2 = H.run(proj, "diffpair_gloss", {document_id:"pcb1", ids:["gn"]});
    assert.ok(r2.added >= 1);
    assert.notStrictEqual(R.world(doc, new Map()), wMid, "diffpair_gloss invalidates router world cache");
  } finally {
    if (savedContract === undefined) delete globalThis.WaffleLegacyCommandContract;
    else globalThis.WaffleLegacyCommandContract = savedContract;
  }
});

test("begin rejects disallowed layers, addVia skips Plane and excluded layers", () => {
  const savedR = globalThis.WaffleRules, savedS = globalThis.WaffleStackup;
  // 1. begin() rejects disallowed layer for either P or N (global and spatial).
  globalThis.WaffleRules = {
    types:{diffPairsRouting:{}, clearance:{}, routingLayers:{}},
    resolver:() => (t, ctx) => {
      if (t === "routingLayers") {
        if (ctx.net === "USB_N" && ctx.layer === "Bottom") return {excluded:["Bottom"]};
        if (ctx.net === "USB_N" && ctx.at && ctx.at[1] > 0.2) return {excluded:["Inner 1"]};
      }
      if (t === "clearance") return {gap:.2};
      return null;
    }
  };
  try {
    const b = pads([
      {id:"spb", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Bottom", net:"USB_P"},
      {id:"snb", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Bottom", net:"USB_N"},
      {id:"spi", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Inner 1", net:"USB_P"},
      {id:"sni", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Inner 1", net:"USB_N"}
    ]);
    assert.throws(() => DP.begin(b, new Map(), {net:"USB_P", layer:"Bottom", start:[0, -.5]}), /not allowed/i, "global exclusion rejects begin()");
    assert.throws(() => DP.begin(b, new Map(), {net:"USB_P", layer:"Inner 1", start:[0, -.5]}), /not allowed/i, "spatial exclusion at sN rejects begin()");
  } finally { globalThis.WaffleRules = savedR; }

  // 2. addVia() skips Plane layers in stackup and excluded layers from routingLayers rules.
  globalThis.WaffleStackup = {
    get:() => ({layers:[
      {key:"Top", type:"Signal"},
      {key:"Inner 1", type:"Plane"},
      {key:"Inner 2", type:"Signal"},
      {key:"Inner 3", type:"Signal"},
      {key:"Bottom", type:"Signal"}
    ]})
  };
  globalThis.WaffleRules = {
    types:{diffPairsRouting:{}, clearance:{}, routingLayers:{}},
    resolver:() => (t, ctx) => {
      if (t === "routingLayers" && ctx.net === "USB_N") return {excluded:["Inner 2"]};
      if (t === "clearance") return {gap:.2};
      return null;
    }
  };
  try {
    const b4 = pads([
      {id:"i1", kind:"track", points:[[-2, -7], [-1, -7]], width:.2, layer:"Inner 1", net:"GND"},
      {id:"i2", kind:"track", points:[[-2, -7], [-1, -7]], width:.2, layer:"Inner 2", net:"GND"},
      {id:"i3", kind:"track", points:[[-2, -7], [-1, -7]], width:.2, layer:"Inner 3", net:"GND"}
    ]);
    const s = DP.begin(b4, new Map(), {net:"USB_P", layer:"Top", start:[0, -.5], gap:GAP, width:W});
    s.move([8, 0]); s.click();
    const av = s.addVia({diameter:.5, drill:.25});
    assert.ok(av.ok, av.message);
    assert.equal(s.state.layer, "Inner 3", "addVia skips Plane Inner 1 and excluded Inner 2, landing on Inner 3");
  } finally { globalThis.WaffleRules = savedR; globalThis.WaffleStackup = savedS; }
});

test("HDI microvia preview uses effective diameter/drill, back() restores st.width0, and presets() forwards defs", () => {
  // 1. HDI microvia preview diameter/drill reflects span.extra / span.parts effective sizes, not session default 0.6/0.3.
  const savedVS = globalThis.WaffleViaStack;
  globalThis.WaffleViaStack = {
    ...savedVS,
    hdi:{
      ...savedVS?.hdi,
      routeSpan:(_b, from, to) => to === "Inner 1"
        ? {lo:0, hi:1, fromLayer:from, toLayer:to, extra:{diameter:.25, drill:.1, microvia:true}}
        : {lo:0, hi:127, parts:[
            {fromLayer:"Top", toLayer:"Inner 1", extra:{diameter:.3, drill:.15, microvia:true}},
            {fromLayer:"Inner 1", toLayer:"Bottom", extra:{diameter:.5, drill:.25}}
          ]}
    }
  };
  try {
    const hdiRules = (() => {
      const WR = globalThis.WaffleRules;
      if (!WR?.create) return undefined;
      const set = WR.create();
      Object.assign(set.list.find(r => r.type === "viaStyle"), {diameterMin:.2, holeMin:.08});
      const ann = set.list.find(r => r.type === "annularRing"); if (ann) ann.min = .05;
      return WR.normalize(set);
    })();
    const bHdi = {...pads([{id:"in1", kind:"track", points:[[-2, -7], [-1, -7]], width:.2, layer:"Inner 1", net:"GND"}]), hdi:{preset:"1-N-1"}, ...(hdiRules ? {rules:hdiRules} : {})};
    const s1 = open(bHdi);
    s1.move([8, 0]); s1.click();
    assert.ok(s1.switchLayer("Inner 1", {diameter:.6, drill:.3}).ok);
    const r1 = s1.move([12, 0]);
    assert.equal(r1.vias.length, 2);
    assert.ok(r1.vias.every(v => v.diameter === .25 && v.drill === .1), "microvia preview diameter/drill: " + JSON.stringify(r1.vias));

    const s2 = open(bHdi);
    s2.move([8, 0]); s2.click();
    assert.ok(s2.switchLayer("Bottom", {diameter:.6, drill:.3}).ok);
    const r2 = s2.move([12, 0]);
    assert.equal(r2.vias.length, 4);
    assert.equal(r2.vias.filter(v => v.diameter === .3 && v.drill === .15 && v.fromLayer === "Top" && v.toLayer === "Inner 1").length, 2, "stacked HDI preview preserves microvia part sizes: " + JSON.stringify(r2.vias));
    assert.equal(r2.vias.filter(v => v.diameter === .5 && v.drill === .25 && v.fromLayer === "Inner 1" && v.toLayer === "Bottom").length, 2, "stacked HDI preview preserves core part sizes: " + JSON.stringify(r2.vias));
  } finally { globalThis.WaffleViaStack = savedVS; }

  // 2. back() restores st.width0 so presets() lower bound does not stay stuck at Bottom layer's narrower width0.
  const savedR = globalThis.WaffleRules;
  let seenDefs = null;
  globalThis.WaffleRules = {
    types:{diffPairsRouting:{}, clearance:{}, width:{}},
    resolver:(_b, opts) => {
      if (opts && opts.defs) seenDefs = opts.defs;
      return (t, ctx) => {
        if (t === "diffPairsRouting") return ctx.layer === "Bottom"
          ? {widthMin:.10, widthPreferred:.12, widthMax:.20, gapMin:.10, gapPreferred:.12, gapMax:.20}
          : {widthMin:.20, widthPreferred:.25, widthMax:.35, gapMin:.15, gapPreferred:.20, gapMax:.30};
        if (t === "width") return {min:.10, preferred:.25, max:.50};
        if (t === "clearance") return {gap:.2};
        return null;
      };
    }
  };
  try {
    const defs = new Map([["fp1", {id:"fp1", items:[]}]]);
    const s = DP.begin(pads(), defs, {net:"USB_P", layer:"Top", start:[0, -.5]});
    seenDefs = null;
    const pTopBefore = s.presets();
    assert.strictEqual(seenDefs, defs, "presets() passes defs to RT.presets()");
    assert.ok(pTopBefore.widths.every(w => w >= .20 - 1e-9), "Top presets floor is 0.20: " + JSON.stringify(pTopBefore.widths));
    s.move([8, 0]); s.click();
    assert.ok(s.switchLayer("Bottom", {diameter:.5, drill:.25}).ok);
    assert.ok(s.presets().widths.some(w => w < .15), "Bottom presets include narrow width");
    assert.ok(s.back());
    const pTopAfter = s.presets();
    assert.ok(pTopAfter.widths.every(w => w >= .20 - 1e-9), "back() restores st.width0 so Top presets floor returns to 0.20: " + JSON.stringify(pTopAfter.widths));
  } finally { globalThis.WaffleRules = savedR; }
});

test("diffPairOpts: router rule overrides do not drop declared diffPairs in pairs() or dragSession()", () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  require(appFile("rules.js"));
  require(appFile("drag-reroute.js"));
  const R = globalThis.WaffleRules, DR = globalThis.WaffleDragReroute;
  const set = R.create();
  set.diffPairs = [{name:"MY_PAIR", positive:"SIG_ALPHA", negative:"SIG_BETA"}];
  const defs = new Map([["fp", {id:"fp", footprint:{pads:[
    {number:"1", x:0, y:-.5, w:.5, h:.5, shape:"round", layer:"Top"},
    {number:"2", x:0, y:.5, w:.5, h:.5, shape:"round", layer:"Top"}
  ]}}]]);
  const board = {
    kind:"pcb", outline:[[-5, -5], [20, -5], [20, 5], [-5, 5]], rules:R.normalize(set),
    items:[
      {id:"u1", kind:"part", designator:"U1", def:"fp", x:0, y:0, layer:"Top", pinNets:{"1":"SIG_ALPHA", "2":"SIG_BETA"}},
      {id:"p1", kind:"pad", x:12, y:-.5, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG_ALPHA"},
      {id:"p2", kind:"pad", x:12, y:.5, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG_BETA"},
      {id:"t1", kind:"track", points:[[0, -.5], [12, -.5]], width:.2, layer:"Top", net:"SIG_ALPHA"},
      {id:"t2", kind:"track", points:[[0, .5], [12, .5]], width:.2, layer:"Top", net:"SIG_BETA"}
    ]
  };
  assert.ok(DP.pairs(board, {rules:{clearance:.2}}).some(p => p.name === "MY_PAIR"), "DP.pairs preserves declared board.rules.diffPairs under router override");
  const ds = DR.dragSession(board, defs, ["u1"], {rules:{clearance:.2}});
  assert.equal(ds.state.pairs, 1, "dragSession preserves declared pair under router rule override");
  ds.cancel();
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message || e)); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " diff-pair test(s) failed"); }
