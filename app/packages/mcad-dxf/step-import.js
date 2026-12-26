"use strict";
// STEP (ISO 10303-21) component models for the 3D view: a bounded reader and tessellator,
// run in a worker. Loaded lazily (WaffleLazy "WaffleSTEPImport") by the 3D view and the
// footprint editor; the STEP export copies embedded models verbatim (step-export.js).
//
// STEP is untrusted input. The reader caps the text size, the entity count, the nesting depth
// of entity arguments, reference-chain depth, faces, loop points, triangles and repeated parts, and a worker
// watchdog stops a slow job. Nothing is evaluated: the text is tokenised into plain values.
//
// Supported (tessellated exactly, to a chord tolerance):
//   solids   MANIFOLD_SOLID_BREP, BREP_WITH_VOIDS, FACETED_BREP, SHELL_BASED_SURFACE_MODEL
//            (CLOSED_SHELL / OPEN_SHELL), under SHAPE_REPRESENTATION items, MAPPED_ITEM and
//            nested assemblies (REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION +
//            ITEM_DEFINED_TRANSFORMATION)
//   faces    ADVANCED_FACE / FACE_SURFACE on PLANE and CYLINDRICAL_SURFACE; FACE with POLY_LOOP
//   edges    LINE, CIRCLE, ELLIPSE, B_SPLINE_CURVE_WITH_KNOTS (rational too), POLYLINE,
//            TRIMMED_CURVE, SURFACE_CURVE / SEAM_CURVE (their 3D curve)
//   colours  STYLED_ITEM and OVER_RIDING_STYLED_ITEM -> COLOUR_RGB or a pre-defined colour, on faces, shells, solids,
//            mapped items and shapes; the innermost wins
//   units    millimetre, metre, inch
// Approximated: faces on any other surface (B-spline, cone, sphere, torus, revolution ...) are
// drawn as their boundary polygon, triangulated on its best-fit plane; the result counts them.
// Where a sphere, torus, cone or B-spline surface goes past its boundary along an axis, the triangles
// go through its furthest point there, so the bounding box is that of the surface. A whole one is drawn as it is.
// When nothing can be tessellated the caller falls back to the model's bounding box.
//
//   WaffleSTEPImport.LIMITS
//   WaffleSTEPImport.tessellate(text, opts)  -> result (synchronous, this thread)
//   WaffleSTEPImport.load(text, opts)        -> Promise<result> (worker when possible, cached)
//   WaffleSTEPImport.cached(text)            -> result or null
//   WaffleSTEPImport.ensure(text)            -> result (synchronous, cached; for DRC)
//   WaffleSTEPImport.summary(result)         -> one line for the UI
// result: {parts:[{color:[r,g,b], positions, normals, indices}], bbox:[x0,y0,z0,x1,y1,z1] (mm),
//          stats:{entities, solids, faces, planar, cylindrical, faceted, approximated, skipped, triangles, ms},
//          notes:[...]}
globalThis.WaffleSTEPImport = (() => {
  // The core is self-contained (no outer references) so it can be sent to a worker as text.
  function STEPCore() {
    // A 32 MB file of real records (40 to 60 bytes each) holds up to about 800000 entities; each costs about 0.6 kB here.
    const LIMITS = {bytes: 32 * 1048576, entities: 1000000, depth: 32, refDepth: 24, faces: 60000, loopPoints: 20000, curvePoints: 256, triangles: 1500000, visits: 10000000};
    const TAU = Math.PI * 2;
    class Limit extends Error {}

    // ---------------------------------------------------------------------------
    // Polygon-with-holes triangulation: y-monotone decomposition (sweep line),
    // then the stack algorithm per monotone piece. O(n log n), no Steiner points.
    // rings: arrays of [x0,y0,x1,y1,...] with the interior on the left of every
    // ring (outer counter-clockwise, holes clockwise). Returns a Uint32Array of
    // counter-clockwise triangles indexing the concatenated ring points.
    // Rings may meet: at a corner, along an edge, or with a corner on an edge. A caller that makes a solid of the
    // region wants none of that: touching = false leaves such rings to the plain sweep, which can refuse them.
    class TriangulationError extends Error {}
    function triangulate(rings, verify = false, touching = true) {
      let N = 0;
      for (const r of rings) N += r.length >> 1;
      const X = new Float64Array(N), Y = new Float64Array(N), prev = new Int32Array(N), next = new Int32Array(N);
      let k = 0;
      for (const r of rings) {
        const n = r.length >> 1, s = k;
        for (let i = 0; i < n; i++, k++) { X[k] = r[2 * i]; Y[k] = r[2 * i + 1]; prev[k] = s + (i + n - 1) % n; next[k] = s + (i + 1) % n; }
      }
      let out = null, failed = null;
      try { out = sweep(X, Y, prev, next); } catch (e) { if (!touching || !(e instanceof TriangulationError)) throw e; failed = e; }
      // The sweep cannot always tell rings that meet apart. Where they are within MEET, the sliver between them may be lost.
      if (touching && (failed || !covers(out, MEET))) {
        const apart = partRings(X, Y, next);
        if (apart) try {
          const parted = sweep(apart.X, apart.Y, apart.prev, apart.next).map(i => apart.id[i]);
          if (covers(parted, MEET)) return Uint32Array.from(parted);
        } catch (e) { if (!(e instanceof TriangulationError)) throw e; }
        if (failed) throw failed;
      }
      if (verify && !covers(out, 0)) throw new TriangulationError("The triangles do not cover the region and its holes.");
      return Uint32Array.from(out);

      function covers(out, sliver) {
        const cross = (a, b, c) => (X[b] - X[a]) * (Y[c] - Y[a]) - (Y[b] - Y[a]) * (X[c] - X[a]);
        let expected = 0, actual = 0, begin = 0;
        for (const r of rings) {
          const end = begin + (r.length >> 1);
          for (let i = begin + 1; i + 1 < end; i++) expected += cross(begin, i, i + 1);
          begin = end;
        }
        for (let i = 0; i < out.length; i += 3) actual += cross(out[i], out[i + 1], out[i + 2]);
        const off = Math.abs(expected - actual) - 1e-10 * Math.max(1, expected);
        return expected > 0 && actual > 0 && (off <= 0 || sliver > 0 && off <= sliver * X.reduce((sum, x, i) => sum + Math.hypot(X[next[i]] - x, Y[next[i]] - Y[i]), 0));
      }
    }
    // The same region for the sweep, with its rings a hair apart where they meet. Points within MEET are one point and a
    // point on an edge splits it. An edge run both ways encloses nothing and goes. At a point several corners share, each
    // edge in is joined to the edge out across its own piece of the interior, and that corner moves into the piece.
    // id: the ring point of each corner. Null when nothing meets, when the rings cross, or when the search takes too long.
    const MEET = 1e-6;
    function partRings(X, Y, next) {
      const N = X.length, one = new Int32Array(N), side = Math.ceil(Math.sqrt(N));
      let met = false, left = 1e4 + 64 * N, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let v = 0; v < N; v++) { x0 = Math.min(x0, X[v]); x1 = Math.max(x1, X[v]); y0 = Math.min(y0, Y[v]); y1 = Math.max(y1, Y[v]); }
      // A grid over the rings, with a list of points and one of edges to each cell. An entry leads to the one before it.
      const wide = side / (x1 - x0 || 1), high = side / (y1 - y0 || 1), cell = (d, per) => Math.max(0, Math.min(side - 1, Math.floor(d * per)));
      const points = new Int32Array(side * side).fill(-1), before = new Int32Array(N), edges = new Int32Array(side * side).fill(-1);
      let entries = new Int32Array(16 * N), filled = 0;
      for (let v = 0; v < N; v++) {
        const x = X[v] - x0, y = Y[v] - y0;
        one[v] = v;
        for (let i = cell(x - MEET, wide), to = cell(x + MEET, wide); i <= to; i++) for (let j = cell(y - MEET, high), up = cell(y + MEET, high); j <= up; j++) for (let a = points[i * side + j]; a >= 0; a = before[a]) {
          if (--left < 0) return null;
          if (one[v] === v && Math.hypot(X[a] - X[v], Y[a] - Y[v]) < MEET) one[v] = a;
        }
        if (one[v] === v) { const k = cell(x, wide) * side + cell(y, high); before[v] = points[k]; points[k] = v; } else met = true;
      }
      for (let e = 0; e < N; e++) {
        const a = Y[e] < Y[next[e]] ? e : next[e], b = a === e ? next[e] : e, ax = X[a] - x0, ay = Y[a] - y0, slope = (X[b] - X[a]) / (Y[b] - Y[a]), end = Y[b] - y0;
        for (let j = cell(ay - MEET, high), up = cell(end + MEET, high); j <= up; j++) {
          // The part of the edge in this row.
          const p = Number.isFinite(slope) ? ax + slope * Math.max(0, j / high - MEET - ay) : ax, q = Number.isFinite(slope) ? ax + slope * Math.max(0, Math.min(end, (j + 1) / high + MEET) - ay) : X[b] - x0;
          const from = cell(Math.min(p, q) - MEET, wide), to = cell(Math.max(p, q) + MEET, wide);
          if ((left -= to - from + 1) < 0) return null;
          if (filled + 2 * (to - from + 1) > entries.length) { const more = new Int32Array(2 * entries.length + 2 * side); more.set(entries); entries = more; }
          for (let k = from * side + j; k <= to * side + j; k += side) { entries[filled] = e; entries[filled + 1] = edges[k]; edges[k] = filled; filled += 2; }
        }
      }
      const cuts = new Map(), runs = new Map();
      for (let v = 0; v < N; v++) if (one[v] === v) for (let k = edges[cell(X[v] - x0, wide) * side + cell(Y[v] - y0, high)]; k >= 0; k = entries[k + 1]) {
        if (--left < 0) return null;
        const e = entries[k], a = one[e], b = one[next[e]], dx = X[b] - X[a], dy = Y[b] - Y[a], l = Math.hypot(dx, dy), x = X[v] - X[a], y = Y[v] - Y[a], t = x * dx + y * dy;
        if (v === a || v === b || !(t > 0 && t < l * l) || Math.abs(x * dy - y * dx) >= MEET * l) continue;
        if (!cuts.has(e)) cuts.set(e, []);
        cuts.get(e).push([t, v]); met = true;
      }
      const run = (a, b) => { const back = b * N + a, n = runs.get(back); if (n) { met = true; if (n > 1) runs.set(back, n - 1); else runs.delete(back); } else if (a !== b) runs.set(a * N + b, (runs.get(a * N + b) || 0) + 1); };
      for (let e = 0; e < N; e++) {
        let a = one[e];
        for (const [, v] of (cuts.get(e) || []).sort((p, q) => p[0] - q[0])) { run(a, v); a = v; }
        run(a, one[next[e]]);
      }
      if (!met) return null;
      const id = [...runs.keys()].map(k => Math.floor(k / N)), ends = [...runs.keys()].map(k => k % N), n = id.length;
      const PX = id.map(v => X[v]), PY = id.map(v => Y[v]), P = new Int32Array(n), Q = new Int32Array(n), corners = new Map();
      if ([...runs.values()].some(c => c > 1)) return null;
      for (let e = 0; e < n; e++) for (const out of [true, false]) {
        const v = out ? id[e] : ends[e], w = out ? ends[e] : id[e];
        if (!corners.has(v)) corners.set(v, []);
        corners.get(v).push({e, out, angle: Math.atan2(Y[w] - Y[v], X[w] - X[v]), reach: Math.hypot(X[w] - X[v], Y[w] - Y[v])});
      }
      for (const list of corners.values()) {
        list.sort((a, b) => a.angle - b.angle);
        for (let i = 0; i < list.length; i++) {
          const a = list[i], b = list[(i + 1) % list.length];
          if (a.out === b.out) return null;
          if (!a.out) continue;
          Q[b.e] = a.e; P[a.e] = b.e;
          if (list.length === 2) continue;
          const width = i + 1 < list.length ? b.angle - a.angle : b.angle - a.angle + TAU, to = a.angle + width / 2, by = Math.min(1e-7, 1e-3 * a.reach, 1e-3 * b.reach);
          PX[a.e] += by * Math.cos(to); PY[a.e] += by * Math.sin(to);
        }
      }
      return {X: PX, Y: PY, prev: P, next: Q, id};
    }
    function sweep(X, Y, prev, next) {
      const N = X.length;
      // A shear makes equal heights distinct without changing connectivity or orientation.
      const SH = 1.3712e-7, YS = new Float64Array(N);
      for (let i = 0; i < N; i++) YS[i] = Y[i] + SH * X[i];
      const above = (a, b) => YS[a] > YS[b] || (YS[a] === YS[b] && X[a] < X[b]);
      const order = new Int32Array(N);
      for (let i = 0; i < N; i++) order[i] = i;
      order.sort((a, b) => YS[b] - YS[a] || X[a] - X[b]);
      const xAt = (e, y) => { const a = e, b = next[e], ya = YS[a], yb = YS[b]; if (ya === yb) return Math.max(X[a], X[b]); return X[a] + (X[b] - X[a]) * (y - ya) / (yb - ya); };
      const T = [], helper = new Int32Array(N).fill(-1), isMerge = new Uint8Array(N);
      const diag = [];
      const leftOf = v => { // index in T of the edge directly left of v
        const y = YS[v], x = X[v];
        let lo = 0, hi = T.length - 1, best = -1;
        while (lo <= hi) { const m = (lo + hi) >> 1; if (xAt(T[m], y) < x) { best = m; lo = m + 1; } else hi = m - 1; }
        return best;
      };
      const insert = (e, v) => { const y = YS[v], x = X[v]; let lo = 0, hi = T.length; while (lo < hi) { const m = (lo + hi) >> 1; if (xAt(T[m], y) < x) lo = m + 1; else hi = m; } T.splice(lo, 0, e); };
      const remove = e => { const i = T.lastIndexOf(e); if (i >= 0) T.splice(i, 1); };
      for (let oi = 0; oi < N; oi++) {
        const v = order[oi], p = prev[v], n = next[v];
        const pa = above(p, v), na = above(n, v);
        const cross = (X[v] - X[p]) * (YS[n] - YS[v]) - (YS[v] - YS[p]) * (X[n] - X[v]);
        if (!pa && !na) {
          if (cross > 0) { insert(v, v); helper[v] = v; } // start
          else { // split
            const j = leftOf(v);
            if (j >= 0) { const e = T[j]; diag.push(v, helper[e]); helper[e] = v; }
            insert(v, v); helper[v] = v;
          }
        } else if (pa && na) {
          if (helper[p] >= 0 && isMerge[helper[p]]) diag.push(v, helper[p]);
          remove(p);
          if (cross <= 0) { // merge
            isMerge[v] = 1;
            const j = leftOf(v);
            if (j >= 0) { const e = T[j]; if (isMerge[helper[e]]) diag.push(v, helper[e]); helper[e] = v; }
          }
        } else if (pa) { // regular, interior to the right
          if (helper[p] >= 0 && isMerge[helper[p]]) diag.push(v, helper[p]);
          remove(p); insert(v, v); helper[v] = v;
        } else { // regular, interior to the left
          const j = leftOf(v);
          if (j >= 0) { const e = T[j]; if (isMerge[helper[e]]) diag.push(v, helper[e]); helper[e] = v; }
        }
      }
      // Half-edge faces. Each vertex has its boundary edge plus diagonals.
      const out = [];
      const extra = new Map();
      for (let i = 0; i < diag.length; i += 2) {
        const a = diag[i], b = diag[i + 1];
        if (a === b) continue;
        (extra.get(a) || extra.set(a, []).get(a)).push(b);
        (extra.get(b) || extra.set(b, []).get(b)).push(a);
      }
      const usedBoundary = new Uint8Array(N), usedDiag = new Set();
      const nextOf = (u, w) => { // next vertex after half-edge u->w on the face to its left
        const ex = extra.get(w);
        if (!ex) return next[w];
        const rx = X[u] - X[w], ry = YS[u] - YS[w];
        let best = next[w], bestA = Infinity;
        for (const x of [next[w], ...ex]) {
          if (x === u && x !== next[w]) continue;
          const dx = X[x] - X[w], dy = YS[x] - YS[w];
          let a = Math.atan2(dx * ry - dy * rx, dx * rx + dy * ry); // clockwise angle from (u - w)
          if (a <= 0) a += TAU;
          if (a < bestA) { bestA = a; best = x; }
        }
        return best;
      };
      const markUsed = (u, w) => { if (next[u] === w && !usedBoundary[u]) usedBoundary[u] = 1; else usedDiag.add(u * N + w); };
      const face = [];
      const walk = (u, w) => {
        face.length = 0;
        let a = u, b = w, guard = 0;
        do {
          face.push(a); markUsed(a, b);
          const c = nextOf(a, b); a = b; b = c;
          if (++guard > N + diag.length + 4) throw new TriangulationError("Triangulation failed to close a face.");
        } while (!(a === u && b === w));
        monotone(face, out);
      };
      for (let u = 0; u < N; u++) if (!usedBoundary[u]) walk(u, next[u]);
      for (const [a, list] of extra) for (const b of list) if (!usedDiag.has(a * N + b)) walk(a, b);
      return out;

      function monotone(f, out) {
        const n = f.length;
        if (n < 3) return;
        if (n === 3) { emit(f[0], f[1], f[2]); return; }
        let top = 0, bot = 0;
        for (let i = 1; i < n; i++) { if (above(f[i], f[top])) top = i; if (above(f[bot], f[i])) bot = i; }
        const left = new Map();
        for (let i = top; i !== bot; i = (i + 1) % n) left.set(f[i], true);
        for (let i = bot; i !== top; i = (i + 1) % n) left.set(f[i], false);
        // Merge the two chains in sweep order.
        const s = [];
        { let i = top, j = top; s.push(f[top]); i = (top + 1) % n; j = (top + n - 1) % n;
          while (s.length < n) { if (i === bot && j === bot) { s.push(f[bot]); break; } if (j === bot || (i !== bot && above(f[i], f[j]))) { s.push(f[i]); i = (i + 1) % n; } else { s.push(f[j]); j = (j + n - 1) % n; } } }
        const st = [s[0], s[1]];
        for (let j = 2; j < n - 1; j++) {
          const u = s[j];
          if (left.get(u) !== left.get(st[st.length - 1])) {
            while (st.length > 1) { const a = st.pop(); emit(u, a, st[st.length - 1]); }
            st.pop(); st.push(s[j - 1], u);
          } else {
            let last = st.pop();
            while (st.length) {
              const t = st[st.length - 1];
              const c = (X[last] - X[u]) * (YS[t] - YS[u]) - (YS[last] - YS[u]) * (X[t] - X[u]);
              if (left.get(u) ? c < 0 : c > 0) { emit(u, last, t); last = st.pop(); } else break;
            }
            st.push(last, u);
          }
        }
        const u = s[n - 1];
        while (st.length > 1) { const a = st.pop(); emit(u, a, st[st.length - 1]); }
      }
      function emit(a, b, c) {
        const cr = (X[b] - X[a]) * (YS[c] - YS[a]) - (YS[b] - YS[a]) * (X[c] - X[a]);
        if (cr >= 0) out.push(a, b, c); else out.push(a, c, b);
      }
    }

    // ------------------------------------------------------------ reader
    // Import reads a compact map for tessellation. The writer also needs ordered
    // source records for copying, and its public entity representation.
    function stringEnd(text, start) {
      for (let i = start + 1; i < text.length; i++) if (text[i] === "'") {
        if (text[i + 1] !== "'") return i;
        i++;
      }
      return text.length;
    }
    function commentEnd(text, start) {
      const end = text.indexOf("*/", start + 2);
      return end < 0 ? text.length : end + 2;
    }
    // Component merging has always removed comments before copying original bodies.
    function withoutComments(text, start) {
      if (text.indexOf("/*", start) < 0) return text;
      const chunks = [];
      let from = 0;
      for (let i = start; i < text.length; i++) {
        if (text[i] === "'") i = stringEnd(text, i);
        else if (text[i] === "/" && text[i + 1] === "*") {
          chunks.push(text.slice(from, i));
          from = commentEnd(text, i);
          i = from - 1;
        }
      }
      chunks.push(text.slice(from));
      return chunks.join("");
    }
    // Where the statement at i ends if it is the one looked for, else -1. Space, a byte order mark and comments may come first.
    function statement(text, i, what) {
      for (;;) {
        while (i < text.length && /\s/.test(text[i])) i++;
        if (text[i] !== "/" || text[i + 1] !== "*") break;
        i = commentEnd(text, i);
      }
      what.lastIndex = i;
      return what.test(text) ? what.lastIndex : -1;
    }
    function afterStatement(text, i) {
      for (; i < text.length && text[i] !== ";"; i++) {
        if (text[i] === "'") i = stringEnd(text, i);
        else if (text[i] === "/" && text[i + 1] === "*") i = commentEnd(text, i) - 1;
      }
      return i + 1;
    }
    // Past the start of a data section, which may name itself and its schemas: DATA; or DATA('part',('SCHEMA'));
    const dataAt = (text, i) => statement(text, i, /DATA\s*(?=[;(])/y) < 0 ? -1 : afterStatement(text, i);
    function read(text, L, writer = false, bodyOnly = false) {
      let i = 0;
      if (!bodyOnly) {
        if (typeof text !== "string") throw new Limit("The STEP model is not text.");
        if (text.length > L.bytes) throw new Limit("The STEP model is larger than " + Math.round(L.bytes / 1048576) + " MB.");
        i = statement(text, 0, writer ? /ISO-10303-21\s*;/iy : /ISO-10303-21\s*;/y);
        if (i < 0) throw new Limit(writer ? "not an ISO 10303-21 file" : "Not an ISO 10303-21 (STEP) file.");
        let ds = -1;
        while (ds < 0 && i < text.length) if ((ds = dataAt(text, i)) < 0) i = afterStatement(text, i);
        if (ds < 0) {
          // A header with a slip in it, such as an apostrophe in a file name: the first DATA; that records follow.
          const loose = /\bDATA\s*;(?=\s*(?:#|\/\*|ENDSEC\b))/g;
          if (!loose.test(text)) throw new Limit(writer ? "The STEP text has no DATA section." : "The STEP file has no DATA section.");
          ds = loose.lastIndex;
        }
        if (writer) text = withoutComments(text, i);
      }
      const n = text.length;
      function ws() {
        if (writer) { while (i < n && /\s/.test(text[i])) i++; return; }
        for (;;) {
          while (i < n && text.charCodeAt(i) <= 32) i++;
          if (text[i] !== "/" || text[i + 1] !== "*") return;
          i = commentEnd(text, i);
        i = ds;
        }
      }
      function kw() {
        const s = i, end = writer ? Math.min(n, i + 80) : n;
        if (writer && !/^[A-Z_]/.test(text[i] || "")) return "";
        while (i < end) {
          const c = text.charCodeAt(i);
          if (c >= 65 && c <= 90 || c >= 48 && c <= 57 || c === 95 || !writer && c >= 97 && c <= 122) i++;
          else break;
        }
        return text.slice(s, i).toUpperCase();
      }
      function list(depth) {
        if (depth > L.depth) throw new Limit("The STEP model nests entity arguments deeper than " + L.depth + " levels.");
        if (text[i] !== "(") throw Error("Expected ( near offset " + i);
        i++; const out = []; ws();
        if (text[i] === ")") { i++; return out; }
        for (;;) {
          out.push(value(depth)); ws();
          if (text[i] === ",") { i++; continue; }
          if (text[i] === ")") { i++; return out; }
          throw Error("Expected , or ) near offset " + i);
        }
      }
      function digits(end = n) {
        const s = i;
        let v = 0;
        for (let c; i < end && (c = text.charCodeAt(i)) >= 48 && c <= 57; i++) v = 10 * v + c - 48;
        if (writer && i === s) throw Error("Bad reference near offset " + i);
        return i - s > 15 ? +text.slice(s, i) : v;
      }
      function value(depth) {
        ws();
        const ch = text[i];
        if (ch === "#") {
          const end = writer ? Math.min(n, i + 24) : n;
          i++; const ref = digits(end); return writer ? {ref} : {r: ref};
        }
        if (ch === "'") {
          const j = stringEnd(text, i);
          if (writer && j >= n) throw Error("Unterminated string");
          const s = text.slice(i + 1, j); i = j + 1;
          return writer ? {str: s.replace(/''/g, "'")} : {s};
        }
        if (ch === ".") {
          const j = text.indexOf(".", i + 1), e = text.slice(i + 1, j);
          if (j < 0 || j - i > (writer ? 79 : 64) || writer && !/^[A-Z_][A-Z0-9_]*$/.test(e)) throw Error("Bad enumeration");
          i = j + 1; return writer ? {enum: e} : {e};
        }
        if (ch === "$" || ch === "*") { i++; return writer ? {omit: ch} : null; }
        if (ch === "(") return list(depth + 1);
        if (ch === "\"") { const j = text.indexOf("\"", i + 1); if (j < 0) throw Error("Bad binary"); i = j + 1; return writer ? {bin: true} : null; }
        if (ch === "-" || ch === "+" || (ch >= "0" && ch <= "9")) {
          if (writer) {
            const number = /^[+-]?\d+(\.\d*)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 40));
            if (!number) throw Error("Bad number near offset " + i);
            i += number[0].length; return +number[0];
          }
          const s = i++;
          for (; i < n; i++) { const c = text.charCodeAt(i); if (!(c >= 48 && c <= 57 || c === 46 || c === 45 || c === 69 || c === 43 || c === 101)) break; } // 0-9 . - E + e
          const number = +text.slice(s, i);
          if (!Number.isFinite(number)) throw Error("Bad number");
          return number;
        }
        return named(depth + 1, "Unexpected '" + ch + "'");
      }
      function named(depth, diagnosis = "Bad entity") {
        const k = kw();
        if (!k) throw Error(diagnosis + " near offset " + i);
        ws(); const a = list(depth);
        return writer ? {type: k, args: a} : {t: k, a};
      }
      function entity() {
        if (text[i] !== "(") return named(1);
        i++; const parts = writer ? [] : {}; ws();
        while (text[i] !== ")") {
          const part = named(1);
          if (writer) parts.push(part); else parts[part.t] = part.a;
          ws();
          if (i >= n) throw Error("Unterminated entity");
        }
        i++;
        return writer ? {complex: parts} : {t: "", parts};
      }
      if (bodyOnly) {
        ws(); const e = entity(); ws();
        if (i !== n) throw Error("Trailing text in entity: " + text.slice(0, 80));
        return e;
      }
      const E = new Map(), records = writer ? [] : null;
      for (;;) {
        ws();
        if (i >= n) throw Error("The STEP DATA section is not terminated.");
        if (writer ? /^ENDSEC$/i.test(text.slice(i, i + 6)) : text.startsWith("ENDSEC", i)) {
          i += 6; ws();
          if (writer && text[i] !== ";") throw Error("The STEP DATA section is not terminated.");
          const more = dataAt(text, i + 1); // the third edition allows several
          if (more < 0) break;
          i = more; continue;
        }
        if (text[i] !== "#") throw Error("Bad instance near offset " + i);
        i++; const id = digits(); ws();
        if (text[i] !== "=") throw Error("Bad instance #" + id);
        i++; ws();
        const from = i, e = entity(), to = i;
        ws();
        if (text[i] !== ";") throw Error("Expected ; after #" + id);
        i++;
        if (records) records.push({id, body: text.slice(from, to), entity: e});
        else {
          if (E.has(id)) throw Error("Duplicate STEP instance #" + id + ".");
          E.set(id, e);
        }
        if ((records ? records.length : E.size) > L.entities) throw new Limit("The STEP model has more than " + L.entities + " entities.");
      }
      return records || E;
    }
    const readImport = (text, limits) => /** @type {Map<number, any>} */ (read(text, limits));
    const readWriter = (text, limits, bodyOnly = false) => read(text, limits, true, bodyOnly);
    // What a file shows: the shape of every product no assembly uses, as [{product, rep}].
    // args(entity, type) and ref(value) read either form of entity.
    function topShapes(E, args, ref) {
      const used = new Map(), shapes = [], tops = new Map(), placed = new Map();
      for (const e of E.values()) {
        const a = args(e, "NEXT_ASSEMBLY_USAGE_OCCURRENCE"), s = args(e, "SHAPE_DEFINITION_REPRESENTATION");
        if (a) { if (!used.has(ref(a[4]))) used.set(ref(a[4]), []); used.get(ref(a[4])).push(ref(a[3])); } else if (s) shapes.push(s);
      }
      for (const a of shapes) {
        const product = productOf(a), rep = ref(a[1]);
        if (args(E.get(product), "PRODUCT_DEFINITION") && !used.has(product) && E.has(rep) && !tops.has(rep)) tops.set(rep, {product, rep});
      }
      return ownShapes(E, args, ref, [...tops.keys()], placed).map(rep => tops.get(rep));
    }
    // The representations that no other of them draws through a MAPPED_ITEM: a mapped one is part of the one that maps it.
    // placed: the shapes of the products an assembly's shape places.
    function ownShapes(E, args, ref, reps, placed = new Map()) {
      if (reps.length < 2) return reps;
      const productOf = a => ref(args(E.get(ref(a[0])), "PRODUCT_DEFINITION_SHAPE")?.[2]), parts = new Map(shapes.map(a => [productOf(a), ref(a[1])]));
      for (const [product, assemblies] of used) for (const a of assemblies) { const rep = parts.get(a); if (!placed.has(rep)) placed.set(rep, []); placed.get(rep).push(parts.get(product)); }
      // A product's shape may be a bare frame, joined to its geometry by a relationship without a transformation.
      const joined = new Map(), mapped = new Set(), drawn = [...reps];
      const join = (a, b) => { if (!joined.has(a)) joined.set(a, []); joined.get(a).push(b); };
      for (const e of E.values()) {
        if (args(e, "REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION")) continue;
        const a = args(e, "SHAPE_REPRESENTATION_RELATIONSHIP") || args(e, "REPRESENTATION_RELATIONSHIP");
        if (a?.length === 4) { join(ref(a[2]), ref(a[3])); join(ref(a[3]), ref(a[2])); }
      }
      const spread = (list, visit) => { const seen = new Set(); for (const r of list) if (!seen.has(r)) { seen.add(r); visit?.(r); for (const q of joined.get(r) || []) list.push(q); } return seen; };
      spread(drawn, r => {
        const e = E.get(r), a = args(e, e?.t || e?.type);
        for (const i of Array.isArray(a?.[1]) ? a[1] : []) {
          const rep = ref(args(E.get(ref(args(E.get(ref(i)), "MAPPED_ITEM")?.[1])), "REPRESENTATION_MAP")?.[1]);
          if (rep != null) { mapped.add(rep); drawn.push(rep); }
        }
      });
      const inside = spread([...mapped]), out = reps.filter(r => !inside.has(r));
      return out.length ? out : reps;
    }

    // ------------------------------------------------------------ vectors and placements
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = a => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-15 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1]; };
        for (const rep of placed.get(r) || []) drawn.push(rep);
    // 4x4 as 12 numbers, row-major [R | t].
    const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
    // Powers of ten of the ISO 10303-41 SI prefixes; "" is the bare unit.
    const SI_PREFIX = {EXA: 18, PETA: 15, TERA: 12, GIGA: 9, MEGA: 6, KILO: 3, HECTO: 2, DECA: 1, "": 0,
      DECI: -1, CENTI: -2, MILLI: -3, MICRO: -6, NANO: -9, PICO: -12, FEMTO: -15, ATTO: -18};
    const mul = (A, B) => { const o = new Array(12); for (let r = 0; r < 3; r++) { for (let c = 0; c < 3; c++) o[r * 4 + c] = A[r * 4] * B[c] + A[r * 4 + 1] * B[4 + c] + A[r * 4 + 2] * B[8 + c]; o[r * 4 + 3] = A[r * 4] * B[3] + A[r * 4 + 1] * B[7] + A[r * 4 + 2] * B[11] + A[r * 4 + 3]; } return o; };
    const inv = M => { const R = [M[0], M[4], M[8], M[1], M[5], M[9], M[2], M[6], M[10]], t = [M[3], M[7], M[11]]; return [R[0], R[1], R[2], -(R[0] * t[0] + R[1] * t[1] + R[2] * t[2]), R[3], R[4], R[5], -(R[3] * t[0] + R[4] * t[1] + R[5] * t[2]), R[6], R[7], R[8], -(R[6] * t[0] + R[7] * t[1] + R[8] * t[2])]; };
    const xp = (M, p) => [M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[3], M[4] * p[0] + M[5] * p[1] + M[6] * p[2] + M[7], M[8] * p[0] + M[9] * p[1] + M[10] * p[2] + M[11]];
    const xd = (M, p) => [M[0] * p[0] + M[1] * p[1] + M[2] * p[2], M[4] * p[0] + M[5] * p[1] + M[6] * p[2], M[8] * p[0] + M[9] * p[1] + M[10] * p[2]];

    function tessellate(text, opts = {}) {
      const L = {...LIMITS, ...(opts.limits || {})}, t0 = Date.now(), notes = [], tol = opts.tolerance > 0 ? opts.tolerance : 0.02;
      const E = readImport(text, L);
      const stats = {entities: E.size, solids: 0, faces: 0, planar: 0, cylindrical: 0, spherical: 0, faceted: 0, approximated: 0, skipped: 0, triangles: 0, ms: 0};
      const get = r => r && r.r != null ? E.get(r.r) : null;
      // A small file can place a shape in a shape many times over, level upon level: count the work, in boundary
      // points read. Placing a shape costs about as much as 20 of them. The largest real model needs under 400000.
      let visits = 0;
      const PLACING = 20, visit = n => { if ((visits += n) > L.visits) throw new Limit("The STEP model repeats its parts too often to be read."); return true; };
      const args = (e, type) => !e ? null : e.t === type ? e.a : e.t === "" ? e.parts[type] || null : null;
      const isA = (e, type) => !!e && (e.t === type || e.t === "" && !!e.parts[type]);
      // A single STEP assembly can mix mm and inch representations. Points,
      // radii and placement origins use their representation's selected context.
      // Millimetres per unit: every ISO 10303-41 SI prefix of the metre, and a conversion-based
      // unit (inch, foot, mil) as its stated factor times the unit that factor is measured in.
      function lengthScale(e, depth = 0) {
        if (!isA(e, "LENGTH_UNIT")) return null;
        const si = args(e, "SI_UNIT"), cb = args(e, "CONVERSION_BASED_UNIT");
        if (cb) {
          const factor = get(cb[1]), measure = args(factor, "LENGTH_MEASURE_WITH_UNIT") || args(factor, "MEASURE_WITH_UNIT");
          const value = typeof measure?.[0] === "number" ? measure[0] : measure?.[0]?.a?.[0], base = depth < 4 ? lengthScale(get(measure?.[1]), depth + 1) : null;
          if (value > 0 && base > 0 && Number.isFinite(value * base)) return value * base;
          if (/inch/i.test(cb[0]?.s || "")) return 25.4;
        }
        if (si) { const prefix = si[0]?.e || ""; return Object.hasOwn(SI_PREFIX, prefix) ? 10 ** (SI_PREFIX[prefix] + 3) : 1; }
        return null;
      }
      let defaultScale = 1, scale;
      for (const e of E.values()) { const n = lengthScale(e); if (n != null) { defaultScale = n; break; } }
      scale = defaultScale;
      const scales = new Map();
      function repScale(rep) {
        const ctx = rep?.a?.[2]?.r;
        if (ctx == null) return defaultScale;
        if (!scales.has(ctx)) {
          const units = args(E.get(ctx), "GLOBAL_UNIT_ASSIGNED_CONTEXT")?.[0] || [];
          scales.set(ctx, units.map(r => lengthScale(get(r))).find(n => n != null) ?? defaultScale);
        }
        return scales.get(ctx);
      }
      const pointsByScale = new Map();
      function pointIn(r, factor) {
        if (!pointsByScale.has(factor)) pointsByScale.set(factor, new Map());
        const pts = pointsByScale.get(factor);
        if (pts.has(r?.r)) return pts.get(r.r);
        const a = args(get(r), "CARTESIAN_POINT");
        if (!Array.isArray(a?.[1])) return null;
        const p = [0, 1, 2].map(i => (+a[1][i] || 0) * factor);
        pts.set(r.r, p);
        return p;
      }
      const point = r => pointIn(r, scale);
      const direction = (r, def) => { const a = args(get(r), "DIRECTION"); return a && Array.isArray(a[1]) ? norm([+a[1][0] || 0, +a[1][1] || 0, +a[1][2] || 0]) : def; };
      // AXIS2_PLACEMENT_3D -> frame {o, x, y, z} and matrix.
      function frame(r, factor = scale) {
        const a = args(get(r), "AXIS2_PLACEMENT_3D");
        if (!a) return {o: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1]};
        const o = pointIn(a[1], factor) || [0, 0, 0], z = direction(a[2], [0, 0, 1]);
        let x = direction(a[3], Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
        x = norm(sub(x, [z[0] * dot(x, z), z[1] * dot(x, z), z[2] * dot(x, z)]));
        return {o, x, y: cross(z, x), z};
      }
      const matOf = f => [f.x[0], f.y[0], f.z[0], f.o[0], f.x[1], f.y[1], f.z[1], f.o[1], f.x[2], f.y[2], f.z[2], f.o[2]];

      // Colours: STYLED_ITEM -> ... -> the colour, walked with a depth cap. Each entity is walked once; one met again
      // while it is being walked has no colour. The style of the lines and points of a shape is not its colour.
      const colourOf = new Map(), rgbOf = new Map();
      const PRE_DEFINED = {black: [0, 0, 0], red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], yellow: [1, 1, 0], magenta: [1, 0, 1], cyan: [0, 1, 1], white: [1, 1, 1]};
      function findRGB(v, depth) {
        if (depth > 24 || v == null) return null;
        if (Array.isArray(v)) { for (const x of v) { const c = findRGB(x, depth + 1); if (c) return c; } return null; }
        const e = get(v);
        if (!e) return null;
        if (!rgbOf.has(v.r)) {
          rgbOf.set(v.r, null);
          const rgb = args(e, "COLOUR_RGB"), named = args(e, "DRAUGHTING_PRE_DEFINED_COLOUR") || args(e, "PRE_DEFINED_COLOUR");
          rgbOf.set(v.r, rgb ? [+rgb[1] || 0, +rgb[2] || 0, +rgb[3] || 0].map(x => Math.max(0, Math.min(1, x)))
            : named ? PRE_DEFINED[String(named[0]?.s).toLowerCase()] || null
            : e.t === "CURVE_STYLE" || e.t === "POINT_STYLE" ? null : findRGB(e.t ? e.a : Object.values(e.parts), depth + 1));
        }
        return rgbOf.get(v.r);
      }
      const styled = [], overriding = [];
      for (const e of E.values()) { const own = args(e, "STYLED_ITEM"), a = own || args(e, "OVER_RIDING_STYLED_ITEM"); if (a?.[2]?.r) (own ? styled : overriding).push(a); }
      for (const a of overriding.concat(styled)) {
        const c = findRGB(a[1], 0);
        if (c && !colourOf.has(a[2].r)) colourOf.set(a[2].r, c);
      }

      // Representation tree from the root (the shape of the top product), with transforms.
      // Placements other than axis placements (a Cartesian transformation operator can scale or mirror) and
      // representation items that are not B-rep solids or shells are counted for the notes, never dropped silently.
      const repTf = new Map(), children = new Map(), productReps = new Map(), parentFor = new Map(), unread = new Map(), straight = new Map();
      let untransformed = 0;
      for (const e of E.values()) {
        const shape = args(e, "SHAPE_DEFINITION_REPRESENTATION");
        const def = shape && args(get(shape[0]), "PRODUCT_DEFINITION_SHAPE")?.[2]?.r;
        if (def != null && shape[1]?.r != null) productReps.set(def, shape[1].r);
      }
      // STEP permits either representation endpoint to be the parent. The product
      // occurrence, referenced by the context-dependent shape, fixes its direction.
      for (const e of E.values()) {
        const link = args(e, "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION");
        if (!link) continue;
        const occurrence = args(get(args(get(link[1]), "PRODUCT_DEFINITION_SHAPE")?.[2]), "NEXT_ASSEMBLY_USAGE_OCCURRENCE");
        if (occurrence) parentFor.set(link[0].r, productReps.get(occurrence[3]?.r));
      }
      const addChild = (parent, child, M) => { if (!children.has(parent)) children.set(parent, []); children.get(parent).push({child, M}); };
      for (const [id, e] of E) {
        if (e.t === "SHAPE_REPRESENTATION_RELATIONSHIP" || e.t === "REPRESENTATION_RELATIONSHIP") {
          // The product shape is often just a coordinate frame. Its related
          // B-rep supplies the geometry in that same frame (no transform).
          const a = e.a[2]?.r, b = e.a[3]?.r;
          if (E.get(b)?.t === "SHAPE_REPRESENTATION" && E.get(a)?.t !== "SHAPE_REPRESENTATION") addChild(b, a, I4);
          else if (a != null && b != null) addChild(a, b, I4);
          continue;
        }
        const rr = args(e, "REPRESENTATION_RELATIONSHIP");
        if (!rr) continue;
        const rel = args(e, "REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION");
        let M = I4;
        if (rel) {
          const idt = args(get(rel[0]), "ITEM_DEFINED_TRANSFORMATION");
          if (idt) M = mul(matOf(frame(idt[3], repScale(get(rr[3])))), inv(matOf(frame(idt[2], repScale(get(rr[2]))))));
          if (!idt || !isA(get(idt[2]), "AXIS2_PLACEMENT_3D") || !isA(get(idt[3]), "AXIS2_PLACEMENT_3D")) untransformed++;
        }
        if (rr[2]?.r != null && rr[3]?.r != null) {
          if (parentFor.get(id) === rr[2].r) addChild(rr[2].r, rr[3].r, inv(M));
          else addChild(rr[3].r, rr[2].r, M);
        }
      }
      const isRep = e => !!e && /REPRESENTATION$/.test(e.t || Object.keys(e.parts || {}).find(k => /REPRESENTATION$/.test(k)) || "") && !/RELATIONSHIP/.test(e.t || "");
      const childSet = new Set();
      for (const l of children.values()) for (const c of l) childSet.add(c.child);
      // Roots: the shapes the file shows; else every rep without a parent.
      const idOf = r => r?.r;
      let roots = topShapes(E, args, idOf).map(t => t.rep);
      if (!roots.length) roots = ownShapes(E, args, idOf, [...E.keys()].filter(id => isRep(E.get(id)) && !childSet.has(id)));
      const queue = roots.map(r => ({id: r, M: I4, d: 0, colour: colourOf.get(r)})), seen = new Set();
      for (let q = 0; q < queue.length; q++) {
        const {id, M, d, colour} = queue[q];
        if (d > L.refDepth) { notes.push("The model's assembly tree is deeper than " + L.refDepth + " levels; deeper parts were skipped."); continue; }
        const key = id + "|" + M.map(v => v.toFixed(6)).join(",");
        if (seen.has(key)) continue; seen.add(key);
        if (seen.size > 20000) throw new Limit("The STEP model places more than 20000 representations.");
        if (!repTf.has(id)) repTf.set(id, []);
        repTf.get(id).push([M, colour]);
        for (const c of children.get(id) || []) if (visit(PLACING)) queue.push({id: c.child, M: mul(M, c.M), d: d + 1, colour: colourOf.get(c.child) || colour});
      }

      // ---------------------------------------------------------- curves
      // Points of an edge from its start vertex to its end vertex.
      function curvePoints(cr, a, b, same, depth = 0) {
        const c = get(cr), chord = () => { const type = !c ? "missing curve" : c.t || Object.keys(c.parts).join(" "); straight.set(type, (straight.get(type) || 0) + 1); return [a, b]; };
        if (!c || depth > 4) return chord();
        let x;
        if ((x = args(c, "LINE"))) return [a, b];
        if ((x = args(c, "SURFACE_CURVE") || args(c, "SEAM_CURVE") || args(c, "INTERSECTION_CURVE"))) return curvePoints(x[1], a, b, same, depth + 1);
        if ((x = args(c, "TRIMMED_CURVE"))) return curvePoints(x[1], a, b, x[4]?.e === "F" ? !same : same, depth + 1);
        if ((x = args(c, "CIRCLE")) || (x = args(c, "ELLIPSE"))) {
          const f = frame(x[1]), r1 = (+x[2] || 0) * scale, r2 = args(c, "ELLIPSE") ? (+x[3] || 0) * scale : r1;
          if (!(r1 > 0) || !(r2 > 0)) return chord();
          const ang = p => { const d = sub(p, f.o); return Math.atan2(dot(d, f.y) / r2, dot(d, f.x) / r1); };
          let t0 = ang(a), t1 = ang(b), d = t1 - t0;
          const closed = Math.hypot(...sub(a, b)) < 1e-9;
          if (same) { while (d <= 1e-12) d += TAU; if (closed) d = TAU; } else { while (d >= -1e-12) d -= TAU; if (closed) d = -TAU; }
          const r = Math.max(r1, r2), step = r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI / 4;
          const k = Math.min(L.curvePoints, Math.max(2, Math.ceil(Math.abs(d) / Math.min(step, Math.PI / 8))));
          const out = [a];
          for (let i = 1; i < k; i++) { const t = t0 + d * i / k; out.push(add(add(f.o, f.x, r1 * Math.cos(t)), f.y, r2 * Math.sin(t))); }
          out.push(b); return out;
        }
        if ((x = args(c, "POLYLINE"))) return slice((x[1] || []).map(point).filter(Boolean), a, b, same);
        const bs = args(c, "B_SPLINE_CURVE_WITH_KNOTS"), bc = args(c, "B_SPLINE_CURVE");
        if (bs) {
          // Simple entity: (name, degree, points, form, closed, self, mults, knots, spec); complex: B_SPLINE_CURVE + WITH_KNOTS (+ RATIONAL).
          const deg = bc ? +bc[0] : +bs[1], ctrl = (bc ? bc[1] : bs[2]) || [], mults = bc ? bs[0] : bs[6], knots0 = bc ? bs[1] : bs[7];
          const w = args(c, "RATIONAL_B_SPLINE_CURVE")?.[0];
          const P = ctrl.map(point);
          if (P.some(p => !p) || !(deg >= 1) || deg > 25 || !Array.isArray(mults) || !Array.isArray(knots0)) return chord();
          const U = knotVector(knots0, mults);
          if (U.length !== P.length + deg + 1 || P.length > 4096) return chord();
          const W = Array.isArray(w) && w.length === P.length ? w.map(Number) : null;
          const u0 = U[deg], u1 = U[U.length - deg - 1], N = Math.min(L.curvePoints, Math.max(8, (P.length - deg) * Math.max(6, 2 * deg))), out = [];
          for (let s = 0; s <= N; s++) out.push(deBoor(deg, U, P, W, u0 + (u1 - u0) * s / N).slice(0, 3));
          return slice(out, a, b, same);
        }
        return chord();
      }
      function deBoor(p, U, P, W, u) {
        let k = p; while (k < U.length - p - 2 && u >= U[k + 1]) k++;
        const d = [];
        for (let j = 0; j <= p; j++) { const q = P[k - p + j], w = W ? W[k - p + j] : 1; d.push([q[0] * w, q[1] * w, q[2] * w, w]); }
        for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
          const i = k - p + j, den = U[i + p - r + 1] - U[i], al = den > 1e-15 ? (u - U[i]) / den : 0;
          for (let c = 0; c < 4; c++) d[j][c] = (1 - al) * d[j - 1][c] + al * d[j][c];
        }
        const h = d[p][3] || 1;
        return [d[p][0] / h, d[p][1] / h, d[p][2] / h, h];
      }
      function knotVector(knots, mults) {
        const U = [];
        for (let i = 0; i < knots.length; i++) for (let m = 0; m < Math.min(64, +mults[i] || 0); m++) U.push(+knots[i]);
        return U;
      }
      // The run of sampled points between the vertices nearest a and b.
      function slice(S, a, b, same) {
        if (S.length < 2) return [a, b];
        const near = p => { let bi = 0, bd = Infinity; S.forEach((q, i) => { const d = Math.hypot(...sub(p, q)); if (d < bd) { bd = d; bi = i; } }); return bi; };
        const list = same ? S : S.slice().reverse();
        let ia = near(a), ib = near(b);
        if (!same) { ia = S.length - 1 - ia; ib = S.length - 1 - ib; }
        if (Math.hypot(...sub(a, b)) < 1e-9) return [a, ...list.slice(1, -1), b];
        if (ib < ia) return [a, b];
        return [a, ...list.slice(ia + 1, ib), b];
      }

      // ---------------------------------------------------------- loops
      // A face bound -> 3D points (closed ring, last point not repeated).
      function loopPoints(br) {
        const fb = get(br), ba = args(fb, "FACE_OUTER_BOUND") || args(fb, "FACE_BOUND");
        if (!ba) return null;
        const lp = get(ba[1]), flip = ba[2]?.e === "F", out = [];
        let curved = false, la;
        if ((la = args(lp, "POLY_LOOP"))) { visit(la[1]?.length || 0); for (const r of la[1] || []) { const p = point(r); if (p) out.push(p); } }
        else if ((la = args(lp, "EDGE_LOOP"))) {
          for (const oe of la[1] || []) {
            const o = args(get(oe), "ORIENTED_EDGE");
            if (!o) continue;
            const ec = args(get(o[3]), "EDGE_CURVE");
            if (!ec) continue;
            const v1 = point(args(get(ec[1]), "VERTEX_POINT")?.[1]), v2 = point(args(get(ec[2]), "VERTEX_POINT")?.[1]);
            if (!v1 || !v2) continue;
            let seg = curvePoints(ec[3], v1, v2, ec[4]?.e !== "F");
            if (opts.faceResult && !isA(get(ec[3]), "LINE")) curved = true;
            if (o[4]?.e === "F") seg = seg.slice().reverse();
            for (let k = 0; k < seg.length - 1; k++) out.push(seg[k]);
            visit(seg.length);
            if (out.length > L.loopPoints) throw new Limit("A face of the STEP model has more than " + L.loopPoints + " boundary points.");
          }
        } else return null;
        const clean = out.filter((p, k) => Math.hypot(...sub(p, out[(k + 1) % out.length])) > 1e-9);
        if (flip) clean.reverse();
        return {pts: clean, outer: isA(fb, "FACE_OUTER_BOUND"), curved};
      }

      // ---------------------------------------------------------- 2D triangulation
      const area2 = R => { let s = 0; for (let i = 0, j = R.length - 1; i < R.length; j = i++) s += R[j][0] * R[i][1] - R[i][0] * R[j][1]; return s / 2; };
      function triangulateFace(rings) {
        const ids = [], coords = rings.map((ring, i) => {
          if ((area2(ring) > 0) !== (i === 0)) ring.reverse();
          return ring.flatMap(([x, y, id]) => { ids.push(id); return [x, y]; });
        });
        try { return triangulate(coords, true).map(i => ids[i]); }
        catch (e) { if (e instanceof TriangulationError) return new Uint32Array(); throw e; }
      }
      // Lawson flips toward Delaunay on 2D coordinates UV (indexed by vertex id); boundary edges stay.
      function flip(T, UV) {
        const key = (a, b) => a < b ? a * 4194304 + b : b * 4194304 + a, edges = new Map(), stack = [];
        for (let t = 0; t < T.length / 3; t++) for (let k = 0; k < 3; k++) { const kk = key(T[t * 3 + k], T[t * 3 + (k + 1) % 3]); const l = edges.get(kk); if (l) l.push(t); else edges.set(kk, [t]); }
        for (const [kk, l] of edges) if (l.length === 2) stack.push(kk);
        const ccw = (a, b, c) => (UV[b][0] - UV[a][0]) * (UV[c][1] - UV[a][1]) - (UV[b][1] - UV[a][1]) * (UV[c][0] - UV[a][0]);
        const inCircle = (a, b, c, d) => {
          const m = [a, b, c].map(v => { const x = UV[v][0] - UV[d][0], y = UV[v][1] - UV[d][1]; return [x, y, x * x + y * y]; });
          return m[0][0] * (m[1][1] * m[2][2] - m[2][1] * m[1][2]) - m[0][1] * (m[1][0] * m[2][2] - m[2][0] * m[1][2]) + m[0][2] * (m[1][0] * m[2][1] - m[2][0] * m[1][1]) > 1e-12;
        };
        const swap = (kk, from, to) => { const l = edges.get(kk); if (l) { const i = l.indexOf(from); if (i >= 0) l[i] = to; } };
        let budget = T.length * 4;
        while (stack.length && budget-- > 0) {
          const kk = stack.pop(), l = edges.get(kk);
          if (!l || l.length !== 2) continue;
          const [t1, t2] = l, A = [T[t1 * 3], T[t1 * 3 + 1], T[t1 * 3 + 2]], B = [T[t2 * 3], T[t2 * 3 + 1], T[t2 * 3 + 2]];
          const p = A.find(v => !B.includes(v)), q = B.find(v => !A.includes(v));
          if (p == null || q == null) continue;
          const ia = A.indexOf(p), a = A[(ia + 1) % 3], b = A[(ia + 2) % 3];
          if (!inCircle(p, a, b, q) || !(ccw(p, a, q) > 1e-14 && ccw(q, b, p) > 1e-14)) continue;
          T[t1 * 3] = p; T[t1 * 3 + 1] = a; T[t1 * 3 + 2] = q; T[t2 * 3] = q; T[t2 * 3 + 1] = b; T[t2 * 3 + 2] = p;
          edges.delete(kk); edges.set(key(p, q), [t1, t2]);
          swap(key(a, q), t2, t1); swap(key(b, p), t1, t2);
          stack.push(key(p, a), key(a, q), key(q, b), key(b, p));
        }
        return T;
      }

      // ---------------------------------------------------------- faces
      const groups = new Map();
      const groupFor = c => { const k = c.map(v => v.toFixed(3)).join(","); let g = groups.get(k); if (!g) groups.set(k, g = {color: c, P: [], N: [], I: []}); return g; };
      const DEFAULT = [0.62, 0.62, 0.64];
      // Emit triangles: P3 world points, N3 normals (per vertex), T index triples into them.
      function emit(g, P3, N3, T) {
        const b = g.P.length / 3;
        for (let k = 0; k < P3.length; k++) { g.P.push(P3[k][0], P3[k][1], P3[k][2]); g.N.push(N3[k][0], N3[k][1], N3[k][2]); }
        for (const t of T) g.I.push(b + t);
        stats.triangles += T.length / 3;
        if (stats.triangles > L.triangles) throw new Limit("The STEP model needs more than " + L.triangles + " triangles.");
      }
      function newell(R) { let n = [0, 0, 0]; for (let i = 0; i < R.length; i++) { const a = R[i], b = R[(i + 1) % R.length]; n = add(n, [(a[1] - b[1]) * (a[2] + b[2]), (a[2] - b[2]) * (a[0] + b[0]), (a[0] - b[0]) * (a[1] + b[1])]); } return n; }
      // reach: for a curved face, points of its surface the triangles have to go through, each {p, n}.
      function planar(loops, o, x, y, z, M, g, reach = null) {
        const flat = [], rings = [];
        for (const l of loops) { const ring = []; for (const p of l) { const d = sub(p, o); ring.push([dot(d, x), dot(d, y), flat.length]); flat.push(p); } if (ring.length >= 3) rings.push(ring); }
        if (!rings.length) return false;
        rings.sort((a, b) => Math.abs(area2(b)) - Math.abs(area2(a)));
        const T = [...triangulateFace(rings)], wn = norm(xd(M, z)), N = flat.map(() => wn);
        // A curved face can have a boundary with no area on any plane (a bent tube, a coil): a strip across each loop.
        if (!T.length && reach) { let i = 0; for (const l of loops) { for (const k of strip(l)) T.push(i + k); i += l.length; } }
        for (const {p, n} of reach || []) {
          const id = flat.length, d = sub(p, o), q = [dot(d, x), dot(d, y)];
          flat.push(p); N.push(norm(xd(M, n)));
          // The nearest triangle, one under the point before any other, becomes three.
          let at = 0, best = Infinity;
          for (let t = 0; t < T.length; t += 3) {
            const [a, b, c] = [0, 1, 2].map(k => flat[T[t + k]]), [A, B, C] = [a, b, c].map(v => { const w = sub(v, o); return [dot(w, x) - q[0], dot(w, y) - q[1]]; });
            const under = [[A, B], [B, C], [C, A]].every(([u, v]) => u[0] * v[1] - u[1] * v[0] >= 0);
            const far = Math.hypot(...sub(p, [0, 1, 2].map(k => (a[k] + b[k] + c[k]) / 3))) + (under ? 0 : 1e9);
            if (far < best) { best = far; at = t; }
          }
          const [a, b, c] = T.splice(at, 3); T.push(a, b, id, b, c, id, c, a, id);
        }
        if (!T.length) return false;
        emit(g, flat.map(p => xp(M, p)), N, T);
        return true;
      }
      // Triangles over a loop in space, from one of its edges on along the shorter diagonal each time. Of a few edges to
      // start from, the one that takes the least area: the short end of a long face.
      function strip(l) {
        const n = l.length, far = (a, b) => { const p = l[a % n], q = l[b % n], x = p[0] - q[0], y = p[1] - q[1], z = p[2] - q[2]; return x * x + y * y + z * z; };
        const size = (a, b, c) => { const p = l[a % n], q = l[b % n], r = l[c % n], x = q[0] - p[0], y = q[1] - p[1], z = q[2] - p[2], u = r[0] - p[0], v = r[1] - p[1], w = r[2] - p[2];
          return Math.sqrt((y * w - z * v) ** 2 + (z * u - x * w) ** 2 + (x * v - y * u) ** 2); };
        const walk = (s, T) => {
          let area = 0;
          for (let a = s, b = s + n - 1; b - a > 1;) {
            const first = far(a + 1, b) <= far(a, b - 1), next = first ? a + 1 : b - 1;
            area += size(a, next, b); T?.push(a % n, next % n, b % n);
            if (first) a++; else b--;
          }
          return area;
        };
        let best = 0, least = Infinity;
        for (let s = 0; s < n; s += Math.ceil(n / 16)) { const area = walk(s); if (area < least) { least = area; best = s; } }
        const T = [];
        walk(best, T);
        return T;
      }
      // What the bounds of a trimmed face need of its curved surface, by kind: the normal at a point on it; the points where it can reach
      // furthest in a direction, furthest first; whether the bounds go round one of them, where it can tell; and a grid over all of it, for a face drawn whole. Null for a surface whose
      // faces reach no further than their boundary, or that is not read.
      function surface(surf, loops) {
        let s;
        const around = (F, p) => { const d = sub(p, F.o); return add(d, F.z, -dot(d, F.z)); };
        if ((s = args(surf, "SPHERICAL_SURFACE")) && s[2] > 0) {
          const F = frame(s[1]), r = s[2] * scale;
          return {normal: p => norm(sub(p, F.o)), tops: d => [{p: add(F.o, d, r), n: d}]};
        }
        if ((s = args(surf, "TOROIDAL_SURFACE")) && s[3] > 0 && s[2] > s[3]) {
          const F = frame(s[1]), R = s[2] * scale, r = s[3] * scale;
          // In the direction of its axis a torus is highest on a whole circle: a boundary that crosses it is as high, so one point stands for all.
          const spoke = d => { const e = add(d, F.z, -dot(d, F.z)); return Math.hypot(...e) > 1e-6 ? norm(e) : F.x; };
          return {normal: p => norm(sub(p, add(F.o, norm(around(F, p)), R))), tops: d => [{p: add(add(F.o, spoke(d), R), d, r), n: d}],
            grid: () => {
              const steps = q => Math.max(8, Math.min(64, Math.ceil(TAU / (2 * Math.acos(Math.max(-1, 1 - tol / q)))))), nu = steps(R + r), nv = steps(r), out = [];
              for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) {
                const u = TAU * (i % nu) / nu, v = TAU * (j % nv) / nv, e = add(add([0, 0, 0], F.x, Math.cos(u)), F.y, Math.sin(u)), n = add(add([0, 0, 0], e, Math.cos(v)), F.z, Math.sin(v));
                out.push({p: add(add(F.o, e, R), n, r), n});
              }
              return {out, nu, nv};
            }};
        }
        if ((s = args(surf, "CONICAL_SURFACE"))) {
          // The slope from the boundary, which needs no unit of angle.
          const F = frame(s[1]), r = (+s[2] || 0) * scale, height = p => dot(sub(p, F.o), F.z);
          const far = loops.flat().reduce((a, p) => Math.abs(height(p)) > Math.abs(height(a)) ? p : a, loops[0][0]), slope = (Math.hypot(...around(F, far)) - r) / height(far);
          if (!Number.isFinite(slope) || Math.abs(slope) < 1e-6) return null;
          const apex = {p: add(F.o, F.z, -r / slope), n: F.z.map(v => -v * Math.sign(slope))};
          return {normal: p => norm(add(norm(around(F, p)), F.z, -slope)), tops: () => [apex]};
        }
        const k = args(surf, "B_SPLINE_SURFACE_WITH_KNOTS"), b = args(surf, "B_SPLINE_SURFACE");
        if (!k) return null;
        const [du, dv, net] = b || k.slice(1), [mu, mv, ku, kv] = b ? k : k.slice(8), w = args(surf, "RATIONAL_B_SPLINE_SURFACE")?.[0];
        if (![net, mu, mv, ku, kv].every(Array.isArray) || !net.every(Array.isArray) || ![du, dv].every(d => d >= 1 && d <= 25)) return null;
        const C = net.map(row => row.map(point)), U = knotVector(ku, mu), V = knotVector(kv, mv), cols = C[0].length;
        if (U.length !== C.length + du + 1 || V.length !== cols + dv + 1 || C.some(row => row.length !== cols || row.some(p => !p))) return null;
        let made = null;
        const grid = () => {
          if (made) return made;
          const steps = (X, d) => Math.max(6, Math.min(32, 2 * d * (new Set(X).size - 1))), nu = steps(U, du), nv = steps(V, dv), out = [];
          visit((nu + 1) * (cols + nv + 1));
          const along = (X, d, t) => X[d] + (X[X.length - d - 1] - X[d]) * t;
          for (let i = 0; i <= nu; i++) {
            const row = C[0].map((_, j) => deBoor(du, U, C.map(c => c[j]), w ? w.map(c => c[j]) : null, along(U, du, i / nu))), W = row.map(q => q[3]);
            for (let j = 0; j <= nv; j++) out.push({p: deBoor(dv, V, row, W, along(V, dv, j / nv)).slice(0, 3)});
          }
          const at = (i, j) => out[Math.max(0, Math.min(nu, i)) * (nv + 1) + Math.max(0, Math.min(nv, j))].p;
          for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) out[i * (nv + 1) + j].n = norm(cross(sub(at(i + 1, j), at(i - 1, j)), sub(at(i, j + 1), at(i, j - 1))));
          // The length across the middle, and whether the surface closes on itself there.
          const span = (n, f) => { let l = 0; for (let i = 0; i < n; i++) l += Math.hypot(...sub(f(i + 1), f(i))); return {l, closed: Math.hypot(...sub(f(n), f(0))) < tol}; };
          const spans = [span(nu, i => at(i, nv >> 1)), span(nv, j => at(nu >> 1, j))];
          out.forEach((q, i) => { q.at = [spans[0].l * Math.floor(i / (nv + 1)) / nu, spans[1].l * (i % (nv + 1)) / nv]; });
          return made = {out, nu, nv, spans, flat: Float64Array.from(out.flatMap(q => q.p))};
        };
        const hull = C.flat();
        // A point's place on the surface: between the nearest sample and its neighbours on the side of the point.
        const place = p => {
          const {out, nu, nv, spans, flat} = grid(), [px, py, pz] = p;
          let best = Infinity, at = 0;
          for (let i = 0; i < flat.length; i += 3) { const x = flat[i] - px, y = flat[i + 1] - py, z = flat[i + 2] - pz, d = x * x + y * y + z * z; if (d < best) { best = d; at = i / 3; } }
          const i = Math.floor(at / (nv + 1)), j = at % (nv + 1), d = sub(p, out[at].p);
          const side = (n, i, step) => [1, -1].filter(k => i + k >= 0 && i + k <= n).map(k => ({k, e: sub(out[at + k * step].p, out[at].p)})).reduce((a, b) => dot(b.e, d) > dot(a.e, d) ? b : a);
          const u = side(nu, i, nv + 1), v = side(nv, j, 1), A = dot(u.e, u.e), B = dot(u.e, v.e), D = dot(v.e, v.e), E = dot(d, u.e), F = dot(d, v.e), det = A * D - B * B, part = x => det > 1e-18 ? Math.max(0, Math.min(1, x / det)) : 0;
          return [spans[0].l * (i + u.k * part(E * D - F * B)) / nu, spans[1].l * (j + v.k * part(F * A - E * B)) / nv];
        };
        let rings = null;
        // Whether the boundary goes round a sample: crossings of a line on the surface, along the direction it does not close in.
        const contains = ({at: q}) => {
          const {spans} = grid(), x = spans[1].closed ? 1 : 0, y = 1 - x, turn = spans[x].closed ? spans[x].l : 0, near = (v, to) => turn ? v + turn * Math.round((to - v) / turn) : v;
          if (spans[y].closed) return false;
          rings ||= loops.map(l => l.map(place));
          let odd = false;
          for (const r of rings) for (let i = 0; i < r.length; i++) {
            const a = r[i], b = r[(i + 1) % r.length], x0 = near(a[x] - q[x], 0), x1 = near(b[x] - q[x], x0);
            if (x0 > 0 !== x1 > 0 && a[y] + (b[y] - a[y]) * x0 / (x0 - x1) > q[y]) odd = !odd;
          }
          return odd;
        };
        return {grid, contains, tops: (d, above) => hull.some(p => dot(p, d) > above) ? grid().out.filter(q => dot(q.p, d) > above).sort((a, b) => dot(b.p, d) - dot(a.p, d)) : []};
      }
      // Where a trimmed face goes past its boundary along the axes of the part: the points of its surface that are furthest out, {p, n}.
      function reaching(S, loops, same, M) {
        const out = [];
        let edges = null;
        for (let k = 0; k < 6; k++) {
          const d = [0, 1, 2].map(i => M[4 * (k >> 1) + i] * (k & 1 ? -1 : 1));
          let above = -Infinity;
          for (const l of loops) for (const p of l) above = Math.max(above, dot(p, d));
          const list = S.tops(d, above += tol).filter(q => dot(q.p, d) > above), every = Math.ceil(list.length / 64);
          if (list.length && !S.contains) edges ||= inward();
          const top = list.find((q, i) => i % every === 0 && (S.contains ? S.contains(q) : inside(q.p, edges)));
          if (top && !out.some(q => Math.hypot(...sub(q.p, top.p)) < tol)) out.push(top);
        }
        return out;
        // The boundary's edges, each with the direction into the face: to its left, seen against the normal. A seam, run
        // both ways, bounds nothing; it lies in the face, which tells when a file runs its bounds the wrong way round.
        function inward() {
          const key = p => p.map(v => v.toFixed(6)).join(), runs = new Map(), seam = [], middle = (a, b) => [0, 1, 2].map(i => (a[i] + b[i]) / 2);
          for (const l of loops) l.forEach((a, i) => {
            const b = l[(i + 1) % l.length];
            if (runs.delete(key(b) + ">" + key(a))) seam.push(middle(a, b)); else runs.set(key(a) + ">" + key(b), [a, b]);
          });
          const list = [...runs.values()].map(([a, b]) => { const along = norm(sub(b, a)); return {a, b, along, to: norm(cross(S.normal(middle(a, b)), along)).map(v => same ? v : -v)}; });
          if (list.length && seam.filter(p => inside(p, list)).length * 2 < seam.length) for (const e of list) e.to = e.to.map(v => -v);
          return list;
        }
        // On the inner side of the nearest edge. Nearest to a sharp corner: inside when the corner points into the face.
        function inside(p, edges) {
          let best = Infinity, near = [];
          for (const e of edges) {
            const ab = sub(e.b, e.a), t = Math.max(0, Math.min(1, dot(sub(p, e.a), ab) / dot(ab, ab))), c = add(e.a, ab, t), d = Math.hypot(...sub(p, c));
            if (d < best - 1e-9) { best = d; near = []; }
            if (d < best + 1e-9) near.push({e, c, t});
          }
          if (near.length === 2) {
            const [i, o] = near[0].t === 1 ? near : [near[1], near[0]];
            if (i.t === 1 && o.t === 0 && dot(i.e.along, o.e.along) < 0.9) return dot(i.e.to, o.e.along) < 0;
          }
          return !near.length || near.reduce((sum, {e, c}) => sum + dot(sub(p, c), e.to), 0) > 0;
        }
      }
      // Whether a bound cuts a face out of its surface. A vertex loop does not, nor a loop that runs every edge both
      // ways: the seam of a whole sphere.
      function cuts(br) {
        const fb = get(br), lp = get((args(fb, "FACE_OUTER_BOUND") || args(fb, "FACE_BOUND"))?.[1]), runs = new Map();
        if (isA(lp, "VERTEX_LOOP")) return false;
        for (const r of args(lp, "EDGE_LOOP")?.[1] || []) { const o = args(get(r), "ORIENTED_EDGE"), k = o?.[3]?.r; runs.set(k, (runs.get(k) || 0) + (o?.[4]?.e === "F" ? -1 : 1)); }
        return !runs.size || [...runs.values()].some(n => n !== 0);
      }
      function face(fr, M, solidColour) {
        const f = get(fr);
        let a = args(f, "ADVANCED_FACE") || args(f, "FACE_SURFACE");
        const plain = !a && args(f, "FACE");
        if (!a && !plain) return;
        if (++stats.faces > L.faces) throw new Limit("The STEP model has more than " + L.faces + " faces.");
        const bounds = (a || plain)[1] || [], loops = [];
        let curved = false;
        for (const b of bounds) { const l = loopPoints(b); if (l && l.pts.length >= 3) { loops.push(l.pts); curved ||= l.curved; } }
        const same = a ? a[3]?.e !== "F" : true, surf = a ? get(a[2]) : null;
        const colour = colourOf.get(fr.r) || solidColour || DEFAULT;
        let s;
        if ((s = args(surf, "SPHERICAL_SURFACE")) && s[2] > 0 && !bounds.some(cuts)) {
          // An untrimmed spherical face (e.g. a BGA solder ball).
          const f = frame(s[1]), r = s[2] * scale, g = groupFor(colour);
          const strips = Math.max(3, Math.min(64, Math.ceil(Math.PI / (2 * Math.acos(Math.max(-1, 1 - tol / r))))));
          const P = [], N = [], T = [], around = strips * 2;
          for (let j = 0; j <= strips; j++) {
            const lat = Math.PI * (j / strips - .5);
            for (let i = 0; i < around; i++) {
              const lon = TAU * i / around, d = add(add([0, 0, 0], f.x, Math.cos(lat) * Math.cos(lon)), f.y, Math.cos(lat) * Math.sin(lon));
              const radial = add(d, f.z, Math.sin(lat));
              P.push(xp(M, add(f.o, radial, r))); N.push(norm(xd(M, same ? radial : radial.map(v => -v))));
              if (j === strips) continue;
              const p = j * around + i, q = j * around + (i + 1) % around;
              if (j > 0) T.push(p, q, p + around);
              if (j < strips - 1) T.push(q, q + around, p + around);
            }
          }
          if (!same) for (let i = 0; i < T.length; i += 3) [T[i], T[i + 1]] = [T[i + 1], T[i]];
          emit(g, P, N, T); stats.spherical++; opts.faceResult?.(fr.r, "spherical"); return;
        }
        if (!loops.length) { stats.skipped++; opts.faceResult?.(fr.r, "skipped"); return; }
        const g = groupFor(colour), S = surface(surf, loops);
        if (S?.grid && !bounds.some(cuts)) {
          const {out, nu, nv} = S.grid(), T = [];
          for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) { const p = i * (nv + 1) + j, q = p + nv + 1; T.push(...(same ? [p, q, q + 1, p, q + 1, p + 1] : [p, q + 1, q, p, p + 1, q + 1])); }
          emit(g, out.map(q => xp(M, q.p)), out.map(q => norm(xd(M, same ? q.n : q.n.map(v => -v)))), T);
          stats.approximated++; opts.faceResult?.(fr.r, "approximated"); return;
        }
        const record = (drawn, kind, label = kind) => {
          stats[drawn ? kind : "skipped"]++;
          opts.faceResult?.(fr.r, drawn ? label : "skipped");
        };
        if ((s = args(surf, "PLANE"))) {
          const F = frame(s[1]), z = same ? F.z : [-F.z[0], -F.z[1], -F.z[2]], x = F.x, y = cross(z, x);
          record(planar(loops, F.o, x, y, z, M, g), "planar", curved ? "curved boundary" : "planar"); return;
        }
        if ((s = args(surf, "CYLINDRICAL_SURFACE"))) {
          const F = frame(s[1]), r = (+s[2] || 0) * scale;
          if (r > 0 && cylinder(loops, F, r, same, M, g)) { stats.cylindrical++; opts.faceResult?.(fr.r, "cylindrical"); return; }
        }
        // Facets and unsupported surfaces use the boundary polygon on its best-fit plane.
        const n = norm(newell(loops[0])), x = norm(Math.abs(n[0]) < 0.9 ? cross(n, [1, 0, 0]) : cross(n, [0, 1, 0]));
        record(planar(loops, loops[0][0], x, cross(n, x), n, M, g, S ? reaching(S, loops, same, M).map(q => same ? q : {p: q.p, n: q.n.map(v => -v)}) : null), plain ? "faceted" : "approximated");
      }
      function cylinder(loops, F, r, same, M, g) {
        // Unwrapped (u = r*theta, v = height) per loop; a loop that winds once is a full circle.
        const un = loops.map(l => {
          const out = []; let prev = null, acc = 0;
          for (const p of l) {
            const d = sub(p, F.o); let th = Math.atan2(dot(d, F.y), dot(d, F.x));
            if (prev != null) { let dd = th - prev; while (dd > Math.PI) dd -= TAU; while (dd < -Math.PI) dd += TAU; acc += dd; } else acc = th;
            prev = th; out.push([acc, dot(d, F.z)]);
          }
          let dd = out.length ? Math.atan2(Math.sin(out[0][0] - acc), Math.cos(out[0][0] - acc)) : 0;
          return {pts: out, wind: Math.round((acc + dd - out[0][0]) / TAU)};
        });
        const toP = (th, h) => add(add(add(F.o, F.x, r * Math.cos(th)), F.y, r * Math.sin(th)), F.z, h);
        const nrm = th => { const v = add([F.x[0] * Math.cos(th), F.x[1] * Math.cos(th), F.x[2] * Math.cos(th)], F.y, Math.sin(th)); return same ? v : [-v[0], -v[1], -v[2]]; };
        const P3 = [], N3 = [], UV = [];
        const vert = (th, h) => { P3.push(xp(M, toP(th, h))); N3.push(norm(xd(M, nrm(th)))); UV.push([th * r, h]); return P3.length - 1; };
        let T;
        const winders = un.filter(l => l.wind !== 0), heights = l => l.pts.reduce(([lo, hi], p) => [Math.min(lo, p[1]), Math.max(hi, p[1])], [Infinity, -Infinity]);
        const level = l => { const [lo, hi] = heights(l); return hi - lo < tol / 4; };
        if (winders.length === 2 && un.length === 2 && un.every(level)) {
          // A band between two full circles.
          const hs = winders.map(l => l.pts.reduce((s, p) => s + p[1], 0) / l.pts.length), lo = Math.min(...hs), hi = Math.max(...hs);
          const k = Math.max(12, Math.min(L.curvePoints, Math.ceil(TAU / (r > 0.02 ? 2 * Math.acos(Math.max(-1, 1 - 0.02 / r)) : 0.5)))), ids = [];
          for (let i = 0; i <= k; i++) ids.push([vert(TAU * i / k, lo), vert(TAU * i / k, hi)]);
          T = [];
          for (let i = 0; i < k; i++) T.push(ids[i][0], ids[i + 1][0], ids[i + 1][1], ids[i][0], ids[i + 1][1], ids[i][1]);
        } else if (winders.length === 2) {
          const cut = seam(winders, un.filter(l => !l.wind).map(l => l.pts));
          if (!cut) return false;
          T = triangulateFace(cut.map(l => l.map(([th, h]) => [th * r, h, vert(th, h)])));
          if (!T.length) return false;
          T = bend(flip(T, UV));
        } else if (!winders.length) {
          // Holes unwrap independently: shift each into the outer loop's angle range.
          const ar = l => Math.abs(area2(l.pts));
          un.sort((a, b) => ar(b) - ar(a));
          const th0 = Math.min(...un[0].pts.map(p => p[0])), th1 = Math.max(...un[0].pts.map(p => p[0]));
          for (const l of un.slice(1)) { const m = l.pts.reduce((s, p) => s + p[0], 0) / l.pts.length, k = m < th0 ? Math.ceil((th0 - m) / TAU) : m > th1 ? -Math.ceil((m - th1) / TAU) : 0; if (k) for (const p of l.pts) p[0] += k * TAU; }
          T = un.length === 1 ? band(un[0].pts) : null;
          if (!T) {
            const rings = un.map(l => l.pts.map(([th, h]) => { const id = vert(th, h); return [th * r, h, id]; }));
            T = triangulateFace(rings);
            if (!T.length) return false;
            flip(T, UV);
          }
        } else return false;
        // Triangles are counter-clockwise in (r*theta, h), whose normal is the radial direction.
        if (!same) for (let i = 0; i < T.length; i += 3) { const s = T[i + 1]; T[i + 1] = T[i + 2]; T[i + 2] = s; }
        emit(g, P3, N3, T);
        return true;
        // The triangles with every edge inside the wall cut in half until none turns by more than 30 degrees.
        function bend(T) {
          T = [...T];
          for (let more = true; more && T.length < 3 * L.loopPoints;) {
            more = false;
            const middle = new Map();
            const half = (a, b) => {
              if (Math.abs(UV[a][0] - UV[b][0]) <= r * Math.PI / 6) return -1;
              const k = a < b ? a + "," + b : b + "," + a;
              if (!middle.has(k)) middle.set(k, vert((UV[a][0] + UV[b][0]) / 2 / r, (UV[a][1] + UV[b][1]) / 2));
              return middle.get(k);
            };
            const next = [];
            for (let i = 0; i < T.length; i += 3) {
              // From the edge that turns most: both triangles on it make the same choice of its middle.
              let [a, b, c] = T.slice(i, i + 3);
              const turn = (p, q) => Math.abs(UV[p][0] - UV[q][0]), most = Math.max(turn(a, b), turn(b, c), turn(c, a));
              if (turn(b, c) === most) [a, b, c] = [b, c, a]; else if (turn(c, a) === most) [a, b, c] = [c, a, b];
              const m = half(a, b), n = half(b, c), o = half(c, a);
              if (m < 0) next.push(a, b, c);
              else {
                more = true;
                if (n >= 0) next.push(m, b, n, m, n, c); else next.push(m, b, c);
                if (o >= 0) next.push(m, c, o, m, o, a); else next.push(m, c, a);
              }
            }
            T = next;
          }
          return T;
        }
        // A full wall with an oblique or stepped end, or with windows: unrolled from a line that crosses no loop, as one
        // ring round it, then the windows.
        function seam(ends, windows) {
          const rising = l => l.wind > 0 ? l.pts : l.pts.slice().reverse(), mean = l => l.reduce((s, p) => s + p[1], 0) / l.length;
          const [low, high] = ends.map(rising).sort((a, b) => mean(a) - mean(b)), turn = (l, k) => l.map(([th, h]) => [th + k * TAU, h]);
          // The whole of an end from its corner i on, once round and back to that corner.
          const from = (l, i) => [...l.slice(i), ...turn(l.slice(0, i + 1), 1)];
          const side = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
          for (let i = 0; i < low.length; i += Math.ceil(low.length / 64)) {
            const a = low[i], gap = p => { const d = (p[0] - a[0]) % TAU; return d > Math.PI ? d - TAU : d < -Math.PI ? d + TAU : d; };
            const j = high.reduce((best, p, k) => Math.abs(gap(p)) < Math.abs(gap(high[best])) ? k : best, 0), b = [a[0] + gap(high[j]), high[j][1]];
            const crosses = (l, closed) => l.some((p, k) => {
              if (!closed && k === l.length - 1) return false;
              const q = l[(k + 1) % l.length], near = TAU * Math.round((a[0] - p[0]) / TAU), u = [p[0] + near, p[1]], v = [q[0] + near, q[1]];
              return side(a, b, u) * side(a, b, v) < 0 && side(u, v, a) * side(u, v, b) < 0;
            });
            if (!(b[1] > a[1]) || crosses(from(low, i), false) || crosses(from(high, j), false) || windows.some(l => crosses(l, true))) continue;
            const top = from(high, j), lift = Math.round((b[0] - top[0][0]) / TAU);
            const line = h => a[0] + (b[0] - a[0]) * (h - a[1]) / (b[1] - a[1]);
            return [[...from(low, i), ...turn(top, lift).reverse()], ...windows.map(l => turn(l, -Math.floor((l[0][0] - line(l[0][1])) / TAU)))];
          }
          return null;
        }
        // A partial wall between two heights over one angle range (an extruded edge, a slot end) is a strip of
        // triangles that each span one step of either edge; a triangulation of the unwrapped loop can join
        // points far apart round the axis, and its chords then cut inside the surface.
        function band(pts) {
          let lo = Infinity, hi = -Infinity;
          for (const p of pts) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
          const e = 1e-6 * Math.max(1, hi - lo), chain = h => pts.filter(p => Math.abs(p[1] - h) <= e).map(p => p[0]).sort((a, b) => a - b).filter((t, i, a) => !i || t - a[i - 1] > 1e-9);
          if (!(hi - lo > e) || pts.some(p => Math.abs(p[1] - lo) > e && Math.abs(p[1] - hi) > e)) return null;
          const b = chain(lo), t = chain(hi), span = Math.max(1e-9, b.at(-1) - b[0]) * 1e-6;
          if (b.length < 2 || t.length < 2 || Math.abs(b[0] - t[0]) > span || Math.abs(b.at(-1) - t.at(-1)) > span) return null;
          const B = b.map(th => vert(th, lo)), U = t.map(th => vert(th, hi)), out = [];
          // Angles of one generator at both heights are a tie that atan2 may break in the last bit, differently per
          // engine: within span they are equal, and the bottom advances first.
          for (let i = 0, j = 0; i < b.length - 1 || j < t.length - 1;) {
            if (j === t.length - 1 || (i < b.length - 1 && b[i + 1] <= t[j + 1] + span)) { out.push(B[i], B[i + 1], U[j]); i++; }
            else { out.push(B[i], U[j + 1], U[j]); j++; }
          }
          return out;
        }
      }
      function shellFaces(sr, M, colour) {
        const sh = get(sr), a = args(sh, "CLOSED_SHELL") || args(sh, "OPEN_SHELL");
        if (!a) return;
        const c = colourOf.get(sr.r) || colour;
        for (const fr of a[1] || []) face(fr, M, c);
      }
      function item(ir, M, outer, depth = 0) {
        const e = get(ir);
        if (!e || depth > 8) return;
        const c = colourOf.get(ir.r) || outer;
        let a;
        if ((a = args(e, "MANIFOLD_SOLID_BREP")) || (a = args(e, "FACETED_BREP"))) { stats.solids++; shellFaces(a[1], M, c); return; }
        if ((a = args(e, "BREP_WITH_VOIDS"))) { stats.solids++; shellFaces(a[1], M, c); for (const v of a[2] || []) shellFaces(v, M, c); return; }
        if ((a = args(e, "SHELL_BASED_SURFACE_MODEL"))) { stats.solids++; for (const s of a[1] || []) shellFaces(s, M, c); return; }
        if ((a = args(e, "MAPPED_ITEM"))) {
          visit(PLACING);
          const map = args(get(a[1]), "REPRESENTATION_MAP");
          if (!map) return;
          if (!isA(get(a[2]), "AXIS2_PLACEMENT_3D") || !isA(get(map[0]), "AXIS2_PLACEMENT_3D")) untransformed++;
          const rep = get(map[1]), saved = scale, childScale = repScale(rep);
          const T = mul(M, mul(matOf(frame(a[2])), inv(matOf(frame(map[0], childScale)))));
          scale = childScale;
          for (const r of (rep?.a || [])[1] || []) item(r, T, colourOf.get(map[1].r) || c, depth + 1);
          scale = saved;
          return;
        }
        const type = e.t || Object.keys(e.parts).join(" ");
        if (/BREP|SOLID|SHELL|SURFACE_MODEL|FACE_SET|CURVE_SET|TESSELLATED/.test(type)) unread.set(type, (unread.get(type) || 0) + 1);
      }
      for (const [id, list] of repTf) {
        const e = E.get(id), a = e?.t ? e.a : null;
        if (!a || !Array.isArray(a[1])) continue;
        scale = repScale(e);
        for (const [M, colour] of list) for (const r of a[1]) item(r, M, colour);
      }
      // Nothing under the root (an unusual assembly layout): draw every representation in place.
      if (!groups.size) for (const [, e] of E) if (e.t && /REPRESENTATION$/.test(e.t) && Array.isArray(e.a?.[1])) { scale = repScale(e); for (const r of e.a[1]) item(r, I4); }
      const parts = [], lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const g of groups.values()) {
        if (!g.I.length) continue;
        const P = new Float32Array(g.P);
        for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { if (P[i + k] < lo[k]) lo[k] = P[i + k]; if (P[i + k] > hi[k]) hi[k] = P[i + k]; }
        parts.push({color: g.color, positions: P, normals: new Float32Array(g.N), indices: new Uint32Array(g.I)});
      }
      if (stats.approximated) notes.push(stats.approximated + " of " + stats.faces + " faces use surfaces other than planes and cylinders and are drawn as their boundary polygon.");
      if (stats.skipped) notes.push(stats.skipped + " faces could not be read or drawn and were skipped.");
      if (straight.size) notes.push([...straight].map(([type, n]) => n + " " + type).join(", ") + " could not be read; the edges on them are drawn straight.");
      if (unread.size) notes.push([...unread].map(([type, n]) => n + " " + type).join(", ") + " representation item" + (unread.size > 1 || [...unread.values()][0] > 1 ? "s were" : " was") + " not drawn: only B-rep solids and shells are.");
      if (untransformed) notes.push(untransformed + " placement" + (untransformed > 1 ? "s use" : " uses") + " a transformation other than an axis placement and " + (untransformed > 1 ? "were" : "was") + " drawn without it.");
      if (!parts.length) notes.push("No faces could be tessellated; the model's bounding box is shown instead.");
      stats.ms = Date.now() - t0;
      return {parts, bbox: parts.length ? [...lo, ...hi] : null, stats, notes, scale};
    }
    return {LIMITS, tessellate, read: readImport, readWriter, topShapes, Limit, triangulate, TriangulationError};
  }

  const core = STEPCore();
  const cache = new Map(), inflight = new Map();
  let worker = null, workerStarted = false, unavailable = false, seq = 0;
  const waiters = new Map();
  const failure = message => ({parts: [], bbox: null, stats: {}, notes: [message], error: message});
  function remember(text, result) {
    cache.set(text, result);
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    return result;
  }
  function inputError(text) {
    if (typeof text !== "string") return "The STEP model is not text.";
    if (text.length > core.LIMITS.bytes) return "The STEP model is larger than " + Math.round(core.LIMITS.bytes / 1048576) + " MB.";
    return null;
  }
  function stop(w, message) {
    if (w !== worker) return;
    worker = null;
    try { w.terminate(); } catch { /* already stopped */ }
    for (const finish of waiters.values()) finish({error: message});
    waiters.clear();
  }
  function makeWorker() {
    if (unavailable || typeof Worker !== "function" || typeof Blob !== "function" || typeof globalThis.URL?.createObjectURL !== "function") return null;
    try {
      const src = '"use strict";const C=(' + STEPCore.toString() + ')();\n' +
        'onmessage=e=>{const {id,text,opts}=e.data;try{const r=C.tessellate(text,opts),tr=[];for(const p of r.parts)tr.push(p.positions.buffer,p.normals.buffer,p.indices.buffer);postMessage({id,result:r},tr);}catch(err){postMessage({id,error:String(err&&err.message||err)});}};';
      // The pool keeps the script URL alive while WebKit is still loading it.
      const w = (globalThis.WaffleWorkerPool && WaffleWorkerPool.blobWorker(src));
      if (!w) { unavailable = !workerStarted; return null; }
      workerStarted = true;
      w.onmessage = ({data}) => {
        if (worker !== w) return;
        const finish = waiters.get(data?.id);
        if (!finish) return;
        waiters.delete(data.id);
        finish(data);
      };
      w.onerror = e => { e?.preventDefault?.(); stop(w, "The STEP worker stopped while reading the model."); };
      w.onmessageerror = () => stop(w, "Could not receive the decoded STEP model.");
      return w;
    } catch { unavailable = !workerStarted; return null; }
  }
  // Foreground parsing is available on hosts that could never start a worker.
  function load(text, opts = {}) {
    const invalid = inputError(text);
    if (invalid) return Promise.resolve(failure(invalid));
    if (cache.has(text)) return Promise.resolve(cache.get(text));
    if (inflight.has(text)) return inflight.get(text);
    if (!worker) worker = makeWorker();
    if (!worker) {
      const result = workerStarted ? remember(text, failure("The STEP worker could not restart.")) : ensure(text, opts);
      return Promise.resolve(result);
    }
    const w = worker, id = ++seq, ms = opts.timeoutMs > 0 ? opts.timeoutMs : 20000;
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    inflight.set(text, pending);
    const timer = setTimeout(() => stop(w, "Reading the STEP model took longer than " + Math.round(ms / 1000) + " s and was stopped."), ms);
    waiters.set(id, data => {
      clearTimeout(timer);
      inflight.delete(text);
      resolve(remember(text, data.error ? failure(data.error) : data.result));
    });
    try { w.postMessage({id, text, opts: {tolerance: opts.tolerance}}); }
    catch { stop(w, "Could not send the model to the STEP worker."); }
    return pending;
  }
  const cached = text => cache.get(text) || null;
  // Synchronous read on this thread, cached (DRC needs the box now); errors come back as a result.
  function ensure(text, opts = {}) {
    const invalid = inputError(text);
    if (invalid) return failure(invalid);
    if (cache.has(text)) return cache.get(text);
    try { return remember(text, core.tessellate(text, opts)); }
    catch (e) { return remember(text, failure(e.message)); }
  }
  // Completed geometry is shared across views. Each request can cancel its own pending decoding.
  const assetCache = new Map();
  let assetBytes = 0, assetChanges = 0;
  function rememberAsset(asset, result) {
    const key = asset.zlib || asset.stepText;
    if (!key) return result; // Folder geometry is retained by the owning viewer's board cache.
    assetChanges++;
    const old = assetCache.get(key);
    if (old) { assetBytes -= old.size; assetCache.delete(key); }
    const size = key.length * 2 + result.parts.reduce((n, p) => n + p.positions.byteLength + p.normals.byteLength + p.indices.byteLength, 0);
    while (assetCache.size && (assetCache.size >= 64 || assetBytes + size > 128 * 1048576)) {
      const oldest = assetCache.keys().next().value;
      assetBytes -= assetCache.get(oldest).size; assetCache.delete(oldest);
    }
    if (size <= 128 * 1048576) { assetCache.set(key, {result, size}); assetBytes += size; }
    return result;
  }
  const cachedAsset = asset => assetCache.get(asset.zlib || asset.stepText)?.result || null;
  // Moves whenever what cachedAsset answers can have changed.
  const assetsLoaded = () => assetChanges;
  async function decodeAsset(asset, limit) {
    if (typeof asset?.stepText === "string" && asset.stepText.length <= limit) return asset.stepText;
    if (asset?.bytes instanceof Uint8Array && asset.bytes.byteLength <= limit) return new TextDecoder().decode(asset.bytes);
    if (typeof asset?.zlib !== "string" || asset.zlib.length > 4 * Math.ceil(limit / 3)) throw Error("Invalid compressed STEP size.");
    const bytes = typeof Uint8Array.fromBase64 === "function" ? Uint8Array.fromBase64(asset.zlib) : Uint8Array.from(atob(asset.zlib), c => c.charCodeAt(0));
    // File-origin WebKit workers cannot read their own Blob storage. Feed the
    // existing typed array directly to the inflater, without copying its buffer.
    const source = new ReadableStream({start(controller) { controller.enqueue(bytes); controller.close(); }});
    const reader = source.pipeThrough(new DecompressionStream("deflate")).getReader();
    const chunks = [], decoder = new TextDecoder();
    let total = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > limit) { await reader.cancel(); throw Error("The STEP model exceeds 32 MB."); }
      chunks.push(decoder.decode(value, {stream: true}));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  }
  // Each visible request owns one worker. It can finish a few small bodies while the
  // main thread prepares copper. Bound both the source window and unacknowledged geometry.
  function assetReader(core, decode) {
    return async ({data}) => {
      let sent = 0;
      for (let i = 0; i < data.length; i++) {
        let result, error;
        const transfer = [];
        try {
          result = core.tessellate(await decode(data[i], core.LIMITS.bytes));
          for (const p of result.parts) for (const a of [p.positions, p.normals, p.indices]) {
            transfer.push(a.buffer); sent += a.byteLength;
          }
        } catch (e) { error = e.message; }
        const last = i + 1 === data.length || sent >= 4 * 1048576;
        postMessage({result, error, last}, {transfer});
        if (last) break;
      }
    };
  }
  function assetWorker() {
    try {
      if (typeof Worker !== "function" || typeof DecompressionStream !== "function" || !globalThis.URL?.createObjectURL) return null;
      const src = '"use strict";onmessage=(' + assetReader.toString() + ')((' + STEPCore.toString() + ')(),' + decodeAsset.toString() + ');';
      return (globalThis.WaffleWorkerPool && WaffleWorkerPool.blobWorker(src)) || null;
    } catch { return null; }
  }
  /** @param {any[]} assets @param {{signal?: AbortSignal, readModel?: (asset:any) => Promise<Uint8Array>}} options @param {(asset:any, result:any) => void} receive */
  async function readAssets(assets, {signal, readModel}, receive) {
    const abort = () => Object.assign(Error("STEP loading cancelled."), {name:"AbortError"});
    const key = a => a.zlib || a.stepText || "";
    let w, at = 0;
    try {
      while (at < assets.length) {
        if (signal?.aborted) throw abort();
        const a = assets[at], hit = cachedAsset(a);
        if (hit) { at++; receive(a, hit); continue; }
        let bytes;
        if (!key(a) && a.model) {
          try {
            if (!readModel) throw Error("The project STEP model reader is unavailable.");
            bytes = await readModel(a);
          } catch (e) {
            if (signal?.aborted) throw abort();
            at++; receive(a, failure(e.message)); continue;
          }
          if (signal?.aborted) throw abort();
        }
        if (w === undefined) w = assetWorker();
        if (!w) {
          // A host without workers yields between assets, with the same parser limits.
          await new Promise(done => setTimeout(done, 0));
          if (signal?.aborted) throw abort();
          let result;
          try { result = core.tessellate(bytes ? await decodeAsset({bytes}, core.LIMITS.bytes)
            : a.stepText || globalThis.WaffleImportFormats.stepText(a)); }
          catch (e) { result = failure(e.message); }
          at++; receive(a, rememberAsset(a, result)); continue;
        }
        const batch = [bytes ? {bytes} : a], keys = new Set([key(a)]);
        let inputBytes = key(a).length * 2;
        for (let i = at + 1; !bytes && i < assets.length && batch.length < 8; i++) {
          const k = key(assets[i]); inputBytes += k.length * 2;
          if (!k || inputBytes > 4 * 1048576 || keys.has(k) || cachedAsset(assets[i])) break;
          batch.push(assets[i]); keys.add(k);
        }
        await new Promise((resolve, reject) => {
          let timer;
          const done = error => {
            clearTimeout(timer); signal?.removeEventListener("abort", cancel);
            w.onmessage = w.onerror = w.onmessageerror = null;
            if (error) reject(error); else resolve();
          };
          const cancel = () => done(abort());
          const fail = message => {
            const failed = assets[at++];
            let error;
            try { receive(failed, rememberAsset(failed, failure(message))); } catch (e) { error = e; }
            done(error); w.terminate(); w = undefined;
          };
          const watch = () => { clearTimeout(timer); timer = setTimeout(() => fail("Reading the STEP body exceeded 20 seconds."), 20000); };
          w.onmessage = ({data}) => {
            if (signal?.aborted) { cancel(); return; }
            const asset = assets[at++];
            try { receive(asset, rememberAsset(asset, data.result || failure(data.error))); }
            catch (e) { done(e); return; }
            if (signal?.aborted) return;
            if (data.last) done(); else watch();
          };
          w.onerror = e => { e.preventDefault?.(); fail("The STEP body worker stopped."); };
          w.onmessageerror = () => fail("The STEP body worker returned an unreadable result.");
          signal?.addEventListener("abort", cancel, {once:true});
          watch();
          try { w.postMessage(batch, bytes ? [bytes.buffer] : []); } catch { fail("Could not send the STEP body to its worker."); }
        });
      }
    } finally { w?.terminate(); }
  }
  /** @param {{zlib?: string, stepText?: string}} asset @param {{signal?: AbortSignal}} [options] */
  async function loadAsset(asset, options = {}) {
    let result;
    await readAssets([asset], options, (_, r) => { result = r; });
    return result;
  }
  function summary(r) {
    if (!r) return "";
    if (r.error) return "Not shown in 3D: " + r.error;
    const s = r.stats, b = r.bbox;
    const size = b ? " · " + [0, 1, 2].map(k => (b[k + 3] - b[k]).toFixed(2)).join(" × ") + " mm" : "";
    if (!r.parts.length) return "No supported faces; shown as its bounding box" + size;
    return s.faces + " faces (" + s.planar + " planar, " + s.cylindrical + " cylindrical" + (s.faceted ? ", " + s.faceted + " faceted" : "") + (s.approximated ? ", " + s.approximated + " approximated" : "") + ") · " +
      Math.round(s.triangles / 1000 * 10) / 10 + "k triangles" + size;
  }
  return Object.freeze({LIMITS: Object.freeze({...core.LIMITS}), tessellate: core.tessellate, read: core.read, load, cached, remember, ensure, loadAsset, readAssets, cachedAsset, assetsLoaded, decodeAsset, summary, core: STEPCore});
})();
