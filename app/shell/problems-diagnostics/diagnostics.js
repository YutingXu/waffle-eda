"use strict";
// Persist only bounded editor failure counts, and the record of the background services' failures (WaffleFaults), for the
// current and previous six UTC days. No text of a project is in either.
// Node and JavaScriptCore unit tests load the source directly. The browser loads the recorder on demand.
if (typeof require === "function" && typeof module === "object") require("./performance-diagnostics.js");
globalThis.WaffleDiagnostics = (() => {
  const G = globalThis, MAX = 32, DAY = 86400000, KEY = "atrium-diagnostics-counts-v2";
  const RESET_KEY = "atrium-diagnostics-clear-v2", LEGACY_KEY = "atrium-diagnostics-v1", UNDATED_KEY = "atrium-diagnostics-counts-v1";
  const emptyCounts = {javascriptErrors: 0, unhandledRejections: 0, scriptLoadFailures: 0, autosaveFailures: 0};
  const legacyKinds = new Map([["error", "javascriptErrors"], ["rejection", "unhandledRejections"],
    ["script-load", "scriptLoadFailures"], ["autosave", "autosaveFailures"]]);
  const autosaveKinds = new Set(["serialize", "large", "error", "quota"]);
  let observed = new WeakSet();
  const now = () => G.performance?.now?.() ?? Date.now();
  const utcDay = () => Math.floor(Date.now() / DAY);
  const within = (day, today) => Number.isInteger(day) && day >= today - 6 && day <= today;
  let lastNotice = -Infinity, lastHandledError = -Infinity;
  // The record is the kernel's once WaffleFaults is loaded (follow); until then, what was kept of it.
  let faults = null, kept = [], faultHandler = null;
  const services = () => faults ? faults.record() : kept;
  const keep = rows => { if (faults) faults.recall(rows); else kept = rows; };
  let days = new Map(), generation = 0, lastRaw = null, legacyScanned = false, legacyRemoved = false, clearPending = false;

  function parse(raw, limit) {
    try {
      if (typeof raw === "string" && raw.length <= limit) return JSON.parse(raw);
    } catch { /* invalid saved diagnostics */ }
  }
  function resetVersion(store) {
    const value = Number(store.getItem(RESET_KEY));
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  // One service failure as it is kept: codes and numbers, whatever a saved row holds.
  function serviceRow({service, kind, attempt, outcome, revision, time} = {}) {
    const code = value => typeof value === "string" && /^[\w .-]{1,40}$/.test(value) ? value : "unknown", whole = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    return Object.freeze({service: code(service), kind: code(kind), attempt: whole(attempt), outcome: code(outcome), revision: whole(revision), time: whole(time)});
  }
  function save(store, previous = lastRaw) {
    if (!store) return;
    const raw = JSON.stringify({generation, days: [...days], services: services().map(serviceRow)});
    if (raw === previous) { lastRaw = raw; return; }
    try {
      // Even if a sibling clears after this check, it can reject the stale generation.
      if (resetVersion(store) !== generation) return;
      store.setItem(KEY, raw);
      lastRaw = raw;
    } catch { /* bounded in-memory fallback */ }
  }
  function add(day, field) {
    const row = days.get(day) ?? {};
    const value = row[field] ?? 0;
    if (value >= MAX) return false;
    row[field] = value + 1;
    days.set(day, row);
    return true;
  }
  function sync(today) {
    for (const day of days.keys()) if (!within(day, today)) days.delete(day);
    const recent = row => within(Math.floor(row.time / DAY), today);
    if (!services().every(recent)) keep(services().filter(recent));
    try {
      const store = G.localStorage;
      if (!store) return null;
      let current = resetVersion(store);
      const raw = store.getItem(KEY);
      if (clearPending) {
        current = current === Number.MAX_SAFE_INTEGER ? 1 : current + 1;
        store.setItem(RESET_KEY, String(current));
        clearPending = false;
        legacyScanned = true;
        generation = current;
        lastRaw = null;
      } else if (generation !== current || lastRaw !== raw) {
        generation = current;
        lastRaw = null;
        days = new Map();
        const saved = parse(raw, 16384), rows = saved?.generation === current && Array.isArray(saved.services) ? saved.services : [];
        keep(rows.map(row => serviceRow(row ?? {})).filter(recent));
        if (saved?.generation === current && Array.isArray(saved.days)) for (const entry of saved.days.slice(-7)) {
          if (!Array.isArray(entry) || !within(entry[0], today)) continue;
          const row = {};
          for (const field of Object.keys(emptyCounts)) {
            const value = entry[1]?.[field];
            if (Number.isInteger(value) && value > 0 && value <= MAX) row[field] = value;
          }
          if (Object.keys(row).length) days.set(entry[0], row);
        }
      }
      if (!legacyScanned) {
        if (raw == null && generation === 0) {
          const old = parse(store.getItem(LEGACY_KEY), 16384);
          if (Array.isArray(old)) for (const row of old.slice(-MAX)) {
            const field = legacyKinds.get(row?.kind);
            if (!field || !Number.isSafeInteger(row.at) || row.at < 0) continue;
            const day = Math.floor(row.at / DAY);
            if (within(day, today)) add(day, field);
          }
        }
        legacyScanned = true;
      }
      if (!legacyRemoved) {
        try {
          store.removeItem(LEGACY_KEY);
          store.removeItem(UNDATED_KEY);
          legacyRemoved = true;
        } catch { /* retry removal on the next access */ }
      }
      if (raw != null || days.size || services().length) save(store, raw);
      return store;
    } catch { return null; }
  }
  function increment(field) {
    const day = utcDay(), store = sync(day);
    if (add(day, field)) save(store);
  }
  function clearFailures() {
    days.clear();
    keep([]);
    observed = new WeakSet();
    lastNotice = lastHandledError = -Infinity;
    legacyRemoved = false;
    clearPending = true;
    sync(utcDay());
  }
  function failures() {
    sync(utcDay());
    const totals = {...emptyCounts};
    for (const row of days.values()) for (const field of Object.keys(emptyCounts)) {
      totals[field] = Math.min(MAX, totals[field] + (row[field] ?? 0));
    }
    return totals;
  }
  function say(text) {
    try { G.WaffleNavHost?.info?.(text); }
    catch { /* the editor may be starting */ }
  }
  function notify(at = now()) {
    if (at - lastNotice < 30000) return;
    lastNotice = at;
    say("Internal error. See Help › Troubleshooting › Crash diagnostics.");
  }
  // An error marked quiet is an expected refusal: a command that lets one through is answered with its reason.
  function refusal(error) {
    if (error?.quiet) say(error.message);
    return !!error?.quiet;
  }
  function noteError(error, handled = false) {
    if (refusal(error)) return;
    if (error && (typeof error === "object" || typeof error === "function")) {
      if (observed.has(error)) return;
      observed.add(error);
    }
    const at = now();
    if (handled) lastHandledError = at;
    increment("javascriptErrors");
    notify(at);
  }
  const failed = error => noteError(error, true);
  G.addEventListener?.("error", event => {
    if (event.target?.localName === "script") increment("scriptLoadFailures");
    else if (event.error != null) noteError(event.error);
    // On file:// the browser can mute an uncaught exception before dispatching its ErrorEvent.
    else if (typeof G.ErrorEvent === "function" && event instanceof G.ErrorEvent &&
             !event.message.startsWith("ResizeObserver loop") && now() - lastHandledError >= 1000) noteError();
  }, true);
  G.addEventListener?.("unhandledrejection", event => {
    try { if (event.reason?.cancelled === true || event.reason?.name === "AbortError" || refusal(event.reason)) return; }
    catch { /* a thrown object can have a getter */ }
    increment("unhandledRejections");
    notify();
  });

  return Object.freeze({
    get performance() { return G.WafflePerformanceDiagnostics?.performance ?? null; },
    get startPerformance() { return G.WafflePerformanceDiagnostics?.startPerformance; },
    performanceSnapshot(options) {
      return G.WafflePerformanceDiagnostics?.performanceSnapshot(options) ?? {version: 1, recording: false, rows: []};
    },
    get durationBucket() { return G.WafflePerformanceDiagnostics?.durationBucket; },
    get countBucket() { return G.WafflePerformanceDiagnostics?.countBucket; },
    failures,
    clearFailures,
    failed,
    say,
    onFault(fn) { faultHandler = fn; if (faults?.failed().length) faultHandler?.(); },
    autosaveFailure(kind) { if (autosaveKinds.has(kind)) increment("autosaveFailures"); },
    services() { sync(utcDay()); return services().map(serviceRow); },
    /** The record of WaffleFaults goes on from what was kept of it, and is kept with each failure. */
    follow(record) {
      if (faults === record) return;
      const store = sync(utcDay()), before = kept, now = record.record();
      faults = record; keep([...before, ...now]);
      if (now.length) save(store);
      if (record.failed().length) faultHandler?.();
      record.on(({row, stopped}) => {
        if (stopped) faultHandler?.();
        if (!row) return;
        const store = sync(utcDay());   // (it may have read what another window kept, without this one)
        if (!services().includes(row)) keep([...services(), row]);
        save(store);
      });
    }
  });
})();
