"use strict";
// Constraint Manager: rows and live pass/fail per tab, cell edits writing scoped rules,
// ECSet templates, the spacing matrix, CSV, the MCP op and speed on a 25k-object board.
const assert = require("node:assert/strict");
const {checkThroughput} = require("../analysis/timing-check.js");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "stackup", "impedance", "altium-rules", "net-intent", "signals", "rules", "length-tuning", "dfa", "constraints"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const R = WaffleRules, K = WaffleConstraints, S = WaffleStackup;
const close = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-4, (m || "") + " " + a + " differs from " + b);

const track = (id, net, layer, width, points) => ({id, kind: "track", net, layer, width, points});
const via = (id, net, x, y) => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"});
const doc = {kind: "pcb", id: "b", name: "Board", outline: [[0, 0], [60, 0], [60, 40], [0, 40]], stackup: {version: 1, layers: S.preset("4").layers}, items: [
  track("t1", "CLK", "Top", .2, [[0, 0], [10, 0]]), track("t2", "CLK", "Bottom", .12, [[10, 0], [20, 0]]), via("v1", "CLK", 10, 0),
  track("t3", "D0", "Top", .2, [[0, 5], [30, 5]]),
  track("p1", "USB_P", "Top", .15, [[0, 10], [20, 10]]), track("n1", "USB_N", "Top", .15, [[0, 10.3], [12, 10.3], [12, 14], [20, 14]]),
  track("g1", "GND", "Top", .5, [[0, 20], [5, 20]])]};
const rules = R.create();
rules.netClasses = {Fast: ["CLK", "D0"]};
rules.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
rules.list.push({id: "len-1", type: "length", name: "Length_Fast", comment: "", enabled: true, priority: 1, scope: {kind: "netclass", value: "Fast"}, min: 25, max: 40},
  {id: "dp-1", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, widthMin: .1, widthPreferred: .15, widthMax: .3, gapMin: .1, gapPreferred: .15, gapMax: .2, maxUncoupled: 3, layers: {}},
  {id: "ml-1", type: "matchedLengths", name: "Match_Fast", comment: "", enabled: true, priority: 1, scope: {kind: "netclass", value: "Fast"}, tolerance: .5, withinPair: false, pairTolerance: .127});
const project = {name: "P", library: [], documents: [doc]}, defs = new Map();
R.store(doc, project, rules);   // the rule book; the classes and the pair go to the signal model
// The model under other rules: a copy of the project whose book holds them.
const withRules = set => { const q = JSON.parse(JSON.stringify(project)); R.store(q.documents[0], q, set); return q; };

// ---- nets ------------------------------------------------------------------------------------
let M = K.model(project, doc, defs);
const nets = M.rows("nets");
assert.deepEqual(nets.map(r => r.name), ["CLK", "D0", "GND", "USB_N", "USB_P"]);
const clk = M.metrics("nets", nets[0]);
close(clk.cells.length, 20 + R.netLengths(doc, defs).get("CLK").viaLength, "CLK length matches the DRC length");
assert.equal(clk.cells.vias, 1);
assert.equal(clk.cells.widthActual, "0.12–0.2");
assert.equal(clk.cells.lengthMin, 25); assert.equal(clk.cells.lengthMax, 40);
assert.equal(clk.cells.classes, "Fast");
assert.ok(clk.cells.delay > 20 * 5 && clk.cells.delay < 30 * 8, "delay from the stack-up " + clk.cells.delay);
assert.equal(clk.status, "fail");
assert.ok(clk.fails.has("length") && clk.fails.has("widthActual"), [...clk.fails].join());
const d0 = M.metrics("nets", nets[1]);
assert.equal(d0.status, "pass", [...d0.fails].join());
assert.equal(M.metrics("nets", nets[2]).status, "pass", "GND passes the default width rule");

