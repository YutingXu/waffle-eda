"use strict";
// Unit & integration tests for adaptive warm-cache retention weights across:
//   - app/shell/palette-search/palette.js (WARM_INDEX_MAX = 3)
//   - app/shell/canvas-host/canvas-gpu.js (st.parked cap = 2)
//   - app/shell/canvas-host/canvas-fast.js (PARK_MAX = 3)
// Exercises real WaffleAdaptive + WaffleAdaptiveStats AND disabled/absent fallbacks.
// Runs cleanly in both Node and JavaScriptCore (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// ---- Spy localStorage (must NEVER be written by cache rankers) ----------------
const store = new Map();
let storageWrites = 0;
const storage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { storageWrites++; store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  key: i => [...store.keys()][i] ?? null,
  get length() { return store.size; }
};
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

// ---- Minimal WafflePrefs stub to toggle adaptive.prewarm ----------------------
const prefValues = new Map([
  ["adaptive.enabled", true],
  ["adaptive.prewarm", true]
]);
globalThis.WafflePrefs = {
  get: k => prefValues.has(k) ? prefValues.get(k) : undefined,
  on: () => () => {}
};

// ---- Load real WaffleAdaptiveStats + WaffleAdaptive ---------------------------
require("../../app/kernel/trace/kernel-host.js");
globalThis.WaffleKernelHost.provide("prefs", globalThis.WafflePrefs);
require("../../app/shared/adaptive/adaptive-stats.js");
require("../../app/shell/workbench/adaptive.js");
const Adaptive = globalThis.WaffleAdaptive;
assert.ok(Adaptive && typeof Adaptive.cacheRanker === "function", "WaffleAdaptive.cacheRanker must be exported");
assert.ok(typeof Adaptive.sharedRanker === "function", "WaffleAdaptive.sharedRanker must be exported");

let nowMs = 1_700_000_000_000;
const tick = (ms = 1000) => { nowMs += ms; return nowMs; };
Adaptive.setClock(() => nowMs);
Adaptive.setTestEnabled(true);

// ---- Spy wrapper for verifying string-only keys & forget() calls --------------
function installKeyAuditSpy() {
  const realAdaptive = globalThis.WaffleAdaptive;
  const events = [];
  const wrappedCache = new WeakMap();
  const wrapRanker = (inner, scope) => {
    let cached = wrappedCache.get(inner);
    if (cached) return cached;
    cached = Object.freeze({
      scope: inner.scope,
      touch(id, t) {
        assert.equal(typeof id, "string", `${scope}.touch must receive string ID only`);
        events.push({scope, op: "touch", id});
        return inner.touch(id, t);
      },
      seed(id, t) {
        assert.equal(typeof id, "string", `${scope}.seed must receive string ID only`);
        events.push({scope, op: "seed", id});
        return inner.seed(id, t);
      },
      score(id, t) {
        assert.equal(typeof id, "string", `${scope}.score must receive string ID only`);
        return inner.score(id, t);
      },
      pickVictim(entries, keyOf, t) {
        assert.equal(Array.isArray(entries), false, `${scope}.pickVictim must receive Map iterator directly without array allocation`);
        let count = 0;
        const wrappedKeyOf = typeof keyOf === "function"
          ? entry => {
              count++;
              const k = keyOf(entry);
              assert.equal(typeof k, "string", `${scope}.pickVictim keyOf must return string ID only`);
              return k;
            }
          : keyOf;
        const victim = inner.pickVictim(entries, wrappedKeyOf, t);
        events.push({scope, op: "pickVictim", count});
        return victim;
      },
      forget(id) {
        assert.equal(typeof id, "string", `${scope}.forget must receive string ID only`);
        events.push({scope, op: "forget", id});
        return inner.forget(id);
      },
      clear: () => inner.clear(),
      size: () => inner.size()
    });
    wrappedCache.set(inner, cached);
    return cached;
  };
  const wrapped = Object.create(realAdaptive, {
    cacheRanker: {
      value(scope, opts) { return wrapRanker(realAdaptive.cacheRanker(scope, opts), scope); }
    },
    sharedRanker: {
      value(scope, opts) { return wrapRanker(realAdaptive.sharedRanker(scope, opts), scope); }
    }
  });
  globalThis.WaffleAdaptive = wrapped;
  return {
    events,
    restore() { globalThis.WaffleAdaptive = realAdaptive; }
  };
}

// ==============================================================================
// 1. Palette warm index (app/shell/palette-search/palette.js, WARM_INDEX_MAX=3)
// ==============================================================================
let ixSeq = 0;
globalThis.WaffleSearchIndex = {
  create() {
    return {
      id: ++ixSeq,
      setGroup() {},
      source() { return []; },
      stats() { return {entries: 1}; }
    };
  },
  runIdle() { return {cancel() {}}; }
};
require("../../app/shell/palette-search/palette.js");
const Palette = globalThis.WafflePalette;

