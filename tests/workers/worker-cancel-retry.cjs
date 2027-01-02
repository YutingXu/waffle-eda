"use strict";
// Regression tests for dropped worker cancellations in nets-table.js and navigator-panel.js (#226/#237 pattern):
// When WaffleDesignWorker or WaffleLiveSchematic cancels an in-flight job with AbortError without a caller abort,
// both panels must restart the still-current request with a bounded retry cap.
const assert = require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/i18n.js");
const {createMiniDOM} = require("../library/support/mini-dom.cjs");

const dom = createMiniDOM();
const {doc: document} = dom;
const propertiesRoot = document.createElement("div");
propertiesRoot.id = "properties";
const navigatorRoot = document.createElement("div");
navigatorRoot.id = "navigator";
document.body.append(propertiesRoot, navigatorRoot);
globalThis.document = document;
globalThis.Option = dom.Option;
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
  icon: () => document.createElement("svg"), rowHeight: h => h,
  paletteInstance: () => "inst-1",
  setChecked() {},
  shortcutTitle() {},
  shortcutBadge() {},
  ready() {}
};
let scrolledTo = -1;
globalThis.WaffleWindowedTable = () => ({
  refresh() {},
  scrollTo(i) { scrolledTo = i; },
  rows: () => [],
  rowHeight: () => 22
});
let summaryFn = () => [], classColoursFn = () => ({}), colorsFn = () => ({});
globalThis.WaffleNetsPanel = {
  PALETTE: ["#e00"],
  summary: (...a) => summaryFn(...a),
  filterRows: rows => rows,
  classColours: (...a) => classColoursFn(...a),
  colors: (...a) => colorsFn(...a),
  owner: d => d,
  override: () => false,
  setOverride() {},
  ensureSchematicProject: () => null
};
let crossProbeNets = [];
globalThis.WaffleCounterparts = {
  netsOf: () => crossProbeNets,
  compiledNetMembers: net => new Map([["s1", new Map([["inst-1", {doc: schDoc, instance: "inst-1", ids: new Set(["w1"]), pins: [], net}]])]])
};

const abortError = () => Object.assign(Error("The design request was cancelled."), {name: "AbortError"});
const flush = () => new Promise(r => setTimeout(r, 15));

const schDoc = {id: "s1", kind: "schematic", name: "Sheet 1", items: []};
const project = {id: "p1", name: "Demo", documents: [schDoc], library: []};
let revision = 1, highlighted = "", dragState = null;
const infos = [];
const actions = new Map();
const host = {
  doc: () => schDoc,
  docById: id => id === schDoc.id ? schDoc : null,
  project: () => project,
  defs: () => new Map(),
  revision: () => revision,
  drag: () => dragState,
  highlight: () => highlighted,
  setHighlight(name) { highlighted = name; },
  selection: () => [],
  units: () => "mm",
  canvas: () => ({focus() {}}), focusMoved: () => false,
  info: msg => infos.push(msg),
  on() {},
  registerAction(id, fn) { actions.set(id, fn); },
  panes: () => []
};

