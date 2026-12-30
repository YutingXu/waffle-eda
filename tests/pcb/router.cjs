"use strict";
// Interactive router engine: walkaround, push and shove, corner styles, gloss,
// sessions, headless routing and performance. Clearances are verified with an
// independent geometry checker, not the engine's own.
const assert = require("node:assert/strict");
const {segSeg} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/diffpair.js");
require("../../app/packages/pcb-routing/route-feel.js");
require("./dense-board.js");
const {now: timer} = require("../analysis/timing-check.js");
// Work spent by fn, read on the router's work clock (milliseconds of work at its reference rate).
const workMs = fn => { const c = R.core.clock(); const r = fn(); return [r, R.core.clock() - c]; };
const R = globalThis.WaffleRouter;
const cases = [];
const test = (name, run) => cases.push({name, run});

// ---------------------------------------------------------------- independent geometry
test("a route around an arc keeps its clearance to the arc, not to the arc's chords", () => {
  for (let k = 0; k < 40; k++) {
    const r = 1 + k * .25, arc = {kind:"arc", c:[0, 0], r, start:20 + k % 30, end:160 - k % 17, ccw:true}, points = Waffle.arcProjection(arc);
    const y = Math.sign(points[points.length >> 1][1]) * (r + .05), end = r + 1.5;
    const board = {kind:"pcb", outline:[[-20, -20], [20, -20], [20, 20], [-20, 20]], items:[{id:"arc", kind:"track", layer:"Top", net:"B", width:.2, arc, points, locked:true},
      ...[-end, end].map((x, i) => ({id:"p" + i, kind:"pad", x, y, w:.2, h:.2, shape:"round", layer:"Top", net:"SIG"}))]};
    const out = R.route(board, new Map(), {net:"SIG", from:[-end, y], to:[end, y], layer:"Top", width:.2});
    assert.ok(out.ok);
    // The whole arc bends away from the route, so the circle is the nearest copper.
    const gap = Math.min(...out.plan.add.flatMap(t => t.points.slice(1).map((p, i) => segSeg(t.points[i], p, [0, 0], [0, 0])))) - r - .2;
    assert.ok(gap > .2 - 1e-6, "radius " + r + ": " + gap);
  }
});
const minGap = (a, b) => Math.min(...a.slice(1).flatMap((p, i) => b.slice(1).map((q, j) => segSeg(a[i], p, b[j], q))));
test("a via and a shove keep their clearance to an arc, not to the arc's chords", () => {
  let vias = 0;
  for (let k = 0; k < 20; k++) {
    const r = 1 + k * .5, arc = {kind:"arc", c:[0, 0], r, start:20, end:160, ccw:true}, points = Waffle.arcProjection(arc), i = points.length >> 1;
    // Beside the middle of a chord, where the arc is farthest from it.
    const m = [(points[i][0] + points[i + 1][0]) / 2, (points[i][1] + points[i + 1][1]) / 2], l = Math.hypot(...m), bulge = r - l;
    const items = [{id:"arc", kind:"track", layer:"Top", net:"B", width:.2, arc, points, locked:true}], outline = [[-30, -30], [30, -30], [30, 30], [-30, 30]];
    for (const [off, ok] of [[-bulge / 2, false], [.0011, true]]) {
      const d = r + .1 + .2 + .3 + off, at = m.map(v => v / l * d);
      const s = R.begin({kind:"pcb", outline, items}, new Map(), {net:"SIG", layer:"Top", start:at.map(v => v * 1.3), mode:"walkaround"});
      s.move(at);
      assert.equal(!!s.addVia(at)?.ok, ok, "radius " + r + ", " + off); vias++;
    }
  }
  assert.equal(vias, 40);
  // Copper that may move: the route pushes an arc whose chords, but not the arc itself, are far enough from it.
  for (let k = 0; k < 12; k++) {
    const r = 1 + k * .5, arc = {kind:"arc", c:[0, 0], r, start:20, end:160, ccw:true}, points = Waffle.arcProjection(arc), i = points.length >> 1;
    const m = [(points[i][0] + points[i + 1][0]) / 2, (points[i][1] + points[i + 1][1]) / 2], l = Math.hypot(...m), u = [m[0] / l, m[1] / l];
    const d = r + .4 - (r - l) / 2, at = t => [u[0] * d - u[1] * t, u[1] * d + u[0] * t];
    const board = {kind:"pcb", outline:[[-30, -30], [30, -30], [30, 30], [-30, 30]], items:[{id:"arc", kind:"track", layer:"Top", net:"B", width:.2, arc, points}]};
    const out = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:at(-8), width:.2, mode:"push", corner:"any"}).move(at(8)), moved = out.pushed.find(x => x.id === "arc")?.points;
    const line = routeItems(out, "SIG")[0].points, gap = moved ? minGap(line, moved) : Math.min(...line.slice(1).map((p, j) => segSeg(line[j], p, [0, 0], [0, 0]))) - r;
    assert.ok(gap - .2 >= .2 - 1e-6, "radius " + r + ": " + (gap - .2) + " " + !!moved);
  }
});
test("independent segment distance handles crosses, touches and degeneracy", () => {
  const start = [0, 0], end = [4, 0];
  for (const [a, b, want] of [
    [[2, -1], [2, 1], 0], [[2, 0], [2, 1], 0], [[1, 0], [5, 0], 0],
    [[6, 0], [8, 0], 2], [[2, 3], [2, 3], 3]
  ]) assert.equal(segSeg(start, end, a, b), want);
});
const inPoly = (p, poly) => { let s = 0; for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; const c = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); if (c > 1e-12) s |= 1; else if (c < -1e-12) s |= 2; } return s !== 3; };
// Copper of an item as primitives: {segs:[[a,b]], r} or {poly, r:0}.
function shapes(item) {
  if (item.kind === "track") return item.points.slice(1).map((p, i) => ({a:item.points[i], b:p, r:item.width / 2}));
  if (item.kind === "via") return [{a:[item.x, item.y], b:[item.x, item.y], r:item.diameter / 2}];
  if (item.kind === "pad") {
    if (item.shape === "round" && item.w === item.h) return [{a:[item.x, item.y], b:[item.x, item.y], r:item.w / 2}];
    const c = Math.cos((item.angle || 0) * Math.PI / 180), s = Math.sin((item.angle || 0) * Math.PI / 180);
    const at = (x, y) => [item.x + x * c - y * s, item.y + x * s + y * c];
    return [{poly:[at(-item.w / 2, -item.h / 2), at(item.w / 2, -item.h / 2), at(item.w / 2, item.h / 2), at(-item.w / 2, item.h / 2)], r:0}];
  }
  return [];
}
function gap(x, y) {
  if (x.poly && y.poly) throw Error("unused");
  if (y.poly) [x, y] = [y, x];
  if (x.poly) {
    if (inPoly(y.a, x.poly) || inPoly(y.b, x.poly)) return -y.r;
    let m = Infinity; for (let i = 0; i < x.poly.length; i++) m = Math.min(m, segSeg(y.a, y.b, x.poly[i], x.poly[(i + 1) % x.poly.length]));
    return m - y.r;
  }
  return segSeg(x.a, x.b, y.a, y.b) - x.r - y.r;
}
const layersOf = i => i.kind === "via" || (i.kind === "pad" && i.drill > 0) ? ["Top", "Bottom", "Inner 1", "Inner 2"] : [i.layer || "Top"];
// Smallest (edge gap - required clearance) between copper of different nets.
function audit(items, clearance = 0.2) {
  let worst = Infinity, where = null;
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i], b = items[j];
    if (a.net && a.net === b.net) continue;
    if (!layersOf(a).some(l => layersOf(b).includes(l))) continue;
    for (const x of shapes(a)) for (const y of shapes(b)) {
      const g = gap(x, y) - clearance;
      if (g < worst) { worst = g; where = [a.id, b.id]; }
    }
  }
  return {worst, where};
}
function routeItems(result, net, extra = {}) {
  return result.preview.map((p, i) => ({id:"route" + i, kind:"track", points:p.points, width:p.width, layer:p.layer, net, ...extra}));
}
function withPushed(board, r) {
  const moved = new Map(r.pushed.map(p => [p.id, p]));
  return board.items.map(i => moved.has(i.id) ? {...i, ...moved.get(i.id)} : i);
}
const octilinear = pts => pts.every((p, i) => !i || (() => { const dx = Math.abs(p[0] - pts[i - 1][0]), dy = Math.abs(p[1] - pts[i - 1][1]); return dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6; })());
const orthogonal = pts => pts.every((p, i) => !i || Math.abs(p[0] - pts[i - 1][0]) < 1e-6 || Math.abs(p[1] - pts[i - 1][1]) < 1e-6);
const near = (a, b, tol = 1e-6) => Math.hypot(a[0] - b[0], a[1] - b[1]) < tol;

function obstacleBoard() {
  const items = [];
  for (let i = 0; i < 6; i++) items.push({id:"v" + i, kind:"via", x:4 + i * 2.2, y:(i % 2) * 1.2 - 0.6, diameter:.7, drill:.35, layer:"Multi", net:"N" + i});
  items.push({id:"vcc", kind:"track", points:[[17, -4], [17, 0.5], [19, 2.5]], width:.3, layer:"Top", net:"VCC"});
  items.push({id:"end", kind:"pad", x:24, y:0, w:1.2, h:.8, angle:30, shape:"rect", layer:"Top", net:"SIG"});
  items.push({id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"});
  return {kind:"pcb", items, outline:[[-3, -6], [28, -6], [28, 7], [-3, 7]]};
}

// ---------------------------------------------------------------- tests
test("the obstacle index respects track-only and via-only keepouts", () => {
  const board = {kind:"pcb", items:[2, 1].map((restrictions, index) => ({
    id:"restriction-" + index, kind:"graphic", layer:"Keepout", width:.25,
    points:[[index * 10, -1], [index * 10, 1]], keepoutRestrictions:restrictions
  }))};
  const world = R.world(board, new Map(), {revision:1});
  function hits(x, kind) {
    const count = R.core.candidates(world, x, 0, x, 0, .2, 0, 0, kind);
    return world.qb.subarray(0, count).some(f => R.core.fdist(world, f, x, 0, x, 0) <= .2);
  }
  assert.equal(hits(0, "track"), true);
  assert.equal(hits(0, "via"), false);
  assert.equal(hits(10, "track"), false);
  assert.equal(hits(10, "via"), true);
});

test("a via may cross an aperture in a plane, and not a keep-out there", () => {
  const blocked = extra => {
    const world = R.world({kind:"pcb", items:[{id:"k", kind:"graphic", layer:"Inner 1", keepout:true, width:.25, points:[[0, -1], [0, 1]], ...extra}]}, new Map(), {revision:1});
    return R.core.candidates(world, 0, 0, 0, 0, .2, 0, 127, "via") > 0;
  };
  assert.deepEqual([blocked({}), blocked({planeVoid:true})], [true, false]);
});

test("walkaround routes around vias and tracks, keeps clearance and reaches the pad", () => {
  const board = obstacleBoard();
  for (const corner of ["45", "90", "45arc", "90arc", "any"]) {
    const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, mode:"walkaround", corner});
    const r = s.move([24, 0]);
    assert.equal(r.status, "ok", corner);
    assert.ok(r.reached, corner + " auto-terminates on the same-net pad");
    const pts = r.preview[0].points;
    assert.ok(near(pts[0], [0, 0]) && near(pts.at(-1), [24, 0]), corner);
    const a = audit([...board.items, ...routeItems(r, "SIG")]);
    assert.ok(a.worst >= -1e-6, corner + " clearance shortfall " + a.worst + " at " + a.where);
    if (corner === "45") assert.ok(octilinear(pts), "45 degree corners");
    if (corner === "90") assert.ok(orthogonal(pts), "90 degree corners");
    if (corner === "45arc") assert.ok(pts.length > 8 && !octilinear(pts), "arcs are polylines");
    // The route really detours: the straight line would hit the vias.
    assert.ok(r.length > 24.2, corner);
  }
});

test("coincident route clicks produce no anchors or copper at board precision", () => {
  const board = Waffle.sheet("pcb", "Stationary route"), defs = new Map(), start = [1, 1];
  for (const mode of R.modes) {
    const session = R.begin(board, defs, {net:"SIG", layer:"Top", start, mode});
    for (const end of [start, [1.0000002, 1]]) {
      session.move(end);
      assert.equal(session.click().anchored, false, mode);
      assert.equal(session.state.anchors, 0, mode);
      assert.deepEqual(session.commit(), {add:[], remove:[], modify:[], length:0}, mode);
    }
    session.move([2, 1]);
    assert.equal(session.click().anchored, true, mode);
    session.move([2, 1]);
    assert.equal(session.click().anchored, false, mode);
    assert.deepEqual(session.commit().add.map(t => t.points), [[[1, 1], [2, 1]]], mode);
  }
  const retraced = R.begin(board, defs, {net:"SIG", layer:"Top", start, mode:"ignore"});
  for (const end of [[2, 1], start]) {
    retraced.move(end);
    assert.equal(retraced.click().anchored, true);
  }
  assert.deepEqual(retraced.commit(), {add:[], remove:[], modify:[], length:0}, "an entirely retraced leg leaves no copper");
  assert.equal(retraced.addVia().ok, true);
  assert.deepEqual(retraced.commit().add.map(item => item.kind), ["via"], "an explicit via still commits without a track");

  for (const method of ["walkaround", "grid"]) {
    const result = R.route(board, defs, {net:"SIG", from:start, to:[1.0000002, 1], method});
    assert.equal(result.ok, true, method);
    assert.deepEqual(result.plan.add, [], method);
    assert.deepEqual(result.points, [], method);
  }
});

test("a differential pair does not commit lanes that collapse at board precision", () => {
  const board = Waffle.sheet("pcb", "Stationary pair");
  const session = WaffleDiffPair.begin(board, new Map(), {
    pair:{name:"PAIR", positive:"P", negative:"N"}, startP:[1, .7], startN:[1, 1.3], width:.2, gap:.4
  });
  session.move([1.0000002, 1]);
  const empty = session.commit({head:true});
  assert.deepEqual([empty.add, empty.remove, empty.modify], [[], [], []]);
  session.cancel();
  session.move([2, 1]);
  const routed = session.commit({head:true});
  assert.deepEqual(routed.add.map(track => track.points), [[[1, .7], [2, .7]], [[1, 1.3], [2, 1.3]]]);
});

test("rounded corners keep the authored waypoint count at an exact tolerance boundary", () => {
  const radius=.002/(1-Math.SQRT1_2);
  const points=R.core.fillet([[0,0],[4,0],[4,6]],radius,null);
  assert.equal(points.length,4);
  assert.deepEqual(points.slice(0,2),[[0,0],[4-radius,0]]);
  assert.ok(near(points.at(-2),[4,radius],1e-12));
});

test("walkaround stops short when the cursor sits in another net's clearance", () => {
  const board = obstacleBoard();
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
  const r = s.move([10.6, 0.2]);   // inside via v3's clearance
  assert.equal(r.status, "blocked");
  assert.ok(audit([...board.items, ...routeItems(r, "SIG")]).worst >= -1e-6);
  // Board outline: the cursor outside the board blocks.
  assert.equal(s.move([40, 0]).status, "blocked");
});

test("stop at first obstacle truncates; ignore obstacles reports the violation", () => {
  const board = obstacleBoard();
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"stop"});
  let r = s.move([24, 0]);
  assert.equal(r.status, "blocked");
  const end = r.end;
  assert.ok(end[0] > 2 && end[0] < 4, "stops before the first via");
  assert.ok(audit([...board.items, ...routeItems(r, "SIG")]).worst >= -1e-6);
  s.setMode("ignore");
  r = s.move([24, 0]);
  assert.equal(r.status, "violation");
  assert.ok(near(r.end, [24, 0]));
});

test("push shoves a crossing track and a via while keeping every clearance", () => {
  const board = {kind:"pcb", items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"t", kind:"track", points:[[2, 3], [2, .6], [12, .6], [12, 3]], width:.25, layer:"Top", net:"A"},
    {id:"via", kind:"via", x:6, y:-0.3, diameter:.6, drill:.3, layer:"Multi", net:"B"},
    {id:"t2", kind:"track", points:[[-2, -2], [12, -2]], width:.25, layer:"Top", net:"C"}
  ], outline:[[-5, -6], [15, -6], [15, 6], [-5, 6]]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push", width:.25});
  // Head along y = 0.3 runs into track t (y = 0.6) clearance and the via.
  let r = s.move([10, 0.3]);
  assert.equal(r.status, "pushed");
  assert.ok(near(r.end, [10, 0.3]), "push keeps the cursor path");
  const ids = r.pushed.map(p => p.id).sort();
  assert.ok(ids.includes("t") && ids.includes("via"), "track and via moved: " + ids);
  const moved = withPushed(board, r);
  const a = audit([...moved, ...routeItems(r, "SIG")]);
  assert.ok(a.worst >= -1e-6, "clearance after push " + a.worst + " " + a.where);
  // The pushed track keeps its endpoints.
  const t = r.pushed.find(p => p.id === "t");
  assert.deepEqual(t.points[0], [2, 3]); assert.deepEqual(t.points.at(-1), [12, 3]);
  // Anchor, commit: the plan modifies the shoved items and adds the route.
  assert.ok(s.click().anchored);
  const plan = s.commit();
  assert.equal(plan.add.filter(i => i.kind === "track").length, 1);
  assert.deepEqual(plan.modify.map(m => m.id).sort(), ids);
  const copy = JSON.parse(JSON.stringify(board)), touched = [];
  copy.items.reverse();
  const after = R.apply(copy, plan, touched);
  assert.equal(after, copy);
  assert.deepEqual(touched.map(i => i.id).sort(), ids);
  for (const it of touched) assert.equal(it, copy.items.find(i => i.id === it.id));
  assert.equal(board.items.find(i => i.id === "t").points[1][1], .6);
  assert.ok(audit(after.items).worst >= -1e-6, "applied plan is clean");
});

test("applying a plan reports only destination items modified in place", () => {
  const track = {id:"track",kind:"track",points:[[0,0],[2,0]],width:.2};
  const duplicate = {...track,width:.3}, removed = {...track,id:"loop"};
  const added = {...track,id:"new"}, board = {kind:"pcb",items:[track,removed,duplicate]};
  const points = [[0,0],[2,1]], touched = [];
  R.apply(board, {modify:[{id:"track",points},{id:"new",width:.1}],remove:["loop"],add:[added]}, touched);
  assert.deepEqual(board.items, [track,duplicate,added]);
  assert.equal(touched.length, 1);
  assert.equal(touched[0], duplicate);
  assert.deepEqual(track.points, [[0,0],[2,0]]);
  assert.deepEqual(duplicate.points, points);
  assert.notEqual(duplicate.points[0], points[0]);
  assert.equal(added.width, .2);
});

test("an unresolved via span still guards the interactive route", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  const copper = ["Top", "Inner 1", "Inner 2", "Bottom"];
  const board = {kind:"pcb", items:[], stackup:WaffleStackup.build(Array(4).fill("Signal"))};
  const defs = new Map(), rules = {clearance:.05, trackWidth:.08};
  for (const [fromLayer, toLayer, occupied, strict] of [
    ["Top", "Inner 1", copper.slice(0,2), true],
    ["Inner 2", "Inner 1", copper.slice(1,3), true],
    ["Inner 1", "Inner 1", ["Inner 1"], false],
    ["Inner 1", undefined, copper, false],
    ["Top", "Unknown", copper, false],
    [undefined, undefined, copper, true]
  ]) {
    for (const stackMode of ["simple", "full"]) {
      const via = {id:"legacy-via", kind:"via", x:0, y:0, net:"OTHER", diameter:1.2, drill:.28, layer:"Multi", fromLayer, toLayer, stackMode};
      board.items = [via];
      assert.equal(!!WaffleLayers.copperSpan(via), strict);
      for (const layer of copper) {
        const route = R.begin(board, defs, {net:"SIGNAL", layer, start:[-3,0], width:.08, mode:"stop", corner:"any", rules});
        const result = route.move([3,0]), blocked = occupied.includes(layer);
        assert.equal(result.status, blocked ? "blocked" : "ok", [stackMode,fromLayer,toLayer,layer].join(" "));
        assert.equal(near(result.end,[3,0]), !blocked);
      }
    }
  }
});

