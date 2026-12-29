"use strict";
// Panelisation v2 (app/packages/panelize/panel.js): presets, separate X/Y gaps, alternating rotation,
// dragged (manual) tabs, copper thieving, routing-bit fillets, the component checks (tabs on
// components and edge connectors, V-score through components, overhangs), the panel drawing,
// fill-a-size, the headless report/setup and format compatibility (old panels unchanged, unknown
// fields kept).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "project-session", "parts", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "spatial", "stackup", "pcb-pours", "pcb-appearance", "board-shape",
  "rigid-flex", "zip", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom", "panel"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const {check: gerberCheck} = require("./gerber-check.cjs");
const A = Waffle, P = WafflePanel;
const date = new Date(Date.UTC(2026, 10, 19, 12));
const boardOf = p => p.documents.find(d => d.kind === "pcb");
function withPanel(options = {}) { const p = WaffleParts.example(), b = boardOf(p), d = P.create(p, {board: b.id, ...options}); p.documents.push(d); return {p, b, d}; }
const rectangular = b => { b.outline = [[0, 0], [36, 0], [36, 22], [0, 22]]; delete b.boardShape; return b; };
const gerbersClean = r => { for (const f of r.files.filter(f => f.kind === "gerber")) assert.deepEqual(gerberCheck(f.content).issues, [], f.name); };
const codes = c => c.items.map(i => i.code);

// ---- an all-flex board: its coverlay, stiffener and bend layers repeat, on the other side for a mirrored board ----
{
  const p = A.project("FPC", []), b = boardOf(p) || p.documents[p.documents.push(A.sheet("pcb", "FPC")) - 1];
  b.outline = [[0, 0], [30, 0], [30, 10], [0, 10]];
  b.stackup = WaffleStackup.normalize({version: 1, main: {name: "FPC", flex: true}, layers: WaffleStackup.flexLayers(["Top", "Bottom"], WaffleStackup.preset(2).layers), bends: [{id: "b", name: "B", a: [15, 0], b: [15, 10], angle: 90, radius: 2}]});
  b.items.push({id: "p1", kind: "pad", number: "", layer: "Top", x: 5, y: 5, w: 1, h: 1, shape: "rect", net: "A"});
  WaffleRigidFlex.addStiffener(b, {name: "Tail", side: "Bottom", thickness: .2, points: [[22, 1], [29, 1], [29, 9], [22, 9]]});
  const d = P.create(p, {board: b.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}}); p.documents.push(d);
  const r = P.build(p, d, {date}), layer = k => r.model.layers.get(k);
  assert.deepEqual(r.model.flex.layers.map(l => l.ext).sort(), ["GCB", "GCT", "GM15", "GSTB", "GSTT"]);
  assert.equal(layer("Top coverlay").length, 2); assert.equal(layer("Bottom coverlay").length, 2);
  assert.deepEqual(["Top coverlay", "Bottom coverlay"].map(k => layer(k).filter(f => f.rings.length > 1).length), [1, 1], "the pad opening is on the top of one board and the bottom of its mirror image");
  assert.equal(layer("Bottom stiffener").length, 1); assert.equal(layer("Top stiffener").length, 1, "the mirrored board has its stiffener on top");
  // One block of notes for each way up, under the panel; the mirrored board's sides are the panel's.
  const notes = r.model.flex.notes.join("\n"), [front, back] = notes.split("\n\n");
  assert.match(front, /^FLEX FABRICATION NOTES - .* \(_1\)\n1\. /); assert.match(front, /B: 90 deg toward the top side/); assert.match(front, /S1 Tail on the bottom side.*per GSTB/);
  assert.match(back, /^FLEX FABRICATION NOTES - .* \(_2\)\n1\. This board lies bottom side up/); assert.match(back, /B: 90 deg toward the bottom side/); assert.match(back, /S1 Tail on the top side.*per GSTT/);
  const G = r.model.panel, words = layer("Rigid-flex regions").filter(f => f.text), below = words.filter(f => f.points.every(q => q[1] > G.H));
  assert.ok(below.length > 500 && words.length > below.length); assert.ok(words.every(f => f.points.every(q => q[1] > G.H || G.instances.some(i => q[0] >= i.box[0] && q[0] <= i.box[2] && q[1] >= i.box[1] && q[1] <= i.box[3]))), "every label is on its board and the notes are clear of the panel");
  assert.match(P.orderNotes(p, d, {date}).text, /- .* \(_2\)/, "the order notes carry the panel's notes");
  assert.match(P.orderNotes(p, d, {date}).text, /Flipped boards: +_2 \(bottom side up\)/);
  // No board has a solder mask: asked for, the mask film shows the openings of the side that faces it.
  assert.ok(!r.files.some(f => /\.G[TB]S$/.test(f.name)));
  assert.deepEqual(["Top", "Bottom"].map(s => r.model.flex.coverOpenings[s].filter(f => f.instance).map(f => f.instance)), [[1], [2]]);
  // Mechanical 15 artwork on the board moves the panel's region drawing as well.
  b.items.push({id: "m", kind: "graphic", layer: "Mechanical 15", width: .1, points: [[1, 1], [2, 1]]});
  const busy = P.build(p, d, {date}); assert.match(busy.files.find(f => f.name.endsWith(".GM16")).title, /board regions/); assert.ok(busy.files.some(f => f.name.endsWith(".GM15")));
  b.items.pop();
  for (const {ext} of r.model.flex.layers) assert.ok(r.files.some(f => f.name.endsWith("." + ext)), ext);
  gerbersClean(r);
  b.stackup = WaffleStackup.normalize({...WaffleStackup.preset(4), derived: undefined, substacks: [{id: "f", name: "Flex", flex: true, layers: WaffleStackup.flexLayers(["Top", "Bottom"], WaffleStackup.preset(4).layers)}]});
  WaffleRigidFlex.splitRegion(b, {a: [15, 0], b: [15, 10]}); WaffleRigidFlex.assignStack(b, WaffleRigidFlex.regionAt(b, [20, 5]).id, "f");
  assert.throws(() => P.build(p, d, {date}), /layer stack differs from region to region/);
}

