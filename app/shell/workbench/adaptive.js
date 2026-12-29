"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Device-local adaptive timing, quiet suppression, tool-transition prewarming, frecency, naming priors, and bounded speculation.
globalThis.WaffleAdaptive = (() => {
  const G = globalThis, Host = G.WaffleKernelHost;
  if (!G.WaffleAdaptiveStats && typeof require === "function") require("../../shared/adaptive/adaptive-stats.js");
  const Stats = G.WaffleAdaptiveStats, plain = Host.isPlain, FORBIDDEN_KEYS = Host.FORBIDDEN_KEYS;

  const PREF_DEFAULTS = Object.freeze({
    "adaptive.enabled": true, "adaptive.timing": true, "adaptive.prewarm": true,
    "adaptive.suppression": true, "adaptive.namingPrior": true, "adaptive.contextualSearch": true
  });
  const TIMING_KEY = "waffle.adaptive.timing.v1", HABITS_KEY = "waffle.adaptive.habits.v1";
  const HABITS_FORMAT = "waffle-adaptive-habits", VERSION = 1;
  const FLUSH_DEBOUNCE_MS = 2000, MAX_STORE_BYTES = 16384, MAX_IMPORT_CHARS = MAX_STORE_BYTES * 4;
  const MAX_HISTOGRAMS = 64, MAX_CONTROLLERS = 32, MAX_SUPP_CHANNELS = 16, MAX_GLOBAL_SPECULATE = 2, MAX_FOREIGN_KEYS = 16;
  const KNOWN_TIMING_KEYS = new Set(["version", "histograms", "controllers", "suppression", "transitions"]);
  const KNOWN_HABITS_KEYS = new Set(["format", "version", "naming", "frecency"]);

  const finite = v => typeof v === "number" && Number.isFinite(v);
  const cleanStr = (s, max) => { if (typeof s !== "string") return ""; const k = s.trim().slice(0, max); return k && !FORBIDDEN_KEYS.has(k) ? k : ""; };
  const removeKey = (storage, k) => { try { storage?.removeItem(k); } catch { /* silent: best-effort-cleanup */ } };
  const getStorage = () => { try { return G.localStorage || null; } catch { /* silent: probe */ return null; } };
  const utf8Bytes = str => {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) n += 1; else if (c < 0x800) n += 2; else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; } else n += 3;
    }
    return n;
  };

  let clock = () => Date.now(), testEnabled = null;
  const readPref = k => { const v = Host.pref(k); return typeof v === "boolean" ? v : (Object.prototype.hasOwnProperty.call(PREF_DEFAULTS, k) ? PREF_DEFAULTS[k] : true); };
  function enabled(domain) {
    if (testEnabled === false || (G.navigator?.webdriver === true && testEnabled !== true) || !readPref("adaptive.enabled")) return false;
    if (typeof domain === "string" && domain.length > 0 && !readPref(domain.startsWith("adaptive.") ? domain : "adaptive." + domain)) return false;
    return true;
  }

  // ------------------------------------------------------------------ timers, listeners & stores
  const timers = new Set(), listeners = new Set(), domains = new Map();
  let flushTimer = null, dirtyTiming = false, dirtyHabits = false;
  let timingStore = null, habitsStore = null, timingReadOnly = false, habitsReadOnly = false;
  let foreignTiming = Object.create(null), foreignHabits = Object.create(null);

  function scheduleTimer(fn, ms) {
    if (typeof setTimeout !== "function") return null;
    let ran = false, id;
    id = setTimeout(() => { ran = true; if (id !== undefined) timers.delete(id); fn(); }, ms);
    if (!ran) timers.add(id);
    return ran ? null : id;
  }
  function cancelFlushTimer() {
    if (flushTimer == null) return;
    timers.delete(flushTimer);
    if (typeof clearTimeout === "function") clearTimeout(flushTimer);
    flushTimer = null;
  }
  const notify = event => { for (const fn of [...listeners]) try { fn(event); } catch (e) { G.console?.error?.(e); } /* silent: best-effort-cleanup */ };
  function extractForeignKeys(parsed, knownSet) {
    const out = Object.create(null);
    let count = 0;
    for (const [k, v] of Object.entries(parsed)) {
      if (count >= MAX_FOREIGN_KEYS) break;
      if (!k || k.length > 64 || FORBIDDEN_KEYS.has(k) || knownSet.has(k) || v === undefined) continue;
      out[k] = v; count++;
    }
    return out;
  }
  const emptyTimingStore = () => ({histograms: new Map(), controllers: new Map(), suppression: new Map(), transitions: Stats.createMarkov()});
  const emptyHabitsStore = () => ({naming: Stats.createNamingPrior(), frecency: Stats.createFrecency()});
  const parseBucketKey = key => { const [metric = "", tool = "", pointerType = ""] = key.split("|"); return {metric, tool, pointerType}; };
  const makeBucketKey = (metric, tool, pointerType) => {
    const m = cleanStr(metric, 48);
    if (!m) return "";
    const t = cleanStr(tool, 32), p = cleanStr(pointerType, 16);
    return !t && !p ? m : m + "|" + t + "|" + p;
  };
  const readStoredJson = key => { try { const raw = getStorage()?.getItem(key); return raw ? JSON.parse(raw) : null; } catch { /* silent: optional-cache */ return null; } };
  function hydrateMap(src, dst, max, keyLen, make, keep) {
    if (!plain(src)) return;
    for (const [k, v] of Object.entries(src)) {
      if (dst.size >= max) break;
      const key = cleanStr(k, keyLen);
      if (!key) continue;
      const item = make(v);
      if (!keep || keep(item)) dst.set(key, item);
    }
  }
  function ensureTiming() {
    if (timingStore) return timingStore;
    const store = emptyTimingStore(), parsed = readStoredJson(TIMING_KEY);
    timingReadOnly = false; foreignTiming = Object.create(null);
    if (plain(parsed) && finite(parsed.version) && parsed.version > VERSION) timingReadOnly = true;
    else if (plain(parsed) && parsed.version === VERSION) {
      hydrateMap(parsed.histograms, store.histograms, MAX_HISTOGRAMS, 100, Stats.createHistogram, h => h.count() > 0 || h.totalWeight() > 0);
      hydrateMap(parsed.controllers, store.controllers, MAX_CONTROLLERS, 48, Stats.createController);
      hydrateMap(parsed.suppression, store.suppression, MAX_SUPP_CHANNELS, 48, Stats.createSuppression);
      if (plain(parsed.transitions)) store.transitions = Stats.createMarkov(parsed.transitions);
      foreignTiming = extractForeignKeys(parsed, KNOWN_TIMING_KEYS);
    }
    return (timingStore = store);
  }
  function ensureHabits() {
    if (habitsStore) return habitsStore;
    const store = emptyHabitsStore(), parsed = readStoredJson(HABITS_KEY);
    habitsReadOnly = false; foreignHabits = Object.create(null);
    if (plain(parsed) && finite(parsed.version) && parsed.version > VERSION) habitsReadOnly = true;
    else if (plain(parsed) && parsed.version === VERSION) {
      if (plain(parsed.naming)) store.naming = Stats.createNamingPrior(parsed.naming);
      if (Array.isArray(parsed.frecency)) store.frecency = Stats.createFrecency(parsed.frecency, clock());
      foreignHabits = extractForeignKeys(parsed, KNOWN_HABITS_KEYS);
    }
    return (habitsStore = store);
  }
  function markDirty(which) {
    if (which === "timing") { if (timingReadOnly) return; dirtyTiming = true; }
    else if (which === "habits") { if (habitsReadOnly) return; dirtyHabits = true; }
    else return;
    if (flushTimer == null) flushTimer = scheduleTimer(() => { flushTimer = null; flush(); }, FLUSH_DEBOUNCE_MS);
  }
  const serializeMap = map => { const o = Object.create(null); for (const [k, v] of map) if (!FORBIDDEN_KEYS.has(k)) o[k] = v.serialize(); return o; };
  const mergeForeign = (out, foreign, known) => { for (const [k, v] of Object.entries(foreign)) if (!known.has(k) && !FORBIDDEN_KEYS.has(k)) out[k] = v; return out; };
  const serializeTiming = s => mergeForeign({version: VERSION, histograms: serializeMap(s.histograms), controllers: serializeMap(s.controllers),
    suppression: serializeMap(s.suppression), transitions: s.transitions.serialize()}, foreignTiming, KNOWN_TIMING_KEYS);
  const serializeHabits = s => mergeForeign({format: HABITS_FORMAT, version: VERSION, naming: s.naming.serialize(),
    frecency: s.frecency.serialize()}, foreignHabits, KNOWN_HABITS_KEYS);
  function dropOldest(map, min) {
    if (map.size <= min) return false;
    const oldest = map.keys().next().value;
    if (oldest === undefined) return false;
    map.delete(oldest); return true;
  }
  function shrinkTiming(store) {
    const fk = Object.keys(foreignTiming);
    if (fk.length) { delete foreignTiming[fk[fk.length - 1]]; return true; }
    if (dropOldest(store.histograms, 4) || dropOldest(store.suppression, 1) || dropOldest(store.controllers, 2)) return true;
    const trans = store.transitions.serialize(), tk = Object.keys(trans);
    if (tk.length > 4) { delete trans[tk[0]]; store.transitions = Stats.createMarkov(trans); return true; }
    return false;
  }
  function shrinkHabits(store) {
    const fk = Object.keys(foreignHabits);
    if (fk.length) { delete foreignHabits[fk[fk.length - 1]]; return true; }
    const arr = store.frecency.serialize();
    if (arr.length > 8) { store.frecency = Stats.createFrecency(arr.slice(Math.max(1, Math.ceil(arr.length * 0.15))), clock()); return true; }
    return false;
  }
  function flushStore(storage, key, buildFn, shrinkFn) {
    try {
      let str = JSON.stringify(buildFn());
      while (utf8Bytes(str) > MAX_STORE_BYTES && shrinkFn()) str = JSON.stringify(buildFn());
      storage.setItem(key, str);
    } catch { /* silent: optional-cache */ }
  }
  function flush() {
    cancelFlushTimer();
    const storage = getStorage();
    if (dirtyTiming) { dirtyTiming = false; if (timingStore && storage && !timingReadOnly) flushStore(storage, TIMING_KEY, () => serializeTiming(timingStore), () => shrinkTiming(timingStore)); }
    if (dirtyHabits) { dirtyHabits = false; if (habitsStore && storage && !habitsReadOnly) flushStore(storage, HABITS_KEY, () => serializeHabits(habitsStore), () => shrinkHabits(habitsStore)); }
  }
  if (typeof G.addEventListener === "function") G.addEventListener("pagehide", () => { cancelAllJobs("pagehide"); flush(); });
  if (G.document && typeof G.document.addEventListener === "function") {
    G.document.addEventListener("visibilitychange", () => { if (G.document?.hidden || G.document?.visibilityState === "hidden") { cancelBackgroundJobs("hidden"); flush(); } });
  }

  // ------------------------------------------------------------------ timing, suppression, transitions, frecency, naming
  function touchLru(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key); else if (map.size >= maxSize) dropOldest(map, maxSize - 1);
    map.set(key, value); return value;
  }
  function mergeHistograms(list) {
    if (list.length === 1) return list[0];
    const bins = new Array(Stats.LogHistogram.BINS).fill(0);
    let total = 0;
    for (const h of list) { const s = h.serialize(); total += s.n; for (let i = 0; i < bins.length; i++) bins[i] += s.b[i]; }
    return Stats.createHistogram({b: bins, n: total});
  }
  function findHistogram(metric, tool, pointerType, minSamples) {
    const store = ensureTiming(), m = cleanStr(metric, 48);
    if (!m) return null;
    const t = cleanStr(tool, 32), p = cleanStr(pointerType, 16), exactKey = makeBucketKey(m, t, p);
    const exact = exactKey ? store.histograms.get(exactKey) : null;
    if (exact && exact.count() >= minSamples) return exact;
    const sameDevice = [], sameTool = [], allMetric = [];
    let devN = 0, toolN = 0, allN = 0;
    for (const [k, h] of store.histograms) {
      const meta = parseBucketKey(k), c = h.count();
      if (meta.metric !== m || (c <= 0 && h.totalWeight() <= 0)) continue;
      allMetric.push(h); allN += c;
      if (p && meta.pointerType === p) { sameDevice.push(h); devN += c; }
      if (t && meta.tool === t) { sameTool.push(h); toolN += c; }
    }
    if (p && devN >= minSamples) return mergeHistograms(sameDevice);
    if (t && toolN >= minSamples) return mergeHistograms(sameTool);
    return allN >= minSamples ? mergeHistograms(allMetric) : null;
  }
  const timing = Object.freeze({
    record(metric, ms, opts) {
      if (!enabled("timing")) return false;
      const o = plain(opts) ? opts : {}, key = makeBucketKey(metric, o.tool, o.pointerType);
      if (!key) return false;
      const store = ensureTiming(), h = store.histograms.get(key) || Stats.createHistogram();
      if (!h.add(ms)) return false;
      touchLru(store.histograms, key, h, MAX_HISTOGRAMS);
      markDirty("timing"); notify({type: "timing", metric: cleanStr(metric, 48)}); return true;
    },
    estimate(metric, opts) {
      const o = plain(opts) ? opts : {}, fallbackMs = finite(o.fallbackMs) ? o.fallbackMs : 150;
      const minSamples = finite(o.minSamples) && o.minSamples > 0 ? o.minSamples : 8;
      if (!enabled("timing")) return fallbackMs;
      let q = Stats.ThresholdController.INIT_Q;
      if (finite(o.quantile)) q = Math.max(0, Math.min(1, o.quantile));
      else if (typeof o.consumer === "string" && o.consumer.trim()) q = ensureTiming().controllers.get(cleanStr(o.consumer, 48))?.quantile() ?? q;
      const h = findHistogram(metric, o.tool, o.pointerType, minSamples), val = h ? h.quantile(q) : null;
      return finite(val) ? Math.round(val) : fallbackMs;
    },
    recordOutcome(consumer, outcome, stats) {
      if (!enabled("timing")) return false;
      const store = ensureTiming(), key = cleanStr(consumer, 48) || "default";
      const ctrl = touchLru(store.controllers, key, store.controllers.get(key) || Stats.createController(), MAX_CONTROLLERS);
      if (!ctrl.record(outcome, stats)) return false;
      markDirty("timing"); notify({type: "outcome", consumer: key, outcome}); return true;
    },
    simulateHitRate(metric, opts) {
      const o = plain(opts) ? opts : {}, h = findHistogram(metric, o.tool, o.pointerType, 1);
      if (!h) return null;
      const threshold = finite(o.thresholdMs) ? o.thresholdMs : h.quantile(finite(o.quantile) ? o.quantile : Stats.ThresholdController.INIT_Q);
      return finite(threshold) ? h.simulateHitRate(threshold) : null;
    },
    buckets() {
      const out = Object.create(null);
      for (const [k, h] of ensureTiming().histograms) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        const meta = parseBucketKey(k), p50 = h.quantile(0.5), p90 = h.quantile(0.9), avg = h.mean();
        out[k] = {metric: meta.metric, tool: meta.tool, pointerType: meta.pointerType, count: h.count(),
          weight: Math.round(h.totalWeight() * 100) / 100, mean: finite(avg) ? Math.round(avg) : null,
          p50: finite(p50) ? Math.round(p50) : null, p90: finite(p90) ? Math.round(p90) : null};
      }
      return out;
    }
  });
  const emptyGate = Stats.createSuppression();
  const suppression = Object.freeze({
    evaluate(channel, ctx, opts) {
      const o = plain(opts) ? opts : {}, baseDwellMs = finite(o.baseDwellMs) && o.baseDwellMs >= 0 ? o.baseDwellMs : 80;
      if (!enabled("suppression")) return {show: true, dwellMs: Math.round(baseDwellMs), suppressed: false, reason: "disabled"};
      return (ensureTiming().suppression.get(cleanStr(channel, 48) || "default") || emptyGate).evaluate(ctx, o);
    },
    record(channel, ctx, outcome) {
      if (!enabled("suppression")) return false;
      const store = ensureTiming(), ch = cleanStr(channel, 48) || "default";
      const gate = store.suppression.get(ch) || Stats.createSuppression();
      if (!gate.record(ctx, outcome)) return false;
      touchLru(store.suppression, ch, gate, MAX_SUPP_CHANNELS);
      markDirty("timing"); notify({type: "suppression", channel: ch, outcome}); return true;
    },
    stats(channel) {
      const store = ensureTiming();
      if (channel !== undefined) { const g = store.suppression.get(cleanStr(channel, 48) || "default"); return g ? g.stats() : Object.create(null); }
      const out = Object.create(null);
      for (const [ch, g] of store.suppression) if (!FORBIDDEN_KEYS.has(ch)) out[ch] = g.stats();
      return out;
    }
  });
  const transitions = Object.freeze({
    record(from, to) { if (!enabled("prewarm") || !ensureTiming().transitions.record(from, to)) return false; markDirty("timing"); notify({type: "transition"}); return true; },
    predict: (from, opts) => (enabled("prewarm") ? ensureTiming().transitions.predict(from, opts) : []),
    top: limit => (enabled("prewarm") ? ensureTiming().transitions.top(limit) : [])
  });
  const frecency = Object.freeze({
    record(context, key, nowMs) { if (!enabled("contextualSearch") || !ensureHabits().frecency.record(context, key, finite(nowMs) ? nowMs : clock())) return false; markDirty("habits"); notify({type: "frecency"}); return true; },
    bonus: (context, key, nowMs) => (enabled("contextualSearch") ? ensureHabits().frecency.bonus(context, key, finite(nowMs) ? nowMs : clock()) : 0),
    isPortableKey: key => Stats.ContextFrecency.isPortableKey(key)
  });
  const naming = Object.freeze({
    observe(effective) { if (!enabled("namingPrior") || !ensureHabits().naming.observe(effective)) return false; markDirty("habits"); notify({type: "naming"}); return true; },
    prior: opts => (enabled("namingPrior") ? ensureHabits().naming.prior(opts) : {rail: null, activeLow: null, pair: null, bus: null, case: null, loneN: null}),
    describe: () => ensureHabits().naming.describe()
  });

  // ------------------------------------------------------------------ speculative scheduler
  const activeJobs = new Map(), channelJobs = new Map(), channelSeq = new Map();
  let nextJobId = 0, powerUnsub = null, clearingJobs = false, cancellingBg = false, speculateDepth = 0, clearEpoch = 0;

  function powerIdle() {
    const P = Host.get("power");
    if (P) return typeof P.idle === "function" ? !!P.idle() : (typeof P.visible === "function" ? !P.visible() : false);
    return !!(G.document?.hidden || G.document?.visibilityState === "hidden");
  }
  function syncPowerListener() {
    let hasBg = false;
    for (const j of activeJobs.values()) if (j.priority !== "immediate") { hasBg = true; break; }
    const P = Host.get("power");
    if (hasBg && !powerUnsub && P && typeof P.onChange === "function") powerUnsub = P.onChange(() => { if (powerIdle()) cancelBackgroundJobs("power-idle"); });
    else if (!hasBg && powerUnsub) { const unsub = powerUnsub; powerUnsub = null; try { unsub(); } catch { /* silent: best-effort-cleanup */ } }
  }
  function cancelBackgroundJobs(reason = "power-idle") {
    const prev = cancellingBg; cancellingBg = true;
    try { for (const j of [...activeJobs.values()]) if (j.priority !== "immediate") j.cancel(reason); } finally { cancellingBg = prev; }
  }
  function cancelAllJobs(reason = "clear") {
    const prev = clearingJobs; clearingJobs = true;
    try {
      let guard = MAX_GLOBAL_SPECULATE * 4 + 4;
      while (activeJobs.size > 0 && guard-- > 0) for (const j of [...activeJobs.values()]) j.cancel(reason);
    } finally { clearingJobs = prev; }
  }
  function cancelSpeculation(channel, reason = "user") {
    const ch = cleanStr(channel, 64), job = ch ? channelJobs.get(ch) : null;
    if (!job) return false;
    job.cancel(typeof reason === "string" && reason ? reason : "user"); return true;
  }
  const skippedHandle = reason => ({skipped: true, reason, startedAt: clock(), cancel() {}, promise: Promise.resolve(null),
    active: () => false, status: () => "cancelled", elapsedMs: () => 0, peek: () => undefined});
  function startSpeculateJob(channel, signature, priority, o) {
    const id = ++nextJobId, startedAt = clock(), myEpoch = clearEpoch;
    const ac = typeof G.AbortController === "function" ? new G.AbortController() : null;
    const signal = ac ? ac.signal : {aborted: false, reason: undefined};
    let state = "pending", finishedAt = null, resolvedValue = undefined, hasResolvedValue = false;
    const detach = () => {
      const removed = activeJobs.delete(id);
      if (channelJobs.get(channel)?.id === id) channelJobs.delete(channel);
      if (removed) syncPowerListener();
    };
    const cancel = (reason = "user") => {
      resolvedValue = undefined; hasResolvedValue = false;
      if (state !== "pending") return;
      const why = typeof reason === "string" && reason ? reason : "user";
      state = "cancelled"; finishedAt = clock(); detach();
      if (ac) { try { ac.abort(why); } catch { /* silent: probe */ try { ac.abort(); } catch { /* silent: best-effort-cleanup */ } } }
      else { signal.aborted = true; signal.reason = why; }
      if (typeof o.onCancel === "function") try { o.onCancel(why); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup
    };
    let promise;
    const handle = {
      channel, signature, startedAt, cancel, get promise() { return promise; },
      active: () => state === "pending", status: () => state,
      elapsedMs: () => Math.max(0, (finishedAt !== null ? finishedAt : clock()) - startedAt),
      peek() { if (!hasResolvedValue || clearEpoch !== myEpoch) { resolvedValue = undefined; hasResolvedValue = false; return undefined; } return resolvedValue; }
    };
    const rec = {id, channel, signature, priority, cancel, isActive: () => state === "pending", handle};
    activeJobs.set(id, rec); channelJobs.set(channel, rec); syncPowerListener();
    let hasSyncErr = false, syncErr = null, rawPromise;
    try { rawPromise = Promise.resolve(o.run(signal)); }
    catch (err) {
      hasSyncErr = true; syncErr = err;
      if (state === "pending") { state = "rejected"; finishedAt = clock(); detach(); }
      rawPromise = Promise.reject(err);
    }
    promise = rawPromise.then(
      val => (state === "pending" ? (state = "resolved", finishedAt = clock(), resolvedValue = val, hasResolvedValue = true, detach(), val) : null),
      err => {
        if (state === "pending") { state = "rejected"; finishedAt = clock(); detach(); throw err; }
        if (hasSyncErr && state === "rejected") throw syncErr;
        return null;
      }
    );
    return handle;
  }
  function speculate(opts) {
    const o = plain(opts) ? opts : {};
    if (!enabled("timing")) return skippedHandle("disabled");
    const priority = o.priority || "normal", isClearing = () => clearingJobs || (priority !== "immediate" && cancellingBg);
    if (isClearing()) return skippedHandle("clearing");
    if (priority !== "immediate" && powerIdle()) return skippedHandle("power-idle");
    if (typeof o.run !== "function") return skippedHandle("invalid");
    const channel = cleanStr(o.channel, 64) || "default", signature = o.signature !== undefined ? o.signature : null;
    const existing = channelJobs.get(channel);
    if (signature != null && existing && existing.isActive() && existing.signature === signature) return existing.handle;
    speculateDepth++;
    try {
      const mySeq = (channelSeq.get(channel) || 0) + 1;
      channelSeq.set(channel, mySeq);
      const ifReplaced = () => (channelSeq.get(channel) !== mySeq ? (channelJobs.get(channel)?.handle || skippedHandle("replaced")) : null);
      channelJobs.get(channel)?.cancel("replaced");
      if (isClearing()) return skippedHandle("clearing");
      let replaced = ifReplaced();
      if (replaced) return replaced;
      let guard = MAX_GLOBAL_SPECULATE + 2;
      while (activeJobs.size >= MAX_GLOBAL_SPECULATE && guard-- > 0) {
        const oldest = activeJobs.values().next().value;
        if (!oldest) break;
        oldest.cancel("evicted");
        if (isClearing()) return skippedHandle("clearing");
      }
      replaced = ifReplaced();
      if (replaced) return replaced;
      return activeJobs.size >= MAX_GLOBAL_SPECULATE ? skippedHandle("capacity") : startSpeculateJob(channel, signature, priority, o);
    } finally {
      speculateDepth--;
      if (speculateDepth === 0 && channelSeq.size > 64) channelSeq.clear();
    }
  }

  // ------------------------------------------------------------------ session cache ranker (in-memory only)
  const sharedRankers = new Map();
  let cacheRankerEpoch = 0;
  function cacheRanker(scope, opts = {}) {
    const o = plain(opts) ? opts : {}, scopeKey = cleanStr(scope, 48) || "cache";
    const maxEntries = finite(o.maxEntries) ? Math.min(256, Math.max(1, Math.floor(o.maxEntries))) : 64;
    const halfLifeMs = finite(o.halfLifeMs) && o.halfLifeMs > 0 ? o.halfLifeMs : 3600000;
    const frecOpts = {keyPattern: null, maxEntries, halfLifeMs};
    let myEpoch = cacheRankerEpoch, frec = Stats.createFrecency(null, clock(), frecOpts);
    const syncEpoch = () => { if (myEpoch !== cacheRankerEpoch) { myEpoch = cacheRankerEpoch; frec = Stats.createFrecency(null, clock(), frecOpts); } };
    const touch = (id, nowMs) => { syncEpoch(); return enabled("prewarm") && typeof id === "string" ? frec.record(scopeKey, id, finite(nowMs) ? nowMs : clock()) : false; };
    const score = (id, nowMs) => { syncEpoch(); return enabled("prewarm") && typeof id === "string" ? frec.bonus(scopeKey, id, finite(nowMs) ? nowMs : clock()) : 0; };
    const seed = (id, nowMs) => { const t = finite(nowMs) ? nowMs : clock(); return score(id, t) === 0 ? touch(id, t) : false; };
    function pickVictim(entries, keyOf, nowMs) {
      syncEpoch();
      if (!entries || typeof entries === "string" || typeof entries[Symbol.iterator] !== "function") return null;
      const getKey = typeof keyOf === "function" ? keyOf : (x => x), useScore = enabled("prewarm");
      const t = useScore ? (finite(nowMs) ? nowMs : clock()) : 0;
      let hasBest = false, best = undefined, bestScore = Infinity;
      for (const cand of entries) {
        if (!hasBest) { hasBest = true; best = cand; if (!useScore) return best; const k = getKey(cand); bestScore = typeof k === "string" ? frec.bonus(scopeKey, k, t) : 0; }
        else { const k = getKey(cand), s = typeof k === "string" ? frec.bonus(scopeKey, k, t) : 0; if (s < bestScore) { best = cand; bestScore = s; } }
      }
      return best;
    }
    return Object.freeze({scope: scopeKey, touch, seed, score, pickVictim,
      forget: id => { syncEpoch(); return frec.delete(scopeKey, id); },
      clear: () => { myEpoch = cacheRankerEpoch; frec = Stats.createFrecency(null, clock(), frecOpts); },
      size: () => { syncEpoch(); return frec.size(); }});
  }
  function sharedRanker(scope, opts = {}) {
    const k = cleanStr(scope, 48) || "cache";
    return sharedRankers.get(k) || (sharedRankers.set(k, cacheRanker(k, opts)), sharedRankers.get(k));
  }

  // ------------------------------------------------------------------ domains, describe, clear, export/import
  function registerDomain(id, spec) {
    const key = cleanStr(id, 48);
    if (!key || !plain(spec)) return () => {};
    const entry = {id: key, title: cleanStr(spec.title, 64) || key,
      describe: typeof spec.describe === "function" ? spec.describe : () => [],
      reset: typeof spec.reset === "function" ? spec.reset : () => {}};
    domains.set(key, entry); notify({type: "domains", id: key});
    return () => { if (domains.get(key) === entry) { domains.delete(key); notify({type: "domains", id: key}); } };
  }
  function describe() {
    const tStore = ensureTiming(), hStore = ensureHabits(), timingLines = [], suppressionLines = [], domainSummaries = [];
    for (const [k, h] of tStore.histograms) {
      const meta = parseBucketKey(k), p50 = h.quantile(0.5), n = h.count(), qual = [meta.tool, meta.pointerType].filter(Boolean).join(", ");
      timingLines.push(`${qual ? `${meta.metric} (${qual})` : meta.metric}: p50 ${finite(p50) ? Math.round(p50) : "-"} ms (${n} sample${n === 1 ? "" : "s"})`);
    }
    for (const [consumer, ctrl] of tStore.controllers) {
      const s = ctrl.summary(), hr = finite(s.hitRate) ? `${Math.round(s.hitRate * 100)}% hit` : "no hits yet";
      timingLines.push(`${consumer}: q=${s.q.toFixed(2)}, ${hr} (${s.samples} event${s.samples === 1 ? "" : "s"})`);
    }
    const transitionLines = tStore.transitions.top(5).map(tr => `${tr.from} -> ${tr.to} (${Math.round(tr.prob * 100)}%, ${tr.count})`);
    for (const [ch, gate] of tStore.suppression) for (const [ctx, info] of Object.entries(gate.stats()))
      suppressionLines.push(`${ch}/${ctx}: ${Math.round(info.dismissRate * 100)}% dismissed (${info.quiet ? "quiet" : "active"})`);
    const frecSize = hStore.frecency.size();
    for (const d of [...domains.values()]) {
      const res = d.describe(), lines = Array.isArray(res) ? res.map(String) : [];
      domainSummaries.push({id: d.id, title: d.title, lines});
    }
    return {timing: timingLines, transitions: transitionLines, suppression: suppressionLines, naming: hStore.naming.describe(),
      frecency: frecSize > 0 ? [`${frecSize} contextual search item${frecSize === 1 ? "" : "s"} remembered`] : [], domains: domainSummaries};
  }
  function clear(scope = "all", opts) {
    const sc = scope === "timing" || scope === "habits" ? scope : "all", storage = getStorage();
    if (sc === "all") { cacheRankerEpoch++; sharedRankers.clear(); }
    if (sc === "all" || sc === "timing") {
      clearEpoch++; cancelAllJobs("clear"); timingStore = emptyTimingStore();
      timingReadOnly = false; foreignTiming = Object.create(null); dirtyTiming = false; removeKey(storage, TIMING_KEY);
    }
    if (sc === "all" || sc === "habits") {
      habitsStore = emptyHabitsStore(); habitsReadOnly = false; foreignHabits = Object.create(null); dirtyHabits = false; removeKey(storage, HABITS_KEY);
    }
    if (!dirtyTiming && !dirtyHabits) cancelFlushTimer();
    if (sc === "all" && plain(opts) && opts.includeDomains === true) {
      for (const d of [...domains.values()]) try { d.reset(); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup
      if (storage && !domains.has("routing-habits")) {
        removeKey(storage, "atrium.routing.habits");
        try {
          if (typeof storage.length === "number" && typeof storage.key === "function") {
            const keys = [];
            for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (typeof k === "string" && k.startsWith("atrium.routing.habits@")) keys.push(k); }
            for (const k of keys) storage.removeItem(k);
          }
        } catch { /* silent: best-effort-cleanup */ }
      }
      if (!domains.has("palette-search")) { removeKey(storage, "atrium-palette-recent"); removeKey(storage, "search.usage"); Host.resetPrefs(["search.usage"]); }
    }
    notify({type: "clear", scope: sc});
  }
  const exportHabits = () => JSON.stringify(serializeHabits(ensureHabits()), null, 2);
  function importHabits(text) {
    if (typeof text !== "string") throw new Error("Invalid adaptive habits payload.");
    if (text.length > MAX_IMPORT_CHARS) throw new Error("Adaptive habits payload exceeds maximum size.");
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("This file is not valid JSON."); }
    if (!plain(data) || data.format !== HABITS_FORMAT) throw new Error("Unsupported adaptive habits format.");
    if (finite(data.version) && data.version > VERSION) throw new Error("These adaptive habits were exported by a newer version of Waffle.");
    if (data.version !== VERSION) throw new Error("Unsupported adaptive habits format.");
    habitsStore = {naming: Stats.createNamingPrior(data.naming), frecency: Stats.createFrecency(data.frecency, clock())};
    habitsReadOnly = false; foreignHabits = extractForeignKeys(data, KNOWN_HABITS_KEYS);
    dirtyHabits = true; flush(); notify({type: "import"});
    return {ok: true, naming: habitsStore.naming.prior(), frecencySize: habitsStore.frecency.size()};
  }
  const onChange = fn => (typeof fn === "function" ? (listeners.add(fn), () => { listeners.delete(fn); }) : () => {});
  function _resetMemory() {
    cancelFlushTimer(); clearEpoch++; cacheRankerEpoch++; sharedRankers.clear(); cancelAllJobs("clear");
    timingStore = habitsStore = null; timingReadOnly = habitsReadOnly = false;
    foreignTiming = Object.create(null); foreignHabits = Object.create(null); dirtyTiming = dirtyHabits = false;
  }

  return Object.freeze({
    PREF_DEFAULTS, TIMING_KEY, HABITS_KEY, HABITS_FORMAT, VERSION,
    enabled, timing, suppression, transitions, frecency, naming, speculate, cancelSpeculation,
    cacheRanker, sharedRanker, registerDomain, describe, clear, exportHabits, importHabits, flush, onChange,
    activeTimerCount: () => timers.size,
    setClock(fn) { clock = typeof fn === "function" ? fn : () => Date.now(); },
    setTestEnabled(bool) { testEnabled = bool === true ? true : bool === false ? false : null; },
    _resetMemory
  });
})();
WaffleKernelHost.provide("adaptive", globalThis.WaffleAdaptive);
if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.Event === "function")
  globalThis.dispatchEvent(new globalThis.Event("waffle-adaptive-ready"));
if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptive;
