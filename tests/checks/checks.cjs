"use strict";
// The unified check engine (app/shell/problems-diagnostics/checks.js):
//   - the registry covers every DRC rule type, ERC check, DFM check and Design Insight, under stable ids;
//   - the adapters turn each engine's own output into the one violation shape without losing or merging
//     anything, on the native design corpus and original public PiDP board (keys are stable, positions are not part of them, and a
//     DRC keys use rule type, rule name and the physical subject or net);
//   - its clients of WaffleFollow: an edit plans layout rules in the "check" rank and slices live ERC, a
//     newer edit abandons a pass in flight, long passes run in slices, a covered window waits, nothing
//     runs while the documents are unchanged;
//   - live ERC: the sliced, graph-cached run equals a fresh run after edits; findings are hints until
//     Compile reports them, then keep their severity; the preference shows real severities.
// Run: scripts/test-jsc.sh checks   (or node tests/checks/checks.cjs)
const assert = require("node:assert/strict");
const {nativeCADCases}=require("../support/native-cad.cjs");
const {publicPiDP}=require("../support/public-pidp.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
globalThis.WafflePref = {get: (k, d) => d};
for (const m of ["i18n", "model", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "pcb-appearance", "pcb-pours", "altium-rules",
  "pcb-draw", "component-classes", "rules", "signals", "viastack", "polygon-pour", "net-ties", "connectivity", "messages", "erc", "drc", "undo-store", "eco",
  "fab-presets", "packages/fab-outputs/presets/jlcpcb", "pcb-text-rich", "pcb-text", "vectorize", "dfm", "insights", "insights-pcb", "insights-sch", "drc-fixes", "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks", "erc-live", "drc-live", "drc-view"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../support/drc-geometry.cjs");
const K = WaffleChecks, A = Waffle, U = WaffleUndoStore, J = WaffleJournal, E = WaffleERC, R = WaffleRules;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

test("the registry covers every engine under namespaced ids", () => {
  for (const type of R.checkedTypes) assert.ok(WaffleFindings.check("layout." + type), "DRC type " + type);
  for (const type of Object.keys(R.types)) assert.ok(WaffleFindings.check("layout." + type), "rule type " + type);
  for (const c of E.CHECKS) assert.ok(WaffleFindings.check("schematic." + c.id), "ERC check " + c.id);
  assert.ok(WaffleFindings.check("schematic.pinMatrix"));
  for (const c of WaffleDFM.CHECKS) assert.equal(WaffleFindings.check("layout.fab." + c.id)?.source, "dfm", "DFM check " + c.id);
  for (const c of WaffleInsights.checks()) {
    const e = WaffleFindings.check((c.kind === "pcb" ? "layout" : "schematic") + ".hint." + c.id);
    assert.ok(e, "insight " + c.id); assert.equal(e.source, "insights");
  }
  for (const k of Object.keys(WaffleDRCFixes.EXTRA)) assert.ok(WaffleFindings.check("layout." + k), "extra " + k);
  assert.throws(() => WaffleFindings.provide({id: "x", finding: x => x, checks: [{id: "clearance"}]}), /namespaced/);
  assert.equal(WaffleFindings.title("layout.clearance"), R.types.clearance.title);
  assert.equal(WaffleFindings.title("schematic.floatingInputs"), "Floating input pins");
});

test("adapters keep every finding of every engine on the corpus, with stable position-free keys", () => {
  let total=0;
  for (const [label,design] of [...nativeCADCases(),["PiDP-11",publicPiDP()]]) {
    const p=A.validate(design), defs=defsOf(p);
    for (const d of p.documents.filter(x => x.kind === "pcb")) {
      if (d.pcbDrawing?.sourceFill) WafflePolygonPour.adopt(d, defs, {project: p});
      const r = R.drc(d, defs, R.stored(d, p) || R.defaults(), {limit: 100000, connections: () => WaffleConnectivity.inspect(d, defs)});
      const vs = r.violations.map(v => WaffleDRCFindings.fromDRC(v, d));
      assert.equal(vs.length, r.violations.length, label + ": every DRC violation converts");
      for (const [i, v] of vs.entries()) {
        const x = r.violations[i];
        assert.equal(v.raw, x); assert.equal(v.check, "layout." + x.type); assert.equal(v.domain, "layout"); assert.ok(["error", "warning"].includes(v.severity));
        const legacy = WaffleFindings.keyOf("layout." + x.type, x.ruleName || "", [x.id, x.otherId]);
        const net = x.net || /^Net (\S+)/.exec(x.title || "")?.[1]; // as fromDRC: the violation's net, else its title
        const padIndex = x.type === "annularRing" ? x.subject?.padIndex : null;
        if (padIndex != null) {
          assert.equal(v.key, WaffleFindings.keyOf(v.check, x.ruleName || "", [x.id], x.subject.padKey));
          assert.ok(v.keys.includes(legacy), "saved component-wide ring waivers retain the original key");
        } else if (x.type === "short") {
          // A short is one pair of nets (or the nets copper of no net joins): its nets are in its key, and a
          // waiver of its island's one short (keyed on that short's objects before shorts were per pair)
          // still finds it.
          assert.equal(v.key, WaffleFindings.keyOf(v.check, x.ruleName || "", [x.id, x.otherId], "nets:" + x.subject.nets.join(",")));
          assert.ok(v.keys.includes(WaffleFindings.keyOf(v.check, x.ruleName || "", x.subject.island || [x.id, x.otherId])), "an island's earlier waiver still finds its shorts");
        } else if (x.subject?.legendPrimitive) {
          assert.equal(v.key, WaffleFindings.keyOf(v.check, x.ruleName || "", [x.id,x.otherId], "legend:" + x.subject.legendPrimitive),
            "physical legend primitives on the same component keep distinct identities");
        } else if (x.within) {
          assert.equal(v.key, WaffleFindings.keyOf(v.check, x.ruleName || "", [x.id, x.otherId], "in:" + x.within));
          assert.ok(v.keys.includes(legacy), "a waiver saved for the whole component still matches");
        } else assert.equal(v.key, ["unrouted", "length", "matchedLengths", "delay", "matchedDelays"].includes(x.type) && net ? WaffleFindings.keyOf(v.check, x.ruleName || "", [], "net:" + net) : legacy,
          "the remaining keys use their objects, or the net for net-wide checks");
        assert.ok(!JSON.stringify(v).includes('"raw"'), "the engine's object is not serialised");
        if (x.actual != null) assert.equal(v.measure.actual, x.actual);
      }
      // A move keeps the key.
      const moved = WaffleDRCFindings.fromDRC({...r.violations[0], at: [999, 999]}, d);
      if (vs[0]) assert.equal(moved.key, vs[0].key);
      total += vs.length;
      const dfm = WaffleDFM.run(d, defs, WaffleFabPresets.limits("jlcpcb-2l"), {project: p});
      const fv = dfm.issues.map(i => WaffleDFMFindings.fromDFM(i, d, "jlcpcb-2l"));
      assert.equal(fv.filter(Boolean).length, dfm.issues.length, label + ": every DFM issue converts");
      for (const v of fv) { assert.ok(v.check.startsWith("layout.fab.")); assert.equal(v.origin.kind, "fab"); assert.ok(WaffleFindings.check(v.check), v.check); }
      const ins = WaffleInsights.analyze(p, d, defs).insights.map(WaffleInsightsFindings.fromInsight);
      for (const v of ins) { assert.equal(v.severity, "hint"); assert.ok(WaffleFindings.check(v.check), v.check); }
    }
    const e = E.run(p), problems = e.messages.filter(m => ["Fatal", "Error", "Warning"].includes(m.class) && m.check);
    const ev = e.messages.map(m => WaffleERCFindings.fromERC(m)).filter(Boolean);
    assert.equal(ev.length, problems.length, label + ": every ERC problem converts, Info rows do not");
    for (const v of ev) { assert.ok(WaffleFindings.check(v.check), v.check); assert.equal(v.domain, "schematic"); assert.ok(["fatal", "error", "warning"].includes(v.severity)); }
    total += ev.length;
  }
  assert.ok(total > 50, "the corpus has findings to convert (" + total + ")");
});

test("the store publishes lazily and filters by document, source, domain and severity", () => {
  K.clear();
  let calls = 0;
  const adapt = v => { calls++; return WaffleDRCFindings.fromDRC(v, "b1"); };
  const list = [{type: "clearance", ruleName: "Clearance", id: "a", otherId: "b", at: [1, 1], actual: .1, required: .2, limit: "min", title: "A ↔ B"},
    {type: "unrouted", ruleName: "Unrouted", id: "c", at: [2, 2], title: "Net N between A and B"}];
  K.publish("b1", "drc", list, adapt);
  assert.equal(calls, 0, "nothing converts on publish");
  assert.equal(K.violations({doc: "b1"}).length, 2); assert.equal(calls, 2);
  K.violations({doc: "b1"}); assert.equal(calls, 2, "conversion is cached until the next publish");
  assert.equal(K.publish("b1", "drc", list, adapt), false, "the same list publishes nothing");
  assert.deepEqual(K.violations({severity: "warning"}).map(v => v.check), ["layout.unrouted"]);
  const s = K.summary({doc: "b1"}); assert.equal(s.error, 1); assert.equal(s.warning, 1);
  K.publish("project", "erc", [{class: "Warning", check: "unconnectedPins", text: "Unconnected pin U1-1", documentId: "s1", objectId: "u1", point: [0, 0]}], m => WaffleERCFindings.fromERC(m));
  assert.equal(K.violations({domain: "schematic"}).length, 1); assert.equal(K.violations({doc: "s1"}).length, 1);
  K.clear("b1"); assert.equal(K.violations({domain: "layout"}).length, 0);
  K.clear();
});

test("duplicate checks merge: one finding per object, the stricter limit, old ids as aliases", () => {
  K.clear();
  const drc = [{type: "annularRing", ruleId: "r", ruleName: "MinimumAnnularRing", id: "v1", at: [0, 0], actual: .05, required: .1, limit: "min", title: "Via v1"},
    {type: "holeToHole", ruleId: "h", ruleName: "HoleToHole", id: "v3", otherId: "v4", at: [5, 5], actual: .2, required: .3, limit: "min", title: "Via ↔ Via"}];
  K.publish("b", "drc", drc, v => WaffleDRCFindings.fromDRC(v, "b"));
  K.publish("b", "dfm", [{check: "ring", level: "error", title: "Annular ring", text: "Via: annular ring 0.05 mm is below the 0.13 mm via minimum.", id: "v1", at: [0, 0], actual: .05, required: .13},
    {check: "holeToHole", level: "error", title: "Pad hole to hole", text: "holes 0.2 mm apart (minimum 0.25 mm).", id: "v3", otherId: "v4", at: [5, 5], actual: .2, required: .25}], i => WaffleDFMFindings.fromDFM(i, "b", "jlcpcb-2l"));
  K.publish("b", "insights", [{check: "ringMin", kind: "pcb", severity: "tip", message: "Ring at the minimum", objects: ["v1"], at: [0, 0], doc: "b", key: "ringMin:aa"},
    {check: "ringMin", kind: "pcb", severity: "tip", message: "Ring at the minimum", objects: ["v2"], at: [3, 0], doc: "b", key: "ringMin:bb"}], WaffleInsightsFindings.fromInsight);
  const merged = K.violations({doc: "b", merge: true});
  const ring = merged.filter(v => v.check === "layout.annularRing");
  assert.equal(ring.length, 2, "v1 once (DRC, DFM and the hint together) and v2's hint");
  const v1 = ring.find(v => v.objects[0].id === "v1");
  assert.equal(v1.severity, "error"); assert.equal(v1.measure.required, .13, "the stricter limit (the fab's 0.13 mm over the rule's 0.1 mm)");
  assert.equal(v1.bound, "fab"); assert.ok(v1.fab); assert.match(v1.text, /the fab's limit \(jlcpcb-2l\) applied/); assert.deepEqual(v1.merged, ["layout.annularRing"]);
  // Unit-bearing DFM findings keep their `said` parts across merge (both single aliased and merged with DRC).
  const saidDFM = WaffleDFMFindings.fromDFM({check: "ring", level: "error", title: "Annular ring", text: "0.05 mm", said: {text: ["Via ring ", [0.05, "mm"]]}, id: "v9", at: [0, 0], actual: .05, required: .13}, "b", "jlcpcb-2l");
  const singleMerged = WaffleFindings.merge([saidDFM])[0];
  assert.equal(singleMerged.bound, "fab"); assert.equal(singleMerged.fab, true);
  assert.match(WaffleFindings.text(singleMerged, "mil"), /mil/, "single aliased DFM finding keeps unit-convertible said parts");
  const drcSame = WaffleDRCFindings.fromDRC({type: "annularRing", ruleName: "Ring", id: "v9", at: [0, 0], actual: .05, required: .1, limit: "min", title: "Via v9"}, "b");
  const bothMerged = WaffleFindings.merge([drcSame, saidDFM])[0];
  assert.match(WaffleFindings.text(bothMerged, "mil"), /mil.*stricter of the rule and the fab's limit: the fab's limit \(jlcpcb-2l\) applied/);
  const v2 = ring.find(v => v.objects[0].id === "v2");
  assert.equal(v2.severity, "hint"); assert.equal(v2.alias, "layout.hint.ringMin");
  const h = merged.filter(v => v.check === "layout.holeToHole");
  assert.equal(h.length, 1); assert.equal(h[0].measure.required, .3, "the rule's 0.3 mm is stricter here"); assert.equal(h[0].bound, "rule");
  assert.equal(K.violations({doc: "b", merge: true, check: "layout.fab.ring"}).length, 2, "the old id filters the merged check");
  assert.equal(K.violations({doc: "b"}).length, 6, "without merge every engine's finding is there");
  // Merged again, the same findings give the same merged objects (a reader keeps its rows).
  const again = K.violations({doc: "b", merge: true});
  assert.equal(again.find(v => v.check === "layout.annularRing" && v.objects[0].id === "v1"), v1, "the merged finding is kept");
  assert.equal(again.find(v => v.check === "layout.annularRing" && v.objects[0].id === "v2"), v2, "a hint under the merged id is kept");
  assert.ok(K.shadowed(WaffleInsightsFindings.fromInsight({check: "ringMin", kind: "pcb", objects: ["v1"], at: [0, 0], doc: "b", key: "ringMin:aa"})), "the v1 hint's marker is left out");
  assert.ok(!K.shadowed(WaffleInsightsFindings.fromInsight({check: "ringMin", kind: "pcb", objects: ["v2"], at: [3, 0], doc: "b", key: "ringMin:bb"})));
  K.clear();
});

// Review regressions (2026-11-20): pair checks, same-engine findings, waived rows, keys.
test("merge groups pair checks by both objects and never merges two findings of one engine", () => {
  const drc = [
    {type: "silkToMask", ruleName: "SilkToMask", id: "S1", otherId: "P1", actual: 0, required: .1, limit: "min", at: [0, 0], title: "S1 ↔ P1"},
    {type: "silkToMask", ruleName: "SilkToMask", id: "S1", otherId: "P2", actual: .05, required: .1, limit: "min", at: [1, 0], title: "S1 ↔ P2"},
    {type: "holeToHole", ruleName: "H2H", id: "V9", otherId: "V1", actual: .2, required: .25, limit: "min", at: [5, 5], title: "V9 ↔ V1"},
    {type: "holeToHole", ruleName: "H2H", id: "V9", otherId: "V2", actual: .2, required: .25, limit: "min", at: [6, 5], title: "V9 ↔ V2"}].map(x => WaffleDRCFindings.fromDRC(x, "B"));
  const dfm = [WaffleDFMFindings.fromDFM({check: "holeToHole", level: "error", title: "Hole to hole", text: "x", id: "V1", otherId: "V9", actual: .2, required: .3, at: [5, 5]}, "B", "jlc"),
    WaffleDFMFindings.fromDFM({check: "acid", level: "warning", title: "Acid trap", text: "j1", id: "T1", at: [0, 0], actual: 30, required: 45, unit: "°"}, "B", "jlc"),
    WaffleDFMFindings.fromDFM({check: "acid", level: "warning", title: "Acid trap", text: "j2", id: "T1", at: [9, 9], actual: 20, required: 45, unit: "°"}, "B", "jlc")];
  const m = WaffleFindings.merge([...drc, ...dfm]);
  assert.equal(m.length, 6, "S1↔P1, S1↔P2, V9↔V1 (DRC and DFM, in either order), V9↔V2 and both acid traps");
  const h = m.filter(v => v.check === "layout.holeToHole");
  assert.equal(h.length, 2);
  const both = h.find(v => v.objects.some(o => o.id === "V1"));
  assert.equal(both.measure.required, .3); assert.equal(both.bound, "fab"); assert.ok(both.keys.includes(drc[2].key), "the merged problem answers to the DRC finding's key too");
  assert.ok(!m.filter(v => v.alias === "layout.fab.acid" || v.check === "layout.fab.acid").some(v => /stricter/.test(v.text)), "one engine's two findings are not 'stricter of' each other");
  assert.equal(m.filter(v => v.check === "layout.silkToMask").length, 2);
});

test("acuteAngle and viasUnderSmd key, merge and shadow per corner and per via/pad", () => {
  K.clear();
  const drc = [
    {type: "acuteAngle", ruleName: "AA60", id: "T1", actual: 45, required: 60, limit: "min", unit: "°", at: [10, 10], title: "Track T1"},
    {type: "viasUnderSmd", ruleName: "VIP", id: "V1", otherId: "U1", subject: {pad: "1"}, at: [20, 10], otherAt: [20, 10], title: "Via ↔ Pad U1-1"}
  ];
  const drc2 = {type: "acuteAngle", ruleName: "AA60", id: "T1", actual: 50, required: 60, limit: "min", unit: "°", at: [30, 10], title: "Track T1"};
  const vipSamePart = {type: "viasUnderSmd", ruleName: "VIP", id: "V2", otherId: "U1", subject: {pad: "2"}, at: [24, 10], otherAt: [24, 10], title: "Via ↔ Pad U1-2"};
  assert.notEqual(WaffleDRCFindings.fromDRC(drc[0], "B").key, WaffleDRCFindings.fromDRC(drc2, "B").key, "distinct acute corners on one track have distinct DRC keys");
  assert.notEqual(WaffleDRCFindings.fromDRC(drc[1], "B").key, WaffleDRCFindings.fromDRC(vipSamePart, "B").key, "distinct vias under one part have distinct DRC keys");
  assert.notEqual(
    WaffleDRCFindings.fromDRC(drc[1], "B").key,
    WaffleDRCFindings.fromDRC({...drc[1], subject: {pad: "2"}, otherAt: [21, 10]}, "B").key,
    "one via bridging two pads of one part gets distinct keys per pad"
  );
  K.publish("B", "drc", drc, v => WaffleDRCFindings.fromDRC(v, "B"));
  K.publish("B", "insights", [
    {check: "acuteAngle", kind: "pcb", severity: "tip", objects: ["T1"], at: [10, 10], doc: "B", sig: "corner|1|9|Top"},
    {check: "acuteAngle", kind: "pcb", severity: "tip", objects: ["T1"], at: [30, 10], doc: "B", sig: "corner|2|15|Top"},
    {check: "viaInPad", kind: "pcb", severity: "advice", objects: ["V1", "U1"], subject: {pad: "1"}, at: [20, 10], doc: "B", sig: "vip|1|none"},
    {check: "viaInPad", kind: "pcb", severity: "advice", objects: ["V2", "U1"], subject: {pad: "2"}, at: [24, 10], doc: "B", sig: "vip|2|none"}
  ], WaffleInsightsFindings.fromInsight);
  assert.equal(K.shadowed(WaffleInsightsFindings.fromInsight({check: "acuteAngle", kind: "pcb", objects: ["T1"], at: [10, 10], doc: "B", sig: "corner|1|9|Top"})), true);
  assert.equal(K.shadowed(WaffleInsightsFindings.fromInsight({check: "acuteAngle", kind: "pcb", objects: ["T1"], at: [30, 10], doc: "B", sig: "corner|2|15|Top"})), false);
  assert.equal(K.shadowed(WaffleInsightsFindings.fromInsight({check: "viaInPad", kind: "pcb", objects: ["V1", "U1"], subject: {pad: "1"}, at: [20, 10], doc: "B", sig: "vip|1|none"})), true);
  assert.equal(K.shadowed(WaffleInsightsFindings.fromInsight({check: "viaInPad", kind: "pcb", objects: ["V2", "U1"], subject: {pad: "2"}, at: [24, 10], doc: "B", sig: "vip|2|none"})), false);
  const merged = K.violations({doc: "B", merge: true});
  assert.equal(merged.length, 4, "Corner A merged, Corner B unshadowed hint, V1 merged, V2 unshadowed hint");
  K.clear();
});

test("ERC keys: structured, not the message text; net-wide DRC keyed on the net", () => {
  const e1 = {class: "Warning", check: "danglingWires", text: "Unconnected wire end on net Net-7", sig: "end:0", documentId: "S", objectId: "W1", point: [0, 0]};
  assert.equal(WaffleERCFindings.fromERC(e1).key, WaffleERCFindings.fromERC({...e1, text: "Unconnected wire end on net Net-8"}).key, "an auto net renumbered by an unrelated edit keeps the key");
  assert.notEqual(WaffleERCFindings.fromERC(e1).key, WaffleERCFindings.fromERC({...e1, sig: "end:1"}).key, "the two ends of one wire are two findings");
  // A real wire dangling at both ends.
  const sheet = {kind: "schematic", id: "s", name: "S", items: [{kind: "wire", id: "w", points: [[0, 0], [10, 0]]}]};
  const keys = E.run({format: "atrium", name: "P", library: [], documents: [sheet]}).messages.filter(m => m.check === "danglingWires").map(m => WaffleERCFindings.fromERC(m).key);
  assert.equal(new Set(keys).size, 2);
  const len = (id, title) => WaffleDRCFindings.fromDRC({type: "matchedLengths", ruleName: "DDR", id, actual: 48, required: 49, limit: "min", title}, "B");
  const a = len("T1", "Net A against longest 50 mm"), b = len("T7", "Net A against longest 52 mm");
  assert.equal(a.key, b.key, "a net-wide finding keeps its key when its representative track or target changes");
  assert.deepEqual(a.subject, {net: "A"});
});

test("waived board violations are neither problems nor counted, and are listed once on request", () => {
  K.clear();
  const dv = {type: "clearance", ruleName: "Clearance", id: "t1", otherId: "t2", actual: .1, required: .2, limit: "min", at: [1, 1], title: "t1 ↔ t2"}, a = v => WaffleDRCFindings.fromDRC(v, "b");
  K.publish("b", "drc", [], a);
  K.publish("b", "drc-waived", [{...dv, waived: {id: "w1", note: "ok"}}], a, {waived: true});
  assert.equal(K.violations({}).length, 0); assert.equal(K.summary({}).error, 0);
  assert.equal(K.violations({waived: true}).length, 1); assert.equal(K.violations({source: "drc-waived"}).length, 1);
  assert.equal(K.violations({waived: "only"}).length, 1); assert.equal(K.problemReport({documents: []}).waived.length, 1);
  K.clear();
});

test("one text at several of its strokes keeps a problem for each, and any of them hides a hint about the text", () => {
  K.clear();
  const silk = slot => ({type: "silkToMask", ruleName: "Silk", id: "r1", actual: .05, required: .1, limit: "min", at: [1, 1], title: "R1", subject: {legendPrimitive: slot}});
  const hint = WaffleInsightsFindings.fromInsight({check: "silk", kind: "pcb", severity: "tip", doc: "b", objects: ["r1"], at: [1, 1], message: "Silkscreen on a pad", key: "silk:r1"});
  K.publish("b", "drc", [silk("reference/pad:0"), silk("reference/pad:1")], v => WaffleDRCFindings.fromDRC(v, "b"));
  assert.equal(K.violations({merge: true}).length, 2);
  assert.ok(K.shadowed(hint), "the hint names the text, not a stroke of it");
  // The fab's limit on the text names no stroke, so it stays beside the one the rule reports.
  K.publish("b", "drc", [silk("reference/pad:0")], v => WaffleDRCFindings.fromDRC(v, "b"));
  K.publish("b", "dfm", [{check: "silkPad", level: "warning", title: "Silk to pad", text: "0.05 mm", id: "r1", actual: .05, required: .1, at: [1, 1]}], v => WaffleDFMFindings.fromDFM(v, "b", null));
  assert.equal(K.violations({merge: true}).length, 2);
  K.clear();
  assert.ok(!K.shadowed(hint));
});

test("a waiver with no finding is stale once a run settles its check on the board, and not before", () => {
  require("../../app/kernel/findings/waivers.js");
  const waiver = check => ({id: check, key: WaffleFindings.keyOf(check, "R", ["kept"]), check, holds: "always", objects: ["kept"], geometry: {}});
  const p = {documents: [{id: "b", kind: "pcb", name: "B", items: [{id: "kept", kind: "via"}], drcWaivers: ["layout.clearance", "layout.length", "layout.fab.minHole", "layout.retired", "layout.fab.retired", "schematic.retired", "retired"].map(waiver)}]};
  const stale = () => { K.publish("b", "tick", [], x => x, {n: stale.n = (stale.n || 0) + 1}); return K.problemReport(p).stale.map(r => r.id).sort(); };
  K.clear();
  assert.deepEqual(stale(), []);
  K.publish("b", "drc", [], x => x, {pending: true});
  assert.deepEqual(stale(), [], "a check on its way settles nothing");
  K.publish("b", "drc", [], x => x, {pending: false}); K.publish("b", "drc-net", [], x => x, {batch: false});
  assert.deepEqual(stale(), ["layout.clearance", "layout.retired"], "online checking settles all but the net-wide checks");
  K.publish("b", "drc-net", [], x => x, {batch: true});
  assert.deepEqual(stale(), ["layout.clearance", "layout.length", "layout.retired"]);
  K.publish("b", "dfm", [], x => x);
  assert.deepEqual(stale(), ["layout.clearance", "layout.fab.minHole", "layout.fab.retired", "layout.length", "layout.retired"]);
  // A check this version does not have goes by the engine of the checks nearest to it.
  K.publish("project", "erc", [], x => x); assert.ok(stale().includes("schematic.retired") && !stale().includes("retired"));
  K.clear();
});

test("the design rules tell the status, list what F8 steps through and write their findings in the user's unit", () => {
  const view = WaffleDRCView, drc = globalThis.WaffleDRC;
  const at = [1, 1], list = [{type: "width", at}, {type: "unrouted", at}, {type: "width"}, {type: "width", otherAt: at}];
  try {
    globalThis.WaffleDRCView = undefined;
    assert.equal(K.status(), null, "nothing to tell before the check has loaded");
    globalThis.WaffleDRCView = {status: () => "DRC unavailable", violations: () => list};
    assert.equal(K.status(), "DRC unavailable");
    const host = {docById: id => ({id, kind: id === "s" ? "schematic" : "pcb"})};
    assert.deepEqual(K.navigable("b", host), [list[0], list[3]]);
    assert.deepEqual(K.navigable("s", host), []);
    globalThis.WaffleDRC = undefined;
    assert.deepEqual([K.formatter("drc"), K.formatters()], [null, ""]);
    globalThis.WaffleDRC = {message: (v, unit) => v.type + " " + unit};
    assert.equal(K.formatter("drc")(list[0], "mil"), "width mil");
    assert.equal(K.formatters(), "drc"); assert.equal(K.formatter("dfm"), null);
  } finally { globalThis.WaffleDRCView = view; globalThis.WaffleDRC = drc; }
});

test("the status and Problems share an incremental report across documents, sources and waivers", () => {
  K.clear();
  require("../../app/kernel/findings/waivers.js");
  const W = WaffleWaivers, p = A.project("Two boards");
  const first = p.documents.find(doc => doc.kind === "pcb"), other = A.sheet("pcb", "Other board");
  p.documents.push(other);
  for (const board of [first, other]) board.items.push({id:A.id(), kind:"via", x:1, y:1, w:.4, drill:.2});
  const ring = (id, required) => ({type:"annularRing",ruleName:"Ring",id,at:[1,1],actual:.05,required,limit:"min",title:"Via"});
  const fab = id => ({check:"ring",level:"error",title:"Ring",text:"Fab ring",id,actual:.05,required:.13,at:[1,1]});
  let reads = 0;
  for (const board of [first, other]) {
    K.publish(board.id, "drc", [ring(board.items[0].id,.1)], finding => {
      if (board === other) reads++;
      return WaffleDRCFindings.fromDRC(finding, board);
    });
    K.publish(board.id, "dfm", [fab(board.items[0].id)], finding => {
      if (board === other) reads++;
      return WaffleDFMFindings.fromDFM(finding, board, "sample");
    });
  }
  const initial = K.problemReport(p);
  assert.equal(initial.total, 2);
  assert.strictEqual(initial, K.problemReport(p), "the status and the panel reuse the report at the same revision");
  const stable = initial.active.find(v => v.doc === other.id);
  assert.equal(stable.merged.length, 1, "the unaffected scope actually has a cross-source merged record");
  W.waive(p, initial.active.find(v => v.doc === first.id), {holds:"always"});
  assert.equal(K.problemReport(p).total, 1, "the project-level view honors a real board waiver immediately");
  const oldReads = reads;
  K.publish(first.id, "drc", [ring(first.items[0].id,.15)], finding => WaffleDRCFindings.fromDRC(finding, first));
  const next = K.problemReport(p);
  assert.equal(reads, oldReads, "a publication does not adapt untouched raw records again");
  assert.strictEqual(next.active.find(v => v.doc === other.id), stable, "the unaffected merge result is reused");
  const full = K.violations({merge:true}), waived = new Set(W.match(p, full).waived.map(match => match.violation));
  const keys = list => list.map(v => [v.key,v.source,v.measure?.required].join("|")).sort();
  assert.deepEqual(keys(next.active), keys(full.filter(v => !waived.has(v))));
  assert.deepEqual(keys(next.waived), keys([...waived]));
  assert.equal(next.total, next.active.length + next.stale.length);
  // With the journal holding the project, an edit of objects leaves the waivers unread; a waiver
  // made or taken back (recorded, by Undo, or not yet recorded) is seen at once.
  const U = WaffleUndoStore, J = WaffleJournal, history = [], future = [];
  U.reset(); J.touch(p); J.sync(p);
  const held = K.problemReport(p), reportOf = () => K.problemReport(p);
  first.items[0].x += 1; J.record(p, {doc: first, items: [first.items[0]]});
  assert.strictEqual(reportOf(), held, "an edit of objects keeps the report");
  const before = U.mark(p);
  // (As the editor makes it: inside an edit, which tells the journal.)
  W.waive(p, held.active.find(v => v.doc === other.id), {holds: "always"}); J.touch(p);
  assert.equal(reportOf().total, held.total - 1, "a waiver not yet recorded is seen");
  U.checkpoint(history, future, before); J.sync(p);
  assert.equal(reportOf().total, held.total - 1, "and once recorded");
  assert.ok(U.jump(history, future, U.mark(p), -1));
  assert.equal(reportOf().total, held.total, "Undo takes it back");
  assert.ok(U.jump(history, future, U.mark(p), 1));
  assert.equal(reportOf().total, held.total - 1, "Redo puts it back");
  U.reset();
  K.clear();
});

// ---------------------------------------------------------------- the work that follows an edit
const page = require("../support/follow.cjs").page(), {jobs} = page;
const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout;
const timers = new Map(), listeners = new Map();
let serial = 0, visible = true;
const powerFns = new Set();
function harness(project, panes) {
  globalThis.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, {fn, delay}); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  globalThis.WafflePower = {visible: () => visible, efficient: () => false, onChange: fn => { powerFns.add(fn); return () => powerFns.delete(fn); }};
  const host = {project: () => project.value, doc: () => panes.value[0], panes: () => panes.value.map(d => ({docId: d.id})), docById: id => project.value.documents.find(d => d.id === id),
    defs: () => defsOf(project.value), invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {}, units: () => "mm", info() {},
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); }};
  return host;
}
const emit = name => { for (const f of listeners.get(name) || []) f(); };
function emitDocument() {
  const browserDocument = globalThis.document;
  if (!browserDocument) globalThis.document = {removeEventListener() {}};
  try { emit("document"); }
  finally { if (!browserDocument) delete globalThis.document; }
}
const timersOut = () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } };
test("the foreground estimate is shared and bounds wide pins and nested sheets", () => {
  const size = WaffleHierarchy.canRefreshAfterFrame, sheet = A.sheet("schematic", "Root");
  const project = {library:[], documents:[sheet]}, defs = new Map();
  const host = {project:()=>project, doc:()=>sheet, defs:()=>defs, revision:()=>1};
  const small = {id:"small", kind:"part", def:"small", ref:"U1", x:0, y:0};
  const wide = {id:"wide", symbol:{pins:Array.from({length:1024}, (_, i) => ({number:String(i), x:i, y:0}))}};
  defs.set(wide.id, wide);
  sheet.items.push(small);
  U.reset(); J.record(project);
  let reads = 0;
  const docItems = sheet.items;
  Object.defineProperty(sheet, "items", {configurable:true, enumerable:true, get:() => {reads++; return docItems;}});
  try {
    assert.equal(size(host), true);
    assert.equal(size(host, true), false, "efficiency mode keeps schematic refreshes out of the foreground");
    const counted = reads;
    assert.equal(size(host), true);
    assert.equal(reads, counted, "the second consumer uses the same estimate");
    U.reconcile(project, () => {small.def = wide.id;}, {doc:sheet});
    assert.equal(size(host), false, "a folder owner update invalidates the estimate even at a fixed editor revision");
  } finally { U.reset(); }
  const documents = Array.from({length:18}, (_, i) => A.sheet("schematic", "Nested "+i));
  for (let i=0;i<documents.length-1;i++) documents[i].items.push({kind:"sheetsymbol", sheet:documents[i+1].id});
  assert.equal(size({project:()=>({library:[], documents}), doc:()=>documents[0]}), false, "a deep nested design stays idle");
});
function drain(budget = 100, order = []) {
  for (let guard = 0; guard < 500; guard++) {
    timersOut();
    const next = page.next();
    if (!next) return order;
    order.push(next.rank + ":" + next.key);
    next.run({timeRemaining: () => budget});
  }
  throw Error("the work does not settle");
}

