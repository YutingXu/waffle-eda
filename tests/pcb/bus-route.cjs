"use strict";
// Interactive Bus Routing (app/packages/pcb-routing/bus-route.js) on a DDR4-style board (tests/pcb/ddr-board.js): bus discovery and ordering,
// parallel spacing, diff pairs kept coupled, walkaround and group push, via arrays, arcs, neck-down, live length
// readout, finishing into the destination pads with pin swaps, tune-to-tolerance, and DRC 0. Geometry is checked
// independently of the router (segment distances computed here).
const assert = require("node:assert/strict");
const {pointSeg, segSeg} = require("../support/segment-distance.cjs");
for (const m of ["model", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "rules", "connectivity", "stackup", "query", "length-tuning", "topology", "router", "pin-swap", "multi-route", "bus-route"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("./ddr-board.js");
const B = WaffleBusRoute, R = WaffleRouter;
const cases = [];
const test = (name, run) => cases.push({name, run});

const gap = (t, u) => { let m = Infinity; for (let i = 1; i < t.points.length; i++) for (let j = 1; j < u.points.length; j++) m = Math.min(m, segSeg(t.points[i - 1], t.points[i], u.points[j - 1], u.points[j])); return m - t.width / 2 - u.width / 2; };
const padGap = (t, x, y, r) => { let m = Infinity; for (let i = 1; i < t.points.length; i++) m = Math.min(m, pointSeg([x, y], t.points[i - 1], t.points[i])); return m - t.width / 2 - r; };
const plen = p => { let s = 0; for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return s; };
const clone = b => JSON.parse(JSON.stringify(b));
function applyAll(board, plan) {
  for (const sw of plan.swaps || []) { const p = board.items.find(i => i.id === sw.partId); for (const [a, b] of sw.pairs) { const x = p.pinNets[a]; p.pinNets[a] = p.pinNets[b]; p.pinNets[b] = x; } }
  R.apply(board, plan); WaffleLength.invalidate?.(board); R.invalidate(board);
  return board;
}
function drc(board, defs, nets) {
  const out = WaffleRules.drc(board, defs, board.rules, {});
  return out.violations.filter(v => v.type !== "unrouted" || nets.includes(v.net));
}
// Every pair of bus tracks on the same layer and different nets keeps the clearance (0.1).
function assertClear(tracks, min = 0.1) {
  for (let i = 0; i < tracks.length; i++) for (let j = i + 1; j < tracks.length; j++) {
    const a = tracks[i], b = tracks[j];
    if (a.layer !== b.layer || a.net === b.net) continue;
    const g = gap(a, b);
    assert.ok(g >= min - 1e-6, a.net + " / " + b.net + " gap " + g.toFixed(5));
  }
}
const headOf = (r, net) => r.preview.filter(p => p.net === net && p.head).at(-1);

test("bus discovery: query, net class, groups, pairs and copper ends", () => {
  const {board, defs, BYTE, ADDR} = makeAtriumDDRBoard();
  assert.deepEqual(B.busNets(board, defs, {query: "InNetClass('DDR_BYTE0')"}), BYTE);
  for (const query of ["InNet('DQ0') Or InNet('DQS0_P')", 'object where net.name = "DQ0" or net.name = "DQS0_P"']) {
    assert.deepEqual(B.busNets(board, defs, {query}).sort(), ["DQ0", "DQS0_P"], query);
  }
  assert.deepEqual(B.busNets(board, defs, {netClass: "DDR_ADDR"}), ADDR);
  const names = B.groups(board, defs).map(g => g.name);
  assert.ok(names.includes("DDR_BYTE0") && names.includes("DDR_ADDR"), names.join(","));
  const pairs = B.pairsOf(board, BYTE);
  assert.equal(pairs.get("DQS0_P")?.negative, "DQS0_N");
  const near = B.membersNear(board, defs, BYTE, [18, 25]);
  assert.equal(near.length, 11);
  for (const m of near) assert.ok(Math.abs(m.at[0] - 17.8) < 1e-9, m.net + " starts on U1's east column");
  assert.throws(() => B.busNets(board, defs, {netClass: "NOPE"}), /No net class/);
});

test("bus discovery preserves a dangling end outside its actual layer land", () => {
  const {F4,F5,mirroredLandPoint,mirroredTopRow,landContacts}=require("../support/a1-geometry.cjs");
  const part={...F4.part,mirror:true,id:"U1",kind:"part",def:"g17",pinNets:{"1":"DATA"}};
  const def={id:part.def,footprint:{pads:[]}}, defs=new Map([[def.id,def]]);
  function probe(pad,local,row,inside,label){
    def.footprint.pads=[{...F4.pad,number:"1",drill:0,layer:"Top",...pad}];
    const at=mirroredLandPoint(local,row), far=mirroredLandPoint([local[0]+8,local[1]+.4],row);
    const trace={kind:"track",net:"DATA",id:"trace",layer:"Top",points:[at,far],width:.01};
    const board={kind:"pcb",items:[part,trace]};
    const ends=B.endpoints(board,defs,"DATA");
    assert.equal(ends.some(e=>e.kind==="track"&&e.at[0]===at[0]&&e.at[1]===at[1]),!inside,label+" copper end");
    assert.equal(B.membersNear(board,defs,["DATA"],at)[0].kind,inside?"pad":"track",label+" nearest routable end");
  }
  for(const {shape,poly,point,inside} of landContacts)
    probe({shape,poly,w:F5.w,h:F5.h,roundrectRadiusRatio:F5.radiusRatio},point,{},inside,shape);
  const pad={stackMode:"full",padStack:{Top:mirroredTopRow}};
  probe(pad,[.53,.64],mirroredTopRow,true,"shifted width-only row");
  probe(pad,[.75,.22],{},false,"nominal pad omitted");
});
test("all conflict modes place a clear ribbon and discard an undone anchor", () => {
  for (const mode of R.modes) {
    const board={kind:"pcb",items:[]}, defs=new Map(), members=[{net:"D0",at:[0,0]},{net:"D1",at:[0,.6]}];
    const s=B.begin(board,defs,{members,mode});
    const first=s.move([12,.3]);
    assert.equal(first.status,"ok",mode); assert.equal(first.preview.filter(p=>p.head).length,2);
    const lines=first.preview;
    assert.equal(s.move([12,.3]).preview,lines,"same snapped point reuses both lanes");
    assert.ok(s.click().anchored); assert.ok(s.back()); assert.deepEqual(s.commit().add,[]);
    const plan=B.begin(board,defs,{members,mode});
    plan.move([12,.3]);plan.click();
    const placed=plan.commit();
    assert.equal(placed.add.length,2);assertClear(placed.add,.2);
    assert.equal(board.items.length,0,"planning leaves the board alone");
  }
});

test("ribbon: parallel at the rule pitch, ordered by pin geometry, diff pair coupled, one cursor drives all", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  const r = s.move([30, 24.6]);
  assert.equal(r.status, "ok");
  assert.deepEqual(r.bus.order, BYTE, "the order follows the pins across the direction of travel");
  assert.equal(r.bus.crossing, false);
  const heads = BYTE.map(n => ({...headOf(r, n), net: n}));
  // Neighbours run parallel: the head segments of adjacent members are at exactly width + gap (pair: width + pair gap).
  for (let i = 1; i < heads.length; i++) {
    const a = heads[i - 1], b = heads[i], want = a.net === "DQS0_P" && b.net === "DQS0_N" ? 0.12 : 0.1;
    const g = gap(a, b);
    assert.ok(Math.abs(g - want) < 2e-4, a.net + "-" + b.net + " gap " + g + " want " + want);
  }
  // Every member ends at the same distance along the ribbon (the cursor drives the whole group).
  const ends = heads.map(h => h.points.at(-1)[0]);
  assert.ok(Math.max(...ends) - Math.min(...ends) < 1e-6, "ends line up: " + ends);
  assert.equal(r.end[0], 30);
  // No two members of the bus touch anywhere, including the gather from the BGA column.
  assertClear(r.preview.map(p => ({...p, width: p.width})));
  // Reorder: reversing before the first anchor mirrors the lanes; it is refused afterwards.
  assert.equal(s.reverse(), true);
  assert.deepEqual(s.move([30, 24.6]).bus.order, BYTE.slice().reverse());
  assert.equal(s.setOrder(BYTE), true);
  s.move([30, 24.6]); s.click();
  assert.equal(s.reverse(), false);
});

test("walkaround: the ribbon goes round the mounting pad as a group, every member clears it", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "walkaround"});
  s.move([22, 24.6]); s.click();
  const r = s.move([39, 24.6]);
  assert.equal(r.status, "ok");
  const tracks = r.preview.filter(p => p.head);
  for (const t of tracks) assert.ok(padGap(t, 33, 24.6, 1.2) >= 0.1 - 1e-6, t.net + " clears H1: " + padGap(t, 33, 24.6, 1.2));
  // All members pass H1 on the same side.
  const side = t => { for (let i = 1; i < t.points.length; i++) { const a = t.points[i - 1], b = t.points[i]; if ((a[0] - 33) * (b[0] - 33) <= 0 && a[0] !== b[0]) return Math.sign(a[1] + (b[1] - a[1]) * (33 - a[0]) / (b[0] - a[0]) - 24.6); } return 0; };
  const sides = new Set(tracks.map(side));
  assert.equal(sides.size, 1, "one side: " + [...sides]);
  assertClear(r.preview);
});

