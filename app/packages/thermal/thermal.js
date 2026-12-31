"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleCopperSolver && typeof require === "function") require("../../shared/geometry-graphics/copper-solver.js");
// Pad and via lands, and the PDN's own losses, still come from the PDN module.
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
if (!globalThis.WafflePDN && typeof require === "function") require("../pdn/pdn.js");
// Temperature Rise Map (Tools › Thermal › Temperature rise map…): a steady-state estimate of the
// board's temperature rise above ambient, per copper layer, from component power and the PDN
// Analyzer's I²R losses. It is a SIMPLE MODEL: read "Model" and "Not modelled" before using a number.
//
// Model
//  * Grid. The board outline (cutouts removed) on a square grid, one node per cell per copper
//    layer. The pitch is the finest that keeps the nodes under `maxNodes` (default 250 k), never
//    below 0.25 mm (heat spreads over millimetres). Partial cells at the outline keep their area fraction.
//  * In-plane conduction. Each layer node is a slab: its copper (k 385 W/m·K, thickness from the
//    stack-up, times the copper fraction of the cell: every net's tracks, pads, vias, fills,
//    polygons and stored pours, rasterised with exact horizontal coverage) plus half of the
//    dielectric above and below it (in-plane k, FR-4 0.8 W/m·K). Neighbours conduct through
//    the harmonic mean of their sheet conductances (k·t per square).
//  * Through-plane conduction. Between adjacent copper layers, the dielectric (through-plane k,
//    FR-4 0.3 W/m·K; layers in series), plus each via and plated hole in the cell as a copper
//    barrel k·π(d + t)·t/Δz (t the plating, 25 µm), so thermal via arrays count.
//  * Boundaries. Convection (and linearised radiation) from the top and bottom faces with h
//    (W/m²·K): natural air ≈ 10, forced air ≈ 25–100. Heatsink regions on either face add their
//    own h, or hold the face at a fixed rise (a cold plate or chassis). Board edges are
//    adiabatic, convective (h_edge on the edge area) or held at ambient (card guides).
//  * Heat. Component power (part parameter "Power Dissipation", "Pd", "Thermal Power" or "Power",
//    W; the active variant's parameters and fitting count; or a value typed in the panel) is
//    spread over the part's pads on its side by pad area (no pads: a 2 mm square at its origin).
//    PDN analyser results add I²R per grid cell (ρJ²·t·A), per 1D track piece (I·ΔV) and are
//    scaled so the total equals the PDN's I²R power exactly.
//  * Solve. The symmetric conductance matrix is solved with the PDN analyser's MIC(0)-
//    preconditioned conjugate gradients (pdn.js), in a Web Worker in the editor.
// Not modelled: component bodies and their own convection and radiation (all component heat
// enters the board under its pads, so parts with large bodies or heatsinks read hot), air flow
// direction and heating of the air, enclosure walls, temperature-dependent copper resistance
// and h, transient behaviour, contact resistance of thermal pads, solder voids, lead conduction
// inside plated holes (the plating alone is counted). Copper thinner than the grid pitch is
// smeared over its cells. Treat results as a screening estimate (expect ±30 % on the rise).
//
// API (DOM-free; the panel is thermal-view.js):
//   WaffleThermal.normalize(raw) / read(doc) / write(doc, setup)     doc.thermal, saved with the board
//   WaffleThermal.powers(doc, defs, project, setup) -> [{ref, id, power, source}]
//   WaffleThermal.job(doc, defs, setup, {project, pdn:[pdnResults]})  -> solver job (typed arrays)
//   WaffleThermal.solve(job)                          -> raw result
//   WaffleThermal.report(doc, defs, job, result, opts) -> {summary, layers, hotspots, parts, notes, assumptions}
//   WaffleThermal.analyze(doc, defs, setup, {project, pdn, coupled}) -> {job, result, report, coupled?}   (here and now)
//   Job "thermal.map" {doc, defs, setup, opts}: the same run for WaffleJobHost, which solves it in a worker (the panel)
//   WaffleThermal.headless(args, host)                -> MCP thermal_analyze
// Units: mm, W, °C (rise above ambient), W/m·K, W/m²·K.

