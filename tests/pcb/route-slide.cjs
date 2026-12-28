"use strict";
// Sliding a routed track segment (WaffleRouter.slideSession, headless slide_track). Clearances are checked with the
// independent geometry checker, connectivity with WaffleConnectivity (no airwires on the net).
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {audit} = require("../support/placed-route-clearance.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "connectivity", "rules", "drc", "router", "diffpair"]) require(appFile(m + ".js"));
require(appFile("legacy-command-contract.js"));
require(appFile("kernel/transactions/proposal.js"));require(appFile("kernel/transactions/commit.js"));require(appFile("headless-keeper.js"));
require(appFile("shell/commands-keymap/commands-headless.js"));
const R = globalThis.WaffleRouter;
const cases = [];
const test = (name, run) => cases.push({name, run});
const clone = o => JSON.parse(JSON.stringify(o));

const pad = (number, x, y) => ({number, x, y, w:.8, h:.8, shape:"rect", layer:"Top"});
const defs = new Map([["d2", {id:"d2", footprint:{pads:[pad("1", -1, 0), pad("2", 1, 0)]}}]]);
const part = (id, x, y, n1, n2) => ({id, kind:"part", def:"d2", ref:id, x, y, angle:0, pinNets:{1:n1, 2:n2}});
const track = (id, points, net = "A", extra = {}) => ({id, kind:"track", points, width:.25, layer:"Top", net, ...extra});
const outline = [[-6, -8], [22, -8], [22, 10], [-6, 10]];
// U1 pin 2 at (1, 0) to U2 pin 1 at (15, 0) over a 45° bump whose middle segment (index 2) runs at y = 2.
const bump = () => [[1, 0], [3, 0], [5, 2], [11, 2], [13, 0], [15, 0]];
function boardWith(...items) { return {kind:"pcb", outline:outline.map(p => p.slice()), items:[part("U1", 0, 0, "X", "A"), part("U2", 16, 0, "A", "Y"), ...items]}; }

function airwires(board, net) { return WaffleConnectivity.inspectFull(board, defs).airwires.filter(a => a.net === net).length; }
const octilinear = pts => pts.every((p, i) => !i || (() => { const dx = Math.abs(p[0] - pts[i - 1][0]), dy = Math.abs(p[1] - pts[i - 1][1]); return dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6; })());
const orthogonal = pts => pts.every((p, i) => !i || Math.abs(p[0] - pts[i - 1][0]) < 1e-6 || Math.abs(p[1] - pts[i - 1][1]) < 1e-6);
function applied(board, plan) { const b = clone(board); R.apply(b, plan); R.invalidate(board); return b; }
// The plan's result: connected, octilinear (or orthogonal) and clear.
function sound(board, plan, {nets = ["A"], ortho = false, clear = true} = {}) {
  const after = applied(board, plan);
  for (const n of nets) assert.equal(airwires(after, n), 0, n + " stays connected");
  for (const t of after.items.filter(i => i.kind === "track")) assert.ok(ortho ? orthogonal(t.points) : octilinear(t.points), t.id + " keeps its directions: " + JSON.stringify(t.points));
  if (clear) { const a = audit(after.items, defs); assert.ok(a.worst >= -1e-6, "clear: " + JSON.stringify(a)); }
  return after;
}
const pointsOf = (b, id) => b.items.find(i => i.id === id)?.points;

test("the middle of a 45° track slides both ways; neighbours lengthen and shorten; past zero a jog appears", () => {
  const board = boardWith(track("t", bump()));
  assert.equal(airwires(board, "A"), 0);
  let s = R.slideSession(board, defs, {id:"t", seg:2});
  assert.deepEqual(s.state.ends, ["self", "self"]);
  const up = s.move([0, 1]);
  assert.equal(up.status, "ok", up.statusText);
  assert.deepEqual(up.preview.find(p => p.id === "t").points, [[1, 0], [3, 0], [6, 3], [10, 3], [13, 0], [15, 0]]);
  assert.ok(up.hidden.includes("t"));
  let after = sound(board, s.commit());
  assert.deepEqual(pointsOf(after, "t"), [[1, 0], [3, 0], [6, 3], [10, 3], [13, 0], [15, 0]], "neighbours lengthen");
  s = R.slideSession(board, defs, {id:"t", at:[8, 2.05]});
  assert.equal(s.state.seg, 2, "a point on the track picks the segment");
  after = sound(board, s.commit([0, -1]));
  assert.deepEqual(pointsOf(after, "t"), [[1, 0], [3, 0], [4, 1], [12, 1], [13, 0], [15, 0]], "neighbours shorten");
  // Past y = 0 the diagonals would vanish: their far vertices stay and a 45° jog joins the slid segment.
  s = R.slideSession(board, defs, {id:"t", seg:2});
  after = sound(board, s.commit({offset:-2.5}));
  assert.deepEqual(pointsOf(after, "t"), [[1, 0], [3, 0], [3.5, -0.5], [12.5, -0.5], [13, 0], [15, 0]]);
  assert.deepEqual(clone(board.items[2].points), bump(), "the board itself is untouched until the plan is applied");
});

test("an end on a pad or a via stays; a jog joins it to the slid segment", () => {
  const board = boardWith(track("t", [[1, 0], [15, 0]]));
  const s = R.slideSession(board, defs, {id:"t", seg:0});
  assert.deepEqual(s.state.ends, ["fixed", "fixed"]);
  const after = sound(board, s.commit([0, 1.5]));
  assert.deepEqual(pointsOf(after, "t"), [[1, 0], [2.5, 1.5], [13.5, 1.5], [15, 0]]);
  // The weak gloss on commit (Preferences › Routing › Gloss on finish) keeps the slid segment where it was put.
  assert.deepEqual(pointsOf(sound(board, R.slideSession(board, defs, {id:"t", seg:0, glossEffort:"weak"}).commit([0, 1.5])), "t"), [[1, 0], [2.5, 1.5], [13.5, 1.5], [15, 0]]);
  // A via end on a 90° track: the via does not move, a square jog joins it; the other end follows its neighbour.
  const vb = boardWith(track("t", [[1, 0], [5, 0], [5, 4]]), {id:"v", kind:"via", x:5, y:4, diameter:.6, drill:.3, layer:"Multi", net:"A"}, track("t2", [[5, 4], [15, 4], [15, 0]]));
  const s2 = R.slideSession(vb, defs, {id:"t", seg:1});
  assert.deepEqual(s2.state.ends, ["self", "fixed"]);
  const a2 = sound(vb, s2.commit({offset:-2}));   // n = (-1, 0): x 5 -> 7
  assert.deepEqual(pointsOf(a2, "t"), [[1, 0], [7, 0], [7, 4], [5, 4]]);
  assert.deepEqual([a2.items.find(i => i.id === "v").x, a2.items.find(i => i.id === "v").y], [5, 4]);
});

test("a neighbour in another track item through a plain joint follows", () => {
  const b = bump(), board = boardWith(track("ta", b.slice(0, 3)), track("tb", b.slice(2)));
  const s = R.slideSession(board, defs, {id:"tb", seg:0});
  assert.deepEqual(s.state.ends, ["joint", "self"]);
  assert.deepEqual(s.state.involved.sort(), ["ta", "tb"]);
  const plan = s.commit([0, 1]);
  const after = sound(board, plan);
  assert.deepEqual(pointsOf(after, "ta"), [[1, 0], [3, 0], [6, 3]]);
  assert.deepEqual(pointsOf(after, "tb"), [[6, 3], [10, 3], [13, 0], [15, 0]]);
  // Past the joint neighbour's far vertex it collapses (it is removed) and the jog starts there.
  const p2 = R.slideSession(board, defs, {id:"tb", seg:0}).commit({offset:-2.5});
  const a2 = sound(board, p2);
  assert.ok(p2.remove.includes("ta") || pointsOf(a2, "ta").length === 2, JSON.stringify(p2));
});

test("T-junctions: a track ending on the segment keeps its end on it; one on a neighbour bounds its shortening", () => {
  const extra = part("U3", 9, 7, "A", "Z");   // pad 1 at (8, 7)
  const board = {...boardWith(track("t", bump()), track("tee", [[8, 2], [8, 7]]), extra)};
  let s = R.slideSession(board, defs, {id:"t", seg:2});
  assert.equal(s.state.tees, 1);
  let after = sound(board, s.commit([0, 1]));
  assert.deepEqual(pointsOf(after, "tee"), [[8, 3], [8, 7]]);
  after = sound(board, R.slideSession(board, defs, {id:"t", seg:2}).commit([0, -1]));
  assert.deepEqual(pointsOf(after, "tee"), [[8, 1], [8, 7]]);
  // A T on the right diagonal at (12, 1): that neighbour may shorten only down to it.
  const b2 = {...boardWith(track("t", bump()), track("tee", [[12, 1], [12, -4]]), part("U4", 13, -5, "A", "Z"))};
  b2.items.at(-1).y = -4;   // pad 1 at (12, -4)
  assert.equal(airwires(b2, "A"), 0);
  after = sound(b2, R.slideSession(b2, defs, {id:"t", seg:2}).commit({offset:-1.5}));
  const t = pointsOf(after, "t");
  assert.ok(t.some(p => p[0] === 12 && p[1] === 1), "the T point stays on the track: " + JSON.stringify(t));
  assert.deepEqual(pointsOf(after, "tee"), [[12, 1], [12, -4]]);
});

// An other-net track at y = 4.5 between pads at (0, 4.5) and (16, 4.5).
const wallParts = () => [{...part("W1", -1, 4.5, "", "B")}, {...part("W2", 17, 4.5, "B", "")}];
const wall = (extra = {}) => track("w", [[0, 4.5], [16, 4.5]], "B", extra);
test("between other-net copper: walkaround and stop hold at the clearance limit, push moves it and keeps its ends", () => {
  const board = boardWith(track("t", bump()), wall(), ...wallParts());
  assert.equal(airwires(board, "B"), 0);
  for (const mode of ["walkaround", "stop"]) {
    const s = R.slideSession(board, defs, {id:"t", seg:2, mode});
    const pv = s.move([0, 3]);
    assert.equal(pv.status, "blocked", pv.statusText);
    assert.ok(pv.held && pv.offset < 2.06 && pv.offset > 2.0, "held at " + pv.offset);   // 4.5 - 0.45 - 2
    assert.match(pv.statusText, /held at .* by a track of B/);
    assert.deepEqual(s.move([0, 4]).offset, pv.offset, "further moves stay at the limit");
    assert.ok(s.move([0, 1]).offset === 1 && !s.move([0, 1]).held, "back within the limit it follows again");
    const plan = s.commit([0, 3]);
    assert.ok(plan.held && plan.blocker);
    sound(board, plan, {nets:["A", "B"]});
  }
  const s = R.slideSession(board, defs, {id:"t", seg:2, mode:"push"});
  const pv = s.move([0, 2.5]);
  assert.equal(pv.status, "pushed", pv.statusText);
  assert.deepEqual(pv.shoved, ["w"]);
  assert.equal(pv.offset, 2.5);
  const plan = s.commit();
  const after = sound(board, plan, {nets:["A", "B"]});
  const w = pointsOf(after, "w");
  assert.deepEqual([w[0], w.at(-1)], [[0, 4.5], [16, 4.5]], "the pushed track keeps its own ends");
  assert.ok(w.some(p => p[1] > 4.5), "and bends away");
});

test("locked copper stops the slide in every mode; so do the board edge and keep-outs", () => {
  const board = boardWith(track("t", bump()), wall({locked:true}), ...wallParts());
  for (const mode of ["walkaround", "push", "hug", "stop", "ignore"]) {
    const pv = R.slideSession(board, defs, {id:"t", seg:2, mode}).move([0, 3]);
    assert.ok(pv.held && pv.offset < 2.06, mode + " held at " + pv.offset + " · " + pv.statusText);
    assert.match(pv.blocker, /locked track/);
  }
  const edge = boardWith(track("t", bump()));
  edge.outline = [[-6, -8], [22, -8], [22, 4], [-6, 4]];
  for (const mode of ["walkaround", "push", "ignore"]) {
    const pv = R.slideSession(edge, defs, {id:"t", seg:2, mode}).move([0, 3]);
    assert.ok(pv.held && pv.offset < 2, mode + " " + pv.statusText);
    assert.equal(pv.blocker, "the board edge");
  }
  const keep = boardWith(track("t", bump()), {id:"k", kind:"track", layer:"Keepout", width:0, points:[[4, 4], [12, 4], [12, 6], [4, 6]], closed:true, fill:true});
  for (const mode of ["walkaround", "push", "ignore"]) {
    const pv = R.slideSession(keep, defs, {id:"t", seg:2, mode}).move([0, 3]);
    assert.ok(pv.held && pv.offset < 2, mode + " " + pv.statusText);
    assert.equal(pv.blocker, "a keep-out");
  }
});

test("ignore lets the slide overlap other copper and marks the violation", () => {
  const board = boardWith(track("t", bump()), wall(), ...wallParts());
  const pv = R.slideSession(board, defs, {id:"t", seg:2, mode:"ignore"}).move([0, 2.5]);
  assert.equal(pv.status, "violation");
  assert.equal(pv.offset, 2.5);
  assert.match(pv.statusText, /violates clearance/);
});

test("a via in the way is pushed with push vias on and holds the slide with it off", () => {
  const board = boardWith(track("t", bump()), {id:"v", kind:"via", x:8, y:4, diameter:.6, drill:.3, layer:"Multi", net:"B"});
  const on = R.slideSession(board, defs, {id:"t", seg:2, mode:"push"});
  const pv = on.move([0, 1.5]);
  assert.equal(pv.status, "pushed", pv.statusText);
  assert.deepEqual(pv.shoved, ["v"]);
  const after = sound(board, on.commit());
  assert.ok(after.items.find(i => i.id === "v").y > 4);
  const off = R.slideSession(board, defs, {id:"t", seg:2, mode:"push", pushVias:false}).move([0, 1.5]);
  assert.ok(off.held && off.offset < 1.4 && off.offset > 1.3, off.statusText);
  assert.match(off.blocker, /via of B/);
});

test("refusals: arc tracks, differential pairs, meanders, locked tracks", () => {
  const arc = {kind:"arc", c:[8, 0], r:7, start:0, end:180, ccw:true};
  const arcBoard = boardWith({...track("t", Waffle.arcProjection(arc)), arc});
  assert.match(R.slideSession(arcBoard, defs, {id:"t", seg:3}).refused, /Arc tracks/);
  const pair = boardWith(track("p", bump(), "USB_P"), track("q", bump().map(p => [p[0], p[1] - .6]), "USB_N"));
  const pr = R.slideSession(pair, defs, {id:"p", seg:2});
  assert.match(pr.refused, /Differential pair tracks.*Interactive differential pair routing/);
  assert.equal(pr.move([0, 1]).status, "refused");
  assert.deepEqual(pr.commit().modify, []);
  assert.match(R.slideSession(boardWith(track("t", bump(), "A", {groupId:"meander:1"})), defs, {id:"t", seg:2}).refused, /meanders/);
  assert.match(R.slideSession(boardWith(track("t", bump(), "A", {locked:true})), defs, {id:"t", seg:2}).refused, /locked/);
});

test("commit is one plan; cancel leaves the board byte-identical; the same move gives the same preview", () => {
  const board = boardWith(track("t", bump()), wall(), ...wallParts()), before = JSON.stringify(board);
  const s = R.slideSession(board, defs, {id:"t", seg:2, mode:"push"});
  s.move([0, 1]); s.move([0, 3]);
  s.cancel();
  assert.equal(JSON.stringify(board), before);
  assert.throws(() => s.move([0, 1]), /ended/);
  const W = R.world(board, defs);
  for (let f = 0; f < W.n; f++) assert.equal(W.dead[f] & 6, 0, "the world is restored");
  const a = R.slideSession(board, defs, {id:"t", seg:2}), b = R.slideSession(board, defs, {id:"t", seg:2});
  const p1 = a.move([0, 1.2]), again = a.move([0, 1.2]);
  assert.equal(p1, again);
  const p2 = b.move([0, 1.2]);
  const strip = p => ({...p, ms:0});
  assert.deepEqual(strip(p1), strip(p2));
  const plan = a.commit();
  assert.deepEqual(Object.keys(plan).filter(k => ["add", "remove", "modify"].includes(k)).sort(), ["add", "modify", "remove"]);
  const after = applied(board, plan);
  assert.deepEqual(pointsOf(after, "t"), [[1, 0], [3, 0], [6.2, 3.2], [9.8, 3.2], [13, 0], [15, 0]]);
  b.cancel();
});

test("same-net copper the slide makes redundant is removed on commit; a ring that already existed stays", () => {
  const board = boardWith(track("t", bump()), track("r", [[6.5, 3], [9.5, 3]]));
  const plan = R.slideSession(board, defs, {id:"t", seg:2}).commit([0, 1]);
  assert.deepEqual(plan.redundant, ["r"]);
  assert.ok(plan.remove.includes("r"));
  sound(board, plan);
  const ring = boardWith(track("t", bump()), track("r", [[3, 0], [3, -2], [13, -2], [13, 0]]));
  assert.deepEqual(R.slideSession(ring, defs, {id:"t", seg:2}).commit([0, 1]).redundant, []);
});

test("headless slide_track: success and stopped short", () => {
  const project = Waffle.project("Slide");
  project.library = [...defs.values()];
  const board = boardWith(track("t", bump()), wall(), ...wallParts());
  project.documents = [{...board, id:"pcb1", name:"Board"}];
  const run = a => WaffleCommandsHeadless.run(project, "slide_track", a);
  const ok = run({track:"t", segment:2, offset:1});
  assert.equal(ok.stopped_short, false);
  assert.deepEqual(ok.moved, ["t"]);
  assert.equal(ok.offset, 1);
  assert.deepEqual(project.documents[0].items.find(i => i.id === "t").points, [[1, 0], [3, 0], [6, 3], [10, 3], [13, 0], [15, 0]]);
  const short = run({track:"t", at:[8, 3], to:[8, 6]});
  assert.equal(short.stopped_short, true);
  assert.match(short.reason, /track of B/);
  assert.ok(short.offset < 1.06 && short.offset > 1, String(short.offset));
  const pushed = run({track:"t", segment:2, offset:1, mode:"push"});
  assert.deepEqual(pushed.pushed, ["w"]);
  project.documents[0].items.find(i => i.id === "t").locked = true;
  assert.throws(() => run({track:"t", segment:2, offset:1}), /locked/);
  assert.throws(() => run({track:"nope", segment:0, offset:1}), /no track/);
  // Input is checked: finite numbers, a point on the track, a known mode.
  project.documents[0].items.find(i => i.id === "t").locked = false;
  assert.throws(() => run({track:"t", segment:2, to:[8]}), /target point/);
  assert.throws(() => run({track:"t", segment:1.5, offset:1}), /segment index/);
  assert.throws(() => run({track:"t", at:[100, 100], offset:1}), /not on track/);
  assert.throws(() => run({track:"t", segment:2, offset:1, mode:"bogus"}), /Unknown mode/);
});

test("a session refuses non-finite offsets and points: the preview is unchanged", () => {
  const board = boardWith(track("t", bump()));
  for (const mode of ["walkaround", "stop", "ignore", "push"]) {
    const s = R.slideSession(board, defs, {id:"t", seg:2, mode}), before = s.move([0, 1]);
    for (const bad of [{point:[8, undefined]}, [8], NaN, {offset:Infinity}, "1"]) {
      const pv = s.move(bad);
      assert.equal(pv.offset, before.offset, mode + " " + JSON.stringify(bad));
      assert.match(pv.statusText, /not a finite/);
    }
    s.cancel();
  }
});

// A bend of the track that other same-net copper joins (a via, a branch, an overlapping track) stays where it is,
// and the copper beyond it is kept: the jog joins the slid segment to that bend.
test("a fixed bend keeps the rest of the track: by via, branch or overlapping track, at either end or both", () => {
  const viaAt = (id, x, y) => [{id, kind:"via", x, y, diameter:.6, drill:.3, layer:"Multi", net:"A"}, track(id + "b", [[x, y], [x, y + 6]], "A", {layer:"Bottom"})];
  const branchAt = (id, x, y) => [track(id, [[x, y], [x, y + 6]])];
  const overlapAt = (id, x, y) => [track(id, x < 8 ? [[x - 1, y - 1], [x, y]] : [[x + 1, y - 1], [x, y]])];
  for (const [kind, make] of [["via", viaAt], ["branch", branchAt], ["overlapping track", overlapAt]]) {
    for (const where of [["start", [5]], ["far", [11]], ["both", [5, 11]]]) {
      const extra = where[1].flatMap((x, i) => make("j" + i, x, 2));
      const board = boardWith(track("t", bump()), ...extra);
      const aw = airwires(board, "A");
      const s = R.slideSession(board, defs, {id:"t", seg:2});
      assert.deepEqual(s.state.ends, [where[1].includes(5) ? "fixed" : "self", where[1].includes(11) ? "fixed" : "self"], kind + " " + where[0]);
      for (const d of [0, 0.6, -0.6]) {
        const plan = R.slideSession(board, defs, {id:"t", seg:2}).commit({offset:d});
        assert.notEqual(plan.status, "refused", plan.message);
        const after = applied(board, plan), t = pointsOf(after, "t");
        assert.equal(airwires(after, "A"), aw, kind + " " + where[0] + " " + d + " keeps the net connected");
        for (const x of where[1]) assert.ok(t.some(p => p[0] === x && p[1] === 2), kind + " " + where[0] + " " + d + ": the bend at " + x + " stays: " + JSON.stringify(t));
        assert.deepEqual([t[0], t.at(-1)], [[1, 0], [15, 0]], "both pad ends stay");
        assert.ok(octilinear(t), JSON.stringify(t));
        assert.ok(audit(after.items, defs).worst >= -1e-6);
      }
    }
  }
});

test("commit refuses a slide that would disconnect same-net copper touching the track", () => {
  // A same-net track crosses the left diagonal at (4, 1): shortening that diagonal past it would lose the contact.
  const board = boardWith(track("t", bump()), track("x", [[3.6, 1.4], [4.4, 0.6]]));
  const ok = R.slideSession(board, defs, {id:"t", seg:2}).commit({offset:-0.5});
  assert.equal(ok.status, "ok");
  const no = R.slideSession(board, defs, {id:"t", seg:2}).commit({offset:-1.9});
  assert.equal(no.status, "refused");
  assert.match(no.message, /would disconnect a track of A/);
  assert.deepEqual(no.modify, []);
});

test("push holds at a length-tuning meander instead of reshaping it", () => {
  const flat = [[1, 0], [3, 0], [3, 2], [13, 2], [13, 0], [15, 0]];
  const board = boardWith(track("t", flat), {id:"m1", kind:"via", x:-2, y:5, diameter:.6, drill:.3, layer:"Multi", net:"B"}, {id:"m2", kind:"via", x:18, y:5, diameter:.6, drill:.3, layer:"Multi", net:"B"},
    track("m", [[-2, 5], [6, 5], [6, 6], [7, 6], [7, 5], [18, 5]], "B", {groupId:"meander:1"}));
  for (const mode of ["push", "hug"]) {
    const pv = R.slideSession(board, defs, {id:"t", seg:2, mode}).move([0, 2.6]);
    assert.ok(pv.held && !pv.shoved.includes("m"), mode + " " + pv.statusText);
  }
});

test("no slid segment is shorter than the minimum piece: it vanishes first", () => {
  const board = boardWith(track("t", bump()));
  for (const mode of ["walkaround", "push", "ignore"]) {
    const plan = R.slideSession(board, defs, {id:"t", seg:2, mode}).commit({offset:3});
    const t = applied(board, plan).items.find(i => i.id === "t").points;
    for (let i = 1; i < t.length; i++) assert.ok(Math.hypot(t[i][0] - t[i - 1][0], t[i][1] - t[i - 1][1]) >= 0.01 - 1e-9, mode + " " + JSON.stringify(t));
    assert.equal(plan.blocker, "the segment would vanish");
  }
});

// Every segment of every copper track of the demo board, both ways, in walkaround and push: the nets stay
// connected and no clearance error appears (DRC: the demo has rotated parts the simple audit does not model).
test("demo board sweep: every segment slides without changing connectivity or adding clearance errors", () => {
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb");
  const lib = new Map([...(project.library || []), ...WaffleParts.catalogue].map(p => [p.id, p]));
  const aw = b => WaffleConnectivity.inspectFull(b, lib).airwires.length;
  const bad = b => WaffleRules.drc(b, lib, b.rules || undefined).violations.filter(v => ["clearance", "short"].includes(v.type)).length;
  const aw0 = aw(board), bad0 = bad(board), before = JSON.stringify(board);
  let runs = 0;
  for (const t of board.items.filter(i => i.kind === "track" && WaffleLayers.index(i.layer) >= 0)) for (let k = 0; k + 1 < t.points.length; k++) for (const mode of ["walkaround", "push"]) for (const d of [0, 0.2, -0.2]) {
    const s = R.slideSession(board, lib, {id:t.id, seg:k, mode});
    if (s.refused) continue;
    const plan = s.commit({offset:d}), after = clone(board);
    assert.notEqual(plan.status, "refused", t.id + " " + k + " " + plan.message);
    R.apply(after, plan); R.invalidate(board); runs++;
    assert.equal(aw(after), aw0, t.id + " seg " + k + " " + mode + " " + d + " keeps the nets connected");
    assert.ok(bad(after) <= bad0, t.id + " seg " + k + " " + mode + " " + d + " adds no clearance error");
  }
  assert.ok(runs > 300, "runs " + runs); console.log("     demo sweep runs " + runs + ", airwires " + aw0 + ", clearance errors " + bad0);
  assert.equal(JSON.stringify(board), before);
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("ok   " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n" + (e.stack || e)); }
}
if (failed) { console.log(failed + " failed"); process.exit(1); }
console.log("SHIM-OK route-slide");
