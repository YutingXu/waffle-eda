"use strict";
// Saved views: typed records, camera/layer/filter resolution, batch PDF export, capture/rename deltas, opaque extension fields.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {loadApp, clone, withGlobals, checkThrows} = require("../support/project-test.cjs");
loadApp("uuid-v7", "model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "design-query-record", "link-record", "saved-views", "parts", "sch-objects", "pcb-appearance", "net-intent",
  "signals", "rules", "design-query", "query", "butter-query-service", "proposal", "butter", "drawing", "saved-view-commands");
const F = WaffleFormat2, M = WaffleFormat2Model, V = WaffleSavedViews, B = WaffleButter, P = WaffleProposal;
const dir = path.join(__dirname, "../fixtures/butter-acceptance/saved-views"), read = n => fs.readFileSync(path.join(dir, n));
const manifest = M.parse(read("Saved-view study.waffle")), {project, members} = M.manifest(manifest);
for (const m of members) if (["pcb", "schematic", "drawing", "panel", "library"].includes(m.kind)) {
  const file = M.parse(read(m.path)); if (m.kind === "library") project.library.push(M.library(file)); else project.documents.push(M.document(file, {name: m.name}));
}
const descriptor = require("../../app/shell/commands-keymap/descriptors/saved-views.json"), [copper, schematic] = project.savedViews;
const command = (name, args, ctx = {}) => B.invoke("savedViews", descriptor.commands.find(s => s.id === name), args,
  {project, source: "mcp", revision: 1, scope: project, ...ctx}, (r, {ops, file, commit}) => (commit(), {...r, ops, file}));
