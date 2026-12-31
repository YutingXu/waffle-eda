"use strict";
// SI-lite (app/packages/si/si.js): per-segment impedance against WaffleImpedance, reference-plane voids and
// splits, return-path vias, the crosstalk model against its formula, diff-pair coupling, the
// MCP op and speed on the 25k-object benchmark board.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules", "variants", "si"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../pcb/dense-board.js");
const S = WaffleStackup, I = WaffleImpedance, R = WaffleRules, SI = WaffleSI;
const close = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, (m || "") + " " + a + " differs from " + b);
const now = () => globalThis.performance?.now?.() ?? Date.now();

const track = (id, net, layer, width, points) => ({id, kind: "track", net, layer, width, points});
const via = (id, net, x, y, extra = {}) => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi", ...extra});
const poly = (id, net, layer, x0, y0, x1, y1) => ({id, kind: "polygon", net, layer, points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]});
const stack = {version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"]).layers};
// A project holding one board; its rules go to the project rule book (and its pairs to the signal model).
const projectOf = (doc, rules) => { const p = {format: "atrium", version: 1, name: "P", library: [], documents: [doc]}; if (rules) R.store(doc, p, rules); return p; };
const board = (items, rules) => ({kind: "pcb", id: "b", name: "SI", outline: [[0, 0], [60, 0], [60, 40], [0, 40]], stackup: JSON.parse(JSON.stringify(stack)), items, ...(rules ? {rules} : {})});
const defs = new Map();

// ---- 1. impedance per segment matches WaffleImpedance on a solid plane ---------------------
{
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g2", "GND", "Inner 2", 0, 0, 60, 40), track("t1", "SIG", "Top", .2, [[5, 5], [25, 5]])]);
  const n = SI.analyzeNet(SI.context(doc, defs, {}), "SIG");
  const g = I.geometry(S.get(doc).layers, "Top"), want = I.solve({...g, w: .2}).z;
  assert.equal(n.events.length, 0, "a solid plane has no reference events");
  close(n.zMin, want, .01, "Z = WaffleImpedance microstrip");
  close(n.zMax, want, .01);
  // No rule or person gave a target: the impedance is shown, not judged, and the report says so.
  const open = SI.analyze(doc, defs);
  assert.deepEqual([n.target, n.source, n.worstDev, n.status], [null, "none", null, "ok"]);
  assert.ok(!open.violations.some(v => v.kind === "impedance") && open.notes.some(x => /^1 net has no impedance target/.test(x)), String(open.notes));
  const given = SI.analyzeNet(SI.context(doc, defs, {target: 50}), "SIG");
  assert.deepEqual([given.target, given.source], [50, "given"]);
  close(given.worstDev, (want - 50) / 50 * 100, .01, "deviation from the given target");
  // Impedance over a hatched reference is solved for a solid plane, and the report says so.
  const report = fillMode => SI.analyze(board([{...poly("g1", "GND", "Inner 1", 0, 0, 60, 40), fillMode}, poly("g2", "GND", "Inner 2", 0, 0, 60, 40), track("t1", "SIG", "Top", .2, [[5, 5], [25, 5]])]), defs);
  assert.deepEqual(report("hatched").notes.filter(x => /hatched/.test(x)), ["The reference copper on Inner 1 is hatched. Impedance is calculated for a solid plane, so the real impedance is higher."]);
  assert.ok(!report("solid").notes.some(x => /hatched/.test(x)));
  // Inner stripline between Inner 1 and Inner 2 is not possible here (no signal layer between):
  // a Bottom track references Inner 2.
  const doc2 = board([poly("g2", "GND", "Inner 2", 0, 0, 60, 40), track("b1", "B", "Bottom", .15, [[5, 5], [25, 5]])]);
  const nb = SI.analyzeNet(SI.context(doc2, defs, {}), "B");
  close(nb.zMin, I.solve({...I.geometry(S.get(doc2).layers, "Bottom"), w: .15}).z, .01, "Bottom microstrip over Inner 2");
  assert.equal(nb.profile.length, 1);
  close(nb.profile[0].d1, 20, 1e-6, "profile spans the length");
}

// ---- 2. voids and splits on the reference -------------------------------------------------
{
  // Inner 1: GND for x < 20, a 0.5 mm gap, VCC for x > 20.5; Inner 2 solid GND.
  const items = [poly("gl", "GND", "Inner 1", 0, 0, 20, 40), poly("vr", "VCC", "Inner 1", 20.5, 0, 60, 40), poly("g2", "GND", "Inner 2", 0, 0, 60, 40),
    track("t1", "SIG", "Top", .2, [[5, 5], [35, 5]])];
  const doc = board(items), ctx = SI.context(doc, defs, {});
  const n = SI.analyzeNet(ctx, "SIG");
  const kinds = n.events.map(e => e.kind).sort();
  assert.ok(kinds.includes("void"), "the gap is a void under the track: " + kinds);
  assert.ok(kinds.includes("split-crossing"), "GND → VCC crossing is flagged");
  const v = n.events.find(e => e.kind === "void");
  close(v.length, .5, 1e-6, "void length is exact (cut at the copper edges)");
  close(v.at[0], 20.25, 1e-6);
  const sc = n.events.find(e => e.kind === "split-crossing");
  assert.equal(sc.from, "GND"); assert.equal(sc.to, "VCC");
  // Over the void the reference moves to Inner 2 (the next copper outward), so Z rises.
  const pieces = [...n.results.values()].flat(), over = pieces.find(p => Math.abs((p.a[0] + p.b[0]) / 2 - 20.25) < 1e-6);
  assert.equal(over.refs[1], "Inner 2", "reference falls back to Inner 2");
  const far = I.solve({...I.geometry(S.get(doc).layers, "Top", [null, "Inner 2"]), w: .2}).z;
  close(over.z, far, .01, "Z over the void = microstrip over Inner 2");
  assert.ok(over.z > n.zMin + 10, "Z rises over the void");
  assert.equal(n.status, "fail");
  // A track straddling the split edge lengthwise: partial / split.
  const doc2 = board([poly("gl", "GND", "Inner 1", 0, 0, 20, 10.05), poly("vr", "VCC", "Inner 1", 0, 10.05, 60, 40), track("t2", "E", "Top", .2, [[2, 10], [15, 10]])]);
  const n2 = SI.analyzeNet(SI.context(doc2, defs, {}), "E");
  assert.ok(n2.events.some(e => e.kind === "split"), "track straddling two nets: " + n2.events.map(e => e.kind));
  // Poured regions (WafflePCBPours contours) are used when present: a hole under the track.
  const ring = pts => { const b = new Uint8Array(4 + pts.length * 16), dv = new DataView(b.buffer); dv.setUint32(0, pts.length, true); pts.forEach((p, i) => { dv.setFloat64(4 + 16 * i, p[0] / .00000254, true); dv.setFloat64(12 + 16 * i, -p[1] / .00000254, true); }); return b; };
  const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let k = 0; for (const x of a) { o.set(x, k); k += x.length; } return o; };
  const b64 = u => { let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s); };
  if (globalThis.WafflePCBPours || (() => { try { require("../../app/kernel/geometry/pcb-pours.js"); return true; } catch { return false; } })()) {
    const data = b64(cat(ring([[0, 0], [60, 0], [60, 40], [0, 40]]), ring([[10, 4], [12, 4], [12, 6], [10, 6]])));
    const doc3 = board([track("t3", "P", "Top", .2, [[5, 5], [25, 5]])]);
    doc3.pcbDrawing = {pours: [{layer: "Inner 1", net: "GND", count: 2, data, bounds: [0, 0, 60, 40]}]};
    const n3 = SI.analyzeNet(SI.context(doc3, defs, {}), "P");
    const v3 = n3.events.find(e => e.kind === "void");
    assert.ok(v3, "a hole in a poured region is a void");
    close(v3.length, 2, 1e-6, "hole width");
  }
}

