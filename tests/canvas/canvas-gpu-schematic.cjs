"use strict";
// Isolated unit & lifecycle tests for WaffleCanvasGPUSchematic + WaffleSchGPUEmit + WaffleCanvasGPUCore.
// Each test section runs inside its own vm.createContext harness (zero globalThis pollution).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh canvas-gpu-schematic).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {makeMockCanvas} = require("../support/mock-webgl2.cjs");

require("../../app/kernel/model/model.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/schematic-authoring/sch-appearance.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/schematic-authoring/sch-curves.js");
require("../../app/packages/schematic-authoring/sch-clusters.js");

const coreSrc = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-core.js"), "utf8");
const emitSrc = fs.readFileSync(path.join(__dirname, "../../app/packages/schematic-authoring/sch-gpu-emit.js"), "utf8");
const canvasSrc = fs.readFileSync(path.join(__dirname, "../../app/packages/schematic-authoring/sch-gpu-canvas.js"), "utf8");

function createHarness({idleMode = "sync", prefMode = "auto", prefUse = true, pendingWrites = 0, dragging = false, markup = null, panesFn = null} = {}) {
  const glLog = {draws: 0, texUploads: 0, texSubUploads: 0, deletedTex: 0, liveTex: new Set(), bufferData: 0, bufferSubData: 0, uploadBytes: 0, deletedBuffers: 0, deletedVaos: 0, deletedPrograms: 0, readPixels: 0, contexts: []};
  const ctxLog = {clears: [], fillRects: [], strokeRects: [], texts: [], drawImages: []};
  let visible = true, repaints = 0, surfacesLost = 0, powerCb = null, clock = 1000, rafNext = 1, idleNext = 1;
  let folderWrites = pendingWrites, isDragging = dragging;
  const idleJobs = new Map(), rafJobs = new Map(), timers = new Map(), savingCbs = new Set(), hostListeners = new Map();
  const registered = [], children = [];
  const docRef = {current: null};
  const parent = {
    children,
    insertBefore(node) { children.push(node); node.parentNode = parent; node.isConnected = true; },
    querySelectorAll(sel) { return sel.includes("atrium-gpu-board") ? children.filter(c => String(c.className).includes("atrium-gpu-board")) : []; }
  };
  const mainCanvas = makeMockCanvas(800, 600, {glLog, ctxLog, docRef, parentNode: parent});
  mainCanvas.parentElement = parent;
  const mainCtx = mainCanvas.getContext("2d");

  const folder = {
    get pendingWrites() { return folderWrites; },
    on(fn) { savingCbs.add(fn); return () => savingCbs.delete(fn); }
  };
  const docObj = {
    visibilityState: "visible",
    fonts: {status: "loaded"},
    createElement(tag) {
      assert.equal(tag, "canvas");
      return makeMockCanvas(800, 600, {glLog, ctxLog, docRef});
    }
  };
  docRef.current = docObj;

  let curPrefMode = prefMode, curPrefUse = prefUse;
  const world = {
    Waffle: globalThis.Waffle,
    WaffleGeometry: globalThis.WaffleGeometry,
    WaffleSpatial: globalThis.WaffleSpatial,
    WaffleSchAppearance: globalThis.WaffleSchAppearance,
    WaffleSchObjects: globalThis.WaffleSchObjects,
    WaffleSchCurves: globalThis.WaffleSchCurves,
    WaffleSchClusters: globalThis.WaffleSchClusters,
    WaffleMarkup: markup || undefined,
    WebGL2RenderingContext: function () {},
    OffscreenCanvas: undefined,
    document: docObj,
    performance: {now: () => clock},
    console: {error() {}, warn() {}},
    setTimeout(fn, ms) { const id = ++idleNext; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { const id = rafNext++; rafJobs.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafJobs.delete(id); },
    WafflePower: {visible: () => visible, onChange: cb => { powerCb = cb; }},
    WaffleIdle: {
      idle(fn) {
        if (idleMode === "sync") { fn({didTimeout: false}); return 1; }
        const id = ++idleNext; idleJobs.set(id, fn); return id;
      },
      cancel(id) { idleJobs.delete(id); }
    },
    WaffleNavHost: {
      redraw() { repaints++; },
      units: () => "mm",
      panes: () => panesFn ? panesFn() : null,
      drag: () => isDragging,
      folderProject: () => folder,
      on(ev, fn) { hostListeners.set(ev, fn); return () => hostListeners.delete(ev); }
    },
    WaffleCanvasGPUPref: {
      decision: () => ({mode: curPrefMode, use: curPrefMode !== "2d" && curPrefUse, powerPreference: curPrefMode === "gpu" ? "high-performance" : "low-power", reason: curPrefMode === "2d" ? "set to 2D" : "", device: "MockGPU"})
    },
    WaffleCanvas: {
      resizeBacking(c, w, h) { c.width = w; c.height = h; },
      registerRenderer(r) { registered.push(r); },
      partBox: (i, g) => [i.x - 4, i.y - 4, i.x + 4, i.y + 4]
    }
  };
  const sandbox = vm.createContext(world);
  vm.runInContext(coreSrc, sandbox);
  vm.runInContext(emitSrc, sandbox);
  vm.runInContext(canvasSrc, sandbox);
  const GPU = sandbox.WaffleCanvasGPUSchematic;
  const Core = sandbox.WaffleCanvasGPUCore;
  assert.ok(registered.includes(GPU), "WaffleCanvasGPUSchematic registers via WaffleCanvas.registerRenderer");
  assert.deepEqual([...GPU.kinds], ["schematic"]);

  const defs = new Map([[
    "ic", {
      id: "ic", name: "IC",
      symbol: {
        pins: [{number: "1", name: "IN", x: -6, y: 0}, {number: "2", name: "OUT", x: 6, y: 0}],
        shapes: [
          {kind: "path", fill: true, closed: true, points: [[-4, -3], [4, -3], [4, 3], [-4, 3]]},
          {kind: "path", style: "pin", points: [[-6, 0], [-4, 0]]},
          {kind: "path", style: "pin", points: [[4, 0], [6, 0]]}
        ]
      }
    }
  ]]);

  function boxOf(item) {
    if (item.kind === "wire" || item.kind === "bus" || item.kind === "graphic") {
      const xs = (item.points || []).map(p => p[0]), ys = (item.points || []).map(p => p[1]);
      return xs.length ? [Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) + 1, Math.max(...ys) + 1] : [0, 0, 1, 1];
    }
    if (item.kind === "textframe" || item.kind === "image" || item.kind === "sheetsymbol" || item.kind === "compilemask" || item.kind === "blanket") {
      return [item.x, item.y, item.x + (item.w || 20), item.y + (item.h || 10)];
    }
    return [(item.x || 0) - 6, (item.y || 0) - 4, (item.x || 0) + 6, (item.y || 0) + 4];
  }

  function makeView(doc, customCanvas = null) {
    let cx = 50, cy = 40, scale = 4, dpr = 1;
    const cv = customCanvas || mainCanvas, cx2d = cv.getContext("2d");
    const docCaches = new Map();
    const makeCache = d => {
      const bMap = new Map(), idMap = new Map();
      for (const it of d.items) { bMap.set(it, boxOf(it)); idMap.set(it.id, it); }
      const c = {doc: d, rev: 1, all: d.items, boxes: bMap, byId: idMap, project: {documents: [d], library: [...defs.values()]}, bounds: [0, 0, 120, 80]};
      docCaches.set(d, c);
      return c;
    };
    let cache = makeCache(doc);
    const rebuildBoxes = d => {
      cache.boxes.clear(); cache.byId.clear();
      for (const it of d.items) { cache.boxes.set(it, boxOf(it)); cache.byId.set(it.id, it); }
    };
    const schHost = {
      sch: globalThis.WaffleSchAppearance,
      drawingOrder: i => i.kind === "image" || (i.kind === "textframe" && i.role === "frame") ? 0 : i.kind === "graphic" && i.layer === "Bottom" ? 0 : i.kind === "wire" ? 1 : i.kind === "part" ? 3 : i.ink ? 5 : 4,
      visible: (i, hidden) => !hidden?.has(i.kind),
      chosen: (i, o) => o?.selected === i.id || !!o?.selectedIds?.has(i.id),
      resolvePart: (i, d, df) => ({item: i, def: df.get(i.def)}),
      partGeom: def => def?.symbol || null,
      referencePositions: i => ({ref: [i.x, i.y - 5], value: [i.x, i.y + 5]}),
      schematicStrokeWidth: () => 0.254,
      wireBand: 0.7,
      artworkViewport: () => [cx - 400 / scale - 2, cy - 300 / scale - 2, cx + 400 / scale + 2, cy + 300 / scale + 2],
      drawingBounds: () => [0, 0, 120, 80],
      hopPath: (ctx, w, d, h) => globalThis.WaffleSchObjects.hopPath(ctx, w, d, h),
      ownerProject: () => cache.project,
      variantSig: () => "",
      maskedIds: (d, df) => globalThis.WaffleSchObjects.maskedIds(d, df),
      labelAnchor(ctx, i, s) { ctx.beginPath(); ctx.arc(i.x, i.y, 2.5 / s, 0, Math.PI * 2); ctx.stroke(); },
      mirrorText: s => ({...s, x: -s.x}),
      drawItem(ctx, i) { ctx.fillRect(i.x || 0, i.y || 0, i.w || 10, i.h || 10); },
      drawSheetItem(ctx, i) { ctx.fillRect(i.x || 0, i.y || 0, i.w || 10, i.h || 10); }
    };
    const I = {
      canvas: cv, ctx: cx2d, get cache() { return cache; },
      cam: () => [cx, cy, scale, false, cv.clientWidth || 800, cv.clientHeight || 600, dpr],
      setCam(nx, ny, ns, nd = 1) { cx = nx; cy = ny; scale = ns; dpr = nd; },
      bumpRev(newDoc) {
        if (newDoc) { cache = docCaches.get(newDoc) || makeCache(newDoc); }
        cache.all = cache.doc.items;
        rebuildBoxes(cache.doc);
        return ++cache.rev;
      },
      worldToScreen: ([x, y]) => [400 + (x - cx) * scale, 300 + (y - cy) * scale],
      boardTransform() {},
      sync: d => {
        if (d !== cache.doc) cache = docCaches.get(d) || makeCache(d);
        return cache;
      },
      query: (d, df, box, keep) => d.items.filter(it => {
        const b = cache.boxes.get(it);
        if (!b || b[0] > box[2] || b[2] < box[0] || b[1] > box[3] || b[3] < box[1]) return false;
        return !keep || keep(it);
      }),
      paintTop() {},
      repaint() { repaints++; },
      surfacesLost() { surfacesLost++; },
      schHost: () => schHost
    };
    return I;
  }

  return {
    GPU, Core, sandbox, defs, glLog, ctxLog, mainCanvas, parent, docRef, makeView,
    idleJobs, rafJobs, timers, savingCbs,
    advance(ms) { clock += ms; },
    setVisible(v) { visible = v; powerCb?.({visible: v}); },
    setPref(m, u = true) { curPrefMode = m; curPrefUse = u; },
    setPendingWrites(n) { folderWrites = n; for (const cb of [...savingCbs]) cb("saving"); },
    setDragging(v) { isDragging = v; },
    get repaints() { return repaints; },
    get surfacesLost() { return surfacesLost; }
  };
}

