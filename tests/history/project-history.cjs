"use strict";
// Shared worker/headless project history summary (project-history-summary.js).
const {ok, eq, neq, deq, throws, match, json, load, loadDiff} = require("../support/history-test.cjs");
loadDiff("board-shape", "waivers", "net-intent", "signals"); load("project-history-summary");
const S = WaffleHistorySummary, A = Waffle;
const old = WaffleParts.example(), fresh = A.clone(old), [sheet, pcb] = fresh.documents; sheet.items[0].value = "Replacement";
for (const [i, x] of [0, 100].entries()) {
  const track = {id: "history-" + i, kind: "track", width: .2, layer: "Top", net: "TEST", points: [[x, 0], [x + 1, 4], [x + 4, 8]]};
  old.documents[1].items.push(A.clone(track)); track.points[1][0] += 2; pcb.items.push(track);
}
const r = S.fromProjects(old, fresh), firstOnly = S.fromProjects(old, fresh, 0), boardRegions = r.regions.filter(x => x.kind === "pcb");
deq([r.counts, firstOnly.regions[0], S.fromProjects(old, fresh, 1).regions[1]], [WaffleDiff.compare(old, fresh).summary.bySeverity, r.regions[0], r.regions[1]]);
match(r.text, /2 tracks rerouted/); match(r.text, /Replacement/);
ok(firstOnly.regions.slice(1).every(x => !("before" in x) && !("after" in x)) && boardRegions.length === 2 &&
  boardRegions.every(t => t.before.changed && t.after.changed && t.before.changed !== t.after.changed) && r.regions.some(x => x.kind === "schematic" && x.before && x.after));
const lib = A.clone(old); lib.library.find(x => x.id === "std-r").footprint.pads[0].w += .5;
ok(S.fromProjects(old, lib).regions.some(x => x.kind === "pcb" && x.before.changed !== x.after.changed)); deq(S.fromProjects(old, old), S.unchanged());
ok(S.fromProjects(null, old).regions.every(x => !x.before && x.after) && S.fromProjects(old, null).regions.every(x => x.before && !x.after));
const report = (hdr, b, a) => JSON.parse(WaffleProjectHistoryReport(json(hdr), b, a)), manifest = {before: "a", after: "b", nativeFolder: true};
deq([report(manifest, json(old), json(fresh)), report({...manifest, same: true}, "", "")], [JSON.parse(A.units.plain(r)), S.unchanged()]);
match(report(manifest, json(old), json(old)).text, /Saved files changed/); throws(() => report(manifest, "{", json(old)));
for (const hdr of [{}, {same: true}, {nativeFolder: "true"}, {nativeFolder: true, sources: true}])
  throws(() => report({before: "a", after: "b", ...hdr}, json(old), json(fresh)), /requires a verified Waffle folder or source EDA revision/);
