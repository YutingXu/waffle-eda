"use strict";
// Tests for WaffleAdaptive consumers:
//   1. app/packages/pcb-routing/route-habits.js
//   2. app/packages/pcb-routing/route-suggest.js
//   3. app/packages/insights/net-intent-index.js
//   4. app/shell/palette-search/palette.js
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of [
  "model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "viastack",
  "pcb-pours", "import-link", "connectivity", "net-ties", "net-intent", "altium-rules",
  "query", "signals", "rules", "router", "keymap", "nav-common", "palette-words",
  "palette", "search-data", "search-index", "net-intent-index"
]) {
  require(appFile(f + ".js"));
}
require("../../app/packages/pcb-routing/route-suggest-engine.js");
require("../../app/packages/pcb-routing/route-habits.js");
require("../../app/packages/pcb-routing/route-suggest.js");

const A = globalThis.Waffle;
const HB = globalThis.WaffleRouteHabits;
const RS = globalThis.WaffleRouteSuggest;
const X = globalThis.WaffleNetIntentIndex;
const P = globalThis.WafflePalette;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
function withFakeTimers() {
  const origSet = globalThis.setTimeout, origClear = globalThis.clearTimeout;
  let nowMs = 1000, seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++seq;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, {fn: () => fn(...args), at: nowMs + delay, delay, id});
    return id;
  };
  globalThis.clearTimeout = id => { timers.delete(id); };
  const advance = dt => {
    const target = nowMs + dt;
    while (true) {
      let next = null;
      for (const rec of timers.values()) {
        if (rec.at <= target && (!next || rec.at < next.at || (rec.at === next.at && rec.id < next.id))) {
          next = rec;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      nowMs = next.at;
      next.fn();
    }
    nowMs = target;
  };
  const pending = () => [...timers.values()].sort((a, b) => a.at - b.at || a.id - b.id);
  const restore = () => { globalThis.setTimeout = origSet; globalThis.clearTimeout = origClear; };
  return {advance, pending, restore, now: () => nowMs};
}

function makeMockAdaptive(opts = {}) {
  const enabledDomains = new Set(opts.domains || ["timing", "prewarm", "suppression", "namingPrior", "contextualSearch"]);
  let master = opts.enabled !== false;
  const registered = new Map();
  const suppressionLog = [];
  const evalLog = [];
  const namingObserved = [];
  const frecencyStore = new Map(); // ctx -> Map(key -> {count, at})
  let currentPrior = opts.prior ? {...opts.prior} : {};
  let evalFn = opts.evaluate || (() => ({show: true, dwellMs: 12, suppressed: false, reason: "ok"}));

  const api = {
    enabled(domain) {
      if (!master) return false;
      return domain ? enabledDomains.has(domain) : true;
    },
    setEnabled(v) { master = !!v; },
    setDomain(domain, v) { if (v) enabledDomains.add(domain); else enabledDomains.delete(domain); },
    registerDomain(id, spec) { registered.set(id, spec); return () => registered.delete(id); },
    suppression: {
      evaluate(channel, ctxKey, info) {
        evalLog.push({channel, ctxKey, info});
        return evalFn(channel, ctxKey, info);
      },
      record(channel, ctxKey, outcome) {
        suppressionLog.push({channel, ctxKey, outcome});
      }
    },
    naming: {
      observe(tokens) {
        namingObserved.push(JSON.parse(JSON.stringify(tokens)));
      },
      prior() {
        return {...currentPrior};
      }
    },
    frecency: {
      record(ctxKey, key, nowMs = Date.now()) {
        let m = frecencyStore.get(ctxKey);
        if (!m) frecencyStore.set(ctxKey, m = new Map());
        const prev = m.get(key) || {count: 0, at: 0};
        m.set(key, {count: prev.count + 1, at: nowMs});
      },
      bonus(ctxKey, key, nowMs = Date.now()) {
        const m = frecencyStore.get(ctxKey);
        const rec = m?.get(key);
        if (!rec) return 0;
        const ageDays = Math.max(0, (nowMs - rec.at) / 864e5);
        return Math.min(40, 14 * Math.log2(1 + rec.count) * Math.pow(0.5, ageDays / 7));
      }
    },
    _registered: registered,
    _suppressionLog: suppressionLog,
    _evalLog: evalLog,
    _namingObserved: namingObserved,
    _frecencyStore: frecencyStore,
    _setPrior(p) { currentPrior = p ? {...p} : {}; },
    _setEvaluate(fn) { evalFn = fn; }
  };
  return api;
}

function makeBoard(o = {}) {
  const d = A.sheet("pcb", "Adaptive test");
  d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const pad = (id, x, y, net) => ({id, kind: "pad", x, y, w: 1.4, h: 1.4, shape: "round", drill: 0.7, layer: "Multi", net});
  d.items.push(pad("pa", 5, 15, "SIG"), pad("pb", 35, 15, "SIG"));
  if (o.wall) d.items.push({id: "wall", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[20, 3], [20, 27]]});
  return {d, defs: new Map()};
}

function makeRouteHost(d, defs) {
  const history = [], infos = [];
  const wires = () => {
    const pads = d.items.filter(i => i.kind === "pad" && i.net === "SIG");
    const routed = d.items.some(i => i.kind === "track" && i.net === "SIG" && i.points.some(p => Math.hypot(p[0] - 35, p[1] - 15) < 1e-6));
    return routed ? [] : [{net: "SIG", from: [pads[0].x, pads[0].y], to: [pads[1].x, pads[1].y], fromLabel: "pa", toLabel: "pb"}];
  };
  return {
    doc: () => d, defs: () => defs, project: () => ({name: "AdaptivePRJ", documents: [d], library: []}),
    tool: () => "route", revision: () => history.length,
    view: () => ({scale: () => 20}), connections: () => ({airwires: wires()}),
    activeLayer: () => "Top", len: mm => mm.toFixed(2) + " mm",
    edit(fn) { history.push(JSON.stringify(d.items)); fn(); },
    info: m => infos.push(m), redrawOverlay() {}, history, infos
  };
}

let uid = 0;
function makeSchProject(labels = []) {
  const p = A.project("NamingTest", []);
  const sch = p.documents[0];
  labels.forEach((text, k) => {
    sch.items.push({id: "nl" + (++uid), kind: "netlabel", text, x: 100, y: k * 5});
  });
  return p;
}

