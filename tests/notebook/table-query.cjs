"use strict";
const path = require("node:path"), fs = require("node:fs");
const {assert, eq, deq, ok, appFileFrom, loadFormat2, docRoundTrip, withGlobals, tableSeq, tableLit, tableBatch} = require("../support/format2-test.cjs");
const flag = process.argv.indexOf("--query-service-dir"), queryApp = flag < 0 ? path.resolve(__dirname, "../../app") : path.resolve(process.argv[flag + 1]);
const {T, R} = loadFormat2("table-data", "table-query", "calculation-intent", "calculation-core", "calculation-graph", "table-formulas", "table-format");
const serviceFile = name => flag < 0 ? appFileFrom(queryApp, name) : path.join(queryApp, name);
require(serviceFile("design-query.js")); if (flag >= 0 || fs.existsSync(serviceFile("butter-query-service.js"))) require(serviceFile("butter-query-service.js"));
const Q = WaffleTableQuery;
async function mergeAndQuantities() {
  const project = Waffle.project("Live data"), source = Waffle.sheet("schematic", "Parts"), board = Waffle.sheet("pcb", "Board");
  project.documents = [source, board]; project.parameters = {Pitch: {value: 12, unit: "mil"}};
  const a = {id: "part-a", kind: "part", ref: "C1", value: "470 nF", x: 0, y: 0}, b = {id: "part-b", kind: "part", ref: "R1", value: "2 kΩ", x: 1, y: 0};
  const c = {id: "part-c", kind: "part", ref: "R2", value: "3 kΩ", x: 2, y: 0}, track = {id: "trace", kind: "track", x1: 0, y1: 0, x2: 2, y2: 0, width: .2, layer: "F.Cu"};
  board.items = [track]; const nextId = tableSeq("axis-"); let revision = 20;
  const make = () => T.create(1, 3, nextId), refresh = st => Q.refresh(st, {project, revision: ++revision, queryEnabled: true});
  const qty = (st, rid, cid, out, exp, unit) => { const res = R.engine().compute(T.change(st, rid, out, {content: R.scan(st, "=" + T.label(st, rid, cid))})).value(rid, out);
    ok(res.ok && Math.abs(WaffleCalculationCore.as(res, unit) - exp) < 1e-12); };
  const scopes = [{languageVersion: 1, source: "part"}];
  if (globalThis.WaffleQueryService) { project.savedQueries = [{id: "parts", name: "All parts", scope: {documentId: source.id}, query: scopes[0], columns: []}]; scopes.push({savedQueryId: "parts"}); }
  for (const scope of scopes) {
    source.items = [a, c]; let st = make(); const [v, pitch, note] = st.columns.map(col => col.id);
    st.query = Q.definition(scope, source.id, [{field: "value", columnId: v}, {field: "Pitch", columnId: pitch}], st);
    const first = await refresh(st); eq(first.complete, true);
    const rowOf = (h, id) => h.rows.find(r => r.object.itemId === id).id, f1 = rowOf(first.state, a.id), f3 = rowOf(first.state, c.id);
    st = T.join(tableBatch(first.state, [[f1, note, "first"], [f3, note, "third"]]), {rowId: f1, columnId: note}, {rowId: f3, columnId: note});
    source.items.splice(1, 0, b); const after = await refresh(st);
    deq([after.complete, after.count, after.state.merges.length, T.get(after.state, f1, note).content.text, T.get(after.state, f3, note).content.text], [true, 3, 0, "first", "third"]);
    qty(after.state, f1, v, note, 470e-9, "F"); qty(after.state, rowOf(after.state, b.id), v, note, 2000, "Ω"); qty(after.state, f1, pitch, note, 12, "mil");
  }
  const tbl = make(), [width, out] = tbl.columns.map(col => col.id);
  tbl.query = Q.definition({languageVersion: 1, source: "track"}, board.id, [{field: "width", columnId: width}], tbl);
  const tr = await refresh(tbl), rid = tr.state.rows[0].id; deq([tr.complete, T.get(tr.state, rid, width).content.text], [true, "0.2 mm"]); qty(tr.state, rid, width, out, .2, "mm");
  require("../../app/kernel/transactions/undo-store.js"); const U = WaffleUndoStore, J = WaffleJournal, host = {project: () => project, revision: () => revision};
  await withGlobals({WafflePrefs: {get: k => k === "butter.query"}}, async () => {
    U.reset(project); U.mark(project);
    try { for (const scope of scopes) {
      const local = make(), [value] = local.columns.map(col => col.id); local.query = Q.definition(scope, source.id, [{field: "value", columnId: value}], local);
      const proj = () => Q.projected(local, {project, host, revision}), init = await proj(); eq(init.complete, true);
      track.width += .05; J.record(project, {doc: board, items: [track]}); revision++; eq(await proj(), init);
      b.value = "5 kΩ"; J.record(project, {doc: source, items: [b]}); revision++; const mod = await proj(); assert.notEqual(mod, init);
      qty(mod.state, mod.state.rows.find(r => r.object.itemId === b.id).id, value, local.columns[1].id, 5000, "Ω");
      b.value = "2 kΩ"; J.record(project, {doc: source, items: [b]}); revision++;
    } } finally { U.reset(); }
  });
}
require("../support/async-suite.cjs")(async () => {
  let s = T.create(1, 3, tableSeq()); const p = Waffle.project("Parts"), src = Waffle.sheet("schematic", "Sources"), dest = Waffle.sheet("schematic", "Table"); p.documents = [src, dest];
  src.items = [{id: "first", kind: "part", ref: "R1", value: "10 kΩ", x: 0, y: 0}, {id: "second", kind: "part", ref: "R2", value: "100 kΩ", x: 10, y: 0},
    {id: "near", kind: "part", ref: "U1", x: 0, y: 3}];
  const [name, value, note] = s.columns.map(c => c.id);
  s.query = Q.definition({languageVersion: 1, source: 'part where designator like "R*"'}, src.id, [{field: "designator", columnId: name}, {field: "value", columnId: value}], s);
  let res = await Q.refresh(s, {project: p, revision: 1}); deq([res.complete, res.count], [true, 2]); s = res.state;
  const first = s.rows.find(r => r.object.itemId === "first"), second = s.rows.find(r => r.object.itemId === "second"); s = tableLit(s, first.id, note, "external calibration");
  src.items = [{...src.items[0], ref: "R20"}, src.items[2], {id: "third", kind: "part", ref: "R6", x: 20, y: 0}]; res = await Q.refresh(s, {project: p, revision: 2});
  const table = {id: "t", kind: "textframe", x: 1, y: 1, w: 60, h: 30, widget: {type: "table", state: res.state, fallback: {type: "text", text: "Calibration"}}};
  const reopened = docRoundTrip({...dest, items: [table]}).items[0].widget.state;
  deq([res.complete, res.count, res.removed, T.get(res.state, first.id, note).content.text, T.get(res.state, first.id, name).content.text,
    res.state.rows.find(r => r.id === second.id).removed, reopened.query, T.get(reopened, first.id, note).content.text],
  [true, 2, 1, "external calibration", "R20", true, s.query, "external calibration"]);
  for (const auth of [{readProject: false}, {canReadItem: id => id !== "first"}]) {
    const r = await Q.refresh(reopened, {project: p, authority: auth, revision: 3}); deq([r.complete, r.diagnostic.code, Object.hasOwn(r, "state")], [false, "denied", false]);
  }
  const denyNet = {canReadField: f => f !== "net"};
  for (const [qsrc, col] of [["track where paired", "width"], ["track", "paired"], ["track", "signal.name"], ["track", "polarity"], ["track where width < rule(MinWidth)", "width"]]) {
    const d = await Q.author(reopened, {project: p, documentId: src.id, source: qsrc, fields: [{field: col, columnId: name}], authority: denyNet});
    deq([d.ok, d.diagnostics[0].code], [false, "denied"], qsrc + ":" + col);
  }
  const sig = await Q.author(reopened, {project: p, documentId: src.id, source: "part", fields: [{field: "signal.name", columnId: name}]});
  const sigDen = await Q.refresh({...reopened, query: sig.query}, {project: p, authority: denyNet, revision: 3}), clean = Q.clearRemoved(reopened);
  src.items.push({id: "second", kind: "part", ref: "R8", x: 12, y: 0}); const back = await Q.refresh(reopened, {project: p, revision: 4});
  deq([sig.ok, sigDen.complete, sigDen.diagnostic.code, clean.rows.length, clean.rows.some(r => r.id === second.id),
    back.removed, back.state.rows.find(r => r.object.itemId === "second").id], [true, false, "denied", 2, false, 0, second.id]);
  if (globalThis.WaffleQueryService) {
    const savedQueryId = Waffle.id(), fields = s.query.fields;
    p.savedQueries = [{id: savedQueryId, name: "Resistors", scope: {documentId: src.id}, query: {languageVersion: 1, source: 'part where designator like "R*"'}, columns: []}];
    const saved = await Q.author(back.state, {project: p, documentId: src.id, savedQueryId, fields, queryEnabled: true, revision: 5});
    const bound = {...back.state, query: saved.query}, rows = await Q.refresh(bound, {project: p, revision: 5, queryEnabled: true});
    p.savedQueries[0].query = {languageVersion: 1, source: 'part where designator like "R2*"'};
    const fewer = await Q.refresh(rows.state, {project: p, revision: 6, queryEnabled: true}), off = await Q.refresh(bound, {project: p, revision: 7, queryEnabled: false});
    const forb = await Q.refresh(bound, {project: p, revision: 7, queryEnabled: true, authority: {readProject: false}});
    deq([saved.ok, saved.query.scope, rows.complete, rows.state.rows.find(r => r.object.itemId === "first").id, T.get(rows.state, first.id, note).content.text,
      fewer.complete, fewer.count, fewer.removed, fewer.state.query.scope, off.complete, off.diagnostic.code, "state" in off, forb.complete, forb.diagnostic.code, "state" in forb],
    [true, {savedQueryId}, true, first.id, "external calibration", true, 1, 2, {savedQueryId}, false, "disabled", false, false, "denied", false]);
  }
  if (flag < 0) await mergeAndQuantities();
});
