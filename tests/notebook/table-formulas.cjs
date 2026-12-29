"use strict";
const {assert, eq, deq, ok, load, tableSeq, tableLit, tableBatch} = require("../support/format2-test.cjs");
load("model", "source-file", "table-data", "calculation-intent", "calculation-core", "calculation-graph",
  "calculation-records", "note-fields", "calculation-design", "table-formulas", "table-exchange");
const T = WaffleTableData, R = WaffleTableFormulas, X = WaffleTableExchange, nextId = tableSeq();
let s = T.create(5, 5, nextId);
const r = s.rows.map(x => x.id), c = s.columns.map(x => x.id), pt = (ri, ci) => ({rowId: r[ri], columnId: c[ci]});
const p = Waffle.project("Inputs"), doc = Waffle.sheet("schematic", "Sheet"); p.documents = [doc];
doc.items = [{id: "r5", kind: "part", ref: "R5", value: "10 kΩ", pins: []}];
const e = R.engine({project: p, doc, item: {id: "t"}}); let status = e.compute(s, {revision: 1});
const put = (ri, ci, text) => { s = T.change(s, r[ri], c[ci], {content: text.startsWith("=") ? status.bind(text) : {kind: "literal", text}}); };
for (const [ri, ci, txt] of [[0, 0, "2"], [2, 0, "4"], [0, 1, "=SUM(A1:A3)"], [0, 2, "=AVERAGE(A1:A3)"], [0, 3, "=MIN(A1:A3)"], [0, 4, "=MAX(A1:A3)"],
  [1, 1, "=IF(A1=2,B1,1/0)"], [1, 2, "=B1*C1"], [3, 0, "=A5"], [4, 0, "=A4"], [4, 2, "=R5.Value"]]) put(ri, ci, txt);
status = e.compute(s, {revision: 1}); const val = (ri, ci) => status.value(r[ri], c[ci]);
deq([val(0, 1).value, val(0, 2).value, val(0, 3).value, val(0, 4).value, val(1, 1).value, val(1, 2).value, val(3, 0).diagnostic.code, val(4, 0).diagnostic.code, val(4, 2).value,
  T.get(s, r[4], c[2]).content.references[0].target.itemId, e.compute(s, {revision: 1}).stats.visited], [6, 3, 2, 4, 6, 18, "cycle", "cycle", 10000, "r5", 0]);
put(1, 0, "9"); status = e.compute(s, {revision: 1}); const locked = R.scan(s, "=$A1+A$1+$A$1+B2"), withUnits = {...s, columns: s.columns.map((col, i) => i ? col : {...col, unit: "mm"})};
const pasted = X.paste(s, pt(0, 0), X.tsv('A\t"B\nC"\r\n=1+1\t"quote ""x"""'), nextId);
deq([val(0, 2).value, val(1, 2).value, status.stats.visited, R.copyTo(s, locked, pt(0, 0), pt(1, 1)).source,
  R.spelling(T.axis(s, "rows", 0, 1, true, nextId), locked), R.spelling(T.axis(s, "columns", 0, 1, false), locked),
  R.engine().compute(withUnits).value(r[0], c[1]).value, R.engine().compute(tableLit(withUnits, r[1], c[0], "4 A")).value(r[1], c[0]).ok,
  T.get(pasted, r[1], c[0]).content, X.render(pasted, {rows: r.slice(0, 2), columns: c.slice(0, 2)}, undefined, {csvOnly: true})],
[5, 75, 7, "=$A2+B$1+$A$1+C3", "=$A2+A$2+$A$2+B3", "=#REF!+#REF!+#REF!+A2", WaffleCalculationCore.evaluate("2 mm + 9 mm + 4 mm").value, false,
  {kind: "literal", text: "=1+1"}, 'A,"B\nC"\r\n=1+1,"quote ""x"""\r\n']);
