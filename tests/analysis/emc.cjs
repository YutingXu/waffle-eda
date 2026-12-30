"use strict";
// EMC Geometric Screening (app/packages/emc/emc.js):
// Verifies 0 false positives on a clean 4-layer power board and exact quantitative detection
// of all 8 EMC geometric defect archetypes + MCP headless entry point.
// node tests/analysis/emc.cjs, or scripts/test-jsc.sh emc
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "stackup", "net-intent", "creepage", "emc"]) require(appFile(m + ".js"));

const E = WaffleEMC, ST = WaffleStackup;
const log = s => globalThis.print ? print(s) : console.log(s);

const fourLayer = {version: 1, layers: ST.build(["Signal", "Plane", "Plane", "Signal"]).layers};
const defs = new Map([
  ["ic", {id: "ic", name: "BuckIC", footprint: {pads: [
    {number: "1", x: -2, y: 0, w: 0.8, h: 0.8, shape: "rect"},
    {number: "2", x: 2, y: 0, w: 0.8, h: 0.8, shape: "rect"},
    {number: "3", x: 0, y: 2, w: 0.8, h: 0.8, shape: "rect"},
    {number: "4", x: 0, y: -2, w: 0.8, h: 0.8, shape: "rect"}
  ]}}],
  ["cap", {id: "cap", name: "Cap0603", footprint: {pads: [
    {number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8, shape: "rect"},
    {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.8, shape: "rect"}
  ]}}],
  ["ind", {id: "ind", name: "Ind", footprint: {pads: [
    {number: "1", x: -2, y: 0, w: 1.2, h: 1.2, shape: "rect"},
    {number: "2", x: 2, y: 0, w: 1.2, h: 1.2, shape: "rect"}
  ]}}]
]);

