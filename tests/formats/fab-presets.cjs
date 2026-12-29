"use strict";
// Fab Capability Presets (app/packages/fab-outputs/fab-presets.js, app/packages/fab-outputs/presets/jlcpcb.json): the data and its sources,
// preset application as one idempotent change, the preview diff, adopting updated data, the JLCPCB
// BOM / CPL goldens against JLCPCB's documented format, the vendor bundle, MCP operations, and the
// controlled-impedance widths of the stack-ups against JLCPCB calculator results.
// Run: scripts/test-jsc.sh fab-presets   (or node tests/formats/fab-presets.cjs)
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "altium-rules", "query", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "stackup",
  "board-shape", "rigid-flex", "viastack", "zip", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom", "step-export", "kicad-export", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers",
  "output-jobs", "impedance", "field-solver", "dfm"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const FP = WaffleFabPresets, ST = WaffleStackup, I = WaffleImpedance, J = WaffleOutputJobs, MIL = .0254;
const APP = path.join(__dirname, "../../app"), GOLD = path.join(__dirname, "../goldens/fab-presets");
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const clone = v => JSON.parse(JSON.stringify(v));
const date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0));
const json = JSON.parse(fs.readFileSync(path.join(APP, "packages", "fab-outputs", "presets", "jlcpcb.json"), "utf8"));

