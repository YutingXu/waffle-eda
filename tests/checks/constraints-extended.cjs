"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "parts", "stackup", "impedance", "altium-rules", "net-intent", "net-intent-index", "signals",
  "design-query-record", "calculation-intent", "calculation-core", "note-fields",
  "query-fields", "design-query-parser", "design-query-geometry", "design-query-context",
  "design-query-index", "design-query", "query-exchange",
  "rules", "project-rules", "length-tuning", "dfa", "creepage", "constraints"
]) {
  require(appFile(m + ".js"));
}

const R = globalThis.WaffleRules;
const C = globalThis.WaffleConstraints;

const doc = {
  id: "pcb-1", kind: "pcb", name: "MainBoard", grid: 1,
  outline: [[0, 0], [100, 0], [100, 80], [0, 80]],
  items: [
    {id: "t1", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[0, 0], [20, 0]]},
    {id: "t2", kind: "track", net: "DATA", layer: "Top", width: 0.2, points: [[0, 5], [20, 5]]},
    {id: "t3", kind: "track", net: "USB_P", layer: "Top", width: 0.15, points: [[0, 10], [20, 10]]},
    {id: "t4", kind: "track", net: "USB_N", layer: "Top", width: 0.15, points: [[0, 10.3], [20, 10.3]]},
    {id: "v1", kind: "via", net: "CLK", layer: "Multi", x: 10, y: 0, diameter: 0.6, drill: 0.3}
  ]
};
const project = {
  format: "atrium", version: "1.4", units: "mm",
  documents: [doc], library: []
};
const defs = new Map();
const baseSet = R.create();
baseSet.netClasses = {HS: ["CLK", "DATA"]};
baseSet.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
R.store(doc, project, baseSet);

// 1. All 5 new sheets exist in TABS and COLUMNS and compute rows + metrics + edits
{
  const newTabs = ["mask", "plane", "manufacturing", "returnPath", "creepage"];
  for (const tab of newTabs) {
    assert.ok(C.TABS.some(([k]) => k === tab), "tab listed: " + tab);
    assert.ok(Array.isArray(C.COLUMNS[tab]) && C.COLUMNS[tab].length >= 5, "columns defined for: " + tab);
  }
  const M = C.model(project, doc, defs);
  for (const tab of newTabs) {
    const rows = M.rows(tab);
    assert.ok(rows.length >= 2, tab + " has scope rows (All + classes + nets)");
    const m = M.metrics(tab, rows[0]);
    assert.ok(m && m.cells, tab + " computes metrics");
  }

  // Edit cells across all 5 new sheets in one cloned rules set
  const set = JSON.parse(JSON.stringify(M.set));
  const maskAll = M.rows("mask")[0];
  C.setCell(set, "mask", maskAll, "solderMaskExp", 0.08, M);
  C.setCell(set, "mask", maskAll, "maskSliver", 0.12, M);
  C.setCell(set, "plane", M.rows("plane")[0], "connectStyle", "direct", M);
  C.setCell(set, "manufacturing", M.rows("manufacturing")[0], "viaCountMax", 4, M);
  C.setCell(set, "manufacturing", M.rows("manufacturing")[0], "sameNetGap", 0.18, M);
  C.setCell(set, "returnPath", M.rows("returnPath")[0], "stitchDist", 1.5, M);
  C.setCell(set, "creepage", M.rows("creepage")[0], "standard", "iec60664", M);

  R.validate(R.normalize(JSON.parse(JSON.stringify(set))));
  R.store(doc, project, set);
  const M2 = C.model(project, doc, defs);
  assert.equal(M2.metrics("mask", M2.rows("mask")[0]).cells.solderMaskExp, 0.08);
  assert.equal(M2.metrics("mask", M2.rows("mask")[0]).cells.maskSliver, 0.12);
  assert.equal(M2.metrics("plane", M2.rows("plane")[0]).cells.connectStyle, "direct");
  assert.equal(M2.metrics("manufacturing", M2.rows("manufacturing")[0]).cells.viaCountMax, 4);
  assert.equal(M2.metrics("manufacturing", M2.rows("manufacturing")[0]).cells.sameNetGap, 0.18);
  assert.equal(M2.metrics("returnPath", M2.rows("returnPath")[0]).cells.stitchDist, 1.5);
  assert.equal(M2.metrics("creepage", M2.rows("creepage")[0]).cells.standard, "iec60664");
}

