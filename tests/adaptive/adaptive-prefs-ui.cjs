"use strict";
// Unit tests for WaffleAdaptivePrefs, adaptive.* defaults in WafflePrefs,
// and state-only storage registration in WafflePrefsStorage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {makeStorage, makeFakeDoc, defer, withGlobals} = require("../support/adaptive-harness.cjs");

const prevLSDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = makeStorage(), store = storage._map;
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

const action = (c, label) => c.querySelectorAll("button").find(b => b.textContent === label);
const listTexts = c => c.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
const fakeApi = require("./support/fake-prefs-api.cjs");
const fakePrefsApi = c => fakeApi(c, globalThis.WafflePrefs);

require("../../app/kernel/model/model.js");
require("../../app/shell/prefs-theme-i18n/prefs.js");
require("../../app/shell/prefs-theme-i18n/prefs-storage.js");
const AdaptivePrefs = require("../../app/shell/prefs-theme-i18n/adaptive-prefs.js");
const P = globalThis.WafflePrefs, S = globalThis.WafflePrefsStorage;

assert.equal(AdaptivePrefs, globalThis.WaffleAdaptivePrefs);

// 1-3. Default-ON adaptive.* prefs, "state" storage registration, page registration
const EXPECTED_KEYS = ["adaptive.enabled", "adaptive.timing", "adaptive.prewarm", "adaptive.suppression", "adaptive.namingPrior", "adaptive.contextualSearch"];
assert.deepEqual([...AdaptivePrefs.PREF_KEYS], EXPECTED_KEYS);
for (const key of EXPECTED_KEYS) {
  assert.deepEqual([P.DEFAULTS[key], P.get(key)], [true, true]);
  assert.ok(P.READERS[key]?.includes("shell/workbench/adaptive.js"));
}

const STATE_KEYS = ["waffle.adaptive.timing.v1", "waffle.adaptive.habits.v1"];
for (const k of STATE_KEYS) assert.equal(S.kind(k), "state");
store.set(STATE_KEYS[0], JSON.stringify({samples: [120, 140]}));
store.set(STATE_KEYS[1], JSON.stringify({transitions: {wire: 5}}));
P.set("adaptive.prewarm", false);
const exported = JSON.parse(P.exportSettings());
for (const k of STATE_KEYS) assert.equal(k in (exported.storage || {}), false);
assert.equal(exported.prefs["adaptive.prewarm"], false);
const cleared = S.resetAll();
for (const k of STATE_KEYS) { assert.ok(cleared.includes(k)); assert.equal(store.has(k), false); }
assert.equal(P.get("adaptive.prewarm"), true);

assert.ok(P.pages().some(p => p.id === "adaptive" && p.title === "Adaptive"));
assert.match(fs.readFileSync(path.join(__dirname, "../../app/shell/prefs-theme-i18n/prefs.js"), "utf8"), /WaffleAdaptivePrefs/);

