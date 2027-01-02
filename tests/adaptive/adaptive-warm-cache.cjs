"use strict";
// Unit & integration tests for adaptive warm-cache retention weights across:
//   palette.js (cap 3), canvas-gpu.js (cap 2), canvas-fast.js (cap 3) — Node & JSC.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {makeStorage, makeHostEmitter, withGlobals} = require("../support/adaptive-harness.cjs");

const prevLSDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = makeStorage(), store = storage._map;
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

const prefValues = new Map([["adaptive.enabled", true], ["adaptive.prewarm", true]]);
globalThis.WafflePrefs = {get: k => (prefValues.has(k) ? prefValues.get(k) : undefined), on: () => () => {}};
require("../../app/kernel/trace/kernel-host.js");
globalThis.WaffleKernelHost.provide("prefs", globalThis.WafflePrefs);
require("../../app/shared/adaptive/adaptive-stats.js");
require("../../app/shell/workbench/adaptive.js");
const Adaptive = globalThis.WaffleAdaptive;
assert.ok(typeof Adaptive?.cacheRanker === "function" && typeof Adaptive.sharedRanker === "function");

let nowMs = 1_700_000_000_000;
const tick = (ms = 1000) => { nowMs += ms; return nowMs; };
Adaptive.setClock(() => nowMs); Adaptive.setTestEnabled(true);

function withKeyAuditSpy(fn) {
  const real = globalThis.WaffleAdaptive, events = [], wrappedCache = new WeakMap();
  const wrapRanker = (inner, scope) => {
    let cached = wrappedCache.get(inner);
    if (cached) return cached;
    cached = Object.freeze({
      scope: inner.scope, clear: () => inner.clear(), size: () => inner.size(),
      touch(id, t) { assert.equal(typeof id, "string"); events.push({scope, op: "touch", id}); return inner.touch(id, t); },
      seed(id, t) { assert.equal(typeof id, "string"); events.push({scope, op: "seed", id}); return inner.seed(id, t); },
      score(id, t) { assert.equal(typeof id, "string"); return inner.score(id, t); },
      forget(id) { assert.equal(typeof id, "string"); events.push({scope, op: "forget", id}); return inner.forget(id); },
      pickVictim(entries, keyOf, t) {
        assert.equal(Array.isArray(entries), false);
        let count = 0;
        const wk = typeof keyOf === "function" ? e => { count++; const k = keyOf(e); assert.equal(typeof k, "string"); return k; } : keyOf;
        const v = inner.pickVictim(entries, wk, t);
        events.push({scope, op: "pickVictim", count});
        return v;
      },
    });
    wrappedCache.set(inner, cached);
    return cached;
  };
  const wrapped = Object.create(real, {
    cacheRanker: {value: (s, o) => wrapRanker(real.cacheRanker(s, o), s)},
    sharedRanker: {value: (s, o) => wrapRanker(real.sharedRanker(s, o), s)},
  });
  const count = (scope, op, id) => events.filter(e => e.scope === scope && e.op === op && e.id === id).length;
  return withGlobals({WaffleAdaptive: wrapped}, () => fn({events, count}));
}

const resetAdaptive = (prewarm = true, testEnabled = true) => {
  assert.equal(Adaptive.activeTimerCount(), 0);
  Adaptive.clear("all"); prefValues.set("adaptive.prewarm", prewarm); Adaptive.setTestEnabled(testEnabled);
};
const forLruModes = fn => {
  for (const mode of ["prewarm-off", "disabled", "absent"]) {
    resetAdaptive(mode !== "prewarm-off", mode !== "disabled");
    withGlobals(mode === "absent" ? {WaffleAdaptive: undefined} : {}, () => fn(mode));
  }
};