test("one order: layout rules first, hints and live ERC at idle, abandon, slices, covered windows", () => {
  require("../../app/shell/canvas-host/canvas-hover.js");
  require("../../app/shell/problems-diagnostics/problem-marks.js");
  require("../../app/packages/insights/insights-ui.js");
  const pkg = {id: "pkg", footprint: {pads: [{kind: "pad", number: "1", layer: "Top", x: 0, y: 0, w: .5, h: 1, shape: "rect"}], shapes: []}};
  const res = {id: "res", name: "R", prefix: "R", symbol: {pins: [{number: "1", name: "1", x: 0, y: 0, electrical: 4}, {number: "2", name: "2", x: 10, y: 0, electrical: 4}]}, footprint: pkg.footprint};
  const sheet = {kind: "schematic", id: "s", name: "Sheet", items: [{kind: "part", id: "r1", def: "res", ref: "R1", x: 0, y: 0, angle: 0}]};
  const board = {kind: "pcb", id: "b", name: "Board", outline: [[-15, -15], [15, -15], [15, 15], [-15, 15]], items: [
    {kind: "part", id: "p", def: "pkg", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "A"}},
    {kind: "track", id: "t", net: "B", width: .2, layer: "Top", points: [[.4, -.25], [.4, .25]]}]};
  const project = {value: {format: "atrium", name: "Sched", library: [pkg, res], documents: [sheet, board]}}, panes = {value: [board]};
  const realPerformance = globalThis.performance;
  try {
    // As when a project opens: its first state is not recorded yet when the checks first run.
    U.reset(); J.touch(project.value);
    WaffleFollow.reset(); K.clear();
    const host = harness(project, panes);
    const recording = WaffleDiagnostics.startPerformance();
    let first;
    try {
      WaffleFollowHost.attach(host); WaffleNavCommon.hostReady(host); // checks.js, drc-view.js and insights-ui.js attach as in the editor
      first = drain();
      const rows = WaffleDiagnostics.performanceSnapshot().rows;
      for (const component of ["drc", "erc", "insights"]) {
        const check = rows.find(row => row.component === component && row.operation === "check");
        const publish = rows.find(row => row.component === component && row.operation === "publish");
        assert.ok(check.counts.queued >= 1 && check.counts.ready >= 1 && check.counts.completed >= 1, component + " ran through the live service");
        assert.ok(publish.counts.completed >= 1, component + " published to the live store");
      }
    } finally { recording.stop(); }
    assert.ok(first.includes("idle:online-drc:b"), "a board's first check waits for idle: " + first);
    assert.ok(first.includes("idle:erc:live"), "live ERC runs at idle: " + first);
    assert.ok(first.includes("idle:insights:b"), "Design Insights run at idle");
    assert.ok(K.violations({doc: "b", source: "drc"}).some(v => v.check === "layout.clearance"), "online DRC publishes to the store");
    assert.ok(K.violations({source: "erc"}).some(v => v.check === "schematic.unconnectedPins" && v.severity === "hint" && v.hint === "warning"), "live ERC is the hint tier until Compile");

    // An edit: layout rules in the check rank, before the idle work. The first edit after opening is
    // incremental: the first check recorded the journal, so the board's versions are known.
    const drc0 = WaffleRules.drc, whole = [];
    WaffleRules.drc = (d, ...rest) => { whole.push(d === board); return drc0(d, ...rest); };
    board.items[1].points = [[8.4, -.25], [8.4, .25]]; J.touch(project.value); J.sync(project.value); emit("change");
    let order;
    try { order = drain(); } finally { WaffleRules.drc = drc0; }
    assert.ok(whole.length && !whole.includes(true), "the first edit after opening re-checks a sub-board, not the whole board: " + JSON.stringify(whole));
    assert.equal(order[0], "check:online-drc:b", "the layout rules of an edit run first, right after its frame: " + order);
    assert.ok(order.includes("idle:insights:b"), "then the hints of the edit");
    assert.ok(!order.includes("idle:erc:live"), "a board edit with no sheet open leaves live ERC alone: " + order);
    assert.ok(!K.violations({doc: "b", source: "drc"}).some(v => v.check === "layout.clearance"));

    // Nothing runs while the documents are unchanged.
    emit("change"); assert.deepEqual(drain(), [], "no work without a change");

    // In the trace a check belongs to the edit that asked for it, and an edit that overtakes it ends it.
    const tracing = WaffleDiagnostics.startPerformance(), edit = x => WaffleDiagnostics.performance.begin("editor", "edit", x > 9 ? "second" : "first").run(() => {
      board.items[1].points = [[x, -.25], [x, .25]]; J.touch(project.value); J.sync(project.value); emit("change");
    });
    edit(9); timersOut(); edit(9.5); drain(); tracing.stop();
    const spans = WaffleTrace.spans(), asked = type => spans.filter(s => s.type === "check" && s.name === type).map(s => spans.find(e => e.id === s.parent)?.name + " " + s.outcome);
    assert.deepEqual(asked("drc"), ["first cancelled", "second completed"], WaffleTrace.tree());
    assert.ok(spans.filter(s => s.type === "check" && s.outcome === "completed").every(s => s.steps > 0), "the page time of a check is in its steps");
    // Also when a client plans its own check before the edit's plan has run (a check the edit cancelled does).
    const again = WaffleDiagnostics.startPerformance(), listening = listeners.get("change");
    listeners.set("change", listening.filter(fn => !/F\.frame\(\)/.test(fn))); // (the edit's own task, without the frame)
    edit(9); WaffleFollow.plan("drc"); listeners.set("change", listening); again.stop();
    const late = WaffleTrace.spans().find(s => s.type === "check");
    assert.equal(WaffleTrace.spans().find(s => s.id === late.parent)?.name, "first", WaffleTrace.tree());
    emit("change"); drain();
    assert.deepEqual(asked("insights"), ["first cancelled", "second completed"], "also when its delay runs out later");

    // A schematic edit re-runs live ERC (sliced), and a newer edit abandons the pass in flight.
    panes.value = [sheet, board]; emit("panes"); drain();
    sheet.items.push({kind: "part", id: "r2", def: "res", ref: "R2", x: 40, y: 0, angle: 0}); J.touch(project.value); J.sync(project.value); emit("change");
    timersOut();
    assert.equal(jobs.get("erc:live")?.rank, "idle", "a visible board keeps precedence for layout rules");
    // Slices: a task of 3 ms steps gets one step per slice when the idle period has no time left.
    let steps = 0, elapsed = 0;
    globalThis.performance = {now: () => elapsed};
    WaffleFollow.client({id: "slow", owner: "test", key: d => "slow:" + d.id, reads: () => null, docs: () => [board], due: () => true,
      start: () => (function* () { for (let i = 0; i < 4; i++) { elapsed += 3; steps++; yield; } })()});
    WaffleFollow.plan("slow"); timersOut();
    jobs.get("slow:b").run({timeRemaining: () => 0});
    assert.equal(steps, 1, "one step per slice when the idle period has no time left");
    assert.ok(WaffleFollow.running("slow") && jobs.has("slow:b"), "the rest continues in the next idle slice");
    jobs.get("slow:b").run({timeRemaining: () => 100});
    assert.equal(steps, 4, "an idle period with time runs up to 8 ms");
    // A newer edit abandons a pass in flight.
    WaffleFollow.plan("slow"); timersOut(); jobs.get("slow:b").run({timeRemaining: () => 0});
    const abandoned = WaffleFollow.stats().abandoned;
    sheet.items.push({kind: "part", id: "r3", def: "res", ref: "R3", x: 80, y: 0, angle: 0}); J.touch(project.value); J.sync(project.value); emit("change");
    assert.ok(WaffleFollow.stats().abandoned > abandoned, "a newer edit abandons the pass in flight");
    assert.ok(!jobs.has("slow:b") || !WaffleFollow.running("slow") || steps === 5, "the abandoned pass does not continue");
    const before = steps;
    drain();
    assert.ok(steps - before <= 4, "a fresh pass starts after the edit");
    WaffleFollow.client({id: "slow", owner: "test", key: d => "slow:" + d.id, reads: () => null, docs: () => [], due: () => false, start: () => null});
    globalThis.performance = realPerformance;
    const live = K.violations({source: "erc"});
    const fresh = E.run(project.value).messages.filter(m => ["Error", "Warning", "Fatal"].includes(m.class));
    assert.equal(live.length, fresh.length, "the sliced, cached live run equals a fresh run");
    assert.ok(live.some(v => v.text.includes("R3")));

    // Compile: its findings keep their severity while live; a new finding is a hint until the next Compile.
    WaffleERCLive.compiled(project.value, E.run(project.value));
    assert.ok(K.violations({source: "erc"}).every(v => v.severity !== "hint"), "Compile reports at the configured severity");
    sheet.items.push({kind: "part", id: "r4", def: "res", ref: "R4", x: 120, y: 0, angle: 0}); J.touch(project.value); J.sync(project.value); emit("change"); drain();
    const after = K.violations({source: "erc"});
    assert.ok(after.filter(v => v.text.includes("R4")).every(v => v.severity === "hint"), "a finding since Compile is a hint");
    assert.ok(after.filter(v => v.text.includes("R3")).every(v => v.severity === "warning"), "a compiled finding keeps its severity");

    // A native folder can install an idle-loaded sheet before navigation, without emitting change.
    const loaded = {...sheet, id:"loaded", name:"Hydrated sheet", items:[{...sheet.items[0], id:"loaded-r", ref:"R99"}]};
    U.reconcile(project.value, () => project.value.documents.push(loaded), {structureChanged:true});
    emitDocument();
    assert.ok(jobs.has("erc:live"), "opening a newly hydrated sheet queues ERC");
    const {kept: over} = WaffleFollow.stats();
    emitDocument();
    assert.ok(jobs.has("erc:live") && WaffleFollow.stats().kept > over, "navigation on the same generation keeps the scheduled ERC pass");
    drain();
    assert.ok(K.violations({source:"erc"}).some(v => v.text.includes("R99")));

    // A covered window: the edit waits until the window shows again.
    visible = false; for (const f of powerFns) f({visible: false});
    board.items[1].points = [[.4, -.25], [.4, .25]]; J.touch(project.value); J.sync(project.value); emit("change");
    assert.deepEqual(drain(), [], "a covered window sleeps through the edit");
    visible = true; for (const f of powerFns) f({visible: true});
    assert.ok(drain().includes("check:online-drc:b"), "the edit is checked once the window shows");
    assert.ok(K.violations({doc: "b", source: "drc"}).some(v => v.check === "layout.clearance"));

    panes.value = [sheet]; emit("panes");
    let closureReady = false;
    host.folderProject = () => ({completeFor: purpose => {
      assert.equal(purpose, "schematic-connections");
      return closureReady;
    }});
    loaded.items[0].ref = "R100";
    J.record(project.value, {doc:loaded, items:loaded.items}); emit("change");
    assert.equal(jobs.get("erc:live")?.rank, "idle", "a partial folder stays idle");
    closureReady = true;
    emit("folder-owner");
    const foreground = jobs.get("erc:live");
    assert.equal(foreground?.rank, "check", "the same pending check can start after paint once the closure is ready");
    closureReady = false;
    foreground.run({timeRemaining: () => 8});
    assert.equal(jobs.get("erc:live")?.rank, "idle", "a queued pass returns to idle if its closure becomes incomplete");
    assert.ok(!K.violations({source:"erc"}).some(v => v.text.includes("R100")));
    closureReady = true;
    drain();
    assert.ok(K.violations({source:"erc"}).some(v => v.text.includes("R100")));
    const existingCount = loaded.items.length;
    loaded.items.push(...Array.from({length:1024}, (_, i) => ({id:"note-"+i, kind:"text", text:"Note", x:0, y:i})));
    J.record(project.value, {doc:loaded, items:loaded.items}); emit("change");
    assert.equal(jobs.get("erc:live")?.rank, "idle", "large projects stay on the sliced idle path");
    loaded.items.splice(existingCount);
    J.touch(project.value); J.sync(project.value); emit("change");
    drain();

    WafflePower.efficient = () => true;
    for (const f of powerFns) f({visible:true, efficient:true});
    loaded.items[0].ref = "R101";
    J.record(project.value, {doc:loaded, items:loaded.items}); emit("change");
    assert.ok(!jobs.has("erc:live") && [...timers.values()].some(t => t.delay === 1500), "Efficiency retains its live ERC debounce");
    timersOut();
    assert.equal(jobs.get("erc:live")?.rank, "idle");
    drain();
    assert.ok(K.violations({source:"erc"}).some(v => v.text.includes("R101")));
    WafflePower.efficient = () => false;
    for (const f of powerFns) f({visible:true, efficient:false});
    panes.value = [sheet, board]; emit("panes"); drain();

    // An edit of one sheet makes no new findings of the others.
    const kept = K.violations({source: "erc"}).filter(v => v.doc === "loaded" && v.check === "schematic.unconnectedPins");
    sheet.items[0].x += 200; J.record(project.value, {doc: sheet, items: [sheet.items[0]]}); emit("change"); drain();
    assert.ok(kept.length && kept.every(v => K.violations({source: "erc"}).includes(v)), "the findings of an unchanged sheet stay the same objects");

    // An import swaps the project with a "change" alone, and Compile can finish before the checks see it.
    const imported = A.clone(project.value);
    project.value = imported; panes.value = [imported.documents[0], imported.documents[1]];
    J.touch(imported); J.sync(imported);
    WaffleERCLive.compiled(imported, E.run(imported));
    emit("change"); drain();
    assert.ok(K.violations({source: "erc"}).some(v => v.text.includes("R101")), "a swapped project is checked again after its findings were cleared");

    let closed = 0, completed = 0;
    WaffleFollow.client({id:"owned-check", owner:"test", key:d => "owned:" + d.id, reads:() => null, manual:true, docs:() => [], due:() => false,
      start:() => (function* () { try { yield WaffleFollow.WAIT; } finally { closed++; } })(), done() {completed++;}});
    WaffleFollow.queue("owned-check", board, "idle");
    jobs.get("owned:b").run({timeRemaining:() => 0});
    const previousFindings = K.violations({doc:"b", source:"drc"});
    emitDocument();
    assert.equal(closed,0,"navigation within the same project keeps a project-owned check running");
    assert.deepEqual(K.violations({doc:"b",source:"drc"}),previousFindings);
    const replacement = {...board, items:[]};
    project.value = {format:"atrium",name:"Replacement", library:[pkg,res], documents:[replacement]};
    panes.value = [replacement];
    U.reset(); J.touch(project.value); J.sync(project.value);
    emit("replace");
    assert.equal(closed,1,"replacement releases a pending check from the previous project");
    assert.equal(completed,0);
    assert.deepEqual(K.violations({}),[],"old findings clear even when the replacement reuses the document ID");
    const replacementChecks = drain();
    assert.equal(completed,0,"the old check cannot publish after replacement");
    assert.ok(replacementChecks.includes("idle:online-drc:b"),"a clean project replacement schedules its own check");
    assert.ok(replacementChecks.includes("idle:insights:b"),"Insights runs after its replacement hook clears the old work");
    assert.deepEqual(K.violations({doc:"b",source:"drc"}),[]);

    // The real editor client must close its engine iterator when idle work is cancelled.
    // engine() is a view that adds the worker's results; the pass itself runs on the engine behind it.
    const insightEngine = WaffleInsightsUI._engine(), update = insightEngine.update;
    const publishedPass = WaffleInsightsUI.lastPass();
    let clock = 0, advanced = 0, released = 0;
    try {
      globalThis.performance = {now: () => clock};
      insightEngine.update = (...args) => {
        const pass = update(...args), next = pass.next.bind(pass), close = pass.return.bind(pass);
        pass.next = () => { advanced++; clock += 3; return next(); };
        pass.return = () => { released++; return close(); };
        return pass;
      };
      WaffleFollow.plan("insights", {force: true, now: true});
      timersOut();
      jobs.get("insights:b").run({timeRemaining: () => 0});
      assert.equal(advanced, 1, "the engine paused after its first idle step");
      assert.ok(WaffleFollow.running("insights"));
      assert.ok(jobs.has("insights:b"));
      WaffleFollow.cancel("insights");
      assert.equal(released, 1, "Insights cancellation forwards return to the engine");
      assert.strictEqual(WaffleInsightsUI.lastPass(), publishedPass, "the cancelled pass did not publish");
      drain();
      assert.equal(advanced, 1, "nothing resumes the closed pass");
    } finally {
      WaffleFollow.cancel("insights");
      insightEngine.update = update;
      globalThis.performance = realPerformance;
    }
  } finally {
    globalThis.performance = realPerformance;
    WaffleFollow.reset(); U.reset(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; delete globalThis.WafflePower;
  }
});

