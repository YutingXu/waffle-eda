"use strict";
// Every reader of a hole on a rigid-flex board gives the same answer for a through hole in the flexible part as for the
// same hole drawn between the layers that part has: the analyses, the return path tools and the rule check with a rule of
// every type. Readers whose holes cannot be drawn so (pads, which are always through) have a case each, as have the live
// rule check and the rule preview.
// Run: node tests/pcb/region-relations.cjs, or scripts/test-jsc.sh region-relations
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs"), H = require("./support/copper-truth/host.cjs");
for (const m of ["router", "diffpair", "topology", "via-fence", "pin-swap", "route-feel", "bus-route", "calculator-context", "return-path", "impedance-checks", "butter-query-service"]) require(appFile(m + ".js"));
const {copy, rect, via, pad, comp, track, pour, INNER, board, rules, check} = require("./support/region-board.cjs");
const W = WaffleLayers, R = WaffleRules, P = WafflePolygonPour;
let passed = 0;
const test = (name, run) => { run(); passed++; console.log("ok - " + name); };
const random = s => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const FLEX = [INNER, ["Top", "Inner 1"], ["Inner 2", "Bottom"], ["Inner 1", "Bottom"]];
const filled = b => { P.apply(b.d, b.defs, {project: b.p, reuse: false}); return b; };
// The first difference of two answers, but for times and the ids of the boards; numbers within a thousandth.
const LEFT_OUT = new Set(["ms", "context_ms", "elapsed", "stats", "phases", "document_id", "revision"]);
function differ(a, b, at = "") {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-3 * Math.max(1e-3, Math.abs(a), Math.abs(b)) ? null : `${at}: ${a}, ${b}`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b ? null : `${at}: ${JSON.stringify(a)}, ${JSON.stringify(b)}`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!LEFT_OUT.has(k)) { const d = differ(a[k] ?? null, b[k] ?? null, at + "/" + k); if (d) return d; }
  return null;
}

