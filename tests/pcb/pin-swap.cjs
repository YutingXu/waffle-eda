"use strict";
// Pin and gate swapping: library equivalence, board swaps (with connected copper),
// back-annotation through the reverse ECO, and the net/pin optimiser.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
globalThis.CFB = require(appFile("shared/encoding-crypto/vendor/cfb.min.js"));
for (const m of ["model", "connectivity", "parts", "placement", "library-panel", "footprint-wizard", "starter-library", "sch-objects", "wire-edit", "altium-rules", "rules", "pcb-edit", "rooms", "hierarchy", "multichannel", "component-match", "channels", "eco", "sch-author", "pin-swap", "altium-records", "sch-import", "sch-appearance", "altium-rule-conversion", "altium-export"]) require(appFile(m + ".js"));
const A = Waffle, E = WaffleECO, W = WaffleSchAuthor, PS = WafflePinSwap;
const cases = [];
const test = (name, run) => cases.push({name, run});
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

// A project: U1 dual op amp (gates A and B), J1 a 1x4 header whose pins share Swap group "IO",
// J2 and J3 plain headers. Nets: U1A.1 → J2.1 (NA), U1B.7 → J2.2 (NB), J1.1..4 → J3.1..4 by wires.
function project() {
  const p = A.project("Swap", WaffleParts.catalogue), [sch, pcb] = p.documents;
  WaffleStarterLibrary.addTo(p);
  const io = A.clone(p.library.find(d => d.id === "starter-hdr-1x4"));
  io.id = "test-io4"; io.name = "Swappable IO"; for (const pin of io.symbol.pins) pin.swapGroup = "IO";
  p.library.push(io);
  pcb.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  W.placePart(p, {def: "starter-opamp-dual", x: 0, y: 0, designator: "U1A"});
  W.placePart(p, {def: "starter-opamp-dual", x: 0, y: 30.48, designator: "U1B"});
  W.placePart(p, {def: "starter-hdr-1x4", x: 50.8, y: 0, designator: "J2"});
  W.placePart(p, {def: "test-io4", x: 0, y: 76.2, designator: "J1"});
  W.placePart(p, {def: "starter-hdr-1x4", x: 50.8, y: 76.2, designator: "J3"});
  W.addNetLabel(p, {text: "NA", at: {designator: "U1A", pin: "1"}}); W.addNetLabel(p, {text: "NA", at: {designator: "J2", pin: "1"}});
  W.addNetLabel(p, {text: "NB", at: {designator: "U1B", pin: "7"}}); W.addNetLabel(p, {text: "NB", at: {designator: "J2", pin: "2"}});
  for (const n of ["1", "2", "3", "4"]) W.addWire(p, {from: {designator: "J1", pin: n}, to: {designator: "J3", pin: n}});
  E.update(p, {direction: "pcb", board: pcb.id});
  return {p, sch, pcb, part: ref => pcb.items.find(i => i.kind === "part" && i.ref === ref)};
}
const schNet = (p, ref, unit, pin) => {
  const sch = p.documents.find(d => d.kind === "schematic"), item = sch.items.find(i => i.kind === "part" && i.ref === ref && (unit == null || (i.unit || 1) === unit));
  return A.connectivity(sch, defsOf(p)).byPin.get(item.id + "/" + pin);
};
const schPart = (p, ref, unit) => p.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && i.ref === ref && (i.unit || 1) === unit);

test("library equivalence: swap groups and equivalent gates", () => {
  const {p} = project(), defs = defsOf(p);
  assert.deepEqual(PS.peers(defs.get("test-io4"), "1").sort(), ["2", "3", "4"]);
  assert.deepEqual(PS.peers(defs.get("starter-hdr-1x4"), "1"), []);
  const op = defs.get("starter-opamp-dual"), I = PS.info(op);
  assert.deepEqual(I.gateGroups, [[1, 2]]);
  assert.deepEqual(PS.gatePairs(op, 1, 2).sort(), [["1", "7"], ["2", "6"], ["3", "5"]]);
  assert.equal(PS.gateOf(op, "8"), 0, "power pins are shared");
  assert.deepEqual(PS.gatePairs({...op, symbol: {...op.symbol, gateSwap: false}}, 1, 2), []);
});

