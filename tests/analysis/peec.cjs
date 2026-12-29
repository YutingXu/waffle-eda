"use strict";
// PEEC Layout Parasitics Extraction (app/packages/peec/peec.js):
// Verifies analytical closed-form accuracy for DC resistance, Grover/Rosa self partial inductance,
// Neumann mutual partial inductance (parallel, antiparallel, staggered, skewed, orthogonal),
// switching power-loop inductance, SPICE .subckt round-trip simulation, and MCP headless op.
// node tests/analysis/peec.cjs, or scripts/test-jsc.sh peec
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "stackup", "copper-solver", "peec"]) require(appFile(m + ".js"));
const S = require("../../extensions/spice/spice.js");

const P = WafflePEEC, ST = WaffleStackup;
const rel = (a, b) => Math.abs(a - b) / Math.max(1e-30, Math.abs(b));
const near = (a, b, tol, label) => assert.ok(rel(a, b) <= tol, (label || "") + ": got " + a + " vs want " + b + " (rel err " + (rel(a, b) * 100).toFixed(4) + " %)");
const log = s => globalThis.print ? print(s) : console.log(s);

// ---- 1. DC resistance: R = rho(T) * L / (w * t) exact to < 1e-6
{
  const L = 25, w = 1.2, t = 0.035; // mm
  const rho20 = 1.7241e-5; // Ohm*mm
  const r20 = P.dcResistanceBar(L, w, t, 20);
  const want20 = rho20 * L / (w * t);
  near(r20, want20, 1e-12, "DC bar resistance at 20 C");

  const r85 = P.dcResistanceBar(L, w, t, 85);
  const want85 = rho20 * (1 + 0.00393 * (85 - 20)) * L / (w * t);
  near(r85, want85, 1e-12, "DC bar resistance at 85 C");

  const hVia = 1.565, drill = 0.3, plating = 0.025;
  const rVia = P.dcResistanceVia(hVia, drill, plating, 25);
  const wantVia = rho20 * (1 + 0.00393 * 5) * hVia / (Math.PI * (drill + plating) * plating);
  near(rVia, wantVia, 1e-12, "DC via barrel resistance");
  log("PEEC DC resistance: bar " + (r20 * 1e3).toFixed(4) + " mOhm (err " + rel(r20, want20).toExponential(1) + "), via " + (rVia * 1e3).toFixed(4) + " mOhm");
}

// ---- 2. Grover self partial inductance: straight copper bar within < 0.1%
{
  for (const [L, w, t] of [[20, 1.0, 0.035], [50, 2.0, 0.070], [10, 0.5, 0.035]]) {
    const got = P.selfInductanceBar(L, w, t);
    const lM = L * 1e-3, wtM = (w + t) * 1e-3;
    const want = 2e-7 * lM * (Math.log(2 * lM / wtM) + 0.5 + 0.2235 * (wtM / lM));
    near(got, want, 1e-4, "Grover self-inductance " + L + "x" + w + "mm");
  }
  const lBar = P.selfInductanceBar(20, 1.0, 0.035);
  const lVia = P.selfInductanceVia(1.6, 0.3);
  assert.ok(lVia > 0.5e-9 && lVia < 2.5e-9, "via inductance physical range: " + (lVia * 1e9).toFixed(3) + " nH");
  log("PEEC Grover self-L (20x1 mm, 1 oz): " + (lBar * 1e9).toFixed(4) + " nH; 1.6 mm via: " + (lVia * 1e9).toFixed(4) + " nH");
}

