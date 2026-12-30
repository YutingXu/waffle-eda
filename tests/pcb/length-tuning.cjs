"use strict";
// Length engine, tuning patterns, interactive session, matched-length groups and benchmarks.
// Node:  node tests/pcb/length-tuning.cjs [--bench]
// JSC:   jsc shim.js -- tests/pcb/length-tuning.cjs [--bench]   (a shim providing require/assert)
const assert = require("node:assert/strict");
const {F4,F5,mirroredLandPoint,mirroredTopRow,landContacts}=require("../support/a1-geometry.cjs");
const {segSeg:segDist} = require("../support/segment-distance.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/insights/net-intent.js");
require("../../app/kernel/model/signals.js");
require("../../app/packages/pcb-routing/length-tuning.js");
const L = globalThis.WaffleLength, A = globalThis.Waffle;
const bench = (globalThis.process?.argv || []).includes("--bench");
const now = () => globalThis.performance.now();
const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, (msg || "") + " " + a + " vs " + b);
const hyp = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const polyLen = pts => pts.reduce((s, p, i) => i ? s + hyp(p, pts[i - 1]) : 0, 0);
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

// Smallest centre-line distance between parts of one polyline that are far apart along it.
function selfSpacing(pts, along) {
  const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hyp(pts[i], pts[i - 1]));
  let min = Infinity;
  for (let i = 1; i < pts.length; i++) for (let j = i + 2; j < pts.length; j++) {
    if (cum[j - 1] - cum[i] < along) continue;
    min = Math.min(min, segDist(pts[i - 1], pts[i], pts[j - 1], pts[j]));
  }
  return min;
}
function minBetween(p, q) { let m = Infinity; for (let i = 1; i < p.length; i++) for (let j = 1; j < q.length; j++) m = Math.min(m, segDist(p[i - 1], p[i], q[j - 1], q[j])); return m; }

// ---------------------------------------------------------------- boards
const padDef = {id: "pad1", name: "Pad", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .6, h: .6, shape: "rect"}]}};
const r2 = {id: "r2", name: "R", prefix: "R", footprint: {shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .5, h: .6, shape: "rect"}]}};
const defs = new Map([[padDef.id, padDef], [r2.id, r2]]);
let uid = 0;
const id = () => "i" + (++uid);
const part = (ref, def, x, y, pinNets, extra = {}) => ({id: id(), kind: "part", def, ref, value: ref, x, y, angle: 0, pinNets, ...extra});
const track = (net, layer, points, width = .2) => ({id: id(), kind: "track", net, layer, width, points});
const via = (net, x, y) => ({id: id(), kind: "via", net, x, y, diameter: .6, drill: .3});
function board(items) { const d = A.sheet("pcb", "Test"); d.items.push(...items); return d; }

test("net length on the sample board matches a hand calculation", () => {
  const p = WaffleParts.example(), pcb = p.documents[1], lib = new Map(p.library.map(d => [d.id, d]));
  const tracks = net => pcb.items.filter(i => i.kind === "track" && i.net === net);
  const vout = L.netLength(pcb, lib, "VOUT");
  assert.equal(vout.mode, "path");
  close(vout.length, tracks("VOUT").reduce((s, t) => s + polyLen(t.points), 0), 1e-9, "VOUT pad to pad");
  assert.equal(vout.from, "R2.2"); assert.equal(vout.to, "J2.1");
  const vin = L.netLength(pcb, lib, "VIN");
  close(vin.length, 5.3, 1e-9, "VIN J1.2 to R1.1");
  // FILTER has three pads: total routed copper.
  const filter = L.netLength(pcb, lib, "FILTER");
  assert.equal(filter.mode, "total");
  close(filter.length, tracks("FILTER").reduce((s, t) => s + polyLen(t.points), 0), 1e-9, "FILTER total");
  // VDD crosses two through vias (default 1.6 mm board): 2 x 1.6 mm barrels.
  const vdd = L.netLength(pcb, lib, "VDD");
  close(vdd.track, tracks("VDD").reduce((s, t) => s + polyLen(t.points), 0), 1e-9, "VDD copper");
  close(vdd.via, 3.2, 1e-9, "VDD barrels"); assert.equal(vdd.vias, 2); assert.equal(vdd.unrouted, false);
  close(L.netLength(pcb, lib, "VDD", {vias: false}).length, vdd.track, 1e-9, "via option");
});

test("pad-to-pad path, stubs, vias, T junctions, package length and delay", () => {
  const u1 = part("U1", "pad1", 0, 0, {"1": "S"}, {pinLengths: {"1": 1.25}});
  const u2 = part("U2", "pad1", 20, 5, {"1": "S"}, {layer: "Bottom"});
  const items = [u1, u2, track("S", "Top", [[0, 0], [10, 0], [10, 5]]), via("S", 10, 5), track("S", "Bottom", [[10, 5], [20, 5]])];
  const b = board(items);
  let r = L.netLength(b, defs, "S");
  assert.equal(r.mode, "path"); assert.equal(r.from, "U1.1"); assert.equal(r.to, "U2.1");
  close(r.track, 25, 1e-9); close(r.via, 1.6, 1e-9); close(r.die, 1.25, 1e-9); close(r.length, 27.85, 1e-9, "hand: 10+5+10+1.6+1.25");
  close(r.layers.Top, 15, 1e-9); close(r.layers.Bottom, 10, 1e-9);
  assert.equal(r.transitions, 1);
  const perMm = (r.delay) / r.length; assert.ok(perMm > 5 && perMm < 8, "plausible FR-4 delay " + perMm);
  // A dangling stub is routed copper but not on the pad-to-pad path.
  b.items.push(track("S", "Top", [[10, 0], [10, -3]]));
  L.invalidate(b);
  r = L.netLength(b, defs, "S");
  close(r.length, 27.85, 1e-9, "stub off path"); close(r.stub, 3, 1e-9); close(r.routed, 28 + 1.6, 1e-9);
  // T junction: a track that ends on the middle of another segment.
  const t = board([part("A1", "pad1", 0, 0, {"1": "T"}), part("A2", "pad1", 6, 4, {"1": "T"}), part("A3", "pad1", 12, 0, {"1": "T"}),
    track("T", "Top", [[0, 0], [12, 0]]), track("T", "Top", [[6, 0], [6, 4]])]);
  const tr = L.netLength(t, defs, "T", {mode: "path", from: {ref: "A1", pin: "1"}, to: {ref: "A2", pin: "1"}});
  close(tr.length, 10, 1e-9, "A1 -> junction -> A2");
  assert.equal(L.netLength(t, defs, "T").islands, 1);
  // Unrouted: a gap in the copper.
  const u = board([part("B1", "pad1", 0, 0, {"1": "U"}), part("B2", "pad1", 10, 0, {"1": "U"}), track("U", "Top", [[0, 0], [4, 0]]), track("U", "Top", [[5, 0], [10, 0]])]);
  const ur = L.netLength(u, defs, "U");
  assert.equal(ur.unrouted, true); assert.equal(ur.islands, 2);
});

test("a via in a pad carries its barrel from the pad's layer to its track", () => {
  // U1 on top with a via in its pad and only a bottom track from there; U2 on the bottom.
  const b = board([part("U1", "pad1", 0, 0, {"1": "P"}), part("U2", "pad1", 10, 0, {"1": "P"}, {layer: "Bottom"}),
    via("P", 0, 0), track("P", "Bottom", [[0, 0], [10, 0]])]);
  const r = L.netLength(b, defs, "P");
  assert.equal(r.mode, "path"); assert.equal(r.unrouted, false); assert.equal(r.vias, 1);
  close(r.track, 10, 1e-9); close(r.via, 1.6, 1e-9, "the barrel under the pad"); close(r.length, 11.6, 1e-9);
  // A through-hole pad already has copper on the track's layer: no barrel is added for a via on it.
  const t = board([part("J1", "th1", 0, 0, {"1": "P"}), part("U2", "pad1", 10, 0, {"1": "P"}, {layer: "Bottom"}),
    via("P", 0, 0), track("P", "Bottom", [[0, 0], [10, 0]])]);
  const th = extra => ({id: "th1", name: "TH", prefix: "J", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, drill: .6, shape: "round", ...extra}]}});
  close(L.netLength(t, new Map([...defs, ["th1", th({})]]), "P").via, 0, 1e-9);
  // The same for a pad stack with one land per layer (importers write these): its bottom land carries the track.
  const stacked = th({stackMode: "tmb", padStack: {Top: {w: 1.2, h: 1.2, shape: "round"}, Mid: {w: 1, h: 1, shape: "round"}, Bottom: {w: 1.2, h: 1.2, shape: "round"}}});
  const s = L.netLength(t, new Map([...defs, ["th1", stacked]]), "P");
  close(s.via, 0, 1e-9, "no barrel from a stacked pad's other lands"); assert.equal(s.transitions, 0);
  // A blind via that does not reach the pad's layer joins nothing: the net stays open.
  const blind = board([part("U1", "pad1", 0, 0, {"1": "P"}), part("U2", "pad1", 10, 0, {"1": "P"}, {layer: "Bottom"}),
    {...via("P", 0, 0), fromLayer: "Inner 2", toLayer: "Bottom"}, track("P", "Bottom", [[0, 0], [10, 0]])]);
  const o = L.netLength(blind, defs, "P");
  assert.equal(o.unrouted, true); close(o.via, 0, 1e-9, "no barrel above the via's span");
});

// Altium's lengths are its routed copper: a track that enters a pad or via with a bend inside the land and
// runs on to its end (the land's centre) counts in full, not only up to the first vertex inside the land.
test("a track's entry into a pad or via counts to its end", () => {
  const ends = [part("E1", "pad1", 0, 0, {"1": "E"}), part("E2", "pad1", 10, 0, {"1": "E"})];
  // Each end bends 0.2 mm inside the 0.6 mm pad on its way to the centre.
  const b = board([...ends, track("E", "Top", [[0, 0], [.2, .2], [9.8, .2], [10, 0]])]);
  const full = 2 * Math.hypot(.2, .2) + 9.6;
  close(L.netLength(b, defs, "E").length, full, 1e-9, "both pad entries counted");
  // The same through a via: the bend inside the 0.6 mm via counts too.
  const v = board([part("F1", "pad1", 0, 0, {"1": "F"}), part("F2", "pad1", 10, 0, {"1": "F"}, {layer: "Bottom"}),
    track("F", "Top", [[0, 0], [4.8, .2], [5, 0]]), via("F", 5, 0), track("F", "Bottom", [[5, 0], [10, 0]])]);
  close(L.netLength(v, defs, "F", {vias: false}).length, Math.hypot(4.8, .2) + Math.hypot(.2, .2) + 5, 1e-9, "via entry counted");
  // A pad in the middle of a route (the track passes through it) is still reached without a detour.
  const t = board([part("G1", "pad1", 0, 0, {"1": "G"}), part("G2", "pad1", 5, 0, {"1": "G"}), part("G3", "pad1", 10, 0, {"1": "G"}),
    track("G", "Top", [[0, 0], [5, 0], [10, 0]])]);
  close(L.netLength(t, defs, "G", {mode: "path", from: {ref: "G1", pin: "1"}, to: {ref: "G2", pin: "1"}}).length, 5, 1e-9, "through pad");
});

test("xSignal through a series resistor spans both nets", () => {
  const b = board([part("U1", "pad1", 0, 0, {"1": "A"}), part("R1", "r2", 10.5, 0, {"1": "A", "2": "B"}), part("U2", "pad1", 25, 3, {"1": "B"}),
    track("A", "Top", [[0, 0], [10, 0]]), track("B", "Top", [[11, 0], [14, 3], [25, 3]])]);
  const xs = {name: "U1_U2_DATA", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}};
  const r = L.xSignalLength(b, defs, xs);
  close(r.length, 10 + Math.hypot(3, 3) + 11 + 1, 1e-9, "segment A + R1 pad to pad (1 mm) + segment B"); close(r.series, 1, 1e-9, "series part body");
  assert.deepEqual(r.nets, ["A", "B"]); assert.deepEqual(r.through, ["R1"]);
  const found = L.discoverXSignals(b, defs, "U1", "U2");
  assert.equal(found.length, 1); assert.deepEqual(found[0].through, ["R1"]);
  // xSignals are the signal model's (signals.js), not the board's lengthTuning.
  const p = A.validate({format: "atrium", version: 1, name: "x", library: [padDef, r2], documents: [b]});
  L.addXSignals(b, found, p);
  assert.equal(L.xSignals(b).length, 1); assert.equal(p.signals.signals.flatMap(s => s.paths || []).length, 1);
  assert.equal(b.lengthTuning?.xSignals, undefined);
  const g = L.evaluate(b, defs).find(x => x.name === "xSignals");
  assert.ok(g && g.members[0].kind === "xsignal"); close(g.members[0].length, r.length, 1e-9);
  A.validate(p);
});