test("pin swap on the board back-annotates the schematic (wires re-routed)", () => {
  const {p, pcb, part} = project(), defs = defsOf(p), J1 = part("J1");
  const n1 = J1.pinNets["1"], n2 = J1.pinNets["2"];
  assert.ok(n1 && n2 && n1 !== n2);
  assert.throws(() => PS.planPin(pcb, defs, part("J3").id, "1", "2"), /not swap-equivalent/);
  const plan = PS.planPin(pcb, defs, J1.id, "1", "2");
  const r = PS.applyPlans(p, pcb, defs, [plan]);
  // The pads swapped connections: J1.1 is now on J3.2's net and J1.2 on J3.1's (automatic
  // net names follow the schematic, which names a net after its first pin).
  const J3 = part("J3");
  assert.equal(J1.pinNets["1"], J3.pinNets["2"]); assert.equal(J1.pinNets["2"], J3.pinNets["1"]);
  assert.notEqual(J1.pinNets["1"], J1.pinNets["2"]);
  assert.equal(r.back.applied, 1, JSON.stringify(r.back));
  assert.equal(schNet(p, "J1", null, "1"), schNet(p, "J3", null, "2"), "J1.1 now wired to J3.2");
  assert.equal(schNet(p, "J1", null, "2"), schNet(p, "J3", null, "1"));
  // Schematic and board agree again: neither direction has net changes left.
  assert.equal(E.plan(p, {direction: "sch", board: pcb.id}).changes.filter(c => c.action === "pinSwap").length, 0);
  assert.equal(E.plan(p, {direction: "pcb", board: pcb.id}).changes.filter(c => c.action === "padNet").length, 0);
  A.validate(p);
});

test("gate swap U1A ↔ U1B swaps the board nets and the schematic units", () => {
  const {p, pcb, part} = project(), defs = defsOf(p), U1 = part("U1");
  assert.equal(U1.pinNets["1"], "NA"); assert.equal(U1.pinNets["7"], "NB");
  const plan = PS.planGate(pcb, defs, U1.id, 1, 2);
  const a = schPart(p, "U1", 1), b = schPart(p, "U1", 2);
  const r = PS.applyPlans(p, pcb, defs, [plan]);
  assert.equal(U1.pinNets["1"], "NB"); assert.equal(U1.pinNets["7"], "NA");
  assert.equal(r.back.applied, 1, JSON.stringify(r.back));
  assert.equal(a.unit, 2); assert.equal(b.unit, 1, "the gate drawn on the NA label is now gate B");
  assert.equal(schNet(p, "U1", 2, "7"), "NA"); assert.equal(schNet(p, "U1", 1, "1"), "NB");
  assert.equal(E.plan(p, {direction: "pcb", board: pcb.id}).changes.filter(c => c.action === "padNet").length, 0);
});

test("connected copper: a dead-end stub follows its pad, a routed connection is unrouted", () => {
  const {p, pcb, part} = project(), defs = defsOf(p), J1 = part("J1"), J3 = part("J3");
  J1.x = 10; J1.y = 30; J3.x = 40; J3.y = 30;
  const pin = (prt, n) => A.pins(prt, defs.get(prt.def), "pcb").find(q => q.number === n).at;
  const a = pin(J1, "1"), b = pin(J3, "1"), c = pin(J1, "2");
  pcb.items.push({id: "routed", kind: "track", points: [a, [a[0], a[1] + 3], [b[0], a[1] + 3], b], width: .25, layer: "Top", net: J1.pinNets["1"]});
  pcb.items.push({id: "stub", kind: "track", points: [c, [c[0] - 2, c[1]]], width: .25, layer: "Top", net: J1.pinNets["2"]});
  const n1 = J1.pinNets["1"];
  const r = PS.applyPlans(p, pcb, defs, [PS.planPin(pcb, defs, J1.id, "1", "2")], {backAnnotate: false});
  assert.equal(r.unrouted, 1); assert.equal(r.renetted, 1);
  assert.ok(!pcb.items.some(i => i.id === "routed"));
  assert.equal(pcb.items.find(i => i.id === "stub").net, n1);
});

