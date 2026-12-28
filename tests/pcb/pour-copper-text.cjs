"use strict";
// Text on copper and the pour round it. A pour keeps its clearance from the rectangle the plotted ink fills,
// square cornered as Altium stores its fills: the ink the films plot and the design rules measure (WafflePCBText),
// in its own font, on its own side, showing what its field shows.
//   * the clearance on every side, and no more than asked, for board, footprint and annotation text;
//   * copper poured for a box guessed from the text's length reads stale, and no other pour's signature moves;
//   * copper that came with the board stays current, and films are made of it, until its pour is poured here;
//   * so does copper round a text whose ink moved on the board though its own outline did not change;
//   * a field that shows something else makes the pour stale though the text was not edited: through undo, a saved
//     project and the editor's kept signing, and a refill of the changed rows gives a full repour's copper;
//   * a field that mirrors the box of its text is another signature, in the earlier versions too;
//   * a saved project's copper stays current where its text shows a field of another document;
//   * a field of a part in the hand is read again once the drag is given up;
//   * a mention of a part's pin, which only notes show, is printed as written whatever modules are loaded;
//   * an edit elsewhere works no ink out again, and a missing text or field module is refused.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "vectorize", "stackup", "net-intent", "signals", "query",
  "hierarchy", "calculation-intent", "calculation-core", "note-fields", "query-fields", "rules", "project-rules", "viastack", "board-shape", "polygon-pour", "undo-store"]) require(appFile(m + ".js"));
const {nativeRoundTrip} = require("../support/native-cad.cjs");
const P = WafflePolygonPour, I = P._internal, T = WafflePCBText, U = WaffleUndoStore, J = WaffleJournal;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const GAP = .3, only = process.argv[2]; // (a case's name runs that case alone)
let passed = 0;
const test = (name, run) => { if (only && !name.includes(only)) return; run(); passed++; console.log("ok - " + name); };

function board(items, library = []) {
  const project = Waffle.project("Text on copper"), doc = project.documents.find(d => d.kind === "pcb");
  const pour = (id, layer, k, ...at) => Object.assign(P.make(rect(...at), {layer, net: "GND", clearance: GAP, removeDeadCopper: false, pourIndex: k}), {id});
  project.library.push(...library);
  doc.outline = rect(0, 0, 60, 40);
  doc.items = [pour("top", "Top", 0, 1, 1, 40, 39), pour("bottom", "Bottom", 1, 1, 1, 40, 39), pour("apart", "Top", 2, 45, 1, 59, 39), ...items];
  WaffleSignals.attach(project);
  return {project, doc, defs: new Map(project.library.map(d => [d.id, d]))};
}
const fill = (b, more) => P.apply(b.doc, b.defs, {project: b.project, reuse: false, ...more});
const stale = b => P.stale(b.doc, b.defs, {project: b.project});
const find = (b, id) => b.doc.items.find(i => i.id === id);
const label = (id, x, y, text, more) => ({id, kind: "label", layer: "Top", x, y, angle: 0, size: 2, text, ...more});
// A row's plotted ink on a layer (WafflePCBText.collect, what the films are made of): edges, each with its reach.
function ink(b, id, layer) {
  const out = [], one = e => { assert.equal(e.kind ?? "line", "line"); return [e.a ?? e[0], e.b ?? e[1]]; };
  T.collect({item: find(b, id), doc: b.doc, project: b.project, defs: b.defs, diagnose() {}, emit(member, role, on, shape) {
    if (on !== layer) return;
    if (shape.kind === "stroke") for (const e of shape.centerline) out.push([...one(e), shape.width / 2]);
    else for (const i of shape.islands) for (const e of i.outer) out.push([...one(e), 0]);
  }});
  assert.ok(out.length, id + " prints on " + layer);
  return out;
}
const copperEdges = (b, layer) => b.doc.pcbDrawing.pours.filter(r => r.layer === layer).flatMap(r => P.rings(r).flatMap(q => {
  const out = []; for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) out.push([[q[j], q[j + 1]], [q[i], q[i + 1]]]); return out;
}));
const covered = (b, layer, x, y) => b.doc.pcbDrawing.pours.some(r => r.layer === layer && P.rings(r).filter(q => I.core.pointInRing(x, y, q) === 1).length % 2 === 1);
// The pour clears the row's text by the clearance and takes no more: the opening's sides stand at it, seen along the
// text (angle: the text's own turn on the board), and its corners are square.
function clears(b, id, layer = "Top", angle = 0) {
  const drawn = ink(b, id, layer), edges = copperEdges(b, layer);
  let least = Infinity;
  for (const [p, q, reach] of drawn) for (const [u, v] of edges) least = Math.min(least, WaffleGeometry.closestSegments(p, q, u, v).d - reach);
  assert.ok(least > GAP - 2e-4, id + ": the copper stands " + least + " mm from the ink");
  const c = Math.cos(-angle * Math.PI / 180), s = Math.sin(-angle * Math.PI / 180), turn = ([x, y]) => [x * c - y * s, x * s + y * c], back = ([x, y]) => [x * c + y * s, y * c - x * s];
  const at = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [p, q, r] of drawn) for (const e of [p, q]) { const [x, y] = turn(e); at[0] = Math.min(at[0], x - r); at[1] = Math.min(at[1], y - r); at[2] = Math.max(at[2], x + r); at[3] = Math.max(at[3], y + r); }
  const out = GAP + .02, on = GAP - .02, mx = (at[0] + at[2]) / 2, my = (at[1] + at[3]) / 2;
  for (const [x, y, want] of [[at[0] - out, my, true], [at[2] + out, my, true], [mx, at[1] - out, true], [mx, at[3] + out, true],
    [at[0] - on, at[1] - on, false], [at[2] + on, at[1] - on, false], [at[0] - on, at[3] + on, false], [at[2] + on, at[3] + on, false], [mx, my, false]])
    assert.equal(covered(b, layer, ...back([x, y])), want, id + ": copper at " + back([x, y]).map(v => v.toFixed(3)));
  return at;
}
// A glyph source for TrueType text where there is no canvas: wide letters, their feet below the baseline.
const glyphs = {available: () => true, metrics: () => ({cap: .7, descent: .2, cell: 1.2}), advance: (key, s) => s.length * 1.1, glyph: () => [{outer: [[0, .1], [1, .1], [1, -.7], [0, -.7]], holes: []}]};
const chip = {id: "chip", name: "Chip", parameters: {}, footprint: {name: "Chip", pads: [{number: "1", x: 0, y: 4, w: 1, h: 1, shape: "rect", layer: "Top"}],
  shapes: [{kind: "text", layer: "Top", x: -4, y: 0, angle: 0, size: 1.4, text: ".Designator"}]}};