function createPaletteHarness(projects, sessionIds = null) {
  const listeners = new Map();
  const sessions = new Map();
  let activeProject = projects[0];
  projects.forEach((p, idx) => {
    const disposeFns = new Set();
    const sess = {
      project: p,
      disposed: false,
      onDispose(fn) { disposeFns.add(fn); },
      dispose() {
        this.disposed = true;
        sessions.delete(p);
        for (const fn of [...disposeFns]) fn();
      }
    };
    if (sessionIds && sessionIds[idx]) sess.id = sessionIds[idx];
    sessions.set(p, sess);
  });
  const host = {
    project: () => activeProject,
    doc: () => ({id: (activeProject.id || activeProject.name || "doc") + "-doc", kind: "pcb"}),
    currentId: () => (activeProject.id || activeProject.name || "doc") + "-doc",
    defs: () => new Map(),
    sessions: () => [...sessions.values()],
    session: p => sessions.get(p) || null,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    onEdit(f, o) { return this.on("change", f, o); }
  };
  const emit = (event, detail) => {
    for (const fn of listeners.get(event) || []) fn(detail);
  };
  Palette.attach(host);
  Palette.startIndex();
  const initialIx = new Map();
  initialIx.set(activeProject, Palette.index());
  return {
    host,
    sessions,
    initialIx,
    switchTo(proj) {
      tick(200);
      activeProject = proj;
      emit("replace", {switched: true});
      const restored = Palette.index();
      const hit = restored !== null && restored === initialIx.get(proj);
      if (!restored) {
        Palette.startIndex();
        initialIx.set(proj, Palette.index());
      }
      assert.ok(Palette.warmIndexCount() <= 3, "palette warm index cap <= 3");
      return {hit, ix: Palette.index()};
    }
  };
}

function makeProjects() {
  return ["ProjA", "ProjB", "ProjC", "ProjD", "ProjE"].map(name => ({id: name.toLowerCase(), name}));
}

// 1A. Adaptive ON: frequent ProjA <-> ProjB survive one-offs ProjC, ProjD, ProjE
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  try {
    const [A, B, C, D, E] = makeProjects();
    const H = createPaletteHarness([A, B, C, D, E]);

    // Bounce frequently between ProjA and ProjB
    H.switchTo(B);
    assert.equal(H.switchTo(A).hit, true, "ProjA restored from warm cache");
    assert.equal(H.switchTo(B).hit, true, "ProjB restored from warm cache");
    assert.equal(H.switchTo(A).hit, true, "ProjA restored again");
    assert.equal(H.switchTo(B).hit, true, "ProjB restored again");

    // Briefly visit one-offs C, D, E (cap is 3, so eviction triggers when E activates and D is stashed)
    H.switchTo(C);
    H.switchTo(D);
    H.switchTo(E);
    assert.equal(Palette.warmIndexCount(), 3, "warm cache capped at 3");

    // ProjA and ProjB MUST still be warm (plain LRU would have evicted ProjA!)
    assert.equal(H.switchTo(A).hit, true, "frequent ProjA stays warm past one-offs");
    assert.equal(H.switchTo(B).hit, true, "frequent ProjB stays warm past one-offs");
    // ProjC (lowest frecency, oldest one-off) MUST have been evicted
    assert.equal(H.switchTo(C).hit, false, "one-off ProjC was evicted first");

    // Verify onDispose evicts immediately and forgets the project key
    const warmBeforeDispose = Palette.warmIndexCount();
    assert.ok(warmBeforeDispose >= 1);
    const forgetBefore = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === A.id).length;
    H.sessions.get(A).dispose();
    assert.equal(Palette.warmIndexCount(), warmBeforeDispose - 1, "onDispose evicts ProjA immediately");
    const forgetAfter = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === A.id).length;
    assert.ok(forgetAfter > forgetBefore, "onDispose calls ranker.forget(projectKey)");
  } finally {
    spy.restore();
  }
}

