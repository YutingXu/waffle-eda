"use strict";
// Where a flat cable runs between two of its ends that stand in space: the least length it needs at a bend radius, its
// shape at the length it has, and the solids of that shape. Pure: no boards, no project. Lengths in mm.
//
//   route(a, b, stock, [m, n])  -> {runs, folds, length, creases} the shortest way found, or null when only a twist joins the
//                                  two. It goes straight on for at least m from a, and for n before b
//   shaped(way, length, up)     -> the same way at a length it has to spare, or null when it cannot take that length
//   solids(way, stock)          -> [{body: {loops, z0, z1}, matrix, mark?}], flat bodies as WaffleSTEP and the clearance check take them
//
// a, b: the frames of the two ends, {p, t, w}: the middle of the cable, the way along it from a to b, and the way from
// conductor 1 to N. stock: {width, thickness, radius, mark: the width of the marked conductor}.
// A flat cable only bends about its width, so a stretch without a fold lies in the plane square to it. There the shortest
// way with a least radius is one of six words of turns and straights (Dubins 1957). A fold is a crease of 45 degrees, and
// turns the cable by 90. One fold joins widths that are square to each other. Two make a step to the side, or turn back.
globalThis.WaffleCableRoute = (() => {
  const {dot, cross, sub} = globalThis.WaffleMeshDistance, EPS = 1e-6, TAU = 2 * Math.PI;
  const times = (k, v) => v.map(x => k * x + 0), plus = (...v) => v.reduce((a, b) => a.map((x, i) => x + b[i])), unit = v => times(1 / Math.hypot(...v), v);
  const mod = a => (a % TAU + TAU) % TAU, sum = runs => runs.reduce((n, g) => n + g.length, 0);

  // ------------------------------------------------------------------ in the plane
  // The shortest path with turns of radius r from (0, 0) along +x to (x, y) in the direction h: {length, parts: [[turn -1 | 0 | 1, length]]}
  function dubins(x, y, h, r) {
    const d = Math.hypot(x, y) / r, th = mod(Math.atan2(y, x)), a = mod(-th), b = mod(h - th), [sa, ca, sb, cb] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b)], cab = Math.cos(a - b);
    const tidy = v => { v = mod(v); return TAU - v < 1e-9 ? 0 : v; };
    let best = null;
    const take = (turns, t, p, q) => { const length = t + p + q; if (Number.isFinite(length) && (!best || length < best.length - 1e-12)) best = {length, turns, by: [t, p, q]}; };
    for (const k of [1, -1]) {
      // Two turns the same way with a straight between them, then two opposite ones, then three turns.
      const same = 2 + d * d - 2 * cab + 2 * d * k * (sa - sb), other = d * d - 2 + 2 * cab + 2 * d * k * (sa + sb), three = (6 - d * d + 2 * cab + 2 * d * k * (sa - sb)) / 8;
      if (same >= 0) { const m = Math.atan2(k * (cb - ca), d + k * (sa - sb)); take([k, 0, k], tidy(k * (m - a)), Math.sqrt(same), tidy(k * (b - m))); }
      if (other >= 0) { const p = Math.sqrt(other), m = Math.atan2(k * (-ca - cb), d + k * (sa + sb)) - Math.atan2(-2 * k, p); take([k, 0, -k], tidy(k * (m - a)), p, tidy(k * (m - b))); }
      if (Math.abs(three) <= 1) { const p = mod(TAU - Math.acos(three)), t = mod(k * (a - Math.atan2(k * (ca - cb), d - k * (sa - sb))) + p / 2); take([-k, k, -k], t, p, mod(k * (a - b) - t + p)); }
    }
    return {length: best.length * r, parts: best.turns.map((k, i) => [k, best.by[i] * r]).filter(([, l]) => l > 1e-7)};
  }
  // A stretch without a fold from p along t to q along t2, both square to w. In its plane x is t, and y is n, the way off the front.
  function stretch(p, t, w, q, t2, r) {
    const n = cross(t, w), v = sub(q, p);
    return {...dubins(dot(v, t), dot(v, n), Math.atan2(dot(t2, n), dot(t2, t)), r), p, t, w, n, r};
  }
  const straight = (p, t, w, length, r) => ({length, parts: length > 1e-7 ? [[0, length]] : [], p, t, w, n: cross(t, w), r});
  // The ends of the pieces of a stretch: [{p, t}]
  function trace({p, t, n, parts, r}) {
    const out = [{p, t}];
    let x = 0, y = 0, h = 0;
    for (const [k, l] of parts) {
      if (!k) { x += Math.cos(h) * l; y += Math.sin(h) * l; }
      else { const g = h + k * l / r; x += k * r * (Math.sin(g) - Math.sin(h)); y -= k * r * (Math.cos(g) - Math.cos(h)); h = g; }
      out.push({p: plus(p, times(x, t), times(y, n)), t: plus(times(Math.cos(h), t), times(Math.sin(h), n))});
    }
    return out;
  }

  // ------------------------------------------------------------------ the way
  function route(from, to, stock, [m = 0, n = 0] = []) {
    const ahead = (end, by) => ({...end, p: plus(end.p, times(by, end.t))}), a = ahead(from, m), b = ahead(to, -n), found = shortest(a, b, stock), r = stock.radius;
    return found && {folds: found.folds, runs: [...(m ? [straight(from.p, a.t, a.w, m, r)] : []), ...found.runs, ...(n ? [straight(b.p, b.t, b.w, n, r)] : [])], length: found.length + m + n, creases: found.folds.reduce((c, f) => c + (f.step ? 2 : 1), 0)};
  }
  function shortest(a, b, {width, thickness, radius: r}) {
    const v = sub(b.p, a.p), same = dot(a.w, b.w), side = dot(v, a.w), free = Math.hypot(...v), found = [], keep = (folds, runs) => found.push({folds, runs, length: sum(runs) + folds.reduce((n, f) => n + f.length, 0)});
    // A cable gives a little to the side without a fold.
    if (same > 1 - EPS && Math.abs(side) <= Math.max(.5, free / 20)) keep([], [stretch(a.p, a.t, a.w, sub(b.p, times(side, a.w)), b.t, r)]);
    if (Math.abs(same) < EPS && Math.abs(dot(b.t, b.w)) < EPS) oneFold(a, b, v, width, thickness, r, keep);
    if (Math.abs(same) > 1 - EPS && Math.abs(side) >= (same > 0 ? .5 : width)) twoFolds(a, b, v, side, Math.sign(same), width, thickness, r, keep);
    // A fold is work: it must save two widths.
    const cost = x => x.length + x.folds.length * 2 * width;
    return found.reduce((m, x) => !m || cost(x) < cost(m) ? x : m, null);
  }
  // One fold: the cable goes on along its old width, and its new width lies along its old way.
  function oneFold(a, b, v, width, thickness, r, keep) {
    const h = width / 2, z = cross(a.w, b.w), base = plus(a.p, times(dot(v, b.w), b.w)), low = Math.min(0, dot(v, z)) - 8 * r, high = Math.max(0, dot(v, z)) + 8 * r;
    for (const k of [1, -1]) for (const over of [1, -1]) {
      const t1 = times(k, b.w), t2 = times(k, a.w), n1 = cross(t1, a.w);
      let best = null;
      for (let i = 0; i <= 80; i++) {
        const c = plus(base, times(low + (high - low) * i / 80, z)), runs = [stretch(a.p, a.t, a.w, sub(c, times(h, t1)), t1, r), stretch(plus(c, times(h, t2), times(over * thickness, n1)), t2, b.w, b.p, b.t, r)], length = sum(runs);
        if (!best || length < best.length) best = {c, runs, length};
      }
      keep([{c: best.c, t1, t2, n1, over, length: width}], best.runs);
    }
  }
  // Two folds: to the side along the width, then on the same way round (on 1) or back (on -1). The place of the first fold is
  // one of three, and its direction one of five.
  function twoFolds(a, b, v, side, on, width, thickness, r, keep) {
    const h = width / 2, k = Math.sign(side), t2 = times(k, a.w), flat = sub(v, times(side, a.w)), across = cross(a.t, a.w), ways = [a.t, times(on, b.t), across, times(-1, across), ...(Math.hypot(...flat) > EPS ? [unit(flat)] : [])];
    const spots = [plus(a.p, times(.5, flat)), plus(a.p, times(h + .01, a.t)), sub(plus(a.p, flat), times(h + .01, b.t))];
    for (const t1 of ways) for (const c of spots) {
      const n1 = cross(t1, a.w), c2 = plus(c, times(side, a.w)), first = stretch(a.p, a.t, a.w, sub(c, times(h, t1)), t1, r), t3 = times(on, t1);
      // A step to the side of any size: three layers between two parallel creases.
      if (on > 0) keep([{c, t1, w: a.w, n1, side: k, step: Math.abs(side), length: width + Math.abs(side)}], [first, stretch(plus(c2, times(h, t1), times(2 * thickness, n1)), t1, b.w, b.p, b.t, r)]);
      else keep([{c, t1, t2, n1, over: 1, length: width}, {c: plus(c2, times(thickness, n1)), t1: t2, t2: t3, n1: times(-1, n1), over: 1, length: width}],
        [first, straight(plus(c, times(h, t2), times(thickness, n1)), t2, times(k, t1), Math.abs(side) - width, r), stretch(plus(c2, times(h, t3)), t3, b.w, b.p, b.t, r)]);
    }
  }

  // ------------------------------------------------------------------ the shape at a length
  // The longest stretch takes what is to spare. up: the way it bows out first, away from the boards.
  function shaped(way, length, up) {
    const more = length - way.length, at = way.runs.reduce((m, g, i) => g.length > way.runs[m].length ? i : m, 0), runs = more < .05 ? [way.runs[at]] : bowed(way.runs[at], way.runs[at].length + more, up);
    return runs && {...way, runs: way.runs.flatMap((g, i) => i === at ? runs : [g]), length: Math.max(length, way.length)};
  }
  // A stretch at a greater length. Ends that leave the same way both go on further before they turn. Others bow out through a
  // point beside the middle.
  function bowed(g, length, up = g.n) {
    const end = trace(g).at(-1), v = sub(end.p, g.p), l = Math.hypot(...v), dir = l > EPS ? unit(v) : g.n, beside = cross(dir, g.w), k = dot(up, beside) < 0 ? -1 : 1;
    const ahead = y => [straight(g.p, g.t, g.w, y, g.r), stretch(plus(g.p, times(y, g.t)), g.t, g.w, sub(end.p, times(y, end.t)), end.t, g.r), straight(sub(end.p, times(y, end.t)), end.t, g.w, y, g.r)];
    const bow = k => y => { const m = plus(g.p, times(.5, v), times(k * y, beside)); return [stretch(g.p, g.t, g.w, m, dir, g.r), stretch(m, dir, g.w, end.p, end.t, g.r)]; };
    // The length of a shape grows with y, now and then by a jump. A jump over the length asked for is no answer.
    const solve = (shape, most) => {
      let low = 0, high = null;
      for (let i = 1; i <= 200 && high === null; i++) { const y = most * i / 200; if (sum(shape(y)) < length) low = y; else high = y; }
      if (high === null) return null;
      for (let j = 0; j < 40; j++) { const m = (low + high) / 2; if (sum(shape(m)) < length) low = m; else high = m; }
      const got = shape(high);
      return Math.abs(sum(got) - length) < .05 ? got : null;
    };
    return (dot(g.t, end.t) < -.5 ? solve(ahead, length / 2) : null) ?? solve(bow(k), length) ?? solve(bow(-k), length) ?? solve(ahead, length / 2);
  }

  // ------------------------------------------------------------------ solids
  // The outline of a stretch seen along its width, as lines and arcs.
  function profile({parts, r}, thickness) {
    const left = [], right = [], beside = (p, a, by) => [p[0] - Math.sin(a) * by, p[1] + Math.cos(a) * by], o = thickness / 2;
    let p = [0, 0], a = 0;
    for (const [k, l] of parts) {
      const c = k && beside(p, a, k * r), b = a + (k ? k * l / r : 0), q = k ? [c[0] + Math.sin(b) * k * r, c[1] - Math.cos(b) * k * r] : [p[0] + Math.cos(a) * l, p[1] + Math.sin(a) * l];
      for (const [list, by] of [[left, o], [right, -o]]) list.push({a: beside(p, a, by), b: beside(q, b, by), ...(k && {c, r: r - k * by, ccw: k > 0})});
      p = q; a = b;
    }
    const back = left.reverse().map(({a, b, c, r, ccw}) => ({a: b, b: a, ...(c && {c, r, ccw: !ccw})}));
    return [...right, {a: right.at(-1).b, b: back[0].a}, ...back, {a: back.at(-1).b, b: right[0].a}];
  }
  const matrix = (x, y, z, p) => [...x, 0, ...y, 0, ...z, 0, ...p, 1];
  // A flat polygon, counter-clockwise, as a loop of lines.
  function ring(pts) {
    const area = pts.reduce((n, a, i) => { const b = pts[(i + 1) % pts.length]; return n + a[0] * b[1] - a[1] * b[0]; }, 0), list = area > 0 ? pts : [...pts].reverse();
    return list.map((a, i) => ({a, b: list[(i + 1) % list.length]}));
  }
  // A stretch is its outline pulled out over the width, with the marked conductor as a body of its own. A fold is its layers.
  function solids({runs, folds}, {width, thickness, mark = 0}) {
    const h = width / 2, out = [];
    for (const g of runs) if (g.parts.length) {
      const loops = [profile(g, thickness)], M = matrix(g.t, g.n, times(-1, g.w), g.p);
      out.push({body: {loops, z0: -h, z1: h - mark}, matrix: M});
      if (mark) out.push({body: {loops, z0: h - mark, z1: h}, matrix: M, mark: true});
    }
    for (const {c, t1, t2, w, n1, over, side: e, step} of folds) {
      const layer = (at, x, y, z, height, pts) => out.push({body: {loops: [ring(pts)], z0: height - thickness / 2, z1: height + thickness / 2}, matrix: matrix(x, y, z, at)});
      if (step) {
        layer(c, t1, w, n1, 0, [[-h, -h], [-e * h, -h], [e * h, h], [-h, h]]);
        layer(c, t1, w, n1, thickness, [[-h, -e * h], [h, e * h], [h, e * (h + step)], [-h, e * (step - h)]]);
        layer(plus(c, times(e * step, w)), t1, w, n1, 2 * thickness, [[-e * h, -h], [h, -h], [h, h], [e * h, h]]);
        continue;
      }
      // What comes before the crease and what is folded over it lie on the same triangle.
      const y = cross(n1, t1), k = Math.sign(dot(t2, y));
      for (const j of [0, 1]) layer(c, t1, y, n1, j * over * thickness, [[-h, -k * h], [-h, k * h], [h, k * h]]);
    }
    return out;
  }
  return Object.freeze({route, shaped, solids, trace});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCableRoute;
