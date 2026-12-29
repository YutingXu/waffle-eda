"use strict";
const {eq, deq, loadFormat2, str, fileText, applySplices, readFixtureBytes, loadSchema, openFolder} = require("../support/format2-test.cjs");
const {A, F, M, C} = loadFormat2("format-2-closure", "folder-project-engine"), {ok, bad} = loadSchema(), read = n => readFixtureBytes("format-2/notebook", n);
require("../support/async-suite.cjs")(async () => {
  const manifestPath = "Notebook.waffle", sheetPath = "Notebook.wsch", manBytes = read(manifestPath), shBytes = read(sheetPath);
  const manifest = M.parse(manBytes), sheet = M.parse(shBytes);
  deq([manifest.header.formatVersion, sheet.header.formatVersion, (await C.verify(manifest, read)).sha256,
    M.dependencies(sheet).filter(r => r.kind === "asset").map(r => r.mediaType).sort(), F.serialize(manifest), F.serialize(sheet)],
  ["2.0", "2.0", "16b4469296e1bf5ee23059be39c24d00629f2e6ddc9e8d0fd95ce8ba1adcc421", ["application/pdf", "image/png"], manBytes, shBytes]);
  for (const [file, kind] of [[sheet, "schematicRecord"], [manifest, "projectRecord"]]) for (const rec of file.records()) ok(rec, kind, rec.id);
  ok(sheet.get("bench-table"), "notebookRecord"); bad({...sheet.get("photo-arrow"), at: [-1, 0]}, "notebookRecord"); bad({...sheet.get("math-note"), tex: undefined}, "notebookRecord");
  deq([sheet.get("bench-table").kind, sheet.get("review-todo").kind, sheet.get("bench-table").widget.state.rows[0].c_Reading.blockId,
    sheet.get("review-todo").widget.state.rows[0].threadId, sheet.get("review-todo").widget.state.rows[0].done, manifest.get("review-thread").value.status,
    manifest.get("review-reply").value.thread, manifest.get("rail-rule").value.origin.assertion, sheet.get("notebook-sheet/settings").value.notesLayer,
    sheet.get("pen-stroke").ink.path, sheet.get("fallback-widget").widget.fallback.assetRef.sha256],
  ["widget", "widget", "rail-calc", "review-thread", false, "resolved", "review-thread", "rail-assertion",
    {id: "notes-default", print: false}, [5e6, 1e6, 128e6, 3e6, -1e6, 255e6], sheet.get("photo").asset.sha256]);
  const {engine, owners} = await openFolder(manifestPath, read), owner = owners.get(sheetPath), content = M.manifest(manifest).project;
  content.documents.push(owner); eq(A.validate(content), content);
  const recreated = M.createDocument(owner), cfg = f => [...f.records()].find(r => r.kind === "documentSettings"), items = f => [...f.records()].filter(r => r.kind !== "documentSettings");
  deq([recreated.header.requires, cfg(recreated).value, items(recreated),
    F.serialize(M.createManifest(content, {references: [...manifest.records()].filter(r => r.kind === "document"), entryDocument: owner.id, previous: manifest}))],
  [[], cfg(sheet).value, items(sheet), manBytes]);
  for (const n of ["WaffleMath", "WaffleCalculations", "WaffleSheetWidgetRuntime", "WaffleReviewNotes", "WaffleNotebookImages"]) eq(globalThis[n], undefined, n);
  const byId = new Map(owner.items.map(i => [i.id, i]));
  for (const [id, kind] of Object.entries({"rich-note": "richtext", "math-note": "math", "rail-calc": "calculation", "bench-table": "widget", "review-todo": "widget",
    "fallback-widget": "widget", photo: "image", "photo-arrow": "imageMarkup", "sticky-note": "sticky", "callout-note": "callout", "pen-stroke": "inkStroke", "plain-text": null, "plain-label": null}))
    eq(A.notebookItemKind(byId.get(id)), kind, id);
  const font = {sha256: "a".repeat(64), mediaType: "font/ttf", byteLength: 128};
  const fontNote = {id: "embedded-font", kind: "richtext", richText: {font: {source: "asset", assetRef: font, license: "OFL-1.1"}}};
  const label = {...byId.get("plain-label"), text: "SENSE2"};
  const {plan} = await engine.run({op: "plan", changes: [{id: owner.id, kind: "schematic", put: [label], remove: []}], attachments: []});
  const unknown = {kind: "futureNotebookPayload", id: "future-note", settings: {precision: {digits: 4}}}, rows = [...sheet.records(), unknown], ro = M.readOptions("schematic", sheet.header.id);
  const compat = M.parse(F.serialize(F.create(sheet.header, rows, ro))), future = M.parse(F.serialize(F.create({...sheet.header, formatVersion: "2.99"}, rows, ro)));
  const updated = F.applyDelta(future, M.documentEdits(future, owner, {put: [label]})).file;
  deq([A.notebookItemKind({kind: "textframe", role: "frame"}), A.notebookItemKind({kind: "image", src: "data:image/png;base64,"}), A.notebookItemKind({kind: "notesLayer"}),
    byId.get("pen-stroke").ink.path, byId.get("rail-calc").text, M.ownerDependencies(fontNote, {purpose: "display"}), plan.map(t => t.path), plan[0].expected, plan[0].splice.edits.length,
    applySplices(shBytes, plan[0].splice.edits), compat.isOpaque(unknown.id), compat.readOnly, future.isOpaque(unknown.id), updated.get(unknown.id), fileText(updated)],
  [null, null, "notesLayer", [5, 1, 128, 3, -1, 255], "Vout = 3.3 V", [{...font, path: M.assetPath(font), ownerId: fontNote.id}], [sheetPath], F.sha256(shBytes), 1,
    str(shBytes).replace('"text":"SENSE"', '"text":"SENSE2"'), true, false, true, unknown, fileText(future).replace('"text":"SENSE"', '"text":"SENSE2"')]);
  console.log("format-2-notebook: immutable project and assets, bare projection, scoped Save and future opacity passed");
});
