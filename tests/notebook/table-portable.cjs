"use strict";
const {deq, loadFormat2, docRoundTrip, makeRec, tableSeq, tableBatch, PNG_1X1} = require("../support/format2-test.cjs");
const {F, M, E, T} = loadFormat2("note-fields", "notebook", "widget-catalogue", "sheet-widgets", "table-data", "table-exchange", "table-visual", "table-format", "folder-project-engine");
const V = WaffleTableVisual, N = WaffleNotebook, p = Waffle.project("Inspection"), doc = p.documents[0], second = p.documents[1], old = WaffleSheetWidgets.make("table", [5, 5]);
doc.name = "Sheet"; doc.items = [old]; let s = T.create(4, 3, tableSeq("a")); const [r1, r2, r3] = s.rows.map(x => x.id), [c1, c2] = s.columns.map(x => x.id);
const png = Buffer.from(PNG_1X1, "base64"), ref = {sha256: F.sha256(png), byteLength: png.length, mediaType: "image/png"};
const rich = N.textBody(""); rich.blocks[0].runs = N.parseInline("**Gain** $a^2$ {sheet.Title}", p, doc);
s = tableBatch(s, [[r1, c1, {kind: "rich", richText: rich}], [r2, c1, {kind: "math", tex: "a^2"}], [r1, c2, {kind: "image", assetRef: ref, alt: "Inspection mark"}],
  [r3, c1, {kind: "link", label: "Board", target: {documentId: second.id, itemId: "connector"}}], [r2, c2, {kind: "link", label: "Drawing", url: "https://example.org/drawing"}]]);
const item = {...old, w: 38, h: 22, widget: {...old.widget, state: s}}, reopened = docRoundTrip({...doc, items: [item]}).items[0];
for (const cell of s.cells) deq(T.get(reopened.widget.state, cell.rowId, cell.columnId).content, cell.content);
deq([WaffleTableExchange.plain(T.get(s, r1, c1).content), V.imageRequests(p, doc, item, [[5, 5, 18, 22]]),
  V.imageRequests(p, doc, item, [[20, 5, 30, 9]])[0].ref.sha256], ["Gain $a^2$ {sheet.Title}", [], ref.sha256]);
doc.items = [old]; const engine = E.create();
const root = M.createManifest(p, {id: "manifest", references: [{id: doc.id, kind: "document", docKind: "schematic", name: doc.name, path: "Sheet.wsch"}]});
require("../support/async-suite.cjs")(async () => {
  const desktop = await engine.run({op: "manifest", record: makeRec("Project.waffle", root)});
  await engine.run({op: "owner", ref: desktop.members[0], record: makeRec("Sheet.wsch", M.createDocument(doc))});
  const res = await engine.run({op: "plan", changes: [{id: doc.id, kind: "schematic", put: [item], remove: []}], attachments: [{ownerId: doc.id, assetRef: ref, assetToken: "verified-test-token"}]});
  deq([res.plan.map(e => e.path).sort(), res.plan.find(e => e.assetToken)?.assetToken], [["Project.waffle", "Sheet.wsch", "assets/" + ref.sha256], "verified-test-token"]);
  console.log("Portable cells reopened with rich fields, math, links and an exact SHA-256 image. Atomic first save verified.");
});