// ---- flexible boards are held by bridge tabs: no V-score, no mouse bites, none of the limits of rigid boards ----
{
  const S = WaffleStackup, p = A.project("Tail", []), b = boardOf(p) || p.documents[p.documents.push(A.sheet("pcb", "Tail")) - 1];
  b.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  b.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], S.preset(2).layers)});
  b.items.push({id: "t", kind: "track", layer: "Top", net: "A", width: .2, points: [[5, 5], [25, 5]]});
  const made = P.headless(p, {op: "setup", document_id: b.id, date}), d = p.documents.find(x => x.kind === "panel"), flexCodes = () => P.check(p, d).items.filter(i => i.level !== "info").map(i => i.code);
  assert.equal(made.fab_profile, "Flex"); assert.equal(d.panel.preset, "flex-frame"); assert.deepEqual(flexCodes(), [], "a new panel of a flex board starts from its preset and passes");
  const r = P.build(p, d, {date}); gerbersClean(r); assert.equal(r.model.panel.bites.length, 0); assert.ok(r.model.panel.tabs.length >= 8);
  assert.ok(!r.warnings.some(w => /flexible/.test(w))); assert.match(r.files.find(f => f.name.endsWith("-Panel.txt")).content, /tab routing, tabs without holes \(\d+ tabs 1 mm wide\)/);
  const delivery = () => P.orderNotes(p, d, {vendor: "JLCPCB", date}).text, notes = delivery();
  assert.match(notes, /tab routing, tabs without holes/); assert.match(notes, /flex-pcb-panels/); assert.doesNotMatch(notes, /mouse.bite|v-cut/i);
  WaffleRigidFlex.addStiffener(b, {name: "S", side: "Bottom", material: "Stainless steel", thickness: .1, points: [[2, 2], [8, 2], [8, 8], [2, 8]]});
  assert.deepEqual(flexCodes(), ["route-gap"], "steel stiffeners need more room"); d.panel.spacing = 3; assert.deepEqual(flexCodes(), []);
  d.panel = P.normalize({...P.applyPreset(d.panel, "mousebite-5mm-rails"), spacing: 3, fabProfile: "jlcpcb-2l"});
  assert.deepEqual(flexCodes(), ["flex-bites", "flex-tab", "flex-frame"]);
  assert.ok(P.build(p, d, {date}).warnings.some(w => /mouse bites can start a tear/.test(w)), "the output says so as well");
  d.panel = P.applyPreset(d.panel, "jlc-vscore-2x2", p); assert.ok(flexCodes().includes("flex-vscore")); assert.match(delivery(), /cannot be V-scored/);
  // The same panel of a rigid board keeps its profile and hears nothing of this.
  b.stackup = S.normalize(S.preset(2)); assert.equal(P.check(p, d).profile, "jlcpcb-2l"); assert.ok(!flexCodes().some(c => c.startsWith("flex")));
  assert.equal(P.startPreset(b, new Map()), "mousebite-5mm-rails");
}