// ---- data: format, every value sourced or marked unverified, loader in step with the JSON
assert.equal(json.format, "atrium-fab-preset"); assert.equal(json.version, 1); assert.match(json.retrieved, /^\d{4}-\d{2}-\d{2}$/);
for (const [k, s] of Object.entries(json.sources)) { assert.match(s.url, /^https:\/\//, k); assert.match(s.retrieved, /^\d{4}-\d{2}-\d{2}$/, k); }
(function walk(o, where, sources) {
  if (Array.isArray(o)) return o.forEach((x, i) => walk(x, where + "[" + i + "]", sources));
  if (!o || typeof o !== "object") return;
  if ("v" in o) assert.ok(o.unverified === true ? typeof o.note === "string" && o.note.length > 10 : sources[o.src] || o.note, where + ": a value needs a source or an unverified note");
  if ("src" in o && o.src !== null) assert.ok(sources[o.src], where + ": unknown source " + o.src);
  // A preset reads its file's sources and its own, and a variant its base's.
  const own = FP.get(o.id)?.sources || sources;
  for (const [k, v] of Object.entries(o)) if (k !== "sources") walk(v, where + "." + k, own);
})(json, "jlcpcb", json.sources);
for (const p of FP.list()) for (const [k, s] of Object.entries(p.sources)) { assert.match(s.url, /^https:\/\//, p.id + " " + k); assert.match(s.retrieved, /^\d{4}-\d{2}-\d{2}$/, p.id + " " + k); }
const loader = fs.readFileSync(path.join(APP, "packages", "fab-outputs", "presets", "jlcpcb.js"), "utf8");
assert.deepEqual(JSON.parse(loader.slice(loader.indexOf("define(") + 7, loader.lastIndexOf(");"))), json, "jlcpcb.js is generated from jlcpcb.json (scripts/fab-presets.py)");
assert.throws(() => FP.readData({...json, version: 2}), /newer Waffle/);
assert.throws(() => FP.readData({...json, format: "x"}), /Not a fab preset/);
// A data file from an earlier version still reads (tests/fixtures/compat/stores/fab-preset-v1.json).
assert.equal(FP.readData(JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/compat/stores/fab-preset-v1.json"), "utf8"))).vendor, "Example");

// ---- the presets
const ids = FP.list().map(p => p.id);
for (const id of ["jlcpcb-2l", "jlcpcb-4l", "jlcpcb-6l"]) assert.ok(ids.includes(id), id);
const two = FP.get("jlcpcb-2l"), four = FP.get("jlcpcb-4l"), six = FP.get("jlcpcb-6l");
assert.equal(two.name, "JLCPCB 2-layer (cheapest)"); assert.equal(FP.val(two.build.thickness), 1.6); assert.equal(FP.val(two.build.finish), "HASL"); assert.equal(two.build.mask, "Green");
assert.equal(four.stackup.name, "JLC04161H-7628"); assert.equal(six.stackup.name, "JLC06161H-3313");
assert.equal(FP.val(six.build.finish), "ENIG", "JLCPCB does not offer HASL on 6 layers");
const enig = FP.get("jlcpcb-2l-enig"), thin = FP.get("jlcpcb-2l-0.8");
assert.equal(FP.val(enig.costTier), "extra"); assert.equal(enig.costTier.unverified, true, "cost tiers carry no prices and say so");
assert.equal(FP.val(thin.build.thickness), .8); assert.equal(thin.stackup.layers.find(l => l.type === "Dielectric").thickness, .73);
assert.equal(FP.limits("jlcpcb-2l-0.8").track, .1, "variants inherit the limits");
assert.equal(FP.get("jlcpcb-4l-3313").stackup.layers.filter(l => l.material === "3313").length, 2);
assert.ok(FP.unverified("jlcpcb-2l").some(u => /acidTrapAngle/.test(u.key)), "unverified values are listed");
assert.ok(FP.sourceOf(two, two.limits.track).url.startsWith("https://jlcpcb.com/capabilities"), "each value names its source");
for (const p of FP.list()) ST.normalize({version: 1, layers: p.stackup.layers}); // every stack-up is valid

// ---- applying: one change, previewed, idempotent, recorded
const sample = () => WaffleParts.example();
const boardOf = p => p.documents.find(d => d.kind === "pcb");
const defsOf = p => new Map(p.library.map(d => [d.id, d]));
// Even matching IDs cannot transfer a board or a prepared edit between projects.
{
  const p = sample(), q = Waffle.clone(p), board = boardOf(p), foreign = boardOf(q);
  const id = "jlcpcb-2l", options = {stackup:false}, before = JSON.stringify([p, q]);
  const plan = FP.plan(p, board, id, options);
  assert.throws(() => FP.plan(p, foreign, id, options), /board layout/);
  assert.throws(() => FP.apply(p, foreign, id, options), /board layout/);
  assert.throws(() => FP.apply(p, foreign, plan), /plan|board layout/);
  assert.throws(() => FP.apply(q, foreign, plan), /plan/);
  assert.throws(() => FP.apply(p, board, {...plan}), /plan/);
  const F = WaffleFabProfiles, preview = F.applyProfile(board, id, {project:p});
  assert.throws(() => F.install(foreign, preview, p), /plan/);
  assert.throws(() => F.install(foreign, preview, q), /plan/);
  assert.throws(() => WaffleProjectRules.store(p, foreign, preview.rules), /board layout/);
  assert.equal(JSON.stringify([p, q]), before);

  const replacement = Waffle.clone(board);
  p.documents[p.documents.indexOf(board)] = replacement;
  assert.throws(() => FP.apply(p, board, plan), /plan|board layout/);
  assert.throws(() => FP.apply(p, replacement, plan), /plan/);
  assert.equal(JSON.stringify([p, q]), before);
  const stale = FP.plan(p, replacement, id, options);
  FP.apply(p, replacement, "jlcpcb-4l", options);
  const changed = JSON.stringify(p);
  assert.throws(() => FP.apply(p, replacement, stale), /plan/);
  assert.equal(JSON.stringify(p), changed);
  assert.ok(FP.apply(p, replacement, FP.plan(p, replacement, id, options)).changed);
  assert.equal(replacement.fabPreset.id, id);
  assert.equal(foreign.fabPreset, undefined);
  const valid = F.applyProfile(foreign, id, {project:q});
  assert.equal(F.install(foreign, valid, q), foreign);
  assert.equal(foreign.fabProfile.id, id);
  const stackPlan = FP.plan(q, foreign, id);
  foreign.stackup = ST.normalize(ST.preset(4));
  assert.throws(() => FP.apply(q, foreign, stackPlan), /plan/);
}
// A board-only profile preview must capture the rules it read, or stay read-only.
{
  const p = sample(), doc = boardOf(p), F = WaffleFabProfiles, id = "jlcpcb-2l";
  WaffleSignals.attach(p);
  const preview = F.applyProfile(doc, id);
  const rules = WaffleRules.migrate(WaffleRules.stored(doc, p));
  WaffleRules.store(doc, p, {...rules, list:[...rules.list, {...rules.list[0], id:Waffle.id(), name:"Custom"}]});
  const before = JSON.stringify(p);
  assert.throws(() => F.install(doc, preview, p), /plan/);
  assert.equal(JSON.stringify(p), before);
  assert.equal(F.install(doc, F.applyProfile(doc, id)), doc);
  const q = Waffle.clone(p), detached = boardOf(q), unbound = F.applyProfile(detached, id);
  assert.ok(unbound.rules);
  assert.throws(() => F.install(detached, unbound, q), /plan/);
}
// One choice of a fab at a time: a preset, a variant without a profile of its own and a plain profile each take the others' records away,
// and what the DFM check and the layer stack read of them.
{
  const p = sample(), doc = boardOf(p), F = WaffleFabProfiles, defs = defsOf(p);
  const ids = () => [doc.fabPreset?.id, doc.fabProfile?.id, FP.limits(doc)?.preset];
  const profile = id => { F.install(doc, F.applyProfile(doc, id, {project: p}), p); return ids(); }, preset = id => { FP.apply(p, doc, id, {defs}); return ids(); };
  assert.deepEqual(preset("jlcpcb-4l"), ["jlcpcb-4l", undefined, "jlcpcb-4l"]);
  assert.deepEqual(profile("jlcpcb-4l"), ["jlcpcb-4l", "jlcpcb-4l", "jlcpcb-4l"], "a preset keeps the profile made from it");
  assert.deepEqual(preset("jlcpcb-4l-3313"), ["jlcpcb-4l-3313", undefined, "jlcpcb-4l-3313"]);
  assert.deepEqual(profile("oshpark-2l"), [undefined, "oshpark-2l", undefined]);
  assert.deepEqual(preset("jlcpcb-4l-3313"), ["jlcpcb-4l-3313", undefined, "jlcpcb-4l-3313"]);
  // A board of an older version with the records of two is not on either.
  doc.fabProfile = {id: "oshpark-2l"};
  assert.equal(FP.plan(p, doc, "jlcpcb-4l-3313", {defs}).noop, false); assert.equal(F.recorded(doc, F.get("oshpark-2l"), []).limits, false);
}
// A stack edit must still be legal at commit, even if the stack itself did not change.
for (const source of ["track", "footprint"]) {
  const p = sample(), doc = boardOf(p), id = "jlcpcb-2l";
  doc.stackup = ST.normalize(ST.preset(4));
  const plan = FP.plan(p, doc, id), defs = defsOf(Waffle.clone(p));
  assert.ok(plan.stack.ok);
  if (source === "track") doc.items.find(i => i.kind === "track").layer = "Inner 1";
  else {
    const part = doc.items.find(i => i.kind === "part");
    defsOf(p).get(part.def).footprint.pads[0].layer = "Inner 1";
  }
  const before = JSON.stringify(p), touched = [];
  assert.equal(FP.plan(p, doc, id).stack.ok, false);
  assert.throws(() => FP.apply(p, doc, plan, {defs, touched}), /plan/);
  assert.equal(JSON.stringify(p), before, "no rules, record or layer changes on stale preview");
  assert.deepEqual(touched, []);
  FP.apply(p, doc, id, {defs:new Map()});
  assert.equal(ST.copperLayers(doc, defsOf(p)).length, 4, "foreign definitions cannot authorize removing occupied layers");
}
{
  const p = sample(), doc = boardOf(p), defs = defsOf(p), before = JSON.stringify(p);
  const pl = FP.plan(p, doc, "jlcpcb-2l", {defs});
  assert.equal(JSON.stringify(p), before, "planning changes nothing");
  assert.ok(pl.rules.rows.some(r => r.kind === "added" && r.type === "boardOutlineClearance"));
  assert.ok(pl.rules.rows.some(r => r.kind === "changed" && r.diff.length), "changed rules list their fields");
  assert.ok(pl.stack.ok && pl.stack.changes.length, "the stack-up diff is shown");
  assert.equal(pl.noop, false);
  const out = FP.apply(p, doc, pl, {defs});
  assert.equal(out.changed, true);
  assert.deepEqual(doc.fabPreset, {format: "atrium-fab-preset", version: 1, vendor: "JLCPCB", id: "jlcpcb-2l", name: "JLCPCB 2-layer (cheapest)", dataVersion: json.dataVersion, hash: two.hash});
  WaffleRules.validate(WaffleRules.stored(doc, p));
  const once = JSON.stringify(p);
  assert.equal(FP.plan(p, doc, "jlcpcb-2l", {defs}).noop, true, "re-applying has nothing to do");
  assert.equal(FP.apply(p, doc, "jlcpcb-2l", {defs}).changed, false);
  assert.equal(JSON.stringify(p), once, "re-applying is idempotent");
  Waffle.validate(JSON.parse(once));
  // 2 -> 4 -> 6 -> 2 layers: every step is a plan, and coming back gives the same board.
  for (const id of ["jlcpcb-4l", "jlcpcb-6l", "jlcpcb-2l"]) { const x = FP.plan(p, doc, id, {defs}); assert.ok(x.stack.ok, id + ": " + x.stack.problems); FP.apply(p, doc, x, {defs}); }
  assert.equal(JSON.stringify(p), once, "switching presets and back is lossless");
  assert.equal(ST.copperLayers(doc, defs).length, 2);
  // Net-scoped user rules stay ahead of the preset.
  const set = WaffleRules.migrate(WaffleRules.stored(doc, p));
  set.list.push({id: "power-width", type: "width", name: "Power width", enabled: true, priority: 1, scope: {kind: "net", value: "VOUT"}, min: .5, preferred: .6, max: null});
  WaffleRules.store(doc, p, set);
  FP.apply(p, doc, "jlcpcb-4l", {defs});
  assert.ok(WaffleRules.stored(doc, p).list.some(r => r.name === "Power width"), "net rules are kept");
  const installed = WaffleRules.stored(doc, p).list.filter(r => r.presetKey?.startsWith("fp-"));
  assert.equal(installed.length, FP.ruleRecords(four).length);
  assert.ok(installed.every(r => WaffleUUID.isV7(r.id)));
}
// Rule sets (format 1.3): a preset replaces the Default set's board-wide rules only; a rule in another
// set is kept, and every replaced rule is listed (two of one type and scope used to show as one).
{
  const p = sample(), doc = boardOf(p), defs = defsOf(p), R = WaffleRules, base = R.migrate(R.stored(doc, p));
  const clr = base.list.find(r => r.type === "clearance");
  const production = {...clr, id: Waffle.id(), name: "Prod clearance", set: "Production", presetKey: "fp-jlcpcb-2l-clearance", gap: .3};
  R.store(doc, p, ({...base, ruleSets: [{name: "Default", enabled: true}, {name: "Production", enabled: false}],
    list: [...base.list, production, {...clr, id: "clr-2", name: "Clearance 2", priority: 2}]}));
  const pl = FP.plan(p, doc, "jlcpcb-2l", {defs}), rows = pl.rules.rows.filter(r => r.type === "clearance");
  assert.ok(!rows.some(r => r.name === "Prod clearance" || r.from === "Prod clearance"), JSON.stringify(rows));
  assert.deepEqual(rows.map(r => r.kind).sort(), ["changed", "removed"], "both replaced Default rules are listed");
  FP.apply(p, doc, pl, {defs});
  const kept = WaffleRules.stored(doc, p).list.find(r => r.id === production.id);
  assert.ok(kept && kept.set === "Production" && kept.gap === .3, "the Production set keeps its clearance rule");
  R.validate(R.stored(doc, p));
}
// The DRC still passes on the sample after the cheapest preset (it was designed to these limits).
{
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  FP.apply(p, doc, "jlcpcb-2l", {defs});
  const r = WaffleRules.drc(doc, defs, WaffleRules.stored(doc, p), {connections: null, project: p});
  assert.equal(r.total, 0, JSON.stringify(r.violations.slice(0, 3).map(v => v.ruleName + " " + v.title)));
}
// A rigid-flex board keeps its stack-up; the rules still apply.
{
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  doc.stackup = ST.normalize({...ST.preset(2), substacks: [{id: "flex", name: "Flex", flex: true, layers: [{type: "Signal", name: "F1", material: "Copper", thickness: .018, key: "Top"}, {type: "Dielectric", name: "PI", thickness: .05, dielectric: "Core"}, {type: "Signal", name: "F2", material: "Copper", thickness: .018, key: "Bottom"}]}]});
  const pl = FP.plan(p, doc, "jlcpcb-4l", {defs});
  assert.equal(pl.stack.ok, false); assert.match(pl.stack.problems[0], /rigid-flex/);
  FP.apply(p, doc, pl, {defs});
  assert.equal(ST.copperLayers(doc, defs).length, 2); assert.equal(doc.fabPreset.id, "jlcpcb-4l");
}
// ---- flexible circuits
const FPC = FP.list().filter(p => p.stackup.main?.flex);
assert.deepEqual(FPC.map(p => p.id), ["jlcpcb-2l-fpc", "jlcpcb-2l-fpc-0.12", "jlcpcb-2l-fpc-0.19", "jlcpcb-2l-fpc-0.2", "jlcpcb-4l-fpc"]);
for (const p of FPC) {
  const L = p.stackup.layers.filter(l => l.type !== "Overlay"), cu = L.filter(ST.isCopper), t = L.reduce((s, l) => s + l.thickness, 0);
  assert.deepEqual([L[0], L[1], L.at(-2), L.at(-1)].map(l => l.type), ["Coverlay", "Adhesive", "Adhesive", "Coverlay"], p.id);
  assert.ok(L.filter(l => l.type === "Dielectric").every(l => l.material === "Polyimide" && l.dielectric === "Core"), p.id);
  assert.equal(cu.length, p.layers, p.id);
  assert.ok(Math.abs(t - FP.val(p.build.thickness)) <= .0065, p.id + " is " + t + " mm thick");
  // Track and spacing follow the copper weight: 3, 3.5 and 4 mil for 12, 18 and 35 um.
  const min = {.012: 3 * .0254, .018: 3.5 * .0254, .035: 4 * .0254}[cu[0].thickness], lim = FP.limits(p);
  assert.ok(lim.track >= min - 1e-9 && lim.track - min < .002 && lim.space === lim.track, p.id + " track " + lim.track);
}
assert.equal(two.dataVersion, json.dataVersion, "the rigid presets keep their own data version");
assert.equal(FP.get("jlcpcb-4l-fpc").retrieved, "2026-12-23");
assert.match(FP.sourceOf(FPC[0], FPC[0].limits.edgeClearance).note, /stricter/);
const flexRules = (p, doc) => Object.fromEntries(WaffleRules.stored(doc, p).list.filter(r => ["flexVias", "bendRadius", "bendKeepout", "stiffener", "flexBuild"].includes(r.type)).map(r => [r.type, r]));
const bendLine = {id: "b1", name: "Fold", a: [20, -100], b: [20, 100], angle: 90, radius: 2, dynamic: false};
{
  // A flexible board with a bend line, one region, a material and a stiffener takes the stack and keeps them.
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  const extras = {main: {name: "Tail", flex: true}, bends: [bendLine], regions: [{id: "r1", name: "Tail", stack: "main", points: [[0, 0], [30, 0], [30, 20], [0, 20]]}],
    stiffeners: [{id: "s1", name: "Connector", side: "Bottom", material: "Polyimide", thickness: .2, points: [[0, 0], [5, 0], [5, 5], [0, 5]]}]};
  doc.stackup = ST.normalize({...ST.preset(2), ...extras});
  // What the stack-up module carries over when the layers are replaced.
  const carried = ST.plan(doc, defs, ST.get(doc, defs).layers.map(l => ({...l, source: l.key})), {project: p, drillPairs: [], extras: doc.stackup});
  assert.ok(carried.ok, JSON.stringify(carried.problems));
  const before = JSON.parse(JSON.stringify(carried.stackup));
  const pl = FP.plan(p, doc, "jlcpcb-2l-fpc", {defs});
  assert.ok(pl.stack.ok, pl.stack.problems.join()); assert.equal(pl.stack.turned, null);
  FP.apply(p, doc, pl, {defs});
  for (const k of ["main", "bends", "regions", "stiffeners"]) assert.deepEqual(doc.stackup[k], before[k], k + " stays");
  assert.ok(doc.stackup.layers.some(l => l.type === "Coverlay"));
  const r = flexRules(p, doc);
  assert.deepEqual([r.flexBuild.coverlayExpansion, r.flexBuild.minWeb, r.flexVias.bendKeepout, r.bendRadius.static1, r.bendRadius.static2, r.bendRadius.staticMulti], [.1, .5, 1, 6, 12, 15]);
  // Distances to the bend, and the stiffener beyond the pads, each with the page it came from.
  assert.deepEqual([r.bendKeepout.keepout, r.bendKeepout.padKeepout, r.flexBuild.stiffenerGap, r.stiffener.padMargin], [2.5, 1.5, 2.5, 1]);
  for (const k of ["partToBend", "padToBend", "stiffenerToBend", "stiffenerBeyondPad"]) { const l = FP.get("jlcpcb-2l-fpc").limits[k]; assert.ok(l.q && FP.get("jlcpcb-2l-fpc").sources[l.src], k); }
  assert.equal(FP.plan(p, doc, "jlcpcb-2l-fpc", {defs}).noop, true, "re-applying changes nothing");
  Waffle.validate(JSON.parse(JSON.stringify(p)));
  // The rules reach the check: a 0.8 mm bend is under 12 x 0.104 mm.
  const bend = radius => { doc.stackup = {...doc.stackup, bends: [{...doc.stackup.bends[0], radius}]}; return WaffleRules.drc(doc, defs, WaffleRules.stored(doc, p), {connections: null, project: p}).violations.filter(v => v.type === "bendRadius"); };
  const saved = doc.stackup, at = [bend(.8), bend(2)];
  assert.equal(at[0].length, 1); assert.match(at[0][0].ruleName, /^JLCPCB/); assert.equal(at[1].length, 0);
  // Several stacks: the preset leaves them alone and says why.
  doc.stackup = ST.normalize({...saved, substacks: [{id: "fx", name: "Flex", flex: true, layers: saved.layers}]});
  const no = FP.plan(p, doc, "jlcpcb-2l-fpc", {defs});
  assert.equal(no.stack.ok, false); assert.match(no.stack.problems[0], /not a rigid-flex build/); assert.match(no.summary, /layer stack not changed/);
  doc.stackup = ST.normalize({...saved, regions: [before.regions[0], {...before.regions[0], id: "r2", name: "Head", points: [[30, 0], [50, 0], [50, 20], [30, 20]]}]});
  assert.match(FP.plan(p, doc, "jlcpcb-2l-fpc", {defs}).stack.problems[0], /substacks or regions/);
}
{
  // Turning a flexible board rigid, and back, is a stated change; the flex rules go back to Waffle's.
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  FP.apply(p, doc, "jlcpcb-2l", {defs});
  const there = FP.plan(p, doc, "jlcpcb-4l-fpc", {defs});
  assert.equal(there.stack.turned, "flexible"); assert.deepEqual(there.stack.changes[0], {kind: "changed", from: "Board · Rigid", text: "Board · Flexible"});
  FP.apply(p, doc, there, {defs});
  assert.equal(ST.copperLayers(doc, defs).length, 4); assert.deepEqual(doc.stackup.main, {name: "Flex", flex: true});
  doc.stackup = {...doc.stackup, bends: [bendLine]};
  const back = FP.plan(p, doc, "jlcpcb-2l", {defs});
  assert.match(back.summary, /the board becomes rigid/); assert.deepEqual(back.stack.changes[0], {kind: "changed", from: "Board · Flexible", text: "Board · Rigid"});
  assert.ok(back.board.some(b => b.level === "warning" && /flexible board rigid\. Its bend line stays/.test(b.text)));
  FP.apply(p, doc, back, {defs});
  assert.ok(!doc.stackup.main?.flex); assert.equal(doc.stackup.bends.length, 1);
  const r = flexRules(p, doc), std = Object.fromEntries(WaffleRules.create().list.map(x => [x.type, x]));
  assert.equal(r.flexBuild.minWeb, std.flexBuild.minWeb); assert.equal(r.bendKeepout.keepout, std.bendKeepout.keepout); assert.equal(r.bendKeepout.padKeepout, undefined); assert.equal(r.stiffener.padMargin, undefined); assert.equal(r.flexVias.allowInFlex, false); assert.ok(!/JLCPCB/.test(r.flexBuild.name));
  assert.equal(FP.plan(p, doc, "jlcpcb-2l", {defs}).noop, true);
  // The user's own name for the stack stays through both turns.
  FP.apply(p, doc, "jlcpcb-2l-fpc", {defs}); doc.stackup = {...doc.stackup, main: {name: "Tail", flex: true}};
  for (const id of ["jlcpcb-2l", "jlcpcb-2l-fpc"]) FP.apply(p, doc, id, {defs});
  assert.deepEqual(doc.stackup.main, {name: "Tail", flex: true});
}
// Where JLCPCB's limit is 3.5 mil, tracks of that width at that distance pass, and thinner ones do not.
for (const id of ["jlcpcb-4l", "jlcpcb-6l", "jlcpcb-2l-fpc-0.12"]) {
  const p = sample(), doc = boardOf(p), defs = defsOf(p), mil = .0254;
  FP.apply(p, doc, id, {defs});
  const check = width => WaffleRules.drc({...doc, items: [0, 1].map(i => ({id: "t" + i, kind: "track", layer: "Top", net: "N" + i, width, points: [[2, 2 + i * (width + 3.5 * mil)], [8, 2 + i * (width + 3.5 * mil)]]}))},
    defs, WaffleRules.stored(doc, p), {project: p, types: ["width", "clearance"]}).violations.map(v => v.type);
  assert.deepEqual(check(3.5 * mil), [], id); assert.deepEqual(check(3.4 * mil), ["width", "width"], id);
}
// The preset a board is checked against when it records none follows its kind and layer count.
assert.deepEqual([[{}, 2], [{}, 5], [{stackup: {main: {flex: true}}}, 2], [{stackup: {main: {flex: true}}}, 6]].map(([d, n]) => FP.nearest(d, n).id), ["jlcpcb-2l", "jlcpcb-4l", "jlcpcb-2l-fpc", "jlcpcb-4l-fpc"]);
// ---- updated preset data: the board is told, with a diff to adopt it
{
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  FP.apply(p, doc, "jlcpcb-2l", {defs});
  assert.equal(FP.update(p, doc, {defs}).outdated, false);
  const next = JSON.parse(JSON.stringify(json));
  next.dataVersion = "2027.01.01"; next.presets[0].limits.space = {v: .09, src: "cap", q: "test"};
  FP.define(next);
  const u = FP.update(p, doc, {defs});
  assert.equal(u.outdated, true); assert.equal(u.current.dataVersion, "2027.01.01");
  const ch = u.plan.rules.rows.find(r => r.type === "clearance");
  assert.equal(ch.kind, "changed"); assert.deepEqual(ch.diff, [{field: "gap", from: .1, to: .09}]);
  FP.apply(p, doc, u.plan, {defs});
  assert.equal(FP.update(p, doc, {defs}).outdated, false);
  FP.define(json); // restore
  assert.equal(FP.update(p, doc, {defs}).outdated, true, "and back");
  doc.fabPreset = {...doc.fabPreset, version: 9};
  assert.equal(FP.update(p, doc).newer, true, "a newer record is left alone");
}

// ---- outputs: the vendor layout the release bundle reads, and the BOM / CPL goldens
{
  const L = FP.outputLayout("JLCPCB");
  assert.equal(L.x2, false, "JLCPCB's Altium guide: RS-274X, not X2"); assert.equal(L.gerberZip, "{stem}-Gerber.zip");
  assert.deepEqual(WaffleFabProfiles.outputLayout("JLCPCB").pnp, L.pnp, "fab-profiles and the preset agree on the CPL");
  assert.deepEqual(WaffleFabProfiles.outputLayout("JLCPCB").bom, L.bom);
  const p = sample(), doc = boardOf(p), defs = defsOf(p);
  // LCSC numbers on two lines (test fixtures, not real parts), so the golden shows the fourth column.
  // R2 becomes a second 10 kΩ so one BOM line carries two designators.
  for (const d of p.documents) for (const i of d.items) if (i.kind === "part" && /^R\d/.test(i.ref)) { i.parameters = {...(i.parameters || {}), "LCSC #": "C900001"}; if (i.ref === "R2") { const r1 = d.items.find(x => x.ref === "R1"); i.value = r1.value; i.def = r1.def; } }
  FP.apply(p, doc, "jlcpcb-2l", {defs});
  const set = FP.releaseSet("jlcpcb-2l"), out = J.run(p, set, {date});
  const file = re => out.files.find(f => re.test(f.name));
  const bom = text(file(/\/BOM-[^/]+\.csv$/).data), cpl = text(file(/\/CPL-[^/]+\.csv$/).data);
  const bomGold = fs.readFileSync(path.join(GOLD, "BOM-Sensor-interface.csv"), "utf8"), cplGold = fs.readFileSync(path.join(GOLD, "CPL-Sensor-interface.csv"), "utf8");
  assert.equal(bom, bomGold, "BOM golden (tests/goldens/fab-presets)"); assert.equal(cpl, cplGold, "CPL golden");
  // The golden follows JLCPCB's documented format (Sample-BOM_JLCSMT.xlsx, Sample-CPL_JLCSMT.xlsx).
  const out_ = four.outputs, rows = s => s.trim().split("\r\n").map(l => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).slice(0, -1).map(c => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, "\"")));
  const B = rows(bom), C = rows(cpl);
  assert.deepEqual(B[0], FP.val(out_.bom.columns));
  assert.ok(B.slice(1).some(r => /^R\d+,R\d+$/.test(r[1])), "designators joined by \",\" as in the sample (R5,R6)");
  assert.ok(B.slice(1).some(r => /^C\d{3,10}$/.test(r[3])), "LCSC part numbers in the fourth column");
  assert.deepEqual(C[0], FP.val(out_.cpl.columns));
  for (const r of C.slice(1)) {
    assert.match(r[1], /^-?\d+\.\d{4}mm$/); assert.match(r[2], /^-?\d+\.\d{4}mm$/, "mm with the unit suffix, 4 decimals (sample: 95.0518mm)");
    assert.ok(["Top", "Bottom"].includes(r[3])); assert.ok(+r[4] >= 0 && +r[4] < 360, "degrees");
  }
  // The bundle: flat files, the Gerber zip with Protel names, and no X2 attributes.
  const names = out.files.map(f => f.name.split("/").pop());
  for (const n of ["Sensor-interface-Gerber.zip", "BOM-Sensor-interface.csv", "CPL-Sensor-interface.csv", "Sensor-interface-Order-Notes.txt"]) assert.ok(names.includes(n), n);
  assert.ok(out.files.every(f => f.name.split("/").length === 2 || /Reports\//.test(f.name)), "flat layout");
}
// RS-274X without X2 (JLCPCB's Altium guide): the attribute commands go, the artwork stays.
{
  const p = sample(), gerbers = x2 => J.run(p, {name: "g", outputs: [{kind: "gerber", options: {readme: false, drill: false, ...(x2 === false ? {x2} : {})}}]}, {date}).files.filter(f => /\.GTL$/.test(f.name)).map(f => text(f.data));
  const [plain] = gerbers(false), [x2] = gerbers(true);
  assert.match(x2, /^%TF\.FileFunction/m); assert.doesNotMatch(plain, /^%T[FAOD]/m);
  assert.equal(plain, x2.replace(/^%T[FAOD][^\n]*\n/gm, ""));
  assert.match(plain, /^%FSLAX46Y46\*%/m); assert.match(plain, /M02\*/);
}
// The release pre-flight runs DFM for a preset board.
{
  const p = sample(), doc = boardOf(p);
  FP.apply(p, doc, "jlcpcb-2l", {defs: defsOf(p)});
  const g = WaffleDFM.releaseGate(p, FP.releaseSet("jlcpcb-2l"), (id, label, status, summary, items = [], fix = null) => ({id, label, status, summary, items, fix}));
  assert.equal(g.id, "dfm"); assert.ok(["pass", "warn"].includes(g.status), g.summary);
}

// ---- MCP operations (headless)
{
  let proj = sample(), touched = 0;
  const env = {project: () => proj, mutable: () => proj, touched: () => touched++};
  const list = FP.headless("fab_presets_list", {}, env);
  assert.ok(list.presets.length >= 3 && list.presets.every(r => r.retrieved && r.hash));
  assert.equal(FP.headless("fab_presets_list", {layers: 4}, env).presets.every(r => r.layers === 4), true);
  const full = FP.headless("fab_presets_list", {id: "jlcpcb-4l"}, env).presets[0];
  assert.equal(full.limits.track, .0889); assert.ok(full.unverified.length);
  const before = JSON.stringify(proj);
  const plan = FP.headless("fab_preset_apply", {preset: "jlcpcb-4l", plan_only: true}, env);
  assert.equal(JSON.stringify(proj), before); assert.equal(plan.noop, false); assert.ok(plan.rules.length && plan.stackup.changes.length);
  const done = FP.headless("fab_preset_apply", {preset: "jlcpcb-4l"}, env);
  assert.equal(done.applied, true); assert.equal(touched, 1);
  assert.equal(FP.headless("fab_preset_apply", {preset: "jlcpcb-4l"}, env).noop, true, "idempotent through MCP too");
  assert.throws(() => FP.headless("fab_preset_apply", {preset: "nope"}, env), /Unknown fab preset/);
  const dfm = WaffleDFM.headless({}, env);
  assert.equal(dfm.preset, "jlcpcb-4l"); assert.ok(Array.isArray(dfm.issues));
}

// An earlier PCB name must never intercept a write to another board's ID.
{
  const project = sample(), board = project.documents.find(d => d.kind === "pcb");
  const first = {...Waffle.clone(board), id: "first", name: board.id};
  project.documents.unshift(first);
  const env = {project: () => project, mutable: () => project};
  const args = {document_id: board.id, preset: "jlcpcb-4l"};
  const before = JSON.stringify(first);
  assert.equal(FP.headless("fab_preset_apply", args, env).document_id, board.id);
  assert.equal(JSON.stringify(first), before);
  assert.equal(board.fabPreset.id, args.preset);
  assert.equal(FP.headless("fab_presets_list", args, env).board_preset.id, args.preset);
  assert.equal(WaffleDFM.headless(args, env).document_id, board.id);
  first.name = board.name.toUpperCase();
  const saved = JSON.stringify(project);
  for (const run of [a => FP.headless("fab_preset_apply", a, env), a => FP.headless("fab_presets_list", a, env), a => WaffleDFM.headless(a, env)]) {
    assert.throws(() => run({...args, document_id: board.name.toLowerCase()}), /ambiguous/i);
    assert.throws(() => run({...args, document_id: "missing"}), /No board layout/);
  }
  assert.equal(JSON.stringify(project), saved);
}

// ---- controlled impedance: the stack-ups give JLCPCB's widths
// JLCPCB publishes no width tables; its calculator is interactive. The results below are calculator
// results users reported on JLCPCB's Q&A pages (sources qa331, qa794 in the data). JLCPCB's stated
// impedance tolerance is ±10 %: at JLCPCB's width our solvers must give the target within it.
const withKeys = layers => { const n = layers.filter(ST.isCopper).length; let i = 0; return layers.map(l => ST.isCopper(l) ? {...l, key: ST.keyAt(i++, n)} : l); };
const etchOf = (p, t) => t / (FP.val(p.impedance?.etchMil ?? {v: .7}) * MIL / 2);
let solverChecks = 0;
for (const p of [two, four]) for (const c of p.impedanceChecks) {
  const layers = withKeys(p.stackup.layers), g = I.geometry(layers, c.layer, c.reference);
  const geom = {structure: g.structure, h: g.h, er: g.er, t: g.t, cover: g.cover, etch: etchOf(p, g.t), ...(c.ground ? {g: c.ground} : {})};
  const z = I.solve({...geom, w: c.width}).z;
  assert.ok(Math.abs(z - c.target) <= c.target * .1, p.id + " " + c.id + ": " + z.toFixed(1) + " Ω at JLCPCB's " + c.width + " mm (target " + c.target + " Ω ±10 %)");
  const fs_ = WaffleFieldSolver.solve({...geom, w: c.width}, {quality: "fast"});
  if (fs_.ok !== false) { const zf = fs_.z0 ?? fs_.z; assert.ok(Math.abs(zf - c.target) <= c.target * .1, p.id + " " + c.id + " field solver: " + zf); solverChecks++; }
  if (c.type === "single") { const w = I.synthesize(geom, {target: c.target}).w; assert.ok(Math.abs(w - c.width) <= c.width * .1, c.id + " width " + w + " vs " + c.width); }
}
assert.ok(solverChecks >= 2, "the field solver checked the published points");
// Every 4- and 6-layer preset solves its profiles on every signal layer, inside the fab's limits,
// and the widths match the recorded values (tests/goldens/fab-presets/impedance.json).
{
  const gold = JSON.parse(fs.readFileSync(path.join(GOLD, "impedance.json"), "utf8")), got = {};
  for (const p of FP.list().filter(x => x.impedance && x.layers >= 4 && !/enig/.test(x.id))) {
    const proj = sample(), doc = boardOf(proj), defs = defsOf(proj);
    FP.apply(proj, doc, p.id, {defs});
    got[p.id] = {};
    for (const pr of doc.stackup.impedanceProfiles) for (const k of Object.keys(pr.layers)) {
      const v = ST.profileValues(doc, pr.id, k, defs);
      assert.ok(!v.error && v.width >= FP.limits(p).track - 1e-9, p.id + " " + pr.id + " " + k + ": " + (v.error || v.width));
      got[p.id][pr.id + " " + k] = v.width;
    }
  }
  assert.deepEqual(got, gold, "impedance widths");
  // JLC04161H-7628 50 Ω outer microstrip is about 0.35 mm (14 mil) with JLCPCB's inputs.
  assert.ok(Math.abs(got["jlcpcb-4l"]["jlc-se50 Top"] - .356) < .02);
}
// ---- two boards in a project: a preset is one board's choice, for its rules, stack and outputs
{
  const A = Waffle, p = A.project("Product"), host = boardOf(p), tail = A.sheet("pcb", "Tail"), defs = defsOf(p), PR = WaffleProjectRules;
  Object.assign(host, {name: "Host", outline: [[0, 0], [60, 0], [60, 40], [0, 40]]}); tail.outline = [[0, 0], [60, 0], [60, 20], [0, 20]]; p.documents.push(tail);
  const read = d => JSON.stringify(WaffleRules.stored(d, p).list.map(({id, ...r}) => r)), rule = (d, type) => WaffleRules.stored(d, p).list.filter(r => r.type === type);
  const fresh = read(tail);
  FP.apply(p, host, "jlcpcb-2l", {defs});
  assert.equal(read(tail), fresh, "a preset on the first board leaves the second one's rules");
  const rigid = read(host), shared = PR.book(p).list.filter(r => !r.boards && !r.exceptBoards).length;
  FP.apply(p, tail, "jlcpcb-2l-fpc", {defs});
  assert.equal(read(host), rigid); assert.equal(host.stackup?.main?.flex, undefined);
  assert.equal(rule(tail, "bendRadius").length, 1); assert.match(rule(tail, "bendRadius")[0].name, /^JLCPCB/); assert.doesNotMatch(rule(host, "bendRadius")[0].name, /^JLCPCB/);
  assert.ok(shared > 0 && PR.book(p).list.some(r => !r.boards && !r.exceptBoards), "what neither preset covers stays shared");
  for (const d of [host, tail]) assert.equal(FP.plan(p, d, d.fabPreset.id, {defs}).noop, true, d.name + " is on its preset");
  // Back to a rigid preset: the flex rules of this board only return to the defaults.
  const both = JSON.stringify(p), saved = JSON.parse(both); A.validate(saved);
  const again = saved.documents.find(d => d.name === "Tail"), other = saved.documents.find(d => d.name === "Host");
  FP.apply(saved, again, "jlcpcb-2l", {defs: defsOf(saved)});
  assert.equal(JSON.stringify(WaffleRules.stored(other, saved).list.map(({id, ...r}) => r)), rigid); assert.equal(WaffleRules.stored(again, saved).list.filter(r => /FPC/.test(r.comment || "")).length, 0);
  A.validate(JSON.parse(JSON.stringify(saved)));
  // Every board takes a preset in turn: the last one too, and what it changes is still what a board added later starts from.
  const line = A.project("Family"), all = [boardOf(line), ...["B", "C", "D"].map(n => A.sheet("pcb", n))], ids = ["jlcpcb-2l-fpc", "jlcpcb-2l", "jlcpcb-4l", "jlcpcb-2l-fpc"];
  line.documents.push(...all.slice(1)); for (const d of all) d.outline = [[0, 0], [60, 0], [60, 20], [0, 20]];
  const list = d => JSON.stringify(WaffleRules.stored(d, line).list.map(({id, ...r}) => r));
  all.forEach((d, i) => {
    const rest = all.filter(x => x !== d), before = rest.map(list), plan = FP.plan(line, d, ids[i], {defs});
    FP.apply(line, d, plan, {defs});
    assert.deepEqual(rest.map(list), before, d.name + " takes its preset alone");
    assert.equal(list(d), JSON.stringify(plan.rules.rules.list.map(({id, ...r}) => r)), d.name + " reads what the preview showed");
  });
  for (const [i, d] of all.entries()) assert.equal(FP.plan(line, d, ids[i], {defs}).noop, true, d.name + " is on its preset");
  // A rule of one board's preset, given to another that has its own of that name: both stay editable.
  const two = clone(WaffleRules.stored(all[1], line)), mine = two.list.find(r => r.type === "clearance" && /^JLCPCB/.test(r.name));
  WaffleRules.store(all[1], line, two, new Map([[mine.id, {boards: [all[1].id, all[3].id], exceptBoards: null}]]));
  for (const d of [all[1], all[3]]) { const set = clone(WaffleRules.stored(d, line)); set.list.find(r => r.type === "clearance").gap = .33; WaffleRules.store(d, line, set); }
  FP.apply(line, all[3], ids[3], {defs}); A.validate(JSON.parse(JSON.stringify(line)));
  // A profile is one board's choice too.
  const flexRules = read(tail), profile = WaffleFabProfiles.list().find(x => !/jlc/i.test(x.id));
  WaffleFabProfiles.install(host, WaffleFabProfiles.applyProfile(host, profile.id, {project: p}), p);
  assert.notEqual(read(host), rigid); assert.equal(read(tail), flexRules, "a profile on the rigid board leaves the flex board's rules");
  // Outputs: only the flex board has flex layers, and one panel does not hold both boards.
  WaffleRigidFlex.addStiffener(tail, {side: "Bottom", material: "Polyimide", thickness: .2, points: [[50, 0], [60, 0], [60, 20], [50, 20]]}, defs);
  const layers = d => (WaffleFabOutputs.analyse(p, d.id).flex?.layers || []).map(l => l.key);
  assert.deepEqual(layers(host), []); assert.ok(layers(tail).includes("Bottom stiffener"));
  const names = d => J.run(p, {name: "Fab", board: d.id, outputs: [{kind: "gerber"}]}, {date}).files.map(f => f.name).filter(n => /\.(GCT|GCB|GSTB)$/i.test(n)).length;
  assert.deepEqual([names(host), names(tail)], [0, 3], "an output job for each board");
  const panel = WafflePanel.create(p, {board: host.id, rows: 1, cols: 2, cells: {"0,1": {board: tail.id}}}); p.documents.push(panel);
  assert.throws(() => WafflePanel.build(p, panel, {date}), /Tail is a flexible board and Host is rigid.*its own panel/);
  panel.panel.cells = {}; assert.ok(WafflePanel.build(p, panel, {date}).files.length, "the rigid board alone");
}
// ---- the new-project step: File › New / start page templates that start with a preset
require("../support/async-suite.cjs")(async () => {
  require("../../app/packages/editor-tools/templates.js"); require("../../app/packages/fab-outputs/fab-presets-start.js");
  const T = WaffleTemplates;
  for (const [id, layers] of [["jlcpcb-2l", 2], ["jlcpcb-4l", 4], ["jlcpcb-6l", 6]]) {
    assert.ok(T.list().some(t => t.id === id), id + " is offered");
    const p = await T.build(id, {name: "New"}), doc = boardOf(p);
    assert.equal(doc.fabPreset.id, id); assert.equal(ST.copperLayers(doc, defsOf(p)).length, layers);
    assert.equal(FP.plan(p, doc, id, {defs: defsOf(p)}).noop, true, "a new board is already on its preset");
  }
  console.log("fab-presets: ok");
});

