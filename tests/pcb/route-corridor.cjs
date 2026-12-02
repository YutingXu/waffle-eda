"use strict";
// Route corridors (router.js begin/route o.corridor): the route's centreline stays inside a closed polygon (its
// copper may overhang the edge by half its width, as a room drawn snugly round pads needs) in walkaround, push,
// gloss, arcs, auto-complete and the grid fallback, on every layer the route uses. Containment is checked with an
// independent geometry witness, not the engine's own clearance queries.
const assert = require("node:assert/strict");
const {pointSeg} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/route-feel.js");
const R = globalThis.WaffleRouter, C = globalThis.WaffleGeometryCurves, F = globalThis.WaffleRouteFeel;
const cases = [];
const test = (name, run) => cases.push({name, run});

// Even-odd point in polygon.
function inPoly(p, poly) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}
const onEdge = (p, poly) => poly.some((a, k) => pointSeg(p, a, poly[(k + 1) % poly.length]) < 1e-6);
const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
// Centreline containment: every vertex and segment midpoint inside (or on an edge), no segment properly crossing
// an edge.
function contained(pts, poly) {
  for (const p of pts) if (!inPoly(p, poly) && !onEdge(p, poly)) return "vertex " + p + " is outside";
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if (!inPoly(m, poly) && !onEdge(m, poly)) return "segment " + (i - 1) + " runs outside";
    for (let k = 0; k < poly.length; k++) {
      const c = poly[k], d = poly[(k + 1) % poly.length];
      if (side(a, b, c) * side(a, b, d) < -1e-9 && side(c, d, a) * side(c, d, b) < -1e-9) return "segment " + (i - 1) + " crosses edge " + k;
    }
  }
  return null;
}
// Every track's centreline (arcs flattened) and every via centre of a plan inside.
function planInside(plan, poly) {
  for (const t of plan.add || []) {
    const e = t.kind === "track" ? contained(C.pathPoints(t, .001), poly) : t.kind === "via" ? contained([[t.x, t.y]], poly) : null;
    if (e) return t.kind + " " + (t.layer || "") + " " + e;
  }
  return null;
}
const pad = (id, x, y, net = "SIG", layer = "Top") => ({id, kind:"pad", x, y, w:1, h:1, shape:"round", layer, net});
// An arch: two legs joined over the top. The straight line between the pads crosses the gap between the legs.
const ARCH = [[-2, -2], [2, -2], [2, 6], [18, 6], [18, -2], [22, -2], [22, 10], [-2, 10]];
// An L: the 45° shortcut between the arms' ends crosses the missing corner.
const ELL = [[-2, -2], [20, -2], [20, 2], [2, 2], [2, 20], [-2, 20]];
// A slit from the top almost to the bottom, and a keyhole: a ring round a hole reached through a zero-width slit.
const NOTCH = [[-2, -2], [22, -2], [22, 10], [10.1, 10], [10.1, .5], [9.9, .5], [9.9, 10], [-2, 10]];
const KEY = [[10, 0], [20, 0], [20, 10], [0, 10], [0, 0], [10, 0], [10, 3], [6, 3], [6, 7], [14, 7], [14, 3], [10, 3]];
const board = (...items) => ({kind:"pcb", items, outline:[[-10, -10], [40, -10], [40, 30], [-10, 30]]});

test("walkaround, push and hug keep the committed route inside an arch corridor", () => {
  for (const mode of ["walkaround", "push", "hug"]) {
    const b = board(pad("a", 0, 0), pad("b", 20, 0));
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode, corridor:ARCH});
    const r = s.move([20, 0]);
    assert.equal(r.status, "ok", mode);
    assert.equal(r.corridor, true, mode);
    assert.ok(r.reached, mode + " reaches the pad");
    assert.equal(s.click().done, true, mode);
    const plan = s.commit();
    assert.equal(plan.add.length, 1, mode);
    assert.ok(plan.add[0].points.some(p => p[1] > 6), mode + " goes over the arch");
    assert.equal(planInside(plan, ARCH), null, mode);
    // Without the corridor the same route runs straight.
    const free = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode});
    free.move([20, 0]); free.click();
    assert.deepEqual(free.commit().add[0].points, [[0, 0], [20, 0]], mode);
  }
});