// ---- a one-layer flex: a substack on one copper layer of a two-layer stack that no region uses ----
{
  const S = WaffleStackup, p = A.project("One", []), b = boardOf(p) || p.documents[p.documents.push(A.sheet("pcb", "One")) - 1], cu = S.preset(2).layers.filter(S.isCopper), half = (x0, x1) => [[x0, 0], [x1, 0], [x1, 10], [x0, 10]];
  b.outline = half(0, 30);
  b.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], cu), substacks: [{id: "one", name: "FPC 1L", flex: true, layers: S.flexLayers(["Top"], cu)}],
    regions: [{id: "a", name: "A", stack: "one", points: half(0, 15)}, {id: "b", name: "B", stack: "one", points: half(15, 30)}]});
  b.items.push({id: "p1", kind: "pad", number: "", layer: "Multi", x: 5, y: 5, w: 1.5, h: 1.5, shape: "circle", drill: .8, net: "A"}, {id: "t", kind: "track", layer: "Top", net: "A", width: .2, points: [[5, 5], [25, 5]]});
  const F = WaffleFabOutputs, single = F.build(p, b, {date}), file = (r, ext) => r.files.find(f => f.name.endsWith(ext));
  assert.ok(!file(single, ".GBL") && file(single, ".GTL")); assert.deepEqual(single.warnings, []);
  assert.match(file(single, ".GTL").content, /FileFunction,Copper,L1,Top/); assert.match(file(single, "-Plated.TXT").content, /Plated,1,1,PTH/);
  // A part on the side without copper keeps its side in IPC-2581, and the outer layers of a flex on inner copper are Top and Bot.
  {
    const q = A.clone(p), own = q.documents.find(d => d.id === b.id); require(require("../support/app-source-paths.cjs").appFile("ipc2581.js"));
    q.library.push({id: "c", name: "C", category: "C", prefix: "C", value: "", symbol: {pins: [], shapes: []}, footprint: {pads: [{number: "1", name: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Multi", drill: .5}], shapes: []}});
    own.items.push({id: "c1", kind: "part", def: "c", ref: "C1", value: "", x: 20, y: 5, angle: 0, layer: "Bottom", mirror: true, pinNets: {1: "A"}});
    const xml = WaffleIPC2581.build(q, own, {date}).content;
    assert.deepEqual(WaffleIPC2581.check(xml).errors, []); assert.match(xml, /<Component refDes="C1"[^>]* layerRef="COMPONENT_BOTTOM"/);
    const four = S.preset(4).layers.filter(S.isCopper);
    own.items = own.items.filter(i => i.kind === "pad");
    own.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.preset(4).layers, substacks: [{id: "one", name: "FPC 2L", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], four)}], regions: own.stackup.regions});
    const inner = F.build(q, own, {date});
    assert.match(file(inner, ".G1").content, /FileFunction,Copper,L1,Top/); assert.match(file(inner, ".G2").content, /FileFunction,Copper,L2,Bot/);
  }
  const notes = P.orderNotes(p, b.id, {vendor: "JLCPCB", date}).text;
  assert.match(notes, /^Layers: +1\r$/m); assert.match(notes, /^Flex base material: +Polyimide coverlay\r$/m); assert.match(notes, /^Thickness: +0\.\d+ mm \(stack-up\)\r$/m); assert.doesNotMatch(notes, /rigid-flex/);
  const d = P.create(p, {board: b.id, rows: 1, cols: 2}); p.documents.push(d);
  assert.deepEqual(P.check(p, d).items.filter(i => i.level === "error"), [], "a panel takes a board of several regions with one stack");
  const r = P.build(p, d, {date}); gerbersClean(r); assert.ok(!file(r, ".GBL")); assert.equal(r.model.layers.get("Top").filter(f => f.instance).length, 4);
  d.panel.cells = {"0,1": {mirror: true}};
  assert.throws(() => P.build(p, d, {date}), /copper on one side only.*Turn off “Flipped” for this board/);
  // The boards and the frame between them are one sheet, whichever way the boards lie and with uneven films.
  const four = S.preset(4); four.layers.find(l => l.type === "Solder Mask").thickness = .05;
  const own = S.flexLayers(["Top", "Inner 1"], four.layers); own[0].thickness = .05;
  b.stackup = S.normalize({...four, substacks: [{id: "one", name: "FPC 2L", flex: true, layers: own}], regions: b.stackup.regions});
  for (const cells of [{}, {"0,0": {mirror: true}}, {"0,0": {mirror: true}, "0,1": {mirror: true}}]) {
    d.panel.cells = cells;
    const flat = P.flatten(p, d).doc, copper = WaffleRigidFlex.regionsResolved(flat, new Map()).regions.map(r => r.layers.filter(S.isCopper).map(l => l.z0.toFixed(4)).join());
    assert.equal(new Set(copper).size, 1, JSON.stringify(cells) + ": " + copper);
  }
}

