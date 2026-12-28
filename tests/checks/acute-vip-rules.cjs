"use strict";
// Acute Angle (acuteAngle) and Vias Under SMD (viasUnderSmd) DRC rules:
// - Schema, defaults, validation, RULE_READS / rulesReadingKinds, query compilation
// - Altium AcuteAngle / ViasUnderSMD import/convert & export round-trip
// - Batch DRC & unit formatting (° for acuteAngle across drc.js / drc-markers / checks.js)
// - Online DRC incremental updates, part/via/track moves, & object-kind filtering
// - Single-code-path parity between Design Insights (acuteAngle / viaInPad) and DRC
// - Problems checks.js deduplication / merging / shadowing and Constraint Manager Manufacturing sheet
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of [
  "model", "parts", "nav-common", "spatial", "connectivity",
  "sch-objects", "hierarchy", "board-shape", "stackup", "impedance", "pcb-pours", "polygon-pour",
  "pcb-appearance", "pcb-text-rich", "pcb-text", "pcb-draw", "viastack", "rooms", "component-classes",
  "altium-records", "altium-rules", "net-intent", "net-intent-index", "signals",
  "design-query-record", "calculation-intent", "calculation-core", "note-fields",
  "query-fields", "design-query-parser", "design-query-geometry", "design-query-context",
  "design-query-index", "design-query", "query-exchange", "query",
  "rules", "altium-rule-conversion", "project-rules", "more-rules", "drc", "drc-online", "drc-view", "problem-marks", "drc-markers", "drc-inspector",
  "undo-store", "edit-summary", "insights", "insights-pcb", "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks",
  "length-tuning", "dfa", "creepage", "constraints",
  "zip", "import-link", "source-file", "sch-import", "pcb-import", "sexpr", "io",
  "schematic-output", "designator-place", "altium-library-export", "altium-export"
]) require(appFile(m + ".js"));
require("../support/drc-geometry.cjs");

const A = globalThis.Waffle;
const R = globalThis.WaffleRules;
const D = globalThis.WaffleDRC;
const M = globalThis.WaffleDRCMarkers;
const DI = globalThis.WaffleDRCInspector;
const K = globalThis.WaffleChecks;
const I = globalThis.WaffleInsights;
const V = globalThis.WaffleDRCView;
const O = globalThis.WaffleDRCOnline;
const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal;
const CM = globalThis.WaffleConstraints;
const Q = globalThis.WaffleDesignQuery;
const QR = globalThis.WaffleDesignQueryRecord;
const AR = globalThis.WaffleAltiumRules;
const X = globalThis.WaffleAltiumExport;

const ALL = () => QR.selector("all");
const NET = n => QR.selector("net", n);
const COMP = c => QR.selector("component", c);
const makeRule = (type, name, props = {}) => {
  const t = R.types[type], r = {id: props.id ?? (type + "-" + (++uid)), type, name: name || t.altium, comment: "", enabled: true, priority: 1, scope: ALL()};
  for (const f of t.fields) r[f.key] = Array.isArray(f.def) ? [...f.def] : f.def;
  return Object.assign(r, props);
};

const objKey = (...ids) => ids.filter(Boolean).sort().join(",");
const drcKey = v => objKey(v.id, v.otherId);
const typeKey = v => [v.type, v.id, v.otherId || ""].join(":");
let uid = 0;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const track = (net, layer, points, extra = {}) => ({id: "tr" + (++uid), kind: "track", net, layer, width: 0.2, points, ...extra});
const via = (net, x, y, extra = {}) => ({id: "vi" + (++uid), kind: "via", net, x, y, diameter: 0.5, drill: 0.25, layer: "Multi", ...extra});
const smdDef = (id = "smd2") => ({
  id, name: "R0603", prefix: "U",
  footprint: {
    shapes: [],
    pads: [
      {number: "1", x: 0, y: 0, w: 2.0, h: 1.4, shape: "rect"},
      {number: "2", x: 4, y: 0, w: 1.6, h: 1.2, shape: "roundrect", r: 0.2}
    ]
  }
});
const thDef = () => ({
  id: "th1", name: "HDR", prefix: "J",
  footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.8, h: 1.8, drill: 1.0, shape: "round"}]}
});
const stack4 = () => ({version: 1, layers: globalThis.WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]).layers});

function makeProject(items = [], ruleList = [], defsList = [smdDef(), thDef()]) {
  const doc = {
    id: "pcb-av", kind: "pcb", name: "AcuteVipBoard", grid: 0.1,
    outline: rect(0, 0, 80, 60),
    stackup: stack4(),
    items
  };
  const rules = R.create();
  for (const r of ruleList) rules.list.push(r);
  const project = {format: "atrium", version: 1, formatVersion: "1.4", name: "AcuteVipProj", library: defsList, documents: [doc]};
  R.store(doc, project, rules);
  const defs = new Map(defsList.map(d => [d.id, d]));
  return {project, doc, defs, rules};
}

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

// 1. Schema, defaults, validation, descriptions, RULE_READS, query compilation
test("rule schema, defaults, validation, RULE_READS & query compilation", () => {
  assert.equal(R.types.acuteAngle.altium, "AcuteAngle");
  assert.equal(R.types.acuteAngle.category, "Manufacturing");
  assert.equal(R.types.viasUnderSmd.altium, "ViasUnderSMD");
  assert.equal(R.types.viasUnderSmd.category, "Manufacturing");

  const defList = R.create().list;
  assert.equal(defList.some(r => r.type === "acuteAngle"), false, "not enabled implicitly on unauthored boards");
  assert.equal(defList.some(r => r.type === "viasUnderSmd"), false, "not enabled implicitly on unauthored boards");

  const aa = makeRule("acuteAngle", "AA");
  assert.equal(aa.minAngle, 90);
  const vs = makeRule("viasUnderSmd", "VIP");
  assert.equal(vs.allowed, false);
  assert.equal(vs.allowFilled, true);

  assert.match(R.describe(makeRule("acuteAngle", "AA", {minAngle: 60})), /^Acute Angle Constraint \(Minimum angle=60°\) \(All\)$/);
  assert.match(R.describe(vs), /^Vias Under SMD Constraint \(Allow vias under SMD pads=No Allow filled and capped vias=Yes\) \(All\)$/);

  assert.deepEqual([...R.RULE_READS.acuteAngle], ["track"]);
  assert.deepEqual([...R.RULE_READS.viasUnderSmd], ["via", "part", "pad"]);
  assert.deepEqual(R.rulesReadingKinds(["acuteAngle", "viasUnderSmd"], new Set(["track"])), ["acuteAngle"]);
  assert.deepEqual(R.rulesReadingKinds(["acuteAngle", "viasUnderSmd"], new Set(["via"])), ["viasUnderSmd"]);
  assert.deepEqual(R.rulesReadingKinds(["acuteAngle", "viasUnderSmd"], new Set(["part"])), ["viasUnderSmd"]);
  assert.deepEqual(R.rulesReadingKinds(["acuteAngle", "viasUnderSmd"], new Set(["pad"])), ["viasUnderSmd"]);
  assert.deepEqual(R.rulesReadingKinds(["acuteAngle", "viasUnderSmd"], new Set(["graphic", "polygon"])), []);

  // Validation guards
  const badSet = R.create();
  badSet.list.push(makeRule("acuteAngle", "BadAngle", {minAngle: 180}));
  assert.throws(() => R.validate(badSet), /1 to 179/);
  const badSet2 = R.create();
  badSet2.list.push(makeRule("acuteAngle", "FloatAngle", {minAngle: 89.5}));
  assert.throws(() => R.validate(badSet2), /whole number/);
  const badSet3 = R.create();
  badSet3.list.push(makeRule("viasUnderSmd", "BadBool", {allowed: "yes"}));
  assert.throws(() => R.validate(badSet3), /on or off/);

  // Real query compilation via WaffleDesignQuery.compile + R.compiled
  const qScope = QR.create('track where net.name = "CLK" and layer = "Top"');
  const {project, doc, defs, rules} = makeProject([
    track("CLK", "Top", [[10, 10], [20, 10], [15, 15]])
  ], [
    makeRule("acuteAngle", "ClkAcute", {scope: qScope, minAngle: 75}),
    makeRule("viasUnderSmd", "AllVip", {scope: ALL()})
  ]);
  const compiledQuery = Q.compile(qScope.source, {kind: "pcb", project, document: doc});
  assert.ok(compiledQuery.ok, "query compiles cleanly");
  const comp = R.compiled(doc, {rules, defs, project});
  assert.equal(comp.byType.acuteAngle.length, 1);
  assert.equal(comp.byType.viasUnderSmd.length, 1);
});