// 1. Eligibility, retained vectors, pan/zoom 0-upload, deferred 2x tier settle (including card-only sheets!)
{
  const h = createHarness();
  const infDoc = {id: "s1", kind: "schematic", sheet: {infinite: true}, items: [
    {id: "w1", kind: "wire", points: [[10, 10], [40, 10]]},
    {id: "j1", kind: "junction", x: 40, y: 10},
    {id: "u1", kind: "part", def: "ic", ref: "U1", value: "AMP", x: 20, y: 20, angle: 0},
    {id: "n1", kind: "netlabel", x: 25, y: 10, text: "SIG"},
    {id: "c1", kind: "textframe", x: 60, y: 10, w: 30, h: 16, text: "Note card"}
  ]};
  const I = h.makeView(infDoc);
  assert.equal(h.GPU.render(I, {id: "b1", kind: "pcb", items: []}, h.defs, {reuseBase: true, noReuse: true}, false), false, "rejects PCB doc");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, print: true, noReuse: true}, false), false, "rejects print");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, static: true, noReuse: true}, false), false, "rejects static");
  assert.equal(h.GPU.render(I, infDoc, h.defs, null, false), false, "rejects rotated (null opts)");
  h.setPref("2d");
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), false, "2d pref stays on 2D");
  assert.equal(h.glLog.draws, 0);
  h.setPref("auto", true);

  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.status(I).renderer, "gpu");
  assert.equal(h.GPU.status(I).shown, true);
  assert.equal(h.GPU.diagnosticState(I).state, "gpu");

  // Pan/zoom gesture: 0 builds, 0 buffer uploads, 0 texture uploads
  const b0 = h.GPU.stats(I).builds, up0 = h.glLog.bufferData + h.glLog.bufferSubData, tx0 = h.glLog.texUploads;
  I.setCam(55, 42, 4, 1);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  I.setCam(58, 44, 16, 1);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  assert.equal(h.GPU.stats(I).builds, b0);
  assert.equal(h.GPU.stats(I).frameUpload, 0);
  assert.equal(h.glLog.bufferData + h.glLog.bufferSubData, up0);
  assert.equal(h.glLog.texUploads, tx0, "0 card/vp texture uploads during active zoom gesture");
  assert.ok(h.timers.size > 0, "zooming across tier boundary schedules settle timer");
  h.GPU.finishMove(I);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.glLog.texUploads > tx0, "settle upgrades visible cards to higher 2x tier");
  h.GPU.reset();
  assert.equal(h.glLog.liveTex.size, 0, "zero leaked textures");
}