test("the live router preserves variable via lands when it shoves the owner", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  require("../../app/kernel/transactions/undo-store.js");
  const via={id:"layered-via",kind:"via",x:0,y:0,layer:"Multi",net:"OTHER",diameter:1.2,drill:.28,
    fromLayer:"Top",toLayer:"Inner 2",stackMode:"full",padStack:{Top:{diameter:1.2,shape:"rect"},"Inner 1":{diameter:.4},"Inner 2":{diameter:0}}};
  const board={kind:"pcb",id:"via-board",name:"Via board",items:[via],stackup:WaffleStackup.build(Array(4).fill("Signal"))};
  const defs=new Map(), rules={clearance:.05,trackWidth:.08};
  const session=(layer,y,mode="stop",world)=>R.begin(board,defs,{net:"SIGNAL",layer,start:[-3,y],width:.08,
    mode,corner:"any",rules,world,pushBudgetMs:35,moveBudgetMs:35});
  for (const [layer,y,expected] of [["Top",.4,"blocked"],["Inner 1",.4,"ok"],["Inner 1",0,"blocked"],["Inner 2",.4,"ok"],["Inner 2",0,"blocked"],["Bottom",0,"ok"]]) {
    const r=session(layer,y).move([3,y]);
    assert.equal(r.status,expected,layer+" via obstacle at y="+y);
    assert.equal(near(r.end,[3,y]),expected==="ok");
  }
  const world=R.core.buildWorld(board,defs,false), route=session("Inner 1",0,"push",world);
  const checker=R.core.rulesFor(board,rules), corner=[[.55,.55],[.65,.55]];
  assert.equal(R.check(world,checker,{net:"SIGNAL",layer:"Top",width:.08,points:corner}).ok,false,"square Top corner");
  const moved=route.move([3,0]), next=moved.pushed.find(p=>p.id===via.id);
  assert.ok(next&&moved.status==="pushed","the real preview moves the via");
  assert.equal(next.diameter,via.diameter,"preview retains the nominal diameter");
  function clears(w,layer,d) {
    const y=next.y+(next.y<0?-d:d), points=[[next.x-.8,y],[next.x+.8,y]];
    return R.check(w,checker,{net:"SIGNAL",layer,width:.08,points}).ok;
  }
  assert.equal(clears(world,"Inner 1",.4),true,"transient inner obstacle keeps the narrow land");
  assert.equal(clears(world,"Top",.4),false,"transient Top obstacle keeps the large land");
  assert.deepEqual([.1,.4].map(d=>clears(world,"Inner 2",d)),[false,true],"the barrel without a land moves along");
  assert.ok(route.click().anchored);
  const original = Waffle.clone(via), plan=route.commit(), U=WaffleUndoStore, J = WaffleJournal, history=[], future=[];
  const project={format:"atrium",version:1,name:"Via stack",documents:[board],library:[]};
  try {
    U.mark(project); U.prime();
    const before=U.mark(project);
    assert.deepEqual(Object.keys(plan.modify[0]).sort(),["id","x","y"],"the plan moves the via without rewriting its dimensions");
    const touched=[];
    R.apply(board,plan,touched); U.checkpoint(history,future,before,"Route");
    J.record(project,{doc:board,items:touched});
    const native=board.items.find(p=>p.id===via.id);
    assert.deepEqual(native.padStack,original.padStack);
    assert.equal(native.diameter,original.diameter);
    const rebuilt=R.core.buildWorld(board,defs,false);
    assert.equal(clears(rebuilt,"Inner 1",.4),true,"committed inner row");
    assert.equal(clears(rebuilt,"Top",.4),false,"committed Top row");
    const routed = Waffle.clone(board.items);
    assert.ok(U.jump(history,future,U.mark(project),-1)); J.record(project);
    assert.deepEqual(board.items,[original],"Undo restores the original layered via and removes the trace");
    assert.ok(U.jump(history,future,U.mark(project),1)); J.record(project);
    assert.deepEqual(board.items,routed,"Redo restores the trace and displaced via");
  } finally { U.reset(); }
});

test("on back-drilled layers the live router keeps clear of the bore, not of the land that was there", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  const via={id:"bd-via",kind:"via",x:0,y:0,layer:"Multi",net:"OTHER",diameter:1.2,drill:.3,
    backdrill:{from:"bottom",toLayer:"Inner 1",stubMax:.1,diameter:.5}};
  const board={kind:"pcb",id:"bd-board",name:"BD",items:[via],stackup:WaffleStackup.build(Array(4).fill("Signal"))};
  const defs=new Map(), rules={clearance:.05,trackWidth:.08};
  const session=(layer,y)=>R.begin(board,defs,{net:"SIGNAL",layer,start:[-3,y],width:.08,
    mode:"stop",corner:"any",rules,pushBudgetMs:35,moveBudgetMs:35});
  for (const [layer,y,expected] of [["Top",.4,"blocked"],["Inner 1",.4,"blocked"],["Inner 2",.4,"ok"],["Bottom",.4,"ok"],["Inner 2",0,"blocked"],["Bottom",0,"blocked"]]) {
    const r=session(layer,y).move([3,y]);
    assert.equal(r.status,expected,layer+" back-drilled via at y="+y);
  }
});

// A step: a short segment between two turns of opposite sense (the hull-corner sawtooth).
function steps(pts, short) {
  let n = 0;
  const turn = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]));
  for (let i = 1; i + 2 < pts.length; i++) {
    const t1 = turn(pts[i - 1], pts[i], pts[i + 1]), t2 = turn(pts[i], pts[i + 1], pts[i + 2]);
    if (t1 && t2 && t1 !== t2 && Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) < short) n++;
  }
  return n;
}
// Work is counted, not timed, so a measured amount repeats on every machine. A band of 1.5x either side of the measured
// value fails when the budget stops holding (more work) and when the work clock stops counting (none).
const nearWork = (got, measured, what) => assert.ok(got > measured / 1.5 && got < measured * 1.5, what + ": " + got.toFixed(3) + " ms of work, measured " + measured);
const busBoard = (n, extra = []) => ({kind:"pcb", items:[...Array.from({length:n}, (_, k) => ({id:"b" + k, kind:"track", layer:"Top", width:.2, net:"B" + k, points:[[0, k * .45], [12, k * .45]]})), ...extra]});
// The y at which a shoved bus track crosses the vertical line at x.
const yAt = (pts, x) => { for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i]; if ((a[0] - x) * (b[0] - x) <= 0 && a[0] !== b[0]) return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); } return null; };

test("push: a crossed bus nests around the route's tip in order, tidy and clean", () => {
  for (const [start, cursor] of [[[6, -3], [6, 1.1]], [[3, -3], [6.2, .9]]]) {
    const board = busBoard(5);
    const s = R.begin(board, new Map(), {net:"S", layer:"Top", start, mode:"push", rules:{clearance:.2}, width:.2});
    const r = s.move(cursor);
    assert.equal(r.status, "pushed", "pushed from " + start);
    assert.equal(r.pushed.length, 5, "every bus track moves");
    for (const p of r.pushed) {
      const k = +p.id.slice(1);
      assert.deepEqual([p.points[0], p.points.at(-1)], [[0, k * .45], [12, k * .45]], "ends fixed");
      assert.ok(octilinear(p.points), p.id + " octilinear");
      assert.equal(steps(p.points, .3), 0, p.id + " has no sawtooth steps: " + JSON.stringify(p.points));
      // Never wrapped around the route's start (below it): the bump goes over the tip.
      assert.ok(Math.min(...p.points.map(q => q[1])) >= -1e-6, p.id + " stays above its row");
      assert.ok(p.points.length <= 10, p.id + " " + p.points.length + " vertices");
    }
    // The bus keeps its order over the tip.
    const over = r.pushed.sort((a, b) => a.id.localeCompare(b.id)).map(p => yAt(p.points, cursor[0]));
    for (let i = 1; i < over.length; i++) assert.ok(over[i] > over[i - 1] + .399, "order kept " + over);
    const a = audit([...withPushed(board, r), ...routeItems(r, "S")]);
    assert.ok(a.worst >= -1e-6, "clearance " + a.worst + " " + a.where);
  }
});

test("push: a shoved differential pair keeps its gap around the bump", () => {
  // USB_P / USB_N coupled at 0.3 mm gap (more than the 0.15 mm clearance); a route's tip pushes both.
  const pair = [["USB_P", 0], ["USB_N", .45]].map(([net, y]) => ({id:net, kind:"track", layer:"Top", width:.15, net, points:[[0, y], [12, y]]}));
  const board = {kind:"pcb", items:pair};
  const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[6, -3], mode:"push", rules:{clearance:.15, gap:.3}, width:.2});
  const r = s.move([6, .2]);
  assert.equal(r.status, "pushed");
  const [P, N] = ["USB_P", "USB_N"].map(id => r.pushed.find(p => p.id === id).points);
  let m = Infinity;
  for (let i = 1; i < P.length; i++) for (let j = 1; j < N.length; j++) m = Math.min(m, segSeg(P[i - 1], P[i], N[j - 1], N[j]) - .15);
  assert.ok(m >= .3 - 1e-6, "pair gap kept: " + m);
  assert.ok(Math.min(...P.map(q => q[1]), ...N.map(q => q[1])) >= -1e-6, "both go over the tip, not round the route's start");
  assert.ok(audit([...withPushed(board, r), ...routeItems(r, "S")], .15).worst >= -1e-6);
});

test("push: shoving a 16-track bus stays linear and within the default budget", () => {
  const board = busBoard(16);
  for (const t of board.items) t.points = [[0, t.points[0][1]], [40, t.points[0][1]]];
  // Generous budgets, so the moves show the work they need; that still has to fit the default 5 ms push budget.
  const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[18, -4], mode:"push",
    rules:{clearance:.2}, width:.2, pushBudgetMs:50, moveBudgetMs:50});
  const work = [];
  let last;
  try {
    for (let i = 0; i <= 60; i++) {
      const y = -2 + 9 * i / 60, [r, w] = workMs(() => s.move([20, y]));
      last = r;
      if (i <= 12) continue;
      assert.equal(last.status, "pushed", "tip at y " + y.toFixed(2));
      work.push(w);
    }
    assert.equal(last.pushed.length, 16);
    assert.ok(audit([...withPushed(board, last), ...routeItems(last, "S")]).worst >= -1e-6);
    for (const p of last.pushed) assert.equal(steps(p.points, .3), 0, p.id);
  } finally { s.cancel(); }
  const worst = Math.max(...work);
  console.log("  16-track bus push: worst move " + worst.toFixed(2) + " ms of work");
  nearWork(worst, .9, "worst bus push");
});

test("push falls back to walkaround when immovable copper blocks it", () => {
  const board = {kind:"pcb", items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"pad", kind:"pad", x:5, y:0, w:1.5, h:1.5, shape:"rect", layer:"Top", net:"GND"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push"});
  const r = s.move([10, 0]);
  assert.equal(r.status, "ok");
  assert.equal(r.pushed.length, 0);
  assert.ok(r.length > 10.05, "walked around the pad");
  assert.ok(audit([...board.items, ...routeItems(r, "SIG")]).worst >= -1e-6);
});

test("hug and push: hugs when the detour is small, pushes when it is large", () => {
  const board = {kind:"pcb", items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"wall", kind:"track", points:[[5, -20], [5, 20]], width:.25, layer:"Top", net:"A"},
    {id:"via", kind:"via", x:2.5, y:0, diameter:.5, drill:.25, layer:"Multi", net:"B"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"hug"});
  let r = s.move([4, 0]);
  assert.equal(r.status, "ok", "small detour around the via is hugged");
  assert.equal(r.pushed.length, 0);
  r = s.move([7, 0]);
  assert.equal(r.status, "pushed", "the long wall is pushed rather than walked around");
  assert.ok(audit([...withPushed(board, r), ...routeItems(r, "SIG")]).worst >= -1e-6);
});

test("keep-outs and the board edge are obstacles", () => {
  const board = {kind:"pcb", items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"k", kind:"graphic", points:[[3, -3], [5, -3], [5, 3], [3, 3]], closed:true, fill:true, width:0, layer:"Keepout"}
  ], outline:[[-2, -4], [10, -4], [10, 4], [-2, 4]]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround", width:.2, rules:{clearance:.2, edgeClearance:.3}});
  const r = s.move([8, 0]);
  assert.equal(r.status, "ok");
  for (const p of r.preview[0].points) {
    assert.ok(!(p[0] > 3 - .1 + 1e-6 && p[0] < 5 + .1 - 1e-6 && Math.abs(p[1]) < 3 + .1 - 1e-6), "outside the keep-out: " + p);
    assert.ok(Math.abs(p[1]) <= 4 - .3 - .1 + 1e-6, "edge clearance kept: " + p);
  }
  const pts = r.preview[0].points;
  for (let i = 1; i < pts.length; i++) {
    const g = segSeg(pts[i - 1], pts[i], [3, -3], [5, -3]), h = segSeg(pts[i - 1], pts[i], [3, 3], [5, 3]);
    assert.ok(Math.min(g, h) >= .1 - 1e-6 || pts[i - 1][0] > 5.1 || pts[i][0] < 2.9);
  }
});

test("per-net clearance comes from WaffleRules.query when present", () => {
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {query(board, type, ctx) {
    if (type === "clearance") return (ctx.net === "HV" || ctx.net2 === "HV") ? {min:1.0} : 0.2;
    if (type === "width") return {min:.1, preferred:.3, max:2};
    return null;
  }};
  try {
    const board = {kind:"pcb", items:[
      {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
      {id:"hv", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"HV"}
    ]};
    const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
    assert.equal(s.state.width, .3, "preferred width from the rule");
    const r = s.move([10, 0]);
    assert.ok(audit([...board.items, ...routeItems(r, "SIG")], 1.0).worst >= -1e-6, "HV clearance of 1 mm kept");
    const p = R.presets(board, "SIG");
    assert.ok(p.widths.includes(.3) && p.widths[0] >= .1 && p.widths.at(-1) <= 2);
  } finally { globalThis.WaffleRules = saved; }
});

test("version 2 rules from rules.js: net clearance, preferred width, via style and pair rules", () => {
  const saved = globalThis.WaffleRules;
  delete globalThis.WaffleRules;
  require("../../app/packages/drc/rules.js");
  const Rules = globalThis.WaffleRules;
  try {
    const set = Rules.create();
    const base = set.list.find(r => r.type === "clearance");
    set.list.unshift({...JSON.parse(JSON.stringify(base)), id:"hv", name:"HV", priority:1, scope:{kind:"net", value:"HV"}, scope2:{kind:"all"}, gap:1});
    set.list.forEach((r, i) => { if (r !== set.list[0] && r.type === "clearance") r.priority = 2; });
    for (const r of set.list) {
      if (r.type === "width") Object.assign(r, {min:.1, preferred:.3, max:2});
      if (r.type === "viaStyle") Object.assign(r, {diameterPreferred:.55, holePreferred:.3});
      if (r.type === "diffPairsRouting") Object.assign(r, {widthPreferred:.12, gapPreferred:.18});
    }
    set.diffPairs = [{name:"USB", positive:"D+", negative:"D-"}];
    const board = {kind:"pcb", rules:set, items:[
      {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
      {id:"hv", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"HV"},
      {id:"lv", kind:"via", x:9, y:.9, diameter:.6, drill:.3, layer:"Multi", net:"LV"}
    ]};
    const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
    assert.equal(s.state.width, .3);
    assert.deepEqual(s.state.via, {diameter:.55, drill:.3});
    const r = s.move([12, 0]);
    assert.equal(r.status, "ok");
    const items = [...board.items, ...routeItems(r, "SIG")];
    assert.ok(audit(items.filter(i => i.id !== "lv"), 1).worst >= -1e-6, "1 mm to HV");
    assert.ok(audit(items.filter(i => i.id !== "hv"), .2).worst >= -1e-6, "0.2 mm to LV");
    const dp = R.core.rulesFor(board).diffPair("D+", "D-", "USB", "Top");
    assert.equal(dp.width, .12); assert.equal(dp.gap, .18);
    // A track of a pair takes the width limits the check holds it to: Width's, as no rule of this board came from Altium.
    const widths = net => { const {min, preferred, max} = R.core.rulesFor(board).width(net, "Top"); return [min, preferred, max]; };
    assert.deepEqual([widths("D+"), widths("SIG")], [[.1, .3, 2], [.1, .3, 2]]);
  } finally { globalThis.WaffleRules = saved; }
});

test("legacy board.rules net overrides are honoured", () => {
  const board = {kind:"pcb", rules:{format:"atrium-rules", version:1, units:"mm", defaults:{clearance:.2, trackWidth:.15, viaDrill:.3}, nets:{GND:{clearance:.6}}}, items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"g", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"GND"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
  const r = s.move([10, 0]);
  assert.ok(audit([...board.items, ...routeItems(r, "SIG")], .6).worst >= -1e-6);
});

test("neck-down: a wide track into a fine-pitch pad finishes at the Width rule minimum", () => {
  // QFN-like row: 0.2 mm pads at 0.4 mm pitch; the middle one is ours. 0.35 mm does not fit between
  // its neighbours with 0.15 mm clearance; the rule's 0.2 mm minimum does.
  const pads = Array.from({length:5}, (_, k) => ({id:"p" + k, kind:"pad", x:(k - 2) * .4, y:0, w:.2, h:.8, shape:"rect", layer:"Top", net:k === 2 ? "SIG" : "N" + k}));
  const board = {kind:"pcb", items:[...pads, {id:"s", kind:"pad", x:0, y:-6, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}]};
  // Clearance and Width rules through WaffleRules.resolver.
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {resolver:() => (type, ctx) => type === "clearance" ? {value:.15} : type === "width" ? {min:.2, preferred:.35, max:1} : undefined};
  try {
    for (const mode of ["walkaround", "push", "hug"]) {
      const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, -6], mode});
      assert.equal(s.state.width, .35);
      const r = s.move([0, 0]);
      assert.equal(r.status, "ok", mode);
      assert.ok(r.reached, mode + " reaches the pad");
      const neck = r.preview.find(p => p.neck);
      assert.ok(neck, mode + " necks down"); assert.equal(neck.width, .2);
      assert.ok(R.core.pathLength(neck.points) <= 1.5 + 1e-9, "a short neck " + R.core.pathLength(neck.points));
      assert.equal(r.preview.find(p => p.head && !p.neck).width, .35, "full width up to the neck");
      const clean = tracks => board.items.every(pad => audit([pad, ...tracks], .15).worst >= -1e-6);
      assert.ok(clean(r.preview.map((p, i) => ({id:"r" + i, kind:"track", points:p.points, width:p.width, layer:"Top", net:"SIG"}))), mode + " clean");
      const c = s.click(); assert.ok(c.done, "the click finishes on the pad");
      const plan = s.commit();
      assert.deepEqual(plan.add.map(t => t.width).sort(), [.2, .35]);
      assert.ok(clean(plan.add), mode + " committed clean");
    }
    // Off: the head stops short instead.
    const off = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, -6], neckDown:false});
    assert.ok(!off.move([0, 0]).reached);
    // A rule's neck length (the impedance neck-down budget) replaces the default: too short a budget, no neck.
    // (A new board object each time: rules are cached per board.)
    globalThis.WaffleRules = {resolver:() => (type, ctx) => type === "clearance" ? {value:.15} : type === "width" ? {min:.2, preferred:.35, max:1, neckLength:.05} : undefined};
    assert.ok(!R.begin({...board}, new Map(), {net:"SIG", layer:"Top", start:[0, -6]}).move([0, 0]).reached, "a neck longer than the rule's neck length is not made");
    globalThis.WaffleRules = {resolver:() => (type, ctx) => type === "clearance" ? {value:.15} : type === "width" ? {min:.2, preferred:.35, max:1, neckLength:1} : undefined};
    assert.ok(R.begin({...board}, new Map(), {net:"SIG", layer:"Top", start:[0, -6]}).move([0, 0]).reached, "within the rule's neck length");
  } finally { globalThis.WaffleRules = saved; }
});

test("walkaround keeps its side under hand jitter and switches when the cursor really crosses", () => {
  const sideOf = pts => { const o = pts[0]; let a = 0; for (let i = 1; i < pts.length; i++) a += (pts[i - 1][0] - o[0]) * (pts[i][1] - o[1]) - (pts[i][0] - o[0]) * (pts[i - 1][1] - o[1]); return Math.abs(a) < 1e-6 ? 0 : Math.sign(a); };
  let seed = 5; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const board = {kind:"pcb", items:[{id:"v", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"V"},
    {id:"p", kind:"pad", x:0, y:-.3, w:.3, h:.3, shape:"round", layer:"Top", net:"D_P"}, {id:"n", kind:"pad", x:0, y:.3, w:.3, h:.3, shape:"round", layer:"Top", net:"D_N"}]};
  const single = {kind:"pcb", items:[board.items[0]]};
  const s = R.begin(single, new Map(), {net:"S", layer:"Top", start:[0, 0], mode:"walkaround", rules:{clearance:.2}, width:.2});
  let flips = 0, last = 0;
  for (let i = 0; i < 150; i++) {
    const r = s.move([6.5 + i * .04, (rnd() - .5) * .1]);
    assert.equal(r.status, "ok");
    const sd = sideOf(r.preview.find(p => p.head).points);
    if (last && sd && sd !== last) flips++;
    if (sd) last = sd;
  }
  assert.equal(flips, 0, "no flips under ±0.05 mm jitter");
  // A deliberate sweep across the via's axis switches once, just past it.
  const t = R.begin(single, new Map(), {net:"S", layer:"Top", start:[0, 0], mode:"walkaround", rules:{clearance:.2}, width:.2});
  const switches = [];
  last = 0;
  for (let i = 0; i <= 60; i++) { const y = -1.5 + i * .05, sd = sideOf(t.move([8, y]).preview.find(p => p.head).points); if (last && sd && sd !== last) switches.push(y); if (sd) last = sd; }
  assert.equal(switches.length, 1, "one switch " + switches);
  assert.ok(switches[0] > 0 && switches[0] < .5, "past the axis " + switches[0]);
  // The diff pair's centreline is just as steady.
  const DPc = globalThis.WaffleDiffPair;
  const ps = DPc.begin(board, new Map(), {pair:{name:"D", positive:"D_P", negative:"D_N"}, layer:"Top", start:[0, -.3], gap:.15, width:.15, rules:{clearance:.2}});
  flips = 0; last = 0;
  for (let i = 0; i < 150; i++) {
    const r = ps.move([8 + i * .03, (rnd() - .5) * .1]), cl = r.centre?.at(-1);
    if (r.status !== "ok" || !cl || cl.length < 2) continue;
    const sd = sideOf(cl); if (last && sd && sd !== last) flips++; if (sd) last = sd;
  }
  assert.equal(flips, 0, "pair: no flips");
});