test("a ribbon move that runs out of work stops short of the cursor", () => {
  for (const [moveBudgetMs, status] of [[undefined, "ok"], [1e-9, "blocked"]]) {
    const {board, defs, BYTE} = makeAtriumDDRBoard();
    const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "walkaround", moveBudgetMs});
    s.move([22, 24.6]); s.click();
    assert.equal(s.move([39, 24.6]).status, status, "move budget " + moveBudgetMs);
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

test("the real-time backstop stops an interactive ribbon move and says so; a headless one ignores it", () => {
  const trips = R.core.cap.trips;
  for (const [o, status] of [[{interactive: true}, "timeout: Stopped at the time limit (200 ms)"], [{}, "ok"]]) {
    const {board, defs, BYTE} = makeAtriumDDRBoard();
    const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "walkaround", ...o});
    s.move([22, 24.6]); s.click();
    assert.equal(withCap(() => { const r = s.move([39, 24.6]); return r.timeout ? "timeout: " + r.statusText.split(":")[0] : r.status; }), status, JSON.stringify(o));
  }
  assert.equal(R.core.cap.trips, trips + 1);
});

test("push: the ribbon shoves another net's track as a group; Backspace and cancel restore it", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "push"});
  s.move([21.5, 24.6]); s.click();
  const r = s.move([29, 24.6]);
  assert.equal(r.status, "pushed", r.status);
  const g7 = r.pushed.find(p => p.id === "GPIO7");
  assert.ok(g7, "GPIO7 is shoved");
  assert.ok(r.hidden.includes("GPIO7"));
  const pushed = {...g7, width: 0.1};
  for (const t of r.preview) assert.ok(gap(t, pushed) >= 0.1 - 1e-6, t.net + " to shoved GPIO7: " + gap(t, pushed));
  // GPIO7 keeps its ends.
  const orig = board.items.find(i => i.id === "GPIO7");
  assert.deepEqual(g7.points[0], orig.points[0]); assert.deepEqual(g7.points.at(-1), orig.points.at(-1));
  s.click();
  const plan = s.commit();
  const mod = plan.modify.find(m => m.id === "GPIO7");
  assert.ok(mod, "the shove is part of the commit (one undo step)");
  const after = applyAll(clone(board), plan);
  const gp = after.items.find(i => i.id === "GPIO7");
  for (const t of after.items.filter(i => i.kind === "track" && BYTE.includes(i.net))) assert.ok(gap(t, gp) >= 0.1 - 1e-6);
  // Backspace removes the anchored segment and the shove with it.
  const s2 = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "push"});
  s2.move([21.5, 24.6]); s2.click(); s2.move([29, 24.6]); s2.click();
  assert.equal(s2.back(), true);
  assert.equal(s2.commit().modify.length, 0);
});

test("via arrays: staggered and in-line, via-to-via clearance, continue on the new layer", () => {
  for (const pattern of ["staggered", "inline"]) {
    const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: pattern === "staggered"});
    const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", viaPattern: pattern});
    s.move([22, 24.6]); s.click();
    const v = s.switchLayer("Bottom");
    assert.equal(v.ok, true, v.message);
    assert.equal(v.vias, 11); assert.equal(v.pattern, pattern);
    const r = s.move([34, 24.6]);
    assert.equal(r.layer, "Bottom"); assert.equal(r.status, "ok");
    s.click();
    const plan = s.commit(), vias = plan.add.filter(i => i.kind === "via");
    assert.equal(vias.length, 11);
    assert.deepEqual(new Set(vias.map(x => x.net)), new Set(BYTE));
    for (let i = 0; i < vias.length; i++) for (let j = i + 1; j < vias.length; j++) {
      const d = Math.hypot(vias[i].x - vias[j].x, vias[i].y - vias[j].y);
      assert.ok(d >= 0.45 + 0.1 - 1e-6, pattern + " via-to-via " + d);
    }
    if (pattern === "staggered") assert.equal(new Set(vias.map(x => x.x.toFixed(3))).size, 2, "two rows");
    else assert.equal(new Set(vias.map(x => x.x.toFixed(3))).size, 1, "one row");
    const tracks = plan.add.filter(i => i.kind === "track");
    assert.ok(tracks.some(t => t.layer === "Bottom") && tracks.some(t => t.layer === "Top"));
    assertClear(tracks);
    const after = applyAll(clone(board), plan);
    const bad = drc(after, defs, []).filter(x => !["matchedLengths", "unrouted"].includes(x.type));
    assert.deepEqual(bad.map(x => x.type + " " + x.message), [], pattern + " DRC");
  }
});

test("corners: 45° mitres and concentric arcs keep the pitch; inner members are shorter than outer ones", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  for (const corner of ["45", "45arc", "90arc"]) {
    const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", corner});
    s.move([24, 24.6]); s.click();
    const r = s.move([34, 14]);
    assert.equal(r.status, "ok", corner);
    const heads = BYTE.map(n => ({...headOf(r, n), net: n}));
    for (let i = 1; i < heads.length; i++) {
      const want = heads[i - 1].net === "DQS0_P" ? 0.12 : 0.1, g = gap(heads[i - 1], heads[i]);
      assert.ok(g >= want - 1e-4 && g <= want + 2e-3, corner + " " + heads[i - 1].net + " gap " + g);
    }
    // Turning left (toward -y): the member with the smallest offset (DQ0, north) is on the inside.
    const ls = heads.map(h => plen(h.points));
    assert.ok(ls[0] < ls[ls.length - 1], corner + " inner shorter: " + ls[0] + " < " + ls.at(-1));
    if (corner !== "45") assert.ok(heads.every(h => h.points.length > 6), "arcs are polylines");
  }
});

test("neck down and spread out: minimum width and gap from the rules, then back", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s.move([24, 24.6]); s.click();
  assert.equal(s.toggleNeck(), true);
  let r = s.move([30, 24.6]);
  assert.equal(r.bus.neck, true);
  const heads = BYTE.map(n => ({...headOf(r, n), net: n}));
  assert.ok(heads.every(h => Math.abs(h.width - 0.09) < 1e-9), "necked width");
  assert.ok(Math.abs(gap(heads[0], heads[1]) - 0.1) < 2e-4);
  assert.ok(r.bus.pitch < 0.2);
  s.click();
  assert.equal(s.toggleNeck(), false);
  r = s.move([36, 24.6]);
  assert.equal(r.bus.neck, false);
  s.click();
  assertClear(s.commit().add.filter(i => i.kind === "track"));
});

test("live readout: per-member length and delay with a tolerance band against the group", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  const r = s.move([30, 24.6]);
  assert.equal(r.bus.group, "MatchedLengths_Byte0");
  assert.equal(r.bus.tolerance, 0.254);
  assert.equal(r.bus.members.length, 11);
  for (const m of r.bus.members) {
    assert.ok(m.length > 10 && m.delay > m.length * 5, m.net + " length " + m.length + " delay " + m.delay);
    assert.ok(["ok", "close", "out"].includes(m.band));
  }
  // The longest member is the reference, so it reads 0 and green.
  assert.ok(r.bus.members.some(m => m.delta === 0 && m.band === "ok"));
  // Deltas are consistent with the lengths.
  const longest = Math.max(...r.bus.members.map(m => m.projected));
  for (const m of r.bus.members) assert.ok(Math.abs(m.delta - (m.projected - longest)) < 1e-5);
});

test("finish: fan into the destination pads, swapping DQ bits to remove crossings; refused without swaps", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s.move([26, 24.6]); s.click(); s.move([40, 24.6]); s.click();
  const no = s.complete([43, 25], {swap: false});
  assert.equal(no.ok, false); assert.equal(no.crossing, true);
  const c = s.complete([43, 25]);
  assert.equal(c.ok, true, c.message);
  assert.equal(c.swaps.length, 4);
  const plan = s.commit();
  assert.equal(plan.done, true);
  const after = applyAll(clone(board), plan);
  // After the swaps every bus net connects U1 to U2 (no unrouted bus net) and nothing violates clearance.
  const bad = drc(after, defs, BYTE).filter(x => x.type !== "matchedLengths");
  assert.deepEqual(bad.map(x => x.type + " " + (x.net || "") + " " + (x.message || "")), []);
  assertClear(after.items.filter(i => i.kind === "track" && BYTE.includes(i.net)));
});

