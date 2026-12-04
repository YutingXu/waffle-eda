"use strict";
// Design Insights' neck search (app/packages/insights/insights-pcb.js necksOf) on one large poured
// island: what it allocates on the JavaScript heap. Its grid arrays are typed arrays (outside the
// heap); the loops over them must not allocate per cell. Inside a generator a for-of over an array
// or a destructured swap did: about 340 MB of garbage for an island of 700,000 cells, on every
// island of every refill.
// Node: node tests/checks/insights-neck-garbage.cjs (it needs Node's heap sampler; skipped elsewhere)
const assert = require("node:assert/strict");
let inspector = null;
try { inspector = require("node:inspector"); } catch { /* not Node */ }
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules",
  "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "si", "return-path", "erc", "design-query", "undo-store", "insights", "insights-pcb"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

// A 160 x 110 mm plane with a grid of clearance holes, and the same plane cut by a slot that leaves a 0.3 mm neck.
const rect = (x0, y0, x1, y1) => Float64Array.from([x0, y0, x1, y0, x1, y1, x0, y1]);
const circle = (cx, cy, r, n = 16) => { const a = new Float64Array(2 * n); for (let i = 0; i < n; i++) { a[2 * i] = cx + r * Math.cos(-2 * Math.PI * i / n); a[2 * i + 1] = cy + r * Math.sin(-2 * Math.PI * i / n); } return a; };
const holes = [];
for (let x = 4; x < 158; x += 3.1) for (let y = 4; y < 108; y += 2.9) if (Math.abs(x - 80) > 2) holes.push(circle(x, y, .6));
const slotted = Float64Array.from([0, 0, 160, 0, 160, 110, 80.1, 110, 80.1, .3, 79.9, .3, 79.9, 110, 0, 110]);
const plane = [rect(0, 0, 160, 110), ...holes], necked = [slotted, ...holes];
const run = rings => { const steps = WaffleInsightsPCB.necksOf(rings, .5, {ratio: 2.5}); let r; while (!(r = steps.next()).done); return r.value; };

globalThis.__testDone = (async () => {
  assert.equal(run(plane).length, 0, "a plane with clearance holes has no neck");
  const found = run(necked);
  assert.equal(found.length, 1, "the bridge left by the slot is the one neck");
  assert.ok(found[0].width < .5 && found[0].at[1] < .5, "found at the bridge");
  if (!inspector) { console.log("PASS insights neck search (allocation not measured: no heap sampler)"); return; }
  const session = new inspector.Session(); session.connect();
  const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (e, r) => e ? reject(e) : resolve(r)));
  const total = node => (node.selfSize || 0) + (node.children || []).reduce((sum, child) => sum + total(child), 0);
  await post("HeapProfiler.enable");
  for (let i = 0; i < 3; i++) run(plane);   // compiled
  await post("HeapProfiler.startSampling", {samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true});
  run(plane); run(necked);
  const {profile} = await post("HeapProfiler.stopSampling");
  session.disconnect();
  const mb = total(profile.head) / 1048576;
  assert.ok(mb < 120, "two large islands allocate " + Math.round(mb) + " MB on the heap (under 120 MB; the grid is typed arrays)");
  console.log("PASS insights neck search: two 700,000-cell islands allocate " + Math.round(mb) + " MB on the heap");
})().catch(error => { console.error(error); process.exitCode = 1; });
