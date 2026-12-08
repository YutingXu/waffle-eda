"use strict";
// Unit tests for WaffleAdaptivePrefs, adaptive.* defaults in WafflePrefs,
// and state-only storage registration in WafflePrefsStorage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// ---- Minimal fake localStorage ------------------------------------------------
const store = new Map();
const storage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
  key: i => [...store.keys()][i] ?? null,
  get length() { return store.size; }
};
Object.defineProperty(globalThis, "localStorage", {value: storage, configurable: true, writable: true});

// ---- Minimal fake DOM ---------------------------------------------------------
class FakeElement {
  constructor(tag, doc) {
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
    this._listeners = new Map();
    this._disconnected = false;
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
    if (this.children.length) return this.children.map(c => typeof c === "string" ? c : c.textContent).join("");
    return this._text;
  }
  set textContent(v) {
    for (const c of this.children) if (c && typeof c === "object") c.parentNode = null;
    this.children = [];
    this._text = String(v ?? "");
  }
  get isConnected() {
    if (this._disconnected) return false;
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
  addEventListener(type, fn, opts) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add({fn, once: !!opts?.once});
  }
  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) if (entry.fn === fn) set.delete(entry);
  }
  dispatchEvent(type) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn({type, target: this});
    }
  }
}

function makeFakeDocument() {
  const doc = {
    createElement(tag) { return new FakeElement(tag, doc); }
  };
  doc.root = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.root.append(doc.body);
  return doc;
}

// ---- Load Waffle modules ------------------------------------------------------
require("../../app/kernel/model/model.js");
require("../../app/shell/prefs-theme-i18n/prefs.js");
require("../../app/shell/prefs-theme-i18n/prefs-storage.js");
const AdaptivePrefs = require("../../app/shell/prefs-theme-i18n/adaptive-prefs.js");

const P = globalThis.WafflePrefs;
const S = globalThis.WafflePrefsStorage;

assert.equal(AdaptivePrefs, globalThis.WaffleAdaptivePrefs, "CommonJS export matches globalThis.WaffleAdaptivePrefs");

// ---- 1. Default-ON adaptive.* preferences -------------------------------------
const EXPECTED_KEYS = [
  "adaptive.enabled",
  "adaptive.timing",
  "adaptive.prewarm",
  "adaptive.suppression",
  "adaptive.namingPrior",
  "adaptive.contextualSearch"
];
assert.deepEqual([...AdaptivePrefs.PREF_KEYS], EXPECTED_KEYS);
for (const key of EXPECTED_KEYS) {
  assert.equal(P.DEFAULTS[key], true, key + " defaults to true in WafflePrefs.DEFAULTS");
  assert.equal(P.get(key), true, key + " reads true by default");
  assert.ok(Array.isArray(P.READERS[key]) && P.READERS[key].includes("kernel/runtime/adaptive.js"), key + " registered in WafflePrefs.READERS");
}

// ---- 2. Storage registration: "state" (reset clears, export never includes) ---
assert.equal(S.kind("waffle.adaptive.timing.v1"), "state");
assert.equal(S.kind("waffle.adaptive.habits.v1"), "state");

store.set("waffle.adaptive.timing.v1", JSON.stringify({samples: [120, 140]}));
store.set("waffle.adaptive.habits.v1", JSON.stringify({transitions: {wire: 5}}));
P.set("adaptive.prewarm", false);

const exported = JSON.parse(P.exportSettings());
assert.equal("waffle.adaptive.timing.v1" in (exported.storage || {}), false, "Settings export never exports device-local timing");
assert.equal("waffle.adaptive.habits.v1" in (exported.storage || {}), false, "Settings export never exports learned adaptive habits");
assert.equal(exported.prefs["adaptive.prewarm"], false, "Explicit preference change is exported");