function swapBoard(layer, drill = 0) {
  const def = {
    id: "swappable", name: "Swappable",
    symbol: {pins: ["1", "2"].map((number, k) => ({number, x: 0, y: k * 2, swapGroup: "IO"}))},
    footprint: {pads: ["1", "2"].map((number, k) => ({number, x: 0, y: k * 2, w: 1, h: 1, drill}))}
  };
  const part = {kind: "part", id: "source", def: def.id, ref: "U1", x: 5, y: 10, layer, pinNets: {"1": "N", "2": "M"}};
  const board = {kind: "pcb", items: [part]}, defs = new Map([[def.id, def]]);
  const swap = () => PS.applyBoard(board, defs, PS.planPin(board, defs, part.id, "1", "2"));
  return {board, part, swap};
}
const track = (id, layer, ...points) => ({kind: "track", id, layer, points, width: .25, net: "N"});
const freePad = (id, layer, x, y) => ({kind: "pad", id, layer, x, y, w: 1, h: 1, net: "N"});
const via = (id, span) => ({kind: "via", id, x: 10, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "N", ...span});

for (const [side, opposite] of [["Top", "Bottom"], ["Bottom", "Top"]]) {
  test(`only ${side} copper attaches to a ${side} SMD pin and the pads it reaches`, () => {
    const {board, part, swap} = swapBoard(side);
    const stub = track("stub", side, [5, 10], [10, 10]);
    const joined = track("joined", side, [10, 10], [15, 10], [20, 10]);
    const crossing = track("crossing", opposite, [10, 9], [10, 10], [10, 11]);
    const underPin = track("under-pin", opposite, [5, 10], [4, 10]);
    const wrongFreePad = freePad("free-peer", opposite, 15, 10);
    const wrongPartPad = {...part, id: "opposite", ref: "U2", layer: opposite, x: 20, pinNets: {"1": "N"}};
    board.items.push(stub, joined, crossing, underPin, wrongFreePad, wrongPartPad);
    const before = A.clone(board.items);
    assert.deepEqual(swap(), {unrouted: 0, renetted: 2});
    before[0].pinNets = {"1": "M", "2": "N"};
    before[1].net = before[2].net = "M";
    assert.deepEqual(board.items, before);
  });
}

test("a plated footprint pad can seed Bottom copper, and a through via reaches a Top peer", () => {
  const {board, part, swap} = swapBoard("Top", .4);
  const entry = track("entry", "Bottom", [5, 10], [10, 10]);
  const upper = track("upper", "Top", [10, 10], [15, 10]);
  const peer = {...part, id: "peer", ref: "U2", x: 15, pinNets: {"1": "N"}};
  board.items.push(entry, via("through"), upper, peer);
  assert.deepEqual(swap(), {unrouted: 3, renetted: 0});
  assert.deepEqual(board.items, [part, peer]);
  assert.deepEqual(part.pinNets, {"1": "M", "2": "N"});
});

test("a blind via connects intervening layers and leaves copper beyond its span intact", () => {
  const {board, swap} = swapBoard("Top");
  const entry = track("entry", "Top", [5, 10], [10, 10]);
  const blind = via("blind", {fromLayer: "Inner 2", toLayer: "Top"});
  const inside = track("within-span", "Inner 1", [10, 10], [13, 10]);
  const outside = track("outside-span", "Bottom", [10, 10], [15, 10]);
  const separateVia = via("below-blind", {fromLayer: "Inner 3", toLayer: "Bottom"});
  const peer = freePad("bottom-peer", "Bottom", 15, 10);
  board.items.push(entry, blind, inside, outside, separateVia, peer);
  const before = A.clone(board.items);
  assert.deepEqual(swap(), {unrouted: 0, renetted: 3});
  before[0].pinNets = {"1": "M", "2": "N"};
  before[1].net = before[2].net = before[3].net = "M";
  assert.deepEqual(board.items, before);
});

test("optimiser: proposes the pin and gate swaps that untangle the ratsnest", () => {
  const {p, pcb, part} = project(), defs = defsOf(p);
  const J1 = part("J1"), J3 = part("J3"), U1 = part("U1"), J2 = part("J2");
  // J3 rotated half a turn: J1.1→J3.1 … crosses every airwire.
  J1.x = 10; J1.y = 20; J1.angle = 0; J3.x = 40; J3.y = 20; J3.angle = 180;
  U1.x = 10; U1.y = 5; U1.angle = 0; J2.x = 45; J2.y = 5; J2.angle = 180;
  const props = PS.optimise(pcb, defs);
  const pin = props.find(x => x.kind === "pin" && x.ref === "J1");
  assert.ok(pin, JSON.stringify(props.map(x => x.label)));
  assert.ok(pin.before.crossings > 0 && pin.after.crossings === 0, pin.before.crossings + " → " + pin.after.crossings);
  assert.ok(pin.after.length < pin.before.length);
  const before = pin.before.score;
  PS.applyPlans(p, pcb, defs, [pin]);
  const again = PS.optimise(pcb, defs).find(x => x.kind === "pin" && x.ref === "J1");
  assert.ok(!again, "nothing left to gain after applying");
  assert.ok(before > 0);
  // The schematic follows (all transpositions back-annotated).
  for (const n of ["1", "2", "3", "4"]) assert.equal(E.plan(p, {direction: "pcb", board: pcb.id}).changes.filter(c => c.action === "padNet").length, 0, n);
});