test("energy: a repeated cursor point reuses the result; any change recomputes", () => {
  const board = obstacleBoard();
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push"});
  const a = s.move([10, .3]), b = s.move([10, .3]);
  assert.equal(a, b, "same point: the cached preview");
  s.setCorner("90");
  const c = s.move([10, .3]);
  assert.notEqual(c, b); assert.equal(c.corner, "90");
  assert.notEqual(s.move([10.1, .3]), c, "a new point recomputes");
  s.setVia({diameter:.5, drill:.25});
  assert.equal(s.move([10.1, .3]).via.diameter, .5, "a via style change shows");
  // Something else resetting the shared routing world invalidates the cache too.
  const d = s.move([10.1, .3]); s.world.scene.reset();
  assert.notEqual(s.move([10.1, .3]), d);
  const DPc = globalThis.WaffleDiffPair;
  if (DPc) {
    const pb = {kind:"pcb", items:[{id:"p", kind:"pad", x:0, y:-.5, w:.6, h:.6, shape:"round", layer:"Top", net:"U_P"}, {id:"n", kind:"pad", x:0, y:.5, w:.6, h:.6, shape:"round", layer:"Top", net:"U_N"}]};
    const ps = DPc.begin(pb, new Map(), {net:"U_P", layer:"Top", start:[0, -.5], gap:.2, width:.2, rules:{clearance:.2}});
    const x = ps.move([8, 2]); assert.equal(ps.move([8, 2]), x); ps.setGap(.25); assert.notEqual(ps.move([8, 2]), x);
  }
});

test("session: click anchors, back retracts, corner/mode cycling, layer switch drops a via", () => {
  const board = obstacleBoard();
  board.items.push({id:"bend", kind:"pad", x:10, y:5, w:1, h:1, shape:"round", drill:.5, layer:"Multi", net:"SIG"});
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
  assert.equal(s.cycleMode(), "push"); assert.equal(s.cycleMode(), "hug"); assert.equal(s.cycleMode(), "stop");
  assert.equal(s.cycleMode(), "ignore"); assert.equal(s.cycleMode(), "walkaround");
  assert.equal(s.cycleCorner(), "45arc"); assert.equal(s.cycleCorner(), "90"); assert.equal(s.cycleCorner(-1), "45arc"); s.setCorner("45");
  s.move([2, 3]); assert.ok(s.click().anchored);
  let r = s.move([6, 3]);
  assert.equal(r.preview.length, 2, "anchored track plus head");
  assert.ok(s.click().anchored);
  assert.ok(s.back(), "Backspace retracts");
  r = s.move([6, 3]);
  assert.equal(r.preview.length, 2);
  const sw = s.switchLayer("Bottom");
  assert.ok(sw.ok, sw.message);
  assert.equal(s.state.layer, "Bottom");
  r = s.move([10, 5]);
  assert.ok(r.reached, "reaches the through-hole pad on Bottom");
  assert.equal(r.vias.length, 1);
  assert.equal(r.preview.at(-1).layer, "Bottom");
  const done = s.click();
  assert.ok(done.done);
  const plan = s.commit();
  assert.deepEqual(plan.add.map(i => i.kind + ":" + (i.layer || "")).sort(), ["track:Bottom", "track:Top", "via:Multi"]);
  const via = plan.add.find(i => i.kind === "via");
  const top = plan.add.find(i => i.layer === "Top"), bottom = plan.add.find(i => i.layer === "Bottom");
  assert.ok(near(top.points.at(-1), [via.x, via.y]) && near(bottom.points[0], [via.x, via.y]), "tracks meet at the via");
  assert.ok(audit([...board.items, ...plan.add]).worst >= -1e-6);
  // Width and via presets.
  const w0 = s.state.width;
  assert.ok(s.nextWidth() > w0);
  assert.notDeepEqual(s.nextVia(), {diameter:.6, drill:.3});
});

test("Ctrl+Click auto-complete routes to a distant pad; addVia keeps the layer", () => {
  const board = {kind:"pcb", items:[
    {id:"u", kind:"track", points:[[2, -4], [10, -4], [10, 4], [2, 4]], width:.4, layer:"Top", net:"GND"},
    {id:"a", kind:"pad", x:6, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:20, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}], outline:[[-3, -10], [25, -10], [25, 10], [-3, 10]]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[6, 0]});
  const c = s.complete([20, 0]);
  assert.ok(c.ok && c.done, "completed onto the pad");
  const plan = s.commit();
  assert.ok(audit([...board.items, ...plan.add]).worst >= -1e-6);

  const hovered = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[6, 0]});
  assert.ok(hovered.move([20, 0]).reached, "the preview already reaches the pad");
  const finished = hovered.complete([20, 0]);
  assert.ok(finished.ok && finished.done, "Ctrl+Click finishes a preview that reaches its target");
  assert.equal(hovered.state.anchors, 1, "the target does not add a zero-length anchor");
  assert.ok(hovered.complete([20, 0]).done, "the anchored endpoint already meets the target");
  assert.equal(hovered.state.anchors, 1);
  assert.ok(hovered.commit().length > 0);

  const stationary = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[6, 0]});
  assert.equal(stationary.complete([6, 0]).done, false, "the start pad alone does not make a route");
  assert.deepEqual(stationary.commit().add, []);

  const s2 = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[6, 0]});
  s2.move([7, 0]);
  const v = s2.addVia();
  assert.ok(v.ok); assert.equal(s2.state.layer, "Top");
  assert.equal(s2.move([8, 1]).vias.length, 1);
});

test("via placement cannot rely on a shove from a stationary preview", () => {
  const board = {kind:"pcb", items:[
    {id:"crossing", kind:"track", points:[[-3, 0], [3, 0]], width:.15, layer:"Top", net:"OTHER"}
  ]};
  for (const place of [session => session.addVia(), session => session.switchLayer("Bottom")]) {
    const session = R.begin(board, new Map(), {
      net:"SIG", layer:"Top", start:[0, 0], mode:"push", width:1.2,
      viaStyle:{diameter:.4, drill:.2}, rules:{clearance:.2}, moveBudgetMs:100, pushBudgetMs:100
    });
    assert.equal(session.move([0, 0]).pushed.length, 1, "the preview temporarily clears the crossing");
    assert.equal(place(session).ok, false, "the original track still obstructs the via");
    assert.equal(session.state.layer, "Top");
    assert.equal(session.state.anchors, 0);
    assert.deepEqual(session.commit(), {add:[], remove:[], modify:[], length:0});
  }
});

test("a via that does not fit backs off along the route", () => {
  const board = {kind:"pcb", items:[
    {id:"start", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"track", points:[[6, -3], [6, 3]], width:.25, layer:"Bottom", net:"X"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
  s.move([6, 0]);
  const sw = s.switchLayer("Bottom");
  assert.ok(sw.ok);
  assert.ok(sw.via.x <= 6 - .125 - .3 - .2 + 1e-6, "via clears the bottom track: " + sw.via.x);
});

test("commit removes a redundant same-net loop", () => {
  const board = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"old", kind:"track", points:[[0, 0], [0, 4], [10, 4], [10, 0]], width:.25, layer:"Top", net:"SIG"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
  const r = s.move([10, 0]);
  assert.ok(r.reached);
  s.click();
  const plan = s.commit();
  assert.deepEqual(plan.remove, ["old"]);
});

test("commit removes redundant chains of pieces and vias, and keeps branched or locked ones", () => {
  const pads = [
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}
  ];
  const track = (id, points, layer = "Top", extra = {}) => ({id, kind:"track", points, width:.25, layer, net:"SIG", ...extra});
  const via = (id, x, y) => ({id, kind:"via", x, y, diameter:.6, drill:.3, layer:"Multi", net:"SIG"});
  const removed = items => {
    const s = R.begin({kind:"pcb", items:[...pads, ...items]}, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
    assert.ok(s.move([10, 0]).reached); s.click();
    return s.commit().remove.sort();
  };
  const pieces = (lock = {}) => [track("o1", [[0, 0], [0, 4], [5, 4]]), track("o2", [[5, 4], [10, 4], [10, 0]], "Top", lock)];
  assert.deepEqual(removed(pieces()), ["o1", "o2"], "two pieces end to end");
  assert.deepEqual(removed(pieces({locked:true})), [], "a locked piece keeps the chain");
  assert.deepEqual(removed([...pieces(), track("stub", [[5, 4], [5, 7]])]), [], "a branch at the joint keeps the chain");
  const viaLoop = [track("t1", [[0, 0], [0, 4], [3, 4]]), via("v1", 3, 4), track("b1", [[3, 4], [7, 4]], "Bottom"), via("v2", 7, 4), track("t2", [[7, 4], [10, 4], [10, 0]])];
  assert.deepEqual(removed(viaLoop), ["b1", "t1", "t2", "v1", "v2"], "a loop through vias and the bottom layer");
  assert.deepEqual(removed([...viaLoop, track("b2", [[7, 4], [7, 8]], "Bottom")]), [], "a third track on a via keeps the chain");
  assert.deepEqual(removed([...viaLoop, {id:"mid", kind:"pad", x:5, y:4, w:.5, h:.5, shape:"round", layer:"Bottom", net:"SIG"}]), [], "a pad inside the chain keeps it");
  // A stitching via that feeds a same-net pour (its outline; shelved too) keeps its chain.
  const viaChain = [track("o1", [[0, 0], [0, 4], [5, 4]]), via("v", 5, 4), track("o2", [[5, 4], [10, 4], [10, 0]])];
  const pour = extra => ({id:"pour", kind:"polygon", net:"SIG", layer:"Bottom", points:[[2, 2], [8, 2], [8, 8], [2, 8]], closed:true, ...extra});
  assert.deepEqual(removed(viaChain), ["o1", "o2", "v"]);
  assert.deepEqual(removed([...viaChain, pour()]), [], "the via feeds the Bottom pour");
  assert.deepEqual(removed([...viaChain, pour({shelved:true})]), [], "a shelved pour counts");
  assert.deepEqual(removed([...viaChain, pour({net:"GND"})]), ["o1", "o2", "v"], "another net's pour does not");
  // Teardrops, locked vias, meanders and differential pairs keep the chain.
  const tear = {id:"td", kind:"graphic", points:[[5, 4], [4.2, 4.25], [4.2, 3.75]], closed:true, fill:true, width:0, layer:"Top", net:"SIG", teardrop:true, groupId:"teardrop:v"};
  assert.deepEqual(removed([...viaChain, tear]), [], "a teardrop on the via");
  assert.deepEqual(removed([viaChain[0], {...viaChain[1], locked:true}, viaChain[2]]), [], "a locked via");
  assert.deepEqual(removed([track("o1", [[0, 0], [0, 4], [5, 4]], "Top", {groupId:"meander:m1"}), track("o2", [[5, 4], [10, 4], [10, 0]])]), [], "a meander");
  const pairBoard = {kind:"pcb", items:[{...pads[0], net:"CLK_P"}, {...pads[1], net:"CLK_P"}, {...track("o1", [[0, 0], [0, 4], [5, 4]]), net:"CLK_P"}, {...track("o2", [[5, 4], [10, 4], [10, 0]]), net:"CLK_P"},
    {...pads[0], id:"n", x:0, y:-3, net:"CLK_N"}]};
  assert.ok(R.pairTracks(pairBoard, ["o1"]).length, "the fixture is a pair");
  const ps = R.begin(pairBoard, new Map(), {net:"CLK_P", layer:"Top", start:[0, 0]}); ps.move([10, 0]); ps.click();
  assert.deepEqual(ps.commit().remove, [], "a differential pair net");
});

test("loop removal leaves rings that existed before the route", () => {
  const track = (id, points) => ({id, kind:"track", points, width:.25, layer:"Top", net:"GND"});
  const removed = (items, path) => {
    const s = R.begin({kind:"pcb", items, outline:[[-5, -5], [25, -5], [25, 25], [-5, 25]]}, new Map(), {net:"GND", layer:"Top", start:path[0]});
    for (const p of path.slice(1)) { s.move(p); s.click(); }
    return s.commit().remove.sort();
  };
  const ring = [track("r1", [[0, 0], [10, 0]]), track("r2", [[10, 0], [10, 10]]), track("r3", [[10, 10], [0, 10]]), track("r4", [[0, 10], [0, 0]])];
  const stub = [{id:"g", kind:"pad", x:-3, y:0, w:1, h:1, shape:"round", layer:"Top", net:"GND"}, track("s", [[-3, 0], [0, 0]])];
  assert.deepEqual(removed([...ring, ...stub], [[0, 0], [10, 0]]), ["r1"], "over one side: only that side");
  assert.deepEqual(removed([...ring, ...stub], [[0, 0], [10, 10]]), [], "across the ring: nothing");
  const split = [track("r1a", [[0, 0], [5, 0]]), track("r1b", [[5, 0], [10, 0]]), ...ring.slice(1)];
  assert.deepEqual(removed([...split, ...stub], [[0, 0], [10, 0]]), ["r1a", "r1b"], "a side of two pieces");
  assert.deepEqual(removed([...split, ...stub], [[0, 0], [10, 10]]), [], "across a ring with a split side");
  const eight = [...ring, track("e1", [[10, 10], [20, 10]]), track("e2", [[20, 10], [20, 20]]), track("e3", [[20, 20], [10, 20]]), track("e4", [[10, 20], [10, 10]])];
  assert.deepEqual(removed([...eight, ...stub], [[0, 0], [10, 0]]), ["r1"], "figure eight, over one side");
  assert.deepEqual(removed([...eight, ...stub], [[0, 0], [10, 10]]), [], "figure eight, across one loop");
  assert.deepEqual(removed([...eight, ...stub], [[10, 10], [20, 20]]), [], "figure eight, across the other loop");
});

test("loop removal reads staggered via parts of the new route", () => {
  const board = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"o1", kind:"track", points:[[0, 0], [0, 4], [6, 4], [6, 1]], width:.25, layer:"Top", net:"SIG"},
    {id:"o2", kind:"track", points:[[6, 1], [8, 1]], width:.25, layer:"Top", net:"SIG"}
  ]};
  const W = R.world(board, new Map()), id = W.netIds.get("SIG");
  const added = [{kind:"track", layer:"Top", points:[[0, 0], [4, 0]]}];
  // The chain ends at (8, 1): only the staggered part placed there touches it.
  const staggered = [{x:4, y:0, diameter:.6, lo:0, hi:127, parts:[{fromLayer:"Top", toLayer:"Inner 1"}, {x:8, y:1, fromLayer:"Inner 1", toLayer:"Bottom", extra:{diameter:.4}}]}];
  assert.deepEqual(R.core.loops(W, id, added, new Set(), [{x:4, y:0, diameter:.6, lo:0, hi:127}]), []);
  assert.deepEqual(R.core.loops(W, id, added, new Set(), staggered), []);
  const top = [{x:4, y:0, diameter:.6, lo:0, hi:127, parts:[{fromLayer:"Top", toLayer:"Inner 1"}, {x:8, y:1, fromLayer:"Top", toLayer:"Bottom"}]}];
  assert.deepEqual(R.core.loops(W, id, added, new Set(), top).sort(), ["o1", "o2"]);
});

test("gloss merges end-to-end tracks, removes redundant vertices and straightens wiggles", () => {
  const board = {kind:"pcb", items:[
    {id:"g1", kind:"track", points:[[0, 0], [1, 0], [2, 0], [2, 0], [3, 1], [4, 1], [4, 1.0000001]], width:.25, layer:"Top", net:"X"},
    {id:"g2", kind:"track", points:[[4, 1.0000001], [5, 1], [8, 1]], width:.25, layer:"Top", net:"X"},
    // A wiggle with a free straight path.
    {id:"w", kind:"track", points:[[0, 5], [2, 5], [2, 6], [4, 6], [4, 5], [8, 5]], width:.25, layer:"Top", net:"Y"},
    // A wiggle that must stay because a via blocks the straight line.
    {id:"k", kind:"track", points:[[0, 10], [2, 10], [3, 11], [5, 11], [6, 10], [8, 10]], width:.25, layer:"Top", net:"Z"},
    {id:"obstacle", kind:"via", x:4, y:10, diameter:.6, drill:.3, layer:"Multi", net:"Q"}
  ]};
  const plan = R.gloss(board, new Map(), {});
  assert.deepEqual(plan.remove, ["g2"], "merged into g1");
  const g1 = plan.modify.find(m => m.id === "g1");
  assert.ok(g1.points.length <= 4, "redundant and collinear vertices removed: " + JSON.stringify(g1.points));
  assert.deepEqual(g1.points[0], [0, 0]); assert.deepEqual(g1.points.at(-1), [8, 1]);
  assert.ok(octilinear(g1.points));
  const w = plan.modify.find(m => m.id === "w");
  assert.deepEqual(w.points, [[0, 5], [8, 5]], "wiggle straightened");
  const k = plan.modify.find(m => m.id === "k");
  if (k) assert.ok(audit([{...board.items[3], points:k.points}, board.items[4]]).worst >= -1e-6, "kept clear of the via");
  const after = R.apply(JSON.parse(JSON.stringify(board)), plan);
  assert.equal(after.items.length, 4);
  assert.ok(audit(after.items).worst >= -1e-6);
});

test("retrace re-applies width and clearance", () => {
  const board = {kind:"pcb", items:[
    {id:"t", kind:"track", points:[[0, 0], [10, 0]], width:.15, layer:"Top", net:"S"},
    {id:"v", kind:"via", x:5, y:.7, diameter:.6, drill:.3, layer:"Multi", net:"Q"}
  ]};
  const plan = R.retrace(board, new Map(), {ids:["t"], width:.4});
  assert.equal(plan.modify.length, 1);
  assert.equal(plan.modify[0].width, .4);
  assert.ok(audit([{...board.items[0], ...plan.modify[0]}, board.items[1]]).worst >= -1e-6);
});

