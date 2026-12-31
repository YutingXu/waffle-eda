"use strict";
// A bore is a hole with neither barrel nor land round it (WaffleResolvedLand.bores): where a back-drill took a via's
// barrel, and an unplated hole where it has no land. Copper across it is drilled away, so it is a finding whatever its
// net and with no hole cell in the Clearance rule, in the whole check and the live one, and the routers go round it.
// Run: node tests/pcb/bores.cjs
const assert = require("node:assert/strict");
const H = require("./support/copper-truth/host.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["autorouter", "bus-route", "length-tuning", "nav-common", "drc-view", "drc-certs"]) require(appFile(name + ".js"));
const A = Waffle, PP = WafflePolygonPour, R = WaffleRules, LAYER = "Inner 2", WALL = .4;
const rect = (a, b, c, d) => [[a, b], [c, b], [c, d], [a, d]];
const tests = [], test = (name, run) => tests.push([name, run]);

// ---------------------------------------------------------------- boards
const via = {kind: "via", layer: "Multi", diameter: 1.2, drill: .6}, back = {from: "bottom", toLayer: "Inner 1", diameter: .8};
const pad = {kind: "pad", layer: "Multi", number: "1", w: .8, h: .8, angle: 0, drill: .8, shape: "round", plated: false};
const BORES = {
  "a back-drilled via": {...via, backdrill: back}, "a back-drill wider than the land it took": {...via, diameter: .7, drill: .4, backdrill: back},
  "a via back-drilled from both sides": {...via, backdrill: {top: {toLayer: "Inner 1", diameter: .7}, bottom: {toLayer: "Inner 1", diameter: .8}}},
  "an unplated hole": pad, "an unplated pad on another layer": {...pad, layer: "Top", w: 1.6, h: 1.6},
  "an unplated pad with its land removed": {...pad, w: 1.6, h: 1.6, stackMode: "full", padStack: {[LAYER]: {w: 0, h: 0}}},
  "an unplated slot": {...pad, w: 2, slotLength: 2, slotAngle: 0, shape: "round"},
};
// The hole OBJ of net A at (10, 10), free or of a part turned 90 degrees, and `items`.
function board(hole, items, {part = false, rules = null} = {}) {
  const p = A.project("Bores");
  if (part) p.library.push({id: "hole", name: "Hole", prefix: "H", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{number: "1", w: hole.diameter, h: hole.diameter, shape: "round", angle: 0, net: "A", ...hole, x: 0, y: 0}]}});
  const d = {id: "board", name: "Board", kind: "pcb", outline: rect(0, 0, 20, 20), stackup: WaffleStackup.build(Array(4).fill("Signal")), items: structuredClone([
    part ? {id: "OBJ", kind: "part", def: "hole", ref: "H1", value: "", x: 10, y: 10, angle: 90, layer: "Top", pinNets: hole.kind === "via" ? {} : {1: "A"}} : {id: "OBJ", net: "A", x: 10, y: 10, ...hole}, ...items])};
  p.documents = [d]; WaffleSignals.attach(p); if (rules) R.store(d, p, rules);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const each = run => { for (const [name, hole] of Object.entries(BORES)) for (const part of [false, true]) run(hole, {part}, (part ? "in a part, " : "") + name); };
const track = (net, points, more = {}) => ({id: "T", kind: "track", net, layer: LAYER, width: .2, points, ...more});
const pin = (net, id, x, y) => ({id, kind: "pad", net, number: "1", layer: LAYER, x, y, w: 1, h: 1, drill: 0, angle: 0, shape: "rect"});
const pour = (net, more = {}) => ({...PP.make(rect(4, 4, 16, 16), {layer: LAYER, net, removeDeadCopper: false}), id: "POUR", ...more});
const ruled = change => { const s = R.migrate(R.defaults()), own = s.list.find(r => r.type === "clearance"); change(own, s.list); return s; };
const cells = () => ruled(r => { r.objects = {"track-hole": .3, "poly-hole": .3}; });
// Rules that ask 0.45 mm of net A.
const wide = () => ruled((own, list) => {
  list.unshift({...structuredClone(own), id: "net", name: "Net A", priority: 1, gap: .45, scope: {languageVersion: 1, source: "object where net.name = 'A'"}}); own.priority = 2;
});
const clearances = b => R.checkBoard(b.d, b.defs, undefined, {project: b.p}).violations.filter(v => /learance$|^short$/.test(v.type));
const told = list => list.map(v => [v.what, v.actual, v.required]);
// The hole's wall to the copper of tracks on the bored layer.
const wallOf = ({d, defs}) => { const o = d.items[0], part = o.kind === "part" ? o : null; return WaffleResolvedLand.padDrillCore(part ? defs.get("hole").footprint.pads[0] : o, part); };
const past = (b, items) => { const c = wallOf(b); return Math.min(...items.filter(t => t.points && t.layer === LAYER).flatMap(t => t.points.slice(1).map((q, i) => WaffleGeometry.segmentDistance(t.points[i], q, c[0], c.at(-1)) - WALL - t.width / 2))); };

