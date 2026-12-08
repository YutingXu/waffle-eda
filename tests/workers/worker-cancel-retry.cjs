"use strict";
// Regression tests for dropped worker cancellations in nets-table.js and navigator-panel.js (#226/#237 pattern):
// When WaffleDesignWorker cancels an in-flight job with AbortError because the journal advanced without an
// editor revision/change event (signal.aborted === false), both panels must restart the still-current request.
const assert = require("node:assert/strict");

function makeElement(tag) {
  const attrs = new Map(), classes = new Set(), children = [], listeners = new Map();
  let text = "";
  const el = {
    tagName: tag.toUpperCase(),
    id: "",
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    value: "",
    tabIndex: 0,
    clientWidth: 320,
    clientHeight: 300,
    scrollTop: 0,
    children,
    get childElementCount() { return children.length; },
    get firstElementChild() { return children[0] || null; },
    get lastElementChild() { return children[children.length - 1] || null; },
    get textContent() { return text; },
    set textContent(v) { text = String(v ?? ""); },
    classList: {
      add(...xs) { for (const x of xs) if (x) classes.add(x); },
      remove(...xs) { for (const x of xs) classes.delete(x); },
      contains(x) { return classes.has(x); },
      toggle(x, on) { const next = on === undefined ? !classes.has(x) : !!on; if (next) classes.add(x); else classes.delete(x); return next; }
    },
    set className(v) { classes.clear(); for (const x of String(v || "").split(/\s+/)) if (x) classes.add(x); },
    get className() { return [...classes].join(" "); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) { for (const n of nodes) if (n != null) { n.parentNode = el; children.push(n); } },
    replaceChildren(...nodes) { children.length = 0; this.append(...nodes); },
    remove() {
      const p = this.parentNode;
      if (!p) return;
      const i = p.children.indexOf(this);
      if (i >= 0) p.children.splice(i, 1);
      this.parentNode = null;
    },
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
    querySelectorAll() { return []; },
    focus() {}
  };
  return el;
}

const propertiesRoot = makeElement("div");
const navigatorRoot = makeElement("div");
const body = makeElement("body");
globalThis.document = {
  body,
  getElementById(id) {
    if (id === "properties") return propertiesRoot;
    if (id === "navigator") return navigatorRoot;
    return null;
  },
  createElement: tag => makeElement(tag)
};
globalThis.Option = function Option(text, value) { return {text, value}; };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.WaffleNavCommon = {
  el(tag, text, cls) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  },
  button(text, fn, cls, title) {
    const b = this.el("button", text, cls);
    b.onclick = fn;
    if (title) b.title = title;
    return b;
  },
  icon: () => makeElement("svg"),
  paletteInstance: () => "inst-1",
  setChecked() {},
  shortcutTitle() {},
  shortcutBadge() {},
  ready() {}
};
globalThis.WaffleWindowedTable = () => ({
  refresh() {},
  scrollTo() {},
  rows: () => [],
  rowHeight: () => 22
});
globalThis.WaffleNetsPanel = {
  PALETTE: ["#e00"],
  summary: () => [],
  filterRows: rows => rows,
  classColours: () => ({}),
  colors: () => ({}),
  override: () => false,
  setOverride() {},
  ensureSchematicProject: () => null
};
globalThis.WaffleCrossProbe = {
  compiledNetMembers: net => new Map([["s1", new Map([["inst-1", {ids: new Set(), pins: [], net}]])]])
};

const abortError = () => Object.assign(Error("The design request was cancelled."), {name: "AbortError"});
const flush = () => new Promise(r => setTimeout(r, 15));

const schDoc = {id: "s1", kind: "schematic", name: "Sheet 1", items: []};
const project = {id: "p1", name: "Demo", documents: [schDoc], library: []};
let revision = 1;
const infos = [];
const host = {
  doc: () => schDoc,
  docById: id => id === schDoc.id ? schDoc : null,
  project: () => project,
  defs: () => new Map(),
  revision: () => revision,
  highlight: () => "",
  setHighlight() {},
  units: () => "mm",
  canvas: () => ({focus() {}}),
  info: msg => infos.push(msg),
  on() {},
  registerAction() {},
  panes: () => []
};

let workerPlan = [];
let workerCalls = [];
globalThis.WaffleDesignWorker = {
  run(_host, op, args, opts) {
    workerCalls.push({op, args, signal: opts?.signal});
    const step = workerPlan.shift();
    if (typeof step === "function") return step(opts);
    return Promise.resolve(step);
  }
};
let liveCalls = 0;
let livePlan = [];
globalThis.WaffleLiveSchematic = {
  peek: () => null,
  request() {
    liveCalls++;
    const step = livePlan.shift();
    return typeof step === "function" ? step() : Promise.resolve(step);
  }
};