// 2. Card-only sheet tier settle fix (cur.tier vs realTargetTier) & SETTLE_BUDGET_MS progressive rAF
{
  const h = createHarness();
  const doc = {id: "cards-only", kind: "schematic", sheet: {infinite: true}, items: []};
  for (let k = 0; k < 5; k++) doc.items.push({id: "c" + k, kind: "textframe", x: k * 22, y: 10, w: 18, h: 12, text: "Card " + k});
  const I = h.makeView(doc);
  I.setCam(45, 16, 2, 1);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  I.setCam(45, 16, 16, 1); // jump 3 tiers while gesture=true on a card-only sheet (no vp layers!)
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, true), true);
  assert.ok(h.timers.size > 0, "card-only zoom gesture schedules settle even with frozen activeTier");
  // Progressive SETTLE_BUDGET_MS: advance clock inside drawItem so only first card builds per rAF
  const origDraw = I.schHost().drawItem;
  I.schHost().drawItem = (...a) => { h.advance(10); origDraw(...a); };
  const upBefore = h.glLog.texUploads;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.glLog.texUploads - upBefore, 1, "SETTLE_BUDGET_MS caps per-frame card upgrades to 1 when over 4 ms");
  assert.ok(h.rafJobs.size > 0, "remaining card upgrades schedule requestAnimationFrame follow-up");
  h.GPU.reset();
}