test("xSignal through a multi-pad resistor network or SeriesPins part routes only paired pins", () => {
  // 4-resistor / 8-pad DIP/SOIC network: pads 1-4 on left (x=-1), pads 8-5 on right (x=+1); pairs 1-8, 2-7, 3-6, 4-5.
  const rn8 = {id: "rn8", name: "RN8", prefix: "RN", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: -1.5, w: .6, h: .5, shape: "rect"},
    {number: "2", x: -1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "3", x: -1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "4", x: -1, y: 1.5, w: .6, h: .5, shape: "rect"},
    {number: "5", x: 1, y: 1.5, w: .6, h: .5, shape: "rect"},
    {number: "6", x: 1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "7", x: 1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "8", x: 1, y: -1.5, w: .6, h: .5, shape: "rect"},
  ]}};
  const cmc4 = {id: "cmc4", name: "CMC4", prefix: "L", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "2", x: 1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "3", x: -1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "4", x: 1, y: 0.5, w: .6, h: .5, shape: "rect"},
  ]}};
  const lib = new Map([...defs, [rn8.id, rn8], [cmc4.id, cmc4]]);
  const b = board([
    part("U1", "pad1", -9, -1.5, {"1": "A1"}),
    part("U2", "pad1", 13, -1.5, {"1": "B1"}),
    part("U3", "pad1", -9, -0.5, {"1": "A2"}),
    part("U4", "pad1", 13, -0.5, {"1": "B2"}),
    part("RN1", "rn8", 0, 0, {"1": "A1", "2": "A2", "3": "A3", "4": "A4", "5": "B4", "6": "B3", "7": "B2", "8": "B1"}),
    track("A1", "Top", [[-9, -1.5], [-1, -1.5]]),
    track("B1", "Top", [[1, -1.5], [13, -1.5]]),
    track("A2", "Top", [[-9, -0.5], [-1, -0.5]]),
    track("B2", "Top", [[1, -0.5], [13, -0.5]]),
  ]);
  // Signal enters pad 1 and exits pad 8 (paired 1 <-> 8): 8 mm + 2 mm (RN1 body) + 12 mm = 22 mm.
  for (const xs of [
    {name: "XS_RN_AUTO", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}},
    {name: "XS_RN_EXPLICIT", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["RN1"]},
  ]) {
    const r = L.xSignalLength(b, lib, xs);
    assert.equal(r.unrouted, false, xs.name + ": " + r.reason);
    close(r.track, 20, 1e-9, xs.name + " track");
    close(r.series, 2, 1e-9, xs.name + " RN1 pad-to-pad");
    close(r.length, 22, 1e-9, xs.name + " total");
    assert.deepEqual(r.nets, ["A1", "B1"]);
    assert.deepEqual(r.through, ["RN1"]);
  }
  // Second resistor in the same package (pad 2 <-> pad 7) also resolves cleanly.
  const r27 = L.xSignalLength(b, lib, {name: "XS_RN_2_7", from: {ref: "U3", pin: "1"}, to: {ref: "U4", pin: "1"}, through: ["RN1"]});
  assert.equal(r27.unrouted, false);
  close(r27.length, 22, 1e-9, "2 <-> 7 total");
  // matchLength and discoverXSignals also resolve through RN1.
  const ml = L.matchLength(b, lib, "A1");
  assert.equal(ml.unrouted, false);
  close(ml.length, 22, 1e-9, "matchLength through RN1");
  assert.deepEqual(ml.through, ["RN1"]);
  assert.equal(L.discoverXSignals(b, lib, "U1", "U2").length, 1);
  assert.equal(L.discoverXSignals(b, lib, "U1", "U4").length, 0, "unrelated RN1 pins not discovered");

  // Unrelated pins on RN1 (pad 1 -> pad 7) are NOT connected, even with explicit through.
  for (const xs of [
    {name: "BAD_AUTO", from: {ref: "U1", pin: "1"}, to: {ref: "U4", pin: "1"}},
    {name: "BAD_THROUGH", from: {ref: "U1", pin: "1"}, to: {ref: "U4", pin: "1"}, through: ["RN1"]},
  ]) {
    const bad = L.xSignalLength(b, lib, xs);
    assert.equal(bad.unrouted, true, xs.name + " must not cross unrelated RN1 pins");
    assert.equal(bad.reason, "No routed path");
  }

  // Sparse 8-pad network with only pins 1 and 2 wired: must not fall back to 2-pin shortcut.
  const sparse = board([
    part("U1", "pad1", -9, -1.5, {"1": "S1"}),
    part("U2", "pad1", -9, -0.5, {"1": "S2"}),
    part("RN1", "rn8", 0, 0, {"1": "S1", "2": "S2"}),
    track("S1", "Top", [[-9, -1.5], [-1, -1.5]]),
    track("S2", "Top", [[-9, -0.5], [-1, -0.5]]),
  ]);
  const sparseBad = L.xSignalLength(sparse, lib, {name: "SPARSE", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["RN1"]});
  assert.equal(sparseBad.unrouted, true, "8-pad RN1 must not short pin 1 to pin 2 when only 2 pins have nets");

  // Bussed resistor network (pin 1 on GND): never crosses.
  const bussed = board([
    part("U1", "pad1", -9, -0.5, {"1": "S1"}),
    part("U2", "pad1", 13, -0.5, {"1": "S2"}),
    part("RN2", "rn8", 0, 0, {"1": "GND", "2": "S1", "7": "S2", "8": "S3"}),
    track("S1", "Top", [[-9, -0.5], [-1, -0.5]]),
    track("S2", "Top", [[1, -0.5], [13, -0.5]]),
  ]);
  assert.equal(L.xSignalLength(bussed, lib, {name: "BUSSED", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["RN2"]}).unrouted, true);

  // 4-pin choke with SeriesPins "1-2,3-4": pairs 1-2 and 3-4 only, never 1-4.
  const choke = board([
    part("U1", "pad1", -6, -0.5, {"1": "P1"}),
    part("U2", "pad1", 6, -0.5, {"1": "P2"}),
    part("U3", "pad1", 6, 0.5, {"1": "N2"}),
    part("L1", "cmc4", 0, 0, {"1": "P1", "2": "P2", "3": "N1", "4": "N2"}, {parameters: {SeriesPins: "1-2,3-4"}}),
    track("P1", "Top", [[-6, -0.5], [-1, -0.5]]),
    track("P2", "Top", [[1, -0.5], [6, -0.5]]),
    track("N2", "Top", [[1, 0.5], [6, 0.5]]),
  ]);
  const chOk = L.xSignalLength(choke, lib, {name: "CMC_OK", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}});
  assert.equal(chOk.unrouted, false);
  close(chOk.length, 5 + 2 + 5, 1e-9, "4-pin SeriesPins choke");
  assert.equal(L.xSignalLength(choke, lib, {name: "CMC_BAD", from: {ref: "U1", pin: "1"}, to: {ref: "U3", pin: "1"}, through: ["L1"]}).unrouted, true);
});

test("series parts handle mechanical/thermal pads, partial RN, missing defs/WaffleSignals, and through guards", () => {
  const rn8Mech = {id: "rn8m", name: "RN8M", prefix: "RN", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: -1.5, w: .6, h: .5, shape: "rect"},
    {number: "2", x: -1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "3", x: -1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "4", x: -1, y: 1.5, w: .6, h: .5, shape: "rect"},
    {number: "5", x: 1, y: 1.5, w: .6, h: .5, shape: "rect"},
    {number: "6", x: 1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "7", x: 1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "8", x: 1, y: -1.5, w: .6, h: .5, shape: "rect"},
    {number: "", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {number: "MP1", x: 0, y: 2, w: .8, h: .8, shape: "round"},
    {number: "EP", x: 0, y: -2, w: 1.2, h: .8, shape: "rect"},
    {number: "9", x: 0, y: 3, w: .8, h: .8, shape: "round", holeOnly: true},
  ]}};
  const cmc4 = {id: "cmc4", name: "CMC4", prefix: "L", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "2", x: 1, y: -0.5, w: .6, h: .5, shape: "rect"},
    {number: "3", x: -1, y: 0.5, w: .6, h: .5, shape: "rect"},
    {number: "4", x: 1, y: 0.5, w: .6, h: .5, shape: "rect"},
  ]}};
  const lib = new Map([...defs, [rn8Mech.id, rn8Mech], [cmc4.id, cmc4]]);

  // Partially-wired 4-of-8 RN (pins 2,3,6,7 wired; pins 1,8 unwired) + extra thermal/mechanical pads.
  const partialBoard = board([
    part("U1", "pad1", -9, -0.5, {"1": "A2"}),
    part("U2", "pad1", 13, -0.5, {"1": "B2"}),
    part("RN1", "rn8m", 0, 0, {"2": "A2", "3": "A3", "6": "B3", "7": "B2"}),
    track("A2", "Top", [[-9, -0.5], [-1, -0.5]]),
    track("B2", "Top", [[1, -0.5], [13, -0.5]]),
  ]);
  const xsPartial = L.seriesXSignal(partialBoard, "A2", {defs: lib});
  assert.ok(xsPartial, "4-of-8 RN pairs 2 <-> 7 even with thermal/mechanical pads");
  assert.deepEqual(xsPartial.nets, ["A2", "B2"]);
  assert.deepEqual(xsPartial.through, ["RN1"]);
  close(L.xSignalLength(partialBoard, lib, xsPartial).length, 22, 1e-9);

  // One-side 4-of-8 RN (pins 1-4 only) must not pair 1 <-> 4.
  const oneSide = board([
    part("U1", "pad1", -9, -1.5, {"1": "A1"}),
    part("U2", "pad1", -9, 1.5, {"1": "A4"}),
    part("RN1", "rn8m", 0, 0, {"1": "A1", "2": "A2", "3": "A3", "4": "A4"}),
  ]);
  assert.equal(L.seriesXSignal(oneSide, "A1", {defs: lib}), null);

  // Sparse 8-pad RN with defs does not short pin 1 to pin 2; two-pad RN1 / RP1 crosses as a two-pin part.
  const rn2 = {id: "rn2", name: "RN2", prefix: "RN", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: 0, w: .6, h: .5, shape: "rect"},
    {number: "2", x: 1, y: 0, w: .6, h: .5, shape: "rect"},
  ]}};
  const jp3 = {id: "jp3", name: "JP3", prefix: "JP", footprint: {shapes: [], pads: [
    {number: "1", x: -1, y: 0, w: .6, h: .5, shape: "rect"},
    {number: "2", x: 1, y: 0, w: .6, h: .5, shape: "rect"},
    {number: "3", x: 0, y: 2, w: .6, h: .5, shape: "rect"},
  ]}};
  const lib2 = new Map([...lib, [rn2.id, rn2], [jp3.id, jp3]]);
  const sparseRn = board([
    part("U1", "pad1", -9, -1.5, {"1": "S1"}),
    part("U2", "pad1", -9, -0.5, {"1": "S2"}),
    part("RN1", "rn8m", 0, 0, {"1": "S1", "2": "S2"}),
    track("S1", "Top", [[-9, -1.5], [-1, -1.5]]),
    track("S2", "Top", [[-9, -0.5], [-1, -0.5]]),
  ]);
  assert.equal(L.seriesXSignal(sparseRn, "S1", {defs: lib2}), null, "sparse 8-pad RN with defs does not short 1-2");
  const twoPadRn = board([
    part("U1", "pad1", -9, 0, {"1": "A"}),
    part("U2", "pad1", 13, 0, {"1": "B"}),
    part("RN1", "rn2", 0, 0, {"1": "A", "2": "B"}),
    track("A", "Top", [[-9, 0], [-1, 0]]),
    track("B", "Top", [[1, 0], [13, 0]]),
  ]);
  assert.deepEqual(L.seriesXSignal(twoPadRn, "A", {defs: lib2}).nets, ["A", "B"], "two-pad RN1 crosses automatically");
  close(L.xSignalLength(twoPadRn, lib2, {name: "RN2_EX", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["RN1"]}).length, 22, 1e-9);
  const jumperBoard = board([
    part("U1", "pad1", -9, 0, {"1": "A"}),
    part("U2", "pad1", 13, 0, {"1": "B"}),
    part("JP1", "jp3", 0, 0, {"1": "A", "2": "B"}),
    track("A", "Top", [[-9, 0], [-1, 0]]),
    track("B", "Top", [[1, 0], [13, 0]]),
  ]);
  assert.deepEqual(L.seriesXSignal(jumperBoard, "A", {defs: lib2}).nets, ["A", "B"], "3-pad solder jumper wired 1-2 crosses automatically");
  close(L.xSignalLength(jumperBoard, lib2, {name: "JP3_EX", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["JP1"]}).length, 22, 1e-9);

  // Sparse 2-pin choke L1 with SeriesPins + through must not short 1 <-> 2.
  const chokeSeriesPins = board([
    part("U1", "pad1", -6, -0.5, {"1": "P1"}),
    part("U2", "pad1", 6, -0.5, {"1": "P2"}),
    part("L1", "cmc4", 0, 0, {"1": "P1", "2": "P2"}, {parameters: {SeriesPins: "3-4"}}),
    track("P1", "Top", [[-6, -0.5], [-1, -0.5]]),
    track("P2", "Top", [[1, -0.5], [6, -0.5]]),
  ]);
  assert.equal(L.xSignalLength(chokeSeriesPins, lib, {name: "SP_THROUGH", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["L1"]}).unrouted, true);

  // Sparse 2-pin choke L1 with store.series pair array + through must not short 1 <-> 2.
  const lStore = part("L1", "cmc4", 0, 0, {"1": "P1", "2": "P2"});
  const chokeStore = board([
    part("U1", "pad1", -6, -0.5, {"1": "P1"}),
    part("U2", "pad1", 6, -0.5, {"1": "P2"}),
    lStore,
    track("P1", "Top", [[-6, -0.5], [-1, -0.5]]),
    track("P2", "Top", [[1, -0.5], [6, -0.5]]),
  ]);
  const projStore = {format: "atrium", version: 1, name: "P", library: [], documents: [chokeStore], signals: {version: 1, signals: [], tags: [], nets: {}, series: {[lStore.id]: [["3", "4"]]}}};
  assert.equal(L.xSignalLength(chokeStore, lib, {name: "OV_THROUGH", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["L1"]}, {project: projStore}).unrouted, true);

  // 4-pad choke with 4 connected pins without SeriesPins or store.series + through must not short 1 <-> 2.
  const chokeNoMap = board([
    part("U1", "pad1", -6, -0.5, {"1": "P1"}),
    part("U2", "pad1", 6, -0.5, {"1": "P2"}),
    part("L1", "cmc4", 0, 0, {"1": "P1", "2": "P2", "3": "P3", "4": "P4"}),
    track("P1", "Top", [[-6, -0.5], [-1, -0.5]]),
    track("P2", "Top", [[1, -0.5], [6, -0.5]]),
  ]);
  assert.equal(L.xSignalLength(chokeNoMap, lib, {name: "4P_THROUGH", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["L1"]}).unrouted, true);
});