// A fallback plane ending inside a nominal void models only the covered span.
{
  const doc = board([
    poly("near", "GND", "Inner 1", 0, 20, 40, 30),
    poly("far", "GND", "Inner 2", 0, 0, 17, 20),
    track("trace", "SIG", "Top", .3, [[10, 10], [30, 10]]),
    track("control", "CTRL", "Bottom", .3, [[10, 5], [14, 5]])
  ]);
  const ctx = SI.context(doc, defs), n = SI.analyzeNet(ctx, "SIG");
  const pieces = [...n.results.values()][0];
  assert.deepEqual(pieces.map(p => [p.a[0], p.b[0], p.refs[1]]), [[10, 17, "Inner 2"], [17, 30, null]]);
  close(pieces[0].z, I.solve({...I.geometry(S.get(doc).layers, "Top", [null, "Inner 2"]), w: .3}).z, .01);
  assert.equal(pieces[1].z, null);
  assert.equal(n.length, 20);
  assert.equal(n.unmodeled, 13);
  assert.deepEqual(n.events.map(e => [e.kind, e.ref, e.length]), [["void", "Inner 1", 20]]);
  assert.equal(SI.analyzeNet(ctx, "CTRL").events.length, 0);
  const report = SI.headless({nets: ["SIG", "CTRL"]}, {project: () => projectOf(doc), board: () => doc, defsOf: () => defs});
  assert.equal(report.items.find(row => row.net === "SIG").length_unmodeled, 13);
  assert.equal(report.items.find(row => row.net === "CTRL").length_unmodeled, undefined);
}