const part = (id, x, y, more) => ({id, kind: "part", def: "chip", ref: "U1", value: "10k", x, y, angle: 0, layer: "Top", pinNets: {}, ...more});

test("another project name whose box is the mirror image of the first: every version of the signature sees it", () => {
  const b = board([label("text", 0, 3, "{project.name}", {justify: "bottom-right"})]), row = find(b, "text");
  b.doc.outline = rect(-60, -40, 60, 40);
  find(b, "top").points = rect(-58, -38, 58, 38);
  const left = name => { b.project.name = name; return Math.min(...ink(b, "text", "Top").flatMap(([p, q, r]) => [p[0] - r, q[0] - r])); };
  row.x = -(left("Power") + left("Power state")) / 2;
  assert.ok(left("Power") > 1 && Math.abs(left("Power") + left("Power state")) < 1e-9);
  for (const signatureVersion of [4, 5, 6]) {
    const [now, then] = ["Power", "Power state"].map(name => { b.project.name = name; return P.polygonSignatures(b.doc, b.defs, {project: b.project, signatureVersion}).top; });
    assert.notEqual(now, then);
  }
});
test("a pour keeps its clearance from the plotted ink of every text on its copper, and takes no more", () => {
  T.setGlyphSource(glyphs);
  const b = board([
    label("long", 4, 5, "WWWWWWWWWWWWWWWWWWWWMM", {size: 1.5}), label("thin", 4, 10, "illiillii.,;:i"), label("right", 38, 13, "RIGHT", {justify: "bottom-right"}),
    label("wide", 4, 17, "TRUETYPE", {font: "truetype"}), label("turned", 30, 30, "Turned gy", {angle: 30}), label("kicad", 4, 22, "Kicad_jy", {strokeFont: "kicad", width: .4}),
    label("mirrored", 38, 6, "MIRRORED", {layer: "Bottom"}), label("under", 10, 30, "BACK gj", {layer: "Bottom", angle: 90}),
    part("own", 12, 30), part("noted", 24, 22, {def: "bare", ref: "NOTE12345", boardLabels: [{field: "ref", at: [-3, 0], angle: 0, size: 1.6, layer: "Top"}]}),
  ], [chip, {id: "bare", name: "Bare", footprint: {name: "Bare", pads: [], shapes: []}}]);
  fill(b);
  for (const id of ["long", "thin", "right", "wide", "kicad", "own", "noted"]) clears(b, id);
  clears(b, "turned", "Top", 30);
  assert.ok(clears(b, "mirrored", "Bottom")[2] < 38.2, "mirrored text runs left from its place");
  clears(b, "under", "Bottom", 90);
  assert.deepEqual(stale(b), []);
  T.setGlyphSource(null);
});

