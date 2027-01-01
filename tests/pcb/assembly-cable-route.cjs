"use strict";
// The way of a flat cable (app/packages/assemblies/assembly-cable-route.js) and what the boards of a product make of it
// (assembly-fit.js): the length it needs, its folds, its solids in 3D and STEP, and what it goes through.
const assert = require("node:assert/strict");
const C = require("../support/cable-demo.cjs"), {appFile} = require("../support/app-source-paths.cjs");
let segCalls = 0;
{ const own = globalThis.WaffleGeometry.segmentDistance; globalThis.WaffleGeometry.segmentDistance = (...a) => { segCalls++; return own(...a); }; }
for (const m of ["step-export", "flex-fold", "step-import", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step", "assembly-cable-route", "assembly-fit"]) require(appFile(m + ".js"));
const S = globalThis.WaffleAssembly, F = globalThis.WaffleAssemblyFit, R = globalThis.WaffleCableRoute, STEP = globalThis.WaffleSTEP, {header, slot, board, product, boardOf} = C;
const near = (a, b, e = 1e-6, why = "") => assert.ok([].concat(a).every((v, i) => Math.abs(v - [].concat(b)[i]) <= e), why + " " + JSON.stringify(a) + " is not " + JSON.stringify(b));
const X = [1, 0, 0], Y = [0, 1, 0], minus = v => v.map(x => -x + 0), end = (p, t, w) => ({p, t, w}), r = 9.45, STOCK = {width: 12.7, thickness: .9, radius: r}, PI = Math.PI;
// The area inside a loop of lines and arcs.
function area(loop) {
  return Math.abs(loop.reduce((n, {a, b, c, r, ccw}) => {
    let s = (a[0] * b[1] - a[1] * b[0]) / 2;
    if (c) { const turn = Math.atan2(b[1] - c[1], b[0] - c[0]) - Math.atan2(a[1] - c[1], a[0] - c[0]), T = 2 * PI, d = ccw ? (turn % T + T) % T : -((-turn % T + T) % T); s += r * r * (d - Math.sin(d)) / 2; }
    return n + s;
  }, 0));
}
const volume = (way, stock) => R.solids(way, stock).reduce((n, {body: {loops, z0, z1}}) => n + area(loops[0]) * (z1 - z0), 0);

// ------------------------------------------------------------------ the shortest way
{
  const A = end([0, 0, 10], X, Y), W = 12.7;
  // Turns of the least radius, straights, and the width for each crease. The second was worked out by another router.
  const cases = [["in line", end([90, 0, 10], X, Y), 90, 0], ["it arrives from behind", end([90, 0, 10], minus(X), Y), 121.68, 0, .01], ["one over the other", end([0, 0, 40], minus(X), Y), PI * r + (30 - 2 * r), 0],
    ["a little to the side", end([90, 3, 10], X, Y), 90, 0], ["a step to the side", end([90, 40, 10], X, Y), 130, 2, .15], ["a step the other way", end([90, -40, 10], X, Y), 130, 2, .15], ["a small step", end([90, 6, 10], X, Y), 96, 2, .15],
    ["turned by 90", end([120, 60, 10], Y, X), 180, 1, .1], ["turned by 90, the wires the other way", end([120, -60, 10], minus(Y), minus(X)), 180, 1, .1]];
  for (const [name, B, length, creases, e = .01] of cases) {
    const way = R.route(A, B, STOCK);
    near(way.length, length, e, name);
    assert.equal(way.creases, creases, name);
    // Nothing of the cable is lost or counted twice, at its least length and with some to spare.
    for (const w of [way, R.shaped(way, way.length + 17, [0, 0, 1])]) for (const mark of [0, 1.27]) near(volume(w, {...STOCK, mark}), w.length * W * .9, .5, name + ", volume");
  }
  assert.equal(R.route(A, end([90, 0, 10], X, minus(Y)), STOCK), null, "only a twist joins these");
  assert.equal(R.route(A, end([90, 40, 10], X, minus(Y)), STOCK).creases, 2, "it turns back by two folds");
  // The least length of a free search over the place and the direction of the folds: too long a way refuses a cable that reaches.
  for (const [at, t, w, length, creases] of [[[10, -24, -5], Y, minus(X), 66.8, 1], [[7, 31, -38], Y, X, 61.6, 1], [[-4, 76, 21], minus(X), minus(Y), 126.9, 2], [[16, 52, -7], [0, 0, -1], minus(Y), 91.4, 2]]) {
    const way = R.route(end([0, 0, 0], X, Y), end(at, t, w), {...STOCK, radius: 9});
    assert.ok(way.length < length + .5, at + ": " + way.length);
    assert.equal(way.creases, creases);
  }
  // A cable gives a few degrees. Beyond that no way is worked out, which is not the same as a twist.
  const turned = degrees => { const g = degrees * PI / 180; return end([90, 0, 10], [Math.cos(g), Math.sin(g), 0], [-Math.sin(g), Math.cos(g), 0]); };
  assert.deepEqual([0, .1, 3, 10, 45, 80, 89.9, 90, 179.9, 180].map(d => R.lies(A, turned(d), STOCK)), [1, 1, 1, null, null, null, 0, 0, -1, -1]);
  for (const d of [.1, 3]) { const way = R.route(A, turned(d), STOCK); assert.equal(way.creases, 0); near(way.length, 90, .3); }
  assert.deepEqual([R.route(A, turned(45), STOCK), R.routes(A, turned(45), STOCK)], [null, []]);
  // Every way ends where it should, and none is shorter than the straight line. The same way back is as long.
  let seed = 7;
  const random = (a, b) => a + (seed = seed * 16807 % 2147483647) / 2147483647 * (b - a);
  for (let i = 0; i < 400; i++) {
    const h = random(0, 2 * PI), t = [Math.cos(h), 0, Math.sin(h)], B = end([random(-100, 100), 0, random(-40, 60)], t, Y), way = R.route(A, B, STOCK), last = R.trace(way.runs.at(-1)).at(-1);
    near([...last.p, ...last.t], [...B.p, ...t], 1e-6, "the end");
    assert.ok(way.length >= Math.hypot(B.p[0], B.p[2] - 10) - 1e-9);
    near(R.route(end(B.p, minus(t), Y), end(A.p, minus(X), Y), STOCK).length, way.length, 1e-6, "back");
  }
  // It goes straight on first when asked.
  const led = R.route(A, end([90, 0, 40], X, Y), STOCK, [20, 5]);
  near(R.trace(led.runs[0]).at(-1).p, [20, 0, 10]);
  assert.ok(led.length > R.route(A, end([90, 0, 40], X, Y), STOCK).length);
}

// ------------------------------------------------------------------ between boards that stand somewhere
const TEN = header(10), block = (z, w = 4, h = 9) => [{type: "extruded", side: "Top", ownerSide: "Top", minZ: 0, maxZ: z, sourceRecord: "body", rings: [[[-w, -h], [w, -h], [w, h], [-w, h]]]}];
// The same with a body, so that its size is known.
const SOLID = z => { const def = header(10, {name: "SOLID" + z}); def.footprint.bodies3d = block(z); return def; };
const kinds = r => r.findings.filter(f => f.kind.startsWith("cable") || f.reason === "cable").map(f => f.kind + "/" + f.reason);
// Two boards of 60 x 40 with a header in the middle, and a ribbon between them.
function ribbon(at, turn, ends = [{}, {}], {def = TEN, says = {entry: "up"}, cable = {}, boards = [{}, {}], plugs = [{}, {}]} = {}) {
  const q = product({A: board("A", def, [], boards[0]), B: board("B", def, [], boards[1])});
  q.place("A", [0, 0, 0]);
  if (at) q.place("B", at, turn);
  if (says) for (const n of ["A", "B"]) q.describe(n, says);
  q.run = q.cable("W1", {kind: "ribbon", ...cable}, ["A", "B"].map((n, i) => [n, {face: "back", stripe: "first", ...ends[i]}, plugs[i]]));
  q.fit = o => F.clearance(q.p, q.children, o);
  q.length = o => F.cables(q.p, q.children, o);
  return q;
}
{
  const long = (length, more) => ribbon([100, 0, 0], [0, 0, 0], [{along: 0}, {along: length}], more), span = q => q.length().cables[0].spans[0];
  // needs: from one socket to the other. A finding for each thing the user has to know, and nothing when it fits.
  for (const [length, more, expected] of [[120, {}, []], [80, {}, ["cable-length/short"]], [101, {}, ["cable-length/tight"]], [104, {cable: {tolerance: [2, 2]}}, ["cable-length/tight"]], [106, {cable: {tolerance: [2, 2]}}, []]]) {
    const q = long(length, more);
    assert.deepEqual(kinds(q.fit()), expected, length + " mm");
    assert.deepEqual([span(q).needs, span(q).has, span(q).spare, span(q).creases], [100, length, length - 100, 0]);
  }
  assert.equal(long(80).fit().findings.find(f => f.reason === "short").severity, "Error");
  const missing = ribbon([100, 0, 0], [0, 0, 0]);
  assert.match(missing.fit().findings.find(f => f.kind === "cable-length").text, /It needs 100 mm\. 110 mm would leave some to spare\.$/);
  // Both faces of the cable are tried. The shortest way is proposed, and then it fits.
  const wrong = long(120, {}), cable = wrong.row(wrong.row(wrong.run).cable);
  wrong.edit({op: "set_cable", id: cable.id ?? wrong.row(wrong.run).cable, values: {ends: cable.ends.map(e => ({...e, face: "front"}))}});
  const {proposals: [best], spans: [now]} = wrong.length({propose: true}).cables[0];
  assert.ok(now.needs > 150, "it leaves to the wrong side");
  assert.deepEqual([Object.values(best.faces), best.needs, Object.values(best.along)], [["back", "back"], [100], [0, 110]]);
  // Turning the product as a whole changes nothing.
  const whole = ribbon([0, 100, 0], [0, 0, 90]);
  whole.place("A", [0, 0, 0], [0, 0, 90]);
  near(span(whole).needs, 100, .05);
  // Boards turned to each other, and one to the side: a fold is told with what to ask.
  const folded = ribbon([100, 25, 0], [0, 0, 0], [{along: 0}, {along: 150}]).fit(), fold = folded.findings.find(f => f.reason === "folds");
  assert.deepEqual([fold.severity, fold.values], ["Hint", [2]]);
  assert.match(fold.text, /Ask the cable maker whether this cable may be creased\./);
  assert.deepEqual(kinds(ribbon([160, -40, 0], [0, 0, 180], [{along: 0}, {along: 150}]).fit()), ["cable-route/twist"]);
}
// ---- a cable that reaches is not refused, whichever way the other board stands
for (const [at, faces, needs] of [[[80, 15, 0], ["front", "back"], 88], [[80, 30, 0], ["front", "front"], 103.2], [[60, 20, 25], ["front", "back"], 79.2]]) {
  const q = ribbon(at, [0, -90, 0], faces.map((face, i) => ({face, along: i * (needs + 7)})));
  near(q.length().cables[0].spans[0].needs, needs, .2);
  assert.deepEqual(kinds(q.fit()), ["cable-route/folds"]);
}
// ---- boards at an angle: what is not worked out is told, and leaves the check incomplete
{
  const at = (turn, along) => { const r = ribbon([100, 0, 0], turn, [{along: 0}, {along}], {def: SOLID(9)}).fit(); return [kinds(r).join(), r.cables[0].spans[0].reason, r.complete]; };
  for (const turn of [[0, 0, .1], [0, 0, 1], [1, 0, 0]]) { assert.deepEqual(at(turn, 120), ["", undefined, true]); assert.deepEqual(at(turn, 10), ["cable-length/short", undefined, true]); }
  for (const turn of [[0, 0, 30], [10, 0, 0]]) { assert.deepEqual(at(turn, 150), ["", "angle", false]); assert.deepEqual(at(turn, 10), ["cable-length/short", "angle", false]); }
  const says = along => { const r = ribbon([100, 0, 0], [0, 0, 30], [{along: 0}, {along}]).fit(); return [...r.findings.filter(f => f.kind.startsWith("cable")), ...(r.diagnostics || []).filter(d => d.reason === "cable")].map(f => f.text); };
  assert.deepEqual(says(150), ["The way of W1 between A J1 and B J1 is not worked out for boards at this angle to each other, so its length is not checked."]);
  assert.match(says(10)[0], /^W1 is too short between A J1 and B J1\. It is 10 mm long, and the ends are 1\d\d(\.\d)? mm apart in a straight line\.$/);
  // Nor is anything known of a cable that has to be twisted.
  const twisted = along => ribbon([160, -40, 0], [0, 0, 180], [{along: 0}, {along}], {def: SOLID(9)}).fit();
  assert.deepEqual([kinds(twisted(150)), twisted(150).complete], [["cable-route/twist"], false]);
  assert.deepEqual(kinds(twisted(10)), ["cable-length/short", "cable-route/twist"]);
}
// ---- the proposed faces keep the cable out of its own boards, when any do
{
  const through = q => q.fit().findings.some(f => f.reason === "through"), take = (q, {faces, along}) => { const id = q.row(q.run).cable; q.edit({op: "set_cable", id, values: {ends: q.row(id).ends.map(e => ({...e, face: faces[e.id], along: along[e.id]}))}}); return q; };
  const stack = ribbon([0, 0, 25], [0, 0, 0]), [best] = stack.length({propose: true}).cables[0].proposals;
  assert.equal(best.free, true);
  assert.equal(through(take(stack, best)), false);
  assert.deepEqual(kinds(take(stack, {...best, faces: Object.fromEntries(Object.keys(best.faces).map(k => [k, "front"])), along: Object.fromEntries(Object.keys(best.along).map((k, i) => [k, i * 81.6]))}).fit()), ["cable-length/short"], "a cable that only reaches through a board is too short");
  // Round the edge of a board it does not go on further than it must: 72 mm when it goes straight on past the edge first.
  const round = ribbon([0, 0, 25], [0, 0, 0], [{face: "front"}, {face: "back"}], {boards: [{x: 20, y: 10}, {x: 20, y: 10}]}).length({propose: true}).cables[0];
  assert.ok(round.spans[0].needs < 60 && round.proposals[0].free, round.spans[0].needs + " mm");
  // Right-angle headers. Between boards that are too near each other for one turn, no cable gets away from the socket.
  const [far, close] = [25, 12].map(z => ribbon([0, 0, z], [0, 0, 0], undefined, {says: {entry: "left"}, boards: [{x: 30}, {x: 30}]}).length({propose: true}).cables[0].proposals[0].free);
  assert.deepEqual([far, close], [true, false]);
  // One answer has both.
  assert.deepEqual(stack.fit({propose: true}).cables, stack.length({propose: true}).cables);
}
// ---- round the edge of its own board a cable that reaches is not refused. enough: a free search over one place on the way and its direction
{
  // The headers stand x from the left edge. The third one has no place to touch a corner in: between the boards it lies along a side.
  for (const [height, x, faces, enough, folds = 0, y = 20] of [[40, [8, 8], ["front", "front"], 96.5], [40, [15, 15], ["front", "front"], 98.7], [40, [8, 8], ["back", "front"], 104.4], [40, [8, 20], ["front", "front"], 99.6], [25, [15, 15], ["back", "back"], 117.7],
    [25, [20, 20], ["back", "front"], 92], [20, [30, 8], ["front", "back"], 80], [25, [8, 12], ["back", "back"], 110, 2, 26]]) {
    const at = [height, x, faces].join(), q = ribbon([0, 0, height], [0, 0, 0], faces.map(face => ({face})), {def: SOLID(9), boards: [{x: x[0]}, {x: x[1], y}]}), {spans: [s]} = q.length().cables[0], id = q.row(q.run).cable;
    assert.ok(s.needs < enough + .5, at + ": " + s.needs + " mm");
    for (const spare of [0, 4]) {
      q.edit({op: "set_cable", id, values: {ends: q.row(id).ends.map((e, i) => ({...e, along: i * (s.needs + spare)}))}});
      assert.deepEqual(kinds(q.fit()), [...(spare ? [] : ["cable-length/tight"]), ...(folds ? ["cable-route/folds"] : [])], at + ", " + spare + " mm to spare");
    }
  }
  // A free cable with spare length never falls back to an unchecked bow that goes through its own board.
  for (const [x, has, expected] of [[[8, 8], 95, []], [[8, 8], 87.5, ["cable-length/tight"]], [[8, 8], 90.5, []], [[8, 20], 101.6, []], [[8, 20], 105, []]]) {
    const q = ribbon([0, 0, 25], [0, 0, 0], [{face: "back", along: 0}, {face: "back", along: has}], {boards: [{x: x[0]}, {x: x[1]}]});
    assert.deepEqual(kinds(q.fit()), expected, "x=" + x + " at " + has + " mm");
  }
  // A notch in the board, wider than the cable, is a shorter way down than the edge.
  const down = outline => {
    const a = board("A", SOLID(9), [], {x: 30}), q = product({A: a, B: board("B", SOLID(9), [], {x: 30})});
    boardOf(a).outline = outline;
    q.place("A", [0, 0, 0]).place("B", [0, 0, -40]);
    for (const n of ["A", "B"]) q.describe(n, {entry: "up"});
    q.cable("W1", {kind: "ribbon"}, ["A", "B"].map((n, i) => [n, {face: "back", stripe: "first", along: i * 130}]));
    const r = F.clearance(q.p, q.children);
    return [r.cables[0].spans[0].needs, kinds(r).join()];
  };
  const [[whole], [notched, told]] = [[[0, 0], [60, 0], [60, 40], [0, 40]], [[0, 0], [60, 0], [60, 40], [54, 40], [54, 10], [38, 10], [38, 40], [0, 40]]].map(down);
  assert.ok(notched < whole - 5, notched + " mm, without the notch " + whole);
  assert.equal(told, "");
}
// ---- a missing fact makes the check incomplete, and is named
{
  const reason = q => { const r = q.fit(), d = (r.diagnostics || []).find(f => f.reason === "cable"); assert.equal(r.complete, false); assert.equal(d.code, "unassessed"); return r.cables[0].spans[0].reason; };
  assert.equal(reason(ribbon([100, 0, 0], [0, 0, 0], undefined, {says: null})), "entry");
  assert.equal(reason(ribbon(null)), "position");
  assert.equal(reason(ribbon([100, 0, 0], [0, 0, 0], [{face: undefined}, {}])), "face");
  assert.equal(reason(ribbon([100, 0, 0], [0, 0, 0], [{stripe: undefined}, {}])), "wires");
  const three = product({A: board("A", TEN), B: board("B", TEN), C: board("C", TEN)});
  ["A", "B", "C"].forEach((n, i) => three.place(n, [i * 100, 0, 0]).describe(n, {entry: "up"}));
  const run = three.cable("W1", {kind: "ribbon"}, ["A", "B", "C"].map((n, i) => [n, {face: "back", stripe: "first", along: i * 120}])), spans = () => F.cables(three.p, three.children).cables[0].spans.map(s => s.reason ?? s.needs);
  assert.deepEqual(spans(), [100, 100]);
  const id = three.row(run).cable, clamped = i => three.edit({op: "set_cable", id, values: {ends: three.row(id).ends.map((e, k) => { const {clamp, ...rest} = e; return k === i ? {...rest, clamp: true} : rest; })}});
  clamped(1);
  assert.deepEqual(spans(), ["clamp", "clamp"]);
  // A strain relief on the first socket leads the cable back over it: half a turn more.
  clamped(0);
  assert.ok(spans()[0] > 100 + PI * 9 - 1 && spans()[1] === 100, spans().join());
  assert.deepEqual(F.cables(C.build().product, new Map()), {cables: [], findings: [], diagnostics: []});
}
// ---- right-angle headers, boards on top of each other, and the edge of a board
{
  // The header looks over the left edge. The socket is in front of it, and the cable leaves up or down.
  const side = faces => ribbon([0, 0, 40], [0, 0, 0], faces.map(face => ({face})), {says: {entry: "left"}}), straight = side(["front", "front"]), {spans: [s]} = straight.length().cables[0];
  near(s.needs, 40, .05, "straight up from one to the other");
  assert.match(straight.fit().findings.find(f => f.reason === "through").text, /^W1 goes through B \(the board\)/, "the header is in the middle of its board");
  const round = side(["front", "back"]);
  assert.ok(round.length().cables[0].spans[0].needs > 60, "it comes down on the upper one");
  // A board below the edge of the other: the cable goes on past the edge first.
  const below = ribbon([100, 0, -60], [0, 0, 0], [{along: 0}, {along: 200}]);
  assert.deepEqual(kinds(below.fit()), []);
  const flat = ribbon([100, 0, 0], [0, 0, 0], [{along: 0}, {along: 200}], {boards: [{x: 5}, {x: 5}]});
  assert.deepEqual(kinds(flat.fit()), []);
}
// ---- FFC: both types of cable are offered, and the end in the connector counts
{
  const def = slot(15), q = product({A: board("A", def, [], {y: 36}), B: board("B", def, [], {y: 36})});
  // Pad 1 at the left, and the opening on the right hand from pad 1 to 15: over the lower edge of A, which is the upper one of B turned round.
  q.place("A", [0, 0, 0]).place("B", [60, -110, 0], [0, 0, 180]);
  for (const n of ["A", "B"]) q.describe(n, {entry: "right", contacts: "board"});
  const run = q.cable("F1", {kind: "ffc"}, [["A", {face: "front"}], ["B", {face: "front"}]]), {cables: [c]} = F.cables(q.p, q.children, {propose: true});
  near(c.width, 8); near(c.radius, 3);
  // The rows are 38 mm apart: (-36) to (-110 + 36).
  assert.deepEqual([c.spans[0].needs, c.spans[0].creases], [38, 0]);
  const types = () => F.cables(q.p, q.children, {propose: true}).cables[0].proposals.map(p => [Object.values(p.faces).join(), p.creases]);
  assert.deepEqual(types(), [["front,front", 0]], "the other type would have to be twisted here");
  q.place("B", [90, -110, 0], [0, 0, 180]);
  assert.deepEqual(types().sort(), [["front,back", 2], ["front,front", 2]]);
  assert.equal(q.row(run).plugs.length, 2);
  // A large board with a small-radius FFC does not blow up the waypoint search in round().
  for (const [len, thickness, want, propose, limit] of [[200, .3, 205.2, false, 1e6], [200, .3, 205.2, true, 2e6], [150, .12, 154.2, false, 1e6]]) {
    const a = board("A", def, [], {x: 20, y: len / 2}), b = board("B", def, [], {x: 20, y: len / 2});
    for (const p of [a, b]) boardOf(p).outline = [[0, 0], [40, 0], [40, len], [0, len]];
    const big = product({A: a, B: b});
    big.place("A", [0, 0, 0]).place("B", [0, 0, 20]);
    for (const n of ["A", "B"]) big.describe(n, {entry: "right", contacts: "board"});
    big.cable("F1", {kind: "ffc", ribbon: {thickness}}, [["A", {face: "front", along: 0}], ["B", {face: "back", along: len + 30}]]);
    segCalls = 0;
    const r = F.clearance(big.p, big.children, {propose});
    assert.equal(r.cables[0].spans[0].needs, want, "L=" + len + " t=" + thickness);
    assert.deepEqual(kinds(r), []);
    assert.ok(segCalls < limit, "L=" + len + " t=" + thickness + " propose=" + propose + ": " + segCalls + " segmentDistance calls");
  }
}

// ------------------------------------------------------------------ what it goes through
{
  // A tall block between the two headers.
  const wall = C.component("WALL", ["1"]);
  wall.footprint.bodies3d = block(20, 2, 15);
  const between = C.project("Wall", [C.placed(wall, "K1", 20, 20, {})], [wall], 40), q = product({A: board("A", TEN), B: board("B", TEN), Wall: between});
  q.place("A", [0, 0, 0]).place("B", [140, 0, 0]).place("Wall", [80, 0, 0]);
  for (const n of ["A", "B"]) q.describe(n, {entry: "up"});
  q.cable("W1", {kind: "ribbon"}, [["A", {face: "back", stripe: "first", along: 0}], ["B", {face: "back", stripe: "first", along: 160}]]);
  // With 20 mm to spare it bows up over the block. With none it goes through it.
  assert.deepEqual(kinds(F.clearance(q.p, q.children)), []);
  const cable = Object.values(q.p).find(r => r?.type === "cable"), id = Object.keys(q.p).find(k => q.p[k] === cable).slice(9);
  q.edit({op: "set_cable", id, values: {ends: cable.ends.map((e, i) => ({...e, along: i * 140}))}});
  const [told] = F.clearance(q.p, q.children).findings.filter(f => f.reason === "through");
  assert.match(told.text, /^W1 goes through Wall \(K1\) as it is drawn, by at least /);
  assert.deepEqual([told.severity, told.ends[0].instance, told.ends[0].ref], ["Warning", q.id("Wall"), "K1"]);
  // Each cable is told on its own, and none for the connector it is plugged into. Another one goes through that.
  const two = product({...Object.fromEntries([..."ABCD"].map(n => [n, board(n, SOLID(12))])), Wall: between});
  two.place("A", [0, 0, 0]).place("B", [140, 0, 0]).place("Wall", [80, 0, 0]).place("C", [0, 0, .5]).place("D", [140, 0, .5]);
  for (const n of "ABCD") two.describe(n, {entry: "up"});
  for (const [w, on] of [["W1", "AB"], ["W2", "CD"]]) two.cable(w, {kind: "ribbon"}, [...on].map((n, i) => [n, {face: "back", stripe: "first", along: i * 140}]));
  const hits = F.clearance(two.p, two.children).findings.filter(f => f.reason === "through").map(f => f.text.split(" goes through ").map(t => t.split(" as it")[0]).join(": "));
  assert.deepEqual(["W1: Wall (K1)", "W2: Wall (K1)"].map(t => hits.includes(t)), [true, true]);
  assert.ok(!hits.some(t => /W1: [AB] \(J1|W2: [CD] \(J1/.test(t)), hits.join());
}

// ------------------------------------------------------------------ 3D and STEP
{
  // An edge between two corners at one place makes a faulty solid, which another program leaves out.
  for (const [at, turn] of [[[100, 25, 0], [0, 0, 0]], [[100, 25, -30], [0, 0, 0]], [[120, 60, 0], [0, 0, 90]], [[100, 60, 20], [0, 0, 180]]]) for (const {kind, body} of F.cableBodies(...(q => [q.p, q.children])(ribbon(at, turn, [{along: 0}, {along: 400}])))[0].parts)
    for (const {a, b} of body.loops[0]) assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-6, kind + " at " + at);
  const q = ribbon([100, 25, 0], [0, 0, 0], [{along: 0}, {along: 150}]), [cable] = F.cableBodies(q.p, q.children), count = kind => cable.parts.filter(p => p.kind === kind).length;
  assert.deepEqual([cable.name, count("socket"), count("mark") > 0], ["W1", 2, true]);
  // The strip and its marked conductor have the volume of the cable at its length as made.
  const solid = cable.parts.filter(p => p.kind !== "socket").reduce((n, {body}) => n + area(body.loops[0]) * (body.z1 - body.z0), 0);
  near(solid / 12.7 / .9, 150, .1);
  const model = {name: "Product", frame: "The frame of the product", options: {}, board: {bodies: [], holes: [], color: [0, 0, 0]}, parts: cable.parts, layers: [], missing: []}, mesh = STEP.mesh(model);
  assert.equal(mesh.parts.length, cable.parts.length);
  // Of the mesh: the marked conductor is at pad 1 of both boards, and the cable starts 10 mm over the board.
  const world = p => { const out = []; for (let i = 0; i < p.positions.length; i += 3) out.push(globalThis.WaffleGeometry.affine3D.point(p.matrix, [...p.positions.slice(i, i + 3)])); return out; };
  const marked = mesh.parts.filter((_, i) => cable.parts[i].kind === "mark").flatMap(world), first = marked.filter(p => p[0] < 31), last = marked.filter(p => p[0] > 129);
  for (const [points, y] of [[first, -20], [last, 5]]) assert.ok(points.length && points.every(p => p[1] > y + 5.07 && p[1] < y + 6.36), "conductor 1 is on the side of pad 1");
  const file = STEP.step(model), text = typeof file === "string" ? file : file.text, parsed = STEP.parse(text), of = type => [...parsed.entities.values()].filter(e => e.type === type).length;
  assert.equal(of("MANIFOLD_SOLID_BREP"), cable.parts.length);
  assert.ok([...parsed.entities.values()].some(e => e.type === "PRODUCT" && JSON.stringify(e.args).includes("W1")), "one product with the name of the run");
}
console.log("assembly-cable-route: ok");