test("a concave L corridor turns its corner instead of cutting it", () => {
  const b = board(pad("a", 18, 0), pad("b", 0, 18));
  const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[18, 0], width:.3, mode:"walkaround", corridor:ELL});
  const r = s.move([0, 18]);
  assert.equal(r.status, "ok");
  assert.equal(contained(r.preview.at(-1).points, ELL), null);
  s.click();
  const t = s.commit().add[0];
  assert.equal(contained(t.points, ELL), null);
  assert.ok(t.points.every((p, i) => !i || (() => { const dx = Math.abs(p[0] - t.points[i - 1][0]), dy = Math.abs(p[1] - t.points[i - 1][1]); return dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6; })()), "45° corners");
});

test("a start outside the corridor is refused; a target outside holds at the wall", () => {
  const b = board(pad("a", 0, 0), pad("b", 20, 0), pad("c", 10, 0));
  assert.throws(() => R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[10, 0], corridor:ARCH}), /starts outside the route corridor/);
  assert.throws(() => R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], corridor:[[0, 0], [1, 1]]}), /at least three points/);
  for (const mode of ["walkaround", "push", "stop"]) {
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode, corridor:ARCH});
    const r = s.move([10, 0]);
    assert.equal(r.status, "blocked", mode);
    assert.ok(Math.abs(r.end[0] - 2) < 1e-3 && r.end[0] <= 2 && Math.abs(r.end[1]) < 1e-6, mode + " holds with its centreline at the wall: " + r.end);
    assert.equal(contained(r.preview.at(-1).points, ARCH), null, mode);
  }
});

test("pads within half a track width of the edge route: the corridor confines the centreline", () => {
  // Start 0.05 mm inside the wall at x = 2 with a 0.25 mm track, then a target the same distance inside.
  for (const mode of ["walkaround", "push", "stop"]) {
    const b = board(pad("a", 1.95, 0), pad("b", 0, 8));
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[1.95, 0], width:.25, mode, corridor:ARCH});
    const r = s.move([0, 8]);
    assert.equal(r.status, "ok", mode);
    assert.ok(r.reached, mode);
    assert.equal(s.click().done, true, mode);
    assert.equal(planInside(s.commit(), ARCH), null, mode);
  }
  for (const mode of ["walkaround", "push", "stop"]) {
    const b = board(pad("a", 0, 0), pad("b", 1.95, 3));
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode, corridor:ARCH});
    const r = s.move([1.95, 3]);
    assert.ok(r.reached, mode + " reaches the pad by the wall: " + r.status);
    s.click();
    assert.equal(planInside(s.commit(), ARCH), null, mode);
  }
  const g = R.route(board(pad("a", 0, 0), pad("b", 1.95, 3)), new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[1.95, 3], width:.25, corridor:ARCH});
  assert.equal(g.ok, true, g.status);
});

test("other nets' copper pushed by the route is not confined by the corridor", () => {
  // A bracket of another net runs along the arch's left wall (x = 18) of its right leg; the route up the
  // leg, close to that wall, pushes the bracket out through the wall.
  const other = {id:"o", kind:"track", points:[[16, .5], [18, .5], [18, 5], [16, 5]], width:.2, layer:"Top", net:"OTHER"};
  const b = board(pad("a", 18.3, -1), pad("b", 18.3, 6.5), other);
  const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[18.3, -1], width:.25, mode:"push", corridor:ARCH});
  const r = s.move([18.3, 6.5]);
  assert.equal(r.status, "pushed");
  const pushed = r.pushed.find(p => p.id === "o");
  assert.equal(pushed?.points.filter(p => p[0] > 17 && p[0] < 18 - 1e-3).length, 2, "the pushed run left the corridor");
  assert.equal(contained(r.preview.at(-1).points, ARCH), null);
});