// ---------------------------------------------------------------- the whole check
test("a track across a bore is a finding for every net, with and without a hole cell", () => {
  each((hole, o, name) => {
    for (const [rules, gap] of [[null, .2], [cells(), .3]]) for (const net of ["B", "A", ""]) {
      const b = board(hole, [track(net, [[5, 10], [15, 10]])], {...o, rules});
      assert.deepEqual(told(clearances(b)), [["Hole clearance", 0, gap]], `${net || "no net"} across ${name}`);
      if (hole.backdrill) assert.match(clearances(b)[0].title, /^Back-drill of /);
    }
  });
});
test("any copper that reaches into it is one: an end, an arc and a filled shape", () => {
  each((hole, o, name) => {
    for (const item of [track("B", [[10, 10], [10, 16]]), track("B", [[6, 10], [10, 6], [14, 10]], {arc: true}), {id: "T", kind: "graphic", layer: LAYER, net: "B", width: 0, closed: true, fill: true, points: rect(9.9, 9.9, 13, 13)}]) {
      const b = board(hole, [item], o), crosses = item.arc !== true || past(b, [{...item, points: WaffleGeometryCurves.pathPoints(item, .001)}]) < 0;
      assert.equal(clearances(b).some(v => v.what === "Hole clearance"), crosses, name + ", " + item.kind + (item.arc ? " arc" : ""));
    }
  });
});
test("beside it, copper is held to a hole cell alone, and a layer with a land or barrel to its copper", () => {
  each((hole, o, name) => {
    const y = (hole.slotLength && o.part ? 1 : WALL) + .1; // (the slot of the turned part runs along y)
    for (const by of [.001, .1]) assert.deepEqual(clearances(board(hole, [track("B", [[5, 10 + y + by], [15, 10 + y + by]])], o)), [], `${by} mm from ${name}`);
    const [v] = clearances(board(hole, [track("B", [[5, 10 + y + .1], [15, 10 + y + .1]])], {...o, rules: cells()}));
    assert.deepEqual([v.what, +v.actual.toFixed(6), v.required], ["Hole clearance", .1, .3], name);
    if (hole.kind === "via") assert.deepEqual(told(clearances(board(hole, [track("A", [[5, 10], [15, 10]], {layer: "Inner 1"})], o))), [], "its own track on a layer with the barrel, " + name);
  });
  const landed = clearances(board({...pad, w: 1.6, h: 1.6}, [track("B", [[5, 10], [15, 10]])]));
  assert.ok(landed.length && !landed.some(v => v.what === "Hole clearance"), "the land of an unplated hole is the finding");
});

// ---------------------------------------------------------------- poured copper
const fill = b => { PP.apply(b.d, b.defs, {project: b.p, reuse: false}); return b; };
const verify = b => WaffleDRCPours.verify(b.d, b.defs, null, {project: b.p}).violations;
test("stored copper across a bore is a finding for every net, and copper filled round it is none", () => {
  const plane = {powerPlane: {sourceLayer: "PLANE1"}};
  each((hole, o, name) => {
    for (const net of ["B", "A", ""]) for (const [text, more, rules, gap] of [["a pour", {}, null, .2], ["a pour, with a hole cell", {}, cells(), .3], ["a pour, with a rule for net A", {}, wide(), null], ["a plane", plane, null, .2]]) {
      const across = board(hole, [pour(net, more)], {...o, rules}), whole = fill(board({...via, x: 1, y: 1}, [pour(net, more)])), what = `${text} of ${net || "no net"}, ${name}`;
      across.d.pcbDrawing = whole.d.pcbDrawing;
      const found = verify(across);
      assert.deepEqual(found.map(v => [v.what, v.actual]), [[more === plane ? "Plane clearance" : "Hole clearance", 0]], what);
      if (gap) assert.equal(found[0].required, gap, what);
      assert.deepEqual(verify(fill(board(hole, [pour(net, more)], {...o, rules}))), [], what + ", filled");
    }
  });
});