// 1A-2. Two "Untitled" projects without .id but with distinct session IDs must NOT collide on forget()
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  try {
    const U1 = {name: "Untitled"};
    const U2 = {name: "Untitled"};
    const B = {id: "proj-b", name: "BoardB"};
    const C = {id: "proj-c", name: "BoardC"};
    const D = {id: "proj-d", name: "BoardD"};
    const E = {id: "proj-e", name: "BoardE"};
    const H = createPaletteHarness(
      [U1, U2, B, C, D, E],
      ["sess-u1", "sess-u2", "sess-b", "sess-c", "sess-d", "sess-e"]
    );

    // Bounce frequently between U2 and B; U1 only visited once
    H.switchTo(U2);
    H.switchTo(B);
    assert.equal(H.switchTo(U2).hit, true, "U2 warm");
    assert.equal(H.switchTo(B).hit, true, "B warm");
    assert.equal(H.switchTo(U2).hit, true, "U2 warm again");
    assert.equal(H.switchTo(B).hit, true, "B warm again");

    // Close U1 while U2 is parked in warmIndexes
    H.sessions.get(U1).dispose();
    const u1Forgets = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === "sess-u1");
    const u2Forgets = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === "sess-u2");
    const nameForgets = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === "Untitled");
    assert.ok(u1Forgets.length >= 1, "closing U1 forgets sess-u1");
    assert.equal(u2Forgets.length, 0, "closing U1 must NOT forget sess-u2");
    assert.equal(nameForgets.length, 0, "closing U1 must NOT fall back to colliding 'Untitled' key");

    // Visit one-offs C, D, E -> U2 MUST still retain its high frecency and survive!
    H.switchTo(C);
    H.switchTo(D);
    H.switchTo(E);
    assert.equal(H.switchTo(U2).hit, true, "U2 survives one-offs after sibling Untitled U1 was closed");
    assert.equal(H.switchTo(B).hit, true, "B survives one-offs");
    assert.equal(H.switchTo(C).hit, false, "one-off C was evicted instead of U2");

    // Verify pruneWarm() reads stored entry.key without needing a projectKeys WeakMap
    H.switchTo(U2);
    H.switchTo(B); // park U2 with entry.key = "sess-u2"
    H.sessions.delete(U2); // remove from open sessions without invoking onDispose
    const warmBeforePrune = Palette.warmIndexCount();
    assert.ok(warmBeforePrune <= 2, "pruneWarm evicts closed U2");
    const u2PruneForgets = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === "sess-u2");
    const u2NameForgets = spy.events.filter(e => e.scope === "palette-warm-index" && e.op === "forget" && e.id === "Untitled");
    assert.equal(u2PruneForgets.length, 1, "pruneWarm forgets stored entry.key 'sess-u2'");
    assert.equal(u2NameForgets.length, 0, "pruneWarm must NOT fall back to colliding 'Untitled' key");
  } finally {
    spy.restore();
  }
}

// 1B. Palette disabled (adaptive.prewarm = false) -> falls back identically to plain LRU
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", false);
  Adaptive.setTestEnabled(true);
  const [A, B, C, D, E] = makeProjects();
  const H = createPaletteHarness([A, B, C, D, E]);

  H.switchTo(B);
  H.switchTo(A);
  H.switchTo(B);
  H.switchTo(A);
  H.switchTo(B);
  // Stash order before E: [A, B, C]. Switching to E stashes D -> LRU evicts A!
  H.switchTo(C);
  H.switchTo(D);
  H.switchTo(E);
  assert.equal(Palette.warmIndexCount(), 3, "LRU mode cap <= 3");
  assert.equal(H.switchTo(A).hit, false, "plain LRU evicts oldest ProjA when adaptive.prewarm=false");
  prefValues.set("adaptive.prewarm", true);
}

// 1C. Palette disabled via setTestEnabled(false) AND absent WaffleAdaptive -> plain LRU
for (const mode of ["disabled", "absent"]) {
  const savedAdaptive = globalThis.WaffleAdaptive;
  if (mode === "disabled") {
    Adaptive.clear("all");
    Adaptive.setTestEnabled(false);
  } else {
    globalThis.WaffleAdaptive = undefined;
  }
  try {
    const [A, B, C, D, E] = makeProjects();
    const H = createPaletteHarness([A, B, C, D, E]);
    H.switchTo(B);
    H.switchTo(A);
    H.switchTo(B);
    H.switchTo(C);
    H.switchTo(D);
    H.switchTo(E);
    assert.equal(Palette.warmIndexCount(), 3, `palette cap <= 3 when ${mode}`);
    assert.equal(H.switchTo(A).hit, false, `plain LRU evicts oldest ProjA when ${mode}`);
  } finally {
    globalThis.WaffleAdaptive = savedAdaptive;
    Adaptive.setTestEnabled(true);
  }
}

// ==============================================================================
// 2. GPU parked scenes (app/shell/canvas-host/canvas-gpu.js, cap = 2)
// ==============================================================================
require("../../app/kernel/model/model.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/kernel/geometry/resolved-geometry-curves.js");
const gpuCode = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8");

function createGpuSandbox(adaptiveObj, panelObj = undefined) {
  const world = {
    Waffle: globalThis.Waffle,
    WaffleGeometryCurves: globalThis.WaffleGeometryCurves,
    WaffleLayers: globalThis.WaffleLayers,
    WafflePCBAppearance: globalThis.WafflePCBAppearance,
    WaffleAdaptive: adaptiveObj,
    WafflePanel: panelObj,
    WaffleCanvasGPUPref: {decision: () => ({use: true})},
    WafflePower: {visible: () => true, onChange: () => () => {}},
    WebGL2RenderingContext() {}
  };
  const sandbox = vm.createContext(world);
  const sceneExport = "{render, damage, stats,";
  assert.ok(gpuCode.includes(sceneExport));
  vm.runInContext(gpuCode.replace(sceneExport, "{render, damage, stats, views, update,"), sandbox);
  return {gpu: sandbox.WaffleCanvasGPU, sandbox};
}

