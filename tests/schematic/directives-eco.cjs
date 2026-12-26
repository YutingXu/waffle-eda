"use strict";
// Tests for #239 Item 12: Placeable net class, differential pair and rule directives
// flowing to the PCB through ECO (schema, Format 2 round-trip, wire/pin/netlabel/bus/blanket
// attachment, ECO validate/execute/update/remove/idempotency, DRC enforcement, Altium export).
const assert = require("node:assert/strict");
const {load} = require("./support/helpers.cjs");
const {nativeRoundTrip} = require("../support/native-cad.cjs");
load(["model", "parts", "design-query-record", "sch-objects", "hierarchy", "signals",
  "rules", "project-rules", "component-match", "eco", "sch-appearance", "altium-rule-conversion", "altium-export"]);

const A = Waffle, SO = WaffleSchObjects, SIG = WaffleSignals, R = WaffleRules, PR = WaffleProjectRules, ECO = WaffleECO;
const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
const wire = (id, ...points) => ({id, kind: "wire", points});
const nl = (id, x, y, text, extra) => ({id, kind: "netlabel", x, y, text, ...extra});
const schDoc = (id, name, items) => ({id, kind: "schematic", name, grid: 2.54, outline: [], notes: [], items});
const pcbDoc = (id, name, items = []) => ({id, kind: "pcb", name, grid: 0.5, outline: [[0, 0], [60, 0], [60, 60], [0, 60]], notes: [], items});
const projOf = (name, documents, library = []) => ({format: "atrium", version: 1, name, library, documents});

// ======================================================================
// 1. Validation & Format 2 Round-Trip
// ======================================================================
{
  const d1 = SO.make("directive", [10.16, 5.08], {
    directiveKind: "rule", netClass: "Power",
    rules: [{type: "width", name: "PWR_Width", min: 0.4, preferred: 0.6, max: 1.2}]
  });
  const proj = projOf("Directive Format2", [schDoc("s1", "Sheet1", [d1])]);
  A.validate(proj);
  assert.match(SO.directiveText(d1), /Power/);
  assert.deepEqual(SO.hotspots(d1), [[10.16, 5.08]]);

  const rt = nativeRoundTrip(proj).documents.find(d => d.kind === "schematic").items.find(i => i.kind === "directive");
  assert.deepEqual([rt?.directiveKind, rt?.netClass, rt?.rules[0].min], ["rule", "Power", 0.4]);

  const bad = A.clone(proj);
  bad.documents[0].items[0].color = "not-a-hex";
  assert.throws(() => A.validate(bad), /Invalid Waffle editor model/);
}

