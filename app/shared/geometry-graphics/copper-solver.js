"use strict";
if (!globalThis.WaffleElectricalMaterial && typeof require === "function") require("../engineering-constants/electrical-material.js");
// Shared copper raster, MIC(0)-PCG sparse solver, Blob/worker runner harness, copper stack-up
// query, IPC-2221 reference helpers, and colour ramp interpolator used by both PDN and Thermal.

// Self-contained factory so PDN and Thermal Blob/fallback workers can serialise this function
// without closing over outside bindings.
function WaffleCopperRasterCore() {
  "use strict";
  const SUB = 4;                 // sub-rows per cell row for coverage

  // ---------------------------------------------------------------- growable typed arrays
  function I32(n) { return {a: new Int32Array(Math.max(16, n)), n: 0}; }
  function F64(n) { return {a: new Float64Array(Math.max(16, n)), n: 0}; }
  function push(v, x) { if (v.n === v.a.length) { const b = new v.a.constructor(v.a.length * 2); b.set(v.a); v.a = b; } v.a[v.n++] = x; }

  // ---------------------------------------------------------------- coverage raster
  // Adds the even-odd interior of rings (flat [x, y, ...] arrays) on grid g to acc (cell area
  // fractions). touched, when given, collects the cells that were zero before.
  function raster(rings, g, acc, touched) {
    const x0 = g.x0, y0 = g.y0, nx = g.nx, ny = g.ny, h = g.h, hs = h / SUB;
    let lo = Infinity, hi = -Infinity;
    for (const r of rings) for (let i = 1; i < r.length; i += 2) { const y = r[i]; if (y < lo) lo = y; if (y > hi) hi = y; }
    const s0 = Math.max(0, Math.ceil((lo - y0) / hs - .5)), s1 = Math.min(ny * SUB - 1, Math.ceil((hi - y0) / hs - .5) - 1);
    if (!(s1 >= s0)) return;
    const nr = s1 - s0 + 1, start = new Int32Array(nr + 1);
    let xs = null, put = null;
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1) { for (let r = 0; r < nr; r++) start[r + 1] += start[r]; xs = new Float64Array(start[nr]); put = start.slice(0, nr); }
      for (const r of rings) {
        const m = r.length >> 1;
        for (let i = 0; i < m; i++) {
          const j = i + 1 === m ? 0 : i + 1, ax = r[2 * i], ay = r[2 * i + 1], bx = r[2 * j], by = r[2 * j + 1];
          if (ay === by) continue;
          const ylo = ay < by ? ay : by, yhi = ay < by ? by : ay;
          let a = Math.ceil((ylo - y0) / hs - .5), b = Math.ceil((yhi - y0) / hs - .5) - 1;
          if (a < s0) a = s0;
          if (b > s1) b = s1;
          if (b < a) continue;
          if (pass === 0) { for (let s = a; s <= b; s++) start[s - s0 + 1]++; continue; }
          const k = (bx - ax) / (by - ay);
          for (let s = a; s <= b; s++) { const y = y0 + (s + .5) * hs; xs[put[s - s0]++] = ax + (y - ay) * k; }
        }
      }
    }
    const w = 1 / SUB;
    for (let r = 0; r < nr; r++) {
      const a = start[r], b = start[r + 1];
      if (b - a < 2) continue;
      const row = xs.subarray(a, b);
      row.sort();
      const base = Math.floor((s0 + r) / SUB) * nx;
      for (let k = 0; k + 1 < row.length; k += 2) {
        let fa = (row[k] - x0) / h, fb = (row[k + 1] - x0) / h;
        if (fa < 0) fa = 0;
        if (fb > nx) fb = nx;
        if (!(fb > fa)) continue;
        const ia = Math.floor(fa), ib = Math.min(nx - 1, Math.floor(fb));
        if (ia === ib) { add(base + ia, (fb - fa) * w); continue; }
        add(base + ia, (ia + 1 - fa) * w);
        for (let i = ia + 1; i < ib; i++) add(base + i, w);
        add(base + ib, (fb - ib) * w);
      }
    }
    function add(c, v) { if (touched && acc[c] === 0) push(touched, c); acc[c] += v; }
  }

  // ---------------------------------------------------------------- geometry helpers
  function inside(x, y, r) {
    let c = false;
    const m = r.length >> 1;
    for (let i = 0, j = m - 1; i < m; j = i++) {
      const ax = r[2 * i], ay = r[2 * i + 1], bx = r[2 * j], by = r[2 * j + 1];
      if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) c = !c;
    }
    return c;
  }
  function ringBox(r) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = 0; i < r.length; i += 2) { const x = r[i], y = r[i + 1]; if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
    return [a, b, c, d];
  }
  function ringArea(r) {
    let s = 0;
    const m = r.length >> 1;
    for (let i = 0, j = m - 1; i < m; j = i++) s += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1];
    return Math.abs(s) / 2;
  }
  // Capsule polygon around segment a-b of width w (9 points per end).
  function capsuleRing(ax, ay, bx, by, w) {
    const r = w / 2, dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l, nx = -uy, ny = ux, out = new Float64Array(36);
    let k = 0;
    // End b: from +normal through +direction to −normal.
    for (let i = 0; i <= 8; i++) { const t = Math.PI * i / 8, c = Math.cos(t), s = Math.sin(t); out[k++] = bx + r * (nx * c + ux * s); out[k++] = by + r * (ny * c + uy * s); }
    // End a: from −normal through −direction to +normal.
    for (let i = 0; i <= 8; i++) { const t = Math.PI * i / 8, c = Math.cos(t), s = Math.sin(t); out[k++] = ax + r * (-nx * c - ux * s); out[k++] = ay + r * (-ny * c - uy * s); }
    return out;
  }

  // ---------------------------------------------------------------- sparse kernels
  // Kept as small standalone functions over typed arrays so every engine optimises them.
  // MIC(0): incomplete Cholesky (as ILU(0) on a symmetric pattern, LDLᵀ), with the dropped
  // fill moved to the diagonal (omega 0.97). Rows sorted by column; dp points at diagonals.
  function micFactor(n, urow, col, val, dp) {
    const f = val.slice(), pos = new Int32Array(n).fill(-1), omega = .97;
    for (let i = 0; i < n; i++) {
      const s = urow[i], e = urow[i + 1], di = dp[i], d0 = f[di];
      for (let k = s; k < e; k++) pos[col[k]] = k;
      let drop = 0;
      for (let k = s; k < di; k++) {
        const j = col[k], lik = f[k] / f[dp[j]];
        f[k] = lik;
        for (let m = dp[j] + 1, me = urow[j + 1]; m < me; m++) { const q = pos[col[m]]; if (q >= 0) f[q] -= lik * f[m]; else drop += lik * f[m]; }
      }
      f[di] -= omega * drop;
      if (!(f[di] > 1e-12 * d0)) f[di] = d0;
      for (let k = s; k < e; k++) pos[col[k]] = -1;
    }
    return f;
  }
  function precond(n, urow, col, dp, f, r, z) {
    for (let i = 0; i < n; i++) { let s = r[i]; for (let k = urow[i], e = dp[i]; k < e; k++) s -= f[k] * z[col[k]]; z[i] = s; }
    for (let i = n - 1; i >= 0; i--) { let s = z[i]; for (let k = dp[i] + 1, e = urow[i + 1]; k < e; k++) s -= f[k] * z[col[k]]; z[i] = s / f[dp[i]]; }
  }
  // q = A·p; returns p·q.
  function matvec(n, urow, col, val, p, q) {
    let pq = 0;
    for (let i = 0; i < n; i++) { let s = 0; for (let k = urow[i], e = urow[i + 1]; k < e; k++) s += val[k] * p[col[k]]; q[i] = s; pq += p[i] * s; }
    return pq;
  }
  function dot(n, a, b) { let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; }
  function axpy2(n, alpha, p, q, x, r) { let rr = 0; for (let i = 0; i < n; i++) { x[i] += alpha * p[i]; const v = r[i] - alpha * q[i]; r[i] = v; rr += v * v; } return rr; }
  function xpby(n, z, beta, p) { for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i]; }
  // Preconditioned conjugate gradients; stops at |r|/|b| < tol.
  function pcg(n, urow, col, val, dp, f, b, tol, maxIter, progress) {
    const x = new Float64Array(n), r = b.slice(), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
    const bn = Math.sqrt(dot(n, b, b));
    let it = 0, res = 0;
    if (!n || !(bn > 0)) return {x, it, res, bn};
    precond(n, urow, col, dp, f, r, z); p.set(z);
    let rz = dot(n, r, z);
    for (it = 1; it <= maxIter; it++) {
      const alpha = rz / matvec(n, urow, col, val, p, q);
      res = Math.sqrt(axpy2(n, alpha, p, q, x, r)) / bn;
      if (res < tol) break;
      precond(n, urow, col, dp, f, r, z);
      const rz2 = dot(n, r, z), beta = rz2 / rz;
      rz = rz2;
      xpby(n, z, beta, p);
      if (it % 20 === 0) progress({phase: "solve", done: it, residual: res});
    }
    return {x, it, res, bn};
  }
  // Plated barrel cross-section in mm²: π·(drill + plating)·plating. Thermal scales the same area to m².
  function platedBarrelArea(drill, plating) { return Math.PI * (drill + plating) * plating; }
  // Cell-centered bilinear temperature lookup on a solved thermal field T(x, y, layer), clamped to [-55, 400] °C.
  function sampleTempField(tf, layerIdx, x, y) {
    if (!tf) return NaN;
    const arr = tf.T?.[layerIdx] || tf.T?.[0];
    if (!arr || !(tf.nx > 0) || !(tf.ny > 0) || !(tf.h > 0)) return NaN;
    const fx = (x - tf.x0) / tf.h - .5, fy = (y - tf.y0) / tf.h - .5;
    const ix = Math.max(0, Math.min(tf.nx - 1, Math.floor(fx))), iy = Math.max(0, Math.min(tf.ny - 1, Math.floor(fy)));
    const ix1 = Math.min(tf.nx - 1, ix + 1), iy1 = Math.min(tf.ny - 1, iy + 1);
    const sx = Math.max(0, Math.min(1, fx - ix)), sy = Math.max(0, Math.min(1, fy - iy));
    const t00 = arr[iy * tf.nx + ix], t10 = arr[iy * tf.nx + ix1], t01 = arr[iy1 * tf.nx + ix], t11 = arr[iy1 * tf.nx + ix1];
    const v = t00 * (1 - sx) * (1 - sy) + t10 * sx * (1 - sy) + t01 * (1 - sx) * sy + t11 * sx * sy;
    return Number.isFinite(v) ? Math.max(-55, Math.min(400, v)) : NaN;
  }

  return {I32, F64, push, raster, inside, ringBox, ringArea, capsuleRing, micFactor, pcg, platedBarrelArea, sampleTempField};
}

