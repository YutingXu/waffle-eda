"use strict";
// PCB editing tools (app/packages/pcb-editing/pcb-edit.js, app/packages/pcb-editing/teardrops.js): flip to the bottom side through
// Gerber, PnP, connectivity and DRC; lock and unions; multi-object editing; Find Similar
// and the selection filter; object snap and HUD (with per-move benchmarks); teardrops;
// the flipped board camera (canvas.js, once integrated).
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "rules", "router", "edit-selection", "smart-guides", "via-fence", "pcb-edit", "teardrops", "sch-author"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("./dense-board.js");
const A = Waffle, B = WaffleBoardEdit, E = WafflePCBEdit, T = WaffleTeardrops;
const now = typeof performance !== "undefined" ? () => performance.now() : () => Date.now();
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, msg + ": " + a + " vs " + b);
const board = p => p.documents.find(d => d.kind === "pcb");
const defsOf = p => new Map(p.library.map(d => [d.id, d]));
const padWorld = (part, defs) => (defs.get(part.def).footprint.pads).map(p => ({n: p.number, at: A.world([p.x, p.y], part), layer: WaffleLayers.padLayer(part, p)}));

// ---------------------------------------------------------------- flip
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
  const u1 = d.items.find(i => i.kind === "part" && defs.get(i.def).footprint.pads.length === 5);
  const j = d.items.find(i => i.kind === "part" && defs.get(i.def).footprint.pads.some(p => p.drill > 0));
  u1.angle = 90; u1.refAt = [1, -2];
  const before = padWorld(u1, defs), origDef = u1.def, libSize = proj.library.length;
  const plan = B.transformPlan(d, defs, [u1.id], {mirror: true});
  assert.deepEqual(plan.parts, [u1.id]); assert.deepEqual(plan.kept, []); assert.equal(plan.problem, null);
  B.applyTransform(d, proj, plan);
  const defs2 = defsOf(proj), after = padWorld(u1, defs2);
  assert.equal(u1.layer, "Bottom"); assert.equal(proj.library.length, libSize + 1);
  assert.equal(defs2.get(u1.def).mirrorOf, origDef);
  for (const [k, p] of before.entries()) {
    close(after[k].at[0], 2 * u1.x - p.at[0], "pad X mirrors about the part origin"); close(after[k].at[1], p.at[1], "pad Y stays");
    assert.equal(after[k].layer, "Bottom", "SMD pads move to bottom copper");
  }
  assert.deepEqual(u1.refAt, [-1, -2]);
  const silk = defs2.get(u1.def).footprint.shapes.find(s => s.style === "silk");
  if (silk) assert.equal(WaffleLayers.shapeLayer(u1, silk), "Bottom silk");
  // Through-hole pads stay multilayer.
  B.flip(d, proj, [j.id]);
  const defs3 = defsOf(proj);
  for (const p of defs3.get(j.def).footprint.pads) assert.equal(WaffleLayers.padLayer(j, p), "Multi");
  // Flipping back returns the original definition and geometry; the mirror is reused.
  B.flip(d, proj, [u1.id]);
  assert.equal(u1.def, origDef); assert.equal(u1.layer, undefined, "Top is the default side: layer is left unset"); assert.equal(u1.angle, 90);
  padWorld(u1, defsOf(proj)).forEach((p, k) => { close(p.at[0], before[k].at[0], "round trip X"); assert.equal(p.layer, "Top"); });
  B.flip(d, proj, [u1.id]); assert.equal(proj.library.length, libSize + 2, "no extra definition on a second flip");
  // Explicit layers swap: paste, mask, silk; text angle negates.
  const fp = {pads: [{number: "1", x: 1, y: 2, w: 1, h: .5, angle: 30, layer: "Top"}], shapes: [
    {kind: "path", points: [[1, 1], [2, 1]], layer: "Top paste"}, {kind: "path", points: [[0, 0], [1, 0]], layer: "Top mask"},
    {kind: "text", x: 2, y: 0, text: "A", angle: 20, layer: "Silk"}]};
  const m = A.pcbMirror.footprint(fp);
  assert.deepEqual([m.pads[0].x, m.pads[0].angle, m.pads[0].layer], [-1, 330, "Bottom"]);
  assert.deepEqual(m.shapes.map(s => s.layer), ["Bottom paste", "Bottom mask", "Bottom silk"]);
  assert.deepEqual(m.shapes[0].points, [[-1, 1], [-2, 1]]); assert.equal(m.shapes[2].angle, 340);
  assert.deepEqual(A.pcbMirror.footprint(m), {...fp, pads: [{...fp.pads[0]}], shapes: fp.shapes.map(s => ({...s}))}, "mirroring twice is the identity");
  // Multi-select flip keeps relative positions (mirrored about the selection centre).
  const two = d.items.filter(i => i.kind === "part").slice(0, 2), xs = two.map(i => i.x), cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  B.flip(d, proj, two.map(i => i.id));
  two.forEach((p, k) => close(p.x, 2 * cx - xs[k], "multi flip mirrors positions"));
  assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
}
// Gerber, pick and place, connectivity and DRC see the bottom part.
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
  const u1 = d.items.find(i => i.kind === "part" && defs.get(i.def).footprint.pads.length === 5);
  const count = (model, l) => model.layers.get(l)?.length || 0;
  const m0 = WaffleFabOutputs.analyse(proj, d.id);
  B.flip(d, proj, [u1.id]);
  const m1 = WaffleFabOutputs.analyse(proj, d.id);
  assert.equal(count(m1, "Bottom paste") - count(m0, "Bottom paste"), 5, "five pads gain bottom paste");
  assert.equal(count(m0, "Top paste") - count(m1, "Top paste"), 5);
  assert.equal(count(m1, "Bottom mask") - count(m0, "Bottom mask"), 5);
  const pnp = WaffleFabOutputs.pickPlace(m1, {pnpUnits: "mm", origin: "absolute", date: new Date(2026, 0, 1)}).content;
  const line = pnp.split("\r\n").find(l => l.startsWith("\"" + u1.ref + "\""));
  assert.match(line, /"BottomLayer"/, "PnP side column");
  const c = WaffleConnectivity.inspect(d, defsOf(proj));
  assert.ok(c.nets.length > 0);
  const r = WaffleRules.drc(d, defsOf(proj), WaffleRules.defaults());
  assert.ok(Array.isArray(r.violations));
}

// ---------------------------------------------------------------- lock and unions
{
  const proj = WaffleParts.example(), d = board(proj), ids = d.items.slice(0, 4).map(i => i.id);
  const lp = B.lockPlan(d, ids, true); assert.equal(lp.ids.length, 4); B.applyLock(d, lp);
  assert.equal(d.items.filter(i => ids.includes(i.id) && A.locks.is(i)).length, 4); assert.equal(B.lockPlan(d, ids, true).ids.length, 0);
  B.applyLock(d, B.lockPlan(d, ids.slice(0, 2), false)); assert.equal(d.items.filter(i => ids.includes(i.id) && A.locks.is(i)).length, 2);
  assert.ok(!("locked" in d.items[0]), "unlock removes the flag");
  const u = B.unionPlan(d, ids.slice(0, 2), "create"); B.applyUnion(d, u);
  assert.ok(B.unionOf(d.items[0])); assert.equal(d.items[1].unionId, d.items[0].unionId);
  B.applyUnion(d, B.unionPlan(d, [ids[0], ids[2]], "add", ids[0])); assert.equal(d.items[2].unionId, d.items[0].unionId);
  // A logo-style group joins whole, and keeps its own group: breaking the union leaves it.
  d.items[5].groupId = "logo-x"; d.items[6].groupId = "logo-x";
  const big = B.unionPlan(d, [ids[0], d.items[5].id], "create"); assert.equal(big.set.length, 5);
  B.applyUnion(d, big); B.applyUnion(d, B.unionPlan(d, [ids[0]], "break"));
  assert.ok(d.items.slice(0, 7).every(i => i.unionId == null)); assert.equal(B.unionPlan(d, [ids[0]], "create").set.length, 0);
  assert.deepEqual([d.items[5].groupId, d.items[6].groupId], ["logo-x", "logo-x"], "breaking a union keeps the logo group");
}

// ---------------------------------------------------------------- multi-edit, Find Similar, selection filter
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
  const tracks = d.items.filter(i => i.kind === "track"), ids = tracks.map(i => i.id);
  const f = E.sharedFields(d, ids); assert.equal(f.kind, "track");
  const width = f.fields.find(x => x.key === "width"); assert.equal(width.value, E.VARIES, "widths differ in the example");
  E.applyField(d, proj, ids, "width", .2); assert.ok(tracks.every(t => t.width === .2));
  assert.equal(E.sharedFields(d, ids).fields.find(x => x.key === "width").value, .2);
  E.applyField(d, proj, ids, "locked", true); assert.ok(tracks.every(A.locks.is));
  const parts = d.items.filter(i => i.kind === "part").slice(0, 3).map(i => i.id);
  E.applyField(d, proj, parts, "side", "Bottom", defs); assert.ok(parts.every(id => d.items.find(i => i.id === id).layer === "Bottom"));
  E.applyField(d, proj, parts, "angle", 450, defsOf(proj)); assert.ok(parts.every(id => d.items.find(i => i.id === id).angle === 90));
  const mixed = E.sharedFields(d, [ids[0], parts[0]]); assert.equal(mixed.kind, null); assert.equal(mixed.kinds.size, 2);
  // Find Similar: same net as a GND track.
  const gnd = tracks.find(t => t.net === "GND");
  const same = E.findSimilar(d, defs, gnd, {net: "same"});
  assert.deepEqual(same.sort(), tracks.filter(t => t.net === "GND").map(t => t.id).sort());
  const diff = E.findSimilar(d, defs, gnd, {net: "different"}); assert.equal(diff.length + same.length, tracks.length);
  assert.equal(E.findSimilar(d, defs, gnd, {}).length, tracks.length, "Any matches every track");
  const vias = d.items.filter(i => i.kind === "via");
  if (vias.length) assert.equal(E.findSimilar(d, defs, vias[0], {diameter: "same"}).length, vias.filter(v => v.diameter === vias[0].diameter).length);
  assert.ok(E.similarProps(d, defs, d.items.find(i => i.kind === "part")).some(p => p.key === "footprint"));
  // Selection filter.
  assert.equal(E.kindOf(gnd), "tracks"); assert.equal(E.kindOf({kind: "graphic", fill: true, layer: "Top"}), "regions"); assert.equal(E.kindOf({kind: "graphic", fill: true, fillRect: true, layer: "Mechanical"}), "fills"); assert.equal(E.kindOf({kind: "graphic", fill: true, layer: "Mechanical"}), "regions"); assert.equal(E.kindOf({kind: "track", layer: "Keep-Out"}), "keepouts"); assert.equal(E.kindOf({kind: "power"}, "schematic"), "power"); assert.equal(E.kindOf({kind: "wire"}, "schematic"), "wires"); assert.equal(E.kindOf({kind: "label"}), "text");
  assert.equal(E.kindOf({kind: "label"}, "schematic"), "text");
  assert.equal(E.kindOf({kind: "textframe"}, "schematic"), "text");
  assert.equal(E.kindOf({kind: "textframe", note: true}, "schematic"), "text");
  E.setFilter("text", false, "schematic"); assert.equal(E.allows({kind: "textframe"}, E.filters.schematic, "schematic"), false);
  E.setFilter("text", true, "schematic"); assert.equal(E.allows({kind: "textframe"}, E.filters.schematic, "schematic"), true);
  E.setFilter("tracks", false); assert.equal(E.allows(gnd), false); E.setFilter("tracks", true); assert.equal(E.allows(gnd), true);
}

{
  const {appFile} = require("../support/app-source-paths.cjs");
  require(appFile("legacy-command-contract.js"));
  require(appFile("kernel/transactions/proposal.js"));require(appFile("kernel/transactions/commit.js"));require(appFile("headless-keeper.js"));
  require(appFile("shell/commands-keymap/commands-headless.js"));
  const project = A.project("Find Similar");
  const doc = board(project);
  doc.items = [
    {id: "layerless", kind: "graphic"},
    {id: "top", kind: "graphic", layer: "Top"},
    {id: "silk", kind: "graphic", layer: "Silk"},
    {id: "absent", kind: "pad"},
    {id: "zero", kind: "pad", drill: 0},
    {id: "positive", kind: "pad", drill: .8},
  ];
  const find = (id, criteria, within_ids) => WaffleCommandsHeadless.run(project, "find_similar",
    {document_id: doc.id, id, criteria, within_ids});
  const layers = find("layerless", {layer: "same"});
  assert.equal(layers.properties.find(p => p.key === "layer").value, "Top");
  assert.deepEqual(layers.ids, ["layerless", "top"]);
  assert.deepEqual(find("top", {layer: "same"}).ids, layers.ids, "the effective layer matches in both directions");
  assert.deepEqual(find("layerless", {layer: "different"}).ids, ["silk"]);
  assert.deepEqual(find("layerless", {layer: "same"}, ["layerless", "silk"]).ids, ["layerless"]);
  for (const [id, drill] of [["absent", ""], ["zero", 0], ["positive", .8]]) {
    const matches = find(id, {drill: "same"});
    assert.equal(matches.properties.find(p => p.key === "drill").value, drill);
    assert.deepEqual(matches.ids, [id], "each drill value is a selectable match criterion");
  }
  assert.deepEqual(find("absent", {drill: "different"}).ids, ["zero", "positive"]);
}