test("retrace pushes neighbours in push mode, keeps walkaround results and T-junctions", () => {
  const {audit: placed} = require("../support/placed-route-clearance.cjs");
  const sandwich = (lock) => ({kind:"pcb", items:[
    {id:"t", kind:"track", points:[[0, 0], [10, 0]], width:.15, layer:"Top", net:"S"},
    {id:"n1", kind:"track", points:[[0, 2], [1.5, .5], [8.5, .5], [10, 2]], width:.15, layer:"Top", net:"A", ...lock ? {locked:true} : {}},
    {id:"n2", kind:"track", points:[[0, -2], [1.5, -.5], [8.5, -.5], [10, -2]], width:.15, layer:"Top", net:"B"}
  ], outline:[[-1, -3], [11, -3], [11, 3], [-1, 3]]});
  // Walkaround (the default) cannot fit 0.6 mm between the neighbours; push mode shoves them apart.
  assert.deepEqual(R.retrace(sandwich(), new Map(), {ids:["t"], width:.6, rules:{clearance:.2}}).failed, ["t"]);
  const push = R.retrace(sandwich(), new Map(), {ids:["t"], width:.6, rules:{clearance:.2}, mode:"push"});
  assert.deepEqual(push.failed, []);
  assert.deepEqual(push.pushed.sort(), ["n1", "n2"]);
  assert.deepEqual(push.modify[0], {id:"t", points:[[0, 0], [10, 0]], width:.6}, "the retraced track keeps its path");
  const pushedBoard = R.apply(sandwich(), push);
  assert.ok(placed(pushedBoard.items, new Map()).worst >= -1e-6, "clearance after the push");
  for (const id of ["n1", "n2"]) {
    const before = sandwich().items.find(i => i.id === id).points, after = pushedBoard.items.find(i => i.id === id).points;
    assert.deepEqual([after[0], after.at(-1)], [before[0], before.at(-1)], id + " keeps its ends");
  }
  // A locked neighbour is never moved: the track falls back to walkaround, which fails here.
  const locked = R.retrace(sandwich(true), new Map(), {ids:["t"], width:.6, rules:{clearance:.2}, mode:"hug"});
  assert.deepEqual(locked, {add:[], remove:[], modify:[], failed:["t"], pushed:[], refused:[]});

  // Walkaround mode gives the result it always gave (recorded before push support).
  const viaBoard = () => ({kind:"pcb", items:[
    {id:"t", kind:"track", points:[[0, 0], [4, 0], [6, 2], [10, 2]], width:.15, layer:"Top", net:"S"},
    {id:"v", kind:"via", x:5, y:.4, diameter:.6, drill:.3, layer:"Multi", net:"Q"},
    {id:"w", kind:"track", points:[[2, -1], [8, -1]], width:.2, layer:"Top", net:"Q"}
  ]});
  for (const mode of [undefined, "walkaround", "stop"]) {
    assert.deepEqual(R.retrace(viaBoard(), new Map(), {ids:["t"], width:.6, rules:{clearance:.2}, mode}),
      {add:[], remove:[], modify:[{id:"t", points:[[0, 0], [2, 2], [10, 2]], width:.6}], failed:[], pushed:[], refused:[]}, String(mode));
  }
  // Push mode keeps the path and moves the via out of the way instead.
  const viaPush = R.retrace(viaBoard(), new Map(), {ids:["t"], width:.6, rules:{clearance:.2}, mode:"push"});
  assert.deepEqual(viaPush.modify[0].points, [[0, 0], [4, 0], [6, 2], [10, 2]]);
  assert.deepEqual(viaPush.pushed, ["v"]);
  assert.ok(placed(R.apply(viaBoard(), viaPush).items, new Map()).worst >= -1e-6);

  // A same-net branch ending on the track's interior stays connected while the track walks round a via.
  const tee = () => ({kind:"pcb", items:[
    {id:"t", kind:"track", points:[[0, 0], [10, 0]], width:.15, layer:"Top", net:"S"},
    {id:"b", kind:"track", points:[[6, 0], [6, -3]], width:.15, layer:"Top", net:"S"},
    {id:"v", kind:"via", x:3, y:.5, diameter:.6, drill:.3, layer:"Multi", net:"Q"}
  ]});
  const teePlan = R.retrace(tee(), new Map(), {ids:["t"], width:.5, rules:{clearance:.2}});
  assert.deepEqual(teePlan.failed, []);
  const tp = teePlan.modify[0].points;
  assert.ok(tp.some(p => near(p, [6, 0])), "the junction stays a vertex: " + JSON.stringify(tp));
  assert.ok(tp.some(p => p[1] < -1e-3), "the track walked round the via");
  assert.ok(placed(R.apply(tee(), teePlan).items, new Map()).worst >= -1e-6);

  // Two parallel tracks widened in one call: the second pushes the first, already widened.
  const pair = () => ({kind:"pcb", items:[
    {id:"a", kind:"track", points:[[0, 0], [10, 0]], width:.15, layer:"Top", net:"A"},
    {id:"b", kind:"track", points:[[0, 2], [1.5, .5], [8.5, .5], [10, 2]], width:.15, layer:"Top", net:"B"}
  ]});
  const both = R.retrace(pair(), new Map(), {ids:["a", "b"], width:.4, rules:{clearance:.2}, mode:"push"});
  assert.deepEqual(both.failed, []);
  assert.deepEqual(both.modify.map(m => [m.id, m.width]), [["a", .4], ["b", .4]]);
  const widened = R.apply(pair(), both);
  assert.ok(widened.items.every(i => i.width === .4));
  assert.ok(placed(widened.items, new Map()).worst >= -1e-6, "both widened tracks clear each other");

  // A width outside the track's Width rule is refused for that track; the default (preferred) is not.
  const ruled = () => ({kind:"pcb", rules:{defaults:{trackWidth:.3, clearance:.2}}, items:[{id:"t", kind:"track", points:[[0, 0], [10, 0]], width:.15, layer:"Top", net:"S"}]});
  for (const width of [.2, 12]) {
    const r = R.retrace(ruled(), new Map(), {ids:["t"], width});
    assert.deepEqual([r.modify, r.failed, r.refused.map(x => x.id)], [[], ["t"], ["t"]], String(width));
    assert.match(r.refused[0].reason, /outside the rule's 0.3–10 mm/);
  }
  assert.equal(R.retrace(ruled(), new Map(), {ids:["t"]}).modify[0].width, .3);
});

test("headless route(): walkaround, grid fallback for long detours, multi-layer with vias", () => {
  const items = [
    {id:"u", kind:"track", points:[[2, -4], [10, -4], [10, 4], [2, 4]], width:.4, layer:"Top", net:"GND"},
    {id:"w1", kind:"track", points:[[14, -8], [14, 6]], width:.4, layer:"Top", net:"VCC"},
    {id:"w2", kind:"track", points:[[18, -6], [18, 8]], width:.4, layer:"Top", net:"VCC"},
    {id:"a", kind:"pad", x:6, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:24, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}
  ];
  const board = {kind:"pcb", items, outline:[[-3, -10], [28, -10], [28, 10], [-3, 10]]};
  const r = R.route(board, new Map(), {net:"SIG", from:[6, 0], to:[24, 0], layer:"Top", width:.25});
  assert.ok(r.ok);
  assert.ok(r.length < 40, "global search beats the long local detour: " + r.length);
  assert.ok(audit([...items, ...r.plan.add]).worst >= -1e-6);
  const two = R.route(board, new Map(), {net:"SIG", from:[6, 0], to:[24, 0], layers:["Top", "Bottom"], width:.25, method:"grid"});
  assert.ok(two.ok);
  const vias = two.plan.add.filter(i => i.kind === "via");
  assert.ok(vias.length >= 2, "down and back up to the Top-only pad");
  const lastTrack = two.plan.add.filter(i => i.kind === "track").find(t => near(t.points.at(-1), [24, 0]) || near(t.points[0], [24, 0]));
  assert.equal(lastTrack.layer, "Top");
  assert.ok(audit([...items, ...two.plan.add]).worst >= -1e-6);
  // Simple open board: walkaround alone.
  const easy = R.route({kind:"pcb", items:[items[3], items[4]]}, new Map(), {net:"SIG", from:[6, 0], to:[24, 0]});
  assert.equal(easy.method, "walkaround"); assert.ok(Math.abs(easy.length - 18) < 1e-6);
});

test("dense board: heads that stop short are glossed too (few steps, few vertices)", () => {
  const {d, defs} = makeWaffleBenchmarkBoard(60);
  let k = 0; for (const i of d.items) if (i.kind === "via" || i.kind === "track") i.net = "N" + (k++ % 400);
  const vias = d.items.filter(i => i.kind === "via");
  let seed = 99; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let blocked = 0, stepped = 0, verts = 0;
  for (let n = 0; n < 30; n++) {
    const v = vias[Math.floor(rnd() * vias.length)], ang = rnd() * Math.PI * 2;
    const s = R.begin(d, defs, {net:v.net, layer:"Top", start:[v.x, v.y], mode:"walkaround", revision:"gloss", moveBudgetMs:50});
    for (let i = 0; i < 30; i++) {
      const r = s.move([v.x + Math.cos(ang) * (0.5 + i * .25), v.y + Math.sin(ang) * (0.5 + i * .25)]);
      if (r.status !== "blocked") continue;
      const h = r.preview.find(p => p.head)?.points || [];
      blocked++; verts += h.length; if (steps(h, .25)) stepped++;
    }
    s.cancel();
  }
  assert.ok(blocked > 100, "enough blocked heads " + blocked);
  // Before: about half stepped with ~11.6 vertices on average.
  assert.ok(stepped / blocked < .35, "stepped " + stepped + " of " + blocked);
  assert.ok(verts / blocked < 9.5, "mean vertices " + (verts / blocked).toFixed(2));
});

function measureDenseMoves() {
  const {d, defs} = makeWaffleBenchmarkBoard();
  let k = 0; for (const i of d.items) if (i.kind === "via" || i.kind === "track") i.net = "N" + (k++ % 400);
  const t0 = timer(); R.world(d, defs, {revision:"bench"}); const build = timer() - t0;
  const vias = d.items.filter(i => i.kind === "via");
  let seed = 99; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const times = [];
  for (const mode of ["walkaround", "push", "hug"]) for (let n = 0; n < 25; n++) {
    const v = vias[Math.floor(rnd() * vias.length)], ang = rnd() * Math.PI * 2;
    const s = R.begin(d, defs, {net:v.net, layer:"Top", start:[v.x, v.y], mode, revision:"bench"});
    for (let i = 0; i < 40; i++) {
      const p = [v.x + Math.cos(ang) * (0.5 + i * .3), v.y + Math.sin(ang) * (0.5 + i * .3)];
      const [r, w] = workMs(() => s.move(p)); times.push(w);
      if (i % 13 === 0 && r.status !== "violation") assert.ok(audit([...d.items.filter(o => o.kind !== "part" && Math.hypot((o.x ?? o.points[0][0]) - v.x, (o.y ?? o.points[0][1]) - v.y) < 20), ...routeItems(r, v.net)].filter(o => o.kind !== "pad")).worst >= -1e-6 || r.pushed.length);
    }
    s.cancel();
  }
  const sorted = times.slice().sort((a, b) => a - b);
  const median = sorted[times.length >> 1], p99 = sorted[Math.floor(times.length * .99)], max = sorted.at(-1);
  console.log("  dense board: world build " + build.toFixed(1) + " ms; move median " + median.toFixed(3) + " ms of work, p99 " + p99.toFixed(3) + ", max " + max.toFixed(3) + " over " + times.length + " moves");
  return times;
}

test("restricted keepout does not crash candidates() with transient scene features", () => {
  const board = {kind:"pcb", items:[
    {id:"ko", kind:"graphic", layer:"Keepout", keepout:true, keepoutRestrictions:1, width:.2, points:[[4, -2], [4, 2]]},
    {id:"t", kind:"track", layer:"Top", width:.25, net:"OTHER", points:[[2, -3], [2, 3]]}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push"});
  const r = s.move([3, 0]);
  assert.ok(r.status === "pushed" || r.status === "ok");
  s.cancel();
});

test("addVia() checks Bottom layer clearance and enforces via size rules", () => {
  const board = {kind:"pcb", items:[
    {id:"b", kind:"track", layer:"Bottom", width:.4, net:"OTHER", points:[[5, -2], [5, 2]]}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
  s.move([5, 0]);
  assert.equal(s.addVia().ok, false, "blocked by Bottom track at layer 127");
  s.cancel();
  const savedRules = globalThis.WaffleRules;
  delete require.cache[require.resolve("../../app/packages/drc/rules.js")];
  require("../../app/packages/drc/rules.js");
  try {
    const set = globalThis.WaffleRules.create();
    Object.assign(set.list.find(r => r.type === "viaStyle"), {diameterMin:.8, diameterPreferred:.9, diameterMax:1.2, holeMin:.3, holePreferred:.4, holeMax:.5});
    const ruled = {kind:"pcb", items:[], rules:set};
    const s2 = R.begin(ruled, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
    s2.move([5, 0]);
    assert.equal(s2.addVia({diameter:.4, drill:.2}).ok, false, "undersized via rejected by viaFitsSpan");
    assert.equal(s2.addVia({diameter:.9, drill:.4}).ok, true, "legal via accepted");
    s2.cancel();
  } finally { globalThis.WaffleRules = savedRules; }
});

test("loops() preserves existing same-net track with interior pad, via or branch track", () => {
  for (const extra of [
    {id:"midPad", kind:"pad", x:5, y:4, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"midVia", kind:"via", x:5, y:4, diameter:.6, drill:.3, layer:"Multi", net:"SIG"},
    {id:"branch", kind:"track", points:[[5, 4], [5, 8]], width:.25, layer:"Top", net:"SIG"}
  ]) {
    const board = {kind:"pcb", items:[
      {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
      {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
      {id:"old", kind:"track", points:[[0, 0], [0, 4], [10, 4], [10, 0]], width:.25, layer:"Top", net:"SIG"},
      extra
    ]};
    const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
    s.move([10, 0]); s.click();
    const plan = s.commit();
    assert.deepEqual(plan.remove, [], "must keep old track when " + extra.id + " touches its interior");
  }
});

test("back() restores exact vertices after collinear simplify and switchLayer() backoff", () => {
  const board = {kind:"pcb", items:[
    {id:"blk", kind:"track", points:[[10, -3], [10, 3]], width:.25, layer:"Bottom", net:"OTHER"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0]});
  s.move([4, 0]); s.click();
  s.move([10, 0]); s.click();
  // Anchor is now [10, 0]; switchLayer backs off along [0,0]->[10,0] to clear blk.
  const sw = s.switchLayer("Bottom");
  assert.ok(sw.ok && sw.moved > 0);
  assert.ok(s.back(), "undo switchLayer");
  assert.deepEqual(s.anchor().point, [10, 0], "restores pre-backoff anchor [10, 0]");
  assert.ok(s.back(), "undo second collinear click");
  assert.deepEqual(s.anchor().point, [4, 0], "restores [4, 0] even after collinear simplify");
  s.cancel();
});

test("commit({keepScene:true}) preserves shoved copper and per-leg hasArc preserves earlier arcs", () => {
  const board = {kind:"pcb", items:[
    {id:"t", kind:"track", points:[[4, -4], [4, 4]], width:.25, layer:"Top", net:"OTHER"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push", corner:"45arc"});
  s.move([6, 2]);
  assert.ok(s.world.scene.mods.size > 0, "live shove exists in scene");
  const snap = s.commit({gloss:false, removeLoops:false, keepScene:true, makeId:() => "snap"});
  assert.ok(s.world.scene.mods.size > 0, "keepScene:true does not wipe live scene mods");
  assert.equal(snap.add.length, 0);
  s.click();
  // Switch to straight 45 after anchoring a filleted arc leg.
  s.setCorner("45");
  s.move([10, 2]); s.click();
  const plan = s.commit();
  const tr = plan.add.find(i => i.kind === "track");
  assert.ok(tr.points.length > 5, "earlier arc leg is not flattened by glossing: " + tr.points.length);
});

test("shove() respects options.locked on via-dragged tracks, outline guard, P.net2 clearance, and cross-layer cascade", () => {
  // 1. options.locked on via-dragged track
  const bLocked = {kind:"pcb", items:[
    {id:"v", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"X"},
    {id:"vt", kind:"track", points:[[5, 0], [5, 5]], width:.25, layer:"Top", net:"X"}
  ]};
  const sLocked = R.begin(bLocked, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push", locked:["vt"]});
  const rLocked = sLocked.move([10, 0]);
  assert.equal(rLocked.pushed.length, 0, "refuses to shove via whose attached track is in options.locked");
  sLocked.cancel();

  // 2. outline guard on displaced via
  const bOut = {kind:"pcb", outline:[[0, -1], [10, -1], [10, 1], [0, 1]], items:[
    {id:"v", kind:"via", x:5, y:.45, diameter:.6, drill:.3, layer:"Multi", net:"X"}
  ]};
  const sOut = R.begin(bOut, new Map(), {net:"SIG", layer:"Top", start:[1, 0], mode:"push"});
  const rOut = sOut.move([9, 0]);
  for (const p of rOut.pushed) if (p.kind === "via") assert.ok(R.core.insideOutline(sOut.world, p.x, p.y));
  sOut.cancel();

  // 3. P.net2 clearance in shove()
  const bNet2 = {kind:"pcb", items:[
    {id:"x", kind:"track", points:[[5, -5], [5, 5]], width:.2, layer:"Top", net:"OTHER"}
  ]};
  const W2 = R.world(bNet2, new Map(), {});
  const rules2 = R.core.rulesFor(bNet2, {clearance:(a, b) => (a === "N" || b === "N") ? 0.6 : 0.2});
  const ctx2 = R.core.makeContext(W2, rules2, {layer:"Top", hw:.1, net:W2.nid("P"), net2:W2.nid("N"), netName:"P", net2Name:"N"});
  const sh2 = R.core.shove(null, ctx2, [{pts:[[0, 0], [10, 0]], hw:.1, net:W2.nid("P"), net2:W2.nid("N"), lo:0, hi:0}], {ms:20, shoves:32});
  assert.ok(sh2.ok);
  const movedX = W2.scene.mods.get(W2.ownerById.get("x"));
  assert.ok(movedX, "track x was shoved");
  const minD = Math.min(...movedX.points.slice(1).map((p, i) => Math.sqrt(R.core.segSeg2(0, 0, 10, 0, movedX.points[i][0], movedX.points[i][1], p[0], p[1]))));
  assert.ok(minD >= 0.1 + 0.1 + 0.6 - 1e-4, "shoved track respects stricter N-net clearance: " + minD);
  W2.scene.reset();

  // 4. Cross-layer cascade: pushing a through-via on Top drags a Bottom track into another Bottom track without Top head blocking Bottom
  const bCross = {kind:"pcb", items:[
    {id:"v", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"X"},
    {id:"bx", kind:"track", points:[[5, 0], [5, 6]], width:.2, layer:"Bottom", net:"X"},
    {id:"by", kind:"track", points:[[5.6, -4], [5.6, 4]], width:.2, layer:"Bottom", net:"Y"}
  ]};
  const sCross = R.begin(bCross, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push"});
  const rCross = sCross.move([10, 0]);
  assert.equal(rCross.status, "pushed", "cross-layer shove succeeds without false Top-head interference on Bottom");
  sCross.cancel();
});

test("unnamed track (net:'') glosses without self-collision and check() honours selfOwner", () => {
  const board = {kind:"pcb", items:[
    {id:"u", kind:"track", points:[[0, 0], [2, 0], [2, 2], [4, 2], [4, 0], [6, 0]], width:.25, layer:"Top", net:""}
  ]};
  const plan = R.gloss(board, new Map(), {});
  const m = plan.modify.find(x => x.id === "u");
  assert.ok(m, "unnamed track wiggle is straightened");
  assert.deepEqual(m.points, [[0, 0], [6, 0]]);
  const W = R.world(board, new Map(), {}), rules = R.core.rulesFor(board, {});
  const own = W.ownerById.get("u");
  assert.equal(R.check(W, rules, {net:"", layer:"Top", width:.25, points:[[0, 0], [2, 0]], selfOwner:own}).ok, true);
});

test("gridRoute() avoids intermediate-layer copper under through-vias and rejects colliding terminals", () => {
  const bInner = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Bottom", net:"SIG"},
    {id:"wallTop", kind:"track", points:[[5, -8], [5, 8]], width:.4, layer:"Top", net:"X"},
    {id:"inObs", kind:"track", points:[[2.5, -2], [2.5, 2]], width:1.2, layer:"Inner 1", net:"Y"}
  ], outline:[[-4, -10], [14, -10], [14, 10], [-4, 10]]};
  const r = R.route(bInner, new Map(), {net:"SIG", from:[0, 0], to:[10, 0], layers:["Top", "Bottom"], width:.25, method:"grid"});
  assert.ok(r.ok, "gridRoute finds a valid via position avoiding Inner 1");
  const W = R.world(bInner, new Map(), {}), rules = R.core.rulesFor(bInner, {});
  for (const v of r.plan.add.filter(i => i.kind === "via")) {
    assert.ok(R.core.viaClear(W, rules, W.nid("SIG"), "SIG", [v.x, v.y], v.diameter / 2, v.drill / 2, 0, 127, false), "via clears Inner 1");
  }
  // Terminal directly colliding with another net must fail gridRoute instead of being silently exempted
  const bTerm = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"blk", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Top", net:"OTHER"}
  ], outline:[[-4, -6], [14, -6], [14, 6], [-4, 6]]};
  const rBad = R.route(bTerm, new Map(), {net:"SIG", from:[0, 0], to:[10, 0], layers:["Top"], width:.25, method:"grid"});
  assert.equal(rBad.ok, false, "colliding terminal segment is not silently exempted");
});

test("WaffleGeometry polyline helpers: simplifyPolyline, polylineLength, polylineDistance", () => {
  const G = globalThis.WaffleGeometry;
  assert.deepEqual(G.simplifyPolyline([[0, 0], [0, 0], [1, 0], [2, 0], [2, 2]]), [[0, 0], [2, 0], [2, 2]]);
  assert.equal(G.polylineLength([[0, 0], [3, 4], [3, 9]]), 10);
  assert.equal(G.polylineDistance([[0, 0], [4, 0]], [[2, -1], [2, 1]]), 0);
  assert.ok(Math.abs(G.polylineDistance([[0, 0], [4, 0], [4, 4]], [[6, 0], [10, 0]]) - 2) < 1e-12);
  assert.equal(G.polylineDistance([[0, 0]], [[1, 1], [2, 2]]), Infinity);
});

test("rules.diffPair() returns neck and neckLength from rule and impedance profile", () => {
  const saved = globalThis.WaffleRules;
  delete require.cache[require.resolve("../../app/packages/drc/rules.js")];
  require("../../app/packages/drc/rules.js");
  require("../../app/packages/pcb-stackup/stackup.js");
  try {
    const Rules = globalThis.WaffleRules;
    const set = Rules.create();
    const dp = set.list.find(r => r.type === "diffPairsRouting");
    dp.neckLength = 1.25;
    const b1 = {kind:"pcb", items:[], rules:set};
    const r1 = R.core.rulesFor(b1).diffPair("D_P", "D_N", "USB", "Top");
    assert.equal(r1.neck, 1.25);
    assert.equal(r1.neckLength, 1.25);
    // Fallback to impedance profile neck.maxLength when rule.neckLength is absent.
    delete dp.neckLength;
    dp.impedanceProfile = "diff90";
    const st = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
    st.impedanceProfiles = [{id:"diff90", name:"diff90", type:"differential", target:90, neck:{maxLength:0.8}}];
    const b2 = {kind:"pcb", items:[], rules:set, stackup:st};
    const r2 = R.core.rulesFor(b2).diffPair("D_P", "D_N", "USB", "Top");
    assert.equal(r2.neck, 0.8);
    assert.equal(r2.neckLength, 0.8);
    // Default 2.5 when neither is specified.
    delete dp.impedanceProfile;
    const b3 = {kind:"pcb", items:[], rules:set};
    assert.equal(R.core.rulesFor(b3).diffPair("D_P", "D_N", "USB", "Top").neck, 2.5);
  } finally { globalThis.WaffleRules = saved; }
});

test("shadowBoard() preserves rules, deduplicates by id, and never clobbers sibling owners", () => {
  require("../../app/kernel/model/signals.js");
  const S = globalThis.WaffleSignals;
  const sch = {id:"sch1", kind:"schematic", items:[]};
  const board = {id:"pcb1", kind:"pcb", items:[{id:"t0", kind:"track", layer:"Top", width:.2, net:"A", points:[[0, 0], [1, 0]]}]};
  const project = S.attach({name:"P", documents:[sch, board], library:[], signals:{version:1, signals:[], tags:[], nets:{}}});
  assert.equal(S.projectOf(sch), project);
  assert.equal(S.projectOf(board), project);
  const s1 = R.core.shadowBoard(board, []);
  assert.equal(s1.project.documents.length, 2);
  assert.equal(s1.project.documents[0], sch);
  assert.equal(s1.project.documents[1], s1.board);
  assert.equal(S.projectOf(s1.board), s1.project, "shadow board bound to shadow project");
  assert.equal(S.projectOf(sch), project, "sibling schematic owner untouched");
  assert.equal(S.projectOf(board), project, "original board owner untouched");
  // Nested shadow board deduplicates by id and still never clobbers s1 or sch.
  const s2 = R.core.shadowBoard(s1.board, [{id:"t1", kind:"track", layer:"Top", width:.2, net:"A", points:[[0, 0], [2, 0]]}]);
  assert.equal(s2.project.documents.length, 2, "no duplicate board entry");
  assert.equal(S.projectOf(s2.board), s2.project);
  assert.equal(S.projectOf(s1.board), s1.project);
  assert.equal(S.projectOf(sch), project);
  assert.equal(S.projectOf(board), project);
});

test("HDI via primitives: viaParts, viaPairClearance, viaClearsOwnVias, makeViaRecord, viaItems, switchLayer", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  const C = R.core;
  const st = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  const board = {kind:"pcb", items:[], stackup:st};
  const rules = C.rulesFor(board, {clearance:(a, b, lay) => lay === "Top" ? 0.2 : lay === "Inner 1" ? 0.35 : 0.15});
  const stackedSpan = {
    lo:0, hi:2,
    parts:[
      {fromLayer:"Top", toLayer:"Inner 1", extra:{viaType:"microvia", diameter:0.25, drill:0.1}},
      {fromLayer:"Inner 1", toLayer:"Inner 2"}
    ]
  };
  const parts = C.viaParts(stackedSpan, {diameter:0.5, drill:0.25});
  assert.equal(parts.length, 2);
  assert.deepEqual([parts[0].lo, parts[0].hi, parts[0].diameter, parts[0].drill], [0, 1, 0.25, 0.1]);
  assert.deepEqual([parts[1].lo, parts[1].hi, parts[1].diameter, parts[1].drill], [1, 2, 0.5, 0.25]);
  // Undefined in extra never clobbers diameter/drill.
  const safeParts = C.viaParts({lo:0, hi:1, extra:{diameter:undefined, drill:undefined}}, {diameter:0.45, drill:0.2});
  assert.deepEqual([safeParts[0].diameter, safeParts[0].drill], [0.45, 0.2]);
  // makeViaRecord preserves per-part base diameters and viaItems emits rounded board vias.
  const rec = C.makeViaRecord([1.1234567, 2.5], {diameter:0.5, drill:0.25}, stackedSpan, "SIG");
  assert.equal(rec.diameter, 0.5);
  assert.equal(rec.parts[0].diameter, 0.25);
  assert.equal(rec.parts[1].diameter, 0.5);
  let seq = 0;
  const emitted = C.viaItems(rec, () => "v" + (++seq), "SIG");
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].x, 1.123457);
  assert.equal(emitted[0].diameter, 0.25);
  assert.equal(emitted[0].viaType, "microvia");
  assert.equal(emitted[1].diameter, 0.5);
  // viaPairClearance: overlapping max across copper layers vs 0 for disjoint spans.
  assert.equal(C.viaPairClearance(board, new Map(), rules, "A", "B", {lo:0, hi:1, diameter:0.25}, {lo:0, hi:127, diameter:0.6}, [0, 0]), 0.35);
  assert.equal(C.viaPairClearance(board, new Map(), rules, "A", "B", {lo:0, hi:1, diameter:0.25}, {lo:2, hi:127, diameter:0.25}, [0, 0]), 0);
  // viaClearsOwnVias: disjoint spans pass at same (x, y); overlapping same-net and diff-net enforced.
  const topUv = C.makeViaRecord([5, 0], {diameter:0.25, drill:0.1}, {lo:0, hi:1, fromLayer:"Top", toLayer:"Inner 1"}, "A");
  const botSpan = {lo:2, hi:127, fromLayer:"Inner 2", toLayer:"Bottom"};
  assert.equal(C.viaClearsOwnVias(board, new Map(), rules, "A", [5, 0], {diameter:0.25, drill:0.1}, botSpan, [topUv]), true, "disjoint HDI spans do not block each other");
  assert.equal(C.viaClearsOwnVias(board, new Map(), rules, "A", [5.1, 0], {diameter:0.25, drill:0.1}, {lo:0, hi:1}, [topUv]), false, "overlapping same-net closer than max diameter");
  assert.equal(C.viaClearsOwnVias(board, new Map(), rules, "B", [5.4, 0], {diameter:0.25, drill:0.1}, {lo:0, hi:1}, [topUv]), false, "overlapping diff-net closer than rA+rB+clr (0.25+0.35=0.6)");
  assert.equal(C.viaClearsOwnVias(board, new Map(), rules, "B", [5.65, 0], {diameter:0.25, drill:0.1}, {lo:0, hi:1}, [topUv]), true, "overlapping diff-net clears rA+rB+clr");
});

test("routingLayers() excludes Plane layers and enforces allowsLayer across multiple nets", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  const st = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"]);
  const board = {kind:"pcb", items:[], stackup:st};
  const rules = {
    allowsLayer(net, layer) {
      if (net === "N1" && layer === "Inner 2") return false;
      if (net === "N2" && layer === "Bottom") return false;
      return true;
    }
  };
  assert.deepEqual(R.routingLayers(board, new Map(), null), ["Top", "Inner 2", "Bottom"]);
  assert.deepEqual(R.routingLayers(board, new Map(), rules, "N1"), ["Top", "Bottom"]);
  assert.deepEqual(R.routingLayers(board, new Map(), rules, ["N1", "N2"]), ["Top"]);
});

test("polyline & session helpers: snapDirection, offsetPolyline, junctionClear, gloss arc guard, presets, ignoreTransient", () => {
  const C = R.core;
  // snapDirection trig-zero clamping
  assert.deepEqual(C.snapDirection(0, 1, "45"), [0, 1]);
  assert.deepEqual(C.snapDirection(-1, 0, "90"), [-1, 0]);
  assert.equal(Object.is(C.snapDirection(0, -1, "45")[0], 0), true);
  // offsetPolyline: bisector (scalar, array, rejectReversed) & miter (foldReversed, bevelLimit, radialClamp, withSource)
  const L = [[0, 0], [5, 0], [5, 5]];
  const offB = C.offsetPolyline(L, 1);
  assert.ok(near(offB[0], [0, 1]) && near(offB[1], [4, 1]) && near(offB[2], [4, 5]));
  const offVar = C.offsetPolyline([[0, 0], [4, 0], [8, 0]], [0.5, 1.0, 1.5]);
  assert.deepEqual(offVar, [[0, 0.5], [4, 1.0], [8, 1.5]]);
  assert.equal(C.offsetPolyline([[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]], 1, {minCos:0.3, rejectReversed:true}), null);
  const offM = C.offsetPolyline([[0, 0], [10, 0], [10, 0.2], [0, 0.2]], 1, {mode:"miter", foldReversed:true, bevelLimit:3, withSource:true});
  assert.ok(Array.isArray(offM.pts) && Array.isArray(offM.src) && offM.pts.length < 4, "short reversed U-bend segment folded away");
  const offBevel = C.offsetPolyline([[0, 0], [10, 0], [0, 1]], -1, {mode:"miter", bevelLimit:3, withSource:true});
  assert.equal(offBevel.pts.length, 4, "acute outer miter is bevelled into two points");
  const offShift = C.offsetPolyline([[0, 0], [5, 0], [5, 5]], [1, 2], {mode:"miter", radialClamp:5});
  assert.ok(near(offShift[0], [0, 1]) && near(offShift[1], [3, 1]) && near(offShift[2], [3, 5]));
  // junctionClear & gloss arc-track guard
  const t1 = {id:"t1", kind:"track", layer:"Top", width:.25, net:"A", points:[[0, 0], [5, 0]]};
  const t2 = {id:"t2", kind:"track", layer:"Top", width:.25, net:"A", points:[[5, 0], [10, 0]]};
  const vMid = {id:"vm", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"A"};
  const Wclear = R.world({kind:"pcb", items:[t1, t2]}, new Map(), {});
  assert.equal(C.junctionClear(Wclear, [5, 0], 0, [t1, t2]), true);
  const Wvia = R.world({kind:"pcb", items:[t1, t2, vMid]}, new Map(), {});
  assert.equal(C.junctionClear(Wvia, [5, 0], 0, [t1, t2]), false);
  const arcSpec = {kind:"arc", c:[0, 4], r:4, start:90, end:0, ccw:false};
  const arcPts = Waffle.arcProjection(arcSpec);
  const arcTrack = {id:"arc1", kind:"track", layer:"Top", width:.25, net:"A", points:arcPts, arc:arcSpec};
  assert.ok(C.isArcTrack(arcTrack), "valid real arc track");
  const gArc = R.gloss({kind:"pcb", items:[arcTrack, {id:"t3", kind:"track", layer:"Top", width:.25, net:"A", points:[arcPts.at(-1), [8, 4]]}]}, new Map(), {});
  assert.deepEqual(gArc.remove, [], "arc track is never merged or mangled by gloss()");
  assert.equal(gArc.modify.some(m => m.id === "arc1"), false);
  // cycleWidthPreset & cycleViaPreset (including i === -1 and empty list)
  assert.equal(C.cycleWidthPreset([], 0.25, 1), 0.25);
  assert.equal(C.cycleWidthPreset([0.1, 0.2, 0.3], 0.2, 1), 0.3);
  assert.equal(C.cycleWidthPreset([0.1, 0.2, 0.3], 0.1, -1), 0.3);
  const vList = [{diameter:.4, drill:.2}, {diameter:.6, drill:.3}, {diameter:.6, drill:.25}];
  assert.deepEqual(C.cycleViaPreset([], {diameter:.5, drill:.25}, 1), {diameter:.5, drill:.25});
  assert.deepEqual(C.cycleViaPreset(vList, {diameter:.6, drill:.3}, 1), {diameter:.6, drill:.25}, "matches both diameter and drill");
  assert.deepEqual(C.cycleViaPreset(vList, {diameter:.99, drill:.5}, 1), vList[0], "i === -1 forward returns first");
  assert.deepEqual(C.cycleViaPreset(vList, {diameter:.99, drill:.5}, -1), vList[2], "i === -1 backward returns last");
  // ignoreTransient skips W.own < 0 transient lines without hiding shoved real items
  const bTrans = {kind:"pcb", items:[{id:"real", kind:"track", layer:"Top", width:.2, net:"X", points:[[8, -2], [8, 2]]}]};
  const Wt = R.world(bTrans, new Map(), {}), rt = C.rulesFor(bTrans, {clearance:.2});
  Wt.scene.addLine([[4, -2], [4, 2]], 0.1, 0, 0, Wt.nid("Y"));
  const ctxNorm = C.makeContext(Wt, rt, {layer:"Top", hw:0.1, net:Wt.nid("SIG"), netName:"SIG"});
  const ctxSkip = C.makeContext(Wt, rt, {layer:"Top", hw:0.1, net:Wt.nid("SIG"), netName:"SIG", ignoreTransient:true});
  assert.ok(C.pathHit(ctxNorm, [[0, 0], [6, 0]], true) !== null, "normal context hits transient line");
  assert.equal(C.pathHit(ctxSkip, [[0, 0], [6, 0]], true), null, "ignoreTransient skips W.own < 0");
  assert.ok(C.pathHit(ctxSkip, [[0, 0], [10, 0]], true) !== null, "ignoreTransient still hits real copper");
  Wt.scene.reset();
});

test("rasterViaLayers() and gridRoute() handle HDI blind microvias without inner-layer over-blocking", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  const st = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  st.drillPairs = [{from:"Top", to:"Inner 1"}, {from:"Inner 2", to:"Bottom"}, {from:"Top", to:"Bottom"}];
  // Top is walled off at x=5; Inner 2 has a giant copper obstacle everywhere around x=2..8;
  // a blind Top<->Inner 1 via at x=3 must NOT be blocked by Inner 2!
  const board = {kind:"pcb", stackup:st, items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Inner 1", net:"SIG"},
    {id:"wallTop", kind:"track", points:[[5, -8], [5, 8]], width:.4, layer:"Top", net:"X"},
    {id:"in2Block", kind:"graphic", layer:"Inner 2", fill:true, closed:true, width:0, points:[[1, -8], [9, -8], [9, 8], [1, 8]], net:"Y"}
  ], outline:[[-4, -10], [14, -10], [14, 10], [-4, 10]]};
  const W = R.world(board, new Map(), {}), rules = R.core.rulesFor(board, {});
  const rg = R.core.rasterViaLayers(W, rules, {layers:["Top", "Inner 1"], box:[-2, -4, 12, 4], pitch:0.5, net:"SIG"});
  assert.equal(rg.spannedCount, 2, "only Top and Inner 1 rasterized; Inner 2 and Bottom skipped");
  // Even with Bottom also in layers (mixed spans: Top<->Inner 1 blind vs Top<->Bottom through),
  // gridRoute finds a blind Top<->Inner 1 via right over the Inner 2 copper block.
  const res = R.route(board, new Map(), {net:"SIG", from:[0, 0], to:[10, 0], layers:["Top", "Inner 1", "Bottom"], width:.25, method:"grid"});
  assert.ok(res.ok, "gridRoute succeeds using blind Top<->Inner 1 via above Inner 2 obstacle");
  const vias = res.plan.add.filter(i => i.kind === "via");
  assert.ok(vias.length >= 1 && vias.every(v => v.fromLayer === "Top" && v.toLayer === "Inner 1"), "uses blind Top<->Inner 1 via");
});

test("dragSession exposes alive getter across restart() and cancel()", () => {
  const defs = new Map([["d1", {id:"d1", footprint:{pads:[{number:"1", x:0, y:0, w:.8, h:.8, shape:"round", layer:"Top"}]}}]]);
  const board = {kind:"pcb", items:[
    {id:"U1", kind:"part", def:"d1", x:0, y:0, angle:0, pinNets:{1:"A"}},
    {id:"t1", kind:"track", layer:"Top", width:.2, net:"A", points:[[0, 0], [5, 0]]}
  ]};
  const first = R.dragSession(board, defs, ["U1"], {});
  assert.equal(first.alive, true);
  first.move([1, 0]);
  const s = first.restart(board, defs);
  assert.equal(first.alive, false, "restart() ends the session it continues"); assert.equal(s.alive, true);
  s.cancel();
  assert.equal(s.alive, false, "alive becomes false after cancel()");
});

test("dense 25k-object board: move() stays within the interactive budget", () => {
  const sorted = measureDenseMoves().sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1], max = sorted.at(-1);
  nearWork(median, .27, "median move");
  nearWork(max, 1.416, "worst move");
});

test("segmentHit hits a crossing long track before a closer-endpoint via behind it", () => {
  const board = {kind:"pcb", items:[
    {id:"long", kind:"track", points:[[-50, 2], [50, 2]], width:.25, layer:"Top", net:"A"},
    {id:"nearVia", kind:"via", x:0, y:3, diameter:.6, drill:.3, layer:"Multi", net:"B"}
  ]};
  const W = R.core.buildWorld(board, new Map(), false), rules = R.core.rulesFor(board, {clearance:.2});
  const ctx = R.core.makeContext(W, rules, {layer:"Top", hw:.125, net:W.nid("SIG"), netName:"SIG"});
  const hit = R.core.segmentHit(ctx, 0, 0, 0, 5, true);
  assert.equal(W.owners[W.own[hit]]?.item?.id, "long");
});

test("walkaround runs a fixed-turn walk only when it would differ from one already run", () => {
  const walkaround = items => {
    const board = {kind:"pcb", items};
    const W = R.core.buildWorld(board, new Map(), false), rules = R.core.rulesFor(board, {clearance:.2});
    const ctx = R.core.makeContext(W, rules, {layer:"Top", hw:.125, net:W.nid("SIG"), netName:"SIG"});
    const r = R.core.walkaround(ctx, [0, 0], [10, 0], false, {tryAlt:true});
    return {path:r.path.map(p => p.map(v => +v.toFixed(4))), checks:ctx.checks};
  };
  // A clear straight line: no hull is met, so every policy repeats the first walk in each direction.
  const clear = walkaround([]);
  assert.deepEqual(clear.path, [[0, 0], [10, 0]]);
  assert.equal(clear.checks, 2, "one forward and one reverse walk, one segment test each (7 when every walk runs)");
  // One via just above the line: the walk turns one way only; the result is unchanged.
  const via = walkaround([{id:"v", kind:"via", x:5, y:.2, diameter:.6, drill:.3, layer:"Multi", net:"B"}]);
  assert.deepEqual(via.path, [[0, 0], [.4252, -.4252], [9.5748, -.4252], [10, 0]]);
  assert.equal(via.checks, 54, "the fixed-turn repeats are skipped (78 segment tests when every walk runs)");
  // A cluster where turning the shorter way at the first hull is wrong: a fixed-turn walk that
  // differs from it still runs and gives the shortest path.
  const cluster = walkaround([[6.665, .839, 1.018], [4.845, 1.056, .962], [4.889, -1.224, 1.349], [7.005, -.426, .779]].map(([x, y, diameter], k) => ({id:"v" + k, kind:"via", x, y, diameter, drill:.3, layer:"Multi", net:"B"})));
  assert.deepEqual(cluster.path, [[0, 0], [5.5683, 0], [6.709, -1.1407], [8.8593, -1.1407], [10, 0]]);
});

// Runs fn with a clock that jumps `ms` at every read: a machine so slow or loaded that any time budget runs out at once.
function withSlowClock(ms, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let t = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => t += ms}});
  try { return fn(); } finally { Object.defineProperty(globalThis, "performance", saved); }
}

