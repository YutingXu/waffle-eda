"use strict";
// Holes on a rigid-flex board (WaffleLayers.holeLayers): a pad's or via's hole has lands, and joins copper, only on the
// layers of the region its centre lies in. Every reader of a board's copper is asked here on one small board, beside
// the same board of one stack, which must stay as it was.
//   * the question: rigid part, flex, seam, overlapping regions in both stored orders, equal stacks, no region, a gap in a
//     stack, no layer left, blind, back-drilled and undrilled holes, pads of turned and bottom parts;
//   * films, drill files, IPC-2581, ODB++ and the panel: lands, kinds, stated layers, back-drills, masks and warnings;
//   * what is open for a probe (IPC-D-356, IPC-2581, ODB++), also where regions touch or overlap, and the faces a land shows on;
//   * rule check, rings, test points, connectivity (also live, after the regions change), routers, new vias, tuning, teardrops, via length,
//     depth and stubs, analyses, DFM; routes that push a via, and suggested ones;
//   * pours: copper, and which stored pours read stale, by the signatures written before the regions were asked;
//   * the canvas: painted layers before and after the regions' module loads;
//   * without that module a board of several stacks is refused, and every caller names the board and the part.
// Run: node tests/pcb/region-lands.cjs, or scripts/test-jsc.sh region-lands
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "edit-summary", "undo-store", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "vectorize", "stackup", "net-intent", "signals", "component-classes",
  "altium-rules", "rules", "project-rules", "viastack", "board-shape", "rigid-flex", "polygon-pour", "pour-manager", "connectivity", "connectivity-live", "pcb-draw", "drc-pours", "creepage", "mask-openings",
  "more-rules", "drc", "drc-online", "flex-drc", "region-limits", "timing-vision", "length-tuning", "router", "diffpair", "route-feel", "autorouter", "teardrops", "topology", "via-stubs", "zip", "bom", "variants",
  "fab-outputs", "fab-presets", "ipc2581", "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "dfm", "panel", "geometry-material", "view3d-measure-layers", "ipc356", "step-export", "drawing-fab", "drag-reroute", "canvas-board-batches", "canvas", "path-record", "pdf", "print",
  "keymap", "route-suggest-engine", "route-habits", "route-suggest", "diagnostics"]) require(appFile(m + ".js"));
const A = Waffle, W = WaffleLayers, S = WaffleStackup, RF = WaffleRigidFlex, P = WafflePolygonPour, PCB = WafflePCBAppearance, FO = WaffleFabOutputs;
let passed = 0;
const test = (name, run) => { run(); passed++; console.log("ok - " + name); };
const near = (a, b, e, what) => assert.ok(Math.abs(a - b) <= e, `${what}: ${a}, expected ${b}`);
const {copy, rect, LIBRARY, via, pad, comp, track, pour, INNER, board, nets, rules, check, moveSeam} = require("./support/region-board.cjs");
const here = (b, item, parent = null) => W.holeLayers(item, parent, b.d);

test("the region of the drill's centre decides, and the answer is a list of layers", () => {
  const b = board();
  assert.equal(here(b, via("v", 10, 5)), null, "all layers in the rigid part");
  assert.deepEqual(here(b, via("v", 45, 5)), INNER);
  assert.deepEqual(here(b, pad("p", 45, 5)), INNER);
  assert.equal(here(b, pad("s", 45, 5, {drill: 0, layer: "Top"})), null, "a pad without a drill has its own layer");
  assert.deepEqual(here(b, via("v", 45, 5, {drill: 0})), INNER, "a via without a drill is trimmed as any via");
  assert.equal(here(b, via("v", 30, 5)), null, "on the seam the stack with more layers holds");
  assert.deepEqual(here(b, via("v", 30.01, 5)), INNER);
  assert.equal(here(b, via("v", 61, 5)), null, "in no region the main stack holds");
  assert.deepEqual(here(b, via("v", 45, 5, {fromLayer: "Top", toLayer: "Inner 1"})), ["Inner 1"]);
  assert.equal(here(b, via("v", 45, 5, {fromLayer: "Inner 1", toLayer: "Inner 2"})), null, "all of a span the region has");
  // The pad of a part lies where the part puts it.
  for (const [more, flex] of [[{}, true], [{angle: 180}, false], [{layer: "Bottom", angle: 180}, false], [{angle: 90}, false]])
    assert.deepEqual(here(b, LIBRARY[1].footprint.pads[0], comp("U", "SIDE", 28, 15, more)), flex ? INNER : null, JSON.stringify(more));
  // Regions that overlap: the stack with more layers; of two with as many the first the board lists, whatever the regions' order.
  const over = [["main", rect(0, 0, 32, 30)], ["flex", rect(30, 0, 60, 30)]], equal = [["one", rect(0, 0, 32, 30)], ["two", rect(30, 0, 60, 30)]];
  for (const way of [r => r, r => r.slice().reverse()]) {
    assert.equal(here(board([], {regions: way(over)}), via("v", 31, 5)), null);
    assert.deepEqual(here(board([], {regions: way(equal), stacks: {one: INNER, two: ["Top", "Inner 1"]}}), via("v", 31, 5)), INNER);
  }
  assert.deepEqual(here(board([], {flex: ["Top", "Inner 2"]}), via("v", 45, 5)), ["Top", "Inner 2"], "a gap in the stack");
  assert.deepEqual(here(board([], {flex: ["Bottom"]}), via("v", 45, 5, {fromLayer: "Top", toLayer: "Inner 1"})), [], "no layer left");
  const one = board([], {one: true});
  assert.equal(here(one, via("v", 45, 5)), null); assert.equal(W.regionsOf(one.d), null);
  const v = via("v", 45, 5);
  assert.deepEqual(["Top", ...INNER, "Bottom"].map(l => W.holeOn(v, null, l, b.d)), [false, true, true, false]);
  assert.deepEqual(W.holeBeyond(v, null, ["Top", ...INNER, "Bottom"], here(b, v)), ["Top", "Bottom"], "the bore still passes the others");
});

// ---------------------------------------------------------------- outputs
const HOLES = [via("rigid", 10, 5), via("seam", 30, 9), via("flex", 45, 5), pad("pin", 45, 12), comp("J", "PTH", 45, 18), via("blind", 45, 24, {fromLayer: "Top", toLayer: "Inner 1"}), via("own", 52, 5, {fromLayer: "Inner 1", toLayer: "Inner 2"}),
  pad("npth", 52, 12, {plated: false, number: "", w: 1.6, h: 1.6, drill: 1}, ""), via("back", 52, 18, {backdrill: {from: "bottom", toLayer: "Inner 2"}}), via("backIn", 10, 18, {backdrill: {from: "bottom", toLayer: "Inner 2"}})];
const date = new Date("2025-01-01T00:00:00Z"), build = b => FO.build(b.p, b.d, {date});
// The flashes of a film: ids of the holes they are at.
function flashes(files, end) {
  const f = files.find(x => x.name.endsWith(end)); if (!f) return null;
  const out = new Set(); let x = 0, y = 0;
  for (const m of f.content.matchAll(/(?:X(-?\d+))?(?:Y(-?\d+))?D03\*/g)) { if (m[1]) x = m[1] / 1e6; if (m[2]) y = m[2] / 1e6; for (const h of HOLES) if (Math.hypot(h.x - x, 30 - h.y - y) < .05) out.add(h.id); }
  return [...out].sort();
}
test("films, drill files, IPC-2581 and ODB++ hold the lands and layers of the region", () => {
  const b = board(HOLES), {files, warnings} = build(b), every = HOLES.map(h => h.id).sort(), rigid = ["backIn", "rigid", "seam"];
  assert.deepEqual(flashes(files, ".GTL"), rigid);
  assert.deepEqual(flashes(files, ".GBL"), ["rigid", "seam"]);
  assert.deepEqual(flashes(files, ".G1"), every); assert.deepEqual(flashes(files, ".G2"), every.filter(id => id !== "blind"));
  const drills = files.filter(f => /TF\.FileFunction,(Plated|NonPlated|Other)/.test(f.content || "") && /\.TXT$/.test(f.name))
    .map(f => [/TF\.FileFunction,([^\r\n]*)/.exec(f.content)[1], f.content.split("\n").filter(l => /^X/.test(l)).length]).sort();
  assert.deepEqual(drills.filter(([kind]) => !/Drill$/.test(kind)), [["NonPlated,2,3,NPTH", 1], ["Plated,1,4,PTH", 3], ["Plated,2,2,Blind", 1], ["Plated,2,3,Buried", 1], ["Plated,2,3,PTH", 4]],
    "the kind of the authored span, the first and last layer of the region");
  assert.ok(warnings.some(w => /join fewer than two copper layers of their board region/.test(w)), "a via left with one layer is said");
  // One back-drill is left: the flex has no layer below Inner 2 to drill away.
  assert.equal(files.filter(f => /backdrill/i.test(f.name) && /^X/m.test(f.content)).reduce((n, f) => n + f.content.split("\n").filter(l => /^X/.test(l)).length, 0), 1);
  const xml = WaffleIPC2581.build(b.p, b.d, {date}).content;
  for (const [from, to] of [["TOP", "BOTTOM"], ["INNER_1", "INNER_2"], ["INNER_1", "INNER_1"]]) assert.ok(xml.includes(`<Span fromLayer="${from}" toLayer="${to}"/>`), from + " to " + to);
  const model = FO.analyse(b.p, b.d, {});
  assert.ok(model, "the fabrication model is made");
});
test("a board of one stack, and one whose holes lie in the rigid part, plot as if the regions had not been asked", () => {
  const texts = b => build(b).files.map(f => [f.name, f.content]), one = board(HOLES, {one: true}), before = texts(one), ask = W.holeLayers;
  assert.deepEqual(flashes(build(one).files, ".GTL"), HOLES.map(h => h.id).filter(id => id !== "own" ).sort());
  assert.equal(ask(HOLES[2], null, one.d), null); assert.deepEqual(texts(one), before);
  const left = HOLES.filter(h => h.x < 30), split = build(board(left)).files.filter(f => /\.(GTL|G1|G2|GBL|TXT)$/.test(f.name)).map(f => [f.name, f.content]);
  assert.deepEqual(split, texts(board(left, {one: true})).filter(([name]) => split.some(([n]) => n === name)));
});
test("a panel drills a flexible board through the layers it is made with, mirrored too", () => {
  const b = board([via("v", 45, 5), via("w", 10, 5)], {regions: [["flex", rect(0, 0, 30, 30)], ["flex", rect(30, 0, 60, 30)]]});
  const d = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}}); b.p.documents.push(d);
  const drill = WafflePanel.build(b.p, d, {date}).files.filter(f => /TF\.FileFunction,Plated/.test(f.content || "") && /\.TXT$/.test(f.name));
  assert.equal(drill.length, 1); assert.match(drill[0].content, /Plated,1,2,PTH[^]*LAYER_PAIR=Inner 1 - Inner 2/); assert.equal(drill[0].content.split("\n").filter(l => /^X/.test(l)).length, 4);
});
test("solder mask opens only where the region has a mask on that face", () => {
  const pads = [pad("in", 10, 5), pad("out", 45, 5), {...pad("smd", 45, 12, {drill: 0, layer: "Top"}), shape: "rect"}], at = (files, end) => {
    const f = files.find(x => x.name.endsWith(end)); return pads.filter(p => new RegExp(`X${Math.round(p.x * 1e6)}Y${Math.round((30 - p.y) * 1e6)}D03`).test(f.content)).map(p => p.id); };
  const files = build(board(pads)).files;
  assert.deepEqual([at(files, ".GTS"), at(files, ".GBS")], [["in"], ["in"]]);
  // A flex with a mask of its own on its outer face, an inner layer of the board: it opens on that side's film.
  const b = board(pads), layers = b.d.stackup.substacks[0].layers, mask = copy(b.d.stackup.layers.find(l => l.type === "Solder Mask"));
  b.d.stackup.substacks[0].layers = [mask, ...layers.filter(l => l.type !== "Coverlay" || layers.indexOf(l) > 0)]; S.touch(b.d);
  const own = build(b).files;
  assert.ok(at(own, ".GTS").includes("out") && !at(own, ".GTS").includes("smd"), "its through pad, and not the pad on a layer it lacks");
  assert.deepEqual(at(own, ".GBS"), ["in"]);
  const one = build(board(pads, {one: true})).files;
  assert.deepEqual([at(one, ".GTS"), at(one, ".GBS")], [["in", "out", "smd"], ["in", "out"]]);
});