test("results are cached per net and invalidated by that net's copper only", () => {
  const b = board([part("U1", "pad1", 0, 0, {"1": "A"}), part("U2", "pad1", 10, 0, {"1": "A"}), track("A", "Top", [[0, 0], [10, 0]]),
    part("V1", "pad1", 0, 5, {"1": "B"}), part("V2", "pad1", 10, 5, {"1": "B"}), track("B", "Top", [[0, 5], [10, 5]])]);
  const a1 = L.netLength(b, defs, "A"), b1 = L.netLength(b, defs, "B");
  assert.equal(L.netLength(b, defs, "A"), a1, "warm: same object");
  b.items[2].points = [[0, 0], [5, 2], [10, 0]];
  const a2 = L.netLength(b, defs, "A"), b2 = L.netLength(b, defs, "B");
  assert.notEqual(a2, a1); close(a2.length, 2 * Math.hypot(5, 2), 1e-9); assert.equal(b2, b1, "untouched net keeps its result");
  assert.equal(L.netLength(b, defs, "A", {revision: 7}), a2);
});

test("cached paths match a fresh graph after footprint pad edits and undo", () => {
  const pad = {number: "1", x: 0, y: 0, w: 4, h: .4, shape: "rect", angle: 0};
  const withPad = changes => new Map(defs).set("wide", {footprint: {pads: [{...pad, ...changes}]}});
  const original = withPad({});
  const b = board([
    part("U1", "wide", 0, 0, {"1": "A"}), part("U2", "pad1", 10, 0, {"1": "A"}),
    track("A", "Top", [[1.98, .19], [10, 0]], .1),
    part("V1", "pad1", 0, 5, {"1": "B"}), part("V2", "pad1", 10, 5, {"1": "B"}),
    track("B", "Top", [[0, 5], [10, 5]]),
  ]);
  let revision = 0;
  const unaffected = L.netLength(b, original, "B", {revision});
  const check = (library, unrouted, edit) => {
    const options = {revision: ++revision};
    const cached = L.netLength(b, library, "A", options);
    assert.deepEqual(cached, L.netLength(A.clone(b), library, "A", options), edit);
    assert.equal(cached.unrouted, unrouted, edit);
    assert.equal(L.netLength(b, library, "B", options), unaffected, "other net stays cached");
  };
  check(original, false, "initial path");
  for (const [edit, changes] of [["rotate", {angle: 90}], ["resize", {w: 3.8, h: 1.8}], ["round", {shape: "round"}]]) {
    check(withPad(changes), true, edit);
    check(original, false, "undo " + edit);
  }
});

test("cached paths read current standalone pad layers, terminal labels and pin delay", () => {
  const source = part("U1", "pad1", 0, 0, {"1": "A"}, {pinLengths: {"1": 2}, pinDelays: {"1": 12}});
  const end = {id: id(), kind: "pad", number: "2", net: "A", layer: "Top", x: 10, y: 0, w: 1, h: 1};
  const trace = track("A", "Top", [[0, 0], [10, 0]]);
  const b = board([source, end, trace]);
  let revision = 0;
  const check = edit => {
    const options = {revision: ++revision};
    const cached = L.netLength(b, defs, "A", options);
    assert.deepEqual(cached, L.netLength(A.clone(b), defs, "A", options), edit);
    return cached;
  };
  const original = check("initial path");
  assert.equal(original.mode, "path");
  b.items = [source, {...end, layer: "Bottom"}, trace];
  assert.equal(check("move pad to another layer").unrouted, true);
  b.items = [source, end, trace];
  assert.deepEqual(check("undo pad layer"), original);

  b.items = [{...source, pinDelays: {"1": 22}}, end, trace];
  const newDelay = check("change only pin delay");
  assert.equal(newDelay.length, original.length);
  close(newDelay.delay - original.delay, 10, 1e-9);

  b.items = [{...source, ref: "U3"}, {...end, number: "7"}, trace];
  const renamed = check("rename terminals");
  assert.equal(renamed.from, "U3.1");
  assert.equal(renamed.to, "Pad 7");
});

// ---------------------------------------------------------------- patterns
const STYLES = [["mitered", {}], ["arcs", {}], ["rounded", {}], ["accordion", {sides: 1}], ["accordion", {sides: 2}], ["sawtooth", {}], ["mitered", {miter: 0}], ["accordion", {sides: 2, corner: "round"}]];
test("every style reaches the target within tolerance and keeps its legs a gap apart", () => {
  const seg = {a: [0, 0], b: [40, 0], width: .2};
  for (const [style, extra] of STYLES) for (const add of [0.37, 1.3, 5, 12.7, 23]) {
    const r = L.tune({...seg, length: 40}, {target: 40 + add, style, amplitude: 1.2, maxAmplitude: 3, gap: .3, tolerance: .002, ...extra});
    assert.ok(r.reached, style + JSON.stringify(extra) + " +" + add + " added " + r.added);
    close(polyLen(r.points), 40 + add, .002, style + " length");
    assert.deepEqual(r.points[0], [0, 0]); assert.deepEqual(r.points.at(-1), [40, 0]);
    const s = .5; // gap + width
    assert.ok(selfSpacing(r.points, 2.2 * s) >= s - 1e-6, style + " self spacing " + selfSpacing(r.points, 2.2 * s));
  }
  // Rotated segment: lengths are frame-independent.
  const r = L.tune({a: [3, 4], b: [3 + 30 * Math.cos(1), 4 + 30 * Math.sin(1)], width: .15, length: 30}, {target: 36, style: "rounded"});
  close(polyLen(r.points), 36, .005, "rotated");
});

test("meanders never violate the clearance callback and stop short when space runs out", () => {
  const items = [part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 40, 0, {"1": "S"}), track("S", "Top", [[0, 0], [40, 0]])];
  // Obstacles: another net's track at varying distance above, and vias.
  items.push(track("X", "Top", [[5, 2.2], [15, 2.2], [15, 1.1], [25, 1.1], [25, 3.5], [36, 3.5]]));
  for (let x = 6; x < 36; x += 4.5) items.push(via("Y", x, -1.6 - (x % 3) * .4));
  const b = board(items);
  const segTrack = items[2], clearance = .2, hw = .1;
  const obs = items.slice(3);
  const independent = pts => {
    let min = Infinity;
    for (let i = 1; i < pts.length; i++) for (const o of obs) {
      if (o.kind === "track") for (let k = 1; k < o.points.length; k++) min = Math.min(min, segDist(pts[i - 1], pts[i], o.points[k - 1], o.points[k]) - o.width / 2 - hw);
      else min = Math.min(min, segDist(pts[i - 1], pts[i], [o.x, o.y], [o.x, o.y]) - o.diameter / 2 - hw);
    }
    return min;
  };
  for (const [style, extra] of STYLES) for (const side of [1, -1]) for (const add of [3, 9, 400]) {
    const check = L.clearanceFor(b, defs, {net: "S", layer: "Top", clearance, gap: .3, skip: new Map([[segTrack.id, new Set([0])]])});
    const r = L.tune({a: [0, 0], b: [40, 0], width: .2, length: 40}, {extra: add, style, side, amplitude: 1.5, maxAmplitude: 4, gap: .3, clearanceFn: check, ...extra});
    for (let i = 1; i < r.points.length; i++) {
      const p = r.points[i - 1], q = r.points[i];
      if (p[1] === 0 && q[1] === 0) continue;
      assert.ok(check(p[0], p[1], q[0], q[1], hw), style + " side " + side + " segment " + i + " violates the callback");
    }
    assert.ok(independent(r.points) >= clearance - 1e-6, style + " independent clearance " + independent(r.points));
    if (add === 400) assert.ok(!r.reached && r.shortfall > 0, "reports the shortfall " + style + JSON.stringify(extra) + side + " " + r.added);
  }
});

test("diff-pair tuning keeps the pair gap; skew bumps respect the uncoupled limit", () => {
  const w = .2, d = .35;
  for (const [style, extra] of STYLES.slice(0, 6)) for (const add of [2, 7.5]) {
    const p = {a: [0, 0], b: [40, 0], width: w, length: 40}, n = {a: [0, d], b: [40, d], width: w, length: 40};
    const r = L.tunePair(p, n, {extra: add, style, amplitude: 2, maxAmplitude: 4, gap: .3, side: 1, tolerance: .002, ...extra});
    assert.ok(r.ok);
    close((r.addedP + r.addedN) / 2, add, .01, style + " pair added");
    const gapMin = minBetween(r.p, r.n);
    assert.ok(gapMin >= d - 1e-4, style + " pair spacing " + gapMin);
    assert.deepEqual(r.p[0], [0, 0]); assert.deepEqual(r.n.at(-1), [40, d]);
    // Legs of neighbouring pair turns keep the gap from each other (track edges >= .3).
    const both = [...r.p, ...r.n];
    assert.ok(selfSpacing(r.p, 4) >= w + .3 - 1e-4 || selfSpacing(r.p, 4) >= d - 1e-4, style + " p turns");
    assert.ok(both.length > 10);
  }
  // Staggered and reversed partner.
  const r = L.tunePair({a: [0, 0], b: [40, 0], width: w, length: 40}, {a: [42, -d], b: [3, -d], width: w, length: 39}, {extra: 4, style: "mitered"});
  assert.ok(r.ok); close(polyLen(r.n), 39 + r.addedN, 1e-6); assert.deepEqual(r.n[0], [42, -d]); assert.deepEqual(r.n.at(-1), [3, -d]);
  assert.ok(minBetween(r.p, r.n) >= d - 1e-4);
  // Skew: bumps on the outer side of the shorter track only.
  const sk = L.tuneSkew({a: [0, 0], b: [30, 0], width: w}, 1, {extra: .4, pairGap: .15, maxUncoupled: 6});
  close(sk.added, .4, .01, "skew added");
  assert.ok(sk.uncoupled <= 6 + 1e-9, "uncoupled " + sk.uncoupled);
  assert.ok(sk.points.every(q => q[1] <= 1e-9), "bumps away from the partner");
  assert.ok(minBetween(sk.points, [[0, d], [30, d]]) >= d - 1e-6);
  const none = L.tuneSkew({a: [0, 0], b: [30, 0], width: w}, 1, {extra: .4, pairGap: .15, maxUncoupled: .3});
  assert.equal(none.added, 0); assert.ok(/uncoupled/.test(none.reason));
});

test("interactive session: gauge, keys, commit plan", () => {
  const b = board([part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 30, 0, {"1": "S"}), track("S", "Top", [[0, 0], [30, 0]])]);
  const tr = b.items[2];
  const s = L.begin(b, defs, {trackId: tr.id, at: [2, .5], target: 36, tolerance: .05, style: "mitered", amplitude: 1});
  let prev = 0;
  for (let x = 4; x <= 28; x += 4) { const m = s.move([x, 1]); assert.ok(m.length >= prev - 1e-9); prev = m.length; assert.ok(m.gauge.fraction >= 0 && m.gauge.fraction <= 1); }
  const m = s.move([28, 1]);
  assert.equal(m.gauge.status, "within"); close(m.length, 36, .05);
  assert.ok(m.preview[0].points.every(p => p[1] >= -1e-9), "pattern on the cursor side");
  const amp = s.properties().amplitude; s.key("2"); assert.ok(s.properties().amplitude > amp);
  s.key("1"); s.key("4"); s.key(".");
  assert.ok(s.key("Tab").properties.styles.length >= 5);
  const plan = s.commit();
  assert.equal(plan.modify.length, 1);
  L.applyPlan(b, plan);
  close(L.netLength(b, defs, "S").length, 36, .05);
});

test("pair and skew sessions on a named differential pair", () => {
  const d = .35, b = board([part("U1", "pad1", 0, 0, {"1": "CLK_P"}), part("U2", "pad1", 30, 0, {"1": "CLK_P"}),
    part("U3", "pad1", 0, d + 2, {"1": "CLK_N"}), part("U4", "pad1", 30, d + 2, {"1": "CLK_N"}),
    track("CLK_P", "Top", [[0, 0], [2, 0], [28, 0], [30, 0]]), track("CLK_N", "Top", [[0, d + 2], [2, d], [28, d], [30, d + 2]])]);
  const p = b.items[4], n = b.items[5];
  const s = L.begin(b, defs, {trackId: p.id, at: [3, -.5], pair: true, target: 36, tolerance: .05, style: "rounded", amplitude: 1.5});
  const m = s.move([27, -1]);
  assert.equal(m.preview.length, 2); close(m.length, 36, .06);
  assert.ok(minBetween(m.preview[0].points, m.preview[1].points) >= d - 1e-4, "pair gap kept in the session");
  L.applyPlan(b, s.commit());
  const lp = L.netLength(b, defs, "CLK_P").length, ln = L.netLength(b, defs, "CLK_N").length;
  close((lp + ln) / 2, 36, .06);
  // Now skew: lengthen the shorter one to match the longer.
  const sk = L.begin(b, defs, {trackId: p.id, at: [3, 0], pair: true, skew: true, tolerance: .01});
  const mk = sk.move([27, 0]);
  close(mk.length, Math.max(lp, ln), .01);
  L.applyPlan(b, sk.commit());
  close(L.netLength(b, defs, "CLK_P").length, L.netLength(b, defs, "CLK_N").length, .01, "skew removed");
});