// Worker entry: answers {type:"solve", id, work, job} with progress and one result; cores holds a solver core
// per work. Serialised into a Blob together with the cores, so it must not close over anything outside itself.
function WaffleSolverServe(scope, cores) {
  "use strict";
  scope.onmessage = event => {
    const msg = event.data || {};
    if (msg.type !== "solve") return;
    try {
      const core = cores[msg.work];
      let last = 0;
      const value = core.compute(msg.job, v => { const t = Date.now(); if (t - last > 80) { last = t; scope.postMessage({type: "progress", id: msg.id, value: v}); } });
      scope.postMessage({type: "result", id: msg.id, value}, core.transfers(value));
    } catch (error) {
      scope.postMessage({type: "error", id: msg.id, message: String(error && error.message || error)});
    }
  };
  scope.postMessage({type: "ready"});
}

// One worker or one foreground solve, with a single terminal transition.
function WaffleSolverClient(job, {onProgress, foreground = false} = {}, adapt) {
  const perf = globalThis.WaffleDiagnostics?.performance;
  const span = perf?.queue("analysis", "compute");
  let cancel, timer, worker, fallbackSpan, settled = false;
  const meta = job.meta;
  const promise = new Promise((resolve, reject) => {
    function release() {
      clearTimeout(timer);
      const active = worker;
      worker = null;
      if (active) {
        active.onmessage = active.onerror = null;
        active.terminate();
      }
    }
    function finish(error, result, cancelled = false) {
      if (settled) return;
      settled = true;
      try {
        release();
        if (error) {
          const outcome = cancelled ? "cancelled" : "failed";
          fallbackSpan?.end(outcome);
          span?.end(outcome);
          reject(error);
        } else {
          const value = Object.assign(result, {meta});
          fallbackSpan?.end();
          span?.ready();
          span?.end();
          resolve(value);
        }
      } catch (failure) {
        fallbackSpan?.end("failed");
        span?.end("failed");
        reject(error || failure);
      }
    }
    cancel = () => finish(Error("Cancelled."), null, true);
    const progress = value => { if (!settled) onProgress?.(value); };
    const fore = () => {
      timer = setTimeout(() => {
        if (settled) return;
        span?.start();
        if (!foreground) fallbackSpan = perf?.begin("analysis", "fallback");
        try { finish(null, adapt.compute(job, progress)); } catch (error) { finish(error); }
      }, 0);
    };
    let active;
    try { active = foreground ? null : adapt.makeWorker(); }
    catch (error) { finish(error); return; }
    if (!active) { fore(); return; }
    worker = active;
    let ready = false;
    function fallback() {
      if (worker !== active || ready) return;
      release();
      adapt.markBroken();
      fore();
    }
    timer = setTimeout(fallback, 4000);
    active.onmessage = ({data}) => {
      if (worker !== active) return;
      if (data.type === "ready" && !ready) {
        ready = true;
        clearTimeout(timer);
        span?.start();
        const {meta: _meta, ...plain} = job, message = {type: "solve", id: 1, work: adapt.work, job: plain};
        try {
          const transfers = adapt.transfers?.(plain);
          if (transfers) active.postMessage(message, transfers); else active.postMessage(message);
        } catch (error) { finish(error); }
      } else if (data.type === "progress") progress(data.value);
      else if (data.type === "result") finish(null, data.value);
      else if (data.type === "error") finish(Error(data.message));
    };
    active.onerror = event => {
      event.preventDefault?.();
      if (worker !== active) return;
      if (ready) finish(Error(event.message || adapt.failed)); else fallback();
    };
  });
  return {promise, cancel};
}

