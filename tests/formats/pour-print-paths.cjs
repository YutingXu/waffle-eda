"use strict";
// Poured copper on the page draws with cached paths that keep no commands (path-record.js, rings): what a
// print or a PDF gets from such a path must be what a recorded path of the same rings gives.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
// A browser's own Path2D, which nothing reads back; `made` lists its commands for the test alone.
const drawn = new WeakMap();
class Native {
  constructor(from) { drawn.set(this, from ? drawn.get(from).slice() : []); }
  moveTo(...a) { drawn.get(this).push(["moveTo", a]); }
  lineTo(...a) { drawn.get(this).push(["lineTo", a]); }
  addPath(p) { drawn.get(this).push(...drawn.get(p)); }
}
for (const name of ["bezierCurveTo", "closePath", "quadraticCurveTo", "arc", "ellipse", "rect", "roundRect", "arcTo"])
  Native.prototype[name] = function(...a) { drawn.get(this).push([name, a]); };
globalThis.Path2D = Native;
class Screen { constructor(k) { this.k = k; this.filled = []; } getTransform() { return {a: this.k, b: 0, c: 0, d: this.k}; } fill(p) { this.filled.push(p); } }
globalThis.CanvasRenderingContext2D = Screen;
const jobs = [];
globalThis.WaffleIdle = {idle: fn => jobs.push(fn)};
for (const m of ["model", "path-record", "pcb-pours", "pour-paint", "pdf", "print"]) require(appFile(m + ".js"));
const P = globalThis.WafflePCBPours, PP = globalThis.WafflePourPaint, R = globalThis.WafflePathRecord;

const round = (cx, cy, r, n) => Array.from({length: n}, (_, k) => [cx + r * Math.cos(2 * Math.PI * k / n), cy + r * Math.sin(2 * Math.PI * k / n)]);
const holes = (count, n) => Array.from({length: count}, (_, k) => round(2 + (k % 60) * 1.5, 2 + Math.floor(k / 60) * 1.5, .5, n));
const small = P.region([[[0, 0], [5, 0], [5, 4], [-0, 4]], round(2, 2, 1, 12)], "Top", "A");
const large = P.region([[[0, 0], [100, 0], [100, 60], [0, 60]], ...holes(400, 48)], "Top", "B");
const recorded = rings => { const p = new Path2D(); for (const xy of rings) { p.moveTo(xy[0], xy[1]); for (let i = 2; i < xy.length; i += 2) p.lineTo(xy[i], xy[i + 1]); } return R.REC.get(p); };
const plain = p => { assert.equal(Object.getPrototypeOf(p), Native.prototype, "a poured path is the browser's own: nothing records it as it is drawn"); return p; };
const commands = p => drawn.get(p).map(([name, a]) => [name, a.map(v => v || 0)]);

for (const [region, what] of [[small, "one run"], [large, "joined runs"]]) {
  const page = {filled: [], fill(p) { this.filled.push(p); }};
  PP.paint(page, region);
  const path = plain(page.filled[0]);
  assert.equal(drawn.get(path).filter(c => c[0] === "moveTo").length, region.count, what + ": every ring is drawn");
  assert.deepEqual(R.REC.get(path), recorded(P.contours(region)), what + ": the record is that of the same rings recorded");
  assert.deepEqual(R.ops(path), commands(path), what + ": and the commands the path was drawn with");
  assert.deepEqual(R.REC.get(new Path2D(path)), R.REC.get(path), what + ": a copy of it is recorded");
  const both = new Path2D(); both.rect(0, 0, 1, 1); both.addPath(path);
  assert.deepEqual(R.REC.get(both), [7, 0, 0, 1, 1, ...R.REC.get(path)], what + ": and so is a path it is added to");
  const page2 = WafflePDF.recorder(100, 100); PP.paint(page2.ctx, region);
  assert.ok(page2.list.length === 1 && page2.list[0].d.length > 3 * region.count, what + ": a PDF page gets its copper");
}
assert.ok(P.runsOf(large).length > 1);

// The simplified copper a zoomed-out screen fills.
{
  const screen = new Screen(4);
  PP.paint(screen, large);
  while (jobs.length) jobs.shift()({timeRemaining: () => 50});
  PP.paint(screen, large);
  const path = plain(screen.filled.at(-1)), lod = PP.lodRings(screen, large);
  assert.notEqual(path, screen.filled[0], "the simplified rings are drawn");
  assert.deepEqual(R.REC.get(path), recorded(lod));
  assert.deepEqual(R.ops(path), commands(path));
}
console.log("PASS poured copper's paths print as recorded ones do, and record nothing on screen");