// 3. queuePrepare (pendingWrites save guard, drag() guard, START_WAIT_MS, covered pane, evictDocuments cancel)
{
  let paneCovered = false, paneDocId = "prep-doc";
  const h = createHarness({idleMode: "manual", pendingWrites: 1, panesFn: () => [{canvas: h.mainCanvas, covered: paneCovered, docId: paneDocId}]});
  const doc = {id: "prep-doc", kind: "schematic", sheet: {infinite: true}, items: [{id: "w1", kind: "wire", points: [[0, 0], [10, 0]]}]};
  const I = h.makeView(doc);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), false, "first reuseBase frame queues idle warmup");
  assert.equal(h.GPU.diagnosticState(I).warmupPending, true);
  // Fire idle callback while pendingWrites > 0: must defer until save ends!
  let [id1, fn1] = [...h.idleJobs.entries()][0]; h.idleJobs.delete(id1);
  fn1({didTimeout: false});
  assert.equal(h.GPU.hasView(I), false, "pendingWrites > 0 defers WebGL warmup");
  assert.equal(h.savingCbs.size, 1, "subscribes to folder saving event");
  h.setPendingWrites(0);
  assert.equal(h.idleJobs.size, 1, "re-queues idle warmup when save completes");

  // Covered pane skips warmup without building view
  paneCovered = true;
  [id1, fn1] = [...h.idleJobs.entries()][0]; h.idleJobs.delete(id1);
  fn1({didTimeout: false});
  assert.equal(h.GPU.hasView(I), false, "covered pane suppresses warmup");
  assert.equal(h.idleJobs.size, 0);
  paneCovered = false;

  // Re-queue, verify START_WAIT_MS (< 6000 ms) defers timed-out warmup, then evictDocuments cancels it!
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), false);
  h.advance(2000);
  [id1, fn1] = [...h.idleJobs.entries()][0]; h.idleJobs.delete(id1);
  fn1({didTimeout: true});
  assert.equal(h.GPU.hasView(I), false, "START_WAIT_MS defers timed-out warmup before 6000 ms");
  assert.equal(h.idleJobs.size, 1, "re-queued after START_WAIT_MS deferral");
  h.GPU.evictDocuments(I, [doc]);
  assert.equal(h.idleJobs.size, 0, "evictDocuments cancels pending queuePrepare");

  // Re-queue, advance past START_WAIT_MS, verify drag() defers, then finish!
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), false);
  h.setDragging(true);
  h.advance(7000);
  const [id2, fn2] = [...h.idleJobs.entries()][0]; h.idleJobs.delete(id2);
  fn2({didTimeout: true});
  assert.equal(h.GPU.hasView(I), false, "active drag defers timed-out warmup");
  assert.equal(h.idleJobs.size, 1);

  h.setDragging(false);
  const rp0 = h.repaints;
  const [id3, fn3] = [...h.idleJobs.entries()][0]; h.idleJobs.delete(id3);
  fn3({didTimeout: true});
  assert.equal(h.GPU.hasView(I), true, "warmup creates GPU view once idle and not dragging");
  assert.equal(h.repaints, rp0 + 1, "warmup triggers repaint");
  h.GPU.reset();
}

// 4. reuseBase fast path + composite() redrawBase (preserveDrawingBuffer: false) + wireColors/grid invalidation
{
  const h = createHarness();
  const doc = {id: "rb", kind: "schematic", sheet: {infinite: true}, items: [{id: "w1", kind: "wire", points: [[10, 10], [40, 10]]}]};
  const I = h.makeView(doc);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  const draws1 = h.glLog.draws;
  // Pointer-only reuseBase frame skips WebGL draw
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), true);
  assert.equal(h.glLog.draws, draws1, "reuseBase fast path skips WebGL draw");
  // composite() MUST invoke redrawBase before drawImage so backbuffer is fresh!
  h.ctxLog.drawImages.length = 0;
  const comp = h.GPU.composite(I);
  assert.ok(comp && comp.width === 800 && comp.height === 600);
  assert.ok(h.glLog.draws > draws1, "composite() redraws WebGL base after reuseBase fast path");
  assert.equal(h.ctxLog.drawImages.length, 2);

  // Changing wireColors or grid MUST bypass reuseBase fast path without rebuilding full scene!
  const buildsBeforeWC = h.GPU.stats(I).builds, drawsBeforeWC = h.glLog.draws;
  const wc = new Map([["w1", "#ff0000"]]);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, wireColors: wc}, false), true);
  assert.equal(h.GPU.stats(I).builds, buildsBeforeWC, "wireColors change rebuilds only wireBandSeg, not whole scene");
  assert.ok(h.glLog.draws > drawsBeforeWC, "wireColors change invalidates reuseBase fast path");

  const drawsBeforeGrid = h.glLog.draws;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, wireColors: wc, grid: false}, false), true);
  assert.ok(h.glLog.draws > drawsBeforeGrid, "grid toggle invalidates reuseBase fast path");
  h.GPU.reset();
}

