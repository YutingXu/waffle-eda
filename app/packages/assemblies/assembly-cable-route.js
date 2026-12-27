"use strict";
// Where a flat cable runs between two of its ends that stand in space: the least length it needs at a bend radius, its
// shape at the length it has, and the solids of that shape. Pure: no boards, no project. Lengths in mm.
//
//   lies(a, b, stock)           -> how the widths of two ends lie: 1 the same way, -1 the other way, 0 square, or null: at an angle for
//                                  which no way is worked out. A cable gives a little, so a few degrees count as none
//   routes(a, b, stock, [m, n]) -> [{runs, folds, length, creases}] the ways found, the best first, since the shortest may go through
//                                  something. None at such an angle, or when only a twist joins the two. Each goes straight on for at
//                                  least m from a, and for n before b
//   route(…)                    -> the first of them, or null
//   past(way, stock, solids, [most, away]) -> the shortest way found that is folded like way, keeps clear of solids, by away more than it must, and
//                                  is shorter than most, or null. solids: the triangles of each, 9 numbers for one, in the frame of the ends.
//                                  A notch in the outline that is seen along the width of the cable counts as filled
//   shaped(way, length, up, free) -> the same way at a length it has to spare, or null when no shape is found that is free(way)
//   solids(way, stock)          -> [{body: {loops, z0, z1}, matrix, mark?}], flat bodies as WaffleSTEP and the clearance check take them
//
// a, b: the frames of the two ends, {p, t, w}: the middle of the cable, the way along it from a to b, and the way from
// conductor 1 to N. stock: {width, thickness, radius, mark: the width of the marked conductor}.
// A flat cable only bends about its width, so a stretch without a fold lies in the plane square to it. There the shortest
// way with a least radius is one of six words of turns and straights (Dubins 1957). A fold is a crease of 45 degrees, and
// turns the cable by 90. One fold joins widths that are square to each other. Two make a step to the side, or turn back.
globalThis.WaffleCableRoute = (() => {
  const {dot, cross, sub} = globalThis.WaffleMeshDistance, {convexHull, segmentDistance} = globalThis.WaffleGeometry, EPS = 1e-6, PI = Math.PI, TAU = 2 * PI, MANY = 40, FEW = 6;
  // What a flat cable gives without a fold: 5 degrees, and no more than 3 mm between its middle and its edge.
  const GIVE = Math.sin(5 * PI / 180), EDGE = 3;
  // How far a cable keeps from what it goes round.
  const CLEAR = .05;
  const times = (k, v) => v.map(x => k * x + 0), plus = (...v) => v.reduce((a, b) => a.map((x, i) => x + b[i])), unit = v => times(1 / Math.hypot(...v), v);
  const mod = a => (a % TAU + TAU) % TAU, sum = runs => runs.reduce((n, g) => n + g.length, 0);

  // ------------------------------------------------------------------ in the plane
  // The paths of three pieces with turns of radius r from (0, 0) along +x to (x, y) in the direction h: [{length, turns: [-1 | 0 | 1], by}], in r
  function words(x, y, h, r) {
    const d = Math.hypot(x, y) / r, th = mod(Math.atan2(y, x)), a = mod(-th), b = mod(h - th), [sa, ca, sb, cb] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b)], cab = Math.cos(a - b);
    const tidy = v => { v = mod(v); return TAU - v < 1e-9 ? 0 : v; };
    const out = [], take = (turns, t, p, q) => { const length = t + p + q; if (Number.isFinite(length)) out.push({length, turns, by: [t, p, q]}); };
    for (const k of [1, -1]) {
      // Two turns the same way with a straight between them, then two opposite ones, then three turns.
      const same = 2 + d * d - 2 * cab + 2 * d * k * (sa - sb), other = d * d - 2 + 2 * cab + 2 * d * k * (sa + sb), three = (6 - d * d + 2 * cab + 2 * d * k * (sa - sb)) / 8;
      if (same >= 0) { const m = Math.atan2(k * (cb - ca), d + k * (sa - sb)); take([k, 0, k], tidy(k * (m - a)), Math.sqrt(same), tidy(k * (b - m))); }
      if (other >= 0) { const p = Math.sqrt(other), m = Math.atan2(k * (-ca - cb), d + k * (sa + sb)) - Math.atan2(-2 * k, p); take([k, 0, -k], tidy(k * (m - a)), p, tidy(k * (m - b))); }
      if (Math.abs(three) <= 1) { const p = mod(TAU - Math.acos(three)), t = mod(k * (a - Math.atan2(k * (ca - cb), d - k * (sa - sb))) + p / 2); take([-k, k, -k], t, p, mod(k * (a - b) - t + p)); }
    }
    return out;
  }
  // {length, parts: [[turn, length]]} of one of them, and of the shortest
  const made = ({length, turns, by}, r) => ({length: length * r, parts: turns.map((k, i) => [k, by[i] * r]).filter(([, l]) => l > 1e-4)});
  const dubins = (x, y, h, r) => made(words(x, y, h, r).reduce((a, b) => b.length < a.length - 1e-12 ? b : a), r);
  // A stretch without a fold from p along t to q along t2, both square to w. In its plane x is t, and y is n, the way off the front.
  function stretch(p, t, w, q, t2, r) {
    const n = cross(t, w), v = sub(q, p);
    return {...dubins(dot(v, t), dot(v, n), Math.atan2(dot(t2, n), dot(t2, t)), r), p, t, w, n, r};
  }
  // Between two places in the plane, each [x, y, direction]: the least length, and the straight pieces of the paths, [{x, y, g: direction, l: length}]
  const seen = ([x, y, h], [u, v, k]) => { const c = Math.cos(h), s = Math.sin(h); return [c * (u - x) + s * (v - y), c * (v - y) - s * (u - x), k - h]; };
  const far = (A, B, r) => { let least = Infinity; for (const w of words(...seen(A, B), r)) if (w.length < least) least = w.length; return least * r; };
  const straights = (A, B, r) => words(...seen(A, B), r).filter(w => !w.turns[1]).map(({turns: [turn], by: [t, l]}) => {
    const [x, y, h] = A, g = h + turn * t;
    return {x: x + turn * r * (Math.sin(g) - Math.sin(h)), y: y - turn * r * (Math.cos(g) - Math.cos(h)), g, l: l * r};
  });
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
  function lies(a, b, {width}) {
    const same = dot(a.w, b.w), give = Math.min(GIVE, EDGE / (width / 2)) + EPS;
    return Math.abs(same) <= give ? 0 : Math.hypot(...cross(a.w, b.w)) <= give ? Math.sign(same) : null;
  }
  const route = (...ends) => routes(...ends)[0] ?? null;
  function routes(from, end, stock, [m = 0, n = 0] = []) {
    const lie = lies(from, end, stock);
    if (lie === null) return [];
    // The end as it would lie without the few degrees that the cable gives.
    const w = lie ? times(lie, from.w) : unit(sub(end.w, times(dot(end.w, from.w), from.w))), to = {...end, w, t: unit(sub(end.t, times(dot(end.t, w), w)))};
    const ahead = (end, by) => ({...end, p: plus(end.p, times(by, end.t))}), a = ahead(from, m), b = ahead(to, -n), r = stock.radius;
    return found(a, b, lie, stock).map(found => ({folds: found.folds, runs: [...(m ? [straight(from.p, a.t, a.w, m, r)] : []), ...found.runs, ...(n ? [straight(b.p, b.t, b.w, n, r)] : [])], length: found.length + m + n, creases: found.folds.reduce((c, f) => c + (f.step ? 2 : 1), 0)}));
  }
  function found(a, b, lie, {width, thickness, radius: r}) {
    const v = sub(b.p, a.p), side = dot(v, a.w), free = Math.hypot(...v), list = [], keep = (folds, runs) => list.push({folds, runs, length: sum(runs) + folds.reduce((n, f) => n + f.length, 0)});
    // A cable gives a little to the side without a fold.
    if (lie > 0 && Math.abs(side) <= Math.max(.5, free / 20)) keep([], [stretch(a.p, a.t, a.w, sub(b.p, times(side, a.w)), b.t, r)]);
    if (!lie) oneFold(a, b, v, width, thickness, r, keep);
    if (lie && Math.abs(side) >= (lie > 0 ? .5 : width)) twoFolds(a, b, v, side, lie, width, thickness, r, keep);
    // A fold is work: it must save two widths.
    const cost = x => x.length + x.folds.length * 2 * width;
    return list.sort((x, y) => cost(x) - cost(y));
  }
  // The places of the least f that are found, the best first, from many starts: a way changes by a jump where a turn becomes a full one. Each start goes
  // on in steps that halve, the best of them to the end.
  function least(f, starts, steps) {
    const down = (list, from, to) => list.map(m => {
      for (let by = from; by > to; ) {
        const l = m.l;
        steps.forEach((s, i) => { for (const d of [s * by, -s * by]) { const q = m.q.map((v, k) => k === i ? v + d : v), l = f(q); if (l < m.l - 1e-6) { m = {q, l}; break; } } });
        if (m.l === l) by /= 2;
      }
      return m;
    }).sort((a, b) => a.l - b.l);
    const apart = list => list.sort((a, b) => a.l - b.l).filter((m, i) => !list.slice(0, i).some(o => m.q.every((v, k) => Math.abs(v - o.q[k]) < steps[k] / 8))), all = starts.map(q => ({q, l: f(q)}));
    const near = apart(down(apart([...all]).slice(0, MANY), 1, 1 / 8)).slice(0, FEW);
    return [...down(near, 1 / 8, 1 / 512), ...apart(all).slice(0, 4 * FEW)].map(m => m.q);
  }
  // One fold: the cable goes on along its old width, and its new width lies along its old way. Its place is on one line.
  function oneFold(a, b, v, width, thickness, r, keep) {
    const h = width / 2, z = cross(a.w, b.w), base = plus(a.p, times(dot(v, b.w), b.w)), e = dot(v, z), low = Math.min(0, e) - 8 * r, high = Math.max(0, e) + 8 * r;
    // Where one turn from the end leads straight on to the fold.
    const once = (end, x) => { const n = r * dot(cross(end.t, end.w), z); return [n, -n].flatMap(c => [x + c + r, x + c - r]); };
    for (const k of [1, -1]) for (const over of [1, -1]) {
      const t1 = times(k, b.w), t2 = times(k, a.w), n1 = cross(t1, a.w), at = ([x]) => plus(base, times(x, z));
      const runs = c => [stretch(a.p, a.t, a.w, sub(c, times(h, t1)), t1, r), stretch(plus(c, times(h, t2), times(over * thickness, n1)), t2, b.w, b.p, b.t, r)];
      const starts = [...Array.from({length: 41}, (_, i) => low + (high - low) * i / 40), ...once(a, 0), ...once(b, e - over * thickness * dot(n1, z))];
      for (const c of least(q => sum(runs(at(q))), starts.map(x => [x]), [r / 2]).map(at)) keep([{c, t1, t2, n1, over, length: width}], runs(c));
    }
  }
  // Two folds: to the side along the width, then on the same way round (on 1) or back (on -1). The first one may be anywhere in the
  // plane square to the width, in any direction. It is best where the way between the ends is straight anyhow. To turn back, both ends
  // go to one place in one direction.
  function twoFolds(a, b, v, side, on, width, thickness, r, keep) {
    const h = width / 2, k = Math.sign(side), t2 = times(k, a.w), across = cross(a.t, a.w), [x, y] = [a.t, across].map(e => dot(v, e)), end = Math.atan2(dot(b.t, across), dot(b.t, a.t)), A = [0, 0, 0], B = [x, y, end], back = on < 0 ? PI : 0, C = [x, y, end + back];
    const on_ = ({x, y, g}, by) => [g, x + by * Math.cos(g), y + by * Math.sin(g)], ahead = Array.from({length: 12}, (_, i) => i * PI / 6);
    const starts = [on_({x: 0, y: 0, g: 0}, h), on_({x, y, g: end + back}, -on * h), ...ahead.flatMap(g => [[g, x / 2, y / 2], on_({x: 0, y: 0, g}, h), ...[0, 1, 2, 3].flatMap(i => [0, 1, 2, 3].map(j => [g, Math.min(0, x) - 2 * r + (Math.abs(x) + 4 * r) * i / 3, Math.min(0, y) - 2 * r + (Math.abs(y) + 4 * r) * j / 3]))]),
      ...on > 0 ? straights(A, B, r).flatMap(s => [on_(s, h), on_(s, s.l / 2), on_(s, s.l - h)]) : [...straights(A, C, r), ...straights(C, A, r)].map(s => on_(s, s.l + h))];
    // The first fold is on the way from x - h cos g, in the direction g. A step to the side of any size has three layers between two parallel creases.
    const length = ([g, x, y]) => { const c = Math.cos(g), s = Math.sin(g), up = on > 0 ? 2 * thickness : 0; return far(A, [x - h * c, y - h * s, g], r) + far([x + on * h * c - up * s, y + on * h * s + up * c, g + back], B, r); };
    const at = ([g, x, y]) => { const t1 = plus(times(Math.cos(g), a.t), times(Math.sin(g), across)), c = plus(a.p, times(x, a.t), times(y, across)); return {t1, n1: cross(t1, a.w), c, c2: plus(c, times(side, a.w)), t3: times(on, t1)}; };
    for (const {t1, n1, c, c2, t3} of least(length, starts, [.4, r, r]).map(at)) {
      const first = stretch(a.p, a.t, a.w, sub(c, times(h, t1)), t1, r), last = stretch(plus(c2, times(h, t3), times(on > 0 ? 2 * thickness : 0, n1)), t3, b.w, b.p, b.t, r);
      if (on > 0) keep([{c, t1, w: a.w, n1, side: k, step: Math.abs(side), length: width + Math.abs(side)}], [first, last]);
      else keep([{c, t1, t2, n1, over: 1, length: width}, {c: plus(c2, times(thickness, n1)), t1: t2, t2: t3, n1: times(-1, n1), over: 1, length: width}],
        [first, straight(plus(c, times(h, t2), times(thickness, n1)), t2, times(k, t1), Math.abs(side) - width, r), last]);
    }
  }

  // ------------------------------------------------------------------ round what is in the way
  function past(way, {width, thickness}, solids, most = Infinity, away = 0) {
    let {length} = way;
    const runs = [];
    for (const g of way.runs) {
      const on = g.parts.length ? round(g, width / 2, thickness / 2 + CLEAR + away, solids, most - length + g.length) : [g];
      if (!on) return null;
      length += sum(on) - g.length;
      runs.push(...on);
    }
    return {...way, runs, length, direct: way};
  }
  // A solid as a stretch meets it: what is within the width of the cable, seen along the width, as convex rings, counter-clockwise. A gap along
  // its longest side parts it, so a cable can go through a slot.
  function shadows(tris, {p, t, w, n}, h) {
    const all = [], [x, y, z] = [t, n, w].map(e => i => e[0] * (tris[i] - p[0]) + e[1] * (tris[i + 1] - p[1]) + e[2] * (tris[i + 2] - p[2]));
    for (let i = 0; i < tris.length; i += 9) {
      const out = [];
      for (let j = 0; j < 9; j += 3) {
        const a = i + j, b = i + (j + 3) % 9, u = z(a), v = z(b);
        if (Math.abs(u) <= h) out.push([x(a), y(a)]);
        for (const e of [-h, h]) if ((u - e) * (v - e) < 0) { const k = (e - u) / (v - u); out.push([x(a) + k * (x(b) - x(a)), y(a) + k * (y(b) - y(a))]); }
      }
      if (out.length) all.push(out);
    }
    const ring = convexHull(all.flat()), size = ([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]), [a, b] = ring.map((a, i) => [a, ring[(i + 1) % ring.length]]).reduce((m, s) => size(s) > size(m) ? s : m, [[0, 0], [0, 0]]), parts = [];
    for (const {out, low, high} of all.map(out => { const at = out.map(q => (q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1])); return {out, low: Math.min(...at), high: Math.max(...at)}; }).sort((a, b) => a.low - b.low)) {
      const last = parts.at(-1);
      if (last && low <= last.high + EPS) { last.out.push(...out); last.high = Math.max(last.high, high); } else parts.push({out: [...out], high});
    }
    return parts.map(({out}) => convexHull(out)).filter(s => s.length > 2);
  }
  // The shortest stretches that go on into each other from the start of g to its end, by away from the solids. A cable that has to go round
  // something touches it, at a corner in some direction or along a side at some place. So the way is looked for from one such touch to the
  // next, among many, and then those on it are made exact. null: none is found.
  function round(g, h, by, solids, most) {
    const shapes = solids.flatMap(tris => shadows(tris, g, h)), r = g.r, end = trace(g).at(-1), v = sub(end.p, g.p), start = [0, 0, 0], last = [dot(v, g.t), dot(v, g.n), Math.atan2(dot(end.t, g.n), dot(end.t, g.t))];
    const sides = shapes.flatMap(s => s.map((a, i) => [a, s[(i + 1) % s.length]])), clear = (a, b) => sides.every(([c, d]) => segmentDistance(a, b, c, d) > by - CLEAR / 2);
    if (!clear(start, start) || !clear(last, last)) return null;
    const free = ([x, y, a], {turns, by: pieces}) => turns.every((k, i) => {
      const l = pieces[i] * r, m = k ? Math.ceil(pieces[i] / Math.acos(1 - CLEAR / 4 / r) / 2) : 1;
      for (let j = 0; j < m && l > 1e-9; j++) {
        const b = a + k * l / m / r, q = k ? [x + k * r * (Math.sin(b) - Math.sin(a)), y - k * r * (Math.cos(b) - Math.cos(a))] : [x + Math.cos(a) * l, y + Math.sin(a) * l];
        if (!clear([x, y], q)) return false;
        [x, y, a] = [...q, b];
      }
      return true;
    });
    // The shortest free path from one place to another that is shorter than most, or null.
    const leg = (A, B, most = Infinity) => Math.hypot(A[0] - B[0], A[1] - B[1]) >= most ? null : words(...seen(A, B), r).filter(p => p.length * r < most).sort((a, b) => a.length - b.length).find(p => free(A, p)) ?? null;
    const direct = leg(start, last, most);
    if (direct && direct.length * r <= g.length + 1e-4) { const m = made(direct, r); return [m.parts.length ? {...g, ...m} : g]; }
    // A touch: {at(u), u, most, step}, with the solid on the left of the cable and on its right. u goes from 0 to most, round a corner or along a side.
    const touches = sides.flatMap(([c, d], i) => {
      const a = Math.atan2(d[1] - c[1], d[0] - c[0]), [e, f] = sides.find(([e]) => e === d), turn = mod(Math.atan2(f[1] - e[1], f[0] - e[0]) - a), size = Math.hypot(d[0] - c[0], d[1] - c[1]);
      const off = (p, g, l, k) => [p[0] + l * Math.cos(g) + by * Math.sin(g), p[1] + l * Math.sin(g) - by * Math.cos(g), k > 0 ? g : g + PI];
      const some = (most, about, at) => { const m = Math.ceil(most / about); return Array.from({length: m + 1}, (_, j) => ({at, u: most * j / m, most, step: about / 2})); };
      return [1, -1].flatMap(k => [...some(turn, PI / 12, u => off(d, a + u, 0, k)), ...some(size, Math.max(r, size / 8), u => off(c, a, u, k)).slice(1, -1)]);
    });
    const places = [start, ...touches.map(c => c.at(c.u)), last], N = places.length - 1, rest = places.map(p => far(p, last, r));
    const cost = places.map((_, i) => i === N ? most : i ? Infinity : 0), before = [], done = new Set();
    for (;;) {
      let i = -1;
      for (let j = 0; j <= N; j++) if (!done.has(j) && cost[j] < Infinity && (i < 0 || cost[j] + rest[j] < cost[i] + rest[i])) i = j;
      if (i < 0) return null;
      if (i === N) break;
      done.add(i);
      for (let j = N; j; j--) if (!done.has(j)) { const p = leg(places[i], places[j], Math.min(cost[j], cost[N] - rest[j]) - cost[i]); if (p) { cost[j] = cost[i] + p.length * r; before[j] = i; } }
    }
    if (before[N] === undefined) return null;
    const on = [];
    for (let i = before[N]; i; i = before[i]) on.unshift(touches[i - 1]);
    const legs = us => { const at = [start, ...on.map((c, i) => c.at(us[i])), last], out = at.slice(1).map((B, i) => leg(at[i], B)); return {us, at, out, length: out.reduce((n, p) => n + (p ? p.length * r : Infinity), 0)}; };
    let best = legs(on.map(c => c.u));
    for (let k = 1; k > 1 / 100; ) {
      const was = best.length;
      on.forEach((c, i) => { for (const d of [k * c.step, -k * c.step]) { const l = legs(best.us.with(i, Math.min(c.most, Math.max(0, best.us[i] + d)))); if (l.length < best.length - 1e-6) { best = l; break; } } });
      if (best.length === was) k /= 2;
    }
    return best.out.map((p, i) => { const [x, y, a] = best.at[i], t = plus(times(Math.cos(a), g.t), times(Math.sin(a), g.n)); return {...made(p, r), p: plus(g.p, times(x, g.t), times(y, g.n)), t, w: g.w, n: cross(t, g.w), r}; });
  }

  // ------------------------------------------------------------------ the shape at a length
  // One stretch takes what is to spare: the longest that can. up: the way it bows out first, away from the boards.
  function shaped(way, length, up, free = () => true) {
    const more = length - way.length;
    for (const g of [...way.runs].sort((a, b) => b.length - a.length)) for (const shape of more < .05 ? [() => [g]] : bowed(g, g.length + more, up)) {
      const runs = shape(), whole = runs && {...way, runs: way.runs.flatMap(o => o === g ? runs : [o]), length: Math.max(length, way.length)};
      if (whole && free(whole)) return whole;
    }
    return null;
  }
  // The shapes of a stretch at a greater length, each a function that gives its runs or null. Ends that leave the same way both go on
  // further before they turn. Others bow out through a point beside the middle.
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
    const on = () => solve(ahead, length / 2), aside = [k, -k].map(k => () => solve(bow(k), length));
    return dot(g.t, end.t) < -.5 ? [on, ...aside] : [...aside, on];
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
    // Two corners at one place are one: an edge without a length makes a faulty solid.
    return list.filter((a, i) => Math.hypot(...sub([...a, 0], [...list.at(i - 1), 0])) > EPS).map((a, i, own) => ({a, b: own[(i + 1) % own.length]}));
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
  return Object.freeze({lies, route, routes, past, shaped, solids, trace});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCableRoute;
