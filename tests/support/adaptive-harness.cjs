"use strict";
const assert = require("node:assert/strict");

const HOST_SLOTS = {
  WafflePrefs: "prefs", WaffleNavHost: "editor", WaffleI18n: "i18n",
  WafflePower: "power", WaffleIdle: "idle", WaffleAdaptive: "adaptive",
};

function makeStorage() {
  const map = new Map();
  let writes = 0;
  return {
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem(k, v) { writes++; map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    writeCount: () => writes,
    _map: map,
  };
}

function withGlobals(overrides, fn) {
  const saved = new Map(), savedSlots = new Map(), host = globalThis.WaffleKernelHost;
  const restore = () => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    if (host) for (const [slot, prev] of savedSlots) host.provide(slot, prev);
  };
  try {
    for (const [k, v] of Object.entries(overrides)) {
      saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
      if (v === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, {value: v, configurable: true, writable: true});
      if (host && HOST_SLOTS[k]) savedSlots.set(HOST_SLOTS[k], host.provide(HOST_SLOTS[k], v ?? null));
    }
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (err) { restore(); throw err; }
}

class FakeEventTarget {
  constructor() { this._listeners = []; }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const obj = typeof opts === "object" && opts !== null;
    this._listeners.push({type, fn, capture, passive: obj ? !!opts.passive : false, once: obj ? !!opts.once : false});
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    for (let i = this._listeners.length - 1; i >= 0; i--) {
      const l = this._listeners[i];
      if (l.type === type && l.fn === fn && l.capture === capture) { this._listeners.splice(i, 1); break; }
    }
  }
  dispatch(type, ev = {}) {
    const event = {type, target: this, ...ev};
    for (const l of [...this._listeners]) {
      if (l.type !== type) continue;
      if (l.once) { const idx = this._listeners.indexOf(l); if (idx >= 0) this._listeners.splice(idx, 1); }
      l.fn(event);
    }
  }
  dispatchEvent(type, ev) {
    if (typeof type === "object" && type) this.dispatch(type.type, type);
    else this.dispatch(type, ev);
  }
  emit(type, ev) { this.dispatch(type, ev); }
  listenerCount() { return this._listeners.length; }
  listeners() { return [...this._listeners]; }
}
const makeEventTarget = () => new FakeEventTarget();

class FakeElement extends FakeEventTarget {
  constructor(tag, doc) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = this.onclick = this.onchange = null;
    this.attrs = new Map();
    this.dataset = {};
    this.className = this.id = this.type = this.title = this.htmlFor = this._text = "";
    this.checked = this.disabled = this.hidden = this._disconnected = false;
    const editClasses = (op, cs) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const c of cs) s[op](c);
      this.className = [...s].join(" ");
    };
    this.classList = {add: (...c) => editClasses("add", c), remove: (...c) => editClasses("delete", c), contains: c => this.hasClass(c)};
  }
  get textContent() {
    return this.children.length ? this.children.map(c => (typeof c === "string" ? c : c.textContent)).join("") : this._text;
  }
  set textContent(v) {
    for (const c of this.children) if (c && typeof c === "object") c.parentNode = null;
    this.children = []; this._text = String(v ?? "");
  }
  get isConnected() {
    if (this._disconnected) return false;
    let p = this; while (p.parentNode) p = p.parentNode;
    return p === this.ownerDocument.body || p === this.ownerDocument.root;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === "object") { n.parentNode = this; this.children.push(n); }
      else if (n != null) this.children.push(String(n));
    }
  }
  replaceChildren(...nodes) { this.textContent = ""; this.append(...nodes); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  toggleAttribute(k, force) {
    const on = force === undefined ? !this.attrs.has(k) : !!force;
    if (on) this.attrs.set(k, ""); else this.attrs.delete(k);
    return on;
  }
  hasClass(cls) { return this.className.split(/\s+/).includes(cls); }
  matches(sel) { return sel === "dialog" ? this.tagName === "DIALOG" : sel.startsWith(".") ? this.hasClass(sel.slice(1)) : this.tagName === sel.toUpperCase(); }
  closest(sel) { for (let p = this; p; p = p.parentNode) if (p.matches(sel)) return p; return null; }
  querySelector(sel) {
    if (sel.startsWith(":scope > ")) return this.children.find(c => c && typeof c === "object" && c.matches(sel.slice(9).trim())) || null;
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const out = [], walk = n => { for (const c of n.children) if (c && typeof c === "object") { if (c.matches(sel)) out.push(c); walk(c); } };
    walk(this); return out;
  }
}