// 5. Compile-mask 30% fading (incl. net-highlighted unselected vector) + hollow containers + curves + mirrored part + unfilled schPaint.fill + hopOvers
{
  const h = createHarness();
  const cDef = {
    id: "curve-ic", name: "CurveIC",
    symbol: {
      pins: [{number: "1", name: "A", x: -6, y: 0}],
      shapes: [
        // Unfilled zigzag carrying schPaint.fill (must NOT emit filled triangles!)
        {kind: "path", fill: false, closed: false, schPaint: {fill: "#ffffb0"}, points: [[-3, -2], [0, 2], [3, -2]]},
        // Cubic bezier
        {kind: "path", bezier: {controlPoints: [[-2, 0], [-1, -2], [1, 2], [2, 0]]}, points: globalThis.WaffleSchCurves.bezierPoints([[-2, 0], [-1, -2], [1, 2], [2, 0]], 4)},
        // Full 360° ellipse
        {kind: "path", fill: true, ellipse: {a: [2, 0], b: [0, 1], sweep: 360}, points: Array.from({length: 9}, (_, k) => globalThis.WaffleSchCurves.ellipsePoint({c: [0, 0], a: [2, 0], b: [0, 1], sweep: 360}, 45 * k))},
        // pathArc
        {kind: "path", arc: {kind: "arc", c: [0, 0], r: 2, start: 0, end: 90, ccw: true}, points: Array.from({length: 5}, (_, k) => globalThis.Waffle.arcPoint({c: [0, 0], r: 2, start: 0, end: 90, ccw: true}, 22.5 * k))},
        // symbol arc
        {kind: "path", arc: {x: 0, y: 0, r: 1.5, start: 0, end: 180}, points: Array.from({length: 5}, (_, k) => [1.5 * Math.cos(k * Math.PI / 4), 1.5 * Math.sin(k * Math.PI / 4)])}
      ]
    }
  };
  h.defs.set("curve-ic", cDef);
  const doc = {id: "cm", kind: "schematic", hopOvers: true, sheet: {infinite: true}, items: [
    {id: "fr1", kind: "textframe", role: "frame", x: 0, y: 0, w: 100, h: 70, text: "Subsystem"},
    {id: "bl1", kind: "blanket", x: 5, y: 5, w: 80, h: 55, text: "Blanket"},
    {id: "cm1", kind: "compilemask", x: 10, y: 10, w: 50, h: 40, enabled: true},
    {id: "w1", kind: "wire", points: [[15, 20], [45, 20]]},
    {id: "w-cross", kind: "wire", points: [[30, 12], [30, 28]]},
    {id: "j1", kind: "junction", x: 40, y: 20},
    {id: "u1", kind: "part", def: "curve-ic", ref: "U1", value: "AMP", x: 25, y: 30, angle: 0, mirror: true},
    {id: "nl1", kind: "netlabel", x: 20, y: 20, text: "MASKED_NET"}
  ]};
  const I = h.makeView(doc);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true, schematicHighlightIds: new Set(["w1"])}, false), true);
  assert.equal(h.GPU.stats(I).texCount, 0, "hollow containers (frame, blanket, compilemask) allocate 0 card textures");
  assert.ok(h.ctxLog.texts.some(t => t.text === "MASKED_NET" && t.alpha < 0.5), "compile-masked netlabel renders at 0.3 alpha");
  // Same-size Set mutation (in-place delete+add) must NOT be missed by setToken()!
  const selSet = new Set(["w1"]);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true, selectedIds: selSet}, false), true);
  const subBefore = h.glLog.bufferSubData;
  selSet.delete("w1"); selSet.add("w-cross");
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true, selectedIds: selSet}, false), true);
  assert.ok(h.glLog.bufferSubData > subBefore, "same-size in-place Set mutation updates GPU selection state");
  // Toggle compile mask disabled -> netlabel returns to full opacity
  doc.items[2].enabled = false;
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.ctxLog.texts.some(t => t.text === "MASKED_NET" && t.alpha === 1), "disabled compile mask restores full alpha");
  h.GPU.reset();
}