// ---------------------------------------------------------------- through, and between the layers of the region
// A net from the rigid part over a via in the flex, joined on its two layers, among ground. Beside the seam, Top copper of
// the net ends in the land of a through via of the flex, and a signal changes layers next to a ground via of the flex.
// (The pours end before the seam: the bore of a through hole keeps them off on every layer.)
function net(seed, flex, blind) {
  const r = random(seed), u = (a, b) => a + (b - a) * r(), more = blind ? {fromLayer: flex[0], toLayer: flex[1]} : {}, x = u(38, 44), y = u(8, 22);
  return filled(board([comp("J1", "PTH", 10, 15, {}, "N"), comp("J2", "PTH", 55, 15, {}, "N"), via("v1", x, y, more, "N"), via("v2", 50, u(8, 22), more, "N"), via("v3", x + .9, y, more, "GND"), via("r", 26, 15, {}, "N"),
    via("s", 30.2, 3, more, "N"), track("d", "Top", "N", [[10, 15], [10, 3], [30, 3]], .3), track("e", flex[1], "N", [[30.2, 3], [55, 3], [55, 15]], .3),
    via("q", 29.5, 26, {}, "S"), via("w", 30.4, 26, more, "GND"), track("f", "Top", "S", [[20, 26], [29.5, 26]], .3), track("i", "Bottom", "S", [[20, 26], [29.5, 26]], .3),
    track("a", "Inner 1", "N", [[10, 15], [26, 15]], .3), track("b", flex[0], "N", [[26, 15], [33, 15], [x, y]], .3), track("c", flex[1], "N", [[x, y], [50, 12], [55, 15]], .3),
    pour("g", "Top", "GND", rect(1, 1, 29, 29)), pour("h", flex[1], "GND", rect(31, 1, 59, 29)), pour("k", "Bottom", "GND", rect(1, 1, 29, 29))], {flex}));
}
// A signal that changes from Top to Bottom beside the seam, between two ground planes, with a ground via of the flex near it.
function change(blind, flex = ["Top", "Inner 1"], ground = via("w", 30.25, 15, blind ? {fromLayer: flex[0], toLayer: flex[1]} : {}, "GND")) {
  const b = board([via("q", 29.7, 15, {}, "S"), ground, track("f", "Top", "S", [[20, 15], [29.7, 15]], .3), track("i", "Bottom", "S", [[29.7, 15], [20, 15]], .3)], {flex, planes: {"Inner 1": "GND", "Inner 2": "GND"}});
  b.d.stackup.impedanceProfiles = [{id: "z", name: "z", type: "single", target: 50, tolerance: 90, layers: {Top: {enabled: true, reference: [null, "Inner 1"]}, Bottom: {enabled: true, reference: ["Inner 2", null]}}}];
  b.book = copy(rules(b)); b.book.list = [R.make("returnPath", "Return", {id: "return", layerChange: true, distance: 1}), R.make("width", "Width", {id: "width", min: .1, preferred: .3, max: 1, impedanceProfile: "z"})];
  return b;
}
const op = (name, args) => b => H.mcp(copy(b.p), name, args).result;
const READERS = {
  "power distribution": op("pdn_analyze", {setups: [{net: "N", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "J2", current: 1}]}]}),
  "signal integrity": op("si_analysis", {}),
  "current capacity": op("current_capacity_check", {currents: {N: 1}, max_rise: 10}),
  "via stubs": op("via_stubs", {}),
  "heat": op("thermal_map", {power: {J1: .5, J2: .5}, pitch: 1}),
  "manufacturing check": op("dfm_check", {}),
  "delay": b => copy(WaffleTiming.netTiming(b.d, b.defs, "N", {project: b.p})),
  "via calculator": b => WaffleCalculatorContext.context(b.p, b.d, b.defs, ["v1"], null, "Top").facts,
  "return vias": b => WaffleViaFence.returnPaths(b.d, b.defs, {net: "GND", project: b.p}),
  "order of a net": b => { const {g, sp, path, ...a} = WaffleTopology.analyze(b.d, b.defs, "N"); return copy(a); },
  "ends of a bus": b => WaffleBusRoute.endpoints(b.d, b.defs, "N").map(({via, ...e}) => e),
};
test("the analyses read a through hole in the flex as one between the layers of the flex", () => {
  FLEX.forEach((flex, k) => {
    const through = net(k + 1, flex, false), between = net(k + 1, flex, true);
    for (const [name, read] of Object.entries(READERS)) { const a = read(through); assert.ok(a, name); assert.equal(differ(a, read(between)), null, `${name} on ${flex.join(" and ")}`); }
  });
});
test("a through via has the resistance of the flex, whichever of the board's layers the flex is made of", () => {
  const drop = (flex, one) => READERS["power distribution"](board([comp("J1", "PTH", 40, 15, {}, "N"), comp("J2", "PTH", 50, 15, {}, "N"), via("v", 45, 15, {}, "N"), track("a", flex[0], "N", [[40, 15], [45, 15]], .3), track("b", flex[1], "N", [[45, 15], [50, 15]], .3)], {flex, one})).results[0].loads[0].drop_v;
  const outer = ["Top", "Bottom"], [near, far] = [drop(INNER), drop(outer)];
  assert.ok(near > 0); assert.equal(differ(near, far), null); assert.ok(drop(outer, true) > near * 1.02, "a rigid board is thicker");
});
test("so does the rule check, with a rule of every type", () => {
  const seen = new Set();
  for (let seed = 1; seed <= 8; seed++) {
    const flex = FLEX[seed % 4], found = [false, true].map(blind => {
      const r = random(seed * 77), u = (a, b) => a + (b - a) * r(), pick = a => a[Math.floor(r() * a.length)], more = blind ? {fromLayer: flex[0], toLayer: flex[1]} : {}, items = [];
      for (let i = 0; i < 9; i++) {
        const x = u(33, 57), y = u(3, 27), n = pick(["A", "B", "C"]);
        items.push(via("v" + i, x, y, {...more, ...(i % 3 ? null : {assyTestpoint: true, fabTestpoint: true})}, n), track("t" + i, pick(flex), n, [[x, y], [x + u(-4, 4), y + u(-4, 4)]], .15),
          track("o" + i, pick(["Top", ...INNER, "Bottom"]), pick(["A", "B", "C"]), [[u(3, 57), y + 1], [u(3, 57), y + u(-1, 1)]], .15));
      }
      items.push(comp("C1", "CHIP", 20, 9, {}, "A"), comp("C2", "CHIP", 40, 9, {}, "B"), pour("g", flex[0], "C"), pour("h", "Bottom", "A"));
      const b = filled(board(items, {flex})), book = copy(rules(b)), have = new Set(book.list.map(x => x.type));
      for (const type of R.checkedTypes) if (!have.has(type)) book.list.push(R.make(type, type, {id: "every-" + type}));
      // A through hole is no drill pair of the flex, and its wall keeps clear on the layers the flex lacks as well.
      return check(b, book).filter(v => v.type !== "layerPairs" && !(v.type === "clearance" && [v.id, v.otherId].some(id => /^v/.test(id)) && ![v.layer].flat().some(l => flex.includes(l)) && lacking(b, v, flex)))
        .map(v => { seen.add(v.type); return JSON.stringify([v.type, v.check, v.id, v.otherId, v.kind, Number.isFinite(v.actual) ? +v.actual.toFixed(4) : v.actual, v.at?.map(z => +z.toFixed(3))]); }).sort();
    });
    assert.deepEqual(found[0], found[1], "board " + seed);
  }
  for (const type of ["clearance", "short", "unrouted", "viaCount", "returnPath", "smtToPlane", "fabricationTestpointUsage"]) assert.ok(seen.has(type), type + " was found on some board");
});
test("a ground via of the flex joins only its planes there for a signal beside the seam", () => {
  const [through, between, both] = [change(false), change(true), change(false, ["Inner 1", "Inner 2"])], said = b => check(b, b.book).map(v => [v.type, v.what, v.id, v.at, v.detail]);
  assert.deepEqual(said(through), said(between));
  assert.deepEqual([...new Set(said(through).map(v => v[1]))], ["Reference change", "Return path"]);
  assert.deepEqual(said(both), [], "where the flex has both planes, that via is enough");
  assert.deepEqual([through, between, both].map(b => READERS["signal integrity"](b).summary.return_path_issues), [1, 1, 0]);
  // The same while the signal is being routed.
  const live = b => { b.d.items = b.d.items.filter(i => i.net !== "S"); const p = [29.7, 15];
    return WaffleReturnPath.evaluateLive(b.d, b.defs, {net: "S", preview: {preview: [{points: [[20, 15], p], width: .3, layer: "Top"}, {points: [p, [20, 15]], width: .3, layer: "Bottom", head: true}], vias: [{x: p[0], y: p[1], diameter: .6, drill: .3}], layer: "Bottom"}}, {revision: 1}); };
  assert.deepEqual([through, between, both].map(b => live(b).vias.map(v => v.kind)), [["missing-via"], ["missing-via"], ["via"]]);
  // A ground pad, and the pin of a part, are return paths as the via is. (A change of reference plane is judged by vias alone.)
  for (const ground of [pad("w", 30.25, 15, {w: .6, h: .6, drill: .3}, "GND"), comp("w", "PTH", 30.25, 15, {}, "GND")]) {
    const [one, two] = [["Top", "Inner 1"], INNER].map(flex => change(false, flex, ground));
    assert.deepEqual([one, two].map(b => said(b).filter(v => v[1] === "Return path").length), [1, 0], ground.kind);
    assert.deepEqual([one, two].map(b => READERS["signal integrity"](b).summary.return_path_issues), [1, 0], ground.kind);
    assert.deepEqual([one, two].map(b => live(b).vias.map(v => v.kind)), [["missing-via"], ["via"]], ground.kind);
  }
});
// Whether the other copper of a finding at a via is on a layer the flex lacks.
function lacking(b, v, flex) { const o = b.d.items.find(i => i.id === (/^v/.test(v.id) ? v.otherId : v.id)); return !!o?.layer && o.layer !== "Multi" && !flex.includes(o.layer); }