test("tune group: the ribbon spreads in a tuning zone and every member ends within tolerance, DRC 0", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const r = B.route(board, defs, {nets: BYTE, from: [18, 25], layer: "Top", waypoints: [[26, 24.6], [40, 24.6]], finish: {to: [43, 25]}});
  assert.equal(r.done, true);
  const after = applyAll(clone(board), {...r.plan, swaps: r.swaps});
  const before = drc(after, defs, BYTE);
  assert.ok(before.some(x => x.type === "matchedLengths"), "untuned: lengths differ");
  const t = B.tuneGroup(after, defs, BYTE);
  assert.equal(t.ok, true, JSON.stringify(t.after));
  assert.ok(t.zone && t.zone.bumps.some(n => n > 0), "tuned in a zone");
  for (const m of t.after) assert.ok(Math.abs(m.length - t.target) <= 0.254 + 1e-6, m.net + " " + m.length + " vs " + t.target);
  applyAll(after, t.plan);
  assert.deepEqual(drc(after, defs, BYTE).map(x => x.type + " " + (x.net || "") + " " + (x.actual ?? "")), []);
});

test("full byte lane: push, two via arrays, finish with swaps, tune; then the ADDR group as one fly-by ribbon U1 -> U2 -> U3; DRC 0", () => {
  const {board, defs, BYTE, ADDR} = makeAtriumDDRBoard();
  const r = B.route(board, defs, {nets: BYTE, from: [18, 25], layer: "Top", mode: "push", waypoints: [[22.5, 24.6], [34.5, 24.6]],
    layers: [{after: 0, layer: "Bottom", pattern: "staggered"}, {after: 1, layer: "Top", pattern: "staggered"}], finish: {to: [43, 25]}, tune: true});
  assert.equal(r.ok, true, JSON.stringify(r.tune));
  assert.equal(r.vias, 22);
  assert.equal(r.swaps.length, 4);
  const b = applyAll(clone(board), {...r.plan, swaps: r.swaps});
  // The address group as one continuous fly-by ribbon in the topology's load order (U1 -> U2 -> U3), on Bottom after a
  // via array: it passes through U2's via-in-pad balls and carries on to U3, the last load.
  const fb = B.route(b, defs, {nets: ADDR, from: [15, 19], layer: "Top", waypoints: [[15, 16], [15, 12], [40, 12], [45, 31], [58, 31]],
    layers: [{after: 0, layer: "Bottom"}], visits: [{after: 2, to: [45, 20]}], finish: {to: [60, 20]}});
  assert.equal(fb.done, true);
  assert.deepEqual(fb.steps.filter(x => x.visited).map(x => [x.visited, x.next]), [["U2", "U3"]]);
  applyAll(b, fb.plan);
  for (const n of ADDR) {
    const t = WaffleTopology.analyze(b, defs, n);
    assert.equal(t.shape, "chain", n);
    assert.deepEqual(t.loads.map(l => l.ref), ["U2", "U3"], n + " load order");
    for (const l of t.loads) assert.ok(l.stub <= 0.5, n + " stub at " + l.ref + ": " + l.stub);
  }
  assert.deepEqual(drc(b, defs, BYTE.concat(ADDR)).map(x => x.type + " " + (x.net || "") + " " + (x.message || "")), []);
});

test("fly-by: one ribbon visits U2 then U3 in the topology's order, tuned hop by hop so each load sees matched arrivals", () => {
  const {board, defs, ADDR} = makeAtriumDDRBoard();
  const r = B.route(board, defs, {nets: ADDR, from: [15, 19], layer: "Top", waypoints: [[15, 16], [15, 12], [40, 12], [45, 31], [58, 31]],
    layers: [{after: 0, layer: "Bottom"}], visits: [{after: 2, to: [70, 0]}], finish: {to: [70, 0]}, tune: true});
  // The click points are far from both DRAMs: the load order (specFor) picks U2, then U3.
  assert.deepEqual(r.loads, ["U2", "U3"]);
  assert.equal(r.hops.length, 2);
  assert.equal(r.tune.ok, true, r.tune.report);
  for (const h of r.tune.hops) assert.ok(h.spread <= 0.254, "hop " + h.hop + " spread " + h.spread);
  const b = applyAll(clone(board), r.plan);
  assert.deepEqual(drc(b, defs, ADDR).map(x => x.type + " " + (x.net || "")), []);
});

test("re-route bus: after U2 moves, the bus is routed again from its pads' new positions with the same clicks", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s.move([26, 24.6]); s.click(); s.move([40, 24.6]); s.click();
  assert.equal(s.complete([43, 25]).done, true);
  const rec = s.record(), plan = s.commit();
  assert.deepEqual(rec.clicks.map(c => c.kind), ["click", "click", "visit"]);
  const b = applyAll(clone(board), plan);
  rec.ids = plan.add.map(i => i.id);
  b.items.find(i => i.id === "U2").x += 0.6; R.invalidate(b);
  const out = B.reroutePlan(b, defs, rec);
  assert.equal(out.r.done, true);
  assert.equal(out.remove.length, plan.add.length);
  R.apply(b, {add: out.r.plan.add, remove: out.remove, modify: out.r.plan.modify}); R.invalidate(b); WaffleLength.invalidate?.(b);
  assert.deepEqual(drc(b, defs, BYTE).filter(x => x.type !== "matchedLengths").map(x => x.type + " " + (x.net || "")), []);
});

test("a bus with a locked track: tuning and re-routing leave it, work on the others and count it", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s.move([26, 24.6]); s.click(); s.move([40, 24.6]); s.click(); s.complete([43, 25]);
  const rec = s.record(), plan = s.commit(), b = applyAll(clone(board), plan);
  rec.ids = plan.add.map(i => i.id);
  const pairs = B.pairsOf(b, BYTE), single = BYTE.find(n => !pairs.get(n)), tracks = n => b.items.filter(i => i.kind === "track" && i.net === n);
  for (const t of tracks(single)) t.locked = true;
  const n = tracks(single).length, kept = JSON.stringify(tracks(single));
  const t = B.tuneGroup(b, defs, BYTE);
  assert.ok(t.plan.modify.length, "the others are tuned");
  assert.ok(!t.plan.modify.some(c => tracks(single).some(x => x.id === c.id)));
  assert.equal(t.locked, n); assert.ok(t.report.endsWith(" (" + n + " locked kept)"), t.report);
  b.items.find(i => i.id === "U2").x += 0.6; R.invalidate(b);
  const out = B.reroutePlan(b, defs, rec);
  assert.equal(out.locked, n);
  assert.deepEqual(new Set(out.r.plan.add.map(i => i.net)), new Set(BYTE.filter(x => x !== single)));
  R.apply(b, {add: out.r.plan.add, remove: out.remove, modify: out.r.plan.modify});
  assert.equal(JSON.stringify(tracks(single)), kept);
  B.updateRecord(b, rec, out.r.plan.add);
  assert.ok(tracks(single).every(i => rec.ids.includes(i.id)), "it stays in the bus");
  for (const x of BYTE) for (const i of tracks(x)) i.locked = true;
  assert.throws(() => B.reroutePlan(b, defs, rec), /tracks are locked/);
});

test("Backspace removes the last ribbon segment, cancel clears everything; the board is never touched", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const items = JSON.stringify(board.items);
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s.move([24, 24.6]); s.click(); s.move([28, 22]); s.click();
  assert.equal(s.state.anchors, 2);
  assert.equal(s.back(), true);
  assert.equal(s.state.anchors, 1);
  const one = s.commit().add.filter(i => i.kind === "track");
  assert.ok(one.every(t => t.points.every(p => p[0] <= 24 + 1e-6)), "only the first segment is left");
  s.cancel();
  assert.equal(s.commit().add.length, 0);
  assert.equal(JSON.stringify(board.items), items);
});

test("move cost: p95 of a ribbon move with push active stays inside a frame budget", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const s = B.begin(board, defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "push"});
  s.move([21.5, 24.6]); s.click();
  const ms = [];
  for (let i = 0; i < 120; i++) {
    const x = 22 + 12 * (i / 119), y = 24.6 + Math.sin(i / 7) * 1.5;
    const c = R.core.clock(); s.move([x, y]); ms.push(R.core.clock() - c);
  }
  ms.sort((a, b) => a - b);
  const p95 = ms[Math.floor(ms.length * 0.95)];
  console.log("  ribbon push move: p95 " + p95.toFixed(2) + " ms of work");
  // Work is counted, not timed: a band of 1.5x either side of the measured value fails when the budgets stop holding
  // (more work) and when the work clock stops counting (none).
  assert.ok(p95 > .25 / 1.5 && p95 < .25 * 1.5, "p95 " + p95 + " ms of work, measured 0.25");
});