// 6. Incremental damage variants: callout target texUploads, reactive card, imageMarkup, highlighter gesture, itemMeta add+delete+Undo/Redo, routing opacity, compaction
{
  let notesVisible = true, noteOpacity = 1, leaderDraws = 0;
  const mk = {
    kind: it => it.kind === "textframe" && it.ink ? "inkStroke" : it.kind === "textframe" && it.callout ? "callout" : null,
    policy: () => ({visible: () => notesVisible, hit: () => notesVisible, opacity: noteOpacity}),
    localView: () => ({visible: notesVisible, hiddenKinds: new Set(), minimized: new Set()}),
    darkPaper: () => false,
    drawLeaders() { leaderDraws++; }
  };
  const h = createHarness({markup: mk});
  const doc = {id: "dmg", kind: "schematic", sheet: {infinite: true}, items: [
    {id: "w1", kind: "wire", points: [[10, 10], [40, 10]]},
    {id: "u1", kind: "part", def: "ic", ref: "U1", value: "AMP", x: 20, y: 20, angle: 0},
    {id: "img1", kind: "image", x: 50, y: 10, w: 20, h: 15, src: "data:image/png;base64,AA=="},
    {id: "im1", kind: "imageMarkup", imageId: "img1", x: 52, y: 12, w: 5, h: 5},
    {id: "calc1", kind: "textframe", x: 50, y: 30, w: 20, h: 10, text: "V=I*R", calculation: true},
    {id: "co1", kind: "textframe", x: 50, y: 45, w: 20, h: 10, text: "Check wire", callout: {anchor: {itemId: "w1", docId: "dmg", at: [20, 10]}}},
    {id: "hi1", kind: "textframe", x: 10, y: 45, w: 15, h: 4, text: "", ink: {brush: "highlighter", gesture: "g1", width: 2, colour: "amber"}},
    {id: "hi2", kind: "textframe", x: 25, y: 45, w: 15, h: 4, text: "", ink: {brush: "highlighter", gesture: "g1", width: 2, colour: "amber"}},
    {id: "pen1", kind: "textframe", x: 10, y: 55, w: 15, h: 4, text: "", ink: {brush: "pen", width: 0.4, colour: "ink"}}
  ]};
  const I = h.makeView(doc);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  // Two highlighter strokes share 1 gesture card + pen stroke + img1 + calc1 + co1 = 5 cards (imageMarkup is painted on parent img1)
  assert.equal(h.GPU.stats(I).texCount, 5);

  // Wire edit (w1 is callout anchor): updates incrementally (0 builds) AND re-uploads co1 + chrome!
  const b0 = h.GPU.stats(I).builds, u0 = h.GPU.stats(I).updates, txBeforeCo = h.glLog.texUploads;
  doc.items[0].points = [[10, 10], [45, 10]];
  let from = I.cache.rev, to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [doc.items[0]], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).builds, b0);
  assert.equal(h.GPU.stats(I).updates, u0 + 1);
  assert.ok(h.glLog.texUploads > txBeforeCo, "moving callout-anchored wire re-uploads callout & chrome textures");

  // Routing-mode noteOpacity change invalidates reuseBase AND vp.chrome callout leaders!
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), true);
  const ldBeforeDim = leaderDraws, drawsBeforeDim = h.glLog.draws;
  noteOpacity = 0.35;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true}, false), true);
  assert.ok(h.glLog.draws > drawsBeforeDim, "routing-mode note opacity bypasses reuseBase");
  assert.ok(leaderDraws > ldBeforeDim, "routing-mode note opacity re-renders vp.chrome leaders");
  noteOpacity = 1;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);

  // Part edit invalidates reactive card (calc1)
  const txBeforePart = h.glLog.texUploads;
  doc.items[1].value = "OPA2";
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [doc.items[1]], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.glLog.texUploads > txBeforePart, "part edit re-rasterizes reactive card calc1");

  // Highlighter gesture edit invalidates shared gesture texture g:g1
  const txBeforeHi = h.glLog.texUploads;
  doc.items[6].x = 12;
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [doc.items[6]], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.glLog.texUploads > txBeforeHi, "editing highlighter stroke re-uploads shared gesture texture");

  // itemMeta add + Undo/Redo replacement + delete: cardCount must stay accurate (never drop remaining cards!)
  const extraCard = {id: "note-extra", kind: "textframe", x: 75, y: 10, w: 18, h: 10, text: "Added"};
  doc.items.push(extraCard);
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [extraCard], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).texCount, 6);
  // Undo/Redo replacement (same id in BOTH removed and changed)
  const replaced = {...extraCard, text: "Replaced"};
  doc.items[doc.items.length - 1] = replaced;
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [replaced], removed: [{id: extraCard.id, item: extraCard}], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  // Delete extraCard: remaining 5 cards must stay rendered!
  doc.items.pop();
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [], removed: [{id: replaced.id, item: replaced}], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).texCount, 5, "add + Undo/Redo replace + delete preserves exact cardCount");

  // Wire NOT anchored to callout: 0 vp/card texture re-uploads!
  const w2 = {id: "w2", kind: "wire", points: [[5, 5], [15, 5]]};
  doc.items.push(w2);
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [w2], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  const txBeforeW2Move = h.glLog.texUploads;
  w2.points = [[5, 5], [18, 5]];
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [w2], removed: [], known: true, itemsKnown: true});
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.glLog.texUploads, txBeforeW2Move, "unanchored wire edit triggers 0 viewport/card texture uploads");

  // Remove imageMarkup wrapped as {id, item} drops parent img1 card texture too
  const im = doc.items.splice(3, 1)[0];
  from = I.cache.rev; to = I.bumpRev();
  h.GPU.damage(I, I.cache, {from, to, changed: [], removed: [{id: im.id, item: im}], known: true, itemsKnown: true});
  const txBeforeImgDrop = h.glLog.texUploads;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(h.glLog.texUploads > txBeforeImgDrop, "removing {id, item} imageMarkup re-rasterizes parent img1 card");

  // Toggle notesVisible -> triggers lookSig change & rebuild cleanly
  const buildsBeforeNotes = h.GPU.stats(I).builds;
  notesVisible = false;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).builds, buildsBeforeNotes + 1, "toggling notesVisible invalidates scene cleanly");

  // Buffer compaction: >256 dead wire slots compacts on settled frame
  const bBeforeCompact = h.GPU.stats(I).builds;
  for (let k = 0; k < 270; k++) {
    w2.points = [[5, 5], [18 + (k % 3), 5]];
    from = I.cache.rev; to = I.bumpRev();
    h.GPU.damage(I, I.cache, {from, to, changed: [w2], removed: [], known: true, itemsKnown: true});
    h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, true);
  }
  // Settled frame triggers compaction rebuild (dead * 2 > n)
  h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false);
  assert.ok(h.GPU.stats(I).builds > bBeforeCompact, "compaction rebuilds scene when dead slots exceed threshold");
  h.GPU.reset();
}

