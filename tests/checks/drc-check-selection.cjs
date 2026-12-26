"use strict";
// Per-rule-type Online and Batch DRC check selection (doc.ruleCheckSelection):
// native online/batch toggling, roomDefinition fix, batch note behavior,
// routing/pours query & Release pre-flight immunity, Format 2 round-trip, and
// import-rules pending() independence.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "parts", "nav-common", "spatial", "connectivity", "stackup",
  "altium-rules", "rooms", "component-classes", "query", "net-intent",
  "signals", "rules", "drc", "drc-fixes", "drc-online", "drc-view",
  "altium-rule-conversion", "import-rules", "release"
]) {
  require(appFile(m + ".js"));
}
require("../support/drc-geometry.cjs");
const {nativeRoundTrip} = require("../support/native-cad.cjs");

const A = Waffle, R = WaffleRules, I = WaffleImportRules;

// 1. Shared NET_WIDE / BATCH_ONLY single source of truth.
assert.ok(R.NET_WIDE instanceof Set, "WaffleRules exports NET_WIDE Set");
assert.ok(R.BATCH_ONLY instanceof Set, "WaffleRules exports BATCH_ONLY Set");
assert.strictEqual(WaffleDRCOnline.NET_WIDE, R.NET_WIDE, "drc-online shares WaffleRules.NET_WIDE");
for (const t of ["unrouted", "modifiedPolygon", "length", "matchedLengths", "delay", "matchedDelays"]) {
  assert.ok(R.NET_WIDE.has(t), t + " in NET_WIDE");
  assert.ok(R.BATCH_ONLY.has(t), t + " in BATCH_ONLY");
}
for (const t of ["routingTopology", "roomDefinition"]) {
  assert.ok(!R.NET_WIDE.has(t), t + " not in NET_WIDE");
  assert.ok(R.BATCH_ONLY.has(t), t + " in BATCH_ONLY");
}