// ---- boards of different build-up: the panel is made, with a warning ----
{
  const p = A.project("Mix", []), a = boardOf(p), S = WaffleStackup, set = (b, t) => { b.stackup = S.normalize(S.preset(2)); b.stackup.layers.find(l => l.type === "Dielectric").thickness = t; };
  p.documents = [a]; const c = A.sheet("pcb", "Thin"); p.documents.push(c);
  for (const b of [a, c]) b.outline = [[0, 0], [30, 0], [30, 10], [0, 10]];
  set(a, 1.51); set(c, 1.51);
  const d = P.create(p, {board: a.id, rows: 1, cols: 2, cells: {"0,1": {board: c.id}}}); p.documents.push(d);
  const warned = () => [P.build(p, d, {date}).warnings.filter(w => /different layer stacks/.test(w)).length, codes(P.check(p, d)).filter(x => x === "stack-difference").length];
  assert.deepEqual(warned(), [0, 0]);
  set(c, .4); assert.deepEqual(warned(), [1, 1]); assert.match(P.check(p, d).items.find(i => i.code === "stack-difference").message, /and Thin have different layer stacks: 1\.6\d* mm against 0\.4\d* mm thick/);
  set(c, 1.51); c.stackup.layers.find(l => l.type === "Dielectric").material = "Rogers 4350B"; S.touch(c); assert.deepEqual(warned(), [1, 1]);
  delete c.stackup; assert.deepEqual(warned(), [0, 0], "a board that stores no stack has nothing to differ in but its thickness");
}

// ---- format: old panels are unchanged, new fields optional, unknown fields kept ----------------
{
  const {p, d} = withPanel({rows: 2, cols: 3});
  const n = P.normalize(d.panel);
  for (const k of ["spacingY", "alternate", "thieving", "mill", "preset"]) assert.ok(!(k in n), k + " is absent unless set");
  assert.ok(!("manual" in n.tabs));
  const G = P.layout(p, d, null, {date});
  assert.deepEqual([G.W, G.H], [112, 60], "a version-1 panel lays out as before");
  // A newer Waffle's field survives normalize and validation (forward compatibility).
  d.panel = {...d.panel, futureField: {x: 1}};
  assert.deepEqual(P.normalize(d.panel).futureField, {x: 1});
  A.validate(JSON.parse(JSON.stringify(p)));
  assert.throws(() => P.validate({board: "b", alternate: "diagonal"}), /alternate/);
  assert.throws(() => P.validate({board: "b", spacingY: "3"}), /spacingY/);
  assert.throws(() => P.validate({board: "b", tabs: {manual: []}}), /manual/);
  // Equal X and Y gaps store one value; out-of-range manual keys are dropped.
  const m = P.normalize({board: "b", rows: 2, cols: 2, spacing: 2, spacingY: 2, tabs: {manual: {"5,5:top": [.5], "0,0:left": [.9, .1, 2]}}});
  assert.ok(!("spacingY" in m));
  assert.deepEqual(m.tabs.manual, {"0,0:left": [.1, .9, 1]});
}

// ---- separate X / Y gaps and alternating rotation ------------------------------------------
{
  const {p, d} = withPanel({rows: 2, cols: 2, spacing: 2, spacingY: 5});
  const G = P.layout(p, d);
  assert.equal(G.spacingX, 2); assert.equal(G.spacingY, 5);
  assert.equal(G.instances[2].box[1] - G.instances[0].box[3], 5, "row gap");
  assert.equal(G.instances[1].box[0] - G.instances[0].box[2], 2, "column gap");
  // Rails keep the row gap as their routing gap.
  assert.equal(G.instances[0].box[1] - G.rails.find(r => r.side === "top").rect[3], 5);
  for (const [alt, want] of [["rows", "0,0,180,180"], ["cols", "0,180,0,180"], ["both", "0,180,180,0"]]) {
    d.panel = P.normalize({...d.panel, alternate: alt});
    assert.equal(P.layout(p, d).instances.map(i => i.rotation).join(), want, alt);
  }
  // A cell's own rotation wins over the alternation.
  d.panel = P.normalize({...d.panel, alternate: "both", cells: {"0,1": {rotation: 90}}});
  assert.equal(P.layout(p, d).instances[1].rotation, 90);
  gerbersClean(P.build(p, d, {date}));
}