// ---------------------------------------------------------------- pads, and tools that ask at one place
// Part J beside the seam, with Top copper of its net that ends in the land its pin 1 would have on Top.
const beside = (one, more = [], extra = {}) => board([comp("J", "TWO", 30.4, 15, {pinNets: {1: "N", 2: "M"}, ...extra}), comp("A", "PTH", 20, 15, {}, "N"), track("t", "Top", "N", [[20, 15], [30, 15]]), ...more], {one});
test("Top copper that ends where a pin has no land is not joined to it: net order, ends of a bus", () => {
  for (const one of [true, false]) {
    const b = beside(one);
    assert.deepEqual(WaffleTopology.analyze(b.d, b.defs, "N", {source: "A"}).unconnected || [], one ? [] : ["J.1"]);
    const ends = WaffleBusRoute.endpoints(b.d, b.defs, "N");
    assert.deepEqual(ends.filter(e => e.kind === "track").map(e => e.at), one ? [] : [[30, 15]]);
    assert.deepEqual(ends.find(e => e.ref === "J").here, one ? undefined : INNER);
  }
});
test("and stays on its net when the pins are swapped, also behind a via", () => {
  for (const one of [true, false]) {
    const b = beside(one, [track("i", "Inner 1", "N", [[30.4, 15], [30.3, 25]]), via("v", 30.3, 25, {}, "N"), track("u", "Top", "N", [[22, 25], [30.1, 25]])]);
    b.d.items = b.d.items.filter(i => i.id !== "A");
    WafflePinSwap.applyBoard(b.d, b.defs, {kind: "pin", partId: "J", ref: "J", pairs: [["1", "2"]], label: ""});
    assert.deepEqual(["t", "i", "u"].map(id => b.d.items.find(i => i.id === id).net), one ? ["M", "M", "M"] : ["N", "M", "N"]);
  }
});
test("a routed head is drawn to a pin and a via on the layers they have lands on", () => {
  const was = {host: globalThis.WaffleNavHost, edit: globalThis.WafflePCBEdit, document: globalThis.document}; let layer = "Top";
  const b = board([pad("p", 45.1, 15.1, {}, "N"), via("v", 45.1, 20.1, {}, "N"), pad("r", 15.1, 15.1, {}, "N")]); b.d.grid = .25;
  try {
    globalThis.WafflePCBEdit = {snapPrefs: {grid: true, objects: true, radius: 8, pads: true, vias: true, tracks: true}, objectSnap: () => null};
    globalThis.document ||= {documentElement: {getAttribute: () => null}, getElementById: () => null};
    globalThis.WaffleNavHost = {doc: () => b.d, defs: () => b.defs, revision: () => 1, units: () => "mm", liveRoute: () => ({net: "N", preview: {layer}}), view: () => ({scale: () => 10, query: d => d.items})};
    const at = (l, p) => { layer = l; WaffleRouteFeel.frame(null, false); return WaffleRouteFeel.snap(p); };
    assert.deepEqual(at("Top", [15.2, 15.2]), [15.1, 15.1]);
    for (const q of [[45.1, 15.1], [45.1, 20.1]]) { assert.deepEqual(at("Inner 1", [q[0] + .1, q[1] + .1]), q); assert.notDeepEqual(at("Top", [q[0] + .1, q[1] + .1]), q); }
  } finally { globalThis.WaffleNavHost = was.host; globalThis.WafflePCBEdit = was.edit; globalThis.document = was.document; }
});
test("a pair that starts on a layer its part of the board lacks is told so", () => {
  const b = board([pad("p", 45, 15, {}, "D_P"), pad("n", 45, 17, {}, "D_N")]), begin = layer => WaffleDiffPair.begin(b.d, b.defs, {start: [45, 15], layer, width: .2, gap: .2, rules: {clearance: .2}, pair: {name: "D", positive: "D_P", negative: "D_N"}});
  assert.throws(() => begin("Top"), /Layer Top does not exist in board region Region 1/); begin("Inner 1");
});
test("current through a pad is that of the first layer it has copper on", () => {
  const layers = one => H.mcp(board([comp("J", "PTH", 45, 15, {}, "N"), comp("K", "PTH", 45, 20, {layer: "Bottom"}, "N")], {one}).p, "current_capacity_check", {currents: {N: 1}, max_rise: 10}).result.rows.map(r => r.layer);
  assert.deepEqual(layers(true), ["Top", "Bottom"]); assert.deepEqual(layers(false), INNER);
});
test("the preview of a mask rule names the holes that a mask or a coverlay is over", () => {
  for (const bare of [false, true]) {
    const b = board([via("r", 10, 15), via("f", 45, 15), pad("p", 45, 20), pad("q", 10, 20)]);
    R.store(b.d, b.p, rules(b)); const rule = rules(b).list.find(r => r.type === "solderMask");
    if (bare) { const flex = b.d.stackup.substacks[0]; flex.layers = flex.layers.filter(l => l.type !== "Coverlay"); WaffleStackup.touch(b.d); }
    const said = WaffleQueryService.applicability(rule.id, {project: b.p, enabled: true});
    assert.deepEqual(said.winners.rows.map(r => r.id).sort(), bare ? ["q", "r"] : ["f", "p", "q", "r"]);
  }
});
test("copper that is kept while a check runs is read again when the regions change", () => {
  const table = R.kit.featureTable(), one = board([via("v", 45, 15)], {one: true}), two = board([via("v", 45, 15)]), row = one.d.items[0], layers = ["Top", ...INNER, "Bottom"];
  const lands = b => { table.layers({layers}); return table.of(b.d, b.defs, row, b.p).copper; };
  assert.deepEqual([one, two, one].map(b => lands(b).map(f => String(f.span)).sort()), [["0,127"], ["0,0", "1,1", "127,127", "2,2"], ["0,127"]], "one land through, or two and the wall on the other layers");
});

console.log(`region-relations: ${passed} checks passed`);