// ---- 3. Neumann mutual partial inductance: parallel wires within < 1%, orthogonal = 0, skewed symmetric
{
  const L = 30, d = 2.0; // mm
  const f1 = {p1: [0, 0, 0], p2: [L, 0, 0]};
  const f2 = {p1: [0, d, 0], p2: [L, d, 0]};
  const f2Rev = {p1: [L, d, 0], p2: [0, d, 0]};
  const mPar = P.mutualInductance(f1, f2);
  const mAnti = P.mutualInductance(f1, f2Rev);
  const lM = L * 1e-3, dM = d * 1e-3;
  // Exact textbook Neumann formula for equal parallel filaments:
  // M = (mu0 / 2pi) * [ l * asinh(l/d) - sqrt(l^2 + d^2) + d ]
  const wantM = 2e-7 * (lM * Math.asinh(lM / dM) - Math.hypot(lM, dM) + dM);
  near(mPar, wantM, 1e-6, "Neumann parallel mutual inductance");
  near(mAnti, -wantM, 1e-6, "Neumann antiparallel mutual inductance");

  // Orthogonal segments: M = 0 identically.
  const fOrth = {p1: [5, 2, 0], p2: [5, 22, 0]};
  assert.equal(P.mutualInductance(f1, fOrth), 0, "orthogonal segments have zero mutual inductance");

  // Arbitrary 3D skewed segments: symmetry M_12 == M_21 and positive projection.
  const fSkew = {p1: [2, 3, 0.2], p2: [22, 13, 1.4]};
  const m12 = P.mutualInductance(f1, fSkew), m21 = P.mutualInductance(fSkew, f1);
  assert.ok(m12 > 0, "positive acute-angle 3D mutual inductance");
  near(m12, m21, 1e-4, "3D mutual inductance reciprocity M_12 == M_21");
  log("PEEC Neumann mutual-L (30 mm, 2 mm pitch): " + (mPar * 1e9).toFixed(4) + " nH vs closed-form " + (wantM * 1e9).toFixed(4) + " nH (err " + (rel(mPar, wantM) * 100).toExponential(2) + " %)");
}

// ---- 4. Switching power-loop inductance & close-return cancellation + SPICE .subckt round-trip
{
  const twoLayer = {version: 1, layers: ST.build(["Signal", "Signal"]).layers};
  const fp2 = {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}, {number: "2", x: 0, y: 2, w: 1, h: 1, shape: "rect"}]};
  const defs = new Map([["cap", {id: "cap", name: "cap", footprint: fp2}]]);
  const makeLoopBoard = sepY => ({
    kind: "pcb", id: "b1", name: "BuckLoop", grid: 0.25,
    outline: [[0, 0], [50, 0], [50, 30], [0, 30]], stackup: twoLayer,
    items: [
      {id: "c1", kind: "part", ref: "C1", def: "cap", x: 5, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}},
      {id: "q1", kind: "part", ref: "Q1", def: "cap", x: 35, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}},
      {id: "t1", kind: "track", net: "VIN", layer: "Top", width: 1.0, points: [[5, 10], [35, 10]]},
      {id: "t2", kind: "track", net: "GND", layer: "Top", width: 1.0, points: [[5, 10 + sepY], [35, 10 + sepY]]}
    ]
  });

  const tight = P.extract(makeLoopBoard(1.5), defs, {nets: ["VIN", "GND"], returnNet: "GND", kMin: 0.001, subcktName: "BUCK_LOOP"});
  const wide = P.extract(makeLoopBoard(15.0), defs, {nets: ["VIN", "GND"], returnNet: "GND", kMin: 0.001});
  assert.ok(tight.summary.loopInductanceNH < wide.summary.loopInductanceNH * 0.75,
    "tight return path lowers loop inductance via mutual cancellation: " + tight.summary.loopInductanceNH + " nH vs " + wide.summary.loopInductanceNH + " nH");
  assert.ok(tight.summary.mutualInductanceNH < 0, "antiparallel return yields negative mutual sum");
  assert.ok(tight.couplings.length === 1 && tight.couplings[0].k > 0.3, "strong mutual coupling k=" + tight.couplings[0]?.k);

  // SPICE .subckt round-trip simulation: excite VIN forward and short Q1_1 to Q1_2 so current returns through GND!
  const ports = tight.subckt.ports;
  assert.ok(ports.length >= 4, "subckt has 4 pad ports: " + ports.join(", "));
  const fTest = 1e6; // 1 MHz
  const roundTripDeck = [
    "* PEEC .subckt round-trip verification",
    tight.subckt.text,
    // Drive C1_1 (VIN in) with AC 1A current source, tie Q1_1 to Q1_2 (load short), ground C1_2 (GND return).
    "Xloop " + ports.join(" ") + " BUCK_LOOP",
    "Isrc 0 C1_1 DC 1 AC 1",
    "Rshort Q1_1 Q1_2 1u",
    "Rgnd C1_2 0 1u",
    ".op",
    ".end"
  ].join("\n");
  const opRes = S.simulate(roundTripDeck, {type: "op"});
  const rSimMOhm = opRes.nodes.C1_1 * 1e3; // 1 A -> V(C1_1) = R_loop
  near(rSimMOhm, tight.summary.loopResistanceMOhm, 1e-3, "SPICE .subckt DC loop resistance round-trip");

  const acRes = S.simulate(roundTripDeck, {type: "ac", sweep: "lin", points: 1, fstart: fTest, fstop: fTest});
  const vSig = S.signal(acRes, "C1_1");
  const lSimNH = (vSig.im[0] / (2 * Math.PI * fTest)) * 1e9;
  near(lSimNH, tight.summary.loopInductanceNH, 2e-3, "SPICE .subckt AC loop inductance round-trip (with K mutual coupling)");
  log("PEEC loop round-trip: tight L=" + tight.summary.loopInductanceNH + " nH (SPICE AC " + lSimNH.toFixed(4) + " nH), R=" + tight.summary.loopResistanceMOhm + " mOhm (SPICE DC " + rSimMOhm.toFixed(4) + " mOhm); wide L=" + wide.summary.loopInductanceNH + " nH");

  // MCP headless entry point.
  const host = {project: () => ({documents: [makeLoopBoard(1.5)], library: [...defs.values()]}), board: p => p.documents[0], defsOf: () => defs};
  const hRes = P.headless({nets: ["VIN", "GND"], return_net: "GND"}, host);
  assert.equal(hRes.document_id, "b1");
  assert.ok(hRes.subckt.includes(".subckt PCB_PARASITICS"));
  near(hRes.summary.loopInductanceNH, tight.summary.loopInductanceNH, 1e-6, "PEEC headless summary");
}

