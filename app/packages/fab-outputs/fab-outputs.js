"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
if (!globalThis.WaffleStackup && typeof require === "function") require("../pcb-stackup/stackup.js");
if (!globalThis.WaffleViaStack && typeof require === "function") require("../pcb-stackup/viastack.js");
if (!globalThis.WaffleGeometryMaterial && typeof require === "function") require("../../kernel/geometry/geometry-material.js");
if (!globalThis.WafflePolygonPour && typeof require === "function") require("../pcb-pours/polygon-pour.js");
if (!globalThis.WaffleMaskOpenings && typeof require === "function") require("../../kernel/geometry/mask-openings.js");
if (!globalThis.WafflePickAndPlace && typeof require === "function") require("./pick-and-place.js");
if (!globalThis.WaffleDRCPours && typeof require === "function") require("../drc/drc-pours.js");

// Fabrication and assembly outputs modelled on Altium's Output Job: Gerber
// RS-274X with X2 attributes, Excellon NC drill, pick and place CSV and
// assembly drawings.
//
// Coordinates: the document model is in millimetres with Y pointing down
// (the canvas convention; Altium Y-up coordinates are negated on import).
// CAM coordinates are Y-up with the board or drill origin. The default "auto" origin is the board
// origin (doc.origin) when set, else "outline": the lower-left corner of the
// board outline as viewed from the top. "user" is doc.origin. With
// the "absolute" origin it is (0, 0), which reproduces Altium's absolute
// coordinates for an imported PcbDoc. NC drill follows this origin unless
// drillOrigin overrides it. A model angle a (clockwise on screen) becomes
// the counter-clockwise output angle -a.
globalThis.WaffleFabOutputs = (() => {
  const A = Waffle, PCB = WafflePCBAppearance, M = WaffleMaskOpenings, L = WaffleResolvedLand;
  const VERSION = "1.0";
  const DEFAULT_PROFILE_WIDTH = .1;

  const {glyphs} = globalThis.WaffleStrokeFont;
  const {strokeText} = globalThis.WafflePCBText;

  // ---------------------------------------------------------------------------
  // Small helpers
  // fixed: toFixed without a negative zero ("-0.000" -> "0.000"); trim: and without trailing zeros
  // or point. Character loops, no regular expressions: these run for every coordinate written.
  const fixed = (v, d) => {
    const s = (+v).toFixed(d);
    if (s.charCodeAt(0) !== 45 || s.charCodeAt(1) !== 48) return s;
    for (let i = 2; i < s.length; i++) { const c = s.charCodeAt(i); if (c !== 48 && !(i === 2 && c === 46)) return s; }
    return s.slice(1);
  };
  const trim = (v, d = 6) => {
    let s = fixed(v, d);
    if (s.indexOf(".") >= 0) { let e = s.length; while (s.charCodeAt(e - 1) === 48) e--; if (s.charCodeAt(e - 1) === 46) e--; s = s.slice(0, e); }
    return s === "-0" ? "0" : s;
  };
  const norm360 = a => { const r = ((a % 360) + 360) % 360; return Math.abs(r - 360) < 1e-9 ? 0 : r; };
  const xml = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&apos;"})[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  const comment = s => String(s).replace(/[^\x20-\x7e]/g, "?").replace(/[*%]/g, "_");
  // Gerber X2 attribute field (Ucamco Gerber Layer Format Specification,
  // revision 2024.05, §3.4.3 "String" and §5.1 "Attributes overview"): fields
  // are printable ASCII separated by commas; %, *, the comma and the
  // backslash itself, and every character outside printable ASCII, are
  // written as \uXXXX (\UXXXXXXXX above the BMP). Control characters are
  // dropped. Equal input always gives equal output.
  function x2Field(v) {
    let out = "";
    for (const ch of String(v ?? "")) {
      const c = ch.codePointAt(0);
      if (c < 0x20 || c === 0x7f) continue;
      if (c <= 0x7e && !"%*,\\".includes(ch)) out += ch;
      else out += c > 0xffff ? "\\U" + c.toString(16).toUpperCase().padStart(8, "0") : "\\u" + c.toString(16).toUpperCase().padStart(4, "0");
    }
    return out;
  }
  const baseName = s => String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Board";
  // File names: options.fileStem when given (the dialog defaults it to the project name), else the board's name.
  const stemOf = (model, o) => o?.fileStem ? baseName(o.fileStem) : baseName(model.doc.name);
  // "My sensor board" -> "My-sensor-board": no spaces or characters fab houses' tools trip over.
  const slug = s => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.+-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  function defaultStem(project, doc) {
    const boards = project.documents.filter(d => d.kind === "pcb").length;
    return [slug(project.name) || "Board", boards > 1 ? slug(doc.name) : ""].filter(Boolean).join("-");
  }
  const copper = l => WaffleLayers.index(l) >= 0;
  const sameXY = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  const arcRadiusErr = (p, q, c) => Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - Math.hypot(q[0] - c[0], q[1] - c[1]));
  const numPoint = p => p != null && Number.isFinite(+p[0]) && Number.isFinite(+p[1]);
  // Whether an arc from p to q around c, all on the output grid, can be written as an arc: no
  // zero radius, and coincident ends only for at least a half turn (which is then split).
  const arcFits = (p, q, c, sweep, maxRadiusError = Infinity) => numPoint(c) && !sameXY(p, c) && !sameXY(q, c) &&
    (!sameXY(p, q) || Math.abs(sweep) >= 180) && (maxRadiusError === Infinity || sameXY(p, q) || arcRadiusErr(p, q, c) <= maxRadiusError);
  // Adjust an integer-grid center by at most 1 tick to satisfy maxRadiusError when possible; null if no arc fits.
  function resolveArcCenter(p, q, c, sweep, maxRadiusError = Infinity, maxOffset = Infinity) {
    if (!numPoint(c)) return null;
    const inRange = pt => Math.abs(pt[0] - p[0]) < maxOffset && Math.abs(pt[1] - p[1]) < maxOffset;
    if (inRange(c) && arcFits(p, q, c, sweep, maxRadiusError)) return c;
    if (!(maxRadiusError < Infinity) || sameXY(p, q) || !Number.isInteger(c[0]) || !Number.isInteger(c[1])) return null;
    if (Math.hypot(p[0] - c[0], p[1] - c[1]) < 4) return null;
    const side0 = Math.sign((p[0] - c[0]) * (q[1] - c[1]) - (p[1] - c[1]) * (q[0] - c[0]));
    let best = null, bestErr = maxRadiusError;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if (!dx && !dy) continue;
      const cand = [c[0] + dx, c[1] + dy];
      if (!inRange(cand) || sameXY(p, cand) || sameXY(q, cand)) continue;
      if (side0 && Math.abs(sweep) < 180 && Math.sign((p[0] - cand[0]) * (q[1] - cand[1]) - (p[1] - cand[1]) * (q[0] - cand[0])) !== side0) continue;
      const err = arcRadiusErr(p, q, cand);
      if (err <= bestErr) { bestErr = err; best = cand; }
    }
    return best;
  }
  // One contour (Board Shape segments) on an output grid `map`, for the Gerber, ODB++ and IPC-2581
  // writers: {first, ops: [{kind: "line", q} | {kind: "arc", p, q, c, ccw}]}. An arc starts at the
  // previous plotted point, so a source gap before it stays inside the arc, or with `heads` (the
  // Gerber writer) at its own plotted head, joined by a line across the gap. A partial turn whose
  // ends coincide is split at its middle; an arc that does not fit becomes a line or chords; `close`
  // adds a line back to the first point.
  function contourPlan(segments, map, {close = false, heads = false, maxRadiusError = Infinity, maxOffset = Infinity, centerMap = null, flattenTol = .0005, snapHead = 0, snapClose = 0} = {}) {
    if (!segments.length) return null;
    const S = WaffleBoardShape, first = map(S.head(segments[0])), ops = [];
    let prev = first;
    const line = q => { if (!sameXY(prev, q)) { ops.push({kind: "line", q}); prev = q; } };
    const arc = (g, q, c) => { ops.push({kind: "arc", p: prev, q, c, ccw: g.ccw}); prev = q; };
    const flattenArc = (g, p, q, sweep) => {
      line(p);
      const C = globalThis.WaffleGeometryCurves;
      if (C && g.r > 0 && Number.isFinite(g.r) && (!sameXY(p, q) || Math.abs(sweep) >= 180)) {
        const pts = C.project([C.arcEdge(g, sweep)], flattenTol, {minSegments: 2, maxSegments: 3600});
        for (let k = 1; k + 1 < pts.length; k++) line(map(pts[k]));
      }
      line(q);
    };
    const lastIdx = segments.length - 1;
    for (let idx = 0; idx < segments.length; idx++) {
      const g = segments[idx];
      let q = map(S.tail(g));
      if (close && idx === lastIdx && snapClose > 0 && !sameXY(q, first) && Math.hypot(q[0] - first[0], q[1] - first[1]) <= snapClose) q = first;
      if (g.kind === "arc") {
        const rawHead = heads ? map(S.head(g)) : prev;
        const snapped = heads && snapHead > 0 && !sameXY(prev, rawHead) && Math.hypot(prev[0] - rawHead[0], prev[1] - rawHead[1]) <= snapHead;
        const p = snapped ? prev : rawHead, c = centerMap ? centerMap(g.c) : map(g.c), sweep = A.arcSweep(g);
        const tryArc = startPt => {
          if (!sameXY(startPt, q) || Math.abs(sweep) >= 360) {
            const fitC = resolveArcCenter(startPt, q, c, sweep, maxRadiusError, maxOffset);
            if (fitC) { line(startPt); arc(g, q, fitC); return true; }
            return false;
          }
          if (Math.abs(sweep) >= 180) {
            const mid = map(A.arcPoint(g, g.start + sweep / 2));
            if (sameXY(mid, startPt)) return false;
            const c1 = resolveArcCenter(startPt, mid, c, sweep / 2, maxRadiusError, maxOffset);
            const c2 = c1 && resolveArcCenter(mid, q, c, sweep / 2, maxRadiusError, maxOffset);
            if (c1 && c2) { line(startPt); arc(g, mid, c1); arc(g, q, c2); return true; }
          }
          return false;
        };
        if (tryArc(p) || (snapped && tryArc(rawHead))) continue;
        if (c == null || maxRadiusError < Infinity || maxOffset < Infinity) { flattenArc(g, p, q, sweep); continue; }
      }
      line(q);
    }
    if (close) line(first);
    return {first, ops};
  }
  // Verify a planned integer-grid Gerber region contour is closed, non-degenerate, and simple per §4.10.3.
  function planIsSimpleRegion(plan) {
    if (!plan || !plan.ops.length) return false;
    const C = globalThis.WaffleGeometryCurves;
    let pos = plan.first;
    const pts = [pos];
    for (const op of plan.ops) {
      if (op.kind === "arc" && C) {
        const c = op.c, r = Math.hypot(pos[0] - c[0], pos[1] - c[1]);
        const a0 = Math.atan2(pos[1] - c[1], pos[0] - c[0]) * 180 / Math.PI;
        let sw = Math.atan2(op.q[1] - c[1], op.q[0] - c[0]) * 180 / Math.PI - a0;
        if (op.ccw) { while (sw <= 0) sw += 360; } else { while (sw >= 0) sw -= 360; }
        const sampled = C.project([{kind: "arc", center: [c[0], -c[1]], radius: r, start: a0, sweep: sw}], Math.max(1, r * 1e-4), {minSegments: 2, maxStep: 2, maxSegments: 720});
        for (let s = 1; s + 1 < sampled.length; s++) {
          const q = [Math.round(sampled[s][0]), Math.round(-sampled[s][1])], z = pts[pts.length - 1];
          if (q[0] !== z[0] || q[1] !== z[1]) pts.push(q);
        }
      }
      const z = pts[pts.length - 1];
      if (op.q[0] !== z[0] || op.q[1] !== z[1]) pts.push(op.q);
      pos = op.q;
    }
    if (pos[0] !== plan.first[0] || pos[1] !== plan.first[1]) return false;
    if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
    if (pts.length < 3) return false;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], c = pts[(i + 2) % pts.length];
      if (a[0] === c[0] && a[1] === c[1]) return false;
    }
    return !simpleLoops(pts);
  }
  function isoDate(date) {
    const pad = n => String(n).padStart(2, "0"), off = -date.getTimezoneOffset();
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" +
      pad(date.getMinutes()) + ":" + pad(date.getSeconds()) + (off >= 0 ? "+" : "-") + pad(Math.floor(Math.abs(off) / 60)) + ":" + pad(Math.abs(off) % 60);
  }

  // ---------------------------------------------------------------------------
  const {padShape, padGeom, expandPad} = M;
  // Polygon writers retain their established angular sampling and starting
  // edge. The exact land and the tessellator are shared with the physical view.
  function padOutline(g) {
    const area=WaffleLandContours.aperture(g);
    if(!area.length)return [];
    let {outer}=area[0];
    if(outer.every(edge=>edge.kind==="line"))return outer.map(edge=>edge.a);
    const full=g.shape==="circle"||g.shape==="ellipse", stadium=g.shape==="obround";
    const samples=g.shape==="circle"?48:g.shape==="ellipse"?64:stadium?8:6;
    if(full)outer=[{...outer[0],start:0}];
    else if(stadium&&g.h>g.w){
      const start=outer.findIndex(edge=>edge.kind==="arc"&&edge.start===0);
      outer=[...outer.slice(start),...outer.slice(0,start)];
    }
    const radius=g.shape==="ellipse"?Math.hypot(g.w,g.h)/2:g.r;
    const step=(full?2*Math.PI:Math.PI/2)/samples;
    // Supply the corresponding sagitta to the common error-bounded sampler.
    const tolerance=2*radius*Math.sin(step/4)**2*(1+1e-12);
    const points=WaffleGeometryCurves.flatten(outer,tolerance).slice(0,-1);
    return points.filter((p,i)=>!sameXY(p,points[(i+points.length-1)%points.length]));
  }
  const placeOutline = (g, at) => padOutline(g).map(p => A.world(p, {x: at[0], y: at[1], angle: g.angle}));

  // A land can be omitted only when no other plotted copper could contact its
  // entire disk. The margin covers rounding at the coarsest supported film grid.
  const LAND_MARGIN = .005;
  const finitePoint = p => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]);
  const inflate = (box, r) => [box[0]-r,box[1]-r,box[2]+r,box[3]+r];
  const diskBounds = ([x,y],r) => [x-r,y-r,x+r,y+r];
  function ringBox(ring) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < ring.length; i += 2) {
      box[0] = Math.min(box[0], ring[i]); box[1] = Math.min(box[1], ring[i + 1]);
      box[2] = Math.max(box[2], ring[i]); box[3] = Math.max(box[3], ring[i + 1]);
    }
    return box;
  }
  function copperObstacles(f) {
    if (f.t === "flash") {
      const p = f.pad;
      const r = p.shape === "circle" ? p.w / 2 : L.radius(p);
      if (!finitePoint(f.at) || !Number.isFinite(r) || r <= 0) return null;
      return [{box:diskBounds(f.at,r), touches:([x,y],d) => Math.hypot(f.at[0]-x,f.at[1]-y) <= r+d}];
    }
    if (f.t === "circle" || f.t === "stroke") {
      const half = f.width/2, arc = f.arc, c = f.c || arc?.c, r = f.r || arc?.r;
      const points = f.points || [], curves = f.t === "circle" || !!arc;
      if (!(half > 0) || !Number.isFinite(half) || !points.every(finitePoint) ||
          (curves && (!finitePoint(c) || !(r > 0) || !Number.isFinite(r)))) return null;
      // The complete ring and the polyline fallback bound both writers' arc plots.
      const segments = curves ? [{box:diskBounds(c,r+half), touches:(at,d) =>
        Math.abs(Math.hypot(c[0]-at[0],c[1]-at[1])-r) <= half+d}] : [];
      for (const [i,p] of points.entries()) {
        const q = points[i-1] || p;
        segments.push({box:inflate(A.bounds([p,q]),half), touches:(at,d) => A.nearSegment(at,p,q) <= half+d});
      }
      return segments.length ? segments : null;
    }
    if (f.t === "region" || f.t === "pour") {
      // Preserve lands on a layer when the outline depends on writer-specific
      // arc reconstruction. A chord-only contact check could miss real copper.
      if (f.contour || f.arcs?.length) return null;
      const rings = f.t === "pour" ? f.rings : [f.points,...(f.holes || [])].map(p => p.flat());
      if (!rings?.length || rings.some(r => r.length < 6 || r.length%2 || !r.every(Number.isFinite))) return null;
      const box = ringBox(rings[0]), [x0,y0,x1,y1] = box, grid = globalThis.WaffleDRCPours?.edgeGrid;
      if (!grid) return null;
      let edges;
      return [{box, touches:(at,d) => {
        // Scale the index for very large coordinates rather than allocating a
        // submillimetre grid over an arbitrarily long boundary segment.
        const index = edges ||= grid(rings,Math.max(1,(x1-x0)/256,(y1-y0)/256));
        if (index.inside(...at)) return true;
        let contact = false;
        index.query(diskBounds(at,d),(j,i) => {
          const ring = rings[j], n = (2*i+2)%ring.length;
          if (A.nearSegment(at,[ring[2*i],ring[2*i+1]],[ring[n],ring[n+1]]) <= d) contact = true;
        });
        return contact;
      }}];
    }
    return null;
  }
  // Copper narrower than this (mm) between two contours is their rounding, not copper a hole erases.
  const ERASED_WIDTH = .001;
  // Pours are written dark with their holes cleared, largest first, so an island inside another region's
  // hole is written after that hole. A region with a hole over a larger region's copper (overlapping pours
  // of a net with different reliefs or clearances) is written before it instead, or the hole would erase
  // that copper. Regions that each have a hole over the next one's copper, in a ring, have no such order:
  // where the fewest holes are in the way, their ring numbers go in the region's `cut`, and the writers leave
  // those holes out of its outline.
  function pourOrder(pours) {
    const boxes = new Map(pours.map(f => [f, ringBox(f.rings[0] || [])])), near = WaffleSpatial.create(pours, f => boxes.get(f));
    const rest = new Set(pours), out = [], shapes = new Map(), known = new Map();
    const shape = f => {
      if (!shapes.has(f)) {
        const rings = (f.arcs ? WafflePCBPours.contourSegments(f, f.rings).map(ring => WaffleBoardShape.flattenContour(ring, ERASED_WIDTH / 2).flat()) : f.rings)
          .map((ring, number) => ({ring, number, box: ringBox(ring)}));
        shapes.set(f, {rings, index: WaffleSpatial.create(rings, r => r.box), bands: WafflePCBPours.edgeBands(rings.map(r => r.ring), null, rings[0].box)});
      }
      return shapes.get(f);
    };
    // The holes of `a` that would erase copper of `b` when cleared.
    const erasing = (a, b) => {
      if (a === b || a.rings.length < 2) return [];
      let row = known.get(a);
      if (!row) known.set(a, row = new Map());
      if (!row.has(b)) row.set(b, holesOver(shape(a), shape(b)));
      return a.cut ? row.get(b).filter(number => !a.cut.has(number)) : row.get(b);
    };
    const path = [], inPath = new Map();
    while (rest.size) {
      if (!path.length) {
        const [first] = rest;
        inPath.set(first, 0);
        path.push(first);
      }
      let next = near.query(boxes.get(path.at(-1))).find(f => erasing(f, path.at(-1)).length);
      while (next && !inPath.has(next)) {
        inPath.set(next, path.length);
        path.push(next);
        next = near.query(boxes.get(next)).find(f => erasing(f, next).length);
      }
      if (next) {
        const ring = path.slice(inPath.get(next));
        const {f, holes} = ring.map((b, i) => { const f = ring[(i + 1) % ring.length]; return {f, holes: erasing(f, b)}; })
          .reduce((a, b) => b.holes.length < a.holes.length ? b : a);
        f.cut = new Set([...(f.cut || []), ...holes]);
        path.length = 0;
        inPath.clear();
      } else {
        const last = path.pop();
        inPath.delete(last);
        out.push(last);
        rest.delete(last);
        near.remove(last);
      }
    }
    return out;
  }
  // Whether an edge in `bands` (WafflePCBPours.edgeBands) meets a box.
  function edgeInBox({band, edges, lists}, [x0, y0, x1, y1]) {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, hx = x1 - cx, hy = y1 - cy;
    for (let k = band(y0); k <= band(y1); k++) for (const e of lists.get(k) || []) {
      const x = edges[e], y = edges[e + 1], X = edges[e + 2], Y = edges[e + 3];
      if (Math.min(x, X) <= x1 && Math.max(x, X) >= x0 && Math.min(y, Y) <= y1 && Math.max(y, Y) >= y0 &&
          Math.abs((X - x) * (cy - y) - (Y - y) * (cx - x)) <= Math.abs(X - x) * hy + Math.abs(Y - y) * hx) return true;
    }
    return false;
  }
  // The ring numbers of the holes of region `a` that lie over copper of region `b`. A hole with no edge of
  // `b` in its box is decided by one of its points, the others together by one overlay.
  function holesOver(a, b) {
    const outline = b.rings[0], over = new Set(), crossed = new Set(), cut = new Set();
    for (const hole of a.rings.slice(1)) {
      if (edgeInBox(b.bands, hole.box)) { crossed.add(hole); for (const r of b.index.query(hole.box)) if (r !== outline) cut.add(r); }
      else if (b.bands.inside(hole.ring[0], hole.ring[1])) over.add(hole.number);
    }
    if (!crossed.size) return [...over];
    const boolean = overlay();
    if (!boolean) throw Error("Overlapping copper pours cannot be ordered because the pour engine is not loaded. No outputs were made.");
    // Copper counts where it is wide enough to hold the corners of a square of that width, however long the rest
    // is. An area above the width times the perimeter proves such a place without the second overlay.
    const corners = [[0, 0], [ERASED_WIDTH, 0], [0, ERASED_WIDTH], [ERASED_WIDTH, ERASED_WIDTH]];
    for (const island of boolean([[...crossed].map(r => r.ring), [outline.ring], [...cut].map(r => r.ring)], w => w[0] !== 0 && w[1] !== 0 && w[2] === 0)) {
      const rings = [island.outline, ...island.holes];
      const areas = rings.map(ring => Math.abs(WaffleBoardShape.polyArea(ring))), area = 2 * areas[0] - areas.reduce((sum, a) => sum + a);
      const perimeter = rings.reduce((sum, ring) => ring.reduce((s, p, i) => s + Math.hypot(p[0] - ring.at(i - 1)[0], p[1] - ring.at(i - 1)[1]), sum), 0);
      for (const {outline} of area > ERASED_WIDTH * perimeter ? [island] :
        boolean(corners.map(([dx, dy]) => rings.map(ring => ring.map(([x, y]) => [x + dx, y + dy]))), w => w.every(n => n !== 0))) {
        // Every hole whose box meets the copper's counts: one too many is only left out of the outline.
        const [x, y, X, Y] = ringBox(outline.flat());
        for (const hole of a.index.query([x - ERASED_WIDTH, y - ERASED_WIDTH, X, Y])) if (crossed.has(hole)) over.add(hole.number);
      }
    }
    return [...over];
  }
  function omitIsolatedLands(layers, stack, candidates, note) {
    const spatial = globalThis.WaffleSpatial;
    if (!spatial) {
      if (candidates.size) note("Inner-layer lands were retained because copper contact analysis is unavailable.");
      return;
    }
    let removed = 0;
    const unchecked = [];
    for (const layer of stack.slice(1,-1)) {
      const features = layers.get(layer);
      if (!features.some(f => candidates.has(f))) continue;
      const copper = features.map(copperObstacles);
      if (copper.some(f => !f || f.some(g => !g.box.every(Number.isFinite)))) { unchecked.push(layer); continue; }
      const index = spatial.create(copper.flat(),f => f.box);
      layers.set(layer,features.filter((f,i) => {
        if (!candidates.has(f)) return true;
        const r = f.pad.shape === "circle" ? f.pad.w / 2 : L.radius(f.pad), d = r + LAND_MARGIN;
        if (!Number.isFinite(r) || index.query(diskBounds(f.at,d)).some(g => g !== copper[i][0] && g.touches(f.at,d))) return true;
        removed++;
        return false;
      }));
    }
    if (removed) note("Omitted " + removed + " isolated inner-layer pad and via lands from the copper films.");
    if (unchecked.length) note("Inner-layer lands were retained on " + unchecked.map(WaffleLayers.name).join(", ") + " because copper contact could not be verified.");
  }

  // ---------------------------------------------------------------------------
  // Flex boards (rigid-flex.js fabLayers).
  // The number of the region drawing (rigid-flex.js drawingNumber) beside the board's own plots. Footprint-only artwork on
  // Mechanical 15 is plotted on request and gives way (gerberLayers).
  const regionDrawingNumber = (layers, optIn) => WaffleRigidFlex.drawingNumber(n => layers.has("Mechanical " + n) && !(n === 15 && optIn.has("Mechanical 15")));
  // Labels (rigid-flex.js drawingLabels) and the notes as a block under `box`, as strokes marked
  // {text: true}. Notes wrap to the width of the box, and to at least 50 characters. A stroke font
  // character is as wide as it is high.
  function drawingText(labels, notes, box, note) {
    const out = [];
    let missing = 0;
    const put = (text, at, angle, size, align) => {
      const drawn = strokeText(text, at, angle, size, align);
      missing += drawn.unsupported;
      for (const points of drawn.strokes) out.push({t: "stroke", points, width: size * .12, fn: null, text: true});
    };
    for (const {text, at: [x, y], angle, size} of labels) {
      // The stroke font is placed on its baseline, half a character under the middle of the letters.
      const turn = angle * Math.PI / 180;
      put(text, [x - Math.sin(turn) * size / 2, y + Math.cos(turn) * size / 2], angle, size, "center");
    }
    const size = .8, columns = Math.max(50, Math.floor((box[2] - box[0]) / size));
    let y = box[3] + 4;
    for (const line of notes) {
      let row = line.startsWith(" ") ? "   " : "";
      const flush = () => { put(row, [box[0], y], 0, size, "left"); y += 1.5; };
      for (const word of line.trim().split(" ")) {
        const next = row + (row.trim() ? " " : "") + word;
        if (row.trim() && Array.from(next).length > columns) { flush(); row = "   " + word; } else row = next;
      }
      flush();
    }
    if (missing) note("Characters missing from the stroke font were plotted as \"?\".", missing);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Board analysis. Produces plot features per layer, drill hits and
  // component placement data. Independent of output units and expansions.
  const PLOT_ORDER = ["Top", "Bottom", "Silk", "Bottom silk", "Top mask", "Bottom mask", "Top paste", "Bottom paste"];
  function pourStatus(doc, defs, project) {
    const pours = WaffleCopper.regions(doc);
    // The pour engine checks its own regions per polygon. Imported artwork does not go stale; an import not adopted yet has the board signature.
    if (globalThis.WafflePolygonPour?.inspectCopper) return WafflePolygonPour.inspectCopper(doc, defs, {project}).state;
    if (!pours.length) return "none";
    if (!globalThis.WafflePCBPours || pours.some(r => r.polygon != null)) return "unknown";
    return WaffleCopper.isArtwork(doc) || WafflePCBPours.matchesSignature(doc, defs, project) ? "current" : "stale";
  }
  // The copper pours the outputs plot (polygon-pour.js outputCopper): the stored copper when it is
  // the exact fill for the board, else the exact fill made for these outputs (the document is not
  // changed). Never stale copper and never none in its place. Regions imported without an editable
  // pour (noneditable artwork) are plotted as stored and reported. defer: report the pours that need
  // the fill ("pending", no regions) instead of solving here (the dialog settles them in the editor).
  function copperFor(doc, defs, project, defer, onProgress) {
    const P = globalThis.WafflePolygonPour, stored = WaffleCopper.regions(doc);
    // A flattened panel holds the copper of its boards (panel.js flatten): it is never filled as one board.
    if (doc.panelCopper?.error) throw Error(doc.panelCopper.error);
    if (doc.panelCopper) return {...doc.panelCopper, regions: stored};
    // "stored": the poured copper the design holds, as the editor draws it (the 3D view). Never fills.
    if (defer === "stored") return {state: stored.length ? "current" : "none", regions: stored, filled: [], pending: [], imported: null};
    if (P?.outputCopper) return P.outputCopper(doc, defs, {project, solve: !defer, onProgress});
    const imported = n => n ? {count: n, fresh: !!globalThis.WafflePCBPours?.matchesSignature?.(doc, defs, project)} : null;
    const engine = stored.some(r => r.polygon != null) || (doc.items || []).some(i => i.kind === "polygon" && !i.shelved && !i.cutout);
    if (!stored.length && !engine) return {state: "none", regions: [], filled: [], pending: [], imported: null};
    if (!globalThis.WafflePCBPours || engine)
      throw Error("The copper pours cannot be checked or filled because the pour engine is not loaded. No outputs were made.");
    return {state: stored.length ? "current" : "none", regions: stored, filled: [], pending: [], imported: imported(stored.filter(r => r.polygon == null).length)};
  }
  const pourName = (doc, id) => { const p = (doc.items || []).find(i => i.id === id); return p?.name || ((p?.net || "No net") + " on " + (p?.layer || "?")); };
  // Which copper data the outputs use, for the readme and the dialog.
  function copperText(model) {
    const c = model.copper, n = model.pourRegions, out = [];
    if (!c) return [];
    if (c.state === "none") return ["Copper pours: none."];
    if (c.state === "pending") return ["Copper pours: waiting for the exact fill of " + c.pending.length + " pour" + (c.pending.length === 1 ? "" : "s") + "."];
    const engine = n - (c.imported?.count || 0);
    if (c.state === "filled") out.push("Copper pours: exact fill made for these outputs (" + engine + " region" + (engine === 1 ? "" : "s") + "); " + c.filled.length + " pour" + (c.filled.length === 1 ? " was" : "s were") + " out of date or not yet poured in the design file.");
    else if (engine > 0) out.push("Copper pours: the exact fill stored in the design (" + engine + " region" + (engine === 1 ? "" : "s") + "), current with the board.");
    if (c.imported) out.push("Imported copper: " + c.imported.count + " region" + (c.imported.count === 1 ? "" : "s") + " without an editable pour, plotted as stored in the imported design" +
      (c.imported.fresh ? " (the board is unchanged since import)." : " (the board has changed since import)."));
    return out;
  }
  // Physical copper stack, top to bottom: the layers of the stack the board is made with
  // (rigid-flex.js builtStack), with copper on them or not; without a stored stack Top, Inner 1
  // to the deepest inner layer used, and Bottom (WaffleStackup.derive).
  function copperStack(doc, defs, used) {
    const S = globalThis.WaffleStackup;
    if (S?.copperLayers) {
      try {
        const saved = S.stored(doc), resolved = saved ? globalThis.WaffleRigidFlex?.builtStack(doc, defs, saved) ?? saved : S.derive(doc, defs);
        const keys = resolved.layers.filter(S.isCopper).map(l => l.key);
        if (keys.length && keys.every(copper)) return {keys, stored: !!saved, resolved};
      } catch { /* fall through to the derived stack */ }
    }
    const deepest = Math.max(0, ...[...used].map(l => /^Inner (\d+)$/.exec(l)).filter(Boolean).map(m => +m[1]));
    return {keys: ["Top", ...Array.from({length: deepest}, (_, i) => "Inner " + (i + 1)), "Bottom"], stored: false};
  }
  function drillPairsFor(doc, defs, stack) {
    const pairs = new Map();
    try {
      for (const pair of globalThis.WaffleStackup?.drillPairs?.(doc, defs, stack) || [])
        pairs.set(pair.from + "|" + pair.to, pair);
    } catch { pairs.clear(); }
    return pairs;
  }
  // Standalone fabrication uses the same linked population as the BOM.
  // Parts the BOM excludes as "Not in BOM" are marked notInBOM: like Altium,
  // only Standard components are placed. The BOM counts a designator once.
  function dnpParts(project, doc, parts, defs, collect = globalThis.WaffleBOM?.collect) {
    const out = new Set();
    if (collect) {
      try {
        const c = collect(project, {source: "pcb", board: doc.id}), ids = new Set(), {upper} = A.partParameters;
        const designator = (ref, id) => ref && !String(ref).includes("?") ? "ref:" + upper(ref) : "id:" + id;
        for (const e of c.dnp || []) for (const x of e.instances || [e]) ids.add(x.id ?? x.item?.id);
        const notInBOM = new Set((c.excluded || []).filter(e => e.reason === "Not in BOM").map(e => designator(e.ref, e.id)));
        for (const p of parts) {
          if (ids.has(p.item.id)) out.add(p.item);
          if (notInBOM.has(designator(p.item.ref, p.item.id))) p.notInBOM = true;
        }
        return out;
      } catch { out.clear(); }
    }
    const dnp = A.partParameters.notFittedParts(project, defs);
    for (const {item} of parts) if (dnp(item)) out.add(item);
    return out;
  }
  // Altium special strings on board text (".ProjectTitle", "Revision .ProjectRev"): a ".Name"
  // token resolves from the project's parameters (the PrjPcb's [ParameterN], project.parameters),
  // ignoring case, as Altium plots it. Names without a parameter are plotted as written.
  const specialText=A.projectText;
  function boardFor(project, requested, options) {
    const source = A.variants.forOutput(project, options?.variant);
    const doc = typeof requested === "string" ? A.findDocument(source, requested, "pcb") :
      source === project ? requested : source.documents.find(d => d.id === requested?.id);
    if (doc?.kind !== "pcb") throw Error("Choose a PCB layout to generate fabrication outputs.");
    return {project:source, doc};
  }
  const plotArc = (edge, end = edge.start + edge.sweep) =>
    ({kind:"arc", c:edge.center, r:edge.radius, start:edge.start, end, ccw:edge.sweep > 0});
  function trackPlot({ink: {centerline, width}, key, net}, item, precise) {
    const first = centerline[0], copperTrack = key.role === "track";
    const attrs = copperTrack ? {fn: "Conductor", net: net || ""} : {fn: undefined};
    if (first.kind === "arc") {
      // Gerber and ODB can fall back to the authored samples if the arc collapses at their output precision.
      return {t: "stroke", points: item.points, arc: plotArc(first), width, ...attrs};
    }
    const points = [], source = copperTrack && precise?.points;
    let previous;
    for (let index = 0; index <= centerline.length; index++) {
      let point = index ? centerline[index - 1].b : first.a;
      // Provenance restores an exact source ordinate only while the native point still matches its proof.
      if (source?.[index] && sameXY(point, item.points[index])) point = source[index];
      if (!previous || !sameXY(point, previous)) points.push(point);
      previous = point;
    }
    return {t: "stroke", points, width, ...attrs};
  }
  // The writers need cutouts that lie inside the outline and apart. Where one crosses the outline, or some meet, overlap
  // or lie inside another, the ink is what none of them covers.
  const inkAreas = ({outer, holes}) => holes.length ? WaffleGeometryMaterial.profile(outer, holes) : [{outer, holes}];
  const corners = loop => Array.isArray(loop[0]) ? loop : loop.map(edge => edge.a);
  function regionPlot({outer, holes}, placement, signed = false) {
    const S = globalThis.WaffleBoardShape, C = globalThis.WaffleGeometryCurves;
    const path = loop => loop.map(edge => {
      const placed = C.placeEdge(edge, placement);
      return placed.kind === "arc" ? plotArc(placed, signed ? undefined : C.arcEndAngle(placed)) : placed;
    });
    const contour = path(outer), holeContours = holes.map(path);
    const exact = signed || [contour, ...holeContours].some(loop => loop.some(edge => edge.kind === "arc"));
    return {t:"region", points:S.flattenContour(contour), holes:holeContours.map(loop => S.flattenContour(loop)),
      ...(exact ? {contour, holeContours} : {})};
  }
  function* outlineStrokes({centerline, width}, placement, preservePhase = false) {
    // Round pens join adjacent native line and arc operations on the contour.
    const C = WaffleGeometryCurves;
    for (const edge of centerline) {
      const placed = C.placeEdge(edge, placement);
      if (placed.kind === "arc") {
        const arc = plotArc(placed, preservePhase ? C.arcEndAngle(placed) : undefined);
        yield {t:"stroke", arc, points:[A.arcPoint(arc, arc.start), A.arcPoint(arc, arc.end)], width};
      } else yield {t:"stroke", points:[placed.a, placed.b], width};
    }
  }
  function* graphicPlot(feature, item) {
    const {ink, polarity} = feature;
    if (ink.kind === "stroke") {
      if (ink.centerline.length === 1 && ink.centerline[0].sweep === 360) {
        const {center: c, radius: r} = ink.centerline[0];
        yield {t:"circle", c, r, width:ink.width, polarity};
      } else if (ink.centerline.length > 1 && ink.centerline.some(edge => edge.kind === "arc")) {
        for (const stroke of outlineStrokes(ink)) yield {...stroke, polarity};
      } else yield {...trackPlot(feature, item), polarity};
    } else if (ink.kind === "region") {
      for (const island of ink.islands) yield {...regionPlot(island, null, true), polarity};
    }
  }
  const outputCopper = (project, doc, defs, options) =>
    copperFor(doc, defs, project, options?.pourFill === "stored" ? "stored" : options?.pourFill === "defer", options?.onProgress);
  // The copper the outputs of one board plot, for a panel that places it.
  function boardCopper(input, requested, options) {
    const {project, doc} = boardFor(input, requested, options);
    return outputCopper(project, doc, new Map(project.library.map(d => [d.id, d])), options);
  }
  function admitCopper(doc, defs, cu) {
    // Copper layers referenced by the design (checked against the stack below).
    const refs = new Map(), mark = o => { for (const l of [o?.layer, o?.fromLayer, o?.toLayer]) if (copper(l)) { refs.set(l, (refs.get(l) || 0) + 1); } };
    const seen = new Set();
    for (const i of doc.items) {
      mark(i);
      if (i.kind === "part") { const k = i.def + "|" + (i.footprintName || ""); if (!seen.has(k)) { seen.add(k); const fp = PCB.readDefinition(defs,i.def,doc,i)?.footprint; fp?.pads?.forEach(mark); fp?.shapes?.forEach(mark); } }
    }
    const pours = cu.state === "pending" ? "pending" : cu.regions.length ? "current" : "none";
    if (pours === "current") for (const r of cu.regions) mark(r);
    const physical = copperStack(doc, defs, refs.keys()), stack = physical.keys;
    const missing = [...refs.keys()].filter(l => !stack.includes(l));
    return {physical, stack, pours, missing, layerIssues:missing.map(l => ({kind:"layer", layer:l, count:refs.get(l), action:"omitted"}))};
  }
  function enforceLayers(layerIssues) {
    if (layerIssues.length) {
      throw Error("The layer stack does not allow " + layerIssues.map(i => i.kind === "layer" ? i.count + " object" + (i.count === 1 ? "" : "s") + " on " + WaffleLayers.name(i.layer)
        : i.count + " hole" + (i.count === 1 ? "" : "s") + " from " + WaffleLayers.name(i.from) + " to " + WaffleLayers.name(i.to)).join(", ") + ".");
    }
  }
  function stepArtwork(project, requested, options) {
    const policy = settle(options), {project:source, doc} = boardFor(project, requested, options);
    const defs = new Map(source.library.map(d => [d.id, d]));
    let copper;
    try { copper = outputCopper(source, doc, defs, options); }
    catch (error) {
      if (error.code) throw error;
      // A model is still of use without its pours: everything else is drawn, and what is missing is named. Imported
      // copper without an editable pour is not filled, so it cannot fail.
      const ids = globalThis.WafflePolygonPour.polygons(doc).map(p => p.id), why = error.message.replace(/, so no outputs were made| No outputs were made\./, "").replace(/\.?$/, ".");
      copper = {state: "failed", regions: WaffleCopper.regions(doc).filter(r => r.polygon == null), filled: ids,
        missing: "Copper pours are missing from this file: " + [...new Set(ids.map(id => pourName(doc, id)))].join(", ") + ". " + why + " The other copper is in it."};
    }
    if (options?.strictLayers) enforceLayers(admitCopper(doc, defs, copper).layerIssues);
    const filled = new Set(copper.filled);
    const board = filled.size ? {...doc, items:doc.items.filter(item => !filled.has(item.sourcePour))} : doc;
    const exact = source.documents.includes(board) ? source :
      {...source, documents:[...source.documents.filter(d => d.id !== board.id), board]};
    if (board !== doc && WaffleCopper.baseOf(doc, source).doc !== doc) WaffleCopper.shareCopper(board, doc, source, exact);
    return {view:globalThis.WaffleGeometryReceipts.outputSnapshot(exact, board, policy, copper.regions || []), copper};
  }
  function analyse(input, requested, options) {
    const {project, doc} = boardFor(input, requested, options), defs = new Map(project.library.map(d => [d.id, d]));
    const copperBase = WaffleCopper.baseOf(doc, project), hasCopperBase = copperBase.doc !== doc;
    const film = options?.provenance && globalThis.WaffleTranslatorPrecision?.forExport(project, options.provenance, "gerber");
    const retainedDrill = doc.sourceDrillDrawing && options?.provenance && globalThis.WaffleTranslatorProvenance?.drillDrawing(options.provenance,doc.id);
    // A note with a length in it is given as parts (Waffle.units): the files read it in mm, and warnings() in a reader's unit.
    const notes = Object.assign(new Map(), {said: {}});
    const note = (m, n = 1) => { const text = Waffle.units.sentence(m); if (text !== m) notes.said[text] = m; notes.set(text, (notes.get(text) || 0) + n); };
    const cu = outputCopper(project, doc, defs, options);
    const {physical, stack, pours, missing, layerIssues} = admitCopper(doc, defs, cu);
    const material = globalThis.WaffleGeometryMaterial, stackIndex = new Map(stack.map((l, i) => [l, i]));
    // A hole of a rigid-flex board has the copper of the region it lies in (WaffleLayers.holeLayers).
    const regions = WaffleLayers.regionsOf(doc), hereOf = (p, parent) => WaffleLayers.holeLayers(p, parent, doc, regions)?.filter(l => stackIndex.has(l)) ?? null;
    let boreCopper;
    let pairInfo;
    const getDrillPairs = () => pairInfo ??= drillPairsFor(doc, defs, physical.resolved);
    if (missing.length) note("Objects on copper layers missing from the layer stack (" + missing.sort((a, b) => WaffleLayers.index(a) - WaffleLayers.index(b)).join(", ") + ") were omitted. Check the layer stack.");
    const layers = new Map(stack.map(l => [l, []]));
    for (const l of PLOT_ORDER) if (!layers.has(l)) layers.set(l, []);
    const isMechanicalFilm = l => /^Mechanical \d+$/.test(l || "") && +l.slice(11) >= 2;
    for (const i of doc.items) if (isMechanicalFilm(i.layer) && !layers.has(i.layer)) layers.set(i.layer, []);
    const optInMechanical = new Set();
    const unplotted = layer => missing.includes(layer) || note("Objects on " + WaffleLayers.name(layer) + " are in no Gerber file and were not plotted." +
      (layer === "Mechanical" ? " Use Mechanical 2 or later, or an overlay." : ""));
    const append = (layer, f) => { const list = layers.get(layer); if (list) { list.push(f); return true; } return false; };
    const drills = [], parts = [], outline = [];
    // Optional attribution during translation. Normal analysis retains the original append path.
    const trace = options?.featureSource;
    let owner, member;
    const add = trace ? (layer, feature) => {
      const added = append(layer, feature);
      if (added) trace(feature, owner, member, layer);
      return added;
    } : append;
    const addDrill = trace ? hit => { drills.push(hit); trace(hit, owner, member, "drill"); } : hit => drills.push(hit);
    let placedDrillTable = false;
    if (doc.sourceDrillDrawing) layers.set("Drill drawing", []);

    function drawingTool(o,parent) {
      if (!doc.sourceDrillDrawing) return;
      const tool=retainedDrill ? retainedDrill.tool(o,parent) : o.sourceDrillTool;
      if (Number.isInteger(tool)) return {sourceDrillTool:tool,slotLength:o.slotLength ?? 0};
    }
    function span(o) {
      const keys = material.spanOf(o, stack);
      if (keys) return keys.map(k => stackIndex.get(k));
      note("Drilled objects with an unresolved layer span were treated as through holes.");
      return [0, stack.length - 1];
    }
    // `stated`: the first and last layer its region has of those the hole is drilled through (`span`), where that is not all
    // of them. The layers it was drawn on have no say: every hole of a drill file must give the same two.
    function drillOperations(pad, parent, span, meta) {
      if (options?.collectDrills === false || !(pad.drill > 0)) return;
      boreCopper ??= material.datum(doc, defs).copper;
      let laser;
      const here = hereOf({kind:"via",x:pad.x,y:pad.y,fromLayer:stack[span[0]],toLayer:stack[span[1]]}, parent);
      const stated = keys => keys?.length ? {stated: [stackIndex.get(keys[0]), stackIndex.get(keys.at(-1))]} : null;
      material.visitPad(pad, parent, stack, boreCopper, [], null, (_, bore, operation) => {
        const {at,endpoints,via} = operation, d = bore.cutter.diameter;
        if (bore.operation === "primary") {
          laser = operation.laser;
          addDrill({at,d,...(endpoints && {endpoints}),plated:bore.plated,span,...stated(here),via,...(via && {laser}),...meta,...drawingTool(pad,parent)});
          return;
        }
        const a = stackIndex.get(bore.from), b = stackIndex.get(bore.to), left = here?.filter(l => stackIndex.get(l) >= a && stackIndex.get(l) <= b);
        if (left?.length === 0) return; // (The region has none of the layers it takes away.)
        if (a != null && b != null) addDrill({at,d,plated:bore.plated,span:[a,b],...stated(left),via:true,
          backdrill:operation.side,stop:operation.stop,stub:operation.stub,
          ...(meta?.sourceId != null ? {sourceId: meta.sourceId} : {}),
          viaSpan: span});
        else note("Back-drills that reach layers without copper were omitted. Check the layer stack.");
        note("Back-drilled vias are listed in separate -BackDrill files with their stop layer and maximum stub.");
      }, () => {});
      return laser;
    }
    const spanLayers = s => stack.slice(s[0], s[1] + 1);
    // left: the layers of its lands that the board region of a hole has.
    function noteJoins(here, left, via) {
      if (here && left.length < (via ? 2 : 1)) note(via ? "Vias that join fewer than two copper layers of their board region were drilled. Check them with the design rule check."
        : "Pad holes in a board region without any of their copper layers were drilled without a land. Check them with the design rule check.");
    }
    // Footprint shapes (frame = part) and board graphics (frame = null).
    function authoredGraphic(layer, s, frame, fallbackWidth) {
      if (layer === "Drill drawing" && /^\.(?:legend|drilltable)$/i.test(String(s.text || "").trim())) { placedDrillTable = true; return; }
      if (s.keepout === true || s.cutout) return;  // keepouts and polygon cutouts never add film artwork
      // Expansion openings are independently positive operations on mask and paste.
      const C = WaffleGeometryCurves, placement = frame && C.artworkFrame(frame);
      for (const opening of PCB.traceOpenings(s,layer))
        graphic(opening.layer,opening,frame,fallbackWidth,placement,false);
      graphic(layer,s,frame,fallbackWidth,placement,frame && C.artworkPolarity(s) === "clear");
    }
    function graphic(layer, s, frame, fallbackWidth, placement, clear) {
      if (!layers.has(layer)) {
        // (A footprint's own drawings on a layer without a file are its assembly outline: only a name that is no layer is told.)
        if (!isMechanicalFilm(layer)) { if (!frame || !WaffleLayers.key(layer)) unplotted(layer); return; }
        layers.set(layer, []);
        // Artwork on a new footprint-only layer is available by explicit selection.
        optInMechanical.add(layer);
      }
      const cu = copper(layer), fn = cu ? (s.net ? "Conductor" : "NonConductor") : undefined, net = cu && s.net ? {net: s.net} : null;
      if (s.kind === "text" || s.kind === "label") {
        const ink = cu && hasCopperBase
          ? WafflePCBText.physicalInk(s, copperBase.doc, copperBase.project, {frame: frame ? WaffleCopper.basePart(copperBase.doc, frame.id) || frame : null, layer})
          : WafflePCBText.physicalInk(s, doc, project, {frame, layer});
        if (ink.unsupported) note("Characters missing from the stroke font were plotted as \"?\".", ink.unsupported);
        if (ink.fallback) note(ink.fallback);
        for (const st of ink.strokes) add(layer, {t:"stroke",points:st.points,width:st.width,fn});
        for (const polygon of ink.polygons) for (const {outer,holes} of inkAreas(polygon))
          add(layer, holes.length ? {t:"region",points:corners(outer),holes:holes.map(corners),fn} : {t:"region",points:corners(outer),fn});
        return;
      }
      const attributes = clear ? {polarity:"clear"} : {fn, ...net};
      const C = WaffleGeometryCurves;
      const place = placement ? placement.at : point => point;
      const width = s.width > 0 ? s.width : fallbackWidth;
      C.artworkInk(s, width, (ink, kind, analytic) => {
        if (kind === "disk") {
          const {center, radius} = ink.islands[0].outer[0], d = 2 * radius;
          add(layer, {t:"flash", at:place(center), pad:padGeom("circle",d,d,0), ...attributes});
        } else if (kind === "ring") {
          const {center, radius} = ink.centerline[0];
          add(layer, {t:"circle", c:place(center), r:radius, width:ink.width, ...attributes});
        } else if (kind === "arc") {
          const placed = C.placeEdge(ink.centerline[0], placement);
          const arc = plotArc(placed, C.arcEndAngle(placed));
          add(layer, {t:"stroke", points:s.points.map(place), arc, width:ink.width, ...attributes});
        } else if (kind === "region") {
          for (const area of ink.islands)
            add(layer, {...(analytic ? regionPlot(area, placement, !!clear) : {t:"region", points:area.outer.map(edge => edge.a)}), ...attributes});
        } else if (kind === "outline" && analytic) {
          for (const stroke of outlineStrokes(ink, placement, true)) add(layer, {...stroke, ...attributes});
        } else if (ink.kind === "stroke") {
          const edges = ink.centerline, first = edges[0];
          const points = edges.length === 1 && first.a === first.b ? [first.a] : [first.a, ...edges.map(edge => edge.b)];
          add(layer, {t:"stroke", points, width:ink.width, ...attributes});
        }
      }, shape => {
        let points = shape.points.map(place).filter((p, i, a) => !i || !sameXY(p, a[i - 1]));
        if (!points.length) return null;
        const loop = points.length > 2 && sameXY(points[0], points.at(-1));
        if (loop) points = points.slice(0, -1);
        if (shape.width === 0 && !shape.fill) note("Zero-width lines were plotted at the default width.");
        return {...shape, points, closed:shape.closed || loop};
      });
    }
    // Via stacks (viastack.js): per-layer lands, tenting and IPC-4761 mask
    // rules, microvia (laser) and back-drill spans. Plain vias are unchanged.
    // Per-pad mask and paste expansion from the design rules (as DRC and
    // designator placement read them); the dialog values are the fallback
    // or, with "override", replace the rules.
    let maskRules = null, pasteRule = null;
    try {
      ({mask:maskRules,paste:pasteRule}=M.rulesForView(doc,project));
    } catch { maskRules = pasteRule = null; note("Design rules could not be read. Mask and paste use the dialog expansions."); }
    const VS = globalThis.WaffleViaStack, bigLands = [];
    const optionalLands = options?.omitUnconnectedMidLayerPads === true && stack.length > 2 ? new Set() : null;
    const isPlainThrough = (p, sp) => sp[0] === 0 && sp[1] === stack.length-1 &&
      ((!p.fromLayer && !p.toLayer) || p.fromLayer === "Top" && p.toLayer === "Bottom" ||
        p.fromLayer === "Bottom" && p.toLayer === "Top") &&
      (!p.stackMode || p.stackMode === "simple") && !p.padStack && !p.backdrill && !p.microvia;
    function landOn(l,f,d,plain) {
      const r = f.pad.shape === "circle" ? f.pad.w / 2 : L.radius(f.pad);
      if (add(l,f) && plain && l !== "Top" && l !== "Bottom" && Number.isFinite(r) && r > d / 2 && finitePoint(f.at))
        optionalLands.add(f);
    }
    // Split-plane artwork includes direct connections and thermal lands. Other
    // drilled objects appear as antipads. A separate flash would fill each void.
    const planeLayers = WaffleCopper.planeLayers(doc);
    const pinNameOf = pinNamer(defs);
    let featureSeq = 0;
    function via(v, at, parent) {
      const D = v.diameter || v.w, d = v.drill || 0;
      if (!(D > 0)) { note("Vias without a diameter were omitted."); return; }
      const sp = span(v), here = hereOf(v, parent);
      const fid = ++featureSeq;
      const plain = optionalLands && d > 0 && isPlainThrough(v,sp) && (!v.ipc4761 || v.ipc4761 === "none");
      noteJoins(here, here?.filter(l => !WaffleLayers.backdrillOn(v, l)), true);
      for (const l of here ?? spanLayers(sp)) {
        const land = VS.padOn(v, l);
        if (land.diameter > 0 && !planeLayers.has(l)) {
          const shape = padShape(land.shape,land.diameter,land.diameter);
          landOn(l,{t:"flash",at,pad:padGeom(shape || "circle",land.diameter,land.diameter,0),fn:"ViaPad",net:v.net || "",use:"via",span:sp,sourceId:fid},d,plain && !!shape);
        }
        if (!planeLayers.has(l) && (land.diameter > D + 1e-6 || land.diameter > 0 && land.shape !== "round")) bigLands.push({v, parent, at, layer: l, land});
      }
      const maskSpan = sp.map(i => stack[i]);
      for (const {mask,land} of M.seedsIn(M.regionOf(regions,v,parent),v,parent,maskRules,maskSpan))
        add(mask.face + " mask", {t: "flash", at, pad:land, mask, ruleDefault:maskRules?.defaultExpansion, use:"via", span:sp, sourceId:fid});
      const ipc = v.ipc4761 && v.ipc4761 !== "none" ? VS.ipcCode(v) : undefined;
      if (!(d > 0)) note("Vias without a drill size have no drill hit.");
      const laser = drillOperations(v,parent,sp,{ipc,net:v.net || "",sourceId:fid});
      if (laser) note("Microvias are listed in separate laser-drill (-Microvia) files.");
      else if (sp[0] !== 0 || sp[1] !== stack.length - 1) note("Blind or buried vias are drilled from separate layer-pair files.");
      if (ipc && /^(III|IV|V|VI|VII)/.test(ipc)) note("Plugged or filled vias (IPC-4761) are tagged with their type in the drill files.");
    }
    function pad(p, parent, padIndex) {
      const at = PCB.padCenter(p,parent);
      if (p.kind === "via") { via(p, at, parent); return; }
      const w = p.w, h = p.h, d = p.drill || 0;
      if (!(w > 0 && h > 0) && !(d > 0)) { note("Pads without a size were omitted."); return; }
      if (w > 0 && h > 0 && !padShape(p.shape, w, h)) note("Pads with an unsupported shape were plotted as rectangles.");
      const nominal = L.geometry(p);
      const layer = WaffleLayers.padLayer(parent,p), net = PCB.padNet(p,parent);
      const npth = d > 0 && !PCB.padPlated(p,parent,layer);
      const sp = layer === "Multi" ? span(p) : null;
      const here = hereOf(p, parent), drawn = sp ? spanLayers(sp) : copper(layer) ? (stackIndex.has(layer) ? [layer] : []) : [], cu = drawn.filter(l => !here || here.includes(l));
      if (!npth && sp || drawn.some(l => WaffleLandContours.film(p,l,stack))) noteJoins(here, cu, false);
      if (!d && !cu.length && !layers.has(layer)) unplotted(layer);
      const plain = optionalLands && d > 0 && !npth && sp && isPlainThrough(p,sp);
      const fid = ++featureSeq;
      // An unnumbered pad (a mechanical or shield tab) has no pin: X2 .P needs one, so it gets only .C.
      const number = p.number != null ? String(p.number).trim() : "";
      const meta = {net: net || "", ref: parent?.ref, pin: number || undefined, use: "pad", sourceId: fid,
        ...(parent?.id != null ? {partId: parent.id} : {}), ...(padIndex != null ? {padIndex} : {}),
        ...(p.thermalVia ? {thermalVia: true} : {})};
      // Pin function for the X2 .P attribute: the schematic pin name when it says more than the number.
      const pinName = parent && meta.pin != null ? pinNameOf(parent, meta.pin) : "";
      if (pinName) meta.pinName = pinName;
      // A land no larger than its hole is drilled away. It is plotted only when the source tool
      // plots it (pad.plotLand: Altium imports), so the copper films match that tool's.
      for (const l of cu) {
        if (d > 0 && planeLayers.has(l)) continue;
        const land=WaffleLandContours.film(p,l,stack);
        if (land)
          landOn(l,{t:"flash",at:L.place(land,parent).at,pad:M.placedProfile(land,parent),fn:d>0?"ComponentPad":"SMDPad,CuDef",...meta},d,plain);
      }
      // Pads explicitly drawn on artwork films are flashes on that film.
      if (nominal && !d && ["Silk","Bottom silk","Top mask","Bottom mask","Top paste","Bottom paste"].includes(layer))
        add(layer,{t:"flash",at,pad:M.placedProfile(nominal,parent)});
      const padReg = M.regionOf(regions, p, parent);
      for (const {mask,land} of M.seedsIn(padReg,p,parent,maskRules)) {
        if (!land.min && !(d > 0)) continue;
        add(mask.face + " mask", {t: "flash", at:L.place(land,parent).at, pad:M.placedProfile(land,parent), mask, ruleDefault:maskRules?.defaultExpansion, ref: parent?.ref, pin: number || undefined, use: "pad", sourceId: fid});
      }
      for (const pasteFace of M.pasteFaces(padReg, layer))
        for(const paste of M.paste(p,parent,pasteFace,L.geometry(p,layer,stack),pasteRule))
          add(pasteFace + " paste",{t:"flash",...paste});
      if (d > 0) {
        if (d > Math.min(w, h) + 1e-6) note("Pads whose drill exceeds the pad size were drilled at the hole size.");
        drillOperations(p,parent,npth || !sp ? [0,stack.length - 1] : sp,meta);
      }
    }

    // Board outline.
    if (Array.isArray(doc.outline) && doc.outline.length >= 3) {
      let pts = doc.outline.filter((p, i, a) => !i || !sameXY(p, a[i - 1]));
      if (pts.length > 2 && sameXY(pts[0], pts.at(-1))) pts = pts.slice(0, -1);
      if (pts.length >= 3) outline.push(...pts);
      if (A.validOutline && !A.validOutline(pts)) note("The board outline is degenerate. Check the profile before fabrication.");
    }
    if (!outline.length) note("The board has no closed outline. Profile layers (GM1/GKO) are empty and the origin uses the design extents.");
    // Exact profile (arcs and cutouts) when the stored board shape matches the outline.
    const boardShape = outline.length && globalThis.WaffleBoardShape ? WaffleBoardShape.fresh(doc) : null;

    const replacedTracks = new Set(cu.filled);
    let geometry;
    const physicalFeatures = item => {
      if (!geometry) {
        const R = globalThis.WaffleResolvedGeometry || require("../../kernel/geometry/resolved-geometry.js");
        const revision = {projectId: project.id, rootId: doc.id, kind: "snapshot", generation: "fabrication"};
        const source = project.documents.includes(doc) ? project : {...project, documents: [...project.documents.filter(d => d.id !== doc.id), doc]};
        geometry = R.read({kind: "snapshot", project: source, root: doc, revision});
      }
      return globalThis.WaffleGeometryReceipts.itemArtwork(geometry, item, doc.id);
    };
    for (const i of doc.items) {
      if (trace) { owner = i; member = null; }
      if (i.sourcePour != null && replacedTracks.has(i.sourcePour)) continue;
      if (i.kind === "part") {
        const def = PCB.readDefinition(defs,i.def,doc,i), fp = def?.footprint;
        if (!fp) { note("Components without a footprint were omitted."); continue; }
        const side = i.layer === "Bottom" ? "Bottom" : "Top";
        for (const s of fp.shapes || []) { if (trace) member = s; authoredGraphic(WaffleLayers.shapeLayer(i, s), s, i, .15); }
        const fpPads = fp.pads || [];
        for (let pi = 0; pi < fpPads.length; pi++) { const p = fpPads[pi]; if (trace) member = p; pad(p, i, pi); }
        if (trace) member = null;
        const partSource = hasCopperBase ? WaffleCopper.basePart(copperBase.doc, i.id) : null;
        for(const {text} of PCB.partText(doc,i,def,film?.item(doc,i)||i))
          if (!copper(text.layer) || !partSource) authoredGraphic(text.layer,text,null,0);
        if (partSource) for(const {text} of PCB.partText(copperBase.doc,partSource,def,film?.item(copperBase.doc,partSource)||partSource))
          if (copper(text.layer)) authoredGraphic(text.layer,text,null,0);
        parts.push({item: i, def, fp, side});
      } else if (i.kind === "pad" || i.kind === "via") {
        if (i.kind === "via") via(i, [i.x, i.y]); else pad({...i, angle: i.angle || 0}, null);
      } else if (i.kind === "track") {
        if (!copper(i.layer)) { authoredGraphic(i.layer || "Top", {...i, kind: "path", fill: false}, null, .18); continue; }
        const {features, ambiguous} = physicalFeatures(i);
        if (!features.length) { note("Tracks with zero width were omitted."); continue; }
        const precise = !ambiguous && film?.item(doc, i);
        for (const feature of features) add(feature.key.layer, trackPlot(feature, i, precise));
      } else if (i.kind === "graphic") {
        if (i.keepout === true || i.cutout || /^keep-?out/i.test(i.layer || "")) continue;
        if (i.dimension) {
          if (i.dimension.export === false) continue;
          if (!layers.has(i.layer)) { note("Dimensions on " + WaffleLayers.name(i.layer) + " have no Gerber layer and were not plotted. Use Mechanical 2 or later, or an overlay."); continue; }
          if (globalThis.WafflePCBDraw) for (const g of WafflePCBDraw.dimensionPrimitives(i, {units: project.units})) authoredGraphic(g.layer, {...g, kind: "path"}, null, .18);
          continue;
        }
        if (WaffleGeometryCurves.artworkPolarity(i) === "clear") {
          for (const feature of physicalFeatures(i).features) for (const plotted of graphicPlot(feature, i)) add(feature.key.layer, plotted);
        } else authoredGraphic(i.layer || "Top", {...i, kind: "path"}, null, .18);
      } else if (i.kind === "label") {
        const plotted = film?.item(doc, i) || i;
        authoredGraphic(i.layer || "Silk", {...plotted, kind: "label", size: i.size || .75}, null, 0);
      }
    }
    const dnp = dnpParts(project, doc, parts, defs, options?.collectBOM);
    const refs = keep => parts.filter(keep).map(x => x.item.ref || "?").sort((a, b) => a.localeCompare(b, "en", {numeric: true})).join(", ") + ".";
    if (dnp.size) note("Do-not-populate components are left out of the pick and place file: " + refs(x => dnp.has(x.item)));
    if (parts.some(x => x.notInBOM)) note("Components not in the BOM are left out of the pick and place file: " + refs(x => x.notInBOM));
    if (pours === "current" && bigLands.length && globalThis.WafflePolygonPour?.protectStoredLands) {
      const safe = WafflePolygonPour.protectStoredLands(doc, cu.regions, bigLands, {project, defs});
      if (safe !== cu.regions) {
        cu.regions = safe;
        cu.adjusted = true;
        note("Stored artwork was cleared around overlapping via-stack lands. Check the affected pour before fabrication.");
      }
    }
    // Pours: the exact fill (copperFor), in the order each film can hold them all (pourOrder).
    let pourRegions = 0;
    if (pours === "current") {
      const ordered = cu.regions.filter(r => stackIndex.has(r.layer))
        .map(r => ({r, area: (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1])})).sort((a, b) => b.area - a.area);
      const films = new Map(), regions = new Map();
      for (const {r} of ordered) {
        let f;
        // arcs: polygon-pour.js true-arc runs [ring, first vertex, last vertex, cx, cy, ...].
        try { f = {t: "pour", rings: WafflePCBPours.contours(r), arcs: Array.isArray(r.arcs) && r.arcs.length ? r.arcs : null, fn: "Conductor", net: r.net || ""}; }
        catch { throw Error("A copper pour region could not be decoded, so no outputs were made. Repour all and try again."); }
        regions.set(f, r);
        if (!films.has(r.layer)) films.set(r.layer, []);
        films.get(r.layer).push(f);
      }
      for (const [layer, list] of films) for (const f of pourOrder(list)) {
        if (trace) { owner = regions.get(f); member = null; }
        add(layer, f); pourRegions++;
      }
    }

    if (optionalLands?.size && cu.state !== "pending") {
      if (doc.stackup?.substacks?.length) note("Inner-layer lands were retained because local layer spans can differ across a rigid-flex board.");
      else omitIsolatedLands(layers,stack,optionalLands,note);
    }
    if (trace) { owner = null; member = null; }
    if (cu.state === "pending") note("Copper pours are being filled. Outputs are made once the exact fill is ready.");
    if (cu.state === "filled") {
      const never = new Set(cu.unpoured || []), names = ids => ids.map(id => pourName(doc, id)).join(", "), old = cu.filled.filter(id => !never.has(id));
      if (old.length) note("Copper pours out of date in the design were filled again for these outputs: " + names(old) + ". The design file still holds the older copper; Repour all and save to update it.");
      if (never.size) note("Copper pours never poured in the design were filled for these outputs: " + names([...never]) + ". Repour all and save to store their copper in the design.");
    }
    if (cu.warning) note(cu.warning);
    if (cu.imported && !cu.imported.fresh) note(cu.imported.count + " imported copper region" + (cu.imported.count === 1 ? "" : "s") + " without an editable pour " + (cu.imported.count === 1 ? "is" : "are") +
      " plotted as stored in the imported design, but the board has changed since import. Check their clearances with DRC, or replace them with polygon pours.");
    // Plated spans that are not a drill pair of a stored layer stack (Altium's
    // Layer Stack Manager › Drill Pairs): written to their own file, but flagged.
    const S = globalThis.WaffleStackup;
    if (physical.stored && S?.drillPairs) {
      const off = new Map();
      for (const h of drills) {
        if (!h.plated || h.backdrill || (h.span[0] === 0 && h.span[1] === stack.length - 1)) continue;
        const k = stack[h.span[0]] + "|" + stack[h.span[1]];
        if (!getDrillPairs().get(k)?.defined) off.set(k, (off.get(k) || 0) + 1);
      }
      for (const [k, n] of off) {
        const [from, to] = k.split("|");
        layerIssues.push({kind: "drillPair", from, to, count: n, action: "flagged"});
        note("Holes from " + WaffleLayers.name(from) + " to " + WaffleLayers.name(to) + " are not on a drill pair of the layer stack (Layer stack manager › Via types). They have their own drill file; define the pair or change the vias.", n);
      }
    }
    if (options?.strictLayers) enforceLayers(layerIssues);
    const extents = outline.length ? A.bounds(outline) : A.docBounds(doc, defs);
    // Rigid-flex (rigid-flex.js): coverlay and stiffener layers and the region drawing.
    let flex = null;
    const unreadable = globalThis.WaffleStackup?.unreadable(doc);
    if (unreadable) note(unreadable + " These outputs use a stack derived from the board.");
    try { flex = globalThis.WaffleRigidFlex?.fabLayers?.(doc, defs, {project, drawing: regionDrawingNumber(layers, optInMechanical)}) || null; } catch (e) { note("Rigid-flex layers were omitted: " + e.message); }
    if (flex) {
      for (const L of flex.layers) layers.set(L.key, L.labels ? [...L.features, ...drawingText(L.labels, flex.notes, extents || [0, 0, 0, 0], note)] : L.features);
      for (const w of flex.warnings) note(w);
    }
    // HDI and via construction notes (viastack.js): [] for boards with through vias only.
    let hdi = [];
    try { hdi = globalThis.WaffleViaStack?.hdi?.notes?.(doc, defs) || []; } catch (e) { note("HDI construction notes were omitted: " + e.message); }
    // Poured copper against all other copper, keep-outs and the board edge (drc-pours.js), on the fill these outputs
    // plot: outputs never leave with a fill DRC has not seen. The pour engine trusts the polygon's own clearance, so
    // this is the only check of what the fab will etch.
    const model = prepareDrills({doc, defs, project, stack, stackStored: physical.stored, physicalStack:physical.resolved, getDrillPairs,
      expansionRules: !!maskRules, dnp, layers, optInMechanical, drills, placedDrillTable, ...(retainedDrill && {sourceDrillSize:retainedDrill.size}), parts, outline, boardShape, extents, pours, copper: cu, pourRegions, notes, flex, layerIssues, hdi, pourClearance: null});
    if (pours === "current" && options?.pourCheck !== false) {
      try { applyPourClearance(model, WaffleDRCPours.verify(doc, defs, null, {project, regions: cu.regions}).violations); }
      catch (e) { applyPourClearance(model, null, e); }
    }
    return model;
  }
  function applyPourClearance(model, violations, error) {
    if (error) {
      const text = "Poured copper could not be checked against the design rules: " + (error.message || error);
      model.notes.set(text, (model.notes.get(text) || 0) + 1);
      return;
    }
    model.pourClearance = violations;
    const [first] = violations || [];
    if (!first) return;
    const m = ["Poured copper breaks the board's design rules (" + violations.length + " place" + (violations.length === 1 ? "" : "s") + ", first: ", first.said?.title ?? first.title,
      ...(first.required ? [", ", first.actual, " where ", first.required, " is required"] : []), "). Fix the pour's clearance or the copper, repour and check again."];
    const text = Waffle.units.sentence(m);
    if (text !== m) model.notes.said[text] = m;
    model.notes.set(text, (model.notes.get(text) || 0) + 1);
  }
  // Page-only off-thread pour checker registered by fab-outputs-ui.js (keeps fab-outputs.js headless-clean).
  let pourChecker = null;
  const setPourChecker = fn => { pourChecker = typeof fn === "function" ? fn : null; };

  // ---------------------------------------------------------------------------
  // Output layer catalogue (Altium extensions and X2 file functions).
  // TF.FileFunction (Gerber Layer Format Specification revision 2024.05,
  // §5.6.3) comes from WaffleStackup.layerInfo, the layer stack's own view of
  // each layer. Copper L numbers are physical positions in the master stack,
  // top = L1, so rigid-flex substacks that share master copper keep the
  // master numbering. Fixed values are the fallback without stackup.js.
  const layerInfoOf = (model, key) => { try { return globalThis.WaffleStackup?.layerInfo?.(model.doc, key, model.defs, model.physicalStack) || null; } catch { return null; } };
  // The substack that is the board's main stack where the saved one is not in use (rigid-flex.js builtStack).
  const mainStackOf = model => model.physicalStack?.main?.id || "main";
  function gerberLayers(model) {
    const list = [];
    model.stack.forEach((l, i) => {
      const ext = WaffleLayers.copperExtension(l);
      // The outer layers of a flex can be inner layers of the main stack: the position is that in the stack made.
      const last = model.stack.length - 1, pos = l === "Bottom" || i === last && last > 0 ? "Bot" : i === 0 ? "Top" : "Inr";
      // Physical layer number. A stored stack adds the Plane/Signal type; a
      // derived stack does not know it, so the optional field is left out.
      let fileFunction = "Copper,L" + (i + 1) + "," + pos;
      if (model.stackStored) {
        const info = layerInfoOf(model, l);
        if (info?.copper && info.number === i + 1 && info.fileFunction.startsWith(fileFunction + ",")) fileFunction = info.fileFunction;
      }
      list.push({key: l, ext, title: WaffleLayers.name(l), group: "Copper", fileFunction, polarity: "Positive"});
    });
    list.push({key: "Silk", ext: "GTO", title: "Top Overlay", group: "Overlay", fileFunction: "Legend,Top", polarity: "Positive"},
      {key: "Bottom silk", ext: "GBO", title: "Bottom Overlay", group: "Overlay", fileFunction: "Legend,Bot", polarity: "Positive"},
      {key: "Top mask", ext: "GTS", title: "Top Solder", group: "Solder mask", fileFunction: "Soldermask,Top", polarity: "Negative"},
      {key: "Bottom mask", ext: "GBS", title: "Bottom Solder", group: "Solder mask", fileFunction: "Soldermask,Bot", polarity: "Negative"},
      {key: "Top paste", ext: "GTP", title: "Top Paste", group: "Paste", fileFunction: "Paste,Top", polarity: "Positive"},
      {key: "Bottom paste", ext: "GBP", title: "Bottom Paste", group: "Paste", fileFunction: "Paste,Bot", polarity: "Positive"},
      {key: "outline", ext: "GM1", title: "Mechanical 1 (board outline)", group: "Profile", fileFunction: "Profile,NP", polarity: "Positive"},
      {key: "outline", ext: "GKO", title: "Keep-Out (board outline)", group: "Profile", fileFunction: "Profile,NP", polarity: "Positive"});
    // Gerber spec 2026.05 §5.6.3 has no coverlay or stiffener file function,
    // so both use Other,<description> (e.g. Other,CoverlayTop).
    const x2 = f => /^Coverlay,(Top|Bot)$/.test(f) ? "Other,Coverlay" + f.slice(9) : f;
    for (const L of list) {
      if (L.group === "Copper" || L.key === "outline") continue;
      const info = layerInfoOf(model, L.key);
      if (info?.fileFunction && /^(Legend|Soldermask|Paste),(Top|Bot)$/.test(info.fileFunction)) { L.fileFunction = info.fileFunction; L.polarity = info.filePolarity || L.polarity; }
    }
    // The mask film of a side without a solder mask is plotted on request and shows the coverlay openings.
    for (const [side, features] of Object.entries(model.flex?.coverOpenings || {})) Object.assign(list.find(L => L.key === side + " mask"), {title: side + " Solder (coverlay openings)", optIn: true, cover: true, features});
    for (const L of model.extraLayers || []) list.push({...L});
    // Two films never share a file name: the region drawing's number is taken first.
    const taken = new Set([...list, ...model.flex?.layers || []].map(L => L.ext)), mechanical = [...model.layers.keys()].filter(k => /^Mechanical \d+$/.test(k)), own = new Set(mechanical.map(k => "GM" + k.slice(11)));
    for (const k of mechanical) {
      let ext = "GM" + k.slice(11);
      if (taken.has(ext)) for (let n = 16; taken.has(ext) || own.has(ext); n++) ext = "GM" + n;
      taken.add(ext);
      list.push({key: k, ext, title: k, group: "Mechanical", fileFunction: "Other,Mechanical" + k.slice(11), polarity: "Positive", optIn: model.optInMechanical?.has(k)});
    }
    for (const L of model.flex?.layers || []) list.push({key: L.key, ext: L.ext, title: L.title, group: L.group, fileFunction: x2(L.fileFunction), polarity: L.polarity});
    for (const l of list) l.count = l.key === "outline" ? (model.outline.length ? 1 : 0) : (l.features || model.layers.get(l.key))?.length || 0;
    return list;
  }
  const defaults = () => ({
    units: "mm", format: "4:6", origin: "auto", x2: true,
    layers: {GKO: false}, profileWidth: DEFAULT_PROFILE_WIDTH,
    ...M.DEFAULTS,
    drillUnits: "mm", drillFormat: "decimal", drillOrigin: "shared", drillDrawing: true, drillReport: true,
    pnp: true, pnpUnits: "mm", pnpStyle: "altium", assemblyTop: true, assemblyBottom: true, x3: false, ipc356: false, readme: true
  });
  // Gerber spec 2026.05 §4.2.2: six decimal digits. The first entry of each
  // list is the default; the lower resolutions are kept for legacy CAM only.
  const GERBER_FORMATS = {mm: ["4:6", "3:6", "4:4", "4:3"], in: ["2:6", "3:6", "2:5", "2:4"]};
  const LEGACY_FORMATS = new Set(["4:4", "4:3", "2:5", "2:4"]);
  const DRILL_FORMATS = {mm: ["decimal", "3:3", "4:3"], in: ["decimal", "2:4", "2:5"]};
  const ORIGINS = ["auto", "user", "outline", "absolute"];
  const gerberScale = units => units === "mm" ? 1 : 1 / 25.4;
  function settle(options) {
    const o = {...defaults(), ...(options || {})};
    o.layers = {...defaults().layers, ...(options?.layers || {})};
    if (!GERBER_FORMATS[o.units]) throw Error("Gerber units must be mm or in.");
    if (!GERBER_FORMATS[o.units].includes(o.format)) o.format = GERBER_FORMATS[o.units][0];
    if (!Number.isFinite(o.profileWidth) || o.profileWidth <= 0) throw Error("Enter a positive profile stroke width.");
    const profileDiameter = trim(o.profileWidth * gerberScale(o.units));
    if (profileDiameter === "0" || profileDiameter.includes("e")) throw Error("The profile stroke width cannot be written in the selected Gerber units.");
    if (!DRILL_FORMATS[o.drillUnits]) throw Error("Drill units must be mm or in.");
    if (!DRILL_FORMATS[o.drillUnits].includes(o.drillFormat)) o.drillFormat = "decimal";
    for (const k of ["maskExpansion", "pasteExpansion"]) {
      if (typeof o[k] !== "number" || !Number.isFinite(o[k]) || Math.abs(o[k]) > 2) throw Error("Expansions must be between -2 and 2 mm.");
    }
    if (!ORIGINS.includes(o.origin)) o.origin = "auto";
    if (o.drillOrigin == null || o.drillOrigin === "") o.drillOrigin = "shared";
    if (o.drillOrigin !== "shared" && !ORIGINS.includes(o.drillOrigin)) throw Error("Choose a valid NC drill origin.");
    if (!["altium", "jlc", "macrofab", "eurocircuits"].includes(o.pnpStyle)) o.pnpStyle = "altium";
    const choices = {pnpCentroid: WafflePickAndPlace.CENTROID_MODES.map(m => m[0]), pnpPadFilter: ["electrical", "smd", "all"], pnpDirection: ["cw", "ccw"], pnpAngleRange: ["[0,360)", "(-180,180]"]};
    for (const [k, values] of Object.entries(choices)) if (!values.includes(o[k])) delete o[k];
    if (o.pnpAssembler) o.pnpAssembler = WafflePickAndPlace.assembler(o.pnpAssembler).id; else delete o.pnpAssembler;
    o.pnpBottomConvention = WafflePickAndPlace.bottomConventionOf(o.pnpBottomConvention);
    if (!o.pnpBottomConvention) delete o.pnpBottomConvention;
    if (typeof o.pnpProvenance !== "boolean") delete o.pnpProvenance;
    o.x2 = o.x2 !== false;
    if (o.date instanceof Date) {
      if (!Number.isFinite(o.date.getTime())) throw Error("Use a valid Date for fabrication outputs.");
    } else o.date = new Date();
    return o;
  }
  // "auto" is the board origin (doc.origin, Altium Edit > Origin) when the
  // board has one, else the lower-left corner of the outline.
  const userOrigin = doc => Array.isArray(doc?.origin) && Number.isFinite(doc.origin[0]) && Number.isFinite(doc.origin[1]);
  function originMode(model, o) {
    if (o.origin === "absolute") return "absolute";
    if ((o.origin === "auto" || o.origin === "user") && userOrigin(model.doc)) return "user";
    return "outline";
  }
  const ORIGIN_TEXT = {absolute: ["design origin", "Design origin", "design origin"], user: ["board origin", "Board origin", "board origin (Edit > Origin)"],
    outline: ["board lower-left corner", "Board lower-left corner", "lower-left corner of the board outline"]};
  const originText = (model, o, form = 0) => ORIGIN_TEXT[originMode(model, o)][form];
  function originFor(model, o) {
    const mode = originMode(model, o);
    if (mode === "absolute") return [0, 0];
    if (mode === "user") return [model.doc.origin[0], model.doc.origin[1]];
    const b = model.extents || [0, 0, 0, 0];
    return [b[0], b[3]];
  }
  const drillFrame = o => o.drillOrigin && o.drillOrigin !== "shared" ? {origin: o.drillOrigin} : o;
  const drillOriginFor = (model, o) => originFor(model, drillFrame(o));
  // Shift unrounded millimetres into the CAM frame before format-specific encoding.
  function projectCam([datumX, datumY], encode = mm => mm) {
    return point => [encode(point[0] - datumX), encode(datumY - point[1])];
  }

  // ---------------------------------------------------------------------------
  // Region holes as cut-ins (Gerber spec 2026.05 §4.10.3): each hole joins
  // the contour through two fully coincident horizontal segments from its
  // rightmost vertex to the nearest edge to the right, which is split at the
  // hit point. Works on integer output coordinates so the cut-ins stay exactly
  // horizontal. Holes whose ray is degenerate (touching, or ending on another
  // cut-in) or that share a vertex with the contour or an earlier hole are
  // returned in `failed`; the writer then fractures the region (fracture()).
  function cutIns(outer, holes) {
    const area = r => { let a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
    const key = p => p[0] + "," + p[1];
    const closed = r => r.length > 1 && r[0][0] === r.at(-1)[0] && r[0][1] === r.at(-1)[1] ? r.slice(0, -1) : r;
    const from = closed(outer), ring = area(from) < 0 ? from.slice().reverse() : from;
    const ends = new Set(), failed = [], contained = [], visits = new Map(), visit = p => visits.set(key(p), (visits.get(key(p)) || 0) + 1);
    const list = holes.map(closed).filter(h => h.length >= 3).map(h => {
      if (area(h) > 0) h = h.slice().reverse();
      let m = 0;
      for (let i = 1; i < h.length; i++) if (h[i][0] > h[m][0] || (h[i][0] === h[m][0] && h[i][1] < h[m][1])) m = i;
      return {h, m, x: h[m][0]};
    }).sort((a, b) => b.x - a.x);
    ring.forEach(visit);
    const edges = r => r.map((a, i) => [a, r[(i + 1) % r.length]]);
    const path = WaffleGeometry.joinPath(edges(ring), list.map(({h}) => edges(h)), ([a, b]) => [Math.min(a[1], b[1]), Math.max(a[1], b[1])]);
    for (const {h, m} of list) {
      // A hole that shares a vertex with the contour so far would leave that point visited twice.
      if (h.some(p => visits.has(key(p)))) { failed.push(h); continue; }
      const M = h[m];
      let best = Infinity, edge, at = -1, corner = false, bad = false;
      const nearest = (x, s, i, vertex) => { if (x > M[0] && x < best) { best = x; edge = s; at = i; corner = vertex; } };
      path.level(M[1], (s, i) => {
        const [a, b] = s;
        if (a[1] === M[1]) {
          if (a[0] === M[0] || (b[1] === M[1] && Math.min(a[0], b[0]) <= M[0] && Math.max(a[0], b[0]) >= M[0])) bad = true;
          else nearest(a[0], s, i, true);
        } else if (b[1] !== M[1] && (a[1] - M[1]) * (b[1] - M[1]) < 0) {
          const x = a[0] + (M[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
          if (x >= M[0] && x < M[0] + 1) bad = true;
          else nearest(x, s, i, false);
        }
      });
      const H = corner ? edge[0] : [Math.round(best), M[1]];
      if (!bad && at >= 0 && !corner) {
        if (key(H) === key(edge[1])) [edge, at] = path.after(at);
        corner = key(H) === key(edge[0]);
      }
      if (bad || at < 0 || ends.has(key(M)) || !(H[0] > M[0]) || corner && (ends.has(key(H)) || visits.get(key(H)) > 1)) { failed.push(h); continue; }
      const loop = [H, ...h.slice(m), ...h.slice(0, m + 1), H], cut = loop.slice(1).map((p, i) => [loop[i], p]);
      path.split(at, corner ? [...cut, edge] : [[edge[0], H], ...cut, [H, edge[1]]]);
      ends.add(key(M)); ends.add(key(H));
      h.forEach(visit);
      contained.push(h);
    }
    return {ring: path.edges().map(e => e[0]), failed, contained};
  }

  // A contour as Gerber §4.10.3 wants it (integer output coordinates, cyclic): a vertex lying inside
  // a horizontal or vertical edge splits that edge, and the zero-width spikes (a -> b -> a) this
  // leaves are dropped. Source regions that bridge a hole along one of their own edges (stair-
  // stepped logos imported from Altium) then plot as a proper cut-in; valid contours are unchanged.
  function tidy(q) {
    const rows = new Map(), cols = new Map(), add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const p of q) { add(rows, p[1], p[0]); add(cols, p[0], p[1]); }
    const rowSorted = new Map(), colSorted = new Map();
    const sortedLine = (raw, cache, key) => {
      let u = cache.get(key);
      if (u !== undefined) return u;
      const line = raw.get(key);
      if (!line || line.length < 3) { cache.set(key, null); return null; }
      line.sort((x, y) => x - y);
      let w = 1;
      for (let i = 1; i < line.length; i++) if (line[i] !== line[w - 1]) line[w++] = line[i];
      line.length = w;
      u = w < 3 ? null : line;
      cache.set(key, u);
      return u;
    };
    const n = q.length, out = [];
    for (let i = 0; i < n; i++) {
      const a = q[i], b = q[(i + 1) % n], k = a[1] === b[1] ? 0 : a[0] === b[0] ? 1 : -1;
      out.push(a);
      if (k < 0) continue;
      const u = k === 0 ? sortedLine(rows, rowSorted, a[1]) : sortedLine(cols, colSorted, a[0]);
      if (!u) continue;
      const lo = a[k] < b[k] ? a[k] : b[k], hi = a[k] < b[k] ? b[k] : a[k];
      let l = 0, r = u.length;
      while (l < r) { const m = (l + r) >> 1; if (u[m] <= lo) l = m + 1; else r = m; }
      const start = l;
      r = u.length;
      while (l < r) { const m = (l + r) >> 1; if (u[m] < hi) l = m + 1; else r = m; }
      const end = l;
      if (a[k] < b[k]) {
        for (let j = start; j < end; j++) out.push(k === 0 ? [u[j], a[1]] : [a[0], u[j]]);
      } else {
        for (let j = end - 1; j >= start; j--) out.push(k === 0 ? [u[j], a[1]] : [a[0], u[j]]);
      }
    }
    const same = (p, r) => p[0] === r[0] && p[1] === r[1], s = [];
    for (const p of out) {
      s.push(p);
      while (s.length >= 3 && same(s[s.length - 1], s[s.length - 3])) s.length -= 2;
    }
    // The spikes across the start of the cyclic list.
    let head = 0, tail = s.length;
    while (tail - head >= 3) {
      if (same(s[tail - 2], s[head])) { tail--; head++; }
      else if (same(s[tail - 1], s[head + 1])) { head += 2; }
      else if (same(s[tail - 1], s[head])) { tail--; }
      else break;
    }
    const len = tail - head;
    return len === n && out.length === n ? q : (head === 0 && tail === s.length ? s : s.slice(head, tail));
  }

  // A source contour may touch itself at a vertex (a pixel logo whose hole meets its outline at a
  // corner) or cross itself (a saved TrueType glyph that doubles back a few micrometres); Gerber
  // §4.10.3 allows neither. On the integer output grid simpleLoops() puts a shared vertex at each
  // crossing and at each vertex lying on another edge, splits the contour at every vertex it
  // visits twice other than a cut-in end, and sorts the simple loops by the nonzero winding number
  // of the whole contour just inside each: [{points, hole}], largest first, where a hole is a loop
  // around a gap (a hole that touches its outline). A contour that is already simple returns null,
  // so valid output is unchanged.
  function simpleLoops(q) {
    const n = q.length, same = (a, b) => a[0] === b[0] && a[1] === b[1];
    if (n < 3) return null;
    const orient = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    const within = (s, p) => !same(p, s[0]) && !same(p, s[1]) && Math.min(s[0][0], s[1][0]) <= p[0] && p[0] <= Math.max(s[0][0], s[1][0]) &&
      Math.min(s[0][1], s[1][1]) <= p[1] && p[1] <= Math.max(s[0][1], s[1][1]);
    const segs = q.map((a, i) => [a, q[(i + 1) % n]]), extra = segs.map(() => []);
    const LO = [new Float64Array(n), new Float64Array(n)], HI = [new Float64Array(n), new Float64Array(n)];
    for (let k = 0; k < n; k++) {
      const [a, b] = segs[k];
      LO[0][k] = Math.min(a[0], b[0]); HI[0][k] = Math.max(a[0], b[0]); LO[1][k] = Math.min(a[1], b[1]); HI[1][k] = Math.max(a[1], b[1]);
    }
    // Sweep along the axis that tests fewer pairs: long edges along one axis, as in a wide pour, make
    // a sweep along it test nearly every pair. A sweep tests, for each edge, the later edges that
    // start within it, counted here by binary search.
    const sweep = ax => {
      const lo = LO[ax], hi = HI[ax], order = segs.map((_, i) => i).sort((i, j) => lo[i] - lo[j]), start = order.map(k => lo[k]);
      let pairs = 0;
      for (let u = 0; u < n; u++) {
        let l = u + 1, r = n;
        while (l < r) { const m = (l + r) >> 1; if (start[m] <= hi[order[u]]) l = m + 1; else r = m; }
        pairs += l - u - 1;
      }
      return {ax, order, pairs};
    };
    const sx = sweep(0), sy = sweep(1), {ax, order} = sy.pairs < sx.pairs ? sy : sx;
    const lo = LO[ax], hi = HI[ax], blo = LO[1 - ax], bhi = HI[1 - ax], xlo = LO[0];
    // Each pair takes the roles an x-ordered sweep gives it, so a crossing rounds alike on either axis.
    const first = (a, b) => xlo[a] < xlo[b] || xlo[a] === xlo[b] && a < b;
    let moved = false;
    for (let u = 0; u < n; u++) {
      const a = order[u], amax = hi[a], bmin = blo[a], bmax = bhi[a];
      for (let v = u + 1; v < n; v++) {
        const b = order[v];
        if (lo[b] > amax) break;
        if (bhi[b] < bmin || blo[b] > bmax) continue;
        const i = first(a, b) ? a : b, j = i === a ? b : a, si = segs[i], sj = segs[j], p1 = si[0], p2 = si[1], p3 = sj[0], p4 = sj[1];
        const d1 = orient(p3, p4, p1), d2 = orient(p3, p4, p2), d3 = orient(p1, p2, p3), d4 = orient(p1, p2, p4);
        if (d1 * d2 < 0 && d3 * d4 < 0) {
          const rx = p2[0] - p1[0], ry = p2[1] - p1[1], sx = p4[0] - p3[0], sy = p4[1] - p3[1];
          const t = ((p3[0] - p1[0]) * sy - (p3[1] - p1[1]) * sx) / (rx * sy - ry * sx), x = [Math.round(p1[0] + t * rx), Math.round(p1[1] + t * ry)];
          extra[i].push(x); extra[j].push(x); moved = true;
          continue;
        }
        if (d1 && d2 && d3 && d4) continue;
        for (const [p, s, k, d] of [[p1, sj, j, d1], [p2, sj, j, d2], [p3, si, i, d3], [p4, si, i, d4]])
          if (d === 0 && within(s, p)) { extra[k].push(p); moved = true; }
      }
    }
    let ring = q;
    if (moved) {
      ring = [];
      segs.forEach(([a, b], i) => {
        const d = p => (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
        ring.push(a);
        for (const p of extra[i].sort((x, y) => d(x) - d(y))) if (!same(p, a) && !same(p, b) && !same(p, ring.at(-1))) ring.push(p);
      });
    }
    // Split at each vertex visited twice that does not end a cut-in (a -> b and b -> a). Loops are
    // positions in `ring`; each distinct vertex has a number, and an edge is the number pair as one.
    const ids = new Map();
    let V = 0;
    const vid = ring.map(([x, y]) => { let col = ids.get(x); if (!col) ids.set(x, col = new Map()); let v = col.get(y); if (v == null) col.set(y, v = V++); return v; });
    const cutEnds = loop => {
      const m = loop.length, edgeCount = new Map(), deg = new Map(), dirs = new Set(), pairs = [];
      for (let i = 0; i < m; i++) {
        const k = vid[loop[i]] * V + vid[loop[(i + 1) % m]];
        edgeCount.set(k, (edgeCount.get(k) || 0) + 1);
      }
      for (let i = 0; i < m; i++) {
        const u = loop[i], w = loop[(i + 1) % m], a = vid[u], b = vid[w];
        if (a >= b || edgeCount.get(a * V + b) !== 1 || edgeCount.get(b * V + a) !== 1) continue;
        const pa = ring[u], pb = ring[w];
        const dir = pa[1] === pb[1] ? "h" : pa[0] === pb[0] ? "v" : null;
        if (!dir) continue;
        dirs.add(dir);
        deg.set(a, (deg.get(a) || 0) + 1);
        deg.set(b, (deg.get(b) || 0) + 1);
        pairs.push([a, b]);
      }
      const ends = new Set();
      if (dirs.size > 1) return ends;
      for (const [a, b] of pairs) if (deg.get(a) === 1 && deg.get(b) === 1) { ends.add(a); ends.add(b); }
      return ends;
    };
    const area = loop => { let s = 0; for (let i = 0, m = loop.length; i < m; i++) { const a = loop[i], b = loop[(i + 1) % m]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
    const loops = [], stack = [ring.map((_, k) => k)];
    while (stack.length) {
      const loop = stack.pop(), ends = cutEnds(loop), seen = new Map();
      let cut = null;
      for (let i = 0; i < loop.length && !cut; i++) {
        const k = vid[loop[i]];
        if (seen.has(k) && !ends.has(k)) cut = [seen.get(k), i];
        else seen.set(k, i);
      }
      if (!cut) { const points = loop.map(k => ring[k]); if (points.length >= 3 && area(points)) loops.push(points); continue; }
      stack.push(loop.slice(cut[0], cut[1]), [...loop.slice(cut[1]), ...loop.slice(0, cut[0])]);
    }
    if (!moved && loops.length === 1 && loops[0].length === ring.length) return null;
    // Nonzero winding of the whole contour a hair inside each loop's longest edge.
    const winding = p => {
      let w = 0;
      for (let i = 0, m = ring.length; i < m; i++) {
        const a = ring[i], b = ring[(i + 1) % m], side = (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]);
        if (a[1] <= p[1]) { if (b[1] > p[1] && side > 0) w++; } else if (b[1] <= p[1] && side < 0) w--;
      }
      return w;
    };
    return loops.sort((x, y) => Math.abs(area(y)) - Math.abs(area(x))).map(loop => {
      let best = 0, len = -1;
      loop.forEach((a, i) => { const b = loop[(i + 1) % loop.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l > len) { len = l; best = i; } });
      const a = loop[best], b = loop[(best + 1) % loop.length], side = Math.sign(area(loop)) * 1e-3 / len;
      return {points: loop, hole: !winding([(a[0] + b[0]) / 2 - (b[1] - a[1]) * side, (a[1] + b[1]) / 2 + (b[0] - a[0]) * side])};
    });
  }

  // The pour engine's integer overlay, if that engine can be loaded.
  function overlay() {
    if (!globalThis.WafflePolygonPour && typeof require === "function") { try { require("../pcb-pours/polygon-pour.js"); } catch {} }
    return globalThis.WafflePolygonPour?.boolean;
  }

  // A region with holes that cannot all take cut-ins (a hole touching the outline or another hole,
  // or a degenerate cut-in ray) as hole-free pieces, all in the region's own polarity: clearing
  // the holes instead would also erase artwork drawn earlier on the film. The region is cut into
  // horizontal bands at the top and bottom of every hole and at every point where two of its
  // rings meet; inside a band each hole spans the full height, so every piece of
  // (outline - holes) ∩ band is a simple polygon with no hole. The pieces come from the pour
  // engine's integer overlay (WafflePolygonPour.boolean) on output coordinates, so no new
  // geometry code is needed. Returns null when the overlay is unavailable or a piece still has
  // a hole.
  function fracture(outer, holes) {
    const boolean = overlay();
    if (!boolean || !outer.length) return null;
    const area = r => { let a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
    const key = p => p[0] + "," + p[1], ccw = r => area(r) < 0 ? r.slice().reverse() : r, cw = r => area(r) > 0 ? r.slice().reverse() : r;
    const rings = [ccw(outer), ...holes.filter(h => h.length >= 3).map(cw)];
    const ys = new Set(), seen = new Set();
    for (const h of rings.slice(1)) { let lo = Infinity, hi = -Infinity; for (const p of h) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; } ys.add(lo); ys.add(hi); }
    for (const r of rings) for (const p of r) { const kp = key(p); if (seen.has(kp)) ys.add(p[1]); else seen.add(kp); }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of rings[0]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const cuts = [y0, ...[...ys].filter(y => y > y0 && y < y1).sort((a, b) => a - b), y1], pieces = [];
    // The overlay runs on doubled output coordinates (even integers, so its own centring is an
    // integer too) at resolution 1: for a region up to 16 mm across every vertex and band edge
    // stays exactly on the output grid; a larger one snaps to the overlay's coarser grid.
    const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2), rel = r => r.map(p => [2 * (p[0] - cx), 2 * (p[1] - cy)]);
    const shape = rings.map(rel);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const a = 2 * (cuts[k] - cy), b = 2 * (cuts[k + 1] - cy), l = 2 * (x0 - cx - 1), r = 2 * (x1 - cx + 1);
      let islands;
      try { islands = boolean([shape, [[[l, a], [r, a], [r, b], [l, b]]]], w => w[0] > 0 && w[1] !== 0, 1); } catch { return null; }
      for (const island of islands) {
        if (island.holes.length) return null;
        const ring = island.outline.map(p => [Math.round(p[0] / 2) + cx, Math.round(p[1] / 2) + cy]);
        if (ring.length >= 3) pieces.push(ring);
      }
    }
    return pieces.length ? pieces : null;
  }

  // ---------------------------------------------------------------------------
  const plotPad = M.plotPad;
  const maskSourceKey = obj => obj?.sourceId != null ? (obj.instance == null ? "\0" : String(obj.instance) + "\0") + String(obj.sourceId) : null;

  // Spatial query over a plotted solder-mask film in exact Gerber/ODB++ draw order
  // (pours first, then remaining features, honouring dark/clear polarity, real pad shapes,
  // and rigid-flex mask zone boundaries).
  function maskIndex(model, layerKey, o = settle({}), features) {
    const raw = features ?? model?.layers?.get(layerKey) ?? [];
    const G = globalThis.WaffleGeometry, RL = globalThis.WaffleResolvedLand;
    const maskSide = layerKey === "Top mask" ? "Top" : layerKey === "Bottom mask" ? "Bottom" : null;
    const EPS = 1e-6;
    const shapes = [], bySource = new Map();
    const flattenLoop = c => globalThis.WaffleBoardShape?.flattenContour ? WaffleBoardShape.flattenContour(c, .002) : null;
    const buildShape = f => {
      const clear = f.polarity === "clear";
      if (f.t === "flash") {
        const g = plotPad(f, o);
        if (!g || !f.at) return null;
        const r = (RL?.radius ? RL.radius(g) : Math.hypot(g.w || 0, g.h || 0) / 2) + EPS;
        const contains = RL?.distance
          ? (x, y) => RL.distance(g, [x, y], f.at, g.angle, false) <= EPS
          : (x, y) => {
            const dx = x - f.at[0], dy = y - f.at[1];
            if (g.shape === "circle") { const rr = g.w / 2 + EPS; return dx * dx + dy * dy <= rr * rr; }
            const rad = -((g.angle || 0) * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);
            return Math.abs(dx * c - dy * s) <= g.w / 2 + EPS && Math.abs(dx * s + dy * c) <= g.h / 2 + EPS;
          };
        const sk = maskSourceKey(f);
        if (sk != null && !clear) {
          let probe = f.at;
          if (!contains(f.at[0], f.at[1]) && g.poly?.length >= 3) {
            const frame = {x: f.at[0], y: f.at[1], angle: g.angle || 0};
            const cx = g.poly.reduce((s, p) => s + p[0], 0) / g.poly.length;
            const cy = g.poly.reduce((s, p) => s + p[1], 0) / g.poly.length;
            const w = A.world([cx, cy], frame);
            probe = contains(w[0], w[1]) ? w : A.world(g.poly[0], frame);
          }
          let list = bySource.get(sk);
          if (!list) bySource.set(sk, list = []);
          list.push(probe);
        }
        return {clear, box: [f.at[0] - r, f.at[1] - r, f.at[0] + r, f.at[1] + r], contains};
      }
      if (f.t === "region") {
        const pts = Array.isArray(f.points) && f.points.length >= 3 ? f.points : (f.contour ? flattenLoop(f.contour) : null);
        if (!pts || pts.length < 3 || !G?.inRingAt) return null;
        const b = A.bounds(pts);
        if (!b) return null;
        const holes = Array.isArray(f.holes) ? f.holes :
          (Array.isArray(f.holeContours) ? f.holeContours.map(flattenLoop).filter(h => h && h.length >= 3) : null);
        return {clear, box: [b[0] - EPS, b[1] - EPS, b[2] + EPS, b[3] + EPS], contains: (x, y) => {
          if (!G.inRingAt(x, y, pts)) return false;
          if (holes) for (const h of holes) if (Array.isArray(h) && h.length >= 3 && G.inRingAt(x, y, h)) return false;
          return true;
        }};
      }
      if (f.t === "pour" && Array.isArray(f.rings) && f.rings.length && G?.inFlatRing) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const ring of f.rings) {
          const b = ringBox(ring);
          if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1];
          if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3];
        }
        if (!Number.isFinite(x0)) return null;
        return {clear, box: [x0 - EPS, y0 - EPS, x1 + EPS, y1 + EPS], contains: (x, y) => {
          let inside = false;
          for (const ring of f.rings) if (ring.length >= 6 && G.inFlatRing(x, y, ring)) inside = !inside;
          return inside;
        }};
      }
      if (f.t === "circle" && f.c && Number.isFinite(f.r)) {
        const half = (f.width || 0) / 2 + EPS, outer = f.r + half;
        return {clear, box: [f.c[0] - outer, f.c[1] - outer, f.c[0] + outer, f.c[1] + outer],
          contains: (x, y) => Math.abs(Math.hypot(x - f.c[0], y - f.c[1]) - f.r) <= half};
      }
      if (f.t === "stroke") {
        const half = (f.width || 0) / 2 + EPS, halfSq = half * half;
        if (f.arc && f.arc.c && Number.isFinite(f.arc.r)) {
          const a = f.arc, outer = a.r + half;
          const sweep = A.arcSweep ? A.arcSweep(a) : ((a.end ?? 0) - (a.start ?? 0));
          const full = Math.abs(sweep) >= 360 - 1e-6;
          const p0 = !full && A.arcPoint ? A.arcPoint(a, a.start ?? 0) : null;
          const p1 = !full && A.arcPoint ? A.arcPoint(a, (a.start ?? 0) + sweep) : null;
          return {clear, box: [a.c[0] - outer, a.c[1] - outer, a.c[0] + outer, a.c[1] + outer], contains: (x, y) => {
            if (Math.abs(Math.hypot(x - a.c[0], y - a.c[1]) - a.r) <= half) {
              if (full) return true;
              const ang = Math.atan2(-(y - a.c[1]), x - a.c[0]) * 180 / Math.PI;
              const rel = sweep < 0 ? norm360((a.start ?? 0) - ang) : norm360(ang - (a.start ?? 0));
              if (rel <= Math.abs(sweep) + 1e-3) return true;
            }
            if (p0 && (x - p0[0]) ** 2 + (y - p0[1]) ** 2 <= halfSq) return true;
            if (p1 && (x - p1[0]) ** 2 + (y - p1[1]) ** 2 <= halfSq) return true;
            return false;
          }};
        }
        if (Array.isArray(f.points) && f.points.length >= 1) {
          const b = A.bounds(f.points);
          if (!b) return null;
          return {clear, box: [b[0] - half, b[1] - half, b[2] + half, b[3] + half], contains: (x, y) => {
            if (f.points.length === 1) return (x - f.points[0][0]) ** 2 + (y - f.points[0][1]) ** 2 <= halfSq;
            if (!G?.pointSegmentDistanceSquared) return false;
            for (let i = 1; i < f.points.length; i++) {
              const a = f.points[i - 1], b = f.points[i];
              if (G.pointSegmentDistanceSquared(x, y, a[0], a[1], b[0], b[1]) <= halfSq) return true;
            }
            return false;
          }};
        }
      }
      return null;
    };
    for (const f of raw) if (f.t === "pour") { const s = buildShape(f); if (s) shapes.push(s); }
    for (const f of raw) if (f.t !== "pour") { const s = buildShape(f); if (s) shapes.push(s); }
    const spatial = shapes.length && globalThis.WaffleSpatial?.create ? WaffleSpatial.create(shapes, s => s.box) : null;
    function openAt(x, y) {
      if (!shapes.length) return false;
      if (maskSide) {
        const reg = model?.flex?.regionAt?.([x, y]);
        if (reg && !reg.mask[maskSide]) return false;
      }
      const hits = spatial ? spatial.query([x - EPS, y - EPS, x + EPS, y + EPS]) : shapes;
      for (let i = hits.length - 1; i >= 0; i--) {
        const s = hits[i], b = s.box;
        if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
        if (s.contains(x, y)) return !s.clear;
      }
      return false;
    }
    function isOpen(points, source) {
      if (Array.isArray(points)) {
        for (const pt of points) if (pt && openAt(pt[0], pt[1])) return true;
      }
      const sk = typeof source === "string" ? source : maskSourceKey(source);
      const own = sk != null ? bySource.get(sk) : null;
      if (own) for (const pt of own) if (openAt(pt[0], pt[1])) return true;
      return false;
    }
    return {isOpen, openAt, count: shapes.length};
  }
  // The schematic pin name of a component's pad, or "" when it says no more than the pad number.
  // By footprint: a placed alternate may map the pins to other pads.
  function pinNamer(defs) {
    const named = new Map();
    return (part, number) => {
      const isId = typeof part === "string", defId = isId ? part : part?.def;
      const key = isId ? part : defId + "\0" + (part?.footprintName || "");
      if (!named.has(key)) {
        const def = defs.get(defId), m = new Map();
        for (const q of def?.symbol?.pins || []) for (const pad of A.padsForPin ? A.padsForPin(def, q.number, isId ? undefined : part) : [String(q.number)])
          if (!m.has(pad)) m.set(pad, String(q.name ?? ""));
        named.set(key, m);
      }
      const name = named.get(key).get(number) || "";
      return name && name !== number ? name : "";
    };
  }

  // Gerber RS-274X writer.
  function gerber(model, layer, o) {
    const scale = gerberScale(o.units), [ip, dp] = o.format.split(":").map(Number), mult = 10 ** dp, limit = 10 ** (ip + dp);
    const val = v => trim(v * scale, 6), nz = v => val(v) !== "0", posVal = v => { const s = val(v); return s === "0" ? "0.000001" : s; };
    const strokeVal = w => w > 0 ? posVal(w) : val(w);
    const x2 = o.x2 !== false, flattenTol = Math.max(1 / (scale * mult), .0005);
    function int(v) {
      const n = Math.round(v * scale * mult);
      if (!(Math.abs(n) < limit)) throw Error("A coordinate exceeds the " + o.format + " Gerber format. Choose a format with more integer digits.");
      return n === 0 ? 0 : n;
    }
    const camOrigin = originFor(model, o), out = projectCam(camOrigin, int);
    const safeInt = v => {
      if (!Number.isFinite(v)) return null;
      const n = Math.round(v * scale * mult);
      return Math.abs(n) < limit ? (n === 0 ? 0 : n) : null;
    };
    const centerOut = p => {
      const x = safeInt(p[0] - camOrigin[0]), y = safeInt(camOrigin[1] - p[1]);
      return x === null || y === null ? null : [x, y];
    };
    const xy = q => "X" + q[0] + "Y" + q[1];
    const apertures = new Map(), macros = new Map(), header = [];
    let next = 10;
    function aperture(def, fn, macro) {
      const key = def + "|" + (fn || "");
      if (!apertures.has(key)) apertures.set(key, {code: next++, def, fn, macro});
      return apertures.get(key).code;
    }
    function macroName(body) {
      if (!macros.has(body)) macros.set(body, "ATR" + (macros.size + 1));
      return macros.get(body);
    }
    // Rotation is applied in model space then Y is flipped, which equals a
    // counter-clockwise Gerber rotation of -angle.
    const turn = (p, a) => { const q = A.rotate(p, a); return [q[0], -q[1]]; };
    function padCode(g, fn) {
      const r = norm360(-g.angle), k = Math.round(r / 90), quarter = Math.abs(r - 90 * k) < 1e-7;
      const swap = quarter && k % 2 === 1, w = swap ? g.h : g.w, h = swap ? g.w : g.h;
      const flatCorner = g.shape === "roundrect" && (g.r <= 1e-9 || !nz(2 * g.r));
      const flatOct = g.shape === "octagon" && (g.t <= 1e-9 || !nz(g.t));
      if (g.shape === "circle") return aperture("C," + posVal(g.w), fn);
      if (quarter && (g.shape === "rect" || flatCorner || flatOct)) return aperture("R," + posVal(w) + "X" + posVal(h), fn);
      if (quarter && g.shape === "obround") return aperture("O," + posVal(w) + "X" + posVal(h), fn);
      const prims = [], rot = trim(r, 6);
      const rect = (W, H, force) => {
        if (force) prims.push("21,1," + posVal(W) + "," + posVal(H) + ",0,0," + rot);
        else if (W > 1e-9 && H > 1e-9 && nz(W) && nz(H)) prims.push("21,1," + val(W) + "," + val(H) + ",0,0," + rot);
      };
      const dot = (c, d) => { if (d > 1e-9 && nz(d)) { const q = turn(c, g.angle); prims.push("1,1," + val(d) + "," + val(q[0]) + "," + val(q[1])); } };
      if (g.shape === "rect" || flatCorner) rect(g.w, g.h, true);
      else if (g.shape === "obround") {
        const d = Math.min(g.w, g.h), off = (Math.max(g.w, g.h) - d) / 2, horizontal = g.w >= g.h;
        rect(horizontal ? g.w - d : g.w, horizontal ? g.h : g.h - d);
        dot(horizontal ? [off, 0] : [0, off], d); dot(horizontal ? [-off, 0] : [0, -off], d);
        if (!prims.length) rect(g.w, g.h, true);
      } else if (g.shape === "roundrect") {
        const rr = g.r, cx = g.w / 2 - rr, cy = g.h / 2 - rr;
        rect(g.w, g.h - 2 * rr); rect(g.w - 2 * rr, g.h);
        for (const c of [[cx, cy], [-cx, cy], [-cx, -cy], [cx, -cy]]) dot(c, 2 * rr);
        if (!prims.length) rect(g.w, g.h, true);
      } else {
        const pts = padOutline(g).map(p => turn(p, g.angle));
        prims.push("4,1," + pts.length + "," + [...pts, pts[0]].map(p => val(p[0]) + "," + val(p[1])).join(",") + ",0");
      }
      const body = prims.join("*\n"), name = macroName(body);
      return aperture(name, fn, body);
    }
    const lines = [];
    let currentCode = null, regionFn = null;
    // X2 object attributes (spec revision 2024.05 §5.6.13-§5.6.15) on copper:
    // .N net, .P refdes,pin[,function] and .C refdes. Pads without a net are
    // N/C, other unconnected copper has an empty net; non-conductors carry
    // none. Panels repeat each board's nets and designators, so their files
    // carry no object attributes. The objects of a component file bring their own.
    const names = x2 ? (layer.attributes || (layer.group === "Copper" && !model.panel ? ["N", "P", "C"] : [])) : [], objAttr = {};
    const objects = f => {
      if (!names.length) return;
      const pad = f?.use === "pad";
      let want;
      if (layer.attributes) want = f?.attributes || {};
      else {
        const ref = pad && f.ref ? x2Field(f.ref) : "";
        const pin = pad && f.pin != null ? x2Field(f.pin) : "";
        const pinName = pad && f.pinName ? x2Field(f.pinName) : "";
        const net = f && f.net != null ? (f.net === "" ? "" : x2Field(f.net)) : null;
        want = {
          N: !f || net === null || f.fn === "NonConductor" ? null : net === "" ? (pad ? "N/C" : "") : net,
          P: ref && pin ? ref + "," + pin + (pinName ? "," + pinName : "") : null,
          C: ref || null
        };
      }
      for (const k of names) {
        const value = want[k] ?? null;
        if (value === (objAttr[k] ?? null)) continue;
        lines.push(value === null ? "%TD." + k + "*%" : "%TO." + k + "," + value + "*%");
        objAttr[k] = value;
      }
    };
    const select = code => { if (code !== currentCode) { lines.push("D" + code + "*"); currentCode = code; } };
    // Regions take their X2 aperture function from the attribute dictionary
    // current at G36, so it is set in the body around region objects.
    const regionAttr = fn => {
      if (!x2) return;
      if ((fn || null) === regionFn) return;
      lines.push(fn ? "%TA.AperFunction," + fn + "*%" : "%TD.AperFunction*%");
      regionFn = fn || null;
    };
    function prepared(raw) {
      const q = raw.filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
      if (q.length > 1 && q[0][0] === q.at(-1)[0] && q[0][1] === q.at(-1)[1]) q.pop();
      return tidy(q);
    }
    function contourOf(raw) { return emitContour(prepared(raw)); }
    function emitContour(q) {
      if (q.length < 3) return false;
      lines.push("G36*", xy(q[0]) + "D02*");
      for (let i = 1; i < q.length; i++) lines.push(xy(q[i]) + "D01*");
      lines.push(xy(q[0]) + "D01*", "G37*");
      return true;
    }
    function writePlan(plan) {
      let linear = true;
      lines.push(xy(plan.first) + "D02*");
      for (const op of plan.ops) {
        if (op.kind === "arc") {
          lines.push((op.ccw ? "G03" : "G02") + xy(op.q) + "I" + (op.c[0] - op.p[0]) + "J" + (op.c[1] - op.p[1]) + "D01*");
          linear = false;
        } else {
          if (!linear) { lines.push("G01*"); linear = true; }
          lines.push(xy(op.q) + "D01*");
        }
      }
      if (!linear) lines.push("G01*");
    }
    function arcStroke(g, points, width, fn) {
      // A zero offset is invalid. Coincident quantised endpoints mean a complete turn in Gerber.
      const sweep = A.arcSweep(g), p = out(A.arcPoint(g, g.start)), q = out(A.arcPoint(g, g.end)), c = centerOut(g.c);
      const fits = !sameXY(p, q) || Math.abs(sweep) >= 360
        ? !!resolveArcCenter(p, q, c, sweep, 1.5, limit)
        : Math.abs(sweep) >= 180 && (() => {
          const mid = out(A.arcPoint(g, g.start + sweep / 2));
          return !sameXY(mid, p) && !!resolveArcCenter(p, mid, c, sweep / 2, 1.5, limit) && !!resolveArcCenter(mid, q, c, sweep / 2, 1.5, limit);
        })();
      if (!fits) {
        const C = WaffleGeometryCurves;
        // Keep the six-degree replay used by old Drill Drawing at coarse plot grids.
        const fallback = points && points.length > 2 ? points
          : points == null ? C.project([C.arcEdge(g, sweep)], 1 / (scale * mult), {minSegments: 2, minStep: 6, maxStep: 6, legacyDegrees: true})
          : C.project([C.arcEdge(g, sweep)], flattenTol, {minSegments: 2, maxSegments: 3600});
        return stroke(fallback, width, fn);
      }
      select(aperture("C," + strokeVal(width), fn));
      drawArc(g);
      return "draw";
    }
    // One stroked arc with exact G02/G03 opcodes (split where its plotted ends coincide).
    const drawArc = g => drawContour([{...g, kind: "arc"}]);
    // One exact contour of a stroked profile or a filled region (G75 is set in the header).
    function drawContour(c, close = false) {
      const plan = contourPlan(c, out, {heads: true, close, maxRadiusError: 1.5, maxOffset: limit, centerMap: centerOut, flattenTol, snapClose: close ? 6 : 0});
      if (plan) writePlan(plan);
    }
    // Board profile with true arcs (G02/G03, G75 is set in the header) and cutouts.
    function profile(shape, width) {
      select(aperture("C," + strokeVal(width), "Profile"));
      const contours = WaffleBoardShape.profileContours(shape);
      for (const c of contours) drawContour(c);
      return contours.length;
    }
    // What was written: "flash" when the points plot to one grid point (D03), "draw", or null.
    function stroke(points, width, fn) {
      const q = points.map(out).filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
      if (!q.length) return null;
      select(aperture("C," + strokeVal(width), fn));
      if (q.length === 1) { lines.push(xy(q[0]) + "D03*"); return "flash"; }
      lines.push(xy(q[0]) + "D02*");
      for (let i = 1; i < q.length; i++) lines.push(xy(q[i]) + "D01*");
      return "draw";
    }
    // Own value on the pad or via, then the design rules (unless the dialog
    // overrides them), then the dialog value.
    let flashes = 0, regions = 0, draws = 0, fractured = 0;
    if (layer.key === "outline") {
      const width = o.profileWidth ?? DEFAULT_PROFILE_WIDTH;
      if (model.boardShape) draws += profile(model.boardShape, width);
      else if (model.outline.length) { stroke([...model.outline, model.outline[0]], width, "Profile"); draws++; }
    } else {
      const features = layer.features || model.layers.get(layer.key) || [];
      // Pours first, in pourOrder(): each region is dark with clear holes, but for those in its `cut`.
      let polarity = "D";
      const setPolarity = want => {
        if (want !== polarity) { lines.push("%LP" + want + "*%"); polarity = want; }
      };
      const plotted = o.plottedFeature;
      // An artwork region in polarity `ink` ("D", or "C" for a source knockout), written in that
      // polarity only, so it never erases other artwork on the film. A simple outline with simple
      // holes takes cut-ins as before. An outline that touches or crosses itself (simpleLoops) is
      // written as its ink loops, each with the gaps and holes it encloses; a loop whose holes
      // cannot all take a valid cut-in is fractured into hole-free pieces (fracture()).
      function inkRegion(raw, holes, ink) {
        setPolarity(ink);
        const q = prepared(raw), loops = q.length >= 3 && simpleLoops(q);
        if (!loops) {
          if (!holes.length) { if (emitContour(q)) regions++; return; }
          return inkLoop(raw, holes, ink);
        }
        const inks = loops.filter(l => !l.hole).map(l => ({points: l.points, holes: []}));
        const inside = (ring, hole) => {
          let best = 0, len = -1;
          hole.forEach((a, i) => { const b = hole[(i + 1) % hole.length], l = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2; if (l > len) { len = l; best = i; } });
          const a = hole[best], b = hole[(best + 1) % hole.length], x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
          let odd = false;
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const p = ring[i], r = ring[j];
            if ((p[1] > y) !== (r[1] > y) && x < r[0] + (y - r[1]) * (p[0] - r[0]) / (p[1] - r[1])) odd = !odd;
          }
          return odd;
        };
        // Each gap or hole belongs to the smallest ink loop around it (loops come largest first).
        for (const hole of [...loops.filter(l => l.hole).map(l => l.points), ...holes]) {
          const owner = inks.findLast(l => inside(l.points, hole)) || inks[0];
          owner?.holes.push(hole);
        }
        for (const loop of inks) inkLoop(loop.points, loop.holes, ink);
      }
      function inkLoop(outer, holes, ink) {
        setPolarity(ink);
        if (!holes.length) { if (contourOf(outer)) regions++; return; }
        const c = cutIns(outer, holes), q = prepared(c.ring);
        if (!c.failed.length && !(q.length >= 3 && simpleLoops(q))) { if (emitContour(q)) regions++; return; }
        const pieces = fracture(prepared(outer), holes.map(prepared));
        if (!pieces) throw Error("An artwork region has a cutout that cannot be encoded in Gerber.");
        for (const piece of pieces) if (contourOf(piece)) regions++;
        fractured++;
      }
      const onGrid = points => points.map(out).filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
      // Emit a closed, validated arced region contour, or return false so the caller falls back to inkRegion().
      function emitArcRegion(boundary, fn) {
        const plan = contourPlan(boundary, out, {heads: true, close: true, maxRadiusError: 1.5, maxOffset: limit, centerMap: centerOut, flattenTol, snapHead: 6, snapClose: 6});
        if (!planIsSimpleRegion(plan)) return false;
        regionAttr(fn); lines.push("G36*"); writePlan(plan); lines.push("G37*"); regions++;
        return true;
      }
      // A region of exact contours in one polarity, its holes joined to its outline by cut-ins, or false.
      function exactRegion(contour, holes, fn) {
        const boundary = holes.length ? globalThis.WaffleBoardShapeSources.cutInContours(contour, holes) : contour;
        if (!boundary) return false;
        return emitArcRegion(boundary, fn);
      }
      for (const f of features) {
        if (f.t !== "pour") continue;
        const startRegions = regions;
        const rings = WafflePCBPours.contourSegments(f, f.rings);
        if (f.cut) {
          const holes = rings.filter((_, r) => f.cut.has(r));
          setPolarity("D"); objects(f);
          if (!f.arcs || !exactRegion(rings[0], holes, f.fn)) {
            regionAttr(f.fn);
            const [outer, ...inner] = [rings[0], ...holes].map(ring => onGrid(WaffleBoardShape.flattenContour(ring)));
            inkRegion(outer, inner, "D");
          }
        }
        for (const [r, ring] of rings.entries()) {
          if (ring.length < 2 || f.cut && (r === 0 || f.cut.has(r))) continue;
          const ink = r === 0 ? "D" : "C";
          setPolarity(ink);
          objects(f);
          regionAttr(f.fn);
          if (ring.some(g => g.kind === "arc")) {
            if (!emitArcRegion(ring, f.fn)) inkRegion(onGrid(WaffleBoardShape.flattenContour(ring)), [], ink);
          } else inkRegion(ring.map(edge => out(edge.a)), [], ink);
        }
        plotted?.(f, regions > startRegions);
      }
      setPolarity("D");
      for (const f of features) {
        if (f.t === "pour") continue;
        const clear = f.polarity === "clear";
        setPolarity(clear ? "C" : "D");
        const startRegions = regions;
        if (f.t === "region" || f.t === "stroke" || f.t === "circle" || f.t === "flash" || f.t === "contour") objects(f);
        if (f.t === "region" && f.contour) {
          const holes = f.holeContours || (f.holes || []).map(r => r.map((a,i) => ({kind:"line",a,b:r[(i+1)%r.length]})));
          if (exactRegion(f.contour, holes, f.fn)) { plotted?.(f, true); continue; }
        }
        if (f.t === "region" && f.holes?.length) {
          regionAttr(f.fn);
          inkRegion(onGrid(f.points), f.holes.map(onGrid), clear ? "C" : "D");
        } else if (f.t === "region") { regionAttr(f.fn); inkRegion(f.points.map(out), [], clear ? "C" : "D"); }
        else if (f.t === "stroke") {
          // A stroke that plots to one point is a flash on the film, and counted as one.
          if ((f.arc ? arcStroke(f.arc, f.points, f.width, f.fn) : stroke(f.points, f.width, f.fn)) === "flash") flashes++;
          else draws++;
        }
        else if (f.t === "circle") {
          const s = out([f.c[0] + f.r, f.c[1]]), c = out(f.c);
          select(aperture("C," + strokeVal(f.width), f.fn));
          if (sameXY(s, c)) lines.push(xy(c) + "D02*", xy(c) + "D01*");
          else lines.push(xy(s) + "D02*", "G03" + xy(s) + "I" + (c[0] - s[0]) + "J" + (c[1] - s[1]) + "D01*", "G01*");
          draws++;
        } else if (f.aperture) {
          // An object of a component file, whose apertures the specification sets (gerber-components.js).
          select(aperture(f.aperture, f.fn));
          if (f.t === "contour") { drawContour(f.contour, true); draws++; } else { lines.push(xy(out(f.at)) + "D03*"); flashes++; }
        } else if (f.t === "flash") {
          const g = plotPad(f, o);
          if (!g) { plotted?.(f, false); continue; }
          select(padCode(g, f.fn));
          lines.push(xy(out(f.at)) + "D03*");
          flashes++;
        }
        plotted?.(f, f.t === "region" ? regions > startRegions : f.t !== "stroke" || f.points?.length > 0);
      }
      setPolarity("D");
    }
    regionAttr(null);
    objects(null);
    // File attributes (spec revision 2024.05 §5.6): the creation date is the
    // job date, so equal jobs give byte-identical files.
    header.push("G04 Waffle fabrication output: " + comment(layer.title) + "*",
      "G04 Board: " + comment(model.doc.name) + "*",
      ...(x2 ? [
        "%TF.GenerationSoftware,Waffle,Waffle," + x2Field(VERSION) + "*%",
        "%TF.CreationDate," + isoDate(o.date) + "*%",
        ...(layer.projectId ? ["%TF.ProjectId," + (x2Field(layer.projectId.Name) || "Board") + "," + x2Field(layer.projectId.GUID) + "," + x2Field(layer.projectId.Revision) + "*%"] : []),
        "%TF.SameCoordinates,Original*%",
        "%TF.FileFunction," + layer.fileFunction + "*%",
        "%TF.FilePolarity," + layer.polarity + "*%",
        "%TF.Part," + (model.panel ? "Array" : "Single") + "*%"
      ] : []),
      "%FSLAX" + ip + dp + "Y" + ip + dp + "*%",
      "%MO" + (o.units === "mm" ? "MM" : "IN") + "*%",
      "G04 Origin: " + originText(model, o) + "*",
      "%LPD*%", "G75*", "G01*");
    for (const [body, name] of macros) header.push("%AM" + name + "*\n" + body + "*%");
    let fn = null;
    for (const a of apertures.values()) {
      if (x2 && (a.fn || null) !== fn) { header.push(a.fn ? "%TA.AperFunction," + a.fn + "*%" : "%TD.AperFunction*%"); fn = a.fn || null; }
      header.push("%ADD" + a.code + a.def + "*%");
    }
    if (x2 && fn) header.push("%TD.AperFunction*%");
    return {content: [...header, ...lines, "M02*", ""].join("\n"), stats: {flashes, regions, draws, apertures: apertures.size, ...(fractured ? {fractured} : {})}};
  }

  // ---------------------------------------------------------------------------
  // Excellon NC drill writer. One file per drill pair in use (WaffleStackup
  // drillPairs: through, blind and buried spans), with plated and non-plated
  // holes in separate files, microvias and back-drills in their own files.
  // Headers carry the X2 attributes as "; #@! " comments (Gerber Layer Format
  // Specification revision 2024.05 §5.6.3 for the drill file functions, and
  // Ucamco's "X2 attributes in Excellon" convention).
  const preparedDrills = new WeakMap();
  function prepareDrills(model) {
    // A fresh analysis owns its drill hits. The groups live only as long as
    // that analysis, and are read by plans, reports and format-specific writers.
    preparedDrills.set(model, null);
    return model;
  }
  function drillGroups(model) {
    if (!preparedDrills.has(model)) return collectDrillGroups(model);
    const cached = preparedDrills.get(model);
    if (cached) return cached;
    const groups = Object.freeze(collectDrillGroups(model).map(g => Object.freeze({...g,
      hits:Object.freeze(g.hits), span:Object.freeze(g.span.slice()), stated:Object.freeze(g.stated.slice()), pair:Object.freeze(g.pair),
      region:g.region && Object.freeze({...g.region})})));
    preparedDrills.set(model,groups);
    return groups;
  }
  function collectDrillGroups(model) {
    const last = model.stack.length - 1, groups = new Map();
    // Holes in a region of another substack (flex) go to their own file: they
    // are drilled through that substack's layers only.
    const main = mainStackOf(model), regionOf = h => { const g = model.flex?.regionAt?.(h.at); return g && g.stack !== main ? g : null; };
    // A group is of one kind by the span its holes were drawn with. `stated`: the layers its file names, the first and last
    // of that span its region has.
    for (const h of model.drills) {
      const through = h.span[0] === 0 && h.span[1] === last, g = regionOf(h), span = h.plated || h.backdrill ? h.span : [0, last];
      const key = (h.backdrill ? "BackDrill-" + h.backdrill + "-" + h.span.join("-") : h.laser ? "Microvia-" + h.span.join("-") : !h.plated ? "NonPlated" : through ? "Plated" : "Plated-" + h.span.join("-")) + (g ? "@" + g.stack : "");
      if (!groups.has(key)) groups.set(key, {key, plated: h.plated, span, stated: h.stated ?? span, hits: [], backdrill: h.backdrill, laser: h.laser, region: g ? {stack: g.stack, name: g.stackName, copper: g.copper, layers: g.layers, thickness: g.thickness} : null});
      groups.get(key).hits.push(h);
    }
    // The layer stack's drill pair for each span (name, kind, defined).
    if (!groups.size) return [];
    const pairs = model.getDrillPairs?.() ?? drillPairsFor(model.doc,model.defs,model.physicalStack);
    for (const g of groups.values()) {
      const from = model.stack[g.stated[0]], to = model.stack[g.stated[1]], e = pairs.get(model.stack[g.span[0]] + "|" + model.stack[g.span[1]]), whole = g.stated.join() === g.span.join();
      const kind = g.span[0] === 0 && g.span[1] === last ? "through" : g.span[0] === 0 || g.span[1] === last ? "blind" : "buried";
      g.pair = {from, to, kind, name: whole && e?.name || WaffleLayers.name(from) + " - " + WaffleLayers.name(to), defined: e ? !!e.defined : kind === "through"};
    }
    // A substack's files sort with their kind: the key carries "@stack" after it.
    const order = k => (k = k.split("@")[0]) === "Plated" ? 0 : k === "NonPlated" ? 3 : k.startsWith("BackDrill") ? 2 : 1;
    return nameDrillFiles(model, [...groups.values()].sort((a, b) => order(a.key) - order(b.key) || a.span[0] - b.span[0] || a.span[1] - b.span[1] || !!a.region - !!b.region));
  }
  // What each group adds to the board's name in its drill file name. Two groups never get the same one:
  // substacks may share a name, and mechanical and laser vias of one span may both be filled.
  function nameDrillFiles(model, groups) {
    const seen = new Set();
    for (const g of groups) {
      const base = g.key.split("@")[0], kind = g.viaFill ? "ViaFill" : g.backdrill ? "BackDrill" : g.laser ? "Microvia" : base === "Plated" || base === "NonPlated" ? base : "Plated";
      const name = (kind === base ? kind : kind + "-" + shortLayer(model.stack[g.stated[0]]) + "-" + shortLayer(model.stack[g.stated[1]])) + (g.region ? "-" + baseName(g.region.name).replace(/\s+/g, "") : "");
      g.fileKind = kind; g.fileTag = name;
      for (let n = 2; seen.has(g.fileTag.toLowerCase()); n++) g.fileTag = name + "-" + n;
      seen.add(g.fileTag.toLowerCase());
    }
    return groups;
  }
  // Optional via-fill files (options.viaFill): a copy of the plugged or filled vias'
  // holes (IPC-4761 Type III-VII) per drill span, for the fabricator's fill program.
  const FILLED = /^(III|IV|V|VI|VII)/;
  function viaFillGroups(model) {
    const out = [];
    for (const g of drillGroups(model)) {
      if (!g.plated || g.backdrill) continue;
      const hits = g.hits.filter(h => h.via && h.ipc && FILLED.test(h.ipc));
      if (hits.length) out.push({...g, key: "ViaFill-" + g.key, hits, viaFill: true});
    }
    return nameDrillFiles(model, out);
  }
  const shortLayer = l => l === "Top" ? "TOP" : l === "Bottom" ? "BOT" : "IN" + WaffleLayers.index(l);
  // X2 file function of a drill file. Back-drills are non-plated blind drills
  // from the outer layer they start at.
  function drillFunction(model, group) {
    const n = model.stack.length, a = group.stated[0] + 1, b = group.stated[1] + 1;
    if (group.viaFill) return "Other,ViaFill," + a + "," + b;
    return group.backdrill ? "NonPlated," + (group.backdrill === "top" ? a + "," + b : b + "," + a) + ",Blind,Drill"
      : !group.plated ? "NonPlated," + a + "," + b + ",NPTH" : group.key.split("@")[0] === "Plated" ? "Plated," + a + "," + b + ",PTH" : "Plated," + a + "," + b + "," + (group.span[0] === 0 || group.span[1] === n - 1 ? "Blind" : "Buried") + (group.laser ? ",Drill" : "");
  }
  const maxStub = hits => {
    const vals = hits.map(h => h.stub).filter(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
    return vals.length ? Math.min(...vals) : 0;
  };
  // Tools are keyed on the printed size, so no two tools print alike. Files
  // with X2 drill functions keep vias apart from component holes; filled or
  // plugged vias (IPC-4761) get their own tool.
  function drillTools(group, o) {
    const metric = o.drillUnits === "mm", scale = metric ? 1 : 1 / 25.4;
    const places = metric ? 3 : 4, tools = [], tagged = !!group.backdrill || group.hits.some(h => h.ipc);
    for (const h of group.hits) {
      if (!Number.isFinite(h.d) || !(h.d > 0)) throw Error("A drill diameter is not a finite positive number.");
      const label = fixed(h.d * scale, places), via = tagged && !!h.via;
      if (label.includes("e") || label.includes("E") || !(Number(label) > 0)) throw Error("A drill diameter (" + trim(h.d, 6) + " mm) cannot be written as a drill size in " + o.drillUnits + ".");
      let tool = tools.find(t => t.label === label && t.ipc === h.ipc && t.via === via);
      if (!tool) { tool = {size: +label, label, hits: [], ipc: h.ipc, via}; tools.push(tool); }
      tool.hits.push(h);
    }
    tools.sort((x, y) => x.size - y.size || Number(y.via) - Number(x.via) || String(x.ipc || "").localeCompare(String(y.ipc || "")));
    tools.forEach((t, i) => {
      t.code = "T" + String(i + 1).padStart(2, "0");
      t.function = group.backdrill ? "BackDrill" : !group.plated ? "MechanicalDrill" : t.via ? "ViaDrill" + (t.ipc ? "," + t.ipc : "") : "ComponentDrill";
      const vias = t.hits.filter(h => h.via).length;
      t.use = group.backdrill ? "Back-drill " + [...new Set(t.hits.map(h => shortLayer(h.stop)))].join("/") + " stub " + trim(maxStub(t.hits), 3) : !group.plated ? (t.hits.every(h => h.use === "mousebite") ? "Mouse bite" : t.hits.every(h => h.use === "tooling") ? "Tooling" : "Mechanical")
        : vias === t.hits.length ? (group.laser ? "Microvia" : "Via") + (t.ipc ? " (IPC-4761 " + t.ipc + ")" : "") : vias ? "Via + component" : "Component";
    });
    return {tools, tagged, metric, scale};
  }
  function drillPointEncoder(model, o) {
    const metric = o.drillUnits === "mm", scale = metric ? 1 : 1 / 25.4;
    const origin = drillOriginFor(model, o);
    let coord;
    if (o.drillFormat === "decimal") {
      const places = metric ? 4 : 5;
      coord = v => {
        if (!Number.isFinite(v)) throw Error("A drill coordinate is not a finite number.");
        const s = trim(v * scale, places);
        if (s.includes("e") || s.includes("E")) throw Error("A drill coordinate exceeds the decimal drill format.");
        return s.includes(".") ? s : s + ".0";
      };
    } else {
      const [ip, dp] = o.drillFormat.split(":").map(Number), limit = 10 ** (ip + dp);
      coord = v => {
        const k = Math.round(v * scale * 10 ** dp);
        if (!Number.isFinite(k) || !(Math.abs(k) < limit)) throw Error("A drill coordinate exceeds the " + o.drillFormat + " format.");
        return (k < 0 ? "-" : "") + String(Math.abs(k)).padStart(ip + dp, "0");
      };
    }
    const locate = projectCam(origin, coord);
    return p => { const [x, y] = locate(p); return "X" + x + "Y" + y; };
  }
  function drill(model, group, o, prepared) {
    const {tools, tagged, metric} = prepared?.tools(group, o) ?? drillTools(group, o);
    const fnAttr = drillFunction(model, group), pair = group.pair;
    const point = drillPointEncoder(model, o);
    const lines = ["M48",
      ";DRILL file {Waffle " + VERSION + "} date " + isoDate(o.date),
      ";Board: " + comment(model.doc.name),
      ";FORMAT={" + (o.drillFormat === "decimal" ? "-:-" : o.drillFormat) + "/ absolute / " + (metric ? "metric" : "inch") + " / " + (o.drillFormat === "decimal" ? "decimal" : "keep zeros") + "}",
      ...(o.x2 !== false ? [
        "; #@! TF.CreationDate," + isoDate(o.date),
        "; #@! TF.GenerationSoftware,Waffle,Waffle," + x2Field(VERSION),
        "; #@! TF.FileFunction," + fnAttr,
        "; #@! TF.FilePolarity,Positive"
      ] : []),
      ...(group.region ? [";SUBSTACK=" + comment(group.region.name) + " (copper " + group.region.copper.join(", ") + ")"] : []),
      ";TYPE=" + (group.plated ? "PLATED" : "NON_PLATED"),
      ";LAYER_PAIR=" + model.stack[group.stated[0]] + " - " + model.stack[group.stated[1]],
      ...(pair && group.plated ? [";DRILL_PAIR=" + comment(pair.name) + " (" + pair.kind + (model.stackStored && !pair.defined ? ", not a drill pair of the layer stack" : "") + ")"] : []),
      ...(group.backdrill ? [";BACKDRILL=from " + group.backdrill + "; keep " + [...new Set(group.hits.map(h => h.stop))].join(", ") + "; max stub " + trim(maxStub(group.hits), 4) + " mm"] : []),
      ...(group.laser ? [";LASER=microvia"] : []),
      ...(group.viaFill ? [";VIA_FILL=plug or fill these holes (IPC-4761 " + [...new Set(group.hits.map(h => h.ipc))].sort().join(", ") + "); they are also in the drill file of their span"] : []),
      ";ORIGIN=" + originText(model, drillFrame(o))];
    if (o.drillFormat === "decimal") lines.push(metric ? "METRIC" : "INCH");
    else {
      const [ip, dp] = o.drillFormat.split(":").map(Number);
      lines.push(";FILE_FORMAT=" + o.drillFormat, (metric ? "METRIC" : "INCH") + ",LZ," + "0".repeat(ip) + "." + "0".repeat(dp));
    }
    for (const t of tools) {
      if (tagged && o.x2 !== false) lines.push("; #@! TA.AperFunction," + t.function);
      lines.push(t.code + "C" + t.label);
    }
    lines.push("%", "G90", "G05");
    for (const t of tools) {
      lines.push(t.code);
      const hits = t.hits.slice().sort((a, b) => b.at[1] - a.at[1] || a.at[0] - b.at[0]);
      for (const h of hits) {
        if (h.endpoints) {
          const a = point(h.endpoints[0]), b = point(h.endpoints[1]);
          lines.push(a === b ? a : a + "G85" + b);
        } else lines.push(point(h.at));
      }
    }
    lines.push("T0", "M30", "");
    return {content: lines.join("\n"), stats: {tools: tools.length, hits: group.hits.length}, tools: tools.map(t => ({code: t.code, size: t.size, hits: t.hits.length}))};
  }
  // Drill files in plan order with their names, as plan() lists them.
  function drillFileName(model, g, o) {
    return {name: stemOf(model, o) + "-" + g.fileTag + ".TXT", kind: g.fileKind, base: g.key.split("@")[0]};
  }

  // ---------------------------------------------------------------------------
  // Drill drawing (Gerber, X2 file function Drillmap): a symbol per tool at
  // every hit, the board profile and a drill table under the board. Symbols
  // are geometric shapes, then letters, in tool order across all drill files.
  const SYMBOL_NAMES = ["cross", "x", "circle", "square", "triangle", "diamond", "hexagon", "circle with cross", "square with x",
    "inverted triangle", "diamond with cross", "circle with x", "star", "square with cross", "hexagon with x"];
  const symbolName = i => i < SYMBOL_NAMES.length ? SYMBOL_NAMES[i] : "letter " + symbolLetter(i);
  const symbolLetter = i => { let k = i - SYMBOL_NAMES.length, s = ""; do { s = String.fromCharCode(65 + k % 26) + s; k = Math.floor(k / 26) - 1; } while (k >= 0); return s; };
  function symbolFeatures(i, at, r, width) {
    const [x, y] = at, out = [], line = pts => out.push({t: "stroke", points: pts.map(p => [x + p[0] * r, y + p[1] * r]), width});
    const ngon = (n, start) => { const pts = []; for (let k = 0; k <= n; k++) { const a = (start + 360 * k / n) * Math.PI / 180; pts.push([Math.cos(a), -Math.sin(a)]); } return pts; };
    const cross = () => { line([[-1, 0], [1, 0]]); line([[0, -1], [0, 1]]); };
    const ex = (k = .72) => { line([[-k, -k], [k, k]]); line([[-k, k], [k, -k]]); };
    const circle = () => out.push({t: "circle", c: [x, y], r, width});
    const square = (k = .8) => line([[-k, -k], [k, -k], [k, k], [-k, k], [-k, -k]]);
    switch (i) {
      case 0: cross(); break;
      case 1: ex(); break;
      case 2: circle(); break;
      case 3: square(); break;
      case 4: line(ngon(3, 90)); break;
      case 5: line(ngon(4, 90)); break;
      case 6: line(ngon(6, 0)); break;
      case 7: circle(); cross(); break;
      case 8: square(); ex(.8); break;
      case 9: line(ngon(3, 270)); break;
      case 10: line(ngon(4, 90)); cross(); break;
      case 11: circle(); ex(); break;
      case 12: cross(); ex(); break;
      case 13: square(); cross(); break;
      case 14: line(ngon(6, 0)); ex(.7); break;
      default: {
        const t = strokeText(symbolLetter(i), [x, y + r * .6], 0, r * 1.2, "center", false);
        for (const s of t.strokes) out.push({t: "stroke", points: s, width});
      }
    }
    return out;
  }
  function drillTable(model, o, prepared) {
    const metric = o.drillUnits === "mm", scale = metric ? 1 : 1 / 25.4, places = metric ? 3 : 4;
    const point = drillPointEncoder(model, o);
    const hasSlot = h => Boolean(h.endpoints && point(h.endpoints[0]) !== point(h.endpoints[1]));
    const rows = [];
    let n = 0;
    for (const g of drillGroups(model)) {
      const file = drillFileName(model, g, o).name, {tools} = prepared?.tools(g, o) ?? drillTools(g, o);
      for (const t of tools) {
        if (!t.hits.some(hasSlot)) {
          rows.push({symbol: n++, group: g, tool: t, file, hits: t.hits, sizeLabel: t.label, slot: 0});
          continue;
        }
        const bySlot = new Map();
        for (const h of t.hits) {
          const sl = hasSlot(h) ? Math.hypot(h.endpoints[1][0] - h.endpoints[0][0], h.endpoints[1][1] - h.endpoints[0][1]) + h.d : 0;
          const rawLabel = sl > 0 ? fixed(sl * scale, places) : "";
          const slotLabel = rawLabel && +rawLabel > +t.label ? rawLabel : "";
          if (!bySlot.has(slotLabel)) bySlot.set(slotLabel, {slot: slotLabel ? +slotLabel : 0, slotLabel, hits: []});
          bySlot.get(slotLabel).hits.push(h);
        }
        for (const p of [...bySlot.values()].sort((a, b) => a.slot - b.slot)) {
          rows.push({symbol: n++, group: g, tool: t, file, hits: p.hits, sizeLabel: p.slotLabel ? t.label + " x " + p.slotLabel + " slot" : t.label, slot: p.slot});
        }
      }
    }
    return rows;
  }
  // Altium plot symbols use a common quarter-grid. The radius is 40% of the
  // Gerber symbol size and the pen is 10%, except for the round symbol.
  const drillGlyphs = [
    [[-2,-2],[-2,2],[2,2],[2,-2]], null, [[0,-2],[-2,2],[2,2]],
    [[0,-2],[1,-1],[2,-1],[1,0],[2,1],[1,1],[0,2],[-1,1],[-2,1],[-1,0],[-2,-1],[-1,-1]],
    [[-2,-2],[-1,0],[-2,2],[0,1],[2,2],[1,0],[2,-2],[0,-1]],
    [[-1,-1],[-1,-2],[1,-2],[1,-1],[2,-1],[2,1],[1,1],[1,2],[-1,2],[-1,1],[-2,1],[-2,-1]],
    [[-2,-2],[-1,-2],[0,-1],[1,-2],[2,-2],[2,-1],[1,0],[2,1],[2,2],[1,2],[0,1],[-1,2],[-2,2],[-2,1],[-1,0],[-2,-1]],
    [[-2,0],[0,2],[2,0],[0,-2]]
  ];
  function sourceDrillLayout(model) {
    const tools = model.doc.sourceDrillDrawing?.tools;
    if (!Array.isArray(tools) || !tools.length || model.placedDrillTable) return null;
    const base = d => (d.sourceName || "").split(/[\\/]/).pop().toLowerCase();
    const name = base(model.doc), boards = model.project.documents.filter(d => d.kind === "pcb");
    const plots = (Array.isArray(model.project.sourceDrillPlots) ? model.project.sourceDrillPlots : [])
      .filter(p => p && (p.board ? p.board === name : boards.length === 1));
    if (plots.length && boards.filter(b => base(b) === name).length !== 1) return null;
    // Altium's default Gerber mark is 50 mil. DRILLSYMBOLSIZE in Board6 is a
    // PCB display preference and can differ from both the default and the job.
    const size = Object.hasOwn(model,"sourceDrillSize") ? model.sourceDrillSize : plots.length ? plots[0].size : 1.27;
    if (!(Number.isFinite(size) && size > 0 && size <= 0x7fffffff * .00000254) || plots.some(p => p.size !== size)) return null;
    const counts = new Map();
    let plottedTools = 0;
    for (const h of model.drills) {
      const t = Number.isInteger(h.sourceDrillTool) && tools[h.sourceDrillTool];
      // Tool dimensions in the manager are rounded to thousandths of a mil.
      // A reassigned, newly added or changed hole uses the native drawing.
      if (!t || !Number.isFinite(t.diameter) || !(t.diameter > 0) || !Number.isFinite(t.slot) || !Number.isFinite(h.slotLength) ||
          Math.abs(t.diameter - h.d) > .0000254 || Math.abs(t.slot - h.slotLength) > .0000254 ||
          (t.slotted && !(t.slot > t.diameter)) || t.plated !== h.plated || h.backdrill || h.span[0] !== 0 || h.span[1] !== model.stack.length-1) return null;
      const n = (counts.get(t) || 0) + 1;
      if (!Number.isSafeInteger(t.hits) || n > t.hits) return null;  // copies retained the old tool reference
      counts.set(t, n);
      if (t.mark === null) continue;
      if (!Number.isInteger(t.mark) || !(t.mark >= 0 && t.mark < drillGlyphs.length || t.mark >= 15 && t.mark < 41)) return null;
      if (n === 1) plottedTools++;
    }
    return plottedTools ? {size, tools, count: plottedTools} : null;
  }
  function importedDrillGlyph(mark, at, size) {
    const width = size / 10;
    if (mark === 1) return [{t: "circle", c: at, r: size * .4, width: size * 2 / 15}];
    if (mark >= 15) {
      const letter = String.fromCharCode(65 + mark - 15);
      return strokeText(letter, at, 0, size, "left").strokes.map(points => ({t: "stroke", points, width}));
    }
    const vertices = drillGlyphs[mark], scale = size / 5;
    const points = vertices.map(([x,y]) => [at[0] + x * scale, at[1] - y * scale]);
    return [{t: "stroke", points: [...points, points[0]], width}];
  }
  function drillMapLayer(model, o, source = sourceDrillLayout(model), prepared) {
    if (source) {
      const features = [...(model.layers.get("Drill drawing") || [])];
      for (const h of model.drills) {
        const mark = source.tools[h.sourceDrillTool].mark;
        if (mark !== null) features.push(...importedDrillGlyph(mark, h.at, source.size));
      }
      return {key: "drillmap", ext: "GD1", title: "Drill Drawing", group: "Drill drawing", fileFunction: "Drillmap", polarity: "Positive", features, count: source.count};
    }
    const rows = drillTable(model, o, prepared), features = [], unit = o.drillUnits === "mm" ? "mm" : "in";
    const b = model.extents || [0, 0, 0, 0], R = .5, W = .1;
    for (const row of rows) for (const h of row.hits || row.tool.hits) {
      features.push(...symbolFeatures(row.symbol, h.at, R, W));
      if (row.slot > 0 && h.endpoints) features.push({t: "stroke", points: h.endpoints, width: W});
    }
    if (model.boardShape) {
      for (const c of WaffleBoardShape.profileContours(model.boardShape)) for (const g of c) {
        features.push(g.kind === "arc" ? {t:"stroke", width:.1, arc:g} : {t:"stroke", width:.1, points:[g.a,g.b]});
      }
    } else if (model.outline.length) features.push({t: "stroke", points: [...model.outline, model.outline[0]], width: .1});
    // Drill table under the board (the model is Y down).
    const size = 1, pitch = 1.9, gap = 2 * size, x0 = b[0], y0 = b[3] + 5;
    const head = ["SYMBOL", "HITS", "SIZE (" + unit.toUpperCase() + ")", "PLATED", "USE", "LAYER PAIR", "FILE"];
    const cells = rows.map(r => ["", String((r.hits || r.tool.hits).length), r.sizeLabel || r.tool.label, r.group.plated ? "YES" : "NO", r.tool.use, r.group.pair ? r.group.pair.name : "", r.file]);
    const total = rows.reduce((s, r) => s + (r.hits || r.tool.hits).length, 0);
    const toolCount = new Set(rows.map(r => r.group.key + "|" + r.tool.code)).size;
    const widths = head.map((h, c) => Math.max(c === 0 ? 4 : 0, Array.from(h).length, ...cells.map(r => Array.from(r[c]).length)) * size);
    const xs = []; let x = x0;
    for (const w of widths) { xs.push(x); x += w + gap; }
    const right = x - gap;
    const put = (text, at) => { const t = strokeText(text, at, 0, size, "left", false); for (const s of t.strokes) features.push({t: "stroke", points: s, width: .12}); };
    put("DRILL TABLE - " + model.doc.name, [x0, y0]);
    let y = y0 + pitch * 1.4;
    head.forEach((h, c) => put(h, [xs[c], y]));
    features.push({t: "stroke", points: [[x0, y + .5], [right, y + .5]], width: .1});
    for (let k = 0; k < rows.length; k++) {
      y += pitch;
      features.push(...symbolFeatures(rows[k].symbol, [xs[0] + 2 * size, y - size / 2], R, W));
      cells[k].forEach((v, c) => { if (c) put(v, [xs[c], y]); });
    }
    features.push({t: "stroke", points: [[x0, y + .5], [right, y + .5]], width: .1});
    put("TOTAL " + total + " HOLE" + (total === 1 ? "" : "S") + " IN " + toolCount + " TOOL" + (toolCount === 1 ? "" : "S"), [x0, y + pitch]);
    return {key: "drillmap", ext: "GD1", title: "Drill Drawing", group: "Drill drawing", fileFunction: "Drillmap", polarity: "Positive", features, count: rows.length};
  }

  // Drill report (text): every drill file with its X2 function, layer pair
  // and tools, the smallest hole and the aspect ratio from the layer stack.
  function drillReport(model, p, prepared) {
    const o = p.options, unit = o.drillUnits === "mm" ? "mm" : "in", rows = drillTable(model, o, prepared), last = model.stack.length - 1;
    const S = globalThis.WaffleStackup;
    let thickness = null;
    try { thickness = S?.thickness?.(model.doc, model.defs, model.physicalStack) ?? null; } catch { thickness = null; }
    // The copper a span starts and ends on, {z, thickness}: in a region of another substack, the first and
    // last of the span's layers that substack has.
    const ends = g => {
      if (!g.region) return [g.span[0], g.span[1]].map(i => layerInfoOf(model, model.stack[i]));
      const keys = model.stack.slice(g.span[0], g.span[1] + 1), rows = g.region.layers.filter(l => keys.includes(l.key)).map(l => ({z: l.z0, thickness: l.thickness}));
      return [rows[0], rows.at(-1)];
    };
    const depth = g => {
      if (g.stated[0] === g.stated[1]) return g.region?.thickness > 0 ? g.region.thickness : null;
      const [a, b] = ends(g);
      return a && b && Number.isFinite(a.z) && Number.isFinite(b.z) && b.z + (b.thickness || 0) > a.z ? b.z + (b.thickness || 0) - a.z : null;
    };
    const dielectric = g => {
      if (g.stated[0] === g.stated[1]) return null;
      const [a, b] = ends(g);
      if (!a || !b || !Number.isFinite(a.z) || !Number.isFinite(b.z)) return depth(g);
      const d = b.z - a.z - (a.thickness || 0);
      return d > 0 ? d : null;
    };
    const L = ["Drill report for " + model.doc.name, "Generated by Waffle " + VERSION + " on " + isoDate(o.date), "",
      "Units: " + (unit === "mm" ? "millimetres" : "inches") + ". Coordinates: " + originText(model, drillFrame(o), 2) + ", viewed from the top, Y up.",
      "Copper layers (top to bottom): " + model.stack.map((l, i) => "L" + (i + 1) + " " + WaffleLayers.name(l)).join(", ") + ".",
      ...(thickness > 0 ? ["Board thickness: " + trim(thickness, 3) + " mm (layer stack)."] : []),
      ...[...new Map((model.flex?.resolved?.regions || []).filter(g => g.stack !== mainStackOf(model)).map(g => [g.stack, "Thickness in " + g.stackName + ": " + trim(g.thickness, 3) + " mm."])).values()], ""];
    const groups = [...new Set(rows.map(r => r.group))];
    const sourceDrill = p.sourceDrill === undefined ? sourceDrillLayout(model) : p.sourceDrill;
    const drawingSymbol = r => {
      if (!sourceDrill) return symbolName(r.symbol);
      return [...new Set((r.hits || r.tool.hits).map(h => {
        const mark = sourceDrill.tools[h.sourceDrillTool].mark;
        return mark === null ? "unmarked" : mark >= 15 ? "letter " + String.fromCharCode(65 + mark - 15) : "Altium symbol " + mark;
      }))].join(", ");
    };
    for (const g of groups) {
      const mine = rows.filter(r => r.group === g), hits = mine.reduce((s, r) => s + (r.hits || r.tool.hits).length, 0), smallest = Math.min(...mine.map(r => r.tool.size));
      const toolCount = new Set(mine.map(r => r.tool.code)).size;
      const sizeW = Math.max(12, ...mine.map(r => (r.sizeLabel || r.tool.label).length + 2));
      L.push("File: " + mine[0].file, "  X2 file function: " + drillFunction(model, g),
        "  Layer pair: L" + (g.stated[0] + 1) + "-L" + (g.stated[1] + 1) + " " + (g.pair?.name || "") + " (" + (g.backdrill ? "back-drill from " + g.backdrill : g.laser ? "microvia" : g.pair?.kind || "") + ")" +
          (g.plated && model.stackStored && g.pair && !g.pair.defined ? " - not a drill pair of the layer stack" : "") + (g.region ? " in " + g.region.name : ""),
        "  " + "Tool".padEnd(6) + ("Size (" + unit + ")").padEnd(sizeW) + "Hits".padEnd(7) + "Plated".padEnd(8) + "Use".padEnd(26) + "Symbol");
      for (const r of mine) L.push("  " + r.tool.code.padEnd(6) + (r.sizeLabel || r.tool.label).padEnd(sizeW) + String((r.hits || r.tool.hits).length).padEnd(7) + (g.plated ? "yes" : "no").padEnd(8) + r.tool.use.padEnd(26) + drawingSymbol(r));
      // Laser microvias: IPC-2226 aspect ratio is the dielectric depth over the hole.
      const d = g.laser ? dielectric(g) : g.plated ? (g.span[0] === 0 && g.span[1] === last && (g.region?.thickness || thickness) > 0 ? g.region?.thickness || thickness : depth(g)) : null, hole = unit === "mm" ? smallest : smallest * 25.4;
      L.push("  " + toolCount + " tool" + (toolCount === 1 ? "" : "s") + ", " + hits + " hit" + (hits === 1 ? "" : "s") + "; smallest " + trim(smallest, 4) + " " + unit +
        (d > 0 && hole > 0 ? "; aspect ratio " + trim(d / hole, 2) + ":1 over " + trim(d, 3) + " mm" + (g.laser ? " of dielectric" : "") : "") + ".", "");
    }
    const total = rows.reduce((s, r) => s + (r.hits || r.tool.hits).length, 0);
    const totalTools = new Set(rows.map(r => r.group.key + "|" + r.tool.code)).size;
    L.push("Total: " + groups.length + " drill file" + (groups.length === 1 ? "" : "s") + ", " + totalTools + " tool" + (totalTools === 1 ? "" : "s") + ", " + total + " hole" + (total === 1 ? "" : "s") + ".");
    if (model.hdi?.length) L.push("", "HDI and via construction:", ...model.hdi.map(n => "  - " + n));
    const issues = (model.layerIssues || []).filter(i => i.kind === "drillPair");
    if (issues.length) { L.push("", "Drill pairs to check:"); for (const i of issues) L.push("  - " + i.count + " hole" + (i.count === 1 ? "" : "s") + " from " + WaffleLayers.name(i.from) + " to " + WaffleLayers.name(i.to) + " (not a drill pair of the layer stack)"); }
    return L.join("\r\n") + "\r\n";
  }

  // ---------------------------------------------------------------------------
  // Pick and place (Altium CSV layout).
  function csvCell(v) {
    let s = String(v ?? "");
    // Keep spreadsheets from evaluating text as a formula (plain numbers pass).
    if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return "\"" + s.replace(/"/g, "\"\"") + "\"";
  }
  function pickPlace(model, o, prepared) {
    const P = WafflePickAndPlace, camOrigin = originFor(model, o);
    const computed = P.computePlacements(model, {...o, originPoint: camOrigin, projectCam: projectCam(camOrigin)}, prepared?.placements(model));
    return P.formatCsv(model, o, computed, {comment, originText: originText(model, o, 1)});
  }

  // ---------------------------------------------------------------------------
  // Assembly drawings (SVG, millimetres). The bottom view is mirrored so it
  // shows the board as seen from the bottom side.
  function assembly(model, side, o, exactPaths) {
    const dateText=o.dateText ?? isoDate(o.date).slice(0,10);
    const bottom = side === "Bottom", b = model.extents || [0, 0, 10, 10], margin = 5, title = 9;
    const W = b[2] - b[0] + 2 * margin, H = b[3] - b[1] + 2 * margin + title;
    // Drawings print to fit a landscape page: a whole-number scale keeps
    // dimensions measurable, and the title states it.
    const scale = Math.max(1, Math.min(10, Math.floor(250 / W)));
    const heading = model.doc.name + " — " + (bottom ? "Bottom assembly (viewed from bottom, mirrored)" : "Top assembly") +
      (model.project?.variantApplied ? " · Variant " + model.project.variantApplied.name : "");
    const headingSize = Math.min(2.2, (W - 2 * margin) / (Array.from(heading).length * .6));
    const X = x => bottom ? b[0] + b[2] - x : x;
    const S = globalThis.WaffleBoardShape, place = p => [X(p[0]) - b[0] + margin, p[1] - b[1] + margin];
    const pt = p => place(p).map(v => trim(v, 4)).join(",");
    const poly = (pts, closed) => (closed ? "<polygon" : "<polyline") + " points=\"" + pts.map(pt).join(" ") + "\"";
    function curvePath(contours, closed) {
      const view = contours.map(contour => S.placeContour(contour, place, 0, bottom));
      const d = view.map(contour => S.svgPath(contour) + (closed ? "Z" : "")).join("");
      exactPaths?.set(d, {contours:view, closed});
      return "<path d=\"" + d + "\"";
    }
    const svg = ["<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + trim(W * scale, 3) + "mm\" height=\"" + trim(H * scale, 3) + "mm\" viewBox=\"0 0 " + trim(W, 3) + " " + trim(H, 3) + "\">",
      "<title>" + xml(model.doc.name + " — " + side.toLowerCase() + " assembly") + "</title>",
      "<rect width=\"100%\" height=\"100%\" fill=\"#ffffff\"/>"];
    if (model.outline.length) {
      const shape = model.boardShape, outline = shape ? curvePath(S.profileContours(shape), true) + ' fill-rule="evenodd"' : poly(model.outline, true);
      svg.push("<g id=\"board-outline\" fill=\"#f4f4f2\" stroke=\"#000000\" stroke-width=\"0.2\" stroke-linejoin=\"round\">" + outline + "/></g>");
    }
    const pads = [], bodies = [], labels = [];
    let count = 0;
    for (const {item, fp, side: s} of model.parts) {
      if (s !== side) continue;
      count++;
      const shapes = [], {at,turn,mirror} = WaffleGeometryCurves.artworkFrame(item);
      for (const sh of fp.shapes || []) {
        const l = WaffleLayers.shapeLayer(item, sh);
        if (sh.kind === "text" || sh.kind === "label") continue;
        if (!/^Mechanical/.test(l) && l !== WaffleLayers.overlay(item)) continue;
        const ink = /^Mechanical/.test(l) ? "#000000" : "#6b6b6b", width = /^Mechanical/.test(l) ? .15 : .1;
        if (sh.kind === "circle") {
          const [x,y] = place(at([sh.x, sh.y]));
          shapes.push("<circle cx=\"" + trim(x, 4) + "\" cy=\"" + trim(y, 4) + "\" r=\"" + trim(sh.r, 4) + "\" fill=\"" + (sh.fill ? ink : "none") + "\" stroke=\"" + ink + "\" stroke-width=\"" + width + "\"/>");
          continue;
        }
        const pts = (sh.points || []).map(at);
        if (pts.length < 2) continue;
        const closed = sh.closed || sh.fill;
        const arc = S && A.pathArc(sh), drawing = arc ? curvePath([S.placeContour([arc], at, turn, mirror)], closed) : poly(pts, closed);
        shapes.push(drawing + " fill=\"" + (sh.fill && /^Mechanical/.test(l) ? "#e2e2de" : sh.fill ? ink : "none") + "\" stroke=\"" + ink + "\" stroke-width=\"" + width + "\"/>");
      }
      const padPts = [];
      for (const p of fp.pads || []) {
        if (p.kind === "via" || p.thermalVia === true) continue;
        const land=L.geometry(p,side);
        if(!land)continue;
        const outline=placeOutline(M.placedProfile(land,item),L.place(land,item).at);
        padPts.push(...outline);
        pads.push(poly(outline, true) + "/>");
      }
      const body = (fp.shapes || []).filter(sh => /^Mechanical/.test(WaffleLayers.shapeLayer(item, sh)) && sh.kind !== "text");
      const bodyPts = [];
      for (const sh of body.length ? body : (fp.shapes || []).filter(sh => WaffleLayers.shapeLayer(item, sh) === WaffleLayers.overlay(item) && sh.kind !== "text")) {
        if (sh.kind === "circle") bodyPts.push(at([sh.x - sh.r, sh.y - sh.r]), at([sh.x + sh.r, sh.y + sh.r]));
        else for (const p of sh.points || []) bodyPts.push(at(p));
      }
      const box = A.bounds(bodyPts.length ? bodyPts : padPts) || [item.x - .5, item.y - .5, item.x + .5, item.y + .5];
      if (!shapes.length) shapes.push(poly([[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]], true) + " fill=\"none\" stroke=\"#000000\" stroke-width=\"0.15\" stroke-dasharray=\"0.5 0.3\"/>");
      bodies.push(...shapes);
      // Not fitted (DNP or the variant): a red cross over the body, as Altium draws it.
      if (model.dnp?.has(item)) bodies.push(poly([[box[0], box[1]], [box[2], box[3]]], false) + " fill=\"none\" stroke=\"#d0281e\" stroke-width=\"0.15\"/>",
        poly([[box[2], box[1]], [box[0], box[3]]], false) + " fill=\"none\" stroke=\"#d0281e\" stroke-width=\"0.15\"/>");
      const bw = box[2] - box[0], bh = box[3] - box[1], vertical = bh > bw * 1.2;
      const along = vertical ? bh : bw, across = vertical ? bw : bh, len = Math.max(1, Array.from(item.ref || "").length);
      const size = Math.max(.35, Math.min(1.6, along / (len * .62), across * .7));
      const cx = trim(X((box[0] + box[2]) / 2) - b[0] + margin, 4), cy = trim((box[1] + box[3]) / 2 - b[1] + margin, 4);
      labels.push("<text x=\"" + cx + "\" y=\"" + cy + "\" font-size=\"" + trim(size, 3) + "\"" + (vertical ? " transform=\"rotate(-90 " + cx + " " + cy + ")\"" : "") + ">" + xml(item.ref || "") + "</text>");
    }
    // One text a group: a panel has more pads than a call takes arguments.
    const rows = list => list.length ? [list.join("\n")] : [];
    svg.push("<g id=\"pads\" fill=\"#c9c9c4\" stroke=\"none\">", ...rows(pads), "</g>",
      "<g id=\"components\" stroke-linejoin=\"round\" stroke-linecap=\"round\">", ...rows(bodies), "</g>",
      "<g id=\"designators\" fill=\"#1d4ed8\" font-family=\"Helvetica, Arial, sans-serif\" font-weight=\"600\" text-anchor=\"middle\" dominant-baseline=\"central\">", ...rows(labels), "</g>");
    const ty = H - title + 3.5;
    svg.push("<g id=\"title\" fill=\"#000000\" font-family=\"Helvetica, Arial, sans-serif\">",
      "<text x=\"" + margin + "\" y=\"" + trim(ty, 3) + "\" font-size=\"" + trim(headingSize, 3) + "\" font-weight=\"600\">" + xml(heading) + "</text>",
      "<text x=\"" + margin + "\" y=\"" + trim(ty + 3.2, 3) + "\" font-size=\"" + trim(Math.min(1.6, headingSize * .75), 3) + "\" fill=\"#444444\">" + count + " component" + (count === 1 ? "" : "s") + " · Scale " + scale + ":1" + (dateText ? " · " + xml(dateText) : "") + " · Waffle " + VERSION + "</text>",
      "</g>", "</svg>", "");
    return {content: svg.join("\n"), stats: {components: count}};
  }

  // ---------------------------------------------------------------------------
  // File plan and generation.
  // An output job owns these facts for its captured models. Standalone writers
  // can still build them directly from their caller's current model and options.
  function createPreparation() {
    const catalogues = new WeakMap(), drillLayouts = new WeakMap(), toolTables = new WeakMap(), placements = new WeakMap();
    const boards = new WeakMap();
    let layout, flattened;
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const variantOf = (project, variant) => globalThis.WaffleVariants ? WaffleVariants.current(project, variant)?.id : variant;
    const provenanceOf = ({provenance}) => Array.isArray(provenance) && !provenance.length ? undefined : provenance;
    const panelKey = (project, selected, {variant, date}) => typeof selected === "string" && (variant == null || typeof variant === "string") ?
      [project, selected, variantOf(project, variant), date.toISOString().slice(0, 10)] : null;
    function panelInputs(project, selected, options) {
      if (provenanceOf(options)) return;
      const key = panelKey(project, selected, options);
      if (!key) return;
      if (!layout || !same(layout.key, key)) layout = {key, value: WafflePanel.prepare(project, selected, {variant:options.variant,date:options.date})};
      return layout.value;
    }
    return {
      board(project, doc, options, sourceOf) {
        const key = [project, variantOf(project, options.variant), options.strictLayers === true,
          options.omitUnconnectedMidLayerPads === true, provenanceOf(options)];
        let entries = boards.get(doc);
        if (!entries) boards.set(doc, entries = []);
        const found = entries.find(entry => same(entry.key, key));
        if (found) return found.value;
        const trace = sourceOf?.(doc, project.library);
        const fm = WaffleFabOutputs.analyse(project, doc, trace ? {...options,featureSource:trace.featureSource} : options);
        const value = {fm, trace};
        entries.push({key, value});
        return value;
      },
      panelInputs,
      panel(project, selected, options, sourceOf) {
        const inputs = panelKey(project, selected, options), key = inputs && [...inputs, options.omitUnconnectedMidLayerPads === true, provenanceOf(options)];
        if (key && flattened && same(flattened.key, key)) return flattened.value;
        const fm = WafflePanel.analyse(project, selected, options, panelInputs(project, selected, options));
        const value = {fm, trace:sourceOf?.(fm)};
        if (key) flattened = {key, value};
        return value;
      },
      catalogue(model) {
        if (!catalogues.has(model)) catalogues.set(model, gerberLayers(model));
        return catalogues.get(model);
      },
      drillLayout(model) {
        if (!drillLayouts.has(model)) drillLayouts.set(model, sourceDrillLayout(model));
        return drillLayouts.get(model);
      },
      tools(group, options) {
        let units = toolTables.get(group);
        if (!units) toolTables.set(group, units = new Map());
        const metric = options.drillUnits === "mm";
        if (!units.has(metric)) units.set(metric, drillTools(group, options));
        return units.get(metric);
      },
      placements(model) {
        if (!placements.has(model)) placements.set(model, WafflePickAndPlace.fittedPlacements(model));
        return placements.get(model);
      }
    };
  }
  function plan(model, options, catalogue, prepared) {
    const o = settle(options), board = stemOf(model, o), files = [];
    for (const l of catalogue ?? prepared?.catalogue(model) ?? gerberLayers(model)) {
      const enabled = o.layers[l.ext] ?? (plotByDefault(l) || !!(l.cover && o.coverlayMask));
      if (enabled) files.push({name: board + "." + l.ext, kind: "gerber", layer: l, title: l.title + " (" + l.ext + ")"});
    }
    for (const g of drillGroups(model)) {
      const {name, kind, base} = drillFileName(model, g, o);
      const what = g.backdrill ? "Back-drill from " + g.backdrill : g.laser ? "Microvia laser drill" : (g.plated ? "Plated" : "Non-plated") + " drill";
      files.push({name, kind: "drill", group: g, title: what + (g.region ? " in " + g.region.name : "") + (kind !== base ? " (" + model.stack[g.stated[0]] + " – " + model.stack[g.stated[1]] + ")" : "") + " · " + g.hits.length + " hit" + (g.hits.length === 1 ? "" : "s")});
    }
    if (o.viaFill) for (const g of viaFillGroups(model)) files.push({name: drillFileName(model, g, o).name, kind: "drill", group: g, title: "Via fill (IPC-4761 plugged or filled vias, " + model.stack[g.stated[0]] + " – " + model.stack[g.stated[1]] + ") · " + g.hits.length + " hit" + (g.hits.length === 1 ? "" : "s")});
    const sourceDrill = o.drillDrawing || o.drillReport ?
      (prepared ? prepared.drillLayout(model) : sourceDrillLayout(model)) : null;
    if (model.drills.length && o.drillDrawing) files.push({name: board + ".GD1", kind: "drillmap", title: sourceDrill ? "Drill drawing (source tool symbols)" : "Drill drawing (symbols and drill table)"});
    if (model.drills.length && o.drillReport) files.push({name: board + "-DrillReport.txt", kind: "drillreport", title: "Drill report (tools, layer pairs, aspect ratios)"});
    if (o.pnp) files.push(o.pnpStyle === "jlc" ? {name: "CPL-" + board + ".csv", kind: "pnp", title: "Pick and place (JLCPCB CPL, mm)"}
      : o.pnpStyle === "macrofab" ? {name: board + "-MacroFab-XYRS.csv", kind: "pnp", title: "Pick and place (MacroFab, " + o.pnpUnits + ")"}
      : o.pnpStyle === "eurocircuits" ? {name: board + "-Eurocircuits-CPL.csv", kind: "pnp", title: "Pick and place (Eurocircuits CPL, mm)"}
      : {name: "Pick Place for " + board + ".csv", kind: "pnp", title: "Pick and place (" + o.pnpUnits + ")"});
    if (o.assemblyTop) files.push({name: board + "-Assembly-Top.svg", kind: "assembly", side: "Top", title: "Top assembly drawing"});
    if (o.assemblyBottom && model.parts.some(p => p.side === "Bottom")) files.push({name: board + "-Assembly-Bottom.svg", kind: "assembly", side: "Bottom", title: "Bottom assembly drawing"});
    const extraWarnings = o.pnp ? [...WafflePickAndPlace.resolveProjectSettings(model, o).notes] : [];
    if (o.x3 && !o.x2) {
      extraWarnings.push("The component files were left out: this output writes Gerber without attributes, and they hold nothing else.");
    } else if (o.x3) {
      const fitted = prepared?.placements?.(model) ?? WafflePickAndPlace.fittedPlacements(model);
      files.push(...["Top", "Bottom"].filter(side => side === "Top" || fitted.some(p => p.side === side)).map(side => ({name: board + "-Components-" + side + ".gbr",
        kind: "components", side, title: "Components on the " + side.toLowerCase() + " side (Gerber X3)"})), {name: board + ".gbrjob", kind: "components", title: "Gerber job file"});
    }
    if (o.ipc356) files.push({name: board + ".d356", kind: "ipc356", title: "IPC-D-356A bare-board test netlist (" + (o.units === "in" ? "in" : "mm") + ")"});
    if (o.readme) files.push({name: board + "-Fabrication-Readme.txt", kind: "readme", title: "File list and settings"});
    const seen = new Set();
    for (const f of files) { const k = f.name.toLowerCase(); if (seen.has(k)) throw Error("Two outputs would both be written as " + f.name + "."); seen.add(k); }
    // Notes on stored pick and place rules, once per plan: the readme and the package both report them.
    return {options: o, files, sourceDrill, ...(extraWarnings.length ? {extraWarnings} : {})};
  }
  const warnings = (model, unit) => [...model.notes].map(([m, n]) => Waffle.units.sentence(model.notes.said?.[m] ?? m, unit) + (n > 1 ? " (" + n + " instances)" : ""));
  // Copper, solder mask and coverlay are always plotted by default: an empty mask
  // file still tells the fabricator that side is fully covered, and an empty
  // coverlay file that the stack's coverlay has nothing left.
  const plotByDefault = l => !l.optIn && (l.count > 0 || l.group === "Copper" || l.group === "Solder mask" || / coverlay$/.test(l.key));
  function readme(model, p) {
    const o = p.options, shared = o.drillOrigin === "shared", bare = Object.keys(model.flex?.coverOpenings || {});
    const pnpCfg = WafflePickAndPlace.resolveProjectSettings(model, o);
    const pnpRotLine = (() => {
      if (pnpCfg.bottomConvention === "top-view" && pnpCfg.direction === "ccw") {
        return "Pick and place rotation: degrees counter-clockwise viewed from the top, for both sides (Altium's convention). Seen from the bottom, as IPC-7351B states it, a bottom part's rotation is (180 - value) mod 360. X is always the top-view X.";
      }
      const dir = pnpCfg.direction === "cw" ? "degrees clockwise" : "degrees counter-clockwise";
      if (pnpCfg.bottomConvention === "bottom-view-mirror") {
        return "Pick and place rotation: " + dir + " viewed from the top for Top parts, and as viewed from the bottom ((180 - top CCW) mod 360, IPC-7351B) for Bottom parts. X is always the top-view X.";
      }
      if (pnpCfg.bottomConvention === "top-view-add180") {
        return "Pick and place rotation: " + dir + " viewed from the top for Top parts, and top-view + 180° for Bottom parts. X is always the top-view X.";
      }
      return "Pick and place rotation: " + dir + " viewed from the top, for both sides. X is always the top-view X.";
    })();
    const pnpNonDefault = pnpCfg.assembler !== "none" || pnpCfg.centroidMode !== "pad-bbox" || pnpCfg.padFilter !== "electrical"
      || pnpCfg.bottomConvention !== "top-view" || pnpCfg.direction !== "ccw" || pnpCfg.angleRange !== "[0,360)"
      || pnpCfg.provenance || pnpCfg.rotationOverrides.length || pnpCfg.projectOverrides.length || pnpCfg.profileOverrides.length;
    const pnpSettingsLines = pnpNonDefault
      ? ["Pick and place settings: centroid " + pnpCfg.centroidMode
        + (pnpCfg.padFilter !== "electrical" ? " (" + pnpCfg.padFilter + " pads)" : "")
        + ([pnpCfg.rotationOverrides, pnpCfg.projectOverrides, pnpCfg.profileOverrides].some(rules => rules.some(r => r.centroid)) ? " with per-part overrides" : "")
        + ", assembler profile " + pnpCfg.assembler
        + " (bottom: " + pnpCfg.bottomConvention + (pnpCfg.direction === "cw" ? ", CW" : "") + ")"
        + "."]
      : [];
    const lines = ["Fabrication outputs for " + model.doc.name, "Generated by Waffle " + VERSION + " on " + isoDate(o.date), "",
      (shared ? "Coordinates: " : "Gerber and pick-and-place coordinates: ") + originText(model, o, 2) + ", viewed from the top, Y up.",
      ...(shared ? [] : ["NC drill coordinates: " + originText(model, drillFrame(o), 2) + ", viewed from the top, Y up."]),
      pnpRotLine,
      ...pnpSettingsLines,
      "Gerber: RS-274X" + (o.x2 === false ? ", " : " with X2 attributes, ") + (o.units === "mm" ? "millimetres" : "inches") + ", format " + o.format + (LEGACY_FORMATS.has(o.format) ? " (legacy low resolution; the Gerber specification asks for 6 decimals)" : "") + ", leading zeros omitted, absolute.",
      ...(o.profileWidth !== DEFAULT_PROFILE_WIDTH && p.files.some(f => f.layer?.key === "outline") ? ["Gerber profile stroke width: " + o.profileWidth + " mm."] : []),
      "Drill: Excellon, " + (o.drillUnits === "mm" ? "metric" : "inch") + ", " + (o.drillFormat === "decimal" ? "decimal-point coordinates" : "format " + o.drillFormat + " with all zeros present") + ".",
      ...(p.files.some(f => f.kind === "ipc356") ? ["Test netlist: IPC-D-356A (" + (o.units === "in" ? "inches, 0.0001 in" : "millimetres, 0.001 mm") + ")."] : []),
      ...(bare.length ? ["No solder mask on " + bare.join(" and ").toLowerCase() + ": " + (p.files.some(f => f.layer?.cover) ? "the solder mask files show the coverlay openings." : "no solder mask file is supplied, and the coverlay files carry the openings.") + " Vias are covered unless the via or a design rule opens them."] : []),
      ...(bare.length === 2 ? ["Paste expansion: " + (model.expansionRules && !o.overrideExpansions ? "per pad from the design rules and pad overrides." : trim(o.pasteExpansion, 4) + " mm.")] : [model.expansionRules && !o.overrideExpansions
        ? "Solder mask and paste expansion: per pad from the design rules and pad overrides. Vias " + (o.tentVias ? "tented" : "opened") + " unless the via sets its own tenting or IPC-4761 type."
        : "Solder mask expansion: " + trim(o.maskExpansion, 4) + " mm" + (model.expansionRules ? " (overrides the design rules)" : "") + ". Vias " + (o.tentVias ? "tented" : "opened") + " unless the via sets its own tenting or IPC-4761 type. Paste expansion: " + trim(o.pasteExpansion, 4) + " mm."]),
      "Copper layers (top to bottom): " + model.stack.map(l => WaffleLayers.name(l)).join(", ") + ".", ...copperText(model), "", "Files:"];
    for (const f of p.files) if (f.kind !== "readme") lines.push("  " + f.name.padEnd(40) + " " + f.title);
    if (model.flex?.notes?.length) lines.push("", ...model.flex.notes);
    if (model.hdi?.length) lines.push("", "HDI and via construction:", ...model.hdi.map(n => "  - " + n));
    const w = [...new Set([...warnings(model), ...(p?.extraWarnings || [])])];
    if (w.length) { lines.push("", "Notes:"); for (const m of w) lines.push("  - " + m); }
    return lines.join("\r\n") + "\r\n";
  }
  function generate(model, p, file, prepared) {
    if (file.kind === "gerber") return gerber(model, file.layer, p.options);
    if (file.kind === "drill") return drill(model, file.group, p.options, prepared);
    if (file.kind === "drillmap") {
      const layer = drillMapLayer(model, p.options, p.sourceDrill, prepared);
      return {...gerber(model, layer, p.options), stats: {tools: layer.count}};
    }
    if (file.kind === "drillreport") return {content: drillReport(model, p, prepared), stats: {}};
    if (file.kind === "pnp") return pickPlace(model, p.options, prepared);
    if (file.kind === "assembly") return assembly(model, file.side, p.options);
    if (file.kind === "components") {
      if (!globalThis.WaffleGerberComponents) throw Error("Gerber X3 component files are not available in this build.");
      const r = WaffleGerberComponents.generate(model, p, file, prepared);
      if (r.warnings?.length && p) (p.extraWarnings ??= []).push(...r.warnings);
      return r;
    }
    if (file.kind === "ipc356") {
      if (!globalThis.WaffleIPC356) throw Error("IPC-D-356 export is not available in this build.");
      const r = WaffleIPC356.build(model.project, model.doc, {...p.options, model});
      const c = WaffleIPC356.check(r.content);
      if (!c.ok) throw Error("The IPC-D-356A format check failed. " + c.errors.slice(0, 3).join(" "));
      const outWarnings = [...new Set([...(r.warnings || []), ...c.warnings])];
      if (outWarnings.length && p) (p.extraWarnings ??= []).push(...outWarnings);
      return {content: r.content, stats: r.stats, warnings: outWarnings};
    }
    if (file.kind === "readme") return {content: readme(model, p), stats: {}};
    throw Error("Unknown output " + file.kind);
  }
  // Generate every planned file. Returns {name, files:[{name, content, kind}], warnings, model}.
  // Objects on layers, and holes on drill spans, that the layer stack does not
  // allow: [{kind: "layer", layer, count} | {kind: "drillPair", from, to, count}].
  const layerCheck = (project, requested, options) => analyse(project, requested, options?.variant !== undefined ? {variant:options.variant} : undefined).layerIssues;
  function* packageSteps(model, options) {
    const p = plan(model, options), files = [];
    for (const f of p.files) {
      files.push({name: f.name, kind: f.kind, title: f.title, ...generate(model, p, f)});
      yield;
    }
    return {name: stemOf(model, p.options) + "-Fabrication.zip", files, warnings: [...new Set([...warnings(model), ...(p.extraWarnings || [])])], model, options: p.options};
  }
  // onProgress(x): while it fills the copper pours that the board does not hold.
  function build(project, requested, options, onProgress) {
    const steps = packageSteps(analyse(project, requested, {variant:options?.variant, strictLayers:options?.strictLayers, provenance:options?.provenance,
      omitUnconnectedMidLayerPads:options?.omitUnconnectedMidLayerPads, onProgress}), options);
    let r; do { r = steps.next(); } while (!r.done); return r.value;
  }
  function zip(result) {
    if (!globalThis.WaffleZip) throw Error("ZIP support is unavailable in this build.");
    return WaffleZip.create(result.files.map(f => ({name: f.name, data: f.content})), {date: result.options.date});
  }

  // ---------------------------------------------------------------------------
  // Dialog
  const remembered = new WeakMap();
  const originChoices = doc => [["auto", userOrigin(doc) ? "Board origin (Edit › Origin)" : "Board origin, else lower-left corner"],
    ["outline", "Board lower-left corner"], ["absolute", "Design origin (absolute)"]];
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  async function open(ctx) {
    const boards = ctx.project.documents.filter(d => d.kind === "pcb");
    let doc = ctx.doc?.kind === "pcb" ? ctx.doc : A.boardSelection(ctx.project, {}).board;
    if (!doc) { ctx.info?.("Open a board layout first."); return; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    const working = WaffleRevisionRecord.workingId(ctx.project);
    let memory = remembered.get(ctx.project);
    if (!memory || memory.working !== working) {
      memory = {working, boardOptions: new Map()};
      remembered.set(ctx.project, memory);
    }
    const {boardOptions} = memory;
    // Closing the dialog cancels a fill it is waiting for (a Repour All it started commits nothing) and any export.
    const download = new AbortController();
    const sessionStill = ctx.host ? WaffleProjectSession.capture(ctx.host, {revision: true}) : () => ctx.isCurrent?.() !== false;
    let model = null, options = null, busy = false, current = "gerber", settling = null, modelVersion = null, choice = 0, stats = "", message = "", d = null;
    let pourTicket = 0, pourAbort = null;
    const stopPourCheck = () => { pourTicket++; pourAbort?.abort(); pourAbort = null; };
    const panel = {gerber: el("div"), drill: el("div"), assembly: el("div"), files: el("div")}, warn = el("div");
    // The footer status: the board's counts, or what the dialog is doing or why it failed.
    const say = (text = "") => { message = text; d?.update({status: text || stats}); };
    const select = (values, value, label, onChange) => K.select(values, {value, label, onChange: (_v, target) => onChange({target})});
    // A checkbox in a row's value column; the row's caption names it (as a switch in a prop row is named).
    const check = (on, label, onChange) => { const box = K.checkbox(label, {checked: on, hideLabel: true}); box.querySelector("input").onchange = onChange; return box; };
    // A length kept in mm, shown and typed in the project's unit.
    const U = Waffle.units, unit = U.normal(ctx.project.units);
    const number = (mm, label) => {
      const box = K.field({type: "number", value: Number.isFinite(mm) ? String(U.value(mm, unit)) : "", unit, label}), input = box.querySelector("input");
      input.dataset.numericUnit = unit; input.step = "any";
      return [box, input];
    };
    const row = (caption, control, help) => K.propRow(caption, control, help ? {help} : {});
    function show(key) {
      current = key;
      if (key === "files") renderFiles();
      d?.update({body: [warn, panel[key]]});
    }
    const boardSelect = select(boards.map(b => [b.id, b.name]), doc.id, "Board", ({target}) => {
      choice++; settling?.abort(); settling = null; stopPourCheck(); doc = board(target.value); options = null;
      d.update({title: title()});
      load();
    });
    const title = () => "Fabrication outputs · " + doc.name;
    const board = id => ctx.project.documents.find(b => b.id === id && b.kind === "pcb") || doc;
    function version() {
      const v = globalThis.WaffleJournal?.documentVersions?.(doc, ctx.project);
      const rev = ctx.revision?.();
      return v || rev != null ? {rev, board: v && [v.floor, v.items, v.outer, v.pours, v.project, v.parameters, v.library, v.assembly].join("/")} : null;
    }
    function sameVersion(a, b) {
      if (!a || !b) return false;
      return a.board != null && b.board != null ? a.board === b.board : a.rev != null && a.rev === b.rev;
    }
    function checkDownload(selected, source) {
      WaffleProjectSession.exportCheck(() => ctx.isCurrent?.() !== false && (!ctx.currentProject || ctx.currentProject() === ctx.project) &&
        ctx.project.documents.includes(doc) && (!source || sameVersion(source, version())), {signal: {aborted: !d.open}, settings: () => choice === selected})();
    }
    // Copper pours out of date or still settling: the analysis leaves them pending (no solve on this
    // thread) while settle() waits for the live repour or runs Repour All with its progress display;
    // the analysis refreshes by itself when the fill lands, and exports wait for it.
    async function load(fill) {
      // Only explicit choices override the board, project or fab profile at export.
      options ??= {...defaults(), fileStem: defaultStem(ctx.project, doc), ...boardOptions.get(doc.id)};
      // Check each snapshot. A board switch or live edit can introduce the first scoped rule.
      const board = doc, offThreadPours = ctx.checkPours || pourChecker;
      stopPourCheck();
      try {
        if (globalThis.WaffleGeometryReceipts.requiresRuleQuery(ctx.project, board)) {
          model = null;
          await globalThis.WaffleLazy.need(["WaffleDesignQuery", "WaffleQueryExchange"]);
          if (download.signal.aborted || board !== doc || !sessionStill() || ctx.isCurrent?.() === false) return;
        }
        model = analyse(ctx.project, board, {pourFill: fill ? undefined : "defer", omitUnconnectedMidLayerPads: options.omitUnconnectedMidLayerPads, ...(offThreadPours ? {pourCheck: false} : null)});
        modelVersion = version();
      } catch (e) {
        if (board === doc && !download.signal.aborted) { model = null; say(e.message); }
        return;
      }
      render();
      if (model.pours === "pending") { ready().catch(() => {}); return; }
      if (offThreadPours && model.pours === "current" && model.copper?.regions?.length) {
        const ticket = ++pourTicket, ac = pourAbort = new AbortController(), checkedModel = model, ver = modelVersion;
        const still = () => !download.signal.aborted && !ac.signal.aborted && ticket === pourTicket && board === doc && model === checkedModel &&
          sessionStill() && ctx.isCurrent?.() !== false && (!ctx.currentProject || ctx.currentProject() === ctx.project) && (!ver || sameVersion(ver, version()));
        Promise.resolve().then(() => offThreadPours(checkedModel.project, checkedModel.doc, checkedModel, still, ac.signal)).then(violations => {
          if (pourAbort === ac) pourAbort = null;
          if (!still() || violations == null) return;
          applyPourClearance(checkedModel, violations);
          renderWarnings();
        }, error => {
          if (pourAbort === ac) pourAbort = null;
          if (!still() || error?.cancelled || error?.name === "AbortError") return;
          applyPourClearance(checkedModel, null, error);
          renderWarnings();
          ctx.info?.("Poured copper could not be checked against the design rules: " + (error.message || error));
        });
      }
    }
    function ready() {
      if (model && model.pours !== "pending") return Promise.resolve(model);
      if (settling) return settling.promise;
      const P = globalThis.WafflePolygonPour, ac = new AbortController(), board = doc;
      let last = {done: 0, total: 0}, follow = null;
      say("Filling copper pours before making outputs…");
      const progress = p => {
        if (settling?.ac !== ac || !p.total) return;
        last = p;
        if (follow) follow(p); else say("Filling copper pours: " + p.done + " of " + p.total + "…");
      };
      const promise = (P?.settle ? P.settle(board, new Map(ctx.project.library.map(x => [x.id, x])), {project: ctx.project, signal: ac.signal, onProgress: progress}) : Promise.resolve())
        .then(async () => {
          if (ac.signal.aborted) throw Object.assign(Error("Cancelled."), {name: "AbortError"});
          if (board !== doc) { if (settling?.ac === ac) settling = null; return ready(); }
          say("");
          // Whatever is still out of date (a pour Repour All left, another board) is filled on a copy.
          await load(true);
          if (settling?.ac === ac) settling = null;
          if (!model) throw Error(message || "The outputs could not be analysed.");
          return model;
        }, e => { if (settling?.ac === ac) { settling = null; if (!ac.signal.aborted) say(e?.name === "AbortError" ? "" : e.message); } throw e; });
      settling = {ac, promise, abort: () => ac.abort(), subscribe(fn) { follow = fn; fn(last); }};
      return promise;
    }
    // An export that waits for the copper shows its progress in the footer, with Cancel, which ends the export and the fill.
    async function filled() {
      const done = ready(), fill = settling;
      if (!fill) return done;
      const line = K.statusLine(message || stats), active = d.ownerDocument?.activeElement;
      let stopped = false;
      d.update({status: line});
      K.jobProgress(line, {done, subscribe: fill.subscribe, cancel() { stopped = true; fill.abort(); }}, () => "Filling copper pours", active && d.contains(active) ? active : null);
      try { return await done; } catch (e) { throw stopped ? Error("Export cancelled.") : e; }
    }
    function remember() { const {date, ...rest} = options; void date; boardOptions.set(doc.id, rest); }
    function renderWarnings() {
      const items = model ? warnings(model, unit) : [];
      warn.replaceChildren(...(items.length ? [K.notice({tone: "warning", items})] : []));
    }
    function render() {
      const holes = model.drills.length, parts = model.parts.length;
      stats = model.stack.length + " copper layers · " + parts + " component" + (parts === 1 ? "" : "s") + " · " + holes + " drill hit" + (holes === 1 ? "" : "s") +
        (model.pours === "current" ? " · " + model.pourRegions + (model.pourRegions === 1 ? " pour region" : " pour regions") : model.pours === "pending" ? " · copper pours filling" : "");
      // The warnings: one notice holding a list, one item per warning.
      renderWarnings();
      renderGerber(); renderDrill(); renderAssembly();
      show(current);
      say(message);
    }
    function change(fn) { return e => { choice++; say(""); fn(e.target); remember(); }; }
    function renderGerber() {
      const units = select([["mm", "Millimetres"], ["in", "Inches"]], options.units, "Gerber units", change(t => { options.units = t.value; options.format = GERBER_FORMATS[t.value][0]; renderGerber(); }));
      const format = select(GERBER_FORMATS[options.units].map(f => [f, LEGACY_FORMATS.has(f) ? f + " (legacy, low resolution)" : f]), settle({units: options.units, format: options.format}).format, "Gerber format", change(t => { options.format = t.value; }));
      const origin = select(originChoices(model.doc), options.origin === "user" ? "auto" : options.origin, "Origin", change(t => { options.origin = t.value; }));
      const [widthBox, width] = number(options.profileWidth, "Profile stroke width");
      width.min = "0";
      width.onchange = change(t => {
        options.profileWidth = t.validity.badInput ? NaN : t.value === "" ? DEFAULT_PROFILE_WIDTH : U.toMm(t.valueAsNumber, unit);
        if (t.value === "" && !t.validity.badInput) t.value = String(U.value(DEFAULT_PROFILE_WIDTH, unit));
      });
      const stem = K.field({value: options.fileStem || "", label: "File names"});
      stem.spellcheck = false; stem.placeholder = baseName(model.doc.name);
      stem.onchange = change(t => { options.fileStem = slug(t.value) || defaultStem(ctx.project, doc); t.value = options.fileStem; });
      const files = [row("File names", stem, stem.value ? stem.value + ".GTL, " + stem.value + "-Plated.TXT…" : "Every file starts with this name."),
        row("Units", units), row("Format", format, "Integer:decimal digits."), row("Origin", origin, "Gerber, drill drawing and pick and place. NC drill follows this by default."),
        row("Profile stroke width", widthBox, "Width of the line along the board edge and cutouts.")];
      if (model.stack.length > 2) files.push(row("Omit isolated inner-layer pads", check(options.omitUnconnectedMidLayerPads === true, "Omit isolated inner-layer pads",
        change(t => { options.omitUnconnectedMidLayerPads = t.checked; load(); })), "Applies to verified circular lands of plated through holes and vias."));
      // Layers to plot: two columns, each layer with its Gerber extension and object count.
      const layers = el("div", null, "fab-layers");
      for (const l of gerberLayers(model)) {
        const meta = el("span", null, "ui-row-meta fab-layer-meta");
        const extension = el("code", l.ext, "ui-code"); extension.dataset.plain = "";
        meta.append(extension, el("span", l.count ? l.count + " object" + (l.count === 1 ? "" : "s") : "Empty"));
        const box = K.checkbox(l.title, {checked: options.layers[l.ext] ?? (plotByDefault(l) || !!(l.cover && options.coverlayMask)), meta, onChange: (on, input) => change(() => { options.layers = {...options.layers, [l.ext]: on}; })({target: input})});
        box.querySelector("input").setAttribute("aria-label", "Plot " + l.title);
        layers.append(box);
      }
      const [maskBox, mask] = number(options.maskExpansion, "Mask expansion"), [pasteBox, paste] = number(options.pasteExpansion, "Paste expansion");
      if (unit === "mm") mask.step = paste.step = "0.0254";
      mask.min = paste.min = String(U.value(-1, unit)); mask.max = paste.max = String(U.value(1, unit));
      const numeric = (key, input) => change(() => { const v = U.toMm(Number(input.value), unit); if (input.value !== "" && Number.isFinite(v) && Math.abs(v) <= 1) options[key] = v; else say(U.sentence(["Enter an expansion between ", U.length(-1, undefined, "#"), " and ", 1, "."], unit)); });
      mask.onchange = numeric("maskExpansion", mask); paste.onchange = numeric("pasteExpansion", paste);
      const masks = [];
      if (model.expansionRules) masks.push(row("Override rule expansions", check(!!options.overrideExpansions, "Override design rule expansions", change(t => { options.overrideExpansions = t.checked; })),
        "Use the values below instead of the solder mask and paste mask rules. Pad and via overrides still apply."));
      masks.push(row("Mask expansion", maskBox, model.expansionRules ? "Used where no rule applies, or with Override rule expansions." : "Common default 0.1016 mm (4 mil)."),
        row("Tent vias", check(options.tentVias, "Tent vias", change(t => { options.tentVias = t.checked; })), "No mask openings over vias."), row("Paste expansion", pasteBox));
      panel.gerber.replaceChildren(K.section("Files and format", {}, ...files), K.section("Layers to plot", {}, layers, ...copperText(model).map(line => el("p", line, "ui-section-note"))), K.section("Solder mask and paste", {}, ...masks),
        K.section("Bare-board test", {}, row("IPC-D-356 test netlist", check(!!options.ipc356, "IPC-D-356 test netlist", change(t => { options.ipc356 = t.checked; })),
          "Include bare-board electrical test netlist (.d356).")),
        K.section("Assembly data", {}, row("Component files", check(!!options.x3, "Component files (Gerber X3)", change(t => { options.x3 = t.checked; })),
          "Gerber X3: the place, rotation, pins and part number of every fitted component, one file per side, and a job file.")));
    }
    function renderDrill() {
      const units = select([["mm", "Millimetres"], ["in", "Inches"]], options.drillUnits, "Drill units", change(t => { options.drillUnits = t.value; options.drillFormat = "decimal"; renderDrill(); }));
      const format = select(DRILL_FORMATS[options.drillUnits].map(f => [f, f === "decimal" ? "Decimal point" : f + ", zeros kept"]), settle(options).drillFormat, "Drill format", change(t => { options.drillFormat = t.value; }));
      const origin = select([["shared", "Use shared origin"], ...originChoices(model.doc)], options.drillOrigin === "user" ? "auto" : options.drillOrigin, "NC drill origin", change(t => { options.drillOrigin = t.value; }));
      const rows = [row("Units", units), row("Format", format), row("NC drill origin", origin, "Applies to Excellon drill files."),
        row("Drill drawing", check(options.drillDrawing !== false, "Drill drawing", change(t => { options.drillDrawing = t.checked; })), "Gerber (GD1): a symbol per tool and a drill table."),
        row("Drill report", check(options.drillReport !== false, "Drill report", change(t => { options.drillReport = t.checked; })), "Text: tools, layer pairs and aspect ratios.")];
      if (viaFillGroups(model).length) rows.push(row("Via fill files", check(!!options.viaFill, "Via fill files", change(t => { options.viaFill = t.checked; })),
        "Extra drill files listing plugged or filled vias (IPC-4761 Type III-VII) for the fill program."));
      // One row per drill file: its holes and span, and its tools.
      const groups = drillGroups(model), temp = settle(options), files = [];
      let failed = null;
      for (const g of groups) {
        let r;
        try { r = drill(model, g, temp); } catch (e) { failed = K.notice({tone: "danger", text: e.message}); break; }
        files.push(K.row({title: (g.plated ? "Plated" : "Non-plated") + " · " + model.stack[g.stated[0]] + " to " + model.stack[g.stated[1]], role: "listitem",
          detail: r.tools.map(t => t.code + " " + trim(t.size, 4) + (temp.drillUnits === "mm" ? " mm" : " in") + " × " + t.hits).join(" · ")}));
      }
      panel.drill.replaceChildren(K.section("Files and format", {}, ...rows), K.section("Drill files", {},
        groups.length ? K.list(files, {role: "list", label: "Drill files"}) : K.empty({text: "This board has no drilled holes."}), ...(failed ? [failed] : []),
        el("p", "Plated and non-plated holes are written to separate files (<board>-Plated.TXT, <board>-NonPlated.TXT). Blind and buried vias get a file per layer pair.", "ui-section-note")));
    }
    function renderAssembly() {
      const P = WafflePickAndPlace, resolvedPnp = P.resolveProjectSettings(model, options);
      const units = select([["mm", "Millimetres"], ["mil", "Mils"]], options.pnpUnits, "Pick and place units", change(t => { options.pnpUnits = t.value; }));
      const style = select([["altium", "Altium-style CSV"], ["jlc", "JLCPCB CPL format (mm)"], ["macrofab", "MacroFab CSV"], ["eurocircuits", "Eurocircuits CPL (mm)"]], options.pnpStyle || "altium", "Pick and place layout", change(t => { options.pnpStyle = t.value; }));
      const centroid = select(P.CENTROID_MODES, resolvedPnp.centroidMode, "Pick and place centroid", change(t => { options.pnpCentroid = t.value; }));
      const asm = select(P.ASSEMBLER_OPTIONS, resolvedPnp.assembler, "Pick and place assembler", change(t => {
        options.pnpAssembler = t.value;
        options.pnpBottomConvention = P.assembler(t.value).bottomConvention;
      }));
      // Apply in the overrides dialog repaints this tab, so the focus comes back to the button that replaced this one.
      const overrides = K.button("Overrides and preview…", {run: async () => {
        const dialog = await P.openOverridesDialog(ctx, model, options, next => {
          Object.assign(options, next);
          choice++;
          remember();
          say("");
          renderAssembly(); renderFiles();
        });
        await dialog?.done;
        requestAnimationFrame(() => { if (d.open && !d.contains(document.activeElement)) panel.assembly.querySelector("button")?.focus(); });
      }});
      const bottoms = model.parts.filter(x => x.side === "Bottom").length;
      const ruleCount = resolvedPnp.rotationOverrides.length + resolvedPnp.projectOverrides.length;
      panel.assembly.replaceChildren(K.section("Pick and place", {},
        row("Pick and place", check(options.pnp, "Pick and place file", change(t => { options.pnp = t.checked; })), "True pad centroids with per-assembler rotation offsets."),
        row("Units", units), row("Layout", style), row("Centroid", centroid), row("Assembler", asm),
        row("Part overrides", overrides, ruleCount ? ruleCount + " custom override" + (ruleCount === 1 ? "" : "s") + " active" : "Inspect centroid deltas and set per-part rotation and centroid overrides.")),
      K.section("Drawings", {},
        row("Top drawing", check(options.assemblyTop, "Top assembly drawing", change(t => { options.assemblyTop = t.checked; })), model.parts.length - bottoms + (model.parts.length - bottoms === 1 ? " component." : " components.")),
        row("Bottom drawing", check(options.assemblyBottom, "Bottom assembly drawing", change(t => { options.assemblyBottom = t.checked; })), bottoms ? bottoms + (bottoms === 1 ? " component" : " components") + ", mirrored view." : "No bottom-side components."),
        row("Readme", check(options.readme, "Readme", change(t => { options.readme = t.checked; })), "File list and settings for the fabricator.")));
    }
    function renderFiles() {
      let planned;
      try { planned = plan(model, options); } catch (e) { panel.files.replaceChildren(K.notice({tone: "danger", text: e.message})); return; }
      // Export is each row's one action: it always shows and is a tab stop.
      panel.files.replaceChildren(K.list(planned.files.map(f => K.row({title: f.name, detail: f.title, role: "listitem", reveal: false,
        actions: [K.button("Export", {size: "sm", title: "Export " + f.name, run: () => save(f)})]})), {role: "list", label: "Files"}));
    }
    async function translated(fileName, check) {
      const timing = globalThis.WaffleDiagnostics?.performance?.begin("manufacturing", "build");
      let outcome = "failed";
      try {
        const client = await globalThis.WaffleLazy.need("WaffleTranslatorClient");
        check();
        const result = await client.export("fabrication", ctx.project, {...options, documentId:doc.id, fileName,
          provenance:globalThis.WaffleImportReports?.provenance(), signal:download.signal});
        outcome = "completed";
        return result;
      } catch (error) {
        if (!download.signal.aborted && error?.name !== "AbortError") throw error;
        outcome = "cancelled";
        throw Object.assign(Error("Cancelled."), {name: "AbortError"});
      } finally { timing?.end(outcome); }
    }
    // A file and the full ZIP use the same settled analysis and revision checks.
    async function save(file) {
      if (busy) return false;
      busy = true;
      const selected = choice, was = doc;
      try {
        doc = board(doc.id);
        checkDownload(selected);
        if (!settling && (!model || doc !== was || modelVersion && !sameVersion(modelVersion, version()))) {
          await load();
          checkDownload(selected);
        }
        if (!model) throw Error(message || "The outputs could not be analysed.");
        await filled();
        const source = modelVersion, check = () => checkDownload(selected, source);
        check();
        say("Generating…");
        const {files, details} = await translated(file?.name, check);
        check();
        say("");
        if (file) {
          if (await ctx.exportFile(files[0].name, files[0].text, {manufacturing:true}) && ctx.isCurrent?.() !== false) ctx.info?.("Exported " + files[0].name);
          return;
        }
        const bytes = globalThis.WaffleZip.create(files.map(f => ({name:f.name, data:f.text})), {date:new Date(details.options.date)});
        if (await ctx.exportFile(details.packageName, bytes, {manufacturing:true}) && ctx.isCurrent?.() !== false) { ctx.info?.("Exported " + details.packageName + " (" + files.length + (files.length === 1 ? " file" : " files") + ")"); return; }
      } catch (e) { if (e?.name !== "AbortError") say(e.message); else if (d.open && choice === selected) say(); }
      finally { busy = false; }
      return false;
    }
    const step3d = globalThis.WaffleSTEP ? [{label: "Export 3D model…", run: () => { WaffleSTEP.open(Object.create(ctx, {doc: {value: doc}})); }}] : [];
    await load();
    if (!sessionStill() || ctx.isCurrent?.() === false) { settling?.abort(); stopPourCheck(); download.abort(); return; }
    d = globalThis.WaffleShell.dialog({title: title(), status: message || stats, size: "large", height: 720, labelWidth: 160, className: "fab-dialog",
      tabs: {items: [["gerber", "Gerber"], ["drill", "NC drill"], ["assembly", "Assembly"], ["files", "Files"]], value: current, onChange: show},
      ...(boards.length > 1 ? {headActions: [K.toolbarField("Board", boardSelect)]} : {}), body: [warn, panel[current]],
      initialFocus: dialog => boards.length > 1 ? boardSelect : dialog.querySelector(".ui-tab[aria-selected=true]"),
      actions: [...step3d, {label: "Cancel", role: "dismiss"}, {label: "Export fab ZIP", role: "primary", default: false, run: () => save()}],
      onClose() { choice++; settling?.abort(); stopPourCheck(); download.abort(); }});
    return d;
  }

  // Whether the copper at a point is open on a side of a rigid-flex board, or a panel of them, where it has no solder
  // mask: the coverlay has an opening there, or there is no coverlay (rigid-flex.js fabLayers). Where the board has a
  // solder mask, the flashes of its film say it. Where regions overlap or touch, the one that holds the point decides, as
  // for the mask films. A panel has no regions of its own: each of its boards is of one stack.
  // For the outputs that state whether a land can be reached.
  function exposedAt(model, side) {
    const open = (model.flex?.exposed?.[side] || []).map(({points, bare}) => ({points, bare, box: A.bounds(points)}));
    return ([x, y]) => {
      const region = open.length ? model.flex.regionAt?.([x, y]) : null;
      if (region && (region.mask[side] || !region.coverlay[side])) return !region.mask[side];
      return open.some(({points, bare, box: b}) => !(region && bare) && x >= b[0] && y >= b[1] && x <= b[2] && y <= b[3] && globalThis.WaffleGeometry.inRingAt(x, y, points));
    };
  }
  // Whether a footprint pad produces conductive copper on any plotted stack layer (excludes vias, thermal vias,
  // paste/mask/mechanical-only pads, off-stack inner pads, and landless NPTH pegs).
  function isElectricalPad(model, pad, parent) {
    if (!pad || pad.kind === "via" || pad.thermalVia) return false;
    const stack = model?.stack || [];
    const layer = WaffleLayers.padLayer(parent, pad);
    if (layer !== "Multi" && !stack.includes(layer)) return false;
    const d = pad.drill || 0, layers = layer === "Multi" ? stack : [layer];
    if (L?.film) {
      const hasFilm = layers.some(l => WaffleLayers.onLayer(layer, l, pad) && L.film(pad, l, stack) != null);
      if (hasFilm) return true;
      return d > 0 && L.padPlated(pad, parent, layer) && ((pad.w > 0 && pad.h > 0) || pad.diameter > 0);
    }
    const w = pad.w || pad.diameter || d, h = pad.h || pad.diameter || d;
    return w > 0 && h > 0;
  }
  const filterPlan = (p, pred) => ({...p, files: p.files.filter(pred)});
  return Object.freeze({open, setPourChecker, exposedAt, isElectricalPad, analyse, plan, filterPlan, build, contourPlan, arcFits, generate, zip, gerber, drill, createPreparation, prepareDrills, drillGroups, drillTools, drillFunction, pinNamer, drillMapLayer, drillReport, x2Field, layerCheck, pickPlace, assembly, gerberLayers,
    strokeText, drawingText, regionDrawingNumber, padShape, padGeom, expandPad, padOutline, pourStatus, boardCopper, copperText, defaults, settle, glyphs, cutIns,
    plotPad, maskIndex, stepArtwork, tidy, simpleLoops, fracture, originFor, drillOriginFor, projectCam, originText, warnings, baseName, defaultStem, isoDate, csvCell, specialText, VERSION});
})();
