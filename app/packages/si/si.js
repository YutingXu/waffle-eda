"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleNetIntent && typeof require === "function") require("../insights/net-intent.js");
// SI-lite in-design analysis (Tools › Signal Integrity…), after Allegro Sigrity Aurora:
// per-segment impedance, reference-plane continuity, return-path vias, a parallel-run
// crosstalk estimate and differential-pair phase/coupling, as a table, a per-net impedance
// profile plot and canvas overlays. The core (everything above "dialog") is DOM-free.
//
// Models and stated accuracy
//  * Impedance: WaffleImpedance (closed-form quasi-TEM, field-solver checked; see impedance.js:
//    microstrip 0.2 %, symmetric stripline 0.5 %, offset stripline 2-5 %, coupled stripline
//    0.6 %, coupled microstrip about 1.2 %). Geometry per piece of track: its width, its layer,
//    the substack of the rigid-flex region it runs through (WaffleRigidFlex.piecesAlong) and
//    the reference planes actually under it. A net with an impedance profile (Width or
//    Differential Pairs Routing rule) uses the profile's references, etch and coplanar gap.
//    Where the nominal reference has a void, the next copper layer outward that does have
//    copper there becomes the reference (the impedance rises); none at all reads "no model".
//    Antipads around the net's own vias are recognised and not counted as deviations.
//  * Reference copper on a layer: poured polygon regions (exact contours), unpoured polygons
//    (outline assumed solid), filled copper shapes, and a Plane layer with no copper objects
//    (assumed a solid plane over the board outline, like an Altium negative plane). Each
//    track is tested on its centre line and both edges on the nominal reference.
//    A void on that centre line falls back to the next copper under the centre line,
//    with each span bounded by the edges of that copper.
//  * Return path: at every via where the net changes layer, the references before and after
//    are compared. A shared reference needs nothing; the same net on two layers needs a
//    stitching via (or plated hole) of that net spanning both within `returnRadius`
//    (default 1 mm); different nets need a stitching capacitor between them within
//    `capRadius` (default 5 mm).
//  * Crosstalk (an ESTIMATE): backward (near-end) crosstalk with the saturation model
//        Kb = 1/4 (Cm/C + Lm/L),  NEXT = Kb · min(1, 2·Lc / (v·Tr)),  Lsat = v·Tr / 2
//    and forward (far-end) crosstalk  FEXT = Lc / (2·v·Tr) · |Cm/C − Lm/L|  (zero in a
//    homogeneous stripline). Same layer: Cm/C and Lm/L come from the even/odd modes of the
//    coupled-line model at the actual edge gap and mean width (Ce,o = √εe,o/(c·Ze,o),
//    Le,o = Ze,o·√εe,o/c; Cm/C = (Co−Ce)/(Co+Ce), Lm/L = (Le−Lo)/(Le+Lo)), so it inherits
//    the solver's accuracy for the coupling coefficient itself (about 2-5 %). Adjacent layers
//    (broadside): a wire-over-plane image model, k = ½·ln((d²+(h1+h2)²)/(d²+(h1−h2)²)) /
//    √(ln(2h1/r1)·ln(2h2/r2)), r = (w+t)/4, Kb = k/2; expect ±50 %. Stretches of one net
//    pair add linearly up to the strongest stretch's saturated value (conservative). The
//    terminations, driver edge and the routing beyond the coupled run are not modelled:
//    treat the numbers as a screening estimate, not a simulation.
//  * Differential pairs: per-piece coupling to the partner (edge gap on the same layer,
//    within the rule's gap max or 2× the gap), uncoupled runs against Max Uncoupled Length,
//    length and delay skew, and the phase (length) mismatch along the route: P's running
//    length minus N's running length at the nearest point of N.
//
// API (DOM-free):
//   WaffleSI.context(doc, defs, {project, revision, ...options}) -> ctx (cached per revision)
//   WaffleSI.analyzeNet(ctx | doc, net, options?) -> net result (segments, pieces, profile,
//       events, returns, crosstalk, diff)
//   WaffleSI.contextSteps(...) and WaffleSI.netSteps(...) are the same two as generators that
//       yield every few milliseconds, for a caller that must not hold its thread (Design Insights)
//   WaffleSI.analyze(doc, defs, options) -> board result (nets, events, returns, crosstalk,
//       pairs, violations, stats); WaffleSI.steps(...) is the same as a generator (yields per net)
//   WaffleSI.kb(geom, w, s) / WaffleSI.crosstalk({kb, kf, length, v, rise}) / broadside(...)
//   WaffleSI.headless(args, host) (MCP si_analysis); WaffleSI.open(ctx) (dialog)
// Options: target (default 50 Ω) and diffTarget (100 Ω) with tolerance (10 %) for nets
//   without a profile; rise (ns, 0.5); returnRadius (1 mm); capRadius (5 mm); maxGap
//   (crosstalk search, edge gap mm; default 4 h clamped to 0.25..2 mm); maxCrosstalk (5 %);
//   antipad (1.0 mm beyond a via land); includePower (power/ground nets are skipped by default).
globalThis.WaffleSI = (() => {
  const EPS = 1e-9, C0 = 299.792458 /* mm/ns */, SIN_PAR = Math.sin(10 * Math.PI / 180);
  const COPPER = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const POWER = {test: n => !!globalThis.WaffleNetIntent?.isSupply(String(n ?? ""))};
  const DEFAULTS = Object.freeze({target: 50, diffTarget: 100, tolerance: 10, rise: .5, returnRadius: 1, capRadius: 5, maxGap: null, maxCrosstalk: 5, antipad: 1, minVoid: .05});
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const r4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const r2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 + 0 : v;
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const I = () => globalThis.WaffleImpedance || fail("The impedance solver (impedance.js) is not loaded.");
  const S = () => globalThis.WaffleStackup || fail("The layer stack (stackup.js) is not loaded.");
  function fail(m) { throw Error(m); }
  function segDist(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return {d: Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy), t};
  }
  const inside = globalThis.WaffleGeometry.inRing;

  // ------------------------------------------------------------------ crosstalk models
  // Coupling coefficients of an edge-coupled geometry (WaffleImpedance geometry) at width w
  // and edge gap s: {kc: Cm/C, kl: Lm/L, kb, kf (per unit v: Cm/C − Lm/L), eeff, z0}.
  function kb(geom, w, s) {
    const r = I().solve({...geom, w, s: Math.max(s, 1e-3)});
    if (!r.ok) return null;
    const ze = r.zeven, zo = r.zodd, ee = r.eeffEven, eo = r.eeffOdd;
    const Ce = Math.sqrt(ee) / ze, Co = Math.sqrt(eo) / zo, Le = ze * Math.sqrt(ee), Lo = zo * Math.sqrt(eo);
    const kc = (Co - Ce) / (Co + Ce), kl = (Le - Lo) / (Le + Lo);
    return {kc, kl, kb: (kc + kl) / 4, kf: kc - kl, eeff: (ee + eo) / 2, z0: r.z0, zeven: ze, zodd: zo};
  }
  // Broadside (adjacent-layer) wire-over-plane estimate: heights of the strip centres above
  // their common nearest plane h1, h2; lateral centre offset d; widths w1, w2; thickness t.
  function broadside(w1, w2, t, h1, h2, d, er = 4.2) {
    const r1 = Math.max((w1 + t) / 4, 1e-3), r2 = Math.max((w2 + t) / 4, 1e-3);
    const L1 = Math.log(Math.max(2 * h1 / r1, 1.01)), L2 = Math.log(Math.max(2 * h2 / r2, 1.01));
    const Lm = .5 * Math.log((d * d + (h1 + h2) ** 2) / (d * d + (h1 - h2) ** 2 + 1e-12));
    const k = Math.min(.95, Lm / Math.sqrt(L1 * L2));
    return {kc: k, kl: k, kb: k / 2, kf: 0, eeff: er, model: "broadside"};
  }
  // NEXT and FEXT (fractions of the aggressor swing) for one coupled run.
  function crosstalk({kb: K, kf = 0, length, v, rise}) {
    const lsat = v * rise / 2, next = K * Math.min(1, length / lsat), fext = length / (2 * v * rise) * Math.abs(kf);
    return {next, fext, lsat, saturated: length >= lsat};
  }

  const planeNet = (doc, defs, key, layerRec, extra) => S().planeNet(doc, defs, key, layerRec, extra);

  // ------------------------------------------------------------------ pacing
  // The ...Steps generators yield once SLICE ms have passed since they last did, so a caller that
  // runs them in idle slices (Design Insights) is never held longer than that plus one unit of
  // work. The plain functions run the same generators to the end.
  const SLICE = 2, pace = {t: 0};
  const due = () => now() - pace.t >= SLICE;
  const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };

  // ------------------------------------------------------------------ copper index
  // What makes the reference copper of each layer: its poured regions, and the board objects that
  // count as copper there (polygons, filled shapes) plus cutouts on Plane layers. Read once for all layers.
  const isFill = i => Array.isArray(i.points) && i.points.length >= 3 &&
    (i.kind === "polygon" ? !(i.cutout || i.shelved || i.keepout) : (i.kind === "track" || i.kind === "graphic") && !!i.fill && i.closed !== false && !i.keepout);
  const isCutout = i => i.kind === "polygon" && !!i.cutout && !i.shelved && Array.isArray(i.points) && i.points.length >= 3;
  function copperSources(doc, planeDoc) {
    const pours = new Map(), fills = new Map(), cutouts = new Map(), add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const r of doc.pcbDrawing?.pours || []) add(pours, r.layer, r);
    const srcDoc = planeDoc || doc;
    for (const i of srcDoc.items || []) {
      if (isFill(i)) add(fills, i.layer, i);
      else if (isCutout(i)) add(cutouts, i.layer, i);
    }
    return {pours, fills, cutouts};
  }
  // Whether an index built from one set of sources still describes another: the same regions (a
  // repour replaces the regions it changes) and the same assumed copper.
  function fillStamp(fills, cutouts, outline, type, planeNetName) {
    let h = 2166136261, n = 0;
    const mix = v => { h = Math.imul(h ^ (v * 1e4 | 0), 16777619); };
    const out = [type || "", type === "Plane" ? planeNetName || "" : ""];
    for (const i of fills || []) { out.push(i.id, i.kind, i.net || ""); for (const q of i.points) { mix(+q[0]); mix(+q[1]); n++; } }
    if (type === "Plane") {
      for (const i of cutouts || []) { out.push("c:" + i.id); for (const q of i.points) { mix(+q[0]); mix(+q[1]); n++; } }
      for (const q of outline || []) { mix(+q[0]); mix(+q[1]); n++; }
    }
    return out.join("\u0001") + "\u0001" + n + "\u0001" + (h >>> 0);
  }
  const regionStamp = pours => (pours || []).map(r => ({r, c: r.count, n: r.net}));
  const sameRegions = (stamp, pours) => { pours = pours || []; if (stamp.length !== pours.length) return false; for (let i = 0; i < pours.length; i++) { const x = stamp[i], r = pours[i]; if (x.r !== r || x.c !== r.count || x.n !== r.net) return false; } return true; };
  // Reference copper of one layer: regions with rings (flat Float64Arrays, even-odd), their edges
  // bucketed into rows of about 0.25 mm and columns of about 0.5 mm for point and segment queries.
  // pours and fills are the layer's lists from copperSources.
  function* copperIndexSteps(key, type, pours, fills, outline, notes, extra) {
    const St = S(), regs = [], Pours = globalThis.WafflePCBPours;
    pours = pours || []; fills = fills || [];
    const poured = new Set(pours.map(r => r.polygon).filter(v => v != null)), pourNets = new Set(pours.filter(r => r.polygon == null).map(r => r.net || ""));
    const flat = pts => { const a = new Float64Array(pts.length * 2); pts.forEach((p, i) => { a[2 * i] = +p[0]; a[2 * i + 1] = +p[1]; }); return a; };
    if (pours.length && Pours?.contours) for (const r of pours) {
      try { regs.push({net: r.net || "", rings: Pours.contours(r), source: "pour"}); } catch { /* unreadable region */ }
      if (due()) { yield; pace.t = now(); }
    }
    let assumed = 0;
    for (const i of fills) {
      if (type === "Plane" && !i.net) continue;
      if (i.kind === "polygon") {
        if (poured.has(i.id) || pourNets.has(i.net || "")) continue;
        regs.push({net: i.net || "", rings: [flat(i.points)], source: "polygon"}); assumed++;
      } else regs.push({net: i.net || "", rings: [flat(i.points)], source: "fill"});
    }
    if (assumed) notes?.add("Unpoured polygons on " + key + " are assumed solid; repour for exact voids.");
    let planeCutouts = [];
    if (!regs.length && type === "Plane" && Array.isArray(outline) && outline.length > 2) {
      const net = extra?.planeNet ?? St.planeNet(extra?.planeDoc || extra?.doc, extra?.defs, key, extra?.layer, {getBoardNets: extra?.getBoardNets, pours});
      regs.push({net, rings: [flat(outline)], source: "plane"});
      planeCutouts = (extra?.cutouts || []).map(c => flat(c.points));
      notes?.add(key + " is a Plane layer without copper objects: assumed a solid " + (St.isReferenceNet(net) ? net + " " : "") + "plane.");
    }
    let n = 0;
    for (const g of regs) for (const r of g.rings) n += r.length / 2;
    for (const r of planeCutouts) n += r.length / 2;
    const X1 = new Float64Array(n), Y1 = new Float64Array(n), X2 = new Float64Array(n), Y2 = new Float64Array(n), R = new Int32Array(n);
    let k = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const addRing = (r, tag) => {
      const m = r.length / 2;
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        X1[k] = r[2 * i]; Y1[k] = r[2 * i + 1]; X2[k] = r[2 * j]; Y2[k] = r[2 * j + 1]; R[k] = tag;
        if (Y1[k] < y0) y0 = Y1[k]; if (Y1[k] > y1) y1 = Y1[k];
        if (X1[k] < x0) x0 = X1[k]; if (X1[k] > x1) x1 = X1[k];
        k++;
      }
    };
    for (let ri = 0; ri < regs.length; ri++) {
      for (const r of regs[ri].rings) {
        addRing(r, ri);
        if (due()) { yield; pace.t = now(); }
      }
    }
    for (let ci = 0; ci < planeCutouts.length; ci++) {
      addRing(planeCutouts[ci], -(ci + 1));
      if (due()) { yield; pace.t = now(); }
    }
    // Rows are the bands of the earlier index (the same y0, height and count). Columns start a
    // little left of the copper at an offset no coordinate is likely to share, so that a column
    // boundary does not run through vertices.
    const nb = n ? Math.max(1, Math.min(4096, Math.ceil((y1 - y0) / .25))) : 0, H = nb ? Math.max((y1 - y0) / nb, 1e-6) : 1;
    const nc = n ? Math.max(1, Math.min(4096, Math.ceil((x1 - x0) / .5), Math.floor((1 << 20) / nb))) : 0;
    const cx0 = x0 - 3.7e-5, W = nc ? Math.max((x1 - cx0) / nc * (1 + 1e-9) + 1e-9, 1e-6) : 1, PAD = 1e-7;
    const bandOf = y => Math.min(nb - 1, Math.max(0, Math.floor((y - y0) / H)));
    const colOf = x => Math.min(nc - 1, Math.max(0, Math.floor((x - cx0) / W)));
    // The cells a segment passes through, row by row (padded, so that two segments that meet
    // always share a cell): visit(cell).
    function cells(ax, ay, bx, by, visit) {
      const lo = Math.min(ay, by) - PAD, hi = Math.max(ay, by) + PAD, dy = by - ay;
      for (let q = bandOf(lo), qe = bandOf(hi); q <= qe; q++) {
        let xa = ax, xb = bx;
        if (Math.abs(dy) > 1e-12) {
          // The part of the segment between the row's lower and upper edge.
          const t0 = Math.max(0, Math.min(1, (y0 + q * H - PAD - ay) / dy)), t1 = Math.max(0, Math.min(1, (y0 + (q + 1) * H + PAD - ay) / dy));
          xa = ax + (bx - ax) * t0; xb = ax + (bx - ax) * t1;
        }
        const base = q * nc;
        for (let c = colOf(Math.min(xa, xb) - PAD), ce = colOf(Math.max(xa, xb) + PAD); c <= ce; c++) visit(base + c);
      }
    }
    const count = new Int32Array(nb * nc + 1);
    const bump = c => { count[c + 1]++; };
    for (let e = 0; e < n; e++) { cells(X1[e], Y1[e], X2[e], Y2[e], bump); if ((e & 8191) === 8191 && due()) { yield; pace.t = now(); } }
    for (let q = 0, m = nb * nc; q < m; q++) count[q + 1] += count[q];
    const list = new Int32Array(nb * nc ? count[nb * nc] : 0), fill = count.slice(0, nb * nc);
    let edge = 0;
    const put = c => { list[fill[c]++] = edge; };
    for (; edge < n; edge++) { cells(X1[edge], Y1[edge], X2[edge], Y2[edge], put); if ((edge & 8191) === 8191 && due()) { yield; pace.t = now(); } }
    const parity = new Uint8Array(regs.length), touched = [], cutParity = new Uint8Array(planeCutouts.length), cutTouched = [], stamp = new Uint32Array(n);
    let tick = 0;
    const toggle = r => {
      if (r >= 0) { if (!parity[r]) touched.push(r); parity[r] ^= 1; }
      else { const ci = -r - 1; if (!cutParity[ci]) cutTouched.push(ci); cutParity[ci] ^= 1; }
    };
    // corner[q]: for each column of row q, the regions covering the point on the column's right
    // edge at the row's middle height (-1 none, r one region, -2 - i the i-th entry of sets). A
    // row's corners are found on its first query, from the row's own edges.
    const corner = new Array(nb), sets = [];
    function corners(q) {
      const out = new Int32Array(nc).fill(-1), y = y0 + (q + .5) * H, cross = [];
      if (++tick === 0xffffffff) { stamp.fill(0); tick = 1; }
      for (let k2 = count[q * nc], end = count[(q + 1) * nc]; k2 < end; k2++) {
        const e = list[k2];
        if (stamp[e] === tick) continue;
        stamp[e] = tick;
        if ((Y1[e] > y) !== (Y2[e] > y)) cross.push({x: X1[e] + (y - Y1[e]) * (X2[e] - X1[e]) / (Y2[e] - Y1[e]), r: R[e]});
      }
      cross.sort((a, b) => b.x - a.x);
      const cur = [];
      let code = -1, i = 0;
      for (let c = nc - 1; c >= 0; c--) {
        const xr = cx0 + (c + 1) * W;
        let moved = false;
        for (; i < cross.length && xr < cross[i].x; i++) { const at2 = cur.indexOf(cross[i].r); if (at2 >= 0) cur.splice(at2, 1); else cur.push(cross[i].r); moved = true; }
        if (moved) code = !cur.length ? -1 : cur.length === 1 && cur[0] >= 0 ? cur[0] : -2 - (sets.push(cur.slice()) - 1);
        out[c] = code;
      }
      return corner[q] = out;
    }
    // Region index covering p, or -1 (void): the lowest of the regions with an odd number of
    // edges to the right of p. The edges beyond p's column are counted through the column's
    // corner: those right of the corner at its own height, changed by each edge that crosses the
    // column's right edge between that height and p's.
    function at(x, y) {
      if (!nb || y < y0 || y > y1 || x > x1) return -1;
      const q = bandOf(y), c = colOf(x), code = (corner[q] || corners(q))[c];
      const xr = cx0 + (c + 1) * W, ym = y0 + (q + .5) * H, lo = Math.min(ym, y), hi = Math.max(ym, y);
      if (code >= 0) toggle(code); else if (code < -1) for (const r of sets[-2 - code]) toggle(r);
      for (let k2 = count[q * nc + c], end = count[q * nc + c + 1]; k2 < end; k2++) {
        const e = list[k2];
        if ((Y1[e] > y) !== (Y2[e] > y)) { const xc = X1[e] + (y - Y1[e]) * (X2[e] - X1[e]) / (Y2[e] - Y1[e]); if (x < xc && !(xr < xc)) toggle(R[e]); }
        if ((X1[e] > xr) !== (X2[e] > xr)) { const yc = Y1[e] + (xr - X1[e]) * (Y2[e] - Y1[e]) / (X2[e] - X1[e]); if (yc > lo && !(yc > hi)) toggle(R[e]); }
      }
      let best = -1, inCut = false;
      for (const r of touched) { if (parity[r] && (best < 0 || r < best)) best = r; parity[r] = 0; }
      touched.length = 0;
      for (const ci of cutTouched) { if (cutParity[ci]) inCut = true; cutParity[ci] = 0; }
      cutTouched.length = 0;
      return inCut ? -1 : best;
    }
    // Parameters t in (0,1) where segment a-b crosses a copper edge.
    let seg = null, hits = null;
    const scan = c => {
      const {ax, ay, dx, dy} = seg;
      for (let k2 = count[c], end = count[c + 1]; k2 < end; k2++) {
        const e = list[k2];
        if (stamp[e] === tick) continue;
        stamp[e] = tick;
        const ex = X2[e] - X1[e], ey = Y2[e] - Y1[e], den = dx * ey - dy * ex;
        if (Math.abs(den) < 1e-15) continue;
        const wx = X1[e] - ax, wy = Y1[e] - ay, t = (wx * ey - wy * ex) / den, u = (wx * dy - wy * dx) / den;
        if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-12 && u <= 1 + 1e-12) hits.push(t);
      }
    };
    function cuts(ax, ay, bx, by, out) {
      if (!nb) return out;
      const lo = Math.min(ay, by), hi = Math.max(ay, by);
      if (hi < y0 || lo > y1) return out;
      if (++tick === 0xffffffff) { stamp.fill(0); tick = 1; }
      seg = {ax, ay, dx: bx - ax, dy: by - ay}; hits = out;
      cells(ax, ay, bx, by, scan);
      return out;
    }
    return {key, regions: regs.length, edges: n, at, cuts, net: r => r >= 0 ? regs[r].net : null, empty: !regs.length};
  }
  class MissingLayer extends Error { constructor(key) { super("The copper of " + key + " is not indexed yet."); this.key = key; } }
  // Runs f, which reads copper layers through ctx.layer; a layer it needs that is not indexed yet
  // is built in slices, and f runs again. f must leave nothing behind when it stops early.
  function* withLayers(ctx, f) {
    for (;;) {
      ctx.waits = true;
      try { return f(); }
      catch (e) { if (!(e instanceof MissingLayer)) throw e; ctx.waits = false; yield* ctx.layerSteps(e.key); }
      finally { ctx.waits = false; }
    }
  }
  function copperIndex(doc, defs, key, type, notes, extra) {
    const itemDoc = type === "Plane" && extra?.planeDoc ? extra.planeDoc : doc;
    const src = copperSources(doc, itemDoc);
    return drain(copperIndexSteps(key, type, src.pours.get(key), src.fills.get(key), doc.outline, notes, {
      doc, defs, planeDoc: itemDoc, layer: extra?.layer, getBoardNets: extra?.getBoardNets, cutouts: src.cutouts.get(key)
    }));
  }

  // ------------------------------------------------------------------ context
  const contexts = new WeakMap();
  function context(doc, defs = new Map(), options = {}) {
    if (doc?.kind !== "pcb") fail("Choose a PCB layout for the signal integrity analysis.");
    const sig = options.revision != null ? "r" + options.revision : null;
    const cached = sig && contexts.get(doc);
    if (cached && cached.sig === sig && cached.project === options.project) { cached.opts = {...DEFAULTS, ...clean(options)}; return cached; }
    const span = globalThis.WaffleDiagnostics?.performance?.begin("analysis", "build");
    const build = () => drain(buildContext(doc, defs, options, sig));
    return span ? span.run(build) : build();
  }
  // The same context, built in slices (see "pacing"). options.copper: a Map the caller keeps
  // between contexts of one board; a layer's copper index is reused from it while the layer's
  // regions and assumed copper are the same.
  function* contextSteps(doc, defs = new Map(), options = {}) {
    if (doc?.kind !== "pcb") fail("Choose a PCB layout for the signal integrity analysis.");
    pace.t = now();
    return yield* buildContext(doc, defs, options, null);
  }
  function* buildContext(doc, defs, options, sig) {
    const t0 = now(), St = S(), stack = St.get(doc, defs), notes = new Set();
    const keys = stack.layers.filter(St.isCopper).map(l => l.key), order = new Map(keys.map((k, i) => [k, i]));
    const layerOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l]));
    const typeOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l.type]));
    // z (top surface) and thickness per copper key on the main stack.
    const zOf = new Map();
    { let z = 0; for (const l of stack.layers) { if (l.key && St.isCopper(l)) zOf.set(l.key, {z, t: l.thickness}); z += l.thickness || 0; } }
    const subs = new Map(St.substacks(stack).map(s => [s.id, s]));
    let regions = null;
    try { const R = globalThis.WaffleRigidFlex?.regionsResolved?.(doc, defs); if (R?.split) regions = R; } catch { regions = null; }
    let q = null, pairs = [];
    try { q = globalThis.WaffleRules?.resolver?.(doc, {project: options.project}) || null; } catch { q = null; }
    try { pairs = globalThis.WaffleRules?.diffPairs?.(doc, {project: options.project}) || []; } catch { pairs = []; }
    const pairOf = new Map();
    for (const p of pairs) if (p.positive && p.negative) { pairOf.set(p.positive, {name: p.name, role: "P", mate: p.negative}); pairOf.set(p.negative, {name: p.name, role: "N", mate: p.positive}); }
    // Board objects: segments per net, vias, plated holes and capacitors.
    const segs = [], byNet = new Map(), vias = [], holes = [], caps = [], viasByNet = new Map(), holesByNet = new Map(), fills = new Map(), cutouts = new Map();
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const hole = h => { holes.push(h); push(holesByNet, h.net, h); };
    const spanOf = (a, b) => { const i = order.get(a), j = order.get(b); return i == null || j == null ? [0, keys.length - 1] : [Math.min(i, j), Math.max(i, j)]; };
    const A = globalThis.Waffle, planeDoc = options.boardNetsDoc || doc;
    let seen = 0;
    for (const i of doc.items || []) {
      if ((++seen & 2047) === 0 && due()) { yield; pace.t = now(); }
      if (planeDoc === doc || typeOf.get(i.layer) !== "Plane") {
        if (isFill(i)) push(fills, i.layer, i);
        else if (isCutout(i)) push(cutouts, i.layer, i);
      }
      if (i.kind === "track" && COPPER.test(i.layer || "Top") && Array.isArray(i.points) && !i.fill && !i.keepout && order.has(i.layer || "Top")) {
        const net = i.net || "";
        if (!net) continue;
        for (let k = 1; k < i.points.length; k++) {
          const a = i.points[k - 1], b = i.points[k], len = dist(a, b);
          if (!(len > EPS)) continue;
          const s = {n: segs.length, id: i.id, net, layer: i.layer || "Top", li: order.get(i.layer || "Top"), w: +i.width || .15, a, b, len};
          segs.push(s);
          push(byNet, net, s);
        }
      } else if (i.kind === "via" && Number.isFinite(i.x)) {
        const v = {id: i.id, net: i.net || "", at: [i.x, i.y], r: (+i.diameter || .6) / 2, span: (!i.fromLayer && !i.toLayer) ? [0, keys.length - 1] : spanOf(i.fromLayer, i.toLayer)};
        vias.push(v); push(viasByNet, v.net, v); hole(v);
      } else if (i.kind === "pad" && i.drill > 0 && i.plated !== false && Number.isFinite(i.x)) hole({id: i.id, net: i.net || "", at: [i.x, i.y], r: Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0) / 2, span: [0, keys.length - 1]});
      else if (i.kind === "part") {
        const fp = defs?.get?.(i.def)?.footprint;
        if (/^C\d/i.test(i.ref || "") && i.pinNets) caps.push({id: i.id, ref: i.ref, at: [i.x, i.y], nets: new Set(Object.values(i.pinNets).filter(Boolean))});
        if (fp && A?.world) for (const p of fp.pads || []) if (p.drill > 0 && p.plated !== false) {
          const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : "";
          if (net) hole({id: i.id, net, at: A.world([p.x, p.y], i), r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2, span: [0, keys.length - 1], pad: p.number});
        }
      }
    }
    // Grids of segments, one per copper layer, for neighbour queries (crosstalk, partner search).
    // A cell's list is in board order, so a query over several layers visits what one grid of
    // all layers would, in the same order.
    const CELL = 2, grids = keys.map(() => new Map()), cellKey = (cx, cy) => cx * 73856093 ^ cy * 19349663;
    const place = (grid, s) => {
      const x0 = Math.floor((Math.min(s.a[0], s.b[0]) - s.w) / CELL), x1 = Math.floor((Math.max(s.a[0], s.b[0]) + s.w) / CELL);
      const y0 = Math.floor((Math.min(s.a[1], s.b[1]) - s.w) / CELL), y1 = Math.floor((Math.max(s.a[1], s.b[1]) + s.w) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const k = cellKey(cx, cy), c = grid.get(k); if (c) c.push(s); else grid.set(k, [s]); }
    };
    for (const s of segs) { place(grids[s.li], s); if ((s.n & 4095) === 4095 && due()) { yield; pace.t = now(); } }
    const stampNear = new Uint32Array(segs.length), byOrder = (p, q) => p.n - q.n;
    let tickNear = 0;
    // Segments near a-b (within m), on the copper layers lo..hi (indexes into keys; all when left out).
    function near(a, b, m, visit, lo = 0, hi = keys.length - 1) {
      if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
      if (lo < 0) lo = 0;
      if (hi > keys.length - 1) hi = keys.length - 1;
      const x0 = Math.floor((Math.min(a[0], b[0]) - m) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + m) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - m) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + m) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = cellKey(cx, cy);
        let list = null, own = false;
        for (let l = lo; l <= hi; l++) {
          const c = grids[l].get(k);
          if (!c) continue;
          if (!list) list = c;
          else { if (!own) { list = list.slice(); own = true; } for (const s of c) list.push(s); }
        }
        if (!list) continue;
        if (own) list.sort(byOrder);
        for (let j = 0; j < list.length; j++) {
          const s = list[j];
          if (stampNear[s.n] === tickNear) continue;
          stampNear[s.n] = tickNear; visit(s);
        }
      }
    }
    // The segments of one net near a-b, on any layer (a pair's partner): its own grid, made when
    // first asked for.
    const netGrids = new Map();
    function nearNet(net, a, b, m, visit) {
      let grid = netGrids.get(net);
      if (!grid) { netGrids.set(net, grid = new Map()); for (const s of byNet.get(net) || []) place(grid, s); }
      if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
      const x0 = Math.floor((Math.min(a[0], b[0]) - m) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + m) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - m) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + m) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = grid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) { const s = list[j]; if (stampNear[s.n] !== tickNear) { stampNear[s.n] = tickNear; visit(s); } }
      }
    }
    const holeGrid = new Map();
    const holeStamp = new Int32Array(holes.length);
    let holeTick = 0;
    for (let hi = 0; hi < holes.length; hi++) {
      const h = holes[hi], hr = Math.max(0, h.r || 0);
      const hx0 = Math.floor((h.at[0] - hr) / CELL), hx1 = Math.floor((h.at[0] + hr) / CELL);
      const hy0 = Math.floor((h.at[1] - hr) / CELL), hy1 = Math.floor((h.at[1] + hr) / CELL);
      for (let cx = hx0; cx <= hx1; cx++) for (let cy = hy0; cy <= hy1; cy++) {
        const k = cellKey(cx, cy);
        if (!holeGrid.has(k)) holeGrid.set(k, []);
        holeGrid.get(k).push(hi);
      }
    }
    function holesNear(p, r, visit) {
      holeTick++;
      const x0 = Math.floor((p[0] - r) / CELL), x1 = Math.floor((p[0] + r) / CELL), y0 = Math.floor((p[1] - r) / CELL), y1 = Math.floor((p[1] + r) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = holeGrid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) { const hi = list[j]; if (holeStamp[hi] !== holeTick) { holeStamp[hi] = holeTick; visit(holes[hi]); } }
      }
    }
    // Copper indexes, one per layer, built when first asked for. layerSteps builds one in slices.
    if (planeDoc !== doc) {
      for (const i of planeDoc.items || []) {
        if (typeOf.get(i.layer) !== "Plane") continue;
        if (isFill(i)) push(fills, i.layer, i);
        else if (isCutout(i)) push(cutouts, i.layer, i);
      }
    }
    const copper = new Map(), kept = options.copper instanceof Map ? options.copper : null, pours = new Map();
    for (const r of doc.pcbDrawing?.pours || []) push(pours, r.layer, r);
    let boardNets = null;
    const getBoardNets = () => (boardNets ??= St.boardNets(planeDoc));
    function* layerSteps(key) {
      if (copper.has(key)) return copper.get(key);
      const type = typeOf.get(key), regions = pours.get(key), cuts = cutouts.get(key);
      const pNet = type === "Plane" ? St.planeNet(planeDoc, defs, key, layerOf.get(key), {getBoardNets, pours: regions}) : "";
      const stamp = fillStamp(fills.get(key), cuts, doc.outline, type, pNet), old = kept?.get(key);
      let index, said;
      if (old && old.stamp === stamp && sameRegions(old.regions, regions)) ({index, said} = old);
      else {
        said = new Set();
        index = yield* copperIndexSteps(key, type, regions, fills.get(key), doc.outline, said, {doc, defs, planeDoc, layer: layerOf.get(key), getBoardNets, cutouts: cuts, planeNet: pNet});
        kept?.set(key, {stamp, regions: regionStamp(regions), index, said});
      }
      for (const note of said) notes.add(note);
      copper.set(key, index);
      return index;
    }
    // While ctx.waits is set (a caller that works in slices, see withLayers), a layer that is not
    // indexed yet is asked for by throwing, so that it can be built in slices too.
    const layer = key => { const index = copper.get(key); if (index) return index; if (ctx.waits) throw new MissingLayer(key); return drain(layerSteps(key)); };
    // A Supply Nets rule explicitly declares a voltage for SI. Never infer a board power rail from it.
    const hasSupplies = globalThis.WaffleRules?.stored(doc,options.project)?.list?.some(r=>r.type==="supplyNets"&&r.enabled);
    const supply = net => hasSupplies ? memo(ctx,"supply/"+net,()=>q?.("supplyNets",{net})??null) : null;
    const ctx = {sig, project: options.project, doc, defs, supply, stack, keys, order, typeOf, zOf, subs, regions, q, pairs, pairOf, segs, byNet, vias, holes, caps, viasByNet, holesByNet,
      near, nearNet, holesNear, layer, layerSteps, waits: false, notes, cache: new Map(), nets: new Map(), opts: {...DEFAULTS, ...clean(options)}, built: now() - t0};
    if (!segs.length) notes.add("The board has no routed tracks on nets.");
    if (sig) contexts.set(doc, ctx);
    return ctx;
  }
  function clean(o) {
    const out = {};
    for (const k of Object.keys(DEFAULTS)) if (o[k] !== undefined && o[k] !== null && o[k] !== "") out[k] = +o[k];
    if (o.target === null) out.target = null;
    if (o.diffTarget === null) out.diffTarget = null;
    return out;
  }
  const memo = (ctx, k, f) => { if (ctx.cache.has(k)) return ctx.cache.get(k); const v = f(); ctx.cache.set(k, v); return v; };

  // ------------------------------------------------------------------ stack / impedance helpers
  const subOf = (ctx, id) => ctx.subs.get(id || "main") || ctx.subs.get("main");
  // Constraint for a net on a layer and substack: {target, tolerance, profile, diff, source}.
  function targetFor(ctx, net, key, stack) {
    return memo(ctx, "t\u0001" + net + "\u0001" + key + "\u0001" + (stack || ""), () => {
      const pair = ctx.pairOf.get(net), o = ctx.opts;
      let c = null;
      try { c = pair ? ctx.q?.("diffPairsRouting", {pairName: pair.name, layer: key, stack: stack || undefined}) : ctx.q?.("width", {net, layer: key, stack: stack || undefined}); } catch { c = null; }
      if (c?.impedance) return {target: c.impedance.target, tolerance: c.impedance.tolerance, profile: c.impedance.profile, diff: !!pair, source: "profile", gapMax: c.gapMax ?? null, gap: c.impedance.gap ?? null, maxUncoupled: c.maxUncoupled ?? null};
      const t = pair ? o.diffTarget : o.target;
      return {target: Number.isFinite(t) && t > 0 ? t : null, tolerance: o.tolerance, profile: null, diff: !!pair, source: Number.isFinite(t) && t > 0 ? "default" : "none",
        gapMax: c?.gapMax ?? null, gap: c?.gapPreferred ?? c?.gapMin ?? null, maxUncoupled: c?.maxUncoupled ?? null};
    });
  }
  // Nominal references [up, down] of a layer (the profile's, else the neighbouring copper).
  function nominalRefs(ctx, key, stack, profile) {
    return memo(ctx, "r\u0001" + key + "\u0001" + (stack || "") + "\u0001" + (profile || ""), () => {
      if (profile) { try { const p = S().profileValues(ctx.doc, profile, key, ctx.defs, stack || undefined); if (p && !p.error && p.geometry) return {refs: [p.geometry.refTop, p.geometry.refBottom], geom: p.geom}; } catch { /* stack */ } }
      const g = I().geometry(subOf(ctx, stack).layers, key);
      return {refs: g ? [g.refTop, g.refBottom] : [null, null], geom: null};
    });
  }
  // Solve one piece: {z, model, delay, eeff, structure} or {z:null, model}.
  function solvePiece(ctx, key, stack, up, down, w, gap, nominal) {
    const k = ["z", key, stack || "", up || "", down || "", r4(w), gap == null ? "" : r4(gap), nominal?.geom ? "p" : ""].join("\u0001");
    return memo(ctx, k, () => {
      const layers = subOf(ctx, stack).layers;
      let g = I().geometry(layers, key, [up, down]);
      if (!g || g.structure === "none") return {z: null, model: "no reference"};
      const geom = {structure: g.structure, t: g.t, er: g.er, tanD: g.tanD, h: g.h, h1: g.h1, h2: g.h2, cover: g.cover};
      const base = nominal?.geom;
      if (base && up === nominal.refs[0] && down === nominal.refs[1]) { geom.etch = base.etch || 0; if (base.g > 0) geom.g = base.g; }
      if (gap != null) geom.s = Math.max(gap, .005);
      const r = I().solve({...geom, w});
      if (!r.ok) return {z: null, model: r.error || "outside the model"};
      return {z: gap != null ? r.zdiff : r.z0 ?? r.z, z0: r.z0, model: r.model, delay: r.delay, eeff: r.eeff, structure: g.structure, h: g.structure === "stripline" ? Math.min(g.h1, g.h2) : g.h, geom};
    });
  }
  // Pieces of a segment by rigid-flex region.
  function regionPieces(ctx, s) {
    if (!ctx.regions) return [{a: s.a, b: s.b, stack: null}];
    let p = null;
    try { p = globalThis.WaffleRigidFlex.piecesAlong(ctx.doc, [s.a, s.b], ctx.defs); } catch { p = null; }
    return p?.length ? p.map(x => ({a: x.a, b: x.b, stack: x.stack === "main" ? null : x.stack})) : [{a: s.a, b: s.b, stack: null}];
  }
  // Split a nominal piece where the centre-line fallback changes on either side.
  function referencePieces(ctx, piece, a, b) {
    const layers = subOf(ctx, piece.stack).layers.filter(l => l.key).map(l => l.key);
    const nominal = [piece.up, piece.down];
    const ts = [0, 1], mid = lerp(a, b, .5);
    const candidates = nominal.map((side, i) => {
      if (side.status !== "void") return [];
      const dir = i ? 1 : -1, out = [];
      for (let j = layers.indexOf(side.layer) + dir; j >= 0 && j < layers.length; j += dir) {
        const C = ctx.layer(layers[j]);
        if (C.empty) continue;
        const count = ts.length;
        C.cuts(a[0], a[1], b[0], b[1], ts);
        if (ts.length > count) out.push(C);
        else if (C.at(mid[0], mid[1]) >= 0) {
          // This layer covers every remaining interval. Farther layers cannot win.
          out.push(C);
          break;
        }
      }
      return out;
    });
    ts.sort((x, y) => x - y);
    const pieces = [];
    for (let i = 1; i < ts.length; i++) {
      const t0 = ts[i - 1], t1 = ts[i];
      if (t1 - t0 < 1e-7) continue;
      const mid = lerp(a, b, (t0 + t1) / 2);
      const refs = nominal.map((side, j) => side.status === "void"
        ? candidates[j].find(C => C.at(mid[0], mid[1]) >= 0)?.key ?? null : side.layer);
      const last = pieces.at(-1);
      if (last && last.refs[0] === refs[0] && last.refs[1] === refs[1]) last.t1 = t1;
      else pieces.push({t0, t1, refs});
    }
    return pieces;
  }

  // ------------------------------------------------------------------ one segment
  // Partner (diff-pair mate) gap at a point: edge gap to the nearest parallel mate segment on
  // the same layer, or null.
  function mateGap(ctx, s, p, mate, limit) {
    let best = null;
    const ux = (s.b[0] - s.a[0]) / s.len, uy = (s.b[1] - s.a[1]) / s.len;
    // Only a gap within the limit is used, so the search reaches no farther: the partner's own
    // half width is covered by the margin its segments are placed in the grid with.
    ctx.nearNet(mate, p, p, limit + s.w / 2 + 1e-6, o => {
      if (o.layer !== s.layer) return;
      const vx = (o.b[0] - o.a[0]) / o.len, vy = (o.b[1] - o.a[1]) / o.len;
      if (Math.abs(ux * vy - uy * vx) > SIN_PAR) return;
      const g = segDist(p, o.a, o.b).d - (s.w + o.w) / 2;
      if (best == null || g < best) best = g;
    });
    return best;
  }
  function segmentSpans(ctx, a, b, w, up, down, diff = null) {
    const ax = a[0], ay = a[1], bx = b[0], by = b[1], L = dist(a, b);
    if (!(L > EPS)) return [];
    const nx = -(by - ay) / L * w / 2, ny = (bx - ax) / L * w / 2;
    const lines = [[ax, ay, bx, by], [ax + nx, ay + ny, bx + nx, by + ny], [ax - nx, ay - ny, bx - nx, by - ny]];
    const sides = [up, down].map(k => k ? ctx.layer(k) : null), ts = [0, 1];
    for (const C of sides) if (C && !C.empty) for (const l of lines) C.cuts(l[0], l[1], l[2], l[3], ts);
    let lim = 0;
    if (diff) {
      // Diff pairs: cut where the mate's segments start and end, so coupling is per piece.
      lim = diff.T.gapMax ?? (diff.T.gap ? 2 * diff.T.gap : .5);
      const ux = (bx - ax) / L, uy = (by - ay) / L;
      ctx.nearNet(diff.mate, a, b, lim + w + 1, m => {
        if (m.layer !== diff.s.layer) return;
        for (const q of [m.a, m.b]) { const t = ((q[0] - ax) * ux + (q[1] - ay) * uy) / L; if (t > 1e-6 && t < 1 - 1e-6) ts.push(t); }
      });
    }
    ts.sort((x, y) => x - y);
    const out = [];
    let last = null;
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-7) continue;
      const tm = (ts[k] + ts[k - 1]) / 2;
      const state = sides.map((C, idx) => {
        const layer = idx ? down : up;
        if (!C) return {layer, status: "none", net: null};
        const n = lines.map(l => C.net(C.at(l[0] + (l[2] - l[0]) * tm, l[1] + (l[3] - l[1]) * tm)));
        if (n[0] == null) return {layer, status: "void", net: null};
        if (n[1] == null || n[2] == null) return {layer, status: "partial", net: n[0]};
        return n[1] === n[0] && n[2] === n[0] ? {layer, status: "ok", net: n[0]}
          : {layer, status: "split", net: n[0], other: n[1] !== n[0] ? n[1] : n[2]};
      });
      let gap = null, coupled = null;
      if (diff) {
        const g = mateGap(ctx, diff.s, [ax + (bx - ax) * tm, ay + (by - ay) * tm], diff.mate, lim);
        coupled = g != null && g <= lim + EPS;
        if (coupled) gap = Math.max(g, .005);
      }
      const sigk = state.map(x => x.status + ":" + x.net).join("|") + (diff ? "|" + coupled + ":" + (gap == null ? "" : r4(gap)) : "");
      if (last && last.sigk === sigk) { last.t1 = ts[k]; continue; }
      out.push(last = {sigk, t0: ts[k - 1], t1: ts[k], up: state[0], down: state[1], gap, coupled});
    }
    return out;
  }
  function analyzeSegment(ctx, s, endHoles) {
    const o = ctx.opts, pair = ctx.pairOf.get(s.net), out = [];
    for (const rp of regionPieces(ctx, s)) {
      const T = targetFor(ctx, s.net, s.layer, rp.stack), nom = nominalRefs(ctx, s.layer, rp.stack, T.profile), [up, down] = nom.refs;
      for (const sp of segmentSpans(ctx, rp.a, rp.b, s.w, up, down, pair ? {s, T, mate: pair.mate} : null)) {
        out.push({...sp, stack: rp.stack, T, nom, ra: rp.a, rb: rp.b});
      }
    }
    // Finish pieces: geometry, antipads, references used, impedance and deviation.
    const pieces = [];
    for (const p of out) {
      const a = lerp(p.ra, p.rb, p.t0), b = lerp(p.ra, p.rb, p.t1);
      // Antipad: a void within the clearance of a via or plated hole of this net at a segment end.
      const voidSide = [p.up, p.down].some(x => x.status === "void" || x.status === "partial");
      let antipad = false;
      if (voidSide) for (const h of endHoles) { const r = h.r + o.antipad; if (dist(a, h.at) <= r + EPS && dist(b, h.at) <= r + EPS) { antipad = true; break; } }
      const {gap, coupled} = p;
      const hasFallback = p.up.status === "void" || p.down.status === "void";
      const spans = hasFallback ? referencePieces(ctx, p, a, b) : [{t0: 0, t1: 1, refs: [p.up.layer, p.down.layer]}];
      // Keep nominal continuity findings on the original span when its impedance is subdivided.
      const referenceSpan = spans.length > 1 ? {a, b, len: dist(a, b)} : undefined;
      for (const span of spans) {
        const start = span.t0 === 0 ? a : lerp(a, b, span.t0), end = span.t1 === 1 ? b : lerp(a, b, span.t1);
        const zr = solvePiece(ctx, s.layer, p.stack, span.refs[0], span.refs[1], s.w, gap, p.nom);
        // An uncoupled diff piece: Zdiff ≈ 2 Z0.
        let z = zr.z;
        if (pair && !coupled && z != null) z = 2 * z;
        const target = p.T.target, dev = z != null && target ? (z - target) / target * 100 : null;
        let status = "ok";
        if (z == null) status = "nomodel";
        else if (antipad) status = "antipad";
        else if (dev != null && Math.abs(dev) > p.T.tolerance + 1e-9) status = Math.abs(dev) > 2 * p.T.tolerance ? "fail" : "warn";
        else if (dev == null) status = "info";
        pieces.push({id: s.id, a: start, b: end, len: dist(start, end), referenceSpan, stack: p.stack, up: p.up, down: p.down, refs: span.refs, z, model: zr.model, delay: zr.delay ?? null, target, tolerance: p.T.tolerance, source: p.T.source,
          profile: p.T.profile, dev, status, antipad, coupled, gap});
      }
    }
    return pieces;
  }

  // ------------------------------------------------------------------ net walk
  // Segments of a net in walking order (depth first from an end), with running distance.
  // start: prefer the end nearest this point.
  function walk(segs, start = null) {
    const keyOf = p => Math.round(p[0] * 1e3) + "," + Math.round(p[1] * 1e3), adj = new Map(), pos = new Map();
    for (const s of segs) for (const [e, p] of [[0, s.a], [1, s.b]]) { const k = keyOf(p); if (!adj.has(k)) { adj.set(k, []); pos.set(k, p); } adj.get(k).push([s, e]); }
    const seen = new Set(), order = [];
    let d = 0;
    const far = k => start ? dist(pos.get(k), start) : 0;
    const ends = [...adj.entries()].sort((x, y) => (x[1].length > 1) - (y[1].length > 1) || far(x[0]) - far(y[0]) || x[1].length - y[1].length || (x[0] < y[0] ? -1 : 1));
    for (const [startKey] of ends) {
      const stack = [startKey];
      while (stack.length) {
        const k = stack.pop();
        for (const [s, e] of adj.get(k) || []) {
          if (seen.has(s)) continue;
          seen.add(s);
          const fwd = e === 0, from = fwd ? s.a : s.b, to = fwd ? s.b : s.a;
          order.push({s, from, to, d0: d, d1: d + s.len, fwd});
          d += s.len;
          stack.push(keyOf(to));
        }
      }
    }
    return order;
  }

  // ------------------------------------------------------------------ return path
  // HDI via chains: blind/buried vias of one net whose spans meet on a layer, either stacked
  // (same place) or staggered (offset, joined by a track of the net on the shared layer). A chain
  // is one layer change from its top to its bottom layer, checked once (viastack.js stacks).
  const STAGGER_REACH = 2.5;
  function hdiChains(ctx, net, segs, opts = null) {
    const last = ctx.keys.length - 1, out = new Map();
    const vs = (opts?.vias || ctx.viasByNet.get(net) || []).filter(v => v.span && !(v.span[0] === 0 && v.span[1] === last));
    if (vs.length < 2 || vs.length > 400) return out;
    const tracksAt = opts?.tracksAt || ((v, li) => {
      const ids = new Set();
      for (const s of segs) if (ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) ids.add(s.id);
      return ids;
    });
    const up = vs.map((_, i) => i), find = i => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; }, staggered = new Set();
    for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) {
      const u = vs[i], w = vs[j];
      if (u.net !== w.net) continue;
      const li = u.span[1] === w.span[0] ? u.span[1] : w.span[1] === u.span[0] ? u.span[0] : -1;
      if (li < 0) continue;
      const d = dist(u.at, w.at);
      if (d <= Math.max(u.r, w.r) + 1e-3) { up[find(i)] = find(j); continue; }
      if (d > STAGGER_REACH) continue;
      const a = tracksAt(u, li), b = tracksAt(w, li);
      if ([...a].some(x => b.has(x))) { up[find(i)] = find(j); staggered.add(i); staggered.add(j); }
    }
    const groups = new Map();
    vs.forEach((v, i) => { const k = find(i); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const list = g.map(i => vs[i]).sort((p, q) => p.span[0] - q.span[0] || p.span[1] - q.span[1]);
      const ch = {vias: list, head: list[0], lo: Math.min(...list.map(x => x.span[0])), hi: Math.max(...list.map(x => x.span[1])), kind: g.some(i => staggered.has(i)) ? "staggered" : "stacked"};
      for (const v of list) out.set(v, ch);
    }
    return out;
  }
  // A return path through partial-span vias of the reference net near `at`: stacked or staggered
  // microvias whose spans join from layer lo to hi, each within the radius. {d, id, at, chain} or null.
  function refChain(ctx, at, radius, net, lo, hi) {
    const cand = [];
    ctx.holesNear(at, radius, h => { if (h.net === net && h.span[1] > h.span[0] && dist(h.at, at) <= radius + EPS && h.span[1] >= lo && h.span[0] <= hi) cand.push(h); });
    if (cand.length < 2) return null;
    cand.sort((p, q) => p.span[0] - q.span[0] || q.span[1] - p.span[1]);
    let reach = lo, used = [], kind = "stacked";
    while (reach < hi) {
      let next = null;
      for (const h of cand) if (h.span[0] <= reach && h.span[1] > reach && (!used.length || dist(h.at, used.at(-1).at) <= STAGGER_REACH) && (!next || h.span[1] > next.span[1] || h.span[1] === next.span[1] && dist(h.at, at) < dist(next.at, at))) next = h;
      if (!next) return null;
      if (used.length && dist(next.at, used.at(-1).at) > Math.max(next.r, used.at(-1).r) + 1e-3) kind = "staggered";
      used.push(next); reach = next.span[1];
    }
    if (used.length < 2 || used[0].span[0] > lo) return null;
    const d = Math.max(...used.map(h => dist(h.at, at)));
    return {d, id: used[0].id, at: used[0].at, chain: {kind, vias: used.map(h => h.id)}};
  }
  function classifyReturn(ctx, at, A, B, opts = ctx.opts) {
    if (!A.length || !B.length) return {status: "warn", kind: "no-reference"};
    for (const a of A) for (const b of B) {
      if (a.layer === b.layer && a.net === b.net) return {status: "ok", kind: "shared", shared: a};
    }
    // Same net on different layers: a stitching via or chain spanning both, nearest within the radius.
    const isRef = S().isReferenceNet;
    const retR = opts?.returnRadius ?? ctx.opts?.returnRadius ?? DEFAULTS.returnRadius;
    const capR = opts?.capRadius ?? ctx.opts?.capRadius ?? DEFAULTS.capRadius;
    let best = null, sameRefNet = null, hasRealPair = false;
    for (const a of A) {
      const aRef = isRef(a.net);
      for (const b of B) {
        if (!aRef || !isRef(b.net)) continue;
        hasRealPair = true;
        if (a.net !== b.net) continue;
        sameRefNet ||= a.net;
        const ia = ctx.order.get(a.layer), ib = ctx.order.get(b.layer), lo = Math.min(ia, ib), hi = Math.max(ia, ib);
        ctx.holesNear(at, retR, h => {
          if (h.net !== a.net || h.span[0] > lo || h.span[1] < hi) return;
          const d = dist(h.at, at);
          if (d <= retR + EPS && (!best || d < best.d)) best = {d, id: h.id, at: h.at, net: a.net};
        });
      }
    }
    if (!best && sameRefNet) {
      for (const a of A) for (const b of B) {
        if (best || a.net !== b.net || !isRef(a.net)) continue;
        const ia = ctx.order.get(a.layer), ib = ctx.order.get(b.layer);
        const c = refChain(ctx, at, retR, a.net, Math.min(ia, ib), Math.max(ia, ib));
        if (c) best = {...c, net: a.net};
      }
    }
    if (best) return {status: "ok", kind: "via", d: best.d, by: best.id, byAt: best.at, byNet: best.net, ...(best.chain ? {byChain: best.chain} : null)};
    if (sameRefNet) return {status: "fail", kind: "missing-via", refNet: sameRefNet};
    if (!hasRealPair) return {status: "warn", kind: "unassigned-plane"};
    // Different reference nets: a stitching capacitor between them nearby.
    let cap = null;
    for (const c of ctx.caps) for (const a of A) for (const b of B) {
      if (!isRef(a.net) || !isRef(b.net) || !c.nets.has(a.net) || !c.nets.has(b.net)) continue;
      const d = dist(c.at, at);
      if (d <= capR + EPS && (!cap || d < cap.d)) cap = {d, id: c.id, ref: c.ref, at: c.at};
    }
    if (cap) return {status: "ok", kind: "capacitor", d: cap.d, by: cap.ref, byAt: cap.at};
    return {status: "fail", kind: "net-change"};
  }
  function returnPaths(ctx, net, results) {
    const o = ctx.opts, out = [], segs = ctx.byNet.get(net) || [], chains = hdiChains(ctx, net, segs);
    for (const v of ctx.viasByNet.get(net) || []) {
      const ch = chains.get(v);
      if (ch && ch.head !== v) continue; // a stacked or staggered chain is one layer change, checked at its first via
      const touching = new Map();
      for (const m of ch ? ch.vias : [v]) for (const s of segs) {
        if (ch) { const li = ctx.order.get(s.layer); if (li > ch.lo && li < ch.hi) continue; } // the chain's own jogs
        const da = dist(s.a, m.at), db = dist(s.b, m.at);
        if (Math.min(da, db) <= m.r + s.w / 2 + 1e-3) { const e = da <= db ? 0 : 1; if (!touching.has(s.layer)) touching.set(s.layer, {s, e, m}); }
      }
      if (touching.size < 2) continue;
      const refsAt = ({s, e, m = v}) => {
        const pieces = results.get(s) || [], list = e === 0 ? pieces : [...pieces].reverse(), set = [];
        for (const p of list) {
          if (dist(e === 0 ? p.a : p.b, m.at) > 2.5) break;
          if (p.antipad) continue;
          for (const x of [p.up, p.down]) if (x.layer && x.status !== "void" && x.net != null) set.push({layer: x.layer, net: x.net});
          if (set.length) break;
        }
        return set;
      };
      const layers = [...touching.keys()];
      for (let i = 0; i < layers.length; i++) for (let j = i + 1; j < layers.length; j++) {
        const A = refsAt(touching.get(layers[i])), B = refsAt(touching.get(layers[j]));
        const row = {via: v.id, net, at: v.at, from: layers[i], to: layers[j], refsFrom: A, refsTo: B, status: "ok", kind: null, distance: null, by: null, ...(ch ? {chain: {kind: ch.kind, vias: ch.vias.map(x => x.id)}} : {})};
        const c = classifyReturn(ctx, v.at, A, B, o);
        row.status = c.status; row.kind = c.kind;
        if (c.d != null) row.distance = r4(c.d);
        if (c.by != null) row.by = c.by;
        if (c.byAt != null) row.byAt = c.byAt;
        if (c.byChain) row.byChain = c.byChain;
        out.push(row);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ crosstalk
  function maxGapFor(ctx, key) {
    if (ctx.opts.maxGap > 0) return ctx.opts.maxGap;
    return memo(ctx, "mg\u0001" + key, () => {
      const nom = nominalRefs(ctx, key, null, null), z = solvePiece(ctx, key, null, nom.refs[0], nom.refs[1], .15, null, nom);
      return Math.max(.25, Math.min(2, 4 * (z.h || .2)));
    });
  }
  function coupling(ctx, key, w, gap) {
    return memo(ctx, "k\u0001" + key + "\u0001" + r4(w) + "\u0001" + Math.round(gap * 200), () => {
      const nom = nominalRefs(ctx, key, null, null), z = solvePiece(ctx, key, null, nom.refs[0], nom.refs[1], w, null, nom);
      return z.geom ? kb(z.geom, w, Math.round(gap * 200) / 200) : null;
    });
  }
  function broadsideFor(ctx, s, o, d) {
    const za = ctx.zOf.get(s.layer), zb = ctx.zOf.get(o.layer);
    if (!za || !zb) return null;
    const ca = za.z + za.t / 2, cb = zb.z + zb.t / 2, ia = ctx.order.get(s.layer), ib = ctx.order.get(o.layer);
    // The common nearest plane: the copper layer beyond the pair on the side closer to it.
    const lo = Math.min(ia, ib), hi = Math.max(ia, ib), above = lo > 0 ? ctx.zOf.get(ctx.keys[lo - 1]) : null, below = hi < ctx.keys.length - 1 ? ctx.zOf.get(ctx.keys[hi + 1]) : null;
    const hAbove = above ? [ca - (above.z + above.t), cb - (above.z + above.t)] : null, hBelow = below ? [below.z - ca, below.z - cb] : null;
    const h = hAbove && hBelow ? (Math.max(...hAbove) <= Math.max(...hBelow) ? hAbove : hBelow) : hAbove || hBelow;
    if (!h) return null;
    return broadside(s.w, o.w, za.t, Math.abs(h[0]), Math.abs(h[1]), d);
  }
  function* crosstalkSteps(ctx, net, mateNet) {
    const o = ctx.opts, segs = ctx.byNet.get(net) || [], agg = new Map();
    for (const s of segs) {
      if (due()) { yield; pace.t = now(); }
      const ia = ctx.order.get(s.layer), mg = maxGapFor(ctx, s.layer);
      const ux = (s.b[0] - s.a[0]) / s.len, uy = (s.b[1] - s.a[1]) / s.len;
      ctx.near(s.a, s.b, mg + s.w + 1, t => {
        if (t.net === net || t.net === mateNet) return;
        const ib = ctx.order.get(t.layer), dz = Math.abs(ia - ib);
        if (dz > 1) return;
        const vx = (t.b[0] - t.a[0]) / t.len, vy = (t.b[1] - t.a[1]) / t.len;
        if (Math.abs(ux * vy - uy * vx) > SIN_PAR) return;
        // Overlap of t's projection on s, and the mean perpendicular centre distance.
        const pa = (t.a[0] - s.a[0]) * ux + (t.a[1] - s.a[1]) * uy, pb = (t.b[0] - s.a[0]) * ux + (t.b[1] - s.a[1]) * uy;
        const lo = Math.max(0, Math.min(pa, pb)), hi = Math.min(s.len, Math.max(pa, pb)), Lc = hi - lo;
        if (Lc < .05) return;
        const da = (t.a[0] - s.a[0]) * -uy + (t.a[1] - s.a[1]) * ux, db = (t.b[0] - s.a[0]) * -uy + (t.b[1] - s.a[1]) * ux;
        const d = Math.abs((da + db) / 2), gap = d - (s.w + t.w) / 2;
        let k = null;
        if (dz === 0) { if (gap > mg || gap < -EPS) return; k = coupling(ctx, s.layer, (s.w + t.w) / 2, Math.max(gap, .01)); }
        else { if (d - t.w / 2 - s.w / 2 > mg) return; k = broadsideFor(ctx, s, t, d); }
        if (!k) return;
        const v = C0 / Math.sqrt(k.eeff), x = crosstalk({kb: k.kb, kf: k.kf, length: Lc, v, rise: o.rise});
        const key = t.net + "\u0001" + (dz ? "adjacent" : "same");
        let e = agg.get(key);
        if (!e) agg.set(key, e = {victim: net, aggressor: t.net, relation: dz ? "adjacent" : "same", length: 0, minGap: Infinity, kbMax: 0, sum: 0, fext: 0, stretches: [], layers: new Set()});
        e.length += Lc; e.minGap = Math.min(e.minGap, Math.max(0, gap)); e.kbMax = Math.max(e.kbMax, k.kb);
        e.sum += k.kb * Math.min(1, Lc / x.lsat); e.fext += x.fext; e.layers.add(s.layer + (dz ? "/" + t.layer : ""));
        if (e.stretches.length < 200) e.stretches.push({a: lerp(s.a, s.b, lo / s.len), b: lerp(s.a, s.b, hi / s.len), w: s.w, kb: k.kb, gap: Math.max(0, gap), layer: s.layer});
      }, ia - 1, ia + 1);
    }
    return [...agg.values()].map(e => {
      const next = Math.min(e.kbMax, e.sum);
      return {victim: e.victim, aggressor: e.aggressor, relation: e.relation, layers: [...e.layers], length: r4(e.length), minGap: r4(e.minGap), kb: e.kbMax,
        next, fext: e.fext, nextPct: r2(next * 100), fextPct: r2(e.fext * 100), status: next * 100 > o.maxCrosstalk ? "warn" : "ok", stretches: e.stretches, estimate: true};
    }).sort((a, b) => b.next - a.next);
  }

  // ------------------------------------------------------------------ diff pairs
  function diffPairOf(ctx, name, results) {
    const p = ctx.pairs.find(x => x.name === name);
    if (!p) return null;
    const P = ctx.byNet.get(p.positive) || [], N = ctx.byNet.get(p.negative) || [];
    const T = targetFor(ctx, p.positive, (P[0] || N[0])?.layer || "Top", null);
    const len = list => list.reduce((s, x) => s + x.len, 0);
    const delayOf = list => list.reduce((sum, s) => sum + (results.get(s) || []).reduce((q, x) => q + x.len * (x.delay ?? 0), 0), 0);
    // Uncoupled runs, merged along each net's walk.
    const runs = [];
    let uncP = 0, uncN = 0;
    for (const [list, role] of [[P, "P"], [N, "N"]]) {
      let cur = null;
      for (const w of walk(list)) for (const x of w.fwd ? results.get(w.s) || [] : [...(results.get(w.s) || [])].reverse()) {
        if (x.coupled === false) {
          const a = w.fwd ? x.a : x.b, b = w.fwd ? x.b : x.a;
          if (cur && dist(cur.b, a) < 1e-3) { cur.b = b; cur.length += x.len; cur.points.push(b); } else runs.push(cur = {role, a, b, length: x.len, points: [a, b], layer: w.s.layer});
          if (role === "P") uncP += x.len; else uncN += x.len;
        } else cur = null;
      }
    }
    // Phase: running length of P minus N's at its nearest point.
    const wp = walk(P), wn = N.length ? [1] : [], phase = [];
    if (wp.length && wn.length) {
      const wn2 = walk(N, wp[0].from), place = new Map(wn2.map((m, i) => [m.s, i]));
      for (const w of wp) {
        for (const tp of [0, 1]) {
          const pt = tp ? w.to : w.from, dP = tp ? w.d1 : w.d0;
          // The nearest piece of N within 5 mm, the first along N's walk when two are as near.
          // A piece found within a search radius is the nearest of all, so a coupled pair is
          // settled by the first, short search.
          let best = null, first = -1;
          for (const reach of [.5, 5]) {
            ctx.nearNet(p.negative, pt, pt, reach, s => {
              const i = place.get(s), m = wn2[i], r = segDist(pt, m.from, m.to);
              if (!best || r.d < best.d || r.d === best.d && i < first) { best = {d: r.d, dn: m.d0 + r.t * (m.d1 - m.d0)}; first = i; }
            });
            if (best && best.d <= reach) break;
          }
          if (best && best.d < 5) phase.push({d: r4(dP), mismatch: r4(dP - best.dn), at: pt});
        }
      }
    }
    const lp = len(P), ln = len(N), dp = delayOf(P), dn = delayOf(N), maxUnc = T.maxUncoupled;
    const worstPhase = phase.reduce((m, x) => Math.max(m, Math.abs(x.mismatch)), 0);
    return {name, positive: p.positive, negative: p.negative, lengthP: r4(lp), lengthN: r4(ln), skew: r4(Math.abs(lp - ln)), delaySkew: r2(Math.abs(dp - dn)),
      uncoupledP: r4(uncP), uncoupledN: r4(uncN), uncoupled: r4(Math.max(uncP, uncN)), maxUncoupled: maxUnc, runs, phase, worstPhase: r4(worstPhase),
      status: maxUnc != null && Math.max(uncP, uncN) > maxUnc + 1e-6 ? "fail" : "ok"};
  }

  // ------------------------------------------------------------------ net and board
  function analyzeNet(ctxOrDoc, net, options = {}) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("analysis", "check");
    const run = () => drain(netSteps(ctxOrDoc, net, options));
    return span ? span.run(run) : run();
  }
  // The analysis of one net in slices (see "pacing"): it yields between segments.
  function* netSteps(ctxOrDoc, net, options = {}) {
    const ctx = ctxOrDoc?.segs ? ctxOrDoc : context(ctxOrDoc, options.defs, options);
    const t0 = now(), segs = ctx.byNet.get(net) || [], pair = ctx.pairOf.get(net) || null;
    const endHoles = ctx.holesByNet.get(net) || [];
    const results = new Map();
    for (const s of segs) { results.set(s, yield* withLayers(ctx, () => analyzeSegment(ctx, s, endHoles))); if (due()) { yield; pace.t = now(); } }
    // Profile along the walk.
    const order = walk(segs), profile = [];
    for (const w of order) {
      const list = results.get(w.s) || [];
      for (const p of w.fwd ? list : [...list].reverse()) {
        const off = w.fwd ? dist(w.s.a, p.a) : dist(w.s.b, p.b);
        profile.push({d0: r4(w.d0 + off), d1: r4(w.d0 + off + p.len), z: p.z == null ? null : r2(p.z), target: p.target, tolerance: p.tolerance, layer: w.s.layer, status: p.status, id: w.s.id});
      }
    }
    const pieces = [...results.values()].flat(), events = [];
    for (const s of segs) {
      const list = results.get(s) || [];
      for (const side of ["up", "down"]) {
        let lastNet = null;
        for (let i = 0; i < list.length; i++) {
          const p = list[i], x = p[side], span = p.referenceSpan ?? p;
          if (!x.layer || p.antipad || (p.referenceSpan && list[i - 1]?.referenceSpan === span)) continue;
          if (x.status === "void" || x.status === "partial") {
            if (span.len >= ctx.opts.minVoid) events.push({kind: x.status === "void" ? "void" : "partial", net, id: s.id, layer: s.layer, ref: x.layer, length: r4(span.len), at: lerp(span.a, span.b, .5), a: span.a, b: span.b,
              detail: x.status === "void" ? "No copper on " + x.layer + " under " + r4(span.len) + " mm of track" : "The track edge overhangs the copper on " + x.layer});
          } else if (x.status === "split") events.push({kind: "split", net, id: s.id, layer: s.layer, ref: x.layer, length: r4(span.len), at: lerp(span.a, span.b, .5), a: span.a, b: span.b, detail: "The track straddles a split between nets on " + x.layer});
          if (x.net != null && x.status !== "void") {
            if (lastNet != null && x.net !== lastNet) events.push({kind: "split-crossing", net, id: s.id, layer: s.layer, ref: x.layer, at: p.a, a: p.a, b: p.a, from: lastNet, to: x.net,
              detail: "The track crosses from " + lastNet + " to " + x.net + " on " + x.layer});
            lastNet = x.net;
          }
        }
      }
      if (list.every(p => p.status === "nomodel") && list.length) events.push({kind: "no-reference", net, id: s.id, layer: s.layer, at: lerp(s.a, s.b, .5), a: s.a, b: s.b, length: r4(s.len), detail: "No reference plane: impedance undefined"});
    }
    const returns = returnPaths(ctx, net, results);
    const xt = yield* crosstalkSteps(ctx, net, pair?.mate);
    const zs = pieces.filter(p => p.z != null && !p.antipad).map(p => p.z);
    const devs = pieces.filter(p => p.dev != null && !p.antipad).map(p => p.dev);
    const worst = devs.reduce((m, d) => Math.abs(d) > Math.abs(m) ? d : m, 0);
    const length = segs.reduce((s, x) => s + x.len, 0);
    const unmodeled = r4(pieces.reduce((total, p) => total + (p.z == null ? p.len : 0), 0));
    const T = segs.length ? targetFor(ctx, net, segs[0].layer, null) : null;
    const res = {net, pair: pair ? {name: pair.name, role: pair.role, mate: pair.mate} : null, length: r4(length), segments: segs.length,
      target: T?.target ?? null, tolerance: T?.tolerance ?? null, source: T?.source ?? null, profileName: T?.profile ?? null,
      zMin: zs.length ? r2(Math.min(...zs)) : null, zMax: zs.length ? r2(Math.max(...zs)) : null, worstDev: devs.length ? r2(worst) : null,
      outside: r4(pieces.filter(p => p.status === "fail" || p.status === "warn").reduce((s, p) => s + p.len, 0)),
      ...(unmodeled > 0 ? {unmodeled} : null), events, returns, crosstalk: xt, results, profile, ms: 0};
    res.diff = pair && pair.role === "P" ? diffPairOf(ctx, pair.name, new Map([...results, ...(yield* mateSteps(ctx, pair.mate, endHoles))])) : null;
    const counts = {ref: events.length, ret: returns.filter(r => r.status !== "ok").length, xt: xt.filter(x => x.status !== "ok").length};
    res.counts = counts;
    res.status = pieces.some(p => p.status === "fail") || counts.ret || events.some(e => e.kind === "split" || e.kind === "split-crossing" || e.kind === "void") || res.diff?.status === "fail" ? "fail"
      : pieces.some(p => p.status === "warn" || p.status === "nomodel") || counts.xt || events.length ? "warn" : "ok";
    res.ms = now() - t0;
    const supply=ctx.supply(net);if(supply)res.supply={voltage:supply.voltage,rule:supply.ruleName};
    ctx.nets.set(net, res);
    return res;
  }
  function* mateSteps(ctx, mate, ownHoles) {
    const known = ctx.nets.get(mate);
    if (known) return known.results;
    const holes = ctx.holesByNet.get(mate) || [], m = new Map();
    for (const s of ctx.byNet.get(mate) || []) { m.set(s, yield* withLayers(ctx, () => analyzeSegment(ctx, s, holes.length ? holes : ownHoles))); if (due()) { yield; pace.t = now(); } }
    return m;
  }
  function* steps(doc, defs, options = {}) {
    const t0 = now(), ctx = options.context || context(doc, defs, options);
    // Power and ground nets are planes or supplies, not signals: left out unless asked for.
    const names = options.nets ? options.nets.filter(n => ctx.byNet.has(n)) : [...ctx.byNet.keys()].filter(n => options.includePower || !POWER.test(n) && !ctx.supply(n)).sort();
    // A pair's P net is analysed after N so the mate's pieces are reused.
    names.sort((a, b) => (ctx.pairOf.get(a)?.role === "P") - (ctx.pairOf.get(b)?.role === "P"));
    const nets = [];
    let i = 0;
    for (const n of names) { nets.push(analyzeNet(ctx, n)); i++; yield {done: i, total: names.length}; }
    return summarize(ctx, nets, now() - t0);
  }
  function analyze(doc, defs, options = {}) {
    const it = steps(doc, defs, options);
    let r = it.next();
    while (!r.done) r = it.next();
    return r.value;
  }
  function summarize(ctx, nets, ms) {
    const events = nets.flatMap(n => n.events), returns = nets.flatMap(n => n.returns);
    const seen = new Map();
    for (const n of nets) for (const x of n.crosstalk) {
      const k = [x.victim, x.aggressor].sort().join("\u0001") + "\u0001" + x.relation, e = seen.get(k);
      if (!e || x.next > e.next) seen.set(k, x);
    }
    const crosstalk = [...seen.values()].sort((a, b) => b.next - a.next);
    const pairs = nets.map(n => n.diff).filter(Boolean);
    const out = {document_id: ctx.doc.id, nets, events, returns, crosstalk, pairs, notes: [...ctx.notes], options: {...ctx.opts},
      stats: {ms: r2(ms), nets: nets.length, segments: ctx.segs.length, context: r2(ctx.built)}};
    out.violations = violations(out);
    return out;
  }
  // DRC-style violations: [{kind, severity, net, id, at, title, detail}].
  function violations(rep) {
    const out = [];
    for (const n of rep.nets) {
      if (n.worstDev != null && n.target && Math.abs(n.worstDev) > n.tolerance) {
        const p = [...n.results.values()].flat().filter(x => x.dev != null && !x.antipad).sort((a, b) => Math.abs(b.dev) - Math.abs(a.dev))[0];
        out.push({kind: "impedance", severity: Math.abs(n.worstDev) > 2 * n.tolerance ? "Error" : "Warning", net: n.net, id: p?.id ?? null, at: p ? lerp(p.a, p.b, .5) : null,
          title: "Impedance " + n.net, detail: (n.pair ? "Zdiff" : "Z") + " " + r2(p?.z) + " Ω vs " + n.target + " Ω ±" + n.tolerance + " % (" + (n.worstDev > 0 ? "+" : "") + n.worstDev + " %), " + n.outside + " mm outside"});
      }
    }
    for (const e of rep.events) out.push({kind: "reference", severity: e.kind === "partial" ? "Warning" : "Error", net: e.net, id: e.id, at: e.at, title: "Reference plane " + e.net, detail: e.detail});
    for (const r of rep.returns) if (r.status !== "ok") out.push({kind: "return-path", severity: r.status === "fail" ? "Error" : "Warning", net: r.net, id: r.via, at: r.at, title: "Return path " + r.net,
      detail: r.kind === "missing-via" ? "Layer change " + r.from + "→" + r.to + ": no stitching via within " + rep.options.returnRadius + " mm"
        : r.kind === "net-change" ? "Reference changes net at " + r.from + "→" + r.to + ": no stitching capacitor within " + rep.options.capRadius + " mm"
        : r.kind === "unassigned-plane" ? "Layer change " + r.from + "→" + r.to + ": reference plane net is unassigned; assign a board net to each plane layer"
        : "No reference plane on one side of the layer change"});
    for (const x of rep.crosstalk) if (x.status !== "ok") out.push({kind: "crosstalk", severity: "Warning", net: x.victim, id: null, at: x.stretches[0]?.a || null, title: "Crosstalk " + x.victim + " ↔ " + x.aggressor,
      detail: "Estimated NEXT " + x.nextPct + " %, FEXT " + x.fextPct + " % over " + x.length + " mm (" + x.relation + " layer, min gap " + x.minGap + " mm)"});
    for (const p of rep.pairs) if (p.status === "fail") out.push({kind: "diff-pair", severity: "Warning", net: p.positive, id: null, at: p.runs[0]?.a || null, title: "Diff pair " + p.name,
      detail: "Uncoupled " + p.uncoupled + " mm exceeds " + p.maxUncoupled + " mm"});
    return out;
  }

  // ------------------------------------------------------------------ MCP si_analysis
  function plainNet(n, full) {
    const pt = p => p ? [r4(p[0]), r4(p[1])] : null;
    const out = {net: n.net, pair: n.pair, length: n.length, segments: n.segments, target: n.target, tolerance: n.tolerance, target_source: n.source, profile: n.profileName,
      z_min: n.zMin, z_max: n.zMax, worst_deviation_pct: n.worstDev, length_outside: n.outside, status: n.status, counts: n.counts};
    if (n.unmodeled > 0) out.length_unmodeled = n.unmodeled;
    if (n.supply) out.supply = n.supply;
    if (full) {
      out.pieces = n.profile.map(p => ({...p}));
      out.events = n.events.map(e => ({kind: e.kind, id: e.id, layer: e.layer, ref: e.ref, length: e.length, at: pt(e.at), detail: e.detail}));
      out.returns = n.returns.map(r => ({via: r.via, at: pt(r.at), from: r.from, to: r.to, status: r.status, kind: r.kind, distance: r.distance, by: r.by}));
      out.crosstalk = n.crosstalk.slice(0, 20).map(x => ({aggressor: x.aggressor, relation: x.relation, length: x.length, min_gap: x.minGap, kb: r4(x.kb), next_pct: x.nextPct, fext_pct: x.fextPct, status: x.status}));
      if (n.diff) out.diff_pair = {...n.diff, runs: n.diff.runs.map(r => ({role: r.role, length: r4(r.length), a: pt(r.a), b: pt(r.b), layer: r.layer})), phase: n.diff.phase.slice(0, 200).map(x => ({d: x.d, mismatch: x.mismatch}))};
    }
    return out;
  }
  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p);
    const opts = {project: p, target: a.target, diffTarget: a.diff_target, tolerance: a.tolerance, rise: a.rise_time_ns, returnRadius: a.return_radius, capRadius: a.cap_radius, maxGap: a.max_gap, maxCrosstalk: a.max_crosstalk_pct};
    const rep = analyze(doc, defs, {...opts, nets: a.nets});
    const full = !!a.nets?.length || a.detail === true;
    let nets = rep.nets;
    if (a.failing_only) nets = nets.filter(n => n.status !== "ok");
    const page = host.page || ((items) => ({items}));
    return {document_id: doc.id, units: "mm", models: {impedance: "WaffleImpedance closed-form quasi-TEM (field-solver checked)", crosstalk: "estimate: Kb = (Cm/C + Lm/L)/4, NEXT = Kb·min(1, 2Lc/(v·Tr)); FEXT = Lc/(2v·Tr)·|Cm/C − Lm/L|"},
      options: rep.options, stats: rep.stats, notes: rep.notes,
      summary: {nets: rep.nets.length, failing: rep.nets.filter(n => n.status === "fail").length, warnings: rep.nets.filter(n => n.status === "warn").length,
        reference_events: rep.events.length, return_path_issues: rep.returns.filter(r => r.status !== "ok").length, crosstalk_flags: rep.crosstalk.filter(x => x.status !== "ok").length},
      crosstalk: rep.crosstalk.slice(0, 50).map(x => ({victim: x.victim, aggressor: x.aggressor, relation: x.relation, length: x.length, min_gap: x.minGap, kb: r4(x.kb), next_pct: x.nextPct, fext_pct: x.fextPct, status: x.status})),
      diff_pairs: rep.pairs.map(d => ({name: d.name, positive: d.positive, negative: d.negative, skew: d.skew, delay_skew_ps: d.delaySkew, uncoupled: d.uncoupled, max_uncoupled: d.maxUncoupled, worst_phase: d.worstPhase, status: d.status})),
      violations: a.violations === false ? undefined : rep.violations.slice(0, 500).map(v => ({...v, at: v.at ? [r4(v.at[0]), r4(v.at[1])] : null})),
      ...page(nets.map(n => plainNet(n, full)), a)};
  }

  // ------------------------------------------------------------------ overlay
  const COLORS = {ok: "#3ee07a", warn: "#ffc233", fail: "#ff5cf0", info: "#6aa0ff", nomodel: "#c04fd8", antipad: "#7f8a99", void: "#e5484d", partial: "#e6a417", split: "#a970ff",
    xt: "#00b8d9", unc: "#ff8a00", ret: "#e5484d", retOk: "#2fb35a"};
  // Draws a board or net result in world coordinates. modes: Set of impedance | reference |
  // return | crosstalk | diff.
  function draw(g, rep, modes, {scale, focus} = {}) {
    if (!rep) return;
    const px = 1 / (scale || 1), nets = focus ? rep.nets.filter(n => n.net === focus) : rep.nets;
    g.save(); g.lineCap = "round"; g.lineJoin = "round";
    const line = (a, b, w, c, alpha, dash) => { g.globalAlpha = alpha; g.strokeStyle = c; g.lineWidth = w; g.setLineDash(dash || []); g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); };
    // Impedance: a dark casing under a coloured core, so the colour reads on any copper colour.
    if (modes.has("impedance")) for (const pass of [0, 1]) for (const n of nets) for (const [s, list] of n.results) for (const p of list) {
      const w = Math.max(s.w * .5, 2.5 * px);
      if (pass === 0) line(p.a, p.b, w + 3 * px, "#000", .55);
      else line(p.a, p.b, w, COLORS[p.status] || COLORS.info, 1, p.status === "nomodel" ? [4 * px, 3 * px] : null);
    }
    if (modes.has("reference")) {
      for (const e of rep.events) {
        if (focus && e.net !== focus) continue;
        if (e.a && e.b && dist(e.a, e.b) > 1e-6) line(e.a, e.b, 6 * px, COLORS[e.kind] || COLORS.void, .7);
        if (e.kind === "split-crossing" || e.kind === "split") { const r = 6 * px, [x, y] = e.at; g.globalAlpha = 1; g.strokeStyle = COLORS.split; g.lineWidth = 2 * px; g.setLineDash([]); g.beginPath(); g.moveTo(x - r, y - r); g.lineTo(x + r, y + r); g.moveTo(x + r, y - r); g.lineTo(x - r, y + r); g.stroke(); }
      }
    }
    if (modes.has("return")) for (const r of rep.returns) {
      if (focus && r.net !== focus) continue;
      g.globalAlpha = 1; g.setLineDash([]); g.lineWidth = 2 * px; g.strokeStyle = r.status === "ok" ? COLORS.retOk : COLORS.ret;
      g.beginPath(); g.arc(r.at[0], r.at[1], (r.status === "ok" ? 5 : 8) * px, 0, Math.PI * 2); g.stroke();
      if (r.byAt) line(r.at, r.byAt, 1.5 * px, COLORS.retOk, .9, [3 * px, 2 * px]);
    }
    if (modes.has("crosstalk")) for (const x of rep.crosstalk) {
      if (focus && x.victim !== focus && x.aggressor !== focus) continue;
      for (const s of x.stretches) line(s.a, s.b, Math.max(s.w * 2.5, 4 * px), x.status === "ok" ? COLORS.xt : COLORS.fail, Math.min(.75, .2 + s.kb * 6));
    }
    if (modes.has("diff")) for (const p of rep.pairs) {
      if (focus && p.positive !== focus && p.negative !== focus) continue;
      for (const r of p.runs) for (let i = 1; i < r.points.length; i++) line(r.points[i - 1], r.points[i], 5 * px, COLORS.unc, .9, [5 * px, 3 * px]);
    }
    g.restore();
  }

  // ------------------------------------------------------------------ dialog
  let H = null, last = null, modes = new Set(["impedance", "reference", "return"]), focusNet = null, job = 0, isOpen = false, siControls = null;
  const PREF = "waffle.si.options";
  function loadPrefs() { try { return JSON.parse(globalThis.localStorage?.getItem(PREF) || "{}") || {}; } catch { return {}; } }
  function savePrefs(o) { try { globalThis.localStorage?.setItem(PREF, JSON.stringify(o)); } catch { /* private mode */ } }
  // SVG plot of a net's impedance along its length with the target band.
  function plot(n, doc = document) {
    const NS = "http://www.w3.org/2000/svg", W = 360, Hh = 152, L = 38, R = 10, T = 10, B = 22;
    const svg = doc.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + Hh); svg.setAttribute("class", "si-plot"); svg.setAttribute("role", "img");
    const s = (tag, a, text) => { const x = doc.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) x.setAttribute(k, v); if (text != null) x.textContent = text; svg.append(x); return x; };
    const prof = n.profile.filter(p => p.z != null), len = Math.max(n.length, 1e-3);
    const length = n.unmodeled > 0 ? r4(n.length - n.unmodeled) + " of " + n.length : n.length;
    const description = prof.length ? (n.zMin ?? "–") + " to " + (n.zMax ?? "–") + " Ω over " + length + " mm" : "No impedance model";
    svg.setAttribute("aria-label", "Impedance along " + n.net + ": " + description);
    if (!prof.length) { s("text", {x: W / 2, y: Hh / 2, "text-anchor": "middle", class: "si-plot-muted"}, "No impedance model along this net"); return svg; }
    let lo = Math.min(...prof.map(p => p.z)), hi = Math.max(...prof.map(p => p.z));
    if (n.target) { lo = Math.min(lo, n.target * (1 - 2 * n.tolerance / 100)); hi = Math.max(hi, n.target * (1 + 2 * n.tolerance / 100)); }
    const pad = (hi - lo) * .08 || 1; lo -= pad; hi += pad;
    const X = d => L + (W - L - R) * d / len, Y = z => T + (Hh - T - B) * (1 - (z - lo) / (hi - lo));
    if (n.target) {
      const t = n.target, tol = n.tolerance / 100;
      s("rect", {x: L, y: Y(t * (1 + tol)), width: W - L - R, height: Math.max(0, Y(t * (1 - tol)) - Y(t * (1 + tol))), class: "si-band"});
      s("line", {x1: L, x2: W - R, y1: Y(t), y2: Y(t), class: "si-target"});
    }
    for (const z of [lo + pad, (lo + hi) / 2, hi - pad]) { s("text", {x: L - 4, y: Y(z) + 3, "text-anchor": "end", class: "si-axis"}, z.toFixed(0)); }
    s("text", {x: L, y: Hh - 5, class: "si-axis"}, "0"); s("text", {x: W - R, y: Hh - 5, "text-anchor": "end", class: "si-axis"}, r2(n.length) + " mm");
    s("line", {x1: L, x2: L, y1: T, y2: Hh - B, class: "si-axis-line"}); s("line", {x1: L, x2: W - R, y1: Hh - B, y2: Hh - B, class: "si-axis-line"});
    for (const p of prof) s("line", {x1: X(p.d0), x2: X(p.d1), y1: Y(p.z), y2: Y(p.z), class: "si-step si-" + p.status}).append(Object.assign(doc.createElementNS(NS, "title"), {textContent: p.layer + " · " + p.z + " Ω · " + r2(p.d0) + "–" + r2(p.d1) + " mm"}));
    return svg;
  }
  function open(host) {
    H = host || H;
    const doc = H.doc();
    if (doc?.kind !== "pcb") {
      const board = H.project().documents.find(d => d.kind === "pcb");
      if (!board) { H.info("Open a board layout for the signal integrity analysis."); return null; }
      H.selectDocument(board.id);
    }
    return globalThis.WaffleShell.openTool({
      id: "si",
      title: "Signal Integrity",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 840, h: 620},
      minSize: {w: 340, h: 320},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog si-dialog",
      build(sctx) {
        isOpen = true;
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        const el = (tag, text, cls, attrs) => {
          const n = WaffleNavCommon.elementIn(tDoc(), tag, text, cls);
          for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
          return n;
        };
        const button = (text, act, cls, title) => globalThis.WaffleUI.nativeButton(text, act, cls, title, {doc: tDoc()});
        const prefs = {...loadPrefs()};
        const U = globalThis.Waffle?.units, unit = U ? U.normal(H.project()?.units) : "mm";
        const fmt = mm => mm == null ? "—" : U ? U.format(mm, unit, unit === "mil" ? 1 : 3) : r4(mm) + " mm";

        const statusBadge = el("span", "Analysing…", "ui-badge");
        const summary = el("span", null, "si-summary", {role: "status", "aria-live": "polite"});
        sctx.setBadge(statusBadge);

        // Top strip: SI physics (3 aligned .ui-prop-row > .ui-field-measure) + Layer Stack targets + Overlays chips.
        const inputs = {};
        const makeField = (k, label, u, dv) => {
          const inp = el("input", null, "ui-field", {type: "number", step: "any", min: "0", "aria-label": label + " (" + u + ")"});
          inp.dataset.numericUnit = u; inp.value = String(prefs[k] ?? dv); inputs[k] = inp;
          inp.onchange = () => { prefs[k] = inp.value === "" ? null : +inp.value; savePrefs(prefs); refreshTargetBadges(); run(); };
          const wrap = el("span", null, "ui-field-measure"); wrap.append(inp, el("span", u, "ui-field-unit"));
          const r = el("label", null, "ui-prop-row"); r.append(el("span", label), wrap);
          return r;
        };
        const physics = el("div", null, "si-physics");
        physics.append(
          makeField("rise", "Rise time", "ns", .5),
          makeField("returnRadius", "Return via max", "mm", 1),
          makeField("maxCrosstalk", "Crosstalk limit", "%", 5)
        );

        const targetsBar = el("div", null, "si-targets-bar");
        const targetsInfo = el("div", null, "si-targets-info");
        const targetsActions = el("div", null, "si-targets-actions");
        const fallbackRow = el("div", null, "si-fallback"); fallbackRow.hidden = true;
        fallbackRow.append(
          makeField("target", "Z target", "Ω", 50),
          makeField("diffTarget", "Zdiff target", "Ω", 100),
          makeField("tolerance", "Tolerance", "%", 10)
        );
        const fallbackBtn = button("Fallback defaults…", () => {
          const openRow = fallbackRow.hidden;
          fallbackRow.hidden = !openRow;
          fallbackBtn.setAttribute("aria-expanded", String(openRow));
        }, "ui-button", "Default impedance targets for nets without a Layer Stack profile");
        fallbackBtn.dataset.variant = "quiet"; fallbackBtn.dataset.size = "sm"; fallbackBtn.setAttribute("aria-expanded", "false");
        const editStackBtn = button("Edit in Layer Stack…", () => { H.act?.("stackup"); }, "ui-button", "Configure impedance profiles in Layer Stack Manager");
        editStackBtn.dataset.variant = "quiet"; editStackBtn.dataset.size = "sm";
        targetsActions.append(fallbackBtn, editStackBtn);
        targetsBar.append(targetsInfo, targetsActions);

        function refreshTargetBadges() {
          targetsInfo.replaceChildren(el("span", "Impedance targets", "si-bar-label"));
          let profs = [];
          try { profs = globalThis.WaffleStackup?.impedanceProfiles?.(H.doc(), H.defs()) || []; } catch { profs = []; }
          if (profs.length) {
            for (const p of profs.slice(0, 6)) {
              const b = el("span", (p.name || (p.target + " Ω")) + (p.target ? " · " + p.target + " Ω" : ""), "ui-badge");
              b.dataset.tone = "accent";
              targetsInfo.append(b);
            }
            if (profs.length > 6) targetsInfo.append(el("span", "+" + (profs.length - 6) + " more", "ui-badge"));
          } else {
            const z = inputs.target.value || "50", zd = inputs.diffTarget.value || "100", tol = inputs.tolerance.value || "10";
            targetsInfo.append(el("span", "No Layer Stack profiles — using fallback", "si-targets-muted"), el("span", z + " / " + zd + " Ω ±" + tol + " %", "ui-badge"));
          }
        }
        refreshTargetBadges();

        const overlaysBar = el("div", null, "si-overlays-bar");
        overlaysBar.append(el("span", "Overlays", "si-bar-label"));
        const chips = el("div", null, "ui-chips", {role: "group", "aria-label": "Canvas overlays"});
        for (const [k, label] of [["impedance", "Impedance"], ["reference", "Reference"], ["return", "Return vias"], ["crosstalk", "Crosstalk"], ["diff", "Diff pairs"]]) {
          const b = el("button", label, "ui-chip", {type: "button", "aria-pressed": String(modes.has(k))});
          b.onclick = () => {
            if (modes.has(k)) modes.delete(k); else modes.add(k);
            b.setAttribute("aria-pressed", String(modes.has(k)));
            H.invalidate();
          };
          chips.append(b);
        }
        overlaysBar.append(chips);
        const topStrip = el("div", null, "si-top");
        topStrip.append(physics, targetsBar, fallbackRow, overlaysBar);

        // Tab strip with live counts + keyboard roving tabindex.
        const tabs = el("div", null, "si-tabs ui-tabs", {"data-strip": "", role: "tablist", "aria-label": "Analysis results"});
        const TABS = [["nets", "Nets"], ["reference", "Reference"], ["return", "Return path"], ["crosstalk", "Crosstalk"], ["pairs", "Diff pairs"]];
        let tab = "nets";
        const tabButtons = {}, tabCounts = {};
        for (const [k, label] of TABS) {
          const b = el("button", null, "si-tab ui-tab", {type: "button", role: "tab", id: "si-tab-" + k});
          const cnt = el("span", "0", "ui-count");
          b.append(el("span", label), cnt);
          b.onclick = () => { tab = k; paint(); };
          tabButtons[k] = b; tabCounts[k] = cnt; tabs.append(b);
        }
        tabs.addEventListener("keydown", e => {
          const keys = TABS.map(x => x[0]), idx = keys.indexOf(tab);
          let next = -1;
          if (e.key === "ArrowRight") next = (idx + 1) % keys.length;
          else if (e.key === "ArrowLeft") next = (idx - 1 + keys.length) % keys.length;
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = keys.length - 1;
          if (next >= 0) { e.preventDefault(); tab = keys[next]; paint(); tabButtons[tab].focus(); }
        });

        // 2-pane Master-Detail workspace.
        const mainPane = el("div", null, "si-main", {role: "tabpanel", id: "si-tab-panel"});
        const detailPane = el("aside", null, "si-detail", {"aria-label": "Selected net impedance profile"});
        const workspace = el("div", null, "si-workspace");
        workspace.append(mainPane, detailPane);

        // Footer: Send to Messages + Analyse selected net + summary on left; Analyse board on right.
        const footStart = el("div", null, "ui-split-foot-start");
        const footEnd = el("div", null, "ui-split-foot-end work-actions");
        const toMessages = button("Send to Messages", () => {
          const M = globalThis.WaffleMessages;
          if (!M || !last) { H.info("Messages are not available."); return; }
          M.set("SI", last.violations.map(v => ({class: v.severity, source: "SI", text: v.title + ": " + v.detail, document: H.project().documents.find(x => x.id === last.document_id)?.name || "", objectId: v.id, point: v.at})));
          M.show?.(H.messageContext?.());
        }, "ui-button", "List the SI findings in the Messages panel");
        toMessages.dataset.variant = "secondary";
        const analyseSelBtn = button("Analyse selected net", () => { const n = selectedNet(); if (n) quick(n); else H.info("Select a track or highlight a net first."); }, "ui-button");
        analyseSelBtn.dataset.variant = "secondary";
        const analyseBtn = button("Analyse board", () => run(), "ui-button is-primary");
        analyseBtn.dataset.variant = "primary";
        footStart.append(toMessages, analyseSelBtn, summary);
        footEnd.append(analyseBtn);
        globalThis.WaffleUI?.orderActions?.(footEnd);

        let sliceTimer = null;
        const offDoc = H?.on?.("document", () => {
          if (!isOpen) return;
          refreshTargetBadges();
          paint();
        });
        function opts() { const o = {project: H.project(), revision: H.revision()}; for (const k of Object.keys(inputs)) { const v = inputs[k].value; o[k] = v === "" ? null : +v; } return o; }
        function selectedNet() {
          const ids = new Set(H.selection()), it = H.doc().items.find(i => ids.has(i.id) && i.net);
          return it?.net || H.highlight?.() || null;
        }
        const rankStatus = s => ({fail: 0, warn: 1, ok: 2}[s] ?? 2);
        function sortedNets(R) {
          return R.nets.slice().sort((a, b) => (rankStatus(a.status) - rankStatus(b.status)) || (a.net < b.net ? -1 : 1));
        }
        function syncHeader(R, ms) {
          const c = R.violations.length;
          statusBadge.textContent = c ? c + " finding" + (c === 1 ? "" : "s") : "No findings";
          statusBadge.dataset.tone = c ? (R.violations.some(v => v.severity === "Error") ? "danger" : "warning") : "success";
          summary.textContent = R.stats.nets + " net" + (R.stats.nets === 1 ? "" : "s") + " · " + R.stats.segments + " segments · " + r2(ms) + " ms" + (R.notes.length ? " · " + R.notes.join(" ") : "");
        }
        function quick(net) {
          try {
            const ctx = context(H.doc(), H.defs(), opts()), n = analyzeNet(ctx, net);
            if (!last || last.document_id !== H.doc().id) last = summarize(ctx, [n], n.ms);
            else { last.nets = last.nets.filter(x => x.net !== net).concat(n); last = summarize(ctx, last.nets, last.stats.ms); }
            focusNet = net;
            refreshTargetBadges();
            syncHeader(last, n.ms);
            paint(); H.invalidate();
          } catch (e) { summary.textContent = e.message; statusBadge.textContent = "Error"; statusBadge.dataset.tone = "danger"; }
        }
        function run() {
          if (sliceTimer) { clearTimeout(sliceTimer); sliceTimer = null; }
          const my = ++job, t0 = now();
          let it;
          try { it = steps(H.doc(), H.defs(), opts()); } catch (e) { summary.textContent = e.message; return; }
          summary.textContent = "Analysing…"; statusBadge.textContent = "Running"; delete statusBadge.dataset.tone;
          const slice = () => {
            sliceTimer = null;
            if (!isOpen || my !== job) return;
            const t = now();
            let r = it.next();
            while (!r.done && now() - t < 12) r = it.next();
            if (!r.done) { summary.textContent = "Analysing… " + r.value.done + " / " + r.value.total + " nets"; sliceTimer = setTimeout(slice, 0); return; }
            last = r.value;
            const ordered = sortedNets(last);
            if (!focusNet || !last.nets.some(x => x.net === focusNet)) focusNet = ordered[0]?.net || null;
            refreshTargetBadges();
            syncHeader(last, now() - t0);
            paint(); H.invalidate();
          };
          sliceTimer = setTimeout(slice, 0);
        }
        function locate(id, at, net) {
          if (net) { focusNet = net; H.setHighlight?.(net); }
          if (id) { try { H.select([id], id); } catch { /* gone */ } }
          if (at) H.centerOn?.(at);
          H.invalidate();
        }
        const statusPill = s => {
          const b = el("span", ({ok: "OK", warn: "Check", fail: "Fail"})[s] || s, "ui-badge");
          b.dataset.tone = s === "fail" ? "danger" : s === "warn" ? "warning" : "success";
          const td = el("td"); td.append(b); return td;
        };
        function table(cols, rows, onRow, emptyMsg) {
          if (!rows.length) {
            const ew = el("div", null, "si-empty-wrap"), eb = el("div", null, "ui-empty", {"data-centred": ""});
            eb.append(el("p", emptyMsg || "Nothing to report", "ui-empty-title"), el("p", "No findings in this category for the current board."));
            ew.append(eb); return ew;
          }
          const labels = cols.map(c => Array.isArray(c) ? c[0] : c);
          const wrap = WaffleUIKit.analysisTable(labels, rows.slice(0, 2000), row => {
            const tr = el("tr", null, "si-row si-" + (row.status || "ok"), row.selected ? {"aria-selected": "true"} : null); tr.tabIndex = 0;
            for (const v of row.cells) tr.append(v?.nodeType === 1 ? v : el("td", v == null ? "—" : String(v)));
            tr.onclick = () => onRow(row);
            tr.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onRow(row); } };
            return tr;
          }, {wrapClass: "si-table-wrap", tableClass: "ui-table si-table", doc: tDoc()});
          wrap.querySelector("table")?.setAttribute("data-flush", "");
          wrap.querySelectorAll("thead th").forEach((th, i) => { if (Array.isArray(cols[i]) && cols[i][1] === "num") th.classList.add("is-number"); });
          return wrap;
        }
        const pct = v => v == null ? "—" : (v > 0 ? "+" : "") + v + " %";
        const numTd = v => el("td", v == null ? "—" : String(v), "si-num is-number");
        function worstFindingFor(n, R) {
          const v = R.violations.find(x => x.net === n.net);
          if (v) return v;
          const firstSeg = n.results.keys().next().value;
          return firstSeg ? {id: firstSeg.id, at: lerp(firstSeg.a, firstSeg.b, .5), title: null, detail: null} : null;
        }
        function paintDetail(R) {
          detailPane.replaceChildren();
          const n = (focusNet && R?.nets.find(x => x.net === focusNet)) || sortedNets(R || {nets: []})[0];
          if (!n) {
            const eb = el("div", null, "ui-empty", {"data-centred": ""});
            eb.append(el("p", "No net selected", "ui-empty-title"), el("p", "Select a net row to inspect its impedance profile along the routed trace."));
            detailPane.append(eb); return;
          }
          const dHead = el("div", null, "si-detail-head"), dName = el("div", null, "si-detail-name");
          dName.append(el("h3", n.net));
          if (n.pair) { const pb = el("span", n.pair.name + " " + n.pair.role, "ui-badge"); pb.dataset.tone = "accent"; dName.append(pb); }
          const sb = el("span", ({ok: "OK", warn: "Check", fail: "Fail"})[n.status] || n.status, "ui-badge");
          sb.dataset.tone = n.status === "fail" ? "danger" : n.status === "warn" ? "warning" : "success";
          dHead.append(dName, sb);

          const plotWrap = el("div", null, "si-plot-wrap");
          plotWrap.append(el("span", "Impedance Profile" + (n.pair ? " (Zdiff)" : ""), "si-plot-label"), plot(n, tDoc()));

          const metrics = el("div", null, "si-metrics");
          const mRow = (label, value, tone) => {
            const r = el("div", null, "ui-prop-row"), v = el("span", value, "si-metric-val");
            if (tone) v.dataset.tone = tone;
            r.append(el("span", label), v); return r;
          };
          metrics.append(
            mRow("Impedance", n.zMin != null ? n.zMin + "–" + n.zMax + " Ω" : "No model"),
            mRow("Target", n.target ? n.target + " Ω ±" + n.tolerance + " %" + (n.profileName ? " (" + n.profileName + ")" : n.source === "default" ? " (fallback)" : "") : "None"),
            mRow("Worst Δ", pct(n.worstDev), n.worstDev != null ? (n.status === "fail" ? "fail" : n.status === "warn" ? "warn" : "ok") : null),
            mRow("Length", fmt(n.length) + (n.outside > 0 ? " · " + fmt(n.outside) + " outside" : "")),
            mRow("Findings", "Ref " + n.events.length + " · Ret " + n.counts.ret + " · Xtalk " + n.counts.xt)
          );
          if (n.supply) metrics.append(mRow("Supply", n.supply.voltage + " V (" + n.supply.rule + ")"));

          detailPane.append(dHead, plotWrap, metrics);

          const wf = worstFindingFor(n, R);
          if (wf?.detail) {
            const tone = wf.severity === "Error" ? "danger" : "warning";
            const note = el("div", null, "ui-notice si-finding-note");
            note.dataset.tone = tone;
            const dot = el("span", null, "ui-dot", {"aria-hidden": "true"}); dot.dataset.tone = tone;
            const bodyTxt = el("div", null, "ui-notice-text");
            bodyTxt.append(el("p", (wf.title ? wf.title + ": " : "") + wf.detail));
            note.append(dot, bodyTxt);
            detailPane.append(note);
          }
          if (wf) {
            const zBtn = button(wf.detail ? "Zoom to worst finding" : "Zoom to net on board", () => locate(wf.id, wf.at, n.net), "ui-button si-zoom-btn");
            zBtn.dataset.variant = "secondary";
            detailPane.append(zBtn);
          }
        }
        function paint() {
          for (const [k, b] of Object.entries(tabButtons)) {
            const selected = k === tab;
            b.setAttribute("aria-selected", String(selected)); b.tabIndex = selected ? 0 : -1;
            if (selected) b.setAttribute("aria-controls", mainPane.id); else b.removeAttribute("aria-controls");
          }
          mainPane.setAttribute("aria-labelledby", tabButtons[tab].id);
          mainPane.replaceChildren();
          toMessages.disabled = !last;
          if (!last) {
            const ew = el("div", null, "si-empty-wrap"), eb = el("div", null, "ui-empty", {"data-centred": ""});
            eb.append(el("p", "Ready to analyse", "ui-empty-title"), el("p", "Run board analysis or select a track to inspect its net."));
            ew.append(eb); mainPane.append(ew); paintDetail(null); return;
          }
          const R = last;
          const failNets = R.nets.filter(n => n.status === "fail").length;
          const retIssues = R.returns.filter(x => x.status !== "ok").length;
          const xtIssues = R.crosstalk.filter(x => x.status !== "ok").length;
          const pairFails = R.pairs.filter(p => p.status === "fail").length;
          const setCount = (k, val, tone) => { tabCounts[k].textContent = String(val); if (tone) tabCounts[k].dataset.tone = tone; else delete tabCounts[k].dataset.tone; };
          setCount("nets", R.nets.length, failNets ? "danger" : "");
          setCount("reference", R.events.length, R.events.length ? "danger" : "");
          setCount("return", retIssues || R.returns.length, retIssues ? "danger" : "");
          setCount("crosstalk", xtIssues || R.crosstalk.length, xtIssues ? "warning" : "");
          setCount("pairs", R.pairs.length, pairFails ? "danger" : "");

          if (tab === "nets") mainPane.append(table(["Net", ["Length", "num"], ["Z min–max (Ω)", "num"], ["Target", "num"], ["Worst Δ", "num"], ["Ref", "num"], ["Ret", "num"], "Status"],
            sortedNets(R).map(n => ({status: n.status, selected: n.net === focusNet, n,
              cells: [n.net + (n.pair ? " (" + n.pair.role + ")" : ""), numTd(fmt(n.length)), numTd(n.zMin != null ? n.zMin + "–" + n.zMax : "—"),
                numTd(n.target ? n.target + " ±" + n.tolerance + " %" + (n.source === "default" ? " *" : "") : "—"),
                numTd(pct(n.worstDev)), numTd(n.events.length), numTd(n.counts.ret), statusPill(n.status)]})),
            r => { locate(r.n.results.keys().next().value?.id, null, r.n.net); paint(); }, "No signal nets routed"));
          if (tab === "reference") mainPane.append(table(["Net", "Kind", "Layer", "Reference", ["Length", "num"], "Detail"], R.events.map(e => ({status: e.kind === "partial" ? "warn" : "fail", selected: e.net === focusNet, e,
            cells: [e.net, e.kind, e.layer, e.ref || "—", numTd(e.length != null ? fmt(e.length) : "—"), el("td", e.detail, "si-detail-col")]})),
            r => { locate(r.e.id, r.e.at, r.e.net); paint(); }, "No reference plane discontinuities"));
          if (tab === "return") mainPane.append(table(["Net", "Layers", "Kind", ["Distance", "num"], "By", "Status"], R.returns.map(x => ({status: x.status, selected: x.net === focusNet, x,
            cells: [x.net, x.from + " → " + x.to, x.kind, numTd(x.distance != null ? fmt(x.distance) : "—"), x.by || "—", statusPill(x.status)]})),
            r => { locate(r.x.via, r.x.at, r.x.net); paint(); }, "No return path issues"));
          if (tab === "crosstalk") mainPane.append(table(["Victim", "Aggressor", "Relation", ["Coupled", "num"], ["Min gap", "num"], ["NEXT (est.)", "num"], ["FEXT (est.)", "num"], "Status"], R.crosstalk.map(x => ({status: x.status, selected: x.victim === focusNet, x,
            cells: [x.victim, x.aggressor, x.relation, numTd(fmt(x.length)), numTd(fmt(x.minGap)), numTd(x.nextPct + " %"), numTd(x.fextPct + " %"), statusPill(x.status)]})),
            r => { locate(null, r.x.stretches[0]?.a, r.x.victim); paint(); }, "No coupled crosstalk runs"));
          if (tab === "pairs") mainPane.append(table(["Pair", ["Length +", "num"], ["Length −", "num"], ["Skew", "num"], ["Delay skew", "num"], ["Uncoupled", "num"], "Status"], R.pairs.map(p => ({status: p.status, selected: p.positive === focusNet || p.negative === focusNet, p,
            cells: [p.name, numTd(fmt(p.lengthP)), numTd(fmt(p.lengthN)), numTd(fmt(p.skew)), numTd(p.delaySkew + " ps"), numTd(fmt(p.uncoupled)), statusPill(p.status)]})),
            r => { locate(null, r.p.runs[0]?.a, r.p.positive); paint(); }, "No differential pairs defined"));
          if (tab === "crosstalk") mainPane.append(el("p", "Crosstalk estimate: Kb = (Cm/C + Lm/L)/4, NEXT = Kb·min(1, 2Lc/(v·Tr)), FEXT = Lc/(2v·Tr)·|Cm/C − Lm/L|. Broadside ±50 %.", "si-hint"));
          if (tab === "nets") mainPane.append(el("p", "* Fallback target (no Layer Stack impedance profile assigned to this net's rule).", "si-hint"));
          paintDetail(R);
        }

        siControls = {
          reuse() {
            if (!isOpen) return;
            refreshTargetBadges();
            // Opening the tool again analyses again, as a fresh open does: the board may have changed.
            const sel = selectedNet();
            if (sel) quick(sel); else run();
          },
          repaint() {
            if (!isOpen) return;
            (tWin().requestAnimationFrame || globalThis.requestAnimationFrame)(() => {
              if (isOpen) paintDetail(last);
            });
          },
          cleanup() {
            isOpen = false;
            job++;
            if (sliceTimer) { clearTimeout(sliceTimer); sliceTimer = null; }
            offDoc?.();
            siControls = null;
            H?.invalidate?.();
          },
        };

        paint();
        const sel = selectedNet();
        if (sel) quick(sel); else run();
        const content = tDoc().createDocumentFragment();
        content.append(topStrip, tabs, workspace);
        const footer = tDoc().createDocumentFragment();
        footer.append(footStart, footEnd);
        return {content, footer};
      },
      onReuse() { siControls?.reuse(); },
      onHostChange() { siControls?.repaint(); },
      onClose() { siControls?.cleanup(); },
    });
  }
  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("si-analysis", () => open(host));
    host.addRenderer(d => {
      if (d.kind !== "pcb" || !last || last.document_id !== d.id || !isOpen || !modes.size) return null;
      return {overlay: (g, info) => draw(g, last, modes, {scale: info.scale, focus: focusNet})};
    });
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);

  function ibisBinding(def) {
    if (globalThis.WaffleLibraryStore?.readIbisModel) return globalThis.WaffleLibraryStore.readIbisModel(def);
    if (!def || typeof def !== "object") return null;
    if (def.ibisModel && typeof def.ibisModel === "object") return def.ibisModel;
    const si = (def.models || []).find(m => m && /^si$/i.test(m.type || ""));
    if (!si) return null;
    const p = si.parameters && typeof si.parameters === "object" ? si.parameters : {};
    return {file: p.file || si.dataFiles?.[0]?.entity || "", component: p.component || "", model: p.model || si.name || "", text: p.text || si.text || "", pinMap: si.pinMap || {}};
  }

  return Object.freeze({DEFAULTS, COLORS, COPPER, POWER, nominalRefs, solvePiece, regionPieces, segmentSpans, classifyReturn, refChain, hdiChains, context, contextSteps, analyzeNet, netSteps, analyze, steps, summarize, violations, walk, kb, broadside, crosstalk, copperIndex, planeNet, draw, headless, open, install, ibisBinding,
    state: () => ({result: last, open: isOpen, modes: [...modes], focus: focusNet})});
})();
