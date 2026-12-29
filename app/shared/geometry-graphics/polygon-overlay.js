"use strict";
// Exact integer 2D polygon overlay and boolean operations.
// Used by the pour solver (polygon-pour.js, including its workers via source()),
// board material profiles (geometry-material.js), and stroke outlines (resolved-geometry-curves.js).
globalThis.WafflePolygonOverlay = (() => {
  const LIMIT = 1.6e7;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const BAND_WORDS = 512;
  const contains = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];

  function strictlyOn(ax, ay, bx, by, px, py) {
    if ((px === ax && py === ay) || (px === bx && py === by)) return false;
    return (px - ax) * (bx - ax) + (py - ay) * (by - ay) > 0 && (px - bx) * (ax - bx) + (py - by) * (ay - by) > 0;
  }
  // Subdivision copies the source class and winding sign to every piece.
  // Boards usually need one byte for each. Custom overlays retain the full
  // class and sign types when their inputs require them.
  function edgeWriter(capacity, byteClasses, unitSigns) {
    const ClassArray = byteClasses ? Uint8Array : Int32Array, SignArray = unitSigns ? Int8Array : Float64Array;
    const rows = {X1: new Int32Array(capacity), Y1: new Int32Array(capacity),
      X2: new Int32Array(capacity), Y2: new Int32Array(capacity), C: new ClassArray(capacity),
      S: new SignArray(capacity), T: new Int32Array(capacity)};
    let n = 0;
    return {
      add(ax, ay, bx, by, c, s, g) {
        if (n === rows.X1.length) {
          for (const key in rows) {
            const old = rows[key], next = new old.constructor(Math.max(8, Math.ceil(n * 1.5)));
            next.set(old); rows[key] = next;
          }
        }
        rows.X1[n] = ax; rows.Y1[n] = ay; rows.X2[n] = bx; rows.Y2[n] = by;
        rows.C[n] = c; rows.S[n] = s; rows.T[n++] = g;
      },
      edges() { for (const key in rows) rows[key] = rows[key].subarray(0, n); return rows; }
    };
  }
  // A proper crossing or an endpoint strictly inside the other segment.
  // Without a sink this is just the planarity predicate, including T-junctions.
  function pairCrosses(ax, ay, bx, by, cx, cy, dx, dy, i, j, hit) {
    const d1 = orient(ax, ay, bx, by, cx, cy), d2 = orient(ax, ay, bx, by, dx, dy);
    if ((d1 > 0 && d2 > 0) || (d1 < 0 && d2 < 0)) return false;
    const d3 = orient(cx, cy, dx, dy, ax, ay), d4 = orient(cx, cy, dx, dy, bx, by);
    if ((d3 > 0 && d4 > 0) || (d3 < 0 && d4 < 0)) return false;
    if (d1 !== 0 && d2 !== 0 && d3 !== 0 && d4 !== 0) {
      if (hit) {
        const t = d3 / (d3 - d4), x = Math.round(ax + t * (bx - ax)), y = Math.round(ay + t * (by - ay));
        hit(i, x, y); hit(j, x, y);
      }
      return true;
    }
    let found = false;
    if (d1 === 0 && strictlyOn(ax, ay, bx, by, cx, cy)) { if (!hit) return true; hit(i, cx, cy); found = true; }
    if (d2 === 0 && strictlyOn(ax, ay, bx, by, dx, dy)) { if (!hit) return true; hit(i, dx, dy); found = true; }
    if (d3 === 0 && strictlyOn(cx, cy, dx, dy, ax, ay)) { if (!hit) return true; hit(j, ax, ay); found = true; }
    if (d4 === 0 && strictlyOn(cx, cy, dx, dy, bx, by)) { if (!hit) return true; hit(j, bx, by); found = true; }
    return found;
  }
  // Uniform-grid candidate search. Each edge registers in the cells its
  // supercover crosses; only pairs with at least one changed edge are tested.
  // With a sink, stream hits in the original traversal order. A caller
  // checking planarity needs only the first hit.
  function intersections(E, dirty, hit) {
    const {X1, Y1, X2, Y2} = E, n = X1.length;
    if (n < 2) return false;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const a = X1[i], b = X2[i], c = Y1[i], d = Y2[i];
      if (a < minX) minX = a; if (b < minX) minX = b; if (a > maxX) maxX = a; if (b > maxX) maxX = b;
      if (c < minY) minY = c; if (d < minY) minY = d; if (c > maxY) maxY = c; if (d > maxY) maxY = d;
    }
    const W = maxX - minX + 1, H = maxY - minY + 1, lo = Math.max(W / 2048, H / 2048);
    let cs = Math.max(1, Math.sqrt(W * H / n) * 1.5); cs = Math.max(cs, W / 2048, H / 2048);
    let cols, rows, cells, cellCount;
    function visit(i, fn) {
      const x1 = X1[i], y1 = Y1[i], x2 = X2[i], y2 = Y2[i];
      const lx = x1 < x2 ? x1 : x2, hx = x1 < x2 ? x2 : x1, ly = y1 < y2 ? y1 : y2, hy = y1 < y2 ? y2 : y1;
      const c0 = Math.floor((lx - minX) / cs), c1 = Math.floor((hx - minX) / cs), r0 = Math.floor((ly - minY) / cs), r1 = Math.floor((hy - minY) / cs);
      if (c0 === c1 || r0 === r1) { for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (fn(r * cols + c)) return true; return; }
      const slope = (y2 - y1) / (x2 - x1);
      for (let c = c0; c <= c1; c++) {
        const xa = Math.max(lx, minX + c * cs), xb = Math.min(hx, minX + (c + 1) * cs);
        const ya = y1 + (xa - x1) * slope, yb = y1 + (xb - x1) * slope;
        const ra = Math.max(r0, Math.floor(((ya < yb ? ya : yb) - 1 - minY) / cs)), rb = Math.min(r1, Math.floor(((ya < yb ? yb : ya) + 1 - minY) / cs));
        for (let r = ra; r <= rb; r++) if (fn(r * cols + c)) return true;
      }
    }
    let work = 0;
    for (;;) {
      cols = Math.floor(W / cs) + 1; rows = Math.floor(H / cs) + 1; cells = cols * rows;
      cellCount = new Int32Array(cells + 1);
      for (let i = 0; i < n; i++) visit(i, c => { cellCount[c + 1]++; });
      work = 0; for (let c = 1; c <= cells; c++) work += cellCount[c] * cellCount[c];
      if (work <= 48 * n + 1048576 || cs <= lo) break;
      cs = Math.max(lo, cs / 4);
    }
    for (let c = 0; c < cells; c++) cellCount[c + 1] += cellCount[c];
    const cellItems = new Int32Array(cellCount[cells]), fill = cellCount.slice(0, cells);
    for (let i = 0; i < n; i++) visit(i, c => { cellItems[fill[c]++] = i; });
    const subOf = new Int32Array(work > 48 * n + 1048576 ? cells : 0).fill(-1), subs = [];
    function visitSub(i, g, fn) {
      const x1 = X1[i], y1 = Y1[i], x2 = X2[i], y2 = Y2[i];
      const lx = x1 < x2 ? x1 : x2, hx = x1 < x2 ? x2 : x1, ly = y1 < y2 ? y1 : y2, hy = y1 < y2 ? y2 : y1, k = g.k;
      const cl = v => v < 0 ? 0 : v >= k ? k - 1 : v;
      const c0 = cl(Math.floor((lx - g.x0) / g.s)), c1 = cl(Math.floor((hx - g.x0) / g.s)), r0 = cl(Math.floor((ly - g.y0) / g.s)), r1 = cl(Math.floor((hy - g.y0) / g.s));
      if (c0 === c1 || r0 === r1) { for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) fn(r * k + c); return; }
      const slope = (y2 - y1) / (x2 - x1);
      for (let c = c0; c <= c1; c++) {
        const xa = Math.min(hx, Math.max(lx, g.x0 + c * g.s)), xb = Math.max(lx, Math.min(hx, g.x0 + (c + 1) * g.s));
        const ya = y1 + (xa - x1) * slope, yb = y1 + (xb - x1) * slope;
        const ra = cl(Math.floor(((ya < yb ? ya : yb) - 1 - g.y0) / g.s)), rb = cl(Math.floor(((ya < yb ? yb : ya) + 1 - g.y0) / g.s));
        for (let r = ra; r <= rb; r++) fn(r * k + c);
      }
    }
    for (let cell = 0; cell < subOf.length; cell++) {
      const a = cellCount[cell], m = cellCount[cell + 1] - a; if (m <= 256) continue;
      const k = Math.min(256, Math.ceil(Math.sqrt(m / 4))), g = {x0: minX + (cell % cols) * cs, y0: minY + Math.floor(cell / cols) * cs, s: cs / k, k, start: new Int32Array(k * k + 1), items: null};
      for (let q = a; q < a + m; q++) visitSub(cellItems[q], g, c => { g.start[c + 1]++; });
      for (let c = 0; c < k * k; c++) g.start[c + 1] += g.start[c];
      g.items = new Int32Array(g.start[k * k]); const f = g.start.slice(0, k * k);
      for (let q = a; q < a + m; q++) { const j = cellItems[q]; visitSub(j, g, c => { g.items[f[c]++] = j; }); }
      subOf[cell] = subs.length; subs.push(g);
    }
    const mark = new Int32Array(n).fill(-1);
    let found = false;
    for (let i = 0; i < n; i++) {
      if (!dirty[i]) continue;
      const ax = X1[i], ay = Y1[i], bx = X2[i], by = Y2[i];
      const alx = ax < bx ? ax : bx, ahx = ax < bx ? bx : ax, aly = ay < by ? ay : by, ahy = ay < by ? by : ay;
      const test = j => {
        if (j === i || mark[j] === i) return; mark[j] = i;
        if (dirty[j] && j < i) return;
        const cx = X1[j], cy = Y1[j], dx = X2[j], dy = Y2[j];
        if ((cx < dx ? dx : cx) < alx || (cx < dx ? cx : dx) > ahx || (cy < dy ? dy : cy) < aly || (cy < dy ? cy : dy) > ahy) return;
        if (pairCrosses(ax, ay, bx, by, cx, cy, dx, dy, i, j, hit)) { found = true; return !hit; }
      };
      if (visit(i, cell => {
        const sb = subs.length ? subOf[cell] : -1;
        if (sb < 0) { for (let q = cellCount[cell]; q < cellCount[cell + 1]; q++) if (test(cellItems[q])) return true; }
        else {
          const g = subs[sb]; let stop = false;
          visitSub(i, g, c => { for (let q = g.start[c]; !stop && q < g.start[c + 1]; q++) stop = test(g.items[q]); });
          if (stop) return true;
        }
      })) return true;
    }
    return found;
  }
  // Intern integer pairs in first-seen order. Each hash slot holds just a
  // one-based row number; the coordinate columns resolve collisions and
  // become the face graph's vertex arrays directly.
  function pairIndex(estimate) {
    let capacity = 16;
    while (capacity * 0.75 < Math.min(estimate, 65536)) capacity *= 2;
    let slots = new Uint32Array(capacity), mask = capacity - 1, size = 0;
    let X = new Int32Array(capacity * 0.75), Y = new Int32Array(X.length);
    function hash(x, y) {
      let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77);
      h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
      return h ^ (h >>> 15);
    }
    function grow() {
      const xs = new Int32Array(X.length * 2), ys = new Int32Array(Y.length * 2);
      xs.set(X); ys.set(Y); X = xs; Y = ys;
      slots = new Uint32Array(slots.length * 2); mask = slots.length - 1;
      for (let i = 0; i < size; i++) {
        let p = hash(X[i], Y[i]) & mask;
        while (slots[p]) p = (p + 1) & mask;
        slots[p] = i + 1;
      }
    }
    function id(x, y) {
      const h = hash(x, y);
      let p = h & mask;
      while (slots[p]) {
        const i = slots[p] - 1;
        if (X[i] === x && Y[i] === y) return i;
        p = (p + 1) & mask;
      }
      if (size === X.length) {
        grow(); p = h & mask;
        while (slots[p]) p = (p + 1) & mask;
      }
      X[size] = x; Y[size] = y; slots[p] = size + 1;
      return size++;
    }
    function finish() {
      slots = null;
      return [X.subarray(0, size), Y.subarray(0, size)];
    }
    return {id, finish};
  }
  function snapPixels(E, replay) {
    const {X1, Y1, X2, Y2} = E, n = X1.length;
    let pixels, hits = 0;
    const record = (x, y) => {
      if (!hits) {
        pixels = pairIndex(n);
        for (let i = 0; i < n; i++) { pixels.id(X1[i], Y1[i]); pixels.id(X2[i], Y2[i]); }
      }
      hits++; pixels.id(x, y);
    };
    if (replay) replay(record);
    else intersections(E, new Uint8Array(n).fill(1), (_edge, x, y) => record(x, y));
    if (!hits) return null;
    const [HX, HY] = pixels.finish();
    return {HX, HY, hits};
  }
  // Snap rounding (Hobby), for the inputs whose rounded crossings make new ones.
  function snapRound(E, stats, firstPixels) {
    for (let round = 0; round < 4; round++) {
      if (round) stats.passes = 12 + round;
      const {X1, Y1, X2, Y2} = E, n = X1.length, hot = round ? snapPixels(E) : firstPixels;
      firstPixels = null;
      if (!hot) return E;
      const {HX, HY, hits} = hot;
      const h = HX.length;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let q = 0; q < h; q++) { const x = HX[q], y = HY[q]; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      const W = maxX - minX + 1, H = maxY - minY + 1;
      let cs = Math.max(1, Math.sqrt(W * H / h) * 1.5); cs = Math.max(cs, W / 2048, H / 2048);
      const cols = Math.floor(W / cs) + 1, rows = Math.floor(H / cs) + 1, cells = cols * rows;
      const colOf = x => { const c = Math.floor((x - minX) / cs); return c < 0 ? 0 : c >= cols ? cols - 1 : c; }, rowOf = y => { const r = Math.floor((y - minY) / cs); return r < 0 ? 0 : r >= rows ? rows - 1 : r; };
      const start = new Int32Array(cells + 1);
      for (let q = 0; q < h; q++) start[rowOf(HY[q]) * cols + colOf(HX[q]) + 1]++;
      for (let c = 0; c < cells; c++) start[c + 1] += start[c];
      const items = new Int32Array(h), fill = start.slice(0, cells);
      for (let q = 0; q < h; q++) items[fill[rowOf(HY[q]) * cols + colOf(HX[q])]++] = q;
      const mark = new Int32Array(h).fill(-1), writer = edgeWriter(n + hits, E.C instanceof Uint8Array, E.S instanceof Int8Array), pts = [];
      for (let i = 0; i < n; i++) {
        const ax = X1[i], ay = Y1[i], bx = X2[i], by = Y2[i], vx = bx - ax, vy = by - ay;
        const lx = ax < bx ? ax : bx, hx = ax < bx ? bx : ax, ly = ay < by ? ay : by, hy = ay < by ? by : ay;
        pts.length = 0;
        for (let c = colOf(lx - 1), c1 = colOf(hx + 1); c <= c1; c++) {
          let ra, rb;
          if (vx === 0) { ra = rowOf(ly - 1); rb = rowOf(hy + 1); }
          else {
            const xa = Math.max(lx, minX + c * cs - 1), xb = Math.min(hx, minX + (c + 1) * cs + 1);
            if (xa > xb) continue;
            const ya = ay + (xa - ax) * vy / vx, yb = ay + (xb - ax) * vy / vx;
            ra = rowOf((ya < yb ? ya : yb) - 1); rb = rowOf((ya < yb ? yb : ya) + 1);
          }
          for (let r = ra; r <= rb; r++) {
            const cell = r * cols + c;
            for (let k = start[cell]; k < start[cell + 1]; k++) {
              const q = items[k]; if (mark[q] === i) continue; mark[q] = i;
              const px = HX[q], py = HY[q];
              if ((px === ax && py === ay) || (px === bx && py === by)) continue;
              const L = px - .5, B = py - .5;
              if (hx < L || lx > L + 1 || hy < B || ly > B + 1) continue;
              const s1 = orient(ax, ay, bx, by, L, B), s2 = orient(ax, ay, bx, by, L + 1, B), s3 = orient(ax, ay, bx, by, L + 1, B + 1), s4 = orient(ax, ay, bx, by, L, B + 1);
              const open = lx < L + 1 && hx > L && ly < B + 1 && hy > B && (s1 < 0 || s2 < 0 || s3 < 0 || s4 < 0) && (s1 > 0 || s2 > 0 || s3 > 0 || s4 > 0);
              if (!open && !(s1 === 0 && lx <= L && ly <= B)) continue;
              pts.push([(px - ax) * vx + (py - ay) * vy, px, py]);
            }
          }
        }
        pts.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);
        let px = ax, py = ay;
        const c = E.C[i], s = E.S[i], g = E.T[i];
        for (const [, x, y] of pts) { if (x === px && y === py) continue; writer.add(px, py, x, y, c, s, g); px = x; py = y; }
        if (px !== bx || py !== by) writer.add(px, py, bx, by, c, s, g);
      }
      E = writer.edges();
    }
    stats.passes = 16;
    if (intersections(E, new Uint8Array(E.X1.length).fill(1))) stats.unresolved = true;
    return E;
  }
  // Split at rounded crossings and T-junctions. If any finished fragments
  // still cross, route the original edges through the shared grid points.
  function planarize(E, stats) {
    const n = E.X1.length, heads = new Uint32Array(n), shift = 16, block = 1 << shift, mask = block - 1, chunks = [];
    let hits = 0;
    stats.passes = 1;
    if (!intersections(E, new Uint8Array(n).fill(1), (e, x, y) => {
      const id = hits++, chunk = id >>> shift, k = (id & mask) * 3;
      let data = chunks[chunk] ??= new Int32Array((chunk ? block : 128) * 3);
      if (k === data.length) {
        const expanded = new Int32Array(data.length * 2);
        expanded.set(data); chunks[chunk] = data = expanded;
      }
      data[k] = x; data[k + 1] = y; data[k + 2] = heads[e]; heads[e] = id + 1;
    })) return E;
    if (hits > 0xffffffff) throw new RangeError("Too many polygon intersections.");
    function splitEdge(i, emit) {
      const ax = E.X1[i], ay = E.Y1[i], bx = E.X2[i], by = E.Y2[i];
      if (!heads[i]) { emit(ax, ay, bx, by, 0, i); return; }
      const vx = bx - ax, vy = by - ay, len = vx * vx + vy * vy, pts = [];
      for (let id = heads[i]; id;) {
        const k = ((id - 1) & mask) * 3, data = chunks[(id - 1) >>> shift], x = data[k], y = data[k + 1];
        const t = (x - ax) * vx + (y - ay) * vy;
        if (t > 0 && t < len) pts.push([t, x, y, id]);
        id = data[k + 2] >>> 0;
      }
      pts.sort((p, q) => p[0] - q[0] || p[3] - q[3]);
      let px = ax, py = ay;
      for (const [, x, y] of pts) {
        if ((x === px && y === py) || (x === bx && y === by)) continue;
        emit(px, py, x, y, 1, i); px = x; py = y;
      }
      emit(px, py, bx, by, 1, i);
    }
    function completeSplit() {
      const writer = edgeWriter(n + hits, E.C instanceof Uint8Array, E.S instanceof Int8Array), dirty = new Uint8Array(n + hits);
      let written = 0;
      const emit = (ax, ay, bx, by, d, i) => {
        writer.add(ax, ay, bx, by, E.C[i], E.S[i], E.T[i]); dirty[written++] = d;
      };
      for (let i = 0; i < n; i++) splitEdge(i, emit);
      const edges = writer.edges();
      if (stats.witness) { intersections(edges, dirty.subarray(0, written), (e, x, y) => { stats.witness.push(e, x, y); }); stats.pieces = edges; return stats.witness.length ? null : edges; }
      return intersections(edges, dirty.subarray(0, written)) ? null : edges;
    }
    stats.passes = 2;
    const planar = completeSplit();
    if (planar) return planar;
    if (stats.witness) return E;
    const hot = snapPixels(E, visit => {
      for (let first = 0; first < hits; first += block) {
        const data = chunks[first >>> shift], end = Math.min(block, hits - first) * 3;
        for (let k = 0; k < end; k += 3) visit(data[k], data[k + 1]);
      }
    });
    chunks.length = 0;
    return snapRound(E, stats, hot);
  }
  // Coincident edges become one undirected edge carrying a winding change per
  // class. Its orientation is normalized so the start is the lower x (then y).
  function merge(E, K) {
    const n = E.X1.length, vertices = pairIndex(n), edges = pairIndex(n);
    let compact = Number.isInteger(K) && K > 0 && n * K >= 1048576 && Number.isSafeInteger(n * K) && n <= 0x7fffffff;
    if (compact) {
      const signLimit = Math.floor(0x7fffffff / n);
      for (let i = 0; i < n; i++) {
        const c = E.C[i], s = E.S[i];
        if (!Number.isInteger(c) || c < 0 || c >= K || !Number.isInteger(s) || Math.abs(s) > signLimit) { compact = false; break; }
      }
    }
    const rowOf = compact ? new Int32Array(n) : null;
    const T = [];
    /** @type {number[] | Int32Array} */
    let D = [];
    for (let i = 0; i < n; i++) {
      let ax = E.X1[i], ay = E.Y1[i], bx = E.X2[i], by = E.Y2[i], s = E.S[i];
      const reverse = ax > bx || (ax === bx && ay > by);
      if (reverse) { let t = ax; ax = bx; bx = t; t = ay; ay = by; by = t; s = -s; }
      const a = vertices.id(ax, ay), b = vertices.id(bx, by), k = edges.id(a, b);
      if (k === T.length) {
        T.push(E.T[i]);
        if (!rowOf) for (let c = 0; c < K; c++) D.push(0);
      } else if (T[k] !== E.T[i]) T[k] = -1;
      if (rowOf) rowOf[i] = reverse ? ~k : k;
      else D[k * K + E.C[i]] += s;
    }
    const [VX, VY] = vertices.finish(), [A, B] = edges.finish();
    if (rowOf) {
      D = new Int32Array(A.length * K);
      for (let i = 0; i < n; i++) {
        const k = rowOf[i], s = E.S[i];
        if (k < 0) D[(~k) * K + E.C[i]] -= s;
        else D[k * K + E.C[i]] += s;
      }
    }
    let m = 0; const keep = rowOf || [];
    for (let k = 0; k < A.length; k++) { let any = false; for (let c = 0; c < K; c++) if (D[k * K + c]) { any = true; break; } if (any) keep[m++] = k; }
    const finalD = rowOf && m === A.length ? D : new Int32Array(m * K);
    const out = {X1: new Int32Array(m), Y1: new Int32Array(m), X2: new Int32Array(m), Y2: new Int32Array(m), A: new Int32Array(m), B: new Int32Array(m), T: new Int32Array(m), D: finalD, K,
      VX, VY};
    for (let e = 0; e < m; e++) {
      const k = keep[e], a = A[k], b = B[k]; out.A[e] = a; out.B[e] = b; out.X1[e] = VX[a]; out.Y1[e] = VY[a]; out.X2[e] = VX[b]; out.Y2[e] = VY[b]; out.T[e] = T[k];
      if (finalD !== D) for (let c = 0; c < K; c++) finalD[e * K + c] = D[k * K + c];
    }
    return out;
  }
  // Winding numbers by an upward ray from an edge midpoint, using doubled
  // coordinates so the midpoint stays integral. Column buckets bound the scan.
  function rayCaster(M) {
    const {X1, Y1, X2, Y2, D, K} = M, m = X1.length;
    let minX = Infinity, maxX = -Infinity, nonVertical = 0;
    for (let e = 0; e < m; e++) { if (X1[e] < minX) minX = X1[e]; if (X2[e] > maxX) maxX = X2[e]; if (X1[e] !== X2[e]) nonVertical++; }
    const cols = Math.max(1, Math.min(8192, Math.ceil(nonVertical / 4))), bw = Math.max(1, (maxX - minX + 1) / cols);
    const colOf = x => { const c = Math.floor((x - minX) / bw); return c < 0 ? 0 : c >= cols ? cols - 1 : c; };
    const start = new Int32Array(cols + 1);
    for (let e = 0; e < m; e++) if (X1[e] !== X2[e]) for (let c = colOf(X1[e]), z = colOf(X2[e] - .5); c <= z; c++) start[c + 1]++;
    for (let c = 0; c < cols; c++) start[c + 1] += start[c];
    const items = new Int32Array(start[cols]), fill = start.slice(0, cols);
    for (let e = 0; e < m; e++) if (X1[e] !== X2[e]) for (let c = colOf(X1[e]), z = colOf(X2[e] - .5); c <= z; c++) items[fill[c]++] = e;
    return (e, W) => {
      const mx = X1[e] + X2[e], my = Y1[e] + Y2[e], col = colOf(mx / 2);
      W.fill(0);
      for (let q = start[col]; q < start[col + 1]; q++) {
        const f = items[q]; if (f === e) continue;
        const fx1 = X1[f], fx2 = X2[f];
        if (!(2 * fx1 <= mx && mx < 2 * fx2)) continue;
        const fy1 = Y1[f];
        if ((fx2 - fx1) * (my - 2 * fy1) - (Y2[f] - fy1) * (mx - 2 * fx1) < 0) { const o = f * K; for (let c = 0; c < K; c++) W[c] -= D[o + c]; }
      }
    };
  }
  function emit(out, M, e, forward) {
    if (forward) { out.X1.push(M.X1[e]); out.Y1.push(M.Y1[e]); out.X2.push(M.X2[e]); out.Y2.push(M.Y2[e]); }
    else { out.X1.push(M.X2[e]); out.Y1.push(M.Y2[e]); out.X2.push(M.X1[e]); out.Y2.push(M.Y1[e]); }
    out.T.push(M.T[e]);
  }
  // Reference classifier: one ray per edge. Used when the arrangement is not
  // planar (unresolved snapping) or the face walk is inconsistent.
  function classifyRays(M, inside) {
    const {X1, X2, D, K} = M, m = X1.length, out = {X1: [], Y1: [], X2: [], Y2: [], T: []};
    if (!m) return out;
    const ray = rayCaster(M), W = new Int32Array(K), L = new Int32Array(K), R = new Int32Array(K);
    for (let e = 0; e < m; e++) {
      ray(e, W); const o = e * K;
      if (X1[e] === X2[e]) { for (let c = 0; c < K; c++) { R[c] = W[c]; L[c] = W[c] + D[o + c]; } }
      else { for (let c = 0; c < K; c++) { L[c] = W[c]; R[c] = W[c] - D[o + c]; } }
      const fl = inside(L), fr = inside(R);
      if (fl !== fr) emit(out, M, e, fl);
    }
    return out;
  }
  // Face walk: half-edge 2e runs A->B, 2e+1 runs back. One ray per connected
  // component fixes the absolute winding; every other face follows by propagation.
  function classify(M, inside, stats = {}) {
    const {X1, Y1, X2, Y2, A, B, D, K, VX} = M, m = X1.length, nv = VX.length, out = {X1: [], Y1: [], X2: [], Y2: [], T: []};
    if (!m) return out;
    if (stats.unresolved) return classifyRays(M, inside);
    const start = new Int32Array(nv + 1);
    for (let e = 0; e < m; e++) { start[A[e] + 1]++; start[B[e] + 1]++; }
    for (let v = 0; v < nv; v++) start[v + 1] += start[v];
    const list = new Int32Array(2 * m), fill = start.slice(0, nv);
    for (let e = 0; e < m; e++) { list[fill[A[e]]++] = 2 * e; list[fill[B[e]]++] = 2 * e + 1; }
    const hx = h => { const e = h >> 1; return h & 1 ? X1[e] - X2[e] : X2[e] - X1[e]; }, hy = h => { const e = h >> 1; return h & 1 ? Y1[e] - Y2[e] : Y2[e] - Y1[e]; };
    const cmp = (a, b) => {
      const ax = hx(a), ay = hy(a), bx = hx(b), by = hy(b), ha = ay > 0 || (ay === 0 && ax > 0) ? 0 : 1, hb = by > 0 || (by === 0 && bx > 0) ? 0 : 1;
      if (ha !== hb) return ha - hb; const cr = ax * by - ay * bx; return cr > 0 ? -1 : cr < 0 ? 1 : 0;
    };
    const pos = new Int32Array(2 * m);
    for (let v = 0; v < nv; v++) {
      const s = start[v], t = start[v + 1];
      if (t - s > 2) { const sorted = Array.from(list.subarray(s, t)).sort(cmp); for (let j = 0; j < sorted.length; j++) list[s + j] = sorted[j]; }
      for (let j = s; j < t; j++) pos[list[j]] = j - s;
    }
    const nxt = new Int32Array(2 * m);
    for (let h = 0; h < 2 * m; h++) {
      const t = h ^ 1, e = t >> 1, v = t & 1 ? B[e] : A[e], s = start[v], d = start[v + 1] - s;
      nxt[h] = list[s + (pos[t] + d - 1) % d];
    }
    const face = new Int32Array(2 * m).fill(-1), first = [];
    for (let h = 0; h < 2 * m; h++) {
      if (face[h] >= 0) continue;
      const f = first.length; first.push(h);
      let g = h, guard = 0;
      do { face[g] = f; g = nxt[g]; if (++guard > 2 * m) return classifyRays(M, inside); } while (g !== h);
    }
    const F = first.length, FW = new Int32Array(F * K), known = new Uint8Array(F), queue = new Int32Array(F), W = new Int32Array(K);
    let ray = null, rays = 0;
    for (let f0 = 0; f0 < F; f0++) {
      if (known[f0]) continue;
      const h0 = first[f0], e0 = h0 >> 1, o0 = e0 * K;
      if (!ray) ray = rayCaster(M);
      ray(e0, W); rays++;
      const vertical = X1[e0] === X2[e0];
      for (let c = 0; c < K; c++) { const L = vertical ? W[c] + D[o0 + c] : W[c]; FW[f0 * K + c] = h0 & 1 ? L - D[o0 + c] : L; }
      known[f0] = 1; let qh = 0, qt = 0; queue[qt++] = f0;
      while (qh < qt) {
        const g = queue[qh++], gh = first[g]; let h = gh;
        do {
          const e = h >> 1, g2 = face[h ^ 1], o = e * K, sg = h & 1 ? 1 : -1;
          if (!known[g2]) { for (let c = 0; c < K; c++) FW[g2 * K + c] = FW[g * K + c] + sg * D[o + c]; known[g2] = 1; queue[qt++] = g2; }
          else for (let c = 0; c < K; c++) if (FW[g2 * K + c] !== FW[g * K + c] + sg * D[o + c]) { stats.faceFallback = true; return classifyRays(M, inside); }
          h = nxt[h];
        } while (h !== gh);
      }
    }
    stats.faces = F; stats.rays = rays;
    const fin = new Uint8Array(F);
    for (let f = 0; f < F; f++) { for (let c = 0; c < K; c++) W[c] = FW[f * K + c]; fin[f] = inside(W) ? 1 : 0; }
    for (let e = 0; e < m; e++) { const fl = fin[face[2 * e]], fr = fin[face[2 * e + 1]]; if (fl !== fr) emit(out, M, e, fl === 1); }
    return out;
  }
  // Drop repeated and collinear vertices. Edge tags follow: a merged edge
  // keeps a tag only when both halves carry it.
  function simplify(ring, tags) {
    let pts = ring, tg = tags, changed = true;
    while (changed && pts.length >= 6) {
      changed = false; const n = pts.length >> 1, out = [], ot = []; let lead = null;
      for (let i = 0; i < n; i++) {
        const p = (i + n - 1) % n, q = (i + 1) % n, ax = pts[2 * p], ay = pts[2 * p + 1], bx = pts[2 * i], by = pts[2 * i + 1], cx = pts[2 * q], cy = pts[2 * q + 1];
        if ((ax === bx && ay === by) || (orient(ax, ay, bx, by, cx, cy) === 0 && (bx - ax) * (cx - bx) + (by - ay) * (cy - by) >= 0)) {
          changed = true;
          if (ot.length) ot[ot.length - 1] = ot[ot.length - 1] === tg[i] ? tg[i] : -1; else lead = lead === null ? tg[i] : lead === tg[i] ? lead : -1;
          continue;
        }
        out.push(bx, by); ot.push(tg[i]);
      }
      if (lead !== null && ot.length) ot[ot.length - 1] = ot[ot.length - 1] === lead ? lead : -1;
      pts = out; tg = ot;
    }
    return pts.length >= 6 && area2(pts) !== 0 ? {ring: pts, tags: tg} : null;
  }
  // Link directed boundary edges (interior on the left) into rings.
  function trace(O, stats) {
    const {X1, Y1, X2, Y2, T} = O, m = X1.length, BIAS = 33554432, STRIDE = 67108864;
    const key = (x, y) => (x + BIAS) * STRIDE + (y + BIAS);
    const head = new Map(), next = new Int32Array(m).fill(-1), used = new Uint8Array(m), rings = [];
    for (let e = 0; e < m; e++) { const k = key(X1[e], Y1[e]), h = head.get(k); if (h !== undefined) next[e] = h; head.set(k, e); }
    const group = (rx, ry, ox, oy) => { const cr = rx * oy - ry * ox; if (cr < 0) return 0; if (cr === 0) return rx * ox + ry * oy < 0 ? 1 : 3; return 2; };
    for (let s = 0; s < m; s++) {
      if (used[s]) continue;
      const ring = [], tags = []; let e = s, ok = true, guard = 0;
      for (;;) {
        used[e] = 1; ring.push(X1[e], Y1[e]); tags.push(T ? T[e] : -1);
        const vx = X2[e], vy = Y2[e], first = head.get(key(vx, vy));
        if (first === undefined) { ok = false; break; }
        let best = first;
        if (next[first] !== -1) {
          const rx = X1[e] - vx, ry = Y1[e] - vy;
          let bg = 9, bx = 0, by = 0;
          for (let f = first; f !== -1; f = next[f]) {
            const ox = X2[f] - vx, oy = Y2[f] - vy, g = group(rx, ry, ox, oy);
            if (g < bg || (g === bg && (g === 0 || g === 2) && bx * oy - by * ox > 0)) { bg = g; bx = ox; by = oy; best = f; }
          }
        }
        if (best === s) break;
        if (used[best] || ++guard > m) { ok = false; break; }
        e = best;
      }
      if (!ok) { stats.brokenRings = (stats.brokenRings || 0) + 1; continue; }
      const clean = simplify(ring, tags);
      if (clean) rings.push(clean);
    }
    return rings;
  }
  function area2(r) {
    let s = 0; const n = r.length >> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) s += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1];
    return s;
  }
  // (of a ring, or of the ring in words [from, end) of an array)
  function boxOf(r, from = 0, end = r.length) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = from; i < end; i += 2) { const x = r[i], y = r[i + 1]; if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
    return [a, b, c, d];
  }
  // 1 inside, -1 outside, 0 on the boundary. Exact for integer input.
  function pointInRing(px, py, r) {
    let inside = false; const n = r.length >> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1];
      const cr = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
      if (cr === 0 && px >= Math.min(x1, x2) && px <= Math.max(x1, x2) && py >= Math.min(y1, y2) && py <= Math.max(y1, y2)) return 0;
      if ((y1 > py) !== (y2 > py) && (cr > 0) === (y2 > y1)) inside = !inside;
    }
    return inside ? 1 : -1;
  }
  function rayBands(r) {
    const n = r.length >> 1; let y0 = Infinity, y1 = -Infinity;
    for (let i = 1; i < r.length; i += 2) { const y = r[i]; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const B = Math.max(1, Math.min(4096, Math.ceil(Math.sqrt(n)))), h = Math.max(1, (y1 - y0 + 1) / B);
    const band = y => Math.min(B - 1, Math.max(0, Math.floor((y - y0) / h)));
    const start = new Int32Array(B + 1);
    for (let i = 0, j = n - 1; i < n; j = i++) { const a = r[2 * j + 1], b = r[2 * i + 1]; for (let q = band(Math.min(a, b)), e = band(Math.max(a, b)); q <= e; q++) start[q + 1]++; }
    for (let q = 0; q < B; q++) start[q + 1] += start[q];
    const items = new Int32Array(start[B]), at = start.slice(0, B);
    for (let i = 0, j = n - 1; i < n; j = i++) { const a = r[2 * j + 1], b = r[2 * i + 1]; for (let q = band(Math.min(a, b)), e = band(Math.max(a, b)); q <= e; q++) items[at[q]++] = i; }
    return {start, items, band, n};
  }
  function bandsOf(memo, r) {
    if (!memo || r.length < BAND_WORDS) return null;
    let g = memo.get(r);
    if (g === undefined) { memo.set(r, 1); return null; }
    if (g === 1) memo.set(r, g = rayBands(r));
    return g;
  }
  function pointInBands(G, px, py, r) {
    const {start, items, n} = G, q = G.band(py); let inside = false;
    for (let t = start[q]; t < start[q + 1]; t++) {
      const i = items[t], j = i ? i - 1 : n - 1, x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1];
      const cr = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
      if (cr === 0 && px >= Math.min(x1, x2) && px <= Math.max(x1, x2) && py >= Math.min(y1, y2) && py <= Math.max(y1, y2)) return 0;
      if ((y1 > py) !== (y2 > py) && (cr > 0) === (y2 > y1)) inside = !inside;
    }
    return inside ? 1 : -1;
  }
  const pointIn = (px, py, r, memo) => { const G = bandsOf(memo, r); return G ? pointInBands(G, px, py, r) : pointInRing(px, py, r); };
  // 3-way median-of-3 quickselect partitioning order[start..end) around `mid` by `keys`.
  function selectMid(order, keys, start, end, mid) {
    let lo = start, hi = end - 1;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      const a = keys[order[lo]], b = keys[order[m]], c = keys[order[hi]];
      const pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
      let lt = lo, i = lo, gt = hi;
      while (i <= gt) {
        const v = keys[order[i]];
        if (v < pivot) { const t = order[lt]; order[lt++] = order[i]; order[i++] = t; }
        else if (v > pivot) { const t = order[i]; order[i] = order[gt]; order[gt--] = t; }
        else i++;
      }
      if (mid < lt) hi = lt - 1;
      else if (mid > gt) lo = gt + 1;
      else return;
    }
  }
  // Median-split flat 2D BVH over outer rings (union box + [minA, maxA] per node), splitting on
  // the wider centroid axis (or area when centroids coincide) for O((O + H) log O) across all layouts.
  function outerTree(outers) {
    const LEAF = 8, n = outers.length;
    const order = new Int32Array(n), cx = new Float64Array(n), cy = new Float64Array(n), areas = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      const b = outers[i].box; cx[i] = b[0] + b[2]; cy[i] = b[1] + b[3]; areas[i] = outers[i].area;
    }
    const maxNodes = 4 * Math.ceil(n / LEAF) + 4;
    const x0 = new Float64Array(maxNodes), y0 = new Float64Array(maxNodes);
    const x1 = new Float64Array(maxNodes), y1 = new Float64Array(maxNodes);
    const minA = new Float64Array(maxNodes), maxA = new Float64Array(maxNodes);
    const left = new Int32Array(maxNodes), right = new Int32Array(maxNodes);
    let count = 0;
    function build(start, end) {
      let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity, loA = Infinity, hiA = 0;
      let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
      for (let k = start; k < end; k++) {
        const oi = order[k], o = outers[oi], b = o.box, x = cx[oi], y = cy[oi], a = o.area;
        if (b[0] < lx) lx = b[0]; if (b[1] < ly) ly = b[1]; if (b[2] > hx) hx = b[2]; if (b[3] > hy) hy = b[3];
        if (a < loA) loA = a; if (a > hiA) hiA = a;
        if (x < cx0) cx0 = x; if (x > cx1) cx1 = x; if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
      }
      const u = count++;
      x0[u] = lx; y0[u] = ly; x1[u] = hx; y1[u] = hy; minA[u] = loA; maxA[u] = hiA;
      if (end - start <= LEAF) { left[u] = ~start; right[u] = end; return u; }
      const mid = (start + end) >> 1;
      selectMid(order, cx1 > cx0 || cy1 > cy0 ? (cx1 - cx0 >= cy1 - cy0 ? cx : cy) : areas, start, end, mid);
      left[u] = build(start, mid);
      right[u] = build(mid, end);
      return u;
    }
    build(0, n);
    return {order, x0, y0, x1, y1, minA, maxA, left, right};
  }
  function islands(rings) {
    const outers = [], holes = [];
    for (const {ring: r, tags} of rings) { const a = area2(r) / 2, e = {ring: r, tags, area: Math.abs(a), box: boxOf(r)}; (a > 0 ? outers : holes).push(e); }
    for (const o of outers) o.holes = [];
    if (!outers.length || !holes.length) return outers;
    const {order, x0, y0, x1, y1, minA, maxA, left, right} = outerTree(outers);
    const memo = new Map(), stack = new Int32Array(64);
    for (const h of holes) {
      const hb = h.box;
      let best = null, bestIdx = Infinity, sp = 1;
      stack[0] = 0;
      while (sp) {
        const u = stack[--sp];
        if (!(maxA[u] > h.area && x0[u] <= hb[0] && y0[u] <= hb[1] && x1[u] >= hb[2] && y1[u] >= hb[3])
          || (best && minA[u] > best.area)) continue;
        const l = left[u];
        if (l >= 0) {
          const r = right[u];
          if (minA[l] <= minA[r]) { stack[sp++] = r; stack[sp++] = l; }
          else { stack[sp++] = l; stack[sp++] = r; }
          continue;
        }
        for (let k = ~l, end = right[u]; k < end; k++) {
          const oi = order[k], o = outers[oi];
          if (o.area <= h.area || !contains(o.box, hb) || (best && (o.area > best.area || (o.area === best.area && oi >= bestIdx)))) continue;
          let side = 0;
          for (let i = 0; i < h.ring.length && !side; i += 2) side = pointIn(h.ring[i], h.ring[i + 1], o.ring, memo);
          if (side >= 0) { best = o; bestIdx = oi; }
        }
      }
      if (best) best.holes.push(h);
    }
    return outers;
  }
  function plainRead(shape, out) {
    out.ring = shape.ring; out.o = 0; out.n = shape.ring.length >> 1; out.tags = shape.tags || null; out.t = 0;
  }
  function buildEdgeList(readShape, countOf) {
    const read = readShape || plainRead, count = countOf || (shape => shape.ring.length >> 1);
    const s = {ring: null, o: 0, n: 0, tags: null, t: 0};
    return function edgeList(input) {
      let capacity = 0, byteClasses = true, unitSigns = true;
      for (const shape of input) {
        const n = count(shape), {cls, sign} = shape;
        if (n < 3) continue;
        capacity += n;
        if (!Number.isInteger(cls) || cls < 0 || cls > 255) byteClasses = false;
        if (sign !== 1 && sign !== -1) unitSigns = false;
      }
      const writer = edgeWriter(capacity, byteClasses, unitSigns);
      for (const shape of input) {
        read(shape, s);
        const {ring, o, n, tags, t} = s;
        if (n < 3) continue;
        const {cls, sign} = shape;
        for (let i = 0; i < n; i++) {
          const j = i + 1 === n ? 0 : i + 1, ax = ring[o + 2 * i], ay = ring[o + 2 * i + 1], bx = ring[o + 2 * j], by = ring[o + 2 * j + 1];
          if (ax === bx && ay === by) continue;
          writer.add(ax, ay, bx, by, cls, sign, tags ? tags[t + i] : -1);
        }
      }
      s.ring = null; s.tags = null;
      return writer.edges();
    };
  }
  function makeCore(readShape, countOf) {
    const edgeList = buildEdgeList(readShape, countOf);
    function overlayRings(input, K, inside, stats) {
      let t = now(); const E = planarize(edgeList(input), stats);
      stats.edges = E.X1.length; stats.tPlanar = now() - t; t = now();
      const M = merge(E, K); stats.merged = M.X1.length; stats.tMerge = now() - t; t = now();
      const C = classify(M, inside, stats); stats.tClassify = now() - t; t = now();
      const rings = trace(C, stats); stats.tTrace = now() - t; t = now();
      return rings;
    }
    function overlayInt(input, K, inside, stats = {}) {
      const rings = overlayRings(input, K, inside, stats), t = now();
      const out = islands(rings); stats.tIslands = now() - t;
      return out;
    }
    return {orient, pairCrosses, edgeList, planarize, merge, classify, classifyRays, trace, simplify, area2, boxOf, pointInRing, rayBands, bandsOf, pointInBands, pointIn, contains, islands, overlayRings, overlayInt};
  }
  const PLAIN = makeCore();
  // Rings in model mm (arrays of [x,y] or flat arrays). Returns islands as
  // [{outline:[[x,y]...], holes:[[[x,y]...]...]}].
  function booleanMm(groups, predicate, resolution = 1e5, minResolution = 0) {
    const flat = r => Array.isArray(r[0]) ? r.flatMap(p => [+p[0], +p[1]]) : Array.from(r);
    const all = groups.map(g => g.map(flat));
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const g of all) for (const r of g) { const q = boxOf(r); a = Math.min(a, q[0]); b = Math.min(b, q[1]); c = Math.max(c, q[2]); d = Math.max(d, q[3]); }
    if (a === Infinity) return [];
    const ox = (a + c) / 2, oy = (b + d) / 2, S = Math.min(resolution, LIMIT / Math.max(1e-9, (c - a) / 2, (d - b) / 2));
    if (S < minResolution) throw new RangeError("Polygon extent exceeds the requested physical precision.");
    const input = [];
    all.forEach((g, cls) => g.forEach(r => {
      const ring = []; for (let i = 0; i < r.length; i += 2) ring.push(Math.round((r[i] - ox) * S), Math.round((r[i + 1] - oy) * S));
      if (ring.length >= 6) input.push({cls, ring, sign: 1});
    }));
    const back = r => { const out = []; for (let i = 0; i < r.length; i += 2) out.push([r[i] / S + ox, r[i + 1] / S + oy]); return out; };
    return PLAIN.overlayInt(input, groups.length, predicate).map(o => ({outline: back(o.ring), holes: o.holes.map(h => back(h.ring))}));
  }
  const union = rs => booleanMm([rs], w => w[0] !== 0);
  const difference = (a, b) => booleanMm([a, b], w => w[0] !== 0 && w[1] === 0);
  const intersection = (a, b) => booleanMm([a, b], w => w[0] !== 0 && w[1] !== 0);

  // Source text for workers built from PourCore.toString() (polygon-pour.js).
  const WORKER_FNS = [strictlyOn, edgeWriter, pairCrosses, intersections, pairIndex, snapPixels, snapRound, planarize,
    merge, rayCaster, emit, classifyRays, classify, simplify, trace, area2, boxOf, pointInRing, rayBands, bandsOf, pointInBands, selectMid, outerTree, islands, plainRead, buildEdgeList, makeCore];
  let cachedSource = null;
  function source() {
    return cachedSource ??= "globalThis.WafflePolygonOverlay={core:(()=>{\n" +
      "const now=()=>globalThis.performance?.now?.()??Date.now();\n" +
      "const orient=(ax,ay,bx,by,cx,cy)=>(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);\n" +
      "const BAND_WORDS=512;\n" +
      "const contains=(a,b)=>a[0]<=b[0]&&a[1]<=b[1]&&a[2]>=b[2]&&a[3]>=b[3];\n" +
      "const pointIn=(px,py,r,memo)=>{const G=bandsOf(memo,r);return G?pointInBands(G,px,py,r):pointInRing(px,py,r);};\n" +
      WORKER_FNS.map(fn => fn.toString()).join("\n") +
      "\nreturn makeCore;\n})()};\n";
  }

  return Object.freeze({boolean: booleanMm, union, difference, intersection, core: makeCore, source});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePolygonOverlay;