// The board as its file has it from a build that signed with version 5.
function signBefore(b, inputs) {
  Object.assign(b.doc.pcbDrawing, {pourSignatures: {...inputs}, pourSignatureVersion: 5});
  for (const id in inputs) find(b, id).copperBasis.inputs = inputs[id];
}

test("copper from before reads stale where a text reaches it, and every other pour keeps its signature", () => {
  // ("off" runs away from the bottom pour, 7 mm beside it)
  const b = board([label("text", 10, 10, "WWWWWWWWWW"), label("off", 47, 10, "WWWWWWWWWW", {layer: "Bottom", mirrored: false}), {id: "via", kind: "via", layer: "Multi", net: "A", x: 20, y: 20, diameter: .8, drill: .4}]);
  fill(b);
  // The signatures the engine gave this board while it cleared the guessed box.
  const before = {"top": "5:926956917f662679", "bottom": "5:714b4a411796af0f", "apart": "5:2aeedba6e63bffe2"}, now = P.polygonSignatures(b.doc, b.defs, {project: b.project, signatureVersion: 5});
  assert.equal(now.bottom, before.bottom);assert.equal(now.apart, before.apart);
  signBefore(b, before);
  assert.deepEqual(stale(b), ["top"]);
  assert.equal(P.outputCopper(b.doc, b.defs, {project: b.project, solve: false}).state, "pending", "no film is made of it");
  // The same copper when it came with the board (source) is not this engine's: it is current, and films are made of it.
  const {pours} = b.doc.pcbDrawing;
  for (const r of pours) r.source = "altium";
  signBefore(b, before);
  assert.deepEqual(stale(b), []);
  const films = P.outputCopper(b.doc, b.defs, {project: b.project, solve: true});
  assert.equal(films.state, "current");assert.ok(films.regions.every((r, n) => r === pours[n]));
  // A property of the ink alone, which the text's signed fields do not hold.
  fill(b);find(b, "text").justify = "bottom-right";
  assert.deepEqual(stale(b), ["top"]);
});

test("a text turned to stay upright makes the pour stale where its ink moves, and only there", () => {
  // (centred, the half turn leaves the text's own frame as it was; descenders change sides on the board, capitals do not)
  const b = board([label("text", 20, 20, "gjpqy", {angle: 180, justify: "center"})]);
  for (const upright of [true, false]) {
    fill(b);assert.deepEqual(stale(b), []);
    find(b, "text").upright = upright;
    assert.deepEqual(stale(b), ["top"], "upright " + upright);
    fill(b);clears(b, "text", "Top", 180);
  }
  find(b, "text").text = "TEST";fill(b);
  const poured = JSON.stringify(b.doc.pcbDrawing.pours);
  find(b, "text").upright = true;
  assert.deepEqual(stale(b), [], "the same rectangle");
  fill(b);assert.equal(JSON.stringify(b.doc.pcbDrawing.pours), poured);
});