// A pair's nets are held to the width the check holds them to: Width's, and on a board with rules from Altium the pair rule's,
// beside a Width rule made or changed in Waffle.
{
  const strict = JSON.parse(JSON.stringify(R.effective(doc, project)));
  strict.list.find(r => r.type === "width").min = .18;
  const pair = strict.list.find(r => r.type === "diffPairsRouting"), stock = JSON.parse(JSON.stringify(R.migrate(R.defaults()).list.find(r => r.type === "diffPairsRouting")));
  pair.widthMin = .12;
  const status = (altium, change, source) => {change?.(strict); const own = withRules(strict); if (altium) for (const r of own.rules.list) if (r.type === "width") r.origin = {kind: "import", tool: "Altium", board: doc.id, record: 1, limits: R.widthLimits({...r, ...source})};
    const m = K.model(own, own.documents[0], defs); return m.metrics("nets", m.rows("nets").find(r => r.name === "USB_P")).status;};
  assert.deepEqual([status(false), status(true)], ["fail", "pass"], "without and with a rule from Altium");
  assert.equal(status(true, null, {min: .1}), "fail", "a Width rule changed after the import");
  assert.deepEqual([status(true, s => {for (const r of s.list) if (r.type === "diffPairsRouting") r.enabled = false;}), status(true, () => {Object.assign(pair, stock, {id: pair.id, priority: pair.priority, gapMin: .11});})], ["fail", "fail"], "no pair rule, and one with Waffle's default widths");
}

// The min gap of a pair rule from Altium is not a check there, nor here: Clearance holds the space between the nets.
{
  const wide = JSON.parse(JSON.stringify(R.effective(doc, project)));
  for (const r of wide.list) if (r.type === "diffPairsRouting") r.gapMin = r.gapPreferred = .19;
  const status = (origin, scope) => {
    const own = withRules(wide);
    if (scope) for (const r of own.rules.list) if (r.type === "clearance") r.scope = scope;
    for (const r of own.rules.list) if (r.type === "diffPairsRouting") {delete r.origin; if (origin) r.origin = origin;}
    const m = K.model(own, own.documents[0], defs), row = m.metrics("pairs", m.rows("pairs")[0]);
    row.heavy();
    return row.fails.has("gapActual");
  };
  const altium = {kind: "import", tool: "Altium", board: doc.id, record: 1};
  assert.deepEqual([status(), status(altium), status(altium, WaffleDesignQueryRecord.selector("net", "GND"))], [true, false, true], "a Waffle rule, a rule from Altium, and one where no Clearance rule governs the pair");
}

// ---- edits write scoped rules (one change each) ---------------------------------------------------
let set = JSON.parse(JSON.stringify(R.effective(doc, project)));
const msg = K.setCell(set, "nets", nets[0], "lengthMin", 15, M);
assert.match(msg, /Length_CLK/);
let next = R.validate(R.normalize(set));
const own = next.list.find(r => r.type === "length" && r.scope.source === 'object where net.name = "CLK"');
assert.equal(own.min, 15); assert.equal(own.max, 40, "an override starts from the effective rule");
assert.equal(own.priority, 1, "overrides go first");
R.store(doc, project, next);
M = K.model(project, doc, defs);
assert.ok(!M.metrics("nets", M.rows("nets")[0]).fails.has("length"), "CLK now meets its length");
// Editing the same net again updates its rule instead of adding another.
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "nets", M.rows("nets")[0], "lengthMax", 30, M);
assert.equal(set.list.filter(r => r.type === "length" && r.scope.source === 'object where net.name = "CLK"').length, 1);
// Width min on the class; blank clears an optional max.
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "classes", M.rows("classes")[0], "widthMin", .1, M);
K.setCell(set, "classes", M.rows("classes")[0], "widthMax", null, M);
next = R.validate(R.normalize(set));
const cw = next.list.find(r => r.type === "width" && WaffleDesignQueryRecord.toSelector(r.scope)?.kind === "netclass");
assert.equal(cw.min, .1); assert.equal(cw.max, null);
assert.throws(() => K.setCell(set, "nets", M.rows("nets")[0], "length", 3, M), /not editable/);
assert.throws(() => K.setCell(set, "nets", M.rows("nets")[0], "widthMin", null, M), /needs a value/);
assert.equal(K.parseValue(K.COLUMNS.nets.find(c => c.key === "widthMin"), "8 mil"), .2032);
// A range error is reported by the rules engine.
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "nets", M.rows("nets")[1], "lengthMin", 50, M);
assert.throws(() => R.validate(R.normalize(set)), /must not be less/);

