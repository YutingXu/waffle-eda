"use strict";

globalThis.WaffleGeometry = (() => {
  // Blob workers embed this factory whole (the autorouter), so it closes over nothing outside itself.
  function create() {
    // Named length tolerances in millimetres, with the values their owners already use. Where two meet
    // (a curve flattened at one and joined at another), the caller decides; the table only names them.
    const tolerance = Object.freeze({
      chord: 1e-3, // land contour vertices touching (land-contours.js)
      curveChain: 1e-2, // consecutive curve edges joined into one path (board-shape-core.js CHAIN_TOL)
    });
    // The even-odd test of one edge: does the ray from (x, y) towards +x cross (ax, ay)-(bx, by)? The
    // half-open test in y counts a vertex on the ray once (Haines, Point in Polygon Strategies, Graphics
    // Gems IV, 1994). Callers choose their own boundary tolerance and how to combine outlines and holes.
    const crosses = (x, y, ax, ay, bx, by) => (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax;
    function inRingAt(x, y, ring) {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i], b = ring[j];
        if (crosses(x, y, a[0], a[1], b[0], b[1])) inside = !inside;
      }
      return inside;
    }
    function inRing(p, ring) {
      return inRingAt(p[0], p[1], ring);
    }
    // Keep packed router contours in place, without creating point arrays.
    function inFlatRing(x, y, ring) {
      let inside = false;
      for (let i = 0, n = ring.length >> 1, j = n - 1; i < n; j = i++) {
        if (crosses(x, y, ring[2 * i], ring[2 * i + 1], ring[2 * j], ring[2 * j + 1])) inside = !inside;
      }
      return inside;
    }
    const orientAt = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const orient = (a, b, c) => orientAt(a[0], a[1], b[0], b[1], c[0], c[1]);
    const opposite = (a, b) => (a > 0 && b < 0) || (a < 0 && b > 0);
    // A zero orientation is a touch or overlap, not a crossing.
    function strictCrossing(a, b, c, d) {
      return opposite(orient(c, d, a), orient(c, d, b)) && opposite(orient(a, b, c), orient(a, b, d));
    }
    // Every point-to-segment distance below is the norm of the residual x - t d, with x = p - a, d = b - a
    // and t the projection clamped to [0, 1] (Ericson, Real-Time Collision Detection, 2005, 5.1.2). The
    // residual is taken in segment-local coordinates rather than from the rebuilt point a + t d, so its
    // rounding scales with the segment, not with the board origin (Shewchuk, Lecture Notes on Geometric
    // Robustness, 2013: evaluate geometry relative to a nearby point). A point that lies on the segment's
    // line inside it is at 0 exactly: its cross product x × d is exactly 0 there (always, on an
    // axis-parallel track), while x - t d with a rounded t can miss 0 by an ulp.
    // (left in an array: a number kept in a variable of this scope would be a new object at each write)
    const rest = new Float64Array(2);
    function residual(px, py, ax, ay, bx, by) {
      const x = px - ax, y = py - ay, dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
      const t = l ? Math.max(0, Math.min(1, (x * dx + y * dy) / l)) : 0;
      const onLine = t > 0 && t < 1 && x * dy === y * dx;
      rest[0] = onLine ? 0 : x - t * dx;
      rest[1] = onLine ? 0 : y - t * dy;
      return t;
    }
    function pointSegmentDistanceSquared(px, py, ax, ay, bx, by) {
      residual(px, py, ax, ay, bx, by);
      return rest[0] * rest[0] + rest[1] * rest[1];
    }
    function pointSegmentDistance(p, a, b) {
      residual(p[0], p[1], a[0], a[1], b[0], b[1]);
      return Math.hypot(rest[0], rest[1]);
    }
    function projectPointOnSegment(p, a, b) {
      const t = residual(p[0], p[1], a[0], a[1], b[0], b[1]);
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    function segmentDistanceSquared(ax, ay, bx, by, cx, cy, dx, dy) {
      const a = orientAt(cx, cy, dx, dy, ax, ay), b = orientAt(cx, cy, dx, dy, bx, by);
      const c = orientAt(ax, ay, bx, by, cx, cy), d = orientAt(ax, ay, bx, by, dx, dy);
      if (opposite(a, b) && opposite(c, d)) return 0;
      const p = pointSegmentDistanceSquared;
      return Math.min(p(ax, ay, cx, cy, dx, dy), p(bx, by, cx, cy, dx, dy), p(cx, cy, ax, ay, bx, by), p(dx, dy, ax, ay, bx, by));
    }
    function segmentDistance(a, b, c, d) {
      if (strictCrossing(a, b, c, d)) return 0;
      return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d),
        pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b));
    }
    // Keep only the closest witness across the caller's segments. Ties retain the
    // first pair in endpoint order p, q, r, s. Only a winning projection needs a point.
    function closestSegments(p, q, r, s, best = null) {
      if (best?.d === 0) return best;
      const end = closestEnd(p[0], p[1], q[0], q[1], r[0], r[1], s[0], s[1], best ? best.d : Infinity, !best);
      if (!end) return best;
      const at = [nearest[1], nearest[2]];
      if (end === 5) return {d:0, pa:at, pb:at};
      return end < 3 ? {d:nearest[0], pa:end === 1 ? p : q, pb:at} : {d:nearest[0], pa:at, pb:end === 3 ? r : s};
    }
    // closestSegments on numbers, for a loop over many segments: it makes no object. Which end of p-q, r-s is
    // closest to the other segment (1 to 4), 5 where they cross, 0 when none is nearer than `below` (first: the
    // first end counts whatever its gap). nearest: that gap, then the point on the other segment (or the
    // crossing), until the next call.
    const nearest = new Float64Array(3);
    let closest = 0;
    function closestEnd(px, py, qx, qy, rx, ry, sx, sy, below, first = false) {
      const o1 = orientAt(px, py, qx, qy, rx, ry), o2 = orientAt(px, py, qx, qy, sx, sy);
      const o3 = orientAt(rx, ry, sx, sy, px, py), o4 = orientAt(rx, ry, sx, sy, qx, qy);
      if (opposite(o1, o2) && opposite(o3, o4)) {
        const t = o3 / (o3 - o4);
        nearest[0] = 0;
        nearest[1] = px + (qx - px) * t;
        nearest[2] = py + (qy - py) * t;
        return 5;
      }
      nearest[0] = below;
      closest = first ? -1 : 0;
      tryEnd(1, px, py, rx, ry, sx, sy);
      if (px !== qx || py !== qy) tryEnd(2, qx, qy, rx, ry, sx, sy);
      tryEnd(3, rx, ry, px, py, qx, qy);
      if (rx !== sx || ry !== sy) tryEnd(4, sx, sy, px, py, qx, qy);
      return closest;
    }
    function tryEnd(end, x, y, ax, ay, bx, by) {
      const t = residual(x, y, ax, ay, bx, by);
      if (closest >= 0 && (Math.abs(rest[0]) >= nearest[0] || Math.abs(rest[1]) >= nearest[0])) return;
      const d = Math.hypot(rest[0], rest[1]);
      // (a NaN gap never replaces a number)
      if (closest >= 0 && !(d < nearest[0])) return;
      nearest[0] = d;
      nearest[1] = ax + (bx - ax) * t;
      nearest[2] = ay + (by - ay) * t;
      closest = end;
    }
    const grow = (a, n) => {
      if (n <= a.length) return a;
      const b = new a.constructor(Math.max(n, 2 * a.length));
      b.set(a);
      return b;
    };
    // Whether a cell index (a Math.floor result: a whole number, an infinity or NaN) is within 2^53, where a
    // walk can step it by one. It compares rather than asking Number.isSafeInteger: once the code is hot,
    // JavaScriptCore's optimizing compiler (Safari, the macOS app) answers Number.isSafeInteger of a Math.floor
    // result with true for any x, 1e16, Infinity and NaN included (tests/maintenance/single-owner.py KIT08).
    const safeCell = c => Math.abs(c) <= Number.MAX_SAFE_INTEGER;
    // A uniform hash grid of integer ids over boxes: cell (floor(x / size), floor(y / size)) lists the
    // ids of the boxes covering it, in insertion order. Cells and lists live in typed arrays. Cells are
    // found by linear probing with backward-shift deletion (Knuth, TAOCP vol. 3, 6.4, Algorithm R), and
    // a creation-order chain lets a box over many empty cells test only the stored ones.
    function boxGrid(size) {
      let slots = new Int32Array(16), shift = 28, cells = 0, top = 0, free = -1, oldest = -1, newest = -1;
      let cellX = new Float64Array(8), cellY = new Float64Array(8), head = new Int32Array(8), tail = new Int32Array(8);
      let older = new Int32Array(8), newer = new Int32Array(8);
      let ids = new Int32Array(16), next = new Int32Array(16), nodes = 0, spare = -1;
      let stamp = new Int32Array(0), mark = 0, idTop = 0;
      const cell = v => Math.floor(v / size);
      // A cell walk steps by one, which never ends past 2^53 or at an infinite bound (a NaN bound walks no
      // cell). insert, remove and walk refuse such a range (WaffleSpatial coarsens until it is safe); query
      // then tests the stored cells instead. A safe range is still walked cell by cell, so the caller bounds
      // how many cells a box may cover (WaffleSpatial: 24; boxPairs sends a box over 4096 cells to its big list).
      const stalls = c => c === c && !safeCell(c);
      const walkable = (cx0, cy0, cx1, cy1) => safeCell(cx0) && safeCell(cy0) && safeCell(cx1) && safeCell(cy1);
      function bound(v) {
        const c = cell(v);
        if (stalls(c)) throw RangeError("boxGrid: a cell bound is past 2^53 or infinite");
        return c;
      }
      // Each coordinate is spread by its own odd multiplier (the MurmurHash3 fmix32 constants) before the
      // golden-ratio multiplicative hash takes the top bits (Knuth, TAOCP vol. 3, 6.4). x | 0 keeps the low
      // 32 bits, so cells 2^32 apart share a home slot; they stay distinct cells (lookup compares the whole
      // coordinate) and only probe further.
      function home(x, y) {
        const h = Math.imul(x | 0, 0x85ebca6b) ^ Math.imul(y | 0, 0xc2b2ae35);
        return Math.imul(h ^ h >>> 16, 0x9e3779b1) >>> shift;
      }
      function slotOf(x, y) {
        for (let s = home(x, y), mask = slots.length - 1; ; s = s + 1 & mask) {
          const c = slots[s] - 1;
          if (c < 0 || cellX[c] === x && cellY[c] === y) return s;
        }
      }
      function rehash(n) {
        slots = new Int32Array(n);
        shift = Math.clz32(n) + 1;
        for (let c = oldest; c >= 0; c = newer[c]) slots[slotOf(cellX[c], cellY[c])] = c + 1;
      }
      function addCell(x, y) {
        if (2 * (cells + 1) > slots.length) rehash(2 * slots.length);
        let c = free;
        if (c >= 0) free = newer[c];
        else {
          c = top++;
          if (top > cellX.length) [cellX, cellY, head, tail, older, newer] = [cellX, cellY, head, tail, older, newer].map(a => grow(a, top));
        }
        cellX[c] = x;
        cellY[c] = y;
        head[c] = tail[c] = newer[c] = -1;
        older[c] = newest;
        if (newest >= 0) newer[newest] = c;
        else oldest = c;
        newest = c;
        slots[slotOf(x, y)] = c + 1;
        cells++;
        return c;
      }
      function dropCell(s, c) {
        for (let j = s, mask = slots.length - 1; ; s = j) {
          slots[s] = 0;
          for (;;) {
            j = j + 1 & mask;
            const moved = slots[j] - 1;
            if (moved < 0) break;
            const k = home(cellX[moved], cellY[moved]);
            if (s <= j ? k <= s || k > j : k <= s && k > j) break;
          }
          if (!slots[j]) break;
          slots[s] = slots[j];
        }
        const o = older[c], n = newer[c];
        if (o >= 0) newer[o] = n;
        else oldest = n;
        if (n >= 0) older[n] = o;
        else newest = o;
        newer[c] = free;
        free = c;
        cells--;
      }
      function insert(id, x0, y0, x1, y1) {
        const cx0 = bound(x0), cy0 = bound(y0), cx1 = bound(x1), cy1 = bound(y1);
        if (id >= idTop) idTop = id + 1;
        for (let y = cy0; y <= cy1; y++) for (let x = cx0; x <= cx1; x++) {
          const s = slots[slotOf(x, y)], c = s ? s - 1 : addCell(x, y);
          let node = spare;
          if (node >= 0) spare = next[node];
          else {
            node = nodes++;
            ids = grow(ids, nodes);
            next = grow(next, nodes);
          }
          ids[node] = id;
          next[node] = -1;
          if (tail[c] >= 0) next[tail[c]] = node;
          else head[c] = node;
          tail[c] = node;
        }
      }
      // The box must be the one the id was inserted with.
      function remove(id, x0, y0, x1, y1) {
        const cx0 = bound(x0), cy0 = bound(y0), cx1 = bound(x1), cy1 = bound(y1);
        for (let y = cy0; y <= cy1; y++) for (let x = cx0; x <= cx1; x++) {
          const s = slotOf(x, y), c = slots[s] - 1;
          let prior = -1, node = c < 0 ? -1 : head[c];
          while (node >= 0 && ids[node] !== id) {
            prior = node;
            node = next[node];
          }
          if (node < 0) continue;
          if (prior >= 0) next[prior] = next[node];
          else head[c] = next[node];
          if (tail[c] === node) tail[c] = prior;
          next[node] = spare;
          spare = node;
          if (head[c] < 0) dropCell(s, c);
        }
      }
      function list(c, visit) {
        for (let node = head[c]; node >= 0; node = next[node]) if (visit(ids[node]) === true) return true;
        return false;
      }
      // Every id of every stored cell the box covers, rows then columns, repeats included. After each
      // stored cell, done() may stop the walk; so may visit() by returning true.
      function walk(x0, y0, x1, y1, visit, done) {
        const cx0 = bound(x0), cy0 = bound(y0), cx1 = bound(x1), cy1 = bound(y1);
        for (let y = cy0; y <= cy1; y++) for (let x = cx0; x <= cx1; x++) {
          const c = slots[slotOf(x, y)] - 1;
          if (c >= 0 && (list(c, visit) || done?.() === true)) return true;
        }
        return false;
      }
      // Each id stored in a cell the box covers, once.
      function query(x0, y0, x1, y1, visit, done) {
        stamp = grow(stamp, idTop);
        if (++mark === 0x7fffffff) {
          stamp.fill(0);
          mark = 1;
        }
        const now = mark, once = id => {
          if (stamp[id] === now) return;
          stamp[id] = now;
          return visit(id);
        };
        const cx0 = cell(x0), cy0 = cell(y0), cx1 = cell(x1), cy1 = cell(y1);
        if (walkable(cx0, cy0, cx1, cy1) && (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= 3 * cells) return walk(x0, y0, x1, y1, once, done);
        for (let c = oldest; c >= 0; c = newer[c]) {
          if (cellX[c] >= cx0 && cellX[c] <= cx1 && cellY[c] >= cy0 && cellY[c] <= cy1 && list(c, once)) return true;
        }
        return false;
      }
      // Empties the grid and keeps its arrays, at the cost of what it holds. The newest cell goes first: on the way to
      // a cell's slot are older cells alone (dropCell fills a hole with the first cell that may take it), so each is
      // still found when its turn comes.
      function clear() {
        for (let c = newest; c >= 0; c = older[c]) slots[slotOf(cellX[c], cellY[c])] = 0;
        cells = top = nodes = idTop = 0;
        free = oldest = newest = spare = -1;
      }
      return {insert, remove, walk, query, clear, get cells() { return cells; }};
    }
    // A closed path of edges that holes are joined to one by one. span(edge) is an edge's lowest and highest y.
    // level(y, visit) calls visit(edge, i) for each edge that may meet the level y, found by rows, so a hole need
    // not look at the whole path. split(i, parts) puts parts in the place of edge i, the first within its span.
    // after(i) is the next edge and its number, and edges() lists the path in order.
    function joinPath(outer, holes, span) {
      let lo = Infinity, hi = -Infinity, count = 0;
      for (const ring of [outer, ...holes]) for (const edge of ring) {
        const [a, b] = span(edge);
        lo = Math.min(lo, a); hi = Math.max(hi, b); count++;
      }
      const list = outer.slice(), next = list.map((_, i) => i + 1 < list.length ? i + 1 : 0), rows = boxGrid((hi - lo) / Math.sqrt(count) || 1);
      const place = i => { const [a, b] = span(list[i]); rows.insert(i, 0, a, 0, b); };
      for (const i of list.keys()) place(i);
      return {
        level(y, visit) { rows.query(0, y, 0, y, i => visit(list[i], i)); },
        after: i => [list[next[i]], next[i]],
        split(i, parts) {
          list[i] = parts[0];
          for (const part of parts.slice(1)) {
            next.push(next[i]);
            i = next[i] = list.push(part) - 1;
            place(i);
          }
        },
        edges() {
          const out = list.slice(0, 1);
          for (let i = next[0]; i; i = next[i]) out.push(list[i]);
          return out;
        }
      };
    }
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
    // Flat median-split 2D BVH over `n` finite boxes (ix0..iy1): O(N log N) build, strictly O(N)
    // memory, immune to clustering and extreme aspect ratios. `trackLeaf` adds parent/live/leafOf.
    function boxBvh(ix0, iy0, ix1, iy1, n, trackLeaf = false) {
      const LEAF = 8, order = new Int32Array(n), cx = new Float64Array(n), cy = new Float64Array(n);
      for (let i = 0; i < n; i++) { order[i] = i; cx[i] = ix0[i] + ix1[i]; cy[i] = iy0[i] + iy1[i]; }
      const maxN = 4 * Math.ceil(n / LEAF) + 4;
      const x0 = new Float64Array(maxN), y0 = new Float64Array(maxN), x1 = new Float64Array(maxN), y1 = new Float64Array(maxN);
      const left = new Int32Array(maxN), right = new Int32Array(maxN);
      const parent = trackLeaf ? new Int32Array(maxN).fill(-1) : null;
      const live = trackLeaf ? new Int32Array(maxN) : null;
      const leafOf = trackLeaf ? new Int32Array(n) : null;
      let count = 0;
      function build(start, end, p) {
        let lx = Infinity, ly = Infinity, hx = -Infinity, hy = -Infinity;
        let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
        for (let k = start; k < end; k++) {
          const i = order[k], x = cx[i], y = cy[i];
          if (ix0[i] < lx) lx = ix0[i]; if (iy0[i] < ly) ly = iy0[i];
          if (ix1[i] > hx) hx = ix1[i]; if (iy1[i] > hy) hy = iy1[i];
          if (x < cx0) cx0 = x; if (x > cx1) cx1 = x; if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
        }
        const u = count++;
        x0[u] = lx; y0[u] = ly; x1[u] = hx; y1[u] = hy;
        if (trackLeaf) { parent[u] = p; live[u] = end - start; }
        if (end - start <= LEAF) {
          left[u] = ~start; right[u] = end;
          if (trackLeaf) for (let k = start; k < end; k++) leafOf[order[k]] = u;
          return u;
        }
        const mid = (start + end) >> 1;
        if (cx1 > cx0 || cy1 > cy0) selectMid(order, cx1 - cx0 >= cy1 - cy0 ? cx : cy, start, end, mid);
        left[u] = build(start, mid, u);
        right[u] = build(mid, end, u);
        return u;
      }
      build(0, n, -1);
      return {order, x0, y0, x1, y1, left, right, parent, live, leafOf};
    }
    // How far a closed outline crosses itself, or 0: the most by which the ends of two crossing edges pass each other.
    // Edges that only touch do not count.
    function selfCrossing(ring) {
      const n = ring.length, x = ring.map(p => p[0]), y = ring.map(p => p[1]);
      let length = 0;
      for (let i = 0, j = n - 1; i < n; j = i++) length += Math.max(Math.abs(x[i] - x[j]), Math.abs(y[i] - y[j]));
      if (n < 4 || !(length > 0 && length < Infinity)) return 0;
      const past = (a, b, c) => Math.abs(orient(a, b, c)) / Math.hypot(b[0] - a[0], b[1] - a[1]);
      let depth = 0;
      const meet = (i, j, k) => {
        const a = ring[j], b = ring[i], c = ring[(k || n) - 1], d = ring[k];
        if (strictCrossing(a, b, c, d)) depth = Math.max(depth, Math.min(past(a, b, c), past(a, b, d), past(c, d, a), past(c, d, b)));
      };
      if (n <= 64) {
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const left = Math.min(x[i], x[j]), low = Math.min(y[i], y[j]), right = Math.max(x[i], x[j]), high = Math.max(y[i], y[j]);
          for (let k = 0, m = n - 1; k < i; m = k++)
            if (Math.min(x[k], x[m]) <= right && Math.max(x[k], x[m]) >= left && Math.min(y[k], y[m]) <= high && Math.max(y[k], y[m]) >= low) meet(i, j, k);
        }
        return depth;
      }
      const ex0 = new Float64Array(n), ey0 = new Float64Array(n), ex1 = new Float64Array(n), ey1 = new Float64Array(n);
      for (let i = 0, j = n - 1; i < n; j = i++) {
        ex0[i] = x[i] < x[j] ? x[i] : x[j]; ex1[i] = x[i] < x[j] ? x[j] : x[i];
        ey0[i] = y[i] < y[j] ? y[i] : y[j]; ey1[i] = y[i] < y[j] ? y[j] : y[i];
      }
      const {order, x0, y0, x1, y1, left, right} = boxBvh(ex0, ey0, ex1, ey1, n);
      const stack = new Int32Array(64);
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax0 = ex0[i], ay0 = ey0[i], ax1 = ex1[i], ay1 = ey1[i];
        let sp = 1; stack[0] = 0;
        while (sp) {
          const u = stack[--sp];
          if (x1[u] < ax0 || x0[u] > ax1 || y1[u] < ay0 || y0[u] > ay1) continue;
          const l = left[u];
          if (l >= 0) { stack[sp++] = right[u]; stack[sp++] = l; continue; }
          for (let t = ~l, end = right[u]; t < end; t++) {
            const k = order[t];
            if (k < i && ex1[k] >= ax0 && ex0[k] <= ax1 && ey1[k] >= ay0 && ey0[k] <= ay1) meet(i, j, k);
          }
        }
      }
      return depth;
    }
    // The broad phase of the DRC (rules.js pairs(), with its twin engine/src/pairs.rs): visit(i, j) for
    // each pair of boxes (x0, y0, x1, y1 at 4 i) within reach, in the order those visit them while their
    // cell keys stay exact (below 2^53). A box over more than 4096 cells, or whose reach has a cell bound
    // past 2^53, meets every other box directly.
    function boxPairs(boxes, size, reach, visit) {
      const n = boxes.length >> 2, grid = boxGrid(size), big = [], isBig = new Uint8Array(n), stamp = new Int32Array(n).fill(-1);
      const cell = v => Math.floor(v / size);
      const stalls = v => {
        const c = cell(v);
        return c === c && !safeCell(c);
      };
      const near = (i, j) => !(boxes[4 * j] - boxes[4 * i + 2] > reach || boxes[4 * i] - boxes[4 * j + 2] > reach ||
        boxes[4 * j + 1] - boxes[4 * i + 3] > reach || boxes[4 * i + 1] - boxes[4 * j + 3] > reach);
      for (let i = 0; i < n; i++) {
        const x0 = boxes[4 * i], y0 = boxes[4 * i + 1], x1 = boxes[4 * i + 2], y1 = boxes[4 * i + 3];
        const far = stalls(x0 - reach) || stalls(y0 - reach) || stalls(x1 + reach) || stalls(y1 + reach);
        if (far || (cell(x1) - cell(x0) + 1) * (cell(y1) - cell(y0) + 1) > 4096) {
          big.push(i);
          isBig[i] = 1;
        } else grid.insert(i, x0, y0, x1, y1);
      }
      let count = 0, i = 0;
      const later = j => {
        if (j <= i || stamp[j] === i) return;
        stamp[j] = i;
        if (!near(i, j)) return;
        count++;
        visit(i, j);
      };
      for (; i < n; i++) {
        if (!isBig[i]) grid.walk(boxes[4 * i] - reach, boxes[4 * i + 1] - reach, boxes[4 * i + 2] + reach, boxes[4 * i + 3] + reach, later);
      }
      for (const b of big) for (let j = 0; j < n; j++) {
        if (j === b || isBig[j] && j < b || !near(b, j)) continue;
        count++;
        visit(b, j);
      }
      return count;
    }
    // Disjoint sets over 0..n-1, grown by add(): union by size, the larger (or the first) root stays the
    // root, and path halving (Tarjan and van Leeuwen, Worst-case analysis of set union algorithms, 1984).
    function unionFind(n = 0) {
      let parent = new Int32Array(Math.max(16, n)), size = new Int32Array(parent.length), count = 0;
      function add() {
        parent = grow(parent, count + 1);
        size = grow(size, count + 1);
        parent[count] = count;
        size[count] = 1;
        return count++;
      }
      while (count < n) add();
      function find(i) {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]];
        return i;
      }
      function union(a, b) {
        a = find(a);
        b = find(b);
        if (a === b) return false;
        if (size[a] < size[b]) [a, b] = [b, a];
        parent[b] = a;
        size[a] += size[b];
        return true;
      }
      return {add, find, union, get size() { return count; }};
    }
    // The same sets over arbitrary keys. root() of a key never joined is the key itself.
    function keyedUnionFind() {
      const index = new Map(), keys = [], sets = unionFind();
      const id = key => {
        let i = index.get(key);
        if (i === undefined) {
          index.set(key, i = sets.add());
          keys.push(key);
        }
        return i;
      };
      return {
        root: key => index.has(key) ? keys[sets.find(index.get(key))] : key,
        join: (a, b) => sets.union(id(a), id(b)),
      };
    }
    // FNV-1a over the UTF-16 units of a string, or over an array of 32-bit integers (Fowler, Noll and Vo;
    // IETF draft-eastlake-fnv). Pass a result back as h to continue it.
    function fnv1a(v, h = 0x811c9dc5) {
      if (typeof v === "string") for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v.charCodeAt(i), 16777619);
      else for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v[i], 16777619);
      return h >>> 0;
    }
    // FNV-1a and djb2 (h * 33 ^ c, Bernstein) over the UTF-16 units: the two lanes as unsigned 32-bit
    // integers. Waiver signatures and Altium export ids are made from them, so they must not change.
    function fnvDjb2(s) {
      let a = 0x811c9dc5, b = 5381;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b, 33) ^ c;
      }
      return [a >>> 0, b >>> 0];
    }
    // A 64-bit text key in base 36: FNV-1a and a multiplicative lane, "a.b". Callers that key a cache by
    // the text's digest add the length. It is not persisted.
    function textDigest(s) {
      let a = 0x811c9dc5, b = 0x9747b28c;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b ^ c, 0x5bd1e995);
      }
      return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
    }
    return {tolerance, crosses, inRing, inRingAt, inFlatRing, orientAt, orient, strictCrossing, pointSegmentDistanceSquared,
      pointSegmentDistance, projectPointOnSegment, segmentDistanceSquared, segmentDistance, closestSegments, closestEnd, nearest, safeCell, selectMid, boxBvh, boxGrid, joinPath, boxPairs, selfCrossing,
      unionFind, keyedUnionFind, fnv1a, fnvDjb2, textDigest};
  }
  // The STEP export worker embeds only the independent placement operations.
  function createAffine3D() {
    const point = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];
    const direction = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2], M[1] * p[0] + M[5] * p[1] + M[9] * p[2], M[2] * p[0] + M[6] * p[1] + M[10] * p[2]];
    // Transform an axis-aligned bound by the same affine placement as the body.
    function bounds(M, b) {
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let c = 0; c < 8; c++) {
        const p = point(M, [b[c & 1 ? 3 : 0], b[c & 2 ? 4 : 1], b[c & 4 ? 5 : 2]]);
        for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], p[k]); box[k + 3] = Math.max(box[k + 3], p[k]); }
      }
      return box;
    }
    // A pose: scaled (a number each way, or none), turned about X, then Y, then Z (degrees), then moved. matrix is all of it
    // and rigid all but the scale; origin, axis and refDir are its place, Z and X. scale: only when it is not 1.
    function pose(offset = [0, 0, 0], rotation = [0, 0, 0], scale = null) {
      const [a, b, c] = rotation.map(v => (+v || 0) * (Math.PI / 180)), ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
      // R = Rz(c) Ry(b) Rx(a)
      const R = [[cc * cb, cc * sb * sa - sc * ca, cc * sb * ca + sc * sa], [sc * cb, sc * sb * sa + cc * ca, sc * sb * ca - cc * sa], [-sb, cb * sa, cb * ca]];
      const origin = offset.map(v => +v || 0), axis = [R[0][2], R[1][2], R[2][2]], ref = [R[0][0], R[1][0], R[2][0]];
      const y = [axis[1] * ref[2] - axis[2] * ref[1], axis[2] * ref[0] - axis[0] * ref[2], axis[0] * ref[1] - axis[1] * ref[0]];
      const rigid = [ref[0], ref[1], ref[2], 0, y[0], y[1], y[2], 0, axis[0], axis[1], axis[2], 0, origin[0], origin[1], origin[2], 1];
      const by = [0, 1, 2].map(k => { const s = +(Array.isArray(scale) ? scale[k] : scale); return s > 0 && Number.isFinite(s) ? s : 1; });
      if (by.every(s => Math.abs(s - 1) <= 1e-9)) return {origin, axis, refDir: ref, matrix: rigid, rigid};
      return {origin, axis, refDir: ref, matrix: rigid.map((v, i) => i < 12 ? v * by[i >> 2] : v), rigid, scale: by};
    }
    // The angles of pose() that give a rigid matrix.
    function angles(M) {
      const deg = v => Math.round(v * 180 / Math.PI * 1e9) / 1e9 + 0, level = Math.abs(M[2]) > 1 - 1e-12;
      return level ? [deg(Math.atan2(-M[9], M[5])), M[2] < 0 ? 90 : -90, 0] : [deg(Math.atan2(M[6], M[10])), deg(Math.asin(-M[2])), deg(Math.atan2(M[1], M[0]))];
    }
    return {point, direction, bounds, pose, angles};
  }
  const base = create();
  function simplifyPolyline(pts, eps = 1e-9) {
    if (!Array.isArray(pts)) return [];
    const out = [];
    for (const p of pts) {
      if (out.length && Math.abs(p[0] - out[out.length - 1][0]) < eps && Math.abs(p[1] - out[out.length - 1][1]) < eps) continue;
      while (out.length >= 2) {
        const a = out[out.length - 2], b = out[out.length - 1];
        const ux = b[0] - a[0], uy = b[1] - a[1], vx = p[0] - b[0], vy = p[1] - b[1];
        const c = ux * vy - uy * vx, s = Math.hypot(ux, uy) * Math.hypot(vx, vy);
        if (Math.abs(c) <= eps * s + 1e-14) out.pop(); else break;
      }
      out.push(p);
    }
    if (out.length === 1 && pts.length > 1) out.push(pts[pts.length - 1]);
    return out;
  }
  // The convex hull of points, without points on its sides (Andrew's monotone chain, 1979). Fewer than three points are returned as they are.
  function convexHull(points) {
    const p = points.map(q => [q[0], q[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]), lo = [], up = [];
    if (p.length < 3) return p;
    for (const q of p) { while (lo.length >= 2 && base.orient(lo.at(-2), lo.at(-1), q) <= 0) lo.pop(); lo.push(q); }
    for (const q of p.reverse()) { while (up.length >= 2 && base.orient(up.at(-2), up.at(-1), q) <= 0) up.pop(); up.push(q); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }
  // The pieces of a polyline left when the given spans of its length are removed (pieces shorter than 1 µm drop).
  function cutOpen(points, spans) {
    const lengths = [0];
    for (let k = 1; k < points.length; k++) lengths.push(lengths[k - 1] + Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]));
    const total = lengths.at(-1), merged = [];
    for (const [a, b] of spans.map(([a, b]) => [Math.max(0, a), Math.min(total, b)]).sort((x, y) => x[0] - y[0]))
      if (merged.length && a <= merged.at(-1)[1]) merged.at(-1)[1] = Math.max(merged.at(-1)[1], b); else merged.push([a, b]);
    let cur = 1, mid = 0;
    const pointAt = s => {
      while (cur < lengths.length - 1 && lengths[cur] < s) cur++;
      const a = points[cur - 1], b = points[cur], f = (s - lengths[cur - 1]) / ((lengths[cur] - lengths[cur - 1]) || 1);
      return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
    };
    const keep = [], from = [0, ...merged.map(m => m[1])], to = [...merged.map(m => m[0]), total];
    for (let k = 0; k < from.length; k++) if (to[k] - from[k] > 1e-3) {
      const piece = [pointAt(from[k])];
      while (mid < points.length && lengths[mid] <= from[k]) mid++;
      while (mid < points.length && lengths[mid] < to[k]) piece.push(points[mid++]);
      piece.push(pointAt(to[k]));
      keep.push(piece);
    }
    return keep;
  }
  function polylineLength(pts) {
    let s = 0;
    for (let i = 1; i < (pts?.length || 0); i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return s;
  }
  // How far apart two polylines are; from limit on, limit, which is found sooner.
  function polylineDistance(A, B, limit = Infinity) {
    if (!A || !B || A.length < 2 || B.length < 2) return Infinity;
    let best2 = limit * limit, best = limit;
    const na = A.length - 1, nb = B.length - 1;
    if (limit > 0 && na >= 16 && nb >= 16) {
      // Build BVH on the shorter polyline (S) and query each segment of the longer (L): O((L + S) log S).
      const S = na <= nb ? A : B, L = na <= nb ? B : A, ns = S.length - 1, nl = L.length - 1;
      const sx0 = new Float64Array(ns), sy0 = new Float64Array(ns), sx1 = new Float64Array(ns), sy1 = new Float64Array(ns);
      let ok = true;
      for (let i = 0; i < ns; i++) {
        const p = S[i], q = S[i + 1], px = p[0], py = p[1], qx = q[0], qy = q[1];
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(qx) || !Number.isFinite(qy)) { ok = false; break; }
        sx0[i] = px < qx ? px : qx; sx1[i] = px < qx ? qx : px;
        sy0[i] = py < qy ? py : qy; sy1[i] = py < qy ? qy : py;
      }
      if (ok) for (let i = 0; i <= nl; i++) if (!Number.isFinite(L[i][0]) || !Number.isFinite(L[i][1])) { ok = false; break; }
      if (ok) {
        const {order, x0, y0, x1, y1, left, right} = base.boxBvh(sx0, sy0, sx1, sy1, ns);
        const stack = new Int32Array(64), sdist = new Float64Array(64);
        const boxDist2 = (ax0, ay0, ax1, ay1, u) => {
          const dx = x0[u] > ax1 ? x0[u] - ax1 : ax0 > x1[u] ? ax0 - x1[u] : 0;
          const dy = y0[u] > ay1 ? y0[u] - ay1 : ay0 > y1[u] ? ay0 - y1[u] : 0;
          return dx * dx + dy * dy;
        };
        for (let i = 0; i < nl; i++) {
          const a0 = L[i], a1 = L[i + 1];
          const ax0 = a0[0] < a1[0] ? a0[0] : a1[0], ax1 = a0[0] < a1[0] ? a1[0] : a0[0];
          const ay0 = a0[1] < a1[1] ? a0[1] : a1[1], ay1 = a0[1] < a1[1] ? a1[1] : a0[1];
          const d0 = boxDist2(ax0, ay0, ax1, ay1, 0);
          if (d0 > best2) continue;
          let sp = 1; stack[0] = 0; sdist[0] = d0;
          while (sp) {
            const u = stack[--sp], d = sdist[sp];
            if (d > best2) continue;
            const l = left[u];
            if (l < 0) {
              for (let t = ~l, end = right[u]; t < end; t++) {
                const j = order[t];
                const dx = sx0[j] > ax1 ? sx0[j] - ax1 : ax0 > sx1[j] ? ax0 - sx1[j] : 0;
                const dy = sy0[j] > ay1 ? sy0[j] - ay1 : ay0 > sy1[j] ? ay0 - sy1[j] : 0;
                if (dx * dx + dy * dy > best2) continue;
                const b0 = S[j], b1 = S[j + 1];
                const d2 = base.segmentDistanceSquared(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]);
                if (d2 < best2) { best2 = d2; if (d2 === 0) return 0; best = Math.sqrt(d2); }
              }
              continue;
            }
            const r = right[u], dl = boxDist2(ax0, ay0, ax1, ay1, l), dr = boxDist2(ax0, ay0, ax1, ay1, r);
            if (dl <= dr) {
              if (dr <= best2) { stack[sp] = r; sdist[sp++] = dr; }
              if (dl <= best2) { stack[sp] = l; sdist[sp++] = dl; }
            } else {
              if (dl <= best2) { stack[sp] = l; sdist[sp++] = dl; }
              if (dr <= best2) { stack[sp] = r; sdist[sp++] = dr; }
            }
          }
        }
        return best;
      }
    }
    for (let i = 1; i < A.length; i++) {
      const a0 = A[i - 1], a1 = A[i];
      const ax0 = a0[0] < a1[0] ? a0[0] : a1[0], ax1 = a0[0] < a1[0] ? a1[0] : a0[0];
      const ay0 = a0[1] < a1[1] ? a0[1] : a1[1], ay1 = a0[1] < a1[1] ? a1[1] : a0[1];
      for (let j = 1; j < B.length; j++) {
        const b0 = B[j - 1], b1 = B[j];
        if (best < Infinity) {
          const bx0 = b0[0] < b1[0] ? b0[0] : b1[0], bx1 = b0[0] < b1[0] ? b1[0] : b0[0];
          if (bx0 > ax1 + best || bx1 < ax0 - best) continue;
          const by0 = b0[1] < b1[1] ? b0[1] : b1[1], by1 = b0[1] < b1[1] ? b1[1] : b0[1];
          if (by0 > ay1 + best || by1 < ay0 - best) continue;
        }
        const d2 = base.segmentDistanceSquared(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]);
        if (d2 < best2) {
          best2 = d2;
          if (d2 === 0) return 0;
          best = Math.sqrt(d2);
        }
      }
    }
    return best;
  }
  // ------------------------------------------------------------------ poured copper near a check
  const flatRingBox = xy => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k + 1 < xy.length; k += 2) { x0 = Math.min(x0, xy[k]); y0 = Math.min(y0, xy[k + 1]); x1 = Math.max(x1, xy[k]); y1 = Math.max(y1, xy[k + 1]); }
    return [x0, y0, x1, y1];
  };
  const unionBox = boxes => {
    const u = [Infinity, Infinity, -Infinity, -Infinity];
    for (const b of boxes) { u[0] = Math.min(u[0], b[0]); u[1] = Math.min(u[1], b[1]); u[2] = Math.max(u[2], b[2]); u[3] = Math.max(u[3], b[3]); }
    return u;
  };
  // A stretch of a region's rings: their bounds (box) and each one's (boxes: four numbers a ring), the first one's
  // first vertex, how many vertices they have, and read(), which gives the rings.
  function ringPart(read) {
    const rings = read(), boxes = rings.map(flatRingBox);
    return {box: unionBox(boxes), boxes: Float64Array.from(boxes.flat()), first: [rings[0][0], rings[0][1]], count: rings.reduce((n, xy) => n + (xy.length >> 1), 0), read};
  }
  // The part of each run poured copper is held as (pcb-pours.js, `pours` here). A run never changes and is shared by
  // every region with the same rings in a row, so a refill leaves only the runs it changed to be read. Its rings are
  // decoded on each read, and only the pour module's budget keeps them.
  const RUN_PARTS = new WeakMap();
  function runPart(pours, run) {
    let part = RUN_PARTS.get(run);
    if (!part) {
      const alone = pours.fromRuns({count: run.n}, [run.id], null, () => run);
      RUN_PARTS.set(run, part = ringPart(() => { const rings = pours.contours(alone); pours.release([alone], []); return rings; }));
    }
    return part;
  }
  /**
   * A poured region for a check near it, which decodes only the copper it reaches: {outline, first, count, box, where, each}.
   * outline: the bounds of its outline (the first ring); first: that ring's first vertex; count: its vertices; box: the
   * bounds of all rings; where(hits, always): the rings, in order, whose bounds hits(x0, y0, x1, y1) holds for (as it
   * then must for any bounds around those), and the outline in any case with `always`; each(hits): where(hits) ring by ring,
   * with null for one whose bounds do not meet, for a caller that stops between them. (A region held as text is one part,
   * decoded at once.) pours: the pour module (WafflePCBPours).
   */
  function pouredCopper(pours, region) {
    const copper = pours.copperOf(region), read = [];
    const parts = copper ? pours.copperRuns(copper).map(run => runPart(pours, run)) : [ringPart(() => pours.contours(region))];
    const where = (hits, always = false) => {
      const out = [];
      parts.forEach(({box, boxes: b, read: decode}, j) => {
        if (!(always && !j) && !hits(...box)) return;
        for (let k = 0; 4 * k < b.length; k++)
          if (always && !j && !k || hits(b[4 * k], b[4 * k + 1], b[4 * k + 2], b[4 * k + 3])) out.push((read[j] ??= decode())[k]);
      });
      return out;
    };
    function* each(hits) {
      for (const [j, {box, boxes: b, read: decode}] of parts.entries()) {
        if (hits(...box)) for (let k = 0; 4 * k < b.length; k++) yield hits(b[4 * k], b[4 * k + 1], b[4 * k + 2], b[4 * k + 3]) ? (read[j] ??= decode())[k] : null;
      }
    }
    return {outline: [...parts[0].boxes.subarray(0, 4)], first: parts[0].first, count: parts.reduce((n, p) => n + p.count, 0), box: unionBox(parts.map(p => p.box)), where, each};
  }
  // Exact clockwise-to-counterclockwise [0, 360) decimal angle string (nanodegree snap when exact).
  function ccwAngle(clockwise) {
    const value = Number(clockwise || 0);
    if (!Number.isFinite(value)) throw Error("Invalid decimal quantity.");
    if (Number.isInteger(value)) {
      const signed = -value % 360;
      return String(signed < 0 ? signed + 360 : signed || 0);
    }
    const formatFraction = (n, d) => {
      const turn = 360n * d;
      let rem = ((n % turn) + turn) % turn;
      const whole = rem / d;
      rem %= d;
      let digits = "";
      while (rem && digits.length < 2058) { rem *= 10n; digits += String(rem / d); rem %= d; }
      return rem ? null : String(whole) + (digits ? "." + digits : "");
    };
    const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(String(-value));
    if (!m) throw Error("Invalid decimal quantity.");
    const frac = m[3] ?? m[4] ?? "", rawDigits = ((m[2] || "") + frac).replace(/^0+/, "") || "0";
    const shift = Number(m[5] || 0) - frac.length, neg = m[1] === "-" && rawDigits !== "0";
    const num = BigInt(rawDigits) * (neg ? -1n : 1n), den = shift < 0 ? 10n ** BigInt(-shift) : 1n;
    const NDEG = 1000000000n, TURN = 360000000000n;
    const scaled = num * NDEG;
    let q = scaled / den;
    const rem = scaled % den, twice = (rem < 0n ? -rem : rem) * 2n;
    if (twice > den || twice === den && (q < 0n ? -q : q) % 2n === 1n) q += scaled < 0n ? -1n : 1n;
    const wrapped = ((q % TURN) + TURN) % TURN;
    const deg = Number(wrapped) / 1e9;
    if (value === (360 - deg) % 360 || value === -deg) return formatFraction(wrapped, NDEG);
    return formatFraction(num, den);
  }
  // Pure 2D circle and circular-arc fitting helpers.
  const round6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const roundPoint6 = p => [round6(p[0]), round6(p[1])];
  const circleInRange = (c, r) => r > 0 && r < 1e8 && c.every(v => Math.abs(v) < 1e8);
  function circle3Local(a, b, c) {
    const bx = b[0] - a[0], by = b[1] - a[1], cx = c[0] - a[0], cy = c[1] - a[1];
    const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy, d = 2 * (bx * cy - by * cx);
    if (Math.abs(d) <= 1e-14 * Math.max(b2, c2)) return null;
    const ux = (cy * b2 - by * c2) / d, uy = (bx * c2 - cx * b2) / d, r = Math.hypot(ux, uy);
    if (!Number.isFinite(ux) || !Number.isFinite(uy) || !(r > 0)) return null;
    return {ux, uy, c: [a[0] + ux, a[1] + uy], r};
  }
  function circle3(a, b, c) {
    const k = circle3Local(a, b, c);
    return k && {c: k.c, r: k.r};
  }
  function through3(a, m, b) {
    const k = circle3Local(a, m, b);
    if (!k) return null;
    const ang = p => Math.atan2((p[1] - a[1]) - k.uy, (p[0] - a[0]) - k.ux) * 180 / Math.PI, n = x => ((x % 360) + 360) % 360;
    const s = ang(a), e = ang(b), ccw = n(ang(m) - s) < n(e - s);
    return {c: k.c, r: k.r, start: s, end: e, sweep: ccw ? n(e - s) || 360 : -(n(s - e) || 360)};
  }
  function arcFrom3(a, m, b) {
    const k = through3(a, m, b);
    if (!k || !circleInRange(k.c, k.r)) return null;
    return {kind: /** @type {"arc"} */ ("arc"), c: k.c, r: k.r, start: -k.start, end: -k.end, ccw: k.sweep < 0};
  }
  function chordCircle(a, b, angle) {
    const chord = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!angle || !(chord > 0) || !(Math.abs(angle) < 360)) return null;
    const r = chord / 2 / Math.sin(Math.abs(angle) * Math.PI / 360), h = Math.sqrt(Math.max(0, r * r - chord * chord / 4)) * Math.sign(angle) * (Math.abs(angle) > 180 ? -1 : 1);
    const c = [(a[0] + b[0]) / 2 - (b[1] - a[1]) / chord * h, (a[1] + b[1]) / 2 + (b[0] - a[0]) / chord * h];
    return circleInRange(c, r) ? {c, r, start: Math.atan2(a[1] - c[1], a[0] - c[0]) * 180 / Math.PI} : null;
  }
  function arcFromChord(a, b, angle) {
    const k = chordCircle([a[0], -a[1]], [b[0], -b[1]], angle);
    return k && {kind: /** @type {"arc"} */ ("arc"), c: [k.c[0], -k.c[1]], r: k.r, start: k.start, end: k.start + angle, ccw: angle > 0};
  }
  // Outward (e > 0) or inward offset of a simple polygon with mitred corners; null when a shrink inverts it.
  function offsetPoly(pts, e) {
    const n = pts.length;
    if (n < 3) return null;
    const area = q => { let s = 0; for (let i = 0; i < n; i++) { const a = q[i], b = q[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
    const a0 = area(pts), sign = a0 > 0 ? 1 : -1, normals = [];
    for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; normals.push([sign * dy / l, -sign * dx / l]); }
    const out = pts.map((p, i) => { const n1 = normals[(i + n - 1) % n], n2 = normals[i], k = Math.max(.2, 1 + n1[0] * n2[0] + n1[1] * n2[1]); return [p[0] + (n1[0] + n2[0]) * e / k, p[1] + (n1[1] + n2[1]) * e / k]; });
    const a1 = area(out);
    return Math.sign(a1) === Math.sign(a0) && Math.abs(a1) > 1e-9 ? out : null;
  }
  const equalXY = (a, b) => a[0] === b[0] && a[1] === b[1], sameRef = (a, b) => a === b;
  const turnAtA = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  // Native GPU coverage uses exact zero in its prior edge-relative turn.
  const turnAtB = (a, b, c) => (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
  // Keep input vertices and winding order stable. Electrical checks require
  // full coverage. Paint recovers slit contours, including touching bridges.
  function triangulateRing(points, area, mode) {
    const paint = mode === "paint", requireCoverage = mode === "complete";
    const sameCorner = paint ? equalXY : sameRef;
    if (paint && points.length > 3 && equalXY(points[0], points.at(-1))) points = points.slice(0, -1);
    const n = points.length;
    if (n < 3) return requireCoverage ? null : [];
    if (area === undefined) {
      area = 0;
      for (let i = 0; i < n; i++) {
        const a = points[i], b = points[(i + 1) % n];
        area += a[0] * b[1] - b[0] * a[1];
      }
    }
    const turn = paint ? turnAtB : turnAtA;
    const reverse = paint ? area < 0 : !(area > 0), tolerance = paint ? 0 : 1e-12;
    const pts = new Array(n), xs = new Float64Array(n), ys = new Float64Array(n);
    const prev = new Int32Array(n), next = new Int32Array(n), alive = new Uint8Array(n);
    let finite = true;
    for (let i = 0; i < n; i++) {
      const p = points[reverse ? n - 1 - i : i];
      pts[i] = p; xs[i] = p[0]; ys[i] = p[1];
      prev[i] = i ? i - 1 : n - 1; next[i] = i + 1 < n ? i + 1 : 0; alive[i] = 1;
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) finite = false;
    }
    // Median-split 2D BVH with per-node live counts keeps ear clipping O(N log N) even on dense
    // clustered BGA / slit-bridged pours inside a large board while checking the exact remaining vertices.
    const bvh = n > 32 && finite ? base.boxBvh(xs, ys, xs, ys, n, true) : null;
    const stack = bvh ? new Int32Array(64) : null;
    const dropVert = k => {
      alive[k] = 0;
      if (bvh) for (let u = bvh.leafOf[k]; u >= 0; u = bvh.parent[u]) bvh.live[u]--;
    };
    const triangles = [];
    let covered = 0, remaining = n, cur = 0, scanned = 0, flat = -1, convex = -1;
    while (remaining > 3) {
      const pi = prev[cur], ni = next[cur];
      const a = pts[pi], b = pts[cur], c = pts[ni], winding = turn(a, b, c);
      let cut = false;
      if (winding <= tolerance) {
        if (paint && winding === 0 && flat < 0) flat = cur;
      } else {
        if (convex < 0) convex = cur;
        const ax = xs[pi], ay = ys[pi], bx = xs[cur], by = ys[cur], cx = xs[ni], cy = ys[ni];
        const x0 = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
        const x1 = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
        const y0 = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
        const y1 = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
        let occupied = false;
        if (bvh) {
          const {order, x0: bx0, y0: by0, x1: bx1, y1: by1, left, right, live} = bvh;
          let sp = 1; stack[0] = 0;
          while (sp) {
            const u = stack[--sp];
            if (!live[u] || bx1[u] < x0 || bx0[u] > x1 || by1[u] < y0 || by0[u] > y1) continue;
            const l = left[u];
            if (l >= 0) { stack[sp++] = right[u]; stack[sp++] = l; continue; }
            for (let t = ~l, end = right[u]; t < end; t++) {
              const k = order[t];
              if (!alive[k] || k === pi || k === cur || k === ni) continue;
              const px = xs[k], py = ys[k];
              if (px < x0 || px > x1 || py < y0 || py > y1) continue;
              const p = pts[k];
              if (!sameCorner(p, a) && !sameCorner(p, b) && !sameCorner(p, c) &&
                  turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0) {
                occupied = true; break;
              }
            }
            if (occupied) break;
          }
        } else {
          for (let k = next[ni]; k !== pi; k = next[k]) {
            const px = xs[k], py = ys[k];
            if (px < x0 || px > x1 || py < y0 || py > y1) continue;
            const p = pts[k];
            if (!sameCorner(p, a) && !sameCorner(p, b) && !sameCorner(p, c) &&
                turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0) {
              occupied = true; break;
            }
          }
        }
        if (!occupied) {
          triangles.push([a, b, c]);
          if (requireCoverage) covered += winding;
          next[pi] = ni; prev[ni] = pi; dropVert(cur); remaining--;
          cur = pi; scanned = 0; flat = -1; convex = -1; cut = true;
        }
      }
      if (!cut) {
        cur = ni; scanned++;
        if (scanned >= remaining) {
          // Paint drops a flat corner or cuts the first convex one if every ear is blocked.
          const pick = paint ? (flat >= 0 ? flat : convex) : -1;
          if (pick < 0) return requireCoverage ? null : triangles;
          const ppi = prev[pick], pni = next[pick];
          if (pick !== flat) triangles.push([pts[ppi], pts[pick], pts[pni]]);
          next[ppi] = pni; prev[pni] = ppi; dropVert(pick); remaining--;
          cur = ppi; scanned = 0; flat = -1; convex = -1;
        }
      }
    }
    const last = [pts[cur], pts[next[cur]], pts[next[next[cur]]]];
    triangles.push(last);
    if (requireCoverage && !(Math.abs(covered + Math.abs(turn(...last)) - Math.abs(area)) <= 1e-9 + 1e-6 * Math.abs(area))) return null;
    return triangles;
  }
  // Merge along shared edges, trying the last eight pieces.
  function mergeConvex(triangles, isConvex) {
    const pieces = [];
    next: for (const t of triangles) {
      for (let k = pieces.length - 1; k >= 0 && k >= pieces.length - 8; k--) {
        const piece = pieces[k];
        for (let i = 0; i < piece.length; i++) {
          const a = piece[i], b = piece[(i + 1) % piece.length];
          for (let j = 0; j < 3; j++) if (t[j] === b && t[(j + 1) % 3] === a) {
            const merged = [...piece.slice(0, i + 1), t[(j + 2) % 3], ...piece.slice(i + 1)];
            if (isConvex(merged)) { pieces[k] = merged; continue next; }
            break;
          }
        }
      }
      pieces.push(t.slice());
    }
    return pieces;
  }
  // Pure 2D transforms, circular-arc helpers, polyline cleaning, and orthogonal wire/meander geometry.
  const rad = a => a * Math.PI / 180;
  const ptKey = p => p.map(n => Math.round(n * 10000)).join(","), samePt = (a, b) => ptKey(a) === ptKey(b);
  const xyOk = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const ptOk = p => Array.isArray(p) && p.length === 2 && p.every(xyOk);
  const validPathArc = s => s?.kind === "arc" && ptOk(s.c) && xyOk(s.r) && s.r > 0 && xyOk(s.start) && xyOk(s.end) && typeof s.ccw === "boolean";
  function rotate(p, a) { const c = Math.cos(rad(a)), s = Math.sin(rad(a)); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; }
  function world(p, item) { const q = rotate(item.mirror ? [-p[0], p[1]] : p, item.angle || 0); return [q[0] + item.x, q[1] + item.y]; }
  function placement(item, paint = false) {
    const angle = rad(item.angle || 0), c = Math.cos(angle), s = Math.sin(angle), {x: X, y: Y} = item, mirror = !!item.mirror;
    const at = paint
      ? mirror ? ([x, y]) => [X - x * c - y * s, Y - x * s + y * c] : ([x, y]) => [X + x * c - y * s, Y + x * s + y * c]
      : ([x, y]) => { const u = mirror ? -x : x; return [u * c - y * s + X, u * s + y * c + Y]; };
    return {angle, at, mirror};
  }
  function drillCore(pad, center, angle, mirror = false) {
    const half = (pad.slotLength - pad.drill) / 2;
    if (!(half > 0)) return [center];
    const [x, y] = rotate([half, 0], angle + (mirror ? -(pad.slotAngle || 0) : (pad.slotAngle || 0)));
    return [[center[0] - x, center[1] - y], [center[0] + x, center[1] + y]];
  }
  function arcSweep(s) {
    const d = (s.ccw ? s.end - s.start : s.start - s.end) % 360;
    return (s.ccw ? 1 : -1) * (d === 0 ? 360 : d < 0 ? d + 360 : d);
  }
  function arcPoint(s, angle) { const a = rad(angle); return [s.c[0] + s.r * Math.cos(a), s.c[1] - s.r * Math.sin(a)]; }
  const wrapDegrees = a => ((Math.round(a * 1e9) % 360e9 + 360e9) % 360e9) / 1e9;
  function fileArc(s) {
    const start = wrapDegrees(s.start), sweep = Math.round(arcSweep(s) * 1e9) / 1e9;
    return {...s, c: s.c.map(round6), r: round6(s.r), start, end: wrapDegrees(start + sweep), ccw: sweep > 0};
  }
  function transformArc(s, place, rotation = 0, mirrorX = false) {
    const ang = a => (mirrorX ? 180 - a : a) - rotation;
    return {...s, c: place(s.c), start: ang(s.start), end: ang(s.end), ccw: mirrorX ? !s.ccw : s.ccw};
  }
  function pathArc(item) {
    const s = item.arc; if (!validPathArc(s)) return null;
    const {points} = item; if (!points || points.length < 2) return null; // read last: a packed row makes its points at each read
    const a = rad(s.start), step = rad(-arcSweep(s) / (points.length - 1));
    const co = Math.cos(step), si = Math.sin(step), tol = 2e-6 + Math.max(Math.abs(s.c[0]), Math.abs(s.c[1]), s.r) * 1e-11;
    let x = s.r * Math.cos(a), y = -s.r * Math.sin(a);
    for (const p of points) {
      if (Math.abs(s.c[0] + x - p[0]) > tol || Math.abs(s.c[1] + y - p[1]) > tol) return null;
      const nx = co * x - si * y; y = si * x + co * y; x = nx;
    }
    return s;
  }
  function pathLength(item) {
    const g = pathArc(item);
    if (g) return g.r * Math.abs(rad(arcSweep(g)));
    const pts = item.points || [];
    let len = polylineLength(pts);
    if (item.closed && pts.length > 1) len += Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]);
    return len;
  }
  function pathBetween(a, b, pcb = false) {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.min(Math.abs(dx), Math.abs(dy));
    const corner = pcb ? [a[0] + Math.sign(dx) * len, a[1] + Math.sign(dy) * len] : [b[0], a[1]];
    return [a, corner, b].filter((p, i, arr) => !i || !samePt(p, arr[i - 1])).map(p => [...p]);
  }
  function bounds(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) if (Number.isFinite(x) && Number.isFinite(y)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }
  function validOutline(pts) {
    if (!Array.isArray(pts) || pts.length < 3) return false;
    let sum = 0; for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; sum += a[0] * b[1] - a[1] * b[0]; }
    return Math.abs(sum) > 1e-9;
  }
  const WIRE_EPS = 0.00011;
  const onSpan = (p, a, b) => (a[1] === b[1] ? Math.abs(p[1] - a[1]) < WIRE_EPS : a[0] !== b[0] || Math.abs(p[0] - a[0]) < WIRE_EPS) && base.pointSegmentDistance(p, a, b) < WIRE_EPS;
  function wireVertices(points) {
    const len = points ? points.length : 0;
    if (len <= 2) return points || [];
    const near = (a, b) => Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(a[1] - b[1]) < 1e-4;
    let out = null, prev = points[0];
    for (let i = 1; i < len - 1; i++) {
      const p = points[i];
      if (near(p, prev)) { out ??= points.slice(0, i); continue; }
      let next = points[i + 1];
      if (near(p, next)) {
        next = null; for (let j = i + 2; j < len; j++) if (!near(p, points[j])) { next = points[j]; break; }
        if (!next) { out ??= points.slice(0, i); continue; }
      }
      const ax = p[0] - prev[0], ay = p[1] - prev[1], bx = next[0] - p[0], by = next[1] - p[1];
      if (ax * bx + ay * by > 0) {
        const cross = Math.abs(ax * by - ay * bx);
        if (cross <= 1e-6 * (Math.abs(ax) + Math.abs(ay)) * (Math.abs(bx) + Math.abs(by))) {
          const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by), lc = Math.hypot(next[0] - prev[0], next[1] - prev[1]);
          if (la > 0 && lb > 0 && lc > 0 && cross <= 1e-6 * la * lb && cross / lc < WIRE_EPS * 0.5) { out ??= points.slice(0, i); continue; }
        }
      }
      if (out) out.push(p); prev = p;
    }
    const last = points[len - 1];
    if (!out) return near(last, prev) && len > 2 ? points.slice(0, len - 1) : points;
    if (!near(last, out[out.length - 1]) || out.length === 1) out.push(last);
    return out;
  }
  function stretchStop(anchors, end, next) {
    let closest = next, dist = Math.hypot(next[0] - end[0], next[1] - end[1]);
    for (const at of anchors) {
      if (samePt(at, end) || base.pointSegmentDistance(at, end, next) >= WIRE_EPS) continue;
      const d = Math.hypot(at[0] - end[0], at[1] - end[1]);
      if (d < dist) { closest = at; dist = d; }
    }
    return closest;
  }
  function wirePathAt(basePts, anchors, start, end, turn) {
    const a = basePts[0], b = basePts.at(-1), moveStart = !samePt(a, start), moveEnd = !samePt(b, end);
    if (!moveStart && !moveEnd) return basePts;
    const first = stretchStop(anchors, a, basePts[1]), last = stretchStop(anchors, b, basePts.at(-2));
    const pts = [], add = p => { if (!pts.length || !samePt(pts.at(-1), p)) pts.push(p); };
    const elbow = (p, q, target, stop) => Math.abs(p[1] - q[1]) < .0001 ? [stop[0], target[1]] : [target[0], stop[1]];
    function lead(p, q, target, stop) {
      const bend = elbow(p, q, target, stop);
      const crosses = c => turn.pins.some(pin => (onSpan(pin, target, c) || onSpan(pin, c, stop)) && !samePt(pin, start) && !samePt(pin, end) && !samePt(pin, stop));
      if (!turn || !crosses(bend)) return [bend];
      const other = bend[0] === stop[0] ? [target[0], stop[1]] : [stop[0], target[1]];
      if (!samePt(bend, stop)) return [crosses(other) ? bend : other];
      const across = Math.abs(p[1] - q[1]) < .0001 ? 1 : 0, off = Math.sign(stop[1 - across] - p[1 - across]) * turn.step;
      const dep = target.slice(), arr = stop.slice(); dep[across] += off; arr[across] += off;
      return [dep, arr];
    }
    add(moveStart ? start : a);
    if (basePts.length === 2 && moveStart && moveEnd) {
      if (first !== b || last !== a) { add(elbow(a, b, start, first)); add(first); add(last); add(elbow(b, a, end, last)); }
      else if (!samePt([start[0] - a[0], start[1] - a[1]], [end[0] - b[0], end[1] - b[1]])) {
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; add(elbow(a, b, start, mid)); add(elbow(b, a, end, mid));
      }
    } else {
      if (moveStart) { lead(a, basePts[1], start, first).forEach(add); add(first); }
      basePts.slice(1, -1).forEach(add);
      if (moveEnd) { add(last); lead(b, basePts.at(-2), end, last).reverse().forEach(add); }
    }
    add(moveEnd ? end : b);
    if (pts.length === 1) pts.push(pts[0]);
    return pts;
  }
  function clearOfWires(points, wires) {
    const trim = path => {
      for (let on = true; on && path.length > 1;) {
        const [a, b] = path, len = Math.hypot(b[0] - a[0], b[1] - a[1]), [ux, uy] = len ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : [0, 0];
        let reach = 0;
        for (const {points: q} of wires) for (let n = 1; n < q.length; n++) {
          const [s, t] = [q[n - 1], q[n]].map(([x, y]) => ({along: (x - a[0]) * ux + (y - a[1]) * uy, off: Math.abs((x - a[0]) * uy - (y - a[1]) * ux)}));
          if (s.off < WIRE_EPS && t.off < WIRE_EPS && Math.min(s.along, t.along) < WIRE_EPS) reach = Math.max(reach, s.along, t.along);
        }
        on = !len || reach > WIRE_EPS;
        if (reach > len - WIRE_EPS) path = path.slice(1);
        else if (on) path = [[a[0] + ux * reach, a[1] + uy * reach].map(v => +v.toFixed(6)), ...path.slice(1)];
      }
      return path.length > 1 ? path : [];
    };
    return trim(trim(points.slice()).reverse()).reverse();
  }
  const nearPt = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= 1e-4;
  function meanderLine(pts, a, b, from, to) {
    if (pts.some(p => nearPt(p, a)) && pts.some(p => nearPt(p, b))) return [a, b];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!(L > 1e-6)) return null;
    const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, along = p => (p[0] - a[0]) * ux + (p[1] - a[1]) * uy;
    const on = pts.map((p, i) => ({p, i, t: along(p)})).filter(({p}) => Math.abs((p[0] - a[0]) * uy - (p[1] - a[1]) * ux) <= 1e-4);
    const [w0, w1] = [along(from), along(to)].sort((x, y) => x - y);
    const bumps = on.flatMap((q, k) => { const r = on[k + 1], mid = r && (q.t + r.t) / 2; return r && r.i > q.i + 1 && mid >= w0 && mid <= w1 ? [k] : []; });
    if (!bumps.length) return null;
    let lo = bumps[0], hi = bumps.at(-1) + 1;
    const way = Math.sign(on[hi].t - on[lo].t), straight = k => on[k] && on[k + 1] && on[k + 1].i === on[k].i + 1 && Math.sign(on[k + 1].t - on[k].t) === way;
    if (!way) return null;
    while (straight(lo - 1)) lo--; while (straight(hi)) hi++;
    const ends = [on[lo].p, on[hi].p];
    return way < 0 ? ends.reverse() : ends;
  }
  function chainLine(items, a, b, from, to, whole) {
    const long = items.filter(i => i.points.some(p => !nearPt(p, i.points[0]))), tips = long.flatMap(i => [i.points[0], i.points.at(-1)]);
    const free = tips.filter((p, k) => !tips.some((q, j) => j !== k && nearPt(p, q)));
    if ([a, b].every(end => tips.some(p => nearPt(p, end))) || !free.length) return {line: [a, b], kept: items};
    const rest = [...long], pts = [free[0]], runs = [];
    while (rest.length) {
      const end = pts.at(-1), k = rest.findIndex(i => nearPt(i.points[0], end) || nearPt(i.points.at(-1), end));
      if (k < 0) return null;
      const [item] = rest.splice(k, 1), path = nearPt(item.points[0], end) ? item.points : [...item.points].reverse(), lo = pts.length - 1;
      pts.push(...path.slice(1)); runs.push({item, lo, hi: pts.length - 1});
    }
    const line = meanderLine(pts, a, b, from, to), [lo, hi] = line ? line.map(p => pts.findIndex(q => nearPt(p, q))).sort((x, y) => x - y) : [];
    if (line && runs.some(r => r.lo === lo) && runs.some(r => r.hi === hi)) {
      const on = new Set(runs.filter(r => r.lo >= lo && r.hi <= hi).map(r => r.item)), there = pts.slice(lo, hi + 1);
      return {line, kept: items.filter(i => on.has(i) || !long.includes(i) && there.some(p => nearPt(p, i.points[0])))};
    }
    const ends = [pts[0], pts.at(-1)], far = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (far(ends[0], a) + far(ends[1], b) > far(ends[0], b) + far(ends[1], a)) ends.reverse();
    return whole && !nearPt(...ends) ? {line: ends, kept: items} : null;
  }
  return {...base, simplifyPolyline, convexHull, polylineLength, cutOpen, polylineDistance, pouredCopper, ccwAngle, circle3, through3, arcFrom3, chordCircle, arcFromChord, offsetPoly, triangulateRing, mergeConvex, rad, rotate, world, placement, drillCore, arcSweep, arcPoint, wrapDegrees, fileArc, transformArc, pathArc, pathLength, validPathArc, pathBetween, bounds, validOutline, wireVertices, stretchStop, wirePathAt, clearOfWires, meanderLine, chainLine, create, createAffine3D, affine3D: createAffine3D()};
})();

if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleGeometry;