// The editor's journal and its kept signing, over fields of another part, of the project, and the part's own.
test("a field that shows something else makes the pour stale, and undo makes it current again", () => {
  const b = board([label("shows", 6, 8, "=C1.Value"), label("named", 6, 20, ".Revision"), part("cap", 50, 20, {ref: "C1", value: "1u"}), part("own", 12, 30)], [chip]);
  b.project.parameters = {Revision: "A"};
  const back = [], forward = [], edit = f => { U.checkpoint(back, forward, U.mark(b.project)); f(); J.record(b.project); };
  U.reset();U.mark(b.project);
  assert.equal(T.projectItem(find(b, "named"), b.project, null, b.doc).text, "A");
  edit(() => fill(b));
  const kept = () => I.signedKept(b.doc, b.defs, b.project);
  const poured = {...b.doc.pcbDrawing.pourSignatures};
  assert.deepEqual(kept().signatures, poured);
  for (const [what, change] of [["another part's value", () => { find(b, "cap").value = "4.7u/25V"; }], ["a project parameter", () => { b.project.parameters = {Revision: "AB3 long"}; }],
    ["the part's own designator", () => { find(b, "own").ref = "U1234"; }]]) {
    edit(change);
    const signed = P.polygonSignatures(b.doc, b.defs, {project: b.project});
    assert.notEqual(signed.top, poured.top, what);assert.equal(signed.apart, poured.apart, what);
    if (!what.includes("own")) assert.equal(signed.bottom, poured.bottom, what); // (a part's designator is in the signature of every pour it reaches)
    assert.deepEqual(kept().signatures, signed, what + ": the kept signing");
    assert.deepEqual(stale(b).filter(id => id !== "bottom" || !what.includes("own")), ["top"], what);
    const copy = {...b, doc: {...b.doc, items: b.doc.items, pcbDrawing: {...b.doc.pcbDrawing}}};
    fill(copy, {detached: true});for (const id of ["shows", "named", "own"]) clears(copy, id);
    assert.ok(U.jump(back, forward, U.mark(b.project), -1));
    assert.deepEqual(stale(b), [], what + " undone");
    assert.deepEqual(kept().signatures, poured, what + " undone: the kept signing");
  }
  // Saved and opened again: the same copper, still current.
  const saved = nativeRoundTrip(b.project), doc = saved.documents.find(d => d.kind === "pcb"), defs = new Map(saved.library.map(d => [d.id, d]));
  WaffleSignals.attach(saved);
  assert.deepEqual(P.stale(doc, defs, {project: saved}), [], "a saved project's copper is current");
  doc.items.find(i => i.id === "cap").value = "4.7u/25V";
  assert.deepEqual(P.stale(doc, defs, {project: saved}), ["top"]);
  U.reset();
});

test("copper saved round a text that shows another board's or a drawing's field is current when opened again", () => {
  for (const [text, shown] of [["=B2.Value", "=far value"], ["{Second::sheet.Title}", "Second"], ["{Notes::sheet.Title}", "Notes"], ["{B2.Layer}", "Bottom"]]) {
    const b = board([label("shows", 6, 8, text)], [chip]), second = Waffle.project("Second").documents.find(d => d.kind === "pcb");
    second.id = "second";second.name = "Second";second.items = [part("far", 5, 5, {ref: "B2", value: "far value", layer: "Bottom"})];
    b.project.documents.push(second, {id: "notes", kind: "drawing", name: "Notes", items: [], page: {size: "A4"}});
    fill(b);clears(b, "shows");
    const saved = nativeRoundTrip(b.project), doc = saved.documents.find(d => d.id === b.doc.id), defs = new Map(saved.library.map(d => [d.id, d]));
    WaffleSignals.attach(saved);
    assert.equal(T.projectItem(doc.items.find(i => i.id === "shows"), saved, null, doc).text, shown);
    assert.deepEqual(P.stale(doc, defs, {project: saved}), [], text);
  }
});

// A drilled pad with its land on Top alone, whose hole a pour on another layer used to fill across, with text on copper.
// Per pour: the text and the hole reach "bottom", the hole alone "inner", the text alone "beside". "top" is on the land's
// layer, and the part's note on that layer lies off the board.
const oneLand = {id: "one", name: "One land", footprint: {name: "One", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: .8, shape: "round", layer: "Top"}],
  shapes: [{kind: "text", layer: "Bottom", x: -3, y: 3, angle: 0, size: 1.4, text: "=C1.Value"}]}};
