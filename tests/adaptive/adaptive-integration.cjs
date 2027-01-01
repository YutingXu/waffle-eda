"use strict";
// Full-stack UNMOCKED integration test for the WaffleAdaptive ecosystem (Node & JSC).
const assert = require("node:assert/strict");
const {
  makeStorage, makeEventTarget, makeFakeDoc, makeHostEmitter, makePointer,
} = require("../support/adaptive-harness.cjs");

const prevLSDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = makeStorage(), store = storage._map;
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

for (const mod of [
  "../../app/kernel/model/model.js",
  "../../app/shared/adaptive/adaptive-stats.js",
  "../../app/shell/workbench/adaptive.js",
  "../../app/shell/workbench/adaptive-sensors.js",
  "../../app/packages/pcb-routing/route-habits.js",
  "../../app/packages/insights/net-intent.js",
  "../../app/packages/insights/net-intent-index.js",
  "../../app/shell/prefs-theme-i18n/prefs.js",
  "../../app/shell/prefs-theme-i18n/prefs-storage.js",
  "../../app/shell/prefs-theme-i18n/adaptive-prefs.js",
]) require(mod);

const Adaptive = globalThis.WaffleAdaptive, Sensors = globalThis.WaffleAdaptiveSensors;
const RouteHabits = globalThis.WaffleRouteHabits, NetIntentIndex = globalThis.WaffleNetIntentIndex;
const Prefs = globalThis.WafflePrefs, PrefsStorage = globalThis.WafflePrefsStorage;
const AdaptivePrefs = globalThis.WaffleAdaptivePrefs;

assert.deepEqual(AdaptivePrefs.DEFAULTS, Adaptive.PREF_DEFAULTS);

let nowMs = 10_000, activeDrag = null, activeTool = "select", activeDocKind = "pcb";
Adaptive.setClock(() => nowMs); Adaptive.setTestEnabled(true); Sensors.setClock(() => nowMs);

const win = makeEventTarget(), doc = makeFakeDoc(win), em = makeHostEmitter();
const canvas = doc.createElement("canvas");
doc.body.append(canvas);
const ptr = makePointer(doc, canvas);
const host = {canvas: () => canvas, panes: () => [{canvas}], drag: () => activeDrag, tool: () => activeTool, doc: () => ({kind: activeDocKind}), on: em.on};

