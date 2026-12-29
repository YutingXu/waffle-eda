"use strict";
// One set of JLCPCB numbers (consolidation audit §7): the sourced fab presets (app/packages/fab-outputs/presets/jlcpcb.json)
// are canonical, and fab-profiles.js, the project templates and the rule-set starters read them. Before the
// fix fab-profiles.js kept its own jlcpcb-2l (via 0.3/0.5, ring 0.1, min hole 0.2, hole-to-hole 0.45,
// preferred width 0.2) while jlcpcb.json says 0.15/0.25, 0.05, 0.15, 0.2 and 0.25, so File › New gave a
// "2-layer JLC" template and a "JLCPCB 2-layer" preset board different rules. Old boards stamped with the
// retired profile id jlcpcb-4-6l keep resolving (no file-format change).
const assert = require("node:assert/strict");
for (const m of ["model", "connectivity", "parts", "impedance", "stackup", "viastack", "polygon-pour", "query", "altium-rules", "rules", "rule-groups", "rigid-flex",
  "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "rule-sets", "templates", "fab-presets-start",
  "pcb-pours", "pcb-appearance", "pcb-text", "board-shape", "fab-outputs", "dfm", "findings", "dfm-findings", "panel", "zip", "variants", "output-jobs"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const F = WaffleFabProfiles, FP = WaffleFabPresets, T = WaffleTemplates, RS = WaffleRuleSets, R = WaffleRules, A = Waffle;
const COVERED = new Set(FP.ruleRecords(FP.get("jlcpcb-2l")).map(r => r.type));
// The board's fab rules without ids that only differ by origin: what DRC checks.
const fabRules = rules => R.normalize(rules).list.filter(r => COVERED.has(r.type) && /^fp-/.test(R.presetRuleKey(r)))
  .map(({type, name, scope, scope2, priority, comment, enabled, id, presetKey, ...v}) => ({type, scope, ...v}));

const run = async () => {
  // A ruleless project uses a deterministic view even on its first inspection.
  const previewProject = A.project("Preview", []), previewBoard = previewProject.documents[1];
  const preview = () => ({
    fab: FP.plan(previewProject, previewBoard, "jlcpcb-4l"),
    profile: F.compare(previewBoard, "oshpark-2l", {project: previewProject}).rows,
    set: RS.rulesFor(previewProject, previewBoard, "JLC 2-layer"),
  });
  const sentinel = "a".repeat(64);
  A.withRevisionIds(sentinel, () => {
    assert.deepEqual(preview(), preview());
    assert.equal(A.id(), "history-" + sentinel + "-1", "previews must not ask for a new model ID");
  });
  assert.equal(previewProject.rules, undefined);
  assert.equal(previewProject.ruleSets, undefined);

  // ---- The profile is the preset: same limits.
  for (const [profile, preset] of [["jlcpcb-2l", "jlcpcb-2l"], ["jlcpcb-4l", "jlcpcb-4l"], ["jlcpcb-6l", "jlcpcb-6l"]]) {
    const p = F.get(profile), L = FP.limits(preset);
    for (const [k, l] of [["track", "track"], ["space", "space"], ["viaDrill", "viaDrill"], ["viaDiameter", "viaDiameter"], ["annularRing", "viaRing"], ["pthRing", "pthRing"],
      ["minHole", "minHole"], ["maxHole", "maxHole"], ["holeToHole", "holeToHoleVia"], ["maskExpansion", "maskExpansion"], ["maskWeb", "maskWeb"], ["silkWidth", "silkWidth"],
      ["silkHeight", "silkHeight"], ["silkToPad", "silkToPad"], ["edgeClearance", "edgeClearance"]]) assert.equal(p[k], L[l], profile + " " + k + " = preset " + l);
    // Source metadata travels with the profile.
    assert.equal(p.preset.dataVersion, "2026.11.19"); assert.equal(p.preset.retrieved, "2026-11-19");
    assert.equal(p.sources.cap.url, "https://jlcpcb.com/capabilities/pcb-capabilities");
    assert.equal(FP.sourceOf(FP.get(preset), FP.get(preset).limits.viaDrill).quote, "Min via hole/diameter: 0.15/0.25mm (standard); 0.1/0.2 mm extra cost.");
  }
  assert.deepEqual([F.get("jlcpcb-2l").viaDrill, F.get("jlcpcb-2l").viaDiameter, F.get("jlcpcb-2l").annularRing, F.get("jlcpcb-2l").minHole, F.get("jlcpcb-2l").holeToHole], [.15, .25, .05, .15, .2]);

  // ---- The two new-project paths: the template and the preset start board get the same rules.
  const tpl = await T.build("2l-100x80-jlc", {name: "t"}), pre = await T.build("jlcpcb-2l", {name: "p"});
  const a = tpl.documents.find(d => d.kind === "pcb"), b = pre.documents.find(d => d.kind === "pcb");
  assert.deepEqual(fabRules(R.stored(a, tpl)), fabRules(R.stored(b, pre)), "2-layer template = JLCPCB 2-layer preset board");
  assert.equal(fabRules(R.stored(a, tpl)).find(r => r.type === "width").preferred, .25);
  const t4 = await T.build("4l-impedance", {name: "t4"}), p4 = await T.build("jlcpcb-4l", {name: "p4"});
  assert.deepEqual(fabRules(R.stored(t4.documents[1], t4)), fabRules(R.stored(p4.documents.find(d => d.kind === "pcb"), p4)), "4-layer template = JLCPCB 4-layer preset board");
  assert.equal(t4.documents[1].fabProfile.id, "jlcpcb-4l");

  // ---- Rule-set starters: the JLC sets are the preset rules.
  const starters = RS.starters();
  const jlc2 = starters.find(s => s.name === "JLC 2-layer"), jlc4 = starters.find(s => s.name === "JLC 4-layer");
  assert.deepEqual(fabRules(jlc2.rules), fabRules(R.stored(b, pre)), "JLC 2-layer starter = preset");
  assert.deepEqual(fabRules(jlc4.rules), fabRules(R.stored(p4.documents.find(d => d.kind === "pcb"), p4)), "JLC 4-layer starter = preset");
  assert.equal(jlc2.rules.list.filter(r => r.type === "boardOutlineClearance").length, 1, "one outline clearance rule");

  // ---- Compat: a board saved with the retired profile id (and the old limits) still works, untouched.
  const old = A.project("Old", []), pcb = old.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  pcb.fabProfile = {id: "jlcpcb-4-6l", name: "JLCPCB Standard 4–6 layer", approximate: true, maxAspect: 10, microviaAspect: 1, viaDrill: .2, microviaDrill: null,
    annularRing: .1, edgeClearance: .2, blind: false, buried: false, microvia: false, viaInPad: true, backdrill: true};
  const saved = JSON.stringify(old), loaded = A.validate(JSON.parse(saved)), board = loaded.documents.find(d => d.kind === "pcb");
  assert.equal(JSON.stringify(loaded), saved, "the file loads unchanged");
  assert.equal(F.get(board.fabProfile.id).id, "jlcpcb-4l", "the old id resolves to the preset profile");
  assert.equal(F.outputLayout(board.fabProfile.id).vendor, "JLCPCB");
  assert.ok(F.compare(board, board.fabProfile.id).rows.length > 0, "compare runs against the old id");
  assert.equal(F.panelRules(board.fabProfile.id).vendor, "JLCPCB");
  FP.apply(loaded, board, "jlcpcb-4l", {stackup: false});
  assert.equal(board.fabProfile.id, "jlcpcb-4-6l", "applying a preset keeps the recorded old profile (it still resolves)");

  // ---- Everything that asks for a board's limits has one answer, for every profile and preset, on every layer count.
  const check = (id, label, status, summary) => ({id, status, summary});
  const askers = (project, board) => {
    const L = WaffleDFM.limitsFor(project, board), result = WaffleDFM.run(board, null, L, {project});
    const mcp = WaffleDFM.headless({document_id: board.id}, {project: () => project});
    const all = WaffleFindings.run(project, {domains: ["layout"], documents: [board], fab: true});
    const panel = WafflePanel.create(project, {board: board.id}); project.documents.push(panel);
    // The notes a release sends: of a set as it is listed, of the user's own for that house, and of one that names a profile.
    const sent = (name, change) => { const set = WaffleOutputJobs.resolve(project, name), out = WaffleOutputJobs.run(project, {...set, outputs: set.outputs.filter(o => o.kind === "notes"), ...change});
      return Buffer.from(out.files[0].data).toString().match(/^Against (.*) \(approximate\): (.*?)\r?$/m)?.slice(1); };
    const scored = {...panel, panel: WafflePanel.applyPreset(panel.panel, "jlc-vscore-2x2", project)};
    return {L, sent, scored: scored.panel.fabProfile, log: WaffleDFM.messages(result, board).at(-1).text, mcp, all, gate: WaffleDFM.releaseGate(project, {board: board.id}, check), panel: WafflePanel.check(project, panel),
      notes: vendor => WafflePanel.orderNotes(project, board.id, {vendor}).profile, via: WaffleViaStack.validate({kind: "via", x: 0, y: 0, drill: .3, diameter: .6}, board).maxAspect};
  };
  const boardWith = (layers, record) => {
    const project = A.project("Limits", []), board = project.documents.find(d => d.kind === "pcb");
    board.name = "Main"; board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; board.stackup = WaffleStackup.normalize(WaffleStackup.preset(layers));
    record(board, project);
    return askers(project, board);
  };
  const same = ({L, mcp, all}, id, about) => { assert.deepEqual([L.preset, mcp.preset], [id, id], about); assert.deepEqual(all.diagnostics, [], about); };
  for (const p of F.BUILTIN) for (const layers of [2, 4, 6]) {
    const x = boardWith(layers, board => { board.fabProfile = {id: p.id, name: p.name}; }), about = p.id + " on " + layers + " layers";
    same(x, p.preset?.id || "jlcpcb-" + layers + "l", about);
    if (p.preset) { assert.equal(x.L.instead, undefined, about); assert.equal(x.gate.status, "pass", about); continue; }
    // Its own limits are not there: every host says whose they were instead, and a release is not judged by them.
    for (const text of [x.L.instead, x.log, x.mcp.notes.join(" "), x.all.notes.join(" ")]) assert.match(text, RegExp(`^Waffle has no DFM limits for ${p.name.replace(/[()]/g, "\\$&")}, .* of Main\\. .* against JLCPCB ${layers}-layer .* instead\\.`), about);
    assert.deepEqual([x.gate.status, x.gate.summary], ["skip", "Waffle has no DFM limits for " + p.name + ". Not checked."], about);
    assert.equal(x.panel.items.some(i => i.code === "profile"), !F.panelRules(p.id), about);
  }
  // The order notes and all else that asks for a house: the board's own profile, or for another house than its own that one's for its layer count.
  const HOUSE = {JLCPCB: {2: "jlcpcb-2l", 4: "jlcpcb-4l", 6: "jlcpcb-6l", 8: "jlcpcb-6l"}, PCBWay: {2: "pcbway-standard", 4: "pcbway-standard", 6: "pcbway-standard", 8: "pcbway-advanced"}};
  const notes = (x, own, layers, about) => {
    about += " on " + layers + " layers, ordered from ";
    const of = vendor => own && (!vendor || vendor === own.vendor) ? own.id : HOUSE[vendor]?.[layers] || null;
    assert.equal(x.notes(undefined), of(undefined), about + "no house");
    assert.equal(x.scored, of("JLCPCB"), about + "JLCPCB, V-scored");
    for (const vendor of Object.keys(HOUSE)) {
      const p = F.get(of(vendor)), outside = layers < p.layers[0] || layers > p.layers[1];
      assert.equal(x.notes(vendor), p.id, about + vendor);
      for (const change of [{}, {name: "Mine", outputs: [{kind: "notes"}]}]) assert.deepEqual(x.sent(vendor + " order", change), [p.name, outside ? layers + " layers outside " + p.layers.join("–") + "." : "within the profile's limits."], about + vendor + ", " + (change.name || "as listed"));
      assert.equal(x.sent(vendor + " order", {fabProfile: "jlcpcb-2l"})[0], F.get("jlcpcb-2l").name, about + vendor + ", a profile the job names stays");
    }
  };
  for (const layers of [2, 4, 6, 8]) {
    for (const p of F.BUILTIN) notes(boardWith(layers, board => { board.fabProfile = {id: p.id, name: p.name}; }), p, layers, p.id);
    const x = boardWith(layers, () => {});
    notes(x, null, layers, "no profile"); assert.equal(x.panel.profile, HOUSE.JLCPCB[layers], "a panel of a board without a profile");
  }
  const bare = boardWith(4, () => {});
  same(bare, "jlcpcb-4l", "no profile");
  assert.match(bare.log, /^Main has no fab profile\./); assert.equal(bare.gate, null);
  // A preset without a profile record, as MCP applies it: a variant takes the profile of its base.
  for (const preset of FP.list().filter(p => F.get(p.base || p.id))) {
    const x = boardWith(preset.layers, board => { board.fabPreset = FP.recordOf(preset); }), own = F.get(preset.base || preset.id);
    notes(x, own, preset.layers, preset.id);
    same(x, preset.id, preset.id); assert.equal(x.L.instead, undefined);
    assert.deepEqual([x.panel.profile, x.via], [own.id, own.maxAspect], preset.id + ": the panel and the via check use " + own.id);
  }
  console.log("PASS one set of JLCPCB numbers: fab profiles = fab presets = templates = rule-set starters; old profile ids resolve");
};
require("../support/async-suite.cjs")(run);