function drilledBoard(queried) {
  const more = (id, layer, k, ...at) => Object.assign(P.make(rect(...at), {layer, net: "GND", clearance: GAP, removeDeadCopper: false, pourIndex: k}), {id});
  const b = board([more("inner", "Inner 1", 3, 1, 1, 40, 39), more("beside", "Bottom", 4, 45, 1, 59, 39), label("alone", 57, 10, "WWWW", {layer: "Bottom"}),
    part("holed", 20, 20, {def: "one", pinNets: {1: "A"}, boardLabels: [{field: "ref", at: [0, 30], angle: 0, size: 1.6, layer: "Top"}]}),
    part("cap", 55, 34, {def: "bare", ref: "C1", value: "100n/50V"})], [oneLand, {id: "bare", name: "Bare", footprint: {name: "Bare", pads: [], shapes: []}}]);
  b.doc.stackup = WaffleStackup.preset(4);
  if (queried) {
    const all = WaffleDesignQueryRecord.selector("all"), rule = (id, priority, gap, scope) => ({id, type: "clearance", name: id, enabled: true, priority, gap, scope, scope2: all});
    b.project.rules = {version: 3, units: "mm", list: [rule("all", 2, GAP, all), rule("query", 1, .5, {languageVersion: 1, source: "object where net.name = 'A'"})]};
    for (const i of b.doc.items) if (i.kind === "polygon") delete i.clearance;
  }
  return b;
}

test("a pour that both a one-layer pad's hole and a text reach needs one fill, and copper that came with the board none", () => {
  // The signatures of this board before either was read, and from the build that read the hole alone.
  const before = {neither: [{top: "5:2b3509233cd80501", bottom: "5:d824c730b090af20", apart: "5:024617dd384d6e1f", inner: "5:bee6023f5fab0e41", beside: "5:93b1cb152004d3a3"},
      {top: "5:136932de7069e11c", bottom: "5:b998722ddfee0355", apart: "5:d24ed7b8f0ba2fe8", inner: "5:ba3287fedcba7cf6", beside: "5:4d21612a5800f3f6"}],
    hole: [{top: "5:2b3509233cd80501", bottom: "5:1312cbb83352f468", apart: "5:024617dd384d6e1f", inner: "5:8f9c36bfec2617c9", beside: "5:93b1cb152004d3a3"},
      {top: "5:136932de7069e11c", bottom: "5:48fda4823d3bc17c", apart: "5:d24ed7b8f0ba2fe8", inner: "5:cd3e694a0ec1f33c", beside: "5:4d21612a5800f3f6"}]};
  for (const queried of [false, true]) for (const build of ["neither", "hole"]) {
    const b = drilledBoard(queried), options = {project: b.project}, what = build + (queried ? " under a query's rule" : ""), old = before[build][+queried];
    fill(b);
    // (The wall of the hole has no land on the inner layer: a pour by it needs a fill once, barrels.cjs.)
    const drawing = b.doc.pcbDrawing, here = drawing.pourSignatures, words = () => P.polygonSignatures(b.doc, b.defs, {...options, signatureVersion: 5}), signed = words(), late = ["bottom", "inner", "beside"];
    for (const id in old) assert.equal(signed[id] === old[id], !late.includes(id), what + ": the signature of " + id);
    signBefore(b, old);assert.deepEqual(new Set(stale(b)), new Set(late), what);
    // Copper that came with the board is current with the signatures it was adopted with, which no build's words changed.
    for (const r of drawing.pours) r.source = "altium";
    signBefore(b, before.neither[+queried]);
    assert.deepEqual(words(), before.neither[+queried], what + ": imported");
    assert.deepEqual(stale(b), [], what + ": imported");
    assert.equal(P.outputCopper(b.doc, b.defs, {...options, solve: true}).state, "current");
    fill(b);assert.deepEqual(b.doc.pcbDrawing.pourSignatures, here);assert.deepEqual(stale(b), [], what + ": once");
    const saved = nativeRoundTrip(b.project), doc = saved.documents.find(d => d.kind === "pcb");WaffleSignals.attach(saved);
    assert.deepEqual(P.stale(doc, new Map(saved.library.map(d => [d.id, d])), {project: saved}), [], what + ": opened again");
    for (const id of ["holed", "alone"]) clears({...b, doc: {...b.doc, pcbDrawing: {pours: b.doc.pcbDrawing.pours}}}, id, "Bottom");
    assert.ok(!covered(b, "Inner 1", 20, 20) && !covered(b, "Bottom", 20, 20), "the hole is clear");
  }
});