// ------------------------------------------------------------------ 1. route-habits.js
test("route-habits: defaults ON when pref unset, respects explicit opt-out, registers adaptive domain", () => {
  const {d, defs} = makeBoard();
  const mock = makeMockAdaptive();
  const project = {name: "HabitsAdaptiveTest"};
  const prevPref = globalThis.WafflePref, prevPrefs = globalThis.WafflePrefs, prevHost = globalThis.WaffleNavHost, prevAdaptive = globalThis.WaffleAdaptive;
  delete globalThis.WafflePref;
  delete globalThis.WafflePrefs;
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);
  globalThis.WaffleNavHost = {project: () => project};
  try {
    // Default ON
    assert.equal(HB.PREF_DEFAULTS["routing.habits"], true);
    assert.equal(HB.enabled(), true, "routing.habits defaults ON when pref is unset");

    // Explicit opt-out
    globalThis.WafflePref = {get: k => k === "routing.habits" ? false : undefined};
    assert.equal(HB.enabled(), false, "routing.habits turns off when explicitly set to false");
    assert.equal(HB.observe({add: [{kind: "track", layer: "Bottom", width: 0.25, net: "N0", points: [[0, 0], [10, 0]]}]}, d, defs, {project}), false);

    // Back to default ON (unset)
    delete globalThis.WafflePref;
    assert.equal(HB.enabled(), true);
    HB.reset(project);
    assert.equal(HB.observe({add: [{kind: "track", layer: "Bottom", width: 0.25, net: "N1", points: [[0, 0], [10, 0]]}]}, d, defs, {project}), true);
    assert.equal(HB.load(project).routes, 1);

    // Adaptive domain registration
    assert.equal(HB.registerAdaptive(), true);
    const domain = mock._registered.get("routing-habits");
    assert.ok(domain, "registered routing-habits domain with WaffleAdaptive");
    assert.equal(domain.title, "Routing habits");
    assert.ok(domain.describe().join("\n").includes("Learned from 1 route"));
    domain.reset();
    assert.equal(HB.load(project).routes, 0);
    assert.deepEqual(domain.describe(), [], "empty routing-habits domain returns [] so Preferences > Adaptive stays clean");
    assert.ok(HB.describe(HB.empty()).join("\n").includes("Nothing learned yet"), "Route Suggestions page describe() keeps its empty-state prompt");
  } finally {
    HB.reset(project);
    if (prevPref !== undefined) globalThis.WafflePref = prevPref; else delete globalThis.WafflePref;
    if (prevPrefs !== undefined) globalThis.WafflePrefs = prevPrefs; else delete globalThis.WafflePrefs;
    if (prevHost !== undefined) globalThis.WaffleNavHost = prevHost; else delete globalThis.WaffleNavHost;
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
  }
});

test("route-habits: resetAll clears user + @project keys, clean() blocks prototype keys, renderProfile uses ownerDocument & pickFile array", async () => {
  const {d, defs} = makeBoard();
  const mock = makeMockAdaptive();
  const prevPref = globalThis.WafflePref, prevPrefs = globalThis.WafflePrefs, prevHost = globalThis.WaffleNavHost;
  const prevAdaptive = globalThis.WaffleAdaptive, prevLS = globalThis.localStorage, prevIO = globalThis.WaffleIO;
  const storeMap = new Map();
  const fakeLS = {
    get length() { return storeMap.size; },
    key: i => [...storeMap.keys()][i] ?? null,
    getItem: k => storeMap.has(k) ? storeMap.get(k) : null,
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: k => { storeMap.delete(k); }
  };
  let scopeVal = "user";
  globalThis.localStorage = fakeLS;
  globalThis.WafflePref = {get: k => k === "routing.habitsScope" ? scopeVal : undefined};
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);
  globalThis.WaffleNavHost = {project: () => ({name: "ProjA"})};
  try {
    fakeLS.setItem("unrelated.key", "keep-me");
    // Save under user scope
    scopeVal = "user";
    HB.observe({add: [{kind: "track", layer: "Top", width: 0.2, net: "N1", points: [[0, 0], [10, 0]]}]}, d, defs, {project: {name: "ProjA"}});
    assert.ok(storeMap.has("atrium.routing.habits"));

    // Save under two project scopes
    scopeVal = "project";
    HB.observe({add: [{kind: "track", layer: "Bottom", width: 0.25, net: "N2", points: [[0, 0], [10, 0]]}]}, d, defs, {project: {name: "ProjA"}});
    HB.observe({add: [{kind: "track", layer: "Bottom", width: 0.3, net: "N3", points: [[0, 0], [10, 0]]}]}, d, defs, {project: {name: "ProjB"}});
    assert.ok(storeMap.has("atrium.routing.habits@ProjA"));
    assert.ok(storeMap.has("atrium.routing.habits@ProjB"));

    // Domain reset invokes resetAll -> clears user + all @project keys, keeps unrelated keys
    HB.registerAdaptive();
    mock._registered.get("routing-habits").reset();
    assert.equal(storeMap.has("atrium.routing.habits"), false, "user habits key cleared");
    assert.equal(storeMap.has("atrium.routing.habits@ProjA"), false, "@ProjA key cleared");
    assert.equal(storeMap.has("atrium.routing.habits@ProjB"), false, "@ProjB key cleared");
    assert.equal(storeMap.get("unrelated.key"), "keep-me", "unrelated storage keys untouched");
    assert.equal(HB.load({name: "ProjA"}).routes, 0);
    assert.equal(HB.load({name: "ProjB"}).routes, 0);
    scopeVal = "user";
    assert.equal(HB.load({name: "ProjA"}).routes, 0);

    // clean() guards __proto__, constructor, prototype keys
    const evil = JSON.parse(
      '{"format":"atrium-routing-habits","version":1,"routes":5,' +
      '"classes":{"__proto__":{"routes":9},"constructor":{"routes":9},"prototype":{"routes":9},' +
      '"Default":{"routes":5,"vias":1,"layers":{"__proto__":9,"constructor":9,"Top":10},"widths":{"prototype":9,"0.2":10}}},' +
      '"dirs":{"__proto__":{"h":9},"constructor":{"h":9},"prototype":{"h":9},"Top":{"h":5,"v":1,"d":0}},' +
      '"corners":{"__proto__":9,"constructor":9,"prototype":9,"45":3}}'
    );
    const cleaned = HB.clean(evil);
    assert.equal(Object.hasOwn(cleaned.classes, "__proto__"), false);
    assert.equal(Object.hasOwn(cleaned.classes, "constructor"), false);
    assert.equal(Object.hasOwn(cleaned.classes, "prototype"), false);
    assert.equal(Object.hasOwn(cleaned.classes.Default.layers, "__proto__"), false);
    assert.equal(Object.hasOwn(cleaned.classes.Default.layers, "constructor"), false);
    assert.equal(Object.hasOwn(cleaned.classes.Default.widths, "prototype"), false);
    assert.equal(Object.hasOwn(cleaned.dirs, "__proto__"), false);
    assert.equal(Object.hasOwn(cleaned.dirs, "constructor"), false);
    assert.equal(Object.hasOwn(cleaned.dirs, "prototype"), false);
    assert.equal(Object.hasOwn(cleaned.corners, "__proto__"), false);
    assert.equal(Object.hasOwn(cleaned.corners, "constructor"), false);
    assert.equal(Object.hasOwn(cleaned.corners, "prototype"), false);
    assert.equal(cleaned.classes.Default.layers.Top, 10);
    assert.equal(cleaned.corners["45"], 3);

    // renderProfile uses container.ownerDocument, calls pickFile([".json"], {doc}), awaits exportFile cancel
    const makeEl = tag => ({
      tag, className: "", dataset: {}, children: [], textContent: "", isConnected: true,
      setAttribute() {}, append(...nodes) { this.children.push(...nodes); }
    });
    const fakeDoc = {createElement: makeEl};
    const container = {ownerDocument: fakeDoc, children: [], append(...n) { this.children.push(...n); }};
    const pickCalls = [], exportCalls = [], statuses = [];
    let exportReturn = false;
    globalThis.WaffleIO = {
      pickFile: async (exts, opts) => {
        pickCalls.push({exts, opts});
        return {text: async () => HB.exportText({...HB.empty(), routes: 2})};
      },
      exportFile: async (name, text) => { exportCalls.push({name, text}); return exportReturn; }
    };
    const stop = HB.renderProfile(container, {status: (m, bad) => statuses.push({m, bad})});
    const box = container.children[0];
    const bar = box.children[1];
    const exportBtn = bar.children.find(b => b.textContent === "Export…");
    const importBtn = bar.children.find(b => b.textContent === "Import…");
    assert.ok(exportBtn && importBtn);

    // Cancelled export (returns false) does not report exported
    await exportBtn.onclick();
    assert.equal(exportCalls.length, 1);
    assert.equal(statuses.length, 0, "cancelled export does not show exported status");

    // Successful export reports status
    exportReturn = true;
    await exportBtn.onclick();
    assert.equal(statuses.at(-1).m, "Routing habits exported.");

    // Import calls pickFile with array [".json"] and {doc: fakeDoc}
    await importBtn.onclick();
    assert.equal(pickCalls.length, 1);
    assert.deepEqual(pickCalls[0].exts, [".json"]);
    assert.strictEqual(pickCalls[0].opts.doc, fakeDoc);
    assert.equal(HB.load({name: "ProjA"}).routes, 2);
    stop?.();
  } finally {
    HB.resetAll();
    if (prevPref !== undefined) globalThis.WafflePref = prevPref; else delete globalThis.WafflePref;
    if (prevPrefs !== undefined) globalThis.WafflePrefs = prevPrefs; else delete globalThis.WafflePrefs;
    if (prevHost !== undefined) globalThis.WaffleNavHost = prevHost; else delete globalThis.WaffleNavHost;
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
    if (prevLS !== undefined) globalThis.localStorage = prevLS; else delete globalThis.localStorage;
    if (prevIO !== undefined) globalThis.WaffleIO = prevIO; else delete globalThis.WaffleIO;
  }
});

