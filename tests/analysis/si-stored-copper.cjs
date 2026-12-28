"use strict";
// The copper index of the return-path checks over poured copper held as runs (si.js ringGridSteps, pcb-pours.js
// storedRings): it reads the vertices where they are stored and decodes no region, and it answers as a plain walk of
// every decoded edge does, and exactly as the index of the same regions held as text.
// Run: node tests/analysis/si-stored-copper.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "stackup", "impedance", "rigid-flex", "rules", "si"]) require(appFile(m + ".js"));
const P = WafflePCBPours;
let seed = 5;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const round = (cx, cy, radius, n) => Array.from({length: n}, (_, k) => [cx + radius * Math.cos(2 * Math.PI * k / n), cy + radius * Math.sin(2 * Math.PI * k / n)]);
const plane = (x, y, w, h, step, n) => {
  const holes = [];
  for (let i = 1; i < w / step - 1; i++) for (let j = 1; j < h / step - 1; j++) if (r() < .8) holes.push(round(x + i * step + r() * .1, y + j * step, step * (.2 + r() * .2), 3 + Math.floor(r() * n)));
  return [[[x, y], [x + w, y], [x + w, y + h], [x + w / 2, y + h - .4], [x, y + h]], ...holes];
};
// A plane of many runs (over 65,536 vertices), a small one that shares its corner, a single triangle, and one with a true arc.
const shapes = [plane(0, 0, 60, 40, .7, 60), plane(58, 38, 9, 7, .9, 12), [[[70, 1], [73, 1], [71, 3]]], [round(75, 20, 4, 90), round(75, 20, 1, 30)]];
const held = shapes.map((rings, k) => P.regionLike([], rings, "Inner 1", "N" + k, k === 3 ? {arcs: [0, 0, 30, 75, 20]} : undefined));
const text = held.map(region => ({...region}));
assert.ok(held.every(region => P.copperOf(region)) && text.every(region => !P.copperOf(region)));
assert.ok(P.runsOf(held[0]).length > 1 && P.runsOf(held[2]).length === 1);

// The stored vertices are contours()', ring by ring and edge by edge.
const E = new Float64Array(4), Q = new Float64Array(1000);
for (const region of held) {
  const stored = P.storedRings(region), rings = P.contours(region);
  assert.equal(stored.count, rings.length);
  rings.forEach((xy, z) => {
    const n = xy.length / 2;
    assert.equal(stored.ring(z, Q), n); assert.equal(stored.start[z + 1] - stored.start[z], n + 1);
    assert.deepEqual([...Q.subarray(0, 2 * n + 2)], [...xy, xy[0], xy[1]]);
    for (let i = 0; i < n; i++) { stored.edge(stored.start[z] + i, E); assert.deepEqual([...E], [xy[2 * i], xy[2 * i + 1], xy[2 * ((i + 1) % n)], xy[2 * ((i + 1) % n) + 1]]); }
  });
}
assert.equal(P.storedRings(text[0]), null, "a region held as text has no stored rings");
{
  // Copper that contours() refuses is not read in place either.
  const spoiled = value => {
    const [run] = P.copperRuns(P.copperOf(held[2])), bytes = run.bytes.slice(), view = new DataView(bytes.buffer);
    if (value === "count") view.setUint32(0, 2, true); else if (value !== "short") view.setFloat64(4, value, true);
    return P.fromRuns({layer: "Inner 1", net: "N", count: 1}, ["bad"], new Map([["bad", {...run, key: "bad" + value, bytes: value === "short" ? bytes.slice(0, bytes.length - 8) : bytes}]]));
  };
  for (const value of [NaN, Infinity, 1e14, "count", "short"]) {
    const bad = spoiled(value); assert.throws(() => P.contours(bad));
    const index = SI([bad, held[3]]); assert.equal(index.regions, 1, "a region with a bad vertex or count (" + value + ") is left out"); assert.equal(index.net(index.at(75, 23)), "N3");
  }
}

function SI(pours) { return WaffleSI.copperIndex({kind: "pcb", id: "b", items: [], outline: [], pcbDrawing: {pours}}, new Map(), "Inner 1", "Signal", new Set()); }
P.release(held, []);
const fresh = shapes.map((rings, k) => P.regionLike([], [rings[0].map(([x, y]) => [x + 1e-3, y]), ...rings.slice(1)], "Inner 1", "N" + k, k === 3 ? {arcs: [0, 0, 30, 75 + 1e-3, 20]} : undefined)), before = P.runStats().vertices;
SI(fresh).at(10, 10);
assert.equal(P.runStats().vertices, before, "no ring was decoded for the index (including arc-bearing regions)");

