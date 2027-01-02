"use strict";
if (!globalThis.WaffleElectricalMaterial && typeof require === "function") require("../../shared/engineering-constants/electrical-material.js");
if (!globalThis.WaffleCopperSolver && typeof require === "function") require("../../shared/geometry-graphics/copper-solver.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleLayers && typeof require === "function") require("../../kernel/model/layers.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// PEEC Layout Parasitics Extractor (app/packages/peec/peec.js)
// DOM-free headless partial-element equivalent circuit (filament PEEC) engine for PCB layouts.
//
// Model
//  * Extracts 3D copper filaments from tracks, vias, plated through-hole barrels, free pads, and
//    polygon/zone pad bridges using the board's layer stack-up (copper thickness t and z-mid heights).
//  * DC resistance: R_track = rho(T) * l / (w * t), R_via = rho(T) * dz / (pi * (d + tp) * tp).
//  * Self partial inductance (Grover / Rosa rectangular bar formula & Rosa cylindrical via formula).
//  * Mutual partial inductance M_ij:
//      - Distant parallel bars: exact closed-form Neumann filament integral.
//      - Close, stacked, or overlapping rectangular bars (d < 3*(w+t)): exact finite cross-section
//        width sub-filament quadrature (8x8 sub-filaments with self-GMD e^(-3/2)*(w_s+t)), accurately
//        capturing stacked parallel-plate loops and guaranteeing M -> +L_self > 0 when coincident.
//      - Arbitrary 3D skewed segments: analytical inner asinh integral + adaptive 8-point Gauss-Legendre.
//  * Positive-definite SPICE K matrix: Cholesky verification + PD cone projection after kMin & maxCouplings pruning.
//  * Units: mm (geometry), mOhm / Ohm (R), nH / H (L, M), °C (temperature).
globalThis.WafflePEEC = (() => {
  const MU0 = 4 * Math.PI * 1e-7;
  const MU0_2PI = 2e-7;
  const MU0_4PI = 1e-7;
  const MM = 1e-3;
  const GMD_K = Math.exp(-1.5); // 0.22313016 (exact rectangular bar self-GMD factor)
  const DEFAULTS = Object.freeze({temperature: 25, plating: 0.025, kMin: 0.01, maxFilaments: 400, maxCouplings: 2000, includeZones: true});
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const r4 = v => fin(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const r6 = v => fin(v) ? Math.round(v * 1e6) / 1e6 + 0 : v;

  // 8-point Gauss-Legendre nodes & weights on [0, 1].
  const GL8_X = [0.019855071751231884, 0.10166676129318663, 0.2372337950418355, 0.4082826787521751,
    0.5917173212478249, 0.7627662049581645, 0.8983332387068134, 0.9801449282487681];
  const GL8_W = [0.05061426814518813, 0.11119051722668723, 0.15685332293894364, 0.18134189168918099,
    0.18134189168918099, 0.15685332293894364, 0.11119051722668723, 0.05061426814518813];

  function rhoMm(tempC) {
    const EM = globalThis.WaffleElectricalMaterial;
    return EM?.rhoAt ? EM.rhoAt(tempC) : 1.7241e-5 * (1 + 0.00393 * ((tempC ?? 25) - 20));
  }

  // ------------------------------------------------------------------ analytical formulas (mm -> Ohms / Henries)
  function dcResistanceBar(lengthMm, widthMm, thicknessMm, tempC = 25) {
    if (!(lengthMm > 0) || !(widthMm > 0) || !(thicknessMm > 0)) return 0;
    return rhoMm(tempC) * lengthMm / (widthMm * thicknessMm);
  }

  function dcResistanceVia(heightMm, drillMm, platingMm = 0.025, tempC = 25) {
    if (!(heightMm > 0) || !(drillMm > 0) || !(platingMm > 0)) return 0;
    return rhoMm(tempC) * heightMm / (Math.PI * (drillMm + platingMm) * platingMm);
  }

  // Grover / Rosa partial self-inductance of a rectangular bar (inputs in mm -> Henries).
  function selfInductanceBar(lengthMm, widthMm, thicknessMm) {
    const l = lengthMm * MM, wt = (widthMm + thicknessMm) * MM;
    if (!(l > 0) || !(wt > 0)) return 0;
    const ratio = (2 * l) / wt;
    const term = ratio > 1.2
      ? Math.log(ratio) + 0.5 + 0.2235 * (wt / l)
      : Math.log(1 + ratio) + 0.5 * (l / (l + wt)) + 0.2235 * Math.min(1, wt / l);
    return Math.max(1e-15, MU0_2PI * l * term);
  }

  // Rosa partial self-inductance of a cylindrical via barrel (inputs in mm -> Henries).
  function selfInductanceVia(heightMm, drillMm) {
    const h = heightMm * MM, r = Math.max(1e-6, 0.5 * drillMm * MM);
    if (!(h > 0)) return 0;
    const hr = h / r, rh = r / h;
    const val = Math.log(hr + Math.hypot(1, hr)) - Math.hypot(1, rh) + rh + 0.25;
    return Math.max(1e-15, MU0_2PI * h * Math.max(0.05, val));
  }

  // Exact antiderivative for Neumann parallel-filament mutual inductance: F''(z) = 1 / sqrt(z^2 + d^2).
  function neumannF(z, d) {
    return z * Math.asinh(z / d) - Math.hypot(z, d);
  }

  // Exact Neumann integral for two parallel filaments with explicit perpendicular GMD dM > 0 (all SI meters -> H).
  function parallelIntegral(l1, l2, x0, dM, dotSign) {
    const d = Math.max(1e-9, dM);
    const integral = neumannF(x0 + l2, d) - neumannF(x0 + l2 - l1, d) - neumannF(x0, d) + neumannF(x0 - l1, d);
    return (dotSign >= 0 ? 1 : -1) * MU0_4PI * integral;
  }

  // Exact closed-form Neumann mutual inductance between two parallel 3D segments (mm -> H), with finite GMD floor.
  function mutualParallel(a0, a1, b0, b1, dotSign, gmdMm = 0) {
    const ux = (a1[0] - a0[0]) * MM, uy = (a1[1] - a0[1]) * MM, uz = (a1[2] - a0[2]) * MM;
    const l1 = Math.hypot(ux, uy, uz);
    const l2 = Math.hypot(b1[0] - b0[0], b1[1] - b0[1], b1[2] - b0[2]) * MM;
    if (!(l1 > 0) || !(l2 > 0)) return 0;
    const ex = ux / l1, ey = uy / l1, ez = uz / l1;
    const p0 = dotSign >= 0 ? b0 : b1;
    const rx = (p0[0] - a0[0]) * MM, ry = (p0[1] - a0[1]) * MM, rz = (p0[2] - a0[2]) * MM;
    const x0 = rx * ex + ry * ey + rz * ez;
    const d = Math.hypot(rx - x0 * ex, ry - x0 * ey, rz - x0 * ez);
    // Separated collinear bars (non-overlapping): exact positive collinear log formula.
    if (d < 1e-9 && (x0 >= l1 - 1e-12 || x0 + l2 <= 1e-12)) {
      const s = x0 >= l1 - 1e-12 ? x0 : -(x0 + l2);
      const g1 = s + l2, g2 = s + l2 - l1, g3 = s, g4 = Math.abs(s - l1);
      const safe = g => (g > 1e-12 ? g * Math.log(g) : 0);
      const val = safe(g1) - safe(g2) - safe(g3) + safe(g4);
      return (dotSign >= 0 ? 1 : -1) * MU0_4PI * Math.max(0, val);
    }
    const dEff = d < 1e-9 ? Math.max(1e-6, (gmdMm > 0 ? gmdMm : 0.05) * MM) : Math.max(d, gmdMm > 0 && d < gmdMm * MM * 0.25 ? gmdMm * MM : d);
    return parallelIntegral(l1, l2, x0, dEff, dotSign);
  }

  // Transverse width unit vector of a bar filament in 3D (in-plane perpendicular for horizontal tracks).
  function transverseVec(a0, a1) {
    const dx = a1[0] - a0[0], dy = a1[1] - a0[1], h = Math.hypot(dx, dy);
    if (h > 1e-9) return [-dy / h, dx / h, 0];
    return [1, 0, 0];
  }

  // Finite cross-section 8x8 width sub-filament quadrature for close, stacked, or coincident parallel bars (mm -> H).
  function mutualParallelFinite(f1, f2, dotSign) {
    const a0 = f1.p1, a1 = f1.p2, b0 = f2.p1, b1 = f2.p2;
    const ux = (a1[0] - a0[0]) * MM, uy = (a1[1] - a0[1]) * MM, uz = (a1[2] - a0[2]) * MM;
    const l1 = Math.hypot(ux, uy, uz);
    const l2 = Math.hypot(b1[0] - b0[0], b1[1] - b0[1], b1[2] - b0[2]) * MM;
    const ex = ux / l1, ey = uy / l1, ez = uz / l1;
    const p0 = dotSign >= 0 ? b0 : b1;
    const rx0 = (p0[0] - a0[0]) * MM, ry0 = (p0[1] - a0[1]) * MM, rz0 = (p0[2] - a0[2]) * MM;
    const x0 = rx0 * ex + ry0 * ey + rz0 * ez;
    const w1 = (f1.widthMm || 0.25) * MM, t1 = (f1.thicknessMm || 0.035) * MM;
    const w2 = (f2.widthMm || 0.25) * MM, t2 = (f2.thicknessMm || 0.035) * MM;
    const v1 = transverseVec(a0, a1), v2 = transverseVec(b0, b1);
    const nw = 16, ws1 = w1 / nw, ws2 = w2 / nw;
    const subSelfD = GMD_K * 0.5 * (ws1 + t1 + ws2 + t2);
    const pxBase = rx0 - x0 * ex, pyBase = ry0 - x0 * ey, pzBase = rz0 - x0 * ez;
    let total = 0;
    for (let i = 0; i < nw; i++) {
      const o1 = (-0.5 + (i + 0.5) / nw) * w1;
      for (let j = 0; j < nw; j++) {
        const o2 = (-0.5 + (j + 0.5) / nw) * w2;
        const dx = pxBase + o2 * v2[0] - o1 * v1[0];
        const dy = pyBase + o2 * v2[1] - o1 * v1[1];
        const dz = pzBase + o2 * v2[2] - o1 * v1[2];
        const dSub = Math.hypot(dx, dy, dz);
        // When sub-filaments are coincident or overlap within sub-filament width, use exact sub-filament self-GMD.
        const dEff = dSub < subSelfD ? Math.hypot(dSub, subSelfD) : dSub;
        total += parallelIntegral(l1, l2, x0, dEff, dotSign);
      }
    }
    return total / (nw * nw);
  }

  // Exact analytical inner integral + adaptive 8-point Gauss-Legendre quadrature for arbitrary 3D segments (mm -> H).
  function mutualInductance(f1, f2) {
    const a0 = f1.p1, a1 = f1.p2, b0 = f2.p1, b1 = f2.p2;
    const dx1 = (a1[0] - a0[0]) * MM, dy1 = (a1[1] - a0[1]) * MM, dz1 = (a1[2] - a0[2]) * MM;
    const dx2 = (b1[0] - b0[0]) * MM, dy2 = (b1[1] - b0[1]) * MM, dz2 = (b1[2] - b0[2]) * MM;
    const l1 = Math.hypot(dx1, dy1, dz1), l2 = Math.hypot(dx2, dy2, dz2);
    if (!(l1 > 1e-12) || !(l2 > 1e-12)) return 0;
    const u1x = dx1 / l1, u1y = dy1 / l1, u1z = dz1 / l1;
    const u2x = dx2 / l2, u2y = dy2 / l2, u2z = dz2 / l2;
    const cosTheta = u1x * u2x + u1y * u2y + u1z * u2z;
    if (Math.abs(cosTheta) < 1e-12) return 0;
    if (Math.abs(cosTheta) > 1 - 1e-9) {
      const p0 = cosTheta >= 0 ? b0 : b1;
      const rx = (p0[0] - a0[0]) * MM, ry = (p0[1] - a0[1]) * MM, rz = (p0[2] - a0[2]) * MM;
      const proj = rx * u1x + ry * u1y + rz * u1z;
      const dPerp = Math.hypot(rx - proj * u1x, ry - proj * u1y, rz - proj * u1z);
      const cs = Math.max((f1.widthMm || 0) + (f1.thicknessMm || 0), (f2.widthMm || 0) + (f2.thicknessMm || 0)) * MM;
      const hasFiniteDims = (f1.widthMm > 0 || f2.widthMm > 0) && f1.kind !== "via" && f2.kind !== "via";
      const overlapsLong = !(proj >= l1 - 1e-12 || proj + l2 <= 1e-12);
      if (hasFiniteDims && (dPerp < 3 * cs || (dPerp < 1e-9 && overlapsLong))) {
        return mutualParallelFinite(f1, f2, cosTheta);
      }
      const gmd = Math.max(0.05, GMD_K * 0.5 * ((f1.widthMm || 0.25) + (f1.thicknessMm || 0.035) + (f2.widthMm || 0.25) + (f2.thicknessMm || 0.035)));
      return mutualParallel(a0, a1, b0, b1, cosTheta, gmd);
    }
    const mx = 0.5 * ((a0[0] + a1[0]) - (b0[0] + b1[0])) * MM;
    const my = 0.5 * ((a0[1] + a1[1]) - (b0[1] + b1[1])) * MM;
    const mz = 0.5 * ((a0[2] + a1[2]) - (b0[2] + b1[2])) * MM;
    const midDist = Math.max(1e-5, Math.hypot(mx, my, mz));
    const nSub = Math.min(8, Math.max(1, Math.ceil(l1 / (2 * midDist))));
    const subLen = l1 / nSub;
    const gmdM = GMD_K * 0.5 * ((f1.widthMm || 0.25) + (f1.thicknessMm || 0.035) + (f2.widthMm || 0.25) + (f2.thicknessMm || 0.035)) * MM;
    const reg2 = Math.max(1e-12, gmdM * gmdM * 0.25);
    let sum = 0;
    for (let seg = 0; seg < nSub; seg++) {
      const sBase = seg * subLen;
      for (let q = 0; q < 8; q++) {
        const s = sBase + subLen * GL8_X[q];
        const px = a0[0] * MM + u1x * s, py = a0[1] * MM + u1y * s, pz = a0[2] * MM + u1z * s;
        const wx = px - b0[0] * MM, wy = py - b0[1] * MM, wz = pz - b0[2] * MM;
        const u0 = wx * u2x + wy * u2y + wz * u2z;
        const w2 = wx * wx + wy * wy + wz * wz;
        const rho = Math.sqrt(Math.max(reg2, w2 - u0 * u0));
        sum += GL8_W[q] * subLen * (Math.asinh((l2 - u0) / rho) - Math.asinh(-u0 / rho));
      }
    }
    return MU0_4PI * cosTheta * sum;
  }

  // ------------------------------------------------------------------ positive-definiteness (block Cholesky)
  // Decompose symmetric coupling matrix into connected components of its non-zero sparsity graph.
  // Orthogonal filaments (M = 0) and pruned SPICE matrices decompose into independent blocks,
  // reducing Cholesky from O(N^3) to O(sum |C_b|^3) with bit-identical pivots.
  function couplingComponents(mat, n, pairs) {
    const visited = new Uint8Array(n);
    const comps = [];
    if (pairs) {
      const adj = Array.from({length: n}, () => []);
      for (const p of pairs) {
        if (p.k === 0 || p.i === p.j) continue;
        adj[p.i].push(p.j);
        adj[p.j].push(p.i);
      }
      for (let i = 0; i < n; i++) {
        if (visited[i] || !adj[i].length) continue;
        const comp = [i];
        visited[i] = 1;
        for (let qi = 0; qi < comp.length; qi++) {
          const u = comp[qi];
          for (const v of adj[u]) if (!visited[v]) { visited[v] = 1; comp.push(v); }
        }
        comp.sort((a, b) => a - b);
        comps.push(comp);
      }
      return comps;
    }
    for (let i = 0; i < n; i++) {
      if (visited[i]) continue;
      let hasEdge = false;
      const rowI = mat[i];
      for (let j = i + 1; j < n; j++) if (rowI[j] !== 0 || mat[j][i] !== 0) { hasEdge = true; break; }
      if (!hasEdge) { visited[i] = 1; continue; }
      const comp = [i];
      visited[i] = 1;
      for (let qi = 0; qi < comp.length; qi++) {
        const u = comp[qi], row = mat[u];
        for (let v = 0; v < n; v++) if (!visited[v] && v !== u && (row[v] !== 0 || mat[v][u] !== 0)) { visited[v] = 1; comp.push(v); }
      }
      comp.sort((a, b) => a - b);
      comps.push(comp);
    }
    return comps;
  }

  function choleskyBlock(mat, comp, minPivot, alpha, R, unitDiag = false) {
    const m = comp.length;
    for (let a = 0; a < m; a++) {
      const u = comp[a], rowU = mat[u], aOff = a * m;
      for (let b = 0; b <= a; b++) {
        let s = a === b ? (unitDiag ? 1 : rowU[u]) : rowU[comp[b]] * alpha;
        const bOff = b * m;
        for (let k = 0; k < b; k++) s -= R[aOff + k] * R[bOff + k];
        if (a === b) {
          if (!(s > minPivot)) return false;
          R[aOff + a] = Math.sqrt(s);
        } else {
          R[aOff + b] = s / R[bOff + b];
        }
      }
    }
    return true;
  }

  function choleskyPD(mat, n, minPivot = 1e-8) {
    if (n <= 1) return true;
    for (let i = 0; i < n; i++) if (!(mat[i][i] > minPivot)) return false;
    const comps = couplingComponents(mat, n, null);
    if (!comps.length) return true;
    let maxM = 0;
    for (const c of comps) if (c.length > maxM) maxM = c.length;
    const R = new Float64Array(maxM * maxM);
    for (const c of comps) if (!choleskyBlock(mat, c, minPivot, 1, R, false)) return false;
    return true;
  }

  // Project symmetric unit-diagonal coupling matrix onto the strict positive-definite cone via shrinkage.
  function projectCouplingPD(K, n, pairs = null) {
    if (n <= 1) return {scale: 1, K};
    let diagOk = true;
    for (let i = 0; i < n; i++) if (!(K[i][i] > 1e-7)) { diagOk = false; break; }
    const comps = couplingComponents(K, n, pairs);
    if (diagOk && !comps.length) return {scale: 1, K};
    let maxM = 0;
    for (const c of comps) if (c.length > maxM) maxM = c.length;
    const R = maxM ? new Float64Array(maxM * maxM) : null;
    let lastFail = 0;
    const allPD = (alpha, minPivot, unitDiag) => {
      if (!comps.length) return true;
      if (!choleskyBlock(K, comps[lastFail], minPivot, alpha, R, unitDiag)) return false;
      for (let ci = 0; ci < comps.length; ci++) {
        if (ci === lastFail) continue;
        if (!choleskyBlock(K, comps[ci], minPivot, alpha, R, unitDiag)) { lastFail = ci; return false; }
      }
      return true;
    };
    if (diagOk && allPD(1, 1e-7, false)) return {scale: 1, K};
    let lo = 0, hi = 1;
    for (let it = 0; it < 26; it++) {
      const mid = 0.5 * (lo + hi);
      if (allPD(mid, 1e-6, true)) lo = mid; else hi = mid;
    }
    const alpha = lo * 0.999;
    const M = Array.from({length: n}, () => new Float64Array(n));
    for (let i = 0; i < n; i++) M[i][i] = 1;
    if (pairs) {
      for (const p of pairs) {
        if (p.i === p.j) continue;
        const v = p.k * alpha;
        M[p.i][p.j] = v;
        M[p.j][p.i] = v;
      }
    } else {
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) { const v = K[j][i] * alpha; M[i][j] = v; M[j][i] = v; }
      }
    }
    return {scale: alpha, K: M};
  }

  // ------------------------------------------------------------------ stackup & board geometry extraction
  function layerStack(doc, defs) {
    const S = globalThis.WaffleStackup;
    if (S?.copperStack) return S.copperStack(doc, defs);
    let list = null;
    if (S?.get) { try { list = S.get(doc, defs).layers; } catch { /* silent: probe */ list = null; } }
    if (!list?.length) return [{key: "Top", t: 0.035, zMid: 0.0175}, {key: "Bottom", t: 0.035, zMid: 1.5825}];
    const out = [];
    let z = 0;
    for (const l of list) {
      const t = +l.thickness || (l.type === "Signal" || l.type === "Plane" ? 0.035 : 0.2);
      if ((l.type === "Signal" || l.type === "Plane") && l.key) out.push({key: l.key, t, zMid: z + t * 0.5});
      z += t;
    }
    return out.length ? out : [{key: "Top", t: 0.035, zMid: 0.0175}, {key: "Bottom", t: 0.035, zMid: 1.5825}];
  }

  // Extract plated copper pads using Waffle owners (placedFootprint, Waffle.world, WaffleLayers.padLayer).
  function partPadsOf(doc, defs, netSet) {
    const out = [];
    const padLayerOf = (parent, p) => globalThis.WaffleLayers?.padLayer
      ? WaffleLayers.padLayer(parent, p) : (p.layer || (p.drill > 0 ? "Multi" : parent?.layer || "Top"));
    const isUnplated = (p, parent, layer) => {
      if (p.holeOnly || p.plated === false || layer === "Mechanical") return true;
      return globalThis.WaffleResolvedLand?.padPlated ? !WaffleResolvedLand.padPlated(p, parent, layer) : false;
    };
    for (const i of doc.items || []) {
      if (i.kind === "pad") {
        const layer = padLayerOf(null, i);
        if (isUnplated(i, null, layer)) continue;
        const net = i.net || "";
        if (!net || (netSet && !netSet.has(net)) || !fin(+i.x) || !fin(+i.y)) continue;
        out.push({ref: i.id || "PAD", partId: i.id || null, pin: String(i.number || "1"), net,
          x: +i.x, y: +i.y, layer, drill: +i.drill || 0, plated: true,
          w: +(i.w || i.diameter || 0.8), free: true});
        continue;
      }
      if (i.kind !== "part") continue;
      const fp = globalThis.Waffle?.placedFootprint ? Waffle.placedFootprint(defs, i, doc) : null;
      if (!fp?.pads?.length) continue;
      for (const p of fp.pads) {
        const layer = padLayerOf(i, p);
        if (isUnplated(p, i, layer)) continue;
        const net = i.pinNets?.[String(p.number)] ?? p.net ?? "";
        if (!net || (netSet && !netSet.has(net))) continue;
        const at = globalThis.Waffle?.world ? Waffle.world([+p.x || 0, +p.y || 0], i) : [(+i.x || 0) + (+p.x || 0), (+i.y || 0) + (+p.y || 0)];
        if (!fin(at[0]) || !fin(at[1])) continue;
        out.push({ref: i.ref || i.id, partId: i.id, pin: String(p.number), net, x: at[0], y: at[1],
          layer, drill: +p.drill || 0, plated: true, w: +(p.w || p.diameter || 0.8)});
      }
    }
    return out;
  }

  function extractFilaments(doc, defs, nets, opts = {}) {
    const stack = layerStack(doc, defs);
    const byLayer = new Map(stack.map((l, idx) => [l.key, {...l, idx}]));
    const topL = stack[0], botL = stack[stack.length - 1];
    const layerInfo = k => byLayer.get(k) || (/bot/i.test(String(k || "")) ? {...botL, idx: stack.length - 1} : {...topL, idx: 0});
    const netSet = nets?.length ? new Set(nets) : null;
    const temp = fin(opts.temperature) ? opts.temperature : DEFAULTS.temperature;
    const plating = fin(opts.plating) && opts.plating > 0 ? opts.plating : DEFAULTS.plating;
    const maxFil = opts.maxFilaments > 0 ? opts.maxFilaments : DEFAULTS.maxFilaments;
    const filaments = [], warnings = [];
    let arcWarned = false;

    for (const i of doc.items || []) {
      if (i.kind === "track" && Array.isArray(i.points) && i.points.length >= 2) {
        if (!i.net || (netSet && !netSet.has(i.net))) continue;
        const li = layerInfo(i.layer), w = Math.max(0.02, +i.width || 0.25);
        let pts = i.points;
        if (i.arc || i.bulge || i.curves) {
          if (globalThis.WaffleGeometryCurves?.trackPoints) pts = WaffleGeometryCurves.trackPoints(i) || pts;
          else if (!arcWarned) { warnings.push("Arc track geometry approximated as straight chord segments."); arcWarned = true; }
        }
        for (let k = 1; k < pts.length; k++) {
          const a = pts[k - 1], b = pts[k];
          if (!Array.isArray(a) || !Array.isArray(b) || !fin(a[0]) || !fin(a[1]) || !fin(b[0]) || !fin(b[1])) continue;
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (!fin(len) || !(len > 1e-4)) continue;
          filaments.push({
            id: "F" + (filaments.length + 1), kind: "track", net: i.net, layer: li.key, itemId: i.id || null,
            p1: [a[0], a[1], li.zMid], p2: [b[0], b[1], li.zMid],
            lengthMm: len, widthMm: w, thicknessMm: li.t,
            rOhm: dcResistanceBar(len, w, li.t, temp), lH: selfInductanceBar(len, w, li.t)
          });
        }
      } else if (i.kind === "via" && fin(i.x) && fin(i.y)) {
        if (!i.net || (netSet && !netSet.has(i.net))) continue;
        const la = layerInfo(i.fromLayer || topL.key), lb = layerInfo(i.toLayer || botL.key);
        const h = Math.abs(lb.zMid - la.zMid);
        if (!(h > 1e-4)) continue;
        const drill = Math.max(0.05, +i.drill || 0.3);
        filaments.push({
          id: "F" + (filaments.length + 1), kind: "via", net: i.net, layer: la.key + "->" + lb.key, itemId: i.id || null,
          p1: [i.x, i.y, la.zMid], p2: [i.x, i.y, lb.zMid],
          lengthMm: h, widthMm: drill, thicknessMm: plating, drillMm: drill,
          rOhm: dcResistanceVia(h, drill, plating, temp), lH: selfInductanceVia(h, drill)
        });
      }
    }

    const pads = partPadsOf(doc, defs, netSet);
    // Extract plated through-hole pad barrels when tracks connect to the pad on >1 copper layer.
    const hBoard = Math.abs(botL.zMid - topL.zMid);
    const pthPads = hBoard > 1e-4 ? pads.filter(p => p.drill > 0 && p.plated !== false) : [];
    if (pthPads.length) {
      const ptsByNet = new Map();
      for (const f of filaments) {
        if (f.kind !== "track") continue;
        let list = ptsByNet.get(f.net);
        if (!list) ptsByNet.set(f.net, list = []);
        list.push(f.p1, f.p2);
      }
      const spByNet = new Map();
      const SP = globalThis.WaffleSpatial;
      for (const [net, list] of ptsByNet) {
        spByNet.set(net, list.length > 8 && SP ? SP.create(list, p => [p[0], p[1], p[0], p[1]], 2) : list);
      }
      for (const pad of pthPads) {
        const entry = spByNet.get(pad.net);
        if (!entry) continue;
        const r = Math.max(0.5, pad.w * 0.75);
        const q = r + Math.max(1e-9, (Math.max(Math.abs(pad.x), Math.abs(pad.y)) + r) * 1e-12);
        const cand = Array.isArray(entry) ? entry : entry.query([pad.x - q, pad.y - q, pad.x + q, pad.y + q]);
        const touchedZ = new Set();
        for (const pt of cand) {
          if (Math.hypot(pt[0] - pad.x, pt[1] - pad.y) <= r) touchedZ.add(pt[2]);
        }
        if (touchedZ.size >= 2) {
          const zs = [...touchedZ].sort((a, b) => a - b), h = zs[zs.length - 1] - zs[0];
          if (h > 1e-4) {
            filaments.push({
              id: "F" + (filaments.length + 1), kind: "via", net: pad.net, layer: "PTH", itemId: pad.partId,
              p1: [pad.x, pad.y, zs[0]], p2: [pad.x, pad.y, zs[zs.length - 1]],
              lengthMm: h, widthMm: pad.drill, thicknessMm: plating, drillMm: pad.drill,
              rOhm: dcResistanceVia(h, pad.drill, plating, temp), lH: selfInductanceVia(h, pad.drill)
            });
          }
        }
      }
    }

    if (opts.includeZones !== false) addZoneBridges(doc, filaments, pads, layerInfo, netSet, temp);
    if (filaments.length > maxFil) {
      warnings.push("Truncated to " + maxFil + " filaments (board had " + filaments.length + ").");
      filaments.length = maxFil;
    }
    return {filaments, pads, stack, warnings};
  }

  function addZoneBridges(doc, filaments, pads, layerInfo, netSet, temp) {
    const trackedNets = new Set(filaments.filter(f => f.kind === "track").map(f => f.net));
    const padsByNet = new Map();
    for (const p of pads) {
      let list = padsByNet.get(p.net);
      if (!list) padsByNet.set(p.net, list = []);
      list.push(p);
    }
    for (const i of doc.items || []) {
      if ((i.kind !== "polygon" && i.kind !== "pour") || i.cutout || i.keepout || i.shelved) continue;
      if (!i.net || (netSet && !netSet.has(i.net)) || trackedNets.has(i.net)) continue;
      if (!Array.isArray(i.points) || i.points.length < 3) continue;
      const li = layerInfo(i.layer);
      const box = i.points.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
      const zoneWidth = Math.max(0.5, Math.min(box[2] - box[0], box[3] - box[1]) * 0.5);
      const onNet = (padsByNet.get(i.net) || []).filter(p => (p.layer === "Multi" || p.layer === li.key) &&
        p.x >= box[0] && p.x <= box[2] && p.y >= box[1] && p.y <= box[3] && WaffleGeometry.inRing([p.x, p.y], i.points));
      const m = onNet.length;
      if (m < 2) continue;
      // O(M^2) Prim's MST with exact (dist, tree-insertion-order, vertex-index) tie-breaking.
      const inTree = new Uint8Array(m);
      const minDist = new Float64Array(m).fill(Infinity);
      const minParent = new Int32Array(m);
      const minOrder = new Int32Array(m);
      inTree[0] = 1;
      for (let v = 1; v < m; v++) {
        minDist[v] = Math.hypot(onNet[0].x - onNet[v].x, onNet[0].y - onNet[v].y);
        minParent[v] = 0;
        minOrder[v] = 0;
      }
      for (let step = 1; step < m; step++) {
        let bestV = -1, bestD = Infinity, bestOrd = Infinity;
        for (let v = 1; v < m; v++) {
          if (inTree[v]) continue;
          const d = minDist[v], ord = minOrder[v];
          if (d < bestD || (d === bestD && ord < bestOrd)) { bestD = d; bestOrd = ord; bestV = v; }
        }
        if (bestV < 0) break;
        const bestU = minParent[bestV];
        inTree[bestV] = 1;
        if (bestD > 1e-3) {
          const a = onNet[bestU], b = onNet[bestV], wEff = Math.min(zoneWidth, Math.max(0.5, bestD * 0.6));
          filaments.push({
            id: "F" + (filaments.length + 1), kind: "zone", net: i.net, layer: li.key, itemId: i.id || null,
            p1: [a.x, a.y, li.zMid], p2: [b.x, b.y, li.zMid],
            lengthMm: bestD, widthMm: wEff, thicknessMm: li.t,
            rOhm: dcResistanceBar(bestD, wEff, li.t, temp), lH: selfInductanceBar(bestD, wEff, li.t)
          });
        }
        const bx = onNet[bestV].x, by = onNet[bestV].y;
        for (let v = 1; v < m; v++) {
          if (inTree[v]) continue;
          const d = Math.hypot(bx - onNet[v].x, by - onNet[v].y);
          if (d < minDist[v]) { minDist[v] = d; minParent[v] = bestV; minOrder[v] = step; }
        }
      }
    }
  }

  function buildGraph(filaments, pads) {
    const snap = 0.05, nodes = [];
    const cellsByNet = new Map(), nodesByNet = new Map();
    const cellKey = (cx, cy) => cx >= -16777216 && cx < 16777216 && cy >= -16777216 && cy < 16777216
      ? (cx + 16777216) * 33554432 + (cy + 16777216) : cx + "," + cy;
    const findOrAdd = (net, p) => {
      let cells = cellsByNet.get(net);
      if (!cells) cellsByNet.set(net, cells = new Map());
      const cx = Math.floor(p[0] / snap), cy = Math.floor(p[1] / snap);
      let best = Infinity;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const bucket = cells.get(cellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const i of bucket) {
          if (i >= best) continue;
          const nd = nodes[i];
          if (Math.hypot(nd.p[0] - p[0], nd.p[1] - p[1]) <= snap && Math.abs(nd.p[2] - p[2]) <= 0.02) best = i;
        }
      }
      if (best < Infinity) return best;
      const idx = nodes.length;
      const nd = {id: idx, net, p: [p[0], p[1], p[2]], name: "N" + (idx + 1), ports: []};
      nodes.push(nd);
      const ck = cellKey(cx, cy);
      let bucket = cells.get(ck);
      if (!bucket) cells.set(ck, bucket = []);
      bucket.push(idx);
      let netNodes = nodesByNet.get(net);
      if (!netNodes) nodesByNet.set(net, netNodes = []);
      netNodes.push(nd);
      return idx;
    };
    for (const f of filaments) { f.n1 = findOrAdd(f.net, f.p1); f.n2 = findOrAdd(f.net, f.p2); }
    const spByNet = new Map(), SP = globalThis.WaffleSpatial;
    for (const [net, list] of nodesByNet) {
      spByNet.set(net, list.length > 8 && SP ? SP.create(list, nd => [nd.p[0], nd.p[1], nd.p[0], nd.p[1]], 2) : list);
    }
    const padNodes = [];
    for (const pad of pads) {
      const entry = spByNet.get(pad.net);
      if (!entry) continue;
      const r = Math.max(0.5, (pad.w || 0.8) * 0.75);
      const q = r + Math.max(1e-9, (Math.max(Math.abs(pad.x), Math.abs(pad.y)) + r) * 1e-12);
      const cand = Array.isArray(entry) ? entry : entry.query([pad.x - q, pad.y - q, pad.x + q, pad.y + q]);
      let best = -1, bestD = r;
      for (const nd of cand) {
        const d = Math.hypot(nd.p[0] - pad.x, nd.p[1] - pad.y);
        if (d < bestD) { bestD = d; best = nd.id; }
      }
      if (best >= 0) {
        const portName = (pad.ref + "_" + pad.pin).replace(/[^A-Za-z0-9_]/g, "_");
        if (!nodes[best].ports.includes(portName)) nodes[best].ports.push(portName);
        padNodes.push({pad, node: best, portName});
      }
    }
    const usedNames = new Set();
    for (const nd of nodes) {
      const base = nd.ports.length ? nd.ports[0] : (nd.net.replace(/[^A-Za-z0-9_]/g, "_") + "_" + (nd.id + 1));
      let nm = base, k = 2;
      while (usedNames.has(nm.toLowerCase())) nm = base + "_" + k++;
      usedNames.add(nm.toLowerCase());
      nd.name = nm;
    }
    return {nodes, padNodes};
  }

  function computeInductanceMatrix(filaments, kMin = DEFAULTS.kMin, warnings = []) {
    const n = filaments.length;
    const L = Array.from({length: n}, () => new Float64Array(n));
    const Kraw = Array.from({length: n}, () => new Float64Array(n));
    for (let i = 0; i < n; i++) { L[i][i] = filaments[i].lH; Kraw[i][i] = 1; }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const m = mutualInductance(filaments[i], filaments[j]);
        const denom = Math.sqrt(Math.max(1e-30, L[i][i] * L[j][j]));
        const k = Math.max(-0.9995, Math.min(0.9995, m / denom));
        Kraw[i][j] = k; Kraw[j][i] = k;
      }
    }
    const proj = projectCouplingPD(Kraw, n);
    const K = proj.K;
    if (proj.scale < 1) warnings.push("Full coupling matrix projected onto positive-definite cone (scale " + proj.scale.toFixed(4) + ").");
    const couplings = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const m = K[i][j] * Math.sqrt(Math.max(1e-30, L[i][i] * L[j][j]));
        L[i][j] = m; L[j][i] = m;
        if (Math.abs(K[i][j]) >= kMin) {
          couplings.push({i, j, f1: filaments[i].id, f2: filaments[j].id, mutualNH: r6(m * 1e9), k: r6(K[i][j])});
        }
      }
    }
    couplings.sort((a, b) => Math.abs(b.k) - Math.abs(a.k));
    return {L, K, couplings, pdScale: proj.scale};
  }

  function findPath(filaments, startNode, endNode) {
    if (startNode < 0 || endNode < 0 || startNode === endNode) return null;
    const adj = new Map();
    filaments.forEach((f, idx) => {
      if (!adj.has(f.n1)) adj.set(f.n1, []);
      if (!adj.has(f.n2)) adj.set(f.n2, []);
      adj.get(f.n1).push({to: f.n2, idx, sign: 1, len: f.lengthMm});
      adj.get(f.n2).push({to: f.n1, idx, sign: -1, len: f.lengthMm});
    });
    const dMap = new Map([[startNode, 0]]), prev = new Map(), seen = new Set(), rank = new Map([[startNode, 0]]);
    // Binary min-heap of [dist, node, rank] for O((V + E) log V) shortest path. Of equally near nodes the one reached first goes first.
    const heap = [[0, startNode, 0]], before = (a, b) => a[0] < b[0] || a[0] === b[0] && a[2] < b[2];
    const heapPush = item => {
      heap.push(item);
      for (let i = heap.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (!before(heap[i], heap[p])) break;
        const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p;
      }
    };
    const heapPop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let i = 0, n = heap.length; ;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < n && before(heap[l], heap[m])) m = l;
          if (r < n && before(heap[r], heap[m])) m = r;
          if (m === i) break;
          const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m;
        }
      }
      return top;
    };
    while (heap.length) {
      const [best, u] = heapPop();
      if (seen.has(u)) continue;
      if (u === endNode) break;
      seen.add(u);
      for (const e of adj.get(u) || []) {
        const nd = best + e.len;
        if (nd < (dMap.get(e.to) ?? Infinity)) {
          dMap.set(e.to, nd);
          prev.set(e.to, {from: u, idx: e.idx, sign: e.sign});
          if (!rank.has(e.to)) rank.set(e.to, rank.size);
          heapPush([nd, e.to, rank.get(e.to)]);
        }
      }
    }
    if (!prev.has(endNode)) return null;
    const steps = [];
    for (let cur = endNode; cur !== startNode;) { const p = prev.get(cur); steps.push({idx: p.idx, sign: p.sign}); cur = p.from; }
    steps.reverse();
    return steps;
  }

  function evaluateLoop(filaments, L, oriented) {
    let rOhm = 0, selfH = 0, mutualH = 0;
    for (let a = 0; a < oriented.length; a++) {
      const {idx: i, sign: si} = oriented[a];
      rOhm += filaments[i].rOhm;
      selfH += L[i][i];
      for (let b = 0; b < oriented.length; b++) {
        if (a === b) continue;
        mutualH += si * oriented[b].sign * L[i][oriented[b].idx];
      }
    }
    const totalH = Math.max(0, selfH + mutualH);
    return {rOhm, rMOhm: r4(rOhm * 1e3), selfH, selfNH: r4(selfH * 1e9), mutualH, mutualNH: r4(mutualH * 1e9), loopH: totalH, loopNH: r4(totalH * 1e9), segmentCount: oriented.length};
  }

  // Topologically orient connected filament chains per net (handling U-turns & vias); return nets flow antiparallel.
  function autoOrientLoop(filaments, graph, returnNet) {
    const isGnd = n => returnNet ? n === returnNet : /^(?:[adpsc]?gnd\w*|vss\w*|0v|return)$/i.test(String(n || ""));
    const adj = new Map();
    filaments.forEach((f, idx) => {
      if (!adj.has(f.n1)) adj.set(f.n1, []);
      if (!adj.has(f.n2)) adj.set(f.n2, []);
      adj.get(f.n1).push({to: f.n2, idx, sign: 1});
      adj.get(f.n2).push({to: f.n1, idx, sign: -1});
    });
    const orientGroup = (indices, refDir) => {
      const inGrp = new Set(indices), visited = new Set(), out = [];
      let vx = 0, vy = 0;
      const walkFrom = startNode => {
        const queue = [startNode];
        const seenNodes = new Set([startNode]);
        for (let qi = 0; qi < queue.length; qi++) {
          const u = queue[qi];
          for (const e of adj.get(u) || []) {
            if (!inGrp.has(e.idx) || visited.has(e.idx)) continue;
            visited.add(e.idx);
            out.push({idx: e.idx, sign: e.sign});
            const f = filaments[e.idx];
            vx += e.sign * (f.p2[0] - f.p1[0]);
            vy += e.sign * (f.p2[1] - f.p1[1]);
            if (!seenNodes.has(e.to)) { seenNodes.add(e.to); queue.push(e.to); }
          }
        }
      };
      // Prefer starting from degree-1 terminal endpoints so chains orient head-to-tail cleanly.
      const deg = new Map();
      for (const idx of indices) {
        const f = filaments[idx];
        deg.set(f.n1, (deg.get(f.n1) || 0) + 1);
        deg.set(f.n2, (deg.get(f.n2) || 0) + 1);
      }
      const starts = [...deg.entries()].filter(([, d]) => d === 1).map(([nd]) => nd);
      for (const st of starts) walkFrom(st);
      for (const idx of indices) if (!visited.has(idx)) walkFrom(filaments[idx].n1);
      if (refDir && (vx * refDir[0] + vy * refDir[1]) > 0) {
        for (const s of out) s.sign = -s.sign;
      }
      return {out, dir: [vx, vy]};
    };
    const fwdIdx = [], retIdx = [];
    filaments.forEach((f, idx) => (isGnd(f.net) ? retIdx : fwdIdx).push(idx));
    const fwd = orientGroup(fwdIdx, null);
    const ret = orientGroup(retIdx, Math.hypot(fwd.dir[0], fwd.dir[1]) > 1e-6 ? fwd.dir : null);
    return [...fwd.out, ...ret.out];
  }

  // Emit a ready-to-simulate SPICE .subckt with R, L, and strictly PD K mutual coupling cards (bounded by maxCouplings).
  function emitSubckt(extracted, opts = {}) {
    const name = String(opts.subcktName || "PCB_PARASITICS").replace(/[^A-Za-z0-9_]/g, "_");
    const kMin = fin(opts.kMin) ? Math.max(0, opts.kMin) : DEFAULTS.kMin;
    const maxCouplings = opts.maxCouplings > 0 ? Math.min(10000, Math.round(opts.maxCouplings)) : DEFAULTS.maxCouplings;
    const {filaments, graph, K, loop} = extracted;
    const n = filaments.length, warnings = [];
    const deg = new Int32Array(graph.nodes.length);
    for (const f of filaments) { deg[f.n1]++; deg[f.n2]++; }
    const portNodes = graph.nodes.filter(nd => nd.ports.length > 0 || deg[nd.id] === 1);
    const ports = portNodes.length ? portNodes.map(nd => nd.name) : graph.nodes.slice(0, 2).map(nd => nd.name);

    // Gather eligible couplings sorted by |k| descending and cap at maxCouplings.
    const pairs = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (Math.abs(K[i][j]) >= kMin) pairs.push({i, j, k: K[i][j]});
    }
    pairs.sort((a, b) => Math.abs(b.k) - Math.abs(a.k));
    if (pairs.length > maxCouplings) {
      warnings.push("Couplings above the minimum |k|: " + pairs.length + ". The SPICE .subckt has only the strongest " + maxCouplings + ".");
      pairs.length = maxCouplings;
    }

    // Build pruned coupling matrix and ensure strict positive-definiteness via Cholesky projection!
    const Kp = Array.from({length: n}, () => new Float64Array(n));
    for (let i = 0; i < n; i++) Kp[i][i] = 1;
    for (const p of pairs) { Kp[p.i][p.j] = p.k; Kp[p.j][p.i] = p.k; }
    const proj = projectCouplingPD(Kp, n, pairs);
    if (proj.scale < 1) {
      warnings.push("Pruned SPICE K matrix projected onto positive-definite cone (scale " + proj.scale.toFixed(4) + ").");
    }

    const lines = [
      "* Waffle PEEC layout parasitics subcircuit",
      "* Filaments: " + n + " | Loop Rdc: " + (loop ? loop.rMOhm : 0) + " mOhm | Loop L: " + (loop ? loop.loopNH : 0) + " nH | k_min: " + kMin + (proj.scale < 1 ? " | PD scale: " + proj.scale.toFixed(4) : ""),
      ".subckt " + name + " " + ports.join(" ")
    ];
    for (let i = 0; i < n; i++) {
      const f = filaments[i], n1 = graph.nodes[f.n1].name, n2 = graph.nodes[f.n2].name, mid = "mid_" + f.id;
      lines.push("R_" + f.id + " " + n1 + " " + mid + " " + Math.max(1e-6, f.rOhm).toExponential(5) + " ; " + f.net + " " + f.kind + " " + f.layer);
      lines.push("L_" + f.id + " " + mid + " " + n2 + " " + Math.max(1e-13, f.lH).toExponential(5));
    }
    for (const p of pairs) {
      const kv = proj.K[p.i][p.j];
      lines.push("K_" + filaments[p.i].id + "_" + filaments[p.j].id + " L_" + filaments[p.i].id + " L_" + filaments[p.j].id + " " + kv.toFixed(6));
    }
    lines.push(".ends " + name);
    return {name, ports, kCount: pairs.length, pdScale: proj.scale, emittedK: proj.K, warnings, text: lines.join("\n") + "\n"};
  }

  function resolveTerminal(graph, spec) {
    if (typeof spec === "number") return spec >= 0 && spec < graph.nodes.length ? spec : -1;
    if (!spec || typeof spec !== "object") return -1;
    const ref = String(spec.ref || "").toUpperCase(), pin = spec.pin != null ? String(spec.pin) : null;
    const hit = graph.padNodes.find(p => p.pad.ref.toUpperCase() === ref && (pin == null || p.pad.pin === pin));
    return hit ? hit.node : -1;
  }

  function extract(doc, defs, opts = {}) {
    if (doc?.kind !== "pcb") throw Error("PEEC parasitics extraction requires a PCB document.");
    const nets = Array.isArray(opts.nets) ? opts.nets.filter(Boolean) : opts.net ? [opts.net] : [];
    const kMin = fin(opts.kMin) ? Math.max(0, opts.kMin) : DEFAULTS.kMin;
    const maxCouplings = opts.maxCouplings > 0 ? opts.maxCouplings : DEFAULTS.maxCouplings;
    const {filaments, pads, stack, warnings} = extractFilaments(doc, defs, nets, opts);
    const graph = buildGraph(filaments, pads);
    const {L, K, couplings, pdScale} = computeInductanceMatrix(filaments, kMin, warnings);

    let oriented = null;
    if (Array.isArray(opts.oriented) && opts.oriented.length) oriented = opts.oriented;
    else if (opts.from && opts.to) {
      oriented = findPath(filaments, resolveTerminal(graph, opts.from), resolveTerminal(graph, opts.to));
      if (!oriented) warnings.push("Could not find a continuous copper path between the requested terminals.");
    } else if (Array.isArray(opts.legs) && opts.legs.length) {
      oriented = [];
      for (const leg of opts.legs) {
        const path = findPath(filaments, resolveTerminal(graph, leg.from), resolveTerminal(graph, leg.to));
        if (path) oriented.push(...path);
        else warnings.push("Could not trace loop leg from " + (leg.from?.ref || "?") + " to " + (leg.to?.ref || "?") + ".");
      }
    }
    if (!oriented && filaments.length) oriented = autoOrientLoop(filaments, graph, opts.returnNet);
    const loop = filaments.length ? evaluateLoop(filaments, L, oriented || []) : {rOhm: 0, rMOhm: 0, selfH: 0, selfNH: 0, mutualH: 0, mutualNH: 0, loopH: 0, loopNH: 0, segmentCount: 0};

    const byNet = {};
    for (const f of filaments) {
      const rec = byNet[f.net] || (byNet[f.net] = {net: f.net, filaments: 0, lengthMm: 0, rMOhm: 0, selfNH: 0});
      rec.filaments++; rec.lengthMm += f.lengthMm; rec.rMOhm += f.rOhm * 1e3; rec.selfNH += f.lH * 1e9;
    }
    for (const rec of Object.values(byNet)) { rec.lengthMm = r4(rec.lengthMm); rec.rMOhm = r4(rec.rMOhm); rec.selfNH = r4(rec.selfNH); }

    const extracted = {filaments, graph, L, K, couplings, pdScale, loop, byNet: Object.values(byNet), stack, warnings};
    const subckt = emitSubckt(extracted, {subcktName: opts.subcktName, kMin, maxCouplings});
    if (subckt.warnings.length) warnings.push(...subckt.warnings);
    return {
      ...extracted,
      subckt,
      summary: {
        nets: Object.keys(byNet), filaments: filaments.length, couplings: subckt.kCount,
        loopInductanceNH: loop.loopNH, selfInductanceNH: loop.selfNH, mutualInductanceNH: loop.mutualNH,
        loopResistanceMOhm: loop.rMOhm, pdScale: r4(Math.min(pdScale, subckt.pdScale)),
        temperatureC: fin(opts.temperature) ? opts.temperature : DEFAULTS.temperature
      }
    };
  }

  function netsOf(doc) {
    const s = new Set();
    for (const i of doc?.items || []) if (i.net && (i.kind === "track" || i.kind === "via" || i.kind === "polygon")) s.add(i.net);
    return [...s].sort();
  }

  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p);
    const res = extract(doc, defs, {
      nets: Array.isArray(a.nets) ? a.nets : undefined,
      net: a.net || undefined, returnNet: a.return_net || undefined,
      from: a.from || undefined, to: a.to || undefined,
      legs: Array.isArray(a.legs) ? a.legs : undefined,
      temperature: a.temperature ?? DEFAULTS.temperature,
      plating: a.plating_um != null ? a.plating_um / 1000 : DEFAULTS.plating,
      kMin: a.k_min ?? DEFAULTS.kMin,
      maxCouplings: a.max_couplings ?? DEFAULTS.maxCouplings,
      subcktName: a.subckt_name || "PCB_PARASITICS",
      includeZones: a.include_zones !== false
    });
    return {
      document_id: doc.id,
      units: {length: "mm", resistance: "mOhm", inductance: "nH", temperature: "°C"},
      summary: res.summary, by_net: res.byNet,
      segments: res.filaments.slice(0, a.max_segments ?? DEFAULTS.maxFilaments).map(f => ({
        id: f.id, kind: f.kind, net: f.net, layer: f.layer, itemId: f.itemId,
        lengthMm: r4(f.lengthMm), widthMm: r4(f.widthMm), rMOhm: r4(f.rOhm * 1e3), lNH: r4(f.lH * 1e9)
      })),
      couplings: res.couplings.slice(0, a.max_couplings ?? DEFAULTS.maxCouplings),
      subckt: res.subckt.text, subckt_ports: res.subckt.ports, warnings: res.warnings
    };
  }

  return Object.freeze({
    MU0, DEFAULTS, dcResistanceBar, dcResistanceVia, selfInductanceBar, selfInductanceVia,
    mutualParallel, mutualInductance, choleskyPD, projectCouplingPD, extract, emitSubckt, evaluateLoop, netsOf, headless
  });
})();
