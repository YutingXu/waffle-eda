"use strict";
// A drilled pad that names one copper layer has its land there and its hole through the board (WaffleLayers.holeSpan).
// On every other layer it is what a pad on Multi is whose land was removed there (a bare barrel, when it is plated,
// barrels.cjs): the pour, the rule check, connectivity and the MCP tools say the same of both, for free pads and parts'
// pads, plated and not, round and slotted.
// Run: node tests/pcb/pad-hole-span.cjs
const assert = require("node:assert/strict");
const H = require("./support/copper-truth/host.cjs"), {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["checks", "drc-certs", "drc-waivers", "drc-online", "autorouter", "fanout", "length-tuning"]) require(appFile(name + ".js"));
const {outputs} = require("./support/copper-truth/relations.cjs");
const A = Waffle, PP = WafflePolygonPour, L = WaffleLayers, R = WaffleRules;
const rect = (a, b, c, d) => [[a, b], [c, b], [c, d], [a, d]], json = JSON.stringify;
let n = 0; const ok = text => { n++; console.log("ok - " + text); };

// ---------------------------------------------------------------- boards
const none = {w: 0, h: 0};
const FORMS = {top: {layer: "Top"}, removed: {layer: "Multi", stackMode: "full", padStack: {"Inner 1": none, "Inner 2": none, Bottom: none}}, multi: {layer: "Multi"}};
// The pad PAD at (10, 10), free or of a part turned 30 degrees, and `items`.
function board(form, items, {part = false, net = "A", rules = null, altium = false, ...fields} = {}) {
  const p = A.project("Holes"), pad = {number: "1", w: 1.6, h: 1.6, angle: 0, drill: .8, shape: "round", ...structuredClone(FORMS[form]), ...fields};
  if (part) p.library.push({id: "hole", name: "Hole", prefix: "H", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{...pad, x: 0, y: 0}]}});
  const d = {id: "board", name: "Board", kind: "pcb", outline: rect(0, 0, 20, 20), stackup: WaffleStackup.preset(4), items: structuredClone([
    part ? {id: "PAD", kind: "part", def: "hole", ref: "H1", value: "", x: 10, y: 10, angle: 30, layer: "Top", pinNets: net ? {1: net} : {}} : {id: "PAD", kind: "pad", net, x: 10, y: 10, ...pad}, ...items])};
  p.documents = [d]; WaffleSignals.attach(p);
  if (rules) R.store(d, p, rules, altium ? new Map(rules.list.filter(r => r.type === "clearance").map(r => [r.id, {boards: ["board"], origin: {kind: "import", tool: "Altium", board: "board", record: 1}}])) : undefined);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const pour = (net, layer, more = {}) => ({...PP.make(rect(4, 4, 16, 16), {layer, net, removeDeadCopper: false}), id: "POUR", ...more});
const track = (net, layer, points) => ({id: "T", kind: "track", net, layer, width: .2, points});
const mate = {id: "MATE", kind: "pad", net: "A", layer: "Bottom", number: "1", x: 17, y: 10, w: 1, h: 1, drill: 0, angle: 0, shape: "rect"};
const HOSTS = [false, true].flatMap(part => [{part}, {part, plated: false}, {part, slotLength: 2, slotAngle: 20, w: 2.6}, {part, net: ""}, {part, w: .8, h: .8}]);
const hostName = o => (o.part ? "part's " : "free ") + (o.plated === false ? "unplated " : "") + (o.slotLength ? "slot" : o.w ? "pad with no ring" : "pad") + (o.net === "" ? " of no net" : "");
// A rule set with a gap of its own between holes and copper of a kind.
function holeRules(kind, gap) { const set = R.migrate(R.defaults()); Object.assign(set.list.find(r => r.type === "clearance"), {gap: .2, objects: {[R.kit.clearKey(kind, "hole")]: gap}}); return set; }