// ---- dragged tabs -------------------------------------------------------------------------
{
  const {p, d} = withPanel({rows: 1, cols: 2, rails: {top: false, bottom: false, left: false, right: false, width: 5}, tabs: {perEdge: 2, width: 3}});
  let G = P.layout(p, d);
  const between = G.tabs.filter(t => t.key === "0,0:right");
  assert.equal(between.length, 2); assert.deepEqual(between.map(t => r4(t.frac)), [.3333, .6667]);
  d.panel = P.normalize({...d.panel, tabs: {...d.panel.tabs, manual: {"0,0:right": [.25]}}});
  G = P.layout(p, d);
  const t = G.tabs.filter(t => t.key === "0,0:right");
  assert.equal(t.length, 1); assert.ok(t[0].manual);
  const inst = G.instances[0], centre = (t[0].rect[1] + t[0].rect[3]) / 2;
  assert.ok(Math.abs(centre - (inst.box[1] + .25 * 22)) < 1e-6, "the tab sits where it was dragged");
  // Near the end of the edge the tab is clamped onto the board edge; an empty list removes the edge's tabs.
  d.panel = P.normalize({...d.panel, tabs: {...d.panel.tabs, manual: {"0,0:right": [0]}}});
  assert.ok(Math.abs(P.layout(p, d).tabs.find(x => x.key === "0,0:right").rect[1] - inst.box[1]) < 1e-6);
  d.panel = P.normalize({...d.panel, tabs: {...d.panel.tabs, manual: {"0,0:right": []}}});
  const C = P.check(p, d);
  assert.ok(codes(C).includes("pieces") || codes(C).includes("no-tabs"), "no tab holds the two boards: " + codes(C));
}
function r4(v) { return Math.round(v * 1e4) / 1e4; }

// ---- copper thieving ----------------------------------------------------------------------
{
  const {p, d} = withPanel({rows: 2, cols: 2});
  d.panel = P.applyPreset(d.panel, "assembly-frame");
  const G = P.layout(p, d);
  assert.ok(G.thieving.dots.length > 100);
  const T = d.panel.thieving;
  for (const q of G.thieving.dots) {
    assert.ok(G.rails.some(r => q[0] - T.size / 2 >= r.rect[0] + T.clearance - 1e-6 && q[0] + T.size / 2 <= r.rect[2] - T.clearance + 1e-6 &&
      q[1] - T.size / 2 >= r.rect[1] + T.clearance - 1e-6 && q[1] + T.size / 2 <= r.rect[3] - T.clearance + 1e-6), "dot inside a rail");
    for (const f of G.fiducials) assert.ok(Math.hypot(q[0] - f.at[0], q[1] - f.at[1]) > f.opening / 2 + T.clearance + T.size / 2 - 1e-6, "clear of fiducials");
    for (const h of G.tooling) assert.ok(Math.hypot(q[0] - h.at[0], q[1] - h.at[1]) > h.d / 2 + T.clearance + T.size / 2 - 1e-6, "clear of tooling holes");
  }
  assert.equal(new Set(G.thieving.dots.map(q => q.join())).size, G.thieving.dots.length, "one dot per spot where rails overlap");
  const m = P.analyse(p, d, {date});
  for (const layer of m.stack) assert.ok(m.layers.get(layer).filter(f => f.fn === "NonConductor").length >= G.thieving.dots.length, layer);
  assert.ok(!P.check(p, d).items.some(i => i.level === "error"));
  d.panel = P.normalize({...d.panel, thieving: {...d.panel.thieving, pattern: "hatch"}});
  const H = P.layout(p, d);
  assert.ok(H.thieving.hatch.length > 10 && !H.thieving.dots.length);
  gerbersClean(P.build(p, d, {date}));
  // Off by default and in old panels.
  assert.equal(P.layout(p, withPanel().d).thieving.dots.length, 0);
}

// ---- routing-bit fillets --------------------------------------------------------------------
{
  const {p, d} = withPanel({rows: 2, cols: 2, mill: {radius: .8}});
  const G = P.layout(p, d), arcs = [...G.profile.segs.outer.flat(), ...G.profile.segs.holes.flat()].filter(s => s.kind === "arc");
  assert.ok(arcs.length >= 8, "inside corners filleted");
  assert.ok(arcs.every(a => a.r <= .8 + 1e-9 && a.r > 0));
  // Every segment chains end to start (a closed, continuous contour).
  const at = (c, r, a) => [c[0] + r * Math.cos(a * Math.PI / 180), c[1] - r * Math.sin(a * Math.PI / 180)];
  for (const loop of [...G.profile.segs.outer, ...G.profile.segs.holes]) loop.forEach((s, i) => {
    const n = loop[(i + 1) % loop.length], end = s.kind === "arc" ? at(s.c, s.r, s.end) : s.b, start = n.kind === "arc" ? at(n.c, n.r, n.start) : n.a;
    assert.ok(Math.hypot(end[0] - start[0], end[1] - start[1]) < 1e-4, "continuous at " + i);
  });
  const r = P.build(p, d, {date});
  gerbersClean(r);
  assert.match(r.files.find(f => /\.GM1$/.test(f.name)).content, /G0[23]/);
  assert.ok(WaffleBoardShape.fresh(P.flatten(p, d).doc), "the flat preview's shape is current");
  // A bit wider than the gap is an error.
  d.panel = P.normalize({...d.panel, mill: {radius: 1.5}});
  assert.ok(codes(P.check(p, d)).includes("mill-gap"));
  // Square concave corner: fillet geometry.
  const f = P.fillet([[0, 0], [10, 0], [10, 10], [5, 10], [5, 5], [0, 5]].reverse(), 1);
  assert.ok(f.segs.some(s => s.kind === "arc" && Math.abs(s.r - 1) < 1e-9));
}