test("route-habits: renderProfile disposes detached search probes after microtask and lazily binds dialog close", async () => {
  const {d, defs} = makeBoard();
  const prevHost = globalThis.WaffleNavHost, prevPref = globalThis.WafflePref, prevPrefs = globalThis.WafflePrefs;
  const project = {name: "DetachedProbeTest"};
  delete globalThis.WafflePref;
  delete globalThis.WafflePrefs;
  globalThis.WaffleNavHost = {project: () => project};
  try {
    HB.resetAll();

    // Case A: detached search probe (isConnected remains false after renderProfile)
    let probeLiCreated = 0;
    const makeNode = (tag, opts = {}) => {
      const node = {
        tag, className: "", dataset: {}, children: [], textContent: "",
        isConnected: opts.connected ?? false,
        closest: opts.closest || (() => null),
        setAttribute() {},
        append(...items) { this.children.push(...items); }
      };
      return node;
    };
    const probeDoc = {
      createElement: tag => {
        if (tag === "li") probeLiCreated++;
        return makeNode(tag, {connected: false});
      }
    };
    const detachedContainer = {ownerDocument: probeDoc, children: [], closest: () => null, append(...n) { this.children.push(...n); }};
    HB.renderProfile(detachedContainer);
    const initialLi = probeLiCreated;
    assert.ok(initialLi >= 1, "initial render populates list");

    // Flush microtask -> detached search probe must dispose its listener immediately
    await Promise.resolve();
    HB.observe({add: [{kind: "track", layer: "Top", width: 0.2, net: "N1", points: [[0, 0], [10, 0]]}]}, d, defs, {project});
    assert.equal(probeLiCreated, initialLi, "detached search probe listener disposed after microtask; never updates detached DOM");

    // Case B: initially detached during renderProfile, then attached to an open <dialog> synchronously (as prefs.js does)
    let attachedLiCreated = 0;
    const closeListeners = [];
    const fakeDialog = {
      open: true,
      addEventListener(type, fn, opts) { if (type === "close") closeListeners.push({fn, opts}); },
      removeEventListener(type, fn) {
        if (type !== "close") return;
        const idx = closeListeners.findIndex(x => x.fn === fn);
        if (idx >= 0) closeListeners.splice(idx, 1);
      }
    };
    let isAttached = false;
    const liveDoc = {
      createElement: tag => {
        if (tag === "li") attachedLiCreated++;
        const node = makeNode(tag);
        Object.defineProperty(node, "isConnected", {get: () => isAttached});
        node.closest = sel => (isAttached && sel === "dialog") ? fakeDialog : null;
        return node;
      }
    };
    const liveContainer = {
      ownerDocument: liveDoc, children: [],
      closest: sel => (isAttached && sel === "dialog") ? fakeDialog : null,
      append(...n) { this.children.push(...n); }
    };
    HB.renderProfile(liveContainer);
    assert.equal(closeListeners.length, 0, "dialog not bound yet while detached");
    // Mount synchronously before microtask (mirrors prefs.js pageBody -> main.replaceChildren)
    isAttached = true;
    await Promise.resolve();
    assert.equal(closeListeners.length, 1, "microtask lazily binds dialog close listener once attached");
    assert.equal(closeListeners[0].opts?.once, true, "dialog close listener uses {once: true}");

    // While dialog is open, profile updates re-render the list
    const beforeSave = attachedLiCreated;
    HB.observe({add: [{kind: "track", layer: "Top", width: 0.2, net: "N2", points: [[0, 0], [10, 0]]}]}, d, defs, {project});
    assert.ok(attachedLiCreated > beforeSave, "attached profile updates while dialog is open");

    // Closing dialog disposes listener so subsequent updates stop touching it
    fakeDialog.open = false;
    const cb = closeListeners[0].fn;
    closeListeners.length = 0;
    cb();
    const afterClose = attachedLiCreated;
    HB.observe({add: [{kind: "track", layer: "Top", width: 0.2, net: "N3", points: [[0, 0], [10, 0]]}]}, d, defs, {project});
    assert.equal(attachedLiCreated, afterClose, "dialog close disposes onChange listener");
  } finally {
    HB.resetAll();
    if (prevHost !== undefined) globalThis.WaffleNavHost = prevHost; else delete globalThis.WaffleNavHost;
    if (prevPref !== undefined) globalThis.WafflePref = prevPref; else delete globalThis.WafflePref;
    if (prevPrefs !== undefined) globalThis.WafflePrefs = prevPrefs; else delete globalThis.WafflePrefs;
  }
});

