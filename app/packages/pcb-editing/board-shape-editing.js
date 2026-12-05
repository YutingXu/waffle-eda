"use strict";
// Board Shape dialogs and the explicit outline-edit tool share these operations.
globalThis.WaffleBoardShapeEditing = (() => {
  const geometry = globalThis.WaffleBoardShape;
  const {TOL, CORNERS, roundPoint: P, roundScalar: r6, pointAt: at, contourBounds, head,
    sweep, rect, circle:circleShape, contourLength, signedArea, bounds, scale, translate, arc, line, ends, tail,
    fromBulge, bulgeOf, angleOf, within, splitArc, arcThrough, orient, dedupe, polyArea, flattenContour, cornerCut, segLength, crossingProblem, misplacedCutouts} = geometry;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const D2R = Math.PI / 180;

  // Recognise a rectangle with sharp, rounded or chamfered corners.
  function analyze(shape) {
    if (!shape?.contour?.length) return null;
    const b = contourBounds(shape.contour), [x0, yt, x1, yb] = b, w = x1 - x0, h = yb - yt, eps = Math.max(1e-6, 1e-7 * Math.max(w, h));
    if (!(w > 0 && h > 0) || shape.contour.length > 8) return null;
    const corner = {bl: [x0, yb], br: [x1, yb], tr: [x1, yt], tl: [x0, yt]}, corners = {};
    const near = (p, q) => dist(p, q) <= eps;
    for (const k of CORNERS) {
      const p = corner[k];
      if (shape.contour.some(g => near(head(g), p))) { corners[k] = {style: "sharp", size: 0}; continue; }
      const a = shape.contour.find(g => g.kind === "arc" && Math.abs(Math.abs(sweep(g)) - 90) < 1e-6 && Math.abs(Math.abs(g.c[0] - p[0]) - g.r) <= eps && Math.abs(Math.abs(g.c[1] - p[1]) - g.r) <= eps && dist(g.c, p) < Math.hypot(w, h));
      if (a) { corners[k] = {style: "radius", size: r6(a.r)}; continue; }
      const l = shape.contour.find(g => g.kind === "line" && [g.a, g.b].every(q => (Math.abs(q[0] - p[0]) <= eps) !== (Math.abs(q[1] - p[1]) <= eps)) && Math.abs(Math.abs(g.a[0] - g.b[0]) - Math.abs(g.a[1] - g.b[1])) <= eps && dist(g.a, p) < Math.min(w, h) / 2 + eps);
      if (l) { corners[k] = {style: "chamfer", size: r6(Math.abs(l.a[0] - l.b[0]))}; continue; }
      return null;
    }
    const params = {x: r6(x0), y: r6(yb), width: r6(w), height: r6(h), corners};
    const test = rect(params);
    if (Math.abs(Math.abs(signedArea(test.contour)) - Math.abs(signedArea(shape.contour))) > 1e-6 * w * h + 1e-9 || Math.abs(contourLength(test.contour) - contourLength(shape.contour)) > 1e-6 * (w + h)) return null;
    return params;
  }
  // Recognise a circular contour made of 1-2 full-circle arcs.
  function analyzeCircle(contour) {
    const c = Array.isArray(contour) ? contour : contour?.contour;
    if (!Array.isArray(c) || c.length < 1 || c.length > 2) return null;
    if (!c.every(g => g?.kind === "arc" && g.r > 0)) return null;
    const r = c[0].r, ctr = c[0].c, ccw = c[0].ccw, eps = Math.max(1e-5, 1e-6 * r);
    if (c.length === 1) {
      if (Math.abs(Math.abs(sweep(c[0])) - 360) > 1e-3) return null;
      return {center: P(ctr), r: r6(r), diameter: r6(2 * r)};
    }
    if (c[1].ccw !== ccw || Math.abs(c[1].r - r) > eps || dist(c[1].c, ctr) > eps) return null;
    if (dist(tail(c[0]), head(c[1])) > eps || dist(tail(c[1]), head(c[0])) > eps) return null;
    if (Math.abs(Math.abs(sweep(c[0])) + Math.abs(sweep(c[1])) - 360) > 1e-3) return null;
    return {center: P(ctr), r: r6(r), diameter: r6(2 * r)};
  }
  // Edit dimensions. Rectangular boards rebuild parametrically; others scale
  // about their lower-left corner. Cutouts keep their place relative to the
  // lower-left corner when only the size changes and move with the board.
  // Corners of other boards go through roundCorners after scaling: corners
  // {all: spec} or [{ref ("all", {contour} or {contour, index}), style, size}].
  function resize(shape, o) {
    const b = bounds(shape), ll = [b[0], b[3]], w = b[2] - b[0], h = b[3] - b[1];
    const x = o.x ?? ll[0], y = o.y ?? ll[1], width = o.width ?? w, height = o.height ?? h;
    if (!(width > 0 && height > 0)) throw Error("Width and height must be positive.");
    const params = analyze(shape);
    let out;
    const all = o.corners?.all;
    let list = [];
    if (params && !Array.isArray(o.corners)) {
      out = rect({...params, x: ll[0], y: ll[1], width, height, corners: all ? {bl: all, br: all, tr: all, tl: all} : o.corners || params.corners});
      if (all) list = (shape.cutouts || []).map((_, i) => ({ref: {contour: i}, ...all}));
    } else {
      list = Array.isArray(o.corners) ? o.corners : all ? [{ref: "all", ...all}] : [];
      if (!list.length && o.corners && Object.values(o.corners).some(c => c && c.style !== "sharp")) throw Error("Corner names bl, br, tr and tl apply to rectangular boards only; give vertex references or all.");
      out = params ? rect({...params, x: ll[0], y: ll[1], width, height}) : scale(shape, width / w, height / h, ll);
    }
    // Unscaled cutouts keep their material islands; translate moves both.
    out = {...out, cutouts: shape.cutouts || []};
    if (shape.cutoutRegions) out.cutoutRegions = shape.cutoutRegions; else delete out.cutoutRegions;
    if (list.length) {
      const r = roundCornersEach(out, list);
      if (!(params && all) && !r.applied.length && r.skipped.some(s => !/sharp/.test(s.reason))) throw Error(r.skipped.find(s => !/sharp/.test(s.reason)).reason);
      out = r.shape;
    }
    out = translate(out, x - ll[0], y - ll[1]);
    return {...out, source: shape.source || "vertices"};
  }

  // ---------------------------------------------------------------------------
  // Wizard and standard form factors. Hole positions are measured from the
  // lower-left corner with Y up, as in the mechanical drawings.
  const PRESETS = [
    {id: "100x100", name: "100 × 100 mm", width: 100, height: 100, corners: 0, holes: {inset: 4, d: 3.2}},
    {id: "50x50", name: "50 × 50 mm", width: 50, height: 50, corners: 0, holes: {inset: 3.5, d: 3.2}},
    {id: "rpi-hat", name: "Raspberry Pi HAT (65 × 56.5)", width: 65, height: 56.5, corners: 3, holes: {d: 2.75, at: [[3.5, 3.5], [61.5, 3.5], [3.5, 52.5], [61.5, 52.5]]}, note: "M2.5 holes on a 58 × 49 mm pattern."},
    {id: "rpi-b", name: "Raspberry Pi 4/5 Model B (85 × 56)", width: 85, height: 56, corners: 3, holes: {d: 2.75, at: [[3.5, 3.5], [61.5, 3.5], [3.5, 52.5], [61.5, 52.5]]}},
    {id: "arduino-uno", name: "Arduino Uno shield (68.58 × 53.34)", width: 68.58, height: 53.34, corners: 0, holes: {d: 3.2, at: [[13.97, 2.54], [15.24, 50.8], [66.04, 7.62], [66.04, 35.56]]}, note: "Rectangular envelope; the Uno's angled edge near the headers is not drawn."},
    {id: "feather", name: "Adafruit Feather (50.8 × 22.86)", width: 50.8, height: 22.86, corners: 2.54, holes: {d: 2.5, at: [[2.54, 2.54], [48.26, 2.54], [2.54, 20.32], [48.26, 20.32]]}},
    {id: "eurocard", name: "Eurocard (160 × 100)", width: 160, height: 100, corners: 0, holes: {inset: 4, d: 3.2}},
    {id: "pcie-half", name: "PCIe half-length, full-height (167.65 × 111.15)", width: 167.65, height: 111.15, corners: 0, holes: null, note: "Card envelope only; add the edge-connector fingers and bracket notch from the PCI-SIG drawing."},
    {id: "pcie-lp", name: "PCIe low-profile (167.65 × 68.9)", width: 167.65, height: 68.9, corners: 0, holes: null, note: "Card envelope only; add the edge-connector fingers from the PCI-SIG drawing."},
    {id: "m2-2280", name: "M.2 2280 (22 × 80)", width: 22, height: 80, corners: 0, notch: 1.75, holes: null, note: "Semicircular mounting notch (R1.75) at the top edge; the connector key is not drawn."},
    {id: "m2-2242", name: "M.2 2242 (22 × 42)", width: 22, height: 42, corners: 0, notch: 1.75, holes: null, note: "Semicircular mounting notch (R1.75) at the top edge; the connector key is not drawn."}
  ];
  function wizard(o) {
    const x = +o.x || 0, y = +o.y || 0;
    let shape, holes = [], note = "";
    const cornerHoles = (w, h, inset, d) => [[inset, inset], [w - inset, inset], [inset, h - inset], [w - inset, h - inset]].map(p => ({x: x + p[0], y: y - p[1], d}));
    if (o.type === "circle") {
      const d = +o.diameter;
      shape = circleShape(d, [x + d / 2, y - d / 2]);
      if (o.holes) { const c = [x + d / 2, y - d / 2], rr = d / 2 - (+o.holeInset || 4), n = Math.max(2, Math.round(+o.holeCount || 4)); for (let i = 0; i < n; i++) { const a = (45 + 360 * i / n) * D2R; holes.push({x: c[0] + rr * Math.cos(a), y: c[1] - rr * Math.sin(a), d: +o.holeDiameter || 3.2}); } }
    } else if (o.type === "preset") {
      const p = PRESETS.find(q => q.id === o.preset);
      if (!p) throw Error("Unknown form factor.");
      const all = {style: p.corners ? "radius" : "sharp", size: p.corners};
      shape = rect({x, y, width: p.width, height: p.height, corners: {bl: all, br: all, tr: all, tl: all}});
      if (p.notch) {
        // Replace the top edge with a semicircular notch centred on it.
        const cx = x + p.width / 2, yt = y - p.height, r = p.notch;
        shape.contour = shape.contour.flatMap(g => g.kind === "line" && Math.abs(g.a[1] - yt) < 1e-9 && Math.abs(g.b[1] - yt) < 1e-9 ?
          [line(g.a, [cx + r, yt]), arc([cx, yt], r, 0, 180, false), line([cx - r, yt], g.b)] : [g]);
      }
      if (o.holes !== false && p.holes) holes = p.holes.at ? p.holes.at.map(q => ({x: x + q[0], y: y - q[1], d: o.holeDiameter || p.holes.d})) : cornerHoles(p.width, p.height, p.holes.inset, o.holeDiameter || p.holes.d);
      note = p.note || "";
    } else {
      const w = +o.width, h = +o.height, r = o.type === "rounded" ? +o.radius || 0 : 0;
      const c = {style: r > 0 ? "radius" : "sharp", size: r};
      shape = rect({x, y, width: w, height: h, corners: o.corners || {bl: c, br: c, tr: c, tl: c}});
      if (o.holes) holes = cornerHoles(w, h, +o.holeInset || Math.max(3, r || 0), +o.holeDiameter || 3.2);
    }
    if (!o.holes && o.type !== "preset") holes = [];
    shape.source = "wizard";
    return {shape, holes: holes.map(h => ({x: r6(h.x), y: r6(h.y), d: h.d})), note};
  }
  // Mounting holes as pads: non-plated (pad = drill) unless a pad size is set.
  function holeItems(holes, opt = {}) {
    const id = globalThis.Waffle?.id || (() => "h" + Math.random().toString(36).slice(2));
    return holes.map(h => {
      const pad = opt.pad > h.d ? opt.pad : h.d;
      const item = {id: id(), kind: "pad", x: h.x, y: h.y, w: pad, h: pad, drill: h.d, shape: "round", layer: "Multi", number: "", net: opt.net || ""};
      if (!(opt.pad > h.d)) item.plated = false;
      return item;
    });
  }

  // ---------------------------------------------------------------------------
  // Vertex editing. ref = {contour: -1 (outer) | cutout index, index: k};
  // vertex k is the start of segment k. All functions return a new shape.
  function contourAt(shape, ref) { const c = ref.contour == null || ref.contour < 0 ? shape.contour : shape.cutouts?.[ref.contour]; if (!c) throw Error("No such contour."); return c; }
  function withContour(shape, ref, c) {
    if (ref.contour == null || ref.contour < 0) return {...shape, contour: c};
    const cut = shape.cutouts.slice(); cut[ref.contour] = c; return {...shape, cutouts: cut};
  }
  function rebuild(g, a, b) { return g.kind === "arc" ? fromBulge(a, b, bulgeOf(g)) : line(a, b); }
  function vertices(shape) {
    const out = [];
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => c.forEach((g, k) => {
      const [a, b] = ends(g);
      out.push({ref: {contour: ci - 1, index: k}, at: P(a), type: "vertex"});
      out.push({ref: {contour: ci - 1, index: k}, at: P(g.kind === "arc" ? at(g.c, g.r, g.start + sweep(g) / 2) : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), type: "mid", kind: g.kind});
    }));
    return out;
  }
  function moveVertex(shape, ref, p) {
    const c = contourAt(shape, ref).slice(), n = c.length, k = ref.index, j = (k - 1 + n) % n;
    if (!(k >= 0 && k < n)) throw Error("No such vertex.");
    c[k] = rebuild(c[k], p, tail(c[k]));
    c[j] = rebuild(c[j], j === k ? p : head(c[j]), p);
    return withContour(shape, ref, c);
  }
  // Round or chamfer corners of any contour. refs: "all" (every contour), one
  // ref or a list, all naming vertices of the shape as given; a ref without an
  // index means every vertex of that contour. spec: {style: "radius" | "chamfer" |
  // "sharp", size}. Only corners where two lines meet are cut, concave ones too;
  // zero-length segments are dropped first (a ref on one names the next vertex).
  // Neighbours never overlap: on a shared edge each takes at most half, or what
  // the other leaves. A line meeting an arc tangentially is already smooth; any
  // other corner on an arc is refused. Corners are cut one at a time and the shape
  // must stay simple (crossingProblem, misplacedCutouts): a cut that would break it
  // is made as large as still fits (listed in reduced) or skipped. "sharp" cannot
  // undo a cut (the shape keeps no history), so it changes nothing.
  // Returns {shape, applied:[ref], skipped:[{ref, reason}], reduced:[{ref, size, reason}]}.
  function cornerRefs(shape, refs) {
    const want = new Map();
    const list = refs === "all" ? [shape.contour, ...(shape.cutouts || [])].map((_, i) => ({contour: i - 1})) : Array.isArray(refs) ? refs : [refs];
    for (const r of list) {
      const ci = r?.contour == null || r.contour < 0 ? -1 : r.contour, n = contourAt(shape, {contour: ci}).length;
      if (r?.index != null && !(Number.isInteger(r.index) && r.index >= 0 && r.index < n)) throw Error("No such vertex.");
      if (!want.has(ci)) want.set(ci, new Set());
      for (let k = 0; k < n; k++) if (r?.index == null || r.index === k) want.get(ci).add(k);
    }
    return want;
  }
  function roundCorners(shape, refs, spec = {}) {
    const style = spec.style || "sharp", size = +spec.size;
    if (!["radius", "chamfer", "sharp"].includes(style)) throw Error("Corner style is radius, chamfer or sharp.");
    if (style !== "sharp" && !(size > 0 && size < 1e6)) throw Error("Give the corner size in mm, above zero.");
    const want = cornerRefs(shape, refs), applied = [], skipped = [], reduced = [];
    const dir = (g, end) => { if (g.kind === "line") { const l = dist(g.a, g.b) || 1; return [(g.b[0] - g.a[0]) / l, (g.b[1] - g.a[1]) / l]; } const a = (end ? g.end : g.start) * D2R, s = g.ccw ? 1 : -1; return [-s * Math.sin(a), -s * Math.cos(a)]; };
    const misplaced = new Set(misplacedCutouts(shape));
    let out = shape;
    for (const [ci, set] of want) {
      // Without zero-length segments; idx maps a clean index back to the shape's.
      const given = contourAt(shape, {contour: ci}), idx = [], c = [];
      given.forEach((g, k) => { if (segLength(g) > 1e-9) { idx.push(k); c.push(g); } });
      const n = c.length, wanted = new Map(), cuts = new Map(), clean = k => { for (let j = 0; j < given.length; j++) { const i = idx.indexOf((k + j) % given.length); if (i >= 0) return i; } return -1; };
      const ref = k => ({contour: ci, index: idx[k]}), skip = (k, reason) => skipped.push({ref: ref(k), reason});
      for (const k of [...new Set([...set].map(clean))].filter(k => k >= 0).sort((x, y) => x - y)) {
        const g0 = c[(k - 1 + n) % n], g1 = c[k];
        if (style === "sharp") { skip(k, "A sharp corner is left as it is; a cut corner cannot be restored."); continue; }
        if (g0.kind !== "line" || g1.kind !== "line" || n < 3) {
          const u = dir(g0, true), v = dir(g1, false);
          skip(k, Math.abs(u[0] * v[1] - u[1] * v[0]) < 1e-4 && u[0] * v[0] + u[1] * v[1] > 0 ? "The corner is already smooth: a line meets an arc tangentially." : "Only a corner where two straight edges meet can be rounded or chamfered.");
          continue;
        }
        const g = cornerCut(g0.a, g1.a, g1.b, size, {style, limit: Infinity});
        if (g) wanted.set(k, g.t); else skip(k, "The edges meet in a straight line or fold back.");
      }
      // Each corner's room on an edge: all of it, or what the neighbour leaves (at least half).
      const room = (L, j) => wanted.has(j) ? L - Math.min(wanted.get(j), L / 2) : L;
      const limit = k => Math.min(room(dist(c[(k - 1 + n) % n].a, c[k].a), (k - 1 + n) % n), room(dist(c[k].a, c[k].b), (k + 1) % n));
      const cutAt = (k, s) => { const g = cornerCut(c[(k - 1 + n) % n].a, c[k].a, c[k].b, s, {style, limit: limit(k)}); return g && g.t > 1e-6 ? {...g, seg: g.style === "chamfer" ? line(g.T1, g.T2) : arc(g.C, g.r, g.start, g.end, g.ccw)} : null; };
      const build = cut => {
        const next = [];
        for (let i = 0; i < n; i++) {
          const g = c[i], s = cut.get(i), e = cut.get((i + 1) % n);
          if (s) next.push(s.seg);
          if (g.kind !== "line") { next.push(g); continue; }
          const a = s ? s.T2 : g.a, b = e ? e.T1 : g.b;
          if (dist(a, b) > 1e-6) next.push(line(a, b));
        }
        return next;
      };
      // One corner at a time against the shape cut so far; the shape must stay simple.
      const problem = (k, g) => {
        const t = withContour(out, {contour: ci}, build(new Map(cuts).set(k, g)));
        return crossingProblem(t, [g.seg]) || (misplacedCutouts(t).some(i => !misplaced.has(i)) ? "A cutout would end up outside the board or inside another cutout." : null);
      };
      for (const k of wanted.keys()) {
        const g = cutAt(k, size), why = g ? problem(k, g) : "There is no room on the edges for this corner.";
        if (!why) { cuts.set(k, g); continue; }
        if (!g) { skip(k, why); continue; }
        // As large as still fits.
        let lo = 0, hi = size, best = null;
        for (let i = 0; i < 20; i++) { const m = (lo + hi) / 2, h = cutAt(k, m); if (h && !problem(k, h)) { lo = m; best = h; } else hi = m; }
        if (best && lo >= Math.min(1e-3, size / 2)) { cuts.set(k, best); reduced.push({ref: ref(k), size: r6(lo), reason: why}); }
        else skip(k, why);
      }
      if (!cuts.size) continue;
      for (const k of cuts.keys()) applied.push(ref(k));
      out = withContour(out, {contour: ci}, build(cuts));
    }
    return {shape: out, applied, skipped, reduced};
  }
  // Several requests [{ref, style, size}], every ref naming corners of the shape as
  // given, applied in order; a corner an earlier request cut is skipped. Refs in the
  // result are the given shape's.
  function roundCornersEach(shape, items) {
    const contours = s => [s.contour, ...(s.cutouts || [])], applied = [], skipped = [], reduced = [];
    const plans = items.map(it => [...cornerRefs(shape, it.ref ?? "all")].flatMap(([ci, set]) => [...set].map(index => ({ref: {contour: ci, index}, p: head(contours(shape)[ci + 1][index])}))));
    let out = shape;
    items.forEach((it, n) => {
      const back = new Map(), refs = [], key = x => x.contour + ":" + x.index;
      for (const {ref, p} of plans[n]) {
        const index = contours(out)[ref.contour + 1].findIndex(g => dist(head(g), p) < 1e-6);
        if (index < 0) { skipped.push({ref, reason: "An earlier request already cut this corner."}); continue; }
        refs.push({contour: ref.contour, index});
        if (!back.has(key(refs.at(-1)))) back.set(key(refs.at(-1)), ref);
      }
      const r = roundCorners(out, refs, it), map = x => back.get(key(x)) || x;
      applied.push(...r.applied.map(map));
      skipped.push(...r.skipped.map(x => ({...x, ref: map(x.ref)})));
      reduced.push(...r.reduced.map(x => ({...x, ref: map(x.ref)})));
      out = r.shape;
    });
    return {shape: out, applied, skipped, reduced};
  }
  // One corner (ref {contour, index}); throws the reason when it cannot be cut.
  function roundCorner(shape, ref, spec) {
    if (ref?.index == null) throw Error("No such vertex.");
    const r = roundCorners(shape, [ref], spec);
    if (r.skipped.length && spec?.style !== "sharp") throw Error(r.skipped[0].reason);
    return r.shape;
  }
  function insertVertex(shape, ref, p) {
    const c = contourAt(shape, ref).slice(), g = c[ref.index];
    if (!g) throw Error("No such edge.");
    let parts;
    if (g.kind === "arc") {
      const a = angleOf(g.c, p);
      parts = within(g, a) ? splitArc(g, [a]) : [g];
      if (parts.length < 2) throw Error("The point is not on the arc.");
      parts = parts.map(q => arc(q.c, q.r, q.start, q.end, q.ccw));
    } else parts = [line(g.a, p), line(p, g.b)];
    c.splice(ref.index, 1, ...parts);
    return withContour(shape, ref, c);
  }
  function deleteVertex(shape, ref) {
    const c = contourAt(shape, ref).slice(), n = c.length, k = ref.index, j = (k - 1 + n) % n;
    if (n <= 2 || n === 3 && c.every(g => g.kind === "line")) throw Error("A contour needs at least three vertices.");
    const merged = line(head(c[j]), tail(c[k]));
    if (k === 0) { c.splice(0, 1); c[c.length - 1] = merged; } else c.splice(j, 2, merged);
    return withContour(shape, ref, c);
  }
  // opts: {through:[x,y]} | {bulge} | {radius, large}
  function convertToArc(shape, ref, o = {}) {
    const c = contourAt(shape, ref).slice(), g = c[ref.index];
    if (!g) throw Error("No such edge.");
    const [a, b] = ends(g);
    let s;
    if (o.through) s = arcThrough(a, o.through, b);
    else if (o.radius) {
      const d = dist(a, b), r = Math.max(+o.radius, d / 2), half = Math.asin(Math.min(1, d / (2 * r))) * 2;
      const w = o.large ? 2 * Math.PI - half : half;
      s = fromBulge(a, b, Math.tan(w / 4) * (o.ccw === false ? -1 : 1));
    } else s = fromBulge(a, b, o.bulge ?? Math.tan(Math.PI / 8));
    c[ref.index] = s;
    return withContour(shape, ref, c);
  }
  function convertToLine(shape, ref) {
    const c = contourAt(shape, ref).slice(), g = c[ref.index];
    const [a, b] = ends(g);
    if (dist(a, b) < 1e-9) throw Error("A full circle cannot become a line.");
    c[ref.index] = line(a, b);
    return withContour(shape, ref, c);
  }
  function addCutout(shape, contour) { return {...shape, cutouts: [...(shape.cutouts || []), orient(contour, false)]}; }
  function replaceCutout(shape, i, contour) {
    if (!shape?.cutouts || !Number.isInteger(i) || i < 0 || i >= shape.cutouts.length) throw Error("No such cutout.");
    const cutouts = shape.cutouts.slice();
    cutouts[i] = orient(contour, false);
    const result = {...shape, cutouts};
    if (shape.cutoutRegions) {
      const extra = Object.fromEntries(Object.entries(shape.cutoutRegions).filter(([k]) => +k !== i));
      if (Object.keys(extra).length) result.cutoutRegions = extra;
      else delete result.cutoutRegions;
    }
    return result;
  }
  function removeCutout(shape, i) {
    const result={...shape,cutouts:(shape.cutouts||[]).filter((_,k)=>k!==i)};
    if (shape.cutoutRegions) {
      const extra=Object.fromEntries(Object.entries(shape.cutoutRegions).filter(([k])=>+k!==i).map(([k,r])=>[+k>i?+k-1:k,r]));
      if (Object.keys(extra).length) result.cutoutRegions=extra;
      else delete result.cutoutRegions;
    }
    return result;
  }
  // Check whether adding (ignoreIndex < 0) or replacing cutout `ignoreIndex` with
  // `contour` keeps the board valid. Tolerates pre-existing misplaced cutouts elsewhere.
  function cutoutProblem(shape, contour, ignoreIndex = -1) {
    if (!shape?.contour?.length) return "The board has no outline.";
    if (!Array.isArray(contour) || !contour.length) return "The cutout encloses no area.";
    const cutCount = (shape.cutouts || []).length;
    const replacing = Number.isInteger(ignoreIndex) && ignoreIndex >= 0 && ignoreIndex < cutCount;
    const preMisplaced = new Set(misplacedCutouts(shape));
    if (replacing) preMisplaced.delete(ignoreIndex);
    const next = replacing ? replaceCutout(shape, ignoreIndex, contour) : addCutout(shape, contour);
    const targetIdx = replacing ? ignoreIndex : cutCount;
    const cross = crossingProblem(next, next.cutouts[targetIdx]);
    if (cross) return cross;
    if (!(Math.abs(signedArea(contour)) >= 1e-9)) return "The cutout encloses no area.";
    const bad = misplacedCutouts(next);
    if (bad.includes(targetIdx)) return "The cutout must lie inside the board outline and outside other cutouts.";
    if (bad.some(i => !preMisplaced.has(i))) return "The cutout would enclose another cutout.";
    return null;
  }

  // Offset a polygon by d (positive grows it): round joins on the outer side,
  // mitred joins inside. Self-intersections from large inward offsets are not
  // removed. Returns a new polygon.
  function offset(points, d, tol = TOL) {
    const q = dedupe(points, true);
    if (q.length < 3 || !d) return q.map(P);
    const n = q.length, sgn = polyArea(q) > 0 ? 1 : -1, r = Math.abs(d), out = [];
    const nrm = (a, b) => { const l = dist(a, b) || 1, ux = (b[0] - a[0]) / l, uy = (b[1] - a[1]) / l; return [sgn * uy, -sgn * ux]; };
    const N = q.map((p, i) => nrm(p, q[(i + 1) % n]));
    const {project, arcEdge} = WaffleGeometryCurves, limits = {legacyRadians: true, maxStep: tol < r ? 180 : 90};
    for (let i = 0; i < n; i++) {
      const p = q[i], n0 = N[(i - 1 + n) % n], n1 = N[i];
      const turn = n0[0] * n1[1] - n0[1] * n1[0];
      const a0 = [p[0] + n0[0] * d, p[1] + n0[1] * d], a1 = [p[0] + n1[0] * d, p[1] + n1[1] * d];
      const outward = (sgn * turn > 0) === (d > 0);
      if (dist(a0, a1) < 1e-9) { out.push(P(a1)); continue; }
      if (outward) {
        // Round join around p from a0 to a1.
        const start = Math.atan2(a0[1] - p[1], a0[0] - p[0]);
        let turn = Math.atan2(a1[1] - p[1], a1[0] - p[0]) - start;
        if (turn > Math.PI) turn -= 2 * Math.PI; else if (turn < -Math.PI) turn += 2 * Math.PI;
        out.push(...project([arcEdge({c: p, r, start: -start}, -turn)], tol, limits).map(P));
      } else {
        // Mitre: intersect the two offset edges.
        const pPrev = q[(i - 1 + n) % n], pNext = q[(i + 1) % n];
        const b0 = [pPrev[0] + n0[0] * d, pPrev[1] + n0[1] * d], b1 = [pNext[0] + n1[0] * d, pNext[1] + n1[1] * d];
        const x = intersect(b0, a0, a1, b1);
        out.push(P(x || a1));
      }
    }
    return dedupe(out, true);
  }
  function intersect(p1, p2, p3, p4) {
    const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]);
    if (Math.abs(d) < 1e-12) return null;
    const t = ((p1[0] - p3[0]) * (p3[1] - p4[1]) - (p1[1] - p3[1]) * (p3[0] - p4[0])) / d;
    return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])];
  }
  // Keep-out ring inside the board edge: [outer polygon, inner polygon].
  function keepoutRing(shape, width) {
    const o = flattenContour(shape.contour);
    return [o, offset(o, -Math.abs(width))];
  }

  return Object.assign(geometry, { PRESETS, analyze, analyzeCircle, resize, wizard, holeItems, vertices, moveVertex, roundCorner, roundCorners, roundCornersEach,
    insertVertex, deleteVertex, convertToArc, convertToLine, addCutout, replaceCutout, removeCutout, cutoutProblem, offset, keepoutRing});
})();