test("H1: cross-leg and self-via collisions are detected in firstHit and switchLayer", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  const sub = BYTE.slice(0, 4);
  const s = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", mode: "stop"});
  s.move([28, 24.6]); s.click();
  assert.equal(s.switchLayer("Bottom").ok, true);
  s.move([34, 24.6]); s.click();
  assert.equal(s.switchLayer("Top").ok, true);
  // Route south, then turn back west right across leg 0 and the first via array on Top: stop mode must cut back before hitting them.
  s.move([36, 29]); s.click();
  s.move([24, 29]); s.click();
  const r = s.move([24, 20]);
  assert.equal(r.status, "blocked", "turning back through leg 0 on Top is blocked");
  s.click();
  const plan = s.commit();
  const tracks = plan.add.filter(i => i.kind === "track"), vias = plan.add.filter(i => i.kind === "via");
  assertClear(tracks, 0.1);
  for (const t of tracks) for (const v of vias) {
    if (t.net === v.net) continue;
    assert.ok(padGap(t, v.x, v.y, v.diameter / 2) >= 0.1 - 1e-6, t.net + " clears self-via " + v.net);
  }
  // switchLayer back onto Top right on top of existing vias must not overlap existing vias.
  const s2 = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", mode: "walkaround"});
  s2.move([24, 24.6]); s2.click();
  assert.equal(s2.switchLayer("Bottom").ok, true);
  s2.move([26, 24.6]); s2.click();
  const backUp = s2.switchLayer("Top");
  if (backUp.ok) {
    const p2 = s2.commit(), v2 = p2.add.filter(i => i.kind === "via");
    for (let i = 0; i < v2.length; i++) for (let j = i + 1; j < v2.length; j++) {
      const d = Math.hypot(v2[i].x - v2[j].x, v2[i].y - v2[j].y);
      const minD = v2[i].net === v2[j].net ? Math.max(v2[i].diameter, v2[j].diameter) : (v2[i].diameter + v2[j].diameter) / 2 + 0.1;
      assert.ok(d >= minD - 1e-6, "stacked switchLayer vias keep clearance: " + d + " vs " + minD);
    }
  }
});

test("H2: fanout starts trace sourceParts (no false fly-by) and intermediate fly-by explains pin-swap refusal", () => {
  const {board, defs, BYTE, ADDR} = makeAtriumDDRBoard({obstacles: false});
  // Add short fanout tracks + vias out of U1 pads and start the bus from those fanout vias.
  const u1Pads = B.membersNear(board, defs, BYTE, [18, 25]);
  const fanIds = [];
  u1Pads.forEach((m, k) => {
    const end = [m.at[0] + 1.2, m.at[1]];
    board.items.push({id: "ft" + k, kind: "track", net: m.net, layer: "Top", width: 0.1, points: [m.at.slice(), end]});
    board.items.push({id: "fv" + k, kind: "via", net: m.net, layer: "Multi", x: end[0], y: end[1], diameter: 0.45, drill: 0.25});
    fanIds.push("fv" + k);
  });
  // Also add an unselected track on DQ0 at the same endpoint to verify membersFromSelection filters by ids.
  board.items.push({id: "unselected", kind: "track", net: BYTE[0], layer: "Top", width: 0.9, points: [[u1Pads[0].at[0] + 1.2, u1Pads[0].at[1]], [u1Pads[0].at[0] + 2.0, u1Pads[0].at[1]]]});
  const selMembers = B.membersFromSelection(board, fanIds, [22, 25]);
  assert.equal(selMembers.length, 11);
  assert.ok(selMembers.every(m => m.kind === "via" && Math.abs(m.r - 0.225) < 1e-9), "membersFromSelection filters by ids");
  const s = B.begin(board, defs, {members: selMembers, layer: "Top"});
  const r = s.move([26, 24.6]);
  assert.equal(r.bus.flyBy, false, "point-to-point fanout bus is not misclassified as fly-by");
  s.click(); s.move([40, 24.6]); s.click();
  const c = s.complete([43, 25]);
  assert.equal(c.ok, true, c.message);
  assert.equal(c.done, true, "finishes at U2 instead of routing back to U1");
  assert.equal(c.swaps.length, 4, "pin swaps allowed at U2");

  // Multi-load fly-by: swapped pins on intermediate load U2 gives fly-by specific refusal message.
  const b2 = makeAtriumDDRBoard({obstacles: false});
  const u2 = b2.board.items.find(i => i.id === "U2");
  const pEntries = Object.entries(u2.pinNets).filter(([, n]) => ADDR.includes(n));
  const tmp = u2.pinNets[pEntries[0][0]]; u2.pinNets[pEntries[0][0]] = u2.pinNets[pEntries[1][0]]; u2.pinNets[pEntries[1][0]] = tmp;
  const sf = B.begin(b2.board, b2.defs, {nets: ADDR, near: [15, 19], layer: "Bottom"});
  sf.move([15, 12]); assert.equal(sf.click().anchored, true); sf.move([40, 12]); assert.equal(sf.click().anchored, true);
  const refuse = sf.complete([45, 20]);
  assert.equal(refuse.ok, false);
  assert.match(refuse.message, /intermediate fly-by/i);
});

test("H3: switchLayer in any/arc modes, next-layer clearances, allowsLayer enforcement and HDI microvias", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  const sub = BYTE.slice(0, 4);
  // 1. Any-angle ribbon + switchLayer: no diagonal jump, DRC 0.
  const sa = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", corner: "any"});
  sa.move([28, 21]); sa.click();
  const va = sa.switchLayer("Bottom");
  assert.equal(va.ok, true, va.message);
  sa.move([35, 18]); sa.click();
  const pa = sa.commit();
  assertClear(pa.add.filter(i => i.kind === "track"), 0.1);
  assert.deepEqual(drc(applyAll(clone(board), pa), defs, []).filter(x => !["matchedLengths", "unrouted"].includes(x.type)), []);

  // 2. allowsLayer enforced in begin() and switchLayer().
  const bDeny = clone(board);
  const rl = bDeny.rules.list.find(r => r.type === "routingLayers");
  if (rl) rl.excluded = ["Bottom"];
  else bDeny.rules.list.unshift({id: "rl1", type: "routingLayers", name: "NoBottom", enabled: true, priority: 0, scope: WaffleDesignQueryRecord.selector("all"), excluded: ["Bottom"]});
  assert.throws(() => B.begin(bDeny, defs, {nets: sub, near: [18, 25], layer: "Bottom"}), /not allowed for routing/i);
  const sd = B.begin(bDeny, defs, {nets: sub, near: [18, 25], layer: "Top"});
  sd.move([24, 24.6]);
  const swDeny = sd.switchLayer("Bottom");
  assert.equal(swDeny.ok, false);
  assert.match(swDeny.message, /not allowed for routing/i);
  assert.equal(sd.state.anchors, 0, "denied layer change does not anchor");

  // 3. Wider clearance on next layer (Bottom = 0.25 vs Top = 0.1) respected by via array.
  const bClr = clone(board);
  bClr.rules.list.unshift({id: "botclr", type: "clearance", name: "BotClr", enabled: true, priority: 0, scope: WaffleDesignQueryRecord.selector("layer", "Bottom"), gap: 0.25});
  const sc = B.begin(bClr, defs, {nets: sub, near: [18, 25], layer: "Top"});
  sc.move([24, 24.6]); sc.click();
  const vc = sc.switchLayer("Bottom");
  assert.equal(vc.ok, true, vc.message);
  sc.move([34, 24.6]); sc.click();
  const pc = sc.commit(), viasC = pc.add.filter(i => i.kind === "via");
  for (let i = 0; i < viasC.length; i++) for (let j = i + 1; j < viasC.length; j++) {
    const d = Math.hypot(viasC[i].x - viasC[j].x, viasC[i].y - viasC[j].y);
    assert.ok(d >= 0.45 + 0.25 - 1e-6, "via pitch respects Bottom clearance 0.25: " + d);
  }

  // 4. HDI microvia span: refused when part.extra violates viaStyle rules, succeeds and emits all stacked microvia parts when legal.
  require(require("../support/app-source-paths.cjs").appFile("viastack.js"));
  const bHdi = clone(board);
  bHdi.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal", "Signal", "Signal"]);
  bHdi.hdi = {top: 2, bottom: 2, skip: false, microvia: {diameter: 0.25, drill: 0.1, ipc4761: "VII"}};
  const shBad = B.begin(bHdi, defs, {nets: sub, near: [18, 25], layer: "Top"});
  shBad.move([24, 24.6]); shBad.click();
  assert.equal(shBad.switchLayer("Inner 1").ok, false, "microvia part.extra refused under broad 0.4 mm viaStyle rule");
  Object.assign(bHdi.rules.list.find(r => r.type === "viaStyle"), {diameterMin: 0.2, holeMin: 0.08});
  const ann = bHdi.rules.list.find(r => r.type === "annularRing"); if (ann) ann.min = 0.05;
  const sh = B.begin(bHdi, defs, {nets: sub, near: [18, 25], layer: "Top"});
  sh.move([24, 24.6]); sh.click();
  const vh = sh.switchLayer("Inner 1");
  assert.equal(vh.ok, true, vh.message);
  const ph = sh.commit(), hvias = ph.add.filter(i => i.kind === "via");
  assert.equal(hvias.length, 4);
  assert.ok(hvias.every(v => v.microvia === true && Math.abs(v.diameter - 0.25) < 1e-9 && v.fromLayer === "Top" && v.toLayer === "Inner 1"));
  const sh2 = B.begin(bHdi, defs, {nets: sub, near: [18, 25], layer: "Top"});
  sh2.move([24, 24.6]); sh2.click();
  const vh2 = sh2.switchLayer("Inner 2");
  assert.equal(vh2.ok, true, vh2.message);
  const ph2 = sh2.commit(), hvias2 = ph2.add.filter(i => i.kind === "via");
  assert.equal(hvias2.length, 8, "stacked chain emits 2 microvia parts per net");
  assert.equal(hvias2.filter(v => v.microvia === true && v.fromLayer === "Top" && v.toLayer === "Inner 1").length, 4);
  assert.equal(hvias2.filter(v => v.microvia === true && v.fromLayer === "Inner 1" && v.toLayer === "Inner 2").length, 4);
});