function makeFakeDoc(win) {
  const doc = Object.assign(new FakeEventTarget(), {nodeType: 9, hidden: false, visibilityState: "visible"});
  if (win) doc.defaultView = win;
  doc.createElement = tag => new FakeElement(tag, doc);
  doc.root = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.root.append(doc.body);
  return doc;
}

function makeHostEmitter() {
  const map = new Map();
  return {
    on(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
      return () => map.get(type)?.delete(fn);
    },
    emit(type, detail) { for (const fn of [...(map.get(type) || [])]) fn(detail); },
    listenerCount() { let n = 0; for (const s of map.values()) n += s.size; return n; },
  };
}

function makeClock(startMs = 1000) {
  let t = startMs, seq = 0, armedTotal = 0, maxConcurrent = 0;
  const timers = new Map();
  const setTimeoutFake = (fn, ms = 0, ...args) => {
    const id = ++seq, delay = Math.max(0, Number(ms) || 0);
    armedTotal++;
    timers.set(id, {id, fn: () => fn(...args), due: t + delay, delay});
    if (timers.size > maxConcurrent) maxConcurrent = timers.size;
    return id;
  };
  const advance = deltaMs => {
    const target = t + deltaMs;
    while (true) {
      let next = null;
      for (const e of timers.values()) {
        if (e.due <= target && (!next || e.due < next.due || (e.due === next.due && e.id < next.id))) next = e;
      }
      if (!next) break;
      timers.delete(next.id); t = next.due; next.fn();
    }
    t = target;
  };
  return {
    now: () => t, setNow: v => { t = v; }, tick: ms => { t += ms; },
    setTimeout: setTimeoutFake, clearTimeout: id => { timers.delete(id); }, advance,
    pending: () => [...timers.values()].sort((a, b) => a.due - b.due || a.id - b.id),
    pendingCount: () => timers.size, armedTotal: () => armedTotal, maxConcurrent: () => maxConcurrent,
    lastDelay: () => { let last = null; for (const e of timers.values()) last = e.delay; return last; },
  };
}

function withFakeTimers(startMs = 1000) {
  const origSet = globalThis.setTimeout, origClear = globalThis.clearTimeout, clock = makeClock(startMs);
  globalThis.setTimeout = clock.setTimeout; globalThis.clearTimeout = clock.clearTimeout;
  return {...clock, restore() { globalThis.setTimeout = origSet; globalThis.clearTimeout = origClear; }};
}

function makeMockPower(initialIdle = false) {
  let idle = initialIdle;
  const listeners = new Set();
  const emit = () => { for (const fn of [...listeners]) fn(); };
  return {
    idle: () => idle, visible: () => true, efficient: () => false,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit, setIdle(v) { idle = !!v; emit(); }, setIdleSilent(v) { idle = !!v; },
    listenerCount: () => listeners.size,
  };
}

function makeMockIdle() {
  let seq = 0, scheduled = 0, cancelled = 0;
  const queue = new Map();
  return {
    idle(fn, options) { const id = ++seq; scheduled++; queue.set(id, {id, fn, options}); return id; },
    cancel(id) { if (queue.delete(id)) cancelled++; },
    flush() {
      for (const [id, entry] of [...queue]) { queue.delete(id); entry.fn({didTimeout: false, timeRemaining: () => 50}); }
    },
    pendingCount: () => queue.size,
    stats: () => ({scheduled, cancelled, pending: queue.size}),
  };
}

function makeMockLazy(opts = {}) {
  const loaded = new Set(opts.loaded || []), pending = new Set(opts.pending || []), prefetched = [];
  return {has: n => loaded.has(n), pending: n => pending.has(n), prefetch: l => { prefetched.push([...l]); }, loaded, pendingSet: pending, prefetched};
}

function makeMockHostDocuments(initialDocs = []) {
  const docs = new Set(initialDocs), listeners = new Set();
  const fire = (type, d) => { for (const fn of [...listeners]) fn({type, doc: d, win: d.defaultView}); };
  return {
    onDocument(fn) { listeners.add(fn); for (const d of docs) fn({type: "attach", doc: d, win: d.defaultView}); return () => listeners.delete(fn); },
    attach(d) { docs.add(d); fire("attach", d); },
    detach(d) { docs.delete(d); fire("detach", d); },
    listenerCount: () => listeners.size,
  };
}

