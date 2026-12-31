"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleNetIntent && typeof require === "function") require("../insights/net-intent.js");
if (!globalThis.WaffleVariants && typeof require === "function") require("../editor-tools/variants.js");
// SI-lite in-design analysis (Tools › Signal integrity…), after Allegro Sigrity Aurora:
// per-segment impedance, reference-plane continuity, return-path vias, a parallel-run
// crosstalk estimate and differential-pair phase/coupling, as a table, a per-net impedance
// profile plot and canvas overlays. The core (everything above "dialog") is DOM-free.
//
// Models and stated accuracy
//  * Impedance: WaffleImpedance (closed-form quasi-TEM, field-solver checked; see impedance.js:
//    microstrip 0.2 %, symmetric stripline 0.5 %, offset stripline 2-5 %, coupled stripline
//    0.6 %, coupled microstrip about 1.2 %). Geometry per piece of track: its width, its layer,
//    the substack of the rigid-flex region it runs through (WaffleRigidFlex.piecesAlong) and
//    the reference planes actually under it. The nominal references are on each side the first
//    copper layer that carries return copper (a Plane layer, or poured, polygon or filled copper
//    of a supply or ground net), never a routing layer for being adjacent. A net with an impedance
//    profile (Width or Differential Pairs Routing rule) uses the profile's etch and coplanar gap,
//    and the references it names.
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
//    `capRadius` (default 5 mm). A capacitor that the assembly variant leaves out is none.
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
//   WaffleSI.kept(doc, defs, options) keeps the analysis of a board from pass to pass for a caller
//       told what each edit changed (see "kept analysis")
//   WaffleSI.analyze(doc, defs, options) -> board result (nets, events, returns, crosstalk,
//       pairs, violations, stats); WaffleSI.steps(...) is the same as a generator (yields per net)
//   WaffleSI.kb(geom, w, s) / WaffleSI.crosstalk({kb, kf, length, v, rise}) / broadside(...)
//   WaffleSI.headless(args, host) (MCP si_analysis); WaffleSI.open(ctx) (dialog)
// Options: target and diffTarget (none by default) with tolerance (10 %) for nets without a
//   profile: a net with neither has its impedance worked out and not judged; rise (ns, 0.5); returnRadius (1 mm); capRadius (5 mm); maxGap
//   (crosstalk search, edge gap mm; default 4 h clamped to 0.25..2 mm); maxCrosstalk (5 %);
//   antipad (1.0 mm beyond a via land); includePower (power/ground nets are skipped by default).
globalThis.WaffleSI = (() => {
  const EPS = 1e-9, C0 = 299.792458 /* mm/ns */, SIN_PAR = Math.sin(10 * Math.PI / 180);
  const COPPER = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const POWER = {test: n => !!globalThis.WaffleNetIntent?.isSupply(String(n ?? ""))};
  const DEFAULTS = Object.freeze({target: null, diffTarget: null, tolerance: 10, rise: .5, returnRadius: 1, capRadius: 5, maxGap: null, maxCrosstalk: 5, antipad: 1, minVoid: .05});
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const r4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const r2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 + 0 : v;
  // Lengths summed as whole picometres (a pair's lengths and uncoupled runs): a sum of integers is
  // the same in any order, so one taken apart and put together again by what an edit changed is
  // the sum read whole. (Exact while below 2^53 pm, some nine kilometres; a piece's rounding, half a
  // picometre, leaves the lengths shown to 0.1 µm as they were.)
  const PM = 1e9, pm = x => Math.round(x * PM);
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const lerp = (a, b, t) => t === 0 ? [a[0], a[1]] : t === 1 ? [b[0], b[1]] : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const I = () => globalThis.WaffleImpedance || fail("The impedance solver is not loaded.");
  const S = () => globalThis.WaffleStackup || fail("The layer stack is not loaded.");
  function fail(m) { throw Error(m); }
  function segDist(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return {d: Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy), t};
  }
  const inside = globalThis.WaffleGeometry.inRing;
  const ptSegDistSq = globalThis.WaffleGeometry.pointSegmentDistanceSquared;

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
  // The cell of the neighbour grids (mm).
  const GRID = 2, CAPCELL = 8;
  const due = () => now() - pace.t >= SLICE;
  const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };

  // ------------------------------------------------------------------ copper index
  // What makes the reference copper of each layer: its poured regions, and the board objects that
  // count as copper there (polygons, filled shapes) plus cutouts on Plane layers. Read once for all layers.
  const isFill = i => S().copperFill(i);
  const isCutout = i => i.kind === "polygon" && !!i.cutout && !i.shelved && Array.isArray(i.points) && i.points.length >= 3;
  const cutoutsFor = (map, key) => { const a = map.get(key), b = map.get("Multi"); return a && b ? [...a, ...b] : a || b; };
  function copperSources(doc, planeDoc) {
    const pours = new Map(), fills = new Map(), cutouts = new Map(), add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const r of WaffleCopper.regions(doc)) add(pours, r.layer, r);
    const srcDoc = planeDoc || doc;
    for (const i of srcDoc.items || []) {
      if (isFill(i)) add(fills, i.layer, i);
      else if (isCutout(i)) add(cutouts, i.layer, i);
    }
    return {pours, fills, cutouts};
  }
  // The hash h carried on over points (FNV-1a of the coordinates).
  function mixPoints(h, points) {
    for (let j = 0; j < points.length; j++) for (let c = 0; c < 2; c++) h = Math.imul(h ^ (+points[j][c] * 1e4 | 0), 16777619);
    return h;
  }
  // Whether an index built from one set of sources still describes another: the same regions (a
  // repour replaces the regions it changes) and the same assumed copper.
  function fillStamp(fills, cutouts, outline, type, planeNetName, evaluated) {
    let h = 2166136261, n = 0;
    const out = [type || "", type === "Plane" ? planeNetName || "" : ""];
    for (const i of fills || []) { out.push(i.id, i.kind, i.net || "", i.fillMode || "", i.kind === "polygon" && evaluated?.has(i.id) ? "1" : "0"); h = mixPoints(h, i.points); n += i.points.length; }
    if (type === "Plane") {
      for (const i of cutouts || []) { out.push("c:" + i.id); h = mixPoints(h, i.points); n += i.points.length; }
      if (outline) { h = mixPoints(h, outline); n += outline.length; }
    }
    return out.join("\u0001") + "\u0001" + n + "\u0001" + (h >>> 0);
  }
  const pourArcKey = r => globalThis.WafflePCBPours?.heldField?.(r, "arcs") || r.arcs;
  const pourHasArcs = r => { const c = globalThis.WafflePCBPours?.heldField?.(r, "arcs"); return c ? !!c.arcs : !!r.arcs?.length; };
  const regionStamp = pours => (pours || []).map(r => ({r, c: r.count, n: r.net, a: pourArcKey(r)}));
  const sameRegions = (stamp, pours) => { pours = pours || []; if (stamp.length !== pours.length) return false; for (let i = 0; i < pours.length; i++) { const x = stamp[i], r = pours[i]; if (x.r !== r || x.c !== r.count || x.n !== r.net || x.a !== pourArcKey(r)) return false; } return true; };
  // The area of one opening of a hatched pour, 0 for solid copper. Return current flows round openings this small, so
  // the copper index reads the hatch as covered; a pad or via clearance joins the openings beside it and stays a void.
  function hatchOpening(region, fillsById) {
    const p = region.polygon != null && !region.hatchSkipped && fillsById.get(region.polygon);
    return p && p.fillMode === "hatched" ? ((p.hatchPitch || .5) - (p.hatchWidth || .15)) ** 2 * 1.001 : 0;
  }
  const ringArea = q => {
    let a = 0;
    for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) a += q[j] * q[i + 1] - q[i] * q[j + 1];
    return Math.abs(a) / 2;
  };
  // Reference copper of one layer: regions with rings (flat Float64Arrays, even-odd). Each poured region
  // has an index of its own (ringIndexSteps), so that a refill makes again only those of the regions it
  // replaced (extra.last: the layer's last index, its parts by region); the drawn copper (fills, polygons
  // not poured, a Plane layer's outline and cutouts) has one, kept while its rings are the same (sameDrawn).
  // at(x, y): the first region in the layer's order that covers the point (the poured regions, then the drawn
  // ones), or -1 (void); cuts: where a segment crosses a copper edge. pours and fills are the layer's lists
  // from copperSources.
  function* copperIndexSteps(key, type, pours, fills, outline, notes, extra) {
    const St = S(), regs = [], Pours = globalThis.WafflePCBPours, last = extra?.last || null, parts = [], made = new Map();
    pours = pours || []; fills = fills || [];
    const evaluated = extra?.evaluated || (extra?.doc ? WaffleCopper.evaluated(extra.doc) : new Set());
    const flat = pts => { const a = new Float64Array(pts.length * 2); pts.forEach((p, i) => { a[2 * i] = +p[0]; a[2 * i + 1] = +p[1]; }); return a; };
    if (pours.length && Pours?.contours) {
      const fillsById = new Map();
      for (const i of fills) if (i.id != null && !fillsById.has(i.id)) fillsById.set(i.id, i);
      for (const r of pours) {
      // Copper of no net is never a return reference.
      if (!r.net) continue;
      // (a region's part holds while the region holds the same rings: the same object, count, net and arcs, as sameRegions)
      let part = last?.parts.get(r);
      const ak = pourArcKey(r), mesh = hatchOpening(r, fillsById), isHatched = mesh > 0;
      if (!part || part.c !== r.count || part.n !== r.net || part.a !== ak || part.hatched !== isHatched) {
        // (copper held as runs is read where it is stored, and only the grid over it is kept; the count is the one
        // the rings were read at, so a region rewritten while its grid is built in slices is indexed again)
        const c = r.count;
        let rings = null, grid = null;
        try {
          const base = mesh ? flatRings(Pours.contours(r).filter(q => ringArea(q) > mesh)) : Pours.storedRings(r) || flatRings(Pours.contours(r));
          rings = !mesh && pourHasArcs(r) ? arcRings(base, r, Pours) : base;
        } catch { /* unreadable region */ }
        if (due()) { yield; pace.t = now(); }
        // (a run shorter than its offsets say is unreadable too, and is found when its vertices are read)
        try { grid = rings && (yield* ringGridSteps(rings, null, true)); } catch (error) { if (!(error instanceof RangeError)) throw error; }
        if (!grid) continue;
        part = {c, n: r.net, a: ak, net: r.net, hatched: isHatched, index: ringQueries(grid, 1, 0)};
      }
      made.set(r, part); parts.push(part);
      }
    }
    let assumed = 0;
    for (const i of fills) {
      if (!i.net) continue;
      if (i.kind === "polygon") {
        if (evaluated.has(i.id)) continue;
        regs.push({net: i.net, points: i.points, hatched: i.fillMode === "hatched"}); assumed++;
      } else regs.push({net: i.net, points: i.points, hatched: false});
    }
    if (assumed) notes?.add("Unpoured polygons on " + key + " are assumed solid; repour for exact voids.");
    let planeCutouts = [];
    if (!parts.length && !regs.length && type === "Plane" && Array.isArray(outline) && outline.length > 2) {
      const net = extra?.planeNet ?? St.planeNet(extra?.planeDoc || extra?.doc, extra?.defs, key, extra?.layer, {getBoardNets: extra?.getBoardNets, pours});
      regs.push({net, points: outline, hatched: false});
      planeCutouts = (extra?.cutouts || []).map(c => c.points);
      notes?.add(key + " is a Plane layer without copper objects: assumed a solid " + (St.isReferenceNet(net) ? net + " " : "") + "plane.");
    }
    const nets = regs.map(g => g.net), hatchedFlags = regs.map(g => !!g.hatched), rings = [...regs.map(g => g.points), ...planeCutouts], P = parts.length;
    const drawn = last && sameDrawn(last.drawn, nets, rings) && last.drawn.hatched?.every((h, k) => h === hatchedFlags[k]) ? last.drawn
      : {nets, hatched: hatchedFlags, sizes: rings.map(p => p.length), index: yield* ringIndexSteps(regs.map(g => [flat(g.points)]), planeCutouts.map(flat))}, D = drawn.index;
    let edges = D.edges;
    for (const q of parts) edges += q.index.edges;
    // (each part's box, so that a query calls only the parts it can meet: a layer can have hundreds)
    const boxes = new Float64Array(4 * P);
    for (let i = 0; i < P; i++) boxes.set(parts[i].index.box, 4 * i);
    const at = (x, y) => {
      for (let i = 0, o = 0; i < P; i++, o += 4) if (!(x < boxes[o] || y < boxes[o + 1] || x > boxes[o + 2] || y > boxes[o + 3]) && parts[i].index.at(x, y) >= 0) return i;
      const r = D.at(x, y);
      return r < 0 ? -1 : P + r;
    };
    const cuts = (ax, ay, bx, by, out) => {
      const x0 = Math.min(ax, bx) - 1e-6, x1 = Math.max(ax, bx) + 1e-6, y0 = Math.min(ay, by), y1 = Math.max(ay, by);
      for (let i = 0, o = 0; i < P; i++, o += 4) if (!(x1 < boxes[o] || y1 < boxes[o + 1] || x0 > boxes[o + 2] || y0 > boxes[o + 3])) parts[i].index.cuts(ax, ay, bx, by, out);
      return D.cuts(ax, ay, bx, by, out);
    };
    const hasHatched = parts.some(q => q.hatched) || hatchedFlags.some(Boolean);
    return {key, regions: P + nets.length, edges, at, cuts, hasHatched, net: r => r < 0 ? null : r < P ? parts[r].net : drawn.nets[r - P], hatched: r => r < 0 ? false : r < P ? !!parts[r].hatched : !!drawn.hatched[r - P], empty: !(P + nets.length), parts: made, drawn};
  }
  // Whether a layer's drawn copper as last indexed is this one: the same nets, and rings of the same sizes
  // (cutouts after the regions) and exactly the same points.
  const sameDrawn = (was, nets, rings) => was.nets.length === nets.length && was.sizes.length === rings.length &&
    nets.every((n, i) => n === was.nets[i]) && rings.every((p, i) => p.length === was.sizes[i]) && was.index.same(rings);
  // An index over the rings of regions (regions[r]: a region's rings; its edges tagged r) and of a Plane layer's
  // cutouts (planeCutouts[i]: tagged -1 - i), the edges bucketed into rows of about 0.25 mm and columns of about 0.5 mm.
  // at(x, y): the lowest region with an odd number of edges to the right of the point, -1 in a cutout or none.
  function* ringIndexSteps(regions, planeCutouts) {
    const all = [], tags = [];
    regions.forEach((g, r) => { for (const q of g) { all.push(q); tags.push(r); } });
    planeCutouts.forEach((q, i) => { all.push(q); tags.push(-1 - i); });
    const rings = flatRings(all), R = regions.length === 1 && !planeCutouts.length ? null : new Int32Array(rings.start[rings.count]);
    if (R) for (let z = 0; z < rings.count; z++) R.fill(tags[z], rings.start[z], rings.start[z + 1]);
    return ringQueries(yield* ringGridSteps(rings, R), regions.length, planeCutouts.length);
  }
  // Wrap a rings descriptor (zero-decode storedRings or flatRings) with exact quadrant-monotone arcs
  // ONLY for rings that have entries in region.arcs; straight-only rings delegate straight to `base`
  // with zero decoding and zero extra vertex memory.
  function arcRings(base, region, Pours) {
    const byRing = new Map();
    const record = (ri, first, last, x, y) => {
      if (!Number.isInteger(ri) || !Number.isInteger(first) || !Number.isInteger(last) ||
          ri < 0 || ri >= base.count || first < 0 || last - first < 2 || !Number.isFinite(x) || !Number.isFinite(y)) return;
      let m = byRing.get(ri);
      if (!m) byRing.set(ri, m = new Map());
      m.set(first, {last, x, y});
    };
    const copper = Pours?.heldField?.(region, "arcs");
    if (copper) {
      let off = 0;
      for (const run of Pours.copperRuns(copper)) {
        if (run.arcs) for (let j = 0; j + 4 < run.arcs.length; j += 5) record(off + run.arcs[j], run.arcs[j + 1], run.arcs[j + 2], run.arcs[j + 3], run.arcs[j + 4]);
        off += run.n;
      }
    } else if (region.arcs?.length) {
      const a = region.arcs;
      for (let j = 0; j + 4 < a.length; j += 5) record(a[j], a[j + 1], a[j + 2], a[j + 3], a[j + 4]);
    }
    if (!byRing.size) return base;
    const count = base.count, override = new Array(count), start = new Int32Array(count + 1);
    const arcMap = new Map();
    let maxVerts = 0;
    for (const z of byRing.keys()) maxVerts = Math.max(maxVerts, base.start[z + 1] - base.start[z]);
    const scratch = new Float64Array(2 * maxVerts);
    let xyBuf = new Float64Array(Math.max(64, 2 * maxVerts + 32));
    const cuts = new Float64Array(8);
    for (let z = 0; z < count; z++) {
      const marks = byRing.get(z);
      if (!marks) { start[z + 1] = start[z] + (base.start[z + 1] - base.start[z]); continue; }
      const len = base.ring(z, scratch), baseEdge = start[z];
      let edgeCount = 0;
      const pushXY = (x, y) => {
        const o = 2 * edgeCount;
        if (o + 4 > xyBuf.length) { const g = new Float64Array(xyBuf.length * 2); g.set(xyBuf); xyBuf = g; }
        xyBuf[o] = x; xyBuf[o + 1] = y;
      };
      for (let i = 0; i < len;) {
        const ax = scratch[2 * i], ay = scratch[2 * i + 1], mark = marks.get(i);
        if (mark && mark.last <= len) {
          const bi = mark.last % len, bx = scratch[2 * bi], by = scratch[2 * bi + 1];
          const dx = bx - ax, dy = by - ay, width = Math.hypot(dx, dy);
          if (width > 0) {
            const mx = (ax + bx) / 2, my = (ay + by) / 2, nx = -dy / width, ny = dx / width;
            const offset = (mark.x - mx) * nx + (mark.y - my) * ny;
            const cx = mx + offset * nx, cy = my + offset * ny;
            const radius = Math.hypot(ax - cx, ay - cy);
            const param = (px, py) => Math.atan2(cy - py, px - cx) * 180 / Math.PI;
            const s0 = param(ax, ay), end = param(bx, by), mi = Math.floor((i + mark.last) / 2) % len;
            const mid = param(scratch[2 * mi], scratch[2 * mi + 1]);
            const rise = v => (v - s0 + 360) % 360, forward = rise(end), sw = rise(mid) <= forward ? forward : forward - 360;
            if (sw && Math.abs(sw) < 360 && radius > 0) {
              const s1 = s0 + sw;
              let nCuts = 0;
              cuts[nCuts++] = s0;
              if (sw > 0) for (let d = Math.floor(s0 / 90) * 90 + 90; d < s1; d += 90) cuts[nCuts++] = d;
              else for (let d = Math.ceil(s0 / 90) * 90 - 90; d > s1; d -= 90) cuts[nCuts++] = d;
              cuts[nCuts++] = s1;
              for (let j = 0; j + 1 < nCuts; j++) {
                const a0 = cuts[j], a1 = cuts[j + 1];
                let pax = ax, pay = ay;
                if (j !== 0) {
                  const cq = ((Math.round(a0 / 90) % 4) + 4) % 4;
                  pax = cq === 0 ? cx + radius : cq === 2 ? cx - radius : cx;
                  pay = cq === 1 ? cy - radius : cq === 3 ? cy + radius : cy;
                }
                const q = ((Math.floor(Math.min(a0, a1) / 90) % 4) + 4) % 4;
                const as = 4 | (q === 0 || q === 3 ? 1 : 0) | (q >= 2 ? 2 : 0);
                pushXY(pax, pay);
                arcMap.set(baseEdge + edgeCount, [cx, cy, radius, as]);
                edgeCount++;
              }
              i = mark.last;
              continue;
            }
          }
        }
        pushXY(ax, ay);
        edgeCount++;
        i++;
      }
      if (edgeCount > 0) {
        const buf = new Float64Array(2 * edgeCount + 2);
        buf.set(xyBuf.subarray(0, 2 * edgeCount)); buf[2 * edgeCount] = xyBuf[0]; buf[2 * edgeCount + 1] = xyBuf[1];
        override[z] = buf;
        start[z + 1] = start[z] + edgeCount + 1;
      } else {
        start[z + 1] = start[z] + (base.start[z + 1] - base.start[z]);
      }
    }
    if (!arcMap.size) return base;
    const near = new (count <= 65536 ? Uint16Array : Int32Array)((start[count] >> 5) + 1);
    for (let i = 0, k = 0; i < near.length; i++) { while (k + 1 < count && start[k + 1] <= i << 5) k++; near[i] = k; }
    return {count, start, arcs: arcMap,
      ring(z, out) {
        const buf = override[z];
        if (!buf) return base.ring(z, out);
        out.set(buf);
        return (buf.length >> 1) - 1;
      },
      edge(e, out) {
        let z = near[e >> 5]; while (start[z + 1] <= e) z++;
        const buf = override[z];
        if (!buf) { base.edge(base.start[z] + (e - start[z]), out); return; }
        const o = 2 * (e - start[z]);
        out[0] = buf[o]; out[1] = buf[o + 1]; out[2] = buf[o + 2]; out[3] = buf[o + 3];
      }};
  }
  // Rings given as flat lists, in the shape poured copper is read in (WafflePCBPours.storedRings), copied.
  function flatRings(rings) {
    const start = new Int32Array(rings.length + 1);
    for (let z = 0; z < rings.length; z++) start[z + 1] = start[z] + rings[z].length / 2 + 1;
    const P = new Float64Array(2 * start[rings.length]);
    for (let z = 0; z < rings.length; z++) { const q = rings[z], o = 2 * start[z]; P.set(q, o); P[o + q.length] = q[0]; P[o + q.length + 1] = q[1]; }
    return {count: rings.length, start,
      ring(z, out) { out.set(P.subarray(2 * start[z], 2 * start[z + 1])); return start[z + 1] - start[z] - 1; },
      edge(e, out) { out[0] = P[2 * e]; out[1] = P[2 * e + 1]; out[2] = P[2 * e + 2]; out[3] = P[2 * e + 3]; }};
  }
  const ones = v => { v -= v >>> 1 & 0x55555555; v = (v & 0x33333333) + (v >>> 2 & 0x33333333); return Math.imul(v + (v >>> 4) & 0x0f0f0f0f, 0x01010101) >>> 24; };
  // The place in `from` of cell c of the row whose words start at w: the row's cells with edges before c are counted.
  const place = (bits, rank, w, c) => { const i = w + (c >>> 5); return rank[i] + ones(bits[i] & (1 << (c & 31)) - 1); };
  // The grid a ring index keeps, for as long as its copper stays: no more than its queries read. Null for poured
  // copper with a coordinate out of the range WafflePCBPours.contours reads.
  //   rings  the vertices: edge(e, out) reads edge e, from vertex e to e + 1 (V vertices, n of them the start of an edge)
  //   R      each edge's tag, null where every edge has tag 0 (one region without cutouts, as a poured region is)
  //   list   the edges of each cell, cell after cell, row after row
  //   bits   which cells have edges, 32 to a word, nw words a row; rank: the place in `from` of each word's first cell
  //   base   where each row starts in list; from: where each cell with edges starts in its row, and then where the row ends
  // list and from hold two bytes a number where that is enough.
  function* ringGridSteps(rings, R, poured = false) {
    const {count, start} = rings, V = start[count], n = V - count;
    let most = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let z = 0; z < count; z++) most = Math.max(most, start[z + 1] - start[z]);
    const Q = new Float64Array(2 * most);
    for (let z = 0; z < count; z++) {
      for (let i = 0, m = 2 * rings.ring(z, Q); i < m; i += 2) {
        const x = Q[i], y = Q[i + 1];
        if (poured && !(Math.abs(x) <= 1e8 && Math.abs(y) <= 1e8)) return null;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
      }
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
    // The cells the edges pass through, edge by edge and row by row (padded, so that two segments
    // that meet always share a cell): visit(edge, row, first column, last column).
    const arcs = rings.arcs;
    function* spans(visit) {
      for (let z = 0, e = 0; z < count; z++, e++) for (let last = e + rings.ring(z, Q), i = 0; e < last; e++, i += 2) {
        const ax = Q[i], ay = Q[i + 1], bx = Q[i + 2], by = Q[i + 3], dy = by - ay;
        const arc = arcs ? arcs.get(e) : null;
        if (arc) {
          const loA = ay <= by, ymin = loA ? ay : by, ymax = loA ? by : ay, xLo = loA ? ax : bx, xHi = loA ? bx : ax;
          const [cx, cy, r, as] = arc, sx = (as & 1) ? 1 : -1;
          const xAt = y => y <= ymin ? xLo : y >= ymax ? xHi : cx + sx * Math.sqrt(Math.max(0, (r - Math.abs(y - cy)) * (r + Math.abs(y - cy))));
          for (let q = bandOf(ymin - PAD), qe = bandOf(ymax + PAD); q <= qe; q++) {
            const xa = xAt(y0 + q * H - PAD), xb = xAt(y0 + (q + 1) * H + PAD);
            visit(e, q, colOf(Math.min(xa, xb) - PAD), colOf(Math.max(xa, xb) + PAD));
          }
        } else {
          for (let q = bandOf(Math.min(ay, by) - PAD), qe = bandOf(Math.max(ay, by) + PAD); q <= qe; q++) {
            let xa = ax, xb = bx;
            if (Math.abs(dy) > 1e-12) {
              // The part of the segment between the row's lower and upper edge.
              const t0 = Math.max(0, Math.min(1, (y0 + q * H - PAD - ay) / dy)), t1 = Math.max(0, Math.min(1, (y0 + (q + 1) * H + PAD - ay) / dy));
              xa = ax + (bx - ax) * t0; xb = ax + (bx - ax) * t1;
            }
            visit(e, q, colOf(Math.min(xa, xb) - PAD), colOf(Math.max(xa, xb) + PAD));
          }
        }
        if ((e & 8191) === 8191 && due()) { yield; pace.t = now(); }
      }
    }
    const base = new Int32Array(nb + 1), nw = (nc >>> 5) + 1, bits = new Uint32Array(nb * nw), rank = new Int32Array(nb * nw);
    // (|| 0: an edge with an end that is not a number is in no cell)
    yield* spans((e, q, c0, c1) => { base[q + 1] += c1 - c0 + 1 || 0; for (let c = c0; c <= c1; c++) bits[q * nw + (c >>> 5)] |= 1 << (c & 31); });
    let widest = 0, cells = 0;
    for (let q = 0; q < nb; q++) {
      widest = Math.max(widest, base[q + 1]); base[q + 1] += base[q];
      for (let w = q * nw; w < (q + 1) * nw; w++) { rank[w] = cells; cells += ones(bits[w]); }
      cells++;
    }
    const list = new (V <= 65536 ? Uint16Array : Int32Array)(base[nb]), from = new (widest <= 65535 ? Uint16Array : Int32Array)(cells);
    // The cells' counts, then where each starts; listing its edges moves a cell's start to its end, the next one's start.
    // (An edge's cells in a row lie side by side, and each has a place of its own.)
    yield* spans((e, q, c0, c1) => { if (c0 <= c1) for (let k = place(bits, rank, q * nw, c0), ke = k + c1 - c0; k <= ke; k++) from[k]++; });
    const first = q => q < nb ? rank[q * nw] : cells;
    for (let q = 0; q < nb; q++) for (let k = first(q), ke = first(q + 1) - 1, t = 0; k < ke; k++) { const m = from[k]; from[k] = t; t += m; }
    yield* spans((e, q, c0, c1) => { if (c0 <= c1) for (let k = place(bits, rank, q * nw, c0), ke = k + c1 - c0; k <= ke; k++) list[base[q] + from[k]++] = e; });
    for (let q = 0; q < nb; q++) { const k = first(q); from.copyWithin(k + 1, k, first(q + 1) - 1); from[k] = 0; }
    return {n, V, rings, R, list, base, bits, rank, from, nw, nb, nc, H, W, cx0, x0, y0, x1, y1, PAD};
  }
  // The edges a query has met, by number (stamp[e] === tick): one table for every index, as a query ends before another starts.
  let stamp = new Uint32Array(0), tick = 0;
  function newTick(V) {
    if (stamp.length < V || tick === 0x3fffffff) { stamp = new Uint32Array(Math.max(stamp.length, Math.ceil(V * 1.25))); tick = 0; }
    return ++tick;
  }
  // The queries of a ring grid.
  const E = new Float64Array(4);
  function ringQueries({n, V, rings, R, list, base, bits, rank, from, nw, nb, nc, H, W, cx0, x0, y0, x1, y1, PAD}, regions, cutouts) {
    const arcs = rings.arcs;
    const edgeX = (arc, ax, ay, bx, by, y) => {
      if (!arc) return ax + (y - ay) * (bx - ax) / (by - ay);
      const dy = Math.abs(y - arc[1]), r = arc[2];
      return arc[0] + ((arc[3] & 1) ? 1 : -1) * Math.sqrt(Math.max(0, (r - dy) * (r + dy)));
    };
    // Whether the quadrant-monotone arc's y(xr) lies strictly above yv, derived from edgeX
    // so horizontal and vertical arc tangents stay consistent with corners(q).
    const arcAbove = (arc, ax, ay, bx, by, xr, yv) => {
      const loY = ay < by ? ay : by, hiY = ay < by ? by : ay;
      if (yv < loY) return true;
      if (yv >= hiY) return false;
      const xAt = edgeX(arc, ax, ay, bx, by, yv);
      return (ax < bx) === (ay < by) ? !(xr < xAt) : xr < xAt;
    };
    const bandOf = y => Math.min(nb - 1, Math.max(0, Math.floor((y - y0) / H))), colOf = x => Math.min(nc - 1, Math.max(0, Math.floor((x - cx0) / W)));
    // (touched, cutTouched: the first nTouched and nCut of each count; emptied by the counts, so that a query makes nothing)
    const parity = new Uint8Array(regions), touched = [], cutParity = new Uint8Array(cutouts), cutTouched = [];
    let nTouched = 0, nCut = 0;
    const toggle = r => {
      if (r >= 0) { if (!parity[r]) touched[nTouched++] = r; parity[r] ^= 1; }
      else { const ci = -r - 1; if (!cutParity[ci]) cutTouched[nCut++] = ci; cutParity[ci] ^= 1; }
    };
    // corner[q]: for each column of row q, the regions covering the point on the column's right
    // edge at the row's middle height (-1 none, r one region, -2 - i the i-th entry of sets: none where
    // there is one region, whose corners are bits). A row's corners are found on its first query, from the row's own edges.
    const corner = new Array(nb), sets = [];
    function corners(q) {
      const out = R ? new Int32Array(nc).fill(-1) : new Uint32Array(nw), y = y0 + (q + .5) * H, cross = [], tick = newTick(V);
      for (let k2 = base[q], end = base[q + 1]; k2 < end; k2++) {
        const e = list[k2];
        if (stamp[e] === tick) continue;
        stamp[e] = tick;
        rings.edge(e, E);
        const ax = E[0], ay = E[1], bx = E[2], by = E[3];
        if ((ay > y) !== (by > y)) cross.push({x: edgeX(arcs?.get(e), ax, ay, bx, by, y), r: R ? R[e] : 0});
      }
      cross.sort((a, b) => b.x - a.x);
      const cur = [];
      let code = -1, i = 0;
      for (let c = nc - 1; c >= 0; c--) {
        const xr = cx0 + (c + 1) * W;
        let moved = false;
        for (; i < cross.length && xr < cross[i].x; i++) { const at2 = cur.indexOf(cross[i].r); if (at2 >= 0) cur.splice(at2, 1); else cur.push(cross[i].r); moved = true; }
        if (moved) code = !cur.length ? -1 : cur.length === 1 && cur[0] >= 0 ? cur[0] : -2 - (sets.push(cur.slice()) - 1);
        if (R) out[c] = code; else if (!code) out[c >>> 5] |= 1 << (c & 31);
      }
      return corner[q] = out;
    }
    // Region index covering p, or -1 (void): the lowest of the regions with an odd number of
    // edges to the right of p. The edges beyond p's column are counted through the column's
    // corner: those right of the corner at its own height, changed by each edge that crosses the
    // column's right edge between that height and p's.
    function at(x, y) {
      // (a point that is not a number is on no copper)
      if (!nb || !(y >= y0 && y <= y1 && x >= x0 && x <= x1)) return -1;
      const q = bandOf(y), c = colOf(x), w = q * nw + (c >>> 5), known = corner[q] || corners(q), code = R ? known[c] : (known[c >>> 5] >>> (c & 31) & 1) - 1;
      const xr = cx0 + (c + 1) * W, ym = y0 + (q + .5) * H, lo = Math.min(ym, y), hi = Math.max(ym, y);
      if (code >= 0) toggle(code); else if (code < -1) for (const r of sets[-2 - code]) toggle(r);
      // (a cell without edges, the common case inside copper, needs no look)
      if (bits[w] >>> (c & 31) & 1) for (let f = place(bits, rank, q * nw, c), k2 = base[q] + from[f], end = base[q] + from[f + 1]; k2 < end; k2++) {
        const e = list[k2]; rings.edge(e, E);
        const ax = E[0], ay = E[1], bx = E[2], by = E[3], arc = arcs ? arcs.get(e) : null;
        const cyY = (ay > y) !== (by > y), xcY = cyY ? edgeX(arc, ax, ay, bx, by, y) : 0;
        if (cyY && x < xcY && !(xr < xcY)) toggle(R ? R[e] : 0);
        if ((ax > xr) !== (bx > xr)) {
          if (arc) {
            if (arcAbove(arc, ax, ay, bx, by, xr, y) !== arcAbove(arc, ax, ay, bx, by, xr, ym)) toggle(R ? R[e] : 0);
          } else {
            const yc = ay + (xr - ax) * (by - ay) / (bx - ax);
            if (yc > lo && !(yc > hi)) toggle(R ? R[e] : 0);
          }
        }
      }
      let best = -1, inCut = false;
      for (let j = 0; j < nTouched; j++) { const r = touched[j]; if (parity[r] && (best < 0 || r < best)) best = r; parity[r] = 0; }
      nTouched = 0;
      for (let j = 0; j < nCut; j++) { const ci = cutTouched[j]; if (cutParity[ci]) inCut = true; cutParity[ci] = 0; }
      nCut = 0;
      return inCut ? -1 : best;
    }
    // Parameters t in (0,1) where segment a-b crosses a copper edge, added to out (the walk of spans, in one loop:
    // nothing is made for a query but what it finds).
    function cuts(ax, ay, bx, by, out) {
      if (!nb) return out;
      const lo = Math.min(ay, by), hi = Math.max(ay, by);
      if (hi < y0 || lo > y1) return out;
      const dx = bx - ax, dy = by - ay, sloped = Math.abs(dy) > 1e-12, tick = newTick(V);
      for (let q = bandOf(lo - PAD), qe = bandOf(hi + PAD); q <= qe; q++) {
        let xa = ax, xb = bx;
        if (sloped) {
          const t0 = Math.max(0, Math.min(1, (y0 + q * H - PAD - ay) / dy)), t1 = Math.max(0, Math.min(1, (y0 + (q + 1) * H + PAD - ay) / dy));
          xa = ax + dx * t0; xb = ax + dx * t1;
        }
        const c0 = place(bits, rank, q * nw, colOf(Math.min(xa, xb) - PAD)), c1 = place(bits, rank, q * nw, colOf(Math.max(xa, xb) + PAD) + 1);
        // (a row's cells lie one after another in the list)
        for (let k2 = base[q] + from[c0], end = base[q] + from[c1]; k2 < end; k2++) {
          const e = list[k2];
          if (stamp[e] === tick) continue;
          stamp[e] = tick;
          rings.edge(e, E);
          const arc = arcs ? arcs.get(e) : null;
          if (arc) {
            const cx = arc[0], cy = arc[1], r = arc[2];
            const fx = ax - cx, fy = ay - cy, aa = dx * dx + dy * dy;
            if (aa < 1e-24) continue;
            const bb = fx * dx + fy * dy, cc = fx * fx + fy * fy - r * r, disc = bb * bb - aa * cc;
            if (disc < 0) continue;
            const sd = Math.sqrt(disc);
            const xmin = Math.min(E[0], E[2]) - 1e-9, xmax = Math.max(E[0], E[2]) + 1e-9;
            const ymin = Math.min(E[1], E[3]) - 1e-9, ymax = Math.max(E[1], E[3]) + 1e-9;
            for (let s = -1; s <= 1; s += 2) {
              const t = (-bb + s * sd) / aa;
              if (t > 1e-9 && t < 1 - 1e-9) {
                const px = ax + t * dx, py = ay + t * dy;
                if (px >= xmin && px <= xmax && py >= ymin && py <= ymax) out.push(t);
              }
              if (sd === 0) break;
            }
            continue;
          }
          const px = E[0], py = E[1], ex = E[2] - px, ey = E[3] - py, den = dx * ey - dy * ex;
          if (Math.abs(den) < 1e-15) continue;
          const wx = px - ax, wy = py - ay, t = (wx * ey - wy * ex) / den, u = (wx * dy - wy * dx) / den;
          if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-12 && u <= 1 + 1e-12) out.push(t);
        }
      }
      return out;
    }
    // Whether rings (point lists of the sizes indexed, regions' and then cutouts') have the points indexed.
    const same = lists => { let k = 0; for (const p of lists) { for (let i = 0; i < p.length; i++, k++) { rings.edge(k, E); if (E[0] !== +p[i][0] || E[1] !== +p[i][1]) return false; } k++; } return true; };
    return {edges: n, box: [x0, y0, x1, y1], at, cuts, same};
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
      doc, defs, planeDoc: itemDoc, layer: extra?.layer, getBoardNets: extra?.getBoardNets, cutouts: cutoutsFor(src.cutouts, key), evaluated: WaffleCopper.evaluated(doc)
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
  // What every context of one board shares while its layer stack and rules stand: the copper layers
  // and their order, the rigid-flex regions, the differential pairs, and (pure) the answers that
  // read only the stack: references, impedances, coupling (see memo).
  function boardFacts(doc, defs, options = {}) {
    const St = S(), stack = St.get(doc, defs), copperLayers = stack.layers.filter(St.isCopper);
    const keys = copperLayers.map(l => l.key), order = new Map(keys.map((k, i) => [k, i]));
    const layerOf = new Map(copperLayers.map(l => [l.key, l]));
    const typeOf = new Map(copperLayers.map(l => [l.key, l.type]));
    // z (top surface) and thickness per copper key on the main stack.
    const zOf = new Map();
    { let z = 0; for (const l of stack.layers) { if (l.key && St.isCopper(l)) zOf.set(l.key, {z, t: l.thickness}); z += l.thickness || 0; } }
    const subs = new Map(St.substacks(stack).map(s => [s.id, s]));
    let regions = null;
    try { const R = globalThis.WaffleRigidFlex?.regionsResolved?.(doc, defs); if (R?.split) regions = R; } catch { regions = null; }
    let pairs = [];
    try { pairs = globalThis.WaffleRules?.diffPairs?.(doc, {project: options.project}) || []; } catch { pairs = []; }
    const pairOf = new Map();
    for (const p of pairs) if (p.positive && p.negative) { pairOf.set(p.positive, {name: p.name, role: "P", mate: p.negative}); pairOf.set(p.negative, {name: p.name, role: "N", mate: p.positive}); }
    // A Supply Nets rule explicitly declares a voltage for SI. Never infer a board power rail from it.
    const hasSupplies = !!globalThis.WaffleRules?.stored(doc, options.project)?.list?.some(r => r.type === "supplyNets" && r.enabled);
    return {stack, keys, order, layerOf, typeOf, zOf, subs, regions, pairs, pairOf, hasSupplies, pure: options.pure ? new Map() : null};
  }
  // The segments of a track the analysis reads (none for one it does not: no net, not on a copper
  // layer of the stack, filled, a keep-out); n is the segment's place in the board's order.
  const analysed = (i, order) => i.kind === "track" && COPPER.test(i.layer || "Top") && !i.fill && !i.keepout && order.has(i.layer || "Top") && !!i.net && Array.isArray(i.points);
  // k: the segment's place among its track's; item: the track.
  function segmentsOf(i, order, n0, out) {
    const net = i.net || "", layer = i.layer || "Top", li = order.get(layer), w = +i.width || .15;
    const {points} = i;
    let n = 0;
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1], b = points[k], len = dist(a, b);
      if (len > EPS) out.push({n: n0 + out.length, id: i.id, net, layer, li, w, a, b, len, k: n++, item: i});
    }
    return out;
  }
  // The span of a via (indexes into the copper keys), as narrow as the layers it meets in its board region
  // (WaffleLayers.holeLayers; regions: those of the board, or null).
  const spanIn = (i, part, order, regions, span) => {
    const here = globalThis.WaffleLayers.holeLayers(i, part, null, regions);
    return here ? here.length ? [order.get(here[0]), order.get(here.at(-1))] : [0, -1] : span;
  };
  const viaSpan = (i, order, last, regions) => spanIn(i, null, order, regions, authoredSpan(i, order, last));
  const authoredSpan = (i, order, last) => {
    if (!i.fromLayer && !i.toLayer) return [0, last];
    const a = order.get(i.fromLayer), b = order.get(i.toLayer);
    return a == null || b == null ? [0, last] : [Math.min(a, b), Math.max(a, b)];
  };
  // The plated holes of an object: a via, a plated pad, a part's plated lands with a net.
  // A table of numbers by key, open addressing on the key's hash: get(key), the number put in under
  // it (-1 none); put(t), number t under keyOf(t), in place of one under the same key; drop(t); fit(want),
  // made again with room for want from the numbers each(visit) gives, in their order. (A place is a
  // number, -1 empty or -2 one taken out, which a search passes.)
  function idTable(keyOf, each) {
    let ids = new Int32Array(16).fill(-1), used = 0, count = 0;
    const hash = id => { const t = typeof id === "string" ? id : String(id); let h = 0x811c9dc5; for (let j = 0; j < t.length; j++) h = Math.imul(h ^ t.charCodeAt(j), 0x01000193); return h; };
    const T = {
      get: id => {
        const mask = ids.length - 1;
        for (let h = hash(id) & mask; ; h = h + 1 & mask) { const t = ids[h]; if (t === -1) return -1; if (t >= 0 && keyOf(t) === id) return t; }
      },
      put: t => {
        if ((used + 1) * 2 > ids.length) T.fit(count * 4);
        const id = keyOf(t), mask = ids.length - 1;
        let free = -1;
        for (let h = hash(id) & mask; ; h = h + 1 & mask) {
          const u = ids[h];
          if (u >= 0 && keyOf(u) === id) { ids[h] = t; return; }
          if (u === -2 && free < 0) free = h;
          if (u === -1) { if (free < 0) { free = h; used++; } ids[free] = t; count++; return; }
        }
      },
      drop: t => { const mask = ids.length - 1; for (let h = hash(keyOf(t)) & mask; ; h = h + 1 & mask) { const u = ids[h]; if (u === -1) return; if (u === t) { ids[h] = -2; count--; return; } } },
      fit: want => {
        let size = 16;
        while (size < want) size *= 2;
        ids = new Int32Array(size).fill(-1); used = 0; count = 0;
        each(T.put);
      },
      bytes: () => ids.byteLength
    };
    return T;
  }
  // Things by id (a Map's get, has, set, delete, clear, size and order), and by where they are (s.at):
  // near(boxes), in the Map's order, those whose reach (reach(s)) may meet a box, and others.
  function spots(reach) {
    const m = new Map(), seq = new Map(), cells = new Map(), C = 4;
    let next = 0, far = 0;
    const cell = (x, y) => (Math.floor(x / C) + 32768) * 65536 + Math.floor(y / C) + 32768;
    const out = id => { const s = m.get(id), k = cell(s.at[0], s.at[1]), l = cells.get(k), j = l.indexOf(id); l.splice(j, 1); if (!l.length) cells.delete(k); };
    return {
      get size() { return m.size; },
      get: id => m.get(id), has: id => m.has(id),
      set(id, s) {
        if (m.has(id)) out(id); else seq.set(id, next++);
        m.set(id, s);
        const k = cell(s.at[0], s.at[1]), l = cells.get(k);
        if (l) l.push(id); else cells.set(k, [id]);
        far = Math.max(far, reach(s));
      },
      delete(id) { if (!m.has(id)) return false; out(id); m.delete(id); seq.delete(id); return true; },
      clear() { m.clear(); seq.clear(); cells.clear(); },
      [Symbol.iterator]: () => m[Symbol.iterator](),
      near(boxes) {
        const ids = new Set();
        for (const b of boxes) {
          const x0 = Math.floor((b[0] - far) / C), x1 = Math.floor((b[2] + far) / C), y0 = Math.floor((b[1] - far) / C), y1 = Math.floor((b[3] + far) / C);
          if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4 * cells.size + 64) return m;
          for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const l = cells.get((cx + 32768) * 65536 + cy + 32768); if (l) for (const id of l) ids.add(id); }
        }
        return [...ids].sort((a, b) => seq.get(a) - seq.get(b)).map(id => [id, m.get(id)]);
      }
    };
  }
  function holesOf(i, doc, defs, last, order, regions) {
    if (i.kind === "via" && Number.isFinite(i.x)) return [{id: i.id, net: i.net || "", at: [i.x, i.y], r: (+i.diameter || .6) / 2, span: viaSpan(i, order, last, regions), via: true}];
    if (i.kind === "pad" && i.drill > 0 && i.plated !== false && Number.isFinite(i.x)) return [{id: i.id, net: i.net || "", at: [i.x, i.y], r: Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0) / 2, span: spanIn(i, null, order, regions, [0, last])}];
    if (i.kind !== "part") return null;
    // The lands of the footprint the part is placed with (one of several, by its footprintName).
    const fp = (globalThis.WafflePCBAppearance?.readDefinition?.(defs, i.def, doc, i) ?? defs?.get?.(i.def))?.footprint, A = globalThis.Waffle;
    let out = null;
    if (fp && A?.world) for (const p of fp.pads || []) if (p.drill > 0 && p.plated !== false) {
      const net = WaffleResolvedLand.padNet(p, i);
      if (net) (out ??= []).push({id: i.id, net, at: A.world([p.x, p.y], i), r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2, span: spanIn(p, i, order, regions, [0, last]), pad: p.number});
    }
    return out;
  }
  // Reads an object as a capacitor that can carry a return current: one that the assembly variant fits. null for all else.
  function capReader(project, doc, defs) {
    const fits = globalThis.WaffleVariants.fitter(project, doc, defs);
    return i => i.kind === "part" && /^C\d/i.test(i.ref || "") && i.pinNets && fits(i) ? {id: i.id, ref: i.ref, at: [i.x, i.y], nets: new Set(Object.values(i.pinNets).filter(Boolean))} : null;
  }
  // options (besides the analysis options): items, the objects to read instead of the board's (in
  // the board's order: a context of the objects around what a caller works out); fills, cutouts and
  // pours (Maps by layer), the board's drawn copper when the items are not all of it; facts
  // (boardFacts); trust, a Set of the layers whose kept copper index (options.copper) is current;
  // boardNets, the board's nets ({has}); capOf, the board's capReader.
  function* buildContext(doc, defs, options, sig) {
    const t0 = now(), St = S(), F = options.facts || boardFacts(doc, defs, options), notes = new Set();
    const {stack, keys, order, layerOf, typeOf, zOf, subs, regions, pairs, pairOf} = F;
    let q = null;
    // (with the board's definitions: the rules compiled for the board once, as every other reader has them)
    try { q = globalThis.WaffleRules?.resolver?.(doc, {project: options.project, defs}) || null; } catch { q = null; }
    // Board objects: segments per net, vias, plated holes and capacitors.
    // When options.board (K.board) is provided, its flat CSR segment grid and hole grid answer
    // neighbour queries directly and track segments are materialized lazily per net on demand.
    const board = options.board || null;
    const segs = board ? {length: board.stats().slots} : [];
    const tracksByNet = board ? new Map() : null, segCache = board ? new Map() : null;
    const byNet = board ? {
      has: n => tracksByNet.has(n),
      keys: () => tracksByNet.keys(),
      get(n) {
        let list = segCache.get(n);
        if (list !== undefined) return list;
        const ts = tracksByNet.get(n);
        if (!ts) return undefined;
        list = [];
        for (let j = 0; j < ts.length; j++) segmentsOf(ts[j], order, 0, list);
        segCache.set(n, list);
        return list;
      }
    } : new Map();
    const vias = [], holes = [], caps = [], viasByNet = new Map(), holesByNet = new Map();
    const given = !!options.fills, fills = given ? options.fills : new Map(), cutouts = given ? options.cutouts || new Map() : new Map();
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const last = keys.length - 1, planeDoc = options.boardNetsDoc || doc, capOf = options.capOf || capReader(options.project, doc, defs);
    let seen = 0;
    for (const i of options.items || doc.items || []) {
      if ((++seen & 2047) === 0 && due()) { yield; pace.t = now(); }
      if (!given && (planeDoc === doc || typeOf.get(i.layer) !== "Plane")) {
        if (isFill(i)) push(fills, i.layer, i);
        else if (isCutout(i)) push(cutouts, i.layer, i);
      }
      if (i.kind === "track") {
        if (!analysed(i, order)) continue;
        if (board) { push(tracksByNet, i.net || "", i); continue; }
        const from = segs.length;
        segmentsOf(i, order, 0, segs);
        for (let k = from; k < segs.length; k++) { segs[k].n = k; push(byNet, segs[k].net, segs[k]); }
        continue;
      }
      const hs = board ? board.holes(i) : holesOf(i, doc, defs, last, order, F.regions);
      if (hs) for (const h of hs) {
        if (h.via) { vias.push(h); push(viasByNet, h.net, h); }
        holes.push(h); push(holesByNet, h.net, h);
      }
      const c = capOf(i);
      if (c) caps.push(c);
    }
    let near, nearNet, holesNear;
    if (board) {
      near = board.near;
      nearNet = board.nearNet;
      holesNear = board.holesNear;
    } else {
      // Grids of segments, one per copper layer, for neighbour queries (crosstalk, partner search).
      // A cell's list is in board order, so a query over several layers visits what one grid of
      // all layers would, in the same order.
      // (A context of some objects, options.items, places a layer's when that layer is first asked about.)
      const CELL = GRID, grids = keys.map(() => new Map()), cellKey = (cx, cy) => cx * 73856093 ^ cy * 19349663;
      const place = (grid, s) => {
        const x0 = Math.floor((Math.min(s.a[0], s.b[0]) - s.w) / CELL), x1 = Math.floor((Math.max(s.a[0], s.b[0]) + s.w) / CELL);
        const y0 = Math.floor((Math.min(s.a[1], s.b[1]) - s.w) / CELL), y1 = Math.floor((Math.max(s.a[1], s.b[1]) + s.w) / CELL);
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const k = cellKey(cx, cy), c = grid.get(k); if (c) c.push(s); else grid.set(k, [s]); }
      };
      let unplaced = null;
      if (options.items) unplaced = keys.map(() => []);
      for (const s of segs) {
        if (unplaced) { unplaced[s.li].push(s); continue; }
        place(grids[s.li], s);
        if ((s.n & 4095) === 4095 && due()) { yield; pace.t = now(); }
      }
      const stampNear = new Uint32Array(segs.length), byOrder = (p, q) => p.n - q.n;
      let tickNear = 0;
      // Segments near a-b (within m), on the copper layers lo..hi (indexes into keys; all when left out).
      // (A caller may name nets it passes over after them; a kept board leaves them out first. A visit
      // that returns true ends the search.)
      near = function(a, b, m, visit, lo = 0, hi = keys.length - 1) {
        if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
        if (lo < 0) lo = 0;
        if (hi > keys.length - 1) hi = keys.length - 1;
        if (unplaced) for (let l = lo; l <= hi; l++) { const list = unplaced[l]; if (list) { unplaced[l] = null; for (const s of list) place(grids[l], s); } }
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
            stampNear[s.n] = tickNear;
            if (visit(s) === true) return;
          }
        }
      };
      // The segments of one net near a-b, on any layer (a pair's partner): its own grid, made when
      // first asked for.
      const netGrids = new Map();
      nearNet = function(net, a, b, m, visit) {
        let grid = netGrids.get(net);
        if (!grid) { netGrids.set(net, grid = new Map()); for (const s of byNet.get(net) || []) place(grid, s); }
        if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
        const x0 = Math.floor((Math.min(a[0], b[0]) - m) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + m) / CELL);
        const y0 = Math.floor((Math.min(a[1], b[1]) - m) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + m) / CELL);
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
          const list = grid.get(cellKey(cx, cy));
          if (list) for (let j = 0; j < list.length; j++) { const s = list[j]; if (stampNear[s.n] !== tickNear) { stampNear[s.n] = tickNear; visit(s); } }
        }
      };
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
      holesNear = function(p, r, visit) {
        holeTick++;
        const x0 = Math.floor((p[0] - r) / CELL), x1 = Math.floor((p[0] + r) / CELL), y0 = Math.floor((p[1] - r) / CELL), y1 = Math.floor((p[1] + r) / CELL);
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
          const list = holeGrid.get(cellKey(cx, cy));
          if (list) for (let j = 0; j < list.length; j++) { const hi = list[j]; if (holeStamp[hi] !== holeTick) { holeStamp[hi] = holeTick; visit(holes[hi]); } }
        }
      };
    }
    const capsNear = makeCapQuery(caps);
    // Copper indexes, one per layer, built when first asked for. layerSteps builds one in slices.
    if (!given && planeDoc !== doc) {
      for (const i of planeDoc.items || []) {
        if (typeOf.get(i.layer) !== "Plane" && !(isCutout(i) && i.layer === "Multi")) continue;
        if (isFill(i)) push(fills, i.layer, i);
        else if (isCutout(i)) push(cutouts, i.layer, i);
      }
    }
    const evaluated = WaffleCopper.evaluated(doc);
    let currency = {note: null, unverified: false};
    // (a caller that reads only the findings of nets does without: the note and the verdict are a report's)
    if (!options.skipCurrency) {
      const byId = new Map((doc.items || []).map(i => [i.id, i])), netPourPolys = new Set();
      for (const x of WaffleCopper.regions(doc)) if (x.polygon != null && x.net) netPourPolys.add(x.polygon);
      currency = WaffleCopper.currencyNote(doc, defs, {project: options.project, filter: (id, r) => r ? !!r.net : !!(byId.get(id)?.net || netPourPolys.has(id))});
      if (currency.note) notes.add(currency.note);
    }
    const copper = new Map(), kept = options.copper instanceof Map ? options.copper : null, trust = kept && options.trust instanceof Set ? options.trust : null;
    let pours = options.pours;
    if (!pours) { pours = new Map(); for (const r of WaffleCopper.regions(doc)) push(pours, r.layer, r); }
    let boardNets = options.boardNets || null;
    const getBoardNets = () => (boardNets ??= St.boardNets(planeDoc));
    function* layerSteps(key) {
      if (copper.has(key)) return copper.get(key);
      const type = typeOf.get(key), regions = pours.get(key), cuts = cutoutsFor(cutouts, key), old = kept?.get(key);
      let index, said;
      // A layer the caller knows to be unchanged since its index was made is not read again.
      if (old && trust?.has(key)) ({index, said} = old);
      else {
        const pNet = type === "Plane" ? St.planeNet(planeDoc, defs, key, layerOf.get(key), {getBoardNets, pours: regions}) : "";
        const stamp = fillStamp(fills.get(key), cuts, doc.outline, type, pNet, evaluated);
        if (old && old.stamp === stamp && sameRegions(old.regions, regions)) ({index, said} = old);
        else {
          said = new Set();
          index = yield* copperIndexSteps(key, type, regions, fills.get(key), doc.outline, said, {doc, defs, planeDoc, layer: layerOf.get(key), getBoardNets, cutouts: cuts, planeNet: pNet, evaluated, last: old?.index});
          kept?.set(key, {stamp, regions: regionStamp(regions), index, said});
        }
        trust?.add(key);
      }
      for (const note of said) notes.add(note);
      copper.set(key, index);
      return index;
    }
    // While ctx.waits is set (a caller that works in slices, see withLayers), a layer that is not
    // indexed yet is asked for by throwing, so that it can be built in slices too.
    const layer = key => {
      const index = copper.get(key);
      if (index) return index;
      // A kept layer the caller trusts is taken as it is (layerSteps would take it so).
      const old = trust?.has(key) ? kept.get(key) : null;
      if (old) { for (const note of old.said) notes.add(note); copper.set(key, old.index); return old.index; }
      if (ctx.waits) throw new MissingLayer(key);
      return drain(layerSteps(key));
    };
    const supply = net => F.hasSupplies ? memo(ctx,"supply/"+net,()=>q?.("supplyNets",{net})??null) : null;
    const ctx = {sig, project: options.project, doc, defs, supply, stack, keys, order, typeOf, zOf, subs, regions, q, pairs, pairOf, segs, byNet, vias, holes, caps, viasByNet, holesByNet, fills, cutouts, pours, facts: F,
      near, nearNet, holesNear, capsNear, layer, layerSteps, waits: false, notes, copperUnverified: currency.unverified, cache: new Map(), pure: F.pure, nets: new Map(), opts: {...DEFAULTS, ...clean(options)}, built: now() - t0, partials: options.partials || null};
    if (!segs.length) notes.add("The board has no routed tracks on nets.");
    if (sig) contexts.set(doc, ctx);
    return ctx;
  }
  function clean(o) {
    const out = {};
    for (const k of Object.keys(DEFAULTS)) if (o[k] !== undefined && o[k] !== null && o[k] !== "") out[k] = +o[k];
    return out;
  }
  // Answers worked out once per context. Those that read the layer stack and the layers that carry
  // return copper (references, impedances, coupling: keys r, z, mg, k) go to the board's pure memo
  // when it keeps one (a kept analysis, which ends when that copper moves to other layers), and
  // stand for every later context of the board; those that read the rules (targets t, supplies)
  // are the context's own.
  const ruled = k => k.charCodeAt(0) === 116 /* t */ || k.startsWith("supply/");
  const memo = (ctx, k, f) => { const m = ctx.pure && !ruled(k) ? ctx.pure : ctx.cache; if (m.has(k)) return m.get(k); const v = f(); m.set(k, v); return v; };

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
      return {target: Number.isFinite(t) && t > 0 ? t : null, tolerance: o.tolerance, profile: null, diff: !!pair, source: Number.isFinite(t) && t > 0 ? "given" : "none",
        gapMax: c?.gapMax ?? null, gap: c?.gapPreferred ?? c?.gapMin ?? null, maxUncoupled: c?.maxUncoupled ?? null};
    });
  }
  // The layers of the board whose power and ground copper is plane-like (WaffleStackup.referenceCopper).
  const returnCopper = ctx => ctx.returnCopper ??= S().referenceCopper(WaffleCopper.regions(ctx.doc), ctx.doc.items, POWER.test, ctx.doc.outline);
  // The part of the centre line a→b over power or ground copper on layer k (0 to 1).
  function underTrack(ctx, k, a, b) {
    const C = ctx.layer(k);
    if (!C || C.empty) return 0;
    const ts = [0, 1];
    C.cuts(a[0], a[1], b[0], b[1], ts);
    ts.sort((x, y) => x - y);
    let f = 0;
    for (let i = 1; i < ts.length; i++) {
      const m = lerp(a, b, (ts[i - 1] + ts[i]) / 2), net = C.net(C.at(m[0], m[1]));
      if (net != null && POWER.test(net)) f += ts[i] - ts[i - 1];
    }
    return f;
  }
  // A run of track (a net's segments on one layer, with a run it extends): its length, and its length over power
  // or ground copper on layer k.
  function run(ctx, segs, base = null) {
    const over = new Map(), len = segs.reduce((t, s) => t + dist(s.a, s.b), base?.len || 0);
    return {len, over: k => over.get(k) ?? over.set(k, segs.reduce((t, s) => t + dist(s.a, s.b) * underTrack(ctx, k, s.a, s.b), base?.over(k) || 0)).get(k)};
  }
  // A net's run on a layer, read once per context (netRun: every segment of the net where the context holds only some).
  function runOf(ctx, net, layer) {
    const runs = ctx.runs ??= new Map(), key = net + "\u0001" + layer;
    let r = runs.get(key);
    if (!r) runs.set(key, r = run(ctx, (ctx.netRun?.(net) ?? ctx.byNet.get(net) ?? []).filter(s => s.layer === layer)));
    return r;
  }
  // A reference pair and the sides of it that control the return current (nominalRefs' checks).
  function referred(layers, key, refs, geom, profile) {
    const g = refs[0] && refs[1] ? I().geometry(layers, key, refs) : null;
    const checks = g?.structure === "stripline" ? [g.h1 <= 2 * g.h2, g.h2 <= 2 * g.h1] : refs.map(Boolean);
    return geom ? {refs, checks, geom, profile} : {refs, checks, geom: null};
  }
  // Nominal references [up, down] of a layer: those the impedance profile names, else on each side the
  // first copper layer outward that carries plane-like return copper (WaffleStackup.references). For a
  // run of track (along: run()), a nearer layer whose power or ground copper lies under at least half of it
  // is its reference on that side instead, however the run is cut into segments (a local pour under a
  // controlled track; an island it only passes is not). checks: the sides whose reference controls the
  // return current, read for voids, splits and layer changes: both of a profile's, else the nearer by dielectric distance, and the farther too while it
  // lies within twice that (past it, nearly all the return current flows in the nearer).
  function nominalRefs(ctx, key, stack, profile, along = null) {
    const id = "r\u0001" + key + "\u0001" + (stack || "") + "\u0001" + (profile || ""), layers = subOf(ctx, stack).layers;
    const nom = memo(ctx, id, () => {
      const St = S();
      let p = null;
      if (profile) { try { p = St.profileValues(ctx.doc, profile, key, ctx.defs, stack || undefined); } catch { /* stack */ } }
      const geom = p && !p.error && p.geometry ? p.geom : null;
      const named = geom && St.impedanceProfiles(ctx.doc, ctx.defs).find(x => x.id === profile || x.name === profile)?.layers?.[key]?.reference;
      if (named?.every(k => k == null || layers.some(l => l.key === k))) { const refs = [p.geometry.refTop, p.geometry.refBottom]; return {refs, checks: refs.map(Boolean), geom, profile, named: true}; }
      return referred(layers, key, St.references(layers, key, returnCopper(ctx)), geom, profile);
    });
    const cu = layers.filter(S().isCopper), at = cu.findIndex(l => l.key === key);
    if (!(along?.len > 0) || nom.named || at < 0) return nom;
    const refs = nom.refs.map((ref, side) => {
      for (let j = side ? at + 1 : at - 1; j >= 0 && j < cu.length && cu[j].key !== ref; j += side ? 1 : -1) if (along.over(cu[j].key) >= along.len / 2) return cu[j].key;
      return ref;
    });
    return refs[0] === nom.refs[0] && refs[1] === nom.refs[1] ? nom : memo(ctx, id + "\u0001" + refs.join("\u0001"), () => referred(layers, key, refs, nom.geom, profile));
  }
  // Solve one piece: {z, model, delay, eeff, structure} or {z:null, model}. (The profile is part of
  // the key: two profiles' etch and coplanar gap give two answers. The width and gap are solved as
  // the key rounds them, so an answer is the same whichever piece asked first.)
  function solvePiece(ctx, key, stack, up, down, w, gap, nominal) {
    const k = ["z", key, stack || "", up || "", down || "", r4(w), gap == null ? "" : r4(gap), nominal?.geom ? "p" + nominal.profile : ""].join("\u0001");
    return memo(ctx, k, () => {
      const layers = subOf(ctx, stack).layers;
      let g = I().geometry(layers, key, [up, down]);
      if (!g || g.structure === "none") return {z: null, model: "no reference"};
      const geom = {structure: g.structure, t: g.t, er: g.er, tanD: g.tanD, h: g.h, h1: g.h1, h2: g.h2, cover: g.cover};
      const base = nominal?.geom;
      if (base && up === nominal.refs[0] && down === nominal.refs[1]) { geom.etch = base.etch || 0; if (base.g > 0) geom.g = base.g; }
      if (gap != null) geom.s = Math.max(r4(gap), .005);
      const r = I().solve({...geom, w: r4(w)});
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
  // A diff pair's piece is coupled where the edge gap to the nearest parallel partner segment on
  // the same layer, at the piece's middle, is within the limit.
  const spanTs = [], spanMates = [];
  function segmentSpans(ctx, a, b, w, up, down, diff = null) {
    const ax = a[0], ay = a[1], bx = b[0], by = b[1], L = dist(a, b);
    if (!(L > EPS)) return [];
    // Read on the centre line and on both edges (nx, ny to each side).
    const nx = -(by - ay) / L * w / 2, ny = (bx - ax) / L * w / 2;
    const ts = spanTs;
    ts.length = 2; ts[0] = 0; ts[1] = 1;
    const Cu = up ? ctx.layer(up) : null, Cd = down ? ctx.layer(down) : null;
    if (Cu && !Cu.empty) { Cu.cuts(ax, ay, bx, by, ts); Cu.cuts(ax + nx, ay + ny, bx + nx, by + ny, ts); Cu.cuts(ax - nx, ay - ny, bx - nx, by - ny, ts); }
    if (Cd && !Cd.empty) { Cd.cuts(ax, ay, bx, by, ts); Cd.cuts(ax + nx, ay + ny, bx + nx, by + ny, ts); Cd.cuts(ax - nx, ay - ny, bx - nx, by - ny, ts); }
    // Diff pairs: cut where the mate's segments start and end, so coupling is per piece. The mate's
    // segments on the layer and parallel to s are kept for the gaps (mates): any segment within the
    // limit of a point of the piece is among them.
    let mates = null, lim = 0;
    if (diff) {
      const s = diff.s, T = diff.T || {};
      lim = T.gapMax ?? (T.gap ? 2 * T.gap : .5);
      const ux = (bx - ax) / L, uy = (by - ay) / L;
      const sx = s ? (s.b[0] - s.a[0]) / s.len : ux, sy = s ? (s.b[1] - s.a[1]) / s.len : uy;
      const layer = s ? s.layer : diff.layer, li = s ? s.li : (layer ? ctx.order.get(layer) : undefined);
      // (mates: each kept mate's ends, width and reach along the piece, five values a mate; the visit keeps
      // nothing of the segment it is handed, which may be one object the search reuses)
      mates = spanMates; mates.length = 0;
      const cut = q => { const t = ((q[0] - ax) * ux + (q[1] - ay) * uy) / L; if (t > 1e-6 && t < 1 - 1e-6) ts.push(t); };
      ctx.nearNet(diff.mate, a, b, lim + w + 1, m => {
        if (layer && m.layer !== layer) return;
        cut(m.a); cut(m.b);
        const vx = (m.b[0] - m.a[0]) / m.len, vy = (m.b[1] - m.a[1]) / m.len;
        // (with where it lies along the piece, ends grown by the limit and half the widths: a point
        // of the piece outside that is farther from it than the limit)
        if (!(Math.abs(sx * vy - sy * vx) > SIN_PAR)) {
          const pa = (m.a[0] - ax) * ux + (m.a[1] - ay) * uy, pb = (m.b[0] - ax) * ux + (m.b[1] - ay) * uy, r = lim + (w + m.w) / 2 + 1e-6;
          mates.push(m.a, m.b, m.w, Math.min(pa, pb) - r, Math.max(pa, pb) + r);
        }
      }, li, true);
    }
    if (ts.length > 2) ts.sort((x, y) => x - y);
    const out = [], sides = ctx._sides ??= new Map();
    let last = null;
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-7) continue;
      const tm = (ts[k] + ts[k - 1]) / 2;
      // (the net under each of the three lines at tm, on each side; a side's state is made only where it is not
      // the piece before's: most cuts are another edge of the same copper)
      let u0 = null, u1 = null, u2 = null, d0 = null, d1 = null, d2 = null;
      if (Cu) { u0 = netUnder(Cu, ax, ay, bx, by, tm); u1 = netUnder(Cu, ax + nx, ay + ny, bx + nx, by + ny, tm); u2 = netUnder(Cu, ax - nx, ay - ny, bx - nx, by - ny, tm); }
      if (Cd) { d0 = netUnder(Cd, ax, ay, bx, by, tm); d1 = netUnder(Cd, ax + nx, ay + ny, bx + nx, by + ny, tm); d2 = netUnder(Cd, ax - nx, ay - ny, bx - nx, by - ny, tm); }
      let gap = null, coupled = null;
      if (diff) {
        const px = ax + (bx - ax) * tm, py = ay + (by - ay) * tm;
        let g = null;
        for (let j = 0, u = tm * L; j < mates.length; j += 5) { if (u < mates[j + 3] || u > mates[j + 4]) continue; const ma = mates[j], mb = mates[j + 1], d = Math.sqrt(ptSegDistSq(px, py, ma[0], ma[1], mb[0], mb[1])) - (w + mates[j + 2]) / 2; if (g == null || d < g) g = d; }
        coupled = g != null && g <= lim + EPS;
        if (coupled) gap = Math.max(g, .005);
      }
      const su = sideStatus(Cu, u0, u1, u2), sd = sideStatus(Cd, d0, d1, d2);
      if (last && last.up.status === su && last.up.net === u0 && last.down.status === sd && last.down.net === d0 &&
        last.coupled === coupled && (gap == null ? last.gap == null : last.gap != null && r4(gap) === r4(last.gap))) { last.t1 = ts[k]; continue; }
      out.push(last = {t0: ts[k - 1], t1: ts[k], up: sideState(sides, up, su, u0, u1, u2), down: sideState(sides, down, sd, d0, d1, d2), gap, coupled});
    }
    if (mates) mates.length = 0;
    return out;
  }
  // The net of copper C under the line a-b at t.
  const netUnder = (C, ax, ay, bx, by, t) => C.net(C.at(ax + (bx - ax) * t, ay + (by - ay) * t));
  // What a side's reference gives a track at one place, from the nets under its centre line (n0) and edges.
  const sideStatus = (C, n0, n1, n2) => !C ? "none" : n0 == null ? "void" : n1 == null || n2 == null ? "partial" : n1 === n0 && n2 === n0 ? "ok" : "split";
  function sideState(sides, layer, status, n0, n1, n2) {
    if (status === "split") return {layer, status, net: n0, other: n1 !== n0 ? n1 : n2};
    const key = (layer || "") + "\u0001" + status + "\u0001" + (n0 ?? "");
    let s = sides.get(key);
    if (!s) sides.set(key, s = {layer, status, net: n0});
    return s;
  }
  // The copper layers a segment's pieces read, as a range of the main stack's copper layers (lo * 256 + hi; the
  // segment's own layer, inside it, is never read): on each side up to its nominal reference (the layers a run
  // takes as its reference lie between: nominalRefs), the whole side where the side has none, and every layer
  // across a rigid-flex region. Where the reference is void under a piece, referencePieces reads on past it
  // along that piece alone: copperReach gives {r, v, box}, the range without those pieces (r), with them (v),
  // and the box of those pieces, or r alone where there is no void. Copper that changes on a layer outside the
  // range (or past r outside the box) leaves the pieces as they are.
  const copperKeys = ctx => memo(ctx, "cu", () => subOf(ctx, null).layers.filter(S().isCopper).map(l => l.key));
  // (kept with the context by layer and profile, a span for each pair of void sides: read once per segment)
  function copperSpan(ctx, key, profile, voidUp, voidDown) {
    const byKey = ctx.spans ??= new Map(), byProfile = byKey.get(key) ?? byKey.set(key, new Map()).get(key), p = profile ?? "";
    let four = byProfile.get(p);
    if (!four) byProfile.set(p, four = [-1, -1, -1, -1]);
    const v = (voidUp ? 1 : 0) + (voidDown ? 2 : 0);
    return four[v] >= 0 ? four[v] : four[v] = spanOf(ctx, key, profile, voidUp, voidDown);
  }
  function spanOf(ctx, key, profile, voidUp, voidDown) {
    const cu = copperKeys(ctx), at = cu.indexOf(key), last = cu.length - 1;
    if (at < 0) return last;
    const [up, down] = nominalRefs(ctx, key, null, profile).refs, u = up ? cu.indexOf(up) : -1, d = down ? cu.indexOf(down) : -1;
    let lo = at, hi = at;
    if (voidUp || u < 0 || u > at) { lo = 0; if (u > hi) hi = u; } else lo = u;
    if (voidDown || d < 0 || d < at) { hi = last; if (d >= 0 && d < lo) lo = d; } else if (d > hi) hi = d;
    return lo * 256 + hi;
  }
  function copperReach(ctx, s, pieces) {
    const last = copperKeys(ctx).length - 1;
    if (!pieces.length) return last;
    let lo = Infinity, hi = -1, vlo = Infinity, vhi = -1, box = null;
    for (const p of pieces) {
      if (p.stack) return last;
      const r = copperSpan(ctx, s.layer, p.profile, false, false), vu = p.up.status === "void", vd = p.down.status === "void";
      lo = Math.min(lo, r >> 8); hi = Math.max(hi, r & 255);
      if (!vu && !vd) continue;
      const v = copperSpan(ctx, s.layer, p.profile, vu, vd);
      vlo = Math.min(vlo, v >> 8); vhi = Math.max(vhi, v & 255);
      box ??= [Infinity, Infinity, -Infinity, -Infinity];
      box[0] = Math.min(box[0], p.a[0], p.b[0]); box[1] = Math.min(box[1], p.a[1], p.b[1]); box[2] = Math.max(box[2], p.a[0], p.b[0]); box[3] = Math.max(box[3], p.a[1], p.b[1]);
    }
    const r = lo * 256 + hi;
    return box ? {r, v: Math.min(lo, vlo) * 256 + Math.max(hi, vhi), box: growBox(box, 1e-6)} : r;
  }
  // The copper layers a net's run on a layer reads for its references (nominalRefs' along: in the copper list of
  // each stack the layer is in, main and substacks, those between the layer and its nominal references there, every
  // layer on a side without one): copper changed on one of them, under any track of the run, can change the
  // references of every track of the net on the layer. A set of layer keys, kept with the context.
  function runLayers(ctx, key) {
    const byKey = ctx.runLayers ??= new Map();
    let out = byKey.get(key);
    if (out) return out;
    out = new Set();
    for (const id of ctx.subs?.size ? ctx.subs.keys() : ["main"]) {
      const stack = id === "main" ? null : id, cu = subOf(ctx, stack).layers.filter(S().isCopper).map(l => l.key), at = cu.indexOf(key);
      if (at < 0) continue;
      const [up, down] = nominalRefs(ctx, key, stack, null).refs, u = up ? cu.indexOf(up) : -1, d = down ? cu.indexOf(down) : -1;
      for (let j = u >= 0 && u < at ? u + 1 : 0; j < at; j++) out.add(cu[j]);
      for (let j = at + 1, end = d > at ? d - 1 : cu.length - 1; j <= end; j++) out.add(cu[j]);
    }
    byKey.set(key, out);
    return out;
  }
  function analyzeSegment(ctx, s, endHoles) {
    const o = ctx.opts, pair = ctx.pairOf.get(s.net), pieces = [];
    const finishSpan = (ra, rb, stack, T, nom, p) => {
      const a = lerp(ra, rb, p.t0), b = lerp(ra, rb, p.t1);
      // Antipad: a void within the clearance of a via or plated hole of this net at a segment end.
      const us = p.up.status, ds = p.down.status;
      const voidSide = us === "void" || us === "partial" || ds === "void" || ds === "partial";
      let antipad = false;
      if (voidSide) {
        if (endHoles.length > 16 && ctx.holesNear) {
          ctx.holesNear(a, o.antipad + EPS, h => {
            if (antipad || h.net !== s.net) return;
            const r = h.r + o.antipad;
            if (dist(a, h.at) <= r + EPS && dist(b, h.at) <= r + EPS) antipad = true;
          });
        } else {
          for (const h of endHoles) { const r = h.r + o.antipad; if (dist(a, h.at) <= r + EPS && dist(b, h.at) <= r + EPS) { antipad = true; break; } }
        }
      }
      const {gap, coupled} = p;
      const pushPiece = (start, end, refs, referenceSpan) => {
        const zr = solvePiece(ctx, s.layer, stack, refs[0], refs[1], s.w, gap, nom);
        // An uncoupled diff piece: Zdiff ≈ 2 Z0.
        let z = zr.z;
        if (pair && !coupled && z != null) z = 2 * z;
        const target = T.target, dev = z != null && target ? (z - target) / target * 100 : null;
        let status = "ok";
        if (z == null) status = "nomodel";
        else if (antipad) status = "antipad";
        else if (dev != null && Math.abs(dev) > T.tolerance + 1e-9) status = Math.abs(dev) > 2 * T.tolerance ? "fail" : "warn";
        else if (dev == null) status = "info";
        pieces.push({id: s.id, a: start, b: end, len: dist(start, end), referenceSpan, stack, up: p.up, down: p.down, refs, checks: nom.checks, z, model: zr.model, delay: zr.delay ?? null, target, tolerance: T.tolerance, source: T.source,
          profile: T.profile, dev, status, antipad, coupled, gap});
      };
      if (us !== "void" && ds !== "void") {
        pushPiece(a, b, nom.refs, undefined);
        return;
      }
      p.stack = stack;
      const spans = referencePieces(ctx, p, a, b);
      // Keep nominal continuity findings on the original span when its impedance is subdivided.
      const referenceSpan = spans.length > 1 ? {a, b, len: dist(a, b)} : undefined;
      for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        pushPiece(lerp(a, b, span.t0), lerp(a, b, span.t1), span.refs, referenceSpan);
      }
    };
    const runRegion = (ra, rb, stack) => {
      const T = targetFor(ctx, s.net, s.layer, stack), nom = nominalRefs(ctx, s.layer, stack, T.profile, runOf(ctx, s.net, s.layer)), [up, down] = nom.refs;
      const spans = segmentSpans(ctx, ra, rb, s.w, up, down, pair ? {s, T, mate: pair.mate} : null);
      for (let i = 0; i < spans.length; i++) finishSpan(ra, rb, stack, T, nom, spans[i]);
    };
    if (!ctx.regions) runRegion(s.a, s.b, null);
    else for (const rp of regionPieces(ctx, s)) runRegion(rp.a, rp.b, rp.stack);
    return pieces;
  }

  // ------------------------------------------------------------------ net walk
  // Segments of a net in walking order (depth first from an end), with running distance.
  // start: prefer the end nearest this point.
  function walk(segs, start = null) {
    // The places of the segments' ends (rounded to 1 µm), in the order they are first met, each with
    // its ends in that order; a place's key is a number where it fits (the text where it does not),
    // and its text breaks ties between ends as it always has.
    const ids = new Map(), keys = [], pos = [], adj = [], n = segs.length, ends = new Int32Array(2 * n);
    for (let i = 0; i < n; i++) for (let e = 0; e < 2; e++) {
      const p = e ? segs[i].b : segs[i].a, x = Math.round(p[0] * 1e3), y = Math.round(p[1] * 1e3);
      const key = x > -33554432 && x < 33554432 && y > -67108864 && y < 67108864 ? x * 134217728 + y : x + "," + y;
      let v = ids.get(key);
      if (v === undefined) { ids.set(key, v = keys.length); keys.push([x, y, null]); pos.push(p); adj.push([]); }
      adj[v].push(2 * i + e);
      ends[2 * i + e] = v;
    }
    const text = v => { const k = keys[v]; return k[2] ??= k[0] + "," + k[1]; };
    const far = v => start ? dist(pos[v], start) : 0;
    const by = (x, y) => (adj[x].length > 1) - (adj[y].length > 1) || far(x) - far(y) || adj[x].length - adj[y].length || (text(x) < text(y) ? -1 : 1);
    const seen = new Uint8Array(n), order = [];
    let d = 0;
    const go = v0 => {
      const stack = [v0];
      while (stack.length) {
        const list = adj[stack.pop()];
        for (let j = 0; j < list.length; j++) {
          const i = list[j] >> 1, e = list[j] & 1, s = segs[i];
          if (seen[i]) continue;
          seen[i] = 1;
          const fwd = e === 0, from = fwd ? s.a : s.b, to = fwd ? s.b : s.a;
          order.push({s, from, to, d0: d, d1: d + s.len, fwd});
          d += s.len;
          stack.push(ends[2 * i + (fwd ? 1 : 0)]);
        }
      }
    };
    // Walks start from the places in that order. Without a start the loose ends come first (among
    // them the text alone decides), so the others are put in order only when a loop is left.
    const all = () => adj.map((_, v) => v).sort(by);
    if (start) for (const v of all()) go(v);
    else {
      const loose = [];
      for (let v = 0; v < adj.length; v++) if (adj[v].length === 1) loose.push(v);
      for (const v of loose.sort(by)) go(v);
      if (order.length < n) for (const v of all()) go(v);
    }
    return order;
  }

  // walk's order from the places (no start): from the loose ends in their text's order, then, when
  // a loop is left, from every place (those with one end, then fewer ends, then by text first).
  function walkPlaces(ex, vx, vy, items, ks) {
    const n = items.length, V = vx.length, off = new Int32Array(V + 1), adj = new Int32Array(2 * n);
    for (let e = 0; e < 2 * n; e++) off[ex[e] + 1]++;
    for (let v = 0; v < V; v++) off[v + 1] += off[v];
    const fill = off.slice(0, V);
    for (let e = 0; e < 2 * n; e++) adj[fill[ex[e]]++] = e;
    const deg = v => off[v + 1] - off[v], texts = new Array(V), text = v => texts[v] ??= vx[v] + "," + vy[v];
    const by = (x, y) => (deg(x) > 1) - (deg(y) > 1) || deg(x) - deg(y) || (text(x) < text(y) ? -1 : 1);
    const seen = new Uint8Array(n), outI = new Array(n), at = new Int32Array(n), stack = [];
    let m = 0;
    const go = v0 => {
      stack.push(v0);
      while (stack.length) {
        const v = stack.pop();
        for (let j = off[v]; j < off[v + 1]; j++) {
          const i = adj[j] >> 1, e = adj[j] & 1;
          if (seen[i]) continue;
          seen[i] = 1;
          outI[m] = items[i]; at[m++] = ks[i] * 2 + (e === 0 ? 1 : 0);
          stack.push(ex[2 * i + (e === 0 ? 1 : 0)]);
        }
      }
    };
    const loose = [];
    for (let v = 0; v < V; v++) if (deg(v) === 1) loose.push(v);
    for (const v of loose.sort(by)) go(v);
    if (m < n) { const all = []; for (let v = 0; v < V; v++) all.push(v); for (const v of all.sort(by)) go(v); }
    return {items: outI, at};
  }
  // A net's walk from its tracks (segmentsOf's segments): the places their ends meet at (ex, each
  // end's place; vx, vy, each place's point rounded as walk rounds it; cnt, each track's number of
  // segments), the walk's order from them (walkPlaces), the length summed in the tracks' order and
  // the first segment's layer. Given the walk of the same tracks before (W: by id, each changed in
  // place or put in anew), the ends that stayed keep their places and only those that moved, or
  // belong to a track whose number of segments changed, find theirs again: an end joins the place
  // at its point or makes a new one, and places left without ends go. Null where a point does not
  // fit walk's number key.
  function rewalk(W, tracks) {
    let cap = 0;
    for (const t of tracks) cap += Math.max(0, t.points.length - 1);
    const items = new Array(cap), ks = new Int32Array(cap), px = new Int32Array(2 * cap), py = new Int32Array(2 * cap), cnt = new Int32Array(tracks.length);
    let n = 0, len = 0, layer = null;
    for (let ti = 0; ti < tracks.length; ti++) {
      const t = tracks[ti], pts = t.points;
      let k = 0;
      for (let j = 1; j < pts.length; j++) {
        const a = pts[j - 1], b = pts[j], l = dist(a, b);
        if (!(l > EPS)) continue;
        const ax = Math.round(a[0] * 1e3), ay = Math.round(a[1] * 1e3), bx = Math.round(b[0] * 1e3), by = Math.round(b[1] * 1e3);
        if (!(ax > -33554432 && ax < 33554432 && ay > -67108864 && ay < 67108864 && bx > -33554432 && bx < 33554432 && by > -67108864 && by < 67108864)) return null;
        len += pm(l); layer ??= t.layer || "Top"; items[n] = t; ks[n] = k++;
        px[2 * n] = ax; py[2 * n] = ay; px[2 * n + 1] = bx; py[2 * n + 1] = by;
        n++;
      }
      cnt[ti] = k;
    }
    items.length = n;
    const ex = new Int32Array(2 * n), vx = [], vy = [], deg = [], free = [];
    if (W?.ex && W.cnt.length === tracks.length) {
      for (let v = 0; v < W.vx.length; v++) { vx.push(W.vx[v]); vy.push(W.vy[v]); deg.push(0); }
      for (let e = 0; e < W.ex.length; e++) deg[W.ex[e]]++;
      for (let ti = 0, o = 0, i = 0; ti < tracks.length; o += W.cnt[ti], i += cnt[ti], ti++) {
        if (cnt[ti] !== W.cnt[ti]) {
          for (let e = 2 * o; e < 2 * (o + W.cnt[ti]); e++) deg[W.ex[e]]--;
          for (let e = 2 * i; e < 2 * (i + cnt[ti]); e++) free.push(e);
          continue;
        }
        for (let j = 0; j < 2 * cnt[ti]; j++) {
          const e = 2 * i + j, v = W.ex[2 * o + j];
          if (px[e] === vx[v] && py[e] === vy[v]) ex[e] = v;
          else { deg[v]--; free.push(e); }
        }
      }
    } else for (let e = 0; e < 2 * n; e++) free.push(e);
    if (free.length) {
      // (the places with ends, by point: looked for one by one when few ends move)
      let at = null;
      if (free.length > 8 || !W?.ex) { at = new Map(); for (let v = 0; v < vx.length; v++) if (deg[v] > 0) at.set(vx[v] * 134217728 + vy[v], v); }
      for (const e of free) {
        const x = px[e], y = py[e];
        let v = -1;
        if (at) v = at.get(x * 134217728 + y) ?? -1;
        else for (let u = 0; u < vx.length; u++) if (deg[u] > 0 && vx[u] === x && vy[u] === y) { v = u; break; }
        if (v < 0) { v = vx.length; vx.push(x); vy.push(y); deg.push(0); at?.set(x * 134217728 + y, v); }
        deg[v]++; ex[e] = v;
      }
    }
    // (places left without ends go)
    let V = vx.length;
    if (deg.some(d => d === 0)) {
      const to = new Int32Array(V);
      let m = 0;
      for (let v = 0; v < V; v++) if (deg[v] > 0) { to[v] = m; vx[m] = vx[v]; vy[m] = vy[v]; m++; }
      for (let e = 0; e < 2 * n; e++) ex[e] = to[ex[e]];
      V = vx.length = vy.length = m;
    }
    const X = Int32Array.from(vx), Y = Int32Array.from(vy);
    return {gv: 0, tracks: tracks.slice(), ...walkPlaces(ex, X, Y, items, ks), len, layer, ex, vx: X, vy: Y, cnt};
  }
  // ------------------------------------------------------------------ return path
  // Lazy spatial query over stitching capacitors (shared by buildContext and liveContext),
  // keeping out-of-range / unsafe-cell coordinates in a fallback list so none are dropped.
  function makeCapQuery(caps) {
    let grid = null, big = null;
    const fn = (p, r, visit) => {
      if (caps.length <= 16) { for (let i = 0; i < caps.length; i++) visit(caps[i], i); return; }
      if (!grid) {
        const {boxGrid, safeCell} = globalThis.WaffleGeometry;
        grid = boxGrid(CAPCELL); big = [];
        for (let i = 0; i < caps.length; i++) {
          const at = caps[i].at;
          if (at && Number.isFinite(at[0]) && Number.isFinite(at[1]) && safeCell(Math.floor(at[0] / CAPCELL)) && safeCell(Math.floor(at[1] / CAPCELL))) {
            grid.insert(i, at[0], at[1], at[0], at[1]);
          } else big.push(i);
        }
      }
      grid.query(p[0] - r, p[1] - r, p[0] + r, p[1] + r, i => visit(caps[i], i));
      for (let j = 0; j < big.length; j++) { const i = big[j]; visit(caps[i], i); }
    };
    fn._caps = caps;
    return fn;
  }
  // Spatial index over segment endpoints of one net (for touching-via and escape-stub lookups).
  function makeSegEndGrid(segs) {
    const {boxGrid, safeCell} = globalThis.WaffleGeometry;
    const grid = boxGrid(GRID), big = [];
    const safePt = pt => Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && safeCell(Math.floor(pt[0] / GRID)) && safeCell(Math.floor(pt[1] / GRID));
    let maxHalfW = 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i], hw = (s.w || 0) / 2;
      if (hw > maxHalfW) maxHalfW = hw;
      if (safePt(s.a) && safePt(s.b)) {
        grid.insert(i, s.a[0], s.a[1], s.a[0], s.a[1]);
        grid.insert(i, s.b[0], s.b[1], s.b[0], s.b[1]);
      } else big.push(i);
    }
    return (at, r, out) => {
      out.length = 0;
      const pad = r + maxHalfW;
      grid.query(at[0] - pad, at[1] - pad, at[0] + pad, at[1] + pad, i => { out.push(i); });
      for (let j = 0; j < big.length; j++) out.push(big[j]);
      if (out.length > 1) out.sort((a, b) => a - b);
      return out;
    };
  }
  // HDI via chains: blind/buried vias of one net whose spans meet on a layer, either stacked
  // (same place) or staggered (offset, joined by a track of the net on the shared layer). A chain
  // is one layer change from its top to its bottom layer, checked once (viastack.js stacks).
  const STAGGER_REACH = 2.5;
  function hdiChains(ctx, net, segs, opts = null) {
    const last = ctx.keys.length - 1, out = new Map();
    const vs = (opts?.vias || ctx.viasByNet.get(net) || []).filter(v => v.span && !(v.span[0] === 0 && v.span[1] === last));
    // (a context of the objects around some vias reads the net's count of partial vias from the board)
    if (vs.length < 2 || (opts?.vias ? vs.length : ctx.partials?.(net) ?? vs.length) > 400) return out;
    const segGrid = !opts?.tracksAt && segs && segs.length > 16 ? (opts?._segGrid || makeSegEndGrid(segs)) : null;
    const segCand = [];
    const tracksAt = opts?.tracksAt || ((v, li) => {
      const ids = new Set();
      if (segGrid) {
        segGrid(v.at, (v.r > 0 ? v.r : 0) + 1e-3, segCand);
        for (let k = 0; k < segCand.length; k++) {
          const s = segs[segCand[k]];
          if (ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) ids.add(s.id);
        }
      } else {
        for (const s of segs) if (ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) ids.add(s.id);
      }
      return ids;
    });
    const up = vs.map((_, i) => i), find = i => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; }, staggered = new Set();
    const linkPair = (i, j, li) => {
      const u = vs[i], w = vs[j];
      if (u.net !== w.net) return;
      const d = dist(u.at, w.at);
      if (d <= Math.max(u.r, w.r) + 1e-3) { up[find(i)] = find(j); return; }
      if (d > STAGGER_REACH) return;
      const a = tracksAt(u, li), b = tracksAt(w, li);
      if ([...a].some(x => b.has(x))) { up[find(i)] = find(j); staggered.add(i); staggered.add(j); }
    };
    if (vs.length > 16) {
      const {boxGrid, safeCell} = globalThis.WaffleGeometry, byStart = new Map();
      let maxR = 0;
      for (let i = 0; i < vs.length; i++) {
        const v = vs[i];
        if (v.r > maxR) maxR = v.r;
        let g = byStart.get(v.span[0]);
        if (!g) byStart.set(v.span[0], g = {grid: boxGrid(STAGGER_REACH), big: []});
        if (Number.isFinite(v.at[0]) && Number.isFinite(v.at[1]) && safeCell(Math.floor(v.at[0] / STAGGER_REACH)) && safeCell(Math.floor(v.at[1] / STAGGER_REACH))) {
          g.grid.insert(i, v.at[0], v.at[1], v.at[0], v.at[1]);
        } else g.big.push(i);
      }
      for (let i = 0; i < vs.length; i++) {
        const u = vs[i], li = u.span[1], g = byStart.get(li);
        if (!g) continue;
        const ur = u.r > 0 ? u.r : 0, reach = Math.max(STAGGER_REACH, Math.max(ur, maxR) + 1e-3);
        g.grid.query(u.at[0] - reach, u.at[1] - reach, u.at[0] + reach, u.at[1] + reach, j => { if (j !== i) linkPair(i, j, li); });
        for (let b = 0; b < g.big.length; b++) { const j = g.big[b]; if (j !== i) linkPair(i, j, li); }
      }
    } else {
      for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) {
        const u = vs[i], w = vs[j];
        const li = u.span[1] === w.span[0] ? u.span[1] : w.span[1] === u.span[0] ? u.span[0] : -1;
        if (li >= 0) linkPair(i, j, li);
      }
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
    let cap = null, capIdx = Infinity;
    const checkCap = (c, ci) => {
      for (const a of A) for (const b of B) {
        if (!isRef(a.net) || !isRef(b.net) || !c.nets.has(a.net) || !c.nets.has(b.net)) continue;
        const d = dist(c.at, at);
        if (d <= capR + EPS && (!cap || d < cap.d || (d === cap.d && ci < capIdx))) { cap = {d, id: c.id, ref: c.ref, at: c.at}; capIdx = ci; }
      }
    };
    if (ctx.capsNear && (!ctx.capsNear._caps || ctx.capsNear._caps === ctx.caps)) ctx.capsNear(at, capR + EPS, checkCap);
    else for (let ci = 0; ci < ctx.caps.length; ci++) checkCap(ctx.caps[ci], ci);
    if (cap) return {status: "ok", kind: "capacitor", d: cap.d, by: cap.ref, byAt: cap.at};
    return {status: "fail", kind: "net-change"};
  }
  // How far from a via its layer change reads its net's segments (mm): the segment that meets the via, and
  // along the track from there to the first piece clear of the antipad.
  const RETURN_REACH = 2.5;
  // What a layer change reads of a segment's pieces, in few numbers for an analysis that keeps it: ends, four
  // numbers a piece (where it starts and ends), and refs, the references it gives (null: none, or in the antipad).
  // Equal references are one list in known.
  function returnRun(pieces, known = null) {
    const ends = [], refs = [];
    for (const p of pieces) {
      ends.push(p.a[0], p.a[1], p.b[0], p.b[1]);
      // (over a void a side has no net)
      const list = p.antipad ? [] : [p.up, p.down].filter((x, j) => p.checks[j] && x.net != null).map(x => ({layer: x.layer, net: x.net}));
      const key = known && list.map(x => x.layer + "\u0001" + x.net).join("\u0002");
      refs.push(!list.length ? null : known ? known.get(key) ?? known.set(key, list).get(key) : list);
    }
    return {ends: ends.slice(), refs: refs.slice()}; // (a list just pushed to has room for more)
  }
  // results: each segment's pieces, or their returnRun.
  // only: the ids of the vias (a chain's first) whose layer changes are read (all when left out).
  function returnPaths(ctx, net, results, only = null) {
    const o = ctx.opts, out = [], segs = ctx.byNet.get(net) || [], netVias = ctx.viasByNet.get(net) || [];
    const segGrid = segs.length > 16 && netVias.length > 1 ? makeSegEndGrid(segs) : null;
    const chains = hdiChains(ctx, net, segs, segGrid ? {_segGrid: segGrid} : null), cand = [];
    for (const v of netVias) {
      const ch = chains.get(v);
      if (ch && ch.head !== v) continue; // a stacked or staggered chain is one layer change, checked at its first via
      if (only && !only.has(v.id)) continue;
      const touching = new Map();
      for (const m of ch ? ch.vias : [v]) {
        const visitSeg = s => {
          if (ch) { const li = ctx.order.get(s.layer); if (li > ch.lo && li < ch.hi) return; } // the chain's own jogs
          const da = dist(s.a, m.at), db = dist(s.b, m.at);
          if (Math.min(da, db) <= m.r + s.w / 2 + 1e-3) { const e = da <= db ? 0 : 1; if (!touching.has(s.layer)) touching.set(s.layer, {s, e, m}); }
        };
        if (segGrid) { segGrid(m.at, (m.r > 0 ? m.r : 0) + 1e-3, cand); for (let ci = 0; ci < cand.length; ci++) visitSeg(segs[cand[ci]]); }
        else for (let si = 0; si < segs.length; si++) visitSeg(segs[si]);
      }
      if (touching.size < 2) continue;
      // The references of the first piece clear of the antipad, within RETURN_REACH of the via. A segment that
      // ends inside the antipad (a short escape stub) hands over to the segment that carries on from its end.
      const refsAt = ({s, e, m = v}) => {
        const walked = new Set();
        while (s && !walked.has(s)) {
          walked.add(s);
          const held = results.get(s) || [], {ends, refs} = held.ends ? held : returnRun(held), n = refs.length;
          for (let i = 0; i < n; i++) {
            const k = e === 0 ? i : n - 1 - i, at = 4 * k + 2 * e;
            if (dist([ends[at], ends[at + 1]], m.at) > RETURN_REACH) return [];
            if (refs[k]) return refs[k];
          }
          const end = e === 0 ? s.b : s.a, from = s;
          if (dist(end, m.at) > RETURN_REACH) return [];
          // (the end that takes over lies within the reach too: the kept analysis feeds a via those segments)
          const matchNext = t => {
            if (walked.has(t) || t.layer !== from.layer) return false;
            const da = dist(t.a, end), db = dist(t.b, end);
            return Math.min(da, db) <= Math.min(t.w, from.w) / 2 + 1e-3 && dist(da <= db ? t.a : t.b, m.at) <= RETURN_REACH;
          };
          if (segGrid) {
            segGrid(end, (from.w > 0 ? from.w : 0) / 2 + 1e-3, cand);
            s = null;
            for (let ci = 0; ci < cand.length; ci++) if (matchNext(segs[cand[ci]])) { s = segs[cand[ci]]; break; }
          } else s = segs.find(matchNext);
          if (s) e = dist(s.a, end) <= dist(s.b, end) ? 0 : 1;
        }
        return [];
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
      return z.geom ? kb(z.geom, r4(w), Math.round(gap * 200) / 200) : null;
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
  // The coupled run of segment t into the victim s (the neighbour search's test of one neighbour),
  // or null. ia is s's layer index, mg its search gap, (ux, uy) its direction.
  function couple(ctx, s, t, ia, mg, ux, uy) {
    const o = ctx.opts, ib = ctx.order.get(t.layer), dz = Math.abs(ia - ib);
    if (dz > 1) return null;
    const vx = (t.b[0] - t.a[0]) / t.len, vy = (t.b[1] - t.a[1]) / t.len;
    if (Math.abs(ux * vy - uy * vx) > SIN_PAR) return null;
    // Overlap of t's projection on s, and the mean perpendicular centre distance.
    const pa = (t.a[0] - s.a[0]) * ux + (t.a[1] - s.a[1]) * uy, pb = (t.b[0] - s.a[0]) * ux + (t.b[1] - s.a[1]) * uy;
    const lo = Math.max(0, Math.min(pa, pb)), hi = Math.min(s.len, Math.max(pa, pb)), Lc = hi - lo;
    if (Lc < .05) return null;
    const da = (t.a[0] - s.a[0]) * -uy + (t.a[1] - s.a[1]) * ux, db = (t.b[0] - s.a[0]) * -uy + (t.b[1] - s.a[1]) * ux;
    const d = Math.abs((da + db) / 2), gap = d - (s.w + t.w) / 2;
    let k = null;
    if (dz === 0) { if (gap > mg || gap < -EPS) return null; k = coupling(ctx, s.layer, (s.w + t.w) / 2, Math.max(gap, .01)); }
    else { if (d - t.w / 2 - s.w / 2 > mg) return null; k = broadsideFor(ctx, s, t, d); }
    if (!k) return null;
    const v = C0 / Math.sqrt(k.eeff), x = crosstalk({kb: k.kb, kf: k.kf, length: Lc, v, rise: o.rise});
    return {aggressor: t.net, relation: dz ? "adjacent" : "same", length: Lc, gap, kb: k.kb, part: k.kb * Math.min(1, Lc / x.lsat), fext: x.fext, layer: s.layer + (dz ? "/" + t.layer : ""),
      stretch: {a: lerp(s.a, s.b, lo / s.len), b: lerp(s.a, s.b, hi / s.len), w: s.w, kb: k.kb, gap: Math.max(0, gap), layer: s.layer}};
  }
  // The cells the neighbour search of a-b within m reads, and the first of them, in the order it
  // reads them, that also holds a segment placed in cells P (buildContext near() and place()).
  // Whether a segment t of a pair's partner can change what a segment s reads of it (analyzeSegment;
  // lim at least the pair's gap limit there): t on s's layer, with an end that falls along s (where
  // s's pieces are cut), or parallel to s and within the limit of it (analyzeSegment's mates).
  const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const segSegDist = (a, b, c, d) => orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0 ? 0 : Math.min(segDist(a, c, d).d, segDist(b, c, d).d, segDist(c, a, b).d, segDist(d, a, b).d);
  function readsMate(s, t, lim) {
    if (t.layer !== s.layer) return false;
    if (!(s.len > EPS) || !(t.len > EPS)) return true;
    const ux = (s.b[0] - s.a[0]) / s.len, uy = (s.b[1] - s.a[1]) / s.len;
    for (const q of [t.a, t.b]) { const x = (q[0] - s.a[0]) * ux + (q[1] - s.a[1]) * uy; if (x > -1e-3 && x < s.len + 1e-3) return true; }
    const vx = (t.b[0] - t.a[0]) / t.len, vy = (t.b[1] - t.a[1]) / t.len;
    return Math.abs(ux * vy - uy * vx) <= SIN_PAR + 1e-9 && segSegDist(s.a, s.b, t.a, t.b) <= lim + (s.w + t.w) / 2 + 1e-3;
  }
  const searchCells = (a, b, m) => [Math.floor((Math.min(a[0], b[0]) - m) / GRID), Math.floor((Math.min(a[1], b[1]) - m) / GRID), Math.floor((Math.max(a[0], b[0]) + m) / GRID), Math.floor((Math.max(a[1], b[1]) + m) / GRID)];
  const firstCell = (Q, P) => (Math.max(Q[0], P[0]) - Q[0]) * (Q[3] - Q[1] + 1) + Math.max(Q[1], P[1]) - Q[1];
  // What the segments near s (of other nets than the victim's and its partner's) couple into it:
  // one record per coupled run, in the order the neighbour search meets them. Each names what it
  // came from (src, item, k: the track, the segment's place in it) and the cell it was met in.
  function contributions(ctx, s, net, mateNet) {
    const out = [], ia = ctx.order.get(s.layer), mg = maxGapFor(ctx, s.layer), m = mg + s.w + 1;
    const ux = (s.b[0] - s.a[0]) / s.len, uy = (s.b[1] - s.a[1]) / s.len, Q = searchCells(s.a, s.b, m);
    ctx.near(s.a, s.b, m, t => {
      if (t.net === net || t.net === mateNet) return;
      const c = couple(ctx, s, t, ia, mg, ux, uy);
      if (c) { c.src = t.id; c.item = t.item; c.k = t.k; c.cell = firstCell(Q, searchCells(t.a, t.b, t.w)); out.push(c); }
    }, ia - 1, ia + 1, net, mateNet, true);
    return out;
  }
  // A victim net's crosstalk from its segments' contributions, in the order of its segments.
  function crosstalkOf(ctx, net, list) {
    const o = ctx.opts, agg = new Map();
    for (const c of list) {
      const key = c.aggressor + "\u0001" + c.relation;
      let e = agg.get(key);
      if (!e) agg.set(key, e = {victim: net, aggressor: c.aggressor, relation: c.relation, length: 0, minGap: Infinity, kbMax: 0, sum: 0, fext: 0, stretches: [], layers: new Set()});
      e.length += c.length; e.minGap = Math.min(e.minGap, Math.max(0, c.gap)); e.kbMax = Math.max(e.kbMax, c.kb);
      e.sum += c.part; e.fext += c.fext; e.layers.add(c.layer);
      if (e.stretches.length < 200) e.stretches.push(c.stretch);
    }
    return [...agg.values()].map(e => {
      const next = Math.min(e.kbMax, e.sum);
      return {victim: e.victim, aggressor: e.aggressor, relation: e.relation, layers: [...e.layers], length: r4(e.length), minGap: r4(e.minGap), kb: e.kbMax,
        next, fext: e.fext, nextPct: r2(next * 100), fextPct: r2(e.fext * 100), status: next * 100 > o.maxCrosstalk ? "warn" : "ok", stretches: e.stretches, estimate: true};
    }).sort((a, b) => b.next - a.next);
  }
  // keep: a Map that is given each segment's contributions (those with any).
  function* crosstalkSteps(ctx, net, mateNet, keep = null) {
    const all = [];
    for (const s of ctx.byNet.get(net) || []) {
      if (due()) { yield; pace.t = now(); }
      const c = contributions(ctx, s, net, mateNet);
      if (c.length) { keep?.set(s, c); for (const x of c) all.push(x); }
    }
    return crosstalkOf(ctx, net, all);
  }

  // ------------------------------------------------------------------ diff pairs
  // o.P, o.N: the segments of the two nets (else the context's); o.lite leaves out what reads more
  // than the pieces' coupling (the delays and the phase along the route).
  function diffPairOf(ctx, name, results, o = {}) {
    const p = ctx.pairs.find(x => x.name === name);
    if (!p) return null;
    const P = o.P || ctx.byNet.get(p.positive) || [], N = o.N || ctx.byNet.get(p.negative) || [];
    const T = targetFor(ctx, p.positive, (P[0] || N[0])?.layer || "Top", null);
    const len = list => list.reduce((s, x) => s + pm(x.len), 0);
    const delayOf = list => list.reduce((sum, s) => sum + (results.get(s) || []).reduce((q, x) => q + x.len * (x.delay ?? 0), 0), 0);
    // Uncoupled runs, merged along each net's walk.
    // (lengths in pm: a run's length is its pieces' summed as such)
    const runs = [];
    let uncP = 0, uncN = 0;
    for (const [list, role] of [[P, "P"], [N, "N"]]) {
      let cur = null, cn = 0;
      for (const w of walk(list)) for (const x of w.fwd ? results.get(w.s) || [] : [...(results.get(w.s) || [])].reverse()) {
        if (x.coupled === false) {
          const a = w.fwd ? x.a : x.b, b = w.fwd ? x.b : x.a, l = pm(x.len);
          if (cur && dist(cur.b, a) < 1e-3) { cur.b = b; cur.length = (cn += l) / PM; cur.points.push(b); } else runs.push(cur = {role, a, b, length: (cn = l) / PM, points: [a, b], layer: w.s.layer});
          if (role === "P") uncP += l; else uncN += l;
        } else cur = null;
      }
    }
    if (o.lite) return pairFigures(ctx, p, len(P), len(N), uncP, uncN, T.maxUncoupled, runs);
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
    const dp = delayOf(P), dn = delayOf(N), worstPhase = phase.reduce((m, x) => Math.max(m, Math.abs(x.mismatch)), 0);
    const f = pairFigures(ctx, p, len(P), len(N), uncP, uncN, T.maxUncoupled, runs);
    return {name, positive: p.positive, negative: p.negative, lengthP: f.lengthP, lengthN: f.lengthN, skew: f.skew, delaySkew: r2(Math.abs(dp - dn)),
      uncoupledP: f.uncoupledP, uncoupledN: f.uncoupledN, uncoupled: f.uncoupled, maxUncoupled: f.maxUncoupled, runs, phase, worstPhase: r4(worstPhase), status: f.status};
  }
  // A pair's figures from its lengths and uncoupled lengths in pm (lp, ln, uncP, uncN; mm shown).
  function pairFigures(ctx, p, lp, ln, uncP, uncN, maxUnc, runs) {
    const most = globalThis.WaffleRules?.kit?.judgement(ctx.doc).most ?? (v => v);
    return {name: p.name, positive: p.positive, negative: p.negative, lengthP: r4(lp / PM), lengthN: r4(ln / PM), skew: r4(Math.abs(lp - ln) / PM),
      uncoupledP: r4(uncP / PM), uncoupledN: r4(uncN / PM), uncoupled: r4(Math.max(uncP, uncN) / PM), maxUncoupled: maxUnc, runs,
      status: maxUnc != null && Math.max(uncP, uncN) > (most(maxUnc, 1e-6) + 1e-6) * PM ? "fail" : "ok"};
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
    const events = [];
    for (const s of segs) segmentEvents(ctx, net, s, results.get(s) || [], events);
    const returns = returnPaths(ctx, net, results), kept = options.keep ? new Map() : null;
    const xt = yield* crosstalkSteps(ctx, net, pair?.mate, kept);
    if (kept) {
      const mate = pair && pair.role === "P" ? yield* mateSteps(ctx, pair.mate) : null;
      const diff = mate ? diffPairOf(ctx, pair.name, new Map([...results, ...mate]), {lite: true}) : null;
      const res = {net, events, returns, crosstalk: xt, diff, results, contributions: kept, mate, ms: now() - t0};
      ctx.nets.set(net, res);
      return res;
    }
    // Profile along the walk.
    const order = walk(segs), profile = [];
    for (const w of order) {
      const list = results.get(w.s) || [];
      for (const p of w.fwd ? list : [...list].reverse()) {
        const off = w.fwd ? dist(w.s.a, p.a) : dist(w.s.b, p.b);
        profile.push({d0: r4(w.d0 + off), d1: r4(w.d0 + off + p.len), z: p.z == null ? null : r2(p.z), target: p.target, tolerance: p.tolerance, layer: w.s.layer, refs: p.refs, controlling: [p.up.layer, p.down.layer].filter((k, j) => k && p.checks[j]), status: p.status, id: w.s.id});
      }
    }
    const pieces = [...results.values()].flat();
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
    const mate = pair && pair.role === "P" ? yield* mateSteps(ctx, pair.mate) : null;
    res.diff = mate ? diffPairOf(ctx, pair.name, new Map([...results, ...mate])) : null;
    const counts = {ref: events.length, ret: returns.filter(r => r.status !== "ok").length, xt: xt.filter(x => x.status !== "ok").length};
    res.counts = counts;
    res.status = pieces.some(p => p.status === "fail") || counts.ret || events.some(e => e.kind === "split" || e.kind === "split-crossing" || e.kind === "void") || res.diff?.status === "fail" ? "fail"
      : pieces.some(p => p.status === "warn" || p.status === "nomodel") || counts.xt || events.length ? "warn"
      : ctx.copperUnverified ? "unverified" : "ok";
    res.ms = now() - t0;
    const supply=ctx.supply(net);if(supply)res.supply={voltage:supply.voltage,rule:supply.ruleName};
    ctx.nets.set(net, res);
    return res;
  }
  // The partner's pieces, as its own analysis reads them (with its own holes), whichever net was
  // analysed first.
  function* mateSteps(ctx, mate) {
    const known = ctx.nets.get(mate);
    if (known) return known.results;
    const holes = ctx.holesByNet.get(mate) || [], m = new Map();
    for (const s of ctx.byNet.get(mate) || []) { m.set(s, yield* withLayers(ctx, () => analyzeSegment(ctx, s, holes))); if (due()) { yield; pace.t = now(); } }
    return m;
  }
  // The reference events of one segment of a net, from its pieces, added to events.
  function segmentEvents(ctx, net, s, list, events) {
    for (const side of ["up", "down"]) {
      let lastNet = null;
      for (let i = 0; i < list.length; i++) {
        const p = list[i], x = p[side], span = p.referenceSpan ?? p;
        if (!x.layer || !p.checks[side === "up" ? 0 : 1] || p.antipad || (p.referenceSpan && list[i - 1]?.referenceSpan === span)) continue;
        if (x.status === "void" || x.status === "partial") {
          if (span.len >= ctx.opts.minVoid) events.push(Waffle.units.record({kind: x.status === "void" ? "void" : "partial", net, id: s.id, layer: s.layer, ref: x.layer, length: r4(span.len), at: lerp(span.a, span.b, .5), a: span.a, b: span.b,
            detail: x.status === "void" ? ["No copper on " + x.layer + " under ", span.len, " of track"] : "The track edge overhangs the copper on " + x.layer}, "detail"));
        } else if (x.status === "split") events.push({kind: "split", net, id: s.id, layer: s.layer, ref: x.layer, length: r4(span.len), at: lerp(span.a, span.b, .5), a: span.a, b: span.b, detail: "The track straddles a split between nets on " + x.layer});
        if (x.net != null && x.status !== "void") {
          if (lastNet != null && x.net !== lastNet) events.push({kind: "split-crossing", net, id: s.id, layer: s.layer, ref: x.layer, at: p.a, a: p.a, b: p.a, from: lastNet, to: x.net,
            detail: "The track crosses from " + lastNet + " to " + x.net + " on " + x.layer});
          lastNet = x.net;
        }
      }
    }
    if (list.every(p => p.status === "nomodel") && list.length) events.push({kind: "no-reference", net, id: s.id, layer: s.layer, at: lerp(s.a, s.b, .5), a: s.a, b: s.b, length: r4(s.len), detail: "No plane above or below this track, so its impedance is unknown"});
    return events;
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
    const solved = nets.flatMap(n => [...n.results.values()].flat()).filter(p => p.z != null);
    const hatchedRefs = new Set();
    for (const p of solved) {
      for (const rk of p.refs) {
        if (!rk || hatchedRefs.has(rk)) continue;
        const C = ctx.layer(rk);
        if (!C?.hasHatched) continue;
        const ts = [0, 1];
        C.cuts(p.a[0], p.a[1], p.b[0], p.b[1], ts);
        ts.sort((x, y) => x - y);
        for (let k = 1; k < ts.length; k++) {
          if (ts[k] - ts[k - 1] < 1e-7) continue;
          const m = lerp(p.a, p.b, (ts[k - 1] + ts[k]) / 2);
          if (C.hatched(C.at(m[0], m[1]))) { hatchedRefs.add(rk); break; }
        }
      }
    }
    const hatched = hatchedRefs.size ? I().hatchedReferenceNote(ctx.doc, [...hatchedRefs]) : null;
    const open = nets.filter(n => n.segments && !n.target).length;
    const notes = [...ctx.notes, ...(hatched ? [hatched] : []), ...(open ? [open + (open === 1 ? " net has" : " nets have") + " no impedance target: impedance shown, not judged. Give the rule of the net an impedance profile, or enter a target."] : [])];
    const out = {document_id: ctx.doc.id, nets, events, returns, crosstalk, pairs, notes, options: {...ctx.opts},
      ...(ctx.copperUnverified ? {verdict: "unverified"} : null),
      stats: {ms: r2(ms), nets: nets.length, segments: ctx.segs.length, context_ms: r2(ctx.built)}};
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
          title: "Impedance " + n.net, detail: [(n.pair ? "Zdiff" : "Z") + " " + r2(p?.z) + " Ω vs " + n.target + " Ω ±" + n.tolerance + " % (" + (n.worstDev > 0 ? "+" : "") + n.worstDev + " %), ", n.outside, " outside"]});
      }
    }
    for (const e of rep.events) out.push({kind: "reference", severity: e.kind === "partial" ? "Warning" : "Error", net: e.net, id: e.id, at: e.at, title: "Reference plane " + e.net, detail: e.said?.detail || e.detail});
    for (const r of rep.returns) if (r.status !== "ok") out.push({kind: "return-path", severity: r.status === "fail" ? "Error" : "Warning", net: r.net, id: r.via, at: r.at, title: "Return path " + r.net,
      detail: r.kind === "missing-via" ? ["Layer change " + r.from + "→" + r.to + ": no stitching via within ", rep.options.returnRadius] : r.kind === "net-change" ? ["Reference changes net at " + r.from + "→" + r.to + ": no stitching capacitor within ", rep.options.capRadius] : r.kind === "unassigned-plane" ? "Layer change " + r.from + "→" + r.to + ": reference plane net is unassigned; assign a board net to each plane layer"
        : "No reference plane on one side of the layer change"});
    for (const x of rep.crosstalk) if (x.status !== "ok") out.push({kind: "crosstalk", severity: "Warning", net: x.victim, id: null, at: x.stretches[0]?.a || null, title: "Crosstalk " + x.victim + " ↔ " + x.aggressor,
      detail: ["Estimated NEXT " + x.nextPct + " %, FEXT " + x.fextPct + " % over ", x.length, " (" + x.relation + " layer, min gap ", x.minGap, ")"]});
    for (const p of rep.pairs) if (p.status === "fail") out.push({kind: "diff-pair", severity: "Warning", net: p.positive, id: null, at: p.runs[0]?.a || null, title: "Diff pair " + p.name,
      detail: ["Uncoupled ", p.uncoupled, " exceeds ", p.maxUncoupled]});
    for (const v of out) Waffle.units.record(v, "detail");
    return out;
  }

  // ------------------------------------------------------------------ kept analysis
  // The analysis of one board kept from pass to pass, for a caller that is told what each edit
  // changed (Design Insights, insights-pcb.js). What it keeps is small: per net, what each segment
  // of its tracks and each of its vias gave, only where there is anything (a segment's reference
  // events, the crosstalk it picks up and, on a pair, its uncoupled pieces; a via's return-path
  // rows that need something), and the net's assembled result; per layer, the drawn copper and
  // whether the copper index kept for it is current. An edit marks what it can change: the
  // segments over copper that changed, around a hole that moved, beside a partner that moved; the
  // vias around them. The crosstalk a changed segment gives its neighbours is taken out and put in
  // again pair by pair, in the order the neighbour search meets them. The next read of a net
  // works out what is marked, in a context of the objects around it (buildContext with
  // options.items), and puts the net's result together again from what each object gave.
  //
  //   K = WaffleSI.kept(doc, defs, options)  options: the analysis options and project; copper, the
  //       Map of layer indexes the caller keeps (contextSteps); suggest(ctx, row), the fix of a
  //       row that needs a stitching via (kept with the row as row.sug)
  //   K.start(items)           reads the board's drawn copper, capacitors and widths once
  //   K.context()*             a context of the whole board (with the drawn copper K read); what
  //                            netSteps(ctx, net, {keep: true}) finds is kept by K.record(ctx, net, res)
  //   K.follow(change, view)   marks what an edit can change, and returns {ret, pair, xt}:
  //                            the nets whose reference events or return paths, whose pair, and
  //                            whose crosstalk it can change; null when the analysis must start
  //                            again (a Plane layer turns solid or stops being solid, the stack or
  //                            the pairs changed). change starts where the last follow ended: what it marked
  //                            stays marked until K.net has worked it out, in whichever pass
  //   K.net(view, net)*        the net's {events, returns, crosstalk, diff}; diff is read from the
  //                            pair's lengths and uncoupled pieces alone (diffPairOf lite)
  //   view    the board as the caller's pass sees it: itemsIn(boxes, keep, kinds, any) and netItems(net)
  //           in the board's order (any: in any order), rank(item) an object's place in it, has(net)
  //   change  {edits: [{id, was, now}], copper, placed}: each side {item, box(which)} or null, after a
  //           refill {before, after, boxes}, and whether an object came to its place in the list (WaffleInsights' change)
  const SEG = 1, XT = 2, VIA = 4, SUG = 8, BREAK = Object.freeze({coupled: true});
  // The kinds of object a question asks the view about (view.itemsIn).
  const TRACKS = ["track"], VIAS = ["via"], HOLED = ["via", "part", "pad"], HOLED_TRACKS = ["via", "part", "pad", "track"];
  // The pieces of one segment of a pair as its pair reads them: each uncoupled piece, and one
  // break for each run of other pieces (null: one break, the common case).
  function uncoupledOf(list) {
    const out = [];
    for (const x of list) { if (x.coupled === false) out.push({coupled: false, a: x.a, b: x.b, len: x.len}); else if (out[out.length - 1] !== BREAK) out.push(BREAK); }
    return out.length === 1 && out[0] === BREAK ? null : out;
  }
  const meet = (p, q) => p[0] <= q[2] && q[0] <= p[2] && p[1] <= q[3] && q[1] <= p[3];
  const around = (at, r) => [at[0] - r, at[1] - r, at[0] + r, at[1] + r];
  const growBox = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  const segBox = s => [Math.min(s.a[0], s.b[0]), Math.min(s.a[1], s.b[1]), Math.max(s.a[0], s.b[0]), Math.max(s.a[1], s.b[1])];
  const pointsBox = pts => { let b = null; for (const p of pts) b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]]; return b; };
  // Whether a via's layer change reads a segment (returnPaths): one that meets the via, or that the walk
  // from it can reach, so one with an end within RETURN_REACH of the via.
  const viaReach = (r, w) => Math.max(RETURN_REACH, r + w / 2) + 1e-3;
  const touching = (v, s) => { const r = viaReach(v.r, s.w); return dist(s.a, v.at) <= r || dist(s.b, v.at) <= r; };
  function kept(doc, defs, options = {}) {
    const facts = boardFacts(doc, defs, {project: options.project, pure: true}), {order, keys, typeOf, pairOf} = facts, last = keys.length - 1;
    const opts = {...DEFAULTS, ...clean(options)}, copper = options.copper instanceof Map ? options.copper : new Map(), trust = new Set();
    const capOf = capReader(options.project, doc, defs); // (which parts are fitted stands while it is kept: see the callers' stamp)
    const base = {doc, defs, opts, pure: facts.pure, cache: new Map(), subs: facts.subs, zOf: facts.zOf, pairOf, pairs: facts.pairs, order, keys};
    returnCopper(base); // (what follow compares the board's return copper with)
    const stackSig = JSON.stringify(facts.stack.layers);
    // The board: drawn copper by layer (board order), the regions by layer, the capacitors by place.
    const fills = new Map(), cutouts = new Map(), drawnAt = new Map(), pours = new Map(), caps = new Map(), capAt = new Map();
    // Missing-via rows with a suggestion (via id → {net, at, r}); for each aggressor track, the
    // victim tracks whose segments keep a contribution of it ("net\u0001id").
    // For each aggressor net, the victim nets with a contribution of it (and how many): a
    // crosstalk finding names the aggressor's segment nearest to it, which any edit of the
    // aggressor's tracks can change.
    // (the suggested stitching vias: suggested reads them by where they are)
    const sugs = spots(s => 1.25 * Math.max(s.r + .5, Math.min(opts.returnRadius, s.r + .8) * .9) + .5 + 1e-3), aggr = new Map(), victims = new Map();
    // wide: the widest track, viaR: the largest via; holes wider than BIG are kept aside (id → object).
    let pourNets = new Set(), wide = 0, viaR = 0, mgMax = 0;
    const bigHoles = new Map(), BIG = 1;
    const planes = new Map(), refLists = new Map(); // (refLists: returnRun)
    // net → {tracks: Map id → {n, ev, xt, unc} (each a per-segment array, null where nothing),
    //        vias: Map id → rows, stale: Map id → bits, segs: Map id → Set of segment places (SEG),
    //        xks: Map id → Set of segment places (XT), runs: Set of layers whose run changed,
    //        all: bits for every object, result}
    const nets = new Map();
    const K = {token: null, prev: null, cursor: null, pours: null, followed: null, facts, opts, read: 0};
    for (const k of keys) mgMax = Math.max(mgMax, maxGapFor(base, k));
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const fresh = () => ({tracks: null, vias: null, stale: null, segs: null, xks: null, runs: null, all: SEG | XT | VIA, result: null});
    // A context for one pass's rules (targets read them; an edit may change their answers).
    const passCtx = () => { const c = {...base, cache: new Map(), q: null, lims: new Map()}; try { c.q = globalThis.WaffleRules?.resolver?.(doc, {project: options.project, defs}) || null; } catch { c.q = null; } return c; };
    // The farthest a pair's partner search reaches from a segment of net n (the diffPairsRouting gap).
    const reachOf = (pc, n) => {
      if (!pairOf.has(n)) return 0;
      if (pc.lims.has(n)) return pc.lims.get(n);
      let m = .5;
      for (const k of keys) for (const st of [null, ...[...facts.subs.keys()].filter(x => x !== "main")]) {
        const T = targetFor(pc, n, k, st), lim = T.gapMax ?? (T.gap ? 2 * T.gap : .5);
        if (lim > m) m = lim;
      }
      pc.lims.set(n, m);
      return m;
    };
    function noteHoles(i, hs) {
      bigHoles.delete(i.id);
      if (hs) for (const h of hs) { if (h.via) viaR = Math.max(viaR, h.r); if (h.r > BIG) bigHoles.set(i.id, i); }
    }
    const capCell = at => Math.floor(at[0] / CAPCELL) * 73856093 ^ Math.floor(at[1] / CAPCELL) * 19349663;
    function addCap(c, item) { const k = capCell(c.at); push(caps, k, item); capAt.set(item.id, k); }
    function dropCap(id) { const k = capAt.get(id); if (k === undefined) return; const l = caps.get(k), at = l.findIndex(i => i.id === id); if (at >= 0) l.splice(at, 1); if (!l.length) caps.delete(k); capAt.delete(id); }
    const drawnOf = i => isFill(i) ? fills : isCutout(i) ? cutouts : null;
    // Whether a Plane layer is read as a solid plane (no regions, no copper of its own), and its net then.
    function planeOf(key, has) {
      const regs = (pours.get(key) || []).filter(r => r.net), evals = WaffleCopper.evaluated(doc);
      const solid = !regs.length && !(fills.get(key) || []).some(i => i.net && !(i.kind === "polygon" && evals.has(i.id)));
      if (!solid) return "";
      const boardNets = {has: n => has(n) || pourNets.has(n)};
      try { return "solid:" + S().planeNet(doc, defs, key, facts.layerOf.get(key), {getBoardNets: () => boardNets, pours: regs}); } catch { return "solid:"; }
    }
    function readPours() {
      pours.clear(); pourNets = new Set();
      for (const r of WaffleCopper.regions(doc)) { push(pours, r.layer, r); if (r.net) pourNets.add(r.net); }
    }
    // The board's analysed segments and plated holes, kept from pass to pass, which answer the
    // neighbour searches (near, nearNet, holesNear) as a context of the whole board would: the same
    // segments and holes, met cell by cell in the same order (buildContext's grids).
    // A segment is a slot: its track (items), the point it ends at (P) and its place in the track (Ks).
    // The slots a whole-board read makes are numbered in the board's order and gridded per layer in
    // flat arrays (each layer's cells sorted, with their slots); a track an edit changes leaves its
    // slots dead and takes new ones, gridded apart (over) and put in the board's order (rank) when a
    // search meets them. Once there are many of those, the grids are made again from the board.
    // Holes are kept by cell, each cell's in the board's order.
    function board() {
      const L = keys.length, cellKey = (cx, cy) => cx * 73856093 ^ cy * 19349663;
      // The tracks, by number (t): the object (TI), its first slot (TS; its last is the next
      // track's first less one), taken out or not (TD). The slots (s), a segment each: its track
      // (ST), the point it ends at (P), the search that met it last (stamp). Both are put in in the
      // board's order: a slot's place in it is the slot itself, but for those put in after the
      // grids were made (s >= n0), whose places lie between those of the tracks around them (OX).
      let n = 0, n0 = 0, cap = 0, ST = null, P = null, wideP = false, stamp = null, OX = new Float64Array(64);
      let tn = 0, tcap = 0, TI = [], TK = [], TS = null, TD = null, live = 0, tick = 0, overN = 0, deadN = 0, tight = false;
      // (a slot's net by number (NI), 0 when its track was taken out: netNo numbers the nets)
      let NI = null, wideN = false, netNo = new Map();
      // (the live tracks by id, as it was when put in: TK; an object may be renamed in place)
      const ids = idTable(t => TK[t], visit => { for (let t = 0; t < tn; t++) if (!TD[t]) visit(t); }), trackOf = ids.get;
      let csr = [], over = [], hcells = new Map(), hOf = new Map();
      const Bd = {rank: null};
      const growS = need => {
        if (need <= cap) return;
        const c = Math.max(need, cap * 2, 1024), st = new Int32Array(c), p = wideP ? new Int32Array(c) : new Uint16Array(c), m = new Uint16Array(c), ni = wideN ? new Int32Array(c) : new Uint16Array(c);
        if (ST) { st.set(ST.subarray(0, n)); p.set(P.subarray(0, n)); m.set(stamp.subarray(0, n)); ni.set(NI.subarray(0, n)); }
        ST = st; P = p; stamp = m; NI = ni; cap = c;
      };
      const growT = need => {
        if (need <= tcap) return;
        const c = Math.max(need, tcap * 2, 256), ts = new Int32Array(c + 1), td = new Uint8Array(c);
        if (TS) { ts.set(TS.subarray(0, tn + 1)); td.set(TD.subarray(0, tn)); }
        TS = ts; TD = td; tcap = c;
      };
      // (the slots and tracks made fit, once the grids are made: room for a few more)
      const fit = () => {
        const c = n + Math.max(1024, n >> 5), tc = tn + Math.max(256, tn >> 5);
        if (c < cap) { ST = ST.slice(0, c); P = P.slice(0, c); stamp = stamp.slice(0, c); NI = NI.slice(0, c); cap = c; }
        if (tc < tcap) { TS = TS.slice(0, tc + 1); TD = TD.slice(0, tc); tcap = tc; }
      };
      const ord = s => s < n0 ? s : OX[s - n0];
      // The cells a segment is placed in (buildContext's place): visit(key) for each.
      const cells = (a, b, w, visit) => {
        const x0 = Math.floor((Math.min(a[0], b[0]) - w) / GRID), x1 = Math.floor((Math.max(a[0], b[0]) + w) / GRID);
        const y0 = Math.floor((Math.min(a[1], b[1]) - w) / GRID), y1 = Math.floor((Math.max(a[1], b[1]) + w) / GRID);
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) visit(cellKey(cx, cy));
      };
      // A track's segments as slots (segmentsOf's), each put in its layer's cells by put(li, key, slot).
      // A track put in later places its slots in the board's order between those of the tracks
      // before and after it (at).
      function slots(i, put, at) {
        const pts = i.points, w = +i.width || .15, li = order.get(i.layer || "Top"), from = n, t = tn;
        let k = netNo.get(i.net);
        if (k === undefined) { netNo.set(i.net, k = netNo.size + 1); if (k > 0xffff && !wideN) { wideN = true; const x = new Int32Array(cap); if (NI) x.set(NI.subarray(0, n)); NI = x; } }
        if (pts.length > 0xffff && !wideP) { wideP = true; const p = new Int32Array(cap); if (P) p.set(P.subarray(0, n)); P = p; }
        for (let p = 1; p < pts.length; p++) {
          const a = pts[p - 1], b = pts[p];
          if (!(dist(a, b) > EPS)) continue;
          growS(n + 1);
          const s = n++;
          ST[s] = t; P[s] = p; stamp[s] = 0; NI[s] = k;
          cells(a, b, w, key => put(li, key, s));
        }
        if (n === from) return;
        growT(tn + 1);
        TI[t] = i; TK[t] = i.id; TS[t] = from; TD[t] = 0; TS[++tn] = n; live++;
        ids.put(t);
        if (at) {
          if (n - n0 > OX.length) { const o = new Float64Array(Math.max(n - n0, OX.length * 2)); o.set(OX); OX = o; }
          const [lo, hi] = at, d = (hi - lo) / (n - from + 1);
          for (let s = from; s < n; s++) OX[s - n0] = lo + d * (s - from + 1);
          if (!(d > 1e-7 * Math.max(1, Math.abs(lo)))) tight = true;
        }
      }
      // The places in the board's order a track put in lies between: after the last slot of
      // the nearest track before it that has slots, before the first of the nearest after it.
      function ordAt(item) {
        const list = doc.items;
        // (its place in the list, found by its rank: ranks grow along the list, with gaps where
        // objects were taken out)
        const g = Bd.rank(item);
        let r = -1;
        if (list[g] === item) r = g;
        else if (Number.isFinite(g)) for (let u = 0, v = list.length - 1; u <= v;) { const mid = u + v >> 1, x = Bd.rank(list[mid]); if (x === g) { r = list[mid] === item ? mid : -1; break; } if (x < g) u = mid + 1; else v = mid - 1; }
        if (r < 0) r = list.indexOf(item);
        if (r < 0) return [n, n + 1];
        let lo = -1, hi = n + 1;
        for (let j = r - 1; j >= 0; j--) { const i = list[j], t = i?.kind === "track" ? trackOf(i.id) : -1; if (t >= 0 && TI[t] === i) { lo = ord(TS[t + 1] - 1); break; } }
        for (let j = r + 1; j < list.length; j++) { const i = list[j], t = i?.kind === "track" ? trackOf(i.id) : -1; if (t >= 0 && TI[t] === i) { hi = ord(TS[t]); break; } }
        return [lo, hi];
      }
      // Every analysed track of the board, in its order, gridded flat.
      function grid(list) {
        n = 0; n0 = Infinity; cap = 0; ST = null; P = null; wideP = false; stamp = null; NI = null; wideN = false; netNo = new Map(); tn = 0; tcap = 0; TI = []; TK = []; TS = null; TD = null; live = 0;
        growS(1024); growT(256); ids.fit(16); overN = 0; deadN = 0; tick = 0; tight = false;
        const tmp = keys.map(() => new Map());
        for (const i of list) if (analysed(i, order)) slots(i, (li, key, s) => { const m = tmp[li], c = m.get(key); if (c) c.push(s); else m.set(key, [s]); });
        n0 = n; OX = new Float64Array(64); fit(); ids.fit(live * 2 + 64);
        csr = tmp.map(m => {
          const ks = Int32Array.from(m.keys()).sort(), off = new Int32Array(ks.length + 1);
          for (let j = 0; j < ks.length; j++) off[j + 1] = off[j] + m.get(ks[j]).length;
          const ent = new Int32Array(off[ks.length]);
          for (let j = 0; j < ks.length; j++) ent.set(m.get(ks[j]), off[j]);
          // (and a table of the cells by key, open addressing: tk, the keys; ti, their place, -1 none)
          let bits = 4;
          while ((1 << bits) < ks.length * 2) bits++;
          const tk = new Int32Array(1 << bits), ti = new Int32Array(1 << bits).fill(-1), mask = (1 << bits) - 1;
          for (let j = 0; j < ks.length; j++) { let h = Math.imul(ks[j], 0x9E3779B1) >>> (32 - bits); while (ti[h] >= 0) h = h + 1 & mask; tk[h] = ks[j]; ti[h] = j; }
          return {ks, off, ent, tk, ti, bits, mask};
        });
        over = keys.map(() => new Map());
      }
      const find = (C, key) => { const tk = C.tk, ti = C.ti; for (let h = Math.imul(key, 0x9E3779B1) >>> (32 - C.bits); ; h = h + 1 & C.mask) { const j = ti[h]; if (j < 0 || tk[h] === key) return j; } };
      const holeCells = (h, visit) => {
        const hr = Math.max(0, h.r || 0);
        const x0 = Math.floor((h.at[0] - hr) / GRID), x1 = Math.floor((h.at[0] + hr) / GRID);
        const y0 = Math.floor((h.at[1] - hr) / GRID), y1 = Math.floor((h.at[1] + hr) / GRID);
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) visit(cellKey(cx, cy));
      };
      Bd.reset = list => {
        grid(list);
        hcells = new Map(); hOf = new Map();
        for (const i of list) {
          const hs = holesOf(i, doc, defs, last, order, facts.regions);
          // (a part or a pad without plated holes is kept as such too, as a net's context asks for it)
          if (hs || i.kind === "part" || i.kind === "pad") hOf.set(i.id, {item: i, hs});
          if (hs) for (const h of hs) holeCells(h, key => push(hcells, key, h));
        }
      };
      // An object's plated holes (holesOf), as kept.
      Bd.holes = i => { const e = hOf.get(i.id); return e && e.item === i ? e.hs : holesOf(i, doc, defs, last, order, facts.regions); };
      // An edited object: what it was taken out by its id, what it is (item, its holes hs) put in.
      Bd.edit = (id, item, hs) => {
        const t = trackOf(id);
        if (t >= 0) { TD[t] = 1; NI.fill(0, TS[t], TS[t + 1]); deadN += TS[t + 1] - TS[t]; live--; ids.drop(t); }
        const e = hOf.get(id);
        if (e) {
          if (e.hs) for (const h of e.hs) holeCells(h, key => { const l = hcells.get(key), at = l ? l.indexOf(h) : -1; if (at >= 0) { l.splice(at, 1); if (!l.length) hcells.delete(key); } });
          hOf.delete(id);
        }
        if (!item) return;
        if (analysed(item, order)) slots(item, (li, key, s) => { const m = over[li], c = m.get(key); if (c) c.push(s); else m.set(key, [s]); overN++; }, ordAt(item));
        if (!hs?.length && (item.kind === "part" || item.kind === "pad")) hOf.set(id, {item, hs: null});
        if (hs?.length) {
          hOf.set(id, {item, hs});
          const r = Bd.rank(item);
          for (const h of hs) holeCells(h, key => {
            const l = hcells.get(key);
            if (!l) { hcells.set(key, [h]); return; }
            // (after the holes of the objects before it, and its own put in before)
            let lo = 0, hi = l.length;
            while (lo < hi) { const mid = lo + hi >> 1; if (Bd.rank(hOf.get(l[mid].id).item) <= r) lo = mid + 1; else hi = mid; }
            l.splice(lo, 0, h);
          });
        }
      };
      // The edits since the grids were made, once many: the grids are made again from the board.
      // (also when a track put in later has too little room in the board's order)
      // (force: now, whatever is kept)
      Bd.settle = force => { if (force || tight || overN + deadN > Math.max(16384, n >> 3)) grid(doc.items); };
      // A slot as the segment segmentsOf makes (n: the slot), new or written into `into`.
      const seg = (s, into) => {
        const t = ST[s], i = TI[t], p = P[s], a = i.points[p - 1], b = i.points[p], layer = i.layer || "Top", o = into || {};
        o.n = s; o.id = i.id; o.net = i.net || ""; o.layer = layer; o.li = order.get(layer); o.w = +i.width || .15; o.a = a; o.b = b; o.len = dist(a, b); o.k = s - TS[t]; o.item = i;
        return o;
      };
      // (the one segment a search that asked for it hands every visit: the visit keeps none of it)
      const scratch = {};
      const list = [], byOrd = (u, v) => ord(u) - ord(v);
      // The segments within m of a-b on layers lo..hi (of net only, when given; those of nets x and y
      // passed over), as near() meets them.
      function search(a, b, m, visit, lo, hi, net, x, y, raw, into) {
        if (++tick === 0x10000) { stamp.fill(0); tick = 1; }
        if (lo < 0) lo = 0;
        if (hi > L - 1) hi = L - 1;
        const x0 = Math.floor((Math.min(a[0], b[0]) - m) / GRID), x1 = Math.floor((Math.max(a[0], b[0]) + m) / GRID);
        const y0 = Math.floor((Math.min(a[1], b[1]) - m) / GRID), y1 = Math.floor((Math.max(a[1], b[1]) + m) / GRID);
        const want = net === undefined ? -1 : netNo.get(net) ?? -2, xn = netNo.get(x) ?? -3, yn = netNo.get(y) ?? -3;
        if (want === -2) return;
        const take = s => { const k = NI[s]; if (k === 0 || stamp[s] === tick) return false; stamp[s] = tick; return (want < 0 || k === want) && k !== xn && k !== yn && visit(raw ? s : seg(s, into)) === true; };
        for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
          const key = cellKey(cx, cy);
          let one = null, oj = -1, many = false;
          list.length = 0;
          for (let l = lo; l <= hi; l++) {
            const C = csr[l], j = find(C, key), o = over[l].size ? over[l].get(key) : undefined;
            if (j >= 0) {
              if (!one && !list.length && !o) { one = C; oj = j; continue; }
              if (one) { for (let x = one.off[oj]; x < one.off[oj + 1]; x++) list.push(one.ent[x]); one = null; }
              for (let x = C.off[j]; x < C.off[j + 1]; x++) list.push(C.ent[x]);
              many = true;
            }
            if (o) {
              if (one) { for (let x = one.off[oj]; x < one.off[oj + 1]; x++) list.push(one.ent[x]); one = null; }
              for (const s of o) list.push(s);
              many = true;
            }
          }
          if (one) { for (let j = one.off[oj], e = one.off[oj + 1]; j < e; j++) if (take(one.ent[j])) return; continue; }
          if (!many) continue;
          list.sort(byOrd);
          for (let j = 0; j < list.length; j++) if (take(list[j])) return;
        }
      }
      // (not, also: nets whose segments the caller passes over, left out before they are made)
      Bd.near = (a, b, m, visit, lo = 0, hi = L - 1, not, also, passing) => search(a, b, m, visit, lo, hi, undefined, not, also, false, passing ? scratch : undefined);
      // (the same, each met as its slot: a caller reads what it needs of it (item, end: the track
      // and the point its segment ends at) and makes the segment (seg) only when it keeps it)
      Bd.nearSlots = (a, b, m, visit, lo = 0, hi = L - 1, not, also) => search(a, b, m, visit, lo, hi, undefined, not, also, true);
      Bd.item = s => TI[ST[s]];
      Bd.end = s => P[s];
      Bd.seg = s => seg(s);
      // A net's segments (a pair's partner search), on layer li alone when given (as the full search
      // meets them there, a caller that reads one layer passing the others over). passing: the visit
      // reads each segment while it is visited and keeps none of it, so one object serves every visit.
      Bd.nearNet = (net, a, b, m, visit, li, passing) =>
        search(a, b, m, visit, li === undefined ? 0 : li, li === undefined ? L - 1 : li, net, undefined, undefined, false, passing ? scratch : undefined);
      let hSeen = new Set();
      Bd.holesNear = (p, r, visit) => {
        const x0 = Math.floor((p[0] - r) / GRID), x1 = Math.floor((p[0] + r) / GRID), y0 = Math.floor((p[1] - r) / GRID), y1 = Math.floor((p[1] + r) / GRID);
        const s = hSeen;
        if (s) hSeen = null;
        const seen = s || new Set();
        try {
          for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
            const l = hcells.get(cellKey(cx, cy));
            if (l) for (let j = 0; j < l.length; j++) { const h = l[j]; if (!seen.has(h)) { seen.add(h); visit(h); } }
          }
        } finally { seen.clear(); if (s) hSeen = s; }
      };
      Bd.stats = () => ({slots: n, dead: deadN, over: overN, cap, cells: csr.reduce((t, C) => t + C.ks.length, 0), entries: csr.reduce((t, C) => t + C.ent.length, 0), holes: [...hOf.values()].filter(e => e.hs).length, tracks: live, kept: hOf.size, holeCells: hcells.size});
      return Bd;
    }
    const B = K.board = board();
    K.start = items => {
      readPours();
      B.reset(items);
      const named = new Set();
      for (const i of items) {
        const m = drawnOf(i);
        if (m) { push(m, i.layer, i); drawnAt.set(i.id, i.layer); }
        if (i.kind === "track") wide = Math.max(wide, +i.width || .15);
        noteHoles(i, B.holes(i));
        const c = capOf(i);
        if (c) addCap(c, i);
        if (i.net) named.add(i.net);
        if (i.kind === "part") for (const n of Object.values(i.pinNets || {})) if (n) named.add(n);
      }
      for (const k of keys) if (typeOf.get(k) === "Plane") planes.set(k, planeOf(k, n => named.has(n)));
      try { K.gen = globalThis.WaffleSignals?.index?.(doc, options.project)?.gen ?? null; } catch { K.gen = null; }
      return K;
    };
    const contextOptions = () => ({...options, facts, copper, trust, fills, cutouts, pours, capOf});
    K.context = function* () { pace.t = now(); return yield* buildContext(doc, defs, {...contextOptions(), board: B, skipCurrency: true}, null); };
    // ---- what each object gave
    const used = r => r.status !== "ok";
    const refOf = r => { try { return options.suggest?.reference?.(r) ?? null; } catch { return null; } };
    function suggestFor(ctx, rows) {
      if (!options.suggest) return;
      // (a via with two missing-via rows has two suggestions: its entry keeps neither's sites)
      const seen = new Set();
      let viaById = null;
      for (const r of rows) if (r.kind === "missing-via") {
        let s = null; try { s = options.suggest(ctx, r); } catch { s = null; } r.sug = s;
        const two = seen.has(r.via); seen.add(r.via);
        if (!viaById && rows.length > 1 && ctx.vias.length > 16) viaById = new Map(ctx.vias.map(v => [v.id, v]));
        const vr = (viaById ? viaById.get(r.via) : ctx.vias.find(v => v.id === r.via))?.r ?? viaR;
        sugs.set(r.via, {net: r.net, at: r.at, r: vr, ref: two ? null : refOf(r), sug: s});
      }
    }
    // The tracks of a pair's net whose walk or uncoupled pieces changed since its runs were read (N.uc:
    // their places along the walk are read again; ALL, too many: every place).
    const ALL = Object.freeze(new Set()), NO_RUNS = ALL;
    const changedIn = (N, net, id) => { if (!pairOf.has(net) || N.uc === ALL) return; (N.uc ??= new Set()).add(id); if (N.uc.size > 64) N.uc = ALL; };
    const entry = (N, id, n) => { let T = N.tracks?.get(id); if (!T || T.n !== n) (N.tracks ??= new Map()).set(id, T = {n, ev: null, xt: null, unc: null, rc: null}); return T; };
    // Two lists of a segment's uncoupled pieces (uncoupledOf) that read the same.
    const sameUnc = (a, b) => a === b || !!a && !!b && a.length === b.length && a.every((x, k) => { const y = b[k]; return x === y || x !== BREAK && y !== BREAK && x.len === y.len && x.a[0] === y.a[0] && x.a[1] === y.a[1] && x.b[0] === y.b[0] && x.b[1] === y.b[1]; });
    function put(N, s, n, field, v) {
      const T = N.tracks?.get(s.id);
      if (v == null && (!T || !T[field])) return;
      // (a pair's runs are read again when an uncoupled piece of either net changes: N.uv)
      if (T && T.n !== n && T.unc || field === "unc" && !sameUnc(T && T.n === n ? T.unc?.[s.k] ?? null : null, v ?? null)) { N.uv = (N.uv || 0) + 1; changedIn(N, s.net, s.id); }
      const E = entry(N, s.id, n);
      (E[field] ??= new Array(n).fill(null))[s.k] = v;
      // Nothing is kept for a track that gives nothing.
      if (v == null && E[field].every(x => x == null)) { E[field] = null; if (!E.ev && !E.xt && !E.unc && !E.rc) N.tracks.delete(s.id); }
    }
    // A victim segment's contributions; the aggressors are told where they are kept.
    const victimKey = (net, id) => net + "\u0001" + id;
    const unvictim = (src, key) => { const v = aggr.get(src); if (v && v.delete(key) && !v.size) aggr.delete(src); };
    const count = (y, x, d) => { let m = victims.get(y); if (!m) victims.set(y, m = new Map()); const n = (m.get(x) || 0) + d; if (n > 0) m.set(x, n); else { m.delete(x); if (!m.size) victims.delete(y); } };
    function putXt(N, net, s, n, list) {
      const old = N.tracks?.get(s.id)?.xt?.[s.k];
      if (old) for (const c of old) count(c.aggressor, net, -1);
      put(N, s, n, "xt", list.length ? list : null);
      for (const c of list) { let v = aggr.get(c.src); if (!v) aggr.set(c.src, v = new Set()); v.add(victimKey(net, s.id)); count(c.aggressor, net, 1); }
      // (an aggressor stays told of the track while another of its segments keeps a contribution of it)
      if (old) { const T = N.tracks?.get(s.id); for (const c of old) if (!T?.xt?.some(l => l?.some(x => x.src === c.src))) unvictim(c.src, victimKey(net, s.id)); }
    }
    function putPieces(N, ctx, net, s, n, list, pair) {
      const ev = segmentEvents(ctx, net, s, list, []).filter(x => x.kind !== "no-reference");
      put(N, s, n, "ev", ev.length ? ev : null);
      if (pair) put(N, s, n, "unc", uncoupledOf(list));
      // (the copper layers its pieces read, kept where they are not its layer's: copperChanged)
      const rc = copperReach(ctx, s, list);
      put(N, s, n, "rc", rc === copperSpan(ctx, s.layer, null, false, false) ? null : rc);
    }
    const countOf = (ctx, net) => { const m = new Map(); for (const s of ctx.byNet.get(net) || []) m.set(s.id, (m.get(s.id) || 0) + 1); return m; };
    const lite = d => d && {name: d.name, positive: d.positive, negative: d.negative, lengthP: d.lengthP, lengthN: d.lengthN, skew: d.skew, uncoupledP: d.uncoupledP, uncoupledN: d.uncoupledN,
      uncoupled: d.uncoupled, maxUncoupled: d.maxUncoupled, runs: d.runs, status: d.status};
    K.record = (ctx, net, res) => {
      if (!res) return;
      const N = fresh(), pair = pairOf.get(net), count = countOf(ctx, net);
      N.all = 0;
      for (const s of ctx.byNet.get(net) || []) {
        putPieces(N, ctx, net, s, count.get(s.id), res.results.get(s) || [], !!pair);
        const c = res.contributions?.get(s);
        if (c) putXt(N, net, s, count.get(s.id), c);
      }
      const rows = res.returns.filter(used);
      suggestFor(ctx, rows);
      for (const r of rows) push(N.vias ??= new Map(), r.via, r);
      N.partials = (ctx.viasByNet.get(net) || []).filter(v => !(v.span[0] === 0 && v.span[1] === last)).length;
      N.result = {events: res.events.filter(x => x.kind !== "no-reference"), returns: rows, crosstalk: res.crosstalk, diff: lite(res.diff)};
      nets.set(net, N);
      // The partner's pieces the pair was read with give the partner's reference events and runs.
      if (res.mate && pair && !nets.has(pair.mate)) {
        const M = fresh(), mc = countOf(ctx, pair.mate);
        M.all = XT | VIA;
        for (const s of ctx.byNet.get(pair.mate) || []) putPieces(M, ctx, pair.mate, s, mc.get(s.id), res.mate.get(s) || [], true);
        nets.set(pair.mate, M);
      }
    };
    // Two lists of a via's return-path rows that a suggestion reads alike (suggest: the via, where it
    // is, the layers and the references on each side), each missing-via row with its suggestion.
    const refsText = l => (l || []).map(x => x.layer + "\u0001" + x.net).join("\u0002");
    const sameRows = (a, b) => !!a && a.length === b.length && a.every((x, k) => { const y = b[k]; return x.kind === y.kind && x.via === y.via && x.at[0] === y.at[0] && x.at[1] === y.at[1] &&
      x.from === y.from && x.to === y.to && refsText(x.refsFrom) === refsText(y.refsFrom) && refsText(x.refsTo) === refsText(y.refsTo) && (x.kind !== "missing-via" || "sug" in x); });
    // ---- marking what an edit changes
    function follow(change, view) {
      // (the pass's context for the rules, which the nets the pass reads share: K.pc)
      const ret = new Set(), xtN = new Set(), pairN = new Set(), pc = K.pc = passCtx(), layers = new Set(), all = [];
      K.bc = null; B.rank = view.rank;
      const paired = n => { const p = pairOf.get(n); if (!p) return; pairN.add(n); pairN.add(p.mate); const P = nets.get(p.role === "P" ? n : p.mate); if (P) P.result = null; };
      // Marks an object of net n (id null: every object) for bits; segment places k for SEG and XT.
      const touch = (n, id, bits, k) => {
        if (bits & (SEG | VIA | SUG)) ret.add(n);
        if (bits & XT) xtN.add(n);
        if (bits & SEG) paired(n);
        const N = nets.get(n);
        if (!N) return;
        N.result = null;
        if (id == null) N.all |= bits;
        else if (k != null) { for (const [bit, f] of [[SEG, "segs"], [XT, "xks"]]) if (bits & bit) { let ks = (N[f] ??= new Map()).get(id); if (!ks) N[f].set(id, ks = new Set()); ks.add(k); } }
        else (N.stale ??= new Map()).set(id, (N.stale.get(id) || 0) | bits);
      };
      const partial = v => { const sp = viaSpan(v, order, last, facts.regions); return !(sp[0] === 0 && sp[1] === last); };
      const viaTouched = (v, bits = VIA) => touch(v.net || "", v.id, bits);
      const isVia = i => i.kind === "via" && Number.isFinite(i.x);
      const viaHole = v => ({at: [v.x, v.y], r: (+v.diameter || .6) / 2});
      // The analysed segments of the tracks in boxes, as the pass sees them: fn(track, seg).
      const track = u => analysed(u, order);
      const segsIn = (boxes, fn, keep = track) => { for (const u of view.itemsIn(boxes, keep, TRACKS)) for (const s of segmentsOf(u, order, 0, [])) fn(u, s); };
      // What one side of an edit is to the analysis, read now (the object may change in place later).
      const RP = globalThis.WaffleReturnPath;
      function describe(x) {
        const i = x.item, d = {id: x.id ?? i.id, kind: i.kind, net: i.net || "", segs: null, holes: null, cap: null, drawn: null, obs: null, obsBox: null};
        if (i.kind === "track" && analysed(i, order)) d.segs = segmentsOf(i, order, 0, []).map(s => ({...s, item: null, a: s.a.slice(), b: s.b.slice()}));
        d.holes = holesOf(i, doc, defs, last, order, facts.regions);
        d.cap = capOf(i);
        if (drawnOf(i)) d.drawn = {layer: i.layer, box: pointsBox(i.points)};
        if (sugs.size && RP?.itemObstacles) {
          RP.itemObstacles(defs, [i], (ob, x0, y0, x1, y1) => {
            const copy = ob.points ? {...ob, points: ob.points.map(q => [q[0], q[1]])} : ob.a ? {...ob, a: ob.a.slice(), b: ob.b.slice()} : ob.at ? {...ob, at: ob.at.slice()} : ob;
            (d.obs ??= []).push(copy);
            d.obsBox = d.obsBox ? [Math.min(d.obsBox[0], x0), Math.min(d.obsBox[1], y0), Math.max(d.obsBox[2], x1), Math.max(d.obsBox[3], y1)] : [x0, y0, x1, y1];
          });
        }
        return d;
      }
      // Takes out what a track gave as an aggressor: its contributions to the segments of other nets.
      function unlink(id) {
        const v = aggr.get(id);
        if (!v) return;
        aggr.delete(id);
        for (const key of v) {
          const at = key.indexOf("\u0001"), n = key.slice(0, at), tid = key.slice(at + 1), N = nets.get(n), T = N?.tracks?.get(tid);
          if (!T?.xt) continue;
          let changed = false;
          T.xt = T.xt.map(list => { if (!list) return list; const l = list.filter(c => c.src !== id || (count(c.aggressor, n, -1), false)); if (l.length !== list.length) changed = true; return l.length ? l : null; });
          if (changed) { N.result = null; xtN.add(n); if (T.xt.every(l => !l)) { T.xt = null; if (!T.ev && !T.unc && !T.rc) N.tracks.delete(tid); } }
        }
      }
      // Puts in what a track's segments give the segments of other nets near them, each where the
      // neighbour search of that segment meets it.
      // (A track couples only into tracks on its layer and the layers next to it.)
      // (couple: a segment s couples with t when t's mean distance from s's line, less their half
      // widths, is within the gap limit and t's projection overlaps s; then a point of t that falls
      // along s lies within that distance plus half t's rise across s (t within SIN_PAR of parallel),
      // so the segments within that of t are all it can couple with)
      function link(d, item) {
        const li = d.segs[0]?.li;
        const placed = d.segs.map(t => ({t: {...t, item}, P: searchCells(t.a, t.b, t.w)}));
        // (the segments the boxes reach, from the kept board: a segment out of them couples with none)
        const seen = new Set(), keep = u => u.net !== d.net && pairOf.get(u.net)?.mate !== d.net;
        // (a segment that reaches none of them is passed over before it is made: victim finds nothing in it)
        const reaches = n => {
          const u = B.item(n), p = B.end(n), a = u.points[p - 1], b = u.points[p], layer = u.layer || "Top", ia = order.get(layer), Q = searchCells(a, b, maxGapFor(base, layer) + (+u.width || .15) + 1);
          for (const {t, P} of placed) if (Math.abs(t.li - ia) <= 1 && meet(Q, P)) return true;
          return false;
        };
        for (const t of d.segs) B.nearSlots(t.a, t.b, mgMax + (wide + t.w) / 2 + t.len * SIN_PAR / 2 + 1e-6, n => {
          const u = B.item(n);
          if (seen.has(n) || !keep(u)) return;
          seen.add(n);
          const N = nets.get(u.net);
          if (!N) { xtN.add(u.net); return; }
          if ((N.all | (N.stale?.get(u.id) || 0)) & XT || !reaches(n)) return;
          victim(u, B.seg(n));
        }, li - 1, li + 1, d.net);
        function victim(u, s) {
          const N = nets.get(u.net), ia = s.li;
          if (!N) { xtN.add(u.net); return; }
          if ((N.all | (N.stale?.get(u.id) || 0)) & XT) return; // worked out whole when the net is read
          const mg = maxGapFor(base, s.layer), m = mg + s.w + 1, Q = searchCells(s.a, s.b, m), ux = (s.b[0] - s.a[0]) / s.len, uy = (s.b[1] - s.a[1]) / s.len;
          let list = null;
          for (const {t, P} of placed) {
            if (Math.abs(t.li - ia) > 1 || !meet(Q, P)) continue;
            const c = couple(base, s, t, ia, mg, ux, uy);
            if (!c) continue;
            c.src = t.id; c.item = item; c.k = t.k; c.cell = firstCell(Q, P);
            list ??= (N.tracks?.get(u.id)?.xt?.[s.k] || []).slice();
            // In the order the search meets them: by cell, then the board's order.
            let lo = 0, hi = list.length;
            const before = x => x.cell < c.cell || x.cell === c.cell && (view.rank(x.item) < view.rank(item) || x.item === item && x.k < c.k);
            while (lo < hi) { const mid = lo + hi >> 1; if (before(list[mid])) lo = mid + 1; else hi = mid; }
            list.splice(lo, 0, c);
          }
          if (list) { putXt(N, u.net, s, segmentsOf(u, order, 0, []).length, list); N.result = null; xtN.add(u.net); }
        }
      }
      // Marks what depends on one side of an edit (the objects around it, as the pass sees them).
      function mark(d) {
        if (d.segs) {
          // The vias of the net it touches (their layer changes read it).
          for (const v of view.itemsIn(d.segs.map(t => growBox(segBox(t), viaReach(viaR, t.w))), v => isVia(v) && (v.net || "") === d.net, VIAS)) if (d.segs.some(t => touching(viaHole(v), t))) viaTouched(v);
          // The partner's segments whose coupling search meets it and that read it (read from the
          // partner's objects).
          const mate = pairOf.get(d.net)?.mate;
          if (mate) {
            // (from the kept board, around each segment: the cells of a partner's segment s, grown by
            // its width, and those its search reads, grown by lim + s.w + 1, lie within lim + 1 and a
            // cell of each other, so a segment whose search meets t's cells (t.w) is within lim + 1 +
            // t.w and a cell of t; readsMate reads its own layer)
            const lim = reachOf(pc, mate), P = d.segs.map(t => searchCells(t.a, t.b, t.w));
            d.segs.forEach((t, j) => B.nearNet(mate, t.a, t.b, lim + 1 + t.w + GRID + 1e-6, s => {
              const Q = searchCells(s.a, s.b, lim + s.w + 1);
              if (meet(Q, P[j]) && readsMate(s, t, lim)) touch(mate, s.id, SEG, s.k);
            }, t.li));
          }
          // The stitching vias suggested near it.
          suggested(d.segs.map(t => growBox(segBox(t), t.w / 2)), d);
        }
        for (const h of d.holes || []) {
          // The net's own segments around it (a void there may be its antipad).
          const a = h.r + opts.antipad + 1e-6;
          segsIn([around(h.at, a)], (u, s) => { if (meet(growBox(segBox(s), s.w / 2), around(h.at, a))) touch(u.net, u.id, SEG, s.k); }, u => track(u) && u.net === h.net);
          // A partial via: the partial vias of its net it may join in a chain (read with their chains).
          if (h.via && !(h.span[0] === 0 && h.span[1] === last)) for (const v of view.itemsIn([around(h.at, STAGGER_REACH + viaR + h.r + 1e-3)], v => isVia(v) && (v.net || "") === h.net && partial(v), VIAS)) touch(h.net, v.id, VIA);
          // The layer changes it can stitch.
          const rr = opts.returnRadius + 1e-6;
          for (const v of view.itemsIn([around(h.at, rr)], isVia, VIAS)) if (Math.hypot(v.x - h.at[0], v.y - h.at[1]) <= rr) viaTouched(v);
          suggested([around(h.at, h.r)], d);
        }
        if (d.cap) { const rr = opts.capRadius + 1e-6; for (const v of view.itemsIn([around(d.cap.at, rr)], isVia, VIAS)) if (Math.hypot(v.x - d.cap.at[0], v.y - d.cap.at[1]) <= rr) viaTouched(v); }
        if (d.drawn) {
          trust.delete(d.drawn.layer); layers.add(d.drawn.layer);
          if (d.drawn.box) copperChanged(d.drawn.box, d.drawn.layer);
        }
        if (d.obsBox) suggested([d.obsBox], d);
      }
      // The segments over copper of layer key that changed in a box whose pieces read that layer (copperReach:
      // kept with the net where it is not the segment's layer's), every segment over it where the layer is not known.
      // Copper changed on a layer a net's run reads (runLayers) has every track of the net on that layer read again
      // (N.runs).
      const cuAt = new Map(copperKeys(pc).map((k, i) => [k, i]));
      const inSpan = (x, r) => x >= r >> 8 && x <= (r & 255);
      const copperChanged = (box, key) => {
        const x = key == null ? undefined : cuAt.get(key);
        for (const u of view.itemsIn([box], track, TRACKS)) {
          const ss = segmentsOf(u, order, 0, []), N = nets.get(u.net), T = N?.tracks?.get(u.id), rc = T?.n === ss.length ? T.rc : null;
          for (const s of ss) {
            if (!meet(growBox(segBox(s), s.w / 2 + 1e-6), box)) continue;
            // (the run first: copper its run reads under this track reads every track of the net on the layer again,
            // whatever this track's own pieces read)
            if (N && (x === undefined || runLayers(pc, s.layer).has(key))) (N.runs ??= new Set()).add(s.layer);
            else if (N) {
              if (x === cuAt.get(s.layer)) continue;
              const e = rc?.[s.k], r = e == null ? copperSpan(pc, s.layer, null, false, false) : typeof e === "number" ? e : e.r;
              if (!inSpan(x, r) && !(e?.box && inSpan(x, e.v) && meet(e.box, box))) continue;
            }
            touch(u.net, u.id, SEG, s.k);
          }
        }
      };
      // What a suggested stitching via keeps clear of: segments and holes within its reach. With the
      // sites the suggestion tries in turn (options.suggest.sites), it changes only where one of them,
      // up to the one it took, is kept out by what an object is on one side of its edit and not
      // on the other (twin: the other side; an object added or taken out keeps out nothing there).
      const sitesOf = options.suggest?.sites, twin = new Map();
      const keepsOut = (d, p, c, ref) => !!d && (
        d.net !== ref && !!d.segs?.some(t => segDist(p, t.a, t.b).d < t.w / 2 + c + 1e-6) ||
        !!d.holes?.some(h => (h.unplated || h.net !== ref) && dist(h.at, p) < h.r + c + 1e-6) ||
        !!d.obs?.some(ob => RP.obstacleHits(ob, p, c, ref))
      );
      function suggested(boxes, d) {
        if (!sugs.size) return;
        for (const [id, s] of sugs.near(boxes)) {
          const reach = 1.25 * Math.max(s.r + .5, Math.min(opts.returnRadius, s.r + .8) * .9) + .5 + 1e-3, q = around(s.at, reach);
          if (!boxes.some(b => meet(q, b))) continue;
          const S = s.ref ? sitesOf?.(s.at, s.r) : null;
          if (S) {
            const o = twin.get(d), took = s.sug ? S.points.findIndex(p => Math.round(p[0] * 1000) / 1000 + 0 === s.sug.at[0] && Math.round(p[1] * 1000) / 1000 + 0 === s.sug.at[1]) : -1;
            const upTo = took < 0 ? S.points.length : took + 1;
            let changes = false;
            for (let k = 0; k < upTo && !changes; k++) changes = keepsOut(d, S.points[k], S.clear, s.ref) !== keepsOut(o, S.points[k], S.clear, s.ref);
            if (!changes) continue;
          }
          touch(s.net, id, SUG);
        }
      }
      // Refilled copper: the regions of each layer as they are now, and where the copper differs.
      if (change.copper) {
        const c = change.copper;
        if (!c.boxes) return null;
        const byLayer = list => { const m = new Map(); for (const r of list || []) push(m, r.layer, r); return m; };
        const was = byLayer(c.before), now = byLayer(c.after);
        for (const k of new Set([...was.keys(), ...now.keys()])) {
          const a = was.get(k) || [], b = now.get(k) || [];
          if (a.length === b.length && a.every((r, n) => r === b[n])) continue;
          trust.delete(k); layers.add(k);
          // A polygon read as drawn copper on one side and through its regions on the other.
          const read = list => { const poured = new Set(), named = new Set(); for (const r of list) if (r.polygon != null) poured.add(r.polygon); else named.add(r.net || ""); return i => i.kind === "polygon" && (poured.has(i.id) || named.has(i.net || "")); };
          const x = read(a), y = read(b);
          for (const i of fills.get(k) || []) if (x(i) !== y(i)) copperChanged(pointsBox(i.points), k);
        }
        readPours();
        if (c.layers) { for (const {layer, boxes} of c.layers) for (const b of boxes) copperChanged(growBox(b, 1e-3), layer); }
        else for (const b of c.boxes) copperChanged(growBox(b, 1e-3));
      }
      let parts = false;
      const moved = new Map(); // net → the point lists of its tracks that changed, as they were and are
      // (the kept board takes every edit first: the searches below read the board as it is now)
      const sides = change.edits.map(e => { const now = e.now ? describe(e.now) : null; B.edit(e.id, e.now?.item ?? null, now?.holes ?? null); if (now?.segs) for (const t of now.segs) wide = Math.max(wide, t.w); return now; });
      for (let ei = 0; ei < change.edits.length; ei++) {
        const e = change.edits[ei];
        let was = e.was ? describe(e.was) : null, now = sides[ei];
        const item = e.now?.item;
        // A track that keeps its net and its number of segments changes only the segments whose ends,
        // width or layer changed (ks): those alone are worked out again, and what is around them marked. (One put at
        // another place in the list is read as a new one: a via takes the direction of the first track it meets.)
        let ks = null;
        if (was?.segs && now?.segs && !change.placed?.(item) && was.kind === "track" && now.kind === "track" && was.net === now.net && was.segs.length === now.segs.length) {
          ks = new Set();
          for (let j = 0; j < now.segs.length; j++) { const p = was.segs[j], q = now.segs[j]; if (p.k !== q.k || p.layer !== q.layer || p.w !== q.w || p.a[0] !== q.a[0] || p.a[1] !== q.a[1] || p.b[0] !== q.b[0] || p.b[1] !== q.b[1]) ks.add(q.k); }
        }
        if (e.was?.kind === "part" || e.now?.kind === "part") parts = true;
        // The board's lists: what the object was is taken out by its id, what it is put in.
        const at = drawnAt.get(e.id);
        if (at !== undefined) { for (const m of [fills, cutouts]) { const l = m.get(at), k = l ? l.findIndex(i => i.id === e.id) : -1; if (k >= 0) { l.splice(k, 1); if (!l.length) m.delete(at); } } drawnAt.delete(e.id); layers.add(at); }
        const m = item ? drawnOf(item) : null;
        if (m) {
          const l = m.get(item.layer) || [], r = view.rank(item);
          let lo = 0, hi = l.length;
          while (lo < hi) { const mid = lo + hi >> 1; if (view.rank(l[mid]) < r) lo = mid + 1; else hi = mid; }
          l.splice(lo, 0, item); m.set(item.layer, l); drawnAt.set(e.id, item.layer); layers.add(item.layer);
        }
        dropCap(e.id);
        if (now?.cap) addCap(now.cap, item);
        if (e.was || e.now) noteHoles({id: e.id}, null);
        if (now?.holes) noteHoles(item, now.holes);
        // What it was leaves its net's results (and its neighbours' crosstalk); what it is is worked out again.
        if (was?.segs || now?.segs) unlink(e.id);
        // A crosstalk finding names the aggressor's segment nearest to it (any track of the net).
        for (const x of [e.was?.item, e.now?.item]) if (x?.kind === "track" && x.net && Array.isArray(x.points) && victims.has(x.net)) push(moved, x.net, x.points.map(q => [+q[0], +q[1]]));
        if (ks) {
          // (the segments that stand keep what they gave; the changed ones give it again)
          ret.add(was.net); xtN.add(was.net); paired(was.net);
          const N = nets.get(was.net);
          if (N) N.result = null;
        } else if (was?.segs) {
          const N = nets.get(was.net);
          const T = N?.tracks?.get(e.id);
          if (T?.xt) for (const list of T.xt) if (list) for (const c of list) { unvictim(c.src, victimKey(was.net, e.id)); count(c.aggressor, was.net, -1); }
          ret.add(was.net); xtN.add(was.net); paired(was.net);
          if (N) { N.result = null; if (N.tracks?.get(e.id)?.unc) { N.uv = (N.uv || 0) + 1; changedIn(N, was.net, e.id); } N.tracks?.delete(e.id); N.stale?.delete(e.id); N.segs?.delete(e.id); N.xks?.delete(e.id); N.pcs?.delete(e.id); }
        }
        if (was?.kind === "via" && was.holes) { ret.add(was.net); sugs.delete(e.id); const N = nets.get(was.net); if (N) { N.result = null; N.vias?.delete(e.id); N.stale?.delete(e.id); } }
        if (now?.segs) { if (ks) for (const k of ks) touch(now.net, e.id, SEG | XT, k); else touch(now.net, e.id, SEG | XT); link(now, item); }
        if (ks) { const only = d => ({...d, segs: d.segs.filter(t => ks.has(t.k))}); was = only(was); now = only(now); }
        // A changed track changes its net's walk (X.walk), and its run on each layer it is on (X.runs: runOf).
        for (const d of [was, now]) if (d?.segs) { const X = nets.get(d.net); if (X) { X.gv = (X.gv || 0) + 1; changedIn(X, d.net, e.id); for (const t of d.segs) (X.runs ??= new Set()).add(t.layer); } }
        if (now?.kind === "via" && now.holes) viaTouched(item);
        if (was) all.push(was);
        if (now) all.push(now);
        if (was && now) twin.set(was, now).set(now, was);
      }
      // A victim whose finding names a segment of a changed net: the finding is read again when a
      // changed track of that net comes within the distance of its nearest segment (stretch by stretch).
      for (const [y, lines] of moved) for (const x of victims.get(y)?.keys() || []) {
        if (xtN.has(x)) continue;
        const N = nets.get(x);
        let hit = !N;
        for (const T of N?.tracks?.values() || []) {
          if (hit) break;
          for (const list of T.xt || []) for (const c of list || []) {
            if (c.aggressor !== y) continue;
            const at = [(c.stretch.a[0] + c.stretch.b[0]) / 2, (c.stretch.a[1] + c.stretch.b[1]) / 2], t = segmentsOf(c.item, order, 0, [])[c.k];
            const r = t ? segDist(at, t.a, t.b).d + 1e-6 : Infinity;
            if (lines.some(p => p.some((q, k) => k > 0 && segDist(at, p[k - 1], q).d <= r))) { hit = true; break; }
          }
        }
        if (hit) xtN.add(x);
      }
      B.settle();
      for (const d of all) mark(d);
      // A Plane layer that turns solid, or stops being solid, or whose solid net changes, reads
      // differently as a whole. A Multi cutout reaches every Plane layer.
      if (layers.has("Multi")) for (const k of keys) if (typeOf.get(k) === "Plane") layers.add(k);
      for (const k of keys) if (typeOf.get(k) === "Plane" && (layers.has(k) || planes.get(k))) {
        if (planeOf(k, n => view.has(n)) !== planes.get(k)) return null;
      }
      if (JSON.stringify(S().get(doc, defs).layers) !== stackSig) return null;
      // Return copper that comes to a layer, or leaves it, moves the references of the layers around it.
      if (layers.size) {
        const now = S().referenceCopper([...pours.values()].flat(), [...fills.values()].flat(), POWER.test, doc.outline);
        if (now.size !== base.returnCopper.size || [...now].some(k => !base.returnCopper.has(k))) return null;
      }
      // The pairs follow the signals model, which a part can change.
      if (parts) {
        let gen = null;
        try { gen = globalThis.WaffleSignals?.index?.(doc, options.project)?.gen ?? null; } catch { gen = null; }
        if (gen == null || gen !== K.gen) {
          K.gen = gen;
          let p = [];
          try { p = globalThis.WaffleRules?.diffPairs?.(doc, {project: options.project}) || []; } catch { p = []; }
          if (JSON.stringify(p.map(x => [x.name, x.positive, x.negative])) !== JSON.stringify(facts.pairs.map(x => [x.name, x.positive, x.negative]))) return null;
        }
      }
      return {ret, pair: pairN, xt: xtN};
    }
    K.follow = (change, view) => {
      const sets = follow(change, view);
      if (!sets) { K.dead = true; nets.clear(); aggr.clear(); sugs.clear(); victims.clear(); }
      return sets;
    };
    // ---- one net, worked out where marked
    // (made out here: K.bc keeps it until the next pass, and with it what is in scope where it is made)
    const boardNetsOf = view => ({has: n => view.has(n) || pourNets.has(n)});
    K.net = function* (view, net) {
      let N = nets.get(net);
      if (N && N.result && !N.stale && !N.segs && !N.xks && !N.all) return N.result;
      if (!N) nets.set(net, N = fresh());
      const pair = pairOf.get(net), mate = pair?.mate, pc = K.pc ??= passCtx();
      const list = n => { const t = [], v = []; for (const i of view.netItems(n)) if (analysed(i, order) && i.net === n) t.push(i); else if (i.kind === "via" && Number.isFinite(i.x) && (i.net || "") === n) v.push(i); return {t, v}; };
      const own = list(net);
      // What is to be worked out: segments for their pieces (track → places, null for all), tracks
      // for their crosstalk, vias for their rows or their suggestion.
      const work = (X, tracks, vias) => {
        const seg = new Map(), xt = new Map(), via = new Set(), sug = new Set(), marked = new Set();
        for (const t of tracks) {
          const b = X.all | (X.stale?.get(t.id) || 0);
          if (b & SEG) seg.set(t, null); else if (X.segs?.has(t.id)) seg.set(t, X.segs.get(t.id));
          if (b & XT) xt.set(t, null); else if (X.xks?.has(t.id)) xt.set(t, X.xks.get(t.id));
        }
        for (const v of vias) { const b = X.all | (X.stale?.get(v.id) || 0); if (b & SUG) marked.add(v.id); if (b & VIA) via.add(v); else if (b & SUG) sug.add(v); }
        return {seg, xt, via, sug, marked};
      };
      const mine = work(N, own.t, own.v);
      // A track's references read its net's whole run on its layer (runOf): a run that changed (an edit of one of its
      // tracks, copper changed on a layer the run reads: follow), has every track of the net on that layer worked out.
      const runs = N.runs || NO_RUNS;
      for (const t of own.t) if (runs.has(t.layer)) mine.seg.set(t, null);
      // A pair is read from both nets: the partner's segments marked for their pieces are worked out too.
      let M = null, theirs = null, their = null;
      if (pair?.role === "P") {
        M = nets.get(mate);
        if (!M) nets.set(mate, M = fresh());
        theirs = list(mate);
        their = work(M, theirs.t, []);
      }
      const segsOfTrack = t => segmentsOf(t, order, 0, []);
      const holeOf = v => ({id: v.id, at: [v.x, v.y], r: (+v.diameter || .6) / 2});
      // Calls onHit(v) for each via in `vias` that touches any segment in `segLists` (Map values of segment arrays).
      const viasTouchingSegs = (vias, segLists, skip, onHit) => {
        if (!vias.length || !segLists.size) return;
        const flat = [];
        for (const ss of segLists.values()) for (let i = 0; i < ss.length; i++) flat.push(ss[i]);
        if (!flat.length) return;
        if (vias.length > 16 && flat.length > 16) {
          const grid = makeSegEndGrid(flat), cand = [];
          for (const v of vias) {
            if (skip && skip.has(v)) continue;
            const h = holeOf(v);
            grid(h.at, Math.max(RETURN_REACH, h.r) + 1e-3, cand);
            for (let i = 0; i < cand.length; i++) if (touching(h, flat[cand[i]])) { onHit(v); break; }
          }
          return;
        }
        for (const v of vias) {
          if (skip && skip.has(v)) continue;
          const h = holeOf(v);
          for (let i = 0; i < flat.length; i++) if (touching(h, flat[i])) { onHit(v); break; }
        }
      };
      // The vias whose rows read reworked pieces; a chain of partial vias is read as one.
      const pieceSegs = new Map(); // track → its segments to work out
      for (const [t, ks] of mine.seg) pieceSegs.set(t, segsOfTrack(t).filter(s => !ks || ks.has(s.k)));
      viasTouchingSegs(own.v, pieceSegs, mine.via, v => { mine.via.add(v); mine.sug.delete(v); });
      // A partial via is read with every partial via of its net it can join in a chain (hdiChains:
      // spans that meet, and within the staggered reach), found from it step by step. A net whose
      // partial vias pass hdiChains' limit, or come back under it, has every via read again.
      const spanOf = v => viaSpan(v, order, last, facts.regions), partials = own.v.filter(v => { const sp = spanOf(v); return !(sp[0] === 0 && sp[1] === last); });
      if (N.partials !== undefined && (N.partials > 400) !== (partials.length > 400)) for (const v of own.v) mine.via.add(v);
      if (partials.length <= 400) {
        const todo = partials.filter(v => mine.via.has(v)), joined = new Set(todo);
        while (todo.length) {
          const u = todo.pop(), su = spanOf(u), ru = (+u.diameter || .6) / 2;
          for (const w of partials) {
            if (joined.has(w)) continue;
            const sw = spanOf(w);
            if ((su[1] === sw[0] || sw[1] === su[0]) && Math.hypot(u.x - w.x, u.y - w.y) <= Math.max(STAGGER_REACH, ru + (+w.diameter || .6) / 2 + 1e-3)) { joined.add(w); todo.push(w); mine.via.add(w); }
          }
        }
      }
      for (const v of mine.via) mine.sug.delete(v);
      // The segments whose pieces the vias read.
      const feed = new Map();
      if (mine.via.size) {
        // (a segment a via reads has an end within viaReach of it)
        const hs = [...mine.via].map(holeOf);
        let hGrid = null, hBig = null, maxHR = 0;
        if (hs.length > 16) {
          const {boxGrid, safeCell} = globalThis.WaffleGeometry;
          hGrid = boxGrid(GRID); hBig = [];
          for (let i = 0; i < hs.length; i++) {
            const h = hs[i];
            if (h.r > maxHR) maxHR = h.r;
            if (Number.isFinite(h.at[0]) && Number.isFinite(h.at[1]) && safeCell(Math.floor(h.at[0] / GRID)) && safeCell(Math.floor(h.at[1] / GRID))) {
              hGrid.insert(i, h.at[0], h.at[1], h.at[0], h.at[1]);
            } else hBig.push(i);
          }
        }
        const touchesAny = s => {
          if (!hGrid) return hs.some(h => touching(h, s));
          const pad = Math.max(RETURN_REACH, maxHR + s.w / 2) + 1e-3;
          let hit = false;
          const check = i => { if (touching(hs[i], s)) { hit = true; return true; } };
          hGrid.query(s.a[0] - pad, s.a[1] - pad, s.a[0] + pad, s.a[1] + pad, check);
          if (!hit) hGrid.query(s.b[0] - pad, s.b[1] - pad, s.b[0] + pad, s.b[1] + pad, check);
          for (let j = 0; !hit && j < hBig.length; j++) check(hBig[j]);
          return hit;
        };
        for (const t of view.itemsIn(hs.map(h => around(h.at, viaReach(h.r, wide) + 1e-3)), i => analysed(i, order) && i.net === net, TRACKS)) for (const s of segsOfTrack(t)) if (touchesAny(s)) push(feed, t, s);
      }
      const theirSegs = new Map();
      if (their) for (const [t, ks] of their.seg) theirSegs.set(t, segsOfTrack(t).filter(s => !ks || ks.has(s.k)));
      // A context of some objects (those whose own lists a question reads: a net's segments, holes
      // and vias, the capacitors around a via), sorted into the board's order; the neighbour searches
      // read the kept board (B), as a context of the whole board would answer them. The rest is the
      // pass's (K.bc: the copper of each layer, the rules), made once a pass.
      function* local(extra, partials = null) {
        const items = [...new Set(extra)].sort((a, b) => view.rank(a) - view.rank(b));
        K.read += items.length;
        pace.t = now();
        B.rank = view.rank;
        const bc = K.bc ??= yield* buildContext(doc, defs, {...contextOptions(), items: [], skipCurrency: true, boardNets: boardNetsOf(view)}, null);
        const segs = [], byNet = new Map(), vias = [], holes = [], caps = [], viasByNet = new Map(), holesByNet = new Map();
        for (const i of items) {
          if (i.kind === "track") {
            if (!analysed(i, order)) continue;
            const from = segs.length;
            segmentsOf(i, order, 0, segs);
            for (let k = from; k < segs.length; k++) { segs[k].n = k; push(byNet, segs[k].net, segs[k]); }
            continue;
          }
          const hs = B.holes(i);
          if (hs) for (const h of hs) {
            if (h.via) { vias.push(h); push(viasByNet, h.net, h); }
            holes.push(h); push(holesByNet, h.net, h);
          }
          const c = capOf(i);
          if (c) caps.push(c);
        }
        // (netRun: a net's every segment, for its runs: runOf)
        const runSegs = new Map();
        const netRun = n => { let out = runSegs.get(n); if (out) return out; runSegs.set(n, out = []); for (const i of view.netItems(n)) if (analysed(i, order) && i.net === n) segmentsOf(i, order, 0, out); return out; };
        const RP = globalThis.WaffleReturnPath;
        const obstaclesNear = RP?.itemObstacles ? (p, r, visit) => {
          const nearItems = view.itemsIn([around(p, r + 2)], null, null, true);
          RP.itemObstacles(defs, nearItems, (ob, x0, y0, x1, y1) => {
            if (x1 >= p[0] - r && x0 <= p[0] + r && y1 >= p[1] - r && y0 <= p[1] + r) visit(ob);
          });
        } : undefined;
        return {...bc, segs, byNet, vias, holes, caps, capsNear: null, viasByNet, holesByNet, near: B.near, nearNet: B.nearNet, holesNear: B.holesNear, obstaclesNear, nets: new Map(), netRun, partials: partials && (n => partials.get(n))};
      }
      const holed = i => i.kind === "via" || i.kind === "part" || i.kind === "pad" && i.drill > 0;
      const track = i => analysed(i, order);
      const pieces = new Map();
      let ctx = null;
      const piecesOf = function* (s, h) { let p = pieces.get(s); if (!p) { p = yield* withLayers(ctx, () => analyzeSegment(ctx, s, h)); pieces.set(s, p); } if (due()) { yield; pace.t = now(); } return p; };
      const at = (c, n) => { const m = new Map(); for (const s of c.byNet.get(n) || []) m.set(s.id + "\u0001" + s.k, s); return m; };
      const segCount = t => segsOfTrack(t).length;
      if (pieceSegs.size || feed.size || theirSegs.size || mine.xt.size || mine.via.size) {
        // A segment's pieces read the copper (kept by layer), the holes of its own net and, on a pair,
        // the partner's segments around it; its crosstalk, the segments around it; a via's rows, the
        // holes within the return radius, the capacitors within the capacitor radius, the segments of
        // its net that touch it (a chain of partial vias: the net).
        const extra = [];
        if (pieceSegs.size || feed.size) for (const i of view.netItems(net)) if (holed(i)) extra.push(i);
        if (theirSegs.size) for (const i of view.netItems(mate)) if (holed(i)) extra.push(i);
        if (mine.via.size) {
          for (const v of mine.via) {
            const r = opts.capRadius;
            for (let x = Math.floor((v.x - r) / CAPCELL); x <= Math.floor((v.x + r) / CAPCELL); x++) for (let y = Math.floor((v.y - r) / CAPCELL); y <= Math.floor((v.y + r) / CAPCELL); y++)
              for (const c of caps.get(x * 73856093 ^ y * 19349663) || []) extra.push(c);
          }

        }
        extra.push(...pieceSegs.keys(), ...feed.keys(), ...theirSegs.keys(), ...mine.xt.keys(), ...mine.via);
        ctx = yield* local(extra, new Map([[net, partials.length]]));
        const segOf = at(ctx, net), holes = ctx.holesByNet.get(net) || [];
        // Each reworked segment: its pieces, events and runs.
        // (a segment worked out again replaces the pieces kept for it: kept), with the partner's below
        const kept = (X, s, p) => { const l = X.pcs?.get(s.id); if (l) l[s.k] = returnRun(p, refLists); return p; };
        for (const [t, ss] of pieceSegs) for (const x of ss) { const s = segOf.get(t.id + "\u0001" + x.k); if (s) putPieces(N, ctx, net, s, segCount(t), kept(N, s, yield* piecesOf(s, holes)), !!pair); }
        // Each changed track's crosstalk, read from its neighbours.
        for (const [t, ks] of mine.xt) for (const x of segsOfTrack(t)) { if (ks && !ks.has(x.k)) continue; const s = segOf.get(t.id + "\u0001" + x.k); if (!s) continue; if (due()) { yield; pace.t = now(); } putXt(N, net, s, segCount(t), contributions(ctx, s, net, mate)); }
        if (theirSegs.size) {
          const of = at(ctx, mate), mh = ctx.holesByNet.get(mate) || [];
          for (const [t, ss] of theirSegs) {
            for (const x of ss) { const s = of.get(t.id + "\u0001" + x.k); if (s) putPieces(M, ctx, mate, s, segCount(t), kept(M, s, yield* piecesOf(s, mh)), true); }
            const b = (M.stale?.get(t.id) || 0) & ~SEG;
            if (b) M.stale.set(t.id, b); else M.stale?.delete(t.id);
            M.segs?.delete(t.id);
          }
          // The partner's vias these segments touch read their pieces again when the partner is read.
          viasTouchingSegs(theirs.v, theirSegs, null, v => (M.stale ??= new Map()).set(v.id, (M.stale.get(v.id) || 0) | VIA));
          M.all &= ~SEG;
          if (M.segs && !M.segs.size) M.segs = null;
          M.result = null;
        }
        // Each via read again: the pieces of the segments it touches, then its rows.
        if (mine.via.size) {
          // (what the vias read of a segment they touch is kept with the net, N.pcs: track id → by place,
          // read again only where the segment is marked, as its events are)
          for (const [t, ss] of feed) {
            let l = N.pcs?.get(t.id);
            for (const x of ss) {
              const s = segOf.get(t.id + "\u0001" + x.k);
              if (!s) continue;
              const c = l?.[x.k];
              if (c && !pieces.has(s)) { pieces.set(s, c); continue; }
              const p = yield* piecesOf(s, holes);
              if (!l) (N.pcs ??= new Map()).set(t.id, l = []);
              l[x.k] = returnRun(p, refLists);
            }
          }
          const ids = new Set([...mine.via].map(v => v.id));
          const rows = returnPaths(ctx, net, pieces, ids).filter(used);
          // A missing-via row read again as it was keeps its suggestion, unless what is around the
          // via changed (a SUG mark: the via, a segment or a hole near its suggestion).
          const was = new Map();
          for (const id of ids) { if (!mine.marked.has(id) && sugs.has(id)) was.set(id, {rows: N.vias?.get(id), sug: sugs.get(id)}); N.vias?.delete(id); sugs.delete(id); }
          for (const r of rows) push(N.vias ??= new Map(), r.via, r);
          for (const v of mine.via) {
            const list = N.vias?.get(v.id);
            if (!list?.some(r => r.kind === "missing-via")) continue;
            const old = was.get(v.id), same = old && sameRows(old.rows, list);
            if (!same) { mine.sug.add(v); continue; }
            list.forEach((r, k) => { if (r.kind === "missing-via") r.sug = old.rows[k].sug; });
            sugs.set(v.id, old.sug);
          }
        }
      }
      // Each suggestion worked out again, in a context of the segments and holes around the via.
      const asking = [...mine.sug].filter(v => N.vias?.get(v.id)?.some(r => r.kind === "missing-via"));
      if (asking.length && options.suggest) {
        const sc = yield* local(asking);
        for (const v of asking) suggestFor(sc, N.vias.get(v.id));
      }
      // Done: the marks are cleared and the result put together from every object of the net.
      N.stale = null; N.segs = null; N.xks = null; N.runs = null; N.all = 0; N.partials = partials.length;
      const events = [], contrib = [], returns = [];
      for (const t of own.t) {
        const T = N.tracks?.get(t.id);
        if (T?.ev) for (const l of T.ev) if (l) for (const x of l) events.push(x);
        if (T?.xt) for (const l of T.xt) if (l) for (const x of l) contrib.push(x);
      }
      for (const v of own.v) { const rows = N.vias?.get(v.id); if (rows) for (const r of rows) returns.push(r); }
      const diff = pair?.role === "P" ? pairOf_(ctx || {...pc, nets: new Map()}, pair, N, M, own.t, theirs.t) : null;
      N.result = {events, returns, crosstalk: crosstalkOf(base, net, contrib), diff};
      return N.result;
    };
    // A net's segments in walking order (walk), as its tracks give them: the track of each (items)
    // and its place and direction (at: place * 2 + forward), with the net's length (summed in the
    // tracks' order) and the first segment's layer. Kept with the net (X.walk) while it has the
    // same tracks, in the same order, and none of them changed (X.gv). Tracks changed since (the
    // same, by id) are walked again from the places kept (rewalk), only their moved ends finding
    // theirs again. (walks counts the walks kept, walked again and made whole.)
    const walks = K.walks = {kept: 0, again: 0, whole: 0};
    function walkOf(X, tracks) {
      const W = X.walk;
      if (W && W.gv === X.gv && W.tracks.length === tracks.length && W.tracks.every((t, k) => t === tracks[k])) { walks.kept++; return W; }
      const same = W?.ex && W.tracks.length === tracks.length && W.tracks.every((t, k) => t.id === tracks[k].id), R = rewalk(same ? W : null, tracks);
      if (same) walks.again++; else walks.whole++;
      if (R) { R.gv = X.gv; return X.walk = R; }
      const segs = [];
      for (const t of tracks) segmentsOf(t, order, 0, segs);
      let len = 0;
      for (const x of segs) len += pm(x.len);
      const w = walk(segs), items = new Array(w.length), at = new Int32Array(w.length);
      for (let k = 0; k < w.length; k++) { items[k] = w[k].s.item; at[k] = w[k].s.k * 2 + (w[k].fwd ? 1 : 0); }
      return X.walk = {gv: X.gv, tracks: tracks.slice(), items, at, len, layer: segs[0]?.layer ?? null, ex: null};
    }
    // A pair's lengths and uncoupled runs (diffPairOf lite) from what each segment of its two nets
    // gave (its uncoupled pieces, X.tracks unc), along the nets' walks. Kept with the positive net
    // (P.diff) while both walks, every uncoupled piece (X.uv) and the pair's limit are the same.
    // With the same walks' order, a net's runs are read again only around the places of the tracks
    // changed since (X.uc), and its uncoupled length (whole pm) taken apart and put together by
    // the runs read again (pairs counts the runs kept, read again around changes and read whole).
    const pairs = K.pairs = {kept: 0, again: 0, whole: 0}, BREAKS = Object.freeze([BREAK]);
    const uncAt = (X, W, k) => X.tracks?.get(W.items[k].id)?.unc?.[W.at[k] >> 1] || BREAKS;
    const sameOrder = (A, B) => A === B || A.at.length === B.at.length && A.at.every((x, k) => x === B.at[k] && A.items[k].id === B.items[k].id);
    // The runs of one net from place k0 (no run going on there) to the first place at or past stop
    // where none goes on, or the end: each run, its first and last place (rs, re) and length in pm
    // (rn); u, the summed length; end, where it stopped.
    function runsFrom(X, W, role, k0, stop) {
      const out = {runs: [], rs: [], re: [], rn: [], u: 0, end: W.at.length}, its = W.items, at = W.at;
      let cur = null, cn = 0;
      for (let k = k0; k < its.length; k++) {
        if (k >= stop && !cur) { out.end = k; break; }
        const u = uncAt(X, W, k), fwd = (at[k] & 1) === 1, layer = its[k].layer || "Top";
        for (let j = 0; j < u.length; j++) {
          const x = u[fwd ? j : u.length - 1 - j];
          if (x.coupled === false) {
            const a = fwd ? x.a : x.b, b = fwd ? x.b : x.a, l = pm(x.len), r = out.runs.length - 1;
            if (cur && dist(cur.b, a) < 1e-3) { cur.b = b; cur.length = (cn += l) / PM; cur.points.push(b); out.re[r] = k; out.rn[r] = cn; }
            else { out.runs.push(cur = {role, a, b, length: (cn = l) / PM, points: [a, b], layer}); out.rs.push(k); out.re.push(k); out.rn.push(cn); }
            out.u += l;
          } else cur = null;
        }
      }
      return out;
    }
    // A net's runs (R, read before along the same walk's order) read again around the places of the
    // tracks in ids: from the place where no run goes on before the first of them to where none goes
    // on past the last (one place on, past a changed place's own end), the runs between replaced.
    function runsAgain(X, W, role, R, ids) {
      if (!ids?.size) return R;
      let lo = -1, hi = -1;
      for (let k = 0; k < W.items.length; k++) if (ids.has(W.items[k].id)) { if (lo < 0) lo = k; hi = k; }
      if (lo < 0) return R;
      const lastUnc = k => { const u = uncAt(X, W, k); return u[(W.at[k] & 1) === 1 ? u.length - 1 : 0].coupled === false; };
      while (lo > 0 && lastUnc(lo - 1)) lo--;
      const S = runsFrom(X, W, role, lo, hi + 2);
      let i0 = 0, i1;
      while (i0 < R.rs.length && R.rs[i0] < lo) i0++;
      for (i1 = i0; i1 < R.rs.length && R.rs[i1] < S.end; i1++);
      let u = R.u;
      for (let i = i0; i < i1; i++) u -= R.rn[i];
      const cat = f => R[f].slice(0, i0).concat(S[f], R[f].slice(i1));
      return {runs: cat("runs"), rs: cat("rs"), re: cat("re"), rn: cat("rn"), u: u + S.u, end: W.at.length};
    }
    function pairOf_(c, pair, P, M, ptracks, ntracks) {
      const p = c.pairs.find(x => x.name === pair.name);
      if (!p) return null;
      const wp = walkOf(P, ptracks), wn = walkOf(M, ntracks), T = targetFor(c, p.positive, wp.layer ?? wn.layer ?? "Top", null), D = P.diff, maxUnc = T.maxUncoupled;
      if (D && D.M === M && D.wp === wp && D.wn === wn && D.pu === P.uv && D.nu === M.uv && D.max === maxUnc) { pairs.kept++; return D.diff; }
      let R;
      if (D && D.M === M && D.max === maxUnc && P.uc !== ALL && M.uc !== ALL && sameOrder(D.wp, wp) && sameOrder(D.wn, wn)) { pairs.again++; R = [runsAgain(P, wp, "P", D.R[0], P.uc), runsAgain(M, wn, "N", D.R[1], M.uc)]; }
      else { pairs.whole++; R = [runsFrom(P, wp, "P", 0, Infinity), runsFrom(M, wn, "N", 0, Infinity)]; }
      P.uc = M.uc = null;
      const diff = pairFigures(c, p, wp.len, wn.len, R[0].u, R[1].u, maxUnc, R[0].runs.concat(R[1].runs));
      P.diff = {M, wp, wn, pu: P.uv, nu: M.uv, max: maxUnc, diff, R};
      return diff;
    }
    // A pair's kept sums (pm) by its positive net: the lengths and uncoupled lengths of P and N.
    K.pairSums = net => { const D = nets.get(net)?.diff; return D ? {lp: D.wp.len, ln: D.wn.len, uncP: D.R[0].u, uncN: D.R[1].u} : null; };
    // What it keeps (a test of its size: an analysis followed edit after edit keeps what one made
    // afresh keeps), and how many objects its contexts read since it started.
    K.stats = () => {
      let tracks = 0, vias = 0, results = 0, contributions = 0, links = 0, victimNets = 0;
      for (const N of nets.values()) {
        if (N.result) results++;
        vias += N.vias?.size || 0;
        for (const T of N.tracks?.values() || []) { tracks++; for (const l of T.xt || []) contributions += l?.length || 0; }
      }
      for (const v of aggr.values()) links += v.size;
      for (const m of victims.values()) victimNets += m.size;
      return {nets: nets.size, tracks, vias, results, contributions, sugs: sugs.size, aggressors: aggr.size, links, victimNets, caps: capAt.size, drawn: drawnAt.size, bigHoles: bigHoles.size, read: K.read};
    };
    // Fast O(1) memory estimate for WaffleHoldings (no board walk).
    K.bytes = () => {
      const bs = B.stats();
      return bs.cap * 16 + bs.entries * 4 + bs.cells * 24 + bs.tracks * 48 + bs.kept * 160 + nets.size * 8192 + aggr.size * 256 + sugs.size * 256;
    };
    K.drop = () => { K.dead = true; K.bc = null; K.pc = null; nets.clear(); aggr.clear(); sugs.clear(); victims.clear(); };
    // A net's result as kept, when it is current (no mark waits on it); null otherwise.
    K.result = net => { const N = nets.get(net); return N && N.result && !N.stale && !N.segs && !N.xks && !N.all ? N.result : null; };
    return K;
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
    return {document_id: doc.id, variant: Waffle.variants.nameOf(p), units: "mm", models: {impedance: "WaffleImpedance closed-form quasi-TEM (field-solver checked)", crosstalk: "estimate: Kb = (Cm/C + Lm/L)/4, NEXT = Kb·min(1, 2Lc/(v·Tr)); FEXT = Lc/(2v·Tr)·|Cm/C − Lm/L|"},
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
  function plot(n, doc = document, unit = "mm") {
    const NS = "http://www.w3.org/2000/svg", W = 360, Hh = 152, L = 38, R = 10, T = 10, B = 22;
    const svg = doc.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + Hh); svg.setAttribute("class", "si-plot"); svg.setAttribute("role", "img");
    const s = (tag, a, text) => { const x = doc.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) x.setAttribute(k, v); if (text != null) x.textContent = text; svg.append(x); return x; };
    const prof = n.profile.filter(p => p.z != null), len = Math.max(n.length, 1e-3);
    const U = Waffle.units, say = mm => U.format(mm, unit, unit === "mil" ? 1 : 2), length = n.unmodeled > 0 ? U.value(n.length - n.unmodeled, unit) + " of " + U.format(n.length, unit) : U.format(n.length, unit);
    const description = prof.length ? (n.zMin ?? "–") + " to " + (n.zMax ?? "–") + " Ω over " + length : "No impedance model";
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
    s("text", {x: L, y: Hh - 5, class: "si-axis"}, "0"); s("text", {x: W - R, y: Hh - 5, "text-anchor": "end", class: "si-axis"}, say(n.length));
    s("line", {x1: L, x2: L, y1: T, y2: Hh - B, class: "si-axis-line"}); s("line", {x1: L, x2: W - R, y1: Hh - B, y2: Hh - B, class: "si-axis-line"});
    for (const p of prof) s("line", {x1: X(p.d0), x2: X(p.d1), y1: Y(p.z), y2: Y(p.z), class: "si-step si-" + p.status}).append(Object.assign(doc.createElementNS(NS, "title"), {textContent: p.layer + " · " + p.z + " Ω · " + say(p.d0) + "–" + say(p.d1)}));
    return svg;
  }
  function open(host) {
    H = host || H;
    const doc = H.doc();
    if (doc?.kind !== "pcb") {
      const board = Waffle.currentBoard(H.project());
      if (!board) { H.info("Open a board layout for the signal integrity analysis."); return null; }
      H.selectDocument(board.id);
    }
    return globalThis.WaffleShell.openTool({
      id: "si",
      isCurrent: WaffleProjectSession.command(H, {live: true}).isCurrent,
      title: "Signal integrity",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 928, h: 620},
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
        const fmt = mm => mm == null ? "—" : U ? U.format(mm, unit, unit === "mil" ? 1 : 3) : r4(mm) + " mm", told = x => Waffle.units.told(x, "detail", unit);

        const statusBadge = el("span", "Analysing…", "ui-badge");
        const status = WaffleUIKit.statusLine("");
        status.setAttribute("aria-live", "polite");
        const summary = status.querySelector(".ui-status-text");
        sctx.setBadge(statusBadge);

        // Three toolbar bands: the SI physics, the impedance targets (and their fallback), the canvas overlays.
        const inputs = {};
        const makeField = (k, label, u, dv) => {
          const wrap = WaffleUIKit.field({type: "number", value: String(u === unit ? U.value(prefs[k] ?? dv, unit) : prefs[k] ?? dv), unit: u, label: label + " (" + u + ")", doc: tDoc()}), inp = wrap.querySelector("input");
          inp.step = "any"; inp.min = "0"; inp.dataset.numericUnit = u; inputs[k] = inp;
          inp.onchange = () => { prefs[k] = inp.value === "" ? null : u === unit ? U.toMm(+inp.value, unit) : +inp.value; savePrefs(prefs); refreshTargetBadges(); run(); };
          return WaffleUIKit.toolbarField(label, wrap);
        };
        // A band's caption beside what is not a field (text, badges, chips): the toolbar field's face, not a label.
        const captioned = (caption, ...content) => { const c = el("div", null, "ui-toolbar-field"); c.append(el("span", caption), ...content); return c; };
        const band = label => el("div", null, "ui-sheet-toolbar", {role: "toolbar", "aria-label": label});
        const physics = band("Analysis settings");
        physics.append(
          makeField("rise", "Rise time", "ns", .5),
          makeField("returnRadius", "Return via max", unit, 1),
          makeField("maxCrosstalk", "Crosstalk limit", "%", 5)
        );

        const targetsBar = band("Impedance targets");
        const targetsInfo = el("span", null, "si-targets-info");
        const fallbackRow = band("Fallback impedance targets"); fallbackRow.hidden = true;
        fallbackRow.append(
          makeField("target", "Z target", "Ω", ""),
          makeField("diffTarget", "Zdiff target", "Ω", ""),
          makeField("tolerance", "Tolerance", "%", 10)
        );
        const fallbackBtn = button("Fallback defaults…", () => {
          const openRow = fallbackRow.hidden;
          fallbackRow.hidden = !openRow;
          fallbackBtn.setAttribute("aria-expanded", String(openRow));
        }, "ui-button", "Default impedance targets for nets without a layer stack profile");
        fallbackBtn.dataset.variant = "quiet"; fallbackBtn.dataset.size = "sm"; fallbackBtn.setAttribute("aria-expanded", "false");
        const editStackBtn = button("Edit in layer stack manager…", () => { H.act?.("stackup"); }, "ui-button", "Configure impedance profiles in the layer stack manager");
        editStackBtn.dataset.variant = "quiet"; editStackBtn.dataset.size = "sm";
        targetsBar.append(captioned("Impedance targets", targetsInfo), el("span", null, "ui-toolbar-spacer"), fallbackBtn, editStackBtn);

        function refreshTargetBadges() {
          targetsInfo.replaceChildren();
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
            const z = inputs.target.value, zd = inputs.diffTarget.value, tol = inputs.tolerance.value || "10";
            if (z || zd) targetsInfo.append("No layer stack profiles, using fallback ", el("span", (z || "—") + " / " + (zd || "—") + " Ω ±" + tol + "\u00a0%", "ui-badge"));
            else targetsInfo.append("No layer stack profiles. Impedance is shown, not judged.");
          }
        }
        refreshTargetBadges();

        const overlaysBar = band("Overlays");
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
        overlaysBar.append(captioned("Overlays", chips));

        // Tab strip with live counts + keyboard roving tabindex.
        const tabs = el("div", null, "si-tabs ui-tabs", {"data-strip": "", role: "tablist", "aria-label": "Analysis results"});
        const TABS = [["nets", "Nets"], ["reference", "Reference"], ["return", "Return path"], ["crosstalk", "Crosstalk"], ["pairs", "Diff pairs"]];
        let tab = "nets", opened = null; // opened: the finding whose row was clicked, as a net can have many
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
        // A list-detail split: its panes keep their own insets (the table is flush in its pane, not in the tool).
        const workspace = el("div", null, "ui-split si-workspace");
        workspace.append(mainPane, detailPane);

        // Footer: Send to messages + Analyse selected net + summary on left; Analyse board on right.
        const footStart = el("div", null, "ui-split-foot-start");
        const footEnd = el("div", null, "ui-split-foot-end");
        const toMessages = button("Send to messages", () => {
          const M = globalThis.WaffleMessages;
          if (!M || !last) { H.info("Messages are not available."); return; }
          M.set("SI", last.violations.map(v => ({class: v.severity, source: "SI", text: v.title + ": " + told(v), document: H.project().documents.find(x => x.id === last.document_id)?.name || "", objectId: v.id, point: v.at})));
          M.show?.(H.messageContext?.());
        }, "ui-button", "List the SI findings in the Messages panel");
        toMessages.dataset.variant = "secondary";
        const analyseSelBtn = button("Analyse selected net", () => { const n = selectedNet(); if (n) quick(n); else H.info("Select a track or highlight a net first."); }, "ui-button");
        analyseSelBtn.dataset.variant = "secondary";
        const askAgent = button("Ask agent", () => WaffleNavCommon.askAgent(H, () => {
          const net = focusNet || selectedNet(), note = last && summary.textContent ? " (" + summary.textContent.trim() + ")" : "";
          return {prompt: "Review the Signal Integrity results" + (net ? " for @" + net : "") + note + " and explain any impedance, return-path, or crosstalk issues.", net, documentId: H.doc()?.id};
        }), "ui-button", "Ask the agent about this SI summary");
        askAgent.dataset.variant = "quiet";
        const analyseBtn = button("Analyse board", () => run(), "ui-button is-primary");
        analyseBtn.dataset.variant = "primary";
        footStart.append(toMessages, analyseSelBtn, askAgent, status);
        footEnd.append(analyseBtn);

        let sliceTimer = null;
        const offDoc = H?.on?.("document", () => {
          if (!isOpen) return;
          refreshTargetBadges();
          paint();
        });
        function opts() { const o = {project: H.project(), revision: H.revision()}; for (const k of Object.keys(inputs)) { const v = inputs[k].value; o[k] = v === "" ? null : k === "returnRadius" ? U.toMm(+v, unit) : +v; } return o; }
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
          summary.textContent = R.stats.nets + " net" + (R.stats.nets === 1 ? "" : "s") + " · " + R.stats.segments + (R.stats.segments === 1 ? " segment" : " segments") + (R.notes.length ? " · " + R.notes.join(" ") : "");
        }
        function quick(net) {
          H.putMoveBack();
          try {
            const ctx = context(H.doc(), H.defs(), opts()), n = analyzeNet(ctx, net);
            if (!last || last.document_id !== H.doc().id) last = summarize(ctx, [n], n.ms);
            else { last.nets = last.nets.filter(x => x.net !== net).concat(n); last = summarize(ctx, last.nets, last.stats.ms); }
            focusNet = net; opened = null;
            refreshTargetBadges();
            syncHeader(last, n.ms);
            paint(); H.invalidate();
          } catch (e) { summary.textContent = e.message; statusBadge.textContent = "Error"; statusBadge.dataset.tone = "danger"; }
        }
        function run() {
          if (sliceTimer) { clearTimeout(sliceTimer); sliceTimer = null; }
          const my = ++job, t0 = now();
          let it;
          H.putMoveBack();
          try { it = steps(H.doc(), H.defs(), opts()); } catch (e) { summary.textContent = e.message; return; }
          summary.textContent = "Analysing…"; statusBadge.textContent = "Running"; delete statusBadge.dataset.tone;
          const slice = () => {
            sliceTimer = null;
            if (!isOpen || my !== job) return;
            const t = now();
            let r = it.next();
            while (!r.done && now() - t < 12) r = it.next();
            if (!r.done) { summary.textContent = "Analysing… " + r.value.done + " / " + r.value.total + (r.value.total === 1 ? " net" : " nets"); sliceTimer = setTimeout(slice, 0); return; }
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
            eb.append(el("p", emptyMsg[0], "ui-empty-title"), el("p", emptyMsg[1]));
            ew.append(eb); return ew;
          }
          const labels = cols.map(c => Array.isArray(c) ? c[0] : c);
          const wrap = WaffleUIKit.analysisTable(labels, rows.slice(0, 2000), row => {
            const tr = el("tr", null, "si-row si-" + (row.status || "ok"), row.selected ? {"aria-selected": "true"} : null); tr.tabIndex = 0;
            for (const v of row.cells) tr.append(v?.nodeType === 1 ? v : el("td", v == null ? "—" : String(v)));
            // Only the mark moves, so the list stays as it is scrolled.
            tr.onclick = () => {
              opened = row.of; onRow(row.of);
              tr.parentElement.querySelector("[aria-selected]")?.removeAttribute("aria-selected"); tr.setAttribute("aria-selected", "true");
              paintDetail(last);
            };
            tr.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); tr.click(); tr.focus(); } }; // the board took the focus with the selection
            return tr;
          }, {wrapClass: "si-table-wrap", tableClass: "ui-table si-table", labelledBy: tabButtons[tab], doc: tDoc()});
          wrap.querySelector("table")?.setAttribute("data-flush", "");
          wrap.querySelectorAll("thead th").forEach((th, i) => { if (Array.isArray(cols[i]) && cols[i][1] === "num") th.classList.add("is-number"); });
          return wrap;
        }
        const KIND_WORDS = {void: "Gap in the plane", partial: "Over the plane's edge", split: "Along a plane split", "split-crossing": "Crosses a plane split", "no-reference": "No reference plane",
          shared: "Same plane", via: "Stitching via", capacitor: "Stitching capacitor", "missing-via": "No stitching via", "net-change": "No stitching capacitor", "unassigned-plane": "Plane without a net"};
        const pct = v => v == null ? "—" : (v > 0 ? "+" : "") + v + " %";
        const numTd = v => el("td", v == null ? "—" : String(v), "is-number");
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
          // The net's name heads the detail with its badges; its profile is a section, its facts property rows.
          const badges = [];
          if (n.pair) { const pb = el("span", n.pair.name + " " + n.pair.role, "ui-badge"); pb.dataset.tone = "accent"; badges.push(pb); }
          const sb = el("span", ({ok: "OK", warn: "Check", fail: "Fail"})[n.status] || n.status, "ui-badge");
          sb.dataset.tone = n.status === "fail" ? "danger" : n.status === "warn" ? "warning" : "success";
          badges.push(sb);
          const modelled = n.profile.some(p => p.z != null);
          const profile = WaffleUIKit.section("Impedance profile" + (n.pair ? " (Zdiff)" : ""), {quiet: true},
            modelled ? plot(n, tDoc(), unit) : WaffleUIKit.empty({text: "No impedance model along this net."}));

          const metrics = el("div", null, "si-metrics");
          // A value with a state (the worst deviation against its tolerance) is a badge in that state's tone.
          const TONES = {fail: "danger", warn: "warning", ok: "success"};
          const mRow = (label, value, tone) => WaffleUIKit.propRow(label, tone ? WaffleUIKit.badge(value, TONES[tone]) : value);
          metrics.append(
            mRow("Impedance", n.zMin != null ? n.zMin + "–" + n.zMax + " Ω" : "No model"),
            mRow("Target", n.target ? n.target + " Ω ±" + n.tolerance + " %" + (n.profileName ? " (" + n.profileName + ")" : n.source === "given" ? " (fallback)" : "") : "None"),
            mRow("Worst Δ", pct(n.worstDev), n.worstDev != null ? (n.status === "fail" ? "fail" : n.status === "warn" ? "warn" : "ok") : null),
            mRow("Length", fmt(n.length) + (n.outside > 0 ? " · " + fmt(n.outside) + " outside" : "")),
            mRow("Findings", "Reference " + n.events.length + " · Return path " + n.counts.ret + " · Crosstalk " + n.counts.xt)
          );
          if (n.supply) metrics.append(mRow("Supply", n.supply.voltage + " V (" + n.supply.rule + ")"));

          detailPane.append(WaffleUIKit.section(n.net, {actions: badges}), profile, metrics);

          const wf = worstFindingFor(n, R);
          if (wf?.detail) {
            const tone = wf.severity === "Error" ? "danger" : "warning";
            const note = el("div", null, "ui-notice si-finding-note");
            note.dataset.tone = tone;
            const dot = el("span", null, "ui-dot", {"aria-hidden": "true"}); dot.dataset.tone = tone;
            const bodyTxt = el("div", null, "ui-notice-text");
            bodyTxt.append(el("p", (wf.title ? wf.title + ": " : "") + told(wf)));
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

          if (tab === "nets") mainPane.append(table(["Net", "Status", ["Length", "num"], ["Z min–max", "num"], ["Target", "num"], ["Worst Δ", "num"], ["Reference", "num"], ["Return path", "num"]],
            sortedNets(R).map(n => ({status: n.status, selected: n.net === focusNet, of: n,
              cells: [n.net + (n.pair ? " (" + n.pair.role + ")" : ""), statusPill(n.status), numTd(fmt(n.length)), numTd(n.zMin != null ? n.zMin + "–" + n.zMax + "\u00a0Ω" : "—"),
                numTd(n.target ? n.target + "\u00a0Ω ±" + n.tolerance + "\u00a0%" + (n.source === "given" ? "*" : "") : "—"),
                numTd(pct(n.worstDev)), numTd(n.events.length), numTd(n.counts.ret)]})),
            n => locate(n.results.keys().next().value?.id, null, n.net), ["No routed signal nets", "Route a signal net, then analyse the board again."]));
          if (tab === "reference") mainPane.append(table(["Net", "Kind", "Layer", "Reference", ["Length", "num"], "Detail"], R.events.map(e => ({status: e.kind === "partial" ? "warn" : "fail", selected: e === opened, of: e,
            cells: [e.net, KIND_WORDS[e.kind], e.layer, e.ref || "—", numTd(e.length != null ? fmt(e.length) : "—"), el("td", told(e), "si-detail-col")]})),
            e => locate(e.id, e.at, e.net), ["No gaps in the reference planes", "Every analysed track has an unbroken plane above or below it."]));
          if (tab === "return") mainPane.append(table(["Net", "Layers", "Kind", ["Distance", "num"], "By", "Status"], R.returns.map(x => ({status: x.status, selected: x === opened, of: x,
            cells: [x.net, x.from + " → " + x.to, KIND_WORDS[x.kind], numTd(x.distance != null ? fmt(x.distance) : "—"), x.kind === "capacitor" ? x.by : "—", statusPill(x.status)]})),
            x => locate(x.via, x.at, x.net), ["No layer changes to check", "No analysed net changes its reference plane at a via."]));
          if (tab === "crosstalk") mainPane.append(table(["Victim", "Aggressor", "Relation", ["Coupled", "num"], ["Min gap", "num"], ["NEXT (est.)", "num"], ["FEXT (est.)", "num"], "Status"], R.crosstalk.map(x => ({status: x.status, selected: x === opened, of: x,
            cells: [x.victim, x.aggressor, x.relation === "adjacent" ? "Adjacent layers" : "Same layer", numTd(fmt(x.length)), numTd(fmt(x.minGap)), numTd(x.nextPct + " %"), numTd(x.fextPct + " %"), statusPill(x.status)]})),
            x => locate(null, x.stretches[0]?.a, x.victim), ["No coupled tracks", "No analysed nets run side by side for long enough to couple."]));
          if (tab === "pairs") mainPane.append(table(["Pair", ["Length +", "num"], ["Length −", "num"], ["Skew", "num"], ["Delay skew", "num"], ["Uncoupled", "num"], "Status"], R.pairs.map(p => ({status: p.status, selected: p === opened, of: p,
            cells: [p.name, numTd(fmt(p.lengthP)), numTd(fmt(p.lengthN)), numTd(fmt(p.skew)), numTd(p.delaySkew + " ps"), numTd(fmt(p.uncoupled)), statusPill(p.status)]})),
            p => locate(null, p.runs[0]?.a, p.positive), ["No differential pairs", "Define a pair with Create from nets… in the Signals panel, then analyse the board again."]));
          if (tab === "crosstalk") mainPane.append(el("p", "Crosstalk estimate: Kb = (Cm/C + Lm/L)/4, NEXT = Kb·min(1, 2Lc/(v·Tr)), FEXT = Lc/(2v·Tr)·|Cm/C − Lm/L|. Broadside ±50 %.", "si-hint"));
          if (tab === "nets" && R.nets.some(n => n.source === "given")) mainPane.append(el("p", "* Fallback target (no layer stack impedance profile assigned to this net's rule).", "si-hint"));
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
        content.append(physics, targetsBar, fallbackRow, overlaysBar, tabs, workspace);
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
  if (typeof document !== "undefined") globalThis.WaffleNavCommon?.ready(install);

  function ibisBinding(def) {
    if (globalThis.WaffleLibraryStore?.readIbisModel) return globalThis.WaffleLibraryStore.readIbisModel(def);
    if (!def || typeof def !== "object") return null;
    if (def.ibisModel && typeof def.ibisModel === "object") return def.ibisModel;
    const si = (def.models || []).find(m => m && /^si$/i.test(m.type || ""));
    if (!si) return null;
    const p = si.parameters && typeof si.parameters === "object" ? si.parameters : {};
    return {file: p.file || si.dataFiles?.[0]?.entity || "", component: p.component || "", model: p.model || si.name || "", text: p.text || si.text || "", pinMap: si.pinMap || {}};
  }

  return Object.freeze({DEFAULTS, COLORS, COPPER, POWER, nominalRefs, run, runOf, solvePiece, regionPieces, segmentSpans, classifyReturn, refChain, hdiChains, makeCapQuery, capReader, context, contextSteps, analyzeNet, netSteps, analyze, steps, summarize, violations, walk, kb, broadside, crosstalk, copperIndex, planeNet, draw, headless, open, install, ibisBinding, kept, idTable, spots, walkPlaces, rewalk,
    state: () => ({result: last, open: isOpen, modes: [...modes], focus: focusNet})});
})();
