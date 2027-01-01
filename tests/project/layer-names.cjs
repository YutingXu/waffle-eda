"use strict";
// Alternate layer names (Top Layer, F.Cu, Mid-Layer 1, Mechanical 1, ...) normalize to canonical keys
// across every door while preserving stored copper, waivers, release hashes, and on-disk spellings.
const assert = require("node:assert/strict"); const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {loadApp, loadWorkerGroup, clone, encode, decode, openFolder, withGlobals, boardOf, defsOf, rawFile, recordSettings, checkThrows} = require("../support/project-test.cjs");
globalThis.performance ??= {now: () => Date.now()}; require("../support/follow.cjs").page({runs: true}); require("../support/native-cad.cjs"); loadWorkerGroup("polygon-pour");
loadApp("@folder", "@commands", "parts", "spatial", "undo-store", "sch-objects", "wire-edit", "edit-selection",
  "sch-place", "pcb-edit", "zip", "vectorize", "pcb-text-rich", "pcb-text", "bom", "fab-outputs", "connectivity",
  "drc", "waivers", "drc-waivers", "variants", "output-jobs", "release", "atrium-api", "collab-crdt", "library-store",
  "library-panel", "signals", "path-record", "pdf", "sch-appearance", "canvas", "print", "gerber-parse",
  "kicad-records", "altium-records", "altium-export", "altium-library-export", "altium-tools", "query-exchange",
  "query", "net-intent", "impedance", "layer-sets", "saved-views", "rule-sets", "generic-definitions",
  "generic-parts", "connector-gen", "diff", "merge3", "revision-review", "placement", "sexpr", "import-formats",
  "import-easyeda-log", "import-easyeda", "import-easyeda-pro", "import-eagle", "export-eagle", "mcad-xml", "mcad", "mcad-idx");
require("../support/api-calls.cjs"); const F = WaffleFormat2, M = WaffleFormat2Model, A = Waffle, L = WaffleLayers, P = WafflePolygonPour;
const SPELLINGS = {
  Top: ["Top Layer", "top", "F.Cu", "TOPLAYER"], Bottom: ["Bottom Layer", "bottom", "B.Cu", "BOTTOMLAYER"],
  "Inner 1": ["Mid-Layer 1", "inner 1", "In1.Cu", "MIDLAYER1"], "Inner 2": ["Mid-Layer 2", "inner 2", "In2.Cu", "MIDLAYER2"],
  Multi: ["Multi-Layer", "multi", "Multi Layer", "MULTILAYER"], Silk: ["Top Overlay", "silk", "Top silk", "TOPOVERLAY"],
  "Bottom silk": ["Bottom Overlay", "bottom silk", "Bottom silkscreen", "BOTTOMOVERLAY"],
  "Top mask": ["Top Solder", "top mask", "Top Solder Mask", "TOPSOLDER"], "Top paste": ["Top Paste", "top paste", "TopPaste", "TOPPASTE"],
  Keepout: ["Keep-Out Layer", "keepout", "Keep-out", "KEEPOUT"],
  Mechanical: ["Mechanical 1", "mechanical", "Mechanical1", "MECHANICAL1"], "Mechanical 2": ["Mechanical2", "mechanical 2", "MECHANICAL 2", "MECHANICAL2"]
};
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const stacked = (name, outer, mid) => ({stackMode: "tmb", padStack: {[name("Top")]: outer, Mid: mid, [name("Bottom")]: outer}});
const body = (name, layer) => ({type: "extruded", modelType: "0", layer: name(layer), side: "Top", ownerSide: "Top",
  sourceRecord: "", identifier: "", modelId: "", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 1, rotation: [0, 0, 0], rings: [rect(-1, -1, 1, 1)]});
const definition = name => ({id: "def", name: "Tile", prefix: "U", footprint: {name: "Tile",
  pads: [{number: "1", x: -1.5, y: 0, w: 1, h: 1, shape: "rect"}, {number: "2", x: 1.5, y: 0, w: 1, h: 1, shape: "rect", layer: name("Top")},
    {number: "3", x: 0, y: 1.5, w: 1.6, h: 1.6, drill: .8, plated: true, shape: "round", layer: name("Multi"), ...stacked(name, {w: 1.6, h: 1.6}, {w: 1.2, h: 1.2})}],
  shapes: [{kind: "path", layer: name("Silk"), width: .15, points: [[-2, -1], [2, -1]]}, {kind: "path", layer: name("Mechanical"), width: .1, points: [[-2, 1], [2, 1]]},
    {kind: "path", layer: name("Mechanical 2"), width: .1, points: [[-2, 1.2], [2, 1.2]]}], bodyModelVersion: 1, bodies3d: [body(name, "Mechanical"), body(name, "Mechanical 2")]}});