// All flex, of the layers named. A flex keeps its coverlay, which opens for pads and for vias that are not tented.
const allFlex = (flex = INNER) => ({flex, regions: [["flex", rect(0, 0, 60, 30)]]}), SMD = {drill: 0, layer: "Top"}, OPEN = {tent: {top: false, bottom: false}};
test("a mask of a part's own opens over a back-drilled hole, and over a drilled pad on a layer that is no copper, as the main stack's", () => {
  const back = (from, more) => ({backdrill: {from, toLayer: "Inner 1", diameter: .55}, ...more}), items = x => [via("bottom", x, 4, back("bottom")), via("top", x, 8, {backdrill: {from: "top", toLayer: "Inner 2"}}), via("open", x, 12, back("bottom", OPEN)),
    via("shut", x, 16, back("bottom", {tent: {top: true, bottom: true}})), pad("mech", x, 20, {layer: "Mechanical 1"}), pad("bare", x, 24, {layer: "Mechanical 1", plated: false, number: "", w: 1.6, h: 1.6, drill: 1}, "")];
  // Each opening of a film, by its place: the aperture.
  const openings = (x, one) => { const b = board(items(x), {flex: ["Top", ...INNER], one}); if (!one) { const own = b.d.stackup.substacks[0], masks = b.d.stackup.layers.filter(l => l.type === "Solder Mask").map(copy); own.layers = [masks[0], ...own.layers.filter(l => l.type !== "Coverlay"), masks[1]]; S.touch(b.d); }
    const files = build(b).files; return [".GTS", ".GBS"].map(end => { const text = files.find(f => f.name.endsWith(end)).content, sizes = Object.fromEntries([...text.matchAll(/%ADD(\d+)([^*]*)\*%/g)].map(m => [m[1], m[2]])), out = {}; let tool;
      for (const m of text.matchAll(/\bD([1-9]\d+)\*|Y(\d+)D03\*/g)) if (m[1]) tool = sizes[m[1]]; else out[items(x).find(i => Math.abs(30 - i.y - m[2] / 1e6) < .01).id] = tool; return out; }); };
  const main = openings(45, true); assert.deepEqual(main.map(o => Object.keys(o).sort()), [["bare", "mech", "open", "top"], ["bare", "bottom", "mech", "open"]]);
  assert.equal(main[1].bottom, "C,0.7532", "the back-drill's own hole"); assert.deepEqual(openings(45), main); assert.deepEqual(openings(10), main);
});
test("IPC-D-356 and IPC-2581 read what is open where a part has a coverlay and no mask", () => {
  const items = [pad("p", 45, 5), via("v", 45, 15), via("o", 50, 5, OPEN), pad("r", 10, 5), via("w", 10, 15), {...pad("t", 10, 10, SMD), shape: "rect"}];
  const bare = more => { const b = board(items, more); return Object.fromEntries(WaffleIPC356.build(b.p, b.d, {date}).content.split(/\r?\n/).filter(l => /^3[12]7/.test(l)).map(l => [l.slice(3, 17).trim(), l.slice(72, 74)])); };
  const {t, ...drilled} = bare({one: true}); assert.deepEqual({t, ...drilled}, {p: "S0", v: "S3", o: "S0", r: "S0", w: "S3", t: "S0"});
  assert.deepEqual(bare(), {t, ...drilled}); assert.deepEqual(bare({flex: ["Top", "Inner 1"]}), {t, ...drilled}); assert.deepEqual(bare(allFlex(["Top", "Inner 1"])), {t, ...drilled}); assert.deepEqual(bare(allFlex()), drilled);
  const open = more => { const b = board(items, more), of = (tag, k) => new RegExp(k + '="([^"]*)"').exec(tag)[1];
    return [...WaffleIPC2581.build(b.p, b.d, {date}).content.matchAll(/<PhyNetPoint[^>]*>/g)].filter(([m]) => of(m, "layerRef") === "TOP").map(([m]) => [Math.round(of(m, "x")), of(m, "exposure")].join(" ")).sort(); };
  const all = open({one: true}); assert.ok(all.includes("50 EXPOSED") && all.includes("45 COVERED"));
  assert.deepEqual(open({flex: ["Top", "Inner 1"]}), all); assert.deepEqual(open(allFlex(["Top", "Inner 1"])), all);
  // A panel of such boards says the same of each.
  const b = board(items, allFlex()), d = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2}); b.p.documents.push(d);
  const panel = WafflePanel.build(b.p, d, {date, ipc356: true}).files.find(f => f.kind === "ipc356").content.split(/\r?\n/).filter(l => /^3[12]7/.test(l)).map(l => l.slice(72, 74)).sort();
  assert.deepEqual(panel, [...Object.values(drilled), ...Object.values(drilled)].sort());
});
// The points of the ODB++ netlist by net: the side it is reached from (T, D, B for both), a via (m) or a land (e), and whether
// the solder mask leaves it open: e, c (covered), s and p (open on Top or on Bottom alone).
const netlist = b => {
  const data = WaffleODBData, out = {}, names = []; let files;
  globalThis.WaffleODBData = {...data, electrical(...a) { const w = data.electrical(...a); return {...w, write(to, root) { const n = w.write(to, root); files = to; return n; }}; }};
  try { WaffleODB.build(b.p, b.d.id, {date: date.toISOString()}); } finally { globalThis.WaffleODBData = data; }
  for (const line of String([...files].find(([name]) => /cadnet\/netlist$/.test(name))[1]).split("\n")) {
    const f = line.split(" "); if (/^\$\d/.test(line)) names[f[0].slice(1)] = f[1]; else if (/^\d+ /.test(line)) out[names[f[0]]] = f.slice(4, 7).join(" ");
  }
  return out;
};
test("beside a flex with neither coverlay nor mask, the region that holds a point says what is open there", () => {
  // Covered vias and a pad with a mask opening on Top alone, on the seam, in an overlap that the rigid stack holds, and in the flex.
  const at = [["seam", 30], ["over", 31], ["flex", 45]], items = at.flatMap(([k, x]) => [via(k + "V", x, 5), pad(k + "P", x, 15, {tent: {bottom: true}})]);
  const regions = [["main", rect(0, 0, 32, 30)], ["flex", rect(30, 0, 60, 30)]], covered = {seamV: "S3", seamP: "S2", overV: "S3", overP: "S2", flexV: "S0", flexP: "S0"};
  const read = (more, bare = true) => {
    const b = board(items, more); if (bare) { const flex = b.d.stackup.substacks[0]; flex.layers = flex.layers.filter(l => l.type !== "Coverlay"); S.touch(b.d); }
    const files = build(b).files, film = end => [...files.find(f => f.name.endsWith(end)).content.matchAll(/X(\d+)Y\d+D03/g)].map(m => m[1] / 1e6);
    const codes = Object.fromEntries(WaffleIPC356.build(b.p, b.d, {date}).content.split(/\r?\n/).filter(l => /^317/.test(l)).map(l => [l.slice(3, 17).trim(), l.slice(72, 74)]));
    const points = [...WaffleIPC2581.build(b.p, b.d, {date}).content.matchAll(/<PhyNet name="(\w+)V"[^>]*>([\s\S]*?)<\/PhyNet>/g)].map(([, net, body]) => net + " " + [...body.matchAll(/exposure="(\w+)"/g)].map(e => e[1]));
    return {film: [film(".GTS"), film(".GBS")], codes, points: points.sort()};
  };
  for (const way of [regions, regions.slice().reverse()]) assert.deepEqual(read({regions: way}), {film: [[30, 31], []], codes: covered, points: ["flex EXPOSED,EXPOSED", "over COVERED,COVERED", "seam COVERED,COVERED"]});
  const touching = read(); assert.deepEqual([touching.codes.seamV, touching.codes.seamP, touching.codes.overV], ["S3", "S2", "S0"]);
  // The ODB++ netlist says the same of a pad, an open and a covered via and a pad without a hole.
  const lands = x => [pad("P" + x, x, 5), via("V" + x, x, 15), via("O" + x, x, 20, OPEN), {...pad("S" + x, x, 25, SMD), shape: "rect"}], probes = (more, bare) => {
    const b = board([...lands(10), ...lands(45)], more); if (bare) { const flex = b.d.stackup.substacks[0]; flex.layers = flex.layers.filter(l => l.type !== "Coverlay"); S.touch(b.d); } return netlist(b); };
  const masked = probes({one: true}); assert.deepEqual([masked.P45, masked.V45, masked.O45, masked.S45], ["B e e", "B m c", "B m e", "T e e"]);
  assert.deepEqual(probes({flex: ["Top", "Inner 1"]}), masked); assert.deepEqual(probes({flex: ["Top", "Inner 1"]}, true), {...masked, V45: "B m e"}, "beside a part with a mask");
  // With a coverlay on the flex, its covered via is closed.
  assert.deepEqual(read({regions}, false).codes, {...covered, flexV: "S3", flexP: "S2"});
  // Of two flexible parts the one with more layers holds the overlap: with a coverlay, closed there, though the other has none.
  const two = board([via("a", 31, 5), via("b", 45, 5)], {stacks: {one: ["Top", ...INNER], two: INNER}, regions: [["two", rect(30, 0, 60, 30)], ["one", rect(0, 0, 32, 30)]]}), low = two.d.stackup.substacks[1];
  low.layers = low.layers.filter(l => l.type !== "Coverlay"); S.touch(two.d);
  assert.deepEqual([..."ab"].map(id => FO.exposedAt(FO.analyse(two.p, two.d, {}), "Top")([two.d.items.find(i => i.id === id).x, 5])), [false, true]);
});
test("IPC-2581 has a net point for each face that the land of a hole shows on, on the layer that lies there", () => {
  // Side by side the rigid part, Inner 1 and Inner 2, Top and Inner 2, and Inner 1 alone: a pad, a covered and an open via in each.
  const stacks = {flex: INNER, gap: ["Top", "Inner 2"], one: ["Inner 1"]}, regions = ["main", "flex", "gap", "one"].map((stack, k) => [stack, rect(15 * k, 0, 15 * k + 15, 30)]);
  const at = {main: 7, flex: 22, gap: 37, one: 52}, items = Object.entries(at).flatMap(([k, x]) => [pad(k + "P", x, 5), via(k + "V", x, 12), via(k + "O", x, 19, OPEN)]);
  const read = (list, more) => { const b = board(list, more), out = {}; for (const [, net, body] of WaffleIPC2581.build(b.p, b.d, {date}).content.matchAll(/<PhyNet name="(\w+)"[^>]*>([\s\S]*?)<\/PhyNet>/g))
    out[net] = [...body.matchAll(/layerRef="(\w+)"[^>]*exposure="(\w)/g)].map(m => m[1] + " " + m[2]).join(", "); return out; };
  const want = {}; for (const [k, layers] of Object.entries({main: ["TOP", "BOTTOM"], flex: ["INNER_1", "INNER_2"], gap: ["TOP", "INNER_2"], one: ["INNER_1"]}))
    for (const [kind, open] of [["P", "E"], ["V", "C"], ["O", "E"]]) want[k + kind] = layers.map(l => l + " " + open).join(", ");
  assert.deepEqual(read(items, {stacks, regions}), want);
  assert.deepEqual(read(items, {one: true}), Object.fromEntries(Object.keys(want).map(k => [k, want["main" + k.at(-1)]])));
  // A board made of Inner 1 and Inner 2 alone, and a panel of two.
  const b = board([pad("p", 45, 5), via("v", 45, 15)], allFlex()), d = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2}); assert.deepEqual(read(b.d.items, allFlex()), {p: want.flexP, v: want.flexV}); b.p.documents.push(d);
  assert.equal(WaffleIPC2581.build(b.p, d, {date, model: WafflePanel.analyse(b.p, d)}).content.match(/<PhyNetPoint/g).length, 8);
  // The hole's centre picks the region, also for a land that lies in the rigid part, where Inner 1 is covered; a pad without a hole on an inner layer is exposed only where it is opened.
  assert.deepEqual(read([pad("p", 30.4, 5, {stackMode: "full", padStack: {"Inner 1": {x: 29.6}, "Inner 2": {}}}), pad("s", 45, 15, {drill: 0, layer: "Inner 1"})]), {p: "INNER_1 C, INNER_2 E", s: "INNER_1 C"});
});
test("a drilled pad that is drawn on one layer its part lacks is said, by the outputs and by the rule check", () => {
  const told = (item, more) => { const b = board([item], more); return [build(b).warnings.some(w => /without any of their copper layers/.test(w)), check(b).some(v => v.type === "flexLayers" && v.id === item.id)]; };
  for (const [item, says] of [[pad("p", 45, 15, {layer: "Top"}), true], [pad("u", 45, 15, {layer: "Top", plated: false}), true], [pad("i", 45, 15, {layer: "Inner 1"}), false], [pad("m", 45, 15), false]]) {
    assert.deepEqual(told(item), [says, says], item.id); assert.deepEqual(told(item, {one: true}), [false, false], item.id);
  }
  assert.equal(told(pad("hole", 45, 15, {plated: false, w: .6, h: .6}))[0], false, "a hole without a land loses none");
});
const drillRows = (b, o = {}) => {
  const model = FO.analyse(b.p, b.d, {}), g = WaffleDrawingFab.analyzeDrills(model.model || model, b.d, S.get(b.d, b.defs));
  return WaffleDrawingFab.drillTableData({drill: g.drill.map((x, i) => ({symbol: i, ...x})), backdrillGroups: [], model: model.model || model}, o).rows.map(r => r.slice(1).join(" | "));
};
test("the layers a drill file names do not depend on which hole comes first, with a drilled pad on a layer that is no copper", () => {
  const bare = {plated: false, number: "", w: 1.6, h: 1.6, drill: .3}, mech = {layer: "Mechanical 1", drill: .3};
  for (const [kind, holes] of [["Plated", [via("a", 45, 5), pad("m", 45, 12, mech)]], ["NonPlated", [pad("a", 45, 5, bare, ""), pad("m", 45, 12, {...bare, ...mech}, "")]]]) for (const items of [holes, [...holes].reverse(), [holes[1]]]) for (const one of [false, true]) {
    const b = board(items, {one}), r = build(b), said = [kind, items.map(i => i.id), one].join(" "), [lo, hi] = one ? [1, 4] : [2, 3], names = ["Top", "Inner 1", "Inner 2", "Bottom"], from = names[lo - 1], to = names[hi - 1];
    const files = r.files.filter(f => /\.TXT$/.test(f.name) && /TF\.FileFunction/.test(f.content));
    assert.deepEqual(files.map(f => [f.content.match(/FileFunction,([^\n]*)/)[1], f.content.match(/;LAYER_PAIR=([^\n]*)/)[1], f.content.match(/^X/gm).length]), [[`${kind},${lo},${hi},${kind === "Plated" ? "PTH" : "NPTH"}`, from + " - " + to, items.length]], said);
    const span = WaffleIPC2581.build(b.p, b.d, {date}).content.match(/<Layer name="DRILL[^>]*>\s*<Span ([^>]*)\/>/)[1].trim(), key = l => l.toUpperCase().replace(" ", "_");
    assert.equal(span, `fromLayer="${key(from)}" toLayer="${key(to)}"`, said);
    assert.deepEqual(drillRows(b).map(r => r.split(" | ").slice(1, 4).join(" ")), [`L${lo}-L${hi} ${kind === "Plated" ? "Plated" : "Non-plated"} ${items.length}`], said);
  }
});
test("a drill file names the layers its region has of the span that is drilled, whatever layers its first hole was drawn on", () => {
  const three = allFlex(["Top", ...INNER]), odd = (fromLayer, toLayer) => via("odd", 45, 10, {fromLayer, toLayer});
  for (const [said, holes, o, names] of [["one layer left", [odd("Top", "Inner 1"), via("t", 45, 20)], allFlex(), [1, 2]], ["one left at the other end", [odd("Inner 2", "Bottom"), via("t", 45, 20)], three, [1, 3]],
    ["two layers left", [odd("Inner 1", "Bottom"), via("t", 45, 20)], three, [1, 3]], ["a pad with a span", [pad("odd", 45, 10, {fromLayer: "Top", toLayer: "Inner 1"}), {...odd("Top", "Inner 1"), id: "t", y: 20}], {}, [2, 2]]])
    for (const items of [holes, [...holes].reverse(), [holes[0]]]) {
      const b = board(items, o), files = build(b).files.filter(f => /\.TXT$/.test(f.name) && /TF\.FileFunction/.test(f.content)), order = said + ": " + items.map(i => i.id);
      assert.deepEqual(files.map(f => [f.content.match(/FileFunction,\w+,(\d+),(\d+)/).slice(1).map(Number), f.content.match(/^X/gm).length]), [[names, items.length]], order);
      const model = FO.analyse(b.p, b.d, {}), stack = (model.model || model).stack, [from, to] = names.map(n => stack[n - 1].toUpperCase().replace(" ", "_"));
      assert.equal(WaffleIPC2581.build(b.p, b.d, {date}).content.match(/<Layer name="DRILL[^>]*>\s*<Span ([^>]*)\/>/)[1].trim(), `fromLayer="${from}" toLayer="${to}"`, order);
      assert.ok(WaffleODB.build(b.p, b.d.id, {date: date.toISOString()}).bytes.length, order);
    }
});
test("the drill table has one row for one drill", () => {
  const b = board([via("a", 10, 5), via("b", 45, 5), via("c", 10, 12, {fromLayer: "Inner 1", toLayer: "Inner 2"}), via("d", 45, 12, {fromLayer: "Inner 1", toLayer: "Inner 2"}), via("e", 10, 20, {fromLayer: "Top", toLayer: "Inner 2"}), via("f", 45, 20, {fromLayer: "Top", toLayer: "Inner 2"})]);
  assert.deepEqual(drillRows(b).map(r => r.split(" | ").slice(1, 4).join(" ")), ["L1-L4 Plated 1", "L2-L3 Plated 1", "L1-L3 Blind (PTH) 1", "L2-L3 Blind (PTH) 1", "L2-L3 Buried (PTH) 2"]);
  assert.deepEqual(drillRows(b, {layerPairs: false}).map(r => r.split(" | ")[1]), ["2", "2", "2"], "without the pairs, those of the holes as drawn");
});

// ---------------------------------------------------------------- rule check and connectivity
const found = (b, type) => check(b).filter(v => v.type === type);
test("the rule check measures no land that is not there, and the bore of a hole over the seam", () => {
  const beside = (layer, more) => found(board([track("t", layer, "X", [[29.8, 12], [29.8, 18]], .1), via("v", 30.2, 15)], more), "clearance").length;
  assert.deepEqual([beside("Top"), beside("Inner 1"), beside("Top", {one: true})], [0, 1, 1]);
  // Bore from 29.9: it takes the rigid part's Top copper although the hole has no land there.
  assert.equal(found(board([track("t", "Top", "X", [[29.8, 6], [29.8, 24]]), via("v", 30.05, 15)]), "clearance").length, 1, "the wall of the bore");
  for (const hole of [pad("h", 30.2, 15), comp("h", "PTH", 30.2, 15), pad("h", 30.9, 15, {w: 3, slotLength: 2})]) assert.deepEqual([29.75, 29.5].map(x => found(board([track("t", "Top", "X", [[x, 6], [x, 24]]), hole]), "clearance").length), [1, 0], "the wall of a pad's hole, and its land");
  assert.equal(found(board([track("t", "Top", "X", [[29.8, 6], [29.8, 24]]), via("v", 30.4, 15)]), "clearance").length, 0);
  // The ring of a small land on a layer the region lacks is nobody's.
  const ring = via("v", 45, 5, {stackMode: "full", padStack: {Top: {diameter: .32}, "Inner 1": {diameter: .6}, "Inner 2": {diameter: .6}, Bottom: {diameter: .32}}});
  assert.deepEqual([found(board([ring]), "annularRing").length, found(board([ring], {one: true}), "annularRing").length], [0, 1]);
  const keepout = {id: "k", kind: "graphic", keepout: true, layer: "Top", points: rect(44, 14, 46, 16), closed: true, fill: true, width: 0};
  for (const item of [via("v", 45, 15), pad("p", 45, 15)]) assert.deepEqual([board([keepout, item]), board([keepout, item], {one: true})].map(b => check(b).filter(v => /keep-out/i.test(v.title)).length > 0), [false, true], item.kind);
});
test("a test point has the faces its hole has a land on", () => {
  const asked = {fabTestpoint: "Top", assyTestpoint: "Top"}, points = {via: via("t", 45, 5, asked), pad: pad("t", 45, 5, asked), pin: comp("t", "PTH", 45, 5, {padFabTestpoints: {1: "Top"}, padAssyTestpoints: {1: "Top"}})};
  const told = (type, item, one, sides) => { const b = board([item], {one}), rule = {...WaffleRules.make(type, type, {id: "t"}), enabled: true, ...sides}; return WaffleRules.drc(b.d, b.defs, {...WaffleRules.create(), list: [rule]}, {types: [type]}).violations.map(v => v.detail); };
  for (const [name, item] of Object.entries(points)) {
    // A Top test point where Top is not allowed is found only where the hole has a land on Top; without one, assembly says so as well.
    const style = (type, one) => told(type, item, one, {allowTop: false, allowBottom: true});
    assert.deepEqual([style("fabricationTestpoint").length, style("fabricationTestpoint", true).length], [0, 1], name);
    assert.deepEqual([style("assemblyTestpoint"), style("assemblyTestpoint", true)].map(l => l.filter(t => /no copper land on Top/.test(t)).length), [1, 0], name);
    for (const type of ["fabricationTestpointUsage", "assemblyTestpointUsage"]) assert.deepEqual([false, true].map(one => told(type, item, one, {allowTop: true, allowBottom: false}).length), [1, 0], type + " " + name);
  }
});
test("a hole is reported when its region leaves it nothing to join, and not when it is joined there", () => {
  const says = (items, more) => found(board(items, more), "flexLayers").map(v => v.id).sort();
  assert.deepEqual(says([via("through", 45, 5), pad("pin", 45, 12), via("blind", 45, 18, {fromLayer: "Top", toLayer: "Inner 1"})]), ["blind"]);
  assert.deepEqual(says([via("through", 45, 5), pad("pin", 45, 12)], {flex: ["Inner 1"]}), ["through"], "a pad on a one-layer flex is a pad on one layer");
  assert.deepEqual(says([via("bare", 45, 5, {fromLayer: "Top", toLayer: "Inner 1"})], {flex: ["Bottom"]}), ["bare"]);
});
test("a hole on the line between two regions, or near the edge of an overlap, is reported as one beside it, whichever side lacks the layers", () => {
  const left = rect(0, 0, 30, 30), right = rect(30, 0, 60, 30), slant = [[[0, 0], [25, 0], [35, 30], [0, 30]], [[25, 0], [60, 0], [60, 30], [35, 30]]];
  const says = (item, regions) => found(board([item], {regions}), "flexLayers").map(v => v.check).sort();
  const sides = {right: [["main", left], ["flex", right]], left: [["flex", left], ["main", right]], above: [["main", rect(0, 0, 60, 15)], ["flex", rect(0, 15, 60, 30)]], below: [["flex", rect(0, 0, 60, 15)], ["main", rect(0, 15, 60, 30)]],
    slanted: [["main", slant[0]], ["flex", slant[1]]]};
  for (const [side, regions] of Object.entries(sides)) for (const way of [regions, regions.slice().reverse()])
    assert.deepEqual([via("h", 30, 15), pad("h", 30, 15), comp("h", "PTH", 30, 15), pad("h", 30, 15, {slotLength: 2, w: 3, h: 1})].map(i => says(i, way)), [["bore", "via"], ["bore"], ["bore"], ["bore"]], "flex " + side);
  // The rigid part lies 2 mm over the flex and holds what both have: the edge of the flex under it is nothing to a hole there.
  const over = [["main", rect(0, 0, 32, 30)], ["flex", right]];
  assert.deepEqual([30, 31, 31.65, 31.8, 31.9, 32, 32.1, 32.2].map(x => says(via("h", x, 15), over)), [[], [], [], ["via"], ["bore", "via"], ["bore", "via"], ["bore"], []]);
  assert.deepEqual([30.5, 31.1].map(x => says(pad("h", x, 15, {slotLength: 2, w: 3, h: 1}), over)), [[], ["bore"]], "a slot by its whole length");
  // A flex under the whole board: the hole beside the rigid part stays in the flex, and still reaches the part that holds before it.
  const under = [["flex", rect(0, 0, 60, 30)], ["main", right]];
  assert.deepEqual([29.5, 29.9, 30.2, 30.4].map(x => says(via("h", x, 15), under)), [[], ["bore"], ["via"], []]);
  // Board area that no region covers has the main stack.
  assert.deepEqual([25, 29.75, 29.9, 30.2].map(x => says(via("h", x, 15), [["flex", rect(0, 0, 20, 30)], ["flex", right]])), [[], ["via"], ["bore", "via"], []]);
});
test("a via of a component that its region leaves no layer is reported once, and the rings of a via are those of its region's layers", () => {
  const blind = {id: "BLIND", name: "BLIND", prefix: "U", pins: [{number: "1", name: "1", x: 0, y: 0, side: "left"}], shapes: [], footprint: {name: "BLIND", shapes: [], pads: [{number: "1", kind: "via", layer: "Multi", x: 0, y: 0, w: .6, h: .6, diameter: .6, drill: .3, fromLayer: "Top", toLayer: "Inner 1"}]}};
  const says = flex => { const b = board([comp("U", "BLIND", 45, 15)], {flex, library: [...LIBRARY, blind]}); return check(b).filter(v => ["annularRing", "flexLayers"].includes(v.type)).map(v => v.type); };
  assert.deepEqual([says(["Bottom"]), says(["Top", "Inner 1"])], [["flexLayers"], []]);
  const rings = (item, one) => { const b = board([item], {one}); return WaffleViaStack.validate(b.d.items[0], b.d, {defs: b.defs}).rings.map(r => r.layer); }, every = ["Top", ...INNER, "Bottom"];
  assert.deepEqual([rings(via("v", 45, 5)), rings(via("v", 10, 5)), rings(via("v", 45, 5), true)], [INNER, every, every]);
});
test("connectivity joins the layers the region has", () => {
  const b = board([track("a", "Top", "N", [[10, 15], [29.95, 15]]), track("b", "Bottom", "N", [[10, 15], [29.95, 15]]), track("c", "Inner 1", "N", [[10, 15], [29.95, 15]]), via("v", 30.2, 15, {}, "N")]);
  assert.equal(nets(b).N, 3, "Top and Bottom are not joined by a hole in the flex");
  assert.equal(nets(board(b.d.items, {one: true})).N, 1);
  const shorted = layer => WaffleConnectivity.inspect(...(x => [x.d, x.defs, undefined, {project: x.p}])(board([track("t", layer, "X", [[10, 15], [29.95, 15]]), via("v", 30.2, 15)]))).nets.some(n => n.shorted);
  assert.deepEqual([shorted("Top"), shorted("Inner 1")], [false, true]);
});
test("live connectivity and the online rule check follow a seam that moves", () => {
  const b = board([track("a", "Top", "N", [[10, 15], [45, 15]]), track("b", "Bottom", "N", [[45, 15], [20, 15]]), via("v", 45, 15, {}, "N"), track("x", "Top", "X", [[45.45, 12], [45.45, 18]])]);
  const live = () => WaffleConnectivityLive.inspect(b.d, b.defs, undefined, {project: b.p}).nets.find(n => n.name === "N").islands, online = WaffleDRCOnline.create();
  const both = () => { const r = online.update(b.d, b.defs, rules(b), {project: b.p, to: undefined}); return r.violations.filter(v => v.type === "clearance").length; };
  const full = () => [nets(b).N, found(b, "clearance").length];
  for (const [from, to] of [[30, 30], [30, 50], [50, 30]]) { moveSeam(b, from, to); assert.deepEqual([live(), both()], full(), `seam at ${to}`); }
  assert.notEqual(nets(b).N, 1); moveSeam(b, 30, 50); assert.equal(live(), 1);
});

test("legend, and the webs and tracks beside an opening, are measured to a coverlay's where there is no mask", () => {
  const smd = (id, x, y, layer) => ({...pad(id, x, y, {drill: 0, layer}), shape: "rect", w: 1, h: 1});
  const items = [smd("a", 45, 15, "Top"), smd("b", 46.3, 15, "Top"), track("t", "Top", "X", [[44.4, 10], [44.4, 20]], .1), {id: "g", kind: "graphic", layer: "Silk", points: [[40, 15.5], [50, 15.5]], width: .2}];
  const said = more => { const b = board(items, more); if (more.bare) { const f = b.d.stackup.substacks[0]; f.layers = f.layers.filter(l => l.type !== "Coverlay"); S.touch(b.d); }
    return [found(b, "silkToMask"), WaffleDFM.run(b.d, b.defs, {maskWeb: .25, maskToTrace: .2}, {project: b.p, checks: ["maskWeb", "maskTrace"]}).issues]; };
  const pairs = ([drc, dfm]) => [...drc, ...dfm].map(v => [v.type || v.check, v.id, v.otherId].join(" ")).sort(), one = said({one: true}), flex = said({flex: ["Top", "Inner 1"]});
  assert.deepEqual(pairs(flex), pairs(one)); assert.deepEqual(pairs(one), ["maskTrace t a", "maskWeb a b", "silkToMask g a", "silkToMask g b"]);
  for (const text of [...flex[0].map(v => v.title), ...flex[1].map(v => v.text)]) assert.match(text, /coverlay/);
  assert.deepEqual(said({flex: ["Top", "Inner 1"], bare: true}), [[], []], "neither a mask nor a coverlay");
  // The opening grows by the Flex Build rule, beside a line and beside a text.
  for (const legend of [{id: "g", kind: "graphic", layer: "Silk", points: [[40, 15.95], [50, 15.95]], width: .2}, {id: "g", kind: "label", layer: "Silk", text: "HHHH", x: 45, y: 16.9, size: 1, align: "center"}]) {
    const grown = coverlayExpansion => { const b = board([smd("a", 45, 15, "Top"), legend], {flex: ["Top", "Inner 1"]}), book = copy(rules(b)); book.list.find(r => r.type === "flexBuild").coverlayExpansion = coverlayExpansion;
      WaffleRules.store(b.d, b.p, book); S.touch(b.d); return found(b, "silkToMask").map(v => [v.title.includes("coverlay opening of "), v.actual > 0]); };
    assert.deepEqual([grown(.05), grown(.3)], [[], [[true, true]]], legend.kind);
  }
  // The Solder Mask Sliver rule is about masks: Flex Build checks the webs of a coverlay.
  const web = more => { const b = board(items, more), rule = WaffleRules.make("solderMaskSliver", "Web", {id: "web", min: .25}); return WaffleRules.drc(b.d, b.defs, {...WaffleRules.create(), list: [rule]}, {types: ["solderMaskSliver"]}).violations.length; };
  assert.deepEqual([web({one: true}), web({flex: ["Top", "Inner 1"]})], [1, 0]);
});

test("the rule check reads a coverlay opening just where the coverlay's film has one, also for a pad on a layer the region has not", () => {
  const legend = {id: "g", kind: "label", layer: "Silk", text: "HHHH", x: 45, y: 15, size: 1, align: "center"}, seen = [];
  for (const flex of [INNER, ["Top", "Inner 1"], ["Inner 1", "Bottom"]]) for (const layer of ["Top", "Bottom", "Inner 1", "Multi"]) for (const drill of layer === "Multi" ? [0, .8] : [0]) {
    const b = board([{...pad("a", 45, 15, {drill, layer}), shape: "rect", w: 1, h: 1}, legend], {flex});
    const film = RF.fabLayers(b.d, b.defs, {project: b.p}).layers.find(l => l.key === "Top coverlay").features.some(f => f.rings.length > 1);
    assert.equal(found(b, "silkToMask").length > 0, film, [flex, layer, drill].join(" ")); seen.push(film);
  }
  assert.ok(seen.includes(true) && seen.includes(false));
});

// ---------------------------------------------------------------- pours
const flat = q => { let s = 0; for (let i = 0, n = q.length, j = n - 2; i < n; j = i, i += 2) s += q[j] * q[i + 1] - q[i] * q[j + 1]; return Math.abs(s / 2); };
const fill = b => { P.apply(b.d, b.defs, {project: b.p, reuse: false}); return (b.d.pcbDrawing?.pours || []).reduce((s, r) => s + P.rings(r).reduce((a, q, k) => a + (k ? -1 : 1) * flat(q), 0), 0); };
test("a pour keeps clear of a bore over the seam and not of a land that is not there", () => {
  const over = (layer, x, net = "X", ring = rect(1, 1, 59, 29)) => { const items = [pour("p", layer, net, ring)], none = fill(board(items)); return none - fill(board([...items, via("G", x, 15)])); };
  assert.equal(over("Top", 30.4), 0, "the land over the seam takes nothing: the bore is .25 mm away");
  assert.ok(over("Top", 30.05) > .05, "the bore keeps its clearance in the rigid part");
  near(over("Top", 45), 0, 1e-9, "deep in the flex there is no Top");
  assert.ok(over("Inner 1", 30.2) > .5);
  assert.ok(over("Top", 30.05, "G") > 0, "its own net's pour does not run into the bore either");
  near(over("Top", 30.4, "X", rect(1, 1, 30, 29)), 0, 1e-9, "a pour drawn to the seam");
});
test("the gap a pour keeps from the wall of a hole over the seam is the one the rule check asks for", () => {
  const holes = {via: via("h", 30.05, 15, {}, "H"), pad: pad("h", 30.2, 15, {}, "H"), pin: comp("h", "PTH", 30.2, 15, {}, "H"), unplated: pad("h", 30.2, 15, {plated: false}, "H"), "no layer left": via("h", 30.05, 15, {fromLayer: "Top", toLayer: "Inner 1"}, "H")};
  const poured = {};
  for (const origin of [null, {kind: "import", tool: "Altium", board: "board", record: 1}]) for (const [name, hole] of Object.entries(holes)) {
    const b = board([hole, pour("p", "Top", "X", undefined, {clearance: undefined})], name === "no layer left" ? {flex: ["Inner 2"]} : {}), book = copy(rules(b)), rule = book.list.find(r => r.type === "clearance");
    rule.objects = {"via-poly": .5, "th-poly": .45}; WaffleRules.store(b.d, b.p, book, origin ? new Map([[rule.id, {boards: ["board"], origin}]]) : undefined); S.touch(b.d); (poured[name] ??= []).push(fill(b));
    assert.deepEqual(check(b).filter(v => /clearance|short/i.test(v.type)).map(v => [v.type, v.actual, v.required]), [], name + (origin ? ", an imported rule" : ""));
  }
  for (const [name, [plain, imported]] of Object.entries(poured)) assert.equal(imported, plain, name + ": the wall keeps one gap under every rule");
  { const b = board([holes.unplated, pour("p", "Top", "X", undefined, {clearance: undefined})]); assert.ok(poured.unplated[0] === fill(b) && poured.pad[0] < poured.unplated[0] - .05, "that of plated pads and vias too, which an unplated hole does not keep"); }
});
test("a pour keeps the gap of a rule for the hole's net from its wall over the seam", () => {
  for (const [name, hole] of Object.entries({pad: pad("h", 30.2, 15, {}, "H"), pin: comp("h", "PTH", 30.2, 15, {}, "H"), via: via("h", 30.05, 15, {}, "H")})) {
    const b = board([hole, pour("p", "Top", "X", rect(1, 1, 29.9, 29), {clearance: undefined})]), book = copy(rules(b)), plain = book.list.find(r => r.type === "clearance");
    book.list.unshift({...copy(plain), id: "net", name: "Net", priority: 1, gap: .9, scope: {languageVersion: 1, source: 'object in net "H"'}});
    WaffleRules.store(b.d, b.p, book); S.touch(b.d); assert.ok(fill(b) > 0);
    assert.deepEqual(check(b).filter(v => /clearance|short/i.test(v.type)).map(v => [v.type, v.actual, v.required]), [], name);
  }
});
test("a pour and the rule check ask one rule of a via whose region lacks some of its layers", () => {
  const scoped = (b, source, gap, base) => { const book = copy(rules(b)), plain = book.list.find(r => r.type === "clearance"); book.list.unshift({...copy(plain), id: "own", name: "Own", priority: 1, gap, scope: {languageVersion: 1, source}}); plain.gap = base; WaffleRules.store(b.d, b.p, book); S.touch(b.d); return b; };
  const seen = b => WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations.map(v => [v.what, +v.actual.toFixed(3), v.required]);
  const LIB = more => [...LIBRARY, {...copy(LIBRARY[0]), id: "VIA", name: "VIA", footprint: {name: "VIA", shapes: [], pads: [{kind: "via", number: "1", layer: "Multi", x: 0, y: 0, w: 1.2, h: 1.2, diameter: 1.2, drill: .6, ...more}]}}];
  const hole = (part, x, more = {}) => part ? comp("h", "VIA", x, 15, {}, "H") : via("h", x, 15, {diameter: 1.2, drill: .6, ...more}, "H");
  for (const part of [false, true]) {
    // On each layer of its lands alone, though it is drilled through all of them.
    for (const source of ["object on layer 'Inner 2'", "object where multilayer", "via where multilayer", "object on layer 'Bottom'"]) for (const [gap, base] of [[.12, .3], [.5, .2]]) {
      const b = scoped(board([hole(part, 45), pour("p", "Inner 2", "X", undefined, {clearance: undefined})], {library: LIB()}), source, gap, base); assert.ok(fill(b) > 0);
      assert.deepEqual(seen(b), [], `${source}, ${gap} over ${base}, in a part ${part}`);
      if (gap < base) continue;
      b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(45.9, 14, 48, 16)], "Inner 2", "X", {source: "altium"})]};
      assert.deepEqual(seen(b), source.includes("Inner 2") ? [["Pour clearance", .3, .5]] : [], `copper of a file, ${source}, in a part ${part}`);
    }
    // The wall of a pad drawn on a layer the region lacks is on that layer alone.
    for (const [gap, base] of [[.12, .3], [.5, .2]]) {
      const b = scoped(board([pad("h", 30.2, 15, {layer: "Top"}, "H"), pour("p", "Top", "X", undefined, {clearance: undefined})]), "object on layer 'Bottom'", gap, base); assert.ok(fill(b) > 0);
      assert.deepEqual(seen(b), [], `a pad on Top, ${gap} over ${base} on Bottom`);
    }
    // Over the seam its hole has its net where the region lacks the layer, back-drilled there or not.
    for (const net of ["X", ""]) for (const [gap, base] of [[.12, .3], [.5, .2]]) {
      const more = {stackMode: "full", padStack: {Top: {diameter: 1.3}}, backdrill: {from: "bottom", toLayer: "Inner 2", diameter: .8}};
      const b = scoped(board([hole(part, 30.2, more), pour("p", "Bottom", net, undefined, {clearance: undefined})], {library: LIB(more)}), "object where net.name = 'H'", gap, base); assert.ok(fill(b) > 0);
      assert.deepEqual(seen(b), [], `back-drilled at the seam, a pour of ${net || "no net"}, ${gap} over ${base}, in a part ${part}`);
    }
  }
  // Over the seam under a Multi-Layer rule: a plain via, a back-drilled stacked via of a part, and an unplated pad.
  const back = {stackMode: "full", padStack: {Top: {diameter: 1.3}}, backdrill: {from: "bottom", toLayer: "Inner 2", diameter: .8}};
  for (const [name, item, gap, base, lib] of [["plain via", via("h", 30.2, 15, {diameter: 1.2, drill: .6}, "H"), .5, .2], ["back-drilled part via", comp("h", "VIA", 30.2, 15, {}, "H"), .5, .2, LIB(back)], ["unplated pad", pad("h", 30.2, 15, {plated: false}, "H"), .12, .3]]) {
    const b = scoped(board([item, pour("p", "Bottom", "X", undefined, {clearance: undefined})], lib ? {library: lib} : {}), "object where multilayer", gap, base); assert.ok(fill(b) > 0);
    assert.deepEqual(seen(b), [], `multilayer over the seam, ${name}`);
  }
});
// (The signatures are those the version before gave the pour, which took the rule for another layer there.)
test("a rule by layer reads the wall of a pad drawn on a layer its region lacks as on that layer", () => {
  const before = {X: "5:440e92e3227b2307", H: "5:5a2749d316260517"}, made = net => {
    const b = board([pad("h", 30.2, 15, {layer: "Top"}, "H"), pour("p", "Top", net, undefined, {clearance: undefined})]), book = copy(rules(b)), plain = book.list.find(r => r.type === "clearance");
    book.list = [Object.assign(plain, {id: "all", objects: {"poly-hole": 1.2}})]; book.list.unshift({...copy(plain), id: "low", name: "Bottom", priority: 1, objects: {}, gap: .4, scope: {languageVersion: 1, source: 'object on layer "Bottom"'}});
    WaffleRules.store(b.d, b.p, book); S.touch(b.d); return b;
  };
  for (const net of ["X", "H"]) {
    const b = made(net), sign = b => P.polygonSignatures(b.d, b.defs, {project: b.p}).p; assert.ok(fill(b) > 0);
    assert.deepEqual(check(b).filter(v => /clearance|short/i.test(v.type)).map(v => [v.type, v.actual, v.required]), [], net);
    assert.notEqual(P.polygonSignatures(b.d, b.defs, {project: b.p, signatureVersion: 5}).p, before[net], net + ": copper from before reads stale");
    moveSeam(b, 30, 50); const p = copy(b.p); assert.equal(sign(b), sign({p, d: p.documents.find(x => x.kind === "pcb"), defs: b.defs}), net + ": the seam moves, as in the project opened again");
  }
});
test("a rule by layer finds each land of a hole in the flex on its own layer, and all of them where every layer is", () => {
  const holes = {pad: pad("h", 45, 15, {}, "H"), pin: comp("h", "PTH", 45, 15, {}, "H"), via: via("h", 45, 15, {diameter: 1.2, drill: .6}, "H")}, before = {pad: "5:f6000c1558c17055", pin: "5:57e65f610ce55ca9", via: "5:3f08d494b9d663d4"};
  for (const [name, hole] of Object.entries(holes)) for (const [low, all] of [[.4, 1.2], [1.2, .4]]) for (const one of [false, true]) {
    const b = board([hole, pour("p", "Inner 1", "X", undefined, {clearance: undefined})], {one}), book = copy(rules(b)), plain = book.list.find(r => r.type === "clearance"), says = name + (one ? " on one stack" : "") + ", " + low + " on Inner 2";
    book.list = [{...copy(plain), id: "low", name: "Inner 2", priority: 1, gap: low, scope: {languageVersion: 1, source: 'object on layer "Inner 2"'}}, Object.assign(plain, {id: "all", gap: all, priority: 2})];
    WaffleRules.store(b.d, b.p, book); S.touch(b.d); assert.ok(fill(b) > 0);
    let from = Infinity; for (const r of b.d.pcbDrawing.pours) for (const q of P.rings(r)) { const f = [...q].flat(); for (let i = 0; i < f.length; i += 2) from = Math.min(from, Math.hypot(f[i] - 45, f[i + 1] - 15)); }
    near(from, .6 + (one ? low : all), .02, says);
    assert.deepEqual(check(b).filter(v => /clearance|short/i.test(v.type)).map(v => [v.type, v.actual, v.required]), [], says);
    const sign = b => P.polygonSignatures(b.d, b.defs, {project: b.p, signatureVersion: 5}).p;
    if (!one && low < all) assert.notEqual(sign(b), before[name], says + ": copper from before reads stale");
  }
});
test("a pour too close to the wall of a hole its region leaves no layer is reported once", () => {
  const blind = {fromLayer: "Top", toLayer: "Inner 1"}, b = board([via("h", 40, 15, blind, "H"), pour("p", "Top", "X", rect(1, 1, 29.95, 29))], {flex: ["Inner 2"]});
  fill(b); b.d.items[0].x = 30.2; S.touch(b.d); // (moved beside the stored copper)
  assert.deepEqual(check(b).filter(v => /clearance|short/i.test(v.type)).map(v => [v.type, v.what]), [["pourClearance", "Hole clearance"]]);
});
// polygonSignatures of the version before the regions were asked, for one pour and one hole: the copper it stored
// reads stale once where a land is gone that reached it, and nowhere else.
const SIGNED = {
  "Top X to bare": ["5:c7ebf42b0ca125b7", "5:c7ebf42b0ca125b7"], "Top X all bare": ["5:6b3d62775b33d3c5", "5:7d0cf42bffe425b7"], "Top G all bare": ["5:896f37ec7f1f167a", "5:2269516663e87828"], // (No land as drawn.)
  "Top X to over": ["5:3bb9f6dd3ddb98e9", "5:3bb9f6dd3ddb98e9"], "Top X to bore": ["5:0967d4fd463b78e9", "5:0967d4fd463b78e9"], "Top X to undrilled": ["5:431438dce15cc2b0", "5:431438dce15cc2b0"],
  "Top X to deep": ["5:3c5dadb0aec378d6", "5:3c5dadb0aec378d6"], "Top X to left": ["5:b4749ee0b08a5c5c", "5:b4749ee0b08a5c5c"], "Top X short over": ["5:39765a9d3d255969", "5:39765a9d3d255969"],
  "Top X short bore": ["5:1ce988bdb02d1c69", "5:1ce988bdb02d1c69"], "Top X short undrilled": ["5:7f4f851c9fd03f30", "5:7f4f851c9fd03f30"], "Top X short deep": ["5:88d9cd7003103d56", "5:88d9cd7003103d56"],
  "Top X short left": ["5:a501b6a010b488dc", "5:a501b6a010b488dc"], "Top X all over": ["5:2f3ee3e9788486db", "5:51f6f6dd403298e9"], "Top X all bore": ["5:06289dc90e8ee6db", "5:bec6d4fdccb078e9"],
  "Top X all undrilled": ["5:da7c78e255f348e2", "5:b8d338dc6691c2b0"], "Top X all deep": ["5:1dc123fdc69ecd67", "5:8604bad9a4870a95"], "Top X all left": ["5:d741ce8e0155fc0e", "5:abe39ee0e60f5c5c"],
  "Top G to over": ["5:b36e8620605f2976", "5:b36e8620605f2976"], "Top G to bore": ["5:7bec0530ce227876", "5:7bec0530ce227876"], "Top G to undrilled": ["5:f96654a13c993faf", "5:f96654a13c993faf"],
  "Top G to deep": ["5:585b4b7188ba2509", "5:585b4b7188ba2509"], "Top G to left": ["5:0c165cad74a80983", "5:0c165cad74a80983"], "Top G short over": ["5:b6805cb079f33976", "5:b6805cb079f33976"],
  "Top G short bore": ["5:5b214cc0e1cfe876", "5:5b214cc0e1cfe876"], "Top G short undrilled": ["5:9fe609d15a910faf", "5:9fe609d15a910faf"], "Top G short deep": ["5:22f5a0613b3e3509", "5:22f5a0613b3e3509"],
  "Top G short left": ["5:d42b905d031c3983", "5:d42b905d031c3983"], "Top G all over": ["5:43d6b9ce047196e4", "5:5381862048262976"], "Top G all bore": ["5:c9abb99e2e83a5e4", "5:39590530bf6f7876"],
  "Top G all undrilled": ["5:f0b4b3d519c084dd", "5:60f754a181e23faf"], "Top G all deep": ["5:5427d87a5ffec858", "5:f3d11d44fa2d4eca"], "Top G all left": ["5:74b869b977556d31", "5:f8d75cadef990983"],
  "Inner_1 X all over": ["5:01ff1369a9dc0a29", "5:01ff1369a9dc0a29"], "Inner_1 X all bore": ["5:bdd30ac907209a29", "5:bdd30ac907209a29"], "Inner_1 X all undrilled": ["5:300fc9c8b2a0d470", "5:300fc9c8b2a0d470"],
  "Inner_1 X all deep": ["5:5a33cf4d91ecd855", "5:5a33cf4d91ecd855"], "Inner_1 X all left": ["5:ec31089410503c9c", "5:ec31089410503c9c"], "Inner_1 G all over": ["5:c344a9640d25f5b6", "5:c344a9640d25f5b6"],
  "Inner_1 G all bore": ["5:10ad0f34e4e584b6", "5:10ad0f34e4e584b6"], "Inner_1 G all undrilled": ["5:c0116c25ee24136f", "5:c0116c25ee24136f"], "Inner_1 G all deep": ["5:14f385c008bdff8a", "5:14f385c008bdff8a"],
  "Inner_1 G all left": ["5:a9a4f5e95d28cdc3", "5:a9a4f5e95d28cdc3"]};