// ------------------------------------------------------------------ 2. route-suggest.js
test("route-suggest: respects adaptive dwell, cancels cleanly without leaked timers, records shown/accept/dismiss", () => {
  const {d, defs} = makeBoard({wall: true});
  const host = makeRouteHost(d, defs);
  const mock = makeMockAdaptive();
  const acceptedNotes = [];
  let vel = 1.8, still = 10;
  const prevHost = globalThis.WaffleNavHost, prevAdaptive = globalThis.WaffleAdaptive;
  const prevSensors = globalThis.WaffleAdaptiveSensors, prevStats = globalThis.WaffleAdaptiveStats;
  const timers = withFakeTimers();
  globalThis.WaffleNavHost = host;
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);
  globalThis.WaffleAdaptiveSensors = {
    pointerVelocity: () => vel,
    stillMs: () => still,
    noteAccept: (ch, ctx) => acceptedNotes.push({ch, ctx})
  };
  try {
    // 2a. Moving suppression delays by bounded dwellMs (110ms) and forwards sensors
    mock._setEvaluate(() => ({show: false, dwellMs: 110, suppressed: true, reason: "moving"}));
    RS.probe([12, 15]);
    assert.equal(mock._evalLog.length, 1);
    assert.equal(mock._evalLog[0].channel, "route-suggest");
    assert.equal(mock._evalLog[0].ctxKey, "pcb:hover");
    assert.equal(mock._evalLog[0].info.velocityPxPerMs, 1.8);
    assert.equal(mock._evalLog[0].info.settledMs, 10);
    assert.equal(mock._evalLog[0].info.baseDwellMs, 12);
    assert.equal(timers.pending().length, 1, "one dwell timer armed");
    assert.equal(timers.pending()[0].delay, 110, "moving dwell scheduled for 110ms");

    // Should NOT be visible before 110ms elapses
    timers.advance(109);
    assert.equal(RS.visible(), false, "ghost waits during adaptive moving dwell");

    // Cancelling hover before dwell expires clears S.timer with zero leaked fire
    RS.probe(null);
    assert.equal(timers.pending().length, 0, "leaving airwire clears pending dwell timer");
    timers.advance(500);
    assert.equal(RS.visible(), false, "cancelled hover timer never fires after leaving airwire");
    assert.equal(mock._suppressionLog.length, 0, "no shown recorded when cancelled before fire");

    // 2b. Cooldown suppression skips scheduling entirely
    mock._setEvaluate(() => ({show: false, dwellMs: 360, suppressed: true, reason: "cooldown"}));
    RS.probe([12, 15]);
    assert.equal(timers.pending().length, 0, "cooldown does not arm any timer");
    timers.advance(500);
    assert.equal(RS.visible(), false, "cooldown suppresses unsolicited hover ghost");
    RS.probe(null);

    // 2c. Normal adaptive dwell shows ghost -> records "shown" once, then dismiss -> records "dismiss"
    vel = 0; still = 200;
    mock._setEvaluate(() => ({show: true, dwellMs: 25, suppressed: false, reason: "ok"}));
    RS.probe([12, 15]);
    assert.equal(timers.pending()[0].delay, 25);
    timers.advance(24);
    assert.equal(RS.visible(), false, "not visible before 25ms dwell");
    timers.advance(1);
    assert.equal(RS.visible(), true, "ghost visible once 25ms dwell + fallback completes");
    assert.deepEqual(mock._suppressionLog, [{channel: "route-suggest", ctxKey: "pcb:hover", outcome: "shown"}]);

    RS.dismiss();
    assert.equal(RS.visible(), false);
    assert.deepEqual(mock._suppressionLog, [
      {channel: "route-suggest", ctxKey: "pcb:hover", outcome: "shown"},
      {channel: "route-suggest", ctxKey: "pcb:hover", outcome: "dismiss"}
    ]);

    // 2d. Reset dismissed and accept -> records "shown", "accept", and calls sensors.noteAccept
    RS._state.dismissed = "";
    mock._suppressionLog.length = 0;
    RS.probe([12, 15]);
    timers.advance(25);
    assert.equal(RS.visible(), true);
    assert.equal(RS.accept("all"), true);
    assert.deepEqual(mock._suppressionLog, [
      {channel: "route-suggest", ctxKey: "pcb:hover", outcome: "shown"},
      {channel: "route-suggest", ctxKey: "pcb:hover", outcome: "accept"}
    ]);
    assert.deepEqual(acceptedNotes, [{ch: "route-suggest", ctx: "pcb:hover"}]);
    RS.probe(null);

    // 2e. Mid-live-route (sessionAnchor active) bypasses unsolicited-hover suppression AND does NOT record pcb:hover stats
    const d2 = makeBoard({wall: true}).d;
    const host2 = makeRouteHost(d2, defs);
    host2.routeSessionNow = () => ({anchor: () => ({point: [5, 15], layer: "Top", anchors: 0, width: 0.25}), state: {net: "SIG"}});
    globalThis.WaffleNavHost = host2;
    mock._evalLog.length = 0;
    mock._suppressionLog.length = 0;
    acceptedNotes.length = 0;
    mock._setEvaluate(() => ({show: false, dwellMs: 360, suppressed: true, reason: "cooldown"}));
    RS.probe(null);
    timers.advance(12);
    assert.equal(RS.visible(), true);
    assert.equal(mock._evalLog.length, 0, "live route session does not trigger unsolicited hover suppression");
    assert.equal(mock._suppressionLog.length, 0, "live route session does NOT record shown under pcb:hover");
    RS.dismiss();
    assert.equal(mock._suppressionLog.length, 0, "live route session dismiss does NOT record under pcb:hover");
    RS._state.dismissed = "";
    RS.probe(null);
    timers.advance(12);
    assert.equal(RS.visible(), true);
    assert.equal(RS.accept("all"), true);
    assert.equal(mock._suppressionLog.length, 0, "live route session accept does NOT record under pcb:hover");
    assert.equal(acceptedNotes.length, 0, "live route session accept does NOT call noteAccept(pcb:hover)");
    host2.routeSessionNow = null;
    RS.probe(null);

    // 2f. Quiet mode arms S.timer with dwell clamped cleanly to [80, MAX_DWELL_MS] (never deadlocks)
    const {d: d3, defs: defs3} = makeBoard({wall: true});
    const host3 = makeRouteHost(d3, defs3);
    globalThis.WaffleNavHost = host3;
    RS._state.dismissed = "";
    mock._suppressionLog.length = 0;
    vel = 0; still = 200;
    mock._setEvaluate(() => ({show: false, dwellMs: 0, suppressed: true, reason: "quiet"}));
    RS.probe([12, 15]);
    assert.ok(RS._state.timer, "quiet mode still arms S.timer instead of locking out airwire");
    assert.equal(timers.pending()[0].delay, 80, "quiet mode floors dwellMs at 80ms");
    timers.advance(79);
    assert.equal(RS.visible(), false, "quiet mode waits full 80ms dwell");
    timers.advance(1);
    assert.equal(RS.visible(), true, "quiet mode resolves cleanly at 80ms");
    assert.deepEqual(mock._suppressionLog, [{channel: "route-suggest", ctxKey: "pcb:hover", outcome: "shown"}]);

    // 2f-bis. Moving velocity deferral re-arms S.timer (capped at 2 deferrals) and reads SuppressionGate constants
    RS._state.dismissed = "";
    RS.probe(null);
    vel = 1.5; still = 0;
    mock._setEvaluate(() => ({show: false, dwellMs: 80, suppressed: true, reason: "moving"}));
    RS.probe([12, 15]);
    assert.equal(timers.pending()[0].delay, 80);
    timers.advance(80);
    assert.equal(RS.visible(), false, "high velocity defers #1 beyond initial 80ms dwell");
    assert.equal(timers.pending()[0].delay, 80);
    timers.advance(80);
    assert.equal(RS.visible(), false, "high velocity defers #2 beyond 160ms");
    assert.equal(timers.pending()[0].delay, 80);
    timers.advance(80);
    assert.equal(RS.visible(), true, "velocity deferral caps at 2 deferrals and resolves at 240ms");

    // Reads VELOCITY_THRESHOLD and MAX_DWELL_MS from WaffleAdaptiveStats.SuppressionGate
    RS._state.dismissed = "";
    RS.probe(null);
    globalThis.WaffleAdaptiveStats = {SuppressionGate: {VELOCITY_THRESHOLD: 2.0, MAX_DWELL_MS: 240}};
    vel = 1.5; still = 0;
    mock._setEvaluate(() => ({show: false, dwellMs: 500, suppressed: true, reason: "quiet"}));
    RS.probe([12, 15]);
    assert.equal(timers.pending()[0].delay, 240, "quiet dwell clamps to SuppressionGate.MAX_DWELL_MS (240ms)");
    timers.advance(240);
    assert.equal(RS.visible(), true, "velocity 1.5 <= SuppressionGate.VELOCITY_THRESHOLD (2.0) fires without deferral");
    if (prevStats !== undefined) globalThis.WaffleAdaptiveStats = prevStats; else delete globalThis.WaffleAdaptiveStats;
    vel = 0;
    RS.probe(null);

    // 2g. Pinned query does NOT record shown / dismiss / accept under pcb:hover
    mock._suppressionLog.length = 0;
    acceptedNotes.length = 0;
    RS._state.pinned = true;
    RS.dismiss();
    assert.equal(mock._suppressionLog.length, 0, "pinned dismiss does NOT record under pcb:hover");
    RS._state.dismissed = "";
    RS.probe(null);

    // 2h. Replace / document events clear GC retainers (S.aw, S.lastPointer, S.dismissed) and cap S.mainMs at 400
    const evListeners = {};
    const host4 = {
      ...makeRouteHost(d3, defs3),
      on(ev, fn) { (evListeners[ev] ||= []).push(fn); }
    };
    const prevInstalled = RS._state.installed;
    RS._state.installed = false;
    globalThis.WaffleNavHost = host4;
    RS.install();
    RS._state.mainMs.length = 0;
    for (let i = 0; i < 405; i++) RS._state.mainMs.push(["probe", 1]);
    mock._setEvaluate(() => ({show: true, dwellMs: 12, suppressed: false, reason: "ok"}));
    RS.probe([12, 15]);
    timers.advance(12);
    assert.equal(RS.visible(), true);
    assert.ok(RS._state.aw, "S.aw populated after probe");
    assert.ok(RS._state.mainMs.length <= 405, "S.mainMs bounded");
    RS._state.mainMs.length = 400;
    RS._state.dismissed = "SIG|x";
    RS.probe(null);
    RS._state.dismissed = "";
    RS.probe([12, 15]);
    timers.advance(12);
    assert.equal(RS.visible(), true);
    assert.equal(RS._state.mainMs.length, 400, "S.mainMs stays capped at 400 entries");
    for (const fn of evListeners.replace || []) fn();
    assert.equal(RS._state.aw, null, "replace clears S.aw");
    assert.equal(RS._state.lastPointer, null, "replace clears S.lastPointer");
    assert.equal(RS._state.dismissed, "", "replace clears S.dismissed");
    assert.equal(RS.visible(), false, "replace clears visible suggestion");
    RS._state.aw = {fake: true};
    for (const fn of evListeners.document || []) fn();
    assert.equal(RS._state.aw, null, "document event clears S.aw");
    RS._state.installed = prevInstalled;
  } finally {
    RS.probe(null);
    RS._state.dismissed = "";
    RS.stopWorker();
    timers.restore();
    if (prevHost !== undefined) globalThis.WaffleNavHost = prevHost; else delete globalThis.WaffleNavHost;
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
    if (prevSensors !== undefined) globalThis.WaffleAdaptiveSensors = prevSensors; else delete globalThis.WaffleAdaptiveSensors;
    if (prevStats !== undefined) globalThis.WaffleAdaptiveStats = prevStats; else delete globalThis.WaffleAdaptiveStats;
  }
});

