"use strict";
const H = require("../support/format2-test.cjs"), {assert, eq, deq, ok, match, throwsAll, rejectsAll, fileText, makeRec, applySplicesBytes, errCode, tableLit, tableBatch, crdtPair, spyParse} = H;
const {F, M, E, T} = H.loadFormat2("folder-project-engine", "collab-crdt", "widget-fallback", "widget-catalogue", "sheet-widgets", "table-data", "table-format");
const p = Waffle.project("Table test"), d = Waffle.sheet("schematic", "Table"), second = Waffle.sheet("pcb", "Board"), old = WaffleSheetWidgets.make("table", [1, 2]);
p.documents = [d, second]; p.library = []; d.items = [old];
const copy = structuredClone, initial = M.createDocument(d), original = fileText(initial);
const item = T.upgrade(old), s = item.widget.state, rowId = s.rows[0].id, colId = s.columns[0].id, col2 = s.columns[1].id;
const target = T.target(d.id, item.id, rowId, colId), patch = (file, it) => M.documentEdits(file, d, {put: [it]});
const edit = (it, r, c, v) => ({...it, widget: {...it.widget, state: tableLit(it.widget.state, r, c, v)}});
const upgraded = F.applyDelta(initial, patch(initial, item)).file, inEd = {documents: [{...d, items: [item]}]};
const first = edit(item, rowId, colId, "left"), saved = F.applyDelta(upgraded, patch(upgraded, first));
const secondEdit = edit(first, rowId, colId, "calibrated"), next = F.applyDelta(saved.file, patch(saved.file, secondEdit));
const sibling = {kind: "project", id: "mixed", name: "Mixed", formatVersion: "2.1", requires: ["id-natural-order-v1"]};
deq([initial.header.formatVersion, s.rows.map(r => r.id), upgraded.header.requires, target.scope, target.path, T.readTarget(inEd, target).value,
  T.get(T.writeTarget(inEd, target, {kind: "literal", text: "4 mm"}), rowId, colId).content.text, saved.changedRows, saved.splices.length, saved.headerChanged,
  next.changedRows, next.splices.length, T.resolveTarget({documents: [M.document(M.parse(F.serialize(next.file)))]}, target).cell.content.text,
  fileText(F.applyDelta(next.file, patch(next.file, old)).file), F.applyDelta(next.file, M.documentEdits(next.file, d, {remove: [item.id]})).file.header.formatVersion,
  F.withTable(F.withTable(sibling, true), false)],
["2.0", old.widget.state.rows.map(r => r.id), ["notebook.table.v1"], "item", ["cells", rowId, colId, "value"], null, "4 mm", 1, 1, false, 1, 1, "calibrated", original, "2.0", sibling]);
match(next.splices[0].insert, /"kind":"tableCell"/);
throwsAll([[() => F.create({kind: "schematic", id: "s", formatVersion: "2.0"}, [{kind: "tableCell", id: "c"}]), /table.v1/],
  [() => F.withTable({kind: "pcb", id: "pcb", formatVersion: "2.0"}, true), /cannot safely/],
  [() => F.withTable({kind: "schematic", id: "unknown", formatVersion: "2.1"}, true), /cannot safely/],
  [() => F.checkMemberVersion(M.createManifest(p, {id: "old"}), upgraded), errCode("invalid-member")]]);