let workerPlan = [];
let workerCalls = [];
globalThis.WaffleDesignWorker = {
  run(_host, op, args, opts) {
    workerCalls.push({op, args, signal: opts?.signal});
    const step = workerPlan.shift();
    return typeof step === "function" ? step(opts) : Promise.resolve(step);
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

require("../../app/packages/connectivity/nets-table.js");
require("../../app/packages/editor-tools/navigator-panel.js");
WaffleNavigatorPanel.attach(host);

require("../support/async-suite.cjs")(async () => {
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

  // ---- 1b. WaffleNetsTable withCompiledRow (runCompiled): retries AbortError, caps retries, and reports real errors ----
  const netsTableEl = propertiesRoot.querySelector("table.nets-table");
  const triggerHighlight = () => {
    netsTableEl.dispatchEvent({type: "keydown", key: "ArrowDown"});
    netsTableEl.dispatchEvent({type: "keydown", key: "Enter"});
  };
  liveCalls = 0;
  highlighted = "";
  infos.length = 0;
  livePlan = [
    () => Promise.reject(abortError()),
    {hierarchy: {nets: [{name: "VCC", pins: []}]}}
  ];
  triggerHighlight();
  await flush();
  assert.equal(liveCalls, 2, "nets-table runCompiled retries WaffleLiveSchematic AbortError");
  assert.equal(highlighted, "VCC", "highlight applies after runCompiled retry succeeds");
  assert.deepEqual(infos, ["Net VCC highlighted · 3 nodes"]);

  liveCalls = 0;
  infos.length = 0;
  livePlan = Array.from({length: 5}, () => () => Promise.reject(abortError()));
  triggerHighlight();
  await flush();
  assert.equal(liveCalls, 4, "nets-table runCompiled caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);

  liveCalls = 0;
  infos.length = 0;
  livePlan = [() => Promise.reject(Error("compile failed"))];
  triggerHighlight();
  await flush();
  assert.equal(liveCalls, 1, "nets-table runCompiled does not retry non-AbortError");
  assert.deepEqual(infos, ["compile failed"]);

  // ---- 2. WaffleNetsTable: caller-initiated abort (panel closed) does NOT retry ----
  WaffleNetsTable.toggle(host, false);
  workerCalls = [];
  workerPlan = [
    opts => new Promise((_res, rej) => {
      opts.signal.addEventListener("abort", () => rej(abortError()), {once: true});
    })
  ];
  WaffleNetsTable.toggle(host, true);
  assert.equal(workerCalls.length, 1);
  WaffleNetsTable.toggle(host, false);
  await flush();
  assert.equal(workerCalls.length, 1, "nets-table does not retry after caller aborted by closing panel");

  // ---- 3. WaffleNetsTable: repeated worker AbortErrors stop at bounded retry cap ----
  workerCalls = [];
  infos.length = 0;
  workerPlan = Array.from({length: 5}, () => () => Promise.reject(abortError()));
  WaffleNetsTable.toggle(host, true);
  await flush();
  assert.equal(workerCalls.length, 4, "nets-table caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);
  WaffleNetsTable.toggle(host, false);

  // ---- 3b. WaffleNetsTable: drag in progress suppresses worker retry ----
  workerCalls = [];
  infos.length = 0;
  workerPlan = [
    () => { dragState = {before: true}; return Promise.reject(abortError()); },
    {rows: [{name: "VCC", cls: "Power", nodes: 3}], total: 1, classes: ["Power"]}
  ];
  WaffleNetsTable.toggle(host, true);
  await flush();
  assert.equal(workerCalls.length, 1, "nets-table does not retry while dragging");
  dragState = null;
  WaffleNetsTable.toggle(host, false);

  // ---- 3c. WaffleNetsTable: Colour by class on a PCB waits for boardRead when the table is still empty ----
  {
    const pcbDoc = {id: "b1", kind: "pcb", name: "Board 1", items: []};
    const origDoc = host.doc;
    let conn = null, resolveRead, edits = 0;
    host.doc = () => pcbDoc;
    host.connections = () => conn;
    host.readConnections = () => new Promise(r => { resolveRead = r; });
    host.edit = fn => { edits++; fn(); };
    summaryFn = () => [{name: "VCC", cls: "Power", nodes: 2}];
    classColoursFn = list => list.some(r => r.cls) ? {VCC: "#e00"} : {};
    colorsFn = d => d.netColors || {};
    infos.length = 0;
    WaffleNetsTable.toggle(host, true);
    assert.deepEqual(WaffleNetsTable.rows(), [], "table is empty while board connectivity is reading");
    const byClassBtn = propertiesRoot.querySelectorAll("button").find(b => b.textContent === "Colour by class");
    assert.ok(byClassBtn, "Colour by class button exists");
    byClassBtn.onclick();
    assert.deepEqual(infos, [], "does not falsely report no net classes before boardRead settles");
    conn = {nets: [{name: "VCC"}], airwires: [], shorts: []};
    resolveRead(conn);
    await flush();
    assert.equal(edits, 1, "applies class colours once boardRead settles");
    assert.deepEqual(pcbDoc.netColors, {VCC: "#e00"});
    assert.deepEqual(infos, ["Coloured 1 net by class"]);
    WaffleNetsTable.toggle(host, false);
    host.doc = origDoc; summaryFn = () => []; classColoursFn = () => ({}); colorsFn = () => ({});
  }

  // ---- 4. WaffleNavigatorPanel: worker-initiated AbortError retries and populates rows ----
  workerCalls = [];
  infos.length = 0;
  const navView = {
    rows: [
      {type: "group", group: "sheets", label: "Sheets", depth: 0, count: 1, id: "g:sheets", open: true},
      {type: "sheet", docId: "s1", label: "Sheet 1", depth: 1, id: "s:s1", detail: "Sheet"},
      {type: "net", name: "VCC", label: "VCC", depth: 1, id: "n:VCC", compiledNet: true, detail: "0 pins"}
    ],
    rowCount: 3, start: 0, active: 0, activeId: "g:sheets",
    matches: 2, firstMatch: 1, components: 2, nets: 1, total: 3
  };
  workerPlan = [
    () => Promise.reject(abortError()),
    navView
  ];
  WaffleNavigatorPanel.toggle(true);
  await flush();
  assert.equal(workerCalls.length, 2, "navigator-panel restarts after worker-initiated AbortError");
  assert.deepEqual(WaffleNavigatorPanel.rows().map(r => r.label), ["Sheets", "Sheet 1", "VCC"]);
  assert.deepEqual(infos, ["Navigator: 2 components, 1 net"], "opening announcement fires after retry succeeds");

  // ---- 4b. WaffleNavigatorPanel probe (runProbe): retries AbortError, caps retries, and reports real errors ----
  const netRowEl = navigatorRoot.querySelector('.navp-row[data-index="2"]');
  assert.ok(netRowEl, "navigator renders the compiled net row");
  liveCalls = 0;
  highlighted = "";
  infos.length = 0;
  livePlan = [
    () => Promise.reject(abortError()),
    {hierarchy: {nets: [{name: "VCC", pins: []}]}}
  ];
  netRowEl.click();
  await flush();
  assert.equal(liveCalls, 2, "navigator-panel runProbe retries WaffleLiveSchematic AbortError");
  assert.equal(highlighted, "VCC", "probe highlights the compiled net after retry succeeds");
  assert.deepEqual(infos, ["Navigator: net VCC · 0 pins"]);

  liveCalls = 0;
  infos.length = 0;
  livePlan = Array.from({length: 5}, () => () => Promise.reject(abortError()));
  netRowEl.click();
  await flush();
  assert.equal(liveCalls, 4, "navigator-panel runProbe caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);

  liveCalls = 0;
  infos.length = 0;
  livePlan = [() => Promise.reject(Error("probe failed"))];
  netRowEl.click();
  await flush();
  assert.equal(liveCalls, 1, "navigator-panel runProbe does not retry non-AbortError");
  assert.deepEqual(infos, ["probe failed"]);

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
  workerPlan = Array.from({length: 5}, () => () => Promise.reject(abortError()));
  WaffleNavigatorPanel.toggle(true);
  await flush();
  assert.equal(workerCalls.length, 4, "navigator-panel caps AbortError retries at 3 (1 initial + 3 retries)");
  assert.deepEqual(infos, []);
  WaffleNavigatorPanel.toggle(false);

  // ---- 7. WaffleNetsTable: net-properties action reveals context-menu net, else selection net, else highlight ----
  WaffleNetsTable.attach(host);
  assert.equal(typeof actions.get("net-properties"), "function", "nets-table registers net-properties action");
  const prevMenu = globalThis.WaffleContextMenu;
  try {
    // 7a. Context-menu net takes precedence over selection and highlight.
    globalThis.WaffleContextMenu = {net: h => h === host ? "CLK" : ""};
    crossProbeNets = ["VCC"];
    highlighted = "GND";
    scrolledTo = -1;
    const rowsA = {rows: [{name: "CLK", cls: "", nodes: 2}, {name: "GND", cls: "", nodes: 4}, {name: "VCC", cls: "", nodes: 3}], total: 3, classes: []};
    workerPlan = [rowsA, rowsA];
    WaffleNetsTable.toggle(host, false);
    actions.get("net-properties")();
    await flush();
    assert.equal(WaffleNetsTable.isOpen(), true, "net-properties opens Nets panel");
    assert.equal(scrolledTo, 0, "context-menu net CLK (row 0) is revealed and selected");

    // 7b. Without context menu, falls back to selection net (WaffleCrossProbe.netsOf) and then highlight.
    delete globalThis.WaffleContextMenu;
    scrolledTo = -1;
    WaffleNetsTable.toggle(host, false);
    const rowsB = {rows: [{name: "GND", cls: "", nodes: 4}, {name: "VCC", cls: "", nodes: 3}], total: 2, classes: []};
    workerPlan = [rowsB, rowsB];
    actions.get("net-properties")();
    await flush();
    assert.equal(WaffleNetsTable.isOpen(), true, "net-properties opens Nets panel without context menu");
    assert.equal(scrolledTo, 1, "selection net VCC (row 1) is revealed");

    crossProbeNets = [];
    scrolledTo = -1;
    WaffleNetsTable.toggle(host, false);
    const rowsC = {rows: [{name: "GND", cls: "", nodes: 4}], total: 1, classes: []};
    workerPlan = [rowsC, rowsC];
    actions.get("net-properties")();
    await flush();
    assert.equal(WaffleNetsTable.isOpen(), true);
    assert.equal(scrolledTo, 0, "highlighted net GND (row 0) is revealed");
    WaffleNetsTable.toggle(host, false);
  } finally {
    if (prevMenu !== undefined) globalThis.WaffleContextMenu = prevMenu; else delete globalThis.WaffleContextMenu;
    crossProbeNets = [];
  }

  console.log("PASS worker-cancel-retry: nets-table and navigator-panel retry worker and live-schematic AbortErrors with bounds");
});