// 2. Altium AcuteAngle / ViasUnderSMD import & export round-trip
test("Altium AcuteAngle / ViasUnderSMD import, convert, and export round-trip", () => {
  const aaLine = "RECORD=Rule|RULEKIND=AcuteAngle|NAME=AcuteClk|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=InNet('CLK')|SCOPE2EXPRESSION=All|MINIMUMANGLE=75";
  const aaConv = WaffleAltiumRuleConversion.fromAltium(aaLine);
  assert.equal(aaConv.reason, null);
  assert.equal(aaConv.rule.type, "acuteAngle");
  assert.equal(aaConv.rule.minAngle, 75);
  assert.equal(aaConv.rule.name, "AcuteClk");

  assert.ok(WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=AcuteAngle|NAME=Bad|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINIMUMANGLE=0").reason);
  assert.ok(WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=AcuteAngle|NAME=Missing|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All").reason);

  const vipFalse = WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=NoVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=FALSE");
  assert.equal(vipFalse.reason, null);
  assert.equal(vipFalse.rule.type, "viasUnderSmd");
  assert.equal(vipFalse.rule.allowed, false);
  assert.equal(vipFalse.rule.allowFilled, false, "Altium ViasUnderSMD=FALSE maps to strict disallow");

  const vipTrue = WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=AllowVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=TRUE");
  assert.equal(vipTrue.reason, null);
  assert.equal(vipTrue.rule.allowed, true);

  const vipFilled = WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=FilledVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=FALSE|ALLOWFILLEDVIAS=TRUE");
  assert.equal(vipFilled.rule.allowed, false);
  assert.equal(vipFilled.rule.allowFilled, true);

  // Full export -> Altium IO reimport -> rule conversion round-trip
  const rAA = makeRule("acuteAngle", "AA_75", {scope: NET("CLK"), minAngle: 75});
  const rVIP = makeRule("viasUnderSmd", "VIP_Filled", {scope: ALL(), allowed: false, allowFilled: true});
  const {project} = makeProject([
    track("CLK", "Top", [[10, 10], [20, 10], [20, 20]]),
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 30, y: 30, angle: 0, layer: "Top", pinNets: {"1": "CLK", "2": "GND"}}
  ], [rAA, rVIP]);
  const exp = X.exportProject(project);
  const read = exp.files.map(f => WaffleIO.read(f.name, f.bytes));
  const rePcb = read.flatMap(r => r.documents || []).find(d => d.kind === "pcb");
  const sourceLines = rePcb.sourceRules || [];
  const aaLineRT = sourceLines.find(l => AR.describe(l).kind === "AcuteAngle");
  const vipLineRT = sourceLines.find(l => AR.describe(l).kind === "ViasUnderSMD");
  assert.ok(aaLineRT && vipLineRT, "both rules exported as Altium records");
  const rtAA = WaffleAltiumRuleConversion.fromAltium(aaLineRT, rePcb);
  const rtVIP = WaffleAltiumRuleConversion.fromAltium(vipLineRT, rePcb);
  assert.equal(rtAA.rule.minAngle, 75);
  assert.equal(rtVIP.rule.allowed, false);
  assert.equal(rtVIP.rule.allowFilled, true);
});

// 3. Batch DRC & non-mm degree formatting
test("acuteAngle batch DRC: corners, junctions, thresholds, scopes, arcs, keepouts, and ° formatting", () => {
  const {project, doc, defs, rules} = makeProject([
    // 45° self-corner on CLK
    track("CLK", "Top", [[10, 10], [20, 10], [15, 15]], {id: "tCorner45"}),
    // 60° T-junction between tJ1 and tJ2 on SIG
    track("SIG", "Top", [[30, 10], [50, 10]], {id: "tJ1"}),
    track("SIG", "Top", [[40, 10], [45, 18.66]], {id: "tJ2"}),
    // 90° and 135° corners -> ok at minAngle 90
    track("SIG", "Top", [[10, 25], [20, 25], [20, 35], [25, 40]], {id: "tOk"}),
    // Different-layer intersection -> ok
    track("SIG", "Top", [[30, 30], [45, 30]], {id: "tTop"}),
    track("SIG", "Bottom", [[35, 30], [40, 35]], {id: "tBot"}),
    // Keepout track with sharp 30° bend -> ignored
    track("", "Top", [[10, 45], [20, 45], [12, 48]], {id: "tKeep", keepout: true}),
    // Valid Waffle.pathArc curved arc track meeting a 90° perpendicular exit -> NO false positive
    ...(() => {
      const arc90 = {kind: "arc", c: [60, 20], r: 10, start: 0, end: 90, ccw: true};
      return [
        track("SIG", "Top", A.arcProjection(arc90, 6), {id: "tArc", arc: arc90}),
        track("SIG", "Top", [[60, 10], [60, 2]], {id: "tArcPerp"})
      ];
    })()
  ], [
    makeRule("acuteAngle", "Clk60", {priority: 1, scope: NET("CLK"), minAngle: 60}),
    makeRule("acuteAngle", "All90", {priority: 2, scope: ALL(), minAngle: 90})
  ]);

  assert.ok(A.pathArc(doc.items.find(i => i.id === "tArc")), "tArc is a valid Waffle.pathArc");
  const res = D.batch(doc, defs, rules, {types: ["acuteAngle"]});
  assert.equal(res.violations.length, 2, "45° corner + 60° junction flagged; 90°, 135°, diff-layer, keepout, 90° arc tangent clean");
  const corner = res.violations.find(v => v.id === "tCorner45");
  const junction = res.violations.find(v => v.otherId != null);
  assert.ok(corner && Math.abs(corner.actual - 45) < 0.1 && corner.required === 60 && corner.unit === "°");
  assert.ok(junction && Math.abs(junction.actual - 60) < 0.1 && junction.required === 90 && junction.unit === "°");
  assert.deepEqual([junction.id, junction.otherId], ["tJ1", "tJ2"]);

  // Verify ° display formatting (must NEVER print "mm")
  const msg = D.message(corner, "mm");
  assert.ok(msg.includes("45° < 60°") && !msg.includes("mm"), "drc.js formats degrees: " + msg);
  const tip = M.describe(corner, "mm");
  assert.ok(tip.measured.includes("45°") && tip.measured.includes("60°") && !tip.measured.includes(" mm"));
  const status = M.statusText(corner, "mm");
  assert.ok(status.includes("45 < 60°"), "marker status shows °: " + status);
  const insp = DI.values(corner, "mm");
  assert.deepEqual(insp, {actual: "45°", required: "≥ 60°"});

  // Lowering All rule threshold to 50 passes the 60° junction!
  rules.list.find(r => r.name === "All90").minAngle = 50;
  const res2 = D.batch(doc, defs, rules, {types: ["acuteAngle"]});
  assert.equal(res2.violations.length, 1, "60° junction passes under minAngle=50");
  assert.equal(res2.violations[0].id, "tCorner45");
});

// 4. Vias Under SMD batch DRC: spans, free vs part pads, flipped Bottom part, filled IPC-4761, overrides
test("viasUnderSmd batch DRC: fills, spans, free/flipped pads, component overrides, THT ignore", () => {
  const {project, doc, defs, rules} = makeProject([
    {id: "uTop", kind: "part", def: "smd2", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}},
    {id: "uBot", kind: "part", def: "smd2", ref: "U2", x: 30, y: 10, angle: 90, layer: "Bottom", pinNets: {"1": "GND", "2": "SIG"}},
    {id: "uAllow", kind: "part", def: "smd2", ref: "U3", x: 50, y: 10, angle: 0, layer: "Top", pinNets: {"1": "PWR", "2": "GND"}},
    {id: "jTh", kind: "part", def: "th1", ref: "J1", x: 10, y: 30, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
    {id: "padFree", kind: "pad", layer: "Top", net: "SIG", number: "P1", x: 30, y: 30, w: 2.0, h: 1.5, shape: "rect"},
    // Plain via inside U1-1 (Top SMD) -> violation!
    via("GND", 10.3, 10.2, {id: "vTopPlain"}),
    // Filled Type VII via inside U1-2 (roundrect Top SMD) -> allowed when allowFilled:true, violation when allowFilled:false!
    via("SIG", 14.0, 10.0, {id: "vTopFilled", ipc4761: "VII", viaInPad: true}),
    // Blind Top->Inner 1 via inside U2-1 (Bottom SMD) -> does NOT reach Bottom -> ok!
    // Blind Inner 1->Bottom via inside U2-1 (Bottom SMD rotated 90°) -> DOES reach Bottom -> violation!
    via("GND", 30.0, 10.0, {id: "vBotSafeBlind", fromLayer: "Top", toLayer: "Inner 1"}),
    via("GND", 30.2, 10.0, {id: "vBotHitBlind", fromLayer: "Inner 1", toLayer: "Bottom"}),
    // Buried Inner 1->Inner 2 under free SMD pad -> ok!
    // Through via inside free SMD pad -> violation!
    via("SIG", 30.0, 30.0, {id: "vFreeBuried", fromLayer: "Inner 1", toLayer: "Inner 2"}),
    via("SIG", 30.2, 30.2, {id: "vFreeHit"}),
    // Via inside U3 (allowed by higher-priority component rule) -> ok!
    via("PWR", 50.0, 10.0, {id: "vAllowedComp"}),
    // Via inside THT pad -> ignored!
    via("GND", 10.0, 30.0, {id: "vInTh"}),
    // Via cleanly outside U1-1 -> ok!
    via("GND", 12.0, 10.0, {id: "vOutside"})
  ], [
    makeRule("viasUnderSmd", "AllowU3", {priority: 1, scope: COMP("U3"), allowed: true, allowFilled: true}),
    makeRule("viasUnderSmd", "DisallowAll", {priority: 2, scope: ALL(), allowed: false, allowFilled: true})
  ]);

  const res = D.batch(doc, defs, rules, {types: ["viasUnderSmd"]});
  assert.deepEqual(res.violations.map(v => v.id).sort(), ["vBotHitBlind", "vFreeHit", "vTopPlain"]);
  assert.equal(res.violations.find(v => v.id === "vBotHitBlind").otherId, "uBot");
  assert.equal(res.violations.find(v => v.id === "vFreeHit").otherId, "padFree");

  // Strict disallow (allowFilled: false) also flags vTopFilled!
  const disallowRule = rules.list.find(r => r.name === "DisallowAll");
  disallowRule.allowFilled = false;
  const strictRes = D.batch(doc, defs, rules, {types: ["viasUnderSmd"]});
  assert.deepEqual(strictRes.violations.map(v => v.id).sort(), ["vBotHitBlind", "vFreeHit", "vTopFilled", "vTopPlain"]);

  // Global allowed: true flags nothing!
  disallowRule.allowed = true;
  assert.equal(D.batch(doc, defs, rules, {types: ["viasUnderSmd"]}).violations.length, 0);
});

// 5. Online DRC incremental updates & kind-filtering (RULE_READS) vs full batch parity
test("online DRC: incremental track/via/part/fill edits match batch & respect kind-filtering", () => {
  const {project, doc, defs, rules} = makeProject([
    track("SIG", "Top", [[10, 10], [30, 10]], {id: "tBase"}),
    track("SIG", "Top", [[20, 10], [28, 10]], {id: "tMove"}), // 0° / collinear start -> move into 45° junction
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 50, y: 20, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}},
    via("GND", 50, 25, {id: "v1"}), // 5 mm below U1-1 (clear)
    {id: "silk1", kind: "graphic", layer: "Silk", width: 0.15, points: [[5, 5], [12, 5]]}
  ], [
    makeRule("acuteAngle", "AA", {scope: ALL(), minAngle: 90}),
    makeRule("viasUnderSmd", "VIP", {scope: ALL(), allowed: false, allowFilled: true})
  ]);

  const eng = V.online();
  U.reset();
  try {
    U.mark(project);
    U.prime();
    const run = () => {
      const from = eng.at(), ch = from != null ? J.changed(doc, from) : null;
      return eng.update(doc, defs, rules, {project, journal: J, ...(ch ? {from, to: ch.seq, ids: ch.ids, items: ch.items} : null)});
    };
    const batchViolations = () => D.batch(doc, defs, rules, {types: ["acuteAngle", "viasUnderSmd"]}).violations.map(typeKey).sort();
    const onlineViolations = r => r.violations.filter(v => v.type === "acuteAngle" || v.type === "viasUnderSmd").map(typeKey).sort();

    let r = run();
    assert.deepEqual(onlineViolations(r), []);

    // Spy on R.drc calls inside drc-online to verify kind-filtering skips unrelated rules
    const seenTypes = [], origDrc = R.drc;
    R.drc = (d, df, rl, opts) => {
      seenTypes.push(opts?.types ? [...opts.types] : []);
      return origDrc(d, df, rl, opts);
    };
    try {
      // Edit 1: move silk graphic only -> unrelated kind: skips both acuteAngle and viasUnderSmd!
      seenTypes.length = 0;
      doc.items.find(i => i.id === "silk1").points = [[5, 6], [12, 6]];
      J.record(project, {doc, items: [doc.items.find(i => i.id === "silk1")]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.every(ts => !ts.includes("acuteAngle") && !ts.includes("viasUnderSmd")), "silk edit skips both acuteAngle & viasUnderSmd");
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 2: bend tMove end to create a 45° junction with tBase at (20, 10) -> runs acuteAngle, skips viasUnderSmd
      seenTypes.length = 0;
      const tMove = doc.items.find(i => i.id === "tMove");
      tMove.points = [[20, 10], [25, 15]];
      J.record(project, {doc, items: [tMove]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.some(ts => ts.includes("acuteAngle")) && seenTypes.every(ts => !ts.includes("viasUnderSmd")), "track-only edit runs acuteAngle & skips viasUnderSmd");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 3: move v1 under U1-1 (50, 20) -> runs viasUnderSmd, skips acuteAngle
      seenTypes.length = 0;
      const v1 = doc.items.find(i => i.id === "v1");
      v1.y = 20;
      J.record(project, {doc, items: [v1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.some(ts => ts.includes("viasUnderSmd")) && seenTypes.every(ts => !ts.includes("acuteAngle")), "via-only edit runs viasUnderSmd & skips acuteAngle");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove", "viasUnderSmd:v1:u1"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 4: mark v1 filled IPC-4761 Type VII -> clears via violation incrementally
      v1.ipc4761 = "VII";
      J.record(project, {doc, items: [v1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);

      // Edit 5: unfill v1, then move U1 away from v1 -> clears via violation when part moves
      delete v1.ipc4761;
      J.record(project, {doc, items: [v1]});
      r = run();
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove", "viasUnderSmd:v1:u1"]);

      const u1 = doc.items.find(i => i.id === "u1");
      u1.x = 65;
      J.record(project, {doc, items: [u1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 6: change tMove away to 90° -> clears acute junction incrementally
      tMove.points = [[20, 10], [20, 18]];
      J.record(project, {doc, items: [tMove]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.deepEqual(onlineViolations(r), []);
    } finally {
      R.drc = origDrc;
    }
  } finally {
    U.reset();
  }
});

// The local pass runs the overlay checks when the edited objects produce, or produced before the edit,
// a feature they read (rules.js RULE_READS, featuresOf): overlay or legend ink, or a pad's mask opening.
test("online DRC: the overlay checks run for edits whose objects produce or produced what they read", () => {
  const {project, doc, defs, rules} = makeProject([
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 50, y: 20, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}},
    {id: "s1", kind: "graphic", layer: "Silk", width: 0.15, points: [[5, 5], [12, 5]]},
    track("SIG", "Top", [[10, 40], [30, 40]], {id: "t1"}),
    via("GND", 30, 30, {id: "v1", tent: {top: false, bottom: false}})
  ], [makeRule("silkToMask", "SM", {scope: ALL(), priority: 1, gap: 0.1})]);
  const OVERLAY = new Set(["silkToMask", "silkToSilk"]);
  const eng = V.online();
  U.reset();
  try {
    U.mark(project);
    U.prime();
    const run = () => {
      const from = eng.at(), ch = from != null ? J.changed(doc, from) : null;
      return eng.update(doc, defs, rules, {project, journal: J, ...(ch ? {from, to: ch.seq, ids: ch.ids, items: ch.items} : null)});
    };
    const edit = (id, change) => {
      const at = doc.items.findIndex(i => i.id === id), next = {...doc.items[at], ...change};
      doc.items[at] = next;
      J.record(project, {doc, items: [next]});
    };
    const mask = list => list.filter(v => v.type === "silkToMask").map(typeKey).sort();
    const batch = () => mask(D.batch(doc, defs, rules, {types: ["silkToMask"]}).violations);
    run();
    const seen = [], origDrc = R.drc;
    R.drc = (d, df, rl, opts) => { seen.push(opts?.types ? [...opts.types] : ["*"]); return origDrc(d, df, rl, opts); };
    const step = (id, change, runs, what) => {
      seen.length = 0;
      edit(id, change);
      const r = run();
      assert.equal(r.mode, "incremental", what);
      assert.equal(seen.some(ts => ts.some(t => OVERLAY.has(t) || t === "*")), runs, what + (runs ? " runs" : " skips") + " the overlay checks");
      assert.deepEqual(mask(r.violations), batch(), what + ": online = batch");
      return mask(r.violations);
    };
    try {
      step("t1", {points: [[10, 41], [30, 41]]}, false, "a track edit");
      step("v1", {x: 31}, false, "an untented via edit (no check measures a via's mask opening)");
      assert.ok(step("s1", {points: [[49, 20], [51, 20]]}, true, "overlay moved onto a pad").length, "overlay over the pad's opening");
      assert.deepEqual(step("s1", {layer: "Mechanical 1"}, true, "the overlay moved to a mechanical layer"), [], "the overlay it was");
      assert.ok(step("s1", {layer: "Silk"}, true, "and back").length);
      assert.deepEqual(step("u1", {x: 65}, true, "the part moved away"), [], "the part's openings");
    } finally {
      R.drc = origDrc;
    }
  } finally {
    U.reset();
  }
});

// A drag preview re-runs the overlay checks from the side each object was on: a finding of the overlay
// it was is dropped when the overlay leaves, and an object whose state is unknown reads every feature.
test("online DRC: a drag preview runs the overlay checks from the side before the drag and for unknown objects", () => {
  const {project, doc, defs, rules} = makeProject([
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 50, y: 20, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}},
    {id: "s1", kind: "graphic", layer: "Silk", width: 0.15, points: [[49, 20], [51, 20]]}
  ], [makeRule("silkToMask", "SM", {scope: ALL(), priority: 1, gap: 0.1})]);
  const base = D.batch(doc, defs, rules, {types: ["silkToMask"]}).violations.filter(v => v.type === "silkToMask");
  assert.ok(base.some(v => v.id === "s1"), "the overlay over the pad is a finding");
  const mask = r => r.violations.filter(v => v.type === "silkToMask" && v.id === "s1");
  const moved = O.preview(doc, defs, rules, {items: [{...doc.items[1], layer: "Mechanical 1"}]}, {project, baseViolations: base});
  assert.deepEqual(mask(moved), [], "the overlay dragged to a mechanical layer leaves no finding of the overlay it was");
  const box = new Map([["gone", [48, 19, 52, 21]]]), stale = base.map(v => ({...v, id: "gone"}));
  const unknown = O.preview(doc, defs, rules, {hidden: ["gone"]}, {project, baseViolations: stale, boxes: box});
  assert.ok(!unknown.violations.some(v => v.id === "gone"), "an object on neither side reads every feature, so its overlay finding is rechecked");
});

// 6. Design Insights vs DRC parity (single code path) + checks.js deduplication / merging / shadowing
test("Insights vs DRC parity and checks.js merging & shadowing", () => {
  const {project, doc, defs, rules} = makeProject([
    track("CLK", "Top", [[10, 10], [20, 10], [15, 15]], {id: "t1"}), // 45° corner
    track("SIG", "Top", [[30, 10], [50, 10]], {id: "t2"}),
    track("SIG", "Top", [[40, 10], [45, 15]], {id: "t3"}), // 45° junction
    track("SIG", "Top", [[10, 25], [20, 25], [20, 35]], {id: "t4"}), // 90° ok
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 10, y: 40, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}},
    via("GND", 10.1, 40.1, {id: "v1"}), // plain VIP
    via("SIG", 14.0, 40.0, {id: "v2", ipc4761: "VII", viaInPad: true}) // filled VIP
  ], [
    makeRule("acuteAngle", "AcuteRule", {scope: ALL(), minAngle: 90}),
    makeRule("viasUnderSmd", "VipRule", {scope: ALL(), allowed: false, allowFilled: true})
  ]);

  const drcRes = D.batch(doc, defs, rules, {types: ["acuteAngle", "viasUnderSmd"]});
  const insRes = I.analyze(project, doc, defs, {prefs: false, checks: ["acuteAngle", "viaInPad"], settings: {acuteAngle: {angle: 90}}});

  const drcAcute = drcRes.violations.filter(v => v.type === "acuteAngle").map(drcKey).sort();
  const insAcute = insRes.insights.filter(i => i.check === "acuteAngle").map(i => objKey(...i.objects)).sort();
  assert.deepEqual(drcAcute, insAcute, "Insights and DRC report exact same acute corners & junctions");

  const drcVip = drcRes.violations.filter(v => v.type === "viasUnderSmd").map(drcKey).sort();
  const insVip = insRes.insights.filter(i => i.check === "viaInPad").map(i => objKey(...i.objects)).sort();
  assert.deepEqual(drcVip, insVip, "Insights and DRC report exact same unfilled vias under SMD pads");

  // Deduplication & merging in checks.js
  K.clear();
  try {
    assert.ok(WaffleFindings.check("layout.acuteAngle") && WaffleFindings.check("layout.viasUnderSmd"));
    K.publish(doc.id, "drc", drcRes.violations, v => WaffleDRCFindings.fromDRC(v, doc));
    K.publish(doc.id, "dfm", [{check: "acid", level: "warning", title: "Acid trap", text: "Acute corner", id: "t1", at: [20, 10], actual: 45, required: 60, unit: "°"}], i => WaffleDFMFindings.fromDFM(i, doc, "jlc"));
    K.publish(doc.id, "insights", insRes.insights.map(x => ({...x, doc: doc.id})), WaffleInsightsFindings.fromInsight);

    const raw = K.violations({doc: doc.id});
    assert.equal(raw.length, 7, "unmerged: 3 DRC + 1 DFM + 3 Insights");

    const merged = K.violations({doc: doc.id, merge: true});
    assert.equal(merged.length, 3, "merged: 2 acuteAngle + 1 viasUnderSmd, ZERO duplicates!");
    const mergedT1 = merged.find(v => v.objects.some(o => o.id === "t1"));
    assert.equal(mergedT1.check, "layout.acuteAngle");
    assert.equal(mergedT1.severity, "error");
    assert.equal(mergedT1.measure.unit, "°");
    assert.equal(mergedT1.measure.required, 90, "DRC's stricter 90° bound beats fab's 60°");
    const mergedVip = merged.find(v => v.check === "layout.viasUnderSmd");
    assert.ok(mergedVip && mergedVip.severity === "error");

    for (const h of insRes.insights) {
      assert.ok(K.shadowed(WaffleInsightsFindings.fromInsight({...h, doc: doc.id})), "Insight " + h.check + " is shadowed by active DRC violation");
    }
    const unrelatedHint = WaffleInsightsFindings.fromInsight({check: "viaInPad", kind: "pcb", severity: "advice", objects: ["vOther", "uOther"], at: [70, 50], doc: doc.id, key: "viaInPad:other"});
    assert.ok(!K.shadowed(unrelatedHint), "unrelated viaInPad hint stays unshadowed");
  } finally {
    K.clear();
  }
});

// 7. Constraint Manager Manufacturing sheet integration
test("Constraint Manager Manufacturing sheet reads and writes acuteAngle and viasUnderSmd", () => {
  const {project, doc, defs, rules} = makeProject([
    track("CLK", "Top", [[10, 10], [20, 10]])
  ]);
  const model = CM.model(project, doc, defs);
  const allRow = model.rows("manufacturing")[0];
  assert.ok(allRow);
  const mCols = CM.COLUMNS.manufacturing.map(c => c.key);
  assert.ok(mCols.includes("acuteAngle") && mCols.includes("viasUnderSmd"));

  const colAA = CM.COLUMNS.manufacturing.find(c => c.key === "acuteAngle");
  const colVIP = CM.COLUMNS.manufacturing.find(c => c.key === "viasUnderSmd");
  assert.equal(CM.parseValue(colAA, "75°"), 75);
  assert.equal(CM.parseValue(colVIP, "Yes"), true);

  const edited = A.clone(model.set);
  CM.setCells(edited, "manufacturing", [
    {row: allRow, key: "acuteAngle", value: 75},
    {row: allRow, key: "viasUnderSmd", value: false}
  ], model);
  R.store(doc, project, R.normalize(edited));
  const m2 = CM.model(project, doc, defs);
  const cells = m2.metrics("manufacturing", m2.rows("manufacturing")[0]).cells;
  assert.equal(cells.acuteAngle, 75);
  assert.equal(cells.viasUnderSmd, false);
});

// 8. Closed tracks, X-crossings, interior T-junctions, self-junctions, multi-way & coinciding-net junctions, arc tangents, IsTrack
test("acuteAngle geometry edge cases: closed tracks, X/T/self/multi-way/multi-net junctions, arc tangents, IsTrack", () => {
  const arcSpec = {kind: "arc", c: [20, 20], r: 10, start: 0, end: 90, ccw: true};
  // Arc starts at [30, 20] (tangent UP [0,-1]), ends at [20, 10] (tangent RIGHT [1,0]).
  // [20, 10] -> [20, 2] is 90° (clean); [30, 20] -> [38.660254, 15] is 60° to UP tangent (caught!).
  // Also straight line [18, 10] -> [30, 22] crosses arc interior near [27.071, 12.929] cleanly at < 90°.
  const {project, doc, defs, rules} = makeProject([
    // Closed track (distinct last point): 50.19° closing corner at [10, 10] and 21.8° at [30, 10]
    track("CLOSED", "Top", [[10, 10], [30, 10], [15, 16]], {id: "tClosed", closed: true}),
    // Closed track with duplicate end point: closing corner at [10, 40] (index 0)
    track("CLOSED2", "Top", [[10, 40], [30, 40], [15, 46], [10, 40]], {id: "tClosedDup", closed: true}),
    // X-crossing without endpoints at intersection (20, 60) at 45°
    track("XNET", "Top", [[10, 60], [30, 60]], {id: "tX1"}),
    track("XNET", "Top", [[15, 55], [25, 65]], {id: "tX2"}),
    // Interior-vertex T-junction without endpoint at intersection (20, 75) at 45°
    track("TNET", "Top", [[10, 75], [30, 75]], {id: "tTHost"}),
    track("TNET", "Top", [[15, 70], [20, 75], [25, 70]], {id: "tTBent"}),
    // Self-junction: non-adjacent segments of same unclosed track meet at (10, 90) at 45°
    track("SNET", "Top", [[10, 90], [25, 90], [20, 95], [10, 90]], {id: "tSelfLoop"}),
    // Self-X-crossing: non-adjacent segments of same track cross at (45, 90)
    track("SXNET", "Top", [[40, 90], [55, 90], [55, 95], [42, 85]], {id: "tSelfCross"}),
    // 3-way junction at (50, 20): 0°, 35°, 75° -> BOTH (t3a, t3b) 35° and (t3b, t3c) 40° must be emitted!
    track("M3", "Top", [[50, 20], [60, 20]], {id: "t3a"}),
    track("M3", "Top", [[50, 20], [50 + 10 * Math.cos(35 * Math.PI / 180), 20 + 10 * Math.sin(35 * Math.PI / 180)]], {id: "t3b"}),
    track("M3", "Top", [[50, 20], [50 + 10 * Math.cos(75 * Math.PI / 180), 20 + 10 * Math.sin(75 * Math.PI / 180)]], {id: "t3c"}),
    // Coinciding junctions on DIFFERENT nets at (50, 40)
    track("NETA", "Top", [[50, 40], [60, 40]], {id: "tNa1"}),
    track("NETA", "Top", [[50, 40], [57, 47]], {id: "tNa2"}),
    track("NETB", "Top", [[50, 40], [40, 40]], {id: "tNb1"}),
    track("NETB", "Top", [[50, 40], [43, 47]], {id: "tNb2"}),
    // Valid Waffle.pathArc track + 90° clean exit + 60° acute exit
    track("ARC", "Top", A.arcProjection(arcSpec, 6), {id: "tArc", arc: arcSpec}),
    track("ARC", "Top", [[20, 10], [20, 2]], {id: "tArcClean"}),
    track("ARC", "Top", [[30, 20], [38.660254, 15]], {id: "tArcAcute"})
  ], [
    WaffleAltiumRuleConversion.fromAltium("RECORD=Rule|RULEKIND=AcuteAngle|NAME=TrackScope90|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=IsTrack|SCOPE2EXPRESSION=All|MINIMUMANGLE=90").rule
  ]);

  const compCheck = R.compiled(doc, {rules, defs, project});
  assert.equal(compCheck.diagnostics.length, 0, "IsTrack scope compiles cleanly");
  const res = D.batch(doc, defs, rules, {types: ["acuteAngle"]});
  const ins = I.analyze(project, doc, defs, {prefs: false, checks: ["acuteAngle"], settings: {acuteAngle: {angle: 90}}});
  const hasDrc = (a, b = null) => res.violations.some(v => drcKey(v) === objKey(a, b));

  // Closed tracks: closing vertex P[0] + corner P[1] caught on both; cornerFix works on index 0
  const closedHits = res.violations.filter(v => v.id === "tClosed");
  assert.equal(closedHits.length, 2, "closed track catches closing vertex P[0] and corner P[1]");
  assert.equal(res.violations.filter(v => v.id === "tClosedDup").length, 2, "closed track with duplicate end catches closing vertex and corner");

  // X-crossing (single hit, not duplicated for both opposite wedges), interior T-junction, self-junctions
  assert.equal(res.violations.filter(v => drcKey(v) === objKey("tX1", "tX2")).length, 1, "line-line X-crossing flagged once");
  assert.ok(hasDrc("tTHost", "tTBent"), "interior-vertex T-junction caught");
  assert.ok(hasDrc("tSelfLoop"), "unclosed self-loop junction caught");
  assert.ok(hasDrc("tSelfCross"), "same-track self-X-crossing caught");

  // Multi-way junction emits ALL distinct acute pairs
  assert.ok(hasDrc("t3a", "t3b") && hasDrc("t3b", "t3c"), "3-way junction emits BOTH (t3a, t3b) and (t3b, t3c)");

  // Coinciding junctions on different nets both caught
  assert.ok(hasDrc("tNa1", "tNa2") && hasDrc("tNb1", "tNb2"), "coinciding junctions on NETA and NETB both caught");

  // Arc track with IsTrack scope: 90° clean, 60° acute caught
  assert.ok(!hasDrc("tArc", "tArcClean"), "exact 90° tangent to pathArc has no false positive");
  assert.ok(hasDrc("tArc", "tArcAcute"), "60° tangent to pathArc caught even under IsTrack scope");

  // Insights parity on closed cornerFix for index 0
  const closedIns0 = ins.insights.find(x => x.objects[0] === "tClosedDup" && Math.hypot(x.at[0] - 10, x.at[1] - 40) < 1e-3);
  assert.ok(closedIns0?.fix, "Insights finds closing vertex corner with fix");
  closedIns0.fix.apply(doc, project, defs);
  assert.equal(doc.items.find(i => i.id === "tClosedDup").points.length, 5, "cornerFix splices closing vertex safely");
  const d0 = doc.items.find(i => i.id === "tClosedDup").points;
  assert.deepEqual(d0[0], d0[d0.length - 1], "duplicate closing point stays closed after cornerFix");
});

// 9. Multi-corner track & multi-via part shadowing/merging, bridging via, 89.996° formatting, and priority override
test("multi-corner/multi-via shadowing & merging, bridging via, 89.996° formatting, priority override", () => {
  const rad89996 = 89.996 * Math.PI / 180;
  // Multi-corner track: 45° at (20, 10) and 75° at (40, 10) -> DRC minAngle=60 flags ONLY 45°; Insights/DFM flag BOTH
  const multiCorner = track("MULTI", "Top", [
    [10, 10],
    [20, 10],
    [13, 17],
    [20, 24],
    [40, 24],
    [40, 10],
    [40 - 10 * Math.sin(75 * Math.PI / 180), 10 + 10 * Math.cos(75 * Math.PI / 180)]
  ], {id: "tMulti"});
  // 89.996° corner track
  const near90 = track("NEAR90", "Top", [
    [10, 30], [20, 30], [20 - 10 * Math.cos(rad89996), 30 + 10 * Math.sin(rad89996)]
  ], {id: "t89996"});
  // Priority test: wider track (0.5mm, rule priority 1, minAngle 45) meets 0.2mm track (rule priority 2, minAngle 90) at 60°
  const wideA = track("PRIO", "Top", [[10, 50], [30, 50]], {id: "tPrioA", width: 0.5});
  const thinB = track("PRIO", "Top", [[20, 50], [25, 50 + 5 * Math.sqrt(3)]], {id: "tPrioB", width: 0.2});
  // Multi-via under same part U1: v1 under U1-1 (disallowed), v2 under U1-2 (allowed by net rule, so DRC skips v2)
  // Bridging via vBridge touching adjacent SMD pads on U2 (touching at x=72)
  const adjDef = {
    id: "adj2", name: "ADJ2", prefix: "U",
    footprint: {shapes: [], pads: [
      {number: "1", x: -0.5, y: 0, w: 1.0, h: 1.2, shape: "rect"},
      {number: "2", x: 0.5, y: 0, w: 1.0, h: 1.2, shape: "rect"}
    ]}
  };
  const {project, doc, defs, rules} = makeProject([
    multiCorner, near90, wideA, thinB,
    {id: "u1", kind: "part", def: "smd2", ref: "U1", x: 60, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "PWR"}},
    via("GND", 60, 10, {id: "v1"}),
    via("PWR", 64, 10, {id: "v2"}),
    {id: "u2", kind: "part", def: "adj2", ref: "U2", x: 72, y: 30, angle: 0, layer: "Top", pinNets: {"1": "SIG", "2": "SIG"}},
    via("SIG", 72, 30, {id: "vBridge"})
  ], [
    makeRule("acuteAngle", "Multi60", {priority: 1, scope: NET("MULTI"), minAngle: 60}),
    makeRule("acuteAngle", "Wide45", {priority: 2, scope: QR.create('track where width >= 0.4mm'), minAngle: 45}),
    makeRule("acuteAngle", "Thin90", {priority: 3, scope: QR.create('track where width < 0.4mm'), minAngle: 90}),
    makeRule("acuteAngle", "All90", {priority: 4, scope: ALL(), minAngle: 90}),
    makeRule("viasUnderSmd", "AllowPwrVip", {priority: 1, scope: NET("PWR"), allowed: true, allowFilled: true}),
    makeRule("viasUnderSmd", "DisallowAllVip", {priority: 2, scope: ALL(), allowed: false, allowFilled: true})
  ], [smdDef(), thDef(), adjDef]);

  const drcRes = D.batch(doc, defs, rules, {types: ["acuteAngle", "viasUnderSmd"]});
  const insRes = I.analyze(project, doc, defs, {prefs: false, checks: ["acuteAngle", "viaInPad"], settings: {acuteAngle: {angle: 90}}});

  // Rule priority override: Wide45 (prio 2, minAngle 45) overrides Thin90 (prio 3, minAngle 90)
  assert.ok(!drcRes.violations.some(v => v.id === "tPrioA" || v.otherId === "tPrioA"), "higher-priority minAngle=45 overrides lower-priority minAngle=90");

  // Swapping priorities (Thin90 prio 2 < Wide45 prio 3) makes Thin90 (90°) win!
  rules.list.find(r => r.name === "Wide45").priority = 3;
  rules.list.find(r => r.name === "Thin90").priority = 2;
  const swapRes = D.batch(doc, defs, rules, {types: ["acuteAngle"]});
  assert.ok(swapRes.violations.some(v => drcKey(v) === objKey("tPrioA", "tPrioB")), "higher-priority Thin90 (minAngle=90) catches 60° junction");

  // Equal priority in compiled set breaks ties by stricter minAngle=90
  const compTie = R.compiled(doc, {rules, defs, project});
  for (const r of compTie.byType.acuteAngle) if (r.name === "Wide45" || r.name === "Thin90") r.priority = 2;
  const tieRes = R.drc(doc, defs, rules, {compiled: compTie, types: ["acuteAngle"]});
  assert.ok(tieRes.violations.some(v => drcKey(v) === objKey("tPrioA", "tPrioB")), "equal priority breaks ties by stricter minAngle=90");

  // 89.996° formatting: never shows 90° < 90°
  const v90 = drcRes.violations.find(v => v.id === "t89996");
  assert.ok(v90 && v90.actual < 90 && v90.actual === 89.99, "89.996° rounds down below 90: " + v90?.actual);
  assert.ok(D.message(v90, "mm").includes("89.99° < 90°"), "drc.js avoids 90° < 90°: " + D.message(v90, "mm"));
  assert.ok(M.describe(v90, "mm").measured.includes("89.99°"), "drc-markers describe avoids 90°");
  assert.ok(M.statusText(v90, "mm").includes("89.99 < 90°"), "drc-markers statusText avoids 90°");
  assert.deepEqual(DI.values(v90, "mm"), {actual: "89.99°", required: "≥ 90°"});
  assert.equal(R.units.formatValue(45, "mm", "°", true), "45°");
  assert.equal(R.units.formatValue(0.15, "mm", null, false), "0.15 mm");
  const ins90 = insRes.insights.find(x => x.objects.includes("t89996"));
  assert.ok(ins90 && ins90.value < 90 && !ins90.message.includes("90°"), "Insights avoids 90° for 89.996°: " + ins90?.message);

  // Bridging via flags BOTH adjacent disallowing pads on U2 with distinct keys
  const bridgeHits = drcRes.violations.filter(v => v.id === "vBridge");
  assert.equal(bridgeHits.length, 2, "bridging via flags both adjacent SMD pads");
  const bridgeKeys = bridgeHits.map(v => WaffleDRCFindings.fromDRC(v, doc).key);
  assert.equal(new Set(bridgeKeys).size, 2, "bridging via hits get distinct keys per pad");

  // Multi-corner shadowing & merging + distinct vias under same part
  K.clear();
  try {
    const multiDrc = drcRes.violations.filter(v => v.id === "tMulti");
    assert.equal(multiDrc.length, 1, "DRC flags only 45° corner on tMulti under minAngle=60");
    const multiIns = insRes.insights.filter(x => x.objects.includes("tMulti"));
    assert.ok(multiIns.length >= 2, "Insights flags both 45° and 75° corners on tMulti");
    const c45 = multiIns.find(x => Math.hypot(x.at[0] - 20, x.at[1] - 10) < 1e-3);
    const c75 = multiIns.find(x => Math.hypot(x.at[0] - 40, x.at[1] - 10) < 1e-3);
    assert.ok(c45 && c75);

    const drcAll = drcRes.violations;
    const keys = drcAll.map(v => WaffleDRCFindings.fromDRC(v, doc).key);
    assert.equal(new Set(keys).size, drcAll.length, "all DRC findings including multi-pad bridging via get distinct keys");

    K.publish(doc.id, "drc", drcRes.violations, v => WaffleDRCFindings.fromDRC(v, doc));
    K.publish(doc.id, "insights", insRes.insights.map(x => ({...x, doc: doc.id})), WaffleInsightsFindings.fromInsight);

    assert.ok(K.shadowed(WaffleInsightsFindings.fromInsight({...c45, doc: doc.id})), "45° corner hint is shadowed by DRC");
    assert.ok(!K.shadowed(WaffleInsightsFindings.fromInsight({...c75, doc: doc.id})), "distinct 75° corner hint on same track is NOT shadowed by DRC");

    const v1Ins = insRes.insights.find(x => x.check === "viaInPad" && x.objects.includes("v1"));
    const v2Ins = insRes.insights.find(x => x.check === "viaInPad" && x.objects.includes("v2"));
    assert.ok(v1Ins && v2Ins);
    assert.ok(K.shadowed(WaffleInsightsFindings.fromInsight({...v1Ins, doc: doc.id})), "v1 under U1-1 is shadowed by DRC");
    assert.ok(!K.shadowed(WaffleInsightsFindings.fromInsight({...v2Ins, doc: doc.id})), "distinct v2 under U1-2 is NOT shadowed by DRC on U1-1");

    // Now also publish DFM for both corners and verify clean merging without double-reporting
    K.publish(doc.id, "dfm", [
      {check: "acid", level: "warning", title: "Acid trap", text: "Corner A", id: "tMulti", at: [20, 10], actual: 45, required: 80, unit: "°"},
      {check: "acid", level: "warning", title: "Acid trap", text: "Corner B", id: "tMulti", at: [40, 10], actual: 75, required: 80, unit: "°"}
    ], i => WaffleDFMFindings.fromDFM(i, doc, "jlc"));
    assert.ok(K.shadowed(WaffleInsightsFindings.fromInsight({...c75, doc: doc.id})), "75° corner hint is shadowed once DFM also reports Corner B");

    const mergedMulti = K.violations({doc: doc.id, merge: true}).filter(v => v.objects.some(o => o.id === "tMulti") && v.objects.length === 1);
    assert.equal(mergedMulti.length, 2, "multi-corner track merges into exactly 2 corner rows without double-reporting");
    const m45 = mergedMulti.find(v => Math.hypot(v.at[0].point[0] - 20, v.at[0].point[1] - 10) < 1e-2);
    const m75 = mergedMulti.find(v => Math.hypot(v.at[0].point[0] - 40, v.at[0].point[1] - 10) < 1e-2);
    assert.equal(m45?.severity, "error", "Corner A merges DRC+DFM+Insights into DRC error");
    assert.equal(m75?.severity, "warning", "Corner B merges DFM+Insights into DFM warning");
  } finally {
    K.clear();
  }
});

// 10. Regression: acuteAnglesGen out-of-box clean vertices do not poison done, local grid & bigSegs, and viasUnderSmd grid + pad shapes
test("acuteAnglesGen done/scope ordering regression, large-group grid/bigSegs, and viasUnderSmd grid/shapes", () => {
  const inBox = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
  const boxes = [[8, -2, 14, 2]];
  // tClean overlaps boxes at [12, 0] while its other end [0, 0] is OUTSIDE boxes.
  // tDirty meets tClean at [0, 0] at 45° and IS in dirty; tClean's clean out-of-box vertex must NOT poison done!
  const tClean = track("SIG", "Top", [[0, 0], [12, 0]], {id: "tClean"});
  const tDirty = track("SIG", "Top", [[10, 1], [0, 0], [5, 5]], {id: "tDirty"});
  const tOtherClean = track("SIG", "Top", [[0, 20], [12, 20]], {id: "tOtherClean"});
  const tOtherEnd = track("SIG", "Top", [[0, 20], [5, 25]], {id: "tOtherEnd"});
  const tUnrelatedNear = track("OTHER", "Top", [[0, 0], [5, 5]], {id: "tUnrelatedNear"});
  const hits = globalThis.WaffleLandContours.acuteAngles([tClean, tDirty, tOtherClean], {
    near: [tClean, tDirty, tOtherClean, tOtherEnd, tUnrelatedNear],
    boxes,
    dirty: new Set(["tDirty"]),
    limit: 90,
    inBox
  });
  const jHits = hits.filter(h => h.kind === "junction");
  assert.equal(jHits.length, 1, "dirty junction at out-of-box [0,0] is reported once while unrelated clean out-of-box junction is skipped");
  assert.equal(objKey(...jHits[0].objects), objKey("tClean", "tDirty"));

  // Large (layer, net) group (> 16 segs) + huge (> 64 grid cells) segment + viasUnderSmd grid (> 8 vias, > 512 pairs) + shapes
  const gridItems = [track("BIG", "Top", [[0, 0], [200, 0], [190, 5]], {id: "tHuge"})];
  for (let i = 0; i < 18; i++) gridItems.push(track("BIG", "Top", [[i * 4, 10], [i * 4 + 2, 10]], {id: "tSeg" + i}));
  gridItems.push(track("BIG", "Top", [[190, 5], [195, 5]], {id: "tHugeJoin"}));
  const shapesDef = {
    id: "shapes4", name: "SHAPES4", prefix: "U",
    footprint: {
      shapes: [],
      pads: [
        {number: "1", x: 0, y: 0, w: 2.0, h: 2.0, shape: "round"},
        {number: "2", x: 6, y: 0, w: 3.0, h: 1.4, shape: "obround"},
        {number: "3", x: 12, y: 0, w: 2.0, h: 2.0, shape: "octagon"},
        {number: "4", x: 18, y: 0, w: 3.0, h: 3.0, shape: "custom", poly: [[-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [0.2, 0.2], [-1.5, 1.5]]}
      ]
    }
  };
  for (let p = 0; p < 15; p++) {
    gridItems.push({id: "uS" + p, kind: "part", def: "shapes4", ref: "U" + (p + 1), x: 10, y: 30 + p * 6, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "GND", "3": "GND", "4": "GND"}});
  }
  // 10 active vias (4 hitting round/obround/octagon/concave-custom pads, 6 outside) -> 10 * 60 = 600 > 512 -> triggers 2mm grid path
  gridItems.push(
    via("GND", 10.2, 30.2, {id: "vRound"}),
    via("GND", 16.8, 30.0, {id: "vOval"}),
    via("GND", 22.0, 30.0, {id: "vOct"}),
    via("GND", 28.0, 29.2, {id: "vConcaveIn"}),
    via("GND", 28.0, 31.0, {id: "vConcaveNotch"}) // inside bbox of concave L-shape custom pad, outside actual copper
  );
  for (let k = 0; k < 5; k++) gridItems.push(via("GND", 60 + k * 2, 30, {id: "vClr" + k}));

  const {doc, defs, rules} = makeProject(gridItems, [
    makeRule("acuteAngle", "AllAA", {scope: ALL(), minAngle: 90}),
    makeRule("viasUnderSmd", "AllVIP", {scope: ALL(), allowed: false, allowFilled: true})
  ], [shapesDef]);
  const res = D.batch(doc, defs, rules, {types: ["acuteAngle", "viasUnderSmd"]});
  assert.ok(res.violations.some(v => v.type === "acuteAngle" && v.id === "tHuge"), "corner on >64-cell segment caught");
  assert.ok(res.violations.some(v => v.type === "acuteAngle" && drcKey(v) === objKey("tHuge", "tHugeJoin")), "junction on >64-cell segment in bigSegs caught");
  assert.deepEqual(
    res.violations.filter(v => v.type === "viasUnderSmd").map(v => v.id).sort(),
    ["vConcaveIn", "vOct", "vOval", "vRound"],
    "viasUnderSmd 2mm grid + pointDistToPad catches round, obround, octagon, and concave custom pad hits while excluding notch"
  );
});

test("a drag preview extracts overlay when an active type reads it: Silk To Solder Mask is reported", () => {
  const pad = {id: "pSilk", kind: "pad", net: "N1", number: "1", x: 20, y: 20, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0, maskExpansion: 0};
  const line = {id: "gSilk", kind: "graphic", layer: "Silk", width: 0.1, points: [[19, 20], [21, 20]]};
  const {doc, defs, rules, project} = makeProject([pad, line]);
  const res = O.previewTentative(doc, defs, rules, [line.id], {project, budgetMs: 1e6});
  assert.ok(!res.skipped && !res.partial, "the preview ran: " + (res.reason || ""));
  assert.ok(res.violations.some(v => v.type === "silkToMask" && v.id === "gSilk"), "the dragged overlay over the pad is a Silk To Solder Mask finding");
});

console.log("PASS acute-vip-rules (" + passed + " tests passed)");
