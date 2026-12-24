"use strict";
// The pour clearance check (app/packages/drc/drc-pours.js) against a plain one written here: every edge of every
// region against every feature, with no map, grid, point table or pruning, and with its own distances. The findings
// must be the same to the bit, their places too, on random boards through edits, refills and whole checks. Before that,
// the check's table of points (pointTable) against the crossing of every edge, and what it does between two steps.
// Run: node tests/checks/drc-pours-plain.cjs
const assert = require("node:assert/strict"), root = require("node:path").resolve(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
if (!globalThis.WaffleDRCPours) require(require(root + "/tests/support/app-source-paths.cjs").appFile("drc-pours.js"));
const D = WaffleDRCPours, P = WafflePolygonPour, P0 = WafflePCBPours, R = WaffleRules, K = R.kit;
const run = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
const random = seed => { let s = seed * 7919 + 1; const r = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; r(); r.int = n => Math.floor(r() * n); r.pick = a => a[r.int(a.length)]; r.range = (a, b) => a + (b - a) * r(); return r; };

// ---- the plain check
// The nearest point of a-b to p, and how far. A point on the line between the ends is at 0.
function foot(p, a, b) {
  const x = p[0] - a[0], y = p[1] - a[1], dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, (x * dx + y * dy) / l)) : 0;
  return {d: t > 0 && t < 1 && x * dy === y * dx ? 0 : Math.hypot(x - t * dx, y - t * dy), at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]};
}
const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]), apart = (u, v) => u > 0 && v < 0 || u < 0 && v > 0;
const middle = (u, v) => [(u[0] + v[0]) / 2, (u[1] + v[1]) / 2];
function between(p, q, r, s) {
  const o3 = cross(r, s, p), o4 = cross(r, s, q);
  if (apart(cross(p, q, r), cross(p, q, s)) && apart(o3, o4)) { const t = o3 / (o3 - o4), x = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]; return {d: 0, at: x}; }
  let best = null;
  for (const [e, a, b] of [[p, r, s], [q, r, s], [r, p, q], [s, p, q]]) { const f = foot(e, a, b); if (!best || f.d < best.d) best = {d: f.d, at: middle(e, f.at)}; }
  return best;
}
function gap(f, rings, need, cell) {
  let best = {d: Infinity, at: null};
  const covers = (x, y) => rings.reduce((odd, ring) => { for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [ax, ay] = ring[i], [bx, by] = ring[j]; if (ay > y !== by > y && x < (bx - ax) * (y - ay) / (by - ay) + ax) odd = !odd; } return odd; }, false);
  const inRing = (q, ring) => ring.reduce((odd, [ax, ay], i) => { const [bx, by] = ring[(i || ring.length) - 1]; return ay > q[1] !== by > q[1] && q[0] < (bx - ax) * (q[1] - ay) / (by - ay) + ax ? !odd : odd; }, false);
  if (f.regions?.some(({outer, holes}) => inRing(rings[0][0], outer) && !holes.some(h => inRing(rings[0][0], h)))) return {d: 0, at: rings[0][0]};
  for (const p of f.pieces || [f]) {
    const [u, v] = p.boreAxis ? [p.boreAxis[0], p.boreAxis.at(-1)] : [p.at, p.at];
    const axis = q => { const dx = v[0] - u[0], dy = v[1] - u[1], l = dx * dx + dy * dy, t = l < 1e-18 ? 0 : Math.max(0, Math.min(1, ((q[0] - u[0]) * dx + (q[1] - u[1]) * dy) / l)), n = l < 1e-18 ? u : [u[0] + t * dx, u[1] + t * dy]; return {n, d: Math.hypot(q[0] - n[0], q[1] - n[1])}; };
    const out = (q, a, r) => { const l = Math.hypot(v[0] - u[0], v[1] - u[1]), n = a.d > 1e-9 ? [(q[0] - a.n[0]) / a.d, (q[1] - a.n[1]) / a.d] : l > 1e-9 ? [-(v[1] - u[1]) / l, (v[0] - u[0]) / l] : [1, 0]; return [a.n[0] + n[0] * r, a.n[1] + n[1] * r]; };
    let c = p.core[0];
    if (p.bore) { for (const q of p.core) if (axis(q).d > axis(c).d) c = q; const a = axis(c); if (a.d < p.bore) c = out(c, a, (p.bore + a.d + p.radius) / 2); }
    if ((!p.bore || axis(c).d >= p.bore) && covers(...c)) return {d: 0, at: c};
    const first = rings[0][0];
    if (p.core.length > 2 && (!p.bore || axis(first).d >= p.bore) && K.containsConvex(first, p.core)) return {d: 0, at: first};
    // (Of equal gaps the first counts, by the columns of the cells an edge lies in, then the rows, then the rings.)
    const at = w => Math.floor(w / cell), x0 = at(p.box[0] - need), y0 = at(p.box[1] - need), x1 = at(p.box[2] + need), y1 = at(p.box[3] + need), edges = [];
    rings.forEach(ring => ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length], x = Math.max(x0, at(Math.min(a[0], b[0]))), y = Math.max(y0, at(Math.min(a[1], b[1])));
      if (x <= x1 && y <= y1 && at(Math.max(a[0], b[0])) >= x0 && at(Math.max(a[1], b[1])) >= y0) edges.push({a, b, x, y});
    }));
    edges.sort((a, b) => a.x - b.x || a.y - b.y);
    for (const {a, b} of edges) {
      const da = p.bore && axis(a), db = p.bore && axis(b);
      if (p.bore && da.d < p.bore && db.d < p.bore) {
        const [q, far] = da.d >= db.d ? [a, da] : [b, db], d = p.bore - far.d;
        if (d < best.d) best = {d, at: out(q, far, (p.bore + far.d) / 2)};
        continue;
      }
      for (let e = 0; e < K.sideCount(p); e++) { const c = between(K.sideA(p, e), K.sideB(p, e), a, b), d = Math.max(0, c.d - p.radius); if (d < best.d) best = {d, at: c.at}; }
    }
    if (!best.d) return best;
  }
  return best;
}
// The findings as text, one for each polygon and object (and its hole): the least gap, of equal ones the first met.
function plain({doc, defs, rules, p}) {
  const C = R.compiled(doc, {rules, defs, project: p}), CR = C.byType.clearance, reach = Math.max(...CR.map(K.clearanceMax)), wide = Math.max(1, reach * 4), out = new Map();
  const features = K.extract(doc, defs, {planeHoles: true, copperOnly: true}).copper;
  for (const r of WaffleCopper.regions(doc)) {
    if (!r.count) continue;
    const idx = K.copperIndex(r.layer), polygon = doc.items.find(i => i.id === r.polygon), pour = K.copperSubject(polygon, null, "polygon"), b = r.bounds;
    const rings = P0.contours(r).map(c => Array.from({length: c.length >> 1}, (_, i) => [c[2 * i], c[2 * i + 1]])), from = (v, low) => Math.max(Math.floor(v / wide), Math.floor((low - reach) / wide));
    const near = features.map((f, n) => ({f, n})).filter(({f}) => f.net !== r.net && idx >= f.span[0] && idx <= f.span[1] && !(f.box[0] > b[2] + reach || f.box[2] < b[0] - reach || f.box[1] > b[3] + reach || f.box[3] < b[1] - reach));
    near.sort((x, y) => from(x.f.box[0], b[0]) - from(y.f.box[0], b[0]) || from(x.f.box[1], b[1]) - from(y.f.box[1], b[1]) || x.n - y.n);
    for (const {f} of near) {
      const rule = C.clearanceRule(pour, f), need = K.clearanceGap(rule, "poly", f.ck), holeNeed = f.planeHole && K.clearanceLimit(rule, "poly", "hole") || 0;
      const g = gap(f, rings, need, Math.max(.5, reach * 2)), less = g.d + K.EPS < need, h = !less && holeNeed > need + K.EPS ? gap(f.planeHole, rings, holeNeed, Math.max(.5, reach * 2)) : null;
      const v = less ? {...g, need} : h && h.d + K.EPS < holeNeed ? {...h, need: holeNeed, hole: true} : null, key = r.polygon + "|" + f.obj + "|" + !!v?.hole;
      if (v && !(out.get(key)?.d <= v.d)) out.set(key, {...v, id: r.polygon, otherId: f.id});
    }
  }
  return [...out.values()].map(v => JSON.stringify([v.id, v.otherId, v.hole ? "Hole clearance" : "Pour clearance", v.d, v.need, v.at])).sort();
}
const text = r => r.violations.filter(v => v.what !== "Polygon clearance").map(v => JSON.stringify([v.id, v.otherId, v.what, v.actual, v.required, v.at])).sort();