// ---------------------------------------------------------------- what the consumers say
const copper = ({d}) => (d.pcbDrawing?.pours || []).map(r => ({layer: r.layer, links: r.links || [], rings: PP.rings(r).map(g => Array.from(g))}));
// The least distance from the hole's middle to an edge of the pour, Infinity when it has none near.
const edge = b => Math.min(...copper(b).flatMap(r => r.rings.flatMap(g => Array.from({length: g.length / 2}, (_, i) => { const j = (i + 1) % (g.length / 2); return A.nearSegment([10, 10], [g[2 * i], g[2 * i + 1]], [g[2 * j], g[2 * j + 1]]); }))));
const near = (a, b, text) => assert.ok(Math.abs(a - b) < .006, `${text}: ${a}, not ${b}`);
const rulesOf = b => R.stored(b.d, b.p) || R.defaults();
const batch = b => WaffleDRC.batch(b.d, b.defs, rulesOf(b), {limit: Infinity, project: b.p, checkMode: "all", connections: () => WaffleConnectivity.inspect(b.d, b.defs, undefined, {project: b.p})}).violations;
const online = b => { const u = WaffleDRCOnline.create().update(b.d, b.defs, rulesOf(b), {project: b.p}); return u.violations || u.result.violations; };
const said = list => list.map(v => [v.type, v.what, v.actual?.toFixed(4), v.required].join(" ")).sort();
const inCopper = b => WaffleDRCPours.verify(b.d, b.defs, rulesOf(b), {project: b.p}).violations;
const session = b => { const it = WaffleDRCPours.session().steps(b.d, b.defs, rulesOf(b), {key: "board", seq: 0, project: b.p, changes: {ids: new Set(), items: new Map()}}); let step = it.next(); while (!step.done) step = it.next(); return step.value.violations; };
const joined = b => { const c = WaffleConnectivity.inspectFull(b.d, b.defs, {project: b.p}); return {nets: c.nets.map(x => [x.name, x.islands, x.pads]), airwires: c.airwires.length, shorts: c.shorts.length}; };
const tell = b => ({copper: copper(b), rules: said(batch(b)), online: said(online(b)), pours: said(inCopper(b)), joined: joined(b)});

// ---------------------------------------------------------------- the question
{
  const span = (item, parent) => L.holeSpan(item, parent);
  assert.deepEqual(span({kind: "pad", layer: "Top", drill: .8}), [0, 127]);
  assert.deepEqual(span({kind: "pad", layer: "Inner 2", drill: .8, plated: false}), [0, 127]);
  assert.deepEqual(span({kind: "pad", drill: .8}, {layer: "Bottom"}), [0, 127], "a drilled pad that names no layer is on Multi");
  assert.equal(span({kind: "pad", layer: "Multi", drill: 0}), null, "no drill");
  assert.equal(span({kind: "pad", layer: "Mechanical", drill: 1}), null, "no copper layer");
  assert.deepEqual(span({kind: "via", layer: "Multi", drill: .3}), [0, 127]);
  assert.deepEqual(span({kind: "via", layer: "Multi", fromLayer: "Inner 2", toLayer: "Top", drill: .3}), [0, 2]);
  assert.deepEqual(L.copperSpan({kind: "pad", layer: "Multi"}), [0, 127]);
  ok("holeSpan: pads through the board, vias by their ends");
}

