"use strict";
// WaffleSchGPUEmit: pure schematic geometry extraction, viewport text/chrome painting,
// hollow-container vectorization, Option A overview cluster headers, and top 2D overlay
// helpers for WaffleCanvasGPUSchematic. Zero WebGL calls; single-owner geometry via
// WaffleSchAppearance, WaffleSchObjects, WaffleSchCurves, WaffleSchClusters, WaffleMarkup.
globalThis.WaffleSchGPUEmit = (() => {
  const G = globalThis;
  const rad = a => (a || 0) * Math.PI / 180;
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const boxesOverlap = (a, b) => a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

  const OVERVIEW_HIGH = 1.65, OVERVIEW_LOW = 1.15;
  const STRIDE = {seg: 10, tri: 6};
  const CARD_KINDS = new Set(["image", "sheetsymbol", "harnessconnector", "signalharness", "directive", "imageMarkup"]);
  const TEXT_KINDS = new Set(["part", "label", "netlabel", "power", "port", "offsheet"]);
  const VECTOR_KINDS = new Set(["wire", "bus", "busentry", "graphic", "part", "junction", "noerc", "power", "port", "offsheet"]);
  const REACTIVE_DOT = /\b[A-Za-z_]\w*\.[A-Za-z_]\w*/;

  // ------------------------------------------------------------------ item classification
  function isHollowContainer(i) {
    if (!i) return false;
    if (i.kind === "compilemask" || i.kind === "blanket") return true;
    return i.kind === "textframe" && WaffleSchObjects.isFrame(i);
  }
  function isCardItem(i) {
    if (!i) return false;
    if (isHollowContainer(i)) return false;
    if (i.kind === "textframe") return true;
    return CARD_KINDS.has(i.kind) || !!G.WaffleMarkup?.kind?.(i);
  }
  function isVectorItem(i) {
    if (!i) return false;
    return VECTOR_KINDS.has(i.kind) || isHollowContainer(i);
  }
  function hasText(i) {
    if (!i) return false;
    return TEXT_KINDS.has(i.kind) || isHollowContainer(i);
  }
  function isReactiveCard(i) {
    if (!i) return false;
    if (i.calculation || i.widget || i.richText) return true;
    if (i.kind === "textframe" && !isHollowContainer(i) && typeof i.text === "string") {
      return i.text.includes("=") || REACTIVE_DOT.test(i.text);
    }
    return false;
  }

  // ------------------------------------------------------------------ compact scalar GPU buffers
  // State byte in Int8Array: -1 hidden/dead, 0 normal, 1 selected/hot, 2 compile-masked (0.3 alpha).
  function makeBuf(kind) {
    return {
      kind, stride: STRIDE[kind], f: null, st: null, n: 0, cap: 0, dead: 0, glCap: 0,
      vao: null, vbo: null, stbo: null, dirtyFrom: 0, dirtyTo: 0, stFrom: 0, stTo: 0
    };
  }
  function growBuf(b, need) {
    if (need <= b.cap) return;
    let cap = Math.max(64, b.cap);
    while (cap < need) cap <<= 1;
    const f = new Float32Array(cap * b.stride);
    const st = new Int8Array(cap);
    if (b.f) f.set(b.f.subarray(0, b.n * b.stride));
    if (b.st) st.set(b.st.subarray(0, b.n));
    b.f = f;
    b.st = st;
    b.cap = cap;
    b.dirtyFrom = 0;
    b.dirtyTo = b.n;
    b.stFrom = 0;
    b.stTo = b.n;
  }
  function trimBuf(b) {
    if (!b.n || !b.cap) return;
    const cap = Math.max(64, (Math.floor(b.n / 64) + 1) * 64);
    if (cap >= b.cap) return;
    b.f = b.f.slice(0, cap * b.stride);
    b.st = b.st.slice(0, cap);
    b.cap = cap;
  }
  function markDirty(b, at) {
    if (b.dirtyTo === b.dirtyFrom) { b.dirtyFrom = at; b.dirtyTo = at + 1; }
    else { if (at < b.dirtyFrom) b.dirtyFrom = at; if (at + 1 > b.dirtyTo) b.dirtyTo = at + 1; }
    if (b.stTo === b.stFrom) { b.stFrom = at; b.stTo = at + 1; }
    else { if (at < b.stFrom) b.stFrom = at; if (at + 1 > b.stTo) b.stTo = at + 1; }
  }
  function markBufState(b, first, count, stateVal) {
    if (!b.st || count <= 0) return;
    let changed = false;
    for (let i = first, end = first + count; i < end; i++) {
      if (b.st[i] !== stateVal) { b.st[i] = stateVal; changed = true; }
    }
    if (!changed) return;
    if (b.stTo === b.stFrom) { b.stFrom = first; b.stTo = first + count; }
    else { if (first < b.stFrom) b.stFrom = first; if (first + count > b.stTo) b.stTo = first + count; }
  }
  function recordSlot(recs, id, b, first, count) {
    if (!recs || count <= 0) return;
    let list = recs.get(id);
    if (!list) recs.set(id, list = []);
    const last = list.length ? list[list.length - 1] : null;
    if (last && last[0] === b && last[1] + last[2] === first) last[2] += count;
    else list.push([b, first, count]);
  }
  function emitSeg(recs, id, b, ax, ay, bx, by, wMm, minPx, col) {
    const at = b.n;
    growBuf(b, at + 1);
    const f = b.f, o = at * 10;
    f[o] = ax; f[o + 1] = ay; f[o + 2] = bx; f[o + 3] = by;
    f[o + 4] = wMm; f[o + 5] = minPx;
    f[o + 6] = col[0]; f[o + 7] = col[1]; f[o + 8] = col[2]; f[o + 9] = col[3];
    b.st[at] = 0;
    b.n = at + 1;
    markDirty(b, at);
    recordSlot(recs, id, b, at, 1);
  }
  function emitDisc(recs, id, b, x, y, rMm, minRPx, col) {
    emitSeg(recs, id, b, x, y, x, y, rMm * 2, minRPx * 2, col);
  }
  function pushTriVert(b, x, y, col) {
    const at = b.n;
    growBuf(b, at + 1);
    const f = b.f, o = at * 6;
    f[o] = x; f[o + 1] = y;
    f[o + 2] = col[0]; f[o + 3] = col[1]; f[o + 4] = col[2]; f[o + 5] = col[3];
    b.st[at] = 0;
    b.n = at + 1;
    markDirty(b, at);
  }
  function emitTri(recs, id, b, a, p, c, col) {
    const first = b.n;
    pushTriVert(b, a[0], a[1], col);
    pushTriVert(b, p[0], p[1], col);
    pushTriVert(b, c[0], c[1], col);
    recordSlot(recs, id, b, first, 3);
  }
  function emitPolyline(recs, id, b, pts, closed, wMm, minPx, col) {
    if (!pts || pts.length < 2) return;
    const first = b.n;
    for (let i = 1; i < pts.length; i++) emitSeg(null, id, b, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], wMm, minPx, col);
    if (closed) {
      const a = pts[pts.length - 1], z = pts[0];
      if (a[0] !== z[0] || a[1] !== z[1]) emitSeg(null, id, b, a[0], a[1], z[0], z[1], wMm, minPx, col);
    }
    recordSlot(recs, id, b, first, b.n - first);
  }
  function isConvexQuad(p0, p1, p2, p3) {
    const c = (a, b, d) => (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    const c0 = c(p0, p1, p2), c1 = c(p1, p2, p3), c2 = c(p2, p3, p0), c3 = c(p3, p0, p1);
    return (c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0) || (c0 <= 0 && c1 <= 0 && c2 <= 0 && c3 <= 0);
  }
  function emitPolyFill(recs, id, b, pts, col) {
    if (!pts || pts.length < 3) return;
    let n = pts.length;
    if (n > 3 && Math.hypot(pts[0][0] - pts[n - 1][0], pts[0][1] - pts[n - 1][1]) < 1e-6) n--;
    if (n < 3) return;
    const first = b.n;
    if (n === 3) {
      emitTri(null, id, b, pts[0], pts[1], pts[2], col);
    } else if (n === 4 && isConvexQuad(pts[0], pts[1], pts[2], pts[3])) {
      emitTri(null, id, b, pts[0], pts[1], pts[2], col);
      emitTri(null, id, b, pts[0], pts[2], pts[3], col);
    } else {
      const ring = n === pts.length ? pts : pts.slice(0, n);
      const tris = Waffle.triangulateRing(ring, undefined, "paint");
      for (const [p0, p1, p2] of tris) emitTri(null, id, b, p0, p1, p2, col);
    }
    recordSlot(recs, id, b, first, b.n - first);
  }
  function emitCircleFill(recs, id, b, cx, cy, rx, ry, col, segs) {
    const n = segs || Math.max(24, Math.min(96, Math.ceil(Math.max(rx, ry) * 6)));
    const first = b.n;
    let px = cx + rx, py = cy;
    for (let i = 1; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const nx = cx + Math.cos(a) * rx, ny = cy + Math.sin(a) * ry;
      pushTriVert(b, cx, cy, col);
      pushTriVert(b, px, py, col);
      pushTriVert(b, nx, ny, col);
      px = nx; py = ny;
    }
    recordSlot(recs, id, b, first, b.n - first);
  }
  function sampleCircle(cx, cy, r, segs = Math.max(24, Math.min(96, Math.ceil(r * 6)))) {
    const pts = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    return pts;
  }
  function sampleRoundedRect(x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    if (cr <= 1e-4) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    const pts = [], corners = [
      [x + w - cr, y + cr, -Math.PI / 2, 0],
      [x + w - cr, y + h - cr, 0, Math.PI / 2],
      [x + cr, y + h - cr, Math.PI / 2, Math.PI],
      [x + cr, y + cr, Math.PI, Math.PI * 1.5]
    ];
    for (const [cx, cy, a0, a1] of corners) {
      for (let k = 0; k <= 5; k++) {
        const a = a0 + (a1 - a0) * (k / 5);
        pts.push([cx + Math.cos(a) * cr, cy + Math.sin(a) * cr]);
      }
    }
    return pts;
  }
  function shapePoints(s) {
    const curves = G.WaffleSchCurves;
    if (s.bezier && curves) return curves.bezierPoints(s);
    if (s.ellipse && curves) {
      const g = curves.ellipse(s), full = Math.abs(g.end - g.start) >= 359.999;
      const steps = Math.max(24, Math.min(96, Math.ceil(Math.abs(g.end - g.start) / 6)));
      const pts = [];
      for (let k = 0; k <= (full ? steps - 1 : steps); k++) pts.push(curves.ellipsePoint(g, g.start + (g.end - g.start) * (k / steps)));
      return pts;
    }
    if (s.arc && curves) {
      const g = curves.arc(s), sweep = g.end - g.start;
      const steps = Math.max(12, Math.min(64, Math.ceil(Math.abs(sweep) / 8)));
      const pts = [];
      for (let k = 0; k <= steps; k++) {
        const a = rad(g.start + sweep * (k / steps));
        pts.push([g.x + g.r * Math.cos(a), g.y + g.r * Math.sin(a)]);
      }
      return pts;
    }
    if (s.arc && !s.fill && Waffle.pathArc(s)) {
      const c = Waffle.pathArc(s), sw = c.sweep || 0, steps = Math.max(12, Math.min(64, Math.ceil(Math.abs(sw) / 8)));
      const pts = [];
      for (let k = 0; k <= steps; k++) pts.push(Waffle.arcPoint(c, c.start + sw * (k / steps)));
      return pts;
    }
    return s.points;
  }

  // ------------------------------------------------------------------ single-owner vector emitters
  function collectHopSegments(wire, doc, H, hops) {
    const out = [];
    for (let k = 1; k < wire.points.length; k++) {
      const a = wire.points[k - 1], b = wire.points[k], list = hops.get(wire.id + ":" + (k - 1));
      if (!list?.length) { out.push([a, b]); continue; }
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
      if (len <= 1e-6) continue;
      const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
      let cur = 0;
      for (const h of list) {
        const r = h.r || 0.7, t0 = Math.max(cur, h.t - r), t1 = Math.min(len, h.t + r);
        if (t0 > cur + 1e-4) out.push([[a[0] + ux * cur, a[1] + uy * cur], [a[0] + ux * t0, a[1] + uy * t0]]);
        const sign = h.side < 0 ? -1 : 1, steps = 10;
        let prev = [a[0] + ux * t0, a[1] + uy * t0];
        for (let m = 1; m <= steps; m++) {
          const ang = Math.PI * (m / steps), along = h.t - Math.cos(ang) * r, bump = Math.sin(ang) * r * sign;
          const pt = [a[0] + ux * along + nx * bump, a[1] + uy * along + ny * bump];
          out.push([prev, pt]);
          prev = pt;
        }
        cur = t1;
      }
      if (cur < len - 1e-4) out.push([[a[0] + ux * cur, a[1] + uy * cur], b]);
    }
    return out;
  }
  function emitPartVectors(scene, raw, doc, defs, H, proj, hideRegionGuides) {
    const SCH = WaffleSchAppearance, rgba = WaffleCanvasGPUCore.rgba;
    const {item: i, def} = H.resolvePart(raw, doc, defs, proj);
    const g = H.partGeom(def, "schematic", i);
    if (!g?.shapes?.length) return;
    const L = scene.levels[3], id = raw.id;
    const xform = ([x, y]) => Waffle.world([i.mirror ? -x : x, y], i);
    for (const s of g.shapes) {
      if (s.kind === "text" || s.schPaint?.pinNameFallback) continue;
      if (hideRegionGuides && s.cutout) continue;
      const p = s.schPaint, w = p?.width || s.width || 0.254;
      const lineCol = rgba(p?.ink || SCH.shapeInk(s));
      const fillCol = (p?.fill || s.fill) ? rgba(p?.fill || (typeof s.fill === "string" ? s.fill : "#ffffb0")) : null;
      if (s.kind === "circle") {
        const ctr = xform([s.x, s.y]);
        if (fillCol) emitCircleFill(scene.recs, id, L.tri, ctr[0], ctr[1], s.r, s.r, fillCol);
        emitPolyline(scene.recs, id, L.seg, sampleCircle(ctr[0], ctr[1], s.r), true, w, 1, lineCol);
      } else {
        const pts = shapePoints(s);
        if (!pts?.length) continue;
        const wpts = pts.map(xform);
        const closed = !!(s.closed || (s.ellipse && Math.abs((G.WaffleSchCurves?.ellipse(s)?.end || 0) - (G.WaffleSchCurves?.ellipse(s)?.start || 0)) >= 359.999));
        if (fillCol && wpts.length >= 3) emitPolyFill(scene.recs, id, L.tri, wpts, fillCol);
        emitPolyline(scene.recs, id, L.seg, wpts, closed, w, 1, lineCol);
      }
    }
  }
  function emitPowerVectors(scene, i, p, baseAngle = 0) {
    const SCH = WaffleSchAppearance, rgba = WaffleCanvasGPUCore.rgba;
    const L = scene.levels[4], id = i.id, g = SCH.powerGeometry(p);
    const col = rgba(p.ink || SCH.component), frame = {x: i.x, y: i.y, angle: baseAngle + g.rotation};
    for (const pts of g.lines) emitPolyline(scene.recs, id, L.seg, pts.map(q => Waffle.world(q, frame)), false, 0.2, 0.85, col);
    for (const [cx, cy, r] of g.circles) {
      const c = Waffle.world([cx, cy], frame);
      emitPolyline(scene.recs, id, L.seg, sampleCircle(c[0], c[1], r, 24), true, 0.2, 0.85, col);
    }
  }
  function emitHollowContainerVectors(scene, i, H) {
    const SCH = WaffleSchAppearance, obj = WaffleSchObjects, rgba = WaffleCanvasGPUCore.rgba;
    const L = scene.levels[H.drawingOrder(i)], id = i.id;
    if (i.kind === "compilemask") {
      if (i.enabled === false) return; // dashed border & caption drawn in vp.label
      const [x0, y0, x1, y1] = obj.frameBounds(i), col = rgba(obj.INK.sheet);
      emitPolyline(scene.recs, id, L.seg, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], true, 0.15, 0.8, col);
      if (obj.maskRoomy(i)) {
        const tri = [[x0 + 1.3, y0 + 0.5], [x0 + 2.5, y0 + 2.5], [x0 + 0.1, y0 + 2.5]];
        emitPolyFill(scene.recs, id, L.tri, tri, rgba("#ffc8c8"));
        emitPolyline(scene.recs, id, L.seg, tri, true, 0.15, 0.8, col);
      }
      return;
    }
    if (i.kind === "blanket") {
      emitPolyFill(scene.recs, id, L.tri, obj.blanketEdges(i), rgba("rgba(185,28,28,0.045)"));
      return;
    }
    if (i.kind === "textframe" && obj.isFrame(i)) {
      const dark = isDarkPaper(SCH.paper);
      const r = Math.min(2.0, i.w / 6, i.h / 6), pts = sampleRoundedRect(i.x, i.y, i.w, i.h, r);
      emitPolyFill(scene.recs, id, L.tri, pts, rgba(dark ? "rgba(148,163,184,0.08)" : "rgba(71,85,105,0.045)"));
      emitPolyline(scene.recs, id, L.seg, pts, true, 0.26, 1.25, rgba(dark ? "#7a8da0" : "#7c8fa3"));
    }
  }
  function isDarkPaper(paperHex) {
    const pm = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(paperHex || "#fffcf8").trim());
    if (!pm) return false;
    const h = pm[1].length === 3 ? pm[1].replace(/./g, c => c + c) : pm[1];
    return 0.213 * parseInt(h.slice(0, 2), 16) + 0.715 * parseInt(h.slice(2, 4), 16) + 0.072 * parseInt(h.slice(4, 6), 16) < 120;
  }
  function emitWireBand(scene, raw, doc, H, hops, wireColors) {
    const band = wireColors?.get?.(raw.id);
    if (!band) return;
    const SCH = WaffleSchAppearance, i = doc.schRestored ? SCH.displayItem(doc, raw) : raw;
    const w = H.schematicStrokeWidth(i) + H.wireBand, col = WaffleCanvasGPUCore.rgba(band);
    const hopSegs = doc.hopOvers && hops ? collectHopSegments(i, doc, H, hops) : null;
    if (hopSegs) {
      for (const [a, b] of hopSegs) emitSeg(scene.bandRecs, raw.id, scene.wireBandSeg, a[0], a[1], b[0], b[1], w, 1, col);
    } else {
      emitPolyline(scene.bandRecs, raw.id, scene.wireBandSeg, shapePoints(i), !!i.closed, w, 1, col);
    }
  }
  function emitItemVectors(scene, raw, doc, defs, H, proj, hops, opts) {
    const SCH = WaffleSchAppearance, obj = G.WaffleSchObjects, rgba = WaffleCanvasGPUCore.rgba;
    const i = doc.schRestored ? SCH.displayItem(doc, raw) : raw, id = raw.id;
    if (opts.hideRegionGuides && i.cutout) return;
    if (i.kind === "wire") {
      const L = scene.levels[1], w = H.schematicStrokeWidth(i), col = rgba(i.schPaint?.ink || SCH.wire);
      emitWireBand(scene, raw, doc, H, hops, opts.wireColors);
      const hopSegs = doc.hopOvers && hops ? collectHopSegments(i, doc, H, hops) : null;
      if (hopSegs) {
        for (const [a, b] of hopSegs) emitSeg(scene.recs, id, L.seg, a[0], a[1], b[0], b[1], w, 1, col);
      } else {
        emitPolyline(scene.recs, id, L.seg, shapePoints(i), !!i.closed, w, 1, col);
      }
    } else if (i.kind === "bus" && obj) {
      emitPolyline(scene.recs, id, scene.levels[4].seg, i.points, false, obj.busStrokeWidth(i), 2, rgba(i.schPaint?.ink || obj.INK.bus));
    } else if (i.kind === "busentry" && obj) {
      emitPolyline(scene.recs, id, scene.levels[4].seg, [[i.x, i.y], obj.busEntryEnd(i)], false, 0.254, 0.8, rgba(obj.INK.wire));
    } else if (i.kind === "graphic") {
      const L = scene.levels[H.drawingOrder(i)], pts = shapePoints(i);
      if (i.fill && pts?.length >= 3) emitPolyFill(scene.recs, id, L.tri, pts, rgba(i.schPaint?.fill || "#ffffb0"));
      emitPolyline(scene.recs, id, L.seg, pts, !!i.closed, H.schematicStrokeWidth(i), 1, rgba(i.schPaint?.ink || SCH.body));
    } else if (i.kind === "part") {
      emitPartVectors(scene, raw, doc, defs, H, proj, !!opts.hideRegionGuides);
    } else if (i.kind === "junction") {
      emitDisc(scene.recs, id, scene.levels[4].seg, i.x, i.y, 0.4, 1.9, rgba(i.schPaint?.ink || SCH.body));
    } else if (i.kind === "noerc" && obj) {
      const g = obj.noErcGeometry(i), col = rgba(g.color), L = scene.levels[4];
      for (const [pts, closed] of g.lines) emitPolyline(scene.recs, id, L.seg, pts, closed, g.width, 0.8, col);
      for (const [cx, cy, r] of g.circles) emitPolyline(scene.recs, id, L.seg, sampleCircle(cx, cy, r, 24), true, g.width, 0.8, col);
    } else if (i.kind === "power" && obj) {
      emitPowerVectors(scene, i, {type: "power", style: obj.POWER[i.style] ?? 2, direction: i.direction || 0, ink: SCH.component});
    } else if ((i.kind === "port" || i.kind === "offsheet") && obj) {
      const off = i.kind === "offsheet", angle = off ? Waffle.offsheetAngle(i) : (i.angle || 0);
      if (off && Waffle.offsheetIO(i.io) === "unspecified") {
        if (i.schPaint?.offSheet) emitPowerVectors(scene, i, i.schPaint, i.angle || 0);
        else {
          const f = {x: i.x, y: i.y, angle: i.angle || 0}, c = rgba(i.harnessType ? "#10589c" : SCH.component);
          for (const dx of [0, 1.1]) emitPolyline(scene.recs, id, scene.levels[4].seg, [[dx, -1.1], [dx + 1.1, 0], [dx, 1.1]].map(q => Waffle.world(q, f)), false, 0.2, 0.8, c);
        }
      } else {
        const s = obj.portShape(i), isH = !!i.harnessType, pts = s.points.map(q => Waffle.world(q, {x: i.x, y: i.y, angle}));
        if (!off) emitPolyFill(scene.recs, id, scene.levels[4].tri, pts, rgba(isH ? "#d4ebff" : obj.INK.portFill));
        emitPolyline(scene.recs, id, scene.levels[4].seg, pts, true, 0.15, 0.8, rgba(isH ? "#10589c" : SCH.component));
      }
    } else if (isHollowContainer(i)) {
      emitHollowContainerVectors(scene, i, H);
    }
  }
  function emitBackdropVectors(scene, doc) {
    const SCH = WaffleSchAppearance, rgba = WaffleCanvasGPUCore.rgba;
    if (SCH.isInfinite(doc)) return;
    const p = doc.schDrawing || doc.schRestored?.sheet, bounds = SCH.pageBounds(doc);
    const [left, top, right, bottom] = bounds, sheet = p ? null : SCH.sheetOf(doc);
    const borderCol = rgba("#64748b"), recs = null, id = "__backdrop__";
    emitPolyline(recs, id, scene.backdropSeg, [[left, top], [right, top], [right, bottom], [left, bottom]], true, 0, 1, borderCol);
    const zl = SCH.zoneLayout(p, sheet, bounds);
    if (zl) {
      const [x, y, r, b] = zl.inner;
      emitPolyline(recs, id, scene.backdropSeg, [[x, y], [r, y], [r, b], [x, b]], true, 0, 1, borderCol);
      if (zl.zones) {
        for (let k = 1; k < zl.cols; k++) {
          const x0 = x + (r - x) * k / zl.cols;
          emitSeg(recs, id, scene.backdropSeg, x0, top, x0, y, 0, 1, borderCol);
          emitSeg(recs, id, scene.backdropSeg, x0, b, x0, bottom, 0, 1, borderCol);
        }
        for (let k = 1; k < zl.rows; k++) {
          const y0 = y + (b - y) * k / zl.rows;
          emitSeg(recs, id, scene.backdropSeg, left, y0, x, y0, 0, 1, borderCol);
          emitSeg(recs, id, scene.backdropSeg, r, y0, right, y0, 0, 1, borderCol);
        }
      }
    }
    for (const shape of p?.frame || []) {
      if (shape.kind !== "path" || !shape.points?.length) continue;
      if (shape.solid) emitPolyFill(recs, id, scene.backdropTri, shape.points, rgba(shape.fill || "#000000"));
      emitPolyline(recs, id, scene.backdropSeg, shape.points, !!shape.closed, shape.width ?? 0, 0.65, rgba(shape.ink || "#000000"));
    }
  }

  // ------------------------------------------------------------------ viewport text & hollow-container captions
  function drawHollowContainerOverlay(ctx, i, scale, hot) {
    const obj = WaffleSchObjects, SCH = WaffleSchAppearance;
    const ink = c => hot ? SCH.select : c;
    if (i.kind === "compilemask") {
      const [x0, y0, x1, y1] = obj.frameBounds(i), on = i.enabled !== false, caption = obj.maskCaptionAt(i);
      if (!on) {
        ctx.save();
        ctx.setLineDash([2 / scale, 3 / scale]);
        ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0);
        ctx.strokeStyle = ink("#94a3b8"); ctx.lineWidth = Math.max(0.15, 0.8 / scale); ctx.stroke();
        ctx.restore();
      }
      if (caption) obj.text(ctx, caption.label, caption.x, caption.y, {size: caption.size, baseline: "top", ink: ink(on ? obj.INK.sheet : "#64748b"), bold: true}, scale);
      return;
    }
    if (i.kind === "blanket") {
      const ring = obj.blanketEdges(i), [x0, y0, x1, y1] = obj.box(i);
      ctx.save();
      ctx.beginPath(); ctx.moveTo(...ring[0]);
      for (let k = 1; k < ring.length; k++) ctx.lineTo(...ring[k]);
      ctx.closePath();
      ctx.strokeStyle = ink("#b91c1c"); ctx.lineWidth = Math.max(0.24, 1.2 / scale);
      ctx.setLineDash([5 / scale, 3 / scale]); ctx.stroke(); ctx.setLineDash([]);
      ctx.restore();
      if (x1 - x0 > 4 && y1 - y0 > 2.4) obj.text(ctx, obj.blanketLabel(i), x0 + 1.2, y0 + 1.2, {size: SCH.fontSize * 0.82, baseline: "top", ink: ink("#991b1b"), bold: true}, scale);
      return;
    }
    if (i.kind === "textframe" && obj.isFrame(i) && i.text && i.w > 3 && i.h > 2.2) {
      const dark = isDarkPaper(SCH.paper), fs = SCH.fontSize * 0.88;
      ctx.save();
      ctx.beginPath(); ctx.rect(i.x, i.y, i.w, i.h); ctx.clip();
      ctx.font = "600 " + fs + "px system-ui, sans-serif";
      const tw = ctx.measureText ? ctx.measureText(i.text).width : obj.textWidth(i.text, fs);
      const pillH = Math.min(i.h - 1.6, fs * 1.75), pillW = Math.min(i.w - 2.4, tw + 2.8);
      if (pillH > 0.5 && pillW > 1) {
        const px = i.x + 1.2, py = i.y + 1.0, pr = Math.min(1.1, pillH / 2);
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(px, py, pillW, pillH, pr); else ctx.rect(px, py, pillW, pillH);
        ctx.fillStyle = dark ? "rgba(148,163,184,0.20)" : "rgba(71,85,105,0.12)"; ctx.fill();
        ctx.fillStyle = ink(dark ? "#e2e8f0" : "#334155"); ctx.textAlign = "left"; ctx.textBaseline = "middle";
        ctx.fillText(i.text, px + 1.4, py + pillH / 2 + 0.05, Math.max(1, pillW - 2.8));
      }
      ctx.restore();
    }
  }
  function drawTextOnly(ctx, item, doc, defs, scale, opts, H, pinOnly, hot, faint) {
    const SCH = WaffleSchAppearance, obj = G.WaffleSchObjects;
    const i = doc.schRestored ? SCH.displayItem(doc, item) : item;
    const selected = H.chosen(item, opts), proj = H.ownerProject(doc, opts.project);
    if (faint) { ctx.save(); ctx.globalAlpha *= 0.3; }
    try {
      if (i.kind === "part") {
        const {item: pItem, def} = H.resolvePart(i, doc, defs, proj);
        const g = H.partGeom(def, "schematic", pItem);
        if (g?.shapes?.length) {
          ctx.save(); ctx.translate(pItem.x, pItem.y); if (pItem.angle) ctx.rotate(rad(pItem.angle));
          for (const s0 of g.shapes) {
            if (s0.kind !== "text" || s0.schPaint?.pinNameFallback) continue;
            if (pinOnly !== !!Waffle.isPinText(s0)) continue;
            const s = pItem.mirror ? H.mirrorText(s0) : s0;
            SCH.shape(ctx, Waffle.special(s, pItem, def), scale, selected);
          }
          ctx.restore();
        }
        if (pinOnly) { SCH.pinText(ctx, pItem, def, scale, selected); return; }
        const pos = H.referencePositions(pItem, def, "schematic", scale);
        const shown = opts.compiledView ? opts.compiledView.displayPart(pItem) : pItem;
        SCH.refs(ctx, Waffle.gateLabel(shown, def), pos, scale, selected, doc, def, proj, opts.titleBlockParameters);
        obj?.drawParams?.(ctx, shown, pos, scale, selected, doc, def, proj, opts.titleBlockParameters);
        return;
      }
      if (pinOnly) return;
      if (isHollowContainer(i)) { drawHollowContainerOverlay(ctx, i, scale, hot); return; }
      const selCol = SCH.select;
      if (i.kind === "label" || i.kind === "netlabel") {
        SCH.label(ctx, i, scale, hot, doc, proj, opts.titleBlockParameters);
        if (i.kind === "netlabel") H.labelAnchor(ctx, i, scale, selected || item === opts.ghost);
      } else if (i.kind === "power" && obj) {
        const p = {type: "power", style: obj.POWER[i.style] ?? 2, direction: i.direction || 0, showName: i.showName !== false, family: "Times New Roman", size: SCH.fontSize, ink: SCH.component};
        if (p.showName) {
          const g = SCH.powerGeometry(p), d = Waffle.rotate([1, 0], g.rotation), off = Waffle.rotate([g.gap, 0], g.rotation);
          SCH.glyph(ctx, i.text, i.x + off[0], i.y + off[1], {...p, angle: 0, align: d[0] > 0.5 ? "left" : d[0] < -0.5 ? "right" : "center", baseline: d[1] > 0.5 ? "top" : d[1] < -0.5 ? "bottom" : "middle"}, scale, hot ? selCol : p.ink);
        }
        SCH.crossReferences(ctx, i, scale, hot);
      } else if ((i.kind === "port" || i.kind === "offsheet") && obj) {
        const off = i.kind === "offsheet", angle = off ? Waffle.offsheetAngle(i) : (i.angle || 0);
        if (off && Waffle.offsheetIO(i.io) === "unspecified") {
          if (i.schPaint?.offSheet) {
            const p = i.schPaint;
            if (p.showName) {
              const g = SCH.powerGeometry(p), d = Waffle.rotate([1, 0], g.rotation), offP = Waffle.rotate([g.gap, 0], g.rotation);
              ctx.save(); ctx.translate(i.x, i.y); if (i.angle) ctx.rotate(rad(i.angle));
              SCH.glyph(ctx, i.text, offP[0], offP[1], {...p, angle: 0, align: d[0] > 0.5 ? "left" : d[0] < -0.5 ? "right" : "center", baseline: d[1] > 0.5 ? "top" : d[1] < -0.5 ? "bottom" : "middle"}, scale, hot ? selCol : (p.ink || SCH.component));
              ctx.restore();
            }
          } else {
            const f = {x: i.x, y: i.y, angle: i.angle || 0}, at = Waffle.world([2.9, 0], f), turned = ((angle % 360) + 360) % 360;
            obj.text(ctx, i.text, at[0], at[1], {align: turned === 180 ? "right" : "left", angle: turned === 90 || turned === 270 ? -90 : 0, ink: hot ? selCol : (i.harnessType ? "#10589c" : SCH.component), negate: true}, scale);
          }
        } else {
          const s = obj.portShape(i), mid = Waffle.world([s.textX, 0], {x: i.x, y: i.y, angle});
          obj.text(ctx, i.text, mid[0], mid[1], {align: "center", ink: hot ? selCol : (i.harnessType ? "#0b3d6e" : SCH.component), angle: angle % 180 ? -90 : 0, size: SCH.fontSize * 0.9, negate: true}, scale);
        }
        if (i.schPaint?.crossReferences) SCH.crossReferences(ctx, i, scale, hot);
        else if (opts.liveCrossRefs?.get(i.id)) SCH.drawCrossRefText(ctx, i, opts.liveCrossRefs.get(i.id), scale, hot);
      }
    } finally {
      if (faint) ctx.restore();
    }
  }

  // ------------------------------------------------------------------ Option A overview headers & top 2D overlay
  function drawOverviewHeaders(I, st, doc, defs, opts, H, cam, gesture) {
    const SCH = WaffleSchAppearance;
    if (!SCH.isInfinite(doc) || opts.noOverviewHeaders || opts.pixelParity || opts.print || opts.static) return;
    const scale = cam[2], alpha = clamp01((OVERVIEW_HIGH - scale) / (OVERVIEW_HIGH - OVERVIEW_LOW));
    if (alpha <= 0.01) return;
    const clustersApi = G.WaffleSchClusters;
    if (!clustersApi) return;
    const S = st.scene;
    if (S.clustersRev !== S.rev) {
      if (gesture || opts.transientGeometry) { st.needsTierSettle = true; if (!S.clusters) return; }
      else {
        S.clusters = clustersApi.cluster(doc, defs, {drawingBounds: H.drawingBounds(doc, defs, S.cache.project)});
        S.clustersRev = S.rev;
      }
    }
    if (!S.clusters?.length) return;
    const ctx = I.ctx, dpr = cam[6], W = cam[4], Ht = cam[5], placed = [];
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.font = '600 11px system-ui, -apple-system, BlinkMacSystemFont, "DejaVu Sans", sans-serif';
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const cl of S.clusters) {
      if (!cl.bounds || !cl.name) continue;
      const a = I.worldToScreen([cl.bounds[0], cl.bounds[1]]), b = I.worldToScreen([cl.bounds[2], cl.bounds[3]]);
      if (b[0] < 0 || a[0] > W || b[1] < 0 || a[1] > Ht) continue;
      if (b[0] - a[0] < 24 && b[1] - a[1] < 16) continue;
      const bw = cl._bw ?? (cl._bw = Math.min(220, Math.ceil(ctx.measureText(cl.name).width + 14))), bh = 20;
      const x = Math.round(Math.max(6, Math.min(W - bw - 6, a[0])));
      const y = Math.round(Math.max(6, Math.min(Ht - bh - 6, a[1] - bh - 4)));
      const box = [x, y, x + bw, y + bh];
      if (placed.some(p => boxesOverlap(p, box))) continue;
      placed.push(box);
      ctx.fillStyle = SCH.paper || "#fffcf8"; ctx.fillRect(x, y, bw, bh);
      ctx.strokeStyle = SCH.grid || "#e6e3dc"; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, bh - 1);
      ctx.fillStyle = SCH.wire || "#000080"; ctx.fillText(cl.name, x + 7, y + bh / 2 + 0.5, bw - 14);
    }
    ctx.restore();
  }
  function drawTop2D(I, st, doc, defs, opts, H, cam, viewport, gesture) {
    const ctx = I.ctx, W = I.canvas.width, Ht = I.canvas.height, scale = cam[2];
    const SCH = WaffleSchAppearance, obj = G.WaffleSchObjects, mk = G.WaffleMarkup;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, Ht); ctx.restore();
    I.boardTransform();
    const byId = st.scene.cache.byId, schBox = (b, gripsOnly = false) => SCH.selection(ctx, b, scale, gripsOnly);
    const proj = H.ownerProject(doc, opts.project);
    if (opts.editing != null) {
      const ed = byId?.get(opts.editing);
      if (ed && H.visible(ed, opts.hidden) && !opts.hide?.has(ed)) {
        const edOpts = {
          ...opts, imageViewport: viewport, leaderDrawn: true,
          ...(mk ? {notesPolicy: mk.policy(doc, opts), notesDark: mk.darkPaper(opts), noteIndexes: new Map()} : null)
        };
        H.drawSheetItem(ctx, ed, doc, defs, scale, edOpts, false);
      }
    }
    const drawSel = id => {
      if (id === opts.editing) return;
      const raw = byId?.get(id);
      if (!raw || !H.visible(raw, opts.hidden) || opts.hide?.has(raw)) return;
      const b = st.scene.cache.boxes.get(raw);
      if (!b || !boxesOverlap(b, viewport)) return;
      const item = doc.schRestored ? SCH.displayItem(doc, raw) : raw;
      if (item.kind === "part") {
        const {item: pi, def} = H.resolvePart(item, doc, defs, proj), g = H.partGeom(def, "schematic", pi);
        schBox(WaffleCanvas.partBox(pi, g));
        for (const pin of g?.pins || []) if (!pin.hidden) SCH.grip(ctx, Waffle.world([pin.x, pin.y], pi), scale);
      } else if (item.kind === "wire") {
        for (const pt of item.points || []) SCH.grip(ctx, pt, scale);
      } else if (item.kind === "label" || item.kind === "netlabel") {
        schBox(SCH.labelBox(item, doc, undefined, proj, opts.titleBlockParameters));
      } else if (mk?.kind(item)) {
        if (mk.policy(doc, opts).hit({kind: mk.kind(item), id: item.id})) {
          const rg = obj?.grips?.(item) || []; schBox(mk.rect(item), rg.length > 0);
          for (const g of rg) SCH.grip(ctx, g.at, scale);
        }
      } else if (obj?.KINDS?.has(item.kind)) {
        const rg = obj.grips(item); schBox(obj.box(item), rg.length > 0);
        const pts = item.kind === "bus" || item.kind === "signalharness" ? (item.points || []) : [...obj.hotspots(item), ...rg.map(g => g.at)];
        for (const q of pts) SCH.grip(ctx, q, scale);
      }
    };
    if (opts.selectedIds?.size) {
      for (const id of opts.selectedIds) drawSel(id);
      if (opts.selected != null && !opts.selectedIds.has(opts.selected)) drawSel(opts.selected);
    } else if (opts.selected != null) {
      drawSel(opts.selected);
    }
    drawOverviewHeaders(I, st, doc, defs, opts, H, cam, gesture);
    I.paintTop(doc, defs, opts, null, false, false, undefined, null, null);
  }

  return Object.freeze({
    OVERVIEW_HIGH, OVERVIEW_LOW, STRIDE,
    isHollowContainer, isCardItem, isVectorItem, hasText, isReactiveCard,
    makeBuf, trimBuf, markBufState, emitWireBand, emitItemVectors, emitBackdropVectors,
    drawTextOnly, drawTop2D
  });
})();