// The pad of the pour's own net with no more land than its drill, on Inner 1 of a flex that has Top and Inner 2. (Its wall
// is bare: what an earlier build did there is not known, and a pour that reaches it needs a fill once.)
const NO_RING = {split: "5:502fca4655b0f5c0", one: "5:da494e420c3e2b32"};
const CASES = {to: rect(1, 1, 30, 29), short: rect(1, 1, 29.9, 29), all: rect(1, 1, 59, 29)}, HOLE = {over: via("G", 30.2, 15), bore: via("G", 30.05, 15), undrilled: via("G", 30.2, 15, {drill: 0}), deep: via("G", 45, 15), left: via("G", 20, 15), bare: pad("G", 30.05, 15, {plated: false, w: .6, h: .6})};
const signs = (key, one = false) => { const [layer, net, shape, hole] = key.split(" "), b = board([pour("p", layer.replace("_", " "), net, CASES[shape]), HOLE[hole]], {one}); return P.polygonSignatures(b.d, b.defs, {project: b.p, signatureVersion: 5}).p; };
test("stored copper reads stale once, where a land that is gone reached it", () => {
  for (const [key, [split, one]] of Object.entries(SIGNED)) {
    const [layer, , , hole] = key.split(" "), changed = layer === "Top" && !["deep", "left", "bare"].includes(hole);
    assert.equal(signs(key) !== split, changed, key); assert.equal(signs(key, true), one, key + " on a board of one stack");
  }
  for (const [k, one] of [["split", false], ["one", true]]) { const b = board([pour("p", "Inner 1", "G", CASES.all), pad("G", 40, 10, {w: .6, h: .6})], {flex: ["Top", "Inner 2"], one}); assert.notEqual(P.polygonSignatures(b.d, b.defs, {project: b.p, signatureVersion: 5}).p, NO_RING[k], "no ring, " + k); }
  const b = board([pour("p", "Top", "X"), via("G", 30.2, 15)]), stale = () => P.stale(b.d, b.defs, {project: b.p});
  fill(b); assert.deepEqual(stale(), []);
  b.d.pcbDrawing.pourSignatures.p = SIGNED["Top X all over"][0]; delete b.d.items[0].copperBasis; assert.deepEqual(stale(), ["p"]);
  const kept = fill(b); assert.deepEqual(stale(), []);
  moveSeam(b, 30, 50); assert.deepEqual(stale(), ["p"], "the seam moves"); P.apply(b.d, b.defs, {project: b.p}); assert.notEqual(fill(b), kept);
  moveSeam(b, 50, 30); P.apply(b.d, b.defs, {project: b.p}); const again = copy(b.d.pcbDrawing.pours); near(fill(b), kept, 1e-9, "and back"); assert.deepEqual(copy(b.d.pcbDrawing.pours), again, "a fill that reuses equals a whole one");
});

