"use strict";
// Level-0 kernel service registry (app/kernel/trace/kernel-host.js).
//
// Lets upper layers (shell, packages) provide optional services to kernel modules without
// any kernel module naming a shell or package global directly:
//   WaffleKernelHost.provide(name, service)      register (or null/undefined to clear); returns previous
//   WaffleKernelHost.get(name)                   current service or null
//   WaffleKernelHost.version(name)               monotonic integer bumped whenever the slot changes
//   WaffleKernelHost.when(name, fn, key?)        invoke fn(service) when non-null (deduped by key); returns off()
//   WaffleKernelHost.activeEditor()              current editor host ("editor" slot)
//   WaffleKernelHost.collab()                    active collaboration policy service ("collab" slot) or null
//   WaffleKernelHost.pref(key, fallback)         read preference ("prefs" slot)
//   WaffleKernelHost.setPref(key, value)         write preference ("prefs" slot)
//   WaffleKernelHost.resetPrefs(keys)            reset preferences ("prefs" slot)
//   WaffleKernelHost.onPref(key, fn, watchKey?)  watch preference across "prefs" upgrades/clears; returns off()
//   WaffleKernelHost.define(table)               register English i18n strings (replayed to late "i18n")
//   WaffleKernelHost.t(key, fallback, args)      translate string ("i18n" slot) with English fallback
//   WaffleKernelHost.performance()               active performance recorder ("performance" slot) or null
globalThis.WaffleKernelHost ||= (() => {
  const G = globalThis;
  const slots = new Map();
  const versions = new Map();
  const watchers = new Map(); // name -> Set<{fn, key}>
  const prefWatchers = new Set(); // Set<{key, fn, watchKey, unsub}>

  const version = name => versions.get(name) || 0;
  const get = name => (slots.has(name) ? slots.get(name) : null);

  function unbindPref(w) {
    if (typeof w.unsub === "function") {
      const off = w.unsub;
      w.unsub = null;
      try { off(); } catch { /* silent: best-effort-cleanup */ }
    }
  }

  function bindPref(w, P) {
    unbindPref(w);
    if (P && typeof P.on === "function") {
      try {
        const off = P.on(w.key, w.fn);
        if (typeof off === "function") w.unsub = off;
      } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
  }

  function emit(name, service) {
    const list = watchers.get(name);
    if (!list || service == null) return;
    const v = version(name);
    for (const entry of [...list]) {
      if (version(name) !== v) return;
      if (!list.has(entry)) continue;
      try { entry.fn(service); }
      catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
  }

  function provide(name, service) {
    const prev = slots.has(name) ? slots.get(name) : null;
    const next = service ?? null;
    if (next === prev) return prev;
    if (next === null) slots.delete(name);
    else slots.set(name, next);
    versions.set(name, (versions.get(name) || 0) + 1);
    if (name === "prefs") {
      const v = version("prefs");
      for (const w of [...prefWatchers]) {
        if (version("prefs") !== v) break;
        if (!prefWatchers.has(w)) continue;
        if (next === null) unbindPref(w);
        else bindPref(w, next);
      }
    }
    if (next !== null) emit(name, next);
    return prev;
  }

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
      if (!list.delete(entry)) return;
      if (!list.size && watchers.get(name) === list) watchers.delete(name);
    };
  }

  const activeEditor = () => get("editor");
  const collab = () => get("collab");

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
    if (watchKey != null) {
      for (const existing of prefWatchers) {
        if (existing.watchKey === watchKey) {
          unbindPref(existing);
          prefWatchers.delete(existing);
        }
      }
    }
    const w = {key, fn, watchKey: watchKey ?? null, unsub: null};
    prefWatchers.add(w);
    const cur = get("prefs");
    if (cur !== null) bindPref(w, cur);
    return () => {
      if (!prefWatchers.delete(w)) return;
      unbindPref(w);
    };
  }

  const defined = Object.create(null);
  let hasDefined = false;
  function define(table) {
    if (table && typeof table === "object") {
      const fresh = {};
      let added = false;
      for (const k of Object.keys(table)) {
        if (!(k in defined)) {
          defined[k] = table[k];
          fresh[k] = table[k];
          added = true;
          hasDefined = true;
        }
      }
      if (added) get("i18n")?.define?.(fresh);
    }
    return (key, args) => t(key, table && Object.hasOwn(table, key) ? table[key] : undefined, args);
  }
  when("i18n", I => {
    if (hasDefined && typeof I.define === "function") I.define({...defined});
  }, "kernel-host-i18n-tables");

  function t(key, fallback, args) {
    const I = get("i18n");
    if (I && typeof I.t === "function") {
      const out = I.t(key, args);
      if (out !== key || fallback === undefined) return out;
    }
    const base = fallback !== undefined ? String(fallback) : String(key);
    return args ? base.replace(/\{(\w+)\}/g, (s, n) => (Object.hasOwn(args, n) && args[n] !== undefined ? args[n] : s)) : base;
  }

  function performance() {
    const p = get("performance");
    return (typeof p === "function" ? p() : p) ?? null;
  }

  return Object.freeze({provide, get, version, when, activeEditor, collab, pref, setPref, resetPrefs, onPref, define, t, performance});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleKernelHost;
