"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleStackupMaterials && typeof require === "function") require("../pcb-stackup/stackup-materials.js");

// Controlled-impedance field-solver substitute: closed-form quasi-TEM models
// for the transmission lines a PCB stack-up produces. Lengths are mm (any
// consistent unit works for the impedances; losses and delay assume mm).
//
// Models and their expected accuracy against a 2D field solver (quasi-static,
// smooth copper, within the stated ranges):
//  * Microstrip: Hammerstad & Jensen (1980, IEEE MTT-S Digest), Z0 within
//    0.2 % and eps_eff within 0.2 % for 0.01 <= w/h <= 100, er <= 128 at t = 0.
//    Strip thickness by H&J's Wheeler-derived width correction (about 1 %).
//    Dispersion eps_eff(f) by Kirschning & Jansen (1982), 0.6 % up to 60 GHz.
//  * Coated / embedded microstrip (solder mask, coverlay, buried outer layer):
//    a filling-factor model. The part of the field that sees air in the
//    uncoated line, (1 - q), is replaced by the coating with weight
//    1 - exp(-2 c / h). It reproduces the IPC-2141A embedded microstrip
//    within about 2 % and the 1-3 % drop a thin solder mask causes. Expect
//    +/-3 % on top of the base model.
//  * Symmetric stripline: Cohn (1954) exact conformal map at t = 0; Wheeler
//    (1978) for thick strips, within 0.5 % for w/(b-t) > 0.1.
//  * Offset (asymmetric) stripline: parallel combination of two symmetric
//    striplines of spacing 2 h1 + t and 2 h2 + t (Wadell 3.5.3 / IPC-2141),
//    about 2-5 % for h2/h1 < 3 (+7 % at 5, +11 % at 10; warned above 3).
//  * Edge-coupled stripline: Cohn (1955) exact even/odd modes at t = 0. For
//    t > 0 a capacitance decomposition (Wheeler single line plus Cohn's
//    coupling and a fading gap-wall term) with a correction table from a 2D
//    finite-difference solver: within 0.6 % of the solver (itself within
//    0.3 % of Cohn's exact t = 0 solution) for 0.1 <= w/b <= 2,
//    t/b <= 0.25, s/b >= 0.1 (120 grid and 34 off-grid points); 1.1 % at
//    t/b = 0.28. Outside that range it extrapolates and warns.
//  * Edge-coupled microstrip: Kirschning & Jansen (1984) at t = 0, within
//    0.5 % of the solver (11 points) and stated within 1 % for 0.1 <= w/h,
//    s/h <= 10, er <= 18; Jansen's thickness widths, calibrated (see
//    coupledMicro): within about 1.2 % at t > 0.
//  * Coplanar waveguide with ground (conductor-backed CPW): Ghione & Naldi
//    conformal mapping as given by Wadell 3.4.3, plus Gupta's thickness
//    correction; about 3-5 % when the side grounds are wide and stitched.
//  * Differential CPW and coplanar stripline: superposition of the coupled
//    line and the coplanar-ground capacitances; about 5-10 %.
// Losses: conductor loss by Wheeler's incremental-inductance rule on the
// models above (includes edge current crowding; smooth copper unless
// `rough` gives an rms roughness, Hammerstad-Jensen factor); dielectric loss
// from Df (Pozar 3.198, 3.30). Treat them as estimates (+/-20 %).
globalThis.WaffleImpedance = (() => {
  const PI = Math.PI, ETA0 = 376.730313, C0 = 299.792458 /* mm/ns */, MU0 = 4e-7 * PI, SIGMA_CU = 5.8e7;
  const PS_PER_MM = 1000 / C0;
  const finite = Number.isFinite;
  const sq = x => x * x;
  const coth = x => 1 / Math.tanh(x);

  // ---- Complete elliptic integrals via the arithmetic-geometric mean ----
  function agm(a, b) {
    for (let i = 0; i < 40 && Math.abs(a - b) > 1e-15 * a; i++) [a, b] = [(a + b) / 2, Math.sqrt(a * b)];
    return (a + b) / 2;
  }
  // K(k)/K(k') with k' = sqrt(1 - k^2), stable at both ends.
  function kRatio(k) {
    k = Math.min(Math.max(k, 1e-300), 1 - 1e-16);
    const kp = Math.sqrt(1 - k * k);
    return agm(1, k) / agm(1, kp);
  }

  // ---- Microstrip: Hammerstad & Jensen ----
  function z01(u) {
    const f = 6 + (2 * PI - 6) * Math.exp(-Math.pow(30.666 / u, 0.7528));
    return ETA0 / (2 * PI) * Math.log(f / u + Math.sqrt(1 + 4 / (u * u)));
  }
  function eeHJ(u, er) {
    const a = 1 + Math.log((u ** 4 + sq(u / 52)) / (u ** 4 + 0.432)) / 49 + Math.log(1 + (u / 18.1) ** 3) / 18.7;
    const b = 0.564 * Math.pow((er - 0.9) / (er + 3), 0.053);
    return (er + 1) / 2 + (er - 1) / 2 * Math.pow(1 + 10 / u, -a * b);
  }
  // Single microstrip, uncoated. Returns {z, ee, ur} (ur = effective w/h).
  function microstrip(w, h, t, er) {
    const u = w / h;
    let u1 = u, ur = u;
    if (t > 0) {
      const T = t / h, du1 = T / PI * Math.log(1 + 4 * Math.E / (T * sq(coth(Math.sqrt(6.517 * u)))));
      u1 = u + du1; ur = u + 0.5 * (1 + 1 / Math.cosh(Math.sqrt(Math.max(0, er - 1)))) * du1;
    }
    const eer = eeHJ(ur, er), zr = z01(ur);
    return {z:zr / Math.sqrt(eer), ee:eer * sq(z01(u1) / zr), ur};
  }
  // Kirschning & Jansen dispersion: eps_eff at f GHz (h in mm).
  function dispersion(ee0, er, u, h, f) {
    if (!(f > 0) || er <= 1) return ee0;
    const fn = f * h;
    const P1 = 0.27488 + (0.6315 + 0.525 / Math.pow(1 + 0.0157 * fn, 20)) * u - 0.065683 * Math.exp(-8.7513 * u);
    const P2 = 0.33622 * (1 - Math.exp(-0.03442 * er));
    const P3 = 0.0363 * Math.exp(-4.6 * u) * (1 - Math.exp(-Math.pow(fn / 38.7, 4.97)));
    const P4 = 1 + 2.751 * (1 - Math.exp(-Math.pow(er / 15.916, 8)));
    const P = P1 * P2 * Math.pow((0.1844 + P3 * P4) * fn, 1.5763);
    return er - (er - ee0) / (1 + P);
  }
  // Coating (solder mask, coverlay, prepreg above an embedded line).
  function coat(z, ee, er, cover, h) {
    if (!cover || !(cover.t > 0) || !(cover.er >= 1) || er <= 1) return {z, ee};
    const q = (ee - 1) / (er - 1), w = 1 - Math.exp(-2 * cover.t / h);
    const ec = ee + (1 - q) * w * (cover.er - 1);
    return {z:z * Math.sqrt(ee / ec), ee:ec};
  }

  // Kirschning & Jansen (1984, IEEE MTT-32 pp. 83-90) coupled microstrip,
  // static even/odd modes at zero thickness: {even:{z, ee}, odd:{z, ee}}.
  // Stated within 1 % for 0.1 <= u <= 10, 0.1 <= g <= 10, er <= 18; its
  // even/odd values tend to the single line as g grows.
  function kjModes(u, g, er) {
    const ee = eeHJ(u, er), z0 = z01(u) / Math.sqrt(ee);
    const v = u * (20 + g * g) / (10 + g * g) + g * Math.exp(-g);
    const eeE = eeHJ(v, er);
    const a0 = 0.7287 * (ee - (er + 1) / 2) * (1 - Math.exp(-0.179 * u));
    const b0 = 0.747 * er / (0.15 + er), c0 = b0 - (b0 - 0.207) * Math.exp(-0.414 * u), d0 = 0.593 + 0.694 * Math.exp(-0.562 * u);
    const eeO = ((er + 1) / 2 + a0 - ee) * Math.exp(-c0 * Math.pow(g, d0)) + ee;
    const Q1 = 0.8695 * Math.pow(u, 0.194), Q2 = 1 + 0.7519 * g + 0.189 * Math.pow(g, 2.31);
    const Q3 = 0.1975 + Math.pow(16.6 + Math.pow(8.4 / g, 6), -0.387) + Math.log(Math.pow(g, 10) / (1 + Math.pow(g / 3.4, 10))) / 241;
    const Q4 = 2 * Q1 / Q2 / (Math.exp(-g) * Math.pow(u, Q3) + (2 - Math.exp(-g)) * Math.pow(u, -Q3));
    const Q5 = 1.794 + 1.14 * Math.log(1 + 0.638 / (g + 0.517 * Math.pow(g, 2.43)));
    const Q6 = 0.2305 + Math.log(Math.pow(g, 10) / (1 + Math.pow(g / 5.8, 10))) / 281.3 + Math.log(1 + 0.598 * Math.pow(g, 1.154)) / 5.1;
    const Q7 = (10 + 190 * g * g) / (1 + 82.3 * g ** 3), Q8 = Math.exp(-6.5 - 0.95 * Math.log(g) - Math.pow(g / 0.15, 5));
    const Q9 = Math.log(Q7) * (Q8 + 1 / 16.5), Q10 = (Q2 * Q4 - Q5 * Math.exp(Math.log(u) * Q6 * Math.pow(u, -Q9))) / Q2;
    return {even:{z:z0 * Math.sqrt(ee / eeE) / (1 - z0 / ETA0 * Math.sqrt(ee) * Q4), ee:eeE},
      odd:{z:z0 * Math.sqrt(ee / eeO) / (1 - z0 / ETA0 * Math.sqrt(ee) * Q10), ee:eeO}};
  }
  // Coupled microstrip: Kirschning & Jansen (t = 0) with Jansen's strip-
  // thickness widths (as used with KJ in Qucs and ADS MCLIN): the even mode
  // widens by dW (1 - 0.5 exp(-0.69 dW / dt)), the odd mode by dt = 2 t h /
  // (er s) more (the gap walls); dW is H&J's thickness widening. C comes from
  // the dielectric widths, Ca from the air-filled widths (dW = H&J's du1),
  // and C is scaled by H&J's Z01(u1) / Z01(ur) so a wide gap gives H&J's
  // thick single line exactly. In the air-filled odd mode only 0.75 of dt is
  // added: calibrated against a 2D finite-difference solver (12 points,
  // t/h 0.17-0.7, er 3.4-4.4), Zodd/Zeven within 1.2 % and eps_eff within
  // 0.8 % there; plain Jansen (1.0) put Zodd 1-3.5 % and eps_eff,odd up to
  // 7 % low. Capacitances normalised to eps0.
  function coupledMicro(w, h, t, er, s) {
    const u = w / h, g = Math.max(s / h, 1e-6), T = t > 0 ? t / h : 0;
    const du1 = T > 0 ? T / PI * Math.log(1 + 4 * Math.E / (T * sq(coth(Math.sqrt(6.517 * u))))) : 0;
    const widths = e => {
      if (!(T > 0)) return {ue:u, uo:u};
      const dW = e > 1 ? 0.5 * (1 + 1 / Math.cosh(Math.sqrt(e - 1))) * du1 : du1, dt = 2 * T / (e * g);
      const ue = u + dW * (1 - 0.5 * Math.exp(-0.69 * dW / dt));
      return {ue, uo:ue + (e > 1 ? 1 : 0.75) * dt};
    };
    const pick = (ws, e) => ({even:kjModes(ws.ue, g, e).even, odd:kjModes(ws.uo, g, e).odd});
    const d = pick(widths(er), er), a = pick(widths(1), 1), one = microstrip(w, h, t, er);
    // C from the dielectric widths, Ca from the air widths; C is scaled by
    // H&J's Z01(u1) / Z01(ur) so the single-line limit is H&J's thick line.
    const k = z01(u + du1) / z01(one.ur);
    const mode = (c, ca) => ({z:ETA0 / Math.sqrt(c * ca), ee:c / ca, c, ca});
    const cOf = m => k * ETA0 * Math.sqrt(m.ee) / m.z, caOf = m => ETA0 / m.z;
    return {single:mode(ETA0 * Math.sqrt(one.ee) / one.z, ETA0 / (one.z * Math.sqrt(one.ee))), even:mode(cOf(d.even), caOf(a.even)), odd:mode(cOf(d.odd), caOf(a.odd)), ur:one.ur};
  }
  // Conductor-backed coplanar waveguide (centre w, gaps g, substrate h).
  function cpwg(w, h, t, er, g) {
    if (t > 0) {const D = 1.25 * t / PI * (1 + Math.log(4 * PI * w / t)); w += D; g = Math.max(g - D, g * 0.2);}
    const k = w / (w + 2 * g), k3 = Math.tanh(PI * w / (4 * h)) / Math.tanh(PI * (w + 2 * g) / (4 * h));
    const r1 = kRatio(k), r3 = kRatio(k3), x = r3 / r1;
    const ee = (1 + er * x) / (1 + x);
    const z = 60 * PI / Math.sqrt(ee) / (r1 + r3);
    return {z, ee, c:ETA0 * Math.sqrt(ee) / z, ca:ETA0 / (z * Math.sqrt(ee))};
  }

  // ---- Stripline ----
  function stripCohn(w, b) { // t = 0, er = 1
    const k = 1 / Math.cosh(PI * w / (2 * b));
    return 30 * PI * kRatio(k);
  }
  function stripWheeler(w, b, t) { // er = 1
    if (!(t > 0)) return stripCohn(w, b);
    const x = t / b, n = 2 / (1 + 2 / 3 * x / (1 - x));
    const dw = x / (PI * (1 - x)) * (1 - 0.5 * Math.log(sq(x / (2 - x)) + Math.pow(0.0796 * x / (w / b + 1.1 * x), n)));
    const m = w / (b - t) + dw, p = 8 / (PI * m);
    return 30 * Math.log(1 + 4 / (PI * m) * (p + Math.sqrt(p * p + 6.27)));
  }
  // Symmetric edge-coupled stripline in air (ground spacing b, strip t):
  // {single, even, odd} impedances.
  // t = 0: Cohn (1955), exact. t > 0: capacitances per strip, normalised to
  // eps0 (C = eta0 / Z in air): C_mode = C_single + kappa_mode * dC_mode, with
  //   C_single  Wheeler's thick single stripline (0.5 %),
  //   dC_odd  = r (C_odd0 - C_single0) + (2 t / s) exp(-2 s / (b - t)),
  //   dC_even = r (C_even0 - C_single0),
  // where C_mode0 are Cohn's exact zero-thickness values and r = Cf'(t) /
  // Cf'(0) is Cohn's fringe ratio. The gap-wall term is the odd-mode parallel
  // plate between the strip sides, fading once the gap exceeds the plate
  // spacing (Cohn's own 2t/s term never fades and made Zodd 3-13 % low).
  // kappa is a correction table from a 2D finite-difference Laplace solve
  // (quasi-static, graded mesh, energy capacitance; validated against Cohn's
  // exact t = 0 solution within 0.3 %), interpolated in ln(w/b), t/b and
  // ln(s/b): kappa = 1 at t = 0, and dC -> 0 recovers the single line as s
  // grows. Accuracy against the solver: see coupledRange and tests/impedance.cjs.
  const KW = [0.1, 0.2, 0.35, 0.6, 1, 2], KT = [0, 0.03, 0.07, 0.15, 0.25], KS = [0.1, 0.2, 0.4, 0.8, 1.6];
  // kappa[w][t][s] for t/b = 0.03 ... 0.25 (t = 0 is 1), odd then even.
  const KAPPA_ODD = [
    1.0011,1.0133,1.0242,1.023,0.9105,0.9917,1.0092,1.0308,1.0386,0.9175,1.0061,1.0337,1.0761,1.1177,1.031,1.042,1.0949,1.1817,1.3002,1.3238,
    0.9808,0.9877,0.9939,0.9911,0.8932,0.9659,0.9751,0.9883,0.9913,0.8854,0.977,0.9924,1.0205,1.0495,0.971,1.0124,1.0484,1.1121,1.2026,1.2117,
    0.9714,0.9757,0.9795,0.9757,0.8848,0.9526,0.9574,0.966,0.9665,0.868,0.9607,0.9689,0.989,1.0114,0.9367,0.995,1.0211,1.0719,1.1483,1.15,
    0.9671,0.9701,0.9728,0.9686,0.8801,0.9461,0.9486,0.9551,0.9543,0.859,0.9525,0.957,0.9731,0.9925,0.9198,0.9862,1.0072,1.0518,1.1216,1.1202,
    0.966,0.9686,0.971,0.9666,0.8776,0.9443,0.9462,0.952,0.9509,0.855,0.9502,0.9537,0.9688,0.9874,0.9138,0.9838,1.0035,1.0466,1.1148,1.1122,
    0.9659,0.9685,0.9708,0.9664,0.8767,0.9441,0.9459,0.9516,0.9504,0.854,0.95,0.9533,0.9683,0.987,0.9135,0.9835,1.0032,1.0461,1.114,1.1101
  ];
  const KAPPA_EVEN = [
    1.1488,1.1645,1.1845,1.21,1.3187,1.2826,1.3186,1.3615,1.4077,1.5346,1.505,1.5832,1.677,1.7685,1.9343,1.7771,1.9026,2.0648,2.22,2.4353,
    1.0903,1.1019,1.1181,1.14,1.2348,1.1819,1.2076,1.241,1.2793,1.3875,1.349,1.4031,1.474,1.5477,1.6864,1.5674,1.6526,1.7723,1.8945,2.0728,
    1.0628,1.0726,1.0871,1.1077,1.1961,1.133,1.1541,1.1834,1.2185,1.3182,1.2715,1.3149,1.3755,1.4414,1.568,1.4622,1.5299,1.6308,1.7394,1.9044,
    1.0505,1.0596,1.0735,1.0936,1.1798,1.1108,1.13,1.1576,1.1914,1.2874,1.236,1.2751,1.3314,1.3942,1.5161,1.4142,1.4749,1.5681,1.6709,1.8285,
    1.0474,1.0564,1.0702,1.0903,1.1772,1.1052,1.124,1.1512,1.1848,1.282,1.2272,1.2653,1.3206,1.3826,1.5043,1.4025,1.4617,1.5532,1.6546,1.8122,
    1.0471,1.056,1.0698,1.0899,1.1754,1.1047,1.1234,1.1506,1.1842,1.2825,1.2264,1.2644,1.3196,1.3814,1.5027,1.4014,1.4606,1.5519,1.6531,1.8136
  ];
  function cfStrip(t, b) {return 2 / PI * Math.log((2 * b - t) / (b - t)) - (t > 0 ? t / (PI * b) * Math.log(t * (2 * b - t) / sq(b - t)) : 0);}
  function coupledBase(w, b, t, s) {
    const a = Math.tanh(PI * w / (2 * b)), c = PI * (w + s) / (2 * b);
    const ce0 = ETA0 / (30 * PI / kRatio(a * Math.tanh(c))), co0 = ETA0 / (30 * PI / kRatio(a * coth(c))), cs0 = ETA0 / stripCohn(w, b);
    const r = cfStrip(t, b) / cfStrip(0, b);
    return {odd:r * (co0 - cs0) + (t > 0 ? 2 * t / s * Math.exp(-2 * s / (b - t)) : 0), even:r * (ce0 - cs0), ce0, co0};
  }
  // Index and weight of x in an ascending node list (clamped at the ends).
  function at(nodes, x, log) {
    const f = log ? Math.log : v => v, n = nodes.length;
    if (x <= nodes[0]) return [0, 0];
    if (x >= nodes[n - 1]) return [n - 2, 1];
    let i = 0; while (x > nodes[i + 1]) i++;
    return [i, (f(x) - f(nodes[i])) / (f(nodes[i + 1]) - f(nodes[i]))];
  }
  function kappa(table, wb, tb, sb) {
    const [i, u] = at(KW, wb, true), [j, v] = at(KT, tb, false), [k, q] = at(KS, sb, true);
    const val = (a, b, c) => b === 0 ? 1 : table[(a * 4 + b - 1) * 5 + c];
    let out = 0;
    for (const [di, wi] of [[0, 1 - u], [1, u]]) for (const [dj, wj] of [[0, 1 - v], [1, v]]) for (const [dk, wk] of [[0, 1 - q], [1, q]]) {
      const wt = wi * wj * wk;
      if (wt) out += wt * val(i + di, j + dj, k + dk);
    }
    return out;
  }
  // Where the table extrapolates: a description, or "" inside the calibrated range.
  function coupledRange(wb, tb, sb) {
    const out = [];
    if (wb < KW[0]) out.push("w/b < " + KW[0]); if (wb > KW[KW.length - 1]) out.push("w/b > " + KW[KW.length - 1]);
    if (tb > KT[KT.length - 1]) out.push("t/b > " + KT[KT.length - 1]);
    if (sb < KS[0]) out.push("s/b < " + KS[0]);
    return out.join(", ");
  }
  function coupledStripAir(w, b, t, s) {
    const zt = stripWheeler(w, b, t);
    if (!(t > 0)) {const c = coupledBase(w, b, 0, s); return {single:zt, even:ETA0 / c.ce0, odd:ETA0 / c.co0};}
    if (s > 50 * b) return {single:zt, even:zt, odd:zt};
    const c = coupledBase(w, b, t, s), cs = ETA0 / zt, wb = w / b, tb = t / b, sb = s / b;
    return {single:zt, even:ETA0 / (cs + kappa(KAPPA_EVEN, wb, tb, sb) * c.even), odd:ETA0 / (cs + kappa(KAPPA_ODD, wb, tb, sb) * c.odd)};
  }
  // Offset stripline: combine the two symmetric halves (admittances add).
  const halves = (h1, h2, t, fn) => {
    const a = fn(2 * h1 + t), b = fn(2 * h2 + t);
    const out = {};
    for (const k of Object.keys(a)) out[k] = 2 * a[k] * b[k] / (a[k] + b[k]);
    return out;
  };

  // ---- Losses (dB/mm) ----
  // Conductor loss by Wheeler's incremental-inductance rule (Wheeler 1942;
  // Pozar 4th ed. 3.9): R = (Rs / eta0) dZ0air/dn, where dZ0air/dn is the
  // change of the air-filled impedance when every copper surface (strip and
  // reference planes) recedes by n. It includes current crowding at the strip
  // edges, which the parallel-plate Rs / (Z0 W) misses (1.3-3x too high for
  // w/h <= 10). Valid while the copper is several skin depths thick.
  // Roughness (optional, rms in mm): Hammerstad & Jensen's factor
  // 1 + (2/pi) atan(1.4 (rough / skin depth)^2), at most 2.
  // Surface resistance and conductor roughness models (Hammerstad-Jensen, Groisse, Huray).
  // `rough` may be a scalar rms roughness in mm (legacy) or an object
  // {model:"hammerstad"|"groisse"|"huray", rq (um), radius|hurayRadius (um), N|hurayN, Ahex|hurayAhex, sr, ratio}.
  function surfaceR(fGHz, sigma) {return Math.sqrt(PI * fGHz * 1e9 * MU0 / sigma);}
  function skinDepthUm(fGHz, sigma) {return 1e6 / Math.sqrt(PI * fGHz * 1e9 * MU0 * sigma);}
  function roughnessFactor(rough, fGHz, sigma = SIGMA_CU) {
    if (!rough || !(fGHz > 0)) return 1;
    if (typeof rough === "number") {
      if (!(rough > 0)) return 1;
      const delta = skinDepthUm(fGHz, sigma) / 1e3; // mm
      return 1 + 2 / PI * Math.atan(1.4 * sq(rough / delta));
    }
    const model = String(rough.model || "hammerstad").toLowerCase();
    if (model === "smooth" || model === "none") return 1;
    const d = skinDepthUm(fGHz, sigma);
    if (model === "groisse") {
      const rq = rough.rq != null && rough.rq !== "" ? +rough.rq : 1;
      return rq > 0 ? 1 + Math.exp(-Math.pow(d / (2 * rq), 1.6)) : 1;
    }
    if (model === "huray") {
      const ratio = rough.ratio > 0 ? +rough.ratio : 1;
      const rRaw = rough.radius != null && rough.radius !== "" ? rough.radius : rough.hurayRadius;
      const rqRaw = rough.rq;
      const N = rough.N != null && rough.N !== "" ? +rough.N : (rough.hurayN != null && rough.hurayN !== "" ? +rough.hurayN : 14);
      const Ahex = rough.Ahex != null && rough.Ahex !== "" ? +rough.Ahex : (rough.hurayAhex != null && rough.hurayAhex !== "" ? +rough.hurayAhex : 9.4);
      const srVal = rough.sr;
      const hasSr = srVal != null && srVal !== "" && typeof srVal !== "boolean" && Number.isFinite(+srVal) && +srVal >= 0;
      const aDef = rRaw != null && rRaw !== "" ? +rRaw : (rqRaw != null && rqRaw !== "" ? +rqRaw * 0.5 : 0.5);
      const list = Array.isArray(rough.spheres) && rough.spheres.length ? rough.spheres : [{radius: aDef, N}];
      let k = ratio;
      for (const s of list) {
        const a = s.radius > 0 ? +s.radius : aDef;
        if (!(a > 0)) continue;
        const sN = s.N > 0 ? +s.N : N;
        const srf = hasSr && list.length === 1 ? +srVal : sN * 4 * PI * a * a / (Ahex > 0 ? Ahex : 9.4);
        k += 1.5 * srf / (1 + d / a + d * d / (2 * a * a));
      }
      return k;
    }
    const rq = rough.rq != null && rough.rq !== "" ? +rough.rq : 1;
    return rq > 0 ? 1 + 2 / PI * Math.atan(1.4 * sq(rq / d)) : 1;
  }
  // Frequency-dependent dielectric evaluation: causal Djordjevic-Sarkar Debye
  // relaxation (2001) or log-frequency tabular interpolation of layer.dkTable.
  function djordjevicSarkarAt(er, tanD, fRef, fGHz, f1 = 1e3, f2 = 1e12) {
    if (!(er > 1) || !(fGHz > 0)) return {er:er >= 1 ? er : 1, tanD:tanD >= 0 ? tanD : 0};
    const fr = (fRef > 0 ? fRef : 1) * 1e9, f = fGHz * 1e9;
    const lnRe = x => 0.5 * Math.log((f2 * f2 + x * x) / (f1 * f1 + x * x));
    const lnIm = x => Math.atan(x / f2) - Math.atan(x / f1);
    const k = tanD > 0 ? -er * tanD / lnIm(fr) : 0;
    const einf = er - k * lnRe(fr);
    const re = einf + k * lnRe(f), im = -k * lnIm(f);
    return {er:re > 1 ? re : 1, tanD:re > 0 ? Math.max(0, im / re) : 0};
  }
  function tableDielectricAt(points, fGHz, fallbackEr, fallbackDf) {
    const pts = points.filter(p => p && p.fGHz > 0 && p.dk >= 1).sort((a, b) => a.fGHz - b.fGHz);
    if (!pts.length) return {er:fallbackEr, tanD:fallbackDf};
    if (fGHz <= pts[0].fGHz) return {er:pts[0].dk, tanD:pts[0].df >= 0 ? pts[0].df : fallbackDf};
    const last = pts[pts.length - 1];
    if (fGHz >= last.fGHz) return {er:last.dk, tanD:last.df >= 0 ? last.df : fallbackDf};
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (fGHz >= a.fGHz && fGHz <= b.fGHz) {
        const u = (Math.log(fGHz) - Math.log(a.fGHz)) / (Math.log(b.fGHz) - Math.log(a.fGHz));
        const dfa = a.df >= 0 ? a.df : fallbackDf, dfb = b.df >= 0 ? b.df : fallbackDf;
        return {er:a.dk + (b.dk - a.dk) * u, tanD:dfa + (dfb - dfa) * u};
      }
    }
    return {er:fallbackEr, tanD:fallbackDf};
  }
  function dielectricAt(layer, fGHz, opts = {}) {
    const baseEr = layer?.dk > 0 ? +layer.dk : (layer?.er > 0 ? +layer.er : DEFAULT_DK[layer?.type] || 4.2);
    const baseDf = layer?.df >= 0 ? +layer.df : (layer?.tanD >= 0 ? +layer.tanD : 0.02);
    if (!(fGHz > 0)) return {er:baseEr, tanD:baseDf};
    const mode = opts.dispersion === true ? "djordjevic-sarkar" : (opts.dispersion || layer?.dispersion || "static");
    if (mode === "table" && Array.isArray(layer?.dkTable) && layer.dkTable.length) {
      return tableDielectricAt(layer.dkTable, fGHz, baseEr, baseDf);
    }
    if (mode === "djordjevic-sarkar" || mode === "table") {
      const fRef = layer?.dkFreq > 0 ? +layer.dkFreq : (opts.fRef > 0 ? +opts.fRef : 1);
      return djordjevicSarkarAt(baseEr, baseDf, fRef, fGHz);
    }
    return {er:baseEr, tanD:baseDf};
  }
  // zAir(n): air-filled impedance of the mode with every surface receded by n mm.
  function conductorLoss(z, zAir, scale, fGHz, sigma, rough, finishFactor = 1) {
    const n = 1e-4 * scale, dz = (zAir(n) - zAir(0)) / n; // ohm per mm
    const R = surfaceR(fGHz, sigma) / ETA0 * dz * 1e3; // ohm per m
    const kf = finishFactor > 0 ? finishFactor : 1;
    return 8.686 * R / (2 * z) / 1000 * roughnessFactor(rough, fGHz, sigma) * kf; // dB/mm
  }
  function lossDielectric(ee, er, fGHz, tanD) {
    const k0 = 2 * PI * fGHz * 1e9 / (C0 * 1e6);
    return er > 1 ? 8.686 * k0 * er * (ee - 1) * tanD / (2 * Math.sqrt(ee) * (er - 1)) / 1000 : 0;
  }

  // ---- Public solver ----
  // geom: {structure:"microstrip"|"stripline", w, t, er,
  //   microstrip: h, cover:{t, er} (mask, coverlay or dielectric above)
  //   stripline: h1 (above), h2 (below), er (weighted)
  //   s: pair gap (edge-coupled differential), g: gap to coplanar ground,
  //   etch: IPC etch factor E = t / undercut per side (0 = rectangular),
  //   freq GHz (default 1), tanD (default 0.02), sigma S/m (default copper),
  //   rough: rms copper roughness in mm (default 0, smooth)}
  // Returns impedances in ohm, eps_eff, delay ps/mm and loss dB/mm.
  // modes(): the quasi-static modes of a geometry whose width is already etched.
  function modes(g, w, warn) {
    const t = g.t > 0 ? +g.t : 0, er = +g.er;
    const s = g.s > 0 ? +g.s : 0, cg = g.g > 0 ? +g.g : 0, diff = s > 0, cop = cg > 0;
    let single, even, odd, model;
    if (g.structure === "stripline") {
      const h1 = +g.h1, h2 = +g.h2;
      if (!(h1 > 0 && h2 > 0)) return {error:"Both dielectric heights are required."};
      const sym = Math.abs(h1 - h2) <= 1e-9 * (h1 + h2), se = Math.sqrt(er);
      const air = b => {
        const c = coupledStripAir(w, b, t, diff ? s : 1e6);
        if (cop) { // coplanar ground: odd mode against a virtual ground at g.
          const side = coupledStripAir(w, b, t, 2 * cg), y = 1 / side.odd - 1 / side.single;
          return {single:1 / (1 / c.single + 2 * y), even:1 / (1 / c.even + y), odd:1 / (1 / c.odd + y)};
        }
        return c;
      };
      const z = sym ? air(2 * h1 + t) : halves(h1, h2, t, air);
      single = {z:z.single / se, ee:er};
      even = diff ? {z:z.even / se, ee:er} : single; odd = diff ? {z:z.odd / se, ee:er} : single;
      model = (sym ? "Symmetric" : "Offset") + " stripline" + (diff ? ", edge-coupled" : "") + (cop ? ", coplanar ground" : "");
      if (warn) {
        if (!sym && Math.max(h1, h2) / Math.min(h1, h2) > 3) warn.push("Strongly offset stripline: the closed form loses accuracy beyond h2/h1 = 3.");
        if (t > 0 && (diff || cop)) {
          const b = sym ? 2 * h1 + t : Math.min(h1, h2) * 2 + t, x = coupledRange(w / b, t / b, (diff ? s : 2 * cg) / b);
          if (x) warn.push("Edge-coupled stripline outside the calibrated range (" + x + "): expect a few % error.");
        }
      }
    } else {
      const h = +g.h;
      if (!(h > 0)) return {error:"Dielectric height is required."};
      const cover = g.cover && g.cover.t > 0 ? g.cover : null;
      if (diff || cop) {
        const cm = coupledMicro(w, h, t, er, diff ? s : 1e3 * h);
        let e = cm.even, o = cm.odd, sg = cm.single;
        if (cop) {
          const cw = cpwg(w, h, t, er, cg);
          if (!diff) sg = e = o = cw;
          else {
            const dc = (cw.c - cm.single.c) / 2, dca = (cw.ca - cm.single.ca) / 2;
            const add = m => ({z:ETA0 / Math.sqrt((m.c + dc) * (m.ca + dca)), ee:(m.c + dc) / (m.ca + dca)});
            e = add(e); o = add(o);
          }
        }
        single = coat(sg.z, sg.ee, er, cover, h); even = coat(e.z, e.ee, er, cover, h); odd = coat(o.z, o.ee, er, cover, h);
        const u = w / h, sh = s / h;
        if (warn && diff && (u < 0.1 || u > 10 || sh < 0.1 || sh > 10)) warn.push("Outside the Kirschning-Jansen range (0.1 <= w/h <= 10, 0.1 <= s/h <= 10).");
      } else {
        const m = microstrip(w, h, t, er);
        single = coat(m.z, m.ee, er, cover, h); even = odd = single;
        if (warn && t > w) warn.push("Strip narrower than its thickness: H&J's thickness correction overestimates Z0 and eps_eff (about 4 % at w = t / 7).");
      }
      model = (cover ? "Coated microstrip" : "Microstrip") + (diff ? ", edge-coupled" : "") + (cop ? ", coplanar ground (CPWG)" : "");
    }
    return {single, even, odd, model, diff};
  }
  function solve(g) {
    const out = {ok:false, warnings:[]};
    const t = g.t > 0 ? +g.t : 0, f = g.freq > 0 ? +g.freq : 1, sigma = g.sigma > 0 ? +g.sigma : SIGMA_CU;
    let er = +g.er, tanD = g.tanD >= 0 ? +g.tanD : 0.02;
    let er1 = g.er1 > 0 ? +g.er1 : er, er2 = g.er2 > 0 ? +g.er2 : er;
    let tanD1 = g.tanD1 >= 0 ? +g.tanD1 : tanD, tanD2 = g.tanD2 >= 0 ? +g.tanD2 : tanD;
    let cover = g.cover;
    if (g.dispersion && g.dispersion !== "static" && f > 0 && !g._dispersed) {
      if (g.structure === "stripline" && (g.er1 > 0 || g.er2 > 0 || g.dkTable1 || g.dkTable2)) {
        const f1Ref = g.fRef1 > 0 ? +g.fRef1 : g.fRef, f2Ref = g.fRef2 > 0 ? +g.fRef2 : g.fRef;
        const d1 = dielectricAt({er:er1, tanD:tanD1, dkFreq:f1Ref, dkTable:g.dkTable1 || g.dkTable, dispersion:g.dispersion}, f, {dispersion:g.dispersion, fRef:f1Ref});
        const d2 = dielectricAt({er:er2, tanD:tanD2, dkFreq:f2Ref, dkTable:g.dkTable2 || g.dkTable, dispersion:g.dispersion}, f, {dispersion:g.dispersion, fRef:f2Ref});
        er1 = d1.er; tanD1 = d1.tanD; er2 = d2.er; tanD2 = d2.tanD;
        const h1 = +g.h1 > 0 ? +g.h1 : 1, h2 = +g.h2 > 0 ? +g.h2 : 1;
        er = (h1 * er1 + h2 * er2) / (h1 + h2);
        tanD = (h1 * tanD1 + h2 * tanD2) / (h1 + h2);
      } else {
        const d = dielectricAt({er, tanD, dkFreq:g.fRef, dkTable:g.dkTable, dispersion:g.dispersion}, f, {dispersion:g.dispersion, fRef:g.fRef});
        er = d.er; tanD = d.tanD;
      }
      if (cover && cover.t > 0 && cover.er >= 1) {
        const dc = dielectricAt({er:cover.er, tanD:cover.tanD, dkFreq:cover.fRef ?? g.fRef, dkTable:cover.dkTable, dispersion:cover.dispersion || g.dispersion}, f, {dispersion:g.dispersion, fRef:cover.fRef ?? g.fRef});
        cover = {...cover, er:dc.er, tanD:dc.tanD};
      }
    }
    const gEval = (er !== +g.er || tanD !== (g.tanD >= 0 ? +g.tanD : 0.02) || er1 !== g.er1 || er2 !== g.er2 || cover !== g.cover)
      ? {...g, er, tanD, ...(g.structure === "stripline" ? {er1, er2, tanD1, tanD2} : null), cover} : g;
    let w = +g.w;
    if (!(w > 0) || !(er >= 1)) {out.error = "Width and Dk are required."; return out;}
    if (g.etch > 0) w = Math.max(w * 0.05, w - t / g.etch);
    const m = modes(gEval, w, out.warnings);
    if (m.error) {out.error = m.error; return out;}
    const {single, even, odd, model, diff} = m, strip = g.structure === "stripline";
    const main = diff ? odd : single;
    // Air-filled impedance of the main mode with the copper receded by n.
    const tc = Math.max(t, 1e-3);
    const zAir = n => {
      const r = strip ? {...gEval, er:1, t:Math.max(tc - 2 * n, 1e-6), h1:+g.h1 + 2 * n, h2:+g.h2 + 2 * n}
        : {...gEval, er:1, cover:null, t:Math.max(tc - 2 * n, 1e-6), h:+g.h + 2 * n};
      if (r.s > 0) r.s = +g.s + 2 * n;
      if (r.g > 0) r.g = +g.g + 2 * n;
      const q = modes(r, w - 2 * n, null);
      return q.error ? NaN : (diff ? q.odd.z : q.single.z);
    };
    const roughSpec = g.roughness || (g.rough > 0 ? g.rough : null);
    const finishFactor = g.finishLossFactor > 0 ? +g.finishLossFactor : 1;
    const roughK = roughnessFactor(roughSpec, f, sigma);
    const conductor = conductorLoss(main.z, zAir, Math.min(w, tc), f, sigma, roughSpec, finishFactor);
    const dielectric = strip ? 8.686 * (2 * PI * f * 1e9 / (C0 * 1e6) * Math.sqrt(er)) * tanD / 2 / 1000 : lossDielectric(main.ee, er, f, tanD);
    if (!strip) out.eeffDispersed = dispersion(main.ee, er, w / g.h, +g.h, f);
    Object.assign(out, {ok:true, model, z0:single.z, zodd:odd.z, zeven:even.z, zdiff:2 * odd.z, zcommon:even.z / 2,
      z:diff ? 2 * odd.z : single.z, eeff:main.ee, eeffOdd:odd.ee, eeffEven:even.ee,
      delay:PS_PER_MM * Math.sqrt(main.ee), delayEven:PS_PER_MM * Math.sqrt(even.ee),
      loss:{freq:f, conductor, dielectric, total:conductor + dielectric, roughnessFactor:roughK, finishFactor}});
    if (!finite(out.z) || out.z <= 0) {out.ok = false; out.error = "The geometry is outside the model range.";}
    if (out.ok && !(conductor >= 0)) out.loss.conductor = out.loss.total = NaN;
    return out;
  }
  const valueOf = (g) => {const r = solve(g); return r.ok ? r.z : NaN;};

  // Width (or another dimension) for a target impedance by bisection on a log
  // scale; the direction is found from the ends. vary: "w" (default), "s" (pair
  // gap), "g" (gap to coplanar ground), "h" (microstrip dielectric height),
  // "h1" / "h2" (stripline heights above / below).
  const VARY = {w:"width", s:"gap", g:"ground gap", h:"dielectric height", h1:"dielectric height above", h2:"dielectric height below"};
  function synthesize(geom, {target, vary = "w", min, max, iterations = 60} = {}) {
    if (!(target > 0)) return {ok:false, error:"Choose a target impedance."};
    const key = Object.hasOwn(VARY, vary) ? vary : "w";
    if (min > 0 && max > 0 && max <= min) return {ok:false, error:"The " + VARY[key] + " maximum must be above the minimum."};
    let lo = min > 0 ? min : 0.01, hi = max > lo ? max : 25;
    const at = v => valueOf({...geom, [key]:v});
    let zlo = at(lo), zhi = at(hi);
    if (!finite(zlo) || !finite(zhi)) return {ok:false, error:"The model is undefined at the width limits."};
    const rising = zhi > zlo;
    const clamp = v => ({ok:false, clamped:true, [key]:v, result:solve({...geom, [key]:v}),
      error:"The target is outside the " + VARY[key] + " limits."});
    if (rising ? target <= zlo : target >= zlo) return clamp(lo);
    if (rising ? target >= zhi : target <= zhi) return clamp(hi);
    let a = Math.log(lo), b = Math.log(hi);
    for (let i = 0; i < iterations && b - a > 1e-9; i++) {
      const m = (a + b) / 2, z = at(Math.exp(m));
      if ((z > target) !== rising) a = m; else b = m;
    }
    const v = Math.exp((a + b) / 2);
    return {ok:true, [key]:v, result:solve({...geom, [key]:v})};
  }

  // ---- Stack geometry ----
  const isCopper = l => !!l && (l.type === "Signal" || l.type === "Plane");
  const DEFAULT_DK = {Dielectric:4.4, "Solder Mask":3.5, Coverlay:3.4, Adhesive:3.6, Stiffener:4.4};
  const dkOf = l => l.dk > 0 ? l.dk : DEFAULT_DK[l.type] || 4.2;
  // Weighted Dk and Df of the insulating layers between two stack indexes.
  function span(layers, from, to, opts) {
    let h = 0, e = 0, d = 0, fRefSum = 0, hasDisp = false, hasTable = false;
    const fGHz = opts?.fGHz > 0 ? +opts.fGHz : 0;
    const active = [];
    for (let i = from; i < to; i++) {
      const l = layers[i];
      if (!l || isCopper(l) || l.type === "Overlay" || l.type === "Surface Finish" || l.type === "Stiffener" || !(l.thickness > 0)) continue;
      active.push(l);
      if (Array.isArray(l.dkTable) && l.dkTable.length) hasTable = true;
      const evalMode = opts?.dispersion || l.dispersion;
      const prop = fGHz > 0 && evalMode && evalMode !== "static"
        ? dielectricAt(l, fGHz, {dispersion:evalMode, fRef:opts?.fRef})
        : {er:dkOf(l), tanD:l.df >= 0 ? l.df : 0.02};
      if (fGHz > 0 && evalMode && evalMode !== "static") hasDisp = true;
      h += l.thickness; e += l.thickness * prop.er; d += l.thickness * prop.tanD;
      fRefSum += l.thickness * (l.dkFreq > 0 ? l.dkFreq : 1);
    }
    let dkTable = null;
    if (hasTable && h > 0) {
      if (active.length === 1) {
        dkTable = active[0].dkTable.map(p => ({fGHz:p.fGHz, dk:p.dk, df:p.df}));
      } else {
        const freqs = [...new Set(active.flatMap(l => (l.dkTable || []).map(p => p.fGHz)).filter(f => f > 0))].sort((a, b) => a - b);
        if (freqs.length) dkTable = freqs.map(f => {
          let wE = 0, wD = 0;
          for (const l of active) {
            const p = dielectricAt(l, f, {dispersion:l.dkTable?.length ? "table" : (opts?.dispersion || l.dispersion || "djordjevic-sarkar"), fRef:opts?.fRef});
            wE += l.thickness * p.er; wD += l.thickness * p.tanD;
          }
          return {fGHz:f, dk:wE / h, df:wD / h};
        });
      }
    }
    return {h, er:h > 0 ? e / h : 4.2, df:h > 0 ? d / h : 0.02, fRef:h > 0 ? fRefSum / h : 1, dispersed:hasDisp, ...(dkTable ? {dkTable} : null)};
  }
  // Copper z between two copper indexes includes the copper in between.
  function gapBetween(layers, a, b, opts) {
    const ins = span(layers, a + 1, b, opts);
    let cu = 0;
    for (let i = a + 1; i < b; i++) if (isCopper(layers[i])) cu += layers[i].thickness;
    return {...ins, h:ins.h + cu};
  }
  function copperRoughnessOf(sig) {
    if (!sig) return null;
    if (sig.roughness && typeof sig.roughness === "object") return {...sig.roughness};
    if (sig.foil && globalThis.WaffleStackupMaterials?.roughnessFromFoil) {
      return globalThis.WaffleStackupMaterials.roughnessFromFoil(sig.foil);
    }
    return null;
  }
  function outerFinishFactor(layers, side, fGHz) {
    const cuIdx = layers.map((l, i) => isCopper(l) ? i : -1).filter(i => i >= 0);
    if (!cuIdx.length) return 1;
    const outer = side === "Top" ? layers.slice(0, cuIdx[0]) : layers.slice(cuIdx.at(-1) + 1);
    const fin = outer.find(l => l && l.type === "Surface Finish");
    if (!fin) return 1;
    let factor = fin.rfLossFactor > 0 ? +fin.rfLossFactor : 0;
    if (!factor && globalThis.WaffleStackupMaterials?.find) {
      const cat = globalThis.WaffleStackupMaterials.find(fin.materialId || fin.material, "finish");
      if (cat?.rfLossFactor > 0) factor = cat.rfLossFactor;
    }
    if (!(factor > 1)) return 1;
    // Nickel-barrier RF loss (ENIG/ENEPIG/HardGold) ramps in above ~1 GHz where skin depth enters Ni.
    const f = fGHz > 0 ? fGHz : 1;
    return 1 + (factor - 1) * Math.min(1, f / 5);
  }
  // Geometry for the copper layer `key` in a layer list. refs = [above, below]
  // copper keys (null for none); by default the neighbouring copper layers.
  // opts = {fGHz?, dispersion?, fRef?} optionally evaluates per-layer Dk(f)/Df(f).
  function geometry(layers, key, refs, opts) {
    const cuIdx = layers.map((l, i) => isCopper(l) ? i : -1).filter(i => i >= 0);
    const n = cuIdx.findIndex(i => layers[i].key === key);
    if (n < 0) return null;
    const at = cuIdx[n], sig = layers[at];
    const find = k => k == null ? -1 : cuIdx.find(i => layers[i].key === k) ?? -1;
    let up = refs ? find(refs[0]) : n > 0 ? cuIdx[n - 1] : -1;
    let down = refs ? find(refs[1]) : n < cuIdx.length - 1 ? cuIdx[n + 1] : -1;
    if (up >= at) up = -1;
    if (down >= 0 && down <= at) down = -1;
    const t = sig.thickness;
    const rough = copperRoughnessOf(sig);
    const finishFactor = (n === 0 || n === cuIdx.length - 1) ? outerFinishFactor(layers, n === 0 ? "Top" : "Bottom", opts?.fGHz) : 1;
    const base = {key, t, refTop:up >= 0 ? layers[up].key : null, refBottom:down >= 0 ? layers[down].key : null,
      names:[up >= 0 ? layers[up].name : null, down >= 0 ? layers[down].name : null],
      ...(rough ? {roughness:rough} : null),
      ...(finishFactor > 1 ? {finishLossFactor:finishFactor} : null),
      ...(opts?.fGHz > 0 ? {freq:+opts.fGHz} : null)};
    if (up >= 0 && down >= 0) {
      const a = gapBetween(layers, up, at, opts), b = gapBetween(layers, at, down, opts);
      const er = (a.h * a.er + b.h * b.er) / (a.h + b.h), df = (a.h * a.df + b.h * b.df) / (a.h + b.h);
      return {...base, structure:"stripline", h1:a.h, h2:b.h, er, tanD:df, er1:a.er, er2:b.er, tanD1:a.df, tanD2:b.df,
        fRef1:a.fRef, fRef2:b.fRef, ...(a.dkTable ? {dkTable1:a.dkTable} : null), ...(b.dkTable ? {dkTable2:b.dkTable} : null),
        ...(a.dispersed || b.dispersed ? {_dispersed:true} : null)};
    }
    if (up < 0 && down < 0) return {...base, structure:"none"};
    const below = down >= 0, sub = below ? gapBetween(layers, at, down, opts) : gapBetween(layers, up, at, opts);
    const cov = below ? span(layers, 0, at, opts) : span(layers, at + 1, layers.length, opts);
    return {...base, structure:"microstrip", h:sub.h, er:sub.er, tanD:sub.df, fRef:sub.fRef,
      ...(sub.dkTable ? {dkTable:sub.dkTable} : null),
      cover:cov.h > 0 ? {t:cov.h, er:cov.er, tanD:cov.df, fRef:cov.fRef, ...(cov.dkTable ? {dkTable:cov.dkTable} : null)} : null, facing:below ? "up" : "down",
      ...(sub.dispersed || cov.dispersed ? {_dispersed:true} : null)};
  }

  // The one εeff and delay (ps/mm) fallback, for a layer whose stack-up cannot be solved (no stack,
  // no reference plane): the quasi-static microstrip model above for an outer layer (w over h, default
  // 0.15 mm over 0.2 mm, 35 µm copper), εr itself for an inner layer; εr defaults to 4.2, as span()
  // does with no dielectric. WaffleStackup.delay uses it, so length-tuning, timing-vision, the
  // Constraint Manager and via-fence give the same delay for the same layer.
  function delayFallback({outer = true, w = 0.15, h = 0.2, t = 0.035, er = 4.2} = {}) {
    const ee = outer ? microstrip(w > 0 ? w : 0.15, h > 0 ? h : 0.2, t >= 0 ? t : 0.035, er >= 1 ? er : 4.2).ee : er >= 1 ? er : 4.2;
    return {ee, delay:PS_PER_MM * Math.sqrt(ee)};
  }

  // Every model here takes its reference planes as solid copper. The note for the board's reference layers (copper
  // keys) that hold a hatched pour, or null. A hatched pour that was poured solid (hatchSkipped) is solid.
  function hatchedReferenceNote(doc, keys) {
    const regs = doc ? WaffleCopper.regions(doc) : [], evals = doc ? WaffleCopper.evaluated(doc) : new Set();
    const solid = new Set(regs.filter(p => p.hatchSkipped).map(p => p.polygon));
    const filled = new Set(regs.filter(p => p.polygon != null).map(p => p.polygon));
    const on = new Set((doc?.items || []).filter(i => i.kind === "polygon" && i.fillMode === "hatched" && !i.cutout && !i.shelved && !solid.has(i.id) && (!evals.has(i.id) || filled.has(i.id))).map(i => i.layer));
    const hit = [...new Set(keys)].filter(k => on.has(k));
    return hit.length ? "The reference copper on " + hit.join(" and ") + " is hatched. Impedance is calculated for a solid plane, so the real impedance is higher." : null;
  }

  return Object.freeze({solve, synthesize, geometry, delayFallback, hatchedReferenceNote, dispersion, dielectricAt, roughnessFactor, kRatio, ETA0, PS_PER_MM,
    models:Object.freeze({microstrip, coupledMicro, kjModes, cpwg, stripCohn, stripWheeler, coupledStripAir, coupledBase, coupledRange})});
})();