const cleared = S.resetAll();
assert.ok(cleared.includes("waffle.adaptive.timing.v1"), "Reset all clears timing state");
assert.ok(cleared.includes("waffle.adaptive.habits.v1"), "Reset all clears habits state");
assert.equal(store.has("waffle.adaptive.timing.v1"), false);
assert.equal(store.has("waffle.adaptive.habits.v1"), false);
assert.equal(P.get("adaptive.prewarm"), true, "Reset all restores adaptive.prewarm default");

// ---- 3. Page registration -----------------------------------------------------
assert.ok(P.pages().some(p => p.id === "adaptive" && p.title === "Adaptive"), "Adaptive page registered in WafflePrefs");

// Verify prefs.js loads WaffleAdaptivePrefs lazily on open()
const prefsSource = fs.readFileSync(path.join(__dirname, "../../app/shell/prefs-theme-i18n/prefs.js"), "utf8");
assert.match(prefsSource, /WaffleAdaptivePrefs/, "prefs.js references WaffleAdaptivePrefs for lazy open()");

// ---- 4. Render & UI interactions ----------------------------------------------
async function testUI() {
  const doc = makeFakeDocument();
  const dlg = doc.createElement("dialog");
  const container = doc.createElement("div");
  const statusEl = doc.createElement("p");
  statusEl.className = "ui-status-line prf-status";
  dlg.append(container, statusEl);
  doc.body.append(dlg);

  const clearCalls = [];
  const adaptiveListeners = new Set();
  let summary = [
    "Timing: 14 drag releases, 79% simulated hit rate.",
    "Tool transitions: Wire -> Label (6 times).",
    "Suppression: 3 fast sweeps held back.",
    "Naming priors: 4 net prefixes learned.",
    "Routing habits: 8 routes observed."
  ];
  let importedPayload = null;
  globalThis.WaffleAdaptive = {
    describe: () => summary,
    clear: (...args) => {
      clearCalls.push(args);
      if (args[0] === "timing") {
        summary = summary.filter(s => !s.startsWith("Timing:"));
      } else {
        summary = [];
      }
      for (const fn of [...adaptiveListeners]) fn();
    },
    exportHabits: () => JSON.stringify({format: "waffle-adaptive-habits", version: 1, transitions: {wire: 6}}),
    importHabits: text => {
      importedPayload = JSON.parse(text);
      summary = ["Imported 6 tool transitions."];
      for (const fn of [...adaptiveListeners]) fn();
    },
    onChange: fn => {
      adaptiveListeners.add(fn);
      return () => adaptiveListeners.delete(fn);
    }
  };

  const exportedFiles = [];
  const pickCalls = [];
  globalThis.WaffleIO = {
    exportFile: async (name, text) => { exportedFiles.push({name, text}); return true; },
    pickFile: async (exts, opts) => {
      pickCalls.push({exts, opts});
      return {
        text: async () => JSON.stringify({format: "waffle-adaptive-habits", version: 1, transitions: {wire: 9}})
      };
    }
  };

  const dispose = AdaptivePrefs.renderPage(container, P, {
    el(tag, cls, text) {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = String(text);
      return n;
    },
    group(parent, title) {
      const sec = doc.createElement("section");
      sec.className = "prf-group ui-settings-group";
      const h = doc.createElement("h3");
      h.className = "prf-heading ui-settings-group-title";
      h.textContent = title;
      const card = doc.createElement("div");
      card.className = "prf-card";
      sec.append(h, card);
      parent.append(sec);
      return card;
    },
    button(text, fn, cls, title) {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = cls ? "ui-button " + cls : "ui-button";
      b.textContent = text;
      b.onclick = fn;
      if (title) b.title = title;
      return b;
    }
  });

  // Groups
  const headings = container.querySelectorAll("h3").map(h => h.textContent);
  assert.deepEqual(headings, ["Adaptive & preemptive processing", "Learned locally"]);

  // Switches: master + 5 sub-switches
  const switches = container.querySelectorAll(".ui-switch");
  assert.equal(switches.length, 6, "Master switch + 5 sub-switches rendered");
  for (const sw of switches) {
    assert.equal(sw.getAttribute("role"), "switch");
    assert.equal(sw.checked, true);
    assert.equal(sw.disabled, false);
    assert.ok(sw.getAttribute("aria-describedby"), "Every switch links its help text via aria-describedby");
  }

  const master = switches[0];
  const subs = switches.slice(1);
  assert.equal(master.dataset.prefKey, "adaptive.enabled");

  // Toggle master OFF -> updates WafflePrefs and disables all 5 sub-switches
  master.checked = false;
  master.onchange();
  assert.equal(P.get("adaptive.enabled"), false);
  for (const sw of subs) {
    assert.equal(sw.disabled, true, sw.dataset.prefKey + " disabled when master is OFF");
  }

  // Toggle master ON -> re-enables all 5 sub-switches
  master.checked = true;
  master.onchange();
  assert.equal(P.get("adaptive.enabled"), true);
  for (const sw of subs) {
    assert.equal(sw.disabled, false, sw.dataset.prefKey + " re-enabled when master is ON");
  }

  // Toggle a sub-switch -> updates WafflePrefs
  const prewarm = subs.find(s => s.dataset.prefKey === "adaptive.prewarm");
  assert.ok(prewarm);
  prewarm.checked = false;
  prewarm.onchange();
  assert.equal(P.get("adaptive.prewarm"), false);

  // External reset syncs UI back to default
  P.reset(["adaptive.prewarm"]);
  assert.equal(prewarm.checked, true, "External reset updates switch state");

  // Bulleted summary rendered from WaffleAdaptive.describe()
  const list = container.querySelector("ul");
  assert.ok(list && list.hasClass("ui-list"));
  assert.equal(list.getAttribute("role"), "list");
  assert.deepEqual(list.querySelectorAll("li").map(li => li.textContent), summary);

  // Buttons in .prf-inline-actions
  const buttons = container.querySelectorAll("button");
  assert.deepEqual(buttons.map(b => b.textContent), [
    "Clear timing data",
    "Clear all learned data…",
    "Export habits…",
    "Import habits…"
  ]);
  for (const b of buttons) {
    assert.ok(b.hasClass("ui-button"), "Standard .ui-button soft-fill face");
    assert.equal(b.dataset.variant, undefined, "Secondary soft-fill default");
  }

  // Click Clear timing data
  buttons[0].onclick();
  assert.deepEqual(clearCalls[0], ["timing"]);
  assert.match(statusEl.textContent, /timing/i);
  assert.equal(list.querySelectorAll("li").length, 4, "Summary refreshed after clearing timing");

  // Click Clear all learned data… (standalone without WaffleShell.dialog clears directly)
  await buttons[1].onclick();
  assert.deepEqual(clearCalls[1], ["all", {includeDomains: true}]);
  assert.match(statusEl.textContent, /cleared/i);
  assert.match(list.querySelectorAll("li")[0].textContent, /Nothing learned yet/);

  // Click Export habits…
  await buttons[2].onclick();
  assert.equal(exportedFiles.length, 1);
  assert.equal(exportedFiles[0].name, "waffle-adaptive-habits.json");
  assert.doesNotMatch(exportedFiles[0].text, /timing/i, "Timing is never exported");
  assert.equal(statusEl.textContent, "Adaptive habits exported.");

  // Export habits… cancelled (exportFile returns Promise.resolve(false)) must NOT announce exported
  statusEl.textContent = "previous status";
  globalThis.WaffleIO.exportFile = async () => false;
  await buttons[2].onclick();
  assert.equal(statusEl.textContent, "previous status", "Cancelled export does not announce exported");

  // Export habits… rejection surfaces error status cleanly
  globalThis.WaffleIO.exportFile = async () => { throw new Error("Disk full"); };
  await buttons[2].onclick();
  assert.equal(statusEl.textContent, "Disk full");
  assert.equal(statusEl.dataset.tone, "danger");

  // Click Import habits… passes [".json"] array + {doc}
  await buttons[3].onclick();
  assert.equal(pickCalls.length, 1);
  assert.ok(Array.isArray(pickCalls[0].exts), "pickFile receives extensions as an Array");
  assert.deepEqual(pickCalls[0].exts, [".json"]);
  assert.equal(pickCalls[0].opts?.doc, doc, "pickFile passes ownerDocument for torn-off windows");
  assert.deepEqual(importedPayload, {format: "waffle-adaptive-habits", version: 1, transitions: {wire: 9}});
  assert.deepEqual(list.querySelectorAll("li").map(li => li.textContent), ["Imported 6 tool transitions."]);

  // Confirmation dialog via WaffleShell.dialog on Clear all learned data…
  const dialogSpecs = [];
  let nextDialogResult = "Cancel";
  globalThis.WaffleShell = {
    dialog(spec) {
      dialogSpecs.push(spec);
      return {done: Promise.resolve(nextDialogResult)};
    }
  };
  const clearsBeforeConfirm = clearCalls.length;
  await buttons[1].onclick();
  assert.equal(dialogSpecs.length, 1, "Prompts confirmation dialog when WaffleShell.dialog is present");
  assert.equal(dialogSpecs[0].actions[1].variant, "danger");
  assert.equal(clearCalls.length, clearsBeforeConfirm, "Cancel does not clear learned data");
  nextDialogResult = dialogSpecs[0].actions[1].label;
  await buttons[1].onclick();
  assert.equal(clearCalls.length, clearsBeforeConfirm + 1, "Confirming danger action clears learned data");
  assert.deepEqual(clearCalls[clearCalls.length - 1], ["all", {includeDomains: true}]);
  delete globalThis.WaffleShell;

  // Privacy note
  const note = container.querySelector(".prf-note");
  assert.ok(note, "Privacy note uses .prf-note");
  assert.match(note.textContent, /never exported/i);
  assert.match(note.textContent, /Design rules/i);
  assert.match(note.textContent, /idle/i);

  // Zero listener leaks on dialog close
  assert.equal(adaptiveListeners.size, 1, "Subscribed to WaffleAdaptive.onChange while open");
  dlg.dispatchEvent("close");
  assert.equal(adaptiveListeners.size, 0, "Dialog close unsubscribes WaffleAdaptive.onChange");
  dispose(); // idempotent

  // ---- 5. describe().domains renders registered domains cleanly ----------------
  const domContainer = doc.createElement("div");
  doc.body.append(domContainer);
  const origDescribe = globalThis.WaffleAdaptive.describe;
  globalThis.WaffleAdaptive.describe = () => ({
    timing: ["drag-pause: p50 180 ms (12 samples)"],
    transitions: ["wire -> label (75%, 6)"],
    suppression: [],
    naming: ["Rails: 3V3 (4)"],
    frecency: ["2 contextual search items remembered"],
    domains: [
      {id: "routing-habits", title: "Routing habits", lines: ["8 routes observed."]},
      {id: "quick-search", title: "Quick Search ranking", lines: ["Quick Search ranking: 5 choices ranked.", "12 commands boosted."]},
      {id: "empty-domain", title: "Empty domain", lines: []}
    ]
  });
  const disposeDom = AdaptivePrefs.renderPage(domContainer, P);
  const domItems = domContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
  assert.deepEqual(domItems, [
    "drag-pause: p50 180 ms (12 samples)",
    "wire -> label (75%, 6)",
    "Rails: 3V3 (4)",
    "2 contextual search items remembered",
    "Routing habits: 8 routes observed.",
    "Quick Search ranking: 5 choices ranked.",
    "Quick Search ranking: 12 commands boosted."
  ], "Registered domains render into Learned locally without duplicating prefixes or emitting empty domains");
  // Fallback makeGroup links heading.id via aria-labelledby
  const sections = domContainer.querySelectorAll("section");
  assert.equal(sections.length, 2);
  for (const sec of sections) {
    const h = sec.querySelector("h3");
    assert.ok(h.id, "Fallback group heading has an id");
    assert.equal(sec.getAttribute("aria-labelledby"), h.id, "Fallback group section sets aria-labelledby");
  }
  disposeDom();
  globalThis.WaffleAdaptive.describe = origDescribe;

  // ---- 6. Detached-container render -> append to <dialog> lifecycle ------------
  {
    const dlg2 = doc.createElement("dialog");
    dlg2.open = true;
    const dlg2Status = doc.createElement("p");
    dlg2Status.className = "ui-status-line prf-status";
    dlg2Status.setAttribute("role", "status");
    dlg2.append(dlg2Status);
    doc.body.append(dlg2);

    // Render into a DETACHED container first (just like prefs.js:pageBody)
    const detachedBody = doc.createElement("div");
    AdaptivePrefs.renderPage(detachedBody, P);
    assert.equal(detachedBody.querySelectorAll(".prf-status").length, 0, "Detached render does not eagerly append fallback .prf-status");

    // Append into dialog synchronously after renderPage()
    dlg2.append(detachedBody);
    assert.equal(dlg2.querySelectorAll(".prf-status").length, 1, "Appending into <dialog> produces no duplicate .prf-status");

    // Trigger status message: writes to dialog's own .prf-status, still no duplicate
    detachedBody.querySelectorAll("button")[0].onclick();
    assert.match(dlg2Status.textContent, /timing/i);
    assert.equal(dlg2.querySelectorAll(".prf-status").length, 1, "Status update reuses dialog .prf-status");

    await Promise.resolve(); // allow microtask to run
    assert.equal(adaptiveListeners.size, 1, "Connected open dialog keeps listener alive");

    // Closing dialog via open = false stops updates and cleans up listeners
    const listBeforeClose = detachedBody.querySelector("ul").querySelectorAll("li").map(li => li.textContent);
    summary = ["Should not render after dialog closes"];
    dlg2.open = false;
    for (const fn of [...adaptiveListeners]) fn();
    assert.equal(adaptiveListeners.size, 0, "Setting dialog.open = false cleans up adaptive listener on event");
    assert.deepEqual(detachedBody.querySelector("ul").querySelectorAll("li").map(li => li.textContent), listBeforeClose, "Closed dialog does not update DOM");

    // Detached -> attached -> microtask binds close listener directly
    dlg2.open = true;
    const detachedBody2 = doc.createElement("div");
    AdaptivePrefs.renderPage(detachedBody2, P);
    dlg2.append(detachedBody2);
    await Promise.resolve();
    assert.equal(adaptiveListeners.size, 1);
    dlg2.dispatchEvent("close");
    assert.equal(adaptiveListeners.size, 0, "Microtask-bound close listener disposes when dialog closes");

    // Discarded search probe (rendered detached and never attached) auto-disposes on microtask
    const probe = doc.createElement("div");
    AdaptivePrefs.renderPage(probe, P);
    assert.equal(adaptiveListeners.size, 1);
    await Promise.resolve();
    assert.equal(adaptiveListeners.size, 0, "Discarded detached search probe auto-disposes with zero listener leak");
  }

  // ---- 7. Standalone render & disconnect auto-cleanup --------------------------
  const container2 = doc.createElement("div");
  doc.body.append(container2);
  AdaptivePrefs.renderPage(container2, P);
  await Promise.resolve();
  assert.equal(adaptiveListeners.size, 1);
  // Standalone render does NOT eagerly append .ui-status-line until status() is invoked
  assert.equal(container2.querySelector(".ui-status-line"), null, "No eager fallback .ui-status-line before status()");
  container2.querySelectorAll("button")[0].onclick();
  const fallbackSt = container2.querySelector(".ui-status-line");
  assert.ok(fallbackSt, "Standalone render lazily creates .ui-status-line fallback when status() is called");
  assert.equal(fallbackSt.getAttribute("role"), "status");
  container2.parentNode = null; // detach from document
  for (const fn of [...adaptiveListeners]) fn();
  assert.equal(adaptiveListeners.size, 0, "Detached container auto-unsubscribes on update");

  // ---- 8. Graceful behavior when WaffleAdaptive is not yet loaded --------------
  delete globalThis.WaffleAdaptive;
  delete globalThis.WaffleIO;
  const container3 = doc.createElement("div");
  doc.body.append(container3);
  const dispose3 = AdaptivePrefs.renderPage(container3, P);
  const list3 = container3.querySelector("ul");
  assert.equal(list3.querySelectorAll("li").length, 1);
  assert.match(list3.querySelectorAll("li")[0].textContent, /Adaptive processing is ready/i);
  const clearBtn3 = container3.querySelectorAll("button")[0];
  clearBtn3.onclick();
  assert.equal(container3.querySelector(".ui-status-line").dataset.tone, "danger");
  dispose3();

  // ---- 9. WafflePrefsStorage.resetAll() prevents adaptive data resurrection ----
  {
    require("../../app/kernel/runtime/adaptive.js");
    const A = globalThis.WaffleAdaptive;
    A.setTestEnabled(true);
    let routeHabitsReset = 0;
    globalThis.WaffleRouteHabits = {reset: () => { routeHabitsReset++; }};

    // Record dirty timing and naming habits (arms debounced flush timer + writes on flush)
    A.timing.record("drag-pause", 160, {tool: "select", pointerType: "mouse"});
    A.naming.observe({rail: {id: "3V3", style: "short"}});
    A.flush();
    assert.ok(store.has("waffle.adaptive.timing.v1"), "Timing persisted before resetAll");
    assert.ok(store.has("waffle.adaptive.habits.v1"), "Habits persisted before resetAll");

    // Add more un-flushed dirty data so a pending flush timer is armed!
    A.timing.record("drag-pause", 220, {tool: "select", pointerType: "mouse"});
    A.naming.observe({activeLow: "_N"});
    assert.ok(A.activeTimerCount() > 0, "Pending flush timer armed before resetAll");

    store.set("atrium.routing.habits", JSON.stringify({routes: 4}));
    const clearedKeys = S.resetAll();
    assert.ok(clearedKeys.includes("waffle.adaptive.timing.v1"), "resetAll reports cleared timing key");
    assert.ok(clearedKeys.includes("waffle.adaptive.habits.v1"), "resetAll reports cleared habits key");
    assert.ok(clearedKeys.includes("atrium.routing.habits"), "resetAll reports cleared routing habits key");
    assert.equal(routeHabitsReset, 1, "resetAll invokes WaffleRouteHabits.reset");
    assert.equal(A.activeTimerCount(), 0, "resetAll cancels pending adaptive flush timer");

    // Flushing after resetAll must NOT resurrect cleared data back to localStorage!
    A.flush();
    assert.equal(store.has("waffle.adaptive.timing.v1"), false, "Timing does not resurrect after resetAll + flush");
    assert.equal(store.has("waffle.adaptive.habits.v1"), false, "Habits do not resurrect after resetAll + flush");
    const desc = A.describe();
    assert.equal(desc.timing.length, 0, "In-memory timing cleared");
    assert.equal(desc.naming.length, 0, "In-memory naming priors cleared");

    A.setTestEnabled(null);
    delete globalThis.WaffleRouteHabits;
  }

  // ---- 10. api.row parity (per-row Reset & data-modified) ----------------------
  {
    const rowContainer = doc.createElement("div");
    doc.body.append(rowContainer);
    let rowCalls = 0;
    const disposeRow = AdaptivePrefs.renderPage(rowContainer, P, {
      row(parent, key, label, help) {
        rowCalls++;
        const wrap = doc.createElement("div");
        wrap.className = "prf-row prf-check";
        const input = doc.createElement("input");
        input.className = "ui-switch";
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.checked = !!P.get(key);
        input.onchange = () => { P.set(key, input.checked); input.dispatchEvent("change"); };
        const restore = doc.createElement("button");
        restore.className = "ui-button prf-reset";
        restore.hidden = true;
        wrap.append(input, restore);
        parent.append(wrap);
        return input;
      }
    });
    assert.equal(rowCalls, 6, "Delegates all 6 switch rows to api.row when provided");
    const rowSwitches = rowContainer.querySelectorAll(".ui-switch");
    rowSwitches[0].checked = false;
    rowSwitches[0].onchange();
    assert.equal(P.get("adaptive.enabled"), false);
    assert.equal(rowSwitches[1].disabled, true, "api.row sub-switches still disable when master is OFF");
    const masterRow = rowSwitches[0].closest(".prf-row");
    assert.equal(masterRow.querySelector(".prf-reset").hidden, false, "api.row per-row Reset reveals when modified");
    P.reset(["adaptive.enabled"]);
    assert.equal(rowSwitches[0].checked, true);
    assert.equal(rowSwitches[1].disabled, false);
    assert.equal(masterRow.querySelector(".prf-reset").hidden, true, "External reset hides api.row per-row Reset");
    disposeRow();
  }

  // ---- 11. Post-await disposal guards (Export / Import / Clear All dialog) ----
  {
    const defer = () => {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return {promise, resolve, reject};
    };

    const staleDlg = doc.createElement("dialog");
    staleDlg.open = true;
    const staleStatus = doc.createElement("p");
    staleStatus.className = "ui-status-line prf-status";
    staleStatus.textContent = "initial status";
    const staleContainer = doc.createElement("div");
    staleDlg.append(staleContainer, staleStatus);
    doc.body.append(staleDlg);

    let clearAfterDispose = 0;
    let importAfterDispose = 0;
    const prevAdaptive = globalThis.WaffleAdaptive;
    globalThis.WaffleAdaptive = {
      describe: () => ({
        timing: ["drag.pause (select, mouse): p50 150 ms (10 samples)"],
        transitions: [],
        suppression: [],
        naming: [],
        frecency: [],
        domains: [
          {id: "routing-habits", title: "Routing habits", lines: ["Nothing learned yet. Accept suggestions or route by hand and your habits appear here."]},
          {id: "palette-search", title: "Quick Search ranking", lines: ["No Quick Search history learned yet."]}
        ]
      }),
      clear: () => { clearAfterDispose++; },
      exportHabits: () => JSON.stringify({format: "waffle-adaptive-habits", version: 1}),
      importHabits: () => { importAfterDispose++; },
      onChange: () => () => {}
    };

    // 11a. Export resolving after dispose() does NOT mutate status
    {
      const dExport = defer();
      globalThis.WaffleIO = {exportFile: () => dExport.promise};
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      // Also verify empty-domain placeholders are filtered out cleanly
      assert.deepEqual(
        staleContainer.querySelector("ul").querySelectorAll("li").map(li => li.textContent),
        ["drag.pause (select, mouse): p50 150 ms (10 samples)"],
        "Empty domain placeholder lines are omitted when other summary items exist"
      );
      const exportBtn = staleContainer.querySelectorAll("button")[2];
      const pending = exportBtn.onclick();
      disp();
      dExport.resolve(true);
      await pending;
      assert.equal(staleStatus.textContent, "initial status", "Disposed dialog ignores resolved exportFile");
      assert.equal(staleStatus.dataset.tone, undefined);
    }

    // 11b. Export rejecting after dispose() does NOT mutate status or tone
    {
      const dExportErr = defer();
      globalThis.WaffleIO = {exportFile: () => dExportErr.promise};
      staleContainer.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      const exportBtn = staleContainer.querySelectorAll("button")[2];
      const pending = exportBtn.onclick();
      disp();
      dExportErr.reject(new Error("late failure"));
      await pending;
      assert.equal(staleStatus.textContent, "initial status", "Disposed dialog ignores rejected exportFile");
      assert.equal(staleStatus.dataset.tone, undefined);
    }

    // 11c. Import resolving pickFile after dispose() does NOT call importHabits or mutate DOM/status
    {
      const dPick = defer();
      globalThis.WaffleIO = {pickFile: () => dPick.promise};
      staleContainer.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      const importBtn = staleContainer.querySelectorAll("button")[3];
      const pending = importBtn.onclick();
      disp();
      dPick.resolve({text: async () => JSON.stringify({format: "waffle-adaptive-habits", version: 1})});
      await pending;
      assert.equal(importAfterDispose, 0, "Disposed dialog does not call importHabits after pickFile resolves");
      assert.equal(staleStatus.textContent, "initial status");
    }

    // 11d. Import disposing between pickFile and file.text() does NOT call importHabits or mutate DOM/status
    {
      const dText = defer();
      globalThis.WaffleIO = {pickFile: async () => ({text: () => dText.promise})};
      staleContainer.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      const importBtn = staleContainer.querySelectorAll("button")[3];
      const pending = importBtn.onclick();
      await Promise.resolve(); // allow pickFile to resolve and enter await file.text()
      disp();
      dText.resolve(JSON.stringify({format: "waffle-adaptive-habits", version: 1}));
      await pending;
      assert.equal(importAfterDispose, 0, "Disposed dialog does not call importHabits after file.text() resolves");
      assert.equal(staleStatus.textContent, "initial status");
    }

    // 11e. Clear All confirmation dialog resolving after dispose() does NOT clear or mutate DOM/status
    {
      const dConfirm = defer();
      globalThis.WaffleShell = {dialog: () => ({done: dConfirm.promise})};
      staleContainer.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      const clearAllBtn = staleContainer.querySelectorAll("button")[1];
      const pending = clearAllBtn.onclick();
      disp();
      dConfirm.resolve("Clear All Learned Data");
      await pending;
      assert.equal(clearAfterDispose, 0, "Disposed dialog does not clear data after confirmation resolves");
      assert.equal(staleStatus.textContent, "initial status");
      delete globalThis.WaffleShell;
    }

    // 11f. Burst of 1,000 synchronous onChange events coalesces into exactly 1 refresh (and 0 if disposed first)
    {
      let describeCalls = 0;
      const burstListeners = new Set();
      globalThis.WaffleAdaptive = {
        PREF_DEFAULTS: { ...AdaptivePrefs.DEFAULTS },
        describe: () => { describeCalls++; return { timing: ["Samples: " + describeCalls], transitions: [], suppression: [], naming: [], frecency: [], domains: [] }; },
        onChange: fn => { burstListeners.add(fn); return () => burstListeners.delete(fn); }
      };
      staleContainer.replaceChildren();
      const disp = AdaptivePrefs.renderPage(staleContainer, P);
      assert.equal(describeCalls, 1, "Initial render calls describe once");
      for (let i = 0; i < 1000; i++) for (const fn of [...burstListeners]) fn({ type: "timing" });
      assert.equal(describeCalls, 1, "Synchronous burst does not rebuild DOM inline");
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(describeCalls, 2, "1,000 synchronous onChange events coalesce into exactly 1 microtask refresh");

      // Burst followed by immediate dispose performs 0 extra refreshes
      for (let i = 0; i < 100; i++) for (const fn of [...burstListeners]) fn({ type: "timing" });
      disp();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(describeCalls, 2, "Queued microtask refresh aborts cleanly after dispose");
    }

    delete globalThis.WaffleIO;
    globalThis.WaffleAdaptive = prevAdaptive;
  }
}

globalThis.__testDone = testUI().then(() => console.log("Adaptive preferences UI passed"));
globalThis.__testDone.catch(err => {
  console.error(err);
  if (typeof process !== "undefined") process.exitCode = 1;
});