test("budgets count work, not time: walkaround, push and the grid router route the same on a slow clock", () => {
  const cluster = [[6.665, .839, 1.018], [4.845, 1.056, .962], [4.889, -1.224, 1.349], [7.005, -.426, .779]].map(([x, y, diameter], k) => ({id:"v" + k, kind:"via", x, y, diameter, drill:.3, layer:"Multi", net:"B"}));
  const bus = Array.from({length:6}, (_, k) => ({id:"b" + k, kind:"track", layer:"Top", width:.2, net:"B" + k, points:[[14, -3 + k * .45], [26, -3 + k * .45]]}));
  const board = {kind:"pcb", items:[...cluster, ...bus], outline:[[-5, -8], [35, -8], [35, 8], [-5, 8]]};
  const run = () => {
    const out = [];
    for (const [mode, from, to] of [["walkaround", [0, 0], [10, 0]], ["push", [20, -5], [20, 1]]]) {
      const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:from, mode, width:.2, rules:{clearance:.2}});
      const r = s.move(to); out.push([r.status, r.preview.map(x => x.points), r.pushed.map(x => x.points)]); s.cancel();
    }
    const g = R.route(board, new Map(), {net:"S", from:[0, 0], to:[10, 0], layers:["Top"], method:"grid", width:.2, rules:{clearance:.2}});
    out.push([g.ok, g.legs]);
    return JSON.stringify(out);
  };
  const fast = run(), slow = withSlowClock(50, run);
  assert.match(fast, /^\[\["ok".*\["pushed"/, "the walk reaches the cursor and the push moves the bus");
  assert.equal(slow, fast);
});

test("a move's own walkaround and shove budgets stop its work, in each mode", () => {
  // The cursor sweeps across a 16-track bus. Unbudgeted, the worst move takes 0.54 (walkaround), 0.88 (push) and 1.42 (hug)
  // ms of work; with 0.1 ms budgets, 0.29, 0.14 and 0.31. About 0.2 ms of a move (anchoring, smoothing, the result) lies
  // outside the budget checks, so a move stays under its budget plus 0.25 ms.
  const worst = (mode, ms) => {
    const board = busBoard(16);
    for (const t of board.items) t.points = [[0, t.points[0][1]], [40, t.points[0][1]]];
    const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[18, -4], mode, rules:{clearance:.2}, width:.2, pushBudgetMs:ms, moveBudgetMs:ms});
    let most = 0;
    try { for (let i = 0; i <= 20; i++) { const w = R.core.work(); s.move([20, -2 + 9 * i / 20]); most = Math.max(most, R.core.work() - w); } } finally { s.cancel(); }
    return most / 1000;
  };
  for (const mode of ["walkaround", "push", "hug"]) {
    const free = worst(mode, Infinity), tight = worst(mode, .1);
    assert.ok(tight < .1 + .25, mode + ": " + tight + " ms of work under a 0.1 ms budget");
    assert.ok(free > 1.5 * tight, mode + ": unbudgeted " + free + ", budgeted " + tight);
  }
});

