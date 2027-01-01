"use strict";
// Design-diff engine (app/packages/history-diff-merge/diff.js, WaffleDiff).
const fs = require("node:fs");
const {ok, eq, deq, throws, match, clone, mutate, load, loadDiff, cadDesign: design, findChange: find, changeKinds: kinds, diffGolden: golden, denseBoard} = require("../support/history-test.cjs");
loadDiff("altium-rules", "pcb-draw", "component-classes", "rules", "project-rules", "revision-review"); load("diff-model");
const D = WaffleDiff, base = () => design();
const corpus = JSON.parse(fs.readFileSync(__dirname + "/../fixtures/diff/corpus.json", "utf8")).cases;
const R = Object.fromEntries(corpus.map(c => [c.name, D.compare(design(c.before), design(c.after), c.options)]));
if (process.argv.includes("--print-golden")) console.log("GOLDEN " + JSON.stringify(Object.fromEntries(Object.entries(R).map(([k, r]) => [k, golden(r)]))));
else for (const c of corpus) { ok(c.expected, c.name); deq(golden(R[c.name]), c.expected, c.name); }
for (const c of corpus) {
  const b = design(c.before), a = design(c.after);
  for (const d of [...b.documents, ...a.documents]) d.items.reverse(); a.library.reverse(); deq(golden(D.compare(b, a, c.options)), golden(R[c.name]), "order " + c.name);
}
{ // Semantics per corpus case.
  const m = R["reimport-new-ids"].stats.matched, mv = R["move-rotate-flip"], rr = R.reroute;
  ok(R.reserialised.summary.identical && R["reimport-new-ids"].summary.identical && R["reimport-new-ids"].stats.confidence.min >= .6 && R["reimport-new-ids"].stats.confidence.min < 1);
  deq([m.id, m["net-geometry"], m.designator, R["reimport-new-ids"].stats.unmatched.before], [0, 64, 0, 0]);
  ok(D.compare(base(), mutate(design("reimport-new-ids"), p => { for (const d of p.documents) for (const i of d.items) if (i.kind === "part") i.x += 1; })).stats.matched.designator >= 13);
  deq(mv.changes.filter(c => c.category === "pcb").map(c => c.kind).sort(), ["part.flipped", "part.moved", "part.rotated"]);
  ok(mv.changes.some(c => c.kind === "pad.shorted" && c.target.ref === "U1") && mv.changes.some(c => c.kind === "pad.opened" && c.target.ref === "R2"));
  const moving = corpus.find(c => c.name === "move-rotate-flip" || c.id === "move-rotate-flip"), rest = D.compare(design(moving.after), design(moving.before), {geometry: false});
  ok(rest.changes.some(c => c.kind === "pad.shortCleared" && c.target.ref === "U1" && !c.geometry) && rest.changes.some(c => c.kind === "pad.reconnected" && c.target.ref === "R2"));
  deq([find(mv, "part.moved").severity, find(mv, "part.flipped").severity, find(mv, "part.rotated").status, find(mv, "part.moved").target.ref], ["electrical", "mechanical", "modified", "U1"]);
  ok(find(mv, "part.moved").geometry.before.box[0] < find(mv, "part.moved").geometry.after.box[0]);
  const vin = find(rr, "routing.changed", c => c.target.net === "VIN");
  ok(vin && vin.viaDelta === 1 && vin.lengthDelta > 0 && find(rr, "track.reshaped") && find(rr, "via.added") && find(rr, "track.removed"));
  ok(find(rr, "routing.changed", c => c.target.net === "GND" && c.lengthDelta < 0) && rr.byNet.VIN.boards["amwmqqymcb98cj7osact"].routing.viaDelta === 1 &&
    rr.routing.some(x => x.net === "VIN" && x.viasAfter === x.viasBefore + 1));
  const swap = find(R["pin-swap"], "pin.swapped"), rn = R["rename-net"], ra = R.reannotate, lf = find(R["library-footprint"], "library.footprint");
  ok(swap && swap.severity === "electrical" && /U1 pins 1 and 3 swapped/.test(swap.text) && !find(R["pin-swap"], "pin.moved"));
  deq(rn.changes.filter(c => c.kind === "net.renamed").map(c => [c.target.domain.split(":")[0], c.before, c.after]).sort(), [["pcb", "VOUT", "VOUT_BUF"], ["schematic", "VOUT", "VOUT_BUF"]]);
  ok(!find(rn, "track.net") && !find(rn, "pin.moved") && rn.byNet.VOUT_BUF.renamedFrom === "VOUT");
  ok(ra.changes.length >= 4 && ra.changes.every(c => c.kind === "part.reannotated" && c.severity === "cosmetic"));
  ok(lf.severity === "electrical" && lf.target.affected.includes("R2") && /pad 1 height\/width/.test(lf.text));
  const vf = R["values-footprints"], mg = find(R["merge-nets"], "net.merged"), ov = R["outline-rules-variants"], da = R["delete-add"];
  eq(vf.changes.filter(c => c.kind === "part.value").length, 2);
  ok(find(vf, "part.footprint", c => /R2 footprint R_0603 → TestPoint/.test(c.text)) && find(vf, "pin.disconnected", c => c.target.pin === "R2.2") &&
    find(vf, "part.parameter", c => c.text === "U1 MPN: none → OPA350AIDBVR" && c.severity === "electrical") && mg && mg.after === "BUF" && mg.before.includes("FILTER"));
  ok(find(ov, "board.outline", c => /36 × 22 mm → 40 × 22 mm \(area \+88 mm²\)/.test(c.text)) && find(ov, "variant.added", c => c.severity === "electrical"));
  const variant = design("outline-rules-variants"); eq(variant.variants[0].parts["link-C2"].fitted, false);
  ok(D.compare(variant, {...variant, activeVariant: "v-lite"}).summary.identical && D.compare(variant, {...variant, variantApplied: {id: "v-lite", name: "Lite"}}).summary.identical);
  ok(find(da, "part.removed", c => c.target.ref === "C2") && find(da, "part.added", c => c.target.ref === "R9") && find(da, "net.added", c => c.target.net === "SENSE"));
  ok(da.byNet.VOUT.boards["amwmqqymcb98cj7osact"].gained.includes("R9.1") && find(da, "part.added", c => c.target.doc === "amwmqqymcb98cj7osact" && /pins 1: VOUT, 2: SENSE/.test(c.text)));
  for (const r of Object.values(R)) {
    const ranks = r.changes.map(c => ({electrical: 0, mechanical: 1, cosmetic: 2})[c.severity]);
    deq(ranks, ranks.slice().sort((a, b) => a - b)); eq(new Set(r.changes.map(c => c.id)).size, r.changes.length);
    for (const c of r.changes) ok(["id", "kind", "status", "category", "severity", "target", "text"].every(k => c[k] != null) &&
      ["electrical", "mechanical", "cosmetic"].includes(c.severity) && ["added", "removed", "moved", "modified", "properties"].includes(c.status) &&
      (!c.geometry || (c.geometry.doc && c.geometry.box.length === 4)));
  }
}
{ // Connectivity, noise rules, auto-net names, rules/DRC/stackup, rigid-flex, reports, reimport.
  const a = base(), split = mutate(a, b => {
    const s = b.documents[0], w = s.items.find(i => i.id === "amwmqqymceeb52uxhzan");
    s.items.push({...w, id: "w-split", points: [[119.38, 78.74], [134.62, 78.74]]}); w.points = [[109.22, 78.74], [119.38, 78.74]];
  });
  const rs = D.compare(a, split); ok(rs.changes.length && rs.changes.every(c => c.severity === "cosmetic" && c.category === "schematic"));
  const mvR2 = mutate(a, c => { c.documents[0].items.find(i => i.id === "s-R2").x += 2.54; });
  ok(find(D.compare(a, mvR2), "pin.disconnected", x => x.target.pin === "R2.1")); deq(kinds(D.compare(a, mvR2, {schematicNets: "pinNets"})), ["part.moved"]);
  const n1 = mutate(a, b => { b.documents[1].items.find(i => i.id === "b-U1").x += .01; });
  const ord = mutate(a, b => { b.documents[1].items.reverse(); }), lbl = mutate(a, b => { b.documents[1].items.find(i => i.kind === "label").text = "REV B"; });
  deq([D.compare(a, n1).changes.length, D.compare(a, n1, {tolerance: .02}).changes.length], [1, 0]);
  ok(D.compare(a, ord).summary.identical && D.compare(a, ord).stats.suppressed.order > 0); deq(kinds(D.compare(a, ord, {ignoreOrder: false})), ["order.changed"]);
  deq([D.compare(a, lbl, {ignoreKinds: ["label"]}).changes.length, D.compare(a, lbl, {ignoreFields: ["text"]}).changes.length], [0, 0]);
  const p = clone(a), q = clone(a);
  for (const x of [p, q]) for (const i of x.documents[0].items) if (i.kind === "netlabel" && i.text === "BUF") i.text = "Net-U1-1";
  for (const i of q.documents[0].items) if (i.kind === "netlabel" && i.text === "Net-U1-1") i.text = "Net-U2-1";
  ok(!find(D.compare(p, q), "net.renamed") && D.compare(p, q).stats.suppressed.autoNetNames >= 1 && find(D.compare(p, q, {ignoreAutoNetNames: false}), "net.renamed"));
  for (const [from, to, hidden] of [["Net-3V3", "Net-5V", false], ["SENSE", "NET5", false], ["Net-USB-DP", "Net-USB-DM", false],
    ["Net-(R1-Pad2)", "Net-(R2-Pad2)", true], ["NetR1_2", "NetR2_2", true], ["Net-U$1-3", "Net-U$2-3", true]]) {
    for (const i of p.documents[0].items) if (i.kind === "netlabel" && /^Net|^SENSE$/.test(i.text)) i.text = from;
    for (const i of q.documents[0].items) if (i.kind === "netlabel" && /^Net|^SENSE$|^NET5$/.test(i.text)) i.text = to;
    eq(!find(D.compare(p, q), "net.renamed"), hidden, from);
  }
  for (const n of ["Net-R1-1", "Net-U1A-B3", "Net-R?-2", "Net-7", "NetC1_2", "NetU3_A14", "Net-(R1-Pad2)", "unconnected-(U1-PA3)", "N$12", "N00012", "N_4", "$$$1234", "$1N5",
    "Net-J-1", "Net-TP-1", "Net--1", "Net-R1-PAD-1", "Net-U1_CH1-1", "Net-U1-~RESET", "Net-Q1-S/D", "Net-Ω1-1", "NetJ_1", "NetU1_CH1_1", "Net-R1-2_Sheet_2", "Net-J-1_2", "Net-7_2"])
    ok(Waffle.isAutoNetName(n), n);
  for (const n of ["Net-3V3", "Net-5V", "Net-USB-DP", "NetCLK_IN", "NET5", "SENSE", "Net-", "unconnected-", "N$", "VCC", "", null, 5, "Net-VCC-3V3", "Net-LED", "Net-USB-DP_N", "NetVCC_IN"])
    ok(!Waffle.isAutoNetName(n), String(n));
  ok(!Waffle.isAutoNetName("Net-U1-1 2") && Waffle.isAutoNetName("Net-U1-1 2", [["U1", "1 2"]]) && Waffle.isAutoNetName("Net-USB-DP", [["R1", "1"], ["USB", "DP"]]) &&
    !Waffle.isAutoNetName("Net-USB-DP", [["R1", "1"]]) && !Waffle.isAutoNetName("Net-USB-DP", {autoNames: new Set(["Net-USB-DM"])}));
  const ex = WaffleParts.example(), sheet = ex.documents.find(d => d.kind === "schematic"), defs = new Map(ex.library.map(d => [d.id, d]));
  sheet.items = sheet.items.filter(i => i.kind !== "netlabel"); const refs = sheet.items.filter(i => i.kind === "part"), nums = ex.library.flatMap(d => d.symbol?.pins || []);
  for (const [ref, pin] of [[r => r.ref.replace(/\d+$/, ""), n => n], [() => "", n => n], [r => r.ref, n => "PAD-" + n], [r => r.ref, n => n + " B"], [r => r.ref.replace(/\d+$/, ""), n => "P" + n]]) {
    const P = clone({refs: refs.map(r => r.ref), nums: nums.map(x => x.number)});
    refs.forEach((r, k) => { r.ref = ref(r, k); }); nums.forEach(x => { x.number = pin(String(x.number)); });
    const conn = Waffle.connectivity(sheet, defs); ok(conn.nets.length > 2 && conn.nets.every(n => Waffle.isAutoNetName(n.name, conn)));
    refs.forEach((r, k) => { r.ref = P.refs[k]; }); nums.forEach((x, k) => { x.number = P.nums[k]; });
  }
  sheet.items.push({id: "named", kind: "netlabel", text: "Net-USB-DP", x: 0, y: 0});
  const named = Waffle.connectivity(sheet, defs); ok(!named.autoNames.has("Net-USB-DP") && !Waffle.isAutoNetName("Net-USB-DP", named));
  const f = mutate(a, b => { b.documents[1].items.find(i => i.id === "gndpour").pourIndex = 3; });
  deq([D.compare(a, f).changes.length, D.compare(a, f).stats.suppressed.pourFill], [0, 1]); ok(D.compare(a, design("reimport-new-ids"), {match: ["id"]}).summary.parts.added >= 14);
  a.rules = clone(WaffleProjectRules.book(a));
  const rb = mutate(a, b => { b.rules.list.find(x => x.type === "clearance").gap = .25; b.rules.keys = {...(b.rules.keys || {}), netCurrents: {VIN: 2}}; }), rr2 = D.compare(a, rb);
  ok(find(rr2, "rule.changed", c => c.text === "Rule Clearance: gap 0.2 → 0.25" && c.severity === "mechanical") &&
    find(rr2, "rules.setting", c => c.text === "Rule keys.netCurrents.VIN none → 2"));
  const near = mutate(a, b => { b.documents[1].items.find(i => i.id === "thin").points = [[3.8, 11.12], [9.1, 11.12]]; });
  ok(find(D.compare(a, near, {drc: true}), "drc.new")?.geometry && find(D.compare(near, a, {drc: true}), "drc.fixed") && !find(D.compare(a, near), "drc.new"));
  const mkStack = t => mutate(a, b => {
    b.documents[1].stackup = {version: 1, layers: [{name: "Top", type: "copper", thickness: .035},
      {name: "Core", type: "dielectric", thickness: t}, {name: "Bottom", type: "copper", thickness: .035}]};
  });
  const s1 = mkStack(1.5), s2 = mkStack(1.2); ok(find(D.compare(s1, s2, {validate: false}), "board.stackup", c => /thickness 1\.57 → 1\.27 mm/.test(c.text)));
  const sq = [[0, 0], [9, 0], [9, 9], [0, 9]], flex = clone(s1), st = flex.documents[1].stackup, nm = flex.documents[1].name;
  Object.assign(st, {main: {name: "Rigid", flex: false}, substacks: [{id: "tail", name: "Tail", flex: true, layers: [{name: "Core", type: "dielectric", thickness: .1}]}],
    regions: [{id: "r1", name: "Left", stack: "main", points: sq}, {id: "r2", name: "Right", stack: "tail", points: sq.map(([x, y]) => [x + 9, y])}],
    bends: [{id: "b1", name: "Fold", a: [12, 0], b: [12, 9], angle: 90, radius: 1, width: 0, dynamic: false}],
    stiffeners: [{id: "s1", name: "Plate", side: "Top", material: "FR-4", thickness: .2, points: sq}]});
  for (const [edit, want] of [
    [s => { s.bends[0].angle = -90; }, "Bend line Fold: angle 90° → -90°"], [s => { s.bends[0].a = [13, 0]; s.bends[0].b = [13, 9]; }, "Bend line Fold: moved"],
    [s => { s.bends[0].radius = 2; s.bends[0].width = 3; }, "Bend line Fold: inside radius 1 mm → 2 mm; zone width automatic → 3 mm"],
    [s => { s.bends[0].order = 2; s.bends[0].dynamic = true; }, "Bend line Fold: dynamic; fold order first → 2"],
    [s => { s.bends.push({id: "b2", name: "New", a: [14, 0], b: [14, 9], angle: 45}); }, "Bend line New added"], [s => { delete s.bends; }, "Bend line Fold removed"],
    [s => { s.stiffeners[0].thickness = .3; s.stiffeners[0].side = "Bottom"; }, "Stiffener Plate: side Top → Bottom; thickness 0.2 mm → 0.3 mm"],
    [s => { s.stiffeners[0].points[2] = [8, 8]; }, "Stiffener Plate: new outline"], [s => { s.regions[0].stack = "tail"; }, "Board region Left: substack Rigid → Tail"],
    [s => { s.regions[0].fixed = true; }, "Board region Left: stays flat"], [s => { s.regions[1].name = "End"; }, "Board region End: renamed from Right"],
    [s => { s.substacks[0].layers[0].thickness = .15; }, "Substack Tail: thickness 0.1 → 0.15 mm"], [s => { s.substacks[0].name = "Arm"; }, "Substack Arm: renamed from Tail"],
    [s => { s.main.flex = true; }, "Stack-up of " + nm + " changed: flexible"], [s => { s.drillPairs = [{from: "Top", to: "Bottom"}]; }, "Stack-up of " + nm + " changed: drill pairs"]])
    deq(D.compare(flex, mutate(flex, b => edit(b.documents[1].stackup)), {validate: false}).changes.map(c => c.text), [want]);
  const folded = mutate(flex, b => { Object.assign(b.documents[1].stackup.bends[0], {angle: 45, order: 3}); b.documents[1].stackup.regions[0].stack = "tail"; });
  const shown = WaffleDiffModel.fromEngine(D.compare(flex, folded, {validate: false}), flex, folded);
  deq([shown.map(c => c.fields.map(f => [f.label, f.before, f.after, !!f.hidden])), shown[0].engineGeometry.box],
    [[[["Angle", "90°", "45°", false], ["Fold order", "—", "3", false]], [["Substack", "Rigid", "Tail", false]]], [12, 0, 12, 9]]);
  const hostile = "[x](https://evil.example)<img src=x onerror=alert(1)>*v*", hr = D.compare(a, mutate(a, b => { b.documents[0].items.find(i => i.id === "s-R2").value = hostile; }));
  const md = D.toMarkdown(hr, {title: "T <b>"}), html = D.toHTML(hr, {title: "<script>x</script>"}), j = D.toJSON(hr);
  ok(md.includes("\\[x\\](https:\u200b//evil.example)\\<img src=x onerror=alert(1)\\>\\*v\\*") && !/https:\/\//.test(md.replace(/^.*$/m, "")) && !/(^|[^\\])<(img|b)/.test(md));
  ok(!/<img|<script>x/.test(html) && html.includes("&lt;img src=x onerror=alert(1)&gt;") && html.includes("Content-Security-Policy"));
  deq([j.format, JSON.parse(JSON.stringify(j)).changes[0].after], ["atrium-diff", hostile]); match(D.toMarkdown(D.compare(a, a)), /No design changes/);
  const full = D.toMarkdown(R.reroute, {from: "HEAD", to: "working"}); ok(full.includes("## Routing by net") && full.includes("| VIN |"));
  const old = Waffle.project("Reimport"), root = Waffle.sheet("schematic", "Root"), ch = Waffle.sheet("schematic", "Power");
  const oth = Waffle.sheet("schematic", "Inputs"), brd = Waffle.sheet("pcb", "Board"); old.documents = [root, ch, oth, brd]; old.library = [];
  root.items.push({id: "symbol-old", kind: "sheetsymbol", x: 5, y: 8, w: 12, h: 6, name: "Power", sheet: ch.id, entries: []});
  const zone = (id, rank) => ({id, kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [5, 0], [5, 5]], closed: true, pourIndex: rank});
  const tr = (id, points) => ({id, kind: "track", layer: "Top", net: "VCC", width: .5, points});
  brd.items = [zone("z-first", -5), zone("a-second", -1), tr("z-track", [[1, 1], [2, 1]]), tr("a-track", [[2, 1], [.999996, 1]])];
  const cur = clone(old); for (const d of cur.documents) d.id += "-new";
  const sym = cur.documents[0].items[0]; sym.id = "symbol-new"; sym.sheet = cur.documents[1].id;
  const [f1, s1z, fwd, rev] = cur.documents[3].items; f1.id = "a-first"; s1z.id = "z-second"; fwd.id = "a-forward"; rev.id = "z-reversed";
  const rows = () => WaffleRevisionReview.compare(old, cur, {match: true}).rows;
  deq([rows().length, D.compare(old, cur).summary.total], [0, 0]); sym.sheet = cur.documents[2].id; f1.pourIndex = -3; eq(rows().length, 2);
  fwd.points[1][0] += .01; eq(rows().length, 3); ok(find(D.compare(old, cur), "sheetsymbol.sheet"));
}
{ // Indexed reannotation, pinNets & escalation parity.
  // 1. Reannotation chain + designator reuse + swap parity (reused ref with different value escalates to electrical).
  const defR = {id: "defR", name: "R", prefix: "R", symbol: {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []},
    footprint: {name: "0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.8}], shapes: []}};
  const itemsA = [
    {id: "p1", kind: "part", ref: "R1", def: "defR", value: "10k", x: 0, y: 0, angle: 0},
    {id: "p2", kind: "part", ref: "R2", def: "defR", value: "47k", x: 10, y: 0, angle: 0},
    {id: "p3", kind: "part", ref: "R3", def: "defR", value: "100k", x: 20, y: 0, angle: 0},
    {id: "p4", kind: "part", ref: "R4", def: "defR", value: "1k", x: 30, y: 0, angle: 0},
    {id: "p5", kind: "part", ref: "R5", def: "defR", value: "2k", x: 40, y: 0, angle: 0},
  ];
  // R1 <-> R2 swapped (different values -> electrical), R3 -> R4 (reuses R4 which was 1k -> electrical), R4 -> R99 (free -> cosmetic).
  const itemsB = [
    {id: "p1", kind: "part", ref: "R2", def: "defR", value: "10k", x: 0, y: 0, angle: 0},
    {id: "p2", kind: "part", ref: "R1", def: "defR", value: "47k", x: 10, y: 0, angle: 0},
    {id: "p3", kind: "part", ref: "R4", def: "defR", value: "100k", x: 20, y: 0, angle: 0},
    {id: "p4", kind: "part", ref: "R99", def: "defR", value: "1k", x: 30, y: 0, angle: 0},
    {id: "p5", kind: "part", ref: "R5", def: "defR", value: "2k", x: 40, y: 0, angle: 0},
  ];
  const PA = {format: "atrium", version: 1, name: "re", library: [defR], documents: [{id: "s1", kind: "schematic", name: "S", items: itemsA}]};
  const PB = {format: "atrium", version: 1, name: "re", library: [defR], documents: [{id: "s1", kind: "schematic", name: "S", items: itemsB}]};
  const rr = D.compare(PA, PB, {validate: false});
  ok(find(rr, "part.designatorsSwapped", c => c.severity === "electrical"), "R1<->R2 swap is electrical");
  ok(find(rr, "part.reannotated", c => c.target.afterId === "p3" && c.severity === "electrical" && /was 1k/.test(c.text)), "reused designator R4 escalates");
  ok(find(rr, "part.reannotated", c => c.target.afterId === "p4" && c.severity === "cosmetic"), "unused designator R99 stays cosmetic");

  // 2. pinNets mode on a multi-pin IC (including duplicate pin numbers) keeps first-pin geometry & scales linearly.
  const pins = [], pnA = {}, pnB = {};
  pins.push({number: "1", x: -10, y: 0}, {number: "1", x: 99, y: 99});
  for (let i = 2; i <= 400; i++) pins.push({number: String(i), x: 0, y: i * 2.54});
  for (let i = 1; i <= 400; i++) { pnA[String(i)] = "N" + i; pnB[String(i)] = "N" + i; }
  pnA["3"] = "N1"; pnB["3"] = "N1";
  pnB["1"] = "N2";
  const ic = {id: "ic", name: "IC", prefix: "U", symbol: {pins, shapes: []}};
  const IA = {format: "atrium", version: 1, name: "ic", library: [ic], documents: [{id: "s1", kind: "schematic", name: "S", items: [{id: "u1", kind: "part", ref: "U1", def: "ic", x: 5, y: 5, angle: 0, pinNets: pnA}]}]};
  const IB = {format: "atrium", version: 1, name: "ic", library: [ic], documents: [{id: "s1", kind: "schematic", name: "S", items: [{id: "u1", kind: "part", ref: "U1", def: "ic", x: 5, y: 5, angle: 0, pinNets: pnB}]}]};
  const ric = D.compare(IA, IB, {validate: false, schematicNets: "pinNets"});
  const pinMove = find(ric, "pin.moved");
  ok(pinMove && pinMove.geometry, "pin.moved detected on 400-pin IC");
  // First pin "1" is at (-10, 0) + (5, 5) = (-5, 5), NOT the duplicate at (104, 104).
  ok(pinMove.geometry.box[0] < 0 && pinMove.geometry.box[2] < 0, "duplicate pin number keeps first pin coordinates");

  // 3. Board copper attachment: pour-by-net lookup & spatial escalation only escalate nearby tracks.
  const pcbA = {id: "b1", kind: "pcb", name: "B", items: [
    {id: "u1", kind: "part", ref: "R1", def: "defR", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}},
    {id: "t1", kind: "track", net: "VCC", layer: "Top", width: 0.25, points: [[9.2, 10], [5, 10]]},
    {id: "tFar", kind: "track", net: "SIG", layer: "Top", width: 0.25, points: [[80, 80], [90, 80]]},
    {id: "pg", kind: "polygon", net: "GND", layer: "Top", points: [[9, 8], [13, 8], [13, 12], [9, 12]]},
  ]};
  const pcbB = clone(pcbA);
  pcbB.items[1].points = [[6, 10], [5, 10]]; // pulls t1 off pad 1 (opens VCC!)
  pcbB.items[2].points = [[80, 81], [90, 81]]; // unrelated distant track move
  const rEsc = D.compare(
    {format: "atrium", version: 1, name: "e", library: [defR], documents: [pcbA]},
    {format: "atrium", version: 1, name: "e", library: [defR], documents: [pcbB]},
    {validate: false}
  );
  ok(find(rEsc, "pad.opened", c => c.target.net === "VCC"), "opened VCC pad detected (while GND pad stays attached to its pour)");
  eq(find(rEsc, "pad.opened", c => c.target.net === "GND"), undefined, "GND pad inside polygon pour stays connected");
  eq(find(rEsc, "track.reshaped", c => c.target.afterId === "t1")?.severity, "electrical", "nearby track causing open escalates to electrical");
  eq(find(rEsc, "track.moved", c => c.target.afterId === "tFar")?.severity, "mechanical", "distant track stays mechanical");
  // Extreme coordinate track box outside safeCell range must fall back cleanly without looping.
  const pcbExtA = clone(pcbA), pcbExtB = clone(pcbB);
  pcbExtA.items.push({id: "tExt", kind: "track", net: "SIG", layer: "Top", width: 0.25, points: [[1e17, 0], [1e17, 10]]});
  pcbExtB.items.push({id: "tExt", kind: "track", net: "SIG", layer: "Top", width: 0.25, points: [[1e17, 1], [1e17, 11]]});
  const rExt = D.compare(
    {format: "atrium", version: 1, name: "e", library: [defR], documents: [pcbExtA]},
    {format: "atrium", version: 1, name: "e", library: [defR], documents: [pcbExtB]},
    {validate: false}
  );
  eq(find(rExt, "track.moved", c => c.target.afterId === "tExt")?.severity, "mechanical", "extreme-coordinate track falls back safely");

  // Round 2 regression: pad-to-via touch across a grid cell boundary (cell=2) within o.tolerance (0.0005)
  // must be detected, and NaN coordinates must not crash or trigger slow fallback.
  const defPin = {id: "defPin", name: "P", prefix: "J", footprint: {name: "P", pads: [{number: "1", x: 0, y: 0, w: 0.01, h: 0.0001, layer: "Top"}], shapes: []}};
  const cellBoundaryA = {id: "b1", kind: "pcb", name: "B", items: [
    {id: "j1", kind: "part", ref: "J1", def: "defPin", x: 2.0052, y: 1.0, angle: 0, layer: "Top", pinNets: {"1": "SIG"}},
    {id: "v1", kind: "via", net: "SIG", x: 1.999, y: 1.0, diameter: 0.0018, drill: 0.001},
    {id: "tNan", kind: "track", net: "SIG", layer: "Top", width: 0.2, points: [[NaN, 0], [1, 1]]},
  ]};
  const cellBoundaryB = clone(cellBoundaryA);
  cellBoundaryB.items[1].x = 1.5; // pull via away from pad across cell boundary
  const rBoundary = D.compare(
    {format: "atrium", version: 1, name: "cb", library: [defPin], documents: [cellBoundaryA]},
    {format: "atrium", version: 1, name: "cb", library: [defPin], documents: [cellBoundaryB]},
    {validate: false}
  );
  ok(find(rBoundary, "pad.opened", c => c.target.net === "SIG"), "cross-cell tolerance touch detected before pull-away");
}
require("../support/async-suite.cjs")(async () => {
  const a = base(), b = design("reroute"), s = D.session(a), want = golden(D.compare(a, b));
  deq([golden(s.compare(b)), golden(s.compare(b)), golden(await D.compareAsync(a, b))], [want, want, want]);
  let stop = false; const cancelled = D.compareAsync(a, b, {}, () => !stop); stop = true; eq(await cancelled, null);
  const re = design("reimport-new-ids"); eq(D.match(a, re).items.size, a.documents.reduce((n, d) => n + d.items.length, 0));
  throws(() => WaffleRevisionReview.compare(a, re), /share no document IDs/); ok(WaffleRevisionReview.compare(a, re, {match: true}).rows.every(row => row.status === "Changed"));
  const V = require("../../integrations/vscode/lib/diff.js"); eq(V.engine(), D); match(V.report(a, b, {title: "Board.waffle"}), /## Routing by net/);
  let hasKiCad = true;
  for (const f of ["board-shape", "board-shape-sources", "stackup", "query", "viastack", "rooms", "pcb-pours", "polygon-pour",
    "pcb-text-rich", "pcb-text", "teardrops", "zip", "kicad-export", "import-link", "sexpr", "import-formats", "import-kicad"]) try { load(f); } catch { hasKiCad = false; break; }
  if (hasKiCad) {
    const pcbOnly = p => ({...p, documents: p.documents.filter(d => d.kind === "pcb")});
    const out = WaffleKiCad.exportBoard(a, "amwmqqymcb98cj7osact"), res = WaffleImportFormats.readSet([{name: out.name, bytes: new TextEncoder().encode(out.content)}]);
    const bk = Waffle.project("Imported"); bk.documents = res.flatMap(r => r.documents); bk.library = res.flatMap(r => r.library);
    const rk = D.compare(pcbOnly(a), pcbOnly(bk), {validate: false});
    ok(rk.stats.matched.designator >= a.documents[1].items.filter(i => i.kind === "part").length && rk.changes.filter(c => c.category === "connectivity").length === 0);
  }
  const bn = clone(a); let n = 0;
  for (const d of a.documents) for (const i of d.items) if (d.kind === "pcb") i.sourceRecord = "tracks6/data#" + n++; else i.schSource = n++;
  for (const d of bn.documents) for (const i of d.items) { if (d.kind === "pcb") i.sourceRecord = "tracks6/data#" + (n++ * 7); else i.schSource = n++ * 7; i.id += "-reimported"; }
  const pa = a.documents[1].items.find(i => i.kind === "polygon"), pb = bn.documents[1].items.find(i => i.kind === "polygon");
  if (pa) { pa.name = "GND_L02_P039"; pb.name = "GND_L02_P045"; }
  let r = D.compare(a, bn); ok(r.summary.total === 0 && r.summary.suppressed.metadata >= 10);
  if (pa) { pb.name = "AGND_L02_P045"; ok(find(D.compare(a, bn), "pour.property", c => /name/.test(c.text))); pb.name = "GND_L02_P045"; }
  ok(D.compare(a, bn, {ignoreMetadata: false}).changes.some(c => /sourceRecord|schSource/.test(c.text)));
  const x = base(), y = clone(x), px = x.documents[1].items.find(i => i.kind === "part"), py = y.documents[1].items.find(i => i.id === px.id);
  // How an Altium import read the source is no change of the design.
  {const board = p => p.documents.find(d => d.kind === "pcb"), [u, v] = [clone(x), clone(x)]; for (const k of ["Arc", "Detail", "Flex", "Layer", "Lock", "Meander", "Record", "Union"]) board(v)["source" + k + "Version"] = 1; eq(D.compare(u, v).changes.length, 0);}
  // The signature of a region shape follows its points, which a saved project rounds. The shape itself, and a part's own parameter "sig", are compared.
  {const look = (sig, end = 4, own = "a") => { const p = clone(x), b = p.documents[1]; b.items.push({id: "region-1", kind: "graphic", layer: "Silk", closed: true, fill: true, points: [[0, 0], [4, 0], [4, 4]],
    regionShape: {version: 1, contour: [{kind: "line", a: [0, 0], b: [end, 0]}], cutouts: [], sig}}); b.items.find(i => i.id === px.id).parameters = {sig: own}; return p; };
    deq([D.compare(look("3:aa"), look("3:bb")), D.compare(look("3:aa"), look("3:bb", 3)), D.compare(look("3:aa"), look("3:aa", 4, "b"))].map(d => d.changes.length), [0, 1, 1]);}
  px.sourceRecord = "components6/data#1"; py.sourceRecord = "components6/data#2"; r = D.compare(x, y); deq([r.summary.suppressed.metadata, r.changes.length], [1, 0]);
  py.value = (py.value || "") + "x"; r = D.compare(x, y); ok(r.summary.suppressed.metadata === 1 && r.changes.length >= 1 && !r.changes.some(c => /sourceRecord/.test(c.text)));
  px.schSource = 4; py.schSource = 5; eq(D.compare(x, y).summary.suppressed.metadata, 2);
  const {project: P, d} = denseBoard(160), before = clone(P), after = clone(P), items = after.documents[0].items;
  for (let k = 0; k < items.length; k += 97) { const i = items[k]; if (i.kind === "track") i.width = .3; else if (i.kind === "part") i.x += 1; else if (i.kind === "via") i.drill = .25; }
  const times = []; for (let m = 0; m < 4; m++) { const t = Date.now(); D.compare(before, after, {validate: false}); times.push(Date.now() - t); }
  const all = mutate(P, q => { for (const i of q.documents[0].items) i.net = "EDITED_RAIL"; }), ds = D.session(before);
  D.compare(before, all, {validate: false}); ds.compare(after, {validate: false}); ds.compare(after, {validate: false});
  ok(d.items.length === 25600 && Math.min(...times) < 1000, String(times));
});
