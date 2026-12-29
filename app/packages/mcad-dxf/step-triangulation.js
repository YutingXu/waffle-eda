"use strict";
// The triangulation under the STEP reader (step-import.js) and, through its core, the STEP export (step-export.js).
globalThis.WaffleSTEPTriangulation = (() => {
  // ---------------------------------------------------------------------------
  // Polygon-with-holes triangulation: y-monotone decomposition (sweep line),
  // then the stack algorithm per monotone piece. O(n log n), no Steiner points.
  // rings: arrays of [x0,y0,x1,y1,...] with the interior on the left of every
  // ring (outer counter-clockwise, holes clockwise). Returns a Uint32Array of
  // counter-clockwise triangles indexing the concatenated ring points.
  // Rings may meet: at a corner, along an edge, or with a corner on an edge. A caller that makes a solid of the
  // region wants none of that: touching = false leaves such rings to the plain sweep, which can refuse them.
  const TAU = Math.PI * 2;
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
  // Intrusive AVL tree over active sweep-line edge ids 0..N-1 for O(log N) status ops.
  function makeStatusTree(N, X, YS, next) {
    const xAt = (e, y) => { const a = e, b = next[e], ya = YS[a], yb = YS[b]; return ya === yb ? Math.max(X[a], X[b]) : X[a] + (X[b] - X[a]) * (y - ya) / (yb - ya); };
    const lc = new Int32Array(N).fill(-1), rc = new Int32Array(N).fill(-1), pa = new Int32Array(N).fill(-1), ht = new Int32Array(N);
    let root = -1;
    const hOf = u => u < 0 ? 0 : ht[u];
    const fixH = u => { const lh = hOf(lc[u]), rh = hOf(rc[u]); ht[u] = (lh > rh ? lh : rh) + 1; };
    const replaceChild = (p, oldC, newC) => {
      if (p < 0) root = newC; else if (lc[p] === oldC) lc[p] = newC; else rc[p] = newC;
      if (newC >= 0) pa[newC] = p;
    };
    const rotL = u => {
      const v = rc[u], b = lc[v];
      replaceChild(pa[u], u, v);
      lc[v] = u; pa[u] = v; rc[u] = b; if (b >= 0) pa[b] = u;
      fixH(u); fixH(v); return v;
    };
    const rotR = u => {
      const v = lc[u], b = rc[v];
      replaceChild(pa[u], u, v);
      rc[v] = u; pa[u] = v; lc[u] = b; if (b >= 0) pa[b] = u;
      fixH(u); fixH(v); return v;
    };
    const rebalance = u => {
      while (u >= 0) {
        fixH(u);
        const bf = hOf(lc[u]) - hOf(rc[u]);
        if (bf > 1) { if (hOf(lc[lc[u]]) < hOf(rc[lc[u]])) rotL(lc[u]); u = rotR(u); }
        else if (bf < -1) { if (hOf(rc[rc[u]]) < hOf(lc[rc[u]])) rotR(rc[u]); u = rotL(u); }
        u = pa[u];
      }
    };
    return {
      leftOf(v) { // active edge id directly left of v, or -1
        const y = YS[v], x = X[v];
        let cur = root, best = -1;
        while (cur >= 0) { if (xAt(cur, y) < x) { best = cur; cur = rc[cur]; } else cur = lc[cur]; }
        return best;
      },
      insert(e, v) {
        const y = YS[v], x = X[v];
        lc[e] = rc[e] = pa[e] = -1; ht[e] = 1;
        if (root < 0) { root = e; return; }
        let cur = root, p = -1, right = false;
        while (cur >= 0) { p = cur; if (xAt(cur, y) < x) { cur = rc[cur]; right = true; } else { cur = lc[cur]; right = false; } }
        pa[e] = p; if (right) rc[p] = e; else lc[p] = e;
        rebalance(p);
      },
      remove(e) {
        if (ht[e] === 0) return;
        let fix;
        if (lc[e] < 0 || rc[e] < 0) {
          fix = pa[e]; replaceChild(fix, e, lc[e] >= 0 ? lc[e] : rc[e]);
        } else {
          let s = rc[e];
          while (lc[s] >= 0) s = lc[s];
          const sp = pa[s];
          if (sp !== e) { replaceChild(sp, s, rc[s]); rc[s] = rc[e]; pa[rc[s]] = s; fix = sp; } else fix = s;
          replaceChild(pa[e], e, s); lc[s] = lc[e]; pa[lc[s]] = s;
        }
        lc[e] = rc[e] = pa[e] = -1; ht[e] = 0;
        rebalance(fix);
      }
    };
  }
  function triangulateMonotone(f, out, X, YS, above, isLeft) {
    const n = f.length;
    if (n < 3) return;
    const emit = (a, b, c) => {
      const cr = (X[b] - X[a]) * (YS[c] - YS[a]) - (YS[b] - YS[a]) * (X[c] - X[a]);
      if (cr >= 0) out.push(a, b, c); else out.push(a, c, b);
    };
    if (n === 3) { emit(f[0], f[1], f[2]); return; }
    let top = 0, bot = 0;
    for (let i = 1; i < n; i++) { if (above(f[i], f[top])) top = i; if (above(f[bot], f[i])) bot = i; }
    for (let i = top; i !== bot; i = (i + 1) % n) isLeft[f[i]] = 1;
    for (let i = bot; i !== top; i = (i + 1) % n) isLeft[f[i]] = 0;
    // Merge the two chains in sweep order.
    const s = [f[top]];
    for (let i = (top + 1) % n, j = (top + n - 1) % n; s.length < n;) {
      if (i === bot && j === bot) { s.push(f[bot]); break; }
      if (j === bot || (i !== bot && above(f[i], f[j]))) { s.push(f[i]); i = (i + 1) % n; } else { s.push(f[j]); j = (j + n - 1) % n; }
    }
    const st = [s[0], s[1]];
    for (let j = 2; j < n - 1; j++) {
      const u = s[j];
      if (isLeft[u] !== isLeft[st[st.length - 1]]) {
        while (st.length > 1) { const a = st.pop(); emit(u, a, st[st.length - 1]); }
        st.pop(); st.push(s[j - 1], u);
      } else {
        let last = st.pop();
        while (st.length) {
          const t = st[st.length - 1];
          const c = (X[last] - X[u]) * (YS[t] - YS[u]) - (YS[last] - YS[u]) * (X[t] - X[u]);
          if (isLeft[u] ? c < 0 : c > 0) { emit(u, last, t); last = st.pop(); } else break;
        }
        st.push(last, u);
      }
    }
    const u = s[n - 1];
    while (st.length > 1) { const a = st.pop(); emit(u, a, st[st.length - 1]); }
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
    const helper = new Int32Array(N).fill(-1), isMerge = new Uint8Array(N), diag = [];
    const {leftOf, insert, remove} = makeStatusTree(N, X, YS, next);
    for (let oi = 0; oi < N; oi++) {
      const v = order[oi], p = prev[v], n = next[v];
      const pAbove = above(p, v), nAbove = above(n, v);
      const cross = (X[v] - X[p]) * (YS[n] - YS[v]) - (YS[v] - YS[p]) * (X[n] - X[v]);
      if (!pAbove && !nAbove) {
        if (cross > 0) { insert(v, v); helper[v] = v; } // start
        else { // split
          const e = leftOf(v);
          if (e >= 0) { diag.push(v, helper[e]); helper[e] = v; }
          insert(v, v); helper[v] = v;
        }
      } else if (pAbove && nAbove) {
        if (helper[p] >= 0 && isMerge[helper[p]]) diag.push(v, helper[p]);
        remove(p);
        if (cross <= 0) { // merge
          isMerge[v] = 1;
          const e = leftOf(v);
          if (e >= 0) { if (isMerge[helper[e]]) diag.push(v, helper[e]); helper[e] = v; }
        }
      } else if (pAbove) { // regular, interior to the right
        if (helper[p] >= 0 && isMerge[helper[p]]) diag.push(v, helper[p]);
        remove(p); insert(v, v); helper[v] = v;
      } else { // regular, interior to the left
        const e = leftOf(v);
        if (e >= 0) { if (isMerge[helper[e]]) diag.push(v, helper[e]); helper[e] = v; }
      }
    }
    // Half-edge faces. Each vertex has its boundary edge plus diagonals.
    const out = [], extra = new Map();
    for (let i = 0; i < diag.length; i += 2) {
      const a = diag[i], b = diag[i + 1];
      if (a === b) continue;
      (extra.get(a) || extra.set(a, []).get(a)).push(b);
      (extra.get(b) || extra.set(b, []).get(b)).push(a);
    }
    const usedBoundary = new Uint8Array(N), isLeft = new Uint8Array(N), usedDiag = new Set();
    const nextOf = (u, w) => { // next vertex after half-edge u->w on the face to its left (ex.length <= 3 in sweep)
      const ex = extra.get(w);
      if (!ex) return next[w];
      const rx = X[u] - X[w], ry = YS[u] - YS[w], nw = next[w];
      let best = nw, bestA = Infinity;
      const tryOut = x => {
        if (x === u && x !== nw) return;
        const dx = X[x] - X[w], dy = YS[x] - YS[w];
        let a = Math.atan2(dx * ry - dy * rx, dx * rx + dy * ry); // clockwise angle from (u - w)
        if (a <= 0) a += TAU;
        if (a < bestA) { bestA = a; best = x; }
      };
      tryOut(nw);
      for (let i = 0; i < ex.length; i++) tryOut(ex[i]);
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
      triangulateMonotone(face, out, X, YS, above, isLeft);
    };
    for (let u = 0; u < N; u++) if (!usedBoundary[u]) walk(u, next[u]);
    for (const [a, list] of extra) for (const b of list) if (!usedDiag.has(a * N + b)) walk(a, b);
    return out;
  }
  // Lawson flips toward Delaunay on 2D coordinates UV (indexed by vertex id); boundary edges stay. bend, how far an edge
  // is from the surface, comes first. Before that the triangles without area go, whatever the bend: cutting the long edge
  // of one would not cut the edges beside it.
  function flip(T, UV, bend = (a, b) => 0) {
    const key = (a, b) => a < b ? a * 4194304 + b : b * 4194304 + a, edges = new Map();
    for (let t = 0; t < T.length / 3; t++) for (let k = 0; k < 3; k++) { const kk = key(T[t * 3 + k], T[t * 3 + (k + 1) % 3]); const l = edges.get(kk); if (l) l.push(t); else edges.set(kk, [t]); }
    const ccw = (a, b, c) => (UV[b][0] - UV[a][0]) * (UV[c][1] - UV[a][1]) - (UV[b][1] - UV[a][1]) * (UV[c][0] - UV[a][0]);
    const flat = t => ccw(T[t * 3], T[t * 3 + 1], T[t * 3 + 2]) < 1e-14;
    const inCircle = (a, b, c, d) => {
      const m = [a, b, c].map(v => { const x = UV[v][0] - UV[d][0], y = UV[v][1] - UV[d][1]; return [x, y, x * x + y * y]; });
      return m[0][0] * (m[1][1] * m[2][2] - m[2][1] * m[1][2]) - m[0][1] * (m[1][0] * m[2][2] - m[2][0] * m[1][2]) + m[0][2] * (m[1][0] * m[2][1] - m[2][0] * m[1][1]) > 1e-12;
    };
    const swap = (kk, from, to) => { const l = edges.get(kk); if (l) { const i = l.indexOf(from); if (i >= 0) l[i] = to; } };
    for (const flats of [true, false]) {
      const queue = [];
      for (const [kk, l] of edges) if (l.length === 2 && (!flats || flat(l[0]) || flat(l[1]))) queue.push(kk);
      let budget = T.length * 4; // in turn, not the last first: that takes a long strip many more flips
      for (let at = 0; at < queue.length && budget-- > 0;) {
        const kk = queue[at++], l = edges.get(kk);
        if (!l || l.length !== 2) continue;
        // Which way round a triangle without area runs says nothing: the other one tells.
        const [t1, t2] = flats && flat(l[0]) ? [l[1], l[0]] : l, A = [T[t1 * 3], T[t1 * 3 + 1], T[t1 * 3 + 2]], B = [T[t2 * 3], T[t2 * 3 + 1], T[t2 * 3 + 2]];
        if (flats && !flat(t2)) continue;
        const p = A.find(v => !B.includes(v)), q = B.find(v => !A.includes(v));
        if (p == null || q == null) continue;
        const ia = A.indexOf(p), a = A[(ia + 1) % 3], b = A[(ia + 2) % 3];
        if (!(ccw(p, a, q) > 1e-14 && ccw(q, b, p) > 1e-14)) continue;
        const off = flats ? -1 : bend(p, q) - bend(a, b);
        if (off > 1e-9 || off > -1e-9 && !inCircle(p, a, b, q)) continue;
        T[t1 * 3] = p; T[t1 * 3 + 1] = a; T[t1 * 3 + 2] = q; T[t2 * 3] = q; T[t2 * 3 + 1] = b; T[t2 * 3 + 2] = p;
        edges.delete(kk); edges.set(key(p, q), [t1, t2]);
        swap(key(a, q), t2, t1); swap(key(b, p), t1, t2);
        queue.push(key(p, a), key(a, q), key(q, b), key(b, p));
      }
    }
    return T;
  }
  // The same as an expression, for the script of a worker: it holds everything the functions above refer to.
  const source = "(() => { const TAU = " + TAU + ", MEET = " + MEET + ";\n" + [TriangulationError, triangulate, partRings, makeStatusTree, triangulateMonotone, sweep, flip].join("\n") + "\nreturn {triangulate, TriangulationError, flip}; })()";
  return Object.freeze({triangulate, TriangulationError, flip, source});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleSTEPTriangulation;