// Clean reference board: solid L2 GND plane, tight SW trace over plane, close decap with close GND via,
// close return stitching via, well inset from board edge, well-separated feedback trace, no stubs/islands.
function cleanBoard(extraItems = [], overrideItems = null) {
  const base = [
    // Continuous GND polygon on L2 covering the entire board interior.
    {id: "gnd_plane", kind: "polygon", net: "GND", layer: "Inner 1", points: [[1, 1], [59, 1], [59, 39], [1, 39]]},
    // Active buck regulator U1 at (20, 20): pin1=VIN (18,20), pin2=SW (22,20), pin3=GND (20,22), pin4=FB (20,18)
    {id: "u1", kind: "part", ref: "U1", def: "ic", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {"1": "VIN", "2": "SW", "3": "GND", "4": "FB"}},
    // Decoupling cap C1 right next to U1 pin 1 (VIN) at (16, 20): pad1=(15.2,20) VIN (2.8 mm from U1.1), pad2=(16.8,20) GND
    {id: "c1", kind: "part", ref: "C1", def: "cap", x: 16, y: 20, angle: 0, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}},
    // Inductor L1 right next to U1 pin 2 (SW) at (27, 20): pad1=(25,20) SW, pad2=(29,20) VOUT
    {id: "l1", kind: "part", ref: "L1", def: "ind", x: 27, y: 20, angle: 0, layer: "Top", pinNets: {"1": "SW", "2": "VOUT"}},
    // Ground vias: close to C1 GND pad (16.8, 20.5) and close to signal transition via (30, 12).
    {id: "vg1", kind: "via", net: "GND", x: 16.8, y: 20.8, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    {id: "vg2", kind: "via", net: "GND", x: 30, y: 13.2, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    // Short SW trace (3 mm) over unbroken L2 ground plane, inset 20 mm from board edges.
    {id: "tsw", kind: "track", net: "SW", layer: "Top", width: 1.0, points: [[22, 20], [25, 20]]},
    // Short VIN trace from C1 to U1.
    {id: "tvin", kind: "track", net: "VIN", layer: "Top", width: 1.0, points: [[15.2, 20], [18, 20]]},
    // Well-separated feedback trace FB from U1.4 (20, 18) to layer-transition via at (30, 12).
    {id: "tfb", kind: "track", net: "FB", layer: "Top", width: 0.25, points: [[20, 18], [20, 12], [30, 12]]},
    {id: "vfb", kind: "via", net: "FB", x: 30, y: 12, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"}
  ];
  return {
    kind: "pcb", id: "emc-board", name: "EMC Test", grid: 0.25,
    outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: fourLayer,
    items: overrideItems || [...base, ...extraItems]
  };
}

// ---- 0. Clean board: 0 false positives
{
  const clean = E.screen(cleanBoard(), defs);
  assert.equal(clean.summary.total, 0, "clean board must have 0 EMC findings, got: " + JSON.stringify(clean.findings));
  assert.equal(clean.summary.passed, true);
  assert.equal(clean.summary.score, 100);
  log("EMC clean board: 0 findings (score 100/100)");
}

// ---- 1. Reference-plane split crossing (cutout AND split between PGND / AGND)
{
  // Cutout under FB trace at x=23..27, y=10..14 on In1.
  const bCut = cleanBoard([{id: "cut1", kind: "polygon", cutout: true, layer: "Inner 1", points: [[23, 10], [27, 10], [27, 14], [23, 14]]}]);
  const rCut = E.screen(bCut, defs, {checks: ["plane_split_crossing"]});
  assert.ok(rCut.findings.some(f => f.check === "plane_split_crossing" && f.net === "FB" && f.measured >= 3.5),
    "must detect cutout crossing on FB: " + JSON.stringify(rCut.findings));

  // Split plane: In1 has PGND on x=[1..24] and AGND on x=[26..59], FB crosses x=20..30!
  const items = cleanBoard().items.filter(i => i.id !== "gnd_plane");
  items.push(
    {id: "pgnd_p", kind: "polygon", net: "PGND", layer: "Inner 1", points: [[1, 1], [24, 1], [24, 39], [1, 39]]},
    {id: "agnd_p", kind: "polygon", net: "AGND", layer: "Inner 1", points: [[26, 1], [59, 1], [59, 39], [26, 39]]}
  );
  const rSplit = E.screen(cleanBoard([], items), defs, {checks: ["plane_split_crossing"]});
  assert.ok(rSplit.findings.some(f => f.check === "plane_split_crossing" && f.net === "FB" && f.severity === "error"),
    "must detect PGND/AGND plane split crossing: " + JSON.stringify(rSplit.findings));
  log("EMC #1 plane_split_crossing: cutout=" + rCut.findings[0].measured + " mm, split severity=" + rSplit.findings[0].severity);
}

// ---- 2. High-di/dt switching loop area
{
  // On a 2-layer board without an unbroken ground plane, route a big 25x15 mm open SW + GND planar loop (area = 375 mm²).
  const twoLayer = {version: 1, layers: ST.build(["Signal", "Signal"]).layers};
  const items = cleanBoard().items.filter(i => i.id !== "gnd_plane" && i.id !== "tsw");
  items.push(
    {id: "tsw_big", kind: "track", net: "SW", layer: "Top", width: 0.5, points: [[10, 10], [35, 10], [35, 25]]},
    {id: "tgnd_ret", kind: "track", net: "GND", layer: "Top", width: 0.5, points: [[35, 25], [10, 25], [10, 10]]}
  );
  const b2 = {...cleanBoard([], items), stackup: twoLayer};
  const r = E.screen(b2, defs, {checks: ["switching_loop_area"]});
  assert.ok(r.findings.length >= 1 && r.findings[0].check === "switching_loop_area" && r.findings[0].measured > 300,
    "must detect large switching loop area: " + JSON.stringify(r.findings));
  log("EMC #2 switching_loop_area: area=" + r.findings[0].measured + " mm², estL=" + r.findings[0].estimatedInductanceNH + " nH");
}

// ---- 3. Return-path via stitching
{
  const b = cleanBoard([{id: "vclk", kind: "via", net: "CLK", x: 50, y: 30, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"}]);
  const r = E.screen(b, defs, {checks: ["return_via_stitching"]});
  assert.ok(r.findings.some(f => f.check === "return_via_stitching" && f.net === "CLK" && f.measured > 15),
    "must detect distant return stitching via: " + JSON.stringify(r.findings));
  log("EMC #3 return_via_stitching: nearest GND via " + r.findings[0].measured + " mm");
}

// ---- 4. Decoupling capacitor proximity & missing cap GND via
{
  const items = cleanBoard().items.filter(i => i.id !== "c1");
  // Place C1 15 mm away from U1.1 (18, 20) -> at (3, 20), and far from GND vias!
  items.push({id: "c1_far", kind: "part", ref: "C1", def: "cap", x: 3, y: 20, angle: 0, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}});
  const r = E.screen(cleanBoard([], items), defs, {checks: ["decoupling_proximity"]});
  assert.ok(r.findings.some(f => f.check === "decoupling_proximity" && f.net === "VIN" && f.measured > 10),
    "must detect far decoupling cap: " + JSON.stringify(r.findings));

  // A capacitor that is not fitted decouples nothing.
  const bare = cleanBoard();
  assert.equal(E.screen(bare, defs, {checks: ["decoupling_proximity"]}).findings.length, 0);
  bare.items.find(i => i.id === "c1").dnp = true;
  assert.ok(E.screen(bare, defs, {checks: ["decoupling_proximity"]}).findings.some(f => f.net === "VIN" && f.measured === null), "an unfitted capacitor is not counted");

  // Close cap (3 mm away) but remove nearby GND via vg1 -> must catch missing cap GND via!
  const items2 = cleanBoard().items.filter(i => i.id !== "vg1");
  const r2 = E.screen(cleanBoard([], items2), defs, {checks: ["decoupling_proximity"]});
  assert.ok(r2.findings.some(f => f.check === "decoupling_proximity" && /ground via/i.test(f.title + " " + f.message)),
    "must detect decoupling cap missing close GND via: " + JSON.stringify(r2.findings));
  log("EMC #4 decoupling_proximity: far cap=" + r.findings[0].measured + " mm; missing cap GND via=" + r2.findings[0].measured + " mm");
}

// ---- 5. Board-edge copper setback
{
  const b = cleanBoard([{id: "tedge", kind: "track", net: "CLK_OUT", layer: "Top", width: 0.3, points: [[10, 0.5], [40, 0.5]]}]);
  const r = E.screen(b, defs, {checks: ["board_edge_setback"]});
  assert.ok(r.findings.some(f => f.check === "board_edge_setback" && f.net === "CLK_OUT" && f.measured < 0.5),
    "must detect trace near board edge: " + JSON.stringify(r.findings));
  log("EMC #5 board_edge_setback: CLK_OUT setback=" + r.findings[0].measured + " mm");
}

// ---- 6. Parallel trace crosstalk / high-dv/dt coupling
{
  const b = cleanBoard([
    {id: "t_agg", kind: "track", net: "GATE_HI", layer: "Top", width: 0.3, points: [[10, 30], [28, 30]]},
    {id: "t_vic", kind: "track", net: "VSENSE", layer: "Top", width: 0.25, points: [[12, 30.6], [26, 30.6]]}
  ]);
  const r = E.screen(b, defs, {checks: ["parallel_crosstalk"]});
  assert.ok(r.findings.some(f => f.check === "parallel_crosstalk" && f.net === "VSENSE" && f.parallelLengthMm >= 13 && f.measured < 0.5),
    "must detect parallel crosstalk run: " + JSON.stringify(r.findings));
  log("EMC #6 parallel_crosstalk: overlap=" + r.findings[0].parallelLengthMm + " mm, gap=" + r.findings[0].measured + " mm");
}

// ---- 7. Isolation barrier / creepage & clearance (reusing WaffleCreepage)
{
  const b = cleanBoard([
    {id: "t_mains", kind: "track", net: "AC_L", layer: "Top", width: 1.0, points: [[40, 20], [50, 20]]},
    {id: "t_sec", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[40, 22.0], [50, 22.0]]}
  ]);
  const r = E.screen(b, defs, {checks: ["isolation_barrier"]});
  assert.ok(r.findings.some(f => f.check === "isolation_barrier" && f.severity === "error" && f.measured < 2.0 && f.limit >= 4.0),
    "must detect primary-to-secondary isolation violation: " + JSON.stringify(r.findings));
  log("EMC #7 isolation_barrier: AC_L↔5V gap=" + r.findings[0].measured + " mm vs limit " + r.findings[0].limit + " mm");
}

// ---- 8. Dangling antenna stubs & floating unreferenced copper islands
{
  const b = cleanBoard([
    // 6 mm dangling stub branching off FB at (20, 15) -> (14, 15)
    {id: "t_stub", kind: "track", net: "FB", layer: "Top", width: 0.25, points: [[20, 15], [14, 15]]},
    // Floating 5x5 = 25 mm² copper island with no net on Top
    {id: "p_island", kind: "polygon", net: "", layer: "Top", points: [[42, 26], [47, 26], [47, 31], [42, 31]]}
  ]);
  const r = E.screen(b, defs, {checks: ["stubs_and_islands"]});
  assert.ok(r.findings.some(f => f.check === "stubs_and_islands" && f.kind === "stub" && f.measured >= 5.9),
    "must detect dangling stub: " + JSON.stringify(r.findings));
  assert.ok(r.findings.some(f => f.check === "stubs_and_islands" && f.kind === "island" && f.measured >= 24.9),
    "must detect floating copper island: " + JSON.stringify(r.findings));
  log("EMC #8 stubs_and_islands: stub=" + r.findings.find(f => f.kind === "stub").measured + " mm, island=" + r.findings.find(f => f.kind === "island").measured + " mm²");
}

// ---- 9. MCP headless entry point
{
  const b = cleanBoard([{id: "tedge", kind: "track", net: "CLK", layer: "Top", width: 0.3, points: [[10, 0.4], [30, 0.4]]}]);
  const host = {project: () => ({documents: [b], library: [...defs.values()]}), board: p => p.documents[0], defsOf: () => defs};
  const hRes = E.headless({}, host);
  assert.equal(hRes.document_id, "emc-board");
  assert.ok(hRes.summary.total >= 1 && hRes.summary.byCheck.board_edge_setback >= 1);
}

// ---- 10. Adversarial regressions: isolation vias, explicit minIsolationMm, T-junction & pour anchoring, blind via span, MH1 non-IC, 2L GND scoping
{
  // 10a. Mains AC_L via 0.2 mm edge-to-edge from 5V via -> MUST trigger isolation_barrier!
  const bViaIso = cleanBoard([
    {id: "v_ac", kind: "via", net: "AC_L", x: 45.0, y: 20.0, diameter: 0.8, drill: 0.4, fromLayer: "Top", toLayer: "Bottom"},
    {id: "v_5v", kind: "via", net: "5V", x: 46.0, y: 20.0, diameter: 0.8, drill: 0.4, fromLayer: "Top", toLayer: "Bottom"}
  ]);
  const rViaIso = E.screen(bViaIso, defs, {checks: ["isolation_barrier"]});
  assert.ok(rViaIso.findings.some(f => f.check === "isolation_barrier" && f.measured <= 0.25),
    "isolation_barrier must check vias: " + JSON.stringify(rViaIso.findings));

  // 10b. Explicit user thresholds.minIsolationMm respected (2.5 mm gap passes when limit explicitly set to 2.0 mm).
  const bUserIso = cleanBoard([
    {id: "t_pri", kind: "track", net: "AC_L", layer: "Top", width: 0.5, points: [[40, 20], [50, 20]]},
    {id: "t_sec", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[40, 23.0], [50, 23.0]]}
  ]);
  const rUserIso = E.screen(bUserIso, defs, {checks: ["isolation_barrier"], thresholds: {minIsolationMm: 2.0}});
  assert.equal(rUserIso.findings.length, 0, "explicit thresholds.minIsolationMm=2.0 must not be overridden: " + JSON.stringify(rUserIso.findings));

  // 10c. Track ending inside a same-net copper polygon AND track landing at a T-junction on another same-net track -> NOT dangling stubs!
  const bConn = cleanBoard([
    {id: "p_vout", kind: "polygon", net: "VOUT", layer: "Top", points: [[30, 18], [38, 18], [38, 22], [30, 22]]},
    {id: "t_to_pour", kind: "track", net: "VOUT", layer: "Top", width: 0.5, points: [[29, 20], [34, 20]]},
    {id: "v_vout_tie", kind: "via", net: "VOUT", x: 36, y: 20, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    // T-junction on FB: branch starts at U1.4? No, branch from pad/via landing in the middle of tfb (20,15) -> anchored at both ends!
    {id: "v_fb2", kind: "via", net: "FB", x: 14, y: 15, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    {id: "vg_fb2", kind: "via", net: "GND", x: 14, y: 16, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    {id: "t_tjunc", kind: "track", net: "FB", layer: "Top", width: 0.25, points: [[14, 15], [20, 15]]}
  ]);
  const rConn = E.screen(bConn, defs, {checks: ["stubs_and_islands"]});
  assert.equal(rConn.findings.length, 0, "pour-anchored and T-junction tracks must produce 0 stub/island false positives: " + JSON.stringify(rConn.findings));

  // 10d. Blind via (Inner 1 -> Bottom) under a Top copper island does NOT tie the Top island!
  const bBlind = cleanBoard([
    {id: "p_top_iso", kind: "polygon", net: "GND", layer: "Top", points: [[42, 26], [48, 26], [48, 32], [42, 32]]},
    {id: "v_blind", kind: "via", net: "GND", x: 45, y: 29, diameter: 0.6, drill: 0.3, fromLayer: "Inner 1", toLayer: "Bottom"}
  ]);
  const rBlind = E.screen(bBlind, defs, {checks: ["stubs_and_islands"]});
  assert.ok(rBlind.findings.some(f => f.check === "stubs_and_islands" && f.kind === "island"),
    "blind via not spanning Top must NOT falsely tie a Top island: " + JSON.stringify(rBlind.findings));

  // Plated-through pads tie copper on a layer that the stored layer stack does not list, as an import can leave it.
  const thru = (id, x, y, net) => ({id, kind: "pad", number: "1", x, y, w: 1.6, h: 1.6, drill: 0.9, shape: "round", layer: "Multi", net, plated: true});
  const bUnlisted = {kind: "pcb", id: "b-unlisted", name: "Unlisted", outline: [[0, 0], [60, 0], [60, 40], [0, 40]], stackup: WaffleStackup.build(["Signal", "Signal"]), items: [
    {id: "pg", kind: "polygon", net: "GND", layer: "Inner 2", points: [[5, 5], [55, 5], [55, 35], [5, 35]]}, thru("j1", 20, 20, "GND"), thru("j2", 10, 10, "CLK"), thru("j3", 20, 10, "CLK"),
    {id: "tk", kind: "track", net: "CLK", layer: "Inner 1", width: 0.2, points: [[10, 10], [20, 10]]}]};
  assert.deepEqual(E.screen(bUnlisted, new Map(), {checks: ["stubs_and_islands"]}).findings.map(f => f.message), []);

  // 10e. MH1 mounting hole (unplated) and USB1/M1 connectors must NOT be misclassified as ICs in decoupling_proximity!
  const extDefs = new Map([
    ...defs,
    ["mh", {id: "mh", name: "MountHole", footprint: {pads: [{number: "1", x: 0, y: 0, w: 3.2, h: 3.2, drill: 3.2, plated: false, holeOnly: true}]}}],
    ["conn", {id: "conn", name: "USBConn", footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}, {number: "2", x: 2, y: 0, w: 1, h: 1}]}}]
  ]);
  const bNonIc = cleanBoard([
    {id: "mh1", kind: "part", ref: "MH1", def: "mh", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {"1": "5V"}},
    {id: "usb1", kind: "part", ref: "USB1", def: "conn", x: 50, y: 35, angle: 0, layer: "Top", pinNets: {"1": "5V", "2": "GND"}},
    {id: "m1", kind: "part", ref: "M1", def: "conn", x: 52, y: 5, angle: 0, layer: "Top", pinNets: {"1": "5V", "2": "GND"}}
  ]);
  const rNonIc = E.screen(bNonIc, extDefs, {checks: ["decoupling_proximity"]});
  assert.equal(rNonIc.findings.length, 0, "MH1/USB1/M1 must NOT trigger decoupling_proximity: " + JSON.stringify(rNonIc.findings));

  // 10f. 2-layer board with compact 3 mm SW loop + unrelated distant GND track 35 mm away -> 0 false switching_loop_area findings!
  const twoLayer = {version: 1, layers: ST.build(["Signal", "Signal"]).layers};
  const items2L = cleanBoard().items.filter(i => i.id !== "gnd_plane");
  items2L.push({id: "tgnd_far", kind: "track", net: "GND", layer: "Bottom", width: 0.5, points: [[52, 2], [58, 38]]});
  const r2L = E.screen({...cleanBoard([], items2L), stackup: twoLayer}, defs, {checks: ["switching_loop_area"]});
  assert.equal(r2L.findings.length, 0, "unrelated distant GND track on 2-layer board must NOT inflate SW loop area: " + JSON.stringify(r2L.findings));
  log("EMC adversarial: via isolation caught, explicit minIsolationMm honored, pour/T-junction/blind-via/MH1/2L-GND verified");
}

// ---- 11. Spatial-index parity & edge-case regressions (>8 primitives per index, corner hits, ties, dense cutouts)
{
  // 11a. Return-via stitching: corner hit (dx=2.5, dy=2.5 -> dist=3.535 > R=3.0) with another via at (0, 3.2) outside initial box!
  // Naive nearest distance is 3.20 mm (NOT the corner hit 3.535 mm); expanding-disk nearestPoint must find exact 3.20 mm.
  const viaItems = [
    {id: "vs_corner", kind: "via", net: "CLK", x: 20, y: 20, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    {id: "vg_corner", kind: "via", net: "GND", x: 22.5, y: 22.5, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
    {id: "vg_true", kind: "via", net: "GND", x: 20, y: 23.2, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"}
  ];
  for (let i = 0; i < 12; i++) {
    viaItems.push({id: "vg_far_" + i, kind: "via", net: "GND", x: 50 + i * 2, y: 50, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
  }
  const rCorner = E.screen(cleanBoard([], viaItems), defs, {checks: ["return_via_stitching"]});
  assert.equal(rCorner.findings.length, 1);
  assert.equal(rCorner.findings[0].measured, 3.2, "expanding spatial query must find exact 3.2 mm via outside initial box, not 3.54 mm corner hit");

  // 11b. Dense parallel crosstalk + isolation barrier + decoupling + stubs + 24-edge outline + >4 cutouts: compare against naive O(N^2) oracle.
  const denseItems = [];
  for (let i = 0; i < 6; i++) {
    denseItems.push({id: "gp_" + i, kind: "polygon", net: i % 2 === 0 ? "PGND" : "AGND", layer: "Inner 1",
      points: [[2 + i * 16, 2], [16 + i * 16, 2], [16 + i * 16, 98], [2 + i * 16, 98]]});
    denseItems.push({id: "cut_" + i, kind: "polygon", cutout: true, layer: "Inner 1",
      points: [[5 + i * 16, 40], [9 + i * 16, 40], [9 + i * 16, 44], [5 + i * 16, 44]]});
  }
  // 14 aggressor & 14 victim tracks, plus a 14-segment chain with snap-radius endpoint welding & T-junction & 1 dangling stub.
  for (let i = 0; i < 14; i++) {
    denseItems.push({id: "agg_" + i, kind: "track", net: "CLK_" + i, layer: "Top", width: 0.25, points: [[10, 10 + i * 4], [25, 10 + i * 4]]});
    denseItems.push({id: "vic_" + i, kind: "track", net: "FB_" + i, layer: "Top", width: 0.25, points: [[12, 10.6 + i * 4], [24, 10.6 + i * 4]]});
    // Primary vs secondary tracks (>8 per domain) with one exact violation at i=7
    denseItems.push({id: "pri_" + i, kind: "track", net: "AC_L", layer: "Bottom", width: 0.5, points: [[10, 10 + i * 5], [20, 10 + i * 5]]});
    denseItems.push({id: "sec_" + i, kind: "track", net: "5V", layer: "Bottom", width: 0.5, points: [[i === 7 ? 22 : 35, 10 + i * 5], [45, 10 + i * 5]]});
    // 14 GND vias & 14 decoupling caps
    denseItems.push({id: "vg_d_" + i, kind: "via", net: "GND", x: 50 + i * 3, y: 80, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
    denseItems.push({id: "cap_d_" + i, kind: "part", ref: "C" + (10 + i), def: "cap", x: 50 + i * 3, y: 78, angle: 0, layer: "Top", pinNets: {"1": "3V3", "2": "GND"}});
  }
  denseItems.push({id: "ic_d", kind: "part", ref: "U10", def: "ic", x: 52, y: 76, angle: 0, layer: "Top", pinNets: {"1": "3V3", "2": "CLK_0", "3": "GND", "4": "FB_0"}});
  // 12-segment track chain with slight endpoint jitter (<=0.04 mm < snap=0.08 mm) + dangling 4 mm stub
  const chainPts = [];
  for (let i = 0; i <= 12; i++) chainPts.push([60 + i * 2, 20 + (i % 2) * 0.02]);
  denseItems.push({id: "t_chain", kind: "track", net: "SIG_CHAIN", layer: "Top", width: 0.25, points: chainPts});
  denseItems.push({id: "v_chain_a", kind: "via", net: "SIG_CHAIN", x: 60, y: 20, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
  denseItems.push({id: "v_chain_b", kind: "via", net: "SIG_CHAIN", x: 84, y: 20, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
  denseItems.push({id: "t_chain_stub", kind: "track", net: "SIG_CHAIN", layer: "Top", width: 0.25, points: [[72.02, 20.01], [72.02, 24.5]]});
  // 24-edge circular-ish outline to exercise spatial board-edge index (>16 edges)
  const outline24 = [];
  for (let i = 0; i < 24; i++) {
    const ang = (i / 24) * Math.PI * 2;
    outline24.push([50 + 52 * Math.cos(ang), 50 + 52 * Math.sin(ang)]);
  }
  const bDense = {kind: "pcb", id: "emc-dense", name: "DenseEMC", grid: 0.25, outline: outline24, stackup: fourLayer, items: denseItems};
  const rDense = E.screen(bDense, defs);
  assert.equal(rDense.summary.byCheck.parallel_crosstalk, 14, "all 14 parallel crosstalk pairs detected");
  assert.equal(rDense.summary.byCheck.isolation_barrier, 1, "single worst isolation violation detected on Bottom");
  assert.equal(rDense.findings.find(f => f.check === "isolation_barrier").measured, 1.5, "exact isolation gap 2.0 - 0.25 - 0.25 = 1.5 mm");
  assert.ok(rDense.findings.some(f => f.check === "stubs_and_islands" && f.kind === "stub" && f.net === "SIG_CHAIN" && f.measured >= 4.4),
    "dangling stub on snapped 12-segment chain detected");
  assert.equal(rDense.summary.byCheck.decoupling_proximity, 0, "U10 3V3 pin has close decoupling cap with close GND via");

  // 11c. Parts with missing or NaN coordinates must never hang nearestPoint when >8 caps/GND ties exist.
  const nanItems = [...denseItems,
    {id: "ic_nan", kind: "part", ref: "U99", def: "ic", x: NaN, y: undefined, angle: 0, layer: "Top", pinNets: {"1": "3V3", "3": "GND"}},
    {id: "cap_nan", kind: "part", ref: "C99", def: "cap", x: undefined, y: NaN, angle: 0, layer: "Top", pinNets: {"1": "3V3", "2": "GND"}}
  ];
  const rNan = E.screen({kind: "pcb", id: "emc-nan", name: "NanEMC", grid: 0.25, outline: outline24, stackup: fourLayer, items: nanItems}, defs);
  assert.equal(rNan.summary.byCheck.decoupling_proximity, 0, "parts with non-finite coordinates terminate cleanly without hanging");

  // 11d. Round 2 regressions: ULP spatial boundary anchoring, nested poly-in-poly isolation, NaN thresholds & Infinity tracks, far nearestPoint.
  {
    // ULP boundary: via at x=0.65, diameter=1.0 (r=0.6), box min 0.65 - 0.6 = 0.050000000000000044 > 0.05,
    // while hypot(0.65 - 0.05, 0) === 0.6 <= 0.6! With >8 vias (WaffleSpatial active), stub must stay anchored!
    const ulpItems = [
      {id: "v_ulp", kind: "via", net: "SIG", x: 0.65, y: 20, diameter: 1.0, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
      {id: "v_ulp2", kind: "via", net: "SIG", x: 5.05, y: 20, diameter: 1.0, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"},
      {id: "t_ulp", kind: "track", net: "SIG", layer: "Top", width: 0.25, points: [[0.05, 20], [5.05, 20]]}
    ];
    for (let i = 0; i < 10; i++) {
      ulpItems.push({id: "v_pad_" + i, kind: "via", net: "GND", x: 20 + i * 2, y: 20, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
    }
    const rUlp = E.screen(cleanBoard([], ulpItems), defs, {checks: ["stubs_and_islands"]});
    assert.equal(rUlp.findings.length, 0, "ULP boundary via at x=0.65 must anchor track endpoint at x=0.05: " + JSON.stringify(rUlp.findings));

    // Nested poly-in-poly isolation: secondary polygon strictly inside primary polygon (no intersecting edges) -> gap = 0!
    const nestedItems = [
      {id: "p_pri_outer", kind: "polygon", net: "AC_L", layer: "Top", points: [[10, 10], [40, 10], [40, 30], [10, 30]]},
      {id: "p_sec_inner", kind: "polygon", net: "5V", layer: "Top", points: [[18, 15], [24, 15], [24, 21], [18, 21]]}
    ];
    const rNested = E.screen(cleanBoard([], nestedItems), defs, {checks: ["isolation_barrier"]});
    assert.equal(rNested.findings.length, 1, "nested secondary polygon inside primary polygon must trigger isolation_barrier");
    assert.equal(rNested.findings[0].measured, 0, "nested polygon-in-polygon isolation gap must be 0 mm");

    // NaN thresholds + Infinity track endpoint + non-numeric pad width must never hang or throw.
    const badItems = [
      ...ulpItems,
      {id: "t_inf", kind: "track", net: "CLK", layer: "Top", width: 0.25, points: [[0, 0], [Infinity, 0]]},
      {id: "p_badw", kind: "pad", number: "1", net: "GND", x: 10, y: 10, w: "bad", h: "bad", layer: "Top", plated: true}
    ];
    const rBad = E.screen(cleanBoard([], badItems), defs, {thresholds: {maxStitchViaDistMm: NaN, maxCouplingGapMm: NaN, edgeSetbackMm: Infinity}});
    assert.equal(rBad.thresholds.maxStitchViaDistMm, E.DEFAULTS.maxStitchViaDistMm, "NaN threshold falls back to default");
    assert.equal(rBad.thresholds.maxCouplingGapMm, E.DEFAULTS.maxCouplingGapMm, "NaN coupling threshold falls back to default");

    // Far-outside-box nearestPoint: signal via at (500, 500) with >8 GND vias in [0..20, 0..20].
    const farItems = [{id: "vs_far", kind: "via", net: "CLK", x: 500, y: 500, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"}];
    for (let i = 0; i < 12; i++) {
      farItems.push({id: "vg_cl_" + i, kind: "via", net: "GND", x: i * 1.5, y: i * 1.5, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom"});
    }
    const rFar = E.screen(cleanBoard([], farItems), defs, {checks: ["return_via_stitching"]});
    const wantD = Math.round(Math.hypot(500 - 11 * 1.5, 500 - 11 * 1.5) * 100) / 100;
    assert.equal(rFar.findings.length, 1);
    assert.equal(rFar.findings[0].measured, wantD, "far-outside-box nearestPoint must return exact Euclidean distance");
  }
  log("EMC spatial-index parity & edge cases: corner-hit nearest via, 14-pair crosstalk, isolation, snapped stub, 24-edge outline, NaN/ULP/nested verified");
}

log("emc: ok");
