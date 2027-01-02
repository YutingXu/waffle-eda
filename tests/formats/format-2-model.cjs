"use strict";
const fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
const H = require("../support/format2-test.cjs"), {assert, eq, deq, ok, match, throwsAll, rejectsAll, load, utf8, str, fileText, makeRec, clone, roundTripMemory, reopenFromEditor, withGlobals, PNG_1X1, STEP_MIN} = H;
const {F, M, V, C, E, Z} = H.loadFormat2("revisions", "translator-provenance", "format-2-closure", "zip",
  "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "folder-project-engine", "import-sidecars", "project-archive");
const idFn = b => b, verifyId = (m, r, o = {}) => C.verify(m, r, {verifyModel: idFn, ...o});
{ // F5 native pad aliases round-trip byte-for-byte
  const {F5} = require("../support/a1-geometry.cjs"), names = [...F5.aliases, "ellipse", "roundrect", "roundedrectangle"];
  const pads = names.map((shape, n) => ({x: 2 * n, y: 0, w: F5.w, h: F5.h, number: String(n + 1), shape, roundrectRadiusRatio: F5.radiusRatio}));
  const lib = M.fromEditor(Waffle.project("Authored pad aliases", [{id: "library", name: "Alias witness", footprint: {pads, shapes: []}}])).files.find(r => r.file.header.kind === "library").file;
  const before = F.serialize(lib), reopened = M.parse(before);
  deq([F.serialize(reopened), M.library(reopened).footprint.pads.map(p => [p.shape, p.roundrectRadiusRatio])], [before, names.map(n => [n, F5.radiusRatio])]);
}
function authoredDesign() {
  const credit = {credit: "Example library authors", licence: "OFL-1.1", sourceUrl: "https://example.invalid/source", licenceUrl: "https://example.invalid/license",
    modified: false, attribution: {credit: "Distributed authors", licence: "MIT", licenceText: "Distributed licence notice.\n"}};
  const def = {id: "def1", name: "Simple", source: {...credit, path: "/opaque/host-only", attribution: {...credit.attribution, path: "/opaque/host-only"}},
    footprint: {name: "Pad", shapes: [], pads: [{x: 1.4, y: -0.2, w: 0.25, h: 0.5, number: "1", shape: "rect"}]}};
  const project = Waffle.project("Print", [def]), [sheet, pcb] = project.documents; sheet.id = "sheet"; pcb.id = "board";
  sheet.items.push({kind: "netlabel", id: "label", x: 1.27, y: 2.54, text: "SENSE"}, {kind: "textframe", id: "formula", x: 0, y: 0, w: 10, h: 4, text: "\\frac12", math: true, size: 1.1},
    {kind: "textframe", id: "frame", x: 0, y: 0, w: 12, h: 5, text: "Group", role: "frame"},
    ...["one", "two"].map(id => ({kind: "image", id, x: 4, y: 6, w: 12, h: 9, src: "data:image/png;base64," + PNG_1X1})));
  pcb.items.push({kind: "part", id: "p1", def: "def1", x: 1.25, y: 7.5, angle: 90, ref: "R1", value: "3k"},
    {kind: "track", id: "track", points: [[1, 2], [3, 4]], width: 0.15, layer: "Top", net: "A"});
  pcb.bodyModelVersion = 1; pcb.bodyModels = [{id: "model1", file: "first.step", stepText: STEP_MIN}, {id: "model2", file: "alias.stp", assetId: "model1"}, {id: "model3", file: "unresolved.step"}];
  Object.assign(project.library[0].footprint, {bodyModelVersion: 1, bodyModels: [{...pcb.bodyModels[0]}]});
  project.documents.push({...Waffle.sheet("drawing", "Drawing"), id: "drawing", drawing: {views: [{id: "view1", at: [1.25, 2.5]}], dimensions: [{id: "dim1", width: 1.2}]}},
    {...Waffle.sheet("panel", "Panel"), id: "panel", panel: {cells: [{id: "cell1", x: 1, y: 2}]}});
  project.layoutBlocks = [{format: "atrium-block", version: 1, name: "Block", size: [12, 4], items: [pcb.items[0]], library: [def]}];
  WaffleRevisions.freeze(project, {letter: "A", date: "2026-01-01", time: 1}); return {project, credit};
}
function nativeSchematicFields() {
  load("sch-objects", "hierarchy", "multichannel", "board-shape");
  const design = Waffle.project("Schematic pages", []), wide = Waffle.sheet("schematic", "Analogue"), fixed = Waffle.sheet("schematic", "Controller");
  design.documents = [wide, fixed]; wide.sheet = {infinite: true, params: {Title: "Analogue inputs"}, size: "A3", titleBlock: "ansi"}; fixed.sheet = {size: "A4", infinite: false};
  wide.items.push({id: "wide-frame", kind: "textframe", role: "frame", text: "Analogue inputs", x: -75, y: -40, w: 90, h: 65});
  const offsheet = {id: "fixed-offsheet", kind: "offsheet", io: "unspecified", text: "AUX", x: 5, y: 5};
  fixed.items.push(offsheet, {id: "fixed-frame", kind: "textframe", role: "frame", text: "Diagnostics", x: 60, y: 20, w: 35, h: 24});
  design.outputJobs = [{version: 2, name: "Schematic pages", folder: "{project}-{rev}", package: {mode: "folder"}, outputs: [
    {id: "whole", kind: "pdf", enabled: true, options: {infiniteScale: 1, infiniteLayout: "fit"}},
    {id: "scaled", kind: "pdf", enabled: true, options: {infiniteScale: .75, infiniteLayout: "tile"}}]}];
  const {storage, recovered} = roundTripMemory(design), sheets = storage.files.filter(r => r.file.header.kind === "schematic").map(r => r.file);
  const [wideFile, fixedFile] = [wide, fixed].map(d => sheets.find(f => f.header.id === d.id)), job = [...storage.manifest.records()].find(r => r.kind === "outputJob");
  const patched = F.applyDelta(wideFile, M.documentEdits(wideFile, {...recovered.documents.find(d => d.id === wide.id), sheet: {...wide.sheet, infinite: false}}, {settings: true})).file;
  deq([clone(wideFile.header.sheet), clone(fixedFile.header.sheet), fixedFile.get(offsheet.id).io, clone(job.value.outputs[0].options),
    job.value.outputs.some(o => o.options?.infiniteScale === "0.75"), recovered.outputJobs[0].outputs.some(o => o.options?.infiniteScale === 0.75),
    patched.header.sheet.infinite, patched.header.sheet.size], [wide.sheet, {size: "A4"}, undefined, {}, true, true, undefined, "A3"]);
  for (const doc of design.documents) {
    const o = doc.items.find(i => i.role === "frame"), s = sheets.find(f => f.header.id === doc.id).get(o.id), f = recovered.documents.find(d => d.id === doc.id).items.find(i => i.id === o.id);
    deq([s.kind, s.name, s.at, s.w, s.h, f.kind, f.role, f.text, f.name], ["frame", o.text, [o.x * 1e6, o.y * 1e6], o.w * 1e6, o.h * 1e6, "textframe", "frame", o.text, undefined]);
  }
  const pins = p => WaffleHierarchy.compile(p).nets.filter(n => n.pins.length).map(n => [n.name, n.pins.map(c => c.ref + "." + c.pin.number).sort()]).sort();
  const def = {id: "net-part", name: "Signal part", prefix: "R", footprint: {shapes: [], pads: []}, symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1", name: "Signal", electrical: 0}]}};
  const rule = netScope => ({id: "scope", type: "ercNetScope", name: "NetIdentifierScope", where: "schematic", priority: 1, scope: {languageVersion: 1, source: "object"}, enabled: true, netScope});
  for (const [style, names] of Object.entries({hyphen: ["Net-R1_CH1-1", "Net-R1_CH2-1"], underscore: ["NetR1_CH1_1", "NetR1_CH2_1"], "future-channel": ["SIGNAL_CH1", "SIGNAL_CH2"]})) {
    const inp = Waffle.project("Repeated channels", [def]), top = inp.documents[0], child = Waffle.sheet("schematic", "Channel");
    inp.documents.push(child); inp.rules = {version: 3, list: [rule("hierarchical")]};
    top.items.push({id: "repeat", kind: "sheetsymbol", name: "Repeat(CH,1,2)", sheet: child.id, x: 25, y: 0, w: 20, h: 10, entries: []});
    const qual = style === "future-channel" ? {qualifier: {scope: "bank", format: 2}} : {};
    const label = {id: "net-name", kind: "netlabel", autoName: {part: "source", pin: "1", style, ...qual}, text: "SIGNAL", x: 5.08, y: 0};
    child.items.push({id: "source", kind: "part", def: def.id, ref: "R1", x: 0, y: 0, angle: 0}, {id: "signal-wire", kind: "wire", points: [[0, 0], [5.08, 0]]}, label);
    const {storage: st, recovered: rec} = roundTripMemory(inp), exp = names.map((n, i) => [n, ["R1_CH" + (i + 1) + ".1"]]);
    const orig = st.files.find(r => r.file.get(label.id)).file, fut = M.parse(F.serialize(F.create({...orig.header, formatVersion: "2.1"}, [...orig.records()])));
    const doc = M.document(fut), nb = doc.items.find(i => i.id !== label.id && Number.isFinite(i.x));
    deq([pins(inp), pins(rec), clone(F.applyDelta(fut, M.documentEdits(fut, doc, {put: [{...nb, x: nb.x + 1}]})).file.get(label.id).autoName)], [exp, exp, label.autoName], style);
  }
  const imp = Waffle.project("Imported geometry", []), [sch, board] = imp.documents, S = WaffleBoardShape;
  sch.netScope = "automatic"; imp.rules = {version: 3, list: [{...rule("flat"), origin: {kind: "import", tool: "Altium"}}]};
  S.apply(board, {...S.fromPolygon([[0, 0], [30, 0], [30, 20], [0, 20]]), cutouts: [S.fromPolygon([[23, 11], [28, 11], [28, 16], [23, 16]]).contour]}, "altium");
  const contour = S.fromPolygon([[12, 2], [18, 2], [18, 8], [12, 8]]).contour, cutouts = [[S.arc([15, 5], 1, 0, 0, false)]], points = S.flattenContour(contour);
  const region = {id: "copper-region", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0, points, regionShape: {version: 1, contour, cutouts, sig: S.signature(points)}};
  board.items.push(region); const back = roundTripMemory(imp).recovered, re = back.documents.find(d => d.id === board.id);
  deq([WaffleHierarchy.scopeSetting(back), WaffleHierarchy.sourceAutomatic(back), re.boardShape.cutouts, re.items.find(i => i.id === region.id).regionShape.cutouts],
    ["flat", true, board.boardShape.cutouts, region.regionShape.cutouts]);
}
async function savedNamesAndValues() {
  for (const angle of [123.456, 24.8, 0.1, 359.999, 90]) eq(V.decode(V.encode({angle})).angle, angle);
  const proj = Waffle.project("Names", [{id: "long-definition", name: "C".repeat(63) + ".0402 capacitor", footprint: {pads: [], shapes: []}}]);
  proj.documents[0].name = "S".repeat(63) + " sheet"; proj.documents[1].name = "Line\u0085break"; proj.documents.push({...Waffle.sheet("schematic", "Lone\ud800half"), id: "lone"});
  const saved = M.fromEditor(proj), cutNames = Waffle.project("Cuts");
  cutNames.documents[0].name = "Q".repeat(63) + "q̃ tilde"; cutNames.documents[1].name = "Q".repeat(63) + "\u{1f1e9}\u{1f1ea} flag";
  const halves = Waffle.project("Halves"); halves.documents[0].items.push({kind: "label", id: "half", x: 0, y: 0, text: "10k\ud800X"});
  const conv = E.create(), cres = await conv.run({op: "convert", project: halves, manifest: "Halves.waffle"});
  const planText = (await conv.run({op: "conversionPlan", importIndexes: [], extraMembers: [], extras: []})).plan.map(r => str(Uint8Array.from(atob(r.data), ch => ch.charCodeAt(0)))).join("");
  const src = {id: "sourcing", name: "Header", parameters: {mfg_pn: "DF40C-100DP", "Manufacturer Part Number 1": "DF40HC-100DS"}, footprint: {pads: [], shapes: []}};
  const reread = M.library(M.parse(F.serialize(M.createLibrary(src)))), mpn = d => Waffle.partParameters.fieldOf(Waffle.partParameters.parameters({}, d)).mpn;
  const drw = F.create({kind: "drawing", formatVersion: "2.0", id: "drawing"}, [{kind: "drawingView", id: "view", order: "V", value: {id: "view-1", at: [1e6, 2e6]}}]);
  const {items, ...settings} = M.document(drw);
  deq([saved.files.slice(1).map(r => r.path), M.manifest(M.parse(F.serialize(saved.manifest))).members.length, M.fromEditor(cutNames).files.slice(1).map(r => r.path),
    cres.textRepairs, planText.includes('"text":"10k\ufffdX"'), Object.keys(reread.parameters), mpn(reread), items, M.documentEdits(drw, settings, {put: [], settings: true})],
  [["S".repeat(63) + ".wsch", "Line-break.wpcb", "Lone-half.wsch", "libraries/" + "C".repeat(63) + ".wlib"], 4, ["Q".repeat(63) + ".wsch", "Q".repeat(63) + ".wpcb"],
    1, true, ["Manufacturer Part Number 1", "mfg_pn"], mpn(src), [], {put: [], remove: []}]);
  match(cres.modelDiagnostics.at(-1), /^1 character was half of a Unicode pair/);
  const design = Waffle.project("Members"); design.documents[0].name = "Straße"; design.documents[1].name = "Maße";
  const converted = M.fromEditor(design), engine = E.create(), root = await engine.run({op: "manifest", record: makeRec(converted.manifestPath, converted.manifest)});
  for (const ref of root.members.filter(r => r.kind !== "library"))
    await engine.run({op: "owner", ref, record: makeRec(ref.path, converted.files.find(r => r.path === ref.path).file)});
  const sheet = root.members.find(r => r.kind === "schematic"), planOf = ch => () => engine.run({op: "plan", changes: [ch], attachments: []});
  const fresh = (name, kind = "schematic") => ({id: "fresh", kind, name, put: [], remove: [], owner: {...Waffle.sheet(kind, name), id: "fresh", items: []}});
  await rejectsAll([[planOf(fresh("STRASSE")), /The name STRASSE is taken by another document/], [planOf(fresh("MA\u1e9eE", "pcb")), /The name MA\u1e9eE is taken by another document/],
    [planOf(fresh("COM\u00b9")), /Choose a valid Waffle document name/], [planOf(fresh("Line\u0085break")), /Choose a valid Waffle document name/],
    [planOf({id: sheet.id, kind: "schematic", name: "CONIN$", put: [], remove: []}), /Choose a valid Waffle document name/]]);
  const rep = await planOf({id: sheet.id, kind: "schematic", put: [JSON.stringify({kind: "label", id: "half", x: 0, y: 0, text: "\udc00 end"})], remove: []})();
  deq([(await planOf(fresh("Strasse 2"))()).plan.length, rep.textRepairs, rep.plan.length], [2, 1, 1]);
}
async function checkRevisions(root, project, read, verified) {
  const saved = M.manifest(root.manifest), entry = project.revisions[0], rows = [...root.manifest.records()].filter(r => r.kind === "projectSetting");
  const row = rows.find(r => r.key === "boardRevision." + entry.id), [pack] = saved.revisionPacks, packPath = M.assetPath(pack);
  const bytes = root.assets.find(a => a.path === packPath).bytes, chunks = M.revisionPackChunks(bytes, pack);
  ok(row && !rows.some(r => /^revision(s|Entries|Packs)$/.test(r.key)));
  deq([root.manifest.header.formatVersion, row.value.format, typeof row.value.order, row.value.entry.root, saved.project.revisions,
    "revisionPacks" in saved.project, "revisionStore" in saved.project, saved.releases.length, saved.revisionPacksOf, pack.mediaType,
    Boolean(verified.members.find(m => m.path === packPath && !m.unavailable)), [...bytes.subarray(0, 10)], Object.keys(chunks)],
  ["2.0", "waffle-revision-2", "string", entry.root, [entry], false, false, 0, {[entry.id]: [pack]},
    "application/vnd.waffle.revision-chunks+gzip", true, [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255], Object.keys(project.revisionStore).sort()]);
  const snap = WaffleRevisions.decode(chunks, entry.root); deq(snap.files, WaffleRevisions.decode(project.revisionStore, entry.root).files);
  const snapVer = await verifyId(M.parse(snap.files.get(snap.manifestPath), {kind: "project"}), p => snap.files.get(p) ?? read(p));
  ok(snapVer.members.some(m => m.path.endsWith(".wpcb")) && snapVer.members.every(m => !m.unavailable) && entry.assets.length > 0);
  for (const ref of entry.assets) ok(verified.members.some(m => m.path.includes(ref.sha256)));
  for (const bad of [bytes.slice(0, -1), Uint8Array.from(bytes, (b, i) => i === 40 ? b ^ 1 : b)]) assert.throws(() => M.revisionPackChunks(bad, pack), /does not match/);
  for (const [why, swap] of [["missing", () => null], ["damaged", r => Uint8Array.from(r, (b, i) => i === 40 ? b ^ 1 : b)]]) {
    const ch = await verifyId(root.manifest, p => p === packPath ? swap(read(p)) : read(p)); deq([ch.sha256, ch.members.find(m => m.path === packPath).unavailable], [verified.sha256, why]);
  }
  const skipped = C.steps(root.manifest, {skipOptional: true}); let st = skipped.next();
  while (!st.done) { assert.notEqual(st.value.ref.path, packPath); const {model} = st.value; st = skipped.next(model ? {length: model.length, sha256: F.sha256(model)} : read(st.value.ref.path)); }
  eq(st.value.sha256, verified.sha256);
  for (const [why, value, reason] of [["tag", {...row.value, format: "waffle-revision-9"}, /newer Waffle \(waffle-revision-9\)/],
    ["v1", {...row.value, format: "waffle-revision-1"}, /\(waffle-revision-1\)/], ["status", {...row.value, entry: {...row.value.entry, status: "approved"}}, /status approved is from a newer Waffle/],
    ["media", {...row.value, packs: [{...row.value.packs[0], mediaType: "application/vnd.waffle.revision-chunks+zstd"}]}, /newer Waffle reads/]]) {
    const fut = F.edit(root.manifest, {put: [{...row, value}]}), got = M.manifest(fut);
    deq([got.project.revisions, got.project.revisionsUnavailable[0].letter], [undefined, entry.letter], why);
    match(got.project.revisionsUnavailable[0].reason, reason, why); ok((await verifyId(fut, read)).sha256);
    const kept = M.manifestEdits(fut, {...got.project, name: got.project.name, notes: "x"}); ok(!kept.remove.includes(row.id) && !kept.put.some(r => r.id === row.id));
    assert.throws(() => WaffleRevisions.newFrom({...got.project, revisionStore: {}}, null, {letter: entry.letter, replaceDraft: true}), /already exists/);
  }
  const crowd = M.manifest(F.edit(root.manifest, {put: Array.from({length: 501}, (_, i) => ({...row, id: "r" + i, key: "boardRevision.x" + i,
    value: {...row.value, order: String(i).padStart(4, "0"), entry: {...row.value.entry, id: "x" + i, letter: "L" + i}}}))})).project;
  deq([crowd.revisions.length, crowd.revisionsUnavailable.length], [500, 2]);
  for (const g of ["text", 7, null]) match(M.manifest(F.edit(root.manifest, {put: [{...row, value: g}]})).project.revisionsUnavailable[0].reason, /damaged/);
  const fut = F.edit(root.manifest, {put: [{...row, value: {...row.value, format: "waffle-revision-9"}}]}), got = M.manifest(fut).project;
  for (const un of [[], [{key: "boardRevision.Z", value: {format: "waffle-revision-2", order: "z", entry: {id: "Z", letter: "Z", status: "released", root: "0".repeat(32)}, packs: []}}],
    [...got.revisionsUnavailable, {...got.revisionsUnavailable[0], key: "boardRevision.forged"}]]) {
    const edit = M.manifestEdits(fut, {...got, notes: "x", revisionsUnavailable: un}); ok(!edit.remove.includes(row.id) && !edit.put.some(r => r.key?.startsWith("boardRevision.")));
  }
  const other = {...row, id: "other-row", key: "boardRevision.other", value: {...row.value, order: "zz", entry: {...row.value.entry, id: "other", letter: "Z"}}};
  const wrong = {...row, value: {...row.value, packs: [{...row.value.packs[0], byteLength: row.value.packs[0].byteLength + 1}]}};
  for (const pair of [[wrong, other], [other, wrong]]) {
    const both = F.edit(root.manifest, {put: pair}), g = M.manifest(both);
    ok(M.dependencies(both).some(r => r.path === packPath) && !(await verifyId(both, read)).members.find(m => m.path === packPath).unavailable);
    assert.throws(() => M.revisionPackChunks(read(packPath), g.revisionPacksOf[entry.id][0]), /does not match/); M.revisionPackChunks(read(packPath), g.revisionPacksOf.other[0]);
  }
  const otherGz = zlib.gzipSync(zlib.gunzipSync(bytes), {level: 1}), packRef = s => ({sha256: F.sha256(s), byteLength: s.length, mediaType: "application/vnd.waffle.revision-chunks+gzip"});
  const named = Buffer.concat([otherGz.subarray(0, 3), Buffer.from([8]), otherGz.subarray(4, 10), Buffer.from("name\0"), otherGz.subarray(10)]);
  for (const s of [otherGz, named]) deq(M.revisionPackChunks(s, packRef(s)), chunks);
  assert.throws(() => M.revisionPackChunks(bytes.slice(0, -20), packRef(bytes.slice(0, -20))), /damaged/);
}
async function checkQuantizeAndPhaseA() {
  load("parts", "spatial", "stackup", "impedance", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes",
    "design-query-record", "query", "net-intent", "signals", "rules", "viastack", "polygon-pour", "table-data", "table-format");
  const P = WafflePolygonPour, R = WafflePCBPours, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
  const def = {id: WaffleUUID.next(), kind: "component", name: "R", footprint: {name: "R0603", pads: [
    {number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top"}, {number: "2", x: 0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top"}], shapes: []}};
  const proj = Waffle.project("Multi-sheet sheet class", [def]), [power, board] = proj.documents, logic = Waffle.sheet("schematic", "Logic.SchDoc");
  power.name = "Power.SchDoc"; proj.documents.push(logic); const lp = WaffleUUID.next(), ll = WaffleUUID.next();
  power.items.push({id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R1", x: 5, y: 5, angle: 0, link: lp});
  logic.items.push({id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R2", x: 5, y: 5, angle: 0, link: ll}); board.outline = rect(0, 0, 40, 30);
  board.items = [{id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R1", link: lp, x: 15, y: 15, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}},
    {id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R2", link: ll, x: 25, y: 15, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}},
    P.make(rect(1, 1, 39, 29), {id: WaffleUUID.next(), net: "GND", layer: "Top"})];
  proj.rules = WaffleRules.create(); proj.rules.list.push({id: WaffleUUID.next(), type: "clearance", name: "PowerSheetClearance", comment: "", enabled: true, priority: 1, gap: 0.8,
    scope: WaffleDesignQueryRecord.selector("componentclass", "Power.SchDoc"), scope2: WaffleDesignQueryRecord.selector("all")});
  WaffleSignals.attach(proj); const defs = new Map(proj.library.map(d => [d.id, d])); P.apply(board, defs, {project: proj, reuse: false}); R.storeSignature(board, defs, proj);
  const saved = M.fromEditor(proj), mem = new Map(saved.files.map(f => [f.path, F.serialize(f.file)])), pm = M.manifest(M.parse(mem.get(saved.manifestPath), {kind: "project"}));
  const re = {...pm.project, documents: [], library: []};
  for (const ref of pm.members) { const parsed = M.parse(mem.get(ref.path), {kind: ref.kind, id: ref.id});
    if (ref.kind === "library") re.library.push(M.library(parsed)); else if (["pcb", "schematic"].includes(ref.kind)) re.documents.push(M.document(parsed, {name: ref.name})); }
  const rdefs = new Map(re.library.map(d => [d.id, d])), rboard = re.documents.find(d => d.kind === "pcb"); WaffleSignals.attach(re);
  deq([P.inspectCopper(rboard, rdefs, {project: re}).state, P.state(rboard, rdefs, {project: re}), R.matchesSignature(rboard, rdefs, re)], ["current", "source", true]);
  const mDef = (id, file) => ({id, name: id, footprint: {name: id, shapes: [], pads: [], model3d: {file, offset: [0, 0, 0], rotation: [0, 0, 0]}}});
  const kicad = "${KICAD8_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0603.step";
  const mp = Waffle.project("Models", [mDef("kept", kicad), mDef("win", kicad.replace(/\//g, "\\")), mDef("disk", "C:\\Users\\someone\\models\\tray.step"),
    mDef("unix", "/home/someone/models/tray.step"), mDef("climb", "${KICAD8_3DMODEL_DIR}/../secret/tray.step"), mDef("home", "${HOME}/clients/secret/tray.step")]);
  M.quantize(mp); deq(mp.library.map(d => d.footprint.model3d.file), [kicad, kicad, "tray.step", "tray.step", "tray.step", "tray.step"]);
  const rd = Waffle.sheet("pcb", "Reorder"), rp = Waffle.project("Reorder");
  rd.items = [["a", 0], ["c", 2], ["b", 1]].map(([k, y]) => ({kind: "track", id: "t-" + k, order: k, layer: "Top", width: 0.25, points: [[0, y], [1, y]]}));
  rp.documents = [rd]; M.quantize(rp); deq([rp.documents[0].items.map(i => i.id), rp.documents[0].items.map(i => i.points[0][1])], [["t-a", "t-c", "t-b"], [0, 2, 1]]);
  const qd = Waffle.sheet("pcb", "Parity"); qd.outline = rect(0, 0, 30, 20);
  qd.items = [{kind: "track", id: "t-off", layer: "Top", net: "N1", width: 0.2500004, points: [[1.1111116, -0], [5.5, 2.2222227]]},
    {kind: "track", id: "t-arc", layer: "Top", width: 0.2, points: [[0, 0], [2, 0]], arc: {kind: "arc", c: [1, 0], r: 1.0000004, start: 0, end: 180, ccw: true}},
    {kind: "part", id: "p-1", def: "d-on", ref: "R1", value: "bad\ud800val", x: 10.1234567, y: 8.5, angle: -90, kicadSourceId: "src-1"},
    {kind: "graphic", id: "g-ext", layer: "Silk", width: 0.1, points: [[0, 0], [1, 1]], "x-note": "hi\udc00"},
    {kind: "label", id: "l-lit", layer: "Silk", x: 3, y: 4, text: "ok", extra: {$literal: 7}}];
  const qp = Waffle.project("Parity", [
    {id: "d-on", name: "R_0603", symbol: {pins: [{number: "1", x: -2.54, y: 0}], shapes: []},
      footprint: {name: "R_0603", pads: [{number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, layer: "Top"}], shapes: [{kind: "path", layer: "Silk", width: 0.12, points: [[-1, -1], [1, 1]]}]}},
    {id: "d-off", name: "OffGrid", symbol: {pins: [{number: "1", x: 0.1234567, y: 0}], shapes: []},
      footprint: {name: "OffGrid", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []}}]);
  qp.documents = [qd]; const rep0 = F.textRepairs(), exactBlock = M.quantize(qp), qi = qp.documents[0].items;
  ok(F.textRepairs() - rep0 === 2 && exactBlock?.startsWith("x1:") && qp.library[0].symbol.pins[0].nativeId && qp.library[0].footprint.pads[0].nativeId && qp.library[1].symbol.pins[0].nativeId);
  deq([qi[0].width, Object.is(qi[0].points[0][1], 0), qi[2].angle, qi[2].value, qi[2].kicadSourceId, qi[3]["x-note"], qi[4].extra, M.fromEditor(qp).residuals.length,
    qp.library[0].symbol.pins[0].nativeIdOwner, qp.library[0].footprint.pads[0].nativeIdOwner, qp.library[1].symbol.pins[0].x],
  [0.25, true, 270, "bad\ufffdval", "src-1", "hi\ufffd", {$literal: 7}, 0, "d-on", "d-on", 0.123457]);
  const base1 = M.createDocument({...Waffle.sheet("pcb", "Merge3"), id: "m3-arr", tags: [10, 20], mixed: [{"x-vendor": 1, a: 2}, 20], items: []});
  const ed1 = M.documentEdits(base1, {id: "m3-arr", kind: "pcb", tags: [1, 3], mixed: [10, 30]},
    {settings: true, settingsBefore: {id: "m3-arr", kind: "pcb", tags: [1, 2], mixed: [10, 20]}});
  const after1 = M.document(F.applyDelta(base1, ed1).file); deq([after1.tags, after1.mixed], [[10, 3], [{"x-vendor": 1, a: 2}, 30]]);
  const base2 = M.createDocument({...Waffle.sheet("pcb", "LitNum"), id: "m3-lit", meta: {$number: {a: 1, "x-ext": "keep-me"}}, items: []});
  const doc2 = M.document(base2), doc2Bad = M.document(base2); doc2.meta.$number.a = 2; doc2Bad.meta.$number["x-ext"] = "changed";
  deq(M.document(F.applyDelta(base2, M.documentEdits(base2, doc2, {settings: true})).file).meta, {$number: {a: 2, "x-ext": "keep-me"}});
  assert.throws(() => M.documentEdits(base2, doc2Bad, {settings: true}), e => e instanceof F.FormatError && e.code === "read-only-format");
  const base3a = M.createDocument({...Waffle.sheet("pcb", "NestedLayer"), id: "m3-nested", bodies3d: [{id: "b1", info: {type: "Signal", thickness: 0.035, dkFreq: 1}}], items: []});
  const doc3a = M.document(base3a); doc3a.bodies3d[0].info.dkFreq = "1"; const ed3a = M.documentEdits(base3a, doc3a, {settings: true});
  eq(ed3a.put.length, 1); assert.strictEqual(M.document(F.applyDelta(base3a, ed3a).file).bodies3d[0].info.dkFreq, "1");
  const base3b = M.createDocument({...Waffle.sheet("pcb", "TopLayerLike"), id: "m3-top", bodies3d: [{id: "b1", type: "Signal", thickness: 0.035, bends: [{angle: 180}]}], items: []});
  const doc3b = M.document(base3b); doc3b.bodies3d[0].bends[0].angle = -180; const ed3b = M.documentEdits(base3b, doc3b, {settings: true});
  deq([ed3b.put.length, M.document(F.applyDelta(base3b, ed3b).file).bodies3d[0].bends[0].angle], [1, -180]);
  const doc3d = Waffle.sheet("pcb", "Body3D"), p3d = Waffle.project("Body3D"); p3d.documents = [doc3d];
  const bf = M.fromEditor(p3d).files.find(f => f.path.endsWith(".wpcb")).file, editState = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: []};
  doc3d.bodyModels = [{id: "m1", stepText: STEP_MIN}]; ok(M.documentEdits(bf, doc3d, {settings: true, state: editState}).put.some(r => r.kind === "modelAlias") && editState.models.size === 1);
  const schTbl = Waffle.sheet("schematic", "SheetTable"), pTbl = Waffle.project("RevTable");
  schTbl.items = [{id: "tbl-1", kind: "textframe", x: 0, y: 0, w: 20, h: 10, widget: {type: "table", state: WaffleTableData.create(2, 2)}}];
  pTbl.documents = [schTbl, Waffle.sheet("pcb", "Main")]; pTbl.savedQueries = [{id: WaffleUUID.next(), name: "Q", query: WaffleDesignQueryRecord.selector("all"), scope: {}}];
  const schFile = M.fromEditor(pTbl).files.find(f => f.path.endsWith(".wsch")).file, revFresh = M.revisionFiles(pTbl);
  const revOut = M.revisionFiles(pTbl, {reuse: d => d.id === schTbl.id ? {bytes: F.serialize(schFile), refs: []} : null});
  ok(M.parse(revOut.files[0].bytes, {kind: "project"}).header.requires?.includes(F.tableFeature)); deq(revOut.files[0].bytes, revFresh.files[0].bytes);
  const docFb = Waffle.sheet("pcb", "FallbackRollback"), pFb = Waffle.project("FallbackRollback");
  const badItem = {kind: "track", id: "t-fb", layer: "Top", width: 0.2500004, net: "N\ud800", points: [[1.1111116, 0], [2, 0]], extra: 1n};
  docFb.items = [badItem]; pFb.documents = [docFb]; const rep2 = F.textRepairs();
  assert.throws(() => M.quantize(pFb)); deq([badItem.width, badItem.net, F.textRepairs()], [0.2500004, "N\ud800", rep2]);
  const stepRaw = utf8(STEP_MIN), stepGz = WaffleFormat2Models.encode(stepRaw), stepSha = F.sha256(stepRaw);
  const optRef = {sha256: stepSha, mediaType: "model/step", byteLength: stepRaw.byteLength}, optPath = "models/" + stepSha + ".step.gz", savedOpt = M.fromEditor(Waffle.project("OptModel"));
  const revRow = (id, order, letter, root, ref) => ({kind: "projectSetting", id: "setting:boardRevision." + id, key: "boardRevision." + id,
    value: {format: "waffle-revision-2", order, entry: {id, letter, status: "released", root, assets: [ref]}, packs: []}});
  const optMan = F.edit(savedOpt.manifest, {put: [revRow("rev-opt", "a", "A", "a".repeat(32), optRef)]});
  const baseOpt = new Map([...savedOpt.files.map(f => [f.path, F.serialize(f.file)]), [optPath, stepGz]]), optRead = m => p => m.get(p) ?? null;
  const optBatch = m => (paths, refs) => Promise.all(paths.map(async (p, i) => {
    const b = m.get(p); if (!b) return null; if (refs[i].kind !== "model") return b;
    try { const r = await WaffleFormat2Models.verify(b, {sha256: refs[i].sha256, byteLength: refs[i].byteLength});
      return {path: p, length: b.byteLength, sha256: F.sha256(b), model: {sha256: r.sha256, byteLength: r.length}}; } catch { return {path: p, length: 0, sha256: "", model: null}; }
  }));
  ok((await C.verify(optMan, optRead(baseOpt), {accelerateDigests: true})).sha256);
  ok((await C.verify(optMan, optRead(baseOpt), {proveModels: true, accelerateDigests: true, readBatch: optBatch(baseOpt)})).sha256);
  const miss = new Map(baseOpt); miss.delete(optPath); const badM = new Map(baseOpt); badM.set(optPath, utf8("corrupt"));
  const confMan = F.edit(optMan, {put: [revRow("rev-opt-2", "b", "B", "b".repeat(32), {...optRef, byteLength: stepRaw.byteLength + 7})]});
  deq([(await C.verify(optMan, optRead(miss), {proveModels: true, accelerateDigests: true, readBatch: optBatch(miss)})).members.find(m => m.path === optPath)?.unavailable,
    (await C.verify(optMan, optRead(badM), {proveModels: true, accelerateDigests: true, readBatch: optBatch(badM)})).members.find(m => m.path === optPath)?.unavailable,
    (await C.verify(confMan, optRead(baseOpt))).members.find(m => m.path === optPath)?.unavailable], ["missing", "damaged", undefined]);
}
function checkQuantizeParity() {
  const U = WaffleFormat2Units, P = WafflePolygonPour, R = WafflePCBPours, S = WaffleBoardShape, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
  const tickGrid = {numerator: 127, denominator: 50}, fileFields = new Set(["nativeId", "nativeIdOwner", "copperBasis"]);
  const asReadRef = (live, read) => {
    const lc = live !== null && typeof live === "object", rc = read !== null && typeof read === "object";
    if (!lc || !rc) return !lc && !rc && typeof live === typeof read ? read : live;
    if (Array.isArray(live) || Array.isArray(read)) return Array.isArray(live) && Array.isArray(read) ? live.map((v, i) => asReadRef(v, read[i])) : live;
    const out = {};
    for (const k of Object.keys(read)) if (Object.hasOwn(live, k)) out[k] = asReadRef(live[k], read[k]); else if (fileFields.has(k)) out[k] = read[k];
    for (const k of Object.keys(live)) if (!Object.hasOwn(out, k)) out[k] = live[k];
    return out;
  };
  const projectRef = (orig, reopened) => {
    const byId = list => new Map(list.map(x => [x.id, x])), rdDocs = byId(reopened.documents), rdLibs = byId(reopened.library);
    const out = asReadRef({...orig, documents: null, library: null}, {...reopened, documents: null, library: null});
    out.documents = orig.documents.map(d => {
      const r = rdDocs.get(d.id), rItems = byId(r.items);
      const q = asReadRef({...d, items: null}, {...r, items: null});
      q.items = d.items.map(it => asReadRef(it, rItems.get(it.id)));
      if (q.pcbDrawing?.pourSignatures || q.pcbDrawing?.pourBoardSignatures) {
        const {pourSignatures, pourBoardSignatures, pourSignatureVersion, ...rest} = q.pcbDrawing; void pourSignatures; void pourBoardSignatures; void pourSignatureVersion; q.pcbDrawing = rest;
      }
      if (q.pcbDrawing?.sourceFill === true && Array.isArray(q.pcbDrawing.pours)) q.pcbDrawing.pours = q.pcbDrawing.pours.map(p => Array.isArray(p?.links) && p.links.length ? {...p, links: []} : p);
      return q;
    });
    out.library = orig.library.map(d => asReadRef(d, rdLibs.get(d.id)));
    return out;
  };
  const stepRef = {sha256: F.sha256(utf8(STEP_MIN)), mediaType: M.MEDIA.step, byteLength: utf8(STEP_MIN).byteLength};
  const buildRich = () => {
    const defId = "01900000-0000-7000-8000-000000000001", boardId = "01900000-0000-7000-8000-000000000002";
    const schId = "01900000-0000-7000-8000-000000000003", tblSchId = "01900000-0000-7000-8000-000000000004";
    const polyId = "01900000-0000-7000-8000-000000000010", partId = "01900000-0000-7000-8000-000000000011";
    const def = {id: defId, name: "Part\ud800A", source: {credit: "Auth\ud800or", path: "/keep-local"},
      layerSpellings: {staleKey: ["OldLayer"], "F.Cu": ["footprint/pads/0"]},
      symbol: {pins: [{number: "1", x: -2.5400004, y: -0, nativeId: "01900000-0000-7000-8000-000000000021", nativeIdOwner: defId}],
        shapes: [{kind: "line", points: [[0.1234567, 0], [1, 1]], width: 0.15}]},
      footprint: {name: "FP", model3d: {file: "C:\\dir\ud800\\box.step", offset: [0.00000254, -0, 0], rotation: [-90, 0, 0]},
        pads: [{number: "1", x: -0.75, y: 0, w: 0.8000004, h: 0.9, shape: "rect", layer: "Top", nativeId: "01900000-0000-7000-8000-000000000022", nativeIdOwner: defId},
          {number: "2", x: 0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top", nativeId: "01900000-0000-7000-8000-000000000023", nativeIdOwner: defId}],
        shapes: [{kind: "path", layer: "Silk", width: 0.1200003, points: [[0.0000635, 0], [1, 1]]}],
        bodyModels: [{id: "bm-1", file: "/dir\ud800/body\ud800.step"}, {file: "/dir\ud800/alias.step", model: stepRef, offset: [0.00000254, 0, 0]}]},
      footprints: [{name: "AltFP", model3d: {file: "/tmp\ud800/alt.step", offset: [0, 0, 0], rotation: [0, 0, 0]},
        bodyModels: [{file: "/dir/bm\ud800.step"}],
        pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}],
        shapes: [{kind: "path", layer: "Silk", width: 0.1, points: [[0, 0], [1, 0]]}]}]};
    const proj = Waffle.project("QuantizeParity", [def]);
    proj.id = "01900000-0000-7000-8000-000000000099";
    const [sch, board] = proj.documents; sch.id = schId; board.id = boardId;
    sch.sheet = {size: "A4", infinite: false};
    sch.items = [
      {id: "01900000-0000-7000-8000-000000000031", kind: "wire", points: [[0.0000635, -0], [5.08, 0]]},
      {id: "01900000-0000-7000-8000-000000000032", kind: "math", x: 1.0000004, y: 2, w: 10, h: 4, tex: "\\frac12", em: 1.1000004},
      {id: "01900000-0000-7000-8000-000000000033", kind: "frame", x: 0, y: 0, w: 12, h: 5, name: "Group\ud800"},
      {id: "01900000-0000-7000-8000-000000000034", kind: "inkStroke", points: [[0.5000004, -0.25, 128], [1.5, 0.75, 220]], width: 0.2},
      {id: "01900000-0000-7000-8000-000000000035", kind: "offsheet", io: "unspecified", text: "SIG", x: 2, y: 3},
      {id: "01900000-0000-7000-8000-000000000037", kind: "widget", x: 1, y: 2, w: 5, h: 4, widget: {type: "custom", state: {width: 0.1234567, at: [1.1, 2.2]}}},
      {id: "01900000-0000-7000-8000-000000000038", kind: "richtext", x: 2, y: 3, w: 8, h: 4, text: "Rich\ud800"},
      {id: "01900000-0000-7000-8000-000000000039", kind: "calculation", x: 3, y: 4, w: 8, h: 4, text: "1+1"},
      {id: "01900000-0000-7000-8000-00000000003a", kind: "label", x: 1.5, y: 2.5, at: [9, 9], text: "BothAtAndXY"},
    ];
    const tblSch = {...Waffle.sheet("schematic", "WithTable"), id: tblSchId,
      items: [{id: "01900000-0000-7000-8000-000000000036", kind: "textframe", x: 0, y: 0, w: 20, h: 10, widget: {type: "table", state: WaffleTableData.create(2, 2)}}]};
    proj.documents.push(tblSch);
    board.outline = rect(0, 0, 30.00000254, 20);
    board.stackup = {layers: [{key: "Top", type: "Signal", thickness: 0.035}], bends: [{angle: -180, bendAngle: 90.0000004, radius: 1.5}, {angle: 180}]};
    const contour = S.fromPolygon([[2, 2], [8.00000254, 2], [8, 8], [2, 8]]).contour, pts = S.flattenContour(contour);
    board.items = [
      {id: partId, kind: "part", def: defId, ref: "R1", x: 15.00000254, y: 10, angle: -90, layer: "Top", pinNets: {1: "VCC", 2: "GND"}, kicadSourceId: "keep-src"},
      {id: "01900000-0000-7000-8000-000000000012", kind: "track", layer: "Top", net: "VCC", width: 0.2000004, points: [[1.00000254, -0], [5, 5]],
        arc: {kind: "arc", c: [3, 2.5], r: 2.5, start: 33.10000000012, end: 90.3, ccw: true}, "x-meta": "note\udc00"},
      {id: "01900000-0000-7000-8000-000000000013", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0, points: pts,
        regionShape: {version: 1, contour, cutouts: [], sig: S.signature(pts)}},
      P.make(rect(1, 1, 29, 19), {id: polyId, net: "GND", layer: "Top"}),
    ];
    proj.layoutBlocks = [{format: "atrium-block", version: 1, id: "01900000-0000-7000-8000-000000000060", name: "Blk\ud800", size: [10.0000004, 5], items: [{id: "01900000-0000-7000-8000-000000000061", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]}], library: []}];
    proj.rules = WaffleRules.create();
    proj.rules.list.forEach((r, idx) => { r.id = "01900000-0000-7000-8000-0000000001" + String(idx).padStart(2, "0"); });
    proj.rules.list.push({id: "01900000-0000-7000-8000-000000000051", type: "clearance", name: "R1Pin1", comment: "", enabled: true, priority: 1, gap: 0.5,
      scope: {languageVersion: 1, source: 'pad where pin.number = "1" and component.designator = "R1"'}, scope2: WaffleDesignQueryRecord.selector("all")});
    const defs = new Map(proj.library.map(d => [d.id, d]));
    P.apply(board, defs, {project: proj, reuse: false});
    R.storeSignature(board, defs, proj);
    const adopted = new Map([[boardId, {ids: [polyId], stamp: true, verifyCustom: false}]]);
    return {proj, adopted, boardId, polyId};
  };
  for (const grid of [undefined, tickGrid]) {
    const a = buildRich(), origSnap = clone(a.proj), b = {proj: clone(a.proj), adopted: new Map(a.adopted), boardId: a.boardId, polyId: a.polyId};
    const repA0 = F.textRepairs(), exactQ = M.quantize(a.proj, grid, a.adopted), repQ = F.textRepairs() - repA0;
    const exactW = U.exactWriter(grid), repB0 = F.textRepairs();
    const {reopened} = reopenFromEditor(b.proj, {exact: exactW, adopted: b.adopted});
    const repF = F.textRepairs() - repB0, exactF = exactW.text();
    const expectedProj = projectRef(origSnap, reopened);
    deq([exactQ, repQ, clone(a.proj), M.fromEditor(a.proj).residuals], [exactF, repF, clone(expectedProj), []]);
    const qBoard = a.proj.documents.find(d => d.id === a.boardId), qDefs = new Map(a.proj.library.map(d => [d.id, d]));
    ok(!Object.hasOwn(qBoard, "layerSpellings"), "must not leak layerSpellings onto board without it");
    deq([a.proj.library[0].layerSpellings.staleKey, P.inspectCopper(qBoard, qDefs, {project: a.proj}).state, R.matchesSignature(qBoard, qDefs, a.proj)], [["OldLayer"], "current", true]);
  }
  { // quantizeCertify parity: omitted outline, sourceClasses, out-of-order item.order, own undefined keys, PCB layerSpellings, valuesOnly: true on corrupt zlib, non-string doc.name
    const proj = Waffle.project("CertifyEdges"), board = proj.documents.find(d => d.kind === "pcb");
    proj.id = "01900000-0000-7000-8000-000000000091"; board.id = "01900000-0000-7000-8000-000000000092";
    const polyId = "01900000-0000-7000-8000-000000000093";
    delete board.outline;
    board.name = undefined;
    board.layerSpellings = {"TopLayer": ["01900000-0000-7000-8000-000000000094"], staleBoard: ["Old"]};
    board.sourceClasses = [{name: "SrcCls", nets: ["GND"]}];
    board.items = [
      {id: "01900000-0000-7000-8000-000000000094", kind: "track", order: "z5", layer: "Top", net: "VCC", width: 0.2, points: [[1, 1], [5, 1]], pinNets: undefined},
      P.make(rect(0, 0, 20, 20), {id: polyId, order: "a1", net: "GND", layer: "Top", removeDeadCopper: false}),
    ];
    proj.rules = WaffleRules.create();
    proj.rules.list.forEach((r, idx) => { r.id = "01900000-0000-7000-8000-0000000002" + String(idx).padStart(2, "0"); });
    const defs = new Map();
    P.apply(board, defs, {project: proj, reuse: false}); R.storeSignature(board, defs, proj);
    const bCopy = {format: "atrium", version: 1, id: proj.id, name: proj.name, library: [], rules: clone(proj.rules),
      documents: proj.documents.map(d => d === board ? {...clone(d), name: undefined, outline: undefined, items: [{...clone(board.items[0]), pinNets: undefined}, clone(board.items[1])]} : clone(d))};
    delete bCopy.documents.find(d => d.id === board.id).outline;
    const adopted = new Map([[board.id, {ids: [polyId], stamp: true, verifyCustom: false}]]);
    M.quantize(proj, undefined, adopted);
    const {reopened} = reopenFromEditor(bCopy, {adopted});
    const qB = proj.documents.find(d => d.id === board.id), fB = reopened.documents.find(d => d.id === board.id);
    deq([qB.sourcePourSignature, qB.items.find(i => i.id === polyId).copperBasis, qB.layerSpellings.staleBoard],
      [fB.sourcePourSignature, fB.items.find(i => i.id === polyId).copperBasis, ["Old"]]);
    // Pre-existing sourceFill: true clears r.links both with verifyCustom: true (empty ids) and with no adopted map, without mutating original pours
    for (const withAdopted of [true, false]) {
      const sfProj = Waffle.project("SourceFillLinks"), sfBoard = sfProj.documents.find(d => d.kind === "pcb");
      const origPours = [{layer: "Top", net: "GND", bounds: [0, 0, 5, 5], count: 1, data: R.region([rect(0, 0, 5, 5)], "Top", "GND").data, links: [["p1", "pad0"]]}];
      sfBoard.pcbDrawing = {sourceFill: true, pours: origPours};
      M.quantize(sfProj, undefined, withAdopted ? new Map([[sfBoard.id, {ids: [], stamp: false, verifyCustom: true}]]) : undefined);
      deq([sfProj.documents.find(d => d.kind === "pcb").pcbDrawing.pours[0].links, origPours[0].links], [[], [["p1", "pad0"]]]);
    }
    // SOURCE_ITEM + annotations, scalar string "0.25", stray `at`, corrupt zlib under needsNativeCertify (valuesOnly: true), pourSignatureVersion, verifyCustom via BOTH fromEditor and quantize
    const scDefId = "01900000-0000-7000-8000-000000000301", scBoardId = "01900000-0000-7000-8000-000000000302", scPolyId = "01900000-0000-7000-8000-000000000303";
    const scDef = {id: scDefId, name: "StrRatio", symbol: {pins: [], shapes: []},
      footprint: {name: "FP", model3d: {file: "bad.step", zlib: "not-valid-zlib!!!"},
        pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "roundrect", roundrectRadiusRatio: "0.25", layer: "Top", nativeId: "01900000-0000-7000-8000-000000000309", nativeIdOwner: scDefId}], shapes: []}};
    const scProj = Waffle.project("CertifySubtle", [scDef]), scBoard = scProj.documents.find(d => d.kind === "pcb");
    scProj.id = "01900000-0000-7000-8000-000000000300"; scBoard.id = scBoardId;
    scBoard.outline = rect(0, 0, 20, 20);
    scBoard.pcbDrawing = {annotations: {note: {x: 1.0000004, y: 2}}, pourSignatureVersion: 6, pourSignatures: null};
    scBoard.items = [
      {id: "01900000-0000-7000-8000-000000000304", kind: "part", def: scDefId, ref: "U1", x: 5, y: 5, layer: "Top", pinNets: {1: "VCC"}, sourceRecord: "SR1"},
      {id: "01900000-0000-7000-8000-000000000305", kind: "track", layer: "Top", net: "VCC", width: 0.2, points: [[1, 1], [3, 1]], at: [9, 9]},
      P.make(rect(0.5, 0.5, 19.5, 19.5), {id: scPolyId, net: "GND", layer: "Top", removeDeadCopper: false}),
    ];
    scProj.rules = WaffleRules.create();
    scProj.rules.list.forEach((r, idx) => { r.id = "01900000-0000-7000-8000-0000000003" + String(10 + idx); });
    const scDefs = new Map([[scDefId, scDef]]);
    P.apply(scBoard, scDefs, {project: scProj, reuse: false}); R.storeSignature(scBoard, scDefs, scProj);
    const scCopy = clone(scProj), scAdopted = new Map([[scBoardId, {ids: [scPolyId], stamp: true, verifyCustom: false}]]);
    // quantize must succeed even with corrupt zlib on a needsNativeCertify library (proves silent fallback uses valuesOnly: true)
    M.quantize(scProj, undefined, scAdopted);
    delete scCopy.library[0].footprint.model3d.zlib; delete scProj.library[0].footprint.model3d.zlib;
    const {reopened: scReopen} = reopenFromEditor(scCopy, {adopted: scAdopted});
    const scQB = scProj.documents.find(d => d.id === scBoardId), scFB = scReopen.documents.find(d => d.id === scBoardId);
    deq([scQB.sourcePourSignature, scQB.items.find(i => i.id === scPolyId).copperBasis, scQB.items[1].at, scFB.items[1].x, scFB.items[1].y],
      [scFB.sourcePourSignature, scFB.items.find(i => i.id === scPolyId).copperBasis, [9, 9], 9, 9]);
    const {reopened: scReOpen2} = reopenFromEditor(scProj);
    const scB2 = scReOpen2.documents.find(d => d.id === scBoardId), scD2 = new Map(scReOpen2.library.map(d => [d.id, d]));
    deq([P.inspectCopper(scB2, scD2, {project: scReOpen2}).state, R.matchesSignature(scB2, scD2, scReOpen2)], ["current", true]);
    // pcbDrawing.pourSignatureVersion + pourSignatures: null preserved when sibling pcbDrawing property changes
    const psvProj = Waffle.project("PourSigVer"), psvBoard = psvProj.documents.find(d => d.kind === "pcb");
    psvBoard.pcbDrawing = {pourSignatureVersion: 6, pourSignatures: null, grid: 0.2500004};
    M.quantize(psvProj);
    const psvD = psvProj.documents.find(d => d.kind === "pcb").pcbDrawing;
    deq([psvD.pourSignatureVersion, psvD.pourSignatures, psvD.grid], [6, null, 0.25]);
    // verifyCustom failure persists sourceFill: true and cleared copperRegion links in BOTH fromEditor (certifyCopper) and quantize (quantizeCertify)
    const makeVC = () => {
      const vcProj = Waffle.project("VerifyCustomSave"), vcBoard = vcProj.documents.find(d => d.kind === "pcb");
      const vcPolyId = "01900000-0000-7000-8000-000000000399";
      vcBoard.outline = rect(0, 0, 20, 20);
      vcBoard.items = [P.make(rect(1, 1, 19, 19), {id: vcPolyId, net: "GND", layer: "Top", removeDeadCopper: false})];
      vcBoard.pcbDrawing = {pours: [{layer: "Top", net: "GND", polygon: vcPolyId, bounds: [1, 1, 19, 19], count: 1, data: R.region([rect(1, 1, 19, 19)], "Top", "GND").data, links: [["p1", "pad0"]]}]};
      vcProj.rules = WaffleRules.create();
      vcProj.rules.list.push({id: "01900000-0000-7000-8000-000000000398", type: "clearance", name: "CustomScope", comment: "", enabled: true, priority: 1, gap: 0.5,
        scope: {languageVersion: 1, source: 'object where net.name = "GND"'}, scope2: WaffleDesignQueryRecord.selector("all")});
      return {vcProj, vcBoard, adopted: new Map([[vcBoard.id, {ids: [vcPolyId], stamp: true, verifyCustom: true}]])};
    };
    withGlobals({WaffleDesignQuery: null}, () => {
      const a = makeVC(), {reopened: vcReopen} = reopenFromEditor(a.vcProj, {adopted: a.adopted});
      const vcRB = vcReopen.documents.find(d => d.id === a.vcBoard.id);
      deq([vcRB.pcbDrawing.sourceFill, vcRB.pcbDrawing.pours[0].links], [true, []]);
      const b = makeVC(), origPours = b.vcBoard.pcbDrawing.pours;
      M.quantize(b.vcProj, undefined, b.adopted);
      const qVCB = b.vcProj.documents.find(d => d.id === b.vcBoard.id);
      deq([qVCB.pcbDrawing.sourceFill, qVCB.pcbDrawing.pours[0].links, origPours[0].links], [true, [], [["p1", "pad0"]]]);
    });
    // Rigid-flex 4-layer board with through-hole pads in 2-layer flex region + layer-scoped clearance rule: exercises BOTH lands and authoredLands memo isolation!
    const rfProj = Waffle.project("RigidFlexSig"), rfBoard = rfProj.documents.find(d => d.kind === "pcb");
    const rfPolyId = "01900000-0000-7000-8000-000000000401";
    rfBoard.outline = rect(0, 0, 20, 20);
    const rfSt = WaffleStackup.preset(4); delete rfSt.derived;
    for (const l of rfSt.layers) if (l.type === "Plane") l.type = "Signal";
    rfSt.substacks = [{id: "flex", name: "Flex", flex: true, layers: WaffleStackup.flexLayers(["Inner 1", "Inner 2"], rfSt.layers.filter(WaffleStackup.isCopper))}];
    rfSt.regions = [{id: "r1", name: "Rigid", stack: "main", points: rect(0, 0, 10, 20)}, {id: "r2", name: "Flex", stack: "flex", points: rect(10, 0, 20, 20)}];
    rfBoard.stackup = clone(rfSt); WaffleStackup.touch(rfBoard);
    rfBoard.items = [
      {id: "01900000-0000-7000-8000-000000000402", kind: "pad", x: 15, y: 10, w: 2, h: 2, drill: 1, shape: "circle", layer: "Multi", net: "GND"},
      {id: "01900000-0000-7000-8000-000000000404", kind: "pad", x: 12, y: 10, w: 2, h: 2, drill: 1, shape: "circle", layer: "Multi", net: "VCC"},
      P.make(rect(1, 1, 19, 19), {id: rfPolyId, net: "GND", layer: "Top", connectStyle: "relief", removeDeadCopper: false}),
    ];
    rfProj.rules = WaffleRules.create();
    for (const r of rfProj.rules.list) if (r.type === "clearance") r.priority = 5;
    rfProj.rules.list.unshift(
      {id: "01900000-0000-7000-8000-000000000405", type: "clearance", name: "OuterGap", comment: "", enabled: true, priority: 1, gap: 0.4,
        scope: {languageVersion: 1, source: "object where outerLayer"}, scope2: WaffleDesignQueryRecord.selector("all")},
      {id: "01900000-0000-7000-8000-000000000403", type: "polygonConnect", name: "DirectGND", comment: "", enabled: true, priority: 1, style: "direct",
        scope: WaffleDesignQueryRecord.selector("net", "GND"), scope2: WaffleDesignQueryRecord.selector("all")},
    );
    P.apply(rfBoard, new Map(), {project: rfProj, reuse: false});
    const rfShared = {};
    const rfSigA = P.polygonSignatures(rfBoard, new Map(), {project: rfProj});
    const rfSigB = P.polygonSignatures(rfBoard, new Map(), {project: rfProj, mirrorSignatures: new WeakMap(), sharedTable: rfShared});
    ok(rfShared.byMemo.lands.size >= 1 && rfShared.byMemo.authoredLands.size >= 1, "rigid-flex signature exercises both lands and authoredLands memo caches");
    deq([rfSigA, P.inspectCopper(rfBoard, new Map(), {project: rfProj}).state], [rfSigB, "current"]);
    // stackup.bends preserves live bendAngle untouched (and coerced boxed bendAngle on 180° fold); arcShape preserves live sweep untouched
    const bsProj = Waffle.project("BendAndSweep"), bsBoard = bsProj.documents.find(d => d.kind === "pcb");
    bsBoard.stackup = {layers: [{key: "Top", type: "Signal", thickness: 0.035}], bends: [{angle: -90, bendAngle: 12.3456789}, {angle: 180, bendAngle: new Number(-180)}]};
    bsBoard.items = [{id: "01900000-0000-7000-8000-000000000410", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]],
      arc: {kind: "arc", c: [2.5, 0], r: 2.5, start: 0, end: 180, ccw: true, sweep: 77.123456789}}];
    M.quantize(bsProj);
    const bsB = bsProj.documents.find(d => d.kind === "pcb");
    deq([bsB.stackup.bends[0].bendAngle, bsB.stackup.bends[1].angle, bsB.items[0].arc.sweep], [12.3456789, -180, 77.123456789]);
  }
  { // Coerce/validation & hostile inputs parity: strict sheet, bends/arc non-finite, __proto__, Object.create(null), depth 513, colliding surrogate keys, quantizeRaw unsafe ints, half-nm ties & >= 2**36, 1024-byte IDs
    const sProj = Waffle.project("StrictSheet"); sProj.documents.find(d => d.kind === "schematic").sheet = {size: "A4", width: NaN};
    assert.throws(() => M.quantize(sProj), /Invalid decimal quantity/);
    assert.throws(() => M.fromEditor(sProj, {owned: true}), /Invalid decimal quantity/);
    const nProj = Waffle.project("BadDefName", [{id: "01900000-0000-7000-8000-000000000081", name: undefined, symbol: {pins: [], shapes: []}, footprint: {pads: [], shapes: []}}]);
    assert.throws(() => M.quantize(nProj), e => e.code === "invalid-format");
    const pProj = Waffle.project("BadPinId", [{id: "01900000-0000-7000-8000-000000000082", name: "D", symbol: {pins: [{number: "1", x: 0, y: 0, nativeId: "bad\ud800id"}], shapes: []}, footprint: {pads: [], shapes: []}}]);
    assert.throws(() => M.quantize(pProj), e => e.code === "invalid-format");
    // 1024-byte document & library ID rejection matches checkHeader
    const longId = "a".repeat(1025);
    const lDocP = Waffle.project("LongDocId"); lDocP.documents[0].id = longId;
    assert.throws(() => M.quantize(lDocP), e => e.code === "invalid-format");
    const lLibP = Waffle.project("LongLibId", [{id: longId, name: "D", symbol: {pins: [], shapes: []}, footprint: {pads: [], shapes: []}}]);
    assert.throws(() => M.quantize(lLibP), e => e.code === "invalid-format");
    const makeCoerce = () => {
      const p = Waffle.project("CoerceNonFinite"), b = p.documents.find(d => d.kind === "pcb");
      b.stackup = {layers: [{key: "Top", type: "Signal", thickness: 0.035}], bends: [{angle: NaN, bendAngle: Infinity}]};
      b.pcbDrawing = {note: new String("a\ud800b"), wrapped: {toJSON: () => "c\ud800d"}, ["k\ud800"]: {toJSON: () => undefined}};
      b.bodies3d = [{arc: {kind: "arc", c: [0, 0], r: Infinity, start: NaN, end: 90}}];
      return p;
    };
    const r0 = F.textRepairs(); M.quantize(makeCoerce()); const rQ = F.textRepairs() - r0;
    const r1 = F.textRepairs(); M.fromEditor(makeCoerce()); const rF = F.textRepairs() - r1;
    eq(rQ, rF);
    // Own __proto__, Object.create(null), non-colliding renamed surrogate key, half-nm ties & |exact| >= 2**36 parity
    const makeHostile = () => {
      const p = Waffle.project("HostileParity"), b = p.documents.find(d => d.kind === "pcb");
      p.id = "01900000-0000-7000-8000-000000000500"; b.id = "01900000-0000-7000-8000-000000000501";
      const extObj = Object.create(null); extObj.ok = 7; extObj["k\ud800"] = "v\ud800";
      const protoItem = {id: "01900000-0000-7000-8000-000000000502", kind: "track", layer: "Top", width: 0.0000025, points: [[0.0000035, -0.0000025], [70000.0000004, 0]], "x-ext": extObj};
      Object.defineProperty(protoItem, "__proto__", {value: 42, writable: true, enumerable: true, configurable: true});
      b.items = [protoItem];
      return p;
    };
    const hA = makeHostile(), hB = makeHostile();
    const hr0 = F.textRepairs(), hExQ = M.quantize(hA), hRepQ = F.textRepairs() - hr0;
    const hExW = U.exactWriter(), hr1 = F.textRepairs();
    const {reopened: hRe} = reopenFromEditor(hB, {exact: hExW});
    const hRepF = F.textRepairs() - hr1;
    const hQI = hA.documents.find(d => d.kind === "pcb").items[0], hFI = hRe.documents.find(d => d.kind === "pcb").items[0];
    deq([hExQ, hRepQ, hQI.width, hQI.points, Object.getOwnPropertyDescriptor(hQI, "__proto__")?.value],
      [hExW.text(), hRepF, hFI.width, hFI.points, 42]);
    // Colliding surrogate keys throw invalid-format
    for (const badObj of [{["k\ud800"]: 1, ["k\ud801"]: 2}, {["k\ud800"]: 1, ["k\ufffd"]: 2}]) {
      const bp = Waffle.project("CollideSurr"); bp.documents[0].items = [{id: "01900000-0000-7000-8000-000000000510", kind: "wire", points: [[0, 0], [1, 0]], "x-bad": badObj}];
      assert.throws(() => M.quantize(bp), e => e.code === "invalid-format");
    }
    // quantizeRaw strict unsafe ints / non-finite / function / symbol & throwing toJSON
    for (const badVal of [1.5, 2 ** 53, NaN, Infinity, () => 1, Symbol("s")]) {
      const bp = Waffle.project("BadRaw"); bp.documents[0].items = [{id: "01900000-0000-7000-8000-000000000511", kind: "wire", points: [[0, 0], [1, 0]], "x-bad": badVal}];
      assert.throws(() => M.quantize(bp), e => e.code === "invalid-format");
    }
    const tjProj = Waffle.project("ThrowToJSON"); tjProj.documents[1].pcbDrawing = {bad: {toJSON() { throw Error("boom-toJSON"); }}};
    assert.throws(() => M.quantize(tjProj), /boom-toJSON/);
    // MAX_DEPTH = 512 (depth 513 throws across quantize, quantizeRaw, quantizeVector, and $literal extraDepth)
    const nest = (d, leaf) => { let cur = leaf; for (let i = 0; i < d; i++) cur = {a: cur}; return cur; };
    for (const [field, val] of [["x-deep", nest(513, 1)], ["meta", nest(512, 1)], ["meta", nest(511, {$literal: 1})], ["points", (() => { let a = [1, 2]; for (let i = 0; i < 512; i++) a = [a]; return a; })()]]) {
      const dp = Waffle.project("Deep"); dp.documents[0].items = [{id: "01900000-0000-7000-8000-000000000512", kind: "wire", points: [[0, 0], [1, 0]], [field]: val}];
      assert.throws(() => M.quantize(dp), e => e.code === "invalid-format", "depth 513 must throw on " + field);
    }
  }
  { // Atomic rollback: nested subdocuments, footprint pads, mid-points NaN, late manifest throw with textRepairs, and post-tableItem doc throw
    const cleanPcb = Waffle.project("RollbackSettings"), pDoc = cleanPcb.documents.find(d => d.kind === "pcb");
    pDoc.stackup = {layers: [{key: "Top Layer", type: "Signal", thickness: 0.035}]};
    const throwingDoc = {...Waffle.sheet("schematic", "Bad"), items: [{id: "01900000-0000-7000-8000-000000000077", kind: "wire", points: [[1.1111116, -0], [2, 0]], net: "A\ud800B", zBad: 1n}]};
    cleanPcb.documents.push(throwingDoc);
    const badItem = throwingDoc.items[0], repBefore = F.textRepairs();
    assert.throws(() => M.quantize(cleanPcb));
    deq([pDoc.stackup.layers[0].key, Object.hasOwn(pDoc, "layerSpellings"), badItem.net, Object.is(badItem.points[0][1], -0), F.textRepairs()],
      ["Top Layer", false, "A\ud800B", true, repBefore]);
    const cleanDef = {id: "01900000-0000-7000-8000-000000000070", name: "D",
      symbol: {pins: [], shapes: []}, footprint: {pads: [{number: "1", x: 0.0000004, y: 0, w: 1, h: 1, shape: "rect", layer: "F.Cu"}], shapes: []}};
    const throwingDef = {id: "01900000-0000-7000-8000-000000000071", name: undefined, symbol: {pins: [], shapes: []}, footprint: {pads: [], shapes: []}};
    const libProj = Waffle.project("RollbackLib", [cleanDef, throwingDef]);
    const origPads = cleanDef.footprint.pads, origPad0 = origPads[0];
    assert.throws(() => M.quantize(libProj));
    deq([cleanDef.footprint.pads, cleanDef.footprint.pads[0], cleanDef.footprint.pads[0].layer, cleanDef.footprint.pads[0].x, Object.hasOwn(cleanDef.footprint.pads[0], "nativeId"), Object.hasOwn(cleanDef, "layerSpellings")],
      [origPads, origPad0, "F.Cu", 0.0000004, false, false]);
    // Subdocuments rollback (bodyModels[1] throws after [0] quantized) & mid-array points NaN rollback
    const subProj = Waffle.project("RollbackSub"), subB = subProj.documents.find(d => d.kind === "pcb");
    const bm0 = {file: "/dir/a\ud800.step", offset: [0.0000004, 0, 0]}, bm1 = {file: "b.step", model: {sha256: "bad"}};
    subB.bodyModels = [bm0, bm1];
    assert.throws(() => M.quantize(subProj));
    deq([bm0.file, bm0.offset[0]], ["/dir/a\ud800.step", 0.0000004]);
    const ptProj = Waffle.project("RollbackPoints"), ptS = ptProj.documents[0];
    const ptsArr = [[1.1111116, -0], [NaN, 0]];
    ptS.items = [{id: "01900000-0000-7000-8000-000000000520", kind: "wire", points: ptsArr}];
    assert.throws(() => M.quantize(ptProj));
    deq([ptsArr[0][0], Object.is(ptsArr[0][1], -0)], [1.1111116, true]);
    // Late manifest throw rolls back direct F.textRepairs() increments from tableItem createDocument AND leaves caller doc items untouched
    const lateProj = Waffle.project("Late\ud800Throw");
    const lateTbl = {id: "01900000-0000-7000-8000-000000000521", kind: "textframe", x: 1.0000004, y: 0, w: 20, h: 10, text: "T\ud800", widget: {type: "table", state: WaffleTableData.create(2, 2)}};
    lateProj.documents[0].items = [lateTbl];
    lateProj.documents[1].items = [{id: "01900000-0000-7000-8000-000000000522", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [1, 0]], net: "N\ud800"}];
    lateProj.savedViews = [{id: "bad-view-id", name: ""}];
    const lateRep0 = F.textRepairs();
    assert.throws(() => M.quantize(lateProj));
    deq([F.textRepairs(), lateTbl.x, lateTbl.text, lateProj.documents[1].items[0].net], [lateRep0, 1.0000004, "T\ud800", "N\ud800"]);
  }
}
require("../support/async-suite.cjs")(async () => {
  await savedNamesAndValues(); nativeSchematicFields();
  const unkeyed = {format: "atrium", version: 1, name: "Unkeyed", library: [], documents: [{kind: "schematic", name: "Sheet", grid: 1.2700004, outline: [], notes: [],
    items: [{kind: "netlabel", x: 0.00000254, y: 0, text: "NET"}, {kind: "textframe", x: 0.00000254, y: 0, text: "x^2", math: true, w: 2, h: 1}]}]};
  const first = M.fromEditor(unkeyed), second = M.fromEditor(unkeyed), firstDoc = M.document(first.files[1].file);
  const assigned = [first.manifest.header.id, firstDoc.id, ...firstDoc.items.map(i => i.id)];
  ok(assigned.every(WaffleUUID.isV7) && first.manifest.header.id !== second.manifest.header.id && firstDoc.id !== M.document(second.files[1].file).id);
  const canSheet = M.parse(F.serialize(first.files[1].file)), reopened = M.document(canSheet), [sProof, ...iProofs] = first.residuals;
  const settings = canSheet.records().find(r => r.kind === "documentSettings"), precision = first.residuals[1], {nativeValue, recordKind, ...oldProof} = precision;
  deq([unkeyed.documents[0].id, [reopened.id, ...reopened.items.map(i => i.id)], first.residuals.map(p => p.recordKind), sProof.id, sProof.property, sProof.nativeValue,
    precision.nativeValue, precision.fingerprint], [undefined, assigned.slice(1), ["documentSettings", "netlabel", "math"], canSheet.header.id, "/grid", settings.value.grid, 3,
    F.sha256(utf8(F.canonical({owner: precision.owner, id: precision.id, property: precision.property, value: precision.nativeValue})))]);
  assert.notEqual(settings.id, sProof.id); for (const pr of iProofs) eq(pr.recordKind, canSheet.get(pr.id).kind);
  const pField = (file, idx = 0) => { const r = file.get(precision.id); return {owner: file.header.id, id: r.id, recordKind: r.kind, property: "/at/" + idx, value: r.at[idx], unit: "nm"}; };
  const exactLen = {unit: "nm", numerator: "127", denominator: "50"};
  const chKind = F.edit(canSheet, {put: [{...canSheet.get(precision.id), kind: "offsheet"}]}), edSheet = F.edit(canSheet, {put: [{...canSheet.get(precision.id), at: [4, 0]}]});
  deq([M.restoreResidual(pField(canSheet), precision), M.restoreResidual(pField(canSheet), oldProof), edSheet.get(precision.id).at], [exactLen, exactLen, [4, 0]]);
  for (const [f, pr] of [[{...pField(canSheet), recordKind: undefined}, precision], [pField(chKind), precision], [pField(canSheet, 1), precision],
    [{...pField(canSheet), unit: "nanodeg"}, precision], [{...pField(canSheet), owner: "another-canvas"}, precision], [{...pField(canSheet), id: "generated-image-bounds"}, precision],
    [pField(edSheet), oldProof], ...[{denominator: "0"}, {nativeValue: nativeValue + 1}, {recordKind: ""}, {recordKind: null}, {numerator: "-1", denominator: "2"},
      {numerator: "1", denominator: "1"}].map(bad => [pField(canSheet), {...precision, ...bad}])]) eq(M.restoreResidual(f, pr), null);
  const evenTie = {...pField(canSheet), value: 2};
  deq(M.restoreResidual(evenTie, {...precision, nativeValue: 2, numerator: "1", denominator: "2",
    fingerprint: F.sha256(utf8(F.canonical({owner: evenTie.owner, id: evenTie.id, property: evenTie.property, value: 2})))}), {unit: "nm", numerator: "5", denominator: "2"});
  const {project, credit} = authoredDesign(), root = M.fromEditor(project), fileOf = k => root.files.find(m => m.file.header.kind === k).file;
  const board = fileOf("pcb"), sheet = fileOf("schematic"), panel = fileOf("panel"), panelEdit = M.document(panel);
  panelEdit.panel.cells[0].x += 1; const editedPanel = F.applyDelta(panel, M.documentEdits(panel, panelEdit, {settings: true}));
  deq([board.get("p1").at, board.get("p1").angle, M.document(board).items[0], sheet.get("label").at[0], sheet.get("formula").kind, sheet.get("formula").em,
    M.document(sheet).items.find(i => i.id === "formula").text, M.document(sheet).items.find(i => i.id === "frame").role, sheet.get("one").x, sheet.get("one").name,
    sheet.get("one").asset, fileText(sheet).includes("base64,"), M.documentDependencies(sheet, {itemIds: ["one"]}).assets.map(r => r.ownerId),
    M.documentDependencies(sheet, {itemIds: ["label"]}), M.document(fileOf("drawing")).drawing, M.document(panel).panel, editedPanel.changedRows,
    M.document(editedPanel.file).panel.cells[0].x, M.block(fileOf("block")).size, M.library(fileOf("library")).source, fileText(fileOf("library")).includes("/opaque/host-only"),
    M.library(M.createLibrary({...M.library(fileOf("library")), name: "Edited"})).source, root.models.length, root.models[0].path.endsWith(".step.gz"),
    fileText(board).includes("ISO-10303-21"), M.document(board).bodyModels[0].model.sha256, M.document(board, {modelText: () => "STEP"}).bodyModels[1].stepText],
  [[1250000, 7500000], 270e9, project.documents[1].items[0], 1270000, "math", 1100000, "\\frac12", "frame", 4e6, "Image.png", sheet.get("two").asset, false,
    ["one"], {libraries: [], assets: []}, project.documents[2].drawing, project.documents[3].panel, 1, 2, [12, 4], credit, false, credit, 1, true, false,
    M.document(board).bodyModels[1].model.sha256, "STEP"]); match(root.modelDiagnostics[0].name, /unresolved/);
  const png = sheet.get("one").asset, pdf = {sha256: F.sha256(utf8("%PDF clip origin")), mediaType: "application/pdf", byteLength: 16};
  const placed = {kind: "image", id: "clip", asset: png, name: "Clip.png", extent: [1, 1], x: 1, y: 2, w: 3, h: 4, clip: {source: pdf, name: "Spec.pdf", page: 2, region: [0, 0, 1e6, 1e6]}};
  const mark = {kind: "imageMarkup", id: "mark", imageId: "clip", at: [5e5, 37e4], to: [8e5, 88e4], width: 3000};
  const stroke = {kind: "inkStroke", id: "stroke", points: [[0.5, -0.25, 128], [1.5, 0.75, 220]], width: 0.2};
  const widget = {kind: "textframe", id: "widget", text: "Fallback", x: 1, y: 2, w: 3, h: 4,
    widget: {type: "sample", state: {at: [5000, 6000], width: 8000}, fallback: {type: "image", assetRef: png, alt: "Fallback"}}};
  const attached = F.applyDelta(sheet, M.documentEdits(sheet, undefined, {put: [placed, mark, stroke, widget]})).file;
  const opened = M.document(M.parse(F.serialize(attached)), {nativeAssets: true});
  deq([new Set(M.ownerDependencies(placed).map(m => m.sha256)), M.ownerDependencies(placed, {purpose: "display"}).map(m => m.sha256), M.ownerDependencies(widget).map(m => m.sha256),
    sheet.get("clip"), attached.get("mark").at, attached.get("mark").width, attached.get("stroke").points[0], attached.get("widget").widget.state,
    opened.items.find(i => i.id === "mark"), opened.items.find(i => i.id === "stroke"), opened.items.find(i => i.id === "clip").src,
    M.documentDependencies(attached, {itemIds: ["clip"]}).assets.map(a => a.sha256), M.dependencies(attached).some(r => r.sha256 === pdf.sha256)],
  [new Set([png.sha256, pdf.sha256]), [png.sha256], [png.sha256], undefined, mark.at, mark.width, [5e5, -25e4, 128], widget.widget.state, mark, stroke, undefined, [png.sha256], true]);
  for (const file of [board, attached, fileOf("drawing"), panel]) {
    let trav = 0; const comb = M.documentWithDependencies({...file, projectedRecords() { trav++; return file.projectedRecords(); }}, {nativeAssets: true});
    deq([trav, comb.owner, comb.dependencies], [1, M.document(file, {nativeAssets: true}), M.documentDependencies(file)]);
  }
  const future = F.create({kind: "pcb", id: "future-board", formatVersion: "2.2"}, [{kind: "futureGeometry", id: "hidden", def: "unknown-part", asset: png},
    {kind: "track", id: "path", order: "A", points: [[1e6, -2e6], [3e6, 4e6]],
      extra: JSON.parse('{"__proto__":{"futureField":"retained"},"constructor":"data","nested":{"$literal":{"$number":"2.5"}}}')}], M.readOptions("pcb", "future-board"));
  const combF = M.documentWithDependencies(future), {extra} = combF.owner.items[0];
  deq([combF.dependencies, combF.owner.items.map(i => i.id), combF.owner.items[0].points, Object.hasOwn(combF.owner.items[0], "order"), Object.getPrototypeOf(extra) === Object.prototype,
    Object.hasOwn(extra, "__proto__"), extra.__proto__, extra.nested, extra.constructor, future.get("hidden").asset.sha256],
  [{libraries: [], assets: []}, ["path"], [[1, -2], [3, 4]], false, true, true, {futureField: "retained"}, {$number: "2.5"}, "data", png.sha256]);
  let current = board; const live = M.document(board);
  for (const dx of [0.127, 0.127]) {
    live.items[0].x += dx; const ch = F.applyDelta(current, M.documentEdits(current, live, {put: [live.items[0]]}));
    deq([ch.changedRows, ch.splices.length, ch.headerChanged], [1, 1, false]); assert.strictEqual(ch.file.get("track"), board.get("track")); current = ch.file;
  }
  const added = F.applyDelta(current, M.documentEdits(current, live, {put: [{kind: "track", id: "t2", points: [[1, 2], [2, 2]], width: 0.15}]}));
  deq([added.changedRows, added.splices[0].remove, M.document(added.file).items.at(-1).id], [1, 0, "t2"]);
  const files = new Map([...root.files.map(m => [m.path, F.serialize(m.file)]), ...root.assets.map(a => [a.path, a.bytes]), ...root.models.map(m => [m.path, m.raw])]);
  const read = p => files.get(p), verified = await verifyId(root.manifest, read);
  { // Closure + zip archive + CRC failure
    const gz = new Map(files); for (const m of root.models) gz.set(m.path, WaffleFormat2Models.encode(m.raw));
    const rec = {path: "Print.waffle", bytes: F.serialize(root.manifest)}, rf = p => gz.has(p) ? {path: p, bytes: gz.get(p)} : undefined, calls = [], rb = ps => (calls.push(ps), ps.map(rf));
    const saved = await E.create().run({op: "closure", record: rec, full: true, read: rf, readBatch: rb});
    const oracle = await C.verify(root.manifest, p => gz.get(p), {verifyModel: WaffleFormat2Models.decode});
    deq([saved.sha256, saved.members], [oracle.sha256, oracle.members]);
    for (const ref of M.manifest(root.manifest).members) { const b = gz.get(ref.path);
      if (ref.kind === "library") deq(saved.project.library.find(d => d.id === ref.id), M.library(M.parse(b)));
      else if (F.documentSuffix[ref.kind]) deq(saved.project.documents.find(d => d.id === ref.id), M.document(M.parse(b), {name: ref.name})); }
    ok(calls.some(ps => ps.length > 1) && calls.every(ps => ps.length <= 8));
    const mp = root.models[0].path, arch = () => E.create().run({op: "archiveSaved", record: rec, read: rf, readBatch: rb, strictModels: true});
    const zipped = Z.zipDirectory((await arch()).bytes), archived = await Z.extract(zipped, (await zipped.projects())[0], Z.verifyClosure);
    deq([archived.version, archived.files.get(mp)], [oracle.sha256, gz.get(mp)]);
    const bad = gz.get(mp).slice(); bad[bad.length - 8] ^= 1; gz.set(mp, bad);
    await rejectsAll([[() => E.create().run({op: "closure", record: rec, full: true, read: rf, readBatch: rb}), /CRC32/], [arch, /CRC32/]]);
    gz.set(mp, WaffleFormat2Models.encode(root.models[0].raw));
    // Injected loadModelCodec callback (on demand) and exact missing-codec error when absent.
    const realModels = globalThis.WaffleFormat2Models, mRef = root.models[0].ref, mBytes = gz.get(mp), rawModel = root.models[0].raw;
    await withGlobals({WaffleFormat2Models: undefined}, async () => {
      const noCodec = /The native 3D model codec is unavailable\./;
      const bare = E.create(), nullCb = E.create({loadModelCodec: () => null});
      await nullCb.run({op: "manifest", record: rec});
      const plainSheet = (id, name) => ({id, kind: "schematic", name, owner: {...Waffle.sheet("schematic", name), id}, put: [], remove: []});
      const modelLib = {id: "def-3d", kind: "library", name: "Part3D", owner: {id: "def-3d", name: "Part3D", symbol: {pins: [], shapes: []},
        footprint: {name: "P3D", pads: [], shapes: [], model3d: {file: "box.step", stepText: STEP_MIN}}}, put: [], remove: []};
      // Plain non-3D save succeeds even when loadModelCodec returns null; saving a 3D model still throws.
      const nullPlain = await nullCb.run({op: "plan", changes: [plainSheet("plain-null", "PlainNull")], attachments: []});
      ok(nullPlain.plan.some(r => r.path === "PlainNull.wsch"));
      await rejectsAll([
        [() => bare.run({op: "convert", project, manifest: "Print.waffle"}), noCodec],
        [() => bare.run({op: "readModel", modelRef: mRef, read: rf}), noCodec],
        [() => bare.run({op: "draftBinary", record: {path: mp, bytes: mBytes}, asset: {kind: "model", sha256: mRef.sha256, byteLength: mRef.byteLength}}), noCodec],
        [() => bare.run({op: "closure", record: rec, full: true, read: rf, readBatch: rb}), noCodec],
        [() => bare.run({op: "archiveSaved", record: rec, read: rf, readBatch: rb, strictModels: true}), noCodec],
        [() => nullCb.run({op: "readModel", modelRef: mRef, read: rf}), noCodec],
        [() => nullCb.run({op: "plan", changes: [modelLib], attachments: []}), noCodec],
      ]);
      // Custom non-global codec: plain saves probe decode-only at most once and never request encode; 3D save requests encode=true.
      const seen = [], injected = E.create({loadModelCodec: encode => (seen.push(encode), realModels)});
      const opened = await injected.run({op: "manifest", record: rec});
      const sheetRef = opened.members.find(r => r.id === "sheet");
      await injected.run({op: "owner", record: rf(sheetRef.path), ref: sheetRef});
      deq(seen, []);
      await injected.run({op: "plan", changes: [plainSheet("plain-1", "PlainOne")], attachments: []});
      await injected.run({op: "plan", changes: [plainSheet("plain-2", "PlainTwo")], attachments: []});
      deq(seen, [false]);
      const modelPlan = await injected.run({op: "plan", changes: [modelLib], attachments: []});
      ok(modelPlan.payloads.some(p => p.path === mp));
      deq(seen, [false, true]);
      deq([...(await injected.run({op: "readModel", modelRef: mRef, read: rf})).bytes], [...rawModel]);
      deq(seen, [false, true, false]);
      const draftBin = await injected.run({op: "draftBinary", record: {path: mp, bytes: mBytes}, asset: {kind: "model", sha256: mRef.sha256, byteLength: mRef.byteLength}});
      deq([...E.bytesOf({data: draftBin})], [...rawModel]);
      deq(seen, [false, true, false, false]);
      const closed = await injected.run({op: "closure", record: rec, full: true, read: rf, readBatch: rb});
      deq(closed.sha256, oracle.sha256);
      deq(seen, [false, true, false, false, false]);
      await injected.run({op: "convert", project: {...project, revisions: undefined}, manifest: "Print.waffle"});
      deq(seen, [false, true, false, false, false, true]);
      // Throwing loadModelCodec propagates its own error unmasked; a transient failure on probe does not poison retries.
      const failing = E.create({loadModelCodec() { throw Error("custom codec loader failure"); }});
      await assert.rejects(() => failing.run({op: "readModel", modelRef: mRef, read: rf}), /custom codec loader failure/);
      let flakyCalls = 0;
      const flaky = E.create({loadModelCodec(encode) { flakyCalls++; if (flakyCalls === 1) throw Error("transient codec load"); return realModels; }});
      await flaky.run({op: "manifest", record: rec});
      await assert.rejects(() => flaky.run({op: "plan", changes: [plainSheet("plain-retry", "PlainRetry")], attachments: []}), /transient codec load/);
      await flaky.run({op: "plan", changes: [plainSheet("plain-retry", "PlainRetry")], attachments: []});
      await flaky.run({op: "plan", changes: [plainSheet("plain-after", "PlainAfter")], attachments: []});
      eq(flakyCalls, 2);
      // Void loadModelCodec that populates globalThis.WaffleFormat2Models and returns undefined works.
      const voidLoader = E.create({loadModelCodec() { globalThis.WaffleFormat2Models = realModels; }});
      deq([...(await voidLoader.run({op: "readModel", modelRef: mRef, read: rf})).bytes], [...rawModel]);
    });
    // Missing WaffleFormat2Closure throws an explicit error on full closure.
    await withGlobals({WaffleFormat2Closure: undefined}, async () => {
      await assert.rejects(() => E.create().run({op: "closure", record: rec, full: true, read: rf, readBatch: rb}), /Project closure verification support is not loaded\./);
    });
  }
  { // Accelerated async digests + proveModels + fallback + abort
    const sp = M.manifest(root.manifest).members.find(r => r.id === "sheet").path, members = new Map(files), sh = M.parse(members.get(sp));
    const exp = F.serialize(F.edit(sh, {put: [{...sh.get("frame"), text: "independent member".repeat(8192)}]})), g = new Uint8Array(exp.length + 8);
    g.fill(127); g.set(exp, 4); members.set(sp, g.subarray(4, -4));
    const r2 = p => members.get(p), rb = ps => ps.map(r2), expected = await verifyId(root.manifest, r2, {readBatch: rb});
    const shaMod = globalThis.WaffleSHA256, sha = globalThis.crypto?.subtle?.digest ? shaMod.bytesAsync : async v => F.sha256(v);
    let calls = 0; const opts = {readBatch: rb, accelerateDigests: true}, ov = globalThis.crypto?.subtle ? {} : {crypto: {subtle: {}}};
    await withGlobals({...ov, WaffleSHA256: {...shaMod, async bytesAsync(v) { calls++; return sha(v); }}}, async () => {
      deq(await verifyId(root.manifest, r2, opts), expected); eq(calls, 1);
      const proved = (ps, refs) => ps.map((p, i) => { const raw = r2(p); if (refs[i].kind !== "model") return raw; const s = F.sha256(raw);
        return {path: p, sha256: s, length: raw.length, model: {sha256: s, byteLength: raw.length}}; });
      deq(await C.verify(root.manifest, r2, {...opts, readBatch: proved, proveModels: true, verifyModel() { throw Error("unused"); }}), expected); eq(calls, 2);
      globalThis.WaffleSHA256 = {...shaMod, async bytesAsync() { calls++; throw Error("Web Crypto unavailable"); }}; deq(await verifyId(root.manifest, r2, opts), expected); eq(calls, 3);
      const ctrl = new AbortController(); globalThis.WaffleSHA256 = {...shaMod, async bytesAsync(v) { ctrl.abort(Error("Cancelled during digest")); return sha(v); }};
      await assert.rejects(verifyId(root.manifest, r2, {...opts, signal: ctrl.signal}), /Cancelled during digest/);
    });
  }
  await checkRevisions(root, project, read, verified);
  { // Legacy release fixture
    const dir = path.join(__dirname, "../fixtures/format-2/instrument"), legacy = M.parse(fs.readFileSync(dir + "/Instrument.waffle")), rd = M.manifest(legacy);
    deq([M.releaseDescriptors(rd.releases).map(r => r.letter), rd.project.revisions, rd.revisionPacks], [["A"], undefined, []]);
    ok(M.snapshot(M.parse(fs.readFileSync(dir + "/" + M.assetPath(rd.releases[0].snapshot)), {kind: "snapshot"})).members.some(m => m.fileKind === "pcb"));
    const edit = M.manifestEdits(legacy, {...rd.project, revision: {...rd.project.revision, notes: "edited"}}); ok(edit.put.every(r => r.kind === "projectSetting") && !edit.remove.length);
  }
  const working = root.files.find(m => m.file === board), library = root.files.find(m => m.file.header.kind === "library"), schematic = root.files.find(m => m.file === sheet);
  const toEarlier = ({file}) => { const a = [...file.records()].find(r => r.kind === "modelAlias" && r.value.id === "model1"); ok(WaffleUUID.isV7(a?.id));
    return F.edit(file, {remove: [a.id], put: [{...a, id: a.value.id}]}); };
  const earlierBoard = toEarlier(working), earlierLib = toEarlier(library); files.set(working.path, F.serialize(earlierBoard)); files.set(library.path, F.serialize(earlierLib));
  const earlier = await verifyId(root.manifest, read);
  deq([earlier.members.length, earlier.members.find(m => m.path === working.path).sha256, earlier.members.find(m => m.path === library.path).sha256,
    M.document(earlierBoard).bodyModels[0].id, M.library(earlierLib).footprint.bodyModels[0].model],
  [verified.members.length, F.sha256(read(working.path)), F.sha256(read(library.path)), "model1", M.document(earlierBoard).bodyModels[0].model]);
  for (const id of ["model1", "p1"]) {
    files.set(schematic.path, F.serialize(F.edit(sheet, {put: [{...sheet.get("label"), id}]}))); await assert.rejects(verifyId(root.manifest, read), /Duplicate live object ID/);
  }
  files.set(schematic.path, F.serialize(sheet)); files.set(working.path, F.serialize(F.edit(earlierBoard, {put: [{...earlierBoard.get("model1"), id: "board/modelAlias/model1"}]})));
  await assert.rejects(verifyId(root.manifest, read), /Duplicate model alias/); files.set(library.path, F.serialize(library.file)); files.set(working.path, F.serialize(current));
  assert.notEqual((await verifyId(root.manifest, read)).sha256, verified.sha256);
  for (const pack of M.manifest(root.manifest).revisionPacks) eq(F.sha256(read(M.assetPath(pack))), pack.sha256);
  const futureRef = {kind: "document", id: "wave", docKind: "waveform", name: "Scope", path: "Scope.wwave"};
  const opaqueBytes = utf8('{"kind":"waveform","formatVersion":"2.1","id":"wave"}\n{"kind":"trace","id":"future"}\n'); files.set(futureRef.path, opaqueBytes);
  const futMan = F.create({...root.manifest.header, formatVersion: "2.1"}, [...root.manifest.records(), futureRef]);
  eq((await verifyId(futMan, read)).members.find(m => m.path === futureRef.path).sha256, F.sha256(opaqueBytes));
  const missing = M.assetPath(sheet.get("one").asset), savedAsset = files.get(missing); files.delete(missing);
  await assert.rejects(verifyId(root.manifest, read), /Missing project member/); files.set(missing, savedAsset);
  await assert.rejects(C.verify(root.manifest, read, {verifyModel: () => utf8("wrong model")}), /failed verification/);
  const impIdx = {kind: "importIndex", id: "imports", path: ".waffle/imports/" + "a".repeat(64) + "/bindings-imports.json"};
  eq(fileText(M.detachImports(F.edit(root.manifest, {put: [impIdx]}), ["imports"])), fileText(root.manifest));
  await checkQuantizeAndPhaseA(); checkQuantizeParity(); console.log("format-2-model: owner, asset, release and closure checks passed");
});
