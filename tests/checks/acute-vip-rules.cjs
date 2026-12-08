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
  "rules", "project-rules", "more-rules", "drc", "drc-online", "drc-view", "problem-marks", "drc-markers", "drc-inspector",
  "undo-store", "edit-summary", "insights", "insights-pcb", "diagnostics", "checks",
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
const U = globalThis.WaffleUndoStore;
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
  const aaConv = R.fromAltium(aaLine);
  assert.equal(aaConv.reason, null);
  assert.equal(aaConv.rule.type, "acuteAngle");
  assert.equal(aaConv.rule.minAngle, 75);
  assert.equal(aaConv.rule.name, "AcuteClk");

  assert.ok(R.fromAltium("RECORD=Rule|RULEKIND=AcuteAngle|NAME=Bad|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINIMUMANGLE=0").reason);
  assert.ok(R.fromAltium("RECORD=Rule|RULEKIND=AcuteAngle|NAME=Missing|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All").reason);

  const vipFalse = R.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=NoVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=FALSE");
  assert.equal(vipFalse.reason, null);
  assert.equal(vipFalse.rule.type, "viasUnderSmd");
  assert.equal(vipFalse.rule.allowed, false);
  assert.equal(vipFalse.rule.allowFilled, false, "Altium ViasUnderSMD=FALSE maps to strict disallow");

  const vipTrue = R.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=AllowVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=TRUE");
  assert.equal(vipTrue.reason, null);
  assert.equal(vipTrue.rule.allowed, true);

  const vipFilled = R.fromAltium("RECORD=Rule|RULEKIND=ViasUnderSMD|NAME=FilledVip|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ALLOWVIASUNDERSMD=FALSE|ALLOWFILLEDVIAS=TRUE");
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
  const rtAA = R.fromAltium(aaLineRT, rePcb);
  const rtVIP = R.fromAltium(vipLineRT, rePcb);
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
    // Curved arc track (approximated smooth polyline chords) -> ignored
    track("SIG", "Top", [[55, 10], [65, 20]], {id: "tArc", arc: {mid: [60, 18]}})
  ], [
    makeRule("acuteAngle", "Clk60", {priority: 1, scope: NET("CLK"), minAngle: 60}),
    makeRule("acuteAngle", "All90", {priority: 2, scope: ALL(), minAngle: 90})
  ]);

  const res = D.batch(doc, defs, rules, {types: ["acuteAngle"]});
  assert.equal(res.violations.length, 2, "45° corner + 60° junction flagged; 90°, 135°, diff-layer, keepout, arc clean");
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
      const from = eng.at(), ch = from != null ? U.changed(doc, from) : null;
      return eng.update(doc, defs, rules, {project, journal: U, ...(ch ? {from, to: ch.seq, ids: ch.ids, items: ch.items} : null)});
    };
    const batchViolations = () => D.batch(doc, defs, rules, {types: ["acuteAngle", "viasUnderSmd"]}).violations.map(v => [v.type, v.id, v.otherId || ""].join(":")).sort();
    const onlineViolations = r => r.violations.filter(v => v.type === "acuteAngle" || v.type === "viasUnderSmd").map(v => [v.type, v.id, v.otherId || ""].join(":")).sort();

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
      U.record(project, {doc, items: [doc.items.find(i => i.id === "silk1")]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.every(ts => !ts.includes("acuteAngle") && !ts.includes("viasUnderSmd")), "silk edit skips both acuteAngle & viasUnderSmd");
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 2: bend tMove end to create a 45° junction with tBase at (20, 10) -> runs acuteAngle, skips viasUnderSmd
      seenTypes.length = 0;
      const tMove = doc.items.find(i => i.id === "tMove");
      tMove.points = [[20, 10], [25, 15]];
      U.record(project, {doc, items: [tMove]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.some(ts => ts.includes("acuteAngle")) && seenTypes.every(ts => !ts.includes("viasUnderSmd")), "track-only edit runs acuteAngle & skips viasUnderSmd");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 3: move v1 under U1-1 (50, 20) -> runs viasUnderSmd, skips acuteAngle
      seenTypes.length = 0;
      const v1 = doc.items.find(i => i.id === "v1");
      v1.y = 20;
      U.record(project, {doc, items: [v1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.ok(seenTypes.some(ts => ts.includes("viasUnderSmd")) && seenTypes.every(ts => !ts.includes("acuteAngle")), "via-only edit runs viasUnderSmd & skips acuteAngle");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove", "viasUnderSmd:v1:u1"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 4: mark v1 filled IPC-4761 Type VII -> clears via violation incrementally
      v1.ipc4761 = "VII";
      U.record(project, {doc, items: [v1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);

      // Edit 5: unfill v1, then move U1 away from v1 -> clears via violation when part moves
      delete v1.ipc4761;
      U.record(project, {doc, items: [v1]});
      r = run();
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove", "viasUnderSmd:v1:u1"]);

      const u1 = doc.items.find(i => i.id === "u1");
      u1.x = 65;
      U.record(project, {doc, items: [u1]});
      r = run();
      assert.equal(r.mode, "incremental");
      assert.deepEqual(onlineViolations(r), ["acuteAngle:tBase:tMove"]);
      assert.deepEqual(onlineViolations(r), batchViolations());

      // Edit 6: change tMove away to 90° -> clears acute junction incrementally
      tMove.points = [[20, 10], [20, 18]];
      U.record(project, {doc, items: [tMove]});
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

  const drcAcute = drcRes.violations.filter(v => v.type === "acuteAngle").map(v => [v.id, v.otherId || ""].filter(Boolean).sort().join(",")).sort();
  const insAcute = insRes.insights.filter(i => i.check === "acuteAngle").map(i => i.objects.slice().sort().join(",")).sort();
  assert.deepEqual(drcAcute, insAcute, "Insights and DRC report exact same acute corners & junctions");

  const drcVip = drcRes.violations.filter(v => v.type === "viasUnderSmd").map(v => [v.id, v.otherId].sort().join(",")).sort();
  const insVip = insRes.insights.filter(i => i.check === "viaInPad").map(i => i.objects.slice().sort().join(",")).sort();
  assert.deepEqual(drcVip, insVip, "Insights and DRC report exact same unfilled vias under SMD pads");

  // Deduplication & merging in checks.js
  K.clear();
  try {
    assert.ok(K.check("layout.acuteAngle") && K.check("layout.viasUnderSmd"));
    K.publish(doc.id, "drc", drcRes.violations, v => K.fromDRC(v, doc));
    K.publish(doc.id, "dfm", [{check: "acid", level: "warning", title: "Acid trap", text: "Acute corner", id: "t1", at: [20, 10], actual: 45, required: 60, unit: "°"}], i => K.fromDFM(i, doc, "jlc"));
    K.publish(doc.id, "insights", insRes.insights.map(x => ({...x, doc: doc.id})), K.fromInsight);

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
      assert.ok(K.shadowed(K.fromInsight({...h, doc: doc.id})), "Insight " + h.check + " is shadowed by active DRC violation");
    }
    const unrelatedHint = K.fromInsight({check: "viaInPad", kind: "pcb", severity: "advice", objects: ["vOther", "uOther"], at: [70, 50], doc: doc.id, key: "viaInPad:other"});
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

console.log("PASS acute-vip-rules (" + passed + " tests passed)");