// ======================================================================
// 2. E2E Flow: Wire, Pin, Netlabel, Bus, Blanket -> ECO -> Signals + Rules + DRC + Altium
// ======================================================================
{
  const dirPwr = SO.make("directive", [7.62, 0], {
    directiveKind: "netClass", netClass: "Power",
    rules: [{type: "width", name: "PowerWidth", min: 0.4, preferred: 0.5, max: 1.0}]
  });
  const dirPin = SO.make("directive", [-5.08, 0], {directiveKind: "netClass", netClass: "PinClass"}); // directly on R1 pin 1!
  const dirNl = SO.make("directive", [0, 17.78], {directiveKind: "netClass", netClass: "LabelClass"}); // directly on bare netlabel!
  const dirUsbP = SO.make("directive", [5.08, 10.16], {
    directiveKind: "diffPair",
    rules: [{type: "diffPairsRouting", name: "USB_Diff", widthMin: 0.12, widthPreferred: 0.15, widthMax: 0.2, gapMin: 0.12, gapPreferred: 0.15, gapMax: 0.2}]
  });
  const dirUsbN = SO.make("directive", [5.08, 12.7], {directiveKind: "diffPair"});
  const dirBlanket = SO.make("directive", [30.48, 0], {
    directiveKind: "rule", netClass: "HighVoltage",
    rules: [{type: "clearance", name: "HV_Clearance", gap: 0.5}]
  });
  const dirBus = SO.make("directive", [10.16, 25.4], {
    directiveKind: "rule", rules: [{type: "length", name: "DataBusLen", min: 0, max: 40}]
  });

  const sch = schDoc("s-main", "Main", [
    {id: "p-r1", kind: "part", def: rDef.id, ref: "R1", value: "10k", x: 0, y: 0, angle: 0},
    wire("w-p1", [-5.08, 0], [-10.16, 0]), nl("nl-p1", -10.16, 0, "PIN_SIG"), dirPin,
    wire("w-vcc", [5.08, 0], [10.16, 0]), nl("nl-vcc", 10.16, 0, "VCC_5V"), dirPwr,
    nl("nl-bare", 0, 17.78, "BARE_SIG"), dirNl,
    wire("w-up", [0, 10.16], [10.16, 10.16]), nl("nl-up", 0, 10.16, "USB_DP"), dirUsbP,
    wire("w-un", [0, 12.7], [10.16, 12.7]), nl("nl-un", 0, 12.7, "USB_DN"), dirUsbN,
    SO.make("blanket", [30.48, 0], {w: 15.24, h: 10.16, text: "HV"}),
    wire("w-hva", [33.02, 2.54], [43.18, 2.54]), nl("nl-hva", 33.02, 2.54, "HV_A"),
    wire("w-hvb", [33.02, 7.62], [43.18, 7.62]), nl("nl-hvb", 33.02, 7.62, "HV_B"), dirBlanket,
    SO.make("bus", [0, 25.4], {points: [[0, 25.4], [20.32, 25.4]]}), nl("nl-bus", 2.54, 25.4, "D[0..3]"), dirBus,
    nl("nl-live", 0, 35.56, "LIVE_CLK", {netClass: "LiveOnly"}) // property directive: stays live-only, 0 ECO rows
  ]);
  const pcb = pcbDoc("b-main", "Board", [
    {id: "bp-r1", kind: "part", def: rDef.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, pinNets: {"1": "PIN_SIG", "2": "VCC_5V"}},
    {id: "tr-vcc", kind: "track", layer: "Top", width: 0.2, net: "VCC_5V", points: [[10, 10], [20, 10]]},
    {id: "tr-hva", kind: "track", layer: "Top", width: 0.25, net: "HV_A", points: [[10, 25], [25, 25]]},
    {id: "tr-hvb", kind: "track", layer: "Top", width: 0.25, net: "HV_B", points: [[10, 25.55], [25, 25.55]]}
  ]);
  const project = projOf("Directives ECO", [sch, pcb], [rDef]);
  A.validate(project);

  // Before ECO: only LiveOnly property directive is live; placed directives wait for ECO.
  const beforeM = SIG.model(project, pcb);
  assert.deepEqual(beforeM.netClasses(), {LiveOnly: ["LIVE_CLK"]});
  assert.equal(beforeM.diffPairs().length, 0);

  const plan = ECO.plan(project);
  const byAction = a => plan.changes.filter(c => c.action === a);
  const ncChanges = byAction("netClass");
  assert.deepEqual(ncChanges.map(c => c.object).sort(), ["HighVoltage", "LabelClass", "PinClass", "Power"]);
  assert.deepEqual(ncChanges.find(c => c.object === "HighVoltage").add, ["HV_A", "HV_B"]);
  assert.deepEqual(ncChanges.find(c => c.object === "PinClass").add, ["PIN_SIG"]);
  assert.deepEqual(ncChanges.find(c => c.object === "LabelClass").add, ["BARE_SIG"]);
  assert.deepEqual(ncChanges.find(c => c.object === "Power").add, ["VCC_5V"]);

  const dpChanges = byAction("diffPair");
  assert.equal(dpChanges.length, 1);
  assert.deepEqual([dpChanges[0].object, dpChanges[0].after.positive, dpChanges[0].after.negative], ["USB", "USB_DP", "USB_DN"]);

  const ruleChanges = byAction("pcbRule");
  assert.equal(ruleChanges.length, 4);
  assert.ok(ruleChanges.find(c => c.object === "HV_Clearance").requires?.includes(ncChanges.find(c => c.object === "HighVoltage").id));

  // Dry-run validation passes without mutating project.rules / project.signals.
  const dry = ECO.validate(project, plan);
  assert.equal(dry.valid, true, JSON.stringify(dry));
  assert.deepEqual([project.rules, project.signals], [undefined, undefined]);

  assert.equal(ECO.execute(project, plan).failed, 0);

  // Signals & DRC enforcement on PCB.
  const afterM = SIG.model(project, pcb);
  assert.deepEqual(afterM.netClasses().Power, ["VCC_5V"]);
  assert.deepEqual(afterM.netClasses().HighVoltage, ["HV_A", "HV_B"]);
  assert.ok(afterM.diffPairs().some(p => p.name === "USB" && p.positive === "USB_DP" && p.negative === "USB_DN"));

  const defs = new Map([[rDef.id, rDef]]);
  const drc = R.check(pcb, defs, R.effective(pcb, project), {project});
  assert.ok(drc.issues.some(v => v.rule === "trackWidth" && /VCC_5V/.test(v.title || "") && v.required === 0.4));
  assert.ok(drc.issues.some(v => v.rule === "clearance" && /HV_A/.test(v.title || "") && /HV_B/.test(v.title || "") && v.required === 0.5));

  // Idempotency.
  assert.equal(ECO.plan(project).changes.filter(c => ["netClass", "diffPair", "pcbRule"].includes(c.action)).length, 0);

  // Update PowerWidth rule -> single pcbRule update.
  dirPwr.rules[0].min = 0.6; dirPwr.rules[0].preferred = 0.8;
  const planUpd = ECO.plan(project), updRules = planUpd.changes.filter(c => c.action === "pcbRule");
  assert.deepEqual([updRules.length, updRules[0].op], [1, "update"]);
  assert.equal(ECO.execute(project, planUpd).failed, 0);
  const updatedRule = PR.book(project).list.find(r => r.name === "PowerWidth");
  assert.deepEqual([updatedRule.min, updatedRule.preferred], [0.6, 0.8]);

  // Remove dirBus + dirNl -> ECO removes DataBusLen pcbRule cleanly.
  sch.items = sch.items.filter(i => i.id !== dirBus.id && i.id !== dirNl.id);
  const planRm = ECO.plan(project), rmRules = planRm.changes.filter(c => c.action === "pcbRule");
  assert.deepEqual([rmRules.length, rmRules[0].op, rmRules[0].object], [1, "remove", "DataBusLen"]);
  ECO.execute(project, planRm);
  assert.equal(PR.book(project).list.some(r => r.name === "DataBusLen"), false);

  // Altium ASCII schematic export emits RECORD=43 + RECORD=41.
  const exported = WaffleAltiumExport.exportSchematic(project, sch).content;
  assert.ok(/RECORD=43.*NAME=NETCLASS/.test(exported) && /NAME=ClassName/.test(exported) && /RECORD=43.*NAME=DIFFPAIR/.test(exported));
}

