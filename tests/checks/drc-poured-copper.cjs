"use strict";
// Poured copper against all other copper and limits (app/packages/drc/drc-pours.js): a pour, or copper with no pour
// (an imported region), that touches copper of another net is a Short-Circuit finding, also where copper of no net joins
// nets; areas of poured copper are compared with each other; Board Outline Clearance and keep-outs read poured copper.
// A finding names both nets, the layer and copper that a refill and a saved file leave as it is, so a waiver holds.
// The online check equals the batch, and compares only copper near other copper.
// Run: node tests/checks/drc-poured-copper.cjs
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "nav-common", "spatial", "net-ties", "connectivity", "altium-rules", "component-classes", "net-intent", "signals", "design-query-record", "rules", "project-rules", "drc", "drc-findings", "checks", "drc-online", "drc-view",
  "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves", "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-pours", "z-clearance", "more-rules"]) require(appFile(m + ".js"));
const PP = WafflePolygonPour, C = WafflePCBPours, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const region = (net, box, o = {}) => C.region([rect(...box), ...(o.holes || [])], o.layer || "Top", net, o.polygon ? {polygon: o.polygon} : {});
const track = (id, net, points, layer = "Top") => ({id, kind: "track", net, layer, width: .2, points});
const pour = (id, net, box, o = {}) => PP.make(rect(...box), {id, net, layer: "Top", removeDeadCopper: false, ...o});
// A board of items and stored copper, its rules: Clearance .2, Short-Circuit not allowed, and those given.
function board(items, pours = [], more = [], {defs = [], ...fields} = {}) {
  const p = Waffle.project("Poured copper"), d = p.documents.find(d => d.kind === "pcb"), book = R.create();
  book.list = book.list.filter(r => ["clearance", "short"].includes(r.type));
  book.list.find(r => r.type === "clearance").gap = .2;
  for (const [type, set] of more) book.list.push({id: type, name: type, type, enabled: true, scope: {languageVersion: 1, source: "object"}, ...set});
  p.library.push(...defs);
  Object.assign(d, {outline: rect(0, 0, 40, 30), items, pcbDrawing: {annotations: {}, pours}}, fields);
  WaffleSignals.attach(p);
  R.store(d, p, book);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const setRule = (b, type, set) => { const now = R.effective(b.d, b.p); R.store(b.d, b.p, {...now, list: now.list.map(r => r.type === type ? {...r, ...set} : r)}); };
const book = b => R.stored(b.d, b.p);
const batch = (b, o) => WaffleDRC.batch(b.d, b.defs, book(b), {project: b.p, ...o}).violations;
const poured = (b, o) => batch(b, o).filter(v => v.poured);
const fill = b => { PP.apply(b.d, b.defs, {project: b.p, reuse: false}); return b; };
const says = v => `${v.type} ${v.id} ${v.otherId ?? null} ${v.subject?.nets.join("+")} ${v.layer}`;
// The board with cutouts, each a ring.
const cutouts = (b, ...rings) => { const S = WaffleBoardShape; S.apply(b.d, {...S.rect({x: 0, y: 30, width: 40, height: 30}), cutouts: rings.map(r => r.map((q, k) => S.line(q, r[(k + 1) % r.length])))}); return b; };
const edge = gap => ["boardOutlineClearance", {gap}];

test("copper of another net in a pour or in an imported region is a short, one finding for each piece of copper", () => {
  const b = board([track("t", "B", [[2, 5], [30, 5]]), pour("gnd", "GND", [20, 2, 28, 8])],
    [region("A", [4, 4, 8, 6]), region("A", [10, 4, 14, 6]), region("GND", [20, 2, 28, 8], {polygon: "gnd"}), region("A", [32, 4, 36, 6])]);
  assert.deepEqual(poured(b).filter(v => v.type === "short").map(says), ["short null t A+B Top", "short null t A+B Top", "short gnd t B+GND Top"]);
  assert.deepEqual(poured(b).filter(v => v.type === "pourClearance").map(says), ["pourClearance null t A+B Top", "pourClearance null t A+B Top", "pourClearance gnd t B+GND Top"]);
  const keys = poured(b).map(v => WaffleDRCFindings.fromDRC(v, b.d.id).key);
  assert.equal(new Set(keys).size, keys.length, "each has a key of its own");
  setRule(b, "short", {allowed: true});
  assert.deepEqual(poured(b).map(v => v.type), Array(3).fill("pourClearance"), "allowed by the Short-Circuit rule");
});

test("a stroke of an imported hatched pour shorts as a track does: the pour check does not see it", () => {
  const stroke = (id, net, points) => ({...track(id, net, points), sourcePour: "hatch"}), hatch = net => pour("hatch", net, [2, 2, 38, 10]);
  const shorts = b => batch(b).filter(v => v.type === "short").map(v => v.subject.nets.join("+"));
  assert.deepEqual(shorts(board([hatch("GND"), stroke("h", "GND", [[5, 5], [15, 5]]), track("t", "B", [[10, 1], [10, 9]])])), ["B+GND"]);
  assert.deepEqual(shorts(board([hatch(""), stroke("h", "", [[5, 5], [15, 5]]), track("t", "B", [[7, 1], [7, 9]]), track("u", "GND", [[13, 1], [13, 9]])])), ["B+GND"], "a stroke of no net that joins two");
});

test("two pours of different nets are compared: apart, too near, overlapping and one inside the other", () => {
  const two = (box, net = "B", more) => board([pour("a", "A", [2, 2, 12, 12]), pour("b", net, box)], [region("A", [2, 2, 12, 12], {polygon: "a", ...more}), region(net, box, {polygon: "b"})]);
  const seen = b => poured(b).map(v => says(v) + (v.actual == null ? "" : " " + +v.actual.toFixed(6)));
  assert.deepEqual(seen(two([12.2, 2, 20, 12])), []);
  assert.deepEqual(seen(two([12.1, 2, 20, 12])), ["pourClearance a b A+B Top 0.1"]);
  const both = ["pourClearance a b A+B Top 0", "short a b A+B Top"];
  assert.deepEqual(seen(two([10, 5, 20, 8])), both, "overlapping");
  assert.deepEqual(seen(two([5, 5, 6, 6])), both, "inside");
  assert.deepEqual(seen(two([1, 1, 20, 20])), both, "around");
  assert.deepEqual(seen(two([5, 5, 6, 6], "B", {holes: [rect(4.7, 4.7, 6.3, 6.3)]})), [], "in an opening");
  assert.deepEqual(seen(two([5, 5, 6, 6], "B", {holes: [rect(4.9, 4.9, 6.1, 6.1)]})), ["pourClearance a b A+B Top 0.1"], "in an opening too small");
  assert.deepEqual(seen(two([10, 5, 20, 8], "A")), [], "one net");
  const other = two([10, 5, 20, 8]);
  other.d.pcbDrawing.pours[1].layer = other.d.items[1].layer = "Bottom";
  assert.deepEqual(seen(other), [], "two layers");
  const shelved = two([10, 5, 20, 8]);
  shelved.d.items[1].shelved = true;
  assert.deepEqual(seen(shelved), [], "a shelved pour has no copper");
});

test("on a board from an Altium file two pours, and a pour and the edge, may miss their distance by 50 nm", () => {
  const seen = (miss, fields) => poured(board([pour("a", "A", [.3 - miss, 2, 12, 12]), pour("b", "B", [12.2 - miss, 2, 20, 12])],
    [region("A", [.3 - miss, 2, 12, 12], {polygon: "a"}), region("B", [12.2 - miss, 2, 20, 12], {polygon: "b"})], [edge(.3)], fields)).map(v => v.type).sort();
  const both = ["boardOutlineClearance", "pourClearance"], altium = {sourceArcVersion: 1};
  assert.deepEqual([seen(0), seen(0, altium), seen(4e-5, altium)], [[], [], []]);
  assert.deepEqual([seen(4e-5), seen(8e-5, altium)], [both, both]);
  assert.deepEqual(seen(.2, altium), [...both, "short"], "copper that touches");
});

test("copper of no net that joins nets is one short that names them all, also through more copper of no net", () => {
  const tracks = [track("a", "A", [[5, 1], [5, 5]]), track("b", "B", [[10, 1], [10, 5]]), track("c", "C", [[25, 1], [25, 5]])];
  const joined = [region("", [4, 4, 16, 6]), region("", [15, 5, 30, 8])];
  const shorts = poured(board(tracks, joined)).filter(v => v.type === "short");
  assert.deepEqual(shorts.map(says), ["short null a A+B+C Top"]);
  assert.equal(shorts[0].subject.bridge, true);
  assert.deepEqual(poured(board(tracks, [joined[0]])).filter(v => v.type === "short").map(says), ["short null a A+B Top"]);
  assert.deepEqual(poured(board(tracks.slice(0, 1), joined)).filter(v => v.type === "short"), [], "one net is no short");
  assert.deepEqual(poured(board([], [region("", [4, 4, 16, 6]), region("A", [2, 4, 5, 6]), region("B", [15, 4, 18, 6])])).filter(v => v.type === "short").map(says), ["short null null A+B Top"], "of regions alone");
  // A pad of no net joins the copper of its layers by its barrel; the lands of an unplated hole are apart.
  const pad = plated => poured(board([{id: "h", kind: "pad", number: "1", net: "", x: 10, y: 10, w: 3, h: 3, shape: "round", layer: "Multi", drill: 1, plated}],
    [region("A", [11.2, 8, 20, 12]), region("B", [11.2, 8, 20, 12], {layer: "Bottom"})])).filter(v => v.type === "short").map(says);
  assert.deepEqual([pad(true), pad(false)], [["short h h A+B Top"], []]);
});

test("a run of no net is followed through tracks, vias and pads of no net, and reported once with what connectivity reports", () => {
  const via = (id, x, y, net = "") => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"}), a = track("a", "A", [[2, 2], [5, 2]]);
  const all = b => batch(b).filter(v => v.type === "short"), shorts = b => all(b).map(v => (v.poured ? "poured " : "") + says(v).replace(/ (Top|Bottom|undefined)$/, ""));
  const far = (net, layer) => region(net, [7, 1, 12, 3], {layer}), n = track("n", "", [[8, 2], [14, 2]]), b = track("b", "B", [[17, 2], [22, 2]]), under = track("b", "B", [[10, 2], [22, 2]], "Bottom");
  assert.deepEqual(shorts(board([a, n, b], [region("", [4, 1, 9, 3]), region("", [13, 1, 18, 3])])), ["poured short null a A+B"], "by a track");
  assert.deepEqual(shorts(board([a, via("v", 8, 2), under], [region("", [4, 1, 9, 3]), far("", "Bottom")])), ["poured short null a A+B"], "by a via");
  assert.deepEqual(shorts(board([via("v", 8, 2), under], [region("A", [4, 1, 9, 3]), far("", "Bottom")])).length, 1, "from a region of a net");
  assert.deepEqual(shorts(board([track("n", "", [[4, 2], [10, 2]]), track("b", "B", [[9, 1], [9, 5]])], [region("A", [1, 1, 5, 3])])), ["poured short n n A+B"], "a region and a track on one track");
  assert.deepEqual(shorts(board([track("n", "", [[4, 2], [10, 2]]), track("m", "", [[10, 2], [10, 9]]), track("b", "B", [[9, 9], [14, 9]])], [region("A", [1, 1, 5, 3])])), ["poured short n n A+B"], "through a second track");
  assert.deepEqual(shorts(board([track("n", "", [[4, 2], [10, 2]]), track("b", "B", [[9, 1], [9, 5]], "Bottom")], [region("A", [1, 1, 5, 3])])), [], "another layer");
  // An unplated hole's lands are apart, whichever object reaches them.
  const hole = plated => shorts(board([{id: "h", kind: "pad", number: "1", net: "", x: 10, y: 10, w: 3, h: 3, shape: "round", layer: "Multi", drill: 1, plated}, track("n", "", [[11.2, 10], [16, 10]]), track("b", "B", [[11.2, 10], [16, 10]], "Bottom")], [region("A", [15, 9, 20, 11])]));
  assert.deepEqual([hole(true), hole(false)], [["poured short n n A+B"], []]);
  // What the board's objects join themselves is one finding, connectivity's; a net that only the copper adds is another.
  const tracks = [track("a", "A", [[2, 5], [5, 5]]), track("c", "C", [[5, 5], [8, 5]], "Bottom"), via("v", 5, 5)];
  const same = [region("A", [1, 4, 5.1, 6]), region("C", [4.9, 4, 9, 6], {layer: "Bottom"})];
  assert.deepEqual(shorts(board(tracks, same)), ["short v v A+C"]);
  assert.deepEqual(shorts(board(tracks, [...same, region("D", [5, 5, 9, 9])])).filter(x => /v v/.test(x)), ["short v v A+C", "poured short v v A+C+D"]);
  const b0 = board([a, n, b], [region("", [4, 1, 9, 3]), region("", [13, 1, 18, 3])]);
  setRule(b0, "short", {allowed: true});
  assert.deepEqual(shorts(b0), []);
  assert.deepEqual(all(board([a, track("b", "B", [[8, 2], [14, 2]])], [region("", [4, 1, 9, 3])])).map(v => v.title), ["Poured copper (Top) (no net)"]);
});

test("copper in one box is told apart by its outline", () => {
  const upper = [[4, 1], [9, 1], [4, 6]], lower = [[9, 1], [9, 6], [4, 6]], half = (net, ring) => C.region([ring], "Top", net, {});
  const ends = [track("a", "A", [[2, 2], [4.5, 2]]), track("b", "B", [[8.5, 5], [12, 5]])];
  assert.deepEqual(poured(board(ends, [half("", upper), half("", lower)])).filter(v => v.type === "short").map(says), ["short null a A+B Top"]);
  const b = board([track("b", "B", [[4.5, 5], [8.8, 5]])], [half("A", upper), half("A", lower)]), found = poured(b);
  assert.deepEqual(found.map(says), ["pourClearance null b A+B Top", "pourClearance null b A+B Top", "short null b A+B Top", "short null b A+B Top"]);
  assert.equal(new Set(found.map(v => WaffleDRCFindings.fromDRC(v, b.d.id).key)).size, 4);
});

test("a split plane keeps the clearance of the plane filled last, as its fill does", () => {
  const plane = (id, net, box, clearance, pourIndex) => pour(id, net, box, {layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1"}, clearance, pourIndex});
  const split = (first, last) => board([plane("a", "A", [1, 1, 20, 29], first, 0), plane("b", "B", [20, 1, 39, 29], last, 1)]);
  for (const [first, last] of [[.15, .15], [.3, .15], [.15, .3]]) {
    const b = fill(split(first, last)), found = () => poured(b).map(v => [v.type, v.what, v.required].join(" "));
    assert.equal(b.d.pcbDrawing.pours.length, 2);
    assert.deepEqual(found(), [], first + " and " + last);
    b.d.pcbDrawing.pours = [b.d.pcbDrawing.pours[0], region("B", [20.1, 1, 39, 29], {layer: "Inner 1", polygon: "b"})];
    assert.deepEqual(found(), ["pourClearance Plane clearance " + last]);
  }
});

test("poured copper keeps Board Outline Clearance to the outline and to a board cutout, and none is off the board", () => {
  const b = board([pour("p", "GND", [1, 5, 10, 15])], [region("GND", [.3, 5, 10, 15], {polygon: "p"}), region("A", [20, 20, 25, 29.4]), region("A", [38, 5, 44, 8]), region("A", [50, 5, 54, 8])], [edge(.5)]);
  const found = () => poured(b).map(v => says(v) + (v.actual == null ? "" : " " + +v.actual.toFixed(6)));
  assert.deepEqual(found(), ["boardOutlineClearance p null GND Top 0.3", "boardOutlineClearance null null A Top 0", "boardOutlineClearance null null A Top 0"]);
  cutouts(b, rect(26, 24, 29, 27));
  assert.equal(found().length, 3, "a cutout far enough away");
  cutouts(b, rect(26, 24, 29, 27), rect(18, 22, 19.9, 24));
  assert.equal(found().length, 4, "the cutout beside the copper");
  assert.ok(found().includes("boardOutlineClearance null null A Top 0.1"), found().join("; "));
  // An internal plane imported with a pullback of its own keeps that.
  const plane = pullback => poured(board([pour("p", "GND", [1, 5, 10, 15], {layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1"}, boardClearance: pullback})], [region("GND", [.3, 5, 10, 15], {polygon: "p", layer: "Inner 1"})], [edge(.5)])).length;
  assert.deepEqual([plane(.3), plane(.4), plane(undefined)], [0, 1, 1]);
  // The sides an arc is read by lie a little inside it: a fill that keeps the rule to the arc itself is no finding.
  const round = r => {
    const b = board([], [C.region([Array.from({length: 720}, (_, k) => [20 + r * Math.cos(k * Math.PI / 360), 15 + r * Math.sin(k * Math.PI / 360)])], "Top", "A", {})], [edge(.5)]), S = WaffleBoardShape;
    S.apply(b.d, {version: 1, contour: [S.arc([20, 15], 10, 0, 180, true), S.arc([20, 15], 10, 180, 360, true)], cutouts: []});
    return poured(b).length;
  };
  assert.deepEqual([round(9.5), round(9.48), round(9.51)], [0, 0, 1]);
});

test("a keep-out finds the poured copper of its layers, a pour's and an imported region's", () => {
  const keep = (id, layer, box) => ({id, kind: "graphic", layer, net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(...box)});
  const b = board([pour("p", "GND", [2, 2, 12, 12]), keep("top", "Top", [4, 4, 5, 5]), keep("all", "Keepout", [22, 4, 23, 5])],
    [region("GND", [2, 2, 12, 12], {polygon: "p"}), region("GND", [2, 2, 12, 12], {layer: "Bottom"}), region("A", [20, 2, 30, 12]), region("", [20, 2, 30, 12], {layer: "Bottom"})]);
  assert.deepEqual(poured(b).map(v => [v.what, says(v)].join(": ")), ["Keep-out: clearance p top GND Top", "Keep-out: clearance null all A Top", "Keep-out: clearance null all  Bottom"]);
  b.d.items[1].layer = "Bottom";
  assert.deepEqual(poured(b).map(says).slice(0, 1), ["clearance null top GND Bottom"]);
  b.d.items[2].keepoutRestrictions = Waffle.keepoutBits.via;
  assert.equal(poured(b).length, 1, "a keep-out for vias alone");
});

test("a pour's own clearance below the rule is a finding, a least clearance (a KiCad zone's) is not: it only raises the rule's", () => {
  const b = mode => fill(board([pour("p", "GND", [2, 2, 18, 12], {clearance: .1, ...mode}), track("t", "B", [[4, 6], [10, 6]])]));
  assert.deepEqual(poured(b()).map(v => v.what), ["Polygon clearance", "Pour clearance"]);
  assert.deepEqual(poured(b({clearanceMode: "minimum"})), []);
});

test("a waiver holds after a repour, on a pour and on copper with none, and covers no other copper", () => {
  const b = fill(board([pour("p", "GND", [2, 2, 18, 12], {clearance: .1}), track("t", "B", [[4, 6], [10, 6]])], [region("A", [25, 5, 30, 8]), region("A", [25, 10, 30, 13])]));
  b.d.pcbDrawing.pours = [...b.d.pcbDrawing.pours, ...[[25, 5, 30, 8], [25, 10, 30, 13]].map(box => region("A", box))].filter((r, k, list) => r.polygon || list.findIndex(x => String(x.bounds) === String(r.bounds)) === k);
  b.d.items.push(track("u", "B", [[27, 4], [27, 14]]));
  const at = (id, type) => poured(b).filter(v => v.id === id && v.type === type);
  const [near] = at("p", "pourClearance").filter(v => v.otherId === "t"), [first, second] = at(null, "short");
  assert.ok(near && first && second);
  for (const v of [near, first]) WaffleDRCWaivers.add(b.d, v);
  const split = () => WaffleDRCWaivers.split(b.d, poured(b));
  assert.deepEqual(split().waived.map(x => says(x.violation)), [near, first].map(says));
  // A move of the pour's far end and a refill: new regions, new positions.
  b.d.items[0].points = rect(2, 2, 16, 13);
  const loose = b.d.pcbDrawing.pours.filter(r => !r.polygon);
  fill(b);
  b.d.pcbDrawing.pours = b.d.pcbDrawing.pours.filter(r => r.polygon).concat(JSON.parse(JSON.stringify(loose)));
  assert.deepEqual(split().waived.map(x => says(x.violation)), [near, first].map(says));
  assert.ok(split().active.some(v => v.copper === second.copper && v.type === "short"), "the other region's short is not waived");
  const all = poured(b), kept = WaffleWaivers.match(b.p, all.map(v => WaffleDRCFindings.fromDRC(v, b.d.id)));
  assert.equal(kept.active.length + kept.waived.length, all.length);
});

test("a waiver made before such copper was named still covers it, and not a pair of regions", () => {
  const b = board([track("t", "B", [[2, 5], [30, 5]]), pour("p", "GND", [2, 10, 8, 14], {clearance: .1})], [region("A", [4, 5.2, 8, 8]), region("GND", [2, 10, 8, 14], {polygon: "p"}), region("A", [8.1, 10, 12, 14])]);
  const old = v => { const {copper, regions, ...rest} = v; return rest; }, is = what => poured(b).find(what);
  WaffleDRCWaivers.add(b.d, old(is(v => v.otherId === "t")));
  WaffleDRCWaivers.add(b.d, is(v => v.what === "Polygon clearance"));
  const waived = list => list.map(x => says(x.violation || x.raw || x)).sort(), rows = poured(b).map(v => WaffleDRCFindings.fromDRC(v, b.d.id));
  assert.deepEqual(waived(WaffleDRCWaivers.split(b.d, poured(b)).waived), ["pourClearance null t A+B Top", "pourClearance p null GND Top"]);
  assert.deepEqual(WaffleDRCWaivers.split(b.d, poured(b)).active.map(v => v.regions), [true]);
  assert.equal(WaffleWaivers.match(b.p, rows).waived.length, 2);
});

test("a waiver covers one pad of a part beside poured copper, its land or its hole, and an earlier one all of them", () => {
  const def = {id: "two", name: "Two", pins: [], footprint: {pads: [0, 4].map((x, k) => ({number: String(k + 1), x, y: 0, w: 1, h: 1, shape: "rect", drill: .8, plated: true, layer: "Multi"})), shapes: []}};
  const part = {id: "u", kind: "part", def: "two", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}};
  for (const polygon of ["p", undefined]) {
    const keys = new Set();
    // Copper near both lands, then far enough from them but too near for the rule's hole cell.
    for (const [y, what] of [[10.6, "Pour clearance"], [10.75, "Hole clearance"]]) {
      const box = [5, y, 20, 14], b = board([part, ...(polygon ? [pour("p", "GND", box)] : [])], [region("GND", box, {polygon})], [], {defs: [def]});
      setRule(b, "clearance", {objects: {[R.clearanceKey("poly", "hole")]: .5}});
      const list = poured(b), nets = v => v.what + " " + v.subject.nets.join("+");
      assert.deepEqual(list.map(nets), [what + " A+GND", what + " B+GND"]);
      for (const v of list) keys.add(WaffleDRCFindings.fromDRC(v, b.d.id).key);
      const left = (v, was) => { b.d.drcWaivers = []; WaffleDRCWaivers.add(b.d, {...v, ...was}); return WaffleDRCWaivers.split(b.d, poured(b)).active; };
      const [first, second] = list;
      assert.deepEqual(left(first).map(nets), [nets(second)], "the other pad is not waived");
      assert.deepEqual(left(first, {within: undefined, copper: undefined}), [], "a waiver from before pads were told apart");
      if (!polygon) assert.deepEqual(left(first, {copper: undefined}).map(nets), [nets(second)], "one from before such copper was named");
    }
    assert.equal(keys.size, 4, "a pad's land and its hole are two findings");
  }
});

test("copper with no pour keeps its name over saving", () => {
  // Corners on a 0.1 mil grid, each half way between two microns: the file rounds a region's bounds, not its outline.
  const at = n => (2 * n + 1) * 25 * .00254, boxes = Array.from({length: 24}, (_, k) => { const x = 8 + 30 * (k % 6), y = 12 + 40 * (k >> 2); return [at(x), at(y), at(x + 33), at(y + 43)]; });
  const b = board([], boxes.map((box, k) => region("N" + k % 5, box))), names = b => poured(b).map(v => v.type + " " + v.copper).sort();
  const again = require("../support/native-cad.cjs").nativeRoundTrip(b.p), d = again.documents.find(d => d.kind === "pcb");
  assert.notDeepEqual(d.pcbDrawing.pours.map(r => r.bounds), b.d.pcbDrawing.pours.map(r => r.bounds));
  assert.ok(names(b).length > 10);
  assert.deepEqual(names({p: again, d, defs: b.defs}), names(b));
});

test("a finding that only copper with no pour is in can be waived, also after saving, until that copper changes", () => {
  // A: near the edge and near B. The copper of no net joins C and D.
  const b = board([], [region("A", [.1, 2, 6, 8]), region("B", [6.05, 2, 12, 8]), region("", [20, 2, 24, 8]), region("C", [23, 2, 28, 8]), region("D", [18, 2, 21, 8])], [edge(.4)]);
  const kinds = list => list.map(v => v.type + " " + v.subject.nets.join("+")).sort(), found = poured(b);
  const every = ["boardOutlineClearance A", "pourClearance A+B", "pourClearance C", "pourClearance D", "short C+D"];
  assert.deepEqual(kinds(found), every);
  assert.ok(found.every(v => v.id == null && v.otherId == null && WaffleDRCWaivers.canWaive(v)));
  const [first, ...rest] = found, rows = b => poured(b).map(v => WaffleDRCFindings.fromDRC(v, b.d.id));
  WaffleDRCWaivers.add(b.d, first, {note: "intended"});
  assert.deepEqual(WaffleDRCWaivers.split(b.d, poured(b)).waived.map(x => x.violation.copper), [first.copper], "one waiver covers one finding");
  for (const v of rest) WaffleWaivers.waive(b.p, WaffleDRCFindings.fromDRC(v, b.d.id), {});
  const again = require("../support/native-cad.cjs").nativeRoundTrip(b.p), saved = {p: again, d: again.documents.find(d => d.kind === "pcb"), defs: b.defs};
  for (const x of [b, saved]) {
    assert.deepEqual(kinds(WaffleDRCWaivers.split(x.d, poured(x)).waived.map(w => w.violation)), every);
    assert.equal(WaffleWaivers.match(x.p, rows(x)).active.length, 0);
    assert.deepEqual([WaffleRules.reportInput(x.d, {project: x.p}).waived.length, WaffleDRCWaivers.list(x.d, poured(x)).filter(w => w.state === "holds").length], [5, 5]);
  }
  // Nearer the edge than it was waived at, by the board's outline; then other copper in the place of A.
  saved.d.outline = rect(.05, 0, 40, 30);
  assert.deepEqual(kinds(WaffleDRCWaivers.split(saved.d, poured(saved)).active), ["boardOutlineClearance A"]);
  saved.d.outline = rect(0, 0, 40, 30);
  saved.d.pcbDrawing.pours = saved.d.pcbDrawing.pours.map(r => r.net === "A" ? region("A", [.1, 2, 6, 9]) : r);
  assert.deepEqual(kinds(WaffleDRCWaivers.split(saved.d, poured(saved)).active), ["boardOutlineClearance A", "pourClearance A+B"]);
  assert.equal(WaffleDRCWaivers.list(saved.d, poured(saved)).filter(w => w.state === "unused").length, 2);
  // A finding that names neither an object nor such copper has nothing to hold a waiver to.
  const {copper, ...bare} = first;
  assert.throws(() => WaffleDRCWaivers.add(b.d, bare), /names no object/);
});

// A pour, and what was put on it later: a keep-out and a track of another net.
const later = () => {
  const b = fill(board([pour("p", "GND", [2, 2, 12, 12])])), before = Waffle.clone(b.p);
  b.d.items.push({id: "k", kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(4, 4, 5, 5)}, track("t", "B", [[8, 6], [8, 9]]));
  return {...b, before, found: ["clearance p k GND Top", "pourClearance p t B+GND Top", "short p t B+GND Top"]};
};
test("the manufacturing check finds what poured copper breaks, as Manual DRC does", () => {
  const b = later(), {result} = WaffleRules.reportInput(b.d, {project: b.p});
  assert.deepEqual([batch(b).map(says).sort(), result.violations.map(says).sort(), result.total], [b.found, b.found, 3]);
});

test("the release check's progress counts the check of poured copper as its last step", () => {
  const b = later(), steps = [], tell = step => steps.push(step), last = "Poured copper";
  WaffleRules.reportInput(b.d, {project: b.p, tell});
  assert.deepEqual(steps.map(s => s.index), steps.map((_, k) => k));
  assert.ok(steps.length > 2 && steps.every(s => s.total === steps.length), JSON.stringify(steps));
  assert.deepEqual(steps.filter(s => s.label === last), [steps.at(-1)]);
});

test("a component's via is measured by its land on each layer", () => {
  const def = {id: "drop", name: "Via", pins: [], footprint: {shapes: [], pads: [{kind: "via", number: "1", net: "V", x: 0, y: 0, w: 1.6, h: 1.6, diameter: 1.6, shape: "round", drill: .4, layer: "Multi", stackMode: "full", padStack: {Top: {diameter: .8}, "Inner 2": {diameter: 0}}}]}};
  const part = {id: "u", kind: "part", def: "drop", ref: "V1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "V"}}, layers = ["Top", "Inner 1", "Inner 2", "Bottom"], fields = {defs: [def], stackup: WaffleStackup.build(Array(4).fill("Signal"))};
  const seen = b => [batch(b), R.reportInput(b.d, {project: b.p}).result.violations].map(list => list.map(v => [v.type, v.layer, ...(v.actual == null ? [] : [+v.actual.toFixed(3)])]));
  const twice = list => [list, list];
  // The copper round it is cut to the land of its layer, or to the hole.
  const b = fill(board([part, ...layers.map(layer => pour("g " + layer, "G", [2, 2, 18, 18], {layer}))], [], [], fields));
  assert.equal(b.d.pcbDrawing.pours.length, 4);
  assert.deepEqual(seen(b), twice([]));
  // 0.5 mm from its centre: 0.1 mm from the land on Top, 0.3 mm from the hole on Inner 2, on the full land elsewhere.
  const beside = board([part], layers.map(layer => region("G", [10.5, 8, 14, 12], {layer})), [], fields);
  const sorted = seen(beside).map(list => list.map(v => v.join(" ")).sort());
  assert.deepEqual(sorted, twice(["pourClearance Bottom 0", "pourClearance Inner 1 0", "pourClearance Top 0.1", "short Bottom", "short Inner 1"]));
});

test("a component's via with a land no wider than its hole has no annular ring, and copper in the hole is found", () => {
  const every = land => ({Top: land, "Inner 1": land, "Inner 2": land, Bottom: land});
  let more = {};
  const seen = (via, lands, ...regions) => {
    const padStack = Object.fromEntries(Object.entries(typeof lands === "object" ? lands : {"Inner 2": lands}).map(([layer, d]) => [layer, via ? {diameter: d} : {w: d, h: d}]));
    const pad = {number: "1", net: "V", x: 0, y: 0, w: .5, h: .5, shape: "round", drill: .4, layer: "Multi", stackMode: "full", padStack, ...(via ? {kind: "via"} : {}), ...more};
    const part = {id: "u", kind: "part", def: "drop", ref: "V1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "V"}};
    const b = board([part], regions, [["annularRing", {min: .1}]], {defs: [{id: "drop", name: "Via", pins: [], footprint: {shapes: [], pads: [pad]}}], stackup: WaffleStackup.build(Array(4).fill("Signal"))});
    const [manual, release] = [batch(b), R.reportInput(b.d, {project: b.p}).result.violations].map(list => list.map(v => v.type === "short" ? "short" : [v.type, v.what, +v.actual.toFixed(3)].join(" ")).sort());
    assert.deepEqual(manual, release, "the release check finds what Manual DRC does");
    return manual;
  };
  // The ring is that of the smallest land. A layer without a land has none.
  for (const [land, ring] of [[.5, .05], [.45, .025], [.4, 0], [.3, 0], [0, .05]]) assert.deepEqual(seen(true, land), ["annularRing Annular ring " + ring], "a land of " + land);
  const inHole = region("G", [10.1, 8, 14, 12], {layer: "Inner 2"});
  for (const land of [.4, .3]) assert.deepEqual(seen(true, land, inHole), ["annularRing Annular ring 0", "pourClearance Hole clearance 0", "short"], "copper in the hole, a land of " + land);
  // No land is wider than the hole, or there is none at all: the via's own size still asks for a ring.
  for (const land of [.4, .3, 0]) {
    assert.deepEqual(seen(true, every(land)), ["annularRing Annular ring 0"], "every land " + land);
    assert.deepEqual(seen(true, every(land), inHole), ["annularRing Annular ring 0", "pourClearance Hole clearance 0", "short"], "copper in the hole, every land " + land);
  }
  more = {slotLength: .9};
  for (const land of [.4, 0]) assert.deepEqual(seen(true, every(land)), ["annularRing Annular ring 0"], "a slotted hole, every land " + land);
  more = {plated: false};
  assert.deepEqual(seen(true, every(.4)), [], "an unplated hole");
  more = {};
  assert.deepEqual(seen(false, .4), [], "an ordinary pad");
  assert.deepEqual(seen(false, every(.4)), [], "an ordinary pad without a wider land");
});

test("a blind, buried or back-drilled via of a component has copper only on the layers it reaches, as a free via has", () => {
  const layers = ["Top", "Inner 1", "Inner 2", "Bottom"], stackup = WaffleStackup.build(Array(4).fill("Signal"));
  const via = {kind: "via", x: 0, y: 0, diameter: .8, drill: .4, shape: "round", layer: "Multi"};
  const make = (own, fields, items, pours, more = []) => own
    ? board([{id: "v", kind: "part", def: "drop", ref: "V1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "V"}}, ...items], pours, more, {stackup, defs: [{id: "drop", name: "Via", pins: [], footprint: {shapes: [], pads: [{...via, number: "1", w: .8, h: .8, ...fields}]}}]})
    : board([{...via, ...fields, id: "v", net: "V", x: 10, y: 10}, ...items], pours, more, {stackup});
  const seen = b => {
    const [manual, release] = [batch(b), R.reportInput(b.d, {project: b.p}).result.violations].map(list => list.map(v => [v.type, v.what, v.layer, v.actual == null ? "" : +v.actual.toFixed(3)].join(" ")).sort());
    assert.deepEqual(release, manual, "the release check finds what Manual DRC does");
    return manual;
  };
  const stack = (mode, rows) => ({stackMode: mode, padStack: Object.fromEntries(Object.entries(rows).map(([layer, diameter]) => [layer, {diameter}]))});
  const blind = {fromLayer: "Top", toLayer: "Inner 1"}, buried = {fromLayer: "Inner 1", toLayer: "Inner 2"}, back = {backdrill: {bottom: {toLayer: "Inner 1", diameter: .6}}}, wide = .2;
  // What it is, the layers it has a land on, its annular ring, and a layer that is not asked about.
  const cases = [["blind", blind, ["Top", "Inner 1"], wide], ["buried", buried, ["Inner 1", "Inner 2"], wide], ["back-drilled", back, ["Top", "Inner 1"], wide],
    ["back-drilled from both sides", {backdrill: {top: {toLayer: "Inner 1"}, bottom: {toLayer: "Inner 2"}}}, ["Inner 1", "Inner 2"], wide],
    ["blind, with rows for layers it does not reach", {...blind, ...stack("full", {"Inner 1": .7, "Inner 2": 1.2, Bottom: .3})}, ["Top", "Inner 1"], .15],
    ["back-drilled, with a narrow row there", {...back, ...stack("full", {"Inner 2": 1.2, Bottom: .3})}, ["Top", "Inner 1"], wide],
    ["blind, its last land smaller", {...blind, toLayer: "Inner 2", ...stack("tmb", {Top: .8, Mid: .8, Bottom: .6})}, ["Top", "Inner 1", "Inner 2"], .1],
    ["blind, with a land no wider than the hole", {...blind, ...stack("full", {Top: .3})}, ["Inner 1"], 0, "Top"]];
  for (const own of [true, false]) for (const [name, fields, lands, ring, but] of cases) {
    const what = (own ? "a component's via, " : "a free via, ") + name;
    const filled = fill(make(own, fields, layers.map(layer => pour("g " + layer, "G", [2, 2, 18, 18], {layer})), []));
    assert.equal(filled.d.pcbDrawing.pours.length, 4);
    assert.deepEqual(seen(filled), [], what + ": copper filled round it");
    for (const layer of layers) if (layer !== but) {
      const on = lands.includes(layer);
      assert.deepEqual(seen(make(own, fields, [], [region("G", [10.2, 8, 14, 12], {layer})])).filter(v => !v.includes("Hole")), on ? [`pourClearance Pour clearance ${layer} 0`, "short  " + layer + " "] : [], `${what}: poured copper on ${layer}`);
      // (where the back-drill took the barrel, the track crosses the bore)
      const near = batch(make(own, fields, [track("t", "G", [[5, 10.3], [15, 10.3]], layer)], [])).filter(v => v.type === "clearance").map(v => v.what);
      assert.deepEqual(near, on ? [undefined] : fields.backdrill ? ["Hole clearance"] : [], `${what}: a track on ${layer}`);
    }
    const rings = min => batch(make(own, fields, [], [], [["annularRing", {min}]])).map(v => [v.type, +v.actual.toFixed(3)]);
    if (ring) assert.deepEqual(rings(ring), [], what + ": its ring is no less");
    assert.deepEqual(rings(ring + .05), [["annularRing", ring]], what + ": its ring");
  }
});

test("a component's via opens the solder mask only on the sides it reaches, and round its back-drill", () => {
  const silk = x => ({id: "s", kind: "graphic", layer: "Bottom silk", width: .1, points: [[x, 8], [x, 12]]});
  const found = (fields, x, beside = silk(x)) => {
    const pad = {kind: "via", number: "1", x: 0, y: 0, w: .8, h: .8, diameter: .8, drill: .4, shape: "round", layer: "Multi", ...fields};
    return batch(board([{id: "v", kind: "part", def: "drop", ref: "V1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "V"}}, beside], [], [["silkToMask", {gap: .1, exposedCopper: false}], ["solderMaskSliver", {min: .1}], ["solderMask", {expansion: .05}]],
      {stackup: WaffleStackup.build(Array(4).fill("Signal")), defs: [{id: "drop", name: "Via", pins: [], footprint: {shapes: [], pads: [pad]}}]})).map(v => [v.type, +v.actual.toFixed(3)]);
  };
  const back = {backdrill: {bottom: {toLayer: "Inner 1", diameter: .6}}};
  assert.deepEqual(found({}, 10.55), [["silkToMask", .05]]);
  const blind = {fromLayer: "Top", toLayer: "Inner 1"};
  for (const more of [{}, {stackMode: "full", padStack: {Top: {diameter: .7}}}]) assert.deepEqual(found({...blind, ...more}, 10), [], "a blind via");
  assert.deepEqual([found(back, 10.45), found(back, 10.55)], [[["silkToMask", .05]], []], "0.3 mm of back-drill and 0.05 mm of expansion");
  const pad = x => ({id: "p", kind: "pad", net: "V", layer: "Bottom", shape: "rect", w: 1, h: 1, x, y: 10});
  assert.deepEqual([found(back, 0, pad(10.95)), found(back, 0, pad(11.05))], [[["solderMaskSliver", .05]], []], "the web to the opening of a pad");
});

test("checking the rules of one net finds a component's pads on it, beside copper and beside poured copper", () => {
  const def = {id: "chip", name: "Chip", pins: [], footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
  const part = {id: "u", kind: "part", def: "chip", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC"}};
  const b = board([part, track("t", "A", [[10.65, 5], [10.65, 15]])], [region("B", [5, 5, 9.4, 15])], [], {defs: [def]});
  const found = net => WaffleDRC.checkNets(b.d, b.defs, book(b), [net], {project: b.p}).violations.map(v => v.title);
  const beside = "Pad U1-1 (Top Layer) VCC ↔ Track (Top Layer) A", under = "Poured copper B (Top) ↔ Pad U1-1 (Top Layer) VCC";
  assert.deepEqual([found("VCC"), found("A"), found("B")], [[beside, under], [beside], [under]]);
  // The online engine's check of a net, also where the DRC panel's module is not loaded.
  const panel = WaffleDRC, engine = WaffleDRCOnline.create(), net = () => engine.checkNets(b.d, b.defs, book(b), "VCC", {project: b.p}).violations.map(v => v.title);
  assert.deepEqual(net(), [beside, under]);
  try { globalThis.WaffleDRC = undefined; assert.deepEqual(net(), [beside, under]); } finally { globalThis.WaffleDRC = panel; }
});

test("checking the rules of one net finds a component's pads on it under every rule that measures a pad", () => {
  const land = {y: 0, w: 1, h: 1}, def = {id: "chip", name: "Chip", pins: [], footprint: {shapes: [], pads: [
    {...land, number: "1", x: 0, shape: "rect", layer: "Top"}, {...land, number: "2", x: 3, shape: "round", layer: "Multi", drill: .9}, {...land, number: "3", x: 1.5, shape: "rect", layer: "Top"}]}};
  const part = (id, x, y) => ({id, kind: "part", def: "chip", ref: id.toUpperCase(), x, y, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B", "3": "D"}});
  const keepout = {id: "k", kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(9.8, 9.8, 11.7, 10.2)};
  const b = board([part("u1", .6, 5), part("u2", 10, 10), part("u3", -5, 20), keepout, {id: "v", kind: "via", net: "C", x: 13.9, y: 10, diameter: .4, drill: .2, layer: "Multi"},
    track("below", "C", [[1, 5], [1, 5.4]], "Bottom")], [region("E", [9, 9.5, 11, 10.5], {layer: "Bottom"})],
    [edge(.3), ["annularRing", {min: .2}], ["holeSize", {min: 1, max: 3}], ["holeToHole", {gap: .5}], ["zClearance", {gap: 2, adjacentOnly: false, pours: true}]], {defs: [def]});
  const id = v => v.type + " " + v.title, all = batch(b);
  const found = net => WaffleDRC.checkNets(b.d, b.defs, book(b), [net], {project: b.p}).violations.map(id);
  const pin = {A: 1, B: 2}, named = (type, net) => all.filter(v => v.type === type && v.title.includes(`-${pin[net]} (`)).map(id);
  for (const [type, net, count] of [["boardOutlineClearance", "A", 2], ["boardOutlineClearance", "B", 1], ["annularRing", "B", 3], ["holeSize", "B", 3], ["holeToHole", "B", 1], ["zClearance", "A", 2]]) {
    assert.equal(named(type, net).length, count, type + " of net " + net);
    assert.deepEqual(found(net).filter(t => t.startsWith(type + " ")), named(type, net), type + " of net " + net);
  }
  // A part has one finding for a keep-out, with the nets of all its pads in it and of no other pad.
  const held = ["clearance U2 pad in keep-out (Top)"];
  assert.deepEqual(["A", "D", "B"].map(net => found(net).filter(t => /keep-out/.test(t))), [held, held, []]);
});

test("checking the rules of one net finds a component's own track in a keep-out by the net of the pad it leaves", () => {
  const land = {y: 0, w: 1, h: 1, shape: "rect"}, line = (x, X) => ({kind: "path", layer: "Top", points: [[x, 0], [X, 0]], width: .3});
  const tab = {id: "tab", name: "Tab", pins: [], footprint: {shapes: [line(0, 4), line(7, 9)], pads: [{...land, number: "1", x: 0}, {...land, number: "2", x: 0, y: 3}]}};
  const part = (id, y) => ({id, kind: "part", def: "tab", ref: id.toUpperCase(), x: 5, y, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B"}});
  const keepout = (id, box) => ({id, kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(...box)});
  const b = board([part("u1", 10), part("u2", 20), keepout("tab", [8, 9, 9, 11]), keepout("loose", [13, 19, 13.5, 21])], [], [], {defs: [tab]});
  const seen = list => list.filter(v => v.what === "Keep-out").map(v => [v.id, v.otherId, v.subject.nets]);
  const own = ["u1", "tab", ["A"]], loose = ["u2", "loose", []];
  assert.deepEqual(seen(batch(b)), [own, loose], "the piece that reaches no pad has no net");
  const found = net => seen(WaffleDRC.checkNets(b.d, b.defs, book(b), [net], {project: b.p}).violations);
  assert.deepEqual([found("A"), found("B")], [[own], []]);
});

test("a region whose stored copper cannot be read is left out, and what is near it is checked", () => {
  const broken = region("B", [4, 4, 9, 9]);
  broken.data = "/////".padEnd(broken.data.length, "A");
  const b = board([track("t", "B", [[1, 1], [20, 1]])], [region("A", [1, .9, 8, 8]), broken], [edge(.3)]);
  assert.deepEqual(poured(b).map(says), ["pourClearance null t A+B Top", "short null t A+B Top"]);
});

test("contact is what connectivity takes for contact", () => {
  const touches = gap => poured(board([track("t", "B", [[8.1 + gap, 4], [8.1 + gap, 6]])], [region("A", [4, 2, 8, 9])])).some(v => v.type === "short");
  assert.equal(WaffleConnectivity.kit.EPS, 1e-6);
  assert.deepEqual([touches(0), touches(5e-7), touches(1e-5)], [true, true, false]);
});

test("a refill keeps the Board Outline Clearance rule where a pour's own distance is less, and only then signs otherwise", () => {
  const make = (more, own) => board([pour("p", "GND", [-1, -1, 41, 31], own)], [], more);
  const b = fill(cutouts(make([edge(.5)]), Array.from({length: 24}, (_, k) => [20 + 3 * Math.cos(k * Math.PI / 12), 15 + 3 * Math.sin(k * Math.PI / 12)])));
  assert.deepEqual(poured(b), [], "a filled pour keeps the rule");
  assert.ok(Math.abs(b.d.pcbDrawing.pours[0].bounds[0] - .5) < .01);
  assert.equal(PP.inspectCopper(b.d, b.defs, {project: b.p}).state, "current");
  // Copper filled before the rule asked for more is reported until it is filled again.
  setRule(b, "boardOutlineClearance", {gap: .8});
  assert.equal(PP.inspectCopper(b.d, b.defs, {project: b.p}).state, "stale");
  assert.equal(poured(b).length, 1);
  assert.deepEqual(poured(fill(b)), []);
  // A cutout beside the pour's box, whose edge distance reaches into it.
  const beside = own => cutouts(board([pour("p", "GND", [5, 5, 15, 15], own)], [], [edge(.4)]), rect(15.1, 8, 18, 12));
  for (const own of [{}, {boardClearance: .4}]) {
    const c = fill(beside(own));
    assert.deepEqual(poured(c), []);
    assert.ok(C.contours(c.d.pcbDrawing.pours[0])[0].length > 8, "the corner by the cutout is cut");
  }
  const x = make([edge(.5)]), signed = boardClearance => { x.d.items = [{...x.d.items[0], boardClearance}]; return PP.polygonSignatures(x.d, x.defs, {project: x.p}).p; };
  assert.equal(signed(0), signed(.5), "a pour filled as with a distance of the rule's signs as that");
  assert.notEqual(signed(.5), signed(.7));
  // Its signature holds the rule's distance only where an edge comes within it: another pour keeps the signature it had.
  let rules = [edge(.5)];
  const raised = (outline, ...holes) => {
    const b = board([pour("p", "GND", [15, 10, 25, 20])], [], rules);
    if (holes.length) cutouts(b, ...holes); else b.d.outline = outline;
    const [own, rule] = [0, .5].map(boardClearance => { b.d.items = [{...b.d.items[0], boardClearance}]; b.d.pcbDrawing = {annotations: {}, pours: []}; return [PP.polygonSignatures(b.d, b.defs, {project: b.p}).p, fill(b).d.pcbDrawing.pours.map(r => r.data)]; });
    assert.deepEqual(own[1], rule[1], "the copper is that of the rule's distance either way");
    return own[0] === rule[0];
  };
  const whole = rect(0, 0, 40, 30);
  assert.equal(raised(whole), false, "the outline far away");
  assert.equal(raised([[20, -10], [45, 15], [20, 40], [-5, 15]]), false, "a sloping outline, the boxes of whose sides hold the pour's corners");
  assert.equal(raised(whole, rect(30, 10, 32, 20)), false, "a cutout far away");
  assert.equal(raised(rect(14.6, 0, 40, 30)), true, "the outline within the rule's distance");
  assert.equal(raised(whole, rect(25.4, 10, 27, 20)), true, "a cutout within it");
  // A rule for another pour that reaches further leaves the signature as it is.
  rules = [["boardOutlineClearance", {id: "far", name: "far", gap: 3, scope: {languageVersion: 1, source: "polygon where net.name = 'OTHER'"}}], edge(.5)];
  assert.equal(raised(rect(13, 0, 40, 30)), false, "the outline within the distance of another pour's rule alone");
  assert.equal(raised(whole, rect(27, 10, 29, 20)), false, "a cutout within it alone");
  assert.equal(raised(rect(14.6, 0, 40, 30)), true, "the outline within the distance of its own rule too");
  assert.ok(Math.abs(fill(make([edge(.5)], {boardClearance: .7})).d.pcbDrawing.pours[0].bounds[0] - .7) < .01, "its own larger distance stands");
  assert.ok(Math.abs(fill(make([edge(.5)], {layer: "Inner 1", boardClearance: .2, powerPlane: {sourceLayer: "PLANE1"}})).d.pcbDrawing.pours[0].bounds[0] - .2) < .01, "a plane's pullback stands");
});

test("Repour All fills by the Board Outline Clearance rule that holds now, also where a part came near and went again", () => {
  const near = {languageVersion: 1, source: "polygon near U1 within 3 mm"};
  const b = board([{id: "u1", kind: "part", def: "std-r", ref: "U1", value: "", x: -20, y: 15, angle: 0, layer: "Bottom", pinNets: {}}, pour("p", "GND", [.1, .1, 39.9, 29.9])], [], [["boardOutlineClearance", {gap: 2, scope: near}]], {defs: [structuredClone(WaffleParts.catalogue.find(d => d.id === "std-r"))]});
  U.reset(); U.mark(b.p); J.record(b.p);
  const left = [];
  for (const x of [-20, -1.5, -20, -1.5]) {
    b.d.items[0].x = x; J.touch(b.p); J.record(b.p);
    const kept = PP.repourAll(b.d, b.defs, {project: b.p}), whole = PP.repourAll(b.d, b.defs, {project: b.p, reuse: false});
    assert.deepEqual([kept.failed, whole.failed], [[], []]);
    assert.deepEqual(kept.regions.map(r => r.data), whole.regions.map(r => r.data), "U1 at " + x);
    left.push(+whole.regions[0].bounds[0].toFixed(2)); PP.apply(b.d, b.defs, {project: b.p});
  }
  assert.equal(left[0], left[2]); assert.deepEqual([left[1], left[3]], [2, 2]); assert.ok(left[0] < 1);
  U.reset();
});

test("of equally close places the one of the least x, then y, is reported, whatever the lists, an outline's first corner and the other rules", () => {
  const turn = (ring, n) => ring.slice(n).concat(ring.slice(0, n));
  // Two teeth end at one distance from the copper below them, the first at x 4 to 5.
  const comb = [[4, 6], [5, 6], [5, 9], [20, 9], [20, 6], [21, 6], [21, 12], [4, 12]], below = [track("t", "A", [[2, 5.75], [24, 5.75]])];
  const seen = (items, rings, reach) => {
    const b = board(items, rings.map(([net, ring]) => C.region([ring], "Top", net, {})), [edge(reach)], {outline: rect(-20, -20, 60, 50)});
    return poured(b).map(v => [v.type, v.actual == null ? "" : +v.actual.toFixed(6), v.at.map(x => +x.toFixed(6)), v.id ?? null, v.otherId ?? null]);
  };
  const same = (what, expected, make) => {
    for (const reach of [.1, .6, 3]) for (let n = 0; n < 8; n++) for (const flip of [false, true]) assert.deepEqual(make(n, flip, reach), expected, what + " " + [n, flip, reach]);
  };
  const plate = (y, n) => turn(rect(2, 1, 24, y), n % 4), order = (list, flip) => flip ? list.slice().reverse() : list;
  same("a track", [["pourClearance", .15, [4, 5.875], null, "t"]], (n, flip, reach) => seen(below, [["B", turn(comb, n)]], reach));
  same("a region", [["pourClearance", .1, [4, 5.95], null, null]], (n, flip, reach) => seen([], order([["A", plate(5.9, n)], ["B", turn(comb, n)]], flip), reach));
  const both = seen([], [["A", plate(6.5, 0)], ["B", comb]], .1);
  assert.deepEqual(both.map(v => v.slice(0, 2)), [["pourClearance", 0], ["short", ""]]);
  // Copper of no net under two tracks: the finding is at the first of the contacts, whichever object is listed first.
  const bridge = [track("a", "A", [[15, 1], [15, 5]]), track("b", "B", [[5, 1], [5, 5]])];
  const joined = (n, flip, reach) => seen(order(bridge, flip), [["", turn(rect(4, 4, 16, 6), n % 4)]], reach).filter(v => v[0] === "short");
  assert.ok(Math.abs(joined(0, false, .1)[0][2][0] - 5) < .2);
  same("copper of no net", joined(0, false, .1), joined);
});

// The board's online check after an edit: the engine's findings and the pour session's.
function online(b) {
  const engine = WaffleDRCView.online({budget: 30}), session = WaffleDRCPours.session();
  const hint = () => {
    const from = engine.at(), changes = J.recordedChanges(b.d, from, 8192), v = J.documentVersions(b.d, b.p, true);
    return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project: b.p, journal: J,
      geometry: WaffleResolvedGeometry.read({kind: "editor", project: b.p, root: b.d})};
  };
  return limit => {
    J.touch(b.p); J.sync(b.p);
    const {violations} = engine.update(b.d, b.defs, book(b), hint()), v = J.documentVersions(b.d, b.p, true);
    const it = session.steps(b.d, b.defs, book(b), {project: b.p, limit, journal: J, key: [v.floor, v.outer, v.library].join("/"), seq: J.recordedChanges(b.d)?.seq});
    let r = it.next(); while (!r.done) r = it.next();
    return {pours: r.value, violations};
  };
}

test("online, a run of no net follows an edit far from any poured copper, and a pair of regions one of them replaced", () => {
  const move = (id, dx, dy) => b => { const i = b.d.items.find(i => i.id === id); i.points = i.points.map(q => [q[0] + dx, q[1] + dy]); };
  const swap = (k, shape) => b => { b.d.pcbDrawing.pours = b.d.pcbDrawing.pours.map((r, n) => n === k ? C.region([shape], "Top", r.net, {}) : r); };
  // (an arm on the side away from the other region)
  const arm = x => [[20, 5], [x, 5], [x, 6], [26, 6], [26, 8], [20, 8]];
  const b = board([track("n", "", [[4, 2], [10, 2]]), track("m", "", [[10, 2], [10, 20]]), track("b", "B", [[9, 20], [14, 20]])], [region("A", [1, 1, 5, 3]), C.region([arm(30)], "Top", "A", {}), region("B", [20, 8.1, 26, 12])]);
  U.reset();
  const check = online(b), near = "pourClearance null null A+B Top", bridge = "short n n A+B Top";
  const now = edit => {
    edit?.(b);
    const {pours} = check();
    assert.deepEqual(pours.violations, poured(b).map(({ruleSet, ...v}) => v));
    return [pours.mode, pours.violations.map(says).filter(x => x === near || x === bridge)];
  };
  now(); now();
  assert.deepEqual(now(move("b", 0, 5)), ["incremental", [near]]);
  assert.deepEqual(now(move("b", 0, -5)), ["incremental", [near, bridge]]);
  assert.deepEqual(now(move("m", 3, 0)), ["incremental", [near]]);
  assert.deepEqual(now(move("m", -3, 0)), ["incremental", [near, bridge]]);
  assert.deepEqual(now(swap(1, arm(32))), ["incremental", [near, bridge]]);
  assert.deepEqual(now(swap(2, rect(19, 8.1, 26, 12))), ["incremental", [near, bridge]]);
  assert.deepEqual(now(swap(2, rect(19, 8.3, 26, 12))), ["incremental", [bridge]]);
});

test("online, poured copper that a refill brings near the board's edge is found", () => {
  const b = board([pour("p", "GND", [5, 5, 20, 20])], [region("GND", [5, 5, 20, 20], {polygon: "p"})], [edge(.4)]);
  U.reset();
  const check = online(b);
  check(); check();
  b.d.pcbDrawing.pours = [region("GND", [.1, 5, 20, 20], {polygon: "p"})];
  const {pours} = check();
  assert.equal(pours.mode, "incremental", pours.why);
  assert.deepEqual(pours.violations.map(v => says(v) + " " + +v.actual.toFixed(6)), ["boardOutlineClearance p null GND Top 0.1"]);
  assert.deepEqual(pours.violations, poured(b).map(({ruleSet, ...v}) => v));
});

test("many findings of one rule leave out none of another's, online and in a check on its own", () => {
  const near = Array.from({length: 6}, (_, k) => track("n" + k, "N" + k, [[5 + 2 * k, 10.2], [6 + 2 * k, 10.2]]));
  const b = board([...near, track("s", "S", [[5, 5], [8, 5]]), track("far", "F", [[35, 25], [36, 25]])], [region("A", [4, 4, 20, 10])], [edge(4.5)]);
  const count = list => list.reduce((n, v) => ({...n, [v.type]: (n[v.type] || 0) + 1}), {}), some = {pourClearance: 3, boardOutlineClearance: 1, short: 1};
  assert.deepEqual(count(poured(b)), {...some, pourClearance: 7});
  U.reset();
  const check = online(b), modes = [];
  for (let run = 0; run < 4; run++) {
    if (run > 1) b.d.items.at(-1).points[0][0] -= 1;
    const {pours} = check(3);
    modes.push(pours.mode);
    assert.deepEqual(count(pours.violations), some, "run " + run);
  }
  assert.deepEqual(modes, ["full", "full", "incremental", "incremental"]);
  assert.deepEqual(count(WaffleDRCPours.verify(b.d, b.defs, book(b), {project: b.p, limit: 3}).violations), some);
  assert.deepEqual(count(poured(b, {limit: 3})), some, "as Manual DRC lists them");
});

test("the online check takes over a Manual DRC without its findings of poured copper, which are listed apart", () => {
  const b = board([track("t", "B", [[2, 5], [8, 5]]), track("u", "C", [[7, 5.3], [12, 5.3]]), track("e", "C", [[20, .15], [25, .15]]),
    {id: "k", kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(21, 5, 22, 6)}],
  [region("A", [4, 4, 6, 6]), region("A", [20, 4, 30, 8]), region("A", [20, 29.9, 30, 32])], [edge(.3)]);
  U.reset(); J.touch(b.p); J.sync(b.p);
  let pours;
  const result = WaffleDRC.batch(b.d, b.defs, book(b), {project: b.p, onPours: list => { pours = list; }}), v = J.documentVersions(b.d, b.p, true);
  assert.deepEqual([...new Set(pours.map(v => v.what || v.type))].sort(), ["Board edge", "Keep-out", "Pour clearance", "short"]);
  const all = result.violations.map(says).sort();
  for (const seedOnline of [true, false]) {
    const engine = WaffleDRCView.online({budget: 30}), local = engine.seed(b.d, b.defs, book(b), result.violations, J.recordedChanges(b.d)?.seq,
      [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), v.library, v.pours, b.p, {seedOnline, journal: J, summary: result.rules}, undefined, v.floor);
    assert.equal(engine.seeded(), seedOnline);
    assert.deepEqual(local.filter(v => v.poured), []);
    assert.deepEqual([...local, ...pours].map(says).sort(), all, "each finding is listed once");
  }
});

test("online equals the batch over random edits and refills of pours, regions, keep-outs, edges and copper of no net", () => {
  const modes = {full: 0, incremental: 0}, types = {};
  for (let seed = 1; seed <= 14; seed++) {
    let s = seed * 7919;
    const rnd = n => (s = (s * 48271) % 2147483647) / 2147483647 * n, pick = l => l[Math.floor(rnd(l.length))], NETS = ["", "A", "B", "C"], LAYERS = ["Top", "Bottom"];
    const box = (w, h) => { const x = rnd(40 - w) - 1, y = rnd(30 - h) - 1; return [x, y, x + w, y + h].map(v => +v.toFixed(2)); };
    const items = [];
    for (let k = 0; k < 5; k++) items.push(pour("p" + k, pick(NETS), box(8 + rnd(12), 6 + rnd(12)), {layer: pick(LAYERS), pourIndex: k, clearance: pick([.05, .2]), priority: k}));
    for (let k = 0; k < 14; k++) { const x = rnd(36) + 1, y = rnd(26) + 1; items.push(k % 3 ? track("t" + k, pick(NETS), [[x, y], [x + rnd(5), y + rnd(5)]], pick(LAYERS)) : {id: "v" + k, kind: "via", net: pick(NETS), x, y, diameter: .6, drill: .3, layer: "Multi"}); }
    for (let k = 0; k < 3; k++) items.push({id: "k" + k, kind: "graphic", layer: pick(["Top", "Keepout"]), net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(...box(2, 2))});
    // The copper with no pour: a refill of the board leaves it, its regions the objects they were.
    const loose = Array.from({length: 8}, () => region(pick(NETS), box(1 + rnd(5), 1 + rnd(5)), {layer: pick(LAYERS)}));
    const b = board(items, loose.slice(), [edge(.4)]);
    const refill = () => { PP.apply(b.d, b.defs, {project: b.p}); b.d.pcbDrawing.pours = b.d.pcbDrawing.pours.filter(r => r.polygon).concat(loose); };
    refill(); U.reset();
    const check = online(b);
    check(); check();
    for (let step = 0; step < 24; step++) {
      const i = pick(b.d.items), dx = rnd(3) - 1.5, dy = rnd(3) - 1.5, what = rnd(1);
      U.mark(b.p); // (as the editor starts an edit: what a refill within it writes is recorded with it)
      if (what < .15 && i.kind !== "polygon" && !i.keepout) i.net = pick(NETS);
      else if (what < .25 && loose.length) loose.splice(Math.floor(rnd(loose.length)), 1);
      else if (what < .35) loose.push(region(pick(NETS), box(3, 2), {layer: pick(LAYERS)}));
      else if (what < .5 && loose.length) {
        // (one end of a region moved: its copper elsewhere, and what was found there, stands)
        const k = Math.floor(rnd(loose.length)), {net, layer, bounds: [x0, y0, x1, y1]} = loose[k], side = rnd(1) < .5;
        loose[k] = region(net, side ? [x0 - rnd(1), y0, x1, y1] : [x0, y0, x1 + rnd(1), y1], {layer});
      }
      else if (i.points) i.points = i.points.map(q => [q[0] + dx, q[1] + dy]); else { i.x += dx; i.y += dy; }
      // (the lists in another order: the regions, and an object brought to the front)
      if (rnd(1) < .15 && loose.length) loose.push(loose.shift());
      if (rnd(1) < .15) b.d.items.push(b.d.items.splice(Math.floor(rnd(b.d.items.length)), 1)[0]);
      if (rnd(1) < .7) refill();
      const now = check(), full = batch(b, {types: ["clearance", "short", "boardOutlineClearance"], limit: 1e6});
      modes[now.pours.mode]++;
      assert.deepEqual(now.pours.violations, full.filter(v => v.poured).map(({ruleSet, ...v}) => v), "seed " + seed + " step " + step + " (" + now.pours.mode + ")");
      const rest = list => list.filter(v => !v.poured && ["clearance", "boardOutlineClearance"].includes(v.type)).map(v => says(v) + " " + v.actual + " " + v.at).sort();
      assert.deepEqual(rest(now.violations), rest(full), "seed " + seed + " step " + step);
      for (const v of full) if (v.poured && v.what !== "Polygon clearance") { const k = v.subject.bridge ? "bridge" : v.otherId == null && v.type !== "boardOutlineClearance" ? v.type + " of regions" : v.what === "Keep-out" ? "keep-out" : v.type; types[k] = (types[k] || 0) + 1; }
    }
  }
  assert.ok(modes.incremental > modes.full, JSON.stringify(modes));
  for (const k of ["short", "pourClearance", "boardOutlineClearance", "keep-out", "bridge", "pourClearance of regions", "short of regions"]) assert.ok(types[k] > 4, k + ": " + JSON.stringify(types));
});

test("of thousands of regions only those near each other are compared, and a refill of one compares it alone", () => {
  const N = 60, cell = (c, r, w = .8) => [1 + c, 1 + r, 1 + c + w, 1 + r + w], pours = [];
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) pours.push(region("N" + (r * N + c), cell(c, r)));
  const b = board([], pours, [], {outline: rect(0, 0, 62, 62)}), G = WaffleGeometry, real = G.pouredCopper, session = WaffleDRCPours.session();
  let read = 0, seq = 0;
  const run = () => {
    read = 0;
    const it = session.steps(b.d, b.defs, book(b), {project: b.p, key: "board", seq: seq++, changes: {ids: new Set(), items: new Map()}});
    let r = it.next(); while (!r.done) r = it.next();
    return r.value;
  };
  globalThis.WaffleGeometry = {...G, pouredCopper: (...a) => { read++; return real(...a); }};
  try {
    run();
    assert.deepEqual(run().violations, []);
    assert.ok(read < 5 * N * N, "regions read by a full check: " + read + " for " + N * N);
    b.d.pcbDrawing.pours = pours.map((r, k) => k === 30 * N + 30 ? region(r.net, cell(30, 30, .95)) : r);
    const after = run();
    assert.equal(after.mode, "incremental", after.why);
    assert.equal(after.violations.length, 3, "the regions right of it, below and between them");
    assert.ok(read < 30, "regions read after a refill of one: " + read);
    assert.deepEqual(after.violations, WaffleDRCPours.verify(b.d, b.defs, book(b), {project: b.p}).violations);
  } finally { globalThis.WaffleGeometry = G; }
});

require("../support/async-suite.cjs")(async () => {
  for (const m of ["design-query", "query-service", "diff", "diff-model", "diff-export", "drc-fixes", "drc-inspector", "fab-presets", "fab-profiles", "merge-ui"]) require(appFile(m + ".js"));
  test("the preview of a Clearance rule lists what poured copper breaks", () => {
    const b = later(), rule = book(b).list.find(r => r.type === "clearance");
    const {violations} = WaffleQueryService.applicability(rule.id, {project: b.p, documentId: b.d.id, enabled: true});
    assert.deepEqual(violations.map(v => [v.type, v.id, v.otherId].join(" ")).sort(), ["clearance p k", "pourClearance p t"]);
  });
  test("the preview of a Clearance rule does not count what a check only imagines as a candidate", () => {
    const previewed = b => { const rule = book(b).list.find(r => r.type === "clearance"), {coverage, diagnostics, winners} = WaffleQueryService.applicability(rule.id, {project: b.p, documentId: b.d.id, enabled: true}); return [coverage, diagnostics, winners.rows.map(w => w.id)]; };
    // A pour is asked for the rule beside any other net's copper where it keeps a distance of its own, and a teardrop of no track for its own rule.
    assert.deepEqual(previewed(fill(board([pour("p", "GND", [2, 2, 12, 12], {clearance: .3}), track("t", "B", [[20, 5], [20, 9]])]))), ["check-candidates", [], ["p"]]);
    const drop = {id: "drop", kind: "graphic", teardrop: true, teardropTrack: "gone", net: "A", layer: "Top", closed: true, fill: true, points: [[8, 0], [9, 0], [8, 1]]};
    assert.deepEqual(previewed(board([drop])).slice(0, 2), ["check-candidates", []]);
    // Copper without a polygon is on the board and cannot be named: the preview says so.
    assert.equal(previewed(board([track("t", "B", [[8, 5], [8, 7]])], [region("A", [8.2, 4, 12, 8])]))[0], "scope-only");
  });
  test("the checks of clearance, width and vias alone, and the comparison with a fab, find what poured copper breaks", () => {
    const b = later();
    assert.deepEqual(R.check(b.d, b.defs, book(b)).issues.map(i => [i.rule, i.id, i.otherId, i.source].join(" ")).sort(), ["clearance p k Clearance", "clearance p t Clearance"]);
    const fab = WaffleFabProfiles.compare(b.d, WaffleFabProfiles.BUILTIN[0], {project: b.p, defs: b.defs});
    assert.deepEqual([fab.byType.clearance, fab.drc.violations.map(v => [v.type, v.id, v.otherId].join(" ")).sort()], [2, ["clearance p k", "pourClearance p t"]]);
  });
  test("pieces of copper with no pour are told apart where findings of two checks are compared", () => {
    // The track leaves one region of net A for the other.
    const items = [track("t", "B", [[4, 5], [4, 7]])], b = board(items, [region("A", [3, 4, 5, 8]), region("A", [13, 4, 15, 8])]), before = Waffle.clone(b.p), was = poured(b);
    b.d.items[0].points = [[14, 5], [14, 7]];
    const now = poured(b), types = ["pourClearance", "short"], key = WaffleDRCFixes.findingKey;
    assert.deepEqual([was.map(v => v.type), now.map(v => v.type)], [types, types]);
    for (const [i, v] of was.entries()) {
      assert.notEqual(key(v), key(now[i]));
      assert.equal(WaffleDRCInspector.relocate(v, now), null);
      assert.equal(WaffleDRCInspector.relocate(now[i], poured(b)).copper, now[i].copper);
    }
    const delta = (x, y) => WaffleDiff.compare(x, y, {drc: true, validate: false}).changes.filter(c => c.category === "drc").map(c => c.kind).sort();
    assert.deepEqual(delta(before, b.p), ["drc.fixed", "drc.new"]);
    const renamed = Waffle.clone(b.p);
    renamed.name = "The same board";
    assert.deepEqual(delta(b.p, renamed), []);
  });
  globalThis.requestIdleCallback ??= fn => setTimeout(fn, 0);
  const b = later(), model = WaffleDiffModel.create(b.before, b.p);
  await model.run({});
  const {added, fixed} = await model.drcDelta();
  assert.deepEqual([added.map(v => v.type).sort(), fixed], [["clearance", "pourClearance", "short"], []]);
  console.log("ok - the comparison of two designs lists what poured copper newly breaks");
  // A board whose check fails is named where the comparison and its reports give the counts, and has none.
  const ties = globalThis.WaffleNetTies;
  delete globalThis.WaffleNetTies;
  let failed;
  try { failed = await model.drcDelta(); } finally { globalThis.WaffleNetTies = ties; }
  assert.deepEqual(failed, {added: [], fixed: [], boards: 0, skipped: [], failed: [b.d.name]});
  const left = " (check failed: " + b.d.name + ")";
  assert.equal(WaffleDiffExport.lines({model}).drc.left, left);
  // (without the change list, whose pictures need a page)
  let report;
  await WaffleDiffExport.html({model: Object.create(model, {changes: {value: []}})}, {project: () => b.p, exportFile: (name, text) => { report = text; }});
  assert.ok(report.includes("<p>0 new · 0 fixed" + left + "</p>"), "the exported page names the board");
  console.log("ok - the comparison of two designs names the boards whose check failed");
  assert.equal((await WaffleMergeUI.checks(b.p)).drc, 3);
  console.log("ok - a merge counts what poured copper breaks");
  console.log(passed + 3 + " poured copper tests passed");
});
