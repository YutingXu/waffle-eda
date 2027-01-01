"use strict";
// Level-0 kernel service registry & shared pure utilities (app/kernel/trace/kernel-host.js).
globalThis.WaffleKernelHost ||= (() => {
  const G = globalThis;
  const slots = new Map(), versions = new Map(), watchers = new Map(), prefWatchers = new Set();
  const version = name => versions.get(name) || 0;
  const get = name => (slots.has(name) ? slots.get(name) : null);

  function unbindPref(w) {
    if (typeof w.unsub !== "function") return;
    const off = w.unsub; w.unsub = null;
    try { off(); } catch { /* silent: best-effort-cleanup */ }
  }
  function bindPref(w, P) {
    unbindPref(w);
    if (P && typeof P.on === "function") {
      try { const off = P.on(w.key, w.fn); if (typeof off === "function") w.unsub = off; }
      catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
  }
  function emit(name, service) {
    const list = watchers.get(name);
    if (!list || service == null) return;
    const v = version(name);
    for (const entry of [...list]) {
      if (version(name) !== v) return;
      if (!list.has(entry)) continue;
      try { entry.fn(service); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
  }
  function provide(name, service) {
    const prev = slots.has(name) ? slots.get(name) : null, next = service ?? null;
    if (next === prev) return prev;
    if (next === null) slots.delete(name); else slots.set(name, next);
    versions.set(name, (versions.get(name) || 0) + 1);
    if (name === "prefs") {
      const v = version("prefs");
      for (const w of [...prefWatchers]) {
        if (version("prefs") !== v) break;
        if (!prefWatchers.has(w)) continue;
        if (next === null) unbindPref(w); else bindPref(w, next);
      }
    }
    if (next !== null) emit(name, next);
    return prev;
  }
  function when(name, fn, key) {
    if (typeof fn !== "function") return () => {};
    let list = watchers.get(name);
    if (!list) watchers.set(name, list = new Set());
    if (key != null) for (const existing of list) if (existing.key === key) list.delete(existing);
    const entry = {fn, key: key ?? null};
    list.add(entry);
    const cur = get(name);
    if (cur !== null) try { fn(cur); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    return () => { if (list.delete(entry) && !list.size && watchers.get(name) === list) watchers.delete(name); };
  }
  const activeEditor = () => get("editor");
  const collab = () => get("collab");
  function pref(key, fallback) {
    const P = get("prefs");
    if (!P || typeof P.get !== "function") return fallback;
    try { const v = P.get(key, fallback); return v === undefined ? fallback : v; }
    catch { /* silent: probe (prefs store unavailable) */ return fallback; }
  }
  function setPref(key, value) {
    const P = get("prefs");
    if (!P || typeof P.set !== "function") return undefined;
    try { return P.set(key, value); } catch { /* silent: probe (prefs store unavailable) */ return undefined; }
  }
  function resetPrefs(keys) {
    const P = get("prefs");
    if (!P || typeof P.reset !== "function") return undefined;
    try { return P.reset(keys); } catch { /* silent: probe (prefs store unavailable) */ return undefined; }
  }
  function onPref(key, fn, watchKey) {
    if (typeof fn !== "function") return () => {};
    if (watchKey != null) for (const e of prefWatchers) if (e.watchKey === watchKey) { unbindPref(e); prefWatchers.delete(e); }
    const w = {key, fn, watchKey: watchKey ?? null, unsub: null};
    prefWatchers.add(w);
    const cur = get("prefs");
    if (cur !== null) bindPref(w, cur);
    return () => { if (prefWatchers.delete(w)) unbindPref(w); };
  }

  const defined = Object.create(null);
  let hasDefined = false;
  function define(table) {
    if (table && typeof table === "object") {
      const fresh = {};
      let added = false;
      for (const k of Object.keys(table)) if (!(k in defined)) { defined[k] = fresh[k] = table[k]; added = hasDefined = true; }
      if (added) get("i18n")?.define?.(fresh);
    }
    return (key, args) => t(key, table && Object.hasOwn(table, key) ? table[key] : undefined, args);
  }
  when("i18n", I => { if (hasDefined && typeof I.define === "function") I.define({...defined}); }, "kernel-host-i18n-tables");
  function t(key, fallback, args) {
    const I = get("i18n");
    if (I && typeof I.t === "function") { const out = I.t(key, args); if (out !== key || fallback === undefined) return out; }
    const base = fallback !== undefined ? String(fallback) : String(key);
    return args ? base.replace(/\{(\w+)\}/g, (s, n) => (Object.hasOwn(args, n) && args[n] !== undefined ? args[n] : s)) : base;
  }
  function performance() { const p = get("performance"); return (typeof p === "function" ? p() : p) ?? null; }

  // Shared Level-0 pure helpers (used across kernel levels 1–7).
  const forbidden = new Set(["__proto__", "prototype", "constructor"]);
  const FORBIDDEN_KEYS = Object.freeze({has: key => forbidden.has(key)});
  const isPlain = val => val !== null && typeof val === "object" && !Array.isArray(val);
  const isPlainProto = val => { if (!isPlain(val)) return false; const proto = Object.getPrototypeOf(val); return proto === Object.prototype || proto === null; };
  function clone(val, kept) {
    if (val === null || typeof val !== "object") return val;
    const out = Array.isArray(val) ? [] : {};
    kept?.push(val, out);
    if (Array.isArray(val)) for (const el of val) out.push(el === undefined ? null : clone(el, kept));
    else for (const k of Object.keys(val)) if (val[k] !== undefined) {
      const next = clone(val[k], kept);
      if (k === "__proto__") Object.defineProperty(out, k, {value: next, writable: true, enumerable: true, configurable: true});
      else out[k] = next;
    }
    return out;
  }
  let enc = null;
  const utf8Encode = s => (enc ||= new TextEncoder()).encode(s);

  return Object.freeze({provide, get, version, when, activeEditor, collab, pref, setPref, resetPrefs, onPref, define, t, performance,
    FORBIDDEN_KEYS, isPlain, isPlainProto, clone, utf8Encode});
})();
if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleKernelHost;
