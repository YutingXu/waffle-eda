"use strict";
const {assert, eq, deq, ok, load, tableSeq, tableLit, crdtPair} = require("../support/format2-test.cjs");
load("model", "source-file", "sch-objects", "hierarchy", "multichannel", "note-fields", "notebook", "diff",
  "collab-crdt", "undo-store", "widget-catalogue", "sheet-widgets", "table-data", "table-exchange", "table-visual");
const T = WaffleTableData, C = WaffleCollabCRDT, U = WaffleUndoStore, Jn = WaffleJournal;
let state = T.create(3, 3, tableSeq()); const [r1, r2, r3] = state.rows.map(r => r.id), [c1, c2] = state.columns.map(r => r.id);
const p = Waffle.project("Review"); p.documents[0].items = [{kind: "textframe", id: "table", x: 0, y: 0, w: 40, h: 25, text: "Input",
  widget: {type: "table", state, fallback: {type: "text", text: "Input"}}}];
const owner = prj => prj.documents[0].items[0], table = prj => owner(prj).widget.state;
const upd = (prj, fn) => { const r = structuredClone(prj); owner(r).widget.state = fn(table(r)); return r; };
const race = (base, l, r) => { const {left, right, cross} = crdtPair(base); return cross(left.commit(upd(left.project(), l)), right.commit(upd(right.project(), r))); };
const rows = WaffleDiff.compare(p, upd(p, s => tableLit(s, r1, c1, "Design revision")), {validate: false}).changes.filter(r => r.category === "notes");
const same = race(p, s => tableLit(s, r1, c1, "retained"), s => T.change(s, r1, c1, {style: {bold: true}}));
const orphan = race(p, s => T.axis(s, "rows", 0, 1, false), s => tableLit(s, r1, c1, "raced"));
const merged = race(p, s => T.join(s, {rowId: r1, columnId: c1}, {rowId: r2, columnId: c2}, () => "one"),
  s => T.join(s, {rowId: r2, columnId: c1}, {rowId: r3, columnId: c1}, () => "two"));
const sorted = {...state, columns: state.columns.map((v, i) => i ? v : {...v, sortDirection: "desc"})};
deq([rows.length, rows[0].text, rows[0].fields, T.get(same, r1, c1).content.text, T.get(same, r1, c1).style.bold, orphan.cells.length,
  merged.merges.length, merged.merges[0].id, T.presentationRows(sorted, r => ({[r1]: "5", [r2]: "14", [r3]: "9"}[r])).map(r => r.id)],
[1, "Table cell A1 changed", ["cells", r1, c1], "retained", true, 0, 1, "one", [r2, r3, r1]]);