test("shove geometry counts on the work clock: a bus push charges more than its spatial queries", () => {
  const run = mode => {
    const board = busBoard(16);
    for (const t of board.items) t.points = [[0, t.points[0][1]], [40, t.points[0][1]]];
    const W = R.world(board, new Map());
    const s = R.begin(board, new Map(), {world:W, net:"S", layer:"Top", start:[18, -4], mode, rules:{clearance:.2}, width:.2, pushBudgetMs:50, moveBudgetMs:50});
    const q0 = W.stampV, w0 = R.core.work();
    let r;
    try { for (let i = 0; i <= 60; i++) r = s.move([20, -2 + 9 * i / 60]); } finally { s.cancel(); }
    return {status:r.status, queries:W.stampV - q0, work:R.core.work() - w0};
  };
  const push = run("push"), walk = run("walkaround");
  assert.equal(push.status, "pushed");
  assert.equal(walk.work, walk.queries, "a walkaround move is all spatial queries");
  // Box tests, exact distances and hull steps against the pushers add about 2.4 queries' worth per query here
  // (box tests 0.6, exact distances 1.1, hull steps 0.8).
  const ratio = push.work / push.queries;
  assert.ok(ratio > 3.3 && ratio < 3.6, "the push also pays for its walks round the pushers: " + push.work.toFixed(0) + " work, " + push.queries + " queries");
});

// Runs fn as in a browser (where the interactive entry points arm the real-time backstop), with a backstop clock
// that reads `ms` later at every call.
function withCap(ms, fn) {
  const cap = R.core.cap, saved = {browser:cap.browser, now:cap.now};
  let t = 0;
  cap.browser = true; cap.now = () => t += ms;
  try { return fn(); } finally { Object.assign(cap, saved); }
}

test("the real-time backstop stops an interactive move and says so; headless calls ignore it", () => {
  assert.equal(R.core.cap.browser, false, "Node and JSC (tests, CLI) never arm the backstop by default");
  const cluster = [[6.665, .839, 1.018], [4.845, 1.056, .962], [4.889, -1.224, 1.349], [7.005, -.426, .779]].map(([x, y, diameter], k) => ({id:"v" + k, kind:"via", x, y, diameter, drill:.3, layer:"Multi", net:"B"}));
  const board = {kind:"pcb", items:cluster, outline:[[-5, -8], [35, -8], [35, 8], [-5, 8]]};
  const move = o => {
    const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[0, 0], mode:"walkaround", width:.2, rules:{clearance:.2}, ...o});
    try { const r = s.move([10, 0]); return {status:r.status, timeout:r.timeout, text:r.statusText, key:JSON.stringify([r.status, r.preview.map(x => x.points)])}; } finally { s.cancel(); }
  };
  const route = () => R.route(board, new Map(), {net:"S", from:[0, 0], to:[10, 0], layers:["Top"], width:.2, rules:{clearance:.2}});
  const full = move({interactive:true}), headless = move({}), routed = JSON.stringify(route().legs);
  assert.equal(full.status, "ok");
  const ends = [], saved = globalThis.WaffleDiagnostics, trips = R.core.cap.trips, LIVE = R.core.CAPS.move;
  globalThis.WaffleDiagnostics = {performance:{begin:() => ({start() {}, end:o => { ends.push(o); }, run(fn, ...a) { const r = fn(...a); ends.push("completed"); return r; }})}};
  try {
    // Every backstop read lands a whole cap later: the first budget check after the move starts trips it.
    const capped = withCap(LIVE, () => move({interactive:true}));
    assert.equal(capped.timeout, true, "a stopped move says so; it never looks like a budget result");
    assert.match(capped.text, /^Stopped at the time limit \(200 ms\): /);
    assert.equal(R.core.cap.trips, trips + 1);
    assert.deepEqual(ends, ["cancelled"], "the trip ends the move's performance span cancelled");
    ends.length = 0;
    assert.equal(withCap(LIVE, () => move({})).key, headless.key, "a session without the interactive option ignores the backstop");
    assert.equal(withCap(LIVE, () => JSON.stringify(route().legs)), routed, "route() ignores it");
    assert.equal(withCap(0, () => move({interactive:true})).key, full.key, "the backstop resets after a move; a fast clock never trips it");
    assert.equal(R.core.cap.trips, trips + 1);
    assert.ok(ends.length >= 2 && ends.every(o => o === "completed"), ends.join());
    // The MCP boundary arms it explicitly, in any host.
    const t = withCap(1, () => { R.core.cap.browser = false; return R.core.realtime(route, {ms:1}); });
    assert.equal(t.timeout, true);
    assert.equal(R.core.cap.trips, trips + 2);
  } finally { globalThis.WaffleDiagnostics = saved; }
});

test("a stopped head keeps its legality: a violating head the backstop stopped is never anchored", () => {
  // The start lies inside another net's via clearance, so the head's first segment is a violation. Tripping the
  // backstop at each of the first reads of a move must leave that status, and the click guard, as they are.
  const board = {kind:"pcb", items:[{id:"v", kind:"via", x:.5, y:.1, diameter:.4, drill:.2, layer:"Multi", net:"B"}], outline:[[-5, -8], [35, -8], [35, 8], [-5, 8]]};
  const cap = R.core.cap, saved = {browser:cap.browser, now:cap.now}, seen = [];
  cap.browser = true;
  try {
    for (const mode of ["walkaround", "hug"]) for (let k = 1; k <= 12; k++) {
      let reads = 0; cap.now = () => (++reads > k ? 1e12 : 0);
      const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[0, 0], mode, width:.2, rules:{clearance:.2}, interactive:true});
      try { const r = s.move([10, 0]); cap.now = () => 0; seen.push({mode, k, status:r.status, timeout:!!r.timeout, anchored:s.click().anchored}); } finally { s.cancel(); }
    }
  } finally { Object.assign(cap, saved); }
  assert.ok(seen.some(x => x.timeout && x.status === "violation"), "some stopped heads are violations: " + JSON.stringify(seen));
  assert.deepEqual(seen.filter(x => x.status === "violation" && x.anchored), [], "a violating head is never anchored");
});

test("a tripped backstop stops the work itself, and a nested call never re-arms it", () => {
  const cluster = [[6.665, .839, 1.018], [4.845, 1.056, .962], [4.889, -1.224, 1.349], [7.005, -.426, .779]].map(([x, y, diameter], k) => ({id:"v" + k, kind:"via", x, y, diameter, drill:.3, layer:"Multi", net:"B"}));
  const board = {kind:"pcb", items:cluster, outline:[[-5, -8], [35, -8], [35, 8], [-5, 8]]};
  const cap = R.core.cap, saved = {browser:cap.browser, now:cap.now};
  const work = trip => {
    let t = 0; cap.browser = true; cap.now = () => trip ? t += 1e6 : 0;
    const s = R.begin(board, new Map(), {net:"S", layer:"Top", start:[0, 0], mode:"walkaround", width:.2, rules:{clearance:.2}, interactive:true});
    try { const w0 = R.core.work(); s.move([10, 0]); return R.core.work() - w0; } finally { s.cancel(); Object.assign(cap, saved); }
  };
  const full = work(false), tripped = work(true);
  // Measured: 32 units of work stopped, 108 not.
  assert.ok(tripped < full / 2, "a stopped move does " + tripped + " queries of work, an unstopped one " + full);
  let t = 0; cap.now = () => t;
  try {
    const trips = cap.trips;
    const r = R.core.realtime(() => {
      t = 50;
      const inner = R.core.realtime(() => { t = 70; R.core.clock(); return {capped:R.core.capped()}; }, {ms:10});
      assert.equal(inner.capped, false, "the inner call runs under the outer 100 ms cap, not its own 10 ms");
      assert.equal(inner.timeout, undefined);
      t = 150; R.core.clock();
      return {capped:R.core.capped()};
    }, {ms:100});
    assert.deepEqual([r.capped, r.timeout, cap.trips - trips], [true, true, 1]);
    assert.equal(R.core.capped(), false, "the cap resets when the outer call returns");
  } finally { Object.assign(cap, saved); }
});

test("MCP routing tools arm the backstop at ten times time_limit_ms (for each multi_route member) and fail with the time-limit text; direct calls stay unarmed", () => {
  for (const m of ["route-suggest-engine", "multi-route", "bus-route"]) require("../../app/packages/pcb-routing/" + m + ".js");
  require("../../app/kernel/transactions/proposal.js");
  require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js"); require("../../mcp/headless.js"); require("../../mcp/authoring.js");
  const call = (op, args = {}, body) => { try { return JSON.parse(globalThis.WaffleHeadless(JSON.stringify({op, args}), body).split("\n")[0]); } catch (e) { return {error:e.message}; } };
  const pad = (id, x, y, net) => ({id, kind:"pad", x, y, w:.6, h:.6, shape:"round", drill:0, layer:"Top", net});
  const d = {...globalThis.Waffle.sheet("pcb", "Board"), outline:[[0, 0], [40, 0], [40, 30], [0, 30]]};
  d.items.push(pad("a", 2, 10, "S"), pad("b", 30, 10, "S"), pad("g", 15, 10, "GND"));
  call("load", {digest:"backstop"}, JSON.stringify({...globalThis.Waffle.project("Backstop"), documents:[d]}));
  const route = {from:{x:2, y:10}, to:{x:30, y:10}, net:"S", time_limit_ms:100}, multi = {starts:[{x:2, y:10}, {x:2, y:11}], nets:["S", "T"], to:[30, 12], time_limit_ms:100};
  const cap = R.core.cap, now = cap.now, trips = cap.trips;
  assert.equal(call("route", route).method, "walkaround");
  assert.equal(call("multi_route", multi).routed, 2);
  let t = 0, step = 600;
  cap.now = () => t += step;   // every read of the clock is 600 ms later: past 10 x 100 ms (2 x that for two members) within a few reads
  try {
    for (const [op, args] of [["route", route], ["suggest_route", route], ["multi_route", multi]])
      assert.match(call(op, args).error || "", op === "multi_route" ? /^Stopped at the time limit \(2000 ms\): / : /^Stopped at the time limit \(1000 ms\): /, op);
    assert.equal(cap.trips, trips + 3);
    assert.equal(R.route(d, new Map(), {from:[2, 10], to:[30, 10], net:"S"}).ok, true, "R.route itself is not armed");
    step = 0;   // the backstop resets after each call, and a clock that does not pass 10 x 100 ms never trips it
    assert.equal(call("route", route).method, "walkaround");
    assert.equal(cap.trips, trips + 3);
  } finally { cap.now = now; }
});

test("offArea marks exactly the grid points insideArea rejects, edges and vertices on grid points included", () => {
  const star = Array.from({length:14}, (_, i) => [5 + (i % 2 ? 2 : 4.5) * Math.cos(Math.PI * i / 7), 5 + (i % 2 ? 2 : 4.5) * Math.sin(Math.PI * i / 7)]);
  const rings = [
    [[1, 1], [8, 1], [8, 6], [1, 6]],                                      // edges and corners on grid points
    [[0, 0], [9, 0], [9, 2], [4, 2], [4, 7], [9, 7], [9, 9], [0, 9]],      // concave, horizontal edges on rows
    [[2, 1], [8.05, 4.5], [2, 8], [2, 8], [3.3, 4.5]],                     // repeated vertex, slanted edges
    star, Array.from({length:512}, (_, i) => [5 + 6 * Math.cos(2 * Math.PI * i / 512), 5 + 6 * Math.sin(2 * Math.PI * i / 512)]),
    // Vertical edges one rounding step either side of 0.1 mm grid points (3 * .1, 0.9 + ulp, ...): x / pitch rounds the wrong way.
    [[.30000000000000004, .55], [2.4000000000000004, .55], [2.4000000000000004, 2.55], [.30000000000000004, 2.55]],
    [[.9000000000000001, .55], [1.8000000000000003, .55], [1.8000000000000003, 2.55], [.9000000000000001, 2.55]]
  ];
  const areas = [{}, {outline:rings[4]}, {outline:rings[1], cutouts:[rings[0], rings[3]]}, {cutouts:[rings[2]]}, {outline:rings[4], corridor:rings[3]}, {corridor:rings[0]}, {outline:rings[5]}, {outline:rings[6]}];
  for (const [x0, y0, pitch] of [[0, 0, .5], [-.3, .2, .1], [1, 1, 1 / 3], [0, 0, .1]]) {
    const nx = Math.ceil((10 - x0) / pitch) + 1, ny = Math.ceil((10 - y0) / pitch) + 1;
    for (const {outline, cutouts, corridor} of areas) {
      const W = {outline, cutouts}, off = R.core.offArea(W, corridor || null, x0, y0, pitch, nx, ny);
      if (!outline && !cutouts && !corridor) { assert.equal(off, null); continue; }
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const x = x0 + i * pitch, y = y0 + j * pitch, inside = R.core.insideOutline(W, x, y) && (!corridor || globalThis.WaffleGeometry.inRingAt(x, y, corridor));
        assert.equal(off[j * nx + i], inside ? 0 : 1, "point " + i + "," + j);
      }
    }
  }
});

test("grid routing reads the board outline per row, not per cell", () => {
  const V = 64, outline = Array.from({length:V}, (_, i) => [10 + 9 * Math.cos(2 * Math.PI * i / V), 10 + 9 * Math.sin(2 * Math.PI * i / V)]);
  const board = {kind:"pcb", outline, items:[{id:"v", kind:"via", x:10, y:10, diameter:1, drill:.5, layer:"Multi", net:"B"}]};
  const W = R.world(board, new Map(), {revision:1});
  let reads = 0;
  W.outline = new Proxy(W.outline, {get(t, k) { if (typeof k === "string" && /^\d+$/.test(k)) reads++; return t[k]; }});
  const r = R.route(board, new Map(), {net:"S", from:[6, 10], to:[14, 10], layers:["Top"], method:"grid", budgetMs:1e6, world:W, width:.2, rules:{clearance:.2}});
  assert.equal(r.method, "grid");
  assert.deepEqual(r.legs[0].points.map(p => p.map(v => +v.toFixed(3))), [[6, 10], [6.9, 9.1], [13.1, 9.1], [14, 10]]);
  // 161 x 81 cells at 0.1 mm: two reads per edge per row (10,368) where each cell used to test the ring (1,669,248).
  assert.ok(reads <= 81 * 2 * V, "outline reads " + reads);
});

test("gridSearch: one A* for the grid router and Route Suggestions, costs from P", () => {
  const nx = 6, ny = 1, N = nx * ny, L = 2, pitch = .5, blocked = new Uint8Array(N * L);
  const P = (viaOK, turn = [0, 0, 0, 0, 0]) => ({layerMul:new Float64Array(L).fill(1), dirPref:new Int8Array(L), dir:0, near:0, turn, ortho:false, epsilon:1, viaOK, viaCost:() => 3});
  const G = {nx, ny, N, L, pitch, x0:0, y0:0, blocked, near:null};
  const straight = R.core.gridSearch(G, P(null), {cell:0, layers:[0]}, {cell:5, layers:[0]});
  assert.deepEqual(straight.states, [0, 1, 2, 3, 4, 5]);
  assert.equal(straight.cost, 2.5);
  blocked[3] = 1;   // layer 0, cell 3
  assert.equal(R.core.gridSearch(G, P(null), {cell:0, layers:[0]}, {cell:5, layers:[0, 1]}).states, null, "no layer change without viaOK");
  const hop = R.core.gridSearch(G, P(() => true), {cell:0, layers:[0]}, {cell:5, layers:[0, 1]});
  assert.deepEqual(hop.states.map(s => [s % N, Math.floor(s / N)]), [[0, 0], [1, 0], [2, 0], [2, 1], [3, 1], [4, 1], [5, 1]]);
  assert.equal(hop.cost, 2.5 + 3);
});

test("grid routes on the dense board keep the router's cost model (an unweighted heuristic, epsilon 1)", () => {
  // A weighted heuristic (epsilon 1.15) makes three of these four longer: 25.337, 25.736 and 18.184 mm.
  const {d, defs} = makeWaffleBenchmarkBoard(10), W = R.world(d, defs), got = [];
  for (const [from, to] of [[[1, .9], [20, 14]], [[.5, 12], [21, 2]], [[2, 6], [16, 7]], [[11, .4], [12, 15]]]) {
    const r = R.route(d, defs, {net:"SIG", from, to, layers:["Top", "Bottom"], width:.2, method:"grid", budgetMs:1e6, world:W});
    got.push([+r.length.toFixed(3), r.legs.map(l => l.layer + " " + l.points.length).join(", ")]);
  }
  assert.deepEqual(got, [[24.719, "Top 3, Bottom 6"], [24.999, "Top 9"], [14.58, "Top 4, Bottom 4"], [18.043, "Top 4, Bottom 5"]]);
});

test("the grid raster finds a feature that lies beyond the window's clearance reach but within reach of an edge cell", () => {
  // A cell is blocked when a feature comes within its clearance plus the slack of half a cell diagonal; the
  // candidate window must reach that far past the grid's edge cells, not only the clearance.
  const board = {kind:"pcb", items:[]}, W = R.world(board, new Map()), rules = R.core.rulesFor(board);
  const ctx = R.core.makeContext(W, rules, {layer:"Top", hw:.1, net:1e9, netName:"SIG"});
  const pitch = .5, slack = pitch * Math.SQRT1_2, grid = {x0:0, y0:0, x1:10, y1:10, pitch, nx:21, ny:21}, hw = .05;
  const x = 10 + ctx.reach + slack / 2;   // the edge cells at x = 10 are ctx.reach + slack / 2 - hw from its copper
  W.scene.addLine([[x, 4], [x, 6]], hw, 0, 0, R.core.NONET);
  const mask = new Uint8Array(grid.nx * grid.ny);
  R.core.stampCells(W, ctx, 0, "track", grid, 0, mask, 1);
  assert.equal(mask[10 * grid.nx + 20], 1, "the edge cell beside the feature is blocked");
  assert.equal(mask[10 * grid.nx + 19], 0, "the next cell in is clear");
});

test("a grid route keeps no search arrays once it returns", () => {
  const gc = (() => {
    if (typeof globalThis.gc === "function") return globalThis.gc;
    try { require("v8").setFlagsFromString("--expose-gc"); return require("vm").runInNewContext("gc"); } catch { return null; }
  })();
  if (!gc || typeof process?.memoryUsage !== "function") return;
  const board = {kind:"pcb", outline:[[0, 0], [120, 0], [120, 80], [0, 80]], items:[{id:"v", kind:"via", x:60, y:40, diameter:1, drill:.5, layer:"Multi", net:"B"}]};
  const W = R.world(board, new Map(), {revision:1}), held = () => { gc(); gc(); return process.memoryUsage().arrayBuffers; };
  const before = held();
  const r = R.route(board, new Map(), {net:"S", from:[5, 40], to:[115, 40], layers:["Top", "Bottom"], method:"grid", budgetMs:1e6, world:W, width:.2, rules:{clearance:.2}});
  assert.equal(r.ok, true);
  // The search needs 14 bytes for each of about 910,000 (cell, layer) states: 12.7 MB that a module-level buffer kept.
  // Up to 1.3 MB (the rasters) can stay held for a moment by an optimising compile that is still running.
  const kept = held() - before;
  assert.ok(kept < 3e6, "bytes held after the route: " + kept);
});