// ---- classes, pairs, groups, physical ----------------------------------------------------------
const fast = M.metrics("classes", M.rows("classes")[0]);
assert.equal(fast.cells.members, 2);
close(fast.cells.spread, Math.abs(M.metrics("nets", M.rows("nets")[0]).cells.length - 30));
const pairs = M.rows("pairs");
assert.equal(pairs.length, 1);
const usb = M.metrics("pairs", pairs[0]);
usb.heavy();
close(usb.cells.skew, Math.abs(20 - (12 + 3.7 + 8)), "skew");
assert.ok(usb.cells.uncoupled > 3, "N leaves the pair for ~11 mm: " + usb.cells.uncoupled);
assert.ok(usb.fails.has("uncoupled"));
assert.ok(Math.abs(usb.cells.gapActual - .15) < .01, "coupled gap " + usb.cells.gapActual);
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "pairs", pairs[0], "maxUncoupled", 20, M);
K.setCell(set, "pairs", pairs[0], "skewMax", .1, M);
next = R.validate(R.normalize(set));
assert.equal(next.list.find(r => r.type === "diffPairsRouting" && WaffleDesignQueryRecord.toSelector(r.scope)?.kind === "diffpair").maxUncoupled, 20);
const ml = next.list.find(r => r.type === "matchedLengths" && WaffleDesignQueryRecord.toSelector(r.scope)?.kind === "diffpair");
assert.ok(ml.withinPair && ml.pairTolerance === .1);
const groups = M.rows("groups");
assert.ok(groups.some(g => g.name === "Match_Fast"), groups.map(g => g.name).join());
const gm = M.metrics("groups", groups.find(g => g.name === "Match_Fast"));
assert.equal(gm.status, "fail", "CLK and D0 differ by more than 0.5 mm");
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "groups", groups.find(g => g.name === "Match_Fast"), "tolerance", 20, M);
assert.equal(R.validate(R.normalize(set)).list.find(r => r.id === "ml-1").tolerance, 20);
const phys = M.rows("physical");
assert.deepEqual(phys.map(r => r.name).slice(0, 2), ["All", "Fast"]);
assert.ok(phys.some(r => r.layer === "Bottom"));
const top = M.metrics("physical", phys.find(r => r.layer === "Top")); top.heavy();
assert.equal(top.cells.tracks, 5); close(top.cells.narrowest, .15);
const all = M.metrics("physical", phys[0]); all.heavy();
assert.equal(all.cells.violations, 1, "the 0.12 mm CLK track breaks the 0.15 mm default");
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setCell(set, "physical", phys.find(r => r.layer === "Bottom"), "widthMin", .1, M);
assert.ok(R.validate(R.normalize(set)).list.some(r => r.type === "width" && r.scope.source === 'object on layer "Bottom"' && r.min === .1));

// ---- spacing matrix ------------------------------------------------------------------------------
const sp = M.spacing();
assert.deepEqual(sp.names, ["All", "Fast"]);
assert.equal(sp.cell("All", "All").own, true);
assert.equal(sp.cell("Fast", "All").own, false);
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setSpacing(set, "Fast", "All", .3);
next = R.validate(R.normalize(set));
const cr = next.list.find(r => r.type === "clearance" && WaffleDesignQueryRecord.toSelector(r.scope)?.kind === "netclass");
assert.equal(cr.gap, .3); assert.deepEqual(cr.scope2, {languageVersion:1,source:"object"});
assert.equal((q => K.model(q, q.documents[0], defs))(withRules(next)).spacing().cell("All", "Fast").gap, .3, "symmetric lookup");

// ---- DFA through the manager ---------------------------------------------------------------------
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
K.setDfa(set, {a: "0402", b: "bga", gap: 1.5});
next = R.validate(R.normalize(set));
const dr = next.list.find(r => r.type === "dfaSpacing");
assert.ok(dr.matrix.some(e => e.a === "0402" && e.b === "bga" && e.gap === 1.5));