function journal(replica, full) {
  const editor = structuredClone(replica.project()), doc = editor.documents[0], item = owner(editor), hist = [], fut = [];
  U.reset(); U.mark(editor, {}); U.prime(); let cursor = Jn.itemEdits(editor, null, true).cursor;
  const patch = t => { const pt = replica.preparePatch(editor, t); pt.apply(); Jn.record(editor, pt.scopes); cursor = Jn.itemEdits(editor, null, true).cursor; };
  return {editor, patch, commit(edit, reconcile, inspect, compact = false) {
    const before = U.mark(editor, {}), prior = item.widget.state; edit(item); U.checkpoint(hist, fut, before, "Edit table");
    Jn.record(editor, compact ? T.cellUndoScope(doc, item, prior, item.widget.state) : {doc, items: [item]});
    const range = Jn.itemEdits(editor, cursor, true); cursor = range.cursor; eq(range.updates.length, 1); inspect?.(range.updates[0]);
    const batch = replica.commit(editor, {updates: range.updates, reconcile});
    if (full) deq([C.canon(batch), C.canon(replica.project())], [C.canon(full.commit(editor)), C.canon(full.project())]);
    if (batch?.related) patch(batch.related); return batch;
  }};
}
{ // Remote scoped patch parity, JSON normalization, duplicate positions, invalid filtering
  const base = upd(p, s => tableLit(tableLit(s, r1, c1, "Before"), r1, c2, "Neighbour")), left = C.create({replica: "alice", project: base});
  const validate = d => { const ch = Waffle.validate(d), cell = owner(ch) && T.get(table(ch), r1, c1); if (cell?.content.aux) cell.content.aux.values[2].number = 99; return ch; };
  const right = C.create({replica: "bob", project: base, validate}), ctrl = C.create({replica: "control", project: base, validate});
  const editor = structuredClone(right.project()), full = structuredClone(ctrl.project()), orig = owner(editor);
  const cmp = batch => { const res = right.receive(batch, {author: left.replica}), exp = ctrl.receive(batch, {author: left.replica});
    const plan = right.preparePatch(editor, res.touched); plan.apply(); ctrl.patch(full, new Set(exp.touched));
    deq([editor, right.hiddenCount(), right.vv()], [full, ctrl.hiddenCount(), ctrl.vv()]); return plan; };
  const styled = left.commit(upd(left.project(), s => T.change(s, r1, c1, {style: {bold: true}}))), op = styled.ops[0]; let n = op.n, c = op.ts.c;
  const peer = (...chs) => ({from: left.replica, ops: chs.map(ch => ({...op, ...ch, n: ++n, ts: {c: ++c, r: left.replica}}))});
  deq([cmp(styled).scopes.map(s => s.items.map(i => i.id)), owner(editor) === orig, T.get(table(editor), r1, c1).style, cmp(styled).scopes], [[[orig.id]], true, {bold: true}, []]);
  const widget = orig.widget; deq([cmp(peer({})).scopes, orig.widget === widget], [[], true]);
  const sparse = new Array(3); sparse[1] = undefined; sparse[2] = {number: -0, bad: Infinity, omitted: undefined};
  cmp(peer({k: "content", v: {kind: "literal", text: "Measurement \ud800", aux: {values: sparse}}})); const vals = T.get(table(editor), r1, c1).content.aux.values;
  deq([vals, T.get(table(right.raw()), r1, c1).content.aux.values], [[null, null, {number: 0, bad: null}], vals]);
  vals[2].number = 7; eq(T.get(table(right.raw()), r1, c1).content.aux.values[2].number, 0); vals[2].number = 0;
  cmp(peer({o: orig.id, k: "text", v: "Mixed"}, {k: "style", v: {italic: true}})); eq(orig.text, "Mixed"); const nb = op.o.slice(0, -T.cellId(r1, c1).length) + T.cellId(r1, c2);
  cmp(peer({o: nb, k: "columnId", v: c1})); eq(owner(editor), undefined); cmp(peer({k: "style", v: {bold: true}})); eq(owner(editor), undefined);
  cmp(peer({o: nb, k: "columnId", v: c2})); deq(T.get(table(editor), r1, c1).content.aux.values, vals);
  deq([cmp(peer({v: {bold: "invalid"}})).scopes.map(s => s.items.map(i => i.id)), right.hiddenCount(), owner(editor)], [[[orig.id]], 1, undefined]);
}
{ // Journal/full parity, warm cell fast path, peer edit, mixed edit, axis insert, clear, locked reject
  const base = upd(p, s => tableLit(s, r1, c1, "Before")), {left, right, agree, cross} = crdtPair(base), full = C.create({replica: "alice", project: base}), J = journal(left, full);
  cross(J.commit(i => { i.text = "Measured"; })); const cell = J.commit(i => { i.widget.state = tableLit(i.widget.state, r1, c1, "Published"); });
  deq([cell.ops.length, T.get(cross(cell), r1, c1).content.text], [1, "Published"]);
  const undo = left.undo(); deq(undo, full.undo()); J.patch(left.touches(undo)); eq(T.get(cross(undo), r1, c1).content.text, "Before");
  const redo = left.redo(); deq(redo, full.redo()); J.patch(left.touches(redo)); eq(T.get(cross(redo), r1, c1).content.text, "Published");
  const editCell = (text, ins) => J.commit(i => { i.widget.state = tableLit(i.widget.state, r1, c1, text); }, undefined, ins, true);
  const chk = u => ok(u.tableEdit.before.id === T.cellId(r1, c1) && u.tableEdit.after.id === u.tableEdit.before.id && u.tableEdit.beforeVersion && u.tableEdit.afterVersion);
  cross(editCell("After redo", chk));
  cross(editCell("Repeat", u => { chk(u); const bad = () => assert.fail("warm cell edit read full snapshot");
    Object.defineProperties(u, {before: {get: bad}, after: {get: bad}}); Object.defineProperties(u.tableEdit, {beforeJSON: {get: bad}, afterJSON: {get: bad}}); }));
  let fallbackRead = false; cross(editCell("Missing journal version", u => { chk(u); Object.defineProperties(u.tableEdit, {beforeVersion: {value: undefined}, beforeJSON: {value: undefined}});
    const {get} = Object.getOwnPropertyDescriptor(u, "before"); Object.defineProperty(u, "before", {get() { fallbackRead = true; return get(); }}); }));
  eq(fallbackRead, true); const peerCh = right.commit(upd(right.project(), s => T.change(s, r1, c2, {style: {bold: true}}))); J.patch(left.receive(peerCh).touched); full.receive(peerCh);
  deq([T.get(cross(editCell("After peer edit", u => { chk(u); Object.defineProperty(u, "before", {value: undefined}); })), r1, c2).style,
    cross(J.commit(i => { i.text = "Title and cell"; i.widget.state = tableLit(i.widget.state, r1, c1, "Mixed"); }, undefined, u => eq(u.tableEdit, undefined))).cells.length,
    cross(J.commit(i => { i.widget.state = T.axis(i.widget.state, "rows", 1, 1, true, () => "inserted"); })).rows[1].id,
    T.get(cross(J.commit(i => { i.widget.state = T.change(i.widget.state, r1, c1, {content: null}); })), r1, c1),
    J.commit(i => { i.widget.state = tableLit(i.widget.state, r1, c1, "Locked"); }, ops => {
      deq([...left.touches({ops})], [owner(p).id]); J.patch(new Set([owner(p).id])); return new Set([owner(p).id]); })],
  [{bold: true}, 2, "inserted", undefined, null]); agree();
}
{ // Sparse clear + style, create + style undo/redo, empty-table placeholder & row/column limits
  const {left, right, cross} = crdtPair(upd(p, s => tableLit(s, r1, c1, "Before"))), J = journal(left);
  const after = cross(J.commit(i => { i.widget.state = T.change(i.widget.state, r1, c1, {content: null}); }),
    right.commit(upd(right.project(), s => T.change(s, r1, c1, {style: {bold: true}}))));
  const undo = cross(left.undo()), redo = cross(left.redo());
  deq([T.get(after, r1, c1).content, T.get(after, r1, c1).style, T.get(undo, r1, c1).content.text, T.get(undo, r1, c1).style,
    T.get(redo, r1, c1).content, T.get(redo, r1, c1).style, T.get(cross(null, right.undo()), r1, c1)],
  [undefined, {bold: true}, "Before", {bold: true}, undefined, {bold: true}, undefined]);
  const p2 = crdtPair(p); p2.right.receive(p2.left.commit(upd(p2.left.project(), s => tableLit(s, r1, c1, "Authored"))));
  p2.left.receive(p2.right.commit(upd(p2.right.project(), s => T.change(s, r1, c1, {style: {bold: true}}))));
  const a2 = p2.cross(p2.left.undo());
  deq([T.get(a2, r1, c1).content, T.get(a2, r1, c1).style, T.get(p2.cross(p2.left.redo()), r1, c1).content.text], [undefined, {bold: true}, "Authored"]);
  const ids = ["table-empty-row", "row-b", "table-empty-column", "column-b"], p3 = crdtPair(upd(p, () => T.create(2, 2, () => ids.shift())));
  const rm = (s, at) => T.axis(T.axis(s, "rows", at, 1, false), "columns", at, 1, false);
  const empty = p3.cross(p3.left.commit(upd(p3.left.project(), s => rm(s, 0))), p3.right.commit(upd(p3.right.project(), s => rm(s, 1))));
  const row = empty.rows[0].id, col = empty.columns[0].id; ok(row !== "table-empty-row" && col !== "table-empty-column");
  const J3 = journal(p3.left), title = J3.commit(i => { i.text = "Empty"; }); eq(title.ops.length, 1); p3.cross(title);
  const ins = p3.cross(J3.commit(i => { i.widget.state = T.axis(i.widget.state, "rows", 0, 1, true, () => "new-row"); }));
  const u3 = p3.left.undo(); J3.patch(p3.left.touches(u3)); const u3St = p3.cross(u3), rd3 = p3.left.redo(); J3.patch(p3.left.touches(rd3)); const rd3St = p3.cross(rd3);
  deq([ins.rows.map(r => r.id), ins.columns.map(c => c.id), u3St.rows.length, rd3St.rows.map(r => r.id),
    T.get(p3.cross(J3.commit(i => { i.widget.state = tableLit(i.widget.state, "new-row", col, "On the placeholder column"); })), "new-row", col).content.text],
  [["new-row", row], [col], 1, ["new-row", row], "On the placeholder column"]);
  p3.agree(p3.left, C.create({replica: "fresh", snapshot: JSON.parse(JSON.stringify(p3.right.snapshot()))}));
  const p4 = crdtPair(upd(p, () => T.create(T.limits.rows - 1, T.limits.columns - 1, tableSeq("axis-"))));
  const addBoth = (s, a) => T.axis(T.axis(s, "rows", s.rows.length, 1, true, () => a + "-row"), "columns", s.columns.length, 1, true, () => a + "-column");
  const cap = p4.cross(p4.left.commit(upd(p4.left.project(), s => addBoth(s, "alice"))), p4.right.commit(upd(p4.right.project(), s => addBoth(s, "bob"))));
  const J4 = journal(p4.left), drop = s => T.axis(T.axis(s, "rows", s.rows.length - 1, 1, false), "columns", s.columns.length - 1, 1, false);
  const rev = p4.cross(J4.commit(i => { i.widget.state = drop(i.widget.state); }));
  deq([cap.rows.length, cap.columns.length, cap.rows.at(-1).id, cap.columns.at(-1).id, rev.rows.at(-1).id, rev.columns.at(-1).id,
    C.canon(table(J4.editor)), p4.cross(p4.left.undo()).rows.at(-1).id, p4.cross(p4.left.redo()).columns.at(-1).id],
  [T.limits.rows, T.limits.columns, "alice-row", "alice-column", "bob-row", "bob-column", C.canon(rev), "alice-row", "bob-column"]);
}
console.log("Table collaboration: journal/full parity, peer edits, personal Undo/Redo, sparse styles, locks, axis replacement and limits passed.");
