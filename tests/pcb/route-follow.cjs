"use strict";
// Follow-me routing (router.js begin: toggleFollow, Altium's Follow Mouse Trail): the head follows the cursor's
// trail since the last anchor in the corner style, backing up retracts it, conflicts go through the session's
// mode, and a followed head commits as drawn. Clearances are audited with an independent witness.
const assert = require("node:assert/strict");
const {segSeg, pointSeg} = require("../support/segment-distance.cjs");
const {audit} = require("../support/placed-route-clearance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
// Distance queries counted (the router takes them from WaffleGeometry when it loads): the per-move work test.
require("../../app/shared/geometry-graphics/geometry.js");
let distanceOps = 0;
for (const k of ["pointSegmentDistanceSquared", "segmentDistanceSquared"]) { const f = WaffleGeometry[k]; WaffleGeometry[k] = (...a) => { distanceOps++; return f(...a); }; }
require("../../app/packages/pcb-routing/router.js");
const R = globalThis.WaffleRouter;
const cases = [];
const test = (name, run) => cases.push({name, run});

const pad = (id, x, y) => ({id, kind:"pad", x, y, w:1, h:1, shape:"round", layer:"Top", net:"SIG"});
const board = (...extra) => ({kind:"pcb", items:[pad("a", 0, 0), pad("b", 20, 0), ...extra], outline:[[-10, -10], [30, -10], [30, 20], [-10, 20]]});
// Cursor samples every `step` mm along the polyline `pts`.
function walk(pts, step = .2) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  return out;
}
const distTo = (p, pts) => Math.min(...pts.slice(1).map((q, i) => pointSeg(p, pts[i], q)));
const octilinear = pts => pts.every((p, i) => !i || (() => { const dx = Math.abs(p[0] - pts[i - 1][0]), dy = Math.abs(p[1] - pts[i - 1][1]); return dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6; })());
const head = r => r.preview.find(p => p.head && !p.neck).points;
function selfCrossing(pts) {
  for (let i = 0; i + 1 < pts.length; i++) for (let j = i + 2; j + 1 < pts.length; j++) if (segSeg(pts[i], pts[i + 1], pts[j], pts[j + 1]) < 1e-9) return [i, j];
  return null;
}
const BOW = [[0, 0], [10, 6], [20, 0]];

test("a bowed trail gives a head that follows the bow, octilinear at 45°, and commits as drawn", () => {
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corner:"45", interactive:true});
  assert.equal(s.state.follow, false, "follow starts off");
  assert.equal(s.toggleFollow(), true);
  let r;
  for (const p of walk(BOW)) r = s.move(p);
  assert.equal(r.status, "ok");
  assert.equal(r.follow, true);
  const h = head(r);
  assert.ok(distTo([10, 6], h) < .3, "passes the bow's apex: " + JSON.stringify(h));
  assert.ok(distTo([5, 3], h) < 1.5 && distTo([15, 3], h) < 1.5, "follows both flanks");
  assert.ok(octilinear(h), "45° corners");
  assert.ok(r.reached, "auto-terminates on the pad");
  assert.equal(s.click().done, true);
  const t = s.commit().add;
  assert.equal(t.length, 1);
  assert.deepEqual([t[0].points[0], t[0].points.at(-1)], [[0, 0], [20, 0]], "connects the pads");
  assert.ok(distTo([10, 6], t[0].points) < .3, "weak gloss keeps the followed shape");
});

test("with follow off the head is the plain connector, whatever the cursor did", () => {
  for (const corner of ["45", "90", "any"]) {
    const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, corner});
    let r; for (const p of walk(BOW)) r = s.move(p);
    const fresh = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, corner}).move([20, 0]);
    assert.deepEqual(r.preview, fresh.preview, corner);
    assert.equal(r.follow, undefined, corner);
    // Toggling twice is the same as never following.
    s.toggleFollow(); s.toggleFollow();
    assert.deepEqual(s.move([20, 0]).preview, fresh.preview, corner);
  }
});

test("backing the cursor up along the trail retracts the head", () => {
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround"});
  s.toggleFollow();
  for (const p of walk([[0, 0], [0, 6], [8, 6]])) s.move(p);
  assert.ok(s.move([8, 6]).headLength > 13, "out along the trail");
  let r; for (const p of walk([[8, 6], [0, 6], [0, 3]])) r = s.move(p);
  assert.ok(Math.abs(r.headLength - 3) < .3, "retracted to a straight 3 mm head, not a loop: " + r.headLength);
  assert.ok(head(r).every(p => Math.abs(p[0]) < .3), JSON.stringify(head(r)));
});

