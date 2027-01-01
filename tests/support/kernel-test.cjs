"use strict";
// Shared test helpers for tests/core/ suites. Works under Node and macOS JavaScriptCore (scripts/test-jsc.sh).
const assert = require("node:assert/strict"), {appFile, inventoryFrom} = require("./app-source-paths.cjs");
const eq = assert.deepEqual;
function load(...names) {
  if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
  for (const name of names.flat()) require(appFile(name.endsWith(".js") ? name : name + ".js"));
}
function suite(label) {
  let passed = 0;
  const test = (name, fn) => {
    let r;
    try { r = fn(); } catch (e) { e.message = name + ": " + e.message; throw e; }
    if (r && typeof r.then === "function") throw Error(name + ": sync suite() received async test");
    passed++; console.log("ok - " + name);
  };
  return {test, finish: (extra = 0) => console.log("PASS " + label + ": " + (passed + extra) + " passed")};
}
const throwsAll = cases => { for (const [fn, re, msg] of cases) assert.throws(fn, re, msg); };
const eqTable = (fn, rows) => { for (const [args, want, msg] of rows) eq(fn(...args), want, msg); };
function withProps(target, overrides, fn) {
  const saved = Object.keys(overrides).map(k => [k, Object.getOwnPropertyDescriptor(target, k)]);
  const restore = () => { for (const [k, d] of saved) if (d) Object.defineProperty(target, k, d); else delete target[k]; };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete target[k]; else Object.defineProperty(target, k, {value: v, configurable: true, writable: true, enumerable: true});
  }
  let out; try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.finally === "function") return out.finally(restore); restore(); return out;
}
const withGlobals = (overrides, fn) => withProps(globalThis, overrides, fn);
function withSlot(slot, value, fn) {
  const H = globalThis.WaffleKernelHost, prev = H.provide(slot, value); let out;
  try { out = fn(); } catch (e) { H.provide(slot, prev); throw e; }
  if (out && typeof out.finally === "function") return out.finally(() => H.provide(slot, prev)); H.provide(slot, prev); return out;
}
const withFakeLazy = (needFn, modules, fn) => typeof modules === "function"
  ? withGlobals({WaffleLazy: {forContent: () => null, modules: () => [], need: needFn}}, modules)
  : withGlobals({WaffleLazy: {forContent: () => null, modules: () => modules, need: needFn}}, fn);