// ---------------------------------------------------------------- the live check
test("the live check holds what the whole one does, after each edit and rule change", () => {
  const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]])), plain = R.migrate(R.defaults()), none = ruled((own, list) => list.splice(list.indexOf(own), 1));
  const drain = it => { for (;;) { const r = it.next(); if (r.done) return r.value; } };
  each((hole, o, name) => {
    for (const first of [plain, none]) {
      const {d, defs} = board(hole, [pin("B", "S", 3, 3), {id: "V2", kind: "via", net: "C", layer: "Multi", x: 16, y: 16, diameter: .6, drill: .3}], o), E = WaffleDRCView.online();
      let at = 1, rules = first;
      const check = (what, ids = []) => {
        const items = new Map(ids.map(id => [id, d.items.find(i => i.id === id)]).filter(([, i]) => i));
        const r = E.update(d, defs, rules, {from: at > 1 ? at - 1 : null, to: at, ids: at > 1 ? new Set(ids) : null, items: at > 1 ? items : null, outer: "o", pours: 0}); at++;
        const got = r.violations.filter(v => v.type === "clearance").map(key).sort();
        assert.deepEqual(got, R.drc(d, defs, rules, {types: ["clearance"]}).violations.map(key).sort(), `${what}, ${name}`);
        return got.length;
      };
      const put = (id, change) => { const k = d.items.findIndex(i => i.id === id); d.items[k] = {...d.items[k], ...change}; return [id]; };
      assert.equal(check("no track"), 0); assert.ok(drain(E.buildStore()), "the store of the pairs is kept");
      const active = first === plain ? 1 : 0;
      d.items.push(track("A", [[5, 10], [15, 10]])); assert.equal(check("a track drawn across", ["T"]), active);
      assert.equal(check("moved away", put("T", {points: [[5, 14], [15, 14]]})), 0);
      assert.equal(check("moved back", put("T", {points: [[5, 10], [15, 10]]})), active);
      assert.equal(check("the hole moved away", put("OBJ", {x: 4, y: 16})), 0);
      assert.equal(check("the hole moved back", put("OBJ", {x: 10, y: 10})), active);
      rules = plain; assert.equal(check("the default rules"), 1);
      rules = ruled(own => { own.gap = .3; }); assert.equal(check("a wider rule"), 1);
      rules = cells(); assert.equal(check("a hole cell"), 1);
      rules = plain; assert.equal(check("no hole cell"), 1); drain(E.buildStore());
      if (!o.part && hole.backdrill) assert.equal(check("the back-drill removed", put("OBJ", {backdrill: undefined})), 0);
      else { d.items = d.items.filter(i => i.id !== "OBJ"); assert.equal(check("the hole deleted", ["OBJ"]), 0); }
    }
  });
});