test("a trail through an obstacle is resolved by the conflict mode", () => {
  const via = {id:"v", kind:"via", x:10, y:6, diameter:.7, drill:.35, layer:"Multi", net:"N1"};
  for (const mode of ["walkaround", "push", "hug", "stop"]) {
    const b = board(via), s = R.begin(b, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode});
    s.toggleFollow();
    let r; for (const p of walk(BOW)) r = s.move(p);
    const moved = new Map(r.pushed.map(p => [p.id, p]));
    const items = [...b.items.map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i),
      ...r.preview.map((p, k) => ({id:"route" + k, kind:"track", points:p.points, width:p.width, layer:p.layer, net:"SIG"}))];
    const a = audit(items, new Map());
    assert.ok(a.worst >= -1e-6, mode + " clearance shortfall " + a.worst + " at " + a.where);
    if (mode === "stop") assert.equal(r.status, "blocked", mode);
    else {
      assert.ok(r.status === "ok" || r.status === "pushed", mode + " " + r.status);
      assert.ok(distTo([10, 6], head(r)) < 2.5, mode + " still follows the bow");
    }
  }
});

test("a self-crossing trail yields a route without self-crossings", () => {
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround"});
  s.toggleFollow();
  for (const p of walk([[0, 0], [10, 0], [10, 5], [5, 5]])) s.move(p);
  const r = s.move([5, -5]);   // one jump across the first stretch
  const h = head(r);
  assert.equal(selfCrossing(h), null, JSON.stringify(h));
  assert.ok(Math.hypot(h.at(-1)[0] - 5, h.at(-1)[1] + 5) < 1e-6);
  s.click();
  for (const t of s.commit().add) assert.equal(selfCrossing(t.points), null);
});

test("clicking anchors the followed path and restarts the trail there", () => {
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", interactive:true});
  s.toggleFollow();
  for (const p of walk([[0, 0], [0, 5], [6, 5]])) s.move(p);
  assert.equal(s.click().anchored, true);
  // The new trail starts at the anchor: a straight move gives a straight head from it.
  const r = s.move([6, 9]);
  assert.deepEqual(head(r), [[6, 5], [6, 9]]);
  assert.ok(r.preview[0].points.some(p => Math.abs(p[0]) < 1e-6 && p[1] > 4), "the anchored leg kept the followed corner");
  // Auto-complete (Ctrl+click) ignores the trail and still reaches the pad.
  assert.equal(s.complete([20, 0]).done, true);
});

test("strong gloss stays weak on a followed leg, and the status says so", () => {
  for (const glossEffort of ["strong", "weak"]) {
    const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", glossEffort});
    s.toggleFollow();
    let r; for (const p of walk(BOW)) r = s.move(p);
    assert.equal(!!r.glossCapped, glossEffort === "strong", glossEffort);
    s.click();
    assert.ok(distTo([10, 6], s.commit().add[0].points) < .3, glossEffort + " keeps the followed shape");
  }
  // A leg routed without follow still glosses strongly.
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", glossEffort:"strong"});
  s.move([10, 6]); s.click(); s.move([20, 0]); s.click();
  assert.deepEqual(s.commit().add[0].points, [[0, 0], [20, 0]]);
});

test("per-move work does not grow with the trail (distance queries counted, not timed)", () => {
  const empty = {kind:"pcb", items:[pad("a", 10, 5)], outline:[[-30, -30], [50, -30], [50, 40], [-30, 40]]};
  const spiral = []; for (let t = 0; t <= 12 * 2 * Math.PI; t += .02) { const r = .5 + t * 1.2 / (2 * Math.PI); spiral.push([10 + r * Math.cos(t), 5 + r * .8 * Math.sin(t)]); }
  const s = R.begin(empty, new Map(), {net:"SIG", layer:"Top", start:[10, 5], width:.25, mode:"ignore", interactive:true});
  s.toggleFollow();
  let worst = 0, r;
  for (const p of spiral) { distanceOps = 0; r = s.move(p); worst = Math.max(worst, distanceOps); }
  assert.ok(head(r).length > 100, "a long followed head: " + head(r).length);
  // Decimation looks at most 16 raw points since the last kept one; loops are sought by bounding box first.
  assert.ok(worst <= 40, "distance queries in one move: " + worst);
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.stack || e)); }
}
if (failed) { process.exitCode = 1; throw Error(failed + " follow-me routing test(s) failed"); }