function makeMockAdaptive(opts = {}) {
  const enabledDomains = new Set(opts.domains || ["timing", "prewarm", "suppression", "namingPrior", "contextualSearch"]);
  let master = opts.enabled !== false, currentPrior = opts.prior ? {...opts.prior} : {};
  let evalFn = opts.evaluate || (() => ({show: true, dwellMs: 12, suppressed: false, reason: "ok"}));
  const registered = new Map(), suppressionLog = [], evalLog = [], namingObserved = [], frecencyStore = new Map();
  return {
    enabled: d => (master ? (d ? enabledDomains.has(d) : true) : false),
    setEnabled(v) { master = !!v; },
    setDomain(d, v) { if (v) enabledDomains.add(d); else enabledDomains.delete(d); },
    registerDomain(id, spec) { registered.set(id, spec); return () => registered.delete(id); },
    suppression: {
      evaluate(channel, ctxKey, info) { evalLog.push({channel, ctxKey, info}); return evalFn(channel, ctxKey, info); },
      record(channel, ctxKey, outcome) { suppressionLog.push({channel, ctxKey, outcome}); },
    },
    naming: {observe(tokens) { namingObserved.push(JSON.parse(JSON.stringify(tokens))); }, prior: () => ({...currentPrior})},
    frecency: {
      record(ctxKey, key, nowMs = Date.now()) {
        let m = frecencyStore.get(ctxKey);
        if (!m) frecencyStore.set(ctxKey, m = new Map());
        m.set(key, {count: (m.get(key)?.count || 0) + 1, at: nowMs});
      },
      bonus(ctxKey, key, nowMs = Date.now()) {
        const rec = frecencyStore.get(ctxKey)?.get(key);
        if (!rec) return 0;
        return Math.min(40, 14 * Math.log2(1 + rec.count) * Math.pow(0.5, Math.max(0, (nowMs - rec.at) / 864e5) / 7));
      },
    },
    _registered: registered, _suppressionLog: suppressionLog, _evalLog: evalLog,
    _namingObserved: namingObserved, _frecencyStore: frecencyStore,
    _setPrior(p) { currentPrior = p ? {...p} : {}; }, _setEvaluate(fn) { evalFn = fn; },
  };
}

function makePointer(doc, defaultTarget) {
  const send = (type, id, x, y, extra) => doc.dispatch(type, {target: defaultTarget, pointerId: id, pointerType: "mouse", clientX: x, clientY: y, ...extra});
  return {
    down: (id = 1, x = 0, y = 0, extra = {}) => send("pointerdown", id, x, y, {button: 0, ...extra}),
    move: (id = 1, x = 30, y = 0, extra = {}) => send("pointermove", id, x, y, extra),
    up: (id = 1, x = 30, y = 0, extra = {}) => send("pointerup", id, x, y, extra),
    cancel: (id = 1, extra = {}) => doc.dispatch("pointercancel", {target: defaultTarget, pointerId: id, ...extra}),
    drag(clock, {id = 1, x0 = 0, y0 = 0, x1 = 30, y1 = 0, moveMs = 0, pauseMs = 0, end = "up", ...extra} = {}) {
      this.down(id, x0, y0, extra);
      if (moveMs) clock.advance(moveMs);
      this.move(id, x1, y1, extra);
      if (pauseMs) clock.advance(pauseMs);
      if (end === "up") this.up(id, x1, y1, extra);
      else if (end === "cancel") this.cancel(id, extra);
    },
  };
}