test("H4: collinear stop cut-back and 45arc multi-click preserve anchored copper and head split", () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const sub = BYTE.slice(0, 4);
  // 1. Collinear east click -> east move past H1 in stop mode: must stop before H1, never walk through it.
  const s = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", mode: "stop"});
  s.move([23, 24.6]); s.click();
  const r = s.move([39, 24.6]);
  assert.equal(r.status, "blocked", "collinear move past H1 cuts back cleanly");
  for (const t of r.preview) assert.ok(padGap(t, 33, 24.6, 1.2) >= 0.1 - 1e-6, "cut-back clears H1");

  // 2. 45arc multi-click: anchored arc is preserved intact when next head hits H1 in stop mode.
  const s2 = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", corner: "45arc", mode: "stop"});
  s2.move([22, 24.6]); s2.click();
  s2.move([26, 20.6]); s2.click();
  const beforeCommit = s2.commit().add.filter(i => i.kind === "track").map(t => plen(t.points));
  const s3 = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top", corner: "45arc", mode: "stop"});
  s3.move([22, 24.6]); s3.click();
  s3.move([26, 20.6]); s3.click();
  const r3 = s3.move([36, 24.6]); // turns back down toward H1
  assert.ok(r3.status === "blocked" || r3.status === "ok");
  for (const t of r3.preview) assert.ok(padGap(t, 33, 24.6, 1.2) >= 0.1 - 1e-6, "45arc cut-back clears H1");
  const anchoredPreview = r3.preview.filter(p => !p.head);
  assert.equal(anchoredPreview.length, 4, "all 4 anchored members preserved");
  anchoredPreview.forEach((p, k) => assert.ok(plen(p.points) >= beforeCommit[k] - 0.5, "anchored arc not truncated"));
});

test("H5: tuneGroup, route({tune:true}) and hopTargets preserve project rules and check explicit hop targets", () => {
  const {board, defs, BYTE, ADDR} = makeAtriumDDRBoard();
  const project = {documents: [board], library: [...defs.values()]};
  const set = board.rules; delete board.rules; WaffleRules.store(board, project, set);
  const r = B.route(board, defs, {nets: BYTE, from: [18, 25], layer: "Top", waypoints: [[26, 24.6], [40, 24.6]], finish: {to: [43, 25]}, tune: true, project});
  assert.equal(r.ok, true, JSON.stringify(r.tune));
  assert.equal(r.tune.ok, true);
  assert.equal(r.tune.group, "MatchedLengths_Byte0");

  // Explicit unreachable hopTargets on fly-by must report ok: false (not ok: true from zero spread).
  const fb = makeAtriumDDRBoard();
  const routed = B.route(fb.board, fb.defs, {nets: ADDR, from: [15, 19], layer: "Top", waypoints: [[15, 16], [15, 12], [40, 12], [45, 31], [58, 31]],
    layers: [{after: 0, layer: "Bottom"}], visits: [{after: 2, to: [45, 20]}], finish: {to: [60, 20]}});
  const b2 = applyAll(clone(fb.board), routed.plan);
  const miss = B.tuneGroup(b2, fb.defs, ADDR, {hops: routed.hops, hopTargets: [200, 200]});
  assert.equal(miss.ok, false, "unmet explicit hopTargets must fail ok");
  assert.equal(miss.hops[0].ok, false);
});

