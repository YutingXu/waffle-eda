"use strict";
const {eq, deq, ok, load, withGlobals, tableSeq, tableLit} = require("../support/format2-test.cjs"); load("source-file", "table-data", "undo-store");
const T = WaffleTableData, U = WaffleUndoStore, J = WaffleJournal; let loads = 0, workers = 0; eq(globalThis.WaffleNumericFields, undefined);
withGlobals({WaffleLazy: {need() { loads++; throw Error("Unexpected module request."); }}, Worker: class { constructor() { workers++; throw Error("Unexpected worker."); } }}, () => {
  try {
    let s = T.create(3, 2, tableSeq("id")); const [r1, r2] = s.rows.map(r => r.id), [c1, c2] = s.columns.map(c => c.id);
    s = tableLit({...s, columns: s.columns.map(c => ({...c, unit: "Ω"}))}, r1, c1, "17");
    const docId = "sheet", itemId = "table", binding = (name, target) => ({source: name, target, storageUnit: "Ω", bindings: []});
    const target = (row, col) => T.target(docId, itemId, row, col), main = binding("main", target(r1, c1)), sameCol = binding("same column", target(r2, c1));
    const others = [binding("other column", target(r1, c2)), binding("other document", {...target(r1, c1), documentId: "other"}),
      binding("other widget", {...target(r1, c1), itemId: "other"}), binding("other path", {...target(r1, c1), path: ["cells", r1, c1, "style"]})];
    const initial = [main, sameCol, ...others], history = [], future = [];
    let p = {documents: [{id: docId, kind: "schematic", items: [{id: itemId, kind: "textframe", widget: {type: "table", state: s}}]}], numericExpressions: initial};
    const item = () => p.documents[0].items[0], state = () => item().widget.state, snap = () => U.mark(p, {current: docId});
    const edit = next => { const b = snap(), o = item(); T.clearReplacedNumericTargets(p, docId, o, state(), next);
      o.widget = {...o.widget, state: next}; U.checkpoint(history, future, b, "Edit table"); J.touch(p, {doc: p.documents[0], items: [o]}); };
    const jump = d => { ok(U.jump(history, future, snap(), d)); p = J.root(); J.touch(p); };
    const units = u => ({...state(), columns: state().columns.map(c => c.id === c1 ? {...c, unit: u} : c)});
    U.reset(); const style = T.change(s, r1, c1, {style: {bold: true}});
    edit({...style, rows: [style.rows[1], style.rows[0], style.rows[2]], columns: style.columns.map(c => ({...c, widthNm: 20e6}))}); eq(p.numericExpressions, initial);
    edit(T.change(state(), r1, c1, {content: {kind: "formula", source: "=4+5", references: []}})); deq([p.numericExpressions, history.length], [[sameCol, ...others], 2]);
    const c1Val = () => T.get(state(), r1, c1).content;
    jump(-1); deq([p.numericExpressions, c1Val().text], [initial, "17"]); jump(1); deq([p.numericExpressions, c1Val().source], [[sameCol, ...others], "=4+5"]);
    jump(-1); edit(units("V")); deq([p.numericExpressions, c1Val().text], [others, "17"]); jump(-1); deq([p.numericExpressions, state().columns.find(c => c.id === c1).unit], [initial, "Ω"]);
    jump(1); deq(p.numericExpressions, others); jump(-1); edit(units("")); deq(p.numericExpressions, others);
    jump(-1); edit(T.axis(state(), "rows", T.index(state()).rows.get(r2), 1, false)); deq(p.numericExpressions, [main, ...others]);
    jump(-1); U.reset(); history.length = future.length = 0; p.numericExpressions = [main];
    edit(T.change(state(), r1, c1, {content: null})); eq(Object.hasOwn(p, "numericExpressions"), false);
    jump(-1); deq([p.numericExpressions, globalThis.WaffleNumericFields, loads, workers], [[main], undefined, 0, 0]);
    console.log("Cold table edit: exact target and changed-unit cleanup, one Undo/Redo, preserved other owners, zero module loads and zero workers.");
  } finally { U.reset(); }
});
