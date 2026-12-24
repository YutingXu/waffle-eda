"use strict";
// Poured copper against all other copper and limits (app/packages/drc/drc-pours.js): a pour, or copper with no pour
// (an imported region), that touches copper of another net is a Short-Circuit finding, also where copper of no net joins
// nets; areas of poured copper are compared with each other; Board Outline Clearance and keep-outs read poured copper.
// A finding names both nets, the layer and copper that a refill and a saved file leave as it is, so a waiver holds.
// The online check equals the batch, and compares only copper near other copper.
// Run: node tests/checks/drc-poured-copper.cjs
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "nav-common", "spatial", "net-ties", "connectivity", "altium-rules", "component-classes", "net-intent", "signals", "design-query-record", "rules", "project-rules", "drc", "checks", "drc-online", "drc-view",
  "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves", "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-pours"]) require(appFile(m + ".js"));
const PP = WafflePolygonPour, C = WafflePCBPours, U = WaffleUndoStore, R = WaffleRules, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const region = (net, box, o = {}) => C.region([rect(...box), ...(o.holes || [])], o.layer || "Top", net, o.polygon ? {polygon: o.polygon} : {});
const track = (id, net, points, layer = "Top") => ({id, kind: "track", net, layer, width: .2, points});
const pour = (id, net, box, o = {}) => PP.make(rect(...box), {id, net, layer: "Top", removeDeadCopper: false, ...o});
// A board of items and stored copper, its rules: Clearance .2, Short-Circuit not allowed, and those given.
function board(items, pours = [], more = [], {defs = [], ...fields} = {}) {
  const p = Waffle.project("Poured copper"), d = p.documents.find(d => d.kind === "pcb"), book = R.create();
  book.list = book.list.filter(r => ["clearance", "short"].includes(r.type));
  book.list.find(r => r.type === "clearance").gap = .2;
  for (const [type, set] of more) book.list.push({id: type, name: type, type, enabled: true, scope: {languageVersion: 1, source: "object"}, ...set});
  p.library.push(...defs);
  Object.assign(d, {outline: rect(0, 0, 40, 30), items, pcbDrawing: {pours}}, fields);
  WaffleSignals.attach(p);
  R.store(d, p, book);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const setRule = (b, type, set) => { const now = R.effective(b.d, b.p); R.store(b.d, b.p, {...now, list: now.list.map(r => r.type === type ? {...r, ...set} : r)}); };
const book = b => R.stored(b.d, b.p);
const batch = (b, o) => WaffleDRC.batch(b.d, b.defs, book(b), {project: b.p, ...o}).violations;
const poured = (b, o) => batch(b, o).filter(v => v.poured);
const fill = b => { PP.apply(b.d, b.defs, {project: b.p, reuse: false}); return b; };
const says = v => `${v.type} ${v.id} ${v.otherId ?? null} ${v.subject?.nets.join("+")} ${v.layer}`;
// The board with cutouts, each a ring.
const cutouts = (b, ...rings) => { const S = WaffleBoardShape; S.apply(b.d, {...S.rect({x: 0, y: 30, width: 40, height: 30}), cutouts: rings.map(r => r.map((q, k) => S.line(q, r[(k + 1) % r.length])))}); return b; };
const edge = gap => ["boardOutlineClearance", {gap}];

test("copper of another net in a pour or in an imported region is a short, one finding for each piece of copper", () => {
  const b = board([track("t", "B", [[2, 5], [30, 5]]), pour("gnd", "GND", [20, 2, 28, 8])],
    [region("A", [4, 4, 8, 6]), region("A", [10, 4, 14, 6]), region("GND", [20, 2, 28, 8], {polygon: "gnd"}), region("A", [32, 4, 36, 6])]);
  assert.deepEqual(poured(b).filter(v => v.type === "short").map(says), ["short null t A+B Top", "short null t A+B Top", "short gnd t B+GND Top"]);
  assert.deepEqual(poured(b).filter(v => v.type === "pourClearance").map(says), ["pourClearance null t A+B Top", "pourClearance null t A+B Top", "pourClearance gnd t B+GND Top"]);
  const keys = poured(b).map(v => WaffleChecks.fromDRC(v, b.d.id).key);
  assert.equal(new Set(keys).size, keys.length, "each has a key of its own");
  setRule(b, "short", {allowed: true});
  assert.deepEqual(poured(b).map(v => v.type), Array(3).fill("pourClearance"), "allowed by the Short-Circuit rule");
});

test("two pours of different nets are compared: apart, too near, overlapping and one inside the other", () => {
  const two = (box, net = "B", more) => board([pour("a", "A", [2, 2, 12, 12]), pour("b", net, box)], [region("A", [2, 2, 12, 12], {polygon: "a", ...more}), region(net, box, {polygon: "b"})]);
  const seen = b => poured(b).map(v => says(v) + (v.actual == null ? "" : " " + +v.actual.toFixed(6)));
  assert.deepEqual(seen(two([12.2, 2, 20, 12])), []);
  assert.deepEqual(seen(two([12.1, 2, 20, 12])), ["pourClearance a b A+B Top 0.1"]);
  const both = ["pourClearance a b A+B Top 0", "short a b A+B Top"];
  assert.deepEqual(seen(two([10, 5, 20, 8])), both, "overlapping");
  assert.deepEqual(seen(two([5, 5, 6, 6])), both, "inside");
  assert.deepEqual(seen(two([1, 1, 20, 20])), both, "around");
  assert.deepEqual(seen(two([5, 5, 6, 6], "B", {holes: [rect(4.7, 4.7, 6.3, 6.3)]})), [], "in an opening");
  assert.deepEqual(seen(two([5, 5, 6, 6], "B", {holes: [rect(4.9, 4.9, 6.1, 6.1)]})), ["pourClearance a b A+B Top 0.1"], "in an opening too small");
  assert.deepEqual(seen(two([10, 5, 20, 8], "A")), [], "one net");
  const other = two([10, 5, 20, 8]);
  other.d.pcbDrawing.pours[1].layer = other.d.items[1].layer = "Bottom";
  assert.deepEqual(seen(other), [], "two layers");
  const shelved = two([10, 5, 20, 8]);
  shelved.d.items[1].shelved = true;
  assert.deepEqual(seen(shelved), [], "a shelved pour has no copper");
});

test("copper of no net that joins nets is one short that names them all, also through more copper of no net", () => {
  const tracks = [track("a", "A", [[5, 1], [5, 5]]), track("b", "B", [[10, 1], [10, 5]]), track("c", "C", [[25, 1], [25, 5]])];
  const joined = [region("", [4, 4, 16, 6]), region("", [15, 5, 30, 8])];
  const shorts = poured(board(tracks, joined)).filter(v => v.type === "short");
  assert.deepEqual(shorts.map(says), ["short null a A+B+C Top"]);
  assert.equal(shorts[0].subject.bridge, true);
  assert.deepEqual(poured(board(tracks, [joined[0]])).filter(v => v.type === "short").map(says), ["short null a A+B Top"]);
  assert.deepEqual(poured(board(tracks.slice(0, 1), joined)).filter(v => v.type === "short"), [], "one net is no short");
  assert.deepEqual(poured(board([], [region("", [4, 4, 16, 6]), region("A", [2, 4, 5, 6]), region("B", [15, 4, 18, 6])])).filter(v => v.type === "short").map(says), ["short null null A+B Top"], "of regions alone");
  // A pad of no net joins the copper of its layers by its barrel; the lands of an unplated hole are apart.
  const pad = plated => poured(board([{id: "h", kind: "pad", number: "1", net: "", x: 10, y: 10, w: 3, h: 3, shape: "round", layer: "Multi", drill: 1, plated}],
    [region("A", [11.2, 8, 20, 12]), region("B", [11.2, 8, 20, 12], {layer: "Bottom"})])).filter(v => v.type === "short").map(says);
  assert.deepEqual([pad(true), pad(false)], [["short h h A+B Top"], []]);
});

test("poured copper keeps Board Outline Clearance to the outline and to a board cutout, and none is off the board", () => {
  const b = board([pour("p", "GND", [1, 5, 10, 15])], [region("GND", [.3, 5, 10, 15], {polygon: "p"}), region("A", [20, 20, 25, 29.4]), region("A", [38, 5, 44, 8]), region("A", [50, 5, 54, 8])], [edge(.5)]);
  const found = () => poured(b).map(v => says(v) + (v.actual == null ? "" : " " + +v.actual.toFixed(6)));
  assert.deepEqual(found(), ["boardOutlineClearance p null GND Top 0.3", "boardOutlineClearance null null A Top 0", "boardOutlineClearance null null A Top 0"]);
  cutouts(b, rect(26, 24, 29, 27));
  assert.equal(found().length, 3, "a cutout far enough away");
  cutouts(b, rect(26, 24, 29, 27), rect(18, 22, 19.9, 24));
  assert.equal(found().length, 4, "the cutout beside the copper");
  assert.ok(found().includes("boardOutlineClearance null null A Top 0.1"), found().join("; "));
  // An internal plane imported with a pullback of its own keeps that.
  const plane = pullback => poured(board([pour("p", "GND", [1, 5, 10, 15], {layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1"}, boardClearance: pullback})], [region("GND", [.3, 5, 10, 15], {polygon: "p", layer: "Inner 1"})], [edge(.5)])).length;
  assert.deepEqual([plane(.3), plane(.4), plane(undefined)], [0, 1, 1]);
  // The sides an arc is read by lie a little inside it: a fill that keeps the rule to the arc itself is no finding.
  const round = r => {
    const b = board([], [C.region([Array.from({length: 720}, (_, k) => [20 + r * Math.cos(k * Math.PI / 360), 15 + r * Math.sin(k * Math.PI / 360)])], "Top", "A", {})], [edge(.5)]), S = WaffleBoardShape;
    S.apply(b.d, {version: 1, contour: [S.arc([20, 15], 10, 0, 180, true), S.arc([20, 15], 10, 180, 360, true)], cutouts: []});
    return poured(b).length;
  };
  assert.deepEqual([round(9.5), round(9.48), round(9.51)], [0, 0, 1]);
});

test("a keep-out finds the poured copper of its layers, a pour's and an imported region's", () => {
  const keep = (id, layer, box) => ({id, kind: "graphic", layer, net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(...box)});
  const b = board([pour("p", "GND", [2, 2, 12, 12]), keep("top", "Top", [4, 4, 5, 5]), keep("all", "Keepout", [22, 4, 23, 5])],
    [region("GND", [2, 2, 12, 12], {polygon: "p"}), region("GND", [2, 2, 12, 12], {layer: "Bottom"}), region("A", [20, 2, 30, 12]), region("", [20, 2, 30, 12], {layer: "Bottom"})]);
  assert.deepEqual(poured(b).map(v => [v.what, says(v)].join(": ")), ["Keep-out: clearance p top GND Top", "Keep-out: clearance null all A Top", "Keep-out: clearance null all  Bottom"]);
  b.d.items[1].layer = "Bottom";
  assert.deepEqual(poured(b).map(says).slice(0, 1), ["clearance null top GND Bottom"]);
  b.d.items[2].keepoutRestrictions = Waffle.keepoutBits.via;
  assert.equal(poured(b).length, 1, "a keep-out for vias alone");
});

test("a waiver holds after a repour, on a pour and on copper with none, and covers no other copper", () => {
  const b = fill(board([pour("p", "GND", [2, 2, 18, 12], {clearance: .1}), track("t", "B", [[4, 6], [10, 6]])], [region("A", [25, 5, 30, 8]), region("A", [25, 10, 30, 13])]));
  b.d.pcbDrawing.pours = [...b.d.pcbDrawing.pours, ...[[25, 5, 30, 8], [25, 10, 30, 13]].map(box => region("A", box))].filter((r, k, list) => r.polygon || list.findIndex(x => String(x.bounds) === String(r.bounds)) === k);
  b.d.items.push(track("u", "B", [[27, 4], [27, 14]]));
  const at = (id, type) => poured(b).filter(v => v.id === id && v.type === type);
  const [near] = at("p", "pourClearance").filter(v => v.otherId === "t"), [first, second] = at(null, "short");
  assert.ok(near && first && second);
  for (const v of [near, first]) WaffleDRCWaivers.add(b.d, v);
  const split = () => WaffleDRCWaivers.split(b.d, poured(b));
  assert.deepEqual(split().waived.map(x => says(x.violation)), [near, first].map(says));
  // A move of the pour's far end and a refill: new regions, new positions.
  b.d.items[0].points = rect(2, 2, 16, 13);
  const loose = b.d.pcbDrawing.pours.filter(r => !r.polygon);
  fill(b);
  b.d.pcbDrawing.pours = b.d.pcbDrawing.pours.filter(r => r.polygon).concat(JSON.parse(JSON.stringify(loose)));
  assert.deepEqual(split().waived.map(x => says(x.violation)), [near, first].map(says));
  assert.ok(split().active.some(v => v.copper === second.copper && v.type === "short"), "the other region's short is not waived");
  const all = poured(b), kept = WaffleWaivers.match(b.p, all.map(v => WaffleChecks.fromDRC(v, b.d.id)));
  assert.equal(kept.active.length + kept.waived.length, all.length);
});

test("checking the rules of one net finds a component's pads on it, beside copper and beside poured copper", () => {
  const def = {id: "chip", name: "Chip", pins: [], footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
  const part = {id: "u", kind: "part", def: "chip", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC"}};
  const b = board([part, track("t", "A", [[10.65, 5], [10.65, 15]])], [region("B", [5, 5, 9.4, 15])], [], {defs: [def]});
  const found = net => WaffleDRC.checkNets(b.d, b.defs, book(b), [net], {project: b.p}).violations.map(v => v.title);
  const beside = "Pad U1-1 (Top Layer) VCC ↔ Track (Top Layer) A", under = "Poured copper B (Top) ↔ Pad U1-1 (Top Layer) VCC";
  assert.deepEqual([found("VCC"), found("A"), found("B")], [[beside, under], [beside], [under]]);
});

test("contact is what connectivity takes for contact", () => {
  const touches = gap => poured(board([track("t", "B", [[8.1 + gap, 4], [8.1 + gap, 6]])], [region("A", [4, 2, 8, 9])])).some(v => v.type === "short");
  assert.equal(WaffleConnectivity.kit.EPS, 1e-6);
  assert.deepEqual([touches(0), touches(5e-7), touches(1e-5)], [true, true, false]);
});

test("a refill keeps the Board Outline Clearance rule where a pour's own distance is less, and only then signs otherwise", () => {
  const make = (more, own) => board([pour("p", "GND", [-1, -1, 41, 31], own)], [], more);
  const b = fill(cutouts(make([edge(.5)]), Array.from({length: 24}, (_, k) => [20 + 3 * Math.cos(k * Math.PI / 12), 15 + 3 * Math.sin(k * Math.PI / 12)])));
  assert.deepEqual(poured(b), [], "a filled pour keeps the rule");
  assert.ok(Math.abs(b.d.pcbDrawing.pours[0].bounds[0] - .5) < .01);
  assert.equal(PP.inspectCopper(b.d, b.defs, {project: b.p}).state, "current");
  // Copper filled before the rule asked for more is reported until it is filled again.
  setRule(b, "boardOutlineClearance", {gap: .8});
  assert.equal(PP.inspectCopper(b.d, b.defs, {project: b.p}).state, "stale");
  assert.equal(poured(b).length, 1);
  assert.deepEqual(poured(fill(b)), []);
  const x = make([edge(.5)]), signed = boardClearance => { x.d.items = [{...x.d.items[0], boardClearance}]; return PP.polygonSignatures(x.d, x.defs, {project: x.p}).p; };
  assert.equal(signed(0), signed(.5), "a pour filled as with a distance of the rule's signs as that");
  assert.notEqual(signed(.5), signed(.7));
  assert.ok(Math.abs(fill(make([edge(.5)], {boardClearance: .7})).d.pcbDrawing.pours[0].bounds[0] - .7) < .01, "its own larger distance stands");
  assert.ok(Math.abs(fill(make([edge(.5)], {layer: "Inner 1", boardClearance: .2, powerPlane: {sourceLayer: "PLANE1"}})).d.pcbDrawing.pours[0].bounds[0] - .2) < .01, "a plane's pullback stands");
});

// The board's online check after an edit: the engine's findings and the pour session's.
function online(b) {
  const engine = WaffleDRCView.online({budget: 30}), session = WaffleDRCPours.session();
  const hint = () => {
    const from = engine.at(), changes = U.recordedChanges(b.d, from, 8192), v = U.documentVersions(b.d, b.p, true);
    return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project: b.p, journal: U,
      geometry: WaffleResolvedGeometry.read({kind: "editor", project: b.p, root: b.d})};
  };
  return () => {
    U.touch(b.p); U.sync(b.p);
    const {violations} = engine.update(b.d, b.defs, book(b), hint()), v = U.documentVersions(b.d, b.p, true);
    const it = session.steps(b.d, b.defs, book(b), {project: b.p, journal: U, key: [v.floor, v.outer, v.library].join("/"), seq: U.recordedChanges(b.d)?.seq});
    let r = it.next(); while (!r.done) r = it.next();
    return {pours: r.value, violations};
  };
}

test("online equals the batch over random edits and refills of pours, regions, keep-outs, edges and copper of no net", () => {
  const modes = {full: 0, incremental: 0}, types = {};
  for (let seed = 1; seed <= 6; seed++) {
    let s = seed * 7919;
    const rnd = n => (s = (s * 48271) % 2147483647) / 2147483647 * n, pick = l => l[Math.floor(rnd(l.length))], NETS = ["", "A", "B", "C"], LAYERS = ["Top", "Bottom"];
    const box = (w, h) => { const x = rnd(40 - w) - 1, y = rnd(30 - h) - 1; return [x, y, x + w, y + h].map(v => +v.toFixed(2)); };
    const items = [];
    for (let k = 0; k < 5; k++) items.push(pour("p" + k, pick(NETS), box(8 + rnd(12), 6 + rnd(12)), {layer: pick(LAYERS), pourIndex: k, clearance: pick([.05, .2]), priority: k}));
    for (let k = 0; k < 14; k++) { const x = rnd(36) + 1, y = rnd(26) + 1; items.push(k % 3 ? track("t" + k, pick(NETS), [[x, y], [x + rnd(5), y + rnd(5)]], pick(LAYERS)) : {id: "v" + k, kind: "via", net: pick(NETS), x, y, diameter: .6, drill: .3, layer: "Multi"}); }
    for (let k = 0; k < 3; k++) items.push({id: "k" + k, kind: "graphic", layer: pick(["Top", "Keepout"]), net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(...box(2, 2))});
    // The copper with no pour: a refill of the board leaves it, its regions the objects they were.
    const loose = Array.from({length: 8}, () => region(pick(NETS), box(1 + rnd(5), 1 + rnd(5)), {layer: pick(LAYERS)}));
    const b = board(items, loose.slice(), [edge(.4)]);
    const refill = () => { PP.apply(b.d, b.defs, {project: b.p}); b.d.pcbDrawing.pours = b.d.pcbDrawing.pours.filter(r => r.polygon).concat(loose); };
    refill(); U.reset();
    const check = online(b);
    check(); check();
    for (let step = 0; step < 24; step++) {
      const i = pick(b.d.items), dx = rnd(3) - 1.5, dy = rnd(3) - 1.5, what = rnd(1);
      if (what < .15 && i.kind !== "polygon" && !i.keepout) i.net = pick(NETS);
      else if (what < .25 && loose.length) loose.splice(Math.floor(rnd(loose.length)), 1);
      else if (what < .35) loose.push(region(pick(NETS), box(3, 2), {layer: pick(LAYERS)}));
      else if (i.points) i.points = i.points.map(q => [q[0] + dx, q[1] + dy]); else { i.x += dx; i.y += dy; }
      if (rnd(1) < .7) refill();
      const now = check(), full = batch(b, {types: ["clearance", "short", "boardOutlineClearance"], limit: 1e6});
      modes[now.pours.mode]++;
      assert.deepEqual(now.pours.violations, full.filter(v => v.poured).map(({ruleSet, ...v}) => v), "seed " + seed + " step " + step + " (" + now.pours.mode + ")");
      const rest = list => list.filter(v => !v.poured && ["clearance", "boardOutlineClearance"].includes(v.type)).map(v => says(v) + " " + v.actual + " " + v.at).sort();
      assert.deepEqual(rest(now.violations), rest(full), "seed " + seed + " step " + step);
      for (const v of full) if (v.poured && v.what !== "Polygon clearance") { const k = v.subject.bridge ? "bridge" : v.otherId == null && v.type !== "boardOutlineClearance" ? v.type + " of regions" : v.what === "Keep-out" ? "keep-out" : v.type; types[k] = (types[k] || 0) + 1; }
    }
  }
  assert.ok(modes.incremental > modes.full, JSON.stringify(modes));
  for (const k of ["short", "pourClearance", "boardOutlineClearance", "keep-out", "bridge", "pourClearance of regions", "short of regions"]) assert.ok(types[k] > 4, k + ": " + JSON.stringify(types));
});

test("of thousands of regions only those near each other are compared, and a refill of one compares it alone", () => {
  const N = 60, cell = (c, r, w = .8) => [1 + c, 1 + r, 1 + c + w, 1 + r + w], pours = [];
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) pours.push(region("N" + (r * N + c), cell(c, r)));
  const b = board([], pours, [], {outline: rect(0, 0, 62, 62)}), G = WaffleGeometry, real = G.pouredCopper, session = WaffleDRCPours.session();
  let read = 0, seq = 0;
  const run = () => {
    read = 0;
    const it = session.steps(b.d, b.defs, book(b), {project: b.p, key: "board", seq: seq++, changes: {ids: new Set(), items: new Map()}});
    let r = it.next(); while (!r.done) r = it.next();
    return r.value;
  };
  globalThis.WaffleGeometry = {...G, pouredCopper: (...a) => { read++; return real(...a); }};
  try {
    run();
    assert.deepEqual(run().violations, []);
    assert.ok(read < 5 * N * N, "regions read by a full check: " + read + " for " + N * N);
    b.d.pcbDrawing.pours = pours.map((r, k) => k === 30 * N + 30 ? region(r.net, cell(30, 30, .95)) : r);
    const after = run();
    assert.equal(after.mode, "incremental", after.why);
    assert.equal(after.violations.length, 3, "the regions right of it, below and between them");
    assert.ok(read < 30, "regions read after a refill of one: " + read);
    assert.deepEqual(after.violations, WaffleDRCPours.verify(b.d, b.defs, book(b), {project: b.p}).violations);
  } finally { globalThis.WaffleGeometry = G; }
});

console.log(passed + " poured copper tests passed");