// ---- templates (ECSets) ------------------------------------------------------------------------
set = JSON.parse(JSON.stringify(R.effective(doc, project)));
const made = K.createTemplate(set, "DDR_DQ", {net: "D0"}, M);
assert.ok(made.rules.some(n => /Length/.test(n)), made.rules.join());
const ap = K.applyTemplate(set, "DDR_DQ", ["CLK", "GND", "D0"]);
assert.equal(ap.added, 2); assert.equal(ap.members, 3);
next = R.validate(R.normalize(set));
assert.deepEqual(K.templates(next).map(t => [t.name, t.kind, t.members.length]), [["DDR_DQ", "net", 3]]);
const tq = withRules(next), tm = K.model(tq, tq.documents[0], defs);
assert.equal(tm.metrics("nets", tm.rows("nets").find(r => r.name === "GND")).cells.lengthMin, 25, "GND follows the template's length");
assert.throws(() => K.createTemplate(set, "DDR_DQ", {net: "CLK"}, M), /already named/);
const pt = K.createTemplate(set, "USB2", {pair: "USB"}, M);
assert.ok(pt.rules.length >= 1);
assert.equal(K.templates(R.normalize(set)).find(t => t.name === "USB2").kind, "pair");
assert.throws(() => K.applyTemplate(set, "USB2", ["NOPE"]), /No differential pair/);

// ---- CSV -------------------------------------------------------------------------------------------
const text = K.csv(M, "nets", {keys: ["name", "status", "length", "lengthMin"]});
const lines = text.trim().split("\r\n");
assert.equal(lines[0], "Net,Status,Length (mm),Length min (mm)");
assert.match(lines[1], /^CLK,fail,21\.545,15$/, lines[1]); // 20 mm + the via barrel Top copper centre to Bottom copper centre (1.545 mm; was the whole 1.6003 mm stack with mask)
assert.match(K.csv(M, "spacing"), /^,All,Fast\r\n/);

// ---- MCP op ------------------------------------------------------------------------------------
let work = JSON.parse(JSON.stringify(project));
const H = {project: () => work, mutable: () => work, board: (p, id) => p.documents.find(d => d.kind === "pcb" && (id == null || d.id === id)), defsOf: () => defs,
  touched: () => {}, page: (items, a) => ({items: items.slice(a.offset || 0, (a.offset || 0) + (a.limit || 50)), total: items.length})};
const listed = K.headless({action: "list", tab: "nets", failing_only: true}, H);
assert.ok(listed.items.every(r => r.status === "fail"));
assert.ok(listed.columns.find(c => c.key === "lengthMin").editable);
const ch = K.headless({action: "set", tab: "nets", name: "D0", key: "widthMin", value: "0.18"}, H);
assert.match(ch.applied[0], /Width_D0/);
assert.ok(R.stored(work.documents[0], work).list.some(r => r.type === "width" && r.scope.source === 'object where net.name = "D0"' && r.min === .18));
K.headless({action: "apply_template", template: "Sig", create_from: {net: "D0"}, members: ["CLK"]}, H);
assert.deepEqual(K.headless({action: "list", tab: "templates"}, H).items.map(t => t.name), ["Sig"]);
assert.equal(K.headless({action: "list", tab: "spacing"}, H).classes[0], "All");
K.headless({action: "set", changes: [{tab: "dfa", name: "0402", other: "0402", value: .3}]}, H);
assert.equal(K.headless({action: "list", tab: "dfa"}, H).rule.matrix.find(e => e.a === "0402" && e.b === "0402").gap, .3);
assert.throws(() => K.headless({action: "set", tab: "nets", name: "NOPE", key: "widthMin", value: 1}, H), /No nets row/);