test("M1-M9 & L fixes: updateRecord, toggleNeck before click, switchLayer rollback, 2-pt cutback, fly-by live preview, route guards, record/reroute, reverse/setOrder, moveInOrder, pairsOf, bus.gap, acute mitre", () => {
  const {board, defs, BYTE, ADDR} = makeAtriumDDRBoard();
  const sub = BYTE.slice(0, 4);

  // M1: updateRecord & reroutePlan with project-only rules.
  const bProj = clone(board), proj = {documents: [bProj], library: [...defs.values()]};
  { const set = bProj.rules; delete bProj.rules; WaffleRules.store(bProj, proj, set); }
  const s1 = B.begin(bProj, defs, {nets: BYTE, near: [18, 25], layer: "Top", project: proj});
  s1.move([26, 24.6]); s1.click(); s1.move([40, 24.6]); s1.click();
  assert.equal(s1.complete([43, 25]).done, true);
  const rec1 = s1.record(), p1 = s1.commit();
  rec1.ids = p1.add.map(i => i.id); rec1.sig = "old";
  B.updateRecord(bProj, rec1, [{id: "x1"}, {id: "x2"}], [["x1"]]);
  assert.deepEqual(rec1.ids, ["x1", "x2"]); assert.deepEqual(rec1.hops, [["x1"]]); assert.notEqual(rec1.sig, "old");
  rec1.ids = p1.add.map(i => i.id);
  applyAll(bProj, p1);
  bProj.items.find(i => i.id === "U2").x += 0.5; R.invalidate(bProj);
  const rr1 = B.reroutePlan(bProj, defs, rec1, {project: proj});
  assert.equal(rr1.r.done, true);

  // M2: toggleNeck before first click toggles leg 0 without anchoring.
  const s2 = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top"});
  s2.move([24, 24.6]);
  assert.equal(s2.toggleNeck(), true);
  assert.equal(s2.state.anchors, 0, "toggleNeck before first click does not anchor");
  assert.equal(s2.state.neck, true);
  assert.equal(s2.move([24, 24.6]).bus.neck, true);

  // M3: failed switchLayer rolls back pre-click anchor and clicks log.
  const bBlk = clone(board);
  // Put a big keepout/pad directly ahead where no via array can fit.
  for (let x = 22; x <= 42; x += 1.5) for (let y = 18; y <= 32; y += 1.5) bBlk.items.push({id: "blk_" + x + "_" + y, kind: "pad", x, y, w: 1.2, h: 1.2, shape: "round", drill: 0.4, layer: "Multi", net: "GND"});
  const s3 = B.begin(bBlk, defs, {nets: sub, near: [18, 25], layer: "Top"});
  s3.move([21, 24.6]);
  const failSw = s3.switchLayer("Bottom");
  assert.equal(failSw.ok, false);
  assert.equal(s3.state.anchors, 0, "failed switchLayer does not leave an anchor");
  assert.equal(s3.record().clicks.length, 0, "failed switchLayer leaves clicks empty");

  // M4: complete() cuts back an overshot 2-point spine cleanly.
  const bClean = makeAtriumDDRBoard({obstacles: false});
  const s4 = B.begin(bClean.board, bClean.defs, {nets: BYTE, near: [18, 25], layer: "Top"});
  s4.move([42.5, 24.6]); s4.click(); // single click past U2's approach line -> 2-point spine
  const c4 = s4.complete([43, 25]);
  assert.equal(c4.ok, true, c4.message);
  assert.equal(c4.done, true);

  // M5: complete() on intermediate fly-by load refreshes live preview object immediately.
  const s5 = B.begin(bClean.board, bClean.defs, {nets: ADDR, near: [15, 19], layer: "Bottom"});
  const live = s5.move([15, 12]); s5.click(); s5.move([40, 12]); s5.click();
  const hop1 = s5.complete([45, 20]);
  assert.equal(hop1.ok, true); assert.equal(hop1.done, false);
  assert.equal(live.bus.hop, 2, "live preview hop updated immediately");
  assert.deepEqual(live.bus.loads, ["U2"]);
  assert.equal(live.bus.next, "U3");

  // M6: route() rejects invalid via pattern without looping.
  assert.throws(() => B.route(bClean.board, bClean.defs, {nets: sub, from: [18, 25], layer: "Top", waypoints: [[24, 24.6]], layers: [{after: 0, layer: "Bottom", pattern: "bogus"}]}), /via pattern/i);

  // M7: record() saves order, neck, bend, via, visit.partId; reroutePlan replays interleaved events and resolves moved load via partId.
  const s7 = B.begin(bClean.board, bClean.defs, {nets: sub, near: [18, 25], layer: "Top"});
  s7.toggleNeck(); // initial neck
  s7.toggleBend();
  s7.move([24, 24.6]); s7.click();
  assert.equal(s7.switchLayer("Bottom").ok, true);
  s7.toggleNeck(); // un-neck after layer change
  s7.move([34, 24.6]); s7.click();
  assert.equal(s7.switchLayer("Top").ok, true);
  s7.move([40, 24.6]); s7.click();
  assert.equal(s7.complete([43, 25]).done, true);
  const rec7 = s7.record(), p7 = s7.commit();
  assert.equal(rec7.neck, true);
  assert.equal(rec7.bend, true);
  assert.ok(Array.isArray(rec7.order) && rec7.order.length === 4);
  assert.equal(rec7.clicks.find(c => c.kind === "visit").partId, "U2");
  const b7 = applyAll(clone(bClean.board), p7);
  rec7.ids = p7.add.map(i => i.id);
  b7.items.find(i => i.id === "U2").x += 2.0; R.invalidate(b7);
  const rr7 = B.reroutePlan(b7, bClean.defs, rec7);
  assert.equal(rr7.r.done, true, "reroutePlan resolves moved U2 via partId and replays neck/layer events");

  // M8: reverse() works before first move, consecutively, and after setWidth/setGap/toggleNeck; setOrder refused after freeze.
  const s8 = B.begin(bClean.board, bClean.defs, {nets: sub, near: [18, 25], layer: "Top"});
  assert.equal(s8.reverse(), true, "reverse before first move");
  assert.equal(s8.reverse(), true, "consecutive reverse when st.last is null");
  s8.setWidth(0.12);
  assert.equal(s8.reverse(), true, "reverse after setWidth");
  assert.equal(s8.reverse(), true, "reverse back to non-crossing order");
  s8.move([24, 24.6]); assert.equal(s8.click().anchored, true);
  assert.equal(s8.setOrder(sub), false, "setOrder refused after first anchor");

  // M9: moveInOrder keeps diff pairs adjacent.
  const dp = B.pairsOf(board, ["DQ0", "DQS0_P", "DQS0_N", "DQ1"]);
  assert.deepEqual(B.moveInOrder(["DQ0", "DQS0_P", "DQS0_N", "DQ1"], 0, 1, dp), ["DQS0_P", "DQS0_N", "DQ0", "DQ1"]);
  assert.deepEqual(B.moveInOrder(["DQ0", "DQS0_P", "DQS0_N", "DQ1"], 2, -1, dp), ["DQS0_P", "DQS0_N", "DQ0", "DQ1"]);
  assert.equal(B.moveInOrder(["DQS0_P", "DQS0_N", "DQ0"], 1, -1, dp), null);

  // L: pairsOf _T/_C (case-insensitive) & _p/_n.
  const tp = B.pairsOf({items: []}, ["CLK_T", "CLK_C", "ck_t", "ck_c", "sig_p", "sig_n"]);
  assert.equal(tp.get("CLK_T")?.negative, "CLK_C");
  assert.equal(tp.get("ck_t")?.negative, "ck_c");
  assert.equal(tp.get("sig_p")?.negative, "sig_n");

  // L: bus.gap / bus.pitch skips internal diff-pair gap when order[0..1] is a pair.
  const sp = B.begin(bClean.board, bClean.defs, {nets: ["DQS0_P", "DQS0_N", "DQ0"], near: [18, 25], layer: "Top", order: ["DQS0_P", "DQS0_N", "DQ0"]});
  const rp = sp.move([26, 24.6]);
  assert.ok(Math.abs(rp.bus.gap - 0.1) < 2e-4, "bus.gap uses inter-member gap 0.1 not pair gap 0.12: " + rp.bus.gap);

  // L: offsetPath acute hairpin guard prevents spikes.
  const sharp = B.offsetPath([[0, 0], [10, 0], [0, 0.2]], -1);
  assert.ok(sharp.pts.every(p => p[0] <= 12 && Math.abs(p[1]) <= 5), "acute hairpin bevelled without spike: " + JSON.stringify(sharp.pts));

  // L: zoneGeometry respects tighter maxSkew than tolerance / 4.
  const zBoard = {kind: "pcb", items: [
    {id: "t0", kind: "track", net: "DQS0_P", layer: "Top", width: 0.1, points: [[0, 0], [20, 0]]},
    {id: "t1", kind: "track", net: "DQS0_N", layer: "Top", width: 0.1, points: [[0, 0.22], [20, 0.22]]}
  ], rules: bClean.board.rules};
  const z = B.zones(zBoard, ["DQS0_P", "DQS0_N"], 4)[0];
  const zg = B.zoneGeometry(z, [{net: "DQS0_P", length: 20}, {net: "DQS0_N", length: 20.04}], R.core.rulesFor(zBoard), ["DQS0_P", "DQS0_N"],
    {tolerance: 0.254, maxSkew: 0.02, pairs: B.pairsOf(zBoard, ["DQS0_P", "DQS0_N"])});
  assert.ok(Math.abs(zg.lens[0] - zg.lens[1]) <= 0.02 + 1e-6, "zoneGeometry tightens skew to maxSkew 0.02: " + Math.abs(zg.lens[0] - zg.lens[1]));
});

