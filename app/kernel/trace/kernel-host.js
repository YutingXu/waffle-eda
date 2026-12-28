"use strict";
// Level-0 kernel service registry (app/kernel/trace/kernel-host.js).
//
// Lets upper layers (shell, packages) provide optional services to kernel modules without
// any kernel module naming a shell or package global directly:
//   WaffleKernelHost.provide(name, service)   register (or null/undefined to clear); returns previous
//   WaffleKernelHost.get(name)                current service or null
//   WaffleKernelHost.version(name)            monotonic integer bumped whenever the slot changes
//   WaffleKernelHost.when(name, fn, key?)     invoke fn(service) when non-null (deduped by key); returns off()
//   WaffleKernelHost.activeEditor()           current editor host ("editor" slot)
//   WaffleKernelHost.pref(key, fallback)      read preference ("prefs" slot)
//   WaffleKernelHost.setPref(key, value)      write preference ("prefs" slot)
//   WaffleKernelHost.resetPrefs(keys)         reset preferences ("prefs" slot)
//   WaffleKernelHost.onPref(key, fn)          watch preference across "prefs" slot upgrades; returns off()
//   WaffleKernelHost.t(key, fallback, args)   translate string ("i18n" slot) with English fallback
//   WaffleKernelHost.performance()            active performance recorder ("performance" slot) or null
globalThis.WaffleKernelHost = (() => {
  const G = globalThis;
  const slots = new Map();
  const versions = new Map();
  const watchers = new Map(); // name -> Set<{fn, key}>

  function emit(name, service) {
    const list = watchers.get(name);
    if (!list || service == null) return;
    for (const entry of [...list]) {
      try { entry.fn(service); }
      catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
  }

  function provide(name, service) {
    const prev = slots.has(name) ? slots.get(name) : null;
    const next = service ?? null;
    if (next === null) slots.delete(name);
    else slots.set(name, next);
    if (next !== prev) versions.set(name, (versions.get(name) || 0) + 1);
    if (next !== null) emit(name, next);
    return prev;
  }

  const get = name => (slots.has(name) ? slots.get(name) : null);
  const version = name => versions.get(name) || 0;

  function when(name, fn, key) {
    if (typeof fn !== "function") return () => {};
    let list = watchers.get(name);
    if (!list) { list = new Set(); watchers.set(name, list); }
    if (key != null) {
      for (const existing of list) if (existing.key === key) list.delete(existing);
    }
    const entry = {fn, key: key ?? null};
    list.add(entry);
    const cur = get(name);
    if (cur !== null) {
      try { fn(cur); }
      catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
    return () => {
      list.delete(entry);
      if (!list.size) watchers.delete(name);
    };
  }

  const activeEditor = () => get("editor");

  function pref(key, fallback) {
    const P = get("prefs");
    if (!P || typeof P.get !== "function") return fallback;
    try {
      const v = P.get(key, fallback);
      return v === undefined ? fallback : v;
    } catch { /* silent: probe (prefs store unavailable) */ return fallback; }
  }

  function setPref(key, value) {
    const P = get("prefs");
    if (!P || typeof P.set !== "function") return undefined;
    try { return P.set(key, value); }
    catch { /* silent: probe (prefs store unavailable) */ return undefined; }
  }

  function resetPrefs(keys) {
    const P = get("prefs");
    if (!P || typeof P.reset !== "function") return undefined;
    try { return P.reset(keys); }
    catch { /* silent: probe (prefs store unavailable) */ return undefined; }
  }

  function onPref(key, fn, watchKey) {
    if (typeof fn !== "function") return () => {};
    let unsub = null;
    const stopWatch = when("prefs", P => {
      if (typeof unsub === "function") { try { unsub(); } catch { /* silent: best-effort-cleanup */ } unsub = null; }
      if (typeof P?.on === "function") {
        const off = P.on(key, fn);
        if (typeof off === "function") unsub = off;
      }
    }, watchKey);
    return () => {
      stopWatch();
      if (typeof unsub === "function") { try { unsub(); } catch { /* silent: best-effort-cleanup */ } unsub = null; }
    };
  }

  const definedTables = [];
  function define(table) {
    if (table && typeof table === "object") {
      definedTables.push(table);
      get("i18n")?.define?.(table);
    }
    return (key, args) => t(key, table?.[key], args);
  }
  when("i18n", I => {
    if (typeof I.define === "function") for (const table of definedTables) I.define(table);
  }, "kernel-host-i18n-tables");

  function t(key, fallback, args) {
    const I = get("i18n");
    if (I && typeof I.t === "function") {
      const out = I.t(key, args);
      if (out !== key || fallback === undefined) return out;
    }
    const base = fallback !== undefined ? String(fallback) : String(key);
    return args ? base.replace(/\{(\w+)\}/g, (s, n) => args[n] ?? s) : base;
  }

  function performance() {
    const p = get("performance");
    return typeof p === "function" ? p() : p;
  }

  return Object.freeze({provide, get, version, when, activeEditor, pref, setPref, resetPrefs, onPref, define, t, performance});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleKernelHost;
