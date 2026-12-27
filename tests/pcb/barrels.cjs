"use strict";
// The barrel of a plated hole is copper of its net on every layer the hole goes through, also where it has no land
// wider than the hole (a bare barrel: WaffleResolvedLand.bare). There a pour of another net keeps the hole clearance
// and one of its own net joins it by the connect rule, the hole standing in for the land; a track of its net is joined
// and another net's is a short and an obstacle. Vias and pads, free and of a footprint, get one answer.
// Run: node tests/pcb/barrels.cjs
const assert = require("node:assert/strict"), {guard} = require("../support/packed-mirror.cjs");
const H = require("./support/copper-truth/host.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["autorouter", "bus-route", "length-tuning"]) require(appFile(name + ".js"));
const A = Waffle, PP = WafflePolygonPour, L = WaffleLayers, R = WaffleRules;
const rect = (a, b, c, d) => [[a, b], [c, b], [c, d], [a, d]], json = JSON.stringify, LAYER = "Inner 2";
const tests = [], test = (name, run) => tests.push([name, run]);

// ---------------------------------------------------------------- boards
const DRILL = .8, via = {kind: "via", layer: "Multi", diameter: 1.6, drill: DRILL}, pad = {kind: "pad", layer: "Multi", number: "1", w: 1.6, h: 1.6, angle: 0, drill: DRILL, shape: "round"};
const land = (item, size) => ({...item, stackMode: "full", padStack: {[LAYER]: item.kind === "via" ? {diameter: size} : {w: size, h: size}}});
const slot = {...land(pad, 0), w: 2.6, slotLength: 2, slotAngle: 20};
const BARE = {
  "a via with its land removed": land(via, 0), "a via with a land as wide as its hole": land(via, DRILL), "a via with a land narrower than its hole": land(via, .6),
  "a via no wider than its hole": {...via, diameter: DRILL}, "a via narrower than its hole": {...via, diameter: .6},
  "a pad with its land removed": land(pad, 0), "a pad with a land as wide as its hole": land(pad, DRILL), "a pad with a land narrower than its hole": land(pad, .6),
  "a pad on one layer": {...pad, layer: "Top"}, "a plated pad that is only a hole": {...pad, w: DRILL, h: DRILL, holeOnly: true}, "a slot with its land removed": slot,
};
const LANDED = {"a via": via, "a pad": pad, "a via with a small land": land(via, 1), "a via back-drilled there": {...land(via, 0), backdrill: {from: "bottom", toLayer: "Inner 1", diameter: 1}},
  "a blind via that ends above": {...land(via, 0), fromLayer: "Top", toLayer: "Inner 1"}, "an unplated hole": {...land(pad, 0), plated: false}};
// The hole OBJ of net A at (10, 10), free or of a part turned 30 degrees, and `items`. (mirrored: its part is, and the
// hole lies 8 mm from the part's origin.)
function board(hole, items, {part = false, mirrored = false, rules = null} = {}) {
  const p = A.project("Barrels"), off = mirrored ? 8 : 0, [x, y] = A.world([off, 0], {x: 0, y: 0, angle: 30, mirror: mirrored}), at = {x: 10 - x, y: 10 - y, ...(mirrored && {mirror: true})};
  if (part) p.library.push({id: "hole", name: "Hole", prefix: "H", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{number: "1", w: hole.diameter, h: hole.diameter, shape: "round", angle: 0, net: "A", ...hole, x: off, y: 0}]}});
  const d = {id: "board", name: "Board", kind: "pcb", outline: rect(0, 0, 20, 20), stackup: WaffleStackup.build(Array(4).fill("Signal")), items: structuredClone([
    part ? {id: "OBJ", kind: "part", def: "hole", ref: "H1", value: "", ...at, angle: 30, layer: "Top", pinNets: hole.kind === "via" ? {} : {1: "A"}} : {id: "OBJ", net: "A", ...at, ...hole}, ...items])};
  p.documents = [d]; WaffleSignals.attach(p); if (rules) R.store(d, p, rules);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const each = (forms, run) => { for (const [name, hole] of Object.entries(forms)) for (const part of [false, true]) run(hole, {part}, (part ? "in a part, " : "") + name); };
const pour = (net, more = {}) => ({...PP.make(rect(4, 4, 16, 16), {layer: LAYER, net, removeDeadCopper: false}), id: "POUR", ...more});
const track = (net, points, id = "T") => ({id, kind: "track", net, layer: LAYER, width: .2, points});
const pin = (net, id, x, y) => ({id, kind: "pad", net, number: "1", layer: LAYER, x, y, w: 1, h: 1, drill: 0, angle: 0, shape: "rect"});
const connect = rule => { const s = R.migrate(R.defaults()); for (const r of s.list) if (r.type === "polygonConnect") { Object.assign(r, rule); delete r.kinds; } return s; };
// Rules that ask 0.45 mm of net A.
const wide = () => {
  const s = R.migrate(R.defaults()), own = s.list.find(r => r.type === "clearance");
  s.list.unshift({...structuredClone(own), id: "net", name: "Net A", priority: 1, gap: .45, scope: {languageVersion: 1, source: "object where net.name = 'A'"}});
  s.list.slice(1).forEach((r, k) => { if (r.type === "clearance") r.priority = k + 2; });
  return s;
};
const CONNECT = {direct: {style: "direct"}, "four spokes": {style: "relief", conductorWidth: .25, airGap: .2, entries: 4, angle: 90}, "two spokes": {style: "relief", conductorWidth: .3, airGap: .35, entries: 2, angle: 45}, none: {style: "none"}};

// ---------------------------------------------------------------- what the consumers say
const fill = b => { PP.apply(b.d, b.defs, {project: b.p, reuse: false}); return b; };
const poured = d => (d.pcbDrawing?.pours || []).map(r => PP.rings(r).map(g => Array.from(g, v => +v.toFixed(5))));
const joinedTo = d => json((d.pcbDrawing?.pours || []).map(r => r.links || [])).includes("OBJ");
const wallOf = ({d, defs}) => { const o = d.items[0], part = o.kind === "part" ? o : null; return WafflePCBAppearance.padDrillCore(part ? defs.get("hole").footprint.pads[0] : o, part); };
// The least distance from the hole's wall to an edge of the poured copper, and to tracks.
const edge = b => { const c = wallOf(b); return Math.min(...poured(b.d).flat().flatMap(g => Array.from({length: g.length / 2}, (_, i) => { const j = (i + 1) % (g.length / 2); return WaffleGeometry.segmentDistance([g[2 * i], g[2 * i + 1]], [g[2 * j], g[2 * j + 1]], c[0], c.at(-1)); }))) - DRILL / 2; };
const past = (b, items) => { const c = wallOf(b); return Math.min(...items.filter(t => t.points && t.layer === LAYER).flatMap(t => t.points.slice(1).map((q, i) => WaffleGeometry.segmentDistance(t.points[i], q, c[0], c.at(-1)) - (DRILL + t.width) / 2))); };
const near = (a, b, text) => assert.ok(Math.abs(a - b) < .006, `${text}: ${a}, not ${b}`);
const joined = b => { const c = WaffleConnectivity.inspectFull(b.d, b.defs, {project: b.p}), kept = WaffleConnectivity.inspect(b.d, b.defs, undefined, {project: b.p});
  const say = c => ({islands: c.nets.find(x => x.name === "A")?.islands, airwires: c.airwires.length, shorts: c.shorts.length}); assert.deepEqual(say(kept), say(c), "the kept pass says the same"); return say(c); };
const stale = p => PP.inspectCopper(H.boardOf(p), H.defsOf(p), {project: p}).stale;

// ---------------------------------------------------------------- the question
test("which holes are bare on a layer", () => {
  const bare = (hole, layer) => WaffleResolvedLand.bare({...hole, x: 0, y: 0}, null, layer, null);
  for (const [name, hole] of Object.entries(BARE)) { assert.equal(bare(hole, LAYER), true, name); assert.equal(bare(hole, "Top"), !!hole.holeOnly || !hole.padStack && hole.diameter <= DRILL, name + " on Top"); }
  for (const [name, hole] of Object.entries(LANDED)) assert.equal(bare(hole, LAYER), false, name);
  assert.equal(L.holeOn({kind: "pad", layer: "Multi", drill: 0}, null, LAYER, null), false, "no drill");
  assert.equal(L.holeOn({...via, fromLayer: "Inner 1", toLayer: "Bottom"}, null, "Top", null), false, "outside a via's span");
});