// ---- 5. Adversarial regressions: coincident d=0, stacked 4-layer microstrip (~4.4 nH), PD K matrix & cap, Bottom pads/unplated holes
{
  // 5a. Coincident overlapping identical 10 mm bars (d = 0): M must equal +L_self (positive, k -> 1), NEVER negative!
  const lSelf10 = P.selfInductanceBar(10, 1.0, 0.035);
  const fCoin = {p1: [0, 0, 0], p2: [10, 0, 0], widthMm: 1.0, thickMm: 0.035};
  const mCoin = P.mutualInductance(fCoin, fCoin);
  assert.ok(mCoin > 0, "coincident d=0 mutual inductance must be strictly positive, got " + (mCoin * 1e9) + " nH");
  near(mCoin, lSelf10, 0.05, "coincident d=0 mutual inductance matches +L_self");

  // 5b. Stacked 4-layer 2 mm wide VIN on Top directly over 2 mm wide GND on Inner 1 (dz = 0.235 mm), 30 mm long:
  // Parallel-plate / Hoer-Love loop inductance ≈ mu0 * dz / w * l ≈ 4.43 nH (finite-width GMD essential; zero-width filament broke to 0.023 nH!).
  const stack4 = {version: 1, layers: [
    {type: "Signal", key: "Top", thickness: 0.035},
    {type: "Dielectric", material: "FR-4", thickness: 0.200},
    {type: "Plane", key: "Inner 1", thickness: 0.035},
    {type: "Dielectric", material: "FR-4", thickness: 1.065},
    {type: "Plane", key: "Inner 2", thickness: 0.035},
    {type: "Dielectric", material: "FR-4", thickness: 0.200},
    {type: "Signal", key: "Bottom", thickness: 0.035}
  ]};
  const stackedBoard = {
    kind: "pcb", id: "b-stack", name: "Stacked4L", grid: 0.25,
    outline: [[0, 0], [50, 0], [50, 20], [0, 20]], stackup: stack4,
    items: [
      {id: "t_vin", kind: "track", net: "VIN", layer: "Top", width: 2.0, points: [[5, 10], [35, 10]]},
      {id: "t_gnd", kind: "track", net: "GND", layer: "Inner 1", width: 2.0, points: [[5, 10], [35, 10]]}
    ]
  };
  const stacked = P.extract(stackedBoard, new Map(), {nets: ["VIN", "GND"], returnNet: "GND", kMin: 0.001});
  // Exact 3D finite-width Hoer-Love / Rosa strip-pair loop inductance (w=2mm, t=0.035mm, dz=0.235mm, l=30mm) is 3.51 nH
  // (below the infinite-width no-fringing parallel-plate upper bound mu0*dz/w*l = 4.43 nH due to edge fringing).
  near(stacked.summary.loopInductanceNH, 3.5086, 0.03, "stacked 2mm traces at dz=0.235mm (30mm long) vs exact Hoer-Love 3.51 nH");

  // 5c. 3 closely spaced parallel tracks: emitted SPICE K matrix must be strictly positive-definite (Cholesky passes, det(K) > 0)!
  const threeBoard = {
    kind: "pcb", id: "b-3t", name: "ThreeTracks", grid: 0.25,
    outline: [[0, 0], [50, 0], [50, 20], [0, 20]], stackup: stack4,
    items: [
      {id: "t1", kind: "track", net: "SW", layer: "Top", width: 0.2, points: [[5, 10.0], [35, 10.0]]},
      {id: "t2", kind: "track", net: "SW", layer: "Top", width: 0.2, points: [[5, 10.22], [35, 10.22]]},
      {id: "t3", kind: "track", net: "SW", layer: "Top", width: 0.2, points: [[5, 10.44], [35, 10.44]]}
    ]
  };
  const r3 = P.extract(threeBoard, new Map(), {nets: ["SW"], kMin: 0});
  const K3 = r3.subckt.emittedK;
  assert.equal(P.choleskyPD(K3, 3), true, "3-track emitted SPICE K matrix must be strictly PD");
  const det3 = 1 - K3[0][1] ** 2 - K3[0][2] ** 2 - K3[1][2] ** 2 + 2 * K3[0][1] * K3[0][2] * K3[1][2];
  assert.ok(det3 > 0, "det(K3) must be > 0, got " + det3);

  // 5d. maxCouplings cap enforced even when kMin=0, and capped K remains strictly PD.
  const manyItems = [];
  for (let i = 0; i < 12; i++) manyItems.push({id: "tm" + i, kind: "track", net: "SW", layer: "Top", width: 0.5, points: [[5, 2 + i * 0.8], [25, 2 + i * 0.8]]});
  const rCap = P.extract({...threeBoard, items: manyItems}, new Map(), {nets: ["SW"], kMin: 0, maxCouplings: 15});
  assert.ok(rCap.subckt.kCount <= 15, "maxCouplings cap must bound emitted K cards: " + rCap.subckt.kCount);
  assert.equal(P.choleskyPD(rCap.subckt.emittedK, rCap.filaments.length), true, "capped K matrix must be strictly PD");

  // 5e. Bottom-side part pads (no double-mirror), unplated hole skipped, PTH pad barrel extracted.
  const botDefs = new Map([
    ["p_top", {id: "p_top", name: "PartTop", footprint: {pads: [
      {number: "1", x: 2, y: 0, w: 1, h: 1, layer: "Top"},
      {number: "MH", x: 0, y: 3, w: 3, h: 3, drill: 3, plated: false, holeOnly: true}
    ]}}],
    ["p_bot", {id: "p_bot", name: "PartBot", mirrorOf: "p_top", footprint: {pads: [
      {number: "1", x: -2, y: 0, w: 1, h: 1, layer: "Bottom"},
      {number: "2", x: 2, y: 0, w: 1.4, h: 1.4, drill: 0.6, layer: "Multi", plated: true},
      {number: "MH", x: 0, y: 3, w: 3, h: 3, drill: 3, plated: false, holeOnly: true}
    ]}}]
  ]);
  const botBoard = {
    kind: "pcb", id: "b-bot", name: "BotPads", grid: 0.25,
    outline: [[0, 0], [40, 0], [40, 20], [0, 20]], stackup: stack4,
    items: [
      {id: "u_bot", kind: "part", ref: "U1", def: "p_bot", x: 10, y: 10, angle: 0, layer: "Bottom", pinNets: {"1": "SW", "2": "SW", "MH": "SW"}},
      {id: "tb1", kind: "track", net: "SW", layer: "Bottom", width: 0.5, points: [[8, 10], [12, 10]]},
      {id: "tt1", kind: "track", net: "SW", layer: "Top", width: 0.5, points: [[12, 10], [22, 10]]}
    ]
  };
  const rBot = P.extract(botBoard, botDefs, {nets: ["SW"]});
  assert.ok(rBot.subckt.ports.includes("U1_1"), "Bottom-side pad at (8,10) resolved without double-mirror: " + rBot.subckt.ports.join(", "));
  assert.ok(!rBot.subckt.ports.some(p => p.includes("MH")), "unplated mounting hole must be excluded from copper ports");
  assert.ok(rBot.filaments.some(f => f.kind === "via" && f.layer === "PTH"), "plated through-hole pad barrel bridging Top & Bottom tracks must be extracted");
  log("PEEC adversarial: coincident d=0 M=" + (mCoin * 1e9).toFixed(3) + " nH (L_self=" + (lSelf10 * 1e9).toFixed(3) + " nH); stacked 4L L_loop=" + stacked.summary.loopInductanceNH + " nH; 3-track det(K)=" + det3.toFixed(5));
}

