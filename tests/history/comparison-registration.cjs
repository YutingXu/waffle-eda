"use strict";
const {ok, eq, deq, match, load} = require("../support/history-test.cjs");
load("model", "sch-objects", "hierarchy", "multichannel", "component-match", "board-shape", "diff", "project-history-summary");
const A = Waffle, D = WaffleDiff, B = WaffleBoardShape, base = A.project("Assembly", []), board = base.documents[1];
const shape = {kind: "path", style: "silk", layer: "Silk", width: .1, points: [[0, 0], [1, 0]]};
base.library = [{id: "pkg", name: "Package", footprint: {name: "Package", pads: [], shapes: [shape]}}]; board.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
board.items = [...[[2, 3], [20, 3], [30, 15], [5, 20]].map(([x, y], i) =>
  ({kind: "part", id: "p" + i, ref: "R" + i, def: "pkg", value: "100", x, y, angle: 0, layer: "Top", pinNets: {}, link: "link" + i})),
  {kind: "track", id: "trace", points: [[1, 1], [9, 1]], width: .2, net: "DATA", layer: "Top"},
  {kind: "via", id: "via", x: 8, y: 1, diameter: .6, drill: .2, net: "DATA", layer: "Multi"}];
const shift = (p, dx, dy) => {
  const c = A.clone(p), d = c.documents[1], pt = ([x, y]) => [x + dx, y + dy]; d.outline = d.outline.map(pt);
  for (const i of d.items) if (i.points) i.points = i.points.map(pt); else { i.x += dx; i.y += dy; } return c;
};
const moved = shift(base, 50, -10), res = D.compare(base, moved), mv = res.changes[0];
deq([res.changes.map(c => c.kind), [mv.translation.dx, mv.translation.dy, mv.translation.objects, mv.translation.anchors], res.byObject.trace,
  D.toJSON(res, {limit: 1}).changes[0].translation.objects], [["board.translated"], [50, -10, 6, 4], [0], 6]);
match(WaffleHistorySummary.fromProjects(base, moved).text, /Board translated/);
deq([D.compare(moved, base).changes[0].translation.dx, D.compare(base, moved, {groupBoardMoves: false}).summary.byKind["part.moved"]], [-50, 4]);
const changed = A.clone(moved), d = changed.documents[1]; d.items[0].value = "200"; d.items[3].x += 1; d.items[4].width = .35; d.items[5].net = "RETURN";
const delta = D.compare(base, changed), perPart = delta.changes.find(c => c.kind === "board.translated");
ok(delta.changes.some(c => c.kind === "part.value" && c.target.ref === "R0") && delta.changes.some(c => c.kind === "part.moved" && c.target.ref === "R3" && c.text.includes("relative to the board")) &&
  delta.changes.some(c => c.kind === "track.property" && c.fields.includes("width")) && delta.changes.some(c => c.kind === "via.net"));
deq([delta.summary.byKind, perPart.translation.objects, delta.byObject.p3.includes(delta.changes.indexOf(perPart))], [D.compare(changed, base).summary.byKind, 5, false]);
const within = A.clone(moved); within.documents[1].outline = A.clone(board.outline);
const partial = A.clone(moved); partial.documents[1].items[0].x -= 50; partial.documents[1].items[1].x -= 50;
ok(!D.compare(base, within).summary.byKind["board.translated"] && !D.compare(base, partial).summary.byKind["board.translated"]);
const exact = A.clone(base), eb = exact.documents[1];
eb.boardShape = {version: 1, contour: B.polySegments(eb.outline, true),
  cutouts: [[B.arc([10, 9], 1, 0, 180, true), B.arc([10, 9], 1, 180, 360, true)], B.polySegments([[20, 8], [23, 8], [23, 10], [20, 10]], true)]};
const rearranged = shift(exact, 50, -10), rb = rearranged.documents[1]; rb.boardShape = B.translate(eb.boardShape, 50, -10);
const rings = rb.boardShape.cutouts; rings.reverse(); rings[0] = rings[0].slice(1).concat(rings[0][0]); rings[1] = rings[1].reverse().map(B.reverse);
for (const [a, b] of [[exact, rearranged], [rearranged, exact]]) deq(D.compare(a, b).changes.map(c => c.kind), ["board.translated"]);
rings[1][0].r += .1; ok(D.compare(exact, rearranged).summary.byKind["board.shape"]);
const reordered = A.clone(base), oldS = base.library[0].footprint.shapes, newS = reordered.library[0].footprint.shapes;
const copper = {...shape, layer: "Top", style: "body"}, body = {...shape, layer: undefined, style: "package"}; oldS.push(copper, body); newS.splice(0, newS.length, body, copper, shape);
const session = D.session(base), first = session.compare(reordered);
deq([first.summary.total, first.stats.prepared.before.footprints, session.compare(reordered).stats.prepared.before.footprints], [0, 1, 0]);
newS[1] = {...copper, width: .25}; deq(session.compare(reordered).summary.byKind, D.compare(base, reordered).summary.byKind);
ok(session.compare(reordered).summary.byKind["library.footprint"]);
for (const paint of [{...shape, negative: true}, {...shape, style: "body", layer: "Silk"}, {...shape, fill: true}]) {
  const a = A.clone(base), b = A.clone(base); a.library[0].footprint.shapes = [shape, paint]; b.library[0].footprint.shapes = [paint, shape];
  eq(D.compare(a, b).summary.byKind["library.footprint"], 1);
}
console.log("PASS board registration, frames, exceptions, footprint artwork and caching");