function makeGpuCache(id) {
  const doc = {id, kind: "pcb", items: []};
  return {
    doc,
    items: doc.items,
    all: [],
    byId: new Map(),
    rev: 1,
    lib: 1,
    defs: new Map(),
    prints: new Map()
  };
}

function createGpuState(gpu) {
  let deletedBuffers = 0;
  let deletedVaos = 0;
  const gl = {
    deleteBuffer() { deletedBuffers++; },
    deleteVertexArray() { deletedVaos++; }
  };
  const I = {id: "view-1"};
  const st = {
    gl,
    scene: null,
    parked: new Map(),
    stats: {builds: 0, buildMs: 0},
    lean: false
  };
  gpu.views.set(I, st);
  return {I, st, freed: () => ({deletedBuffers, deletedVaos})};
}

// 2A. Adaptive ON: frequent DocA <-> DocB stay parked while one-offs DocC, DocD, DocE get evicted
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  try {
    const {gpu} = createGpuSandbox(globalThis.WaffleAdaptive);
    const {I, st} = createGpuState(gpu);
    const [cA, cB, cC, cD, cE] = ["doc-a", "doc-b", "doc-c", "doc-d", "doc-e"].map(makeGpuCache);

    // Frequent pair: DocA <-> DocB
    tick(100); gpu.update(st, cA, "Top");
    tick(100); gpu.update(st, cB, "Top");
    tick(100); gpu.update(st, cA, "Top");
    tick(100); gpu.update(st, cB, "Top");
    const buildsAfterPair = st.stats.builds;
    assert.equal(buildsAfterPair, 2, "switching between parked DocA/DocB does not rebuild");

    // Repeated same-doc frames on one-off DocC must NOT inflate DocC's frecency!
    tick(100); gpu.update(st, cC, "Top");
    for (let f = 0; f < 20; f++) { tick(16); gpu.update(st, cC, "Top"); }
    assert.equal(st.parked.size, 2, "parked has DocA and DocB");
    assert.ok(st.parked.has(cA) && st.parked.has(cB), "DocA and DocB both parked");

    // Visit one-off DocD -> DocC is parked -> size 3 > 2 -> DocC (score 1) evicted, DocA & DocB kept!
    tick(100); gpu.update(st, cD, "Top");
    assert.equal(st.parked.size, 2, "GPU parked cap strictly <= 2");
    assert.ok(st.parked.has(cA), "frequent DocA survives one-off DocD");
    assert.ok(st.parked.has(cB), "frequent DocB survives one-off DocD");
    assert.equal(st.parked.has(cC), false, "one-off DocC evicted despite 20 same-doc frames");

    // Visit one-off DocE -> DocD is parked -> DocD evicted, DocA & DocB STILL kept!
    tick(100); gpu.update(st, cE, "Top");
    assert.equal(st.parked.size, 2, "GPU parked cap strictly <= 2 after DocE");
    assert.ok(st.parked.has(cA) && st.parked.has(cB), "DocA & DocB both survive DocE");
    assert.equal(st.parked.has(cD), false, "one-off DocD evicted");

    // Switching back to DocA restores from parked without rebuilding
    const buildsBeforeRestore = st.stats.builds;
    tick(100); gpu.update(st, cA, "Top");
    assert.equal(st.stats.builds, buildsBeforeRestore, "restoring frequent DocA avoids GPU scene rebuild");

    // evictDocuments removes parked scene and calls ranker.forget(doc.id) once
    assert.ok(st.parked.has(cB), "DocB is parked before eviction");
    const forgetBefore = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "forget" && e.id === "doc-b").length;
    gpu.evictDocuments(I, [cB.doc]);
    assert.equal(st.parked.has(cB), false, "evictDocuments removes DocB from st.parked");
    const forgetAfter = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "forget" && e.id === "doc-b").length;
    assert.equal(forgetAfter - forgetBefore, 1, "evictDocuments calls ranker.forget(docKey) once without double forget");

    // Verify DocB's score was actually forgotten: re-visiting DocB once makes it lower than DocA
    // Active is DocA; switch to DocB (score 1), then DocC (score 1), then DocD -> parked has [DocA (high), DocB (1), DocC (1)]
    // DocB is older than DocC at tied score 1, so DocB gets evicted while DocA stays!
    tick(100); gpu.update(st, cB, "Top");
    tick(100); gpu.update(st, cC, "Top");
    tick(100); gpu.update(st, cD, "Top");
    assert.equal(st.parked.size, 2, "cap stays <= 2 after re-population");
    assert.ok(st.parked.has(cA), "un-evicted DocA kept its high score");
    assert.equal(st.parked.has(cB), false, "forgotten DocB lost prior frecency and was evicted on tie");
  } finally {
    spy.restore();
  }
}

