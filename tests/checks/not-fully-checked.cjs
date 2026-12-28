"use strict";
// A design rule check that could not look at everything is not passed: for an agent (run_drc, run_checks), the release
// check, the DRC report and the DRC output job. The board's one rule about bodies has a component whose 3D model is missing.
// Run: node tests/checks/not-fully-checked.cjs
const assert = require("node:assert/strict");
const H = require("../pcb/support/copper-truth/host.cjs"), P = require("../support/app-source-paths.cjs");
P.need("WaffleCollision3D", "WaffleMCAD", "WaffleMCADStep");
for (const name of ["output-jobs", "release", "drc-findings", "checks", "drc-view"]) require(P.appFile(name + ".js"));
globalThis.WaffleLazy = undefined; // as headless: no page loads a module or an enclosure in between
const R = WaffleRules, all = () => WaffleDesignQueryRecord.selector("all");
function project({model, enclosure} = {}) {
  const doc = Waffle.sheet("pcb", "Board"), shape = {kind: "path", layer: "Mechanical 13", closed: true, points: [[-1, -1], [1, -1], [1, 1], [-1, 1]]};
  doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  doc.items.push({id: "p1", kind: "part", def: "d", ref: "U1", value: "", x: 10, y: 10, angle: 0, layer: "Top"});
  if (enclosure) doc.mcad = {version: 1, enclosure: {name: "case.step", digest: "0", bytes: 3e6, offset: [0, 0, 0], rz: 0, gap: 1}};
  const p = Object.assign(Waffle.project("Test"), {documents: [doc], library: [{id: "d", name: "d", prefix: "U",
    footprint: {name: "d", pads: [], shapes: [shape], height: 1, ...(model && {model3d: {name: "lost.step", offset: [0, 0, 0], rotation: [0, 0, 0]}})}}]});
  const set = R.create();
  set.list = enclosure ? [] : [{id: "cc", type: "componentClearance", name: "Bodies", comment: "", enabled: true, priority: 1, scope: all(), scope2: all(), gap: 0.25, vertical: 0.25, mode: "bodies", fold: "both", board: true}];
  R.store(doc, p, set);
  return p;
}
const cases = {
  "nothing left out": [project(), null],
  "a missing 3D model": [project({model: true}), /U1 \(3D model missing or not readable\)/],
  "a missing enclosure": [project({enclosure: true}), /"case\.step" is referenced but not loaded/],
};
for (const [name, [p, why]] of Object.entries(cases)) {
  const drc = H.mcp(p, "drc", {}).result, checks = H.mcp(p, "check", {checks: ["layout.componentClearance"]}).result;
  assert.equal(drc.total, 0, name);
  assert.deepEqual([drc.passed, drc.complete], why ? [false, false] : [true, undefined], name);
  assert.deepEqual([checks.passed, checks.complete, checks.items.length], why ? [false, false, 0] : [true, undefined, 0], name + ", run_checks");
  if (why) for (const text of [drc.unassessed[0].text, checks.diagnostics[0].message]) assert.match(text, why, name);
  // A filter for other rules asks nothing of the bodies.
  assert.equal(H.mcp(p, "drc", {rules: ["width"]}).result.passed, true, name + ", another rule");

  const gate = WaffleRelease.preflight(p, {name: "Job", outputs: [{id: "drc", kind: "drc", options: {}}]}, {}).checks.find(c => c.id === "drc");
  assert.equal(gate.status, why ? "warn" : "pass", name + ", release");
  const result = WaffleDRC.batch(p.documents[0], new Map(p.library.map(d => [d.id, d])), R.stored(p.documents[0], p), {project: p, checkMode: "all"});
  const told = /Not everything was checked/.test(WaffleDRC.report(result, {board: "Board"}));
  assert.equal(told, !!why, name + ", report");
  for (const format of ["html", "json"]) {
    const out = WaffleOutputJobs.run(p, {name: "Job", gates: {erc: false, bom: false, git: false}, outputs: [{id: "drc", kind: "drc", enabled: true, options: {format}}]}, {date: new Date(0)});
    const {data} = out.files.find(f => /DRC\./.test(f.name)), text = typeof data === "string" ? data : new TextDecoder().decode(data);
    assert.equal(/Not everything was checked|"complete": false/.test(text), !!why, name + ", " + format + " output");
  }
  if (why) assert.match(gate.summary, why); else assert.equal(gate.summary, "No violations on Board.");
}
// Copper of a shape no check can measure leaves the spacing checks open, and only those. The DRC messages say so.
const V = WaffleDRCView, board = () => {
  const p = project(), doc = p.documents[0], set = R.stored(doc, p);
  doc.items.push({id: "x", kind: "graphic", layer: "Top", net: "A", points: [[1, 1], [5, 5]], width: 0}, {id: "t", kind: "track", layer: "Top", net: "B", points: [[1, 15], [5, 15]], width: 0.2});
  set.list.push(...R.create().list.filter(r => r.type === "clearance" || r.type === "width"));
  R.store(doc, p, set);
  return p;
};
{
  const p = board(), of = rules => { const r = H.mcp(p, "drc", rules ? {rules} : {}).result; return [r.total, r.passed, (r.unassessed || []).map(u => u.type)]; };
  assert.deepEqual([["componentClearance"], ["width"], ["clearance"], undefined].map(of), [[0, true, []], [0, true, []], [0, false, ["clearance"]], [0, false, ["clearance"]]]);
  const doc = p.documents[0], result = WaffleDRC.batch(doc, new Map(p.library.map(d => [d.id, d])), R.stored(doc, p), {project: p, checkMode: "all"});
  const rows = V.toMessages(result, {doc, expanded: true}).filter(m => m.source === "Rule summary").map(m => m.text);
  assert.deepEqual([rows.filter(t => /: not checked in full$/.test(t)).length, rows.filter(t => /: passed$/.test(t)).length, rows.some(t => /^2 rules passed/.test(t))], [1, 2, true], rows.join("\n"));
}
// What was left out names its lengths in the project's unit where a person reads it, and in mm in files and for an agent.
{
  const p = project(), doc = p.documents[0], defs = new Map(p.library.map(d => [d.id, d]));
  p.units = "mil";
  doc.items.push({id: "k", kind: "graphic", layer: "Top", keepout: true, points: [[0, 0], [20, 0], [20, 20], [0, 20]], fill: true, closed: true, width: 0, mcadKind: "component", keepoutRestrictions: 0, mcadZ: [0, 2.54]});
  const gate = WaffleRelease.preflight(p, {name: "Job", outputs: [{id: "drc", kind: "drc", options: {}}]}, {}).checks.find(c => c.id === "drc");
  assert.match(gate.summary, /a component keep-out up to 2\.54 mm that/);
  assert.match(Waffle.units.told(gate, "summary", p.units), /a component keep-out up to 100 mil that/);
  const agent = H.mcp(p, "check", {checks: ["layout.componentArea"]}).result.diagnostics;
  assert.match(agent[0].message, /up to 2\.54 mm that/); assert.ok(!("said" in agent[0]));
  // drc-findings preserves non-enumerable `said` for UI unit formatting while keeping JSON/MCP clean.
  const localChecks = WaffleChecks.headless("check", {checks: ["layout.componentArea"]}, {project: () => p, drcOf: (d, opts) => R.drc(d, defs, R.stored(d, p), {...opts, project: p})});
  assert.match(Waffle.units.told(localChecks.diagnostics[0], "message", "mil"), /up to 100 mil that/, "unassessed diagnostic formats in mil");
  assert.ok(!("said" in JSON.parse(JSON.stringify(localChecks.diagnostics[0]))), "JSON serialization omits non-enumerable said");
  const jsonJob = WaffleOutputJobs.run(p, {name: "Job", gates: {erc: false, bom: false, git: false}, outputs: [{id: "drc", kind: "drc", enabled: true, options: {format: "json"}}]}, {date: new Date(0)});
  const jsonFile = jsonJob.files.find(f => /DRC\.json$/.test(f.name)).data;
  const jsonRep = JSON.parse(typeof jsonFile === "string" ? jsonFile : new TextDecoder().decode(jsonFile));
  assert.equal(jsonRep.complete, false);
  assert.ok(Array.isArray(jsonRep.unassessed) && jsonRep.unassessed.length > 0 && !("said" in jsonRep.unassessed[0]), "JSON DRC report exports unassessed without said");
  const left = R.drc(doc, defs, R.stored(doc, p), {project: p}).unassessed[0];
  assert.match(Waffle.units.told(left, "text", "mil"), /up to 100 mil that/);
  // Component keep-outs and rooms must report unassessed (not silently pass) when their helper module is absent.
  const savedC3 = globalThis.WaffleCollision3D, savedRooms = globalThis.WaffleRooms;
  try {
    delete globalThis.WaffleCollision3D;
    const noC3 = R.drc(doc, defs, R.create(), {project: p, checkMode: "all"});
    assert.equal(R.fullyChecked(noC3), false, "unloaded WaffleCollision3D must not pass componentArea");
    assert.ok(noC3.unassessed.some(u => u.type === "componentArea"), "componentArea recorded in unassessed");
    delete globalThis.WaffleRooms;
    doc.rooms = [{id: "rm1", name: "R", points: [[0, 0], [10, 0], [10, 10], [0, 10]]}];
    const noRooms = R.drc(doc, defs, R.create(), {project: p, checkMode: "all"});
    assert.equal(R.fullyChecked(noRooms), false, "unloaded WaffleRooms must not pass roomDefinition");
    assert.ok(noRooms.unassessed.some(u => u.type === "roomDefinition"), "roomDefinition recorded in unassessed");
  } finally {
    globalThis.WaffleCollision3D = savedC3;
    globalThis.WaffleRooms = savedRooms;
    delete doc.rooms;
  }
}
console.log("PASS not-fully-checked: run_drc, run_checks, release check, report, output job and messages");
