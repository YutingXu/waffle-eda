"use strict";
// A gloss tidies copper and changes nothing else. On crowded boards made from fixed seeds, and on the smallest board of
// each way it can go wrong, Gloss selected tracks at every effort and three times over adds no open, no short and no
// finding of the rule check, with the pours filled again; a ring stays a ring and a locked track does not move. The
// gloss that ends a route, a retrace, a slide and a drag keeps what the copper touched too.
// Run: node tests/pcb/gloss.cjs, or scripts/test-jsc.sh gloss
const assert = require("node:assert/strict");
const {boardOf, defsOf, mcp} = require("./support/copper-truth/host.cjs"), {segSeg} = require("../support/segment-distance.cjs"), Commands = require("../support/command-host.cjs");
require("../../app/packages/pcb-routing/drag-reroute.js");
const R = WaffleRouter, SIZE = 16, GAP = .2, copy = v => JSON.parse(JSON.stringify(v));

const track = (id, net, width, ...points) => ({id, kind: "track", net, layer: "Top", width, points});
const via = (id, net, x, y) => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"});
const pad = (id, net, x, y, w = .4, more) => ({id, kind: "pad", net, x, y, w, h: w, angle: 0, drill: 0, shape: "rect", number: "1", layer: "Top", ...more});
const box = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const pour = (connectStyle, clearance = GAP, outline = box(.5, .5, 15.5, 15.5), more) => WafflePolygonPour.make(outline, {id: "pour", net: "GND", layer: "Top", clearance, connectStyle, removeDeadCopper: false, ...more});
const NOTCHED = [[.5, .5], [15.5, .5], [15.5, 15.5], [.5, 15.5], [.5, 8.25], [1.5, 8.25], [1.5, 7.75], [.5, 7.75]], OWN = {pourOverSameNet: false};
const arc = (id, net, width, c, r, start, end) => { const a = {kind: "arc", c, r, start, end, ccw: true}; return {...track(id, net, width, ...Waffle.arcProjection(a)), arc: a}; };
const keepout = (id, ...at) => ({id, kind: "graphic", layer: "Keepout", closed: true, fill: true, width: 0, points: box(...at)});
const PART = {id: "two", name: "Two pads", prefix: "R", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [-.75, .75].map((x, i) => ({number: String(i + 1), x, y: 0, w: .7, h: .9, shape: "rect", angle: 0, drill: 0}))}};

function project(items) {
  const p = Waffle.project("Gloss", copy([PART]));
  Object.assign(boardOf(p), {name: "Board", outline: box(0, 0, SIZE, SIZE), items: copy(items)});
  p.rules = {format: "atrium-rules", version: WaffleProjectRules.VERSION, units: "mm", list: WaffleRules.create().list};
  return p;
}
const run = (p, op, args) => { const s = mcp(p, op, args); assert.ok(!s.result.error, op + ": " + s.result.error); return s; };
const filled = p => boardOf(p).items.some(i => i.kind === "polygon") ? run(p, "pour", {action: "repour"}).project : p;
function state(p) {
  const c = WaffleConnectivity.inspectFull(boardOf(p), defsOf(p), {project: p}), {unrouted, ...checks} = run(p, "drc").result.by_check;
  return {open: c.airwires.length, short: c.shorts.length, ...checks};
}
const worse = (was, now) => Object.keys(now).filter(k => now[k] > (was[k] || 0));
const length = p => boardOf(p).items.filter(i => i.kind === "track").reduce((sum, t) => sum + R.core.pathLength(t.points), 0);
const command = (p, name, args) => { const q = copy(p); WaffleSignals.attach(q); Commands.run(q, name, {ids: boardOf(q).items.filter(i => i.kind === "track").map(i => i.id), ...args}); return filled(q); };
const press = (p, effort) => command(p, "route_gloss", {effort});