eq(S.fromTexts, undefined); ok(S.key("a", "b", "1") !== S.key("b", "a", "1") && S.key("a", "b", "1") !== S.key("c", "b", "1") && S.key(null, "b", "1") !== S.key(null, "b", "2"));
{
  const base = A.project("Legend", []), board = base.documents[1];
  const line = {kind: "path", points: [[0, 0], [1, 0]], layer: "Silk", style: "silk", width: .15};
  const legend = {kind: "text", text: ".Designator", x: 1, y: 1, size: 1, layer: "Bottom silk", style: "silk", angle: -90};
  base.library.push({id: "switch", name: "MX", sourceName: "Board.kicad_pcb", footprint: {name: "MX", pads: [], shapes: [line, legend]}});
  for (const n of [1, 2]) board.items.push({kind: "part", id: "sw" + n, def: "switch", ref: "SW" + n, value: "MX", x: 10 * n, y: 0, angle: 0, layer: "Top", link: "switch" + n, pinNets: {}});
  const moved = A.clone(base); moved.library[0].footprint.shapes.reverse();
  ok(WaffleDiff.compare(base, moved).summary.total === 0 && WaffleDiff.compare(base, moved, {ignoreOrder: false}).summary.total > 0);
  const variant = A.clone(moved.library[0]); variant.id = "angled"; variant.footprint.shapes.find(s => s.kind === "text").angle = 90;
  moved.library.push(variant); moved.documents[1].items[0].def = variant.id;
  for (const [b, a] of [[base, moved], [moved, base]]) {
    const res = S.fromProjects(b, a); deq(res.counts, {electrical: 0, mechanical: 0, cosmetic: 1}); match(res.text, /SW1 footprint graphics changed/);
    ok(res.regions[0].before.changed && res.regions[0].after.changed && res.regions[0].before.changed !== res.regions[0].after.changed);
  }
}
for (const dup of [false, true]) {
  const before = A.project("Imported route", []), d = before.documents[1]; d.sourceName = "Imported.kicad_pcb";
  ["a", "b"].forEach((id, i) => d.items.push({id, kind: "track", layer: "Top", width: .25, net: "SIGNAL", points: [[i, 0], [i, 2]], kicadSourceId: dup ? "1a2b" : "abcdef0" + i}));
  const after = A.clone(before); after.documents[1].items.forEach((i, k) => { i.id = "new" + k; i.points = i.points.map(([x, y]) => [x + 45, y]); i.net = "CHANGED"; });
  const c = WaffleDiff.compare(before, after).changes, cnt = k => c.filter(x => x.kind === k).length;
  deq([cnt("track.moved"), cnt("track.added"), cnt("track.removed"), cnt("track.net")], dup ? [0, 2, 2, 0] : [2, 0, 0, 2]);
}
{
  const base = A.project("Body outlines", []), B = WaffleBoardShape;
  const body = {type: "extruded", sourceRecord: "componentbodies6/data#1", ownerSide: "Top", side: "Top",
    rings: [[[40, 10], [50, 10], [50, 16], [40, 16]], [[42, 11], [44, 11], [44, 13], [42, 13]]]};
  for (const placed of [false, true]) {
    const a = A.clone(base), d = a.documents[1];
    if (placed) { a.library.push({id: "pkg", name: "Small", footprint: {name: "Small", pads: [], shapes: []}});
      d.items.push({id: "u1", ref: "U1", kind: "part", def: "pkg", x: 15, y: 5, angle: 90, layer: "Bottom", bodies3d: [A.clone(body)]}); }
    else d.bodies3d = [A.clone(body)];
    const b = A.clone(a); (placed ? b.documents[1].items[0] : b.documents[1]).bodies3d[0].rings[1][1][0] += 3;
    const res = S.fromProjects(a, b), tile = res.regions.find(v => v.kind === "pcb"); ok(res.total === 1 && /3D body changed/.test(res.text));
    deq([tile.before.changed.split("M").length - 1, tile.after.changed.split("M").length - 1], [2, 2]); neq(tile.before.changed, tile.after.changed);
  }
  const a = A.clone(base), d = a.documents[1]; d.outline = [[0, 0], [80, 0], [80, 40], [0, 40]]; d.boardShape = B.fromPolygon(d.outline);
  const b = A.clone(a); b.documents[1].boardShape.cutouts.push(B.fromPolygon([[20, 10], [30, 10], [30, 20], [20, 20]]).contour);
  const tile = S.fromProjects(a, b).regions.find(v => v.kind === "pcb"); deq([tile.before.changed.split("M").length - 1, tile.after.changed.split("M").length - 1], [1, 2]);
}
const a2 = A.clone(old), b2 = A.clone(a2); b2.documents[0].notes = ["Revised drawing instructions"]; b2.documents[1].items.find(i => i.kind === "track").width += .2;
const res2 = S.fromProjects(a2, b2);
ok(/notes/.test(res2.text) && !res2.regions.some(g => g.kind === "schematic") && res2.regions[0].kind === "pcb" && res2.regions[0].before.changed && res2.regions[0].after.changed);
console.log("PASS project history summary");
