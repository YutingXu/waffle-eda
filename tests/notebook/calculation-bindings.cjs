"use strict";
const {eq, deq, ok, match, loadCalc, str, calcBench} = require("../support/format2-test.cjs");
const {C, R, U, J} = loadCalc("net-intent", "signals", "altium-rules", "rules", "project-rules",
  "drc-findings", "erc-findings", "checks", "erc", "waivers", "output-jobs", "release");
const E = WaffleERC, calcFindings = p => E.run(p, {time: new Date(0)}).messages.filter(m => m.check === "calculationAssertion").map(m => WaffleERCFindings.fromERC(m));
const ercJob = name => ({name, outputs: [{id: "erc", kind: "erc", options: {format: "json"}}]});
async function futureAssertionScope() {
  const {project, a, place} = calcBench(), normal = await place(a, "calc", "3 V", ["assert count(LED) = 0 ea"]), primary = await place(a, "check", "assert 1 < 2");
  C.syncRules(project); let reads = 0; const countSnapshot = () => (reads++, {complete: true, count: 0});
  const prev = C.evaluateSnapshot(project, {countSnapshot}), ptrs = project.rules.list.filter(r => r.type === "ercCalculationAssertion");
  ok(reads === 1 && prev.records.every(r => r.assertions[0].status === "pass"));
  const scope = {languageVersion: 2, source: "object when future"}; for (const p of ptrs) { p.scope = scope; p.severity = "warning"; }
  WaffleProjectRules.validate(project.rules); const snap = C.evaluateSnapshot(project, {countSnapshot}), main = snap.records.find(r => r.blockId === primary.id);
  deq([reads, main.result.diagnostic.code, R.staticOutput(R.read(primary), main, "KiCad").fidelity.status, snap.records.find(r => r.blockId === normal.id).result.display],
    [1, "language-version", "incomplete", "3 V"]);
  for (const row of snap.records) deq([row.assertions[0].status, row.assertions[0].result.ok, row.assertions[0].result.diagnostic.span], ["incomplete", false, [0, scope.source.length]]);
  for (const frozen of [prev, snap]) { const erc = E.run(project, {calculationSnapshot: frozen}), matched = erc.messages.filter(m => ptrs.some(p => p.id === m.ruleId));
    deq([erc.complete, erc.passed, erc.diagnostics.length, matched.length], [false, false, 2, 2]);
    for (const m of matched) deq([m.detail.status, m.detail.scopeDiagnostic.side, m.detail.scopeDiagnostic.span], ["incomplete", "scope", [0, scope.source.length]]); }
  const pending = E.run(project, {calculationSnapshot: {records: []}}), job = ercJob("Future rule coverage");
  const raw = WaffleOutputJobs.run(project, job).files[0].data, rep = JSON.parse(typeof raw === "string" ? raw : str(raw));
  for (const f of calcFindings(project)) WaffleWaivers.waive(project, f, {note: "Old arithmetic waiver", holds: "always"});
  deq([pending.complete, pending.messages.filter(m => m.check === "ruleScope").length, rep.complete, rep.diagnostics.length,
    WaffleRelease.preflight(project, job).checks.find(c => c.id === "erc").status], [false, 2, false, 2, "fail"]);
  for (const p of ptrs) p.enabled = false; ok(C.evaluateSnapshot(project).records.every(r => r.assertions[0].status === "disabled") && E.run(project).complete);
}
async function stableBindingsAndRules() {
  const {project, a, b, r, c, place, resultOf} = calcBench();
  const note = await place(a, "corner", "f_c = 1/(2*pi*R5*C3)", ["assert f_c > 10 kHz", "assert 3.4 V = 3.3 V ± 2%"]);
  note.calculation.assertions[0].bindings = (await C.bindSource(project, {documentId: a.id, source: note.calculation.assertions[0].source})).bindings;
  const ptrs = () => project.rules.list.filter(x => x.type === "ercCalculationAssertion"); deq([C.syncRules(project), C.syncRules(project), ptrs().length], [true, false, 2]);
  const [first, second] = ptrs(), row = resultOf("corner"), [finding] = calcFindings(project), job = ercJob("Release check");
  const gate = () => WaffleRelease.preflight(project, job).checks.find(x => x.id === "erc"), rep = WaffleOutputJobs.run(project, job).files[0].data;
  deq([row.result.display, row.result.warnings.includes("tolerance unknown: R5, C3"), row.assertions[0].result.warnings.includes("tolerance unknown: R5, C3"),
    row.assertions.map(x => x.status), finding.ruleId, finding.origin, finding.objects[0].id, finding.detail.span, finding.detail.actual, gate().status],
  ["15.92 kHz", true, true, ["pass", "fail"], second.id, {kind: "calculation", sheet: a.id, object: note.id, assertion: note.calculation.assertions[1].id},
    "corner", [0, note.calculation.assertions[1].source.length], {min: 3.4, max: 3.4}, "fail"]);
  ok(gate().items.some(x => x.target.id === "corner")); match(finding.text, /Fail.*3.4 V.*3.234 V.*3.366 V/); match(typeof rep === "string" ? rep : str(rep), /calculationAssertion/);
  WaffleProjectRules.edit(project, book => { book.calculationTolerances = {resistor: .01}; });
  const assumed = resultOf("corner").result; ok(assumed.warnings.includes("default tolerance: R5 (±1%)") && assumed.warnings.includes("tolerance unknown: C3"));
  r.parameters = {Tolerance: "0%"}; c.parameters = {Tolerance: "5%"};
  const decl = resultOf("corner").result; ok(decl.warnings.length === 0 && decl.worst.min < decl.value && decl.value < decl.worst.max);
  WaffleWaivers.waive(project, finding, {note: "Fixture waiver", holds: "always"}); ok(!gate().items.some(x => x.target.id === "corner"));
  note.x = 50; deq([calcFindings(project)[0].key, WaffleWaivers.match(project, calcFindings(project)).waived.length], [finding.key, 1]);
  note.calculation.assertions[1].source = "assert 3.5 V = 3.3 V ± 2%"; const drift = calcFindings(project)[0];
  deq([drift.key, WaffleWaivers.match(project, [drift]).stale.length, gate().status], [finding.key, 1, "fail"]);
  r.ref = "R6"; const saved = note.calculation.bindings.find(x => x.name === "R5");
  const kept = await C.bindSource(project, {source: "f_c = (1/(2*pi*R5*C3))", previousSource: note.text, bindings: note.calculation.bindings, documentId: a.id});
  deq([kept.bindings.find(x => x.name === "R5").id, kept.bindings.find(x => x.name === "R5").target.itemId, resultOf("corner").result.display], [saved.id, "r5-old", "15.92 kHz"]);
  a.items.splice(a.items.indexOf(r), 1, {...r, id: "replacement", ref: "R5", value: "5k"});
  deq([resultOf("corner").result.diagnostic.code, C.evaluateExpressionSnapshot(project, {source: "R5 + 0Ω", documentId: a.id}).result.value], ["missing", 5000]);
  a.items.push(r); eq(resultOf("corner").result.display, "15.92 kHz"); a.items.splice(a.items.indexOf(note), 1); b.items.push(note);
  for (const bn of note.calculation.assertions[0].bindings) bn.target = WaffleNoteFields.remap(bn.target, {docIds: new Map([[a.id, b.id]])});
  C.syncRules(project); deq(ptrs().map(x => x.id), [first.id, second.id]); ok(ptrs().every(x => x.origin.sheet === b.id));
  WaffleProjectRules.edit(project, book => { book.list.find(x => x.id === second.id).enabled = false; }); deq([resultOf("corner").assertions[1].status, calcFindings(project).length], ["disabled", 0]);
}
async function cyclesAndIncremental() {
  const {project, a, b, place, resultOf} = calcBench(), left = await place(a, "left", "ALPHA = 1");
  await place(b, "right", "BETA = ALPHA + 1"); await place(b, "blocked", "BETA + 1"); await place(b, "independent", "2 + 2");
  left.text = "ALPHA = BETA + 1"; left.calculation.bindings = (await C.bindSource(project, {documentId: a.id, source: left.text})).bindings;
  const byId = new Map(C.evaluateSnapshot(project).records.map(r => [r.blockId, r.result])), self = await place(a, "self", "SELF = 3");
  self.text = "SELF = SELF"; self.calculation.bindings = (await C.bindSource(project, {documentId: a.id, source: self.text})).bindings;
  deq([byId.get("left").diagnostic.code, byId.get("right").diagnostic.code, new Set(byId.get("left").diagnostic.cycle.map(x => x.blockId)),
    byId.get("blocked").diagnostic.code, byId.get("independent").value, resultOf("self").result.diagnostic.cycle.map(x => x.blockId)],
  ["cycle", "cycle", new Set(["left", "right"]), "dependency", 4, ["self", "self"]]);
  project.signals = {version: 1, tags: [], signals: [{id: "power", name: "VDD_48V", kind: "single", legs: [{nets: ["VDD_48V"]}], params: {Voltage: "12"}}]};
  const sig0 = project.signals.signals[0], expr = (s = "net VDD_48V.voltage + 1 V") => C.evaluateExpressionSnapshot(project, {source: s, documentId: a.id}).result;
  eq(expr().diagnostic.code, "voltage-required"); sig0.params.Voltage = "12 V"; eq(expr().value, 13);
  delete sig0.params; eq(expr().ok, false); sig0.intent = {confirmed: true, voltage: 48}; eq(expr().value, 49);
  sig0.name = "48V"; eq(expr("net 48V.voltage + 1 V").value, 49); sig0.name = "Battery +/A::sense.1";
  const sig = await place(a, "quoted", 'net "Battery +/A::sense.1".voltage + 1 V'); eq(sig.calculation.bindings[0].target.signalId, "power");
  sig0.name = "Battery supply"; eq(resultOf("quoted").result.value, 49);
  project.parameters = [{id: "old-gain", name: "Gain", value: "2"}]; const gain = await place(a, "gain", "project.Gain * 2"); eq(resultOf("gain").result.value, 4);
  project.parameters[0].name = "GainRenamed"; eq(resultOf("gain").result.value, 4);
  project.parameters = [{id: "new-gain", name: "Gain", value: "7"}]; deq([resultOf("gain").result.ok, expr(gain.text).value], [false, 14]);
  const bench = calcBench(); await bench.place(bench.a, "leader", "LEADER = R5 + 0Ω"); await bench.place(bench.b, "follower", "LEADER + 1Ω", ["assert LEADER > 1kΩ"]);
  for (let n = 0; n < 497; n++) (n % 2 ? bench.a : bench.b).items.push(R.backing({id: "independent-" + n, x: 0, y: n, source: "2 + 2"}));
  const D = WaffleCalculationDesign.create(bench.project, J), hist = [], fut = [], mark = () => U.mark(bench.project, {current: bench.a.id}); mark();
  const read = rev => { D.sync(rev); const {request, selection} = D.plan(), ev = WaffleCalculationGraph.task(request); D.accept(ev);
    const snap = D.snapshot(selection, ev.stats, rev); deq(snap.records, C.evaluateSnapshot(bench.project).records);
    return {snapshot: snap, sent: request.nodes.length, known: request.known.length}; };
  const fol = rev => read(rev).snapshot.records.find(x => x.blockId === "follower").result, init = read(0); eq(init.sent, 500);
  U.checkpoint(hist, fut, mark(), "Edit one bound part"); bench.r.value = "5k"; J.record(bench.project, {doc: bench.a, items: [bench.r]});
  const next = read(1); deq([next.sent, next.known, next.snapshot.stats.reads - init.snapshot.stats.reads,
    next.snapshot.records.find(x => x.blockId === "follower").result.value], [3, 0, 1, 5001]);
  U.jump(hist, fut, mark(), -1); eq(fol(2).value, 10001); U.jump(hist, fut, mark(), 1); eq(fol(3).value, 5001); U.checkpoint(hist, fut, mark(), "Delete the calculation");
  const old = bench.a.items.find(x => x.id === "leader"); bench.a.items.splice(bench.a.items.indexOf(old), 1); J.record(bench.project, {doc: bench.a, items: [old]});
  eq(fol(4).ok, false); U.jump(hist, fut, mark(), -1); eq(fol(5).value, 5001); U.reset();
  if (typeof AbortController !== "function") return;
  let occ = "input/one"; const host = {project: () => bench.project, revision: () => 1, currentId: () => bench.a.id, instanceId: () => occ, on() {}};
  const res = await C.answer({queryId: 31, text: "2+2", projectRevision: 1, documentId: bench.a.id, instanceId: occ}, {host, project: bench.project});
  deq([res.state, C.resolvePaletteAnswer(res).result.value], ["ready", 4]); occ = "input/two"; eq(C.resolvePaletteAnswer(res), null);
}
require("../support/async-suite.cjs")(async () => { await stableBindingsAndRules(); await futureAssertionScope(); await cyclesAndIncremental();
  console.log("calculation bindings: stable fields, qualified voltage, cycles, assertion rules, waivers and 500-node incremental equivalence passed"); });