// 7. Parked-scene LRU order + unparking after evictDocuments() clears st.scene (zero buffer leak!)
{
  const h = createHarness();
  const docs = ["A", "B", "C", "D"].map(id => ({id, kind: "schematic", sheet: {infinite: true}, items: [{id: "w" + id, kind: "wire", points: [[0, 0], [10, 0]]}]}));
  const I = h.makeView(docs[0]);
  for (const d of docs) { I.sync(d); assert.equal(h.GPU.render(I, d, h.defs, {reuseBase: true, noReuse: true}, false), true); }
  assert.equal(h.GPU.stats(I).builds, 4);
  assert.equal(h.GPU.stats(I).parked, 3);
  // Switch back to oldest parked sheet A: MUST reuse parked scene A (builds stays 4)!
  I.sync(docs[0]);
  assert.equal(h.GPU.render(I, docs[0], h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).builds, 4, "switching back to oldest parked sheet A unparks A without rebuilding it");
  // Evict active sheet A (st.scene becomes null), then render parked sheet C -> MUST unpark C with 0 extra builds!
  h.GPU.evictDocuments(I, [docs[0]]);
  assert.equal(h.GPU.stats(I).parked, 3);
  I.sync(docs[2]);
  assert.equal(h.GPU.render(I, docs[2], h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).builds, 4, "unparks parked sheet C after active sheet eviction without duplicate build/leak");
  assert.equal(h.GPU.stats(I).parked, 2);
  h.GPU.evictDocuments(I, [docs[1]]);
  assert.equal(h.GPU.stats(I).parked, 1, "evictDocuments frees closed parked doc");
  h.GPU.reset();
}

// 8. LRU VRAM cap eviction (same-frame non-eviction guard + alternating A<->B pan thrash + 0 liveTex leaks)
{
  const h = createHarness();
  h.sandbox.__waffleSchGpuTexCapMB = 0.08;
  const doc = {id: "lru", kind: "schematic", sheet: {infinite: true}, items: []};
  for (let k = 0; k < 12; k++) doc.items.push({id: "c" + k, kind: "textframe", x: k * 25, y: 0, w: 20, h: 15, text: "Card " + k});
  const I = h.makeView(doc);
  I.setCam(40, 10, 4, 1);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.equal(h.GPU.stats(I).texEvictions, 0, "same-frame textures are never evicted mid-frame");
  for (let step = 0; step < 4; step++) {
    I.setCam(step % 2 ? 40 : 240, 10, 4, 1);
    assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  }
  assert.ok(h.GPU.stats(I).texEvictions > 0, "alternating pans evict previous-frame LRU textures");
  h.GPU.reset();
  assert.equal(h.glLog.liveTex.size, 0, "0 leaked WebGL textures after LRU thrash + reset");
}

// 9. st.over memory-limit backoff, non-silent status().reason, diagnosticState().state === "memory-limit", and camera-move recovery
{
  const h = createHarness();
  const doc = {id: "cap-doc", kind: "schematic", sheet: {infinite: true}, items: [
    {id: "nanCard", kind: "textframe", x: NaN, y: 0, w: 20, h: 10, text: "NaN"},
    {id: "bigCard", kind: "textframe", x: 10, y: 10, w: 120, h: 90, text: "Big"}
  ]};
  const I = h.makeView(doc);
  I.cache.boxes.set(doc.items[0], [NaN, 0, Infinity, 10]);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true, "NaN/Infinity card box does not poison texBytes");
  assert.ok(Number.isFinite(h.GPU.stats(I).texBytes));

  h.sandbox.__waffleSchGpuCapMB = 1.95; // allows 800x600 backing (1.83 MiB) but not backing + bigCard
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), false, "exceeding capBytes falls back cleanly to 2D");
  assert.equal(h.GPU.status(I).renderer, "2d");
  assert.match(h.GPU.status(I).reason, /GPU memory/, "status().reason explains memory limit (non-silent!)");
  assert.equal(h.GPU.diagnosticState(I).state, "memory-limit", "diagnosticState reports memory-limit");
  assert.equal(h.GPU.stats(I).texBytes, 0);
  // Same camera frame hits backoff without thrashing GPU draws!
  const drawsAtBackoff = h.glLog.draws, buildsAtBackoff = h.GPU.stats(I).builds;
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), false);
  assert.equal(h.glLog.draws, drawsAtBackoff, "st.over backoff prevents per-frame GPU<->2D thrashing");
  // Moving camera during active gesture=true MUST NOT bypass cap backoff!
  I.setCam(60, 40, 4, 1);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, true), false);
  assert.equal(h.GPU.stats(I).builds, buildsAtBackoff, "active gesture pan does not rebuild under cap backoff");
  // Settled pan to an empty area recovers GPU rendering!
  I.setCam(5000, 5000, 4, 1);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true, "panning to empty area recovers from memory-limit");

  // Viewport cap rejection MUST NOT be bypassed by moving camera!
  h.sandbox.__waffleSchGpuCapMB = 1.0; // smaller than 800x600*4 = 1.83 MiB viewport backing
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), false);
  assert.equal(h.GPU.diagnosticState(I).state, "memory-limit");
  const buildsAtVp = h.GPU.stats(I).builds;
  I.setCam(5100, 5100, 4, 1);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), false);
  assert.equal(h.GPU.stats(I).builds, buildsAtVp, "camera move never bypasses viewport memory-limit rejection");
  h.GPU.reset();
}

