"use strict";
// Component records a content cache keeps packed (polygon-pour.js PourCore keptRows): unpacked,
// with and without a shape map, they are the records that went in, word for word. The records
// run along edges forwards and backwards, jump short and far, keep or change their tag and
// shape, and reach the coordinate limits; records whose shapes fall, or that pack to little,
// stay as they came.
// Run: node tests/pcb/pour-kept-rows.cjs
const assert = require("node:assert/strict");
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const C = WafflePolygonPour._internal.core;
let seed = 0xC0DE;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
const LIMIT = 1 << 24;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

// Records the way a solve writes them: per shape, runs along edges in either direction.
function records(n, spread) {
  const out = [];let s = 0, x = rnd(2 * spread) - spread, y = rnd(2 * spread) - spread, tag = 0;
  const step = () => rnd(8) === 0 ? rnd(2 * LIMIT) - LIMIT : rnd(9) === 0 ? rnd(200000) - 100000 : rnd(64) - 32;
  const clamp = v => Math.max(-LIMIT, Math.min(LIMIT, v));
  for (let k = 0; k < n; k++) {
    if (rnd(6) === 0) s += rnd(4) === 0 ? 1 + rnd(5000) : 1;
    if (rnd(5) === 0) tag = rnd(3) === 0 ? -1 : rnd(1 << 30) - (1 << 29);
    const how = rnd(4);
    let x1, y1, x2, y2;
    if (how === 0 || !out.length) { x1 = x; y1 = y; x2 = clamp(x + step()); y2 = clamp(y + step()); }
    else if (how === 1) { const p = out.length - 6; x2 = out[p + 1]; y2 = out[p + 2]; x1 = clamp(x2 + step()); y1 = clamp(y2 + step()); }
    else { x1 = clamp(x + step()); y1 = clamp(y + step()); x2 = clamp(x1 + step()); y2 = clamp(y1 + step()); }
    out.push(s, x1, y1, x2, y2, tag);
    x = x2; y = y2;
  }
  return Int32Array.from(out);
}

test("packed records unpack to the records, with and without a shape map", () => {
  let packed = 0, raw = 0, words = 0, kept = 0;
  for (let round = 0; round < 400; round++) {
    const E = records(1 + rnd(round % 7 ? 300 : 3000), rnd(2) ? 1000 : LIMIT), metrics = Uint32Array.of(13, 1, 2, 3, 4);
    const r = C.keptRows({edges: E, metrics});
    if (!r.packed) { raw++; assert.equal(r.edges, E); continue; }
    packed++; words += E.length; kept += r.packed.length;
    assert.equal(r.words, E.length); assert.equal(r.metrics, metrics);
    const out = new Int32Array(E.length + 12).fill(7);
    assert.equal(C.unpackRows(r.packed, out, 6, null), 6 + E.length);
    assert.deepEqual(out.subarray(6, 6 + E.length), E);
    assert.deepEqual([...out.subarray(0, 6), ...out.subarray(6 + E.length)], new Array(12).fill(7));
    const top = E[E.length - 6], map = Uint32Array.from({length: top + 1}, () => rnd(1e6)), mapped = E.slice();
    for (let q = 0; q < mapped.length; q += 6) mapped[q] = map[mapped[q]];
    const via = new Int32Array(E.length);C.unpackRows(r.packed, via, 0, map);
    assert.deepEqual(via, mapped);
  }
  assert.ok(packed > 200 && raw > 10, packed + " packed, " + raw + " as they came");
  console.log("  " + packed + " packed to " + (100 * kept / words).toFixed(0) + "% of their words, " + raw + " as they came");
});

test("records whose shapes fall stay as they came", () => {
  const E = records(200, 1000);E[6 * 150] = E[6 * 149] - 1;
  for (let q = 6 * 151; q < E.length; q += 6) E[q] = E[6 * 150];
  const r = C.keptRows({edges: E, metrics: new Uint32Array(5)});
  assert.equal(r.edges, E);
});

console.log(passed + " passed");