// ---------------------------------------------------------------- pours
test("another net's pour or plane keeps the hole clearance from the wall", () => {
  each(BARE, (hole, o, name) => {
    for (const [text, item] of [["a pour", pour("B")], ["a pour of no net", pour("")], ["a plane", pour("B", {powerPlane: {sourceLayer: "PLANE1"}})]]) near(edge(fill(board(hole, [item], o))), .2, `${text} beside ${name}`);
  });
});
test("the clearance is the one the rules give the pad or via, by its net too", () => {
  each(BARE, (hole, o, name) => near(edge(fill(board(hole, [pour("B")], {...o, rules: wide()}))), .45, name));
  // (the greater of the cell of a hole and that of a via or a pad, also where its own net's pour keeps clear)
  const cells = connect(CONNECT.none); cells.list.find(r => r.type === "clearance").objects = {"poly-hole": .35, "via-poly": .6, "th-poly": .5};
  each(BARE, (hole, o, name) => { for (const net of ["A", "B"]) near(edge(fill(board(hole, [pour(net)], {...o, rules: cells}))), hole.kind === "via" ? .6 : .5, `${name} and a pour of ${net}`); });
});
test("a rule holds it by the greater of its own gap and the hole's, from Altium or not", () => {
  for (const [hole, via, th] of [[.2, .5, .35], [.45, .3, .3], [.1, .2, .4]]) for (const altium of [true, false]) each(BARE, (item, o, name) => {
    const rules = connect(CONNECT.none), rule = rules.list.find(r => r.type === "clearance"); rule.objects = {"poly-hole": hole, "via-poly": via, "th-poly": th};
    for (const net of ["A", "B"]) {
      const b = board(item, [pour(net)], o), want = Math.max(hole, item.kind === "via" ? via : th);
      R.store(b.d, b.p, rules, altium ? new Map([[rule.id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: 1}}]]) : undefined);
      near(edge(fill(b)), want, `${name} and a pour of ${net}, ${altium}`);
      assert.deepEqual(WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations, [], name);
      // Copper that kept the hole's gap alone needs a fill where that is less.
      const real = globalThis.WaffleRules; globalThis.WaffleRules = {...R, kit: {...R.kit, wallGap: r => R.kit.clearanceGap(r, "poly", "hole")}};
      try { fill(b); } finally { globalThis.WaffleRules = real; }
      assert.deepEqual(stale(H.reopen(b.p)), want > hole ? ["POUR"] : [], name + ": its copper from before");
      if (want > hole && net === "B") assert.deepEqual(WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations.filter(v => v.what === "Hole clearance").map(v => v.required), [want], name);
    }
  });
});
test("the check asks for the gap the pour keeps at a hole with no land: on a plane, and where a back-drill took a via's barrel", () => {
  const altium = (b, objects) => { const s = R.migrate(R.defaults()), r = s.list.find(r => r.type === "clearance"); r.objects = objects;
    R.store(b.d, b.p, s, new Map([[r.id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: 1}}]])); return fill(b); };
  const found = b => WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations.map(v => [v.what, v.actual, v.required]);
  // An internal plane with no clearance of its own is cut by the rule's gap to holes.
  each({...BARE, "an unplated pad without a land": {...land(pad, 0), plated: false}}, (item, o, name) => {
    const b = altium(board(item, [pour("B", {powerPlane: {sourceLayer: "PLANE1"}})], o), {"poly-hole": .2, "th-poly": .5, "via-poly": .5});
    near(edge(b), .2, name); assert.deepEqual(found(b), [], "a plane beside " + name);
  });
  // Where a back-drill took the barrel, a hole is left, of a footprint's via too.
  for (const part of [false, true]) {
    const b = altium(board(LANDED["a via back-drilled there"], [pour("B")], {part}), {"poly-hole": .3, "th-poly": .5, "via-poly": .5});
    assert.deepEqual(found(b), [], "a back-drilled via, " + part);
  }
});
test("its own net's pour joins it by the connect rule, as a land of the hole's shape", () => {
  each(BARE, (hole, o, name) => {
    // The same board with a land that is the hole, round a drill too small to matter.
    const shape = hole.slotLength ? {w: slot.slotLength, h: DRILL, shape: "round", angle: 20} : hole.kind === "via" ? {diameter: DRILL} : {w: DRILL, h: DRILL, shape: "round"};
    const {slotLength, slotAngle, holeOnly, ...rest} = hole, twin = {...rest, layer: "Multi", w: 1.6, h: 1.6, drill: .05, stackMode: "full", padStack: {[LAYER]: shape}};
    for (const [style, rule] of Object.entries(CONNECT)) for (const more of [{}, {fillMode: "hatched", hatchPitch: .9, hatchWidth: .3, hatchAngle: 45}]) {
      const [b, t] = [hole, twin].map(h => fill(board(h, [pour("A", more)], {...o, rules: connect(rule)}))), text = `${name}, ${style}${more.fillMode ? ", hatched" : ""}`;
      assert.ok(poured(b.d).length); assert.deepEqual(poured(b.d), poured(t.d), text); assert.equal(joinedTo(b.d), style !== "none", text);
    }
  });
});
test("it is joined by its own rule and leaves a land or another such hole of the same number in its part to theirs", () => {
  const scoped = (hole, other) => { // (a rule for the pads with the larger drill, before the one for every pad)
    const s = connect(CONNECT[other]), all = s.list.find(r => r.type === "polygonConnect"); all.priority = 2;
    s.list.unshift({...structuredClone(all), ...CONNECT[hole], id: "holes", name: "Holes", priority: 1, scope: {languageVersion: 1, source: "pad where drill > 0.5 mm"}}); return s;
  };
  const others = {"a land": {layer: LAYER, w: 1.6, h: 1.6, shape: "rect", drill: 0}, "a smaller hole": {layer: "Top", w: 1, h: 1, shape: "round", drill: .4}};
  for (const [name, hole] of Object.entries(BARE)) if (hole.kind === "pad") for (const [mine, its] of [["none", "direct"], ["direct", "none"], ["four spokes", "direct"], ["direct", "four spokes"]]) for (const first of [true, false]) for (const [what, other] of Object.entries(others)) {
    // (`number`: the hole's. Under a number of its own nothing is shared.)
    const make = number => {
      const b = board({...hole, number}, [pour("A")], {part: true, rules: scoped(mine, its)}), {pads} = b.defs.get("hole").footprint; b.d.items[0].pinNets = {1: "A", 2: "A"};
      pads[first ? "push" : "unshift"]({...other, kind: "pad", number: "1", x: 3, y: 0, angle: 0, plated: true}); return b;
    };
    const text = `${name}, ${mine}, ${first ? "before" : "after"} ${what}, ${its}`, b = fill(make("1")), old = make("1"); earlier(() => fill(old));
    assert.deepEqual(poured(b.d), poured(fill(make("2")).d), text);
    if (json(poured(old.d)) !== json(poured(b.d))) assert.deepEqual(stale(H.reopen(old.p)), ["POUR"], text + ": its copper from before");
    // (the same copper under the signature before this one)
    const first4 = make("1"), d4 = first4.d; earlier(() => { fill(first4); d4.pcbDrawing.pourSignatures = PP.polygonSignatures(d4, first4.defs, {project: first4.p, signatureVersion: 4}); });
    d4.pcbDrawing.pourSignatureVersion = 4; for (const i of d4.items) delete i.copperBasis;
    assert.deepEqual(stale(H.reopen(first4.p)), stale(H.reopen(old.p)), text + ": signed before version 5");
  }
});
test("a plane keeps its own style there", () => {
  const plane = geometry => pour("A", {powerPlane: {sourceLayer: "PLANE1", via: geometry, pad: geometry}, connectStyle: "relief", viaConnectStyle: "relief"});
  each(BARE, (hole, o, name) => {
    const b = fill(board(hole, [plane({expansion: .3, airGap: .25, width: .3, entries: 4})], o)); assert.ok(joinedTo(b.d), name);
    if (!hole.slotLength) assert.equal(json(poured(b.d)), json(poured(fill(board(hole.kind === "via" ? via : pad, [plane({expansion: .3, airGap: .25, width: .3, entries: 4})], o)).d)), name + ": as with its land");
  });
});
test("a refill in a session follows a land that is removed, restored and undone", () => {
  for (const [full, none] of [[via, land(via, 0)], [pad, land(pad, 0)]]) for (const net of ["A", "B"]) {
    const others = Array.from({length: 12}, (_, k) => ({id: "V" + k, kind: "via", net: k % 2 ? "B" : "C", layer: "Multi", x: 5 + k % 4 * 3, y: 5 + Math.floor(k / 4) * 4.5, diameter: .6, drill: .3}));
    const b = board(full, [pour(net), ...others]), sessions = new Map(), box = i => PP._internal.itemBox(i, b.defs), bare = {stackMode: none.stackMode, padStack: none.padStack}, whole = {stackMode: undefined, padStack: undefined};
    let area = {sessions, dirtyBoxes: null, changedItems: null}; const seen = [];
    for (const change of [null, bare, whole, bare, {x: 10.7}, {net: "C"}, {net: "A"}, {drill: .7}, whole]) {
      if (change) { const was = b.d.items[0]; b.d.items[0] = JSON.parse(json({...was, ...change})); area = {sessions, dirtyBoxes: [box(was), box(b.d.items[0])], changedItems: new Set(["OBJ"])}; }
      const live = PP.repourAll(b.d, b.defs, {project: b.p, area, reuse: false}).regions, all = PP.repourAll(b.d, b.defs, {project: b.p, reuse: false}).regions;
      assert.ok(json(live) === json(all), `live is full after ${json(change)}`); seen.push(json(live.map(r => PP.rings(r).map(g => Array.from(g)))));
    }
    assert.equal(seen[2], seen[0], "the land back, the copper back"); assert.equal(seen[3], seen[1]); if (net === "B" || full === pad) assert.notEqual(seen[1], seen[0], "the copper is another without the land");
  }
});

// ---------------------------------------------------------------- connectivity and routers
test("a track of its net that reaches it is joined, another net's is a short", () => {
  each(BARE, (hole, o, name) => {
    assert.deepEqual(joined(board(hole, [track("A", [[10.2, 10], [16, 10]]), pin("A", "M", 16, 10)], o)), {islands: 1, airwires: 0, shorts: 0}, name);
    assert.equal(joined(board(hole, [track("B", [[6, 10], [14, 10]])], o)).shorts, 1, name);
    assert.equal(joined(board(hole, [track("B", [[6, 11], [14, 11]])], o)).shorts, 0, name + ", beside the wall");
    const filled = fill(board(hole, [pour("A"), pin("A", "M", 14, 10)], {...o, rules: connect(CONNECT["four spokes"])})); assert.equal(joined(filled).islands, 1, name + ", by a pour");
  });
  // (a hole in a cutout of the board joins nothing, with a land or without one)
  const lost = (hole, o) => {
    const b = board(hole, [pin("A", "M", 16, 10)], o), S = WaffleBoardShape, line = g => S.polySegments(g, true);
    S.apply(b.d, {contour: line(b.d.outline), cutouts: [line(rect(8, 8, 12, 12))]}, "test"); assert.ok(WaffleBoardShape.inCutout(b.d, [10, 10])); return joined(b);
  };
  for (const part of [false, true]) for (const hole of [via, pad]) assert.deepEqual(lost(land(hole, 0), {part}), lost(hole, {part}), `${hole.kind} in a cutout`);
  for (const name of ["a via back-drilled there", "a blind via that ends above"]) assert.equal(joined(board(LANDED[name], [track("B", [[6, 10], [14, 10]])])).shorts, 0, name);
});
test("the routers go round it for another net and may end on it for its own", () => {
  each(BARE, (hole, o, name) => {
    const b = board(hole, [pin("B", "S1", 4, 10), pin("B", "S2", 16, 10)], o), by = WaffleRouter.route(b.d, b.defs, {net: "B", layer: LAYER, from: [4, 10], to: [16, 10], project: b.p});
    assert.ok(by.ok && past(b, by.plan.add) > .2 - 1e-3, `the interactive router and ${name}: ${past(b, by.plan.add)}`);
    const auto = WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p}).add; assert.ok(auto.length && past(b, auto) > .2 - 1e-3, `the autorouter and ${name}: ${past(b, auto)}`);
    const own = WaffleRouter.route(b.d, b.defs, {net: "A", layer: LAYER, from: [10, 10], to: [10, 16], project: b.p}); assert.ok(own.ok, name);
    const clear = (net, y) => WaffleLength.clearanceFor(b.d, b.defs, {net, layer: LAYER, clearance: .2, gap: 0})(9.99, y, 10.01, y, .1);
    assert.deepEqual([clear("B", 10.65), clear("B", 12.5)], [false, true], `length tuning and ${name}`);
  });
});
test("the autorouter goes round the land of a footprint's via that names no net", () => {
  // (`auto`: the least distance from the hole's wall to a track laid past it on the layer)
  const auto = hole => {
    const b = board({...hole, net: ""}, [pin("B", "S1", 4, 10), pin("B", "S2", 16, 10)], {part: true}), [p] = b.defs.get("hole").footprint.pads; for (const k of ["number", "w", "h"]) delete p[k];
    return past(b, WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p}).add);
  };
  for (const more of [{}, {fromLayer: "Top", toLayer: "Inner 2"}]) assert.ok(auto({...via, ...more}) > .6 - 1e-3, `its land, ${auto({...via, ...more})} from the wall`);
  assert.ok(auto({...via, fromLayer: "Top", toLayer: "Inner 1"}) < 0, "one that ends above is not in the way");
  assert.ok(auto({kind: "via", layer: "Multi", drill: DRILL}) < 0, "one of no stated size is left out");
});
test("net length counts a net open where connectivity does", () => {
  each(BARE, (hole, o, name) => {
    if (hole.kind === "pad") for (const [x, open] of [[10, false], [10.3, false], [11.4, true]]) {
      const b = board(hole, [track("A", [[x, 10], [16, 10]]), pin("A", "M", 16, 10)], o);
      assert.deepEqual([!!WaffleLength.netLength(b.d, b.defs, "A", {project: b.p}).unrouted, joined(b).airwires > 0], [open, open], `${name}, a track from ${x}`);
    }
  });
});
test("topology and bus routing ask the same of a via", () => {
  // (a lane on the layer starts at the via wherever its barrel is, as a track there may end on it)
  const {drill, ...undrilled} = via, UNDRILLED = {"a via that states no drill": undrilled, "a via with a drill of 0": {...via, drill: 0}, "a blind via that states no drill": {...undrilled, fromLayer: "Inner 1", toLayer: "Bottom"},
    "a via that states no drill and ends above": {...undrilled, fromLayer: "Top", toLayer: "Inner 1"}, "a via that states no drill, its land removed": land(undrilled, 0)};
  for (const [name, hole] of Object.entries({...BARE, ...LANDED, ...UNDRILLED})) if (hole.kind === "via") {
    const b = board(hole, []), starts = WaffleBusRoute.membersNear(b.d, b.defs, ["A"], [10, 10], {layer: LAYER}).length > 0, meets = joined(board(hole, [track("A", [[10, 10], [16, 10]])])).islands === 1;
    assert.equal(starts, !/above|back-drilled|no drill, its/.test(name), name); assert.equal(starts, meets, name + ": as connectivity has it");
  }
  const seen = hole => { const b = board(hole, [track("A", [[10, 10], [16, 10]]), pin("A", "M", 16, 10), {...pin("A", "N", 10, 15), layer: "Top"}, {...track("A", [[10, 10], [10, 15]], "U"), layer: "Top"}]); return WaffleTopology.analyze(b.d, b.defs, "A"); };
  for (const [name, hole] of Object.entries({...BARE, "a via that states no drill": undrilled, "a via with a drill of 0": UNDRILLED["a via with a drill of 0"]})) if (hole.kind === "via") assert.deepEqual([seen(hole).unconnected.length, seen(hole).shape], [seen(via).unconnected.length, seen(via).shape], name);
  assert.equal(seen(via).unconnected.length, 0); assert.ok(seen(LANDED["a blind via that ends above"]).unconnected.length, "a via that ends above does not join the track");
});

