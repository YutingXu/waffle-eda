"use strict";
// ASCII DXF reader and writer for board outlines and mechanical layers.
//
// read(text) walks group-code pairs with a cursor (no line array), converting
// each entity to segments as soon as it ends, so a 100k-entity file needs
// memory for its geometry only. Supported: LINE, ARC, CIRCLE, LWPOLYLINE and
// POLYLINE (bulges), SPLINE (sampled), ELLIPSE, INSERT (nested, arrays,
// mirrored) from R12 to R2018. Output segments use the board-shape format in
// the file's units with Y flipped to the model's Y-down axis; segments(...)
// scales them to millimetres.
globalThis.WaffleDXF = (() => {
  const D2R = Math.PI / 180;
  // $INSUNITS codes in millimetres. 21 to 24 are US survey units: a survey foot is 1200/3937 m.
  const INSUNITS = {1: 25.4, 2: 304.8, 3: 1609344, 4: 1, 5: 10, 6: 1000, 7: 1e6, 8: 2.54e-5, 9: .0254, 10: 914.4, 11: 1e-7, 12: 1e-6, 13: 1e-3, 14: 100, 15: 1e4, 16: 1e5,
    21: 1200000 / 3937, 22: 100000 / 3937, 23: 3600000 / 3937, 24: 5280 * 1200000 / 3937};
  const UNIT_NAMES = {1: "in", 2: "ft", 3: "mi", 4: "mm", 5: "cm", 6: "m", 7: "km", 8: "µin", 9: "mil", 10: "yd", 11: "Å", 12: "nm", 13: "µm", 14: "dm", 15: "dam", 16: "hm",
    21: "US survey ft", 22: "US survey in", 23: "US survey yd", 24: "US survey mi"};
  const UNITS = {mm: 1, cm: 10, m: 1000, in: 25.4, mil: .0254, ft: 304.8, um: .001};
  const MAX_DEPTH = 16, MAX_DEGREE = 32, MAX_ARRAY = 1000;
  // Older drawings are written in the code page $DWGCODEPAGE names (ANSI_1252, ANSI_932, ...); newer ones, and many
  // tools whatever the version, write UTF-8.
  const CODE_PAGES = {874: "windows-874", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5"};
  function decode(bytes) {
    try { return new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
    catch { // silent: probe (not UTF-8: the drawing's code page below)
      const western = new TextDecoder("windows-1252");
      const page = /\$DWGCODEPAGE\s+3\s+ANSI_(\d+)/i.exec(western.decode(bytes.subarray(0, 65536)))?.[1];
      try { return new TextDecoder(CODE_PAGES[page] || "windows-" + (page || 1252)).decode(bytes); }
      catch { return western.decode(bytes); /* silent: probe (the runtime does not decode this page) */ }
    }
  }
  // A character outside the drawing's code page is written \U+XXXX.
  const plain = s => s.includes("\\U+") ? s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s;

  // ---------------------------------------------------------------------------
  // Geometry in DXF axes (Y up, arcs counter-clockwise from start to end).
  const up = (c, r, a) => [c[0] + r * Math.cos(a * D2R), c[1] + r * Math.sin(a * D2R)];
  const n360 = a => ((a % 360) + 360) % 360;
  const sweepOf = s => { const d = s.ccw ? n360(s.end - s.start) : -n360(s.start - s.end); return d === 0 ? (s.ccw ? 360 : -360) : d; };
  const L = (a, b) => ({kind: "line", a, b});
  const C = (c, r, start, end, ccw = true) => ({kind: "arc", c, r, start, end, ccw});
  const MAX_BULGE = 1e5, MAX_ARC_SEGMENTS = 4096;
  const segFinite = g => g.kind === "line" ? Number.isFinite(g.a[0]) && Number.isFinite(g.a[1]) && Number.isFinite(g.b[0]) && Number.isFinite(g.b[1])
    : g.kind === "arc" ? Number.isFinite(g.c[0]) && Number.isFinite(g.c[1]) && Number.isFinite(g.r) && g.r > 0 && Number.isFinite(g.start) && Number.isFinite(g.end)
    : Number.isFinite(g.center[0]) && Number.isFinite(g.center[1]) && Number.isFinite(g.cosineAxis[0]) && Number.isFinite(g.cosineAxis[1]) && Number.isFinite(g.sineAxis[0]) && Number.isFinite(g.sineAxis[1]) && Number.isFinite(g.start) && Number.isFinite(g.sweep);
  function bulgeSeg(a, b, bulge) {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!Number.isFinite(d) || !(Math.abs(bulge) > 1e-12) || d < 1e-12) return L(a, b);
    const ab = Math.abs(bulge);
    if (ab > MAX_BULGE) return L(a, b);
    const s = d * (1 / bulge - bulge) / 4;
    const cx = (a[0] + b[0]) / 2 - (b[1] - a[1]) / d * s, cy = (a[1] + b[1]) / 2 + (b[0] - a[0]) / d * s;
    const r = d * (1 / ab + ab) / 4;
    const st = Math.atan2(a[1] - cy, a[0] - cx) / D2R, en = Math.atan2(b[1] - cy, b[0] - cx) / D2R;
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r) || !(r > 0) || !Number.isFinite(st) || !Number.isFinite(en)) return L(a, b);
    return C([cx, cy], r, st, en, bulge > 0);
  }
  const polyline = (pts, closed) => {
    const out = [];
    for (let i = 0; i + 1 < pts.length; i++) out.push(L(pts[i], pts[i + 1]));
    if (closed && pts.length > 2) out.push(L(pts[pts.length - 1], pts[0]));
    return out;
  };
  // Affine [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f.
  const ID = [1, 0, 0, 1, 0, 0];
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const tp = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
  const isId = m => m === ID;
  function transform(segs, m, tol) {
    if (isId(m) && segs.every(g => g.kind !== "ellipseArc")) return segs.every(segFinite) ? segs : null;
    const det = m[0] * m[3] - m[1] * m[2], s = Math.sqrt(Math.abs(det)), eps = 1e-9 * Math.max(1, s);
    if (!Number.isFinite(det) || !Number.isFinite(s)) return null;
    const similar = Math.abs(m[0] - m[3]) < eps && Math.abs(m[1] + m[2]) < eps || Math.abs(m[0] + m[3]) < eps && Math.abs(m[1] - m[2]) < eps;
    const out = [];
    for (const g of segs) {
      if (g.kind !== "ellipseArc" && isId(m)) { if (!segFinite(g)) return null; out.push(g); continue; }
      if (g.kind === "line") {
        const a = tp(m, g.a), b = tp(m, g.b);
        if (!finite([...a, ...b])) return null;
        out.push(L(a, b)); continue;
      }
      if (g.kind === "arc" && similar && s > 0) {
        const c = tp(m, g.c), nr = g.r * s, a = tp(m, up(g.c, g.r, g.start)), b = tp(m, up(g.c, g.r, g.end));
        if (!finite([...c, nr, ...a, ...b]) || !(nr > 0)) return null;
        const full = Math.abs(sweepOf(g)) === 360, st = Math.atan2(a[1] - c[1], a[0] - c[0]) / D2R, en = full ? st : Math.atan2(b[1] - c[1], b[0] - c[0]) / D2R;
        if (!Number.isFinite(st) || !Number.isFinite(en)) return null;
        out.push(C(c, nr, st, en, det > 0 ? g.ccw : !g.ccw));
      } else {
        const ellipse = g.kind === "ellipseArc", [x, y] = tp(m, ellipse ? g.center : g.c);
        const axis = ([u, v]) => [m[0] * u + m[2] * v, -m[1] * u - m[3] * v];
        const edge = {kind: "ellipseArc", center: [x, -y], start: g.start, sweep: ellipse ? g.sweep : sweepOf(g),
          cosineAxis: axis(ellipse ? g.cosineAxis : [g.r, 0]), sineAxis: axis(ellipse ? g.sineAxis : [0, g.r])};
        if (!segFinite(edge)) return null;
        const points = WaffleGeometryCurves.project([edge], tol, {maxSegments: MAX_ARC_SEGMENTS});
        if (!points.every(p => finite(p))) return null;
        out.push(...polyline(points.map(([px, py]) => [px, -py]), false));
      }
    }
    return out;
  }
  // Object coordinate system with extrusion (0, 0, -1): x mirrored.
  const OCS_FLIP = [-1, 0, 0, 1, 0, 0];

  // ---------------------------------------------------------------------------
  // Group-code cursor.
  function cursor(text) {
    let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0, line = 0;
    const n = text.length;
    const readLine = () => {
      if (pos >= n) return null;
      let e = text.indexOf("\n", pos); if (e < 0) e = n;
      const s = text.slice(pos, e); pos = e + 1; line++;
      return s;
    };
    const t = {code: -1, value: "", get line() { return line; }, done: false,
      next() {
        const c = readLine(), v = readLine();
        if (c == null || v == null) { this.done = true; this.code = 0; this.value = "EOF"; return false; }
        const code = +c.trim();
        if (!Number.isInteger(code) || c.trim() === "") throw Error("Malformed DXF near line " + line + ": expected a group code.");
        this.code = code; this.value = v.trim();
        return true;
      }};
    return t;
  }
  // Collect an entity's group codes until the next code 0.
  function gather(t) {
    const type = t.value, line = t.line - 1, codes = [], vals = [];
    while (t.next() && t.code !== 0) { codes.push(t.code); vals.push(t.value); }
    return {type, line, codes, vals};
  }
  const str = (r, code, def = "") => { const i = r.codes.indexOf(code); return i < 0 ? def : r.vals[i]; };
  // Geometry and integer flags/counts: a missing group reads as its default (0 unless the group has
  // another), as it always has. A present but malformed value reads as NaN, so the entity is skipped
  // or warned instead of becoming 0 or truncating silently.
  const realValue = v => v === "" ? NaN : Number(v);
  const real = (r, code, def = 0) => { const i = r.codes.indexOf(code); return i < 0 ? def : realValue(r.vals[i]); };
  const intValue = v => { const n = realValue(v); return Number.isInteger(n) ? n : NaN; };
  const int = (r, code, def = 0) => { const i = r.codes.indexOf(code); return i < 0 ? def : intValue(r.vals[i]); };
  const finite = values => values.every(Number.isFinite);

  // ---------------------------------------------------------------------------
  // Entity conversion (DXF axes, own units).
  function lwpolyline(r, warn) {
    const pts = [], bulges = [], flag = int(r, 70, 0);
    for (let i = 0; i < r.codes.length; i++) {
      const c = r.codes[i];
      if (c === 10) { pts.push([realValue(r.vals[i]), 0]); bulges.push(0); }
      else if (c === 20 && pts.length) pts[pts.length - 1][1] = realValue(r.vals[i]);
      else if (c === 42 && pts.length) bulges[bulges.length - 1] = realValue(r.vals[i]);
    }
    if (!finite([flag, ...pts.flat(), ...bulges])) return null;
    return polyFrom(pts, bulges, (flag & 1) === 1, warn);
  }
  function polyFrom(pts, bulges, closed, warn) {
    const segs = [];
    const addSeg = (a, b, bulge) => {
      const g = bulgeSeg(a, b, bulge);
      if (Math.abs(bulge) > MAX_BULGE && g.kind === "line") warn?.("Extreme polyline bulges were linearized");
      segs.push(g);
    };
    for (let i = 0; i + 1 < pts.length; i++) addSeg(pts[i], pts[i + 1], bulges[i]);
    if (closed && pts.length > 1) addSeg(pts[pts.length - 1], pts[0], bulges[pts.length - 1]);
    return {segs: segs.filter(g => g.kind === "arc" || g.a[0] !== g.b[0] || g.a[1] !== g.b[1]), closed};
  }
  function ellipse(r, warn) {
    const c = [real(r, 10), real(r, 20)], m = [real(r, 11), real(r, 21)], k = real(r, 40, 1), nz = real(r, 230, 1);
    let t0 = real(r, 41, 0), t1 = real(r, 42, 2 * Math.PI);
    if (!finite([...c, ...m, k, nz, t0, t1])) return null;
    const minor = nz >= 0 ? [-m[1] * k, m[0] * k] : [m[1] * k, -m[0] * k];
    const at = t => [c[0] + m[0] * Math.cos(t) + minor[0] * Math.sin(t), c[1] + m[1] * Math.cos(t) + minor[1] * Math.sin(t)];
    let span = t1 - t0; if (span <= 1e-12) { span %= 2 * Math.PI; if (span <= 1e-12) span += 2 * Math.PI; } if (span > 2 * Math.PI) span = 2 * Math.PI;
    const a = Math.hypot(m[0], m[1]);
    if (!(a > 0)) return {segs: []};
    const full = Math.abs(span - 2 * Math.PI) < 1e-9;
    if (Math.abs(k - 1) < 1e-9) {
      const p0 = at(t0), p1 = at(t0 + span), s = Math.atan2(p0[1] - c[1], p0[0] - c[0]) / D2R;
      return {segs: [C(c, a, s, full ? s : Math.atan2(p1[1] - c[1], p1[0] - c[0]) / D2R, nz >= 0)], closed: full};
    }
    warn("Ellipses were approximated by line segments");
    return {segs: [{kind: "ellipseArc", center: c, cosineAxis: m, sineAxis: minor, start: t0 / D2R,
      sweep: full ? 360 : span / D2R}], closed: full};
  }
  function spline(r, tol, warn) {
    const p = int(r, 71, 3), flags = int(r, 70, 0), knots = [], weights = [], ctrl = [], fit = [];
    for (let i = 0; i < r.codes.length; i++) {
      const c = r.codes[i], v = realValue(r.vals[i]);
      if (c === 40) knots.push(v); else if (c === 41) weights.push(v);
      else if (c === 10) ctrl.push([v, 0]); else if (c === 20 && ctrl.length) ctrl[ctrl.length - 1][1] = v;
      else if (c === 11) fit.push([v, 0]); else if (c === 21 && fit.length) fit[fit.length - 1][1] = v;
    }
    if (!finite([p, flags, ...knots, ...weights, ...ctrl.flat(), ...fit.flat()])) return null;
    // Evaluation costs the square of the degree for every sample; CAD tools stop far below this.
    if (p > MAX_DEGREE) { warn("Splines of a degree above " + MAX_DEGREE + " were skipped"); return {segs: []}; }
    const closed = (flags & 1) === 1;
    const n = ctrl.length;
    if (n >= p + 1 && p >= 1 && knots.length === n + p + 1) {
      const W = weights.length === n ? weights : null;
      if (W && W.some(w => !(w > 0))) return null;
      const u0 = knots[p], u1 = knots[n];
      if (!Number.isFinite(u1 - u0) || !(u1 > u0)) return {segs: []};
      // Sample density from the control polygon length.
      let len = 0; for (let i = 1; i < n; i++) len += Math.hypot(ctrl[i][0] - ctrl[i - 1][0], ctrl[i][1] - ctrl[i - 1][1]);
      if (!Number.isFinite(len)) return null;
      const count = Math.min(4000, Math.max(8 * (n - p), Math.ceil(Math.sqrt(len / Math.max(tol, 1e-9)) * 2), 16));
      const pts = [];
      let k = p;
      const d = new Array(p + 1);
      for (let s = 0; s <= count; s++) {
        const u = s === count ? u1 : u0 + (u1 - u0) * s / count;
        while (k < n - 1 && knots[k + 1] <= u) k++;
        for (let j = 0; j <= p; j++) { const q = ctrl[k - p + j], w = W ? W[k - p + j] : 1; d[j] = [q[0] * w, q[1] * w, w]; }
        for (let lv = 1; lv <= p; lv++) for (let j = p; j >= lv; j--) {
          const i = k - p + j, den = knots[i + p - lv + 1] - knots[i], al = den ? (u - knots[i]) / den : 0;
          d[j] = [(1 - al) * d[j - 1][0] + al * d[j][0], (1 - al) * d[j - 1][1] + al * d[j][1], (1 - al) * d[j - 1][2] + al * d[j][2]];
        }
        const wx = d[p][0], wy = d[p][1], ww = d[p][2];
        if (!(ww > 1e-15) || !Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(ww)) return null;
        const px = wx / ww, py = wy / ww;
        if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
        pts.push([px, py]);
      }
      warn("Splines were approximated by line segments");
      const shut = closed || Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-9;
      if (shut) pts.pop();
      return {segs: polyline(pts, shut), closed: shut};
    }
    if (fit.length < 2) return {segs: []};
    warn("Splines given only by fit points were drawn as straight lines between them");
    return {segs: polyline(fit, closed), closed};
  }

  // ---------------------------------------------------------------------------
  // Reader
  function read(text, opt = {}) {
    if (typeof text !== "string") text = decode(text instanceof Uint8Array ? text : new Uint8Array(text));
    if (text.startsWith("AutoCAD Binary DXF")) throw Error("Binary DXF is not supported. Save the drawing as ASCII DXF.");
    const t = cursor(text), warnings = new Map(), header = {}, layerTable = new Map(), blocks = new Map();
    const warn = m => warnings.set(m, (warnings.get(m) || 0) + 1);
    const entities = [], skipped = new Map();
    let tol = .005, scaleHint = 1, sawSection = false;
    const tolFor = () => tol / scaleHint;
    // Convert one gathered entity (or a POLYLINE with its vertices).
    const NOUN = {LINE: "lines", ARC: "arcs", CIRCLE: "circles", LWPOLYLINE: "polylines", POLYLINE: "polylines", ELLIPSE: "ellipses", SPLINE: "splines"};
    function convert(r, verts) {
      const type = r.type, nz = real(r, 230, 1), flip = nz < 0;
      // A malformed entity is reported by this warning alone, not also in the skipped-type summary.
      const malformed = () => { r.malformed = true; warn("DXF " + NOUN[type] + " with " + (type === "LINE" ? "missing or " : "") + "malformed coordinates were skipped"); return null; };
      let g = null;
      switch (type) {
        case "LINE": {
          // A LINE needs both end points written out: a missing coordinate skips it too.
          const coordinates = [10, 20, 11, 21].map(code => real(r, code, NaN));
          if (!finite(coordinates)) return malformed();
          const [x, y, endX, endY] = coordinates;
          return {segs: [L([x, y], [endX, endY])], closed: false, flip: false};
        }
        case "ARC": {
          const c = [real(r, 10), real(r, 20)], rr = real(r, 40), start = real(r, 50, 0), end = real(r, 51, 0);
          if (!finite([...c, rr, start, end, nz]) || (rr > 0 && !finite([...up(c, rr, start), ...up(c, rr, end)]))) return malformed();
          if (rr > 0) g = {segs: [C(c, rr, start, end)]};
          break;
        }
        case "CIRCLE": {
          const c = [real(r, 10), real(r, 20)], rr = real(r, 40);
          if (!finite([...c, rr, nz]) || (rr > 0 && !finite([c[0] + rr, c[0] - rr, c[1] + rr, c[1] - rr]))) return malformed();
          // A CIRCLE has an extrusion axis but no start vertex. Optional application data
          // remembers where an editable full-turn path began in its object coordinates.
          const i = r.codes.findIndex((code,k) => code === 1001 && r.vals[k] === "WAFFLE" && r.codes[k+1] === 1000 && r.vals[k+1] === "ARC_START" && r.codes[k+2] === 1040);
          const angle = i >= 0 ? Number(r.vals[i+2]) : 0, start = Number.isFinite(angle) ? n360(angle) : 0;
          if (rr > 0) g = {segs:[C(c,rr,start,start+180), C(c,rr,start+180,start+360)], closed:true};
          break;
        }
        case "LWPOLYLINE": g = lwpolyline(r, warn); if (!g || !Number.isFinite(nz)) return malformed(); break;
        case "POLYLINE": {
          const f = int(r, 70, 0);
          if (!Number.isInteger(f)) return malformed();
          if (f & 80) { warn("3D meshes and polyface meshes were skipped"); return null; }
          const pts = [], bulges = [];
          for (const v of verts) {
            const vf = int(v, 70, 0);
            if (!Number.isInteger(vf)) return malformed();
            if (vf & 16) continue;
            pts.push([real(v, 10), real(v, 20)]); bulges.push(real(v, 42, 0));
          }
          if (!finite([...pts.flat(), ...bulges, nz])) return malformed();
          if (f & 8) { bulges.fill(0); if (nz !== 1) warn("3D polylines were projected onto the XY plane"); }
          g = polyFrom(pts, bulges, (f & 1) === 1, warn);
          if (f & 8) return g.segs.length ? {segs: g.segs, closed: g.closed, flip: false} : null;
          break;
        }
        case "ELLIPSE": g = ellipse(r, warn); if (!g) return malformed(); return g.segs.length ? {...g, flip: false} : null;
        case "SPLINE": g = spline(r, tolFor(), warn); if (!g) return malformed(); return g.segs.length ? {...g, flip: false} : null;
        default: return null;
      }
      if (!g || !g.segs.length) return null;
      return {segs: g.segs, closed: !!g.closed, flip};
    }
    // Read entities until one of the end markers; calls sink(record) for each.
    function readList(endMarkers, sink) {
      while (!t.done) {
        if (t.code !== 0) { t.next(); continue; }
        const type = t.value;
        if (endMarkers.has(type) || type === "EOF") return;
        const r = gather(t);
        if (type === "POLYLINE") {
          const verts = [];
          while (t.code === 0 && t.value === "VERTEX") verts.push(gather(t));
          if (t.code === 0 && t.value === "SEQEND") gather(t);
          sink(r, verts);
        } else if (type === "INSERT") {
          const follow = int(r, 66, 0);
          if (!Number.isInteger(follow)) r._badFollow = true;
          else if (follow === 1) { while (t.code === 0 && t.value === "ATTRIB") gather(t); if (t.code === 0 && t.value === "SEQEND") gather(t); }
          sink(r, null);
        } else sink(r, null);
      }
    }
    // Store raw block content: converted primitives plus unexpanded inserts.
    const layerOf = r => plain(str(r, 8, "0") || "0");
    const sourceOf = r => str(r, 5) || "line " + r.line;
    function skip(r, warning, reason) { warn(warning); opt.entityResult?.(sourceOf(r), r.type, "dropped", layerOf(r), reason); return null; }
    function prim(r, verts) {
      if (int(r, 60) === 1) return skip(r, "Invisible entities were skipped", "The entity is invisible in the drawing.");
      if (r.type === "INSERT") {
        const at = [real(r, 10, 0), real(r, 20, 0)], sx = real(r, 41, 1), sy = real(r, 42, 1), rot = real(r, 50, 0), cs = real(r, 44, 0), rs = real(r, 45, 0), nz = real(r, 230, 1);
        const cols = int(r, 70, 1), rows = int(r, 71, 1);
        if (!r._badFollow && finite([...at, sx, sy, rot, cs, rs, nz, cols, rows]) && cols >= 0 && rows >= 0) {
          if (cols > MAX_ARRAY || rows > MAX_ARRAY) warn("Block arrays of more than " + MAX_ARRAY + " columns or rows were cut to " + MAX_ARRAY);
          return {insert: true, ...(opt.entityResult ? {reference:sourceOf(r)} : {}), layer: layerOf(r), name: str(r, 2), at, sx: sx || 1, sy: sy || 1,
            rot, cols: Math.max(1, Math.min(MAX_ARRAY, cols)), rows: Math.max(1, Math.min(MAX_ARRAY, rows)), cs, rs, flip: nz < 0};
        }
        r.malformed = true;
        warn("DXF block inserts with malformed coordinates were skipped");
      }
      const g = r.type === "INSERT" ? null : convert(r, verts);
      if (!g) {
        if (!["ATTDEF", "ATTRIB", "SEQEND", "VERTEX", "ENDBLK", "BLOCK"].includes(r.type)) {
          // A malformed entity already has its own warning; the summary counts the other skips.
          if (!r.malformed) skipped.set(r.type, (skipped.get(r.type) || 0) + 1);
          opt.entityResult?.(sourceOf(r), r.type, "dropped", layerOf(r));
        }
        return null;
      }
      if (g.flip) {
        g.segs = transform(g.segs, OCS_FLIP, tolFor());
        if (!g.segs) { warn("DXF " + (NOUN[r.type] || "entities") + " with malformed coordinates were skipped"); opt.entityResult?.(sourceOf(r), r.type, "dropped", layerOf(r)); return null; }
      }
      return {type: r.type, layer: layerOf(r), segs: g.segs, closed: g.closed,
        ...(opt.entityResult ? {reference:sourceOf(r), projected:r.type === "POLYLINE" && !!(int(r,70,0) & 8)} : {})};
    }
    const yflip = g => g.kind === "line" ? {kind: "line", a: [g.a[0], -g.a[1]], b: [g.b[0], -g.b[1]]} : {kind: "arc", c: [g.c[0], -g.c[1]], r: g.r, start: g.start, end: g.end, ccw: g.ccw};
    let expanded = 0, expandedSegments = 0;
    function emit(p, m, layer) {
      const transformed = transform(p.segs, m, tolFor());
      if (!transformed) {
        warn("DXF entities with out-of-range coordinates were skipped");
        opt.entityResult?.(p.reference, p.type, "dropped", layer);
        return;
      }
      const segs = transformed.map(yflip);
      if (segs.length) {
        expandedSegments += segs.length;
        if (expandedSegments > 2000000) throw Error("The expanded DXF exceeds two million geometry segments.");
        entities.push({type: p.type, layer, segs, closed: p.closed, ...(opt.entityResult ? {reference:p.reference} : {})});
        if (opt.entityResult) {
          const sampled = p.projected || ["ELLIPSE", "SPLINE"].includes(p.type) || segs.length !== p.segs.length ||
            segs.some((segment, i) => segment.kind !== p.segs[i].kind);
          opt.entityResult(p.reference, p.type, sampled ? "approximated" : "kept", layer);
        }
      }
    }
    function expand(ins, m, parentLayer, stack) {
      const b = blocks.get(ins.name);
      // Skipped inserts count too: arrays of a block full of them would otherwise run on.
      expanded += b ? ins.rows * ins.cols : 1;
      if (expanded > 400000) throw Error("The expanded DXF exceeds 400,000 block placements.");
      if (!b) { opt.entityResult?.(ins.reference, "INSERT", "dropped", ins.layer); warn("Inserts of undefined blocks were skipped"); return; }
      if (stack.length >= MAX_DEPTH || stack.includes(ins.name)) { opt.entityResult?.(ins.reference, "INSERT", "dropped", ins.layer); warn("Recursive or deeply nested blocks were cut off"); return; }
      const layer = ins.layer === "0" ? parentLayer : ins.layer;
      const rot = ins.rot * D2R, cos = Math.cos(rot), sin = Math.sin(rot);
      for (let row = 0; row < ins.rows; row++) for (let col = 0; col < ins.cols; col++) {
        const ox = col * ins.cs, oy = row * ins.rs;
        // p -> R * (S * (p - base) + offset) + at, then OCS.
        let local = [ins.sx * cos, ins.sx * sin, -ins.sy * sin, ins.sy * cos, 0, 0];
        local = mul([1, 0, 0, 1, ins.at[0] + cos * ox - sin * oy, ins.at[1] + sin * ox + cos * oy], mul(local, [1, 0, 0, 1, -b.base[0], -b.base[1]]));
        if (ins.flip) local = mul(OCS_FLIP, local);
        const mm = isId(m) ? local : mul(m, local);
        if (!finite(mm)) { warn("DXF block inserts with malformed coordinates were skipped"); opt.entityResult?.(ins.reference, "INSERT", "dropped", layer); continue; }
        for (const p of b.items) {
          const l = p.layer === "0" ? layer : p.layer;
          if (p.insert) expand(p, mm, l, [...stack, ins.name]);
          else emit(p, mm, l);
        }
      }
    }
    function topSink(r, verts) {
      if (int(r, 67) === 1) { if (model) skipPaper(r); else paper.push([r, verts]); return; }
      model = true;
      place(r, verts);
    }
    // A sheet repeats the model or frames it. In a drawing with nothing in model space it is the drawing.
    let model = false;
    const paper = [], skipPaper = r => skip(r, "Paper space (layout) entities were skipped", "The entity belongs to a paper space layout.");
    function place(r, verts) {
      const p = prim(r, verts);
      if (!p) return;
      if (p.insert) expand(p, ID, p.layer === "0" ? "0" : p.layer, []);
      else emit(p, ID, p.layer);
    }

    t.next();
    while (!t.done) {
      if (!(t.code === 0 && t.value === "SECTION")) { if (t.code === 0 && t.value === "EOF") break; t.next(); continue; }
      t.next();
      const name = t.code === 2 ? t.value : "";
      sawSection = true;
      t.next();
      if (name === "HEADER") {
        let v = "";
        while (!t.done && !(t.code === 0 && t.value === "ENDSEC")) {
          if (t.code === 9) v = t.value;
          else if (t.code === 70 && (v === "$INSUNITS" || v === "$MEASUREMENT" || v === "$LUNITS")) {
            const n = intValue(t.value);
            if (Number.isInteger(n)) header[v] = n;
            else warn("DXF header value for " + v + " is malformed and was ignored");
          }
          else if (v === "$ACADVER" && t.code === 1) header.$ACADVER = t.value;
          t.next();
        }
        const u = opt.units && UNITS[opt.units] ? UNITS[opt.units] : INSUNITS[header.$INSUNITS] || (header.$MEASUREMENT === 0 ? 25.4 : 1);
        scaleHint = u; tol = opt.tolerance || .005;
      } else if (name === "TABLES") {
        let table = "";
        while (!t.done && !(t.code === 0 && t.value === "ENDSEC")) {
          if (t.code === 0 && t.value === "TABLE") { t.next(); table = t.code === 2 ? t.value : ""; continue; }
          if (t.code === 0 && t.value === "LAYER" && table === "LAYER") {
            const r = gather(t), nm = plain(str(r, 2));
            if (nm) {
              const c = int(r, 62, 7);
              if (!Number.isInteger(c)) warn("DXF layer color for " + nm + " is malformed and defaulted to 7");
              layerTable.set(nm, {color: Number.isInteger(c) ? c : 7, off: c < 0, frozen: (int(r, 70) & 1) === 1});
            }
            continue;
          }
          t.next();
        }
      } else if (name === "BLOCKS") {
        while (!t.done && !(t.code === 0 && t.value === "ENDSEC")) {
          if (!(t.code === 0 && t.value === "BLOCK")) { t.next(); continue; }
          const h = gather(t), bname = str(h, 2), block = {base: [real(h, 10, 0), real(h, 20, 0)], items: []};
          readList(new Set(["ENDBLK", "ENDSEC"]), (r, verts) => { const p = prim(r, verts); if (p) block.items.push(p); });
          if (t.code === 0 && t.value === "ENDBLK") gather(t);
          // A block without a readable base point is left undefined: its inserts are skipped with a warning.
          if (bname && !finite(block.base)) warn("DXF blocks with a malformed base point were skipped");
          else if (bname) blocks.set(bname, block);
        }
      } else if (name === "ENTITIES") {
        readList(new Set(["ENDSEC"]), topSink);
      } else {
        while (!t.done && !(t.code === 0 && t.value === "ENDSEC")) t.next();
      }
      if (t.code === 0 && t.value === "ENDSEC") t.next();
    }
    if (!sawSection) throw Error("This file is not an ASCII DXF drawing.");
    if (model) {
      for (const [r] of paper) skipPaper(r);
      if (!entities.length) warn("Nothing in model space could be read");
    } else {
      for (const [r, verts] of paper) place(r, verts);
      if (entities.length) warn("Model space is empty, so the paper space (layout) was read, at the scale of the sheet");
    }
    // The text ran out before the EOF group: whatever followed the last complete entity is missing.
    if (t.done) warn("The DXF file ends without its EOF marker: it is incomplete");
    const code = header.$INSUNITS;
    const detected = INSUNITS[code] ? {code, name: UNIT_NAMES[code], mm: INSUNITS[code], assumed: false}
      : header.$MEASUREMENT === 0 ? {code: 0, name: "in", mm: 25.4, assumed: true} : {code: code || 0, name: "mm", mm: 1, assumed: true};
    // Layer summary.
    const layers = new Map();
    for (const e of entities) {
      let l = layers.get(e.layer);
      if (!l) { l = {name: e.layer, count: 0, types: {}, segments: 0}; layers.set(e.layer, l); }
      l.count++; l.segments += e.segs.length; l.types[e.type] = (l.types[e.type] || 0) + 1;
    }
    for (const [nm, v] of layerTable) if (!layers.has(nm)) layers.set(nm, {name: nm, count: 0, types: {}, segments: 0, color: v.color});
    const hidden = [];
    for (const l of layers.values()) {
      const row = layerTable.get(l.name);
      l.color = row?.color ?? 7;
      if (row?.off) l.off = true;
      if (row?.frozen) l.frozen = true;
      if (l.count && (row?.off || row?.frozen)) hidden.push(l.name);
    }
    if (hidden.length) warn("Layers turned off or frozen in the drawing: " + hidden.slice(0, 10).join(", ") + (hidden.length > 10 ? " and " + (hidden.length - 10) + " more" : ""));
    for (const [type, n] of skipped) warn(type + " entities were skipped (" + n + ")");
    return {
      units: detected, version: header.$ACADVER || "", entities,
      layers: [...layers.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      bounds: boundsOf(entities), blocks: blocks.size,
      warnings: [...warnings].map(([m, n]) => n > 1 && !/\(\d+\)$/.test(m) ? m + " (" + n + ")" : m)
    };
  }
  function boundsOf(entities, layers) {
    const S = globalThis.WaffleBoardShape, b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const e of entities) if (!layers || layers.has(e.layer)) S.contourBounds(e.segs, b);
    return b[0] === Infinity ? null : b;
  }
  // Bounded arc projection so extreme-radius DXF arcs never exceed WaffleGeometryCurves' point cap.
  const r6 = v => Math.abs(v) >= 1e15 ? v : Math.round(v * 1e6) / 1e6 + 0;
  function projectArcPoints(S, g, tol) {
    if (!finite([g.c[0] + g.r, g.c[0] - g.r, g.c[1] + g.r, g.c[1] - g.r])) return null;
    const pts = WaffleGeometryCurves.project([WaffleGeometryCurves.arcEdge(g, S.sweep(g))], tol, {maxSegments: MAX_ARC_SEGMENTS}).map(p => [r6(p[0]), r6(p[1])]);
    return pts.every(finite) ? pts : null;
  }
  function arcNeedsCap(S, g, tol = 0.005) {
    const sw = Math.abs(S.sweep(g));
    if (!(g.r > 0) || !(sw > 0)) return false;
    const step = 4 * Math.asin(Math.sqrt(Math.min(1, tol / g.r / 2))) / D2R;
    return !(step > 0) || Math.ceil(sw / Math.min(90, step)) > 16384;
  }
  // Segments of the chosen layers in millimetres: model = file * mm + offset. Line ends are rounded
  // to the micrometre; an arc keeps its exact centre and radius, so its ends (which the board shape
  // welds its lines to) stay the file's own points and a write/read cycle cannot creep.
  function segments(result, opt = {}) {
    const S = globalThis.WaffleBoardShape, k = opt.mm ?? result.units.mm, off = opt.offset || [0, 0], layers = opt.layers ? new Set(opt.layers) : null;
    const P = p => [r6(p[0] * k + off[0]), r6(p[1] * k + off[1])];
    const out = [];
    result.entities.forEach((e, i) => {
      if (layers && !layers.has(e.layer)) return;
      for (const g of e.segs) {
        if (g.kind === "line") {
          const a = P(g.a), b = P(g.b);
          if (finite([...a, ...b])) out.push({seg: {kind: "line", a, b}, id: null, entity: i});
        } else {
          const seg = {kind: "arc", c: [g.c[0] * k + off[0], g.c[1] * k + off[1]], r: g.r * k, start: g.start, end: g.end, ccw: g.ccw};
          if (!segFinite(seg)) continue;
          if (arcNeedsCap(S, seg)) {
            const pts = projectArcPoints(S, seg, 0.005);
            if (pts) for (let j = 0; j + 1 < pts.length; j++) out.push({seg: {kind: "line", a: pts[j], b: pts[j + 1]}, id: null, entity: i});
          } else out.push({seg, id: null, entity: i});
        }
      }
    });
    return out;
  }
  // Entities of the chosen layers as model polylines (for graphics import).
  function polylines(result, opt = {}) {
    const S = globalThis.WaffleBoardShape, k = opt.mm ?? result.units.mm, off = opt.offset || [0, 0], layers = opt.layers ? new Set(opt.layers) : null;
    const tol = opt.tolerance || .005, out = [];
    for (const e of result.entities) {
      if (layers && !layers.has(e.layer)) continue;
      // Split each entity into runs of connected segments.
      const firstOutput = out.length;
      let run = [];
      const flush = () => { if (run.length) out.push({layer: e.layer, points: run, closed: false}); run = []; };
      const first = e.segs[0], full = opt.exactArcs && e.type === "CIRCLE" && e.segs.length === 2 && first.kind === "arc" && e.segs[1].kind === "arc";
      for (const g0 of full ? [{...first, end:first.start}] : e.segs) {
        const g = g0.kind === "line" ? {kind: "line", a: [g0.a[0] * k + off[0], g0.a[1] * k + off[1]], b: [g0.b[0] * k + off[0], g0.b[1] * k + off[1]]}
          : {kind: "arc", c: [g0.c[0] * k + off[0], g0.c[1] * k + off[1]], r: g0.r * k, start: g0.start, end: g0.end, ccw: g0.ccw};
        if (!segFinite(g)) { flush(); continue; }
        if (opt.exactArcs && g.kind === "arc") {
          const pts = projectArcPoints(S, g, tol);
          flush();
          if (pts) out.push({layer:e.layer, arc:g, points:pts, closed:false});
          continue;
        }
        const pts = g.kind === "arc" ? projectArcPoints(S, g, tol) : [S.ends(g)[0].map(r6), S.ends(g)[1].map(r6)];
        if (!pts || !pts.every(finite)) { flush(); continue; }
        const last = run[run.length - 1];
        if (last && Math.hypot(last[0] - pts[0][0], last[1] - pts[0][1]) < 1e-6) run.push(...pts.slice(1)); else { flush(); run = pts.slice(); }
      }
      flush();
      if (e.reference != null) for (let i = firstOutput; i < out.length; i++) out[i].reference = e.reference;
      if (e.closed && out.length) {
        const p = out[out.length - 1];
        if (!p.arc && p.points.length > 2 && Math.hypot(p.points[0][0] - p.points.at(-1)[0], p.points[0][1] - p.points.at(-1)[1]) < 1e-6) { p.points.pop(); p.closed = true; }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // SVG preview: one path per layer, arcs as SVG arcs, capped segment count.
  const previewPath = (segs, f) => globalThis.WaffleBoardShape.svgPath(segs, f);
  function preview(result, opt = {}) {
    const layers = opt.layers ? new Set(opt.layers) : null, max = opt.maxSegments || 40000, byLayer = new Map();
    let used = 0, truncated = false;
    for (const e of result.entities) {
      if (layers && !layers.has(e.layer)) continue;
      if (used + e.segs.length > max) { truncated = true; continue; }
      used += e.segs.length;
      (byLayer.get(e.layer) || byLayer.set(e.layer, []).get(e.layer)).push(...e.segs);
    }
    const b = boundsOf(result.entities, layers);
    const scale = b ? Math.max(b[2] - b[0], b[3] - b[1]) || 1 : 1, digits = Math.max(0, 4 - Math.floor(Math.log10(scale)));
    const f = v => +v.toFixed(Math.min(6, digits));
    return {bounds: b, truncated, paths: [...byLayer].map(([layer, segs]) => ({layer, d: previewPath(segs, f)}))};
  }

  // ---------------------------------------------------------------------------
  // Writer: R12 (AC1009) ASCII, readable by every MCAD and CAM tool.
  // entities: [{layer, segs:[model segments], closed}] in model mm (Y down).
  // opt: {units:"mm"|"in", origin:[x,y] model point mapped to (0,0), mode:"polyline"|"primitives"}
  function write(entities, opt = {}) {
    const S = globalThis.WaffleBoardShape, k = opt.units === "in" ? 25.4 : opt.units === "mil" ? .0254 : 1;
    const o = opt.origin || [0, 0], mode = opt.mode || "polyline", digits = k === 1 ? 6 : 8;
    const fx = v => String(+((v - o[0]) / k).toFixed(digits) + 0), fy = v => String(+((o[1] - v) / k).toFixed(digits) + 0), fr = v => String(+(v / k).toFixed(digits));
    const fa = v => String(+n360(v).toFixed(9));
    const out = [], layerNames = new Map();
    let circleStart = false;
    // R12 layer names are A-Z 0-9 _ $ - and at most 31 long: layers that become the same name are numbered.
    const taken = new Set();
    const name = l => {
      let s = layerNames.get(l);
      if (!s) {
        const base = String(l || "0").toUpperCase().replace(/[^A-Z0-9_$-]+/g, "_").slice(0, 31) || "0";
        s = base;
        for (let n = 2; taken.has(s); n++) s = base.slice(0, 30 - String(n).length) + "_" + n;
        taken.add(s); layerNames.set(l, s);
      }
      return s;
    };
    const ext = [Infinity, Infinity, -Infinity, -Infinity];
    const push = (...pairs) => { for (let i = 0; i < pairs.length; i += 2) out.push(String(pairs[i]), pairs[i + 1]); };
    const halves = g => g.kind === "arc" && Math.abs(S.sweep(g)) === 360 ? S.splitArc(g, [g.start + S.sweep(g) / 2]) : [g];
    for (const e of entities) {
      const L8 = name(e.layer), segs = e.segs.flatMap(halves);
      if (!segs.length) continue;
      S.contourBounds(segs, ext);
      const full = e.segs.length === 1 && e.segs[0].kind === "arc" && Math.abs(S.sweep(e.segs[0])) === 360;
      const twoArcCircle = !full && segs.length === 2 && segs.every(g => g.kind === "arc") && e.closed &&
        segs[0].ccw === segs[1].ccw &&
        Math.abs(segs[0].r - segs[1].r) < 1e-9 &&
        Math.abs(segs[0].c[0] - segs[1].c[0]) < 1e-9 &&
        Math.abs(segs[0].c[1] - segs[1].c[1]) < 1e-9 &&
        Math.abs(Math.abs(S.sweep(segs[0]) + S.sweep(segs[1])) - 360) < 1e-6 &&
        Math.hypot(S.ends(segs[0])[1][0] - S.ends(segs[1])[0][0], S.ends(segs[0])[1][1] - S.ends(segs[1])[0][1]) < 1e-6;
      if (full || twoArcCircle) {
        const g = segs[0];
        push(0, "CIRCLE", 8, L8, 10, g.ccw ? fx(g.c[0]) : String(-Number(fx(g.c[0]))), 20, fy(g.c[1]), 30, "0", 40, fr(g.r));
        if (!g.ccw) push(210,"0",220,"0",230,"-1");
        const start = fa(g.ccw ? g.start : 180-g.start);
        if (+start) { push(1001,"WAFFLE",1000,"ARC_START",1040,start); circleStart=true; }
        continue;
      }
      if (mode === "primitives") {
        for (const g of segs) {
          if (g.kind === "line") push(0, "LINE", 8, L8, 10, fx(g.a[0]), 20, fy(g.a[1]), 30, "0", 11, fx(g.b[0]), 21, fy(g.b[1]), 31, "0");
          else if (g.ccw) push(0, "ARC", 8, L8, 10, fx(g.c[0]), 20, fy(g.c[1]), 30, "0", 40, fr(g.r), 50, fa(g.start), 51, fa(g.end));
          // DXF arcs travel CCW around their extrusion axis. The negative Z axis
          // reverses traversal in the board plane and mirrors the entity's local X.
          else push(0, "ARC", 8, L8, 10, String(-Number(fx(g.c[0]))), 20, fy(g.c[1]), 30, "0", 40, fr(g.r), 50, fa(180 - g.start), 51, fa(180 - g.end), 210, "0", 220, "0", 230, "-1");
        }
        continue;
      }
      // One POLYLINE per connected run, with bulges.
      let i = 0;
      while (i < segs.length) {
        let j = i + 1;
        while (j < segs.length) { const a = S.ends(segs[j - 1])[1], b = S.ends(segs[j])[0]; if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-6) break; j++; }
        const run = segs.slice(i, j), first = S.ends(run[0])[0], last = S.ends(run[run.length - 1])[1];
        const closed = e.closed && i === 0 && j === segs.length && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6;
        i = j;
        // A run shorter than the written precision would be a polyline of one point, which readers drop.
        const at = p => fx(p[0]) + "," + fy(p[1]);
        if (run.every(g => g.kind === "line" && at(g.a) === at(g.b))) continue;
        push(0, "POLYLINE", 8, L8, 66, "1", 10, "0", 20, "0", 30, "0", 70, closed ? "1" : "0");
        for (const g of run) {
          const a = S.ends(g)[0], bl = S.bulgeOf(g);
          push(0, "VERTEX", 8, L8, 10, fx(a[0]), 20, fy(a[1]), 30, "0");
          if (bl) push(42, String(+bl.toFixed(12)));
        }
        if (!closed) push(0, "VERTEX", 8, L8, 10, fx(last[0]), 20, fy(last[1]), 30, "0");
        push(0, "SEQEND", 8, L8);
      }
    }
    const head = [];
    const h = (...pairs) => { for (let i = 0; i < pairs.length; i += 2) head.push(String(pairs[i]), pairs[i + 1]); };
    const code = k === 1 ? "4" : k === 25.4 ? "1" : "9";
    h(0, "SECTION", 2, "HEADER", 9, "$ACADVER", 1, "AC1009", 9, "$INSUNITS", 70, code, 9, "$MEASUREMENT", 70, k === 1 ? "1" : "0");
    if (ext[0] !== Infinity) h(9, "$EXTMIN", 10, fx(ext[0]), 20, fy(ext[3]), 30, "0", 9, "$EXTMAX", 10, fx(ext[2]), 20, fy(ext[1]), 30, "0");
    h(0, "ENDSEC", 0, "SECTION", 2, "TABLES",
      0, "TABLE", 2, "LTYPE", 70, "1", 0, "LTYPE", 2, "CONTINUOUS", 70, "0", 3, "Solid line", 72, "65", 73, "0", 40, "0.0", 0, "ENDTAB",
      0, "TABLE", 2, "LAYER", 70, String(layerNames.size + 1), 0, "LAYER", 2, "0", 70, "0", 62, "7", 6, "CONTINUOUS");
    let color = 1;
    for (const nm of layerNames.values()) if (nm !== "0") h(0, "LAYER", 2, nm, 70, "0", 62, String(color++ % 255 || 1), 6, "CONTINUOUS");
    h(0, "ENDTAB");
    if (circleStart) h(0,"TABLE",2,"APPID",70,"1",0,"APPID",2,"WAFFLE",70,"0",0,"ENDTAB");
    h(0, "ENDSEC", 0, "SECTION", 2, "ENTITIES");
    return head.concat(out, ["0", "ENDSEC", "0", "EOF", ""]).join("\n");
  }

  // ---------------------------------------------------------------------------
  // Board export: outline (exact arcs) plus chosen layers and drill holes.
  function shapeLayerOf(item, s) { return WaffleLayers.shapeLayer(item, s) || s.layer || item.layer || "Top"; }
  function layersOf(doc, defs) {
    const counts = new Map(), add = l => counts.set(l, (counts.get(l) || 0) + 1);
    for (const i of doc.items) {
      if (Array.isArray(i.points) && i.points.length >= 2) add(i.layer || "Top");
      else if (i.kind === "circle" && Number.isFinite(i.r) && i.r > 0) add(i.layer || "Top");
      else if (i.kind === "part") { const fp = Waffle.placedFootprint(defs, i, doc); for (const s of fp?.shapes || []) if (s.kind === "path" || s.kind === "circle") add(shapeLayerOf(i, s)); }
    }
    return [...counts].map(([name, count]) => ({name, count})).sort((a, b) => a.name.localeCompare(b.name));
  }
  function exportBoard(doc, defs, opt = {}) {
    const S = globalThis.WaffleBoardShape, A = globalThis.Waffle, entities = [], chosen = new Set(opt.layers || []);
    const shape = S.current(doc);
    if (opt.outline !== false && shape) {
      const L8 = opt.outlineLayer || "BOARD_OUTLINE";
      for (const contour of S.profileContours(shape)) entities.push({layer:L8, segs:contour, closed:true});
      opt.sourceEntity?.("Board profile", doc.id + "/outline", "kept");
    }
    // Text, pads and vias have no outline here. What a chosen layer has of them is named, not lost in silence.
    const picked = [...chosen], onChosen = (layer, item) => picked.some(l => WaffleLayers.onLayer(layer, l, item));
    const drawn = p => opt.holes && p.drill > 0 && p.plated === false; // a bare hole is all of such a pad
    const left = (kind, id) => opt.sourceEntity?.(kind, id, "dropped", "The DXF export writes outlines, lines and drill holes only.");
    for (const i of (globalThis.WafflePCBDraw ? WafflePCBDraw.forExport(doc, {units: opt.units === "mil" ? "mil" : "mm"}) : doc).items) {
      if (Array.isArray(i.points) && i.points.length >= 2 && chosen.has(i.layer || "Top")) {
        const region = i.fill && i.points.length >= 3 && i.regionShape && S.regionOf(i);
        if (region) {
          for (const contour of S.profileContours(region)) entities.push({layer: i.layer || "Top", segs: contour, closed: true});
        } else {
          const arc = A.pathArc(i);
          entities.push({layer: i.layer || "Top", segs: arc ? [arc] : S.polySegments(i.points, !!i.closed, {fitArcs: true}), closed: !!i.closed});
        }
        opt.sourceEntity?.(i.kind, i.id, i.fill || i.width > 0 ? "approximated" : "kept");
      } else if (i.kind === "circle" && Number.isFinite(i.x) && Number.isFinite(i.y) && Number.isFinite(i.r) && i.r > 0 && chosen.has(i.layer || "Top")) {
        entities.push({layer: i.layer || "Top", segs: [S.arc([i.x, i.y], i.r, 0, 0, true)], closed: true});
        opt.sourceEntity?.(i.kind, i.id, i.fill || i.width > 0 ? "approximated" : "kept");
      } else if (i.kind === "part" && chosen.size) {
        const fp = Waffle.placedFootprint(defs, i, doc);
        let member = 0;
        for (const s of fp?.shapes || []) {
          member++;
          const l = shapeLayerOf(i, s);
          if (!chosen.has(l)) continue;
          if (s.kind === "path" && s.points?.length >= 2) {
            const region = s.fill && s.points.length >= 3 && s.regionShape && S.regionOf(s), place = p => A.world(p, i);
            opt.sourceEntity?.("Footprint graphic", i.id + "/graphic/" + member, s.width > 0 || s.fill ? "approximated" : "kept");
            if (region) {
              for (const contour of S.profileContours(region)) entities.push({layer: l, segs: S.placeContour(contour, place, i.angle || 0, !!i.mirror), closed: true});
            } else {
              const arc = A.pathArc(s);
              entities.push({layer:l, segs:arc ? [A.transformArc(arc, place, i.angle || 0, !!i.mirror)] : S.polySegments(s.points.map(place), !!s.closed, {fitArcs:true}), closed:!!s.closed});
            }
          }
          else if (s.kind !== "circle") left("Footprint " + s.kind, i.id + "/graphic/" + member);
          else if (s.r > 0) { opt.sourceEntity?.("Footprint circle", i.id + "/graphic/" + member, s.width > 0 || s.fill ? "approximated" : "kept"); const c = A.world([s.x, s.y], i); entities.push({layer: l, segs: [S.arc(c, s.r, 0, 0, true)], closed: true}); }
        }
        if (opt.sourceEntity) for (const p of fp?.pads || []) if (!drawn(p) && onChosen(WaffleLayers.padLayer(i, p), p)) left("Pad", i.id + "/pad/" + p.number);
      } else if (chosen.size && opt.sourceEntity && !drawn(i) && onChosen(WaffleLayers.boardLayer(i), i)) left(i.kind === "pad" ? "Pad" : i.kind, i.id);
    }
    if (opt.holes) {
      const hole = (point, pad, parent) => {
        const turn = parent ? (parent.angle || 0) + (parent.mirror === true ? -1 : 1) * (pad.angle || 0) : pad.angle || 0;
        const core = A.drillCore(pad, point, turn, parent?.mirror === true), r = pad.drill / 2;
        let segs;
        if (core.length === 2) {
          const [a, b] = core, t = S.angleOf(a, b), at = (c, k) => S.pointAt(c, r, k);
          segs = [S.line(at(a, t - 90), at(b, t - 90)), S.arc(b, r, t - 90, t + 90, true), S.line(at(b, t + 90), at(a, t + 90)), S.arc(a, r, t + 90, t + 270, true)];
        } else segs = [S.arc(point, r, 0, 0, true)];
        entities.push({layer: opt.holeLayer || "HOLES", segs, closed: true});
        opt.sourceEntity?.("Hole", parent ? parent.id + "/pad/" + pad.number : pad.id, "kept");
      };
      for (const i of doc.items) {
        if ((i.kind === "pad" || i.kind === "via") && i.drill > 0) hole([i.x, i.y], i);
        else if (i.kind === "part") for (const p of Waffle.placedFootprint(defs, i, doc)?.pads || []) if (p.drill > 0) hole(A.world([p.x, p.y], i), p, i);
      }
    }
    let origin = [0, 0];
    if (opt.origin === "board" && shape) { const b = S.bounds(shape); origin = [b[0], b[3]]; }
    else if (opt.origin === "user" && doc.origin) origin = doc.origin;
    return {text: write(entities, {units: opt.units, mode: opt.mode, origin}), entities: entities.length};
  }

  return {read, segments, polylines, preview, previewPath, write, exportBoard, layersOf, bulgeSeg, INSUNITS, UNIT_NAMES, UNITS};
})();
