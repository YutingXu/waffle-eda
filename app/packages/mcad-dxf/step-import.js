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
// Approximated: faces on any other surface; the result counts them. One is drawn as its boundary polygon,
// triangulated on its best-fit plane, and where a sphere, torus, cone or B-spline surface goes past its boundary along
// an axis, through its furthest point there, so the bounding box is that of the surface. Where the boundary covers
// itself on that plane, the face is meshed on its surface to the chord tolerance. A whole one is drawn as it is.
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
//          notes:[...], ours: whether Waffle wrote the file, also when another tool has saved it again}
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
        i = ds;
        if (writer) text = withoutComments(text, i);
      }
      const n = text.length;
      function ws() {
        if (writer) { while (i < n && /\s/.test(text[i])) i++; return; }
        for (;;) {
          while (i < n && text.charCodeAt(i) <= 32) i++;
          if (text[i] !== "/" || text[i + 1] !== "*") return;
          i = commentEnd(text, i);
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
      const productOf = a => ref(args(E.get(ref(a[0])), "PRODUCT_DEFINITION_SHAPE")?.[2]), parts = new Map(shapes.map(a => [productOf(a), ref(a[1])]));
      for (const [product, assemblies] of used) for (const a of assemblies) { const rep = parts.get(a); if (!placed.has(rep)) placed.set(rep, []); placed.get(rep).push(parts.get(product)); }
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
        for (const rep of placed.get(r) || []) drawn.push(rep);
      });
      const inside = spread([...mapped]), out = reps.filter(r => !inside.has(r));
      return out.length ? out : reps;
    }

    // ------------------------------------------------------------ vectors and placements
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = a => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-15 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1]; };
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
      // The same for a plane angle, in radians.
      function unitScale(e, kind = "LENGTH", depth = 0) {
        if (!isA(e, kind + "_UNIT")) return null;
        const si = args(e, "SI_UNIT"), cb = args(e, "CONVERSION_BASED_UNIT");
        if (cb) {
          const factor = get(cb[1]), measure = args(factor, kind + "_MEASURE_WITH_UNIT") || args(factor, "MEASURE_WITH_UNIT");
          const value = typeof measure?.[0] === "number" ? measure[0] : measure?.[0]?.a?.[0], base = depth < 4 ? unitScale(get(measure?.[1]), kind, depth + 1) : null;
          if (value > 0 && base > 0 && Number.isFinite(value * base)) return value * base;
          if (kind === "LENGTH" && /inch/i.test(cb[0]?.s || "")) return 25.4;
        }
        if (si) { const prefix = si[0]?.e || ""; return Object.hasOwn(SI_PREFIX, prefix) ? 10 ** (SI_PREFIX[prefix] + (kind === "LENGTH" ? 3 : 0)) : 1; }
        return null;
      }
      let defaultScale = 1, scale;
      for (const e of E.values()) { const n = unitScale(e); if (n != null) { defaultScale = n; break; } }
      // The angle unit of the file; NaN when it has several, and an angle is then not used.
      let angleScale = null;
      for (const e of E.values()) for (const r of args(e, "GLOBAL_UNIT_ASSIGNED_CONTEXT")?.[0] || []) { const n = unitScale(get(r), "PLANE_ANGLE"); if (n != null) angleScale = angleScale == null || Math.abs(angleScale - n) < 1e-6 ? n : NaN; }
      scale = defaultScale;
      const scales = new Map();
      function repScale(rep) {
        const ctx = rep?.a?.[2]?.r;
        if (ctx == null) return defaultScale;
        if (!scales.has(ctx)) {
          const units = args(E.get(ctx), "GLOBAL_UNIT_ASSIGNED_CONTEXT")?.[0] || [];
          scales.set(ctx, units.map(r => unitScale(get(r))).find(n => n != null) ?? defaultScale);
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
          const U = deg >= 1 && deg <= 25 && ctrl.length <= 4096 && Array.isArray(mults) && Array.isArray(knots0) ? knotVector(knots0, mults, ctrl.length + deg + 1) : null, C = U && controls(ctrl, w);
          if (!C) return chord();
          // As many points as the tolerance needs, two at least to each span; a coil has many spans.
          const spans = ctrl.length - deg, N = Math.min(8 * L.curvePoints, Math.max(8, 2 * spans, Math.min(spans * Math.max(6, 2 * deg), steps(U, deg, C, ctrl.length, 4, 1, 0, tol / 4)))), B = new Float64Array(deg + 1), out = [];
          visit((N * (deg + 1)) >> 4);
          for (let i = 0; i <= N; i++) {
            const o = 4 * (basis(deg, U, along(U, deg, i / N), B) - deg);
            let x = 0, y = 0, z = 0, h = 0;
            for (let a = 0; a <= deg; a++) { x += B[a] * C[o + 4 * a]; y += B[a] * C[o + 4 * a + 1]; z += B[a] * C[o + 4 * a + 2]; h += B[a] * C[o + 4 * a + 3]; }
            out.push([x / (h ||= 1), y / h, z / h]);
          }
          return slice(out, a, b, same);
        }
        return chord();
      }
      // Control points as [x w, y w, z w, w] each, or null when one is missing.
      function controls(refs, weights) {
        visit(refs.length);
        const C = new Float64Array(4 * refs.length), rational = Array.isArray(weights) && weights.length === refs.length;
        for (let i = 0; i < refs.length; i++) {
          const p = point(refs[i]), w = rational ? +weights[i] : 1;
          if (!p) return null;
          C[4 * i] = p[0] * w; C[4 * i + 1] = p[1] * w; C[4 * i + 2] = p[2] * w; C[4 * i + 3] = w;
        }
        return C;
      }
      // The knots written out, or null when they are not as many as the points and the degree need.
      function knotVector(knots, mults, length) {
        const U = [];
        for (let i = 0; i < knots.length; i++) for (let m = +mults[i] || 0; m > 0; m--) { if (U.length === length) return null; U.push(+knots[i]); }
        return U.length === length ? U : null;
      }
      const along = (X, d, t) => X[d] + (X[X.length - d - 1] - X[d]) * t;
      // The span of the knots X that holds t, and the d + 1 basis functions that are not zero there, into B
      // (Piegl and Tiller, The NURBS Book, A2.1 and A2.2).
      function basis(d, X, t, B) {
        let k = d, hi = X.length - d - 2;
        while (k < hi) { const m = (k + hi + 1) >> 1; if (X[m] <= t) k = m; else hi = m - 1; }
        B[0] = 1;
        for (let j = 1; j <= d; j++) {
          let saved = 0;
          for (let r = 0; r < j; r++) {
            const right = X[k + r + 1] - t, left = t - X[k + 1 - j + r], den = right + left, part = den > 1e-15 ? B[r] / den : 0;
            B[r] = saved + right * part; saved = left * part;
          }
          B[j] = saved;
        }
        return k;
      }
      // The equal steps that keep the chords of a spline within off of it, from its largest second derivative. n control
      // points, stride apart in C, on each of a number of lines, skip apart.
      function steps(X, d, C, n, stride, lines, skip, off) {
        let most = 0;
        for (let i = 0; i + 2 < n && d > 1; i++) {
          const e0 = X[i + d + 1] - X[i + 2], e1 = X[i + d + 1] - X[i + 1], e2 = X[i + d + 2] - X[i + 2];
          if (!(e0 > 0 && e1 > 0 && e2 > 0)) continue;
          for (let l = 0; l < lines; l++) {
            const a = l * skip + i * stride, b = a + stride, c = b + stride;
            let sum = 0;
            for (let k = 0; k < 3; k++) { const p = C[a + k] / C[a + 3], q = C[b + k] / C[b + 3], r = C[c + k] / C[c + 3], v = ((r - q) / e2 - (q - p) / e1) / e0; sum += v * v; }
            if (sum > most) most = sum;
          }
        }
        return Math.ceil((X[X.length - d - 1] - X[d]) * Math.sqrt(d * (d - 1) * Math.sqrt(most) / (8 * off))) || 1;
      }
      // The run of sampled points between the vertices nearest a and b.
      function slice(S, a, b, same) {
        if (S.length < 2) return [a, b];
        const list = same ? S : S.slice().reverse(), far = (p, q) => { const x = q[0] - p[0], y = q[1] - p[1], z = q[2] - p[2]; return x * x + y * y + z * z; };
        const near = p => { let bi = 0, bd = Infinity; for (let i = 0; i < list.length; i++) { const d = far(p, list[i]); if (d < bd) { bd = d; bi = i; } } return bi; };
        // A vertex at the end of the curve is that end: along a coil, a point of the next turn can be nearer than the next sample.
        const ia = far(a, list[0]) < 1e-6 ? 0 : near(a), ib = far(b, list.at(-1)) < 1e-6 ? list.length - 1 : near(b);
        if (Math.hypot(...sub(a, b)) < 1e-9) return [a, ...list.slice(1, -1), b];
        if (ib < ia) return [a, b];
        return [a, ...list.slice(ia + 1, ib), b];
      }

      // ---------------------------------------------------------- loops
      // The points of an edge from its first vertex to its second, made once for the faces that share it.
      const edgesByScale = new Map();
      function edgePoints(id) {
        if (!edgesByScale.has(scale)) edgesByScale.set(scale, new Map());
        const made = edgesByScale.get(scale);
        if (!made.has(id)) {
          const ec = args(E.get(id), "EDGE_CURVE"), [v1, v2] = ec ? [ec[1], ec[2]].map(v => point(args(get(v), "VERTEX_POINT")?.[1])) : [];
          made.set(id, v1 && v2 ? curvePoints(ec[3], v1, v2, ec[4]?.e !== "F") : null);
        }
        return made.get(id);
      }
      // A face bound -> 3D points (closed ring, last point not repeated).
      function loopPoints(br) {
        const fb = get(br), ba = args(fb, "FACE_OUTER_BOUND") || args(fb, "FACE_BOUND");
        if (!ba) return null;
        const lp = get(ba[1]), flip = ba[2]?.e === "F", out = [];
        const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 1e-6;
        let curved = false, la, stop = null;
        if ((la = args(lp, "POLY_LOOP"))) { visit(la[1]?.length || 0); for (const r of la[1] || []) { const p = point(r); if (p) out.push(p); } }
        else if ((la = args(lp, "EDGE_LOOP"))) {
          for (const oe of la[1] || []) {
            const o = args(get(oe), "ORIENTED_EDGE");
            if (!o) continue;
            const seg = edgePoints(o[3].r);
            if (!seg) continue;
            if (opts.faceResult && !isA(get(args(get(o[3]), "EDGE_CURVE")[3]), "LINE")) curved = true;
            // An edge that the file runs the wrong way round, with its end where the last one stopped, is turned.
            let back = o[4]?.e === "F";
            const from = seg[back ? seg.length - 1 : 0], to = seg[back ? 0 : seg.length - 1];
            if (stop && apart(stop, from) && !apart(stop, to)) back = !back;
            stop = seg[back ? 0 : seg.length - 1];
            if (back) for (let k = seg.length - 1; k > 0; k--) out.push(seg[k]);
            else for (let k = 0; k < seg.length - 1; k++) out.push(seg[k]);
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
      // touching: whether the rings of a face may meet.
      const faceTriangles = touching => function triangulateFace(rings) {
        const ids = [], coords = rings.map((ring, i) => {
          if ((area2(ring) > 0) !== (i === 0)) ring.reverse();
          return ring.flatMap(([x, y, id]) => { ids.push(id); return [x, y]; });
        });
        try { return triangulate(coords, true, touching).map(i => ids[i]); }
        catch (e) { failed(e, ids.length); return new Uint32Array(); }
      };
      // A region that cannot be triangulated costs more than one that can, and no triangle counts it.
      const failed = (e, points) => { if (!(e instanceof TriangulationError)) throw e; visit(8 * points); };
      // Lawson flips toward Delaunay on 2D coordinates UV (indexed by vertex id); boundary edges stay. bend, how far an edge
      // is from the surface, comes first.
      function flip(T, UV, bend = (a, b) => 0) {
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
          if (!(ccw(p, a, q) > 1e-14 && ccw(q, b, p) > 1e-14)) continue;
          const off = bend(p, q) - bend(a, b);
          if (off > 1e-9 || off > -1e-9 && !inCircle(p, a, b, q)) continue;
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
      function newell(R) {
        let x = 0, y = 0, z = 0;
        for (let i = 0, a = R[R.length - 1]; i < R.length; a = R[i++]) { const b = R[i]; x += (a[1] - b[1]) * (a[2] + b[2]); y += (a[2] - b[2]) * (a[0] + b[0]); z += (a[0] - b[0]) * (a[1] + b[1]); }
        return [x, y, z];
      }
      // reach: for a curved face, gives points of its surface the triangles have to go through, each {p, n}.
      function planar(loops, o, x, y, z, M, g, reach = null, touching = true) {
        const flat = [], rings = [];
        for (const l of loops) { const ring = []; for (const p of l) { const d = sub(p, o); ring.push([dot(d, x), dot(d, y), flat.length]); flat.push(p); } if (ring.length >= 3) rings.push(ring); }
        if (!rings.length) return false;
        rings.sort((a, b) => Math.abs(area2(b)) - Math.abs(area2(a)));
        const T = Array.from(faceTriangles(touching)(rings));
        if (!T.length) return false;
        const wn = norm(xd(M, z)), N = flat.map(() => wn), more = reach?.() || [], UV = [];
        if (more.length) for (const ring of rings) for (const q of ring) UV[q[2]] = q;
        for (const {p, n} of more) {
          const id = flat.length, d = sub(p, o), px = dot(d, x), py = dot(d, y);
          visit(T.length >> 5);
          // The nearest triangle, one under the point before any other, becomes three.
          const left = (a, b) => (UV[a][0] - px) * (UV[b][1] - py) - (UV[a][1] - py) * (UV[b][0] - px) >= 0;
          let at = 0, best = Infinity;
          for (let t = 0; t < T.length; t += 3) {
            const a = flat[T[t]], b = flat[T[t + 1]], c = flat[T[t + 2]], ex = (a[0] + b[0] + c[0]) / 3 - p[0], ey = (a[1] + b[1] + c[1]) / 3 - p[1], ez = (a[2] + b[2] + c[2]) / 3 - p[2], far = ex * ex + ey * ey + ez * ez;
            if (best < 1e18 && far >= best) continue;
            const under = left(T[t], T[t + 1]) && left(T[t + 1], T[t + 2]) && left(T[t + 2], T[t]), e = under ? far : far + 1e18;
            if (e < best) { best = e; at = t; }
          }
          flat.push(p); UV.push([px, py]); N.push(norm(xd(M, n)));
          const [a, b, c] = T.splice(at, 3); T.push(a, b, id, b, c, id, c, a, id);
        }
        if (more.length) flip(T, UV);
        emit(g, flat.map(p => xp(M, p)), N, T);
        return true;
      }

      // ---------------------------------------------------------- curved surfaces in their own two coordinates
      const scaled = (v, by) => [v[0] * by, v[1] * by, v[2] * by], nearest = (v, to, turn) => turn ? v + turn * Math.round((to - v) / turn) : v;
      // A loop in the coordinates map gives its points, each in step with the one before; turn: their periods, 0 for
      // none; wind: how often the loop goes round in each.
      function unwrap(l, turn, map) {
        const pts = [];
        let last = null;
        for (const p of l) { const q = map(p); if (last) { q[0] = nearest(q[0], last[0], turn[0]); q[1] = nearest(q[1], last[1], turn[1]); } q.push(p); pts.push(last = q); }
        return {pts, wind: [0, 1].map(k => turn[k] ? Math.round((nearest(pts[0][k], last[k], turn[k]) - pts[0][k]) / turn[k]) : 0)};
      }
      // Triangles over the part of a surface inside its loops, counter-clockwise in its coordinates, XY of the vertices
      // vert makes. turn: the period of x, 0 for none. at: the surface point at x, y. Null when there is no such part.
      function mesh(un, turn, XY, vert, at) {
        const winders = un.filter(l => l.wind[0]);
        let rings;
        if (!winders.length) {
          const size = l => Math.abs(area2(l.pts));
          un.sort((a, b) => size(b) - size(a));
          // Holes unwrap independently: shift each into the range of the outer loop.
          let lo = Infinity, hi = -Infinity;
          for (const p of un[0].pts) { lo = Math.min(lo, p[0]); hi = Math.max(hi, p[0]); }
          rings = un.map((l, i) => {
            const m = l.pts.reduce((sum, p) => sum + p[0], 0) / l.pts.length, k = !turn || !i ? 0 : m < lo ? Math.ceil((lo - m) / turn) : m > hi ? -Math.ceil((m - hi) / turn) : 0;
            const pts = k ? l.pts.map(p => [p[0] + k * turn, p[1], p[2]]) : l.pts;
            return (area2(pts) > 0) === (i === 0) ? pts : pts.slice().reverse();
          });
        } else rings = winders.length === 2 ? unroll(un, winders, turn) : null;
        if (!rings) return null;
        // The sweep keeps its triangles narrow the way it runs: the way round, or up a surface that is longer and bends that way.
        const [x0, y0, x1, y1] = rings[0].reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]);
        const x = (x0 + x1) / 2, up = y1 - y0 > x1 - x0 && Math.hypot(...sub(scaled(add(at(x, y0), at(x, y1), 1), 0.5), at(x, (y0 + y1) / 2))) > tol;
        const ids = [], coords = rings.map(ring => ring.flatMap(q => { ids.push(vert(q)); return up ? [q[0], q[1]] : [-q[1], q[0]]; }));
        let T;
        try { T = Array.from(triangulate(coords, true), i => ids[i]); } catch (e) { failed(e, ids.length); return null; }
        return halve(T, XY, vert, at);
      }
      // The region between two loops that go round, less the others, cut along a line of one x: rings that no longer go
      // round, [x, y, point] each. The line runs between the points, where it is furthest from any, and may cross loops.
      function unroll(un, winders, turn) {
        const mean = l => l.pts.reduce((sum, p) => sum + p[1], 0) / l.pts.length, low = mean(winders[0]) < mean(winders[1]) ? winders[0] : winders[1], into = (x, from) => from + (x - from) - turn * Math.floor((x - from) / turn);
        const xs = un.flatMap(l => l.pts.map(p => into(p[0], 0))).sort((a, b) => a - b);
        let from = 0, gap = -1;
        xs.forEach((x, i) => { const d = (i + 1 < xs.length ? xs[i + 1] : xs[0] + turn) - x; if (d > gap) { gap = d; from = x + d / 2; } });
        const rings = [], cuts = [];
        for (const l of un) {
          // The region lies to the left of every loop.
          const pts = (l.wind[0] ? l.wind[0] > 0 === (l === low) : area2(l.pts) < 0) ? l.pts : l.pts.slice().reverse(), first = [], before = cuts.length;
          let path = first;
          pts.forEach((a, i) => {
            const b = pts[(i + 1) % pts.length], x = into(a[0], from), dx = nearest(b[0] - a[0], 0, turn), side = x + dx >= from + turn ? 1 : x + dx < from ? -1 : 0;
            path.push([x, a[1], a[2]]);
            if (!side) return;
            const y = a[1] + (b[1] - a[1]) * ((side > 0 ? from + turn : from) - x) / dx;
            path.push([side > 0 ? from + turn : from, y]);
            cuts.push({y, side, end: path, start: path = [[side > 0 ? from : from + turn, y]]});
          });
          if (cuts.length === before) rings.push(first);
          else { first.unshift(...path); cuts.at(-1).start = first; }
        }
        // Up the line the region begins at a loop that crosses it one way and ends at one that crosses back.
        cuts.sort((a, b) => a.y - b.y);
        if (cuts.length % 2 || cuts.some((c, i) => c.side !== (i % 2 ? -1 : 1))) return null;
        const next = new Map();
        for (let i = 0; i < cuts.length; i += 2) { next.set(cuts[i].end, cuts[i + 1].start); next.set(cuts[i + 1].end, cuts[i].start); }
        for (const [start] of next) {
          const ring = [];
          for (let path = start; next.has(path);) { const to = next.get(path); next.delete(path); for (const q of path) ring.push(q); path = to; }
          if (ring.length) rings.push(ring);
        }
        return rings;
      }
      // Triangles with every edge cut in half until its chord is within the tolerance of the surface.
      function halve(T, XY, vert, at) {
        const P = XY.map(q => at(q[0], q[1])), off = new Map();
        const key = (a, b) => a < b ? a * 4194304 + b : b * 4194304 + a;
        // How far an edge is from the surface at a third of its length from either end, 0 when that is near enough. One bent
        // both ways, like an S, can meet the surface in its middle.
        const bend = (a, b) => {
          const k = key(a, b);
          let v = off.get(k);
          if (v === undefined) {
            const from = (a, b) => { const m = at((2 * XY[a][0] + XY[b][0]) / 3, (2 * XY[a][1] + XY[b][1]) / 3), p = P[a], q = P[b]; return Math.hypot((2 * p[0] + q[0]) / 3 - m[0], (2 * p[1] + q[1]) / 3 - m[1], (2 * p[2] + q[2]) / 3 - m[2]); };
            const d = Math.max(from(a, b), from(b, a));
            off.set(k, v = d > 0.95 * tol ? d : 0);
          }
          return v;
        };
        flip(T, XY, bend);
        for (let round = 0, more = true; more && round < 12 && T.length < 3 * L.loopPoints; round++) {
          more = false;
          visit(T.length >> 3);
          const middle = new Map(), next = [];
          const half = (a, b) => {
            const k = key(a, b);
            if (!middle.has(k)) { const q = [(XY[a][0] + XY[b][0]) / 2, (XY[a][1] + XY[b][1]) / 2]; middle.set(k, vert(q)); P.push(at(q[0], q[1])); }
            return middle.get(k);
          };
          for (let i = 0; i < T.length; i += 3) {
            // From the edge that is furthest off: both triangles on it cut it at the same point.
            let a = T[i], b = T[i + 1], c = T[i + 2], ab = bend(a, b), bc = bend(b, c), ca = bend(c, a);
            if (!ab && !bc && !ca) { next.push(a, b, c); continue; }
            if (bc >= ab && bc >= ca) [a, b, c, ab, bc, ca] = [b, c, a, bc, ca, ab]; else if (ca >= ab) [a, b, c, ab, bc, ca] = [c, a, b, ca, ab, bc];
            const m = half(a, b);
            more = true;
            if (bc) { const n = half(b, c); next.push(m, b, n, m, n, c); } else next.push(m, b, c);
            if (ca) { const n = half(c, a); next.push(m, c, n, m, n, a); } else next.push(m, c, a);
          }
          T = next;
        }
        return T;
      }
      // A curved face whose boundary has no area on a plane, or crosses itself there (a bent tube, a coil): meshed on its surface.
      function drape(S, loops, same, M, g) {
        S.refine?.();
        let turn = S.turn, un = loops.map(l => unwrap(l, turn, S.map)), at = S.at, swap = false;
        if (un.some(l => l.wind[1])) {
          if (un.some(l => l.wind[0])) return false;
          swap = true; turn = [turn[1], turn[0]]; at = (x, y) => S.at(y, x);
          un = un.map(l => ({pts: l.pts.map(([x, y, p]) => [y, x, p]), wind: [l.wind[1], 0]}));
        }
        const winders = un.filter(l => l.wind[0]);
        if (S.poles && winders.length !== 2) return false;
        if (winders.length === 2 && turn[1]) {
          // Round both ways: the part of the surface on the inner side of its bounds, from the one that has it above.
          const above = l => l.wind[0] > 0 === (same !== swap), mean = l => l.pts.reduce((sum, p) => sum + p[1], 0) / l.pts.length;
          if (above(winders[0]) === above(winders[1])) return false;
          const low = mean(winders.find(above));
          for (const l of un) if (!above(l) || !l.wind[0]) { const m = mean(l), k = Math.ceil((low - m) / turn[1]); if (k) for (const p of l.pts) p[1] += k * turn[1]; }
        }
        const XY = [], P = [], vert = q => { P.push(q[2] || at(q[0], q[1])); return XY.push([q[0], q[1]]) - 1; };
        const T = mesh(un, turn[0], XY, vert, at);
        if (!T) return false;
        if (same === swap) for (let i = 0; i < T.length; i += 3) { const v = T[i + 1]; T[i + 1] = T[i + 2]; T[i + 2] = v; }
        const h = 1e-3, normal = ([x, y], i) => S.normal ? S.normal(P[i]) : norm(scaled(cross(sub(at(x + h, y), at(x - h, y)), sub(at(x, y + h), at(x, y - h))), swap ? -1 : 1));
        emit(g, P.map(p => xp(M, p)), XY.map((q, i) => norm(xd(M, scaled(normal(q, i), same ? 1 : -1)))), T);
        return true;
      }

      // What a face needs of its curved surface, by kind.
      //   top(d, above, inside)  the point {p, n} of the face furthest in direction d, if it is past above. inside tells whether
      //                          the bounds go round a point; a B-spline surface finds that out itself
      //   normal(p)              at a point on it
      //   turn, map(p), at(x, y) its two coordinates, as lengths, their periods and the way there and back
      //   whole()                a grid over all of it, for a face drawn whole
      // Null for a surface whose faces reach no further than their boundary, or that is not read.
      function surface(ref, loops) {
        const surf = get(ref), around = (F, p) => { const d = sub(p, F.o); return add(d, F.z, -dot(d, F.z)); };
        const past = (q, d, above, inside) => dot(q.p, d) > above && inside(q.p) ? q : null;
        let s;
        if ((s = args(surf, "SPHERICAL_SURFACE")) && s[2] > 0) {
          const F = frame(s[1]), r = s[2] * scale;
          return {normal: p => norm(sub(p, F.o)), top: (d, above, inside) => past({p: add(F.o, d, r), n: d}, d, above, inside), poles: true, turn: [TAU * r, 0],
            at: (x, y) => { const c = r * Math.cos(y / r); return add(add(add(F.o, F.x, c * Math.cos(x / r)), F.y, c * Math.sin(x / r)), F.z, r * Math.sin(y / r)); },
            map: p => { const d = sub(p, F.o), x = dot(d, F.x), y = dot(d, F.y); return [r * Math.atan2(y, x), r * Math.atan2(dot(d, F.z), Math.hypot(x, y))]; }};
        }
        if ((s = args(surf, "TOROIDAL_SURFACE")) && s[3] > 0 && s[2] > s[3]) {
          const F = frame(s[1]), R = s[2] * scale, r = s[3] * scale;
          // In the direction of its axis a torus is highest on a whole circle: a boundary that crosses it is as high, so one point stands for all.
          const spoke = d => { const e = add(d, F.z, -dot(d, F.z)); return Math.hypot(...e) > 1e-6 ? norm(e) : F.x; };
          const along = (a, b, c) => [F.x[0] * a + F.y[0] * b + F.z[0] * c, F.x[1] * a + F.y[1] * b + F.z[1] * c, F.x[2] * a + F.y[2] * b + F.z[2] * c];
          const out = (u, v) => { const c = Math.cos(v); return along(Math.cos(u) * c, Math.sin(u) * c, Math.sin(v)); };
          const on = (u, v) => { const d = R + r * Math.cos(v); return add(along(Math.cos(u) * d, Math.sin(u) * d, r * Math.sin(v)), F.o); };
          return {normal: p => norm(sub(p, add(F.o, norm(around(F, p)), R))), top: (d, above, inside) => past({p: add(add(F.o, spoke(d), R), d, r), n: d}, d, above, inside),
            turn: [TAU * R, TAU * r], at: (x, y) => on(x / R, y / r),
            map: p => { const d = sub(p, F.o), x = dot(d, F.x), y = dot(d, F.y); return [R * Math.atan2(y, x), r * Math.atan2(dot(d, F.z), Math.hypot(x, y) - R)]; },
            whole: () => {
              const count = q => Math.max(8, Math.min(64, Math.ceil(TAU / (2 * Math.acos(Math.max(-1, 1 - tol / q)))))), nu = count(R + r), nv = count(r), all = [];
              for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) { const u = TAU * (i % nu) / nu, v = TAU * (j % nv) / nv; all.push({p: on(u, v), n: out(u, v)}); }
              return {out: all, nu, nv};
            }};
        }
        if ((s = args(surf, "CONICAL_SURFACE"))) {
          // The slope from the boundary, which needs no unit of angle, unless all of that is where the radius is given.
          const F = frame(s[1]), r = (+s[2] || 0) * scale, height = p => dot(sub(p, F.o), F.z);
          let far = loops[0][0];
          for (const l of loops) for (const p of l) if (Math.abs(height(p)) > Math.abs(height(far))) far = p;
          const slope = Math.abs(height(far)) > 1e-6 ? (Math.hypot(...around(F, far)) - r) / height(far) : Math.tan((+s[3] || 0) * (angleScale ?? 1));
          if (!Number.isFinite(slope) || Math.abs(slope) < 1e-6) return null;
          const apex = {p: add(F.o, F.z, -r / slope), n: F.z.map(v => -v * Math.sign(slope))};
          return {normal: p => norm(add(norm(around(F, p)), F.z, -slope)), top: (d, above, inside) => past(apex, d, above, inside)};
        }
        const B = splineSurface(ref);
        if (!B) return null;
        let inner = null, of = null;
        return {top: (d, above) => B.top(d, above, () => { if (of !== B.grid()) { of = B.grid(); inner = B.inner(loops); } return inner; }), refine: () => B.grid(true), get turn() { return B.grid().turn; }, map: p => B.map(p), at: B.at, whole: B.whole};
      }
      // A B-spline surface, read once for the faces that lie on it, or null when it cannot be.
      const splines = new Map();
      function splineSurface(ref) {
        const key = ref.r + "|" + scale;
        if (!splines.has(key)) splines.set(key, readSpline(get(ref)));
        return splines.get(key);
      }
      function readSpline(surf) {
        const k = args(surf, "B_SPLINE_SURFACE_WITH_KNOTS"), b = args(surf, "B_SPLINE_SURFACE");
        if (!k) return null;
        const [du, dv, net] = b || k.slice(1), [mu, mv, ku, kv] = b ? k : k.slice(8), weights = args(surf, "RATIONAL_B_SPLINE_SURFACE")?.[0];
        if (![net, mu, mv, ku, kv].every(Array.isArray) || !net.every(Array.isArray) || ![du, dv].every(d => d >= 1 && d <= 25)) return null;
        const rows = net.length, cols = net[0]?.length, wide = 4 * cols;
        if (!cols || net.some(row => row.length !== cols)) return null;
        const U = knotVector(ku, mu, rows + du + 1), V = knotVector(kv, mv, cols + dv + 1), C = U && V && controls(net.flat(), Array.isArray(weights) ? weights.flat() : null);
        if (!C) return null;
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < C.length; i += 4) for (let c = 0; c < 3; c++) { const v = C[i + c] / C[i + 3]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
        const Bu = new Float64Array(du + 1), Bv = new Float64Array(dv + 1);
        // A grid of points {P}, nu by nv steps, as fine as the tolerance needs; long: the length of its middle lines; turn: the
        // same where the surface closes on itself; cell: the longest diagonal, squared. It has at most 32 steps each way, which
        // is enough to find the points furthest out; fine takes that limit away for a surface that winds, like a coil.
        let made = null, last = -1, need = null;
        const grid = (fine = false) => {
          if (made && (!fine || made.nu >= need[0] && made.nv >= need[1])) return made;
          if (!need) {
            visit((rows * cols) >> 1);
            const count = (d, X, steps) => { const spans = new Set(X).size - 1; return Math.max(6, Math.min(2 * d * spans, 1024, Math.max(spans, steps))); };
            need = [count(du, U, steps(U, du, C, rows, wide, cols, 4, tol)), count(dv, V, steps(V, dv, C, cols, 4, rows, wide, tol))];
          }
          let [nu, nv] = fine ? need : need.map(n => Math.min(32, n));
          if (nu * nv > 32768) [nu, nv] = need = need.map(n => Math.min(180, n));
          last = -1;
          visit(((nu + 1) * (cols * (du + 1) + (nv + 1) * (dv + 1))) >> 4);
          const P = new Float64Array(3 * (nu + 1) * (nv + 1)), row = new Float64Array(wide), across = [];
          for (let j = 0; j <= nv; j++) { const w = new Float64Array(dv + 1); across.push({o: 4 * (basis(dv, V, along(V, dv, j / nv), w) - dv), w}); }
          for (let i = 0, n = 0; i <= nu; i++) {
            const o = wide * (basis(du, U, along(U, du, i / nu), Bu) - du);
            row.fill(0);
            for (let a = 0; a <= du; a++) for (let c = 0; c < wide; c++) row[c] += Bu[a] * C[o + a * wide + c];
            for (const {o, w} of across) {
              let x = 0, y = 0, z = 0, h = 0;
              for (let a = 0; a <= dv; a++) { const c = o + 4 * a; x += w[a] * row[c]; y += w[a] * row[c + 1]; z += w[a] * row[c + 2]; h += w[a] * row[c + 3]; }
              P[n++] = x / (h ||= 1); P[n++] = y / h; P[n++] = z / h;
            }
          }
          const gap = (a, b) => (P[3 * a] - P[3 * b]) ** 2 + (P[3 * a + 1] - P[3 * b + 1]) ** 2 + (P[3 * a + 2] - P[3 * b + 2]) ** 2, id = (i, j) => i * (nv + 1) + j;
          const long = [[nu, i => id(i, nv >> 1)], [nv, j => id(nu >> 1, j)]].map(([n, f]) => { let l = 0; for (let i = 0; i < n; i++) l += Math.sqrt(gap(f(i), f(i + 1))); return Math.max(l, 1e-9); });
          const closed = (a, b, long) => gap(a, b) < Math.min(tol, long / 10) ** 2 ? long : 0;
          let cell = 0;
          for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) cell = Math.max(cell, gap(id(i, j), id(i + 1, j + 1)));
          return made = {P, nu, nv, long, turn: [closed(id(0, nv >> 1), id(nu, nv >> 1), long[0]), closed(id(nu >> 1, 0), id(nu >> 1, nv), long[1])], cell};
        };
        const pointAt = i => { const {P} = grid(); return [P[3 * i], P[3 * i + 1], P[3 * i + 2]]; };
        const normalAt = n => {
          const {nu, nv} = grid(), i = Math.floor(n / (nv + 1)), j = n % (nv + 1), q = (i, j) => pointAt(Math.max(0, Math.min(nu, i)) * (nv + 1) + Math.max(0, Math.min(nv, j)));
          return norm(cross(sub(q(i + 1, j), q(i - 1, j)), sub(q(i, j + 1), q(i, j - 1))));
        };
        // About where a point is on the surface, as lengths along the middle lines: between the nearest grid point and its neighbours
        // on the side of the point. Points come in the order of a boundary, so the grid point is looked for near the last one first,
        // or, where that led nowhere, everywhere but there: a surface can come back to itself in a sharp edge.
        const near = (p, elsewhere = false) => {
          const {P, nu, nv, long, turn, cell} = grid(), px = p[0], py = p[1], pz = p[2], away = i => { const x = P[3 * i] - px, y = P[3 * i + 1] - py, z = P[3 * i + 2] - pz; return x * x + y * y + z * z; };
          let at = elsewhere ? -1 : last, best = at < 0 ? Infinity : away(at);
          for (let from = -1; at >= 0 && from !== at;) {
            from = at;
            const i = Math.floor(from / (nv + 1)), j = from % (nv + 1);
            for (let a = i - 1; a <= i + 1; a++) for (let b = j - 1; b <= j + 1; b++) {
              const row = a < 0 ? turn[0] ? nu - 1 : -1 : a > nu ? turn[0] ? 1 : -1 : a, n = row * (nv + 1) + (b < 0 ? nv - 1 : b > nv ? 1 : b);
              if (row < 0 || n === from || !turn[1] && (b < 0 || b > nv)) continue;
              const d = away(n);
              if (d < best) { best = d; at = n; }
            }
          }
          visit(1);
          if (!(best <= cell)) { visit((nu * nv) >> 7); for (let n = 0; 3 * n < P.length; n++) { const d = away(n); if (d < best && !(elsewhere && Math.abs(Math.floor(n / (nv + 1)) - Math.floor(last / (nv + 1))) < 4 && Math.abs(n % (nv + 1) - last % (nv + 1)) < 4)) { best = d; at = n; } } }
          if (at < 0) at = last;
          last = at;
          const i = Math.floor(at / (nv + 1)), j = at % (nv + 1), dx = px - P[3 * at], dy = py - P[3 * at + 1], dz = pz - P[3 * at + 2];
          // The neighbour on the side of the point: its step, the way to it and how far along that the point is.
          const side = (n, i, step, closed) => {
            let to = null;
            for (const k of [1, -1]) if (i + k >= 0 && i + k <= n || closed) {
              const o = 3 * (at + (i + k < 0 ? n - 1 : i + k > n ? 1 - n : k) * step), x = P[o] - P[3 * at], y = P[o + 1] - P[3 * at + 1], z = P[o + 2] - P[3 * at + 2], e = x * dx + y * dy + z * dz;
              if (!to || e > to.e) to = {k, x, y, z, e};
            }
            return to;
          };
          const u = side(nu, i, nv + 1, turn[0]), v = side(nv, j, 1, turn[1]), A = u.x * u.x + u.y * u.y + u.z * u.z, B = u.x * v.x + u.y * v.y + u.z * v.z, D = v.x * v.x + v.y * v.y + v.z * v.z, det = A * D - B * B;
          const part = x => det > 1e-18 ? Math.max(0, Math.min(1, x / det)) : 0;
          return [long[0] * (i + u.k * part(D * u.e - B * v.e)) / nu, long[1] * (j + v.k * part(A * v.e - B * u.e)) / nv];
        };
        const at = (x, y) => {
          const {long, turn} = made || grid(), s = x / long[0], t = y / long[1];
          const o = basis(du, U, along(U, du, turn[0] ? s - Math.floor(s) : Math.max(0, Math.min(1, s))), Bu) - du, q = basis(dv, V, along(V, dv, turn[1] ? t - Math.floor(t) : Math.max(0, Math.min(1, t))), Bv) - dv;
          let X = 0, Y = 0, Z = 0, h = 0;
          for (let a = 0; a <= du; a++) for (let b = 0; b <= dv; b++) { const w = Bu[a] * Bv[b], c = (o + a) * wide + 4 * (q + b); X += w * C[c]; Y += w * C[c + 1]; Z += w * C[c + 2]; h += w * C[c + 3]; }
          return [X / (h ||= 1), Y / h, Z / h];
        };
        // The same as near as the tolerance needs, by Newton's steps from there.
        const map = p => {
          const {long, turn} = grid(), h = [long[0] * 1e-4, long[1] * 1e-4], held = (v, k) => turn[k] ? v : Math.max(0, Math.min(long[k], v));
          let best = null, off = Infinity;
          for (const elsewhere of [false, true]) {
            if (off < tol) break;
            const q = near(p, elsewhere);
            for (let i = 0; i < 12 && off > tol / 50; i++) {
              const s = at(q[0], q[1]), d = sub(p, s), far = Math.hypot(...d);
              // A step that led away was too long.
              if (i && far >= off) { q[0] = (q[0] + best[0]) / 2; q[1] = (q[1] + best[1]) / 2; continue; }
              if (far < off) { off = far; best = [q[0], q[1]]; }
              // Differences to the inner side of an end, where the surface stops or has a small gap before it goes on.
              const [a, b] = h.map((h, k) => q[k] / long[k] - Math.floor(q[k] / long[k]) < 0.5 && q[k] < long[k] ? h : -h);
              const u = scaled(sub(at(q[0] + a, q[1]), s), 1 / a), v = scaled(sub(at(q[0], q[1] + b), s), 1 / b), A = dot(u, u), B = dot(u, v), D = dot(v, v), det = A * D - B * B;
              if (!(det > 1e-12 * A * D)) break;
              q[0] = held(q[0] + (D * dot(d, u) - B * dot(d, v)) / det, 0); q[1] = held(q[1] + (A * dot(d, v) - B * dot(d, u)) / det, 1);
            }
          }
          visit(1);
          return best;
        };
        return {grid, map, at,
          whole: () => { const {P, nu, nv} = grid(); return {out: Array.from({length: P.length / 3}, (_, i) => ({p: pointAt(i), n: normalAt(i)})), nu, nv}; },
          // Which grid points the loops go round: 1 each. Along each line of the grid that the surface does not close in, a
          // crossing of a loop turns all points before it over.
          inner(loops) {
            const {P, nu, nv, long, turn} = grid(), inside = new Uint8Array(P.length / 3), x = turn[1] ? 1 : 0, y = 1 - x, nx = x ? nv : nu, ny = x ? nu : nv;
            if (turn[y]) return inside;
            const id = (i, j) => x ? j * (nv + 1) + i : i * (nv + 1) + j, dx = long[x] / nx, dy = long[y] / ny;
            last = -1;
            for (const l of loops) {
              const {pts} = unwrap(l, turn, near);
              for (let n = 0; n < pts.length; n++) {
                const a = pts[n], b = pts[(n + 1) % pts.length], bx = nearest(b[x], a[x], turn[x]), to = Math.ceil(Math.max(a[x], bx) / dx);
                for (let i = Math.ceil(Math.min(a[x], bx) / dx); i < to; i++) {
                  const c = turn[x] ? ((i % nx) + nx) % nx : i, j = Math.min(ny, Math.ceil((a[y] + (b[y] - a[y]) * (i * dx - a[x]) / (bx - a[x])) / dy) - 1);
                  if (c >= 0 && c <= nx && j >= 0) inside[id(c, j)] ^= 1;
                }
              }
            }
            for (let i = 0; i <= nx; i++) for (let j = ny - 1; j >= 0; j--) inside[id(i, j)] ^= inside[id(i, j + 1)];
            if (turn[x]) for (let j = 0; j <= ny; j++) inside[id(nx, j)] = inside[id(0, j)];
            return inside;
          },
          top(d, above, inner) {
            let most = 0;
            for (let c = 0; c < 3; c++) most += Math.max(d[c] * lo[c], d[c] * hi[c]);
            if (!(most > above)) return null;
            const {P} = grid();
            let best = -1;
            visit(P.length >> 8);
            for (let i = 0; i < P.length; i += 3) { const v = P[i] * d[0] + P[i + 1] * d[1] + P[i + 2] * d[2]; if (v > above && inner()[i / 3]) { above = v; best = i / 3; } }
            return best < 0 ? null : {p: pointAt(best), n: normalAt(best)};
          }};
      }
      // Where a trimmed face goes past its boundary along the axes of the part: the points of its surface that are furthest out, {p, n}.
      function reaching(S, loops, same, M) {
        const found = [];
        let edges = null;
        for (let k = 0; k < 3; k++) {
          const x = M[4 * k], y = M[4 * k + 1], z = M[4 * k + 2];
          let lo = Infinity, hi = -Infinity;
          for (const l of loops) for (const p of l) { const v = p[0] * x + p[1] * y + p[2] * z; if (v < lo) lo = v; if (v > hi) hi = v; }
          for (const [d, above] of [[[x, y, z], hi], [[-x, -y, -z], -lo]]) {
            const top = S.top(d, above + tol, inside);
            if (top && !found.some(q => Math.hypot(...sub(q.p, top.p)) < tol)) found.push(top);
          }
        }
        return same ? found : found.map(({p, n}) => ({p, n: n.map(v => -v)}));
        // The boundary's edges, each with the direction into the face: to its left, seen against the normal. A seam, run
        // both ways, bounds nothing; it lies in the face, which tells when a file runs its bounds the wrong way round.
        function inward() {
          const code = p => Math.round(p[0] * 1e6) * 7919 + Math.round(p[1] * 1e6) * 104729 + Math.round(p[2] * 1e6), runs = new Map(), seam = [];
          for (const l of loops) for (let i = 0; i < l.length; i++) {
            const a = l[i], b = l[(i + 1) % l.length], p = code(a), q = code(b), back = q * 1.61803 + p;
            if (runs.delete(back)) seam.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]); else runs.set(p * 1.61803 + q, [a, b]);
          }
          const list = new Float64Array(9 * runs.size);
          let n = 0;
          for (const [a, b] of runs.values()) {
            const e = sub(b, a), to = norm(cross(S.normal([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]), e)), sign = same ? 1 : -1;
            for (let c = 0; c < 3; c++) { list[n + c] = a[c]; list[n + 3 + c] = e[c]; list[n + 6 + c] = to[c] * sign; }
            n += 9;
          }
          edges = list;
          if (n && seam.filter(inside).length * 2 < seam.length) for (let i = 0; i < n; i += 9) for (let c = 6; c < 9; c++) list[i + c] *= -1;
        }
        // On the inner side of the nearest edge. Nearest to a sharp corner: inside when the corner points into the face.
        function inside(p) {
          if (!edges) inward();
          const e = edges;
          let best = Infinity, sum = 0, ends = 0, starts = -1, stops = -1;
          visit(e.length >> 6);
          for (let i = 0; i < e.length; i += 9) {
            const x = p[0] - e[i], y = p[1] - e[i + 1], z = p[2] - e[i + 2], ex = e[i + 3], ey = e[i + 4], ez = e[i + 5], s = x * ex + y * ey + z * ez, l = ex * ex + ey * ey + ez * ez, t = s <= 0 ? 0 : s >= l ? 1 : s / l;
            const cx = x - t * ex, cy = y - t * ey, cz = z - t * ez, d = Math.sqrt(cx * cx + cy * cy + cz * cz);
            if (d < best - 1e-9) { best = d; sum = 0; ends = 0; starts = stops = -1; }
            if (d < best + 1e-9) { ends++; sum += cx * e[i + 6] + cy * e[i + 7] + cz * e[i + 8]; if (t === 1) stops = i; else if (t === 0) starts = i; }
          }
          if (ends === 2 && starts >= 0 && stops >= 0) {
            const dir = i => norm([e[i + 3], e[i + 4], e[i + 5]]), o = dir(starts);
            if (dot(dir(stops), o) < 0.9) return dot([e[stops + 6], e[stops + 7], e[stops + 8]], o) < 0;
          }
          return !ends || sum > 0;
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
        const g = groupFor(colour), S = a && surface(a[2], loops);
        if (S?.whole && !bounds.some(cuts)) {
          const {out, nu, nv} = S.whole(), T = [];
          for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) { const p = i * (nv + 1) + j, q = p + nv + 1; if (same) T.push(p, q, q + 1, p, q + 1, p + 1); else T.push(p, q + 1, q, p, p + 1, q + 1); }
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
        const flat = touching => planar(loops, loops[0][0], x, cross(n, x), n, M, g, S && (() => reaching(S, loops, same, M)), touching), bent = () => !!S?.map && drape(S, loops, same, M, g);
        record(S?.map ? !S.poles && flat(false) || bent() || flat(true) : flat(true), plain ? "faceted" : "approximated");
      }
      function cylinder(loops, F, r, same, M, g) {
        // Unwrapped (u = r*theta, v = height) per loop; a loop that winds once is a full circle.
        const turn = TAU * r, UV = [];
        const un = loops.map(l => unwrap(l, [turn, 0], p => { const d = sub(p, F.o); return [r * Math.atan2(dot(d, F.y), dot(d, F.x)), dot(d, F.z)]; }));
        const vert = q => UV.push([q[0], q[1]]) - 1, at = (u, h) => add(add(add(F.o, F.x, r * Math.cos(u / r)), F.y, r * Math.sin(u / r)), F.z, h);
        const mean = l => l.pts.reduce((sum, p) => sum + p[1], 0) / l.pts.length, level = l => { const h = mean(l); return l.pts.every(p => Math.abs(p[1] - h) < tol / 8); };
        let T;
        if (un.length === 2 && un.every(l => l.wind[0] && level(l))) {
          // A band between two full circles.
          const lo = Math.min(...un.map(mean)), hi = Math.max(...un.map(mean));
          const k = Math.max(12, Math.min(L.curvePoints, Math.ceil(TAU / (r > 0.02 ? 2 * Math.acos(Math.max(-1, 1 - 0.02 / r)) : 0.5)))), ids = [];
          for (let i = 0; i <= k; i++) ids.push([vert([turn * i / k, lo]), vert([turn * i / k, hi])]);
          T = [];
          for (let i = 0; i < k; i++) T.push(ids[i][0], ids[i + 1][0], ids[i + 1][1], ids[i][0], ids[i + 1][1], ids[i][1]);
        } else T = un.length === 1 && !un[0].wind[0] && band(un[0].pts.map(p => [p[0] / r, p[1]])) || mesh(un, turn, UV, vert, at);
        if (!T) return false;
        // Triangles are counter-clockwise in (r*theta, h), whose normal is the radial direction.
        if (!same) for (let i = 0; i < T.length; i += 3) { const s = T[i + 1]; T[i + 1] = T[i + 2]; T[i + 2] = s; }
        emit(g, UV.map(q => xp(M, at(q[0], q[1]))), UV.map(q => { const c = (same ? 1 : -1) * Math.cos(q[0] / r), n = (same ? 1 : -1) * Math.sin(q[0] / r); return norm(xd(M, [0, 1, 2].map(k => F.x[k] * c + F.y[k] * n))); }), T);
        return true;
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
          const B = b.map(th => vert([r * th, lo])), U = t.map(th => vert([r * th, hi])), out = [];
          // Angles of one generator at both heights are a tie that atan2 may break in the last bit, differently per
          // engine: within span they are equal, and the bottom advances first.
          for (let i = 0, j = 0; i < b.length - 1 || j < t.length - 1;) {
            if (j === t.length - 1 || (i < b.length - 1 && b[i + 1] <= t[j + 1] + span)) { out.push(B[i], B[i + 1], U[j]); i++; }
            else { out.push(B[i], U[j + 1], U[j]); j++; }
          }
          return out;
        }
      }
      // step-export.js names itself in the header, and the board's product after its assembly, which other tools keep.
      function ours() {
        if (/^[^#]*'Waffle STEP export /.test(text)) return true;
        if (!text.includes(" PCB'")) return false;
        const names = new Set();
        for (const e of E.values()) if (e.t === "PRODUCT") names.add(e.a?.[1]?.s);
        return [...names].some(n => names.has(n + " PCB"));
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
      if (stats.approximated) notes.push(stats.approximated + " of " + stats.faces + " faces use surfaces other than planes and cylinders and are drawn approximately, from their boundary.");
      if (stats.skipped) notes.push(stats.skipped + " faces could not be read or drawn and were skipped.");
      if (straight.size) notes.push([...straight].map(([type, n]) => n + " " + type).join(", ") + " could not be read; the edges on them are drawn straight.");
      if (unread.size) notes.push([...unread].map(([type, n]) => n + " " + type).join(", ") + " representation item" + (unread.size > 1 || [...unread.values()][0] > 1 ? "s were" : " was") + " not drawn: only B-rep solids and shells are.");
      if (untransformed) notes.push(untransformed + " placement" + (untransformed > 1 ? "s use" : " uses") + " a transformation other than an axis placement and " + (untransformed > 1 ? "were" : "was") + " drawn without it.");
      if (!parts.length) notes.push("No faces could be tessellated; the model's bounding box is shown instead.");
      stats.ms = Date.now() - t0;
      return {parts, bbox: parts.length ? [...lo, ...hi] : null, stats, notes, scale, ours: ours()};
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
