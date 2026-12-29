"use strict";
// A layer named another way (Top Layer, F.Cu, Mid-Layer 1) is the layer it means, whatever brings it in: a file, an
// older project, a proposal, a collaborator, add_items or a script. The Gerbers, the drill files, DRC and
// connectivity are the ones of the layer's own key. A file that names its layers so opens unchanged, and what was
// signed over those names (stored copper, waivers, a release) still holds.
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const path = require("node:path"), app = path.join(__dirname, "../../app");
const {appFile, appFileFrom} = require("../support/app-source-paths.cjs");
globalThis.performance ??= {now: () => Date.now()};
require("../support/follow.cjs").page({runs: true});
require("../support/native-cad.cjs");
require(path.join(app, "translator-worker-modules.js"));
for (const name of WaffleTranslatorWorkerModules["polygon-pour"]) require(appFileFrom(app, name));
for (const name of ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project", "parts", "spatial", "undo-store",
  "sch-objects", "wire-edit", "edit-selection", "sch-place", "pcb-edit", "zip", "vectorize", "pcb-text-rich", "pcb-text", "bom", "fab-outputs", "connectivity", "drc",
  "waivers", "drc-waivers", "legacy-command-contract", "variants", "output-jobs", "release", "proposal", "commit", "headless-keeper", "atrium-api", "commands-headless", "collab-crdt", "library-store", "library-panel", "signals", "path-record", "pdf", "sch-appearance", "canvas", "print", "gerber-parse", "kicad-records",
  "altium-records", "altium-export", "altium-library-export", "altium-tools", "query-exchange", "query", "net-intent", "impedance",
  "layer-sets", "saved-views", "rule-sets", "generic-definitions", "generic-parts", "connector-gen", "diff", "merge3", "revision-review", "placement", "sexpr", "import-formats", "import-easyeda-log", "import-easyeda", "import-eagle", "export-eagle", "mcad-xml", "mcad", "mcad-idx"]) require(appFile(name + ".js"));
require("../support/api-calls.cjs");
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
// A Top-Middle-Bottom stack: its middle row is no layer, and is Mid by any name.
const stacked = (name, outer, mid) => ({stackMode: "tmb", padStack: {[name("Top")]: outer, Mid: mid, [name("Bottom")]: outer}});
const body = (name, layer) => ({type: "extruded", modelType: "0", layer: name(layer), side: "Top", ownerSide: "Top", sourceRecord: "", identifier: "", modelId: "", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 1,
  rotation: [0, 0, 0], rings: [rect(-1, -1, 1, 1)]});
function definition(name) {
  return {id: "def", name: "Tile", prefix: "U", footprint: {name: "Tile",
    pads: [{number: "1", x: -1.5, y: 0, w: 1, h: 1, shape: "rect"}, {number: "2", x: 1.5, y: 0, w: 1, h: 1, shape: "rect", layer: name("Top")},
      {number: "3", x: 0, y: 1.5, w: 1.6, h: 1.6, drill: .8, plated: true, shape: "round", layer: name("Multi"), ...stacked(name, {w: 1.6, h: 1.6}, {w: 1.2, h: 1.2})}],
    shapes: [{kind: "path", layer: name("Silk"), width: .15, points: [[-2, -1], [2, -1]]}, {kind: "path", layer: name("Mechanical"), width: .1, points: [[-2, 1], [2, 1]]},
      {kind: "path", layer: name("Mechanical 2"), width: .1, points: [[-2, 1.2], [2, 1.2]]}],
    bodyModelVersion: 1, bodies3d: [body(name, "Mechanical"), body(name, "Mechanical 2")]}};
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
    at("stacked", "via", null, {net: "B", x: 9, y: 6, diameter: .7, drill: .3, ...stacked(name, {diameter: .7}, {diameter: .5})}),
    at("through", "pad", "Multi", {net: "A", x: 20, y: 4, w: 2, h: 2, drill: .8, plated: true, shape: "round", number: "1"}),
    at("smd", "pad", "Top", {net: "A", x: 4, y: 4, w: 1.2, h: 1.2, shape: "rect", number: "2"}),
    at("keepout", "graphic", "Keepout", {keepout: true, fill: true, closed: true, width: 0, points: rect(12, 9, 16, 12)}),
    at("through-keepout", "track", "Bottom", {net: "C", width: .2, points: [[10, 10], [18, 10]]}),
    at("legend", "label", "Silk", {text: "TEST", x: 4, y: 4, size: 1.2, width: .15}),
    at("mask", "graphic", "Top mask", {width: .2, fill: true, closed: true, points: rect(2, 14, 4, 16)}),
    at("paste", "graphic", "Top paste", {width: .2, fill: true, closed: true, points: rect(5, 14, 7, 16)}),
    at("fab", "graphic", "Mechanical 2", {width: .2, points: [[2, 18], [8, 18]]}),
    at("part", "part", "Bottom", {def: "def", ref: "U1", value: "Tile", x: 18, y: 14, angle: 0, showRef: false, pinNets: {1: "C", 2: "A", 3: "C"}, bodies3d: [body(name, "Mechanical")]})
  ];
}
// A rule book with a width for one layer and no routing on another.
const [WIDE, FREE] = ["a", "b"].map(end => "00000000-0000-7000-8000-00000000000" + end);
function rules(name) {
  const list = WaffleRules.migrate(WaffleRules.defaults()).list.filter(r => !["width", "routingLayers"].includes(r.type));
  list.push(WaffleRules.make("width", "Wide", {id: WIDE, priority: 1, min: .1, layers: {[name("Top")]: {widthMin: .3}}}), WaffleRules.make("routingLayers", "Kept free", {id: FREE, priority: 1, excluded: [name("Bottom")]}));
  return {format: "atrium-rules", version: 3, units: "mm", list};
}
function design(name, itemName = name) {
  const p = A.project("Layers", [definition(name)]), d = p.documents.find(x => x.kind === "pcb");
  p.id = "project"; p.documents = [d]; d.id = "board"; d.name = "Board"; d.outline = rect(0, 0, 30, 20);
  d.bodyModelVersion = 1; d.bodies3d = [body(name, "Mechanical")];
  d.stackup = {version: 1, layers: WaffleStackup.preset("4").layers.map(l => l.key ? {...l, key: name(l.key)} : l), drillPairs: [{from: name("Top"), to: name("Inner 1")}],
    backdrillPairs: [{side: "bottom", toLayer: name("Inner 1"), stubMax: .15}, {side: "top", stopLayer: name("Inner 2")}, {from: name("Bottom"), to: name("Inner 2")}],
    impedanceProfiles: [{id: "p50", name: "50R", type: "single", target: 50, tolerance: 10, layers: {[name("Top")]: {enabled: true, reference: [null, name("Inner 1")], width: .35, etch: 0}}}]};
  d.timing = {viaDelays: {pairs: {[name("Top") + "|" + name("Inner 1")]: 7}}};
  for (const [owner, id] of [[d, "own"], [p, "shared"]]) owner.viaTemplates = {version: 1, list: [{id, name: id, diameter: .6, drill: .3, fromLayer: name("Top"), toLayer: name("Inner 1"), ...stacked(name, {diameter: .6}, {diameter: .5})}]};
  p.rules = rules(name); p.ruleSets = {version: 1, sets: [{name: "Shop", rules: WaffleRules.normalize({list: p.rules.list})}]};
  if (itemName) d.items = items(itemName);
  return p;
}
const plain = k => k;
const ready = p => { WaffleSignals.attach(p); return p; };
const SCRIPT = {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}};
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
    drc: text(WaffleRules.drc(d, defs, WaffleRules.effective(d, p), {project: p, limit: 1000, connections: () => connections}).violations.map(v => [v.type, v.actual ?? null, v.id, v.otherId ?? ""])).map(([type, actual, ...ids]) => [type, actual, ...ids.sort()].join()).sort(),
    nets: text([connections.airwires?.length ?? null, connections.shorts?.length ?? null, connections.islands?.length ?? null]),
    pours: P.stale(d, defs, {project: p}).length,
    bodies: [...WaffleAltiumExport.exportBoard(p, d).content.matchAll(/RECORD=ComponentBody[^\r\n]*?\|LAYER=([^|]*)/g)].map(m => m[1]),
    libraryBodies: [...new TextDecoder("latin1").decode(WaffleAltiumExport.exportPcbLib(p, {name: "Tile"}).bytes).matchAll(/V7_LAYER=([^|\0]*)\|[^\0]{0,200}?ARCRESOLUTION/g)].map(m => m[1]),
    profiles: WaffleStackup.impedanceProfiles(d, defs), backdrills: WaffleStackup.backdrillPairs(d, defs),
    delays: d.timing.viaDelays.pairs, templates: ["own", "shared"].map(id => WaffleViaStack.applyTemplate({id: "v", kind: "via"}, WaffleViaStack.find(d, id, p))), sets: p.ruleSets.sets.map(set => set.rules.list.map(r => [r.type, r.layers, r.excluded]))
  };
}