// ------------------------------------------------------------------ 3. net-intent-index.js
test("net-intent-index: strict precedence (kept/forgotten > group > project-learned > user prior > default) and privacy-safe observe()", () => {
  const mock = makeMockAdaptive({
    prior: {
      rail: "3V3 · 5V0",
      activeLow: "n",
      pair: "DP/DM",
      bus: "_",
      case: "upper",
      loneN: "pair"
    }
  });
  const prevAdaptive = globalThis.WaffleAdaptive;
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);
  try {
    // 3a. Cold-start project gets User Naming Prior for every unset slot
    const cold = makeSchProject([]);
    const C0 = X.conventions(cold);
    assert.equal(X.renderRail(3.3, C0.effective.rail), "3V3");
    assert.equal(X.renderRail(5, C0.effective.rail), "5V0");
    assert.equal(C0.effective.activeLow, "n");
    assert.deepEqual(C0.effective.pairs, ["DP/DM"]);
    assert.equal(C0.effective.bus, "_");
    assert.equal(C0.effective.upper, true);
    assert.equal(C0.effective.loneN, "pair");
    // Completion on cold-start project uses user naming prior
    assert.equal(X.complete(cold, "3.3", {kind: "power"})[0].name, "3V3");
    assert.equal(X.complete(cold, "rst")[0].name, "nRST");
    assert.equal(X.complete(cold, "spi_clk")[0].name, "SPI_CLK");
    // Cold-start project must NOT echo the prior back into observe()
    assert.equal(mock._namingObserved.length, 0, "cold-start project does not echo prior into observe()");

    // 3b. Object-shaped prior.rail works for valid signs and rejects invalid sign ("-") or bad stems
    mock._setPrior({rail: {stem: "VCC_", sign: "", mark: "V", zero: false}});
    const Cobj = X.conventions(cold);
    assert.equal(X.renderRail(1.8, Cobj.effective.rail), "VCC_1V8");
    mock._setPrior({rail: {stem: "", sign: "-", mark: "V", zero: false}});
    assert.equal(X.conventions(cold).effective.rail, null, "parseRailPrior rejects sign '-'");
    mock._setPrior({rail: {stem: "", sign: "EVIL", mark: "V", zero: false}});
    assert.equal(X.conventions(cold).effective.rail, null, "parseRailPrior rejects arbitrary sign string");
    mock._setPrior({rail: {stem: "BAD STEM!", sign: "+", mark: "V", zero: false}});
    assert.equal(X.conventions(cold).effective.rail, null, "parseRailPrior rejects invalid stem");

    // 3c. Explicit project forget overrides prior (stays null/default, NOT filled by prior)
    mock._setPrior({rail: "3V3 · 5V0", activeLow: "n", pair: "DP/DM", bus: "_", case: "upper", loneN: "pair"});
    X.conventionEdits.forget(cold, "rail");
    X.conventionEdits.forget(cold, "activeLow");
    X.conventionEdits.forget(cold, "pair");
    X.conventionEdits.forget(cold, "bus");
    X.conventionEdits.forget(cold, "case");
    X.conventionEdits.forget(cold, "loneN");
    const Cforget = X.conventions(cold);
    assert.equal(Cforget.effective.rail, null, "forgotten rail is not filled by prior");
    assert.equal(Cforget.effective.activeLow, null, "forgotten activeLow is not filled by prior");
    assert.deepEqual(Cforget.effective.pairs, [], "forgotten pair is not filled by prior");
    assert.equal(Cforget.effective.bus, null, "forgotten bus is not filled by prior");
    assert.equal(Cforget.effective.upper, false, "forgotten case is not filled by prior");
    assert.equal(Cforget.effective.loneN, "activeLow", "forgotten loneN falls back to Waffle default, not prior");

    // 3d. Explicit project keep overrides prior AND feeds observe()
    const keptProj = makeSchProject([]);
    X.conventionEdits.keep(keptProj, "rail", X.railStyleOf("+3.3V"));
    X.conventionEdits.keep(keptProj, "activeLow", "_N");
    X.conventionEdits.set(keptProj, "loneN", "activeLow");
    const Ckept = X.conventions(keptProj);
    assert.equal(X.renderRail(3.3, Ckept.effective.rail), "+3.3V");
    assert.equal(Ckept.effective.activeLow, "_N");
    assert.equal(Ckept.effective.loneN, "activeLow");
    assert.equal(mock._namingObserved.length, 1);
    assert.equal(mock._namingObserved[0].rail, "+3.3V · +5V");
    assert.equal(mock._namingObserved[0].activeLow, "_N");
    assert.equal(mock._namingObserved[0].loneN, "activeLow");

    // 3e. Group library overrides user naming prior (and group-only rules do not pollute observe())
    mock._namingObserved.length = 0;
    const grpProj = makeSchProject([]);
    grpProj.signals = {
      conventions: {
        group: {
          id: "acme-hw",
          name: "ACME HW",
          key: "a".repeat(64),
          rev: 1,
          conventions: {keep: {activeLow: "#", bus: "[n]", case: "mixed"}, loneN: "activeLow"}
        }
      }
    };
    const Cgrp = X.conventions(grpProj);
    assert.equal(Cgrp.effective.activeLow, "#");
    assert.equal(Cgrp.effective.bus, "[n]");
    assert.equal(Cgrp.effective.upper, false);
    assert.equal(Cgrp.effective.loneN, "activeLow");
    // Unset slot in group (rail) still falls back to user prior
    assert.equal(X.renderRail(3.3, Cgrp.effective.rail), "3V3");
    assert.equal(mock._namingObserved.length, 0, "group-inherited conventions do not trigger observe()");

    // 3f. Project-learned (>= 5 agreeing names) overrides user prior & calls observe() WITHOUT leaking raw net names
    mock._namingObserved.length = 0;
    const learnedProj = makeSchProject([
      "+3.3V", "+5.0V", "+1.8V", "+2.5V", "+12.0V",
      "SECRET_RST_B", "SECRET_CS_B", "SECRET_OE_B", "SECRET_WE_B", "SECRET_IRQ_B"
    ]);
    const Clearned = X.conventions(learnedProj);
    assert.equal(X.renderRail(1.5, Clearned.effective.rail), "+1.5V", "project-learned rail overrides user prior");
    assert.equal(Clearned.effective.activeLow, "_B", "project-learned activeLow overrides user prior");
    assert.equal(mock._namingObserved.length, 1);
    const serialized = JSON.stringify(mock._namingObserved[0]);
    assert.equal(mock._namingObserved[0].activeLow, "_B");
    assert.equal(mock._namingObserved[0].rail, "+3.3V · +5V");
    assert.ok(!serialized.includes("SECRET_"), "observe() must NEVER leak raw net names: " + serialized);

    // 3g. Repeated reads do NOT spam observe() AND convMemo hits immediately even when observe() updates prior()
    X.conventions(learnedProj);
    X.conventions(learnedProj, X.facts(learnedProj));
    assert.equal(mock._namingObserved.length, 1, "observe() is guarded against repeat spam");

    const livePriorMock = makeMockAdaptive({prior: {}});
    const origObserve = livePriorMock.naming.observe;
    livePriorMock.naming.observe = tokens => {
      origObserve(tokens);
      livePriorMock._setPrior({...livePriorMock.naming.prior(), ...tokens});
    };
    globalThis.WaffleAdaptive = livePriorMock; globalThis.WaffleKernelHost?.provide?.("adaptive", livePriorMock);
    const memoProj = makeSchProject(["+3.3V", "+5.0V", "+1.8V", "+2.5V", "+12.0V"]);
    const Fmemo = X.facts(memoProj);
    const Cmemo1 = X.conventions(memoProj, Fmemo);
    const Cmemo2 = X.conventions(memoProj, Fmemo);
    assert.strictEqual(Cmemo2, Cmemo1, "convMemo hits immediately on the call after observe() updates prior()");
    globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);

    // 3h. Disabling namingPrior stops both prior() and observe()
    mock.setDomain("namingPrior", false);
    const coldDisabled = makeSchProject([]);
    assert.equal(X.conventions(coldDisabled).effective.rail, null);
    assert.equal(X.complete(coldDisabled, "3.3", {kind: "power"})[0].name, "+3V3");
  } finally {
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
  }
});

