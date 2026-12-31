"use strict";
// Shared helpers for tests/history/*.cjs. Works under both Node and JavaScriptCore (scripts/test-jsc.sh).
const assert = require("node:assert/strict"), fs = require("node:fs"), {appFile, appFileFrom} = require("./app-source-paths.cjs");
const {ok, equal: eq, notEqual: neq, deepEqual: deq, throws, rejects, match, doesNotMatch} = assert;
const clone = v => JSON.parse(JSON.stringify(v)), json = v => JSON.stringify(v), mutate = (v, fn) => { const c = clone(v); fn(c); return c; };
const clock = () => globalThis.performance?.now?.() ?? Date.now(), med = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const load = (...names) => { for (const n of names.flat()) require(appFile(n.endsWith(".js") ? n : n + ".js")); };
const loadFrom = (base, ...names) => { for (const n of names.flat()) require(appFileFrom(base, n.endsWith(".js") ? n : n + ".js")); };
const loadDiff = (...extra) => load("model", "parts", "sch-objects", "hierarchy", ...extra, "diff");
const evalApp = (...names) => { const vm = require("node:vm"); for (const n of names.flat()) vm.runInThisContext(fs.readFileSync(appFile(n.endsWith(".js") ? n : n + ".js"), "utf8")); };
function loadUndo(initialBudget = 64) {
  let budgetMB = initialBudget; load("kernel-host"); globalThis.WafflePref = {get: (k, d) => k === "history.undoBudgetMB" ? budgetMB : d};
  globalThis.WaffleKernelHost.provide("prefs", globalThis.WafflePref); require(globalThis.UNDO_STORE_PATH || appFile("undo-store.js"));
  return {U: globalThis.WaffleUndoStore, J: globalThis.WaffleJournal, setBudget: v => { budgetMB = v; }, getBudget: () => budgetMB};
}
const lcg = s => k => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % k; };
const lcgFloat = s => n => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor(s / 2147483648 * n); };
const lcgShift = s => n => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
const mulberry = s => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
function shuffleList(list, k, rnd, {forceMove = false} = {}) {
  const at = new Set(); while (at.size < Math.min(k, list.length)) at.add(rnd(list.length));
  const places = [...at].sort((a, b) => a - b), objs = places.map(i => list[i]), moved = [];
  for (let i = objs.length - 1; i > 0; i--) { const j = rnd(i + 1); [objs[i], objs[j]] = [objs[j], objs[i]]; }
  if (forceMove && places.every((i, j) => list[i] === objs[j])) objs.push(objs.shift());
  places.forEach((i, j) => { if (list[i] !== objs[j]) moved.push(objs[j]); list[i] = objs[j]; }); return moved;
}
function saveGlobals(names) {
  const saved = names.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  return () => { for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; };
}
function withVerify(mode, fn) { const prev = globalThis.ATRIUM_UNDO_VERIFY; globalThis.ATRIUM_UNDO_VERIFY = mode; try { return fn(); } finally { globalThis.ATRIUM_UNDO_VERIFY = prev; } }
function countJsonCalls(fn, {parse = false} = {}) {
  const origS = JSON.stringify, origP = JSON.parse; let calls = 0, chars = 0;
  JSON.stringify = function (...a) { const s = origS.apply(JSON, a); calls++; chars += s?.length || 0; return s; };
  if (parse) JSON.parse = function (...a) { calls++; return origP.apply(JSON, a); };
  try { return {calls, chars, result: fn()}; } finally { JSON.stringify = origS; JSON.parse = origP; }
}
function makeBoard(n = 2000, kind = "full") {
  const tr = (i, m) => ({id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % m), points: [[i, 0], [i + 1, 1]]});
  if (kind === "simple") {
    const items = Array.from({length: n}, (_, i) => i % 3 ? tr(i, 9) : {id: "v" + i, kind: "via", x: i, y: 2, diameter: .6, drill: .3, net: "N" + (i % 9)});
    return {name: "Hashes", library: [{id: "d1", name: "R"}], rules: {clearance: .2}, documents: [
      {id: "b", kind: "pcb", name: "Board", grid: .5, items, outline: [[0, 0], [9, 9]], pcbDrawing: {annotations: {}}},
      {id: "s", kind: "schematic", name: "Sheet", items: [{id: "w1", kind: "wire", points: [[0, 0], [1, 0]]}, {id: "l1", kind: "label", text: "A"}]}]};
  }
  const items = Array.from({length: n}, (_, i) => i % 5 ? tr(i, 40) : {id: "p" + i, kind: "part", def: "r", x: i, y: 2, angle: 0, ref: "R" + i, value: "10 kΩ", note: undefined});
  return {format: "atrium", version: 8, name: "Test", library: Array.from({length: 20}, (_, i) => ({id: "d" + i, name: "Def " + i, pins: [{n: 1}, {n: 2}]})),
    documents: [{id: "s1", kind: "schematic", name: "Sheet", items: [{id: "w1", kind: "wire", points: [[0, 0], [1, 0]]}], outline: [[0, 0], [1, 1]]},
      {id: "b1", kind: "pcb", name: "Board", grid: .25, items, outline: [[0, 0], [10, 0], [10, 10]], pcbDrawing: {annotations: {}, pours: [
        {polygon: "g1", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(40000)},
        {polygon: "g2", net: "VCC", layer: "Bottom", bounds: [0, 0, 5, 5], count: 1, data: "B".repeat(400)}]}}],
    extra: {deep: {deeper: [1, 2, {x: null}]}}, layers: ["Top", "Top", "Bottom"], fn() {}, gone: undefined};
}
function makeDenseItems(n = 160) {
  const items = []; let id = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const x = 2.3 * c, y = 1.72 * r, base = {id: "o" + (++id)};
    items.push((r + c) % 12 === 0 ? {...base, kind: "part", def: "std-r", x, y, angle: 0, ref: "R" + id, value: "10 kΩ"}
      : (r + c) % 12 < 3 ? {...base, kind: "via", x, y, diameter: .6, drill: .3, layer: "Multi"}
      : {...base, kind: "track", layer: "Top", width: .22, points: [[x, y], [x + .5, y - .5], [x + 2.15, y - .5]]});
  } return items;
}
function makeEditor(project, {meta = {current: "b1"}, prime = false, hinted = false} = {}) {
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, history = [], future = [];
  U.reset(); const snap = () => U.mark(project, meta); if (prime) { U.mark(project, {}); U.prime(); }
  return {history, future, snap, get project() { return project; }, set project(p) { project = p; J.touch(p); },
    edit(fn, arg) {
      const before = snap(), r = fn(project); if (!hinted && r) project = r;
      U.checkpoint(history, future, before, hinted ? "e" : arg); if (hinted) J.record(project, arg); else J.touch(project);
    },
    derive(fn) { fn(project); J.touch(project); if (hinted) J.sync(); },
    go(n, tip) {
      const here = snap(), t = tip ? U.adopt(history, future, here, tip) : U.jump(history, future, here, n);
      if (!t) return null; project = J.root(); J.touch(project, undefined, true); J.sync(); return t;
    }};
}
function makeHistoryHost(p, h = [], f = []) {
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal; let rev = 0;
  return {h, f, rev: () => rev, project: () => p, docById: k => p.documents.find(d => d.id === k), undoSteps: () => ({history: h, future: f}),
    edit(fn, label, touched) { const m = U.mark(p); fn(); U.checkpoint(h, f, m, label); J.record(p, typeof touched === "function" ? touched() : touched); rev++; return true; }};
}
function roundTrip(e, states, {jumps = 0, rnd, label = ""} = {}) {
  const p = label ? label + ": " : "", n = e.history.length, last = json(e.project);
  while (e.go(-1)) eq(json(e.project), states[e.history.length], p + "undo " + e.history.length); eq(json(e.project), states[0], p + "undo start");
  while (e.go(1)) eq(json(e.project), states[e.history.length], p + "redo " + e.history.length); deq([e.history.length, json(e.project)], [n, last], p + "redo end");
  for (let j = 0; j < jumps; j++) { const to = rnd(n + 1); if (to - e.history.length) e.go(to - e.history.length); eq(json(e.project), states[to], p + "jump " + to); }
}
const cadDesign = rev => require("./native-cad.cjs").nativeCAD("design-diff", rev);
const pcbOf = p => p.documents.find(d => d.kind === "pcb"), schOf = p => p.documents.find(d => d.kind === "schematic"), itemOf = (doc, id) => doc.items.find(i => i.id === id);
const partOf = (p, ref, k = "pcb") => (p.documents ? (k === "pcb" ? pcbOf(p) : schOf(p)) : p).items.find(i => i.kind === "part" && i.ref === ref);
const revRow = (r, id) => r.rows.find(x => (x.next || x.previous).data.id === id), revFields = (r, row) => [...globalThis.WaffleRevisionReview.fields(r, row)];
const findChange = (r, kind, pred = () => true) => r.changes.find(c => c.kind === kind && pred(c)), changeKinds = r => r.changes.map(c => c.kind);
const diffGolden = r => ({total: r.summary.total, bySeverity: r.summary.bySeverity,
  changes: r.changes.map(c => [c.severity, c.kind, c.text].concat(c.match && c.match.by !== "id" ? [c.match.by] : []))});