// ---------------------------------------------------------------- stored copper from before
// What an earlier build does: to it there is no copper at a hole without a land.
function earlier(run) {
  const now = globalThis.WaffleLayers; globalThis.WaffleLayers = {...now, holeOn: () => false};
  try { return run(); } finally { globalThis.WaffleLayers = now; }
}
test("only copper near such a hole needs a fill, and once", () => {
  const before = b => { earlier(() => fill(b)); return H.reopen(b.p); };
  each({"a via with its land removed": BARE["a via with its land removed"], "a pad with its land removed": land(pad, 0), "a slot with its land removed": slot}, (hole, o, name) => {
    for (const net of ["A", "B"]) {
      const old = before(board(hole, [pour(net), {...pour(net), id: "TOP", layer: "Top"}, {...pour(net), id: "FAR", points: rect(1, 1, 4, 4)}], o));
      assert.deepEqual(stale(old), ["POUR"], `${name} and a pour of ${net}`);
      const now = H.mcp(old, "pour", {action: "repour_stale"}).project; assert.deepEqual(stale(now), []); assert.deepEqual(stale(H.reopen(now)), [], "also when it is opened again");
    }
  });
  each(LANDED, (hole, o, name) => {
    const b = board(hole, [pour("B")], o), old = before(b), is = d => json([poured(d), d.items.find(i => i.id === "POUR").copperBasis.inputs]), was = is(H.boardOf(old)); assert.deepEqual(stale(old), [], name);
    PP.apply(H.boardOf(old), H.defsOf(old), {project: old, reuse: false}); assert.ok(is(H.boardOf(old)) === was, name + ": poured and signed as it was");
  });
});
test("its copper from before is found in a mirrored part, and on a plane that keeps clear of its net", () => {
  const before = b => { earlier(() => fill(b)); return H.reopen(b.p); };
  for (const hole of [land(via, 0), land(pad, 0)]) for (const net of hole.kind === "via" ? ["A", "B"] : ["A"]) {
    const b = board(hole, [pour(net)], {part: true, mirrored: true}); near(wallOf(b)[0][0], 10, "the hole is where the others are");
    assert.deepEqual(stale(before(b)), ["POUR"], `${hole.kind} and a pour of ${net}`);
  }
  each(BARE, (hole, o, name) => {
    const plane = expansion => { const g = {expansion, airGap: .25, width: .3, entries: 4}; return pour("A", {powerPlane: {sourceLayer: "PLANE1", via: g, pad: g}, connectStyle: "none", viaConnectStyle: "none"}); };
    const old = before(board(hole, [plane(.3)], o)); assert.deepEqual(stale(old), ["POUR"], name);
    const now = H.mcp(old, "pour", {action: "repour_stale"}).project; near(edge({d: H.boardOf(now), defs: H.defsOf(now)}), .5, name); assert.deepEqual(stale(now), [], name);
    if (hole.kind === "pad") assert.deepEqual(stale(before(board(hole, [plane(0)], o))), [], name + ", without an expansion");
  });
});
test("a pour that ends short of such a hole stays current", () => {
  // (0.1 mm from the wall is not short of it: the pour kept 0.2 mm clear)
  const by = board(land(pad, 0), [pour("A", {points: rect(10.5, 4, 16, 16)})], {rules: connect(CONNECT.direct)}); earlier(() => fill(by)); assert.deepEqual(stale(H.reopen(by.p)), ["POUR"]);
  // (nor is one that its spokes reach across a wide air gap)
  const wideGap = board(land(via, 0), [pour("A", {points: rect(11.7, 4, 16, 16)})], {rules: connect({style: "relief", conductorWidth: .3, airGap: 1.2, entries: 4, angle: 90})}); earlier(() => fill(wideGap)); assert.deepEqual(stale(H.reopen(wideGap.p)), ["POUR"]);
  each(BARE, (hole, o, name) => {
    if (hole.kind === "pad" && hole.layer !== "Multi") return; // (its own word, tests/pcb/pad-hole-span.cjs)
    for (const net of ["A", "B", ""]) { const b = board(hole, [pour(net, {points: rect(hole.slotLength ? 13.2 : 11.9, 4, 16, 16)})], o); earlier(() => fill(b)); assert.deepEqual(stale(H.reopen(b.p)), [], `${name} and a pour of ${json(net)}`); }
    if (o.part) { // (also beside a text of the hole's part, where the pour signs what it reads of that part)
      const b = board(hole, [pour("B", {points: rect(hole.slotLength ? 13.2 : 12.5, 4, 16, 16)})], {...o, rules: wide()}); b.defs.get("hole").footprint.shapes.push({kind: "text", layer: LAYER, text: "A", x: 2.5, y: 0, size: 1, angle: 0});
      earlier(() => fill(b)); assert.deepEqual(stale(H.reopen(b.p)), [], name + ", with a text in its part");
    }
  });
});
// The copper of a board as that of a file, signed by `adopt`.
function ofFile(b, adopt = run => run()) {
  const d = b.d, c = d.pcbDrawing; for (const i of d.items) delete i.copperBasis;
  for (const g of c.pours) g.source = "altium"; delete c.pourSignatures; delete c.pourSignatureVersion; c.sourceFill = true;
  adopt(() => { WafflePCBPours.storeSignature(d, b.defs, b.p); PP.adopt(d, b.defs, {project: b.p}, false); });
  return b;
}
// Copper of `net` that a file brought, poured on the board without the hole or with it, adopted by `adopt`.
function brought(b, without, adopt) {
  const d = b.d, hole = without && d.items.shift(); fill(b); if (hole) d.items.unshift(hole);
  return ofFile(b, adopt);
}
test("copper a file brought is not called out of date for it, and is joined to it", () => {
  // (rules asked of each object: their answers are signed by themselves)
  const scoped = connect({style: "relief", conductorWidth: .25, airGap: .3, entries: 4, angle: 90}), scope = source => ({languageVersion: 1, source});
  for (const [type, more] of [["clearance", {gap: .45}], ["polygonConnect", {style: "direct"}]]) {
    const own = scoped.list.find(r => r.type === type); scoped.list.unshift({...structuredClone(own), id: "own-" + type, name: "Own " + type, ...more, scope: scope("object where net.name = 'A'")});
    scoped.list.filter(r => r.type === type).forEach((r, k) => { r.priority = k + 1; });
  }
  each(BARE, (hole, o, name) => {
    for (const rules of [null, scoped]) for (const net of ["A", "B"]) if (hole.layer === "Multi") assert.deepEqual(stale(H.reopen(brought(board(hole, [pour(net)], {...o, rules}), false, earlier).p)), [], `${name} in copper of ${net}${rules ? ", with rules of its net" : ""}`);
    const b = brought(board(hole, [pour("A"), pin("A", "M", 14, 10)], o), true, run => run()); assert.ok(joinedTo(b.d), name); assert.deepEqual(joined(b), {islands: 1, airwires: 0, shorts: 0}, name);
    if (hole.slotLength) assert.ok(joinedTo(brought(board(hole, [pour("A", {points: rect(10.6, 4, 16, 16)}), pin("A", "M", 14, 10)], o), true, run => run()).d), name + ", at its end");
  });
});

// ---------------------------------------------------------------- lands that leave a part of the wall out
// (off: where the land's middle is from the hole's)
const EXPOSED = {
  "a pad with a slot across its land": {...pad, w: 1.2, h: 1.6, slotLength: 2, slotAngle: 0}, "a pad with a long land narrower than its hole": {...land(pad, 1), padStack: {[LAYER]: {w: .6, h: 2.4}}},
  "a pad with its land off the hole": {...land(pad, 1.2), off: [.5, 0]}, "a pad with its land beside the hole": {...land(pad, .6), off: [1.1, 0]},
  "a pad with a square land off the hole": {...land({...pad, shape: "rect"}, 1.2), off: [.5, 0]},
};
const shifted = (hole, x, y) => { const {off, ...h} = hole; return off ? {...h, padStack: {[LAYER]: {...h.padStack[LAYER], x: x + off[0], y: y + off[1]}}} : h; };
const holed = (hole, items, o = {}) => board(o.part ? shifted(hole, 0, 0) : shifted(hole, 10, 10), items, o);
const verify = b => WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations, whole = b => { const r = R.checkBoard(b.d, b.defs, null, {project: b.p}); return r.violations || r.value.violations; };
const cellsOf = (objects, more = connect(CONNECT.none)) => { more.list.find(r => r.type === "clearance").objects = Object.fromEntries(Object.entries(objects).map(([k, v]) => [R.kit.clearKey(...k.split("-")), v])); return more; };
// The fill of a build that knew nothing of a wall past a land: it kept a hole's own cell, where a rule had one.
const landOnly = run => { const real = globalThis.WaffleRules; globalThis.WaffleRules = {...R, kit: {...R.kit, wallGap: r => R.kit.clearanceLimit(r, "poly", "hole") ?? 0}}; try { return run(); } finally { globalThis.WaffleRules = real; } };
const scopedTo = (source, gap, more = {}) => { const s = R.migrate(R.defaults()), c = s.list.find(r => r.type === "clearance"); c.priority = 2; s.list.unshift({...structuredClone(c), id: "own", name: "Own", priority: 1, gap, scope: {languageVersion: 1, source}, ...more}); return s; };