// ---- xsignals tab passes defs to seriesXSignal -------------------------------------------------------
{
  const rn8 = {id: "rn8", name: "RN8", prefix: "RN", footprint: {shapes: [], pads: [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({number: String(n), x: n <= 4 ? -1 : 1, y: 0, w: .5, h: .5, shape: "rect"})),
    {number: "MP1", x: 0, y: 2, w: .8, h: .8, shape: "round"},
  ]}};
  const pad1 = {id: "pad1", name: "Pad", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, shape: "rect"}]}};
  const xsDefs = new Map([["rn8", rn8], ["pad1", pad1]]);
  const xsDoc = {kind: "pcb", id: "bxs", name: "XS", outline: [[0, 0], [40, 0], [40, 20], [0, 20]], stackup: {version: 1, layers: S.preset("4").layers}, items: [
    {id: "u1", kind: "part", ref: "U1", def: "pad1", x: 0, y: 0, pinNets: {"1": "A2", "2": "S1"}},
    {id: "u2", kind: "part", ref: "U2", def: "pad1", x: 20, y: 0, pinNets: {"1": "B2", "2": "S2"}},
    {id: "rn1", kind: "part", ref: "RN1", def: "rn8", x: 10, y: 0, pinNets: {"2": "A2", "3": "A3", "6": "B3", "7": "B2"}},
    {id: "rn2", kind: "part", ref: "RN2", def: "rn8", x: 10, y: 5, pinNets: {"1": "S1", "2": "S2"}},
    track("xs1", "A2", "Top", .2, [[0, 0], [9, 0]]),
    track("xs2", "B2", "Top", .2, [[11, 0], [20, 0]]),
  ]};
  const xsProj = {name: "PX", library: [rn8, pad1], documents: [xsDoc]};
  const xsM = K.model(xsProj, xsDoc, xsDefs);
  const xsRows = xsM.rows("xsignals");
  assert.deepEqual(xsRows.map(r => [r.source, r.nets]), [["Series (auto)", "A2 → B2"]], "constraints xsignals tab passes defs for partially-wired RN and rejects sparse 2-pin RN");
}

