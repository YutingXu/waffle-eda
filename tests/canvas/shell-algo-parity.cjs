"use strict";
// Oracle-parity and batch-scaling regression tests for the shell algorithmic upgrades:
//   1. canvas-gpu.js regionLoops / areaRing / bridgeHoles: O((V + H) log^2(V + H)) cutout bridging vs naive O(H * V) oracle
//   2. save-cache.js patched(): O(R + K + P) doubly-linked region patching vs full canonical draft
//   3. canvas.js apply(): O(N + P log P) in-place rank merge and batch tail removal vs fresh view
//   4. commands-headless.js targets / add_items / edit_components: O(N + C + L) indexed batch edits
// Run: node tests/canvas/shell-algo-parity.cjs   (or ./scripts/test-jsc.sh shell-algo-parity)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
const CH = require("../support/command-host.cjs");

for (const name of [
  "model", "kernel/runtime/project-session", "parts", "eco", "save-cache", "undo-store",
  "spatial", "pcb-appearance", "canvas", "sch-objects", "sch-object-tools", "hierarchy",
  "stackup", "viastack", "hdi", "find-replace", "rooms", "pcb-draw", "arrange",
  "legacy-command-contract", "proposal", "commit", "headless-keeper", "sheet-followers",
  "commands-headless", "pcb-pours", "polygon-pour", "wire-edit", "edit-selection",
  "channels", "sch-place", "rules", "pcb-edit", "teardrops", "smart-guides",
  "query-fields", "query", "sch-author", "sch-appearance", "erc", "panel", "drawing"
]) require(appFile(name + ".js"));