// ---------------------------------------------------------------- object snap and HUD (benchmarks)
{
  const {d, defs} = makeWaffleBenchmarkBoard(160);
  const index = WaffleSpatial.create(d.items, i => i.points ? A.bounds(i.points) : [i.x - 1.5, i.y - 1.5, i.x + 1.5, i.y + 1.5], 4);
  const query = b => index.query(b);
  const via = d.items.find(i => i.kind === "via");
  const s = E.objectSnap(d, defs, [via.x + .05, via.y - .04], {radius: .2, query});
  assert.equal(s.kind, "via"); assert.deepEqual(s.point, [via.x, via.y]);
  assert.equal(E.objectSnap(d, defs, [via.x + .05, via.y], {radius: .2, query, kinds: {vias: false}})?.kind === "via", false);
  const tr = d.items.find(i => i.kind === "track"), v = tr.points[1];
  assert.deepEqual(E.objectSnap(d, defs, [v[0] + .03, v[1]], {radius: .1, query, kinds: {tracks: true}}).point, v);
  const part = d.items.find(i => i.kind === "part"), pad = A.world([defs.get(part.def).footprint.pads[0].x, 0], part);
  const ps = E.objectSnap(d, defs, [pad[0] + .02, pad[1] + .02], {radius: .15, query, kinds: {pads: true}});
  assert.equal(ps.kind, "pad"); close(ps.point[0], pad[0], "pad centre");
  assert.deepEqual(E.objectSnap(d, defs, [.03, .02], {radius: .1, query, kinds: {outline: true}}).point, [0, 0]);
  assert.equal(E.objectSnap(d, defs, [1.1, 1.0], {radius: .01, query}), null);
  // Pads of parts at any angle, mirrored or not: the pads a snap skips in the part's own frame are never
  // the nearest, so the answer is the one that places every pad on the board.
  {
    let seed = 3;
    const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    const parts = d.items.filter(i => i.kind === "part").slice(0, 60).map(q => ({...q, angle: [0, 90, 33.7, 181, 270.5][Math.floor(rnd() * 5)], mirror: rnd() < .4}));
    const all = q => parts, kinds = {pads: true}, found = [0, 0];
    for (let k = 0; k < 3000; k++) {
      const q = parts[Math.floor(rnd() * parts.length)], at = [q.x + (rnd() - .5) * 4, q.y + (rnd() - .5) * 4], radius = [.05, .3, 1, 2.5][k % 4];
      let best = null, d2 = radius * radius;
      for (const i of parts) for (const pad of defs.get(i.def).footprint.pads) {
        const w = A.world([pad.x, pad.y], i), e = (w[0] - at[0]) ** 2 + (w[1] - at[1]) ** 2;
        if (e < d2) { d2 = e; best = {point: w, kind: "pad", id: i.id}; }
      }
      const got = E.objectSnap(d, defs, at, {radius, query: all, kinds});
      assert.deepEqual(got, best, "a pad snap at " + at + " within " + radius);
      found[best ? 1 : 0]++;
    }
    assert.ok(found[0] > 100 && found[1] > 100, "snaps with and without a pad: " + found);
  }
  // What cannot be seen or selected, or is excluded, never attracts the cursor; the object it hides behind
  // does: the same answer as asking every object first and measuring only those that pass.
  {
    let seed = 11;
    const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    const items = d.items.filter(i => i.kind === "via" || i.kind === "track" || i.kind === "part").slice(0, 400);
    const kinds = {vias: true, pads: true, tracks: true, outline: true}, all = () => items, found = [0, 0, 0];
    for (let k = 0; k < 3000; k++) {
      const q = items[Math.floor(rnd() * items.length)], c = q.points ? q.points[0] : [q.x, q.y];
      const at = [c[0] + (rnd() - .5) * 3, c[1] + (rnd() - .5) * 3], radius = [.1, .5, 1.5, 4][k % 4];
      const hidden = new Set(items.filter(() => rnd() < .3).map(i => i.id)), exclude = new Set(items.filter(() => rnd() < .1).map(i => i.id));
      let asked = 0;
      const visible = i => { asked++; return !hidden.has(i.id); }, padVisible = (part, pad) => pad.number !== "1";
      let best = null, d2 = radius * radius;
      const consider = (p, kind, id) => { const e = (p[0] - at[0]) ** 2 + (p[1] - at[1]) ** 2; if (e < d2) { d2 = e; best = {point: [p[0], p[1]], kind, id}; } };
      for (const i of items) {
        if (exclude.has(i.id) || hidden.has(i.id)) continue;
        if (i.kind === "via") consider([i.x, i.y], "via", i.id);
        else if (i.kind === "track") for (const p of i.points) consider(p, "track", i.id);
        else for (const pad of defs.get(i.def).footprint.pads) if (padVisible(i, pad)) consider(A.world([pad.x, pad.y], i), "pad", i.id);
      }
      for (const p of d.outline || []) consider(p, "outline", null);
      const got = E.objectSnap(d, defs, at, {radius, query: all, kinds, visible, padVisible, exclude});
      assert.deepEqual(got, best, "a snap at " + at + " within " + radius);
      found[best ? 1 : 0]++;
      if (asked < items.length - exclude.size) found[2]++;
    }
    assert.ok(found[0] > 100 && found[1] > 100, "snaps with and without a hotspot: " + found);
    assert.ok(found[2] > 2900, "visibility is asked only of the objects that come nearest: " + found[2]);
  }
  let t0 = now(), n = 4000;
  for (let k = 0; k < n; k++) E.objectSnap(d, defs, [(k * 7.3) % 360, (k * 3.1) % 270], {radius: .35, query});
  const snapUs = (now() - t0) / n * 1000;
  t0 = now();
  const vs = [{at: [10, 10], ruleName: "Clearance", title: "Track ↔ Pad"}];
  for (let k = 0; k < n; k++) E.hudLines({pointer: [k % 300, 5], origin: [0, 0], hit: tr, violation: E.nearestViolation(vs, [k % 300, 5], .5)});
  const hudUs = (now() - t0) / n * 1000;
  const lines = E.hudLines({pointer: [3, 1], origin: [1, 2], hit: {kind: "track", width: .25, net: "GND", layer: "Top"}, violation: vs[0], layerName: l => l + " Layer"});
  assert.match(lines[0], /^Δx 2\.000mm/); assert.match(lines[2], /GND · Top Layer/); assert.match(lines[3], /Clearance/);
  console.log("snap " + snapUs.toFixed(1) + " µs/move, HUD text " + hudUs.toFixed(1) + " µs/move on " + d.items.length + " objects");
  assert.ok(snapUs < 500, "object snap stays under 0.5 ms per move");
}

// ---------------------------------------------------------------- teardrops
{
  const d = A.sheet("pcb", "TD"), defs = new Map();
  d.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  d.items.push({id: "v1", kind: "via", x: 5, y: 5, diameter: 1, drill: .4, net: "A", layer: "Multi"},
    {id: "t1", kind: "track", points: [[5, 5], [12, 5]], width: .2, layer: "Top", net: "A"},
    {id: "p1", kind: "pad", x: 12, y: 5, w: 1.6, h: 1.6, layer: "Top", net: "A", shape: "round"},
    {id: "v2", kind: "via", x: 5, y: 12, diameter: 1, drill: .4, net: "B", layer: "Multi"},
    {id: "t2", kind: "track", points: [[5, 12], [12, 12]], width: .2, layer: "Top", net: "B"},
    {id: "x", kind: "via", x: 6.0, y: 12.6, diameter: .5, drill: .25, net: "C", layer: "Multi"});
  const p = T.plan(d, defs, {style: "straight"});
  const onT1 = p.add.filter(i => i.teardropTrack === "t1");
  assert.equal(onT1.length, 2, "via and pad ends of t1 get teardrops");
  assert.ok(onT1.every(i => i.kind === "graphic" && i.fill && i.net === "A" && i.layer === "Top" && i.teardrop && i.groupId.startsWith("teardrop:")));
  assert.equal(onT1.find(i => i.teardropAnchor === "v1").points.length, 4, "straight teardrops are quads");
  assert.ok(p.skipped.some(s => s.track === "t2"), "a teardrop that would break clearance to net C is skipped");
  T.apply(d, p);
  // delete_items and move_component (sch-author.js) leave no teardrop or length tuning of a track that is gone.
  {
    const cut = A.clone(d), project = {library: [], documents: [cut]};
    cut.lengthTuning = {version: 1, meanders: [{id: "m1", source: {trackId: "t1"}}, {id: "m2", source: {trackId: "t2"}}]};
    WaffleCommit.run(WaffleHeadlessKeeper.inPlace(project, WaffleProposal.changedDocuments), () => WaffleSchAuthor.deleteItems(project, {document: cut.id, ids: ["t1"]}));
    assert.ok(!cut.items.some(i => i.id === "t1" || i.teardropTrack === "t1"));
    assert.deepEqual(cut.lengthTuning.meanders.map(m => m.id), ["m2"]);
  }
  const n = d.items.filter(T.isTeardrop).length;
  // Regeneration replaces, never stacks.
  const again = T.plan(d, defs, {style: "curved"}); assert.equal(again.remove.length, n); T.apply(d, again);
  assert.equal(d.items.filter(T.isTeardrop).length, again.add.length); assert.ok(d.items.find(T.isTeardrop).points.length > 4, "curved outline");
  // Selection scope and removal.
  assert.equal(T.plan(d, defs, {scope: "selection", selection: ["p1"]}).add.length, 1);
  T.apply(d, T.removePlan(d, {scope: "selection", selection: ["t1"]})); assert.equal(d.items.filter(T.isTeardrop).length, again.add.length - 2);
  T.apply(d, T.removePlan(d)); assert.equal(d.items.filter(T.isTeardrop).length, 0);
  // T junctions.
  d.items.push({id: "t3", kind: "track", points: [[8, 5], [8, 9]], width: .15, layer: "Top", net: "A"});
  assert.ok(T.plan(d, defs, {tjunctions: true}).add.some(i => i.teardropTrack === "t3"));
  // Where two same-net tracks run under the end, the first in board order is the anchor (a narrower
  // one does not count); a selection that names only the later one picks it.
  {
    const j = {...d, items: [...d.items, {id: "u0", kind: "track", points: [[22, 30], [38, 30]], width: .1, layer: "Top", net: "A"}, {id: "u1", kind: "track", points: [[20, 30], [40, 30]], width: .3, layer: "Top", net: "A"},
      {id: "u2", kind: "track", points: [[25, 30], [35, 30]], width: .3, layer: "Top", net: "A"}, {id: "u3", kind: "track", points: [[30, 34], [30, 30]], width: .15, layer: "Top", net: "A"}]};
    const at = o => T.plan(j, defs, {tjunctions: true, ...o}).add.find(i => i.teardropTrack === "u3")?.teardropAnchor;
    assert.equal(at({}), "u1@30,30");
    assert.equal(at({scope: "selection", selection: ["u2"]}), "u2@30,30");
  }
  // T-junction search on the dense board: each free track end reads only the segments in its grid cells
  // (every same-net segment of the board before: 33,003,785 nearSegment calls at 4,883 tracks).
  {
    const {d: big, defs: bigDefs} = makeWaffleBenchmarkBoard(40), tracks = big.items.filter(i => i.kind === "track");
    for (const t of tracks) t.net = "N" + (t.id.length % 3);
    for (let k = 0; k < tracks.length; k += 7) {
      const t = tracks[k], m = [(t.points[0][0] + t.points[1][0]) / 2, (t.points[0][1] + t.points[1][1]) / 2];
      big.items.push({id: "stub" + k, kind: "track", layer: t.layer, net: t.net, width: Math.min(t.width, .15), points: [[m[0] + 1.5, m[1] + 1.5], m]});
    }
    let calls = 0; const near = A.nearSegment;
    A.nearSegment = (...a) => (calls++, near(...a));
    let p; try { p = T.plan(big, bigDefs, {tjunctions: true, clearance: false}); } finally { A.nearSegment = near; }
    const junctions = p.add.filter(i => String(i.teardropAnchor).includes("@")).length;
    assert.equal(junctions, Math.ceil(tracks.length / 7), "a teardrop at every stub");
    assert.ok(calls <= 2 * junctions, calls + " nearSegment calls for " + junctions + " junctions");
  }
  // Gerber: teardrops plot as conductor regions on the track's layer.
  const proj = A.project("td", []); proj.documents = [d]; T.apply(d, T.plan(d, defs, {}));
  const model = WaffleFabOutputs.analyse(proj, d.id);
  assert.ok(model.layers.get("Top").some(f => f.t === "region" && f.fn === "Conductor"));
  assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
  // DRC raises no false violations for them (same net).
  const r = WaffleRules.drc(d, defs, WaffleRules.defaults());
  assert.ok(!r.violations.some(v => /teardrop/i.test(v.title || "")));
}
// Teardrops are copper (Waffle.keepoutBlocks kind "copper"): a track-only keep-out lets one through, a
// copper keep-out stops it, across its outline (big), touching it (small) or lying wholly inside it
// clear of the outline (inside: only the interior check sees it). The DRC
// (WafflePCBDraw.keepoutViolations) finds no teardrop in a keep-out.
{
  require(require("../support/app-source-paths.cjs").appFile("pcb-draw.js"));
  const run = (points, restrictions, diameter = 1, width = .2) => {
    const d = A.sheet("pcb", "TD"); d.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    d.items.push({id: "v1", kind: "via", x: 5, y: 5, diameter, drill: .4, net: "A", layer: "Multi"},
      {id: "t1", kind: "track", points: [[5, 5], [12, 5]], width, layer: "Top", net: "A"},
      {id: "ko", kind: "graphic", layer: "Top", keepout: true, width: 0, closed: true, fill: true, points, keepoutRestrictions: restrictions});
    const p = T.plan(d, defs0, {style: "straight"}); T.apply(d, p);
    assert.deepEqual(WafflePCBDraw.keepoutViolations(d, defs0, {limit: Infinity}).filter(v => p.add.some(a => a.id === v.id)), [], "no teardrop in a keep-out");
    return p.add.length;
  };
  const defs0 = new Map(), bits = A.keepoutBits;
  for (const [name, pts] of [["big", [[5.3, 4], [7, 4], [7, 6], [5.3, 6]]], ["small", [[5.9, 4.8], [6.1, 4.8], [6.1, 4.88], [5.9, 4.88]]]]) {
    assert.equal(run(pts, bits.track), 1, name + ": a track-only keep-out lets the teardrop through");
    assert.equal(run(pts, bits.copper), 0, name + ": a copper keep-out stops the teardrop");
  }
  const inside = [[6.5, 5.5], [7, 5.5], [7, 5.8], [6.5, 5.8]];
  assert.equal(run(inside, bits.via, 3, .5), 1, "inside: a via-only keep-out lets the teardrop through");
  assert.equal(run(inside, bits.copper, 3, .5), 0, "inside: a copper keep-out stops the teardrop");
}

