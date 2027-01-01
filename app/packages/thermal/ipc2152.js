"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
if (!globalThis.WaffleCopperSolver && typeof require === "function") require("../../shared/geometry-graphics/copper-solver.js");
// IPC-2152 conductor current capacity: the chart curve fits, the Brooks & Adam closed forms, IPC-2221
// for comparison, plated-via capacity, and the "Current Capacity" design rule and check
// (Tools › Thermal › Current capacity check, Design › Design rules › Current Capacity, MCP current_capacity_check).
//
// Models and sources (read the limits before trusting a number)
//  * IPC-2152 (2009) "Standard for Determining Current Carrying Capacity in Printed Board Design".
//    Its baseline is the universal chart (Figure 5-1): internal and external conductors in a
//    0.070 in (1.78 mm) polyimide test board, 3 oz copper, no planes, still air. It is applied to
//    both internal and external conductors (IPC-2152 notes that external conductors in still air
//    run cooler, so the chart is conservative for them). Modifier charts scale the cross-section
//    for copper weight, board thickness, a copper plane and its distance, and the board's
//    thermal conductivity.
//  * The chart and modifier curves are the published curve fits of G. Hunter's NinjaCalc
//    "Track Current (IPC-2152)" calculator (blog.mbedded.ninja, MIT licence), transcribed in
//    calculators.js and checked here against its published worked example (1 A, 40 °C, 1 oz,
//    1.6 mm board, plane at 1.6 mm, k 0.2 W/m·K: modifiers 0.903 · 1.092 · 0.602 · 1.032, area
//    3361 → 2058 µm², width 0.0588 mm; tests/ipc2152.cjs). The fits are valid for copper ½–3 oz,
//    board 0.72–2.36 mm, plane distance 0.144–2.40 mm and k 0.18–0.34 W/m·K; outside, the inputs
//    are clamped and a warning is returned. The chart data go up to about 30 A and 100 °C rise.
//  * Brooks & Adam, "Trace Currents and Temperatures Revisited" (2015), Table 3-1: closed-form fits
//    of the same IPC-2152 data, ΔT = K·I^a·W^b·Th^c (mil), separate for external and internal
//    traces (the coefficients KiCad's calculator uses). They agree with the chart within about
//    10–20 % and are offered as an alternative method.
//  * IPC-2221B §6.2 (Figure 6-4, the 1956 NBS data): I = k·ΔT^0.44·A^0.725, k 0.048 external,
//    0.024 internal. For comparison only.
//  * Vias: the plated barrel A = π·(d + t)·t (d the finished hole, t the plating) is treated as a
//    conductor of that cross-section on the baseline chart (no modifiers), following IPC-2152's
//    guidance that a via is a conductor of its plated cross-section. Short barrels are cooled by
//    the copper they join, so this is conservative; IPC-2221 external is the comparison.
// Not modelled: neighbouring heat sources (use the Temperature Rise Map, thermal.js), AC/pulsed
// currents (enter the RMS value), altitude, conformal coating, extra plating on outer layers
// (enter the finished thickness in the stack-up).
//
// API (DOM-free):
//   WaffleIPC2152.chartArea(I, dT) -> mil²     chartCurrent(A, dT)    chartRise(A, I)
//   WaffleIPC2152.modifiers({oz, current, board, plane, k}) -> {copper, board, plane, conductivity, total, warnings}
//   WaffleIPC2152.conductor({width?, current?, rise?, thickness, internal, board, plane, k, method}) -> solves the missing one
//   WaffleIPC2152.via({drill, plating, current?, rise?, method}) -> {area, current, rise, ...}
//   WaffleIPC2152.check(doc, defs, opts) -> {rows, violations, notes, summary}   (also MCP current_capacity_check)
//   Job "thermal.capacity" {doc, defs, opts, project}: the same check for WaffleJobHost (the panel)
//   WaffleIPC2152.drc(doc, defs, ctx)    -> the rules.js hook for the currentCapacity rule
// Units: mm, A, °C, W/m·K unless a name says mil.
globalThis.WaffleIPC2152 = (() => {
  const MIL = 0.0254, OZ_UM = 35;
  const METHODS = Object.freeze({ipc2152: "IPC-2152 chart with modifiers", brooksAdam: "IPC-2152 (Brooks & Adam fit)", ipc2221: "IPC-2221 (comparison)"});
  const RANGE = Object.freeze({oz: [0.5, 3], board: [0.72, 2.36], plane: [0.144, 2.40], k: [0.18, 0.34], current: 30, rise: 100});
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const r4 = v => fin(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;

  // ---------------------------------------------------------------- IPC-2152 chart fits (NinjaCalc)
  // Universal chart (Figure 5-1): unadjusted cross-section in mil² for I (A) at a rise dT (°C).
  const chartArea = (I, dT) => Math.pow(I / (0.089710902134 * Math.pow(dT, 0.39379253898)), 1 / (0.50382053698 * Math.pow(dT, 0.038495772461)));
  // Copper-weight modifier: a polynomial in copper weight (oz, columns) and current (A, rows).
  const CU = [[0.98453567795, -0.22281787548, 0.20061423196, -0.041541116264],
    [-0.01657194921, 0.00017520059279, -0.0050615234096, 0.002281483634],
    [0.00088711317661, 0.0013631745743, -0.0002237330971, -0.00010974218613],
    [-6.6729255031e-6, -0.00014976736827, 5.8082340133e-5, -2.4728159584e-6],
    [-7.9576264561e-7, 5.5788354958e-6, -2.4912026388e-6, 2.4000295954e-7],
    [1.6619678738e-8, -7.1122635445e-8, 3.3800191741e-8, -3.9797591878e-9]];
  function copperMod(oz, I) {
    let s = 0;
    const x = clamp(oz, RANGE.oz[0], RANGE.oz[1]), i = clamp(I, 0, RANGE.current);
    for (let r = 0; r < 6; r++) for (let c = 0; c < 4; c++) s += CU[r][c] * Math.pow(x, c) * Math.pow(i, r);
    return s;
  }
  const boardMod = mm => 24.929779905 * Math.pow(clamp(mm, RANGE.board[0], RANGE.board[1]) / MIL, -0.75501997929);
  // A plane at distance d (mm) under or over the conductor; none (null, 0) leaves 1.
  const planeMod = mm => mm > 0 ? Math.min(1, 0.0031298662911 * clamp(mm, RANGE.plane[0], RANGE.plane[1]) / MIL + 0.40450883823) : 1;
  // Board thermal conductivity, W/m·K (the fit takes BTU/(h·ft·°F)).
  const condMod = k => -1.4210148167 * clamp(k, RANGE.k[0], RANGE.k[1]) * 0.577789 + 1.1958174134;
  function modifiers({oz = 1, current = 1, board = 1.6, plane = 0, k = 0.2} = {}) {
    const warnings = [], length = (mm, digits, style) => Waffle.units.length(mm, digits, style);
    if (oz < RANGE.oz[0] - 1e-9 || oz > RANGE.oz[1] + 1e-9) warnings.push("The copper-weight fit covers ½ to 3 oz; " + r4(oz) + " oz was clamped.");
    if (board < RANGE.board[0] - 1e-9 || board > RANGE.board[1] + 1e-9) warnings.push(["The board-thickness fit covers ", length(RANGE.board[0], 4, "#"), " to ", RANGE.board[1], "; ", board, " was clamped."]);
    if (plane > 0 && (plane < RANGE.plane[0] - 1e-9 || plane > RANGE.plane[1] + 1e-9)) warnings.push(["The plane-distance fit covers ", length(RANGE.plane[0], 4, "#"), " to ", length(RANGE.plane[1], 2, "0"), "; ", plane, " was clamped."]);
    if (k < RANGE.k[0] - 1e-9 || k > RANGE.k[1] + 1e-9) warnings.push("The conductivity fit covers 0.18 to 0.34 W/m·K; " + r4(k) + " was clamped.");
    const m = {copper: copperMod(oz, current), board: boardMod(board), plane: planeMod(plane), conductivity: condMod(k)};
    m.total = m.copper * m.board * m.plane * m.conductivity;
    m.warnings = warnings;
    return m;
  }
  // Monotone bisection in log space: f increasing in x on [lo, hi]; returns x with f(x) = target.
  function solveUp(f, target, lo, hi) {
    let a = Math.log(lo), b = Math.log(hi);
    if (!(f(lo) < target)) return lo;
    if (!(f(hi) > target)) return hi;
    for (let i = 0; i < 80; i++) { const m = (a + b) / 2; if (f(Math.exp(m)) < target) a = m; else b = m; }
    return Math.exp((a + b) / 2);
  }
  // Inverses of the bare chart (no modifiers).
  const chartCurrent = (A, dT) => solveUp(I => chartArea(I, dT), A, 1e-6, 1e4);
  const chartRise = (A, I) => solveUp(dT => -chartArea(I, dT), -A, 1e-4, 1e4);

  // ---------------------------------------------------------------- Brooks & Adam (2015) and IPC-2221
  const BA = {external: {K: 215.3, a: 2.0, b: -1.15, c: -1.0},
    internal: [[0.689, {K: 120.0, a: 2.0, b: -1.10, c: -1.52}], [1.378, {K: 200.0, a: 1.9, b: -1.10, c: -1.52}],
      [2.756, {K: 300.0, a: 2.0, b: -1.15, c: -1.52}], [4.134, {K: 262.5, a: 1.9, b: -1.15, c: -1.52}]]};
  function baCoeff(internal, thMil) {
    if (!internal) return BA.external;
    const w = BA.internal;
    for (let i = 0; i < w.length - 1; i++) if (thMil < (w[i][0] + w[i + 1][0]) / 2) return w[i][1];
    return w.at(-1)[1];
  }
  const brooksAdam = Object.freeze({
    rise: (wMil, I, thMil, internal) => { const k = baCoeff(internal, thMil); return k.K * Math.pow(I, k.a) * Math.pow(wMil, k.b) * Math.pow(thMil, k.c); },
    width: (I, dT, thMil, internal) => { const k = baCoeff(internal, thMil); return Math.pow(dT / (k.K * Math.pow(I, k.a) * Math.pow(thMil, k.c)), 1 / k.b); },
    current: (wMil, dT, thMil, internal) => { const k = baCoeff(internal, thMil); return Math.pow(dT / (k.K * Math.pow(wMil, k.b) * Math.pow(thMil, k.c)), 1 / k.a); }
  });
  // mil² current lives on WaffleCopperSolver. Area and rise keep using that same k.
  const kOf = internal => globalThis.WaffleCopperSolver.ipc2221K(internal);
  const ipc2221 = Object.freeze({
    area: (I, dT, internal) => Math.pow(I / (kOf(internal) * Math.pow(dT, 0.44)), 1 / 0.725),
    current: (aMil2, dT, internal) => globalThis.WaffleCopperSolver.ipc2221Current(aMil2, dT, internal),
    rise: (aMil2, I, internal) => Math.pow(I / (kOf(internal) * Math.pow(aMil2, 0.725)), 1 / 0.44)
  });

  // ---------------------------------------------------------------- conductor and via
  // o: {width (mm), current (A), rise (°C): exactly one missing (null), thickness (mm), internal,
  //     board (mm), plane (mm, 0 = none), k (W/m·K), method}. Returns all three plus the others.
  function conductor(o) {
    const method = METHODS[o.method] ? o.method : "ipc2152", t = +o.thickness > 0 ? +o.thickness : OZ_UM / 1000, thMil = t / MIL, oz = t * 1000 / OZ_UM;
    const internal = !!o.internal, board = +o.board > 0 ? +o.board : 1.6, plane = +o.plane > 0 ? +o.plane : 0, k = +o.k > 0 ? +o.k : 0.2;
    let W = fin(o.width) && o.width > 0 ? o.width : null, I = fin(o.current) && o.current >= 0 ? o.current : null, dT = fin(o.rise) && o.rise > 0 ? o.rise : null;
    const missing = [W, I, dT].filter(v => v == null).length;
    if (missing !== 1) throw Error("Give two of width, current and temperature rise.");
    const warnings = [];
    let mods = null;
    const aMil = w => w * t / (MIL * MIL);
    if (method === "ipc2152") {
      const mFor = cur => modifiers({oz, current: cur, board, plane, k});
      if (W == null) { mods = mFor(I); W = chartArea(I, dT) * mods.total * MIL * MIL / t; }
      else if (I == null) { I = solveUp(c => chartArea(c, dT) * mFor(c).total, aMil(W), 1e-6, 1e4); mods = mFor(I); }
      else { mods = mFor(I); dT = solveUp(d => -chartArea(I, d) * mods.total, -aMil(W), 1e-4, 1e4); }
      if (mods.copper <= 0) warnings.push("The copper-weight modifier fit is out of range at this current.");
      warnings.push(...mods.warnings);
    } else if (method === "brooksAdam") {
      if (W == null) W = brooksAdam.width(I, dT, thMil, internal) * MIL;
      else if (I == null) I = brooksAdam.current(W / MIL, dT, thMil, internal);
      else dT = brooksAdam.rise(W / MIL, I, thMil, internal);
    } else {
      if (W == null) W = ipc2221.area(I, dT, internal) * MIL * MIL / t;
      else if (I == null) I = ipc2221.current(aMil(W), dT, internal);
      else dT = ipc2221.rise(aMil(W), I, internal);
    }
    if (I > RANGE.current || dT > RANGE.rise) warnings.push("Outside the IPC-2152 test data (up to 30 A and 100 °C rise).");
    return {method, width: W, current: I, rise: dT, area: W * t, thickness: t, internal, modifiers: mods ? {copper: mods.copper, board: mods.board, plane: mods.plane, conductivity: mods.conductivity, total: mods.total} : null, warnings};
  }
  // All three methods side by side, solving for the same unknown.
  function compare(o) {
    const out = {};
    for (const m of Object.keys(METHODS)) { try { out[m] = conductor({...o, method: m}); } catch (e) { out[m] = {error: e.message}; } }
    return out;
  }
  const barrelArea = (drill, plating) => globalThis.WaffleCopperSolver.core.platedBarrelArea(drill, plating);
  // o: {drill (mm), plating (mm), current?, rise?, method}: capacity at the rise and/or the rise at the current.
  function via(o) {
    const d = +o.drill > 0 ? +o.drill : .3, t = +o.plating > 0 ? +o.plating : .025, A = barrelArea(d, t), aMil = A / (MIL * MIL);
    const method = o.method === "ipc2221" ? "ipc2221" : "ipc2152", rise = fin(o.rise) && o.rise > 0 ? o.rise : null, I = fin(o.current) && o.current >= 0 ? o.current : null;
    const cap = dT => method === "ipc2221" ? ipc2221.current(aMil, dT, false) : chartCurrent(aMil, dT);
    const riseAt = cur => !(cur > 0) ? 0 : method === "ipc2221" ? ipc2221.rise(aMil, cur, false) : chartRise(aMil, cur);
    return {method, area: A, drill: d, plating: t, current: rise != null ? cap(rise) : null, rise: I != null ? riseAt(I) : null,
      basis: method === "ipc2221" ? "IPC-2221 external conductor of the barrel cross-section" : "IPC-2152 baseline chart for the barrel cross-section (no modifiers)"};
  }

  // ---------------------------------------------------------------- board context
  const COPPER_KEY = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const world = (p, parent) => globalThis.Waffle?.world ? Waffle.world(p, parent) : [p[0] + parent.x, p[1] + parent.y];
  // Copper layers with z, thickness, internal flag, and the distance to the nearest plane.
  function layersOf(doc, defs) {
    const S = globalThis.WaffleStackup, out = new Map();
    let board = 1.6;
    try {
      if (S?.get) {
        const st = S.get(doc, defs), list = st.layers;
        let z = 0;
        const cu = [];
        for (const l of list) { const t = +l.thickness || 0; if (S.isCopper(l) && l.key) cu.push({key: l.key, t: t || .035, z: z + (t || .035) / 2, type: l.type}); z += t; }
        board = z || 1.6;
        cu.forEach((l, i) => out.set(l.key, {...l, internal: i > 0 && i < cu.length - 1}));
      }
    } catch { /* default two layers below */ }
    if (!out.size) { out.set("Top", {key: "Top", t: .035, z: 0, type: "Signal", internal: false}); out.set("Bottom", {key: "Bottom", t: .035, z: board, type: "Signal", internal: false}); }
    // Planes: Plane layers, and copper layers that carry heat-spreading copper (poured regions or unpoured active polygons).
    const solid = new Set([...out.values()].filter(l => l.type === "Plane").map(l => l.key));
    const evaluated = WaffleCopper.evaluated(doc), P = globalThis.WafflePCBPours, areaByLayer = new Map();
    const addArea = (k, a) => { if (a > 0 && out.has(k)) areaByLayer.set(k, (areaByLayer.get(k) || 0) + a); };
    const ringArea = q => { let a = 0; for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) a += q[j] * q[i + 1] - q[i] * q[j + 1]; return Math.abs(a) / 2; };
    const polyArea = pts => { if (!Array.isArray(pts) || pts.length < 3) return 0; let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1]; return Math.abs(a) / 2; };
    for (const r of WaffleCopper.regions(doc)) {
      if (!out.has(r.layer)) continue;
      let a = 0;
      if (P?.contours) {
        try {
          const rings = P.contours(r);
          if (rings?.length) { a = ringArea(rings[0]); for (let k = 1; k < rings.length; k++) a -= ringArea(rings[k]); a = Math.max(0, a); }
        } catch { /* silent: probe */ a = r.bounds ? (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1]) : 0; }
      } else a = r.bounds ? (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1]) : 0;
      addArea(r.layer, a);
    }
    for (const i of doc.items || []) {
      if (i.kind === "polygon" && !i.cutout && !i.shelved && !i.keepout && !evaluated.has(i.id) && out.has(i.layer)) addArea(i.layer, polyArea(i.points));
    }
    const outlineArea = polyArea(doc.outline), minPlaneArea = outlineArea > 0 ? Math.min(4, outlineArea * 0.05) : 4;
    for (const [k, a] of areaByLayer) if (a >= minPlaneArea) solid.add(k);
    for (const l of out.values()) {
      let best = 0;
      for (const k of solid) if (k !== l.key) { const d = Math.abs(out.get(k).z - l.z); if (d > 0 && (!best || d < best)) best = d; }
      l.plane = best;
    }
    return {layers: out, board};
  }
  // Precompute max class current per net once per collect() so requiredCurrent is O(1) instead of O(netClassMembers).
  function classCurrentMap(set) {
    if (!set?.netClasses || !set?.classCurrents) return null;
    const map = new Map();
    for (const [cls, members] of Object.entries(set.netClasses)) {
      const cur = +set.classCurrents[cls];
      if (!(cur > 0) || !Array.isArray(members)) continue;
      for (let i = 0; i < members.length; i++) {
        const net = members[i];
        if (cur > (map.get(net) || 0)) map.set(net, cur);
      }
    }
    return map;
  }
  // Required current of a net: the rule's own current, else Net currents, else the largest Class current.
  function requiredCurrent(set, rule, net, classMap) {
    if (rule && +rule.current > 0) return +rule.current;
    if (!net || !set) return 0;
    if (own(set.netCurrents, net) && +set.netCurrents[net] > 0) return +set.netCurrents[net];
    if (classMap !== undefined) return classMap ? (classMap.get(net) || 0) : 0;
    let best = 0;
    for (const [cls, members] of Object.entries(set.netClasses || {})) if (Array.isArray(members) && members.includes(net) && +set.classCurrents?.[cls] > best) best = +set.classCurrents[cls];
    return best;
  }
  const fmtA = v => !fin(v) ? "—" : Math.abs(v) < 1 ? (v * 1000).toFixed(0) + " mA" : v.toFixed(2) + " A";
  const fmtT = v => !fin(v) ? "—" : v >= 1000 ? "> 1000 °C" : v.toFixed(1) + " °C";
  const layerName = k => k === "Top" ? "Top Layer" : k === "Bottom" ? "Bottom Layer" : k;

  // ---------------------------------------------------------------- PDN currents
  // Per-object currents from the PDN Analyzer setups saved with the board (doc.pdn): tracks
  // (max |I| over their pieces; wide tracks on the grid: J·w·t sampled along the centreline) and
  // vias (barrel current). Each is the worst case across every rail on/off combination: each rail
  // alone, the signed sum of all rails (together: true; WafflePDN.currentsOf), and for any shared
  // copper group with opposing rails, the worst partial-rail subset (partial: true):
  //   max_{s_k in {0, 1}} |sum s_k * I_k| = max(sum_{I_k > 0} I_k, sum_{I_k < 0} (-I_k))
  // computed on 1D chain pieces, per via barrel section, and along wide-track axes (tx, ty).
  // In a regulator cascade, each rail's basis flow models its own non-derived loads plus ancestor
  // regulator KCL draws so the basis flows partition the all-on current with zero double-counting.
  // Cached per board. With a journal's versions of the board and of all it
  // reads (other documents, project, library), the key is those versions with the items array and
  // defs, and a hit builds nothing. The journal is the caller's (opts.journal: the one the DRC engine
  // reads, the change journal on the main thread or the board mirror's in the DRC worker), else the change
  // journal. The versions are coarse: any recorded change, even to a record no solve reads, forces a
  // solve. Without them (an edit pending, a drag, a board outside the journal's project), the key is
  // the solver jobs themselves (WafflePDN.job: every input of the solve and of the per-object mapping
  // below), hashed by two independent 32-bit hashes into a 64-bit key. Either way no board edit can
  // leave a stale entry.
  const pdnCache = new WeakMap();
  function fingerprint(jobs) {
    const s = JSON.stringify(jobs, (k, v) => ArrayBuffer.isView(v) ? Array.from(v) : v);
    let a = 2166136261, b = 5381;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; }
    return (a >>> 0) + ":" + (b >>> 0) + ":" + s.length;
  }
  function journalStamp(doc, journal) {
    const host = globalThis.WaffleNavHost;
    if (host?.doc?.() === doc && host.drag?.()?.before) return null;
    const v = (journal ?? globalThis.WaffleJournal)?.documentVersions?.(doc, undefined, true);
    return v ? Object.values(v).join("/") : null;
  }
  // Worst-case partial-rail subset current across mutually disjoint basis solves on the same copper
  // mesh: max(sum_{I_k > 0} I_k, sum_{I_k < 0} (-I_k)) for 1D chains, 2D wide tracks projected along
  // their segment unit axis (tx, ty), and via barrel sections. Only reports a subset when >= 2 rails
  // align against at least one opposing rail (single rails and all-on are already recorded).
  function readSubset(parts, lines, tMap, put, out) {
    const res0 = parts[0].res, m0 = res0.meta, ids = m0.ids, ch0 = res0.chain, jobNets = m0.nets || [m0.net];
    const vals = new Float64Array(parts.length);
    const evalSubset = (v, minBest = 0) => {
      let pos = 0, neg = 0;
      for (let p = 0; p < parts.length; p++) { const x = v[p]; if (x > 0) pos += x; else if (x < 0) neg -= x; }
      const winPos = pos >= neg, best = winPos ? pos : neg, opp = winPos ? neg : pos;
      if (!(best > minBest)) return null;
      const tol = best * 1e-4;
      if (!(opp > tol)) return null;
      let cnt = 0;
      const rails = [];
      for (let p = 0; p < parts.length; p++) {
        if ((winPos ? v[p] : -v[p]) > tol) {
          cnt++;
          for (const r of parts[p].rails) if (r?.net && !rails.includes(r.net)) rails.push(r.net);
        }
      }
      return cnt >= 2 ? {best, rails} : null;
    };
    for (let k = 0; k < ch0.n; k++) {
      for (let p = 0; p < parts.length; p++) { const cur = parts[p].sign * parts[p].res.chain.i[k]; vals[p] = cur === cur ? cur : 0; }
      const hit = evalSubset(vals);
      if (hit) {
        put(out.tracks, ids.tracks[ch0.track[k]], {current: hit.best, at: [(ch0.geo[4 * k] + ch0.geo[4 * k + 2]) / 2, (ch0.geo[4 * k + 1] + ch0.geo[4 * k + 3]) / 2],
          net: res0.layers[ch0.layer[k]]?.net || m0.net, partial: true, rails: hit.rails});
      }
    }
    const wide = new Set(), trackIndex = new Map(ids.tracks.map((id, k) => [id, k]));
    for (let k = 0; k < ch0.n; k++) wide.add(ch0.track[k]);
    for (const it of lines) {
      if (!jobNets.includes(it.net)) continue;
      const k = trackIndex.get(it.id) ?? -1;
      if (k < 0 || wide.has(k)) continue;
      const li = res0.layers.findIndex(l => l.key === it.layer && (!l.net || l.net === it.net)), g0 = li >= 0 ? res0.layers[li].grid : null;
      if (!g0) continue;
      const grids = parts.map(p => p.res.layers[li]?.grid), t = tMap.get(it.layer) || .035;
      let bestHit = null, bestAt = null;
      for (let s = 1; s < it.points.length; s++) {
        const a = it.points[s - 1], b = it.points[s], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
        if (!(L > 1e-9)) continue;
        const tx = dx / L, ty = dy / L, n2 = Math.max(2, Math.ceil(L / g0.h));
        for (let q = 1; q < n2; q++) {
          const x = a[0] + dx * q / n2, y = a[1] + dy * q / n2, ix = Math.floor((x - g0.x0) / g0.h), iy = Math.floor((y - g0.y0) / g0.h);
          if (ix < 0 || iy < 0 || ix >= g0.nx || iy >= g0.ny) continue;
          const c = iy * g0.nx + ix;
          for (let p = 0; p < parts.length; p++) {
            const g = grids[p];
            vals[p] = g?.jx && g?.jy && g.u[c] === g.u[c] ? parts[p].sign * (g.jx[c] * tx + g.jy[c] * ty) : 0;
          }
          const hit = evalSubset(vals, bestHit ? bestHit.best : 0);
          if (hit) { bestHit = hit; bestAt = [x, y]; }
        }
      }
      if (bestHit) put(out.tracks, it.id, {current: bestHit.best * it.width * t, at: bestAt, net: it.net, sampled: true, partial: true, rails: bestHit.rails});
    }
    res0.pads.forEach((pad0, k) => {
      const id = ids.pads[k];
      if (!id?.via || !pad0.sections.length) return;
      for (let q = 0; q < pad0.sections.length; q++) {
        for (let p = 0; p < parts.length; p++) { const cur = parts[p].sign * parts[p].res.pads[k].sections[q].i; vals[p] = cur === cur ? cur : 0; }
        const hit = evalSubset(vals);
        if (hit) put(out.vias, id.key, {current: hit.best, at: id.at, net: id.net || m0.net, partial: true, rails: hit.rails});
      }
    });
  }
  // A job's body: it reads the board before the first solve, so an edit during it changes nothing in the answer.
  function* currentsRun({doc, defs, opts = {}}) {
    const P = globalThis.WafflePDN;
    const out = {tracks: new Map(), vias: new Map(), nets: new Set(), notes: [], failed: [], left: [], ran: false};
    if (!P) { out.notes.push("PDN currents need the PDN analyser module."); return out; }
    const stamp = journalStamp(doc, opts.journal), hit = !opts.fresh && pdnCache.get(doc);
    if (stamp && hit?.stamp === stamp && hit.items === doc.items && hit.defs === defs) return hit.out;
    const saved = P.read(doc), setup = saved.nets.filter(n => n.enabled);
    const lost = (n, reason) => { out.failed.push({net: n.net || "(no net)", reason}); out.notes.push("PDN " + n.net + ": " + reason); };
    for (const n of setup) if (!n.net) lost(n, "Choose the power net.");
    const plan = P.prepareSystem(doc, defs, saved, {project: opts.project, autoUpstream: true, currents: true, byRail: true, onFail: (n, e) => lost(n, e.message)}), all = P.currentsOf(plan, {byRail: true});
    // A rail that feeds no other reuses its basis jobs from the plan, solved once.
    const rails = setup.flatMap(n => {
      const s = plan?.supplyJobs.get(n.id), r = plan?.returnJobs.find(x => x.rails.some(y => y.id === n.id)), feeds = s?.loads.some(l => l.derivedFrom);
      if (!s) return [];
      const alone = which => { try { return P.job(doc, defs, n, saved, which, {project: opts.project}); } catch (e) { return e.message; } };
      const rf = r?.railFlows?.find(f => f.rail?.id === n.id);
      return [{rail: n, jobs: [feeds ? alone("supply") : s.job, r && (r.railFlows ? rf?.job || null : alone("return"))]}];
    });
    const jobs = [...rails.map(r => r.jobs), all.jobs.filter(j => !rails.some(r => r.jobs.includes(j)))];
    const fp = stamp ? null : fingerprint([saved, out.failed, jobs]);
    if (fp && hit?.fp === fp) return hit.out;
    const entry = {stamp, items: doc.items, defs, fp, out};
    if (!setup.length) { out.notes.push("No PDN analyser setup is saved with this board (Tools › PDN analyser…), so there are no analysed currents."); pdnCache.set(doc, entry); return out; }
    const put = (map, id, v) => { const p = map.get(id); if (!p || v.current > p.current * (v.together || v.partial ? 1 + 1e-6 : 1)) map.set(id, v); };
    const tMap = new Map(P.copperStack(doc, defs).map(l => [l.key, l.t]));
    const nets = new Set(jobs.flat().flatMap(j => j?.meta?.nets || (j?.meta?.net ? [j.meta.net] : []))), lines = (doc.items || []).filter(it => it.kind === "track" && nets.has(it.net) && !it.fill && Array.isArray(it.points))
      .map(({id, net, layer, width, points}) => ({id, net, layer: layer || "Top", width, points: points.map(p => [p[0], p[1]])}));
    // The jobs built for the key are the ones solved: a rail whose supply job fails is named (failed)
    // and adds no current, a return job that fails is skipped. A job that could not be built is its error.
    const total = jobs.flat().filter(j => j?.meta).length;
    let done = 0;
    const solve = function* (j) {
      if (!j?.meta) return j;
      yield {progress: {label: j.meta.net, done: done++, total}};
      try { return yield* WaffleCopperSolver.step("pdn.solve", j); } catch (e) { return e.message; }
    };
    const read = (res, set) => {
      out.ran = true;
      const m = res.meta, ids = m.ids, ch = res.chain, jobNets = m.nets || [m.net];
      for (const n of jobNets) if (n) out.nets.add(n);
      for (let k = 0; k < ch.n; k++) {
        const cur = Math.abs(ch.i[k]);
        if (!(cur === cur)) continue;
        put(out.tracks, ids.tracks[ch.track[k]], {current: cur, at: [(ch.geo[4 * k] + ch.geo[4 * k + 2]) / 2, (ch.geo[4 * k + 1] + ch.geo[4 * k + 3]) / 2], net: res.layers[ch.layer[k]]?.net || m.net, ...set});
      }
      // Wide tracks (on the grid): sample J along the centreline.
      const wide = new Set(), trackIndex = new Map(ids.tracks.map((id, k) => [id, k]));
      for (let k = 0; k < ch.n; k++) wide.add(ch.track[k]);
      for (const it of lines) {
        if (!jobNets.includes(it.net)) continue;
        const k = trackIndex.get(it.id) ?? -1;
        if (k < 0 || wide.has(k)) continue;
        const li = res.layers.findIndex(l => l.key === it.layer && (!l.net || l.net === it.net)), g = li >= 0 ? res.layers[li].grid : null;
        if (!g) continue;
        const t = tMap.get(it.layer) || .035;
        let best = 0, at = null;
        for (let s = 1; s < it.points.length; s++) {
          const a = it.points[s - 1], b = it.points[s], L = Math.hypot(b[0] - a[0], b[1] - a[1]), n2 = Math.max(2, Math.ceil(L / g.h));
          for (let q = 1; q < n2; q++) {
            const x = a[0] + (b[0] - a[0]) * q / n2, y = a[1] + (b[1] - a[1]) * q / n2, ix = Math.floor((x - g.x0) / g.h), iy = Math.floor((y - g.y0) / g.h);
            if (ix < 0 || iy < 0 || ix >= g.nx || iy >= g.ny) continue;
            const j = g.j[iy * g.nx + ix];
            if (j > best) { best = j; at = [x, y]; }
          }
        }
        if (at) put(out.tracks, it.id, {current: best * it.width * t, at, net: it.net, sampled: true, ...set});
      }
      res.pads.forEach((p, k) => { const id = ids.pads[k]; if (id?.via && p.sections.length) put(out.vias, id.key, {current: Math.abs(p.i), at: id.at, net: id.net || m.net, ...set}); });
    };
    let refused = false; // the solver refused a supply: the rails together carry its current, so they are not used
    const together = new Set(all.jobs), single = new Map(); // return net -> the rails whose own return in it was solved: [{rail, whole}]
    for (const {rail, jobs: list} of [...rails, {jobs: jobs.at(-1)}]) {
      if (!rail && refused) break;
      for (const [k, j] of list.entries()) {
        const res = yield* solve(j), ok = !!res && typeof res !== "string";
        if (rail && !k && !ok) { lost(rail, res); refused = true; break; }
        if (ok) read(res, !rail && j.meta.which === "supply" ? {together: true} : undefined);
        if (ok && rail && k) single.set(j.meta.net, [...single.get(j.meta.net) || [], {rail, whole: !res.unreached.length}]);
        const field = together.has(j) ? all.add(j, ok ? res : null, out.notes, res) : null;
        if (field && field !== res) read(field, {together: true});
        const parts = field ? all.takeParts(j) : null;
        if (parts) readSubset(parts, lines, tMap, put, out);
      }
    }
    if (!refused) out.notes.push(...all.notes);
    // A return net without a sum is still checked for each rail that can be solved alone (alone: their nets).
    for (const {net, reason} of all.left) {
      const rails = single.get(net) || [], alone = [...new Set(rails.filter(x => x.whole).map(x => x.rail.net))];
      out.left.push({net, reason, ...(alone.length ? {alone} : {})});
      out.notes.push(alone.length ? "Return net " + net + " checked for single rails only (" + alone.join(", ") + "), not for all rails together: " + reason : P.returnNote(net, reason));
      out.notes.push(...rails.filter(x => !x.whole).map(x => P.cutNote([x.rail], net)));
    }
    pdnCache.set(doc, entry);
    return out;
  }
  const J = globalThis.WaffleJobs;
  J.kind({id: "thermal.currents", owner: "thermal", name: "analysis", record: "analysis", worker: globalThis.WafflePDN?.worker, run: currentsRun});
  const pdnCurrents = (doc, defs, opts) => J.runNow("thermal.currents", {doc, defs, opts});

  // ---------------------------------------------------------------- evaluation
  // Every conductor of the nets in scope against the allowable rise. ruleFor(o) returns the
  // parameters for an object ({maxRise, current, method, source, checkVias, checkPads, plating,
  // rule?}) or null. Reads all it needs of the board: rows that depend on the PDN's currents (pdn: there are some)
  // are finished by rowsOf(collected, currents), which reads the board no more.
  function collect(doc, defs, {ruleFor, set}) {
    const {layers, board} = layersOf(doc, defs), rows = [];
    let pdn = false;
    // A board has few distinct conductor inputs (width, layer, rule), so each is solved once.
    const solved = new Map(), solve = o => {
      const key = [o.width, o.current, o.rise, o.thickness, o.internal, o.board, o.plane, o.k, o.method].join();
      let r = solved.get(key);
      if (!r) solved.set(key, r = conductor(o));
      return r;
    };
    const regions = WaffleLayers.regionsOf(doc), classMap = classCurrentMap(set);
    const spanOf = key => { const i = key === "Top" ? 0 : key === "Bottom" ? 127 : +String(key).slice(6); return [i, i]; };
    // Adds make(current) for the current of the net, or the PDN's of this object when that is higher.
    const add = (r, net, kind, id, make) => {
      const req = r.source === "pdn" ? 0 : requiredCurrent(set, r, net, classMap);
      if (r.source === "rule") { if (req > 0) rows.push(make({current: req, basis: "required", at: null})); return; }
      pdn = true;
      rows.push(P => {
        const hit = (kind === "via" ? P.vias : P.tracks).get(id), an = hit?.current || 0, current = Math.max(req, an);
        return current > 0 ? make({current, ...(an >= req && an > 0 ? {basis: "pdn", together: !!hit.together, partial: !!hit.partial, ...(hit.rails ? {rails: hit.rails} : {})} : {basis: "required"}), at: hit?.at || null}) : null;
      });
    };
    // Tracks: per segment, the worst one is the row.
    for (const it of doc.items || []) {
      if (it.kind !== "track" || it.fill || !it.net || !(+it.width > 0) || it.keepout) continue;
      const {points} = it;
      if (!Array.isArray(points) || points.length < 2) continue;
      const key = it.layer || "Top", L = layers.get(key);
      if (!L) continue;
      const o = {id:it.id, item:it, kind:it.arc ? "arc" : "track", net:it.net, layer:key, span:spanOf(key), at:points[0]};
      const r = ruleFor(o);
      if (!r) continue;
      const {id, net} = it, width = +it.width, wire = {thickness: L.t, internal: L.internal, board, plane: L.plane, k: r.k ?? .2, method: r.method};
      const line = r.source === "rule" ? points : points.map(p => [p[0], p[1]]);
      add(r, net, "track", id, c => {
        const res = solve({width, rise: r.maxRise, ...wire}), rise = solve({width, current: c.current, ...wire}).rise;
        let at = c.at;
        if (!at) { let bi = 1, bl = -1; for (let s = 1; s < line.length; s++) { const a = line[s - 1], b = line[s], l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l > bl) { bl = l; bi = s; } } const a = line[bi - 1], b = line[bi]; at = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }
        return {kind: "track", id, net, layer: key, label: "Track (" + layerName(key) + ") " + net, width, thickness: L.t, internal: L.internal,
          current: c.current, basis: c.basis, together: c.together, partial: c.partial, ...(c.rails ? {rails: c.rails} : {}), allowed: res.current, rise, maxRise: r.maxRise, method: res.method, at, rule: r.rule || null, ok: c.current <= res.current * (1 + 1e-9)};
      });
    }
    // Vias, of the board and of a part: the barrel. key: how the PDN's currents name it. read: what makes a part's hole a via.
    const barrel = (it, part, net, at, key, read) => {
      const id = (part || it).id, o = {id, item:it, ...(part && {part, definition:defs?.get(part.def), component:part.ref}), kind:"via", net, layer:"Multi",
        span:WaffleLayers.spanHere(globalThis.WaffleRules?.kit.layerSpan(it, part, "via") ?? [0,127], it, part, doc, regions) ?? [0,127], at};
      const r = ruleFor(o);
      if (!r || r.checkVias === false) return;
      const drill = +it.drill || .3, plating = (+r.plating || 25) / 1000, label = "Via " + (part ? "of " + (part.ref || part.id) + " " : "") + net;
      add(r, net, "via", key, c => {
        const v = via({drill, plating, rise: r.maxRise, current: c.current, method: r.method === "ipc2221" ? "ipc2221" : "ipc2152"});
        return {kind: "via", id, net, layer: "Multi", label, inLand: read === "inLand", drill: v.drill, plating, current: c.current, basis: c.basis, together: c.together, partial: c.partial, ...(c.rails ? {rails: c.rails} : {}), allowed: v.current, rise: v.rise,
          maxRise: r.maxRise, method: v.method, at, rule: r.rule || null, ok: c.current <= v.current * (1 + 1e-9)};
      });
    };
    for (const it of doc.items || []) if (it.kind === "via" && it.net && Number.isFinite(it.x)) barrel(it, null, it.net, [it.x, it.y], it.id);
    // Pads: the narrowest copper cross-section of the pad (a neck where a track enters it).
    for (const it of doc.items || []) {
      const pads = it.kind === "part" && Waffle.placedFootprint(defs, it, doc)?.pads || [];
      const list = it.kind === "part" ? pads.map((p, n) => ({p, parent: it, net: WaffleResolvedLand.padNet(p, it), n}))
        : it.kind === "pad" ? [{p: it, parent: null, net: it.net || ""}] : [];
      for (const {p, parent, net, n} of list) {
        if (!net) continue;
        const at = parent ? world([+p.x || 0, +p.y || 0], parent) : [+p.x || 0, +p.y || 0];
        const via = parent && WaffleResolvedLand.partVia(p, pads);
        if (via) { barrel(p, parent, net, at, globalThis.WafflePDN?.partViaKey(parent, n), via); continue; }
        const w = Math.min(+(p.w ?? p.diameter) || 0, +(p.h ?? p.diameter) || 0);
        if (!(w > 0)) continue;
        const here = WaffleLayers.holeLayers(p, parent, doc, regions), bottom = parent?.layer === "Bottom";
        const key = p.layer && p.layer !== "Multi" ? p.layer : (bottom ? here?.at(-1) : here?.[0]) ?? (bottom ? "Bottom" : "Top"), L = layers.get(COPPER_KEY.test(key) ? key : "Top") || layers.get("Top");
        const o = {id:parent?.id || p.id, item:p, part:parent, definition:parent && defs?.get(parent.def),
          net, layer:L.key, span:spanOf(L.key), kind:"pad", component:parent?.ref, pin:p.number==null?undefined:String(p.number), at};
        const r = ruleFor(o);
        if (!r || r.checkPads === false || r.source === "pdn") continue;
        const cur = requiredCurrent(set, r, net, classMap);
        if (!(cur > 0)) continue;
        const res = solve({width: w, rise: r.maxRise, thickness: L.t, internal: L.internal, board, plane: L.plane, k: r.k ?? .2, method: r.method});
        const rise = solve({width: w, current: cur, thickness: L.t, internal: L.internal, board, plane: L.plane, k: r.k ?? .2, method: r.method}).rise;
        rows.push({kind: "pad", id: parent?.id || p.id, net, layer: L.key, label: "Pad " + (parent ? (parent.ref || "") + "-" : "") + (p.number ?? "?") + " " + net, width: w, thickness: L.t,
          current: cur, basis: "required", allowed: res.current, rise, maxRise: r.maxRise, method: res.method, at, rule: r.rule || null, ok: cur <= res.current * (1 + 1e-9)});
      }
    }
    return {rows, pdn};
  }
  function rowsOf(collected, currents) {
    const rows = collected.rows.map(r => typeof r === "function" ? r(currents) : r).filter(Boolean);
    rows.sort((a, b) => (a.ok - b.ok) || (b.current / b.allowed) - (a.current / a.allowed));
    return {rows, failing: rows.filter(r => !r.ok), notes: currents?.notes || [], failed: currents?.failed || [], left: currents?.left || [], pdnRan: !!currents?.ran};
  }
  function evaluate(doc, defs, {ruleFor, set, journal, project}) {
    const collected = collect(doc, defs, {ruleFor, set});
    return rowsOf(collected, collected.pdn ? pdnCurrents(doc, defs, {journal, project}) : null);
  }
  const pdnTag = x => x.partial ? " (PDN, some rails off" + (x.rails?.length ? ": " + x.rails.join(", ") : "") + ")" : x.together ? " (PDN, all rails together)" : x.basis === "pdn" ? " (PDN)" : "";
  const detailOf = x => [fmtA(x.current) + pdnTag(x) + " raises this ", x.kind === "via" ? ["via barrel (", x.drill, " hole, " + r4(x.plating * 1000) + " µm)"] : x.kind === "pad" ? ["pad (", x.width, " wide)"] : [x.width, " track"], " by " + fmtT(x.rise) + " > " + x.maxRise + " °C; it carries " + fmtA(x.allowed) + " at " + x.maxRise + " °C (" + METHODS[x.method] + ")" + (x.inLand ? ". The hole lies in a surface land of its pin and is read as a via, without a soldered lead." : "")];

  // ---------------------------------------------------------------- DRC hook (rules.js currentCapacity)
  let capture = null;   // check() takes what a DRC run collects, and finishes it
  function drc(doc, defs, ctx) {
    const rules = ctx.rules || [];
    if (!rules.length) return 0;
    const params = r => ({rule: r.name, maxRise: +r.maxRise || 10, current: +r.current || 0, method: r.method || "ipc2152", source: r.source || "rule", checkVias: r.checkVias !== false, checkPads: r.checkPads !== false, plating: +r.plating || 25});
    const byRule = new Map(rules.map(r => [r, params(r)]));
    const cap = capture, only = cap?.only, src = cap?.opts?.source;
    const ruleFor = o => { if (only && !only.has(o.net)) return null; const r = ctx.first("currentCapacity", o); if (!r) return null; const p = byRule.get(r) || params(r); return src ? {...p, source: src} : p; };
    if (cap) { cap.collected = collect(doc, defs, {ruleFor, set: ctx.set}); cap.journal = ctx.journal; return 0; }
    const {rows, failing, notes} = evaluate(doc, defs, {ruleFor, set: ctx.set, journal: ctx.journal, project: ctx.project});
    const byName = new Map(rules.map(r => [r.name, r]));
    for (const x of failing) ctx.flag(byName.get(x.rule) || rules[0], {id: x.id, title: x.label, detail: detailOf(x), at: x.at, subject: globalThis.WaffleRules.kit.subjectNets(x),
      current: {actual: r4(x.current), allowed: r4(x.allowed), rise: r4(x.rise), maxRise: x.maxRise, basis: x.basis, method: x.method}});
    if (!rows.length) ctx.notes?.push("Current Capacity: no copper of the nets in scope has a required current. Set the rule's current, Net currents or Class currents, or use the PDN analyser currents.");
    for (const n of new Set(notes)) ctx.notes?.push("Current Capacity: " + n);
    return rows.length;
  }

  // ---------------------------------------------------------------- Current Capacity Check (menu, MCP)
  // opts: {max_rise, method, source: "rule"|"pdn"|"both", currents:{NET:A}, nets:[...], k, plating_um}.
  // Uses the board's Current Capacity rules when there are any, else the options for every net
  // with a current.
  function* capacityRun({doc, defs, opts = {}, project = null}) {
    if (doc?.kind !== "pcb") throw Error("Open a PCB layout for the current capacity check.");
    const R = globalThis.WaffleRules, notes = [];
    let raw = null, set = null;
    try { raw = R?.effective ? R.effective(doc, project) : null; } catch { raw = R?.stored?.(doc, project) ?? null; }
    try { set = raw && R?.migrate ? R.migrate(raw) : raw; } catch { set = raw; }
    const rules = (set?.list || []).filter(r => r.type === "currentCapacity" && r.enabled !== false);
    const extra = opts.currents && typeof opts.currents === "object" ? opts.currents : null;
    if (extra) set = {...(set || {}), netCurrents: {...(set?.netCurrents || {}), ...extra}};
    const only = Array.isArray(opts.nets) && opts.nets.length ? new Set(opts.nets) : null;
    const base = {maxRise: +opts.max_rise > 0 ? +opts.max_rise : 10, current: 0, method: METHODS[opts.method] ? opts.method : "ipc2152", source: ["rule", "pdn", "both"].includes(opts.source) ? opts.source : "both",
      checkVias: true, checkPads: true, plating: +opts.plating_um > 0 ? +opts.plating_um : 25, k: +opts.k > 0 ? +opts.k : .2};
    const t0 = globalThis.performance?.now?.() ?? Date.now();
    let collected, journal;
    if (rules.length && !opts.ignore_rules && R?.drc) {
      // The rules' own scopes and priorities: run the DRC for this rule type and collect every row.
      const cap = capture = {collected: {rows: [], pdn: false}, journal: undefined, only, opts};
      try { R.drc(doc, defs, extra ? {...set, netCurrents: set.netCurrents} : raw, {types: ["currentCapacity"], scopes: false, limit: 100000, project}); ({collected, journal} = cap); }
      finally { capture = null; }
      notes.push("Checked with the board's current capacity rules (" + rules.map(r => r.name).join(", ") + ").");
    } else {
      collected = collect(doc, defs, {ruleFor: o => only && !only.has(o.net) ? null : base, set});
      notes.push("No current capacity rule on this board: every net with a current (net or class currents" + (base.source !== "rule" ? ", or PDN analyser currents" : "") + ") is checked at " + base.maxRise + " °C.");
    }
    const ev = rowsOf(collected, collected.pdn ? yield* currentsRun({doc, defs, opts: {journal, project}}) : null);
    const ms = (globalThis.performance?.now?.() ?? Date.now()) - t0;
    const currency = WaffleCopper.currencyNote(doc, defs, {project});
    if (currency.note) notes.push(currency.note);
    notes.push(...ev.notes);
    const violations = ev.failing.map(x => Waffle.units.record({kind: "current-capacity", severity: x.rise > 2 * x.maxRise ? "Error" : "Warning", id: x.id, net: x.net, at: x.at, title: "Current capacity: " + x.label, detail: detailOf(x)}, "detail"));
    const nets = [...new Set(ev.rows.map(r => r.net))];
    return {rows: ev.rows, violations, notes: [...new Set(notes)], method: base.method,
      summary: {checked: ev.rows.length, failing: ev.failing.length, nets: nets.length, worstRise: ev.rows.reduce((m, r) => Math.max(m, r.rise || 0), 0), pdn: ev.pdnRan, ...(currency.unverified ? {verdict: "unverified"} : {}), ...(ev.failed.length ? {railsNotSolved: ev.failed} : {}), ...(ev.left.length ? {returnsNotSolved: ev.left} : {}), ms: Math.round(ms)}};
  }
  J.kind({id: "thermal.capacity", owner: "thermal", name: "analysis", record: "analysis", worker: globalThis.WafflePDN?.worker, run: capacityRun});
  const check = (doc, defs, opts, project) => J.runNow("thermal.capacity", {doc, defs, opts, project});
  // MCP current_capacity_check (read-only).
  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p);
    const r = check(doc, defs, a, p), lim = a.max_rows ?? 100;
    const row = x => ({kind: x.kind, id: x.id, net: x.net, layer: x.layer, ...(x.width != null ? {width_mm: r4(x.width)} : {}), ...(x.drill != null ? {drill_mm: r4(x.drill), plating_um: r4(x.plating * 1000)} : {}),
      current_a: r4(x.current), current_basis: x.basis, ...(x.basis === "pdn" ? {pdn_rails: x.partial ? "partial" : x.together ? "together" : "alone", ...(x.partial && x.rails?.length ? {pdn_subset: x.rails} : {})} : {}), allowed_a: r4(x.allowed), rise_c: r4(x.rise), max_rise_c: x.maxRise, method: x.method, at: x.at ? [r4(x.at[0]), r4(x.at[1])] : null, rule: x.rule, ok: x.ok});
    const rows = a.only_failing ? r.rows.filter(x => !x.ok) : r.rows;
    return {document_id: doc.id, units: {length: "mm", current: "A", temperature: "°C"},
      model: "IPC-2152 universal chart with copper-weight, board-thickness, plane and conductivity modifiers (NinjaCalc curve fits), or the Brooks & Adam fit, or IPC-2221; vias as the plated barrel pi*(d+t)*t on the baseline chart. Each conductor is treated as isolated in still air.",
      summary: r.summary, violations: r.violations.slice(0, lim), rows: rows.slice(0, lim).map(row), row_count: rows.length, notes: r.notes};
  }

  return Object.freeze({MIL, OZ_UM, METHODS, RANGE, chartArea, chartCurrent, chartRise, modifiers, copperMod, boardMod, planeMod, condMod, brooksAdam, ipc2221,
    conductor, compare, via, barrelArea, layersOf, requiredCurrent, pdnCurrents, evaluate, drc, check, headless, fmtA, fmtT});
})();
