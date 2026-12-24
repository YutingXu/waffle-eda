"use strict";
// WafflePCBPours.edgeBands: is a point inside a region's rings. The answers are the same whether its arrays are made
// for the call or are a scratch the caller keeps, whatever region the scratch held before.
const assert = require("node:assert/strict");
require("../e2e/modules.cjs").load(require("node:path").resolve(__dirname, "../.."));
const {edgeBands} = WafflePCBPours;
let seed = 7;
const rnd = n => { seed = seed * 48271 % 2147483647; return seed % n; };
const boundsOf = rings => rings.reduce((b, r) => { for (let i = 0; i < r.length; i += 2) b = [Math.min(b[0], r[i]), Math.min(b[1], r[i + 1]), Math.max(b[2], r[i]), Math.max(b[3], r[i + 1])]; return b; }, [Infinity, Infinity, -Infinity, -Infinity]);
// The rule itself, over every edge.
const even = (rings, x, y) => {
  let odd = false;
  for (const r of rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) if (WaffleGeometry.crosses(x, y, r[i], r[i + 1], r[j], r[j + 1])) odd = !odd;
  return odd;
};
// Corners on whole and half millimetres, so that they and level edges fall on the borders of bands 0.5 and 1 high.
const random = (n, size) => Array.from({length: n}, () => Float64Array.from({length: 2 * (3 + rnd(size))}, () => (rnd(41) - 20) / 2));
const cases = [
  [[0, 0, 10, 0, 10, 10, 0, 10]],
  [[-4, -4, 4, -4, 4, 4, -4, 4], [-4, -2, 0, -2, 0, 2, -4, 2]], // a hole that touches the outline along a side
  [[0, 0, 8, 0, 8, 8, 0, 8], [0, 0, 4, 2, 2, 4]], // and one at a corner
  [[1, 1, 5, 1, 1, 1]], [[2, 2, 2, 2, 2, 2]], [[0, 0, 3, 3, 0, 0, 3, 3]], // no area
  [[0, 0, 6, 0, 6, 1, 3, 1, 3, 2, 6, 2, 6, 3, 0, 3]], // level sides on the bands' borders
  [], [[]],
].map(rings => rings.map(r => Float64Array.from(r)));
for (let k = 0; k < 150; k++) cases.push(random(1 + rnd(4), k % 3 ? 6 : 60));

const kept = {}, contact = {};
let inside = 0, asked = 0;
cases.forEach((rings, k) => {
  const pts = [[NaN, 1], [1, NaN], [1, Infinity], [1, -Infinity], [1e6, 0], [0, -1e6]];
  for (const r of rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) pts.push([r[i], r[i + 1]], [(r[i] + r[j]) / 2, (r[i + 1] + r[j + 1]) / 2], [r[i] - 1e-9, r[i + 1]], [r[i] + .25, r[i + 1] + .25]);
  for (let i = 0; i < 40; i++) pts.push([(rnd(90) - 45) / 4, (rnd(90) - 45) / 4]);
  const h = [.5, 1, 3.7][k % 3], plain = edgeBands(rings, h), own = edgeBands(rings, h, undefined, kept), fresh = edgeBands(rings, h, undefined, {});
  for (const [x, y] of pts) {
    const want = even(rings, x, y);
    assert.equal(plain.inside(x, y), want, `case ${k} at ${x}, ${y}`);
    assert.equal(own.inside(x, y), want, `case ${k} at ${x}, ${y}, with a scratch other regions were read into`);
    assert.equal(fresh.inside(x, y), want, `case ${k} at ${x}, ${y}, with a new scratch`);
    asked++; if (want) inside++;
  }
  if (!rings.some(r => r.length)) return;
  const b = boundsOf(rings), given = edgeBands(rings, null, b), again = edgeBands(rings, null, b, contact);
  for (const [x, y] of pts) assert.equal(again.inside(x, y), given.inside(x, y), `case ${k} at ${x}, ${y}, by the region's bounds`);
});
assert.ok(inside > 1000 && asked - inside > 1000, "points inside and outside: " + inside + " of " + asked);
console.log("ok - the same points are inside with a scratch and without, over " + cases.length + " regions, those of no area and level edges included");

{
  // The arrays stay the scratch's, and what an earlier region's call returned is over.
  const scratch = {}, big = random(3, 60), small = cases[0];
  const first = edgeBands(big, 1, undefined, scratch), {edges, rows} = scratch;
  first.inside(1, 1);
  const held = rows.held, second = edgeBands(small, 1, undefined, scratch);
  assert.ok(scratch.edges === edges && scratch.rows === rows && rows.held === held, "a smaller region makes no array");
  assert.throws(() => first.inside(1, 1), /another region/);
  assert.equal(second.inside(1, 1), true);
  const grown = random(1, 3).concat(Float64Array.from({length: edges.length / 5 * 2 + 2}, (_, i) => i % 7));
  edgeBands(grown, 1, undefined, scratch);
  assert.ok(scratch.edges.length >= 2 * edges.length, "and a larger one doubles them");
  // Without one, each call has its own, with the flat edges and lists the contact search reads.
  const a = edgeBands(small, 1), b = edgeBands(big, 1);
  assert.ok(a.edges !== b.edges && a.lists instanceof Map && a.edges.length === 20);
  assert.equal(a.inside(1, 1), true);
}
console.log("ok - a scratch keeps its arrays from region to region, and an earlier region's answers end");