// ---------------------------------------------------------------- flipped board camera (canvas.js after integration)
{
  globalThis.document = globalThis.document || undefined;
  try { require("../../app/shell/canvas-host/canvas.js"); } catch {}
  const C = globalThis.WaffleCanvas;
  if (C?.create) {
    const stub = new Proxy({}, {get: (t, k) => k in t ? t[k] : typeof k === "string" && /^(fill|stroke|line|font|text|global)/.test(k) && !/^(fill|stroke)(Rect|Text)?$/.test(k) ? undefined : () => ({width: 0})});
    const canvas = {width: 0, height: 0, getContext: () => stub, getBoundingClientRect: () => ({width: 400, height: 300, left: 0, top: 0})};
    const v = C.create(canvas);
    if (v.setFlipped) {
      const d = A.sheet("pcb", "F"); d.outline = [[0, 0], [10, 0], [10, 10], [0, 10]];
      v.fit(d, new Map());
      const p = [3, 4], s0 = v.worldToScreen(p);
      v.setFlipped(true);
      const s1 = v.worldToScreen(p);
      close(s1[0], 400 - s0[0], "flipped X mirrors about the view centre"); close(s1[1], s0[1], "Y unchanged");
      const back = v.screenToWorld(s1); close(back[0], 3, "round trip X"); close(back[1], 4, "round trip Y");
      v.pan(10, 0); close(v.worldToScreen(p)[0], s1[0] + 10, "panning follows the pointer when flipped");
      assert.equal(v.camera().flipped, true); v.restoreCamera({...v.camera(), flipped: false}); assert.equal(v.flipped(), false);
      console.log("flipped camera ok");
    } else console.log("canvas.js not yet integrated: flipped camera skipped");
  }
}