// Solver core: self-contained (serialised into a Blob worker next to WafflePDNCore, whose raster
// and MIC(0)-PCG kernels it reuses). It must not close over anything outside itself.
function WaffleThermalCore(pdn) {
  "use strict";
  const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
  // job: {x0, y0, nx, ny, h, outline:[rings], kCu, plating,
  //   layers:[{key, t, kd, td, shapes:[rings], tracks:[{pts, w}], plane?:{rings, cuts:[ring]}}], gaps:[{d, kz}],
  //   (plane: an assumed solid plane, its rings less every cut, counted once where cuts overlap)
  //   vias:[{x, y, from, to, drill}], hTop, hBottom, edge:{mode, h}, sinks:[{layer, ring, h?, rise?}],
  //   q:[Float64Array per layer, W per cell], gTop?:[Float64Array|null per layer, W/K per cell], tol, maxIter}
  function prepare(job, progress = () => {}) {
    const T = {start: now()}, notes = [];
    const nx = job.nx, ny = job.ny, n = nx * ny, h = job.h, L = job.layers, nl = L.length, g = {x0: job.x0, y0: job.y0, nx, ny, h};
    if (!nl || !(n > 0)) throw Error("Nothing to solve.");
    progress({phase: "raster"});
    // ---- board and copper fractions
    const bf = new Float32Array(n);
    pdn.raster(job.outline, g, bf);
    const ACT = .02;
    (() => { for (let c = 0; c < n; c++) bf[c] = bf[c] > 1 ? 1 : bf[c] < ACT ? 0 : bf[c]; })();
    const cu = L.map(l => {
      const a = new Float32Array(n);
      if (l.plane) {
        pdn.raster(l.plane.rings, g, a);
        const cut = l.plane.cuts.length ? new Float32Array(n) : null;
        for (const r of l.plane.cuts) pdn.raster([r], g, cut);
        if (cut) for (let c = 0; c < n; c++) a[c] *= 1 - Math.min(1, cut[c]);
      }
      for (const r of l.shapes) pdn.raster(r, g, a);
      for (const t of l.tracks) for (let i = 2; i < t.pts.length; i += 2) pdn.raster([pdn.capsuleRing(t.pts[i - 2], t.pts[i - 1], t.pts[i], t.pts[i + 1], t.w)], g, a);
      for (let c = 0; c < n; c++) { const v = a[c]; a[c] = v > bf[c] ? bf[c] : v; }
      return a;
    });
    T.raster = now();
    progress({phase: "assemble"});
    // ---- per-node coefficients (W/K)
    const kCu = job.kCu || 385;
    // Sheet conductance per square: k·t (W/m·K × mm → ×1e-3).
    const sheet = L.map((l, li) => { const s = new Float64Array(n), a = cu[li], kc = kCu * l.t * 1e-3, kd = l.kd * l.td * 1e-3; for (let c = 0; c < n; c++) s[c] = bf[c] ? kc * a[c] + kd * bf[c] : 0; return s; });
    const area = h * h * 1e-6;                                // m² per full cell
    // Vertical: dielectric + via barrels, per gap.
    const vz = job.gaps.map(gp => { const v = new Float64Array(n), k = gp.kz * area / (gp.d * 1e-3); for (let c = 0; c < n; c++) v[c] = k * bf[c]; return v; });
    let viaCount = 0;
    for (const v of job.vias) {
      const ix = Math.floor((v.x - g.x0) / h), iy = Math.floor((v.y - g.y0) / h);
      if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) continue;
      const c = iy * nx + ix;
      if (!bf[c]) continue;
      const tp = v.plating > 0 ? v.plating : job.plating, A = pdn.platedBarrelArea(v.drill, tp) * 1e-6;     // m²
      for (let k = Math.max(0, v.from); k < Math.min(nl - 1, v.to); k++) vz[k][c] += kCu * A / (job.gaps[k].d * 1e-3);
      viaCount++;
    }
    // To ambient: faces, two-resistor top paths, heatsinks, edges. Fixed: Dirichlet rise (NaN = free).
    const amb = L.map(() => new Float64Array(n)), fixed = L.map(() => null);
    (() => {
      const ht = job.hTop * area, hb = job.hBottom * area;
      for (let c = 0; c < n; c++) { if (!bf[c]) continue; amb[0][c] += ht * bf[c]; amb[nl - 1][c] += hb * bf[c]; }
    })();
    if (job.gTop) {
      for (let l = 0; l < nl; l++) {
        const gt = job.gTop[l];
        if (!gt) continue;
        for (let c = 0; c < n; c++) if (bf[c] && gt[c] > 0) amb[l][c] += gt[c];
      }
    }
    for (const s of job.sinks || []) {
      const li = s.layer < 0 ? 0 : s.layer >= nl ? nl - 1 : s.layer, cov = new Float32Array(n);
      pdn.raster([s.ring], g, cov);
      if (s.rise != null && Number.isFinite(s.rise)) {
        const f = fixed[li] || (fixed[li] = new Float64Array(n).fill(NaN));
        for (let c = 0; c < n; c++) if (bf[c] && cov[c] >= .5) f[c] = s.rise;
      } else {
        const hs = (s.h || 0) * area;
        for (let c = 0; c < n; c++) if (bf[c] && cov[c] > 0) amb[li][c] += hs * Math.min(cov[c], bf[c]);
      }
    }
    const edge = job.edge || {mode: "adiabatic"};
    let edgeCells = 0;
    if (edge.mode === "convective" || edge.mode === "fixed") {
      for (let c = 0; c < n; c++) {
        if (!bf[c]) continue;
        const ix = c % nx, iy = (c - ix) / nx;
        let open = 0;
        if (ix === 0 || !bf[c - 1]) open++;
        if (ix === nx - 1 || !bf[c + 1]) open++;
        if (iy === 0 || !bf[c - nx]) open++;
        if (iy === ny - 1 || !bf[c + nx]) open++;
        if (!open) continue;
        edgeCells++;
        for (let l = 0; l < nl; l++) {
          if (edge.mode === "fixed") amb[l][c] += open * 2 * sheet[l][c];
          else amb[l][c] += open * (edge.h || 0) * (h * 1e-3) * ((L[l].t + L[l].td) * 1e-3);
        }
      }
    }
    // ---- unknowns: node = c·nl + l (layers of a cell adjacent: vertical coupling stays local)
    const N = n * nl, uid = new Int32Array(N).fill(-1);
    let m = 0;
    (() => { for (let c = 0; c < n; c++) { if (!bf[c]) continue; for (let l = 0; l < nl; l++) { const f = fixed[l]; if (f && f[c] === f[c]) continue; uid[c * nl + l] = m++; } } })();
    if (!m) throw Error("Every board cell is held at a fixed temperature.");
    const urow = new Int32Array(m + 1), col = new Int32Array(m * 7), val = new Float64Array(m * 7), dp = new Int32Array(m), fixedB = new Float64Array(m);
    const fixedOf = (l, c) => { const f = fixed[l]; return f ? f[c] : NaN; };
    const pair = (a, x) => a > 0 && x > 0 ? 2 * a * x / (a + x) : 0;
    let nnz = 0;
    // Pre-collect fixed-sink neighbor links for energy-balance evaluation across solves.
    const fixedLinks = [];
    (() => {
      for (let c = 0; c < n; c++) {
        if (!bf[c]) continue;
        const ix = c % nx;
        for (let l = 0; l < nl; l++) {
          const u = uid[c * nl + l];
          if (u < 0) continue;
          const s = sheet[l];
          let diag = amb[l][c], rhs = 0;
          // Neighbours in node order: c−nx, c−1, (c, l−1), self, (c, l+1), c+1, c+nx.
          urow[u] = nnz;
          for (let k = 0; k < 7; k++) {
            if (k === 3) { dp[u] = nnz; col[nnz] = u; val[nnz++] = 0; continue; }
            const vert = k === 2 || k === 4, ll = k === 2 ? l - 1 : k === 4 ? l + 1 : l;
            const cc = k === 0 ? (c >= nx ? c - nx : -1) : k === 1 ? (ix > 0 ? c - 1 : -1) : k === 5 ? (ix < nx - 1 ? c + 1 : -1) : k === 6 ? (c + nx < n ? c + nx : -1) : c;
            if (cc < 0 || ll < 0 || ll >= nl || !bf[cc]) continue;
            const G = vert ? vz[ll < l ? ll : l][c] : pair(s[c], s[cc]);
            if (!(G > 0)) continue;
            diag += G;
            const v = uid[cc * nl + ll];
            if (v >= 0) { col[nnz] = v; val[nnz++] = -G; }
            else { const fv = fixedOf(ll, cc); if (fv === fv) { rhs += G * fv; fixedLinks.push([u, fv, G]); } }
          }
          val[dp[u]] = diag;
          fixedB[u] = rhs;
        }
      }
      urow[m] = nnz;
    })();
    // A node without any path to ambient would make the matrix singular: tie it weakly.
    (() => { for (let u = 0; u < m; u++) if (!(val[dp[u]] > 0)) val[dp[u]] = 1e-12; })();
    T.assembled = now();
    progress({phase: "factor", unknowns: m});
    const f = pdn.micFactor(m, urow, col, val, dp);
    T.factored = now();
    let active = 0;
    for (let c = 0; c < n; c++) if (bf[c] > 0) active++;
    return {nx, ny, n, nl, g, L, bf, cu, amb, fixed, uid, m, urow, col, val, dp, f, fixedB, fixedLinks, viaCount, edgeCells, active, notes,
      rasterMs: T.raster - T.start, assembleMs: T.assembled - T.raster, factorMs: T.factored - T.assembled, _used: false};
  }
  function solvePrepared(prep, qArr, opts = {}, progress = () => {}) {
    const t0 = now(), notes = [...prep.notes];
    const {nx, ny, n, nl, g, L, bf, cu, amb, fixed, uid, m, urow, col, val, dp, f, fixedB, fixedLinks} = prep;
    const b = fixedB.slice();
    for (let l = 0; l < nl; l++) {
      const ql = qArr?.[l];
      if (!ql) continue;
      for (let c = 0; c < n; c++) {
        const u = uid[c * nl + l];
        if (u >= 0) b[u] += ql[c];
      }
    }
    progress({phase: "solve", done: 0, unknowns: m});
    const tol = opts.tol > 0 ? opts.tol : 1e-8, maxIter = opts.maxIter > 0 ? opts.maxIter : 20000;
    // opts.start: the rise per layer to start at, that of the same board with nearly the same heat.
    let from = null;
    if (opts.start) {
      from = new Float64Array(m);
      for (let l = 0; l < nl; l++) for (let c = 0; c < n; c++) { const u = uid[c * nl + l], v = opts.start[l][c]; if (u >= 0 && v === v) from[u] = v; }
    }
    const sol = pdn.pcg(m, urow, col, val, dp, f, b, tol, maxIter, progress, from);
    if (m && sol.bn > 0 && !(sol.res < Math.max(tol, 1e-5))) notes.push("The solver stopped at a relative residual of " + sol.res.toExponential(1) + ".");
    const tSolved = now();
    progress({phase: "post"});
    // ---- results per layer (rise, °C; NaN outside the board)
    const fixedOf = (l, c) => { const fx = fixed[l]; return fx ? fx[c] : NaN; };
    const x = sol.x, out = [];
    let qIn = 0, qOut = 0, tMax = -Infinity, tMaxAt = null, tMaxLayer = -1;
    for (let l = 0; l < nl; l++) {
      const t = new Float32Array(n).fill(NaN), q = qArr?.[l];
      let mx = -Infinity, at = null, sum = 0, cnt = 0;
      for (let c = 0; c < n; c++) {
        if (!bf[c]) continue;
        const u = uid[c * nl + l], v = u >= 0 ? x[u] : fixedOf(l, c);
        t[c] = v;
        if (q) qIn += q[c];
        qOut += amb[l][c] * v;
        sum += v * bf[c]; cnt += bf[c];
        if (v > mx) { mx = v; at = c; }
      }
      const cx = at == null ? null : [g.x0 + ((at % nx) + .5) * g.h, g.y0 + (Math.floor(at / nx) + .5) * g.h];
      out.push({key: L[l].key, t, max: mx === -Infinity ? 0 : mx, maxAt: cx, mean: cnt ? sum / cnt : 0, copper: cu[l]});
      if (mx > tMax) { tMax = mx; tMaxAt = cx; tMaxLayer = l; }
    }
    for (let i = 0; i < fixedLinks.length; i++) {
      const [u, fv, G] = fixedLinks[i];
      qOut += G * (x[u] - fv);
    }
    const tDone = now();
    const solveMs = tSolved - t0, postMs = tDone - tSolved;
    const rasterMs = prep._used ? 0 : prep.rasterMs, assembleMs = prep._used ? 0 : prep.assembleMs, factorMs = prep._used ? 0 : prep.factorMs;
    prep._used = true;
    return {ok: true, grid: {x0: g.x0, y0: g.y0, nx, ny, h: g.h}, board: bf, layers: out, tMax: tMax === -Infinity ? 0 : tMax, tMaxAt, tMaxLayer, power: qIn, balance: qIn > 0 ? (qOut - qIn) / qIn : 0, notes,
      stats: {cells: n, active: prep.active, nodes: m, nnz: urow[m], vias: prep.viaCount, edgeCells: prep.edgeCells, iterations: sol.it, residual: sol.res,
        ms: {raster: rasterMs, assemble: assembleMs, factor: factorMs, solve: solveMs, post: postMs, total: rasterMs + assembleMs + factorMs + solveMs + postMs}}};
  }
  // job.matrix, when set, is one object shared by jobs that differ in q only: they are prepared once. A worker gets
  // a copy of it each time and prepares each job.
  const prepared = new WeakMap();
  function compute(job, progress = () => {}) {
    const prep = prepared.get(job.matrix) || prepare(job, progress);
    if (job.matrix) prepared.set(job.matrix, prep);
    return solvePrepared(prep, job.q, job, progress);
  }
  return {compute, solve: compute, prepare, solvePrepared};
}