// A track between a ground pour and a routing layer returns in the pour: the routing layer is no
// reference (Altium's Return Path rule reads return copper, not adjacency), a hole in the pour is.
const onStack = layers => (items, options = {}, rules = null) => {
  const doc = {...board(items), stackup: {version: 1, layers: JSON.parse(JSON.stringify(layers))}};
  if (rules) doc.stackup.impedanceProfiles = rules.profiles;
  const ctx = SI.context(doc, defs, {...options, ...(rules ? {project: projectOf(doc, rules.book)} : null)});
  return {doc, n: SI.analyzeNet(ctx, "SIG")};
};
const findings = n => n.events.map(e => [e.kind, e.ref, e.length]);
for (const layers of [S.preset("6").layers, S.build(["Signal", "Signal", "Signal", "Signal", "Signal", "Signal"]).layers]) {
  const at = onStack(layers);
  const pours = [poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g4", "GND", "Inner 4", 0, 0, 60, 40)], sig = track("t1", "SIG", "Inner 2", .15, [[5, 5], [35, 5]]);
  const z = I.solve({...I.geometry(layers, "Inner 2", ["Inner 1", "Inner 4"]), w: .15}).z;
  const {doc, n} = at([...pours, sig], {target: z});
  assert.deepEqual(n.events, [], "no void on the routing layer Inner 3");
  assert.deepEqual([...n.results.values()].flat().map(p => p.refs), [["Inner 1", "Inner 4"]]);
  close(n.zMin, z, .01, "stripline between Inner 1 and Inner 4");
  assert.equal(n.status, "ok");
  const report = SI.headless({nets: ["SIG"], target: z}, {project: () => projectOf(doc), board: () => doc, defsOf: () => defs});
  assert.deepEqual(report.items[0].pieces.map(p => [p.refs, p.controlling]), [[["Inner 1", "Inner 4"], ["Inner 1", "Inner 4"]]], "the headless pieces name their references");
  // A signal net's polygon on Inner 3 is no return copper, nor is a small supply island there.
  assert.deepEqual(at([...pours, poly("s3", "OTHER", "Inner 3", 0, 0, 60, 40), sig], {target: z}).n.events, []);
  assert.deepEqual(at([...pours, poly("i3", "VCC", "Inner 3", 40, 20, 50, 30), sig], {target: z}).n.events, [], "no void outside the island");
  // A ground pour over half the board makes Inner 3 a reference, and the nearer one (0.12 mm against 0.52 mm).
  const half = at([...pours, poly("h3", "GND", "Inner 3", 0, 0, 36, 40), sig]).n, piece = [...half.results.values()].flat()[0];
  assert.deepEqual([piece.refs, piece.checks, half.events], [["Inner 1", "Inner 3"], [false, true], []]);
  // A gap in the Inner 1 pour under the track is a void there.
  const split = at([poly("a", "GND", "Inner 1", 0, 0, 20, 40), poly("b", "GND", "Inner 1", 20.5, 0, 60, 40), pours[1], sig], {target: z}).n;
  assert.deepEqual(findings(split), [["void", "Inner 1", .5]]);
  // A profile that names Inner 3 is checked on Inner 3.
  const book = R.create();
  book.list = book.list.filter(r => r.type !== "width");
  book.list.push({id: "w1", type: "width", name: "W", comment: "", enabled: true, priority: 1, scope: {kind: "net", value: "SIG"}, min: .1, preferred: .15, max: 1, impedanceProfile: "Z"});
  const profiles = [{id: "z", name: "Z", type: "single", target: 50, tolerance: 10, layers: {"Inner 2": {width: .15, reference: ["Inner 1", "Inner 3"], etch: 0, enabled: true}}}];
  const named = at([...pours, sig], {}, {profiles, book}).n;
  assert.deepEqual(findings(named), [["void", "Inner 3", 30]]);
}
// A lopsided stripline (Inner 1: 0.2 mm to Top, 1.04 mm to Inner 2) returns in the nearer plane: a
// hole in the farther makes no finding, one in the nearer does, and a via to Bottom (over Inner 2)
// moves the return between the planes. A symmetric one (0.2 mm both ways) reads both planes.
{
  const lopsided = S.build(["Signal", "Signal", "Signal", "Signal"]).layers, symmetric = JSON.parse(JSON.stringify(lopsided));
  symmetric.find(l => l.name === "Dielectric 2").thickness = .2;
  const sig = track("t1", "SIG", "Inner 1", .15, [[5, 5], [35, 5]]), holed = layer => [poly("a", "GND", layer, 0, 0, 20, 40), poly("b", "GND", layer, 20.5, 0, 60, 40)];
  const top = poly("gt", "GND", "Top", 0, 0, 60, 40), inner = poly("g2", "GND", "Inner 2", 0, 0, 60, 40);
  for (const [layers, far] of [[lopsided, []], [symmetric, [["void", "Inner 2", .5]]]]) {
    const at = onStack(layers);
    assert.deepEqual(findings(at([top, ...holed("Inner 2"), sig]).n), far);
    assert.deepEqual(findings(at([...holed("Top"), inner, sig]).n), [["void", "Top", .5]]);
  }
  const hop = onStack(lopsided)([top, inner, track("t1", "SIG", "Inner 1", .15, [[5, 5], [20, 5]]), via("v1", "SIG", 20, 5), track("t2", "SIG", "Bottom", .15, [[20, 5], [35, 5]])]).n;
  assert.deepEqual(hop.returns.map(r => [r.from, r.to, r.kind]), [["Inner 1", "Bottom", "missing-via"]]);
}

// Ground or supply copper under at least half of a track's length is its reference, however little of
// the board it covers: a gap in it under the track is a void, and the impedance is solved over it. An
// island the track only passes over is not.
{
  const local = onStack(S.build(["Signal", "Signal"]).layers)([poly("a", "GND", "Bottom", 0, 0, 15, 20), poly("b", "GND", "Bottom", 15.5, 0, 30, 20),
    track("t1", "SIG", "Top", .3, [[2, 5], [28, 5]])]).n;
  assert.deepEqual(findings(local), [["void", "Bottom", .5]], "a gap in a local pour under the track");
  assert.ok(local.zMin > 0, "the impedance is solved over the local pour");
  const six = onStack(S.build(Array(6).fill("Signal")).layers), sig = track("t1", "SIG", "Inner 2", .15, [[5, 5], [35, 5]]);
  const planes = [poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g4", "GND", "Inner 4", 0, 0, 60, 40)];
  assert.deepEqual(findings(six([...planes, poly("i3", "VCC", "Inner 3", 10, 0, 16, 10), sig]).n), [], "an island under a fifth of the track");
  const under = six([...planes, poly("i3", "VCC", "Inner 3", 0, 0, 25, 10), sig]).n;
  assert.deepEqual([findings(under), [...under.results.values()].flat()[0].refs], [[["void", "Inner 3", 10]], ["Inner 1", "Inner 3"]], "an island under two thirds of it");
  // The share is the net's whole run on the layer: however the track is cut into segments or tracks.
  const two = onStack(S.build(["Signal", "Signal"]).layers), pour = poly("a", "GND", "Bottom", 0, 0, 14, 20);
  for (const run of [[track("t", "SIG", "Top", .3, [[2, 5], [22, 5]])], [track("t", "SIG", "Top", .3, [[2, 5], [12, 5], [22, 5]])],
    [track("t", "SIG", "Top", .3, [[2, 5], [12, 5]]), track("u", "SIG", "Top", .3, [[12, 5], [22, 5]])]])
    assert.deepEqual(findings(two([pour, ...run]).n), [["void", "Bottom", 8]], run.length + " tracks, " + run[0].points.length + " points");
}

// ---- 3. return-path vias ------------------------------------------------------------------
{
  const base = [poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g2", "GND", "Inner 2", 0, 0, 60, 40),
    track("t1", "SIG", "Top", .2, [[5, 5], [20, 5]]), via("v1", "SIG", 20, 5), track("t2", "SIG", "Bottom", .2, [[20, 5], [35, 5]])];
  let n = SI.analyzeNet(SI.context(board(base), defs, {}), "SIG");
  assert.equal(n.returns.length, 1);
  assert.equal(n.returns[0].kind, "missing-via", "GND on Inner 1 → GND on Inner 2 needs a stitching via");
  assert.equal(n.returns[0].status, "fail");
  n = SI.analyzeNet(SI.context(board([...base, via("gv", "GND", 20.8, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "via"); assert.equal(n.returns[0].status, "ok"); close(n.returns[0].distance, .8, 1e-6);
  n = SI.analyzeNet(SI.context(board([...base, via("gv", "GND", 22, 5)]), defs, {returnRadius: 1}), "SIG");
  assert.equal(n.returns[0].kind, "missing-via", "a stitching via 2 mm away is outside 1 mm");
  n = SI.analyzeNet(SI.context(board([...base, via("gv", "GND", 22, 5)]), defs, {returnRadius: 2.5}), "SIG");
  assert.equal(n.returns[0].kind, "via", "returnRadius widens the search");
  // Different reference nets: GND above, VCC below → stitching capacitor.
  const mixed = [poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("p2", "VCC", "Inner 2", 0, 0, 60, 40), ...base.slice(2)];
  n = SI.analyzeNet(SI.context(board(mixed), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "net-change");
  const cap = {id: "c1", kind: "part", ref: "C7", def: "x", x: 23, y: 6, angle: 0, pinNets: {1: "GND", 2: "VCC"}};
  n = SI.analyzeNet(SI.context(board([...mixed, cap]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "capacitor"); assert.equal(n.returns[0].by, "C7");
  // One that is not fitted carries no return current.
  const open = board([...mixed, {...cap, dnp: true}]);
  n = SI.analyzeNet(SI.context(open, defs, {project: projectOf(open)}), "SIG");
  assert.equal(n.returns[0].kind, "net-change");
  // Top → Inner 2 sharing Inner 1? (Top refs Inner 1; a Top-to-Top via has no layer change.)
}

// ---- 3b. return-path stitching across negative Plane layers -------------------------------
{
  const sig = [track("t1", "SIG", "Top", .2, [[5, 5], [20, 5]]), via("v1", "SIG", 20, 5), track("t2", "SIG", "Bottom", .2, [[20, 5], [35, 5]])];
  const farPad = (id, net) => ({id, kind: "pad", layer: "Top", net, x: 55, y: 35, w: .8, h: .8, shape: "round"});
  const planeBoard = (layers, items) => ({kind: "pcb", id: "pb", name: "Planes", outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: {version: 1, layers}, items});

  // Two negative Plane layers assigned to GND via layer name (when GND exists on the board).
  const gndPlanes = S.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "GND"]).layers;
  let n = SI.analyzeNet(SI.context(planeBoard(gndPlanes, [...sig, farPad("gp", "GND")]), defs, {}), "SIG");
  assert.equal(n.returns.length, 1);
  assert.equal(n.returns[0].kind, "missing-via", "two GND negative planes without stitching via fail");
  assert.equal(n.returns[0].status, "fail");
  assert.deepEqual(n.returns[0].refsFrom, [{layer: "Inner 1", net: "GND"}]);
  assert.deepEqual(n.returns[0].refsTo, [{layer: "Inner 2", net: "GND"}]);
  n = SI.analyzeNet(SI.context(planeBoard(gndPlanes, [...sig, via("gv", "GND", 20.8, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "via", "GND stitching via joins two negative GND planes");
  assert.equal(n.returns[0].status, "ok");
  close(n.returns[0].distance, .8, 1e-6);
  n = SI.analyzeNet(SI.context(planeBoard(gndPlanes, [...sig, via("gv", "GND", 22, 5)]), defs, {returnRadius: 1}), "SIG");
  assert.equal(n.returns[0].kind, "missing-via", "via outside returnRadius is not accepted");

  // A short escape stub that ends inside the antipad hands over to the track that carries on from its end,
  // whether that is the next segment of the same track or a separate track, straight on or round a corner.
  const clear = layer => ({...poly("cut" + layer, "", layer, 19.3, 4.3, 20.7, 5.7), cutout: true});
  const escape = bottom => [sig[0], sig[1], ...bottom, farPad("gp", "GND"), clear("Inner 1"), clear("Inner 2")];
  for (const [name, bottom] of [
    ["one long segment", [track("t2", "SIG", "Bottom", .2, [[20, 5], [35, 5]])]],
    ["a stub and a separate track", [track("t2", "SIG", "Bottom", .2, [[20, 5], [20.4, 5]]), track("t3", "SIG", "Bottom", .2, [[20.4, 5], [35, 5]])]],
    ["a stub as the track's first segment", [track("t2", "SIG", "Bottom", .2, [[20, 5], [20.4, 5], [35, 5]])]],
    ["a stub and a corner", [track("t2", "SIG", "Bottom", .2, [[20, 5], [20.3, 5], [20.3, 12]])]]]) {
    n = SI.analyzeNet(SI.context(planeBoard(gndPlanes, escape(bottom)), defs, {}), "SIG");
    assert.deepEqual(n.returns.map(r => [r.kind, r.refsTo]), [["missing-via", [{layer: "Inner 2", net: "GND"}]]], name);
  }
  // A stub that leads nowhere still has no reference to read.
  n = SI.analyzeNet(SI.context(planeBoard(gndPlanes, escape([track("t2", "SIG", "Bottom", .2, [[20, 5], [20.4, 5]])])), defs, {}), "SIG");
  assert.deepEqual(n.returns.map(r => [r.kind, r.refsTo]), [["no-reference", []]]);

  // Plane labels only resolve to nets that actually exist on the board (never invent floating nets).
  {
    const mk = (label, nets) => planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"], [, label, label]).layers,
      [...sig, ...nets.map((net, i) => farPad("fp" + i, net))]);
    for (const [label, nets] of [
      ["3V3 Plane", ["+3V3"]],
      ["-5V Plane", ["5V"]],
      ["Ground Plane", ["GND"]],
      ["DGND Plane", ["GND"]],
      ["VCC/GND Plane", ["VCC", "GND"]],
      ["GND", []]
    ]) {
      const b = mk(label, nets);
      assert.equal(S.planeNet(b, defs, "Inner 1"), S.UNASSIGNED_PLANE, label + " with {" + nets.join(",") + "} stays unassigned");
      const r = SI.analyzeNet(SI.context(b, defs, {}), "SIG").returns[0];
      assert.equal(r.kind, "unassigned-plane", label + " emits unassigned-plane");
      assert.equal(r.status, "warn");
    }
    const exact = mk("+3V3 Plane", ["+3V3"]);
    assert.equal(S.planeNet(exact, defs, "Inner 1"), "+3V3", "stripped label matching board net resolves");
    const negRail = mk("-5V Plane", ["-5V", "5V"]);
    assert.equal(S.planeNet(negRail, defs, "Inner 1"), "-5V", "negative rail preserves leading minus sign");
    const prefixNeg = mk("Plane -5V", ["-5V", "5V"]);
    assert.equal(S.planeNet(prefixNeg, defs, "Inner 1"), "-5V", "Plane prefix preserves negative rail sign");
  }

  // Negative Plane layers assigned via parenthesized/Plane-suffixed names matching board nets.
  const parenPlanes = S.build(["Signal", "Plane", "Plane", "Signal"], [, "Internal Layer L2 (GND)", "GND Plane"]).layers;
  n = SI.analyzeNet(SI.context(planeBoard(parenPlanes, [...sig, via("gv", "GND", 20.5, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "via"); assert.equal(n.returns[0].status, "ok");

  // Mixed positive pour (Signal layer) + negative Plane layer on GND.
  const mixedStack = S.build(["Signal", "Signal", "Plane", "Signal"], [, "Mid1", "GND"]).layers;
  const mixedItems = [poly("g1", "GND", "Inner 1", 0, 0, 60, 40), ...sig];
  n = SI.analyzeNet(SI.context(planeBoard(mixedStack, mixedItems), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "missing-via", "positive pour + negative plane still require stitching via");
  n = SI.analyzeNet(SI.context(planeBoard(mixedStack, [...mixedItems, via("gv", "GND", 20.8, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "via", "GND stitching via joins positive pour and negative plane");
  assert.equal(n.returns[0].status, "ok");

  // Negative plane on a non-reference net (VCC) is skipped for GND stitching and flagged as net-change.
  const gndVcc = S.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "VCC"]).layers;
  n = SI.analyzeNet(SI.context(planeBoard(gndVcc, [...sig, farPad("vp", "VCC"), via("gv", "GND", 20.5, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "net-change", "GND via does not stitch GND plane to VCC negative plane");
  assert.equal(n.returns[0].status, "fail");
  const cap = {id: "c1", kind: "part", ref: "C9", def: "x", x: 22, y: 5, angle: 0, pinNets: {1: "GND", 2: "VCC"}};
  n = SI.analyzeNet(SI.context(planeBoard(gndVcc, [...sig, cap]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "capacitor"); assert.equal(n.returns[0].by, "C9");

  // Two VCC negative planes skip a GND via (non-reference net) and report missing-via.
  const vccPlanes = S.build(["Signal", "Plane", "Plane", "Signal"], [, "VCC", "VCC"]).layers;
  n = SI.analyzeNet(SI.context(planeBoard(vccPlanes, [...sig, farPad("vp", "VCC"), via("gv", "GND", 20.5, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "missing-via", "non-reference GND via does not stitch VCC negative planes");

  // Unassigned Plane layers (no net, generic names) emit unassigned-plane warning (not missing-via or net-change).
  n = SI.analyzeNet(SI.context(board([...sig, via("gv", "GND", 20.5, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "unassigned-plane", "unassigned Plane layers emit unassigned-plane");
  assert.equal(n.returns[0].status, "warn");
  assert.equal(SI.planeNet(board([]), defs, "Inner 1"), S.UNASSIGNED_PLANE);

  // doc.layerNames (with generic layer names) and space/underscore/hyphen Plane labels.
  {
    const bLayerNames = planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"]).layers, [...sig, via("gv", "GND", 20.5, 5)]);
    bLayerNames.layerNames = {"Inner 1": "GND Plane", "Inner 2": "GND_Plane"};
    const rNames = SI.analyzeNet(SI.context(bLayerNames, defs, {}), "SIG").returns[0];
    assert.equal(rNames.kind, "via");
    assert.deepEqual(rNames.refsFrom, [{layer: "Inner 1", net: "GND"}]);
    assert.deepEqual(rNames.refsTo, [{layer: "Inner 2", net: "GND"}]);

    const hyphenBoard = planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"], [, "VCC-Plane", "VCC_Plane"]).layers,
      [...sig, via("vv", "VCC", 20.5, 5)]);
    assert.equal(SI.analyzeNet(SI.context(hyphenBoard, defs, {}), "SIG").returns[0].kind, "via");

    // Custom non-supply net via "REF_Plane" / "REF-Plane" when net exists on board.
    const customNameBoard = planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"], [, "SIGREF_Plane", "SIGREF-Plane"]).layers,
      [...sig, via("sv", "SIGREF", 20.5, 5)]);
    assert.equal(SI.analyzeNet(SI.context(customNameBoard, defs, {}), "SIG").returns[0].kind, "via");
  }

  // Split negative planes (GND on left, VCC on right of Inner 1) produce split-crossing under a Top track.
  {
    const splitNeg = planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"]).layers, [
      {...poly("sp1", "GND", "Inner 1", 0, 0, 20, 40), powerPlane: {sourceLayer: "PLANE1"}},
      {...poly("sp2", "VCC", "Inner 1", 20.5, 0, 60, 40), powerPlane: {sourceLayer: "PLANE1"}},
      {...poly("sp3", "GND", "Inner 2", 0, 0, 60, 40), powerPlane: {sourceLayer: "PLANE2"}},
      track("t1", "SIG", "Top", .2, [[5, 5], [35, 5]])
    ]);
    const sn = SI.analyzeNet(SI.context(splitNeg, defs, {}), "SIG");
    const sc = sn.events.find(e => e.kind === "split-crossing");
    assert.ok(sc, "split negative plane produces split-crossing");
    assert.equal(sc.from, "GND"); assert.equal(sc.to, "VCC");
  }

  // pours-only fallback on Plane layers when WafflePCBPours is not loaded (no polygon items).
  {
    const poursOnlyDoc = planeBoard(S.build(["Signal", "Plane", "Plane", "Signal"]).layers, [...sig, via("gv", "GND", 20.5, 5)]);
    poursOnlyDoc.pcbDrawing = {pours: [
      {layer: "Inner 1", net: "GND", count: 0, data: "", bounds: [0, 0, 60, 40]},
      {layer: "Inner 2", net: "GND", count: 0, data: "", bounds: [0, 0, 60, 40]}
    ]};
    const savedPours = globalThis.WafflePCBPours;
    delete globalThis.WafflePCBPours;
    try {
      const pn = SI.analyzeNet(SI.context(poursOnlyDoc, defs, {}), "SIG");
      assert.equal(pn.returns[0].kind, "via", "pours-only fallback resolves plane net without WafflePCBPours");
      assert.equal(pn.returns[0].status, "ok");
    } finally { globalThis.WafflePCBPours = savedPours; }
  }

  // A single shelved or keepout polygon on a GND Plane layer does not remove the whole plane.
  {
    const shelvedDoc = planeBoard(gndPlanes, [
      farPad("gp", "GND"),
      {...poly("sh1", "GND", "Inner 1", 0, 0, 10, 10), shelved: true},
      ...sig
    ]);
    const sn = SI.analyzeNet(SI.context(shelvedDoc, defs, {}), "SIG");
    assert.equal(sn.events.some(e => e.kind === "no-reference"), false, "shelved polygon on GND Plane does not drop whole plane");
    assert.equal(sn.returns[0].kind, "missing-via", "GND Plane still resolves despite shelved polygon");

    const keepoutDoc = planeBoard(gndPlanes, [
      farPad("gp", "GND"),
      {...poly("ko1", "", "Inner 1", 0, 0, 10, 10), keepout: true},
      ...sig
    ]);
    const kn = SI.analyzeNet(SI.context(keepoutDoc, defs, {}), "SIG");
    assert.equal(kn.events.some(e => e.kind === "no-reference"), false, "keepout polygon on GND Plane does not drop whole plane");
    assert.equal(kn.returns[0].kind, "missing-via", "GND Plane still resolves despite keepout polygon");

    // Net-less polygon (logo) or filled graphic on a GND Plane layer does not drop the whole plane.
    const logoDoc = planeBoard(gndPlanes, [
      farPad("gp", "GND"),
      poly("logo", "", "Inner 1", 2, 2, 6, 6),
      {id: "gfx", kind: "graphic", layer: "Inner 1", fill: true, closed: true, points: [[40, 20], [45, 20], [45, 25], [40, 25]]},
      ...sig
    ]);
    const ln = SI.analyzeNet(SI.context(logoDoc, defs, {}), "SIG");
    assert.equal(ln.events.some(e => e.kind === "no-reference"), false, "net-less logo/graphic does not drop GND Plane");
    assert.equal(ln.returns[0].kind, "missing-via", "GND Plane still resolves despite net-less artwork");
  }

  // Poured negative powerPlane regions with antipads around the signal via.
  const pp1 = {...poly("pp1", "GND", "Inner 1", 0, 0, 60, 40), powerPlane: {sourceLayer: "PLANE1"}};
  const pp2 = {...poly("pp2", "GND", "Inner 2", 0, 0, 60, 40), powerPlane: {sourceLayer: "PLANE2"}};
  if (globalThis.WafflePCBPours) {
    const ring = pts => { const b = new Uint8Array(4 + pts.length * 16), dv = new DataView(b.buffer); dv.setUint32(0, pts.length, true); pts.forEach((p, i) => { dv.setFloat64(4 + 16 * i, p[0] / .00000254, true); dv.setFloat64(12 + 16 * i, -p[1] / .00000254, true); }); return b; };
    const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let k = 0; for (const x of a) { o.set(x, k); k += x.length; } return o; };
    const b64 = u => { let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s); };
    const antipadData = b64(cat(ring([[0, 0], [60, 0], [60, 40], [0, 40]]), ring([[19.5, 4.5], [20.5, 4.5], [20.5, 5.5], [19.5, 5.5]])));
    const pouredDoc = planeBoard(gndPlanes, [pp1, pp2, ...sig, via("gv", "GND", 20.8, 5)]);
    pouredDoc.pcbDrawing = {pours: [
      {layer: "Inner 1", net: "GND", polygon: "pp1", count: 2, data: antipadData, bounds: [0, 0, 60, 40]},
      {layer: "Inner 2", net: "GND", polygon: "pp2", count: 2, data: antipadData, bounds: [0, 0, 60, 40]}
    ]};
    n = SI.analyzeNet(SI.context(pouredDoc, defs, {}), "SIG");
    assert.equal(n.returns[0].kind, "via", "poured negative planes with antipads still stitch via GND");
    assert.equal(n.returns[0].status, "ok");
    // Even if WafflePCBPours is not loaded, poured powerPlane items keep their net.
    const savedPours = globalThis.WafflePCBPours;
    delete globalThis.WafflePCBPours;
    try {
      n = SI.analyzeNet(SI.context(pouredDoc, defs, {}), "SIG");
      assert.equal(n.returns[0].kind, "via", "powerPlane polygons keep their net without WafflePCBPours");
      assert.equal(n.returns[0].status, "ok");
    } finally { globalThis.WafflePCBPours = savedPours; }
  }

  // Custom non-supply net name on negative Plane layers + non-reference plane between GND planes.
  const customPlanes = S.build(["Signal", "Plane", "Plane", "Plane", "Signal"], [, "REF_RET", "VCC", "REF_RET"]).layers;
  n = SI.analyzeNet(SI.context(planeBoard(customPlanes, [...sig, via("rf", "REF_RET", 50, 30), via("vv", "VCC", 20.4, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "missing-via", "non-reference VCC via does not stitch REF_RET planes");
  assert.deepEqual(n.returns[0].refsFrom, [{layer: "Inner 1", net: "REF_RET"}]);
  assert.deepEqual(n.returns[0].refsTo, [{layer: "Inner 3", net: "REF_RET"}]);
  n = SI.analyzeNet(SI.context(planeBoard(customPlanes, [...sig, via("rv", "REF_RET", 20.6, 5)]), defs, {}), "SIG");
  assert.equal(n.returns[0].kind, "via", "custom net REF_RET stitches across negative planes");
  assert.equal(n.returns[0].status, "ok");

  // Cutout on an unpoured negative Plane layer creates a void under a track (including overlapping & out-of-outline cutouts).
  const cutoutDoc = planeBoard(gndPlanes, [
    farPad("gp", "GND"),
    {id: "cut1", kind: "polygon", cutout: true, layer: "Inner 1", points: [[10, 4], [12, 4], [12, 6], [10, 6]]},
    {id: "cut2", kind: "polygon", cutout: true, layer: "Inner 1", points: [[11, 4], [13, 4], [13, 6], [11, 6]]},
    {id: "cutOut", kind: "polygon", cutout: true, layer: "Inner 1", points: [[58, 10], [65, 10], [65, 14], [58, 14]]},
    track("t1", "SIG", "Top", .2, [[5, 5], [20, 5]])
  ]);
  const cIdx = SI.copperIndex(cutoutDoc, defs, "Inner 1", "Plane");
  assert.equal(cIdx.at(11.5, 5), -1, "overlapping cutouts stay void (not inverted to solid copper)");
  assert.equal(cIdx.at(62, 12), -1, "out-of-outline cutout stays void (not phantom copper)");
  n = SI.analyzeNet(SI.context(cutoutDoc, defs, {}), "SIG");
  const cutVoid = n.events.find(e => e.kind === "void" && e.ref === "Inner 1");
  assert.ok(cutVoid, "cutout on unpoured negative Plane layer produces a void");
  close(cutVoid.length, 3, 1e-6);

  // Incremental sub-doc (missing Plane cutouts or far-away split polygons) preserves Plane geometry via boardNetsDoc.
  const subNoCutout = {...cutoutDoc, items: [track("t1", "SIG", "Top", .2, [[5, 5], [20, 5]])]};
  const subCutRes = SI.analyzeNet(SI.context(subNoCutout, defs, {boardNetsDoc: cutoutDoc}), "SIG");
  const subCutVoid = subCutRes.events.find(e => e.kind === "void" && e.ref === "Inner 1");
  assert.ok(subCutVoid, "boardNetsDoc preserves Plane cutout in incremental sub-doc");
  close(subCutVoid.length, 3, 1e-6);

  const farSplitFull = board([poly("p3v3", "3V3", "Inner 1", 0, 0, 10, 10), track("t1", "SIG", "Top", .2, [[40, 20], [55, 20]])]);
  farSplitFull.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "GND"]).layers};
  const farSplitSub = {...farSplitFull, items: [track("t1", "SIG", "Top", .2, [[40, 20], [55, 20]])]};
  const farSplitRes = SI.analyzeNet(SI.context(farSplitSub, defs, {boardNetsDoc: farSplitFull}), "SIG");
  assert.ok(farSplitRes.events.some(e => e.kind === "void"), "far-away split polygon prevents false solid-plane assumption in sub-doc");
}

// ---- 4. crosstalk against the formula -----------------------------------------------------
{
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g2", "GND", "Inner 2", 0, 0, 60, 40),
    track("a", "AGG", "Top", .2, [[5, 10], [35, 10]]), track("v", "VIC", "Top", .2, [[5, 10.4], [35, 10.4]])]);
  const ctx = SI.context(doc, defs, {rise: .1}), n = SI.analyzeNet(ctx, "VIC");
  assert.equal(n.crosstalk.length, 1);
  const x = n.crosstalk[0];
  assert.equal(x.aggressor, "AGG"); assert.equal(x.relation, "same"); close(x.length, 30, 1e-6); close(x.minGap, .2, 1e-6);
  // Independent evaluation of the model from the coupled-line modes.
  const g = I.geometry(S.get(doc).layers, "Top"), r = I.solve({...g, w: .2, s: .2});
  const Ce = Math.sqrt(r.eeffEven) / r.zeven, Co = Math.sqrt(r.eeffOdd) / r.zodd, Le = r.zeven * Math.sqrt(r.eeffEven), Lo = r.zodd * Math.sqrt(r.eeffOdd);
  const kc = (Co - Ce) / (Co + Ce), kl = (Le - Lo) / (Le + Lo), Kb = (kc + kl) / 4;
  close(x.kb, Kb, 1e-9, "Kb = (Cm/C + Lm/L)/4");
  const v = 299.792458 / Math.sqrt((r.eeffEven + r.eeffOdd) / 2), lsat = v * .1 / 2;
  assert.ok(30 > lsat, "30 mm saturates at 0.1 ns");
  close(x.next, Kb, 1e-9, "saturated NEXT = Kb");
  close(x.fext, 30 / (2 * v * .1) * Math.abs(kc - kl), 1e-9, "FEXT = Lc/(2 v Tr)·|Cm/C − Lm/L|");
  assert.ok(x.next > .005 && x.next < .1, "a plausible microstrip NEXT at s = w: " + x.next);
  // Short runs scale linearly below saturation.
  const short = SI.crosstalk({kb: .04, kf: 0, length: 10, v: 150, rise: 1});
  close(short.lsat, 75, 1e-9); close(short.next, .04 * 10 / 75, 1e-12); assert.equal(short.saturated, false);
  // Kb falls with the gap; a homogeneous stripline has no FEXT.
  const k1 = SI.kb(g, .2, .2), k2 = SI.kb(g, .2, .6);
  assert.ok(k2.kb < k1.kb / 2, "coupling falls with spacing");
  const strip = I.geometry(S.build(["Plane", "Signal", "Plane"]).layers, "Inner 1"), ks = SI.kb(strip, .15, .2);
  assert.ok(Math.abs(ks.kf) < 1e-3, "stripline Cm/C ≈ Lm/L (no FEXT): " + ks.kf);
  // Broadside estimate: monotonic in offset and symmetric.
  const b0 = SI.broadside(.2, .2, .035, .2, .4, 0), b1 = SI.broadside(.2, .2, .035, .2, .4, 1);
  assert.ok(b0.kb > b1.kb && b1.kb > 0);
  // Diff-pair mates do not count as crosstalk; far tracks are ignored.
  const doc2 = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), track("a", "AGG", "Top", .2, [[5, 10], [35, 10]]), track("v", "VIC", "Top", .2, [[5, 14], [35, 14]])]);
  assert.equal(SI.analyzeNet(SI.context(doc2, defs, {}), "VIC").crosstalk.length, 0, "4 mm away is outside the search");
}

// ---- 4b. the walk: from the loose ends, then round what loops are left -----------------------
{
  const seg = (id, a, b) => ({id, a, b, len: Math.hypot(b[0] - a[0], b[1] - a[1])});
  // A path (p1, p2) with its ends at (0,0) and (2,0); a loop (q1..q4) apart from it, and one (r1..r3)
  // with a tail (r4) off one corner.
  const segs = [seg("q1", [10, 0], [11, 0]), seg("p2", [1, 0], [2, 0]), seg("q2", [11, 0], [11, 1]), seg("r1", [20, 0], [21, 0]), seg("q3", [11, 1], [10, 1]),
    seg("r2", [21, 0], [21, 1]), seg("p1", [0, 0], [1, 0]), seg("q4", [10, 1], [10, 0]), seg("r3", [21, 1], [20, 0]), seg("r4", [21, 1], [22, 2])];
  const w = SI.walk(segs), order = w.map(x => x.s.id + (x.fwd ? "+" : "-"));
  assert.deepEqual(order, ["p1+", "p2+", "r4-", "r2-", "r3+", "r1+", "q1+", "q4-", "q3-", "q2-"], "loose ends first (by place), then the loop left (from its first place in order)");
  assert.equal(new Set(w.map(x => x.s)).size, segs.length, "every segment once");
  close(w.at(-1).d1, segs.reduce((t, x) => t + x.len, 0), 1e-12, "the running length");
}

// ---- 5. diff pairs: coupled Zdiff, uncoupled runs, skew and phase ----------------------------
{
  const rules = R.create();
  rules.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
  rules.list = rules.list.filter(r => r.type !== "diffPairsRouting");
  rules.list.push({id: "dp-1", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: {kind: "all"}, widthMin: .1, widthPreferred: .15, widthMax: .3,
    gapMin: .1, gapPreferred: .15, gapMax: .2, maxUncoupled: 3, layers: {}});
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), poly("g2", "GND", "Inner 2", 0, 0, 60, 40),
    track("p1", "USB_P", "Top", .15, [[0, 10], [20, 10]]), track("n1", "USB_N", "Top", .15, [[0, 10.3], [12, 10.3], [12, 14], [20, 14]])]);
  const rep = SI.analyze(doc, defs, {project: projectOf(doc, rules), diffTarget: 100});
  const p = rep.pairs.find(x => x.name === "USB");
  assert.ok(p, "pair analysed");
  close(p.lengthP, 20, 1e-6); close(p.lengthN, 12 + 3.7 + 8, 1e-6); close(p.skew, 3.7, 1e-6);
  close(p.uncoupledP, 8, 1e-6, "P is uncoupled beyond x = 12");
  assert.ok(p.uncoupled > 3 && p.status === "fail", "uncoupled run over Max Uncoupled Length");
  close(p.worstPhase, 3.7, 1e-6, "phase mismatch at the far end equals the detour");
  // On a board from an Altium file the figure is judged as the rule check judges it (rules.js judgement).
  for (const [from, over, status] of [[{}, 13e-6, "fail"], [{sourceArcVersion: 1}, 13e-6, "ok"], [{sourceArcVersion: 1}, 60e-6, "fail"]]) {
    const near = JSON.parse(JSON.stringify(rules)), other = {...doc, ...from}; near.list.find(r => r.id === "dp-1").maxUncoupled = Math.max(p.uncoupledP, p.uncoupledN) - over;
    assert.equal(SI.analyze(other, defs, {project: projectOf(other, near)}).pairs[0].status, status, JSON.stringify(from) + " " + over);
  }
  const pn = rep.nets.find(n => n.net === "USB_P"), g = I.geometry(S.get(doc).layers, "Top");
  const coupled = [...pn.results.values()].flat().find(x => x.coupled);
  close(coupled.z, I.solve({...g, w: .15, s: .15}).zdiff, .01, "coupled piece: Zdiff at the actual gap");
  assert.equal(coupled.target, 100);
  const unc = [...pn.results.values()].flat().find(x => x.coupled === false);
  close(unc.z, 2 * I.solve({...g, w: .15}).z, .01, "uncoupled piece: 2·Z0");
  assert.ok(rep.violations.some(v => v.kind === "diff-pair"));
  assert.ok(!rep.crosstalk.some(x => x.victim === "USB_P" && x.aggressor === "USB_N"), "mates are not aggressors");
}

// ---- 6. impedance profiles from the rules ---------------------------------------------------
{
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), track("t1", "RF", "Top", .3, [[5, 5], [25, 5]])]);
  doc.stackup.impedanceProfiles = [{id: "z50", name: "Z50", type: "single", target: 55, tolerance: 5, layers: {Top: {width: null, reference: [null, "Inner 1"], etch: 0, enabled: true}}}];
  const rules = R.create();
  rules.list = rules.list.filter(r => r.type !== "width");
  rules.list.push({id: "w1", type: "width", name: "W", comment: "", enabled: true, priority: 1, scope: {kind: "net", value: "RF"}, min: .1, preferred: .2, max: 1, impedanceProfile: "Z50"});
  const n = SI.analyzeNet(SI.context(doc, defs, {project: projectOf(doc, rules)}), "RF");
  assert.equal(n.source, "profile"); assert.equal(n.target, 55); assert.equal(n.tolerance, 5); assert.equal(n.profileName, "Z50");
}

// ---- 7. MCP op --------------------------------------------------------------------------------
{
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 20, 40), track("t1", "SIG", "Top", .2, [[5, 5], [35, 5]]), track("t9", "OTHER", "Top", .2, [[5, 5.4], [35, 5.4]])]);
  const p = {name: "P", library: [], documents: [doc]};
  const out = SI.headless({nets: ["SIG"]}, {project: () => p, board: () => doc, defsOf: () => defs, page: items => ({total: items.length, items})});
  assert.equal(out.items.length, 1); assert.equal(out.items[0].net, "SIG");
  assert.ok(out.items[0].events.length && out.items[0].pieces.length && out.items[0].crosstalk.length);
  assert.ok(out.violations.some(v => v.kind === "reference"));
  JSON.stringify(out);
}

// ---- 8. speed: one net on demand and the 25k-object board -----------------------------------
{
  const {d} = makeWaffleBenchmarkBoard(160);
  let k = 0;
  for (const i of d.items) if (i.kind === "track") i.net = "N" + (k++ % 3000);
  d.items.push(poly("gnd", "GND", "Bottom", 0, 0, 368, 275));
  d.stackup = {version: 1, layers: S.build(["Signal", "Signal"]).layers};
  assert.ok(d.items.length > 25000);
  let t0 = now();
  const ctx = SI.context(d, new Map(), {revision: 1});
  const tCtx = now() - t0;
  t0 = now(); SI.analyzeNet(ctx, "N1"); const tFirst = now() - t0;
  t0 = now(); SI.analyzeNet(ctx, "N2"); const tNet = now() - t0;
  t0 = now(); const rep = SI.analyze(d, new Map(), {context: ctx}); const tAll = now() - t0;
  assert.equal(rep.nets.length, 3000);
  console.log("si perf: context " + tCtx.toFixed(1) + " ms, first net " + tFirst.toFixed(1) + " ms, next net " + tNet.toFixed(2) + " ms, board " + tAll.toFixed(0) + " ms (" + rep.stats.segments + " segments)");
  assert.ok(tNet < 50, "a net on demand under 50 ms: " + tNet);
}
// ---- the context reads the board's rules as every other reader does ---------------------------
// The rule set compiled for a board is kept for its definitions (rules.js compiled): a context that
// asked without them compiled the rules again, and the next reader with them again, after every edit.
{
  for (const m of ["undo-store", "edit-summary"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 60, 40), track("t1", "SIG", "Top", .2, [[5, 5], [25, 5]])]), p = projectOf(doc), own = new Map();
  const U = WaffleUndoStore, J = WaffleJournal;
  U.reset(); J.touch(p); J.sync(p);
  const compiled = R.compiled(doc, {defs: own, project: p});
  SI.analyzeNet(SI.context(doc, own, {project: p}), "SIG");
  assert.equal(R.compiled(doc, {defs: own, project: p}), compiled, "the context compiled the rules once more");
  U.reset();
}
// ---- published SI piece / event / diff-pair coordinates do not alias live item.points ----------
{
  const dpRules = R.create();
  dpRules.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
  const tp = track("dp", "DP_P", "Top", .2, [[5, 10], [40, 10]]), tn = track("dn", "DP_N", "Top", .2, [[5, 10.35], [15, 10.35], [15, 12], [25, 12], [25, 10.35], [40, 10.35]]);
  const doc = board([poly("g1", "GND", "Inner 1", 0, 0, 20, 40), poly("g2", "GND", "Inner 1", 24, 0, 60, 40), tp, tn]);
  const res = SI.analyzeNet(SI.context(doc, defs, {project: projectOf(doc, dpRules)}), "DP_P");
  assert.ok(res.events.length > 0 && res.diff?.runs.length > 0, "has return-path events and uncoupled diff-pair runs");
  const snapPieces = JSON.stringify([...res.results.values()].flat().map(p => [p.a, p.b]));
  const snapEvents = JSON.stringify(res.events.map(e => e.at));
  const snapRuns = JSON.stringify(res.diff.runs.map(r => [r.a, r.b, r.points]));
  for (const pt of tp.points) { pt[0] += 7; pt[1] += 3; }
  for (const pt of tn.points) { pt[0] += 7; pt[1] += 3; }
  assert.equal(JSON.stringify([...res.results.values()].flat().map(p => [p.a, p.b])), snapPieces, "in-place point edit must not mutate published piece endpoints");
  assert.equal(JSON.stringify(res.events.map(e => e.at)), snapEvents, "in-place point edit must not mutate published event positions");
  assert.equal(JSON.stringify(res.diff.runs.map(r => [r.a, r.b, r.points])), snapRuns, "in-place point edit must not mutate published diff-pair run coordinates");
}
console.log("si ok");