// The empty board with its library, its stack-up and its objects as someone else names their layers.
function renamed(p, name) {
  const next = copy(p), from = design(name);
  next.library = from.library; boardOf(next).bodies3d = from.documents[0].bodies3d; boardOf(next).stackup = from.documents[0].stackup; boardOf(next).items = from.documents[0].items;
  boardOf(next).viaTemplates = from.documents[0].viaTemplates;
  for (const field of ["rules", "ruleSets", "viaTemplates"]) next[field] = from[field];
  return next;
}
function readFiles(files, manifest) {
  const {project, members} = M.manifest(M.parse(manifest));
  for (const m of members) if (m.kind === "library") project.library.push(M.library(M.parse(files.get(m.path)))); else project.documents.push(M.document(M.parse(files.get(m.path)), {name: m.name}));
  return project;
}
const DOORS = {
  "an older project": name => A.validate(design(name)),
  "a file": name => {
    const made = M.fromEditor(design(name), {entryDocument: "board"}), files = new Map(made.files.map(f => [f.path, F.serialize(f.file)]));
    return readFiles(files, F.serialize(made.manifest));
  },
  "a proposal": name => {
    const p = A.validate(design(plain, null)), next = renamed(p, name);
    const {proposal} = WaffleProposal.build(p, next, {allowV1: false});
    WaffleProposal.apply(p, proposal);
    return p;
  },
  "a collaborator": name => {
    const p = A.validate(design(plain, null)), one = WaffleCollabCRDT.create({replica: "one", project: p}), two = WaffleCollabCRDT.create({replica: "two", project: copy(p)});
    two.receive(one.commit(renamed(p, name)));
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
    const h = WaffleAPI.headless(A.validate(p), SCRIPT);
    h.api.transaction("Add", tx => items(name).filter(i => !copper(i)).forEach(({id, ...item}) => tx.add(item, {doc: "board"})));
    return h.project;
  }
};
const withLayers = (changed, fn) => { globalThis.WaffleLayers = {...L, ...changed}; try { return fn(); } finally { globalThis.WaffleLayers = L; } };
function check(title, fn) { fn(); console.log("ok - " + title); }
const session = async store => {
  const engine = WaffleFolderProjectEngine.create();
  return WaffleFolderProject.open(store, {host: store.host, workerFactory: () => ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
};
// A project as an earlier build kept it: with the name, and the copper, the waiver and the release signed over it.
// `width` makes it a board of its own, whose signatures no other check has met.
function earlier(width = .1) {
  const name = k => k === "Mechanical" ? "Mechanical 1" : k, p = ready(design(name)), d = boardOf(p), defs = defsOf(p);
  d.items.push({id: "note", kind: "graphic", layer: "Mechanical 1", width, points: [[6, 6], [9, 6]]});
  d.layerNames = {"Mechanical 1": "Board Shape"};
  p.rules = rules(k => k === "Top" ? "Top Layer" : k);
  P.apply(d, defs, {project: p, reuse: false});
  const violation = {type: "silkToMask", id: "note", otherId: "legend", title: "Legend"};
  WaffleDRCWaivers.add(d, violation, {note: "Agreed.", holds: "until-changed"});
  return {p, d, defs, hash: WaffleRelease.designHash(p), rulesHash: WaffleRelease.rulesHash(p, d)};
}
const opened = old => ready(A.validate(copy(old.p)));
const text = bytes => new TextDecoder().decode(bytes), named = bytes => text(bytes).split("Mechanical 1").length - 1;
const filesOf = p => M.fromEditor(p, {entryDocument: "board"}).files.map(m => [m.path, F.serialize(m.file)]);
// Its folder: today's writer, with the signatures over the keys replaced by those over the names.
function folder(old) {
  const files = new Map(filesOf(old.p)), read = () => readFiles(files, files.get("Layers.waffle")), rename = row => L.withLayers(row, k => k === "Mechanical" ? "Mechanical 1" : k);
  const signatures = p => { ready(p); const d = boardOf(p), defs = defsOf(p); return [P.polygonSignatures(d, defs, {project: p}).pour, WafflePCBPours.signature(d, defs, p)]; };
  const names = read(), d = boardOf(names), [def] = names.library, now = signatures(read());
  const wide = names.rules.list.find(r => r.id === WIDE); wide.layers = {"Top Layer": wide.layers.Top}; delete names.layerSpellings;
  d.items = d.items.map(rename); def.footprint.shapes = def.footprint.shapes.map(rename);
  delete d.layerSpellings; delete def.layerSpellings;
  let board = text(files.get("Board.wpcb"));
  for (const [n, then] of signatures(names).entries()) { assert.notEqual(now[n], then); assert.ok(board.includes(now[n])); board = board.replaceAll(now[n], then); }
  return files.set("Board.wpcb", new TextEncoder().encode(board));
}

async function main() {
  const wanted = outcome(design(plain));
  for (const type of ["width", "routingLayers"]) assert.ok(wanted.drc.some(v => v.startsWith(type + ",")), type);
  assert.equal(wanted.profiles[0].layers.Top.width, .35);
  assert.deepEqual([wanted.bodies, wanted.libraryBodies], [["MECHANICAL1", "MECHANICAL1"], ["MECHANICAL1", "MECHANICAL2"]]);
  assert.deepEqual(wanted.backdrills.filter(b => b.defined).map(b => [b.side, b.toLayer]), [["top", "Inner 2"], ["bottom", "Inner 1"], ["bottom", "Inner 2"]]);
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

  const old = earlier(), files = folder(old);
  assert.deepEqual([...files.values()].map(named), [0, 4, 2], "the board and its library have the name");
  const store = WaffleBrowserProject.create("Layers.waffle", files);
  const reopen = async () => {
    const open = await session(store);
    await open.ensureDocument("board", {purpose: "test"});
    ready(A.validate(open.project));
    return {open, project: open.project, d: open.loadedDocument("board"), defs: defsOf(open.project)};
  };
  const held = ({project, d, defs}, message) => {
    assert.deepEqual(P.stale(d, defs, {project}), [], message);
    assert.equal(P.inspectCopper(d, defs, {project}).state, "current", message);
    assert.ok(WafflePCBPours.matchesSignature(d, defs, project), message);
    assert.deepEqual(WaffleDRCWaivers.list(d).map(w => w.current), [true], message);
    assert.deepEqual([...WaffleWaivers.match(project, [], {}).states.values()], ["unused"], message + ": the kernel's waiver");
  };
  let at = await reopen();
  const fileBytes = path => { const {host, grant} = store, {lease} = host.folderReadLease({grant}); return host.folderRead({grant, lease, paths: [path]}).files[0].bytes; };
  const inFile = () => named(fileBytes("Board.wpcb"));
  check("a file with other names opens in keys, unchanged", () => {
    const {d, open} = at;
    assert.equal(d.items.find(i => i.id === "note").layer, "Mechanical");
    assert.deepEqual(d.layerNames, {Mechanical: "Board Shape"});
    const [def] = open.project.library;
    assert.equal(def.footprint.shapes[1].layer, "Mechanical");
    assert.deepEqual([def.footprint, d.items.find(i => i.id === "part"), d].map(owner => owner.bodies3d[0].layer), Array(3).fill("Mechanical"));
    assert.deepEqual(open.project.rules.list.find(r => r.id === WIDE).layers, {Top: {widthMin: .3}});
    assert.equal(open.dirty, false);
  });
  assert.equal((await at.open.save({all: true})).clean, true, "a save of an untouched file writes nothing");
  { // A draft whose rule with a name is gone is the file that has no such rule.
    const all = M.parse(fileBytes("Layers.waffle")), draft = copy(M.manifest(all).project), row = all.records().find(r => r.kind === "rule" && r.value.id === FREE);
    assert.equal(M.sameManifest(all, draft), true);
    draft.rules.list = draft.rules.list.filter(r => r.id !== FREE);
    assert.ok(draft.layerSpellings); assert.equal(M.sameManifest(F.edit(all, {remove: [row.id]}), draft), true); assert.equal(M.sameManifest(all, draft), false);
  }
  check("its stored copper, waiver and release hash hold", () => {
    held(at, "opened");
    assert.equal(WaffleRelease.designHash(opened(old)), old.hash);
    assert.equal(WaffleRelease.rulesHash(opened(old), boardOf(old.p)), old.rulesHash);
    const {d} = at, note = d.items.find(i => i.id === "note"), width = note.width;
    note.width = .3;
    assert.deepEqual(WaffleDRCWaivers.list(d).map(w => w.current), [false], "a changed object still ends its waiver");
    assert.deepEqual([...WaffleWaivers.match(at.project, [], {}).states.values()], ["stale"]);
    note.width = width;
  });
  // What an edit, a settings change and a whole copy write names the layer as the file did.
  {
    const edit = async change => { const {d, open} = at, n = d.items.findIndex(i => i.id === "note"); d.items[n] = {...d.items[n], ...change};
      open.record([{id: "board", kind: "pcb", put: [JSON.stringify(d.items[n])]}]); await open.save({all: true}); };
    await edit({layer: "Mechanical 2"}); assert.equal(inFile(), 3);
    await edit({layer: "Mechanical"});
    const hash = WaffleRelease.designHash(at.project);
    at = await reopen(); held(at, "an object moved off the layer and back");
    assert.equal(WaffleRelease.designHash(at.project), hash); assert.equal(inFile(), 4);
    const {items, ...settings} = at.d; void items;
    at.d.grid = settings.grid = .4; at.open.record([{id: "board", kind: "pcb", settings}]);
    const after = WaffleRelease.designHash(at.project);
    await at.open.save({all: true}); at = await reopen(); held(at, "the board's settings changed");
    assert.equal(at.d.grid, .4); assert.equal(WaffleRelease.designHash(at.project), after); assert.equal(inFile(), 4);
    assert.deepEqual(filesOf(at.project).map(([, bytes]) => named(bytes)), [0, 4, 2]);
    assert.match(text(filesOf(at.project)[0][1]), /"Top Layer"/, "and its rules");
    // The project's own settings, with those rules.
    const rows = () => text(fileBytes("Layers.waffle")).split("Top Layer").length - 1, before = rows();
    assert.equal(before, 1);
    at.project.description = "Edited"; at.open.record([{id: at.project.id, kind: "project", settings: WaffleFolderProject.projectSettings(at.project)}]);
    await at.open.save({all: true}); at = await reopen(); held(at, "the project's settings changed");
    assert.equal(at.project.description, "Edited"); assert.equal(rows(), before); assert.ok(!text(fileBytes("Layers.waffle")).includes("layerSpellings"));
    console.log("ok - a save keeps the names of the file");
  }
  check("a check of an edited board does not end the copper of the board before it", () => {
    const p = opened(earlier(.12)), d = boardOf(p), defs = defsOf(p), track = d.items.find(i => i.id === "a"), points = track.points;
    const state = () => [P.stale(d, defs, {project: p}).length, WafflePCBPours.matchesSignature(d, defs, p)];
    track.points = [[4, 4], [14, 8]]; assert.deepEqual(state(), [1, false]);
    track.points = points; assert.deepEqual(state(), [0, true]);
  });
  check("a check of that copper while its rules cannot be asked decides nothing", () => {
    const old = earlier(.16), one = old.p.rules.list.find(r => r.type === "clearance"), query = globalThis.WaffleDesignQuery;
    one.scope = {languageVersion: 1, source: 'net where net.name = "GND"'};
    P.apply(boardOf(old.p), defsOf(old.p), {project: old.p, reuse: false});
    const p = opened(old), d = boardOf(p), defs = defsOf(p);
    globalThis.WaffleDesignQuery = undefined;
    try { assert.deepEqual(P.polygonSignatures(d, defs, {project: p}), {pour: null}); } finally { globalThis.WaffleDesignQuery = query; }
    d.items.push({id: "far", kind: "graphic", layer: "Mechanical", width: .1, points: [[90, 90], [92, 90]]}); // (No pour reaches it.)
    assert.deepEqual(P.stale(d, defs, {project: p}), []);
    // Nor of copper with the signatures of version 4.
    d.pcbDrawing.pourSignatures = P.polygonSignatures(d, defs, {project: p, signatureVersion: 4}); d.pcbDrawing.pourSignatureVersion = 4;
    for (const i of d.items) delete i.copperBasis;
    globalThis.WaffleDesignQuery = undefined;
    try { assert.deepEqual(P.polygonSignatures(d, defs, {project: p}), {pour: null}); P.stale(d, defs, {project: p}); } finally { globalThis.WaffleDesignQuery = query; }
    d.items.push({id: "farther", kind: "graphic", layer: "Mechanical", width: .1, points: [[95, 90], [97, 90]]});
    assert.deepEqual(P.stale(d, defs, {project: p}), []);
  });
  { // As its board is read from its folder.
    const open = await session(WaffleBrowserProject.create("Layers.waffle", folder(earlier(.14))));
    await open.ensureDocument("board", {purpose: "test"});
    const p = ready(open.project), d = open.loadedDocument("board"), defs = defsOf(p), track = d.items.find(i => i.id === "a"), points = track.points;
    track.points = [[4, 4], [14, 8]]; assert.deepEqual(P.stale(d, defs, {project: p}), ["pour"]);
    track.points = points; assert.deepEqual(P.stale(d, defs, {project: p}), []);
  }
  check("the refill worker finds that copper current", () => {
    const p = opened(earlier(.18)), d = boardOf(p), defs = defsOf(p), steps = P._internal.liveWorkerSteps(d, defs, {project: p, known: [], failed: {}, mirrorSignatures: new WeakMap(), boardText: {}});
    let step = steps.next(); while (!step.done) step = steps.next();
    assert.deepEqual([step.value.ids, step.value.all], [[], []]);
  });
  // How often the board was signed over its names while fn ran.
  const passes = fn => { let n = 0; withLayers({asWritten: (...a) => { n++; return L.asWritten(...a); }}, fn); return n; };
  const move = (d, y) => { const n = d.items.findIndex(i => i.id === "a"); d.items[n] = {...d.items[n], points: [[4, 4], [14, y]]}; };
  check("copper of an earlier signature version holds too", () => {
    const old = earlier(.2), {p: before, d: was} = old, version4 = P.polygonSignatures(was, old.defs, {project: before, signatureVersion: 4});
    was.pcbDrawing.pourSignatures = {pour: version4.pour}; was.pcbDrawing.pourSignatureVersion = 4;
    for (const i of was.items) delete i.copperBasis;
    const p = opened(old), d = boardOf(p), defs = defsOf(p);
    assert.deepEqual(P.stale(d, defs, {project: p}), []); assert.equal(P.inspectCopper(d, defs, {project: p}).state, "current");
    move(d, 5); assert.deepEqual(P.stale(d, defs, {project: p}), ["pour"]);
  });
  check("so does that of version 5 as files hold it, for one signing over the names", () => {
    const old = earlier(.22), {p: before, d: was} = old, inputs = P.polygonSignatures(was, old.defs, {project: before, signatureVersion: 5}).pour;
    const row = was.items.find(i => i.id === "pour"); row.copperBasis = {...row.copperBasis, inputs};
    delete was.pcbDrawing.pourSignatures; delete was.pcbDrawing.pourSignatureVersion;
    const p = opened(old), d = boardOf(p), defs = defsOf(p);
    assert.equal(passes(() => assert.deepEqual(P.stale(d, defs, {project: p}), [])), 1);
    move(d, 5); assert.deepEqual(P.stale(d, defs, {project: p}), ["pour"]);
  });
  check("an edit does not sign the board over its names again", () => {
    const edits = (d, look) => { for (let k = 0; k < 4; k++) { move(d, 5 + k / 4); look(k); } };
    // Copper this session filled, and filled again after each edit, here and as the refill worker does. (Not covered: the
    // page marks what its worker filled in the same way when it commits it.)
    for (const worker of [false, true]) {
      const p = opened(earlier(worker ? .22 : .24)), d = boardOf(p), defs = defsOf(p), options = {project: p};
      P.apply(d, defs, {...options, reuse: false});
      const refill = () => {
        if (!worker) { assert.deepEqual(P.stale(d, defs, options), ["pour"]); P.apply(d, defs, options); return; }
        const steps = P._internal.liveWorkerSteps(d, defs, {project: p, known: [], failed: {}, mirrorSignatures: new WeakMap(), boardText: {}});
        let step = steps.next(); while (!step.done) step = steps.next();
        assert.deepEqual(step.value.ids, ["pour"]); d.pcbDrawing = step.value.drawing; d.sourcePourSignature = step.value.stamp;
      };
      assert.equal(passes(() => edits(d, refill)), 0);
    }
    // Copper the file has: once for its signatures, once for its stamp, whether it is current when it is first read or not.
    for (const stale of [false, true]) {
      const p = opened(earlier(stale ? .26 : .28)), d = boardOf(p), defs = defsOf(p), row = d.items.find(i => i.id === "a");
      const look = () => { P.stale(d, defs, {project: p}); WafflePCBPours.matchesSignature(d, defs, p); };
      if (stale) move(d, 9);
      assert.equal(passes(look), 2);
      assert.equal(passes(() => edits(d, look)), 0);
      d.items[d.items.findIndex(i => i.id === "a")] = copy(row); // (Undo puts an equal row back.)
      assert.deepEqual([P.stale(d, defs, {project: p}), WafflePCBPours.matchesSignature(d, defs, p)], [[], true]);
    }
  });
  check("an output after another edit keeps the copper that edit leaves alone", () => {
    const p = opened(earlier(.3)), width = id => {
      const m = copy(p), d = boardOf(m); // (A worker gets a copy of the project for each output.)
      d.items.find(i => i.id === id).width += .1;
      return P.outputCopper(d, defsOf(m), {project: m}).filled;
    };
    assert.deepEqual(width("a"), ["pour"]);
    assert.equal(passes(() => assert.deepEqual(width("inner"), [])), 1, "asked again");
    assert.equal(passes(() => assert.deepEqual(width("inner"), [])), 0);
  });
  check("and so does one made in the editor, which keeps its verdict on the board between edits", () => {
    const p = opened(earlier(.31)), d = boardOf(p), defs = defsOf(p), options = {project: p}, U = WaffleUndoStore, J = WaffleJournal, mode = P.live.mode();
    let revision = 1;
    const host = {project: () => p, doc: () => d, defs: () => defs, revision: () => revision, derive: fn => fn()};
    const width = (id, value) => {
      const before = U.mark(p), n = d.items.findIndex(i => i.id === id), item = d.items[n] = {...d.items[n], width: value};
      J.touch(p, [{doc: d, items: [item]}]); U.checkpoint([], [], before, "Edit"); J.sync(p); revision++;
    };
    const stale = () => P.inspectCopper(d, defs, options).stale;
    U.reset(); U.mark(p); P.live.setMode("manual"); WaffleFollowHost.attach(host); P.live.attach(host); globalThis.WaffleNavHost = host;
    try {
      const own = d.items.find(i => i.id === "a").width;
      width("a", own + .1); assert.deepEqual(stale(), ["pour"]);
      width("inner", .3); width("a", own); assert.deepEqual(stale(), ["pour"], "not asked again");
      const {state, pending} = P.outputCopper(d, defs, {...options, solve: false});
      assert.deepEqual([state, pending], ["current", []]); assert.deepEqual(stale(), []);
    } finally { P.live.reset(); P.live.setMode(mode); delete globalThis.WaffleNavHost; U.reset(); }
  });
  check("the names are signed once", () => {
    const p = opened(earlier(.14)), d = boardOf(p), defs = defsOf(p), sign = WafflePCBPours.signatureSteps; let signed = 0;
    WafflePCBPours.signatureSteps = (...a) => { signed++; return sign(...a); };
    try {
      assert.ok(WafflePCBPours.matchesSignature(d, defs, p)); assert.equal(signed, 2);
      assert.ok(WafflePCBPours.matchesSignature(d, defs, p)); assert.equal(signed, 3);
    } finally { WafflePCBPours.signatureSteps = sign; }
  });
  // That project with artwork of an import beside its pour, which has a stamp of its own.
  const withArtwork = width => {
    const was = earlier(width), {pcbDrawing: drawing} = was.d, [region] = drawing.pours;
    region.source = "altium"; drawing.pours.push({...copy(region), polygon: undefined, layer: "Bottom", net: "FREE"});
    drawing.importedPourSignature = WafflePCBPours.artworkSignature(was.d, was.defs, was.p);
    return was;
  };
  check("imported copper is as fresh after a repour and a save that rounds the board as before them", () => {
    const fresh = p => P.outputCopper(boardOf(p), defsOf(p), {project: p}).imported.fresh, width = p => boardOf(p).items.find(i => i.id === "note").width;
    for (const [moved, off] of [[false, .3123456789], [true, .3223456789]]) {
      const p = opened(withArtwork(off)), d = boardOf(p);
      if (moved) move(d, 9);
      P.apply(d, defsOf(p), {project: p, reuse: false}); assert.equal(fresh(p), !moved);
      const files = new Map(filesOf(p)), back = ready(readFiles(files, files.get("Layers.waffle")));
      assert.notEqual(width(back), width(p), "the file rounds the width"); assert.equal(fresh(back), !moved);
    }
  });
  check("a change of rules keeps imported copper", () => {
    const p = opened(withArtwork(.16)), d = boardOf(p), defs = defsOf(p), current = () => {
      const {state, imported, stale} = P.inspectCopper(d, defs, {project: p});
      assert.deepEqual([state, imported.fresh, stale], ["current", true, []]);
      assert.ok(WafflePCBPours.matchesSignature(d, defs, p)); assert.ok(WafflePCBPours.heldArtwork(d.pcbDrawing.importedPourSignature, d, defs, p));
    };
    current();
    P.adoptRuleTransition(d, defs, {project: p}, () => {
      const rules = WaffleRules.migrate(WaffleRules.defaults()); for (const r of rules.list) if (r.type === "clearance") r.gap = .4;
      p.rules = rules; d.items[0] = {...d.items[0], clearance: .35};
    });
    current();
  });
  check("layer sets, saved views and layer names are read by any name", () => {
    const p = opened(old), d = boardOf(p), defs = defsOf(p);
    d.layerSets = [{name: "Fab", shown: ["Top Layer", "Mechanical 1", "Mechanical"]}];
    assert.deepEqual(WaffleLayerSets.shown(d, defs, "custom:Fab"), ["Top", "Mechanical"]);
    p.savedViews = [WaffleSavedViews.capture(p, {name: "View", documentId: d.id, camera: {center: [0, 0], scale: 1, referenceScale: 1, rotationRadians: 0, flipped: false},
      viewport: {pixelWidth: 80, pixelHeight: 60}, layers: {hidden: ["Mechanical 1"], active: "Bottom Layer", mode: "all"}})];
    const {hidden, active, mode} = WaffleSavedViews.resolve(p, p.savedViews[0].id).layers;
    assert.deepEqual([hidden, active, mode], [["Mechanical"], "Bottom", "all"]);
    const next = copy(old.p); boardOf(next).layerNames["Mechanical 1"] = "Edge";
    WaffleProposal.apply(p, WaffleProposal.build(old.p, next, {allowV1: false}).proposal);
    assert.deepEqual(d.layerNames, {Mechanical: "Edge"});
  });
  check("a proposal made over the names applies to the board in keys", () => {
    const p = opened(old), next = copy(old.p); next.library = []; boardOf(next).items = boardOf(next).items.filter(i => i.kind !== "part");
    boardOf(next).items.find(i => i.id === "blind").padStack = {"Top Layer": {diameter: .7}};
    const stack = copy(next); stack.documents[0].items.find(i => i.id === "blind").padStack["Top Layer"].diameter = .8;
    WaffleProposal.apply(p, WaffleProposal.build(old.p, next, {allowV1: false}).proposal);
    assert.deepEqual(p.library, []);
    WaffleProposal.apply(p, WaffleProposal.build(next, stack, {allowV1: false}).proposal);
    assert.deepEqual(boardOf(p).items.find(i => i.id === "blind").padStack, {Top: {diameter: .8}});
  });
  check("a board that a proposal adds keeps its copper and its waiver", () => {
    const from = earlier(.3), {p: next} = from, p = opened({p: {...next, library: [], documents: [{...design(plain, null).documents[0], id: "other"}]}});
    for (const after of [next, opened(from)]) {
      const q = copy(p); WaffleProposal.apply(q, WaffleProposal.build(q, {...copy(q), library: after.library, documents: [...copy(q.documents), after.documents[0]]}, {allowV1: false}).proposal);
      ready(A.validate(q)); held({project: q, d: q.documents[1], defs: defsOf(q)}, "added");
    }
  });
  check("the names a board had are no difference between two of its revisions", () => {
    const p = opened(old); delete boardOf(p).drcWaivers; // (The waiver is over the names.)
    const having = names => { const q = copy(p); for (const o of [boardOf(q), q.library[0]]) { delete o.layerSpellings; if (names) o.layerSpellings = names; } return q; };
    const keys = having(), other = having({"Mechanical 1": ["note"]});
    const {summary} = WaffleDiff.compare(p, keys); assert.ok(summary.identical, summary.text);
    const rulesInKeys = copy(p); delete rulesInKeys.layerSpellings; assert.ok(p.layerSpellings); assert.deepEqual(WaffleProposal.diff(p, rulesInKeys), []);
    assert.deepEqual(WaffleRevisionReview.compare(keys, p).rows, []);
    assert.deepEqual(WaffleMerge3.merge(keys, p, other).conflicts, []);
    assert.equal(WafflePlacement.matchingDefinition(keys.library, p.library[0]), keys.library[0]);
    assert.deepEqual(A.definitionGeometry(p.library[0]), keys.library[0]);
  });

  check("a name that is no layer is told, kept and never moved", () => {
    const p = design(plain); boardOf(p).items.find(i => i.id === "a").layer = "Nonsense";
    const [note, ...more] = L.unknownNotes(A.validate(p));
    assert.match(note, /Board.*"Nonsense" \(1\)/); assert.deepEqual(more, []);
    assert.equal(boardOf(p).items.find(i => i.id === "a").layer, "Nonsense");
    assert.ok(WaffleFabOutputs.build(p, "board", {}).warnings.some(w => /Nonsense/.test(w)), "and the Gerber files say so");
    for (const [layer, said] of [["Nonsense", /Objects on Nonsense are in no Gerber file/], ["Inner 5", /missing from the layer stack \(Inner 5\)/]])
      for (const item of [{kind: "pad", x: 5, y: 5, w: 1, h: 1, shape: "rect", number: "1"}, {kind: "graphic", width: .2, points: [[5, 5], [9, 5]]}]) {
        const q = design(plain, null); boardOf(q).items = [{id: "x", layer, ...item}];
        const notes = WaffleFabOutputs.build(q, "board", {}).warnings.filter(w => /Nonsense|Inner 5|Mid-Layer 5/.test(w));
        assert.equal(notes.length, 1, layer + " " + item.kind + ": " + notes.join(" | ")); assert.match(notes[0], said);
      }
    const track = {kind: "track", net: "A", width: .2, points: [[1, 1], [2, 1]], layer: "Bogus"};
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {document_id: "board", items: [track]}), /"Bogus" is no layer of Board/);
    assert.throws(() => WaffleAPI.headless(p, SCRIPT).api.transaction("Add", tx => tx.add(track)), /"Bogus" is not a layer/);
    assert.throws(() => WaffleAPI.headless(p, SCRIPT).api.transaction("Add", tx => tx.add({kind: "part", def: "def", x: 5, y: 5, layer: "Silk"})), /Top or Bottom/);
    const next = copy(p); boardOf(next).items.push({...track, id: "bogus"});
    assert.throws(() => WaffleProposal.apply(p, WaffleProposal.build(p, next, {allowV1: false}).proposal), /Bogus/);
    assert.throws(() => WaffleCommandsHeadless.run(p, "add_items", {document_id: "board", items: [{kind: "part", def: "def", x: 5, y: 5, layer: "Silk"}]}), /Top or Bottom/);
  });
  check("a rule set file is read by any name", () => {
    const text = JSON.stringify(WaffleRules.normalize({list: rules(k => SPELLINGS[k][0]).list})), [set] = WaffleRuleSets.importText(text, "Shop.json");
    assert.deepEqual(set.rules.list.find(r => r.id === FREE).excluded, ["Bottom"]); assert.deepEqual(Object.keys(set.rules.list.find(r => r.id === WIDE).layers), ["Top"]);
    // Import rules in the rules editor.
    assert.deepEqual(WaffleRules.fromFile(WaffleRules.validate(JSON.parse(text))).list, set.rules.list);
  });
  check("copper poured before a rule's layer was read by its name is stale once", () => {
    const Q = WaffleDesignQueryRecord, scopes = name => [Q.selector("layer", name), Q.create('object where layer = "' + name + '"'), Q.create("object on layer '" + name + "' and not in net 'none'")];
    // An earlier build knew the keys alone.
    const keysOnly = {key: k => L.name(k) !== k || L.index(k) >= 0 ? k : null, keyed: k => k};
    for (const [name, was] of [["Top Layer", ["pour"]], ["F.Cu", ["pour"]], ["Top", []]]) for (const [n, scope] of scopes(name).entries()) for (const signatureVersion of [5, 4]) {
      const say = [name, n, signatureVersion].join(), p = design(plain, null), d = boardOf(p), defs = defsOf(p);
      d.items = [{id: "t", kind: "track", layer: "Top", net: "A", width: .2, points: [[4, 5], [14, 5]]}, {id: "pour", kind: "polygon", layer: "Top", net: "GND", points: rect(1, 1, 29, 19), connectStyle: "direct", removeDeadCopper: false}];
      p.rules = {...p.rules, list: [WaffleRules.make("clearance", "Wide", {id: WIDE, priority: 1, gap: 1, scope}), ...WaffleRules.migrate(WaffleRules.defaults()).list.map(r => r.type === "clearance" ? {...r, priority: 2} : r)]};
      ready(p);
      withLayers(keysOnly, () => {
        P.apply(d, defs, {project: p, reuse: false});
        Object.assign(d.pcbDrawing, {pourSignatures: P.polygonSignatures(d, defs, {project: p, signatureVersion}), pourSignatureVersion: signatureVersion});
        for (const i of d.items) delete i.copperBasis;
      });
      const q = opened({p}), b = boardOf(q), own = defsOf(q);
      // The gap above the track, where the hole around it ends: the rule asks for 1 mm, the one below it for .2.
      const gap = () => Math.round(10 * (Math.max(...[...WafflePCBPours.contours(b.pcbDrawing.pours[0])[1]].filter((y, k) => k % 2)) - 5.1)) / 10;
      assert.deepEqual(P.stale(b, own, {project: q}), was, say); assert.equal(WafflePCBPours.matchesSignature(b, own, q), !was.length, say); assert.equal(gap(), was.length ? .2 : 1, say);
      P.apply(b, own, {project: q}); assert.equal(gap(), 1, say);
      const again = opened({p: q}); assert.deepEqual(P.stale(boardOf(again), defsOf(again), {project: again}), [], say);
    }
    assert.deepEqual(Q.layerNames({source: 'object where net.name = "on layer \\" F.Cu" and (on layer Top or layer.name != "A b")'}), ["Top", "A b"]);
    assert.deepEqual(Q.toSelector(Q.selector("layer", "F.Cu")), {kind: "layer", value: "Top"}); assert.deepEqual(Q.toSelector(Q.selector("net", "F.Cu")), {kind: "net", value: "F.Cu"});
  });
  check("a generated footprint of an earlier build is not one edited by hand", () => {
    const p = design(plain, null), def = WaffleGenericParts.make({family: "connector", ...WaffleConnectorGen.defaults("cardedge")}, p), G = WaffleGenericDefinitions;
    const edge = def.footprint.shapes.find(s => s.layer === "Mechanical"); edge.layer = "Mechanical 1"; def.generic.digest = G.digestOf(def);
    const sent = copy(def); p.library = [def]; A.validate(p);
    assert.equal(edge === def.footprint.shapes.find(s => s.layer === "Mechanical"), false);
    const state = () => [G.customised(def), G.removable(p, def), WaffleGenericParts.check(p)[0].state];
    assert.deepEqual(state(), [false, true, "current"]);
    for (const from of [{...copy(p), library: [copy(sent)]}, copy(p)]) { // From the file, and from the project that has it open.
      const q = A.validate(design(plain, null)); q.library = []; WaffleProposal.apply(q, WaffleProposal.build(q, {...copy(q), library: from.library}, {allowV1: false}).proposal);
      assert.deepEqual([G.customised(q.library[0]), G.removable(q, q.library[0])], [false, true]);
    }
    def.footprint.shapes[0].width = .3; assert.deepEqual(state(), [true, false, "customised"]);
  });
  check("a filter and a query take the name too", () => {
    const p = A.validate(design(plain)), count = (layer, o = {}) => WaffleCommandsHeadless.run(p, "select", {document_id: "board", layer, ...o}).total;
    assert.ok(count("Multi") > 0); assert.equal(count("Multi-Layer"), count("Multi"));
    const api = WaffleAPI.headless(p, SCRIPT).api;
    assert.equal(api.items.list({layer: "Top Overlay"}).length, api.items.list({layer: "Silk"}).length);
    const found = text => WaffleQuery.run(p, boardOf(p), text, {}).count;
    assert.equal(found('object on layer "Top Layer"'), found('object on layer "Top"'));
    assert.ok(found('object on layer "Top"') > 0);
    // The text of a layer is compared by its key too, in both languages.
    const classic = text => WaffleQuery.run(p, boardOf(p), text, {language: "classic"}).count;
    for (const [run, field, not, quote] of [[found, "object where layer", "!=", '"'], [found, "object where layer.name", "!=", '"'], [classic, "Layer", "<>", "'"]])
      for (const op of ["=", not, "like"]) for (const [key, ...names] of [["Mechanical 2", "Mechanical2"], ["Silk", "Top Overlay"], ["Top", "Top Layer", "F.Cu"]]) {
        const count = name => run(field + " " + op + " " + quote + name + quote);
        assert.ok(count(key) > 0, field + op + key); for (const name of names) assert.equal(count(name), count(key), field + " " + op + " " + name);
      }
  });
  check("the readers of other formats give keys", () => {
    const altium = WaffleAltiumRecords, kicad = WaffleKiCadRecords;
    for (const name of [...Array(32).keys()].map(i => i + 1).concat([33, 34, 35, 36, 37, 38, 55, 56, 73, 74], [...Array(16).keys()].map(i => i + 57), "MECHANICAL1", "MECHANICAL 1", "MECHANICAL26", "TOPLAYER", "MIDLAYER1"))
      assert.equal(L.key(altium.pcbLayerFromAltium(name)), altium.pcbLayerFromAltium(name), "Altium " + name);
    assert.equal(altium.pcbLayerToName("Mechanical"), "MECHANICAL1"); assert.equal(altium.pcbLayerToByte("Mechanical"), 57);
    for (const name of ["F.Cu", "In1.Cu", "B.SilkS", "User.1", "User.9", "Dwgs.User", "F.Fab"]) assert.equal(L.key(kicad.kicadLayerToWaffle(name)), kicad.kicadLayerToWaffle(name), "KiCad " + name);
    for (const name of ["Board.GM1", "Board.GKO", "Board-Edge_Cuts.gbr", "Board.xyz"]) {const l = WaffleGerberParser.classifyLayer(name, null, "gerber").pcbLayer; assert.equal(L.key(l), l, name);}
    const pro = [["DOCTYPE", "PCB", "1.1"], ["LAYER", 11, "OUTLINE", "Board Outline"], ["STRING", "s", 0, 11, 0, 0, "Note", "", 50, 5, 0, 0, 0, 0]].map(r => JSON.stringify(r)).join("\n");
    const [easy] = WaffleImportFormats.readSet([{name: "text.epcb", bytes: new TextEncoder().encode(pro)}]);
    assert.deepEqual(easy.documents[0].items.map(i => [i.kind, i.layer]), [["label", "Mechanical"]]);
    const p = A.validate(design(plain, null)), d = boardOf(p); d.items = [{id: "k", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: rect(3, 3, 6, 6)}];
    const idx = WaffleIDX.baseline(p, d, {date: "2026-01-01T00:00:00"}).text, layer = "<property:Value>Top<", other = idx.replace(layer, "<property:Value>Top Layer<");
    assert.notEqual(other, idx); assert.deepEqual(WaffleIDX.read(other).keepouts.map(k => k.layer), ["Top"]);
    const library = {format: "atrium-library", version: 1, name: "L", defs: [definition(k => SPELLINGS[k][0])]}, [def] = WaffleLibrary.readLibraryFile(JSON.stringify(library)).defs;
    assert.deepEqual(def.footprint.shapes.map(s => s.layer), ["Silk", "Mechanical", "Mechanical 2"]);
    const block = M.block(M.createBlock({format: "waffle-block", version: 2, name: "B", size: [9, 9], items: items(k => SPELLINGS[k][0]), library: []}, A.id()));
    assert.deepEqual(block.items.map(i => i.layer), items(plain).map(i => i.layer));
  });
  check("a footprint made with a middle row keeps it", () => {
    const [, , pad] = definition(k => SPELLINGS[k][0]).footprint.pads, p = A.validate(design(plain));
    const {def} = WaffleLibrary.createFootprint(p, {name: "Stacked", footprint: {name: "Stacked", pads: [pad], shapes: []}});
    assert.deepEqual(Object.keys(def.footprint.pads[0].padStack), ["Top", "Mid", "Bottom"]);
    WaffleAPI.headless(p, SCRIPT).api.transaction("Stack", tx => tx.update("blind", stacked(k => SPELLINGS[k][0], {diameter: .7}, {diameter: .5})));
    assert.deepEqual(Object.keys(boardOf(p).items.find(i => i.id === "blind").padStack), ["Top", "Mid", "Bottom"]);
  });
  check("a pad on a layer another program lacks is left out and told", () => {
    const pad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "No such layer"}, p = design(plain, null);
    boardOf(p).items = [{...pad, id: "free", kind: "pad", x: 5, y: 5}];
    const out = WaffleAltiumExport.exportBoard(p, boardOf(p));
    assert.ok(!/RECORD=Pad/.test(out.content)); assert.ok(out.diagnostics.some(n => /No such layer/.test(n.message ?? n.text ?? n)), JSON.stringify(out.diagnostics));
    const library = WaffleAltiumExport.exportPcbLib({library: [{id: "x", name: "X", prefix: "U", footprint: {name: "X", pads: [pad, {...pad, number: "2", x: 2, layer: "Bottom"}], shapes: []}}]}, {name: "X"});
    assert.ok(library.diagnostics.some(n => /No such layer/.test(n.message ?? n.text ?? n)), JSON.stringify(library.diagnostics));
    // Altium has Mechanical 17, so a pad there is written, as one on Mechanical 2 is.
    boardOf(p).items[0].layer = "Mechanical 17";
    assert.match(WaffleAltiumExport.exportBoard(p, boardOf(p)).content, /RECORD=Pad\|NAME=1\|LAYER=MECHANICAL16\|LAYER_V7=MECHANICAL17\|/);
    const placed = design(plain, null), told = []; placed.library[0].footprint.pads.push({...pad, number: "9", x: 4, layer: "Mechanical 2"});
    boardOf(placed).items = items(plain).filter(i => i.kind === "part");
    WaffleEagleExport.export(placed, {documentId: "board"}, {add: (...row) => told.push(row)});
    assert.deepEqual(told.filter(([kind, status]) => kind === "Footprint pad" && status === "dropped").map(row => row[3]), ["EAGLE surface pads are on the top or bottom copper."]);
  });
  check("artwork on Mechanical 1 prints, and the Gerber files say it is in none", () => {
    const p = design(plain, null), d = boardOf(p), pages = () => ["silk-top", "silk-bottom", "mask-top"].map(id => WafflePrint.build(p, {documents: [d.id], layerSets: [id], footer: false, date: new Date(0)}).pages[0].list.length);
    const empty = pages();
    d.items = [{id: "g", kind: "graphic", layer: "Mechanical", width: .2, points: [[5, 5], [20, 5]]}];
    assert.deepEqual(pages(), empty.map(n => n + 1));
    const inner = WafflePrint.build(p, {documents: [d.id], layerSets: ["inner"], footer: false, date: new Date(0)}).pages.map(page => page.list.length);
    d.items = []; assert.deepEqual(WafflePrint.build(p, {documents: [d.id], layerSets: ["inner"], footer: false, date: new Date(0)}).pages.map(page => page.list.length + 1), inner);
    d.items = [{id: "g", kind: "graphic", layer: "Mechanical", width: .2, points: [[5, 5], [20, 5]]}];
    const told = () => WaffleFabOutputs.build(p, d.id, {}).warnings.filter(w => /in no Gerber file/.test(w));
    assert.equal(told().length, 1); assert.match(told()[0], /Mechanical 1/);
    d.items[0].layer = "Mechanical 2"; assert.deepEqual(told(), []);
  });
  check("the pads of a bottom part are on its side", () => {
    const p = design(plain), d = boardOf(p), api = WaffleAPI.headless(p, SCRIPT).api;
    const pads = api.simulation.channel("C").pads.filter(x => x.ref === "U1");
    assert.deepEqual(pads.map(x => [x.pin, x.layer]), [["1", "Bottom"], ["3", "Multi"]]);
    d.items = [d.items.find(i => i.id === "part"), {id: "joined", kind: "track", layer: "Bottom", net: "C", width: .2, points: [[16.5, 14], [10, 14]]}];
    assert.deepEqual(WaffleAltiumTools.connection(d, defsOf(p), ["part"]).map(i => i.id ?? i), ["joined"]);
  });
}
require("../support/async-suite.cjs")(() => main().then(() => console.log("Layer names passed.")));