test("Wave 2B: pairsOf rejects STOP/STON & CAP/CAN, typed via-via clearance, switchLayer rollback, keepScene, blind-via source trace, 45arc perf", () => {
  // 1. pairsOf: rejects false positives (STOP/STON, CAP/CAN, EN/EP) while pairing CLK_T/CLK_C, DQS0_T/DQS0_C, DQS0_P/DQS0_N.
  const fp = B.pairsOf({items: []}, ["STOP", "STON", "CAP", "CAN", "EN", "EP", "CLK_T", "CLK_C", "DQS0_T", "DQS0_C", "DQS0_P", "DQS0_N"]);
  assert.equal(fp.has("STOP"), false, "STOP must not pair with STON");
  assert.equal(fp.has("STON"), false);
  assert.equal(fp.has("CAP"), false, "CAP must not pair with CAN");
  assert.equal(fp.has("CAN"), false);
  assert.equal(fp.has("EN"), false, "EN must not pair with EP");
  assert.equal(fp.has("EP"), false);
  assert.equal(fp.get("CLK_T")?.negative, "CLK_C");
  assert.equal(fp.get("DQS0_T")?.negative, "DQS0_C");
  assert.equal(fp.get("DQS0_P")?.negative, "DQS0_N");

  // 2. Typed rules.physical via-to-via clearance (0.35 mm vs 0.1 mm track clearance) enforced in switchLayer.
  const {board, defs, BYTE} = makeAtriumDDRBoard({obstacles: false});
  const sub = BYTE.slice(0, 4);
  const bTyped = clone(board);
  const clrRule = bTyped.rules.list.find(r => r.type === "clearance");
  clrRule.objects = {"via-via": 0.35};
  for (const pattern of ["inline", "staggered"]) {
    const s = B.begin(bTyped, defs, {nets: sub, near: [18, 25], layer: "Top", viaPattern: pattern});
    s.move([24, 24.6]); s.click();
    const sw = s.switchLayer("Bottom");
    assert.equal(sw.ok, true, pattern + ": " + sw.message);
    s.move([34, 24.6]); s.click();
    const p = s.commit(), vias = p.add.filter(i => i.kind === "via");
    assert.equal(vias.length, 4);
    for (let i = 0; i < vias.length; i++) for (let j = i + 1; j < vias.length; j++) {
      const d = Math.hypot(vias[i].x - vias[j].x, vias[i].y - vias[j].y);
      assert.ok(d >= 0.45 + 0.35 - 1e-6, pattern + " typed via-via clearance 0.35 respected: " + d);
    }
    const after = applyAll(clone(bTyped), p);
    const bad = drc(after, defs, []).filter(x => !["matchedLengths", "unrouted"].includes(x.type));
    assert.deepEqual(bad.map(x => x.type + " " + x.message), [], pattern + " typed via-via DRC 0");
  }

  // 3. switchLayer rollback recomputes st.last cleanly in sync with W.scene after push preview.
  const ddrObs = makeAtriumDDRBoard();
  const bRoll = clone(ddrObs.board);
  // Put blocking pads on Bottom so Top push preview succeeds on GPIO7, while switchLayer("Bottom") fails and rolls back.
  for (let x = 28; x <= 42; x += 1.2) for (let y = 18; y <= 32; y += 1.2)
    bRoll.items.push({id: "rb_" + x + "_" + y, kind: "pad", x, y, w: 1.1, h: 1.1, shape: "round", drill: 0, layer: "Bottom", net: "GND"});
  const sRoll = B.begin(bRoll, ddrObs.defs, {nets: BYTE, near: [18, 25], layer: "Top", mode: "push"});
  sRoll.move([21.5, 24.6]); sRoll.click();
  const pushedBefore = sRoll.move([29, 24.6]);
  assert.equal(pushedBefore.status, "pushed");
  const swFail = sRoll.switchLayer("Bottom");
  assert.equal(swFail.ok, false, "blocked via array fails and rolls back");
  assert.equal(sRoll.state.anchors, 1, "rollback restores anchor count");
  assert.ok(sRoll.world.scene.mods.size > 0, "rollback recomputed st.last in sync with W.scene push");
  assert.equal(sRoll.click().anchored, true, "click after rollback anchors cleanly using refreshed st.last");
  // commit({keepScene: true}) preserves W.scene.mods; commit() without keepScene resets it.
  const pKeep = sRoll.commit({keepScene: true});
  assert.ok(pKeep.add.length > 0 && pKeep.modify.length > 0);
  assert.ok(sRoll.world.scene.mods.size > 0, "commit({keepScene: true}) preserves W.scene");
  sRoll.commit();
  assert.equal(sRoll.world.scene.mods.size, 0, "commit() resets W.scene");

  // 4. Empty commit emits no modify entries even if st.base is empty, and double-toggle neck does not invent preWidths.
  const sNeck = B.begin(board, defs, {nets: sub, near: [18, 25], layer: "Top"});
  assert.deepEqual(sNeck.commit().modify, []);
  sNeck.move([24, 24.6]); sNeck.click();
  assert.equal(sNeck.switchLayer("Bottom").ok, true);
  assert.equal(sNeck.toggleNeck(), true);
  assert.equal(sNeck.toggleNeck(), false); // double toggle while previous leg was NOT necked
  const rNeck = sNeck.move([34, 24.6]);
  const botHeads = rNeck.preview.filter(p => p.layer === "Bottom" && !p.head);
  assert.ok(botHeads.every(p => Math.abs(p.width - 0.1) < 1e-9), "double-toggle neck on non-necked prev leg keeps preferred width");

  // 5. traceConnectedSourceParts respects non-overlapping blind vias (Top..Inner 1 vs Inner 2..Bottom at same XY).
  const bBlind = clone(board);
  bBlind.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  const u1Pads = B.membersNear(bBlind, defs, sub, [18, 25]);
  const u2Pads = B.membersNear(bBlind, defs, sub, [43, 25]);
  const startMembers = [];
  sub.forEach((net, k) => {
    const vx = 25, vy = 22 + k * 0.8;
    // Top..Inner 1 blind via connected to U1 on Top
    bBlind.items.push({id: "bt_u1_" + k, kind: "track", net, layer: "Top", width: 0.1, points: [u1Pads[k].at.slice(), [vx, vy]]});
    bBlind.items.push({id: "bv_top_" + k, kind: "via", net, layer: "Multi", fromLayer: "Top", toLayer: "Inner 1", x: vx, y: vy, diameter: 0.4, drill: 0.2});
    // Inner 2..Bottom blind via at the EXACT same (vx, vy), connected to U2 on Bottom (no copper overlap with Top..Inner 1!)
    bBlind.items.push({id: "bt_u2_" + k, kind: "track", net, layer: "Bottom", width: 0.1, points: [u2Pads[k].at.slice(), [vx, vy]]});
    bBlind.items.push({id: "bv_bot_" + k, kind: "via", net, layer: "Multi", fromLayer: "Inner 2", toLayer: "Bottom", x: vx, y: vy, diameter: 0.4, drill: 0.2});
    startMembers.push({net, at: [vx, vy], layer: null, r: 0.2, kind: "via"});
  });
  // Starting on Top: only U1 is traced as source (U2 remains the destination load, not excluded as a source!).
  const sBlind = B.begin(bBlind, defs, {members: startMembers, layer: "Top"});
  const rBlind = sBlind.move([30, 23]);
  assert.equal(rBlind.bus.next, "U2", "Top blind-via start traces U1 only and keeps U2 as next load");

  // 6. Performance smoke check on blocked 45arc multi-leg move (cached prevSegs/layerVias + unfilleted bisection).
  const sPerf = B.begin(ddrObs.board, ddrObs.defs, {nets: BYTE, near: [18, 25], layer: "Top", corner: "45arc", mode: "stop"});
  sPerf.move([21, 24.6]); sPerf.click();
  assert.equal(sPerf.switchLayer("Bottom").ok, true);
  sPerf.move([26, 20.6]); sPerf.click();
  assert.equal(sPerf.switchLayer("Top").ok, true);
  sPerf.move([28, 20.6]); sPerf.click();
  const perfMs = [];
  for (let i = 0; i < 15; i++) {
    const c = R.core.clock();
    const r = sPerf.move([35.0 + i * 0.05, 24.6]);
    perfMs.push(R.core.clock() - c);
    assert.equal(r.status, "blocked");
  }
  perfMs.sort((a, b) => a - b);
  const p95 = perfMs[Math.floor(perfMs.length * 0.95)];
  console.log("  45arc blocked multi-leg move: p95 " + p95.toFixed(2) + " ms of work");
  assert.ok(p95 > .93 / 1.5 && p95 < .93 * 1.5, "45arc blocked multi-leg move p95 " + p95.toFixed(2) + " ms of work, measured 0.93");
});