test("matched groups: target from longest, auto-tune all, CSV", () => {
  const items = [];
  const lens = [20, 24, 27.5, 30];
  lens.forEach((len, i) => {
    const y = i * 6;
    items.push(part("A" + i, "pad1", 0, y, {"1": "D" + i}), part("B" + i, "pad1", len, y, {"1": "D" + i}), track("D" + i, "Top", [[0, y], [len, y]]));
  });
  items.push(part("A9", "pad1", 0, 30, {"1": "D9"}), part("B9", "pad1", 50, 30, {"1": "D9"}), track("D9", "Top", [[0, 30], [50, 30]]));
  const b = board(items);
  b.lengthTuning = {version: 1, groups: [{name: "Bus", members: ["D0", "D1", "D2", "D3"], tolerance: .1}], targets: {}};
  let ev = L.evaluate(b, defs).find(g => g.name === "Bus");
  close(ev.target, 30, 1e-9); assert.equal(ev.fails, 3);
  L.setTargetFromLongest(b, defs);
  assert.equal(b.lengthTuning.targets["group:Bus"], 30);
  const res = L.autoTune(b, defs, {style: "mitered", amplitude: 1, gap: .3});
  assert.equal(res.failed.length, 0, JSON.stringify(res.failed)); assert.equal(res.fixed.length, 3);
  L.applyPlan(b, res.plan);
  ev = L.evaluate(b, defs).find(g => g.name === "Bus");
  assert.equal(ev.fails, 0, JSON.stringify(ev.members.map(m => [m.name, m.length, m.status])));
  // Tuned nets keep clear of each other (rows are 6 mm apart, amplitude stays within).
  const t = b.items.filter(i => i.kind === "track");
  for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) assert.ok(minBetween(t[i].points, t[j].points) - .2 >= .2 - 1e-6);
  // A member longer than the target is reported, not "fixed".
  b.lengthTuning.groups[0].members.push("D9");
  const again = L.autoTune(b, defs, {style: "mitered"});
  assert.ok(again.failed.some(f => f.name === "D9" || /Longer/.test(f.reason)) || again.fixed.length > 0);
  const text = L.csv(L.evaluate(b, defs));
  assert.ok(text.startsWith("Group,Member,Kind,Length (mm)"));
  assert.ok(text.split("\n").length >= 6);
});

test("auto-tune keeps differential pairs coupled and removes their skew", () => {
  const d = .35, items = [];
  const pair = (base, y, lp, ln) => {
    items.push(part("TX" + base, "pad1", 0, y, {"1": base + "_P"}), part("RX" + base, "pad1", lp, y, {"1": base + "_P"}),
      part("TXN" + base, "pad1", 0, y + d, {"1": base + "_N"}), part("RXN" + base, "pad1", ln, y + d, {"1": base + "_N"}),
      track(base + "_P", "Top", [[0, y], [lp, y]]), track(base + "_N", "Top", [[0, y + d], [ln, y + d]]));
  };
  pair("L0", 0, 30, 30.4); pair("L1", 8, 25, 25); pair("L2", 16, 34, 34.2);
  const b = board(items);
  b.lengthTuning = {version: 1, groups: [{name: "Lanes", members: ["L0_P", "L0_N", "L1_P", "L1_N", "L2_P", "L2_N"], tolerance: .1, pairTolerance: .02}], targets: {}};
  const g0 = L.evaluate(b, defs)[0];
  assert.equal(g0.pairs.length, 3, "pairs detected from names");
  const res = L.autoTune(b, defs, {style: "mitered", amplitude: 1.5, maxAmplitude: 3, gap: .3});
  assert.equal(res.failed.length, 0, JSON.stringify(res.failed));
  L.applyPlan(b, res.plan);
  const g = L.evaluate(b, defs)[0];
  assert.equal(g.fails, 0, JSON.stringify(g.members.map(m => [m.name, m.length, m.status, m.note])));
  for (const base of ["L0", "L1", "L2"]) {
    const P = b.items.find(i => i.kind === "track" && i.net === base + "_P"), N = b.items.find(i => i.kind === "track" && i.net === base + "_N");
    assert.ok(minBetween(P.points, N.points) >= d - 1e-4, base + " pair gap " + minBetween(P.points, N.points));
  }
});

test("tuning honours keep-out restrictions like the router: only keep-outs that restrict tracks stop meanders", () => {
  // Keep-outs fill the space beside the tuned copper. Restricted to vias they let the meanders through
  // (Altium: an object-specific keep-out blocks only the objects it names); restricted to tracks or
  // to all objects they stop them.
  const fence = (restrict, y0, y1) => ({id: id(), kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0,
    points: [[-3, y0], [33, y0], [33, y1], [-3, y1]], ...(restrict == null ? {} : {keepoutRestrictions: restrict})});
  const B = A.keepoutBits;
  // The same fences as keep-out shapes of a footprint placed at the origin.
  const placed = (where, ...shapes) => {
    if (where === "board") return shapes;
    const def = {id: id(), name: "KO", footprint: {shapes, pads: []}};
    defs.set(def.id, def);
    return [part("KO" + def.id, def.id, 0, 0, {})];
  };
  for (const where of ["board", "footprint"]) for (const [what, restrict, tunes] of [["vias only", B.via, true], ["tracks", B.track, false], ["all objects", null, false]]) {
    const label = where + " keep-out, " + what;
    const single = board([part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 30, 0, {"1": "S"}), track("S", "Top", [[0, 0], [30, 0]]),
      part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 36, 20, {"1": "REF"}), track("REF", "Top", [[0, 20], [36, 20]]),
      ...placed(where, fence(restrict, .2, 8), fence(restrict, -8, -.2))]);
    single.lengthTuning = {version: 1, groups: [{name: "G", members: ["S", "REF"], tolerance: .1}], targets: {}};
    const r = L.autoTune(single, defs, {style: "mitered", amplitude: 1.5, maxAmplitude: 3, gap: .3});
    L.applyPlan(single, r.plan);
    const s = L.evaluate(single, defs)[0].members.find(m => m.name === "S");
    assert.equal(s.status === "pass", tunes, label + ": single net " + JSON.stringify([s.length, s.status, r.failed]));
    const d = .35, pair = board([part("TX", "pad1", 0, 0, {"1": "L_P"}), part("RX", "pad1", 30, 0, {"1": "L_P"}), part("TXN", "pad1", 0, d, {"1": "L_N"}), part("RXN", "pad1", 30, d, {"1": "L_N"}),
      track("L_P", "Top", [[0, 0], [30, 0]]), track("L_N", "Top", [[0, d], [30, d]]),
      part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 36, 20, {"1": "REF"}), track("REF", "Top", [[0, 20], [36, 20]]),
      ...placed(where, fence(restrict, d + .2, 8), fence(restrict, -8, -.2))]);
    pair.lengthTuning = {version: 1, groups: [{name: "G", members: ["L_P", "L_N", "REF"], tolerance: .1, pairTolerance: .02}], targets: {}};
    const rp = L.autoTune(pair, defs, {style: "mitered", amplitude: 1.5, maxAmplitude: 3, gap: .3});
    L.applyPlan(pair, rp.plan);
    const g = L.evaluate(pair, defs)[0];
    assert.equal(g.pairs.length, 1, "the pair is detected");
    assert.equal(g.members.filter(m => m.name !== "REF").every(m => m.status === "pass"), tunes, label + ": pair " + JSON.stringify(g.members.map(m => [m.name, m.length, m.status])));
  }
});

test("sawtooth rounding: 0–50 % in 5 % steps, still reaches the target", () => {
  assert.equal(L.roundingOf(23), 25); assert.equal(L.roundingOf(70), 50); assert.equal(L.roundingOf(-3), 0);
  const seg = {a: [0, 0], b: [20, 0], width: .2};
  const sharp = L.tune(seg, {style: "sawtooth", extra: 3, amplitude: 1, gap: .4}), round = L.tune(seg, {style: "sawtooth", extra: 3, amplitude: 1, gap: .4, rounding: 50});
  assert.ok(sharp.reached && round.reached, sharp.added + " " + round.added);
  assert.ok(round.points.length > sharp.points.length + 4, "arcs at the tooth corners");
  // No interior corner sharper than the arc step once rounded.
  let maxTurn = 0;
  for (let i = 1; i < round.local.length - 1; i++) {
    const a = round.local[i - 1], b = round.local[i], c = round.local[i + 1];
    const t = Math.abs(Math.atan2((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]), (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])));
    maxTurn = Math.max(maxTurn, t);
  }
  assert.ok(maxTurn < Math.PI / 6, "smooth teeth " + maxTurn);
  const b = board([part("A", "pad1", 0, 0, {"1": "S"}), part("B", "pad1", 20, 0, {"1": "S"}), track("S", "Top", [[0, 0], [20, 0]])]);
  const s = L.begin(b, defs, {net: "S", at: [5, 0], target: 22, style: "sawtooth", rounding: 30});
  assert.equal(s.properties().rounding, 30);
  assert.equal(s.properties().roundings.length, 11);
  s.key("]"); assert.equal(s.properties().rounding, 35);
  assert.equal(s.set({rounding: 12}).gauge.rounding, 10);
});

// A coupled pair with two opposite 90° bends: zero total skew, but 2·pitch of phase error between them.
function phasePair() {
  const d = .4, c = [[0, 0], [20, 0], [20, 20], [40, 20]];
  const P = L.offset(c, d / 2), N = L.offset(c, -d / 2);
  const items = [part("A", "pad1", P[0][0], P[0][1], {"1": "PH_P"}), part("B", "pad1", P.at(-1)[0], P.at(-1)[1], {"1": "PH_P"}),
    part("C", "pad1", N[0][0], N[0][1], {"1": "PH_N"}), part("D", "pad1", N.at(-1)[0], N.at(-1)[1], {"1": "PH_N"}),
    track("PH_P", "Top", P), track("PH_N", "Top", N)];
  const b = board(items);
  b.lengthTuning = {version: 1, groups: [{name: "Phase", members: ["PH_P", "PH_N"], tolerance: .1, pairTolerance: .02}], targets: {}};
  return {b, d};
}
test("static phase matching compensates skew near each bend, not only at one end", () => {
  const {b, d} = phasePair();
  const before = L.phaseNets({...b, items: b.items.map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)}, defs, L.obstacles(b, defs), "PH_P", "PH_N", {tolerance: .05, maxIter: 0});
  assert.ok(before.maxError > .7, "phase error between the bends " + before.maxError);
  const plain = L.autoTune(b, defs, {style: "mitered"});
  assert.equal(plain.plan.modify.length, 0, "total skew is zero, so plain auto-tune does nothing");
  const res = L.autoTune(b, defs, {style: "mitered", phase: {tolerance: .05, distance: 4}});
  const ph = res.phase[0];
  assert.ok(ph && ph.bumps >= 2 && ph.ok, JSON.stringify(ph && {...ph, markers: undefined}));
  // Each compensation sits within the distance of the bend that caused it.
  for (const m of ph.markers) assert.ok(Math.min(hyp(m.at, [20, 0]), hyp(m.at, [20, 20])) <= 4 + 1, "near a bend " + m.at);
  L.applyPlan(b, res.plan);
  const P = b.items.find(i => i.kind === "track" && i.net === "PH_P"), N = b.items.find(i => i.kind === "track" && i.net === "PH_N");
  assert.ok(minBetween(P.points, N.points) >= d - 1e-4, "bumps go away from the partner " + minBetween(P.points, N.points));
  // Phase just before each bend and at the end, measured independently.
  const arcTo = (pts, q) => { let best = Infinity, at = 0, s = 0; for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], c = pts[i], l = hyp(a, c), t = l ? Math.max(0, Math.min(1, ((q[0] - a[0]) * (c[0] - a[0]) + (q[1] - a[1]) * (c[1] - a[1])) / (l * l))) : 0, x = [a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t]; if (hyp(x, q) < best) { best = hyp(x, q); at = s + t * l; } s += l; } return at; };
  const P0 = L.offset([[0, 0], [20, 0], [20, 20], [40, 20]], d / 2);
  for (const q of [[P0[1][0] - .5, P0[1][1]], [P0[2][0], P0[2][1] - .5], P0[3]]) {
    const err = arcTo(P.points, q) - arcTo(N.points, q);
    assert.ok(Math.abs(err) <= .05 + 1e-6 || q === P0[3] && Math.abs(polyLen(P.points) - polyLen(N.points)) <= .05, "phase at " + q + ": " + err);
  }
  close(polyLen(P.points), polyLen(N.points), .05, "total skew stays matched");
});
test("interactive phase tuning: one net, up to the cursor, with a gauge", () => {
  const {b} = phasePair();
  const N = b.items.find(i => i.kind === "track" && i.net === "PH_N"), P = b.items.find(i => i.kind === "track" && i.net === "PH_P");
  const lagFirst = polyLen(N.points.slice(0, 3)) < polyLen(P.points.slice(0, 3)) ? N : P;
  const s = L.begin(b, defs, {phase: true, trackId: lagFirst.id, at: [5, 0], tolerance: .05, distance: 4});
  assert.equal(s.mode, "phase");
  const early = s.move([5, 0]);
  assert.equal(early.preview.length, 0, "nothing to fix before the first bend");
  assert.equal(early.gauge.kind, "phase");
  const mid = s.move([20, 12]);
  assert.equal(mid.preview.length, 1); assert.equal(mid.preview[0].net, lagFirst.net);
  assert.ok(Math.abs(mid.gauge.delta) <= .05 + 1e-6, mid.gauge.text);
  assert.match(mid.gauge.text, /^Phase /);
  assert.ok(mid.sites.length >= 3 && mid.sites.some(x => x.done));
  const end = s.move([38, 20]);
  assert.ok(end.gauge.leads >= 1, "the partner leads after the second bend: " + end.gauge.text);
  const plan = s.commit();
  assert.deepEqual(plan.modify.map(m => m.id), [lagFirst.id]);
  assert.ok(s.overlay() && s.properties().phase);
});