let wide = T.create(1001, 2, nextId), [input, output] = wide.columns.map(col => col.id), w0 = wide.rows[0].id;
wide = tableBatch(wide, [...wide.rows.slice(0, 1000).map(row => [row.id, input, "1"]), [wide.rows[1000].id, input, "not measured"]]);
wide = T.change(wide, w0, output, {content: R.scan(wide, "=AVERAGE(A1:A1001)")});
const broad = R.engine(), raw = broad.compute(wide); wide = tableLit(wide, wide.rows[9].id, input, "11"); const inc = broad.compute(wide);
deq([raw.value(w0, output).value, broad.compute(wide).stats.visited, inc.value(w0, output).value, inc.stats.visited, raw.value(w0, output).value], [1, 0, 1.01, 2, 1]);
{ // Mixed text/SUM, journal invalidation, 144x144 shared formula
  let t = T.create(2, 2, nextId); const [f1, f2] = t.rows.map(x => x.id), [src, res] = t.columns.map(x => x.id);
  t = tableBatch(t, [[f1, src, "2"], [f2, src, "not measured"]]); const eng = R.engine(), bef = eng.compute(t);
  t = T.change(t, f1, res, {content: R.scan(t, "=SUM(A1:A2)")});
  deq([bef.value(f2, src).ok, eng.compute(t).value(f1, res), eng.compute(t).value(f1, res).value, bef.value(f1, res)], [false, R.engine().compute(t).value(f1, res), 2, undefined]);
  load("undo-store"); const U = WaffleUndoStore, J = WaffleJournal, board = Waffle.sheet("pcb", "Board"), part = doc.items[0], hist = [], fut = [];
  const track = {id: "track", kind: "track", width: .2, x1: 0, y1: 0, x2: 3, y2: 0, layer: "F.Cu"}; board.items = [track]; p.documents.push(board); U.reset(p); U.mark(p);
  const item = {id: "journal-table", widget: {state: s}}, read = rev => R.report(p, doc, item, {store: J, revision: rev});
  const edit = (d, it, fn) => { const b = U.mark(p); fn(); U.checkpoint(hist, fut, b); J.record(p, {doc: d, items: [it]}); };
  const init = read(10); edit(board, track, () => { track.width = .3; }); const other = read(11);
  edit(doc, part, () => { part.value = "22 kΩ"; }); const ch = read(12);
  deq([other.stats.evaluated, other.value(r[4], c[2]).value, ch.stats.evaluated, ch.value(r[4], c[2]).value, init.value(r[4], c[2]).value], [0, 10000, 1, 22000, 10000]);
  ok(U.jump(hist, fut, U.mark(p), -1)); eq(read(13).value(r[4], c[2]).value, 10000); ok(U.jump(hist, fut, U.mark(p), 1)); eq(read(14).value(r[4], c[2]).value, 22000);
  U.reset(p); part.value = "not measured"; U.mark(p);
  deq([read(15).value(r[4], c[2]), ch.value(r[4], c[2]).value], [R.engine({project: p, doc, item}).compute(s, {revision: 15}).value(r[4], c[2]), 22000]);
  U.reset(); p.documents.pop(); part.value = "10 kΩ"; let big = T.create(144, 144, nextId), fml = R.scan(big, "=1+1");
  big = tableBatch(big, big.rows.flatMap(row => big.columns.map(col => [row.id, col.id, fml])));
  const rep = R.engine().compute(big); deq([rep.value(big.rows[0].id, big.columns[0].id).value, rep.stats.visited], [2, 1]);
}
if (process.argv.includes("--benchmark")) {
  const idle = [], ch = [];
  for (let i = 0; i < 100; i++) {
    let t0 = performance.now(); eq(broad.compute(wide).stats.visited, 0); idle.push(performance.now() - t0); wide = tableLit(wide, wide.rows[9].id, input, String(2 + i % 2));
    t0 = performance.now(); const res = broad.compute(wide); ch.push(performance.now() - t0); ok(res.stats.visited === 2 && Math.abs(res.value(w0, output).value - (1001 + i % 2) / 1000) < 1e-10);
  }
  const q = v => (v.sort((a, b) => a - b), {sample: v.length, median: (v[49] + v[50]) / 2, p95: v[94], max: v.at(-1), raw: v});
  console.log(JSON.stringify({endpoint: "table formula graph compute (milliseconds)", unchanged: q(idle), oneChangedCell: q(ch)}));
}
const numP = {documents: [{id: "sheet", items: [{id: "table", kind: "textframe", widget: {type: "table", state: s}}]}], numericExpressions: []};
const owner = numP.documents[0].items[0], nt = T.target("sheet", "table", r[3], c[3]); let adapter, regs = 0, drops = 0;
const numeric = {registerTargetResolver(name, h) { eq(name, "table-cell"); adapter = h; regs++; return () => drops++; }};
const unsub = T.registerNumericFields(numeric), svc = adapter.resolve(numP, nt);
deq([T.registerNumericFields(numeric) === unsub, regs, svc.owner === owner, svc.read(), svc.write(3.2), svc.read()], [true, 1, true, null, true, "3.2"]);
owner.widget.state = T.change(owner.widget.state, r[3], c[3], {style: {bold: true}}); deq([svc.write(null), T.get(owner.widget.state, r[3], c[3]).style.bold], [true, true]);
globalThis.WaffleNumericFields = numeric; numP.numericExpressions = [{target: nt}];
const orig = owner.widget.state, next = T.change(orig, r[3], c[3], {content: R.scan(orig, "=12+3")}); T.clearReplacedNumericTargets(numP, "sheet", owner, orig, next); owner.widget.state = next;
deq([Object.hasOwn(numP, "numericExpressions"), adapter.resolve(numP, nt), svc.write(1), adapter.resolve(numP, {...nt, path: ["cells", "removed", c[3], "value"]})], [false, null, false, null]);
unsub(); eq(drops, 1); delete globalThis.WaffleNumericFields;
if (process.argv.includes("--numeric-peer")) {
  const rev = process.argv[process.argv.indexOf("--numeric-peer") + 1], args = ["show", rev + ":app/packages/calculations/numeric-fields.js"];
  assert.match(rev, /^[a-f0-9]{8,40}$/); require("node:vm").runInThisContext(require("node:child_process").execFileSync("git", args, {encoding: "utf8"}), {filename: "nf-" + rev + ".js"});
  const peer = globalThis.WaffleNumericFields; owner.widget.state = T.change(s, r[3], c[3], {content: null});
  const rec = peer.locate(numP, nt), entry = {target: nt, source: "2*5", bindings: []};
  deq([rec.owner === owner, rec.read(), rec.write(0), rec.read()], [true, null, true, "0"]); peer.remember(numP, nt, entry);
  const swap = nextS => { T.clearReplacedNumericTargets(numP, "sheet", owner, owner.widget.state, nextS); owner.widget.state = nextS; };
  const styled = T.change(owner.widget.state, r[3], c[3], {style: {italic: true}}); swap(styled); eq(peer.stored(numP, nt), entry);
  swap({...styled, columns: styled.columns.map(col => col.id === c[3] ? {...col, unit: "V"} : col)}); const volts = peer.locate(numP, nt);
  deq([peer.stored(numP, nt), rec.read(), rec.write(15), volts.unit, volts.read(), volts.write(5)], [undefined, null, false, "V", "0", true]);
  owner.widget.state = styled; peer.remember(numP, nt, entry); eq(volts.write(18), false);
  const authored = T.change(styled, r[3], c[3], {content: R.scan(styled, "=12+3")}); swap(authored); deq([peer.stored(numP, nt), peer.locate(numP, nt), rec.write(8)], [undefined, null, false]);
  owner.widget.state = T.axis(authored, "rows", 3, 1, false); deq([peer.locate(numP, nt), rec.write(9)], [null, false]);
}
load("preferred-values", "calculation-helpers"); {
  let t = T.create(4, 5, nextId); const [f1,, f3, f4] = t.rows.map(x => x.id), [res,,,, sc] = t.columns.map(x => x.id), eng = R.engine(); t = tableBatch(t, [[f3, sc, "7"], [f4, sc, "1"]]);
  const chk = (content, exp) => { t = T.change(t, f1, res, {content}); eq(eng.compute(t).value(f1, res).value, exp, content.source); };
  for (const src of ["=log10(100)", "=20*log10 (2)", "=3.3k in E24", "=3.3k in E3", "=nearest E3 3.3k"]) {
    const content = eng.compute(t).bind(src); deq(content.references, [], src); chk(content, WaffleCalculationCore.evaluate(src.slice(1)).value); }
  chk(eng.compute(t).bind("=E3"), 7); chk(eng.compute(t).bind("=SUM(E3:E4)"), 8);
  const old = {...eng.compute(t).bind("=E3+log10(100)"), references: [{type: "cell", span: [1, 3], rowId: f3, columnId: sc, absoluteRow: false, absoluteColumn: false},
    {type: "cell", span: [4, 9], rowId: null, columnId: null, absoluteRow: false, absoluteColumn: false}]};
  t = T.axis(t, "rows", 2, 1, true, nextId); eq(R.spelling(t, old), "=E4+log10(100)"); chk(old, 9);
  const prj = Waffle.project("Qualified"), [brd, oth, d1] = ["Board", "Other", "D1"].map(n => Waffle.sheet("schematic", n));
  brd.items = [{id: "board-r5", kind: "part", ref: "R5", value: "10k", pins: []}]; oth.items = [{id: "other-r5", kind: "part", ref: "R5", value: "4k7", pins: []}];
  d1.items = [{id: "d1-r5", kind: "part", ref: "R5", value: "2k2", pins: []}]; prj.documents = [brd, oth, d1];
  let q = T.create(2, 4, nextId); const rid = q.rows[0].id, cid = q.columns[0].id, qeng = R.engine({project: prj, doc: brd, item: {id: "qualified"}});
  const qchk = (content, exp) => { q = T.change(q, rid, cid, {content}); eq(qeng.compute(q, {revision: 1}).value(rid, cid).value, exp); };
  const ov = qeng.compute(q, {revision: 1}).bind("=Other::R5.Value"), bv = qeng.compute(q, {revision: 1}).bind("=Board::R5.Value");
  deq(ov.references.map(x => [x.name, x.span, x.target?.itemId]), [["Other::R5.Value", [1, 16], "other-r5"]]); qchk(ov, 4700); qchk(bv, 10000);
  qchk({kind: "formula", source: "=D1::R5.Value", references: [{type: "cell", span: [1, 3], rowId: rid, columnId: q.columns[3].id, absoluteRow: false, absoluteColumn: false},
    {type: "design", name: "R5.Value", span: [5, 13], target: bv.references[0].target}]}, 2200);
  const rp = Waffle.project("Rails"), rb = Waffle.sheet("schematic", "Board"); rp.documents = [rb];
  rp.signals = {version: 1, tags: [], signals: [["vdd", "VDD", "3.3 V"], ["v48", "48V", "48 V"], ["bat", "Battery +/A::sense.1", "12 V"]]
    .map(([id, name, Voltage]) => ({id, name, kind: "single", legs: [{nets: [name]}], params: {Voltage}}))};
  let rt = T.create(1, 2, nextId); const rrid = rt.rows[0].id, [rcid, ucol] = rt.columns.map(x => x.id);
  rt = {...rt, columns: rt.columns.map(col => col.id === ucol ? {...col, unit: "°C"} : col)}; const reng = R.engine({project: rp, doc: rb, item: {id: "rails"}});
  for (const [src, rail, name] of [["=net VDD.voltage", "3.3 V", "net VDD.voltage"], ["=2*net VDD.voltage", "3.3 V", "net VDD.voltage"],
    ["=net 48V.voltage + 1 V", "48 V", "net 48V.voltage"], ['=NET "Battery +/A::sense.1".voltage', "12 V", 'NET "Battery +/A::sense.1".voltage']]) {
    const content = reng.compute(rt, {revision: 1}).bind(src);
    deq([content.references.filter(x => x.type === "design").map(x => [x.name, x.target?.signalId != null]), R.spelling(rt, content)], [[[name, true]], src]);
    rt = T.change(rt, rrid, rcid, {content}); eq(reng.compute(rt, {revision: 1}).value(rrid, rcid).value, WaffleCalculationCore.evaluate(src.slice(1), {bindings: {[name]: {raw: rail}}}).value); }
  rt = tableBatch(rt, [[rrid, ucol, "25"], [rrid, rcid, R.scan(rt, "=AVERAGE(B1:B1)")]]); eq(reng.compute(rt, {revision: 1}).value(rrid, rcid).display, "25 °C");
  let tt = T.create(3, 3, nextId); const tr = tt.rows.map(x => x.id), [a, b, d] = tt.columns.map(x => x.id);
  tt = tableBatch({...tt, columns: tt.columns.map(col => ({...col, unit: col.id === d ? "Δ°C" : "°C"}))}, [[tr[0], a, "30"], [tr[1], a, "20"], [tr[0], d, "5"]]);
  const te = R.engine(), bind = src => te.compute(tt).bind(src);
  for (const [row, col, src, disp] of [[0, b, "=A1-A2", "10 Δ°C"], [1, b, "=MAX(A1:A2)", "30 °C"], [2, b, "=A2+C1", "25 °C"], [1, d, "=A1-A2", "10 Δ°C"], [2, d, "=A1", "30 °C"]]) {
    tt = T.change(tt, tr[row], col, {content: bind(src)});
    const expr = src.slice(1).replace(/MAX\(A1:A2\)/, "max(A1,A2)").replace(/A1/g, "30 °C").replace(/A2/g, "20 °C").replace(/C1/g, "5 Δ°C");
    const sh = WaffleCalculationCore.evaluate(expr, {displayUnit: col === d ? "Δ°C" : "°C"}), res = te.compute(tt).value(tr[row], col);
    deq([res.display, sh.display, res.copyText], [disp, disp, disp], src); }
  tt = tableLit(tt, tr[2], a, te.compute(tt).value(tr[0], b).copyText); eq(te.compute(tt).value(tr[2], a).display, "10 Δ°C");
  tt = T.change(tt, tr[2], b, {content: bind("=MAX(A1:A3)")}); eq(te.compute(tt).value(tr[2], b).diagnostic.code, "unit");
}
console.log("Table formula bindings, quantities, shared graph and clipboard passed.");