// ---- the smallest boards
const shape = (id, ...more) => [track(id, "A", .25, [2, 5], [4, 5], [4.5, 5.5], [5.5, 5.5], [6, 5], [9, 5]), ...more];
const square = [[2, 2], [12, 2], [12, 12], [2, 12], [2, 2]];
const CASES = {
  "a tap on the centre line": shape("a", track("b", "A", .25, [5, 5.5], [5, 8])),
  "a tap over the edge": shape("a", track("b", "A", .25, [5, 5.7], [5, 8])),
  "a track across, with no end there": shape("a", track("b", "A", .25, [4.6, 5.8], [5, 5.6], [5.4, 5.8])),
  "a via on the track": shape("a", via("v", "A", 5, 5.7)),
  "a pad under the edge": shape("a", pad("p", "A", 5, 5.75)),
  "a spur to a pad and back": [track("a", "A", .25, [2, 5], [6, 5], [6, 8], [6, 2]), pad("p", "A", 6, 8)],
  "two tracks that move into the same lane": [track("a", "A", .25, [4, 5.5], [4, 5], [5, 5], [6, 6], [7.5, 4.5], [10.5, 7.5]), track("b", "B", .25, [5, 7.5], [5, 9], [7, 9], [7, 8.5])],
  "two tracks, each tapped where the other was": [track("a", "A", .4, [6, 7.5], [9, 4.5], [6, 1.5]), track("b", "A", .25, [7.5, 9], [6, 7.5], [7.5, 6])],
  "a pour cut off from a pad": [track("a", "A", .25, [.8, 4.8], [.8, 1.1], [1.1, .8], [4.8, .8]), pad("p", "GND", 2, 2, .2), pad("q", "GND", 10, 10), pour("direct")],
  "the last spokes of a pad": [track("a", "A", .25, [2.75, 3.5], [1.25, 5], [1.25, 8], [.75, 8]), {id: "u", kind: "part", def: "two", ref: "R1", value: "", x: 1.5, y: 4.25, angle: 0, layer: "Top", pinNets: {1: "GND", 2: "A"}}, pour("relief", .3)],
  "a pour cut off at its own outline": [track("a", "A", .25, [1.7, 15.2], [1.7, 10], [3.2, 8.5], [3.2, 7.5], [1.7, 6], [1.7, 4]), pad("p", "GND", 1, 12, .2), pad("q", "GND", 10, 10),
    pour("direct", GAP, NOTCHED)],
  "a pour that keeps off its own net, cut off from a pad": [track("a", "GND", .25, [.8, 4.8], [.8, 1.1], [1.1, .8], [4.8, .8]), pad("p", "GND", 2, 2, .2), pad("q", "GND", 10, 10), pour("direct", GAP, undefined, OWN)],
  "a pour that keeps off its own net, cut off at its outline": [track("a", "GND", .25, [1.7, 15.2], [1.7, 10], [3.2, 8.5], [3.2, 7.5], [1.7, 6], [1.7, 4]), pad("p", "GND", 1, 12, .2), pad("q", "GND", 10, 10), pour("direct", GAP, NOTCHED, OWN)],
  "a pour that keeps off its own net, and its spokes": [track("a", "GND", .8, [13.25, 1.25], [12.5, 1.250001], [12.252, 1.499871]), pad("p", "GND", 13.25, 1.25, .6), pour("relief", .1, box(.5, .5, 13, 15.5), {...OWN, reliefAngle: 45})],
  "the land of an unplated hole": [track("a", "A", .15, [5, 4.5], [7.03, 4.107], [8.24, 4.154]), pad("p", "B", 8, 5.25, 1.6, {shape: "round", drill: .35, layer: "Multi", plated: false})],
  "a track inside a drilled hole": [track("a", "A", .2, [3.502, 9.0129], [3.502, 8.5129], [3.5, 9.013]), {...via("v", "A", 3.502, 9.0129), diameter: .9}],
  "a track that crosses the spur of another": [track("a", "A", .25, [1, 5], [8, 5], [5, 5], [5, 5.75]), track("b", "A", .25, [8, 9], [7, 9], [3, 5], [7, 1], [8, 1])],
  "a keep-out beside the straight way": [track("a", "A", .25, [9.25, 4], [10.25, 4], [10.25, 4.5], [9.25, 5.5], [9.25, 8], [7.75, 8]), keepout("k", 9.625, 7, 11.625, 8)],
};
const RINGS = {
  "one closed track": [track("a", "A", .25, ...square)],
  "four tracks": square.slice(1).map((p, i) => track("r" + i, "A", .25, square[i], p)),
  "a closed track of two pieces": [track("a", "A", .25, [5, 5], [7, 5], [7, 7]), track("b", "A", .25, [7, 7], [5, 7], [5, 5])],
  "a track that crosses itself": [track("a", "A", .25, [2, 5], [8, 5], [8, 9], [5, 9], [5, 2])],
  "a spur that closes a ring": [track("a", "A", .15, [2, 2], [5, 5], [2, 2], [2, 4], [6, 4])],
  "a spur that closes a ring with another track": [track("a", "A", .2, [15.5, 8.5], [13.5, 6.5], [12.5, 7.5], [12.5, 9.5], [12.5, 8.5]), track("b", "A", .15, [12.6, 9.1], [14.7, 7])],
  "a small ring of wide copper": [arc("a", "A", .8, [7.748, 6.75003], 1, 90, 0), track("b", "A", .8, [8.4984, 6.00003], [9.4984, 6.01303]), track("c", "A", .8, [8.4984, 6.75003], [8.4984, 6.00003])],
  "a ring with a side drawn twice": [track("a", "A", .8, [1.875, 2.5], [3.375, 2.5]), track("b", "A", .8, [3.375, 2.5], [3.75, 2.875]), track("c", "A", .8, [1.875, 4], [3.375, 4], [3.75, 3.625]), track("e", "A", .8, [1.5, 3.625], [1.875, 4]), track("f", "A", .8, [1.5, 3.625], [1.5, 2.875]), track("d", "A", .8, [1.875, 4], [3.375, 4], [3.75, 2.875])],
};
function pressed(name, items) {
  const start = filled(project(items)), was = state(start);
  for (const effort of ["weak", "medium", "strong"]) for (let p = start, n = 1; n <= 3; n++) {
    p = press(p, effort);
    assert.deepEqual(worse(was, state(p)), [], name + ", " + effort + ", press " + n);
    assert.ok(length(p) <= length(start) + 1e-3, name + ": no longer than before");
    if (name in RINGS) assert.ok(Math.abs(length(p) - length(start)) < 1e-6, name + ": the ring keeps its shape");
    for (const t of items) if (t.locked) assert.deepEqual(boardOf(p).items.find(i => i.id === t.id), t, name + ": a locked track stays");
  }
}
for (const [name, items] of Object.entries({...CASES, ...RINGS})) pressed(name, items);
{
  // The editor makes the teardrop anew, so the pad hangs on the track and not on the teardrop.
  const tears = run(project([track("a", "A", .4, [5.502, 3], [5.50203, 6], [6.00203, 6.487]), {...via("v", "A", 5.502, 3), diameter: .5}, pad("p", "A", 5, 3.5, .6, {h: 1, shape: "ellipse", drill: .35, layer: "Multi"})]), "command", {command: "teardrops", args: {action: "add"}}).project;
  for (const effort of ["weak", "strong"]) assert.deepEqual(worse(state(tears), state(press(tears, effort))), [], "a pad on a teardrop alone, " + effort);
  // The pour closes round a jog straightened beside a pad, whichever way it joins the pad.
  for (const style of ["relief", "direct", "none"]) {
    const start = filled(project([track("a", "A", .25, [5, 5], [6, 5], [7, 6], [9, 6], [10, 5], [12, 5]), pad("p", "GND", 8, 4, .6), pour(style)])), p = press(start, "strong");
    assert.deepEqual([length(p), worse(state(start), state(p))], [7, []], "a jog beside a pad with a " + style + " connection is straightened");
  }
}
console.log("PASS " + Object.keys({...CASES, ...RINGS}).length + " small boards keep their taps, rings, pours and keep-outs");

