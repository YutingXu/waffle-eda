"use strict";
const {ok, eq, deq, match, load, revRow} = require("../support/history-test.cjs"), {loadDOM} = require("../integration/integration.cjs");
load("model", "parts", "pcb-appearance", "revision-review", "revision-geometry");
require("../support/async-suite.cjs")(async () => {
  globalThis.document = (await loadDOM()).parseHTML("<html><body></body></html>").document;
  const baseline = WaffleParts.example(), current = Waffle.clone(baseline), [sheet, board] = current.documents, byK = (d, k) => d.items.find(i => i.kind === k);
  const track = byK(board, "track"), wire = byK(sheet, "wire"), via = byK(board, "via"), pad = byK(board, "pad");
  const part = board.items.find(i => i.ref === "U1"), sym = sheet.items.find(i => i.ref === "R1");
  const oldTrack = byK(baseline.documents[1], "track"), oldWire = byK(baseline.documents[0], "wire");
  track.width = .95; track.points[0] = [-3.1, 5.2]; wire.points[0][0] += 2; via.drill = .69; pad.net = "UNCHANGED_GEOMETRY"; part.x = -7; part.angle = 90; sym.angle += 90;
  const defs = current.library.find(d => d.id === part.def); defs.footprint.pads[0].w += .1;
  const removed = board.items.find(i => i.ref === "J1"); board.items = board.items.filter(i => i !== removed);
  const added = {id: "new-flat", kind: "wire", points: [[50, 50], [50, 50]]}; sheet.items.push(added);
  const report = WaffleRevisionReview.compare(baseline, current);
  const preview = id => { const row = revRow(report, id); ok(row, id); return WaffleRevisionGeometry.preview(report, row); };
  const group = (fig, side) => fig.querySelector('g[data-revision="' + side + '"]'), svg = fig => fig.querySelector('svg[role="img"]');
  const view = fig => svg(fig).getAttribute("viewBox").split(" ").map(Number), band = (fig, side) => group(fig, side).querySelector("polyline");
  const trace = preview(track.id), [x, y, w, h] = view(trace);
  deq([+band(trace, "After").getAttribute("stroke-width"), +band(trace, "Before").getAttribute("stroke-width"),
    band(trace, "Before").getAttribute("points"), !band(trace, "After").hasAttribute("stroke-dasharray")],
    [.95, oldTrack.width, oldTrack.points.map(p => p.map(n => +n.toFixed(9)).join(",")).join(" "), true]);
  ok(group(trace, "Before").querySelector("polyline[stroke-dasharray]") && svg(trace).getAttribute("aria-label").includes("Before and after"));
  for (const [px, py] of [...track.points, ...oldTrack.points]) ok(x < px && px < x + w && y < py && py < y + h);
  deq([+band(preview(wire.id), "Before").getAttribute("stroke-width"), +group(preview(via.id), "After").querySelectorAll("ellipse")[1].getAttribute("rx"), preview(pad.id)],
    [oldWire.width || .22, via.drill / 2, null]);
  const fp = preview(part.id), firstPad = group(fp, "After").querySelector("rect"), padDef = defs.footprint.pads[0], at = Waffle.world([padDef.x, padDef.y], part);
  match(fp.textContent, /Component outlines/);
  ok(firstPad && Math.abs(+firstPad.getAttribute("x") + padDef.w / 2 - at[0]) < 1e-8 && Math.abs(+firstPad.getAttribute("y") + padDef.h / 2 - at[1]) < 1e-8);
  match(firstPad.getAttribute("transform"), /^rotate\(90 /); ok(group(preview(sym.id), "After").querySelectorAll("polyline").length > 0);
  const library = preview(defs.id), deletion = preview(removed.id), addition = preview(added.id);
  eq(library.querySelectorAll('svg[role="img"]').length, 1); match(svg(library).getAttribute("aria-label"), /Footprint outline/);
  ok(group(deletion, "Before") && !group(deletion, "After") && !group(addition, "Before") && group(addition, "After") &&
    view(addition).every(Number.isFinite) && view(addition)[2] > 0 && view(addition)[3] > 0);
  const reversed = Waffle.clone(baseline); reversed.documents[1].items.find(i => i.id === oldTrack.id).points.reverse();
  const revReport = WaffleRevisionReview.compare(baseline, reversed); eq(WaffleRevisionGeometry.preview(revReport, revReport.rows[0]), null);
  const outer = [[0, 0], [10, 0], [10, 10], [0, 10]], contour = pts => pts.map((a, i) => ({kind: "line", a, b: pts[(i + 1) % pts.length]}));
  const film = Waffle.clone(baseline); film.documents[1].items.push({kind: "graphic", id: "foil", layer: "Top", fill: true, points: outer,
    regionShape: {version: 1, contour: contour(outer), cutouts: [], sig: WaffleBoardShape.signature(outer)}});
  const drilled = Waffle.clone(film); drilled.documents[1].items.at(-1).regionShape.cutouts = [contour([[2, 2], [2, 3], [3, 3], [3, 2]])];
  const diff = WaffleRevisionReview.compare(film, drilled), overlay = WaffleRevisionGeometry.preview(diff, revRow(diff, "foil"));
  const cut = group(overlay, "After").querySelector('path[fill-rule="evenodd"]');
  ok(overlay && cut && cut.getAttribute("d").split("M").length - 1 === 2 && cut.getAttribute("d").includes("2,3"));
  console.log("PASS revision geometry overlays");
});