require("../../app/shell/navigation/nets-table.js");
require("../../app/shell/navigation/navigator-panel.js");
WaffleNavigatorPanel.attach(host);

globalThis.__testDone = (async () => {
  // ---- 1. WaffleNetsTable: worker-initiated AbortError retries and populates rows ----
  workerCalls = [];
  infos.length = 0;
  workerPlan = [
    () => Promise.reject(abortError()),
    {rows: [{name: "VCC", cls: "Power", nodes: 3}], total: 1, classes: ["Power"]}
  ];
  WaffleNetsTable.toggle(host, true);
  await flush();
  assert.equal(workerCalls.length, 2, "nets-table restarts after worker-initiated AbortError");
  assert.deepEqual(WaffleNetsTable.rows().map(r => r.name), ["VCC"]);
  assert.deepEqual(infos, [], "retried AbortError reports no error toast");

  // ---- 2. WaffleNetsTable: caller-initiated abort (panel closed) does NOT retry ----
  WaffleNetsTable.toggle(host, false);
  workerCalls = [];
  let rejectPending;
  workerPlan = [
    opts => new Promise((_res, rej) => {
      rejectPending = rej;
      opts.signal.addEventListener("abort", () => rej(abortError()), {once: true});
    })
  ];
  WaffleNetsTable.toggle(host, true);
  assert.equal(workerCalls.length, 1);
  WaffleNetsTable.toggle(host, false);
  await flush();
  assert.equal(workerCalls.length, 1, "nets-table does not retry after caller aborted by closing panel");
  void rejectPending;

  // ---- 3. WaffleNetsTable: repeated worker AbortErrors stop at bounded retry cap ----
  workerCalls = [];
  workerPlan = [
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError())
  ];
  WaffleNetsTable.toggle(host, true);
  await flush();
  assert.equal(workerCalls.length, 4, "nets-table caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);
  WaffleNetsTable.toggle(host, false);

  // ---- 4. WaffleNavigatorPanel: worker-initiated AbortError retries and populates rows ----
  workerCalls = [];
  infos.length = 0;
  const navView = {
    rows: [
      {type: "group", group: "sheets", label: "Sheets", depth: 0, count: 1, id: "g:sheets", open: true},
      {type: "sheet", docId: "s1", label: "Sheet 1", depth: 1, id: "s:s1", detail: "Sheet"}
    ],
    rowCount: 2, start: 0, active: 0, activeId: "g:sheets",
    matches: 1, firstMatch: 1, components: 2, nets: 1, total: 3
  };
  workerPlan = [
    () => Promise.reject(abortError()),
    navView
  ];
  WaffleNavigatorPanel.toggle(true);
  await flush();
  assert.equal(workerCalls.length, 2, "navigator-panel restarts after worker-initiated AbortError");
  assert.deepEqual(WaffleNavigatorPanel.rows().map(r => r.label), ["Sheets", "Sheet 1"]);
  assert.deepEqual(infos, ["Navigator: 2 components, 1 nets"], "opening announcement fires after retry succeeds");

  // ---- 5. WaffleNavigatorPanel: caller-initiated abort (panel closed) does NOT retry ----
  WaffleNavigatorPanel.toggle(false);
  workerCalls = [];
  workerPlan = [
    opts => new Promise((_res, rej) => {
      opts.signal.addEventListener("abort", () => rej(abortError()), {once: true});
    })
  ];
  WaffleNavigatorPanel.toggle(true);
  await Promise.resolve();
  assert.equal(workerCalls.length, 1);
  WaffleNavigatorPanel.toggle(false);
  await flush();
  assert.equal(workerCalls.length, 1, "navigator-panel does not retry after caller aborted by closing panel");

  // ---- 6. WaffleNavigatorPanel: repeated worker AbortErrors stop at bounded retry cap ----
  workerCalls = [];
  infos.length = 0;
  workerPlan = [
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError()),
    () => Promise.reject(abortError())
  ];
  WaffleNavigatorPanel.toggle(true);
  await flush();
  assert.equal(workerCalls.length, 4, "navigator-panel caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);
  WaffleNavigatorPanel.toggle(false);

  console.log("PASS worker-cancel-retry: nets-table and navigator-panel retry worker-initiated AbortError with bounds");
})();