const stored = SI(held), plain = SI(text), edges = held.slice(0, 3).flatMap((region, k) => P.contours(region).flatMap(xy => Array.from({length: xy.length / 2}, (_, i) => {
  const j = (i + 1) % (xy.length / 2); return [xy[2 * i], xy[2 * i + 1], xy[2 * j], xy[2 * j + 1], k];
})));
const chordCount = held.reduce((n, reg) => n + P.contours(reg).reduce((m, xy) => m + xy.length / 2, 0), 0);
assert.equal(stored.edges, plain.edges);
assert.equal(stored.edges, chordCount - 28, "held[3] replaces 30 chords with 2 quadrant arcs");
const covers = (x, y) => { const odd = [0, 0, 0]; for (const [ax, ay, bx, by, k] of edges) if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) odd[k] ^= 1; return odd.indexOf(1); };
const crosses = (ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, out = [];
  for (const [px, py, qx, qy] of edges) {
    const ex = qx - px, ey = qy - py, den = dx * ey - dy * ex; if (Math.abs(den) < 1e-15) continue;
    const t = ((px - ax) * ey - (py - ay) * ex) / den, u = ((px - ax) * dy - (py - ay) * dx) / den;
    if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-12 && u <= 1 + 1e-12) out.push(t);
  }
  return out.sort((a, b) => a - b);
};
let inside = 0, found = 0;
for (let k = 0; k < 20000; k++) {
  const on = k % 5 ? null : edges[Math.floor(r() * edges.length)], x = on ? on[0] + r() * .02 - .01 : r() * 84 - 2, y = on ? on[1] : r() * 50 - 2, at = stored.at(x, y);
  assert.equal(at, plain.at(x, y));
  const inPlainRegions = x < 70;
  if (k < 600 && inPlainRegions) assert.equal(at, covers(x, y), "the region at " + x + ", " + y);
  const a = r() * 7, d = r() < .1 ? 60 : 3, bx = x + d * Math.cos(a), by = k % 7 ? y + d * Math.sin(a) : y, cuts = stored.cuts(x, y, bx, by, []);
  assert.deepEqual(cuts, plain.cuts(x, y, bx, by, []));
  if (k < 600 && Math.max(x, bx) < 70) assert.deepEqual(cuts.slice().sort((a, b) => a - b), crosses(x, y, bx, by), "the copper edges crossed");
  if (at >= 0) inside++; found += cuts.length;
}
assert.ok(inside > 5000 && found > 20000);
// A point that is not a number is on no copper, whatever covers the first column of its row.
let firstColumn = 0;
for (let y = .1; y < 40; y += .1) {
  if (stored.at(1e-6, y) >= 0) firstColumn++;
  for (const [x, y2] of [[NaN, y], [y, NaN], [NaN, NaN]]) { assert.equal(stored.at(x, y2), -1); assert.equal(plain.at(x, y2), -1); }
}
assert.ok(firstColumn > 100);
// A region rewritten in place while its grid is built in slices is indexed again at the next build: the part is
// stamped with the count its rings were read at.
for (const at of [0, 1]) {
  const square = (x, y, w) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w]];
  const a = {...P.regionLike([], [square(0, 0, 30)], "Inner 1", "GND")}, next = P.regionLike([], [square(0, 0, 30), square(8, 3, 4)], "Inner 1", "GND");
  const doc = {kind: "pcb", id: "b", outline: square(0, 0, 60), items: [{id: "t", kind: "track", net: "S", layer: "Top", width: .2, points: [[5, 5], [15, 5]]}],
    stackup: {version: 1, layers: WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]).layers}, pcbDrawing: {pours: [a, P.regionLike([], [square(40, 0, 5)], "Inner 1", "VCC")]}};
  const real = performance.now, copper = new Map();
  let clock = 0;
  performance.now = () => clock += 3; // every look at the clock ends a slice
  try {
    const build = mid => {
      const steps = (function* () { const context = yield* WaffleSI.contextSteps(doc, new Map(), {copper}); return yield* WaffleSI.netSteps(context, "S", {}); })();
      let slices = 0;
      for (let step = steps.next(); !step.done; step = steps.next()) mid?.(slices++);
      return slices;
    };
    assert.ok(build(k => { if (k === at) { a.data = next.data; a.count = next.count; } }) > at, "the region was rewritten during the build");
    doc.pcbDrawing.pours[1] = P.regionLike([], [square(41, 0, 5)], "Inner 1", "VCC"); // another region of the layer is refilled
    build();
    const index = copper.get("Inner 1").index;
    assert.equal(index.edges, 12, "the rewritten region's own rings are indexed");
    assert.equal(index.at(10, 5), -1, "its new hole is a hole");
  } finally { performance.now = real; }
}
// The openings of a hatched pour are no voids: a trace over the hatch keeps its reference. The clearance of a via is one.
{
  require(appFile("polygon-pour.js"));
  const board = fillMode => {
    const d = Waffle.sheet("pcb", "Hatch");
    d.outline = [[0, 0], [60, 0], [60, 20], [0, 20]];
    d.items.push({id: "g", kind: "via", x: 5, y: 4, diameter: .6, drill: .3, net: "GND", layer: "Multi"}, {id: "v", kind: "via", x: 30, y: 6, diameter: 1.4, drill: .3, net: "OTHER", layer: "Multi"},
      {id: "t", kind: "track", net: "S", layer: "Top", width: .1, points: [[5, 10.13], [25, 10.13], [27, 12], [55, 12]]}, {id: "u", kind: "track", net: "OVER", layer: "Top", width: .1, points: [[25, 6.9], [35, 6.9]]},
      {id: "p", kind: "polygon", net: "GND", layer: "Bottom", points: [[1, 1], [59, 1], [59, 19], [1, 19]], fillMode, hatchPitch: .5, hatchWidth: .15, hatchAngle: 45});
    d.pcbDrawing = {pours: WafflePolygonPour.pour(d, null, d.items.at(-1), {})};
    return WaffleSI.analyze(d, new Map(), {boardNetsDoc: d}).events.filter(e => e.kind === "void" || e.kind === "partial").map(e => e.net);
  };
  assert.deepEqual([...new Set(board("solid"))], ["OVER"]);
  assert.deepEqual([...new Set(board("hatched"))], ["OVER"]);
}