function makeSensorEnv(opts = {}) {
  const clock = makeClock(opts.startMs ?? 1000), win = makeEventTarget(), em = makeHostEmitter();
  const doc = Object.assign(makeEventTarget(), {nodeType: 9, hidden: false, visibilityState: "visible", defaultView: win});
  const canvas = {tagName: "CANVAS", id: "main-canvas"};
  const secondaryCanvas = {tagName: "CANVAS", id: opts.secondaryId || "split-canvas"};
  const state = {
    tool: opts.tool ?? "select", docKind: opts.docKind ?? "pcb",
    drag: "drag" in opts ? opts.drag : null,
    panes: [{canvas, active: true}, {canvas: secondaryCanvas, active: false}],
  };
  let panesCalls = 0, canvasCalls = 0, estimateMs = opts.estimateMs ?? 140;
  let prewarmEnabled = opts.prewarmEnabled ?? true, predictions = opts.predictions ?? [];
  const host = {
    canvas: () => { canvasCalls++; return canvas; }, panes: () => { panesCalls++; return state.panes; },
    tool: () => state.tool, doc: () => (state.docKind ? {kind: state.docKind} : null),
    ...(opts.omitHostDrag ? {} : {drag: () => state.drag}),
    ...em,
  };
  const timingRecords = [], transitionRecords = [], suppressionRecords = [], estimateCalls = [], adaptiveListeners = new Set();
  const thresholds = opts.thresholds || null;
  const fakeAdaptive = {
    enabled: f => (f === "prewarm" ? prewarmEnabled : true),
    onChange(fn) { adaptiveListeners.add(fn); return () => adaptiveListeners.delete(fn); },
    timing: {
      estimate(metric, ctx) {
        estimateCalls.push({metric, ctx});
        if (thresholds) return (ctx?.consumer && Object.hasOwn(thresholds, ctx.consumer)) ? thresholds[ctx.consumer] : (ctx?.fallbackMs ?? 140);
        return {ms: estimateMs, key: metric, ctx};
      },
      record(key, ms, ctx) { timingRecords.push({key, ms, ctx}); },
    },
    transitions: {
      record(prev, next) { transitionRecords.push({prev, next}); },
      predict: (st, q) => (typeof predictions === "function" ? predictions(st, q) : predictions),
    },
    suppression: {record(channel, ctx, signal) { suppressionRecords.push({channel, ctx, signal}); }},
  };
  return {
    clock, win, doc, canvas, secondaryCanvas, childCanvas: secondaryCanvas, state, host, fakeAdaptive,
    pointer: makePointer(doc, canvas), timingRecords, transitionRecords, suppressionRecords, estimateCalls,
    setEstimateMs: ms => { estimateMs = ms; }, estimateCount: () => estimateCalls.length,
    panesCalls: () => panesCalls, canvasCalls: () => canvasCalls, resetHostProbeCalls: () => { panesCalls = canvasCalls = 0; },
    emitAdaptiveChange: ev => { for (const fn of [...adaptiveListeners]) fn(ev); },
    adaptiveListenerCount: () => adaptiveListeners.size,
    setPrewarmEnabled: v => { prewarmEnabled = v; }, setPredictions: p => { predictions = p; },
  };
}

function makeTestRunner(label, opts = {}) {
  const list = [];
  const test = (name, fn) => list.push([name, fn]);
  async function run() {
    let passed = 0;
    for (const [name, fn] of list) {
      try {
        await fn(); passed++;
        if (!opts.quiet) console.log((opts.prefix ?? "  ok: ") + name);
      } catch (err) { console.error((opts.failPrefix ?? "  FAIL: ") + name); throw err; }
      finally { if (opts.afterEach) await opts.afterEach(); }
    }
    console.log(opts.summary ? opts.summary(passed) : `${label}: ${passed} tests passed`);
  }
  return {test, run};
}

function utf8Bytes(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1; else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; } else bytes += 3;
  }
  return bytes;
}

function defer() {
  let resolve, reject;
  return {promise: new Promise((res, rej) => { resolve = res; reject = rej; }), resolve, reject};
}

function cloneMsg(v) {
  if (v == null || typeof v !== "object") return v;
  if (ArrayBuffer.isView(v)) return new v.constructor(v);
  if (Array.isArray(v)) return v.map(cloneMsg);
  const out = {};
  for (const k of Object.keys(v)) out[k] = cloneMsg(v[k]);
  return out;
}

const times = (n, fn) => { for (let i = 0; i < n; i++) fn(i); };
const wait = (ms = 2) => new Promise(r => setTimeout(r, ms));
async function until(check, label, maxAttempts = 600) {
  for (let i = 0; i < maxAttempts && !check(); i++) await wait(2);
  assert.ok(check(), label);
}

module.exports = {
  HOST_SLOTS, makeStorage, withGlobals, FakeEventTarget, makeEventTarget, FakeElement, makeFakeDoc,
  makeHostEmitter, makeClock, withFakeTimers, makeMockPower, makeMockIdle, makeMockLazy,
  makeMockHostDocuments, makeMockAdaptive, makePointer, makeSensorEnv, makeTestRunner,
  utf8Bytes, defer, cloneMsg, times, wait, until,
};
