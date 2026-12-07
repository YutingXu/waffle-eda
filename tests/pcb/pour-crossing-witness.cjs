"use strict";
// Crossing witnesses (polygon-pour.js PourCore edgePieces, piecesMeet, stuckWitness): two input
// edges whose ordinary split pieces still meet, so the component needs the snap round.
//   pieces    an edge's pieces from the edges that meet it alone are the whole first pass's pieces
//             (planarize), piece for piece, edge after edge
//   witness   two edges whose pieces meet leave the whole split failing (planarize's witness)
//   stands    after edits that keep away from both edges (shapes moved, added or removed), the
//             pieces still meet and the whole split still fails
// Small integer coordinates put many crossings on edges, vertices and collinear runs.
// Run: node tests/pcb/pour-crossing-witness.cjs
const assert = require("node:assert/strict");
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const C = WafflePolygonPour._internal.core;
let seed = 0x5EED5;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

const polygon = S => {
  const n = 3 + rnd(6), x = rnd(S), y = rnd(S), r = 2 + rnd(S / 3 | 0), out = [];
  for (let k = 0; k < n; k++) out.push(x + rnd(2 * r + 1) - r, y + rnd(2 * r + 1) - r);
  return out;
};
const shapesOf = rings => rings.map((ring, k) => ({cls: k % 3, sign: rnd(5) ? 1 : -1, ring: Int32Array.from(ring), tags: null}));
const boxesOf = shapes => { const b = new Int32Array(4 * shapes.length); shapes.forEach((s, k) => b.set(C.boxOf(s.ring), 4 * k)); return b; };
// The whole first pass: its pieces, and whether any still meet (planarize's witness).
function whole(shapes) {
  const st = {witness: []};
  C.planarize(C.edgeList(shapes), st);
  return {pieces: st.pieces || null, fails: st.witness.length > 0};
}
const edgesOf = shapes => { const out = []; shapes.forEach((s, t) => { const g = s.ring, M = g.length; if (M < 6) return; for (let u = 0; u < M; u += 2) { const z = u + 2 === M ? 0 : u + 2; if (g[u] !== g[z] || g[u + 1] !== g[z + 1]) out.push(t, u); } }); return out; };

test("an edge's pieces from the edges that meet it are the whole first pass's", () => {
  let compared = 0, ties = 0, pieces = 0;
  for (let round = 0; round < 300; round++) {
    const S = 12 + rnd(60), shapes = shapesOf(Array.from({length: 2 + rnd(9)}, () => polygon(S))), boxes = boxesOf(shapes);
    const w = whole(shapes);
    if (!w.pieces) continue;
    const E = edgesOf(shapes), got = [];let tie = false;
    for (let q = 0; q < E.length && !tie; q += 2) { const p = C.edgePieces(shapes, boxes, E[q], E[q + 1]); if (!p) tie = true; else got.push(...p.pieces); }
    if (tie) { ties++; continue; }
    const P = w.pieces, want = [];
    for (let i = 0; i < P.X1.length; i++) want.push(P.X1[i], P.Y1[i], P.X2[i], P.Y2[i]);
    if (process.env.DEBUG && JSON.stringify(got) !== JSON.stringify(want)) { let i = 0; while (got[i] === want[i]) i++; console.log("round", round, "first diff at", i, "got", got.slice(i - i % 4 - 8, i - i % 4 + 12).join(","), "want", want.slice(i - i % 4 - 8, i - i % 4 + 12).join(","), JSON.stringify(shapes.map(s => [...s.ring]))); process.exit(1); }
    assert.deepEqual(got, want, "round " + round);
    compared++; pieces += P.X1.length;
  }
  assert.ok(compared > 150, compared + " compared");
  console.log("  " + compared + " inputs (" + pieces + " pieces) the same, " + ties + " with a tie declined");
});

test("a crossing witness stands while edits keep away from its edges", () => {
  let witnesses = 0, edits = 0, wholeFails = 0;
  for (let round = 0; round < 500; round++) {
    const S = 16 + rnd(60);let shapes = shapesOf(Array.from({length: 3 + rnd(10)}, () => polygon(S)));
    let boxes = boxesOf(shapes);
    const w = whole(shapes);
    if (w.fails) wholeFails++;
    const E = edgesOf(shapes);let pair = null;
    for (let i = 0; i < E.length && !pair; i += 2) for (let j = i + 2; j < E.length && !pair; j += 2)
      if (C.piecesMeet(shapes, boxes, E[i], E[i + 1], E[j], E[j + 1])) pair = [E[i], E[i + 1], E[j], E[j + 1]];
    if (!pair) continue;
    assert.ok(w.fails, "round " + round + ": the witness's pieces meet, so the whole split fails");
    witnesses++;
    // The witness as segments, then edits that keep every changed shape's box clear of both.
    const seg = (s, v) => { const g = shapes[s].ring, z = v + 2 === g.length ? 0 : v + 2; return [g[v], g[v + 1], g[z], g[z + 1]]; };
    const e = seg(pair[0], pair[1]), f = seg(pair[2], pair[3]);
    const clear = ring => { const b = C.boxOf(Int32Array.from(ring)), meets = s => !(Math.max(s[0], s[2]) < b[0] || Math.min(s[0], s[2]) > b[2] || Math.max(s[1], s[3]) < b[1] || Math.min(s[1], s[3]) > b[3]); return !meets(e) && !meets(f); };
    for (let step = 0; step < 6; step++) {
      const rings = shapes.map(s => [...s.ring]), owners = new Set([pair[0], pair[2]]);
      const k = rnd(rings.length), what = rnd(3);
      if (what === 0 && !owners.has(k) && clear(rings[k])) { const dx = rnd(9) - 4, dy = rnd(9) - 4, moved = rings[k].map((v, q) => v + (q % 2 ? dy : dx)); if (clear(moved)) rings[k] = moved; else continue; }
      else if (what === 1) { const p = polygon(S); if (!clear(p)) continue; rings.splice(rnd(rings.length + 1), 0, p); }
      else if (what === 2 && !owners.has(k) && clear(rings[k]) && rings.length > 3) rings.splice(k, 1);
      else continue;
      const next = rings.map((ring, q) => ({...shapes[0], cls: q % 3, ring: Int32Array.from(ring)}));
      // The witness's edges, found again by their ends.
      const find = sg => { for (let t = 0; t < next.length; t++) { const g = next[t].ring; for (let u = 0; u < g.length; u += 2) { const z = u + 2 === g.length ? 0 : u + 2; if (g[u] === sg[0] && g[u + 1] === sg[1] && g[z] === sg[2] && g[z + 1] === sg[3]) return [t, u]; } } return null; };
      const a = find(e), b = find(f);
      assert.ok(a && b, "the witness's edges are still there");
      const nb = boxesOf(next);
      const order = (a[0] - b[0] || a[1] - b[1]) < 0;
      assert.ok(order ? C.piecesMeet(next, nb, a[0], a[1], b[0], b[1]) : C.piecesMeet(next, nb, b[0], b[1], a[0], a[1]), "round " + round + " step " + step + ": the pieces still meet");
      assert.ok(whole(next).fails, "round " + round + " step " + step + ": the whole split still fails");
      shapes = next; boxes = nb; pair = order ? [a[0], a[1], b[0], b[1]] : [b[0], b[1], a[0], a[1]];
      edits++;
    }
  }
  assert.ok(witnesses > 60 && edits > 150, witnesses + " witnesses, " + edits + " edits");
  console.log("  " + witnesses + " witnesses of " + wholeFails + " failing splits, " + edits + " edits away from them");
});

console.log(passed + " passed");
