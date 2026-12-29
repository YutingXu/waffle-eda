"use strict";
// Steady-state & windowed device power dissipation integration over SPICE .tran waveforms.
// DOM-free and dependency-free: works for built-in WaffleSpice, ngspice-wasm, and external ngspice/LTspice raw results.
//
//   integratePower(result, circuit, {startS, endS, tailFraction = 0.2, cycles, periodS, includeSources = false, refMap})
//   -> {window: {startS, endS, durationS, cycles, periodS, mode}, losses: [{ref, element, type, powerW, peakW, rmsCurrentA, method}], byRef, totalW, warnings}
(function () {
  const Q = 1.602176634e-19, K = 1.380649e-23;
  const E80 = Math.exp(80);
  const expl = a => (a > 80 ? E80 * (1 + a - 80) : Math.exp(a));
  const dexpl = a => (a > 80 ? E80 : Math.exp(a));
  const isGnd = n => /^(0|gnd!?)$/i.test(String(n));

  function getSpice() {
    if (typeof require === "function") return require("./spice.js");
    return globalThis.WaffleSpice;
  }
  function getExpr() {
    if (typeof require === "function") return require("./expr.js");
    return globalThis.WaffleSpiceExpr;
  }

  // Linearly interpolate signal array ys at x0 on monotonically non-decreasing xs.
  function interpAt(xs, ys, x0) {
    const n = xs.length;
    if (!n) return 0;
    if (x0 <= xs[0]) return ys[0];
    if (x0 >= xs[n - 1]) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x0) lo = mid; else hi = mid;
    }
    const dx = xs[hi] - xs[lo];
    return dx > 0 ? ys[lo] + (ys[hi] - ys[lo]) * ((x0 - xs[lo]) / dx) : ys[lo];
  }

  // Extract the sub-grid of sample times inside [t1, t2], including exact endpoints t1 and t2.
  function sliceWindow(xs, t1, t2) {
    const n = xs.length;
    const times = [];
    const sampleAt = []; // {idx: integer >= 0} or {lo, hi, alpha}
    const addInterp = t => {
      if (t <= xs[0]) { times.push(xs[0]); sampleAt.push({idx: 0}); return; }
      if (t >= xs[n - 1]) { times.push(xs[n - 1]); sampleAt.push({idx: n - 1}); return; }
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (xs[mid] <= t) lo = mid; else hi = mid;
      }
      const dx = xs[hi] - xs[lo];
      if (Math.abs(t - xs[lo]) <= 1e-18 * Math.max(1, Math.abs(t))) {
        times.push(xs[lo]); sampleAt.push({idx: lo});
      } else if (Math.abs(t - xs[hi]) <= 1e-18 * Math.max(1, Math.abs(t))) {
        times.push(xs[hi]); sampleAt.push({idx: hi});
      } else {
        times.push(t); sampleAt.push({lo, hi, alpha: dx > 0 ? (t - xs[lo]) / dx : 0});
      }
    };
    addInterp(t1);
    for (let i = 0; i < n; i++) {
      if (xs[i] > t1 + 1e-18 * Math.max(1, Math.abs(t1)) && xs[i] < t2 - 1e-18 * Math.max(1, Math.abs(t2))) {
        times.push(xs[i]);
        sampleAt.push({idx: i});
      }
    }
    addInterp(t2);
    return {times, sampleAt};
  }

  // Materialize a resampled Float64Array on the window grid from a raw signal array.
  function sampleSeries(arr, sampleAt) {
    const m = sampleAt.length, out = new Float64Array(m);
    if (!arr) return out;
    for (let k = 0; k < m; k++) {
      const s = sampleAt[k];
      out[k] = s.idx != null ? arr[s.idx] : arr[s.lo] + (arr[s.hi] - arr[s.lo]) * s.alpha;
    }
    return out;
  }

  // Auto-detect fundamental switching period from PWM blocks or PULSE sources in a parsed deck.
  function detectPeriodS(deck, S) {
    const periods = [];
    for (const el of deck?.elements || []) {
      const L = el.letter, tk = el.tokens || [];
      if (L === "A") {
        for (const tok of tk) {
          const m = /^fsw=(.+)$/i.exec(tok);
          if (m) {
            const f = S.num(m[1]);
            if (f > 0 && Number.isFinite(f)) periods.push(1 / f);
          }
        }
      } else if (L === "V" || L === "I") {
        const pi = tk.findIndex(t => /^pulse$/i.test(t));
        if (pi >= 0) {
          const args = [];
          for (let i = pi + 1; i < tk.length; i++) {
            const v = S.num(tk[i]);
            if (Number.isFinite(v)) args.push(v); else break;
          }
          if (args[6] > 0 && Number.isFinite(args[6])) periods.push(args[6]);
        }
      }
    }
    if (!periods.length) return null;
    // Choose the largest switching period (fundamental cycle) among detected switching sources.
    return Math.max(...periods);
  }

  // Resolve signal lookup from result.signals (handles built-in WaffleSpice & ngspice/LTspice conventions).
  function buildSignalIndex(result) {
    const byKey = new Map();
    for (const s of result.signals || []) {
      if (!s?.name || !Array.isArray(s.re)) continue;
      const lower = s.name.toLowerCase().replace(/\s+/g, "");
      if (!byKey.has(lower)) byKey.set(lower, s.re);
      // Also index bare node/branch aliases for ngspice rawfiles: v(foo) -> v(foo), foo#branch -> i(foo).
      const br = /^(.+)#branch$/.exec(lower);
      if (br && !byKey.has("i(" + br[1] + ")")) byKey.set("i(" + br[1] + ")", s.re);
    }
    const voltage = node => {
      if (node == null || isGnd(node)) return null; // null means 0 V
      const k = String(node).toLowerCase();
      return byKey.get("v(" + k + ")") || byKey.get(k) || null;
    };
    const current = name => {
      const k = String(name).toLowerCase();
      return byKey.get("i(" + k + ")") || byKey.get(k + "#branch") || byKey.get("@" + k + "[id]") || byKey.get("@" + k + "[i]") || null;
    };
    const hasVoltage = node => node == null || isGnd(node) || voltage(node) != null;
    return {voltage, current, hasVoltage, byKey};
  }

  // Resolve .param values in a deck for evaluating element expressions.
  function resolveDeckParams(deck, S, EX, temp) {
    const out = {}, raw = {...(deck.params || {})};
    const evalOpts = {funcs: deck.funcs || {}, temp};
    let rem = Object.keys(raw);
    for (let pass = 0; pass < Math.max(4, rem.length + 2) && rem.length; pass++) {
      const next = [];
      let prog = false;
      for (const k of rem) {
        const s = String(raw[k]).trim(), lit = S.num(s);
        if (Number.isFinite(lit) && !/[{}(+\-*/^]/.test(s.replace(/^[+-]/, "").replace(/e[+-]?\d+/i, ""))) {
          out[k] = lit; prog = true; continue;
        }
        try { out[k] = EX.evalParam(s, out, evalOpts); prog = true; }
        catch { next.push(k); }
      }
      rem = next;
      if (!prog) break;
    }
    return out;
  }

  function swParamsOf(p, onK, offK, thK, hK, dTh, dH, minS) {
    const ron = Math.max(1e-6, p.ron ?? 1), roff = Math.max(ron * 10, p.roff ?? 1e9);
    const has = p[onK] != null && p[offK] != null;
    return {
      gon: 1 / ron, goff: 1 / roff,
      th: p[thK] ?? (has ? 0.5 * (p[onK] + p[offK]) : dTh),
      span: Math.max(Math.abs(p[hK] ?? (has ? 0.5 * Math.abs(p[onK] - p[offK]) : dH)), minS),
      dir: has && p[onK] < p[offK] ? -1 : 1
    };
  }

  // Flatten deck elements (including .subckt instances) into evaluable device records with node names.
  function flattenDeck(deck, S, EX, temp, warnings) {
    const rootP = resolveDeckParams(deck, S, EX, temp);
    const tnom = deck.options?.tnom != null ? S.num(deck.options.tnom) : 27;
    const TK = temp + 273.15, TnomK = tnom + 273.15, VT_T = K * TK / Q, tRatio = TK / TnomK, dT = temp - tnom;
    const isTempScale = (eg, xti, nn = 1) => temp === tnom ? 1 : Math.pow(tRatio, xti / nn) * Math.exp((eg / nn) * (tRatio - 1) / VT_T);
    const polyTemp = (tc1 = 0, tc2 = 0) => 1 + tc1 * dT + tc2 * dT * dT;
    const evalOpts = {funcs: deck.funcs || {}, temp};
    const evalTok = (tok, P) => {
      const s = String(tok ?? "").trim();
      if (!s) return NaN;
      if (s[0] === "{" || s[0] === "'") { try { return EX.evalParam(s, P, evalOpts); } catch { return NaN; } }
      const n0 = S.num(s);
      return Number.isFinite(n0) ? n0 : Object.hasOwn(P, s.toLowerCase()) ? P[s.toLowerCase()] : NaN;
    };
    const subst = (tk, P) => tk.map(tok => {
      if (!tok.includes("{") && !tok.includes("'")) return tok;
      if (/^[A-Za-z_]\w*=[{']/.test(tok)) { const i = tok.indexOf("="); return tok.slice(0, i + 1) + evalTok(tok.slice(i + 1), P); }
      if (tok[0] === "{" || tok[0] === "'") return String(evalTok(tok, P));
      return tok.replace(/\{([^}]+)\}/g, (_, inner) => String(evalTok("{" + inner + "}", P)));
    });
    const kv = list => { const o = {}; for (const t of list) { const m = /^(\w+)=(.+)$/.exec(t); if (m) o[m[1].toLowerCase()] = m[2]; } return o; };
    const splitParams = list => {
      const items = [], params = {}; let inP = false;
      for (const tok of list) {
        if (/^params:?$/i.test(tok)) { inP = true; continue; }
        if (inP || tok.includes("=")) { const eq = /^(\w+)=(.+)$/.exec(tok); if (eq) params[eq[1].toLowerCase()] = eq[2]; }
        else items.push(tok);
      }
      return {items, params};
    };
    const pickModel = (tk, from) => {
      let mi = tk.findIndex((t, i) => i >= from && !t.includes("=") && deck.models[t.toLowerCase()]);
      if (mi < 0) for (let i = tk.length - 1; i >= from; i--) if (!tk[i].includes("=") && !Number.isFinite(S.num(tk[i]))) { mi = i; break; }
      return mi >= 0 ? [mi, deck.models[tk[mi].toLowerCase()] || null] : [-1, null];
    };

    const flat = [];
    function visit(el, prefix, map, depth, P, topRef) {
      if (depth > 20) return;
      const rawTk = el.tokens || [], name = prefix + rawTk[0], L = el.letter;
      const tk = L === "B" ? rawTk : subst(rawTk, P);
      const nodeOf = t => {
        if (t == null) return "0";
        const kl = t.toLowerCase();
        if (map?.has(kl)) return map.get(kl);
        return isGnd(t) || !prefix ? t : prefix + t;
      };
      const ref = topRef || rawTk[0];
      if (L === "X") {
        const {items: nodesTk, params: instOv} = splitParams(tk.slice(1));
        const subName = nodesTk.pop(), def = deck.subckts?.[String(subName).toLowerCase()];
        if (!def) { warnings.push(name + ": subcircuit " + subName + " not found for power integration."); return; }
        const subP = {...P};
        for (const [k, v] of Object.entries(def.defaults || {})) { const n0 = evalTok(v, P); if (Number.isFinite(n0)) subP[k] = n0; }
        for (const [k, v] of Object.entries(instOv)) { const n0 = evalTok(v, P); if (Number.isFinite(n0)) subP[k] = n0; }
        const m = new Map(def.ports.map((p, i) => [p.toLowerCase(), nodeOf(nodesTk[i])]));
        for (const child of def.elements) visit(child, name + ".", m, depth + 1, subP, ref);
        return;
      }
      if (L === "K" || L === "A") return;
      const rec = {name, ref, letter: L};
      if (L === "R") {
        const inst = kv(tk.slice(4));
        const r = evalTok(tk[3], P) * polyTemp(inst.tc1 != null ? S.num(inst.tc1) : (inst.tc != null ? S.num(inst.tc) : 0), inst.tc2 != null ? S.num(inst.tc2) : 0);
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), r});
      } else if (L === "C") {
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), c: evalTok(tk[3], P)});
      } else if (L === "L") {
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), l: evalTok(tk[3], P)});
      } else if (L === "V" || L === "I") {
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2])});
      } else if (L === "E" || L === "G") {
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), cp: nodeOf(tk[3]), cn: nodeOf(tk[4]), g: evalTok(tk[5], P)});
      } else if (L === "F" || L === "H") {
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), ctrl: prefix + tk[3], g: evalTok(tk[4], P)});
      } else if (L === "S") {
        const m = deck.models[String(tk[5] || "").toLowerCase()];
        const sw = swParamsOf(m?.params || {}, "von", "voff", "vt", "vh", 0.5, 0.05, 1e-3);
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), cp: nodeOf(tk[3]), cn: nodeOf(tk[4]), sw});
      } else if (L === "W") {
        const m = deck.models[String(tk[4] || "").toLowerCase()];
        const sw = swParamsOf(m?.params || {}, "ion", "ioff", "it", "ih", 0.001, 1e-4, 1e-6);
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), ctrl: prefix + tk[3], sw});
      } else if (L === "D") {
        const m = deck.models[String(tk[3] || "").toLowerCase()], p = m?.params || {};
        const area = Number.isFinite(S.num(tk[4])) ? S.num(tk[4]) : 1, nn = p.n ?? 1;
        const is = (p.is ?? 1e-14) * area * isTempScale(p.eg ?? 1.11, p.xti ?? 3, nn);
        const rs = ((p.rs ?? 0) / area) * polyTemp(p.trs1, p.trs2), nvt = nn * VT_T;
        Object.assign(rec, {a: nodeOf(tk[1]), k: nodeOf(tk[2]), is, rs, nvt, bv: p.bv, ibv: p.ibv ?? 1e-3});
      } else if (L === "Q") {
        const [mi, m] = pickModel(tk, 4), p = m?.params || {}, pol = m?.type === "pnp" ? -1 : 1;
        const area = mi >= 0 && Number.isFinite(S.num(tk[mi + 1])) ? S.num(tk[mi + 1]) : 1;
        const is = (p.is ?? 1e-16) * area * isTempScale(p.eg ?? 1.11, p.xti ?? 3, 1);
        const bf = (p.bf ?? 100) * (temp === tnom ? 1 : Math.pow(tRatio, p.xtb ?? 0)), br = p.br ?? 1;
        const vaf = p.vaf || Infinity, vtf = (p.nf ?? 1) * VT_T, vtr = (p.nr ?? 1) * VT_T;
        Object.assign(rec, {c: nodeOf(tk[1]), b: nodeOf(tk[2]), e: nodeOf(tk[3]), pol, is, bf, br, vaf, vtf, vtr});
      } else if (L === "M") {
        const [mi, m] = pickModel(tk, 4), p = m?.params || {}, pol = m?.type === "pmos" ? -1 : 1;
        const inst = mi >= 0 ? kv(tk.slice(mi + 1)) : {};
        const w = inst.w != null ? S.num(inst.w) : p.w ?? 1e-4, l = inst.l != null ? S.num(inst.l) : p.l ?? 1e-4;
        const beta = (p.kp ?? 2e-5) * (temp === tnom ? 1 : Math.pow(tRatio, -1.5)) * w / l;
        Object.assign(rec, {d: nodeOf(tk[1]), g: nodeOf(tk[2]), s: nodeOf(tk[3]), pol, beta, vth: pol * (p.vto ?? 0), lambda: p.lambda ?? 0});
      } else if (L === "B") {
        let compiled = null;
        try { compiled = EX.compile(el.parsed, P, evalOpts); } catch { compiled = null; }
        const vars = (el.parsed?.vars || []).map(v => v.t === "v" ? {kind: "v", node: nodeOf(v.node)} : {kind: "i", name: prefix + v.name});
        Object.assign(rec, {a: nodeOf(tk[1]), b: nodeOf(tk[2]), kind: el.kind, compiled, vars});
      }
      flat.push(rec);
    }
    for (const el of deck.elements || []) visit(el, "", null, 0, rootP, null);
    return flat;
  }

  // Solve diode current with optional series resistance RS at terminal voltage vt = V(a) - V(k).
  function diodeCurrent(d, vt, gmin) {
    if (!(d.rs > 0)) {
      let id = d.is * (expl(vt / d.nvt) - 1) + gmin * vt;
      if (d.bv != null) id -= d.ibv * expl(-(vt + d.bv) / d.nvt);
      return id;
    }
    // Solve f(vd) = vd + rs * id(vd) - vt = 0
    let vd = Math.min(vt, d.nvt * Math.log(Math.max(1, (Math.abs(vt) / d.rs) / d.is + 1)));
    if (vt < 0) vd = Math.max(vt, d.bv != null ? -d.bv : vt);
    for (let it = 0; it < 12; it++) {
      let id = d.is * (expl(vd / d.nvt) - 1) + gmin * vd;
      let gd = d.is * dexpl(vd / d.nvt) / d.nvt + gmin;
      if (d.bv != null) {
        const a = -(vd + d.bv) / d.nvt;
        id -= d.ibv * expl(a);
        gd += d.ibv * dexpl(a) / d.nvt;
      }
      const f = vd + d.rs * id - vt, df = 1 + d.rs * gd;
      const step = f / df;
      vd -= Math.max(-5 * d.nvt, Math.min(5 * d.nvt, step));
      if (Math.abs(step) < 1e-11) break;
    }
    let id = d.is * (expl(vd / d.nvt) - 1) + gmin * vd;
    if (d.bv != null) id -= d.ibv * expl(-(vd + d.bv) / d.nvt);
    return id;
  }

  // Evaluate instantaneous power p[k] and terminal current i[k] arrays for one flattened element on the window grid.
  function evalElementPower(dev, sigs, sampleAt, times, temp, gmin) {
    const m = times.length;
    const p = new Float64Array(m), cur = new Float64Array(m);
    const needNodes = nodes => {
      const missing = [];
      for (const nd of nodes) if (nd != null && !isGnd(nd) && !sigs.hasVoltage(nd)) missing.push(nd);
      return missing;
    };
    const getV = node => sampleSeries(sigs.voltage(node), sampleAt);
    const getI = name => { const arr = sigs.current(name); return arr ? sampleSeries(arr, sampleAt) : null; };
    const checkFinite = (a, b) => {
      for (let k = 0; k < m; k++) if (!Number.isFinite(a[k]) || !Number.isFinite(b[k])) return false;
      return true;
    };
    const L = dev.letter;

    if (L === "R") {
      if (!(dev.r > 0)) return {error: "non-positive resistance"};
      const miss = needNodes([dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vb = getV(dev.b), directI = getI(dev.name);
      for (let k = 0; k < m; k++) {
        const v = va[k] - vb[k], i = directI ? directI[k] : v / dev.r;
        cur[k] = i; p[k] = v * i;
      }
      return checkFinite(p, cur) ? {p, cur, method: directI ? "branch" : "v2/R"} : {nonFinite: true};
    }
    if (L === "S" || L === "W") {
      const miss = needNodes(L === "S" ? [dev.a, dev.b, dev.cp, dev.cn] : [dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vb = getV(dev.b), sw = dev.sw;
      const directI = getI(dev.name);
      let cArr = null;
      if (!directI) {
        if (L === "S") {
          const vcp = getV(dev.cp), vcn = getV(dev.cn);
          cArr = new Float64Array(m);
          for (let k = 0; k < m; k++) cArr[k] = vcp[k] - vcn[k];
        } else {
          cArr = getI(dev.ctrl);
          if (!cArr) return {missing: ["i(" + dev.ctrl + ")"]};
        }
      }
      for (let k = 0; k < m; k++) {
        const v = va[k] - vb[k];
        let i;
        if (directI) i = directI[k];
        else {
          const th = Math.tanh(sw.dir * (cArr[k] - sw.th) / sw.span);
          const g = sw.goff + (sw.gon - sw.goff) * 0.5 * (1 + th);
          i = g * v;
        }
        cur[k] = i; p[k] = v * i;
      }
      return checkFinite(p, cur) ? {p, cur, method: directI ? "branch" : "switch-model"} : {nonFinite: true};
    }
    if (L === "D") {
      const miss = needNodes([dev.a, dev.k]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vk = getV(dev.k), directI = getI(dev.name);
      for (let k = 0; k < m; k++) {
        const vt = va[k] - vk[k];
        const id = directI ? directI[k] : diodeCurrent(dev, vt, gmin);
        cur[k] = id; p[k] = vt * id;
      }
      return checkFinite(p, cur) ? {p, cur, method: directI ? "branch" : "diode-model"} : {nonFinite: true};
    }
    if (L === "M") {
      const miss = needNodes([dev.d, dev.g, dev.s]);
      if (miss.length) return {missing: miss};
      const vd = getV(dev.d), vg = getV(dev.g), vs = getV(dev.s), directI = getI(dev.name);
      for (let k = 0; k < m; k++) {
        const vdsTerm = vd[k] - vs[k];
        let id;
        if (directI) id = directI[k];
        else {
          const vgs = dev.pol * (vg[k] - vs[k]), vds = dev.pol * vdsTerm;
          const rev = vds < 0, vgsN = rev ? vgs - vds : vgs, vdsN = rev ? -vds : vds;
          const vov = vgsN - dev.vth, cl = 1 + dev.lambda * vdsN;
          let iMag = 0;
          if (vov > 0) iMag = vdsN < vov ? dev.beta * (vov * vdsN - 0.5 * vdsN * vdsN) * cl : 0.5 * dev.beta * vov * vov * cl;
          iMag += gmin * vdsN;
          id = rev ? -dev.pol * iMag : dev.pol * iMag;
        }
        cur[k] = id; p[k] = vdsTerm * id;
      }
      return checkFinite(p, cur) ? {p, cur, method: directI ? "branch" : "mosfet-model"} : {nonFinite: true};
    }
    if (L === "Q") {
      const miss = needNodes([dev.c, dev.b, dev.e]);
      if (miss.length) return {missing: miss};
      const vc = getV(dev.c), vb = getV(dev.b), ve = getV(dev.e);
      for (let k = 0; k < m; k++) {
        const vbe = dev.pol * (vb[k] - ve[k]), vbc = dev.pol * (vb[k] - vc[k]);
        const iF = dev.is * (expl(vbe / dev.vtf) - 1) + gmin * vbe;
        const iR = dev.is * (expl(vbc / dev.vtr) - 1) + gmin * vbc;
        const kq = 1 - vbc / dev.vaf;
        const ic = dev.pol * ((iF - iR) * kq - iR / dev.br);
        const ib = dev.pol * (iF / dev.bf + iR / dev.br);
        cur[k] = ic;
        p[k] = (vc[k] - ve[k]) * ic + (vb[k] - ve[k]) * ib;
      }
      return checkFinite(p, cur) ? {p, cur, method: "bjt-model"} : {nonFinite: true};
    }
    if (L === "L") {
      const miss = needNodes([dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const iL = getI(dev.name);
      if (!iL) return {missing: ["i(" + dev.name + ")"]};
      const va = getV(dev.a), vb = getV(dev.b);
      for (let k = 0; k < m; k++) { cur[k] = iL[k]; p[k] = (va[k] - vb[k]) * iL[k]; }
      return checkFinite(p, cur) ? {p, cur, method: "branch"} : {nonFinite: true};
    }
    if (L === "C") {
      if (!(dev.c > 0)) return null;
      const miss = needNodes([dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vb = getV(dev.b);
      for (let k = 0; k < m; k++) {
        const v = va[k] - vb[k];
        let dvdt = 0;
        if (k === 0 && m > 1) dvdt = ((va[1] - vb[1]) - v) / Math.max(1e-18, times[1] - times[0]);
        else if (k === m - 1 && m > 1) dvdt = (v - (va[m - 2] - vb[m - 2])) / Math.max(1e-18, times[m - 1] - times[m - 2]);
        else if (m > 2) dvdt = ((va[k + 1] - vb[k + 1]) - (va[k - 1] - vb[k - 1])) / Math.max(1e-18, times[k + 1] - times[k - 1]);
        const ic = dev.c * dvdt;
        cur[k] = ic; p[k] = v * ic;
      }
      return checkFinite(p, cur) ? {p, cur, method: "reactive"} : {nonFinite: true};
    }
    if (L === "E" || L === "H" || (L === "B" && dev.kind === "v") || L === "V") {
      const miss = needNodes([dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const br = getI(dev.name);
      if (!br) return {missing: ["i(" + dev.name + ")"]};
      const va = getV(dev.a), vb = getV(dev.b);
      for (let k = 0; k < m; k++) { cur[k] = br[k]; p[k] = (va[k] - vb[k]) * br[k]; }
      return checkFinite(p, cur) ? {p, cur, method: "branch"} : {nonFinite: true};
    }
    if (L === "G") {
      const miss = needNodes([dev.a, dev.b, dev.cp, dev.cn]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vb = getV(dev.b), vcp = getV(dev.cp), vcn = getV(dev.cn);
      for (let k = 0; k < m; k++) {
        const i = dev.g * (vcp[k] - vcn[k]);
        cur[k] = i; p[k] = (va[k] - vb[k]) * i;
      }
      return checkFinite(p, cur) ? {p, cur, method: "vccs"} : {nonFinite: true};
    }
    if (L === "F") {
      const miss = needNodes([dev.a, dev.b]);
      if (miss.length) return {missing: miss};
      const cArr = getI(dev.ctrl);
      if (!cArr) return {missing: ["i(" + dev.ctrl + ")"]};
      const va = getV(dev.a), vb = getV(dev.b);
      for (let k = 0; k < m; k++) {
        const i = dev.g * cArr[k];
        cur[k] = i; p[k] = (va[k] - vb[k]) * i;
      }
      return checkFinite(p, cur) ? {p, cur, method: "cccs"} : {nonFinite: true};
    }
    if (L === "B" && dev.kind === "i" && dev.compiled) {
      const miss = needNodes([dev.a, dev.b, ...dev.vars.filter(v => v.kind === "v").map(v => v.node)]);
      if (miss.length) return {missing: miss};
      const va = getV(dev.a), vb = getV(dev.b);
      const varArrs = dev.vars.map(v => v.kind === "v" ? getV(v.node) : getI(v.name));
      if (varArrs.some(a => !a)) return {missing: dev.vars.filter((_, i) => !varArrs[i]).map(v => v.kind === "v" ? v.node : "i(" + v.name + ")")};
      const xv = new Array(varArrs.length);
      for (let k = 0; k < m; k++) {
        for (let j = 0; j < varArrs.length; j++) xv[j] = varArrs[j][k];
        const i = dev.compiled(xv, {time: times[k], temp}).v;
        cur[k] = i; p[k] = (va[k] - vb[k]) * i;
      }
      return checkFinite(p, cur) ? {p, cur, method: "behavioral"} : {nonFinite: true};
    }
    return null;
  }

  // Exact trapezoidal integration over uneven timesteps.
  function integrateTrap(times, ys) {
    let area = 0;
    for (let k = 1; k < times.length; k++) {
      const dt = times[k] - times[k - 1];
      if (dt > 0) area += 0.5 * (ys[k] + ys[k - 1]) * dt;
    }
    return area;
  }
  function rmsTrap(times, ys, duration) {
    if (!(duration > 0)) return 0;
    let sq = 0;
    for (let k = 1; k < times.length; k++) {
      const dt = times[k] - times[k - 1];
      if (dt > 0) sq += 0.5 * (ys[k] * ys[k] + ys[k - 1] * ys[k - 1]) * dt;
    }
    return Math.sqrt(Math.max(0, sq / duration));
  }

  // Map SPICE element name back to schematic/PCB ref designator when exported with a prefix (e.g. XQ1 -> Q1).
  function mapRef(name, refMap) {
    if (refMap) {
      const hit = refMap[name] ?? refMap[name.toLowerCase()] ?? refMap[name.toUpperCase()];
      if (hit) return hit;
    }
    return name;
  }

  function integratePower(result, circuit, opts = {}) {
    if (!result || result.type !== "tran" || !Array.isArray(result.x) || result.x.length < 2) {
      throw Error("integratePower requires a transient (.tran) simulation result with at least 2 time samples.");
    }
    const S = getSpice(), EX = getExpr();
    const warnings = [];
    let deck = null;
    const refMap = {...(opts.refMap || {})};
    if (typeof circuit === "string") {
      deck = S.parse(circuit);
    } else if (circuit && typeof circuit === "object") {
      if (typeof circuit.text === "string") {
        deck = S.parse(circuit.text);
        if (Array.isArray(circuit.elements)) {
          for (const e of circuit.elements) {
            const elName = String(e.line || "").trim().split(/\s+/)[0];
            if (elName && e.ref) refMap[elName.toLowerCase()] = e.ref;
          }
        }
      } else if (Array.isArray(circuit.elements)) {
        deck = circuit;
      }
    }
    if (!deck) throw Error("integratePower requires a SPICE netlist string, parsed deck, or exported design.");

    const xs = result.x;
    for (let i = 0; i < xs.length; i++) {
      if (!Number.isFinite(xs[i])) throw Error("Transient time vector contains non-finite sample at index " + i + ".");
    }
    const tMin = xs[0], tMax = xs[xs.length - 1];
    if (!(tMax > tMin)) throw Error("Transient result has zero time span.");
    if (opts.startS != null && !Number.isFinite(opts.startS)) throw Error("startS must be a finite number.");
    if (opts.endS != null && !Number.isFinite(opts.endS)) throw Error("endS must be a finite number.");
    if (Number.isFinite(opts.startS) && Number.isFinite(opts.endS) && opts.startS >= opts.endS) {
      throw Error("Invalid integration window: startS (" + opts.startS + ") must be less than endS (" + opts.endS + ").");
    }

    const tailFraction = opts.tailFraction != null && Number.isFinite(opts.tailFraction)
      ? Math.max(1e-4, Math.min(1, opts.tailFraction)) : 0.2;
    const periodS = opts.periodS > 0 ? opts.periodS : detectPeriodS(deck, S);
    let startS, endS, cycles = null, mode = "tail";

    if (Number.isFinite(opts.startS) || Number.isFinite(opts.endS)) {
      startS = Number.isFinite(opts.startS) ? Math.max(tMin, opts.startS) : tMin;
      endS = Number.isFinite(opts.endS) ? Math.min(tMax, opts.endS) : tMax;
      mode = "explicit";
      if (periodS > 0) cycles = (endS - startS) / periodS;
    } else if (periodS > 0 && periodS <= (tMax - tMin) * 1.0001) {
      const wantDur = opts.cycles > 0 ? opts.cycles * periodS : tailFraction * (tMax - tMin);
      cycles = Math.max(1, Math.min(Math.floor((tMax - tMin) / periodS), Math.round(wantDur / periodS) || 1));
      endS = tMax;
      startS = Math.max(tMin, endS - cycles * periodS);
      mode = "cycles";
    } else {
      endS = tMax;
      startS = Math.max(tMin, tMax - tailFraction * (tMax - tMin));
      mode = "tail";
    }
    const durationS = endS - startS;
    if (!(durationS > 0)) throw Error("Invalid integration window [" + startS + ", " + endS + "].");

    const {times, sampleAt} = sliceWindow(xs, startS, endS);
    const sigs = buildSignalIndex(result);
    const temp = Number.isFinite(result.temp) ? result.temp : (deck.options?.temp != null ? S.num(deck.options.temp) : 27);
    const gmin = deck.options?.gmin != null ? S.num(deck.options.gmin) : 1e-12;
    const flatDevs = flattenDeck(deck, S, EX, temp, warnings);
    const includeSources = !!opts.includeSources;

    // Aggregate instantaneous power by top-level component reference (so subcircuits sum child dissipation).
    const grouped = new Map();
    for (const dev of flatDevs) {
      if ((dev.letter === "V" || dev.letter === "I") && !includeSources) continue;
      // Skip internal sub-elements if their parent was already a source and !includeSources
      const ev = evalElementPower(dev, sigs, sampleAt, times, temp, gmin);
      if (!ev || ev.missing || ev.nonFinite || ev.error) {
        if (ev?.missing) warnings.push(dev.name + ": skipped (missing waveform signal: " + ev.missing.join(", ") + ").");
        else if (ev?.nonFinite) warnings.push(dev.name + ": skipped (non-finite NaN/Inf waveform sample).");
        else if (ev?.error) warnings.push(dev.name + ": skipped (" + ev.error + ").");
        else if (dev.letter !== "C" && dev.letter !== "L") warnings.push(dev.name + ": could not evaluate power dissipation (missing waveform signals).");
        continue;
      }
      const ref = mapRef(dev.ref, refMap);
      let g = grouped.get(ref);
      if (!g) {
        g = {ref, element: dev.ref, types: new Set(), methods: new Set(), p: new Float64Array(times.length), maxIrms: 0, reactiveOnly: true};
        grouped.set(ref, g);
      }
      g.types.add(dev.letter);
      g.methods.add(ev.method);
      if (dev.letter !== "C" && dev.letter !== "L") g.reactiveOnly = false;
      for (let k = 0; k < times.length; k++) g.p[k] += ev.p[k];
      const irms = rmsTrap(times, ev.cur, durationS);
      if (irms > g.maxIrms) g.maxIrms = irms;
    }

    const losses = [];
    const byRef = Object.create(null);
    let totalW = 0;
    for (const g of grouped.values()) {
      const avgW = integrateTrap(times, g.p) / durationS;
      let peakW = 0;
      for (let k = 0; k < g.p.length; k++) { const a = Math.abs(g.p[k]); if (a > peakW) peakW = a; }
      // Pure ideal reactive elements (L, C without ESR) have ~0 average real power; omit tiny numerical residuals unless dissipative.
      if (g.reactiveOnly && Math.abs(avgW) < Math.max(1e-6, peakW * 1e-3) && !opts.includeReactive) continue;
      const powerW = Math.max(0, avgW);
      totalW += powerW;
      byRef[g.ref] = powerW;
      losses.push({
        ref: g.ref,
        element: g.element,
        type: [...g.types].join("+"),
        powerW,
        signedPowerW: avgW,
        peakW,
        rmsCurrentA: g.maxIrms,
        method: [...g.methods].join("+")
      });
    }
    losses.sort((a, b) => b.powerW - a.powerW || a.ref.localeCompare(b.ref));
    return {
      window: {startS, endS, durationS, cycles, periodS, mode},
      losses,
      byRef,
      totalW,
      warnings
    };
  }

  const api = {integratePower, interpAt, detectPeriodS};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpicePower = api;
})();