// 2. Per-net, per-pair, and same-net spacing rows
{
  const M = C.model(project, doc, defs);
  const set = JSON.parse(JSON.stringify(M.set));
  C.setSpacingRow(set, {kind: "net", value: "CLK"}, {kind: "net", value: "DATA"}, 0.35);
  C.setSpacingRow(set, {kind: "diffpair", value: "USB"}, {kind: "all"}, 0.4);
  C.setSpacingRow(set, {kind: "net", value: "CLK"}, {kind: "net", value: "CLK"}, 0.12, {type: "sameNetClearance"});
  R.validate(R.normalize(JSON.parse(JSON.stringify(set))));
  R.store(doc, project, set);

  const M2 = C.model(project, doc, defs);
  const sp = M2.spacing();
  assert.ok(sp.rows.some(r => r.type === "clearance" && r.scope1.value === "CLK" && r.scope2.value === "DATA" && r.gap === 0.35));
  assert.ok(sp.rows.some(r => r.type === "clearance" && r.scope1.kind === "diffpair" && r.scope1.value === "USB" && r.gap === 0.4));
  const snRow = sp.rows.find(r => r.type === "sameNetClearance" && r.scope1.value === "CLK");
  assert.ok(snRow && snRow.gap === 0.12);
  // Manufacturing tab reflects the Net:CLK / Net:CLK same-net clearance rule (net2 === sample.net)
  const mfgClk = M2.rows("manufacturing").find(r => r.scope?.kind === "net" && r.scope.value === "CLK");
  assert.equal(M2.metrics("manufacturing", mfgClk).cells.sameNetGap, 0.12, "Manufacturing sameNetGap sees per-net sameNetClearance rule");

  // CSV export on spacing includes per-net/per-pair rows
  const spCsv = C.csv(M2, "spacing");
  assert.ok(spCsv.includes("Rule,Kind,Scope 1,Scope 2,Gap (mm)") && spCsv.includes("Net: CLK") && spCsv.includes("Same-net"), "spacing CSV includes per-net rows");

  // Remove a spacing row
  const set2 = JSON.parse(JSON.stringify(M2.set));
  C.deleteSpacingRow(set2, snRow.id);
  R.store(doc, project, set2);
  assert.ok(!C.model(project, doc, defs).spacing().rows.some(r => r.id === snRow.id));
}

// 3. Multi-cell batch edit (setCells) + rectangular range copy & paste (TSV) + 1x1 broadcast paste
{
  const M = C.model(project, doc, defs);
  const rows = M.rows("nets");
  const cols = C.COLUMNS.nets.filter(c => !c.hidden);
  const wMinIdx = cols.findIndex(c => c.key === "widthMin");
  const wMaxIdx = cols.findIndex(c => c.key === "widthMax");

  // Multi-cell batch edit across 2 rows x 2 columns in one set mutation
  const set = JSON.parse(JSON.stringify(M.set));
  const batch = C.setCells(set, "nets", [
    {row: rows[0], key: "widthMin", value: 0.22},
    {row: rows[0], key: "widthMax", value: 0.55},
    {row: rows[1], key: "widthMin", value: 0.25},
    {row: rows[1], key: "widthMax", value: 0.60}
  ], M);
  assert.equal(batch.count, 4);
  R.store(doc, project, set);

  // Copy 2x2 rectangular range as TSV
  const M2 = C.model(project, doc, defs);
  const tsv = C.copyRange(M2, "nets", M2.rows("nets"), cols, {r0: 0, c0: wMinIdx, r1: 1, c1: wMaxIdx}, "mm");
  assert.equal(tsv, "0.22\t0.55\n0.25\t0.6");

  // Paste that 2x2 block onto rows 2..3 in one batch
  const set2 = JSON.parse(JSON.stringify(M2.set));
  const pasted = C.pasteRange(set2, M2, "nets", M2.rows("nets"), cols, {r: 2, c: wMinIdx}, tsv, "mm");
  assert.equal(pasted.count, 4);
  R.store(doc, project, set2);

  const M3 = C.model(project, doc, defs);
  assert.equal(M3.metrics("nets", M3.rows("nets")[2]).cells.widthMin, 0.22);
  assert.equal(M3.metrics("nets", M3.rows("nets")[2]).cells.widthMax, 0.55);
  assert.equal(M3.metrics("nets", M3.rows("nets")[3]).cells.widthMin, 0.25);
  assert.equal(M3.metrics("nets", M3.rows("nets")[3]).cells.widthMax, 0.60);

  // 1x1 broadcast paste into a 4x1 selection
  const set3 = JSON.parse(JSON.stringify(M3.set));
  const bcast = C.pasteRange(set3, M3, "nets", M3.rows("nets"), cols, {r: 0, c: wMinIdx}, "0.18", "mm", {r0: 0, c0: wMinIdx, r1: 3, c1: wMinIdx});
  assert.equal(bcast.count, 4);
  R.store(doc, project, set3);
  const M4 = C.model(project, doc, defs);
  for (let i = 0; i < 4; i++) assert.equal(M4.metrics("nets", M4.rows("nets")[i]).cells.widthMin, 0.18);
}