test("a layer change inside the corridor keeps the walls on the new layer", () => {
  const b = board(pad("a", 0, 0), {...pad("b", 20, 0, "SIG", "Bottom")});
  const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corridor:ARCH});
  s.move([0, 4]);
  const v = s.switchLayer("Bottom");
  assert.equal(v.ok, true, v.message);
  const r = s.move([20, 0]);
  assert.equal(r.status, "ok");
  const head = r.preview.at(-1);
  assert.equal(head.layer, "Bottom");
  assert.ok(head.points.some(p => p[1] > 6), "goes over the arch on the bottom layer");
  assert.equal(contained(head.points, ARCH), null);
  s.click();
  assert.equal(planInside(s.commit(), ARCH), null);
});

test("headless route() keeps walkaround and the grid fallback inside the corridor", () => {
  for (const method of ["auto", "walkaround", "grid"]) {
    const b = board(pad("a", 0, 0), pad("b", 20, 0));
    const r = R.route(b, new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[20, 0], width:.25, method, corridor:ARCH});
    assert.equal(r.ok, true, method + " " + r.status);
    assert.equal(planInside(r.plan, ARCH), null, method);
    // The scene holds no walls afterwards: the same world routes straight without a corridor.
    const free = R.route(b, new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[20, 0], width:.25, method});
    assert.deepEqual(free.plan.add[0].points, [[0, 0], [20, 0]], method);
  }
  const b = board(pad("a", 0, 0), pad("b", 20, 0), pad("c", 10, 0));
  assert.equal(R.route(b, new Map(), {net:"SIG", from:[0, 0], to:[10, 0], method:"grid", corridor:ARCH}).ok, false, "a target outside cannot be reached");
});

test("nothing escapes: gloss in every corner style, arcs, auto-complete, grid fallback, vias at the wall, notch and keyhole", () => {
  for (const effort of ["weak", "strong", "off"]) for (const corner of ["45", "90", "any", "45arc", "90arc"]) {
    const s = R.begin(board(pad("a", 18, 0), pad("b", 0, 18)), new Map(), {net:"SIG", layer:"Top", start:[18, 0], width:.3, mode:"walkaround", corner, corridor:ELL, interactive:true, glossEffort:effort});
    s.move([1.5, 0]); s.click(); s.move([0, 18]); s.click();
    assert.equal(planInside(s.commit(), ELL), null, "gloss " + effort + " " + corner);
  }
  for (const corner of ["45arc", "90arc"]) {
    const s = R.begin(board(pad("a", 18, 0), pad("b", 0, 18)), new Map(), {net:"SIG", layer:"Top", start:[18, 0], width:.3, mode:"walkaround", corner, corridor:ELL, arcRadius:5});
    s.move([0, 18]); s.click();
    assert.equal(planInside(s.commit(), ELL), null, "arcs R5 " + corner);
  }
  for (const mode of ["walkaround", "push", "hug", "stop"]) {
    const s = R.begin(board(pad("a", 18, 0), pad("b", 0, 18)), new Map(), {net:"SIG", layer:"Top", start:[18, 0], width:.3, mode, corridor:ELL});
    s.move([17, 0]);
    assert.equal(s.complete([0, 18]).done, true, "auto-complete " + mode);
    assert.equal(planInside(s.commit(), ELL), null, "auto-complete " + mode);
  }
  for (const method of ["auto", "grid", "walkaround"]) for (const layers of [["Top"], ["Top", "Bottom"]]) {
    const r = R.route(board(pad("a", 0, 5), pad("b", 20, 5)), new Map(), {net:"SIG", layer:"Top", layers, from:[0, 5], to:[20, 5], width:.25, method, corridor:NOTCH, budgetMs:4000});
    if (r.ok) assert.equal(planInside(r.plan, NOTCH), null, "notch " + method + " " + layers);
  }
  for (const method of ["auto", "grid"]) {
    const r = R.route(board(pad("a", 18, 0), pad("b", 0, 18)), new Map(), {net:"SIG", layer:"Top", layers:["Top", "Bottom"], from:[18, 0], to:[0, 18], width:.4, method, corridor:ELL});
    assert.equal(r.ok, true, "L " + method);
    assert.equal(planInside(r.plan, ELL), null, "L " + method);
  }
  for (const [method, mode] of [["walkaround"], ["grid"], [null, "walkaround"], [null, "push"], [null, "hug"], [null, "stop"]]) {
    const b = board(pad("a", 2, 5), pad("b", 18, 5));
    if (method) { const r = R.route(b, new Map(), {net:"SIG", layer:"Top", from:[2, 5], to:[18, 5], width:.25, method, corridor:KEY, budgetMs:3000}); if (r.ok) assert.equal(planInside(r.plan, KEY), null, "keyhole " + method); continue; }
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[2, 5], width:.25, mode, corridor:KEY});
    s.move([18, 5]); s.click();
    assert.equal(planInside(s.commit(), KEY), null, "keyhole " + mode);
  }
  {
    const s = R.begin(board(pad("a", 0, 0), pad("b", 20, 0, "SIG", "Bottom")), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corridor:ARCH});
    s.move([1.85, 3]); s.switchLayer("Bottom"); s.move([20, 0]); s.click();
    assert.equal(planInside(s.commit(), ARCH), null, "via at the wall");
    const t = R.begin(board(pad("a", 0, 0)), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corridor:ARCH});
    t.move([1.85, 3]); t.addVia();
    assert.equal(planInside(t.commit(), ARCH), null, "added via at the wall");
  }
});

