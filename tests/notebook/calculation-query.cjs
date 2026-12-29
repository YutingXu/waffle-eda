"use strict";
const {assert, eq, deq, loadCalc} = require("../support/format2-test.cjs"), {C, core} = loadCalc("calculation-actions", "query-fields"), F = WaffleQueryFields;
const defs = [{id: "led", prefix: "D", generic: {family: "led"}}, {id: "diode", prefix: "D", generic: {family: "diode"}},
  {id: "res", prefix: "R", generic: {family: "resistor"}, parameters: {Ripple: {id: "ripple", value: "1", unit: "mV"}}}]
  .map(def => ({...def, name: def.id, symbol: {pins: [], shapes: []}}));
const project = Waffle.project("Shared quantities", defs), doc = project.documents[0]; doc.id = "sheet";
const part = (id, def, ref, extra = {}) => ({kind: "part", id, def, ref, x: 0, y: 0, ...extra});
const resistor = part("r1", "res", "R1", {value: "1k", parameters: {Power: "150m", TCR: "25", Ripple: "250"}});
const block = WaffleCalculationRecords.backing({id: "bias", x: 0, y: 0, source: "LEDs = count(LED) * 20 mA", assertions: [{id: "must-fit", source: "assert count(LED) = 2 ea", bindings: []}]});
doc.items.push(part("lamp1", "led", "D1"), part("lamp2", "led", "D2"), part("diode", "diode", "D3"), resistor, block);
const lazy = [], opts = {documentId: doc.id, revision: "s1"};
globalThis.WaffleLazy = {modules: () => ["WaffleDesignQuery"],
  need: n => (lazy.push(n), eq(n, "WaffleDesignQuery"), require("../../app/packages/query/design-query.js"), Promise.resolve(WaffleDesignQuery))};
const answer = (text, o = {}, rev = opts.revision) => C.answer({queryId: "test", documentId: doc.id, text, projectRevision: rev}, {project, ...o});
require("../support/async-suite.cjs")(async () => {
  deq([(await answer("10k || 4.7k")).display, (await answer("1/(2*pi*10k*10n)")).display, (await answer("assert R1.Power < 250m")).result.assertion.status,
    core.compareNominal((await answer("R1.TCR * 2")).result, core.quantity(50, "ppm/K")), (await answer("R1.Ripple")).display,
    (await answer("R1.Power * 2")).display, lazy, globalThis.WaffleDesignQuery], ["3.197 k", "1.592 k", "pass", 0, "250 mV", "300 mW", [], undefined]);
  const unchanged = JSON.stringify(project), first = await C.evaluate(project, {...opts, blockId: block.id});
  const invoice = await answer("count(LED)"), qty = F.describe(project, {kind: "bom", field: "qty"});
  const constant = F.adapt("250m", F.describe(project, {kind: "resistor", field: "power"})).quantity;
  const query = WaffleDesignQuery.compile("resistor where power < 250m", WaffleDesignQuery.context(project, doc));
  const mismatch = "resistor where power < 250mA", bad = "count(" + mismatch + ")", reads = [];
  const exact = await C.evaluate(project, {...opts, blockId: block.id, countQuery: (sel, ctx) => (reads.push([sel, ctx.documentId, ctx.revision]), WaffleDesignQuery.count(sel, ctx))});
  deq([lazy, first.records[0].result.display, first.records[0].assertions[0].status, C.evaluateSnapshot(project, opts).records, invoice.display, qty.unit,
    core.compareNominal(invoice.result, F.adapt("2 pcs", qty).quantity), (await answer('count(part where designator like "D*")')).display, constant.display,
    core.compareNominal(constant, core.evaluate("0.25 W")), query.ok, query.plan.matches(resistor),
    WaffleDesignQuery.compile(mismatch, WaffleDesignQuery.context(project, doc)).diagnostics[0].span, (await answer(bad)).span, reads, exact.records[0].assertions[0].status],
  [["WaffleDesignQuery"], "40 mA", "pass", first.records, "2 ea", "ea", 0, "3 ea", "250 mW", 0, true, true,
    [mismatch.indexOf("250"), mismatch.length], [bad.indexOf("250"), bad.length - 1], [["LED", doc.id, opts.revision]], "pass"]);
  const denied = {readProject: false}, fieldDenied = {canReadField: k => k !== "power"};
  const hidden = await answer("count(LED)", {authority: denied}), restricted = await answer("count(LED) * R1.Power", {authority: fieldDenied});
  const unsafe = C.evaluateExpressionSnapshot(project, {...opts, source: "R1.Power", authority: fieldDenied});
  const blocked = await C.evaluate(project, {...opts, blockId: block.id, authority: {documentIds: []}});
  const partial = await answer("assert count(LED) = 0 ea", {countQuery: () => ({count: 0, complete: false, status: "partial"})});
  const noRec = C.evaluateSnapshot(project, {...opts, authority: {documentIds: [doc.id]}});
  deq([hidden.state, hidden.diagnostic.code, hidden.result, restricted.diagnostic.code, restricted.result, unsafe.result.diagnostic.code, unsafe.bindings,
    (await answer("R1.Power", {authority: denied})).diagnostic.code, (await answer("2 * 3", {authority: denied})).display, blocked.diagnostic.code, blocked.records, partial.state,
    partial.diagnostic.code, (await answer("count(LED)", {countQuery: () => ({count: 0, complete: true, revision: "previous"})})).diagnostic.code,
    (await answer("count(LED)", {authority: {documentIds: [doc.id]}})).actions, noRec.records[0].result.ok],
  ["diagnostic", "denied", undefined, "denied", undefined, "denied", [], "denied", "6", "denied", [], "diagnostic", "partial", "stale", ["copy"], false]);
  assert.notEqual(noRec.records[0].assertions[0].status, "pass");
  const ctrl = new AbortController(), frozen = new AbortController(), isAbort = e => e.name === "AbortError";
  await assert.rejects(answer("count(LED)", {signal: ctrl.signal, countQuery: async () => (ctrl.abort(), {count: 2, complete: true})}), isAbort);
  assert.throws(() => C.evaluateExpressionSnapshot(project, {...opts, source: "(", signal: ctrl.signal}), isAbort);
  assert.throws(() => C.evaluateSnapshot(project, {...opts, signal: frozen.signal, countSnapshot: () => (frozen.abort(), {count: 2, complete: true})}), isAbort);
  eq(JSON.stringify(project), unchanged); doc.items.push(part("lamp3", "led", "D4"));
  const edited = await C.evaluate(project, {...opts, revision: "s2", blockId: block.id}); resistor.value = "10 mV";
  deq([edited.records[0].result.display, edited.records[0].assertions[0].status, C.evaluateExpressionSnapshot(project, {...opts, revision: "s3", source: "R1.Value"}).result.diagnostic.code,
    core.parseBoundValue("10 mV", {unit: "Ω"}).display], ["60 mA", "fail", "dimension", "10 mV"]);
  console.log("PASS shared query, native field and Quick Maths quantities, exact snapshot counts, cancellation, authority and no design writes");
});
