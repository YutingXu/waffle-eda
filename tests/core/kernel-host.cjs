"use strict";
// WaffleKernelHost (app/kernel/trace/kernel-host.js): Level-0 service registry allowing
// shell and package layers to provide optional services without upward layer imports.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh kernel-host).
const assert = require("node:assert/strict");
require("../../app/kernel/trace/kernel-host.js");
const H = globalThis.WaffleKernelHost;

// ---- provide / get / version ---------------------------------------------------------
{
  const slot = "test.slot";
  assert.equal(H.get(slot), null);
  assert.equal(H.version(slot), 0);

  const a = {id: "a"}, b = {id: "b"};
  assert.equal(H.provide(slot, a), null);
  assert.equal(H.get(slot), a);
  assert.equal(H.version(slot), 1);

  // Providing the same reference again does not bump version.
  assert.equal(H.provide(slot, a), a);
  assert.equal(H.version(slot), 1);

  // Replacing bumps version and returns previous.
  assert.equal(H.provide(slot, b), a);
  assert.equal(H.get(slot), b);
  assert.equal(H.version(slot), 2);

  // Clearing with null / undefined deletes the slot and bumps version once.
  assert.equal(H.provide(slot, null), b);
  assert.equal(H.get(slot), null);
  assert.equal(H.version(slot), 3);
  assert.equal(H.provide(slot, undefined), null);
  assert.equal(H.version(slot), 3);
}

// ---- when(): immediate, late, keyed dedupe, never fires on null, error isolation -----
{
  const slot = "test.when";
  const seen = [];
  const off = H.when(slot, svc => seen.push(svc.v));
  assert.deepEqual(seen, [], "absent slot does not fire");

  H.provide(slot, {v: 1});
  assert.deepEqual(seen, [1]);

  // Clearing never invokes watchers with null.
  H.provide(slot, null);
  assert.deepEqual(seen, [1]);

  // Late watcher fires immediately when slot is populated.
  H.provide(slot, {v: 2});
  const late = [];
  const offLate = H.when(slot, svc => late.push(svc.v));
  assert.deepEqual(late, [2]);

  // Keyed watcher replaces prior watcher with the same key.
  const keyed = [];
  H.when(slot, svc => keyed.push("first:" + svc.v), "k1");
  H.when(slot, svc => keyed.push("second:" + svc.v), "k1");
  H.provide(slot, {v: 3});
  assert.deepEqual(keyed, ["first:2", "second:2", "second:3"]);

  // Throwing watcher does not break sibling watchers.
  const savedError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const afterThrow = [];
    const offBad = H.when(slot, () => { throw new Error("watcher boom"); });
    const offGood = H.when(slot, svc => afterThrow.push(svc.v));
    H.provide(slot, {v: 4});
    assert.deepEqual(afterThrow, [3, 4]);
    assert.ok(logged.length >= 2);
    offBad();
    offGood();
  } finally {
    console.error = savedError;
  }

  off();
  offLate();
  H.provide(slot, null);
}

// ---- activeEditor / pref / setPref / resetPrefs / onPref across upgrade --------------
{
  const prevEditor = H.provide("editor", {id: "ed1"});
  assert.deepEqual(H.activeEditor(), {id: "ed1"});
  H.provide("editor", prevEditor);

  const prevPrefs = H.get("prefs");
  try {
    H.provide("prefs", null);
    assert.equal(H.pref("k", "fb"), "fb");
    assert.equal(H.setPref("k", 1), undefined);
    assert.equal(H.resetPrefs(["k"]), undefined);

    // Stage 1: minimal WafflePref (no .on())
    const store = new Map([["mode", "auto"]]);
    const minimal = {
      get: (k, fb) => (store.has(k) ? store.get(k) : fb),
      set: (k, v) => { store.set(k, v); return v; }
    };
    H.provide("prefs", minimal);
    assert.equal(H.pref("mode", "off"), "auto");
    assert.equal(H.pref("missing", "fb"), "fb");
    H.setPref("mode", "always");
    assert.equal(H.pref("mode"), "always");

    const changes = [];
    const offPref = H.onPref("mode", ev => changes.push(ev), "test-pref-watch");

    // Stage 2: upgrade to full WafflePrefs (with .on() and .reset())
    const listeners = new Map();
    const unsubs = [];
    const full = {
      get: (k, fb) => (store.has(k) ? store.get(k) : fb),
      set: (k, v) => {
        store.set(k, v);
        for (const fn of listeners.get(k) || []) fn({key: k, value: v});
        return v;
      },
      reset: keys => { for (const k of keys) store.delete(k); },
      on: (k, fn) => {
        if (!listeners.has(k)) listeners.set(k, new Set());
        listeners.get(k).add(fn);
        return () => { unsubs.push(k); listeners.get(k)?.delete(fn); };
      }
    };
    H.provide("prefs", full);
    full.set("mode", "off");
    assert.deepEqual(changes, [{key: "mode", value: "off"}]);

    H.resetPrefs(["mode"]);
    assert.equal(H.pref("mode", "auto"), "auto");

    offPref();
    assert.deepEqual(unsubs, ["mode"]);
    full.set("mode", "always");
    assert.equal(changes.length, 1, "unsubscribed onPref stops firing");
  } finally {
    H.provide("prefs", prevPrefs);
  }
}