// ================================================================ regressions
const inPoly = (p, pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const a = pts[i], b = pts[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
const tdBoard = (R, w) => {
  const d = A.sheet("pcb", "x"); d.outline = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
  d.items.push({id: "p", kind: "pad", x: 0, y: 0, w: 2 * R, h: 2 * R, shape: "round", layer: "Top", net: "A"},
    {id: "t", kind: "track", points: [[0, 0], [15, 0]], width: w, layer: "Top", net: "A"});
  return d;
};
// 1. A teardrop never covers another net's via, even one wholly inside it; DRC and
// connectivity see filled copper as filled.
{
  for (const [R, w, len, wid, at, dia] of [[3, .2, 150, 100, [3.46, .61], .55], [4, .25, 100, 100, [4.52, .7], .67], [2, .2, 100, 90, [2.25, .38], .13]]) {
    const d = tdBoard(R, w), free = T.plan(d, new Map(), {length: len, width: wid}).add[0];
    assert.ok(inPoly(at, free.points), "the probe point lies inside the teardrop");
    d.items.push({id: "v", kind: "via", x: at[0], y: at[1], diameter: dia, drill: dia / 2, net: "B"});
    const p = T.plan(d, new Map(), {length: len, width: wid});
    assert.equal(p.add.length, 0, "no teardrop over a net-B via inside its area (pad Ø" + 2 * R + ")");
    assert.ok(p.skipped.some(k => k.reason === "clearance"));
    // The same copper placed by hand: DRC flags it and connectivity reports the short.
    d.items.push({...free, id: "td"});
    const drc = WaffleRules.drc(d, new Map(), WaffleRules.defaults());
    assert.ok(drc.violations.some(v => v.type === "clearance" && [v.id, v.otherId].includes("td") && [v.id, v.otherId].includes("v")), "DRC checks the filled area");
    assert.ok(drc.violations.some(v => v.type === "short"), "the short is reported");
    assert.equal(WaffleConnectivity.inspect(d, new Map()).shorts.length, 1, "connectivity treats the teardrop as filled area");
  }
  // A filled copper graphic near another net: clearance measured to the real outline.
  const d = A.sheet("pcb", "g"); d.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  d.items.push({id: "g", kind: "graphic", points: [[2, 2], [8, 2], [8, 3], [3, 3], [3, 8], [2, 8]], closed: true, fill: true, width: 0, layer: "Top", net: "A"},
    {id: "tb", kind: "track", points: [[3.1, 3.1], [3.1, 7]], width: .1, layer: "Top", net: "B"}, {id: "tc", kind: "track", points: [[5, 5], [7, 5]], width: .1, layer: "Top", net: "C"});
  const v = WaffleRules.drc(d, new Map(), WaffleRules.defaults()).violations.filter(x => x.type === "clearance");
  assert.ok(v.some(x => [x.id, x.otherId].includes("tb")), "a track 0.05 mm from an L-shaped fill is flagged");
  assert.ok(!v.some(x => [x.id, x.otherId].includes("tc")), "the concave notch of the fill is not copper");
}
// Fuzz: dense random boards, teardrops checked by an independent exact checker
// (point-in-polygon and edge distances), so the planner can never place a violating one.
{
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const segDist = (p, a, b) => A.nearSegment(p, a, b);
  const segSeg = (a, b, c, d) => { const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]); if (o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0) return 0; return Math.min(segDist(a, c, d), segDist(b, c, d), segDist(c, a, b), segDist(d, a, b)); };
  const gapTo = (poly, ob) => {
    if (ob.kind === "via" || ob.kind === "pad") { const c = [ob.x, ob.y], r = (ob.diameter || ob.w) / 2; if (inPoly(c, poly)) return -1; let m = Infinity; for (let i = 0; i < poly.length; i++) m = Math.min(m, segDist(c, poly[i], poly[(i + 1) % poly.length])); return m - r; }
    let m = Infinity; for (let k = 1; k < ob.points.length; k++) { if (inPoly(ob.points[k - 1], poly)) return -1; for (let i = 0; i < poly.length; i++) m = Math.min(m, segSeg(ob.points[k - 1], ob.points[k], poly[i], poly[(i + 1) % poly.length])); }
    return m - ob.width / 2;
  };
  let drops = 0, bad = 0, interiorProbes = 0;
  const t0 = now();
  for (let b = 0; b < 60; b++) {
    const d = A.sheet("pcb", "f" + b); d.outline = [[-1, -1], [31, -1], [31, 31], [-1, 31]];
    for (let k = 0; k < 18; k++) {
      const x = 2 + rnd() * 26, y = 2 + rnd() * 26, R = .4 + rnd() * 1.8, net = "N" + k, ang = rnd() * Math.PI * 2, L = 2 + rnd() * 4, off = (rnd() - .5) * R * .8;
      const n = [-Math.sin(ang), Math.cos(ang)], s = [x + n[0] * off, y + n[1] * off];
      d.items.push(rnd() < .5 ? {id: "a" + k, kind: "via", x, y, diameter: 2 * R, drill: R * .6, net} : {id: "a" + k, kind: "pad", x, y, w: 2 * R, h: 2 * R, shape: "round", layer: "Top", net},
        {id: "t" + k, kind: "track", points: [s, [s[0] + Math.cos(ang) * L, s[1] + Math.sin(ang) * L]], width: .1 + rnd() * .3, layer: "Top", net});
    }
    // Small other-net vias scattered everywhere, many inside where teardrops would go.
    for (let k = 0; k < 140; k++) d.items.push({id: "o" + k, kind: "via", x: rnd() * 30, y: rnd() * 30, diameter: .2 + rnd() * .3, drill: .1, net: "X" + (k % 9)});
    const p = T.plan(d, new Map(), {style: rnd() < .5 ? "curved" : "straight", length: 100 + rnd() * 100, width: 60 + rnd() * 30});
    for (const td of p.add) {
      drops++;
      for (const ob of d.items) {
        if (ob.kind === "graphic" || (ob.net || "") === td.net) continue;
        const g = gapTo(td.points, ob);
        if (g < 0) interiorProbes++;
        if (g < .2 - 1e-6) { bad++; break; }
      }
    }
    // Teardrops from one plan also keep clearance to each other (different nets).
    for (const a of p.add) for (const c of p.add) if (a.net < c.net && a.points.some(q => inPoly(q, c.points))) bad++;
  }
  console.log("teardrop fuzz: " + drops + " teardrops on 60 dense boards, " + bad + " clearance violations (independent check) in " + Math.round(now() - t0) + " ms");
  assert.ok(drops > 200, "the fuzz places teardrops");
  assert.equal(bad, 0, "no teardrop violates clearance");
}
// Fuzz on an autorouted dense board, checked with tests/pcb/autorouter.cjs's independent copper
// extraction (copperOf) and exact polygon gaps.
{
  const H = require("./autorouter.cjs"), {d, defs} = H.routingBoard({width: 70, height: 55, ics: 5, passives: 50, headers: 2, seed: 3});
  H.routeAndCheck(d, defs, {});
  assert.equal(H.clearanceViolations(d, defs, null).length, 0, "the routed board starts clean");
  const p = T.plan(d, defs, {length: 150, width: 100}), need = .2;
  const idx = n => n === "Top" ? 0 : n === "Bottom" ? 32 : +(/^Inner (\d+)$/.exec(n) || [0, -1])[1];
  const cross = (a, b, c, e) => { const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])); return o(a, b, c) * o(a, b, e) < 0 && o(c, e, a) * o(c, e, b) < 0; };
  const objs = H.copperOf(d, defs, null);
  let bad = 0;
  for (const td of p.add) {
    const li = idx(td.layer), P = td.points, edges = P.map((q, i) => [q, P[(i + 1) % P.length]]);
    for (const o of objs) {
      if (o.net === td.net || o.hi < li || o.lo > li) continue;
      const oe = o.pts.length === 1 ? [[o.pts[0], o.pts[0]]] : o.pts.length === 2 ? [[o.pts[0], o.pts[1]]] : o.pts.map((q, i) => [q, o.pts[(i + 1) % o.pts.length]]);
      let g = o.pts.some(q => inPoly(q, P)) ? -1 : Infinity;
      for (const [a, b] of edges) for (const [c, e] of oe) { if (g < 0) break; if (cross(a, b, c, e)) g = -1; else g = Math.min(g, A.nearSegment(a, c, e), A.nearSegment(b, c, e), A.nearSegment(c, a, b), A.nearSegment(e, a, b)); }
      if (g - o.r < need - 1e-6) { bad++; break; }
    }
  }
  T.apply(d, p);
  const ids = new Set(p.add.map(i => i.id)), drc = WaffleRules.drc(d, defs, d.rules || WaffleRules.defaults(), {types: ["clearance"]});
  const drcBad = drc.violations.filter(v => ids.has(v.id) || ids.has(v.otherId)).length;
  console.log("dense routed board: " + p.add.length + " teardrops, " + bad + " violations (autorouter.cjs copperOf, exact), " + drcBad + " DRC violations");
  assert.ok(p.add.length > 300); assert.equal(bad, 0); assert.equal(drcBad, 0);
}
// 2. A mirrored definition never goes stale: settle regenerates it under the same id.
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
  const [r1, r2] = d.items.filter(i => i.kind === "part" && /^R[12]$/.test(i.ref));
  assert.equal(r1.def, r2.def, "R1 and R2 share a definition");
  B.flip(d, proj, [r1.id]);
  const mirrorId = r1.def, orig = proj.library.find(x => x.id === r2.def);
  assert.deepEqual(B.settle(d, proj).mirrors, [], "nothing stale after a flip");
  assert.equal(B.mirrorsStale(proj), false);
  const w0 = orig.footprint.pads[0].w; orig.footprint.pads[0].w = w0 + .5;
  assert.equal(B.mirrorsStale(proj), true);
  const r = B.settle(d, proj);
  assert.equal(r.mirrors.length, 1, "the edit to the original is detected");
  assert.equal(r1.def, mirrorId, "the bottom part keeps its definition id");
  assert.equal(defsOf(proj).get(r1.def).footprint.pads[0].w, w0 + .5, "bottom pads follow the original");
  // Flipping a sibling when nothing is stale rewrites no other part.
  const plan = B.transformPlan(d, defsOf(proj), [r2.id], {mirror: true}); B.applyTransform(d, proj, plan, defsOf(proj));
  assert.deepEqual(plan.refreshed, [], "no silent rewrite of other bottom parts");
  B.flip(d, proj, [r2.id]);
  orig.footprint.pads[0].w = w0;
  const plan2 = B.transformPlan(d, defsOf(proj), [r2.id], {mirror: true}); B.applyTransform(d, proj, plan2, defsOf(proj));
  assert.equal(plan2.refreshed.length, 1, "a stale mirror refreshed by a flip is reported");
  assert.equal(defsOf(proj).get(r1.def).footprint.pads[0].w, w0);
  // Fab output sees the current pads.
  orig.footprint.pads[0].w = w0 + .3; B.settle(d, proj);
  assert.equal(defsOf(proj).get(r1.def).footprint.pads[0].w, w0 + .3);
}
// 3. L during a drag with drag re-route: the session restarts on the flipped pads; no
// track lands on another pin, and nothing shorts that the plain move and flip do not.
{
  const S = WaffleEditSelection, R = WaffleRouter;
  const header = () => {
    const d = A.sheet("pcb", "B"); d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    const proj = A.project("t", []); proj.documents = [d];
    proj.library = [{id: "hdr", name: "HDR", footprint: {name: "HDR2", pads: [{number: "1", x: -1.27, y: 0, w: 1.6, h: 1.6, drill: .9, shape: "round"}, {number: "2", x: 1.27, y: 0, w: 1.6, h: 1.6, drill: .9, shape: "round"}], shapes: []}}];
    d.items.push({id: "J", kind: "part", def: "hdr", ref: "J1", x: 20, y: 15, angle: 0, pinNets: {"1": "A", "2": "B"}},
      {id: "va", kind: "via", x: 10, y: 15, diameter: .6, drill: .3, net: "A"}, {id: "vb", kind: "via", x: 30, y: 15, diameter: .6, drill: .3, net: "B"},
      {id: "ta", kind: "track", points: [[18.73, 15], [10, 15]], width: .25, layer: "Top", net: "A"},
      {id: "tb", kind: "track", points: [[21.27, 15], [30, 15]], width: .25, layer: "Top", net: "B"});
    return {proj, d, ref: "J1"};
  };
  const example = () => { const proj = WaffleParts.example(); return {proj, d: board(proj), ref: "U1"}; };
  const dragFlip = (make, delta, flip) => {
    const {proj, d, ref} = make(); let defs = defsOf(proj);
    const u = d.items.find(i => i.ref === ref);
    if (flip === "static") { u.x += delta[0]; u.y += delta[1]; B.applyTransform(d, proj, B.transformPlan(d, defs, [u.id], {mirror: true, about: "each"}), defs); }
    else {
      let sess = R.dragSession(d, defs, [u.id], {project: proj, revision: 1}), tr = S.translation(d, defs, [u], () => []);
      tr.apply(delta[0] / 2, delta[1] / 2); sess.move([delta[0] / 2, delta[1] / 2]);
      B.applyTransform(d, proj, B.transformPlan(d, defs, [u.id], {mirror: true, about: "each"}), defs); defs = defsOf(proj);
      sess = sess.restart(d, defs);
      tr.apply(...delta); sess.move(delta); R.apply(d, sess.commit());
    }
    const all = defsOf(proj), c = WaffleConnectivity.inspect(d, all);
    const pads = all.get(u.def).footprint.pads.map(p => ({at: A.world([p.x, p.y], u), net: u.pinNets?.[p.number]}));
    const wrong = d.items.filter(i => i.kind === "track").flatMap(t => [t.points[0], t.points.at(-1)].filter(q => pads.some(p => Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) < 1e-3 && p.net !== t.net)));
    return {shorts: c.shorts.length, airwires: c.airwires.length, wrong: wrong.length};
  };
  for (const delta of [[0, 4], [0, .5], [3, 0]]) {
    const r = dragFlip(header, delta, "drag");
    assert.deepEqual(r, {shorts: 0, airwires: 0, wrong: 0}, "through-hole header: tracks re-route to their own pins on the flipped part " + delta);
  }
  for (const delta of [[2, 0], [0, -3], [1, 1]]) {
    const r = dragFlip(example, delta, "drag"), base = dragFlip(example, delta, "static");
    assert.equal(r.wrong, 0, "no track ends on another pin of the flipped U1");
    assert.ok(r.shorts <= base.shorts, "re-route adds no short beyond the placement itself " + delta);
    assert.equal(r.airwires, base.airwires, "the SMD pins on the far side show as airwires (opens the ratsnest reports)");
  }
}
// 4. Off-centre track entry: the teardrop is built on the track's own line.
{
  const d = A.sheet("pcb", "o"); d.outline = [[-5, -5], [10, -5], [10, 5], [-5, 5]];
  d.items.push({id: "p", kind: "pad", x: 0, y: 0, w: 1.6, h: 1.6, shape: "round", layer: "Top", net: "A"},
    {id: "t", kind: "track", points: [[0, .38], [5, .38]], width: .15, layer: "Top", net: "A"});
  const td = T.plan(d, new Map(), {}).add[0];
  assert.ok(td, "the teardrop is added");
  const far = Math.max(...td.points.map(p => p[0])), tail = td.points.filter(p => p[0] > far - 1e-9).map(p => p[1]).sort();
  assert.deepEqual(tail.map(y => +y.toFixed(4)), [.305, .455], "the tail ends exactly on the track's edges (no spur)");
  assert.ok(inPoly([1.0, .38], td.points), "the track centreline runs inside the teardrop");
  assert.ok(td.points.every(p => Math.hypot(p[0], p[1]) <= .8 + 1e-6 || p[0] > 0), "the flanks start inside the land");
}
// 4b. A track that ends anywhere inside a via land gets a teardrop, not only near its centre:
// 0.3 mm short of or beside the centre of a 1 mm via, and the result is not stale.
for (const [end, from] of [[[9.7, 10], [5, 10]], [[10, 10.3], [5, 10.3]]]) {
  const d = A.sheet("pcb", "o"); d.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  d.items.push({id: "v", kind: "via", x: 10, y: 10, diameter: 1, drill: .5, layer: "Multi", net: "A"},
    {id: "t", kind: "track", points: [from, end], width: .15, layer: "Top", net: "A"});
  const p = T.plan(d, new Map(), {});
  assert.equal(p.add.length, 1, "a track end 0.3 mm from the via centre gets a teardrop " + end);
  assert.ok(p.add[0].points.every(q => Math.hypot(q[0] - 10, q[1] - 10) <= .5 + 1e-6 || q[0] < 10 - 1e-9), "the flanks start inside the land");
  T.apply(d, p);
  assert.deepEqual(WaffleRules.staleTeardrops(d, new Map()), [], "the teardrop is current");
}
// 5. Teardrop lifecycle: stale teardrops are found, flagged by DRC and removed by settle.
{
  const fresh = () => {
    const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
    T.apply(d, T.plan(d, defs, {}));
    return {proj, d, defs, n: d.items.filter(T.isTeardrop).length};
  };
  { const {proj, d, n} = fresh(); assert.ok(n > 10); assert.deepEqual(WaffleRules.staleTeardrops(d, defsOf(proj)), [], "fresh teardrops are not stale"); assert.deepEqual(B.settle(d, proj).teardrops, []); }
  { // Delete a track: its teardrops go with it.
    const {proj, d, n} = fresh(), td = d.items.find(T.isTeardrop), track = td.teardropTrack;
    d.items = d.items.filter(i => i.id !== track);
    const gone = B.settle(d, proj).teardrops;
    assert.ok(gone.length >= 1 && d.items.filter(T.isTeardrop).every(i => i.teardropTrack !== track));
    assert.equal(d.items.filter(T.isTeardrop).length, n - gone.length);
  }
  { // Move a part: its teardrops are stale.
    const {proj, d} = fresh(), part = d.items.find(i => i.kind === "part" && d.items.some(t => T.isTeardrop(t) && String(t.teardropAnchor).startsWith(i.id + ":")));
    part.x += 3;
    const stale = WaffleRules.staleTeardrops(d, defsOf(proj));
    assert.ok(stale.length && stale.every(s => /moved|track/.test(s.reason)));
    // DRC reports stale teardrops (a locked one survives settle and stays flagged).
    const lockedId = stale[0].id; d.items.find(i => i.id === lockedId).locked = true;
    B.settle(d, proj);
    assert.deepEqual(d.items.filter(i => T.isTeardrop(i) && WaffleRules.staleTeardrops(d, defsOf(proj)).some(s => s.id === i.id)).map(i => i.id), [lockedId]);
    const drc = WaffleRules.drc(d, defsOf(proj), WaffleRules.defaults());
    assert.ok(drc.violations.some(v => v.id === lockedId && v.stale), "DRC flags the stale teardrop");
  }
  { // Net and layer changes on tracks leave no teardrop on the old net (no short through it).
    const {proj, d} = fresh(), tracks = d.items.filter(i => i.kind === "track" && i.net === "VIN").map(i => i.id);
    E.applyField(d, proj, tracks, "net", "RENAMED"); B.settle(d, proj);
    const shorts = WaffleConnectivity.inspect(d, defsOf(proj)).shorts;
    const bare = {...d, items: d.items.filter(i => !T.isTeardrop(i))};
    assert.deepEqual(shorts.map(x => x.nets), WaffleConnectivity.inspect(bare, defsOf(proj)).shorts.map(x => x.nets), "no extra short through a teardrop left on the old net");
    assert.ok(!d.items.some(i => T.isTeardrop(i) && i.net === "VIN" && tracks.includes(i.teardropTrack)));
    const top = d.items.filter(i => i.kind === "track" && i.layer === "Top").map(i => i.id);
    E.applyField(d, proj, top, "layer", "Bottom"); B.settle(d, proj);
    assert.deepEqual(WaffleRules.staleTeardrops(d, defsOf(proj)), []);
  }
  { // Flipping a part removes its top-side teardrops.
    const {proj, d} = fresh(), part = d.items.find(i => i.ref === "U1");
    B.flip(d, proj, [part.id]); B.settle(d, proj);
    assert.ok(!d.items.some(i => T.isTeardrop(i) && String(i.teardropAnchor).startsWith(part.id + ":") && i.layer === "Top"));
  }
}
// 6. Unions keep fence, logo and teardrop groups.
{
  const d = A.sheet("pcb", "u"), VF = WaffleViaFence;
  d.items.push({id: "f1", kind: "via", x: 1, y: 1, diameter: .5, drill: .25, net: "GND", groupId: "fence:F"},
    {id: "f2", kind: "via", x: 2, y: 1, diameter: .5, drill: .25, net: "GND", groupId: "fence:F"},
    {id: "a", kind: "track", points: [[0, 0], [1, 0]], width: .2, layer: "Top", net: "A"},
    {id: "b", kind: "track", points: [[0, 2], [1, 2]], width: .2, layer: "Top", net: "A"},
    {id: "lg", kind: "graphic", points: [[5, 5], [6, 5], [5, 6]], closed: true, fill: true, width: 0, layer: "Silk", groupId: "logo-1"});
  const fenceOf = () => d.items.filter(i => i.kind === "via").map(i => VF.fenceOfItem(i));
  const before = fenceOf();
  B.applyUnion(d, B.unionPlan(d, ["a", "f1", "lg"], "create"));
  assert.deepEqual(fenceOf(), before, "fence membership survives a union");
  assert.ok(d.items.find(i => i.id === "f2").unionId, "the whole fence joins (no split)");
  B.applyUnion(d, B.unionPlan(d, ["a"], "break"));
  assert.equal(d.items.find(i => i.id === "lg").groupId, "logo-1", "breaking the union keeps the logo group");
  assert.deepEqual(fenceOf(), before);
  B.applyUnion(d, B.unionPlan(d, ["a", "b"], "create"));
  B.applyUnion(d, B.unionPlan(d, ["a", "f1"], "add", "a"));
  assert.deepEqual(d.items.filter(i => i.groupId === "fence:F").map(i => i.id), ["f1", "f2"], "union-add does not split the fence");
  assert.ok(d.items.filter(i => i.groupId === "fence:F").every(i => i.unionId === d.items.find(x => x.id === "a").unionId));
  assert.deepEqual(B.mates(d, d.items.find(i => i.id === "b")).map(i => i.id).sort(), ["a", "b", "f1", "f2"], "clicking a member selects the union and the whole fence");
  const proj = A.project("u", []); proj.documents = [d]; assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))), "unionId is a valid field");
  // Documents from earlier builds: a groupId "union:…" still reads and breaks.
  const old = A.sheet("pcb", "o"); old.items.push({id: "x", kind: "via", x: 0, y: 0, groupId: "union:old"}, {id: "y", kind: "via", x: 1, y: 0, groupId: "union:old"});
  assert.ok(B.unionOf(old.items[0])); B.applyUnion(old, B.unionPlan(old, ["x"], "break")); assert.ok(old.items.every(i => i.groupId == null && i.unionId == null));
}
// 7, 8. Locks: align plans report locked movers (the editor asks first); teardrop and via
// fence regeneration keep locked members.
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj);
  const parts = d.items.filter(i => i.kind === "part").map(i => i.id);
  for (const p of d.items.filter(i => i.kind === "part")) p.locked = true;
  const plan = WaffleGuides.align(d, defs, parts, "top");
  assert.ok(plan.moves.length > 0); assert.deepEqual(plan.locked.sort(), plan.moves.map(m => m.id).sort(), "every locked mover is reported");
  assert.deepEqual(WaffleGuides.distribute(d, defs, parts, "x").locked.length > 0, true);
  T.apply(d, T.plan(d, defs, {}));
  const td = d.items.find(T.isTeardrop); td.locked = true;
  const again = T.plan(d, defs, {});
  assert.ok(!again.remove.includes(td.id), "regeneration keeps a locked teardrop");
  assert.ok(!again.add.some(i => i.teardropTrack === td.teardropTrack && i.teardropAnchor === td.teardropAnchor), "and adds no copy next to it");
  assert.ok(!T.removePlan(d).remove.includes(td.id));
  const vf = A.sheet("pcb", "vf"); vf.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  vf.items.push({id: "s", kind: "track", points: [[2, 10], [18, 10]], width: .2, layer: "Top", net: "SIG"});
  const VF = WaffleViaFence;
  VF.applyPlan(vf, VF.plan(vf, new Map(), {kind: "path", source: {trackIds: ["s"]}, params: {net: "GND"}}));
  const fenceVias = vf.items.filter(i => i.kind === "via" && VF.fenceOfItem(i));
  assert.ok(fenceVias.length > 4);
  fenceVias[0].locked = true;
  const regen = VF.regenerate(vf, new Map(), null);
  assert.ok(!regen.remove.includes(fenceVias[0].id), "fence regeneration keeps a locked via");
  assert.equal(regen.remove.length, fenceVias.length - 1);
}
// 9. Multi-edit checks the design rules and can clamp.
{
  const proj = WaffleParts.example(), d = board(proj);
  const tracks = d.items.filter(i => i.kind === "track").map(i => i.id), vias = d.items.filter(i => i.kind === "via");
  const w = E.ruleCheck(d, proj, tracks, "width", .01);
  assert.equal(new Set(w.issues.map(i => i.id)).size, tracks.length, "0.01 mm is below the Width rule for every track");
  E.applyField(d, proj, tracks, "width", .01, null, {values: w.values});
  assert.ok(d.items.filter(i => i.kind === "track").every(t => t.width >= .01 + 1e-9));
  assert.equal(WaffleRules.drc(d, defsOf(proj), WaffleRules.defaults(), {types: ["width"]}).violations.length, 0, "clamped widths pass DRC");
  assert.equal(E.ruleCheck(d, proj, tracks, "width", .25).issues.length, 0);
  for (const v of vias) { v.drill = .4; v.diameter = .8; }
  const ring = E.ruleCheck(d, proj, vias.map(v => v.id), "diameter", .41);
  assert.equal(ring.issues.length, vias.length, "a 5 µm annular ring is flagged");
  assert.ok(ring.issues.every(i => i.what === "Annular ring" || i.what === "Via diameter"));
  E.applyField(d, proj, vias.map(v => v.id), "diameter", .41, null, {values: ring.values});
  assert.equal(WaffleRules.drc(d, defsOf(proj), WaffleRules.defaults(), {types: ["annularRing", "viaStyle"]}).violations.length, 0, "clamped vias pass DRC");
}
// 10. A pasted union is still a union that Break Union breaks; teardrops follow their copy.
{
  const proj = WaffleParts.example(), d = board(proj), defs = defsOf(proj), S = WaffleEditSelection;
  const t2 = d.items.filter(i => i.kind === "track").slice(0, 2).map(i => i.id);
  B.applyUnion(d, B.unionPlan(d, t2, "create"));
  const clip = S.capture(d, defs, new Set(t2)), ids = S.prepare(proj, d, clip, defs).commit([50, 50]);
  const pasted = d.items.filter(i => ids.includes(i.id));
  assert.ok(pasted.every(i => B.unionOf(i)) && pasted[0].unionId === pasted[1].unionId && pasted[0].unionId !== d.items.find(i => i.id === t2[0]).unionId);
  assert.match(B.unionPlan(d, ids, "break").message, /1 union broken/);
  const d2 = tdBoard(1, .2); T.apply(d2, T.plan(d2, new Map(), {}));
  const proj2 = A.project("p", []); proj2.documents = [d2];
  const all = new Set(d2.items.map(i => i.id)), ids2 = S.prepare(proj2, d2, S.capture(d2, new Map(), all), new Map()).commit([30, 0]);
  assert.deepEqual(WaffleRules.staleTeardrops(d2, new Map()), [], "pasted teardrops point at the pasted track and pad");
  assert.equal(ids2.length, 3);
}
// 11. Object snap: hidden layers and the selection filter.
{
  const d = A.sheet("pcb", "s"), defs = new Map([["r", {id: "r", footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}, {number: "2", x: 2, y: 0, w: 1, h: 1, layer: "Bottom"}]}}]]);
  d.items.push({id: "v", kind: "via", x: 10, y: 10, diameter: .6}, {id: "P", kind: "part", def: "r", x: 0, y: 0});
  assert.equal(E.objectSnap(d, defs, [10.1, 10], {radius: .5, kinds: {vias: true}})?.id, "v");
  assert.equal(E.objectSnap(d, defs, [10.1, 10], {radius: .5, kinds: {vias: true}, visible: i => i.kind !== "via"}), null, "filtered objects do not attract");
  assert.equal(E.objectSnap(d, defs, [2.1, 0], {radius: .5, kinds: {pads: true}, padVisible: (part, pad) => pad.layer !== "Bottom"}), null, "pads on hidden layers do not attract");
  assert.deepEqual(E.objectSnap(d, defs, [.1, 0], {radius: .5, kinds: {pads: true}, padVisible: (part, pad) => pad.layer !== "Bottom"}).point, [0, 0]);
}
// 12, 14. Inner layers mirror through the stack; flipping twice is exact.
{
  assert.equal(A.pcbMirror.layer("Inner 2", 4), "Inner 3"); assert.equal(A.pcbMirror.layer("Inner 1", 4), "Inner 4"); assert.equal(A.pcbMirror.layer("Inner 2"), "Inner 2", "unknown stack: unchanged");
  const m = A.pcbMirror.footprint({pads: [{number: "1", x: 1, y: 0, w: .3, h: .3, layer: "Inner 2"}, {number: "v", kind: "via", x: 0, y: 0, diameter: .3, drill: .1, fromLayer: "Top", toLayer: "Inner 1"}], shapes: []}, 4);
  assert.equal(m.pads[0].layer, "Inner 3"); assert.deepEqual([m.pads[1].fromLayer, m.pads[1].toLayer], ["Inner 4", "Bottom"], "a Top→Inner 1 microvia becomes Inner 4→Bottom");
  const d = A.sheet("pcb", "i"); d.items.push({id: "x", kind: "via", x: 0, y: 0, fromLayer: "Top", toLayer: "Inner 4"});
  assert.equal(B.innerCount(d, new Map()), 4);
  const proj = WaffleParts.example(), b = board(proj), snap = JSON.stringify(proj);
  const all = b.items.filter(i => i.kind === "part").map(i => i.id);
  B.flip(b, proj, all); B.flip(b, proj, all);
  for (const id of all) { B.flip(b, proj, [id]); B.flip(b, proj, [id]); }
  const back = JSON.parse(JSON.stringify(proj)); back.library = back.library.filter(x => !x.mirrorOf);
  const want = JSON.parse(snap);
  assert.deepEqual(back.documents, want.documents, "flipping twice restores every part exactly");
}
// 18. A blind via's teardrop stays on the layers it joins.
{
  const d = A.sheet("pcb", "bv"); d.outline = [[-5, -5], [10, -5], [10, 5], [-5, 5]];
  d.items.push({id: "v", kind: "via", x: 0, y: 0, diameter: 1, drill: .3, fromLayer: "Top", toLayer: "Inner 1", net: "A"},
    {id: "tb", kind: "track", points: [[0, 0], [5, 0]], width: .15, layer: "Bottom", net: "A"},
    {id: "tt", kind: "track", points: [[0, 0], [-4, 0]], width: .15, layer: "Top", net: "A"});
  const add = T.plan(d, new Map(), {}).add;
  assert.deepEqual(add.map(i => i.layer), ["Top"], "no teardrop on Bottom for a Top→Inner 1 via");
}
// 19. Selection inspector on schematics uses SCH_LABELS (label, graphic, imageMarkup) and skips PCB layer fields.
{
  const {appFile} = require("../support/app-source-paths.cjs");
  require(appFile("packages/pcb-editing/pcb-selection-inspector.js"));
  const makeEl = (tag, text, cls) => {
    const attrs = new Map(), children = [];
    return {
      tag, textContent: text ?? "", className: cls || "", children, dataset: {},
      classList: {add: c => {}},
      setAttribute: (k, v) => attrs.set(k, v), getAttribute: k => attrs.get(k),
      append: (...nodes) => children.push(...nodes),
      add: opt => children.push(opt)
    };
  };
  const savedHost = globalThis.WaffleNavHost, savedCommon = globalThis.WaffleNavCommon, savedOption = globalThis.Option;
  const sections = [];
  globalThis.Option = function (text, value) { return {text, value}; };
  globalThis.WaffleNavHost = {ui: {section: (panel, title) => { const s = makeEl("section", title); sections.push(title); panel.append(s); return s; }}};
  globalThis.WaffleNavCommon = {appendSwitchRow: (p, l) => { const r = makeEl("div", l); p.append(r); return r; }, measure: input => input};
  try {
    const doc = A.sheet("schematic", "S");
    doc.items.push(
      {id: "l1", kind: "label", x: 0, y: 0, text: "A"}, {id: "l2", kind: "label", x: 5, y: 0, text: "B"},
      {id: "g1", kind: "graphic", points: [[0, 0], [1, 0]]}, {id: "g2", kind: "graphic", points: [[0, 1], [1, 1]]},
      {id: "m1", kind: "imageMarkup", imageId: "img", shape: "box", at: [1, 1], to: [2, 2], width: 1, colour: "#000000"},
      {id: "m2", kind: "imageMarkup", imageId: "img", shape: "box", at: [3, 3], to: [4, 4], width: 1, colour: "#000000"}
    );
    let sel = [];
    const insp = WafflePCBSelectionInspector.install({
      pcb: () => false, doc: () => doc, selection: () => sel, defs: () => new Map(), project: () => ({documents: [doc], library: []}),
      unit: () => "mm", layers: () => { throw Error("schematic inspector must not request PCB layers"); },
      select() {}, edit() {}, inspect() {}, info() {}
    }, {el: makeEl, button: (t, fn, c) => makeEl("button", t, c), isBottom: () => false, LABELS: {}, plural: n => n, guardLocked: () => true, changeSnap() {}});
    sel = ["l1", "g1", "m1"];
    const mixed = makeEl("div"), sec = makeEl("section");
    insp.inspectMulti(mixed, sec);
    const chipTexts = sec.children[0].children.map(c => c.textContent);
    assert.deepEqual(chipTexts, ["Texts (1)", "Graphics (1)", "Image annotations (1)"]);
    for (const [ids, want] of [[["l1", "l2"], "Texts · 2"], [["g1", "g2"], "Graphics · 2"], [["m1", "m2"], "Image annotations · 2"]]) {
      sel = ids;
      const panel = makeEl("div");
      assert.equal(insp.inspectMulti(panel, makeEl("section")), true);
      assert.equal(sections.at(-1), want);
    }
    const graphicKeys = E.sharedFields(doc, ["g1", "g2"]).fields.map(f => f.key);
    assert.deepEqual(graphicKeys, ["width", "closed", "fill", "locked"], "schematic graphic multi-select exposes schematic fields and omits PCB-only net/layer");
    assert.equal(E.sharedFields(doc, ["l1", "l2"]).fields.find(f => f.key === "size").value, 2, "schematic label multi-select uses 2 mm default height");
    assert.equal(E.kindOf({kind: "label", text: "Rev A"}, "schematic"), "text");
    assert.equal(E.kindOf({kind: "textframe", text: "Plain"}, "schematic"), "text");
    assert.equal(E.kindOf({kind: "textframe", text: "Calc", calculation: {source: "1+1"}}, "schematic"), "other");
    assert.equal(E.kindOf({kind: "textframe", text: "Widget", widget: {type: "todo"}}, "schematic"), "other");
    assert.equal(E.kindOf({kind: "textframe", text: "Sticky", sticky: {colour: "amber"}}, "schematic"), "other");
    assert.equal(E.kindOf({kind: "textframe", text: "Ink", ink: {brush: "pen"}}, "schematic"), "other");
  } finally {
    globalThis.WaffleNavHost = savedHost; globalThis.WaffleNavCommon = savedCommon; globalThis.Option = savedOption;
  }
}
// 20. Teardrops remember their settings and settle rebuilds them after an edit (last: it loads
// the undo store and the native format, which other blocks run without).
{
  for (const m of ["undo-store", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const U = WaffleUndoStore, J = WaffleJournal, M = WaffleFormat2Model, STYLE = {style: "straight", length: 120, width: 80};
  const make = () => {
    const proj = A.project("rb", []), d = board(proj), defs = new Map();
    d.outline = [[0, 0], [30, 0], [30, 30], [0, 30]];
    d.items.push({id: "v1", kind: "via", x: 5, y: 5, diameter: 1, drill: .4, net: "A", layer: "Multi"},
      {id: "t1", kind: "track", points: [[5, 5], [7, 5], [10, 5], [12, 5]], width: .2, layer: "Top", net: "A"},
      {id: "p1", kind: "pad", x: 12, y: 5, w: 1.6, h: 1.6, layer: "Top", net: "A", shape: "round"},
      {id: "t3", kind: "track", points: [[6, 12], [6, 5]], width: .2, layer: "Top", net: "A"});
    T.apply(d, T.plan(d, defs, {...STYLE, tjunctions: true}));
    const at = (track, anchor) => d.items.find(i => T.isTeardrop(i) && i.teardropTrack === track && String(i.teardropAnchor).startsWith(anchor));
    return {proj, d, defs, at, item: id => d.items.find(i => i.id === id), drops: () => d.items.filter(T.isTeardrop)};
  };
  // What a fresh Add (same settings, no teardrops yet) makes for one track and anchor.
  const fresh = (d, track, anchor) => { const c = {...d, items: A.clone(d.items.filter(i => !T.isTeardrop(i)))}; return T.plan(c, new Map(), {...STYLE, tjunctions: true}).add.find(i => i.teardropTrack === track && String(i.teardropAnchor).startsWith(anchor)); };
  const same = (a, b, msg) => assert.deepEqual([a.points, a.layer, a.net, a.teardropAnchor, a.groupId, a.teardropStyle], [b.points, b.layer, b.net, b.teardropAnchor, b.groupId, b.teardropStyle], msg);
  {
    const {d, drops} = make();
    assert.equal(drops().length, 3, "t1 at the via and the pad, t3 at its T junction on t1");
    assert.ok(drops().every(i => JSON.stringify(i.teardropStyle) === JSON.stringify(STYLE)), "every teardrop stores the settings it was made with");
    assert.deepEqual(T.plan(d, new Map(), {style: "line"}).add[0].teardropStyle.style, "straight", "the MCP style name line means straight");
    assert.equal(T.plan(d, new Map(), {clearance: false}).add[0].teardropStyle.clearance, false, "an unchecked clearance is remembered");
  }
  { // Move the track next to its pad end: rebuilt there, same id and settings; a second settle changes nothing.
    const {proj, d, at, item} = make(), old = {...at("t1", "p1")}, others = at("t1", "v1"), order = d.items.map(i => i.id);
    item("t1").points[2] = [10.2, 5.4];
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, [old.id], "the pad-end teardrop is rebuilt"); assert.deepEqual(r.teardrops, [old.id]);
    const now = at("t1", "p1");
    assert.deepEqual(d.items.map(i => i.id), order, "it keeps its place in the list");
    assert.ok(now.id === old.id && JSON.stringify(now.points) !== JSON.stringify(old.points), "a new outline under the same id");
    same(now, fresh(d, "t1", "p1"), "the rebuilt teardrop equals a fresh one with the stored settings");
    assert.equal(at("t1", "v1"), others, "the current teardrop at the other end is untouched");
    assert.deepEqual(WaffleRules.staleTeardrops(d, new Map()), []);
    const snap = JSON.stringify(d.items), again = B.settle(d, proj);
    assert.deepEqual([again.teardrops, again.rebuilt, JSON.stringify(d.items)], [[], [], snap], "settling again is a no-op");
  }
  { // Move a via with the track end on it: its teardrop follows; the junction teardrop on t1 is gone.
    const {proj, d, at, item} = make(), via = at("t1", "v1"), pad = at("t1", "p1"), tj = at("t3", "t1@");
    item("v1").y = 6; item("t1").points[0] = [5, 6];
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, [via.id]); assert.equal(at("t1", "p1"), pad, "the pad end's segment did not move");
    assert.ok(!d.items.some(i => i.id === tj.id), "t3 no longer ends on t1: its junction teardrop is removed");
    same(at("t1", "v1"), fresh(d, "t1", "v1"), "rebuilt at the moved via");
    assert.equal(r.teardrops.length - r.rebuilt.length, 1, "one removed, one rebuilt");
  }
  { // Slide a T junction along its track: rebuilt at the new junction.
    const {proj, d, at, item} = make(), tj = at("t3", "t1@");
    item("t3").points = [[6.5, 12], [6.5, 5]];
    B.settle(d, proj);
    const now = at("t3", "t1@");
    assert.equal(now.id, tj.id); assert.equal(now.teardropAnchor, "t1@6.5,5"); same(now, fresh(d, "t3", "t1@"));
  }
  { // Delete the track: its teardrops go and nothing is added.
    const {proj, d, drops} = make();
    d.items = d.items.filter(i => i.id !== "t1");
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, []); assert.equal(r.teardrops.length, 3);
    assert.equal(drops().length, 0, "no teardrop is left on or at t1");
  }
  { // Net change: removed, not rebuilt on either net.
    const {proj, d, item, drops} = make();
    item("t1").net = "B";
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, []);
    assert.ok(!drops().some(i => i.teardropTrack === "t1" || String(i.teardropAnchor).startsWith("t1@")));
  }
  { // A teardrop made before the settings were stored is only removed; a locked one is left alone.
    const {proj, d, at, item} = make(), legacy = at("t1", "p1"), locked = at("t1", "v1"), lockedPoints = A.clone(locked.points);
    delete legacy.teardropStyle; locked.locked = true;
    item("t1").points[2] = [10.2, 5.4]; item("v1").x = 5.1; item("t1").points[0] = [5.1, 5];
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, []); assert.ok(!at("t1", "p1"), "a legacy teardrop is removed, not guessed");
    assert.equal(at("t1", "v1"), locked); assert.deepEqual(locked.points, lockedPoints, "the locked teardrop is untouched");
  }
  { // Copper of another net where the rebuilt teardrop would go: it is skipped, so the stale one is just removed.
    const {proj, d, at, item} = make(), old = at("t1", "p1");
    d.items.push({id: "x", kind: "via", x: 10.994, y: 4.882, diameter: .2, drill: .1, net: "C", layer: "Multi"});
    item("p1").y = 6; item("t1").points[3] = [12, 6];
    assert.equal(fresh(d, "t1", "p1"), undefined, "Add would skip it too");
    const r = B.settle(d, proj);
    assert.ok(r.teardrops.includes(old.id) && !r.rebuilt.includes(old.id) && !d.items.some(i => i.id === old.id), "no teardrop that breaks clearance");
  }
  { // Rebuilding reads only the objects near the new shapes, yet decides exactly as a board-wide
    // Add would: track ends off the anchor centre, rotated pads and parts, padstack lands, other-net
    // vias, padstack pads and holes placed just inside and just outside the clearance band, and on
    // odd boards a rule set whose via and hole cells are wider than the base clearance.
    let seed = 11, rebuilt = 0, lost = 0;
    const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647, key = i => i.teardropTrack + "|" + i.teardropAnchor;
    const fz = {id: "fz", name: "fz", footprint: {shapes: [], pads: [
      {number: "1", x: -1.2, y: 0, w: 1.1, h: 1.5, angle: 30, shape: "rect", layer: "Top"},
      {number: "2", x: 1.4, y: .3, w: 1.6, h: 1.4, shape: "roundrect", layer: "Top"},
      {number: "3", x: 0, y: 2, w: .7, h: .7, drill: .3, shape: "round", stackMode: "tmb", padStack: {Top: {w: 2.2, h: 2.2}}}]}};
    const cells = WaffleRules.create(); cells.list.find(r => r.type === "clearance").objects = {"track-via": .4, "track-hole": .5, "track-th": .35}; WaffleRules.validate(cells);
    for (let b = 0; b < 16; b++) {
      const proj = A.project("f", [fz]), d = board(proj), defs = new Map([[fz.id, fz]]), wide = b % 2 === 1;
      d.outline = [[-1, -1], [41, -1], [41, 41], [-1, 41]];
      if (wide) WaffleRules.store(d, proj, A.clone(cells));
      const chains = [];
      for (let k = 0; k < 14; k++) {
        const x = 3 + rnd() * 34, y = 3 + rnd() * 34, R = .5 + rnd() * 1.2, net = "N" + k, kind = Math.floor(rnd() * 4);
        const a = kind === 0 ? {id: "a" + k, kind: "via", x, y, diameter: 2 * R, drill: R * .6, net}
          : kind === 1 ? {id: "a" + k, kind: "pad", x, y, w: 2 * R, h: 1.6 * R, angle: Math.round(rnd() * 90), shape: "rect", layer: "Top", net}
          : kind === 2 ? {id: "a" + k, kind: "pad", x, y, w: 1.4 * R, h: 1.4 * R, shape: "round", layer: "Top", net, stackMode: "tmb", padStack: {Top: {w: 2 * R, h: 2 * R}}}
          : {id: "a" + k, kind: "part", def: "fz", x, y, angle: Math.round(rnd() * 360), ref: "U" + k, value: "", pinNets: {1: net, 2: net, 3: net}};
        const centre = () => a.kind === "part" ? A.world([fz.footprint.pads[1].x, fz.footprint.pads[1].y], a) : [a.x, a.y];
        const r0 = a.kind === "part" ? .6 : Math.min(a.w || a.diameter, a.h || a.diameter) / 2, off = [(rnd() - .5) * r0, (rnd() - .5) * r0];
        const ang = rnd() * Math.PI * 2, L = 2 + rnd() * 4, c = centre(), s = [c[0] + off[0], c[1] + off[1]];
        const t = {id: "t" + k, kind: "track", points: [s, [s[0] + Math.cos(ang) * L, s[1] + Math.sin(ang) * L]], width: .1 + rnd() * .3, layer: "Top", net};
        d.items.push(a, t); chains.push({a, t, centre, off});
      }
      for (let k = 0; k < 120; k++) d.items.push({id: "o" + k, kind: "via", x: rnd() * 40, y: rnd() * 40, diameter: .2 + rnd() * .3, drill: .1, net: "X" + (k % 9)});
      const o = {style: rnd() < .5 ? "curved" : "straight", length: Math.round(100 + rnd() * 100), width: Math.round(60 + rnd() * 30), tjunctions: true};
      T.apply(d, T.plan(d, defs, {...o, project: proj}));
      const made = new Set(d.items.filter(T.isTeardrop).map(key));
      // The edit: every chain moves; parts also turn, and their track follows the pad, still off centre.
      for (const {a, t, centre, off} of chains) {
        const dx = (rnd() - .5) * 2, dy = (rnd() - .5) * 2, old = t.points[0];
        if (a.kind === "part") a.angle = (a.angle + 20) % 360;
        a.x += dx; a.y += dy;
        const c = centre(), s = a.kind === "part" ? [c[0] + off[0], c[1] + off[1]] : [old[0] + dx, old[1] + dy];
        t.points = [s, [t.points[1][0] + s[0] - old[0], t.points[1][1] + s[1] - old[1]]];
      }
      // Other-net copper at the edge of the clearance band of where each teardrop will go.
      const shapes = T.plan({...d, items: d.items.filter(i => !T.isTeardrop(i))}, defs, {...o, clearance: false}).add;
      shapes.forEach((s, k) => {
        const v = s.points[Math.floor(rnd() * s.points.length)], m = s.points.reduce((a, q) => [a[0] + q[0] / s.points.length, a[1] + q[1] / s.points.length], [0, 0]);
        const n = Math.hypot(v[0] - m[0], v[1] - m[1]) || 1, u = [(v[0] - m[0]) / n, (v[1] - m[1]) / n], edge = rnd() < .5 ? -.03 : .03, which = k % 3;
        const gap = which === 2 ? (wide ? .5 : 0) : wide && which === 0 ? .4 : wide ? .35 : .2;
        const put = (r, item) => d.items.push({...item, id: "b" + k, x: v[0] + u[0] * (gap + r + edge), y: v[1] + u[1] * (gap + r + edge)});
        if (which === 0) put(.15, {kind: "via", diameter: .3, drill: .15, net: "Y"});
        else if (which === 1) put(1, {kind: "pad", w: .4, h: .4, drill: .2, shape: "round", net: "Y", stackMode: "tmb", padStack: {Top: {w: 2, h: 2}}});
        else if (wide) put(.3, {kind: "pad", w: .6, h: .6, drill: .6, plated: false, shape: "round", net: ""});
      });
      B.settle(d, proj, defs);
      const want = T.plan({...d, items: d.items.filter(i => !T.isTeardrop(i))}, defs, {...o, project: proj}).add.filter(i => made.has(key(i)));
      const got = d.items.filter(T.isTeardrop);
      assert.deepEqual(got.map(i => key(i) + JSON.stringify(i.points)).sort(), want.map(i => key(i) + JSON.stringify(i.points)).sort(), "board " + b);
      rebuilt += got.length; lost += made.size - got.length;
    }
    assert.ok(rebuilt > 30 && lost > 30, rebuilt + " rebuilt, " + lost + " not (clearance band or the end left its anchor)");
  }
  { // The reviewer's cases: a track end near the back of a big pad (the shape reaches past the end's
    // own radius), and an other-net pad whose Top padstack land is far larger than its nominal size.
    for (const [first, then, x] of [[[0, -1.4], [-1.4, 0], {id: "vx", kind: "via", x: 3.9, y: .45, diameter: .15, drill: .08, net: "B", layer: "Multi"}],
      [[0, 0], [0, 0], {id: "pB", kind: "pad", x: 2, y: 5.6, w: .8, h: .8, drill: .4, shape: "rect", layer: "Multi", net: "B", stackMode: "tmb", padStack: {Top: {w: 9.6, h: 9.6}}}]]) {
      const proj = A.project("p", []), d = board(proj); d.outline = [[-20, -20], [40, -20], [40, 40], [-20, 40]];
      d.items.push({id: "p1", kind: "pad", x: 0, y: 0, w: 3, h: 3, shape: "round", layer: "Top", net: "A"}, {id: "t1", kind: "track", points: [first, [0, 10]], width: .2, layer: "Top", net: "A"});
      T.apply(d, T.plan(d, new Map(), {style: "straight"}));
      d.items.push(x); d.items.find(i => i.id === "t1").points = [then, [10, 0]];
      assert.equal(T.plan({...d, items: d.items.filter(i => !T.isTeardrop(i))}, new Map(), {style: "straight"}).add.length, 0, "a board-wide Add skips it");
      const r = B.settle(d, proj);
      assert.deepEqual([r.teardrops.length, r.rebuilt.length], [1, 0], x.id + ": removed, not rebuilt into the other net's clearance");
    }
  }
  { // A track whose both ends meet one junction track: moving one end rebuilds that end only, under its id.
    const proj = A.project("u", []), d = board(proj); d.outline = [[-5, -5], [30, -5], [30, 20], [-5, 20]];
    d.items.push({id: "bus", kind: "track", points: [[0, 0], [20, 0]], width: .5, layer: "Top", net: "A"},
      {id: "u", kind: "track", points: [[4, 0], [4, 5], [12, 5], [12, 0]], width: .2, layer: "Top", net: "A"});
    T.apply(d, T.plan(d, new Map(), {tjunctions: true}));
    const at = a => d.items.find(i => i.teardropAnchor === a), keep = at("bus@4,0"), moved = at("bus@12,0"), u = d.items.find(i => i.id === "u");
    u.points[2] = [14, 5]; u.points[3] = [14, 0];
    const r = B.settle(d, proj);
    assert.deepEqual(r.rebuilt, [moved.id]); assert.equal(at("bus@4,0"), keep, "the untouched end keeps its teardrop");
    assert.equal(at("bus@14,0")?.id, moved.id, "the moved end's teardrop is rebuilt there with its id");
    assert.equal(d.items.filter(T.isTeardrop).length, 2);
  }
  { // A rebuild that throws leaves the stale teardrops removed, and is told to the caller that asks.
    const proj = A.project("u", []), d = board(proj); d.outline = [[-5, -5], [30, -5], [30, 20], [-5, 20]];
    d.items.push({id: "v", kind: "via", x: 0, y: 0, diameter: 1, drill: .4, net: "A", layer: "Multi"}, {id: "t", kind: "track", points: [[0, 0], [8, 0]], width: .2, layer: "Top", net: "A"});
    T.apply(d, T.plan(d, new Map(), {}));
    const drops = d.items.filter(T.isTeardrop).map(i => i.id), start = JSON.stringify(d.items), told = []; assert.ok(drops.length);
    const broken = {...T, rebuild() { throw Error("boom"); }};
    globalThis.WaffleTeardrops = broken;
    WaffleKernelHost.provide("teardrops", broken);
    try {
      for (const o of [{report: e => told.push(e.message)}, undefined]) {
        d.items = JSON.parse(start); d.items.find(i => i.id === "v").x = 3;
        const r = B.settle(d, proj, undefined, o);
        assert.deepEqual([r.teardrops, r.rebuilt, d.items.filter(T.isTeardrop).length], [drops, [], 0]);
      }
    } finally { globalThis.WaffleTeardrops = T; WaffleKernelHost.provide("teardrops", T); }
    assert.deepEqual(told, ["boom"]);
  }
  { // A rebuilt teardrop keeps the fields plan does not set (its union, a name).
    const {proj, d, at, item} = make(), old = at("t1", "p1");
    B.applyUnion(d, B.unionPlan(d, ["p1", "t1", old.id], "create")); old.name = "TD";
    const union = old.unionId, was = JSON.stringify(old.points);
    item("t1").points[2] = [10.2, 5.4]; B.settle(d, proj);
    const now = at("t1", "p1");
    assert.ok(JSON.stringify(now.points) !== was && union && now.unionId === union && now.name === "TD", "union and name survive the rebuild");
  }
  { // Without the clearance checker nothing checked is rebuilt (removed instead); unchecked ones still are.
    const {proj, d, at, item} = make(), old = at("t1", "p1"), router = globalThis.WaffleRouter;
    globalThis.WaffleRouter = undefined;
    try {
      item("t1").points[2] = [10.2, 5.4];
      assert.deepEqual(B.settle(d, proj).rebuilt, [], "never added unchecked");
      assert.ok(!d.items.some(i => i.id === old.id));
      const c = make(); c.at("t1", "p1").teardropStyle.clearance = false; c.item("t1").points[2] = [10.2, 5.4];
      assert.equal(B.settle(c.d, c.proj).rebuilt.length, 1, "a teardrop made with clearance off comes back");
    } finally { globalThis.WaffleRouter = router; }
  }
  { // A true circular arc track gets no teardrop from Add (its shape would follow the chord, off the
    // copper), so editing one never rebuilds a wrong shape: the old teardrop is removed cleanly.
    const proj = A.project("arc", []), d = board(proj); d.outline = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
    const arc = {kind: "arc", c: [0, 0], r: 5, start: 0, end: 90, ccw: true};
    d.items.push({id: "p", kind: "pad", x: 5, y: 0, w: 2, h: 2, shape: "round", layer: "Top", net: "A"}, {id: "t", kind: "track", points: [[5, 0], [0, -5]], arc, width: .2, layer: "Top", net: "A"});
    assert.ok(A.pathArc(d.items[1]));
    assert.equal(T.plan(d, new Map(), {}).add.length, 0, "no teardrop along the chord of an arc");
    // One made before (or by hand) on the arc goes stale when the arc moves: removed, nothing added.
    const legacyArc = T.plan({...d, items: [d.items[0], {...d.items[1], arc: undefined}]}, new Map(), {}).add[0];
    d.items.push(legacyArc);
    d.items[1].points = [[5, 0], [0, -5]].map(q => [q[0] + .2, q[1]]); d.items[1].arc = {...arc, c: [.2, 0]}; d.items[0].x += .2;
    const r = B.settle(d, proj);
    assert.deepEqual([r.teardrops, r.rebuilt], [[legacyArc.id], []]);
  }
  { // Headless rotate settles like the canvas: a part turned under a track end rebuilds the teardrop.
    const fp = {id: "q", name: "q", footprint: {shapes: [], pads: [{number: "1", x: 0, y: .7, w: 2, h: 2, shape: "round", layer: "Top"}]}};
    const proj = A.project("h", [fp]), d = board(proj); d.outline = [[-20, -20], [40, -20], [40, 40], [-20, 40]];
    d.items.push({id: "U1", kind: "part", def: "q", x: 10, y: 10, ref: "U1", value: "", pinNets: {1: "A"}}, {id: "t", kind: "track", points: [[10, 10], [10, 18]], width: .2, layer: "Top", net: "A"});
    T.apply(d, T.plan(d, new Map([[fp.id, fp]]), {}));
    const old = d.items.find(T.isTeardrop), before = JSON.stringify(old.points);
    WaffleCommandsHeadless.run(proj, "rotate", {document_id: d.id, ids: ["U1"]});
    const now = d.items.find(T.isTeardrop);
    assert.ok(now && now.id === old.id && JSON.stringify(now.points) !== before, "rebuilt under the same id");
    assert.deepEqual(WaffleRules.staleTeardrops(d, new Map([[fp.id, fp]])), []);
  }
  { // Undo gives back the original teardrop's exact points and redo the rebuilt ones, in one step.
    const {proj, d, at, item} = make(), old = at("t1", "p1"), before = A.clone(old.points);
    const history = [], future = [], mark = U.mark(proj);
    let followed;
    J.duringEdit(() => { item("t1").points[2] = [10.2, 5.4]; ({followed} = B.settle(d, proj)); });
    J.record(proj, {doc: d, items: [item("t1"), ...followed]}); U.checkpoint(history, future, mark);
    const rebuiltPoints = A.clone(at("t1", "p1").points);
    assert.equal(history.length, 1, "one undo step for the edit and the rebuild");
    assert.deepEqual(rebuiltPoints, fresh(d, "t1", "p1").points, "the rebuilt shape sits at the moved end");
    assert.notDeepEqual(rebuiltPoints, before);
    U.jump(history, future, U.mark(proj), -1);
    assert.deepEqual([at("t1", "p1").id, at("t1", "p1").points, item("t1").points[2]], [old.id, before, [10, 5]], "undo restores the track and the original teardrop");
    U.jump(history, future, U.mark(proj), 1);
    assert.deepEqual([at("t1", "p1").id, at("t1", "p1").points, item("t1").points[2]], [old.id, rebuiltPoints, [10.2, 5.4]], "redo brings back the rebuilt one");
    U.reset();
  }
  { // The native format keeps the settings, and a reopened board rebuilds the same way.
    const {proj, d} = make();
    const reopened = M.document(M.parse(WaffleFormat2.serialize(M.createDocument(d))));
    assert.deepEqual(reopened.items.filter(T.isTeardrop).map(i => i.teardropStyle), d.items.filter(T.isTeardrop).map(i => i.teardropStyle));
    proj.documents[proj.documents.indexOf(d)] = reopened; assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
    reopened.items.find(i => i.id === "t1").points[2] = [10.2, 5.4];
    assert.equal(B.settle(reopened, proj).rebuilt.length, 1);
    const bad = JSON.parse(JSON.stringify(proj)); bad.documents.find(x => x.id === reopened.id).items.find(T.isTeardrop).teardropStyle = {style: "curved", length: -1, width: 90};
    assert.throws(() => A.validate(bad), /Invalid/, "teardropStyle is checked");
  }
}
// ---------------------------------------------------------------- multi-select pad slots & plating, Find Similar
{
  const proj = A.project("Pad slots multi-edit"), d = board(proj), defs = defsOf(proj);
  const p1 = {id: "p1", kind: "pad", x: 0, y: 0, w: 3, h: 1.6, shape: "oval", layer: "Multi", drill: .8, net: "GND"};
  const p2 = {id: "p2", kind: "pad", x: 5, y: 0, w: 3, h: 1.6, shape: "oval", layer: "Multi", drill: .8, plated: false, net: "GND"};
  const smd1 = {id: "s1", kind: "pad", x: 10, y: 0, w: 1.2, h: .8, shape: "rect", layer: "Top", net: "SIG"};
  const smd2 = {id: "s2", kind: "pad", x: 12, y: 0, w: 1.2, h: .8, shape: "rect", layer: "Top", net: "SIG"};
  d.items = [p1, p2, smd1, smd2];

  // SMD-only selection hides slot and plated fields.
  const smdFields = E.sharedFields(d, ["s1", "s2"]).fields.map(f => f.key);
  assert.deepEqual(smdFields, ["net", "locked"]);

  // Drilled pads expose slotLength and plated (mixed -> VARIES); slotAngle appears once any pad is slotted.
  const thBefore = E.sharedFields(d, ["p1", "p2"]);
  assert.equal(thBefore.fields.find(f => f.key === "plated").value, E.VARIES);
  assert.equal(thBefore.fields.find(f => f.key === "slotLength").value, 0);
  assert.equal(thBefore.fields.find(f => f.key === "slotAngle"), undefined);

  // Applying plated and slotLength updates drilled pads cleanly; SMD pads in a mixed selection are untouched.
  E.applyField(d, proj, ["p1", "p2", "s1"], "plated", false, defs);
  assert.equal(p1.plated, false); assert.equal(p2.plated, false); assert.equal(smd1.plated, undefined);
  E.applyField(d, proj, ["p1", "p2"], "plated", true, defs);
  assert.equal(p1.plated, undefined); assert.equal(p2.plated, undefined);

  E.applyField(d, proj, ["p1", "p2", "s1"], "slotLength", 2.2, defs);
  assert.equal(p1.slotLength, 2.2); assert.equal(p2.slotLength, 2.2); assert.equal(smd1.slotLength, undefined);
  const thSlotted = E.sharedFields(d, ["p1", "p2"]);
  assert.equal(thSlotted.fields.find(f => f.key === "slotLength").value, 2.2);
  assert.equal(thSlotted.fields.find(f => f.key === "slotAngle").value, 0);

  E.applyField(d, proj, ["p1", "p2"], "slotAngle", -30, defs);
  assert.equal(p1.slotAngle, 330); assert.equal(p2.slotAngle, 330);

  // Find Similar sees slotLength, slotAngle, and plated on pads.
  p2.plated = false; p2.slotAngle = 90;
  const props = E.similarProps(d, defs, p1);
  assert.equal(props.find(p => p.key === "slotLength").value, 2.2);
  assert.equal(props.find(p => p.key === "slotAngle").value, 330);
  assert.equal(props.find(p => p.key === "plated").value, true);
  assert.deepEqual(E.findSimilar(d, defs, p1, {slotLength: "same"}).sort(), ["p1", "p2"]);
  assert.deepEqual(E.findSimilar(d, defs, p1, {slotAngle: "same"}), ["p1"]);
  assert.deepEqual(E.findSimilar(d, defs, p1, {plated: "same"}), ["p1"]);
  assert.deepEqual(E.findSimilar(d, defs, p2, {plated: "same"}), ["p2"]);

  // Mixed TH + SMD selection scopes drill-only fields to the pads they apply to (not falsely VARIES).
  const mixedSmdTh = E.sharedFields(d, ["s1", "p1"]);
  assert.equal(mixedSmdTh.fields.find(f => f.key === "plated").value, true, "plated reads from drilled pads only");
  assert.equal(mixedSmdTh.fields.find(f => f.key === "slotLength").value, 2.2, "slotLength reads from drilled pads only");
  assert.equal(mixedSmdTh.fields.find(f => f.key === "slotAngle").value, 330, "slotAngle reads from slotted pads only");
  // Even when a round TH pad is included alongside a slotted TH pad, slotAngle reads from slotted pads only.
  const pRound = {id: "p3", kind: "pad", x: 15, y: 0, w: 2, h: 2, shape: "round", layer: "Multi", drill: .8, plated: false};
  d.items.push(pRound);
  const mixedRoundSlot = E.sharedFields(d, ["s1", "p1", "p3"]);
  assert.equal(mixedRoundSlot.fields.find(f => f.key === "plated").value, E.VARIES);
  assert.equal(mixedRoundSlot.fields.find(f => f.key === "slotLength").value, E.VARIES);
  assert.equal(mixedRoundSlot.fields.find(f => f.key === "slotAngle").value, 330, "slotAngle scoped to slotted pads");
  d.items.pop();

  // Resetting slotLength to 0 clears slotLength & slotAngle and keeps project valid.
  E.applyField(d, proj, ["p1", "p2"], "slotLength", 0, defs);
  assert.equal(p1.slotLength, undefined); assert.equal(p1.slotAngle, undefined);
  assert.equal(p2.slotLength, undefined); assert.equal(p2.slotAngle, undefined);
  assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
}
// ---------------------------------------------------------------- multi-select keepouts & restriction checkboxes
{
  const proj = A.project("Keepout multi-edit"), d = board(proj), defs = defsOf(proj);
  const k1 = {id: "k1", kind: "graphic", layer: "Keepout", fill: true, closed: true, width: 0, points: [[0, 0], [3, 0], [3, 3], [0, 3]], keepoutRestrictions: 3}; // via | track
  const k2 = {id: "k2", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: [[5, 0], [8, 0], [8, 3], [5, 3]], keepoutRestrictions: 5}; // via | copper
  const k3 = {id: "k3", kind: "track", layer: "Top", keepout: true, width: .3, points: [[0, 6], [6, 6]]}; // legacy track keepout, all 5 (undefined)
  d.items = [k1, k2, k3];

  // Pure-keepout filled graphic selection: no Net, no Width, Layer is keepout type (<varies>).
  const filledInfo = E.sharedFields(d, ["k1", "k2"]);
  assert.equal(filledInfo.keepout, true);
  assert.deepEqual(filledInfo.fields.map(f => f.key), ["layer", "locked"], "pure filled keepouts omit Net and Width");
  assert.equal(filledInfo.fields.find(f => f.key === "layer").type, "keepout");
  assert.equal(filledInfo.fields.find(f => f.key === "layer").value, E.VARIES);

  // Mixed graphic + legacy track keepout selection: still treated as pure-keepout, includes Width scoped to non-fill, omits Net.
  const mixedKo = E.sharedFields(d, ["k1", "k3"]);
  assert.equal(mixedKo.keepout, true);
  assert.equal(mixedKo.kinds.size, 2);
  assert.deepEqual(mixedKo.fields.map(f => f.key), ["layer", "width", "locked"]);
  assert.equal(mixedKo.fields.find(f => f.key === "width").value, .3, "width scoped to non-fill keepouts");

  // applyField Layer keeps item.keepout in sync when switching between "Keepout" and a copper layer.
  E.applyField(d, proj, ["k1", "k2", "k3"], "layer", "Bottom", defs);
  assert.deepEqual([k1.layer, k1.keepout, k2.layer, k2.keepout, k3.layer, k3.keepout], ["Bottom", true, "Bottom", true, "Bottom", true]);
  E.applyField(d, proj, ["k1", "k2", "k3"], "layer", "Keepout", defs);
  assert.deepEqual([k1.layer, k1.keepout, k2.layer, k2.keepout, k3.layer, k3.keepout], ["Keepout", undefined, "Keepout", undefined, "Keepout", undefined]);

  // applyField Width updates non-fill keepout tracks without modifying filled keepout regions.
  E.applyField(d, proj, ["k1", "k3"], "width", .45, defs);
  assert.equal(k1.width, 0, "filled keepout keeps width 0");
  assert.equal(k3.width, .45, "track keepout width updated");

  // ruleCheck does not treat legacy kind:"track" keepouts as copper tracks.
  assert.deepEqual(E.ruleCheck(d, proj, ["k3"], "width", .01).issues, []);

  // Multi-select inspector: indeterminate states, per-bit non-destructive toggle in one edit, no Net, legacy track guarded in inspectItem.
  const appFile = require("../support/app-source-paths.cjs").appFile;
  require(appFile("nav-common.js"));
  require(appFile("pcb-selection-inspector.js"));
  class MiniEl {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.attrs = {}; this.dataset = {};
      this.className = ""; this.textContent = ""; this.value = ""; this.type = ""; this.checked = false; this.indeterminate = false;
      this.parentNode = null;
      this.classList = {add: (...cs) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...cs])].join(" "); }};
    }
    append(...xs) { for (const x of xs) if (x) { x.parentNode = this; this.children.push(x); } }
    add(opt) { this.children.push(opt); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    all(pred) { const out = []; const w = n => { for (const c of n.children || []) { if (pred(c)) out.push(c); w(c); } }; w(this); return out; }
  }
  const savedDom = {document: globalThis.document, Option: globalThis.Option, WaffleNavHost: globalThis.WaffleNavHost};
  try {
    const docDom = {activeElement: null, createElement(tag) { return new MiniEl(tag, docDom); }};
    globalThis.document = docDom;
    globalThis.Option = function (text, value) { return {text, value: value ?? text}; };
    globalThis.WaffleNavHost = {ui: {
      section(p, title) { const s = docDom.createElement("section"); s.title = title; p.append(s); return s; },
      row(p, k, v) { const r = docDom.createElement("div"); r.textContent = k + ":" + v; p.append(r); return r; },
      field(p, label) { const i = docDom.createElement("input"); i.setAttribute("aria-label", label); p.append(i); return i; }
    }};
    let editCalls = 0, lastTouched = null, sel = new Set(["k1", "k2"]);
    const inspector = WafflePCBSelectionInspector.install({
      pcb: () => true, doc: () => d, project: () => proj, defs: () => defs, selection: () => sel,
      layers: () => ["Top", "Bottom"], unit: () => "mm", inspect() {}, info() {}, len: v => v + "mm",
      edit(fn, _l, touched) { editCalls++; lastTouched = touched; fn(); }
    }, {
      el: (t, txt, cls) => { const n = docDom.createElement(t); if (txt != null) n.textContent = txt; if (cls) n.className = cls; return n; },
      button: (t, fn, cls) => { const b = docDom.createElement("button"); b.textContent = t; b.className = cls || ""; b.onclick = fn; return b; },
      isBottom: () => false, LABELS: {graphic: "Graphics", track: "Tracks"}, plural: n => String(n), guardLocked: () => true, changeSnap() {}
    });

    // k1 = 3 (via|track), k2 = 5 (via|copper): via=checked, track=indeterminate, copper=indeterminate, smdPad=off, throughPad=off
    const panel = docDom.createElement("div"), summary = docDom.createElement("section");
    inspector.inspectMulti(panel, summary);
    const boxes = Object.fromEntries(panel.all(n => n.tagName === "INPUT" && n.dataset.keepoutRestriction).map(n => [n.dataset.keepoutRestriction, n]));
    assert.deepEqual([boxes.via.checked, boxes.via.indeterminate], [true, false]);
    assert.deepEqual([boxes.track.checked, boxes.track.indeterminate], [false, true]);
    assert.deepEqual([boxes.copper.checked, boxes.copper.indeterminate], [false, true]);
    assert.deepEqual([boxes.smdPad.checked, boxes.smdPad.indeterminate], [false, false]);
    assert.deepEqual([boxes.throughPad.checked, boxes.throughPad.indeterminate], [false, false]);
    assert.equal(panel.all(n => n.getAttribute?.("aria-label") === "Net").length, 0, "Net field is hidden for pure-keepout multi-select");

    // Toggle track ON -> k1 stays 3 (via|track), k2 becomes 7 (via|track|copper) without disturbing k2's copper bit!
    boxes.track.checked = true; boxes.track.onchange();
    assert.equal(editCalls, 1, "one ctx.edit for multi-select bit toggle");
    assert.equal(lastTouched.length, 2);
    assert.equal(k1.keepoutRestrictions, 3, "k1 preserved other bits");
    assert.equal(k2.keepoutRestrictions, 7, "k2 gained track bit while preserving copper & via");

    // Mixed graphic (k1=3) + legacy track (k3=undefined/31): toggle via OFF -> k1=2, k3=30 in one edit.
    sel = new Set(["k1", "k3"]);
    const panel2 = docDom.createElement("div");
    inspector.inspectMulti(panel2, docDom.createElement("section"));
    const boxes2 = Object.fromEntries(panel2.all(n => n.tagName === "INPUT" && n.dataset.keepoutRestriction).map(n => [n.dataset.keepoutRestriction, n]));
    assert.deepEqual([boxes2.via.checked, boxes2.via.indeterminate], [true, false]);
    assert.deepEqual([boxes2.smdPad.checked, boxes2.smdPad.indeterminate], [false, true]);
    boxes2.via.checked = false; boxes2.via.onchange();
    assert.equal(k1.keepoutRestrictions, 2);
    assert.equal(k3.keepoutRestrictions, 30);

    // Single-select inspectItem on legacy kind:"track" keepout does NOT render copper Net/Mask fields, DOES render Locked.
    const singleSec = docDom.createElement("section");
    let maskGroupRequested = false;
    inspector.inspectItem(singleSec, k3, key => { if (key === "Mask expansion") maskGroupRequested = true; return singleSec; });
    assert.equal(maskGroupRequested, false, "legacy track keepout does not open copper Mask expansion group");
    assert.equal(singleSec.all(n => n.getAttribute?.("aria-label") === "Net").length, 0, "legacy track keepout has no Net field");
    assert.equal(singleSec.all(n => n.getAttribute?.("aria-label") === "Locked").length, 1, "legacy track keepout keeps Locked switch");

    // Multi-select cutout polygons: omit Net and include "Multi" in Layer choices.
    const c1 = {id: "cut1", kind: "polygon", cutout: true, layer: "Top", closed: true, width: 0, points: [[0, 0], [4, 0], [4, 4], [0, 4]]};
    const c2 = {id: "cut2", kind: "polygon", cutout: true, layer: "Multi", closed: true, width: 0, points: [[6, 0], [10, 0], [10, 4], [6, 4]]};
    const p1 = {id: "pour1", kind: "polygon", layer: "Top", net: "GND", closed: true, width: 0, points: [[0, 6], [10, 6], [10, 10], [0, 10]]};
    d.items.push(c1, c2, p1);
    const cutInfo = E.sharedFields(d, ["cut1", "cut2"]);
    assert.deepEqual(cutInfo.fields.map(f => f.key), ["layer", "locked"], "all-cutout polygon selection omits Net");
    assert.equal(cutInfo.fields.find(f => f.key === "layer").type, "cutoutlayer");
    sel = new Set(["cut1", "cut2"]);
    const cutPanel = docDom.createElement("div");
    inspector.inspectMulti(cutPanel, docDom.createElement("section"));
    assert.equal(cutPanel.all(n => n.getAttribute?.("aria-label") === "Net").length, 0, "cutout multi-select hides Net");
    const cutLayerSel = cutPanel.all(n => n.tagName === "SELECT" && n.getAttribute?.("aria-label") === "Layer")[0];
    assert.ok(cutLayerSel, "cutout multi-select renders Layer select");
    assert.ok(cutLayerSel.children.some(o => o.value === "Multi"), "cutout Layer choices include Multi");
    E.applyField(d, proj, ["cut1", "cut2"], "layer", "Multi", defs);
    assert.deepEqual([c1.layer, c2.layer], ["Multi", "Multi"]);
    // Mixed pour + cutout selection keeps Net scoped to pours and does not pollute cutouts.
    const mixPoly = E.sharedFields(d, ["cut1", "pour1"]);
    assert.equal(mixPoly.fields.find(f => f.key === "net").value, "GND", "mixed pour+cutout Net reads pour net");
    E.applyField(d, proj, ["cut1", "pour1"], "net", "VCC", defs);
    assert.equal(p1.net, "VCC");
    assert.equal(c1.net, undefined, "applyField net skips cutout polygons");
  } finally {
    for (const k of ["document", "Option", "WaffleNavHost"]) if (savedDom[k] === undefined) delete globalThis[k]; else globalThis[k] = savedDom[k];
  }
  assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
}
// A part on an alternate footprint flips to that footprint mirrored, and back to the original alternate.
{
  const pad = (number, x, y) => ({number, x, y, w: .8, h: .5, shape: "rect", layer: "Top"});
  const base = {name: "BASE", pads: [pad("1", -1, 0), pad("2", 1, 0)], shapes: []};
  const alt = {name: "ALT", pads: [pad("1", -2.5, .4), pad("2", 2.5, .4)], shapes: []};
  const proj = A.project("ghost");
  proj.library = [{id: "two", name: "Two", prefix: "U", footprint: base, footprints: [base, alt]}];
  const doc = {id: "b", kind: "pcb", name: "Board", items: [{id: "u1", kind: "part", def: "two", ref: "U1", x: 10, y: 5, angle: 0, layer: "Top", footprintName: "ALT"}]};
  proj.documents = [doc];
  const defs = () => new Map(proj.library.map(d => [d.id, d]));
  const pads = (fp, part) => fp.pads.map(q => [q.number, ...A.world([q.x, q.y], part).map(n => +n.toFixed(6)), q.layer]);
  B.flip(doc, proj, ["u1"]);
  const part = doc.items[0];
  assert.deepEqual(pads(A.placedFootprint(defs(), part, doc), part).map(r => r[1]), [12.5, 7.5], "the alternate's pads, mirrored");
  B.flip(doc, proj, ["u1"]);
  assert.deepEqual(A.placedFootprint(defs(), part, doc).name, "ALT", "flipping back restores the original alternate");
}
console.log("PASS pcb-edit");