// ---------------------------------------------------------------- benchmarks
function benchBoard() {
  const items = [];
  let n = 0;
  // 500 two-pad nets with 40 tracks and 2 vias each, plus clutter: ~25k objects.
  for (let k = 0; k < 500; k++) {
    const net = "N" + k, x0 = (k % 25) * 14, y0 = Math.floor(k / 25) * 9;
    items.push(part("U" + k, "pad1", x0, y0, {"1": net}), part("V" + k, "pad1", x0 + 12, y0 + 6, {"1": net}));
    let p = [x0, y0];
    for (let s = 0; s < 40; s++) {
      const layer = s < 13 ? "Top" : s < 27 ? "Inner 1" : "Bottom";
      const q = s === 39 ? [x0 + 12, y0 + 6] : [x0 + .3 * (s + 1), y0 + (s % 2 ? .15 * s : .15 * s)];
      items.push({id: "t" + (n++), kind: "track", net, layer, width: .15, points: [p, q]});
      if (s === 12 || s === 26) items.push({id: "v" + (n++), kind: "via", net, x: q[0], y: q[1], diameter: .45, drill: .2});
      p = q;
    }
  }
  while (items.length < 25000) items.push({id: "g" + (n++), kind: "via", net: "GND", x: (n % 350), y: 200 + (n % 97), diameter: .45, drill: .2});
  return board(items);
}
if (bench) {
  const b = benchBoard();
  console.log("bench board: " + b.items.length + " objects");
  let t = now(); const cold = L.lengths(b, defs, {revision: 1}); const coldMs = now() - t;
  t = now(); L.lengths(b, defs, {revision: 1}); const warmRev = now() - t;
  t = now(); L.lengths(b, defs); const warmScan = now() - t;
  b.items[5].points = [b.items[5].points[0], [b.items[5].points[1][0] + .01, b.items[5].points[1][1]]];
  t = now(); L.lengths(b, defs, {revision: 2}); const oneEdit = now() - t;
  console.log("lengths cold " + coldMs.toFixed(1) + " ms (" + cold.size + " nets), warm same revision " + warmRev.toFixed(2) + " ms, warm rescan " + warmScan.toFixed(1) + " ms, after one-net edit " + oneEdit.toFixed(1) + " ms");
  const seg = {a: [0, 0], b: [40, 0], width: .2, length: 40};
  for (const [style, extra] of STYLES.slice(0, 6)) {
    let worst = 0, total = 0;
    for (let i = 0; i < 50; i++) { t = now(); L.tune(seg, {extra: 3 + i * .3, style, ...extra}); const ms = now() - t; worst = Math.max(worst, ms); total += ms; }
    console.log("tune " + style + JSON.stringify(extra) + ": mean " + (total / 50).toFixed(3) + " ms, worst " + worst.toFixed(3) + " ms");
  }
  // Session on the big board (local obstacle index) and per-move cost.
  const tr = b.items.find(i => i.kind === "track" && i.net === "N250");
  t = now(); const s = L.begin(b, defs, {trackId: tr.id, at: tr.points[0], target: L.netLength(b, defs, "N250").length + 2, revision: 2}); const beginMs = now() - t;
  let worst = 0; for (let i = 0; i < 40; i++) { t = now(); s.move([tr.points[0][0] + i * .01, tr.points[0][1] + 1]); worst = Math.max(worst, now() - t); }
  const big = board([part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 60, 0, {"1": "S"}), track("S", "Top", [[0, 0], [60, 0]]),
    ...Array.from({length: 4000}, (_, i) => ({id: "o" + i, kind: "via", net: "X", x: (i % 200) * .9 - 20, y: 3 + Math.floor(i / 200) * .9, diameter: .45, drill: .2}))]);
  const s2 = L.begin(big, defs, {trackId: big.items[2].id, at: [1, .5], target: 75, amplitude: 1.5, maxAmplitude: 2.5});
  let worst2 = 0; for (let x = 2; x < 59; x += .5) { t = now(); s2.move([x, .8]); worst2 = Math.max(worst2, now() - t); }
  const comb = board([]);
  for (let i = 0; i < 3000; i++) comb.items.push(track("GND", "Top", [[i * .5, 0], [i * .5 + .5, 0]], .3), track("GND", "Top", [[i * .5 + .25, 5], [i * .5 + .25, 0]], .3));
  t = now(); L.netLength(comb, defs, "GND"); const combMs = now() - t;
  const bus = board([]), members = [];
  for (let i = 0; i < 64; i++) {
    const y = i * 2.2, len = 30 + (i * 7) % 13;
    bus.items.push(part("A" + i, "pad1", 0, y, {"1": "B" + i}), part("Z" + i, "pad1", len, y, {"1": "B" + i}), track("B" + i, "Top", [[0, y], [len, y]], .15));
    members.push("B" + i);
  }
  bus.lengthTuning = {version: 1, groups: [{name: "DDR", members, tolerance: .05}], targets: {}};
  t = now(); const tuned = L.autoTune(bus, defs, {style: "mitered", amplitude: .7, maxAmplitude: .8, gap: .25}); const autoMs = now() - t;
  L.applyPlan(bus, tuned.plan);
  const fails = L.evaluate(bus, defs).find(g => g.name === "DDR").fails;
  console.log("6000-segment comb net (T junctions): " + combMs.toFixed(1) + " ms; auto-tune 64-net bus at 2.2 mm pitch: " + autoMs.toFixed(1) + " ms, " + tuned.fixed.length + " fixed, " + fails + " failing after");
  console.log("session begin " + beginMs.toFixed(1) + " ms on 25k objects; move worst " + worst.toFixed(2) + " ms; 60 mm drag among 4000 vias: worst move " + worst2.toFixed(2) + " ms");
}
test("a differential pair's members are timed in odd mode (its gap and profile)", () => {
  require("../../app/packages/drc/rules.js"); require("../../app/packages/pcb-stackup/stackup.js"); require("../../app/packages/impedance/impedance.js");
  const p = A.project("Odd", WaffleParts.catalogue), b = p.documents.find(d => d.kind === "pcb"), D = new Map(p.library.map(d => [d.id, d]));
  const tr = (id, net, y) => ({id, kind: "track", net, layer: "Top", width: .15, points: [[0, y], [20, y]]});
  b.items = [tr("a", "D_P", 0), tr("b", "D_N", .3), tr("c", "X", 5)]; A.validate(p);
  const se = L.netLength(b, D, "X").delay;
  close(L.netLength(b, D, "D_P").delay, se, 1e-9, "not a pair yet: single-ended");
  globalThis.WaffleSignals.edit(p, st => { st.signals.push({id: "d", name: "D", kind: "diff", legs: [{polarity: 1, nets: ["D_P"]}, {polarity: -1, nets: ["D_N"]}]}); });
  const gap = g => { const set = JSON.parse(JSON.stringify(WaffleRules.stored(b, p))), r = set.list.find(x => x.type === "diffPairsRouting"); r.gapPreferred = r.gapMin = g; if (r.gapMax != null && r.gapMax < g) r.gapMax = g; WaffleRules.store(b, p, set); };
  gap(.15);
  const odd = L.netLength(b, D, "D_P").delay;
  assert.ok(odd < se - 1, "odd mode is faster on a microstrip: " + odd + " < " + se);
  close(L.netLength(b, D, "D_N").delay, odd, 1e-9, "both members");
  close(L.netLength(b, D, "X").delay, se, 1e-9, "other nets keep their delay");
  gap(.5);
  assert.ok(Math.abs(L.netLength(b, D, "D_P").delay - odd) > .1, "a gap edit re-times the pair");
});
test("tuning uses a placed copper row for contact and clearance", () => {
  const localDef={id:"G17",footprint:{shapes:[],pads:[]}}, lib=new Map([...defs,[localDef.id,localDef]]);
  const source=part("U1",localDef.id,F4.part.x,F4.part.y,{"1":"T"},{angle:F4.part.angle,mirror:true});
  const end=part("U2","pad1",-8,-5,{"1":"T"});
  // An uninterrupted subordinate chain exceeds the vertex-grid cutoff.
  const tail=[[-8,-5],...Array.from({length:49},(_,k)=>[-8-(k+1)*.1,-5])];
  function probe(pad,local,row,connected,label,obstacle=connected,layer="Top"){
    const target=mirroredLandPoint(local,row), anchor=mirroredLandPoint([local[0]+.7,local[1]+.5],row);
    localDef.footprint.pads=[{...F4.pad,number:"1",layer:"Top",drill:0,...pad}];
    const d=board([source,{...end,layer},track("T",layer,[target,[-8,-5]],.04),track("T",layer,tail,.04)]);
    d.stackup=WaffleStackup.build(Array(4).fill("Signal"));
    const result=L.netLength(d,lib,"T");
    assert.equal(result.mode,connected?"path":"total",label+" electrical contact");
    assert.equal(result.unrouted,!connected,label+" pad-to-pad path");
    const clear=L.clearanceFor(d,lib,{layer,net:"PROBE",skip:new Map(d.items.slice(2).map(t=>[t.id,new Set(t.points.slice(1).map((_,i)=>i))]))});
    assert.equal(clear(...anchor,...target,.003),!obstacle,label+" clearance obstacle");
    return d;
  }
  for(const {shape,poly,point,inside} of landContacts)
    probe({shape,poly,w:F5.w,h:F5.h,roundrectRadiusRatio:F5.radiusRatio},point,{},inside,shape,true);
  const pad={layer:"Multi",stackMode:"full",padStack:{Top:{...mirroredTopRow},Mid:{w:.4,h:.6},"Inner 2":{w:.92,h:.88}}};
  const editable=probe(pad,[.53,.64],mirroredTopRow,true,"width-only shifted Top row");
  const authored=localDef.footprint.pads[0], row=authored.padStack.Top;
  const initial=L.netLength(editable,lib,"T",{revision:1});
  row.w=.8;
  assert.equal(L.netLength(editable,lib,"T",{revision:2}).mode,"total","row-only width edit invalidates path");
  row.w=mirroredTopRow.w;
  assert.deepEqual(L.netLength(editable,lib,"T",{revision:3}),initial,"restoring only the row restores the path");
  probe(pad,[.62,.64],mirroredTopRow,false,"outside narrow Top row",true);
  probe(pad,[.75,.22],{},false,"unshifted nominal anchor");
  probe(pad,[.43,.28],{},true,"explicit Inner 2 row",true,"Inner 2");
  probe(pad,[.43,.28],{},false,"Mid fallback on Inner 1",false,"Inner 1");
  probe({...pad,padStack:{Top:{w:0}}},[.75,.22],{},false,"explicit zero");
  probe(pad,[.556,.3],mirroredTopRow,true,"track edge reaches the land");
  probe(pad,[.57,.3],mirroredTopRow,false,"track electrical allowance ends",true);
});

test("parametric meanders: store, detect staleness, retune up/down/collapse, and remove", () => {
  const b = board([
    part("U1", "pad1", 0, 0, {"1": "SIG"}), part("U2", "pad1", 30, 0, {"1": "SIG"}),
    track("SIG", "Top", [[0, 0], [30, 0]])
  ]);
  const tr = b.items[2];
  const r1 = L.tuneNet(b, defs, "SIG", {target: 36, style: "accordion", amplitude: 1.0, gap: 0.3});
  assert.ok(r1.ok && r1.plan.meanders.set.length === 1);
  L.applyPlan(b, r1.plan);
  assert.equal(L.meanders(b).length, 1);
  const m0 = L.meanders(b)[0];
  assert.equal(m0.kind, "single");
  assert.equal(m0.source.origin, "waffle");
  assert.equal(m0.source.trackId, tr.id);
  assert.deepEqual(m0.source.a, [0, 0]);
  assert.deepEqual(m0.source.b, [30, 0]);
  assert.equal(L.meanderOfItem(b, tr), m0.id);
  assert.equal(L.meanderOfSelection(b, [tr.id]), m0.id);
  assert.equal(L.meanderStatus(b, defs)[0].stale, false);
  close(L.netLength(b, defs, "SIG").length, 36, .02);

  // Manual edit to the track marks the meander stale.
  const savedPts = tr.points.map(p => [...p]);
  tr.points[2][1] += 0.5;
  assert.equal(L.meanderStatus(b, defs)[0].stale, true);
  tr.points = savedPts;
  assert.equal(L.meanderStatus(b, defs)[0].stale, false);

  // Retune to a larger target and different style/sides without stacking meanders.
  const r2 = L.retune(b, defs, [m0.id], {target: 40, style: "accordion", sides: 2, amplitude: 1.2, gap: 0.35});
  assert.equal(r2.failed.length, 0);
  L.applyPlan(b, r2);
  assert.equal(L.meanders(b).length, 1, "reuses existing meander definition");
  assert.equal(L.meanders(b)[0].id, m0.id);
  assert.equal(L.meanders(b)[0].params.sides, 2);
  assert.equal(L.meanderStatus(b, defs)[0].stale, false);
  close(L.netLength(b, defs, "SIG").length, 40, .02);

  // Shrink target from 40 mm down to 33 mm cleanly.
  const r3 = L.retune(b, defs, [m0.id], {target: 33});
  assert.equal(r3.failed.length, 0);
  L.applyPlan(b, r3);
  close(L.netLength(b, defs, "SIG").length, 33, .02);

  // Collapse target below baseline (28 mm < 30 mm) restores straight baseline and removes definition.
  const r4 = L.retune(b, defs, [m0.id], {target: 28});
  assert.equal(r4.failed.length, 0);
  assert.deepEqual(r4.meanders.remove, [m0.id]);
  L.applyPlan(b, r4);
  assert.equal(L.meanders(b).length, 0);
  assert.deepEqual(tr.points, [[0, 0], [30, 0]]);

  // Interactive begin() stores meander and re-editing it updates in-place.
  const s1 = L.begin(b, defs, {trackId: tr.id, at: [2, .5], target: 35, style: "accordion", amplitude: 1.5});
  s1.move([28, 1]);
  L.applyPlan(b, s1.commit());
  assert.equal(L.meanders(b).length, 1);
  const mid = L.meanders(b)[0].id;
  close(L.netLength(b, defs, "SIG").length, 35, .05);
  const s2 = L.begin(b, defs, {trackId: tr.id, at: tr.points[2], target: 38});
  s2.move([28, 1]);
  L.applyPlan(b, s2.commit());
  assert.equal(L.meanders(b).length, 1);
  assert.equal(L.meanders(b)[0].id, mid);
  close(L.netLength(b, defs, "SIG").length, 38, .05);

  // Explicit removal restores straight baseline.
  L.applyPlan(b, L.removeMeanderPlan(b, [mid]));
  assert.equal(L.meanders(b).length, 0);
  assert.deepEqual(tr.points, [[0, 0], [30, 0]]);
});