function withConsole(method, fn) {
  const out = [];
  const r = withGlobals({console: {...console, [method]: (...a) => out.push(a.length === 1 ? a[0] : a)}}, () => fn(out));
  if (r && typeof r.then === "function") throw Error("withConsole() requires a synchronous callback");
  return out;
}
const ASYNC_GLOBALS = ["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "queueMicrotask"];
function withoutAsync(fn) {
  const kept = {}; for (const k of ASYNC_GLOBALS) { kept[k] = globalThis[k]; delete globalThis[k]; }
  const then = Promise.prototype.then; Promise.prototype.then = () => { throw Error("the kernel waits for nothing"); };
  const restore = () => { Promise.prototype.then = then; for (const k of ASYNC_GLOBALS) if (kept[k] !== undefined) globalThis[k] = kept[k]; };
  if (!fn) return restore; try { return fn(); } finally { restore(); }
}
// The suite's own time: it stands still while anything runs, and goes on to the next timer when nothing does. A limit in
// milliseconds then means the same on every machine. The earliest timer runs first, each in a turn of its own.
function withOwnTime(fn) {
  const later = globalThis.setTimeout, timers = new Map();
  let now = Date.now(), serial = 0, asked = false;
  const next = () => { if (asked || !timers.size) return; asked = true; later(run, 0); };
  const run = () => {
    asked = false;
    const [id, first] = [...timers].reduce((a, b) => b[1].at < a[1].at ? b : a, [0, {at: Infinity}]);
    timers.delete(id); next();
    if (first.fn) { now = Math.max(now, first.at); first.fn(); }
  };
  return withProps(Date, {now: () => now}, () => withGlobals({performance: {now: () => now}, clearTimeout: id => { timers.delete(id); },
    setTimeout: (f, ms, ...args) => { timers.set(++serial, {at: now + Math.max(1, ms || 0), fn: () => f(...args)}); next(); return serial; }}, fn));
}
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms)), flush = async (n = 1) => { for (let i = 0; i < n; i++) await null; };
const lcg = s => () => ((s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 4294967296);
const lcg31 = (s, mod = 0x7fffffff) => () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / mod);
const mulberry32 = s => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const clone = v => JSON.parse(JSON.stringify(v)), docOf = (p, k) => p.documents.find(d => d.kind === k), docById = (p, id) => p.documents.find(d => d.id === id);
const itemByRef = (p, d, ref) => (typeof d === "string" ? docOf(p, d) : docById(p, d.id)).items.find(i => i.ref === ref);
const via = (id, x, o = {}) => ({id, kind: "via", x, y: 0, diameter: .6, drill: .3, net: "N", layer: "Multi", ...o});
const track = (id, points, o = {}) => ({id, kind: "track", layer: "Top", width: .2, points, ...o});
const part = (ref, pinNets, o = {}) => ({id: "p-" + ref, kind: "part", ref, def: "d", value: "", x: 0, y: 0, pinNets, ...o});
const ic = (ref, nets, o = {}) => part(ref, Object.fromEntries(nets.map((n, i) => [String(i + 1), n])), o);
const validProject = (name = "Test") => ({format: "atrium", version: 1, name, library: [], documents: [globalThis.Waffle.sheet("schematic", "Root"), globalThis.Waffle.sheet("pcb", "Board")]});
const permHost = (p, permissions, opts = {}) => globalThis.WaffleAPI.headless(p, {extension: {id: opts.extId || "ext", permissions}, ...opts});
const scriptHost = (p, opts = {}) => permHost(p, globalThis.WaffleAPI.SCRIPT_PERMISSIONS, {extId: "script", ...opts});
const propV2 = (project, ops) => ({format: "atrium-ai", version: 2, project, ops}), rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const ringArea2 = pts => { let s = 0; for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
const signedArea = pts => ringArea2(pts) / 2;
function benchBoard(size, polys = [], name = "Pours") {
  const {d, defs} = globalThis.makeWaffleBenchmarkBoard(size), p = globalThis.Waffle.project(name); p.documents = [d]; p.library = [...defs.values()];
  let k = 0; for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 16), "2": "N" + ((k + 1) % 16)}; else if (i.kind !== "track") i.net = "N" + (k % 16); k++; }
  const b = globalThis.Waffle.bounds(d.outline), w = b[2] - b[0], h = b[3] - b[1];
  const rel = (x0, y0, x1, y1) => rect(b[0] + x0 * w, b[1] + y0 * h, b[0] + x1 * w, b[1] + y1 * h);
  polys.forEach(([layer, net, o, extra], j) => d.items.push(globalThis.WafflePolygonPour.make(Array.isArray(o[0]) ? o : rel(...o), {layer, net, pourIndex: j, ...extra})));
  return {p, d, defs};
}
function mockPrefs(initial = [], {withOn = true} = {}) {
  const store = new Map(initial), listeners = new Map(), unsubs = [];
  const prefs = {get: (k, fb) => store.has(k) ? store.get(k) : fb, set: (k, v) => { store.set(k, v); for (const fn of listeners.get(k) || []) fn({key: k, value: v}); return v; },
    ...(withOn && {reset: ks => { for (const k of ks) store.delete(k); },
      on: (k, fn) => { if (!listeners.has(k)) listeners.set(k, new Set()); listeners.get(k).add(fn); return () => { unsubs.push(k); listeners.get(k)?.delete(fn); }; }})};
  return {store, listeners, unsubs, prefs};
}
module.exports = {assert, eq, appFile, inventoryFrom, load, suite, throwsAll, eqTable, withProps, withGlobals, withSlot, withFakeLazy, withConsole, withoutAsync, withOwnTime,
  tick, flush, lcg, lcg31, mulberry32, clone, docOf, docById, itemByRef, via, track, part, ic, validProject, permHost, scriptHost, propV2, rect, ringArea2, signedArea, benchBoard, mockPrefs};
