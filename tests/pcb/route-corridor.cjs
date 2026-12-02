"use strict";
// Route corridors (router.js begin/route o.corridor): the routed copper stays inside a closed polygon in
// walkaround, push and the grid fallback, on every layer the route uses. Containment is checked with an
// independent geometry witness, not the engine's own clearance queries.
const assert = require("node:assert/strict");
const {segSeg} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/pcb-routing/router.js");
const R = globalThis.WaffleRouter;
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
// Every vertex inside, and every segment at least half its width from every corridor edge.
function contained(pts, hw, poly) {
  for (const p of pts) if (!inPoly(p, poly)) return "vertex " + p + " is outside";
  for (let i = 1; i < pts.length; i++) for (let k = 0; k < poly.length; k++) {
    const d = segSeg(pts[i - 1], pts[i], poly[k], poly[(k + 1) % poly.length]);
    if (d < hw - 1e-6) return "segment " + (i - 1) + " comes " + (hw - d).toFixed(6) + " mm over edge " + k;
  }
  return null;
}
const pad = (id, x, y, net = "SIG", layer = "Top") => ({id, kind:"pad", x, y, w:1, h:1, shape:"round", layer, net});
// An arch: two legs joined over the top. The straight line between the pads crosses the gap between the legs.
const ARCH = [[-2, -2], [2, -2], [2, 6], [18, 6], [18, -2], [22, -2], [22, 10], [-2, 10]];
// An L: the 45° shortcut between the arms' ends crosses the missing corner.
const ELL = [[-2, -2], [20, -2], [20, 2], [2, 2], [2, 20], [-2, 20]];
const board = (...items) => ({kind:"pcb", items, outline:[[-10, -10], [40, -10], [40, 30], [-10, 30]]});

test("walkaround and push keep the committed route inside an arch corridor", () => {
  for (const mode of ["walkaround", "push", "hug"]) {
    const b = board(pad("a", 0, 0), pad("b", 20, 0));
    const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode, corridor:ARCH});
    const r = s.move([20, 0]);
    assert.equal(r.status, "ok", mode);
    assert.ok(r.reached, mode + " reaches the pad");
    assert.equal(s.click().done, true, mode);
    const plan = s.commit();
    assert.equal(plan.add.length, 1, mode);
    const t = plan.add[0];
    assert.ok(t.points.some(p => p[1] > 6), mode + " goes over the arch");
    assert.equal(contained(t.points, t.width / 2, ARCH), null, mode);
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
  assert.equal(contained(r.preview.at(-1).points, .15, ELL), null);
  s.click();
  const t = s.commit().add[0];
  assert.equal(contained(t.points, .15, ELL), null);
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
    assert.ok(Math.abs(r.end[0] - (2 - .125)) < 1e-3 && Math.abs(r.end[1]) < 1e-6, mode + " holds at the wall: " + r.end);
    assert.equal(contained(r.preview.at(-1).points, .125, ARCH), null, mode);
  }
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
  assert.equal(contained(r.preview.at(-1).points, .125, ARCH), null);
});

test("a layer change inside the corridor keeps the walls on the new layer", () => {
  const b = board(pad("a", 0, 0), {...pad("b", 20, 0, "SIG", "Bottom")});
  const s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corridor:ARCH});
  s.move([0, 4]);
  const v = s.switchLayer("Bottom");
  assert.equal(v.ok, true, v.message);
  const r = s.move([20, 0]);
  assert.equal(r.status, "ok");
  assert.equal(r.layer, "Bottom");
  const head = r.preview.at(-1);
  assert.equal(head.layer, "Bottom");
  assert.ok(head.points.some(p => p[1] > 6), "goes over the arch on the bottom layer");
  assert.equal(contained(head.points, .125, ARCH), null);
  s.click();
  for (const t of s.commit().add.filter(i => i.kind === "track")) assert.equal(contained(t.points, t.width / 2, ARCH), null, t.layer);
});

test("headless route() keeps walkaround and the grid fallback inside the corridor", () => {
  for (const method of ["auto", "walkaround", "grid"]) {
    const b = board(pad("a", 0, 0), pad("b", 20, 0));
    const r = R.route(b, new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[20, 0], width:.25, method, corridor:ARCH});
    assert.equal(r.ok, true, method + " " + r.status);
    for (const t of r.plan.add) assert.equal(contained(t.points, t.width / 2, ARCH), null, method);
    // The scene holds no walls afterwards: the same world routes straight without a corridor.
    const free = R.route(b, new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[20, 0], width:.25, method});
    assert.deepEqual(free.plan.add[0].points, [[0, 0], [20, 0]], method);
  }
  const b = board(pad("a", 0, 0), pad("b", 20, 0), pad("c", 10, 0));
  assert.equal(R.route(b, new Map(), {net:"SIG", from:[0, 0], to:[10, 0], method:"grid", corridor:ARCH}).ok, false, "a target outside cannot be reached");
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.stack || e)); }
}
if (failed) { process.exitCode = 1; throw Error(failed + " route corridor test(s) failed"); }