// ---- schematic-only Constraint Manager (no PCB) + carryover + multi-board boardKeys --------------
{
  const A = Waffle, SO = WaffleSchObjects, rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  const sch = {
    id: "s-main", kind: "schematic", name: "Main", grid: 2.54, outline: [], notes: [],
    items: [
      {id: "p1", kind: "part", def: rDef.id, ref: "R1", value: "100", x: 0, y: 0, angle: 0},
      {id: "w1", kind: "wire", points: [[-5.08, 0], [-10.16, 0]]}, {id: "nl1", kind: "netlabel", x: -10.16, y: 0, text: "VCC_5V"},
      {id: "w2", kind: "wire", points: [[5.08, 0], [10.16, 0]]}, {id: "nl2", kind: "netlabel", x: 10.16, y: 0, text: "SIG_A"},
      {id: "w3", kind: "wire", points: [[0, 10.16], [10.16, 10.16]]}, {id: "nl3", kind: "netlabel", x: 0, y: 10.16, text: "USB_DP"},
      {id: "w4", kind: "wire", points: [[0, 12.7], [10.16, 12.7]]}, {id: "nl4", kind: "netlabel", x: 0, y: 12.7, text: "USB_DN"},
      SO.make("directive", [-7.62, 0], {directiveKind: "netClass", netClass: "Power"}),
      SO.make("directive", [5.08, 10.16], {directiveKind: "diffPair", diffPair: "USB", polarity: 1}),
      SO.make("directive", [5.08, 12.7], {directiveKind: "diffPair", diffPair: "USB", polarity: -1}),
    ]
  };
  const sp = {format: "atrium", version: 1, name: "SchOnly", library: [rDef], documents: [sch]};
  const sDefs = new Map([[rDef.id, rDef]]);
  A.validate(sp);
  const editRules = fn => { const s = JSON.parse(JSON.stringify(R.effective(null, sp))); fn(s); R.store(null, sp, R.validate(R.normalize(s))); A.validate(sp); return K.model(sp, null, sDefs); };

  let SM = K.model(sp, null, sDefs);
  assert.equal(SM.schematicOnly, true);
  assert.ok(["VCC_5V", "SIG_A"].every(nm => SM.rows("nets").some(r => r.name === nm)));
  assert.ok(SM.rows("classes").some(r => r.name === "Power") && SM.rows("pairs").some(r => r.name === "USB"));
  const m0 = SM.metrics("nets", SM.rows("nets").find(r => r.name === "VCC_5V"));
  assert.deepEqual([m0.status, m0.cells.length], ["none", null]);

  // Class physical edit, pair edit, spacing & DFA matrix persistence, ECSet template without PCB.
  SM = editRules(s => {
    assert.match(K.setCell(s, "classes", SM.rows("classes").find(r => r.name === "Power"), "widthMin", 0.5, SM), /Power/);
    K.setCell(s, "pairs", SM.rows("pairs").find(r => r.name === "USB"), "gapMin", 0.12, SM);
    K.setSpacing(s, "Power", "All", 0.35);
    K.setDfa(s, {a: "0603", b: "0603", gap: 0.25});
  });
  assert.equal(SM.metrics("nets", SM.rows("nets").find(r => r.name === "VCC_5V")).cells.widthMin, 0.5);
  assert.equal(SM.metrics("pairs", SM.rows("pairs").find(r => r.name === "USB")).cells.gapMin, 0.12);
  assert.equal(SM.spacing().cell("Power", "All").gap, 0.35);
  assert.equal(K.dfaRule(R.effective(null, sp)).matrix.find(e => e.a === "0603" && e.b === "0603")?.gap, 0.25, "DFA gap persists without PCB");

  SM = editRules(s => {
    assert.ok(K.createTemplate(s, "PowerSet", {net: "VCC_5V"}, SM).rules.length >= 1);
    assert.equal(K.applyTemplate(s, "PowerSet", ["SIG_A"]).added, 1);
  });
  const sCsv = K.csv(SM, "nets");
  assert.ok(sCsv.includes("VCC_5V") && sCsv.includes("SIG_A"));

  const SH = {...H, project: () => sp, mutable: () => sp, board: () => null, defsOf: () => sDefs};
  const sList = K.headless({action: "list", tab: "nets"}, SH);
  assert.ok(sList.schematic_only && sList.items.some(r => r.name === "VCC_5V"));
  assert.ok(K.headless({action: "set", tab: "nets", name: "SIG_A", key: "widthMin", value: "0.22"}, SH).ok !== false);
  assert.ok(K.headless({action: "apply_template", template: "PowerSet", members: ["USB_DP"]}, SH).ok !== false);
  SM = K.model(sp, null, sDefs);
  assert.equal(SM.metrics("nets", SM.rows("nets").find(r => r.name === "SIG_A")).cells.widthMin, 0.22);

  // Adding a PCB later inherits widthMin, PowerSet clearance, and DFA rules immediately.
  const pcb = {
    id: "b-main", kind: "pcb", name: "Board", grid: 0.5, outline: [[0, 0], [50, 0], [50, 50], [0, 50]], notes: [],
    items: [
      {id: "bp1", kind: "part", def: rDef.id, ref: "R1", value: "100", x: 10, y: 10, angle: 0, pinNets: {"1": "VCC_5V", "2": "SIG_A"}},
      track("t1", "SIG_A", "Top", 0.18, [[10, 10], [20, 10]])
    ]
  };
  sp.documents.push(pcb);
  A.validate(sp);
  const eff = R.effective(pcb, sp);
  assert.equal(K.dfaRule(eff).matrix.find(e => e.a === "0603" && e.b === "0603")?.gap, 0.25, "DFA gap carries over to PCB");
  const drc = R.check(pcb, sDefs, eff, {project: sp});
  assert.ok(drc.issues.some(v => v.rule === "trackWidth" && /SIG_A/.test(v.title || "") && v.required === 0.22));
  assert.ok(drc.issues.some(v => v.rule === "clearance" && v.required === 0.35 && /PowerSet/.test(v.source || "")));

  // Storing project-wide rules (board == null) preserves per-board boardKeys.
  sp.documents.push({id: "b-second", kind: "pcb", name: "Board2", grid: 0.5, outline: [[0, 0], [20, 0], [20, 20], [0, 20]], notes: [], items: []});
  WaffleProjectRules.edit(sp, b => { b.boardKeys = {"b-second": {netCurrents: {VCC_5V: 3.5}}}; });
  R.store(null, sp, R.effective(null, sp));
  assert.deepEqual(sp.rules.boardKeys?.["b-second"], {netCurrents: {VCC_5V: 3.5}});
}