// One solve of a job body (WaffleJobs). job.meta is for the page: it stays here and goes back on the result.
function* WaffleSolverStep(work, {meta, ...input}) { return Object.assign(yield {work, input}, {meta}); }

globalThis.WaffleCopperSolver = (() => {
  const {RHO20, ALPHA, rhoAt} = globalThis.WaffleElectricalMaterial;
  const COPPER = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const core = WaffleCopperRasterCore();
  const ipc2221K = internal => internal ? .024 : .048;
  const ipc2221Current = (areaMil2, rise, internal) => ipc2221K(internal) * Math.pow(rise, .44) * Math.pow(areaMil2, .725);

  function copperStack(doc, defs) {
    const St = globalThis.WaffleStackup;
    if (St?.get) {
      try {
        const out = St.layerDepths(St.get(doc, defs)).filter(({row}) => St.isCopper(row) && row.key)
          .map(({row, z}) => {
            const t = +row.thickness || .035;
            return {key: row.key, t, zMid: z + t / 2, type: row.type};
          });
        if (out.length) return out;
      } catch { /* fall back */ }
    }
    const keys = new Set(["Top", "Bottom"]);
    for (const i of doc.items || []) for (const k of [i.layer, i.fromLayer, i.toLayer]) if (COPPER.test(k || "")) keys.add(k);
    const idx = k => k === "Top" ? 0 : k === "Bottom" ? 999 : +k.slice(6);
    const list = [...keys].sort((a, b) => idx(a) - idx(b));
    return list.map((key, i) => ({key, t: .035, zMid: 1.6 * i / Math.max(1, list.length - 1), type: "Signal"}));
  }

  function paletteRamp(stops) {
    const ramp = t => {
      t = !(t > 0) ? 0 : t >= 1 ? 1 : t;
      const x = t * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i, a = stops[i], b = stops[i + 1];
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    };
    const rgb = t => { const c = ramp(t); return "rgb(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + ")"; };
    const gradient = (dir = "to right") => "linear-gradient(" + dir + "," + stops.map((c, i) => "rgb(" + c.join(",") + ") " + Math.round(i / (stops.length - 1) * 100) + "%").join(",") + ")";
    return {ramp, rgb, gradient};
  }

  return Object.freeze({RHO20, ALPHA, rhoAt, ipc2221K, ipc2221Current, copperStack, paletteRamp, sampleTempField: core.sampleTempField, core,
    coreFactory: WaffleCopperRasterCore, serve: WaffleSolverServe, step: WaffleSolverStep, runSolver: WaffleSolverClient});
})();
