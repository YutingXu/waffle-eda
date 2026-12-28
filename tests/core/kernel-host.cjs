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
  } finally {
    H.provide("performance", prevPerf);
  }
}

console.log("PASS kernel-host");