// 4-11. Render & UI interactions
async function testUI() {
  const doc = makeFakeDoc();
  const makeDlg = () => {
    const dlg = doc.createElement("dialog"), container = doc.createElement("div"), statusEl = doc.createElement("p");
    statusEl.className = "ui-status-line prf-status";
    dlg.append(container, statusEl); doc.body.append(dlg);
    return {dlg, container, statusEl};
  };
  const mount = (parent = doc.body) => { const c = doc.createElement("div"); parent.append(c); return c; };

  const {dlg, container, statusEl} = makeDlg();
  const clearCalls = [], adaptiveListeners = new Set(), exportedFiles = [], pickCalls = [];
  let summary = [
    "Timing: 14 drag releases, 79% simulated hit rate.",
    "Tool transitions: Wire -> Label (6 times).",
    "Suppression: 3 fast sweeps held back.",
    "Naming priors: 4 net prefixes learned.",
    "Routing habits: 8 routes observed.",
  ];
  let importedPayload = null;
  const emitAdaptive = () => { for (const fn of [...adaptiveListeners]) fn(); };
  const mockAdaptive = {
    describe: () => summary,
    clear(...args) { clearCalls.push(args); summary = args[0] === "timing" ? summary.filter(s => !s.startsWith("Timing:")) : []; emitAdaptive(); },
    exportHabits: () => JSON.stringify({format: "waffle-adaptive-habits", version: 1, transitions: {wire: 6}}),
    importHabits(text) { importedPayload = JSON.parse(text); summary = ["Imported 6 tool transitions."]; emitAdaptive(); },
    onChange(fn) { adaptiveListeners.add(fn); return () => adaptiveListeners.delete(fn); },
  };
  const mockIO = {
    exportFile: async (name, text) => { exportedFiles.push({name, text}); return true; },
    pickFile: async (exts, opts) => {
      pickCalls.push({exts, opts});
      return {text: async () => JSON.stringify({format: "waffle-adaptive-habits", version: 1, transitions: {wire: 9}})};
    },
  };

  await withGlobals({WaffleAdaptive: mockAdaptive, WaffleIO: mockIO}, async () => {
    const dispose = AdaptivePrefs.renderPage(container, P, fakePrefsApi(container));

    // 4. Groups, 6 switches, master/sub toggling, summary, actions, export/import, confirmation dialog, close cleanup
    assert.deepEqual(container.querySelectorAll("h3").map(h => h.textContent), ["Adaptive and preemptive processing", "Learned locally"]);
    const switches = container.querySelectorAll(".ui-switch");
    assert.equal(switches.length, 6);
    for (const sw of switches) assert.ok(sw.getAttribute("role") === "switch" && sw.checked && !sw.disabled && sw.getAttribute("aria-describedby"));
    const [master, ...subs] = switches;
    assert.equal(master.dataset.prefKey, "adaptive.enabled");
    for (const enabled of [false, true]) {
      master.checked = enabled; master.onchange();
      assert.equal(P.get("adaptive.enabled"), enabled);
      for (const sw of subs) assert.equal(sw.disabled, !enabled);
    }
    const prewarm = subs.find(s => s.dataset.prefKey === "adaptive.prewarm");
    prewarm.checked = false; prewarm.onchange(); assert.equal(P.get("adaptive.prewarm"), false);
    P.reset(["adaptive.prewarm"]); assert.equal(prewarm.checked, true);

    const list = container.querySelector("ul");
    assert.ok(list?.hasClass("ui-list") && list.getAttribute("role") === "list");
    assert.deepEqual(listTexts(container), summary);
    const buttons = ["Clear timing data", "Clear all learned data…", "Export habits…", "Import habits…"].map(l => action(container, l));
    assert.ok(buttons.every(Boolean));
    const learned = container.querySelectorAll("section")[1];
    for (const b of buttons.slice(2)) assert.ok(b.parentNode === learned && b.dataset.variant === "quiet");
    for (const b of buttons.slice(0, 2)) assert.ok(b.hasClass("ui-button") && b.dataset.variant === undefined && b.parentNode.hasClass("ui-settings-row"));
    assert.deepEqual(learned.querySelectorAll(".ui-settings-label").map(l => l.textContent), ["Timing data", "All learned data"]);

    buttons[0].onclick();
    assert.deepEqual(clearCalls[0], ["timing"]);
    assert.match(statusEl.textContent, /timing/i);
    assert.equal(list.querySelectorAll("li").length, 4);

    await buttons[1].onclick();
    assert.deepEqual(clearCalls[1], ["all", {includeDomains: true}]);
    assert.match(statusEl.textContent, /cleared/i);
    assert.deepEqual([list.hidden, container.querySelector(".ui-empty").hidden], [true, false]);
    assert.match(container.querySelector(".ui-empty").textContent, /Nothing learned yet/);

    await buttons[2].onclick();
    assert.deepEqual([exportedFiles.length, exportedFiles[0].name, statusEl.textContent], [1, "waffle-adaptive-habits.json", "Adaptive habits exported."]);
    assert.doesNotMatch(exportedFiles[0].text, /timing/i);

    statusEl.textContent = "previous status";
    mockIO.exportFile = async () => false;
    await buttons[2].onclick();
    assert.equal(statusEl.textContent, "previous status");
    mockIO.exportFile = async () => { throw new Error("Disk full"); };
    await buttons[2].onclick();
    assert.deepEqual([statusEl.textContent, statusEl.dataset.tone], ["Disk full", "danger"]);

    await buttons[3].onclick();
    assert.deepEqual([pickCalls.length, pickCalls[0].exts, pickCalls[0].opts?.doc], [1, [".json"], doc]);
    assert.deepEqual(importedPayload, {format: "waffle-adaptive-habits", version: 1, transitions: {wire: 9}});
    assert.deepEqual(listTexts(container), ["Imported 6 tool transitions."]);

    const dialogSpecs = [];
    let nextDialogResult = "Cancel";
    await withGlobals({WaffleShell: {dialog(spec) { dialogSpecs.push(spec); return {done: Promise.resolve(nextDialogResult)}; }}}, async () => {
      const before = clearCalls.length;
      await buttons[1].onclick();
      assert.deepEqual([dialogSpecs.length, dialogSpecs[0].actions[1].variant, clearCalls.length], [1, "danger", before]);
      nextDialogResult = dialogSpecs[0].actions[1].label;
      await buttons[1].onclick();
      assert.equal(clearCalls.length, before + 1);
      assert.deepEqual(clearCalls.at(-1), ["all", {includeDomains: true}]);
    });

    const note = container.querySelector(".ui-settings-note");
    for (const re of [/never exported/i, /Design rules/i, /idle/i]) assert.match(note.textContent, re);
    assert.equal(adaptiveListeners.size, 1);
    dlg.dispatchEvent("close");
    assert.equal(adaptiveListeners.size, 0);
    dispose();

    // 5. describe().domains renders registered domains cleanly + fallback aria-labelledby
    const domContainer = mount(), origDescribe = mockAdaptive.describe;
    mockAdaptive.describe = () => ({
      timing: ["drag-pause: p50 180 ms (12 samples)"], transitions: ["wire -> label (75%, 6)"],
      suppression: [], naming: ["Rails: 3V3 (4)"], frecency: ["2 contextual search items remembered"],
      domains: [
        {id: "routing-habits", title: "Routing habits", lines: ["8 routes observed."]},
        {id: "quick-search", title: "Quick Search ranking", lines: ["Quick Search ranking: 5 choices ranked.", "12 commands boosted."]},
        {id: "empty-domain", title: "Empty domain", lines: []},
      ],
    });
    const disposeDom = AdaptivePrefs.renderPage(domContainer, P, fakePrefsApi(domContainer));
    assert.deepEqual(listTexts(domContainer), [
      "drag-pause: p50 180 ms (12 samples)", "wire -> label (75%, 6)", "Rails: 3V3 (4)", "2 contextual search items remembered",
      "Routing habits: 8 routes observed.", "Quick Search ranking: 5 choices ranked.", "Quick Search ranking: 12 commands boosted.",
    ]);
    const secs = domContainer.querySelectorAll("section");
    assert.equal(secs.length, 2);
    for (const sec of secs) assert.ok(sec.querySelector("h3").id && sec.getAttribute("aria-labelledby") === sec.querySelector("h3").id);
    disposeDom(); mockAdaptive.describe = origDescribe;

    // 6. Detached-container render -> append to <dialog> lifecycle & search probe auto-dispose
    const dlg2 = doc.createElement("dialog"), dlg2Status = doc.createElement("p");
    dlg2.open = true; dlg2Status.className = "ui-status-line prf-status"; dlg2Status.setAttribute("role", "status");
    dlg2.append(dlg2Status); doc.body.append(dlg2);

    const detachedBody = doc.createElement("div");
    AdaptivePrefs.renderPage(detachedBody, P, fakePrefsApi(detachedBody));
    assert.equal(detachedBody.querySelectorAll(".prf-status").length, 0);
    dlg2.append(detachedBody);
    assert.equal(dlg2.querySelectorAll(".prf-status").length, 1);
    action(detachedBody, "Clear timing data").onclick();
    assert.match(dlg2Status.textContent, /timing/i);
    assert.equal(dlg2.querySelectorAll(".prf-status").length, 1);
    await Promise.resolve(); assert.equal(adaptiveListeners.size, 1);

    const listBeforeClose = listTexts(detachedBody);
    summary = ["Should not render after dialog closes"];
    dlg2.open = false; emitAdaptive();
    assert.deepEqual([adaptiveListeners.size, listTexts(detachedBody)], [0, listBeforeClose]);

    dlg2.open = true;
    const detachedBody2 = doc.createElement("div");
    AdaptivePrefs.renderPage(detachedBody2, P, fakePrefsApi(detachedBody2));
    dlg2.append(detachedBody2); await Promise.resolve();
    assert.equal(adaptiveListeners.size, 1);
    dlg2.dispatchEvent("close"); assert.equal(adaptiveListeners.size, 0);

    const probe = doc.createElement("div");
    AdaptivePrefs.renderPage(probe, P, fakePrefsApi(probe));
    assert.equal(adaptiveListeners.size, 1);
    await Promise.resolve(); assert.equal(adaptiveListeners.size, 0);

    // 7. Standalone render & disconnect auto-cleanup
    const container2 = mount();
    AdaptivePrefs.renderPage(container2, P, fakePrefsApi(container2));
    await Promise.resolve();
    assert.deepEqual([adaptiveListeners.size, container2.querySelector(".ui-status-line")], [1, null]);
    action(container2, "Clear timing data").onclick();
    assert.equal(container2.querySelector(".ui-status-line")?.getAttribute("role"), "status");
    container2.parentNode = null; emitAdaptive();
    assert.equal(adaptiveListeners.size, 0);
  });

  // 8. Graceful behavior when WaffleAdaptive is not yet loaded
  withGlobals({WaffleAdaptive: undefined, WaffleIO: undefined}, () => {
    const c3 = mount(), dispose3 = AdaptivePrefs.renderPage(c3, P, fakePrefsApi(c3));
    assert.equal(listTexts(c3).length, 1);
    assert.match(listTexts(c3)[0], /Adaptive processing is ready/i);
    action(c3, "Clear timing data").onclick();
    assert.equal(c3.querySelector(".ui-status-line").dataset.tone, "danger");
    dispose3();
  });

  // 9. WafflePrefsStorage.resetAll() prevents real WaffleAdaptive data resurrection
  require("../../app/shell/workbench/adaptive.js");
  const A = globalThis.WaffleAdaptive;
  let routeHabitsReset = 0;
  withGlobals({WaffleRouteHabits: {reset: () => { routeHabitsReset++; }}}, () => {
    A.setTestEnabled(true);
    try {
      A.timing.record("drag-pause", 160, {tool: "select", pointerType: "mouse"});
      A.naming.observe({rail: {id: "3V3", style: "short"}}); A.flush();
      A.timing.record("drag-pause", 220, {tool: "select", pointerType: "mouse"});
      A.naming.observe({activeLow: "_N"});
      assert.ok(store.has(STATE_KEYS[0]) && store.has(STATE_KEYS[1]) && A.activeTimerCount() > 0);
      store.set("atrium.routing.habits", JSON.stringify({routes: 4}));

      const clearedKeys = S.resetAll();
      for (const k of [...STATE_KEYS, "atrium.routing.habits"]) assert.ok(clearedKeys.includes(k));
      assert.deepEqual([routeHabitsReset, A.activeTimerCount()], [1, 0]);
      A.flush();
      assert.deepEqual([store.has(STATE_KEYS[0]), store.has(STATE_KEYS[1]), A.describe().timing.length, A.describe().naming.length], [false, false, 0, 0]);
    } finally { A.setTestEnabled(null); }
  });

  // 10. api.row parity (per-row Reset & data-modified)
  {
    const rowC = mount(), api = fakePrefsApi(rowC), origRow = api.row;
    let rowCalls = 0;
    const disposeRow = AdaptivePrefs.renderPage(rowC, P, {...api, row(...a) { rowCalls++; return origRow(...a); }});
    assert.equal(rowCalls, 6);
    const sw = rowC.querySelectorAll(".ui-switch"), resetBtn = sw[0].closest(".ui-settings-row").querySelector(".ui-settings-reset");
    sw[0].checked = false; sw[0].onchange();
    assert.deepEqual([P.get("adaptive.enabled"), sw[1].disabled, resetBtn.hidden], [false, true, false]);
    P.reset(["adaptive.enabled"]);
    assert.deepEqual([sw[0].checked, sw[1].disabled, resetBtn.hidden], [true, false, true]);
    disposeRow();
  }

  // 11a-11f. Post-await disposal guards + burst coalescing
  const {dlg: staleDlg, container: staleC, statusEl: staleSt} = makeDlg();
  staleDlg.open = true; staleSt.textContent = "initial status";
  let clearAfter = 0, importAfter = 0;
  const habitsJson = JSON.stringify({format: "waffle-adaptive-habits", version: 1});
  const staleAdaptive = {
    describe: () => ({
      timing: ["drag.pause (select, mouse): p50 150 ms (10 samples)"], transitions: [], suppression: [], naming: [], frecency: [],
      domains: [
        {id: "routing-habits", title: "Routing habits", lines: ["Nothing learned yet. Accept suggestions or route by hand and your habits appear here."]},
        {id: "palette-search", title: "Quick Search ranking", lines: ["No Quick Search history learned yet."]},
      ],
    }),
    clear: () => { clearAfter++; }, exportHabits: () => habitsJson, importHabits: () => { importAfter++; }, onChange: () => () => {},
  };
  for (const c of [
    {label: "Export habits…", globals: d => ({WaffleIO: {exportFile: () => d.promise}}), checkFirst: true, settle: d => d.resolve(true)},
    {label: "Export habits…", globals: d => ({WaffleIO: {exportFile: () => d.promise}}), settle: d => d.reject(new Error("late failure"))},
    {label: "Import habits…", globals: d => ({WaffleIO: {pickFile: () => d.promise}}), settle: d => d.resolve({text: async () => habitsJson})},
    {label: "Import habits…", globals: d => ({WaffleIO: {pickFile: async () => ({text: () => d.promise})}}), tick: true, settle: d => d.resolve(habitsJson)},
    {label: "Clear all learned data…", globals: d => ({WaffleShell: {dialog: () => ({done: d.promise})}}), settle: d => d.resolve("Clear all learned data")},
  ]) {
    const d = defer();
    await withGlobals({WaffleAdaptive: staleAdaptive, ...c.globals(d)}, async () => {
      staleC.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleC, P, fakePrefsApi(staleC));
      if (c.checkFirst) assert.deepEqual(listTexts(staleC), ["drag.pause (select, mouse): p50 150 ms (10 samples)"]);
      const pending = action(staleC, c.label).onclick();
      if (c.tick) await Promise.resolve();
      disp(); c.settle(d); await pending;
      assert.deepEqual([staleSt.textContent, staleSt.dataset.tone], ["initial status", undefined]);
    });
  }
  assert.deepEqual([importAfter, clearAfter], [0, 0]);

  let describeCalls = 0;
  const burstL = new Set();
  await withGlobals({
    WaffleAdaptive: {
      PREF_DEFAULTS: {...AdaptivePrefs.DEFAULTS},
      describe: () => ({timing: ["Samples: " + (++describeCalls)], transitions: [], suppression: [], naming: [], frecency: [], domains: []}),
      onChange: fn => { burstL.add(fn); return () => burstL.delete(fn); },
    },
  }, async () => {
    staleC.replaceChildren();
    const disp = AdaptivePrefs.renderPage(staleC, P, fakePrefsApi(staleC));
    assert.equal(describeCalls, 1);
    for (let i = 0; i < 1000; i++) for (const fn of [...burstL]) fn({type: "timing"});
    assert.equal(describeCalls, 1);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(describeCalls, 2);
    for (let i = 0; i < 100; i++) for (const fn of [...burstL]) fn({type: "timing"});
    disp(); await Promise.resolve(); await Promise.resolve();
    assert.equal(describeCalls, 2);
  });
}

require("../support/async-suite.cjs")(async () => {
  try { await testUI(); console.log("Adaptive preferences UI passed"); }
  finally { if (prevLSDesc) Object.defineProperty(globalThis, "localStorage", prevLSDesc); else delete globalThis.localStorage; }
});