// ---------------------------------------------------------------- pours
for (const o of HOSTS) {
  for (const [text, item] of [["another net's pour", pour("B", "Bottom")], ["a pour of no net", pour("", "Bottom")], ["its own net's pour", pour("A", "Bottom", {connectStyle: "direct"})], ["an inner pour", pour("B", "Inner 2")],
    ["a hatched pour", pour("B", "Bottom", {fillMode: "hatched", trackWidth: .3, gridSize: .8})], ["a plane", pour("B", "Inner 1", {powerPlane: {sourceLayer: "PLANE1"}})], ["its own net's plane", pour("A", "Inner 1", {powerPlane: {sourceLayer: "PLANE1"}})]]) {
    const [top, removed] = ["top", "removed"].map(form => { const b = board(form, [item], o); PP.apply(b.d, b.defs, {project: b.p}); return b; });
    assert.ok(copper(top).length, "the pour has copper");
    // The pour or plane of its own net joins the barrel of a plated hole there; every other one keeps clear.
    const joins = item.net === "A" && o.net !== "" && o.plated !== false;
    if (!joins && !o.slotLength && item.fillMode !== "hatched") near(edge(top), .6, `${text} beside the hole of a ${hostName(o)}`);
    assert.deepEqual(tell(top), tell(removed), `${text} and a ${hostName(o)}: as with the land removed`);
    assert.equal(json(copper(top).map(r => r.links)).includes("PAD"), joins, `${text} and a ${hostName(o)}: joined`);
    assert.deepEqual(said(inCopper(top)), [], "what was poured keeps the rule");
  }
  // On its own layer nothing changed: the land is there.
  const own = ["top", "multi"].map(form => { const b = board(form, [pour("B", "Top")], o); PP.apply(b.d, b.defs, {project: b.p}); return copper(b); });
  assert.deepEqual(own[0], own[1], `a pour on the land's layer and a ${hostName(o)}`);
}
ok("a pour on another layer keeps clear of the hole, or joins the barrel of its net");
{
  for (const plated of [true, false]) {
    const [top, removed] = ["top", "removed"].map(form => { const b = board(form, [pour("B", "Bottom")], {plated, rules: holeRules("poly", .5)}); PP.apply(b.d, b.defs, {project: b.p}); return b; });
    near(edge(top), .9, "the Poly-Hole gap from the wall"); assert.deepEqual(tell(top), tell(removed));
  }
  // The wall of a plated hole is copper of its pad: the greater of the two gaps holds it, as in KiCad 10's fills and its
  // check, and in the fills of Altium boards. An unplated hole asks for the hole's gap.
  for (const [altium, hole, th] of [[true, .2, .4], [true, .4, .2], [false, .2, .4], [false, .4, .2]]) for (const part of [false, true]) for (const plated of [true, false]) {
    const want = plated ? Math.max(hole, th) : hole;
    const rules = holeRules("poly", hole), cells = rules.list.find(r => r.type === "clearance").objects; cells[R.kit.clearKey("poly", "th")] = th;
    const [top, removed] = ["top", "removed"].map(form => { const b = board(form, [pour("B", "Bottom")], {part, plated, rules, altium}); PP.apply(b.d, b.defs, {project: b.p}); return b; });
    near(edge(top), .4 + want, "the gap from the wall"); assert.deepEqual(tell(top), tell(removed));
    assert.deepEqual(said(inCopper(top)), [], "what was poured keeps the rule");
    // Copper poured with the hole's gap alone is a finding in every check.
    const less = structuredClone(rules); delete less.list.find(r => r.type === "clearance").objects[R.kit.clearKey("poly", "th")];
    if (want > hole) for (const form of ["top", "removed"]) {
      const b = board(form, [pour("B", "Bottom")], {part, plated, rules: less, altium}); PP.apply(b.d, b.defs, {project: b.p});
      const now = R.stored(b.d, b.p); now.list.find(r => r.type === "clearance").objects = {...cells}; R.store(b.d, b.p, now);
      for (const [mode, list] of [["batch", batch(b)], ["alone", inCopper(b)], ["online", session(b)]]) assert.deepEqual(list.filter(v => v.type === "pourClearance").map(v => [v.what, +v.actual.toFixed(2), v.required]), [["Hole clearance", hole, want]], mode);
    }
  }
  // Those gaps are the ones of the rule for the pad's net, plated or not.
  for (const altium of [true, false]) for (const form of ["top", "removed"]) for (const plated of [true, false]) {
    const rules = holeRules("poly", .5), base = rules.list.find(r => r.type === "clearance"), key = kind => R.kit.clearKey("poly", kind);
    rules.list.unshift({...structuredClone(base), id: "net", name: "Net", priority: 1, objects: {[key("hole")]: .3, [key("th")]: .6}, scope: WaffleDesignQueryRecord.selector("net", "A")}); base.priority = 2;
    const b = board(form, [pour("B", "Bottom")], {plated, rules, altium}); PP.apply(b.d, b.defs, {project: b.p});
    near(edge(b), .4 + (plated ? .6 : .3), "the net's gap from the wall"); assert.deepEqual(said(inCopper(b)), []);
  }
  // A rule for what is on the layer the hole comes out at.
  const rules = R.migrate(R.defaults()), own = rules.list.find(r => r.type === "clearance");
  rules.list.unshift({...structuredClone(own), id: "bottom", name: "Bottom holes", priority: 1, gap: .45, scope: {languageVersion: 1, source: "pad on layer 'Bottom'"}}); rules.list.slice(1).forEach((r, k) => { if (r.type === "clearance") r.priority = k + 2; });
  const [top, removed] = ["top", "removed"].map(form => { const b = board(form, [pour("B", "Bottom")], {rules}); PP.apply(b.d, b.defs, {project: b.p}); return b; });
  near(edge(top), .85, "that rule's gap"); assert.deepEqual(tell(top), tell(removed), "a rule by layer takes the hole on the layers it goes through");
  ok("the rules' hole gaps apply to it");
}

{
  // A refill that keeps its session, as in the editor, while the pad moves, leaves its layer and comes back.
  for (const part of [false, true]) {
    const vias = Array.from({length: 12}, (_, k) => ({id: "V" + k, kind: "via", net: k % 2 ? "B" : "C", layer: "Multi", x: 5 + k % 4 * 3, y: 5 + Math.floor(k / 4) * 4.5, diameter: .6, drill: .3}));
    const b = board("top", [pour("B", "Bottom"), ...vias], {part}), sessions = new Map(), box = i => PP._internal.itemBox(i, b.defs);
    let area = {sessions, dirtyBoxes: null, changedItems: null}, last = "";
    for (const change of [null, {x: 10.7}, {y: 8.9}, ...(part ? [{angle: 75}] : [{layer: "Bottom"}, {layer: "Top"}, {drill: 0}, {drill: .7}]), {x: 9.1, y: 10.2}]) {
      if (change) { const was = b.d.items[0]; b.d.items[0] = {...was, ...change}; area = {sessions, dirtyBoxes: [box(was), box(b.d.items[0])], changedItems: new Set(["PAD"])}; }
      const live = PP.repourAll(b.d, b.defs, {project: b.p, area, reuse: false}).regions, full = PP.repourAll(b.d, b.defs, {project: b.p, reuse: false}).regions;
      assert.ok(json(live) === json(full), "live is full after " + json(change));
      if (change?.x || change?.y) assert.ok(json(live) !== last, "the hole's opening follows it"); last = json(live);
    }
  }
  ok("a live refill follows the hole");
}

