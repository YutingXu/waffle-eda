"use strict";
// WaffleAdaptive: device-local adaptive timing, quiet suppression, tool-transition prewarming,
// contextual frecency, cross-project naming priors, and bounded speculative scheduling.
//
// Invariants:
//   - Default ON (opt-out via WafflePrefs; auto-disabled under navigator.webdriver unless setTestEnabled(true)).
//   - Zero idle CPU: no setInterval, no polling, no requestAnimationFrame. Single debounced one-shot
//     flush timer only while dirty, cleared on fire, flush(), clear(), pagehide, or visibilitychange (hidden).
//   - Rules always win: adaptive signals only schedule or rank legal choices, never violate DRC/ERC
//     or mutate design intent. Timing data stays strictly device-local and is never exported in habits.
globalThis.WaffleAdaptive = (() => {
  const G = globalThis;
  if (!G.WaffleAdaptiveStats && typeof require === "function") {
    require("../../shared/adaptive/adaptive-stats.js");
  }
  const Stats = G.WaffleAdaptiveStats;

  const PREF_DEFAULTS = Object.freeze({
    "adaptive.enabled": true,
    "adaptive.timing": true,
    "adaptive.prewarm": true,
    "adaptive.suppression": true,
    "adaptive.namingPrior": true,
    "adaptive.contextualSearch": true
  });
  const TIMING_KEY = "waffle.adaptive.timing.v1";
  const HABITS_KEY = "waffle.adaptive.habits.v1";
  const HABITS_FORMAT = "waffle-adaptive-habits";
  const VERSION = 1;

  const FLUSH_DEBOUNCE_MS = 2000;
  const MAX_STORE_BYTES = 16384;
  const MAX_IMPORT_CHARS = MAX_STORE_BYTES * 4;
  const MAX_HISTOGRAMS = 64;
  const MAX_CONTROLLERS = 32;
  const MAX_SUPP_CHANNELS = 16;
  const MAX_GLOBAL_SPECULATE = 2;
  const MAX_FOREIGN_KEYS = 16;
  const KNOWN_TIMING_KEYS = new Set(["version", "histograms", "controllers", "suppression", "transitions"]);
  const KNOWN_HABITS_KEYS = new Set(["format", "version", "naming", "frecency"]);

  const finite = v => typeof v === "number" && Number.isFinite(v);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const cleanStr = (s, max) => {
    if (typeof s !== "string") return "";
    const k = s.trim().slice(0, max);
    return k && !FORBIDDEN_KEYS.has(k) ? k : "";
  };

  let clock = () => Date.now();
  let testEnabled = null;

  // ------------------------------------------------------------------ prefs & gating
  function readPref(key) {
    try {
      const P = G.WafflePrefs || G.WafflePref;
      const v = P?.get?.(key);
      if (typeof v === "boolean") return v;
    } catch { /* prefs unavailable */ }
    return Object.prototype.hasOwnProperty.call(PREF_DEFAULTS, key) ? PREF_DEFAULTS[key] : true;
  }

  function enabled(domain) {
    if (testEnabled === false) return false;
    if (G.navigator?.webdriver === true && testEnabled !== true) return false;
    if (!readPref("adaptive.enabled")) return false;
    if (typeof domain === "string" && domain.length > 0) {
      const key = domain.startsWith("adaptive.") ? domain : "adaptive." + domain;
      if (!readPref(key)) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ timers & listeners
  const timers = new Set();
  const listeners = new Set();
  const domains = new Map();
  let flushTimer = null;
  let dirtyTiming = false;
  let dirtyHabits = false;

  function scheduleTimer(fn, ms) {
    if (typeof setTimeout !== "function") return null;
    let ran = false;
    let id;
    id = setTimeout(() => {
      ran = true;
      if (id !== undefined) timers.delete(id);
      fn();
    }, ms);
    if (!ran) timers.add(id);
    return ran ? null : id;
  }

  function cancelTimer(id) {
    if (id == null) return;
    timers.delete(id);
    if (typeof clearTimeout === "function") clearTimeout(id);
  }

  function cancelFlushTimer() {
    if (flushTimer != null) {
      cancelTimer(flushTimer);
      flushTimer = null;
    }
  }

  function notify(event) {
    for (const fn of [...listeners]) {
      try { fn(event); } catch { /* listener error isolated */ }
    }
  }

  function getStorage() {
    try { return G.localStorage || null; } catch { return null; }
  }

  function utf8Bytes(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  // ------------------------------------------------------------------ lazy stores
  let timingStore = null;
  let habitsStore = null;
  let timingReadOnly = false;
  let habitsReadOnly = false;
  let foreignTiming = Object.create(null);
  let foreignHabits = Object.create(null);

  function extractForeignKeys(parsed, knownSet) {
    const out = Object.create(null);
    let count = 0;
    for (const [k, v] of Object.entries(parsed)) {
      if (count >= MAX_FOREIGN_KEYS) break;
      if (!k || k.length > 64 || FORBIDDEN_KEYS.has(k) || knownSet.has(k)) continue;
      if (v === undefined) continue;
      out[k] = v;
      count++;
    }
    return out;
  }

  function emptyTimingStore() {
    return {
      histograms: new Map(),
      controllers: new Map(),
      suppression: new Map(),
      transitions: Stats.createMarkov()
    };
  }

  function emptyHabitsStore() {
    return {
      naming: Stats.createNamingPrior(),
      frecency: Stats.createFrecency()
    };
  }

  function parseBucketKey(key) {
    const parts = key.split("|");
    return {
      metric: parts[0] || "",
      tool: parts[1] || "",
      pointerType: parts[2] || ""
    };
  }

  function makeBucketKey(metric, tool, pointerType) {
    const m = cleanStr(metric, 48);
    if (!m) return "";
    const t = cleanStr(tool, 32);
    const p = cleanStr(pointerType, 16);
    if (!t && !p) return m;
    return m + "|" + t + "|" + p;
  }

  function ensureTiming() {
    if (timingStore) return timingStore;
    const store = emptyTimingStore();
    timingReadOnly = false;
    foreignTiming = Object.create(null);
    try {
      const rawStr = getStorage()?.getItem(TIMING_KEY);
      if (rawStr) {
        const parsed = JSON.parse(rawStr);
        if (plain(parsed) && finite(parsed.version) && parsed.version > VERSION) {
          timingReadOnly = true;
        } else if (plain(parsed) && parsed.version === VERSION) {
          if (plain(parsed.histograms)) {
            for (const [k, v] of Object.entries(parsed.histograms)) {
              if (store.histograms.size >= MAX_HISTOGRAMS) break;
              const key = cleanStr(k, 100);
              if (!key) continue;
              const h = Stats.createHistogram(v);
              if (h.count() > 0 || h.totalWeight() > 0) store.histograms.set(key, h);
            }
          }
          if (plain(parsed.controllers)) {
            for (const [k, v] of Object.entries(parsed.controllers)) {
              if (store.controllers.size >= MAX_CONTROLLERS) break;
              const key = cleanStr(k, 48);
              if (key) store.controllers.set(key, Stats.createController(v));
            }
          }
          if (plain(parsed.suppression)) {
            for (const [k, v] of Object.entries(parsed.suppression)) {
              if (store.suppression.size >= MAX_SUPP_CHANNELS) break;
              const key = cleanStr(k, 48);
              if (key) store.suppression.set(key, Stats.createSuppression(v));
            }
          }
          if (plain(parsed.transitions)) {
            store.transitions = Stats.createMarkov(parsed.transitions);
          }
          foreignTiming = extractForeignKeys(parsed, KNOWN_TIMING_KEYS);
        }
      }
    } catch { /* corrupt or unavailable storage: start fresh */ }
    timingStore = store;
    return store;
  }

  function ensureHabits() {
    if (habitsStore) return habitsStore;
    const store = emptyHabitsStore();
    habitsReadOnly = false;
    foreignHabits = Object.create(null);
    try {
      const rawStr = getStorage()?.getItem(HABITS_KEY);
      if (rawStr) {
        const parsed = JSON.parse(rawStr);
        if (plain(parsed) && finite(parsed.version) && parsed.version > VERSION) {
          habitsReadOnly = true;
        } else if (plain(parsed) && parsed.version === VERSION) {
          if (plain(parsed.naming)) store.naming = Stats.createNamingPrior(parsed.naming);
          if (Array.isArray(parsed.frecency)) store.frecency = Stats.createFrecency(parsed.frecency, clock());
          foreignHabits = extractForeignKeys(parsed, KNOWN_HABITS_KEYS);
        }
      }
    } catch { /* corrupt or unavailable storage: start fresh */ }
    habitsStore = store;
    return store;
  }

  function markDirty(which) {
    if (which === "timing") {
      if (timingReadOnly) return;
      dirtyTiming = true;
    } else if (which === "habits") {
      if (habitsReadOnly) return;
      dirtyHabits = true;
    } else {
      return;
    }
    if (flushTimer == null) {
      flushTimer = scheduleTimer(() => {
        flushTimer = null;
        flush();
      }, FLUSH_DEBOUNCE_MS);
    }
  }

  function serializeTiming(store) {
    const histograms = Object.create(null);
    for (const [k, h] of store.histograms) {
      if (!FORBIDDEN_KEYS.has(k)) histograms[k] = h.serialize();
    }
    const controllers = Object.create(null);
    for (const [k, c] of store.controllers) {
      if (!FORBIDDEN_KEYS.has(k)) controllers[k] = c.serialize();
    }
    const suppression = Object.create(null);
    for (const [k, s] of store.suppression) {
      if (!FORBIDDEN_KEYS.has(k)) suppression[k] = s.serialize();
    }
    const out = {
      version: VERSION,
      histograms,
      controllers,
      suppression,
      transitions: store.transitions.serialize()
    };
    for (const [k, v] of Object.entries(foreignTiming)) {
      if (!KNOWN_TIMING_KEYS.has(k) && !FORBIDDEN_KEYS.has(k)) out[k] = v;
    }
    return out;
  }

  function shrinkTiming(store) {
    const fKeys = Object.keys(foreignTiming);
    if (fKeys.length > 0) {
      delete foreignTiming[fKeys[fKeys.length - 1]];
      return true;
    }
    if (store.histograms.size > 4) {
      const oldest = store.histograms.keys().next().value;
      if (oldest !== undefined) { store.histograms.delete(oldest); return true; }
    }
    if (store.suppression.size > 1) {
      const oldest = store.suppression.keys().next().value;
      if (oldest !== undefined) { store.suppression.delete(oldest); return true; }
    }
    if (store.controllers.size > 2) {
      const oldest = store.controllers.keys().next().value;
      if (oldest !== undefined) { store.controllers.delete(oldest); return true; }
    }
    const trans = store.transitions.serialize();
    const tKeys = Object.keys(trans);
    if (tKeys.length > 4) {
      delete trans[tKeys[0]];
      store.transitions = Stats.createMarkov(trans);
      return true;
    }
    return false;
  }

  function serializeHabits(store) {
    const out = {
      format: HABITS_FORMAT,
      version: VERSION,
      naming: store.naming.serialize(),
      frecency: store.frecency.serialize()
    };
    for (const [k, v] of Object.entries(foreignHabits)) {
      if (!KNOWN_HABITS_KEYS.has(k) && !FORBIDDEN_KEYS.has(k)) out[k] = v;
    }
    return out;
  }

  function shrinkHabits(store) {
    const fKeys = Object.keys(foreignHabits);
    if (fKeys.length > 0) {
      delete foreignHabits[fKeys[fKeys.length - 1]];
      return true;
    }
    const arr = store.frecency.serialize();
    if (arr.length > 8) {
      const drop = Math.max(1, Math.ceil(arr.length * 0.15));
      store.frecency = Stats.createFrecency(arr.slice(drop), clock());
      return true;
    }
    return false;
  }

  function boundedStringify(buildFn, shrinkFn) {
    let str = JSON.stringify(buildFn());
    while (utf8Bytes(str) > MAX_STORE_BYTES && shrinkFn()) {
      str = JSON.stringify(buildFn());
    }
    return str;
  }

  function flush() {
    cancelFlushTimer();
    const storage = getStorage();
    if (dirtyTiming) {
      dirtyTiming = false;
      if (timingStore && storage && !timingReadOnly) {
        try {
          const payload = boundedStringify(() => serializeTiming(timingStore), () => shrinkTiming(timingStore));
          storage.setItem(TIMING_KEY, payload);
        } catch { /* storage full or blocked */ }
      }
    }
    if (dirtyHabits) {
      dirtyHabits = false;
      if (habitsStore && storage && !habitsReadOnly) {
        try {
          const payload = boundedStringify(() => serializeHabits(habitsStore), () => shrinkHabits(habitsStore));
          storage.setItem(HABITS_KEY, payload);
        } catch { /* storage full or blocked */ }
      }
    }
  }

  // Cancel speculation & flush on pagehide / hidden so zero pending work or timers survive backgrounding.
  if (typeof G.addEventListener === "function") {
    G.addEventListener("pagehide", () => {
      cancelAllJobs("pagehide");
      flush();
    });
  }
  if (G.document && typeof G.document.addEventListener === "function") {
    G.document.addEventListener("visibilitychange", () => {
      if (G.document?.hidden || G.document?.visibilityState === "hidden") {
        cancelBackgroundJobs("hidden");
        flush();
      }
    });
  }

  // ------------------------------------------------------------------ timing API
  function touchLru(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
    return value;
  }

  function getOrCreateController(consumer) {
    const store = ensureTiming();
    const key = cleanStr(consumer, 48) || "default";
    let ctrl = store.controllers.get(key);
    if (!ctrl) ctrl = Stats.createController();
    return touchLru(store.controllers, key, ctrl, MAX_CONTROLLERS);
  }

  function mergeHistograms(list) {
    if (list.length === 1) return list[0];
    const bins = new Array(Stats.LogHistogram.BINS).fill(0);
    let totalCount = 0;
    for (const h of list) {
      const s = h.serialize();
      totalCount += s.n;
      for (let i = 0; i < bins.length; i++) bins[i] += s.b[i];
    }
    return Stats.createHistogram({ b: bins, n: totalCount });
  }

  function findHistogram(metric, tool, pointerType, minSamples) {
    const store = ensureTiming();
    const m = cleanStr(metric, 48);
    if (!m) return null;
    const t = cleanStr(tool, 32);
    const p = cleanStr(pointerType, 16);

    // Tier 1: exact (metric, tool, pointerType)
    const exactKey = makeBucketKey(m, t, p);
    const exact = exactKey ? store.histograms.get(exactKey) : null;
    if (exact && exact.count() >= minSamples) return exact;

    // Dynamically aggregate matching histograms across hierarchical fallback tiers.
    const sameDevice = [];
    let sameDeviceCount = 0;
    const sameTool = [];
    let sameToolCount = 0;
    const allMetric = [];
    let allMetricCount = 0;

    for (const [k, h] of store.histograms) {
      const meta = parseBucketKey(k);
      if (meta.metric !== m) continue;
      const c = h.count();
      if (c <= 0 && h.totalWeight() <= 0) continue;
      allMetric.push(h);
      allMetricCount += c;
      if (p && meta.pointerType === p) {
        sameDevice.push(h);
        sameDeviceCount += c;
      }
      if (t && meta.tool === t) {
        sameTool.push(h);
        sameToolCount += c;
      }
    }

    // Tier 2: same (metric, *, pointerType)
    if (p && sameDeviceCount >= minSamples) return mergeHistograms(sameDevice);
    // Tier 3: same (metric, tool, *)
    if (t && sameToolCount >= minSamples) return mergeHistograms(sameTool);
    // Tier 4: same (metric, *, *)
    if (allMetricCount >= minSamples) return mergeHistograms(allMetric);
    return null;
  }

  const timing = Object.freeze({
    record(metric, ms, opts) {
      if (!enabled("timing")) return false;
      const o = plain(opts) ? opts : {};
      const key = makeBucketKey(metric, o.tool, o.pointerType);
      if (!key) return false;
      const store = ensureTiming();
      let h = store.histograms.get(key);
      if (!h) h = Stats.createHistogram();
      if (!h.add(ms)) return false;
      touchLru(store.histograms, key, h, MAX_HISTOGRAMS);
      markDirty("timing");
      notify({ type: "timing", metric: cleanStr(metric, 48) });
      return true;
    },

    estimate(metric, opts) {
      const o = plain(opts) ? opts : {};
      const fallbackMs = finite(o.fallbackMs) ? o.fallbackMs : 150;
      const minSamples = finite(o.minSamples) && o.minSamples > 0 ? o.minSamples : 8;
      if (!enabled("timing")) return fallbackMs;
      let q = Stats.ThresholdController.INIT_Q;
      if (finite(o.quantile)) {
        q = Math.max(0, Math.min(1, o.quantile));
      } else if (typeof o.consumer === "string" && o.consumer.trim()) {
        const store = ensureTiming();
        const ctrl = store.controllers.get(cleanStr(o.consumer, 48));
        q = ctrl ? ctrl.quantile() : Stats.ThresholdController.INIT_Q;
      }
      const h = findHistogram(metric, o.tool, o.pointerType, minSamples);
      if (!h) return fallbackMs;
      const val = h.quantile(q);
      return finite(val) ? Math.round(val) : fallbackMs;
    },

    recordOutcome(consumer, outcome, stats) {
      if (!enabled("timing")) return false;
      const ctrl = getOrCreateController(consumer);
      if (!ctrl.record(outcome, stats)) return false;
      markDirty("timing");
      notify({ type: "outcome", consumer: cleanStr(consumer, 48) || "default", outcome });
      return true;
    },

    simulateHitRate(metric, opts) {
      const o = plain(opts) ? opts : {};
      const h = findHistogram(metric, o.tool, o.pointerType, 1);
      if (!h) return null;
      const threshold = finite(o.thresholdMs)
        ? o.thresholdMs
        : h.quantile(finite(o.quantile) ? o.quantile : Stats.ThresholdController.INIT_Q);
      return finite(threshold) ? h.simulateHitRate(threshold) : null;
    },

    buckets() {
      const store = ensureTiming();
      const out = Object.create(null);
      for (const [k, h] of store.histograms) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        const meta = parseBucketKey(k);
        const p50 = h.quantile(0.5);
        const p90 = h.quantile(0.9);
        const avg = h.mean();
        out[k] = {
          metric: meta.metric,
          tool: meta.tool,
          pointerType: meta.pointerType,
          count: h.count(),
          weight: Math.round(h.totalWeight() * 100) / 100,
          mean: finite(avg) ? Math.round(avg) : null,
          p50: finite(p50) ? Math.round(p50) : null,
          p90: finite(p90) ? Math.round(p90) : null
        };
      }
      return out;
    }
  });

  // ------------------------------------------------------------------ suppression API
  const emptyGate = Stats.createSuppression();

  const suppression = Object.freeze({
    evaluate(channel, ctx, opts) {
      const o = plain(opts) ? opts : {};
      const baseDwellMs = finite(o.baseDwellMs) && o.baseDwellMs >= 0 ? o.baseDwellMs : 80;
      if (!enabled("suppression")) {
        return { show: true, dwellMs: Math.round(baseDwellMs), suppressed: false, reason: "disabled" };
      }
      const store = ensureTiming();
      const ch = cleanStr(channel, 48) || "default";
      const gate = store.suppression.get(ch) || emptyGate;
      return gate.evaluate(ctx, o);
    },

    record(channel, ctx, outcome) {
      if (!enabled("suppression")) return false;
      const store = ensureTiming();
      const ch = cleanStr(channel, 48) || "default";
      let gate = store.suppression.get(ch);
      if (!gate) gate = Stats.createSuppression();
      if (!gate.record(ctx, outcome)) return false;
      touchLru(store.suppression, ch, gate, MAX_SUPP_CHANNELS);
      markDirty("timing");
      notify({ type: "suppression", channel: ch, outcome });
      return true;
    },

    stats(channel) {
      const store = ensureTiming();
      if (channel !== undefined) {
        const ch = cleanStr(channel, 48) || "default";
        const gate = store.suppression.get(ch);
        return gate ? gate.stats() : Object.create(null);
      }
      const out = Object.create(null);
      for (const [ch, gate] of store.suppression) {
        if (!FORBIDDEN_KEYS.has(ch)) out[ch] = gate.stats();
      }
      return out;
    }
  });

  // ------------------------------------------------------------------ transitions API
  const transitions = Object.freeze({
    record(from, to) {
      if (!enabled("prewarm")) return false;
      const store = ensureTiming();
      if (!store.transitions.record(from, to)) return false;
      markDirty("timing");
      notify({ type: "transition" });
      return true;
    },

    predict(from, opts) {
      if (!enabled("prewarm")) return [];
      return ensureTiming().transitions.predict(from, opts);
    },

    top(limit) {
      if (!enabled("prewarm")) return [];
      return ensureTiming().transitions.top(limit);
    }
  });

  // ------------------------------------------------------------------ frecency API
  const frecency = Object.freeze({
    record(context, key, nowMs) {
      if (!enabled("contextualSearch")) return false;
      const store = ensureHabits();
      if (!store.frecency.record(context, key, finite(nowMs) ? nowMs : clock())) return false;
      markDirty("habits");
      notify({ type: "frecency" });
      return true;
    },

    bonus(context, key, nowMs) {
      if (!enabled("contextualSearch")) return 0;
      return ensureHabits().frecency.bonus(context, key, finite(nowMs) ? nowMs : clock());
    },

    isPortableKey(key) {
      return Stats.ContextFrecency.isPortableKey(key);
    }
  });

  // ------------------------------------------------------------------ naming API
  const naming = Object.freeze({
    observe(effective) {
      if (!enabled("namingPrior")) return false;
      const store = ensureHabits();
      if (!store.naming.observe(effective)) return false;
      markDirty("habits");
      notify({ type: "naming" });
      return true;
    },

    prior(opts) {
      if (!enabled("namingPrior")) {
        return { rail: null, activeLow: null, pair: null, bus: null, case: null, loneN: null };
      }
      return ensureHabits().naming.prior(opts);
    },

    describe() {
      return ensureHabits().naming.describe();
    }
  });

  // ------------------------------------------------------------------ speculative scheduler
  // Insertion-ordered Map<jobId, jobRec> so oldest job is always first.
  const activeJobs = new Map();
  const channelJobs = new Map();
  const channelSeq = new Map();
  let nextJobId = 0;
  let powerUnsub = null;
  let clearingJobs = false;
  let cancellingBg = false;
  let speculateDepth = 0;
  let clearEpoch = 0;

  function bumpChannelSeq(channel) {
    const next = (channelSeq.get(channel) || 0) + 1;
    channelSeq.set(channel, next);
    return next;
  }

  function syncPowerListener() {
    let hasBg = false;
    for (const j of activeJobs.values()) {
      if (j.priority !== "immediate") { hasBg = true; break; }
    }
    if (hasBg && !powerUnsub && typeof G.WafflePower?.onChange === "function") {
      powerUnsub = G.WafflePower.onChange(() => {
        if (G.WafflePower?.idle?.()) cancelBackgroundJobs("power-idle");
      });
    } else if (!hasBg && powerUnsub) {
      try { powerUnsub(); } catch { /* ignore */ }
      powerUnsub = null;
    }
  }

  function cancelBackgroundJobs(reason = "power-idle") {
    const prev = cancellingBg;
    cancellingBg = true;
    try {
      for (const j of [...activeJobs.values()]) {
        if (j.priority !== "immediate") j.cancel(reason);
      }
    } finally {
      cancellingBg = prev;
    }
  }

  function cancelAllJobs(reason = "clear") {
    const prev = clearingJobs;
    clearingJobs = true;
    try {
      let guard = MAX_GLOBAL_SPECULATE * 4 + 4;
      while (activeJobs.size > 0 && guard-- > 0) {
        for (const j of [...activeJobs.values()]) j.cancel(reason);
      }
    } finally {
      clearingJobs = prev;
    }
  }

  function cancelSpeculation(channel, reason = "user") {
    const ch = cleanStr(channel, 64);
    if (!ch) return false;
    const job = channelJobs.get(ch);
    if (!job) return false;
    const why = typeof reason === "string" && reason ? reason : "user";
    job.cancel(why);
    return true;
  }

  function skippedHandle(reason) {
    const startedAt = clock();
    return {
      skipped: true,
      reason,
      startedAt,
      cancel() {},
      promise: Promise.resolve(null),
      active: () => false,
      status: () => "cancelled",
      elapsedMs: () => 0,
      peek: () => undefined
    };
  }

  function speculate(opts) {
    const o = plain(opts) ? opts : {};
    if (!enabled("timing")) return skippedHandle("disabled");
    if (clearingJobs) return skippedHandle("clearing");
    const priority = o.priority || "normal";
    if (priority !== "immediate" && cancellingBg) return skippedHandle("clearing");
    if (priority !== "immediate" && (G.WafflePower?.idle?.() || (!G.WafflePower && (G.document?.hidden || G.document?.visibilityState === "hidden")))) {
      return skippedHandle("power-idle");
    }
    if (typeof o.run !== "function") return skippedHandle("invalid");

    const channel = cleanStr(o.channel, 64) || "default";
    const signature = o.signature !== undefined ? o.signature : null;

    // Deduplicate identical in-flight work on the same channel.
    const existing = channelJobs.get(channel);
    if (signature != null && existing && existing.isActive() && existing.signature === signature) {
      return existing.handle;
    }

    speculateDepth++;
    try {
      const mySeq = bumpChannelSeq(channel);

      // Max 1 active job per channel: replace any existing job on this channel.
      const prevOnChannel = channelJobs.get(channel);
      if (prevOnChannel) prevOnChannel.cancel("replaced");
      if (clearingJobs) return skippedHandle("clearing");
      if (priority !== "immediate" && cancellingBg) return skippedHandle("clearing");
      if (channelSeq.get(channel) !== mySeq) {
        const newer = channelJobs.get(channel);
        return newer ? newer.handle : skippedHandle("replaced");
      }

      // Max 2 active global jobs: evict oldest active job(s) with bounded loop guard.
      let guard = MAX_GLOBAL_SPECULATE + 2;
      while (activeJobs.size >= MAX_GLOBAL_SPECULATE && guard-- > 0) {
        const oldest = activeJobs.values().next().value;
        if (!oldest) break;
        oldest.cancel("evicted");
        if (clearingJobs) return skippedHandle("clearing");
        if (priority !== "immediate" && cancellingBg) return skippedHandle("clearing");
      }
      if (channelSeq.get(channel) !== mySeq) {
        const newer = channelJobs.get(channel);
        return newer ? newer.handle : skippedHandle("replaced");
      }
      if (activeJobs.size >= MAX_GLOBAL_SPECULATE) {
        return skippedHandle("capacity");
      }

      const id = ++nextJobId;
      const startedAt = clock();
      const myEpoch = clearEpoch;
      const ac = typeof G.AbortController === "function" ? new G.AbortController() : null;
      const signal = ac ? ac.signal : { aborted: false, reason: undefined };
      let state = "pending";
      let finishedAt = null;
      let resolvedValue = undefined;
      let hasResolvedValue = false;

      function detach() {
        const removed = activeJobs.delete(id);
        if (channelJobs.get(channel)?.id === id) channelJobs.delete(channel);
        if (removed) syncPowerListener();
        return removed;
      }

      function cancel(reason = "user") {
        resolvedValue = undefined;
        hasResolvedValue = false;
        if (state !== "pending") return;
        const why = typeof reason === "string" && reason ? reason : "user";
        state = "cancelled";
        finishedAt = clock();
        detach();
        if (ac) {
          try { ac.abort(why); } catch { try { ac.abort(); } catch { /* ignore */ } }
        } else {
          signal.aborted = true;
          signal.reason = why;
        }
        if (typeof o.onCancel === "function") {
          try { o.onCancel(why); } catch { /* ignore */ }
        }
      }

      let promise;
      const handle = {
        channel,
        signature,
        startedAt,
        cancel,
        get promise() { return promise; },
        active: () => state === "pending",
        status: () => state,
        elapsedMs: () => Math.max(0, (finishedAt !== null ? finishedAt : clock()) - startedAt),
        peek() {
          if (!hasResolvedValue || clearEpoch !== myEpoch) {
            resolvedValue = undefined;
            hasResolvedValue = false;
            return undefined;
          }
          return resolvedValue;
        }
      };

      const rec = {
        id,
        channel,
        signature,
        priority,
        cancel,
        isActive: () => state === "pending",
        handle
      };
      activeJobs.set(id, rec);
      channelJobs.set(channel, rec);
      syncPowerListener();

      let hasSyncErr = false;
      let syncErr = null;
      let rawPromise;
      try {
        rawPromise = Promise.resolve(o.run(signal));
      } catch (err) {
        hasSyncErr = true;
        syncErr = err;
        if (state === "pending") {
          state = "rejected";
          finishedAt = clock();
          detach();
        }
        rawPromise = Promise.reject(err);
      }

      promise = rawPromise.then(
        val => {
          if (state === "pending") {
            state = "resolved";
            finishedAt = clock();
            resolvedValue = val;
            hasResolvedValue = true;
            detach();
            return val;
          }
          return null;
        },
        err => {
          if (state === "pending") {
            state = "rejected";
            finishedAt = clock();
            detach();
            throw err;
          }
          if (hasSyncErr && state === "rejected") throw syncErr;
          return null;
        }
      );

      return handle;
    } finally {
      speculateDepth--;
      if (speculateDepth === 0 && channelSeq.size > 64) channelSeq.clear();
    }
  }

  // ------------------------------------------------------------------ session cache ranker (in-memory only)
  const CACHE_RANKER_MAX_ENTRIES = 64;
  const CACHE_RANKER_HALF_LIFE_MS = 3600000;
  let cacheRankerEpoch = 0;

  function cacheRanker(scope, opts = {}) {
    const o = plain(opts) ? opts : {};
    const scopeKey = cleanStr(scope, 48) || "cache";
    const maxEntries = finite(o.maxEntries)
      ? Math.min(256, Math.max(1, Math.floor(o.maxEntries)))
      : CACHE_RANKER_MAX_ENTRIES;
    const halfLifeMs = finite(o.halfLifeMs) && o.halfLifeMs > 0 ? o.halfLifeMs : CACHE_RANKER_HALF_LIFE_MS;
    const frecOpts = { keyPattern: null, maxEntries, halfLifeMs };
    let myEpoch = cacheRankerEpoch;
    let frec = Stats.createFrecency(null, clock(), frecOpts);

    function syncEpoch() {
      if (myEpoch !== cacheRankerEpoch) {
        myEpoch = cacheRankerEpoch;
        frec = Stats.createFrecency(null, clock(), frecOpts);
      }
    }

    function scoreKey(k, t) {
      return typeof k === "string" ? frec.bonus(scopeKey, k, t) : 0;
    }

    function touch(id, nowMs) {
      syncEpoch();
      if (!enabled("prewarm") || typeof id !== "string") return false;
      return frec.record(scopeKey, id, finite(nowMs) ? nowMs : clock());
    }

    function score(id, nowMs) {
      syncEpoch();
      if (!enabled("prewarm") || typeof id !== "string") return 0;
      return frec.bonus(scopeKey, id, finite(nowMs) ? nowMs : clock());
    }

    function pickVictim(entries, keyOf, nowMs) {
      syncEpoch();
      if (!entries || typeof entries === "string" || typeof entries[Symbol.iterator] !== "function") return null;
      const getKey = typeof keyOf === "function" ? keyOf : (x => x);
      const useScore = enabled("prewarm");
      const t = useScore ? (finite(nowMs) ? nowMs : clock()) : 0;
      let hasBest = false;
      let best = undefined;
      let bestScore = Infinity;
      for (const candidate of entries) {
        if (!hasBest) {
          hasBest = true;
          best = candidate;
          if (!useScore || (Array.isArray(entries) && entries.length <= 1)) return best;
          bestScore = scoreKey(getKey(candidate), t);
        } else {
          const s = scoreKey(getKey(candidate), t);
          if (s < bestScore) {
            best = candidate;
            bestScore = s;
          }
        }
      }
      return best;
    }

    function forget(id) {
      syncEpoch();
      const k = cleanStr(id, 96);
      if (!k) return false;
      const rows = frec.serialize();
      const kept = [];
      let removed = false;
      let maxTs = clock();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row[1] === k) {
          removed = true;
        } else {
          kept.push(row);
          if (row[3] > maxTs) maxTs = row[3];
        }
      }
      if (!removed) return false;
      frec = Stats.createFrecency(kept, maxTs, frecOpts);
      return true;
    }

    function clearRanker() {
      myEpoch = cacheRankerEpoch;
      frec = Stats.createFrecency(null, clock(), frecOpts);
    }

    return Object.freeze({
      scope: scopeKey,
      touch,
      score,
      pickVictim,
      forget,
      clear: clearRanker,
      size: () => { syncEpoch(); return frec.size(); }
    });
  }

  // ------------------------------------------------------------------ domains, describe, clear, export/import
  function registerDomain(id, spec) {
    const key = cleanStr(id, 48);
    if (!key || !plain(spec)) return () => {};
    const entry = {
      id: key,
      title: cleanStr(spec.title, 64) || key,
      describe: typeof spec.describe === "function" ? spec.describe : () => [],
      reset: typeof spec.reset === "function" ? spec.reset : () => {}
    };
    domains.set(key, entry);
    notify({ type: "domains", id: key });
    return () => {
      if (domains.get(key) === entry) {
        domains.delete(key);
        notify({ type: "domains", id: key });
      }
    };
  }

  function describe() {
    const tStore = ensureTiming();
    const hStore = ensureHabits();

    const timingLines = [];
    for (const [k, h] of tStore.histograms) {
      const meta = parseBucketKey(k);
      const p50 = h.quantile(0.5);
      const qual = [meta.tool, meta.pointerType].filter(Boolean).join(", ");
      const label = qual ? `${meta.metric} (${qual})` : meta.metric;
      timingLines.push(`${label}: p50 ${finite(p50) ? Math.round(p50) : "-"} ms (${h.count()} samples)`);
    }
    for (const [consumer, ctrl] of tStore.controllers) {
      const s = ctrl.summary();
      const hr = finite(s.hitRate) ? `${Math.round(s.hitRate * 100)}% hit` : "no hits yet";
      timingLines.push(`${consumer}: q=${s.q.toFixed(2)}, ${hr} (${s.samples} events)`);
    }

    const transitionLines = tStore.transitions.top(5).map(
      tr => `${tr.from} -> ${tr.to} (${Math.round(tr.prob * 100)}%, ${tr.count})`
    );

    const suppressionLines = [];
    for (const [ch, gate] of tStore.suppression) {
      const st = gate.stats();
      for (const [ctx, info] of Object.entries(st)) {
        const tag = info.quiet ? "quiet" : "active";
        suppressionLines.push(`${ch}/${ctx}: ${Math.round(info.dismissRate * 100)}% dismissed (${tag})`);
      }
    }

    const namingLines = hStore.naming.describe();
    const frecSize = hStore.frecency.size();
    const frecencyLines = frecSize > 0 ? [`${frecSize} contextual search item${frecSize === 1 ? "" : "s"} remembered`] : [];

    const domainSummaries = [];
    for (const d of [...domains.values()]) {
      let lines = [];
      try {
        const res = d.describe();
        if (Array.isArray(res)) lines = res.map(x => String(x));
      } catch { lines = []; }
      domainSummaries.push({ id: d.id, title: d.title, lines });
    }

    return {
      timing: timingLines,
      transitions: transitionLines,
      suppression: suppressionLines,
      naming: namingLines,
      frecency: frecencyLines,
      domains: domainSummaries
    };
  }

  function clear(scope = "all", opts) {
    const sc = scope === "timing" || scope === "habits" ? scope : "all";
    const storage = getStorage();

    if (sc === "all") {
      cacheRankerEpoch++;
    }
    if (sc === "all" || sc === "timing") {
      clearEpoch++;
      cancelAllJobs("clear");
      timingStore = emptyTimingStore();
      timingReadOnly = false;
      foreignTiming = Object.create(null);
      dirtyTiming = false;
      try { storage?.removeItem(TIMING_KEY); } catch { /* ignore */ }
    }
    if (sc === "all" || sc === "habits") {
      habitsStore = emptyHabitsStore();
      habitsReadOnly = false;
      foreignHabits = Object.create(null);
      dirtyHabits = false;
      try { storage?.removeItem(HABITS_KEY); } catch { /* ignore */ }
    }
    if (!dirtyTiming && !dirtyHabits) cancelFlushTimer();

    if (sc === "all" && plain(opts) && opts.includeDomains === true) {
      for (const d of [...domains.values()]) {
        try { d.reset(); } catch { /* ignore */ }
      }
      if (storage && !domains.has("routing-habits")) {
        try {
          storage.removeItem("atrium.routing.habits");
          if (typeof storage.length === "number" && typeof storage.key === "function") {
            const toRemove = [];
            for (let i = 0; i < storage.length; i++) {
              const k = storage.key(i);
              if (typeof k === "string" && k.startsWith("atrium.routing.habits@")) {
                toRemove.push(k);
              }
            }
            for (const k of toRemove) storage.removeItem(k);
          }
        } catch { /* ignore */ }
      }
      if (!domains.has("palette-search")) {
        if (storage) {
          try { storage.removeItem("atrium-palette-recent"); } catch { /* ignore */ }
          try { storage.removeItem("search.usage"); } catch { /* ignore */ }
        }
        try { (G.WafflePrefs || G.WafflePref)?.reset?.(["search.usage"]); } catch { /* ignore */ }
      }
    }
    notify({ type: "clear", scope: sc });
  }

  function exportHabits() {
    const store = ensureHabits();
    return JSON.stringify(serializeHabits(store), null, 2);
  }

  function importHabits(text) {
    if (typeof text !== "string") {
      throw new Error("Invalid adaptive habits payload.");
    }
    if (text.length > MAX_IMPORT_CHARS) {
      throw new Error("Adaptive habits payload exceeds maximum size.");
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("This file is not valid JSON.");
    }
    if (!plain(data) || data.format !== HABITS_FORMAT) {
      throw new Error("Unsupported adaptive habits format.");
    }
    if (finite(data.version) && data.version > VERSION) {
      throw new Error("These adaptive habits were exported by a newer version of Waffle.");
    }
    if (data.version !== VERSION) {
      throw new Error("Unsupported adaptive habits format.");
    }
    habitsStore = {
      naming: Stats.createNamingPrior(data.naming),
      frecency: Stats.createFrecency(data.frecency, clock())
    };
    habitsReadOnly = false;
    foreignHabits = extractForeignKeys(data, KNOWN_HABITS_KEYS);
    dirtyHabits = true;
    flush();
    notify({ type: "import" });
    return {
      ok: true,
      naming: habitsStore.naming.prior(),
      frecencySize: habitsStore.frecency.size()
    };
  }

  function onChange(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  function _resetMemory() {
    cancelFlushTimer();
    clearEpoch++;
    cacheRankerEpoch++;
    cancelAllJobs("clear");
    timingStore = null;
    habitsStore = null;
    timingReadOnly = false;
    habitsReadOnly = false;
    foreignTiming = Object.create(null);
    foreignHabits = Object.create(null);
    dirtyTiming = false;
    dirtyHabits = false;
  }

  return Object.freeze({
    PREF_DEFAULTS,
    TIMING_KEY,
    HABITS_KEY,
    HABITS_FORMAT,
    VERSION,
    enabled,
    timing,
    suppression,
    transitions,
    frecency,
    naming,
    speculate,
    cancelSpeculation,
    cacheRanker,
    registerDomain,
    describe,
    clear,
    exportHabits,
    importHabits,
    flush,
    onChange,
    activeTimerCount: () => timers.size,
    setClock(fn) { clock = typeof fn === "function" ? fn : () => Date.now(); },
    setTestEnabled(bool) { testEnabled = bool === true ? true : bool === false ? false : null; },
    _resetMemory
  });
})();
try {
  if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.Event === "function") {
    globalThis.dispatchEvent(new globalThis.Event("waffle-adaptive-ready"));
  }
} catch {}
if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptive;