test("routed pads are left alone unless asked", () => {
  const {pcb, part, p} = project(), defs = defsOf(p), J1 = part("J1"), J3 = part("J3");
  J1.x = 10; J1.y = 20; J3.x = 40; J3.y = 20; J3.angle = 180;
  for (const pad of defs.get(J1.def).footprint.pads) { pad.layer = "Top"; pad.drill = 0; }
  const a = A.pins(J1, defs.get(J1.def), "pcb").find(q => q.number === "1").at;
  const nearby = {...track("nearby", "Bottom", a, [a[0] - 1, a[1]]), net: J1.pinNets["1"]};
  pcb.items.push(nearby);
  const separate = PS.optimise(pcb, defs).find(x => x.ref === "J1");
  assert.ok(separate && separate.pairs.some(pr => pr.includes("1")));
  nearby.layer = "Top";
  const free = PS.optimise(pcb, defs).find(x => x.ref === "J1");
  assert.ok(!free || free.pairs.every(pr => !pr.includes("1")));
  const all = PS.optimise(pcb, defs, {includeRouted: true}).find(x => x.ref === "J1");
  assert.ok(all && all.pairs.some(pr => pr.includes("1")));
});

test("a schematic pin swap that cannot be re-wired leaves the sheet exactly as it was", () => {
  // A labelled wire passing straight through J1.1 is not a wire end, so it stays on pin 1 while
  // the end wire moves to pin 2: the nets would change, the back-annotation refuses, and the
  // sheet, including the wire finish run before the check, is put back.
  const {p, sch, pcb, part} = project(), defs = defsOf(p), J1 = schPart(p, "J1", 1);
  const at = A.pins(J1, defs.get(J1.def), "schematic").find(q => String(q.number) === "1").at;
  sch.items.push({id: "through", kind: "wire", points: [[at[0], at[1] - 1.27], [at[0], at[1] + 1.27]]},
    {id: "through-label", kind: "netlabel", text: "THRU", x: at[0], y: at[1] - 1.27});
  const items = sch.items, before = JSON.parse(JSON.stringify(sch.items));
  const r = PS.applyPlans(p, pcb, defs, [PS.planPin(pcb, defs, part("J1").id, "1", "2")]);
  assert.equal(r.back.applied, 0, JSON.stringify(r.back));
  assert.match(r.back.messages.join(" "), /could not be re-wired automatically/);
  assert.deepEqual(JSON.parse(JSON.stringify(sch.items)), before);
  assert.equal(sch.items, items, "the original item list is restored, not a rewired copy");
});

let failed = 0;
test("a dead-end stub follows a pad swapped onto an unconnected pin", () => {
  const {board, part, swap} = swapBoard("Top");
  part.pinNets = {"1": "N"};
  board.items.push(track("stub", "Top", [5, 10], [8, 10]));
  swap();
  assert.equal(part.pinNets["2"], "N");
  assert.equal(part.pinNets["1"] || "", "");
  const stub = board.items.find(i => i.id === "stub");
  assert.equal(stub?.net, "", "the dead-end copper stays in place and follows the disconnected pad");
});

