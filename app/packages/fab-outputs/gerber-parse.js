"use strict";
// Single-owner RS-274X / Gerber X2 and Excellon NC drill parser, rasterizer,
// object inspector, and geometric comparator (app/packages/fab-outputs/gerber-parse.js).
// Pure JS with zero DOM dependencies so it runs in the browser, in Web Workers
// (WaffleWorkerPool), under Node, and under the JavaScriptCore shim.
//
// All geometry is in millimetres, Y up, in each file's own coordinate system.
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
(function () {
  function buildGerberEngine() {
    const MM_PER_IN = 25.4;

    // -----------------------------------------------------------------------
    // Small geometry helpers.
    function rot(p, deg) {
      if (!deg) return p;
      const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
      return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
    }
    // Twice the signed area of a ring (shoelace formula): positive when counter-clockwise.
    function ringArea2(ring) {
      let a = 0;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
      return a;
    }
    const isFinitePt = p => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
    function isFiniteShape(s) {
      if (!s) return false;
      if (s.k === "circle") return Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.r) && s.r >= 0;
      if (s.k === "capsule") return Number.isFinite(s.x1) && Number.isFinite(s.y1) && Number.isFinite(s.x2) && Number.isFinite(s.y2) && Number.isFinite(s.r) && s.r >= 0;
      if (s.k === "arc") return Number.isFinite(s.x1) && Number.isFinite(s.y1) && Number.isFinite(s.x2) && Number.isFinite(s.y2) && Number.isFinite(s.cx) && Number.isFinite(s.cy) && Number.isFinite(s.R) && Number.isFinite(s.a0) && Number.isFinite(s.da) && Number.isFinite(s.r) && s.r >= 0;
      if (s.k === "poly") return Array.isArray(s.rings) && s.rings.length > 0 && s.rings.every(r => Array.isArray(r) && r.length > 0 && r.every(isFinitePt));
      if (s.k === "group") return Array.isArray(s.shapes) && s.shapes.every(isFiniteShape);
      return false;
    }
    // Chords needed to follow an arc of radius R through `sweep` radians within `chord` of it.
    function arcSteps(R, sweep, chord) {
      if (!Number.isFinite(R) || !Number.isFinite(sweep) || !(R > 0)) return 1;
      const step = 2 * Math.acos(Math.max(-1, 1 - Math.min(chord, R) / R));
      return Math.max(1, Math.ceil(sweep / Math.max(step, 1e-4)));
    }
    function circlePoly(cx, cy, r, chord, maxSteps) {
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r) || !(r >= 0)) return [];
      const rawN = Math.max(16, arcSteps(r, 2 * Math.PI, chord));
      const n = maxSteps ? Math.min(rawN, maxSteps) : rawN;
      const out = [];
      for (let k = 0; k < n; k++) { const a = 2 * Math.PI * k / n; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
      return out;
    }
    function hull(points) {
      const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      if (p.length < 3) return p;
      const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
      const lo = [], hi = [];
      for (const q of p) { while (lo.length >= 2 && cross(lo.at(-2), lo.at(-1), q) <= 0) lo.pop(); lo.push(q); }
      for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cross(hi.at(-2), hi.at(-1), q) <= 0) hi.pop(); hi.push(q); }
      return lo.slice(0, -1).concat(hi.slice(0, -1));
    }
    // Points along an arc from a to b around c; cw = clockwise. Full circle when a == b in G75 mode.
    function arcPoints(a, b, c, cw, full, chord) {
      const r = Math.hypot(a[0] - c[0], a[1] - c[1]), r2 = Math.hypot(b[0] - c[0], b[1] - c[1]);
      if (!Number.isFinite(r) || !Number.isFinite(r2)) return {points: [], radius: NaN, radiusMismatch: Infinity, a0: 0, da: 0};
      const a0 = Math.atan2(a[1] - c[1], a[0] - c[0]), a1 = Math.atan2(b[1] - c[1], b[0] - c[0]);
      let sweep = cw ? a0 - a1 : a1 - a0;
      while (sweep < 0) sweep += 2 * Math.PI;
      while (sweep > 2 * Math.PI) sweep -= 2 * Math.PI;
      if (full && sweep < 1e-12) sweep = 2 * Math.PI;
      const n = arcSteps(Math.max(r, r2, 1e-9), sweep, chord);
      const out = [];
      for (let k = 1; k <= n; k++) {
        const t = k / n, ang = a0 + (cw ? -1 : 1) * sweep * t, rr = r + (r2 - r) * t;
        out.push(k === n ? [b[0], b[1]] : [c[0] + rr * Math.cos(ang), c[1] + rr * Math.sin(ang)]);
      }
      return {points: out, radius: r, radiusMismatch: Math.abs(r - r2), a0, da: cw ? -sweep : sweep};
    }

    // An arc stroke {k: "arc", x1, y1, x2, y2, cx, cy, R, a0, da, r}: ends p1 and p2, centre c,
    // radius R, start angle a0 and signed sweep da (positive counter-clockwise), half width r.
    // It covers the annular sector R ± r over the sweep plus a disc of radius r at each end.
    function arcFrame(s) {
      const w = Math.abs(s.da), a = s.da < 0 ? s.a0 + s.da : s.a0;
      return {full: w >= 2 * Math.PI - 1e-12, none: w === 0, wide: w > Math.PI, sx: Math.cos(a), sy: Math.sin(a), ex: Math.cos(a + w), ey: Math.sin(a + w)};
    }
    // Whether the direction (vx, vy) from the centre lies within the sweep: inside both bounding
    // half-planes for a sweep up to a half turn, inside either one for a wider sweep. A zero sweep
    // holds no direction (both half-planes would admit the opposite one too).
    function inSweep(f, vx, vy) {
      if (f.full) return true;
      if (f.none) return false;
      const s = f.sx * vy - f.sy * vx >= 0, e = vx * f.ey - vy * f.ex >= 0;
      return f.wide ? s || e : s && e;
    }
    function arcDist(p, s) {
      const vx = p[0] - s.cx, vy = p[1] - s.cy;
      if (inSweep(arcFrame(s), vx, vy)) return Math.abs(Math.hypot(vx, vy) - s.R);
      return Math.min(Math.hypot(p[0] - s.x1, p[1] - s.y1), Math.hypot(p[0] - s.x2, p[1] - s.y2));
    }
    const CHORD = 0.0005;
    // Repetition (step and repeat, block flashes, drill repeat codes) stops past this many objects, so
    // a damaged count cannot exhaust memory. The largest corpus film holds about 2e4.
    const MAX_OBJECTS = 5e6, MAX_BLOCK_OBJECTS = 200000, MAX_AB_DEPTH = 32, MAX_MOIRE_RINGS = 256, MAX_MOIRE_VERTS = 65536, MAX_GROUP_CIRCLE_STEPS = 256;
    const IMG_MI_RE = /^MI(?:A([+-]?(?:\d+\.?\d*|\.\d+)))?(?:B([+-]?(?:\d+\.?\d*|\.\d+)))?$/;
    const IMG_OF_RE = /^OF(?:A([+-]?(?:\d+\.?\d*|\.\d+)))?(?:B([+-]?(?:\d+\.?\d*|\.\d+)))?$/;
    const IMG_SF_RE = /^SF(?:A([+-]?(?:\d+\.?\d*|\.\d+)))?(?:B([+-]?(?:\d+\.?\d*|\.\d+)))?$/;
    const IMG_IR_RE = /^IR([+-]?(?:\d+\.?\d*|\.\d+))$/;
    function isIdentityImageCmd(head) {
      if (/^(?:IN|LN)/.test(head) || head === "IPPOS" || head === "ASAXBY") return true;
      let m;
      if ((m = IMG_MI_RE.exec(head))) return (m[1] == null || +m[1] === 0) && (m[2] == null || +m[2] === 0);
      if ((m = IMG_OF_RE.exec(head))) return (m[1] == null || +m[1] === 0) && (m[2] == null || +m[2] === 0);
      if ((m = IMG_SF_RE.exec(head))) return (m[1] == null || +m[1] === 1) && (m[2] == null || +m[2] === 1);
      if ((m = IMG_IR_RE.exec(head))) return +m[1] === 0;
      return false;
    }
    // The arc as the capsule chain the parser emitted before arcs were kept whole: the same
    // flattener and default chord as parseGerber.
    function arcChords(s, chord = CHORD) {
      const out = [];
      let p0 = [s.x1, s.y1];
      for (const q of arcPoints(p0, [s.x2, s.y2], [s.cx, s.cy], s.da < 0, Math.abs(s.da) > Math.PI, chord).points) {
        const sh = {k: "capsule", x1: p0[0], y1: p0[1], x2: q[0], y2: q[1], r: s.r, dark: s.dark, apCode: s.apCode};
        if (s.attrs) sh.attrs = s.attrs;
        out.push(sh);
        p0 = q;
      }
      return out;
    }
    function ringBox(ring) {
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of ring) {
        if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1];
        if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1];
      }
      return b;
    }
    const boxesOverlap = (a, b) => a[0] <= b[2] + 1e-11 && a[2] >= b[0] - 1e-11 && a[1] <= b[3] + 1e-11 && a[3] >= b[1] - 1e-11;
    function segsTouch(a, b, c, d) {
      const eps = 1e-11;
      if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - eps || Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - eps ||
          Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - eps || Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - eps) return false;
      const cr = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
      const d1 = cr(a, b, c), d2 = cr(a, b, d), d3 = cr(c, d, a), d4 = cr(c, d, b);
      if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) return true;
      const on = (p, q, r) => Math.abs(cr(p, q, r)) <= eps * (Math.hypot(q[0] - p[0], q[1] - p[1]) + 1) &&
        r[0] >= Math.min(p[0], q[0]) - eps && r[0] <= Math.max(p[0], q[0]) + eps &&
        r[1] >= Math.min(p[1], q[1]) - eps && r[1] <= Math.max(p[1], q[1]) + eps;
      return on(a, b, c) || on(a, b, d) || on(c, d, a) || on(c, d, b);
    }
    function ringsTouch(r1, r2) {
      if (r1.length * r2.length > 262144) return true;
      for (let i = 0; i < r1.length; i++) {
        const a = r1[i], b = r1[(i + 1) % r1.length];
        for (let j = 0; j < r2.length; j++) if (segsTouch(a, b, r2[j], r2[(j + 1) % r2.length])) return true;
      }
      return false;
    }
    const ringStrictlyInside = (inner, outer) => !ringsTouch(inner, outer) && inner.every(p => pointInRing(p, outer));
    function clipHalfPlane(ring, ax, ay, bx, by, keepLeft) {
      const dx = bx - ax, dy = by - ay, out = [];
      const side = p => (keepLeft ? 1 : -1) * (dx * (p[1] - ay) - dy * (p[0] - ax));
      const push = p => { const last = out.at(-1); if (!last || Math.abs(last[0] - p[0]) > 1e-12 || Math.abs(last[1] - p[1]) > 1e-12) out.push(p); };
      for (let i = 0, n = ring.length; i < n; i++) {
        const a = ring[i], b = ring[(i + 1) % n], sa = side(a), sb = side(b);
        const ina = sa >= 0, inb = sb >= 0;
        if (ina) push(a);
        if (ina !== inb) { const t = sa / (sa - sb); push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]); }
      }
      if (out.length > 1 && Math.abs(out[0][0] - out.at(-1)[0]) <= 1e-12 && Math.abs(out[0][1] - out.at(-1)[1]) <= 1e-12) out.pop();
      return out.length >= 3 && Math.abs(ringArea2(out)) > 1e-11 ? out : null;
    }
    function isConvexCCW(ring) {
      for (let i = 0, n = ring.length; i < n; i++) {
        const a = ring[i], b = ring[(i + 1) % n], c = ring[(i + 2) % n];
        if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) < -1e-9) return false;
      }
      return true;
    }
    function triangulateCCW(ring) {
      if (ring.length > 1024) return [];
      const pts = ring.slice(), tris = [];
      const cr = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      const inTri = (p, a, b, c) => cr(a, b, p) >= -1e-11 && cr(b, c, p) >= -1e-11 && cr(c, a, p) >= -1e-11;
      let guard = Math.min(pts.length * pts.length + 10, 500000);
      while (pts.length > 3 && guard-- > 0) {
        let cut = false;
        for (let i = 0; i < pts.length; i++) {
          const a = pts[(i + pts.length - 1) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
          if (cr(a, b, c) <= 1e-11) continue;
          if (pts.some((p, k) => k !== i && p !== a && p !== c && inTri(p, a, b, c))) continue;
          tris.push([a, b, c]); pts.splice(i, 1); cut = true; break;
        }
        if (!cut) break;
      }
      if (pts.length === 3 && cr(pts[0], pts[1], pts[2]) > 1e-11) tris.push(pts);
      return tris;
    }
    function subtractConvexFromRing(subject, cutter) {
      let rem = subject;
      const out = [];
      for (let i = 0, n = cutter.length; i < n && rem; i++) {
        const a = cutter[i], b = cutter[(i + 1) % n];
        const outside = clipHalfPlane(rem, a[0], a[1], b[0], b[1], false);
        if (outside) out.push(outside);
        rem = clipHalfPlane(rem, a[0], a[1], b[0], b[1], true);
      }
      return out;
    }
    function subtractRingFromPiece(piece, cutter, cBox, depth = 0, cCircle = null) {
      if (!(Math.abs(ringArea2(cutter)) > 1e-11) || !boxesOverlap(piece.box, cBox)) return [piece];
      const [outer, ...holes] = piece.rings;
      if (piece.circle && cCircle) {
        const d = Math.hypot(cCircle.x - piece.circle.x, cCircle.y - piece.circle.y);
        if (d + piece.circle.r < cCircle.r - 1e-9) return [];
        if (d >= piece.circle.r + cCircle.r - 1e-9) return [piece];
        if (d + cCircle.r < piece.circle.r - 1e-9 && !holes.length) {
          return [{rings: [outer, cutter.slice().reverse()], box: piece.box, circle: piece.circle}];
        }
      }
      if (outer.length * cutter.length <= 262144) {
        if (ringStrictlyInside(outer, cutter)) return [];
        if (ringStrictlyInside(cutter, outer)) {
          const kept = [];
          let crossesHole = false;
          for (const h of holes) {
            const hCCW = h.slice().reverse();
            if (ringStrictlyInside(cutter, hCCW)) return [piece];
            if (ringStrictlyInside(hCCW, cutter)) continue;
            if (ringsTouch(cutter, hCCW)) { crossesHole = true; break; }
            kept.push(h);
          }
          if (!crossesHole) return [{rings: [outer, ...kept, cutter.slice().reverse()], box: piece.box, ...(piece.circle ? {circle: piece.circle} : {})}];
        }
      }
      if (depth > 8 || cutter.length > 512) return [piece];
      const parts = isConvexCCW(cutter) ? [cutter] : triangulateCCW(cutter);
      if (!parts.length) return [piece];
      let rings = [outer];
      for (const cvx of parts) {
        const next = [];
        for (const r of rings) next.push(...subtractConvexFromRing(r, cvx));
        rings = next;
        if (!rings.length || rings.length > 2048) break;
      }
      let out = rings.map(r => ({rings: [r], box: ringBox(r)}));
      for (const h of holes) {
        const hCCW = h.slice().reverse(), hBox = ringBox(hCCW), next = [];
        for (const p of out) next.push(...subtractRingFromPiece(p, hCCW, hBox, depth + 1));
        out = next;
        if (!out.length || out.length > 2048) break;
      }
      return out;
    }
    // Flatten a macro group by compositing exposure-on and exposure-off primitives into hole-punched
    // polygons carrying s.dark, so %LPC*% flashes never paint phantom dark ink and holes stay transparent.
    const localFlatMemo = new WeakMap();
    function flattenGroupRaw(shapes) {
      let pieces = [], vertBudget = 0;
      for (const p of shapes) {
        let rings, circle = null;
        if (p.k === "circle") {
          if (!(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.r) && p.r > 0)) continue;
          const ring = circlePoly(p.x, p.y, p.r, CHORD, MAX_GROUP_CIRCLE_STEPS);
          if (ring.length < 3 || !ring.every(isFinitePt)) continue;
          rings = [ring];
          circle = {x: p.x, y: p.y, r: p.r};
        } else if (p.k === "poly" && p.rings?.length) {
          if (!p.rings.every(r => Array.isArray(r) && r.length >= 3 && r.every(isFinitePt))) continue;
          const norm = p.rings.map((r, idx) => (idx === 0 ? ringArea2(r) < 0 : ringArea2(r) > 0) ? r.slice().reverse() : r);
          if (!(Math.abs(ringArea2(norm[0])) > 1e-11)) continue;
          rings = [norm[0], ...norm.slice(1).filter(r => Math.abs(ringArea2(r)) > 1e-11)];
        } else continue;
        const addVerts = rings.reduce((sum, r) => sum + r.length, 0);
        if (vertBudget + addVerts > MAX_MOIRE_VERTS) break;
        vertBudget += addVerts;
        if (p.dark) {
          pieces.push({rings, box: ringBox(rings[0]), ...(circle ? {circle} : {})});
        } else if (pieces.length) {
          const cutter = rings[0], cBox = ringBox(cutter), next = [];
          for (const piece of pieces) next.push(...subtractRingFromPiece(piece, cutter, cBox, 0, circle));
          pieces = next;
        }
      }
      return pieces.map(p => ({k: "poly", rings: p.rings, dark: true}));
    }
    function flattenGroup(s) {
      const meta = {...(s.apCode ? {apCode: s.apCode} : {}), ...(s.attrs ? {attrs: s.attrs} : {})};
      if (s._local && Number.isFinite(s._ox) && Number.isFinite(s._oy)) {
        let base = localFlatMemo.get(s._local);
        if (!base) { base = flattenGroupRaw(s._local); localFlatMemo.set(s._local, base); }
        return base.map(p => {
          const moved = moveShape(p, s._ox, s._oy);
          return {...moved, dark: s.dark, ...meta};
        }).filter(isFiniteShape);
      }
      return flattenGroupRaw(s.shapes).map(p => ({...p, dark: s.dark, ...meta})).filter(isFiniteShape);
    }
    function flatShape(s) {
      if (s.k === "arc") return arcChords(s);
      if (s.k === "group") return flattenGroup(s);
      return [s];
    }
    // The shape list in the kinds a capsule, circle and polygon renderer draws (the GPU CAM canvas),
    // built once per list; a list it can draw already is returned as is.
    const flatMemo = new WeakMap();
    function flatShapes(shapes) {
      if (!shapes) return shapes;
      let flat = flatMemo.get(shapes);
      if (!flat) {
        flat = shapes.some(s => s.k === "arc" || s.k === "group") ? shapes.flatMap(flatShape) : shapes;
        flatMemo.set(shapes, flat);
      }
      return flat;
    }

    // -----------------------------------------------------------------------
    // Aperture macro expressions: numbers, $n, + - x X / and parentheses.
    function evalExpr(src, vars) {
      const s = String(src).replace(/\s+/g, ""); let i = 0;
      const peek = () => s[i];
      function atom() {
        if (peek() === "(") { i++; const v = sum(); if (s[i] !== ")") throw Error("macro expression: missing ) in " + src); i++; return v; }
        if (peek() === "-") { i++; return -atom(); }
        if (peek() === "+") { i++; return atom(); }
        if (peek() === "$") { const m = /^\$(\d+)/.exec(s.slice(i)); if (!m) throw Error("macro expression: bad variable in " + src); i += m[0].length; return vars[+m[1]] ?? 0; }
        const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
        if (!m) throw Error("macro expression: unexpected '" + (peek() ?? "end") + "' in " + src);
        i += m[0].length; return +m[1];
      }
      function product() {
        let v = atom();
        while (peek() === "x" || peek() === "X" || peek() === "/") {
          const op = s[i++], w = atom();
          if (op === "/") {
            if (w === 0) throw Error("macro expression: division by zero in " + src);
            v /= w;
          } else v *= w;
        }
        return v;
      }
      function sum() { let v = product(); while (peek() === "+" || peek() === "-") { const op = s[i++]; const w = product(); v = op === "+" ? v + w : v - w; } return v; }
      const v = sum();
      if (i !== s.length) throw Error("macro expression: trailing text in " + src);
      if (!Number.isFinite(v)) throw Error("macro expression: non-finite result in " + src);
      return v;
    }

    function shapeBox(s) {
      if (s.box) return s.box;
      let b;
      if (s.k === "circle") b = [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r];
      else if (s.k === "capsule") b = [Math.min(s.x1, s.x2) - s.r, Math.min(s.y1, s.y2) - s.r, Math.max(s.x1, s.x2) + s.r, Math.max(s.y1, s.y2) + s.r];
      else if (s.k === "arc") {
        // The ends, and each axis extreme of the circle that falls within the sweep.
        const f = arcFrame(s);
        b = [Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.max(s.x1, s.x2), Math.max(s.y1, s.y2)];
        if (inSweep(f, 1, 0)) b[2] = Math.max(b[2], s.cx + s.R);
        if (inSweep(f, 0, 1)) b[3] = Math.max(b[3], s.cy + s.R);
        if (inSweep(f, -1, 0)) b[0] = Math.min(b[0], s.cx - s.R);
        if (inSweep(f, 0, -1)) b[1] = Math.min(b[1], s.cy - s.R);
        b = [b[0] - s.r, b[1] - s.r, b[2] + s.r, b[3] + s.r];
      } else if (s.k === "group") b = bboxOf(s.shapes) || [Infinity, Infinity, -Infinity, -Infinity];
      else {
        b = [Infinity, Infinity, -Infinity, -Infinity];
        for (const r of s.rings) for (const p of r) {
          if (p[0] < b[0]) b[0] = p[0];
          if (p[1] < b[1]) b[1] = p[1];
          if (p[0] > b[2]) b[2] = p[0];
          if (p[1] > b[3]) b[3] = p[1];
        }
      }
      s.box = b;
      return b;
    }
    function bboxOf(shapes, darkOnly = true) {
      let b = null;
      for (const s of shapes) {
        if (darkOnly && !s.dark) continue;
        const q = shapeBox(s);
        if (!Number.isFinite(q[0])) continue;
        b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q.slice();
      }
      return b;
    }

    function transformPt(p, ox, oy, lm, lr, ls) {
      let x = lm === "X" || lm === "XY" ? -p[0] : p[0];
      let y = lm === "Y" || lm === "XY" ? -p[1] : p[1];
      if (lr) [x, y] = rot([x, y], lr);
      return [ox + x * ls, oy + y * ls];
    }
    function transformShape(s, ox, oy, lm, lr, ls, dark, attrs) {
      const T = p => transformPt(p, ox, oy, lm, lr, ls);
      const outAttrs = attrs || s.attrs || null;
      if (s.k === "circle") {
        const c = T([s.x, s.y]);
        return {k: "circle", x: c[0], y: c[1], r: s.r * ls, dark, ...(s.apCode ? {apCode: s.apCode} : {}), ...(outAttrs ? {attrs: outAttrs} : {})};
      }
      if (s.k === "capsule") {
        const a = T([s.x1, s.y1]), b = T([s.x2, s.y2]);
        return {k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: s.r * ls, dark, ...(s.apCode ? {apCode: s.apCode} : {}), ...(outAttrs ? {attrs: outAttrs} : {})};
      }
      if (s.k === "arc") {
        // A single-axis mirror reverses the direction of travel.
        const a = T([s.x1, s.y1]), b = T([s.x2, s.y2]), c = T([s.cx, s.cy]), da = lm === "X" || lm === "Y" ? -s.da : s.da;
        return {k: "arc", x1: a[0], y1: a[1], x2: b[0], y2: b[1], cx: c[0], cy: c[1], R: s.R * ls, a0: Math.atan2(a[1] - c[1], a[0] - c[0]), da, r: s.r * ls, dark,
          ...(s.apCode ? {apCode: s.apCode} : {}), ...(outAttrs ? {attrs: outAttrs} : {})};
      }
      if (s.k === "group") return {k: "group", shapes: s.shapes.map(p => transformShape(p, ox, oy, lm, lr, ls, p.dark)), dark, ...(s.apCode ? {apCode: s.apCode} : {}), ...(outAttrs ? {attrs: outAttrs} : {})};
      return {k: "poly", rings: s.rings.map(r => r.map(T)), dark, ...(s.apCode ? {apCode: s.apCode} : {}), ...(outAttrs ? {attrs: outAttrs} : {})};
    }
    function moveShape(s, dx, dy) {
      if (s.k === "circle") return {...s, x: s.x + dx, y: s.y + dy, box: s.box ? [s.box[0] + dx, s.box[1] + dy, s.box[2] + dx, s.box[3] + dy] : undefined};
      if (s.k === "capsule") return {...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy, box: s.box ? [s.box[0] + dx, s.box[1] + dy, s.box[2] + dx, s.box[3] + dy] : undefined};
      if (s.k === "group") {
        const nextOx = s._local ? s._ox + dx : undefined, nextOy = s._local ? s._oy + dy : undefined;
        const local = s._local && Number.isFinite(nextOx) && Number.isFinite(nextOy) ? {_local: s._local, _ox: nextOx, _oy: nextOy} : {};
        return {...s, shapes: s.shapes.map(p => moveShape(p, dx, dy)), box: s.box ? [s.box[0] + dx, s.box[1] + dy, s.box[2] + dx, s.box[3] + dy] : undefined, ...local};
      }
      if (s.k === "arc") return {...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy, cx: s.cx + dx, cy: s.cy + dy, box: s.box ? [s.box[0] + dx, s.box[1] + dy, s.box[2] + dx, s.box[3] + dy] : undefined};
      return {...s, rings: s.rings.map(r => r.map(p => [p[0] + dx, p[1] + dy])), box: s.box ? [s.box[0] + dx, s.box[1] + dy, s.box[2] + dx, s.box[3] + dy] : undefined};
    }

    // -----------------------------------------------------------------------
    // The commands of a Gerber file in order (Gerber 2024.05, 3.3): {ext: [words]} for each %...%
    // extended block, {word} for each *-terminated word command.
    function* gerberCommands(text, warnings) {
      const n = text.length;
      let i = 0;
      while (i < n) {
        const ch = text[i];
        if (ch === "\n" || ch === "\r" || ch === " " || ch === "\t") { i++; continue; }
        if (ch === "%") {
          const end = text.indexOf("%", i + 1);
          if (end < 0) { warnings.push("unterminated extended command"); return; }
          const cmds = text.slice(i + 1, end).replace(/[\r\n]/g, "").split("*").filter(s => s.length);
          i = end + 1;
          if (cmds.length) yield {ext: cmds};
          continue;
        }
        const end = text.indexOf("*", i);
        if (end < 0) return;
        const raw = text.slice(i, end);
        i = end + 1;
        // A comment (G04, or G4 in older files) keeps its spaces until the *.
        if (raw.startsWith("G04") || /^G4(?!\d)/.test(raw)) continue;
        const w = raw.replace(/[\r\n\s]/g, "");
        if (w) yield {word: w};
      }
    }

    // Gerber parser. Returns {units, format, shapes, flashes, draws, regions,
    // regionCount, drawCount, flashCount, arcDrawCount, arcRegionCount,
    // apertures, attributes, warnings, bbox}.
    function parseGerber(text, options = {}) {
      const chord = options.chord ?? 0.0005;
      const warnings = [], attributes = {file: {}, apertureFunctions: {}};
      const apertures = new Map(), invalidApertures = new Set(), macros = new Map(), warned = new Set();
      // Reports a defect once, however many flashes of the same aperture repeat it.
      const report = (key, message) => { if (!warned.has(key)) { warned.add(key); warnings.push(message); } };
      // File-wide interpreter state; the graphics state of the file and of each %AB block is a context.
      const st = {fmt: null, toMM: null, units: null, apFn: null, objAttrs: null};
      const setUnits = u => { st.units = u; st.toMM = u === "in" ? MM_PER_IN : 1; };

      // Context stack supports nested %AB...% aperture blocks seamlessly.
      const makeCtx = (blockCode = null) => ({
        blockCode,
        shapes: [], flashes: [], draws: [], regions: [],
        srStack: [],
        cur: [0, 0], ap: null, apInvalid: false, lastD: 1, interp: "G01", quadrant: "G75",
        incremental: st.fmt?.mode === "I",
        region: false, contour: null, contours: [], dark: true,
        lm: "N", lr: 0, ls: 1,
        regionCount: 0, drawCount: 0, flashCount: 0, arcDrawCount: 0, arcRegionCount: 0,
      });
      const ctxStack = [makeCtx(null)];
      const ctx = () => ctxStack[ctxStack.length - 1];
      let abSkipDepth = 0, totalBlockObjects = 0;
      const macroLocalCache = new WeakMap();

      const apAttrs = Object.create(null);
      const objAttrs = Object.create(null);
      const syncObjAttrs = () => {
        const keys = Object.keys(objAttrs);
        st.objAttrs = keys.length ? Object.freeze({...objAttrs}) : null;
      };
      const mergeAttrs = (base, extra) => {
        if (!base) return extra || null;
        if (!extra) return base;
        return Object.freeze({...base, ...extra});
      };

      function coord(str, axis) {
        if (str == null) return null;
        if (!st.fmt) { warnings.push("coordinate before %FS; assuming 2:6 leading-zero omission"); st.fmt = {zeros: "L", mode: "A", x: [2, 6], y: [2, 6]}; }
        if (!st.toMM) { warnings.push("coordinate before %MO; assuming mm"); setUnits("mm"); }
        let out;
        if (str.includes(".")) out = /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(str) ? +str * st.toMM : NaN;
        else {
          const [ip, dp] = st.fmt[axis], neg = str.startsWith("-"), digits = str.replace(/^[+-]/, "");
          if (!/^\d+$/.test(digits)) return NaN;
          const v = st.fmt.zeros === "T" ? +(digits.padEnd(ip + dp, "0")) / 10 ** dp : +digits / 10 ** dp;
          out = (neg ? -v : v) * st.toMM;
        }
        return Number.isFinite(out) ? out : NaN;
      }

      // A regular polygon has 3 to 12 vertices (Gerber 2024.05, 4.4.5 and 4.5.1.6); other counts are
      // clamped, as other CAM readers do, so a damaged count cannot allocate without bound.
      function polygonVertices(value) {
        const n = Math.round(value);
        if (n >= 3 && n <= 12) return n;
        const clamped = n > 12 ? 12 : 3;
        report("P" + value, "polygon with " + value + " vertices drawn with " + clamped);
        return clamped;
      }
      // Aperture macro primitives (Gerber 2024.05, 4.5.1): code -> (modifiers, place, exposure, scale, unitScale, aperture) -> shapes.
      const PRIMITIVES = {
        1(v, T, exp, ls, unitScale) {
          if (v.length < 4 || !(v[1] >= 0)) throw Error("invalid circle diameter " + v[1]);
          const c = T([v[2], v[3]], v[4] || 0);
          return [{k: "circle", x: c[0], y: c[1], r: v[1] * unitScale / 2 * ls, dark: exp}];
        },
        2(v, T, exp) {
          if (v.length < 6 || !(v[1] >= 0)) throw Error("invalid vector line width " + v[1]);
          const [, w, xs, ys, xe, ye, r = 0] = v, dx = xe - xs, dy = ye - ys, l = Math.hypot(dx, dy) || 1, nx = -dy / l * w / 2, ny = dx / l * w / 2;
          return [{k: "poly", rings: [[T([xs + nx, ys + ny], r), T([xe + nx, ye + ny], r), T([xe - nx, ye - ny], r), T([xs - nx, ys - ny], r)]], dark: exp}];
        },
        21(v, T, exp) {
          if (v.length < 5 || !(v[1] >= 0 && v[2] >= 0)) throw Error("invalid rectangle dimensions");
          const [, w, h, cx, cy, r = 0] = v;
          return [{k: "poly", rings: [[T([cx - w / 2, cy - h / 2], r), T([cx + w / 2, cy - h / 2], r), T([cx + w / 2, cy + h / 2], r), T([cx - w / 2, cy + h / 2], r)]], dark: exp}];
        },
        22(v, T, exp) {
          if (v.length < 5 || !(v[1] >= 0 && v[2] >= 0)) throw Error("invalid rectangle dimensions");
          const [, w, h, lx, ly, r = 0] = v;
          return [{k: "poly", rings: [[T([lx, ly], r), T([lx + w, ly], r), T([lx + w, ly + h], r), T([lx, ly + h], r)]], dark: exp}];
        },
        4(v, T, exp) {
          const n = Math.round(v[1]), ring = [];
          if (!(n >= 1 && 2 * n + 4 <= v.length)) throw Error("outline with " + v[1] + " vertices has too few coordinates");
          for (let k = 0; k <= n; k++) ring.push(T([v[2 + 2 * k], v[3 + 2 * k]], v[4 + 2 * n] || 0));
          return [{k: "poly", rings: [ring.slice(0, -1)], dark: exp}];
        },
        5(v, T, exp) {
          if (v.length < 5 || !(v[4] >= 0)) throw Error("invalid polygon diameter " + v[4]);
          const n = polygonVertices(v[1]), ring = [];
          for (let k = 0; k < n; k++) { const ang = 2 * Math.PI * k / n; ring.push(T([v[2] + v[4] / 2 * Math.cos(ang), v[3] + v[4] / 2 * Math.sin(ang)], v[5] || 0)); }
          return [{k: "poly", rings: [ring], dark: exp}];
        },
        6(v, T, exp, ls, unitScale, ap) {
          if (v.length < 8 || !(v[2] >= 0 && v[3] >= 0 && v[4] >= 0 && v[5] >= 0 && v[6] >= 0 && v[7] >= 0))
            throw Error("invalid moire parameters");
          const [cx, cy, od, rw, gap, maxRings, ct, cl, r = 0] = v, out = [];
          // No ring past the centre: a ring step of zero would otherwise repeat the first ring forever.
          const rawCnt = Math.min(Math.max(0, Math.floor(maxRings || 0)), rw + gap > 0 ? Math.ceil(od / 2 / (rw + gap)) : 1);
          const cnt = Math.min(rawCnt, MAX_MOIRE_RINGS);
          if (rawCnt > MAX_MOIRE_RINGS)
            report(ap.code + ":6", "aperture D" + ap.code + " (" + ap.name + "): moire ring count " + rawCnt + " clamped to " + MAX_MOIRE_RINGS);
          let verts = 0;
          for (let k = 0; k < cnt; k++) {
            const ro = od / 2 - k * (rw + gap), ri = ro - rw;
            if (ro <= 0) break;
            if (ri <= 0) {
              const c = T([cx, cy], r);
              out.push({k: "circle", x: c[0], y: c[1], r: ro * unitScale * ls, dark: exp});
              break;
            }
            const maxRingSteps = Math.floor(MAX_MOIRE_VERTS / 4);
            const scaledRo = ro * unitScale;
            if (!Number.isFinite(scaledRo) || !Number.isFinite(ro * unitScale * ls)) throw Error("moire coordinate overflow");
            const rawSteps = Math.max(24, arcSteps(scaledRo, 2 * Math.PI, chord));
            const steps = Math.min(rawSteps, maxRingSteps);
            if (rawSteps > maxRingSteps)
              report(ap.code + ":6s", "aperture D" + ap.code + " (" + ap.name + "): moire ring steps " + rawSteps + " clamped to " + maxRingSteps);
            if (verts + 2 * steps > MAX_MOIRE_VERTS) {
              report(ap.code + ":6v", "aperture D" + ap.code + " (" + ap.name + "): moire exceeded vertex budget; truncated at " + k + (k === 1 ? " ring" : " rings"));
              break;
            }
            verts += 2 * steps;
            const outer = [], inner = [];
            for (let j = 0; j < steps; j++) { const ang = 2 * Math.PI * j / steps; outer.push(T([cx + ro * Math.cos(ang), cy + ro * Math.sin(ang)], r)); }
            for (let j = steps - 1; j >= 0; j--) { const ang = 2 * Math.PI * j / steps; inner.push(T([cx + ri * Math.cos(ang), cy + ri * Math.sin(ang)], r)); }
            out.push({k: "poly", rings: [outer, inner], dark: exp});
          }
          if (ct > 0 && cl > 0) {
            const hw = cl / 2, hh = ct / 2;
            out.push({k: "poly", rings: [[T([cx - hw, cy - hh], r), T([cx + hw, cy - hh], r), T([cx + hw, cy + hh], r), T([cx - hw, cy + hh], r)]], dark: exp});
            out.push({k: "poly", rings: [[T([cx - hh, cy - hw], r), T([cx + hh, cy - hw], r), T([cx + hh, cy + hw], r), T([cx - hh, cy + hw], r)]], dark: exp});
          }
          return out;
        },
        7(v, T, exp, ls, unitScale) {
          if (v.length < 5 || !(v[2] > 0 && v[3] >= 0 && v[4] >= 0 && v[2] > v[3]))
            throw Error("invalid thermal parameters");
          const [cx, cy, od, id, gap, r = 0] = v, ro = od / 2, ri = id / 2, g = gap / 2, out = [];
          if (!Number.isFinite(ro * unitScale * ls) || !Number.isFinite(ri * unitScale * ls)) throw Error("thermal coordinate overflow");
          if (g * Math.SQRT2 >= ro) return out;
          // Each quadrant is the annulus outside the gap's cross. When the gap's corner lies outside
          // the inner circle (g√2 ≥ ri) the inner edge is that corner, not an arc.
          const corner = g * Math.SQRT2 >= ri;
          const ao = Math.asin(Math.min(1, g / ro)), ai = corner ? 0 : Math.asin(g / ri);
          const no = arcSteps(ro * unitScale * ls, Math.PI / 2 - 2 * ao, chord), ni = corner ? 0 : arcSteps(ri * unitScale * ls, Math.PI / 2 - 2 * ai, chord);
          for (let q = 0; q < 4; q++) {
            const ring = [], a0 = q * Math.PI / 2, a1 = a0 + Math.PI / 2;
            for (let k = 0; k <= no; k++) { const t = a0 + ao + (a1 - a0 - 2 * ao) * k / no; ring.push(T([cx + ro * Math.cos(t), cy + ro * Math.sin(t)], r)); }
            if (corner) ring.push(T([cx + (q === 1 || q === 2 ? -g : g), cy + (q >= 2 ? -g : g)], r));
            else for (let k = ni; k >= 0; k--) { const t = a0 + ai + (a1 - a0 - 2 * ai) * k / ni; ring.push(T([cx + ri * Math.cos(t), cy + ri * Math.sin(t)], r)); }
            out.push({k: "poly", rings: [ring], dark: exp});
          }
          return out;
        }
      };
      PRIMITIVES[20] = PRIMITIVES[2];

      const apertureUnit = a => a.toMM ?? (st.toMM || 1);
      function apertureShapes(a, at, isDark, lm, lr, ls, attrs) {
        const [x, y] = at, unitScale = apertureUnit(a), p = a.params.map(v => v * unitScale), out = [];
        const hasXf = lm !== "N" || lr !== 0 || ls !== 1;
        const Tloc = q => hasXf ? transformPt(q, x, y, lm, lr, ls) : [x + q[0], y + q[1]];
        const pushShape = sh => {
          if (!isFiniteShape(sh)) {
            report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
            return;
          }
          sh.apCode = a.code;
          if (attrs) sh.attrs = attrs;
          out.push(sh);
        };
        // A hole is not part of the aperture: objects under it stay visible (Ucamco Gerber Layer Format
        // Specification 2024.05, 4.4.6 Transparency of Holes). A holed aperture is one polygon whose
        // inner ring is the hole. The specification has the hole strictly inside the aperture: one
        // that reaches the aperture's inscribed radius is invalid, warned once and not drawn.
        const holed = (outer, h, inscribed) => {
          if (!(h > 0)) return false;
          if (!Number.isFinite(h) || !Number.isFinite(inscribed) || !Number.isFinite(h / 2 * ls)) {
            report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
            return true;
          }
          if (h / 2 >= inscribed) {
            report(a.code, "aperture D" + a.code + ": hole does not fit inside the aperture; its flashes are not drawn");
            return true;
          }
          const ring = outer(), hole = circlePoly(x, y, h / 2 * ls, chord);
          if (!ring.length || !hole.length) {
            report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
            return true;
          }
          if (ringArea2(ring) < 0) ring.reverse();
          pushShape({k: "poly", rings: [ring, hole.reverse()], dark: isDark});
          return true;
        };
        if (a.type === "C") {
          const rad = p[0] / 2 * ls;
          if (!Number.isFinite(rad)) report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
          else if (!holed(() => circlePoly(x, y, rad, chord), p[1], p[0] / 2)) pushShape({k: "circle", x, y, r: rad, dark: isDark});
        } else if (a.type === "R") {
          const w = p[0] / 2, h = p[1] / 2, ring = () => [Tloc([-w, -h]), Tloc([w, -h]), Tloc([w, h]), Tloc([-w, h])];
          if (!Number.isFinite(w) || !Number.isFinite(h)) report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
          else if (!holed(ring, p[2], Math.min(w, h))) pushShape({k: "poly", rings: [ring()], dark: isDark});
        } else if (a.type === "O") {
          const w = p[0], h = p[1], r = Math.min(w, h) / 2, sr = r * ls;
          if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(sr)) {
            report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
          } else {
            const a1 = w >= h ? Tloc([-(w / 2 - r), 0]) : Tloc([0, -(h / 2 - r)]);
            const a2 = w >= h ? Tloc([w / 2 - r, 0]) : Tloc([0, h / 2 - r]);
            const ring = () => hull([...circlePoly(a1[0], a1[1], sr, chord), ...circlePoly(a2[0], a2[1], sr, chord)]);
            if (!holed(ring, p[2], r)) pushShape({k: "capsule", x1: a1[0], y1: a1[1], x2: a2[0], y2: a2[1], r: sr, dark: isDark});
          }
        } else if (a.type === "P") {
          const R = p[0] / 2, n = polygonVertices(a.params[1]), r0 = a.params[2] || 0, ring = [];
          if (!Number.isFinite(R)) report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
          else {
            for (let k = 0; k < n; k++) { const ang = (r0 + 360 * k / n) * Math.PI / 180; ring.push(Tloc([R * Math.cos(ang), R * Math.sin(ang)])); }
            if (!holed(() => ring, (a.params[3] || 0) * unitScale, R * Math.cos(Math.PI / n))) pushShape({k: "poly", rings: [ring], dark: isDark});
          }
        } else if (a.type === "M") {
          // Exposure off erases only within the same macro (4.5.1, Exposure Parameter): with any
          // such primitive the flash is one group whose primitives keep their exposure as `dark`.
          const xfKey = lm + " " + lr + " " + ls + " " + unitScale;
          let byXf = macroLocalCache.get(a);
          if (!byXf) macroLocalCache.set(a, byXf = new Map());
          let localParts = byXf.get(xfKey);
          if (!localParts) {
            const vars = [0, ...a.params];
            localParts = [];
            const T0 = (q, r) => {
              const t = rot(q, r);
              const u = [t[0] * unitScale, t[1] * unitScale];
              return hasXf ? transformPt(u, 0, 0, lm, lr, ls) : u;
            };
            for (const prim of a.macro || []) {
              // A malformed primitive is left out of the flash; the rest of the file still reads.
              try {
                if (prim.assign) { vars[prim.assign] = evalExpr(prim.expr, vars); continue; }
                const v = prim.args.map(e => evalExpr(e, vars)), code = prim.code;
                if (code === 0) continue;
                // Primitives 6 (Moiré) and 7 (Thermal) have no exposure parameter: always on.
                const exp = code === 6 || code === 7 || v[0] !== 0;
                const make = PRIMITIVES[code];
                if (make) {
                  for (const sh of make(v, T0, exp, ls, unitScale, a)) {
                    if (isFiniteShape(sh)) localParts.push(sh);
                    else report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
                  }
                } else warnings.push("macro primitive " + code + " is not supported");
              } catch (e) {
                if (prim.assign) vars[prim.assign] = NaN;
                report(a.code + ":" + (prim.code ?? "$" + prim.assign), "aperture D" + a.code + " (" + a.name + "): " +
                  (e instanceof RangeError ? "macro expression is too deeply nested" : e.message) + "; that primitive is not drawn");
              }
            }
            byXf.set(xfKey, localParts);
          }
          const parts = [];
          for (const lp of localParts) {
            const moved = moveShape(lp, x, y);
            if (isFiniteShape(moved)) parts.push(moved);
            else report("overflow:ap:" + a.code, "aperture D" + a.code + " coordinate overflow; object dropped");
          }
          if (!parts.length) return out;
          if (parts.every(sh => sh.dark)) for (const sh of parts) { sh.dark = isDark; pushShape(sh); }
          else pushShape({k: "group", shapes: parts, dark: isDark, _local: localParts, _ox: x, _oy: y});
        } else if (a.type === "B") {
          for (const s of a.block.shapes) {
            const sh = transformShape(s, x, y, lm, lr, ls, isDark ? s.dark : !s.dark, mergeAttrs(s.attrs, attrs));
            if (!isFiniteShape(sh)) {
              report("overflow:ab:" + a.code, "block aperture D" + a.code + " coordinate overflow; object dropped");
              continue;
            }
            if (!sh.apCode) sh.apCode = a.code;
            out.push(sh);
          }
        } else warnings.push("aperture type " + a.type + " is not supported");
        return out;
      }

      // The swept outline depends only on the aperture and the object transformation.
      const sweeps = new WeakMap();
      function sweepOf(a, c) {
        const key = c.lm + " " + c.lr + " " + c.ls + " " + apertureUnit(a);
        let byXf = sweeps.get(a);
        if (!byXf) sweeps.set(a, byXf = new Map());
        if (!byXf.has(key)) byXf.set(key, sweepShape(a, c));
        return byXf.get(key);
      }
      function sweepShape(a, c) {
        const p = a.params.map(v => v * apertureUnit(a));
        const hasXf = c.lm !== "N" || c.lr !== 0 || c.ls !== 1;
        const T = q => hasXf ? transformPt(q, 0, 0, c.lm, c.lr, c.ls) : q;
        if (a.type === "C") { const r = p[0] / 2 * c.ls; return Number.isFinite(r) ? {r} : null; }
        if (a.type === "R") {
          const w = p[0] / 2, h = p[1] / 2, poly = [[-w, -h], [w, -h], [w, h], [-w, h]].map(T);
          return poly.every(isFinitePt) ? {poly} : null;
        }
        if (a.type === "O") {
          const r = Math.min(p[0], p[1]) / 2;
          if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(r)) return null;
          const pts = [...circlePoly(-(p[0] / 2 - r), 0, r, chord), ...circlePoly(p[0] / 2 - r, 0, r, chord)].map(q => p[0] >= p[1] ? q : [q[1], q[0]]).map(T);
          return pts.length && pts.every(isFinitePt) ? {poly: hull(pts)} : null;
        }
        warnings.push("drawing with a non-circular, non-rectangular aperture: swept as its bounding circle");
        const r = Math.max(p[0] || 0, p[1] || 0) / 2 * c.ls;
        return Number.isFinite(r) ? {r} : null;
      }
      const sweepWidth = (a, c) => (a.type === "C" ? a.params[0] : Math.min(a.params[0] || 0, a.params[1] ?? a.params[0] ?? 0)) * apertureUnit(a) * (c?.ls ?? 1);
      function segment(a, b, c) {
        if (!c.ap) { warnings.push("draw without an aperture"); return false; }
        const s = sweepOf(c.ap, c);
        if (!s) { report("overflow:draw", "draw coordinate overflow; object dropped"); return false; }
        const base = s.r != null
          ? {k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: s.r, dark: c.dark, apCode: c.ap.code}
          : {k: "poly", rings: [hull([...s.poly.map(q => [a[0] + q[0], a[1] + q[1]]), ...s.poly.map(q => [b[0] + q[0], b[1] + q[1]])])], dark: c.dark, apCode: c.ap.code};
        if (!isFiniteShape(base)) { report("overflow:draw", "draw coordinate overflow; object dropped"); return false; }
        if (st.objAttrs) base.attrs = st.objAttrs;
        c.shapes.push(base);
        return true;
      }
      function arcTo(to, ij, c) {
        const cw = c.interp === "G02";
        let center;
        if (c.quadrant === "G75") {
          center = [c.cur[0] + ij[0], c.cur[1] + ij[1]];
          if (!isFinitePt(center)) { report("overflow:arc", "arc coordinate overflow; object dropped"); return null; }
        } else {
          let best = null;
          for (const sx of [1, -1]) for (const sy of [1, -1]) {
            const cc = [c.cur[0] + sx * Math.abs(ij[0]), c.cur[1] + sy * Math.abs(ij[1])];
            if (!isFinitePt(cc)) continue;
            const r1 = Math.hypot(c.cur[0] - cc[0], c.cur[1] - cc[1]), r2 = Math.hypot(to[0] - cc[0], to[1] - cc[1]);
            if (!Number.isFinite(r1) || !Number.isFinite(r2)) continue;
            const a0 = Math.atan2(c.cur[1] - cc[1], c.cur[0] - cc[0]), a1 = Math.atan2(to[1] - cc[1], to[0] - cc[0]);
            let sw = cw ? a0 - a1 : a1 - a0; while (sw < 0) sw += 2 * Math.PI;
            const e = Math.abs(r1 - r2) + (sw > Math.PI / 2 + 1e-6 ? 1e3 : 0);
            if (!best || e < best.e) best = {e, cc};
          }
          if (!best) { report("overflow:arc", "arc coordinate overflow; object dropped"); return null; }
          center = best.cc;
        }
        const arc = arcPoints(c.cur, to, center, cw, c.quadrant === "G75", chord);
        if (!Number.isFinite(arc.radius) || !arc.points.length || !arc.points.every(isFinitePt)) {
          report("overflow:arc", "arc coordinate overflow; object dropped");
          return null;
        }
        if (options.verifyArcs) {
          const tick = Math.hypot(10 ** -st.fmt.x[1], 10 ** -st.fmt.y[1]) * st.toMM;
          if (!arc.radius || !arc.points.length || arc.radiusMismatch > 2 * tick + 1e-9)
            warnings.push("invalid circular interpolation");
        }
        return {...arc, centre: center};
      }
      function closeRegion(c) {
        if (c.contour && c.contour.length >= 3) c.contours.push(c.contour);
        c.contour = null;
      }
      function endSR(c) {
        const sr = c.srStack.pop();
        if (!sr) return;
        const block = c.shapes.slice(sr.start), fl = c.flashes.slice(sr.flashStart);
        const dr = c.draws.slice(sr.drawStart), rg = c.regions.slice(sr.regionStart);
        if (c.shapes.length + (sr.x * sr.y - 1) * (block.length + fl.length + dr.length + rg.length) > MAX_OBJECTS) {
          warnings.push("step and repeat " + sr.x + "x" + sr.y + " is too large to expand; drawn once");
          return;
        }
        let addedRegions = 0, addedDraws = 0, addedFlashCmds = 0;
        for (let xi = 0; xi < sr.x; xi++) for (let yi = 0; yi < sr.y; yi++) {
          if (!xi && !yi) continue;
          const dx = xi * sr.i, dy = yi * sr.j;
          if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
            report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped");
            continue;
          }
          const moved = new Map();
          for (const s of block) {
            const m = moveShape(s, dx, dy);
            if (isFiniteShape(m)) { moved.set(s, m); c.shapes.push(m); }
            else report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped");
          }
          // A flash's shapes are the film's own shapes (block children excepted): its copies are too.
          for (const f of fl) {
            const fx = f.x + dx, fy = f.y + dy;
            if (!Number.isFinite(fx) || !Number.isFinite(fy)) { report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped"); continue; }
            const fShapes = [];
            let ok = true;
            for (const s of f.shapes) {
              const m = moved.get(s) ?? moveShape(s, dx, dy);
              if (isFiniteShape(m)) fShapes.push(m); else { ok = false; break; }
            }
            if (!ok) { report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped"); continue; }
            c.flashes.push({...f, x: fx, y: fy, shapes: fShapes});
            if (!f.fromBlock) addedFlashCmds++;
          }
          for (const d of dr) {
            const pts = d.points.map(p => [p[0] + dx, p[1] + dy]);
            if (pts.every(isFinitePt)) { c.draws.push({...d, points: pts}); addedDraws++; }
            else report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped");
          }
          for (const r of rg) {
            const ring = r.ring.map(p => [p[0] + dx, p[1] + dy]);
            if (ring.every(isFinitePt)) { c.regions.push({...r, ring}); addedRegions++; }
            else report("overflow:sr", "step and repeat coordinate overflow; overflowing copies dropped");
          }
        }
        c.regionCount += addedRegions;
        c.drawCount += addedDraws;
        c.flashCount += addedFlashCmds;
      }
      function flushAllSR(c) {
        while (c.srStack.length) endSR(c);
      }

      // Extended commands (Gerber 2024.05, chapter 4): the first whose test matches the command handles it.
      // AM takes the rest of its block as the macro body and returns true.
      const EXTENDED = [
        [h => h.startsWith("AM"), (head, c, rest) => {
          const prims = [];
          for (const line of rest) {
            const t = line.trim();
            if (!t || t.startsWith("0 ") || t === "0") continue;
            const asg = /^\$(\d+)=(.*)$/.exec(t);
            if (asg) { prims.push({assign: +asg[1], expr: asg[2]}); continue; }
            const parts = t.split(","), rawCode = parts[0].trim();
            const code = /^\d+$/.test(rawCode) ? +rawCode : NaN;
            if (!Number.isInteger(code)) {
              warnings.push("aperture macro " + head.slice(2) + " has invalid primitive code " + rawCode);
              continue;
            }
            prims.push({code, args: parts.slice(1)});
          }
          macros.set(head.slice(2), prims);
          return true;
        }],
        [h => h.startsWith("FS"), (head, c) => {
          const m = /^FS([LTD])?([AI])?(?:N\d)?(?:G\d)?X(\d)(\d)Y(\d)(\d)/.exec(head);
          if (!m) { warnings.push("bad FS " + head); return; }
          st.fmt = {zeros: m[1] === "T" ? "T" : "L", mode: m[2] === "I" ? "I" : "A", x: [+m[3], +m[4]], y: [+m[5], +m[6]]};
          c.incremental = st.fmt.mode === "I";
        }],
        [h => h.startsWith("MO"), head => setUnits(head.slice(2) === "IN" ? "in" : "mm")],
        [h => h.startsWith("AD"), head => {
          const m = /^ADD(\d+)([^,]+)(?:,(.*))?$/.exec(head);
          if (!m) { warnings.push("bad AD " + head); return; }
          const code = +m[1], name = m[2];
          const params = m[3] ? m[3].split("X").map(s => s === "" ? NaN : Number(s)) : [];
          const std = /^[CROP]$/.test(name), need = name === "C" ? 1 : 2;
          const holeIdx = name === "C" ? 1 : name === "P" ? 3 : 2;
          // C, R, O and P need their sizes (Gerber 2024.05, 4.4): without them nothing can be drawn.
          const badStd = std && !(params.length >= need && params.every(Number.isFinite) &&
            params.slice(0, need).every(v => v >= 0) && (params.length <= holeIdx || params[holeIdx] >= 0));
          const badMacro = !std && !params.every(Number.isFinite);
          if (badStd || badMacro) {
            warnings.push("aperture D" + m[1] + " " + name + " has invalid sizes " + (m[3] ?? "(none)"));
            apertures.delete(code);
            invalidApertures.add(code);
            return;
          }
          invalidApertures.delete(code);
          apertures.set(code, {code, type: std ? name : "M", name, params, toMM: st.toMM, macro: std ? null : macros.get(name), fn: st.apFn, attrs: Object.keys(apAttrs).length ? {...apAttrs} : null});
          if (!std && !macros.has(name)) warnings.push("aperture macro " + name + " is not defined");
        }],
        [h => h.startsWith("AB"), (head, c) => {
          if (head === "AB") {
            if (abSkipDepth > 0) { abSkipDepth--; return; }
            if (ctxStack.length > 1) {
              flushAllSR(c);
              if (c.region) warnings.push("aperture block ended inside a region");
              ctxStack.pop();
              invalidApertures.delete(c.blockCode);
              apertures.set(c.blockCode, {code: c.blockCode, type: "B", name: "AB" + c.blockCode, params: [], toMM: st.toMM, block: c, fn: st.apFn});
            } else warnings.push("unexpected %AB*% outside aperture block");
            return;
          }
          const m = /^ABD(\d+)$/.exec(head);
          if (!m) { warnings.push("bad AB " + head); return; }
          if (abSkipDepth > 0 || ctxStack.length >= MAX_AB_DEPTH) {
            abSkipDepth++;
            report("ab:depth", "aperture block nesting exceeded " + MAX_AB_DEPTH + " levels; inner blocks skipped");
            return;
          }
          ctxStack.push(makeCtx(+m[1]));
        }],
        [h => h.startsWith("LP"), (head, c) => { c.dark = head[2] !== "C"; }],
        [h => h === "LMN" || h === "LMX" || h === "LMY" || h === "LMXY", (head, c) => { c.lm = head.slice(2); }],
        [h => /^LR[+-]?(?:\d+\.?\d*|\.\d+)$/.test(h), (head, c) => { const v = +head.slice(2); if (Number.isFinite(v)) c.lr = v; else warnings.push("bad LR " + head); }],
        [h => /^LS[\d.]+$/.test(h), (head, c) => { const v = +head.slice(2); if (v > 0 && Number.isFinite(v)) c.ls = v; else warnings.push("bad LS " + head); }],
        [h => h.startsWith("SR"), (head, c) => {
          if (head === "SR") { endSR(c); return; }
          const m = /^SRX(\d+)Y(\d+)(?:I([+-]?(?:\d+\.?\d*|\.\d+)))?(?:J([+-]?(?:\d+\.?\d*|\.\d+)))?$/.exec(head);
          if (!m) { warnings.push("bad SR " + head); return; }
          const rx = +m[1], ry = +m[2], si = m[3] != null ? +m[3] : 0, sj = m[4] != null ? +m[4] : 0;
          const stepI = si * (st.toMM || 1), stepJ = sj * (st.toMM || 1);
          if (!(rx >= 1 && ry >= 1 && Number.isFinite(stepI) && Number.isFinite(stepJ) && (rx === 1 || m[3] != null) && (ry === 1 || m[4] != null))) {
            warnings.push("bad SR repeat " + head);
            return;
          }
          // Per Gerber 2024.05 4.10.2, %SR blocks never nest: a new %SR closes the previous one first.
          endSR(c);
          if (rx === 1 && ry === 1) return;
          c.srStack.push({x: rx, y: ry, i: stepI, j: stepJ, start: c.shapes.length, flashStart: c.flashes.length, drawStart: c.draws.length, regionStart: c.regions.length});
        }],
        [h => h.startsWith("TF"), head => { const [k, ...v] = head.slice(2).split(","); attributes.file[k] = v.join(","); }],
        [h => h.startsWith("TA"), head => {
          const [k, ...v] = head.slice(2).split(","), val = v.join(",");
          apAttrs[k] = val;
          if (k === ".AperFunction") st.apFn = val;
        }],
        [h => h.startsWith("TD"), head => {
          const k = head.slice(2);
          if (!k) {
            st.apFn = null;
            for (const key of Object.keys(apAttrs)) delete apAttrs[key];
            for (const key of Object.keys(objAttrs)) delete objAttrs[key];
            syncObjAttrs();
          } else {
            delete apAttrs[k];
            if (k === ".AperFunction") st.apFn = null;
            if (Object.hasOwn(objAttrs, k)) { delete objAttrs[k]; syncObjAttrs(); }
          }
        }],
        [h => h.startsWith("TO"), head => {
          const [k, ...v] = head.slice(2).split(",");
          objAttrs[k] = v.join(",");
          syncObjAttrs();
        }],
        [h => /^(IP|MI|OF|SF|IR|AS|IN|LN)/.test(h), head => {
          if (!isIdentityImageCmd(head)) warnings.push("deprecated image command " + head + " is ignored");
        }],
        [h => /^L[MRS]/.test(h), head => warnings.push("bad object transformation " + head)],
        [() => true, head => warnings.push("unknown extended command " + head.slice(0, 12))]
      ];
      function extended(cmds, c) {
        for (let ci = 0; ci < cmds.length; ci++) {
          const head = cmds[ci];
          if (abSkipDepth > 0 && !head.startsWith("AB")) continue;
          if (EXTENDED.find(([test]) => test(head))[1](head, c, cmds.slice(ci + 1))) break;
        }
      }
      // G codes (Gerber 2024.05, 4.7 and 8.1): modal interpolation, quadrant mode, regions, units, notation.
      function gCode(code, c) {
        if (code === 1 || code === 2 || code === 3) c.interp = "G0" + code;
        else if (code === 74 || code === 75) c.quadrant = "G" + code;
        else if (code === 36) { c.region = true; c.contour = null; c.contours = []; }
        else if (code === 37) {
          closeRegion(c);
          if (c.contours.length) {
            for (const ring of c.contours) {
              if (!ring.every(isFinitePt)) { report("overflow:region", "region coordinate overflow; object dropped"); continue; }
              const sh = {k: "poly", rings: [ring], dark: c.dark};
              if (st.objAttrs) sh.attrs = st.objAttrs;
              c.shapes.push(sh);
              c.regions.push({ring, dark: c.dark, ...(st.objAttrs ? {attrs: st.objAttrs} : {})});
              c.regionCount++;
            }
          }
          c.region = false; c.contours = [];
        } else if (code === 70) setUnits("in");
        else if (code === 71) setUnits("mm");
        else if (code === 90) c.incremental = false;
        else if (code === 91) c.incremental = true;
        else if (code === 54 || code === 55) { /* deprecated select prefix */ }
        else warnings.push("G" + code + " is not supported");
      }
      // D01: a draw, or a contour edge inside a region.
      function interpolate(to, ij, c) {
        if (c.region) {
          if (!c.contour) c.contour = [c.cur.slice()];
          if (c.interp === "G01") c.contour.push(to.slice());
          else {
            const arc = arcTo(to, ij, c);
            if (!arc) return;
            c.arcRegionCount++;
            c.contour.push(...arc.points);
          }
          return;
        }
        if (c.apInvalid) return;
        const attrs = st.objAttrs;
        if (c.interp === "G01") {
          if (!segment(c.cur, to, c)) return;
          c.drawCount++;
          const w = c.ap ? sweepWidth(c.ap, c) : 0;
          if (Number.isFinite(w)) c.draws.push({points: [c.cur.slice(), to.slice()], ap: c.ap, width: w, dark: c.dark, ...(attrs ? {attrs} : {})});
          return;
        }
        const arc = arcTo(to, ij, c);
        if (!arc) return;
        const pts = arc.points;
        const s = c.ap && sweepOf(c.ap, c);
        if (!s) { report("overflow:draw", "draw coordinate overflow; object dropped"); return; }
        c.drawCount++;
        c.arcDrawCount++;
        // A round pen on a true circle stays one arc shape; anything else is swept chord by chord.
        if (s.r != null && arc.radiusMismatch <= chord) {
          const sh = {k: "arc", x1: c.cur[0], y1: c.cur[1], x2: to[0], y2: to[1], cx: arc.centre[0], cy: arc.centre[1], R: arc.radius, a0: arc.a0, da: arc.da, r: s.r, dark: c.dark, apCode: c.ap.code};
          if (isFiniteShape(sh)) {
            if (attrs) sh.attrs = attrs;
            c.shapes.push(sh);
          } else report("overflow:arc", "arc coordinate overflow; object dropped");
        } else {
          let p0 = c.cur;
          for (const q of pts) { segment(p0, q, c); p0 = q; }
        }
        const w = c.ap ? sweepWidth(c.ap, c) : 0;
        if (Number.isFinite(w)) c.draws.push({points: [c.cur.slice(), ...pts], ap: c.ap, width: w, dark: c.dark, arc: true, ...(attrs ? {attrs} : {})});
      }
      // D03: flash the current aperture; a block aperture also records its flashes, draws and regions.
      function flash(to, c) {
        if (c.apInvalid) return;
        if (!c.ap) { warnings.push("flash without an aperture"); return; }
        if (c.ap.type === "B") {
          const b = c.ap.block;
          const add = 1 + b.shapes.length + b.flashes.length + b.draws.length + b.regions.length;
          const curWork = c.shapes.length + c.flashes.length + c.draws.length + c.regions.length;
          if (curWork + add > MAX_BLOCK_OBJECTS || totalBlockObjects + add > MAX_BLOCK_OBJECTS) {
            report("B" + c.ap.code, "block aperture D" + c.ap.code + " flashed too often to expand; later flashes are not drawn");
            return;
          }
          totalBlockObjects += add;
        }
        const attrs = st.objAttrs;
        const shapeMap = c.ap.type === "B" ? new Map() : null;
        let s;
        if (c.ap.type === "B") {
          s = [];
          for (const bs of c.ap.block.shapes) {
            const sh = transformShape(bs, to[0], to[1], c.lm, c.lr, c.ls, c.dark ? bs.dark : !bs.dark, mergeAttrs(bs.attrs, attrs));
            if (!isFiniteShape(sh)) {
              report("overflow:ab:" + c.ap.code, "block aperture D" + c.ap.code + " coordinate overflow; object dropped");
              continue;
            }
            if (!sh.apCode) sh.apCode = c.ap.code;
            shapeMap.set(bs, sh);
            s.push(sh);
          }
        } else {
          s = apertureShapes(c.ap, to, c.dark, c.lm, c.lr, c.ls, attrs);
          if (!s.length && warned.has("overflow:ap:" + c.ap.code)) return;
        }
        if (c.shapes.length + s.length > MAX_OBJECTS) {
          report("O" + c.ap.code, "aperture D" + c.ap.code + " exceeded maximum object count; later flashes are not drawn");
          return;
        }
        c.shapes.push(...s);
        c.flashCount++;
        c.flashes.push({x: to[0], y: to[1], ap: c.ap, shapes: s, dark: c.dark, fn: c.ap.fn, ...(attrs ? {attrs} : {})});
        if (c.ap.type !== "B") return;
        const b = c.ap.block;
        for (const bf of b.flashes) {
          const p = transformPt([bf.x, bf.y], to[0], to[1], c.lm, c.lr, c.ls);
          if (!isFinitePt(p)) { report("overflow:ab:" + c.ap.code, "block aperture D" + c.ap.code + " coordinate overflow; object dropped"); continue; }
          const fAttrs = mergeAttrs(bf.attrs, attrs);
          const fShapes = [];
          let ok = true;
          for (const bs of bf.shapes) {
            const mapped = shapeMap.get(bs);
            if (mapped) { fShapes.push(mapped); continue; }
            const ts = transformShape(bs, to[0], to[1], c.lm, c.lr, c.ls, c.dark ? bs.dark : !bs.dark, fAttrs);
            if (isFiniteShape(ts)) fShapes.push(ts); else { ok = false; break; }
          }
          if (!ok) { report("overflow:ab:" + c.ap.code, "block aperture D" + c.ap.code + " coordinate overflow; object dropped"); continue; }
          c.flashes.push({x: p[0], y: p[1], ap: bf.ap, shapes: fShapes, dark: c.dark ? bf.dark : !bf.dark, fn: bf.fn, fromBlock: true, ...(fAttrs ? {attrs: fAttrs} : {})});
        }
        for (const bd of b.draws) {
          const dAttrs = mergeAttrs(bd.attrs, attrs);
          const pts = bd.points.map(q => transformPt(q, to[0], to[1], c.lm, c.lr, c.ls));
          const w = bd.width * c.ls;
          if (!pts.every(isFinitePt) || !Number.isFinite(w)) { report("overflow:ab:" + c.ap.code, "block aperture D" + c.ap.code + " coordinate overflow; object dropped"); continue; }
          c.draws.push({...bd, points: pts, width: w, dark: c.dark ? bd.dark : !bd.dark, ...(dAttrs ? {attrs: dAttrs} : {})});
        }
        for (const br of b.regions) {
          const rAttrs = mergeAttrs(br.attrs, attrs);
          const ring = br.ring.map(q => transformPt(q, to[0], to[1], c.lm, c.lr, c.ls));
          if (!ring.every(isFinitePt)) { report("overflow:ab:" + c.ap.code, "block aperture D" + c.ap.code + " coordinate overflow; object dropped"); continue; }
          c.regions.push({ring, dark: c.dark ? br.dark : !br.dark, ...(rAttrs ? {attrs: rAttrs} : {})});
        }
      }
      // One word command; true at M02 (end of file).
      function word(w, c) {
        if (abSkipDepth > 0) return false;
        if (w === "M02" || w === "M00" || w === "M01") return w === "M02";
        let g;
        while ((g = /^G(\d+)/.exec(w))) { gCode(+g[1], c); w = w.slice(g[0].length); }
        if (!w) return;
        const dm = /^D(\d+)$/.exec(w);
        if (dm && +dm[1] >= 10) {
          const code = +dm[1];
          c.ap = apertures.get(code) || null;
          c.apInvalid = !c.ap && invalidApertures.has(code);
          if (!c.ap && !c.apInvalid) warnings.push("D" + dm[1] + " selected but not defined");
          return;
        }
        const m = /^(?:X([+-]?[\d.]+))?(?:Y([+-]?[\d.]+))?(?:I([+-]?[\d.]+))?(?:J([+-]?[\d.]+))?(?:D0*([123]))?$/.exec(w);
        if (!m) { warnings.push("unparsed block " + w.slice(0, 20)); return; }
        const dx = m[1] != null ? coord(m[1], "x") : null, dy = m[2] != null ? coord(m[2], "y") : null;
        const ix = m[3] != null ? coord(m[3], "x") : 0, iy = m[4] != null ? coord(m[4], "y") : 0;
        if ((dx != null && !Number.isFinite(dx)) || (dy != null && !Number.isFinite(dy)) || !Number.isFinite(ix) || !Number.isFinite(iy)) {
          warnings.push("invalid coordinate in " + w.slice(0, 20));
          return;
        }
        const to = c.incremental ? [c.cur[0] + (dx ?? 0), c.cur[1] + (dy ?? 0)] : [dx ?? c.cur[0], dy ?? c.cur[1]];
        if (!isFinitePt(to)) {
          report("overflow:coord", "coordinate overflow; object dropped");
          return;
        }
        const ij = [ix, iy];
        if (m[5]) c.lastD = +m[5];
        const d = m[5] ? +m[5] : (m[1] != null || m[2] != null ? c.lastD : 0);
        if (d === 2 && c.region) { closeRegion(c); c.contour = [to.slice()]; }
        if (d === 1) interpolate(to, ij, c);
        if (d) c.cur = to;
        if (d === 3) flash(to, c);
      }
      let ended = false;
      for (const cmd of gerberCommands(text, warnings)) {
        const c = ctx();
        if (cmd.ext) extended(cmd.ext, c);
        else if (word(cmd.word, c)) { ended = true; break; }
      }
      if (!ended) warnings.push("no M02 at the end of the file; it may be truncated");
      while (ctxStack.length > 1) {
        const orphan = ctxStack.pop();
        warnings.push("unterminated aperture block D" + orphan.blockCode);
        flushAllSR(orphan);
      }
      const root = ctxStack[0];
      flushAllSR(root);
      if (root.region) warnings.push("file ended inside a region");
      return {
        units: st.units, format: st.fmt, shapes: root.shapes, flashes: root.flashes, draws: root.draws, regions: root.regions,
        regionCount: root.regionCount, drawCount: root.drawCount, flashCount: root.flashCount,
        arcDrawCount: root.arcDrawCount, arcRegionCount: root.arcRegionCount,
        apertures, attributes, warnings, bbox: bboxOf(root.shapes), contentBox: bboxOf(root.shapes, false)
      };
    }

    // -----------------------------------------------------------------------
    // Excellon parser. Returns {units, tools: {T: {d, plated}}, hits: [{x, y, d, tool, plated}],
    // slots: [{a, b, d, tool, plated, arc?: {cx, cy, R, a0, da}}], warnings}.
    // Body lines are read as words (a letter and its number) up to any ; comment. Routed arcs follow
    // Ucamco's XNC Format Specification 2021.11, 3.13-3.14 (G02/G03 X Y A, arc up to a half turn,
    // radius modal), with I/J as the centre offset from the start; R#X#Y# repeats the last hole #
    // times by that step.
    // Zero mode: LZ or TZ on the INCH/METRIC line, or KiCad's "; FORMAT={3:3/ ... / suppress leading
    // zeros}" comment. A file that states neither is read with leading zeros omitted (TZ), as EAGLE
    // writes it, and says so whenever that choice changes a coordinate (a short, non-zero coordinate
    // without a decimal point). Nothing outside the corpus settles the default: from memory, and not
    // checked, gerbv guesses the mode from the digit counts when the header is silent.
    function parseExcellonComment(t, st) {
      const ff = /FILE_FORMAT=(\d):(\d)/.exec(t); if (ff) st.fmt = [+ff[1], +ff[2]];
      const kf = /FORMAT=\{(\d):(\d)\/[^/}]*\/[^/}]*\/\s*(suppress leading zeros|suppress trailing zeros|keep zeros)/i.exec(t);
      if (kf) { st.fmt = [+kf[1], +kf[2]]; st.zeros ||= /leading/i.test(kf[3]) ? "TZ" : /trailing/i.test(kf[3]) ? "LZ" : "KEEP"; }
      const ty = /TYPE=(PLATED|NON_PLATED)/.exec(t); if (ty) st.plated = ty[1] === "PLATED";
      const x2ff = /#@!\s*TF\.FileFunction,(.+)$/.exec(t);
      if (x2ff) {
        const val = x2ff[1].trim();
        st.fileAttrs[".FileFunction"] = val;
        if (/^(Plated|NonPlated)(?:,|$)/.test(val)) st.plated = val.startsWith("Plated");
      } else {
        const x2 = /TF\.FileFunction,(Plated|NonPlated)/.exec(t); if (x2) st.plated = x2[1] === "Plated";
      }
    }

    function parseExcellon(text) {
      const warnings = [], tools = {}, hits = [], slots = [], missingTools = new Set(), warned = new Set();
      const st = {fmt: null, zeros: null, plated: null, fileAttrs: {}};
      const report = (k, msg) => { if (!warned.has(k)) { warned.add(k); warnings.push(msg); } };
      let units = null, header = false, tool = null, cur = [0, 0], route = false, routeStart = null, incremental = false;
      let motion = 1, radius = null, ended = false, zerosAssumed = false, repeatSteps = 0;
      const scale = () => units === "in" ? MM_PER_IN : 1;
      function selectedTool() {
        const cutter = tools[tool];
        if (!cutter && !missingTools.has(tool)) {
          warnings.push(tool == null ? "drill coordinate without a selected tool" : "T" + tool + " has no defined diameter");
          missingTools.add(tool);
        }
        return cutter;
      }
      function num(s) {
        if (s == null) return null;
        if (s.includes(".")) return +s * scale();
        const f = st.fmt || (units === "in" ? [2, 4] : [3, 3]), neg = s.startsWith("-"), dg = s.replace(/^[+-]/, "");
        if (!st.zeros && dg.length < f[0] + f[1] && +dg) zerosAssumed = true;
        const v = st.zeros === "LZ" ? +dg.padEnd(f[0] + f[1], "0") / 10 ** f[1] : +dg / 10 ** f[1];
        return (neg ? -v : v) * scale();
      }
      function target(w, from) {
        const x = w.X != null ? num(w.X) : null, y = w.Y != null ? num(w.Y) : null;
        const p = incremental ? [from[0] + (x ?? 0), from[1] + (y ?? 0)] : [x ?? from[0], y ?? from[1]];
        return p.every(Number.isFinite) ? p : null;
      }
      function slot(a, b, arc) {
        const cutter = selectedTool();
        if (cutter) slots.push({a, b, d: cutter.d, tool, plated: cutter.plated ?? st.plated, ...(arc ? {arc} : {})});
      }
      function routedArc(a, b, w, cw) {
        let c;
        if (w.I != null || w.J != null) c = [a[0] + (num(w.I) ?? 0), a[1] + (num(w.J) ?? 0)];
        else {
          if (w.A != null) radius = num(w.A);
          const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy);
          if (!(radius > 0) || !(d > 0)) { warnings.push("routed arc without a radius or with coincident ends"); return null; }
          if (d > 2 * radius) warnings.push("routed arc radius is shorter than half its chord; drawn as a half turn");
          const h = Math.sqrt(Math.max(0, radius * radius - d * d / 4)) * (cw ? -1 : 1);
          c = [(a[0] + b[0]) / 2 - h * dy / d, (a[1] + b[1]) / 2 + h * dx / d];
        }
        if (!c.every(Number.isFinite)) { warnings.push("invalid routed arc"); return null; }
        const {radius: R, a0, da} = arcPoints(a, b, c, cw, true, CHORD);
        if (!Number.isFinite(R) || !Number.isFinite(a0) || !Number.isFinite(da)) { warnings.push("invalid routed arc"); return null; }
        return {cx: c[0], cy: c[1], R, a0, da};
      }
      const WORDS = /^(?:[A-Z][+-]?[\d.]*)+$/;
      for (const raw of text.split(/\r?\n/)) {
        const t = raw.trim();
        if (!t) continue;
        if (t.startsWith(";")) { parseExcellonComment(t, st); continue; }
        const l = t.replace(/\s*;.*$/, "");
        if (l === "%") { header = false; continue; }
        const u = /^(INCH|METRIC)(?:,(LZ|TZ))?(?:,(0*)\.(0*))?/.exec(l);
        if (u) { units = u[1] === "INCH" ? "in" : "mm"; if (u[2]) st.zeros = u[2]; if (u[3] != null && u[4] != null && (u[3].length || u[4].length)) st.fmt = [u[3].length, u[4].length]; continue; }
        if (l === "ICI,ON") { incremental = true; continue; }
        if (l === "ICI,OFF") { incremental = false; continue; }
        if (/^(FMAT,\d|VER,\d|DETECT,ON|ATC,ON)$/.test(l)) continue;
        if (!WORDS.test(l)) { warnings.push("unparsed drill line " + l.slice(0, 24)); continue; }
        let w = {}, start = null, known = true;
        const codes = [];
        for (const [, c, v] of l.matchAll(/([A-Z])([+-]?[\d.]*)/g)) {
          if (c === "G" && +v === 85) { start = w; w = {}; }
          else if (c === "G" || c === "M") codes.push(c + String(+v).padStart(2, "0"));
          else if ("XYIJARCFST".includes(c) || (w.T != null && "BHZ".includes(c))) w[c] = v;
          else known = false;
        }
        for (const code of codes) {
          if (code === "M48") header = true; else if (code === "M95") header = false;
          else if (code === "M72") units = "in"; else if (code === "M71") units = "mm";
          else if (code === "G90") incremental = false; else if (code === "G91") incremental = true;
          else if (code === "G00") { route = true; motion = 1; } else if (code === "G01") { route = false; motion = 1; }
          else if (code === "G02" || code === "G03") { route = false; motion = +code[2]; }
          else if (code === "G05") { routeStart = null; route = false; motion = 1; }
          else if (code === "M15") routeStart = cur.slice(); else if (code === "M16" || code === "M17") routeStart = null;
          else if (code === "M30" || code === "M00") ended = true; else known = false;
        }
        if (!known) { warnings.push("unparsed drill line " + l.slice(0, 24)); continue; }
        if (w.T != null) {
          const id = +w.T;
          if (w.C != null) {
            const d = +w.C * scale();
            if (Number.isFinite(d) && d > 0) tools[id] = {d, plated: st.plated};
            else { delete tools[id]; warnings.push("T" + id + " has an invalid diameter"); }
            if (!header) tool = id;
          } else tool = id || null;
          continue;
        }
        if (start) {
          const a = target(start, cur), b = a && target(w, a);
          if (!b) { warnings.push("invalid slot coordinate"); continue; }
          slot(a, b); cur = b; continue;
        }
        if (w.R != null) {
          const n = Math.round(+w.R), dx = num(w.X) ?? 0, dy = num(w.Y) ?? 0;
          if (!(n >= 0) || !Number.isFinite(dx) || !Number.isFinite(dy)) { warnings.push("invalid drill repeat"); continue; }
          const cutter = selectedTool();
          if (!cutter) {
            const end = [cur[0] + n * dx, cur[1] + n * dy];
            if (!end.every(Number.isFinite)) { report("overflow:repeat", "drill repeat coordinate overflow; skipped"); continue; }
            cur = end; continue;
          }
          if (hits.length + n > MAX_OBJECTS || repeatSteps + n > MAX_OBJECTS) { warnings.push("drill repeat R" + w.R + " is too large to expand"); continue; }
          repeatSteps += n;
          for (let k = 1; k <= n; k++) {
            const next = [cur[0] + dx, cur[1] + dy];
            if (!next.every(Number.isFinite)) { report("overflow:repeat", "drill repeat coordinate overflow; truncated"); break; }
            cur = next; hits.push({x: cur[0], y: cur[1], d: cutter.d, tool, plated: cutter.plated ?? st.plated});
          }
          continue;
        }
        if (w.X == null && w.Y == null) continue;
        const p = target(w, cur);
        if (!p) { warnings.push("invalid drill coordinate"); continue; }
        if (routeStart && !route) {
          const arc = motion > 1 ? routedArc(cur, p, w, motion === 2) : null;
          if (motion === 1 || arc) slot(cur.slice(), p, arc || undefined);
          cur = p; continue;
        }
        cur = p;
        if (motion > 1) { warnings.push("routed arc outside a route (no M15) is not drilled"); continue; }
        if (route) { route = false; continue; }
        const cutter = selectedTool();
        if (cutter) hits.push({x: p[0], y: p[1], d: cutter.d, tool, plated: cutter.plated ?? st.plated});
      }
      if (zerosAssumed) warnings.push("drill file states neither LZ nor TZ; coordinates were read with leading zeros omitted (TZ)");
      if (!ended) warnings.push("no M30 at the end of the drill file; it may be truncated");
      return {units, tools, hits, slots, warnings, attributes: {file: st.fileAttrs}};
    }

    // A drill slot as a shape: an arc stroke for a routed arc, a capsule otherwise.
    function slotShape(sl, extra) {
      const r = sl.d / 2;
      if (sl.arc) return {k: "arc", x1: sl.a[0], y1: sl.a[1], x2: sl.b[0], y2: sl.b[1], ...sl.arc, r, dark: true, ...extra};
      return {k: "capsule", x1: sl.a[0], y1: sl.a[1], x2: sl.b[0], y2: sl.b[1], r, dark: true, ...extra};
    }
    function excellonShapes(drill) {
      const out = [];
      for (const h of drill.hits || []) out.push({k: "circle", x: h.x, y: h.y, r: h.d / 2, dark: true, tool: h.tool, plated: h.plated});
      for (const sl of drill.slots || []) out.push(slotShape(sl, {tool: sl.tool, plated: sl.plated}));
      return out;
    }

    // -----------------------------------------------------------------------
    // Raster. grid = {x0, y0, s, w, h}
    function gridFor(boxes, s, margin = .2, phase = 0) {
      let b = null;
      for (const q of boxes) if (q) b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q.slice();
      if (!b) b = [0, 0, 1, 1];
      const x0 = (Math.floor((b[0] - margin) / s) - phase) * s, y0 = (Math.floor((b[1] - margin) / s) - phase) * s;
      return {x0, y0, s, w: Math.ceil((b[2] + margin - x0) / s), h: Math.ceil((b[3] + margin - y0) / s)};
    }
    function rasterize(shapes, g, img) {
      const {x0, y0, s, w, h} = g;
      img = img || new Uint8Array(w * h);
      const span = (j, xlo, xhi, v) => {
        if (j < 0 || j >= h || !(xhi >= xlo)) return;
        let a = Math.ceil((xlo - x0) / s - .5), b = Math.floor((xhi - x0) / s - .5);
        if (a < 0) a = 0; if (b > w - 1) b = w - 1;
        if (b >= a) img.fill(v, j * w + a, j * w + b + 1);
      };
      const rowsOf = (ylo, yhi) => [Math.max(0, Math.ceil((ylo - y0) / s - .5)), Math.min(h - 1, Math.floor((yhi - y0) / s - .5))];
      const cy = j => y0 + (j + .5) * s;
      const disk = (x, y, r, v) => {
        const [j0, j1] = rowsOf(y - r, y + r);
        for (let j = j0; j <= j1; j++) { const dy = cy(j) - y, q = r * r - dy * dy; if (q >= 0) { const dx = Math.sqrt(q); span(j, x - dx, x + dx, v); } }
      };
      // The x range of one row where a direction from the centre is on the inner side of a
      // sweep boundary (u = boundary direction, sign +1 for the start side, -1 for the end side).
      const side = (ux, uy, dy, sign, out) => {
        const t = uy ? ux * dy / uy : 0;
        if (!uy) { out[0] = sign * ux * dy >= 0 ? -Infinity : Infinity; out[1] = Infinity; }
        else if (sign * uy > 0) { out[0] = -Infinity; out[1] = t; }
        else { out[0] = t; out[1] = Infinity; }
      };
      const hs = [0, 0], he = [0, 0];
      for (const sh of shapes) {
        const v = sh.dark ? 1 : 0;
        if (sh.k === "circle") disk(sh.x, sh.y, sh.r, v);
        else if (sh.k === "arc") {
          // Exact coverage: per row, the annulus R ± r clipped to the sweep, then the round ends.
          const f = arcFrame(sh), ro = sh.R + sh.r, ri = Math.max(0, sh.R - sh.r), box = shapeBox(sh), [j0, j1] = rowsOf(box[1], box[3]);
          if (!f.none) for (let j = j0; j <= j1; j++) {
            const dy = cy(j) - sh.cy, qo = ro * ro - dy * dy;
            if (qo < 0) continue;
            const xo = Math.sqrt(qo), qi = ri * ri - dy * dy, xi = qi > 0 ? Math.sqrt(qi) : 0;
            const rings = qi > 0 ? [[-xo, -xi], [xi, xo]] : [[-xo, xo]];
            side(f.sx, f.sy, dy, 1, hs);
            side(f.ex, f.ey, dy, -1, he);
            const sweep = f.full ? [[-Infinity, Infinity]] : f.wide ? [hs, he] : [[Math.max(hs[0], he[0]), Math.min(hs[1], he[1])]];
            for (const [a, b] of rings) for (const [lo, hi] of sweep) span(j, sh.cx + Math.max(a, lo), sh.cx + Math.min(b, hi), v);
          }
          disk(sh.x1, sh.y1, sh.r, v);
          disk(sh.x2, sh.y2, sh.r, v);
        } else if (sh.k === "group") {
          // The flash's own image on the pixels of its box, then onto the layer at its polarity.
          const box = shapeBox(sh), [j0, j1] = rowsOf(box[1], box[3]);
          const i0 = Math.max(0, Math.ceil((box[0] - x0) / s - .5)), i1 = Math.min(w - 1, Math.floor((box[2] - x0) / s - .5));
          if (j1 < j0 || i1 < i0) continue;
          const lw = i1 - i0 + 1, own = rasterize(sh.shapes, {x0: x0 + i0 * s, y0: y0 + j0 * s, s, w: lw, h: j1 - j0 + 1});
          for (let k = 0; k < own.length; k++) if (own[k]) img[(j0 + (k / lw | 0)) * w + i0 + k % lw] = v;
        } else if (sh.k === "capsule") {
          const {x1, y1, x2, y2, r} = sh, dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy);
          const [j0, j1] = rowsOf(Math.min(y1, y2) - r, Math.max(y1, y2) + r);
          const nx = L ? -dy / L * r : 0, ny = L ? dx / L * r : 0;
          const quad = L ? [[x1 + nx, y1 + ny], [x2 + nx, y2 + ny], [x2 - nx, y2 - ny], [x1 - nx, y1 - ny]] : null;
          for (let j = j0; j <= j1; j++) {
            const y = cy(j); let lo = Infinity, hi = -Infinity;
            for (const [px, py] of [[x1, y1], [x2, y2]]) { const q = r * r - (y - py) * (y - py); if (q >= 0) { const e = Math.sqrt(q); lo = Math.min(lo, px - e); hi = Math.max(hi, px + e); } }
            if (quad) for (let k = 0; k < 4; k++) {
              const a = quad[k], b = quad[(k + 1) % 4];
              if ((a[1] <= y) !== (b[1] <= y)) { const x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]); lo = Math.min(lo, x); hi = Math.max(hi, x); }
            }
            if (hi >= lo) span(j, lo, hi, v);
          }
        } else {
          const box = shapeBox(sh), [j0, j1] = rowsOf(box[1], box[3]);
          if (j1 < j0) continue;
          const buckets = new Array(j1 - j0 + 1);
          for (const ring of sh.rings) for (let k = 0, n = ring.length; k < n; k++) {
            const a = ring[k], b = ring[(k + 1) % n];
            if (a[1] === b[1]) continue;
            const dir = b[1] > a[1] ? 1 : -1, ylo = Math.min(a[1], b[1]), yhi = Math.max(a[1], b[1]);
            const r0 = Math.max(j0, Math.ceil((ylo - y0) / s - .5)), r1 = Math.min(j1, Math.ceil((yhi - y0) / s - .5) - 1);
            for (let j = r0; j <= r1; j++) {
              const y = cy(j), x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
              (buckets[j - j0] ||= []).push(x, dir);
            }
          }
          for (let j = j0; j <= j1; j++) {
            const list = buckets[j - j0];
            if (!list) continue;
            const idx = []; for (let k = 0; k < list.length; k += 2) idx.push(k);
            idx.sort((p, q) => list[p] - list[q]);
            let wind = 0, start = 0;
            for (const k of idx) {
              const before = wind; wind += list[k + 1];
              if (before === 0 && wind !== 0) start = list[k];
              else if (before !== 0 && wind === 0) span(j, start, list[k], v);
            }
          }
        }
      }
      return img;
    }
    function count(img) { let n = 0; for (let k = 0; k < img.length; k++) n += img[k]; return n; }

    function distances(target, query, g, rows, box, capPx = 400) {
      const {w, h} = g, INF = 65535;
      const X0 = Math.max(0, box[0] - capPx), X1 = Math.min(w - 1, box[2] + capPx), Y0 = Math.max(0, box[1] - capPx), Y1 = Math.min(h - 1, box[3] + capPx);
      const ww = X1 - X0 + 1, hh = Y1 - Y0 + 1, col = new Uint16Array(ww * hh);
      for (let x = 0; x < ww; x++) {
        let d = INF;
        for (let y = 0; y < hh; y++) { const k = y * ww + x; d = target[(y + Y0) * w + x + X0] ? 0 : d === INF ? INF : d + 1; col[k] = d; }
        d = INF;
        for (let y = hh - 1; y >= 0; y--) { const k = y * ww + x; d = target[(y + Y0) * w + x + X0] ? 0 : d === INF ? INF : d + 1; if (d < col[k]) col[k] = d; }
      }
      const f = new Float64Array(ww), v = new Int32Array(ww), z = new Float64Array(ww + 1);
      let max = 0;
      for (const y of rows) {
        const base = (y - Y0) * ww, qbase = y * w + X0;
        let k = -1;
        for (let q = 0; q < ww; q++) {
          const c = col[base + q];
          if (c === INF) continue;
          f[q] = c * c;
          if (k < 0) { k = 0; v[0] = q; z[0] = -Infinity; z[1] = Infinity; continue; }
          let sct;
          while (true) {
            const p = v[k];
            sct = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
            if (sct <= z[k] && k > 0) k--; else break;
          }
          k++; v[k] = q; z[k] = sct; z[k + 1] = Infinity;
        }
        if (k < 0) { for (let q = 0; q < ww; q++) if (query[qbase + q]) max = Infinity; continue; }
        k = 0;
        for (let q = 0; q < ww; q++) {
          while (z[k + 1] < q) k++;
          if (!query[qbase + q]) continue;
          const p = v[k], d = Math.sqrt((q - p) * (q - p) + f[p]);
          if (d > max) max = d;
        }
      }
      return {max: max > capPx ? Infinity : max};
    }
    function compareImages(a, b, g, mask, {distance = true, keepDiff = false} = {}) {
      const n = a.length, onlyA = new Uint8Array(n), onlyB = new Uint8Array(n), rowsA = [], rowsB = [], {w, h} = g;
      let xa = 0, xb = 0, na = 0, nb = 0, transitions = 0;
      const boxA = [w, h, -1, -1], boxB = [w, h, -1, -1];
      for (let y = 0; y < h; y++) {
        let ha = false, hb = false;
        for (let x = 0, k = y * w; x < w; x++, k++) {
          if (mask && mask[k]) continue;
          const p = a[k], q = b[k];
          na += p; nb += q;
          if (x + 1 < w && p !== a[k + 1]) transitions++;
          if (y + 1 < h && p !== a[k + w]) transitions++;
          if (p === q) continue;
          if (p) { onlyA[k] = 1; xa++; ha = true; if (x < boxA[0]) boxA[0] = x; if (x > boxA[2]) boxA[2] = x; }
          else { onlyB[k] = 1; xb++; hb = true; if (x < boxB[0]) boxB[0] = x; if (x > boxB[2]) boxB[2] = x; }
        }
        if (ha) { rowsA.push(y); if (y < boxA[1]) boxA[1] = y; boxA[3] = y; }
        if (hb) { rowsB.push(y); if (y < boxB[1]) boxB[1] = y; boxB[3] = y; }
      }
      const s = g.s, px2 = s * s;
      const dA = xa && distance ? distances(b, onlyA, g, rowsA, boxA) : {max: xa ? NaN : 0}, dB = xb && distance ? distances(a, onlyB, g, rowsB, boxB) : {max: xb ? NaN : 0};
      const comps = components(onlyA, onlyB, g, [...new Set([...rowsA, ...rowsB])].sort((p, q) => p - q));
      const perimeter = transitions * s * Math.PI / 4;
      const res = {
        areaA: na * px2, areaB: nb * px2, xorArea: (xa + xb) * px2, onlyA: xa * px2, onlyB: xb * px2,
        perimeter, meanDev: perimeter ? (xa + xb) * px2 / perimeter : 0,
        maxDevA: dA.max * s, maxDevB: dB.max * s, maxDev: Math.max(dA.max, dB.max) * s, components: comps, pixel: s
      };
      if (keepDiff) { res.onlyABits = onlyA; res.onlyBBits = onlyB; }
      return res;
    }
    function components(onlyA, onlyB, g, rows, limit = 40) {
      const {w, h, x0, y0, s} = g, seen = new Uint8Array(w * h), out = [];
      let total = 0;
      const stack = [];
      for (const row of rows) for (let k0 = row * w, end = k0 + w; k0 < end; k0++) {
        if (seen[k0] || !(onlyA[k0] || onlyB[k0])) continue;
        let nA = 0, nB = 0, bx = [Infinity, Infinity, -Infinity, -Infinity];
        stack.push(k0); seen[k0] = 1;
        while (stack.length) {
          const k = stack.pop(), x = k % w, y = (k - x) / w;
          if (onlyA[k]) nA++; else nB++;
          if (x < bx[0]) bx[0] = x; if (y < bx[1]) bx[1] = y; if (x > bx[2]) bx[2] = x; if (y > bx[3]) bx[3] = y;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const X = x + dx, Y = y + dy;
            if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
            const q = Y * w + X;
            if (!seen[q] && (onlyA[q] || onlyB[q])) { seen[q] = 1; stack.push(q); }
          }
        }
        total++;
        out.push({onlyA: nA * s * s, onlyB: nB * s * s, box: [x0 + bx[0] * s, y0 + bx[1] * s, x0 + (bx[2] + 1) * s, y0 + (bx[3] + 1) * s], thick: Math.min(bx[2] - bx[0] + 1, bx[3] - bx[1] + 1) * s});
      }
      out.sort((p, q) => (q.onlyA + q.onlyB) - (p.onlyA + p.onlyB));
      return {count: total, largest: out.slice(0, limit)};
    }

    // -----------------------------------------------------------------------
    // Object-level matching (exact, in mm).
    function flashSignature(f) {
      const b = bboxOf(f.shapes, true) || [f.x, f.y, f.x, f.y];
      return {w: b[2] - b[0], h: b[3] - b[1], cx: (b[0] + b[2]) / 2, cy: (b[1] + b[3]) / 2, type: f.ap.type === "M" ? "macro" : f.ap.type};
    }
    function matchPoints(A, B, key, tol) {
      const cell = Math.max(tol, 1e-3), grid = new Map(), used = new Uint8Array(B.length);
      const ck = (x, y) => Math.floor(x / cell) + "," + Math.floor(y / cell);
      B.forEach((b, i) => { const k = ck(b.x, b.y); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
      const pairs = [], missing = [];
      for (const a of A) {
        let best = -1, bd = Infinity;
        const cx = Math.floor(a.x / cell), cy = Math.floor(a.y / cell);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const i of grid.get((cx + dx) + "," + (cy + dy)) || []) {
          if (used[i] || (key && key(a) !== key(B[i]))) continue;
          const d = Math.hypot(a.x - B[i].x, a.y - B[i].y);
          if (d <= tol && d < bd) { bd = d; best = i; }
        }
        if (best >= 0) { used[best] = 1; pairs.push([a, B[best], bd]); } else missing.push(a);
      }
      return {pairs, missing, extra: B.filter((_, i) => !used[i])};
    }
    function compareFlashes(ref, out, tol = .005) {
      const A = ref.flashes.filter(f => f.dark).map(f => ({...flashSignature(f), f})).map(q => ({...q, x: q.cx, y: q.cy}));
      const B = out.flashes.filter(f => f.dark).map(f => ({...flashSignature(f), f})).map(q => ({...q, x: q.cx, y: q.cy}));
      const m = matchPoints(A, B, null, tol);
      let pos = 0, size = 0;
      const sizeOff = [];
      for (const [a, b, d] of m.pairs) {
        pos = Math.max(pos, d);
        const ds = Math.max(Math.abs(a.w - b.w), Math.abs(a.h - b.h));
        if (ds > size) size = ds;
        if (ds > tol) sizeOff.push({at: [a.x, a.y], ref: [a.w, a.h], out: [b.w, b.h]});
      }
      return {ref: A.length, out: B.length, matched: m.pairs.length, missing: m.missing.map(q => ({at: [q.x, q.y], size: [q.w, q.h]})),
        extra: m.extra.map(q => ({at: [q.x, q.y], size: [q.w, q.h]})), maxPosDev: pos, maxSizeDev: size, sizeOff};
    }
    function compareDrills(ref, out, tol = .001) {
      const key = h => (h.plated === false ? "N" : "P") + Math.round(h.d * 1e3);
      const m = matchPoints(ref.hits, out.hits, null, tol);
      let pos = 0, dia = 0;
      const wrong = [];
      for (const [a, b, d] of m.pairs) {
        pos = Math.max(pos, d); dia = Math.max(dia, Math.abs(a.d - b.d));
        if (Math.abs(a.d - b.d) > tol || (a.plated !== false) !== (b.plated !== false)) wrong.push({at: [a.x, a.y], ref: {d: a.d, plated: a.plated}, out: {d: b.d, plated: b.plated}});
      }
      const tally = hits => { const t = {}; for (const h of hits) t[key(h)] = (t[key(h)] || 0) + 1; return t; };
      return {ref: ref.hits.length, out: out.hits.length, matched: m.pairs.length, refTools: tally(ref.hits), outTools: tally(out.hits),
        missing: m.missing.map(h => ({at: [h.x, h.y], d: h.d})), extra: m.extra.map(h => ({at: [h.x, h.y], d: h.d})), wrong, maxPosDev: pos, maxDiaDev: dia,
        slots: {ref: ref.slots.length, out: out.slots.length}};
    }
    const strokes = parsed => flatShapes(parsed.shapes).filter(s => s.k === "capsule");
    function outlineSegments(parsed) {
      return strokes(parsed).filter(s => s.dark).map(s => [[s.x1, s.y1], [s.x2, s.y2]]);
    }
    function segDist(p, a, b) {
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
    }
    function buildSegBVH(segs, getSeg) {
      const n = segs.length;
      if (!n) return null;
      const items = new Array(n);
      for (let i = 0; i < n; i++) {
        const raw = segs[i], seg = getSeg ? getSeg(raw) : raw, a = seg[0], b = seg[1];
        if (!Number.isFinite(a[0]) || !Number.isFinite(a[1]) || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) return null;
        const x0 = a[0] < b[0] ? a[0] : b[0], x1 = a[0] > b[0] ? a[0] : b[0];
        const y0 = a[1] < b[1] ? a[1] : b[1], y1 = a[1] > b[1] ? a[1] : b[1];
        const cx = x0 * 0.5 + x1 * 0.5, cy = y0 * 0.5 + y1 * 0.5;
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
        items[i] = {a, b, raw, x0, y0, x1, y1, cx, cy};
      }
      const build = (start, end) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
        for (let i = start; i < end; i++) {
          const it = items[i];
          if (it.x0 < x0) x0 = it.x0; if (it.y0 < y0) y0 = it.y0;
          if (it.x1 > x1) x1 = it.x1; if (it.y1 > y1) y1 = it.y1;
          if (it.cx < cx0) cx0 = it.cx; if (it.cy < cy0) cy0 = it.cy;
          if (it.cx > cx1) cx1 = it.cx; if (it.cy > cy1) cy1 = it.cy;
        }
        const count = end - start;
        if (count <= 8 || (cx1 === cx0 && cy1 === cy0)) return {x0, y0, x1, y1, start, end, left: null, right: null};
        const useX = cx1 - cx0 >= cy1 - cy0, pivot = useX ? cx0 * 0.5 + cx1 * 0.5 : cy0 * 0.5 + cy1 * 0.5;
        let mid = start;
        if (Number.isFinite(pivot)) {
          let l = start, r = end - 1;
          while (l <= r) {
            while (l <= r && (useX ? items[l].cx : items[l].cy) < pivot) l++;
            while (l <= r && !((useX ? items[r].cx : items[r].cy) < pivot)) r--;
            if (l < r) { const tmp = items[l]; items[l] = items[r]; items[r] = tmp; l++; r--; }
          }
          mid = l;
        }
        if (mid - start < (count >> 3) || end - mid < (count >> 3)) {
          const slice = items.slice(start, end).sort((u, v) => useX ? u.cx - v.cx : u.cy - v.cy);
          for (let i = 0; i < slice.length; i++) items[start + i] = slice[i];
          mid = (start + end) >> 1;
        }
        return {x0, y0, x1, y1, start: 0, end: 0, left: build(start, mid), right: build(mid, end)};
      };
      return {root: build(0, n), items};
    }
    function boxDist2(px, py, n) {
      const dx = px < n.x0 ? n.x0 - px : px > n.x1 ? px - n.x1 : 0;
      const dy = py < n.y0 ? n.y0 - py : py > n.y1 ? py - n.y1 : 0;
      return dx * dx + dy * dy;
    }
    function nearestSegDist(p, bvh, stack, cap = Infinity, accept = null) {
      if (!bvh) return Infinity;
      const px = p[0], py = p[1], {root, items} = bvh;
      let best = Infinity, limit = cap, limit2 = cap * cap * (1 + 4e-15), sp = 0;
      stack[sp++] = root;
      stack[sp++] = boxDist2(px, py, root);
      while (sp > 0) {
        const dbox = stack[--sp], node = stack[--sp];
        if (dbox > limit2) continue;
        if (!node.left) {
          for (let i = node.start; i < node.end; i++) {
            const it = items[i];
            if (boxDist2(px, py, it) > limit2 || (accept && !accept(it.raw))) continue;
            const d = segDist(p, it.a, it.b);
            if (d <= limit && d < best) {
              best = d;
              if (d === 0) return 0;
              limit = d;
              limit2 = d * d * (1 + 4e-15);
            }
          }
          continue;
        }
        const dl = boxDist2(px, py, node.left), dr = boxDist2(px, py, node.right);
        if (dl <= dr) {
          if (dr <= limit2) { stack[sp++] = node.right; stack[sp++] = dr; }
          if (dl <= limit2) { stack[sp++] = node.left; stack[sp++] = dl; }
        } else {
          if (dl <= limit2) { stack[sp++] = node.left; stack[sp++] = dl; }
          if (dr <= limit2) { stack[sp++] = node.right; stack[sp++] = dr; }
        }
      }
      return best;
    }
    function compareOutlines(ref, out, step = .05) {
      const A = outlineSegments(ref), B = outlineSegments(out);
      const one = (P, Q) => {
        if (!P.length) return 0;
        if (!Q.length) return Infinity;
        const bvh = buildSegBVH(Q), stack = [];
        let max = 0;
        for (const [a, b] of P) {
          const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
          for (let k = 0; k <= n; k++) {
            const p = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n];
            let d;
            if (bvh && Number.isFinite(p[0]) && Number.isFinite(p[1])) d = nearestSegDist(p, bvh, stack);
            else { d = Infinity; for (const [c, e] of Q) d = Math.min(d, segDist(p, c, e)); }
            max = Math.max(max, d);
          }
        }
        return max;
      };
      const box = segs => {
        if (!segs.length) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [a, b] of segs) {
          if (a[0] < x0) x0 = a[0]; if (a[1] < y0) y0 = a[1]; if (a[0] > x1) x1 = a[0]; if (a[1] > y1) y1 = a[1];
          if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1]; if (b[0] > x1) x1 = b[0]; if (b[1] > y1) y1 = b[1];
        }
        return [x0, y0, x1, y1];
      };
      const len = segs => segs.reduce((s, [a, b]) => s + Math.hypot(b[0] - a[0], b[1] - a[1]), 0);
      return {refBox: box(A), outBox: box(B), refLength: len(A), outLength: len(B), maxDev: Math.max(one(A, B), one(B, A)),
        refWidth: strokes(ref)[0]?.r * 2 || 0, outWidth: strokes(out)[0]?.r * 2 || 0};
    }
    function holeShapes(drills) {
      const out = [];
      for (const d of drills) {
        for (const h of d.hits) out.push({k: "circle", x: h.x, y: h.y, r: h.d / 2, dark: true});
        for (const sl of d.slots) out.push(slotShape(sl));
      }
      return out;
    }

    // Layer mapping from a file name (Altium / Protel extensions, Altium GerberX2, KiCad, Eagle/Fusion names) or X2 file function.
    const EXT_LAYERS = {GTL: "Copper,Top", GBL: "Copper,Bot", GTO: "Legend,Top", GBO: "Legend,Bot", GTS: "Soldermask,Top", GBS: "Soldermask,Bot",
      GTP: "Paste,Top", GBP: "Paste,Bot", GKO: "Profile", GM1: "Profile", GML: "Profile", MIL: "Profile", GD1: "Drillmap",
      GCT: "Other,CoverlayTop", GCB: "Other,CoverlayBot", GSTT: "Other,StiffenerTop", GSTB: "Other,StiffenerBot"};
    const INNER_STACK_RE = /(?:^|[_.-])Copper[_.-]?Inner[_.-]?(?:L(\d+)|(\d+))(?:[_.-]|\.)/i;
    const INNER_REL_RE = /(?:^|[_.-])(?:In(\d+)[_.-]?Cu|Inner[_.-]?Layer[_.-]?(\d+)|Inner[_.-]?(\d+))(?:[_.-]|\.)/i;
    function innerNumFromName(base) {
      const mStack = INNER_STACK_RE.exec(base);
      if (mStack) return Math.max(1, +(mStack[1] || mStack[2]) - 1);
      const mRel = INNER_REL_RE.exec(base);
      if (mRel) return +(mRel[1] || mRel[2] || mRel[3]);
      return null;
    }
    function layerOf(name, parsed) {
      const base = String(name || "").split(/[\\/]/).pop();
      const ext = (/\.([A-Za-z0-9]+)$/.exec(base)?.[1] || "").toUpperCase();
      if (EXT_LAYERS[ext]) return EXT_LAYERS[ext];
      if (/^GP(\d+)$/.test(ext)) return "Copper,Plane" + ext.slice(2);
      const mEagleInr = /^G(\d+)L$/.exec(ext);
      if (mEagleInr) return +mEagleInr[1] === 1 ? "Copper,Top" : "Copper,Inner" + Math.max(1, +mEagleInr[1] - 1);
      if (/^G\d+$/.test(ext)) {
        const num = innerNumFromName(base);
        return "Copper,Inner" + (num ?? ext.slice(1));
      }
      if (/^GD\d+$/.test(ext)) return "Drillmap";
      if (/^GM\d+$/.test(ext)) return "Mechanical" + ext.slice(2);
      const ff = parsed?.attributes?.file?.[".FileFunction"];
      if (ff) {
        const mCu = /^Copper,L(\d+),(Top|Bot|Inr)(?:,(?:Signal|Plane|Mixed|Hatched))?$/.exec(ff);
        if (mCu) return mCu[2] === "Top" ? "Copper,Top" : mCu[2] === "Bot" ? "Copper,Bot" : "Copper,Inner" + Math.max(1, +mCu[1] - 1);
        return ff.replace(/,L\d+/, "").replace(/,(Signal|Plane|Mixed|Hatched)$/, "");
      }
      return ext || name;
    }

    const PCB_LAYER_MAP = {
      "Copper,Top": "Top", "Copper,Bot": "Bottom",
      "Legend,Top": "Silk", "Legend,Bot": "Bottom silk",
      "Soldermask,Top": "Top mask", "Soldermask,Bot": "Bottom mask",
      "Paste,Top": "Top paste", "Paste,Bot": "Bottom paste",
      "Profile": "Mechanical", "Profile,NP": "Mechanical", "Profile,P": "Mechanical",
      "Keep-out,Top": "Keepout", "Keep-out,Bot": "Keepout", "Keep-out": "Keepout",
      "Drillmap": "Drill drawing",
      "Other,CoverlayTop": "Top coverlay", "Other,CoverlayBot": "Bottom coverlay",
      "Other,StiffenerTop": "Top stiffener", "Other,StiffenerBot": "Bottom stiffener",
      "OtherDrawing,BoardRegions": "Board regions"
    };
    const GROUP_MAP = {
      "Other,CoverlayTop": "Coverlay", "Other,CoverlayBot": "Coverlay",
      "Other,StiffenerTop": "Stiffener", "Other,StiffenerBot": "Stiffener",
      "OtherDrawing,BoardRegions": "Drawing"
    };
    const mechanical = n => +n === 1 ? "Mechanical" : "Mechanical " + n;
    // The film of each side for the X2 file functions that name one. No board layer holds a component file.
    const SIDED = {Soldermask: ["Top mask", "Bottom mask"], Legend: ["Silk", "Bottom silk"], Paste: ["Top paste", "Bottom paste"], Component: ["Top components", "Bottom components"]};
    function drillLayerFromFilename(base) {
      const nonPlated = /non[-_]?plated|npth/i.test(base);
      const mKind = /-(Plated|NonPlated|Microvia|BackDrill|ViaFill)(?:-([^.]+))?\.txt$/i.exec(base);
      if (mKind) {
        const tag = mKind[1], rest = mKind[2] ? "," + mKind[2] : "";
        if (/^nonplated$/i.test(tag)) return {layer: "NonPlated" + rest, nonPlated: true};
        if (/^plated$/i.test(tag)) return {layer: "Plated" + rest, nonPlated: false};
        return {layer: tag + rest, nonPlated: /^backdrill$/i.test(tag)};
      }
      return {layer: nonPlated ? "NonPlated" : "Plated", nonPlated};
    }
    function classifyLayer(name, parsed, kind) {
      const base = String(name || "").split(/[\\/]/).pop();
      const ext = (/\.([A-Za-z0-9]+)$/.exec(base)?.[1] || "").toUpperCase();
      const negPlaneExt = /^GP\d+$/.test(ext);
      const ff = parsed?.attributes?.file?.[".FileFunction"];
      const filePol = parsed?.attributes?.file?.[".FilePolarity"] || null;
      if (ff) {
        const mCu = /^Copper,L(\d+),(Top|Bot|Inr)/.exec(ff);
        if (mCu) {
          const pcbLayer = mCu[2] === "Top" ? "Top" : mCu[2] === "Bot" ? "Bottom" : "Inner " + Math.max(1, +mCu[1] - 1);
          return {layer: layerOf(base, parsed), pcbLayer, group: "Copper", polarity: filePol || (negPlaneExt ? "Negative" : "Positive")};
        }
        const mPl = /^(Plated|NonPlated)(?:,(\d+),(\d+)(?:,(.*))?)?$/.exec(ff);
        if (mPl) {
          const isPlated = mPl[1] === "Plated";
          return {layer: ff, pcbLayer: isPlated ? "Drill guide" : "Drill drawing", group: "Drill", polarity: filePol || "Positive"};
        }
        const sided = /^(Soldermask|Legend|Paste|Component)(?:,L\d+)?,(Top|Bot)/.exec(ff);
        if (sided) return {layer: sided[1] + "," + sided[2], pcbLayer: SIDED[sided[1]][sided[2] === "Top" ? 0 : 1], group: sided[1], polarity: filePol || (sided[1] === "Soldermask" ? "Negative" : "Positive")};
        if (/^Profile(?:,|$)/.test(ff)) return {layer: "Profile", pcbLayer: "Mechanical", group: "Profile", polarity: filePol || "Positive"};
        if (PCB_LAYER_MAP[ff]) return {layer: ff, pcbLayer: PCB_LAYER_MAP[ff], group: GROUP_MAP[ff] || ff.split(",")[0], polarity: filePol || "Positive"};
      }
      if (kind === "excellon" || /\.(?:drl|xln|ncd)$/i.test(base) || (kind !== "gerber" && /\.txt$/i.test(base))) {
        const dl = drillLayerFromFilename(base);
        return {layer: dl.layer, pcbLayer: dl.nonPlated ? "Drill drawing" : "Drill guide", group: "Drill", polarity: "Positive"};
      }
      const l = layerOf(base, parsed);
      if (PCB_LAYER_MAP[l]) return {layer: l, pcbLayer: PCB_LAYER_MAP[l], group: GROUP_MAP[l] || l.split(",")[0], polarity: filePol || (l.startsWith("Soldermask,") ? "Negative" : "Positive")};
      if (/^Copper,Plane(\d+)$/.test(l)) return {layer: l, pcbLayer: "Plane " + l.slice(12), group: "Copper", polarity: filePol || "Negative"};
      if (/^Copper,Inner(\d+)$/.test(l)) return {layer: l, pcbLayer: "Inner " + l.slice(12), group: "Copper", polarity: filePol || (negPlaneExt ? "Negative" : "Positive")};
      if (/^Mechanical(\d+)$/.test(l)) return {layer: l, pcbLayer: mechanical(l.slice(10)), group: "Mechanical", polarity: filePol || "Positive"};
      // KiCad / Altium GerberX2 / Eagle / Fusion 360 / generic filename heuristics when FileFunction isn't standard
      if (/F[_.-]?Cu|Copper[_.-]?(?:Signal[_.-]?)?Top|Top[_.-]?Copper|Cu[_.-]?Top/i.test(base)) return {layer: "Copper,Top", pcbLayer: "Top", group: "Copper", polarity: filePol || "Positive"};
      if (/B[_.-]?Cu|Copper[_.-]?(?:Signal[_.-]?)?Bot(?:tom)?|Bottom[_.-]?Copper|Cu[_.-]?Bot(?:tom)?/i.test(base)) return {layer: "Copper,Bot", pcbLayer: "Bottom", group: "Copper", polarity: filePol || "Positive"};
      const numInr = innerNumFromName(base);
      if (numInr != null) {
        return {layer: "Copper,Inner" + numInr, pcbLayer: "Inner " + numInr, group: "Copper", polarity: filePol || "Positive"};
      }
      if (/F[_.-]?Silk|Legend[_.-]?Top|Top[_.-]?Silk|Silk(?:screen)?[_.-]?Top/i.test(base)) return {layer: "Legend,Top", pcbLayer: "Silk", group: "Legend", polarity: filePol || "Positive"};
      if (/B[_.-]?Silk|Legend[_.-]?Bot(?:tom)?|Bottom[_.-]?Silk|Silk(?:screen)?[_.-]?Bot(?:tom)?/i.test(base)) return {layer: "Legend,Bot", pcbLayer: "Bottom silk", group: "Legend", polarity: filePol || "Positive"};
      if (/F[_.-]?Mask|Solder[_.-]?Mask[_.-]?Top|Top[_.-]?(?:Solder[_.-]?)?Mask|Mask[_.-]?Top/i.test(base)) return {layer: "Soldermask,Top", pcbLayer: "Top mask", group: "Soldermask", polarity: filePol || "Negative"};
      if (/B[_.-]?Mask|Solder[_.-]?Mask[_.-]?Bot(?:tom)?|Bottom[_.-]?(?:Solder[_.-]?)?Mask|Mask[_.-]?Bot(?:tom)?/i.test(base)) return {layer: "Soldermask,Bot", pcbLayer: "Bottom mask", group: "Soldermask", polarity: filePol || "Negative"};
      if (/F[_.-]?Paste|(?:Solder[_.-]?)?Paste[_.-]?Top|Top[_.-]?(?:Solder[_.-]?)?Paste/i.test(base)) return {layer: "Paste,Top", pcbLayer: "Top paste", group: "Paste", polarity: filePol || "Positive"};
      if (/B[_.-]?Paste|(?:Solder[_.-]?)?Paste[_.-]?Bot(?:tom)?|Bottom[_.-]?(?:Solder[_.-]?)?Paste/i.test(base)) return {layer: "Paste,Bot", pcbLayer: "Bottom paste", group: "Paste", polarity: filePol || "Positive"};
      if (/Edge[_.-]?Cuts|Profile|Board[_.-]?Outline|(?:^|[_.-])Outline(?:[_.-]|\.)/i.test(base)) return {layer: "Profile", pcbLayer: "Mechanical", group: "Profile", polarity: filePol || "Positive"};
      if (/Keep-?out/i.test(base)) return {layer: "Keepout", pcbLayer: "Keepout", group: "Other", polarity: filePol || "Positive"};
      if (/NPTH[_.-]?Drill|Non[-_]?Plated/i.test(base)) return {layer: "NonPlated", pcbLayer: "Drill drawing", group: "Drill", polarity: "Positive"};
      if (/PTH[_.-]?Drill|Drill/i.test(base)) return {layer: "Plated", pcbLayer: "Drill guide", group: "Drill", polarity: "Positive"};
      const mech = /Mechanical_?(\d+)/i.exec(base);
      if (mech) return {layer: "Mechanical" + mech[1], pcbLayer: mechanical(mech[1]), group: "Mechanical", polarity: filePol || "Positive"};
      return {layer: l, pcbLayer: null, group: "Other", polarity: filePol || "Positive"};
    }

    // -----------------------------------------------------------------------
    // Vector deviation (exact, no raster)
    function segmentsOfRing(ring, closed) {
      const out = [], n = ring.length, key = (p, q) => p[0].toFixed(6) + "," + p[1].toFixed(6) + ">" + q[0].toFixed(6) + "," + q[1].toFixed(6);
      const all = [];
      for (let i = 0; i < (closed ? n : n - 1); i++) { const a = ring[i], b = ring[(i + 1) % n]; if (a[0] !== b[0] || a[1] !== b[1]) all.push([a, b]); }
      if (!closed) return all;
      const cnt = new Map();
      for (const [a, b] of all) { const k = key(a, b); cnt.set(k, (cnt.get(k) || 0) + 1); }
      for (const [a, b] of all) if (!cnt.get(key(b, a))) out.push([a, b]);
      return out;
    }
    function pathDeviation(refSegs, outSegs, {step = .01, cap = 1, accept} = {}) {
      const bvh = buildSegBVH(outSegs, s => s.seg), stack = [];
      let max = 0, at = null, beyond = 0, samples = 0;
      for (const s of refSegs) {
        const [a, b] = s.seg, n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
        const pred = accept ? o => accept(s, o) : null;
        for (let k = 0; k <= n; k++) {
          const p = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n];
          let d;
          if (bvh && Number.isFinite(p[0]) && Number.isFinite(p[1])) d = nearestSegDist(p, bvh, stack, cap, pred);
          else {
            d = Infinity;
            for (const o of outSegs) {
              if (pred && !pred(o)) continue;
              const v = segDist(p, o.seg[0], o.seg[1]);
              if (v <= cap && v < d) d = v;
            }
          }
          samples++;
          if (d > max) { max = d; at = p; }
          if (d > .001) beyond++;
        }
      }
      return {max: max === Infinity ? Infinity : max, at, samples, beyond1um: beyond};
    }
    function drawSegments(parsed) {
      const out = [];
      for (const d of parsed.draws) for (let i = 1; i < d.points.length; i++) out.push({seg: [d.points[i - 1], d.points[i]], w: d.width});
      return out;
    }
    function regionSegments(parsed) {
      const out = [];
      for (const r of parsed.regions) for (const seg of segmentsOfRing(r.ring, true)) out.push({seg, dark: r.dark});
      return out;
    }
    function vectorDeviation(ref, out, {wTol = .001, cap = 1, exclude = null, regions = true} = {}) {
      const keep = list => exclude ? list.filter(s => !(exclude(s.seg[0]) && exclude(s.seg[1]))) : list;
      const dr = keep(drawSegments(ref)), dout = keep(drawSegments(out)), rr = regions ? keep(regionSegments(ref)) : [], ro = regions ? keep(regionSegments(out)) : [];
      const sameWidth = (a, b) => Math.abs(a.w - b.w) <= wTol;
      const one = (A, B, accept) => A.length ? (B.length ? pathDeviation(A, B, {cap, accept}) : {max: Infinity, samples: A.length, beyond1um: A.length}) : {max: 0, samples: 0, beyond1um: 0};
      return {draws: {ref: dr.length, out: dout.length, refToOut: one(dr, dout, sameWidth), outToRef: one(dout, dr, sameWidth)},
        regions: {ref: rr.length, out: ro.length, refToOut: one(rr, ro), outToRef: one(ro, rr)}};
    }

    function isNegativeCopperFilm(parsed, explicit) {
      if (typeof explicit === "boolean") return explicit;
      if (parsed?.attributes?.file?.[".FilePolarity"] !== "Negative") return false;
      const ff = parsed?.attributes?.file?.[".FileFunction"] || "";
      return !/^Soldermask(?:,|$)/i.test(ff);
    }
    function domainShapesFor(options, boxes) {
      if (options.profile) return Array.isArray(options.profile) ? options.profile : [options.profile];
      let b = options.bounds || null;
      if (!b) for (const q of boxes) if (q) b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q.slice();
      if (!b) return null;
      return [{k: "poly", rings: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]], dark: true}];
    }
    function invertFilm(img, g, domainShapes) {
      const bound = rasterize(domainShapes, g);
      for (let k = 0; k < img.length; k++) img[k] = bound[k] ? (img[k] ? 0 : 1) : 0;
    }
    function compareLayer(refText, outText, options = {}) {
      const s = options.pixel ?? .005;
      const ref = typeof refText === "string" ? parseGerber(refText) : refText, out = typeof outText === "string" ? parseGerber(outText) : outText;
      const refNeg = isNegativeCopperFilm(ref, options.refNegative), outNeg = isNegativeCopperFilm(out, options.outNegative);
      const boxes = [ref.bbox || ref.contentBox, out.bbox || out.contentBox, options.box, options.bounds];
      const g = options.grid || gridFor(boxes, s, .2, options.phase || 0);
      const a = rasterize(ref.shapes, g), b = rasterize(out.shapes, g);
      if (refNeg || outNeg) {
        const domain = domainShapesFor(options, boxes);
        if (domain) {
          if (refNeg) invertFilm(a, g, domain);
          if (outNeg) invertFilm(b, g, domain);
        }
      }
      const mask = options.mask ? rasterize(options.mask, g) : null;
      const masked = mask ? compareImages(a, b, g, mask, {keepDiff: options.keepDiff}) : null;
      const raw = compareImages(a, b, g, null, {distance: !masked || !!options.rawDistance, keepDiff: options.keepDiff});
      const vector = options.vector === false ? null : vectorDeviation(ref, out, options);
      return {raw, masked, vector, flashes: compareFlashes(ref, out, options.flashTol ?? .005), refStats: {flashes: ref.flashCount, draws: ref.drawCount, regions: ref.regionCount},
        outStats: {flashes: out.flashCount, draws: out.drawCount, regions: out.regionCount}, warnings: {ref: ref.warnings, out: out.warnings}, grid: g, ref, out};
    }

    // -----------------------------------------------------------------------
    // Unified file detection, parsing, hit-inspection, archive loading, and worker offload.
    const CAM_ACCEPT = ".gbr,.gbx,.gtl,.gbl,.gts,.gbs,.gto,.gbo,.gtp,.gbp,.gko,.gm1,.gm2,.gm3,.gm4,.gm5,.gm6,.gm7,.gm8,.gm9,.gml,.gd1,.gd2,.gp1,.gp2,.g1,.g2,.g3,.g4,.g5,.g6,.g7,.g8,.g9,.g2l,.g3l,.g4l,.g5l,.g6l,.g7l,.g8l,.g9l,.g15l,.gct,.gcb,.gstt,.gstb,.mil,.drl,.xln,.ncd,.txt,.zip";
    const GERBER_EXT_RE = /\.(?:gbr|gbx|gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm\d+|gml|gd\d+|gp\d+|g\d+l?|gct|gcb|gstt|gstb|mil)$/i;
    const CAM_EXT_RE = /\.(?:gbr|gbx|gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm\d+|gml|gd\d+|gp\d+|g\d+l?|gct|gcb|gstt|gstb|mil|drl|xln|ncd)$/i;
    const CAM_DOC_IGNORE_RE = /(?:^|[\s._-])(?:report|readme|notes|summary|manifest|bom|cpl|pos|pick|license|changelog)(?:[\s._-]|\.txt$|$)/i;
    const NON_CAM_EXT_RE = /\.(?:json|gbrjob|csv|tsv|html?|pdf|svg|png|jpe?g|gif|webp|zip|gz|tar|tgz|md|xml|ipc|d?356|step|stp|dxf|idf|idx|xlsx?|pos|cpl|bom|net|log|ini|cfg|yml|yaml|kicad_\w+|waffle)$/i;
    const EXCELLON_M48_RE = /^\s*M48\s*$/m;
    const EXCELLON_UNIT_RE = /^\s*(?:METRIC|INCH)(?:,(?:LZ|TZ))?(?:,\d+\.\d+)?\s*(?:;.*)?$/m;
    const EXCELLON_TOOL_RE = /^\s*T0*\d+(?:[FS]\d+(?:\.\d+)?)*C(?:\d+(?:\.\d+)?|\.\d+)\s*(?:;.*)?$/m;
    const decodeText = data => typeof data === "string" ? data : ArrayBuffer.isView(data) || data instanceof ArrayBuffer ? new TextDecoder().decode(data) : String(data ?? "");
    function isExcellonText(text, name = "") {
      if (GERBER_EXT_RE.test(name)) return false;
      const head = String(text || "").slice(0, 4096);
      if (/^%FS|^%MO(?:MM|IN)\*%|%TF\.FileFunction/m.test(head)) return false;
      if (EXCELLON_M48_RE.test(head) || EXCELLON_UNIT_RE.test(head) || EXCELLON_TOOL_RE.test(head)) return true;
      return /\.(?:drl|xln|ncd)$/i.test(name) || /(?:roundholes|slotholes|rectholes|plated|non[-_]?plated|microvia|backdrill|viafill)(?:[-_][^.]*)?\.txt$/i.test(name);
    }
    function isCamFilename(name) {
      const base = String(name || "").split(/[\\/]/).pop();
      if (!base || base.startsWith(".") || /__MACOSX/.test(name)) return false;
      if (CAM_EXT_RE.test(base)) return true;
      if (CAM_DOC_IGNORE_RE.test(base)) return false;
      return /(?:^|[-_])(?:roundholes|slotholes|rectholes|plated|non[-_]?plated|microvia|backdrill|viafill)(?:[-_][^.]*)?\.txt$/i.test(base)
        || /(?:round|slot|rect)holes\.txt$/i.test(base)
        || /^drill(?:[-_]?(?:pth|npth|plated|non[-_]?plated))?\.txt$/i.test(base);
    }
    function isFabCamFile(f) {
      if (!f || typeof f.content !== "string") return false;
      if (f.kind === "gerber" || f.kind === "drill" || f.kind === "drillmap") return true;
      if (f.kind === "components") return /\.gbr$/i.test(f.name || "");
      return !f.kind && isCamFilename(f.name);
    }
    function parseFile(name, content, options = {}) {
      const text = decodeText(content);
      const kind = options.kind || (isExcellonText(text, name) ? "excellon" : "gerber");
      if (kind === "excellon") {
        const parsed = parseExcellon(text);
        const shapes = excellonShapes(parsed), bbox = bboxOf(shapes);
        const info = classifyLayer(name, parsed, "excellon");
        return {name, kind, text, parsed, shapes, bbox, contentBox: bbox, warnings: parsed.warnings, attributes: parsed.attributes || {file: {}}, ...info};
      }
      const parsed = parseGerber(text, options);
      const info = classifyLayer(name, parsed, "gerber");
      const contentBox = parsed.contentBox ?? bboxOf(parsed.shapes, false);
      return {name, kind, text, parsed, shapes: parsed.shapes, bbox: parsed.bbox || contentBox, contentBox, warnings: parsed.warnings, attributes: parsed.attributes, ...info};
    }

    function pointInRing(pt, ring) {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
        if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    }
    function hitShape(sh, pt, tol) {
      const b = shapeBox(sh);
      if (pt[0] < b[0] - tol || pt[0] > b[2] + tol || pt[1] < b[1] - tol || pt[1] > b[3] + tol) return false;
      if (sh.k === "circle") return Math.hypot(pt[0] - sh.x, pt[1] - sh.y) <= sh.r + tol;
      if (sh.k === "capsule") return segDist(pt, [sh.x1, sh.y1], [sh.x2, sh.y2]) <= sh.r + tol;
      if (sh.k === "arc") return arcDist(pt, sh) <= sh.r + tol;
      if (sh.k === "group") {
        // The last primitive under the point decides; a hole is entered only when truly inside it.
        for (let i = sh.shapes.length - 1; i >= 0; i--) {
          const p = sh.shapes[i];
          if (hitShape(p, pt, p.dark ? tol : 0)) return p.dark;
        }
        return false;
      }
      let w = 0;
      for (const ring of sh.rings) {
        if (pointInRing(pt, ring)) w++;
        else if (tol > 0) {
          for (let i = 0; i < ring.length; i++) if (segDist(pt, ring[i], ring[(i + 1) % ring.length]) <= tol) return true;
        }
      }
      return w % 2 === 1;
    }
    function formatAperture(ap) {
      if (!ap) return null;
      const p = (ap.params || []).map(v => +v.toFixed(4));
      if (ap.type === "C") return `D${ap.code} Circle Ø${p[0] ?? 0}`;
      if (ap.type === "R") return `D${ap.code} Rect ${p[0] ?? 0}×${p[1] ?? 0}`;
      if (ap.type === "O") return `D${ap.code} Obround ${p[0] ?? 0}×${p[1] ?? 0}`;
      if (ap.type === "P") return `D${ap.code} Polygon ${p[0] ?? 0} (${p[1] ?? 0}-gon)`;
      if (ap.type === "B") return `D${ap.code} Block (${ap.name})`;
      return `D${ap.code} Macro ${ap.name}${p.length ? " (" + p.join("×") + ")" : ""}`;
    }
    function drawBox(d) {
      const r = (d.width || 0) / 2, b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of d.points) {
        if (p[0] < b[0]) b[0] = p[0];
        if (p[1] < b[1]) b[1] = p[1];
        if (p[0] > b[2]) b[2] = p[0];
        if (p[1] > b[3]) b[3] = p[1];
      }
      return [b[0] - r, b[1] - r, b[2] + r, b[3] + r];
    }
    // Box indexes for hover, built once per parsed layer on first use (WaffleSpatial, main thread).
    const hoverIndexes = new WeakMap();
    function hoverIndex(entry, parsed) {
      let ix = hoverIndexes.get(parsed);
      if (!ix) {
        const index = (list, box) => globalThis.WaffleSpatial.create(list, box, 1);
        ix = Array.isArray(parsed.hits)
          ? {hits: index(parsed.hits, h => [h.x - h.d / 2, h.y - h.d / 2, h.x + h.d / 2, h.y + h.d / 2]), slots: index(parsed.slots, sl => shapeBox(slotShape(sl)))}
          : {flashes: index(parsed.flashes, f => bboxOf(f.shapes, false)), draws: index(parsed.draws, drawBox), shapes: index(entry.shapes || parsed.shapes, shapeBox)};
        hoverIndexes.set(parsed, ix);
      }
      return ix;
    }
    // The topmost item of an index within tol of pt, in reverse paint order.
    function topHit(index, pt, tol, hit) {
      const near = index.query([pt[0] - tol, pt[1] - tol, pt[0] + tol, pt[1] + tol]);
      for (let i = near.length - 1; i >= 0; i--) if (hit(near[i])) return near[i];
      return null;
    }
    function hitInspect(entry, pt, tol = .05) {
      if (!entry) return null;
      const parsed = entry.parsed || entry, ix = hoverIndex(entry, parsed), layer = entry.name || entry.layer;
      if (ix.hits) {
        const h = topHit(ix.hits, pt, tol, h => Math.hypot(pt[0] - h.x, pt[1] - h.y) <= h.d / 2 + tol);
        if (h) {
          return {kind: "Drill hit", layer, x: h.x, y: h.y, diameter: h.d,
            tool: `T${String(h.tool).padStart(2, "0")} Ø${h.d.toFixed(3)} mm`, plated: h.plated,
            box: [h.x - h.d / 2, h.y - h.d / 2, h.x + h.d / 2, h.y + h.d / 2]};
        }
        const sl = topHit(ix.slots, pt, tol, sl => hitShape(slotShape(sl), pt, tol));
        if (!sl) return null;
        const path = sl.arc ? Math.abs(sl.arc.da) * sl.arc.R : Math.hypot(sl.b[0] - sl.a[0], sl.b[1] - sl.a[1]);
        return {kind: "Drill slot", layer, x: (sl.a[0] + sl.b[0]) / 2, y: (sl.a[1] + sl.b[1]) / 2,
          diameter: sl.d, length: path + sl.d, tool: `T${String(sl.tool).padStart(2, "0")} Ø${sl.d.toFixed(3)} mm`, plated: sl.plated,
          box: shapeBox(slotShape(sl))};
      }
      // Prefer flashes first, then draws, then shapes (regions) in reverse paint order.
      const f = topHit(ix.flashes, pt, tol, f => f.shapes.some(s => hitShape(s, pt, tol)));
      if (f) {
        const attrs = f.attrs || {};
        return {
          kind: "Flash", layer, x: f.x, y: f.y,
          polarity: f.dark ? "Dark (LPD)" : "Clear (LPC)",
          aperture: formatAperture(f.ap), aperFunction: f.fn || f.ap?.fn || null,
          net: attrs[".N"] || null, component: attrs[".C"] || null, pin: attrs[".P"] || null,
          attrs, box: bboxOf(f.shapes, false), shapes: f.shapes
        };
      }
      const d = topHit(ix.draws, pt, tol, d => {
        for (let k = 1; k < d.points.length; k++) if (segDist(pt, d.points[k - 1], d.points[k]) <= (d.width || 0) / 2 + tol) return true;
        return false;
      });
      if (d) {
        const attrs = d.attrs || {}, p0 = d.points[0], p1 = d.points.at(-1);
        let len = 0;
        for (let k = 1; k < d.points.length; k++) len += Math.hypot(d.points[k][0] - d.points[k - 1][0], d.points[k][1] - d.points[k - 1][1]);
        return {
          kind: d.arc ? "Arc draw" : "Draw", layer,
          x: (p0[0] + p1[0]) / 2, y: (p0[1] + p1[1]) / 2, width: d.width, length: len,
          polarity: d.dark === false ? "Clear (LPC)" : "Dark (LPD)",
          aperture: formatAperture(d.ap), aperFunction: d.ap?.fn || null,
          net: attrs[".N"] || null, component: attrs[".C"] || null, pin: attrs[".P"] || null,
          attrs, box: drawBox(d)
        };
      }
      const s = topHit(ix.shapes, pt, tol, s => hitShape(s, pt, tol));
      if (!s) return null;
      const attrs = s.attrs || {}, b = shapeBox(s);
      const ap = s.apCode ? parsed.apertures?.get?.(s.apCode) : null;
      return {
        kind: s.k === "poly" ? "Region" : s.k === "circle" ? "Circle" : "Segment",
        layer, x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2,
        polarity: s.dark ? "Dark (LPD)" : "Clear (LPC)",
        aperture: formatAperture(ap), aperFunction: ap?.fn || null,
        net: attrs[".N"] || null, component: attrs[".C"] || null, pin: attrs[".P"] || null,
        attrs, box: b, shapes: [s]
      };
    }

    function isGerberText(text) {
      const head = String(text || "").slice(0, 4096);
      return /^%FS|^%MO(?:MM|IN)\*%|%TF\.FileFunction|%ADD\d+/m.test(head);
    }
    function isCamContent(name, content) {
      if (isCamFilename(name)) return true;
      const base = String(name || "").split(/[\\/]/).pop();
      if (!base || base.startsWith(".") || /__MACOSX/.test(name)) return false;
      if (CAM_DOC_IGNORE_RE.test(base) || NON_CAM_EXT_RE.test(base)) return false;
      if (content == null) return false;
      const sample = content instanceof Uint8Array ? decodeText(content.subarray(0, 4096))
        : content instanceof ArrayBuffer ? decodeText(new Uint8Array(content, 0, Math.min(4096, content.byteLength)))
        : String(content || "").slice(0, 4096);
      return isExcellonText(sample, base) || isGerberText(sample);
    }
    // -----------------------------------------------------------------------
    // ZIP extraction delegating strictly to WaffleZip.unzip (zip.js). again() unpacks that file once more,
    // for a reader that lost its bytes.
    function extractArchive(bytes) {
      const unzip = globalThis.WaffleZip?.unzip;
      if (typeof unzip !== "function") throw Error("ZIP extraction needs the ZIP reader.");
      const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const map = unzip(raw);
      const files = [];
      for (const [name, data] of map) {
        if (!isCamContent(name, data)) continue;
        files.push({name, data, again: () => unzip(raw).get(name)});
      }
      return files;
    }

    // Compares two files of one kind, each given as its text or parsed.
    function compareFiles(ref, out, options = {}) {
      const {kind, pixel, refNegative, outNegative, bounds, profile, box} = options;
      if (kind === "excellon") {
        const holes = file => typeof file === "string" ? parseExcellon(file) : file;
        return {kind, drills: compareDrills(holes(ref), holes(out))};
      }
      const {ref: refFile, out: outFile, ...result} = compareLayer(ref, out, {pixel, keepDiff: true, refNegative, outNegative, bounds, profile, box});
      return {kind, ...result};
    }

    // -----------------------------------------------------------------------
    // Shared Canvas2D CAM buffer rendering & Y-up camera view helpers.
    function camViewportFor(width, height, baseTransform) {
      if (!baseTransform) return null;
      let inv;
      try { inv = typeof DOMMatrix === "function" ? new DOMMatrix(baseTransform).inverse() : baseTransform.inverse?.(); }
      catch { return null; }
      if (!inv || !Number.isFinite(inv.a)) return null;
      const pts = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => [
        inv.a * x + inv.c * y + inv.e,
        inv.b * x + inv.d * y + inv.f
      ]);
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }

    function drawShape(ctx, sh, minR) {
      if (sh.k === "circle") {
        ctx.beginPath();
        ctx.arc(sh.x, sh.y, Math.max(sh.r, minR), 0, Math.PI * 2);
        ctx.fill();
      } else if (sh.k === "capsule") {
        ctx.lineWidth = Math.max(2 * sh.r, 2 * minR);
        ctx.beginPath();
        ctx.moveTo(sh.x1, sh.y1);
        ctx.lineTo(sh.x2, sh.y2);
        ctx.stroke();
      } else if (sh.k === "arc") {
        ctx.lineWidth = Math.max(2 * sh.r, 2 * minR);
        ctx.beginPath();
        ctx.arc(sh.cx, sh.cy, sh.R, sh.a0, sh.a0 + sh.da, sh.da < 0);
        ctx.stroke();
      } else if (sh.rings?.length) {
        ctx.beginPath();
        for (const ring of sh.rings) {
          if (ring.length < 2) continue;
          ctx.moveTo(ring[0][0], ring[0][1]);
          for (let i = 1; i < ring.length; i++) ctx.lineTo(ring[i][0], ring[i][1]);
          ctx.closePath();
        }
        ctx.fill("nonzero");
      }
    }
    // Whole device pixels covering a box under transform m, with a pixel of antialiasing, inside the buffer.
    function deviceBox(m, b, width, height) {
      const xs = [], ys = [];
      for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]]) { xs.push(m.a * x + m.c * y + m.e); ys.push(m.b * x + m.d * y + m.f); }
      return [Math.max(0, Math.floor(Math.min(...xs)) - 1), Math.max(0, Math.floor(Math.min(...ys)) - 1),
        Math.min(width, Math.ceil(Math.max(...xs)) + 1), Math.min(height, Math.ceil(Math.max(...ys)) + 1)];
    }
    const scratchLayers = new WeakMap();
    function scratchLayer(offCtx, width, height) {
      let ctx = scratchLayers.get(offCtx);
      if (!ctx) {
        const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) : offCtx.canvas.ownerDocument.createElement("canvas");
        scratchLayers.set(offCtx, ctx = canvas.getContext("2d"));
      }
      if (ctx.canvas.width !== width || ctx.canvas.height !== height) { ctx.canvas.width = width; ctx.canvas.height = height; }
      ctx.fillStyle = ctx.strokeStyle = "#ffffff";
      ctx.lineCap = ctx.lineJoin = "round";
      return ctx;
    }

    // Renders CAM shapes into an offscreen buffer with exact LPD (source-over) / LPC (destination-out)
    // polarity compositing BEFORE optional negative-film inversion and tinting via source-in.
    function paintLayerBuffer(offCtx, width, height, baseTransform, shapes, options = {}) {
      if (!offCtx || !(width > 0) || !(height > 0)) return false;
      offCtx.save();
      offCtx.setTransform(1, 0, 0, 1, 0, 0);
      offCtx.globalCompositeOperation = "source-over";
      offCtx.globalAlpha = 1;
      offCtx.clearRect(0, 0, width, height);
      if (!shapes?.length && !options.negative) { offCtx.restore(); return false; }

      if (baseTransform) {
        if (typeof baseTransform.a === "number") offCtx.setTransform(baseTransform.a, baseTransform.b, baseTransform.c, baseTransform.d, baseTransform.e, baseTransform.f);
        else if (Array.isArray(baseTransform)) offCtx.setTransform(...baseTransform);
      }
      const m = offCtx.getTransform();
      const pxPerMm = Math.max(0.05, Math.hypot(m.a, m.b));
      const pad = Math.max(0.5, 4 / pxPerMm);
      const view = options.viewport || camViewportFor(width, height, m);
      const minR = options.hairline === false ? 0 : 0.45 / pxPerMm;
      offCtx.fillStyle = "#ffffff";
      offCtx.strokeStyle = "#ffffff";
      offCtx.lineCap = "round";
      offCtx.lineJoin = "round";
      let drawn = 0;

      for (const sh of shapes || []) {
        if (view) {
          const b = shapeBox(sh);
          if (b[2] < view[0] - pad || b[0] > view[2] + pad || b[3] < view[1] - pad || b[1] > view[3] + pad) continue;
        }
        const op = sh.dark === false ? "destination-out" : "source-over";
        if (offCtx.globalCompositeOperation !== op) offCtx.globalCompositeOperation = op;
        if (sh.k === "group") {
          // The flash's own image on a scratch layer, copied onto the buffer at its polarity.
          const [x0, y0, x1, y1] = deviceBox(m, shapeBox(sh), width, height);
          if (x1 > x0 && y1 > y0) {
            const own = scratchLayer(offCtx, width, height);
            own.setTransform(1, 0, 0, 1, 0, 0);
            own.globalCompositeOperation = "source-over";
            own.clearRect(x0, y0, x1 - x0, y1 - y0);
            own.setTransform(m);
            for (const p of sh.shapes) {
              own.globalCompositeOperation = p.dark ? "source-over" : "destination-out";
              drawShape(own, p, minR);
            }
            offCtx.setTransform(1, 0, 0, 1, 0, 0);
            offCtx.drawImage(own.canvas, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
            offCtx.setTransform(m);
          }
        } else drawShape(offCtx, sh, minR);
        drawn++;
      }

      if (options.negative) {
        offCtx.globalCompositeOperation = "source-out";
        offCtx.fillStyle = "#ffffff";
        if (options.bounds) {
          const b = options.bounds;
          offCtx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
        } else {
          offCtx.setTransform(1, 0, 0, 1, 0, 0);
          offCtx.fillRect(0, 0, width, height);
        }
        drawn = Math.max(drawn, 1);
      }

      if (!options.monochrome && options.color && drawn > 0) {
        offCtx.setTransform(1, 0, 0, 1, 0, 0);
        offCtx.globalCompositeOperation = "source-in";
        offCtx.fillStyle = options.color;
        offCtx.fillRect(0, 0, width, height);
      }
      offCtx.restore();
      return drawn > 0;
    }

    // Y-up CAM viewport controller compatible with WaffleCamera, WaffleCanvasInput, and WaffleNavCommon.cameraFor.
    function createCamView(canvas, { onChange = null, minScale = 0.25, maxScale = 4000, referenceScale = 8, flipped = false } = {}) {
      const cam = { cx: 0, cy: 0, scale: referenceScale, referenceScale, flipped: !!flipped };
      const cssSize = () => [Math.max(1, canvas?.clientWidth || canvas?.width || 800), Math.max(1, canvas?.clientHeight || canvas?.height || 600)];
      const zoomScale = s => Math.max(minScale, Math.min(maxScale, Number.isFinite(s) ? s : cam.scale));
      const xSign = () => cam.flipped ? -1 : 1;
      const worldToScreen = p => {
        const [w, h] = cssSize();
        return [w / 2 + xSign() * (p[0] - cam.cx) * cam.scale, h / 2 - (p[1] - cam.cy) * cam.scale];
      };
      const screenToWorld = p => {
        const [w, h] = cssSize();
        return [cam.cx + xSign() * (p[0] - w / 2) / cam.scale, cam.cy - (p[1] - h / 2) / cam.scale];
      };
      const matrix = (dpr = 1) => {
        const [w, h] = cssSize(), k = cam.scale * dpr, sx = xSign();
        return new DOMMatrix([sx * k, 0, 0, -k, (w / 2 - sx * cam.cx * cam.scale) * dpr, (h / 2 + cam.cy * cam.scale) * dpr]);
      };
      const camera = () => ({ cx: cam.cx, cy: cam.cy, scale: cam.scale, referenceScale: cam.referenceScale, flipped: cam.flipped });
      const restoreCamera = next => {
        if (!next) return;
        if (Number.isFinite(next.cx)) cam.cx = next.cx;
        if (Number.isFinite(next.cy)) cam.cy = next.cy;
        if (Number.isFinite(next.scale)) cam.scale = zoomScale(next.scale);
        if (Number.isFinite(next.referenceScale)) cam.referenceScale = next.referenceScale;
        if (typeof next.flipped === "boolean") cam.flipped = next.flipped;
        onChange?.();
      };
      const setFlipped = on => {
        const next = !!on;
        if (cam.flipped === next) return;
        cam.flipped = next;
        onChange?.();
      };
      const zoom = (factor, at) => {
        const [w, h] = cssSize();
        const pt = Array.isArray(at) ? at : [w / 2, h / 2];
        const nextScale = zoomScale(cam.scale * factor);
        if (nextScale === cam.scale) return false;
        const [wx, wy] = screenToWorld(pt);
        cam.scale = nextScale;
        cam.cx = wx - xSign() * (pt[0] - w / 2) / nextScale;
        cam.cy = wy + (pt[1] - h / 2) / nextScale;
        onChange?.();
        return true;
      };
      const pan = (dx, dy) => {
        cam.cx -= xSign() * dx / cam.scale;
        cam.cy += dy / cam.scale;
        onChange?.();
      };
      const fit = (box, margin = 0.14) => {
        if (!box) return;
        const [w, h] = cssSize();
        const bw = Math.max(0.5, box[2] - box[0]), bh = Math.max(0.5, box[3] - box[1]);
        const scale = zoomScale(Math.min(w * (1 - margin) / bw, h * (1 - margin) / bh));
        cam.cx = (box[0] + box[2]) / 2;
        cam.cy = (box[1] + box[3]) / 2;
        cam.scale = scale;
        cam.referenceScale = scale;
        onChange?.();
      };
      return { canvas, camera, restoreCamera, zoomScale, zoom, pan, fit, worldToScreen, screenToWorld, matrix, setFlipped, flipped: () => cam.flipped, scale: () => cam.scale };
    }

    return Object.freeze({
      parseGerber, parseExcellon, excellonShapes, parseFile, compareFiles,
      vectorDeviation, pathDeviation, drawSegments, regionSegments,
      rasterize, gridFor, compareImages, compareLayer, compareFlashes, compareDrills, compareOutlines,
      holeShapes, layerOf, classifyLayer, hitInspect, extractArchive, isCamFilename, isCamContent, isFabCamFile, isExcellonText, isGerberText,
      CAM_ACCEPT, CAM_EXT_RE, CAM_DOC_IGNORE_RE,
      paintLayerBuffer, flatShapes, createCamView, camViewportFor,
      count, evalExpr, bboxOf, shapeBox, MM_PER_IN
    });
  }

  const engine = buildGerberEngine();

  // Shared UI/chrome/file-loading helpers for gerber-view.js, gerber-diff.js, and gerber-overlay.js.
  // Kept outside buildGerberEngine() so the Web Worker Blob stays pure and DOM-free.
  const camUI = (() => {
    const G = globalThis;
    const DESIGN_DROP_EXT = /\.(?:waffle|wpcb|wsch|wlib|wdraw|wpanel|prjpcb|pcbdoc|schdoc|kicad_pro|kicad_pcb|kicad_sch|kicad_dru|kicad_sym|kicad_mod|sch|brd|lbr|epro2?|esch2?|epcb2?|eprj[23]?|dsn|json|dxf|emn|idf|emp|idx|xml|net|frp|stackup|rul|schlib|pcblib|intlib|atrlib|dblib|svndblib|xlsx|tsv)$/i;
    const FALLBACK_COLORS = ["--accent", "--ok-ink", "--warning", "--danger", "--info", "--insight"];

    const camAccept = () => engine.CAM_ACCEPT || ".gbr,.gtl,.gbl,.drl,.zip";
    const entryBox = e => e?.bbox || e?.contentBox || e?.parsed?.contentBox || null;
    const unionBoxes = boxes => boxes.length ? [
      Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])),
      Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))
    ] : null;
    function tokenColor(prop, el) {
      const node = el || G.document?.documentElement;
      return node && typeof getComputedStyle === "function" ? getComputedStyle(node).getPropertyValue(prop).trim() : "";
    }
    function layerColor(info, index = 0, el) {
      const c = info?.pcbLayer && G.WafflePCBAppearance?.color?.(info.pcbLayer);
      return c || tokenColor(FALLBACK_COLORS[index % FALLBACK_COLORS.length], el) || "currentColor";
    }
    function isDesignDropFile(name) {
      const s = String(name || "");
      if (!s || /\.zip$/i.test(s) || engine.CAM_EXT_RE?.test(s)) return false;
      try {
        const k = G.WaffleDrop?.fileMetadata?.({ name: s }, true)?.kind;
        if (k === "design" || k === "library") return true;
      } catch {}
      return DESIGN_DROP_EXT.test(s);
    }
    function hasWaffleManifest(bytes) {
      const unzip = G.WaffleZip?.unzip;
      if (typeof unzip !== "function") return false;
      try {
        const map = unzip(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
        for (const name of map.keys()) if (/\.waffle$/i.test(name) && !/__MACOSX/.test(name)) return true;
      } catch {}
      return false;
    }
    function notifyUser(msg, kind = "warn") {
      if (!msg) return;
      G.WaffleNavCommon?.toast?.(msg, { kind });
      G.WaffleNavHost?.info?.(msg);
    }
    // Project switches dispose mounted CAM tabs, but lazy launches and
    // overlay loads can still be pending before there is a tab to dispose.
    function captureTarget(board = true) {
      const host = G.WaffleNavHost;
      if (!host?.project) return () => true;
      const current = G.WaffleProjectSession.capture(host, {document:board, revision:board});
      return () => G.WaffleNavHost === host && current();
    }
    function hasOpenPcb(projectOpt, docOpt) {
      if (docOpt?.kind === "pcb") return true;
      const host = G.WaffleNavHost;
      if (host?.isStarter?.() && !projectOpt) return false;
      const proj = projectOpt || host?.project?.();
      if (host?.doc?.()?.kind === "pcb") return true;
      return !!proj?.documents?.some?.(d => d.kind === "pcb");
    }
    function syncStandaloneChrome() {
      const body = G.document?.body;
      if (!body) return;
      const dv = G.WaffleDocViews;
      const on = (id, mod) => !!(dv?.isShown?.(id) && mod?.current?.()?.state?.()?.standalone);
      body.classList.toggle("gerber-viewer-mode", on("gerber-viewer", G.WaffleGerberViewer) || on("gerber-diff", G.WaffleGerberDiff));
    }
    function watchTheme(doc, onTheme) {
      G.addEventListener?.("atrium-theme", onTheme);
      const mo = typeof MutationObserver === "function" && doc?.documentElement ? new MutationObserver(onTheme) : null;
      mo?.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-id", "data-hc", "style"] });
      return () => { mo?.disconnect(); G.removeEventListener?.("atrium-theme", onTheme); };
    }
    function handleWheel(e, view, canvas, onChange) {
      e.preventDefault();
      const r = canvas.getBoundingClientRect(), at = [e.clientX - r.left, e.clientY - r.top];
      let done = false;
      if (typeof G.WaffleCamera?.wheel === "function") {
        try { done = G.WaffleCamera.wheel(e, view, at, canvas, onChange) !== false; } catch { done = false; }
      }
      if (!done) {
        if (e.ctrlKey || e.metaKey || (!e.shiftKey && Math.abs(e.deltaX) < 1)) {
          view.zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.008), at);
        } else {
          view.pan(-(e.shiftKey ? e.deltaY : e.deltaX), e.shiftKey ? 0 : -e.deltaY);
        }
      }
      onChange?.();
      return at;
    }
    // What reads the files: it needs this script, not the other way round.
    const jobs = async () => G.WaffleGerberJobs || await G.WaffleLazy.need("WaffleGerberJobs");
    async function parseCamItems(items, { filterNonCam = false, signal, isStale = () => false } = {}) {
      const toParse = [], errors = [];
      let emptyArchives = 0;
      for (const item of items || []) {
        if (!item) continue;
        if (item.parsed && Array.isArray(item.shapes)) { toParse.push({ preParsed: item }); continue; }
        const name = item.name || "layer.gbr";
        const data = item.data ?? item.content ?? item.text ?? item;
        if (/\.zip$/i.test(name)) {
          await G.WaffleLazy?.need?.("WaffleZip");
          if (isStale()) return { stale: true, parsed: [], errors, emptyArchives };
          const buf = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(0);
          try {
            const zfiles = engine.extractArchive(buf);
            if (!zfiles.length) emptyArchives++;
            for (const zf of zfiles) toParse.push(zf);
          } catch (err) { errors.push(`Couldn’t read archive ${name}: ${err?.message || err}`); }
        } else if (filterNonCam && !engine.isCamContent(name, data)) {
          continue;
        } else {
          toParse.push({ name, data, again: item.again });
        }
      }
      const lost = new Map(); // why -> the files that were not read for it
      const results = await Promise.all(toParse.map(async item => {
        if (item.preParsed) return item.preParsed;
        try { return await (await jobs()).read(item, { signal }); }
        catch (err) { return { failed: item.name, why: err?.message || String(err) }; }
      }));
      if (isStale()) return { stale: true, parsed: [], errors, emptyArchives };
      const parsed = [];
      for (const r of results) {
        if (!r.failed) parsed.push(r);
        else if (lost.has(r.why)) lost.get(r.why).push(r.failed);
        else lost.set(r.why, [r.failed]);
      }
      for (const [why, names] of lost) errors.push(`Couldn’t parse ${names.slice(0, 3).join(", ")}${names.length > 3 ? " +" + (names.length - 3) : ""}: ${why}`);
      return { stale: false, parsed, errors, emptyArchives };
    }
    // A file that could not be read is always said: its layer is missing in what is shown.
    function reportLoadOutcome({ parsed, errors, emptyArchives }, filterNonCam) {
      if (errors.length) notifyUser(errors.slice(0, 3).join(" "), parsed.length ? "warn" : "error");
      else if (emptyArchives > 0) notifyUser("No Gerber or Excellon CAM files found in the archive.", "warn");
      else if (filterNonCam) notifyUser("No Gerber or Excellon CAM files found in the dropped files.", "warn");
    }
    async function readFileList(fileList, { routeDesigns = false, onStart, isStale = () => false, errPrefix = "Couldn’t read files" } = {}) {
      const list = [...(fileList || [])];
      if (!list.length) return { done: true };
      if (routeDesigns) {
        const hasCam = list.some(f => engine.CAM_EXT_RE?.test(f?.name || ""));
        if (list.some(f => isDesignDropFile(f?.name)) && !hasCam) {
          void G.WaffleNavHost?.openFiles?.(list, { drop: true });
          return { done: true };
        }
      }
      onStart?.();
      let loaded;
      try {
        loaded = await Promise.all(list.map(async f => {
          const again = async () => new Uint8Array(await f.arrayBuffer());
          return { name: f.name, data: await again(), again };
        }));
      } catch (err) {
        if (!isStale()) notifyUser(`${errPrefix}: ${err?.message || err}`, "error");
        return { done: true };
      }
      if (isStale()) return { done: true };
      if (routeDesigns && loaded.length === 1 && /\.zip$/i.test(loaded[0].name)) {
        await G.WaffleLazy?.need?.("WaffleZip");
        if (isStale()) return { done: true };
        if (hasWaffleManifest(loaded[0].data)) {
          let hasCamInZip = false;
          try { hasCamInZip = engine.extractArchive(loaded[0].data).length > 0; } catch {}
          if (!hasCamInZip) {
            void G.WaffleNavHost?.openFiles?.(list, { drop: true });
            return { done: true };
          }
        }
      }
      return { done: false, list, loaded };
    }
    function scheduleStandaloneReturn(siblingId, hasSelf) {
      Promise.resolve().then(() => {
        if (G.WaffleDocViews?.isOpen?.(siblingId)) G.WaffleDocViews.show(siblingId);
        else if (!hasSelf() && G.WaffleNavHost?.isStarter?.()) G.WaffleStartPage?.open?.();
      });
    }
    function wireStandaloneHost(actionId, getInstance, onAction) {
      G.WaffleNavCommon?.ready?.(host => {
        const sync = () => {
          const inst = getInstance();
          if (inst?.state?.()?.standalone && host.isStarter?.() === false) inst.exitStandalone?.();
          syncStandaloneChrome();
        };
        host.on?.("document", sync);
        host.on?.("change", sync);
        host.registerAction?.(actionId, () => onAction(host));
      });
    }
    return Object.freeze({
      camAccept, entryBox, unionBoxes, tokenColor, layerColor, isDesignDropFile, hasWaffleManifest,
      notifyUser, captureTarget, hasOpenPcb, syncStandaloneChrome, watchTheme, handleWheel, parseCamItems,
      reportLoadOutcome, readFileList, scheduleStandaloneReturn, wireStandaloneHost
    });
  })();

  globalThis.WaffleGerberParser = Object.freeze({ ...engine, camUI, source: () => "(" + buildGerberEngine + ")()" });
})();