let frozenReader;
if (process.argv.includes("--frozen-preview")) {
  const vm = require("node:vm"), cp = require("node:child_process"), ctx = vm.createContext({TextEncoder, TextDecoder, Uint8Array, ArrayBuffer});
  for (const n of ["source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"])
    vm.runInContext(cp.execFileSync("git", ["show", "ebbc017b:app/" + n + ".js"], {encoding: "utf8"}), ctx);
  frozenReader = ctx.WaffleFormat2Model; eq(fileText(initial), new TextDecoder().decode(ctx.WaffleFormat2.serialize(frozenReader.parse(original))));
  assert.throws(() => frozenReader.parse(fileText(next.file)), e => e.code === "unsupported-feature" && /notebook.table.v1/.test(e.message));
  const [hdr, ...lines] = fileText(next.file).split("\n"), counter = [F.canonical({...JSON.parse(hdr), compatibleWith: "2.0"}), ...lines].join("\n"), oldR = frozenReader.parse(counter);
  deq([oldR.readOnly, new TextDecoder().decode(ctx.WaffleFormat2.serialize(oldR)), frozenReader.document(oldR).items.length], [true, counter, 0]);
  assert.throws(() => ctx.WaffleFormat2.applyDelta(oldR, {}), errCode("read-only-format"));
}
d.items = [item];
{
  const {left, right, cross} = crdtPair(p, "a", "b"), ap = copy(left.project()), bp = copy(right.project());
  ap.documents[0].items[0] = edit(ap.documents[0].items[0], rowId, colId, "left"); bp.documents[0].items[0] = edit(bp.documents[0].items[0], rowId, col2, "right");
  const conv = cross(left.commit(ap), right.commit(bp)); deq([T.get(conv, rowId, colId).content.text, T.get(conv, rowId, col2).content.text], ["left", "right"]);
  const withCells = edit({...first, widget: {...first.widget, state: T.axis(first.widget.state, "rows", 1, 1, true, () => "extra-row")}}, rowId, col2, "remove this cell");
  const neighbor = {...copy(withCells), id: "neighbor-table"}, label = {kind: "label", id: "ordinary-label", x: 0, y: 0, text: "Before"};
  const baseline = M.createDocument({...d, items: [withCells, neighbor, label]}), settings = [...baseline.records()].find(r => r.kind === "documentSettings");
  const change = o => { const tbl = o.items[0], st = tbl.widget.state;
    return [{...tbl, widget: {...tbl.widget, state: tableBatch(st, [[rowId, colId, "After", {bold: true}], [rowId, col2, null], [st.rows[1].id, col2, "Added"]])}}, {...o.items[2], text: "After"}]; };
  const owner = M.document(baseline), [newTable, newLabel] = change(owner), full = M.createDocument({...owner, items: [newTable, owner.items[1], newLabel]}, {allocate: () => settings.id});
  for (const base of [baseline, M.parse(F.serialize(baseline))]) {
    const sv = F.applyDelta(base, M.documentEdits(base, owner, {put: [newTable, newLabel]})); deq([sv.changedRows, fileText(sv.file)], [4, fileText(full)]);
  }
  const mutCell = f => () => { const inv = copy(newTable); inv.widget.state.cells[0] = f(inv.widget.state.cells[0]); M.documentEdits(baseline, owner, {put: [inv]}); };
  const forgedSt = () => ({...copy(newTable.widget.state), cells: [{...newTable.widget.state.cells[0], id: "forged"}]});
  throwsAll([...[c => ({...c, content: {kind: "literal", text: 42}}), c => ({...c, style: {bold: "yes"}}), c => ({...c, rowId: "extra-row"}), c => ({...c, id: "arbitrary-id"})]
    .map(f => [mutCell(f), /Invalid table cell/]),
  [() => { const dup = copy(newTable); dup.widget.state.cells.push(dup.widget.state.cells[0]); M.documentEdits(baseline, owner, {put: [dup]}); }, /duplicate table record ID/],
  [() => T.validate(forgedSt(), () => true), /Invalid table cell/],
  [() => T.validateNativeCells(forgedSt(), () => ({localId: "forged", rowId, columnId: colId})), /Invalid table cell/]]);
  const cellId = WaffleTableFormat.physicalId(withCells.id, "tableCell", T.cellId(rowId, colId)), line = baseline.rawRecord(cellId);
  const opaque = '{"kind":"futurePayload","id":"zz-future-table-data","value":[1.2300e-4]}\n', ext = '"x-table-extension":{"repeat":1.2300e-4,"marker":"\\u0061"}';
  const retained = M.parse(fileText(baseline).replace(line, line.trimEnd().slice(0, -1) + "," + ext + "}\n") + opaque), retOwner = M.document(retained);
  const sv = F.applyDelta(retained, M.documentEdits(retained, retOwner, {put: change(retOwner)})).file;
  ok(sv.rawRecord(cellId).includes(ext) && sv.rawRecord("zz-future-table-data") === opaque);
  for (const rec of retained.records()) if (rec.tableId === neighbor.id) eq(sv.rawRecord(rec.id), retained.rawRecord(rec.id));
  eq(fileText(M.parse(F.serialize(sv))), fileText(sv));
}
require("../support/async-suite.cjs")(async () => {
  const refOf = (doc, pth) => ({kind: "document", id: doc.id, name: doc.name, docKind: doc.kind, path: pth}), path = "Table.wsch", manifest = "Test.waffle", other = "Board.wpcb", engine = E.create();
  const root = M.createManifest(p, {id: "p", references: [refOf(d, path), refOf(second, other)]}), disk = new Map([[manifest, Buffer.from(F.serialize(root))],
    [path, Buffer.from(F.serialize(initial))], [other, Buffer.from(F.serialize(M.createDocument(second)))]]);
  const info = await engine.run({op: "manifest", record: makeRec(manifest, new Uint8Array(disk.get(manifest)))});
  await engine.run({op: "owner", ref: info.members.find(r => r.id === d.id), record: makeRec(path, new Uint8Array(disk.get(path)))});
  async function submit(it, serialized = false) {
    const sent = serialized ? JSON.stringify(it) : it; let decodes = 0; const hashes = {};
    const proposed = await spyParse(() => engine.run({op: "plan", changes: [{id: d.id, kind: d.kind, put: [sent], remove: []}], attachments: []}), v => { if (v === sent) decodes++; });
    if (serialized) eq(decodes, 1);
    for (const ent of proposed.plan) { eq(ent.expected, F.sha256(disk.get(ent.path)));
      const out = Buffer.from(applySplicesBytes(disk.get(ent.path), ent.splice.edits)); disk.set(ent.path, out); hashes[ent.path] = F.sha256(out); }
    await engine.run({op: "accepted", token: proposed.token, hashes}); return proposed;
  }
  deq([(await submit(item)).plan.map(r => r.path).sort(), M.parse(disk.get(manifest)).header.requires], [[manifest, path].sort(), [F.tableFeature]]);
  if (frozenReader) assert.throws(() => frozenReader.parse(disk.get(manifest).toString()), e => e.code === "unsupported-feature" && /notebook.table.v1/.test(e.message));
  deq([(await submit(first)).plan.length, (await submit(secondEdit, true)).metrics.rowsEncoded], [1, 1]);
  const src = {sha256: "c".repeat(64), byteLength: 128, mediaType: "image/png"};
  const img = {...secondEdit, widget: {...secondEdit.widget, state: T.change(secondEdit.widget.state, rowId, colId, {content: {kind: "image", assetRef: src, alt: "Reference"}})}};
  const att = await engine.run({op: "plan", changes: [{id: d.id, kind: d.kind, put: [JSON.stringify(img)], remove: []}], attachments: [{ownerId: d.id, assetRef: src, assetToken: "original"}]});
  deq([att.plan.find(e => e.path === M.assetPath(src)).assetToken, att.existingAssets], ["original", []]); await engine.run({op: "aborted", token: att.token});
  deq([(await submit(old)).plan.length, disk.get(path).toString(), disk.get(manifest).toString()], [2, original, fileText(root)]);

  const aRef = (ch, mt = "image/png", bl = 128) => ({sha256: ch.repeat(64), mediaType: mt, byteLength: bl}), image = (assetRef, alt = "Reference") => ({kind: "image", assetRef, alt});
  const set = (tbl, col, content) => ({...tbl, widget: {...tbl.widget, state: T.change(tbl.widget.state, rowId, col, {content})}}), a = aRef("a"), b = aRef("b"), added = aRef("c");
  const {manifest: m2, files} = M.fromEditor({...p, documents: [{...d, items: [set(item, colId, image(a)), set({...copy(item), id: "right-table"}, colId, image(b))]}]});
  const p2e = files.find(e => e.file.header.id === d.id), p2 = p2e.path, f2 = p2e.file, eng2 = E.create(), opened = await eng2.run({op: "manifest", record: makeRec("Attachments.waffle", m2)});
  let sv2 = makeRec(p2, f2); const {owner: ow2} = await eng2.run({op: "owner", ref: opened.members.find(r => r.path === p2), record: sv2}), [t1, t2] = ow2.items;
  const prop = (put, cells = [], atts = []) => eng2.run({op: "plan",
    changes: [{id: d.id, kind: d.kind, remove: [], put: put.map(v => JSON.stringify(v)), tableCells: cells, tableBase: sv2.sha256}], attachments: atts});
  const cert = (bef, aft, col) => ({id: bef.id, before: T.get(bef.widget.state, rowId, col), after: T.get(aft.widget.state, rowId, col)});
  const abort = pl => eng2.run({op: "aborted", token: pl.token}), attach = {ownerId: d.id, assetRef: added, assetToken: "verified-original"};
  const ord = await prop([set(t1, col2, {kind: "literal", text: "Math"}), set(t2, colId, image(b, "New alt"))]); deq([ord.existingAssets, ord.plan.map(t => t.path)], [[], [p2]]); await abort(ord);
  const nL = set(t1, col2, image(added)), nR = set(t2, col2, image(added)), unv = await prop([nR]); deq(unv.existingAssets.map(x => x.sha256), [added.sha256]); await abort(unv);
  const conflictRe = /Conflicting asset references/, pairErr = w => { const inc = set(t1, col2, image(w));
    return [[() => prop([inc]), conflictRe], [() => prop([], [cert(t1, inc, col2)]), conflictRe]]; };
  await rejectsAll([...[aRef("a", "image/jpeg"), aRef("a", "image/png", 129)].flatMap(pairErr),
    [() => prop([], [cert(t1, nL, col2), cert(t2, set(t2, col2, image(aRef("c", "image/jpeg"))), col2)], [attach]), conflictRe]]);
  const pair = [cert(t1, nL, col2), cert(t2, nR, col2)], staged = await prop([], pair, [attach]);
  deq([staged.existingAssets, staged.plan.map(t => t.path), staged.plan[0].assetToken], [[], [M.assetPath(added), p2], attach.assetToken]); await abort(staged);
  const afterAbort = await prop([], [cert(t1, set(t1, colId, image(aRef("c", "image/jpeg"))), colId)]); deq(afterAbort.existingAssets.map(x => x.mediaType), ["image/jpeg"]); await abort(afterAbort);
  const committed = await prop([], pair, [attach]); sv2 = makeRec(p2, F.applyDelta(f2, M.documentEdits(f2, ow2, {put: [nL, nR]})).file);
  await eng2.run({op: "accepted", token: committed.token, hashes: {[p2]: sv2.sha256}}); await eng2.run({op: "invalidateAsset", sha256: added.sha256});
  const active = M.document(M.parse(sv2.bytes)).items[0];
  await assert.rejects(prop([], [cert(active, set(active, colId, image(aRef("c", "image/jpeg"))), colId)]), conflictRe);
  console.log("Guarded table storage: first 2 owners, subsequent cell edit 1 encoded row, exact legacy undo, 2 peers converged.");
});