globalThis.WaffleThermal = (() => {
  const VERSION = 1;
  const K_CU = 385;
  // h presets (W/m²·K, convection plus linearised radiation at ε ≈ 0.9).
  const AIR = Object.freeze({natural: 10, "forced-1": 25, "forced-3": 50, "forced-5": 80});
  const DEFAULTS = Object.freeze({ambient: 25, air: "natural", hTop: 10, hBottom: 10, edge: "adiabatic", hEdge: 10, plating: .025, kz: .3, kxy: .8,
    maxNodes: 2.5e5, minPitch: .25, pitch: null, includePDN: true, includeParts: true, coupled: false, maxCoupledIter: 6, coupledTolC: .5, sinks: [], power: {}, packages: {}});
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const num = (v, lo, hi, d) => { const x = +v; return v !== null && v !== "" && v !== undefined && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const str = (v, max = 256) => typeof v === "string" ? v.slice(0, max) : "";
  const r2 = v => fin(v) ? Math.round(v * 100) / 100 + 0 : v;
  const r4 = v => fin(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const pdnCore = () => globalThis.WaffleCopperSolver?.core || (globalThis.WaffleCopperRasterCore ? WaffleCopperRasterCore() : null);
  let coreInst = null;
  const core = () => coreInst || (coreInst = WaffleThermalCore(pdnCore() || (() => { throw Error("The thermal solver needs the shared copper solver module."); })()));

  // ---------------------------------------------------------------- setup (doc.thermal)
  function normSink(s, i) {
    const o = s && typeof s === "object" ? s : {};
    const box = Array.isArray(o.box) && o.box.length === 4 && o.box.every(Number.isFinite) ? o.box.map(Number) : null;
    const pts = Array.isArray(o.points) && o.points.length >= 3 && o.points.every(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) ? o.points.slice(0, 512).map(p => [+p[0], +p[1]]) : null;
    if (!box && !pts) return null;
    return {id: str(o.id, 64) || "sink" + (i + 1), name: str(o.name, 80), side: o.side === "bottom" ? "bottom" : "top", ...(pts ? {points: pts} : {box}),
      mode: o.mode === "fixed" ? "fixed" : "h", h: num(o.h, 0, 1e6, 1000), rise: num(o.rise, -100, 500, 0)};
  }
  const PKG_FIELDS = Object.freeze([
    {key: "thetaJB", lo: .05, hi: 2000, re: /^(theta[_\s-]*jb|r[_\s-]*th[_\s-]*jb|rtheta[_\s-]*jb|junction[_\s-]*to[_\s-]*board|psi[_\s-]*jb|θjb)$/i},
    {key: "thetaJC", lo: .05, hi: 2000, re: /^(theta[_\s-]*jc|r[_\s-]*th[_\s-]*jc|rtheta[_\s-]*jc|junction[_\s-]*to[_\s-]*case|psi[_\s-]*jt|θjc)$/i},
    {key: "thetaJA", lo: .1, hi: 2000, re: /^(theta[_\s-]*ja|r[_\s-]*th[_\s-]*ja|rtheta[_\s-]*ja|junction[_\s-]*to[_\s-]*ambient|θja)$/i},
    {key: "thetaCA", lo: .05, hi: 2000, re: /^(theta[_\s-]*ca|r[_\s-]*th[_\s-]*ca|heatsink[_\s-]*rth|θca)$/i},
    {key: "tjMax", lo: 25, hi: 300, re: /^(tj[_\s-]*max|t[_\s-]*jmax|max[_\s-]*junction[_\s-]*temp(erature)?|junction[_\s-]*max)$/i}
  ]);
  function normalizePackages(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw).slice(0, 2000)) {
      if (!k || k.length > 64 || !v || typeof v !== "object") continue;
      const rec = {};
      for (const f of PKG_FIELDS) {
        const val = own(v, f.key) ? v[f.key] : null;
        if (val == null || val === "" || typeof val === "boolean") continue;
        const x = num(val, f.lo, f.hi, null);
        if (x != null) rec[f.key] = x;
      }
      if (Object.keys(rec).length) out[k] = rec;
    }
    return out;
  }
  function normalize(raw) {
    const o = raw && typeof raw === "object" ? raw : {};
    const air = own(AIR, o.air) || o.air === "custom" ? o.air : DEFAULTS.air;
    const power = {};
    if (o.power && typeof o.power === "object") for (const [k, v] of Object.entries(o.power).slice(0, 5000)) { const x = +v; if (k && k.length <= 64 && Number.isFinite(x) && x >= 0 && x <= 1e4) power[k] = x; }
    return {version: VERSION, ambient: num(o.ambient, -55, 200, DEFAULTS.ambient), air,
      hTop: air === "custom" ? num(o.hTop, .1, 1e5, DEFAULTS.hTop) : AIR[air], hBottom: air === "custom" ? num(o.hBottom, .1, 1e5, DEFAULTS.hBottom) : AIR[air],
      edge: ["adiabatic", "convective", "fixed"].includes(o.edge) ? o.edge : DEFAULTS.edge, hEdge: num(o.hEdge, 0, 1e5, DEFAULTS.hEdge),
      plating: num(o.plating, .001, .2, DEFAULTS.plating), kz: num(o.kz, .01, 500, DEFAULTS.kz), kxy: num(o.kxy, .01, 500, DEFAULTS.kxy),
      maxNodes: Math.round(num(o.maxNodes, 1e3, 5e6, DEFAULTS.maxNodes)), minPitch: num(o.minPitch, .02, 10, DEFAULTS.minPitch),
      pitch: o.pitch == null || o.pitch === "" ? null : num(o.pitch, .02, 20, null), includePDN: o.includePDN !== false, includeParts: o.includeParts !== false,
      coupled: !!o.coupled, maxCoupledIter: Math.round(num(o.maxCoupledIter, 1, 20, DEFAULTS.maxCoupledIter)), coupledTolC: num(o.coupledTolC, .01, 20, DEFAULTS.coupledTolC),
      sinks: (Array.isArray(o.sinks) ? o.sinks : []).slice(0, 64).map(normSink).filter(Boolean), power, packages: normalizePackages(o.packages)};
  }
  const read = doc => normalize(doc?.thermal);
  function write(doc, setup) { doc.thermal = normalize(setup); return doc.thermal; }

  // ---------------------------------------------------------------- materials
  // Thermal conductivity (W/m·K) by material name: [through-plane, in-plane].
  function material(name, setup) {
    const s = String(name || "");
    if (/polyimide|kapton|coverlay/i.test(s)) return [.2, .2];
    if (/adhesive|acrylic|epoxy film/i.test(s)) return [.2, .2];
    if (/ro\s?4|rogers|ro3|ro\s?5|taconic|isola|megtron|ptfe|teflon/i.test(s)) return [.6, .6];
    if (/alumina|ceramic|aln|nitride/i.test(s)) return [25, 25];
    if (/alumin(i)?um|copper core|metal/i.test(s)) return [150, 150];
    if (/solder|resist|mask/i.test(s)) return [.25, .25];
    return [setup.kz, setup.kxy];
  }
  // Copper layers and the dielectric between them, from the stack-up.
  function stack(doc, defs, setup) {
    const S = globalThis.WaffleStackup;
    let list = null;
    try { list = S?.get ? S.get(doc, defs).layers : null; } catch { list = null; }
    if (!list) {
      const cu = (!S?.get && globalThis.WafflePDN?.copperStack?.(doc, defs)) || [{key: "Top", t: .035}, {key: "Bottom", t: .035}];
      list = [];
      cu.forEach((l, i) => { if (i) list.push({type: "Dielectric", material: "FR-4", thickness: 1.5 / (cu.length - 1)}); list.push({type: "Signal", key: l.key, thickness: l.t}); });
    }
    const isCu = l => l.type === "Signal" || l.type === "Plane";
    const idx = list.map((l, i) => isCu(l) && l.key ? i : -1).filter(i => i >= 0);
    const layers = idx.map(i => ({key: list[i].key, t: +list[i].thickness || .035, type: list[i].type, kd: 0, td: 0, shapes: [], tracks: []}));
    const gaps = [];
    const slab = arr => {
      let d = 0, rz = 0, kx = 0;
      for (const l of arr) { const t = +l.thickness || 0; if (!(t > 0)) continue; const [z, xy] = material(l.material || l.type, setup); d += t; rz += t / z; kx += t * xy; }
      return {d, kz: d > 0 ? d / rz : setup.kz, kxy: d > 0 ? kx / d : setup.kxy};
    };
    for (let k = 0; k + 1 < idx.length; k++) {
      const s = slab(list.slice(idx[k] + 1, idx[k + 1]).filter(l => !isCu(l)));
      gaps.push(s.d > 0 ? s : {d: .1, kz: setup.kz, kxy: setup.kxy});
    }
    // In-plane share: half of each adjacent gap, plus the outer layers outside the copper.
    const top = slab(list.slice(0, idx[0]).filter(l => !isCu(l))), bot = slab(list.slice(idx.at(-1) + 1).filter(l => !isCu(l)));
    layers.forEach((l, i) => {
      const parts = [];
      if (i > 0) parts.push({t: gaps[i - 1].d / 2, k: gaps[i - 1].kxy}); else if (top.d > 0) parts.push({t: top.d, k: top.kxy});
      if (i < layers.length - 1) parts.push({t: gaps[i].d / 2, k: gaps[i].kxy}); else if (bot.d > 0) parts.push({t: bot.d, k: bot.kxy});
      l.td = parts.reduce((s, p) => s + p.t, 0);
      l.kd = l.td > 0 ? parts.reduce((s, p) => s + p.t * p.k, 0) / l.td : setup.kxy;
    });
    const thickness = list.reduce((s, l) => s + (+l.thickness || 0), 0);
    return {layers, gaps, thickness};
  }

  // ---------------------------------------------------------------- component power & package thermal network
  const POWER_KEYS = [/^(thermal ?power|power ?dissipation|dissipation|pdiss|p ?diss|heat|heat ?dissipation)$/i, /^(pd|p_d)$/i, /^power$/i];
  const RATED_REF = /^(R|RN|RA|C|L|FB|F|RV|VR)\d/i;   // passives: "Power" is a rating, not a dissipation
  function parseThermalNum(v, lo, hi) {
    if (typeof v === "number") return Number.isFinite(v) && v >= lo && v <= hi ? v : null;
    const m = /^\s*([+]?(?:\d+\.?\d*|\.\d+))/.exec(String(v ?? ""));
    if (!m) return null;
    const x = +m[1];
    return Number.isFinite(x) && x >= lo && x <= hi ? x : null;
  }
  function parsePower(v) {
    const m = /^\s*([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(k|m|µ|u|μ)?\s*w?\s*$/i.exec(String(v ?? ""));
    if (!m) return null;
    const x = +m[1] * ({k: 1e3, K: 1e3, m: 1e-3, M: 1e-3, "µ": 1e-6, u: 1e-6, U: 1e-6, "μ": 1e-6}[m[2]] ?? 1);
    return Number.isFinite(x) && x >= 0 && x <= 1e4 ? x : null;
  }
  function readParamMatch(sources, re, lo, hi) {
    for (const [name, params] of sources) {
      if (!params || typeof params !== "object") continue;
      const k = Object.keys(params).find(x => re.test(x.trim()));
      if (k == null) continue;
      const v = parseThermalNum(params[k], lo, hi);
      if (v != null) return {value: v, source: name + " " + k};
    }
    return null;
  }
  function partIndex(parts) {
    const byId = new Map(), byRef = new Map();
    for (const i of parts) {
      if (i.id != null) byId.set(i.id, i);
      const r = i.ref || i.id;
      if (r != null && !byRef.has(r)) byRef.set(r, i);
    }
    return {parts, byId, byRef};
  }
  function partContext(doc, defs, project) {
    let resolved = null;
    try { resolved = project && globalThis.WaffleVariants?.resolve ? WaffleVariants.resolve(project) : null; } catch { resolved = null; }
    const sch = new Map();
    for (const d of project?.documents || []) if (d.kind === "schematic") for (const i of d.items || []) if (i.kind === "part" && i.link) sch.set(i.link, i);
    const {parts, byId, byRef} = partIndex((doc?.items || []).filter(i => i.kind === "part"));
    const resolvedOf = i => {
      if (!i || !resolved) return null;
      const k = i.link || i.id;
      return own(resolved, k) ? resolved[k] : null;
    };
    const defOf = i => {
      if (!i) return null;
      const r = resolvedOf(i);
      return defs?.get?.(r?.def || i.def) || defs?.get?.(i.def) || null;
    };
    const sideLayer = (part, nl) => part?.layer === "Bottom" ? nl - 1 : 0;
    return {resolved, sch, parts, byId, byRef, resolvedOf, defOf, sideLayer};
  }
  // Package thermal resistances (θJB, θJC, θJA, θCA) and TjMax for a component, plus Norton
  // board-heat fraction when a two-resistor top path (θJC) is provided.
  function packageModel(part, def, schPart, resolved, setup, pads) {
    const ref = String(part?.ref || part?.id || ""), ov = own(setup?.packages, ref) ? setup.packages[ref] : {};
    const sources = [
      ...(resolved?.overridden ? [["variant", resolved.params]] : []),
      ["board", part?.parameters], ["board", part?.params],
      ["schematic", schPart?.parameters],
      ["library", def?.parameters], ["library", def?.params]
    ];
    const picked = {};
    for (const f of PKG_FIELDS) {
      const rawOv = own(ov, f.key) ? ov[f.key] : null;
      const ovVal = rawOv != null && rawOv !== "" && typeof rawOv !== "boolean" ? num(rawOv, f.lo, f.hi, null) : null;
      picked[f.key] = ovVal != null ? {value: ovVal, source: "panel"} : readParamMatch(sources, f.re, f.lo, f.hi);
    }
    const rJB = picked.thetaJB, rJC = picked.thetaJC, rJA = picked.thetaJA, rCA = picked.thetaCA, rTj = picked.tjMax;
    // Estimate package footprint body area (mm²) for top-side convection if θJC is given without θCA.
    let areaMM2 = 16, maxPadArea = 0;
    if (pads?.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of pads) {
        if (p.area > maxPadArea) maxPadArea = p.area;
        if (p.box[0] < x0) x0 = p.box[0]; if (p.box[1] < y0) y0 = p.box[1];
        if (p.box[2] > x1) x1 = p.box[2]; if (p.box[3] > y1) y1 = p.box[3];
      }
      if (x1 > x0 && y1 > y0) areaMM2 = Math.max(4, Math.min(2500, (x1 - x0) * (y1 - y0)));
    }
    let thetaJB = rJB?.value ?? null, thetaSource = rJB?.source ?? null;
    if (thetaJB == null && rJA?.value != null) { thetaJB = r2(rJA.value * .45); thetaSource = "est. from " + rJA.source; }
    if (thetaJB == null) {
      // Package-family fallback estimate based on thermal pad area and ref prefix.
      if (maxPadArea >= 6) thetaJB = 12;
      else if (maxPadArea >= 2.5) thetaJB = 20;
      else if (/^(U|IC|Q|VR|REG)\d/i.test(ref)) thetaJB = 35;
      else thetaJB = 25;
      thetaSource = "estimated";
    }
    const thetaJC = rJC?.value ?? null;
    const hSide = part?.layer === "Bottom" ? (setup?.hBottom ?? DEFAULTS.hBottom) : (setup?.hTop ?? DEFAULTS.hTop);
    const rTop = thetaJC != null ? thetaJC + (rCA?.value ?? (1 / Math.max(1e-5, (hSide || 10) * areaMM2 * 1e-6))) : null;
    const tjMax = rTj?.value ?? (/^(U|IC|Q|D|VR|REG)\d/i.test(ref) ? 125 : 150);
    const boardFrac = rTop != null ? rTop / (Math.max(.05, thetaJB) + rTop) : 1;
    return {thetaJB, thetaJC, thetaJA: rJA?.value ?? null, thetaCA: rCA?.value ?? null, rTop, tjMax, thetaSource, boardFrac, areaMM2};
  }
  // Exact two-resistor junction temperature from solved pad-weighted board rise above ambient.
  function solveJunction(power, boardRise, ambient, pkg) {
    if (!fin(boardRise)) return {tj: null, tjRise: null, pBoard: power, pTop: 0, margin: null, status: "ok"};
    let tjRise, pBoard, pTop;
    if (pkg.rTop != null && pkg.rTop > 0) {
      const gB = 1 / Math.max(.05, pkg.thetaJB), gT = 1 / pkg.rTop;
      tjRise = (power + boardRise * gB) / (gB + gT);
      pBoard = (tjRise - boardRise) * gB;
      pTop = tjRise * gT;
    } else {
      tjRise = boardRise + power * pkg.thetaJB;
      pBoard = power;
      pTop = 0;
    }
    const tj = ambient + tjRise, margin = pkg.tjMax - tj;
    const status = tj > pkg.tjMax ? "fail" : margin < 15 ? "warn" : "ok";
    return {tj, tjRise, pBoard, pTop, margin, status};
  }
  // Normalize SPICE switching-loss handoff payload (from WaffleSpice.integratePower, array of {ref, powerW}, or {ref: watts}).
  function normalizeSpiceLosses(raw, opts = {}) {
    const strict = !!opts.strict;
    if (raw == null) return null;
    if (typeof raw !== "object") {
      if (strict) throw Error("spice_losses must be an object or array of {ref, powerW} records.");
      return null;
    }
    const entries = new Map();
    const put = (ref, rec) => {
      const r = String(ref || "").trim();
      if (!r || r.length > 64) {
        if (strict) throw Error("spice_losses entry has an invalid component reference.");
        return;
      }
      const rawW = typeof rec === "number" ? rec : (rec && typeof rec === "object" ? (rec.powerW ?? rec.power) : NaN);
      const w = typeof rawW === "number" ? rawW : Number(rawW);
      if (!Number.isFinite(w) || w < 0 || w > 1e4) {
        if (strict) throw Error("spice_losses entry for " + r + " has an invalid power value (expected 0–10000 W).");
        return;
      }
      const item = {
        ref: r,
        powerW: w,
        ...(fin(rec?.peakW) ? {peakW: rec.peakW} : {}),
        ...(fin(rec?.rmsCurrentA) ? {rmsCurrentA: rec.rmsCurrentA} : {}),
        ...(typeof rec?.method === "string" ? {method: rec.method} : {})
      };
      entries.set(r.toUpperCase(), item);
    };
    let window = null;
    if (Array.isArray(raw)) {
      for (const item of raw.slice(0, 2000)) {
        if (!item || typeof item !== "object") {
          if (strict) throw Error("spice_losses array entries must be {ref, powerW} objects.");
          continue;
        }
        put(item.ref, item);
      }
    } else if (own(raw, "losses")) {
      if (!Array.isArray(raw.losses)) throw Error("spice_losses.losses must be an array.");
      for (const item of raw.losses.slice(0, 2000)) {
        if (!item || typeof item !== "object") {
          if (strict) throw Error("spice_losses.losses entries must be {ref, powerW} objects.");
          continue;
        }
        put(item.ref, item);
      }
      if (raw.window != null) {
        if (typeof raw.window !== "object" || !fin(raw.window.startS) || !fin(raw.window.endS) || !(raw.window.startS < raw.window.endS)) {
          throw Error("SPICE power window must have finite startS < endS.");
        }
        window = {startS: raw.window.startS, endS: raw.window.endS, ...(raw.window.cycles != null ? {cycles: raw.window.cycles} : {}), ...(raw.window.mode ? {mode: raw.window.mode} : {})};
      }
    } else {
      for (const [k, v] of Object.entries(raw).slice(0, 2000)) {
        if (k === "window" || k === "warnings" || k === "totalW") continue;
        put(k, v);
      }
      if (raw.window != null) {
        if (typeof raw.window !== "object" || !fin(raw.window.startS) || !fin(raw.window.endS) || !(raw.window.startS < raw.window.endS)) {
          throw Error("SPICE power window must have finite startS < endS.");
        }
        window = {startS: raw.window.startS, endS: raw.window.endS};
      }
    }
    if (!entries.size) {
      if (strict) throw Error("spice_losses contains no valid component loss entries.");
      return null;
    }
    let totalW = 0;
    for (const v of entries.values()) totalW += v.powerW;
    return {byUpperRef: entries, window, totalW};
  }

  // Parts with a power: [{ref, id, power, source, key, spice?}]. Order: explicit panel override
  // (or SPICE override when opts.spiceOverrides is set and not manually re-edited), SPICE handoff
  // (without mutating design files), active variant override, board part, schematic part, library part.
  function powers(doc, defs, project, setup, ctx, opts) {
    const S = normalize(setup ?? read(doc)), c = ctx || partContext(doc, defs, project), out = [], ignored = [];
    const spice = normalizeSpiceLosses(opts?.spiceLosses ?? setup?.spiceLosses);
    const panelByUpper = new Map();
    for (const [k, v] of Object.entries(S.power || {})) panelByUpper.set(k.toUpperCase(), v);
    const spiceOverrides = !!opts?.spiceOverrides;
    const manualSet = opts?.manualOverrideRefs instanceof Set ? opts.manualOverrideRefs : null;
    const matchedUpper = new Set(), matchedRefs = [], skippedDnpRefs = [];
    let matchedTotalW = 0, fitted = 0, unknown = 0;
    for (const i of c.parts) {
      const ref = String(i.ref || i.id), uRef = ref.toUpperCase(), r = c.resolvedOf(i);
      const unfitted = r ? r.fitted === false : (i.dnp === true || i.fitted === false);
      if (unfitted) {
        if (spice?.byUpperRef.has(uRef)) { matchedUpper.add(uRef); skippedDnpRefs.push(ref); }
        continue;
      }
      fitted++;
      const spHit = spice?.byUpperRef.get(uRef);
      const hasPanel = panelByUpper.has(uRef);
      const preferSpice = !!spHit && spiceOverrides && !(manualSet && manualSet.has(uRef));
      if (hasPanel && !preferSpice) {
        const pw = panelByUpper.get(uRef);
        if (pw > 0) out.push({ref, id: i.id, power: pw, source: "panel"});
        continue;
      }
      if (spHit) {
        matchedUpper.add(uRef);
        matchedRefs.push(ref);
        matchedTotalW += spHit.powerW;
        if (spHit.powerW > 0) {
          out.push({ref, id: i.id, power: spHit.powerW, source: "spice",
            spice: {peakW: spHit.peakW ?? null, rmsCurrentA: spHit.rmsCurrentA ?? null, method: spHit.method || null, window: spice.window}});
        }
        continue;
      }
      const sources = [
        ...(r?.overridden ? [["variant", r.params]] : []),
        ["board part", i.parameters],
        ["schematic part", i.link ? c.sch.get(i.link)?.parameters : null],
        ["library", c.defOf(i)?.parameters]
      ];
      let hit = null;
      for (let p = 0; p < POWER_KEYS.length && !hit; p++) for (const [name, params] of sources) {
        if (!params || typeof params !== "object") continue;
        const k = Object.keys(params).find(x => POWER_KEYS[p].test(x.trim()));
        if (k == null) continue;
        const w = parsePower(params[k]);
        if (w == null) continue;
        if (p === 2 && RATED_REF.test(ref)) { ignored.push(ref); break; }
        hit = {ref, id: i.id, power: w, source: name + " " + k};
        break;
      }
      if (!hit) unknown++; else if (hit.power > 0) out.push(hit);
    }
    Object.assign(out, {ignored, fitted, unknown});
    if (spice) {
      const unmatchedRefs = [];
      for (const [uKey, rec] of spice.byUpperRef) if (!matchedUpper.has(uKey)) unmatchedRefs.push(rec.ref);
      out.spice = {count: matchedRefs.length, matchedRefs, unmatchedRefs, ...(skippedDnpRefs.length ? {skippedDnpRefs} : {}),
        totalW: r4(matchedTotalW), window: spice.window};
    }
    return out;
  }

  // ---------------------------------------------------------------- job (board -> solver input)
  const flat = pts => globalThis.WafflePDN?.flat ? WafflePDN.flat(pts) : Float64Array.from(pts.flatMap(p => [+p[0], +p[1]]));
  function outlineOf(doc) {
    let o = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline : null;
    if (!o) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      const grow = (x, y) => { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; };
      for (const i of doc.items || []) { if (Array.isArray(i.points)) for (const p of i.points) grow(p[0], p[1]); else if (Number.isFinite(i.x)) grow(i.x, i.y); }
      if (!(b[2] > b[0])) b = [0, 0, 50, 50];
      o = [[b[0] - 2, b[1] - 2], [b[2] + 2, b[1] - 2], [b[2] + 2, b[3] + 2], [b[0] - 2, b[3] + 2]];
    }
    let holes = [];
    try { holes = globalThis.WaffleBoardShape?.holes?.(doc) || []; } catch { holes = []; }
    return {outer: o, holes};
  }
  // Visit grid cells overlapping box [x0, y0, x1, y1], passing (cellIndex, areaFraction).
  function forBoxOverlap(G, box, fn) {
    const {x0, y0, nx, ny, h} = G;
    const a = Math.max(0, Math.floor((box[0] - x0) / h)), b = Math.min(nx - 1, Math.floor((box[2] - x0) / h));
    const c = Math.max(0, Math.floor((box[1] - y0) / h)), d = Math.min(ny - 1, Math.floor((box[3] - y0) / h));
    if (b < a || d < c) return;
    if (!(box[2] > box[0]) || !(box[3] > box[1])) { fn(c * nx + a, 1); return; }
    const tot = Math.max(1e-12, (box[2] - box[0]) * (box[3] - box[1]));
    for (let iy = c; iy <= d; iy++) for (let ix = a; ix <= b; ix++) {
      const ox = Math.min(box[2], x0 + (ix + 1) * h) - Math.max(box[0], x0 + ix * h);
      const oy = Math.min(box[3], y0 + (iy + 1) * h) - Math.max(box[1], y0 + iy * h);
      if (ox > 0 && oy > 0) fn(iy * nx + ix, ox * oy / tot);
    }
  }
  // Spread W over the cells overlapping box [x0, y0, x1, y1] by overlap area.
  function deposit(q, G, box, w) {
    let put = 0;
    forBoxOverlap(G, box, (idx, frac) => { const v = w * frac; q[idx] += v; put += v; });
    return put;
  }
  function partBoxes(part, pads, nl, sideLayer) {
    if (pads?.length) return pads;
    if (part && fin(part.x) && fin(part.y)) {
      return [{layer: sideLayer ? sideLayer(part, nl) : 0, box: [part.x - 1, part.y - 1, part.x + 1, part.y + 1], area: 4}];
    }
    return [];
  }
  function addPDNSources(doc, defs, S, pdnList, q, G, index, tempField, ctx, sources, tMap) {
    if (!S.includePDN || !pdnList?.length) return;
    for (const res of pdnList) {
      if (!res) continue;
      const add = depositPDN(res, q, G, index, doc, defs, tempField, ctx, tMap);
      if (add.copper > 0) { sources.pdn += add.copper; sources.pdnNets.push(res.meta?.net); }
      if (add.series > 0) sources.pdnSeries += add.series;
    }
  }
  function job(doc, defs, setupIn, opts = {}) {
    if (doc?.kind !== "pcb") throw Error("Choose a PCB layout for the temperature map.");
    const S = normalize(setupIn ?? read(doc)), notes = [];
    const ctx = opts._ctx || partContext(doc, defs, opts.project);
    const st = stack(doc, defs, S), L = st.layers, nl = L.length, index = new Map(L.map((l, i) => [l.key, i]));
    const tMap = new Map(L.map(l => [l.key, l.t]));
    const {outer, holes} = outlineOf(doc);
    let bx = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of outer) { if (p[0] < bx[0]) bx[0] = p[0]; if (p[1] < bx[1]) bx[1] = p[1]; if (p[0] > bx[2]) bx[2] = p[0]; if (p[1] > bx[3]) bx[3] = p[1]; }
    const W = bx[2] - bx[0], H = bx[3] - bx[1];
    let h = Math.max(S.minPitch, S.pitch > 0 ? S.pitch : 0, Math.sqrt(W * H * nl / S.maxNodes));
    h = Math.ceil(h / 1e-3 - 1e-9) * 1e-3;
    const x0 = bx[0] - h, y0 = bx[1] - h, nx = Math.ceil(W / h) + 3, ny = Math.ceil(H / h) + 3, n = nx * ny, G = {x0, y0, nx, ny, h};
    if (n * nl > S.maxNodes * 2.5) throw Error("The grid needs " + n * nl + " nodes; raise the pitch.");
    // Copper of every net.
    const P = globalThis.WafflePDN, CS = globalThis.WaffleCopperSolver;
    const own = new Set(), evaluated = WaffleCopper.evaluated(doc), corrupt = new Set();   // own: layers with a poured region
    const currency = WaffleCopper.currencyNote(doc, defs, {project: opts.project});
    if (currency.note) notes.push(currency.note);
    const {missingReader} = P?.readPourRings?.(
      doc,
      r => index.has(r.layer),
      (r, rings) => { L[index.get(r.layer)].shapes.push(rings); own.add(index.get(r.layer)); },
      r => { if (r.polygon != null) corrupt.add(r.polygon); notes.push("A pour region on " + r.layer + " could not be read."); }
    ) || {missingReader: WaffleCopper.regions(doc).length > 0};
    if (missingReader) notes.push("Poured copper could not be read; polygons are assumed solid.");
    let assumed = 0;
    const vias = [], regions = WaffleLayers.regionsOf(doc);
    const span = (a, b) => { const i = index.get(a), j = index.get(b); return i == null || j == null ? [0, nl - 1] : [Math.min(i, j), Math.max(i, j)]; };
    const partPads = new Map();   // part id -> [{layer, box, area}]
    const addPad = (p, parent) => {
      const L0 = P?.padLayer ? P.padLayer(parent, p) : (p.layer || (p.kind === "via" || p.drill > 0 ? "Multi" : parent?.layer || "Top")), ring = P?.padRing ? P.padRing(p, parent) : null;
      if (!ring) return;
      let ls = L0 === "Multi" ? (p.kind === "via" ? (([a, b]) => L.map((_, k) => k).filter(k => k >= a && k <= b))(span(p.fromLayer, p.toLayer)) : L.map((_, k) => k)) : index.has(L0) ? [index.get(L0)] : [];
      const here = WaffleLayers.holeLayers(p, parent, doc, regions);
      if (here) ls = ls.filter(l => here.includes(L[l].key));
      for (const l of ls) L[l].shapes.push([ring]);
      const c = parent ? (P?.world ? P.world([+p.x || 0, +p.y || 0], parent) : globalThis.Waffle?.world ? Waffle.world([+p.x || 0, +p.y || 0], parent) : [(+p.x || 0) + parent.x, (+p.y || 0) + parent.y]) : [+p.x || 0, +p.y || 0];
      if (+p.drill > 0 && ls.length > 1 && p.plated !== false) vias.push({x: c[0], y: c[1], from: ls[0], to: ls.at(-1), drill: +p.drill});
      if (parent && ring.length >= 2) {
        const b = CS.core.ringBox(ring);
        const side = ctx.sideLayer(parent, nl);
        if (L0 === "Multi" || ls.includes(side)) { if (!partPads.has(parent.id)) partPads.set(parent.id, []); partPads.get(parent.id).push({layer: side, box: b, area: Math.max(1e-6, (b[2] - b[0]) * (b[3] - b[1]))}); }
      }
    };
    for (const i of doc.items || []) {
      if (i.kind === "part") {
        const rawDef = globalThis.WafflePCBAppearance?.readDefinition?.(defs, i.def, doc, i) ?? defs?.get?.(i.def);
        const fp = (globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(rawDef, i) : rawDef?.footprint) || ctx.defOf(i)?.footprint;
        for (const p of fp?.pads || []) if (+(p.w ?? p.diameter) > 0) addPad(p, i);
        continue;
      }
      if (i.kind === "via" && Number.isFinite(i.x)) { addPad({kind: "via", x: i.x, y: i.y, diameter: +i.diameter || .6, drill: +i.drill || .3, shape: "round", fromLayer: i.fromLayer, toLayer: i.toLayer}, null); continue; }
      if (i.kind === "pad") { addPad(i, null); continue; }
      const l = index.get(i.layer || "Top");
      if (l == null || i.keepout || i.cutout || i.shelved) continue;
      if (i.kind === "polygon") {
        if (evaluated.has(i.id) && !corrupt.has(i.id) && !missingReader || !Array.isArray(i.points) || i.points.length < 3) continue;
        L[l].shapes.push([flat(i.points)]); assumed++;
      } else if ((i.kind === "track" || i.kind === "graphic") && Array.isArray(i.points)) {
        if (i.fill && i.closed !== false && i.points.length >= 3) L[l].shapes.push([flat(i.points)]);
        else if (i.kind === "track" && i.points.length >= 2 && +i.width > 0) L[l].tracks.push({pts: flat(i.points), w: +i.width});
      }
    }
    if (assumed) notes.push(assumed + " unpoured polygon" + (assumed === 1 ? " is" : "s are") + " assumed solid.");
    // A Plane layer without copper objects (no poured region and no netted polygon or filled shape, as
    // the return-path check judges it in si.js) is a solid plane less the cutouts drawn on it.
    const outline = [flat(outer), ...holes.map(flat)], St = globalThis.WaffleStackup;
    for (const [l, layer] of L.entries()) {
      if (layer.type !== "Plane" || own.has(l)) continue;
      const on = (doc.items || []).filter(i => i.layer === layer.key);
      if (on.some(i => i.net && St.copperFill(i) && !(i.kind === "polygon" && evaluated.has(i.id) && !corrupt.has(i.id) && !missingReader))) continue;
      const cutouts = (doc.items || []).filter(i => (i.layer === layer.key || i.layer === "Multi") && i.kind === "polygon" && i.cutout && !i.shelved && Array.isArray(i.points) && i.points.length >= 3);
      layer.plane = {rings: outline, cuts: cutouts.map(i => flat(i.points))};
      notes.push(layer.key + " is a Plane layer without copper objects: assumed a solid plane.");
    }
    // Heat.
    const q = L.map(() => new Float64Array(n));
    let gTop = null;
    const sources = {parts: [], pdn: 0, pdnSeries: 0, pdnNets: []};
    if (S.includeParts) {
      const list = powers(doc, defs, opts.project, S, ctx, {
        spiceLosses: opts.spiceLosses ?? setupIn?.spiceLosses,
        spiceOverrides: opts.spiceOverrides,
        manualOverrideRefs: opts.manualOverrideRefs
      });
      if (list.spice) {
        sources.spice = list.spice;
        if (list.spice.unmatchedRefs?.length) {
          notes.push("SPICE losses for " + list.spice.unmatchedRefs.slice(0, 8).join(", ") +
            (list.spice.unmatchedRefs.length > 8 ? " …" : "") + " did not match any fitted part on this board.");
        }
        if (list.spice.skippedDnpRefs?.length) {
          notes.push("SPICE losses for unfitted/DNP part" + (list.spice.skippedDnpRefs.length === 1 ? "" : "s") + " " +
            list.spice.skippedDnpRefs.slice(0, 8).join(", ") + " were excluded.");
        }
      }
      for (const pw of list) {
        const part = ctx.byId.get(pw.id), pads = partPads.get(pw.id);
        const r = ctx.resolvedOf(part), def = ctx.defOf(part);
        const pkg = packageModel(part, def, part?.link ? ctx.sch.get(part.link) : null, r, S, pads);
        const q0 = pw.power * pkg.boardFrac;
        const gEff = pkg.rTop != null && pkg.rTop > 0 ? 1 / (Math.max(.05, pkg.thetaJB) + pkg.rTop) : 0;
        const boxes = partBoxes(part, pads, nl, ctx.sideLayer);
        const tot = boxes.reduce((s, p) => s + p.area, 0);
        if (tot > 0) {
          for (const p of boxes) {
            const frac = p.area / tot;
            deposit(q[p.layer], G, p.box, q0 * frac);
            if (gEff > 0) {
              if (!gTop) gTop = L.map(() => null);
              if (!gTop[p.layer]) gTop[p.layer] = new Float64Array(n);
              deposit(gTop[p.layer], G, p.box, gEff * frac);
            }
          }
        }
        sources.parts.push({ref: pw.ref, id: pw.id, power: pw.power, boardPower: q0, source: pw.source, ...(pw.spice ? {spice: pw.spice} : {}), pkg, pads: pads || null});
      }
      if (list.unknown) notes.push("Fitted parts without a known power: " + list.unknown + " of " + list.fitted + ". Their own heat is not in this result.");
      const rated = list.filter(p => p.source.startsWith("library "));
      if (rated.length) notes.push("The power of " + rated.slice(0, 8).map(p => p.ref).join(", ") + (rated.length > 8 ? " …" : "") + " is the library's: that is often the most a part may dissipate, not what it does here.");
      if (list.ignored?.length) notes.push("\"Power\" on " + list.ignored.slice(0, 8).join(", ") + (list.ignored.length > 8 ? " …" : "") + " reads as a rating (passive part) and is not counted; enter dissipation in the panel or as \"Power Dissipation\".");
    }
    addPDNSources(doc, defs, S, opts.pdn, q, G, index, opts.tempField, ctx, sources, tMap);
    const sinks = [];
    for (const s of S.sinks) {
      const ring = s.points ? flat(s.points) : flat([[s.box[0], s.box[1]], [s.box[2], s.box[1]], [s.box[2], s.box[3]], [s.box[0], s.box[3]]]);
      sinks.push({layer: s.side === "bottom" ? nl - 1 : 0, ring, ...(s.mode === "fixed" ? {rise: s.rise} : {h: s.h}), name: s.name || s.id});
    }
    return {x0, y0, nx, ny, h, outline, kCu: K_CU, plating: S.plating, layers: L, gaps: st.gaps, vias, hTop: S.hTop, hBottom: S.hBottom,
      edge: {mode: S.edge, h: S.hEdge}, sinks, q, ...(gTop ? {gTop} : {}), tol: 1e-6, maxIter: 20000,
      meta: {notes, sources, setup: S, thickness: st.thickness, board: bx, copperUnverified: currency.unverified}};
  }
  // PDN result -> I²R per thermal cell (planar copper, 1D tracks, via barrels, and series parts);
  // copper losses scaled to match res.power. Returns {copper, series} in W.
  function depositPDN(res, q, G, index, doc, defs, tempField, ctx, tMapIn) {
    const P = globalThis.WafflePDN, CS = globalThis.WaffleCopperSolver, EM = globalThis.WaffleElectricalMaterial;
    const baseRho = res.rho ?? P?.rhoAt?.(res.meta?.temperature ?? 25) ?? EM.RHO20;
    const rhoAtPos = (l, x, y) => {
      const T = tempField ? CS.sampleTempField(tempField, l, x, y) : NaN;
      return fin(T) ? EM.rhoAt(T) : baseRho;
    };
    const cu = tMapIn ? null : (globalThis.WaffleStackup?.copperStack?.(doc, defs) || P?.copperStack?.(doc, defs) || [{key: "Top", t: .035}, {key: "Bottom", t: .035}]);
    const tMap = tMapIn || new Map(cu.map(l => [l.key, l.t]));
    const tOf = k => tMap.get(k) || .035;
    const tmp = new Map(), {x0, y0, nx, ny, h} = G;
    const at = (l, x, y, w) => {
      const ix = Math.floor((x - x0) / h), iy = Math.floor((y - y0) / h);
      if (ix < 0 || iy < 0 || ix >= nx || iy >= ny || !(w > 0)) return 0;
      let a = tmp.get(l); if (!a) tmp.set(l, a = new Float64Array(nx * ny));
      a[iy * nx + ix] += w; return w;
    };
    let sum = 0;
    for (const lay of res.layers || []) {
      const g = lay.grid, l = index.get(lay.key);
      if (!g || l == null) continue;
      const t = tOf(lay.key), cell = g.h * g.h;
      for (let c = 0; c < g.nx * g.ny; c++) {
        const cv = g.cov[c], j = g.j[c];
        if (!cv || !(j > 0)) continue;
        const cx = g.x0 + ((c % g.nx) + .5) * g.h, cy = g.y0 + (Math.floor(c / g.nx) + .5) * g.h;
        sum += at(l, cx, cy, rhoAtPos(l, cx, cy) * j * j * t * cell * cv / 255);
      }
    }
    const ch = res.chain;
    for (let k = 0; ch && k < ch.n; k++) {
      const l = index.get(res.layers[ch.layer[k]]?.key), w = Math.abs(ch.i[k] * (ch.ua[k] - ch.ub[k]));
      if (l == null || !(w > 0)) continue;
      const ax = ch.geo[4 * k], ay = ch.geo[4 * k + 1], bx = ch.geo[4 * k + 2], by = ch.geo[4 * k + 3], len = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(len / h));
      for (let s = 0; s < m; s++) sum += at(l, ax + (bx - ax) * (s + .5) / m, ay + (by - ay) * (s + .5) / m, w / m);
    }
    // Local via-barrel I²R deposit across the physical layers each barrel spans.
    const padMeta = res.meta?.ids?.pads || [];
    for (let k = 0; k < (res.pads || []).length; k++) {
      const p = res.pads[k], meta = padMeta[k];
      if (!meta?.at || !p.sections?.length) continue;
      for (const sec of p.sections) {
        const w = sec.power;
        if (!(w > 0)) continue;
        const la = index.get(res.layers[sec.from]?.key), lb = index.get(res.layers[sec.to]?.key);
        if (la != null && lb != null) { sum += at(la, meta.at[0], meta.at[1], w * .5); sum += at(lb, meta.at[0], meta.at[1], w * .5); }
        else if (la != null) sum += at(la, meta.at[0], meta.at[1], w);
        else if (lb != null) sum += at(lb, meta.at[0], meta.at[1], w);
      }
    }
    // Scale cell/chain/via deposits to the solver's exact copper power (single solve or superposed currentsOf).
    const total = res.power > 0 ? res.power : sum, scale = sum > 0 ? total / sum : 0;
    for (const [l, a] of tmp) { const dst = q[l]; for (let c = 0; c < a.length; c++) if (a[c]) dst[c] += a[c] * scale; }
    // Series part I²R (ferrite beads, inductors, shunt resistors, fuses) deposited locally on Top/part side.
    let seriesSum = 0;
    for (const s of res.series || []) {
      if (!(s.power > 0) || !s.at) continue;
      const part = ctx ? ctx.byRef.get(s.ref) : (doc.items || []).find(i => i.kind === "part" && (i.ref || i.id) === s.ref);
      const li = part?.layer === "Bottom" ? q.length - 1 : 0;
      seriesSum += deposit(q[li], G, [s.at[0] - 1, s.at[1] - 1, s.at[0] + 1, s.at[1] + 1], s.power);
    }
    return {copper: sum > 0 ? total : 0, series: seriesSum};
  }
  const solve = j => core().compute(j);

  // ---------------------------------------------------------------- report
  const ASSUMPTIONS = Object.freeze([
    "Steady state; temperatures are rises above ambient.",
    "Copper k 385 W/m·K by layer and copper fraction per cell; dielectric k from the stack-up material (FR-4 0.3 through-plane, 0.8 in-plane).",
    "Vias and plated holes conduct through their plating only (k·π(d+t)·t/Δz).",
    "Component heat enters the board under the part's pads; bodies do not convect or radiate on their own.",
    "Convection plus radiation as one h per face; edges and heatsinks as set.",
    "One temperature for copper resistance (the PDN analyser's); no self-heating feedback."]);
  function partAt(doc, p, parts) {
    let best = null, bd = 5;
    for (const i of parts) { const d = Math.hypot(i.x - p[0], i.y - p[1]); if (d < bd) { bd = d; best = i; } }
    return best;
  }
  // Local maxima per layer with suppression, highest first.
  function hotspots(res, _L, {count = 10, radius = 4, floor = .25} = {}) {
    const {x0, y0, nx, ny, h} = res.grid, cand = [];
    const thr = Math.max(.5, res.tMax * floor);
    res.layers.forEach((lay, li) => {
      const t = lay.t;
      for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
        const c = iy * nx + ix, v = t[c];
        if (!(v >= thr)) continue;
        let peak = true;
        for (let dy = -1; dy <= 1 && peak; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const jx = ix + dx, jy = iy + dy;
          if (jx < 0 || jy < 0 || jx >= nx || jy >= ny) continue;
          const w = t[jy * nx + jx];
          if (w > v || (w === v && jy * nx + jx < c)) { peak = false; break; }
        }
        if (peak) cand.push({layer: lay.key, li, rise: v, at: [x0 + (ix + .5) * h, y0 + (iy + .5) * h]});
      }
    });
    cand.sort((a, b) => b.rise - a.rise);
    const out = [];
    for (const c of cand) { if (out.some(o => Math.hypot(o.at[0] - c.at[0], o.at[1] - c.at[1]) < radius)) continue; out.push(c); if (out.length >= count) break; }
    return out;
  }
  function sample(res, li, p) {
    const {x0, y0, nx, ny, h} = res.grid, ix = Math.floor((p[0] - x0) / h), iy = Math.floor((p[1] - y0) / h);
    if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return NaN;
    return res.layers[li]?.t[iy * nx + ix];
  }
  // Pad-area-weighted average temperature rise under a component's pads (matching deposit() weights).
  function samplePartBoard(res, li, pads, part) {
    const boxes = partBoxes(part, pads), arr = res.layers[li]?.t;
    if (boxes.length && arr) {
      let num = 0, den = 0;
      for (const p of boxes) {
        forBoxOverlap(res.grid, p.box, (idx, frac) => {
          const v = arr[idx];
          if (fin(v)) { const w = p.area * frac; num += v * w; den += w; }
        });
      }
      if (den > 0) return num / den;
    }
    return part && fin(part.x) && fin(part.y) ? sample(res, li, [part.x, part.y]) : NaN;
  }
  const heatOf = ({parts, pdn, pdnSeries = 0}) => parts.reduce((s, p) => s + p.power, 0) + pdn + pdnSeries;
  function report(doc, defs, j, res, opts = {}) {
    const S = j.meta.setup, ctx = opts._ctx || partContext(doc, defs, opts.project);
    const hs = hotspots(res, j.layers, opts).map(x => { const p = partAt(doc, x.at, ctx.parts); return {layer: x.layer, rise: r2(x.rise), temperature: r2(S.ambient + x.rise), at: [r4(x.at[0]), r4(x.at[1])], ref: p?.ref || null, id: p?.id || null}; });
    const copperUnverified = !!j.meta.copperUnverified;
    const partRows = j.meta.sources.parts.map(s => {
      const p = ctx.byId.get(s.id), li = ctx.sideLayer(p, res.layers.length);
      const v = samplePartBoard(res, li, s.pads, p);
      const pkg = s.pkg || {thetaJB: 35, thetaJC: null, rTop: null, tjMax: 125, thetaSource: "estimated"};
      const junc = solveJunction(s.power, v, S.ambient, pkg);
      if (fin(v)) s.boardPower = junc.pBoard;
      return {ref: s.ref, id: s.id, power: r4(s.power), boardPower: r4(junc.pBoard), topPower: r4(junc.pTop), source: s.source,
        ...(s.spice ? {spice: s.spice} : {}),
        rise: fin(v) ? r2(v) : null, temperature: fin(v) ? r2(S.ambient + v) : null,
        tj: fin(junc.tj) ? r2(junc.tj) : null, tjMax: pkg.tjMax, margin: fin(junc.margin) ? r2(junc.margin) : null,
        thetaJB: pkg.thetaJB, thetaJC: pkg.thetaJC, thetaSource: pkg.thetaSource, status: copperUnverified && junc.status === "ok" ? "unverified" : junc.status,
        at: p ? [r4(p.x), r4(p.y)] : null};
    }).sort((a, b) => {
      const ka = fin(a.tj) ? a.tj : fin(a.rise) ? a.rise : -Infinity;
      const kb = fin(b.tj) ? b.tj : fin(b.rise) ? b.rise : -Infinity;
      return ka === kb ? 0 : kb - ka;
    });
    const maxTj = partRows.reduce((m, p) => p.tj != null && p.tj > m ? p.tj : m, -Infinity);
    const overTj = partRows.filter(p => p.status === "fail").length;
    const totalPower = heatOf(j.meta.sources), notes = [...j.meta.notes, ...(res.notes || [])];
    if (Math.abs(res.balance) > .02 && res.power > 0) notes.push("Energy balance is off by " + (res.balance * 100).toFixed(1) + " %; raise the solver accuracy (finer pitch).");
    const hasTwoResistor = j.meta.sources.parts.some(s => s.pkg?.rTop != null);
    const assumptions = [
      ASSUMPTIONS[0],
      ASSUMPTIONS[1],
      ASSUMPTIONS[2],
      hasTwoResistor
        ? "Component heat splits between the board under each part's pads (θJB) and top-side cooling (θJC + θCA or body convection) for parts with θJC; parts without θJC inject all power into the board."
        : ASSUMPTIONS[3],
      ASSUMPTIONS[4],
      opts.coupled
        ? "Coupled electro-thermal iteration updates copper resistivity ρ(T) spatially from the solved board temperature field until convergence."
        : ASSUMPTIONS[5]
    ];
    return {summary: {ambient: S.ambient, maxRise: r2(res.tMax), maxTemperature: r2(S.ambient + res.tMax), maxJunction: maxTj === -Infinity ? null : r2(maxTj), overJunctionLimit: overTj,
      at: res.tMaxAt ? [r4(res.tMaxAt[0]), r4(res.tMaxAt[1])] : null, layer: res.layers[res.tMaxLayer]?.key || null,
      power: r4(totalPower), partsPower: r4(j.meta.sources.parts.reduce((s, p) => s + p.power, 0)), pdnPower: r4(j.meta.sources.pdn), pdnSeriesPower: r4(j.meta.sources.pdnSeries || 0), pdnNets: j.meta.sources.pdnNets,
      ...(j.meta.sources.spice ? {spiceLosses: j.meta.sources.spice} : {}),
      ...(j.meta.sources.pdnFailed?.length ? {railsNotSolved: j.meta.sources.pdnFailed} : {}), ...(j.meta.sources.pdnLeft?.length ? {returnsNotSolved: j.meta.sources.pdnLeft} : {}),
      ...(copperUnverified ? {verdict: "unverified"} : {}),
      pitch: r4(res.grid.h), nodes: res.stats.nodes, iterations: res.stats.iterations, ms: r2(res.stats.ms.total), phases: Object.fromEntries(Object.entries(res.stats.ms).map(([k, v]) => [k, Math.round(v)])), balance: r4(res.balance),
      minRise: r2(res.layers.reduce((m, l) => { const t = l.t; for (let i = 0; i < t.length; i++) if (t[i] < m) m = t[i]; return m; }, Infinity))},
    layers: res.layers.map(l => ({layer: l.key, maxRise: r2(l.max), meanRise: r2(l.mean), at: l.maxAt ? [r4(l.maxAt[0]), r4(l.maxAt[1])] : null})),
    hotspots: hs, parts: partRows, boundaries: {hTop: S.hTop, hBottom: S.hBottom, air: S.air, edge: S.edge, hEdge: S.hEdge, sinks: S.sinks.length},
    ...(opts.coupled ? {coupled: opts.coupled} : {}),
    notes: [...new Set(notes)], assumptions};
  }
  // The PDN behind the I²R losses: every enabled rail, coupled through its stages and shared returns. A rail that
  // cannot be solved adds no current anywhere, and is named (failed) with the reason as a note.
  // Its currents, and so its heat, are those of WafflePDN.currentsOf, which the current capacity check reads too.
  function planPdn(doc, defs, {pdnSetup, project}) {
    const P = globalThis.WafflePDN, notes = [], failed = [];
    if (!P) return {notes: ["PDN losses need the PDN analyser module."], failed, solves: 0};
    const saved = pdnSetup ? P.normalize(pdnSetup) : P.read(doc), enabled = saved.nets.filter(x => x.enabled);
    const onFail = (n, e) => { failed.push({net: n.net || "(no net)", reason: e.message}); notes.push("PDN " + n.net + ": " + e.message); };
    if (!enabled.length) notes.push("No PDN analyser setup is saved with this board, so I²R losses are not included.");
    for (const n of enabled) if (!n.net) onFail(n, Error("Choose the power net."));
    const plan = P.prepareSystem(doc, defs, saved, {project, autoUpstream: true, currents: true, onFail});
    return {rho: P.rhoAt(saved.temperature), notes, failed, plan, solves: P.currentsOf(plan).jobs.length};
  }
  // {out: solved nets, reports, notes, failed, left: return nets not solved}. A supply the solver refuses (its cap on cells) takes all rails with it.
  // The reports (drops) are for the coupled map's history and convergence.
  function* solvePdn({rho, notes, failed, plan}, tempField, tell, drops) {
    if (!plan) return {out: [], reports: [], notes, failed};
    let sys;
    try { sys = yield* globalThis.WafflePDN.solveCurrents(plan, {tempField, tell, drops}); }
    catch (e) { return {out: [], reports: [], notes: [...notes, "PDN: " + e.message], failed: [...failed, ...plan.railsOrder.map(n => ({net: n.net, reason: e.message}))]}; }
    for (const field of sys.fields) field.rho = rho;
    return {out: sys.fields, reports: sys.reports, notes: [...notes, ...sys.notes], failed, left: sys.left};
  }
  // One map in the making: the board's job without the PDN's heat, and the coupled iteration's state. It reads the
  // board now; what it needs later (the parts, for the report) is a copy, since the board may be edited meanwhile.
  function createMapState(doc, defs, S, opts) {
    const maxIter = Math.max(1, opts.maxIter ?? S.maxCoupledIter ?? 6);
    const tolC = opts.tolC ?? S.coupledTolC ?? .5;
    const tolV = opts.tolV ?? 1e-4;
    const omega = opts.damping ?? .75;
    const live = partContext(doc, defs, opts.project);
    const baseJob = {...job(doc, defs, S, {
      project: opts.project, pdn: [],
      spiceLosses: opts.spiceLosses, spiceOverrides: opts.spiceOverrides, manualOverrideRefs: opts.manualOverrideRefs,
      _ctx: live
    }), matrix: {}};
    const ctx = {...partIndex(live.parts.map(({id, ref, x, y, layer}) => ({id, ref, x, y, layer}))), sideLayer: live.sideLayer};
    const reported = (j, res, more) => report(doc, defs, j, res, {...opts, ...more, _ctx: ctx});
    const qParts = baseJob.q.map(a => Float64Array.from(a));
    const baseSourcesParts = baseJob.meta.sources.parts;
    const baseNotes = baseJob.meta.notes;
    const G = {x0: baseJob.x0, y0: baseJob.y0, nx: baseJob.nx, ny: baseJob.ny, h: baseJob.h};
    const index = new Map(baseJob.layers.map((l, i) => [l.key, i]));
    const tMap = new Map(baseJob.layers.map(l => [l.key, l.t]));
    const history = [];
    let tempField = null, prevRise = null, prevWorstDrop = 0;
    let lastJob = null, lastRes = null, lastPdn = null, lastPdnReports = [], converged = false, runaway = false, lastDeltaT = Infinity;

    function buildIterJob({out, notes, failed, left}) {
      const q = qParts.map(a => Float64Array.from(a));
      const sources = {parts: baseSourcesParts.map(p => ({...p})), ...(baseJob.meta.sources.spice ? {spice: baseJob.meta.sources.spice} : {}), pdn: 0, pdnSeries: 0, pdnNets: [], pdnFailed: failed, pdnLeft: left};
      addPDNSources(doc, defs, S, out, q, G, index, tempField, ctx, sources, tMap);
      const meta = {...baseJob.meta, notes: [...baseNotes, ...notes], sources};
      return {...baseJob, q, ...(prevRise ? {start: prevRise} : {}), meta};
    }
    function step(iter, pdn, pdnReports, res, iterJob) {
      let maxDeltaT = 0;
      if (prevRise && prevRise.length === res.layers.length && prevRise[0].length === res.layers[0].t.length) {
        const gr = res.grid, bf = res.board;
        let tMax = -Infinity, tMaxAt = null, tMaxLayer = -1;
        for (let l = 0; l < res.layers.length; l++) {
          const cur = res.layers[l].t, old = prevRise[l];
          let mx = -Infinity, at = null, sum = 0, cnt = 0;
          for (let c = 0; c < cur.length; c++) {
            if (!fin(cur[c]) || !fin(old[c])) continue;
            const d = Math.abs(cur[c] - old[c]);
            if (d > maxDeltaT) maxDeltaT = d;
            const mixed = omega * cur[c] + (1 - omega) * old[c];
            cur[c] = mixed;
            const w = bf ? bf[c] : 1;
            if (w > 0) { sum += mixed * w; cnt += w; }
            if (mixed > mx) { mx = mixed; at = c; }
          }
          const cx = at == null ? null : [gr.x0 + ((at % gr.nx) + .5) * gr.h, gr.y0 + (Math.floor(at / gr.nx) + .5) * gr.h];
          res.layers[l].max = mx === -Infinity ? 0 : mx;
          res.layers[l].maxAt = cx;
          res.layers[l].mean = cnt ? sum / cnt : 0;
          if (mx > tMax) { tMax = mx; tMaxAt = cx; tMaxLayer = l; }
        }
        res.tMax = tMax === -Infinity ? 0 : tMax;
        res.tMaxAt = tMaxAt;
        res.tMaxLayer = tMaxLayer;
      } else {
        for (let l = 0; l < res.layers.length; l++) {
          const cur = res.layers[l].t;
          for (let c = 0; c < cur.length; c++) if (fin(cur[c]) && Math.abs(cur[c]) > maxDeltaT) maxDeltaT = Math.abs(cur[c]);
        }
      }
      const worstDrop = pdnReports.reduce((m, r) => Math.max(m, ...r.loads.map(l => l.drop || 0)), 0);
      const maxDeltaV = iter > 0 ? Math.abs(worstDrop - prevWorstDrop) : worstDrop;
      const pdnPowerW = iterJob.meta.sources.pdn + (iterJob.meta.sources.pdnSeries || 0);
      const maxTemp = S.ambient + res.tMax;
      history.push({iter: iter + 1, maxRise: r2(res.tMax), maxTemperature: r2(maxTemp), maxDeltaT: r4(maxDeltaT), pdnPowerW: r4(pdnPowerW), worstDropV: r4(worstDrop), maxDeltaV: r4(maxDeltaV)});
      tempField = {
        x0: res.grid.x0, y0: res.grid.y0, nx: res.grid.nx, ny: res.grid.ny, h: res.grid.h,
        T: res.layers.map(lay => {
          const abs = new Float32Array(lay.t.length);
          for (let c = 0; c < lay.t.length; c++) abs[c] = fin(lay.t[c]) ? S.ambient + lay.t[c] : S.ambient;
          return abs;
        })
      };
      prevRise = res.layers.map(l => Float32Array.from(l.t));
      prevWorstDrop = worstDrop;
      lastJob = iterJob; lastRes = res; lastPdn = pdn; lastPdnReports = pdnReports;
      if ((iter >= 1 && maxTemp > 350) || (iter >= 2 && maxDeltaT > lastDeltaT * 1.15 && maxTemp > 180)) {
        runaway = true;
        iterJob.meta.notes.push("Coupled electro-thermal iteration stopped: thermal runaway detected (peak " + r2(maxTemp) + " °C).");
        return {done: true, maxDeltaT};
      }
      lastDeltaT = maxDeltaT;
      if (iter >= 1 && maxDeltaT <= tolC && maxDeltaV <= tolV) { converged = true; return {done: true, maxDeltaT}; }
      return {done: false, maxDeltaT};
    }
    function finalize() {
      const coupled = {converged, runaway, iterations: history.length, tolC, maxDeltaT: history.length ? history[history.length - 1].maxDeltaT : 0, history};
      return {job: lastJob, result: lastRes, pdn: lastPdn, pdnReports: lastPdnReports, coupled, report: reported(lastJob, lastRes, {coupled})};
    }
    return {maxIter, getTempField: () => tempField, buildIterJob, step, finalize, reported};
  }
  // Every temperature map, for a page's worker (WaffleJobHost) and for here and now (MCP, tests). Coupled, it iterates
  //   T^(k)(x,y,l) -> PDN with spatial ρ(T) -> I²R + implicit Norton two-resistor model -> Thermal -> T^(k+1)
  function* mapRun({doc, defs, setup, opts = {}}) {
    const S = normalize(setup ?? read(doc)), coupled = !!(opts.coupled || S.coupled);
    const state = createMapState(doc, defs, S, opts), plan = S.includePDN ? planPdn(doc, defs, opts) : null;
    const rounds = coupled ? state.maxIter : 1, total = (plan?.solves || 0) + 1;
    let done = 0;
    for (let iter = 0; iter < rounds; iter++) {
      // How many rounds a coupled map takes is not known, so it has no total.
      const tell = label => ({progress: coupled ? {label: "Iteration " + (iter + 1) + " of " + rounds + ", " + label} : {label, done: done++, total}});
      const pdn = plan ? yield* solvePdn(plan, state.getTempField(), tell, coupled) : {out: [], reports: [], notes: [], failed: []};
      const iterJob = state.buildIterJob(pdn);
      // No heat is not a cool board: nothing is known of its temperatures.
      if (!(heatOf(iterJob.meta.sources) > 0) && !S.sinks.some(k => k.mode === "fixed" && k.rise)) throw Object.assign(Error(["No heat source: give parts a \"Power Dissipation\" parameter (W) or a value in the panel, or include the PDN analyser's losses.", ...pdn.notes].join(" ")), {noHeat: pdn.notes});
      yield tell("temperatures");
      const res = yield* WaffleCopperSolver.step("thermal.solve", iterJob);
      if (!coupled) return {job: iterJob, result: res, report: state.reported(iterJob, res)};
      if (state.step(iter, pdn.out, pdn.reports, res, iterJob).done) break;
    }
    return state.finalize();
  }
  const J = globalThis.WaffleJobs;
  J.work({id: "thermal.solve", owner: "thermal", compute: (j, progress) => core().compute(j, progress)});
  // The worker of a map solves the PDN too.
  J.kind({id: "thermal.map", owner: "thermal", name: "analysis", record: "analysis", run: mapRun, worker: Object.freeze({
    source: () => ['"use strict";', WaffleCopperSolver.coreFactory, WafflePDN.coreFactory, WaffleThermalCore, WaffleCopperSolver.serve,
      'const raster = WaffleCopperRasterCore();\nWaffleSolverServe(self, {"pdn.solve": WafflePDNCore(raster), "thermal.solve": WaffleThermalCore(raster)});'].join("\n"),
    file: "packages/thermal/thermal-worker.js"})});
  const analyze = (doc, defs, setup, opts) => J.runNow("thermal.map", {doc, defs, setup, opts});
  // MCP thermal_analyze (read-only).
  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p), saved = read(doc);
    const setup = normalize({...saved, ...(a.ambient != null ? {ambient: a.ambient} : {}), ...(a.air ? {air: a.air} : {}), ...(a.h_top != null || a.h_bottom != null ? {air: "custom", hTop: a.h_top ?? saved.hTop, hBottom: a.h_bottom ?? saved.hBottom} : {}),
      ...(a.edge ? {edge: a.edge} : {}), ...(a.pitch != null ? {pitch: a.pitch} : {}), ...(a.max_nodes != null ? {maxNodes: a.max_nodes} : {}), ...(a.include_pdn != null ? {includePDN: !!a.include_pdn} : a.setups ? {includePDN: true} : {}),
      ...(a.coupled != null ? {coupled: !!a.coupled} : {}), ...(a.max_iter != null ? {maxCoupledIter: a.max_iter} : {}),
      ...(a.power && typeof a.power === "object" ? {power: {...saved.power, ...a.power}} : {}), ...(a.packages && typeof a.packages === "object" ? {packages: {...saved.packages, ...a.packages}} : {}),
      ...(Array.isArray(a.heatsinks) ? {sinks: [...saved.sinks, ...a.heatsinks]} : {})});
    if (a.spice_losses != null) normalizeSpiceLosses(a.spice_losses, {strict: true});
    const P = globalThis.WafflePDN, assumed = [], pdnSetup = a.setups && {...P.read(doc), nets: P.setupsOf(a.setups, net => { assumed.push(net); return P.NET_DEFAULTS.voltage; })};
    let R;
    try { R = analyze(doc, defs, setup, {project: p, count: a.max_hotspots ?? 10, ...(pdnSetup ? {pdnSetup} : {}), ...(a.spice_losses != null ? {spiceLosses: a.spice_losses} : {})}).report; }
    catch (e) {
      if (!e.noHeat) throw e;
      R = {summary: null, layers: [], hotspots: [], parts: [], boundaries: null, assumptions: [], notes: ["Not solved, the temperatures are unknown: the board has no heat source. Pass power (watts by designator), setups (as pdn_analyze takes them) or, on the MCP server, spice_losses, give parts a \"Power Dissipation\" parameter (W), or save a PDN analyser setup and leave include_pdn on.", ...e.noHeat]};
    }
    return {document_id: doc.id, variant: Waffle.variants.nameOf(p), estimate: true, solved: !!R.summary, units: {length: "mm", temperature: "°C", rise: "°C above ambient", power: "W", h: "W/m²·K", theta: "°C/W"},
      model: setup.coupled
        ? "ESTIMATE. Coupled electro-thermal steady-state iteration (spatial ρ(T) PDN ↔ 2D/3D finite-volume thermal grid + two-resistor Tj package model)."
        : "ESTIMATE. Steady-state 2D finite-volume grid per copper layer with through-plane coupling, via-barrel I²R and two-resistor component junction temperature (Tj) model.",
      summary: R.summary, layers: R.layers, hotspots: R.hotspots, parts: R.parts.slice(0, a.max_parts ?? 50), boundaries: R.boundaries, copper_mm: Object.fromEntries(stack(doc, defs, setup).layers.map(l => [l.key, l.t])), ...(R.coupled ? {coupled: R.coupled} : {}), assumptions: R.assumptions, notes: [...assumed.map(net => P.assumedNote(net)), ...R.notes], setup};
  }

  // ---------------------------------------------------------------- colour ramps (sequential, one hue)
  // Orange, light to dark on light canvases and dark to light on dark ones, so the lowest rise
  // recedes into the canvas. Lightness is monotonic (OKLCH L 0.93 → 0.38 and 0.30 → 0.92), so the
  // order reads without colour vision; the readout and legend carry the numbers.
  const RAMP_LIGHT = [[253, 236, 222], [252, 214, 186], [249, 186, 145], [244, 155, 103], [235, 122, 65], [216, 92, 36], [184, 69, 22], [147, 52, 15], [110, 38, 10]];
  const RAMP_DARK = [[70, 30, 12], [104, 42, 14], [140, 55, 17], [178, 70, 22], [214, 92, 36], [236, 124, 66], [246, 160, 110], [251, 197, 160], [254, 230, 210]];
  // Same interpolation and legend as PDN. A missing dark argument stays on the dark theme; a provided falsy value selects light.
  const lightRamp = globalThis.WaffleCopperSolver.paletteRamp(RAMP_LIGHT);
  const darkRamp = globalThis.WaffleCopperSolver.paletteRamp(RAMP_DARK);
  const palette = (dark = true) => dark ? darkRamp : lightRamp;
  const ramp = (t, dark) => palette(dark).ramp(t);
  const rgb = (t, dark) => palette(dark).rgb(t);
  const gradient = (dark, dir) => palette(dark).gradient(dir);

  return Object.freeze({VERSION, DEFAULTS, AIR, K_CU, ASSUMPTIONS, normalize, normalizeSpiceLosses, read, write, material, stack, powers, parsePower, packageModel, solveJunction, job, depositPDN, solve, report, hotspots, sample, analyze, headless,
    ramp, rgb, gradient, RAMP_LIGHT, RAMP_DARK, core: () => core()});
})();
