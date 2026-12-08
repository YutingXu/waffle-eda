"use strict";
// A net's walk from the places its segments' ends meet at (si.js rewalk with nothing kept) is walk's
// order, and a walk again from the places kept for tracks changed since (rewalk) is that of the
// tracks as they are, in every field: seeded random nets of tracks on a coarse
// grid (ends meet, branch, loop), then edits that move ends alone, move whole tracks, detach an
// end, join two, make a loop and break one, fold a segment away and add a point.
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "stackup", "impedance", "rigid-flex", "polygon-pour", "si"]) require(P.appFile(m + ".js"));
const SI = WaffleSI, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, l) => l[Math.floor(r() * l.length)];
const segsOf = tracks => { const out = []; for (const t of tracks) { let k = 0; for (let j = 1; j < t.points.length; j++) { const a = t.points[j - 1], b = t.points[j], len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len > 1e-9) out.push({id: t.id, a, b, len, k: k++, item: t, layer: t.layer}); } } return out; };
// walk's order as (track, segment place * 2 + forward)
const walked = tracks => SI.walk(segsOf(tracks)).map(w => [w.s.item.id, w.s.k * 2 + (w.fwd ? 1 : 0)]);
const of = W => Array.from(W.at, (a, k) => [W.items[k].id, a]);
const whole = tracks => SI.rewalk(null, tracks);
let uid = 0;
const pt = r => [Math.floor(r() * 6) * .5 + (r() < .1 ? r() * 1e-4 : 0), Math.floor(r() * 4) * .5];
function net(r) {
  const tracks = [], n = 2 + Math.floor(r() * 8);
  for (let k = 0; k < n; k++) {
    const pts = [k && r() < .7 ? pick(r, pick(r, tracks).points).slice() : pt(r)];
    for (let j = 1 + Math.floor(r() * 3); j > 0; j--) pts.push(r() < .15 ? pts.at(-1).slice() : pt(r));
    tracks.push({id: "t" + ++uid, layer: pick(r, ["Top", "Bottom"]), points: pts});
  }
  return tracks;
}
const edits = [
  ["move an end", (r, ts) => { const t = pick(r, ts), j = Math.floor(r() * t.points.length); t.points[j] = [t.points[j][0] + (r() - .5) * .3, t.points[j][1] + (r() - .5) * .3]; }],
  ["move a track", (r, ts) => { const t = pick(r, ts), dx = (r() - .5) * .4; t.points = t.points.map(q => [q[0] + dx, q[1]]); }],
  ["replace a track", (r, ts) => { const k = Math.floor(r() * ts.length), t = ts[k]; ts[k] = {...t, points: t.points.map(q => [q[0], q[1] + .01])}; }],
  ["detach an end", (r, ts) => { const t = pick(r, ts); t.points[0] = [t.points[0][0] + 7, t.points[0][1] + 7]; }],
  ["join two", (r, ts) => { const t = pick(r, ts), u = pick(r, ts); t.points[t.points.length - 1] = u.points[0].slice(); }],
  ["make a loop", (r, ts) => { const t = pick(r, ts); t.points[t.points.length - 1] = t.points[0].slice(); }],
  ["break a loop", (r, ts) => { const t = ts.find(u => u.points.length > 2 && u.points[0][0] === u.points.at(-1)[0] && u.points[0][1] === u.points.at(-1)[1]) || pick(r, ts); t.points[t.points.length - 1] = [t.points.at(-1)[0] + .123, t.points.at(-1)[1]]; }],
  ["fold a segment away", (r, ts) => { const t = pick(r, ts); if (t.points.length > 1) t.points[1] = t.points[0].slice(); }],
  ["add a point", (r, ts) => { const t = pick(r, ts); t.points.push(pt(r)); }],
  ["nudge below the rounding", (r, ts) => { const t = pick(r, ts); t.points[0] = [t.points[0][0] + 1e-5, t.points[0][1]]; }]
];
let nets = 0, again = 0;
const kinds = {};
for (let seed = 1; seed <= (quick ? 150 : 1500); seed++) {
  const r = rng(seed), tracks = net(r);
  assert.deepEqual(of(whole(tracks)), walked(tracks), "seed " + seed + ": the walk from the places is walk's");
  let W = whole(tracks);
  for (let step = 0; step < 12; step++) {
    const [name, f] = pick(r, edits);
    f(r, tracks);
    const R = SI.rewalk(W, tracks), F = whole(tracks), where = "seed " + seed + " step " + step + " (" + name + ")";
    assert.deepEqual(of(F), walked(tracks), where + ": the walk from the places is walk's");
    assert.ok(R, where + ": walked again");
    again++; kinds[name] = (kinds[name] || 0) + 1;
    assert.deepEqual(of(R), of(F), where + ": the walk again is the walk made whole");
    assert.equal(R.len, F.len, where + ": length");
    assert.equal(R.layer, F.layer, where + ": layer");
    // (the same places: as many, each end at the same point, every place with ends)
    const ends = G => Array.from(G.ex, v => G.vx[v] + "," + G.vy[v]);
    assert.deepEqual([ends(R), [...R.cnt], R.vx.length], [ends(F), [...F.cnt], F.vx.length], where + ": the places");
    assert.equal(new Set(R.ex).size, R.vx.length, where + ": every place has ends");
    W = R;
  }
  nets++;
}
console.log("si-walk-places: " + nets + " nets, " + again + " walks again from kept places (" + Object.entries(kinds).map(([k, v]) => k + " " + v).join(", ") + ")");
