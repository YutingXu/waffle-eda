"use strict";

if (!globalThis.WafflePCBText && typeof require === "function") require("./pcb-text.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("./pcb-appearance.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// PCB place and draw tools (Altium's Place menu on boards): free Pad (P P), Fill (P F),
// Solid Region (P R), Keepouts (P K T/A/F/R), Line (P L), Arcs (P A centre, P E edge,
// P N three-point), Dimensions (P D L/G/R/A), Polygon Pour by vertices (P G), polygon and
// region vertex editing on the canvas, board outline vertex editing (D S E), rooms (Place
// Rectangular / Polygonal Room and room vertex editing, through WaffleRooms) and Measure
// Primitives / Measure Selected (Ctrl+Shift+M). Units are mm, Y down.
//
// This file is DOM-free: item builders (plans), arc and dimension geometry, edge-to-edge
// measurement, keep-out violations and vertex edit operations. MCP, extensions and tests
// use these directly. The tools in the editor are pcb-draw-ui.js (WafflePCBDrawUI).
//
// Object model (no new item kinds; every consumer already reads these):
//   pad       {kind:"pad", x, y, w, h, shape, layer, drill, plated, net, angle, number}
//   fill      {kind:"graphic", layer, points:rect, fill:true, closed:true, width:0, net, fillRect:true}
//   region    {kind:"graphic", layer, points, fill:true, closed:true, width:0, net}
//   keepout   graphic on layer "Keepout" (all layers), or on one copper layer with keepout:true
//   line/arc  {kind:"graphic", layer, points, width}; arc holds exact circular geometry in Board Shape coordinates
//   dimension {kind:"graphic", layer, points:[defining points], width, dimension:{type, ...}}
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
globalThis.WafflePCBDraw = (() => {
  const A = () => globalThis.Waffle;
  const D2R = Math.PI / 180, EPS = 1e-9;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const P = p => [r6(p[0]), r6(p[1])];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const mod = (x, m) => ((x % m) + m) % m;
  const angleOf = (c, p) => Math.atan2(p[1] - c[1], p[0] - c[0]) / D2R;
  const unit = v => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
  const newId = () => A()?.id?.() || "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const COPPER = /^(Top|Bottom|Inner \d+)$/;
  const isCopper = l => COPPER.test(l || "");
  const KEEPOUT = "Keepout";

  // ------------------------------------------------------------------ arcs
  // Model angles in degrees, Y down: a positive sweep turns clockwise on screen.
  function projectedArc(center, r, start, sweep, options = {}) {
    const step = options.step || 5;
    if (!r) return Array.from({length: 1 + Math.max(2, Math.ceil(Math.abs(sweep) / step))}, () => P(center));
    const edge = {kind: "arc", center, radius: Math.abs(r), start: -start + (r < 0 ? 180 : 0), sweep: -sweep};
    const points = WaffleGeometryCurves.project([edge], .005, {minSegments: 2, minStep: step, maxStep: step});
    if (points.length === 1) points.push(points[0], points[0]);
    return points.map(P);
  }
  // Altium "Arc (Center)": centre, start (radius), end; counter-clockwise on screen unless cw.
  function arcFromCenter(c, s, e, cw = false) {
    const r = dist(c, s), a1 = angleOf(c, s), a2 = angleOf(c, e);
    let sweep = cw ? mod(a2 - a1, 360) : -mod(a1 - a2, 360);
    if (Math.abs(sweep) < EPS) sweep = cw ? 360 : -360;
    return {c: P(c), r, start: a1, sweep};
  }
  // Altium "Arc (Edge)": a quarter arc between two points; flip picks the other side.
  function arcFromEdge(a, b, flip = false) {
    const chord = dist(a, b); if (chord < EPS) return null;
    const u = unit([b[0] - a[0], b[1] - a[1]]), n = flip ? [-u[1], u[0]] : [u[1], -u[0]], m = mid(a, b);
    const c = [m[0] + n[0] * chord / 2, m[1] + n[1] * chord / 2], start = angleOf(c, a);
    return {c: P(c), r: chord / Math.SQRT2, start, sweep: mod(angleOf(c, b) - start + 180, 360) - 180};
  }
  function circumcenter(a, b, c) {
    const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(d) < 1e-12) return null;
    const A2 = a[0] ** 2 + a[1] ** 2, B2 = b[0] ** 2 + b[1] ** 2, C2 = c[0] ** 2 + c[1] ** 2;
    return [(A2 * (b[1] - c[1]) + B2 * (c[1] - a[1]) + C2 * (a[1] - b[1])) / d, (A2 * (c[0] - b[0]) + B2 * (a[0] - c[0]) + C2 * (b[0] - a[0])) / d];
  }
  // Arc from a through m to b.
  function arcThrough(a, m, b) {
    const c = circumcenter(a, m, b); if (!c) return null;
    const start = angleOf(c, a), s1 = mod(angleOf(c, b) - start, 360), sm = mod(angleOf(c, m) - start, 360);
    return {c: P(c), r: dist(c, a), start, sweep: sm < s1 ? s1 : s1 - 360};
  }
  // Circle fitted to a tessellated arc (null when the points are not on one circle).
  function arcFit(points, tol = 0.002) {
    if (!Array.isArray(points) || points.length < 3) return null;
    const n = points.length, closed = n >= 4 && dist(points[0], points.at(-1)) < EPS;
    // A full circle starts and ends on the same point: fit through thirds instead.
    const s = closed ? arcThrough(points[0], points[Math.floor(n / 3)], points[Math.floor(2 * n / 3)]) : arcThrough(points[0], points[Math.floor(n / 2)], points.at(-1));
    if (!s || !(s.r > 0)) return null;
    for (const p of points) if (Math.abs(dist(p, s.c) - s.r) > Math.max(tol, s.r * 1e-3)) return null;
    if (closed) { const t = mod(angleOf(s.c, points[1]) - s.start + 180, 360) - 180; s.sweep = t < 0 ? -360 : 360; }
    return s;
  }
  // Altium angles (counter-clockwise, Y up) for an arc spec, and back.
  function altiumAngles(s) {
    const a = mod(-s.start, 360), b = mod(-(s.start + s.sweep), 360);
    return s.sweep <= 0 ? {start: a, end: b} : {start: b, end: a};
  }
  function fromAltium(c, r, start, end) {
    let sweep = -mod(end - start, 360); if (Math.abs(sweep) < EPS) sweep = -360;
    return {c, r, start: -start, sweep};
  }

  // ------------------------------------------------------------------ item builders (plans)
  const rectPoints = (a, b) => { const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]); return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(P); };
  const SHAPES = ["round", "rect", "oval", "roundrect", "octagon"];
  function padItem(at, o = {}) {
    const drill = Math.max(0, +o.drill || 0), w = +o.w > 0 ? +o.w : 1.5, h = +o.h > 0 ? +o.h : w;
    let layer = o.layer || (drill > 0 ? "Multi" : "Top");
    if (drill <= 0 && layer === "Multi") layer = "Top";
    if (drill > 0) layer = "Multi";
    const it = {id: o.id || newId(), kind: "pad", x: r6(at[0]), y: r6(at[1]), w, h, shape: SHAPES.includes(o.shape) ? o.shape : "round", layer, net: o.net || ""};
    if (it.shape === "roundrect" && o.roundrectRadiusRatio != null) it.roundrectRadiusRatio = A().padCornerRatio(o);
    if (drill > 0) {
      it.drill = Math.min(drill, Math.min(w, h));
      if (o.plated === false) it.plated = false;
      const sl = +o.slotLength || 0;
      if (sl > it.drill) {
        it.slotLength = r6(sl);
        const sa = Number.isFinite(+o.slotAngle) ? mod(+o.slotAngle, 360) : 0;
        if (sa) it.slotAngle = r6(sa);
      }
    }
    if (o.angle) it.angle = mod(+o.angle, 360);
    if (o.number != null && o.number !== "") it.number = String(o.number);
    return it;
  }
  function shapeItem(points, o, extra) {
    const it = {id: o.id || newId(), kind: "graphic", layer: o.layer || "Top", points: points.map(P), ...extra};
    if (o.net && isCopper(it.layer)) it.net = o.net;
    return it;
  }
  const fillItem = (a, b, o = {}) => shapeItem(rectPoints(a, b), o, {fill: true, closed: true, width: 0, fillRect: true});
  function regionItem(points, o = {}) {
    if (!Array.isArray(points) || points.length < 3) throw Error("A region needs at least three vertices.");
    return shapeItem(points, o, {fill: true, closed: true, width: 0});
  }
  function pourCutoutItem(points, o = {}) {
    if (!Array.isArray(points) || points.length < 3) throw Error("A polygon pour cutout needs at least three vertices.");
    const layer = o.layer || "Top";
    if (layer !== "Multi" && !isCopper(layer)) throw Error("A polygon pour cutout goes on a copper layer or Multi.");
    return {id: o.id || newId(), kind: "polygon", points: points.map(P), closed: true, cutout: true, layer, width: 0, ...(o.name ? {name: o.name} : {})};
  }
  function lineItem(points, o = {}) {
    if (!Array.isArray(points) || points.length < 2) throw Error("A line needs two points.");
    return shapeItem(points, o, {width: o.width ?? .2});
  }
  function nativeArc(spec) {
    return spec && {kind:"arc", c:[...spec.c], r:spec.r, start:-spec.start, end:-(spec.start + spec.sweep), ccw:spec.sweep < 0};
  }
  function arcItem(spec, o = {}) {
    if (!spec || !(spec.r > 0)) throw Error("An arc needs a radius.");
    const arc = nativeArc(spec);
    return shapeItem(A().arcProjection(arc, 5), o, {width:o.width ?? .2, arc});
  }
  // Keep-out: o.layer "Keepout" (or "all") = every layer; a copper layer = that layer only.
  const KEEPOUT_ALL = 31;
  const KEEPOUT_RESTRICTIONS = globalThis.WafflePCBAppearance.KEEPOUT_RESTRICTIONS;
  const keepoutBit = key => A().keepoutBits[key];
  const keepoutMask = item => globalThis.WafflePCBAppearance.keepoutMask(item);
  const toggleKeepoutBit = (items, key, on) => globalThis.WafflePCBAppearance.toggleKeepoutBit(items, key, on);
  function keepoutItem(shape, o = {}) {
    const all = !o.layer || o.layer === "all" || o.layer === KEEPOUT, layer = all ? KEEPOUT : o.layer;
    if (!all && !isCopper(layer)) throw Error("A keep-out goes on all layers or on one copper layer.");
    const base = {id: o.id, layer};
    let it;
    switch (shape.type) {
      case "track": it = lineItem(shape.points, {...base, width: o.width ?? .25}); break;
      case "arc": it = arcItem(shape.arc, {...base, width: o.width ?? .25}); break;
      case "fill": it = fillItem(shape.a, shape.b, base); delete it.fillRect; it.fillRect = true; break;
      case "region": it = regionItem(shape.points, base); break;
      default: throw Error("Unknown keep-out shape " + shape.type + ".");
    }
    delete it.net;
    if (!all) it.keepout = true;
    if (o.keepoutRestrictions != null) {
      const v = o.keepoutRestrictions;
      if (!Number.isInteger(v) || v < 0 || v > KEEPOUT_ALL) throw Error("Keep-out restrictions must be an integer from 0 to 31.");
      if (v !== KEEPOUT_ALL) it.keepoutRestrictions = v;
    }
    return it;
  }
  const isKeepout = i => globalThis.WafflePCBAppearance.isKeepout(i);
  const keepoutLayers = i => i.keepout === true && isCopper(i.layer) ? [i.layer] : "all";

  // ------------------------------------------------------------------ dimensions
  const DIM_TYPES = ["linear", "aligned", "radial", "angular"];
  function dimensionItem(type, points, o = {}) {
    if (!DIM_TYPES.includes(type)) throw Error("Unknown dimension type " + type + ".");
    const need = type === "angular" ? 3 : 2;
    if (!Array.isArray(points) || points.length < need) throw Error("A " + type + " dimension needs " + need + " points.");
    const dim = {type, textHeight: o.textHeight ?? 1, units: o.units || "auto", export: o.export !== false};
    if (o.precision != null) dim.precision = o.precision;
    if (type === "linear") { dim.dir = o.dir === "v" ? "v" : "h"; dim.offset = +o.offset || 0; }
    if (type === "aligned") dim.offset = +o.offset || 0;
    if (type === "angular") { dim.radius = +o.radius > 0 ? +o.radius : dist(points[0], points[1]) * .6; if (o.reflex) dim.reflex = true; }
    if (o.refs?.some(Boolean)) dim.refs = o.refs.slice(0, points.length).map(r => r || null);
    if (o.circle) dim.circle = {id: o.circle.id || o.circle};
    if (dim.refs || dim.circle) dim.anchor = points.slice(0, type === "angular" ? 3 : 2).map(P);
    return {id: o.id || newId(), kind: "graphic", layer: o.layer || "Mechanical 2", width: o.width ?? .1, points: points.slice(0, type === "angular" ? 3 : 2).map(P), dimension: dim};
  }
  // Offset that puts a linear or aligned dimension line through `at`.
  function dimensionOffset(type, points, at, dir) {
    const [a, b] = points;
    if (type === "linear") return dir === "v" ? at[0] - a[0] : at[1] - a[1];
    const n = normalOf(a, b);
    return (at[0] - a[0]) * n[0] + (at[1] - a[1]) * n[1];
  }
  const normalOf = (a, b) => { const u = unit([b[0] - a[0], b[1] - a[1]]); return [u[1], -u[0]]; };
  // Linear dimension orientation from the placement point (Altium picks the axis the cursor leaves).
  function linearDir(a, b, at) {
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    const out = [at[0] < x0 ? x0 - at[0] : at[0] > x1 ? at[0] - x1 : 0, at[1] < y0 ? y0 - at[1] : at[1] > y1 ? at[1] - y1 : 0];
    return out[0] > out[1] ? "v" : "h";
  }
  const UNIT_MM = {mm: 1, mil: .0254, in: 25.4};
  function formatValue(mm, dim, units) {
    const u = dim.units && dim.units !== "auto" ? dim.units : units === "mil" ? "mil" : "mm";
    const digits = dim.precision ?? (u === "mil" ? 1 : u === "in" ? 3 : 2);
    return (mm / UNIT_MM[u]).toFixed(digits) + u;
  }
  function arrow(tip, dir, size) {
    const u = unit(dir), w = size * .3, back = [tip[0] - u[0] * size, tip[1] - u[1] * size];
    return [P(tip), P([back[0] + u[1] * w, back[1] - u[0] * w]), P([back[0] - u[1] * w, back[1] + u[0] * w])];
  }
  // Extension line from p to the dimension line point q, with a small gap and overshoot.
  function extension(p, q, gap, over) {
    const d = dist(p, q); if (d < EPS) return null;
    const u = unit([q[0] - p[0], q[1] - p[1]]);
    return [P([p[0] + u[0] * Math.min(gap, d), p[1] + u[1] * Math.min(gap, d)]), P([q[0] + u[0] * over, q[1] + u[1] * over])];
  }
  const readable = deg => { let a = mod(deg + 180, 360) - 180; if (a > 90) a -= 180; if (a <= -90) a += 180; return a; };
  /**
   * Drawn geometry of a dimension: {value, label, lines:[[p…]], arrows:[[3 points]], text:{at, angle, size, label}}.
   * o.units: "mm" | "mil" for "auto" dimensions. Values are live: they come from the points.
   */
  function dimensionGeometry(item, o = {}) {
    const dim = item.dimension || {}, pts = item.points, th = dim.textHeight || 1, size = Math.max(th * .6, .3), gap = th * .25;
    const lines = [], arrows = [];
    let value = 0, label = "", text = null;
    const up = deg => { const r = deg * D2R; return [Math.sin(r), -Math.cos(r)]; };
    const along = (a, b, off) => {
      const ang = readable(angleOf(a, b)), m = mid(a, b), n = up(ang);
      text = {at: P([m[0] + n[0] * (gap + off), m[1] + n[1] * (gap + off)]), angle: ang, size: th};
      lines.push([P(a), P(b)]);
      if (dist(a, b) > 2 * size) { arrows.push(arrow(a, [a[0] - b[0], a[1] - b[1]], size), arrow(b, [b[0] - a[0], b[1] - a[1]], size)); }
      else { arrows.push(arrow(a, [b[0] - a[0], b[1] - a[1]], size), arrow(b, [a[0] - b[0], a[1] - b[1]], size)); }
    };
    if (dim.type === "linear" || dim.type === "aligned") {
      const [a, b] = pts;
      let e1, e2;
      if (dim.type === "linear") {
        if (dim.dir === "v") { const x = a[0] + (dim.offset || 0); e1 = [x, a[1]]; e2 = [x, b[1]]; value = Math.abs(b[1] - a[1]); }
        else { const y = a[1] + (dim.offset || 0); e1 = [a[0], y]; e2 = [b[0], y]; value = Math.abs(b[0] - a[0]); }
      } else {
        const n = normalOf(a, b), k = dim.offset || 0;
        e1 = [a[0] + n[0] * k, a[1] + n[1] * k]; e2 = [b[0] + n[0] * k, b[1] + n[1] * k]; value = dist(a, b);
      }
      for (const [p, q] of [[a, e1], [b, e2]]) { const l = extension(p, q, gap, size * .6); if (l) lines.push(l); }
      along(e1, e2, item.width || 0);
      label = formatValue(value, dim, o.units);
    } else if (dim.type === "radial") {
      const [c, e] = pts, r = dist(c, e);
      value = r; label = "R" + formatValue(r, dim, o.units);
      lines.push([P(c), P(e)]);
      if (r > EPS) arrows.push(arrow(e, [e[0] - c[0], e[1] - c[1]], Math.min(size, r * .5)));
      const u = unit([e[0] - c[0], e[1] - c[1]]), w = label.length * th * .7;
      const tail = [e[0] + u[0] * th * .8, e[1] + u[1] * th * .8], end = [tail[0] + (u[0] >= 0 ? w : -w), tail[1]];
      lines.push([P(e), P(tail), P(end)]);
      text = {at: P([(tail[0] + end[0]) / 2, tail[1] - gap]), angle: 0, size: th};
    } else if (dim.type === "angular") {
      const [v, p1, p2] = pts, R = dim.radius || dist(v, p1) * .6;
      const a1 = angleOf(v, p1);
      let sw = mod(angleOf(v, p2) - a1 + 180, 360) - 180;
      if (dim.reflex) sw = sw > 0 ? sw - 360 : sw + 360;
      value = Math.abs(sw); label = value.toFixed(dim.precision ?? 1) + "°";
      const arc = projectedArc(v, R, a1, sw);
      lines.push(arc);
      for (const p of [p1, p2]) {
        const u = unit([p[0] - v[0], p[1] - v[1]]), d = dist(v, p), far = [v[0] + u[0] * (R + size * .6), v[1] + u[1] * (R + size * .6)];
        if (d < R) lines.push([P(p), P(far)]);
      }
      const tan = (k, s) => { const a = (a1 + sw * k) * D2R; return [-Math.sin(a) * s, Math.cos(a) * s]; };
      const sg = Math.sign(sw) || 1;
      arrows.push(arrow(arc[0], tan(0, -sg), Math.min(size, R * .4)), arrow(arc.at(-1), tan(1, sg), Math.min(size, R * .4)));
      const am = (a1 + sw / 2) * D2R;
      text = {at: P([v[0] + Math.cos(am) * (R + th * 1.2), v[1] + Math.sin(am) * (R + th * 1.2) + th / 2]), angle: 0, size: th};
    }
    if (text) text.label = label;
    return {value, label, lines, arrows, text};
  }
  const textStrokes = t => t ? WafflePCBText.strokeText(t.label,t.at,t.angle,t.size,"center").strokes : [];
  // Every point of the drawn dimension (bounds, spatial index, hit testing).
  function dimensionPoints(item, o) {
    const g = dimensionGeometry(item, o), out = [...item.points];
    for (const l of g.lines) out.push(...l);
    for (const a of g.arrows) out.push(...a);
    if (g.text) { const w = g.label.length * g.text.size * .7 / 2, r = g.text.angle * D2R, c = Math.cos(r), s = Math.sin(r), h = g.text.size;
      for (const [x, y] of [[-w, 0], [w, 0], [w, -h], [-w, -h]]) out.push(P([g.text.at[0] + x * c - y * s, g.text.at[1] + x * s + y * c])); }
    return out;
  }
  // The editor's display units, for a dimension drawn or hit without units of its own.
  const displayUnits = () => { try { return globalThis.WaffleNavHost?.units?.() === "mil" ? "mil" : "mm"; } catch { return "mm"; } };
  function dimensionHit(item, p, o = {}) {
    const g = dimensionGeometry(item, {units: o.units || displayUnits()});
    let d = Infinity;
    for (const l of [...g.lines, ...g.arrows]) for (let k = 1; k < l.length; k++) d = Math.min(d, segPoint(p, l[k - 1], l[k]));
    if (g.text) { const w = g.label.length * g.text.size * .7 / 2, r = -g.text.angle * D2R, q = [p[0] - g.text.at[0], p[1] - g.text.at[1]];
      const x = q[0] * Math.cos(r) - q[1] * Math.sin(r), y = q[0] * Math.sin(r) + q[1] * Math.cos(r);
      if (Math.abs(x) <= w && y <= .2 * g.text.size && y >= -g.text.size * 1.1) d = 0; }
    return d - (item.width || 0) / 2;
  }
  /** Canvas painter (canvas.js calls this for graphics with a `dimension`). */
  function drawDimension(ctx, item, o = {}) {
    const g = dimensionGeometry(item, {units: o.units || displayUnits()}), scale = o.scale || 1;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = o.ink || "#ff00fd"; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(item.width || .1, 1 / scale);
    for (const l of g.lines) { ctx.beginPath(); ctx.moveTo(l[0][0], l[0][1]); for (let k = 1; k < l.length; k++) ctx.lineTo(l[k][0], l[k][1]); ctx.stroke(); }
    for (const a of g.arrows) { ctx.beginPath(); ctx.moveTo(a[0][0], a[0][1]); ctx.lineTo(a[1][0], a[1][1]); ctx.lineTo(a[2][0], a[2][1]); ctx.closePath(); ctx.fill(); }
    if (g.text && g.text.size * scale > 2.5) {
      const strokes = textStrokes(g.text);
      if (strokes.length) {
        ctx.lineWidth = Math.max(g.text.size * .12, 1 / scale);
        for (const l of strokes) { ctx.beginPath(); ctx.moveTo(l[0][0], l[0][1]); for (let k = 1; k < l.length; k++) ctx.lineTo(l[k][0], l[k][1]); ctx.stroke(); }
      } else {
        ctx.translate(g.text.at[0], g.text.at[1]); ctx.rotate(g.text.angle * D2R);
        ctx.font = "500 " + g.text.size + "px ui-sans-serif, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
        ctx.fillText(g.label, 0, 0);
      }
    }
    ctx.restore();
  }
  // Associative dimensions: endpoints referenced to pads, vias and track vertices; radial
  // dimensions to a circular object. Returns resolved points (or null when unchanged).
  function circleOf(i) {
    if (!i) return null;
    if (i.kind === "via") return {c: [i.x, i.y], r: (i.diameter || 0) / 2};
    if (i.kind === "pad") return {c: [i.x, i.y], r: Math.max(i.w || 0, i.h || 0) / 2};
    if (Array.isArray(i.points)) { const s = A().pathArc(i) || arcFit(i.points); if (s) return {c: s.c, r: s.r}; }
    return null;
  }
  function refPoint(byId, ref) {
    const it = ref && byId.get(ref.id); if (!it) return null;
    if (ref.vertex != null) {
      if (!Array.isArray(it.points)) return null;
      // Follow the point, not the index: a vertex inserted before it shifts the index.
      let k = ref.at ? it.points.findIndex(p => dist(p, ref.at) < 1e-6) : -1;
      if (k < 0) k = ref.vertex < it.points.length ? ref.vertex : -1;
      if (k < 0) return null;
      ref.vertex = k; ref.at = P(it.points[k]); return it.points[k];
    }
    if (ref.local && it.kind === "part") return A().world(ref.local, it);
    return Number.isFinite(it.x) ? [it.x, it.y] : null;
  }
  function resolveDimension(item, byId) {
    const dim = item.dimension; if (!dim) return null;
    let pts = item.points.map(p => p.slice()), moved = false;
    if (dim.circle) {
      const c = circleOf(byId.get(dim.circle.id));
      if (c && c.r > 0) {
        const u = unit([pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]]);
        const next = [c.c, [c.c[0] + u[0] * c.r, c.c[1] + u[1] * c.r]].map(P);
        if (dist(next[0], pts[0]) > 1e-6 || dist(next[1], pts[1]) > 1e-6) { pts = next; moved = true; }
      }
    }
    (dim.refs || []).forEach((ref, k) => { const q = ref && refPoint(byId, ref); if (q && dist(q, pts[k]) > 1e-6) { pts[k] = P(q); moved = true; } });
    return moved ? pts : null;
  }
  /** Moves associative dimensions onto their objects. Returns how many changed. */
  // A move of the whole dimension (its points translated together) becomes an offset change,
  // so an attached dimension can still be repositioned; its points stay on their objects.
  function moveToOffset(d, delta) {
    const dim = d.dimension, a = dim.anchor;
    if (dim.type === "linear") dim.offset = r6((dim.offset || 0) + (dim.dir === "v" ? delta[0] : delta[1]));
    else if (dim.type === "aligned") { const n = normalOf(a[0], a[1]); dim.offset = r6((dim.offset || 0) + delta[0] * n[0] + delta[1] * n[1]); }
  }
  // env ({project}): the document is the editor's own. Whether it has any associative dimension is
  // then kept from edit to edit by the change summary (edit-summary.js), and a board without one is
  // not read after each edit to find that out.
  const associative = i => !!(i.dimension && (i.dimension.refs || i.dimension.circle));
  // dimensionless: the boards the tally last found without an associative dimension (with their project).
  let dimensionTally = null;
  const dimensionless = new WeakMap();
  // While the board has one, the dimensions an edit can move are those it changed and those standing on an object
  // it changed: the change summary since the last sync names the objects, and an index of the dimensions by the
  // objects they stand on (refs and circle, kept from edit to edit by the summaries) finds the second kind. The
  // board is read once, when the first sync has no summary to start from.
  let dimensionIndex = null;
  const dimensionsAt = new WeakMap();   // doc -> {project, cursor}: where the last sync of its dimensions stood
  function dimensionKeys(item, d, f, add) {
    if (!associative(item)) return;
    const dim = item.dimension;
    for (const r of dim.refs || []) if (r && r.id != null) add("=" + r.id);
    if (dim.circle && dim.circle.id != null) add("=" + dim.circle.id);
  }
  // changed: a list that receives the dimension when anything of it changed, its notes of where its points stood included.
  function syncDimension(d, byId, changed) {
    const was = d.locked && {...d, dimension: {...d.dimension}}, dim = d.dimension, a = dim.anchor, state = () => JSON.stringify([d.points, dim]), before = state();
    let n = 0;
    if (Array.isArray(a) && a.length === d.points.length) {
      const deltas = d.points.map((p, k) => [p[0] - a[k][0], p[1] - a[k][1]]);
      const moved = deltas.some(v => Math.hypot(v[0], v[1]) > 1e-6), uniform = deltas.every(v => dist(v, deltas[0]) < 1e-6);
      if (moved && uniform && resolveDimension(d, byId)) { moveToOffset(d, deltas[0]); d.points = a.map(p => p.slice()); n++; }
    }
    const pts = resolveDimension(d, byId);
    if (pts) { d.points = pts; n++; }
    dim.anchor = d.points.map(p => p.slice());
    if (was) A().locks.settled([{before: was, after: d}]);
    if (state() !== before) changed.push(d);
    return n;
  }
  // The dimensions the edits since the last sync can have moved, or null when the summary cannot say.
  function dimensionsSince(doc, env, E) {
    const at = dimensionsAt.get(doc), U = globalThis.WaffleUndoStore;
    if (!at || at.project !== env.project || !U?.documentItems) return null;
    const S = E.of(doc, at.cursor, env);
    if (!S?.objects) return null;
    const byId = U.documentItems(doc, env.project)?.byId, X = byId && (dimensionIndex ??= E.index({keys: dimensionKeys, outside: () => false})).read(doc, env);
    if (!X?.kept) return null;
    const dims = new Set();
    for (const [id, o] of S.objects) {
      const it = o.now ? o.live : null;
      if (it && associative(it)) dims.add(it);
      for (const d of X.get("=" + id)) dims.add(d);
    }
    return {dims, byId};
  }
  function syncDimensions(doc, env) {
    const E = env && globalThis.WaffleEditSummary;
    if (E) {
      dimensionTally ??= E.tally({keys: (item, d, f, add) => { if (associative(item)) add("associative"); }, outside: () => false});
      const none = !dimensionTally.read(doc, env).counts.has("associative");
      if (none) dimensionless.set(doc, env.project); else dimensionless.delete(doc);
      if (none) { dimensionsAt.delete(doc); return 0; }
      const since = dimensionsSince(doc, env, E);
      const n = since ? syncEach(doc, since.dims, since.byId) : syncAll(doc);
      const cursor = E.cursor(doc, env);
      if (cursor?.stamp) dimensionsAt.set(doc, {project: env.project, cursor}); else dimensionsAt.delete(doc);
      return n;
    }
    return syncAll(doc);
  }
  function syncAll(doc) {
    const dims = doc.items.filter(associative);
    if (!dims.length) return 0;
    return syncEach(doc, dims, new Map(doc.items.map(i => [i.id, i])));
  }
  function syncEach(doc, dims, byId) {
    const changed = [];
    let n = 0;
    for (const d of dims) n += syncDimension(d, byId, changed);
    if (changed.length) globalThis.WaffleUndoStore?.wrote?.({doc, items: changed});
    return n;
  }
  /**
   * A copy of the board for Gerber and DXF writers: each dimension with export !== false
   * becomes plain graphics (lines, filled arrowheads, stroked text) on its layer; dimensions
   * with export === false are left out. Other items are shared, not copied.
   */
  function dimensionPrimitives(item, o = {}) {
    const g = dimensionGeometry(item, o), w = item.width || .1, out = [];
    const add = (points, extra) => out.push({id: item.id + ":" + out.length, kind: "graphic", layer: item.layer, points, width: w, ...extra});
    for (const l of g.lines) if (l.length >= 2) add(l);
    for (const a of g.arrows) add(a, {fill: true, closed: true, width: 0});
    for (const s of textStrokes(g.text)) if (s.length >= 2) add(s.map(P), {width: g.text.size * .12});
    return out;
  }
  function forExport(doc, o = {}) {
    if (!doc.items.some(i => i.dimension)) return doc;
    return {...doc, items: doc.items.flatMap(i => !i.dimension ? [i] : i.dimension.export === false ? [] : dimensionPrimitives(i, o))};
  }

  // ------------------------------------------------------------------ measurement geometry
  const {closestSegments, orient, projectPointOnSegment, inRing:inside, inFlatRing, pouredCopper} = globalThis.WaffleGeometry;
  const segPoint = (p, a, b) => dist(p, projectPointOnSegment(p, a, b));
  const segmentsOf = f => {
    const pts = f.pts; if (pts.length === 1) return [[pts[0], pts[0]]];
    const out = []; for (let k = 1; k < pts.length; k++) out.push([pts[k - 1], pts[k]]);
    if ((f.filled || f.closed) && pts.length > 2) out.push([pts.at(-1), pts[0]]);
    for (const h of f.holes || []) for (let k = 0; k < h.length; k++) out.push([h[k], h[(k + 1) % h.length]]);
    return out;
  };
  // Inside a filled feature: inside its outline and outside its holes (poured copper: POURED).
  const within = (p, f) => POURED.has(f) ? pouredHolds(POURED.get(f), p) : f.filled && f.pts.length > 2 && inside(p, f.pts) && !(f.holes || []).some(h => inside(p, h));
  const firstPoint = f => POURED.get(f)?.first.slice() ?? f.pts[0];
  /** Edge-to-edge gap between two features: {d, pa, pb} (pa on a's edge, pb on b's). */
  function featureGap(a, b, edgesOf = segmentsOf) {
    if (within(b.pts[0], a)) return {d: 0, pa: b.pts[0], pb: b.pts[0], overlap: true};
    if (within(firstPoint(a), b)) { const p = firstPoint(a); return {d: 0, pa: p, pb: p, overlap: true}; }
    let best = {d: Infinity};
    const edges = edgesOf(b);
    for (const [p, q] of edgesOf(a)) for (const [r, s] of edges) {
      best = closestSegments(p, q, r, s, best);
      if (best.d === 0) return {...best, overlap:true};
    }
    const d = best.d - (a.r || 0) - (b.r || 0);
    if (d <= 0) return {d: 0, pa: best.pa, pb: best.pb, overlap: true};
    const u = unit([best.pb[0] - best.pa[0], best.pb[1] - best.pa[1]]);
    return {d, pa: P([best.pa[0] + u[0] * (a.r || 0), best.pa[1] + u[1] * (a.r || 0)]), pb: P([best.pb[0] - u[0] * (b.r || 0), best.pb[1] - u[1] * (b.r || 0)])};
  }
  // Edges by position, for a feature with many of them: query(box) returns the edges whose own box
  // meets the box, in their original order.
  function edgeGrid(edges) {
    const n = edges.length, boxes = new Float64Array(4 * n);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, finite = true;
    for (let k = 0; k < n; k++) {
      const [p, q] = edges[k], a = Math.min(p[0], q[0]), b = Math.min(p[1], q[1]), c = Math.max(p[0], q[0]), d = Math.max(p[1], q[1]);
      boxes[4 * k] = a; boxes[4 * k + 1] = b; boxes[4 * k + 2] = c; boxes[4 * k + 3] = d;
      if (!Number.isFinite(a + b + c + d)) finite = false;
      if (a < x0) x0 = a; if (b < y0) y0 = b; if (c > x1) x1 = c; if (d > y1) y1 = d;
    }
    const side = Math.max(1, Math.min(1024, Math.ceil(Math.sqrt(n)))), cw = (x1 - x0) / side, ch = (y1 - y0) / side;
    // Coordinates the grid cannot step through (non-finite, or no extent) leave every edge in the scan.
    if (!finite || !(cw > 0) || !(ch > 0) || !Number.isFinite(cw) || !Number.isFinite(ch)) return {query: () => edges};
    const cx = v => Math.max(0, Math.min(side - 1, Math.floor((v - x0) / cw))), cy = v => Math.max(0, Math.min(side - 1, Math.floor((v - y0) / ch)));
    const cells = new Map(), wide = [];
    for (let k = 0; k < n; k++) {
      const i0 = cx(boxes[4 * k]), j0 = cy(boxes[4 * k + 1]), i1 = cx(boxes[4 * k + 2]), j1 = cy(boxes[4 * k + 3]);
      if (!(i0 <= i1 && j0 <= j1) || (i1 - i0 + 1) * (j1 - j0 + 1) > 64) { wide.push(k); continue; }
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const key = j * side + i; let c = cells.get(key);
        if (!c) cells.set(key, c = []);
        c.push(k);
      }
    }
    const seen = new Uint32Array(n);
    let stamp = 0;
    function query(q) {
      if (!(q[0] <= q[2] && q[1] <= q[3]) || !Number.isFinite(q[0] + q[1] + q[2] + q[3])) return edges;
      if (++stamp === 0xffffffff) { seen.fill(0); stamp = 1; }
      const hits = [], take = k => {
        if (seen[k] === stamp) return;
        seen[k] = stamp;
        if (boxes[4 * k] <= q[2] && boxes[4 * k + 2] >= q[0] && boxes[4 * k + 1] <= q[3] && boxes[4 * k + 3] >= q[1]) hits.push(k);
      };
      if (q[2] >= x0 && q[0] <= x1 && q[3] >= y0 && q[1] <= y1) {
        const i0 = cx(q[0]), j0 = cy(q[1]), i1 = cx(q[2]), j1 = cy(q[3]);
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const c = cells.get(j * side + i); if (c) for (const k of c) take(k); }
      }
      for (const k of wide) take(k);
      if (hits.length === n) return edges;
      hits.sort((a, b) => a - b);
      return hits.map(k => edges[k]);
    }
    return {query};
  }
  function featureBox(f) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of f.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    const r = f.r || 0; return [x0 - r, y0 - r, x1 + r, y1 + r];
  }
  function padFeature(p, parent, layer) {
    const L=WaffleResolvedLand,PCB=WafflePCBAppearance,land=L.geometry(p,layer);
    const declared=layer??PCB.padLayer(parent,p),layers=declared==="Multi"?"all":[declared];
    if(!land){
      if(!(p.drill>0))return null;
      const pts=PCB.padDrillCore(p,parent);
      return {pts,r:p.drill/2,layers,drillOnly:true};
    }
    const {at,angle,mirror}=L.place(land,parent),{core:pts,r}=L.core(land,at,angle,mirror);
    return {pts,filled:pts.length>2,r,layers};
  }
  function padFeatures(p, parent, doc, defs) {
    const {padLayer,padPlanes}=WafflePCBAppearance;
    const layers=padPlanes(p,padLayer(parent,p),()=>globalThis.WaffleStackup?.copperLayers(doc,defs)||["Top","Bottom"]);
    return layers.map(layer=>padFeature(p,parent,layer)).filter(Boolean);
  }
  /** Copper-style features of a board item (track capsules, pad shapes, filled regions…). */
  const ringPoints = xy => { const q = []; for (let k = 0; k + 1 < xy.length; k += 2) q.push([xy[k], xy[k + 1]]); return q; };
  // Whether point p is in poured copper: inside its outline and outside its holes. (Where an edge crosses the
  // point's level can round a hair past the ring's bounds.)
  function pouredHolds(copper, [x, y]) {
    const holds = (x0, y0, x1, y1) => x >= x0 - 1e-6 && x <= x1 + 1e-6 && y >= y0 && y <= y1;
    return holds(...copper.outline) && copper.where(holds).every((ring, k) => inFlatRing(x, y, ring) === !k);
  }
  // Poured copper of a polygon (stored regions tagged with its id): outlines with holes, in mm. A region's bounds
  // (featureBox's) are read from its outline at once; its points, and its holes, are made when first read (a
  // keep-out check reads its copper in place: POURED, until either is written). wanted(layer): the layers to read.
  const POURED = new WeakMap();
  const madeOnRead = (f, k, make) => Object.defineProperty(f, k, {enumerable: true, configurable: true,
    get() { const value = make(); Object.defineProperty(f, k, {value, writable: true, enumerable: true, configurable: true}); return value; },
    set(value) { POURED.delete(f); Object.defineProperty(f, k, {value, writable: true, enumerable: true, configurable: true}); }});
  function pourFeatures(doc, poly, wanted) {
    const out = [];
    if (!globalThis.WafflePCBPours) return out;
    for (const r of doc?.pcbDrawing?.pours || []) {
      const layer = r.layer || poly.layer;
      if (r.polygon !== poly.id || wanted && !wanted(layer)) continue;
      let copper; try { copper = pouredCopper(globalThis.WafflePCBPours, r); } catch { continue; }
      const f = {};
      madeOnRead(f, "pts", () => ringPoints(copper.where(() => false, true)[0])); madeOnRead(f, "holes", () => copper.where(() => true).slice(1).map(ringPoints));
      Object.assign(f, {filled: true, r: 0, layers: [layer], poured: true, box: copper.outline});
      POURED.set(f, copper); out.push(f);
    }
    return out;
  }
  function graphicFeatures(shape, layers, frame) {
    const C = WaffleGeometryCurves, out = [], width = shape.width || 0;
    const points = (edges, closed = false) => C.project(frame ? edges.map(edge => C.placeEdge(edge, frame)) : edges, .002, {closed});
    const emit = (ink, kind) => {
      if (ink.kind === "stroke") {
        out.push({pts: points(ink.centerline, kind === "outline" || kind === "ring" || !!shape.closed), r: ink.width / 2, layers});
      } else for (const {outer, holes} of ink.islands) {
        out.push({pts: points(outer, true).slice(0, -1), holes: holes.map(loop => points(loop, true).slice(0, -1)),
          r: kind === "disk" ? 0 : width / 2, filled: true, layers});
      }
    };
    C.artworkInk(shape, width, emit);
    return out;
  }
  function itemFeatures(i, defs, doc) {
    const out = [];
    if (!i) return out;
    if (i.kind === "track" || (i.kind === "graphic" && !i.dimension)) {
      return graphicFeatures(i, isKeepout(i) ? keepoutLayers(i) : [i.layer || "Top"]);
    } else if (i.kind === "graphic" && i.dimension) {
      for (const l of dimensionGeometry(i).lines) out.push({pts: l, r: (i.width || 0) / 2, layers: [i.layer]});
    } else if (i.kind === "polygon") {
      const poured = pourFeatures(doc, i);
      if (poured.length) out.push(...poured);
      else if ((i.points || []).length > 2) out.push({pts: i.points, r: 0, filled: true, layers: [i.layer || "Top"], unpoured: true});
    } else if (i.kind === "via") {
      out.push({pts: [[i.x, i.y]], r: (i.diameter || 0) / 2, layers: "all"});
    } else if (i.kind === "pad") {
      out.push(...padFeatures(i, null, doc, defs));
    } else if (i.kind === "part") {
      const fp = Waffle.placedFootprint(defs, i, doc);   // the footprint the part draws
      for (const p of fp?.pads || []) for (const f of padFeatures(p, i, doc, defs)) {
        out.push({...f, restriction:p.kind === "via" ? "via" : p.drill > 0 ? "throughPad" : "smdPad"});
      }
      const frame = WaffleGeometryCurves.artworkFrame(i);
      for (const s of fp?.shapes || []) if (!s.cutout && !isKeepout(s) && isCopper(s.layer))
        for (const f of graphicFeatures(s, [s.layer], frame)) out.push({...f, restriction: s.fill ? "copper" : "track"});
    } else if (i.kind === "label") {
      const b = globalThis.WafflePCBText?.hitBox?.(i);
      if (Array.isArray(b) && b.length === 4) out.push({pts: [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]], r: 0, filled: true, layers: [i.layer]});
      else out.push({pts: [[i.x, i.y]], r: (i.size || 1) / 2, layers: [i.layer]});
    }
    return out;
  }
  /**
   * The keep-out kinds (Waffle.keepoutBits) a placed part's footprint holds on any of `layers` (every
   * layer when omitted): its pads, vias and copper shapes, as keepoutViolations checks them.
   */
  function partKeepoutKinds(part, defs, doc, layers) {
    const kinds = new Set();
    for (const f of itemFeatures(part, defs, doc)) if (!f.drillOnly && (!layers || layersMeet(f.layers, layers))) kinds.add(f.restriction);
    return kinds;
  }
  /** Measure Primitives: edge-to-edge clearance between two items. {d, pa, pb, overlap}. */
  function measure(doc, defs, a, b) {
    const ia = typeof a === "string" ? doc.items.find(i => i.id === a) : a, ib = typeof b === "string" ? doc.items.find(i => i.id === b) : b;
    const fa = itemFeatures(ia, defs, doc), fb = itemFeatures(ib, defs, doc);
    if (!fa.length || !fb.length) throw Error("These objects have no measurable geometry.");
    let best = null;
    for (const x of fa) for (const y of fb) { const g = featureGap(x, y); if (!best || g.d < best.d) best = g; }
    // An unpoured polygon is measured by its outline; say so.
    return {...best, a: ia.id, b: ib.id, outline: [...fa, ...fb].some(f => f.unpoured)};
  }
  /** Measure Selected Objects: total length of the selected tracks and lines. */
  function measureSelected(doc, ids) {
    const set = ids instanceof Set ? ids : new Set(ids || []), nets = new Set();
    let length = 0, count = 0, box = null;
    for (const i of doc.items) {
      if (!set.has(i.id) || !Array.isArray(i.points) || i.fill || i.dimension || !["track", "graphic"].includes(i.kind)) continue;
      count++; if (i.net) nets.add(i.net);
      length += A().pathLength(i);
      const b = A().bounds(i.points); if (b) box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b;
    }
    return {length, count, nets: [...nets], box};
  }

  // ------------------------------------------------------------------ keep-out violations (DRC)
  const layersMeet = (a, b) => a === "all" || b === "all" || a.some(l => (l === "Multi" ? true : b.includes(l)) || b.includes("Multi"));
  const LABEL = {track: "Track", via: "Via", pad: "Pad", graphic: "Copper", polygon: "Polygon"};
  /**
   * The keep-outs of a board, as the DRC checks them: the board's own and those drawn in the footprints of `parts`
   * (every part when omitted), where each part's position, rotation and side put them. Each is {k, f, box, layers}:
   * the keep-out (one in a footprint carries its part's id), its outline feature and bounds, and the layers it holds
   * (keepoutLayers).
   */
  function boardKeepouts(doc, defs, parts = doc.items) {
    const out = [];
    for (const k of doc.items) if (isKeepout(k) && Array.isArray(k.points)) {
      const [f] = itemFeatures(k, defs);
      if (f) out.push({k, f, box: featureBox(f), layers: keepoutLayers(k)});
    }
    for (const part of parts) if (part.kind === "part") out.push(...footprintKeepouts(part, defs, doc));
    return out;
  }
  /** The keep-outs drawn in a placed part's footprint (boardKeepouts), where the part puts them. */
  function footprintKeepouts(part, defs, doc) {
    const shapes = Waffle.placedFootprint(defs, part, doc)?.shapes?.filter(s => isKeepout(s) && s.points?.length);
    if (!shapes?.length) return [];
    const frame = WaffleGeometryCurves.artworkFrame(part), out = [];
    for (const s of shapes) {
      const k = {...s, kind: "graphic", id: part.id}, layers = keepoutLayers(k), [f] = graphicFeatures(s, layers, frame);
      if (f) out.push({k, f, box: featureBox(f), layers});
    }
    return out;
  }
  /**
   * Whether keep-out `x` ({k, layers}, boardKeepouts) holds a placed part off: it restricts a kind the part's footprint
   * holds on the keep-out's layers (partKeepoutKinds). `kinds` caches those kinds per layer set; a placer keeps one
   * per part and side.
   */
  function keepoutHoldsPart(x, part, defs, doc, kinds = new Map()) {
    const key = String(x.layers);
    if (!kinds.has(key)) kinds.set(key, partKeepoutKinds(part, defs, doc, x.layers));
    for (const kind of kinds.get(key)) if (A().keepoutBlocks(x.k, kind)) return true;
    return false;
  }
  /**
   * The copper of a board item that keep-outs restrict, as keepoutViolations checks it: its features on copper layers,
   * each tagged with its restriction (a Waffle.keepoutBits kind). None for a keep-out, a dimension, artwork off copper,
   * a cutout or a polygon not poured (a polygon's copper is its pour, on the layers wanted(layer) holds for).
   */
  function keepoutCopper(i, defs, doc, wanted) {
    if (isKeepout(i) || i.dimension || !["track", "via", "pad", "part", "graphic", "polygon"].includes(i.kind)) return [];
    if (i.kind === "graphic" && !isCopper(i.layer) && i.layer !== "Multi") return [];
    if (i.kind === "polygon" && (i.cutout || !(doc.pcbDrawing?.pours || []).some(r => r.polygon === i.id))) return [];
    const restriction = i.kind === "pad" ? i.drill > 0 ? "throughPad" : "smdPad" : i.kind === "via" || i.kind === "track" ? i.kind : "copper", out = [];
    for (const f of i.kind === "polygon" ? pourFeatures(doc, i, wanted) : itemFeatures(i, defs, doc)) {
      if (f.drillOnly || f.layers !== "all" && !f.layers.some(l => isCopper(l) || l === "Multi")) continue;
      f.restriction ??= restriction;
      out.push(f);
    }
    return out;
  }
  const boundsOf = f => f.box ??= featureBox(f);
  const edgesOf = f => f.edges ??= segmentsOf(f);
  // Whether copper feature `f` touches keep-out `x`: featureGap's answer. A poured region has thousands of edges and
  // most keep-outs are nowhere near most of them. Only an edge within touching distance of the keep-out can decide a
  // hit, and when there is a hit the closest pair is among those edges, in the same order.
  function touching(f, x) {
    const poured = POURED.has(f) && !f.edges ? pouredEdgesNear(POURED.get(f), x.box, (f.r || 0) + 1e-3) : null;
    if (poured) return poured.length ? featureGap(f, x.f, g => g === f ? poured : edgesOf(g)) : inner(f, x);
    const all = edgesOf(f);
    if (all.length < 64) return featureGap(f, x.f, edgesOf);
    const m = (f.r || 0) + 1e-3, near = (f.edgeGrid ??= edgeGrid(all)).query([x.box[0] - m, x.box[1] - m, x.box[2] + m, x.box[3] + m]);
    if (near.length === all.length) return featureGap(f, x.f, edgesOf);
    if (near.length) return featureGap(f, x.f, g => g === f ? near : edgesOf(g));
    return inner(f, x);
  }
  // No edge of f near keep-out x: they touch only where one holds the other.
  function inner(f, x) {
    const p = within(x.f.pts[0], f) ? x.f.pts[0] : within(firstPoint(f), x.f) ? firstPoint(f) : null;
    return p && {d: 0, pa: p, pb: p, overlap: true};
  }
  // A poured feature's edges (segmentsOf's, in its order) whose bounds meet `box` grown by `m`, read from the rings
  // near it, as touching() takes them from the edge grid over all of them. Null where that differs or is cheap:
  // fewer than 64 edges, or bounds the grid cannot step through.
  function pouredEdgesNear({count, box: all, where}, box, m) {
    const q = [box[0] - m, box[1] - m, box[2] + m, box[3] + m];
    if (!(q[0] <= q[2] && q[1] <= q[3]) || !Number.isFinite(q[0] + q[1] + q[2] + q[3])) return null;
    // (edgeGrid scans every edge of a feature with no extent in x or y.)
    if (count < 64 || !(all[2] > all[0]) || !(all[3] > all[1])) return null;
    const out = [], meets = (x0, y0, x1, y1) => x0 <= q[2] && x1 >= q[0] && y0 <= q[3] && y1 >= q[1];
    for (const ring of where(meets)) for (let i = 0, n = ring.length >> 1; i < n; i++) {
      const j = (i + 1) % n, ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
      if (meets(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by))) out.push([[ax, ay], [bx, by]]);
    }
    return out;
  }
  /**
   * Where keep-out `x` ({k, f, box, layers}, boardKeepouts) is violated by copper feature `f` (keepoutCopper): it
   * restricts the feature's kind on a layer they share and they touch. The closest pair {d, pa, pb}, or null.
   */
  function keepoutHit(x, f) {
    if (!A().keepoutBlocks(x.k, f.restriction) || !layersMeet(f.layers, x.layers)) return null;
    const b = boundsOf(f);
    if (b[0] > x.box[2] || b[2] < x.box[0] || b[1] > x.box[3] || b[3] < x.box[1]) return null;
    const g = touching(f, x);
    return g && g.d <= 1e-6 ? g : null;
  }
  /**
   * The copper a placer must not put a keep-out over, as keepoutViolations decides it (keepoutCopper, keepoutHit): the
   * board's free copper (every item but footprints, which placers hold as parts, and polygons, whose pour keeps out
   * of keep-outs when it is poured again) in a spatial index. covers(k, layers, box) is true when keep-out `k` holding
   * `layers`, with its bounds at `box` (where a placer would put it; placers model keep-outs by their bounds), would
   * restrict copper it touches.
   */
  function keepoutCopperTest(doc, defs) {
    const fs = [];
    for (const i of doc.items) if (i.kind !== "part" && i.kind !== "polygon") for (const f of keepoutCopper(i, defs, doc)) { boundsOf(f); fs.push(f); }
    const index = WaffleSpatial.create(fs, f => f.box);
    return (k, layers, box) => {
      const near = index.query(box);
      if (!near.length) return false;
      const x = {k, layers, box, f: {pts: [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]], r: 0, filled: true}};
      return near.some(f => keepoutHit(x, f));
    };
  }
  /**
   * Copper (tracks, vias, pads, copper graphics, poured copper, component pads) touching a keep-out on a shared layer
   * (keepoutCopper, keepoutHit). Returns DRC-style rows: {id, otherId, title, what, actual: 0, at}.
   */
  function keepoutViolations(doc, defs, o = {}) {
    const keeps = boardKeepouts(doc, defs);
    if (!keeps.length) return [];
    keeps.forEach((x, order) => { x.order = order; });
    // Keep the linear scan for sparse boards and bounds the grid cannot safely step through.
    const indexable = b => b[0] <= b[2] && b[1] <= b[3] && b.every(n => Math.abs(n) <= Number.MAX_SAFE_INTEGER);
    const index = keeps.length > 8 && keeps.every(x => indexable(x.box)) &&
      globalThis.WaffleSpatial?.create(keeps, x => x.box);
    const out = [], cap = o.limit ?? 500;
    // Poured copper is read only on the layers where a keep-out restricts it.
    const restricted = new Map();
    const wanted = layer => {
      if (!restricted.has(layer)) restricted.set(layer, keeps.some(x => layersMeet([layer], x.layers) && A().keepoutBlocks(x.k, "copper")));
      return restricted.get(layer);
    };
    for (const i of doc.items) {
      const fs = keepoutCopper(i, defs, doc, wanted);
      if (!fs.length) continue;
      let candidates = keeps;
      if (index && fs.every(f => indexable(boundsOf(f)))) {
        if (fs.length === 1) candidates = index.query(fs[0].box, keeps);
        else {
          const nearby = new Set();
          for (const f of fs) for (const x of index.query(f.box, keeps)) nearby.add(x);
          candidates = [...nearby].sort((a, b) => a.order - b.order);
        }
      }
      for (const x of candidates) {
        let hit = null;
        for (const f of fs) if ((hit = keepoutHit(x, f))) break;
        if (!hit) continue;
        const what = i.kind === "part" ? (i.ref || "Component") + " pad" : i.kind === "polygon" ? "Poured copper" : LABEL[i.kind] || i.kind;
        out.push({id: i.id, otherId: x.k.id, title: what + (i.net ? " " + i.net : "") + " in keep-out (" + (x.k.layer === KEEPOUT ? "all layers" : x.k.layer) + ")",
          what: "Keep-out", actual: 0, required: 0, at: P(hit.pa), otherAt: P(hit.pb)});
        if (out.length >= cap) return out;
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ outline checks
  /** Drops repeated vertices (zero-length edges), including the closing edge. */
  function cleanPoints(pts) {
    const out = [];
    for (const p of pts) if (!out.length || dist(out.at(-1), p) > 1e-6) out.push(P(p));
    while (out.length > 1 && dist(out[0], out.at(-1)) <= 1e-6) out.pop();
    return out;
  }
  /** True when a closed outline crosses or touches itself (bow-ties, folded edges). O(n²) up to 3000 vertices. */
  function selfIntersects(pts) {
    const n = pts.length; if (n < 4 || n > 3000) return false;
    const on = (a, b, c) => Math.min(a[0], b[0]) - 1e-9 <= c[0] && c[0] <= Math.max(a[0], b[0]) + 1e-9 && Math.min(a[1], b[1]) - 1e-9 <= c[1] && c[1] <= Math.max(a[1], b[1]) + 1e-9;
    const sgn = v => Math.abs(v) < 1e-12 ? 0 : Math.sign(v);
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const c = pts[j], d = pts[(j + 1) % n];
        const o1 = sgn(orient(a, b, c)), o2 = sgn(orient(a, b, d)), o3 = sgn(orient(c, d, a)), o4 = sgn(orient(c, d, b));
        if (o1 !== o2 && o3 !== o4) return true;
        if (!o1 && on(a, b, c) || !o2 && on(a, b, d) || !o3 && on(c, d, a) || !o4 && on(c, d, b)) return true;
      }
    }
    return false;
  }
  /** Keep-out areas as closed polygons (KiCad rule areas): regions as drawn, tracks and arcs as bands. */
  function keepoutOutlines(item) {
    const pts = item.points || [];
    if (item.fill && pts.length > 2) return [pts.map(P)];
    const r = Math.max((item.width || 0) / 2, .01), out = [];
    if (item.arc && pts.length > 2) {
      // One band along the arc: offset left, then right reversed.
      const left = [], right = [];
      pts.forEach((p, k) => { const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)], n = normalOf(a, b); left.push(P([p[0] + n[0] * r, p[1] + n[1] * r])); right.push(P([p[0] - n[0] * r, p[1] - n[1] * r])); });
      return [[...left, ...right.reverse()]];
    }
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k], u = unit([b[0] - a[0], b[1] - a[1]]), n = [u[1], -u[0]];
      const s0 = [a[0] - u[0] * r, a[1] - u[1] * r], s1 = [b[0] + u[0] * r, b[1] + u[1] * r];
      out.push([[s0[0] + n[0] * r, s0[1] + n[1] * r], [s1[0] + n[0] * r, s1[1] + n[1] * r], [s1[0] - n[0] * r, s1[1] - n[1] * r], [s0[0] - n[0] * r, s0[1] - n[1] * r]].map(P));
    }
    return out;
  }
  /** Canvas painter for a keep-out on one copper layer: hatched area or a translucent band with a dashed spine. */
  function drawKeepout(ctx, item, o = {}) {
    const scale = o.scale || 1, pts = item.points || []; if (pts.length < 2) return;
    const line = (q, closed) => { ctx.beginPath(); ctx.moveTo(q[0][0], q[0][1]); for (let k = 1; k < q.length; k++) ctx.lineTo(q[k][0], q[k][1]); if (closed) ctx.closePath(); };
    ctx.save(); ctx.strokeStyle = ctx.fillStyle = o.ink || "#ff0000"; ctx.lineCap = "round"; ctx.lineJoin = "round";
    const base = typeof ctx.globalAlpha === "number" ? ctx.globalAlpha : 1;
    const hatched = item.fill && pts.length > 2, hairline = 1 / scale;
    const width = hatched ? hairline : Math.max(item.width || 0, hairline);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    if (hatched) for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    if (hatched) {
      ctx.save(); line(pts, true); ctx.clip();
      const step = Math.max(8 / scale, (x1 - x0 + y1 - y0) / 400);
      ctx.lineWidth = hairline; ctx.beginPath();
      for (let t = x0 - (y1 - y0); t <= x1; t += step) { ctx.moveTo(t, y1); ctx.lineTo(t + (y1 - y0), y0); }
      ctx.stroke(); ctx.restore();
      ctx.lineWidth = hairline; ctx.setLineDash?.([6 / scale, 4 / scale]); line(pts, true); ctx.stroke();  // a boundary, not copper
    } else {
      ctx.globalAlpha = base * .35; ctx.lineWidth = width; line(pts, item.closed); ctx.stroke();
      ctx.globalAlpha = base; ctx.lineWidth = hairline; ctx.setLineDash?.([6 / scale, 4 / scale]); ctx.stroke();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ vertex editing (polygons, regions, keep-outs)
  const editable = i => !!i && Array.isArray(i.points) && i.points.length >= 3 && !i.dimension && (i.kind === "polygon" || i.kind === "graphic" && (i.fill || i.closed));
  function handles(points) {
    const out = [], n = points.length;
    points.forEach((p, k) => { out.push({type: "vertex", index: k, at: p}); out.push({type: "mid", index: k, at: mid(p, points[(k + 1) % n])}); });
    return out;
  }
  const moveVertex = (pts, k, p) => pts.map((q, j) => j === k ? P(p) : q.slice());
  function insertVertex(pts, k, p) { const out = pts.map(q => q.slice()); out.splice(k + 1, 0, P(p)); return out; }
  function deleteVertex(pts, k) {
    if (pts.length <= 3) throw Error("A polygon needs at least three vertices.");
    return pts.filter((_, j) => j !== k).map(q => q.slice());
  }
  // Move edge k (vertex k to k+1) parallel to itself by the component of delta along its normal.
  function moveEdge(pts, k, delta) {
    const n = pts.length, a = pts[k], b = pts[(k + 1) % n], nv = normalOf(a, b), t = delta[0] * nv[0] + delta[1] * nv[1];
    const d = [nv[0] * t, nv[1] * t];
    return pts.map((q, j) => j === k || j === (k + 1) % n ? P([q[0] + d[0], q[1] + d[1]]) : q.slice());
  }
  // Replace edge k with an arc through p (regions store arcs as vertices).
  function arcEdge(pts, k, p) {
    const n = pts.length, a = pts[k], b = pts[(k + 1) % n], s = arcThrough(a, p, b);
    if (!s) return pts.map(q => q.slice());
    const inner = projectedArc(s.c, s.r, s.start, s.sweep).slice(1, -1);
    const out = pts.map(q => q.slice()); out.splice(k + 1, 0, ...inner); return out;
  }

  /**
   * Pours to repour after `poly`'s outline changes: the polygon and every poured polygon after it
   * in pour order on its layer (they pour around it and their stored signatures depend on it);
   * for a cutout, every poured polygon on its layer (any layer for a Multi cutout).
   */
  function affectedPours(doc, poly, defs, options) {
    return globalThis.WafflePolygonPour?.affected(doc, [poly.id], defs, options) || [];
  }
  function outlineProblem(pts) {
    const clean = cleanPoints(pts);
    if (clean.length < 3) return "A polygon needs at least three distinct vertices.";
    if (selfIntersects(clean)) return "The outline would cross itself.";
    if (Math.abs(area(clean)) < 1e-9) return "The outline encloses no area.";
    return null;
  }
  function area(pts) { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
  /**
   * Polygon modify (one undo step; call inside the editor's edit()): set a cleaned outline and,
   * for a polygon pour, repour it and every pour it affects at once. Throws on an invalid outline.
   * Returns {points, repoured:[ids], touched:[ids of the pours it refilled or tried to], ms, error}.
   */
  function modifyOutline(doc, defs, item, pts, o = {}) {
    const bad = outlineProblem(pts); if (bad) throw Error(bad);
    item.points = cleanPoints(pts); if (item.fillRect) delete item.fillRect;
    const out = {points: item.points, repoured: [], touched: [], ms: 0, error: null}, PP = globalThis.WafflePolygonPour;
    if (item.kind !== "polygon" || !PP?.apply) return out;
    const ids = out.touched = affectedPours(doc, item, defs, o); if (!ids.length) return out;
    const t0 = Date.now();
    try { PP.apply(doc, defs, {project: o.project, only: ids, reuse: false}); out.repoured = ids; } catch (err) { out.error = err.message; }
    out.ms = Date.now() - t0;
    return out;
  }

  // ------------------------------------------------------------------ headless creation (MCP, extensions)
  /**
   * Build one object from a plain description. spec.type: pad | fill | region | line | arc |
   * keepout | dimension. Coordinates in mm. Examples:
   *   {type:"pad", at:[10,5], w:2, h:2, drill:1, net:"GND"}
   *   {type:"fill", a:[0,0], b:[5,3], layer:"Top", net:"GND"}
   *   {type:"region", points:[[0,0],[4,0],[2,3]], layer:"Bottom"}
   *   {type:"line", points:[[0,0],[10,0]], layer:"Silk", width:.15}
   *   {type:"arc", center:[0,0], radius:2, start:0, end:90, layer:"Mechanical"}   (Altium angles, CCW)
   *   {type:"arc", through:[[0,0],[1,1],[2,0]]}
   *   {type:"keepout", shape:"track"|"arc"|"fill"|"region", layer:"all"|"Top", …same fields}
   *   {type:"dimension", kind:"linear"|"aligned"|"radial"|"angular", points:[…], offset, dir}
   */
  function create(spec) {
    if (!spec || typeof spec !== "object") throw Error("Describe the object to create.");
    const arcOf = s => s.through ? arcThrough(...s.through) : fromAltium(s.center, s.radius, s.start ?? 0, s.end ?? 360);
    switch (spec.type) {
      case "pad": return padItem(spec.at || [spec.x, spec.y], spec);
      case "fill": return fillItem(spec.a, spec.b, spec);
      case "region": return regionItem(spec.points, spec);
      case "pour-cutout":
      case "cutout": return pourCutoutItem(spec.points, spec);
      case "line": return lineItem(spec.points, spec);
      case "arc": return arcItem(arcOf(spec), spec);
      case "keepout": {
        const shape = spec.shape || "region";
        return keepoutItem(shape === "arc" ? {type: "arc", arc: arcOf(spec)} : shape === "fill" ? {type: "fill", a: spec.a, b: spec.b} : {type: shape, points: spec.points}, spec);
      }
      case "dimension": return dimensionItem(spec.kind || "linear", spec.points, spec);
      default: throw Error("Unknown object type " + spec.type + ".");
    }
  }
  /** Create and add to a board (call inside the editor's edit() for undo). Returns the item. */
  function place(doc, spec) {
    if (doc?.kind !== "pcb") throw Error("Objects can only be placed on a board.");
    const it = create(spec); doc.items.push(it); return it;
  }

  const api = {
    // geometry and plans (DOM-free)
    arcPoints: projectedArc, arcFromCenter, arcFromEdge, arcThrough, arcFit, altiumAngles, fromAltium,
    padItem, fillItem, regionItem, pourCutoutItem, lineItem, arcItem, keepoutItem, dimensionItem, rectPoints, create, place,
    isKeepout, keepoutLayers, boardKeepouts, footprintKeepouts, keepoutHoldsPart, keepoutCopperTest, keepoutViolations, partKeepoutKinds, KEEPOUT_RESTRICTIONS, keepoutMask, toggleKeepoutBit,
    dimensionGeometry, dimensionPoints, dimensionHit, dimensionOffset, linearDir, drawDimension, dimensionPrimitives, forExport, syncDimensions, resolveDimension, circleOf,
    itemFeatures, featureGap, measure, measureSelected,
    editable, handles, outlineProblem, modifyOutline, cleanPoints, selfIntersects, affectedPours, keepoutOutlines, drawKeepout, pourFeatures, moveVertex, insertVertex, deleteVertex, moveEdge, arcEdge,
    // shared with the drawing tools (pcb-draw-ui.js)
    D2R, EPS, r6, P, dist, mid, mod, unit, newId, isCopper, KEEPOUT, KEEPOUT_ALL, SHAPES, nativeArc, keepoutBit, normalOf, dimensionless, displayUnits, segPoint, padFeatures, layersMeet, area
  };
  return api;
})();