// ---------------------------------------------------------------- the routers
test("the interactive router goes round it, its own net's track too, and does not start in it", () => {
  each((hole, o, name) => {
    for (const [rules, gap] of [[null, .2], [cells(), .3]]) for (const net of ["B", "A"]) {
      const b = board(hole, [pin(net, "S1", 4, 10), pin(net, "S2", 16, 10)], {...o, rules}), text = `${net} past ${name}, ${gap}`;
      const route = from => WaffleRouter.route(b.d, b.defs, {net, layer: LAYER, from, to: [16, 10], project: b.p}), r = route([4, 10]);
      assert.ok(r.ok && past(b, r.plan.add) > gap - 2e-3, text);
      assert.equal(route([10, 10]).ok, false, text + ", from its middle");
    }
  });
});
test("a pushed via takes its bore along, and one of the track's own net stays where it is", () => {
  const hole = BORES["a back-drill wider than the land it took"];
  for (const [net, moves] of [["B", true], ["A", false]]) {
    const b = board(hole, [pin(net, "S1", 4, 10), pin(net, "S2", 16, 10)]);
    const {status, pushed} = WaffleRouter.begin(b.d, b.defs, {net, layer: LAYER, start: [4, 10], mode: "push", project: b.p, pushBudgetMs: 500, moveBudgetMs: 500}).move([16, 10]);
    assert.deepEqual([status, pushed.map(i => i.id)], moves ? ["pushed", ["OBJ"]] : ["ok", []], net);
    if (moves) assert.ok(Math.abs(pushed[0].y - 10) > WALL + .1 + .2 - 1e-6, "the track keeps its gap from the bore: " + pushed[0].y);
  }
});
test("no via is placed over it, of its own net either", () => {
  const C = WaffleRouter.core;
  for (const rules of [null, cells()]) for (const net of ["A", "B"]) {
    const b = board(BORES["a back-drill wider than the land it took"], [], {rules}), W = WaffleRouter.world(b.d, b.defs, {project: b.p}), asked = C.rulesFor(b.d, undefined, b.p, b.defs);
    assert.deepEqual([.5, 1].map(x => C.viaClear(W, asked, W.netIds.get(net) ?? 1e9, net, [10 + x, 10], .2, .1, 0, 127)), [false, true], net);
  }
});
test("the autorouter goes round it", () => {
  each((hole, o, name) => {
    for (const net of ["B", "A"]) {
      const b = board(hole, [pin(net, "S1", 4, 10), pin(net, "S2", 16, 10)], o), {add} = WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p});
      assert.ok(add.length && past(b, add) > .199, `${net} past ${name}: ${past(b, add)}`);
    }
  });
});
test("the routers keep their clearance to the land of an unplated hole", () => {
  for (const part of [false, true]) {
    const land = {...pad, w: 3, h: 3}, b = board(land, [pin("B", "S1", 4, 10), pin("B", "S2", 16, 10)], {part}), {add} = WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p});
    b.d.items.push(...add);
    assert.deepEqual([add.length > 0, told(clearances(b))], [true, []], "the autorouter, part " + part);
    const r = board(land, [], {part}), s = WaffleRouter.begin(r.d, r.defs, {net: "B", layer: LAYER, start: [4, 10], width: .2, project: r.p});
    s.move([16, 10]); s.click(); WaffleRouter.apply(r.d, s.commit());
    assert.deepEqual([r.d.items.length > 1, told(clearances(r))], [true, []], "a route, part " + part);
    const clear = by => WaffleLength.clearanceFor(b.d, b.defs, {net: "B", layer: LAYER, clearance: .2, gap: 0, project: b.p})(8.5 - .1 - by, 10, 8.5 - .1 - by, 10.01, .1);
    assert.deepEqual([clear(.15), clear(.25)], [false, true], "length tuning, part " + part);
  }
});
test("length tuning keeps out of it", () => {
  each((hole, o, name) => {
    const b = board(hole, [], o), clear = (net, by) => WaffleLength.clearanceFor(b.d, b.defs, {net, layer: LAYER, clearance: .2, gap: 0, project: b.p})(10 - WALL - .1 - by, 10, 10 - WALL - .1 - by, 10.01, .1);
    if (hole.slotLength) return;
    for (const net of ["B", "A"]) assert.equal(clear(net, -.05), false, `${net} into ${name}`);
    if (hole.diameter < .8) assert.deepEqual([clear("B", .15), clear("B", .25), clear("A", .05)], [false, true, true], "beside " + name);
  });
});
test("length tuning holds same-net meanders to a hole cell around a bore", () => {
  for (const [name, hole] of [["a back-drill", BORES["a back-drill wider than the land it took"]], ["an unplated hole", BORES["an unplated hole"]], ["an unplated pad on another layer", BORES["an unplated pad on another layer"]]]) {
    for (const part of [false, true]) {
      const b = board(hole, [], {part, rules: cells()});
      const clear = (net, by) => WaffleLength.clearanceFor(b.d, b.defs, {net, layer: LAYER, clearance: .2, gap: 0, project: b.p})(10 - WALL - .1 - by, 10, 10 - WALL - .1 - by, 10.01, .1);
      assert.deepEqual([clear("A", -.05), clear("A", .15), clear("A", .35)], [false, false, true], `same net beside ${name}, part ${part}`);
      assert.deepEqual([clear("B", -.05), clear("B", .15), clear("B", .35)], [false, false, true], `other net beside ${name}, part ${part}`);
    }
  }
  // A back-drilled stacked component via keeps its land on non-back-drilled layers (e.g. Top) for length tuning.
  const stacked = {...BORES["a back-drilled via"], stackMode: "full", padStack: {Top: {diameter: 1.4}, "Inner 1": {diameter: 1.2}}};
  const sb = board(stacked, [], {part: true});
  const onTop = WaffleLength.clearanceFor(sb.d, sb.defs, {net: "B", layer: "Top", clearance: .2, gap: 0, project: sb.p});
  assert.deepEqual([onTop(10 - .7 - .1 - .1, 10, 10 - .7 - .1 - .1, 10.01, .1), onTop(10 - .7 - .1 - .25, 10, 10 - .7 - .1 - .25, 10.01, .1)], [false, true], "Top land of stacked back-drilled component via");
});
test("shoving a back-drilled via does not land its bore on a same-net track", () => {
  const hole = BORES["a back-drill wider than the land it took"], C = WaffleRouter.core;
  for (const [label, rules] of [["default rules", null], ["hole cells", cells()]]) {
    const gap = rules ? .3 : .2;
    // Direct movedViaClear check: moving the via so its bore overlaps or comes within gap of a same-net track is rejected.
    const direct = board(hole, [track("A", [[5, 11.2], [15, 11.2]])], {rules});
    const W = WaffleRouter.world(direct.d, direct.defs, {project: direct.p}), asked = C.rulesFor(direct.d, undefined, direct.p, direct.defs);
    const v = direct.d.items[0], vo = W.ownerById.get("OBJ"), netId = W.netIds.get("A");
    assert.equal(C.movedViaClear(W, asked, netId, "A", {...v, y: 11.2}, WALL, 0, 127, vo), false, `${label}: bore on same-net track`);
    assert.equal(C.movedViaClear(W, asked, netId, "A", {...v, y: 11.2 - WALL - .1 - gap + .05}, WALL, 0, 127, vo), false, `${label}: bore too close to same-net track`);
    assert.equal(C.movedViaClear(W, asked, netId, "A", {...v, y: 11.2 - WALL - .1 - gap - .05}, WALL, 0, 127, vo), true, `${label}: bore clear of same-net track`);
    // Interactive push: two same-net tracks bracketing the via on the back-drilled layer block shoving the via onto either one.
    const b = board(hole, [
      track("A", [[5, 11], [15, 11]], {id: "TA1"}),
      track("A", [[5, 9], [15, 9]], {id: "TA2"}),
      pin("B", "S1", 4, 10), pin("B", "S2", 16, 10),
    ], {rules});
    const sess = WaffleRouter.begin(b.d, b.defs, {net: "B", layer: LAYER, start: [4, 10], mode: "push", project: b.p, pushBudgetMs: 500, moveBudgetMs: 500});
    const moved = sess.move([16, 10]);
    if (moved.ok || moved.status === "ok" || moved.status === "pushed") {
      const committed = sess.commit();
      if (committed?.plan) WaffleRouter.apply(b.d, committed.plan);
      assert.deepEqual(clearances(b), [], `${label}: committed route leaves 0 DRC violations`);
    }
    assert.ok(!moved.pushed?.some(i => i.id === "OBJ" && (Math.abs(i.y - 11) < WALL + .1 + gap - 1e-3 || Math.abs(i.y - 9) < WALL + .1 + gap - 1e-3)), `${label}: via not shoved onto same-net track`);
  }
});
test("a back-drill has no net to net-scoped Clearance rules consistently across DRC, pours, router and length tuning", () => {
  const hole = BORES["a back-drill wider than the land it took"];
  const scoped = () => ruled((own, list) => {
    own.priority = 2; own.gap = .2; own.objects = {"track-hole": .25, "poly-hole": .25};
    list.unshift({...structuredClone(own), id: "net", name: "Net A", priority: 1, gap: .45, objects: {"track-hole": .45, "poly-hole": .45}, scope: {languageVersion: 1, source: "object where net.name = 'A'"}});
  });
  for (const part of [false, true]) {
    // Track of net B at 0.30 mm from bore (beyond default 0.25, inside net-A 0.45): 0 DRC findings, route/tune allowed.
    const b = board(hole, [track("B", [[5, 10 + WALL + .1 + .3], [15, 10 + WALL + .1 + .3]])], {part, rules: scoped()});
    assert.deepEqual(clearances(b), [], `net B 0.30 mm from net-A back-drill, part ${part}`);
    // Track of net B crossing the bore gets the default rule (0.25), while net A crossing gets Net A's rule (0.45).
    assert.deepEqual(told(clearances(board(hole, [track("B", [[5, 10], [15, 10]])], {part, rules: scoped()}))), [["Hole clearance", 0, .25]], `net B crossing, part ${part}`);
    assert.deepEqual(told(clearances(board(hole, [track("A", [[5, 10], [15, 10]])], {part, rules: scoped()}))), [["Hole clearance", 0, .45]], `net A crossing, part ${part}`);
    // Pour of net B filled around the back-drill clears cleanly under verify().
    assert.deepEqual(verify(fill(board(hole, [pour("B")], {part, rules: scoped()}))), [], `pour B filled, part ${part}`);
    // Router keeps 0.25 (not 0.45) for net B past the back-drill, and length tuning matches.
    const rb = board(hole, [pin("B", "S1", 4, 10), pin("B", "S2", 16, 10)], {part, rules: scoped()});
    const r = WaffleRouter.route(rb.d, rb.defs, {net: "B", layer: LAYER, from: [4, 10], to: [16, 10], project: rb.p});
    assert.ok(r.ok && past(rb, r.plan.add) > .249 && past(rb, r.plan.add) < .4, `router net B gap ${past(rb, r.plan.add)}, part ${part}`);
    const lt = WaffleLength.clearanceFor(rb.d, rb.defs, {net: "B", layer: LAYER, clearance: .2, gap: 0, project: rb.p});
    assert.deepEqual([lt(10 - WALL - .1 - .2, 10, 10 - WALL - .1 - .2, 10.01, .1), lt(10 - WALL - .1 - .3, 10, 10 - WALL - .1 - .3, 10.01, .1)], [false, true], `length tuning net B, part ${part}`);
    // A via-scoped rule matches a component via's back-drill bore as it matches a free via's.
    const viaRule = ruled((own, list) => {
      own.priority = 2; own.gap = .2;
      list.unshift({...structuredClone(own), id: "via", name: "Vias", priority: 1, gap: .35, objects: {"track-hole": .35}, scope: {languageVersion: 1, source: "via"}});
    });
    assert.deepEqual(told(clearances(board(hole, [track("B", [[5, 10], [15, 10]])], {part, rules: viaRule}))), [["Hole clearance", 0, .35]], `via-scoped rule on back-drill, part ${part}`);
  }
});
test("WaffleResolvedLand.bores covers protruding unplated slots and ignores mechanical-layer pads", () => {
  const copper = () => ["Top", "Inner 1", LAYER, "Bottom"];
  // Mechanical-layer unplated pad has no copper-layer bore.
  assert.deepEqual(WaffleResolvedLand.bores({...pad, layer: "Mechanical", x: 10, y: 10}, null, copper), []);
  // Unplated slot extending past its round land (w: 1.6, h: 1.6, drill: 0.8, slotLength: 2.8 -> slot ends at x = 11.4, land ends at x = 10.8).
  const protruding = {...pad, w: 1.6, h: 1.6, drill: .8, slotLength: 2.8, slotAngle: 0, plated: false};
  assert.deepEqual(WaffleResolvedLand.bores({...protruding, x: 10, y: 10}, null, copper), [{span: [0, 127], r: .4}]);
  // A track crossing only the protruding end of the slot (x = 11.2, edge at 11.1, > 0.2 mm clear of the 1.6 mm land at 10.8) is a Hole clearance finding for both nets.
  for (const net of ["B", "A"]) {
    const seen = clearances(board(protruding, [track(net, [[11.2, 5], [11.2, 15]])]));
    assert.deepEqual(told(seen), [["Hole clearance", 0, .2]], `${net} crossing protruding unplated slot`);
  }
  // Stored pour over the protruding end of the slot is a Hole clearance finding, and a fresh fill is clean.
  const across = board(protruding, [pour("B")]), whole = fill(board({...via, x: 1, y: 1}, [pour("B")]));
  across.d.pcbDrawing = whole.d.pcbDrawing;
  assert.ok(verify(across).some(v => v.what === "Hole clearance" && v.actual === 0), "stored pour over protruding unplated slot");
  assert.deepEqual(verify(fill(board(protruding, [pour("B")]))), [], "filled pour round protruding unplated slot");
});

let failed = 0;
for (const [name, run] of tests) try { run(); console.log("ok - " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + (e.message || e).slice(0, 600)); }
console.log(`bores: ${tests.length - failed} of ${tests.length} checks passed`);
if (failed) process.exitCode = 1;