// 2A-2. Projected panel doc on GPU: rebuilds do NOT inflate frecency, canonical key used, evictDocuments forgets root cleanly
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  try {
    const panelRoot = {id: "panel-1", kind: "panel", name: "Main Panel"};
    const projMap = new WeakMap();
    const fakePanel = {projectionOf: d => projMap.get(d) || null};
    const makePanelViewCache = () => {
      const c = makeGpuCache("panel-1:view");
      projMap.set(c.doc, {doc: c.doc, root: panelRoot});
      return c;
    };

    const {gpu} = createGpuSandbox(globalThis.WaffleAdaptive, fakePanel);
    const {I, st} = createGpuState(gpu);
    const [cA, cB, cD] = ["doc-a", "doc-b", "doc-d"].map(makeGpuCache);

    // Frequent pair: DocA <-> DocB
    tick(100); gpu.update(st, cA, "Top");
    tick(100); gpu.update(st, cB, "Top");
    tick(100); gpu.update(st, cA, "Top");
    tick(100); gpu.update(st, cB, "Top");

    // Switch once to panel-1, then rebuild its projected flat view 10 times (parameter edits)
    const pView0 = makePanelViewCache();
    tick(100); gpu.update(st, pView0, "Top");
    let lastPanelCache = pView0;
    for (let r = 0; r < 10; r++) {
      tick(50);
      lastPanelCache = makePanelViewCache();
      gpu.update(st, lastPanelCache, "Top");
    }

    const panelTouches = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "touch" && e.id === "panel-1");
    const rawViewTouches = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "touch" && e.id === "panel-1:view");
    assert.equal(panelTouches.length, 1, "rebuilding projected panel view must NOT re-touch panel-1");
    assert.equal(rawViewTouches.length, 0, "projected panel view must canonicalize to root ID, never panel-1:view");

    // Switching to DocD parks lastPanelCache -> parked size 3 > 2 -> panel-1 (score 1) evicted, frequent DocA & DocB kept!
    tick(100); gpu.update(st, cD, "Top");
    assert.equal(st.parked.size, 2, "GPU parked cap <= 2");
    assert.ok(st.parked.has(cA) && st.parked.has(cB), "frequent DocA & DocB survive panel-1 rebuilds");
    assert.equal(st.parked.has(lastPanelCache), false, "1-visit panel-1 evicted despite 10 parameter rebuilds");

    // Park panel-1 again, then evict via panelRoot -> removes parked projected scene & forgets canonical 'panel-1'
    const pViewFresh = makePanelViewCache();
    tick(100); gpu.update(st, pViewFresh, "Top");
    tick(100); gpu.update(st, cA, "Top");
    assert.ok(st.parked.has(pViewFresh), "projected panel view parked when switching back to DocA");
    gpu.evictDocuments(I, [panelRoot]);
    assert.equal(st.parked.has(pViewFresh), false, "evictDocuments([panelRoot]) removes projected panel view from GPU parked");
    const panelForgets = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "forget" && e.id === "panel-1");
    const rawViewForgets = spy.events.filter(e => e.scope === "canvas-gpu-parked" && e.op === "forget" && e.id === "panel-1:view");
    assert.equal(panelForgets.length, 1, "evictDocuments([panelRoot]) forgets canonical panel-1 key once");
    assert.equal(rawViewForgets.length, 0, "no orphaned panel-1:view key forgotten or tracked");
  } finally {
    spy.restore();
  }
}