async function exportBatch() {
  const id = n => "018cc251-f400-7000-8000-" + String(9900 + n).padStart(12, "0"); let reads = 0, spare = 0, jobs, outputVariant;
  const board = project.documents.find(d => d.id === copper.documentId), drawing = project.documents.find(d => d.kind === "drawing");
  const dense = {...board, items: Array.from({length: 1000}, (_, n) => ({get id() { reads++; return "item-" + n; }}))};
  const unrelated = {id: "unrelated-sheet", kind: "schematic", get items() { spare++; return []; }}; const frame = drawing.drawing.views[0].id, {filter: _f, ...record} = copper;
  const views = [...Array.from({length: 24}, (_, n) => ({...record, id: id(n), name: "Page " + n, selection: ["item-" + (999 - n), "removed-" + n, "item-5"]})),
    ...[24, 25].map(n => ({...schematic, id: id(n), name: "Drawing " + n, documentId: drawing.id, selection: n === 24 ? [frame, "deleted-drawing-object"] : [frame]}))];
  const synthetic = {...project, savedViews: views, documents: [dense, drawing, unrelated]}, ids = views.map(v => v.id).reverse();
  await withGlobals({WafflePrint: {prepareDocument(src, opts, _prov, consume) {
    assert.deepEqual([opts.color, opts.attachments], ["mono", false]); outputVariant = src.activeVariant; jobs = opts.presentation;
    return consume({pages: jobs.map(j => ({viewId: j.id, title: j.title, doc: j.documentId, w: 600, h: 450})),
      notes: ["Prepared print receipt"], links: jobs.length, bytes: () => new Uint8Array([1])});
  }}}, async () => {
    const args = {ids, color: "mono"}, ctx = {project: synthetic, mode: "write", allowWrite: true};
    assert.deepEqual([(await command("export-pdf", args, {project: synthetic})).result.viewIds, reads], [ids, 0]); const receipt = await command("export-pdf", args, ctx);
    assert.deepEqual([reads, spare, receipt.result.pages.map(p => p.id), receipt.result.notes.length, receipt.result.notes.at(-1), receipt.file.binary],
      [dense.items.length, 0, ids, 26, "Prepared print receipt", true]);
    assert.deepEqual(jobs.map(({title, camera, uri, ...j}) => ({...j, camera: V.camera(camera)})), ids.map(vid => V.resolve(synthetic, vid)));
    assert.deepEqual([jobs.slice(0, 2).map(j => j.selection), jobs[0].uri, outputVariant],
      [[[frame], [frame]], WaffleLinkRecord.format({projectId: synthetic.id, objectId: id(25)}), synthetic.activeVariant]);
    dense.items[dense.items.length - 1] = {id: "replacement"}; await command("export-pdf", args, {...ctx, project: {...synthetic, activeVariant: "Assembly Lite"}});
    assert.deepEqual([jobs.at(-1).missingSelection, outputVariant], [["item-999", "removed-0"], "Assembly Lite"]);
  });
}
async function main() {
  assert.deepEqual([manifest.header.formatVersion, manifest.header.requires, WaffleUUID.isV7(copper.id), copper.camera, V.camera(V.restore(copper.camera)),
    V.resolve(project, copper.id).missingSelection, V.resolve(project, copper.id).status],
    ["2.1", undefined, true, {center: [5, 4], flipped: true, referenceScale: 40, rotationRadians: .125, scale: 45}, copper.camera, [], "partial"]);
  const exact = command("apply", {id: copper.id}).result;
  assert.deepEqual([exact.status, exact.filter.rows, exact.selection, exact.netHighlight, exact.layers, exact.camera,
    command("apply", {id: "018cc251-f400-7000-8000-000000000004"}).result.status],
    ["ready", [{id: "run"}], ["run"], "SENSE", {active: "Top", hidden: ["Bottom"], mode: "single"}, copper.camera, "missing-view"]);
  const named = await WaffleQueryService.save({name: "Top copper", query: copper.filter.scope.source, scope: {documentId: "board"}},
    {project, enabled: true, revision: 1, yieldTask: () => Promise.resolve()});
  assert.equal(named.result.status, "complete");
  const namedPrj = {...project, savedQueries: [named.result.record], savedViews: [{...copper, filter: {...copper.filter, scope: {savedQueryId: named.result.record.id}}}, schematic]};
  const dis = command("apply", {id: copper.id}, {project: namedPrj, enabled: () => false}).result;
  const en = (await command("apply", {id: copper.id}, {project: namedPrj, enabled: k => k === "query"})).result;
  assert.deepEqual([dis.status, dis.filter.status, en.status, en.filter.rows.map(r => [r.documentId, r.id])], ["partial", "disabled", "ready", [["board", "run"]]]);
  const copy = clone(project), board = copy.documents.find(d => d.id === copper.documentId);
  board.items = board.items.filter(i => i.id !== "run"); assert.deepEqual(V.resolve(copy, copper.id).missingSelection, ["run"]);
  copy.documents = copy.documents.filter(d => d.id !== copper.documentId);
  assert.deepEqual([V.resolve(copy, copper.id).status, V.resolve({...copy, documents: [{id: copper.documentId}]}, copper.id).status], ["missing-document", "loading-document"]);
  checkThrows([[() => command("present", {ids: [copper.id, copper.id]}), /invalid entries|distinct/], [() => command("apply", {id: copper.id}, {mode: "write"}), /explicit write grant/]]);
  const opts = {allowWrite: true, mode: "write"};
  assert.deepEqual([command("present", {ids: [schematic.id, copper.id]}, opts).result.current.id, command("step", {}, opts).result.current.id,
    command("step", {direction: -1}, opts).result.current.id, command("step", {direction: -1}, opts).result.index], [schematic.id, copper.id, schematic.id, 0]);
  await exportBatch();
  const cap = command("capture", {name: "Review probe", view: {documentId: copper.documentId, camera: copper.camera, viewport: copper.viewport, selection: ["probe"]}});
  assert.ok(cap.ops.length === 1 && cap.ops[0].path[0] === "savedViews" && WaffleUUID.isV7(cap.result.view.id) && cap.result.view.id !== copper.id && project.savedViews.length === 2);
  const target = clone(project); P.apply(target, B.proposal(project, "butter.savedViews.capture", cap.ops)); assert.equal(target.savedViews.length, 3);
  const delta = M.manifestEdits(manifest, target), reopened = M.manifest(M.parse(F.serialize(F.edit(manifest, delta)))).project;
  assert.deepEqual([delta.put.map(r => [r.kind, r.id]), delta.remove, reopened.savedViews, reopened.savedViews[0].id], [[["savedView", cap.result.view.id]], [], target.savedViews, copper.id]);
  const sheet = project.documents.find(d => d.kind === "drawing"); assert.equal(globalThis.WaffleDrawingUI, undefined);
  withGlobals({WaffleNavHost: {project: () => project, doc: () => sheet, currentId: () => sheet.id, highlight: () => "",
    captureViewState: () => ({documentId: sheet.id, camera: {cx: 0, cy: 0, scale: 1, referenceScale: 1}, viewport: {}})}, WaffleDrawingUI: undefined}, () => {
    const live = () => V.captureLive({source: "editor", project, host: WaffleNavHost, selection: []});
    assert.deepEqual(live().selection, []); globalThis.WaffleDrawingUI = {selection: () => ["view-1"]}; assert.deepEqual(live().selection, ["view-1"]);
  });
  const native = manifest.get(copper.id), withOpaque = F.edit(manifest, {put: [{...native, value: {...native.value, "x-private-view": {precision: 42}}}]});
  const old = {...project, savedViews: M.manifest(withOpaque).project.savedViews}, renamed = clone(old);
  P.apply(renamed, B.proposal(old, "butter.savedViews.rename", V.rename(old, copper.id, "Probe overview").ops)); const rev = F.edit(withOpaque, M.manifestEdits(withOpaque, renamed));
  assert.deepEqual([rev.get(copper.id).value.name, rev.get(copper.id).value["x-private-view"].precision, rev.get(schematic.id)], ["Probe overview", 42, withOpaque.get(schematic.id)]);
  checkThrows([[() => M.checkSavedView({...copper, id: schematic.id}, copper.id), /identity/], [() => M.checkSavedView({...copper, camera: {...copper.camera, scale: Infinity}}), /camera/],
    [() => M.checkSavedView({...copper, layers: {...copper.layers, hidden: ["Top", "Top"]}}), /layers/]]);
  console.log("PASS butter-saved-views");
}
require("../support/async-suite.cjs")(main);