// ---------------------------------------------------------------- routing, analyses, DFM
test("routers, teardrops, delay, stubs and 3D barrels go by the layers and heights of the region", () => {
  const ends = [comp("A", "CHIP", 29.5, 6, {}, "X"), comp("Z", "CHIP", 29.5, 24, {}, "X")], hung = via("G", 30.1, 15, {diameter: 1.2});
  const way = b => JSON.stringify(WaffleRouter.route(b.d, b.defs, {net: "X", from: [29.5, 6], to: [29.5, 24], layer: "Top", width: .2}).points);
  assert.equal(way(board([...ends, hung])), way(board(ends))); assert.notEqual(way(board([...ends, hung], {one: true})), way(board(ends, {one: true})));
  const drops = one => { const b = board([track("t", "Top", "G", [[10, 15], [30.1, 15]]), via("G", 30.2, 15)], {one}); return WaffleTeardrops.plan(b.d, b.defs, {project: b.p}).add.length; };
  assert.equal(drops(false), 0); assert.ok(drops(true) > 0);
  const pin = one => { const b = board([track("t", "Top", "N", [[10, 15], [30.4, 15]]), comp("J", "PTH", 30.5, 15, {}, "N")], {one}); return WaffleTeardrops.plan(b.d, b.defs, {project: b.p}).add.length; };
  assert.deepEqual([pin(false), pin(true)], [0, 1], "at a pin");
  const net = (more, one) => { const b = board([comp("J1", "PTH", 40, 20, {}, "N"), comp("J2", "PTH", 55, 20, {}, "N"), via("v", 47, 20, more, "N"), track("a", "Inner 1", "N", [[40, 20], [47, 20]]), track("b", "Inner 2", "N", [[47, 20], [55, 20]])], {one}); return WaffleTiming.netTiming(b.d, b.defs, "N", {project: b.p}); };
  assert.equal(net({}).delay, net({fromLayer: "Inner 1", toLayer: "Inner 2"}).delay, "a through hole in the flex is as long as the flex");
  assert.ok(net({}, true).delay > net({}).delay);
  // A track or a pad on Top that ends at a via of the flex is not joined to it.
  for (const top of [[track("t", "Top", "N", [[20, 15], [30.2, 15]])], [{...pad("t", 30.2, 15, SMD, "N"), shape: "rect", w: 1, h: 1}]]) {
    const islands = one => { const b = board([...top, via("v", 30.2, 15, {}, "N"), track("a", "Inner 1", "N", [[30.2, 15], [50, 15]]), pad("e", 50, 15, {drill: 0, layer: "Inner 1"}, "N")], {one}); return WaffleLength.netLength(b.d, b.defs, "N", {project: b.p}).islands; };
    assert.deepEqual([islands(false), islands(true)], [2, 1], top[0].kind + " on Top at the via");
  }
  const c = WaffleView3DMeasureLayers.collectPlatedFeatures(board(HOLES).p, board(HOLES).d, {}).barrels.find(x => (x.id || x.item?.id) === "flex");
  assert.deepEqual(c.connectedLayers.map(l => l.key || l.layer || l), INNER);
  // A via may end on a layer the flex lacks when two are left to join; with one left it may not be placed.
  const refused = flex => { const b = board([], {flex}), r = WaffleRegionLimits.of(b.d, b.defs); return r.viaDenial(r.vias(() => null, "N", 0, 127), [45, 15], .3, .15); };
  assert.equal(refused(INNER), ""); assert.match(refused(["Inner 1"]), /fewer than two layers/);
});
test("a new via is refused where its land would hang over a part without a layer it joins, also one that has both ends of its span", () => {
  const book = b => { const k = copy(rules(b)); k.list.find(r => r.type === "flexVias").allowInFlex = true; WaffleRules.store(b.d, b.p, k); S.touch(b.d); return b; };
  const made = (left, items = []) => book(board(items, {stacks: {left, right: INNER}, regions: [["left", rect(0, 0, 30, 30)], ["right", rect(30, 0, 60, 30)]]}));
  const reported = (left, x) => found(made(left, [via("v", x, 15)]), "flexLayers").length > 0;
  const placed = (left, x) => { const b = made(left), s = WaffleRouter.begin(b.d, b.defs, {project: b.p, net: "N", layer: "Inner 1", start: [36, 15], width: .2, mode: "walkaround"}); s.move([x, 15]); return s.addVia().ok; };
  // Left of the line a part of Top and Bottom, or one that has one of the two layers the via joins right of it as well.
  for (const left of [["Top", "Bottom"], ["Top", "Inner 1", "Bottom"], ["Top", "Inner 2", "Bottom"]]) {
    const b = made(left), limits = WaffleRegionLimits.of(b.d, b.defs), zones = limits.vias(() => null, "N", 0, 127);
    for (const x of [30.2, 30.29, 30.31, 31]) {
      const free = x > 30.3, said = left.join(" and ") + " at " + x;
      assert.equal(limits.viaDenial(zones, [x, 15], .3, .15) === "", free, said); assert.equal(reported(left, x), !free, "rule check: " + said); assert.equal(placed(left, x), free, "router: " + said);
      const cell = new Uint8Array(1); limits.stamp(zones, .3, .15, {x0: x, y0: 15, pitch: 1, nx: 1, ny: 1}, cell, 1); assert.equal(cell[0], free ? 0 : 1, "autorouter: " + said);
    }
    for (const x of [28, 29.2, 29.5, 29.75, 29.95, 30.05]) if (limits.viaDenial(zones, [x, 15], .3, .15) === "") assert.equal(reported(left, x), false, left.join(" and ") + " at " + x);
  }
  // A via in no region that is back-drilled up to Inner 2 joins nothing on Bottom, so its land may lie over a part without it.
  // Its hole may not: it is drawn through all four layers, and that part has three.
  for (const [x, why, count] of [[20.2, /^$/, 0], [20.1, /hole of a via would cross/, 1]]) {
    const b = book(board([via("v", x, 15, {backdrill: {from: "bottom", toLayer: "Inner 2"}})], {flex: ["Top", ...INNER], regions: [["flex", rect(0, 0, 20, 30)], ["flex", rect(30, 0, 60, 30)]]})), limits = WaffleRegionLimits.of(b.d, b.defs);
    assert.match(limits.viaDenial(limits.vias(() => null, "v", 0, 127, b.d.items[0]), [x, 15], .3, .15), why); assert.equal(found(b, "flexLayers").length, count, "back-drilled at " + x);
  }
});
test("no router puts a via on the line between two regions, or beside a flex in board area that no region covers", () => {
  const book = b => { const k = copy(rules(b)); k.list.find(r => r.type === "flexVias").allowInFlex = true; WaffleRules.store(b.d, b.p, k); S.touch(b.d); return b; };
  const sides = x => [["main", "flex"], ["flex", "main"]].map(([a, z]) => [[a, rect(0, 0, x, 30)], [z, rect(x, 0, 60, 30)]]), gap = [["flex", rect(0, 0, 20, 30)], ["flex", rect(30, 0, 60, 30)]];
  const OUTER = ["Top", "Inner 1", "Bottom"]; // the ends of the main stack: a land may lie over it
  const places = [...sides(30).flatMap(r => [r, r.slice().reverse()]).map(r => [r, 30, false]), [[["main", rect(0, 0, 32, 30)], ["flex", rect(30, 0, 60, 30)]], 31.9, false], [gap, 29.75, false], [gap, 29.9, false], [gap, 25, true], [gap, 30.4, true],
    [gap, 29.75, true, OUTER], [gap, 29.9, false, OUTER]];
  for (const [regions, x, free, flex] of places) {
    const said = JSON.stringify([regions, flex]) + " at " + x, b = book(board([], {regions, flex})), limits = WaffleRegionLimits.of(b.d, b.defs), zones = limits.vias(() => null, "N", 0, 127), cell = new Uint8Array(1);
    const s = WaffleRouter.begin(b.d, b.defs, {project: b.p, net: "N", layer: "Inner 1", start: [36, 15], width: .2, mode: "walkaround"}); s.move([x, 15]);
    limits.stamp(zones, .3, .15, {x0: x, y0: 15, pitch: 1, nx: 1, ny: 1}, cell, 1);
    assert.deepEqual([s.addVia().ok, limits.viaDenial(zones, [x, 15], .3, .15) === "", cell[0] === 0, !found(book(board([via("v", x, 15)], {regions, flex})), "flexLayers").length], [free, free, free, free], said);
  }
  // The autorouter, where tracks leave room for a via at one x alone.
  const vias = (x, more) => {
    const b = book(board([...[-.7, .7].map(d => track("w" + d, "Inner 1", "W" + d, [[x + d, .3], [x + d, 29.7]])), pad("a", x, 12, {layer: "Inner 1", drill: 0, w: .4, h: .4}, "N"), pad("b", x + 5, 18, {layer: more.flex?.at(-1) || "Inner 2", drill: 0}, "N")], more));
    return WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p, fanout: false}).add.filter(i => i.kind === "via").map(v => v.x);
  };
  const [x] = vias(32, {one: true}); assert.ok(Math.abs(x - 32) < .1);
  for (const regions of sides(x)) assert.deepEqual(vias(32, {regions}).filter(at => Math.abs(at - x) < 1e-6), [], JSON.stringify(regions));
  const mixed = {regions: [["flex", rect(0, 0, 20, 30)], ["flex", rect(30, 0, 50, 30)], ["inner", rect(50, 0, 60, 30)]], flex: OUTER, stacks: {flex: OUTER, inner: INNER}};
  assert.deepEqual([vias(29.8, {regions: gap}).length, vias(28, {regions: gap}).length, vias(29.85, mixed).length], [0, 1, 1], "in no region");
});
test("the wall of a hole over the seam stops routed, autorouted and tuned tracks on the layers without a land", () => {
  // The hole, a Top track in its bore, and one that only a land on Top would stop.
  const over = {via: [via("h", 30.1, 15, {}, "H"), 29.95, 29.7], pad: [pad("h", 30.1, 15, {}, "H"), 29.95, 29.5], pin: [comp("h", "PTH", 30.1, 15, {}, "H"), 29.95, 29.5], slot: [pad("h", 30.1, 15, {slotLength: 2, w: 3, h: 1}, "H"), 29.95, 28.8]};
  for (const [name, [hole, bore, land]] of Object.entries(over)) for (const one of [false, true]) {
    const b = board([hole, track("x", "Top", "X", [[10, 3], [20, 3]])], {one}), W = WaffleRouter.world(b.d, b.defs, {project: b.p}), rule = WaffleRouter.core.rulesFor(b.d, {}, b.p, b.defs);
    const routed = (layer, x) => WaffleRouter.check(W, rule, {net: "X", layer, width: .1, points: [[x, 12], [x, 18]], selfOwner: W.ownerById.get("x")}).ok;
    const tuned = (layer, x) => WaffleLength.obstacles(b.d, b.defs, {project: b.p, net: "X", layer, skip: new Set(["x"]), clearance: .2}).checker({layer, net: "X", gap: .2, width: .1, id: "x", skip: new Map([["x", new Set([0])]])})(x, 12, x, 18, .05);
    for (const free of [routed, tuned]) for (const layer of ["Top", "Bottom"]) assert.deepEqual([bore, land].map(x => free(layer, x)), [false, !one], [name, free.name, layer, one].join(" "));
    for (const free of [routed, tuned]) assert.equal(free("Inner 1", land), false, name + " has its land on Inner 1");
    const met = []; WaffleAutorouter.eachCopper(b.d, b.defs, o => { if (o.net === "H") met.push([o.kind === "hole" ? "hole" : "land", o.layers]); });
    // (A slot longer than its land is narrow is given with its whole wall, for a part of it may be past the land.)
    if (!one) assert.deepEqual(met, [["land", ["Inner 1"]], ["land", ["Inner 2"]], ["hole", name === "slot" ? "all" : ["Top", "Bottom"]]], name);
    else assert.ok(met.length && met.every(([kind]) => kind === "land" || name === "slot"), name);
  }
});
test("a via that is pushed aside, by the router or an accepted suggestion, has the lands of the place it comes to", () => {
  const made = (items, {from = 30.4, drilled, ...more}, typed) => {
    const b = board([via("v", from, 15, drilled), ...items], more), book = copy(rules(b)); book.list.find(r => r.type === "flexVias").allowInFlex = true;
    if (typed) book.list.find(r => r.type === "clearance").objects = {"track-via": .2};
    WaffleRules.store(b.d, b.p, book); S.touch(b.d); return b;
  };
  // The land of the via would be .15 mm from this Top track, and the wall of its hole is .3 mm away.
  const top = x => track("t", "Top", "X", [[x, 10], [x, 20]]), pushed = (more, typed) => {
    const b = made([top(29.85)], more, typed), s = WaffleRouter.begin(b.d, b.defs, {project: b.p, net: "A", layer: "Inner 1", start: [36, 14.7], mode: "push", width: .25});
    s.move([24, 14.7]); s.click(); return s.commit({gloss: true, removeLoops: false, makeId: () => "g"}).modify.map(m => [m.id, m.x > 30.4]);
  };
  for (const typed of [false, true]) assert.deepEqual([pushed({}, typed), pushed({one: true}, typed)], [[["v", false]], [["v", true]]], "typed gaps: " + typed);
  // An accepted suggestion {net A along `points` on `layer`, the via moved to x}: whether it is taken.
  const taken = (items, x, more = {}, layer = "Inner 1", points = [[36, 14.7], [24, 14.7]]) => {
    const RS = WaffleRouteSuggest, b = made(items, more), before = globalThis.WaffleNavHost; let rev = 1;
    globalThis.WaffleNavHost = {doc: () => b.d, defs: () => b.defs, revision: () => rev, project: () => b.p, tool: () => "route", activeLayer: () => layer, view: () => ({scale: () => 10}), connections: () => ({airwires: []}), redrawOverlay() {}, info() {}, edit(f) { f(); rev++; }};
    try {
      Object.assign(RS._state, {query: {net: "A", from: points[0], to: points[1], fromLayer: layer, doc: b.d, rev}, index: 0, key: "x",
        result: {ok: true, net: "A", alternatives: [{kind: "shove", label: "", legs: [{layer, width: .3, points}], vias: [], modify: [{id: "v", x, y: 15.4}], length: 12, viaCount: 0, bends: 0, layers: [layer]}]}});
      RS.accept("all"); RS.dismiss();
    } finally { globalThis.WaffleNavHost = before; }
    return rev > 1;
  };
  assert.deepEqual([taken([top(29.85)], 30.4), taken([top(29.85)], 30.4, {one: true})], [true, false], "no land on Top");
  assert.equal(taken([top(29.97)], 30.4), false, "but the wall of the hole");
  assert.equal(taken([track("t", "Inner 2", "X", [[29.85, 10], [29.85, 20]])], 30.4), false, "and a land on Inner 2");
  // The new track itself on Top, .55 mm beside the place the via comes to from the other part: only a land there stops it.
  const crossing = (from, to) => taken([], to, {from}, "Top", [[to - .55, 10], [to - .55, 20]]);
  assert.deepEqual([crossing(25, 30.4), crossing(45, 25)], [true, false], "over the line between the regions");
  // A back-drill takes Bottom away: in a flex of Inner 1 and Bottom the via would join one layer, and the land on Inner 2, its last
  // layer then, would hang over a flex without it. Beside a flex without Bottom alone the land may lie, but not the hole. The
  // rule check says the same of each place.
  const drilled = {backdrill: {from: "bottom", toLayer: "Inner 2"}}, comes = (flex, x, more) => taken([], x, {from: 25, flex, ...more}, flex[0], [[50, 25], [55, 25]]);
  for (const [flex, x, plain, back] of [[["Inner 1", "Bottom"], 30.6, true, false], [["Top", "Inner 1", "Bottom"], 29.8, true, false], [["Top", ...INNER], 29.8, false, true], [["Top", ...INNER], 29.9, false, false]]) {
    const said = `${flex.join(" and ")} at ${x}`, clean = more => !found(made([], {from: x, flex, ...more}), "flexLayers").some(v => v.id === "v");
    assert.deepEqual([comes(flex, x), comes(flex, x, {drilled})], [plain, back], said); assert.deepEqual([clean({}), clean({drilled})], [plain, back], "rule check: " + said);
    assert.deepEqual([comes(flex, x, {drilled, one: true}), comes(flex, 28, {drilled})], [true, true], said);
    // The limits of a board are kept: a back-drilled via and a plain one, asked in turn, each get their own.
    const b = made([], {flex}), limits = WaffleRegionLimits.of(b.d, b.defs), denied = v => limits.viaDenial(limits.vias(() => null, "N", 0, 127, v), [x, 15], .3, .15) !== "";
    for (const v of [via("a", x, 15), via("b", x, 15, drilled), undefined]) assert.equal(denied(v), !(v?.backdrill ? back : plain), said + ", asked in turn");
  }
  const over = more => { const b = made([], {from: 29.6, flex: ["Inner 1", "Bottom"], ...more}, true), s = WaffleRouter.begin(b.d, b.defs, {project: b.p, net: "A", layer: "Inner 1", start: [29.55, 5], mode: "push", width: .25});
    s.move([29.55, 25]); s.click(); return s.commit({gloss: true, removeLoops: false, makeId: () => "g"}).modify.some(m => m.id === "v" && m.x > 30); };
  assert.deepEqual([over({}), over({drilled}), over({drilled, one: true})], [true, false, true], "pushed over the line");
});
test("a via in the flex has the depth of the flex, and no stub or back-drill for layers that are not there", () => {
  const net = (more, flex, a = flex[0], z = flex.at(-1)) => board([pad("a", 32, 15, {layer: a, drill: 0}, "N"), track("t1", a, "N", [[32, 15], [45, 15]]), via("v", 45, 15, more, "N"), track("t2", z, "N", [[45, 15], [58, 15]]), pad("b", 58, 15, {layer: z, drill: 0}, "N")], {flex});
  const stub = b => { const [v] = WaffleViaStubs.report(b.d, b.defs, {project: b.p, max: .001}).rows; return [v.span, +v.depth.toFixed(3), v.stub, v.backdrills.length, v.status]; };
  for (const more of [{}, {backdrill: {from: "bottom", toLayer: "Inner 2"}}]) {
    const b = net(more, INNER), n = WaffleLength.netLength(b.d, b.defs, "N", {project: b.p}), v = WaffleViaStack.measure(b.d.items[2], b.d, b.defs);
    near(n.via, .085, 1e-6, "length through the via"); near(n.length, 26.085, 1e-6, "length of the net");
    near(v.depth, .12, 1e-6, "depth"); near(v.aspect, .4, 1e-6, "aspect ratio");
    assert.deepEqual(stub(b), [INNER, .12, 0, 0, "ok"]);
  }
  assert.deepEqual(stub(net({fromLayer: "Top", toLayer: "Inner 1"}, ["Bottom"])), [["Top", "Inner 1"], 0, 0, 0, "unused"], "no layer there, no depth");
  // Used on one of the two layers of its flex, it has a stub to the other: the drill that takes it away starts from that side.
  const advice = layer => { const b = board([via("v", 45, 15, {}, "N"), track("t", layer, "N", [[45, 15], [50, 15]])]), r = WaffleViaStubs.report(b.d, b.defs, {project: b.p, max: .001}).rows[0].recommend; return [r?.from, r?.toLayer]; };
  assert.deepEqual(INNER.map(advice), [["bottom", "Inner 1"], ["top", "Inner 2"]]);
  // A via through all of its flex is a through via, whatever other layers the board has.
  const kind = (more, flex) => { const b = board([via("v", 45, 15, more)], {flex}); return WaffleViaStack.validate(b.d.items[0], b.d, {defs: b.defs}).kind; };
  assert.deepEqual([kind({}, INNER), kind({}, ["Top", "Inner 1"]), kind({fromLayer: "Inner 1", toLayer: "Inner 2"}, ["Top", ...INNER])], ["through", "through", "blind"]);
  // The delay of the barrel: a back-drill to a layer the flex lacks takes away what lies beyond that layer, and a via the flex
  // leaves no layer has no length.
  const timed = (more, flex) => { const b = board([via("v", 45, 15, more, "N")], {flex}), m = WaffleTiming.model(b.d, {defs: b.defs, project: b.p}); return (a, z) => m.via(b.d.items[0], a, z); };
  near(timed({backdrill: {from: "bottom", toLayer: "Inner 2"}}, ["Top", "Inner 1", "Bottom"])("Top", "Inner 1").stub, .18298, 1e-4, "delay of the stub");
  assert.equal(timed({fromLayer: "Top", toLayer: "Inner 1"}, ["Inner 2", "Bottom"])().length, 0);
});
test("a free pad without a land on a layer has no teardrop and joins no track there, and an old teardrop is told", () => {
  const ending = one => board([pad("a", 30.4, 15, {}, "N"), track("t", "Top", "N", [[20, 15], [30.3, 15]]), pad("z", 20, 15, {}, "N")], {one});
  assert.deepEqual([false, true].map(one => { const b = ending(one); return WaffleTeardrops.plan(b.d, b.defs, {project: b.p}).add.filter(t => t.teardropAnchor === "a").length; }), [0, 1]);
  assert.deepEqual([false, true].map(one => { const b = ending(one); return WaffleTopology.analyze(b.d, b.defs, "N").unconnected || []; }), [[".1"], []]);
  for (const hole of [via("h", 20, 15, {}, "H"), pad("h", 20, 15, {}, "H")]) {
    const b = board([hole, track("t", "Top", "H", [[10, 15], [20, 15]])]); b.d.items.push(...WaffleTeardrops.plan(b.d, b.defs, {project: b.p}).add);
    const old = () => WaffleRules.staleTeardrops(b.d, b.defs).map(t => t.reason);
    assert.deepEqual(old(), []); moveSeam(b, 30, 12); assert.deepEqual(old(), ["its pad or via is no longer on Top Layer"], hole.kind);
  }
});
test("the DFM check follows the regions", () => {
  const b = board([via("G", 45, 15, {fromLayer: "Top", toLayer: "Inner 1"})], {flex: ["Bottom"]}), limits = {viaRing: .5};
  const run = () => copy(WaffleDFM.run(b.d, b.defs, limits, {project: b.p, checks: ["ring"]}).issues.map(f => [f.check, f.text]));
  const flex = run(); moveSeam(b, 30, 50); assert.notDeepEqual(run(), flex);
});