// ---- 1. canvas-gpu.js regionLoops / areaRing / bridgeHoles oracle parity -----------------------
{
  const gpuSrc = fs.readFileSync(appFile("canvas-gpu.js"), "utf8");
  const match = gpuSrc.match(/function makeRingOrder\(n\) \{[\s\S]*?function areaRing\(\{outer, holes\}\) \{[\s\S]*?\n  \}/);
  assert.ok(match, "canvas-gpu.js must define makeRingOrder, makeEdgeTree, bridgeHoles, regionLoops, and areaRing");
  const fastFillRing = new Function("PCB", "G", match[0] + "; return s => { const loops = regionLoops(s); return loops ? areaRing(loops[0]) : s.points; };")(
    {regionAreas: s => [{outer: s.region.contour, holes: s.region.cutouts}]},
    {WaffleBoardShape: {flattenContour: c => c}}
  );
  const countFillRing = new Function("PCB", "G",
    "let __visits = 0; " + match[0].replace("const visit = t => {", "const visit = t => { __visits++;") +
    "; return s => { __visits = 0; const loops = regionLoops(s); const ring = loops ? areaRing(loops[0]) : s.points; return {ring, visits: __visits}; };"
  )({regionAreas: s => [{outer: s.region.contour, holes: s.region.cutouts}]}, {WaffleBoardShape: {flattenContour: c => c}});
  // Naive O(H * V) reference oracle matching the original specification.
  function naiveFillRing(s) {
    const region = s.region;
    if (!region?.cutouts?.length) return s.points;
    const area = r => { let a = 0; for (let k = 0; k < r.length; k++) { const p = r[k], q = r[(k + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a; };
    let ring = area(region.contour) >= 0 ? region.contour : region.contour.slice().reverse();
    const holes = region.cutouts.filter(h => h.length >= 3).map(h => {
      const q = area(h) <= 0 ? h : h.slice().reverse();
      let m = 0;
      for (let k = 1; k < q.length; k++) if (q[k][0] > q[m][0] || q[k][0] === q[m][0] && q[k][1] < q[m][1]) m = k;
      return [...q.slice(m), ...q.slice(0, m)];
    }).sort((a, b) => b[0][0] - a[0][0]);
    for (const q of holes) {
      const M = q[0];
      let x = Infinity, edge = -1;
      for (let k = 0; k < ring.length; k++) {
        const a = ring[k], b = ring[(k + 1) % ring.length];
        if ((a[1] <= M[1]) === (b[1] <= M[1])) continue;
        const v = a[0] + (M[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
        if (v >= M[0] && v < x) { x = v; edge = k; }
      }
      if (edge < 0) continue;
      const H = [x, M[1]];
      ring = [...ring.slice(0, edge + 1), H, ...q, M, H, ...ring.slice(edge + 1)];
    }
    return ring;
  }
  const verify = (label, outer, cutouts) => {
    const s = {points: outer, regionShape: {cutouts}, region: {contour: outer, cutouts}};
    assert.deepEqual(fastFillRing(s), naiveFillRing(s), "fillRing parity: " + label);
  };
  verify("empty cutouts", [[0, 0], [10, 0], [10, 10], [0, 10]], []);
  verify("degenerate <3 cutout", [[0, 0], [10, 0], [10, 10], [0, 10]], [[[1, 1], [2, 2]]]);
  verify("single cutout", [[0, 0], [20, 0], [20, 20], [0, 20]], [[[5, 5], [10, 5], [10, 10], [5, 10]]]);
  verify("CW outer and CCW hole", [[0, 0], [0, 20], [20, 20], [20, 0]], [[[5, 5], [5, 10], [10, 10], [10, 5]]]);
  verify("hole outside outer", [[0, 0], [10, 0], [10, 10], [0, 10]], [[[20, 2], [25, 2], [25, 5], [20, 5]]]);
  verify("horizontal row of 60 same-Y holes", [[0, 0], [700, 0], [700, 20], [0, 20]],
    Array.from({length: 60}, (_, k) => [[5 + k * 10, 5], [10 + k * 10, 5], [10 + k * 10, 15], [5 + k * 10, 15]]));
  verify("vertical column of 80 holes (forces rank reindex)", [[0, 0], [30, 0], [30, 900], [0, 900]],
    Array.from({length: 80}, (_, k) => [[5, 5 + k * 10], [15, 5 + k * 10], [15, 10 + k * 10], [5, 10 + k * 10]]));
  verify("exact x-ties and shared rightmost vertex", [[0, 0], [100, 0], [100, 100], [0, 100]], [
    [[10, 50], [15, 45], [20, 50], [15, 55]],
    [[30, 50], [35, 45], [40, 50], [35, 55]],
    [[50, 50], [55, 45], [60, 50], [55, 55]],
    [[50, 50], [55, 40], [60, 50], [55, 60]],
  ]);
  // Rotated outer diamond + 100 octagonal holes in a 10x10 grid.
  const gridCutouts = [];
  for (let k = 0; k < 100; k++) {
    const cx = 20 + (k % 10) * 10, cy = 20 + Math.floor(k / 10) * 10, pts = [];
    for (let a = 0; a < 8; a++) {
      const ang = a * Math.PI / 4 + 0.13 * (k % 5);
      pts.push([cx + 2 * Math.cos(ang), cy + 2 * Math.sin(ang)]);
    }
    gridCutouts.push(pts);
  }
  verify("rotated outer + 100 rotated cutouts", [[-50, 70], [70, -50], [190, 70], [70, 190]], gridCutouts);

  // Exact IEEE-754 1-ULP counterexample: splitting a slanted edge (a -> b) at H=[v, my] shifts
  // vAfter 1 ULP below mx, so a second hole at the same (mx, my) must still hit the farther edge.
  {
    const a = [1013.91, 17.490000000000002], b = [0, 0], my = 5.3;
    const mx = a[0] + (my - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
    const outer = [b, [1200, 0], [1200, 20], [1014, 20], a];
    verify("IEEE-754 1-ULP split-edge fallback to farther edge", outer, [
      [[mx, my], [mx - 10, my - 2], [mx - 10, my]],
      [[mx, my], [mx - 20, my - 3], [mx - 20, my]]
    ]);
  }

  // Regression: opposite-signed slanted edge crossing x=0 inside a segment-tree node [y0, y1]
  // suffers catastrophic cancellation in lo/hi, so envelope tolerance must scale by max |x|.
  {
    const scale = 1e7, y0 = 0.1, y1 = 2.9, a = [-scale, 0], b = [scale, 3], my = (y0 + y1) / 2;
    const exactX = a[0] + (my - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
    const outer = [[-2 * scale, 0], a, b, [-2 * scale, 3]];
    const cutouts = [];
    for (let i = 0; i < 18; i++) {
      const yy = y0 + (y1 - y0) * (i + 1) / 19;
      cutouts.push([[-scale - 100 - i * 5, yy], [-scale - 102 - i * 5, yy - 0.01], [-scale - 102 - i * 5, yy + 0.01]]);
    }
    cutouts.push([[exactX, my], [exactX - 10, my - 0.01], [exactX - 10, my + 0.01]]);
    cutouts.push([[-scale - 50, y0], [-scale - 52, y0 - 0.01], [-scale - 52, y0 + 0.01]]);
    cutouts.push([[-scale - 50, y1], [-scale - 52, y1 - 0.01], [-scale - 52, y1 + 0.01]]);
    verify("catastrophic-cancellation slanted edge across x=0 (H=21)", outer, cutouts);
  }

  // Small-H fast path (H <= 8) vs tree path (H > 8) boundary parity + zero tree visits for H <= 8.
  for (const H of [1, 4, 8, 9, 12]) {
    const outer = Array.from({length: 64}, (_, k) => {
      const ang = k * Math.PI * 2 / 64;
      return [100 + 80 * Math.cos(ang), 100 + 80 * Math.sin(ang)];
    });
    const cutouts = Array.from({length: H}, (_, k) => [
      [50 + k * 8, 60 + (k % 3) * 15], [54 + k * 8, 60 + (k % 3) * 15],
      [54 + k * 8, 65 + (k % 3) * 15], [50 + k * 8, 65 + (k % 3) * 15]
    ]);
    const res = countFillRing({points: outer, regionShape: {cutouts}, region: {contour: outer, cutouts}});
    assert.deepEqual(res.ring, naiveFillRing({points: outer, region: {contour: outer, cutouts}}), "small/boundary H=" + H + " parity");
    if (H <= 8) assert.equal(res.visits, 0, "H=" + H + " uses direct linked-list fast path without edge tree");
    else assert.ok(res.visits > 0, "H=" + H + " uses O((V+H) log^2(V+H)) edge tree");
  }

  // Adversarial overlapping-Y and vertical-column scaling checks: exact parity + O(log^2 H) visits/hole.
  const adversarial = [
    ["U=2 overlapping-Y row", H => {
      const cutouts = Array.from({length: H}, (_, k) => [[5 + k * 10, 4], [10 + k * 10, 4], [10 + k * 10, 8], [5 + k * 10, 8]]);
      cutouts.push([[2, 6], [0.5, 5.5], [0.5, 6.5]]);
      return [[[0, 0], [H * 10 + 30, 0], [H * 10 + 30, 20], [0, 20]], cutouts];
    }],
    ["U=H parallel tall chamfered slots", H => {
      const cutouts = [];
      for (let k = 0; k < H; k++) {
        const x = 10 + k * 10, my = 15 + (170 * (k + 0.5)) / H;
        cutouts.push([[x, 10], [x + 4, 10], [x + 5, my], [x + 4, 190], [x, 190]]);
      }
      return [[[0, 0], [H * 10 + 40, 0], [H * 10 + 40, 200], [0, 200]], cutouts];
    }],
    ["U=H 45-deg parallel slanted tall slots", H => {
      const cutouts = Array.from({length: H}, (_, k) => {
        const x = 10 + k * 10;
        return [[x, 10], [x + 4, 10], [x + 184, 190], [x + 180, 190]];
      });
      return [[[0, 0], [H * 10 + 250, 0], [H * 10 + 250, 200], [0, 200]], cutouts];
    }],
    ["vertical column of H 16-gons", H => {
      const cutouts = Array.from({length: H}, (_, k) => {
        const cy = 10 + k * 10;
        return Array.from({length: 16}, (_, a) => {
          const ang = a * Math.PI * 2 / 16;
          return [15 + 2 * Math.cos(ang), cy + 2 * Math.sin(ang)];
        });
      });
      return [[[0, 0], [40, 0], [40, H * 10 + 30], [0, H * 10 + 30]], cutouts];
    }]
  ];
  for (const [label, gen] of adversarial) {
    const [oSmall, cSmall] = gen(80);
    verify(label + " (H=80)", oSmall, cSmall);
    const [oLarge, cLarge] = gen(400);
    const {ring, visits} = countFillRing({points: oLarge, regionShape: {cutouts: cLarge}, region: {contour: oLarge, cutouts: cLarge}});
    assert.deepEqual(ring, naiveFillRing({points: oLarge, region: {contour: oLarge, cutouts: cLarge}}), label + " (H=400) parity");
    assert.ok(visits / cLarge.length < 40, label + ": expected O(log^2 H) visits/hole, got " + (visits / cLarge.length).toFixed(1));
  }
}

// ---- 2. save-cache.js patched() batch parity + Undo/Redo ---------------------------------------
{
  const SC = WaffleSaveCache, ECO = WaffleECO, J = WaffleJournal, U = WaffleUndoStore;
  const def = k => ({id: "def" + k, name: "Part " + k, state: "active", footprint: {name: "FP" + k, pads: [{number: "1", x: 0, w: 1}]}, symbol: {pins: [{number: "1", name: "A"}]}});
  const d = Waffle.sheet("pcb", "Batch");
  for (let i = 0; i < 800; i++) d.items.push({id: "v" + i, kind: "via", x: i, y: 0, diameter: .6, drill: .3, layer: "Multi"});
  const p = {name: "BatchDraft", documents: [d], library: Array.from({length: 10}, (_, k) => def(k))};
  U.reset(); J.touch(p); J.sync(p);
  const A = SC.create(), B = SC.create();
  let prevA = null, prevB = null, keysA = 0, keysB = 0;
  const history = [], future = [];

  const checkDraft = (label, expectPatched) => {
    const ja = A.draft(p, prevA, {journal: true}); while (!ja.step(1000)) {}
    const da = ja.result(), ra = A.records(da, da, () => "a" + keysA++);
    const jb = B.job(p, {journal: true}); while (!jb.step(1000)) {}
    const sb = jb.result(), lb = B.chunks(sb, prevB), rb = B.records(sb, lb, () => "b" + keysB++);
    assert.equal(SC.draftText(da), ECO.serialize(p), label + ": canonical text");
    assert.equal(da.list.length, lb.list.length, label + ": chunk count");
    assert.deepEqual(ra.fresh.map(x => [x.id.slice(1), x.text]), rb.fresh.map(x => [x.id.slice(1), x.text]), label + ": fresh records");
    if (expectPatched) assert.equal(A.stats().patched, 1, label + ": must use incremental patch path");
    prevA = da; prevB = lb;
  };
  checkDraft("initial", false);

  // Batch contiguous append of 300 items.
  let before = U.mark(p), added = [];
  for (let i = 0; i < 300; i++) { const v = {id: "app" + i, kind: "via", x: i, y: 1, diameter: .6, drill: .3, layer: "Multi"}; d.items.push(v); added.push(v); }
  U.checkpoint(history, future, before, "append"); J.record(p, {doc: d, items: added});
  checkDraft("batch append 300", true);

  // Batch prepend at index 0 (tests rightAnchor run caching + front insertion).
  before = U.mark(p); added = [];
  for (let i = 0; i < 150; i++) added.push({id: "pre" + i, kind: "via", x: i, y: 2, diameter: .6, drill: .3, layer: "Multi"});
  d.items.splice(0, 0, ...added);
  U.checkpoint(history, future, before, "prepend"); J.record(p, {doc: d, items: added});
  checkDraft("batch prepend 150", true);

  // Batch contiguous delete of 250 items spanning multiple chunks.
  before = U.mark(p);
  const removed = d.items.splice(50, 250);
  U.checkpoint(history, future, before, "delete"); J.record(p, {doc: d, items: removed});
  checkDraft("batch delete 250", true);

  // Batch in-place modify + library definition edit in one draft.
  before = U.mark(p);
  const modified = [];
  for (let i = 0; i < 200; i++) { d.items[i].x += 0.25; modified.push(d.items[i]); }
  p.library[3].name = "Part 3 Updated";
  p.library[3].footprint.pads.push({number: "2", x: 2, w: 1});
  U.checkpoint(history, future, before, "modify+def");
  J.record(p, [{doc: d, items: modified}, {library: [p.library[3]]}]);
  checkDraft("batch modify 200 + library def", true);

  // Undo + Redo parity.
  assert.ok(U.jump(history, future, U.mark(p), -1)); J.record(p);
  checkDraft("undo", false);
  assert.ok(U.jump(history, future, U.mark(p), 1)); J.record(p);
  checkDraft("redo", false);
  U.reset();
}

// ---- 3. canvas.js apply() in-place rank merge + rank exhaustion + tail batch removal -----------
{
  const J = WaffleJournal, U = WaffleUndoStore;
  const ctx2d = new Proxy({}, {get: (target, key) => target[key] ?? (() => {})});
  const makeView = () => {
    const v = WaffleCanvas.create({isConnected: true, getContext: () => ctx2d, getBoundingClientRect: () => ({width: 400, height: 300})});
    v.onRepaint(() => {});
    return v.internals();
  };
  const d = Waffle.sheet("pcb", "CanvasBatch");
  for (let i = 0; i < 2000; i++) d.items.push({id: "v" + i, kind: "via", x: i % 100, y: Math.floor(i / 100), diameter: .6, drill: .3, layer: "Multi"});
  const p = {name: "CanvasBatch", documents: [d], library: []}, defs = new Map();
  globalThis.WaffleNavHost = {project: () => p};
  U.reset(); J.touch(p); J.sync(p);
  const kept = makeView();
  const c0 = kept.sync(d, defs), listRef = c0.all;

  const verifyView = label => {
    const mine = kept.sync(d, defs), fresh = makeView().sync(d, defs);
    assert.equal(mine, c0, label + ": cache kept");
    assert.equal(mine.all, listRef, label + ": c.all mutated in place");
    assert.deepEqual(mine.all.map(i => i.id), fresh.all.map(i => i.id), label + ": drawn order matches fresh view");
    assert.deepEqual(
      kept.query(d, defs, [0, 0, 20, 20]).map(i => i.id),
      makeView().query(d, defs, [0, 0, 20, 20]).map(i => i.id),
      label + ": spatial query matches fresh view"
    );
  };

  // Batch tail removal (20 items, exercises in-place compaction in tail branch).
  const goneTail = [];
  for (let k = 19; k >= 0; k--) goneTail.push(...d.items.splice(k * 50, 1));
  J.record(p, {doc: d, items: goneTail}); WaffleCanvas.edited(false);
  verifyView("tail batch remove 20");

  // Batch scattered in-place insertion (120 items near front, exercises flushRanks backwards merge).
  const scattered = [];
  for (let k = 0; k < 120; k++) {
    const it = {id: "sc" + k, kind: "via", x: k * 0.1, y: 0.5, diameter: .6, drill: .3, layer: "Multi"};
    d.items.splice(k * 4 + 1, 0, it);
    scattered.push(it);
  }
  J.record(p, {doc: d, items: scattered}); WaffleCanvas.edited(false);
  verifyView("inPlace batch insert 120");

  // Force floating-point rank exhaustion (>60 insertions between the same two adjacent items).
  for (let step = 0; step < 65; step++) {
    const it = {id: "tight" + step, kind: "via", x: 1, y: 1, diameter: .6, drill: .3, layer: "Multi"};
    d.items.splice(1, 0, it);
    J.record(p, {doc: d, items: [it]}); WaffleCanvas.edited(false);
    kept.sync(d, defs);
  }
  verifyView("rank exhaustion reindex");

  // Removing a single boxless item while c.ranks exists must skip without scanning c.all.
  const boxless = {id: "emptyTrack", kind: "track", layer: "Top", width: .2, points: []};
  d.items.push(boxless);
  J.record(p, {doc: d, items: [boxless]}); WaffleCanvas.edited(false);
  verifyView("tail append boxless item");
  d.items.pop();
  J.record(p, {doc: d, items: [boxless]}); WaffleCanvas.edited(false);
  verifyView("tail remove single boxless item with ranks");

  // Mixed move + remove + insert in one batch (within journal's placedItems & WALK_MAX window).
  const moved = d.items.splice(115, 5);
  d.items.splice(110, 0, ...moved);
  const removedMid = d.items.splice(105, 5);
  const addedMid = Array.from({length: 15}, (_, k) => ({id: "mix" + k, kind: "via", x: 2, y: k, diameter: .6, drill: .3, layer: "Multi"}));
  d.items.splice(125, 0, ...addedMid);
  J.record(p, {doc: d, items: [...moved, ...removedMid, ...addedMid]}); WaffleCanvas.edited(false);
  verifyView("mixed move + remove + insert");
  delete globalThis.WaffleNavHost;
  U.reset();
}

// ---- 4. commands-headless.js batch indexing parity ---------------------------------------------
{
  const N = 300;
  const lib = Array.from({length: N}, (_, i) => ({
    id: "def" + i, name: "R" + i, prefix: "R",
    symbol: {shapes: [], pins: []},
    footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
  }));
  lib.push({id: "obs", name: "Old", prefix: "R", state: "obsolete", symbol: {shapes: [], pins: []}, footprint: {pads: [], shapes: []}});
  lib.push({id: "obs_mir", name: "OldM", prefix: "R", mirrorOf: "obs", symbol: {shapes: [], pins: []}, footprint: {pads: [], shapes: []}});
  const project = Waffle.project("HeadlessBatch", lib);
  const pcb = project.documents.find(d => d.kind === "pcb");
  const sch = project.documents.find(d => d.kind === "schematic");

  // add_items with N distinct defs + mirrored obsolete refusal.
  const itemsToAdd = Array.from({length: N}, (_, i) => ({
    kind: "part", def: "def" + i, ref: "R" + (i + 1), value: "10k", x: (i % 30) * 5, y: Math.floor(i / 30) * 5
  }));
  const resAdd = CH.run(project, "add_items", {document_id: pcb.id, items: itemsToAdd});
  assert.equal(resAdd.added.length, N, "add_items added N parts");
  assert.throws(() => CH.run(project, "add_items", {document_id: pcb.id, items: [{kind: "part", def: "obs_mir", ref: "R999", value: "1k", x: 0, y: 0}]}),
    /obsolete/, "add_items resolves mirrorOf to obsolete primary");

  // edit_components: batch designator swap + chained rename + component_id + where (doc order).
  CH.run(project, "edit_components", {
    document_id: pcb.id,
    changes: [
      {designator: "r1", ref: "R_TMP"},
      {designator: "R2", ref: "R1"},
      {designator: "R_TMP", ref: "R2", dnp: true},
      {component_id: pcb.items[2].id, value: "4k7"},
      {where: "part where ref = \"R4\" or ref = \"R5\"", dnp: true}
    ]
  });
  assert.equal(pcb.items[0].ref, "R2");
  assert.equal(pcb.items[0].dnp, true);
  assert.equal(pcb.items[1].ref, "R1");
  assert.equal(pcb.items[2].value, "4k7");
  assert.equal(pcb.items[3].dnp, true);
  assert.equal(pcb.items[4].dnp, true);

  // Refusal when passing designator as component_id or unknown designator.
  assert.throws(() => CH.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "R1", dnp: false}]}),
    /R1 is a designator/, "edit_components identifies designator passed as component_id");
  assert.throws(() => CH.run(project, "set_locked", {document_id: pcb.id, ids: ["R1"], locked: true}),
    /R1 is a designator/, "targets() identifies designator passed in ids");

  // Unscoped multi-document designator disambiguation + conflict refusal.
  sch.items.push({id: "sp1", kind: "part", def: "def0", ref: "U1", value: "IC", x: 10, y: 10, pinNets: {}});
  const resUnscoped = CH.run(project, "edit_components", {changes: [{designator: "U1", dnp: true}]});
  assert.equal(resUnscoped.document_id, sch.id);
  assert.equal(sch.items[0].dnp, true);
  sch.items.push({id: "sp2", kind: "part", def: "def0", ref: "R1", value: "10k", x: 20, y: 10, pinNets: {}});
  assert.throws(() => CH.run(project, "edit_components", {changes: [{designator: "R1", dnp: true}]}),
    /More than one document holds/, "unscoped duplicate designator across docs refuses cleanly");

  // targets() with N designators (case-insensitive) via set_locked.
  const allRefs = pcb.items.map(i => i.ref.toLowerCase());
  const resLock = CH.run(project, "set_locked", {document_id: pcb.id, designators: allRefs, locked: true});
  assert.equal(resLock.changed.length, N, "set_locked locked all N components by designator");
}

// ---- 5. edit-selection.js shorted() O(P) + joined() path compression parity --------------------
{
  const pinCount = 200;
  const bigDef = {
    id: "mcu200", name: "MCU200", prefix: "U",
    symbol: {
      shapes: [],
      pins: Array.from({length: pinCount}, (_, i) => ({number: String(i + 1), name: "P" + (i + 1), x: 0, y: i * 2.54, dir: "left", length: 2.54}))
    },
    footprint: {pads: [], shapes: []}
  };
  const twoDef = {
    id: "r2pin", name: "R2", prefix: "R",
    symbol: {
      shapes: [],
      pins: [{number: "1", name: "1", x: 0, y: 0, dir: "left", length: 2.54}, {number: "2", name: "2", x: 0, y: 2.54, dir: "left", length: 2.54}]
    },
    footprint: {pads: [], shapes: []}
  };
  const defs = new Map([[bigDef.id, bigDef], [twoDef.id, twoDef]]);
  const sch = Waffle.sheet("schematic", "ShortTest");
  const u1 = {id: "u1", kind: "part", def: bigDef.id, ref: "U1", value: "MCU", x: 50, y: 50};
  const r1 = {id: "r1", kind: "part", def: twoDef.id, ref: "R1", value: "10k", x: 10, y: 10};
  // A long vertical wire at x = 20 that touches both pins of R1 if R1 moves onto it.
  const busWire = {id: "w_bus", kind: "wire", points: [[20, 0], [20, 30]]};
  sch.items.push(u1, r1, busWire);
  const tr = WaffleEditSelection.translation(sch, defs, [r1]);
  // Move R1 onto the vertical wire at x = 20 -> shorts R1.1 and R1.2!
  tr.apply(10, 0);
  const msg = tr.conflict({joins: true, shorts: false});
  assert.match(msg, /R1\.1 and R1\.2 would be joined/, "shorted() detects newly shorted 2-pin part alongside 200-pin MCU");
  // Moving R1 back off the wire clears the short conflict.
  tr.apply(0, 0);
  assert.equal(tr.conflict({joins: true, shorts: false}), "", "no short conflict at original position");
  tr.finish();
}

// ---- 6. crossprobe.js targetForSelection / netsOf Set-indexed parity ---------------------------
{
  require(appFile("nav-common.js"));
  require(appFile("crossprobe.js"));
  const pcb = Waffle.sheet("pcb", "CrossProbeBatch");
  const defs = new Map();
  const selIds = [];
  for (let i = 0; i < 2000; i++) {
    const it = {id: "tr" + i, kind: "track", layer: "Top", width: .2, net: "NET_" + (i % 50), points: [[i, 0], [i + 1, 0]]};
    pcb.items.push(it);
    if (i % 2 === 0) selIds.push(it.id);
  }
  const part = {id: "p_mid", kind: "part", def: "d0", ref: "U1", value: "IC", x: 10, y: 10, layer: "Top"};
  pcb.items.push(part);
  selIds.push(part.id);
  const target = WaffleCrossProbe.targetForSelection(pcb, defs, selIds);
  assert.equal(target.kind, "part");
  assert.equal(target.partId, "p_mid");
  const nets = WaffleCrossProbe.netsOf(pcb, defs, selIds);
  assert.equal(nets.length, 25, "even-indexed tracks cover 25 distinct nets");
  assert.equal(nets[0], "NET_0");
  assert.equal(nets[24], "NET_48");
}

// ---- 7. messages.js set(..., reuseKeys=true) O(K) FIFO parity ----------------------------------
{
  require(appFile("messages.js"));
  const batch = Array.from({length: 500}, (_, i) => ({class: "Warning", source: "DRC", document: "PCB", text: i < 400 ? "Same warning" : "Unique " + i}));
  WaffleMessages.set("algo-test", batch, new Date(1000), false);
  const first = WaffleMessages.messages().filter(m => m.group === "algo-test");
  assert.equal(first.length, 500);
  WaffleMessages.set("algo-test", batch.slice(0, 450), new Date(2000), true);
  const second = WaffleMessages.messages().filter(m => m.group === "algo-test");
  assert.equal(second.length, 450);
  assert.equal(second[0].text, "Same warning");
  assert.equal(second[449].text, "Unique 449");
  WaffleMessages.clear("algo-test");
}

// ---- 8. editor.js stretchAttachedTracks spatial index vs naive oracle parity -------------------
{
  const editorSrc = fs.readFileSync(appFile("editor.js"), "utf8");
  const helperMatch = editorSrc.match(/function sameCopperLayer[\s\S]*?function stretchAttachedTracks\(d\)\{[\s\S]*?\n  \}/);
  assert.ok(helperMatch, "editor.js must define sameCopperLayer, touchesTerminal, and stretchAttachedTracks");
  const pcb = Waffle.sheet("pcb", "StretchParity");
  const defs = new Map();
  const movedIds = new Set();
  // 40 vias + 20 rotated pads on GND + 20 on VCC, plus 600 tracks (some touching, some near, some locked).
  for (let i = 0; i < 40; i++) {
    const v = {id: "v" + i, kind: "via", x: i * 5, y: 0, diameter: .8, drill: .4, net: "GND"};
    pcb.items.push(v); movedIds.add(v.id);
  }
  for (let i = 0; i < 20; i++) {
    const p = {id: "p" + i, kind: "pad", x: i * 5, y: 10, w: 2, h: 1, angle: 45, shape: "rect", layer: "Top", net: i % 2 ? "GND" : "VCC"};
    pcb.items.push(p); movedIds.add(p.id);
  }
  for (let i = 0; i < 600; i++) {
    const net = i % 3 === 0 ? "VCC" : "GND";
    const y = i % 2 === 0 ? 0 : 10;
    const x = (i % 40) * 5 + (i % 5 === 0 ? 0.35 : 2.1);
    pcb.items.push({
      id: "t" + i, kind: "track", layer: i % 7 === 0 ? "Bottom" : "Top", width: .2, net,
      locked: i % 13 === 0, points: [[x, y], [x + 1, y + 3]]
    });
  }
  const cloneBoard = () => JSON.parse(JSON.stringify(pcb));
  const bFast = cloneBoard(), bNaive = cloneBoard();
  const runStretch = new Function("A", "WaffleLayers", "WaffleSpatial", "doc", "defs", helperMatch[0] + "; return stretchAttachedTracks;")(
    Waffle, WaffleLayers, WaffleSpatial, () => bFast, defs
  );
  const runNaive = new Function("A", "WaffleLayers", "WaffleSpatial", "doc", "defs", helperMatch[0] + "; return stretchAttachedTracks;")(
    Waffle, WaffleLayers, null, () => bNaive, defs
  );
  const fastEdited = runStretch({ids: movedIds, lastDelta: [2, -1]});
  const naiveEdited = runNaive({ids: movedIds, lastDelta: [2, -1]});
  assert.ok(fastEdited.length > 50, "expected >50 stretched tracks, got " + fastEdited.length);
  assert.deepEqual(fastEdited.map(t => t.id), naiveEdited.map(t => t.id), "stretchAttachedTracks edited track IDs match naive");
  assert.deepEqual(bFast.items, bNaive.items, "stretchAttachedTracks resulting board matches naive");
}

console.log("PASS shell algorithmic upgrades: oracle parity and batch edge cases verified");