// ---- define() / t() English fallback + late i18n replay ------------------------------
{
  const prevI18n = H.provide("i18n", null);
  try {
    const tf = H.define({"kh.test.hello": "Hello {name}"});
    assert.equal(tf("kh.test.hello", {name: "Ada"}), "Hello Ada");
    assert.equal(H.t("kh.test.direct", "Count: {n}", {n: 3}), "Count: 3");
    assert.equal(H.t("kh.test.unknown"), "kh.test.unknown");

    // Late i18n registration receives replayed defined tables.
    const dict = {};
    const lateI18n = {
      define(tbl) { Object.assign(dict, tbl); },
      t(k, args) {
        if (!(k in dict)) return k;
        return dict[k].replace(/\{(\w+)\}/g, (s, n) => args?.[n] ?? s);
      }
    };
    H.provide("i18n", lateI18n);
    assert.equal(dict["kh.test.hello"], "Hello {name}");
    assert.equal(tf("kh.test.hello", {name: "Grace"}), "Hello Grace");
    // Unknown key in i18n still uses explicit fallback when passed to H.t().
    assert.equal(H.t("kh.test.not.in.dict", "Fallback {x}", {x: 7}), "Fallback 7");
  } finally {
    H.provide("i18n", prevI18n);
  }
}

// ---- performance(): getter thunk vs direct recorder object ---------------------------
{
  const prevPerf = H.provide("performance", null);
  try {
    assert.equal(H.performance(), null);
    let active = null;
    H.provide("performance", () => active);
    assert.equal(H.performance(), null);
    const rec = {begin: () => ({end() {}})};
    active = rec;
    assert.equal(H.performance(), rec);
    active = null;
    assert.equal(H.performance(), null);

    // Direct mock object also works.
    H.provide("performance", rec);
    assert.equal(H.performance(), rec);

    // Getter returning undefined normalizes to null.
    H.provide("performance", () => undefined);
    assert.equal(H.performance(), null);
  } finally {
    H.provide("performance", prevPerf);
  }
}

// ---- double off(), same-ref no-op, re-entrant provide(), unsubscribe during emit -----
{
  const slot = "test.edge";
  // Double-calling off() must not delete a newer watcher set created for the same slot.
  const off1 = H.when(slot, () => {});
  off1();
  const seen = [];
  const off2 = H.when(slot, s => seen.push(s.v));
  off1(); // idempotent repeat
  const v1 = {v: 1};
  H.provide(slot, v1);
  assert.deepEqual(seen, [1], "double off() keeps newer watcher alive");

  // Same-reference provide() is a no-op and does not re-emit.
  H.provide(slot, v1);
  assert.deepEqual(seen, [1], "same-ref provide() does not re-emit");
  off2();

  // Unsubscribing a sibling during emit prevents the sibling from running.
  const order = [];
  let offB = () => {};
  const offA = H.when(slot, s => { order.push("A:" + s.v); offB(); });
  offB = H.when(slot, s => order.push("B:" + s.v));
  order.length = 0;
  H.provide(slot, {v: 2});
  assert.deepEqual(order, ["A:2"], "unsubscribed sibling does not run");
  offA();

  // Re-entrant provide() inside a watcher does not deliver stale values afterwards.
  const delivered = [];
  let triggered = false;
  const offR1 = H.when(slot, s => {
    if (!triggered && s.v === 3) { triggered = true; H.provide(slot, {v: 4}); }
  });
  const offR2 = H.when(slot, s => delivered.push(s.v));
  delivered.length = 0;
  H.provide(slot, {v: 3});
  assert.deepEqual(delivered, [4], "re-entrant provide delivers only latest value");
  offR1(); offR2();
  H.provide(slot, null);
}