// 4. Verify WaffleProjectRules.touched(project) declares rules + signals + board metadata
{
  const touched = globalThis.WaffleProjectRules.touched(project);
  assert.ok(Array.isArray(touched) && touched.length >= 2);
  assert.deepEqual(touched[0], {fields: ["rules", "signals"]});
  assert.equal(touched[1].doc, doc);
}

// 5. Atomic setCells (invalid edit leaves set untouched) + no spurious rule when clearing unset optional cell + Creepage voltage
{
  const M = C.model(project, doc, defs);
  const rows = M.rows("nets");
  const set = JSON.parse(JSON.stringify(M.set));
  const before = JSON.stringify(set);
  // First edit is valid, second edit makes widthMin > widthMax (fails rule validation)
  assert.throws(() => C.setCells(set, "nets", [
    {row: rows[0], key: "widthMin", value: 0.5},
    {row: rows[0], key: "widthMax", value: 0.1}
  ], M), "atomic setCells rejects invalid batch");
  assert.equal(JSON.stringify(set), before, "set is unchanged after failed atomic batch");

  // Clearing an already-unset optional field (tentTop on mask net row) does not create a spurious rule
  const maskNetRow = M.rows("mask").find(r => r.scope?.kind === "net");
  const ruleCountBefore = set.list.length;
  const msg = C.setCell(set, "mask", maskNetRow, "tentTop", null, M);
  assert.ok(msg.includes("already unset"), "reports already unset: " + msg);
  assert.equal(set.list.length, ruleCountBefore, "no spurious rule created when clearing unset optional field");

  // Creepage voltage column reads WaffleCreepage.voltages().of(net)
  const vDoc = structuredClone(doc);
  vDoc.items.push(
    {id: "tv1", kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[0, 20], [10, 20]]},
    {id: "tv2", kind: "track", net: "VCC_24V", layer: "Top", width: 0.2, points: [[0, 25], [10, 25]]}
  );
  const vProj = {format: "atrium", version: 1, name: "V", documents: [vDoc], library: []};
  const VM = C.model(vProj, vDoc, defs);
  const gndRow = VM.rows("creepage").find(r => r.scope?.kind === "net" && r.scope.value === "GND");
  const v24Row = VM.rows("creepage").find(r => r.scope?.kind === "net" && r.scope.value === "VCC_24V");
  assert.equal(VM.metrics("creepage", gndRow).cells.voltage, "0 V (GND)");
  assert.equal(VM.metrics("creepage", v24Row).cells.voltage, "24 V");
  assert.equal(VM.metrics("creepage", gndRow).status, "none", "configured rule sheets do not fake green Pass status");
}

console.log("PASS constraint manager extended (5 new sheets, per-net/per-pair spacing rows, multi-cell edit, TSV copy/paste, declared-edit touched)");