test("autoTune stores and retunes group meanders on target raise and shrink", () => {
  const d = .35;
  const b = board([
    part("A0", "pad1", 0, 0, {"1": "D0"}), part("B0", "pad1", 20, 0, {"1": "D0"}), track("D0", "Top", [[0, 0], [20, 0]]),
    part("A1", "pad1", 0, 8, {"1": "D1"}), part("B1", "pad1", 30, 8, {"1": "D1"}), track("D1", "Top", [[0, 8], [30, 8]]),
    part("P1", "pad1", 0, 16, {"1": "CLK_P"}), part("P2", "pad1", 24, 16, {"1": "CLK_P"}), track("CLK_P", "Top", [[0, 16], [24, 16]]),
    part("N1", "pad1", 0, 16 + d, {"1": "CLK_N"}), part("N2", "pad1", 24, 16 + d, {"1": "CLK_N"}), track("CLK_N", "Top", [[0, 16 + d], [24, 16 + d]])
  ]);
  b.lengthTuning = {version: 1, groups: [{name: "Bus", members: ["D0", "D1", "CLK_P", "CLK_N"], tolerance: .1, pairTolerance: .02}], targets: {}};

  const first = L.autoTune(b, defs, {style: "accordion", amplitude: 1.2, maxAmplitude: 2.5, gap: .3});
  assert.equal(first.failed.length, 0, JSON.stringify(first.failed));
  L.applyPlan(b, first.plan);
  assert.ok(L.meanders(b).some(m => m.kind === "single" && m.net === "D0"));
  assert.ok(L.meanders(b).some(m => m.kind === "pair" && m.net === "CLK_P"));
  close(L.netLength(b, defs, "D0").length, 30, .1);
  close(L.netLength(b, defs, "CLK_P").length, 30, .1);

  // Raise explicit target to 33 mm -> retunes both D0 and pair CLK_P/N without stacking.
  b.lengthTuning.targets["group:Bus"] = 33;
  const raised = L.autoTune(b, defs, {style: "accordion", amplitude: 1.2, maxAmplitude: 2.5, gap: .3});
  assert.equal(raised.failed.length, 0, JSON.stringify(raised.failed));
  L.applyPlan(b, raised.plan);
  close(L.netLength(b, defs, "D0").length, 33, .1);
  close(L.netLength(b, defs, "CLK_P").length, 33, .1);
  close(L.netLength(b, defs, "CLK_N").length, 33, .1);

  // Shrink explicit target to 26 mm -> D0 shrinks from 33 to 26 cleanly; CLK_P/N shrinks to 26 cleanly!
  b.lengthTuning.targets["group:Bus"] = 26;
  b.items.find(i => i.net === "D1" && i.kind === "track").points = [[0, 8], [26, 8]];
  b.items.find(i => i.ref === "B1").x = 26;
  L.invalidate(b);
  const shrunk = L.autoTune(b, defs, {style: "accordion", amplitude: 1.2, maxAmplitude: 2.5, gap: .3});
  assert.equal(shrunk.failed.length, 0, JSON.stringify(shrunk.failed));
  L.applyPlan(b, shrunk.plan);
  close(L.netLength(b, defs, "D0").length, 26, .1);
  close(L.netLength(b, defs, "CLK_P").length, 26, .1);
});

test("retune failure is atomic and autoTune removes stripped waffle pair meander when retune falls back to another segment", () => {
  // 1. Atomic failed retune preserves copper and meander definition
  const b1 = board([
    part("A", "pad1", 0, 0, {"1": "SIG"}), part("B", "pad1", 30, 0, {"1": "SIG"}),
    track("SIG", "Top", [[0, 0], [30, 0]])
  ]);
  const init = L.tuneNet(b1, defs, "SIG", {target: 35, style: "accordion", amplitude: 1.5, gap: .3});
  assert.equal(init.ok, true);
  L.applyPlan(b1, init.plan);
  const mSingle = L.meanders(b1)[0];
  const pointsBefore = JSON.parse(JSON.stringify(b1.items.find(i => i.id === mSingle.source.trackId).points));

  b1.items.push(
    track("OBS", "Top", [[2, .5], [28, .5]], .4),
    track("OBS", "Top", [[2, -.5], [28, -.5]], .4)
  );
  L.invalidate(b1);
  const failedRetune = L.retune(b1, defs, [mSingle.id], {target: 38, amplitude: 1.5});
  assert.equal(failedRetune.failed.length, 1);
  assert.equal(failedRetune.add.length, 0);
  assert.equal(failedRetune.remove.length, 0);
  assert.equal(failedRetune.modify.length, 0);
  assert.equal(failedRetune.meanders.set.length, 0);
  assert.equal(failedRetune.meanders.remove.length, 0);
  assert.deepEqual(b1.items.find(i => i.id === mSingle.source.trackId).points, pointsBefore);
  assert.equal(L.meanders(b1).length, 1);

  // 2. Waffle pair meander: first coupled segment becomes obstructed -> autoTune tunes second segment and removes old meander id (no orphan)
  const d = .35;
  const b2 = board([
    part("P1", "pad1", 0, 0, {"1": "CLK_P"}), part("P2", "pad1", 36, 0, {"1": "CLK_P"}),
    part("N1", "pad1", 0, d, {"1": "CLK_N"}), part("N2", "pad1", 36, d, {"1": "CLK_N"}),
    // Segment 1 (x=0..18), corner/jog, Segment 2 (x=18..36, y=12)
    track("CLK_P", "Top", [[0, 0], [18, 0]]),
    track("CLK_P", "Top", [[18, 0], [18, 12]]),
    track("CLK_P", "Top", [[18, 12], [36, 12]]),
    track("CLK_N", "Top", [[0, d], [18 - d, d]]),
    track("CLK_N", "Top", [[18 - d, d], [18 - d, 12 + d]]),
    track("CLK_N", "Top", [[18 - d, 12 + d], [36, 12 + d]])
  ]);
  b2.items[b2.items.findIndex(i => i.ref === "P2")].y = 12;
  b2.items[b2.items.findIndex(i => i.ref === "N2")].y = 12 + d;
  b2.lengthTuning = {version: 1, groups: [{name: "DP", members: ["CLK_P", "CLK_N"], tolerance: .1, pairTolerance: .02}], targets: {"group:DP": 53}};

  const pairInit = L.autoTune(b2, defs, {style: "accordion", amplitude: 1.2, maxAmplitude: 2.5, gap: .3});
  assert.equal(pairInit.failed.length, 0, JSON.stringify(pairInit.failed));
  L.applyPlan(b2, pairInit.plan);
  const oldPair = L.meanders(b2).find(m => m.kind === "pair");
  assert.ok(oldPair);
  const oldAnchorY = oldPair.source.a[1];

  // Block the segment where oldPair sits so retuneOneOnShadow cannot regenerate there, while the other segment remains clear
  const blockY = oldAnchorY < 6 ? [0, d] : [12, 12 + d];
  const blockX = oldAnchorY < 6 ? [1, 16] : [20, 34];
  b2.items.push(
    track("OBS", "Top", [[blockX[0], blockY[0] - .5], [blockX[1], blockY[0] - .5]], .4),
    track("OBS", "Top", [[blockX[0], blockY[1] + .5], [blockX[1], blockY[1] + .5]], .4)
  );
  b2.lengthTuning.targets["group:DP"] = 55;
  L.invalidate(b2);

  const pairFallback = L.autoTune(b2, defs, {style: "accordion", amplitude: 1.2, maxAmplitude: 2.5, gap: .3});
  assert.equal(pairFallback.failed.length, 0, JSON.stringify(pairFallback.failed));
  L.applyPlan(b2, pairFallback.plan);
  const pairAfter = L.meanders(b2).filter(m => m.kind === "pair");
  assert.equal(pairAfter.length, 1, "no orphaned waffle pair meander remains after fallback retune");
  assert.notEqual(pairAfter[0].id, oldPair.id);
  close(L.netLength(b2, defs, "CLK_P").length, 55, .15);
  close(L.netLength(b2, defs, "CLK_N").length, 55, .15);
});

test("stripMeanderOnShadow validates partner segment before mutating primary track", () => {
  const b = board([
    part("P1", "pad1", 0, 0, {"1": "DP_P"}), part("P2", "pad1", 20, 0, {"1": "DP_P"}),
    part("N1", "pad1", 0, .35, {"1": "DP_N"}), part("N2", "pad1", 20, .35, {"1": "DP_N"}),
    part("S1", "pad1", 0, 10, {"1": "SIG"}), part("S2", "pad1", 20, 10, {"1": "SIG"}),
    track("DP_P", "Top", [[0, 0], [20, 0]]),
    track("DP_N", "Top", [[0, .35], [20, .35]]),
    track("SIG", "Top", [[0, 10], [20, 10]])
  ]);
  b.lengthTuning = {version: 1, groups: [{name: "DP", members: ["DP_P", "DP_N"], tolerance: .1, pairTolerance: .02}], targets: {"group:DP": 24}};
  const r = L.autoTune(b, defs, {style: "accordion", amplitude: 1.2, gap: .3});
  assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
  L.applyPlan(b, r.plan);
  const m = L.meanders(b).find(x => x.kind === "pair");
  assert.ok(m);
  const primary = b.items.find(i => i.id === m.source.trackId);
  const primaryPts = JSON.parse(JSON.stringify(primary.points));
  // Delete partner track so partner lookup fails during autoTune strip while another net (SIG) still tunes cleanly.
  b.items.splice(b.items.findIndex(i => i.id === m.source.partnerTrackId), 1);
  b.lengthTuning.targets = {"group:DP": 25, SIG: 24};
  L.invalidate(b);
  const res = L.autoTune(b, defs, {style: "accordion", amplitude: 1.2, gap: .3});
  L.applyPlan(b, res.plan);
  assert.deepEqual(b.items.find(i => i.id === primary.id).points, primaryPts);
});

test("a keep-out in a part's chosen alternate footprint stops the meanders the DRC would flag", () => {
  const ko = (y0, y1) => ({kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: [[-3, y0], [33, y0], [33, y1], [-3, y1]]});
  const plain = {name: "Plain", pads: [], shapes: []}, fenced = {name: "Fenced", pads: [], shapes: [ko(.2, 8), ko(-8, -.2)]};
  const def = {id: id(), name: "F", footprint: plain, footprints: [plain, fenced]};
  defs.set(def.id, def);
  const b = board([part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 30, 0, {"1": "S"}), track("S", "Top", [[0, 0], [30, 0]]),
    part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 36, 20, {"1": "REF"}), track("REF", "Top", [[0, 20], [36, 20]]),
    part("F1", def.id, 0, 0, {}, {footprintName: "Fenced"})]);
  b.lengthTuning = {version: 1, groups: [{name: "G", members: ["S", "REF"], tolerance: .1}], targets: {}};
  const r = L.autoTune(b, defs, {style: "mitered", amplitude: 1.5, maxAmplitude: 3, gap: .3});
  L.applyPlan(b, r.plan);
  const s = L.evaluate(b, defs)[0].members.find(m => m.name === "S");
  assert.notEqual(s.status, "pass", "the tuner keeps out of the drawn footprint's keep-out " + JSON.stringify([s.length, s.status]));
  assert.ok(Math.abs(s.length - 30) < 1e-6, "S keeps its straight route");
});