// ---------------------------------------------------------------- copper that was there first
// A pour filled before the hole was drilled.
function over(form, o) {
  const b = board(form, [pour("B", "Bottom")], o), pad = b.d.items.shift(); PP.apply(b.d, b.defs, {project: b.p});
  b.d.items.unshift(pad); return b;
}
for (const o of HOSTS) {
  const [top, removed] = ["top", "removed"].map(form => over(form, o)), hole = v => v.type === "pourClearance" && v.what === "Hole clearance";
  assert.deepEqual(tell(top), tell(removed), `copper over the hole of a ${hostName(o)}`);
  if (o.plated === false || o.w === .8) assert.equal(inCopper(top).filter(hole).length, 1, `the rule check finds the hole of a ${hostName(o)} in the copper`);
}
ok("stored copper over an unplated hole, or one that takes its whole land, is a finding");
{
  const deep = {id: "V", kind: "via", net: "B", layer: "Multi", fromLayer: "Inner 2", toLayer: "Bottom", x: 10.65, y: 10, diameter: .3, drill: .2};
  const holes = form => batch(board(form, [deep], {rules: (() => { const s = R.migrate(R.defaults()), h = s.list.find(r => r.type === "holeToHole"); h.enabled = true; h.gap = .25; return s; })()})).filter(v => v.type === "holeToHole").map(v => +v.actual.toFixed(3));
  assert.deepEqual(holes("removed"), [.15]); assert.deepEqual(holes("top"), [.15]);
  ok("hole to hole: a buried drill beside it");
}

// ---------------------------------------------------------------- connectivity
for (const o of HOSTS) for (const [text, items] of [["a track of its net", [track("A", "Bottom", [[10, 10], [17, 10]]), mate]], ["another net's track", [track("B", "Bottom", [[6, 10], [14, 10]])]], ["nothing", [mate]]]) {
  const [top, removed] = ["top", "removed"].map(form => board(form, items, o));
  assert.deepEqual(tell(top), tell(removed), `${text} and a ${hostName(o)}`);
  if (o.plated === false && o.net !== "") { assert.equal(joined(top).airwires, 0, `the land of an unplated hole asks for no route (${text})`); assert.ok(!batch(top).some(v => v.type === "unrouted")); }
  const live = board("top", items, o), first = WaffleConnectivity.inspect(live.d, live.defs, undefined, {project: live.p});
  assert.equal(first.airwires.length, joined(live).airwires, "the kept pass says the same");
}
ok("an unplated pad on one layer is an optional terminal, as one on Multi is");