test("a part dragged over the seam keeps other copper clear of the lands it has where it is put down", () => {
  const ways = {router: b => WaffleRouter.dragSession(b.d, b.defs, {ids: ["J"], project: b.p}), reroute: b => WaffleDragReroute.dragSession(b.d, b.defs, {ids: ["J"], project: b.p})};
  const dragged = (way, x, points, by, one) => {
    const b = board([comp("J", "TWO", x, 15, {pinNets: {1: "N", 2: "M"}}), comp("C", "CHIP", ...points.at(-1), {}, "N"), track("t", "Top", "N", points)], {one}), s = way(b);
    s.move(by); const plan = s.commit(); WaffleRouter.apply(b.d, plan); S.touch(b.d);
    return {at: b.d.items.find(i => i.id === "J").x, tracks: b.d.items.filter(i => i.kind === "track").map(t => t.points), faults: check(b).filter(v => ["clearance", "short"].includes(v.type)).map(v => v.title)};
  };
  for (const [name, way] of Object.entries(ways)) {
    // Out of the flex pin 2 comes to lie between pin 1 and its other end: the track goes round its Top land.
    const out = [24.5, [[24.5, 15], [29, 15]], [-5, 0]], one = dragged(way, ...out, true);
    assert.deepEqual(dragged(way, ...out, false), one, name); assert.deepEqual(one.faults, []);
    // Into the flex it has no Top land to go round.
    const into = [18, [[18, 15], [18, 20], [29.5, 20], [29.5, 10]], [6.3, 0]];
    assert.deepEqual([false, true].map(one => dragged(way, ...into, one).faults.length), [0, 1], name);
    if (name === "router") assert.deepEqual(dragged(way, ...into, false).tracks, [[[24.3, 15], [29.5, 15], [29.5, 10]]], "straight to it");
  }
  // A drag that starts again after the seam moved: a track goes back to its pin only where the pin has a land for it.
  const back = one => { const b = board([comp("J", "PTH", 42, 15, {}, "N"), track("t", "Top", "N", [[20, 15], [30, 15]])], {one}), [J, t] = b.d.items;
    WaffleRouter.core.atDragStart(b.d, b.defs, ["J"], [4, 0], [{item: t, reversed: true, layer: "Top", pad: {part: "J", number: "1"}}]); return [J.x, t.points.at(-1)]; };
  assert.deepEqual([false, true].map(back), [[38, [30, 15]], [38, [38, 15]]]);
});
test("a hole that lies in no region has the heights and layers of the main stack", () => {
  // (The regions fill the outline: it lies outside, beside the flex.)
  const slot = {...pad("s", 65, 20), w: 2, h: 1.4, drill: .6, slotLength: 1.4, angle: 30};
  for (const item of [via("v", 65, 10), pad("p", 65, 15), slot]) {
    const seen = more => { const b = board([item], more), bar = WaffleView3DMeasureLayers.collectPlatedFeatures(b.p, b.d, {}).barrels[0], step = WaffleSTEP.build(b.p, b.d, {copper: true, silk: false, mask: false, date}).text;
      return [bar.connectedLayers.map(l => l.key || l.layer || l), [bar.zBot ?? bar.z0, bar.zTop ?? bar.z1].map(z => +z.toFixed(4)), [...step.matchAll(/MANIFOLD_SOLID_BREP\('([^']*)'/g)].map(m => m[1]).filter(n => /copper|layer|inner|top|bottom/i.test(n)).sort()]; };
    assert.deepEqual(seen(), seen({one: true})); assert.deepEqual(seen()[0], ["Top", ...INNER, "Bottom"]);
  }
});
test("where no region uses the main stack, a hole in no region has the copper in 3D and STEP that its films have", () => {
  const halves = [["a", rect(0, 0, 30, 30)], ["b", rect(30, 0, 60, 30)]], gap = [["flex", rect(0, 0, 20, 30)], ["flex", rect(30, 0, 60, 30)]];
  // The last board is made with none of its two stacks, so it is plotted with the main one.
  for (const [more, x, layers, z] of [[{regions: gap}, 25, INNER, [1.19, 1.31]], [{regions: [["flex", rect(0, 0, 60, 30)]]}, 62, INNER, [1.19, 1.31]], [{regions: gap, flex: ["Top", "Inner 1"]}, 25, ["Top", "Inner 1"], null],
    [{stacks: {a: ["Inner 1"], b: INNER}, regions: halves}, -2, INNER, [1.19, 1.31]], [{stacks: {a: INNER, b: ["Inner 1"]}, regions: halves}, 62, INNER, [1.19, 1.31]],
    [{stacks: {a: ["Top", "Inner 1"], b: ["Inner 2", "Bottom"]}, regions: halves}, 62, ["Top", "Bottom"], [-.035, 1.545]]]) for (const item of [via("h", x, 15), pad("h", x, 15)]) {
    const b = board([item], more), said = JSON.stringify([more, x, item.kind]), films = build(b).files.filter(f => /\.G(TL|BL|\d+)$/.test(f.name) && /D03\*/.test(f.content)).map(f => f.name.split(".").pop());
    const solids = WaffleSTEP.model(b.p, b.d, {copper: true}).layers.filter(l => l.kind === "copper" && l.prisms.length).map(l => l.key), bar = WaffleView3DMeasureLayers.collectPlatedFeatures(b.p, b.d, {}).barrels[0];
    assert.deepEqual(solids.sort(), layers.slice().sort(), said);
    for (const key of layers) assert.ok(films.includes({Top: "GTL", Bottom: "GBL"}[key] || "G" + key.split(" ")[1]), "film of " + key + ": " + said);
    if (z) assert.deepEqual([bar.z0, bar.z1].map(v => +v.toFixed(4)), z, said);
  }
});

// ---------------------------------------------------------------- the canvas
const context = new Proxy({}, {get: (o, k) => o[k] ?? (() => ({width: 0})), set: (o, k, v) => { o[k] = v; return true; }});
const element = {getContext: () => context, getBoundingClientRect: () => ({width: 800, height: 600})};
test("a hole of a part with one layer, or with others between its two, is shown, hit, snapped to and printed on what it has", () => {
  const items = [via("v", 45, 5), pad("p", 45, 12), comp("J", "PTH", 45, 20)], LAYERS = ["Top", ...INNER, "Bottom"];
  for (const flex of [["Inner 1"], ["Top", "Inner 2"], ["Top", "Bottom"], INNER]) {
    const b = board(items, {flex}), regions = PCB.paintRegions(b.d);
    for (const layer of LAYERS) for (const layerMode of ["all", "dim", "single"]) {
      const has = flex.includes(layer), said = `${layer} of ${flex.join(" and ")}, ${layerMode}`, o = {layer, layerMode, hidden: new Set(), grid: false}, view = WaffleCanvas.create(element);
      const shown = [PCB.shown(items[0], null, regions), PCB.shown(items[1], null, regions), PCB.shown(LIBRARY[0].footprint.pads[0], items[2], regions)];
      if (layerMode === "single") assert.deepEqual(shown.map(p => PCB.visible("Multi", p, o)), [has, has, has], said);
      view.fit(b.d, b.defs); view.render(b.d, b.defs, o);
      if (layerMode === "single") assert.deepEqual(items.map(i => view.hit(b.d, b.defs, [i.x + .2, i.y], o)?.id ?? null), items.map(i => has ? i.id : null), "hit: " + said);
      const at = items.map(i => view.snapPoint(b.d, b.defs, [i.x + .15, i.y + .1], {...o, routing: true, contactOnly: true, electrical: true}));
      assert.deepEqual(at, items.map(i => has ? [i.x, i.y] : [i.x + .15, i.y + .1]), "snap: " + said);
    }
    // The batches of a wide view are inked by a span of layers alone: a hole with others is drawn by itself.
    const batches = WaffleCanvasBoardBatches.create({A, PCB}), lod = {size: 50, chunks: new Map(), info: new Map(), layers: new Set()}, left = [via("w", 10, 5), pad("q", 10, 12)];
    for (const i of [...items, ...left]) batches.add(lod, i, b.defs, [i.x - 1, i.y - 1, i.x + 1, i.y + 1], b.d);
    assert.deepEqual([...lod.info.keys()], left, "batched: " + flex.join(" and "));
    const pages = list => { const x = board(list, {flex}); return WafflePrint.build(x.p, {documents: [x.d.id], layerSets: ["top", "inner", "bottom"], date}); };
    const size = list => { const r = pages(list), out = {}; for (const q of r.pages || r) out[q.label || q.title] = JSON.stringify(q.ops || q).length; return out; }, none = size([]), some = size(items);
    assert.deepEqual(["Top layer", "Mid-Layer 1", "Mid-Layer 2", "Bottom layer"].map(name => { const k = Object.keys(some).find(k => k.startsWith(name)); return some[k] - none[k] > 5000; }), LAYERS.map(l => flex.includes(l)), "printed lands: " + flex.join(" and "));
  }
});
test("a hole is painted on the layers it has, and as drawn until the regions can be read", () => {
  const b = board(), v = via("v", 45, 5), regions = PCB.paintRegions(b.d), single = {layerMode: "single", layer: "Top"};
  assert.deepEqual([PCB.shown(v, null, regions).fromLayer, PCB.shown(v, null, regions).toLayer], INNER);
  assert.deepEqual([PCB.visible("Multi", v, single), PCB.visible("Multi", PCB.shown(v, null, regions), single)], [true, false]);
  assert.equal(PCB.shown(via("w", 10, 5), null, regions).fromLayer, undefined);
  const none = PCB.shown(via("n", 45, 5, {fromLayer: "Top", toLayer: "Inner 1"}), null, PCB.paintRegions(board([], {flex: ["Bottom"]}).d)); assert.equal(none.diameter, none.drill, "no land, the hole alone");
  assert.equal(PCB.paintRegions(board([], {one: true}).d), null);
  const kept = globalThis.WaffleRigidFlex; try { globalThis.WaffleRigidFlex = undefined; assert.equal(PCB.paintRegions(b.d), null); } finally { globalThis.WaffleRigidFlex = kept; }
});

// ---------------------------------------------------------------- the module and the callers
test("without the regions' reader a board of several stacks is refused by name", () => {
  const b = board(), one = board([], {one: true}), read = d => RF.regionsResolved(d);
  try { W.regionsFrom(null); assert.throws(() => here(b, via("v", 45, 5)), /module that reads them is not loaded/); assert.equal(here(one, via("v", 45, 5)), null); } finally { W.regionsFrom(read); }
  assert.deepEqual(here(b, via("v", 45, 5)), INNER);
  assert.throws(() => PCB.padPlanes(pad("p", 45, 5), "Multi", () => ["Top", "Bottom"], null), /here/, "a layer list that cannot answer for a hole");
});
test("every reader names the board or gives the shared layer list", () => {
  const fs = require("node:fs"), {inventoryFrom} = require("../support/app-source-paths.cjs"), wrong = []; let asked = 0;
  // How many arguments each question takes: the part and the board are the last of them.
  const need = {holeOn: 4, viaOn: 3, bareLayers: 4, padPlanes: 4, placedCopper: 3, holeLayers: 3, holeBeyond: 4};
  for (const [name] of inventoryFrom()) {
    if (!/\.js$/.test(name) || /worker-source|modules\.js$/.test(name)) continue;
    const text = String(fs.readFileSync(appFile(name), "utf8"));
    for (const m of text.matchAll(/(function )?\b(holeOn|viaOn|bareLayers|padPlanes|placedCopper|holeLayers|holeBeyond)\(/g)) {
      if (m[1]) continue;
      asked++;
      let depth = 1, commas = 0, i = m.index + m[0].length; for (; depth && i < text.length; i++) { const c = text[i]; if ("([{".includes(c)) depth++; else if (")]}".includes(c)) depth--; else if (c === "," && depth === 1) commas++; }
      if (commas + 1 < need[m[2]] && !/^\s*(\/\/|\*)/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index))) wrong.push(name + ": " + text.slice(m.index, i));
    }
  }
  assert.deepEqual(wrong, []); assert.ok(asked > 30, "the callers were read");
});
test("holeTakes checks rect pad corners and 1-layer through-board bores span substrate Z", () => {
  // Rectangular pad 1.0 x 1.0 with drill 1.2 (r=0.6): midpoints at 0.5 are inside the drill, but corners at sqrt(0.5)=0.707 are OUTSIDE -> not taken!
  const rp1 = {shape: "rect", w: 1.0, h: 1.0, drill: 1.2, plated: true, layer: "Multi"};
  const rp2 = {shape: "rect", w: 1.0, h: 1.0, drill: 1.5, plated: true, layer: "Multi"};
  assert.equal(WaffleResolvedLand.taken(rp1, rp1), false, "rect pad with drill exceeding edge midpoints still has corner copper");
  assert.equal(WaffleResolvedLand.taken(rp2, rp2), true, "rect pad with drill exceeding corners is taken");
  assert.equal(WaffleResolvedLand.taken({shape: "circle", x: 0, y: 0, w: 1, h: 1, drill: 1.1, plated: true}, {shape: "circle", x: 0.2, y: 0, w: 1, h: 1, drill: 1.1}), false, "offset circle with protruding copper is not taken");
  const rr = {shape: "roundrect", w: 4, h: 1, roundrectRadiusRatio: 0.25, drill: 4.02, plated: true};
  assert.equal(WaffleResolvedLand.taken(rr, rr), false, "elongated roundrect corner arc protruding beyond drill is not taken");
  // 1-layer flex pasteFaces emits only on a face with an open solder mask (never onto coverlay-only or unexposed dielectric back).
  assert.deepEqual(WaffleMaskOpenings.pasteFaces({copper: ["Inner 1"], mask: {Top: true, Bottom: false}, coverlay: {Top: false, Bottom: false}}, "Inner 1"), ["Top"]);
  assert.deepEqual(WaffleMaskOpenings.pasteFaces({copper: ["Inner 1"], mask: {Top: false, Bottom: false}, coverlay: {Top: true, Bottom: false}}, "Inner 1"), []);
  // 1-layer PCB: through-board pad bore covers the full substrate Z range.
  const b1 = {id: "b-1l", kind: "pcb", outline: rect(0, 0, 20, 20), items: [pad("p1", 10, 10, {w: 1.6, h: 1.6, drill: 0.8, plated: true, layer: "Multi"})]};
  const layers = [{name: "Top", kind: "copper", z: [1.5, 1.535]}, {name: "Core", kind: "dielectric", z: [0, 1.5]}], bores = [];
  WaffleGeometryMaterial.collect({doc: b1, defs: new Map(), item: b1.items[0], layers, defaults: {}, bore: (_, b) => bores.push(b), diagnose: () => {}});
  assert.ok(bores.length >= 1 && bores[0].z[0] === 0 && bores[0].z[1] === 1.535, "1-layer PCB through-board bore spans substrate Z");
});
console.log(`region-lands: ${passed} checks passed`);