test("a plan applied with the caller's index equals one applied by reading the list", () => {
  // Seeded random plans (changes, removals, additions) on boards of 40 and 900 objects; a plan whose
  // removals the index does not hold falls back to the pass over the list.
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
  for (const size of [40, 900]) for (let round = 0; round < 60; round++) {
    const items = [];
    for (let i = 0; i < size; i++) items.push({id: "t" + i, kind: "track", net: "N" + (i % 7), layer: "Top", width: .2, points: [[i, 0], [i, 1]]});
    const ids = items.map(i => i.id), pick = () => ids[rnd(ids.length)];
    const plan = {modify: [], remove: [], add: []};
    for (let k = rnd(4); k--;) plan.modify.push({id: pick(), set: {width: .1 + rnd(5) / 10}});
    for (let k = rnd(round % 3 ? 5 : 40); k--;) plan.remove.push(pick());
    if (round % 7 === 0) plan.remove.push("absent");
    for (let k = rnd(3); k--;) plan.add.push({id: "n" + round + "_" + k, kind: "track", net: "N1", layer: "Top", width: .2, points: [[0, 0], [1, 1]]});
    // What the plan means, worked out plainly.
    const gone = new Set(plan.remove), want = {items: JSON.parse(JSON.stringify(items)).filter(i => !gone.has(i.id))};
    for (const m of plan.modify) { const i = want.items.find(x => x.id === m.id); if (i) Object.assign(i, m.set); }
    want.items.push(...JSON.parse(JSON.stringify(plan.add)));
    const a = {items: JSON.parse(JSON.stringify(items))}, b = {items: JSON.parse(JSON.stringify(items))};
    L.applyPlan(a, plan);
    L.applyPlan(b, plan, {byId: new Map(b.items.map(i => [i.id, i]))});
    assert.equal(JSON.stringify(a), JSON.stringify(want), size + " objects, round " + round + ", by reading the list");
    assert.equal(JSON.stringify(b), JSON.stringify(want), size + " objects, round " + round + ", with the index");
  }
});

test("autoTune honours Format-2 project.rules clearances instead of falling back to defaults", () => {
  const b = board([
    part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 25, 0, {"1": "S"}),
    track("S", "Top", [[0, 0], [25, 0]], .2),
    part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 33, 20, {"1": "REF"}),
    track("REF", "Top", [[0, 20], [33, 20]], .2),
    track("AGGR", "Top", [[2, 2.2], [23, 2.2]], .2),
    track("AGGR", "Top", [[2, -2.2], [23, -2.2]], .2)
  ]);
  delete b.rules;
  b.id = "f2-board";
  b.lengthTuning = {version: 1, groups: [{name: "F2", members: ["S", "REF"], tolerance: .1}], targets: {}};
  const project = {
    id: "f2-proj", name: "F2", documents: [b], library: [...defs.values()],
    rules: {version: 3, units: "mm", list: [
      {id: "clr-wide", type: "clearance", name: "Wide", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}}
    ]}
  };
  const r = L.autoTune(b, defs, {project, style: "accordion", amplitude: 1.6, maxAmplitude: 1.8, gap: .3});
  L.applyPlan(b, r.plan);
  const tr = b.items.find(i => i.kind === "track" && i.net === "S");
  const maxY = Math.max(...tr.points.map(p => Math.abs(p[1])));
  // AGGR center at y = +-2.2 (hw=0.1), S hw=0.1, required clearance=1.5 -> max |y| <= 2.2 - 0.1 - 0.1 - 1.5 = 0.5
  assert.ok(maxY <= 0.5 + 1e-3, `autoTune must honour Format-2 1.5mm project clearance (got max |y|=${maxY.toFixed(4)}, limit 0.5)`);
});

test("obstacles() includes board copper graphics and footprint copper shapes (including mirrored parts)", () => {
  // 1. Board-level filled copper graphic on Top blocks meanders on both sides of S
  const b1 = board([
    part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 25, 0, {"1": "S"}),
    track("S", "Top", [[0, 0], [25, 0]], .2),
    part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 32, 20, {"1": "REF"}),
    track("REF", "Top", [[0, 20], [32, 20]], .2),
    {id: "cgTop", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0, points: [[2, .35], [23, .35], [23, 5], [2, 5]]},
    {id: "cgBot", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0, points: [[2, -5], [23, -5], [23, -.35], [2, -.35]]}
  ]);
  b1.lengthTuning = {version: 1, groups: [{name: "G1", members: ["S", "REF"], tolerance: .1}], targets: {}};
  const r1 = L.autoTune(b1, defs, {style: "accordion", amplitude: 1.5, maxAmplitude: 2, gap: .3});
  L.applyPlan(b1, r1.plan);
  const tr1 = b1.items.find(i => i.kind === "track" && i.net === "S");
  assert.ok(Math.max(...tr1.points.map(p => Math.abs(p[1]))) <= 0.1 + 1e-3, "meander must not enter board copper graphic");

  // 2. Footprint copper shapes (filled polygon & circle, plus mirrored bottom part) block meanders
  const cuDef = {id: id(), name: "CuPart", footprint: {name: "CuPart", pads: [{number: "1", x: 0, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: [
    {kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: [[-10, .35], [10, .35], [10, 5], [-10, 5]]},
    {kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: [[-10, -5], [10, -5], [10, -.35], [-10, -.35]]}
  ]}};
  defs.set(cuDef.id, cuDef);
  const b2 = board([
    part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 25, 0, {"1": "S"}),
    track("S", "Top", [[0, 0], [25, 0]], .2),
    part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 32, 20, {"1": "REF"}),
    track("REF", "Top", [[0, 20], [32, 20]], .2),
    part("F1", cuDef.id, 12.5, 0, {"1": "GND"})
  ]);
  b2.lengthTuning = {version: 1, groups: [{name: "G2", members: ["S", "REF"], tolerance: .1}], targets: {}};
  const r2 = L.autoTune(b2, defs, {style: "accordion", amplitude: 1.5, maxAmplitude: 2, gap: .3});
  L.applyPlan(b2, r2.plan);
  const tr2 = b2.items.find(i => i.kind === "track" && i.net === "S");
  assert.ok(Math.max(...tr2.points.map(p => Math.abs(p[1]))) <= 0.1 + 1e-3, "meander must not enter footprint copper shape");

  // 3. Mirrored bottom-side footprint copper circle & polygon are checked at mirrored coordinates on Bottom
  const asymDef = {id: id(), name: "AsymCu", footprint: {name: "AsymCu", pads: [], shapes: [
    {kind: "circle", layer: "Bottom", x: 4, y: 0, r: .8, width: .2, fill: true}
  ]}};
  defs.set(asymDef.id, asymDef);
  const b3 = board([part("M1", asymDef.id, 10, 0, {}, {layer: "Bottom", mirror: true})]);
  const chkBot = L.obstacles(b3, defs, {}).checker({net: "S", layer: "Bottom", clearance: .2, gap: .2});
  assert.equal(chkBot(5.5, 0, 6.5, 0, .1), false, "mirrored bottom-side footprint copper circle blocks at x=6 on Bottom");
  assert.equal(chkBot(13.5, 0, 14.5, 0, .1), true, "unmirrored ghost at x=14 is clear on Bottom");
});

test("addGraphic skips unfilled zero-width circles, r<=0 circles, and only strokes filled polygons with strokeOutline", () => {
  const circleDef = {id: id(), name: "CircleEdgeCases", footprint: {name: "CircleEdgeCases", pads: [], shapes: [
    // Unfilled zero-width circle (no copper ink)
    {kind: "circle", layer: "Top", net: "GND", fill: false, x: 5, y: 0, r: 2, width: 0},
    // r <= 0 circles (no copper ink even with width or fill)
    {kind: "circle", layer: "Top", net: "GND", fill: false, x: 15, y: 0, r: 0, width: .6},
    {kind: "circle", layer: "Top", net: "GND", fill: true, x: 25, y: 0, r: -1, width: .6},
    // Positive control: valid unfilled circle with width > 0 DOES block at its ring (x=70 ± 2)
    {kind: "circle", layer: "Top", net: "GND", fill: false, x: 70, y: 0, r: 2, width: .2}
  ]}};
  defs.set(circleDef.id, circleDef);
  const b = board([
    part("FC", circleDef.id, 0, 0, {}),
    // Filled polygon WITHOUT strokeOutline: width=2 must NOT inflate clearance by +1.0 mm
    {id: "pNoStroke", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 2.0, points: [[35, 1], [45, 1], [45, 4], [35, 4]]},
    // Filled polygon WITH strokeOutline: width=2 DOES inflate by +1.0 mm
    {id: "pStroke", kind: "graphic", layer: "Top", net: "GND", fill: true, strokeOutline: true, closed: true, width: 2.0, points: [[55, 1], [65, 1], [65, 4], [55, 4]]}
  ]);
  const chk = L.obstacles(b, defs, {}).checker({net: "S", layer: "Top", clearance: .2, gap: .2});
  assert.equal(chk(4, 0, 6, 0, .1), true, "unfilled width=0 footprint circle creates no phantom obstacle");
  assert.equal(chk(14, 0, 16, 0, .1), true, "r=0 footprint circle creates no phantom obstacle");
  assert.equal(chk(24, 0, 26, 0, .1), true, "r<0 footprint circle creates no phantom obstacle");
  assert.equal(chk(71.5, 0, 72.5, 0, .1), false, "valid hollow footprint circle blocks across its ring");
  assert.equal(chk(69.5, 0, 70.5, 0, .1), true, "valid hollow footprint circle is clear inside its center");
  // At y = 0.5: distance to polygon edge y=1 is 0.5; track hw=0.1 + clearance=0.2 = 0.3 < 0.5 -> clear without strokeOutline, blocked with strokeOutline (+1.0)!
  assert.equal(chk(36, 0.5, 44, 0.5, .1), true, "filled polygon without strokeOutline does not inflate by width/2");
  assert.equal(chk(56, 0.5, 64, 0.5, .1), false, "filled polygon with strokeOutline=true inflates by width/2");
});

test("keepout() handles filled/hollow circle keepouts, arc keepouts, and skips cutouts", () => {
  const koDef = {id: id(), name: "KoShapes", footprint: {name: "KoShapes", pads: [], shapes: [
    // Filled circle keepout at (5, 0), r=2
    {kind: "circle", layer: "Top", keepout: true, fill: true, x: 5, y: 0, r: 2, width: 0},
    // Hollow circle keepout at (15, 0), r=2, width=0 (zero-width barrier ring)
    {kind: "circle", layer: "Keepout", fill: false, x: 15, y: 0, r: 2, width: 0},
    // Cutout marked keepout must be ignored
    {kind: "circle", layer: "Keepout", keepout: true, cutout: true, fill: true, x: 25, y: 0, r: 2, width: 0}
  ]}};
  defs.set(koDef.id, koDef);
  // Board-level semicircular arc keepout from (35, 0) to (45, 0) bowing to (40, 5) via center (40, 0)
  const arcKo = {
    id: "arcKo", kind: "graphic", layer: "Top", keepout: true, fill: false, width: .2,
    points: [[35, 0], [45, 0]],
    arc: {kind: "arc", c: [40, 0], r: 5, start: 180, end: 0, ccw: true}
  };
  // Board-level cutout on Keepout layer must be ignored
  const cutKo = {
    id: "cutKo", kind: "graphic", layer: "Keepout", cutout: true, fill: true, closed: true, width: 0,
    points: [[50, -2], [54, -2], [54, 2], [50, 2]]
  };
  const b = board([part("K1", koDef.id, 0, 0, {}), arcKo, cutKo]);
  const chkTop = L.obstacles(b, defs, {}).checker({net: "S", layer: "Top", clearance: .2, gap: .2});
  const chkBot = L.obstacles(b, defs, {}).checker({net: "S", layer: "Bottom", clearance: .2, gap: .2});
  // Filled circle keepout on Top blocks center and edge on Top, clear on Bottom
  assert.equal(chkTop(4.5, 0, 5.5, 0, .1), false, "filled circle keepout blocks interior on Top");
  assert.equal(chkTop(6.5, 0, 7.5, 0, .1), false, "filled circle keepout blocks perimeter on Top");
  assert.equal(chkBot(4.5, 0, 5.5, 0, .1), true, "Top-only circle keepout does not block Bottom");
  // Hollow circle keepout on Keepout layer blocks perimeter on all layers, clear in interior
  assert.equal(chkTop(16.5, 0, 17.5, 0, .1), false, "hollow circle keepout blocks perimeter on Top");
  assert.equal(chkBot(16.5, 0, 17.5, 0, .1), false, "Keepout-layer hollow circle blocks perimeter on Bottom");
  assert.equal(chkTop(14.5, 0, 15.5, 0, .1), true, "hollow circle keepout leaves center clear");
  // Cutouts are skipped
  assert.equal(chkTop(24.5, 0, 25.5, 0, .1), true, "footprint circle with cutout=true is skipped");
  assert.equal(chkTop(51, 0, 53, 0, .1), true, "board graphic with cutout=true on Keepout layer is skipped");
  // Arc keepout blocks along the curved arc apex (40, 5) and leaves chord midpoint (40, 0) clear
  assert.equal(chkTop(39, 5, 41, 5, .1), false, "arc keepout blocks along curved arc apex");
  assert.equal(chkTop(39, 0, 41, 0, .1), true, "arc keepout does not falsely block chord midpoint");
});