// ---------------------------------------------------------------- routers
{
  // The interactive router keeps the hole clearance on the layers the hole goes through.
  const holes = (form, o) => { const b = board(form, [], {...o, rules: holeRules("track", .5)}), W = WaffleRouter.world(b.d, b.defs, {}); return Array.from({length: W.n}, (_, f) => [W.r[f], W.lo[f], W.hi[f], W.net[f]]).filter(f => f[0] === .4 && f[3] < 0).map(f => f.slice(1, 3)); };
  for (const o of [{}, {part: true}, {plated: false}]) { assert.deepEqual(holes("top", o), [[0, 127]]); assert.deepEqual(holes("top", o), holes("removed", o)); }
  // And goes round a plated hole of another net there.
  const b = board("top", []), route = WaffleRouter.route(b.d, b.defs, {net: "B", layer: "Bottom", from: [4, 10], to: [16, 10], project: b.p});
  const path = route.plan.add.flatMap(t => t.points.slice(1).map((q, i) => A.nearSegment([10, 10], t.points[i], q) - t.width / 2));
  assert.ok(route.ok && Math.min(...path) > .4 + .19, "the track keeps its gap from the hole's wall");
  for (const part of [false, true]) for (const form of ["top", "removed"]) { const b = board(form, [track("A", "Bottom", [[10, 10], [17, 10]]), mate], {part}), t = WaffleTopology.analyze(b.d, b.defs, "A"); assert.deepEqual([t.shape, t.loads.length], ["chain", 1]); }
  // The topology joins a drilled pad on every layer, also one that names a layer that is no copper.
  for (const part of [false, true]) for (const plated of [true, false]) for (const layer of ["Mechanical", "Top mask"]) {
    const b = board("top", [track("A", "Bottom", [[10, 10], [17, 10]]), mate], {part, plated, layer}), [net] = H.mcp(H.reopen(b.p), "topology", {nets: ["A"]}).result.nets;
    assert.deepEqual([net.shape, net.loads.length, net.unconnected], ["chain", 1, []], `a ${part ? "part's" : "free"} drilled pad on ${layer}`);
  }
  ok("the interactive router and the net's topology see the hole on every layer");
}
{
  // Another net's track on Bottom past the hole, by each tool that lays tracks: it keeps the rule's gap from the hole's
  // wall, round or slotted, and the barrel of a plated pad with no land there is copper of its net, not of that one.
  const pin = (net, id, layer, x, y, more) => ({id, kind: "pad", net, number: "1", layer, x, y, w: 1, h: 1, drill: 0, angle: 0, shape: "rect", ...more});
  const toWall = ({d, defs}, items) => {
    const pad = d.items[0], part = pad.kind === "part" ? pad : null, p = part ? defs.get("hole").footprint.pads[0] : pad, axis = WafflePCBAppearance.padDrillCore(p, part), [a, z] = [axis[0], axis.at(-1)];
    const gap = (q, r, width) => WaffleGeometry.segmentDistance(q, r, a, z) - (p.drill + width) / 2;
    return Math.min(...items.flatMap(t => t.kind === "via" ? [gap([t.x, t.y], [t.x, t.y], t.diameter)] : t.points.slice(1).map((q, i) => gap(t.points[i], q, t.width))));
  };
  const LONG = {w: 5, slotLength: 4}, holes = [false, true].flatMap(part => [{}, LONG, {...LONG, slotAngle: 35}].flatMap(o => [{part, ...o}, {part, plated: false, ...o}]));
  for (const o of holes) for (const form of ["top", "removed"]) {
    const name = `the hole of a ${hostName(o)}${o.slotAngle ? ", turned" : ""} (${form})`, dx = o.slotLength ? 1.2 : 0;
    const b = board(form, [pin("B", "S1", "Bottom", 10 + dx, 4), pin("B", "S2", "Bottom", 10 + dx, 16)], o);
    const auto = WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p}).add;
    assert.ok(auto.length && toWall(b, auto) > .2 - 1e-3, `the autorouter and ${name}: ${toWall(b, auto)}`);
    const by = WaffleRouter.route(b.d, b.defs, {net: "B", layer: "Bottom", from: [10 + dx, 4], to: [10 + dx, 16], project: b.p});
    assert.ok(by.ok && toWall(b, by.plan.add) > .2 - 1e-3, `the interactive router and ${name}: ${toWall(b, by.plan.add)}`);
    // Tuned tracks: what they may cross, along the hole's axis.
    const clear = (net, x, y) => WaffleLength.clearanceFor(b.d, b.defs, {net, layer: "Bottom", clearance: .2, gap: 0})(x - .01, y, x + .01, y, .1);
    const [a, z] = (axis => [axis[0], axis.at(-1)])(WafflePCBAppearance.padDrillCore(o.part ? b.defs.get("hole").footprint.pads[0] : b.d.items[0], o.part ? b.d.items[0] : null));
    for (const [x, y] of [a, z]) assert.ok(!clear("B", x, y) && !clear("B", x, y + .55) && clear("B", x, y + 2.5), `length tuning and ${name}`);
  }
  // The pad's own net is routed from its land. A track that ends at the barrel where there is no land is joined to it.
  for (const o of [{}, LONG]) for (const form of ["top", "removed"]) {
    const b = board(form, [track("A", "Bottom", [[10, 10], [10, 6]]), pin("A", "S1", "Bottom", 17, 10)], o); assert.equal(joined(b).airwires, 1);
    WaffleAutorouter.apply(b.d, WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p})); assert.equal(joined(b).airwires, 0, "the other connection is routed"); assert.deepEqual(said(batch(b)), []);
  }
  // A part's eight pads on Bottom are fanned out beside the hole: the barrel does not block the pad of its own net, and
  // the vias and tracks of the others keep their gap from the hole's wall.
  const fan = (planner, form, at, o) => {
    const b = board(form, [{id: "U1", kind: "part", def: "so", ref: "U1", value: "", x: at[0], y: at[1], angle: 0, layer: "Bottom", pinNets: Object.fromEntries(Array.from({length: 8}, (_, k) => [k + 1, "F" + k]))},
      ...Array.from({length: 8}, (_, k) => pin("F" + k, "G" + k, "Bottom", 2 + k * 2, 19, {w: .6, h: .6}))], o);
    b.p.library.push({id: "so", name: "SO", prefix: "U", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: Array.from({length: 8}, (_, k) => ({number: String(k + 1), x: k < 4 ? -2.6 : 2.6, y: (k % 4) * .8 - 1.2, w: 1.2, h: .4, shape: "rect", layer: "Top", drill: 0, angle: 0}))}});
    b.defs.set("so", b.p.library.at(-1)); return {b, add: WaffleFanout[planner](b.d, b.defs, {project: b.p, components: ["U1"]}).add};
  };
  for (const planner of ["plan", "planV2"]) for (const form of ["top", "removed"]) for (const part of [false, true]) {
    const own = fan(planner, form, [12, 9.6], {part, net: "F2", w: 1.2, h: 1.2}), nets = own.add.filter(i => i.kind === "via").map(i => i.net).sort();
    assert.deepEqual(nets, Array.from({length: 8}, (_, k) => "F" + k), `${planner}: every pad has its via beside a hole of its net (${form})`);
    const {b, add} = fan(planner, form, [12, 9.6], {part, plated: false, ...LONG, h: 1.2});
    assert.ok(add.length && toWall(b, add) > .2 - 1e-3, `${planner} and the hole of a ${hostName({part, plated: false, ...LONG})} (${form}): ${toWall(b, add)}`);
  }
  // Drill to drill, at a slot's end: a via has to go between the end and the pin beside it.
  for (const form of ["top", "multi"]) for (const plated of [true, false]) {
    const rules = R.migrate(R.defaults()), h = rules.list.find(r => r.type === "holeToHole"); h.enabled = true; h.gap = .9;
    const b = board(form, [pin("B", "S1", "Top", 13.6, 10), pin("B", "S2", "Bottom", 13.6, 10)], {...LONG, plated, rules});
    const vias = WaffleAutorouter.routeBoard(b.d, b.defs, {project: b.p}).add.filter(i => i.kind === "via");
    assert.ok(vias.length); for (const v of vias) assert.ok(toWall(b, [{...v, diameter: v.drill}]) > .9 - 1e-3, `the drills of a via and a slot (${form}): ${toWall(b, [{...v, diameter: v.drill}])}`);
  }
  ok("autorouter, fanout, interactive router and length tuning keep their gap from its wall, also from a slot's");
}