// ---- component checks ----------------------------------------------------------------------
{
  // An edge connector (pads on the edge) where a tab lands is an error.
  const {p, b, d} = withPanel({rows: 1, cols: 2, rails: {top: false, bottom: false, left: false, right: false, width: 5}, tabs: {perEdge: 1, width: 3}});
  b.items.push({id: "gf1", kind: "pad", x: 35.6, y: 11, w: 1.5, h: 2, shape: "rect", layer: "Top", number: "1", net: "GND"});
  let c = P.check(p, d);
  assert.ok(c.items.some(i => i.code === "tab-edge-connector" && i.level === "error" && i.at), JSON.stringify(codes(c)));
  // Dragging the tab away clears it.
  d.panel = P.normalize({...d.panel, tabs: {...d.panel.tabs, manual: {"0,0:right": [.15]}}});
  assert.ok(!codes(P.check(p, d)).includes("tab-edge-connector"));
  // A component next to a tab is a warning.
  b.items.pop();
  const def = p.library.find(x => x.footprint?.pads?.length);
  b.items.push({id: "near", kind: "part", def: def.id, ref: "X9", x: 33.5, y: 3.6, angle: 0});
  c = P.check(p, d);
  assert.ok(c.items.some(i => i.code === "tab-component" && i.level === "warning"), JSON.stringify(c.items.map(i => i.code + ":" + i.message)));
}
{
  // V-score through a component is an error; close to it a warning.
  const {p, b, d} = withPanel({rows: 2, cols: 2, separation: "vscore"}); rectangular(b);
  const def = p.library.find(x => x.footprint?.pads?.length);
  b.items.push({id: "over", kind: "part", def: def.id, ref: "X1", x: 35.8, y: 11, angle: 0});
  let c = P.check(p, d);
  assert.ok(c.items.some(i => i.code === "vscore-component" && i.level === "error" && /runs through board \d X1/.test(i.message)), JSON.stringify(codes(c)));
  assert.ok(c.items.some(i => i.code === "part-overhang" && i.level === "error"), "overhangs into the neighbour");
  b.items.at(-1).x = 30;
  c = P.check(p, d);
  assert.ok(!c.items.some(i => i.code === "vscore-component" && i.level === "error"));
}
{
  // The sample panel is clean apart from the local-fiducial note.
  const {p, d} = withPanel({rows: 2, cols: 3});
  assert.deepEqual(P.check(p, d).items.filter(i => i.level !== "info"), []);
  assert.ok(codes(P.check(p, d)).includes("local-fiducials"));
}

// ---- presets ------------------------------------------------------------------------------
{
  const {p, b, d} = withPanel({rows: 3, cols: 1, cells: {"0,0": {rotation: 90}}});
  for (const pr of P.PRESETS) {
    const n = P.applyPreset(d.panel, pr.id, p);
    assert.equal(n.board, b.id, pr.id + " keeps the board"); assert.equal(n.preset, pr.id);
    assert.deepEqual(n.cells["0,0"], {rotation: 90}, pr.id + " keeps the cells");
    if (pr.params.rows) assert.equal(n.rows, pr.params.rows);
  }
  assert.throws(() => P.applyPreset(d.panel, "nope"), /Unknown panel preset/);
  // Every preset builds clean Gerbers (V-score needs the rectangular board).
  rectangular(b);
  for (const pr of P.PRESETS) {
    const q = withPanel(); rectangular(boardOf(q.p)); q.d.panel = P.applyPreset(q.d.panel, pr.id, q.p);
    if (pr.id === "jlc-vscore-2x2") q.d.panel = P.normalize({...q.d.panel, rows: 3, cols: 2});   // 70 mm minimum
    const c = P.check(q.p, q.d);
    assert.deepEqual(c.items.filter(i => i.level === "error"), [], pr.id);
    gerbersClean(P.build(q.p, q.d, {date}));
  }
  // Applying a preset drops dragged tabs and turns thieving off unless the preset sets it.
  d.panel = P.normalize({...P.applyPreset(d.panel, "assembly-frame"), tabs: {...d.panel.tabs, manual: {"0,0:right": [.5]}}});
  const q = P.applyPreset(d.panel, "frame-mousebite");
  assert.ok(!q.tabs.manual); assert.ok(!q.thieving?.enabled);
}