test("after an edit the findings of a document that left go, and the layers are not looked at while nothing they hang on changed", () => {
  const a = {kind: "pcb", id: "pa", name: "A", items: []}, b = {kind: "pcb", id: "pb", name: "B", items: []};
  const project = {value: {format: "atrium", name: "Prune", library: [], documents: [a, b]}}, panes = {value: [a]};
  const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout;
  const finding = (scope, id) => K.publish(scope, "drc", [{type: "annularRing", ruleName: "Ring", id, at: [1, 1], actual: .05, required: .1, limit: "min", title: "Via"}], f => WaffleDRCFindings.fromDRC(f, scope));
  const on = scope => K.violations({}).filter(v => v.doc === scope).length;
  try {
    U.reset(); WaffleFollow.reset(); K.clear(); timers.clear(); jobs.clear(); listeners.clear();
    const host = harness(project, panes);
    WaffleFollowHost.attach(host); K.attach(host);
    J.touch(project.value); J.sync(project.value);
    finding("pa", "v1"); finding("pb", "v2");
    emit("change");
    assert.deepEqual([on("pa"), on("pb")], [1, 1]);
    // A finding published for a document the project does not hold goes at the next edit.
    finding("pz", "v3"); assert.equal(on("pz"), 1);
    emit("change"); assert.equal(on("pz"), 0);
    // A document taken out of the project, recorded, and one taken out before the journal recorded it.
    project.value.documents.splice(1, 1); J.record(project.value);
    emit("change"); assert.deepEqual([on("pa"), on("pb")], [1, 0]);
    const c = {kind: "pcb", id: "pc", name: "C", items: []};
    project.value.documents.push(c); J.record(project.value); finding("pc", "v4"); emit("change");
    project.value.documents.splice(1, 1); J.touch(project.value);
    emit("change"); assert.equal(on("pc"), 0, "an unrecorded change of the document list is looked at");
  } finally {
    WaffleFollow.reset(); K.clear(); U.reset(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; delete globalThis.WafflePower;
  }
});

test("the status bar says beside its count which documents have not been checked yet, until each of them has", () => {
  const board = {kind: "pcb", id: "b", name: "Board", items: [{id: "v1", kind: "via"}]}, more = {...board, id: "c", name: "Carrier"}, blank = {...board, id: "e", name: "Empty", items: []};
  const line = {dataset: {}, setAttribute() {}, addEventListener() {}}, saved = globalThis.document, view = globalThis.WaffleDRCView, text = () => line.textContent;
  try {
    U.reset(); WaffleFollow.reset(); K.clear(); listeners.clear();
    const host = harness({value: {format: "atrium", name: "Status", library: [], documents: [board, more, blank]}}, {value: []}); // attached as a page has it
    globalThis.document = {getElementById: id => id === "status-problems" ? line : null, addEventListener() {}, removeEventListener() {}};
    globalThis.WaffleDRCView = {enabled: () => true, status: () => null}; // no pass under way
    K.attach(host);
    assert.deepEqual([text(), line.dataset.state], ["0 problems · 2 documents to check", "hint"], "nothing is not known to be good; an empty document has nothing to check");
    const checked = id => { for (const engine of ["drc", "insights"]) K.publish(id, engine, [], v => v); emit("panes"); };
    checked("b"); assert.equal(text(), "0 problems · Carrier to check");
    checked("c"); assert.deepEqual([text(), line.dataset.state], ["0 problems", "ok"]);
    // An edit made while a board is out of view takes its findings back, until a check answers for the board as it is now.
    K.publish("c", "drc", [], v => v, {pending: true}); emit("panes"); assert.deepEqual([text(), line.dataset.state], ["0 problems · Carrier to check", "hint"]);
    checked("c");
    // What an imported board has set for Check Design alone is named beside the count, and is no longer once that has run.
    more.ruleCheckSelection = {online: ["width", "holeToHole", "courtyard"], batch: ["width"]};
    const named = () => (emit("panes"), [text(), K.leftText(K.listed(host.project()).left)]), left = "Check Design adds Hole To Hole Clearance of Carrier";
    assert.deepEqual(named(), ["0 problems", left]); assert.ok(line.title.includes(left));
    K.publish("c", "drc-net", [], v => v, {batch: true}); assert.deepEqual(named(), ["0 problems", ""]);
  } finally {
    globalThis.WaffleDRCView = view; globalThis.document = saved; if (!saved) delete globalThis.document;
    WaffleFollow.reset(); K.clear(); U.reset();
  }
});

test("Efficiency mode: the delayed heavy pass continues across slices, runs only when owed, and leaves no timer", () => {
  const board = {kind: "pcb", id: "b", name: "Board", items: []};
  const project = {value: {format: "atrium", name: "Heavy", library: [], documents: [board]}}, panes = {value: [board]};
  const realPerformance = globalThis.performance;
  let elapsed = 0, starts = 0, steps = 0, owed = false, changed = true;
  try {
    U.reset(); WaffleFollow.reset(); K.clear(); timers.clear(); jobs.clear();
    const host = harness(project, panes);
    globalThis.WafflePower.efficient = () => true;
    WaffleFollowHost.attach(host);
    globalThis.performance = {now: () => elapsed};
    // A pass of four 3 ms steps: one step per slice when the idle period has no time left (five slices).
    WaffleFollow.client({id: "heavy-x", owner: "test", key: d => "heavy-x:" + d.id, reads: () => null, heavy: true, docs: () => [board],
      due: (d, o) => o?.heavy ? owed : changed, owes: () => owed,
      start: () => { starts++; changed = false; return (function* () { for (let i = 0; i < 4; i++) { elapsed += 3; steps++; yield; } })(); }});
    const slices = () => { let n = 0; while (jobs.size && n++ < 50) { page.next().run({timeRemaining: () => 0}); } return n; };
    const fire = delay => { for (const [id, t] of [...timers]) if (t.delay === delay) { timers.delete(id); t.fn(); } };
    // The ordinary pass owes heavy work: the heavy pass follows and finishes in four slices, one start.
    owed = true;
    WaffleFollow.plan("heavy-x");
    assert.equal(slices(), 5); assert.equal(starts, 1);
    assert.ok([...timers.values()].some(t => t.delay === 8000), "heavy work is owed: the heavy timer stays armed");
    fire(8000);
    owed = false;
    assert.equal(slices(), 5, "a restarted heavy pass continues in its later slices (it is not restarted by each one)");
    assert.equal(starts, 2); assert.equal(steps, 8);
    assert.ok(!WaffleFollow.running("heavy-x"));
    // Nothing owed: the ordinary pass ends with no timer left and nothing more to run.
    changed = true;
    WaffleFollow.plan("heavy-x");
    slices();
    assert.equal(starts, 3);
    assert.equal(timers.size, 0, "nothing owed: no heavy timer stays armed");
    // A heavy timer that fires with nothing owed queues nothing.
    changed = true; WaffleFollow.plan("heavy-x");
    fire(8000);
    slices();
    assert.equal(starts, 4, "a heavy timer while a pass is queued replaces it: one start");
  } finally {
    globalThis.performance = realPerformance;
    WaffleFollow.reset(); U.reset(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; delete globalThis.WafflePower;
  }
});

test("a dispatching client starts in a microtask after the edit, unless it gives way to the work of the edit", () => {
  const board = {kind: "pcb", id: "b", name: "Board", items: []};
  const project = {value: {format: "atrium", name: "Dispatch", library: [], documents: [board]}}, panes = {value: [board]};
  const realMicrotask = globalThis.queueMicrotask, microtasks = [], asked = [];
  const flush = () => { for (const fn of microtasks.splice(0)) fn(); };
  let starts = 0;
  try {
    U.reset(); WaffleFollow.reset(); K.clear(); timers.clear(); jobs.clear();
    WaffleFollowHost.attach(harness(project, panes));
    globalThis.queueMicrotask = fn => { microtasks.push(fn); };
    // A request to a worker: one start per pass, nothing left to slice.
    const client = extra => WaffleFollow.client({id: "sender", owner: "test", key: d => "sender:" + d.id, reads: () => null, rank: () => "check", docs: () => [board], due: () => true,
      dispatch: rank => rank === "check", start: () => { starts++; return null; }, ...extra});
    // Without yields, and when it declines, the client starts in the microtask.
    for (const [label, extra] of [["no yields", {}], ["yields declines", {yields: d => { asked.push(d); return false; }}]]) {
      client(extra);
      const before = starts;
      WaffleFollow.plan("sender");
      assert.equal(starts, before, label + ": nothing starts inside the edit");
      assert.equal(microtasks.length, 1, label + ": one microtask is queued");
      flush();
      assert.equal(starts, before + 1, label + ": the client starts in the microtask");
      assert.ok(!jobs.has("sender:b"), label + ": nothing waits for a frame");
      assert.ok(!WaffleFollow.pending("sender", board), label + ": the pass is complete");
    }
    assert.deepEqual(asked, [board], "yields is asked once, in the microtask, about the document");
    // A client that gives way waits for the turn of its rank.
    client({yields: () => true});
    const before = starts;
    WaffleFollow.plan("sender");
    flush();
    assert.equal(starts, before, "a client that gives way does not start in the microtask");
    assert.equal(jobs.get("sender:b")?.rank, "check", "it waits in its own rank");
    assert.ok(WaffleFollow.pending("sender", board), "its pass is still owed");
    timersOut();
    assert.equal(starts, before, "it waits for its turn");
    assert.deepEqual(drain(), ["check:sender:b"]);
    assert.equal(starts, before + 1, "it starts once in its turn");
    assert.ok(!WaffleFollow.pending("sender", board) && !jobs.size, "the pass is complete");
    // A newer edit before the microtask: the superseded pass neither starts nor stays staged.
    WaffleFollow.plan("sender"); WaffleFollow.plan("sender");
    assert.equal(microtasks.length, 2);
    flush();
    assert.equal(starts, before + 1, "the superseded microtask starts nothing");
    assert.equal(jobs.size, 1, "only the newest pass is staged");
    WaffleFollow.cancel("sender");
    assert.ok(!jobs.size && !WaffleFollow.pending("sender", board), "cancelling the client withdraws its staged job");
    assert.equal(starts, before + 1);
  } finally {
    if (realMicrotask) globalThis.queueMicrotask = realMicrotask; else delete globalThis.queueMicrotask;
    WaffleFollow.reset(); U.reset(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; delete globalThis.WafflePower;
  }
});

// What shadows a hint is kept until a layer other than the insights' is published or cleared, and
// shadowVersion() tells a reader of hints when to read again. Seeded random publications and
// clears of rule, fab, waived and insight layers, with few findings and with thousands: after
// every step each hint's answer must equal one worked out afresh from every finding, and the
// version must have changed exactly when some hint's answer could (the set of shadows changed).
test("shadows of hints are kept between publications and equal a fresh reading", () => {
  const rng = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  for (const [objects, steps, seed] of [[12, 400, 5], [4000, 60, 9]]) {
    K.clear();
    const r = rng(seed), pick = list => list[Math.floor(r() * list.length)], id = () => "v" + Math.floor(r() * objects);
    const rule = () => r() < .5 ? {type: "annularRing", ruleId: "r", ruleName: "Ring", id: id(), at: [0, 0], actual: .05, required: .1, limit: "min", title: "Via"} :
      {type: "holeToHole", ruleId: "h", ruleName: "Holes", id: id(), otherId: id(), at: [1, 1], actual: .2, required: .3, limit: "min", title: "Via ↔ Via"};
    const fab = () => r() < .5 ? {check: "ring", level: "error", title: "Annular ring", text: "ring", id: id(), at: [0, 0], actual: .05, required: .13} :
      {check: "silkPad", level: "warning", title: "Silk", text: "silk", id: id(), at: [0, 0]};
    const hint = () => ({check: pick(["ringMin", "silk", "edgeCopper"]), kind: "pcb", severity: "tip", message: "hint", objects: [id()], at: [0, 0], doc: "b", key: "k" + Math.floor(r() * 1e6)});
    const many = make => Array.from({length: Math.floor(r() * objects / 3)}, make);
    const probes = Array.from({length: 60}, () => WaffleInsightsFindings.fromInsight(hint()));
    // The rule of shadowed(), read from every finding: the checks that share a question, by the id they merge into.
    const INTO = {"layout.fab.ring": "layout.annularRing", "layout.hint.ringMin": "layout.annularRing", "layout.fab.holeToHole": "layout.holeToHole", "layout.fab.silkPad": "layout.silkToMask",
      "layout.hint.silk": "layout.silkToMask", "layout.hint.edgeCopper": "layout.boardOutlineClearance", "layout.fab.acid": "layout.acuteAngle", "layout.hint.acuteAngle": "layout.acuteAngle", "layout.hint.viaInPad": "layout.viasUnderSmd"};
    const merged = check => INTO[check] || check, shared = new Set(Object.values(INTO));
    const ringKey = (check, x) => JSON.stringify([check, x.doc, x.objects.map(o => o.id).sort().join(","), x.subject?.padIndex, x.subject?.ring]);
    const freshSet = () => {
      const set = new Set();
      for (const x of K.violations({})) {
        const check = merged(x.check);
        if (x.source === "insights" || !shared.has(check)) continue;
        if (check === "layout.annularRing") set.add(ringKey(check, x)); else for (const o of x.objects) set.add(check + "|" + o.id);
      }
      return set;
    };
    let shadows = freshSet();
    const fresh = () => [...(shadows = freshSet())].sort().join("\n");
    let version = K.shadowVersion(), before = fresh(), moved = 0, stood = 0;
    for (let n = 0; n < steps; n++) {
      const step = pick(["rule", "rule", "fab", "waived", "hints", "hints", "hints", "same rule", "clear rule", "clear fab", "other board"]);
      if (step === "rule") K.publish("b", "drc", many(rule), v => WaffleDRCFindings.fromDRC(v, "b"));
      else if (step === "fab") K.publish("b", "dfm", many(fab), i => WaffleDFMFindings.fromDFM(i, "b", "preset"));
      else if (step === "waived") K.publish("b", "drc-waived", many(rule), v => WaffleDRCFindings.fromDRC(v, "b"), {waived: true});
      else if (step === "hints") K.publish("b", "insights", many(hint), WaffleInsightsFindings.fromInsight);
      // The same findings in a new list, as a check that ran again and found nothing new.
      else if (step === "same rule") { const was = K.violations({source: "drc", doc: "b"}).map(v => v.raw); K.publish("b", "drc", was.slice(), v => WaffleDRCFindings.fromDRC(v, "b")); }
      else if (step === "clear rule") K.clear("b", "drc");
      else if (step === "clear fab") K.clear("b", "dfm");
      else K.publish("c", "drc", many(rule), v => WaffleDRCFindings.fromDRC(v, "c"));
      const now = fresh(), next = K.shadowVersion();
      assert.equal(next !== version, now !== before, step + " (step " + n + "): the version changes exactly when the shadows do");
      if (next !== version) moved++; else stood++;
      for (const v of probes) {
        const m = merged(v.check);
        const want = m === "layout.annularRing" ? shadows.has(ringKey(m, v)) : v.objects.some(o => shadows.has(m + "|" + o.id));
        assert.equal(K.shadowed(v), want, step + " (step " + n + "): a hint on " + v.objects[0].id + " of " + v.check);
      }
      version = next; before = now;
    }
    assert.ok(moved > 5 && stood > steps / 4, "the shadows changed at some steps (" + moved + ") and stood at others (" + stood + ")");
  }
  K.clear();
});

test("MCP check, waive, and waivers report engine failures across DRC, DFM, and Insights", () => {
  require("../../app/kernel/findings/waivers.js");
  const p = {format: "atrium", name: "FailCheck", library: [], documents: [{kind: "pcb", id: "b1", name: "Board", outline: [[0, 0], [10, 0], [10, 10], [0, 10]], items: [], fabPreset: {id: "jlcpcb-2l"}}]};
  const drcErrEnv = {project: () => p, mutable: () => p, touched() {}, drcOf() { throw Error("engine exploded"); }};
  const r = K.headless("check", {domains: ["layout"], hints: false}, drcErrEnv);
  assert.equal(r.passed, false, "a throwing engine must never report passed: true");
  assert.equal(r.complete, false, "a throwing engine marks the check run incomplete");
  assert.ok(r.diagnostics.some(d => d.code === "engine-failed" && d.engine === "drc" && d.document_id === "b1" && /engine exploded/.test(d.message)), JSON.stringify(r.diagnostics));
  assert.ok(r.notes.some(n => /Board: DRC: engine exploded/.test(n)), JSON.stringify(r.notes));
  // MCP waivers list surfaces diagnostics, remove_stale refuses on incomplete runs, and waive explains why a key was not found.
  const listed = K.headless("waivers", {action: "list"}, drcErrEnv);
  assert.equal(listed.complete, false);
  assert.ok(listed.diagnostics.some(d => d.code === "engine-failed" && d.engine === "drc"));
  assert.throws(() => K.headless("waivers", {action: "remove_stale"}, drcErrEnv), /check engine failed.*engine exploded/);
  assert.throws(() => K.headless("waive", {violation_key: "layout.clearance:missing"}, drcErrEnv), /check engine failed.*engine exploded/);
  // DFM skippedTraces and caught sub-check errors (e.g. thermals throw) fail MCP check with diagnostics.
  const okEnv = {project: () => p, mutable: () => p, touched() {}, drcOf: () => ({violations: [], flexNotes: []})};
  const dfmRun = WaffleDFM.run;
  try {
    globalThis.WaffleDFM = {...WaffleDFM, run: () => ({issues: [], counts: {error: 0, warning: 0}, byCheck: {}, notes: ["DFM could not measure copper trace t1 within its curve point budget."], skippedTraces: ["DFM could not measure copper trace t1 within its curve point budget."], errors: ["Thermal reliefs were not checked: thermal boom"], ms: 1})};
    const dr = K.headless("check", {domains: ["layout"], fab: true, hints: false}, okEnv);
    assert.equal(dr.passed, false, "DFM skippedTraces/errors must fail MCP check");
    assert.equal(dr.complete, false);
    assert.ok(dr.diagnostics.some(d => d.code === "dfm-incomplete" && d.engine === "dfm" && /curve point budget/.test(d.message)), JSON.stringify(dr.diagnostics));
    assert.ok(dr.diagnostics.some(d => d.code === "engine-failed" && d.engine === "dfm" && /thermal boom/.test(d.message)), JSON.stringify(dr.diagnostics));
  } finally { globalThis.WaffleDFM = {...WaffleDFM, run: dfmRun}; }
  // Insights per-check throws are recorded as errors and fail MCP check with diagnostics.
  const insAnalyze = WaffleInsights.analyze;
  try {
    globalThis.WaffleInsights = {...WaffleInsights, analyze: () => ({insights: [], notes: ["Stub check: insight boom"], errors: ["Stub check: insight boom"], ms: 1, ran: []})};
    const ir = K.headless("check", {domains: ["layout"]}, okEnv);
    assert.equal(ir.passed, false, "an insight check error must fail MCP check");
    assert.equal(ir.complete, false);
    assert.ok(ir.diagnostics.some(d => d.code === "engine-failed" && d.engine === "insights" && /insight boom/.test(d.message)), JSON.stringify(ir.diagnostics));
  } finally { globalThis.WaffleInsights = {...WaffleInsights, analyze: insAnalyze}; }
});

test("WaffleFindings.merge delegates engine-specific wording to the engine rather than hardcoding fab wording", () => {
  WaffleFindings.provide({id: "test-peer-a", order: 50, checks: [{id: "layout.testPeerTarget"}], finding: x => x});
  WaffleFindings.provide({id: "test-peer-b", order: 51, checks: [{id: "layout.testPeerAlt", into: "layout.testPeerTarget"}], finding: x => x});
  const a = WaffleFindings.make({key: "a:1", check: "layout.testPeerTarget", source: "test-peer-a", severity: "error", domain: "layout", doc: "b", objects: [{doc: "b", id: "o1"}], text: "Peer A", measure: {actual: 1, required: 2, limit: "min", unit: "mm"}}, {});
  const b = WaffleFindings.make({key: "b:1", check: "layout.testPeerAlt", source: "test-peer-b", severity: "warning", domain: "layout", doc: "b", objects: [{doc: "b", id: "o1"}], text: "Peer B", measure: {actual: 1, required: 1.5, limit: "min", unit: "mm"}}, {});
  const [m] = WaffleFindings.merge([a, b]);
  assert.equal(m.text, "Peer A", "non-DFM engines do not receive hardcoded DFM wording");
  assert.equal(m.bound, undefined);
  assert.equal(m.fab, undefined);
  assert.deepEqual(m.merged, ["layout.testPeerAlt"]);
});

// The batch changes the visible board while running DRC. Interrupt after the
// first board, including with a copy that uses all the same document IDs.
require("../support/async-suite.cjs")(async () => {
  require(require("../support/app-source-paths.cjs").appFile("project-session.js"));
  const p = WaffleParts.example(), [sheet, board] = p.documents;
  const other = {...A.clone(board), id: A.id()};
  p.documents.push(other);
  const view = WaffleDRCView, messages = WaffleMessages;
  try {
    const inspector = globalThis.WaffleDRCInspector, markers = globalThis.WaffleDRCMarkers;
    try {
      const seen = [], settled = () => new Promise(resolve => setImmediate(resolve));
      let project = p;
      const host = {project:() => project, currentId:() => board.id, doc:() => project.documents[1]};
      globalThis.WaffleDRCInspector = {open:() => seen.push("inspect")};
      globalThis.WaffleDRCMarkers = {zoom:() => seen.push("zoom")};
      globalThis.WaffleDRCView = {focus: () => seen.push("pin")};
      // (As the real loader, which takes a few turns also for what is loaded.)
      globalThis.WaffleLazy = {need: async () => { await null; await null; await null; }, modules: () => []};
      const issue = {source:"drc", doc:board.id, raw:{at:[0,0]}};
      K.focus(host, issue);
      project = A.clone(p);
      await settled();
      assert.deepEqual(seen.splice(0), ["pin"], "pending zoom and inspector do not follow an identical copy");
      K.focus(host, issue);
      await settled();
      assert.deepEqual(seen, ["pin", "zoom", "inspect"], "the inspector, which can fold the canvas, opens after the camera has moved");
    } finally {
      delete globalThis.WaffleLazy;
      globalThis.WaffleDRCInspector = inspector;
      globalThis.WaffleDRCMarkers = markers;
    }
    globalThis.WaffleLazy = {need: async () => {}, modules: () => [], pending: () => false};
    for (const interrupt of ["load", "project", "document", "revision", "none"]) {
      let project = p, id = sheet.id, revision = 0;
      const events = [], host = {
        project: () => project, currentId: () => id, authoredRevision: () => revision,
        doc: () => project.documents.find(d => d.id === id),
        selectDocument(next) { id = next; events.push("select " + id); }
      };
      globalThis.WaffleMessages = {...messages, open() { events.push("problems"); }};
      globalThis.WaffleDRCView = {...view, async run() {
        events.push("check " + id);
        if (interrupt === "project") project = A.clone(p);
        if (interrupt === "document") id = sheet.id;
        if (interrupt === "revision") revision++;
      }};
      const run = K.checkDesign(host, {domains: ["layout"]});
      if (interrupt === "load") project = A.clone(p);
      await run;
      const expected = interrupt === "load" ? [] : ["select " + board.id, "check " + board.id];
      if (interrupt === "none") expected.push("select " + other.id, "check " + other.id, "select " + sheet.id, "problems");
      assert.deepEqual(events, expected, interrupt);
    }
  } finally {
    delete globalThis.WaffleLazy;
    globalThis.WaffleDRCView = view;
    globalThis.WaffleMessages = messages;
  }
  console.log(passed + " checks tests and batch ownership passed");
});