test("addVia checks Bottom layer clearance (span 0..127)", () => {
  const board = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"bot", kind:"track", points:[[3, -2], [3, 2]], width:.4, layer:"Bottom", net:"GND"}
  ]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
  s.move([3, 0]);
  assert.equal(s.addVia().ok, false, "Bottom track blocks via");
});

test("neck-down out of a fine-pitch pad exits at rule min then widens once clear", () => {
  const pads = Array.from({length:5}, (_, k) => ({id:"p" + k, kind:"pad", x:(k - 2) * .4, y:0, w:.2, h:.8, shape:"rect", layer:"Top", net:k === 2 ? "SIG" : "N" + k}));
  const board = {kind:"pcb", items:[...pads, {id:"s", kind:"pad", x:0, y:-6, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}]};
  const saved = globalThis.WaffleRules;
  globalThis.WaffleRules = {resolver:() => (type) => type === "clearance" ? {value:.15} : type === "width" ? {min:.2, preferred:.35, max:1} : undefined};
  try {
    const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
    const r = s.move([0, -6]);
    assert.equal(r.status, "ok");
    assert.ok(r.reached);
    const necks = r.preview.filter(p => p.neck);
    assert.equal(necks.length, 1);
    assert.equal(necks[0].width, .2);
    assert.equal(r.preview.find(p => p.head && !p.neck).width, .35);
    assert.ok(s.click().done);
    const plan = s.commit();
    assert.deepEqual(plan.add.map(t => t.width).sort(), [.2, .35]);
    assert.ok(board.items.every(pad => audit([pad, ...plan.add], .15).worst >= -1e-6), "DRC clean");
  } finally { globalThis.WaffleRules = saved; }
});

test("default 45° posture is straight-first, toggleBend flips, and click continues tangent", () => {
  const board = {kind:"pcb", items:[{id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true});
  assert.deepEqual(s.move([10, 3]).preview[0].points, [[0, 0], [7, 0], [10, 3]]);
  s.toggleBend();
  assert.deepEqual(s.move([10, 3]).preview[0].points, [[0, 0], [3, 3], [10, 3]]);
  // Click after a straight horizontal segment -> continues straight-first.
  assert.ok(s.click().anchored);
  assert.deepEqual(s.move([15, 5]).preview.at(-1).points, [[10, 3], [13, 3], [15, 5]]);
  // Click on that diagonal-ending head -> continues 45°-first.
  assert.ok(s.click().anchored);
  assert.deepEqual(s.move([20, 7]).preview.at(-1).points, [[15, 5], [17, 7], [20, 7]]);
});

test("walkaround glides along clearance on a graze; hug refrains from gratuitous shoves", () => {
  const board = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"t1", kind:"track", points:[[-2, 1], [15, 1]], width:.25, layer:"Top", net:"OTHER"}
  ]};
  // 0.05 mm inside t1's clearance (y = 0.55 limit -> y = 0.60 graze): walkaround slides smoothly to x=5, status=blocked.
  const w = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, mode:"walkaround", width:.25, rules:{clearance:.2}});
  const wr = w.move([5, 0.60]);
  assert.equal(wr.status, "blocked");
  assert.ok(wr.end[0] > 4.5 && wr.end[1] <= 0.55 + 1e-3, "slid along clearance boundary instead of collapsing: " + wr.end);
  assert.ok(audit([...board.items, ...routeItems(wr, "SIG")], .2).worst >= -1e-6);

  // Hug on the same graze does NOT shove t1.
  const h = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, mode:"hug", width:.25, rules:{clearance:.2}});
  const hr = h.move([5, 0.60]);
  assert.equal(hr.pushed.length, 0, "hug does not push on clearance graze");
  assert.ok(hr.end[0] > 4.5);

  // Push mode takes a clear same-length alternate elbow instead of gratuitously pushing, unless bend is locked.
  const elbowBoard = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"t1", kind:"track", points:[[3, -2], [3, 2]], width:.25, layer:"Top", net:"OTHER"}
  ]};
  // Straight-first [0,0]->[7,0]->[10,3] hits t1; alternate [0,0]->[3,3]->[10,3] ALSO hits t1 at x=3, so shift obstacle to [5, -2]..[5, 0.5]:
  const altBoard = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"t1", kind:"track", points:[[5, -2], [5, 0.5]], width:.25, layer:"Top", net:"OTHER"}
  ]};
  const pSess = R.begin(altBoard, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, mode:"push", width:.25, rules:{clearance:.2}});
  const pr1 = pSess.move([10, 3]);
  assert.equal(pr1.pushed.length, 0, "took clear alternate elbow [0,0]->[3,3]->[10,3]");
  // Explicitly locking bend at this anchor via toggleBend() forces pushing when the locked elbow is blocked.
  pSess.toggleBend(); pSess.toggleBend();
  const pr2 = pSess.move([10, 3]);
  assert.equal(pr2.status, "pushed", "locked elbow pushes rather than flipping bend");

  // pushVias: false refuses to shove vias (falls back to walkaround).
  const viaBoard = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"v1", kind:"via", x:5, y:0, diameter:.6, drill:.3, layer:"Multi", net:"OTHER"}
  ]};
  const nv = R.begin(viaBoard, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, mode:"push", pushVias:false, width:.25, rules:{clearance:.2}});
  const nvr = nv.move([10, 0]);
  assert.equal(nvr.pushed.length, 0, "via was not pushed");
  assert.equal(nvr.status, "ok", "walked around immovable via");
  assert.ok(audit([...viaBoard.items, ...routeItems(nvr, "SIG")], .2).worst >= -1e-6);
});

test("weak gloss preserves deliberate user clicks; loops keeps branched tracks", () => {
  const board = {kind:"pcb", items:[
    {id:"p1", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"p2", kind:"pad", x:10, y:4, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}
  ]};
  // Textbook straight-exit + 45° + straight-entry trace.
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, width:.25});
  s.move([5, 0]); s.click();
  s.move([9, 4]); s.click();
  s.move([10, 4]); s.click();
  const weakPlan = s.commit();
  assert.deepEqual(weakPlan.add[0].points, [[0, 0], [5, 0], [9, 4], [10, 4]], "weak gloss keeps user anchors");

  // Strong gloss straightens globally.
  const s2 = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true, width:.25, glossEffort:"strong"});
  s2.move([5, 0]); s2.click();
  s2.move([9, 4]); s2.click();
  s2.move([10, 4]); s2.click();
  const strongPlan = s2.commit();
  assert.equal(strongPlan.add[0].points.length, 3, "strong gloss reduces to 2 segments");

  // Loop removal preserves a track that has a mid-track pad/branch connection.
  const branched = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"mid", kind:"pad", x:5, y:4, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"old", kind:"track", points:[[0, 0], [0, 4], [10, 4], [10, 0]], width:.25, layer:"Top", net:"SIG"}
  ]};
  const sb = R.begin(branched, new Map(), {net:"SIG", layer:"Top", start:[0, 0], interactive:true});
  sb.move([10, 0]); sb.click();
  assert.deepEqual(sb.commit().remove, [], "branched track is not removed as redundant loop");
});

test("hug pushes once the route must cross an obstacle, not only while the cursor is on its copper", () => {
  const board = {kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"t", kind:"track", points:[[5, -3], [5, 3]], width:.3, layer:"Top", net:"OTHER"}
  ], outline:[[-5, -8], [20, -8], [20, 8], [-5, 8]]};
  const s = R.begin(board, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"hug", interactive:true, bend:false});
  const seq = [];
  for (let x = 4.6; x <= 6.01; x += 0.1) { const r = s.move([x, 0]); seq.push(r.pushed.length ? "push" : r.status === "ok" ? "walk" : "graze"); }
  // Near-side graze, then push across the track (including its far-side clearance), then walk round once that is short enough.
  const runs = seq.filter((v, i) => i === 0 || v !== seq[i - 1]);
  assert.deepEqual(runs, ["graze", "push", "walk"], seq.join(" "));
});

test("headless sessions keep diagonal-first elbows and strong gloss", () => {
  const board = () => ({kind:"pcb", items:[
    {id:"a", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"},
    {id:"b", kind:"pad", x:10, y:4, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}
  ], outline:[[-5, -5], [20, -5], [20, 10], [-5, 10]]});
  const s = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"push", corner:"45"});
  s.move([10, 4]); s.click();
  assert.deepEqual(s.commit({makeId:() => "x"}).add[0].points, [[0, 0], [4, 4], [10, 4]]);
  const r = R.route(board(), new Map(), {net:"SIG", layer:"Top", from:[0, 0], to:[10, 4]});
  assert.deepEqual(r.points, [[0, 0], [4, 4], [10, 4]]);
  // Two clicks that leave a jog: a headless commit straightens it, an interactive one keeps the click.
  for (const [interactive, want] of [[false, 3], [true, 4]]) {
    const h = R.begin(board(), new Map(), {net:"SIG", layer:"Top", start:[0, 0], width:.25, interactive});
    h.move([5, 0]); h.click(); h.move([9, 4]); h.click(); h.move([10, 4]); h.click();
    assert.equal(h.commit().add[0].points.length, want, "interactive " + interactive);
  }
});

test("staggered HDI switchLayer offsets microvias, avoids obstacles, bridges intermediate copper, and supports back/toggle", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  require("../../app/packages/drc/rules.js");
  require("../../app/packages/connectivity/connectivity.js");
  const stack = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of stack.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  const hdiBoard = (extraItems = []) => ({
    kind:"pcb", name:"Stagger", id:"sb", outline:[[0, 0], [40, 0], [40, 30], [0, 30]],
    stackup:{version:1, layers:stack.layers, drillPairs:[{from:"Top", to:"Inner 1"}, {from:"Inner 1", to:"Inner 2"}]},
    hdi:{version:1, top:2, bottom:2, stacking:"staggered", microvia:{diameter:.25, drill:.1, ipc4761:"VII"}},
    items:[
      {id:"p0", kind:"pad", x:5, y:5, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"},
      ...extraItems
    ]
  });
  // Obstacle blocks the direct +x stagger position on Inner 2, forcing an angled/sideways stagger.
  const bObs = hdiBoard([{id:"obs", kind:"track", points:[[8.35, 3], [8.35, 7]], width:.2, layer:"Inner 2", net:"OTHER"}]);
  const s = R.begin(bObs, new Map(), {net:"SIG", layer:"Top", start:[5, 5], mode:"walkaround", rules:{clearance:.15}});
  s.move([8, 5]); s.click();
  const sw = s.switchLayer("Inner 2");
  assert.ok(sw.ok, sw.message);
  // Toggling back to Top before moving away removes both staggered vias and the Inner 1 bridge track.
  const backSw = s.switchLayer("Top");
  assert.ok(backSw.ok && backSw.removed, backSw.message);
  assert.equal(s.move([8, 5]).vias.length, 0);
  // Re-switch, preview, and commit.
  assert.ok(s.switchLayer("Inner 2").ok);
  const preview = s.move([12, 8]);
  assert.equal(preview.vias.length, 2, "preview exposes both staggered microvias");
  assert.ok(Math.hypot(preview.vias[1].x - preview.vias[0].x, preview.vias[1].y - preview.vias[0].y) >= 0.25 - 1e-6);
  s.click();
  const plan = s.commit();
  const vias = plan.add.filter(i => i.kind === "via");
  const bridge = plan.add.find(i => i.kind === "track" && i.layer === "Inner 1");
  assert.equal(vias.length, 2);
  assert.ok(vias[0].x !== vias[1].x || vias[0].y !== vias[1].y, "avoids obstacle by staggering off +x");
  assert.ok(bridge, "connecting copper track on Inner 1");
  assert.deepEqual(bridge.points, [[vias[0].x, vias[0].y], [vias[1].x, vias[1].y]]);
  // Clearance audit on Inner 2 against OTHER track.
  const a = audit([bObs.items[1], ...plan.add.filter(i => i.layer === "Inner 2" || (i.kind === "via" && (i.fromLayer === "Inner 2" || i.toLayer === "Inner 2")))], 0.15);
  assert.ok(a.worst >= -1e-6, "staggered via clears Inner 2 obstacle: " + a.worst);
  // Connectivity from Top pad through staggered microvias and Inner 1 bridge to Inner 2 pad has 0 airwires and 0 shorts.
  const bConn = hdiBoard([{id:"p1", kind:"pad", x:12, y:8, w:.5, h:.5, shape:"round", layer:"Inner 2", net:"SIG"}, bObs.items[1]]);
  bConn.items.push(...plan.add);
  const conn = WaffleConnectivity.inspect(bConn, new Map());
  assert.equal(conn.airwires.length, 0, "staggered HDI route is fully connected");
  assert.equal(conn.shorts.length, 0, "staggered HDI route has no shorts");

  // s.back() undoes the entire staggered layer change cleanly.
  const sUndo = R.begin(hdiBoard(), new Map(), {net:"SIG", layer:"Top", start:[5, 5], mode:"walkaround"});
  sUndo.move([8, 5]); sUndo.click();
  assert.ok(sUndo.switchLayer("Inner 2").ok);
  assert.equal(sUndo.back(), true);
  assert.equal(sUndo.state.layer, "Top");
  assert.equal(sUndo.commit().add.filter(i => i.kind === "via").length, 0);
});