Sensors.attach(host, {doc, win});
try {
  // 1. Real drag pause-before-release -> real timing -> hierarchical fallback
  const pauses = [150, 170, 190, 160, 180, 200, 175, 185, 165, 195];
  for (const pause of pauses) {
    nowMs += 500; activeDrag = null;
    ptr.down(1, 100, 100, {buttons: 1});
    activeDrag = {kind: "move", before: {items: []}};
    nowMs += 25; ptr.move(1, 140, 115, {buttons: 1});
    nowMs += pause; ptr.up(1, 140, 115, {button: 0, buttons: 0});
    activeDrag = null;
  }
  const buckets = Adaptive.timing.buckets();
  assert.equal(buckets["drag.pause|select|mouse"]?.count, pauses.length);
  const exactEst = Adaptive.timing.estimate("drag.pause", {tool: "select", pointerType: "mouse", fallbackMs: 999});
  const newToolEst = Adaptive.timing.estimate("drag.pause", {tool: "brand-new-tool", pointerType: "mouse", fallbackMs: 999});
  assert.ok(exactEst !== 999 && exactEst >= 140 && exactEst <= 220 && newToolEst === exactEst);
  assert.equal(Sensors.activeTimerCount(), 0);

  // 2. Real noteAccept + host change({source: "undo"}) within 2s -> SuppressionGate quickUndo
  Sensors.noteAccept("route-suggest", "pcb:hover");
  nowMs += 600; em.emit("change", {source: "undo"});
  const suppStats = Adaptive.suppression.stats("route-suggest");
  assert.deepEqual([suppStats["pcb:hover"]?.quickUndo, suppStats.default], [1, undefined]);

  // 3. Real WaffleNetIntentIndex naming prior: learn from 5 BATT_3V3 rails -> inherit -> override
  const makeSchProj = (name, netNames, conventions) => {
    const sheet = globalThis.Waffle.sheet("schematic", "Main");
    netNames.forEach((net, i) => sheet.items.push({id: "lbl-" + net, kind: "netlabel", text: net, x: 10, y: 10 + i * 10}));
    return {name, library: [], documents: [sheet], ...(conventions ? {signals: {conventions}} : {})};
  };
  const battRail = {stem: "BATT_", sign: "", mark: "V", zero: false};
  const plusRail = {stem: "", sign: "+", mark: ".", zero: false};
  const effRail = (name, nets, conv) => NetIntentIndex.conventions(makeSchProj(name, nets, conv)).effective.rail;
  assert.deepEqual(effRail("BatteryPack", ["BATT_3V3", "BATT_5V", "BATT_1V8", "BATT_12V", "BATT_2V5"]), battRail);
  assert.equal(Adaptive.naming.prior().rail, "BATT_3V3 · BATT_5V");
  assert.deepEqual(effRail("ColdStart", []), battRail);
  assert.deepEqual(effRail("ExplicitKeep", [], {keep: {rail: plusRail}}), plusRail);
  assert.deepEqual(effRail("FiveProjectRails", ["+3.3V", "+5.0V", "+1.8V", "+12.0V", "+2.5V"]), plusRail);

  // 4. Real frecency privacy filter + habits export/import without timing
  assert.deepEqual([
    Adaptive.frecency.record("pcb:empty", "net:GND", nowMs),
    Adaptive.frecency.record("pcb:empty", "file:/tmp/a.pcb", nowMs),
    Adaptive.frecency.record("pcb:empty", "cmd:route", nowMs),
  ], [false, false, true]);
  assert.ok(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs) > 0);

  const exportedHabits = Adaptive.exportHabits();
  for (const re of [/net:GND/, /\/tmp\/a\.pcb/, /drag\.pause|histograms|suppression/]) assert.doesNotMatch(exportedHabits, re);
  assert.match(exportedHabits, /cmd:route/); assert.match(exportedHabits, /BATT_3V3/);

  Adaptive.clear("habits");
  assert.deepEqual([Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs), Adaptive.naming.prior().rail], [0, null]);
  assert.equal(Adaptive.importHabits(exportedHabits).ok, true);
  assert.ok(Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs) > 0 && Adaptive.naming.prior().rail);

  // 5. Real WaffleAdaptivePrefs.renderPage renders describe() + WaffleRouteHabits domain + clean empty state
  const board = {id: "b1", kind: "pcb", name: "Board1", grid: 0.25, outline: [[0, 0], [50, 0], [50, 40], [0, 40]], items: []};
  const routePlan = {add: [{kind: "track", layer: "Top", width: 0.25, net: "N1", points: [[5, 5], [15, 5], [20, 10]]}]};
  assert.equal(RouteHabits.observe(routePlan, board, null), true);

  const prefsDlg = doc.createElement("dialog"), prefsContainer = doc.createElement("div"), prefsStatus = doc.createElement("p");
  prefsDlg.open = true; prefsStatus.className = "ui-status-line prf-status";
  prefsDlg.append(prefsContainer, prefsStatus); doc.body.append(prefsDlg);

  const disposePrefs = AdaptivePrefs.renderPage(prefsContainer, Prefs, require("./support/fake-prefs-api.cjs")(prefsContainer, Prefs));
  const renderedLines = prefsContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
  for (const re of [/drag\.pause/, /contextual search item/, /^Routing habits: Learned from 1 route/]) {
    assert.ok(renderedLines.some(l => re.test(l)));
  }
  Adaptive.clear("all", {includeDomains: true});
  assert.deepEqual(prefsContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent), []);
  assert.equal(prefsContainer.querySelector("ul").hidden, true);
  assert.match(prefsContainer.querySelector(".ui-empty").textContent, /^Nothing learned yet/);
  assert.equal(RouteHabits.load().routes, 0);
  disposePrefs();

  // 6. Real WafflePrefsStorage.resetAll() clears everything with ZERO resurrection on flush() & zero timers
  Adaptive.timing.record("drag.pause", 180, {tool: "select", pointerType: "mouse"});
  Adaptive.frecency.record("pcb:empty", "cmd:route", nowMs);
  Adaptive.flush();
  Adaptive.timing.record("drag.pause", 210, {tool: "select", pointerType: "mouse"});
  Adaptive.frecency.record("pcb:empty", "cmd:drc", nowMs);
  RouteHabits.observe(routePlan, board, null);
  assert.ok(Adaptive.activeTimerCount() > 0);
  const keys = [Adaptive.TIMING_KEY, Adaptive.HABITS_KEY, "atrium.routing.habits"];
  for (const k of keys) assert.ok(store.has(k));

  const clearedKeys = PrefsStorage.resetAll();
  for (const k of keys) assert.ok(clearedKeys.includes(k));
  assert.deepEqual([Adaptive.activeTimerCount(), Sensors.activeTimerCount()], [0, 0]);

  Adaptive.flush();
  for (const k of keys) assert.equal(store.has(k), false);
  assert.deepEqual([
    Object.keys(Adaptive.timing.buckets()).length, Adaptive.naming.prior().rail,
    Adaptive.frecency.bonus("pcb:empty", "cmd:route", nowMs), RouteHabits.load().routes,
    Adaptive.activeTimerCount(), Sensors.activeTimerCount(),
  ], [0, null, 0, 0, 0, 0]);

  console.log("Adaptive full-stack integration passed");
} finally {
  Sensors._reset(); Adaptive.setTestEnabled(null); Adaptive.setClock(null);
  if (prevLSDesc) Object.defineProperty(globalThis, "localStorage", prevLSDesc); else delete globalThis.localStorage;
}