// ---- onPref(): unsubscribes on clear (null) and on keyed replacement -----------------
{
  const prevPrefs = H.get("prefs");
  try {
    let activeListeners = 0;
    const listeners = new Set();
    const store = {
      get: () => "auto",
      on: (_k, fn) => {
        activeListeners++;
        listeners.add(fn);
        return () => { activeListeners--; listeners.delete(fn); };
      }
    };
    H.provide("prefs", store);
    const seen = [];
    const off1 = H.onPref("k", e => seen.push("first:" + e.value), "watch-k");
    assert.equal(activeListeners, 1);

    // Keyed replacement tears down prior P.on() subscription.
    const off2 = H.onPref("k", e => seen.push("second:" + e.value), "watch-k");
    assert.equal(activeListeners, 1, "keyed replacement unsubscribes previous listener");
    for (const fn of [...listeners]) fn({key: "k", value: "x"});
    assert.deepEqual(seen, ["second:x"]);

    // Clearing prefs slot tears down active P.on() subscription.
    H.provide("prefs", null);
    assert.equal(activeListeners, 0, "clearing prefs unsubscribes active onPref listeners");
    off1(); off2();
  } finally {
    H.provide("prefs", prevPrefs);
  }
}

// ---- define()/t() prototype-key safety & idempotent re-execution ---------------------
{
  const prevI18n = H.provide("i18n", null);
  try {
    const tf = H.define({"kh.proto.ok": "Val {x} {toString}"});
    assert.equal(tf("constructor"), "constructor");
    assert.equal(tf("kh.proto.ok", {x: 0}), "Val 0 {toString}", "0 interpolates and prototype props do not");
  } finally {
    H.provide("i18n", prevI18n);
  }
  const before = globalThis.WaffleKernelHost;
  const hostPath = require.resolve("../../app/kernel/trace/kernel-host.js");
  delete require.cache[hostPath];
  require(hostPath);
  assert.equal(globalThis.WaffleKernelHost, before, "re-loading kernel-host.js is idempotent");
}

// ---- WafflePower DOM-less setMode before prefs + WaffleUndoStore followed() downgrade -
{
  const prevPrefs = H.provide("prefs", null);
  try {
    require("../../app/shell/loader-workers/power.js");
    const P = globalThis.WafflePower;
    P.setMode("always");
    assert.equal(P.mode(), "always");
    const backing = new Map();
    const prefs = {
      get: (k, fb) => (backing.has(k) ? backing.get(k) : fb),
      set: (k, v) => { backing.set(k, v); return v; },
      on: () => () => {}
    };
    H.provide("prefs", prefs);
    assert.equal(backing.get("general.efficiency"), "always", "pending setMode flushes when prefs arrives");
    assert.equal(P.mode(), "always");
    P.setMode("auto");
    H.provide("prefs", null);
  } finally {
    H.provide("prefs", prevPrefs);
  }
}

// ---- WaffleJournal.onPathReplay hook exception isolation -----------------------------
{
  require("../../app/kernel/transactions/undo-store.js");
  const J = globalThis.WaffleJournal, U = globalThis.WaffleUndoStore;
  const savedError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  const offBad = J.onPathReplay("test-bad", () => { throw new Error("hook boom"); });
  const goodHits = [];
  const offGood = J.onPathReplay("test-good", (_doc, path) => goodHits.push(path));
  try {
    const doc = {id: "b1", kind: "pcb", items: [{id: "v1", kind: "via", x: 1, y: 2}], stackup: {version: 1}};
    const proj = {name: "Isolate", library: [], documents: [doc]};
    U.reset();
    const history = [], future = [];
    const mark = U.mark(proj);
    doc.items[0].x = 5;
    U.checkpoint(history, future, mark);
    J.record(proj);
    assert.ok(U.jump(history, future, U.mark(proj), -1), "undo completes despite throwing replay hook");
    assert.equal(J.root().documents[0].items[0].x, 1);
    assert.equal(future.length, 1, "redo step preserved");
    assert.ok(goodHits.length >= 2, "sibling hook still runs on commit and undo");
    assert.ok(logged.length >= 2, "hook error logged");
  } finally {
    offBad(); offGood();
    U.reset();
    console.error = savedError;
  }
}

console.log("PASS kernel-host");