// ------------------------------------------------------------------ 4. palette.js
test("palette: contextualSearch records context frecency and boosts context-matched commands over other doc kinds", () => {
  const mock = makeMockAdaptive();
  const prevAdaptive = globalThis.WaffleAdaptive;
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);

  const project = globalThis.WaffleParts.example();
  const sch = project.documents.find(d => d.kind === "schematic");
  const pcb = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d]));
  let current = pcb.id;
  let selection = [];
  const listeners = {};
  const host = {
    project: () => project, defs: () => defs, currentId: () => current,
    doc: () => project.documents.find(d => d.id === current),
    selection: () => selection,
    units: () => "mm",
    registerAction() {}, on(t, f) {(listeners[t] ||= []).push(f);}, onEdit(f, o) { return this.on("change", f, o); },
    selectDocument(id) { current = id; }, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() {}
  };

  try {
    P.attach(host);
    P.startIndex();
    assert.ok(P.readyIndex());
    const IX = P.index();
    const cmdAlpha = {key: "cmd:adaptive-alpha", kind: "command", label: "Adaptive Probe Alpha", detail: "Tools › Adaptive Probe Alpha", alias: "adaptive-alpha", keywords: "probe", run() {}};
    const cmdBeta = {key: "cmd:adaptive-beta", kind: "command", label: "Adaptive Probe Beta", detail: "Tools › Adaptive Probe Beta", alias: "adaptive-beta", keywords: "probe", run() {}};
    IX.setGroup("adaptive-test-cmds", [cmdAlpha, cmdBeta]);

    // Remember cmdAlpha in PCB context (empty selection), cmdBeta in Schematic context (empty selection)
    current = pcb.id; selection = [];
    for (let i = 0; i < 3; i++) P.remember(cmdAlpha.key);
    assert.ok(mock._frecencyStore.get("pcb:empty")?.get(cmdAlpha.key)?.count === 3, "recorded under pcb:empty");

    current = sch.id; selection = [];
    for (let i = 0; i < 3; i++) P.remember(cmdBeta.key);
    assert.ok(mock._frecencyStore.get("schematic:empty")?.get(cmdBeta.key)?.count === 3, "recorded under schematic:empty");

    // Verify selection presence produces ":sel" context
    selection = ["item-1"];
    P.remember("cmd:adaptive-sel-only");
    assert.ok(mock._frecencyStore.get("schematic:sel")?.get("cmd:adaptive-sel-only")?.count === 1, "recorded under schematic:sel");
    selection = [];

    // In PCB context: cmdAlpha gets contextual boost over cmdBeta
    current = pcb.id;
    const nowMs = Date.now();
    const alphaPcb = P.usageBonus(cmdAlpha.key, nowMs);
    const betaPcb = P.usageBonus(cmdBeta.key, nowMs);
    assert.ok(alphaPcb > betaPcb, "pcb command gets higher bonus in pcb context (" + alphaPcb + " vs " + betaPcb + ")");
    assert.ok(alphaPcb <= 110, "usageBonus stays bounded (" + alphaPcb + ")");
    const pcbHits = P.searchAll("adaptive probe", ">");
    assert.equal(pcbHits[0].key, cmdAlpha.key, "pcb-used command ranks first in pcb context");

    // In Schematic context: cmdBeta outranks cmdAlpha
    current = sch.id;
    const alphaSch = P.usageBonus(cmdAlpha.key, nowMs);
    const betaSch = P.usageBonus(cmdBeta.key, nowMs);
    assert.ok(betaSch > alphaSch, "schematic command gets higher bonus in schematic context (" + betaSch + " vs " + alphaSch + ")");
    const schHits = P.searchAll("adaptive probe", ">");
    assert.equal(schHits[0].key, cmdBeta.key, "schematic-used command ranks first in schematic context");

    // Disabling contextualSearch removes contextual boost
    mock.setDomain("contextualSearch", false);
    const aOff = P.usageBonus(cmdAlpha.key, nowMs);
    const bOff = P.usageBonus(cmdBeta.key, nowMs);
    assert.ok(Math.abs(aOff - bOff) < 1, "disabled contextualSearch yields equal base bonuses (" + aOff + " vs " + bOff + ")");
  } finally {
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
  }
});