test("Format-2 project.rules forwarded through pairPartner, pairChecker, phaseSession, autoTune, retune, pairCoupling, and MCP length_tune", () => {
  const d = .35;
  // Custom diff-pair names (SIG_ALPHA / SIG_BETA) that do NOT match _P/_N heuristic!
  const makeF2PairBoard = (aggrY = 2.2) => {
    const b = board([
      part("U1", "pad1", 0, 0, {"1": "SIG_ALPHA"}), part("U2", "pad1", 25, 0, {"1": "SIG_ALPHA"}),
      part("U3", "pad1", 0, d, {"1": "SIG_BETA"}), part("U4", "pad1", 25, d, {"1": "SIG_BETA"}),
      track("SIG_ALPHA", "Top", [[0, 0], [25, 0]], .2),
      track("SIG_BETA", "Top", [[0, d], [25, d]], .2),
      part("R1", "pad1", 0, 20, {"1": "REF"}), part("R2", "pad1", 33, 20, {"1": "REF"}),
      track("REF", "Top", [[0, 20], [33, 20]], .2),
      track("AGGR", "Top", [[2, d + aggrY], [23, d + aggrY]], .2),
      track("AGGR", "Top", [[2, -aggrY], [23, -aggrY]], .2)
    ]);
    delete b.rules;
    b.id = "f2-pair-board";
    b.lengthTuning = {version: 1, groups: [{name: "F2G", members: ["SIG_ALPHA", "SIG_BETA", "REF"], tolerance: .1, pairTolerance: .02}], targets: {}};
    const rawProj = {
      format: "atrium", version: 1, id: "f2-pair-proj", name: "F2Pair", documents: [b], library: [...defs.values()]
    };
    WaffleRules.store(b, rawProj, {
      version: 2, units: "mm",
      diffPairs: [{name: "DP_CUSTOM", positive: "SIG_ALPHA", negative: "SIG_BETA"}],
      list: [
        {id: "clr-f2", type: "clearance", name: "WideF2", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}},
        {id: "dp-f2", type: "diffPairsRouting", name: "DPF2", enabled: true, priority: 1, gapPreferred: .15, gapMin: .15, widthPreferred: .2, maxUncoupled: 2.0, scope: {kind: "diffpair", value: "DP_CUSTOM"}},
        {id: "len-f2", type: "length", name: "LenF2", enabled: true, priority: 1, min: 20, max: 27, scope: {kind: "net", value: "SIG_ALPHA"}}
      ]
    });
    // Round-trip through JSON so WaffleSignals.projectOf(b) is null (tests true explicit project forwarding).
    const project = JSON.parse(JSON.stringify(rawProj));
    return {b: project.documents[0], project};
  };

  // 1. pairPartner with project finds Format-2 custom diff pair
  {
    const {b, project} = makeF2PairBoard();
    assert.equal(L.pairPartner(b, "SIG_ALPHA"), null, "without project, Format-2 custom diff pair is unseen");
    assert.deepEqual(L.pairPartner(b, "SIG_ALPHA", project), {name: "DP_CUSTOM", partner: "SIG_BETA"}, "with project, pairPartner finds Format-2 custom diff pair");
  }

  // 2. pairCoupling / stackInfo uses Format-2 project diff pair gap for odd-mode delay
  {
    const {b, project} = makeF2PairBoard();
    b.stackup = {layers: [
      {key: "Top", type: "Signal", thickness: .035},
      {key: "Core", type: "Dielectric", thickness: .2, er: 4.2},
      {key: "Bottom", type: "Plane", thickness: .035}
    ]};
    const dNoProj = L.netLength(b, defs, "SIG_ALPHA", {}).delay;
    const dWithProj = L.netLength(b, defs, "SIG_ALPHA", {project}).delay;
    assert.ok(dNoProj > 0 && dWithProj > 0 && Math.abs(dWithProj - dNoProj) > 1e-4,
      `odd-mode pairCoupling with Format-2 project should alter delay (noProj=${dNoProj}, withProj=${dWithProj})`);
  }

  // 3. autoTune forwards project to clampRule (max 27 instead of 33) and pairChecker (1.5 mm clearance)
  {
    const {b, project} = makeF2PairBoard(2.7);
    const res = L.autoTune(b, defs, {project, keys: ["group:F2G"], style: "mitered", amplitude: 1.8, maxAmplitude: 2.0, gap: .3});
    L.applyPlan(b, res.plan);
    const trA = b.items.find(i => i.kind === "track" && i.net === "SIG_ALPHA");
    const trB = b.items.find(i => i.kind === "track" && i.net === "SIG_BETA");
    // AGGR at -2.7 and d+2.7=3.05 with hw=0.1, track hw=0.1, clr=1.5 -> max |y| on lower side <= 1.0, upper <= d+1.0
    const minY = Math.min(...trA.points.map(p => p[1]), ...trB.points.map(p => p[1]));
    const maxY = Math.max(...trA.points.map(p => p[1]), ...trB.points.map(p => p[1]));
    assert.ok(trA.points.length > 2 && trB.points.length > 2, "pair autoTune actually inserted meander legs");
    assert.ok(minY >= -1.0 - 1e-3 && maxY <= d + 1.0 + 1e-3, `pair autoTune honours 1.5mm Format-2 clearance (minY=${minY.toFixed(3)}, maxY=${maxY.toFixed(3)})`);
    // Also test clampRule with plenty of room (aggrY = 10): pair target 33 must clamp to lengthRule max=27
    const {b: bClamp, project: pClamp} = makeF2PairBoard(10);
    const rClamp = L.autoTune(bClamp, defs, {project: pClamp, keys: ["group:F2G"], style: "mitered", amplitude: 1.5, maxAmplitude: 3, gap: .3});
    L.applyPlan(bClamp, rClamp.plan);
    const lenA = L.netLength(bClamp, defs, "SIG_ALPHA", {project: pClamp}).length;
    assert.ok(lenA <= 27.15 && lenA >= 26.85, `autoTune clamps pair target to Format-2 lengthRule max=27 (got ${lenA.toFixed(3)})`);
  }

  // 4. phaseSession finds Format-2 custom diff pair and enforces 1.5mm Format-2 clearance
  {
    const c = [[0, 0], [15, 0], [15, 15], [30, 15]], dp = .4;
    const Ppts = L.offset(c, dp / 2), Npts = L.offset(c, -dp / 2);
    const b = board([
      part("A", "pad1", Ppts[0][0], Ppts[0][1], {"1": "PH_ALPHA"}), part("B", "pad1", Ppts.at(-1)[0], Ppts.at(-1)[1], {"1": "PH_ALPHA"}),
      part("C", "pad1", Npts[0][0], Npts[0][1], {"1": "PH_BETA"}), part("D", "pad1", Npts.at(-1)[0], Npts.at(-1)[1], {"1": "PH_BETA"}),
      track("PH_ALPHA", "Top", Ppts, .2), track("PH_BETA", "Top", Npts, .2),
      // Aggressor running 1.9mm outside PH_ALPHA along first segment -> with 1.5mm Format-2 clearance, only 0.2mm room (blocks large bump)
      track("AGGR", "Top", [[1, -1.9], [14, -1.9]], .2),
      track("AGGR", "Top", [[1, 2.3], [14, 2.3]], .2)
    ]);
    delete b.rules;
    b.id = "f2-phase-board";
    const rawProj = {
      format: "atrium", version: 1, id: "f2-phase-proj", name: "F2Phase", documents: [b], library: [...defs.values()]
    };
    WaffleRules.store(b, rawProj, {
      version: 2, units: "mm",
      diffPairs: [{name: "DP_PH", positive: "PH_ALPHA", negative: "PH_BETA"}],
      list: [{id: "clr-ph", type: "clearance", name: "WidePH", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}}]
    });
    const project = JSON.parse(JSON.stringify(rawProj)), bp = project.documents[0];
    const tAlpha = bp.items.find(i => i.kind === "track" && i.net === "PH_ALPHA");
    const sess = L.begin(bp, defs, {trackId: tAlpha.id, at: [14, 0], phase: true, project, tolerance: .05, distance: 5});
    const out = sess.move([28, 15]);
    for (const pr of out.preview || []) {
      const firstSegPts = pr.points.filter(p => p[0] < 14);
      const minY = Math.min(...firstSegPts.map(p => p[1]));
      const maxY = Math.max(...firstSegPts.map(p => p[1]));
      assert.ok(minY >= -0.2 - 1e-3 && maxY <= 0.6 + 1e-3, `phaseSession must respect Format-2 1.5mm clearance (minY=${minY.toFixed(3)}, maxY=${maxY.toFixed(3)})`);
    }
  }

  // 5. retune forwards project clearance through retuneOneOnShadow
  {
    const b = board([
      part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 25, 0, {"1": "S"}),
      track("S", "Top", [[0, 0], [25, 0]], .2),
      track("AGGR", "Top", [[2, 2.2], [23, 2.2]], .2),
      track("AGGR", "Top", [[2, -2.2], [23, -2.2]], .2)
    ]);
    delete b.rules;
    b.id = "f2-retune-board";
    const s = L.begin(b, defs, {net: "S", at: [2, 0], target: 28, style: "accordion", amplitude: 1.0, gap: .3});
    s.move([22, 1]);
    const p0 = s.commit();
    L.applyPlan(b, p0);
    const mid = b.lengthTuning.meanders[0].id;
    const project = {
      format: "atrium", version: 1, id: "f2-retune-proj", name: "F2Retune", documents: [b], library: [...defs.values()],
      rules: {version: 3, units: "mm", list: [{id: "clr-r", type: "clearance", name: "WideR", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}}]}
    };
    const rr = L.retune(b, defs, [mid], {project, amplitude: 1.8, maxAmplitude: 1.8, bestEffort: true});
    L.applyPlan(b, rr);
    const tr = b.items.find(i => i.kind === "track" && i.net === "S");
    const maxY = Math.max(...tr.points.map(p => Math.abs(p[1])));
    assert.ok(tr.points.length > 2, "retune kept meander geometry while clamping to clearance");
    assert.ok(maxY <= 0.5 + 1e-3, `retune must respect Format-2 1.5mm clearance (got max |y|=${maxY.toFixed(4)}, limit 0.5)`);
  }

  // 6. MCP commands-headless length_tune forwards project: p
  {
    const {appFile} = require("../support/app-source-paths.cjs");
    const savedContract = globalThis.WaffleLegacyCommandContract;
    if (!globalThis.WaffleLegacyCommandContract) {
      try { require(appFile("legacy-command-contract.js")); } catch {}
      if (!globalThis.WaffleLegacyCommandContract) globalThis.WaffleLegacyCommandContract = {read: []};
    }
    try {
      require(appFile("pcb-edit.js"));
      require(appFile("proposal.js"));
      require(appFile("commit.js"));
      require(appFile("headless-keeper.js"));
      require(appFile("commands-headless.js"));
      const H = require("../support/command-host.cjs");
      const b = board([
        part("U1", "pad1", 0, 0, {"1": "S"}), part("U2", "pad1", 25, 0, {"1": "S"}),
        track("S", "Top", [[0, 0], [25, 0]], .2),
        part("U3", "pad1", 0, 20, {"1": "REF"}), part("U4", "pad1", 33, 20, {"1": "REF"}),
        track("REF", "Top", [[0, 20], [33, 20]], .2),
        track("AGGR", "Top", [[2, 2.2], [23, 2.2]], .2),
        track("AGGR", "Top", [[2, -2.2], [23, -2.2]], .2)
      ]);
      delete b.rules;
      b.id = "f2-mcp-board";
      b.lengthTuning = {version: 1, groups: [{name: "F2M", members: ["S", "REF"], tolerance: .1}], targets: {}};
      const proj = {
        format: "atrium", version: 1, id: "f2-mcp-proj", name: "F2MCP", documents: [b], library: [...defs.values()],
        rules: {version: 3, units: "mm", list: [{id: "clr-mcp", type: "clearance", name: "WideMCP", enabled: true, priority: 1, gap: 1.5, scope: {kind: "all"}, scope2: {kind: "all"}}]}
      };
      H.run(proj, "length_tune", {document_id: "f2-mcp-board"});
      const tr = b.items.find(i => i.kind === "track" && i.net === "S");
      const maxY = Math.max(...tr.points.map(p => Math.abs(p[1])));
      assert.ok(tr.points.length > 2, "MCP length_tune actually inserted meander legs");
      assert.ok(maxY <= 0.5 + 1e-3, `MCP length_tune must forward project and respect 1.5mm Format-2 clearance (got max |y|=${maxY.toFixed(4)}, limit 0.5)`);
    } finally {
      if (savedContract === undefined) delete globalThis.WaffleLegacyCommandContract;
      else globalThis.WaffleLegacyCommandContract = savedContract;
    }
  }

  // 7. begin({meanderId, project}) and attached Format-2 begin({meanderId}) preserve Format-2 rules on workBoard
  {
    const {b: bRet, project: pRet} = makeF2PairBoard(2.7);
    // First place a pair meander on DP_CUSTOM (SIG_ALPHA / SIG_BETA)
    const s0 = L.begin(bRet, defs, {net: "SIG_ALPHA", at: [2, 0], target: 28, pair: true, style: "mitered", amplitude: .6, gap: .3, project: pRet});
    s0.move([22, -1]);
    L.applyPlan(bRet, s0.commit());
    const mid = bRet.lengthTuning.meanders[0].id;
    // Attach Format-2 project via WaffleSignals (no board.rules), then retune via begin({meanderId}) AND begin({meanderId, project})
    WaffleSignals.attach(pRet);
    for (const opts of [{meanderId: mid, pair: true, amplitude: 1.8, maxAmplitude: 2.0}, {meanderId: mid, pair: true, project: pRet, amplitude: 1.8, maxAmplitude: 2.0}]) {
      const s1 = L.begin(bRet, defs, opts);
      const pv = s1.move([22, -1]);
      const allPts = (pv.preview || []).flatMap(pr => pr.points || []);
      assert.ok(allPts.length > 4, "begin({meanderId, pair: true}) retune produced pair meander preview");
      const minY = Math.min(...allPts.map(p => p[1])), maxY = Math.max(...allPts.map(p => p[1]));
      // AGGR at -2.7 and d+2.7=3.05 with hw=0.1, track hw=0.1, clr=1.5 -> minY >= -1.0, maxY <= d+1.0
      assert.ok(minY >= -1.0 - 1e-3 && maxY <= d + 1.0 + 1e-3,
        `begin({meanderId}) must preserve 1.5mm Format-2 clearance on workBoard (minY=${minY.toFixed(4)}, maxY=${maxY.toFixed(4)})`);
    }
  }
});

console.log("PASS " + passed + " length-tuning tests");