// ---- the boards: copper with voids, and vias, tracks, pads (slots too) and parts at its edges, inside it and away
const NETS = ["GND", "A", "B"];
function board(seed) {
  const r = random(seed), p = Waffle.project("Plain " + seed), doc = p.documents.find(d => d.kind === "pcb"), size = r.pick([12, 12, 40, 600]), clear = r.pick([.1, .2, .5]), x0 = r.pick([0, 0, 1000]);
  const defs = new Map([["d", {id: "d", name: "d", pins: [], footprint: {pads: Array.from({length: 3}, (_, k) => ({number: String(k + 1), x: k - 1, y: r.range(-.5, .5), w: r.range(.3, .8), h: r.range(.3, .8), angle: r.pick([0, 45]), shape: r.pick(["rect", "round", "oval", "roundrect"]), layer: r.pick(["Top", "Multi"]), drill: 0})), shapes: []}}]]);
  for (const pad of defs.get("d").footprint.pads) if (pad.layer === "Multi") pad.drill = Math.min(pad.w, pad.h) / 2;
  p.library = [...defs.values()];
  const rules = R.migrate({...R.defaults(), defaults: {...R.defaults().defaults, clearance: clear}});
  if (seed % 3 === 0) rules.list.find(x => x.type === "clearance").objects = {"poly-hole": clear * 4};
  doc.outline = [[x0 - 1, -1], [x0 + size + 1, -1], [x0 + size + 1, size + 1], [x0 - 1, size + 1]];
  const b = {r, p, doc, defs, rules, size, x0, seq: 0, n: 0, session: D.session()};
  for (const [id, layer] of [["one", "Top"], ["two", "Top"], ["under", "Bottom"]]) doc.items.push(P.make([[x0, 0], [x0 + size, 0], [x0 + size, size], [x0, size]], {id, net: "GND", layer, clearance: clear}));
  b.pour = () => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [["one", 0], ["two", 1], ["under", 2]].map(([polygon, k]) => copper(b, polygon, k))}; };
  b.pour();
  for (let k = r.pick([3, 12, 40, 160]); k > 0; k--) doc.items.push(item(b));
  return b;
}
function copper({r, size, x0}, polygon, k) {
  const ring = (x, y, q, n) => Array.from({length: n}, (_, i) => { const a = i / n * 2 * Math.PI, z = q * r.range(.6, 1); return [x + z * Math.cos(a), y + z * Math.sin(a)]; });
  const at = () => [x0 + r.range(0, size), r.range(0, size)], rings = [r() < .4 ? [[x0, 0], [x0 + size, 0], [x0 + size, size], [x0, size]] : ring(...at(), size * r.range(.2, .6), 3 + r.int(60))];
  // (tall teeth: edges the height of the board)
  if (r() < .3) for (let i = 0; i < 12; i++) { const x = x0 + (i + .3) * size / 12; rings.push([[x, 1], [x + .3, 1], [x + .3, size - 1], [x, size - 1]]); }
  for (let n = r.int(12); n > 0; n--) rings.push(ring(...at(), r.range(.2, 1.5), 3 + r.int(12)));
  return P0.regionLike(null, rings, k === 2 ? "Bottom" : "Top", "GND", {polygon});
}
function item(b) {
  const {r, doc} = b, id = "i" + b.n++, net = r.pick(NETS), region = r.pick(WaffleCopper.regions(doc)), ring = r.pick(P0.contours(region)), i = r.int(ring.length >> 1), j = (i + 1) % (ring.length >> 1), t = r.pick([0, .5, r()]);
  // On an edge of the copper or a vertex of it, or up to a little beyond the clearance from there.
  const x = ring[2 * i] + t * (ring[2 * j] - ring[2 * i]) + r.pick([0, r.range(-1, 1)]), y = ring[2 * i + 1] + t * (ring[2 * j + 1] - ring[2 * i + 1]) + r.pick([0, r.range(-1, 1)]), layer = r.pick(["Top", "Bottom"]);
  switch (r.int(8)) {
    case 0: return {id, kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: r.pick([.3, .5])};
    case 1: return {id, kind: "track", layer, net, width: .2, points: [[x, y], [x + r.range(-3, 3), y + r.range(-3, 3)], [x + 1, y]]};
    case 2: return {id, kind: "track", layer, net, width: .3, points: [[x, y], [x, y]]};
    case 3: return {id, kind: "pad", number: "1", layer, net, x, y, w: r.range(.3, 2), h: r.range(.3, 2), angle: r.pick([0, 30, 45]), shape: r.pick(["rect", "round", "oval", "roundrect", "octagon"])};
    case 4: { const w = r.range(1, 3), h = r.range(1, 3); return {id, kind: "pad", number: "1", layer: "Multi", net, x, y, w, h, angle: r.pick([0, 45]), shape: r.pick(["rect", "round", "oval"]), plated: true, drill: Math.min(w, h) * r.pick([.3, .8]), ...(r() < .5 && {slotLength: Math.max(w, h) * .8, slotAngle: r.pick([0, 90])})}; }
    case 5: return {id, kind: "track", layer, net, width: .2, points: [[x, y], [x + 2, y]], arc: true, sweep: 120, curve: 60};
    // (an L of several convex pieces)
    case 6: { const w = r.pick([1, -1]) * r.range(1, 3), h = r.range(1, 3); return {id, kind: "graphic", net, layer, closed: true, fill: true, width: 0, points: [[x, y], [x + w, y], [x + w, y + .4], [x + .4 * Math.sign(w), y + .4], [x + .4 * Math.sign(w), y + h], [x, y + h]]}; }
    default: return {id, kind: "part", def: "d", ref: "U" + b.n, x, y, angle: r.pick([0, 90, 45]), layer: r.pick(["Top", "Bottom"]), pinNets: {1: r.pick(NETS), 2: r.pick(NETS), 3: r.pick(NETS)}};
  }
}
// An edge a little nearer than the clearance, on each side of one via, wherever the cells of the search begin.
// (at .35 the cells are .7 wide, and 29 * .7 / .7 is a little less than 29)
for (const clear of [.2, .35]) {
  const doc = Waffle.sheet("pcb", "sides"), rules = R.migrate({...R.defaults(), defaults: {...R.defaults().defaults, clearance: clear}});
  let checks = 0;
  for (let k = 0; k < 40; k++) for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = 20 + k * .05, y = 20 + k * .05, near = .3 + clear - .015, at = (a, b) => [x + a * ux - b * uy, y + a * uy + b * ux];
    doc.items = [P.make([[0, 0], [60, 0], [60, 60], [0, 60]], {id: "P", net: "GND", layer: "Top", clearance: clear}), {id: "v", kind: "via", layer: "Multi", net: "A", x, y, diameter: .6, drill: .3}];
    doc.pcbDrawing = {...doc.pcbDrawing, pours: [P0.regionLike(null, [[at(near, -5), at(near + 9, -5), at(near + 9, 5), at(near, 5)]], "Top", "GND", {polygon: "P"})]};
    const session = D.session(), ids = new Set(["v"]), items = new Map([["v", doc.items[1]]]);
    let r;
    for (let seq = 0; seq < 3; seq++) r = run(session.steps(doc, new Map(), rules, {key: "k", seq, changes: {ids, items}}));
    assert.equal(r.mode, "incremental");
    assert.deepEqual(text(r), plain({doc, defs: new Map(), rules}), "side " + [ux, uy] + " at " + x);
    assert.equal(r.violations.length, 1); checks++;
    items.set("v", {...doc.items[1], net: "GND"});
    const own = run(session.steps({...doc, items: [doc.items[0], items.get("v")]}, new Map(), rules, {key: "k", seq: 3, changes: {ids, items}}));
    assert.deepEqual([own.violations.length, own.checked], [0, 1], "copper of the pour's own net: the region counts as checked");
  }
  console.log("ok - an edge just inside the clearance is found on every side (" + checks + " at a clearance of " + clear + ")");
}
{
  // Which points lie in copper: the table against inside(), on rings and points that lie on their vertices, right ends,
  // edges and level edges, one rounding step to either side of them, in one row, far off, and nowhere.
  const r = random(7), table = D.pointTable(), n = {points: 0, inside: 0, ways: 0, none: 0};
  const next = v => { if (!v) return r.pick([5e-324, -5e-324]); const f = new Float64Array([v]), b = new BigInt64Array(f.buffer); b[0] += r() < .5 ? 1n : -1n; return f[0]; };
  for (let k = 0; k < 5000; k++) {
    const o = r.pick([0, 0, 1e3, -1e6, 1e9]), oy = r.pick([0, o, -o]), s = r.pick([.001, 1, 10, 500]), snap = r() < .5 ? v => Math.round(v * 4 / s) * s / 4 : v => v, big = k % 500 === 0;
    const rings = Array.from({length: r.pick([1, 1, 2, 12])}, () => {
      const m = r.pick([1, 2, 3, 4, 9, 60, big ? 5000 : 30]), cx = r.range(-s, s), cy = r.range(-s, s), q = s * r.pick([.05, .5, 1.5]), g = [];
      for (let i = 0; i < m; i++) { const a = i / m * 2 * Math.PI, z = q * (r() < .5 ? 1 : r()); g.push(o + snap(cx + z * Math.cos(a)), oy + snap(cy + z * Math.sin(a) * r.pick([1, 1, 0]))); }
      return Float64Array.from(r() < .2 ? [...g, g[0], g[1]] : g);
    });
    const flat = r() < .15 ? oy + snap(r.range(-s, s)) : null, pts = Array.from({length: r.pick([1, 1, 2, 3, 20, big ? 4000 : 50])}, () => {
      const g = r.pick(rings), a = 2 * r.int(g.length >> 1), b = (a + 2) % g.length, t = r(), on = [g[a] + t * (g[b] - g[a]), g[a + 1] + t * (g[b + 1] - g[a + 1])];
      const p = r.pick([[g[a], g[a + 1]], [Math.max(g[a], g[b]), g[a + 1]], [(g[a] + g[b]) / 2, (g[a + 1] + g[b + 1]) / 2], on, [next(on[0]), on[1]], [r.range(o - 2 * s, o + 2 * s), g[a + 1]],
        [o + snap(r.range(-2 * s, 2 * s)), oy + snap(r.range(-2 * s, 2 * s))], [next(g[a]), g[a + 1]], [g[a], next(g[a + 1])], [0, -0]]);
      return flat == null ? p : [p[0], flat + (r() < .3 ? r.pick([0, 1e-7, 9e-7]) : 0)];
    });
    if (r() < .1) pts.push([o + 40 * s, oy + 4000 * s]);
    // (an edge from far to the left ends here: its crossing, near that end, may be rounded to beyond it)
    if (r() < .5) { const x = s * r() * .001, y = oy + s * r(), far = x - s * r.range(1, 900); rings.push(Float64Array.of(far, y - s, x, y, far, y + s * r())); for (const past of [0, 1e-16, 1e-15, 1e-14, 1e-13]) pts.push([x + past * s, next(y)], [x + past * s, y + r.range(-1e-13, 1e-13) * s]); }
    if (r() < .1) pts.push(r.pick([[1e308, -1e308], [-1e308, oy]]), [o, 1e308]);
    // (a damaged item's: it is no error, and spoils no other point's answer)
    if (r() < .2) { pts.push(r.pick([[NaN, oy], [o, NaN], [Infinity, oy], [-Infinity, rings[0][1]], [o, undefined], [o, -Infinity]])); n.none++; }
    const boxes = rings.map(g => { const x = g.filter((_, i) => !(i % 2)), y = g.filter((_, i) => i % 2); return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)]; });
    table.start();
    for (const q of pts) table.add(...q);
    for (const way of table.answer(r() < .3 ? () => rings : met => rings.map((g, i) => met(...boxes[i]) ? g : null), "way")) { assert.equal(way, "way"); n.ways++; }
    for (const q of pts) { const is = D.inside(...q, rings); assert.equal(table.has(...q), is, "rings " + k + ", point " + q); n.points++; if (is) n.inside++; }
    // (one never given is a mistake of the caller)
    const [x, y] = pts[0];
    if (Number.isFinite(x + y) && !pts.some(q => q[0] === x + s && q[1] === y)) assert.throws(() => table.has(x + s, y), /not given/);
    for (const q of pts.slice(-3)) { table.start(); table.add(...q); for (const way of table.answer(() => rings, 1)) n.ways += way; assert.equal(table.has(...q), D.inside(...q, rings), "rings " + k + ", point " + q + " alone"); }
  }
  assert.ok(n.inside > 5000 && n.ways > 20 && n.none > 500, JSON.stringify(n));
  console.log("ok - the table of points answers as the crossing of every edge does: " + JSON.stringify(n));
}
{
  // The table gives way after a fixed amount of work, whatever is large: the points of one row in no order, the edges of
  // one ring, how many rings there are, those beside a crowded row that no point meets. (What it may do beyond that is
  // to look for a point that one ring meets.) Until it is done it answers for none, and it can begin again half way.
  const SLICE = 65536, r = random(3), slots = (n, y0, y1) => Array.from({length: n}, (_, k) => Float64Array.of(20 + k, y0, 20.1 + k, y0, 20.1 + k, y1, 20 + k, y1));
  const row = (n, y = () => 50) => Array.from({length: n}, (_, k) => [r.range(0, 10), y(k)]), comb = Float64Array.from({length: 400000}, (_, i) => i % 2 ? i % 4 === 1 ? 40 : 60 : 10 + i * 1e-5);
  const bounds = g => { const b = [Infinity, Infinity, -Infinity, -Infinity]; g.forEach((v, i) => { b[i % 2] = Math.min(b[i % 2], v); b[2 + i % 2] = Math.max(b[2 + i % 2], v); }); return b; };
  const cases = {"a crowded row": [row(100000), [comb.slice(0, 40)], 4e6], "a row in order": [row(150000).sort((a, b) => a[0] - b[0]), [comb.slice(0, 8)], 8e5], "tall slots beside a row": [row(4000), slots(1000, 2, 98), 9e6], "one point beside a comb": [[[5, 50]], [comb], 2.1e5], "many points beside a comb": [row(20), [comb], 5e6],
    "many small rings": [row(20), slots(200000, 45, 48), 2.1e5], "rings that no point of the row meets": [[...row(4000, k => 50 + k * 1e-6), [5, 3000]], slots(1000, 50.1, 50.5), 4.1e6]};
  for (const [name, [pts, rings, most]] of Object.entries(cases)) {
    const table = D.pointTable(), boxes = rings.map(bounds), lie = met => rings.map((g, k) => met(...boxes[k]) ? g : null), some = pts.filter((_, k) => k % Math.ceil(pts.length / 10) === 0);
    let look = 0;
    const one = function* (met) { for (let k = 0; k < rings.length; k++) { const from = table.looks, meets = met(...boxes[k]); look = Math.max(look, table.looks - from); yield meets ? rings[k] : null; } };
    table.start(); for (const q of pts) table.add(...q);
    let was = table.looks, longest = 0, ways = 0;
    const cut = () => { longest = Math.max(longest, table.looks - was); was = table.looks; }, first = was;
    for (const way of table.answer(one, "way")) { cut(); if (!ways++) assert.throws(() => table.has(...pts[0]), /complete/, name + ", " + way); }
    cut();
    const total = was - first;
    assert.ok(longest <= SLICE + look + 2 && ways <= Math.ceil((total + pts.length) / SLICE), name + ": " + longest + " at once, " + ways + " times, of " + total);
    assert.ok(ways && total < most, name + ": " + total);
    for (const q of some) assert.equal(table.has(...q), D.inside(...q, rings), name);
    // Stopped half way and begun again with other points beside other copper: nothing of the first is left.
    table.start(); for (const q of pts) table.add(...q);
    for (let it = table.answer(lie, 0), k = 0; k <= ways >> 1; k++) it.next();
    table.start(); for (const q of [[15, 50], [25, 50.5], [5, 50]]) table.add(...q);
    assert.throws(() => table.has(15, 50), /complete/);
    const other = [Float64Array.of(0, 0, 16, 0, 16, 100, 0, 100)];
    for (const way of table.answer(() => other)) assert.fail("a small answer gives way: " + way);
    assert.deepEqual([[15, 50], [25, 50.5], [5, 50]].map(q => table.has(...q)), [true, false, true], name);
  }
  console.log("ok - the table of points gives way after a fixed amount of work, and begins again half way");
}
const totals = {findings: 0, holes: 0, full: 0, incremental: 0};
for (let seed = 1; seed <= 90; seed++) {
  const b = board(seed), {r, doc, defs, p} = b;
  // How many regions an incremental check reads for the objects changed: those within reach of one.
  const near = ids => { const features = K.extract(doc, defs, {planeHoles: true, copperOnly: true}).copper.filter(f => ids.includes(f.id)), reach = Math.max(...R.compiled(doc, {rules: b.rules, defs, project: p}).byType.clearance.map(K.clearanceMax));
    return WaffleCopper.regions(doc).filter(({bounds: q}) => features.some(({box}) => box[0] <= q[2] + reach && box[2] >= q[0] - reach && box[1] <= q[3] + reach && box[3] >= q[1] - reach)).length; };
  const check = (ids, what, poured = true) => {
    const got = run(b.session.steps(doc, defs, b.rules, {project: p, key: "k", seq: b.seq++, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))}})), want = plain(b);
    assert.deepEqual(text(got), want, "seed " + seed + ": " + what);
    if (got.mode === "incremental" && !poured) assert.equal(got.checked, near(ids), "seed " + seed + ": " + what + ": regions read");
    totals.findings += want.length; totals.holes += want.filter(v => v.includes("Hole")).length; totals[got.mode]++;
    return want;
  };
  check([], "the first check"); check([], "the first that is kept");
  for (let step = 0; step < 6; step++) {
    const ids = [], some = r.pick([0, 1, 4, 30]);
    doc.items = doc.items.map(i => i.kind === "polygon" || ids.length >= some || r() < .5 ? i : (ids.push(i.id), {...item(b), id: i.id}));
    const pour = !ids.length || r() < .3;
    if (pour) b.pour();
    check(ids, "step " + step + ", " + ids.length + " objects changed", pour);
  }
  doc.pcbDrawing = {...doc.pcbDrawing, pours: WaffleCopper.regions(doc).map((r, k) => k === 2 ? copper(b, "under", k) : r)};
  assert.ok(run(b.session.steps(doc, defs, b.rules, {project: p, key: "k", seq: b.seq, changes: {ids: new Set(), items: new Map()}})).checked <= 1, "one pour changed: no other is read");
  // (another clearance: the arrays of the run before are of another cell)
  b.rules = R.migrate({...b.rules, list: b.rules.list.map(x => x.type === "clearance" ? {...x, gap: x.gap * 3} : x)});
  check([], "a clearance three times as wide");
  // (which of an object's lands at one gap it meets first depends on a hash of their cells: its places are not compared)
  const gaps = list => list.map(v => JSON.stringify(JSON.parse(v).slice(0, 5))).sort();
  assert.deepEqual(gaps(text(D.verify(doc, defs, b.rules, {project: p}))), gaps(plain(b)), "seed " + seed + ": the whole check");
}
assert.ok(totals.findings > 5000 && totals.holes > 100 && totals.incremental > 300 && totals.full >= 180, JSON.stringify(totals));
console.log("ok - the check finds what a plain one finds, to the bit: " + JSON.stringify(totals));