test("a wall is bare where a sample of it is past the land, for every shape of land, and the quick no is never wrong", () => {
  const G = WaffleResolvedLand; let bare = 0, whole = 0;
  const custom = [[-.9, -.6], [.9, -.6], [.9, .2], [.1, .2], [.1, .8], [-.9, .8]].map(([x, y]) => [x / 1.8, y / 1.4]);
  for (const shape of ["round", "rect", "oval", "ellipse", "octagon", "roundrect", "custom", "Custom"]) for (const [w, h] of [[1, 1], [1.6, 1], [1.2, 2.4], [.7, 2.4]]) for (const [dx, dy] of [[0, 0], [.13, 0], [.4, -.3]])
    for (const [slotLength, slotAngle] of [[0, 0], [1.5, 0], [1.5, 90], [1.5, 25]]) for (const angle of [0, 30]) {
      const p = {...pad, x: 0, y: 0, w, h, angle, shape, poly: custom.map(([x, y]) => [x * w, y * h]), ...(slotLength && {slotLength, slotAngle}), stackMode: "full", padStack: {[LAYER]: {w, h, x: dx, y: dy, shape}}};
      const g = G.geometry(p, LAYER), axis = A.drillCore(p, [0, 0], angle), a = axis[0], b = axis.at(-1), wall = [];
      if (!g || g.holeOnly) { assert.ok(G.bare(p, null, LAYER, null)); continue; }
      const turn = Math.atan2(b[1] - a[1], b[0] - a[0]) || 0;
      for (let k = 0; k < 720; k++) { const t = turn + k * Math.PI / 360, e = Math.cos(t - turn) >= 0 ? b : a; wall.push([e[0] + DRILL / 2 * Math.cos(t), e[1] + DRILL / 2 * Math.sin(t)]); }
      const out = Math.max(...wall.map(q => G.distance(g, q, [g.x ?? 0, g.y ?? 0], g.angle))), is = G.bare(p, null, LAYER, null), text = json([shape, w, h, dx, dy, slotLength, slotAngle, angle, out]);
      if (out > 1e-4) { assert.equal(is, true, text); bare++; } else if (out === 0) { const inner = G.wallRing(G.core(g, [g.x ?? 0, g.y ?? 0]), axis, DRILL / 2); if (inner > 1e-4) { assert.equal(is, false, text); whole++; } }
      if (is) assert.notEqual(G.mayBeBare(p), "", text);
    }
  assert.ok(bare > 100 && whole > 100, `${bare} past the land, ${whole} within it`);
  assert.equal(G.mayBeBare({...pad, x: 0, y: 0}), "", "an ordinary pad is not measured"); assert.equal(G.mayBeBare({...via, x: 0, y: 0}), "");
  // An ellipse is measured finely enough for one just wider than the hole.
  for (const w of [1.2, 1.6]) for (const h of [DRILL + .0005, DRILL + .002]) assert.equal(G.bare({...land(pad, 1), x: 0, y: 0, shape: "ellipse", padStack: {[LAYER]: {w, h, x: .0001, y: 0}}}, null, LAYER, null), false, `an ellipse of ${w} by ${h}`);
});
test("a pour of another net keeps clear of the wall past a land too, and copper that did not is found and needs a fill", () => {
  for (const [hole, th] of [[undefined, .2], [.5, .3], [.2, .4]]) each(EXPOSED, (item, o, name) => {
    const want = Math.max(hole ?? .2, th), cells = {"th-poly": th, ...(hole && {"poly-hole": hole})}, make = () => holed(item, [pour("B")], {...o, rules: cellsOf(cells)}), text = `${name}, hole ${hole}, pad ${th}`;
    const b = fill(make()); near(edge(b), want, text); assert.deepEqual(verify(b), [], text); assert.deepEqual(joined(b).shorts, 0, text);
    const old = make(); landOnly(() => fill(old));
    if (hole >= th) { near(edge(old), want, text); return; }
    assert.ok(edge(old) < want - .01, text + ": the land alone keeps less");
    assert.deepEqual(stale(H.reopen(old.p)), ["POUR"], text); assert.equal(verify(old).length, 1, text + ": one finding"); assert.equal(verify(old)[0].required, want, text);
  });
});
// The fill of a build that joined a pour to the land alone.
const landJoined = run => { const real = globalThis.WaffleResolvedLand; globalThis.WaffleResolvedLand = {...real, bare: (p, parent, layer, doc) => real.bare(p, parent, layer, doc) && (g => !g || g.holeOnly)(real.geometry(p, layer))}; try { return run(); } finally { globalThis.WaffleResolvedLand = real; } };
test("a pour joined directly to such a land needs a fill where only the wall holds its copper, also when its outline is over both", () => {
  const hole = {...pad, w: .8, h: .8, drill: .5}, beside = (x, y) => ({...land(hole, .4), off: [x, y]}), hatch = {fillMode: "hatched", hatchPitch: 1.2, hatchWidth: .15, hatchAngle: 0};
  for (const [name, item, more, items, was, now] of [["a hatch line over the wall and a land partly over the hole", beside(-.3, .3), hatch, [], 0, 1], ["a hatch line over the wall and a land beside the hole", beside(-.4, .3), hatch, [], 0, 1],
    ["a track between the hole and its land", beside(1, 0), {}, [{...track("B", [[10.5, 4], [10.5, 16]]), width: .1}], 1, 2]]) {
    const make = () => { const rules = connect(CONNECT.direct); rules.list.find(r => r.type === "clearance").gap = .15; return holed(item, [...items, pour("A", {points: rect(6, 6, 14, 14), removeDeadCopper: true, ...more})], {rules}); };
    const old = make(); landJoined(() => fill(old)); const kept = H.reopen(old.p); assert.deepEqual([poured(old.d).length, stale(kept)], [was, ["POUR"]], name);
    const again = H.mcp(kept, "pour", {action: "repour_stale"}).project; assert.deepEqual([poured(H.boardOf(again)).length, stale(H.reopen(again))], [now, []], name + ", filled again");
    assert.deepEqual(poured(H.boardOf(again)), poured(fill(make()).d), name);
  }
});
test("a pour whose outline is over the wall and not over the land needs a fill when the connection alone changes", () => {
  // (Auto spokes for a net's current: thicker copper takes others.)
  for (const [name, item] of [["a land beside the hole", {...land({...pad, drill: .5}, .4), off: [1.2, 0]}], ["a land partly over the hole", {...land({...pad, drill: .5}, .9), off: [.55, 0]}]]) for (const more of [{}, {fillMode: "hatched", hatchPitch: .9, hatchWidth: .3, hatchAngle: 45}]) {
    const rules = R.migrate(R.defaults()); rules.netCurrents = {A: 3};
    const b = holed(item, [pour("A", {points: rect(6, 6, 10.45, 14), connectStyle: "auto", ...more})], {rules}), copper = b.d.stackup.layers.find(l => l.key === LAYER); copper.thickness = .035;
    fill(b); const was = poured(b.d); assert.deepEqual(stale(H.reopen(b.p)), [], name); copper.thickness = .105;
    assert.deepEqual(stale(H.reopen(b.p)), ["POUR"], name); assert.notDeepEqual(poured(fill(b).d), was, name); assert.deepEqual(stale(H.reopen(b.p)), [], name + ", filled again");
  }
});
// The fill of a build that looked for a pad where its land is, and not where its hole is.
const landSought = run => { const real = globalThis.WaffleResolvedLand; globalThis.WaffleResolvedLand = {...real, place: (p, parent) => real.place(p.padStack ? {...p, ...p.padStack[LAYER]} : p, parent)}; try { return run(); } finally { globalThis.WaffleResolvedLand = real; } };
test("a pour or plane near a hole keeps clear of it or joins it however far its land is, and copper that did not needs a fill", () => {
  const plane = {powerPlane: {sourceLayer: "PLANE1"}}, small = {points: rect(8.7, 8.7, 11.3, 11.3)};
  for (const plated of [true, false]) for (const x of [5, 9]) each({"a round hole": {...land(pad, .5), off: [x, 0], plated}, "a slot": {...land({...pad, slotLength: 1.4}, .5), off: [0, x], plated}}, (item, o, name) => {
    for (const [text, more] of [["a pour", {}], ["a plane", plane]]) for (const net of ["B", "A"]) for (const cells of [{}, {"poly-hole": .4}]) for (const style of ["none", "four spokes"]) {
      const rules = cellsOf(cells, connect(CONNECT[style])); // (With a rule by net the gaps are signed row by row.)
      if (cells["poly-hole"]) rules.list.unshift({...structuredClone(rules.list.find(r => r.type === "clearance")), id: "net", name: "Net C", priority: 0, scope: {languageVersion: 1, source: "object where net.name = 'C'"}});
      const make = () => holed(item, [pour(net, {...small, ...more})], {...o, rules}), say = `${text} of ${net} at ${name}, plated ${plated}, land ${x} away, ${json(cells)}, ${style}`;
      const b = fill(make()), old = make(); landSought(() => fill(old)); assert.deepEqual(poured(old.d).map(r => r.length), [1], say + ": run over before");
      if (net === "B" || !plated) { near(edge(b), cells["poly-hole"] ?? .2, say); assert.deepEqual(verify(b), [], say); }
      assert.notDeepEqual(poured(b.d), poured(old.d), say); assert.deepEqual(stale(H.reopen(old.p)), ["POUR"], say); assert.deepEqual(stale(H.reopen(b.p)), [], say);
      if (net === "A") continue; // (its connection was signed before too)
      assert.deepEqual(stale(H.reopen(ofFile(old, landSought).p)), [], say + ": copper of a file");
    }
  });
});
test("such a pour or plane is told however large the drill is, up to the farthest its land may be for it", () => {
  const inside = (b, x) => poured(b.d).some(rs => rs.reduce((on, g) => on !== WaffleGeometry.inFlatRing(x, 10, g), false));
  // (The copper comes from the side away from the land, just over the hole.)
  for (const [drill, slotLength, w, off] of [[3.2, 0, 3.4, 5.3], [1.6, 3.2, 1.8, 5.1]]) for (const plated of [true, false]) for (const more of [{}, {powerPlane: {sourceLayer: "PLANE1"}}]) for (const net of ["A", "B"]) for (const part of [false, true]) {
    const from = 10 - Math.max(drill, slotLength) / 2, turn = part ? -30 : 0, item = {...land({...pad, drill, w: drill + .6, h: drill + .6, angle: turn, ...(slotLength && {slotLength})}, w), off: A.rotate([off, 0], turn), plated};
    const make = () => holed(item, [pour(net, {points: rect(3, 6, from + .2, 14), ...more})], {part}), say = `${drill} by ${slotLength}, plated ${plated}, ${json(more)}, ${net}, in a part ${part}`;
    const old = make(); landSought(() => fill(old)); assert.ok(inside(old, from + .1), say + ": run over before"); assert.deepEqual(stale(H.reopen(old.p)), ["POUR"], say);
    const b = fill(make()); assert.deepEqual(stale(H.reopen(b.p)), [], say); if (net === "B" || !plated) assert.ok(!inside(b, from + .1), say); assert.deepEqual(verify(b), [], say);
  }
});
test("copper of a file round a land that leaves the wall out is not called out of date, but is checked", () => {
  each(EXPOSED, (item, o, name) => {
    const b = holed(item, [pour("B")], o); landOnly(() => fill(b)); ofFile(b, landOnly);
    assert.deepEqual(stale(H.reopen(b.p)), [], name); assert.equal(verify(b).length, 1, name);
  });
});
// polygonSignatures that a build before this rule stored: of its own copper and of that of a file, for boards whose copper is
// another now and for some whose is not.
const STORED = {
  far: ["5:619ec649e90b49fb", "5:c6ccd673f7b9d5a7"], placed: ["5:3bbe74dc9f498a88", "5:3bbe74dc9f498a88"], imported: ["5:3bbe74dc9f498a88", "5:3bbe74dc9f498a88"],
  seam: ["5:7dca943fc45f4389", "5:be97c6ab5a1a3aef"], "a hole over the seam": ["5:1aaa943fa73f4389", "5:eff7c6abb37a3aef"], "an unplated hole over the seam": ["5:833526a64a1ad3b6", "5:e7e22a0e821f0910"],
  "a hole over the seam beside a plane": ["5:334f396a5df225b8", "5:246455da54167c1e"], apart: ["5:5102fa7d9f617d99", "5:5102fa7d9f617d99"], slot: ["5:dd720f9a24911698", "5:dd720f9a24911698"],
  "slot on one layer": ["5:20198e3f6a6b5afb", "5:20198e3f6a6b5afb"], "a slot on one layer farther off": ["5:deed8e3f72875afb", "5:deed8e3f72875afb"],
  "a slot on one layer farther off, one of its rules imported": ["5:40254df5d92c8291", "5:40254df5d92c8291"], "a slot on one layer farther off, its rules imported": ["5:922f018cfc07f36e", "5:40254df5d92c8291"],
  "a via": ["5:cfc72603b75cd66f", "5:cfc72603b75cd66f"], "an unplated hole": ["5:791245e660bc4490", "5:791245e660bc4490"],
};
// (A signature holds the ids of the rules, which are made at random.)
const named = s => { s.list.forEach((r, k) => { r.id = "rule" + k; }); return s; };
const seam = (rules, hole = via, to = 9.9, more = {}) => { const b = board(hole, [pour("B", {points: rect(4, 4, to, 16), ...more})], {rules: named(rules)}); split(b.d, 9.95); return b; };
const STORES = {
  // (a land far beside an unplated hole, under a rule for its net)
  far: () => board({...land({...pad, w: 1.4, h: 1.4, plated: false}, 1.2), padStack: {[LAYER]: {x: 16, y: 10, w: 1.2, h: 1.2}}}, [pour("B", {points: rect(2, 4, 10.8, 16)})], {rules: named(scopedTo("object where net.name = 'A'", .4))}),
  // (a wall past a small land, under a rule by position: of this program, and from Altium)
  placed: () => placed(false), imported: () => placed(true),
  // (a hole over the seam to a part of the board without the layer)
  seam: () => seam(cellsOf({"via-poly": .6, "poly-hole": .3})), "a hole over the seam": () => seam(cellsOf({"via-poly": .3, "poly-hole": .3})), "an unplated hole over the seam": () => seam(cellsOf({"th-poly": .6, "poly-hole": .3}), {...pad, plated: false}),
  "a hole over the seam beside a plane": () => seam(cellsOf({"via-poly": .6, "poly-hole": .3}), via, 9.9, {powerPlane: {sourceLayer: "PLANE1"}}),
  // (one that a rule by position holds and its land not, and a pour that ends beyond what the land is given)
  apart: () => seam(scopedTo("pad where x < 10.1 mm", .3, {objects: {[R.kit.clearKey("poly", "th")]: 1.2}}), {...land(pad, 1.6), padStack: {[LAYER]: {x: 10.3, y: 10, w: 1.6, h: 1.6}}}, 8.6),
  // (an unplated slot whose land's clearance covers its own but for the tolerance they are drawn with)
  slot: () => {
    const cells = (hole, th) => ({[R.kit.clearKey("poly", "hole")]: hole, [R.kit.clearKey("poly", "th")]: th}), rules = scopedTo("object where x < 10.427 mm and net.name = 'A'", .12, {objects: cells(.15, .6)});
    rules.list.filter(r => r.type === "clearance")[1].objects = cells(.6, .45);
    return board({...pad, w: .6, h: .6, drill: .4, slotLength: .6, slotAngle: 0, angle: 70, shape: "roundrect", roundrectRadiusRatio: .25, plated: false}, [pour("", {clearance: .4, clearanceMode: "minimum"})], {rules: named(rules)});
  },
  // (a pad on one layer, under a rule for another layer: beside a pour, and too far from one for its wall)
  "slot on one layer": () => slotted(8), "a slot on one layer farther off": () => slotted(13), "a slot on one layer farther off, one of its rules imported": () => slotted(13, 1), "a slot on one layer farther off, its rules imported": () => slotted(13, 0),
  "a via": () => board(via, [pour("B")], {rules: named(cellsOf({"via-poly": .6, "poly-hole": .3}))}), "an unplated hole": () => board({...pad, plated: false}, [pour("B")], {rules: named(cellsOf({"th-poly": .6, "poly-hole": .3}))}),
};
const imported = s => new Map(s.list.filter(r => r.type === "clearance").map(({id}, k) => [id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: k + 1}}]));
// (first: the first of its Clearance rules that is an imported one)
function slotted(from, first) {
  const altium = first >= 0;
  const rules = scopedTo("object on layer 'Top'", .3, {objects: {[R.kit.clearKey("poly", "hole")]: .4}}); rules.list.filter(r => r.type === "clearance")[1].gap = .5;
  if (altium) for (const r of rules.list) if (r.type === "clearance") r.objects = {[R.kit.clearKey("poly", "hole")]: .4, [R.kit.clearKey("poly", "th")]: .6};
  const b = board({...pad, layer: LAYER, w: 1.2, h: 1.2, slotLength: 2, slotAngle: 0}, [pour("B", {points: rect(from, 4, 16, 16)}), ...(altium ? [{...pad, id: "BARE", net: "A", layer: LAYER, x: 11, y: 13, w: DRILL, h: DRILL}] : [])]);
  R.store(b.d, b.p, named(rules), altium ? new Map([...imported(rules)].slice(first)) : undefined); return b;
}
function placed(altium) {
  const s = R.migrate(R.defaults()), c = s.list.find(r => r.type === "clearance"), cells = (hole, th) => ({[R.kit.clearKey("poly", "hole")]: hole, [R.kit.clearKey("poly", "th")]: th}); c.priority = 2; c.objects = cells(.3, .2);
  s.list.unshift({...structuredClone(c), id: "own", name: "Own", priority: 1, objects: cells(.35, .5), scope: {languageVersion: 1, source: "pad where x < 10.1 mm"}}); named(s);
  const b = board({...pad, w: 1.4, h: 1.4, drill: 1, stackMode: "full", padStack: {[LAYER]: {x: 10.2, y: 10, w: .4, h: .4}}}, [pour("B")]);
  R.store(b.d, b.p, s, altium ? imported(s) : undefined); return b;
}
// Right of `x` the board has its outer layers alone.
function split(d, x) {
  const s = d.stackup; delete s.derived; s.substacks = [{id: "flex", name: "flex", flex: true, layers: WaffleStackup.flexLayers(["Top", "Bottom"], s.layers.filter(WaffleStackup.isCopper))}];
  s.regions = [["main", rect(0, 0, x, 20)], ["flex", rect(x, 0, 20, 20)]].map(([stack, points], k) => ({id: "r" + k, name: "Region " + k, stack, points})); d.stackup = structuredClone(s); WaffleStackup.touch(d);
}
test("copper an earlier build stored beside a wall that no land covers needs a fill once, however its rules are written", () => {
  const signed = b => PP.polygonSignatures(b.d, b.defs, {project: b.p, signatureVersion: 5}).POUR;
  for (const [name, make] of Object.entries(STORES)) {
    const b = fill(make()), [own, file] = STORED[name], same = /^an? /.test(name); assert.equal(signed(b) === own, same, `${name}: ${signed(b)}`); assert.deepEqual(verify(b), [], name);
    b.d.pcbDrawing.pourSignatures.POUR = own; for (const i of b.d.items) delete i.copperBasis;
    const p = H.reopen(b.p); assert.deepEqual(stale(p), same ? [] : ["POUR"], name); PP.apply(H.boardOf(p), H.defsOf(p), {project: p, reuse: false}); assert.deepEqual(stale(H.reopen(p)), [], name + ", filled again");
    assert.equal(signed(ofFile(fill(make()))), file, name + ", copper of a file");
  }
});
test("a pour of its own net joins a land and the wall past it as one, by the connect rule", () => {
  each(EXPOSED, (item, o, name) => {
    for (const [style, rule] of Object.entries(CONNECT)) for (const more of [{}, {fillMode: "hatched", hatchPitch: .9, hatchWidth: .3, hatchAngle: 45}]) {
      const b = fill(holed(item, [pour("A", more), pin("A", "M", 14.5, 10)], {...o, rules: connect({...rule})})), text = `${name}, ${style}${more.fillMode ? ", hatched" : ""}`;
      assert.equal(joinedTo(b.d), style !== "none", text);
      if (style === "none") { assert.ok(edge(b) > .199 && edge(b) < (more.fillMode ? 1.2 : .206), `${text}: ${edge(b)}`); assert.deepEqual(verify(b), [], text); } else if (!more.fillMode) assert.equal(joined(b).shorts, 0, text);
      if (rule.style !== "relief" || more.fillMode) continue;
      // Half way over the air gap round the wall there are spokes and no more.
      const c = wallOf(b), a = c[0], e = c.at(-1), r = DRILL / 2 + rule.airGap / 2, turn = Math.atan2(e[1] - a[1], e[0] - a[0]) || 0; let on = 0;
      for (let k = 0; k < 72; k++) { const t = turn + k * Math.PI / 36, q = Math.cos(t - turn) >= 0 ? e : a, x = q[0] + r * Math.cos(t), y = q[1] + r * Math.sin(t);
        on += poured(b.d).some(rs => rs.reduce((i, g) => i !== WaffleGeometry.inFlatRing(x, y, g), false)); }
      assert.ok(on < 36, `${text}: copper on ${on} of 72 points of the air gap`);
    }
  });
});
test("a relief gives the wall of a hole spokes of its own where its land is all beside it, a slot's too", () => {
  const G = WaffleGeometry, near = (q, gap) => q > 0 && q < gap, from = (x, y) => p => Math.max(Math.abs(p[0] - 10 - x), Math.abs(p[1] - 10 - y)) - .2;
  for (const [name, hole, [x, y]] of [["a slot", {...pad, w: 2.2, h: 1, drill: .5, slotLength: 1.6, slotAngle: 0}, [.75, -.6]], ["a round hole", {...pad, drill: .5}, [.75, -.6]]]) for (const entries of [2, 4]) for (const angle of [45, 90]) {
    const b = fill(board({...hole, shape: "rect", stackMode: "full", padStack: {[LAYER]: {x: 10 + x, y: 10 + y, w: .4, h: .4}}}, [pour("A"), pin("A", "M", 14.5, 10)], {rules: connect({style: "relief", conductorWidth: .25, airGap: .25, entries, angle})}));
    const c = wallOf(b), land = from(x, y), wall = q => G.segmentDistance(q, q, c[0], c.at(-1)) - .25, on = q => poured(b.d).some(rs => rs.reduce((i, g) => i !== G.inFlatRing(q[0], q[1], g), false)); let walls = 0, lands = 0;
    for (let i = -80; i <= 80; i++) for (let j = -60; j <= 60; j++) { const q = [10 + i * .02, 10 + j * .02], w = wall(q), l = land(q); if (near(w, .03) && l > .03 && on(q)) walls++; if (near(l, .03) && w > .03 && on(q)) lands++; }
    assert.ok(walls && lands, `${name}, ${entries} spokes at ${angle}: poured copper at ${walls} points of the wall and ${lands} of the land`);
  }
});
// ---------------------------------------------------------------- the rule check
test("copper of another net too near a wall no land covers is one finding, and one short where it meets it", () => {
  const box = (x, w = 1) => [[x, 9], [x + w, 9], [x + w, 11], [x, 11]], from = 10 + DRILL / 2;
  const others = { // copper with its near edge at x on the layer
    track: x => track("B", [[x + .1, 8], [x + .1, 12]]), pad: x => ({...pin("B", "T", x + .5, 10)}), "a fill": x => ({id: "T", kind: "graphic", net: "B", layer: LAYER, fill: true, closed: true, width: 0, points: box(x)}),
    "a via": x => ({...via, id: "T", net: "B", x: x + .8, y: 10}), "another such wall": x => ({...via, diameter: DRILL, id: "T", net: "B", x: x + .4, y: 10}),
  };
  const long = EXPOSED["a pad with a long land narrower than its hole"];
  each({"a via with its land removed": land(via, 0), "a via no wider than its hole": {...via, diameter: DRILL}, "a pad with its land removed": land(pad, 0), "a pad with a long land narrower than its hole": long}, (hole, o, name) => {
    if (o.part && hole === long) return; // (its land is turned with the part, over the side the others are on)
    for (const [what, make] of Object.entries(others)) for (const [d, clearances, shorts] of [[.25, 0, 0], [.1, 1, 0], [-.05, 1, 1]]) {
      if (/via|wall/.test(what) && hole.diameter !== DRILL) continue; // (it would meet the lands on the other layers)
      const b = holed(hole, [make(from + d)], {...o, rules: cellsOf({}, R.migrate(R.defaults()))}), all = whole(b).filter(v => v.type === "clearance" || v.type === "short"), text = `${what} ${d} from ${name}: ${json(all.map(v => [v.type, v.what, v.actual, v.required]))}`;
      assert.equal(all.filter(v => v.type === "clearance").length, clearances, text); assert.equal(all.filter(v => v.type === "short").length, shorts, text); assert.equal(joined(b).shorts, shorts, text);
    }
  });
});
test("copper beside every part of a free land that leaves a part of the wall out is found", () => {
  const item = {...pad, shape: "custom", w: 2.4, h: 2.4, poly: [[-.3, -1.2], [1.2, -1.2], [1.2, -.6], [.3, -.6], [.3, .6], [1.2, .6], [1.2, 1.2], [-.3, 1.2]]};
  for (const [x, y, want] of [[1.35, .9, .1], [1.35, -.9, .1], [0, 1.35, .1], [0, -1.35, .1], [-.55, 0, .1], [.9, 0, null]]) // (each arm, the back of the land, the wall past it, and between the arms)
    assert.deepEqual(whole(board(item, [{...track("B", [[10 + x, 10 + y], [10 + x + .001, 10 + y]]), width: .1}])).filter(v => v.type === "clearance").map(v => +v.actual.toFixed(2)), want === null ? [] : [want], `${x}, ${y}`);
});
test("copper of another net wholly inside a hole that no land covers is on its wall: one finding of 0 and one short", () => {
  const wide = {drill: 2, w: 3, h: 3}, small = {drill: 2, diameter: 3};
  each({"a pad with its land removed": {...land({...pad, ...wide}, 0)}, "a pad as wide as its hole": {...pad, ...wide, w: 2, h: 2}, "a pad on one layer": {...pad, ...wide, layer: "Top"}, "a pad with its land off the hole": {...land({...pad, ...wide}, 3), off: [1, 0]},
    "a via with its land removed": land({...via, ...small}, 0), "a via as wide as its hole": {...via, ...small, diameter: 2}}, (hole, o, name) => {
    for (const objects of [{}, {"poly-hole": .2, "track-hole": .2}]) for (const [what, items, copper] of [["a track", [track("B", [[9.9, 10], [10.1, 10]])], []], ["a region", [], [rect(9.85, 9.85, 10.15, 10.15)]], ["a region off its middle", [], [rect(10.3, 9.85, 10.6, 10.15)]]]) {
      const b = holed(hole, items, {...o, rules: cellsOf(objects, R.migrate(R.defaults()))}); if (copper.length) b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region(copper, LAYER, "B", {source: "altium"})]};
      const seen = whole(b).filter(v => ["clearance", "pourClearance", "short"].includes(v.type)); assert.deepEqual(seen.map(v => v.type === "short" ? "short" : v.actual).sort(), [0, "short"], `${what} in ${name}, ${json(objects)}`);
    }
  });
});
// (from: where the wall is on the side the other copper is on)
const WALLS = [["a bare wall", land(pad, 0), 10.4], ["a wall past its land", EXPOSED["a pad with a slot across its land"], 11]];
test("a wall and its hole are one place: one finding, with the greater gap, and the hole's where the two are equal", () => {
  for (const [name, hole, from] of WALLS) for (const part of [false, true]) for (const cell of [.15, .2, .3]) for (const first of [true, false]) {
    if (part && hole.slotLength) continue; // (turned with the part)
    const b = board(hole, [track("B", [[from + .2, 8], [from + .2, 12]])], {part, rules: cellsOf({"track-hole": cell}, R.migrate(R.defaults()))}); if (!first) b.d.items.reverse();
    const seen = whole(b).filter(v => v.type === "clearance");
    assert.deepEqual(seen.map(v => [v.what, +v.actual.toFixed(3), v.required]), [[cell < .2 ? undefined : "Hole clearance", .1, Math.max(.2, cell)]], `${name}, a hole cell of ${cell}, in a part ${part}, the hole ${first ? "first" : "last"}`);
  }
  // Copper nearer to the land than the wall is to it is the land's.
  const [, hole] = WALLS[1], seen = whole(board(hole, [track("B", [[8, 10.95], [12, 10.95]])], {rules: cellsOf({"track-hole": .5}, R.migrate(R.defaults()))})).filter(v => v.type === "clearance");
  assert.deepEqual(seen.map(v => [v.what, +v.actual.toFixed(3), v.required]), [[undefined, .05, .2], ["Hole clearance", .45, .5]]);
});
test("a wall with copper on both sides of it is told of each, whichever comes first", () => {
  const hole = BARE["a via no wider than its hole"], near = {left: {...hole, id: "L", net: "B", x: 9.1, y: 10}, right: track("C", [[10.6, 8], [10.6, 12]])}; // (each .1 from the wall)
  for (const part of [false, true]) for (const order of [["OBJ", "L", "T"], ["OBJ", "T", "L"], ["L", "T", "OBJ"], ["T", "OBJ", "L"]]) {
    const b = board(hole, [near.left, near.right], {part, rules: cellsOf({"via-hole": .2}, R.migrate(R.defaults()))}); b.d.items = order.map(id => b.d.items.find(i => i.id === id));
    assert.deepEqual(whole(b).filter(v => v.type === "clearance" && [v.id, v.otherId].includes("OBJ")).map(v => [[v.id, v.otherId].find(id => id !== "OBJ"), +v.actual.toFixed(3), v.required]).sort(), [["L", .1, .2], ["T", .1, .2]], `${order}, in a part ${part}`);
  }
});
test("a waiver of the gap to a hole holds at its bare wall", () => {
  for (const name of ["drc-findings", "drc-waivers"]) require(appFile(name + ".js"));
  // (named by the hole, as before its wall was copper to the check)
  const [, hole, from] = WALLS[0], b = board(hole, [track("B", [[from + .2, 8], [from + .2, 12]])], {rules: cellsOf({"track-hole": .2}, R.migrate(R.defaults()))}), said = () => whole(b).filter(v => v.type === "clearance");
  const [{kinds, ...v}] = said(); WaffleDRCWaivers.add(b.d, {...v, title: "Hole of Pad 1 (Multi-Layer) A ↔ Track (Mid-Layer 2) B", what: "Hole clearance", within: "||hole"});
  assert.equal(b.d.drcWaivers.length, 1); assert.deepEqual(WaffleDRCWaivers.split(b.d, said()).active, []);
});
test("stored copper at a wall is held to the greater of the wall's two gaps, in one finding", () => {
  for (const [name, hole, from] of WALLS) for (const [cells, gap, want] of [[{"poly-hole": .4}, .3, .4], [{"poly-hole": .4}, .15, .4], [{"poly-th": .1}, .15, .2], [{"poly-th": .1}, .25, null], [{"poly-th": .3}, .25, .3], [{}, .15, .2]]) {
    const b = board(hole, [], {rules: cellsOf(cells, R.migrate(R.defaults()))}); b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(from + gap, 8, from + 2, 12)], LAYER, "B", {source: "altium"})]};
    assert.deepEqual(verify(b).map(v => [+v.actual.toFixed(3), v.required]), want ? [[gap, want]] : [], `${name}, ${json(cells)}, ${gap} away`);
    assert.ok(verify(b).every(v => v.what === "Hole clearance"), name);
    // (all round the hole and its land too, which it meets on one side)
    b.d.pcbDrawing.pours = [WafflePCBPours.region([rect(5, 5, 15, 15), rect(8, 8, from + gap, 12)], LAYER, "B", {source: "altium"})]; assert.deepEqual(verify(b).map(v => v.required), want ? [want] : [], `${name}, ${json(cells)}, ${gap} away and all round`);
  }
});
test("a plane with a least clearance is held to the greater of it and the rule's gap to holes", () => {
  for (const hole of [via, pad, land(pad, 0)]) for (const [clearance, clearanceMode, want] of [[.1, "minimum", .3], [.4, "minimum", .4], [.1, undefined, null], [undefined, undefined, .3]]) {
    const b = board(hole, [pour("B", {powerPlane: {sourceLayer: "PLANE1"}, clearance, clearanceMode})], {rules: cellsOf({"poly-hole": .3}, R.migrate(R.defaults()))});
    b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(10.6, 8, 12, 12)], LAYER, "B", {source: "altium", polygon: "POUR"})]};
    assert.deepEqual(verify(b).map(v => [v.what, +v.actual.toFixed(3), v.required]), want ? [["Plane clearance", .2, want]] : [], `${hole.kind}, ${clearance} ${clearanceMode}`);
  }
});
test("a land and the wall past it are held each to its own gap, and the nearer is reported", () => {
  const OFF = "a pad with its land off the hole", ACROSS = "a pad with a slot across its land";
  for (const [name, box, cells, want, shorts = 0] of [
    [OFF, rect(11.25, 8, 13, 12), {"poly-th": .1}, []], [OFF, rect(11.15, 8, 13, 12), {"poly-th": .2}, [["Pour clearance", .05, .2]]], // (the wall is out of the rules' reach)
    [ACROSS, rect(9, 10.85, 11, 12), {"poly-hole": .5}, [["Pour clearance", .05, .2]]], [ACROSS, rect(10.75, 10.45, 12, 12), {"poly-hole": .5}, [["Hole clearance", .074, .5]]], // (near both)
    [ACROSS, rect(8, 8, 12, 12), {"poly-hole": .5}, [["Pour clearance", 0, .2]], 1], [ACROSS, rect(10.9, 8, 12, 12), {"poly-hole": .5}, [["Hole clearance", 0, .5]], 1], // (over both, and over the wall alone)
  ]) {
    const b = holed(EXPOSED[name], [], {rules: cellsOf(cells, R.migrate(R.defaults()))}); b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([box], LAYER, "B", {source: "altium"})]};
    const seen = verify(b), text = `${name}, ${json(cells)}, ${json(box[0])}`;
    assert.deepEqual(seen.filter(v => v.type !== "short").map(v => [v.what, +v.actual.toFixed(3), v.required]), want, text); assert.equal(seen.filter(v => v.type === "short").length, shorts, text);
  }
});
test("a rule by layer is asked of a landed barrel through all its layers, or on this one where its land is apart from the others, for its gap to holes", () => {
  const HOLE = {[R.kit.clearKey("poly", "hole")]: .6};
  for (const kind of ["via", "object"]) each({"a via": {...via, diameter: 1}, "a via with a land of its own there": {...land(via, .9), diameter: 1}}, (hole, o, name) => {
    const source = `${kind} on layer '${hole.padStack ? LAYER : "Top"}'`, size = hole.padStack ? .9 : 1, every = R.migrate(R.defaults()).list.find(r => r.type === "clearance").scope;
    for (const sides of [{}, {scope: every, scope2: {languageVersion: 1, source}}]) { // (on either side of the rule)
      const [inner, outer] = [{}, {}].map(() => scopedTo(source, .2, {objects: {}, ...sides})); inner.list[0].objects = HOLE; outer.list.filter(r => r.type === "clearance")[1].objects = HOLE;
      for (const [rules, want] of [[inner, .6], [outer, .2 + (size - DRILL) / 2]]) { const b = fill(board(hole, [pour("B")], {...o, rules})); near(edge(b), want, `${name}, ${source}`); assert.deepEqual(verify(b), [], `${name}, ${source}, ${want}`); }
      // The finding names the rule that asks the gap.
      const b = board(hole, [], {...o, rules: inner}); b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(10.75, 8, 12, 12)], LAYER, "B", {source: "altium"})]};
      assert.deepEqual(verify(b).map(v => [v.what, v.required, v.ruleName]), [["Hole clearance", .6, "Own"]], `${name}, ${source}`);
    }
  });
});
test("a rule by layer is asked of the wall of a pad with its land on one layer by the wall's own", () => {
  for (const part of [false, true]) for (const [source, hits] of [["pad where layer.name = 'Inner 2'", 1], ["pad where layer.name = 'Top'", 0]]) { // (the track is .3 from the wall)
    const seen = whole(board({...pad, layer: "Top"}, [track("B", [[10.8, 8], [10.8, 12]])], {part, rules: scopedTo(source, .5)})).filter(v => v.type === "clearance");
    assert.deepEqual(seen.map(v => [+v.actual.toFixed(3), v.required, v.ruleName]), hits ? [[.3, .5, "Own"]] : [], `${source}, in a part ${part}`);
  }
});
test("a rule by layer reads the hole of a pad with its land on the pour's layer alone as on that layer, past its land and in a plane too", () => {
  const forms = {"a pad": {}, "a land as wide as its hole": {w: DRILL, h: DRILL}, "a slot across its land": {w: 1.2, h: 1.2, slotLength: 2, slotAngle: 20}, "an unplated hole": {plated: false}, "an unplated hole wider than its land": {plated: false, w: .6, h: .6}};
  each(Object.fromEntries(Object.entries(forms).map(([name, more]) => [name, {...pad, layer: LAYER, ...more}])), (hole, o, name) => {
    const net = hole.plated === false ? "A" : "B"; // (its own net's pour keeps clear of an unplated hole, and asks of the hole alone)
    for (const layer of ["Top", LAYER]) for (const [gap, base] of [[.12, .4], [.6, .2]]) for (const cell of [false, true]) for (const more of [{}, {powerPlane: {sourceLayer: "PLANE1"}}]) {
      const rules = scopedTo(`object on layer '${layer}'`, gap, cell ? {objects: {[R.kit.clearKey("poly", "hole")]: gap + .05}} : {}); rules.list.filter(r => r.type === "clearance")[1].gap = base;
      assert.deepEqual(verify(fill(board(hole, [pour(net, more)], {...o, rules}))).map(v => [v.what, v.actual, v.required]), [], `${name}, a ${more.powerPlane ? "plane" : "pour"} of ${net}, ${gap} over ${base} on ${layer}, hole ${cell}`);
    }
  });
});
test("a rule by distance is asked of a land and of the wall past it each for itself, as the pour asks it", () => {
  const anchor = (x, y) => ({id: "U1P", kind: "part", def: "anchor", ref: "U1", x, y, angle: 0, layer: "Top", value: "", pinNets: {}}), item = EXPOSED["a pad with its land off the hole"];
  for (const part of [false, true]) for (const [x, y] of [[7.35, 10], [12.65, 10], [12.65, 7.5]]) for (const within of [1.6, 1.75, 1.9, 2.05, 2.2, 2.35, 2.5, 2.95]) for (const [gap, base] of [[.5, .2], [.2, .5]]) {
    const rules = scopedTo(`pad near U1 within ${within} mm`, gap); rules.list.filter(r => r.type === "clearance")[1].gap = base; const b = holed(item, [pour("B"), anchor(x, y)], {part, rules});
    b.p.library.push({id: "anchor", name: "Anchor", prefix: "U", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .3, h: .3, shape: "rect", angle: 0, layer: "Top"}]}}); b.defs = H.defsOf(b.p);
    const text = `${x}, ${y}, within ${within}, ${gap} over ${base}, in a part ${part}`; fill(b); assert.deepEqual(verify(b), [], text);
    if (part || gap < base || y !== 10) continue; // The land's far side is 11.1, the wall's 9.6; the anchor's near side is .15 from its middle.
    const cuts = poured(b.d).flat().flatMap(g => Array.from({length: g.length / 2}, (_, i) => { const [x1, y1, x2, y2] = [0, 1, 2, 3].map(k => g[(2 * i + k) % g.length]); return (y1 > 10) === (y2 > 10) ? null : x1 + (10 - y1) / (y2 - y1) * (x2 - x1); })).filter(q => q !== null);
    for (const [what, kept, from] of [["the wall", 9.6 - Math.max(...cuts.filter(q => q < 10)), 2.1], ["the land", Math.min(...cuts.filter(q => q > 10)) - 11.1, x < 10 ? 2.4 : 1.4]]) assert.ok(Math.abs(kept - (from <= within ? gap : base)) < .02, `${text}, ${what}: ${kept}`);
  }
});
// The fill of a build that asked a rule about a hole at the middle of its land.
const askedAtLand = (dx, run) => { const real = globalThis.WaffleRules; globalThis.WaffleRules = {...R, kit: {...R.kit, copperSubject: (i, parent, kind, at, ...more) => R.kit.copperSubject(i, parent, kind, at && i.drill > 0 && A.same(at, [10, 10]) ? [10 + dx, 10] : at, ...more)}}; try { return run(); } finally { globalThis.WaffleRules = real; } };
test("a rule by position is asked of a hole where the hole is, by the pour and by the check", () => {
  let changed = 0;
  for (const [name, item, dx] of [["a land with a part of the wall past it", land(pad, 1.2), .5], ["a land that covers the wall", land(pad, 1.6), .3], ["a land within the hole", land(pad, .5), .13], ["a land narrower than its hole", {...land(pad, .5), plated: false}, .5],
    ["an unplated hole and its land", {...land(pad, 1.2), plated: false}, .5], ["an unplated hole in its land", {...land(pad, 1.6), plated: false}, .3]]) for (const part of [false, true])
    for (const source of ["pad where x > 10.12 mm", "object where x < 10.12 mm"]) for (const [gap, base] of [[.5, .2], [.2, .5]]) for (const cell of [0, .1]) for (const [text, more] of [["a pour", {}], ["a plane", {powerPlane: {sourceLayer: "PLANE1"}}]]) for (const net of ["A", "B"]) {
      const rules = scopedTo(source, gap, cell ? {objects: {[R.kit.clearKey("poly", "hole")]: gap + cell}} : {}); rules.list.filter(r => r.type === "clearance")[1].gap = base; Object.assign(rules.list.find(r => r.type === "polygonConnect"), CONNECT.none);
      const turned = part ? A.rotate([dx, 0], -30) : [dx, 0], make = () => holed({...item, off: turned}, [pour(net, more)], {part, rules}), say = `${text} of ${net} at ${name}, in a part ${part}, ${source}, ${gap} over ${base}, hole ${cell}`;
      const b = fill(make()); assert.deepEqual(verify(b), [], say); assert.deepEqual(stale(H.reopen(b.p)), [], say);
      if (/covers|part of/.test(name)) continue; // (the hole of these was asked for where it is)
      const old = make(); askedAtLand(dx, () => fill(old)); if (json(poured(old.d)) !== json(poured(b.d))) { changed++; assert.deepEqual(stale(H.reopen(old.p)), ["POUR"], say + ": other copper than before"); }
    }
  assert.ok(changed > 20, changed + " fills changed");
  // A land whose rule has a gap to holes of its own, beside a hole that the rule does not hold.
  const make = () => holed({...land(pad, 1.2), off: [.8, 0]}, [pour("B")], {rules: scopedTo("pad where x > 10.12 mm", .5, {objects: {[R.kit.clearKey("poly", "hole")]: .6}})}), old = make();
  landOnly(() => fill(old)); assert.notDeepEqual(poured(old.d), poured(fill(make()).d)); assert.deepEqual(stale(H.reopen(old.p)), ["POUR"]);
});
test("a rule by room is asked of a land and of the wall past it each for itself", () => {
  const item = EXPOSED["a pad with its land off the hole"]; // (its land from 9.9 to 11.1, the wall from 9.6 to 10.4)
  for (const [name, x1, x2] of [["the land", 9.8, 12], ["the wall", 9, 10.6], ["both", 9, 12], ["neither", 10, 10.6]]) for (const [gap, base] of [[.5, .2], [.2, .5]]) {
    const rules = scopedTo("pad in room 'R'", gap); rules.list.filter(r => r.type === "clearance")[1].gap = base; const b = holed(item, [pour("B")], {rules});
    b.d.rooms = [{id: "room", name: "R", points: rect(x1, 9, x2, 11), layer: "Top"}]; fill(b); assert.deepEqual(verify(b), [], `${name} in the room, ${gap} over ${base}`);
  }
  // With no catch-all Clearance rule, a rule for a room holds whichever of the land and the wall lies in it.
  {
    const off = {...pad, shape: "custom", poly: [[1, -.5], [2, -.5], [2, .5], [1, .5]]};
    for (const [name, x1, x2, found] of [["hole in room", 8, 10.5, [["Hole clearance", .2, .45]]], ["land in room", 10.8, 14, []]]) {
      const rules = scopedTo("object in room 'R'", .45); rules.list = rules.list.filter(r => r.type !== "clearance" || r.id === "own");
      const b = board(off, [pour("B")], {rules}); b.d.rooms = [{id: "room", name: "R", points: rect(x1, 8, x2, 12), layer: "Top"}];
      assert.deepEqual(verify(fill(b)), [], name + ", fresh fill");
      b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(7, 9, 9.4, 11)], LAYER, "B", {source: "altium"})]};
      assert.deepEqual(verify(b).map(v => [v.what, +v.actual.toFixed(3), v.required]), found, name + ", copper of a file");
    }
  }
  // A via of a component is asked with its size, as a free one is: the room's edge is across it.
  for (const hole of [via, land(via, 0)]) for (const [x1, x2] of [[8, 12], [9.5, 12], [8, 10.5]]) for (const [gap, base] of [[.5, .1], [.1, .5]]) {
    const said = [false, true].map(part => { const at = {part, rules: scopedTo("via in room 'R'", gap)}; at.rules.list.filter(r => r.type === "clearance")[1].gap = base;
      return [[pour("B")], [track("B", [[11.1, 8], [11.1, 12]])]].map(items => { const b = board(hole, items, at); b.d.rooms = [{id: "room", name: "R", points: rect(x1, 8, x2, 12), layer: "Top"}]; fill(b); return items[0].id === "POUR" ? verify(b) : whole(b).filter(v => v.type === "clearance").map(v => [+v.actual.toFixed(3), v.required]); }); });
    assert.deepEqual(said[0][0], [], `a pour, room from ${x1} to ${x2}`); assert.deepEqual(said[1], said[0], `a component's via, room from ${x1} to ${x2}, ${gap} over ${base}`);
  }
});
test("poured copper at a free via with no land on one layer is found, whatever its other lands", () => {
  for (const diameter of [.6, 1.6]) for (const net of ["B", ""]) {
    const small = {kind: "via", layer: "Multi", diameter, drill: .3, stackMode: "full", padStack: {[LAYER]: {diameter: 0}}}, b = board(small, [pour(net)]), without = b.d.items.shift(); fill(b); b.d.items.unshift(without);
    for (const g of b.d.pcbDrawing.pours) g.source = "altium";
    const seen = verify(b).filter(v => v.type !== "short"); assert.deepEqual(seen.map(v => [v.what, v.actual]), [["Hole clearance", 0]], `${diameter}, ${net}`); assert.equal(whole(b).filter(v => v.type === "short").length, net ? 1 : 0);
  }
});
test("copper over the land and the hole of a via is one finding, whatever its land on another layer", () => {
  for (const top of [1.6, DRILL]) {
    const b = board({...via, stackMode: "full", padStack: {Top: {diameter: top}}}, []); b.d.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(10, 9, 12, 11)], LAYER, "B", {source: "altium"})]};
    assert.deepEqual(verify(b).filter(v => v.type !== "short").map(v => [v.what, v.actual]), [["Pour clearance", 0]], `a land of ${top} on Top`);
  }
});
test("a hole is still measured from a wall that keeps only the gap of its own cell", () => {
  const npth = {id: "H", kind: "pad", net: "", layer: "Multi", x: 11.1, y: 10, w: .8, h: .8, drill: .8, plated: false, shape: "round", angle: 0};
  each({"a via no wider than its hole": {...via, diameter: DRILL}, "a via with its land removed": land(via, 0)}, (hole, o, name) => {
    const seen = whole(board(hole, [npth], {...o, rules: cellsOf({"via-hole": .5}, R.migrate(R.defaults()))})).filter(v => v.type === "clearance");
    assert.deepEqual(seen.map(v => [v.what, v.required]), [["Hole clearance", .5]], name);
  });
});
test("the certificate store names the pairs of a wall as the whole check does", () => {
  if (!globalThis.WaffleDRCCerts) require(appFile("drc-certs.js"));
  const C = WaffleDRCCerts, full = v => json(Object.keys(v).sort().map(k => [k, v[k]])); let pairs = 0;
  each({...BARE, ...EXPOSED}, (hole, o, name) => {
    const b = holed(hole, [track("B", [[10.55, 5], [10.55, 9.9]]), {...via, id: "V", net: "B", diameter: DRILL, x: 9, y: 10}], o), rules = R.kit.migrate(cellsOf({"via-track": .3, "th-via": .25}, R.migrate(R.defaults())));
    const store = C.create(b.d, b.defs, rules), want = () => R.drc(b.d, b.defs, rules, {types: ["clearance"], limit: 1e6}).violations.filter(C.isPair).map(full).sort(); assert.ok(store, name);
    pairs += want().length; assert.deepEqual(store.violations().map(full).sort(), want(), name);
    const moved = {...b.d.items.at(-1), x: 8.7}; b.d.items[b.d.items.length - 1] = moved; store.update(new Set(["V"]), new Map([["V", moved]])); assert.deepEqual(store.violations().map(full).sort(), want(), name + ", after an edit");
  });
  assert.ok(pairs > 20, pairs + " pairs");
});
test("a component's via is a via to the scopes of a Clearance rule", () => {
  const near = track("B", [[11.2, 5], [11.2, 15]]); // 0.3 mm from its land
  for (const [source, hits] of [["via", 1], ["pad", 0], ["object where net.name = 'A'", 1]]) for (const part of [false, true]) {
    const b = board(via, [near], {part, rules: scopedTo(source, .5)}), r = R.checkBoard(b.d, b.defs, null, {project: b.p}), seen = (r.violations || r.value.violations).filter(v => v.type === "clearance");
    assert.deepEqual(seen.map(v => v.required), hits ? [.5] : [], `${source}, in a part ${part}`);
    const notes = (r.notes || r.value?.notes || []).filter(n => /matches no objects/.test(n)); assert.equal(notes.length, source === "pad" ? 1 : 0, `the note of a rule for ${source}: ${notes}`);
    assert.deepEqual(verify(fill(board(via, [pour("B")], {part, rules: scopedTo(source, .5)}))), [], `a pour under a rule for ${source}, in a part ${part}`);
  }
  // It is still a pad to a rule that leaves the pads of one footprint to it.
  for (const ignore of [true, false]) {
    const rules = R.migrate(R.defaults()); Object.assign(rules.list.find(r => r.type === "clearance"), {gap: .5, ignoreFootprintPadPairs: ignore});
    const b = board({...via, number: "1"}, [], {part: true, rules}); b.defs.get("hole").footprint.pads.push({...pad, number: "2", net: "", x: 1.9, y: 0}); b.d.items[0].pinNets = {1: "A", 2: "B"};
    assert.deepEqual(whole(b).filter(v => v.type === "clearance").map(v => v.required), ignore ? [] : [.5]);
    const [one, two] = R.kit.extract(b.d, b.defs, {project: b.p}).copper; assert.equal(!R.kit.compile(R.stored(b.d, b.p), {doc: b.d, project: b.p, defs: b.defs}).clearanceRule(one, two), ignore, "asked of the two alone");
  }
  // Features that are only measured hold no second subject, which would keep the copy of a packed row.
  { const b = board(via, [], {part: true}), copper = physical => R.kit.extract(b.d, b.defs, {project: b.p, physical}).copper; assert.ok(copper(false).every(f => f.asVia?.kind === "via")); assert.ok(copper(true).length && copper(true).every(f => !f.asVia)); }
  // Its net is the one its component gives it.
  const b = board({...via, number: "1"}, [near], {part: true, rules: scopedTo("object where net.name = 'C'", .5)}); b.d.items[0].pinNets = {1: "C"};
  assert.deepEqual(whole(b).filter(v => v.type === "clearance").map(v => v.required), [.5]);
});
test("a pad has the net of its own copper where its component names none, whatever its number", () => {
  for (const number of ["constructor", "toString"]) { const b = board({...pad, number}, [], {part: true}); b.d.items[0].pinNets = {}; assert.equal(R.kit.extract(b.d, b.defs, {project: b.p}).copper[0].net, "A", number); assert.equal(joined(b).islands, 1, number); }
});
test("a rule by distance, by layer or by net is answered at a wall as the pour asks it", () => {
  guard(); const anchor = {id: "U1P", kind: "part", def: "anchor", ref: "U1", x: 10, y: 13, angle: 0, layer: "Top", value: "", pinNets: {}};
  each({"a via no wider than its hole": {...via, diameter: DRILL}, "a pad with its land removed": land(pad, 0)}, (hole, o, name) => {
    const b = board(hole, [track("B", [[10.9, 5], [10.9, 12]]), anchor], {...o, rules: scopedTo("object near U1 within 3 mm", .5)});
    b.p.library.push({id: "anchor", name: "Anchor", prefix: "U", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, shape: "rect", angle: 0, layer: "Top"}]}}); b.defs = H.defsOf(b.p);
    const plain = whole(b); assert.deepEqual(plain.filter(v => v.type === "clearance").map(v => v.required), [.5], name);
    // (as in a worker, whose rows are packed)
    const rows = WafflePackedBoard.make(1); b.d.items = b.d.items.map(i => rows.add(i)); assert.ok(b.d.items.some(i => WafflePackedBoard.is(i)));
    assert.equal(json(R.drc(b.d, b.defs, R.stored(b.d, b.p), {project: b.p, types: ["clearance"]}).violations.map(v => [v.id, v.otherId, v.actual, v.required])), json(plain.filter(v => v.type === "clearance").map(v => [v.id, v.otherId, v.actual, v.required])), name + ", packed");
  });
  for (const [form, forms] of [["bare", BARE], ["part", EXPOSED], ["landed", LANDED]]) each(forms, (hole, o, name) => {
    for (const source of ["object where net.name = 'A'", "object on layer 'Top'", "object on layer 'Inner 2'", "object on layer 'Multi'"]) for (const [text, more] of [["a pour", {}], ["a plane", {powerPlane: {sourceLayer: "PLANE1"}}], ["a plane with a clearance", {powerPlane: {sourceLayer: "PLANE1"}, clearance: .3}], ["a plane with a least clearance", {powerPlane: {sourceLayer: "PLANE1"}, clearance: .3, clearanceMode: "minimum"}]]) for (const gap of [.12, .55]) {
      const b = fill(holed(hole, [pour("B", more)], {...o, rules: scopedTo(source, gap, {objects: {[R.kit.clearKey("poly", "hole")]: gap + .05}})}));
      assert.deepEqual(verify(b).filter(v => v.what !== "Polygon clearance").map(v => [v.what, v.actual, v.required]), [], `${text} beside ${name} (${form}) under a rule of ${gap} for ${source}`);
    }
  });
});
test("a rule for Multi-Layer holds a component's via as it holds a free one", () => {
  const forms = {"a via": [via, .8], "a via with a land of its own": [land(via, 1.2), .6], "a via with its land removed": [land(via, 0), .4], "a via with a back-drill": [{...via, backdrill: {from: "bottom", toLayer: LAYER, diameter: 1}}, .8]};
  for (const [name, [hole, r]] of Object.entries(forms)) for (const part of [false, true]) for (const source of ["object on layer 'Multi'", "object on layer 'Multi-Layer'", "object where layer.name = 'Multi'"]) for (const [gap, base] of [[.3, .1], [.1, .3]]) {
    const rules = scopedTo(source, gap); rules.list.filter(q => q.type === "clearance")[1].gap = base; const text = `${name}, in a part ${part}, ${gap} over ${base} for ${source}`;
    const seen = whole(board(hole, [track("B", [[10 + r + .25, 8], [10 + r + .25, 12]])], {part, rules})).filter(v => v.type === "clearance"); // (the track is .15 from it)
    assert.deepEqual(seen.map(v => v.required), gap > .15 ? [gap] : [], text);
    const b = fill(board(hole, [pour("B")], {part, rules})); near(edge(b), r + gap - DRILL / 2, text); assert.deepEqual(verify(b), [], text);
  }
});
test("a rule for one layer holds a component's via of any shape as it holds a free one", () => {
  for (const shape of ["round", "square", "octagon"]) for (const source of ["via on layer 'Bottom'", "object on layer 'Top'", `via on layer '${LAYER}'`]) {
    for (const part of [false, true]) {
      const o = {part, rules: scopedTo(source, .5)}, hole = {...via, shape}, text = `${shape}, ${source}, in a part ${part}`, near = [track("B", [[10, 11.3], [10.001, 11.3]])];
      assert.deepEqual(verify(fill(board(hole, [pour("B")], o))), [], text); // (a via that is not one circle is asked about layer by layer)
      assert.deepEqual(whole(board(hole, near, o)).filter(v => v.type === "clearance").map(v => v.required), shape === "round" || source.includes(LAYER) ? [.5] : [], text);
    }
  }
});
test("a rule for the whole pad holds each of its lands, of a concave outline too", () => {
  const poly = [[-.8, -.8], [.8, -.8], [.8, .8], [.3, .8], [.3, 1.4], [-.8, 1.4]], hole = {...pad, shape: "custom", poly, stackMode: "full", padStack: {Top: {w: 1.2, h: 1.2}}};
  for (const part of [false, true]) for (const [gap, base] of [[.12, .3], [.5, .2]]) {
    const rules = scopedTo("pad on layer 'Multi'", gap); rules.list.filter(r => r.type === "clearance")[1].gap = base;
    assert.deepEqual(verify(fill(board(hole, [pour("B")], {part, rules}))), [], `${gap} over ${base}, in a part ${part}`);
  }
});
test("the notes of the check read a component's via as a via for Clearance rules alone", () => {
  const notes = b => { const r = R.checkBoard(b.d, b.defs, null, {project: b.p}); return r.notes || r.value.notes; };
  // Vias of four nets under a rule for two of them: nothing holds the others apart.
  for (const part of [false, true]) {
    const rules = scopedTo("via where net.name = 'A' or net.name = 'B'", .2); rules.list = rules.list.filter(r => r.type !== "clearance" || r.id === "own");
    const b = board(via, [], {part, rules}), [first] = b.d.items; b.d.items = ["A", "B", "C", "D"].map((net, k) => ({...structuredClone(first), id: "V" + k, x: 3 + k * 4, y: 10, ...(part ? {ref: "H" + k, pinNets: {1: net}} : {net})})); if (part) b.defs.get("hole").footprint.pads[0].net = "";
    assert.equal(notes(b).filter(n => /holds some vias apart/.test(n)).length, 1, `in a part ${part}`);
  }
  // One scope of two rules: a via to the Clearance rule, a pad to the other, whichever is asked first.
  for (const [source, title] of [["via", "Ring"], ["pad", "Own"]]) for (const first of [true, false]) {
    const rules = scopedTo(source, .2), ring = {...R.make("annularRing"), id: "ring", name: "Ring", enabled: true, min: .1, scope: {languageVersion: 1, source}};
    rules.list = rules.list.filter(r => r.type !== "annularRing"); rules.list[first ? "unshift" : "push"](ring);
    const seen = notes(board(via, [], {part: true, rules})).filter(n => /matches no objects/.test(n)); assert.equal(seen.length, 1, seen.join()); assert.match(seen[0], new RegExp(`rule ${title}\\b`), `${source}, ${first}`);
  }
});
test("same-net spacing, layer-to-layer clearance and the board edge see the wall", () => {
  const add = (type, more) => { const s = R.migrate(R.defaults()), r = R.make(type); Object.assign(r, more); s.list.push(r); return s; }, seen = (b, type) => whole(b).filter(v => v.type === type).map(v => +v.actual.toFixed(3));
  each({...BARE, "a via with every land as wide as its hole": {...via, stackMode: "full", padStack: Object.fromEntries(["Top", "Inner 1", LAYER, "Bottom"].map(l => [l, {diameter: DRILL}]))}}, (hole, o, name) => {
    if (hole.slotLength || hole.layer === "Top" || hole.diameter < DRILL) return;
    assert.deepEqual(seen(board(hole, [track("A", [[10.7, 5], [10.7, 15]])], {...o, rules: add("sameNetClearance", {gap: .5})}), "sameNetClearance"), [.2], name + ": same net");
    if (hole.kind === "via" && hole.padStack?.Top?.diameter === DRILL) assert.equal(seen(board(hole, [{...track("B", [[11.2, 5], [11.2, 15]]), layer: "Inner 1"}], {...o, rules: add("zClearance", {gap: 1, adjacentOnly: false})}), "zClearance").length, 1, name + ": layer to layer");
    if (hole.padStack?.[LAYER] && !hole.padStack.Top) return; // (its other lands are over the edge)
    const b = board(hole, [], {...o, rules: add("boardOutlineClearance", {gap: .3})}); b.d.outline = rect(9.5, 0, 20, 20); assert.deepEqual(seen(b, "boardOutlineClearance").filter((d, k) => !k), [.1], name + ": the edge");
  });
});
test("a land outside the board is told of, though its hole is inside, and a hole outside it, though its land is inside", () => {
  const rows = own => ({...pad, w: 1.2, h: 1.2, drill: .4, stackMode: "full", padStack: {Top: own, "Inner 1": {w: 0, h: 0}, [LAYER]: {w: 0, h: 0}, Bottom: {w: 1, h: 1, x: 8.4, y: 10}}});
  for (const own of [{w: 0, h: 0}, {w: 1.2, h: 1.2}]) {
    const rules = R.migrate(R.defaults()); rules.list.push({...R.make("boardOutlineClearance"), gap: .2}); const b = board(rows(own), [], {rules}); b.d.outline = rect(9.3, 5, 20, 20);
    assert.deepEqual(whole(b).filter(v => v.type === "boardOutlineClearance").map(v => [v.actual, / outside the board outline$/.test(v.title)]), [[0, true]], json(own));
  }
  const none = {w: 0, h: 0}, rules = R.migrate(R.defaults()); rules.list.push({...R.make("boardOutlineClearance"), gap: .2});
  const b = board({...pad, drill: .4, stackMode: "full", padStack: {Top: {w: 1, h: 1, x: 12.1, y: 10}, "Inner 1": none, [LAYER]: none, Bottom: none}}, [], {rules}); b.d.outline = rect(10.9, 5, 20, 20);
  assert.deepEqual(whole(b).filter(v => v.type === "boardOutlineClearance").map(v => [v.actual, / outside the board outline$/.test(v.title)]), [[0, true]], "the hole");
});

let failed = 0;
for (const [name, run] of tests) try { run(); console.log("ok - " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + (e.message || e).slice(0, 600)); }
console.log(`barrels: ${tests.length - failed} of ${tests.length} checks passed`);
if (failed) process.exitCode = 1;