test("Altium SWAPIDPIN=0 imports without swapGroup and produces no swappable peers", () => {
  const sch = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial",
    "|RECORD=1|LIBREFERENCE=TPS564247|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=4|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=100|NAME=VIN|DESIGNATOR=1|SWAPIDPIN=0",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=80|NAME=GND|DESIGNATOR=2|SWAPIDPIN=0"
  ].join("\r\n");
  const {documents, library} = WaffleSCH.read("Buck.SchDoc", null, sch);
  assert.ok(library[0].symbol.pins.every(pin => pin.swapGroup === undefined));
  assert.deepEqual(PS.peers(library[0], "1"), []);
  assert.equal(PS.info(library[0]).swappable, false);
  const p = A.project("ZeroExport"); p.documents = documents; p.library = library;
  const out = WaffleAltiumExport.exportSchematic(p, documents[0]);
  assert.ok(out.content.split("\r\n").filter(l => /^\|RECORD=2\|/.test(l)).every(l => !l.includes("SWAPIDPIN=")));
});

// A swap group of eight pads in two rows and a target pad per net. The LCG positions the targets.
function octal(seed, others = 0) {
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648), pins = [], pads = [], pinNets = {}, items = [], targets = [];
  for (let k = 0; k < 8; k++) {
    pins.push({number: String(k + 1), name: "IO" + k, x: 0, y: k * 2.54, swapGroup: "IO"});
    pads.push({number: String(k + 1), x: k % 8, y: 0, w: .6, h: .6, layer: "Top", shape: "rect"});
    pinNets[String(k + 1)] = "N" + k; targets.push([20 + rnd() * 30, rnd() * 40]);
    items.push({id: "p" + k, kind: "pad", x: targets[k][0], y: targets[k][1], w: 1, h: 1, layer: "Top", net: "N" + k});
  }
  for (let k = 0; k < others; k++) items.push({id: "q" + k, kind: "pad", x: 60 + k % 100, y: Math.floor(k / 100), w: 1, h: 1, layer: "Top", net: "N" + (k % 8)});
  items.push({id: "J1", kind: "part", def: "io", x: 0, y: 0, angle: 0, layer: "Top", ref: "J1", pinNets});
  return {board: {kind: "pcb", items}, defs: new Map([["io", {id: "io", name: "io", symbol: {pins}, footprint: {pads}}]]), at: pads.map(p => [p.x, p.y]), targets};
}

test("optimiser: above seven pins it starts from the shortest assignment and reaches the optimum", () => {
  // Pairwise swaps from the current nets stopped at 304.42 (two crossings) on this board.
  const {board, defs, at, targets} = octal(181 * 977 + 8), w = 2;
  const cross = (a, b, c, d) => { const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]); return o(c, d, a) * o(c, d, b) < 0 && o(a, b, c) * o(a, b, d) < 0; };
  let best = Infinity;
  const perm = (left, chosen) => {
    if (!left.length) {
      const lines = chosen.map((t, k) => [at[k], targets[t]]);
      let score = lines.reduce((s, [a, b]) => s + Math.hypot(a[0] - b[0], a[1] - b[1]), 0);
      for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (cross(...lines[i], ...lines[j])) score += w;
      best = Math.min(best, score); return;
    }
    for (const t of left) perm(left.filter(x => x !== t), [...chosen, t]);
  };
  perm([0, 1, 2, 3, 4, 5, 6, 7], []);
  const [plan] = PS.optimise(board, defs, {crossingWeight: w});
  assert.ok(Math.abs(plan.after.score - best) < 1e-6, plan.after.score + " vs the optimum " + best);
  assert.equal(plan.after.crossings, 0);
});

test("optimiser: each pad's airwire to each net is measured once", () => {
  // Every candidate assignment rescanned the net's 500 other pads: 30,428 Math.hypot calls here.
  const {board, defs} = octal(7, 500), hypot = Math.hypot;
  let calls = 0; Math.hypot = (...a) => (calls++, hypot(...a));
  try { assert.equal(PS.optimise(board, defs).length, 1); } finally { Math.hypot = hypot; }
  // 8 pads x 8 nets, each reading its net's 63 other pads, plus the pads' own placement.
  assert.ok(calls <= 8 * 8 * 64 + 200, calls + " Math.hypot calls");
});