try {
  // 1. Palette warm index (WARM_INDEX_MAX = 3)
  let ixSeq = 0;
  globalThis.WaffleSearchIndex = {
    create: () => ({id: ++ixSeq, setGroup() {}, source: () => [], stats: () => ({entries: 1})}),
    runIdle: () => ({cancel() {}}),
  };
  require("../../app/shell/palette-search/palette.js");
  const Palette = globalThis.WafflePalette;

  function createPaletteHarness(projects, sessionIds = null) {
    const em = makeHostEmitter(), sessions = new Map();
    let activeProject = projects[0];
    projects.forEach((p, idx) => {
      const disposeFns = new Set();
      const sess = {
        project: p, disposed: false, onDispose: fn => disposeFns.add(fn),
        dispose() { this.disposed = true; sessions.delete(p); for (const fn of [...disposeFns]) fn(); },
      };
      if (sessionIds?.[idx]) sess.id = sessionIds[idx];
      sessions.set(p, sess);
    });
    Palette.attach({
      project: () => activeProject, defs: () => new Map(),
      doc: () => ({id: (activeProject.id || activeProject.name || "doc") + "-doc", kind: "pcb"}),
      currentId: () => (activeProject.id || activeProject.name || "doc") + "-doc",
      sessions: () => [...sessions.values()], session: p => sessions.get(p) || null,
      on: em.on, onEdit: (f, o) => em.on("change", f, o),
    });
    Palette.startIndex();
    const initialIx = new Map([[activeProject, Palette.index()]]);
    return {
      sessions,
      switchTo(proj) {
        tick(200); activeProject = proj; em.emit("replace", {switched: true});
        const restored = Palette.index(), hit = restored !== null && restored === initialIx.get(proj);
        if (!restored) { Palette.startIndex(); initialIx.set(proj, Palette.index()); }
        assert.ok(Palette.warmIndexCount() <= 3);
        return {hit, ix: Palette.index()};
      },
    };
  }
  const makeProjects = () => ["ProjA", "ProjB", "ProjC", "ProjD", "ProjE"].map(name => ({id: name.toLowerCase(), name}));

  resetAdaptive();
  withKeyAuditSpy(spy => {
    const [A, B, C, D, E] = makeProjects(), H = createPaletteHarness([A, B, C, D, E]);
    H.switchTo(B);
    for (const p of [A, B, A, B]) assert.equal(H.switchTo(p).hit, true);
    for (const p of [C, D, E]) H.switchTo(p);
    assert.deepEqual([Palette.warmIndexCount(), H.switchTo(A).hit, H.switchTo(B).hit, H.switchTo(C).hit], [3, true, true, false]);
    const warmBefore = Palette.warmIndexCount(), forgetBefore = spy.count("palette-warm-index", "forget", A.id);
    H.sessions.get(A).dispose();
    assert.equal(Palette.warmIndexCount(), warmBefore - 1);
    assert.ok(spy.count("palette-warm-index", "forget", A.id) > forgetBefore);
  });

  // 1A-2. Two "Untitled" projects with distinct session IDs
  resetAdaptive();
  withKeyAuditSpy(spy => {
    const U1 = {name: "Untitled"}, U2 = {name: "Untitled"};
    const [B, C, D, E] = ["b", "c", "d", "e"].map(k => ({id: "proj-" + k, name: "Board" + k.toUpperCase()}));
    const H = createPaletteHarness([U1, U2, B, C, D, E], ["sess-u1", "sess-u2", "sess-b", "sess-c", "sess-d", "sess-e"]);
    H.switchTo(U2); H.switchTo(B);
    for (const p of [U2, B, U2, B]) assert.equal(H.switchTo(p).hit, true);
    H.sessions.get(U1).dispose();
    assert.ok(spy.count("palette-warm-index", "forget", "sess-u1") >= 1);
    assert.deepEqual([spy.count("palette-warm-index", "forget", "sess-u2"), spy.count("palette-warm-index", "forget", "Untitled")], [0, 0]);
    for (const p of [C, D, E]) H.switchTo(p);
    assert.deepEqual([H.switchTo(U2).hit, H.switchTo(B).hit, H.switchTo(C).hit], [true, true, false]);
    H.switchTo(U2); H.switchTo(B); H.sessions.delete(U2);
    assert.ok(Palette.warmIndexCount() <= 2);
    assert.deepEqual([spy.count("palette-warm-index", "forget", "sess-u2"), spy.count("palette-warm-index", "forget", "Untitled")], [1, 0]);
  });

  forLruModes(mode => {
    const [A, B, C, D, E] = makeProjects(), H = createPaletteHarness([A, B, C, D, E]);
    for (const p of [B, A, B, A, B, C, D, E]) H.switchTo(p);
    assert.deepEqual([Palette.warmIndexCount(), H.switchTo(A).hit], [3, false], mode);
  });

  // 2. GPU parked scenes (cap = 2)
  for (const m of ["../../app/kernel/model/model.js", "../../app/packages/pcb-editing/pcb-appearance.js", "../../app/kernel/geometry/resolved-geometry-curves.js"]) require(m);
  const gpuCoreCode = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-core.js"), "utf8");
  const gpuCode = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8");
  function createGpuSandbox(adaptiveObj, panelObj) {
    const sandbox = vm.createContext({
      Waffle: globalThis.Waffle, WaffleGeometryCurves: globalThis.WaffleGeometryCurves,
      WaffleLayers: globalThis.WaffleLayers, WafflePCBAppearance: globalThis.WafflePCBAppearance,
      WaffleAdaptive: adaptiveObj, WafflePanel: panelObj,
      WaffleCanvas: {registerRenderer() {}, resizeBacking(c, w, h) { c.width = w; c.height = h; }},
      WaffleCanvasGPUPref: {decision: () => ({use: true})}, WafflePower: {visible: () => true, onChange: () => () => {}},
      WebGL2RenderingContext() {},
    });
    vm.runInContext(gpuCoreCode, sandbox);
    vm.runInContext(gpuCode.replace("{render, damage, stats,", "{render, damage, stats, views, update,"), sandbox);
    const gpu = sandbox.WaffleCanvasGPU, I = {id: "view-1"};
    const st = {gl: {deleteBuffer() {}, deleteVertexArray() {}}, scene: null, parked: new Map(), stats: {builds: 0, buildMs: 0}, lean: false};
    gpu.views.set(I, st);
    return {gpu, I, st};
  }
  const makeGpuCache = id => { const doc = {id, kind: "pcb", items: []}; return {doc, items: doc.items, all: [], byId: new Map(), rev: 1, lib: 1, defs: new Map(), prints: new Map()}; };

  resetAdaptive();
  withKeyAuditSpy(spy => {
    const {gpu, I, st} = createGpuSandbox(globalThis.WaffleAdaptive);
    const [cA, cB, cC, cD, cE] = ["doc-a", "doc-b", "doc-c", "doc-d", "doc-e"].map(makeGpuCache);
    for (const c of [cA, cB, cA, cB]) { tick(100); gpu.update(st, c, "Top"); }
    assert.equal(st.stats.builds, 2);
    tick(100); gpu.update(st, cC, "Top");
    for (let f = 0; f < 20; f++) { tick(16); gpu.update(st, cC, "Top"); }
    assert.ok(st.parked.size === 2 && st.parked.has(cA) && st.parked.has(cB));
    tick(100); gpu.update(st, cD, "Top");
    assert.ok(st.parked.size === 2 && st.parked.has(cA) && st.parked.has(cB) && !st.parked.has(cC));
    tick(100); gpu.update(st, cE, "Top");
    assert.ok(st.parked.size === 2 && st.parked.has(cA) && st.parked.has(cB) && !st.parked.has(cD));
    const buildsBefore = st.stats.builds;
    tick(100); gpu.update(st, cA, "Top");
    assert.equal(st.stats.builds, buildsBefore);

    const fBefore = spy.count("canvas-gpu-parked", "forget", "doc-b");
    gpu.evictDocuments(I, [cB.doc]);
    assert.deepEqual([st.parked.has(cB), spy.count("canvas-gpu-parked", "forget", "doc-b") - fBefore], [false, 1]);
    for (const c of [cB, cC, cD]) { tick(100); gpu.update(st, c, "Top"); }
    assert.ok(st.parked.size === 2 && st.parked.has(cA) && !st.parked.has(cB));
  });

  // 2A-2. Projected panel doc on GPU
  resetAdaptive();
  withKeyAuditSpy(spy => {
    const panelRoot = {id: "panel-1", kind: "panel", name: "Main Panel"}, projMap = new WeakMap();
    const makePanelCache = () => { const c = makeGpuCache("panel-1:view"); projMap.set(c.doc, {doc: c.doc, root: panelRoot}); return c; };
    const {gpu, I, st} = createGpuSandbox(globalThis.WaffleAdaptive, {projectionOf: d => projMap.get(d) || null});
    const [cA, cB, cD] = ["doc-a", "doc-b", "doc-d"].map(makeGpuCache);
    for (const c of [cA, cB, cA, cB]) { tick(100); gpu.update(st, c, "Top"); }
    let lastPanel = makePanelCache();
    tick(100); gpu.update(st, lastPanel, "Top");
    for (let r = 0; r < 10; r++) { tick(50); lastPanel = makePanelCache(); gpu.update(st, lastPanel, "Top"); }
    assert.deepEqual([spy.count("canvas-gpu-parked", "touch", "panel-1"), spy.count("canvas-gpu-parked", "touch", "panel-1:view")], [1, 0]);
    tick(100); gpu.update(st, cD, "Top");
    assert.ok(st.parked.size === 2 && st.parked.has(cA) && st.parked.has(cB) && !st.parked.has(lastPanel));

    const pFresh = makePanelCache();
    tick(100); gpu.update(st, pFresh, "Top"); tick(100); gpu.update(st, cA, "Top");
    assert.ok(st.parked.has(pFresh));
    gpu.evictDocuments(I, [panelRoot]);
    assert.deepEqual([st.parked.has(pFresh), spy.count("canvas-gpu-parked", "forget", "panel-1"), spy.count("canvas-gpu-parked", "forget", "panel-1:view")], [false, 1, 0]);
  });

  // 2A-3. evictDocuments releases st.revealCopy when activeMatched === false
  {
    resetAdaptive();
    const panelRoot = {id: "panel-rev", kind: "panel", name: "Reveal Panel"}, projMap = new WeakMap();
    const {gpu, I, st} = createGpuSandbox(Adaptive, {projectionOf: d => projMap.get(d) || null});
    const [cOpen, cClosed, cPanel] = ["doc-open", "doc-closed", "panel-rev:view"].map(makeGpuCache);
    projMap.set(cPanel.doc, {doc: cPanel.doc, root: panelRoot});
    tick(100); gpu.update(st, cOpen, "Top");
    for (const [revDoc, evictDoc, w, h, cleared] of [[cClosed.doc, cClosed.doc, 640, 480, true], [cPanel.doc, panelRoot, 800, 600, true], [cOpen.doc, cClosed.doc, 512, 512, false]]) {
      const cvs = {width: w, height: h};
      st.revealCopy = {doc: revDoc, wires: {}, at: "k", canvas: cvs};
      gpu.evictDocuments(I, [evictDoc]);
      assert.deepEqual(cleared ? [st.revealCopy, cvs] : [st.revealCopy?.doc, cvs], cleared ? [null, {width: 1, height: 1}] : [cOpen.doc, {width: w, height: h}]);
      assert.equal(st.scene.cache, cOpen);
    }
  }

  forLruModes(mode => {
    const {gpu, st} = createGpuSandbox(mode === "absent" ? undefined : Adaptive);
    const [cA, cB, cC, cD] = ["doc-a", "doc-b", "doc-c", "doc-d"].map(makeGpuCache);
    for (const c of [cA, cB, cA, cB, cC, cD]) { tick(100); gpu.update(st, c, "Top"); }
    assert.ok(st.parked.size === 2 && !st.parked.has(cA) && st.parked.has(cB) && st.parked.has(cC), mode);
  });

  // 3. CanvasFast parked caches (cap = 3)
  require("../../app/shell/canvas-host/canvas-fast.js");
  const CanvasFast = globalThis.WaffleCanvasFast;
  function createFastHarness(docs) {
    const caches = new Map(), conns = new Map(), pours = new Map();
    for (const d of docs) { caches.set(d, {doc: d, tag: "cache:" + d.id}); conns.set(d, {doc: d, tag: "conn:" + d.id}); pours.set(d, {doc: d, tag: "pour:" + d.id}); }
    const I = {cache: caches.get(docs[0]), connectivity: conns.get(docs[0]), pourCache: pours.get(docs[0])};
    return {
      I, caches, conns, pours,
      switchTo(doc) {
        tick(200); const prev = I.cache; CanvasFast.park(I, doc);
        const restored = I.cache !== prev && I.cache === caches.get(doc);
        if (!restored) { const fresh = {doc, tag: "rebuilt:" + doc.id + ":" + nowMs}; caches.set(doc, fresh); I.cache = fresh; I.connectivity = conns.get(doc); I.pourCache = pours.get(doc); }
        return restored;
      },
    };
  }
  const makeDocs = () => ["sch-main", "pcb-main", "sch-aux1", "sch-aux2", "sch-aux3", "sch-aux4"].map(id => ({id, kind: id.startsWith("pcb") ? "pcb" : "schematic"}));

  resetAdaptive();
  withKeyAuditSpy(spy => {
    const [A, B, C, D, E, F] = makeDocs(), H = createFastHarness([A, B, C, D, E, F]);
    H.switchTo(B);
    for (const d of [A, B, A, B]) assert.equal(H.switchTo(d), true);
    CanvasFast.invalidate(H.I, B, true);
    for (const d of [C, D, E, F]) H.switchTo(d);

    const origA = H.caches.get(A), origB = H.caches.get(B);
    assert.ok(H.switchTo(A) && H.I.cache === origA && H.I.connectivity === H.conns.get(A));
    assert.ok(H.switchTo(B) && H.I.cache === origB && H.I.pourCache === H.pours.get(B));
    assert.equal(H.switchTo(C), false);

    const invBefore = spy.count("canvas-fast-parked", "forget", A.id);
    CanvasFast.invalidate(H.I, A, false);
    assert.deepEqual([spy.count("canvas-fast-parked", "forget", A.id), H.switchTo(A)], [invBefore, false]);
    for (const d of [B, D, E, F]) H.switchTo(d);
    assert.equal(H.switchTo(A), true);

    H.switchTo(B);
    const evBefore = spy.count("canvas-fast-parked", "forget", A.id);
    CanvasFast.evictDocuments(H.I, [A]);
    assert.deepEqual([spy.count("canvas-fast-parked", "forget", A.id) - evBefore, H.switchTo(A)], [1, false]);

    const [P, Q, R, S, T] = ["ev-p", "ev-q", "ev-r", "ev-s", "ev-t"].map(id => ({id, kind: "pcb"}));
    const Hev = createFastHarness([P, Q, R, S, T]);
    for (const d of [Q, P, Q, P, Q]) Hev.switchTo(d);
    CanvasFast.evictDocuments(Hev.I, [P]);
    assert.equal(Hev.switchTo(P), false);
    for (const d of [R, S, T]) Hev.switchTo(d);
    assert.deepEqual([Hev.switchTo(Q), Hev.switchTo(P)], [true, false]);

    const extra = ["x1", "x2", "x3", "x4", "x5"].map(id => ({id, kind: "schematic"})), H2 = createFastHarness(extra);
    for (let i = 1; i < extra.length; i++) H2.switchTo(extra[i]);
    assert.equal(H2.switchTo(extra[0]), false);
  });

  // 3A-2. Projected panel doc on CanvasFast
  resetAdaptive();
  withKeyAuditSpy(spy => {
    const panelRoot = {id: "panel-1", kind: "panel", name: "Main Panel"}, projMap = new WeakMap();
    const makePanelDoc = () => { const d = {id: "panel-1:view", kind: "pcb", panelView: "panel-1"}; projMap.set(d, {doc: d, root: panelRoot}); return d; };
    withGlobals({WafflePanel: {projectionOf: d => projMap.get(d) || null}}, () => {
      const docA = {id: "fast-a", kind: "pcb"}, p1 = makePanelDoc(), p2 = makePanelDoc(), docB = {id: "fast-b", kind: "pcb"};
      const H = createFastHarness([docA, p1, p2, docB]);
      H.switchTo(p1); H.switchTo(p2);
      assert.deepEqual([spy.count("canvas-fast-parked", "touch", "panel-1"), spy.count("canvas-fast-parked", "touch", "panel-1:view")], [1, 0]);
      H.switchTo(docB); CanvasFast.evictDocuments(H.I, [panelRoot]);
      assert.deepEqual([spy.count("canvas-fast-parked", "forget", "panel-1"), spy.count("canvas-fast-parked", "forget", "panel-1:view"), H.switchTo(p2)], [1, 0, false]);
    });
  });

  forLruModes(mode => {
    const [A, B, C, D, E] = makeDocs(), H = createFastHarness([A, B, C, D, E]);
    for (const d of [B, A, B, A, B, C, D, E]) H.switchTo(d);
    assert.equal(H.switchTo(A), false, mode);
  });

  // 4. Zero timers & zero localStorage writes invariants
  assert.deepEqual([Adaptive.activeTimerCount(), storage.writeCount(), store.size], [0, 0, 0]);
  console.log("PASS adaptive warm-cache retention weights (palette, canvas-gpu, canvas-fast, LRU fallback, zero timers/storage)");
} finally {
  Adaptive.clear("all"); Adaptive.setTestEnabled(null); Adaptive.setClock(null);
  if (prevLSDesc) Object.defineProperty(globalThis, "localStorage", prevLSDesc); else delete globalThis.localStorage;
}