test("palette: privacy prefix allowlist, imported frecency on empty search.usage, and domain reset", () => {
  const mock = makeMockAdaptive();
  const prevAdaptive = globalThis.WaffleAdaptive, prevLS = globalThis.localStorage, prevPrefs = globalThis.WafflePrefs;
  const storeMap = new Map();
  const fakeLS = {
    getItem: k => storeMap.has(k) ? storeMap.get(k) : null,
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: k => { storeMap.delete(k); }
  };
  const prefsResetCalls = [];
  globalThis.localStorage = fakeLS;
  globalThis.WafflePrefs = {
    get: () => undefined,
    set: () => {},
    on: () => {},
    reset: keys => { prefsResetCalls.push(keys); }
  };
  globalThis.WaffleAdaptive = mock; globalThis.WaffleKernelHost?.provide?.("adaptive", mock);

  const project = globalThis.WaffleParts.example();
  const sch = project.documents.find(d => d.kind === "schematic");
  const pcb = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d]));
  let current = pcb.id;
  const host = {
    project: () => project, defs: () => defs, currentId: () => current,
    doc: () => project.documents.find(d => d.id === current),
    selection: () => [],
    units: () => "mm",
    registerAction() {}, on() {}, onEdit() {},
    selectDocument(id) { current = id; }, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() {}
  };

  try {
    P.attach(host);
    P.startIndex();
    assert.ok(P.readyIndex());
    assert.equal(P.registerAdaptive(), true);
    const domain = mock._registered.get("palette-search");
    assert.ok(domain, "registered palette-search domain");
    assert.equal(domain.title, "Quick Search ranking");

    // Start from clean palette state
    domain.reset();
    mock._frecencyStore.clear();

    // Privacy allowlist: design / file / project keys must NEVER be forwarded to WaffleAdaptive.frecency.record
    const forbidden = [
      "net:GND", "file:/Users/secret/project.wfl", "project:top-secret", "ncls:USB_DIFF",
      "obj:d1:u1", "pad:d1:u1:1", "pin:d1:u1:1", "doc:sheet1", "recent:slot0",
      "query:R1", "note:n1", "lbl:l1", "lib:part-123"
    ];
    for (const k of forbidden) P.remember(k);
    assert.equal(mock._frecencyStore.size, 0, "no non-portable keys recorded in WaffleAdaptive.frecency");

    // Portable keys ARE accepted
    const allowed = ["cmd:route", "menu:drc", "set:units-mm", "pref:routing.suggest", "help:guide#start", "insert:wire", "action:fit", "view:zoom", "tool:select", "panel:layers"];
    for (const k of allowed) P.remember(k);
    const pcbRecs = mock._frecencyStore.get("pcb:empty");
    assert.ok(pcbRecs, "pcb:empty recorded portable keys");
    for (const k of allowed) assert.equal(pcbRecs.get(k)?.count, 1, "portable key allowed: " + k);
    for (const k of forbidden) assert.equal(pcbRecs.has(k), false, "forbidden key rejected: " + k);

    // Domain reset clears recent, localStorage, and resets search.usage pref
    assert.ok(P.recent().length > 0);
    assert.ok(storeMap.has("atrium-palette-recent"));
    const populatedDesc = domain.describe();
    assert.equal(populatedDesc.length, 1);
    assert.ok(populatedDesc[0].endsWith("remembered locally."), "clean populated summary: " + populatedDesc[0]);
    assert.ok(!/quick search/i.test(populatedDesc[0]), "domain describe does not stutter Quick Search: " + populatedDesc[0]);

    // Delegation: WaffleAdaptive.frecency.isPortableKey takes precedence over fallback regex
    const checkedKeys = [];
    mock.frecency.isPortableKey = k => { checkedKeys.push(k); return k === "custom:allowed"; };
    P.remember("custom:allowed");
    P.remember("cmd:blocked-by-delegate");
    assert.ok(checkedKeys.includes("custom:allowed") && checkedKeys.includes("cmd:blocked-by-delegate"));
    assert.equal(mock._frecencyStore.get("pcb:empty")?.get("custom:allowed")?.count, 1, "delegated isPortableKey allowed custom key");
    assert.equal(mock._frecencyStore.get("pcb:empty")?.has("cmd:blocked-by-delegate"), false, "delegated isPortableKey blocked key");
    delete mock.frecency.isPortableKey;

    prefsResetCalls.length = 0;
    domain.reset();
    assert.deepEqual(P.recent(), [], "domain reset clears palette recents");
    assert.equal(storeMap.has("atrium-palette-recent"), false, "domain reset removes RECENT_KEY from localStorage");
    assert.deepEqual(prefsResetCalls, [["search.usage"]], "domain reset resets search.usage pref");
    assert.deepEqual(domain.describe(), [], "empty palette-search domain returns [] so Preferences > Adaptive stays clean");

    // Imported contextual frecency works even when search.usage is completely empty (both headless and active session)
    mock._frecencyStore.clear();
    const IX = P.index();
    const impA = {key: "cmd:imported-alpha", kind: "command", label: "Imported Probe Alpha", detail: "Tools › Imported Probe Alpha", alias: "imported-alpha", keywords: "imported", run() {}};
    const impB = {key: "cmd:imported-beta", kind: "command", label: "Imported Probe Beta", detail: "Tools › Imported Probe Beta", alias: "imported-beta", keywords: "imported", run() {}};
    IX.setGroup("imported-test-cmds", [impA, impB]);
    const nowMs = Date.now();
    mock.frecency.record("pcb:empty", impB.key, nowMs);
    mock.frecency.record("pcb:empty", impB.key, nowMs);
    mock.frecency.record("schematic:empty", impA.key, nowMs);
    mock.frecency.record("schematic:empty", impA.key, nowMs);

    // Headless searchAll with empty search.usage
    current = pcb.id;
    assert.equal(P.searchAll("imported probe", ">")[0].key, impB.key, "imported pcb frecency ranks first on empty search.usage");
    current = sch.id;
    assert.equal(P.searchAll("imported probe", ">")[0].key, impA.key, "imported schematic frecency ranks first on empty search.usage");

    // Active palette session (activate() with usage.size === 0) also ranks imported frecency!
    const prevView = globalThis.WafflePaletteView;
    const prevLazy = globalThis.WaffleLazy;
    let rendered = [];
    const fakeInput = {value: ">imported probe", addEventListener() {}, setSelectionRange() {}, focus() {}};
    const fakeDialog = {
      open: true, dataset: {mode: "command"}, paletteRequest: null,
      hasAttribute: a => a === "data-palette-commands",
      toggleAttribute() {}, removeAttribute() {},
      querySelector: s => s === "[role=combobox]" ? fakeInput : null,
      querySelectorAll: () => [],
      addEventListener() {}, close() { this.open = false; }
    };
    globalThis.WafflePaletteView = {
      create: () => ({open() {}, close() {}, results(list) { rendered = list.slice(); }, select() {}})
    };
    globalThis.WaffleLazy = {modules: () => [], need: async () => null};
    const prevActions = globalThis.WafflePaletteActions;
    const prevCat = globalThis.WaffleWidgetCatalogue;
    const prevCAF = globalThis.cancelAnimationFrame;
    const prevRAF = globalThis.requestAnimationFrame;
    globalThis.WafflePaletteActions = {};
    globalThis.WaffleWidgetCatalogue = {};
    globalThis.cancelAnimationFrame = () => {};
    globalThis.requestAnimationFrame = () => 0;
    try {
      current = pcb.id;
      const req1 = {docId: pcb.id, selection: [], source: "test"};
      fakeDialog.paletteRequest = req1;
      P.resume(fakeDialog, req1);
      assert.equal(rendered[0]?.key, impB.key, "open palette session uses imported pcb frecency when search.usage is empty");
      P.close(false);

      current = sch.id;
      fakeDialog.open = true;
      const req2 = {docId: sch.id, selection: [], source: "test"};
      fakeDialog.paletteRequest = req2;
      P.resume(fakeDialog, req2);
      assert.equal(rendered[0]?.key, impA.key, "open palette session uses imported schematic frecency when search.usage is empty");
      P.close(false);
    } finally {
      if (prevView !== undefined) globalThis.WafflePaletteView = prevView; else delete globalThis.WafflePaletteView;
      if (prevLazy !== undefined) globalThis.WaffleLazy = prevLazy; else delete globalThis.WaffleLazy;
      if (prevActions !== undefined) globalThis.WafflePaletteActions = prevActions; else delete globalThis.WafflePaletteActions;
      if (prevCat !== undefined) globalThis.WaffleWidgetCatalogue = prevCat; else delete globalThis.WaffleWidgetCatalogue;
      if (prevCAF !== undefined) globalThis.cancelAnimationFrame = prevCAF; else delete globalThis.cancelAnimationFrame;
      if (prevRAF !== undefined) globalThis.requestAnimationFrame = prevRAF; else delete globalThis.requestAnimationFrame;
    }
  } finally {
    if (prevAdaptive !== undefined) { globalThis.WaffleAdaptive = prevAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", prevAdaptive); } else { delete globalThis.WaffleAdaptive; globalThis.WaffleKernelHost?.provide?.("adaptive", null); }
    if (prevLS !== undefined) globalThis.localStorage = prevLS; else delete globalThis.localStorage;
    if (prevPrefs !== undefined) globalThis.WafflePrefs = prevPrefs; else delete globalThis.WafflePrefs;
  }
});

async function main() {
  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log("ok   " + name);
    } catch (e) {
      console.error("FAIL " + name);
      throw e;
    }
  }
  console.log("adaptive-consumers: " + passed + " tests passed");
}
require("../support/async-suite.cjs")(main);