test("ignore mode may leave the corridor, and the status says so", () => {
  const s = R.begin(board(pad("a", 0, 0), pad("b", 20, 0)), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"ignore", corridor:ARCH});
  const r = s.move([20, 0]);
  assert.equal(r.status, "violation");
  assert.equal(r.corridor, "outside");
  assert.match(F.status(r, v => v + " mm"), /Outside the corridor · Violation/);
  const inside = s.move([0, 4]);
  assert.equal(inside.corridor, true);
  assert.match(F.status(inside, v => v + " mm"), /In corridor/);
});

test("Route in Corridor takes a room, a closed shape or a clicked room, and says what to select otherwise", () => {
  const b = {kind:"pcb", items:[{id:"p1", kind:"part", def:"x", x:5, y:5}, {id:"g", kind:"graphic", layer:"Mechanical 1", closed:true, width:0, points:[[0, 0], [4, 0], [4, 4]]},
    {id:"l", kind:"graphic", layer:"Mechanical 1", width:.1, points:[[0, 0], [4, 0]]}], rooms:[{id:"r1", name:"PSU", points:[[0, 0], [10, 0], [10, 10], [0, 10]]}]};
  assert.deepEqual(F.corridorOf(b, {room:"PSU"}).points, b.rooms[0].points);
  assert.equal(F.corridorOf(b, {room:"r1"}).room, "r1");
  assert.match(F.corridorOf(b, {room:"Nowhere"}).message, /no room Nowhere/);
  assert.deepEqual(F.corridorOf(b, {ids:["g"]}), {points:[[0, 0], [4, 0], [4, 4]], item:"g", name:"closed shape"});
  assert.match(F.corridorOf(b, {ids:["l"]}).message, /Select a room's components, or one closed shape/);
  assert.match(F.corridorOf(b, {ids:[]}).message, /Select/);
  assert.match(F.corridorOf(b, {point:[50, 50]}).message, /No room there/);
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.stack || e)); }
}
if (failed) { process.exitCode = 1; throw Error(failed + " route corridor test(s) failed"); }