const items = name => {
  const at = (id, kind, layer, o) => ({id, kind, ...(layer && {layer: name(layer)}), ...o});
  return [at("pour", "polygon", "Top", {net: "GND", points: rect(1, 1, 29, 19), clearance: .2, connectStyle: "direct", removeDeadCopper: false}),
    at("cutout", "polygon", "Multi", {net: "", cutout: true, points: rect(22, 12, 26, 16)}),
    at("a", "track", "Top", {net: "A", width: .2, points: [[4, 4], [14, 4]]}), at("b", "track", "Top", {net: "B", width: .2, points: [[9, 2], [9, 6]]}),
    at("inner", "track", "Inner 1", {net: "A", width: .2, points: [[14, 4], [20, 4]]}),
    at("blind", "via", null, {net: "A", x: 14, y: 4, diameter: .6, drill: .3, fromLayer: name("Top"), toLayer: name("Inner 1")}),
    at("stacked", "via", null, {net: "B", x: 9, y: 6, diameter: .7, drill: .3, ...stacked(name, {diameter: .7}, {diameter: .5})}),
    at("through", "pad", "Multi", {net: "A", x: 20, y: 4, w: 2, h: 2, drill: .8, plated: true, shape: "round", number: "1"}),
    at("smd", "pad", "Top", {net: "A", x: 4, y: 4, w: 1.2, h: 1.2, shape: "rect", number: "2"}),
    at("keepout", "graphic", "Keepout", {keepout: true, fill: true, closed: true, width: 0, points: rect(12, 9, 16, 12)}),
    at("through-keepout", "track", "Bottom", {net: "C", width: .2, points: [[10, 10], [18, 10]]}), at("legend", "label", "Silk", {text: "TEST", x: 4, y: 4, size: 1.2, width: .15}),
    at("mask", "graphic", "Top mask", {width: .2, fill: true, closed: true, points: rect(2, 14, 4, 16)}),
    at("paste", "graphic", "Top paste", {width: .2, fill: true, closed: true, points: rect(5, 14, 7, 16)}), at("fab", "graphic", "Mechanical 2", {width: .2, points: [[2, 18], [8, 18]]}),
    at("part", "part", "Bottom", {def: "def", ref: "U1", value: "Tile", x: 18, y: 14, angle: 0, showRef: false, pinNets: {1: "C", 2: "A", 3: "C"}, bodies3d: [body(name, "Mechanical")]})];
};
const [WIDE, FREE] = ["a", "b"].map(end => "00000000-0000-7000-8000-00000000000" + end);
const rules = name => {
  const list = WaffleRules.migrate(WaffleRules.defaults()).list.filter(r => !["width", "routingLayers"].includes(r.type));
  list.push(WaffleRules.make("width", "Wide", {id: WIDE, priority: 1, min: .1, layers: {[name("Top")]: {widthMin: .3}}}),
    WaffleRules.make("routingLayers", "Kept free", {id: FREE, priority: 1, excluded: [name("Bottom")]}));
  return {format: "atrium-rules", version: 3, units: "mm", list};
};
function design(name, itemName = name) {
  const p = A.project("Layers", [definition(name)]), d = boardOf(p);
  p.id = "project"; p.documents = [d]; d.id = "board"; d.name = "Board"; d.outline = rect(0, 0, 30, 20); d.bodyModelVersion = 1; d.bodies3d = [body(name, "Mechanical")];
  d.stackup = {version: 1, layers: WaffleStackup.preset("4").layers.map(l => l.key ? {...l, key: name(l.key)} : l), drillPairs: [{from: name("Top"), to: name("Inner 1")}],
    backdrillPairs: [{side: "bottom", toLayer: name("Inner 1"), stubMax: .15}, {side: "top", stopLayer: name("Inner 2")}, {from: name("Bottom"), to: name("Inner 2")}],
    impedanceProfiles: [{id: "p50", name: "50R", type: "single", target: 50, tolerance: 10, layers: {[name("Top")]: {enabled: true, reference: [null, name("Inner 1")], width: .35, etch: 0}}}]};
  d.timing = {viaDelays: {pairs: {[name("Top") + "|" + name("Inner 1")]: 7}}};
  for (const [owner, id] of [[d, "own"], [p, "shared"]])
    owner.viaTemplates = {version: 1, list: [{id, name: id, diameter: .6, drill: .3, fromLayer: name("Top"), toLayer: name("Inner 1"), ...stacked(name, {diameter: .6}, {diameter: .5})}]};
  p.rules = rules(name); p.ruleSets = {version: 1, sets: [{name: "Shop", rules: WaffleRules.normalize({list: p.rules.list})}]}; if (itemName) d.items = items(itemName); return p;
}
const plain = k => k, ready = p => (WaffleSignals.attach(p), p), SCRIPT = {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}};
const withLayers = (changed, fn) => withGlobals({WaffleLayers: {...L, ...changed}}, fn); const named = bytes => decode(bytes).split("Mechanical 1").length - 1;
const filesOf = p => M.fromEditor(p, {entryDocument: "board"}).files.map(m => [m.path, F.serialize(m.file)]);
const opened = old => ready(A.validate(clone(old.p))), openAt = w => { const p = opened(earlier(w)); return [p, boardOf(p), defsOf(p)]; };
const staleOf = (p, d = boardOf(p), defs = defsOf(p)) => P.stale(d, defs, {project: p});
const move = (d, y) => { const n = d.items.findIndex(i => i.id === "a"); d.items[n] = {...d.items[n], points: [[4, 4], [14, y]]}; };
const passes = fn => { let n = 0; withLayers({asWritten: (...a) => (n++, L.asWritten(...a))}, fn); return n; };
const applyProp = (q, after, from = q) => WaffleProposal.apply(q, WaffleProposal.build(from, after, {allowV1: false}).proposal);
const runCmd = (p, cmd, args) => WaffleCommandsHeadless.run(p, cmd, args);
const runLiveSteps = (d, defs, p) => {
  const s = P._internal.liveWorkerSteps(d, defs, {project: p, known: [], failed: {}, mirrorSignatures: new WeakMap(), boardText: {}});
  let r = s.next(); while (!r.done) r = s.next(); return r.value;
};
function outcome(p) {
  ready(p); const d = boardOf(p), defs = defsOf(p); P.apply(d, defs, {project: p, reuse: false}); const place = new Map(d.items.map((i, n) => [i.id, "#" + n]));
  const norm = v => { let s = JSON.stringify(v); for (const [id, n] of place) s = s.replaceAll(JSON.stringify(id), JSON.stringify(n)); return JSON.parse(s); };
  const conn = WaffleConnectivity.inspect(d, defs, undefined, {project: p}), out = WaffleFabOutputs.build(p, d.id, {date: new Date(2026, 0, 1)});
  const pcbLib = new TextDecoder("latin1").decode(WaffleAltiumExport.exportPcbLib(p, {name: "Tile"}).bytes);
  return {
    files: Object.fromEntries(out.files.filter(f => typeof f.content === "string").map(f => [f.name, f.content.replaceAll(/TO\.C?[^*]*\*|TF\.(?:MD5|ProjectId)[^*]*\*/g, "")])),
    warnings: out.warnings ?? out.notes ?? null, drc: norm(WaffleRules.drc(d, defs, WaffleRules.effective(d, p), {project: p, limit: 1000, connections: () => conn}).violations
      .map(v => [v.type, v.actual ?? null, v.id, v.otherId ?? ""])).map(([t, a, ...ids]) => [t, a, ...ids.sort()].join()).sort(),
    nets: norm([conn.airwires?.length ?? null, conn.shorts?.length ?? null, conn.islands?.length ?? null]), pours: staleOf(p, d, defs).length,
    bodies: [...WaffleAltiumExport.exportBoard(p, d).content.matchAll(/RECORD=ComponentBody[^\r\n]*?\|LAYER=([^|]*)/g)].map(m => m[1]),
    libraryBodies: [...pcbLib.matchAll(/V7_LAYER=([^|\0]*)\|[^\0]{0,200}?ARCRESOLUTION/g)].map(m => m[1]),
    profiles: WaffleStackup.impedanceProfiles(d, defs), backdrills: WaffleStackup.backdrillPairs(d, defs), delays: d.timing.viaDelays.pairs,
    templates: ["own", "shared"].map(id => WaffleViaStack.applyTemplate({id: "v", kind: "via"}, WaffleViaStack.find(d, id, p))),
    sets: p.ruleSets.sets.map(set => set.rules.list.map(r => [r.type, r.layers, r.excluded]))
  };
}
function renamed(p, name) {
  const next = clone(p), from = design(name); next.library = from.library; for (const k of ["bodies3d", "stackup", "items", "viaTemplates"]) boardOf(next)[k] = from.documents[0][k];
  for (const k of ["rules", "ruleSets", "viaTemplates"]) next[k] = from[k]; return next;
}
function readFiles(files, manifest) {
  const {project, members} = M.manifest(M.parse(manifest)); for (const m of members) if (m.kind === "library") project.library.push(M.library(M.parse(files.get(m.path))));
  else project.documents.push(M.document(M.parse(files.get(m.path)), {name: m.name})); return project;
}
const DOORS = {
  "an older project": name => A.validate(design(name)),
  "a file": name => { const m = M.fromEditor(design(name), {entryDocument: "board"}); return readFiles(new Map(m.files.map(f => [f.path, F.serialize(f.file)])), F.serialize(m.manifest)); },
  "a proposal": name => { const p = A.validate(design(plain, null)); applyProp(p, renamed(p, name)); return p; }, "a collaborator": name => {
    const p = A.validate(design(plain, null)), one = WaffleCollabCRDT.create({replica: "one", project: p}), two = WaffleCollabCRDT.create({replica: "two", project: clone(p)});
    two.receive(one.commit(renamed(p, name))); return two.project();
  }, add_items: name => { const p = A.validate(design(plain, null)); runCmd(p, "add_items", {document_id: "board", items: items(name).map(({id, ...it}) => it)}); return p; },
  "a script": name => {
    const copper = i => i.kind === "polygon", p = design(plain, null); boardOf(p).items = items(plain).filter(copper); const h = WaffleAPI.headless(A.validate(p), SCRIPT);
    h.api.transaction("Add", tx => items(name).filter(i => !copper(i)).forEach(({id, ...it}) => tx.add(it, {doc: "board"}))); return h.project;
  }
};
function earlier(width = .1) {
  const p = ready(design(k => k === "Mechanical" ? "Mechanical 1" : k)), d = boardOf(p), defs = defsOf(p);
  d.items.push({id: "note", kind: "graphic", layer: "Mechanical 1", width, points: [[6, 6], [9, 6]]});
  d.layerNames = {"Mechanical 1": "Board Shape"}; p.rules = rules(k => k === "Top" ? "Top Layer" : k); P.apply(d, defs, {project: p, reuse: false});
  WaffleDRCWaivers.add(d, {type: "silkToMask", id: "note", otherId: "legend", title: "Legend"}, {note: "Agreed.", holds: "until-changed"});
  return {p, d, defs, hash: WaffleRelease.designHash(p), rulesHash: WaffleRelease.rulesHash(p, d)};
}
function folder(old) {
  const files = new Map(filesOf(old.p)), read = () => readFiles(files, files.get("Layers.waffle")); const ren = row => L.withLayers(row, k => k === "Mechanical" ? "Mechanical 1" : k);
  const sigs = p => { ready(p); const d = boardOf(p), defs = defsOf(p); return [P.polygonSignatures(d, defs, {project: p}).pour, WafflePCBPours.signature(d, defs, p)]; };
  const names = read(), d = boardOf(names), [def] = names.library, now = sigs(read());
  const wide = names.rules.list.find(r => r.id === WIDE); wide.layers = {"Top Layer": wide.layers.Top}; delete names.layerSpellings;
  d.items = d.items.map(ren); def.footprint.shapes = def.footprint.shapes.map(ren); delete d.layerSpellings; delete def.layerSpellings; let board = decode(files.get("Board.wpcb"));
  for (const [n, then] of sigs(names).entries()) { assert.ok(now[n] !== then && board.includes(now[n])); board = board.replaceAll(now[n], then); }
  return files.set("Board.wpcb", encode(board));
}
async function main() {
  // 1. All 6 doors x 4 spelling rounds produce identical Gerbers, DRC, connectivity, bodies, stackup & rules
  const wanted = outcome(design(plain)); for (const type of ["width", "routingLayers"]) assert.ok(wanted.drc.some(v => v.startsWith(type + ",")));
  assert.deepEqual([wanted.profiles[0].layers.Top.width, wanted.bodies, wanted.libraryBodies, wanted.backdrills.filter(b => b.defined).map(b => [b.side, b.toLayer])],
    [.35, ["MECHANICAL1", "MECHANICAL1"], ["MECHANICAL1", "MECHANICAL2"], [["top", "Inner 2"], ["bottom", "Inner 1"], ["bottom", "Inner 2"]]]);
  assert.ok(wanted.drc.length > 3 && Object.keys(wanted.files).length > 8);
  for (const [door, open] of Object.entries(DOORS)) {
    const keys = outcome(open(plain)); assert.deepEqual(keys.drc, wanted.drc, door);
    for (let round = 0; round < 4; round++) {
      const got = outcome(open(k => SPELLINGS[k]?.[round] ?? k)); for (const part of Object.keys(keys)) assert.deepEqual(got[part], keys[part], door + " r" + round + " " + part);
    }
  }

  // 2. Folder round-trip preserves spellings, copper, waivers & release hashes
  const old = earlier(), files = folder(old), store = WaffleBrowserProject.create("Layers.waffle", files); assert.deepEqual([...files.values()].map(named), [0, 4, 2]);
  const reopen = async () => {
    const open = await openFolder(store); await open.ensureDocument("board", {purpose: "test"});
    ready(A.validate(open.project)); return {open, project: open.project, d: open.loadedDocument("board"), defs: defsOf(open.project)};
  };
  const held = ({project, d, defs}, msg) => assert.deepEqual([staleOf(project, d, defs), P.inspectCopper(d, defs, {project}).state, WafflePCBPours.matchesSignature(d, defs, project),
      WaffleDRCWaivers.list(d).map(w => w.current), [...WaffleWaivers.match(project, [], {}).states.values()]], [[], "current", true, [true], ["unused"]], msg);
  let at = await reopen(); const inFile = () => named(rawFile(store, "Board.wpcb").bytes);
  {
    const {d, open} = at, [def] = open.project.library;
    assert.deepEqual([d.items.find(i => i.id === "note").layer, d.layerNames, def.footprint.shapes[1].layer,
      [def.footprint, d.items.find(i => i.id === "part"), d].map(o => o.bodies3d[0].layer),
      open.project.rules.list.find(r => r.id === WIDE).layers, open.dirty, (await open.save({all: true})).clean],
      ["Mechanical", {Mechanical: "Board Shape"}, "Mechanical", ["Mechanical", "Mechanical", "Mechanical"], {Top: {widthMin: .3}}, false, true]);
    // A draft whose rule with a name is gone is the file that has no such rule.
    const all = M.parse(rawFile(store, "Layers.waffle").bytes), draft = clone(M.manifest(all).project), row = all.records().find(r => r.kind === "rule" && r.value.id === FREE);
    assert.equal(M.sameManifest(all, draft), true); draft.rules.list = draft.rules.list.filter(r => r.id !== FREE); assert.ok(draft.layerSpellings);
    assert.deepEqual([M.sameManifest(F.edit(all, {remove: [row.id]}), draft), M.sameManifest(all, draft)], [true, false]); held(at, "opened");
    assert.deepEqual([WaffleRelease.designHash(opened(old)), WaffleRelease.rulesHash(opened(old), boardOf(old.p))], [old.hash, old.rulesHash]);
    const note = d.items.find(i => i.id === "note"), w0 = note.width; note.width = .3;
    assert.deepEqual([WaffleDRCWaivers.list(d).map(w => w.current), [...WaffleWaivers.match(at.project, [], {}).states.values()]], [[false], ["stale"]]); note.width = w0;
    const edit = async ch => {
      const n = at.d.items.findIndex(i => i.id === "note"); at.d.items[n] = {...at.d.items[n], ...ch};
      at.open.record([{id: "board", kind: "pcb", put: [JSON.stringify(at.d.items[n])]}]); await at.open.save({all: true});
    };
    await edit({layer: "Mechanical 2"}); assert.equal(inFile(), 3); await edit({layer: "Mechanical"}); const hash = WaffleRelease.designHash(at.project);
    at = await reopen(); held(at, "moved back"); assert.deepEqual([WaffleRelease.designHash(at.project), inFile()], [hash, 4]);
    const {items: _its, ...settings} = at.d; at.d.grid = settings.grid = .4; at.open.record([{id: "board", kind: "pcb", settings}]);
    const after = WaffleRelease.designHash(at.project); await at.open.save({all: true}); at = await reopen(); held(at, "board settings");
    assert.deepEqual([at.d.grid, WaffleRelease.designHash(at.project), inFile(), filesOf(at.project).map(([, b]) => named(b))], [.4, after, 4, [0, 4, 2]]);
    assert.match(decode(filesOf(at.project)[0][1]), /"Top Layer"/);
    const rows = () => decode(rawFile(store, "Layers.waffle").bytes).split("Top Layer").length - 1, before = rows(); assert.equal(before, 1);
    at.project.description = "Edited"; recordSettings(at.open); await at.open.save({all: true}); at = await reopen(); held(at, "project settings");
    assert.deepEqual([at.project.description, rows(), decode(rawFile(store, "Layers.waffle").bytes).includes("layerSpellings")], ["Edited", before, false]);
  }

  // 3. Copper signing caching, query unavailability, refill worker, v4/v5 signatures, outputCopper, imported copper
  {
    const [p, d, defs] = openAt(.12), tr = d.items.find(i => i.id === "a"), pts = tr.points; const state = () => [staleOf(p, d, defs).length, WafflePCBPours.matchesSignature(d, defs, p)];
    tr.points = [[4, 4], [14, 8]]; assert.deepEqual(state(), [1, false]); tr.points = pts; assert.deepEqual(state(), [0, true]);
  }
  {
    const o = earlier(.16); o.p.rules.list.find(r => r.type === "clearance").scope = {languageVersion: 1, source: 'net where net.name = "GND"'};
    P.apply(boardOf(o.p), defsOf(o.p), {project: o.p, reuse: false}); const p = opened(o), d = boardOf(p), defs = defsOf(p);
    withGlobals({WaffleDesignQuery: undefined}, () => assert.deepEqual(P.polygonSignatures(d, defs, {project: p}), {pour: null}));
    d.items.push({id: "far", kind: "graphic", layer: "Mechanical", width: .1, points: [[90, 90], [92, 90]]}); assert.deepEqual(staleOf(p, d, defs), []);
    d.pcbDrawing.pourSignatures = P.polygonSignatures(d, defs, {project: p, signatureVersion: 4}); d.pcbDrawing.pourSignatureVersion = 4; for (const i of d.items) delete i.copperBasis;
    withGlobals({WaffleDesignQuery: undefined}, () => { assert.deepEqual(P.polygonSignatures(d, defs, {project: p}), {pour: null}); staleOf(p, d, defs); });
    d.items.push({id: "farther", kind: "graphic", layer: "Mechanical", width: .1, points: [[95, 90], [97, 90]]}); assert.deepEqual(staleOf(p, d, defs), []);
  }
  {
    const open = await openFolder(WaffleBrowserProject.create("Layers.waffle", folder(earlier(.14)))); await open.ensureDocument("board", {purpose: "test"});
    const p = ready(open.project), d = open.loadedDocument("board"), defs = defsOf(p), tr = d.items.find(i => i.id === "a"), pts = tr.points;
    tr.points = [[4, 4], [14, 8]]; assert.deepEqual(staleOf(p, d, defs), ["pour"]); tr.points = pts; assert.deepEqual(staleOf(p, d, defs), []);
  }
  { const [p, d, defs] = openAt(.18), v = runLiveSteps(d, defs, p); assert.deepEqual([v.ids, v.all], [[], []]); }
  {
    const o = earlier(.2), v4 = P.polygonSignatures(o.d, o.defs, {project: o.p, signatureVersion: 4});
    o.d.pcbDrawing.pourSignatures = {pour: v4.pour}; o.d.pcbDrawing.pourSignatureVersion = 4; for (const i of o.d.items) delete i.copperBasis;
    const p = opened(o), d = boardOf(p), defs = defsOf(p); assert.deepEqual([staleOf(p, d, defs), P.inspectCopper(d, defs, {project: p}).state], [[], "current"]);
    move(d, 5); assert.deepEqual(staleOf(p, d, defs), ["pour"]);
  }
  {
    const o = earlier(.22), inputs = P.polygonSignatures(o.d, o.defs, {project: o.p, signatureVersion: 5}).pour;
    const row = o.d.items.find(i => i.id === "pour"); row.copperBasis = {...row.copperBasis, inputs}; delete o.d.pcbDrawing.pourSignatures; delete o.d.pcbDrawing.pourSignatureVersion;
    const p = opened(o), d = boardOf(p), defs = defsOf(p);
    assert.equal(passes(() => assert.deepEqual(staleOf(p, d, defs), [])), 1); move(d, 5); assert.deepEqual(staleOf(p, d, defs), ["pour"]);
  }
  {
    const edits = (d, look) => { for (let k = 0; k < 4; k++) { move(d, 5 + k / 4); look(k); } };
    for (const worker of [false, true]) {
      const [p, d, defs] = openAt(worker ? .22 : .24), opts = {project: p}; P.apply(d, defs, {...opts, reuse: false});
      assert.equal(passes(() => edits(d, () => {
        if (!worker) { assert.deepEqual(staleOf(p, d, defs), ["pour"]); P.apply(d, defs, opts); return; }
        const v = runLiveSteps(d, defs, p); assert.deepEqual(v.ids, ["pour"]); d.pcbDrawing = v.drawing; d.sourcePourSignature = v.stamp;
      })), 0);
    }
    for (const stale of [false, true]) {
      const [p, d, defs] = openAt(stale ? .26 : .28), row = d.items.find(i => i.id === "a"); const look = () => { staleOf(p, d, defs); WafflePCBPours.matchesSignature(d, defs, p); };
      if (stale) move(d, 9); assert.deepEqual([passes(look), passes(() => edits(d, look))], [2, 0]); d.items[d.items.findIndex(i => i.id === "a")] = clone(row);
      assert.deepEqual([staleOf(p, d, defs), WafflePCBPours.matchesSignature(d, defs, p)], [[], true]);
    }
    const [p3] = openAt(.3), width = id => { const m = clone(p3), d = boardOf(m); d.items.find(i => i.id === id).width += .1; return P.outputCopper(d, defsOf(m), {project: m}).filled; };
    assert.deepEqual([width("a"), passes(() => assert.deepEqual(width("inner"), [])), passes(() => assert.deepEqual(width("inner"), []))], [["pour"], 1, 0]);
  }
  {
    const [p, d, defs] = openAt(.31), opts = {project: p}, U = WaffleUndoStore, J = WaffleJournal, mode = P.live.mode(); let rev = 1;
    const host = {project: () => p, doc: () => d, defs: () => defs, revision: () => rev, derive: fn => fn()};
    const width = (id, v) => {
      const b = U.mark(p), n = d.items.findIndex(i => i.id === id), it = d.items[n] = {...d.items[n], width: v};
      J.touch(p, [{doc: d, items: [it]}]); U.checkpoint([], [], b, "Edit"); J.sync(p); rev++;
    };
    const stale = () => P.inspectCopper(d, defs, opts).stale; U.reset(); U.mark(p); P.live.setMode("manual"); WaffleFollowHost.attach(host); P.live.attach(host);
    try {
      withGlobals({WaffleNavHost: host}, () => {
        const own = d.items.find(i => i.id === "a").width;
        width("a", own + .1); assert.deepEqual(stale(), ["pour"]); width("inner", .3); width("a", own); assert.deepEqual(stale(), ["pour"]);
        const {state, pending} = P.outputCopper(d, defs, {...opts, solve: false}); assert.deepEqual([state, pending, stale()], ["current", [], []]);
      });
    } finally { P.live.reset(); P.live.setMode(mode); U.reset(); }
  }
  {
    const [p, d, defs] = openAt(.14), sign = WafflePCBPours.signatureSteps; let signed = 0; WafflePCBPours.signatureSteps = (...a) => (signed++, sign(...a));
    try { assert.ok(WafflePCBPours.matchesSignature(d, defs, p)); assert.equal(signed, 2); assert.ok(WafflePCBPours.matchesSignature(d, defs, p)); assert.equal(signed, 3); }
    finally { WafflePCBPours.signatureSteps = sign; }
  }
  const withArtwork = w => {
    const was = earlier(w), {pcbDrawing: dr} = was.d, [reg] = dr.pours; reg.source = "altium"; dr.pours.push({...clone(reg), polygon: undefined, layer: "Bottom", net: "FREE"});
    dr.importedPourSignature = WafflePCBPours.artworkSignature(was.d, was.defs, was.p); return was;
  };
  for (const [moved, off] of [[false, .3123456789], [true, .3223456789]]) {
    const p = opened(withArtwork(off)), d = boardOf(p); if (moved) move(d, 9); P.apply(d, defsOf(p), {project: p, reuse: false});
    const fresh = q => P.outputCopper(boardOf(q), defsOf(q), {project: q}).imported.fresh; const files = new Map(filesOf(p)), back = ready(readFiles(files, files.get("Layers.waffle")));
    assert.ok(fresh(p) === !moved && boardOf(back).items.find(i => i.id === "note").width !== d.items.find(i => i.id === "note").width && fresh(back) === !moved);
  }
  {
    const p = opened(withArtwork(.16)), d = boardOf(p), defs = defsOf(p);
    const cur = () => {
      const {state, imported, stale} = P.inspectCopper(d, defs, {project: p}); assert.deepEqual([state, imported.fresh, stale], ["current", true, []]);
      assert.ok(WafflePCBPours.matchesSignature(d, defs, p) && WafflePCBPours.heldArtwork(d.pcbDrawing.importedPourSignature, d, defs, p));
    };
    cur();
    P.adoptRuleTransition(d, defs, {project: p}, () => {
      const rls = WaffleRules.migrate(WaffleRules.defaults()); for (const r of rls.list) if (r.type === "clearance") r.gap = .4;
      p.rules = rls; d.items[0] = {...d.items[0], clearance: .35};
    });
    cur();
  }

  // 4. Layer sets, saved views, proposals, diff/merge3/placement, unknown layers, rule sets, query scopes, generic footprints, importers/exporters, print & bottom pads
  {
    const p = opened(old), d = boardOf(p), defs = defsOf(p); d.layerSets = [{name: "Fab", shown: ["Top Layer", "Mechanical 1", "Mechanical"]}];
    p.savedViews = [WaffleSavedViews.capture(p, {name: "View", documentId: d.id, camera: {center: [0, 0], scale: 1, referenceScale: 1, rotationRadians: 0, flipped: false},
      viewport: {pixelWidth: 80, pixelHeight: 60}, layers: {hidden: ["Mechanical 1"], active: "Bottom Layer", mode: "all"}})];
    const {hidden, active, mode} = WaffleSavedViews.resolve(p, p.savedViews[0].id).layers;
    assert.deepEqual([WaffleLayerSets.shown(d, defs, "custom:Fab"), hidden, active, mode], [["Top", "Mechanical"], ["Mechanical"], "Bottom", "all"]);
    const next = clone(old.p); boardOf(next).layerNames["Mechanical 1"] = "Edge"; applyProp(p, next, old.p); assert.deepEqual(d.layerNames, {Mechanical: "Edge"});
    const p2 = opened(old), n2 = clone(old.p); n2.library = []; boardOf(n2).items = boardOf(n2).items.filter(i => i.kind !== "part");
    boardOf(n2).items.find(i => i.id === "blind").padStack = {"Top Layer": {diameter: .7}};
    const stack = clone(n2); stack.documents[0].items.find(i => i.id === "blind").padStack["Top Layer"].diameter = .8; applyProp(p2, n2, old.p); assert.deepEqual(p2.library, []);
    applyProp(p2, stack, n2); assert.deepEqual(boardOf(p2).items.find(i => i.id === "blind").padStack, {Top: {diameter: .8}});
    const from = earlier(.3), p3 = opened({p: {...from.p, library: [], documents: [{...design(plain, null).documents[0], id: "other"}]}});
    for (const after of [from.p, opened(from)]) {
      const q = clone(p3); applyProp(q, {...clone(q), library: after.library, documents: [...clone(q.documents), after.documents[0]]});
      ready(A.validate(q)); held({project: q, d: q.documents[1], defs: defsOf(q)}, "added");
    }
    const p4 = opened(old); delete boardOf(p4).drcWaivers;
    const having = names => { const q = clone(p4); for (const o of [boardOf(q), q.library[0]]) { delete o.layerSpellings; if (names) o.layerSpellings = names; } return q; };
    const keys = having(), other = having({"Mechanical 1": ["note"]}), rulesInKeys = clone(p4); delete rulesInKeys.layerSpellings;
    assert.ok(WaffleDiff.compare(p4, keys).summary.identical && p4.layerSpellings);
    assert.deepEqual([WaffleProposal.diff(p4, rulesInKeys), WaffleRevisionReview.compare(keys, p4).rows, WaffleMerge3.merge(keys, p4, other).conflicts,
      WafflePlacement.matchingDefinition(keys.library, p4.library[0]), A.definitionGeometry(p4.library[0])], [[], [], [], keys.library[0], keys.library[0]]);
  }
  {
    const p = design(plain); boardOf(p).items.find(i => i.id === "a").layer = "Nonsense"; const [note, ...more] = L.unknownNotes(A.validate(p));
    assert.match(note, /Board.*"Nonsense" \(1\)/); assert.deepEqual([more, boardOf(p).items.find(i => i.id === "a").layer], [[], "Nonsense"]);
    assert.ok(WaffleFabOutputs.build(p, "board", {}).warnings.some(w => /Nonsense/.test(w)));
    for (const [layer, said] of [["Nonsense", /Objects on Nonsense are in no Gerber file/], ["Inner 5", /missing from the layer stack \(Inner 5\)/]])
      for (const item of [{kind: "pad", x: 5, y: 5, w: 1, h: 1, shape: "rect", number: "1"}, {kind: "graphic", width: .2, points: [[5, 5], [9, 5]]}]) {
        const q = design(plain, null); boardOf(q).items = [{id: "x", layer, ...item}];
        const notes = WaffleFabOutputs.build(q, "board", {}).warnings.filter(w => /Nonsense|Inner 5|Mid-Layer 5/.test(w)); assert.equal(notes.length, 1); assert.match(notes[0], said);
      }
    const tr = {kind: "track", net: "A", width: .2, points: [[1, 1], [2, 1]], layer: "Bogus"}, next = clone(p); boardOf(next).items.push({...tr, id: "bogus"});
    checkThrows([[() => runCmd(p, "add_items", {document_id: "board", items: [tr]}), /"Bogus" is no layer of Board/],
      [() => WaffleAPI.headless(p, SCRIPT).api.transaction("Add", tx => tx.add(tr)), /"Bogus" is not a layer/],
      [() => WaffleAPI.headless(p, SCRIPT).api.transaction("Add", tx => tx.add({kind: "part", def: "def", x: 5, y: 5, layer: "Silk"})), /Top or Bottom/],
      [() => applyProp(p, next), /Bogus/], [() => runCmd(p, "add_items", {document_id: "board", items: [{kind: "part", def: "def", x: 5, y: 5, layer: "Silk"}]}), /Top or Bottom/]]);
    const txt = JSON.stringify(WaffleRules.normalize({list: rules(k => SPELLINGS[k][0]).list})), [set] = WaffleRuleSets.importText(txt, "Shop.json");
    assert.deepEqual([set.rules.list.find(r => r.id === FREE).excluded, Object.keys(set.rules.list.find(r => r.id === WIDE).layers),
      WaffleRules.fromFile(WaffleRules.validate(JSON.parse(txt))).list], [["Bottom"], ["Top"], set.rules.list]);
  }
  {
    const Q = WaffleDesignQueryRecord;
    const scopes = name => [Q.selector("layer", name), Q.create('object where layer = "' + name + '"'), Q.create("object on layer '" + name + "' and not in net 'none'")];
    const keysOnly = {key: k => L.name(k) !== k || L.index(k) >= 0 ? k : null, keyed: k => k};
    for (const [name, was] of [["Top Layer", ["pour"]], ["F.Cu", ["pour"]], ["Top", []]]) for (const [n, scope] of scopes(name).entries()) for (const sv of [5, 4]) {
      const p = design(plain, null), d = boardOf(p), defs = defsOf(p);
      d.items = [{id: "t", kind: "track", layer: "Top", net: "A", width: .2, points: [[4, 5], [14, 5]]},
        {id: "pour", kind: "polygon", layer: "Top", net: "GND", points: rect(1, 1, 29, 19), connectStyle: "direct", removeDeadCopper: false}];
      p.rules = {...p.rules, list: [WaffleRules.make("clearance", "Wide", {id: WIDE, priority: 1, gap: 1, scope}),
        ...WaffleRules.migrate(WaffleRules.defaults()).list.map(r => r.type === "clearance" ? {...r, priority: 2} : r)]};
      ready(p);
      withLayers(keysOnly, () => {
        P.apply(d, defs, {project: p, reuse: false});
        Object.assign(d.pcbDrawing, {pourSignatures: P.polygonSignatures(d, defs, {project: p, signatureVersion: sv}), pourSignatureVersion: sv});
        for (const i of d.items) delete i.copperBasis;
      });
      const q = opened({p}), b = boardOf(q), own = defsOf(q);
      const gap = () => Math.round(10 * (Math.max(...[...WafflePCBPours.contours(b.pcbDrawing.pours[0])[1]].filter((_, k) => k % 2)) - 5.1)) / 10;
      assert.deepEqual([staleOf(q, b, own), WafflePCBPours.matchesSignature(b, own, q), gap()], [was, !was.length, was.length ? .2 : 1], [name, n, sv].join());
      P.apply(b, own, {project: q}); assert.equal(gap(), 1); assert.deepEqual(staleOf(opened({p: q})), []);
    }
    assert.deepEqual([Q.layerNames({source: 'object where net.name = "on layer \\" F.Cu" and (on layer Top or layer.name != "A b")'}),
      Q.toSelector(Q.selector("layer", "F.Cu")), Q.toSelector(Q.selector("net", "F.Cu"))], [["Top", "A b"], {kind: "layer", value: "Top"}, {kind: "net", value: "F.Cu"}]);
  }
  {
    const p = design(plain, null), def = WaffleGenericParts.make({family: "connector", ...WaffleConnectorGen.defaults("cardedge")}, p), G = WaffleGenericDefinitions;
    const edge = def.footprint.shapes.find(s => s.layer === "Mechanical"); edge.layer = "Mechanical 1"; def.generic.digest = G.digestOf(def);
    const sent = clone(def); p.library = [def]; A.validate(p); assert.notEqual(edge, def.footprint.shapes.find(s => s.layer === "Mechanical"));
    const state = () => [G.customised(def), G.removable(p, def), WaffleGenericParts.check(p)[0].state]; assert.deepEqual(state(), [false, true, "current"]);
    for (const from of [{...clone(p), library: [clone(sent)]}, clone(p)]) {
      const q = A.validate(design(plain, null)); q.library = []; applyProp(q, {...clone(q), library: from.library});
      assert.deepEqual([G.customised(q.library[0]), G.removable(q, q.library[0])], [false, true]);
    }
    def.footprint.shapes[0].width = .3; assert.deepEqual(state(), [true, false, "customised"]);
  }
  {
    const p = A.validate(design(plain)), count = (layer, o = {}) => runCmd(p, "select", {document_id: "board", layer, ...o}).total;
    const api = WaffleAPI.headless(p, SCRIPT).api, found = t => WaffleQuery.run(p, boardOf(p), t, {}).count, classic = t => WaffleQuery.run(p, boardOf(p), t, {language: "classic"}).count;
    assert.ok(count("Multi") > 0 && count("Multi-Layer") === count("Multi") && api.items.list({layer: "Top Overlay"}).length === api.items.list({layer: "Silk"}).length);
    assert.ok(found('object on layer "Top"') > 0 && found('object on layer "Top Layer"') === found('object on layer "Top"'));
    for (const [run, field, not, quote] of [[found, "object where layer", "!=", '"'], [found, "object where layer.name", "!=", '"'], [classic, "Layer", "<>", "'"]])
      for (const op of ["=", not, "like"]) for (const [key, ...names] of [["Mechanical 2", "Mechanical2"], ["Silk", "Top Overlay"], ["Top", "Top Layer", "F.Cu"]]) {
        const cnt = name => run(field + " " + op + " " + quote + name + quote); assert.ok(cnt(key) > 0); for (const name of names) assert.equal(cnt(name), cnt(key));
      }
  }
  {
    const altium = WaffleAltiumRecords, kicad = WaffleKiCadRecords;
    const altNames = [...Array(32).keys()].map(i => i + 1).concat([33, 34, 35, 36, 37, 38, 55, 56, 73, 74], [...Array(16).keys()].map(i => i + 57),
      "MECHANICAL1", "MECHANICAL 1", "MECHANICAL26", "TOPLAYER", "MIDLAYER1");
    for (const name of altNames) assert.equal(L.key(altium.pcbLayerFromAltium(name)), altium.pcbLayerFromAltium(name));
    assert.deepEqual([altium.pcbLayerToName("Mechanical"), altium.pcbLayerToByte("Mechanical")], ["MECHANICAL1", 57]);
    for (const name of ["F.Cu", "In1.Cu", "B.SilkS", "User.1", "User.9", "Dwgs.User", "F.Fab"]) assert.equal(L.key(kicad.kicadLayerToWaffle(name)), kicad.kicadLayerToWaffle(name));
    for (const name of ["Board.GM1", "Board.GKO", "Board-Edge_Cuts.gbr", "Board.xyz"]) { const l = WaffleGerberParser.classifyLayer(name, null, "gerber").pcbLayer; assert.equal(L.key(l), l); }
    const pro = [["DOCTYPE", "PCB", "1.1"], ["LAYER", 11, "OUTLINE", "Board Outline"], ["STRING", "s", 0, 11, 0, 0, "Note", "", 50, 5, 0, 0, 0, 0]].map(r => JSON.stringify(r)).join("\n");
    assert.deepEqual(WaffleImportFormats.readSet([{name: "text.epcb", bytes: encode(pro)}])[0].documents[0].items.map(i => [i.kind, i.layer]), [["label", "Mechanical"]]);
    const p = A.validate(design(plain, null)), d = boardOf(p); d.items = [{id: "k", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: rect(3, 3, 6, 6)}];
    const idx = WaffleIDX.baseline(p, d, {date: "2026-01-01T00:00:00"}).text, other = idx.replace("<property:Value>Top<", "<property:Value>Top Layer<");
    assert.ok(other !== idx); assert.deepEqual(WaffleIDX.read(other).keepouts.map(k => k.layer), ["Top"]);
    const [def] = WaffleLibrary.readLibraryFile(JSON.stringify({format: "atrium-library", version: 1, name: "L", defs: [definition(k => SPELLINGS[k][0])]})).defs;
    const block = M.block(M.createBlock({format: "waffle-block", version: 2, name: "B", size: [9, 9], items: items(k => SPELLINGS[k][0]), library: []}, A.id()));
    assert.deepEqual([def.footprint.shapes.map(s => s.layer), block.items.map(i => i.layer)], [["Silk", "Mechanical", "Mechanical 2"], items(plain).map(i => i.layer)]);
  }
  {
    const [, , pad] = definition(k => SPELLINGS[k][0]).footprint.pads, p = A.validate(design(plain));
    assert.deepEqual(Object.keys(WaffleLibrary.createFootprint(p, {name: "Stacked", footprint: {name: "Stacked", pads: [pad], shapes: []}}).def.footprint.pads[0].padStack), ["Top", "Mid", "Bottom"]);
    WaffleAPI.headless(p, SCRIPT).api.transaction("Stack", tx => tx.update("blind", stacked(k => SPELLINGS[k][0], {diameter: .7}, {diameter: .5})));
    assert.deepEqual(Object.keys(boardOf(p).items.find(i => i.id === "blind").padStack), ["Top", "Mid", "Bottom"]);
  }
  {
    const pad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "No such layer"}, p = design(plain, null); boardOf(p).items = [{...pad, id: "free", kind: "pad", x: 5, y: 5}];
    const out = WaffleAltiumExport.exportBoard(p, boardOf(p)); assert.ok(!/RECORD=Pad/.test(out.content) && out.diagnostics.some(n => /No such layer/.test(n.message ?? n.text ?? n)));
    const libDiag = WaffleAltiumExport.exportPcbLib({library: [{id: "x", name: "X", prefix: "U",
      footprint: {name: "X", pads: [pad, {...pad, number: "2", x: 2, layer: "Bottom"}], shapes: []}}]}, {name: "X"}).diagnostics;
    assert.ok(libDiag.some(n => /No such layer/.test(n.message ?? n.text ?? n))); boardOf(p).items[0].layer = "Mechanical 17";
    assert.match(WaffleAltiumExport.exportBoard(p, boardOf(p)).content, /RECORD=Pad\|NAME=1\|LAYER=MECHANICAL16\|LAYER_V7=MECHANICAL17\|/);
    const placed = design(plain, null), told = []; placed.library[0].footprint.pads.push({...pad, number: "9", x: 4, layer: "Mechanical 2"});
    boardOf(placed).items = items(plain).filter(i => i.kind === "part"); WaffleEagleExport.export(placed, {documentId: "board"}, {add: (...row) => told.push(row)});
    assert.deepEqual(told.filter(([k, s]) => k === "Footprint pad" && s === "dropped").map(r => r[3]), ["EAGLE surface pads are on the top or bottom copper."]);
  }
  {
    const p = design(plain, null), d = boardOf(p);
    const pages = () => ["silk-top", "silk-bottom", "mask-top"].map(id => WafflePrint.build(p, {documents: [d.id], layerSets: [id], footer: false, date: new Date(0)}).pages[0].list.length);
    const empty = pages(); d.items = [{id: "g", kind: "graphic", layer: "Mechanical", width: .2, points: [[5, 5], [20, 5]]}]; assert.deepEqual(pages(), empty.map(n => n + 1));
    const inner = WafflePrint.build(p, {documents: [d.id], layerSets: ["inner"], footer: false, date: new Date(0)}).pages.map(pg => pg.list.length);
    d.items = []; assert.deepEqual(WafflePrint.build(p, {documents: [d.id], layerSets: ["inner"], footer: false, date: new Date(0)}).pages.map(pg => pg.list.length + 1), inner);
    d.items = [{id: "g", kind: "graphic", layer: "Mechanical", width: .2, points: [[5, 5], [20, 5]]}];
    const told = () => WaffleFabOutputs.build(p, d.id, {}).warnings.filter(w => /in no Gerber file/.test(w));
    assert.equal(told().length, 1); assert.match(told()[0], /Mechanical 1/); d.items[0].layer = "Mechanical 2"; assert.deepEqual(told(), []);
  }
  {
    const p = design(plain), d = boardOf(p), api = WaffleAPI.headless(p, SCRIPT).api;
    assert.deepEqual(api.simulation.channel("C").pads.filter(x => x.ref === "U1").map(x => [x.pin, x.layer]), [["1", "Bottom"], ["3", "Multi"]]);
    d.items = [d.items.find(i => i.id === "part"), {id: "joined", kind: "track", layer: "Bottom", net: "C", width: .2, points: [[16.5, 14], [10, 14]]}];
    assert.deepEqual(WaffleAltiumTools.connection(d, defsOf(p), ["part"]).map(i => i.id ?? i), ["joined"]);
  }
}
require("../support/async-suite.cjs")(() => main().then(() => console.log("Layer names passed.")));