// ---- crowded boards
// Chains of four nets in one or more pieces, taps, vias, pads and keep-outs, all with their clearance kept, and on one
// board in three a pour.
function crowded(seed) {
  let s = Math.imul(seed, 0x9E3779B1) >>> 0 || 1, n = 0;
  const r = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; }, int = k => Math.floor(r() * k), pick = l => l[int(l.length)];
  for (let k = 0; k < 8; k++) r();
  const items = [], copper = [], id = k => k + n++, round = v => Math.round(v * 1e6) / 1e6;
  const caps = i => i.points ? i.points.slice(i.closed ? 0 : 1).map((p, k) => [i.points.at(i.closed ? k - 1 : k), p, i.width / 2, i.net]) : [[[i.x, i.y], [i.x, i.y], i.diameter ? i.diameter / 2 : Math.hypot(i.w, i.h) / 2, i.net]];
  const add = list => {
    const all = list.flatMap(caps);
    if (all.some(c => c[0].concat(c[1]).some(v => v < .7 || v > SIZE - .7) || copper.some(o => (c[3] !== o[3] || !c[3]) && segSeg(c[0], c[1], o[0], o[1]) - c[2] - o[2] < GAP))) return;
    items.push(...list); copper.push(...all);
  };
  const walk = (p, steps) => {
    const out = [p]; let d = int(8);
    while (steps--) { d = (d + pick([-3, -2, -1, -1, 1, 1, 2, 3]) + 8) % 8; const l = pick([.5, 1, 1.5, 2, 3]) * (d % 2 ? Math.SQRT2 : 1); p = [round(p[0] + Math.cos(d * Math.PI / 4) * l), round(p[1] + Math.sin(d * Math.PI / 4) * l)]; out.push(p); }
    return out;
  };
  const pieces = (net, w, pts) => { const out = []; for (let k = 0; k < pts.length - 1;) { const e = Math.min(pts.length - 1, k + 1 + int(4)), q = pts.slice(k, e + 1); out.push(track(id("t"), net, w, ...(r() < .3 ? q.reverse() : q))); k = e; } if (r() < .06) out[0].locked = true; return out; };
  const end = (net, [x, y]) => r() < .5 ? via(id("v"), net, x, y) : pad(id("p"), net, x, y, pick([.4, .6, 1])), width = () => pick([.2, .25, .25, .4]);
  const chain = () => { const net = pick(["A", "B", "C", "GND"]), pts = walk([1 + int(57) / 4, 1 + int(57) / 4], 2 + int(6)); add([...pieces(net, width(), pts), ...r() < .6 ? [end(net, pts[0])] : [], ...r() < .6 ? [end(net, pts.at(-1))] : []]); };
  const tap = () => {
    const ts = items.filter(i => i.kind === "track"); if (!ts.length) return;
    const t = pick(ts), k = 1 + int(t.points.length - 1), a = t.points[k - 1], b = t.points[k], f = pick([0, .3, .5, .7, 1]), w = width(), l = Math.hypot(b[0] - a[0], b[1] - a[1]), o = pick([0, 0, .5, -.8]) * (t.width + w) / 2 / l;
    const p = [round(a[0] + (b[0] - a[0]) * f - (b[1] - a[1]) * o), round(a[1] + (b[1] - a[1]) * f + (b[0] - a[0]) * o)];
    add(r() < .3 ? [end(t.net, p)] : pieces(t.net, w, walk(p, 1 + int(3))));
  };
  const wall = () => { const x = 2 + int(12), y = 2 + int(12); add([{...keepout(id("k"), x, y, x + 1, y + 1), width: .02}]); };
  for (let k = 0; k < 80 && items.length < 40; k++) (k < 8 ? chain : pick([chain, chain, tap, tap, tap, tap, tap, wall]))();
  return seed % 3 ? items : [...items, pour(pick(["direct", "relief"]))];
}
const BOARDS = 60;
let saved = 0;
for (let seed = 1; seed <= BOARDS; seed++) {
  const items = crowded(seed), start = filled(project(items)), was = state(start);
  assert.equal(was.short + (was.clearance || 0), 0, "board " + seed + " starts clean");
  for (const effort of ["weak", "strong"]) {
    let p = start;
    for (let n = 1; n <= 3; n++) { p = press(p, effort); assert.deepEqual(worse(was, state(p)), [], "board " + seed + ", " + effort + ", press " + n); }
    for (const t of items) if (t.locked) assert.deepEqual(boardOf(p).items.find(i => i.id === t.id)?.points, t.points, "board " + seed + ": a locked track stays");
    saved += length(start) - length(p);
  }
  // A route from one piece of copper past others to a third, finished with the gloss and without it.
  const ends = items.filter(i => i.kind === "via" || i.kind === "pad"), a = ends[seed % ends.length], at = ends.filter(i => i.net === a?.net && i !== a).slice(0, 3).map(i => [i.x, i.y]);
  if (!at.length) continue;
  const finish = o => {
    const p = copy(start), b = boardOf(p), s = R.begin(b, defsOf(p), {net: a.net, layer: "Top", start: [a.x, a.y], width: .25, project: p});
    for (const q of at) { s.move(q); s.click(); }
    R.apply(b, s.commit({removeLoops: false, ...o})); R.invalidate(b); return filled(p);
  };
  const plain = state(finish({gloss: false}));
  for (const glossEffort of ["weak", "strong"]) assert.deepEqual(worse(plain, state(finish({glossEffort}))), [], "board " + seed + ": a route finished with a " + glossEffort + " gloss");
}
assert.ok(saved > BOARDS, "the gloss still tidies: " + saved.toFixed(1) + " mm shorter over all boards");
console.log("PASS " + BOARDS + " crowded boards stay as sound as they were, and a route finished on them, " + saved.toFixed(0) + " mm shorter");