test("staggered HDI bus routing: resolves staggered microvias, Inner 1 bridge tracks, preview, and full DRC", () => {
  for (const m of ["viastack", "hdi"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const p = Waffle.project("BusHDI", []);
  const board = p.documents.find(d => d.kind === "pcb");
  board.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const stack = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of stack.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  board.stackup = {version: 1, layers: stack.layers, drillPairs: []};
  WaffleHDI.apply(board, new Map(), {config: {top: 2, bottom: 2, stacking: "staggered", microvia: {diameter: .25, drill: .1, ipc4761: "VII"}}}, p);
  const nets = ["D0", "D1", "D2"];
  nets.forEach((net, i) => {
    board.items.push(
      {id: "s" + i, kind: "pad", x: 5, y: 14 + i * 0.8, w: .4, h: .4, shape: "round", layer: "Top", net},
      {id: "e" + i, kind: "pad", x: 25, y: 14 + i * 0.8, w: .4, h: .4, shape: "round", layer: "Inner 2", net}
    );
  });
  for (const viaPattern of ["inline", "staggered"]) {
    const s = B.begin(board, new Map(), {nets, near: [5, 14.8], layer: "Top", viaPattern, project: p});
    s.move([12, 14.8]); s.click();
    const sw = s.switchLayer("Inner 2");
    assert.ok(sw.ok, viaPattern + ": " + sw.message);
    const preview = s.move([20, 14.8]);
    assert.equal(preview.vias.length, 6, viaPattern + " preview expands all staggered parts");
    assert.ok(preview.preview.some(t => t.layer === "Inner 1"), viaPattern + " preview includes Inner 1 bridge tracks");
    s.click();
    const done = s.complete([25, 14.8]);
    assert.ok(done.ok, viaPattern + " complete: " + done.message);
    const plan = s.commit();
    const vias = plan.add.filter(i => i.kind === "via");
    const bridges = plan.add.filter(i => i.kind === "track" && i.layer === "Inner 1");
    assert.equal(vias.length, 6);
    assert.equal(bridges.length, 3);
    assert.ok(vias.every(v => v.microvia && v.diameter === .25 && v.drill === .1));
    for (const net of nets) {
      const nv = vias.filter(v => v.net === net);
      assert.equal(nv.length, 2);
      assert.ok(Math.hypot(nv[1].x - nv[0].x, nv[1].y - nv[0].y) >= 0.354 - 1e-6);
      const nb = bridges.find(b => b.net === net);
      assert.ok(nb && Math.hypot(nb.points[0][0] - nv[0].x, nb.points[0][1] - nv[0].y) < 1e-6 && Math.hypot(nb.points[1][0] - nv[1].x, nb.points[1][1] - nv[1].y) < 1e-6);
    }
    const after = {...board, items: [...board.items, ...plan.add]};
    const res = WaffleRules.drc(after, new Map(), WaffleRules.effective(after, p), {project: p, types: ["layerPairs", "hdiVias", "holeToHole", "clearance", "viaStyle", "annularRing"]});
    assert.deepEqual(res.violations, [], viaPattern + " DRC: " + JSON.stringify(res.violations));
    const conn = WaffleConnectivity.inspect(after, new Map());
    assert.equal(conn.airwires.length, 0); assert.equal(conn.shorts.length, 0);
  }

  // Tight clearance (0.10 mm) where vd + clearance (0.35) < drill + holeToHole (0.354): inline via array still includes holeToHole in pitch.
  {
    const set = Waffle.clone(WaffleRules.effective(board, p));
    const clr = set.list.find(r => r.type === "clearance");
    if (clr) clr.gap = 0.1;
    WaffleRules.store(board, p, set);
    const s = B.begin(board, new Map(), {nets, near: [5, 14.8], layer: "Top", viaPattern: "inline", project: p});
    s.move([12, 14.8]); s.click();
    const sw = s.switchLayer("Inner 2");
    assert.ok(sw.ok, "inline bus honors holeToHole pitch when vd + clr < drill + h2h: " + sw.message);
    assert.equal(sw.vias, 6, "switchLayer reports expanded microvia count");
  }
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("ok - " + c.name); }
  catch (e) { failed++; console.log("not ok - " + c.name + "\n  " + (e && e.message) + "\n  " + (e && e.stack || e)); }
}
if (failed) throw Error(failed + " bus routing test(s) failed");

// The editor wrapper: pin swaps back-annotate the schematic through derive(), inside the route's undo step (it used to
// be a second host.edit, so the first undo left the board swapped and the schematic not).
require("../support/async-suite.cjs")(async () => {
  const {board, defs, BYTE} = makeAtriumDDRBoard();
  const sheet = {id: "sch", kind: "schematic", name: "Sheet", items: []}, project = {documents: [board, sheet], library: [...defs.values()]};
  // In a project the board's rules are the project rule book's (its classes and pairs the signal model's).
  { const set = board.rules; delete board.rules; WaffleRules.store(board, project, set); }
  const calls = [];
  let session = null;
  // Select the bus by its copper: a zero-length stub on each source pad (as fanout would leave).
  const near = B.membersNear(board, defs, BYTE, [18, 25]).map((m, k) => ({id: "stub" + k, kind: "track", net: m.net, layer: m.layer || "Top", width: 0.1, points: [m.at.slice(), m.at.slice()]}));
  board.items.push(...near);
  require("../../app/packages/pcb-routing/route-feel.js");
  require("../../app/kernel/runtime/project-session.js");
  let shown = board, revision = 0;
  const actions = new Map();
  const netAt = p => ({net: near.find(i => i.points[0][0] === p[0] && i.points[0][1] === p[1] && shown.items.some(j => j.id === i.id))?.net || ""});
  const host = {netAt, doc: () => shown, defs: () => defs, project: () => project, selection: () => near.map(i => i.id), info() {}, redraw() {}, registerAction(id, fn) { actions.set(id, fn); }, on() {},
    revision: () => revision, selectedItems: () => shown.items.filter(i => i.kind === "track"),
    activeLayer: () => "Top", startRoute: s => { session = s; }, edit: fn => { calls.push("edit"); fn(); }, derive: fn => { calls.push("derive"); fn(); }};
  {
    B.attach(host);
    const delayed = B.interactive();
    shown = structuredClone(board);
    await delayed;
    assert.equal(session, null, "a delayed bus command cannot start on a copy with the same IDs");
    shown = board;
    await B.interactive();
    assert.ok(session, "a bus session started from the selected fanout");
    session.cancel(); session = null;
    shown = structuredClone(board);
    assert.deepEqual(B.netsToTune([]), [], "remembered nets belong to one board");
    shown = board;
    B.restart([18, 25]);  // the same bus again, from its pads
    assert.ok(session);
    session.move([26, 24.6]); session.click(); session.move([40, 24.6]); session.click();
    // Read again after another window's edit: the same bus on the new board, or none when its start is gone.
    { const copper = s => JSON.stringify(s.commit({makeId: () => "n"}).add), first = session; shown = structuredClone(board);
      const again = first.restart(); assert.ok(again.whole); assert.equal(copper(again.session), copper(first));
      shown = {...shown, items: shown.items.filter(i => i.id !== "stub3")}; assert.throws(() => first.restart());
      shown = board; session = first.restart().session; }
    const done = session.complete([43, 25]); assert.equal(done.ok, true, done.message);
    const plan = session.commit();
    assert.ok(plan.swaps.length);
    for (const m of plan.modify) { const p = board.items.find(i => i.id === m.id); if (m.pinNets) p.pinNets = m.pinNets; }  // the editor's edit
    const remembered = () => B.recordOf(board, plan.add[0].id);
    assert.deepEqual([calls, remembered()], [[], null], "nothing before the editor has placed the route");
    plan.applied();
    assert.ok(remembered()?.sig, "the placed bus can be routed again, and a pad that moves shows");
    assert.deepEqual(calls, ["derive"], "no second undo step");
    const routed = applyAll(clone(board), plan);
    shown = routed;
    const tune = actions.get("bus-tune-group");
    tune();
    shown = structuredClone(routed);
    await Promise.resolve();
    assert.deepEqual(calls, ["derive"], "tuning cannot move tracks on a replacement board");
    tune();
    revision++;
    await Promise.resolve();
    assert.deepEqual(calls, ["derive"], "an intervening edit cancels tuning");
    tune();
    await Promise.resolve();
    assert.deepEqual(calls, ["derive", "edit"], "a current tuning request edits the routed board");
  }
  {
    // Direct channel-group refusal in bus-route finish(): when Master's destination swap cannot propagate
    // to a locked linked channel footprint, finish() refuses before mutating the board.
    require(require("../support/app-source-paths.cjs").appFile("channels.js"));
    const {board: bCh, defs: dCh, BYTE: byteCh} = makeAtriumDDRBoard();
    const u2 = bCh.items.find(i => i.kind === "part" && i.ref === "U2");
    u2.link = "link-u2-ch1"; u2.channelGroup = "cg1"; u2.channel = "ch1";
    const u2ch2 = {...clone(u2), id: "u2-ch2", ref: "U2_CH2", x: u2.x, y: u2.y + 30, link: "link-u2-ch2", channel: "ch2", locked: true,
      pinNets: Object.fromEntries(Object.entries(u2.pinNets).map(([k, v]) => [k, v + "_CH2"]))};
    bCh.items.push(u2ch2);
    const sCh = {
      id: "sch-ch", kind: "schematic", name: "Sheet",
      items: [
        {id: "su1", kind: "part", def: u2.def, ref: "U2", x: 10, y: 10, link: "link-u2-ch1", channelGroup: "cg1", channel: "ch1"},
        {id: "su2", kind: "part", def: u2.def, ref: "U2_CH2", x: 10, y: 40, link: "link-u2-ch2", channelGroup: "cg1", channel: "ch2"}
      ],
      channelGroups: [{
        id: "cg1", name: "Group", prefix: "CH",
        channels: [
          {id: "ch1", label: "CH1", role: "master", dx: 0, dy: 0, members: {su1: "su1"}},
          {id: "ch2", label: "CH2", role: "linked", dx: 0, dy: 30, members: {su1: "su2"}, overrides: {}}
        ]
      }]
    };
    const pCh = {documents: [bCh, sCh], library: [...dCh.values()]};
    { const set = bCh.rules; delete bCh.rules; WaffleRules.store(bCh, pCh, set); }
    const pinNetsBefore = JSON.stringify(u2.pinNets);
    const s = B.begin(bCh, dCh, {nets: byteCh, near: [18, 25], layer: "Top", project: pCh});
    s.move([26, 24.6]); s.click(); s.move([40, 24.6]); s.click();
    const res = s.complete([43, 25]);
    assert.equal(res.ok, false, "bus finish refuses when linked channel footprint is locked");
    assert.match(res.message, /U2_CH2.*locked/i);
    assert.equal(JSON.stringify(u2.pinNets), pinNetsBefore, "board footprint was not mutated on refusal");
  }
  console.log("ok - pin swaps back-annotate in the route's undo step");
});
