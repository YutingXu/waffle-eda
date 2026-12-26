"use strict";
// The barrel of a plated hole is copper of its net on every layer the hole goes through, also where it has no land
// wider than the hole (a bare barrel: WaffleResolvedLand.bare). There a pour of another net keeps the hole clearance
// and one of its own net joins it by the connect rule, the hole standing in for the land; a track of its net is joined
// and another net's is a short and an obstacle. Vias and pads, free and of a footprint, get one answer.
// Run: node tests/pcb/barrels.cjs
const assert = require("node:assert/strict");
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
  // (the cell of a hole and a pour, not that of a via or a pad, also where its own net's pour keeps clear)
  const cells = connect(CONNECT.none); cells.list.find(r => r.type === "clearance").objects = {"poly-hole": .35, "via-poly": .6, "th-poly": .6};
  each(BARE, (hole, o, name) => { for (const net of ["A", "B"]) near(edge(fill(board(hole, [pour(net)], {...o, rules: cells}))), .35, `${name} and a pour of ${net}`); });
});
test("a rule from Altium holds it by the greater of its own gap and the hole's", () => {
  for (const [hole, via, th] of [[.2, .5, .35], [.45, .3, .3], [.1, .2, .4]]) for (const altium of [true, false]) each(BARE, (item, o, name) => {
    const rules = connect(CONNECT.none), rule = rules.list.find(r => r.type === "clearance"); rule.objects = {"poly-hole": hole, "via-poly": via, "th-poly": th};
    for (const net of ["A", "B"]) {
      const b = board(item, [pour(net)], o), want = altium ? Math.max(hole, item.kind === "via" ? via : th) : hole;
      R.store(b.d, b.p, rules, altium ? new Map([[rule.id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: 1}}]]) : undefined);
      near(edge(fill(b)), want, `${name} and a pour of ${net}, ${altium}`);
      if (altium) assert.deepEqual(WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations, [], name);
      // Copper that kept the hole's gap alone needs a fill where that is less.
      const real = globalThis.WaffleRules; globalThis.WaffleRules = {...R, kit: {...R.kit, landlessGap: r => R.kit.clearanceGap(r, "poly", "hole")}};
      try { fill(b); } finally { globalThis.WaffleRules = real; }
      assert.deepEqual(stale(H.reopen(b.p)), want > hole ? ["POUR"] : [], name + ": its copper from before");
      if (want > hole && net === "B" && item.kind === "via" && !item.stackMode) assert.deepEqual(WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations.filter(v => v.what === "Hole clearance").map(v => v.required), [want], name);
    }
  });
});
test("the check asks for the gap the pour keeps at a hole with no land: on a plane, and where a back-drill took a via's barrel", () => {
  const altium = (b, objects) => { const s = R.migrate(R.defaults()), r = s.list.find(r => r.type === "clearance"); r.objects = objects;
    R.store(b.d, b.p, s, new Map([[r.id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: 1}}]])); return fill(b); };
  const found = b => WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations.map(v => [v.what, v.actual, v.required]);
  // An internal plane with no clearance of its own is cut by the rule's gap to holes.
  each({...BARE, "an unplated pad without a land": {...land(pad, 0), plated: false}}, (item, o, name) => {
    if (item.kind === "via" && item.padStack?.[LAYER].diameter !== 0 && !o.part) return; // (checked as a land, by the via's gap)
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
    assert.deepEqual(stale(H.reopen(old.p)), json(poured(old.d)) === json(poured(b.d)) ? [] : ["POUR"], text + ": its copper from before");
    // (the same copper on a board as a file of version 4 gave it)
    const first4 = make("1"), d4 = first4.d; earlier(() => { fill(first4); d4.pcbDrawing.pourSignatures = PP.polygonSignatures(d4, first4.defs, {project: first4.p, signatureVersion: 4}); });
    d4.pcbDrawing.pourSignatureVersion = 4; for (const i of d4.items) delete i.copperBasis; WaffleCopper.reads(d4);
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
      // (another net's pour kept its gap from the hole of such a pad already)
      assert.deepEqual(stale(old), net === "A" || hole.kind === "via" ? ["POUR"] : [], `${name} and a pour of ${net}`);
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
  each(BARE, (hole, o, name) => {
    if (hole.kind === "pad" && hole.layer !== "Multi") return; // (its own word, tests/pcb/pad-hole-span.cjs)
    for (const net of ["A", "B", ""]) { const b = board(hole, [pour(net, {points: rect(11.9, 4, 16, 16)})], o); earlier(() => fill(b)); assert.deepEqual(stale(H.reopen(b.p)), [], `${name} and a pour of ${json(net)}`); }
    if (o.part) { // (also beside a text of the hole's part, where the pour signs what it reads of that part)
      const b = board(hole, [pour("B", {points: rect(12.5, 4, 16, 16)})], {...o, rules: wide()}); b.defs.get("hole").footprint.shapes.push({kind: "text", layer: LAYER, text: "A", x: 2.5, y: 0, size: 1, angle: 0});
      earlier(() => fill(b)); assert.deepEqual(stale(H.reopen(b.p)), [], name + ", with a text in its part");
    }
  });
});
// Copper of `net` that a file brought, poured on the board without the hole or with it, adopted by `adopt`.
function brought(b, without, adopt) {
  const d = b.d, hole = without && d.items.shift(); fill(b); if (hole) d.items.unshift(hole);
  for (const i of d.items) delete i.copperBasis;
  const c = d.pcbDrawing; for (const g of c.pours) g.source = "altium"; delete c.pourSignatures; delete c.pourSignatureVersion; c.sourceFill = true;
  adopt(() => { WafflePCBPours.storeSignature(d, b.defs, b.p); PP.adopt(d, b.defs, {project: b.p}, false); });
  return b;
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

let failed = 0;
for (const [name, run] of tests) try { run(); console.log("ok - " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + (e.message || e).slice(0, 600)); }
console.log(`barrels: ${tests.length - failed} of ${tests.length} checks passed`);
if (failed) process.exitCode = 1;