test("optimiser: a routed pad is found by the copper touching it, not by flooding the net", () => {
  // Pad 1 starts a 300-track chain on its net; pad 2 has a 300-track chain that misses it. Flooding the
  // island of each pad to test that it is not empty measured 180,374 distances here.
  const {board, defs} = octal(7), chain = (net, x0, y0) => { for (let k = 0; k < 300; k++) board.items.push({id: net + "t" + k, kind: "track", net, layer: "Top", width: .2, points: [[x0 + k * .1, y0], [x0 + (k + 1) * .1, y0]]}); };
  chain("N0", 0, 0); chain("N1", 1, 5);
  const hypot = Math.hypot;
  let calls = 0; Math.hypot = (...a) => (calls++, hypot(...a));
  let plan;
  try { [plan] = PS.optimise(board, defs); } finally { Math.hypot = hypot; }
  assert.ok(!plan.pairs.flat().includes("1"), "the routed pad keeps its net");
  assert.ok(plan.pairs.flat().includes("2"), "the pad whose chain misses it is free");
  // Each of the 8 pads reads its net's copper until one touches it (2 points a track), plus the airwires.
  assert.ok(calls <= 8 * 64 + 2 * 300 * 2 + 300, calls + " Math.hypot calls");
});

test("a pad number used twice: copper on either pad is the pin's", () => {
  // Pad 1 has a second copy 5 mm away; both carry pin 1's net. A swap once renetted only the first pad's copper,
  // leaving the track on the second pad shorted to the pin's new net.
  for (const y of [0, 5]) {
    const {board, defs} = octal(7);
    defs.get("io").footprint.pads.push({number: "1", x: 0, y: 5, w: .6, h: .6, layer: "Top", shape: "rect"});
    board.items.push({id: "t", kind: "track", net: "N0", layer: "Top", width: .2, points: [[0, y], [0, y + (y ? 3 : -3)]]});
    assert.equal(PS.optimise(board, defs)[0].pairs.flat().includes("1"), false, "copper on pad 1 at y " + y + " keeps the pin's net");
    const shorts = () => WaffleConnectivity.inspect(board, defs).shorts.length;
    assert.equal(shorts(), 0);
    assert.deepEqual(PS.applyBoard(board, defs, PS.planPin(board, defs, "J1", "1", "2")), {unrouted: 0, renetted: 1});
    assert.equal(board.items.find(i => i.id === "t").net, "N1", "the dead-end track follows pin 1 to its new net");
    assert.equal(shorts(), 0, "no short after the swap (y " + y + ")");
  }
});

test("the swap tool's overlay places pads and terminals once per board revision", () => {
  const {p, pcb, part} = project(), defs = defsOf(p), J1 = part("J1"), pins = A.pins(J1, defs.get(J1.def), "pcb");
  const canvas = {getBoundingClientRect: () => ({left: 0, top: 0, width: 100, height: 100})};
  const renderers = [], actions = {};
  let revision = 1, mode, lib = defs;
  const view = {screenToWorld: q => q, scale: () => 1};
  const host = {doc: () => pcb, view: () => view, defs: () => lib, project: () => p, revision: () => revision, info() {}, redraw() {}, on() {}, selection: () => [], addLiveTool: t => { mode = t; },
    panes: () => [{active: true, canvas, view}], addRenderer: r => renderers.push(r), registerAction: (k, fn) => { actions[k] = fn; }};
  const ctx = new Proxy({}, {get: (o, k) => k in o ? o[k] : () => {}, set: (o, k, v) => (o[k] = v, true)});
  const place = A.pins;
  let placed = 0;
  try {
    PS.attach(host); actions["pin-swap"]();
    mode.press(pins.find(q => q.number === "1").at);
    mode.move(pins.find(q => q.number === "2").at);
    A.pins = (...a) => (placed++, place(...a));
    const frame = () => { placed = 0; for (const r of renderers) r(pcb)?.overlay?.(ctx, {scale: 1}); return placed; };
    // J1's pads for the candidate rings, and every part's for the airwire preview of the hovered swap.
    const parts = pcb.items.filter(i => i.kind === "part" && defs.get(i.def)?.footprint).length;
    assert.equal(frame(), 1 + parts, "the first frame places the pads");
    assert.equal(frame(), 0, "an unchanged board is not placed again");
    revision++;
    assert.equal(frame(), 1 + parts, "an edit places them again");
    lib = new Map(defs);
    assert.deepEqual([frame(), frame()], [1 + parts, 0], "another library places them again, once");
    revision = undefined;
    assert.deepEqual([frame(), frame()], [1 + parts, 1 + parts], "a host without a revision places them on every frame");
  } finally { A.pins = place; }
});