// ---- fill a panel size, drawing, linked boards ------------------------------------------------------
{
  const {p, b, d} = withPanel();
  d.panel = P.applyPreset(d.panel, "mousebite-5mm-rails");
  const f = P.fitArray(p, d, [100, 100]);
  assert.ok(f.count >= 4 && f.size[0] <= 100 && f.size[1] <= 100, JSON.stringify(f));
  d.panel = P.normalize({...d.panel, rows: f.rows, cols: f.cols, rotation: f.rotation});
  const G = P.layout(p, d);
  assert.ok(G.W <= 100 + 1e-6 && G.H <= 100 + 1e-6 && G.instances.length === f.count);
  assert.equal(P.fitArray(p, d, [10, 10]).count, 0);
  const v = withPanel({rows: 3, cols: 2, separation: "vscore"}); rectangular(boardOf(v.p));
  const svg = P.drawing(v.p, v.d, {date}).content;
  assert.match(svg, /V-CUT X 36/); assert.match(svg, /V-CUT Y /); assert.match(svg, /72 mm/);
  assert.equal((svg.match(/<svg /g) || []).length, 1);
  // Linked: editing the board changes the panel without touching the panel document.
  const before = JSON.stringify(d.panel), L0 = P.layout(p, d), a0 = L0.W * L0.H;
  b.outline = b.outline.map(q => [q[0] * 1.1, q[1]]); delete b.boardShape;
  { const L1 = P.layout(p, d); assert.ok(L1.W * L1.H > a0, "the panel grows with its board"); } assert.equal(JSON.stringify(d.panel), before);
}