// Helper: native board with width violation (0.10 < 0.15 mm), clearance violation (0.10 < 0.20 mm),
// and a room violation (part R1 outside room "Power").
function makeFixture() {
  const project = A.project("Native check selection");
  const footprint = {
    id: "fp-res",
    name: "R0603",
    footprint: {
      pads: [{number: "1", x: -0.5, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top", drill: 0}],
      shapes: []
    }
  };
  project.library = [footprint];
  const board = A.sheet("pcb", "Main");
  board.outline = [[-5, -5], [25, -5], [25, 25], [-5, 25]];
  board.rooms = [{id: "room-1", name: "Power", points: [[0, 0], [5, 0], [5, 5], [0, 5]], members: ["r1"]}];
  board.items = [
    {id: "t1", kind: "track", layer: "Top", net: "A", width: 0.10, points: [[1, 1], [4, 1]]},
    {id: "t2", kind: "track", layer: "Top", net: "B", width: 0.20, points: [[1, 1.25], [4, 1.25]]},
    {id: "r1", kind: "part", ref: "R1", value: "10k", def: footprint.id, x: 15, y: 15, layer: "Top", pinNets: {"1": "C"}}
  ];
  project.documents = [board];
  A.validate(project);
  return {project, board, defs: new Map([[footprint.id, footprint]])};
}

// 2. Online vs Batch toggling for native rules, roomDefinition, and batch note accuracy.
{
  const {project, board, defs} = makeFixture();
  const rules = R.stored(board, project);
  const byType = res => [...new Set(res.violations.map(v => v.type))].sort();

  // Baseline: all enabled — batch reports clearance, roomDefinition, width; no batch check selection note.
  const baseBatch = R.drc(board, defs, rules, {project});
  assert.deepEqual(byType(baseBatch), ["clearance", "roomDefinition", "width"]);
  assert.ok(!baseBatch.notes.some(n => /check selection/i.test(n)), "no selection note when unset");

  // Disable Width online only: online clears width, batch still reports width + roomDefinition, and NO batch note.
  board.ruleCheckSelection = {batch: [], online: ["width"]};
  A.validate(project);
  const online1 = WaffleDRCView.online();
  const onlineRes1 = online1.update(board, defs, rules, {project});
  assert.deepEqual(byType(onlineRes1), ["clearance"], "online skips excluded width");
  const batch1 = R.drc(board, defs, rules, {project});
  assert.deepEqual(byType(batch1), ["clearance", "roomDefinition", "width"], "batch still checks width and roomDefinition");
  assert.ok(!batch1.notes.some(n => /check selection/i.test(n)), "empty batch exclusion emits no note");

  // Disable Width batch only: batch skips width, keeps roomDefinition, emits neutral note; online still reports width.
  board.ruleCheckSelection = {batch: ["width"], online: []};
  A.validate(project);
  const batch2 = R.drc(board, defs, rules, {project});
  assert.deepEqual(byType(batch2), ["clearance", "roomDefinition"], "roomDefinition stays active when another rule is excluded");
  assert.ok(batch2.notes.some(n => n.includes("batch check selection") && !n.includes("Altium")),
    "neutral batch check selection note: " + JSON.stringify(batch2.notes));
  const online2 = WaffleDRCView.online();
  assert.deepEqual(byType(online2.update(board, defs, rules, {project})), ["clearance", "width"],
    "online still reports width when only batch is excluded");

  // Disable roomDefinition in batch: roomDefinition is suppressed in batch, still runs in checkMode:"all".
  board.ruleCheckSelection = {batch: ["roomDefinition"], online: []};
  A.validate(project);
  const batch3 = R.drc(board, defs, rules, {project});
  assert.deepEqual(byType(batch3), ["clearance", "width"], "roomDefinition suppressed when excluded from batch");
  const all3 = R.drc(board, defs, rules, {project, checkMode: "all"});
  assert.deepEqual(byType(all3), ["clearance", "roomDefinition", "width"], "checkMode:all runs roomDefinition even when excluded");

  // 3. WaffleRules.query (routing/pours) and reportInput (Release gate) stay unaffected.
  board.ruleCheckSelection = {batch: ["clearance", "width", "roomDefinition"], online: ["clearance", "width"]};
  A.validate(project);
  assert.equal(R.query(board, "width", {net: "A", layer: "Top"}, {project}).min, 0.15);
  assert.equal(R.query(board, "clearance", {net: "A", net2: "B", layer: "Top"}, {project}).gap, 0.20);
  const rep = R.reportInput(board, {project});
  assert.deepEqual(byType(rep.result), ["clearance", "roomDefinition", "width"],
    "reportInput (Release pre-flight) ignores ruleCheckSelection");

  // 4. Format 2 round-trip preserves ruleCheckSelection, and deleting it round-trips clean.
  const rt = nativeRoundTrip(project);
  assert.deepEqual(rt.documents[0].ruleCheckSelection, {batch: ["clearance", "width", "roomDefinition"], online: ["clearance", "width"]});
  delete board.ruleCheckSelection;
  const rtClean = nativeRoundTrip(project);
  assert.equal(rtClean.documents[0].ruleCheckSelection, undefined, "deleted ruleCheckSelection stays absent after round-trip");
}

// The online engine follows a kind that is off while the board has only Waffle's default rule of it: on with the first
// other rule and off again, its findings with it, when that rule goes.
{
  const {project, board, defs} = makeFixture(), engine = WaffleDRCView.online();
  WaffleSignals.attach(project);
  board.ruleCheckSelection = {batch: ["widthDefaults"], online: ["widthDefaults"]};
  const edit = change => { const set = R.migrate(R.stored(board, project)); change(set); R.store(board, project, set); };
  const found = () => engine.update(board, defs, R.stored(board, project), {project}).violations.filter(v => v.type === "width").length;
  edit(() => {});
  assert.equal(found(), 0);
  edit(set => R.placeRule(set.list, R.make("width", "Own", {min: 0.15}), 1));
  assert.equal(found(), 1);
  edit(set => { set.list = set.list.filter(r => r.name !== "Own"); });
  assert.equal(found(), 0);
}

// 5. import-rules.js pending() is not falsely cleared by native ruleCheckSelection edits.
{
  const project = A.project("Unadopted Altium");
  const board = A.sheet("pcb", "Imported");
  board.sourceRules = [
    "RULEKIND=Width|NAME=Width_Altium|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINLIMIT=0.25mm|MAXLIMIT=0.50mm"
  ];
  project.documents = [board];
  assert.equal(I.pending(project).length, 1, "unadopted board is pending");

  board.ruleCheckSelection = {batch: [], online: ["width"]};
  A.validate(project);
  assert.equal(I.pending(project).length, 1, "manual ruleCheckSelection does not mark Altium rules as converted");

  I.apply(board, project);
  assert.equal(I.pending(project).length, 0, "adopting Altium rules clears pending()");
}

console.log("PASS drc-check-selection: online/batch modes, roomDefinition, neutral notes, query/release immunity, Format 2 round-trip, import-rules pending");
