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
// The first half is DOM-free: item builders (plans), arc and dimension geometry, edge-to-edge
// measurement, keep-out violations and vertex edit operations. MCP, extensions and tests
// use these directly. install(host) wires the tools into the editor through WaffleNavHost.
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
  let dimensionTally = null, dimensionsBehind = null;
  const dimensionless = new WeakMap();
  // Whether an edit's declaration (the journal hint, editor.js hintOf) lists the objects it changed and no
  // dimension among them: such an edit cannot give the board an associative dimension.
  function namesNoDimension(touched) {
    if (!touched || typeof touched !== "object") return false;
    for (const h of Array.isArray(touched) ? touched : [touched]) {
      if (!h || typeof h !== "object") return false;
      if (h.kind) { if (h.dimension) return false; continue; }
      if (h.fields === true && h.doc) return false;
      if (h.items) for (const i of h.items) if (!i || typeof i !== "object" || i.dimension) return false;
    }
    return true;
  }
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
  function syncDimension(d, byId) {
    const was = d.locked && {...d, dimension: {...d.dimension}}, dim = d.dimension, a = dim.anchor;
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
      let n = 0;
      if (since) for (const d of since.dims) n += syncDimension(d, since.byId);
      else n = syncAll(doc);
      const cursor = E.cursor(doc, env);
      if (cursor?.stamp) dimensionsAt.set(doc, {project: env.project, cursor}); else dimensionsAt.delete(doc);
      return n;
    }
    return syncAll(doc);
  }
  function syncAll(doc) {
    const dims = doc.items.filter(associative);
    if (!dims.length) return 0;
    const byId = new Map(doc.items.map(i => [i.id, i]));
    let n = 0;
    for (const d of dims) n += syncDimension(d, byId);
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
  const {closestSegments, orient, projectPointOnSegment, inRing:inside, inFlatRing} = globalThis.WaffleGeometry;
  const segPoint = (p, a, b) => dist(p, projectPointOnSegment(p, a, b));
  const segmentsOf = f => {
    const pts = f.pts; if (pts.length === 1) return [[pts[0], pts[0]]];
    const out = []; for (let k = 1; k < pts.length; k++) out.push([pts[k - 1], pts[k]]);
    if ((f.filled || f.closed) && pts.length > 2) out.push([pts.at(-1), pts[0]]);
    for (const h of f.holes || []) for (let k = 0; k < h.length; k++) out.push([h[k], h[(k + 1) % h.length]]);
    return out;
  };
  // Inside a filled feature: inside its outline and outside its holes (poured copper, read from its rings in place).
  const within = (p, f) => {
    const rings = POUR_RINGS.get(f);
    if (!rings) return f.filled && f.pts.length > 2 && inside(p, f.pts) && !(f.holes || []).some(h => inside(p, h));
    if (!(rings[0].length >> 1 > 2) || !inFlatRing(p[0], p[1], rings[0])) return false;
    for (let h = 1; h < rings.length; h++) if (inFlatRing(p[0], p[1], rings[h])) return false;
    return true;
  };
  const firstPoint = f => { const rings = POUR_RINGS.get(f); return rings ? [rings[0][0], rings[0][1]] : f.pts[0]; };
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
  // Poured copper of a polygon (stored regions tagged with its id): outlines with holes, in mm. A region's bounds
  // (featureBox's) are read from its outline at once; its points, and its holes, are made when first read (a
  // keep-out check reads its rings in place: POUR_RINGS, until either is written).
  const ringPoints = xy => { const q = []; for (let k = 0; k + 1 < xy.length; k += 2) q.push([xy[k], xy[k + 1]]); return q; };
  const ringBox = xy => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k + 1 < xy.length; k += 2) { x0 = Math.min(x0, xy[k]); y0 = Math.min(y0, xy[k + 1]); x1 = Math.max(x1, xy[k]); y1 = Math.max(y1, xy[k + 1]); }
    return [x0, y0, x1, y1];
  };
  const POUR_RINGS = new WeakMap();
  const madeOnRead = (f, k, make) => Object.defineProperty(f, k, {enumerable: true, configurable: true,
    get() { const value = make(); Object.defineProperty(f, k, {value, writable: true, enumerable: true, configurable: true}); return value; },
    set(value) { POUR_RINGS.delete(f); Object.defineProperty(f, k, {value, writable: true, enumerable: true, configurable: true}); }});
  function pourFeatures(doc, poly) {
    const C = globalThis.WafflePCBPours?.contours, out = [];
    if (!C) return out;
    for (const r of doc?.pcbDrawing?.pours || []) {
      if (r.polygon !== poly.id) continue;
      let rings; try { rings = C(r); } catch { continue; }
      if (!rings.length) continue;
      const f = {};
      madeOnRead(f, "pts", () => ringPoints(rings[0])); madeOnRead(f, "holes", () => rings.slice(1).map(ringPoints));
      Object.assign(f, {filled: true, r: 0, layers: [r.layer || poly.layer], poured: true, box: ringBox(rings[0])});
      POUR_RINGS.set(f, rings); out.push(f);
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
   * a cutout or a polygon not poured (a polygon's copper is its pour).
   */
  function keepoutCopper(i, defs, doc) {
    if (isKeepout(i) || i.dimension || !["track", "via", "pad", "part", "graphic", "polygon"].includes(i.kind)) return [];
    if (i.kind === "graphic" && !isCopper(i.layer) && i.layer !== "Multi") return [];
    if (i.kind === "polygon" && (i.cutout || !(doc.pcbDrawing?.pours || []).some(r => r.polygon === i.id))) return [];
    const restriction = i.kind === "pad" ? i.drill > 0 ? "throughPad" : "smdPad" : i.kind === "via" || i.kind === "track" ? i.kind : "copper", out = [];
    for (const f of i.kind === "polygon" ? pourFeatures(doc, i) : itemFeatures(i, defs, doc)) {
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
    const poured = POUR_RINGS.has(f) && !f.edges ? pouredEdgesNear(POUR_RINGS.get(f), x.box, (f.r || 0) + 1e-3) : null;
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
  // A poured feature's edges (segmentsOf's, in its order) whose bounds meet `box` grown by `m`, read from its
  // rings, as touching() takes them from the edge grid over all of them. Null where that differs or is cheap:
  // fewer than 64 edges, an outline of fewer than three points, or a coordinate the grid cannot step through.
  function pouredEdgesNear(rings, box, m) {
    const q = [box[0] - m, box[1] - m, box[2] + m, box[3] + m], o = rings[0], n = o.length >> 1;
    if (n < 3 || !(q[0] <= q[2] && q[1] <= q[3]) || !Number.isFinite(q[0] + q[1] + q[2] + q[3])) return null;
    let count = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const ring of rings) {
      count += ring.length >> 1;
      for (let k = 0; k + 1 < ring.length; k += 2) {
        const x = ring[k], y = ring[k + 1];
        if (!Number.isFinite(x + y)) return null;
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      }
    }
    // (edgeGrid scans every edge of a feature with no extent in x or y.)
    if (count < 64 || !(x1 > x0) || !(y1 > y0)) return null;
    const out = [], take = (ring, i, j) => {
      const ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
      if (Math.min(ax, bx) <= q[2] && Math.max(ax, bx) >= q[0] && Math.min(ay, by) <= q[3] && Math.max(ay, by) >= q[1]) out.push([[ax, ay], [bx, by]]);
    };
    for (let k = 1; k < n; k++) take(o, k - 1, k);
    take(o, n - 1, 0);
    for (let h = 1; h < rings.length; h++) { const ring = rings[h], c = ring.length >> 1; for (let k = 0; k < c; k++) take(ring, k, (k + 1) % c); }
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
    for (const i of doc.items) {
      const fs = keepoutCopper(i, defs, doc);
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
  // What an edit that refills pours changes, for the undo journal: the objects it names (objects or
  // ids, in lists) and the board's poured copper with its signature. A repour also drops the tracks
  // an importer derived from a pour, which the pour engine does not name: the journal finds objects
  // that left a list by comparing the list's members, at no cost per object's content.
  const POURED = ["pcbDrawing", "sourcePourSignature"];
  const pouring = doc => (...lists) => [{doc, items: lists.flat().filter(Boolean), fields: POURED}];
  // The board's outline and exact shape, and its rooms.
  const shapeHint = doc => [{doc, items: [], fields: ["outline", "boardShape"]}];
  const roomsHint = doc => [{doc, items: [], fields: ["rooms"]}];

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

  // ================================================================== editor integration (DOM)
  let H = null, session = null, result = null, hover = null, vdrag = null, dialog = null, spaceHeld = false, pendingContextTarget = null;
  const displayUnits = () => { try { return H?.units?.() === "mil" ? "mil" : "mm"; } catch { return "mm"; } };
  const prefs = {
    pad: {number: "1", shape: "round", w: 1.5, h: 1.5, drill: .8, slotLength: 0, slotAngle: 0, layer: "Multi", plated: true, net: "", angle: 0},
    copper: {layer: null, net: ""}, cutout: {layer: null}, slice: {gap: 0}, keepout: {layer: KEEPOUT, width: .25, restrictions: KEEPOUT_ALL},
    line: {layer: null, width: .2}, dimension: {layer: "Mechanical 2", width: .1, textHeight: 1, units: "auto", precision: null, export: true},
    room: {bind: ""}, corner: "45"
  };
  const CORNERS = ["45", "any", "90"], CORNER_NAMES = {"45": "45° snap", any: "Any angle", "90": "90° snap"};
  // Tool table: kind is the click sequence; group picks the preference set.
  const TOOLS = {
    "pcb-pad": {kind: "point", group: "pad", title: "Place pad"},
    "pcb-fill": {kind: "rect", group: "copper", title: "Place fill"},
    "pcb-region": {kind: "poly", group: "copper", title: "Place solid region"},
    "pcb-polygon": {kind: "poly", group: "pour", title: "Place polygon pour"},
    "pcb-pour-cutout": {kind: "poly", group: "cutout", title: "Place polygon pour cutout"},
    "polygon-slice": {kind: "line", group: "polygon-slice", title: "Slice polygon pour"},
    "pcb-keepout-track": {kind: "line", group: "keepout", shape: "track", title: "Place keepout track"},
    "pcb-keepout-arc": {kind: "arc-center", group: "keepout", shape: "arc", title: "Place keepout arc"},
    "pcb-keepout-fill": {kind: "rect", group: "keepout", shape: "fill", title: "Place keepout fill"},
    "pcb-keepout-region": {kind: "poly", group: "keepout", shape: "region", title: "Place keepout region"},
    "pcb-line": {kind: "line", group: "line", title: "Place line"},
    "pcb-arc-center": {kind: "arc-center", group: "line", title: "Place arc (centre)"},
    "pcb-arc-edge": {kind: "arc-edge", group: "line", title: "Place arc (edge)"},
    "pcb-arc-3pt": {kind: "arc-3pt", group: "line", title: "Place arc (3 points)"},
    "pcb-dim-linear": {kind: "dim", dim: "linear", group: "dimension", title: "Place linear dimension"},
    "pcb-dim-aligned": {kind: "dim", dim: "aligned", group: "dimension", title: "Place aligned dimension"},
    "pcb-dim-radial": {kind: "dim", dim: "radial", group: "dimension", title: "Place radial dimension"},
    "pcb-dim-angular": {kind: "dim", dim: "angular", group: "dimension", title: "Place angular dimension"},
    "measure-primitives": {kind: "measure", title: "Measure primitives"},
    "board-edit-vertices": {kind: "board", title: "Edit board shape"},
    "board-cutout-rect": {kind: "rect", group: "board-cutout", title: "Place rectangular board cutout"},
    "board-cutout-poly": {kind: "poly", group: "board-cutout", title: "Place polygonal board cutout"},
    // Rooms (WaffleRooms): drawn like a fill or region, reshaped like the board outline.
    "room-rect": {kind: "rect", group: "room", title: "Place rectangular room"},
    "room-poly": {kind: "poly", group: "room", title: "Place polygonal room"},
    "room-edit-vertices": {kind: "room", title: "Edit room shape"}
  };
  const ACTIONS = [...Object.keys(TOOLS), "measure-selected", "polygon-pour", "polygon-combine", "polygon-subtract"];

  function prompt(s) {
    const n = s.pts.length, k = s.def.kind;
    if (s.def.group === "polygon-slice") {
      const scope = s.sliceIds?.length ? " (" + s.sliceIds.length + " selected)" : "";
      const gapNote = prefs.slice.gap > 0 ? " · gap " + fmt(prefs.slice.gap) : "";
      return (n ? "Click to add a slice corner. Right-click, double-click or Enter slices." : "Click to start the slice line" + scope + ".") + gapNote + " Tab gap width, Backspace removes vertex, " + CORNER_NAMES[prefs.corner] + ": Space flips, Shift+Space mode, Esc cancels.";
    }
    const tail = " Tab properties, Esc ends.";
    switch (k) {
      case "point": return "Click to place a pad. Space rotates." + tail;
      case "rect": return (n ? "Click the opposite corner." : "Click the first corner.") + (s.def.group === "board-cutout" ? " Esc ends." : tail);
      case "poly": return (n < 3 ? "Click to add vertices." : "Click the first vertex, double-click, Enter or Esc to close.") + " Backspace removes the last vertex. " + CORNER_NAMES[prefs.corner] + ": Space flips the corner, Shift+Space changes the mode.";
      case "line": return (n ? "Click to add a corner. Right-click, Enter or Esc finishes." : "Click the start of the line.") + " " + CORNER_NAMES[prefs.corner] + ": Space flips the corner, Shift+Space changes the mode.";
      case "arc-center": return ["Click the arc centre.", "Click the start point (radius).", "Click the end point. Space reverses the direction."][n] + tail;
      case "arc-edge": return (n ? "Click the end point. Space flips the side." : "Click the start point.") + tail;
      case "arc-3pt": return ["Click the start point.", "Click the end point.", "Click a point on the arc."][n] + tail;
      case "dim": {
        const t = s.def.dim;
        if (t === "radial") return (n ? "Click to place the leader." : "Click an arc, via or round pad, or the centre.") + tail;
        if (t === "angular") return ["Click the vertex.", "Click a point on the first leg.", "Click a point on the second leg.", "Click to place the arc. Space picks the outer angle."][n] + tail;
        return ["Click the first point.", "Click the second point.", "Click to place the dimension line." + (t === "linear" ? " Space toggles horizontal / vertical." : "")][n] + tail;
      }
      case "measure": return n ? "Click the second object." : "Click the first object to measure clearance from. Esc clears.";
      case "board": return "Drag vertices to reshape, midpoints to add a vertex (Alt: arc), edges to move them. Delete removes the hovered vertex. Esc ends.";
      case "room": return s.room ? "Drag vertices to reshape, midpoints to add a vertex, edges to move them. Delete removes the hovered vertex. Click another room to switch, Esc ends." : "Click inside a room to edit its shape. Esc ends.";
    }
    return "";
  }
  const layerName = l => l === KEEPOUT ? "Keep-Out Layer" : globalThis.WafflePCBAppearance?.name?.(l) || l;
  const copperLayers = () => { try { return H.copperLayers() || ["Top", "Bottom"]; } catch { return ["Top", "Bottom"]; } };
  const activeCopper = () => { const l = H.activeLayer?.(); return isCopper(l) ? l : copperLayers()[0] || "Top"; };
  const OTHER_LAYERS = ["Silk", "Bottom silk", "Mechanical", "Mechanical 2", "Mechanical 3", "Mechanical 4", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Drill drawing", "Drill guide", KEEPOUT];
  function otherLayers() {
    let extra = [];
    try { extra = globalThis.WafflePCBLayerBar?.otherLayers?.(H) || []; } catch {}
    return [...new Set([...OTHER_LAYERS, ...extra.filter(l => l && l !== "Multi")])];
  }
  const allDrawLayers = () => [...copperLayers(), ...otherLayers()];
  const dimLayers = extra => [...new Set([...(extra ? [extra] : []), "Mechanical", "Mechanical 2", "Mechanical 3", "Mechanical 4", ...otherLayers().filter(l => /^Mechanical/.test(l)), "Silk", "Bottom silk", "Drill drawing"])];
  const activeDrawLayer = () => { const l = H?.activeLayer?.(); return l && l !== "Multi" ? l : activeCopper(); };
  // A Layer preference outlives the board it was chosen on (switching boards keeps it when the current layer
  // is unchanged), so it counts only while this board has that layer.
  const onBoard = l => l && allDrawLayers().includes(l) ? l : null;
  const lineLayer = () => onBoard(prefs.line.layer) || activeDrawLayer();
  const regionLayer = () => onBoard(prefs.copper.layer) || activeDrawLayer();
  const cutoutLayer = () => prefs.cutout.layer === "Multi" ? "Multi" : (prefs.cutout.layer && copperLayers().includes(prefs.cutout.layer) ? prefs.cutout.layer : activeCopper());
  const isPcb = () => H?.doc?.()?.kind === "pcb";

  function ensureBoard() {
    if (isPcb()) return true;
    const b = globalThis.Waffle.currentBoard(H.project());
    if (!b) { H.info("Open a board layout first."); return false; }
    H.selectDocument(b.id); return isPcb();
  }
  function active() {
    if (!session || !H) return null;
    if (H.tool() !== "pcb-draw" || !isPcb()) { session = null; vdrag = null; hover = null; clearHandleCursor(); return null; }
    return session;
  }
  // Nets and designator counters belong to a project: reset them when another project is open.
  let prefsProject = null;
  function projectPrefs() {
    const key = (H.project().documents || []).map(d => d.id).join("|");
    if (key === prefsProject) return;
    if (prefsProject !== null) { prefs.copper.net = ""; prefs.pad.net = ""; prefs.pad.number = "1"; prefs.room.bind = ""; }
    prefsProject = key;
  }
  function start(id, extra = {}) {
    if (!ensureBoard()) return;
    projectPrefs();
    const def = TOOLS[id];
    if (def.kind === "board" || def.group === "board-cutout") {
      const S = globalThis.WaffleBoardShape;
      if (!S || !S.current(H.doc())) { H.info("Set the board shape first (Design → Board shape)."); return; }
    }
    if (def.group === "polygon-slice") {
      const d = H.doc(), sel = H.selection?.() || [];
      if (!d.items.some(i => i.kind === "polygon" && !i.cutout)) { notifyPoly("This board has no polygon pours to slice."); return; }
      const selPours = sel.filter(pid => { const it = d.items.find(i => i.id === pid); return it?.kind === "polygon" && !it.cutout; });
      extra = {sliceIds: selPours, ...extra};
    }
    if (def.group === "room" || def.kind === "room") {
      const R = globalThis.WaffleRooms;
      if (!R) { H.info("Rooms are unavailable in this build."); return; }
      if (def.kind === "room" && !R.list(H.doc()).length) { H.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room."); return; }
      // The components selected when the tool starts become the new rooms' members.
      if (def.group === "room") { const sel = new Set(H.selection?.() || []); extra = {members: H.doc().items.filter(i => i.kind === "part" && sel.has(i.id)).map(i => i.id), ...extra}; }
    }
    // The tool first: it ends what was under way (a drag, another shape), which resets this module.
    if (H.setTool("pcb-draw") === false) return;
    session = {id, def, pts: [], refs: [], angle: prefs.pad.angle || 0, cw: false, flip: false, dir: null, reflex: false, ...extra};
    H.inspect?.();
    H.info(def.title + ". " + prompt(session));
    try { H.canvas().focus(); } catch {}
    H.redraw();
  }
  function stop() { session = null; vdrag = null; hover = null; clearHandleCursor(); dialog?.close?.(); if (H.tool() === "pcb-draw") H.setTool("select"); H.redraw(); }
  // Polygon Pour by vertices (Place → Polygon pour with nothing selected).
  function drawPour() { if (!H) return false; start("pcb-polygon"); return !!active(); }

  // ---------- snapping
  function snapped(p) { try { return H.snapAt(p); } catch { return p; } }
  // Altium corner modes: 45° and 90° lay an orthogonal-plus-diagonal (or two orthogonal) pair of
  // segments that ends at the cursor; Space flips which leg comes first.
  function legs(s, q) {
    const prev = s.pts.at(-1);
    if (!prev || prefs.corner === "any") return [P(q)];
    const is45 = prefs.corner === "45", path = s.knee ? A().pathBetween(q, prev, is45).reverse() : A().pathBetween(prev, q, is45);
    return path.slice(1).map(P);
  }
  function cursor() { const p = H.pointer?.(); return p ? snapped(p) : null; }
  function refAt(q) {
    const E = globalThis.WafflePCBEdit; if (!E?.objectSnap) return null;
    const d = H.doc(), view = H.view();
    const hit = E.objectSnap(d, H.defs(), q, {radius: 1 / view.scale(), kinds: {pads: true, vias: true, tracks: true}, query: b => view.query(d, H.defs(), b)});
    if (!hit || !hit.id || dist(hit.point, q) > 1e-6) return null;
    const it = d.items.find(i => i.id === hit.id); if (!it) return null;
    if (hit.kind === "track") { const k = it.points.findIndex(p => dist(p, q) < 1e-6); return k >= 0 ? {id: it.id, vertex: k, at: P(it.points[k])} : null; }
    if (it.kind === "part") { const v = A().rotate([q[0] - it.x, q[1] - it.y], -(it.angle || 0)); return {id: it.id, local: P(v)}; }
    return {id: it.id};
  }

  // ---------- committing
  // What was placed, kept for the live operation to report (live.finish), then what to do next.
  function placed(text) { if (session) session.said = text; H.info(text + ". " + prompt(session)); }
  // Why an outline was not placed.
  function refuse(s, text, hint = "") { s.said = text; H.info(text + hint); H.redraw(); }
  function commit(items, text) {
    const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
    if (!list.length) return;
    // These tools only append items, and say which.
    try {
      if (H.edit(() => { H.doc().items.push(...list); }, undefined, list) === false) return;
      const hidden = H.hiddenLayers?.();
      if (hidden) {
        let unhid = false;
        for (const it of list) if (it.layer && hidden.has(it.layer)) { hidden.delete(it.layer); unhid = true; }
        if (unhid) {
          try { globalThis.dispatchEvent?.(new Event("atrium-pcb-appearance")); } catch { H.redraw?.(); }
        }
      }
      placed(text || session.def.title.replace(/^Place (.)/, (_, c) => c.toUpperCase()) + " placed");
    }
    catch (e) { H.info(e.message); }
  }
  // Copper fills and regions take the Net preference, else the net of the copper under the first click.
  const copperOpts = s => {
    const l = regionLayer();
    return {layer: l, net: isCopper(l) ? (prefs.copper.net || s?.net || "") : ""};
  };
  function netUnder(q) {
    const it = H.hitAt?.(q);
    if (!it || isKeepout(it) || it.holeOnly) return "";
    if (it.kind !== "part" && it.kind !== "pad") return it.net || "";
    const layer = regionLayer(), defs = H.defs();
    if (!isCopper(layer)) return "";
    const parent = it.kind === "part" ? it : null;
    const pads = parent ? Waffle.placedFootprint(defs, it, H.doc())?.pads || [] : [it];
    for (const p of pads) for (const f of padFeatures(p, parent, H.doc(), defs)) {
      if (!f.drillOnly && layersMeet(f.layers, [layer]) && featureGap(f, {pts:[q], r:0}).d <= 0) return parent?.pinNets?.[p.number] ?? p.net ?? "";
    }
    return "";
  }
  const keepOpts = () => ({layer: prefs.keepout.layer || KEEPOUT, width: prefs.keepout.width, keepoutRestrictions: prefs.keepout.restrictions ?? KEEPOUT_ALL});
  const lineOpts = () => ({layer: lineLayer(), width: prefs.line.width});
  const dimOpts = () => ({...prefs.dimension, precision: prefs.dimension.precision ?? undefined});
  function arcSpec(s, q) {
    const p = s.pts;
    if (s.def.kind === "arc-center") return p.length >= 2 ? arcFromCenter(p[0], p[1], q, s.cw) : null;
    if (s.def.kind === "arc-edge") return p.length >= 1 ? arcFromEdge(p[0], q, s.flip) : null;
    if (s.def.kind === "arc-3pt") return p.length >= 2 ? arcThrough(p[0], q, p[1]) : null;
    return null;
  }
  // leaving: the tool is being left, so a pour is placed with the properties its dialog starts from.
  function closePoly(s, leaving) {
    const pts = cleanPoints(s.pts);
    if (pts.length < 3) { refuse(s, "A polygon needs at least three distinct vertices."); return; }
    if (selfIntersects(pts)) { refuse(s, "The outline crosses itself.", " Backspace removes vertices; Esc twice discards it."); return; }
    if (Math.abs(area(pts)) < 1e-9) { refuse(s, "The outline encloses no area."); return; }
    s.pts = []; s.refs = [];
    if (s.def.group === "pour") {
      const PP = globalThis.WafflePolygonPour;
      if (!PP?.open) { H.info("Polygon pours are unavailable in this build."); return; }
      const base = pourBase(), d = H.doc(), count = () => d.items.filter(i => i.kind === "polygon").length, before = count();
      if (leaving) {
        const net = PP.defaultNet(d, H.defs()), hint = pouring(d); let r;
        try { if (H.edit(() => { r = PP.place(d, H.defs(), pts, {layer: base.layer, net}, base.options); }, undefined, () => hint(r.item, PP.affected(d, [r.item.id], H.defs()))) === false) return; }
        catch (e) { s.pts = pts; s.said = e.message; H.info(e.message); return; }
        placed("Polygon pour placed on " + layerName(base.layer) + (net ? " · net " + net : "")); return;
      }
      const dlg = PP.open({...base, doc: d, defs: H.defs(), outline: pts});
      // Cancel keeps the drawn outline so it can be closed again or edited.
      dlg?.addEventListener?.("close", () => { if (count() === before && active() === s && !s.pts.length) { s.pts = pts; s.kept = true; H.info("Pour cancelled; the outline is kept. Enter reopens the properties, Esc discards it."); H.redraw(); } }, {once: true});
      H.info("Polygon outline drawn: set its properties. Then click to draw another, or Esc."); H.redraw(); return;
    }
    if (s.def.group === "cutout") {
      const layer = cutoutLayer(), it = pourCutoutItem(pts, {layer}), d = H.doc(), PP = globalThis.WafflePolygonPour;
      let repoured = 0, err = null, poured = [];
      const hint = pouring(d);
      try {
        H.edit(() => {
          d.items.push(it);
          const ids = poured = PP?.apply ? affectedPours(d, it, H.defs(), {project: H.project()}) : [];
          if (ids.length) {
            try { PP.apply(d, H.defs(), {project: H.project(), only: ids, reuse: false}); repoured = ids.length; }
            catch (e) { err = e.message; }
          }
        }, undefined, () => hint([it], poured));
        const hidden = H.hiddenLayers?.();
        if (hidden && it.layer && hidden.has(it.layer)) {
          hidden.delete(it.layer);
          try { globalThis.dispatchEvent?.(new Event("atrium-pcb-appearance")); } catch { H.redraw?.(); }
        }
        placed("Polygon pour cutout placed on " + (layer === "Multi" ? "All copper layers" : layerName(layer)) +
          (repoured ? " · repoured " + repoured + " pour" + (repoured === 1 ? "" : "s") : "") +
          (err ? " · repour failed (" + err + "); pours are marked stale" : ""));
      } catch (e) { H.info(e.message); }
      H.redraw(); return;
    }
    if (s.def.group === "board-cutout") {
      if (!placeBoardCutout(s, pts)) { s.pts = pts; s.kept = true; }
      H.redraw(); return;
    }
    if (s.def.group === "room") { placeRoom(s, pts); H.redraw(); return; }
    if (s.def.group === "keepout") commit(keepoutItem({type: "region", points: pts}, keepOpts()));
    else commit(regionItem(pts, copperOpts(s)), regionMessage(s));
  }
  function placeBoardCutout(s, pts) {
    const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, d = H.doc();
    const shape = S?.current(d);
    if (!shape || !E?.cutoutProblem) { H.info("Set the board shape first (Design → Board shape)."); return false; }
    const contour = S.fromPolygon(pts).contour;
    const problem = E.cutoutProblem(shape, contour);
    if (problem) { refuse(s, problem); return false; }
    try {
      H.edit(() => S.apply(d, E.addCutout(shape, contour), shape.source), undefined, shapeHint(d));
      placed("Board cutout placed");
      return true;
    } catch (err) { H.info(err.message); return false; }
  }
  function boardContourProblem(before, next, ci) {
    const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing;
    if (!S || !next) return null;
    if (ci != null && ci >= 0 && E?.cutoutProblem) return E.cutoutProblem(before, next.cutouts?.[ci], ci);
    if (!next.contour?.length || !(Math.abs(S.signedArea(next.contour)) >= 1e-9)) return "The board outline encloses no area.";
    const cross = S.crossingProblem(next, next.contour);
    if (cross) return cross;
    const pre = new Set(S.misplacedCutouts(before));
    return S.misplacedCutouts(next).some(i => !pre.has(i)) ? "A cutout would end up outside the board or inside another cutout." : null;
  }
  // Rooms: the Bind to choice (Tab properties), else the components selected when the tool started, else
  // (WaffleRooms.add) the components whose origin lies inside the shape.
  function roomBindings(s) {
    const out = [["", s?.members?.length ? "Selected components (" + s.members.length + ")" : "Components inside the shape"]];
    try { for (const n of globalThis.WaffleComponentClasses?.names?.(H.doc(), H.project(), {rooms: false}) || []) out.push(["class:" + n, "Component class " + n]); } catch {}
    try { for (const c of globalThis.WaffleMultichannel?.channels?.(H.project()) || []) out.push(["channel:" + c.id, "Channel " + c.label]); } catch {}
    for (const e of globalThis.WaffleMultichannel?.inlineChannels?.(H.project()) || []) out.push(["channel:" + e.channel.id, "Channel " + e.name]);
    return out;
  }
  function placeRoom(s, pts) {
    const R = globalThis.WaffleRooms, d = H.doc(), bind = roomBindings(s).some(([v]) => v && v === prefs.room.bind) ? prefs.room.bind : "";
    const spec = bind.startsWith("class:") ? {componentClass: bind.slice(6)} : bind.startsWith("channel:") ? {channel: bind.slice(8)} : s.members?.length ? {members: s.members} : {};
    let room = null;
    try { H.edit(() => { room = R.add(d, {points: pts, ...spec, project: H.project()}); }, undefined, roomsHint(d)); }
    catch (err) { H.info(err.message); return; }
    if (!room) return;
    s.members = [];  // the selection binds the first room only; later ones take the parts inside them
    const n = R.members(d, room).length;
    placed((/^room\b/i.test(room.name) ? "" : "Room ") + room.name + " placed with " + n + " component" + (n === 1 ? "" : "s") + (room.componentClass ? " of class " + room.componentClass : room.channel ? " of its channel" : ""));
  }
  function regionMessage(s) {
    const o = copperOpts(s);
    return (s.id === "pcb-fill" ? "Fill" : "Region") + " placed on " + layerName(o.layer) +
      (isCopper(o.layer) ? (o.net ? " · net " + o.net : " · no net: it joins every net it touches") : "");
  }
  function notifyPoly(msg, kind = "info") {
    if (!msg) return;
    H.info(msg);
    globalThis.WaffleToast?.show?.(msg, {kind});
  }
  function guardLockedIds(ids) {
    const E = globalThis.WafflePCBEdit;
    if (E?.guardLocked) return E.guardLocked(ids);
    const d = H.doc(), set = new Set(ids || []);
    const locked = (d?.items || []).filter(i => set.has(i.id) && i.locked);
    if (!locked.length) return true;
    notifyPoly(locked.length === 1 ? "That polygon pour is locked — unlock in Inspector" : locked.length + " objects are locked — unlock in Inspector", "warning");
    return false;
  }
  function sliceLayerOpts(s) {
    if (s.sliceIds?.length) return {ids: s.sliceIds};
    const activePane = H.panes?.()?.find?.(p => p.active);
    if (activePane?.options?.layerMode === "single") return {layers: [activeCopper()]};
    return {hiddenLayers: H.hiddenLayers?.() || new Set()};
  }
  function sliceCandidates(s) {
    const d = H.doc();
    if (!d?.items) return [];
    const opts = sliceLayerOpts(s);
    if (opts.ids?.length) {
      const set = new Set(opts.ids);
      return d.items.filter(i => i.kind === "polygon" && !i.cutout && set.has(i.id));
    }
    const allow = opts.layers ? new Set(opts.layers) : null;
    const hidden = opts.hiddenLayers ? new Set(opts.hiddenLayers) : null;
    return d.items.filter(i => i.kind === "polygon" && !i.cutout && (!allow || allow.has(i.layer)) && (!hidden || !hidden.has(i.layer)));
  }
  function finishLine(s) {
    const pts = s.pts.slice(); s.pts = [];
    if (pts.length < 2) { H.redraw(); return; }
    if (s.def.group === "polygon-slice") {
      const PP = globalThis.WafflePolygonPour, d = H.doc();
      if (!PP?.slicePolygons) { notifyPoly("Polygon pours are unavailable in this build."); H.redraw(); return; }
      const opts = {...sliceLayerOpts(s), gap: prefs.slice.gap || 0, project: H.project()};
      const check = PP.slicePolygons(d, H.defs(), pts, {...opts, dryRun: true});
      if (!check.ok) {
        if (check.reason === "locked" && check.lockedIds?.length) guardLockedIds(check.lockedIds);
        else notifyPoly(check.message, check.reason === "missed" ? "info" : "warning");
        H.redraw();
        return;
      }
      let res = null;
      const hint = pouring(d);
      try {
        H.edit(() => { res = PP.slicePolygons(d, H.defs(), pts, opts); }, undefined, () => hint(res?.sliced, res?.created, res?.cutouts, res?.repoured));
      } catch (err) {
        notifyPoly(err.message, "danger");
        H.redraw();
        return;
      }
      if (!res?.ok) { notifyPoly(res?.message || "Could not slice polygon.", "warning"); H.redraw(); return; }
      stop();
      if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
      notifyPoly(res.message, "success");
      H.redraw();
      return;
    }
    commit(s.def.group === "keepout" ? keepoutItem({type: "track", points: pts}, keepOpts()) : lineItem(pts, lineOpts()));
  }
  function dimFrom(s, q) {
    const t = s.def.dim, p = s.pts, o = dimOpts();
    if (t === "linear" || t === "aligned") {
      if (p.length < 2) return null;
      const dir = t === "linear" ? s.dir || linearDir(p[0], p[1], q) : undefined;
      return dimensionItem(t, p, {...o, dir, offset: dimensionOffset(t, p, q, dir), refs: s.refs, id: "preview-dim"});
    }
    if (t === "radial") {
      if (!p.length) return null;
      let e = q;
      if (s.circle) { const u = unit([q[0] - p[0][0], q[1] - p[0][1]]); e = [p[0][0] + u[0] * s.circle.r, p[0][1] + u[1] * s.circle.r]; }
      if (dist(p[0], e) < EPS) return null;
      return dimensionItem("radial", [p[0], e], {...o, circle: s.circle?.id, id: "preview-dim"});
    }
    if (t === "angular") {
      if (p.length < 3) return p.length === 2 ? dimensionItem("angular", [p[0], p[1], q], {...o, id: "preview-dim"}) : null;
      return dimensionItem("angular", p, {...o, radius: Math.max(dist(p[0], q), .2), reflex: s.reflex, id: "preview-dim"});
    }
    return null;
  }
  // q: the point, snapped; at: where the pointer is, for what lies under it.
  function click(q, at = q) {
    const s = active(); if (!s) return;
    const k = s.def.kind;
    if (k === "point") {
      const pp = prefs.pad;
      commit(padItem(q, {...pp, angle: s.angle}));
      if (/^\d+$/.test(pp.number)) pp.number = String(+pp.number + 1);
      return;
    }
    if (k === "rect") {
      if (!s.pts.length && s.def.group === "copper" && isCopper(regionLayer())) s.net = netUnder(at);
      s.pts.push(q);
      if (s.pts.length === 2) {
        const [a, b] = s.pts; s.pts = [];
        if (Math.abs(a[0] - b[0]) < EPS || Math.abs(a[1] - b[1]) < EPS) { H.info("Drag out a rectangle with some area."); return; }
        if (s.def.group === "board-cutout") { placeBoardCutout(s, rectPoints(a, b)); H.redraw(); return; }
        if (s.def.group === "room") { placeRoom(s, rectPoints(a, b)); H.redraw(); return; }
        if (s.def.group === "keepout") commit(keepoutItem({type: "fill", a, b}, keepOpts()));
        else commit(fillItem(a, b, copperOpts(s)), regionMessage(s));
        s.net = ""; H.redraw(); return;
      }
      H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "poly") {
      const n = s.pts.length;
      // Clicking the first vertex, or clicking the last one again (the second click of a double-click), closes.
      if (n >= 3 && (nearScreen(q, s.pts[0], 7) || dist(q, s.pts[n - 1]) < EPS)) { closePoly(s); return; }
      if (n && dist(q, s.pts[n - 1]) < EPS) return;
      if (!n && s.def.group === "copper" && isCopper(regionLayer())) s.net = netUnder(at);
      for (const v of n ? legs(s, q) : [P(q)]) if (!s.pts.length || dist(v, s.pts.at(-1)) > EPS) s.pts.push(v);
      s.kept = false; H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "line") {
      const n = s.pts.length;
      if (n >= 2 && dist(q, s.pts[n - 1]) < EPS) { finishLine(s); return; }
      if (n && dist(q, s.pts[n - 1]) < EPS) return;
      for (const v of n ? legs(s, q) : [P(q)]) if (!s.pts.length || dist(v, s.pts.at(-1)) > EPS) s.pts.push(v);
      H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "arc-center" || k === "arc-edge" || k === "arc-3pt") {
      const need = k === "arc-edge" ? 2 : 3;
      if (s.pts.length === need - 1) {
        const spec = arcSpec(s, q); s.pts = [];
        if (!spec || !(spec.r > 0)) { H.info("These points do not make an arc."); return; }
        commit(s.def.group === "keepout" ? keepoutItem({type: "arc", arc: spec}, keepOpts()) : arcItem(spec, lineOpts()));
        return;
      }
      if (s.pts.length && dist(q, s.pts.at(-1)) < EPS) return;
      s.pts.push(q); H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "dim") {
      const t = s.def.dim;
      if (t === "radial" && !s.pts.length) {
        const hit = H.hitAt?.(at), c = circleOf(hit);
        if (c && c.r > 0) { s.circle = {id: hit.id, r: c.r}; s.pts = [P(c.c)]; }
        else s.pts = [q];
        H.info(prompt(s)); H.redraw(); return;
      }
      const need = t === "angular" ? 4 : t === "radial" ? 2 : 3;
      if (s.pts.length === need - 1) {
        const it = dimFrom(s, q); s.pts = []; s.refs = []; s.circle = null; s.dir = null;
        if (!it) { H.info("Pick distinct points."); return; }
        it.id = newId(); commit(it, "Dimension placed: " + dimensionGeometry(it, {units: displayUnits()}).label);
        return;
      }
      if (s.pts.length && dist(q, s.pts.at(-1)) < EPS) return;
      if (t === "linear" || t === "aligned") s.refs.push(refAt(q));
      s.pts.push(q); H.info(prompt(s)); H.redraw(); return;
    }
    if (k === "measure") {
      const hit = H.hitAt?.(at);
      if (!hit) { H.info("Click an object."); return; }
      if (!s.first) { s.first = hit; result = null; H.info(prompt({...s, pts: [1]})); H.redraw(); return; }
      try {
        const m = measure(H.doc(), H.defs(), s.first, hit);
        result = {...m, text: (m.overlap ? "Overlapping · clearance 0" : "Clearance " + fmt(m.d)) + " (" + fmt(m.d, "other") + ")" + (m.outline ? " · unpoured polygon: outline" : "")};
        H.info(describe(s.first) + " ↔ " + describe(hit) + ": " + result.text + ". Click another pair, Esc clears.");
      } catch (err) { H.info(err.message); }
      s.first = null; H.redraw();
    }
  }
  const fmt = (mm, which) => { const u = displayUnits(), w = which === "other" ? (u === "mil" ? "mm" : "mil") : u; return A().units.format(mm, w, w === "mil" ? 2 : 4); };
  const describe = i => i.kind === "part" ? i.ref : i.kind === "track" ? "Track" + (i.net ? " " + i.net : "") : i.kind === "via" ? "Via" + (i.net ? " " + i.net : "") :
    i.kind === "pad" ? "Pad" + (i.net ? " " + i.net : "") : i.kind === "polygon" ? (i.cutout ? "Polygon cutout" : "Polygon" + (i.net ? " " + i.net : "")) : isKeepout(i) ? "Keep-out" : i.kind[0].toUpperCase() + i.kind.slice(1);
  function nearScreen(a, b, px) { const v = H.view(), s = v.worldToScreen(a), t = v.worldToScreen(b); return Math.hypot(s[0] - t[0], s[1] - t[1]) <= px; }
  function pourBase() {
    return {doc: H.doc(), defs: H.defs(), unit: H.project().units || "mm", edit: H.edit, info: H.info, layer: activeCopper(), options: {project: H.project()}};
  }

  // ---------- the live operation (editor.js liveTools): the points of a shape, or a handle being dragged
  const closable = s => s.def.kind === "poly" ? s.pts.length >= 3 : s.def.kind === "line" && s.pts.length >= 2;
  const complete = (s, leaving) => s.def.kind === "poly" ? closePoly(s, leaving) : finishLine(s);
  const live = {
    name: "shape",
    tool: "pcb-draw",
    live: () => !!vdrag || !!active() && (session.pts.length > 0 || !!session.first),
    back() {
      const s = session;
      if (vdrag || s.first) { live.cancel(); return; }
      s.pts.pop(); s.refs.length = Math.min(s.refs.length, s.pts.length); s.kept = false;
      if (!s.pts.length) s.circle = null;
      H.info(prompt(s)); H.redraw();
    },
    // Escape only cancels a slice, and discards an outline it could not place or whose pour was cancelled.
    finish(leaving) {
      const s = session;
      if (vdrag || !closable(s) || s.kept || s.def.group === "polygon-slice") return live.cancel();
      s.said = ""; complete(s, leaving);
      if (!s.pts.length) return s.said;
      if (!leaving) { s.kept = true; return ""; }
      return s.said + " " + live.cancel();
    },
    cancel() {
      if (vdrag) { vdrag = null; hover = null; clearHandleCursor(); H.info("Edit cancelled."); H.redraw(); return "Edit cancelled."; }
      const s = session, shape = s.pts.length > 0;
      s.pts = []; s.refs = []; s.first = null; s.circle = null; s.kept = false;
      H.info("Cancelled. " + prompt(s)); H.redraw();
      return shape ? "The unfinished shape was discarded." : "";
    },
    enter(p) {
      const s = active();
      if (!s || s.def.kind === "board" || s.def.kind === "room") { H.info("Edit the shape with the pointer; this tool takes no typed points."); return false; }
      click(p, H.pointer?.() || p); H.redraw();
      return true;
    }
  };

  // ---------- keys while a tool runs (Altium: Tab, Space, Shift+Space, Backspace, Enter). Escape is the editor's.
  function key(e) {
    const s = active();
    if (e.key === "Escape") { if (result) { result = null; H.redraw(); } return false; }
    if (vdrag && (e.key === "Backspace" || e.key === "Delete")) { live.cancel(); return true; }
    if (!s) return selectKey(e);
    if (e.key === "Tab") { openProperties(); return true; }
    if (e.key === "Backspace" || e.key === "Delete") {
      if (s.def.kind === "board") { boardDelete(); return true; }
      if (s.def.kind === "room") { roomDelete(s); return true; }
      if (live.live()) live.back();
      return true;
    }
    if (e.key === "Enter") {
      if (closable(s)) complete(s);
      else { const q = cursor(); if (q) click(q, H.pointer()); }
      return true;
    }
    if (e.key === " " || e.code === "Space") {
      if (e.repeat) return true;
      const k = s.def.kind;
      if (k === "point") { s.angle = mod(s.angle + (e.shiftKey ? -90 : 90), 360); H.info("Rotation " + s.angle + "°"); }
      else if ((k === "poly" || k === "line") && !e.shiftKey) { s.knee = !s.knee; H.info("Corner flipped · " + CORNER_NAMES[prefs.corner]); }
      else if (k === "poly" || k === "line") { prefs.corner = CORNERS[(CORNERS.indexOf(prefs.corner) + 1) % CORNERS.length]; H.info(CORNER_NAMES[prefs.corner]); }
      else if (k === "arc-center") { s.cw = !s.cw; H.info(s.cw ? "Clockwise" : "Counter-clockwise"); }
      else if (k === "arc-edge") { s.flip = !s.flip; H.info("Arc flipped to the other side"); }
      else if (k === "dim" && s.def.dim === "linear") { const q = cursor(); s.dir = (s.dir || (q && s.pts.length >= 2 ? linearDir(s.pts[0], s.pts[1], q) : "h")) === "h" ? "v" : "h"; H.info(s.dir === "h" ? "Horizontal" : "Vertical"); }
      else if (k === "dim" && s.def.dim === "angular") { s.reflex = !s.reflex; H.info(s.reflex ? "Outer angle" : "Inner angle"); }
      H.redraw(); return true;
    }
    return false;
  }
  function selectKey(e) {
    if ((e.key === "Delete" || e.key === "Backspace") && hover?.type === "vertex" && H.tool() === "select") {
      const it = selectedEditable(); if (!it || hover.id !== it.id) return false;
      try { const pts = deleteVertex(it.points, hover.index); applyPoints(it, pts, "Vertex removed"); }
      catch (err) { H.info(err.message); }
      hover = null; clearHandleCursor(); return true;
    }
    return false;
  }

  // ---------- vertex editing on the selected polygon / region / keep-out
  function selectedEditable() {
    if (!H || H.tool() !== "select" || !isPcb()) return null;
    const ids = H.selection(); if (ids.length !== 1) return null;
    // (By the journal's index of the board's objects; the list is read while it has none.)
    const d = H.doc(), it = globalThis.WaffleUndoStore?.documentItems?.(d, H.project?.())?.byId.get(ids[0]) ?? d.items.find(i => i.id === ids[0]);
    return editable(it) && !it.locked ? it : null;
  }
  // Handles shown at this zoom: vertices at least 6 px apart, midpoints on edges of 16 px or more.
  function visibleHandles(points, toScreen) {
    const out = [], n = points.length; let last = null;
    for (let k = 0; k < n; k++) {
      const a = toScreen(points[k]), b = toScreen(points[(k + 1) % n]);
      if (!last || Math.hypot(a[0] - last[0], a[1] - last[1]) >= 6) { out.push({type: "vertex", index: k, at: points[k], s: a}); last = a; }
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 16) { const m = mid(points[k], points[(k + 1) % n]); out.push({type: "mid", index: k, at: m, s: toScreen(m)}); }
    }
    return out;
  }
  function handleAt(points, p, px = 7) {
    const v = H.view(), s = v.worldToScreen(p);
    let best = null, bd = px;
    for (const h of visibleHandles(points, v.worldToScreen)) { const t = h.s, d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d <= bd + (h.type === "vertex" ? .5 : 0)) { bd = d; best = {type: h.type, index: h.index, at: h.at}; } }
    if (best) return best;
    const tol = 5 / v.scale(), n = points.length;
    for (let k = 0; k < n; k++) if (segPoint(p, points[k], points[(k + 1) % n]) <= tol) return {type: "edge", index: k, at: p};
    return null;
  }
  function dragPoints(d, q) {
    const {pts, h} = d;
    if (h.type === "vertex") return moveVertex(pts, h.index, q);
    if (h.type === "mid") return d.alt ? arcEdge(pts, h.index, q) : insertVertex(pts, h.index, q);
    if (h.type === "edge") return moveEdge(pts, h.index, [q[0] - d.origin[0], q[1] - d.origin[1]]);
    return pts;
  }
  // One undo step: the new outline and, for a polygon, the repour of every pour it affects
  // (Altium's polygon modify). Synchronous, so undo, redo and other edits never interleave.
  function applyPoints(it, pts, msg) {
    const check = outlineProblem(pts);
    if (check) { H.info(check + " Nothing changed."); H.redraw(); return; }
    let res = null;
    try {
      const d = H.doc(), hint = pouring(d);
      H.edit(() => { res = modifyOutline(d, H.defs(), it, pts, {project: H.project()}); }, undefined, () => hint([it], res?.touched));
      H.info(msg + (res.repoured.length ? " · repoured " + res.repoured.length + " pour" + (res.repoured.length === 1 ? "" : "s") + " (" + res.ms + " ms)" : "") + (res.error ? " · repour failed (" + res.error + "); pours are marked stale" : ""));
    } catch (err) { H.info(err.message); }
  }

  // ---------- board outline vertex editing (WaffleBoardShape vertex API)
  function boardShape() { return vdrag?.board ? vdrag.preview || vdrag.shape : globalThis.WaffleBoardShape?.current(H.doc()); }
  function boardHandleAt(shape, p) {
    const shapeEdit = globalThis.WaffleBoardShapeEditing, v = H.view(), s = v.worldToScreen(p);
    let best = null, bd = 7;
    for (const h of shapeEdit.vertices(shape)) { const t = v.worldToScreen(h.at), d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d <= bd) { bd = d; best = h; } }
    if (best) return best;
    const tol = 5 / v.scale();
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => c.forEach((g, k) => {
      if (best || g.kind !== "line") return;
      if (segPoint(p, g.a, g.b) <= tol) best = {type: "edge", ref: {contour: ci - 1, index: k}, at: p};
    }));
    return best;
  }
  function touchGrips(p, consider) {
    if (!H || !isPcb()) return;
    if (active()?.def.kind === "board") {
      const shape = boardShape();
      if (shape) {
        for (const h of globalThis.WaffleBoardShapeEditing.vertices(shape)) consider(h.at,null);
        if (boardHandleAt(shape,p)?.type === "edge") consider(p,null,1);
      }
    } else if (active()?.def.kind === "room") {
      const room = sessionRoom(active());
      if (room) for (const h of visibleHandles(room.points,H.view().worldToScreen)) consider(h.at,null);
    } else {
      const item = selectedEditable();
      if (item) for (const h of visibleHandles(item.points,H.view().worldToScreen)) consider(h.at,item);
    }
  }
  function boardDrag(d, q) {
    const S = globalThis.WaffleBoardShapeEditing, h = d.h;
    if (h.type === "vertex") return S.moveVertex(d.shape, h.ref, q);
    if (h.type === "mid") {
      if (d.alt) return S.convertToArc(d.shape, h.ref, {through: q});
      const ins = S.insertVertex(d.shape, h.ref, d.origin);
      return S.moveVertex(ins, {contour: h.ref.contour, index: h.ref.index + 1}, q);
    }
    if (h.type === "edge") {
      const c = h.ref.contour == null || h.ref.contour < 0 ? d.shape.contour : d.shape.cutouts[h.ref.contour], g = c[h.ref.index];
      const nv = normalOf(g.a, g.b), t = (q[0] - d.origin[0]) * nv[0] + (q[1] - d.origin[1]) * nv[1];
      const a = [g.a[0] + nv[0] * t, g.a[1] + nv[1] * t], b = [g.b[0] + nv[0] * t, g.b[1] + nv[1] * t];
      const next = {contour: h.ref.contour, index: (h.ref.index + 1) % c.length};
      return S.moveVertex(S.moveVertex(d.shape, h.ref, a), next, b);
    }
    return d.shape;
  }
  function boardDelete() {
    const S = globalThis.WaffleBoardShape;
    if (hover?.board !== true || hover.type !== "vertex") { H.info("Point at a vertex to delete it."); return; }
    try {
      const cur = S.current(H.doc()), next = globalThis.WaffleBoardShapeEditing.deleteVertex(cur, hover.ref);
      const problem = boardContourProblem(cur, next, hover.ref?.contour ?? -1);
      if (problem) { H.info(problem + " Nothing changed."); hover = null; clearHandleCursor(); H.redraw(); return; }
      H.edit(() => S.apply(H.doc(), next, "vertices"), undefined, shapeHint(H.doc()));
      H.info("Board vertex removed");
    } catch (err) { H.info(err.message); }
    hover = null; clearHandleCursor(); H.redraw();
  }

  // ---------- room vertex editing (WaffleRooms): the polygon handles on room.points, straight edges only
  const sessionRoom = s => s?.room ? globalThis.WaffleRooms?.list(H.doc()).find(r => r.id === s.room) || null : null;
  function roomPick(s, p) {
    const R = globalThis.WaffleRooms, room = sessionRoom(s), h = room && handleAt(room.points, p);
    if (h) { vdrag = {room: room.id, h, pts: room.points.map(q => q.slice()), origin: snapped(p), alt: false, preview: null, moved: false}; return; }
    const hit = R?.roomAt(H.doc(), p);
    if (!hit) { H.info("Click inside a room to edit its shape. Esc ends."); return; }
    if (hit.locked) { H.info("Room " + hit.name + " is locked."); return; }
    s.room = hit.id; hover = null; H.info("Editing room " + hit.name + ". " + prompt(s)); H.redraw();
  }
  // One undo step: the room's new outline, refused when it crosses itself.
  function roomPoints(id, pts, msg) {
    const R = globalThis.WaffleRooms, d = H.doc(), room = R?.list(d).find(r => r.id === id); if (!room) return;
    if (room.locked) { H.info("Room " + room.name + " is locked."); return; }
    const check = outlineProblem(pts);
    if (check) { H.info(check + " Nothing changed."); H.redraw(); return; }
    try { H.edit(() => { R.setPoints(d, room, pts); }, undefined, roomsHint(d)); H.info(msg + " · room " + room.name); }
    catch (err) { H.info(err.message); }
  }
  function roomDelete(s) {
    const room = sessionRoom(s);
    if (!room || hover?.room !== room.id || hover.type !== "vertex") { H.info("Point at a vertex to delete it."); return; }
    try { roomPoints(room.id, deleteVertex(room.points, hover.index), "Room vertex removed"); }
    catch (err) { H.info(err.message); }
    hover = null; clearHandleCursor(); H.redraw();
  }
  function clearHandleCursor() { H?.clearCursor?.("pcb-draw"); }
  function setHandleCursor(h, e) {
    if (spaceHeld || H.drag?.() || (e && (e.buttons & 6))) return;
    if (h) H.setCursor?.("pcb-draw", h.type === "vertex" ? "move" : h.type === "mid" ? "copy" : "ns-resize", {canvas: H.canvas()});
    else clearHandleCursor();
  }
  function roomHover(p, e) {
    const room = sessionRoom(active()), h = room && handleAt(room.points, p), next = h ? {...h, room: room.id} : null;
    if (next?.type !== hover?.type || next?.index !== hover?.index || next?.room !== hover?.room) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }

  // ---------- pointer
  function worldOf(e) { const c = H.canvas(), b = c.getBoundingClientRect(); return H.view().screenToWorld([e.clientX - b.left, e.clientY - b.top]); }
  const ours = e => H && e.target === H.canvas?.() && isPcb();
  function onPointerDown(e) {
    if (!ours(e) || e.button !== 0 || spaceHeld) return;
    const touch=e.pointerType==="touch", alt=e.altKey && !touch;
    if (touch && (e.ctrlKey || e.shiftKey)) return;
    const s = active(), p = worldOf(e);
    if (s?.def.kind === "board") {
      const shape = globalThis.WaffleBoardShape.current(H.doc()), h = boardHandleAt(shape, p);
      if (h) vdrag = {board: true, h, shape, origin: snapped(p), alt, preview: null};
      swallow(e); grab(e); return;
    }
    if (s?.def.kind === "room") { roomPick(s, p); swallow(e); grab(e); return; }
    if (s) { if (alt) return; swallow(e); grab(e, false); click(snapped(p), p); return; }
    if (alt && !selectedEditable()) return;
    const it = selectedEditable(); if (!it) return;
    const h = handleAt(it.points, p); if (!h) return;
    vdrag = {id: it.id, h, pts: it.points.map(q => q.slice()), origin: snapped(p), alt, preview: null, moved: false};
    hover = h.type === "vertex" ? {...h, id: it.id} : hover;
    swallow(e); grab(e);
  }
  function grab(e, capture = true) { try { H.canvas().focus(); if (capture && !globalThis.WaffleCanvasInput?.isReplay(e)) H.canvas().setPointerCapture(e.pointerId); } catch {} }
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function onPointerMove(e) {
    if (!H || !isPcb()) return;
    if (e.target !== H.canvas?.() && !vdrag) { if (hover) { hover = null; clearHandleCursor(); H.redraw(); } return; }
    const p = worldOf(e);
    if (vdrag) {
      const q = snapped(p);
      vdrag.moved = vdrag.moved || dist(q, vdrag.origin) > 1e-9;
      try { vdrag.preview = vdrag.board ? boardDrag(vdrag, q) : dragPoints(vdrag, q); } catch { /* keep the last valid preview */ }
      H.redraw(); return;
    }
    const s = active();
    if (s) { H.redraw(); return; }
    // Hover feedback over handles of the selected editable item.
    if (H.tool?.() !== "select" || H.drag?.()) { setHandleCursor(null, e); return; }
    const it = selectedEditable(), h = it && handleAt(it.points, p);
    const next = h ? {...h, id: it.id} : null;
    if ((next?.type) !== (hover?.type) || next?.index !== hover?.index) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }
  function boardHover(p, e) {
    const shape = globalThis.WaffleBoardShape?.current(H.doc()); if (!shape) return;
    const h = boardHandleAt(shape, p), next = h ? {...h, board: true} : null;
    if (next?.type !== hover?.type || next?.ref?.index !== hover?.ref?.index || next?.ref?.contour !== hover?.ref?.contour) { hover = next; H.redraw(); }
    setHandleCursor(h, e);
  }
  function onPointerUp(e) {
    if (!vdrag) return;
    const d = vdrag; vdrag = null;
    swallow(e);
    if (!d.moved || !d.preview) { H.redraw(); return; }
    if (d.board) {
      const problem = boardContourProblem(d.shape, d.preview, d.h?.ref?.contour ?? -1);
      if (problem) { H.info(problem + " Nothing changed."); H.redraw(); return; }
      try { const S = globalThis.WaffleBoardShape; H.edit(() => S.apply(H.doc(), d.preview, "vertices"), undefined, shapeHint(H.doc())); H.info("Board shape changed"); }
      catch (err) { H.info(err.message); }
      H.redraw(); return;
    }
    if (d.room) { roomPoints(d.room, d.preview, d.h.type === "vertex" ? "Room vertex moved" : d.h.type === "mid" ? "Room vertex added" : "Room edge moved"); H.redraw(); return; }
    const it = H.doc().items.find(i => i.id === d.id); if (!it) return;
    applyPoints(it, d.preview, d.h.type === "vertex" ? "Vertex moved" : d.h.type === "mid" ? (d.alt ? "Edge made an arc" : "Vertex added") : "Edge moved");
  }
  function onContext(e) {
    if (!ours(e)) return;
    // Anything less, the editor's right-click ends as Escape does.
    const s = active(); if (s && closable(s)) { swallow(e); complete(s); }
  }
  function onDblClick(e) {
    if (!ours(e)) return;
    const s = active();
    if (s) {
      // Double-click closes a shape or finishes a line (Chrome reports detail 0 on pointerdown).
      if (closable(s)) { swallow(e); complete(s); }
      return;
    }
    if (H.tool() !== "select") return;
    const hit = H.hit?.(H.canvas(), e.clientX, e.clientY)?.item;
    if (hit?.kind !== "polygon" || hit.cutout || !globalThis.WafflePolygonPour?.open) return;
    swallow(e);
    H.select([hit.id], hit.id);
    WafflePolygonPour.open({...pourBase(), polygon: hit});
  }
  function onKey(e) {
    if (!H || !isPcb()) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Without a drawing under way only Escape, Delete and Backspace mean anything here (key, selectKey).
    if (!session && e.key !== "Escape" && e.key !== "Delete" && e.key !== "Backspace") return;
    const t = e.target, tag = t?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || t?.isContentEditable || document.querySelector("dialog[open]:not(.doc-view dialog)")) return;
    // A document view (an editor tab) covers the canvas inside its stage: its keys are its own.
    if (!(t === document.body || t === H.canvas?.() || t === document.documentElement || t?.closest?.("#canvas-stage, .split-pane")) || t?.closest?.(".doc-view")) return;
    if (key(e)) swallow(e);
  }

  // ---------- rendering (navigation host renderer: world-space overlay + board handles)
  function ink(layer) { return globalThis.WafflePCBAppearance?.color?.(layer) || "#ffd400"; }
  function path(ctx, pts, closed) { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]); if (closed) ctx.closePath(); }
  function screenText(ctx, info, at, text, color = "#ffd400") {
    const [x, y] = info.worldToScreen(at);
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0);
    ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif"; const w = ctx.measureText(text).width + 10;
    ctx.fillStyle = "rgba(20,24,28,.82)"; ctx.fillRect(x + 8, y - 22, w, 18);
    ctx.fillStyle = color; ctx.textBaseline = "middle"; ctx.fillText(text, x + 13, y - 13); ctx.restore();
  }
  function drawHandles(ctx, info, pts, hot) {
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.lineWidth = 1;
    // Level of detail: crowded handles are thinned; vertices and midpoints each draw as one path.
    const list = visibleHandles(pts, info.worldToScreen), vx = new Path2DLike(), mx = new Path2DLike();
    let hotHandle = null;
    for (const h of list) {
      if (hot && hot.type === h.type && hot.index === h.index) { hotHandle = h; continue; }
      const [x, y] = h.s;
      if (h.type === "vertex") vx.rect(Math.round(x) - 3.5, Math.round(y) - 3.5, 7, 7); else mx.circle(Math.round(x) + .5, Math.round(y) + .5, 3);
    }
    ctx.strokeStyle = "#ffffff";
    mx.draw(ctx, "#3b3b3b"); vx.draw(ctx, "#ffffff");
    if (hotHandle) { const [x, y] = hotHandle.s; ctx.beginPath(); if (hotHandle.type === "vertex") ctx.rect(Math.round(x) - 3.5, Math.round(y) - 3.5, 7, 7); else ctx.arc(Math.round(x) + .5, Math.round(y) + .5, 3, 0, Math.PI * 2); ctx.fillStyle = "#ffd400"; ctx.strokeStyle = "#000"; ctx.fill(); ctx.stroke(); }
    if (hot?.type === "edge") { const n = pts.length, a = info.worldToScreen(pts[hot.index]), b = info.worldToScreen(pts[(hot.index + 1) % n]); ctx.strokeStyle = "#ffd400"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
    ctx.restore();
  }
  // Collects rects and circles and fills/strokes them as one canvas path.
  function Path2DLike() { const ops = []; return {rect: (x, y, w, h) => ops.push([0, x, y, w, h]), circle: (x, y, r) => ops.push([1, x, y, r]),
    draw(ctx, fill) { if (!ops.length) return; ctx.beginPath(); for (const o of ops) { if (o[0]) { ctx.moveTo(o[1] + o[3], o[2]); ctx.arc(o[1], o[2], o[3], 0, Math.PI * 2); } else ctx.rect(o[1], o[2], o[3], o[4]); } ctx.fillStyle = fill; ctx.fill(); ctx.stroke(); }}; }
  function vertexMarks(ctx, info, pts, closing) {
    ctx.save(); ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.globalAlpha = 1; ctx.lineWidth = 1;
    pts.forEach((p, k) => { const [x, y] = info.worldToScreen(p), on = closing && k === 0; ctx.beginPath(); ctx.rect(Math.round(x) - (on ? 5.5 : 3.5), Math.round(y) - (on ? 5.5 : 3.5), on ? 11 : 7, on ? 11 : 7);
      ctx.fillStyle = on ? "#ffd400" : "#ffffff"; ctx.strokeStyle = "#000"; ctx.fill(); ctx.stroke(); });
    ctx.restore();
  }
  function ghostPad(ctx, q, pp, angle) {
    const w = pp.w, h = pp.h; ctx.save(); ctx.translate(q[0], q[1]); ctx.rotate(angle * D2R);
    const holeOnly = pp.holeOnly === true || (pp.drill > 0 && pp.drill >= Math.min(w, h) - 1e-5);
    if (!holeOnly) {
      ctx.beginPath();
      if (pp.shape === "rect") ctx.rect(-w / 2, -h / 2, w, h); else if (pp.shape === "roundrect" && ctx.roundRect) ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) * A().padCornerRatio(pp));
      else if (pp.shape === "octagon") { const t = Math.min(w, h) * .25; path(ctx, [[-w / 2 + t, -h / 2], [w / 2 - t, -h / 2], [w / 2, -h / 2 + t], [w / 2, h / 2 - t], [w / 2 - t, h / 2], [-w / 2 + t, h / 2], [-w / 2, h / 2 - t], [-w / 2, -h / 2 + t]], true); }
      else if (w !== h && ctx.roundRect) ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) / 2); else ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    if (pp.drill > 0) {
      const drill = Math.min(pp.drill, w, h);
      ctx.globalAlpha = 1; ctx.fillStyle = "#1d6d8c";
      if (pp.slotLength > drill) {
        const r = drill / 2, half = (pp.slotLength - drill) / 2;
        ctx.save();
        if (pp.slotAngle) ctx.rotate(pp.slotAngle * D2R);
        ctx.beginPath();
        ctx.arc(-half, 0, r, Math.PI / 2, Math.PI * 1.5);
        ctx.arc(half, 0, r, -Math.PI / 2, Math.PI / 2);
        ctx.closePath();
        ctx.fill();
        if (pp.plated === false) { ctx.strokeStyle = "#9c9c9c"; ctx.lineWidth = Math.max(drill * .08, .04); ctx.stroke(); }
        ctx.restore();
      } else {
        ctx.beginPath(); ctx.arc(0, 0, drill / 2, 0, Math.PI * 2); ctx.fill();
        if (pp.plated === false) { ctx.strokeStyle = "#9c9c9c"; ctx.lineWidth = Math.max(drill * .08, .04); ctx.stroke(); }
      }
    }
    ctx.restore();
  }
  function paint(ctx, info) {
    const s = active(), px = 1 / info.scale;
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    // Measurement result: stays until Escape.
    if (result) {
      ctx.strokeStyle = "#ffd400"; ctx.fillStyle = "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([4 * px, 3 * px]);
      path(ctx, [result.pa, result.pb]); ctx.stroke(); ctx.setLineDash([]);
      for (const p of [result.pa, result.pb]) { ctx.beginPath(); ctx.arc(p[0], p[1], 3 * px, 0, Math.PI * 2); ctx.fill(); }
      screenText(ctx, info, mid(result.pa, result.pb), result.text);
    }
    const edit = !s && selectedEditable();
    if (edit) {
      const pts = vdrag && !vdrag.board && vdrag.preview && vdrag.id === edit.id ? vdrag.preview : edit.points;
      if (pts !== edit.points) { ctx.strokeStyle = selfIntersects(pts) ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, true); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = .18; ctx.fillStyle = "#ffd400"; ctx.fill(); ctx.globalAlpha = 1; }
      drawHandles(ctx, info, pts, vdrag ? null : hover?.id === edit.id ? hover : null);
    }
    if (s) paintSession(ctx, info, s, px);
    ctx.restore();
  }
  function paintSession(ctx, info, s, px) {
    const k = s.def.kind, q = cursor();
    if (k === "board") {
      if (vdrag?.preview) {
        const S = globalThis.WaffleBoardShape, ci = vdrag.h?.ref?.contour ?? -1;
        const target = ci >= 0 ? vdrag.preview.cutouts?.[ci] : vdrag.preview.contour;
        if (target?.length) {
          const pts = S.flattenContour(target);
          ctx.strokeStyle = boardContourProblem(vdrag.shape, vdrag.preview, ci) ? "#ff3b30" : "#ffd400";
          ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, true); ctx.stroke(); ctx.setLineDash([]);
        }
      }
      if (hover?.board && hover.type === "edge") { const S = globalThis.WaffleBoardShape, sh = S.current(H.doc()), c = hover.ref.contour < 0 ? sh.contour : sh.cutouts[hover.ref.contour], g = c?.[hover.ref.index]; if (g?.kind === "line") { ctx.strokeStyle = "#ffd400"; ctx.lineWidth = 3 * px; path(ctx, [g.a, g.b]); ctx.stroke(); } }
      return;
    }
    if (k === "room") {
      const room = sessionRoom(s); if (!room) return;
      const pts = vdrag?.room === room.id && vdrag.preview ? vdrag.preview : room.points;
      if (pts !== room.points) { ctx.strokeStyle = selfIntersects(pts) ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.5 * px; ctx.setLineDash([5 * px, 3 * px]); path(ctx, pts, true); ctx.stroke(); ctx.setLineDash([]); }
      drawHandles(ctx, info, pts, vdrag ? null : hover?.room === room.id ? hover : null);
      return;
    }
    if (!q) return;
    const group = s.def.group, layer = group === "keepout" ? (prefs.keepout.layer === KEEPOUT ? KEEPOUT : prefs.keepout.layer) : group === "cutout" ? cutoutLayer() : group === "line" ? lineLayer() : group === "dimension" ? prefs.dimension.layer : group === "pad" ? (prefs.pad.drill > 0 ? "Multi" : prefs.pad.layer === "Multi" ? "Top" : prefs.pad.layer) : copperOpts().layer;
    const color = group === "pour" ? ink(activeCopper()) : group === "room" ? "#b07cff" : group === "board-cutout" ? "#ff9f1a" : ink(layer);  // rooms.js PALETTE[0]
    ctx.globalAlpha = .7; ctx.strokeStyle = ctx.fillStyle = color;
    const width = group === "keepout" ? prefs.keepout.width : group === "line" ? prefs.line.width : 0;
    ctx.lineWidth = Math.max(width, 1.5 * px);
    if (k === "point") { ghostPad(ctx, q, prefs.pad, s.angle); }
    else if (k === "rect") {
      if (s.pts.length) {
        const r = rectPoints(s.pts[0], q);
        if (group === "board-cutout") {
          const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, sh = S?.current(H.doc());
          const bad = Math.abs(q[0] - s.pts[0][0]) >= EPS && Math.abs(q[1] - s.pts[0][1]) >= EPS && sh && E?.cutoutProblem ? !!E.cutoutProblem(sh, S.fromPolygon(r).contour) : false;
          if (bad) ctx.strokeStyle = ctx.fillStyle = "#ff3b30";
          path(ctx, r, true); ctx.globalAlpha = .18; ctx.fill(); ctx.globalAlpha = .9; ctx.lineWidth = 1.5 * px; ctx.setLineDash([4 * px, 3 * px]); ctx.stroke(); ctx.setLineDash([]);
        } else {
          path(ctx, r, true); ctx.globalAlpha = .45; ctx.fill(); ctx.globalAlpha = .9; ctx.lineWidth = 1.5 * px; ctx.stroke();
        }
        screenText(ctx, info, q, fmt(Math.abs(q[0] - s.pts[0][0])) + " × " + fmt(Math.abs(q[1] - s.pts[0][1])));
      }
    } else if (k === "poly" || k === "line") {
      if (s.pts.length) {
        const pts = [...s.pts, ...legs(s, q)];
        let bad = k === "poly" ? (pts.length >= 4 && selfIntersects(pts)) : (group === "polygon-slice" && !!globalThis.WafflePolygonPour?.polylineSelfIntersects?.(pts));
        if (group === "polygon-slice") {
          const PP = globalThis.WafflePolygonPour, gap = prefs.slice.gap || 0;
          if (!bad && PP?.slicePolygonPoints) {
            const cands = sliceCandidates(s);
            const cacheKey = gap + "|" + pts.map(p => p[0] + "," + p[1]).join(";") + "|" + cands.map(p => p.id).join(",");
            let hitIds = s._sliceHi?.key === cacheKey ? s._sliceHi.ids : null;
            if (!hitIds) {
              hitIds = new Set();
              let lx0 = Infinity, ly0 = Infinity, lx1 = -Infinity, ly1 = -Infinity;
              for (const p of pts) { if (p[0] < lx0) lx0 = p[0]; if (p[0] > lx1) lx1 = p[0]; if (p[1] < ly0) ly0 = p[1]; if (p[1] > ly1) ly1 = p[1]; }
              const pad = gap / 2 + 1e-4;
              lx0 -= pad; ly0 -= pad; lx1 += pad; ly1 += pad;
              for (const poly of cands) {
                const outline = poly.points?.length ? poly.points : poly.outline;
                if (!outline?.length) continue;
                let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
                for (const p of outline) { if (p[0] < ox0) ox0 = p[0]; if (p[0] > ox1) ox1 = p[0]; if (p[1] < oy0) oy0 = p[1]; if (p[1] > oy1) oy1 = p[1]; }
                if (ox1 < lx0 || ox0 > lx1 || oy1 < ly0 || oy0 > ly1) continue;
                if (PP.slicePolygonPoints(outline, pts, gap).length > 0) hitIds.add(poly.id);
              }
              s._sliceHi = {key: cacheKey, ids: hitIds};
            }
            for (const poly of cands) {
              if (!hitIds.has(poly.id)) continue;
              const outline = poly.points?.length ? poly.points : poly.outline;
              if (!outline?.length) continue;
              const hi = poly.locked ? "#ff3b30" : "#ffd400";
              path(ctx, outline, true);
              ctx.globalAlpha = .16; ctx.fillStyle = hi; ctx.fill();
              ctx.globalAlpha = .85; ctx.strokeStyle = hi; ctx.lineWidth = 2 * px; ctx.stroke();
            }
          }
          if (gap > 0) {
            ctx.globalAlpha = .22; ctx.strokeStyle = bad ? "#ff3b30" : "#ffd400"; ctx.lineWidth = gap;
            path(ctx, pts); ctx.stroke();
          }
          ctx.globalAlpha = .95; ctx.strokeStyle = bad ? "#ff3b30" : "#ffd400"; ctx.lineWidth = 1.75 * px;
          ctx.setLineDash([6 * px, 4 * px]); path(ctx, pts); ctx.stroke(); ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          vertexMarks(ctx, info, s.pts, false);
          screenText(ctx, info, q, fmt(dist(s.pts.at(-1), q)) + (gap > 0 ? " · gap " + fmt(gap) : ""));
        } else {
          if (!bad && group === "board-cutout" && pts.length >= 3) {
            const S = globalThis.WaffleBoardShape, E = globalThis.WaffleBoardShapeEditing, sh = S?.current(H.doc()), cp = cleanPoints(pts);
            if (cp.length >= 3 && sh && E?.cutoutProblem) bad = !!E.cutoutProblem(sh, S.fromPolygon(cp).contour);
          }
          if (bad) ctx.strokeStyle = ctx.fillStyle = "#ff3b30";
          const dashed = group === "cutout" || group === "board-cutout";
          if (k === "poly" && pts.length >= 3) { path(ctx, pts, true); ctx.globalAlpha = dashed ? .16 : .25; ctx.fill(); ctx.globalAlpha = .9; }
          ctx.lineWidth = k === "poly" ? 1.5 * px : Math.max(width, 1.5 * px);
          if (dashed) ctx.setLineDash([4 * px, 3 * px]);
          path(ctx, pts); ctx.stroke();
          if (dashed) ctx.setLineDash([]);
          if (k === "poly" && pts.length >= 3) { ctx.setLineDash([4 * px, 3 * px]); ctx.lineWidth = 1 * px; path(ctx, [q, s.pts[0]]); ctx.stroke(); ctx.setLineDash([]); }
          ctx.globalAlpha = 1;
          if (k === "poly") vertexMarks(ctx, info, s.pts, s.pts.length >= 3 && nearScreen(snapped(H.pointer()), s.pts[0], 7));
          screenText(ctx, info, q, fmt(dist(s.pts.at(-1), q)));
        }
      }
    } else if (k.startsWith("arc")) {
      const spec = arcSpec(s, q);
      if (spec && spec.r > 0) { path(ctx, projectedArc(spec.c, spec.r, spec.start, spec.sweep)); ctx.stroke(); screenText(ctx, info, q, "R " + fmt(spec.r) + " · " + Math.abs(spec.sweep).toFixed(1) + "°"); }
      else if (s.pts.length) { ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]); path(ctx, [s.pts.at(-1), q]); ctx.stroke(); ctx.setLineDash([]); }
    } else if (k === "dim") {
      const it = dimFrom(s, q);
      if (it) { ctx.globalAlpha = .85; drawDimension(ctx, it, {scale: info.scale, ink: ink(it.layer), units: displayUnits()}); }
      else if (s.pts.length) { ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]); path(ctx, [s.pts.at(-1), q]); ctx.stroke(); ctx.setLineDash([]); }
    } else if (k === "measure" && s.first) {
      ctx.globalAlpha = .5; ctx.fillStyle = ctx.strokeStyle = "#ffd400";
      for (const f of itemFeatures(s.first, H.defs(), H.doc())) { ctx.lineWidth = Math.max(2 * (f.r || 0), 2 * px); if (f.filled) { path(ctx, f.pts, true); ctx.fill(); } else if (f.pts.length === 1) { ctx.beginPath(); ctx.arc(f.pts[0][0], f.pts[0][1], Math.max(f.r, 2 * px), 0, Math.PI * 2); ctx.fill(); } else { path(ctx, f.pts); ctx.stroke(); } }
    }
    // Cross-hair at the snapped cursor.
    ctx.globalAlpha = 1; ctx.strokeStyle = "#ffd400"; ctx.lineWidth = px; ctx.beginPath();
    ctx.moveTo(q[0] - 6 * px, q[1]); ctx.lineTo(q[0] + 6 * px, q[1]); ctx.moveTo(q[0], q[1] - 6 * px); ctx.lineTo(q[0], q[1] + 6 * px); ctx.stroke();
  }
  function render(d, info) {
    if (!info?.active || d.kind !== "pcb") return null;
    const s = active(), out = {};
    if (s?.def.kind === "board") {
      const S = globalThis.WaffleBoardShape, shape = vdrag?.board && vdrag.preview ? vdrag.preview : S?.current(d);
      if (shape) { out.boardHandles = globalThis.WaffleBoardShapeEditing.vertices(shape); if (hover?.board && hover.type !== "edge") out.boardHandleActive = hover; }
    }
    if (s || result || selectedEditable()) out.overlay = paint;
    return Object.keys(out).length ? out : null;
  }

  // ---------- properties (Tab mid-placement, and the Properties panel while a tool runs)
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  // The board's net names, offered under a net field as it is typed in. The list is filled when such a field
  // takes the focus, and again only when a name came or went: the names are a tally the change summary keeps
  // from edit to edit (edit-summary.js), so that building a field reads no board.
  let netTally = null;
  const netsOf = (i, d, f, add) => { if (i.net) add(i.net); if (i.pinNets) for (const n of Object.values(i.pinNets)) if (n) add(n); };
  const byName = (a, b) => a.localeCompare(b, "en", {numeric: true});
  function offerNets(dl) {
    const E = globalThis.WaffleEditSummary, d = H.doc();
    if (!E?.tally) { const set = new Set(); for (const i of d.items) netsOf(i, d, null, n => set.add(n)); dl.replaceChildren(...[...set].sort(byName).map(n => new Option(n, n))); return; }
    netTally ||= E.tally({keys: netsOf, outside: () => false});
    const T = netTally.read(d, {project: H.project?.(), defs: H.defs?.()});
    // (The list remembers the tally it was filled from weakly: it outlives the project.)
    if (T.kept && dl._filled?.deref() === T && dl._version === T.version) return;
    dl.replaceChildren(...[...T.counts.keys()].sort(byName).map(n => new Option(n, n)));
    dl._filled = new WeakRef(T); dl._version = T.version;
  }
  // One field row. f: {label, value, set, type:"length"|"number"|"text"|"select"|"check"|"net", values:[[v,label]]}
  // A row is a property row and a unit sits inside its field. A check is a switch in Properties and a checkbox with
  // its label in the value column in the tool's properties dialog (.pcbdraw-fields).
  function field(parent, f) {
    const prop = !parent.matches?.(".pcbdraw-fields"), check = f.type === "check";
    if (f.type === "segmented") {
      const row = el("div", null, "ui-prop-row");
      const group = el("div", null, "ui-segmented");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", f.label);
      let first = null;
      for (const [v, text] of f.values) {
        const b = el("button", text, "ui-segment");
        b.type = "button"; b.value = v; b.setAttribute("aria-pressed", String(v === f.value));
        b.onclick = () => {
          if (v === f.value) return;
          const d = parent.ownerDocument || document;
          const scope = parent.closest?.("#inspector, .pcbdraw-props, dialog") || parent.parentNode || d;
          const wasFocused = d.activeElement === b;
          f.value = v;
          for (const btn of group.children) btn.setAttribute("aria-pressed", String(btn.value === v));
          f.set(v);
          H.redraw();
          if (wasFocused && !b.isConnected) {
            scope.querySelector?.(`[aria-label="${f.label}"] button[value="${v}"]`)?.focus?.({preventScroll: true});
          }
        };
        group.append(b);
        first ??= b;
      }
      const name = WaffleNavCommon.elWithAttributes("span", f.label, null, {title: f.label});
      row.append(name, group);
      parent.append(row);
      return first;
    }
    const l = el("label", null, check ? (prop ? "ui-switch-row" : "ui-checkbox-row") : "ui-prop-row"), U = A().units, u = displayUnits();
    let inp;
    if (f.type === "select") { inp = el("select"); for (const [v, t] of f.values) inp.add(new Option(t, v)); inp.value = f.value ?? ""; }
    else if (check) { inp = el("input"); inp.type = "checkbox"; inp.checked = !!f.value; if (prop) inp.setAttribute("role", "switch"); }
    else {
      inp = el("input"); inp.type = "text"; inp.autocomplete = "off"; inp.spellcheck = false;
      if (f.type === "length") { inp.inputMode = "decimal";inp.dataset.unit=u; inp.value = f.value == null ? "" : String(U.value(f.value, u)); inp.title = "Value in " + u + ". Suffixes such as mil, mm or in are accepted."; }
      else inp.value = f.value ?? "";
      if (f.type === "number" || f.type === "percent") {inp.inputMode="decimal";inp.dataset.numericUnit=f.type==="percent"?"%":f.unit || "";}
      if (f.type === "net") { const id = "pcbdraw-nets"; let dl = document.getElementById(id); if (!dl) { dl = el("datalist"); dl.id = id; document.body.append(dl); } inp.setAttribute("list", id); inp.onfocus = () => offerNets(dl); }
    }
    const label = f.type === "length" ? f.label + " (" + u + ")" : f.label;
    inp.classList.add(check ? (prop ? "ui-switch" : "ui-checkbox") : "ui-field");
    inp.setAttribute("aria-label", label);
    if(f.numeric)globalThis.WaffleLazy?.numericField?.(inp,{...f.numeric,unit:f.type==="length"?u:f.numeric.unit});
    // The field shows another value: that of the next object a kept Properties form serves (inspectItem).
    inp._put = v => {
      f.value = v;
      if (check) inp.checked = !!v;
      else if (f.type === "length") inp.value = v == null ? "" : String(U.value(v, u));
      else inp.value = v ?? "";
    };
    inp.onchange = () => {
      let v = f.type === "check" ? inp.checked : inp.value;
      if (f.type === "length") { v = U.parse(inp.value, u); if (!Number.isFinite(v) || v < (f.min ?? 0)) { H.info("Enter a length such as 0.25mm or 10mil."); inp.value = f.value == null ? "" : String(U.value(f.value, u)); return; } }
      if (f.type === "number") { v = +inp.value; if (!Number.isFinite(v)) { H.info("Enter a number."); inp.value = f.value ?? ""; return; } }
      if (f.type === "percent") { v = +inp.value; if (!inp.value.trim() || !Number.isFinite(v) || v<0 || v>100) { H.info("Enter a percentage from 0 to 100."); inp.value=f.value; return; } }
      f.value = v; f.set(v); H.redraw();
    };
    // A property row: the caption drops a unit suffix such as "(°)" and the unit shows inside the field.
    const m = / \(([^()]{1,4})\)$/.exec(f.label), unit = f.type === "length" ? u : f.type === "select" ? "" : m?.[1], caption = m ? f.label.slice(0, m.index) : f.label;
    const name = WaffleNavCommon.elWithAttributes("span", prop || !check ? caption : "", null, {title: caption}); // a narrow dock ellipsizes it
    if (check) { const row = el("div", null, "ui-prop-row"); l.append(inp); if (!prop) l.append(el("span", f.label)); row.append(name, l); parent.append(row); return inp; }
    l.append(name, unit ? WaffleNavCommon.measure(inp, unit) : inp);
    parent.append(l);
    return inp;
  }
  const layerChoices = list => list.map(l => [l, layerName(l)]);
  const cornerField=(pad,set)=>({label:"Corner radius (%)",value:r6(A().padCornerRatio(pad)*200),type:"percent",set:v=>set(v/200)});
  const defaultSlotLength = pad => globalThis.WafflePCBAppearance.defaultSlotLength(pad);
  function refreshToolProps() {
    H.inspect?.();
    if (dialog?.open && dialog._refresh) dialog._refresh();
  }
  function toolFields(s) {
    const g = s.def.group, out = [];
    if (g === "pad") {
      const pp = prefs.pad;
      const applyPadPref = (key, v) => {
        const hadDrill = pp.drill > 0, hadSlot = pp.slotLength > pp.drill, prevDrill = pp.drill, prevLayer = pp.layer;
        const next = A().padDimensions(pp, key, v);
        pp[key] = Object.hasOwn(next, key) ? next[key] : 0;
        pp.drill = next.drill || 0;
        pp.layer = next.layer || "Top";
        pp.slotLength = next.slotLength || 0;
        pp.slotAngle = next.slotAngle || 0;
        if (Object.hasOwn(next, "plated")) pp.plated = next.plated;
        else if (!(pp.drill > 0)) pp.plated = true;
        if (hadDrill !== (pp.drill > 0) || hadSlot !== (pp.slotLength > pp.drill) || prevDrill !== pp.drill || prevLayer !== pp.layer || pp[key] !== v) refreshToolProps();
      };
      out.push({label: "Designator", value: pp.number, set: v => pp.number = v, type: "text"},
        {label: "Shape", value: pp.shape, set: v => { pp.shape = v; refreshToolProps(); }, type: "select", values: SHAPES.map(x => [x, x[0].toUpperCase() + x.slice(1)])},
        {label: "X size", value: pp.w, set: v => applyPadPref("w", v), type: "length", min: .001},
        {label: "Y size", value: pp.h, set: v => applyPadPref("h", v), type: "length", min: .001},
        {label: "Hole (0 = SMD)", value: pp.drill, set: v => applyPadPref("drill", v), type: "length"});
      if (pp.drill > 0) {
        const isSlot = pp.slotLength > pp.drill;
        out.push({label: "Hole shape", value: isSlot ? "slot" : "round", type: "segmented", values: [["round", "Round"], ["slot", "Slot"]],
          set: v => applyPadPref("slotLength", v === "slot" ? defaultSlotLength(pp) : 0)});
        if (isSlot) {
          out.push(
            {label: "Slot length", value: pp.slotLength, type: "length", min: 0, set: v => applyPadPref("slotLength", v)},
            {label: "Slot angle (°)", value: pp.slotAngle || 0, type: "number", unit: "deg", set: v => applyPadPref("slotAngle", v)}
          );
        }
      }
      out.push(
        {label: "Layer", value: pp.layer, set: v => pp.layer = v, type: "select", values: layerChoices(["Multi", ...copperLayers()])},
        ...(pp.drill > 0 ? [{label: "Plated", value: pp.plated, set: v => pp.plated = v, type: "check"}] : []),
        {label: "Net", value: pp.net, set: v => pp.net = v, type: "net"},
        {label: "Rotation (°)", value: s.angle, set: v => { s.angle = mod(v, 360); pp.angle = s.angle; }, type: "number", unit: "deg"});
      if (pp.shape === "roundrect") out.push(cornerField(pp, r => pp.roundrectRadiusRatio = r));
    } else if (g === "copper") {
      const rl = regionLayer();
      out.push({label: "Layer", value: rl, set: v => { prefs.copper.layer = v; H.inspect?.(); }, type: "select", values: layerChoices(allDrawLayers())});
      if (isCopper(rl)) out.push({label: "Net", value: prefs.copper.net, set: v => prefs.copper.net = v, type: "net"});
    } else if (g === "cutout") {
      out.push({label: "Layer", value: cutoutLayer(), set: v => { prefs.cutout.layer = v; H.inspect?.(); }, type: "select",
        values: [...layerChoices(copperLayers()), ["Multi", "All copper layers"]]});
    } else if (g === "polygon-slice") {
      out.push({label: "Gap", value: prefs.slice.gap, set: v => { prefs.slice.gap = v; H.inspect?.(); }, type: "length", min: 0});
    } else if (g === "keepout") {
      out.push({label: "Keep-out layer", value: prefs.keepout.layer, set: v => prefs.keepout.layer = v, type: "select", values: [[KEEPOUT, "All layers (Keep-Out Layer)"], ...layerChoices(copperLayers())]});
      if (s.def.shape === "track" || s.def.shape === "arc") out.push({label: "Width", value: prefs.keepout.width, set: v => prefs.keepout.width = v, type: "length"});
    } else if (g === "line") {
      out.push({label: "Layer", value: lineLayer(), set: v => prefs.line.layer = v, type: "select", values: layerChoices(allDrawLayers())},
        {label: "Width", value: prefs.line.width, set: v => prefs.line.width = v, type: "length", min: 0});
    } else if (g === "dimension") {
      const dp = prefs.dimension;
      out.push({label: "Layer", value: dp.layer, set: v => dp.layer = v, type: "select", values: layerChoices(dimLayers())},
        {label: "Line width", value: dp.width, set: v => dp.width = v, type: "length", min: .001}, {label: "Text height", value: dp.textHeight, set: v => dp.textHeight = v, type: "length", min: .05},
        {label: "Units", value: dp.units, set: v => dp.units = v, type: "select", values: [["auto", "Board units"], ["mm", "mm"], ["mil", "mil"], ["in", "in"]]},
        {label: "Decimals", value: dp.precision ?? "", set: v => dp.precision = v === "" ? null : Math.max(0, Math.min(6, Math.round(+v))), type: "text"},
        {label: "Export to Gerber/DXF (Mechanical 2 and up, overlay)", value: dp.export, set: v => dp.export = v, type: "check"});
    }
    if (g === "room") out.push({label: "Bind to", value: roomBindings(s).some(([v]) => v === prefs.room.bind) ? prefs.room.bind : "", set: v => prefs.room.bind = v, type: "select", values: roomBindings(s)});
    if (s.def.kind === "poly" || s.def.kind === "line") out.push({label: "Corner mode", value: prefs.corner, set: v => prefs.corner = v, type: "select", values: CORNERS.map(c => [c, CORNER_NAMES[c]])});
    return out;
  }
  const renderKeepoutRestrictions = (parent, itemsOrRead, onToggle, opts) => WaffleNavCommon.renderKeepoutRestrictions(parent, itemsOrRead, onToggle, opts);
  /** Properties panel while a draw tool runs (editor inspect() hook). Returns true when shown. */
  function inspectTool(panel) {
    const s = active(); if (!s) return false;
    const sec = el("section", null, "inspect-section pcbdraw-tool"); sec.append(el("h3", s.def.title.replace(/^Place /, "")));
    for (const f of toolFields(s)) field(sec, f);
    if (s.def.group === "keepout") {
      renderKeepoutRestrictions(sec, prefs.keepout.restrictions ?? KEEPOUT_ALL, (key, on) => {
        const bit = keepoutBit(key), cur = prefs.keepout.restrictions ?? KEEPOUT_ALL;
        prefs.keepout.restrictions = on ? (cur | bit) : (cur & ~bit);
        if (dialog?.open && dialog._refresh) dialog._refresh();
        H.redraw();
      }, {doc: sec.ownerDocument});
    }
    if (s.def.group === "pour") {
      const b = el("button", "Pour the board outline…"); b.type = "button";
      globalThis.WaffleUI?.button(b, "secondary");
      b.onclick = () => { const d = H.doc(); if (!d.outline?.length) { H.info("Set the board perimeter first."); return; } globalThis.WafflePolygonPour?.open({...pourBase(), doc: d, outline: d.outline.map(p => [...p])}); };
      sec.append(b);
    }
    sec.append(el("p", prompt(s), "pcbdraw-hint"));
    panel.append(sec); return true;
  }
  function openProperties() {
    const s = active(); if (!s || typeof document === "undefined") return;
    dialog?.close?.();
    const body = el("div", null, "pcbdraw-fields");
    const fillBody = () => {
      body.replaceChildren();
      const list = toolFields(s); let first = null;
      for (const f of list) { const i = field(body, f); first ??= i; }
      if (s.def.group === "keepout") {
        const res = renderKeepoutRestrictions(body, prefs.keepout.restrictions ?? KEEPOUT_ALL, (key, on) => {
          const bit = keepoutBit(key), cur = prefs.keepout.restrictions ?? KEEPOUT_ALL;
          prefs.keepout.restrictions = on ? (cur | bit) : (cur & ~bit);
          H.inspect?.();
          H.redraw();
        }, {doc: body.ownerDocument});
        first ??= res.inputs.track;
      }
      if (!list.length && s.def.group !== "keepout") body.append(el("p", "This tool has no properties."));
      return first;
    };
    const first = fillBody();
    // Every edit applies as it is made, so the one way out is Resume (and Escape). Enter in a field commits that
    // field and leaves the dialog open, as on main.
    const dlg = dialog = WaffleShell.dialog({title: s.def.title, label: s.def.title + " properties", size: "small", labelWidth: 120, className: "pcbdraw-props",
      body: [body], initialFocus: first, actions: [{label: "Resume", role: "primary dismiss", default: false}],
      onClose: () => { if (dialog === dlg) dialog = null; try { H.canvas().focus(); } catch {} H.redraw(); }});
    dlg._refresh = fillBody;
  }
  /** Extra Properties rows for a selected board object (editor inspect() hook). */
  function inspectItem(sec, item) {
    if (!H || !item || !isPcb()) return;
    const d = H.doc();
    const edit = fn => { try { H.edit(fn, undefined, [item]); } catch (e) { H.info(e.message); } };
    const set = (key, v) => H.setField([item], key, v, {doc: d});
    const add = f => field(sec, f);
    // A form built for one object serves the next of its kind (Properties in editor.js, showForm). Each make-up
    // below says which objects it can take, and shows the next one in the fields it built (rebinds).
    const rebinds = H.ui?.rebinds || (() => {});
    if (item.kind === "pad") {
      // The form serves another pad of the same make-up (Properties in editor.js, showForm): its rows follow
      // whether it is a rounded rectangle, has a hole and the hole is a slot. Each field is given that pad's
      // value (shown), and the numeric entries are stored on it (wired).
      const shown = [], wired = [];
      const designator = add({label: "Designator", value: item.number || "", set: v => set("number", v), type: "text"});
      const shape = add({label: "Shape", value: item.shape || "round", set: v => set("shape", v), type: "select", values: SHAPES.map(x => [x, x])});
      shown.push(() => { designator._put(item.number || ""); shape._put(item.shape || "round"); });
      const rounded = item.shape === "roundrect";
      if (rounded) { const corner = add(cornerField(item,r=>set("roundrectRadiusRatio",r))); shown.push(() => corner._put(cornerField(item).value)); }
      const docId=H.doc().id;
      const address=key=>({scope:"item",documentId:docId,itemId:item.id,path:[key]});
      const numeric=(input,spec)=>{wired.push(()=>globalThis.WaffleLazy?.numericField?.(input,spec()));};
      const applyDim=(key,v)=>{
        const hadDrill=item.drill>0, hadSlot=item.slotLength>item.drill;
        set(key,v);
        if(hadDrill!==(item.drill>0) || hadSlot!==(item.slotLength>item.drill)) H.inspect?.();
      };
      for(const [key,label] of /** @type {const} */ ([["w","X size"],["h","Y size"],["drill","Hole"]])) {
        const spec=A().padNumericSpec(key);
        const size=add({label,value:item[key] ?? 0,type:"length",min:spec.min,
          numeric:{...spec,target:address(key),locals:()=>globalThis.WaffleNumericFields.geometryLocals(item,docId)},
          set:v=>applyDim(key,v)});
        numeric(size,()=>({...spec,target:address(key),locals:()=>globalThis.WaffleNumericFields.geometryLocals(item,docId),unit:displayUnits()}));
        shown.push(()=>size._put(item[key] ?? 0));
      }
      const drilled = item.drill > 0, isSlot = drilled && item.slotLength > item.drill;
      if (drilled) {
        add({label: "Hole shape", value: isSlot ? "slot" : "round", type: "segmented", values: [["round", "Round"], ["slot", "Slot"]],
          set: v => applyDim("slotLength", v === "slot" ? defaultSlotLength(item) : 0)});
        if (isSlot) {
          const slSpec = A().padNumericSpec("slotLength"), saSpec = A().padNumericSpec("slotAngle");
          const length = add({label: "Slot length", value: item.slotLength, type: "length", min: slSpec.min,
            numeric: {...slSpec, target: address("slotLength"), locals: () => globalThis.WaffleNumericFields.geometryLocals(item, docId)},
            set: v => applyDim("slotLength", v)});
          const angle = add({label: "Slot angle (°)", value: item.slotAngle || 0, type: "number", unit: "deg",
            numeric: {...saSpec, target: address("slotAngle")},
            set: v => applyDim("slotAngle", v)});
          numeric(length, () => ({...slSpec, target: address("slotLength"), locals: () => globalThis.WaffleNumericFields.geometryLocals(item, docId), unit: displayUnits()}));
          numeric(angle, () => ({...saSpec, target: address("slotAngle")}));
          shown.push(() => { length._put(item.slotLength); angle._put(item.slotAngle || 0); });
        }
      }
      const layer = add({label: "Layer", value: item.layer || "Multi", set: v => set("layer", v), type: "select", values: layerChoices(["Multi", ...copperLayers()])});
      const turn = add({label: "Rotation (°)", value: item.angle || 0, set: v => set("angle", v), type: "number",unit:"deg",
        numeric:{...A().padNumericSpec("angle"),target:address("angle")}});
      numeric(turn, () => ({...A().padNumericSpec("angle"), target: address("angle")}));
      shown.push(() => { layer._put(item.layer || "Multi"); turn._put(item.angle || 0); });
      rebinds({free: "*", can: next => next.kind === "pad" && (next.shape === "roundrect") === rounded && (next.drill > 0) === drilled && (drilled && next.slotLength > next.drill) === isSlot,
        to(next) { item = next; for (const show of shown) show(); for (const wire of wired) wire(); }});
      return;
    }
    if (item.kind === "polygon") {
      if (item.cutout) {
        const layers = copperLayers(), known = l => !l || l === "Multi" || layers.includes(l);
        const name = add({label: "Name", value: item.name || "", set: v => set("name", v), type: "text"});
        const opts = [...layerChoices(layers), ["Multi", "All copper layers"]];
        if (item.layer && item.layer !== "Multi" && !layers.includes(item.layer)) opts.unshift([item.layer, layerName(item.layer)]);
        const layer = add({label: "Layer", value: item.layer || "Top", type: "select", values: opts, set: v => {
          if (v === item.layer) return;
          const PP = globalThis.WafflePolygonPour;
          try {
            let poured = [];
            const hint = pouring(d);
            H.edit(() => {
              const before = PP?.apply ? affectedPours(d, item, H.defs(), {project: H.project()}) : [];
              item.layer = v;
              const after = PP?.apply ? affectedPours(d, item, H.defs(), {project: H.project()}) : [];
              const ids = poured = [...new Set([...before, ...after])];
              if (ids.length) {
                try { PP.apply(d, H.defs(), {project: H.project(), only: ids, reuse: false}); } catch (e) { H.info("Repour failed: " + e.message); }
              }
            }, undefined, () => hint([item], poured));
          } catch (e) { H.info(e.message); }
        }});
        sec.append(el("p", "Drag vertex handles to reshape, midpoints to add a vertex, edges to move them.", "pcbdraw-hint"));
        // Another cutout on a layer the choice offers: its name and its layer are shown.
        if (known(item.layer)) rebinds({free: "*", can: next => !!next.cutout && known(next.layer), to(next) { item = next; name._put(next.name || ""); layer._put(next.layer || "Top"); }});
        return;
      }
      const layer = add({label: "Layer", value: item.layer || "Top", set: v => set("layer", v), type: "select", values: layerChoices([...new Set([...copperLayers(), item.layer || "Top"])])});
      const net = add({label: "Net", value: item.net || "", set: v => set("net", v), type: "net"});
      sec.append(el("p", "Drag vertex handles to reshape, midpoints to add a vertex, edges to move them. Double-click for pour properties.", "pcbdraw-hint"));
      rebinds({free: "*", can: next => !next.cutout && [item, next].every(p => copperLayers().includes(p.layer || "Top")), to(next) { item = next; layer._put(next.layer || "Top"); net._put(next.net || ""); }});
      return;
    }
    // Display the former editor's fitted properties for legacy paths. Only an
    // explicit change to an arc property replaces their stored chords with a curve.
    const arcOf = i => i.arc === true ? nativeArc(arcFit(i.points)) : A().pathArc(i);
    let arc = arcOf(item), curve = null;
    if (arc) {
      const regen = changes => edit(() => {
        const current = A().pathArc(item) || arc;
        item.arc = {...current, ...changes(current)};
        item.points = A().arcProjection(item.arc, 5);
      });
      curve = [add({label:"Center X", value:arc.c[0], set:v=>regen(g=>({c:[v,g.c[1]]})), type:"length"}),
        add({label:"Center Y", value:arc.c[1], set:v=>regen(g=>({c:[g.c[0],v]})), type:"length"}),
        add({label:"Radius", value:arc.r, set:v=>regen(()=>({r:v})), type:"length", min:.001}),
        add({label:"Start angle (°)", value:mod(arc.start,360), set:v=>regen(()=>({start:v})), type:"number",unit:"deg"}),
        add({label:"End angle (°)", value:mod(arc.end,360), set:v=>regen(()=>({end:v})), type:"number",unit:"deg"}),
        add({label:"Direction", value:arc.ccw?"ccw":"cw", set:v=>regen(()=>({ccw:v==="ccw"})), type:"select", values:[["ccw","Counter-clockwise"],["cw","Clockwise"]]})];
    }
    // The curve of the next object, in the fields of this one's.
    const curved = next => { arc = arcOf(next); if (curve) [arc.c[0], arc.c[1], arc.r, mod(arc.start, 360), mod(arc.end, 360), arc.ccw ? "ccw" : "cw"].forEach((v, k) => curve[k]._put(v)); };
    if (isKeepout(item)) {
      const layerOf = i => isCopper(i.layer) ? i.layer : KEEPOUT, filled = !!item.fill, shaped = editable(item);
      const layer = add({label: "Keep-out layer", value: layerOf(item), set: v => set("layer", v), type: "select", values: [[KEEPOUT, "All layers"], ...layerChoices(copperLayers())]});
      const width = filled ? null : add({label: "Width", value: item.width || 0, set: v => set("width", v), type: "length"});
      const own = [item], blocks = renderKeepoutRestrictions(sec, own, (key, on) => edit(() => toggleKeepoutBit([item], key, on)), {doc: sec.ownerDocument});
      if (shaped) sec.append(el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint"));
      // Another keep-out graphic of the same make-up (a stroke or a fill, a curve or none, reshaped by handles
      // or not): its layer, its width and what it keeps out are shown.
      if (item.kind === "graphic") rebinds({free: "*", can: next => isKeepout(next) && !!next.fill === filled && editable(next) === shaped && !!arcOf(next) === !!arc,
        to(next) {
          item = own[0] = next; curved(next);
          layer._put(layerOf(next)); width?._put(next.width || 0);
          for (const key in blocks.inputs) { blocks.inputs[key].checked = A().keepoutBlocks(next, /** @type {keyof WaffleModelAPI["keepoutBits"]} */ (key)); blocks.inputs[key].indeterminate = false; }
        }});
      return;
    }
    // Nothing here is this object's. The form then serves another object that brings nothing here either.
    if (item.kind !== "graphic" && !arc) rebinds({free: "*", can: next => !arcOf(next) && !isKeepout(next), to() {}});
    // A curved track: the next one's curve is shown in the fields of this one's.
    else if (item.kind !== "graphic") rebinds({free: "*", can: next => !!arcOf(next) && !isKeepout(next), to(next) { item = next; curved(next); }});
    if (item.kind !== "graphic") return;
    if (item.dimension) {
      const dim = item.dimension, g = dimensionGeometry(item, {units: displayUnits()});
      WaffleNavCommon.appendPropertyRow(sec, "Dimension", dim.type[0].toUpperCase() + dim.type.slice(1)); WaffleNavCommon.appendPropertyRow(sec, "Value", g.label);
      add({label: "Layer", value: item.layer, set: v => set("layer", v), type: "select", values: layerChoices(dimLayers(item.layer))});
      add({label: "Text height", value: dim.textHeight || 1, set: v => edit(() => dim.textHeight = v), type: "length", min: .05});
      add({label: "Line width", value: item.width || .1, set: v => set("width", v), type: "length", min: .001});
      if (dim.type === "linear" || dim.type === "aligned") add({label: "Offset", value: dim.offset || 0, set: v => edit(() => { dim.offset = v; }), type: "length", min: -1e6});
      if (dim.type === "angular") add({label: "Arc radius", value: dim.radius || 1, set: v => edit(() => { dim.radius = v; }), type: "length", min: .01});
      add({label: "Units", value: dim.units || "auto", set: v => edit(() => dim.units = v), type: "select", values: [["auto", "Board units"], ["mm", "mm"], ["mil", "mil"], ["in", "in"]]});
      add({label: "Export to Gerber/DXF", value: dim.export !== false, set: v => edit(() => dim.export = !!v), type: "check"});
      if (/^Mechanical( 1)?$/.test(item.layer)) WaffleNavCommon.appendPropertyRow(sec, "Note", "Mechanical 1 holds the board profile in Gerber; use Mechanical 2 or later to plot this dimension.");
      if (dim.refs || dim.circle) WaffleNavCommon.appendPropertyRow(sec, "Associative", "follows its objects");
      return;
    }
    // A drawn graphic: its layer, its net on copper, its width when it is a stroke, and the hint when handles
    // reshape it. The layers on offer begin with the graphic's own; the rest keep their order.
    const offered = () => allDrawLayers().filter(l => l !== KEEPOUT);
    const layer = add({label: "Layer", value: item.layer, set: v => set("layer", v), type: "select", values: layerChoices([...new Set([item.layer, ...offered()])])});
    const netRow = () => add({label: "Net", value: item.net || "", set: v => set("net", v), type: "net"});
    const widthRow = () => add({label: "Width", value: item.width || 0, set: v => set("width", v), type: "length"});
    let net = isCopper(item.layer) ? netRow() : null, width = item.fill ? null : widthRow();
    let hint = editable(item) ? sec.appendChild(el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint")) : null;
    // Another drawn graphic: the fields that stand are given its values, a row it has and this one lacked is
    // made in its place, and a row it lacks is taken out. A dimension, a keep-out and a curve have forms of their own.
    const rowOf = input => input.closest(".ui-prop-row"), make = (build, after) => { const input = build(); after.after(rowOf(input)); return input; };
    rebinds({free: "*", can: next => !next.dimension && !isKeepout(next) && !!arcOf(next) === !!arc,
      to(next) {
        const was = item.layer;
        item = next; curved(next);
        if (next.layer !== was) {
          // The layer shown first goes back to its place among the others, and the graphic's own comes first.
          const order = offered(), first = layer.options[0], at = order.indexOf(first.value), find = v => [...layer.options].find(o => o.value === v);
          if (at < 0) first.remove(); else layer.insertBefore(first, at + 1 < order.length ? find(order[at + 1]) : null);
          layer.prepend(find(next.layer) || new Option(layerName(next.layer), next.layer));
        }
        layer._put(next.layer);
        const row = rowOf(layer);
        if (isCopper(next.layer)) { if (net) net._put(next.net || ""); else net = make(netRow, row); } else if (net) { rowOf(net).remove(); net = null; }
        if (!next.fill) { if (width) width._put(next.width || 0); else width = make(widthRow, net ? rowOf(net) : row); } else if (width) { rowOf(width).remove(); width = null; }
        if (editable(next)) { if (!hint) (width ? rowOf(width) : net ? rowOf(net) : row).after(hint = el("p", "Drag vertex handles on the canvas to reshape.", "pcbdraw-hint")); } else if (hint) { hint.remove(); hint = null; }
      }});
  }

  // ---------- actions
  // Edit Room Vertices: the selected objects' room (WaffleRooms.roomFor), else the room clicked through the
  // editor's pickPoint (cancelled by Esc, a tool change or another command).
  async function editRoom() {
    if (!ensureBoard()) return;
    const R = globalThis.WaffleRooms, d = H.doc();
    if (!R) { H.info("Rooms are unavailable in this build."); return; }
    if (!R.list(d).length) { H.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room."); return; }
    let room = R.roomFor(d, {selection: H.selection?.() || []});
    if (!room) {
      const held = WaffleProjectSession.capture(H, {document: true});
      const p = await H.pickPoint("Edit room vertices: click inside a room. Escape cancels.");
      if (!p || !held()) return;
      room = R.roomFor(d, {point: H.pointer?.() || p});
      if (!room) { H.info("No room there."); return; }
    }
    if (room.locked) { H.info("Room " + room.name + " is locked."); return; }
    start("room-edit-vertices", {room: room.id});
    if (session) H.info("Editing room " + room.name + ". " + prompt(session));
  }
  function combineAction(primaryId) {
    if (!ensureBoard()) return;
    const PP = globalThis.WafflePolygonPour, d = H.doc();
    if (!PP?.combinePolygons) { notifyPoly("Polygon pours are unavailable in this build."); return; }
    const sel = H.selection?.() || [], byId = new Map(d.items.map(i => [i.id, i]));
    const pours = sel.map(id => byId.get(id)).filter(i => i?.kind === "polygon" && !i.cutout);
    if (pours.length < 2) { notifyPoly("Select at least two polygon pours on the same layer and net to combine."); return; }
    if (!guardLockedIds(pours.map(p => p.id))) return;
    const ids = pours.map(p => p.id);
    const opts = {primaryId: primaryId && ids.includes(primaryId) ? primaryId : ids[0], project: H.project()};
    const check = PP.combinePolygons(d, H.defs(), ids, {...opts, dryRun: true});
    if (!check.ok) { notifyPoly(check.message, "warning"); return; }
    let res = null;
    const hint = pouring(d);
    try {
      if (H.edit(() => { res = PP.combinePolygons(d, H.defs(), ids, opts); }, undefined, () => hint(ids, res?.created, res?.cutouts, res?.repoured)) === false) return;
    } catch (err) {
      notifyPoly(err.message, "danger");
      return;
    }
    if (!res?.ok) { notifyPoly(res?.message || "Could not combine polygons.", "warning"); return; }
    if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
    notifyPoly(res.message, "success");
    H.redraw();
  }
  function pickCutterAt(doc, target, point) {
    const hit = H.hitAt?.(point);
    if (hit?.kind === "polygon" && !hit.cutout && hit.id !== target.id && hit.layer === target.layer) return hit;
    const PP = globalThis.WafflePolygonPour;
    const polyPts = i => i.points?.length ? i.points : i.outline;
    const inside = (pt, ring) => Array.isArray(ring) && ring.length >= 3 && (PP?.pointInPoly?.(pt[0], pt[1], ring) ?? -1) >= 0;
    const sameLayer = doc.items
      .filter(i => i.kind === "polygon" && !i.cutout && i.id !== target.id && i.layer === target.layer && inside(point, polyPts(i)))
      .sort((a, b) => Math.abs(area(polyPts(a))) - Math.abs(area(polyPts(b))));
    if (sameLayer.length) return sameLayer[0];
    const otherLayer = doc.items.find(i => i.kind === "polygon" && !i.cutout && i.id !== target.id && inside(point, polyPts(i)));
    if (otherLayer) return {wrongLayer: otherLayer.layer};
    return null;
  }
  async function subtractAction(contextTargetId) {
    if (!ensureBoard()) return;
    const PP = globalThis.WafflePolygonPour, d = H.doc();
    if (!PP?.subtractPolygons) { notifyPoly("Polygon pours are unavailable in this build."); return; }
    const sel = H.selection?.() || [], byId = new Map(d.items.map(i => [i.id, i]));
    const pours = sel.map(id => byId.get(id)).filter(i => i?.kind === "polygon" && !i.cutout);
    if (!pours.length && contextTargetId) {
      const ctxPour = byId.get(contextTargetId);
      if (ctxPour?.kind === "polygon" && !ctxPour.cutout) pours.push(ctxPour);
    }
    if (!pours.length) { notifyPoly("Select a target polygon pour first."); return; }
    let targetId = null, cutterIds = [];
    if (pours.length === 1) {
      targetId = pours[0].id;
      if (!guardLockedIds([targetId])) return;
      const held = WaffleProjectSession.capture(H, {document: true});
      const p = await H.pickPoint("Subtract Polygons: click the cutter polygon pour on " + layerName(pours[0].layer) + ". Escape cancels.");
      if (!p || !held()) return;
      const picked = pickCutterAt(d, pours[0], H.pointer?.() || p) || pickCutterAt(d, pours[0], p);
      if (!picked) { notifyPoly("No other polygon pour at that point."); return; }
      if (picked.wrongLayer) { notifyPoly("Polygons to subtract must be on the same copper layer.", "warning"); return; }
      cutterIds = [picked.id];
    } else {
      const ids = pours.map(p => p.id);
      targetId = contextTargetId && ids.includes(contextTargetId) ? contextTargetId : ids[0];
      if (!guardLockedIds([targetId])) return;
      cutterIds = ids.filter(id => id !== targetId);
    }
    const opts = {project: H.project()};
    const check = PP.subtractPolygons(d, H.defs(), targetId, cutterIds, {...opts, dryRun: true});
    if (!check.ok) {
      if (check.reason === "locked" && check.lockedIds?.length) guardLockedIds(check.lockedIds);
      else notifyPoly(check.message, "warning");
      return;
    }
    let res = null;
    const hint = pouring(d);
    try {
      if (H.edit(() => { res = PP.subtractPolygons(d, H.defs(), targetId, cutterIds, opts); }, undefined, () => hint([targetId], res?.created, res?.cutouts, res?.repoured)) === false) return;
    } catch (err) {
      notifyPoly(err.message, "danger");
      return;
    }
    if (!res?.ok) { notifyPoly(res?.message || "Could not subtract polygons.", "warning"); return; }
    if (res.resultIds?.length) H.select(res.resultIds, res.resultIds[0]);
    notifyPoly(res.message, "success");
    H.redraw();
  }
  function run(a) {
    const ctxTarget = pendingContextTarget;
    pendingContextTarget = null;
    if (a === "room-edit-vertices") { editRoom(); return; }
    if (a === "polygon-pour") { if (!ensureBoard()) return; start("pcb-polygon"); return; }
    if (a === "polygon-combine") { combineAction(ctxTarget); return; }
    if (a === "polygon-subtract") { subtractAction(ctxTarget); return; }
    if (a === "polygon-slice") {
      if (!ensureBoard()) return;
      const extra = {};
      if (ctxTarget) {
        const d = H.doc(), sel = H.selection?.() || [];
        const hasSelectedPour = sel.some(id => { const it = d.items.find(i => i.id === id); return it?.kind === "polygon" && !it.cutout; });
        if (!hasSelectedPour && d.items.some(i => i.id === ctxTarget && i.kind === "polygon" && !i.cutout)) extra.sliceIds = [ctxTarget];
      }
      start("polygon-slice", extra);
      return;
    }
    if (a === "measure-selected") {
      if (!ensureBoard()) return;
      const m = measureSelected(H.doc(), H.selection());
      const text = "Total length " + fmt(m.length) + " (" + fmt(m.length, "other") + ")";
      result = {pa: [m.box[0], m.box[1]], pb: [m.box[0], m.box[1]], text};
      H.info(m.count + " track" + (m.count === 1 ? "" : "s") + (m.nets.length ? " on " + m.nets.join(", ") : "") + " · " + text + ". Esc clears.");
      H.redraw(); return;
    }
    start(a);
  }
  let installed = false;
  function install(host) {
    H = host;
    for (const a of ACTIONS) host.registerAction(a, () => run(a));
    if (installed) return api;
    installed = true;
    host.addRenderer(render);
    host.addLiveTool?.(live);
    // The associative dimensions follow their objects in the edit's task (they are part of the document). A
    // board the tally last found without one keeps none through an edit that declares its objects and names
    // no dimension among them: the tally then catches up in the frame (dimensionsBehind). An undo or redo
    // restores a state in which the dimensions stood on their objects already: it is followed in the frame
    // too. (Its declaration names only what the editor changed after the restore.) A project opened (an open,
    // an import, a new project) has them followed in its own change, as an edit does. One a workspace tab brings
    // back ({switched}) is shown as it was left: its change follows nothing, dirties nothing, adds no Undo step.
    let switched = false;
    host.on("replace", detail => { switched = !!detail?.switched; });
    host.on("change", detail => {
      if (switched) { switched = false; return; }
      try {
        const d = H.doc();
        if (d.kind !== "pcb") return;
        if (detail?.source === "undo" || dimensionless.get(d) === H.project() && namesNoDimension(detail?.touched)) { dimensionsBehind = d; return; }
        dimensionsBehind = null;
        if (syncDimensions(d, {project: H.project()})) H.view()?.invalidate?.(d);
      } catch {}
    });
    host.on("change", () => {
      const d = dimensionsBehind;
      dimensionsBehind = null;
      try { if (d && H.doc() === d && syncDimensions(d, {project: H.project()})) H.view()?.invalidate?.(d); } catch {}
    }, {frame: true});
    host.on("selection", () => { hover = null; clearHandleCursor(); });
    host.on("layer", () => { prefs.line.layer = null; prefs.copper.layer = null; prefs.cutout.layer = null; });
    const resetDraw = () => { session = null; vdrag = null; result = null; hover = null; clearHandleCursor(); };
    host.on("document", resetDraw);
    if (host.onProjectScope) host.onProjectScope(scope => scope.add(resetDraw));
    else host.on("replace", resetDraw);
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("pointermove", e => { onPointerMove(e); const k = !vdrag && !H.drag?.() && e.target === H.canvas?.() && active()?.def.kind; if (k === "board") boardHover(worldOf(e), e); else if (k === "room") roomHover(worldOf(e), e); }, true);
      window.addEventListener("pointerup", onPointerUp, true);
      const cancelDraw = e => {
        if (vdrag && e.target === H.canvas?.()) { vdrag = null; hover = null; clearHandleCursor(); H.redraw(); }
        else if (e.type === "pointercancel" && e.target === H.canvas?.()) clearHandleCursor();
      };
      window.addEventListener("pointercancel", cancelDraw, true);
      window.addEventListener("lostpointercapture", cancelDraw, true);
      window.addEventListener("contextmenu", onContext, true);
      window.addEventListener("dblclick", onDblClick, true);
      window.addEventListener("keydown", e => { if (e.code === "Space" && !active()) { spaceHeld = true; } onKey(e); }, true);
      window.addEventListener("keyup", e => { if (e.code === "Space") spaceHeld = false; }, true);
      window.addEventListener("blur", () => { spaceHeld = false; });
    }
    return api;
  }

  const api = {
    // geometry and plans (DOM-free)
    arcPoints: projectedArc, arcFromCenter, arcFromEdge, arcThrough, arcFit, altiumAngles, fromAltium,
    padItem, fillItem, regionItem, pourCutoutItem, lineItem, arcItem, keepoutItem, dimensionItem, rectPoints, create, place,
    isKeepout, keepoutLayers, boardKeepouts, footprintKeepouts, keepoutHoldsPart, keepoutCopperTest, keepoutViolations, partKeepoutKinds, KEEPOUT_RESTRICTIONS, keepoutMask, toggleKeepoutBit, renderKeepoutRestrictions,
    dimensionGeometry, dimensionPoints, dimensionHit, dimensionOffset, linearDir, drawDimension, dimensionPrimitives, forExport, syncDimensions, resolveDimension, circleOf,
    itemFeatures, featureGap, measure, measureSelected,
    editable, handles, outlineProblem, modifyOutline, cleanPoints, selfIntersects, affectedPours, keepoutOutlines, drawKeepout, pourFeatures, moveVertex, insertVertex, deleteVertex, moveEdge, arcEdge,
    TOOLS, ACTIONS, prefs,
    // editor integration
    install, drawPour, setContextTarget(id) { pendingContextTarget = id || null; }, startAt(id, point, net) {
      if (!TOOLS[id] || !isPcb()) return;
      run(id);
      if (!active()) return;
      const at = snapped(point);
      click(at);
      if (net && session) session.net = net;
      H.redraw();
    }, inspectTool, inspectItem, openProperties, touchGrips, get session() { return active(); }, get result() { return result; }
  };
  globalThis.WaffleNavCommon?.ready?.(install);
  return api;
})();