test("channel groups: Master pin & gate swaps propagate to linked channels, respect overrides, and settle via bus-route derive", () => {
  const {p, sch, pcb} = project(), defs = defsOf(p), C = WaffleSchChannels;
  pcb.items = []; delete pcb.sync;
  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, layout: "row", designatorMode: "suffix", netMode: "per-channel"});
  const {group} = C.applyPlan(p, sch, plan, {defs});
  E.update(p, {direction: "pcb", board: pcb.id, rooms: true});
  const part = ref => pcb.items.find(i => i.kind === "part" && i.ref === ref);

  // 1. Master pin swap on J1_CH1 propagates to J1_CH2 and J1_CH3 on BOTH PCB and schematic with zero overrides.
  const j1c1 = part("J1_CH1"), j1c2 = part("J1_CH2"), j1c3 = part("J1_CH3");
  const j3c1 = part("J3_CH1"), j3c2 = part("J3_CH2"), j3c3 = part("J3_CH3");
  const rPin = PS.applyPlans(p, pcb, defs, [PS.planPin(pcb, defs, j1c1.id, "1", "2")]);
  assert.equal(rPin.back.applied, 3, "all 3 channels back-annotated on schematic");
  for (const [j1, j3, ch] of [[j1c1, j3c1, "CH1"], [j1c2, j3c2, "CH2"], [j1c3, j3c3, "CH3"]]) {
    assert.equal(j1.pinNets["1"], j3.pinNets["2"], ch + " board pin 1 swapped");
    assert.equal(j1.pinNets["2"], j3.pinNets["1"], ch + " board pin 2 swapped");
    assert.equal(schNet(p, j1.ref, null, "1"), schNet(p, j3.ref, null, "2"), ch + " schematic pin 1 swapped");
  }
  assert.ok(C.inStep(p, sch, defs, group), "channel group stays in step with zero overrides");
  assert.equal(C.overrideSummary(sch).length, 0);
  assert.equal(E.plan(p, {direction: "pcb", board: pcb.id}).changes.filter(c => c.action === "padNet").length, 0);

  // 2. Master gate swap on U1_CH1 propagates to U1_CH2 and U1_CH3.
  const u1c1 = part("U1_CH1"), u1c2 = part("U1_CH2"), u1c3 = part("U1_CH3");
  const rGate = PS.applyPlans(p, pcb, defs, [PS.planGate(pcb, defs, u1c1.id, 1, 2)]);
  assert.equal(rGate.back.applied, 3, "all 3 channels gate-swapped");
  assert.equal(u1c1.pinNets["1"], "NB_CH1"); assert.equal(u1c2.pinNets["1"], "NB_CH2"); assert.equal(u1c3.pinNets["1"], "NB_CH3");
  assert.equal(C.overrideSummary(sch).length, 0);
  assert.ok(C.inStep(p, sch, defs, group));

  // 3. Direct gate swap on linked channel CH2 records overrides on CH2 only; subsequent Master swap updates CH3 and preserves CH2.
  const rCh2 = PS.applyPlans(p, pcb, defs, [PS.planGate(pcb, defs, u1c2.id, 1, 2)]);
  assert.equal(rCh2.back.applied, 1);
  assert.equal(u1c2.pinNets["1"], "NA_CH2"); assert.equal(u1c1.pinNets["1"], "NB_CH1"); assert.equal(u1c3.pinNets["1"], "NB_CH3");
  assert.ok(C.overrideSummary(sch).some(o => o.channel.label === "CH2" && o.field === "unit"), "CH2 gate override recorded");
  const rMasterAgain = PS.applyPlans(p, pcb, defs, [PS.planGate(pcb, defs, u1c1.id, 1, 2)]);
  assert.equal(rMasterAgain.back.applied, 2, "Master + CH3 swapped; overridden CH2 preserved");
  assert.equal(u1c1.pinNets["1"], "NA_CH1"); assert.equal(u1c3.pinNets["1"], "NA_CH3"); assert.equal(u1c2.pinNets["1"], "NA_CH2");

  // 4. Partial override on CH2 refuses Master swap rather than losing/corrupting overrides.
  const ch2 = group.channels[1], u1GateKeys = Object.keys(ch2.overrides || {});
  assert.equal(u1GateKeys.length, 2, "CH2 has both gates overridden");
  delete ch2.overrides[u1GateKeys[1]];
  const beforePartial = JSON.stringify(p);
  assert.throws(() => PS.applyPlans(p, pcb, defs, [PS.planGate(pcb, defs, u1c1.id, 1, 2)]), /CH2 has channel-specific overrides/);
  assert.equal(JSON.stringify(p), beforePartial, "refused swap leaves project untouched");
  delete ch2.overrides;

  // 5. Locked linked footprint refuses Master swap rather than desyncing board and schematic.
  u1c3.locked = true;
  const beforeLocked = JSON.stringify(p);
  assert.throws(() => PS.applyPlans(p, pcb, defs, [PS.planGate(pcb, defs, u1c1.id, 1, 2)]), /U1_CH3.*locked/);
  assert.equal(JSON.stringify(p), beforeLocked, "locked peer refusal leaves project untouched");
  delete u1c3.locked;

  // 6. Bus-route plan.applied() derive path: board swaps ONLY Master J1_CH1 pins 3 ↔ 4, then calls PS.backAnnotate.
  const n3 = j1c1.pinNets["3"], n4 = j1c1.pinNets["4"];
  j1c1.pinNets = {...j1c1.pinNets, "3": n4, "4": n3};
  const touched = [];
  const rBus = PS.backAnnotate(p, pcb, null, touched);
  assert.equal(rBus.applied, 3, "bus-route backAnnotate propagates Master swap to all 3 channels");
  for (const [j1, j3, ch] of [[j1c1, j3c1, "CH1"], [j1c2, j3c2, "CH2"], [j1c3, j3c3, "CH3"]]) {
    assert.equal(j1.pinNets["3"], j3.pinNets["4"], ch + " board pin 3 follows bus-route back-annotation");
    assert.equal(schNet(p, j1.ref, null, "3"), schNet(p, j3.ref, null, "4"), ch + " schematic pin 3 follows");
  }
  assert.ok(C.inStep(p, sch, defs, group), "channel group settled after bus-route back-annotation");

  // 7. Multi-pair batch where plans include BOTH [Master: 1↔2 & 3↔4] AND [CH2: 1↔2]:
  //    CH2 does not double-swap 1↔2 AND still receives 3↔4 so board and schematic stay in sync (0 padNet diffs).
  const multiPlans = [
    {kind: "pin", partId: j1c1.id, ref: j1c1.ref, pairs: [["1", "2"], ["3", "4"]], label: "J1_CH1 1↔2, 3↔4"},
    PS.planPin(pcb, defs, j1c2.id, "1", "2")
  ];
  const rMulti = PS.applyPlans(p, pcb, defs, multiPlans);
  assert.equal(rMulti.back.failed, 0);
  assert.equal(E.plan(p, {direction: "pcb", board: pcb.id}).changes.filter(c => c.action === "padNet").length, 0, "multi-pair Master+CH2 batch leaves zero padNet diffs");
  assert.ok(C.inStep(p, sch, defs, group));

  // 8. Incompatible / non-swappable def override on linked channel CH2 refuses Master swap instead of mutating CH2.
  const j1c2Sch = sch.items.find(i => i.kind === "part" && i.ref === "J1_CH2");
  C.prepareSettle(sch);
  j1c2Sch.def = "starter-hdr-1x4";
  j1c2.def = "starter-hdr-1x4";
  C.settle(p, sch, defs);
  const beforeDefRefuse = JSON.stringify(p);
  assert.throws(() => PS.applyPlans(p, pcb, defs, [PS.planPin(pcb, defs, j1c1.id, "1", "2")]), /J1_CH2.*incompatible|non-swappable/);
  assert.equal(JSON.stringify(p), beforeDefRefuse, "incompatible def refusal mutates nothing");

  // Restore CH2 def and check bus-route pre-commit swapPeers refusal (throwOnRefusal: false).
  C.resetOverride(p, sch, defs, j1c2Sch.id, "def");
  j1c2.def = j1c1.def;
  j1c3.locked = true;
  const checkBus = C.swapPeers(p, pcb, defs, PS.planPin(pcb, defs, j1c1.id, "1", "2"), {throwOnRefusal: false});
  assert.match(checkBus.refused, /J1_CH3.*locked/, "non-throwing swapPeers reports refusal before board mutation");
  delete j1c3.locked;
  A.validate(p);
});

for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message) + "\n" + (e && e.stack || "").split("\n").slice(0, 3).join(" | ")); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " pin-swap test(s) failed"); }
console.log("pin-swap: " + cases.length + " tests passed");