// ---- a route, a retrace, a slide and a drag
function routed(items, clicks, o) {
  const p = filled(project(items)), b = boardOf(p), s = R.begin(b, defsOf(p), {net: "A", layer: "Top", start: clicks[0], width: .25, project: p, ...o});
  for (const q of clicks.slice(1)) { s.move(q); s.click(); }
  R.apply(b, s.commit({removeLoops: false})); R.invalidate(b); return p;
}
assert.ok(Math.abs(length(routed([], square, {glossEffort: "strong"})) - 40) < 1e-6, "a route back to its start stays a ring");
assert.equal(state(routed([track("s", "A", .4, [11.25, 6.9], [11.66, 8.34], [12.54, 7.86])], [[6.75, 13.25], [12.233617, 6.703032], [6.75, 6.25], [4, 8.25]], {interactive: true})).open, 0,
  "two stretches that fall on each other still reach the click between them");
{
  // A loop that a pad hangs on stays, and the rest of the route is tidied.
  const p = routed([pad("p", "A", 12, 10)], [[2, 5], [4, 8], [12, 7], [12, 12], [8, 12], [8, 3]], {glossEffort: "strong"});
  assert.ok(state(p).open === 0 && length(p) < 27, "the route keeps the pad and loses its jogs: " + length(p).toFixed(2) + " mm");
}
for (const name of ["a tap over the edge", "a track across, with no end there", "a via on the track", "a pad under the edge", "a pour cut off from a pad"]) {
  const start = filled(project(CASES[name])), p = command(start, "route_retrace", {width: .25});
  assert.deepEqual(worse(state(start), state(p)), [], name + ", retraced");
}
{
  // A slide whose gloss would let go of the other track goes ahead as slid.
  const p = project([track("s", "C", .2, [15, 10], [15, 5], [12, 5]), track("t", "C", .25, [12, 5.75], [12, 3.75], [9, .75], [10.5, .75])]), b = boardOf(p);
  const plan = R.slideSession(b, defsOf(p), {id: "t", seg: 1, project: p, glossEffort: "weak"}).commit(-1.125);
  R.apply(b, plan); R.invalidate(b);
  assert.deepEqual([plan.refused, state(p).open], [undefined, 0], "the slide is made and the tracks still meet");
}
{
  // The way to the dropped pad runs over the end of another track of its net.
  const p = project([track("a", "B", .4, [7.5, 10.5], [7, 11]), track("b", "B", .4, [7.5, 10], [7.5, 10.5]), pad("p", "B", 7, 11, .6), track("s", "B", .25, [2.75, 5.5], [3.25, 5.65], [3.6, 6], [3.75, 6.5])]), b = boardOf(p);
  R.apply(b, WaffleDragReroute.dragSession(b, defsOf(p), ["p"], {project: p}).commit([-3.75, -4.25])); R.invalidate(b);
  assert.equal(state(p).open, 0, "the drop's gloss keeps the track on the copper it reached");
}
{
  // A pour is filled again round new copper, so the old fill does not hold the gloss of a route or a drag back.
  const p = filled(routed([pad("a", "A", 4.25, 3), pad("z", "A", 13, 2.5), pad("g", "GND", 10, 8.5, .6), pour("direct")], [[4.25, 3], [5.25, 14.5], [13, 2.5]], {glossEffort: "strong"}));
  assert.deepEqual([length(p).toFixed(2), state(p).open], ["8.96", 0], "a route through a pour takes the short way");
  const q = filled(project([track("t", "A", .25, [2.75, 3.25], [4.5, 5], [4.5, 6]), pad("z", "A", 4.5, 6), pad("g", "GND", 6, 5, .6), pour("direct")])), b = boardOf(q);
  R.apply(b, WaffleDragReroute.dragSession(b, defsOf(q), ["z"], {project: q}).commit([2.5, -.25])); R.invalidate(b);
  assert.deepEqual([length(q).toFixed(2), state(filled(q)).open], ["5.29", 0], "a drag through a pour takes the short way");
}
console.log("PASS a route, a retrace, a slide and a drag keep what the copper touches");
