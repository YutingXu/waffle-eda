"use strict";
// A layer named another way (Top Layer, F.Cu, Mid-Layer 1) is the layer it means, whatever brings it in: a file, an
// older project, a proposal, a collaborator, add_items or a script. The Gerbers, the drill files, DRC and
// connectivity are the ones of the layer's own key. A file that names its layers so opens unchanged, and what was
// signed over those names (stored copper, waivers, a release) still holds.
const assert = require("node:assert/strict");
const path = require("node:path"), app = path.join(__dirname, "../../app");
const {appFile, appFileFrom} = require("../support/app-source-paths.cjs");
globalThis.performance ??= {now: () => Date.now()};
require("../support/native-cad.cjs");
require(path.join(app, "translator-worker-modules.js"));
for (const name of WaffleTranslatorWorkerModules["polygon-pour"]) require(appFileFrom(app, name));
for (const name of ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project", "parts", "spatial",
  "sch-objects", "wire-edit", "edit-selection", "sch-place", "pcb-edit", "zip", "vectorize", "pcb-text-rich", "pcb-text", "bom", "fab-outputs", "connectivity", "drc",
  "waivers", "drc-waivers", "legacy-command-contract", "variants", "output-jobs", "release", "proposal", "atrium-api", "commands-headless", "collab-crdt", "library-store", "library-panel", "signals", "path-record", "pdf", "sch-appearance", "canvas", "print", "gerber-parse", "kicad-records",
  "altium-records", "altium-export", "altium-library-export", "altium-tools", "query-exchange", "query", "net-intent", "impedance"]) require(appFile(name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, A = Waffle, L = WaffleLayers, P = WafflePolygonPour, copy = v => JSON.parse(JSON.stringify(v));

// Every key the board below uses, with names it goes by. A round takes the same place of every row.
const SPELLINGS = {
  Top: ["Top Layer", "top", "F.Cu", "TOPLAYER"],
  Bottom: ["Bottom Layer", "bottom", "B.Cu", "BOTTOMLAYER"],
  "Inner 1": ["Mid-Layer 1", "inner 1", "In1.Cu", "MIDLAYER1"],
  "Inner 2": ["Mid-Layer 2", "inner 2", "In2.Cu", "MIDLAYER2"],
  Multi: ["Multi-Layer", "multi", "Multi Layer", "MULTILAYER"],
  Silk: ["Top Overlay", "silk", "Top silk", "TOPOVERLAY"],
  "Bottom silk": ["Bottom Overlay", "bottom silk", "Bottom silkscreen", "BOTTOMOVERLAY"],
  "Top mask": ["Top Solder", "top mask", "Top Solder Mask", "TOPSOLDER"],
  "Top paste": ["Top Paste", "top paste", "TopPaste", "TOPPASTE"],
  Keepout: ["Keep-Out Layer", "keepout", "Keep-out", "KEEPOUT"],
  Mechanical: ["Mechanical 1", "mechanical", "Mechanical1", "MECHANICAL1"],
  "Mechanical 2": ["Mechanical2", "mechanical 2", "MECHANICAL 2", "MECHANICAL2"]
};
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
function definition(name) {
  return {id: "def", name: "Tile", prefix: "U", footprint: {name: "Tile",
    pads: [{number: "1", x: -1.5, y: 0, w: 1, h: 1, shape: "rect"}, {number: "2", x: 1.5, y: 0, w: 1, h: 1, shape: "rect", layer: name("Top")},
      {number: "3", x: 0, y: 1.5, w: 1.6, h: 1.6, drill: .8, plated: true, shape: "round", layer: name("Multi")}],
    shapes: [{kind: "path", layer: name("Silk"), width: .15, points: [[-2, -1], [2, -1]]}, {kind: "path", layer: name("Mechanical"), width: .1, points: [[-2, 1], [2, 1]]},
      {kind: "path", layer: name("Mechanical 2"), width: .1, points: [[-2, 1.2], [2, 1.2]]}]}};
}
// Items an earlier build could not read by these names: copper of three nets that cross or touch, a blind via, a pour
// with a cutout, a keep-out with a track through it, legend over a pad, mask and paste artwork, a part on the bottom.
function items(name) {
  const at = (id, kind, layer, o) => ({id, kind, ...(layer && {layer: name(layer)}), ...o});
  return [
    at("pour", "polygon", "Top", {net: "GND", points: rect(1, 1, 29, 19), clearance: .2, connectStyle: "direct", removeDeadCopper: false}),
    at("cutout", "polygon", "Multi", {net: "", cutout: true, points: rect(22, 12, 26, 16)}),
    at("a", "track", "Top", {net: "A", width: .2, points: [[4, 4], [14, 4]]}), at("b", "track", "Top", {net: "B", width: .2, points: [[9, 2], [9, 6]]}),
    at("inner", "track", "Inner 1", {net: "A", width: .2, points: [[14, 4], [20, 4]]}),
    at("blind", "via", null, {net: "A", x: 14, y: 4, diameter: .6, drill: .3, fromLayer: name("Top"), toLayer: name("Inner 1")}),
    at("through", "pad", "Multi", {net: "A", x: 20, y: 4, w: 2, h: 2, drill: .8, plated: true, shape: "round", number: "1"}),
    at("smd", "pad", "Top", {net: "A", x: 4, y: 4, w: 1.2, h: 1.2, shape: "rect", number: "2"}),
    at("keepout", "graphic", "Keepout", {keepout: true, fill: true, closed: true, width: 0, points: rect(12, 9, 16, 12)}),
    at("through-keepout", "track", "Bottom", {net: "C", width: .2, points: [[10, 10], [18, 10]]}),
    at("legend", "label", "Silk", {text: "TEST", x: 4, y: 4, size: 1.2, width: .15}),
    at("mask", "graphic", "Top mask", {width: .2, fill: true, closed: true, points: rect(2, 14, 4, 16)}),
    at("paste", "graphic", "Top paste", {width: .2, fill: true, closed: true, points: rect(5, 14, 7, 16)}),
    at("fab", "graphic", "Mechanical 2", {width: .2, points: [[2, 18], [8, 18]]}),
    at("part", "part", "Bottom", {def: "def", ref: "U1", value: "Tile", x: 18, y: 14, angle: 0, showRef: false, pinNets: {1: "C", 2: "A", 3: "C"}})
  ];
}
function design(name, itemName = name) {
  const p = A.project("Layers", [definition(name)]), d = p.documents.find(x => x.kind === "pcb");
  p.id = "project"; p.documents = [d]; d.id = "board"; d.name = "Board"; d.outline = rect(0, 0, 30, 20);
  d.stackup = {version: 1, layers: WaffleStackup.preset("4").layers.map(l => l.key ? {...l, key: name(l.key)} : l), drillPairs: [{from: name("Top"), to: name("Inner 1")}]};
  if (itemName) d.items = items(itemName);
  return p;
}
const plain = k => k;
const ready = p => { WaffleSignals.attach(p); return p; };
const boardOf = p => p.documents.find(d => d.kind === "pcb"), defsOf = p => new Map(p.library.map(d => [d.id, d]));

// What fabrication, DRC and connectivity say of a design. Doors that give new IDs are compared by the objects' places.
function outcome(p) {
  ready(p);
  const d = boardOf(p), defs = defsOf(p);
  P.apply(d, defs, {project: p, reuse: false});
  const place = new Map(d.items.map((i, n) => [i.id, "#" + n])), text = v => { let s = JSON.stringify(v); for (const [id, n] of place) s = s.replaceAll(JSON.stringify(id), JSON.stringify(n)); return JSON.parse(s); };
  const connections = WaffleConnectivity.inspect(d, defs, undefined, {project: p});
  const out = WaffleFabOutputs.build(p, d.id, {date: new Date(2026, 0, 1)});
  return {
    files: Object.fromEntries(out.files.filter(f => typeof f.content === "string").map(f => [f.name, f.content.replaceAll(/TO\.C?[^*]*\*|TF\.(?:MD5|ProjectId)[^*]*\*/g, "")])),
    warnings: out.warnings ?? out.notes ?? null,
    drc: text(WaffleRules.drc(d, defs, WaffleRules.defaults(), {project: p, limit: 1000, connections: () => connections}).violations.map(v => [v.type, v.actual ?? null, v.id, v.otherId ?? ""])).map(([type, actual, ...ids]) => [type, actual, ...ids.sort()].join()).sort(),
    nets: text([connections.airwires?.length ?? null, connections.shorts?.length ?? null, connections.islands?.length ?? null]),
    pours: P.stale(d, defs, {project: p}).length
  };
}

const DOORS = {
  "an older project": name => A.validate(design(name)),
  "a file": name => {
    const made = M.fromEditor(design(name), {entryDocument: "board"}), files = new Map(made.files.map(f => [f.path, F.serialize(f.file)]));
    const {project, members} = M.manifest(M.parse(F.serialize(made.manifest)));
    for (const m of members) if (m.kind === "library") project.library.push(M.library(M.parse(files.get(m.path)))); else project.documents.push(M.document(M.parse(files.get(m.path)), {name: m.name}));
    return project;
  },
  "a proposal": name => {
    const p = A.validate(design(plain, null)), next = copy(p);
    boardOf(next).items = items(name);
    const {proposal} = WaffleProposal.build(p, next, {allowV1: false});
    WaffleProposal.apply(p, proposal);
    return p;
  },
  "a collaborator": name => {
    const p = A.validate(design(plain, null)), one = WaffleCollabCRDT.create({replica: "one", project: p}), two = WaffleCollabCRDT.create({replica: "two", project: copy(p)});
    const next = copy(p); boardOf(next).items = items(name);
    two.receive(one.commit(next));
    return two.project();
  },
  add_items: name => {
    const p = A.validate(design(plain, null));
    WaffleCommandsHeadless.run(p, "add_items", {document_id: "board", items: items(name).map(({id, ...item}) => item)});
    return p;
  },
  "a script": name => {
    const copper = i => i.kind === "polygon", p = design(plain, null); // (A script adds no polygon.)
    boardOf(p).items = items(plain).filter(copper);
    const h = WaffleAPI.headless(A.validate(p), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}});
    h.api.transaction("Add", tx => items(name).filter(i => !copper(i)).forEach(({id, ...item}) => tx.add(item, {doc: "board"})));
    return h.project;
  }
};
function check(title, fn) { fn(); console.log("ok - " + title); }
const session = async store => {
  const engine = WaffleFolderProjectEngine.create();
  return WaffleFolderProject.open(store, {host: store.host, workerFactory: () => ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
};
// A folder project as an earlier build wrote it: its files hold the names, and the copper and the waiver are signed over them.
function earlier() {
  const name = k => k === "Mechanical" ? "Mechanical 1" : k, p = ready(design(name)), d = boardOf(p), defs = defsOf(p);
  d.items.push({id: "note", kind: "graphic", layer: "Mechanical 1", width: .1, points: [[6, 6], [9, 6]]});
  d.layerNames = {"Mechanical 1": "Board Shape"};
  P.apply(d, defs, {project: p, reuse: false});
  const violation = {type: "silkToMask", id: "note", otherId: "legend", title: "Legend"};
  WaffleDRCWaivers.add(d, violation, {note: "Agreed.", holds: "until-changed"});
  return {p, d, defs, hash: WaffleRelease.designHash(p)};
}

async function main() {
  const wanted = outcome(design(plain));
  assert.ok(wanted.drc.length > 3 && Object.keys(wanted.files).length > 8, "the board has something to compare");
  for (const [door, open] of Object.entries(DOORS)) {
    const keys = outcome(open(plain));
    assert.deepEqual(keys.drc, wanted.drc, door);
    for (let round = 0; round < 4; round++) {
      const got = outcome(open(k => SPELLINGS[k]?.[round] ?? k));
      for (const part of Object.keys(keys)) assert.deepEqual(got[part], keys[part], door + ", names " + round + ": " + part);
    }
    console.log("ok - " + door);
  }

  const old = earlier(), made = M.fromEditor(old.p, {entryDocument: "board"}), bytes = new Map(made.files.map(m => [m.path, F.serialize(m.file)]));
  assert.ok([...bytes.values()].some(b => new TextDecoder().decode(b).includes("Mechanical 1")), "the file has the name");
  const store = WaffleBrowserProject.create(made.manifestPath, bytes), open = await session(store);
  await open.ensureDocument("board", {purpose: "test"});
  const d = open.loadedDocument("board"), defs = defsOf(open.project);
  A.validate(open.project);
  check("a file with other names opens in keys, unchanged", () => {
    assert.equal(d.items.find(i => i.id === "note").layer, "Mechanical");
    assert.deepEqual(d.layerNames, {Mechanical: "Board Shape"});
    assert.equal(open.project.library[0].footprint.shapes[1].layer, "Mechanical");
    assert.equal(open.dirty, false);
  });
  assert.equal((await open.save({all: true})).clean, true, "a save of an untouched file writes nothing");
  check("its stored copper, waiver and release hash hold", () => {
    assert.deepEqual(P.stale(d, defs, {project: open.project}), []);
    assert.equal(WafflePolygonPour.inspectCopper(d, defs, {project: open.project}).state, "current");
    assert.deepEqual(WaffleDRCWaivers.list(d).map(w => w.current), [true]);
    const again = A.validate(copy(old.p));
    assert.equal(WaffleRelease.designHash(again), old.hash);
    d.items.find(i => i.id === "note").width = .3;
    assert.deepEqual(WaffleDRCWaivers.list(d).map(w => w.current), [false], "a changed object still ends its waiver");
    d.items.find(i => i.id === "note").width = .1;
  });

  check("a name that is no layer is told, kept and never moved", () => {
    const p = design(plain); boardOf(p).items.find(i => i.id === "a").layer = "Nonsense";
    const [note, ...more] = L.unknownNotes(A.validate(p));
    assert.match(note, /Board.*"Nonsense" \(1\)/); assert.deepEqual(more, []);
    assert.equal(boardOf(p).items.find(i => i.id === "a").layer, "Nonsense");
    assert.ok(WaffleFabOutputs.build(p, "board", {}).warnings.some(w => /Nonsense/.test(w)), "and the Gerber files say so");
    const track = {kind: "track", net: "A", width: .2, points: [[1, 1], [2, 1]], layer: "Bogus"};
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {document_id: "board", items: [track]}), /"Bogus" is no layer of Board/);
    assert.throws(() => WaffleAPI.headless(p, {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.transaction("Add", tx => tx.add(track)), /"Bogus" is not a layer/);
    const next = copy(p); boardOf(next).items.push({...track, id: "bogus"});
    assert.throws(() => WaffleProposal.apply(p, WaffleProposal.build(p, next, {allowV1: false}).proposal), /Bogus/);
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {document_id: "board", items: [{kind: "part", def: "def", x: 5, y: 5, layer: "Silk"}]}), /Top or Bottom/);
  });
  check("a filter and a query take the name too", () => {
    const p = A.validate(design(plain)), count = (layer, o = {}) => WaffleCommandsHeadless.run(p, "select", {document_id: "board", layer, ...o}).total;
    assert.ok(count("Multi") > 0); assert.equal(count("Multi-Layer"), count("Multi"));
    const api = WaffleAPI.headless(p, {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api;
    assert.equal(api.items.list({layer: "Top Overlay"}).length, api.items.list({layer: "Silk"}).length);
    const found = text => WaffleQuery.run(p, boardOf(p), text, {}).count;
    assert.equal(found('object on layer "Top Layer"'), found('object on layer "Top"'));
    assert.ok(found('object on layer "Top"') > 0);
  });
  check("the readers of other formats give keys", () => {
    const altium = WaffleAltiumRecords, kicad = WaffleKiCadRecords;
    for (const name of [...Array(32).keys()].map(i => i + 1).concat([33, 34, 35, 36, 37, 38, 55, 56, 73, 74], [...Array(16).keys()].map(i => i + 57), "MECHANICAL1", "MECHANICAL 1", "MECHANICAL26", "TOPLAYER", "MIDLAYER1"))
      assert.equal(L.key(altium.pcbLayerFromAltium(name)), altium.pcbLayerFromAltium(name), "Altium " + name);
    assert.equal(altium.pcbLayerToName("Mechanical"), "MECHANICAL1"); assert.equal(altium.pcbLayerToByte("Mechanical"), 57);
    for (const name of ["F.Cu", "In1.Cu", "B.SilkS", "User.1", "User.9", "Dwgs.User", "F.Fab"]) assert.equal(L.key(kicad.kicadLayerToWaffle(name)), kicad.kicadLayerToWaffle(name), "KiCad " + name);
    for (const name of ["Board.GM1", "Board.GKO", "Board-Edge_Cuts.gbr", "Board.xyz"]) {const l = WaffleGerberParser.classifyLayer(name, null, "gerber").pcbLayer; assert.equal(L.key(l), l, name);}
  });
  check("a pad on a layer another program lacks is left out and told", () => {
    const pad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Mechanical 17"}, p = design(plain, null);
    boardOf(p).items = [{...pad, id: "free", kind: "pad", x: 5, y: 5}];
    const out = WaffleAltiumExport.exportBoard(p, boardOf(p));
    assert.ok(!/RECORD=Pad/.test(out.content)); assert.ok(out.diagnostics.some(n => /Mechanical 17/.test(n.message ?? n.text ?? n)), JSON.stringify(out.diagnostics));
    const library = WaffleAltiumExport.exportPcbLib({library: [{id: "x", name: "X", prefix: "U", footprint: {name: "X", pads: [pad, {...pad, number: "2", x: 2, layer: "Bottom"}], shapes: []}}]}, {name: "X"});
    assert.ok(library.diagnostics.some(n => /Mechanical 17/.test(n.message ?? n.text ?? n)), JSON.stringify(library.diagnostics));
  });
  check("artwork on Mechanical 1 prints, and the Gerber files say it is in none", () => {
    const p = design(plain, null), d = boardOf(p), pages = () => ["silk-top", "silk-bottom", "mask-top"].map(id => WafflePrint.build(p, {documents: [d.id], layerSets: [id], footer: false, date: new Date(0)}).pages[0].list.length);
    const empty = pages();
    d.items = [{id: "g", kind: "graphic", layer: "Mechanical", width: .2, points: [[5, 5], [20, 5]]}];
    assert.deepEqual(pages(), empty.map(n => n + 1));
    const told = () => WaffleFabOutputs.build(p, d.id, {}).warnings.filter(w => /in no Gerber file/.test(w));
    assert.equal(told().length, 1); assert.match(told()[0], /Mechanical 1/);
    d.items[0].layer = "Mechanical 2"; assert.deepEqual(told(), []);
  });
  check("the pads of a bottom part are on its side", () => {
    const p = design(plain), d = boardOf(p), api = WaffleAPI.headless(p, {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api;
    const pads = api.simulation.channel("C").pads.filter(x => x.ref === "U1");
    assert.deepEqual(pads.map(x => [x.pin, x.layer]), [["1", "Bottom"], ["3", "Multi"]]);
    d.items = [d.items.find(i => i.id === "part"), {id: "joined", kind: "track", layer: "Bottom", net: "C", width: .2, points: [[16.5, 14], [10, 14]]}];
    assert.deepEqual(WaffleAltiumTools.connection(d, defsOf(p), ["part"]).map(i => i.id ?? i), ["joined"]);
  });
}
main().then(() => console.log("Layer names passed."), error => { console.error(error); process.exitCode = 1; });