// ---------------------------------------------------------------- stored copper from before
// What an earlier build does: to it the hole was on the land's layer alone (holes: false), and had no gap but its own.
function earlier(f, holes = false) {
  const now = globalThis.WaffleLayers;
  if (!holes) globalThis.WaffleLayers = {...now, holeSpan: () => null, holeOn: () => false};
  globalThis.WaffleRules = {...R, kit: {...R.kit, wallGap: r => R.kit.clearanceGap(r, "poly", "hole")}};
  try { return f(); } finally { globalThis.WaffleLayers = now; globalThis.WaffleRules = R; }
}
// The board as that build poured and signed it.
const before = b => { earlier(() => PP.apply(b.d, b.defs, {project: b.p, reuse: false})); return H.reopen(b.p); };
const stale = p => { const d = H.boardOf(p); return PP.inspectCopper(d, H.defsOf(p), {project: p}).stale; };
// The copper of a board as that of a file.
const ofFile = b => {
  const d = b.d.pcbDrawing; for (const i of b.d.items) delete i.copperBasis;
  for (const g of d.pours) g.source = "altium"; delete d.pourSignatures; delete d.pourSignatureVersion; d.sourceFill = true; WafflePCBPours.storeSignature(b.d, b.defs, b.p);
};
const films = p => { const out = outputs(p); return {again: out.warnings.some(w => /out of date/.test(w)), copper: out.files.filter(f => /Copper,L/.test(f.content)).map(f => f.content.replace(/%TF\.(?:CreationDate|ProjectId).*/g, ""))}; };
// A rule set whose first clearance rule is a query: what a pour's signature holds then are the gaps it gives, row by row.
function queryRules(source, gap) {
  const rules = R.migrate(R.defaults()), own = rules.list.find(r => r.type === "clearance");
  rules.list.unshift({...structuredClone(own), id: "query", name: "Query", priority: 1, gap, scope: {languageVersion: 1, source}});
  rules.list.slice(1).forEach((r, k) => { if (r.type === "clearance") r.priority = k + 2; });
  return rules;
}
{
  for (const o of HOSTS) {
    const old = before(board("top", [pour("B", "Bottom")], o));
    assert.equal(edge({d: H.boardOf(old)}) > 5, true, "it filled across the hole");
    assert.deepEqual(stale(old), ["POUR"], `copper over the hole of a ${hostName(o)} needs a fill`);
    assert.ok(films(old).again, "the films fill it on their copy, and say so");
    const filled = H.mcp(old, "pour", {action: "repour_stale"}).project;
    assert.deepEqual(stale(filled), [], "once"); if (!o.slotLength) near(edge({d: H.boardOf(filled)}), .6, "and is right then");
    assert.deepEqual(stale(H.reopen(filled)), [], "also when it is opened again"); assert.ok(!films(H.reopen(filled)).again, "and in the films");
  }
  const via = {id: "V", kind: "via", net: "A", layer: "Multi", x: 7, y: 7, diameter: .6, drill: .3}, blind = {...via, id: "W", x: 13, y: 7, fromLayer: "Top", toLayer: "Inner 1"}, back = {...via, id: "X", x: 7, y: 13, drill: .2, backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .2}};
  const plain = [via, blind, back, {id: "SMD", kind: "pad", net: "B", layer: "Bottom", number: "2", x: 13, y: 13, w: 1, h: 1, drill: 0, angle: 0, shape: "rect"}];
  for (const o of HOSTS) for (const form of ["multi", "removed"]) for (const layer of ["Top", "Inner 1", "Bottom"]) {
    // (Which copper an earlier build gave a wall without a land is not known: it needs a fill, once.)
    const bare = o.plated !== false && (form === "removed" && layer !== "Top" || o.w === .8), b = board(form, [pour("B", layer), ...plain], o), old = before(b), is = d => json([copper({d}), ...bare ? [] : [d.items.find(i => i.id === "POUR").copperBasis.inputs]]), was = is(H.boardOf(old));
    assert.deepEqual(stale(old), bare ? ["POUR"] : [], `a board without such a pad keeps its copper (${form}, ${layer})`);
    const q = H.boardOf(old); PP.apply(q, H.defsOf(old), {project: old, reuse: false});
    assert.ok(is(q) === was, "and is poured and signed as it was");
  }
  // Copper beside the bare wall of a plated pad needs a fill, once, also where the pad's gap is less than the hole's (but for
  // that of a build that signed the hole as this one does: holes). Copper of a file
  // does not, nor does any round an unplated hole: that is poured and signed as it was.
  for (const part of [false, true]) for (const plated of [true, false]) for (const holes of [false, true]) for (const [th, source, altium = true] of [[.4, null], [.4, true], [.1, null], [.4, null, false]]) {
    const rules = holeRules("poly", .2); rules.list.find(r => r.type === "clearance").objects[R.kit.clearKey("poly", "th")] = th;
    const b = board("removed", [pour("B", "Bottom"), {...pour("B", "Top"), id: "OWN"}], {part, plated, rules, altium});
    earlier(() => { PP.apply(b.d, b.defs, {project: b.p, reuse: false}); if (source) ofFile(b); }, holes); near(edge(b), .6, "the hole's gap");
    const old = H.reopen(b.p); assert.deepEqual(stale(old), !source && plated && (!holes || th > .2) ? ["POUR"] : [], `Poly-TH Pad ${th}, ${source}, ${altium}, ${plated}, ${holes}`);
    if (!plated) { const q = H.boardOf(old), is = () => json([copper({d: q}), q.items.find(i => i.id === "POUR").copperBasis.inputs]), was = is(); PP.apply(q, H.defsOf(old), {project: old, reuse: false}); assert.ok(is() === was); }
    if (!source) { const now = H.mcp(old, "pour", {action: "repour_stale"}).project; assert.deepEqual(stale(H.reopen(now)), []); }
  }
  // A pour out of the pad's reach does not read it.
  assert.deepEqual(stale(before(board("top", [pour("B", "Bottom", {points: rect(1, 1, 4, 4)})]))), []);
  // Nor one near the part but not the pad.
  const wide = board("top", [pour("B", "Bottom", {points: rect(1, 1, 4, 4)})], {part: true}); wide.p.library.at(-1).footprint.pads.push({number: "2", x: -9, y: 0, w: 1, h: 1, drill: 0, angle: 0, shape: "rect", layer: "Top"});
  assert.deepEqual(stale(before(wide)), []);
  // The land's own layer: that copper is as it was, also under a rule that is a query. Where such a rule gives the hole
  // itself another gap there, by its layer or by its net, and no land covers that, the copper is another: it needs a
  // fill, once.
  const all = "object where net.name = 'A'", bottom = "pad on layer 'Bottom'";
  for (const o of HOSTS) for (const [rules, changed] of [[null, false], [queryRules(all, .45), o.w === .8], ...(o.w === .8 ? [[queryRules(bottom, .45), true]] : [])]) {
    const b = board("top", [pour("B", "Top")], {...o, rules}), old = before(b), q = H.boardOf(old), was = json(copper({d: q}));
    assert.deepEqual(stale(old), changed || o.w === .8 && o.plated !== false ? ["POUR"] : [], `a pour on the land's layer and a ${hostName(o)}`);
    PP.apply(q, H.defsOf(old), {project: old, reuse: false}); assert.equal(json(copper({d: q})) !== was, changed); assert.deepEqual(stale(H.reopen(old)), []);
  }
  // Under a query the word holds the gap of the hole: what gives it another one, here the pad's comment, needs a fill.
  for (const part of [false, true]) {
    const old = before(board("top", [pour("B", "Bottom")], {part, rules: queryRules(all, .3)})); assert.deepEqual(stale(old), ["POUR"]);
    const now = H.mcp(old, "pour", {action: "repour_stale"}).project; assert.deepEqual(stale(now), []); near(edge({d: H.boardOf(now)}), .7, "the hole is of the pad's net");
  }
  const named = board("top", [pour("B", "Bottom")], {rules: queryRules('pad where comment = "HOT"', .5)}); PP.apply(named.d, named.defs, {project: named.p}); near(edge(named), .6, "the default gap");
  assert.deepEqual(stale(H.reopen(named.p)), []); named.d.items[0].comment = "HOT"; const hot = H.reopen(named.p); assert.deepEqual(stale(hot), ["POUR"]);
  near(edge({d: H.boardOf(H.mcp(hot, "pour", {action: "repour_stale"}).project)}), .9, "the rule's gap");
  // Copper saved with signatures of version 4: poured here, and brought with the board.
  for (const rules of [null, queryRules(bottom, .45)]) for (const source of [undefined, "altium"]) {
    const {p, d, defs} = board("top", [pour("B", "Bottom"), {...pour("B", "Top"), id: "OWN"}], {rules});
    earlier(() => {
      PP.apply(d, defs, {project: p, reuse: false}); if (source) for (const g of d.pcbDrawing.pours) g.source = source;
      Object.assign(d.pcbDrawing, {pourSignatures: PP.polygonSignatures(d, defs, {project: p, signatureVersion: 4}), pourSignatureVersion: 4});
    });
    d.items = structuredClone(d.items).map(({copperBasis, ...i}) => i); // (as a file of then: nothing of this session is kept)
    assert.deepEqual(stale(p), source ? [] : ["POUR"]);
  }
  ok("only copper near such a pad needs a fill, and once");
}
{
  // Copper that came with the board, poured by the program that made it: it kept clear of the hole, so it is as good as
  // it was. An import is adopted by the build that reads it, and every build signs it alike.
  const imported = b => {
    PP.apply(b.d, b.defs, {project: b.p, reuse: false}); ofFile(b); return b;
  };
  const again = b => { const p = structuredClone(b.p); WaffleSignals.attach(p); return {p, d: H.boardOf(p), defs: H.defsOf(p)}; };
  const adopt = b => { PP.adopt(b.d, b.defs, {project: b.p}, false); return b; }, signed = b => b.d.pcbDrawing.pourSignatures;
  for (const o of HOSTS) for (const rules of [null, queryRules("object where net.name = 'A'", .45), queryRules("pad on layer 'Bottom'", .45)]) {
    const items = [pour("B", "Bottom"), {...pour("B", "Inner 1"), id: "IN"}, {...pour("B", "Top"), id: "OWN"}], now = imported(board("top", items, {...o, rules})), old = again(now);
    earlier(() => adopt(old)); adopt(now); assert.equal(Object.keys(signed(old)).length, 3); assert.deepEqual(signed(old), signed(now));
    const p = H.reopen(old.p), text = `imported copper beside the hole of a ${hostName(o)}`;
    assert.deepEqual(stale(p), [], text + " stays current"); assert.ok(!films(p).again); assert.deepEqual(films(p).copper, earlier(() => films(p)).copper, text + " is plotted as it was");
    const same = H.boardOf(H.mcp(p, "pour", {action: "repour_stale"}).project).pcbDrawing.pours; assert.ok(same.every(g => g.source === "altium"), "and is not filled again");
    const ours = H.mcp(p, "pour", {action: "repour"}).project; assert.ok(H.boardOf(ours).pcbDrawing.pours.every(g => g.source === undefined)); assert.deepEqual(stale(H.reopen(ours)), [], "a fill of it is current too");
  }
  ok("imported copper that was right stays current");
}