// ---- headless: panel_report / panel_setup ----------------------------------------------------
{
  const p = WaffleParts.example(), b = boardOf(p);
  const r0 = P.headless(p, {op: "report"});
  assert.equal(r0.exists, false); assert.equal(r0.panel_id, null); assert.equal(p.documents.filter(d => d.kind === "panel").length, 0, "report adds nothing");
  assert.ok(r0.outputs.some(n => /-Panel-Drawing\.svg$/.test(n)));
  const s = P.headless(p, {op: "setup", preset: "frame-mousebite", params: {rows: 2, cols: 3, spacing_y: 3, cells: {"1,2": {rotation: 180}}, thieving: {enabled: true}}});
  assert.equal(s.created, true); assert.equal(s.boards, 6); assert.deepEqual(s.spacing, [2.4, 3]);
  const doc = p.documents.find(d => d.kind === "panel");
  assert.deepEqual(doc.panel.cells, {"0,1": {rotation: 180}}, "cells are 1-based in the API");
  assert.ok(s.thieving > 0);
  const s2 = P.headless(p, {op: "setup", fill: [100, 100]});
  assert.equal(s2.created, false); assert.equal(s2.panel_id, doc.id, "the board's panel is changed, not duplicated");
  assert.ok(s2.size[0] <= 100 && s2.size[1] <= 100);
  const r = P.headless(p, {op: "report", date: date.toISOString()});
  assert.equal(r.exists, true); assert.equal(r.board, b.name); assert.ok(Array.isArray(r.check));
  assert.throws(() => P.headless(p, {op: "setup", preset: "nope"}), /Unknown panel preset/);
  // Cells go out as they come in, and one that is not on the panel is refused with the project left as it was.
  const flipped = P.headless(p, {op: "setup", params: {rows: 2, cols: 3, cells: {"1,2": {mirror: true}}}});
  assert.deepEqual(flipped.cells, {"1,2": {mirror: true}});
  assert.deepEqual(P.headless(p, {op: "setup", params: {cells: flipped.cells}}).cells, flipped.cells);
  const kept = JSON.stringify(p);
  for (const cells of [{"9,9": {skip: true}}, {"0,0": {skip: true}}]) assert.throws(() => P.headless(p, {op: "setup", params: {rows: 4, cells}}), /cell/i);
  for (const key of ["9,0:top", "0,3:left", "0,0:middle"]) assert.throws(() => P.headless(p, {op: "setup", params: {rows: 4, tabs: {manual: {[key]: [.5]}}}}), /tabs\.manual: .* is not on this array/);
  assert.throws(() => P.headless(p, {op: "setup", params: {rows: 4}, fill: [5, 5]}), /Not even one board/);
  assert.equal(JSON.stringify(p), kept, "a refused setup changes nothing");
  assert.equal(P.normalize({board: b.id, rows: null, tabs: {width: null}}).tabs.width, P.DEFAULTS.tabs.width, "null is not zero");
  // A preset sets the separation of every gap.
  const mixed = {...P.normalize({board: b.id, rows: 2, cols: 2, cuts: {"y:0": "vscore"}})};
  assert.ok(mixed.cuts["y:0"]); assert.deepEqual(P.applyPreset(mixed, "frame-mousebite").cuts || {}, {});
  A.validate(JSON.parse(JSON.stringify(p)));
}
// The two lazy loads must keep their initiating document, including when the next project is a copy.
require("../support/async-suite.cjs")(async () => {
  const p = WaffleParts.example(), q = A.clone(p), board = boardOf(p);
  let project = p, active = board.id, edits = 0, tool;
  const host = {project:()=>project, doc:()=>project.documents.find(d=>d.id===active), revision:()=>0,
    watchFocus:()=>()=>false, afterWait:(moved,run)=>run(),
    activeProjectId:()=>"p", session:id=>({id, projectEpoch:1, project}),
    selectDocument:id=>{active=id;}, info(){}, edit:fn=>{edits++;fn();}, addLiveTool:t=>{tool=t;}};
  globalThis.WaffleShell = {openTool:spec=>spec.args.docId};
  globalThis.WaffleLazy = {async need(name) {
    if (name === "WafflePanelUI") {
      globalThis.document = {createElement(){}, addEventListener(){}};globalThis.WaffleNavCommon = {ready:attach=>attach(host)};
      require(require("../support/app-source-paths.cjs").appFile("panel-ui.js"));
      delete globalThis.document;delete globalThis.WaffleNavCommon;
    } else assert.equal(name,"WaffleUIKit");
  }};
  for (const copy of [q,p]) {
    const pending = P.open(host);
    project = copy;
    assert.equal(await pending,null);
  }
  assert.equal(edits,0);
  const panel = await P.open(host);
  assert.equal(host.doc().panel.board,board.id);
  active = board.id;
  assert.equal(await P.open(host),panel);
  assert.equal(edits,1);
  const hit = () => tool.at([12,12],10).box;
  const before = hit();
  project = A.clone(p);
  boardOf(project).outline = [[0,0],[80,0],[80,50],[0,50]];
  const after = hit();
  assert.notDeepEqual(after,before);
  assert.deepEqual(after,P.layout(project,host.doc()).instances[0].box);
  // The tabs of an edge by hand, through the tool: Delete takes the tab that was picked, also after a drag gave the tabs
  // of its edge other numbers. The teeth of this edge leave no room for the first of three automatic tabs.
  {
    const teeth = [0, 2, 4, 6, 8, 10, 12, 14, 24.5, 34, 36, 38].flatMap(x => [[x, 3], [x, 0], [x + 1, 0], [x + 1, 3]]);
    const own = A.project("Teeth"), b = A.sheet("pcb", "Teeth"); own.documents = [b]; b.outline = [...teeth, [40, 3], [40, 30], [0, 30]];
    const d = P.create(own, {board: b.id, rows: 1, cols: 1, tabs: {perEdge: 3, width: 3}}); own.documents.push(d); project = own; active = d.id;
    Object.assign(host, {view: () => ({scale: () => 10}), redraw() {}});
    const key = "0,0:top", top = () => P.layout(project, d).tabs.filter(t => t.key === key), at = () => top().map(t => t.frac).sort(), automatic = JSON.stringify(d.panel);
    const middle = t => [(t.rect[0] + t.rect[2]) / 2, (t.rect[1] + t.rect[3]) / 2], find = frac => middle(top().find(t => t.frac === frac));
    const pick = frac => { tool.press(find(frac), {}); tool.drop(); }, drag = (frac, mm) => { const from = find(frac); tool.press(from, {}); tool.move([from[0] + mm, from[1]], {}); tool.drop(); };
    assert.deepEqual(at(), [.5, .75]);
    pick(.5); drag(.5, 1); assert.deepEqual(at(), [.525, .75]);
    tool.commands.delete(); assert.deepEqual(at(), [.75], "the dragged tab goes");
    d.panel = JSON.parse(automatic);
    pick(.75); drag(.5, 1); tool.commands.delete(); assert.deepEqual(at(), [.525], "the picked tab goes when the other was dragged");
    d.panel = JSON.parse(automatic);
    pick(.5); drag(.5, 12.5); assert.deepEqual(at(), [.75, .8125]);
    tool.commands.delete(); assert.deepEqual(at(), [.75], "past its neighbour as well");
    d.panel = JSON.parse(automatic);
    pick(.75); d.panel.tabs.perEdge = 1; const one = JSON.stringify(d.panel);
    tool.commands.delete(); assert.equal(JSON.stringify(d.panel), one, "a picked tab that is no longer there takes no other with it");
  }
  console.log("PASS panel-v2: layout, headless, lazy panel opening and hit testing across projects");
});
