"use strict";
// Decoded pour rings (pcb-pours.js), on the page and in the workers: let go once nothing has read them for a while, decoded again
// from the stored runs as the same numbers, and what was drawn or simplified from them stays as it was.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
let clock = 1e6, timers = [];
const real = {now: Date.now, setTimeout: globalThis.setTimeout};
Date.now = () => clock;
globalThis.setTimeout = (fn, ms) => { const t = {at: clock + ms, fn}; timers.push(t); return t; };
const pass = ms => { const end = clock + ms; for (;;) { const t = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]; if (!t) break; timers.splice(timers.indexOf(t), 1); clock = Math.max(clock, t.at); t.fn(); } clock = end; };
class Path { constructor() { this.ops = []; } moveTo(...a) { this.ops.push(a); } lineTo(...a) { this.ops.push(a); } addPath(p) { this.ops.push(...p.ops); } }
globalThis.Path2D = Path;
class Screen { constructor(k) { this.k = k; this.filled = []; } getTransform() { return {a: this.k, b: 0, c: 0, d: this.k}; } fill(p) { this.filled.push(p); } }
globalThis.CanvasRenderingContext2D = Screen;
for (const m of ["model", "pcb-pours", "pour-paint"]) require(appFile(m + ".js"));
const P = globalThis.WafflePCBPours, D = globalThis.WafflePourPaint;
const round = (cx, cy, r, n) => Array.from({length: n}, (_, k) => [cx + r * Math.cos(2 * Math.PI * k / n), cy + r * Math.sin(2 * Math.PI * k / n)]);
const rings = (at = 0) => [[[0, 0], [100, 0], [100, 60], [0, 60]], ...Array.from({length: 400}, (_, k) => round(2 + (k % 60) * 1.5 + (k === 7 ? at : 0), 2 + Math.floor(k / 60) * 1.5, .5, 48))];
const held = (at, prior) => P.regionLike(prior || [], rings(at), "Top", "A");
const copy = list => list.map(xy => Array.from(xy));

// Where there are no timers (mcp/jsc-worker.js) they are read and stay.
{ const timer = globalThis.setTimeout, region = held(0); delete globalThis.setTimeout; const first = P.contours(region); assert.equal(first.length, 401); assert.equal(P.contours(region), first); globalThis.setTimeout = timer; P.release([region], []); }
// In a worker (no page idle queue) they go too.
{ const region = held(0), first = P.contours(region), was = copy(first); pass(5000); assert.equal(timers.length, 0); assert.notEqual(P.contours(region), first); assert.deepEqual(copy(P.contours(region)), was); P.release([region], []); pass(5000); }
// Rings decoded for their boxes alone, and never read, go as well.
{ const region = held(.25); let seen = 0; P.eachRing(region, () => { seen++; }); assert.equal(seen, 401); assert.equal(timers.length, 1, "a let-go is scheduled"); pass(5000); assert.equal(timers.length, 0); P.release([region], []); pass(5000); }

let wait = 0;
globalThis.WaffleIdle = {idle: fn => timers.push({at: clock + wait, fn: () => fn({timeRemaining: () => 50})})};
const region = held(0);
assert.ok(P.copperOf(region) && P.runsOf(region).length > 1, "the region holds its copper as runs");
const first = P.contours(region), before = copy(first), boxes = Array.from(P.ringBoxes(region));
pass(1500); assert.equal(P.contours(region), first, "a second read within the time finds the same rings");
pass(1500); assert.equal(P.contours(region), first, "each read keeps them for longer");
pass(5000);
assert.equal(timers.length, 0, "nothing is scheduled once they are gone");
const again = P.contours(region);
assert.notEqual(again, first, "unread rings are let go");
assert.ok(again.every((xy, k) => xy !== first[k]));
assert.deepEqual(copy(again), before, "and decoded again as the same numbers");
assert.deepEqual(Array.from(P.ringBoxes(region)), boxes);

// The page's drawing: the paths and the simplified rings made before stay, and later ones are the same.
const near = new Screen(1e5), far = new Screen(4), path = () => { D.paint(near, region); return near.filled.at(-1); };
const drawn = path(), ops = JSON.stringify(drawn.ops);
D.paint(far, region); pass(50); D.paint(far, region);
const simple = D.lodRings(far, region), simpleText = JSON.stringify(copy(simple));
assert.ok(simple && simple !== again);
pass(5000);
assert.equal(path(), drawn); assert.equal(D.lodRings(far, region), simple);
assert.ok(P.cached(region), "its runs are still known");
// A small change of the region, after its rings went: the same damage, copper and simplified rings as from fresh ones.
const next = held(.01, []), change = P.copperChange([region], [next]);
assert.ok(change?.changes.length === 1 && change.changes[0].boxes.length > 0);
assert.deepEqual(copy(P.contours(next)), copy(P.contours({...next, data: next.data})));
const nextSimple = D.lodRings(far, next);
assert.equal(nextSimple.length, simple.length);
assert.equal(JSON.stringify(copy(nextSimple.filter((_, k) => k !== 8))), JSON.stringify(copy(simple.filter((_, k) => k !== 8))));
// A new version whose changed run was read, and let go, before the screen asks for it simplified.
const third = held(.02); P.contours(third); pass(5000);
assert.equal(D.lodRings(far, third)?.length, 401);
// Display LOD built in idle time, after its rings went.
P.release([region, next, third], []);
const apart = P.regionLike([], [[[0, 0], [100, 0], [100, 61], [0, 61]], ...Array.from({length: 400}, (_, k) => round(3 + (k % 60) * 1.4, 3 + Math.floor(k / 60) * 1.4, .5, 48))], "Top", "A");
wait = 6000; D.paint(far, apart); P.contours(apart); pass(20000); wait = 0;
D.paint(far, apart); const late = D.lodRings(far, apart);
assert.equal(late?.length, 401);
assert.deepEqual(copy(late), copy(P.contours(apart).map(xy => D.simplify(xy, .002 * 2 ** 5))));
// A region held as text keeps its rings: it has no run to read them from.
P.release([apart], []); pass(5000);
const plain = P.region([round(50, 30, 20, 90)], "Top", "B"), kept = copy(P.contours(plain));
assert.equal(timers.length, 0, "and schedules nothing");
P.contours(held(0)); pass(5000); assert.deepEqual(copy(P.contours(plain)), kept); assert.equal(P.copperOf(plain), null);
assert.equal(simpleText, JSON.stringify(copy(simple))); assert.equal(ops, JSON.stringify(drawn.ops));
Date.now = real.now; globalThis.setTimeout = real.setTimeout;
console.log("PASS decoded pour rings are let go when nothing reads them, and read again as they were");