function denseBoard(n = 160, {id = "pcb-perf", withNets = false} = {}) {
  require("../pcb/dense-board.js"); const {d, defs} = globalThis.makeWaffleBenchmarkBoard(n); if (id) d.id = id;
  if (withNets) { let k = 0; for (const i of d.items) if (i.kind === "part") i.pinNets = {"1": "N" + (k++), "2": "GND"}; }
  const project = globalThis.Waffle.project("Dense", globalThis.WaffleParts.catalogue); project.documents = [d]; return {project, d, defs};
}
function makeReviewProject({name = "Review", withSheet = true, withRooms = false} = {}) {
  const p = globalThis.Waffle.project(name), board = globalThis.Waffle.sheet("pcb", "Board"); board.id = "board-1";
  p.library = [{id: "def-r", name: "R", footprint: {shapes: [], pads: [
    {number: "1", ...(withRooms ? {name: "A"} : {}), x: -1, y: 0, w: .6, h: .6}, {number: "2", x: 1, y: 0, w: .6, h: .6}]}}];
  board.items.push(
    withRooms ? {id: "r1", kind: "part", def: "def-r", ref: "R12", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VDD", "2": "GND"}}
      : {id: "u1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top"},
    ...(withRooms ? [{id: "c1", kind: "part", def: "def-r", ref: "C3", value: "100n", x: 20, y: 10, angle: 0, layer: "Top", pinNets: {}}] : []),
    {id: "t1", kind: "track", layer: "Top", net: "GND", width: .25, points: [[0, 0], [5, 0]]},
    {id: "v1", kind: "via", x: 5, y: 0, diameter: .6, drill: .3, net: "GND", layer: "Multi"});
  if (withRooms) board.rooms = [{id: "room-a", name: "PSU", points: [[0, -5], [30, -5], [30, 20], [0, 20]]}];
  if (withSheet) { const s = globalThis.Waffle.sheet("schematic", "Sheet"); s.id = "sheet-1"; p.documents = [board, s]; } else p.documents = [board]; return p;
}
function makeRecordingDOM() {
  const created = [], violations = [], hide = o => Object.defineProperty(o, "parentElement", {value: null, writable: true, enumerable: false});
  class Text { constructor(t) { Object.assign(this, {tagName: "#text", textContent: String(t), children: [], attributes: {}}); hide(this); } }
  class Node {
    constructor(tag) {
      Object.assign(this, {tagName: String(tag).toUpperCase(), children: [], attributes: {}, dataset: {}, _text: "", hidden: false, style: {setProperty() {}, removeProperty() {}}});
      hide(this); const cls = new Set(), sync = () => { this.className = [...cls].join(" "); };
      this.classList = {add: c => { cls.add(c); sync(); }, remove: c => { cls.delete(c); sync(); },
        toggle: (c, on) => { (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c); sync(); }, contains: c => cls.has(c)}; created.push(this);
    }
    get ownerDocument() { return doc; } get childNodes() { return this.children; } get lastChild() { return this.children.at(-1) || null; }
    set innerHTML(_) { violations.push("innerHTML on " + this.tagName); } get innerHTML() { return ""; }
    set outerHTML(_) { violations.push("outerHTML"); } insertAdjacentHTML() { violations.push("insertAdjacentHTML"); }
    set textContent(v) { this._text = String(v); this.children = []; } get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
    setAttribute(k, v) { this.attributes[k] = String(v); if (/^on/i.test(k) || k === "href" || k === "src") violations.push("attribute " + k); }
    getAttribute(k) { return this.attributes[k] ?? null; } hasAttribute(k) { return Object.hasOwn(this.attributes, k); } removeAttribute(k) { delete this.attributes[k]; }
    append(...n) {
      for (const r of n) {
        const c = typeof r === "string" ? new Text(r) : r;
        if (c.parentElement) c.parentElement.children = c.parentElement.children.filter(x => x !== c);
        c.parentElement = this; this.children.push(c);
      }
    }
    prepend(...n) { const r = this.children; this.children = []; this.append(...n, ...r.filter(c => !n.includes(c))); }
    replaceChildren(...n) { this.children = []; this.append(...n); } before(n) { this.parentElement?.append(n); }
    contains(n) { for (let x = n; x; x = x.parentElement) if (x === this) return true; return false; } closest() { return null; } replaceWith() {}
    matches(sel) {
      const has = c => this.classList.contains(c) || String(this.className || "").split(" ").includes(c);
      return sel.split(",").some(s => /^\.[\w-]+$/.test(s.trim()) && has(s.trim().slice(1)));
    }
    querySelectorAll(sel) { return this.children.flatMap(c => [...(c.matches?.(sel) ? [c] : []), ...(c.querySelectorAll?.(sel) || [])]); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; } addEventListener(t, f) { (this.handlers ||= {})[t] = f; } removeEventListener() {}
    focus() { doc.activeElement = this; } scrollIntoView() {} checkVisibility() { return !this.hidden; } remove() {} showModal() { this.open = true; } close() { this.onclose?.(); }
    add(o) { this.children.push(o); } setPointerCapture() {} getBoundingClientRect() { return {left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600}; }
    get offsetWidth() { return 320; } get offsetHeight() { return 140; } get clientWidth() { return 800; } get clientHeight() { return 600; }
    get offsetLeft() { return 0; } get offsetTop() { return 0; }
  }
  const nav = new Node("aside"), stage = new Node("div"), canvas = new Node("canvas"), status = new Node("span"), body = new Node("body"); stage.append(canvas); body.append(stage, status);
  const doc = {
    createElement: t => { if (/script|iframe|object|embed/i.test(t)) violations.push("createElement " + t); return new Node(t); },
    createElementNS: (_ns, t) => Object.assign(new Node(t), {setAttribute(k, v) {
      this.attributes[k] = String(v); if (/^on/i.test(k) || /href|src/i.test(k) && !/^#i-[\w-]+$/.test(v)) violations.push("attribute " + k); }}),
    createTextNode: t => new Text(t), getElementById: id => id === "navigator" ? nav : id === "status" ? status : null, body, documentElement: new Node("html"),
    activeElement: null, defaultView: {addEventListener() {}, removeEventListener() {}}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => []
  };
  const Option = class { constructor(t, v) { const o = new Node("option"); o.textContent = t; o.value = v; return o; } };
  return {Node, Text, document: doc, Option, nav, stage, canvas, status, created, violations};
}
async function measureAsync(operation, {withHeap = false} = {}) {
  const began = clock(), cpuBefore = process.cpuUsage?.(); let last = began, maxGap = 0, ticks = 0, peakUsed = withHeap ? process.memoryUsage().heapUsed : 0;
  const sample = () => { const now = clock(); maxGap = Math.max(maxGap, now - last); last = now; if (withHeap) peakUsed = Math.max(peakUsed, process.memoryUsage().heapUsed); };
  const timer = setInterval(() => { ++ticks; sample(); }, 1); let value; try { value = await operation(); } finally { clearInterval(timer); sample(); }
  const cpu = cpuBefore ? process.cpuUsage(cpuBefore) : {user: 0, system: 0};
  return {value, stats: {wallMs: last - began, cpuMs: (cpu.user + cpu.system) / 1000, maxGapMs: maxGap, ticks, peakUsed}};
}
module.exports = {
  assert, ok, eq, neq, deq, throws, rejects, match, doesNotMatch, appFile, appFileFrom, clone, json, mutate, clock, med,
  load, loadFrom, loadDiff, evalApp, loadUndo, lcg, lcgFloat, lcgShift, mulberry, shuffleList, saveGlobals, withVerify, countJsonCalls,
  makeBoard, makeDenseItems, makeEditor, makeHistoryHost, roundTrip, cadDesign, pcbOf, schOf, itemOf, partOf,
  revRow, revFields, findChange, changeKinds, diffGolden, denseBoard, makeReviewProject, makeRecordingDOM, measureAsync
};
