"use strict";
// Simplified pour outlines (pcb-pours.js display LOD) are built in idle slices. The canvas keeps the board layer it painted
// while lod.version stays (canvas-fast.js keyOf), so an outline may only change together with that version: a frame between
// two slices draws what the frame before it drew.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
let clock = 0, jobs = [], redraws = 0;
Object.defineProperty(globalThis, "performance", {value: {now: () => clock += .05}, configurable: true});
globalThis.WaffleIdle = {idle: fn => jobs.push(fn)};
globalThis.WaffleNavHost = {redraw: () => redraws++};
for (const m of ["model", "pcb-pours", "pour-paint"]) require(appFile(m + ".js"));
const P = globalThis.WafflePCBPours, D = globalThis.WafflePourPaint, K = 4;
const round = (cx, cy, r, n) => Array.from({length: n}, (_, k) => [cx + r * Math.cos(2 * Math.PI * k / n), cy + r * Math.sin(2 * Math.PI * k / n)]);
// at: where the board has the pour; moved: how far one hole of it moved.
const pour = (at, moved = 0) => P.regionLike([], [[[at, 0], [at + 100, 0], [at + 100, 60], [at, 60]],
  ...Array.from({length: 400}, (_, k) => round(at + 2 + (k % 60) * 1.5 + (k === 7 ? moved : 0), 2 + Math.floor(k / 60) * 1.5, .5, 48))], "Top", "N" + at);
const slice = () => jobs.shift()({timeRemaining: () => 3});
const drawn = list => list.map(r => D.lodRingsAt(r, K)?.rings || null);
// `now` may hold regions added since.
const same = (now, was) => was.every((x, i) => x === now[i]);

// Runs the queued slices; between two of them, regions of one version draw one way. Returns the number of slices.
function build(regions, between) {
  let was = drawn(regions), version = D.lod.version, n = 0;
  while (jobs.length) {
    assert.ok(++n < 2000, "the build ends");
    slice(); between?.(n);
    const now = drawn(regions);
    if (D.lod.version === version) assert.ok(same(now, was), "slice " + n + " changed what is drawn under the same version");
    was = now; version = D.lod.version;
  }
  return n;
}

// Several pours at once: they all change together, with one new version and one redraw.
{
  const regions = [pour(0), pour(200), pour(400)], version = D.lod.version;
  assert.ok(P.runsOf(regions[0]).length > 1, "a region holds its copper as runs");
  assert.ok(build(regions) > 3, "the build takes several slices");
  assert.ok(drawn(regions).every(Boolean)); assert.equal(D.lod.version, version + 1); assert.equal(redraws, 1);
  // A new version of a drawn pour is simplified at once, as the frame before it was.
  const next = pour(200, .1);
  assert.equal(D.lodRingsAt(next, K)?.rings.length, 401); assert.equal(D.lod.version, version + 1);
  P.release([...regions, next], []);
}
// An edit while its pour is being built: the pour is on screen as stored, so its new version is too.
{
  const region = pour(600), regions = [region]; let next = null;
  build(regions, n => {
    if (n !== 2) return;
    next = pour(600, .1);
    assert.equal(D.lodRingsAt(next, K), null, "a new version does not take the finished part of a build");
    regions.push(next);
  });
  assert.ok(next && drawn(regions).every(Boolean));
  P.release(regions, []);
}
// The last pour of a build goes away: the finished ones are still published.
{
  const kept = pour(800), gone = pour(1000), version = D.lod.version, before = redraws;
  drawn([kept, gone]);
  build([kept], () => { if (D.lod.stats().queued === 1) P.release([gone], []); });
  assert.ok(D.lodRingsAt(kept, K)); assert.equal(D.lod.version, version + 1); assert.equal(redraws, before + 1);
  P.release([kept], []);
}
// An edit while its pour waits for a coarser level: it is drawn at the finer one it had, and so is its new version.
{
  const region = pour(1200), far = 1;
  drawn([region]); build([region]);
  const level = D.lodRingsAt(region, K).level;
  assert.equal(D.lodRingsAt(region, far).level, level, "the finer level stays while the coarser one is built");
  const next = pour(1200, .1);
  assert.equal(D.lodRingsAt(next, far)?.level, level, "a new version is drawn at the level its pour had");
  while (jobs.length) slice();
  assert.ok(D.lodRingsAt(region, far).level > level && D.lodRingsAt(next, far).level > level);
  P.release([region, next], []);
}

// 192,000 vertices: small circles, or stars whose every point the display levels here keep.
const big = (at, star) => P.regionLike([], Array.from({length: 400}, (_, k) => {
  const cx = at + (k % 20) * 2, cy = Math.floor(k / 20) * 2;
  return round(cx, cy, star ? 8 : .5, 480).map(([x, y], i) => star && i % 2 ? [cx + (x - cx) * .6, cy + (y - cy) * .6] : [x, y]);
}), "Top", "B" + at);
const row = (n, at, star) => Array.from({length: n}, (_, i) => big(at + 100 * i, star));
// More copper than the cache of decoded runs holds: the first pours' runs are gone when the build is published. The pours
// are drawn simplified all the same, and what is counted goes with the runs that hold it.
{
  const regions = row(8, 2000);
  build(regions);
  assert.ok(drawn(regions).every(Boolean), "every pour is published");
  P.release(regions, []);
  const others = row(8, 4000);
  for (const r of others) P.eachRing(r, () => {});
  assert.equal(D.lod.stats().vertices, 0, "no vertices are counted for runs that are gone");
  P.release(others, []);
}
// More simplified copper than its budget, built for longer than an unused level is kept: published, it is drawn and stays.
{
  const regions = row(6, 6000, true), now = Date.now;
  drawn(regions);
  while (jobs.length) slice();
  const version = D.lod.version;
  P.release(regions, []);
  const again = row(6, 8000, true);
  drawn(again);
  Date.now = () => now() + 5000;
  while (jobs.length && D.lod.version === version) slice();
  assert.equal(D.lod.version, version + 1);
  assert.equal(D.lod.stats().regions, 6, "what was just published is kept");
  assert.ok(drawn(again).every(Boolean), "what was just published is drawn");
  assert.equal(D.lod.stats().queued, 0, "and is not built again");
  Date.now = now;
  P.release(again, []);
}
console.log("PASS simplified pour outlines change only with their version");