// 10. Context loss/restore across 4 frames, context-lost composite() === null, MAX_LOSSES, MAX_VIEWS, hide() position preservation
{
  const h = createHarness();
  const doc = {id: "ctx", kind: "schematic", sheet: {infinite: true}, items: [{id: "w1", kind: "wire", points: [[0, 0], [20, 0]]}]};
  const I = h.makeView(doc);
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  // Sibling PCB canvas visible: hide(I) must preserve position="relative"
  const fakePcb = {className: "atrium-gpu-board", style: {display: "block"}};
  h.parent.children.push(fakePcb);
  h.GPU.hide(I);
  assert.equal(h.mainCanvas.style.position, "relative", "hide(I) preserves position='relative' when sibling PCB WebGL canvas is shown");
  h.parent.children.pop();
  assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true);

  // Context loss + composite() === null + restore across 4 frames
  assert.equal(h.GPU.loseContext(I), true);
  assert.equal(h.GPU.status(I).renderer, "2d");
  assert.equal(h.GPU.composite(I), null, "composite() returns null while context is lost");
  assert.equal(h.surfacesLost, 1);
  h.glLog.contexts.at(-1).getExtension("WEBGL_lose_context").restoreContext();
  for (let f = 1; f <= 4; f++) assert.equal(h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false), true, "restored frame " + f);
  assert.equal(h.GPU.stats(I).restored, 1);

  // Exceed MAX_LOSSES (4) permanently disables view and releases active context slot
  for (let k = 0; k < 4; k++) {
    h.GPU.loseContext(I);
    if (k < 3) {
      h.glLog.contexts.at(-1).getExtension("WEBGL_lose_context").restoreContext();
      h.GPU.render(I, doc, h.defs, {reuseBase: true, noReuse: true}, false);
    }
  }
  assert.equal(h.GPU.diagnosticState(I).state, "disabled", "exceeding MAX_LOSSES disables view");
  assert.equal(h.GPU.diagnosticState(I).contexts, 0, "permanently disabled view does not consume activeContextCount");
  assert.equal(h.GPU.diagnosticState(I).activeBytes, 0, "permanently disabled view reports 0 activeBytes");

  // MAX_VIEWS (6) enforcement
  const views = [];
  for (let k = 0; k < 6; k++) {
    const cv = makeMockCanvas(800, 600, {glLog: h.glLog, ctxLog: h.ctxLog, docRef: h.docRef, parentNode: h.parent});
    const V = h.makeView(doc, cv);
    assert.equal(h.GPU.render(V, doc, h.defs, {reuseBase: true, noReuse: true}, false), true, "view " + k + " acquires context");
    views.push(V);
  }
  const cv7 = makeMockCanvas(800, 600, {glLog: h.glLog, ctxLog: h.ctxLog, docRef: h.docRef, parentNode: h.parent});
  const V7 = h.makeView(doc, cv7);
  assert.equal(h.GPU.render(V7, doc, h.defs, {reuseBase: true, noReuse: true}, false), false, "7th view respects MAX_VIEWS=6");
  assert.match(h.GPU.status(V7).reason, /more than 6/);
  h.GPU.reset();
}

// 11. Option A overview headers on infinite vs finite sheets & hidden window zero-draw
{
  const h = createHarness();
  const infDoc = {id: "ov", kind: "schematic", sheet: {infinite: true}, items: [
    {id: "f1", kind: "textframe", role: "frame", x: 0, y: 0, w: 60, h: 40, text: "Power Stage"},
    {id: "u10", kind: "part", def: "ic", ref: "U10", value: "LDO", x: 20, y: 20, angle: 0},
    {id: "w10", kind: "wire", points: [[26, 20], [40, 20]]}
  ]};
  const I = h.makeView(infDoc);
  I.setCam(30, 20, 0.9, 1);
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  const hasClusterHeader = () => h.ctxLog.texts.some(t => t.text === "Power Stage" && String(t.font).startsWith("600 11px"));
  assert.ok(hasClusterHeader(), "infinite overview draws screen-space cluster header");

  // Suppressed on finite sheets
  const finDoc = {id: "fin-ov", kind: "schematic", sheet: {size: "Altium A4", orientation: "landscape"}, items: infDoc.items};
  I.sync(finDoc);
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I, finDoc, h.defs, {reuseBase: true, noReuse: true}, false), true);
  assert.ok(!hasClusterHeader(), "finite sheet suppresses infinite overview cluster headers");

  // Suppressed under pixelParity
  I.sync(infDoc);
  h.ctxLog.texts.length = 0;
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true, pixelParity: true}, false), true);
  assert.ok(!hasClusterHeader(), "pixelParity suppresses overview cluster headers");

  // Hidden window: zero draws
  const d0 = h.glLog.draws;
  h.setVisible(false);
  assert.equal(h.GPU.render(I, infDoc, h.defs, {reuseBase: true, noReuse: true}, false), false);
  assert.equal(h.glLog.draws, d0);
  assert.equal(h.GPU.diagnosticState(I).state, "paused");
  h.GPU.reset();
}

console.log("PASS canvas-gpu-schematic: isolated harnesses, eligibility, retained vectors, compile masks, hollow containers, incremental damage, parked LRU, memory-limit backoff, context loss/restore, MAX_VIEWS, MAX_LOSSES, queuePrepare, reuseBase+composite, overview LOD.");