// ---- speed: 25 600 objects, 3 000 nets ------------------------------------------------------------
require("../pcb/dense-board.js");
// The rows of a board of its own, which keeps nothing of an earlier look, and the time of the 40 in view.
function firstLook(side, nets, clock) {
  const bench = makeWaffleBenchmarkBoard(side), bp = {name: "Bench", library: WaffleParts.catalogue, documents: [bench.d]};
  let n = 0;
  for (const i of bench.d.items) if (i.kind === "track" || i.kind === "via") i.net = "SIG" + (n++ % nets);
  const t0 = Date.now(), BM = K.model(bp, bench.d, bench.defs), rows = BM.rows("nets"), tRows = Date.now() - t0;
  const t1 = clock(); for (const r of rows.slice(0, 40)) { const m = BM.metrics("nets", r); m.heavy?.(); }
  return {bench, bp, BM, rows, tRows, ms: clock() - t1};
}
// (160 x 160 objects, and an eighth of them.)
const {bench, bp, BM, rows, tRows, ms: tVisible} = checkThroughput(clock => firstLook(160, 3000, clock), "40 visible rows took", 300, clock => firstLook(57, 375, clock));
const t2 = Date.now(); for (const r of rows) BM.metrics("nets", r);
const tAll = Date.now() - t2;
assert.equal(rows.length, 3000);
assert.ok(tRows < 800, "rows " + tRows + " ms");
assert.ok(tAll < 3000, "all 3000 rows " + tAll + " ms");
const tp = Date.now(), ph = BM.rows("physical"); for (const r of ph) BM.metrics("physical", r).heavy(); const tPhys = Date.now() - tp;
assert.ok(tPhys < 2000, "physical " + tPhys + " ms");
// ---- the Spacing tab's Check clearance counts what poured copper breaks, by the classes of its nets -------------
{
  const {appFile} = require("../support/app-source-paths.cjs"), dom = require("../library/support/mini-dom.cjs").createMiniDOM({syncRaf: true});
  const before = Object.fromEntries(["document", "requestAnimationFrame", "ResizeObserver", "WaffleNavHost"].map(k => [k, globalThis[k]]));
  globalThis.document = dom.doc; globalThis.requestAnimationFrame = fn => { fn(); return 0; };
  try {
    for (const m of ["i18n", "nav-common", "dialog", "shell/ui/kit", "windowed-table", "pcb-pours", "drc-pours", "constraints-view"]) require(appFile(m + ".js"));
    const box = (x, y, X, Y) => [[[x, y], [X, y], [X, Y], [x, Y]]], set = R.create();
    set.netClasses = {Power: ["VCC"], Fast: ["CLK"]};
    // Copper of VCC over a track of CLK, and beside copper of a net in no class.
    const board = {kind: "pcb", id: "b", name: "Board", outline: box(0, 0, 40, 30)[0], items: [track("t", "CLK", "Top", .2, [[4, 5], [4, 7]])],
      pcbDrawing: {annotations: {}, pours: [WafflePCBPours.region(box(3, 4, 5, 8), "Top", "VCC", {}), WafflePCBPours.region(box(5.05, 4, 9, 8), "Top", "GND", {})]}};
    const p = {name: "P", library: [], documents: [board]};
    R.store(board, p, set);
    const tool = WaffleConstraintsView.open({project: p, doc: board, defs, info() {}, edit: fn => { fn(); return true; }});
    globalThis.WaffleNavHost = {units: () => "mm"};   // for the kit's redraw; the window itself has no editor here
    const press = text => tool.querySelectorAll("button").find(b => b.textContent === text).onclick();
    press("Spacing"); press("Check clearance");
    const table = tool.querySelectorAll("table").find(t => t.getAttribute("aria-label") === "Class-to-class clearance"), rows = table.querySelectorAll("tr"), names = rows[0].querySelectorAll("th").map(x => x.textContent);
    const counts = {};
    for (const row of rows.slice(1)) row.children.forEach((cell, k) => { const n = cell.querySelector(".cm-hits.fail"); if (n) counts[row.children[0].textContent + " " + names[k]] = n.textContent; });
    assert.deepEqual(counts, {"All Power": "1", "Fast Power": "1"});
  } finally { Object.assign(globalThis, before); }
}
console.log("constraints: nets, classes, pairs, groups, physical, spacing, templates, CSV, MCP OK; 25.6k objects: index+rows " + tRows + " ms, 40 rows " + tVisible.toFixed(0) + " ms, all 3000 " + tAll + " ms, physical " + tPhys + " ms");
