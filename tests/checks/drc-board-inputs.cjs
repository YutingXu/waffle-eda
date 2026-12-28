"use strict";
// What the kept checks of a board (the online engine and its boxes, the pour clearance session, the extras) read that
// no edited row says: WaffleRules.kit.boardInputs. For each of them an edit that changes it and touches nothing near
// the objects whose findings follow it; the findings then equal a fresh full check, at that edit and the ones after.
// An input added to boardInputs without a case here fails the first check.
// Run: node tests/checks/drc-board-inputs.cjs
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const {appFile} = require(resolve(__dirname, "../support/app-source-paths.cjs"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "undo-store", "edit-summary", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "calculation-intent", "calculation-core", "note-fields", "query-fields", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "net-ties", "drc-certs", "drc-pours", "drc-findings", "checks", "drc", "drc-online", "drc-fixes", "drc-worker"])
  require(appFile(m + ".js"));
const PP = WafflePolygonPour, DP = WaffleDRCPours, F = WaffleDRCFixes, R = WaffleRules, K = R.kit, U = WaffleUndoStore, J = WaffleJournal;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
// The pour session's last answer (its mode and the reason of a full run).
let run;
const {session} = DP;
globalThis.WaffleDRCPours = {...DP, session() { const s = session(); return {...s, *steps(...a) { return run = yield* s.steps(...a); }}; }};

// A letter of a TrueType text is a bar of this width.
const glyphs = w => ({available: () => true, metrics: () => ({cap: .7, descent: .2, cell: 1.1}), advance: (key, s) => s.length * w, glyph: () => [{outer: [[0, -.7], [w, -.7], [w, 0], [0, 0]], holes: []}]});
const track = (id, layer, net, points) => ({id, kind: "track", layer, net, width: .2, points});
// (What an edit below touches is east of x = 48; what the findings are of is west of it.)
const far = track("new", "Inner 2", "B", [[52, 20], [56, 20]]);
function board(change) {
  const project = Waffle.project("Inputs"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d]));
  const part = (id, layer) => { const d = {id, name: id, pins: [], footprint: {pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, shape: "rect", layer}], shapes: []}}; defs.set(id, d); project.library.push(d); };
  part("outer", "Top"); part("inner", "Inner 2");
  doc.outline = rect(0, 0, 60, 40); doc.name = "I"; project.parameters = {Rev: "I"};
  const via = (id, net, x, y, lands) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: .3, ...(lands && {stackMode: "full", padStack: lands})});
  const text = (id, y, more) => [{id, kind: "label", layer: "Top", x: 20, y, size: 1, net: "", ...more}, track("by-" + id, "Top", "T" + id, [[21, y - 2], [21, y + 2]])];
  // Its back-drill leaves it a hole on Inner 1, which is measured where a land it keeps is within the drill: that on Inner 2,
  // when that is a layer of the board. It is drilled after the fill, which would keep clear of it.
  const hole = {...via("hole", "A", 10, 10, {"Inner 2": {diameter: .2}}), backdrill: {from: "top", toLayer: "Inner 2", diameter: .5}};
  doc.items = [
    // Its land on Inner 2 is the largest.
    via("wide", "GND", 10, 16, {Top: {diameter: .6}, "Inner 1": {diameter: .6}, "Inner 2": {diameter: 1.6}, Bottom: {diameter: .6}}),
    ...Array.from({length: 80}, (_, k) => via("g" + k, "GND", 1 + k % 20 * 1.7, 30 + Math.floor(k / 20) * 1.5)),
    ...text("value", 5, {text: "{R1.Value}"}), ...text("name", 10, {text: "{Sheet.Name}"}), ...text("parameter", 15, {text: "{Project.Rev}"}), ...text("typed", 20, {text: "I", font: "truetype", family: "Test"}),
    {id: "r1", kind: "part", def: "outer", ref: "R1", value: "I", x: 52, y: 5, angle: 0, layer: "Bottom", pinNets: {1: "B"}},
    {...PP.make(rect(1, 1, 45, 39), {net: "GND", layer: "Inner 1", clearance: .2}), id: "pour"}];
  change?.({doc, project, defs});
  const book = R.migrate(R.create()); book.list.find(r => r.type === "clearance").gap = .2; R.store(doc, project, book);
  PP.apply(doc, defs, {project, reuse: false}); doc.items.unshift(hole);
  return {doc, project, defs};
}
const withTrack = ({doc}) => { doc.items.push(structuredClone(far)); };
// [input, what changes it, the edit, what changes: "pours" findings, "online" findings, or nothing; the board it starts from]
const CASES = [
  ["copper layers", "the first track on a layer", withTrack, "pours"],
  ["copper layers", "the first part with a pad on a layer", ({doc}) => { doc.items.push({id: "new", kind: "part", def: "inner", ref: "R9", x: 52, y: 20, angle: 0, layer: "Top", pinNets: {}}); }, "pours"],
  ["copper layers", "a pad of the library moved to a layer", ({project, defs}) => { const d = structuredClone(defs.get("outer")); d.footprint.pads[0].layer = "Inner 2"; defs.set("outer", d); project.library[project.library.findIndex(x => x.id === "outer")] = d; }, "pours"],
  ["copper layers", "the first copper without a pour on a layer", ({doc}) => { const r = {...structuredClone(doc.pcbDrawing.pours[0]), layer: "Inner 2", polygon: undefined}; doc.pcbDrawing = {...doc.pcbDrawing, pours: [...doc.pcbDrawing.pours, r]}; }, "pours"],
  ["copper layers", "a stored stack", ({doc, defs}) => { doc.stackup = structuredClone(WaffleStackup.derive({...doc, items: [...doc.items, far]}, defs)); }, "pours"],
  ["copper layers", "the last track leaves a layer", ({doc}) => { doc.items = doc.items.filter(i => i.id !== "new"); }, "pours", withTrack],
  ["lettering", "another glyph source", () => WafflePCBText.setGlyphSource(glyphs(1.2)), "online"],
  ["board dependencies", "a parameter of the project", ({project}) => { project.parameters = {Rev: "IIIIIIII"}; }, "online"],
  ["board dependencies", "a layer's name", ({doc}) => { doc.layerNames = {...doc.layerNames, Top: "Face"}; }, null],
  // Not a kept check's own input: the texts that show it are edited with it (textsShowing), and pours and track ends read no text.
  [null, "the value of another part", ({doc}) => { doc.items.find(i => i.id === "r1").value = "IIIIIIII"; }, "online"],
  [null, "the board's name", ({doc}) => { doc.name = "IIIIIIII"; }, "online"]
];