// 2A-3. Regression: evictDocuments releases st.revealCopy even when st.scene displays a different doc (activeMatched === false)
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const panelRoot = {id: "panel-rev", kind: "panel", name: "Reveal Panel"};
  const projMap = new WeakMap();
  const fakePanel = {projectionOf: d => projMap.get(d) || null};
  const {gpu} = createGpuSandbox(Adaptive, fakePanel);
  const {I, st} = createGpuState(gpu);
  const cOpen = makeGpuCache("doc-open");
  const cClosed = makeGpuCache("doc-closed");
  const cPanel = makeGpuCache("panel-rev:view");
  projMap.set(cPanel.doc, {doc: cPanel.doc, root: panelRoot});

  // Active scene is cOpen (so activeMatched === false when evicting cClosed or panelRoot)
  tick(100); gpu.update(st, cOpen, "Top");
  assert.equal(st.scene.cache, cOpen, "active GPU scene is cOpen");

  // Case 1: st.revealCopy retains cClosed while active scene is cOpen -> must release & shrink backing canvas
  const revealCanvas1 = {width: 640, height: 480};
  st.revealCopy = {doc: cClosed.doc, wires: {}, at: "key-1", canvas: revealCanvas1};
  gpu.evictDocuments(I, [cClosed.doc]);
  assert.equal(st.revealCopy, null, "evictDocuments releases st.revealCopy when activeMatched === false");
  assert.equal(revealCanvas1.width, 1, "released revealCopy canvas width shrunk to 1");
  assert.equal(revealCanvas1.height, 1, "released revealCopy canvas height shrunk to 1");
  assert.equal(st.scene.cache, cOpen, "unrelated active scene cOpen remains intact");

  // Case 2: st.revealCopy retains projected panel view doc while active scene is cOpen -> evicting panelRoot releases it
  const revealCanvas2 = {width: 800, height: 600};
  st.revealCopy = {doc: cPanel.doc, wires: {}, at: "key-2", canvas: revealCanvas2};
  gpu.evictDocuments(I, [panelRoot]);
  assert.equal(st.revealCopy, null, "evictDocuments([panelRoot]) releases projected st.revealCopy when activeMatched === false");
  assert.equal(revealCanvas2.width, 1, "projected revealCopy canvas width shrunk to 1");
  assert.equal(revealCanvas2.height, 1, "projected revealCopy canvas height shrunk to 1");

  // Case 3: st.revealCopy belongs to cOpen (unrelated open doc) -> evicting cClosed must NOT touch it
  const revealCanvas3 = {width: 512, height: 512};
  st.revealCopy = {doc: cOpen.doc, wires: {}, at: "key-3", canvas: revealCanvas3};
  gpu.evictDocuments(I, [cClosed.doc]);
  assert.ok(st.revealCopy && st.revealCopy.doc === cOpen.doc, "unrelated open doc revealCopy preserved");
  assert.equal(revealCanvas3.width, 512, "unrelated open doc revealCopy canvas untouched");
}

// 2B. GPU disabled (adaptive.prewarm=false, setTestEnabled(false)) & absent -> plain LRU
for (const mode of ["prewarm-off", "disabled", "absent"]) {
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", mode !== "prewarm-off");
  Adaptive.setTestEnabled(mode !== "disabled");
  const {gpu} = createGpuSandbox(mode === "absent" ? undefined : Adaptive);
  const {st} = createGpuState(gpu);
  const [cA, cB, cC, cD] = ["doc-a", "doc-b", "doc-c", "doc-d"].map(makeGpuCache);

  tick(100); gpu.update(st, cA, "Top");
  tick(100); gpu.update(st, cB, "Top");
  tick(100); gpu.update(st, cA, "Top");
  tick(100); gpu.update(st, cB, "Top");
  // Now parked = [cA]; switch to cC -> parked = [cA, cB]; switch to cD -> parked adds cC -> plain LRU evicts oldest cA!
  tick(100); gpu.update(st, cC, "Top");
  tick(100); gpu.update(st, cD, "Top");
  assert.equal(st.parked.size, 2, `GPU cap <= 2 when ${mode}`);
  assert.equal(st.parked.has(cA), false, `GPU plain LRU evicts oldest DocA when ${mode}`);
  assert.ok(st.parked.has(cB) && st.parked.has(cC), `GPU plain LRU keeps newer DocB & DocC when ${mode}`);
}
prefValues.set("adaptive.prewarm", true);
Adaptive.setTestEnabled(true);

// ==============================================================================
// 3. CanvasFast parked caches (app/shell/canvas-host/canvas-fast.js, cap = 3)
// ==============================================================================
require("../../app/shell/canvas-host/canvas-fast.js");
const CanvasFast = globalThis.WaffleCanvasFast;

function createFastHarness(docs) {
  const caches = new Map();
  const conns = new Map();
  const pours = new Map();
  for (const d of docs) {
    caches.set(d, {doc: d, tag: "cache:" + d.id});
    conns.set(d, {doc: d, tag: "conn:" + d.id});
    pours.set(d, {doc: d, tag: "pour:" + d.id});
  }
  const I = {
    cache: caches.get(docs[0]),
    connectivity: conns.get(docs[0]),
    pourCache: pours.get(docs[0])
  };
  return {
    I,
    caches,
    conns,
    pours,
    switchTo(doc) {
      tick(200);
      const prevCache = I.cache;
      CanvasFast.park(I, doc);
      const restored = I.cache !== prevCache && I.cache === caches.get(doc);
      if (!restored) {
        // Cache miss -> simulate canvas.js rebuilding fresh cache objects for doc
        const fresh = {doc, tag: "rebuilt:" + doc.id + ":" + nowMs};
        caches.set(doc, fresh);
        I.cache = fresh;
        I.connectivity = conns.get(doc);
        I.pourCache = pours.get(doc);
      }
      return restored;
    }
  };
}

function makeDocs() {
  return ["sch-main", "pcb-main", "sch-aux1", "sch-aux2", "sch-aux3", "sch-aux4"].map(id => ({
    id,
    kind: id.startsWith("pcb") ? "pcb" : "schematic"
  }));
}