// ---- 6. Algorithmic parity: block Cholesky & PD projection, O(M^2) Prim MST ties, spatial graph/PTH & heap Dijkstra
{
  // Naive dense O(N^3) Cholesky oracle for parity verification.
  const naiveCholeskyPD = (mat, n, minPivot = 1e-8) => {
    if (n <= 1) return true;
    const R = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
      let s = mat[i][j];
      for (let k = 0; k < j; k++) s -= R[i * n + k] * R[j * n + k];
      if (i === j) { if (!(s > minPivot)) return false; R[i * n + j] = Math.sqrt(s); }
      else R[i * n + j] = s / R[j * n + j];
    }
    return true;
  };
  const naiveProjectPD = (K, n) => {
    if (n <= 1 || naiveCholeskyPD(K, n, 1e-7)) return 1;
    const scaled = a => Array.from({length: n}, (_, i) => Float64Array.from({length: n}, (__, j) => i === j ? 1 : K[i][j] * a));
    let lo = 0, hi = 1;
    for (let it = 0; it < 26; it++) { const mid = 0.5 * (lo + hi); if (naiveCholeskyPD(scaled(mid), n, 1e-6)) lo = mid; else hi = mid; }
    return lo * 0.999;
  };

  // Edge cases: n=0, n=1, isolated non-positive diagonal, lower-triangular-only matrix, multi-component non-PD shrinkage.
  assert.equal(P.choleskyPD([], 0), true);
  assert.equal(P.choleskyPD([[1]], 1), true);
  assert.equal(P.choleskyPD([[1, 0], [0, -0.5]], 2), false, "isolated negative diagonal must fail choleskyPD");
  assert.equal(P.choleskyPD([[1, 0], [0.5, 1]], 2), true, "lower-triangular-only PD matrix accepted");
  assert.equal(P.choleskyPD([[1, 0], [1.2, 1]], 2), false, "lower-triangular-only non-PD matrix rejected");

  // Isolated non-positive diagonal must project onto the unit-diagonal PD cone identically to dense oracle.
  const kIsoZero = [new Float64Array([1, 0, 0]), new Float64Array([0, 0, 0]), new Float64Array([0, 0, 1])];
  const pIsoZero = P.projectCouplingPD(kIsoZero, 3);
  assert.equal(pIsoZero.scale, naiveProjectPD(kIsoZero, 3), "projectCouplingPD on isolated zero diagonal must match dense oracle");
  assert.equal(P.choleskyPD(pIsoZero.K, 3), true, "projected isolated-zero matrix must be strictly PD");
  assert.equal(pIsoZero.K[1][1], 1, "projected matrix restores unit diagonal");

  // Multi-block matrix (isolated nodes + 3 blocks of varying sizes, one non-PD block): exact bit-identical scale.
  const n = 24;
  const K = Array.from({length: n}, () => new Float64Array(n));
  for (let i = 0; i < n; i++) K[i][i] = 1;
  // Block A (indices 0..4): PD
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) K[i][j] = K[j][i] = 0.25;
  // Block B (indices 8..13): non-PD (all off-diag = -0.35 -> min eig = 1 - 0.35*5 = -0.75 < 0)
  for (let i = 8; i < 14; i++) for (let j = i + 1; j < 14; j++) K[i][j] = K[j][i] = -0.35;
  // Block C (indices 18..21): mildly non-PD (off-diag = -0.4)
  for (let i = 18; i < 22; i++) for (let j = i + 1; j < 22; j++) K[i][j] = K[j][i] = -0.4;
  assert.equal(P.choleskyPD(K, n), naiveCholeskyPD(K, n));
  const proj = P.projectCouplingPD(K, n);
  assert.equal(proj.scale, naiveProjectPD(K, n), "block-Cholesky projectCouplingPD scale must match dense oracle exactly");
  assert.equal(P.choleskyPD(proj.K, n), true);
  assert.equal(naiveCholeskyPD(proj.K, n), true);

  // Zone-bridge O(M^2) Prim MST parity on grid-aligned pads with exact distance ties & duplicates.
  const stack2 = {version: 1, layers: ST.build(["Signal", "Signal"]).layers};
  const zonePads = [];
  for (let gx = 0; gx < 4; gx++) for (let gy = 0; gy < 4; gy++) {
    zonePads.push({id: "zp_" + gx + "_" + gy, kind: "pad", number: "1", net: "GND", x: 10 + gx * 5, y: 10 + gy * 5, w: 1, h: 1, layer: "Top", plated: true});
  }
  // Duplicate coincident pad (d=0 <= 1e-3 skipped)
  zonePads.push({id: "zp_dup", kind: "pad", number: "1", net: "GND", x: 10, y: 10, w: 1, h: 1, layer: "Top", plated: true});
  const zoneBoard = {
    kind: "pcb", id: "b-zone-parity", name: "ZoneParity", outline: [[0, 0], [50, 0], [50, 50], [0, 50]], stackup: stack2,
    items: [{id: "poly_z", kind: "polygon", net: "GND", layer: "Top", points: [[5, 5], [45, 5], [45, 45], [5, 45]]}, ...zonePads]
  };
  const rZone = P.extract(zoneBoard, new Map(), {nets: ["GND"]});
  assert.equal(rZone.filaments.length, 15, "4x4 grid has 15 MST zone bridges (duplicate skipped)");
  for (const f of rZone.filaments) assert.ok(Math.abs(f.lengthMm - 5) < 1e-9, "every MST bridge on 5mm grid has exact length 5mm");

  // Heap Dijkstra shortest-path parity on diamond/multi-hop graph with >8 nodes & PTH pads.
  const fp1 = {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0.5, plated: true, layer: "Multi"}]};
  const dDefs = new Map([["p", {id: "p", name: "P", footprint: fp1}]]);
  const pathItems = [
    {id: "uA", kind: "part", ref: "J1", def: "p", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "PWR"}},
    {id: "uB", kind: "part", ref: "J2", def: "p", x: 30, y: 0, angle: 0, layer: "Top", pinNets: {"1": "PWR"}},
    // Short path: (0,0)->(10,0)->(20,0)->(30,0) = 30 mm
    {id: "ts", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[0, 0], [10, 0], [20, 0], [30, 0]]},
    // Longer alternate path: (0,0)->(0,15)->(30,15)->(30,0) = 60 mm
    {id: "tl", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[0, 0], [0, 15], [10, 15], [20, 15], [30, 15], [30, 0]]},
    // Extra tracks on Bottom touching J1 and J2 to trigger PTH barrel extraction across >8 filaments
    {id: "tb", kind: "track", net: "PWR", layer: "Bottom", width: 0.5, points: [[0, 0], [5, -5], [15, -5], [25, -5], [30, 0]]}
  ];
  const pathBoard = {kind: "pcb", id: "b-path", name: "Path", outline: [[-5, -10], [35, -10], [35, 20], [-5, 20]], stackup: stack2, items: pathItems};
  const rPath = P.extract(pathBoard, dDefs, {nets: ["PWR"], from: {ref: "J1", pin: "1"}, to: {ref: "J2", pin: "1"}});
  assert.equal(rPath.loop.segmentCount, 3, "binary-heap Dijkstra selects exact 3-segment 30 mm shortest path");
  // Two routes of one length: the one whose nodes were reached first is taken, not the one the heap happens to hold on top.
  const w = (id, width, ...points) => ({id, kind: "track", net: "N", layer: "Top", width, points});
  const j = (ref, x) => ({id: ref, kind: "part", ref, def: "P", x, y: 0, angle: 0, layer: "Top", pinNets: {"1": "N"}});
  const twin = {kind: "pcb", id: "b-twin", name: "Twin", outline: [[-20, -20], [30, -20], [30, 20], [-20, 20]], stackup: stack2, items: [j("J1", 0), j("J2", 10),
    w("stub", .2, [0, 0], [0, 2]), w("wide1", 1, [0, 0], [5, 5]), w("thin1", .1, [0, 0], [5, -5]), w("wide2", 1, [5, 5], [10, 0]), w("thin2", .1, [5, -5], [10, 0])]};
  const rTwin = P.extract(twin, new Map([["P", {id: "P", footprint: {pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, shape: "rect", layers: ["Top"]}]}}]]), {nets: ["N"], from: {ref: "J1", pad: "1"}, to: {ref: "J2", pad: "1"}});
  assert.ok(Math.abs(rTwin.summary.loopResistanceMOhm - 7.1033) < 1e-3, "the wide route, reached first: " + rTwin.summary.loopResistanceMOhm);
  assert.ok(rPath.filaments.filter(f => f.layer === "PTH").length === 2, "spatial PTH barrel detection finds both J1 and J2 barrels");

  // Round 2 regressions: ULP boundary PTH barrel detection (>8 track endpoints), non-finite track/pad guards, lower-tri PD projection.
  {
    const ulpPthItems = [
      {id: "p_ulp", kind: "pad", number: "1", net: "PWR", x: 0.65, y: 10, w: 0.8, h: 0.8, drill: 0.4, layer: "Multi", plated: true},
      // Track endpoints at x=0.05: hypot(0.05 - 0.65, 0) === 0.6 <= r (0.8*0.75=0.6), while 0.65 - 0.6 = 0.050000000000000044 > 0.05!
      {id: "t_top", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[0.05, 10], [-4, 10], [-8, 10], [-12, 10], [-16, 10], [-20, 10]]},
      {id: "t_bot", kind: "track", net: "PWR", layer: "Bottom", width: 0.5, points: [[0.05, 10], [4, 10], [8, 10], [12, 10], [16, 10], [20, 10]]},
      // Non-finite track & pad must be skipped without NaN/Infinity contamination.
      {id: "t_inf", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[0, 0], [Infinity, 0]]},
      {id: "p_nan", kind: "pad", number: "2", net: "PWR", x: NaN, y: 0, w: 1, h: 1, drill: 0.4, layer: "Multi", plated: true}
    ];
    const rUlp = P.extract({kind: "pcb", id: "b-ulp-pth", name: "UlpPth", outline: [[-25, -5], [25, -5], [25, 25], [-25, 25]], stackup: stack2, items: ulpPthItems}, new Map(), {nets: ["PWR"]});
    assert.equal(rUlp.filaments.filter(f => f.layer === "PTH").length, 1, "ULP boundary PTH pad at x=0.65 must detect Top+Bottom tracks at x=0.05");
    assert.ok(Number.isFinite(rUlp.summary.loopInductanceNH), "non-finite track/pad skipped cleanly");

    // Lower-triangular-only non-PD matrix projection produces symmetric strictly-PD matrix matching lower triangle.
    const kLower = [new Float64Array([1, 0]), new Float64Array([1.2, 1])];
    const pLower = P.projectCouplingPD(kLower, 2);
    assert.ok(pLower.scale < 1 && pLower.scale > 0.5, "lower-triangular non-PD matrix shrunk by valid factor");
    assert.equal(pLower.K[0][1], pLower.K[1][0], "projected matrix is symmetric");
    assert.ok(Math.abs(pLower.K[1][0] - 1.2 * pLower.scale) < 1e-12, "projected entry reflects lower-triangle value");
    assert.equal(P.choleskyPD(pLower.K, 2), true, "projected lower-triangular matrix is strictly PD");
  }
  log("PEEC algorithmic parity: block Cholesky, Prim MST ties, spatial graph/PTH, heap Dijkstra, ULP/non-finite verified");
}

log("peec: ok");