test("a field that shows nothing now, on a part with such a hole, is signed alike by the kept signing and a full one", () => {
  const b = drilledBoard(true), back = [], forward = [], edit = f => { U.checkpoint(back, forward, U.mark(b.project)); f(); J.record(b.project); };
  U.reset();U.mark(b.project);edit(() => fill(b));
  const kept = () => I.signedKept(b.doc, b.defs, b.project).signatures, full = () => P.polygonSignatures(b.doc, b.defs, {project: b.project}), poured = {...b.doc.pcbDrawing.pourSignatures};
  assert.deepEqual(kept(), poured);
  for (const value of ["", "1u", "100n/50V"]) {
    edit(() => { find(b, "cap").value = value; });
    assert.deepEqual(kept(), full(), JSON.stringify(value));
    assert.deepEqual(stale(b), value === "100n/50V" ? [] : ["bottom"], JSON.stringify(value));
  }
  U.reset();
});

// As the refill worker runs its jobs (live-pour-worker.js refill): the changed rows, those the change touched, a log.
test("a refill of changed rows gives a full repour's copper, and an edit elsewhere works no ink out again", () => {
  const b = board([label("shows", 6, 8, "=C1.Value"), label("plain", 6, 20, "PLAIN"), part("cap", 50, 20, {ref: "C1", value: "1u"}), part("own", 12, 30),
    ...Array.from({length: 60}, (_, k) => ({id: "via" + k, kind: "via", layer: "Multi", net: k % 3 ? "A" : "GND", x: 20 + k % 10 * 1.7, y: 20 + Math.floor(k / 10) * 2.6, diameter: .8, drill: .4}))], [chip]);
  const area = {sessions: new Map(), basis: new Map(), dirtyBoxes: null, changedItems: null, order: 0, position: id => { const k = b.doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; }};
  const table = I.scopeTable(), log = {log: null, unlisted: false}, mirrorSignatures = new WeakMap();let jobs = 0;
  function refill(ids, change) {
    const boxes = ids?.map(id => I.itemBox(find(b, id), b.defs));
    // (a mirror replaces the row an edit changes)
    for (const id of ids || []) { const k = area.position(id); b.doc.items[k] = {...b.doc.items[k]}; }
    change?.();
    if (ids) for (const id of ids) boxes.push(I.itemBox(find(b, id), b.defs));
    Object.assign(area, {changedItems: ids ? new Set(ids) : null, dirtyBoxes: ids ? boxes : null, rowBoxes: !!ids, narrowed: undefined, since: undefined});
    const rows = ids && new Map(ids.map(id => [id, find(b, id)])), touched = I.scopeTouched(table, b.doc, b.defs, b.project, ids ? {ids: area.changedItems, items: rows} : null);
    if (touched) { for (const id of touched) area.changedItems.add(id); area.narrowed = true; }
    I.logJob(log, area, ++jobs, b.doc, b.defs, area.position);
    const listed = ids && [...area.changedItems], g = I.liveWorkerSteps(b.doc, b.defs, {project: b.project, known: new Set(), failed: {}, area, mirrorSignatures});
    const {placedBox} = T, worked = []; // (the texts whose ink this job works out)
    T.placedBox = (placed, ...rest) => { worked.push(placed.source.id ?? placed.source.text); return placedBox(placed, ...rest); };
    let r = g.next();
    try { while (!r.done) r = r.value?.task ? g.next(I.core.solve(r.value.task)) : g.next(); } finally { T.placedBox = placedBox; }
    assert.deepEqual(r.value.failed || [], []);
    if (r.value.drawing) b.doc.pcbDrawing = r.value.drawing;
    const full = {...b, doc: {...b.doc, items: b.doc.items.slice(), pcbDrawing: {...b.doc.pcbDrawing, pours: []}}};fill(full);
    assert.equal(JSON.stringify(b.doc.pcbDrawing.pours), JSON.stringify(full.doc.pcbDrawing.pours), "job " + jobs + ": a full repour's copper");
    assert.deepEqual(b.doc.pcbDrawing.pourSignatures, full.doc.pcbDrawing.pourSignatures, "job " + jobs + ": and signatures");
    return {ids: r.value.ids, listed, worked};
  }
  fill(b);refill(null, () => { find(b, "via1").x += .1; });refill(["via0"], () => { find(b, "via0").x += .1; });
  let job = refill(["cap"], () => { find(b, "cap").value = "4.7u/25V"; });
  assert.ok(job.ids.includes("top"), "the pour round the text that shows the value fills again");
  assert.ok(job.listed.includes("shows"), "and the text counts as changed");
  clears(b, "shows");
  refill(["own"], () => { find(b, "own").ref = "U98765"; });clears(b, "own");
  refill(["plain"], () => { find(b, "plain").x += 1.3; });clears(b, "plain");
  refill(["plain"], () => { find(b, "plain").font = "truetype"; });
  // An edit elsewhere on the board: the rows' ink is in the kept index and the kept preparation.
  refill(["via7"], () => { find(b, "via7").x += .2; }); // (a pour the last edit left alone catches up with it here)
  assert.deepEqual(refill(["via7"], () => { find(b, "via7").x += .2; }).worked, []);
  assert.deepEqual(refill(["cap"], () => { find(b, "cap").value = "9"; }).worked.length > 0, true);
  assert.deepEqual(new Set(refill(["plain"], () => { find(b, "plain").y += .2; }).worked), new Set(["plain"]));
});

