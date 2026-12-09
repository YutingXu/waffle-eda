"use strict";
// WaffleAdaptiveStats: pure math and bounded statistical primitives for WaffleAdaptive.
// Zero DOM access, zero timers, deterministic, strict-mode IIFE + CommonJS export.
globalThis.WaffleAdaptiveStats = (() => {
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const round2 = v => Math.round(v * 100) / 100;
  const round3 = v => Math.round(v * 1000) / 1000;
  const round4 = v => Math.round(v * 10000) / 10000;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const cleanKey = (s, max) => {
    if (typeof s !== "string") return "";
    const k = s.trim().slice(0, max);
    return k && !FORBIDDEN_KEYS.has(k) ? k : "";
  };

  // ------------------------------------------------------------------ LogHistogram
  const HIST_MIN = 16;
  const HIST_MAX = 4096;
  const HIST_BINS = 24;
  const HIST_DECAY = 0.995;
  const HIST_DECAY_AFTER = 200;
  const HIST_OUTLIER_MAX = 30000;
  const HIST_MAX_BIN_WEIGHT = 1e6;
  const LOG_MIN = Math.log(HIST_MIN);
  const LOG_MAX = Math.log(HIST_MAX);
  const LOG_SPAN = LOG_MAX - LOG_MIN;
  const EDGES = new Float64Array(HIST_BINS + 1);
  for (let i = 0; i <= HIST_BINS; i++) {
    EDGES[i] = i === 0 ? HIST_MIN : i === HIST_BINS ? HIST_MAX : Math.exp(LOG_MIN + (LOG_SPAN * i) / HIST_BINS);
  }

  function createHistogram(raw) {
    const bins = new Float64Array(HIST_BINS);
    let weight = 0;
    let samples = 0;

    if (plain(raw)) {
      const src = Array.isArray(raw.b) ? raw.b : Array.isArray(raw.bins) ? raw.bins : null;
      if (src && src.length === HIST_BINS) {
        for (let i = 0; i < HIST_BINS; i++) {
          const v = src[i];
          if (finite(v) && v > 0) {
            const w = clamp(v, 0, HIST_MAX_BIN_WEIGHT);
            bins[i] = w;
            weight += w;
          }
        }
      }
      const n = finite(raw.n) ? raw.n : finite(raw.count) ? raw.count : 0;
      samples = clamp(Math.floor(n), 0, Number.MAX_SAFE_INTEGER);
      if (samples === 0 && weight > 0) samples = Math.ceil(weight);
    }

    function add(ms) {
      if (!finite(ms) || ms < 0 || ms > HIST_OUTLIER_MAX) return false;
      const clamped = clamp(ms, HIST_MIN, HIST_MAX);
      let idx = Math.floor(((Math.log(clamped) - LOG_MIN) / LOG_SPAN) * HIST_BINS);
      if (idx < 0) idx = 0;
      else if (idx >= HIST_BINS) idx = HIST_BINS - 1;
      bins[idx] += 1;
      weight += 1;
      samples += 1;
      if (weight > HIST_DECAY_AFTER) {
        let sum = 0;
        for (let i = 0; i < HIST_BINS; i++) {
          bins[i] *= HIST_DECAY;
          sum += bins[i];
        }
        weight = sum;
      }
      return true;
    }

    function quantile(q) {
      if (weight <= 0 || !finite(q)) return null;
      const cq = clamp(q, 0, 1);
      const target = cq * weight;
      let acc = 0;
      let lastNonEmpty = -1;
      for (let i = 0; i < HIST_BINS; i++) {
        const w = bins[i];
        if (w <= 0) continue;
        lastNonEmpty = i;
        if (acc + w >= target) {
          const frac = clamp((target - acc) / w, 0, 1);
          return EDGES[i] + frac * (EDGES[i + 1] - EDGES[i]);
        }
        acc += w;
      }
      return lastNonEmpty >= 0 ? EDGES[lastNonEmpty + 1] : null;
    }

    function mean() {
      if (weight <= 0) return null;
      let sum = 0;
      for (let i = 0; i < HIST_BINS; i++) {
        if (bins[i] > 0) sum += bins[i] * ((EDGES[i] + EDGES[i + 1]) * 0.5);
      }
      return sum / weight;
    }

    function simulateHitRate(thresholdMs) {
      if (weight <= 0 || !finite(thresholdMs)) return null;
      if (thresholdMs <= HIST_MIN) return 1;
      if (thresholdMs >= HIST_MAX) return 0;
      let above = 0;
      for (let i = 0; i < HIST_BINS; i++) {
        const w = bins[i];
        if (w <= 0) continue;
        const lo = EDGES[i], hi = EDGES[i + 1];
        if (thresholdMs <= lo) {
          above += w;
        } else if (thresholdMs < hi) {
          above += w * ((hi - thresholdMs) / (hi - lo));
        }
      }
      return clamp(above / weight, 0, 1);
    }

    function serialize() {
      const b = new Array(HIST_BINS);
      for (let i = 0; i < HIST_BINS; i++) b[i] = round4(bins[i]);
      return { b, n: samples };
    }

    return {
      add,
      quantile,
      count: () => samples,
      totalWeight: () => weight,
      mean,
      simulateHitRate,
      serialize
    };
  }

  const LogHistogram = Object.freeze({
    MIN: HIST_MIN,
    MAX: HIST_MAX,
    BINS: HIST_BINS,
    DECAY: HIST_DECAY,
    DECAY_AFTER: HIST_DECAY_AFTER,
    OUTLIER_MAX: HIST_OUTLIER_MAX,
    create: createHistogram,
    createHistogram
  });

  // ------------------------------------------------------------------ ThresholdController
  const CTRL_INIT_Q = 0.45;
  const CTRL_MIN_Q = 0.20;
  const CTRL_MAX_Q = 0.70;
  const CTRL_STEP = 0.05;
  const CTRL_DECAY = 0.98;
  const CTRL_DECAY_AFTER = 100;
  const CTRL_MIN_EVENTS = 8;
  const CTRL_COOLDOWN = 4;

  function createController(raw) {
    let q = CTRL_INIT_Q;
    let hits = 0;
    let misses = 0;
    let lates = 0;
    let savedMs = 0;
    let wastedMs = 0;
    let totalSamples = 0;
    let sinceAdjust = 0;

    if (plain(raw)) {
      if (finite(raw.q)) q = round2(clamp(raw.q, CTRL_MIN_Q, CTRL_MAX_Q));
      if (finite(raw.h) && raw.h >= 0) hits = raw.h;
      if (finite(raw.m) && raw.m >= 0) misses = raw.m;
      if (finite(raw.l) && raw.l >= 0) lates = raw.l;
      if (finite(raw.s) && raw.s >= 0) savedMs = raw.s;
      if (finite(raw.w) && raw.w >= 0) wastedMs = raw.w;
      if (finite(raw.n) && raw.n >= 0) totalSamples = Math.floor(raw.n);
      else totalSamples = Math.round(hits + misses + lates);
      if (finite(raw.c) && raw.c >= 0) sinceAdjust = Math.min(1000, Math.floor(raw.c));
      else if (finite(raw.sinceAdjust) && raw.sinceAdjust >= 0) sinceAdjust = Math.min(1000, Math.floor(raw.sinceAdjust));
    }

    function hitRate() {
      const denom = hits + misses;
      return denom > 0 ? hits / denom : null;
    }

    function lateRate() {
      const denom = hits + misses + lates;
      return denom > 0 ? lates / denom : null;
    }

    function record(outcome, stats) {
      if (outcome !== "hit" && outcome !== "miss" && outcome !== "late") return false;
      if (outcome === "hit") hits += 1;
      else if (outcome === "miss") misses += 1;
      else lates += 1;
      totalSamples += 1;
      if (sinceAdjust < 1000) sinceAdjust += 1;

      if (plain(stats)) {
        if (finite(stats.savedMs) && stats.savedMs > 0) savedMs += stats.savedMs;
        if (finite(stats.wastedMs) && stats.wastedMs > 0) wastedMs += stats.wastedMs;
      }

      if (hits + misses + lates > CTRL_DECAY_AFTER) {
        hits *= CTRL_DECAY;
        misses *= CTRL_DECAY;
        lates *= CTRL_DECAY;
        savedMs *= CTRL_DECAY;
        wastedMs *= CTRL_DECAY;
      }

      const hm = hits + misses;
      const all = hm + lates;
      if (all >= CTRL_MIN_EVENTS && sinceAdjust >= CTRL_COOLDOWN) {
        if (outcome === "miss" && hm >= CTRL_MIN_EVENTS && (hits / hm) < 0.55) {
          q = round2(clamp(q + CTRL_STEP, CTRL_MIN_Q, CTRL_MAX_Q));
          sinceAdjust = 0;
        } else if (outcome === "late" && (lates / all) > 0.30 && (hm === 0 || (hits / hm) > 0.80)) {
          q = round2(clamp(q - CTRL_STEP, CTRL_MIN_Q, CTRL_MAX_Q));
          sinceAdjust = 0;
        }
      }
      return true;
    }

    function summary() {
      return {
        q,
        hitRate: hitRate(),
        lateRate: lateRate(),
        samples: totalSamples,
        hits: round2(hits),
        misses: round2(misses),
        lates: round2(lates),
        savedMs: Math.round(savedMs),
        wastedMs: Math.round(wastedMs),
        sinceAdjust
      };
    }

    function serialize() {
      return {
        q,
        h: round3(hits),
        m: round3(misses),
        l: round3(lates),
        s: round2(savedMs),
        w: round2(wastedMs),
        n: totalSamples,
        c: sinceAdjust
      };
    }

    return {
      record,
      quantile: () => q,
      hitRate,
      lateRate,
      samples: () => totalSamples,
      summary,
      serialize
    };
  }

  const ThresholdController = Object.freeze({
    INIT_Q: CTRL_INIT_Q,
    MIN_Q: CTRL_MIN_Q,
    MAX_Q: CTRL_MAX_Q,
    STEP: CTRL_STEP,
    DECAY: CTRL_DECAY,
    DECAY_AFTER: CTRL_DECAY_AFTER,
    MIN_EVENTS: CTRL_MIN_EVENTS,
    COOLDOWN: CTRL_COOLDOWN,
    create: createController,
    createController
  });

  // ------------------------------------------------------------------ SuppressionGate
  const SUPP_MAX_CTX = 32;
  const SUPP_DECAY = 0.95;
  const SUPP_DECAY_AFTER = 100;
  const SUPP_VEL_THRESHOLD = 0.45;
  const SUPP_DISMISS_THRESHOLD = 0.65;
  const SUPP_MIN_SHOWN = 6;
  const SUPP_MAX_DWELL_MS = 360;

  function createSuppression(raw) {
    const entries = new Map();

    if (plain(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (entries.size >= SUPP_MAX_CTX) break;
        const key = cleanKey(k, 64);
        if (!key) continue;
        let shown = 0, accept = 0, dismiss = 0, quickUndo = 0;
        if (Array.isArray(v) && v.length >= 4) {
          shown = finite(v[0]) && v[0] >= 0 ? v[0] : 0;
          accept = finite(v[1]) && v[1] >= 0 ? v[1] : 0;
          dismiss = finite(v[2]) && v[2] >= 0 ? v[2] : 0;
          quickUndo = finite(v[3]) && v[3] >= 0 ? v[3] : 0;
        } else if (plain(v)) {
          shown = finite(v.shown) && v.shown >= 0 ? v.shown : 0;
          accept = finite(v.accept) && v.accept >= 0 ? v.accept : 0;
          dismiss = finite(v.dismiss) && v.dismiss >= 0 ? v.dismiss : 0;
          quickUndo = finite(v.quickUndo) && v.quickUndo >= 0 ? v.quickUndo : 0;
        } else continue;
        entries.set(key, { shown, accept, dismiss, quickUndo });
      }
    }

    function effectiveShown(e) {
      return Math.max(e.shown, e.accept + e.dismiss, e.quickUndo);
    }

    function dismissRateOf(e) {
      const sh = effectiveShown(e);
      return (e.dismiss + e.quickUndo * 1.5) / Math.max(1, sh);
    }

    function record(ctxKey, outcome) {
      const key = cleanKey(ctxKey, 64) || "default";
      if (outcome !== "shown" && outcome !== "accept" && outcome !== "dismiss" && outcome !== "quickUndo") return false;
      let e = entries.get(key);
      if (e) {
        entries.delete(key);
      } else {
        if (entries.size >= SUPP_MAX_CTX) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        e = { shown: 0, accept: 0, dismiss: 0, quickUndo: 0 };
      }
      e[outcome] += 1;
      const total = e.shown + e.accept + e.dismiss + e.quickUndo;
      if (total > SUPP_DECAY_AFTER) {
        e.shown *= SUPP_DECAY;
        e.accept *= SUPP_DECAY;
        e.dismiss *= SUPP_DECAY;
        e.quickUndo *= SUPP_DECAY;
      }
      entries.set(key, e);
      return true;
    }

    function evaluate(ctxKey, opts) {
      const o = plain(opts) ? opts : {};
      const baseDwellMs = finite(o.baseDwellMs) && o.baseDwellMs >= 0 ? o.baseDwellMs : 80;
      const velocity = finite(o.velocityPxPerMs) ? o.velocityPxPerMs : 0;
      const settled = finite(o.settledMs) ? o.settledMs : baseDwellMs;

      if (velocity > SUPP_VEL_THRESHOLD) {
        return {
          show: false,
          dwellMs: Math.round(Math.max(baseDwellMs, 80)),
          suppressed: true,
          reason: "moving"
        };
      }

      const key = cleanKey(ctxKey, 64) || "default";
      const e = entries.get(key);
      if (!e) {
        return { show: true, dwellMs: Math.round(baseDwellMs), suppressed: false, reason: "ok" };
      }

      const sh = effectiveShown(e);
      const rate = dismissRateOf(e);
      if (sh >= SUPP_MIN_SHOWN && rate > SUPP_DISMISS_THRESHOLD) {
        const excess = clamp((rate - SUPP_DISMISS_THRESHOLD) / (1 - SUPP_DISMISS_THRESHOLD), 0, 1);
        const scale = 1.5 + 1.5 * excess; // 1.5x..3.0x
        const scaledDwell = Math.min(SUPP_MAX_DWELL_MS, Math.round(baseDwellMs * scale));
        if (settled < scaledDwell) {
          return {
            show: false,
            dwellMs: scaledDwell,
            suppressed: true,
            reason: "quiet"
          };
        }
        return { show: true, dwellMs: scaledDwell, suppressed: false, reason: "ok" };
      }

      const mildScale = sh >= SUPP_MIN_SHOWN && rate > 0.35 ? 1 + (rate - 0.35) * 0.5 : 1;
      const adaptiveDwell = Math.min(SUPP_MAX_DWELL_MS, Math.round(baseDwellMs * mildScale));
      return { show: true, dwellMs: adaptiveDwell, suppressed: false, reason: "ok" };
    }

    function formatEntry(e) {
      const sh = effectiveShown(e);
      const rate = dismissRateOf(e);
      return {
        shown: round2(e.shown),
        accept: round2(e.accept),
        dismiss: round2(e.dismiss),
        quickUndo: round2(e.quickUndo),
        dismissRate: round3(clamp(rate, 0, 1)),
        quiet: sh >= SUPP_MIN_SHOWN && rate > SUPP_DISMISS_THRESHOLD
      };
    }

    function stats(ctxKey) {
      if (ctxKey !== undefined) {
        const key = cleanKey(ctxKey, 64) || "default";
        const e = entries.get(key);
        return e ? formatEntry(e) : { shown: 0, accept: 0, dismiss: 0, quickUndo: 0, dismissRate: 0, quiet: false };
      }
      const out = Object.create(null);
      for (const [k, e] of entries) {
        if (!FORBIDDEN_KEYS.has(k)) out[k] = formatEntry(e);
      }
      return out;
    }

    function serialize() {
      const out = Object.create(null);
      for (const [k, e] of entries) {
        if (!FORBIDDEN_KEYS.has(k)) {
          out[k] = [round3(e.shown), round3(e.accept), round3(e.dismiss), round3(e.quickUndo)];
        }
      }
      return out;
    }

    return { record, evaluate, stats, serialize };
  }

  const SuppressionGate = Object.freeze({
    MAX_CONTEXTS: SUPP_MAX_CTX,
    VELOCITY_THRESHOLD: SUPP_VEL_THRESHOLD,
    DISMISS_THRESHOLD: SUPP_DISMISS_THRESHOLD,
    MAX_DWELL_MS: SUPP_MAX_DWELL_MS,
    create: createSuppression,
    createSuppression
  });

  // ------------------------------------------------------------------ ContextFrecency
  const FREC_MAX_ENTRIES = 300;
  const FREC_HALF_LIFE_MS = 259200000; // 3 days
  const FREC_MAX_BONUS = 40;
  const FREC_GLOBAL_WEIGHT = 0.35;
  const FREC_MAX_SCORE = 1000;
  const FREC_FUTURE_SKEW_MS = 60000;
  const FREC_PORTABLE_KEY_RE = /^(?:cmd|menu|set|pref|help|insert|action|view|tool|panel):/;
  const isPortableKey = key => typeof key === "string" && FREC_PORTABLE_KEY_RE.test(key.trim());

  function createFrecency(raw, nowMs, opts) {
    const o = plain(opts) ? opts : {};
    const keyPattern = o.keyPattern === null
      ? null
      : (o.keyPattern instanceof RegExp ? o.keyPattern : FREC_PORTABLE_KEY_RE);
    const maxEntries = finite(o.maxEntries) && o.maxEntries >= 1
      ? Math.floor(o.maxEntries)
      : FREC_MAX_ENTRIES;
    const halfLifeMs = finite(o.halfLifeMs) && o.halfLifeMs > 0
      ? o.halfLifeMs
      : FREC_HALF_LIFE_MS;

    const keyAllowed = k => {
      if (!k) return false;
      if (keyPattern === null) return true;
      if (keyPattern.global || keyPattern.sticky) keyPattern.lastIndex = 0;
      return keyPattern.test(k);
    };

    // Map<compositeKey, { ctx, key, score, ts }> ordered LRU (oldest first)
    const entries = new Map();
    // Secondary index Map<key, Set<compositeKey>> for O(contexts-per-key) global fallback
    const byKey = new Map();

    const makeId = (ctx, key) => ctx + "\0" + key;

    function addIndex(key, id) {
      let set = byKey.get(key);
      if (!set) { set = new Set(); byKey.set(key, set); }
      set.add(id);
    }

    function removeIndex(key, id) {
      const set = byKey.get(key);
      if (!set) return;
      set.delete(id);
      if (set.size === 0) byKey.delete(key);
    }

    function decayed(entry, now) {
      const dt = Math.max(0, now - entry.ts);
      if (dt === 0) return entry.score;
      return entry.score * Math.pow(0.5, dt / halfLifeMs);
    }

    if (Array.isArray(raw)) {
      const maxTs = (finite(nowMs) ? nowMs : Date.now()) + FREC_FUTURE_SKEW_MS;
      for (const row of raw) {
        if (entries.size >= maxEntries) break;
        if (!Array.isArray(row) || row.length < 4) continue;
        const ctx = cleanKey(row[0], 48);
        const key = cleanKey(row[1], 96);
        const rawScore = row[2];
        const rawTs = row[3];
        if (!keyAllowed(key) || !finite(rawScore) || rawScore <= 0 || !finite(rawTs)) continue;
        const score = clamp(rawScore, 0, FREC_MAX_SCORE);
        const ts = Math.min(rawTs, maxTs);
        const id = makeId(ctx, key);
        if (entries.has(id)) entries.delete(id);
        entries.set(id, { ctx, key, score, ts });
        addIndex(key, id);
      }
    }

    function record(context, key, nowMs) {
      const ctx = cleanKey(context, 48);
      const k = cleanKey(key, 96);
      if (!keyAllowed(k)) return false;
      const now = finite(nowMs) ? nowMs : Date.now();
      const id = makeId(ctx, k);
      const existing = entries.get(id);
      let nextScore = 1;
      if (existing) {
        nextScore = clamp(decayed(existing, now) + 1, 0, FREC_MAX_SCORE);
        entries.delete(id);
      } else {
        if (entries.size >= maxEntries) {
          const oldestId = entries.keys().next().value;
          if (oldestId !== undefined) {
            const old = entries.get(oldestId);
            entries.delete(oldestId);
            if (old) removeIndex(old.key, oldestId);
          }
        }
        addIndex(k, id);
      }
      entries.set(id, { ctx, key: k, score: nextScore, ts: now });
      return true;
    }

    function bonus(context, key, nowMs) {
      const ctx = cleanKey(context, 48);
      const k = cleanKey(key, 96);
      if (!keyAllowed(k)) return 0;
      const set = byKey.get(k);
      if (!set || set.size === 0) return 0;
      const now = finite(nowMs) ? nowMs : Date.now();
      const targetId = makeId(ctx, k);
      let ctxScore = 0;
      let otherScore = 0;
      for (const id of set) {
        const e = entries.get(id);
        if (!e) continue;
        const s = decayed(e, now);
        if (id === targetId) ctxScore = s;
        else otherScore += s;
      }
      const blended = ctxScore * 1.0 + otherScore * FREC_GLOBAL_WEIGHT;
      if (blended <= 0) return 0;
      return round2(clamp(FREC_MAX_BONUS * (blended / (blended + 3)), 0, FREC_MAX_BONUS));
    }

    function del(context, key) {
      const ctx = cleanKey(context, 48);
      const k = cleanKey(key, 96);
      if (!k) return false;
      const id = makeId(ctx, k);
      if (!entries.delete(id)) return false;
      removeIndex(k, id);
      return true;
    }

    function serialize() {
      const out = [];
      for (const e of entries.values()) {
        out.push([e.ctx, e.key, round4(e.score), Math.round(e.ts)]);
      }
      return out;
    }

    return {
      record,
      bonus,
      delete: del,
      size: () => entries.size,
      serialize
    };
  }

  const ContextFrecency = Object.freeze({
    MAX_ENTRIES: FREC_MAX_ENTRIES,
    HALF_LIFE_MS: FREC_HALF_LIFE_MS,
    MAX_BONUS: FREC_MAX_BONUS,
    GLOBAL_WEIGHT: FREC_GLOBAL_WEIGHT,
    MAX_SCORE: FREC_MAX_SCORE,
    PORTABLE_KEY_RE: FREC_PORTABLE_KEY_RE,
    isPortableKey,
    create: createFrecency,
    createFrecency
  });

  // ------------------------------------------------------------------ MarkovTable
  const MARKOV_MAX_STATES = 32;
  const MARKOV_MAX_TARGETS = 8;
  const MARKOV_DECAY = 0.95;
  const MARKOV_DECAY_AFTER = 200;

  function createMarkov(raw) {
    // Map<from, { targets: Map<to, weight>, total: number }>
    const states = new Map();

    if (plain(raw)) {
      for (const [fromRaw, targetsRaw] of Object.entries(raw)) {
        if (states.size >= MARKOV_MAX_STATES) break;
        const from = cleanKey(fromRaw, 48);
        if (!from || !plain(targetsRaw)) continue;
        const targets = new Map();
        let total = 0;
        const pairs = Object.entries(targetsRaw)
          .map(([t, w]) => [cleanKey(t, 48), w])
          .filter(([t, w]) => t && t !== from && finite(w) && w > 0)
          .sort((a, b) => b[1] - a[1])
          .slice(0, MARKOV_MAX_TARGETS);
        for (const [to, w] of pairs) {
          targets.set(to, w);
          total += w;
        }
        if (targets.size > 0) states.set(from, { targets, total });
      }
    }

    function record(fromRaw, toRaw) {
      const from = cleanKey(fromRaw, 48);
      const to = cleanKey(toRaw, 48);
      if (!from || !to || from === to) return false;
      let st = states.get(from);
      if (st) {
        states.delete(from);
      } else {
        if (states.size >= MARKOV_MAX_STATES) {
          const oldest = states.keys().next().value;
          if (oldest !== undefined) states.delete(oldest);
        }
        st = { targets: new Map(), total: 0 };
      }
      const nextWeight = (st.targets.get(to) || 0) + 1;
      st.targets.set(to, nextWeight);
      st.total += 1;

      if (st.targets.size > MARKOV_MAX_TARGETS) {
        let minKey = null;
        let minVal = Infinity;
        for (const [k, w] of st.targets) {
          if (k === to) continue;
          if (w < minVal) { minVal = w; minKey = k; }
        }
        if (minKey !== null) {
          st.targets.delete(minKey);
          let sum = 0;
          for (const w of st.targets.values()) sum += w;
          st.total = sum;
        }
      }

      if (st.total > MARKOV_DECAY_AFTER) {
        let sum = 0;
        for (const [k, w] of st.targets) {
          const nw = w * MARKOV_DECAY;
          st.targets.set(k, nw);
          sum += nw;
        }
        st.total = sum;
      }

      states.set(from, st);
      return true;
    }

    function predict(fromRaw, opts) {
      const from = cleanKey(fromRaw, 48);
      if (!from) return [];
      const o = plain(opts) ? opts : {};
      const minProb = finite(o.minProb) ? o.minProb : 0.25;
      const minSamples = finite(o.minSamples) ? o.minSamples : 4;
      const st = states.get(from);
      if (!st || st.total < minSamples) return [];
      const out = [];
      for (const [to, w] of st.targets) {
        const prob = w / st.total;
        if (prob >= minProb) {
          out.push({ to, prob: round3(prob), count: round2(w) });
        }
      }
      out.sort((a, b) => b.prob - a.prob || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
      return out;
    }

    function top(limit = 5) {
      const lim = finite(limit) && limit > 0 ? Math.floor(limit) : 5;
      const all = [];
      for (const [from, st] of states) {
        if (st.total <= 0) continue;
        for (const [to, w] of st.targets) {
          all.push({ from, to, prob: round3(w / st.total), count: round2(w) });
        }
      }
      all.sort((a, b) => b.count - a.count || b.prob - a.prob || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
      return all.slice(0, lim);
    }

    function serialize() {
      const out = Object.create(null);
      for (const [from, st] of states) {
        if (FORBIDDEN_KEYS.has(from)) continue;
        const obj = Object.create(null);
        for (const [to, w] of st.targets) {
          if (!FORBIDDEN_KEYS.has(to)) obj[to] = round3(w);
        }
        out[from] = obj;
      }
      return out;
    }

    return { record, predict, top, serialize };
  }

  const MarkovTable = Object.freeze({
    MAX_STATES: MARKOV_MAX_STATES,
    MAX_TARGETS: MARKOV_MAX_TARGETS,
    DECAY: MARKOV_DECAY,
    DECAY_AFTER: MARKOV_DECAY_AFTER,
    create: createMarkov,
    createMarkov
  });

  // ------------------------------------------------------------------ NamingPrior
  // Stores ONLY style tokens aligned with NetIntentIndex STYLES, NEVER arbitrary raw net names.
  const NAMING_MAX_VALUES = 16;
  const MAX_NAMING_COUNT = 1000;
  const RAIL_STEMS = "VDDCORE|VCCINT|VCCAUX|VDDIO|VCCIO|IOVDD|VBATT|VMAIN|VCORE|VDDA|VDDD|VCCA|VCCD|VDDQ|VCCQ|VBUS|VUSB|VSYS|VBAT|BATT|VOUT|VREG|VAUX|VREF|AVDD|DVDD|PVDD|AVCC|DVCC|PVCC|VLED|VMOT|VDD|VCC|VEE|VIN|VIO|VTT|VPP|PWR|V";
  const RAIL_STEM_RE = new RegExp("^(?:(?:" + RAIL_STEMS + ")[_\\-.])?$");
  const RAIL_SIGN_SET = new Set(["", "+", "P", "PP"]);
  const RAIL_MARK_SET = new Set(["V", "."]);
  const RAIL_SINGLE_RE = new RegExp("^(?:(?:" + RAIL_STEMS + ")[_\\-.])?(?:\\+|PP|P)?\\d+(?:V\\d*|\\.\\d+V)$");
  const ACTIVE_LOW_TOKENS = new Set([
    "\\", "~{}", "/", "!", "#", "n", "_N", "n suffix", "_B", "_L", "X"
  ]);
  const PAIR_TOKENS = new Set([
    "P/N", "P/M", "+/-", "A/B", "t/c", "T/C", "H/L", "DP/DM", "DP/DN", "POS/NEG", "PLUS/MINUS"
  ]);
  const PAIR_CANONICAL_UPPER = new Map();
  for (const tok of PAIR_TOKENS) {
    const u = tok.toUpperCase();
    if (!PAIR_CANONICAL_UPPER.has(u) || tok === u) PAIR_CANONICAL_UPPER.set(u, tok);
  }
  const BUS_TOKENS = new Set(["n", "_", "-", ".", "[n]"]);
  const CASE_TOKENS = new Set(["upper", "mixed"]);
  const LONE_N_TOKENS = new Set(["activeLow", "pair"]);

  function renderRailSample(v, s) {
    const whole = Number.isInteger(v);
    const dot = String(v);
    const body = s.mark === "." ? dot + "V" : whole ? v + (s.zero ? "V0" : "V") : dot.replace(".", "V");
    return s.stem + s.sign + body;
  }

  function sanitizeRail(val) {
    if (typeof val === "string") {
      const s = val.trim();
      if (!s || s.length > 32) return null;
      const parts = s.split(/\s*·\s*/);
      if (parts.length < 1 || parts.length > 2) return null;
      for (const p of parts) {
        if (!RAIL_SINGLE_RE.test(p)) return null;
      }
      const norm = parts.join(" · ");
      return { key: norm, value: norm };
    }
    if (plain(val)) {
      const stem = typeof val.stem === "string" ? val.stem.trim().toUpperCase() : "";
      if (stem.length > 10 || !RAIL_STEM_RE.test(stem)) return null;
      const sign = typeof val.sign === "string" ? val.sign.trim().toUpperCase() : "";
      if (!RAIL_SIGN_SET.has(sign)) return null;
      const mark = val.mark == null || val.mark === "" ? "V" : String(val.mark).trim();
      if (!RAIL_MARK_SET.has(mark)) return null;
      const zero = Boolean(val.zero);
      const id = renderRailSample(3.3, { stem, sign, mark, zero }) + " · " + renderRailSample(5, { stem, sign, mark, zero });
      const clean = { id, sign, mark, zero, stem };
      return { key: id, value: clean };
    }
    return null;
  }

  function sanitizeActiveLow(val) {
    if (typeof val !== "string") return null;
    const s = val.trim();
    if (!s || s.length > 16 || !ACTIVE_LOW_TOKENS.has(s)) return null;
    return s;
  }

  function sanitizePair(val) {
    if (typeof val !== "string") return null;
    const s = val.trim();
    if (!s || s.length > 16) return null;
    if (PAIR_TOKENS.has(s)) return s;
    const parts = s.split("/");
    if (parts.length !== 2) return null;
    const norm = parts[0].trim() + "/" + parts[1].trim();
    if (PAIR_TOKENS.has(norm)) return norm;
    return PAIR_CANONICAL_UPPER.get(norm.toUpperCase()) || null;
  }

  function sanitizeBus(val) {
    if (typeof val !== "string") return null;
    const s = val.trim();
    if (!s || s.length > 16 || !BUS_TOKENS.has(s)) return null;
    return s;
  }

  function sanitizeCase(val) {
    if (typeof val !== "string") return null;
    const s = val.trim().toLowerCase();
    return CASE_TOKENS.has(s) ? s : null;
  }

  function sanitizeLoneN(val) {
    if (typeof val !== "string") return null;
    const s = val.trim();
    return LONE_N_TOKENS.has(s) ? s : null;
  }

  function createNamingPrior(raw) {
    // Each slot maps tokenKey -> { value, count }
    const slots = {
      rail: new Map(),
      activeLow: new Map(),
      pair: new Map(),
      bus: new Map(),
      case: new Map(),
      loneN: new Map()
    };

    function bump(slotMap, key, value, delta) {
      const safeDelta = clamp(Math.floor(delta), 1, MAX_NAMING_COUNT);
      const existing = slotMap.get(key);
      if (existing) {
        existing.count = clamp(existing.count + safeDelta, 1, MAX_NAMING_COUNT);
        if (plain(value)) existing.value = value;
      } else {
        if (slotMap.size >= NAMING_MAX_VALUES) {
          let minK = null, minC = Infinity;
          for (const [k, e] of slotMap) {
            if (e.count < minC) { minC = e.count; minK = k; }
          }
          if (minK !== null) slotMap.delete(minK);
        }
        slotMap.set(key, { value, count: safeDelta });
      }
    }

    if (plain(raw)) {
      if (Array.isArray(raw.rail)) {
        let seen = 0;
        for (const item of raw.rail) {
          if (seen >= NAMING_MAX_VALUES) break;
          seen++;
          if (!plain(item) || !finite(item.count) || item.count < 1) continue;
          const sr = sanitizeRail(item.value);
          const cnt = clamp(Math.floor(item.count), 1, MAX_NAMING_COUNT);
          if (sr) bump(slots.rail, sr.key, sr.value, cnt);
        }
      }
      const simpleSpecs = [
        ["activeLow", sanitizeActiveLow],
        ["pair", sanitizePair],
        ["bus", sanitizeBus],
        ["case", sanitizeCase],
        ["loneN", sanitizeLoneN]
      ];
      for (const [slotName, sanitizer] of simpleSpecs) {
        const src = raw[slotName];
        if (!plain(src)) continue;
        let seen = 0;
        for (const [tok, count] of Object.entries(src)) {
          if (seen >= NAMING_MAX_VALUES) break;
          seen++;
          if (FORBIDDEN_KEYS.has(tok) || !finite(count) || count < 1) continue;
          const clean = sanitizer(tok);
          const cnt = clamp(Math.floor(count), 1, MAX_NAMING_COUNT);
          if (clean) bump(slots[slotName], clean, clean, cnt);
        }
      }
    }

    function observe(effectiveConventions) {
      if (!plain(effectiveConventions)) return false;
      let changed = false;

      if (effectiveConventions.rail != null) {
        const sr = sanitizeRail(effectiveConventions.rail);
        if (sr) { bump(slots.rail, sr.key, sr.value, 1); changed = true; }
      }
      if (effectiveConventions.activeLow != null) {
        const al = sanitizeActiveLow(effectiveConventions.activeLow);
        if (al) { bump(slots.activeLow, al, al, 1); changed = true; }
      }
      const pairInput = effectiveConventions.pair != null
        ? effectiveConventions.pair
        : Array.isArray(effectiveConventions.pairs) ? effectiveConventions.pairs[0] : null;
      if (pairInput != null) {
        const pr = sanitizePair(pairInput);
        if (pr) { bump(slots.pair, pr, pr, 1); changed = true; }
      }
      if (effectiveConventions.bus != null) {
        const bs = sanitizeBus(effectiveConventions.bus);
        if (bs) { bump(slots.bus, bs, bs, 1); changed = true; }
      }
      const caseInput = effectiveConventions.case != null
        ? effectiveConventions.case
        : effectiveConventions.upper === true ? "upper" : null;
      if (caseInput != null) {
        const cs = sanitizeCase(caseInput);
        if (cs) { bump(slots.case, cs, cs, 1); changed = true; }
      }
      if (effectiveConventions.loneN != null) {
        const ln = sanitizeLoneN(effectiveConventions.loneN);
        if (ln) { bump(slots.loneN, ln, ln, 1); changed = true; }
      }
      return changed;
    }

    function winner(slotMap, minCount) {
      let best = null;
      let bestKey = "";
      let bestCount = 0;
      for (const [k, e] of slotMap) {
        if (e.count < minCount) continue;
        if (e.count > bestCount || (e.count === bestCount && k < bestKey)) {
          best = e;
          bestKey = k;
          bestCount = e.count;
        }
      }
      return best;
    }

    function cloneVal(v) {
      return plain(v) ? { ...v } : v;
    }

    function prior(opts) {
      const o = plain(opts) ? opts : {};
      const minCount = finite(o.minCount) && o.minCount > 0 ? o.minCount : 1;
      const pick = slotMap => {
        const w = winner(slotMap, minCount);
        return w ? cloneVal(w.value) : null;
      };
      return {
        rail: pick(slots.rail),
        activeLow: pick(slots.activeLow),
        pair: pick(slots.pair),
        bus: pick(slots.bus),
        case: pick(slots.case),
        loneN: pick(slots.loneN)
      };
    }

    function describe() {
      const lines = [];
      const add = (label, slotMap, fmt) => {
        const w = winner(slotMap, 1);
        if (!w) return;
        const text = fmt ? fmt(w.value) : String(w.value);
        lines.push(`${label}: ${text} (${w.count})`);
      };
      add("Rails", slots.rail, v => plain(v) ? v.id : String(v));
      add("Active-low", slots.activeLow);
      add("Diff pairs", slots.pair);
      add("Buses", slots.bus);
      add("Case", slots.case);
      add("Lone _N", slots.loneN);
      return lines;
    }

    function serialize() {
      const rail = [];
      for (const e of slots.rail.values()) {
        rail.push({ value: cloneVal(e.value), count: e.count });
      }
      const pack = slotMap => {
        const obj = Object.create(null);
        for (const [k, e] of slotMap) {
          if (!FORBIDDEN_KEYS.has(k)) obj[k] = e.count;
        }
        return obj;
      };
      return {
        rail,
        activeLow: pack(slots.activeLow),
        pair: pack(slots.pair),
        bus: pack(slots.bus),
        case: pack(slots.case),
        loneN: pack(slots.loneN)
      };
    }

    return { observe, prior, describe, serialize };
  }

  const NamingPrior = Object.freeze({
    sanitizeRail,
    sanitizeActiveLow,
    sanitizePair,
    sanitizeBus,
    sanitizeCase,
    sanitizeLoneN,
    create: createNamingPrior,
    createNamingPrior
  });

  return Object.freeze({
    LogHistogram,
    ThresholdController,
    SuppressionGate,
    ContextFrecency,
    MarkovTable,
    NamingPrior,
    createHistogram,
    createController,
    createSuppression,
    createFrecency,
    createMarkov,
    createNamingPrior
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptiveStats;