// ======================================================================
// 3. Regressions: wire-inside-blanket, polygon blanket, colliding rule name, oversized query, bus blanket, combo auto-scope
// ======================================================================
{
  // 3a. Wire inside blanket vs polygon blanket border.
  const dWire = SO.make("directive", [10.16, 5.08], {directiveKind: "diffPair", diffPair: "CLK", polarity: 1});
  const dPoly = SO.make("directive", [0, 0], {directiveKind: "netClass", netClass: "DDR"});
  const schBlk = schDoc("s-blk", "BlanketTest", [
    {id: "blk-poly", kind: "blanket", points: [[0, 0], [30.48, 0], [30.48, 20.32], [0, 20.32]], text: "DDR"},
    wire("w-cp", [5.08, 5.08], [20.32, 5.08]), nl("nl-cp", 5.08, 5.08, "CLK_P"),
    wire("w-cn", [5.08, 10.16], [20.32, 10.16]), nl("nl-cn", 5.08, 10.16, "CLK_N"),
    dWire, dPoly
  ]);
  const recs = SIG.directives({documents: [schBlk], library: []}).records;
  const wRecs = recs.filter(r => r.item === dWire.id), pRecs = recs.filter(r => r.item === dPoly.id);
  assert.deepEqual([wRecs.map(r => r.net), wRecs[0].targetKind], [["CLK_P"], "net"]);
  assert.deepEqual([pRecs.map(r => r.net).sort(), pRecs[0].targetKind], [["CLK_N", "CLK_P"], "blanket"]);

  // 3b. Colliding pcbRule name disambiguates & stays idempotent.
  const pcbCol = pcbDoc("b-col", "ColBoard");
  const projCol = projOf("Collide", [schDoc("s-col", "Col", [
    wire("w-c", [0, 0], [10.16, 0]), nl("nl-c", 0, 0, "SIG_C"),
    SO.make("directive", [5.08, 0], {directiveKind: "rule", rules: [{type: "width", name: "UserWidth", min: 0.35, preferred: 0.5, max: 1.0}]})
  ]), pcbCol]);
  PR.edit(projCol, book => {
    book.list.push({id: A.id(), type: "width", name: "UserWidth", comment: "", enabled: true, priority: 1, where: "layout", scope: WaffleDesignQueryRecord.selector("all"), min: 0.15, preferred: 0.2, max: 10});
  });
  const pCol1 = ECO.plan(projCol), rc1 = pCol1.changes.filter(c => c.action === "pcbRule");
  assert.deepEqual([rc1.length, rc1[0].object], [1, "UserWidth 2"]);
  assert.equal(ECO.execute(projCol, pCol1).failed, 0);
  assert.equal(ECO.plan(projCol).changes.filter(c => c.action === "pcbRule").length, 0);

  // With two boards, a directive rule is each board's from its own update: a rule both share stays the other's.
  const second = pcbDoc("b-col-2", "Second"); projCol.documents.push(second);
  const two = () => [pcbCol, second].map(d => PR.forBoard(projCol, d).list.filter(r => r.type === "width").map(r => [r.name, r.min, r.priority]));
  const before = two();
  assert.equal(before[1].length, before[0].length, "the second board reads the first one's rules");
  projCol.documents[0].items.find(i => i.directiveKind === "rule").rules[0].min = 0.45;
  const planOne = ECO.plan(projCol, {board: pcbCol.id}), planTwo = () => ECO.plan(projCol, {board: second.id});
  assert.equal(ECO.execute(projCol, planOne).failed, 0);
  assert.deepEqual(two(), [before[0].map(r => r[0] === "UserWidth 2" ? [r[0], 0.45, r[2]] : r), before[1]], "one board's update leaves the other's rules");
  assert.equal(ECO.execute(projCol, planTwo()).failed, 0);
  assert.deepEqual(two()[1], two()[0]);
  for (const d of [pcbCol, second]) assert.equal(ECO.plan(projCol, {board: d.id}).changes.filter(c => c.action === "pcbRule").length, 0);

  // 3c. Oversized multi-net directive reports clean issue instead of throwing.
  const manyItems = [
    SO.make("blanket", [0, 0], {w: 500, h: 500}),
    ...Array.from({length: 90}, (_, k) => nl("nl-big-" + k, 5 + (k % 20) * 5, 5 + Math.floor(k / 20) * 5, "LONG_SIGNAL_NAME_NUMBER_" + String(k).padStart(3, "0"))),
    SO.make("directive", [0, 0], {directiveKind: "rule", rules: [{type: "width", min: 0.25}]})
  ];
  const pBig = ECO.plan(projOf("Big", [schDoc("s-big", "BigBlanket", manyItems), pcbCol]));
  assert.ok(pBig.issues.some(i => /query length limit|Net Class/i.test(i)));

  // 3d. Blanket covering bus label + crossing bus polyline expands bus members.
  const schBusBlk = schDoc("s-bblk", "BusBlanket", [
    SO.make("blanket", [0, 0], {w: 30.48, h: 20.32, text: "BUS_ZONE"}),
    nl("nl-bl", 5.08, 5.08, "A[0..1]"),
    SO.make("bus", [0, 0], {points: [[-10.16, 12.7], [40.64, 12.7]]}), nl("nl-bus-out", -10.16, 12.7, "D[0..2]"),
    SO.make("directive", [0, 10.16], {directiveKind: "netClass", netClass: "BusGroup"})
  ]);
  assert.deepEqual([...SO.blanketNets(schBusBlk, new Map(), schBusBlk.items[0]).nets].sort(), ["A0", "A1", "D0", "D1", "D2"]);
  assert.deepEqual(SIG.directives({documents: [schBusBlk], library: []}).records.map(r => r.net).sort(), ["A0", "A1", "D0", "D1", "D2"]);

  // 3e. parameterSet with BOTH netClass and diffPair prefers diffpair scope for diffPairsRouting.
  const schCombo = schDoc("s-combo", "Combo", [
    wire("w-cp", [0, 0], [10.16, 0]), nl("nl-cp", 0, 0, "USB_P"),
    wire("w-cn", [0, 5.08], [10.16, 5.08]), nl("nl-cn", 0, 5.08, "USB_N"),
    SO.make("directive", [5.08, 0], {
      directiveKind: "parameterSet", netClass: "USB_Class", diffPair: "USB_COMBO", polarity: 1,
      rules: [
        {type: "diffPairsRouting", name: "USB_ComboDiff", widthMin: 0.12, widthPreferred: 0.15, widthMax: 0.2, gapMin: 0.12, gapPreferred: 0.15, gapMax: 0.2},
        {type: "clearance", name: "USB_ComboClr", gap: 0.25}
      ]
    }),
    SO.make("directive", [5.08, 5.08], {directiveKind: "parameterSet", netClass: "USB_Class", diffPair: "USB_COMBO", polarity: -1})
  ]);
  const pCombo = ECO.plan(projOf("Combo", [schCombo, pcbDoc("b-combo", "ComboBoard")]));
  assert.match(pCombo.changes.find(c => c.action === "pcbRule" && c.object === "USB_ComboDiff").rule.scope.source, /in pair "USB_COMBO"/);
  assert.match(pCombo.changes.find(c => c.action === "pcbRule" && c.object === "USB_ComboClr").rule.scope.source, /in (?:net)?class "USB_Class"/);

  // A directive on a net that is not on the board waits for an update that adds the net, and only such an update says so.
  const live = schDoc("s-wait", "Wait", [{id: "p-w", kind: "part", def: rDef.id, ref: "R1", value: "10k", x: 0, y: 0, angle: 0},
    wire("w-w", [-5.08, 0], [-10.16, 0]), nl("nl-w", -10.16, 0, "WAIT", {netClass: "Slow"}), nl("nl-free", 0, 20.32, "FREE", {netClass: "Slow"})]);
  const waits = board => ECO.plan(projOf("Wait", [live, board], [rDef])).issues.filter(i => /applies once/.test(i)).map(i => /on (\S+) applies/.exec(i)[1]);
  assert.deepEqual(waits(pcbDoc("b-wait", "Board")), ["WAIT"]);
  assert.deepEqual(waits(pcbDoc("b-wait", "Board", [{id: "bp-w", kind: "part", def: rDef.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, pinNets: {"1": "WAIT"}}])), []);

  // 3f. Case-insensitive PCB.diffPair update replaces "usb_combo" -> "USB_COMBO" without duplicates.
  const projCi = projOf("DiffCase", [schCombo, pcbDoc("b-ci", "Board")]);
  SIG.applyClasses(projCi, projCi.documents[1], {diffPairs: [{name: "usb_combo", positive: "OLD_P", negative: "OLD_N"}]});
  assert.equal(ECO.execute(projCi, ECO.plan(projCi)).failed, 0);
  assert.deepEqual(SIG.model(projCi, projCi.documents[1]).diffPairs().map(p => [p.name, p.positive]), [["USB_COMBO", "USB_P"]]);
}

console.log("PASS directives-eco: validation, Format 2 round-trip, wire/pin/netlabel/bus/blanket resolution, ECO add/update/remove/idempotency, DRC enforcement, Altium export");