const key = v => JSON.stringify([v.type, v.what, v.id, v.otherId, v.end, v.actual, v.required, v.at]), keys = list => list.map(key).sort();
const extra = v => Object.hasOwn(F.EXTRA, v.type);
require("../support/async-suite.cjs")(async () => {
  {
    const {doc, defs} = board();
    // The engine's objects are those of its board at its position: none for another board, another position or none.
    const {project} = board(), other = board().doc, E = WaffleDRCOnline.create({}), rules = R.stored(doc, project);
    E.update(doc, defs, rules, {project, to: 7});
    assert.ok(E.extents().size); assert.deepEqual(E.board(doc, 7).layers, R.boardLayers(doc, defs)); assert.deepEqual([E.board(other, 7), E.board(doc, 8)], [null, null]);
    E.update(doc, defs, rules, {project});
    assert.equal(E.at(), undefined); assert.equal(E.board(doc, undefined), null);
    assert.deepEqual([...new Set(CASES.map(c => c[0]).filter(Boolean))].sort(), Object.keys(K.boardInputs(doc, defs)).sort(), "every input has a case");
  }
  for (const [input, what, change, moves, before] of CASES) for (const store of [false, true]) {
    WafflePCBText.setGlyphSource(glyphs(.3));
    const S = board(before), {doc, project, defs} = S, where = (input || "shown text") + ", " + what + (store ? ", with the certificate store" : "");
    U.reset();
    // The same journal read by the worker (its session and extras ask the engine where the objects are) and by a session and extras of their own.
    const alone = {pours: session(), extras: F.extras()};
    const ask = async (operation = "online") => {
      J.touch(project); J.sync(project);
      const v = J.documentVersions(doc, project, true), version = {...v, seq: J.recordedChanges(doc, null).seq};
      return {version, ...await WaffleDRCWorker.check(project, doc, defs, {operation, checkPours: true, preferences: {}, version, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/")}, {reader: J})};
    };
    const check = async step => {
      const at = where + ", " + step, r = await ask(), worker = run, rules = R.stored(doc, project);
      const online = keys(WaffleDRCOnline.create({}).update(doc, defs, rules, {project}).violations), pours = keys(DP.verify(doc, defs, rules, {project}).violations), ends = keys(F.checks(doc, defs, ["netAntennae"]));
      assert.deepEqual(keys(r.violations.filter(v => !extra(v))), online, at + ": online findings");
      assert.deepEqual(keys(r.pours), pours, at + ": pour clearance");
      assert.deepEqual(keys(r.violations.filter(v => v.type === "netAntennae")), ends, at + ": track ends");
      const it = WaffleDRCOnline.pourSteps(alone.pours, doc, defs, rules, project, r.version, J);
      let own = it.next(); while (!own.done) own = it.next();
      assert.deepEqual(keys(own.value.violations), pours, at + ": pour clearance, a session of its own");
      assert.deepEqual(keys(alone.extras.update(doc, defs, {store: J, project}).filter(v => v.type === "netAntennae")), ends, at + ": track ends, extras of their own");
      return {online, pours, engine: r, session: [worker, own.value]};
    };
    const edit = (id, more) => Object.assign(doc.items.find(i => i.id === id), more);
    await check("opened"); edit("wide", {x: 10.01}); await check("the first edit"); edit("wide", {x: 10});
    const was = await check("the second edit");
    if (store) await ask("certificates");
    change(S);
    const now = await check("the change");
    for (const k of ["online", "pours"]) (moves === k ? assert.notDeepEqual : k === "online" ? () => {} : assert.deepEqual)(now[k], was[k], where + ": " + k);
    // A whole pass, with the reason (the engine compares its board dependencies itself, before the rest).
    for (const s of now.session) assert.deepEqual([s.mode, s.why], input ? ["full", input + " changed"] : ["incremental", undefined], where);
    if (input) { assert.equal(now.engine.mode, "full", where); assert.ok([input + " changed", "board dependencies changed"].includes(now.engine.why), where + ": " + now.engine.why); }
    // The edits after it: the stacked via moves, a track ends on its land on Inner 2, the via leaves the track's end and
    // comes back to it, and the track is edited.
    edit("wide", {x: 10.5}); await check("the via moved");
    doc.items.push(track("on", "Inner 2", "GND", [[11.25, 16], [20, 16]])); await check("a track ends on its land");
    edit("wide", {x: 7}); await check("the via moved off the track"); edit("wide", {x: 10.5}); await check("the via moved back");
    edit("on", {width: .25}); const last = await check("the track edited");
    for (const r of [last.engine, ...last.session]) assert.equal(r.mode, "incremental", where);
  }
  WafflePCBText.setGlyphSource(null);
  console.log("ok - " + CASES.length + " changes no edited row says: the kept checks equal a fresh full check, with and without the certificate store");
});