// 3A. Adaptive ON: frequent schematic <-> PCB pair stays parked past one-offs
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  try {
    const [A, B, C, D, E, F] = makeDocs();
    const H = createFastHarness([A, B, C, D, E, F]);

    // Bounce frequently between schematic A and PCB B
    H.switchTo(B);
    assert.equal(H.switchTo(A), true, "CanvasFast restores A from parked");
    assert.equal(H.switchTo(B), true, "CanvasFast restores B from parked");
    assert.equal(H.switchTo(A), true, "CanvasFast restores A again");
    assert.equal(H.switchTo(B), true, "CanvasFast restores B again");

    // Live-drag geometry invalidation on active PCB B must NOT wipe its frecency!
    CanvasFast.invalidate(H.I, B, true);

    // Visit one-offs C, D, E, F (cap is 3, so parking D and E forces evictions)
    H.switchTo(C); // parked: [A, B]
    H.switchTo(D); // parked: [A, B, C]
    H.switchTo(E); // parked adds D -> evicts C -> [A, B, D]
    H.switchTo(F); // parked adds E -> evicts D -> [A, B, E]

    // Frequent A & B MUST still be parked (plain LRU would have evicted both A and B!)
    const origA = H.caches.get(A);
    const origB = H.caches.get(B);
    assert.equal(H.switchTo(A), true, "frequent schematic A stays parked in CanvasFast");
    assert.equal(H.I.cache, origA, "exact cached object restored for A");
    assert.equal(H.I.connectivity, H.conns.get(A), "connectivity restored for A");
    assert.equal(H.switchTo(B), true, "frequent PCB B stays parked (even after live-drag invalidate)");
    assert.equal(H.I.cache, origB, "exact cached object restored for B");
    assert.equal(H.I.pourCache, H.pours.get(B), "pourCache restored for B");

    // One-off C MUST have been evicted (cap <= 3)
    assert.equal(H.switchTo(C), false, "low-frecency one-off C was evicted");

    // Normal edit invalidate(I, doc, false) drops parked cache but PRESERVES frecency!
    const forgetBeforeInv = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === A.id).length;
    CanvasFast.invalidate(H.I, A, false);
    const forgetAfterInv = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === A.id).length;
    assert.equal(forgetAfterInv, forgetBeforeInv, "normal edit invalidate(I, A, false) must NOT call ranker.forget(A)");
    assert.equal(H.switchTo(A), false, "invalidated A was dropped from parked cache and rebuilt");
    // Re-park A and visit one-offs D, E, F -> A STILL retains its high frecency and survives!
    H.switchTo(B);
    H.switchTo(D);
    H.switchTo(E);
    H.switchTo(F);
    assert.equal(H.switchTo(A), true, "A preserved its frecency across invalidate(I, A, false) and survived one-offs");

    // Project close evictDocuments(I, [A]) drops parked cache AND forgets A.id once!
    H.switchTo(B); // park A again
    const forgetBeforeEvict = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === A.id).length;
    CanvasFast.evictDocuments(H.I, [A]);
    const forgetAfterEvict = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === A.id).length;
    assert.equal(forgetAfterEvict - forgetBeforeEvict, 1, "evictDocuments(I, [A]) calls ranker.forget(A.id) once without double forget");
    assert.equal(H.switchTo(A), false, "evicted A is no longer in parked cache");
    // Verify A's score was actually forgotten: after visiting A once, C, D, E, F -> A is now a low-score victim!
    H.switchTo(B); // parks A (score 1)
    H.switchTo(D); // parks B (high)
    H.switchTo(E); // parks D (high/recent) -> evicts lowest/oldest tied A or C
    H.switchTo(F); // parks E -> A with fresh score 1 loses to B, D, E (or oldest tie)
    // Re-check explicitly on a clean harness with evictDocuments clearing high-score doc:
    const [P, Q, R, S, T] = ["ev-p", "ev-q", "ev-r", "ev-s", "ev-t"].map(id => ({id, kind: "pcb"}));
    const Hev = createFastHarness([P, Q, R, S, T]);
    Hev.switchTo(Q); Hev.switchTo(P); Hev.switchTo(Q); Hev.switchTo(P); Hev.switchTo(Q);
    // P is parked with high frecency; evictDocuments([P]) wipes P from parked & ranker
    CanvasFast.evictDocuments(Hev.I, [P]);
    assert.equal(Hev.switchTo(P), false, "Hev: evicted P dropped from parked");
    // Now P has fresh score 1; visit R, S, T -> parked becomes [Q(high), P(1), R(1), S(1)] -> oldest score-1 P is evicted!
    Hev.switchTo(R);
    Hev.switchTo(S);
    Hev.switchTo(T);
    assert.equal(Hev.switchTo(Q), true, "Hev: un-evicted Q kept its high frecency");
    assert.equal(Hev.switchTo(P), false, "Hev: forgotten P lost prior frecency and was evicted on tie");

    // Verify strict cap <= 3: after visiting 5 distinct docs, at most 3 remain parked
    const extra = ["x1", "x2", "x3", "x4", "x5"].map(id => ({id, kind: "schematic"}));
    const H2 = createFastHarness(extra);
    for (let i = 1; i < extra.length; i++) H2.switchTo(extra[i]);
    // Active is x5; parked holds 3 of {x1,x2,x3,x4}; x1 (oldest tie) must be evicted
    assert.equal(H2.switchTo(extra[0]), false, "oldest of 4 parked docs evicted to keep cap <= 3");
  } finally {
    spy.restore();
  }
}

