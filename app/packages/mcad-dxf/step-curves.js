"use strict";
// Splines, conics and swept surfaces for the STEP reader (step-import.js).
globalThis.WaffleSTEPCurves = (() => {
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
  // A conic of ISO 10303-42 in the frame f: at(t) and the parameter of a point on it, of(p). turn: its period, 0 for one
  // that does not close; step(a, b): the parameter step that keeps chords between a and b within tol.
  function conic(type, f, r1, r2, tol) {
    const put = (a, b) => [f.o[0] + f.x[0] * a + f.y[0] * b, f.o[1] + f.x[1] * a + f.y[1] * b, f.o[2] + f.x[2] * a + f.y[2] * b];
    const on = (p, v) => (p[0] - f.o[0]) * v[0] + (p[1] - f.o[1]) * v[1] + (p[2] - f.o[2]) * v[2], open = {lo: -Infinity, hi: Infinity, turn: 0, n: 64};
    if (type === "PARABOLA") return {...open, at: t => put(r1 * t * t, 2 * r1 * t), of: p => on(p, f.y) / (2 * r1), step: () => 2 * Math.sqrt(tol / r1)};
    if (type === "HYPERBOLA") return {...open, at: t => put(r1 * Math.cosh(t), r2 * Math.sinh(t)), of: p => Math.asinh(on(p, f.y) / r2),
      step: (a, b) => Math.sqrt(8 * tol / (Math.hypot(r1, r2) * Math.cosh(Math.max(Math.abs(a), Math.abs(b)))))};
    const r = Math.max(r1, r2), step = Math.min(r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI / 4, Math.PI / 8);
    return {at: t => put(r1 * Math.cos(t), r2 * Math.sin(t)), of: p => Math.atan2(on(p, f.y) / r2, on(p, f.x) / r1), step: () => step, lo: 0, hi: 2 * Math.PI, turn: 2 * Math.PI, n: Math.ceil(2 * Math.PI / step)};
  }
  // The surface a curve makes when it moves along the unit vector z, or, with o, turns about the axis z through o: in the
  // form of surface() in step-import.js, so x runs along the curve and y the way it moves, or x round the axis and y along
  // the curve. curve: {at(t), lo, hi, turn, n: the steps that show its shape}; points: of the face, which tell what part of an
  // endless curve is needed, and which side of the axis one is on that crosses it. Null when they do not lie on a surface.
  function swept(curve, z, o, points, tol, visit) {
    const TAU = Math.PI * 2, dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit = v => { const l = Math.hypot(...v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
    const X = unit(cross(z, Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), Y = cross(z, X), base = o || [0, 0, 0];
    // Where a point is in the plane in which the surface is a curve: across z, or as distance from the axis and height.
    const flat = p => { const d = sub(p, base), a = dot(d, X), b = dot(d, Y); return o ? [Math.hypot(a, b), dot(d, z)] : [a, b]; };
    const angle = p => { const d = sub(p, base); return Math.atan2(dot(d, Y), dot(d, X)); };
    const turned = (v, a) => { const h = dot(v, z), c = Math.cos(a), s = Math.sin(a), w = cross(z, v); return [0, 1, 2].map(k => v[k] * c + w[k] * s + z[k] * h * (1 - c)); };
    const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), wanted = points.map(flat), period = curve.turn;
    let {lo, hi} = curve, turn = period, F, n = Math.max(32, Math.min(2048, curve.n));
    const at = t => curve.at(period ? curve.lo + (t - curve.lo) - period * Math.floor((t - curve.lo) / period) : t);
    if (!Number.isFinite(lo)) {
      const from = flat(at(0)), far = wanted.reduce((m, p) => Math.max(m, apart(p, from)), tol) + tol;
      const end = side => { let t = 1; while (!(apart(flat(at(side * t)), from) > far)) if ((t *= 2) > 1e9) return NaN; let s = 0; for (let i = 0; i < 20; i++) { const m = (s + t) / 2; if (apart(flat(at(side * m)), from) > far) t = m; else s = m; } return side * t; };
      lo = end(-1); hi = end(1);
      if (!Number.isFinite(hi - lo)) return null;
    }
    const sample = () => { visit(n >> 2); F = Array.from({length: n + 1}, (_, i) => flat(at(lo + (hi - lo) * i / n))); };
    // The parameter of the point of the curve nearest to q, a point in the plane: from the nearest sample by Newton's steps.
    const near = q => {
      visit(n >> 6);
      let i = 0, best = Infinity;
      for (let k = 0; k <= n; k++) { const x = F[k][0] - q[0], y = F[k][1] - q[1], d = x * x + y * y; if (d < best) { best = d; i = k; } }
      const w = (hi - lo) / n, h = w * 1e-3, held = v => turn ? v : Math.max(lo, Math.min(hi, v));
      let t = lo + w * i, off = Math.sqrt(best), by = Infinity;
      for (let k = 0; k < 12 && off > 1e-9 && Math.abs(by) > w * 1e-9; k++) {
        const a = held(t - h), b = held(t + h), p = flat(at(a)), r = flat(at(b)), s = flat(at(t)), u = [(r[0] - p[0]) / (b - a), (r[1] - p[1]) / (b - a)], l = u[0] * u[0] + u[1] * u[1];
        if (!(l > 0)) break;
        by = Math.max(-w, Math.min(w, ((q[0] - s[0]) * u[0] + (q[1] - s[1]) * u[1]) / l));
        let to = held(t + by), d = apart(flat(at(to)), q);
        for (let half = 0; d > off && half < 6; half++) { by /= 2; to = held(t + by); d = apart(flat(at(to)), q); }
        if (d > off) break;
        t = to; off = d;
      }
      return {t, off};
    };
    sample();
    let tips = null;
    if (o) {
      // Where the curve comes to the axis the surface has a tip. One that crosses it makes the surface on either side.
      const ends = [], small = 1e-5, w = (hi - lo) / n;
      for (let i = 0; i <= n; i++) if (F[i][0] <= (F[i - 1]?.[0] ?? Infinity) && F[i][0] <= (F[i + 1]?.[0] ?? Infinity)) {
        let a = Math.max(lo, lo + w * (i - 1)), b = Math.min(hi, lo + w * (i + 1));
        for (let k = 0; k < 60; k++) { const p = a + (b - a) / 3, q = b - (b - a) / 3; if (flat(at(p))[0] < flat(at(q))[0]) b = q; else a = p; }
        const t = [lo, hi, (a + b) / 2].find(t => t >= lo + w * (i - 1) && t <= lo + w * (i + 1) && flat(at(t))[0] < small);
        if (t !== undefined && !(ends.length && t - ends.at(-1) < w / 4)) ends.push(t);
      }
      if (ends.length) {
        if (turn && ends.length > 1 && ends[0] + turn - ends.at(-1) < w / 4) ends.pop();
        // Which of them, and of two alike the one whose curve is in the face: the other faces the other way.
        const all = turn ? [...ends, ends[0] + turn] : [lo, ...ends.filter(t => t > lo && t < hi), hi], some = points.filter((_, i) => i % Math.ceil(points.length / 64) === 0);
        let best = Infinity, part = all.slice(0, 2);
        turn = 0;
        for (let i = 0; i + 1 < all.length && all.length > 2; i++) {
          [lo, hi] = [all[i], all[i + 1]]; sample();
          let off = 0, beside = 0;
          for (const p of some) { const to = near(flat(p)); off = Math.max(off, to.off); beside += Math.hypot(...sub(p, at(to.t))) / some.length; }
          const by = 1e6 * Math.max(0, off - tol) + beside;
          if (by < best) { best = by; part = [lo, hi]; }
        }
        [lo, hi] = part;
        sample();
        tips = [F[0][0] < small, F[n][0] < small];
      }
    }
    let long = 0;
    for (let i = 1, a = at(lo); i <= n; i++) { const b = at(lo + (hi - lo) * i / n); long += Math.hypot(...sub(b, a)); a = b; }
    if (!(long > 1e-9)) return null;
    const per = (hi - lo) / long, wide = Math.max(1e-9, ...F.map(f => f[0])), inner = t => flat(at(t))[0] < 1e-5 ? t + (t - lo < hi - t ? 1 : -1) * (hi - lo) * 1e-3 : t;
    const tangent = t => { const h = (hi - lo) * 1e-5; return unit(sub(at(turn ? t + h : Math.min(hi, t + h)), at(turn ? t - h : Math.max(lo, t - h)))); };
    if (!o) return {turn: [turn && long, 0], at: (x, y) => { visit(0.25); const p = at(lo + x * per); return [p[0] + z[0] * y, p[1] + z[1] * y, p[2] + z[2] * y]; },
      map: p => { const {t} = near(flat(p)); return [(t - lo) / per, dot(sub(p, at(t)), z)]; }, normal: p => unit(cross(tangent(near(flat(p)).t), z))};
    if (tips) tips = [tips[0] ? 0 : -Infinity, tips[1] ? long : Infinity];
    const on = (x, y) => { visit(0.25); const p = turned(sub(at(lo + y * per), o), x / wide); return [p[0] + o[0], p[1] + o[1], p[2] + o[2]]; };
    const facing = (t, a) => unit(cross(cross(z, turned(sub(at(inner(t)), o), a)), turned(tangent(t), a)));
    return {turn: [TAU * wide, turn && long], ...(tips && {tips}), at: on,
      map: p => {
        const q = flat(p), {t} = near(q), tip = q[0] < 1e-5 && tips ? tips.find(y => Math.abs(y - (t - lo) / per) < 1e-3) : undefined;
        return tip === undefined ? [wide * (angle(p) - angle(at(inner(t)))), (t - lo) / per] : [0, tip];
      },
      normal: (p, x) => { const q = flat(p), {t} = near(q); return facing(t, q[0] < 1e-5 ? x / wide : angle(p) - angle(at(inner(t)))); },
      ...((turn || tips?.every(Number.isFinite)) && {whole: () => {
        const count = r => Math.max(8, Math.min(64, Math.ceil(TAU / (2 * Math.acos(Math.max(-1, 1 - tol / r)))))), nu = count(wide), nv = Math.max(8, Math.min(128, n)), out = [];
        for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) { const a = TAU * (i % nu) / nu, y = long * j / nv; out.push({p: on(a * wide, y), n: facing(lo + y * per, a)}); }
        return {out, nu, nv};
      }})};
  }
  // The rows of a grid, the lowest first, over a ring of [x, y, point] that is a rectangle in the coordinates of its
  // surface, or null for any other ring: each row with as many points as the surface bends that way, where cutting long
  // triangles in half makes far more of them. The ring keeps its points. at: the surface point at x, y; off: how far
  // from it a chord may be.
  function rows(ring, at, off) {
    const [x0, y0, x1, y1] = ring.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]);
    const e = Math.min(off / 8, (x1 - x0) / 1e3, (y1 - y0) / 1e3), near = (a, b) => Math.abs(a - b) <= e, size = ring.length;
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => ring.findIndex(q => near(q[0], x) && near(q[1], y)));
    if (corners.includes(-1)) return null;
    // The sides from corner to corner, up or to the right: each on its line, and never back.
    const sides = corners.map((from, i) => {
      const k = i % 2, line = [y0, x1, y1, x0][i], side = Array.from({length: (corners[(i + 1) % 4] - from + size) % size + 1}, (_, j) => ring[(from + j) % size]);
      if (i > 1) side.reverse();
      return side.every((q, j) => near(q[1 - k], line) && (!j || q[k] > side[j - 1][k])) ? side : null;
    });
    if (sides.includes(null) || sides.reduce((sum, side) => sum + side.length - 1, 0) !== size) return null;
    const [low, right, high, left] = sides, mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], split = (a, b, n) => Array.from({length: n - 1}, (_, i) => mix(a, b, (i + 1) / n));
    if (left.length !== right.length || !left.every((q, i) => near(q[1], right[i][1]))) return null;
    // The equal steps from a to b that keep the chords near, from how far the middles of four are off. A triangle has the
    // bends of both ways, so each has two thirds of the room.
    const count = (a, b) => {
      let most = 0;
      for (let i = 0; i < 8; i += 2) { const [p, m, q] = [0, 1, 2].map(k => at(...mix(a, b, (i + k) / 8))); most = Math.max(most, Math.hypot(...m.map((v, k) => v - (p[k] + q[k]) / 2))); }
      return Math.max(1, Math.min(256, Math.ceil(4 * Math.sqrt(1.5 * most / off) - 1e-9)));
    };
    // Between two sides without points of their own the rows are as many as the middle needs.
    const x = (x0 + x1) / 2, ends = left.length > 2 ? left.slice(1, -1).map((q, i) => [q, right[i + 1]]) : split([x, y0], [x, y1], count([x, y0], [x, y1])).map(([, y]) => [[x0, y], [x1, y]]);
    return [low, ...ends.map(([a, b]) => [a, ...split(a, b, count(a, b)), b]), high];
  }
  // The same as an expression, for the script of a worker.
  const source = "{" + Object.entries({knotVector, along, basis, steps, conic, rows, swept}).map(([name, f]) => name + ": " + f).join(", ") + "}";
  return Object.freeze({knotVector, along, basis, steps, conic, rows, swept, source});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleSTEPCurves;