test("a preference that letters text another way makes its pour stale without an edit, and Repour All fills it again", () => {
  require(appFile("sch-appearance.js"));
  const b = board([label("bar", 6, 8, "\\RESET")]), options = {project: b.project}, back = [], forward = [];
  U.reset();U.mark(b.project);U.checkpoint(back, forward, U.mark(b.project));
  const repour = () => { P.apply(b.doc, b.defs, options); J.record(b.project); };
  try {
    repour();repour();clears(b, "bar");
    for (const single of [false, true]) {
      WaffleSchAppearance.singleNegation(single, true);
      assert.deepEqual(stale(b), ["top"], "single " + single);
      repour();clears(b, "bar");assert.deepEqual(stale(b), []);
    }
  } finally { WaffleSchAppearance.singleNegation(true, true);U.reset(); }
});

test("the canvas asks again whether the copper is current when its text prints something else with no edit of the board", () => {
  for (const m of ["sch-appearance", "canvas"]) require(appFile(m + ".js"));
  const b = board([label("bar", 6, 8, "\\RESET"), label("far", 6, 16, "{R9.Value}"), label("own", 6, 24, ".Revision"), label("silk", 6, 32, ".Note", {layer: "Top Overlay"})]), {project, doc, defs} = b;
  const sheet = project.documents.find(d => d.kind === "schematic"), far = {id: "r9", kind: "part", def: "none", ref: "R9", value: "1k", x: 0, y: 0, angle: 0};
  sheet.items.push(far);project.parameters = {Revision: "A", Note: "A"};
  const ctx = new Proxy({}, {get: (o, k) => o[k] ?? (() => ({}))}), view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 570})});
  const shown = () => { view.render(doc, defs, {grid: false, layer: "Top", project}); return view.pourState(doc, defs); };
  const {state} = P, mode = P.live.mode();
  P.live.setMode("manual");U.reset();U.mark(project);
  try {
    for (const [what, change, answer] of [["the negation preference", () => WaffleSchAppearance.singleNegation(false, true), "partial"], ["a value on a sheet", () => { far.value = "4.75k 1%"; }, "partial"],
      ["a project parameter", () => { project.parameters = {...project.parameters, Revision: "B27"}; }, "partial"], ["a parameter only the silkscreen shows", () => { project.parameters = {...project.parameters, Note: "B27"}; }, "source"]]) {
      P.apply(doc, defs, {project});J.record(project);view.invalidate(doc, []);
      assert.equal(shown(), "source", "filled before " + what);
      change();J.record(project);
      assert.equal(shown(), answer, what);assert.equal(stale(b).length > 0, answer === "partial", what);
    }
  } finally { P.live.setMode(mode);WaffleSchAppearance.singleNegation(true, true);U.reset(); }
});

test("a pour with text on its copper is refused without the text module, and one without text is poured", () => {
  const with_ = board([label("text", 10, 10, "TEXT")]), without = board([label("silk", 10, 10, "TEXT", {layer: "Silk"})]);
  globalThis.WafflePCBText = undefined;
  try {
    assert.throws(() => fill(with_), /text module is not loaded/);
    fill(without);assert.equal(without.doc.pcbDrawing.pours.length, 3);
  } finally { globalThis.WafflePCBText = T; }
});