// 3A-2. Projected panel doc on CanvasFast: canonical key, no rebuild inflation, evictDocuments forgets root cleanly
{
  Adaptive.clear("all");
  prefValues.set("adaptive.prewarm", true);
  Adaptive.setTestEnabled(true);
  const spy = installKeyAuditSpy();
  const savedPanel = globalThis.WafflePanel;
  try {
    const panelRoot = {id: "panel-1", kind: "panel", name: "Main Panel"};
    const projMap = new WeakMap();
    globalThis.WafflePanel = {projectionOf: d => projMap.get(d) || null};
    const makePanelViewDoc = () => {
      const d = {id: "panel-1:view", kind: "pcb", panelView: "panel-1"};
      projMap.set(d, {doc: d, root: panelRoot});
      return d;
    };

    const docA = {id: "fast-a", kind: "pcb"};
    const pView1 = makePanelViewDoc();
    const pView2 = makePanelViewDoc();
    const docB = {id: "fast-b", kind: "pcb"};
    const H = createFastHarness([docA, pView1, pView2, docB]);

    // Switch to projected panel view -> canonical key 'panel-1' touched, never 'panel-1:view'
    H.switchTo(pView1);
    // Rebuilding projected panel view (pView1 -> pView2) must NOT re-touch 'panel-1'
    H.switchTo(pView2);
    const panelTouches = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "touch" && e.id === "panel-1");
    const rawViewTouches = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "touch" && e.id === "panel-1:view");
    assert.equal(panelTouches.length, 1, "CanvasFast: panel-1 touched once even after projected view rebuild");
    assert.equal(rawViewTouches.length, 0, "CanvasFast: never touches raw panel-1:view key");

    // Switch away to docB (parks pView2), then evictDocuments([panelRoot]) drops parked projected views & forgets 'panel-1'
    H.switchTo(docB);
    CanvasFast.evictDocuments(H.I, [panelRoot]);
    const panelForgets = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === "panel-1");
    const rawViewForgets = spy.events.filter(e => e.scope === "canvas-fast-parked" && e.op === "forget" && e.id === "panel-1:view");
    assert.equal(panelForgets.length, 1, "CanvasFast: evictDocuments([panelRoot]) forgets canonical panel-1 key once");
    assert.equal(rawViewForgets.length, 0, "CanvasFast: no orphaned panel-1:view key forgotten");
    assert.equal(H.switchTo(pView2), false, "CanvasFast: projected panel view removed from parked cache on evictDocuments");
  } finally {
    globalThis.WafflePanel = savedPanel;
    spy.restore();
  }
}

// 3B. CanvasFast disabled (adaptive.prewarm=false, setTestEnabled(false)) & absent -> plain LRU
for (const mode of ["prewarm-off", "disabled", "absent"]) {
  const savedAdaptive = globalThis.WaffleAdaptive;
  if (mode === "absent") {
    globalThis.WaffleAdaptive = undefined;
  } else {
    Adaptive.clear("all");
    prefValues.set("adaptive.prewarm", mode !== "prewarm-off");
    Adaptive.setTestEnabled(mode !== "disabled");
  }
  try {
    const [A, B, C, D, E] = makeDocs();
    const H = createFastHarness([A, B, C, D, E]);
    H.switchTo(B);
    H.switchTo(A);
    H.switchTo(B);
    H.switchTo(A);
    H.switchTo(B);
    // Parked after C: [A, B]; after D: [A, B, C]; after E: parks D -> plain LRU evicts oldest A!
    H.switchTo(C);
    H.switchTo(D);
    H.switchTo(E);
    assert.equal(H.switchTo(A), false, `CanvasFast plain LRU evicts oldest A when ${mode}`);
  } finally {
    globalThis.WaffleAdaptive = savedAdaptive;
    prefValues.set("adaptive.prewarm", true);
    Adaptive.setTestEnabled(true);
  }
}

// ==============================================================================
// 4. Zero timers & zero localStorage writes invariants
// ==============================================================================
assert.equal(Adaptive.activeTimerCount(), 0, "Zero active timers after all warm-cache ranker operations");
assert.equal(storageWrites, 0, "Cache rankers must NEVER write to localStorage");
assert.equal(store.size, 0, "localStorage must remain completely empty");

// Cleanly restore Adaptive test state
Adaptive.clear("all");
Adaptive.setTestEnabled(null);
Adaptive.setClock(null);

console.log("PASS adaptive warm-cache retention weights (palette, canvas-gpu, canvas-fast, LRU fallback, zero timers/storage)");
