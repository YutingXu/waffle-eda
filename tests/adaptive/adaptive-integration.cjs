"use strict";
// Full-stack UNMOCKED integration test for the WaffleAdaptive ecosystem:
//   adaptive-stats.js + adaptive.js + adaptive-sensors.js + route-habits.js
//   + net-intent.js + net-intent-index.js + prefs.js + prefs-storage.js + adaptive-prefs.js
// Zero mocks of WaffleAdaptive; runs cleanly in both Node and JavaScriptCore (jsc).
const assert = require("node:assert/strict");

// ---- Minimal localStorage -----------------------------------------------------
const store = new Map();
const storage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  key: i => [...store.keys()][i] ?? null,
  get length() { return store.size; }
};
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

// ---- Minimal fake DOM + EventTarget -------------------------------------------
class FakeEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, opts) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add({fn, once: !!opts?.once});
  }
  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) if (entry.fn === fn) set.delete(entry);
  }
  dispatchEvent(type, ev = {}) {
    const set = this._listeners.get(type);
    if (!set) return;
    const event = {type, target: this, ...ev};
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn(event);
    }
  }
}

class FakeElement extends FakeEventTarget {
  constructor(tag, doc) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.dataset = {};
    this.className = "";
    this.id = "";
    this.type = "";
    this.title = "";
    this.htmlFor = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.onclick = null;
    this.onchange = null;
    this._text = "";
    this.classList = {
      add: (...cs) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cs) set.add(c);
        this.className = [...set].join(" ");
      },
      remove: (...cs) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cs) set.delete(c);
        this.className = [...set].join(" ");
      },
      contains: c => this.hasClass(c)
    };
  }
  get textContent() {
    if (this.children.length) return this.children.map(c => (typeof c === "string" ? c : c.textContent)).join("");
    return this._text;
  }
  set textContent(v) {
    for (const c of this.children) if (c && typeof c === "object") c.parentNode = null;
    this.children = [];
    this._text = String(v ?? "");
  }
  get isConnected() {
    let p = this;
    while (p.parentNode) p = p.parentNode;
    return p === this.ownerDocument.body || p === this.ownerDocument.root;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === "object") {
        n.parentNode = this;
        this.children.push(n);
      } else if (n != null) {
        this.children.push(String(n));
      }
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) if (c && typeof c === "object") c.parentNode = null;
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  toggleAttribute(k, force) {
    const on = force === undefined ? !this.attrs.has(k) : !!force;
    if (on) this.attrs.set(k, "");
    else this.attrs.delete(k);
    return on;
  }
  hasClass(cls) { return this.className.split(/\s+/).includes(cls); }
  matches(sel) {
    if (sel === "dialog") return this.tagName === "DIALOG";
    if (sel.startsWith(".")) return this.hasClass(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) {
    let p = this;
    while (p) {
      if (p.matches(sel)) return p;
      p = p.parentNode;
    }
    return null;
  }
  querySelector(sel) {
    if (sel.startsWith(":scope > ")) {
      const childSel = sel.slice(9).trim();
      return this.children.find(c => c && typeof c === "object" && c.matches(childSel)) || null;
    }
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const c of node.children) {
        if (!c || typeof c !== "object") continue;
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function makeFakeDoc() {
  const doc = new FakeEventTarget();
  doc.hidden = false;
  doc.visibilityState = "visible";
  doc.createElement = tag => new FakeElement(tag, doc);
  doc.root = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.root.append(doc.body);
  return doc;
}

// ---- Load REAL modules (ZERO mocks of WaffleAdaptive) -------------------------
require("../../app/kernel/model/model.js");
require("../../app/shared/adaptive/adaptive-stats.js");
require("../../app/shell/workbench/adaptive.js");
require("../../app/shell/workbench/adaptive-sensors.js");
require("../../app/packages/pcb-routing/route-habits.js");
require("../../app/packages/insights/net-intent.js");
require("../../app/packages/insights/net-intent-index.js");
require("../../app/shell/prefs-theme-i18n/prefs.js");
require("../../app/shell/prefs-theme-i18n/prefs-storage.js");
require("../../app/shell/prefs-theme-i18n/adaptive-prefs.js");

const Adaptive = globalThis.WaffleAdaptive;
const Sensors = globalThis.WaffleAdaptiveSensors;
const RouteHabits = globalThis.WaffleRouteHabits;
const NetIntentIndex = globalThis.WaffleNetIntentIndex;
const Prefs = globalThis.WafflePrefs;
const PrefsStorage = globalThis.WafflePrefsStorage;
const AdaptivePrefs = globalThis.WaffleAdaptivePrefs;

// Sanity: AdaptivePrefs derived DEFAULTS matches WaffleAdaptive.PREF_DEFAULTS
assert.deepEqual(AdaptivePrefs.DEFAULTS, Adaptive.PREF_DEFAULTS, "AdaptivePrefs.DEFAULTS derived from WaffleAdaptive.PREF_DEFAULTS");

let nowMs = 10_000;
Adaptive.setClock(() => nowMs);
Adaptive.setTestEnabled(true);
Sensors.setClock(() => nowMs);

const doc = makeFakeDoc();
const win = new FakeEventTarget();
const canvas = doc.createElement("canvas");
doc.body.append(canvas);

// Minimal real host contract for WaffleAdaptiveSensors
const hostListeners = new Map();
let activeDrag = null;
let activeTool = "select";
let activeDocKind = "pcb";
const host = {
  canvas: () => canvas,
  panes: () => [{canvas}],
  drag: () => activeDrag,
  tool: () => activeTool,
  doc: () => ({kind: activeDocKind}),
  on(type, fn) {
    if (!hostListeners.has(type)) hostListeners.set(type, new Set());
    hostListeners.get(type).add(fn);
    return () => hostListeners.get(type)?.delete(fn);
  }
};
function emitHost(type, detail) {
  for (const fn of [...(hostListeners.get(type) || [])]) fn(detail);
}

Sensors.attach(host, {doc, win});

try {
  // ---- 1. Real drag pause-before-release -> real timing -> hierarchical fallback
  const pauses = [150, 170, 190, 160, 180, 200, 175, 185, 165, 195];
  for (let i = 0; i < pauses.length; i++) {
    nowMs += 500;
    activeDrag = null;
    doc.dispatchEvent("pointerdown", {
      target: canvas,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 100
    });
    activeDrag = {kind: "move", before: {items: []}};
    nowMs += 25;
    doc.dispatchEvent("pointermove", {
      target: canvas,
      pointerId: 1,
      pointerType: "mouse",
      buttons: 1,
      clientX: 140,
      clientY: 115
    });
    nowMs += pauses[i];
    doc.dispatchEvent("pointerup", {
      target: canvas,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: 0,
      clientX: 140,
      clientY: 115
    });
    activeDrag = null;
  }

  const buckets = Adaptive.timing.buckets();
  assert.ok(buckets["drag.pause|select|mouse"], "Real sensors recorded drag.pause|select|mouse bucket");
  assert.equal(buckets["drag.pause|select|mouse"].count, pauses.length, "All 10 real drag pauses recorded");
  const exactEst = Adaptive.timing.estimate("drag.pause", {tool: "select", pointerType: "mouse", fallbackMs: 999});
  const newToolEst = Adaptive.timing.estimate("drag.pause", {tool: "brand-new-tool", pointerType: "mouse", fallbackMs: 999});
  assert.notEqual(exactEst, 999, "Exact timing estimate uses learned histogram");
  assert.ok(exactEst >= 140 && exactEst <= 220, "Learned drag pause in realistic range: " + exactEst);
  assert.equal(newToolEst, exactEst, "Hierarchical fallback for a new tool on mouse returns learned mouse timing");
  assert.equal(Sensors.activeTimerCount(), 0, "Zero sensor timers after drag releases");

  // ---- 2. Real noteAccept + host change({source: "undo"}) within 2s -> SuppressionGate quickUndo
  Sensors.noteAccept("route-suggest", "pcb:hover");
  nowMs += 600;
  emitHost("change", {source: "undo"});
  const suppStats = Adaptive.suppression.stats("route-suggest");
  assert.ok(suppStats["pcb:hover"], "quickUndo recorded on pcb:hover context");
  assert.equal(suppStats["pcb:hover"].quickUndo, 1, "quickUndo count incremented to 1 on pcb:hover");
  assert.equal(suppStats.default, undefined, "quickUndo did NOT land on default context");

  // ---- 3. Real WaffleNetIntentIndex naming prior: learn from 5 BATT_3V3 rails -> inherit -> override
  function makeSchematicProject(name, netNames, conventions) {
    const sheet = globalThis.Waffle.sheet("schematic", "Main");
    let y = 10;
    for (const net of netNames) {
      sheet.items.push({id: "lbl-" + net, kind: "netlabel", text: net, x: 10, y});
      y += 10;
    }
    const project = {
      name,
      library: [],
      documents: [sheet]
    };
    if (conventions) project.signals = {conventions};
    return project;
  }

  const proj1 = makeSchematicProject("BatteryPack", ["BATT_3V3", "BATT_5V", "BATT_1V8", "BATT_12V", "BATT_2V5"]);
  const conv1 = NetIntentIndex.conventions(proj1);
  assert.deepEqual(conv1.effective.rail, {stem: "BATT_", sign: "", mark: "V", zero: false}, "Project 1 learns BATT_3V3 rail style");
  const priorAfterProj1 = Adaptive.naming.prior();
  assert.equal(priorAfterProj1.rail, "BATT_3V3 · BATT_5V", "WaffleNetIntentIndex fed real WaffleAdaptive.naming.observe()");

  // Cold-start 2nd project with no rails inherits BATT_3V3 style prior
  const proj2 = makeSchematicProject("ColdStart", []);
  const conv2 = NetIntentIndex.conventions(proj2);
  assert.deepEqual(conv2.effective.rail, {stem: "BATT_", sign: "", mark: "V", zero: false}, "Cold-start 2nd project inherits BATT_3V3 prior");

  // Explicit `keep` overrides cross-project prior
  const proj3 = makeSchematicProject("ExplicitKeep", [], {
    keep: {rail: {stem: "", sign: "+", mark: ".", zero: false}}
  });
  const conv3 = NetIntentIndex.conventions(proj3);
  assert.deepEqual(conv3.effective.rail, {stem: "", sign: "+", mark: ".", zero: false}, "Explicit keep overrides cross-project prior");

  // 5 project names with a different rail style overrides cross-project prior
  const proj4 = makeSchematicProject("FiveProjectRails", ["+3.3V", "+5.0V", "+1.8V", "+12.0V", "+2.5V"]);
  const conv4 = NetIntentIndex.conventions(proj4);
  assert.deepEqual(conv4.effective.rail, {stem: "", sign: "+", mark: ".", zero: false}, "5 project rail names override cross-project prior");

  // ---- 4. Real frecency privacy filter + habits export/import without timing
  assert.equal(Adaptive.frecency.record("pcb:empty", "net:GND", nowMs), false, "Frecency rejects net:GND");
  assert.equal(Adaptive.frecency.record("pcb:empty", "file:/tmp/a.pcb", nowMs), false, "Frecency rejects file:/tmp/a.pcb");
  assert.equal(Adaptive.frecency.record("pcb:empty", "cmd:route", nowMs), true, "Frecency accepts portable cmd:route");
  assert.ok(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs) > 0, "Portable cmd:route gets positive frecency bonus");

  const exportedHabits = Adaptive.exportHabits();
  assert.doesNotMatch(exportedHabits, /net:GND/, "Exported habits never contain net names");
  assert.doesNotMatch(exportedHabits, /\/tmp\/a\.pcb/, "Exported habits never contain file paths");
  assert.doesNotMatch(exportedHabits, /drag\.pause|histograms|suppression/, "Exported habits never contain device-local timing");
  assert.match(exportedHabits, /cmd:route/, "Exported habits preserve portable cmd:route");
  assert.match(exportedHabits, /BATT_3V3/, "Exported habits preserve learned rail style prior");

  // Import into a completely fresh store
  Adaptive.clear("habits");
  assert.equal(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs), 0, "Cleared habits have zero frecency bonus");
  assert.equal(Adaptive.naming.prior().rail, null, "Cleared habits have null naming prior");

  const imported = Adaptive.importHabits(exportedHabits);
  assert.equal(imported.ok, true, "importHabits succeeds cleanly on fresh store");
  assert.ok(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs) > 0, "Imported frecency restored");
  assert.ok(Adaptive.naming.prior().rail, "Imported naming prior restored");

  // ---- 5. Real WaffleAdaptivePrefs.renderPage renders real describe() + WaffleRouteHabits domain + clean empty state
  const board = {
    id: "b1",
    kind: "pcb",
    name: "Board1",
    grid: 0.25,
    outline: [[0, 0], [50, 0], [50, 40], [0, 40]],
    items: []
  };
  const routePlan = {
    add: [{kind: "track", layer: "Top", width: 0.25, net: "N1", points: [[5, 5], [15, 5], [20, 10]]}]
  };
  assert.equal(RouteHabits.observe(routePlan, board, null), true, "Real WaffleRouteHabits observed a route");

  const prefsDlg = doc.createElement("dialog");
  prefsDlg.open = true;
  const prefsContainer = doc.createElement("div");
  const prefsStatus = doc.createElement("p");
  prefsStatus.className = "ui-status-line prf-status";
  prefsDlg.append(prefsContainer, prefsStatus);
  doc.body.append(prefsDlg);

  const disposePrefs = AdaptivePrefs.renderPage(prefsContainer, Prefs, require("./support/fake-prefs-api.cjs")(prefsContainer, Prefs));
  const renderedLines = prefsContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
  assert.ok(renderedLines.some(l => /drag\.pause/.test(l)), "Rendered summary includes real timing line");
  assert.ok(renderedLines.some(l => /contextual search item/.test(l)), "Rendered summary includes real frecency line");
  assert.ok(renderedLines.some(l => /^Routing habits: Learned from 1 route/.test(l)), "Rendered summary includes real WaffleRouteHabits domain");

  // Clearing all learned data (including domains) leaves one empty state in the list's place
  Adaptive.clear("all", {includeDomains: true});
  const emptyLines = prefsContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
  assert.deepEqual(emptyLines, [], "No learned lines remain, got: " + JSON.stringify(emptyLines));
  assert.equal(prefsContainer.querySelector("ul").hidden, true, "The emptied list gives way to the empty state");
  assert.match(prefsContainer.querySelector(".ui-empty").textContent, /^Nothing learned yet/, "Empty state shows unified Nothing learned yet message");
  assert.equal(RouteHabits.load().routes, 0, "clear(all, {includeDomains: true}) reset real WaffleRouteHabits");
  disposePrefs();

  // ---- 6. Real WafflePrefsStorage.resetAll() clears everything with ZERO resurrection on flush() & zero timers
  Adaptive.timing.record("drag.pause", 180, {tool: "select", pointerType: "mouse"});
  Adaptive.frecency.record("pcb:empty", "cmd:route", nowMs);
  Adaptive.flush();
  // Dirty again so a debounced flush timer is armed before resetAll()
  Adaptive.timing.record("drag.pause", 210, {tool: "select", pointerType: "mouse"});
  Adaptive.frecency.record("pcb:empty", "cmd:drc", nowMs);
  RouteHabits.observe(routePlan, board, null);
  assert.ok(Adaptive.activeTimerCount() > 0, "Debounced flush timer armed before resetAll()");
  assert.ok(store.has(Adaptive.TIMING_KEY), "Timing persisted before resetAll()");
  assert.ok(store.has(Adaptive.HABITS_KEY), "Habits persisted before resetAll()");
  assert.ok(store.has("atrium.routing.habits"), "Routing habits persisted before resetAll()");

  const clearedKeys = PrefsStorage.resetAll();
  assert.ok(clearedKeys.includes(Adaptive.TIMING_KEY), "resetAll reports cleared timing key");
  assert.ok(clearedKeys.includes(Adaptive.HABITS_KEY), "resetAll reports cleared habits key");
  assert.ok(clearedKeys.includes("atrium.routing.habits"), "resetAll reports cleared routing habits key");
  assert.equal(Adaptive.activeTimerCount(), 0, "Zero adaptive timers immediately after resetAll()");
  assert.equal(Sensors.activeTimerCount(), 0, "Zero sensor timers immediately after resetAll()");

  // Flush after resetAll() must NOT resurrect any cleared store
  Adaptive.flush();
  assert.equal(store.has(Adaptive.TIMING_KEY), false, "Timing does NOT resurrect after resetAll() + flush()");
  assert.equal(store.has(Adaptive.HABITS_KEY), false, "Habits do NOT resurrect after resetAll() + flush()");
  assert.equal(store.has("atrium.routing.habits"), false, "Routing habits do NOT resurrect after resetAll() + flush()");
  assert.equal(Object.keys(Adaptive.timing.buckets()).length, 0, "In-memory timing buckets stay empty");
  assert.equal(Adaptive.naming.prior().rail, null, "In-memory naming prior stays empty");
  assert.equal(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs), 0, "In-memory frecency stays empty");
  assert.equal(RouteHabits.load().routes, 0, "In-memory routing habits stay empty");
  assert.equal(Adaptive.activeTimerCount(), 0, "Zero adaptive timers after post-reset flush()");
  assert.equal(Sensors.activeTimerCount(), 0, "Zero sensor timers after post-reset flush()");

  console.log("Adaptive full-stack integration passed");
} finally {
  Sensors._reset();
  Adaptive.setTestEnabled(null);
  Adaptive.setClock(null);
}