test("staggered HDI switchLayer avoids existing route vias, checks linkLayer rules, and addVia checks all staggered parts", () => {
  require("../../app/packages/pcb-stackup/stackup.js");
  require("../../app/packages/pcb-stackup/viastack.js");
  require("../../app/packages/drc/rules.js");
  const stack = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of stack.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  const makeBoard = (extraRules = []) => ({
    kind:"pcb", name:"StaggerEdge", id:"se", outline:[[0, 0], [40, 0], [40, 30], [0, 30]],
    stackup:{version:1, layers:stack.layers, drillPairs:[{from:"Top", to:"Inner 1"}, {from:"Inner 1", to:"Inner 2"}]},
    hdi:{version:1, top:2, bottom:2, stacking:"staggered", microvia:{diameter:.25, drill:.1, ipc4761:"VII"}},
    rules:{version:3, list:[...extraRules]},
    items:[{id:"p0", kind:"pad", x:5, y:5, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"}]
  });
  // First staggered Top -> Inner 2 drops parts at [8, 5] and [8.25, 5] (minStagger 0.25).
  const s = R.begin(makeBoard(), new Map(), {net:"SIG", layer:"Top", start:[5, 5], mode:"walkaround"});
  s.move([8, 5]); s.click();
  assert.ok(s.switchLayer("Inner 2").ok);
  const v1 = s.move([8.25, 5]).vias;
  assert.equal(v1.length, 2);
  // addVia right over the second staggered part (not at v1[0]) must fail viaTooClose.
  assert.equal(s.addVia().ok, false, "addVia checks staggered parts, not only first part [o.x, o.y]");
  // Move away slightly on Inner 2 and switch back to Top: dir[0] (+x? or backward) avoids earlier vias cleanly or takes back.
  s.move([8.25, 5.3]); s.click();
  const swBack = s.switchLayer("Top");
  assert.ok(swBack.ok, swBack.message);

  // When Inner 1 is excluded by RoutingLayers, placeSpan refuses to emit an Inner 1 bridge track.
  require("../../app/kernel/records/design-query-record.js");
  if (!globalThis.WaffleRules) {
    const p = require.resolve("../../app/packages/drc/rules.js");
    delete require.cache[p];
    require(p);
  }
  const denied = makeBoard([{id:"rl", type:"routingLayers", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), excluded:["Inner 1"]}]);
  const sd = R.begin(denied, new Map(), {net:"SIG", layer:"Top", start:[5, 5], mode:"walkaround"});
  sd.move([8, 5]); sd.click();
  const swDenied = sd.switchLayer("Inner 2");
  assert.equal(swDenied.ok, false, "refuses staggered bridge when linkLayer Inner 1 is denied");
  assert.match(swDenied.message, /Inner 1/);

  // Repro: Top (5,10)->(8,10), switch to Inner 2, run to (8,11.5) and back to (8,10.65), switch to Top.
  // Staggered part must respect hole-to-hole spacing against the route's own earlier vias (0 holeToHole DRC).
  const bH2H = makeBoard([{id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254}]);
  bH2H.items = [{id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"}];
  const sH2H = R.begin(bH2H, new Map(), {net:"SIG", layer:"Top", start:[5, 10], mode:"walkaround"});
  sH2H.move([8, 10]); sH2H.click();
  assert.ok(sH2H.switchLayer("Inner 2").ok);
  sH2H.move([8, 11.5]); sH2H.click();
  sH2H.move([8, 10.65]); sH2H.click();
  const swBackTop = sH2H.switchLayer("Top");
  assert.ok(swBackTop.ok, swBackTop.message);
  sH2H.move([12, 10.65]); sH2H.click();
  const h2hPlan = sH2H.commit();
  const h2hAfter = {...bH2H, items:[...bH2H.items, ...h2hPlan.add]};
  const h2hDrc = WaffleRules.drc(h2hAfter, new Map(), WaffleRules.effective(h2hAfter), {types:["holeToHole", "hdiVias"]});
  assert.deepEqual(h2hDrc.violations, [], "0 holeToHole/hdiVias violations: " + JSON.stringify(h2hDrc.violations));

  // Pre-existing same-net board via near the forward stagger site forces a clear stagger direction.
  const bSameNet = makeBoard([{id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254}]);
  bSameNet.items = [
    {id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"},
    {id:"v-exist", kind:"via", x:8.354, y:10, diameter:.25, drill:.1, fromLayer:"Inner 1", toLayer:"Inner 2", microvia:true, ipc4761:"VII", layer:"Multi", net:"SIG"}
  ];
  const sSameNet = R.begin(bSameNet, new Map(), {net:"SIG", layer:"Top", start:[5, 10], mode:"walkaround"});
  sSameNet.move([8, 10]); sSameNet.click();
  assert.ok(sSameNet.switchLayer("Inner 2").ok);
  const snAfter = {...bSameNet, items:[...bSameNet.items, ...sSameNet.commit().add]};
  const snDrc = WaffleRules.drc(snAfter, new Map(), WaffleRules.effective(snAfter), {types:["holeToHole"]});
  assert.deepEqual(snDrc.violations, [], "stagger avoids same-net board via hole-to-hole: " + JSON.stringify(snDrc.violations));

  // Non-HDI 4-layer board: too-close via refuses immediately instead of backing off along the leg.
  const b4 = {
    kind:"pcb", name:"NonHDI4", id:"nh4", outline:[[-5, -10], [30, -10], [30, 10], [-5, 10]],
    stackup:{version:1, layers:WaffleStackup.preset("4").layers, drillPairs:[]},
    items:[{id:"p0", kind:"pad", x:0, y:0, w:1, h:1, shape:"round", layer:"Top", net:"SIG"}]
  };
  const s4 = R.begin(b4, new Map(), {net:"SIG", layer:"Top", start:[0, 0], mode:"walkaround"});
  s4.move([5, 0]); s4.click();
  assert.ok(s4.switchLayer("Bottom").ok);
  s4.move([5.4, 0]); s4.click();
  const sw4 = s4.switchLayer("Inner 1");
  assert.equal(sw4.ok, false, "non-HDI board refuses via too close to previous route via");
  assert.match(sw4.message, /Too close to another via/);

  // spansClear checks Z-span overlap before enforcing holeToHole (non-overlapping spans Top..Inner 1 vs Inner 2..Inner 3 pass).
  const C = R.core;
  const rH2H = C.rulesFor(bH2H, new Map(), {});
  const okZ = C.spansClear(rH2H, [
    {net:"N1", span:{lo:0, hi:1}, placed:{pos:[10, 10], parts:[{x:10, y:10, fromLayer:"Top", toLayer:"Inner 1", extra:{diameter:.25, drill:.1}}], links:[]}},
    {net:"N2", span:{lo:2, hi:3}, placed:{pos:[10.1, 10], parts:[{x:10.1, y:10, fromLayer:"Inner 2", toLayer:"Inner 3", extra:{diameter:.25, drill:.1}}], links:[]}}
  ], {diameter:.25, drill:.1});
  assert.equal(okZ, true, "spansClear allows non-overlapping drill spans within holeToHole");

  // Stacked HDI board: switchLayer onto a pre-existing touching same-net microvia (Top..Inner 1 + Inner 1..Inner 2) is legal.
  const bStack = makeBoard([{id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254, allowStackedMicrovias:true}]);
  bStack.hdi.stacking = "stacked";
  bStack.items = [
    {id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Inner 1", net:"SIG"},
    {id:"v-top", kind:"via", x:8, y:10, diameter:.25, drill:.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, ipc4761:"VII", layer:"Multi", net:"SIG"}
  ];
  const sStack = R.begin(bStack, new Map(), {net:"SIG", layer:"Inner 1", start:[5, 10], mode:"walkaround"});
  sStack.move([8, 10]); sStack.click();
  const swStack = sStack.switchLayer("Inner 2");
  assert.ok(swStack.ok, "stacked microvia onto touching same-net board microvia succeeds: " + swStack.message);

  // Staggered HDI board refuses stacking onto a pre-existing touching same-net board microvia (even when holeToHole.allowStackedMicrovias is default true).
  const bStagNoStack = makeBoard([{id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254}]);
  bStagNoStack.items = [
    {id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Inner 1", net:"SIG"},
    {id:"v-top", kind:"via", x:8, y:10, diameter:.25, drill:.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, ipc4761:"VII", layer:"Multi", net:"SIG"}
  ];
  const sStagNo = R.begin(bStagNoStack, new Map(), {net:"SIG", layer:"Inner 1", start:[5, 10], mode:"walkaround"});
  sStagNo.move([8, 10]); sStagNo.click();
  const swStagNo = sStagNo.switchLayer("Inner 2");
  assert.ok(swStagNo.ok && Math.hypot(swStagNo.via.x - 8, swStagNo.via.y - 10) >= 0.354 - 1e-4, "staggered HDI backs off from touching board microvia instead of stacking");

  // Stacked HDI placeSpan attaches x/y to returned parts so viaTooClose catches toggle-back / proximity instead of NaN.
  const bStackBack = makeBoard([{id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254}]);
  bStackBack.hdi.stacking = "stacked";
  bStackBack.items = [
    {id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"},
    {id:"obs", kind:"pad", x:8.7, y:10, w:.3, h:.3, shape:"round", layer:"Top", net:"OTHER"}
  ];
  const sSB = R.begin(bStackBack, new Map(), {net:"SIG", layer:"Top", start:[5, 10], mode:"walkaround"});
  sSB.move([8, 10]); sSB.click();
  assert.ok(sSB.switchLayer("Inner 2").ok);
  sSB.move([8.7, 10]); sSB.click();
  const swSB = sSB.switchLayer("Top");
  assert.ok(swSB.ok, "stacked toggle-back/backoff succeeds cleanly without NaN");
  if (!swSB.removed) {
    const sbAfter = {...bStackBack, items:[...bStackBack.items, ...sSB.commit().add]};
    const sbDrc = WaffleRules.drc(sbAfter, new Map(), WaffleRules.effective(sbAfter), {types:["holeToHole"]});
    assert.deepEqual(sbDrc.violations, [], "stacked backoff produces 0 holeToHole violations");
  }

  // Grid search gates layer changes on viaFitsSpan rather than mechanical via.legal so microvia-only HDI boards can grid-route.
  const bGridHDI = makeBoard([
    {id:"v-mech", name:"MechVia", type:"viaStyle", enabled:true, priority:2, scope:WaffleDesignQueryRecord.selector("all"), holeMin:0.5, holePreferred:0.5, holeMax:0.8, diameterMin:0.9, diameterPreferred:0.9, diameterMax:1.2},
    {id:"v-micro", name:"MicroVia", type:"viaStyle", enabled:true, priority:1, scope:WaffleDesignQueryRecord.create("via where holeDiameter <= 0.1 mm"), holeMin:0.08, holePreferred:0.1, holeMax:0.15, diameterMin:0.2, diameterPreferred:0.25, diameterMax:0.35}
  ]);
  bGridHDI.items = [
    {id:"p1", kind:"pad", x:5, y:5, w:.4, h:.4, shape:"round", layer:"Top", net:"SIG"},
    {id:"p2", kind:"pad", x:18, y:5, w:.4, h:.4, shape:"round", layer:"Inner 2", net:"SIG"}
  ];
  const gRes = R.route(bGridHDI, new Map(), {method:"grid", net:"SIG", from:[5, 5], to:[18, 5], fromLayer:"Top", toLayer:"Inner 2", layers:["Top", "Inner 2"], viaStyle:{diameter:0.6, drill:0.3}});
  assert.ok(gRes.ok, "grid search routes via microvias even when mechanical viaStyle is illegal: " + gRes.status);

  // Staggered HDI backs off from pre-existing touching board microvia even when holeToHole is disabled (gap=0),
  // and enforces hdiVias.minStagger (0.5 mm) against both board microvias and earlier route microvias.
  const bGap0 = makeBoard([
    {id:"h2h0", name:"H2H0", type:"holeToHole", enabled:false, scope:WaffleDesignQueryRecord.selector("all"), gap:0},
    {id:"hv5", name:"HDI", type:"hdiVias", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), minStagger:0.5, maxStacked:2}
  ]);
  bGap0.items = [
    {id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Inner 1", net:"SIG"},
    {id:"v-top", kind:"via", x:8, y:10, diameter:.25, drill:.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, ipc4761:"VII", layer:"Multi", net:"SIG"}
  ];
  const sGap0 = R.begin(bGap0, new Map(), {net:"SIG", layer:"Inner 1", start:[5, 10], mode:"walkaround"});
  sGap0.move([8, 10]); sGap0.click();
  const swGap0 = sGap0.switchLayer("Inner 2");
  assert.ok(swGap0.ok, "staggered HDI switchLayer with holeToHole disabled backs off: " + swGap0.message);
  assert.ok(Math.hypot(swGap0.via.x - 8, swGap0.via.y - 10) >= 0.5 - 1e-4, "backed off to >= minStagger (0.5 mm) even with holeGap=0: " + Math.hypot(swGap0.via.x - 8, swGap0.via.y - 10));
  const gap0After = {...bGap0, items:[...bGap0.items, ...sGap0.commit().add]};
  assert.deepEqual(WaffleRules.drc(gap0After, new Map(), WaffleRules.effective(gap0After), {types:["hdiVias"]}).violations, [], "0 hdiVias DRC violations with holeGap=0 and minStagger=0.5");

  // Intra-route minStagger=0.5 enforcement between two switches on a staggered HDI board.
  const bIntraStag = makeBoard([
    {id:"h2h", name:"H2H", type:"holeToHole", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), gap:0.254},
    {id:"hv5", name:"HDI", type:"hdiVias", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), minStagger:0.5, maxStacked:2}
  ]);
  bIntraStag.items = [{id:"p0", kind:"pad", x:5, y:10, w:.5, h:.5, shape:"round", layer:"Top", net:"SIG"}];
  const sIS = R.begin(bIntraStag, new Map(), {net:"SIG", layer:"Top", start:[5, 10], mode:"walkaround"});
  sIS.move([8, 10]); sIS.click();
  assert.ok(sIS.switchLayer("Inner 2").ok);
  sIS.move([8, 10.45]); sIS.click();
  const swIS = sIS.switchLayer("Top");
  if (swIS.ok) {
    const isAfter = {...bIntraStag, items:[...bIntraStag.items, ...sIS.commit().add]};
    assert.deepEqual(WaffleRules.drc(isAfter, new Map(), WaffleRules.effective(isAfter), {types:["hdiVias"]}).violations, [], "intra-route switch respects minStagger=0.5 with 0 hdiVias violations");
  }
});

// Another window's edit reads the board again: the route is laid again on the new one (WaffleRouteFeel.restartable).
test("a route restarted on a copy of its board commits the same copper, whatever was done in it", () => {
  let seed = 7; const rnd = n => (seed = seed * 16807 % 2147483647) % n;
  const board = {id:"B", kind:"pcb", layers:["Top", "Bottom"], outline:[[-5, -15], [40, -15], [40, 15], [-5, 15]], items:[
    ...[-.5, .5].map((y, k) => ({id:"s" + k, kind:"pad", x:0, y, w:.6, h:.6, shape:"round", layer:"Top", net:k ? "USB_N" : "USB_P"})), {id:"sig", kind:"pad", x:0, y:-5, w:.5, h:.5, layer:"Top", net:"SIG"},
    ...Array.from({length:24}, (_, k) => k % 3 ? {id:"v" + k, kind:"via", x:3 + k % 8 * 4.2, y:-11 + (k * 5) % 23, diameter:.8, drill:.4, layer:"Multi", net:"N" + k}
      : {id:"t" + k, kind:"track", width:.2, layer:k % 2 ? "Top" : "Bottom", net:"N" + k, points:[[4 + k, -10], [4 + k, -6 + k % 5]]})]};
  const CALLS = [["click"], ["click"], ["click"], ["switchLayer", "Bottom"], ["switchLayer", "Top"], ["addVia"], ["back"], ["cycleCorner", 1], ["toggleBend"], ["toggleFollow"], ["cycleMode", 1], ["setWidth", .3],
    ["nextVia", 1], ["complete", [20, 3]], ["cycleGloss", 1], ["toggleAutoShrink"]];
  const copper = (s, n = 0) => { const p = s.commit({makeId:() => "n" + n++}); return JSON.stringify([p.add, p.modify, [...p.remove].sort()]); };
  const laid = {SIG:0, USB_P:0};
  for (const [begin, net, y] of [[R.begin, "SIG", -5], [WaffleDiffPair.begin, "USB_P", -.5]]) for (let run = 0; run < 40; run++) {
    let now = structuredClone(board), writes = JSON.stringify(now);
    const s = WaffleRouteFeel.restartable(() => begin(now, new Map(), {net, layer:"Top", start:[0, y], width:.2, gap:.2, rules:{clearance:.2}})), done = [];
    for (let k = 0, x = 0; k < 10; k++) {
      for (let m = rnd(3) + 1; m; m--) s.move([x = Math.min(36, x + rnd(20) / 10), y + (rnd(120) - 60) / 10]);
      const [name, ...a] = CALLS[rnd(CALLS.length)]; if (s[name]) { done.push(name); s[name](...a); }
    }
    const old = now; now = structuredClone(board);
    const again = s.restart(), twice = again.session.restart();
    assert.equal(again.whole, true, done.join()); assert.equal(twice.whole, true);
    const want = copper(s); laid[net] += want.length > 12;
    assert.equal(copper(again.session), want, net + " " + done.join()); assert.equal(copper(twice.session), want);
    assert.ok(JSON.stringify(old) === writes && JSON.stringify(now) === writes, "neither board is written");
  }
  assert.ok(Math.min(...Object.values(laid)) > 10, "control: copper laid " + JSON.stringify(laid));
});
test("a restarted route stops at the corner that no longer fits, and says so", () => {
  let wall = [];
  const s = WaffleRouteFeel.restartable(() => R.begin({kind:"pcb", outline:[[-20, -20], [20, -20], [20, 20], [-20, 20]], items:wall}, new Map(), {net:"S", layer:"Top", start:[0, 0], mode:"stop", width:.2, rules:{clearance:.2}}));
  for (const p of [[5, 0], [5, 5], [10, 5]]) { s.move(p); assert.ok(s.click().anchored); }
  wall = [{id:"w", kind:"track", net:"X", width:.2, layer:"Top", points:[[7, -20], [7, 20]]}];
  const {session, whole} = s.restart(), end = session.commit().add[0].points.at(-1);
  assert.equal(whole, false); assert.ok(end[0] < 7 && end[1] === 5, JSON.stringify(end));
});

test("a long way of the pointer is thinned, and its last place kept", () => {
  let moves = 0; const board = () => ({kind:"pcb", outline:[[-20, -20], [20, -20], [20, 20], [-20, 20]], items:[]});
  const s = WaffleRouteFeel.restartable(() => { const b = R.begin(board(), new Map(), {net:"S", layer:"Top", start:[0, 0], width:.2}), move = b.move; b.move = p => { moves++; return move(p); }; return b; });
  for (let k = 0; k <= 3000; k++) s.move([k / 300, Math.sin(k / 50)]);
  s.click(); moves = 0;
  const {session, whole} = s.restart(); assert.ok(whole); assert.ok(moves <= 64, moves + " moves"); assert.deepEqual(session.commit().add[0].points.at(-1), s.commit().add[0].points.at(-1));
});

test("gloss updates W.scene across multiple tracks so opposing shortcuts cannot short", () => {
  // Multi-track glossing: two tracks 2.6mm apart whose independent 45-deg shortcuts cross in the middle
  for (const [netA, netB] of [["A", "B"], ["", ""]]) {
    const b = {kind:"pcb", outline:[[-10, -10], [18, -10], [18, 15], [-10, 15]], items:[
      {id:"tA", kind:"track", net:netA, layer:"Top", width:.2, points:[[0, 0], [0, -2], [1, -3], [10, -3], [10, 4]]},
      {id:"tB", kind:"track", net:netB, layer:"Top", width:.2, points:[[8, 6], [8, 8], [-3, 8], [-4, 7], [-4, 3], [-1, 3]]}
    ]};
    const plan = R.gloss(b, new Map(), {rules:{clearance:.2}});
    R.apply(b, plan);
    const ta = b.items.find(i => i.id === "tA"), tb = b.items.find(i => i.id === "tB");
    let minGap = Infinity;
    for (let i = 1; i < ta.points.length; i++) for (let j = 1; j < tb.points.length; j++) {
      minGap = Math.min(minGap, Math.sqrt(WaffleGeometry.segmentDistanceSquared(...ta.points[i - 1], ...ta.points[i], ...tb.points[j - 1], ...tb.points[j])) - .2);
    }
    assert.ok(minGap >= .2 - 1e-4, `gloss (${netA || "NONET"}/${netB || "NONET"}) must not short tracks (minGap=${minGap.toFixed(4)})`);
  }
});

test("gloss preserves tuned length-matching meanders while still glossing ordinary tracks", () => {
  // Gloss must not flatten tuned length-matching meanders (registered in lengthTuning.meanders or groupId meander:*)
  const meanderPts = [[0, 0], [3, 0], [3, 2], [4, 2], [4, 0], [5, 0], [5, 2], [6, 2], [6, 0], [12, 0]];
  const meanderPts2 = [[0, 6], [3, 6], [3, 8], [4, 8], [4, 6], [5, 6], [5, 8], [6, 8], [6, 6], [12, 6]];
  const wigglyPts = [[0, -6], [3, -6], [3, -8], [9, -8], [9, -6], [12, -6]];
  const bm = {
    kind:"pcb", outline:[[-5, -12], [20, -12], [20, 12], [-5, 12]],
    lengthTuning:{version:1, meanders:[{id:"m1", kind:"single", net:"M1", layer:"Top", source:{trackId:"tm1", a:[0, 0], b:[12, 0]}}]},
    items:[
      {id:"tm1", kind:"track", net:"M1", layer:"Top", width:.2, points:meanderPts.map(p => [...p])},
      {id:"tm2", kind:"track", net:"M2", layer:"Top", width:.2, groupId:"meander:m2", points:meanderPts2.map(p => [...p])},
      {id:"tw", kind:"track", net:"W", layer:"Top", width:.2, points:wigglyPts.map(p => [...p])}
    ]
  };
  const mPlan = R.gloss(bm, new Map(), {rules:{clearance:.2}});
  assert.ok(!mPlan.modify.some(m => m.id === "tm1"), "meander registered in lengthTuning.meanders must not be flattened by gloss");
  assert.ok(!mPlan.modify.some(m => m.id === "tm2"), "meander tagged with groupId meander:* must not be flattened by gloss");
  assert.ok(mPlan.modify.some(m => m.id === "tw"), "ordinary non-meander wiggly track is still glossed");
});

test("Format-2 project rules forwarded through pairTracks, slideRefusal, slideSession, route-feel, and headless route/teardrop commands", () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  const savedContract = globalThis.WaffleLegacyCommandContract;
  if (!globalThis.WaffleLegacyCommandContract) {
    try { require(appFile("legacy-command-contract.js")); } catch {}
    if (!globalThis.WaffleLegacyCommandContract) globalThis.WaffleLegacyCommandContract = {read: []};
  }
  for (const m of ["net-intent", "signals", "project-rules", "teardrops", "pcb-edit", "proposal", "commit", "headless-keeper", "commands-headless"]) {
    require(appFile(m + ".js"));
  }
  try {
  const makeF2 = () => {
    const b = {
      id: "f2-rt", kind: "pcb", name: "F2RT", outline: [[-10, -10], [30, -10], [30, 15], [-10, 15]],
      items: [
        {id: "pa", kind: "pad", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "SIG_ALPHA"},
        {id: "pb", kind: "pad", number: "1", x: 0, y: 2, w: 1, h: 1, shape: "round", layer: "Top", net: "SIG_BETA"},
        {id: "ta", kind: "track", net: "SIG_ALPHA", layer: "Top", width: .2, points: [[0, 0], [5, 0], [5, -2], [10, -2], [10, 0], [15, 0]]},
        {id: "tb", kind: "track", net: "SIG_BETA", layer: "Top", width: .2, points: [[0, 2], [15, 2]]},
        {id: "pOther", kind: "pad", number: "1", x: 0, y: -1.15, w: .6, h: .6, shape: "round", layer: "Top", net: "OTHER"}
      ]
    };
    const raw = {format: "atrium", version: 1, id: "f2-rt-proj", name: "F2RT", documents: [b], library: []};
    WaffleRules.store(b, raw, {
      version: 2, units: "mm",
      diffPairs: [{name: "DP_CUSTOM", positive: "SIG_ALPHA", negative: "SIG_BETA"}],
      list: [{id: "clr-f2", type: "clearance", name: "WideF2", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}}]
    });
    const project = JSON.parse(JSON.stringify(raw));
    return {project, b: project.documents[0]};
  };

  // 1. pairTracks & slideRefusal & slideSession with Format-2 project
  {
    const {project, b} = makeF2();
    const ta = b.items.find(i => i.id === "ta");
    assert.deepEqual(R.pairTracks(b, ["ta"]), [], "without project, Format-2 custom diff pair is unseen");
    assert.equal(R.slideRefusal(b, ta, 0), null, "without project, custom diff pair track is not refused");
    assert.deepEqual(R.pairTracks(b, ["ta"], {project}), ["ta"], "with project, pairTracks finds Format-2 custom diff pair");
    const {project: pSlide, b: bSlide} = makeF2();
    const taSlide = bSlide.items.find(i => i.id === "ta");
    assert.match(R.slideRefusal(bSlide, taSlide, 0, {project: pSlide}) || "", /Differential pair/, "slideRefusal forwards project to pairTracks");
    const {project: pSess, b: bSess} = makeF2();
    const sess = R.slideSession(bSess, new Map(), {id: "ta", seg: 0, project: pSess});
    assert.match(sess.refused || "", /Differential pair/, "slideSession forwards project to slideRefusal");
  }

  // 2. route-feel singleTracks (editTracks "route-gloss") respects Format-2 custom diff pair
  {
    const {project, b} = makeF2();
    const infos = [];
    const host = {
      doc: () => b, project: () => project, defs: () => new Map(), selection: () => ["ta"],
      units: () => "mm", revision: () => 1, edit: () => { throw Error("should not gloss pair track"); },
      info: msg => infos.push(msg)
    };
    WaffleRouteFeel.editTracks("route-gloss", host, {mode: () => "walkaround", transition: () => "mitered"});
    assert.ok(infos.some(m => /Differential pair tracks/.test(m)), "route-feel singleTracks must detect Format-2 diff pair via host.project(): " + JSON.stringify(infos));
  }

  // 3. commands-headless route_gloss, route_retrace, and teardrops forward project: p
  {
    const H = require("../support/command-host.cjs");
    const {project: p1} = makeF2();
    const g = H.run(p1, "route_gloss", {document_id: "f2-rt", ids: ["ta"]});
    assert.deepEqual(g.pair_tracks, ["ta"], "MCP route_gloss detects Format-2 custom diff pair");
    assert.equal(g.modified, 0, "MCP route_gloss leaves Format-2 diff pair track alone");

    const {project: p2} = makeF2();
    const rt = H.run(p2, "route_retrace", {document_id: "f2-rt", ids: ["ta"]});
    assert.deepEqual(rt.pair_tracks, ["ta"], "MCP route_retrace detects Format-2 custom diff pair");
    assert.equal(rt.retraced, 0, "MCP route_retrace leaves Format-2 diff pair track alone");

    // Teardrops: pOther is 1.15mm from pa (r=0.5, pOther r=0.3 -> edge gap 0.35mm).
    // Default clearance (0.2mm) would allow a teardrop on pa/ta; Format-2 1.5mm clearance must skip it!
    const {project: p3} = makeF2();
    const td = H.run(p3, "teardrops", {document_id: "f2-rt", action: "add", ids: ["pa", "ta"]});
    assert.equal(td.added, 0, "MCP teardrops forwards project and skips teardrop violating 1.5mm Format-2 clearance");
    assert.ok(td.skipped > 0, "MCP teardrops reports skipped teardrop due to Format-2 clearance");
  }
  } finally {
    if (savedContract === undefined) delete globalThis.WaffleLegacyCommandContract;
    else globalThis.WaffleLegacyCommandContract = savedContract;
  }
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message || e)); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " router test(s) failed"); }