// ---------------------------------------------------------------- MCP
{
  const start = H.reopen(over("top", {plated: false}).p), findings = p => H.mcp(p, "drc", {}).result;
  const count = r => json(r).match(/Hole clearance/g)?.length || 0;
  assert.ok(count(findings(start)) > 0, "drc reports the hole in the copper");
  assert.equal(count(findings(H.mcp(start, "pour", {action: "repour"}).project)), 0, "and not after a fill");
  // The default autoroute, straight across the drill if it did not see it.
  const pin = (id, y) => ({id, kind: "pad", net: "B", number: "1", layer: "Bottom", x: 10, y, w: 1, h: 1, drill: 0, angle: 0, shape: "rect"});
  for (const part of [false, true]) {
    const {result, project} = H.mcp(H.reopen(board("top", [pin("S1", 5), pin("S2", 15)], {part}).p), "autoroute", {}), tracks = H.boardOf(project).items.filter(i => i.kind === "track" && i.layer === "Bottom");
    assert.equal(result.routed, 1); assert.ok(tracks.length);
    for (const t of tracks) t.points.slice(1).forEach((q, i) => assert.ok(A.nearSegment([10, 10], t.points[i], q) - .4 - t.width / 2 > .2 - 1e-3, "autoroute goes round the drill"));
  }
  ok("MCP: drc, pour and autoroute");
}
console.log(`pad-hole-span: ${n} checks passed`);