test("a field shown on copper is refused without the modules that read it, and read again once they are there", () => {
  const b = board([label("field", 10, 10, "{C1.Layer}"), part("cap", 50, 20, {ref: "C1"})], [chip]), plain = board([label("text", 10, 10, "3.3 V TEXT")]);
  U.reset();U.mark(b.project); // (kept views of a text need the journal)
  const read = () => T.projectItem(find(b, "field"), b.project, null, b.doc).text;
  for (const name of ["WaffleNoteFields", "WaffleQueryFields"]) {
    const module = globalThis[name], lettering = T.lettering();
    globalThis[name] = undefined;
    const prevSlot = name === "WaffleQueryFields" ? WaffleKernelHost.provide("queryFields", null) : null;
    try {
      assert.notEqual(T.lettering(), lettering);
      assert.notEqual(read(), "Top");
      assert.throws(() => fill(b), /modules that read the field .* are not loaded/, name);
      fill(plain);clears(plain, "text");
    } finally { globalThis[name] = module; if (name === "WaffleQueryFields") WaffleKernelHost.provide("queryFields", prevSlot); }
    assert.equal(read(), "Top", name);
    fill(b);clears(b, "field");
  }
  U.reset();
});
test("a short field whose value reaches a pour far from it is cleared there", () => {
  const b = board([label("long", 12, 20, "{C1.Value}", {size: 1}), part("cap", 50, 35, {ref: "C1", value: "W".repeat(40)})], [chip]);
  fill(b);clears(b, "long");
  assert.ok(ink(b, "long", "Top").some(([p, q]) => Math.max(p[0], q[0]) > 47), "the ink reaches the pour beside");
});
test("what a field shows of a part in the hand is not kept: the drag is given up", () => {
  const b = board([label("place", 4, 10, "{C1.X}"), part("cap", 50, 20, {ref: "C1"})], [chip]), cap = find(b, "cap"), shown = () => T.projectItem(find(b, "place"), b.project, null, b.doc).text;
  U.reset();U.mark(b.project);
  const prevEditor = WaffleKernelHost.get("editor");
  try {
    cap.x = 31.5;const dragHost = {drag: () => ({before: {}})}; globalThis.WaffleNavHost = dragHost; WaffleKernelHost.provide("editor", dragHost);
    assert.equal(shown(), "31.5");
    cap.x = 50;globalThis.WaffleNavHost = undefined; WaffleKernelHost.provide("editor", null);
    assert.equal(shown(), "50", "as the films print it");
    fill(b);clears(b, "place");
  } finally { globalThis.WaffleNavHost = undefined; WaffleKernelHost.provide("editor", prevEditor); U.reset(); }
});
test("a mention on copper is printed as written, also once a notebook has loaded the mentions", () => {
  const mentioned = {...chip, id: "pins", symbol: {pins: [{number: "1", name: "SDA", x: 0, y: 0}], shapes: []}};
  const b = board([label("pin", 4, 10, "{@C1.SDA} {C1.Value}"), part("cap", 50, 20, {def: "pins", ref: "C1", value: "1u"})], [mentioned]);
  b.project.documents.find(d => d.kind === "schematic").items.push({id: "sch", kind: "part", def: "pins", ref: "C1", value: "1u", x: 0, y: 0, angle: 0});
  const shown = () => T.shownText(find(b, "pin").text, b.project, b.doc), alone = globalThis.WaffleMentions;
  U.reset();U.mark(b.project);
  fill(b);
  const signed = b.doc.pcbDrawing.pourSignatures.top, copper = JSON.stringify(b.doc.pcbDrawing.pours);
  assert.equal(shown(), "{@C1.SDA} 1u");
  const prevMentions = WaffleKernelHost.get("mentions");
  try {
    for (const m of ["link-record", "mentions"]) require(appFile(m + ".js"));
    assert.equal(WaffleNoteFields.resolveInlineText("{@C1.SDA}", b.project, b.doc), "@C1.1", "a note shows the pin");
    assert.equal(shown(), "{@C1.SDA} 1u");
    find(b, "pin").x += 1;J.record(b.project);fill(b);clears(b, "pin");
    find(b, "pin").x -= 1;J.record(b.project);fill(b);clears(b, "pin");
    assert.equal(b.doc.pcbDrawing.pourSignatures.top, signed);assert.equal(JSON.stringify(b.doc.pcbDrawing.pours), copper);
  } finally { globalThis.WaffleMentions = alone; WaffleKernelHost.provide("mentions", prevMentions); U.reset(); }
});
console.log(passed + " pour-copper-text tests passed");
