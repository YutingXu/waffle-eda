"use strict";

const assert = require("node:assert/strict");
const Stats = require("../../app/shared/adaptive/adaptive-stats.js");
const Adaptive = require("../../app/shell/workbench/adaptive.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log("  ok:", name);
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

// Helper: in-memory localStorage mock
function makeStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: i => Array.from(map.keys())[i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    _map: map
  };
}

// Helper: save/restore global properties safely
const HOST_SLOTS = { WafflePrefs: "prefs", WaffleNavHost: "editor", WaffleI18n: "i18n", WafflePower: "power" };
function withGlobals(overrides, fn) {
  const saved = new Map();
  const savedSlots = new Map();
  const host = globalThis.WaffleKernelHost;
  for (const [k, v] of Object.entries(overrides)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, k);
    saved.set(k, desc);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    if (host && HOST_SLOTS[k]) savedSlots.set(HOST_SLOTS[k], host.provide(HOST_SLOTS[k], v));
  }
  const restore = () => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    if (host) for (const [slot, prev] of savedSlots) host.provide(slot, prev);
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

async function main() {
  console.log("WaffleAdaptiveStats tests:");

  await test("LogHistogram: empty behavior, outlier rejection, clamping, quantile interpolation, mean, simulateHitRate", () => {
    const h = Stats.createHistogram();
    assert.equal(h.count(), 0);
    assert.equal(h.totalWeight(), 0);
    assert.equal(h.quantile(0.5), null);
    assert.equal(h.mean(), null);
    assert.equal(h.simulateHitRate(100), null);

    // Reject invalid / outliers
    assert.equal(h.add(NaN), false);
    assert.equal(h.add(Infinity), false);
    assert.equal(h.add(-5), false);
    assert.equal(h.add(30001), false);
    assert.equal(h.count(), 0);

    // Clamping to [16, 4096]
    assert.equal(h.add(2), true);     // clamped to 16
    assert.equal(h.add(25000), true); // clamped to 4096
    assert.equal(h.count(), 2);
    assert.ok(h.quantile(0) >= 16 && h.quantile(0) <= 16.01);
    assert.ok(h.quantile(1) >= 4095.9 && h.quantile(1) <= 4096.01);

    // Accurate median on bimodal / uniform log data
    const h2 = Stats.createHistogram();
    for (let i = 0; i < 40; i++) h2.add(100);
    for (let i = 0; i < 40; i++) h2.add(400);
    const p25 = h2.quantile(0.25);
    const p75 = h2.quantile(0.75);
    assert.ok(p25 > 75 && p25 < 130, `expected p25 near 100, got ${p25}`);
    assert.ok(p75 > 320 && p75 < 460, `expected p75 near 400, got ${p75}`);
    assert.ok(h2.mean() > 200 && h2.mean() < 300, `expected mean near 250, got ${h2.mean()}`);

    // simulateHitRate monotonicity and values
    assert.equal(h2.simulateHitRate(10), 1);
    assert.equal(h2.simulateHitRate(5000), 0);
    const hr200 = h2.simulateHitRate(200);
    assert.ok(Math.abs(hr200 - 0.5) < 0.05, `expected ~0.5 hit rate at 200ms, got ${hr200}`);
    assert.ok(h2.simulateHitRate(80) > hr200);
    assert.ok(hr200 > h2.simulateHitRate(500));

    // Round-trip serialization
    const raw = h2.serialize();
    assert.equal(raw.b.length, 24);
    assert.equal(raw.n, 80);
    const h3 = Stats.createHistogram(raw);
    assert.equal(h3.count(), 80);
    assert.ok(Math.abs(h3.quantile(0.5) - h2.quantile(0.5)) < 1e-3);
    assert.ok(Math.abs(h3.simulateHitRate(200) - hr200) < 1e-3);
  });

  await test("LogHistogram: decay keeps totalWeight bounded past DECAY_AFTER", () => {
    const h = Stats.createHistogram();
    for (let i = 0; i < 250; i++) h.add(100);
    assert.equal(h.count(), 250);
    assert.ok(h.totalWeight() <= 201 && h.totalWeight() >= 198, `weight=${h.totalWeight()}`);

    // Shift distribution to 1000ms: after enough samples median moves toward 1000ms
    for (let i = 0; i < 300; i++) h.add(1000);
    assert.ok(h.quantile(0.5) > 700, `expected median shifted >700ms after decay, got ${h.quantile(0.5)}`);
  });

  await test("ThresholdController: closed-loop adaptation and clamping [0.20, 0.70]", () => {
    const c = Stats.createController();
    assert.equal(c.quantile(), 0.45);
    assert.equal(c.hitRate(), null);
    assert.equal(c.lateRate(), null);

    // Fewer than 8 hit+miss events should not move q
    for (let i = 0; i < 7; i++) c.record("miss", { wastedMs: 10 });
    assert.equal(c.quantile(), 0.45);

    // 8th miss drops hitRate = 0 < 0.55 -> nudges q up by 0.05
    c.record("miss", { wastedMs: 10 });
    assert.equal(c.quantile(), 0.50);

    // Cooldown of 4 events prevents immediate bang-bang jump on consecutive misses
    for (let i = 0; i < 3; i++) c.record("miss", { wastedMs: 5 });
    assert.equal(c.quantile(), 0.50, "cooldown holds q steady for 3 events after adjust");
    c.record("miss", { wastedMs: 5 });
    assert.equal(c.quantile(), 0.55, "4th event after adjust permits next +0.05 step");

    // Sustained misses clamp at 0.70
    for (let i = 0; i < 20; i++) c.record("miss", { wastedMs: 5 });
    assert.equal(c.quantile(), 0.70);

    // Fresh controller: high hit rate (>0.80) + high late rate (>0.30) nudges q down to 0.20
    const c2 = Stats.createController();
    for (let i = 0; i < 10; i++) c2.record("hit", { savedMs: 50 });
    assert.equal(c2.quantile(), 0.45); // lateRate is 0, so stays steady
    for (let i = 0; i < 12; i++) c2.record("late");
    assert.ok(c2.quantile() < 0.45, `expected q to decrease, got ${c2.quantile()}`);
    for (let i = 0; i < 24; i++) c2.record("late");
    assert.equal(c2.quantile(), 0.20);

    const sum = c2.summary();
    assert.equal(sum.q, 0.20);
    assert.equal(sum.savedMs, 500);
    assert.ok(sum.hitRate === 1);
    assert.ok(sum.lateRate > 0.3);

    // Round-trip serialization
    const c3 = Stats.createController(c2.serialize());
    assert.equal(c3.quantile(), 0.20);
    assert.equal(c3.samples(), c2.samples());
  });

  await test("SuppressionGate: velocity gating, quiet backoff, recovery on accept, context cap", () => {
    const g = Stats.createSuppression();

    // High velocity always suppresses
    const moving = g.evaluate("pad", { velocityPxPerMs: 0.6, settledMs: 500, baseDwellMs: 60 });
    assert.equal(moving.show, false);
    assert.equal(moving.suppressed, true);
    assert.equal(moving.reason, "moving");
    assert.equal(moving.dwellMs, 80); // Math.max(baseDwellMs, 80)

    // Normal settled pointer shows immediately
    const ok = g.evaluate("pad", { velocityPxPerMs: 0.1, settledMs: 80, baseDwellMs: 80 });
    assert.equal(ok.show, true);
    assert.equal(ok.suppressed, false);
    assert.equal(ok.reason, "ok");

    // Repeated dismiss + quickUndo triggers quiet mode
    for (let i = 0; i < 6; i++) {
      g.record("pad", "shown");
      g.record("pad", i < 4 ? "dismiss" : "quickUndo");
    }
    const quietShort = g.evaluate("pad", { velocityPxPerMs: 0.05, settledMs: 100, baseDwellMs: 120 });
    assert.equal(quietShort.show, false);
    assert.equal(quietShort.suppressed, true);
    assert.equal(quietShort.reason, "quiet");
    assert.ok(quietShort.dwellMs > 120 && quietShort.dwellMs <= 360, `dwellMs=${quietShort.dwellMs}`);

    // Waiting long enough (>= scaledDwell) allows showing
    const quietLong = g.evaluate("pad", { velocityPxPerMs: 0.05, settledMs: 400, baseDwellMs: 120 });
    assert.equal(quietLong.show, true);
    assert.equal(quietLong.suppressed, false);

    // Cap at 360ms even with large baseDwellMs
    const capped = g.evaluate("pad", { velocityPxPerMs: 0, settledMs: 50, baseDwellMs: 250 });
    assert.equal(capped.dwellMs, 360);

    // Recovery on repeated accepts
    for (let i = 0; i < 15; i++) {
      g.record("pad", "shown");
      g.record("pad", "accept");
    }
    const recovered = g.evaluate("pad", { velocityPxPerMs: 0.05, settledMs: 120, baseDwellMs: 120 });
    assert.equal(recovered.show, true);
    assert.equal(recovered.suppressed, false);
    assert.equal(recovered.reason, "ok");

    // Max 32 contexts cap
    const g2 = Stats.createSuppression();
    for (let i = 0; i < 45; i++) g2.record("ctx-" + i, "shown");
    assert.equal(Object.keys(g2.stats()).length, 32);
    assert.equal(Object.keys(g2.serialize()).length, 32);

    // Round-trip
    const g3 = Stats.createSuppression(g.serialize());
    assert.deepEqual(g3.stats("pad"), g.stats("pad"));
  });

  await test("ContextFrecency: context vs global bonus, half-life decay, 300-entry LRU cap", () => {
    const f = Stats.createFrecency();
    const t0 = 1_700_000_000_000;
    const HALF_LIFE = 259200000; // 3 days

    f.record("pcb", "cmd:route", t0);
    f.record("pcb", "cmd:route", t0 + 1000);
    const sameCtx = f.bonus("pcb", "cmd:route", t0 + 2000);
    const otherCtx = f.bonus("sch", "cmd:route", t0 + 2000);
    assert.ok(sameCtx > otherCtx, `expected sameCtx (${sameCtx}) > otherCtx (${otherCtx})`);
    assert.ok(otherCtx > 0, "global fallback should give positive bonus");
    assert.ok(sameCtx <= 40 && otherCtx <= 40);

    // Time decay after 3 days (1 half-life) and 15 days (5 half-lives)
    const after3d = f.bonus("pcb", "cmd:route", t0 + 2000 + HALF_LIFE);
    const after15d = f.bonus("pcb", "cmd:route", t0 + 2000 + HALF_LIFE * 5);
    assert.ok(after3d < sameCtx, `expected decay: ${after3d} < ${sameCtx}`);
    assert.ok(after15d < after3d, `expected further decay: ${after15d} < ${after3d}`);

    // 300-entry LRU cap (only portable prefixed keys allowed)
    const f2 = Stats.createFrecency();
    for (let i = 0; i < 350; i++) f2.record("pcb", "cmd:item-" + i, t0 + i * 10);
    assert.equal(f2.size(), 300);
    assert.equal(f2.bonus("pcb", "cmd:item-0", t0 + 4000), 0); // evicted
    assert.ok(f2.bonus("pcb", "cmd:item-349", t0 + 4000) > 0); // kept

    // Round-trip
    const f3 = Stats.createFrecency(f.serialize(), t0 + 2000);
    assert.equal(f3.bonus("pcb", "cmd:route", t0 + 2000), sameCtx);
  });

  await test("MarkovTable: predictions, thresholds, state/target caps, decay", () => {
    const m = Stats.createMarkov();
    assert.equal(m.record("route", "route"), false); // self-transition ignored

    for (let i = 0; i < 3; i++) m.record("route", "via");
    assert.deepEqual(m.predict("route"), []); // below minSamples=4

    m.record("route", "via");
    m.record("route", "measure"); // 4 via (0.8), 1 measure (0.2 < 0.25)
    const preds = m.predict("route");
    assert.equal(preds.length, 1);
    assert.equal(preds[0].to, "via");
    assert.equal(preds[0].prob, 0.8);

    // Lower minProb reveals measure
    const allPreds = m.predict("route", { minProb: 0.1, minSamples: 4 });
    assert.equal(allPreds.length, 2);
    assert.equal(allPreds[1].to, "measure");

    // Target cap = 8 per state
    for (let i = 0; i < 15; i++) m.record("sch", "tool-" + i);
    const ser = m.serialize();
    assert.ok(Object.keys(ser.sch).length <= 8);

    // State cap = 32
    for (let i = 0; i < 45; i++) m.record("state-" + i, "next-" + i);
    assert.ok(Object.keys(m.serialize()).length <= 32);

    // Decay past 200 transitions keeps weights bounded
    const m2 = Stats.createMarkov();
    for (let i = 0; i < 260; i++) m2.record("a", "b");
    const s2 = m2.serialize();
    assert.ok(s2.a.b <= 205, `expected decayed weight <= 205, got ${s2.a.b}`);

    // top() and round-trip
    const topList = m.top(3);
    assert.ok(topList.length <= 3 && topList.length > 0);
    const m3 = Stats.createMarkov(m.serialize());
    assert.deepEqual(m3.top(3), topList);
  });

  await test("NamingPrior: accepts style tokens and strictly rejects arbitrary net names", () => {
    const np = Stats.createNamingPrior();

    // Reject raw net names in every slot
    const bad = np.observe({
      rail: "NET_VCC_MOTOR_BRIDGE_48V",
      activeLow: "SPI_CS_N",
      pair: "USB_DP/USB_DM",
      bus: "DATA_BUS_0",
      case: "SCREAMING_NET",
      loneN: "RESET_N",
      stems: { rail: ["SECRET_RAIL"] },
      netNames: ["U1_PIN3_SECRET"]
    });
    assert.equal(bad, false);
    assert.deepEqual(np.prior(), { rail: null, activeLow: null, pair: null, bus: null, case: null, loneN: null });

    // Also reject rail object with arbitrary secret stem
    assert.equal(np.observe({ rail: { stem: "MOTOR_BRIDGE_", sign: "+", mark: "V", zero: false } }), false);

    // Accept valid style tokens (both direct and NetIntentIndex effective shape)
    assert.equal(np.observe({
      rail: { stem: "", sign: "+", mark: ".", zero: false },
      activeLow: "_N",
      pairs: ["P/N"],
      bus: "[n]",
      upper: true,
      loneN: "activeLow"
    }), true);
    assert.equal(np.observe({
      rail: "+3.3V · +5V",
      activeLow: "_N",
      pair: "P/N",
      bus: "[n]",
      case: "upper",
      loneN: "activeLow"
    }), true);

    const p = np.prior({ minCount: 2 });
    assert.equal(p.activeLow, "_N");
    assert.equal(p.pair, "P/N");
    assert.equal(p.bus, "[n]");
    assert.equal(p.case, "upper");
    assert.equal(p.loneN, "activeLow");
    assert.ok(p.rail !== null);

    // Ensure raw net names never appear in serialized JSON or describe()
    const json = JSON.stringify(np.serialize());
    assert.ok(!json.includes("SECRET") && !json.includes("MOTOR") && !json.includes("SPI_CS"));
    assert.ok(np.describe().length === 6);

    // Tampered storage is sanitized on reload
    const tampered = {
      rail: [{ value: "RAW_NET_NAME_123", count: 99 }],
      activeLow: { "RESET_N": 50, "_B": 2 },
      pair: { "CAN_TX/CAN_RX": 10, "DP/DM": 3 },
      bus: { "ADDR_0": 10, "_": 4 },
      case: { "weird": 10, "mixed": 2 },
      loneN: { "hack": 10, "pair": 2 }
    };
    const cleaned = Stats.createNamingPrior(tampered);
    const cp = cleaned.prior();
    assert.equal(cp.rail, null);
    assert.equal(cp.activeLow, "_B");
    assert.equal(cp.pair, "DP/DM");
    assert.equal(cp.bus, "_");
    assert.equal(cp.case, "mixed");
    assert.equal(cp.loneN, "pair");
  });

  console.log("WaffleAdaptive runtime tests:");

  await test("WaffleAdaptive: default ON, pref opt-out, webdriver auto-disable & setTestEnabled", () => {
    const storage = makeStorage();
    const prefsMap = new Map();
    const mockPrefs = { get: k => prefsMap.get(k) };

    withGlobals({ localStorage: storage, WafflePrefs: mockPrefs, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.activeTimerCount(), 0);

      // Default ON for all domains
      for (const [k, v] of Object.entries(Adaptive.PREF_DEFAULTS)) {
        assert.equal(v, true, `${k} should default true`);
      }
      assert.equal(Adaptive.enabled(), true);
      assert.equal(Adaptive.enabled("timing"), true);
      assert.equal(Adaptive.enabled("prewarm"), true);
      assert.equal(Adaptive.enabled("suppression"), true);
      assert.equal(Adaptive.enabled("namingPrior"), true);
      assert.equal(Adaptive.enabled("contextualSearch"), true);

      // Single domain opt-out
      prefsMap.set("adaptive.timing", false);
      assert.equal(Adaptive.enabled("timing"), false);
      assert.equal(Adaptive.enabled("prewarm"), true);
      assert.equal(Adaptive.timing.record("pause", 120), false);
      assert.equal(Adaptive.timing.estimate("pause", { fallbackMs: 222 }), 222);

      // Master opt-out
      prefsMap.set("adaptive.timing", true);
      prefsMap.set("adaptive.enabled", false);
      assert.equal(Adaptive.enabled(), false);
      assert.equal(Adaptive.enabled("prewarm"), false);
    });

    // webdriver auto-disable + setTestEnabled override
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: true } }, () => {
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.enabled(), false);
      assert.equal(Adaptive.enabled("timing"), false);
      Adaptive.setTestEnabled(true);
      assert.equal(Adaptive.enabled(), true);
      assert.equal(Adaptive.enabled("timing"), true);
      Adaptive.setTestEnabled(false);
      assert.equal(Adaptive.enabled(), false);
      Adaptive.setTestEnabled(null);
    });
  });

  await test("WaffleAdaptive: timing, suppression, transitions, frecency, naming, persistence & ZERO IDLE TIMERS", () => {
    const storage = makeStorage();
    let now = 1_700_000_000_000;

    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setClock(() => now);
      assert.equal(Adaptive.activeTimerCount(), 0);

      // Timing records arm at most 1 debounced flush timer
      for (let i = 0; i < 12; i++) {
        assert.equal(Adaptive.timing.record("route.pause", 120 + i * 5, { tool: "route", pointerType: "mouse" }), true);
      }
      assert.equal(Adaptive.activeTimerCount(), 1, "should have exactly 1 debounced flush timer while dirty");

      const est = Adaptive.timing.estimate("route.pause", { tool: "route", pointerType: "mouse", consumer: "route-preview", fallbackMs: 300 });
      assert.ok(est >= 110 && est <= 180, `expected learned estimate near ~140ms, got ${est}`);
      assert.ok(Adaptive.timing.simulateHitRate("route.pause", { tool: "route", pointerType: "mouse", quantile: 0.5 }) > 0.4);
      assert.equal(Object.keys(Adaptive.timing.buckets()).length, 1);

      // Closed-loop controller shifts estimate upward on misses
      for (let i = 0; i < 12; i++) Adaptive.timing.recordOutcome("route-preview", "miss", { wastedMs: 12 });
      const estAfterMiss = Adaptive.timing.estimate("route.pause", { tool: "route", pointerType: "mouse", consumer: "route-preview" });
      assert.ok(estAfterMiss >= est, `expected higher threshold after misses: ${estAfterMiss} >= ${est}`);

      // Suppression, transitions, frecency, naming
      for (let i = 0; i < 6; i++) {
        Adaptive.suppression.record("route-suggest", "pad", "shown");
        Adaptive.suppression.record("route-suggest", "pad", "dismiss");
      }
      const suppEval = Adaptive.suppression.evaluate("route-suggest", "pad", { velocityPxPerMs: 0, settledMs: 90, baseDwellMs: 80 });
      assert.equal(suppEval.suppressed, true);
      assert.equal(suppEval.reason, "quiet");

      for (let i = 0; i < 5; i++) Adaptive.transitions.record("route", "via");
      assert.equal(Adaptive.transitions.predict("route")[0].to, "via");

      Adaptive.frecency.record("pcb", "action:drc");
      assert.ok(Adaptive.frecency.bonus("pcb", "action:drc") > 0);
      assert.equal(Adaptive.naming.observe({ activeLow: "_N", pair: "P/N", bus: "[n]", case: "upper", loneN: "activeLow" }), true);

      // Flush writes both keys and clears all timers
      Adaptive.flush();
      assert.equal(Adaptive.activeTimerCount(), 0, "0 active timers after flush()");
      assert.ok(storage.getItem(Adaptive.TIMING_KEY) !== null);
      assert.ok(storage.getItem(Adaptive.HABITS_KEY) !== null);

      // Simulate reload via _resetMemory() -> data persists from localStorage
      Adaptive._resetMemory();
      assert.equal(Adaptive.activeTimerCount(), 0);
      assert.equal(Adaptive.transitions.predict("route")[0].to, "via");
      assert.equal(Adaptive.naming.prior().activeLow, "_N");
      assert.ok(Adaptive.frecency.bonus("pcb", "action:drc") > 0);
      assert.equal(Adaptive.activeTimerCount(), 0, "read-only queries must never arm timers");
    });
  });

  await test("WaffleAdaptive: speculate concurrency caps, channel replacement, WafflePower.idle() gating & cancellation", async () => {
    const storage = makeStorage();
    let powerIdle = false;
    const powerListeners = new Set();
    const mockPower = {
      idle: () => powerIdle,
      onChange: fn => { powerListeners.add(fn); return () => powerListeners.delete(fn); },
      emit: () => { for (const f of [...powerListeners]) f(); }
    };

    await withGlobals({ localStorage: storage, WafflePower: mockPower, navigator: { webdriver: false } }, async () => {
      Adaptive._resetMemory();

      // 1. Power idle blocks non-immediate speculation
      powerIdle = true;
      const skipped = Adaptive.speculate({ channel: "a", run: () => "nope" });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, "power-idle");
      assert.equal(skipped.active(), false);
      assert.equal(powerListeners.size, 0, "no power listener when skipped");

      // Immediate priority still runs under power idle
      const imm = Adaptive.speculate({ channel: "imm", priority: "immediate", run: () => 42 });
      assert.equal(await imm.promise, 42);
      assert.equal(imm.active(), false);
      assert.equal(powerListeners.size, 0);

      // 2. Channel replacement (max 1 per channel)
      powerIdle = false;
      let a1Cancelled = false, a1Signal = null;
      let resolveA1, resolveA2, resolveB1, resolveC1;
      const a1 = Adaptive.speculate({
        channel: "route",
        signature: "v1",
        run: sig => { a1Signal = sig; return new Promise(r => { resolveA1 = r; }); },
        onCancel: () => { a1Cancelled = true; }
      });
      assert.equal(a1.active(), true);
      assert.equal(powerListeners.size, 1, "power listener attached while background job active");

      const a2 = Adaptive.speculate({
        channel: "route",
        signature: "v2",
        run: () => new Promise(r => { resolveA2 = r; })
      });
      assert.equal(a1Cancelled, true, "previous job on same channel cancelled");
      assert.equal(a1Signal.aborted, true);
      assert.equal(a1.active(), false);
      assert.equal(a2.active(), true);

      // 3. Global concurrency cap = 2 (starting 3rd cancels oldest active)
      let a2Cancelled = false;
      const b1 = Adaptive.speculate({
        channel: "pour",
        signature: "p1",
        run: () => new Promise(r => { resolveB1 = r; })
      });
      assert.equal(a2.active(), true);
      assert.equal(b1.active(), true);

      // Add onCancel tracking via fresh pair to test oldest eviction cleanly
      let oldCancelled = false;
      a2.cancel();
      b1.cancel();
      assert.equal(powerListeners.size, 0, "power listener detached when all jobs cancelled");

      const j1 = Adaptive.speculate({
        channel: "ch1",
        run: () => new Promise(r => { resolveA2 = r; }),
        onCancel: () => { oldCancelled = true; }
      });
      const j2 = Adaptive.speculate({
        channel: "ch2",
        run: () => new Promise(r => { resolveB1 = r; })
      });
      const j3 = Adaptive.speculate({
        channel: "ch3",
        run: () => new Promise(r => { resolveC1 = r; })
      });
      assert.equal(oldCancelled, true, "3rd global job evicts oldest active job");
      assert.equal(j1.active(), false);
      assert.equal(j2.active(), true);
      assert.equal(j3.active(), true);

      // 4. WafflePower flipping idle cancels all active background jobs & detaches listener
      let j2Cancelled = false, j3Cancelled = false;
      j2.cancel(); j3.cancel();
      const bg = Adaptive.speculate({
        channel: "bg",
        run: () => new Promise(() => {}),
        onCancel: () => { j2Cancelled = true; }
      });
      assert.equal(bg.active(), true);
      assert.equal(powerListeners.size, 1);

      powerIdle = true;
      mockPower.emit();
      assert.equal(j2Cancelled, true, "WafflePower idle cancels active background speculation");
      assert.equal(bg.active(), false);
      assert.equal(powerListeners.size, 0, "power listener detached once idle cancelled jobs");

      // Settle dangling resolvers so no open handles
      resolveA1?.(); resolveA2?.(); resolveB1?.(); resolveC1?.();
      assert.equal(Adaptive.activeTimerCount(), 0);
    });
  });

  await test("WaffleAdaptive: exportHabits omits timing, importHabits validates, clear scopes & domains", () => {
    const storage = makeStorage();

    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.clear("all");

      let domainResetCount = 0;
      const unreg = Adaptive.registerDomain("route-habits", {
        title: "Routing habits",
        describe: () => ["Prefers 45° corners (12 routes)"],
        reset: () => { domainResetCount++; }
      });

      // Populate both timing and habits
      for (let i = 0; i < 10; i++) Adaptive.timing.record("hover.pause", 150, { tool: "select", pointerType: "mouse" });
      for (let i = 0; i < 5; i++) Adaptive.transitions.record("select", "route");
      Adaptive.naming.observe({ activeLow: "_N", pair: "DP/DM", bus: "_", case: "upper", loneN: "pair" });
      Adaptive.frecency.record("sch", "insert:resistor", 1_700_000_000_000);
      Adaptive.flush();

      // describe() includes all sections + registered domains
      const desc = Adaptive.describe();
      assert.ok(desc.timing.length > 0);
      assert.ok(desc.transitions.length > 0);
      assert.ok(desc.naming.length > 0);
      assert.ok(desc.frecency.length > 0);
      assert.equal(desc.domains.length, 1);
      assert.equal(desc.domains[0].id, "route-habits");

      // exportHabits omits timing / transitions / suppression completely
      const exported = Adaptive.exportHabits();
      const parsed = JSON.parse(exported);
      assert.equal(parsed.format, Adaptive.HABITS_FORMAT);
      assert.equal(parsed.version, 1);
      assert.ok(parsed.naming);
      assert.ok(Array.isArray(parsed.frecency));
      assert.equal("histograms" in parsed, false);
      assert.equal("controllers" in parsed, false);
      assert.equal("suppression" in parsed, false);
      assert.equal("transitions" in parsed, false);
      assert.ok(!exported.includes("hover.pause"));

      // clear("timing") preserves habits & does NOT reset domains
      Adaptive.clear("timing");
      assert.equal(Adaptive.activeTimerCount(), 0);
      assert.equal(storage.getItem(Adaptive.TIMING_KEY), null);
      assert.ok(storage.getItem(Adaptive.HABITS_KEY) !== null);
      assert.equal(Object.keys(Adaptive.timing.buckets()).length, 0);
      assert.equal(Adaptive.naming.prior().activeLow, "_N");
      assert.equal(domainResetCount, 0);

      // clear("all") without includeDomains preserves domain
      Adaptive.clear("all");
      assert.equal(Adaptive.activeTimerCount(), 0);
      assert.equal(Adaptive.naming.prior().activeLow, null);
      assert.equal(domainResetCount, 0);

      // clear("all", {includeDomains: true}) invokes domain reset
      Adaptive.clear("all", { includeDomains: true });
      assert.equal(domainResetCount, 1);

      // importHabits restores habits and rejects invalid payloads
      assert.throws(() => Adaptive.importHabits("not json"));
      assert.throws(() => Adaptive.importHabits(JSON.stringify({ format: "wrong", version: 1 })));
      const imp = Adaptive.importHabits(exported);
      assert.equal(imp.ok, true);
      assert.equal(Adaptive.naming.prior().pair, "DP/DM");
      assert.ok(Adaptive.frecency.bonus("sch", "insert:resistor", 1_700_000_000_000) > 0);
      assert.equal(Adaptive.activeTimerCount(), 0, "0 idle timers after importHabits()");

      unreg();
      Adaptive.clear("all");
      assert.equal(Adaptive.activeTimerCount(), 0, "0 idle timers after final clear()");
    });
  });

  await test("WaffleAdaptive: hard 16 KB serialized byte cap per store", () => {
    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.clear("all");

      // Fill max histograms + controllers + suppression + transitions
      for (let i = 0; i < 64; i++) {
        for (let j = 0; j < 20; j++) {
          Adaptive.timing.record("metric_" + i + "_long_name_bucket", 50 + j * 100, {
            tool: "tool_" + i,
            pointerType: "mouse"
          });
        }
      }
      for (let i = 0; i < 300; i++) {
        Adaptive.frecency.record("context_" + (i % 10), "cmd:very_long_command_identifier_key_" + i + "_0123456789abcdef", 1_700_000_000_000 + i);
      }
      Adaptive.flush();

      const tRaw = storage.getItem(Adaptive.TIMING_KEY);
      const hRaw = storage.getItem(Adaptive.HABITS_KEY);
      assert.ok(tRaw && utf8Bytes(tRaw) <= 16384, `timing bytes=${utf8Bytes(tRaw || "")}`);
      assert.ok(hRaw && utf8Bytes(hRaw) <= 16384, `habits bytes=${utf8Bytes(hRaw || "")}`);
      assert.equal(Adaptive.activeTimerCount(), 0);
    });
  });

  console.log("Code review regression tests:");

  await test("Regression: ContextFrecency portable key allowlist & score/ts clamping", () => {
    const t0 = 1_700_000_000_000;
    const f = Stats.createFrecency();

    // All portable prefixes accepted
    const allowed = [
      "cmd:route", "menu:file.save", "set:grid.mm", "pref:theme.dark",
      "help:shortcuts", "insert:resistor", "action:drc", "view:top",
      "tool:via", "panel:signals"
    ];
    for (const k of allowed) {
      assert.equal(f.record("pcb", k, t0), true, `expected ${k} accepted`);
    }
    assert.equal(f.size(), allowed.length);

    // Raw design / filesystem / unprefixed keys silently rejected
    const forbidden = [
      "net:VCC_MOTOR_48V", "file:/Users/alice/secret.waffle", "ncls:HV_BUS",
      "obj:U1", "pad:U1.1", "pin:J1.2", "doc:MainSheet", "project:SecretBoard",
      "recent:board.waffle", "query:secret", "note:todo", "lbl:SPI_CS_N",
      "lib:corp-parts", "part:resistor", "bare_key", "__proto__:x"
    ];
    for (const k of forbidden) {
      assert.equal(f.record("pcb", k, t0), false, `expected ${k} rejected`);
      assert.equal(f.bonus("pcb", k, t0), 0);
    }
    assert.equal(f.size(), allowed.length);

    // Deserialization drops forbidden keys, clamps score to [0, 1000], clamps ts to now + 60000
    const farFuture = t0 + 365 * 86400 * 1000;
    const imported = Stats.createFrecency([
      ["pcb", "net:SECRET_NET", 50, t0],
      ["pcb", "file:/etc/passwd", 50, t0],
      ["pcb", "project:Confidential", 50, t0],
      ["pcb", "cmd:pinned", 999999, farFuture]
    ], t0);
    assert.equal(imported.size(), 1);
    const ser = imported.serialize();
    assert.equal(ser.length, 1);
    assert.equal(ser[0][1], "cmd:pinned");
    assert.equal(ser[0][2], 1000, "imported score clamped to 1000");
    assert.equal(ser[0][3], t0 + 60000, "imported ts clamped to now + 60000");
  });

  await test("Regression: ThresholdController all-late step-down, no bang-bang, cooldown serialization", () => {
    // 1. All-late deadlock fixed: 8 lates with 0 hits/misses steps q down
    const cLate = Stats.createController();
    for (let i = 0; i < 7; i++) cLate.record("late");
    assert.equal(cLate.quantile(), 0.45);
    cLate.record("late"); // 8th event: all=8 >= 8, hm=0, lr=1.0 -> q drops to 0.40
    assert.equal(cLate.quantile(), 0.40);
    // Next 3 lates blocked by cooldown
    for (let i = 0; i < 3; i++) cLate.record("late");
    assert.equal(cLate.quantile(), 0.40);
    // 4th late after adjust steps to 0.35
    cLate.record("late");
    assert.equal(cLate.quantile(), 0.35);

    // 2. Hit events never push q upward even when hitRate < 0.55
    const cNoBang = Stats.createController();
    for (let i = 0; i < 8; i++) cNoBang.record("miss");
    assert.equal(cNoBang.quantile(), 0.50);
    // Now user gets 8 consecutive hits (hitRate starts at 1/9..8/16 = 0.50 < 0.55)
    for (let i = 0; i < 8; i++) cNoBang.record("hit");
    assert.equal(cNoBang.quantile(), 0.50, "hits must never nudge q upward");

    // 3. Cooldown counter (sinceAdjust) round-trips across serialization
    const cSer = Stats.createController();
    for (let i = 0; i < 8; i++) cSer.record("miss"); // q=0.50, sinceAdjust=0
    cSer.record("miss"); // sinceAdjust=1
    cSer.record("miss"); // sinceAdjust=2
    const raw = cSer.serialize();
    assert.equal(raw.c, 2);
    const cRestored = Stats.createController(raw);
    cRestored.record("miss"); // sinceAdjust=3 -> still cooldown
    assert.equal(cRestored.quantile(), 0.50);
    cRestored.record("miss"); // sinceAdjust=4 -> adjusts!
    assert.equal(cRestored.quantile(), 0.55);
  });

  await test("Regression: hierarchical timing fallback dynamically aggregates matching histograms", () => {
    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.clear("all");

      // Record 5 samples on (pause, select, mouse) @ ~100ms and 5 on (pause, move, mouse) @ ~120ms
      for (let i = 0; i < 5; i++) {
        Adaptive.timing.record("pause", 100, { tool: "select", pointerType: "mouse" });
        Adaptive.timing.record("pause", 120, { tool: "move", pointerType: "mouse" });
      }
      // Also record an unrelated metric to confirm isolation
      for (let i = 0; i < 12; i++) {
        Adaptive.timing.record("other.metric", 2000, { tool: "route", pointerType: "mouse" });
      }

      // Tier 2: (pause, route, mouse) has 0 exact samples, falls back to (pause, *, mouse) = 10 samples
      const tier2 = Adaptive.timing.estimate("pause", { tool: "route", pointerType: "mouse", minSamples: 8, fallbackMs: 999 });
      assert.ok(tier2 >= 80 && tier2 <= 150, `Tier 2 expected ~110ms, got ${tier2}`);

      // Tier 3: record 5 samples on (pause, route, mouse) @ ~400ms and 5 on (pause, route, touch) @ ~500ms;
      // querying (pause, route, pen) has 0 exact, 0 pen, falls back to (pause, route, *) = 10 samples
      for (let i = 0; i < 5; i++) {
        Adaptive.timing.record("pause", 400, { tool: "route", pointerType: "mouse" });
        Adaptive.timing.record("pause", 500, { tool: "route", pointerType: "touch" });
      }
      const tier3 = Adaptive.timing.estimate("pause", { tool: "route", pointerType: "pen", minSamples: 8, fallbackMs: 999 });
      assert.ok(tier3 >= 340 && tier3 <= 560, `Tier 3 expected ~450ms, got ${tier3}`);

      // Tier 4: querying (pause, measure, pen) has 0 exact, 0 pen, 0 measure, falls back to (pause, *, *) = 20 samples
      const tier4 = Adaptive.timing.estimate("pause", { tool: "measure", pointerType: "pen", minSamples: 8, fallbackMs: 999 });
      assert.ok(tier4 >= 80 && tier4 <= 560 && tier4 !== 999, `Tier 4 expected aggregated metric estimate, got ${tier4}`);

      // Tier 1: exact match overrides coarser tiers once it reaches minSamples
      for (let i = 0; i < 10; i++) {
        Adaptive.timing.record("pause", 1000, { tool: "measure", pointerType: "pen" });
      }
      const tier1 = Adaptive.timing.estimate("pause", { tool: "measure", pointerType: "pen", minSamples: 8, fallbackMs: 999 });
      assert.ok(tier1 >= 800 && tier1 <= 1200, `Tier 1 exact expected ~1000ms, got ${tier1}`);

      Adaptive.clear("all");
    });
  });

  await test("Regression: NamingPrior rejects '-' sign, aligns rail separators, caps deserialization", () => {
    const np = Stats.createNamingPrior();

    // '-' rail sign rejected in both object and string form
    assert.equal(np.observe({ rail: { stem: "", sign: "-", mark: "V", zero: false } }), false);
    assert.equal(np.observe({ rail: "-3V3" }), false);
    assert.equal(np.observe({ rail: "-3.3V · -5V" }), false);
    assert.equal(np.prior().rail, null);

    // Aligned separator rules: non-empty stem requires trailing [_\-.], including BATT_
    assert.equal(np.observe({ rail: { stem: "VDD", sign: "", mark: "V", zero: false } }), false);
    assert.equal(np.observe({ rail: { stem: "BATT", sign: "", mark: "V", zero: false } }), false);
    assert.equal(np.observe({ rail: { stem: "V", sign: "", mark: "V", zero: false } }), false);
    assert.equal(np.observe({ rail: "VDD3V3" }), false);

    const railSamples = [
      { stem: "VDD_", sign: "", mark: "V", zero: false },
      { stem: "VDDCORE_", sign: "", mark: "V", zero: false },
      { stem: "VOUT-", sign: "", mark: ".", zero: false },
      { stem: "VREG.", sign: "+", mark: "V", zero: false },
      { stem: "PVCC_", sign: "", mark: "V", zero: true },
      { stem: "BATT_", sign: "", mark: "V", zero: false },
      { stem: "V_", sign: "", mark: "V", zero: false }
    ];
    for (const sample of railSamples) {
      const one = Stats.createNamingPrior();
      assert.equal(one.observe({ rail: sample }), true, `expected ${sample.stem} accepted`);
      const serialized = one.serialize();
      const reloaded = Stats.createNamingPrior(serialized);
      assert.deepEqual(reloaded.prior().rail, one.prior().rail, `round-trip failed for ${sample.stem}`);
      // Also check rendered id string itself passes sanitizeRail
      assert.ok(Stats.NamingPrior.sanitizeRail(one.prior().rail.id) !== null, `id failed sanitizeRail: ${one.prior().rail.id}`);
    }

    // Spoofed rail.id on object is always ignored and derived from fields
    const spoof = Stats.NamingPrior.sanitizeRail({
      id: "+3.3V · +5V",
      stem: "BATT_",
      sign: "",
      mark: "V",
      zero: false
    });
    assert.ok(spoof !== null);
    assert.equal(spoof.value.id, "BATT_3V3 · BATT_5V");
    assert.equal(spoof.key, "BATT_3V3 · BATT_5V");

    // Aligned STYLES tokens from net-intent-index.js
    assert.equal(Stats.NamingPrior.sanitizeActiveLow("~"), null);
    assert.equal(Stats.NamingPrior.sanitizeActiveLow("_BAR"), null);
    assert.equal(Stats.NamingPrior.sanitizeActiveLow("~{}"), "~{}");
    assert.equal(Stats.NamingPrior.sanitizeActiveLow("n suffix"), "n suffix");
    assert.equal(Stats.NamingPrior.sanitizePair("t/c"), "t/c");
    assert.equal(Stats.NamingPrior.sanitizePair("T/C"), "T/C");
    assert.equal(Stats.NamingPrior.sanitizePair("p/n"), "P/N");
    assert.equal(Stats.NamingPrior.sanitizePair(" dp / dm "), "DP/DM");
    assert.equal(Stats.NamingPrior.sanitizePair("D+/D-"), null);
    assert.equal(Stats.NamingPrior.sanitizeBus("<n>"), null);
    assert.equal(Stats.NamingPrior.sanitizeBus("[n]"), "[n]");
    assert.equal(Stats.NamingPrior.sanitizeCase("lower"), null);
    assert.equal(Stats.NamingPrior.sanitizeCase("upper"), "upper");
    assert.equal(Stats.NamingPrior.sanitizeCase("mixed"), "mixed");

    // Deserialization caps: >16 entries capped, fractional counts (<1) dropped, counts clamped to [1, 1000]
    const bigRail = [];
    for (let i = 0; i < 30; i++) {
      bigRail.push({ value: "+3V3", count: 10 });
    }
    const bigRaw = {
      rail: [
        { value: "+3V3", count: 0.4 },     // dropped (< 1)
        { value: "+5V", count: 500000 }    // clamped to 1000
      ],
      activeLow: {
        "_N": 0.5,        // dropped (< 1)
        "_B": 999999      // clamped to 1000
      }
    };
    // Add 25 bogus entries before a valid one to verify 16-iteration cap
    const flooded = { activeLow: {} };
    for (let i = 0; i < 20; i++) flooded.activeLow["BAD_" + i] = 5;
    flooded.activeLow["_L"] = 10;
    const fromFlood = Stats.createNamingPrior(flooded);
    assert.equal(fromFlood.prior().activeLow, null, "loop cap stops after 16 entries");

    const fromBig = Stats.createNamingPrior(bigRaw);
    const bigSer = fromBig.serialize();
    assert.equal(bigSer.rail.length, 1);
    assert.equal(bigSer.rail[0].count, 1000);
    assert.equal(bigSer.activeLow._N, undefined);
    assert.equal(bigSer.activeLow._B, 1000);

    // Total count across capped rail array never exceeds 1000
    const fromDup = Stats.createNamingPrior({ rail: bigRail });
    assert.equal(fromDup.serialize().rail[0].count, 160);
  });

  await test("Regression: prototype hardening, importHabits >64KB & non-string rejection", () => {
    // Prototype pollution attempts in stats primitives
    const supp = Stats.createSuppression(JSON.parse('{"__proto__":[10,0,10,0],"constructor":[5,0,5,0],"prototype":[5,0,5,0],"pad":[2,1,1,0]}'));
    assert.equal(Object.keys(supp.stats()).length, 1);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(Object.getPrototypeOf(supp.serialize()), null);

    const mk = Stats.createMarkov(JSON.parse('{"__proto__":{"a":5},"route":{"__proto__":5,"constructor":5,"via":5}}'));
    assert.equal(Object.keys(mk.serialize()).length, 1);
    assert.equal(Object.keys(mk.serialize().route).length, 1);
    assert.equal(Object.getPrototypeOf(mk.serialize()), null);

    const np = Stats.createNamingPrior(JSON.parse('{"activeLow":{"__proto__":5,"constructor":5,"_N":3}}'));
    assert.equal(np.prior().activeLow, "_N");
    assert.equal(Object.getPrototypeOf(np.serialize().activeLow), null);

    // importHabits rejects non-string and >65536 chars BEFORE JSON.parse
    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      assert.throws(() => Adaptive.importHabits({ format: Adaptive.HABITS_FORMAT, version: 1 }), /Invalid/);
      assert.throws(() => Adaptive.importHabits(null), /Invalid/);
      assert.throws(() => Adaptive.importHabits(12345), /Invalid/);
      const huge = "x".repeat(65537);
      assert.throws(() => Adaptive.importHabits(huge), /maximum size/i);

      // Valid JSON with __proto__ keys doesn't pollute
      const protoPayload = '{"format":"waffle-adaptive-habits","version":1,"naming":{"activeLow":{"__proto__":5,"_N":2}},"frecency":[["__proto__","cmd:ok",5,1700000000000]]}';
      const res = Adaptive.importHabits(protoPayload);
      assert.equal(res.ok, true);
      assert.equal(Object.prototype.polluted, undefined);
      assert.equal(Adaptive.naming.prior().activeLow, "_N");
      Adaptive.clear("all");
    });
  });

  await test("Regression: setTestEnabled(false) disables adaptive even outside webdriver", () => {
    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.enabled(), true);
      Adaptive.setTestEnabled(false);
      assert.equal(Adaptive.enabled(), false);
      assert.equal(Adaptive.enabled("timing"), false);
      assert.equal(Adaptive.timing.record("pause", 100), false);
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.enabled(), true);
    });
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: undefined }, () => {
      Adaptive.setTestEnabled(false);
      assert.equal(Adaptive.enabled(), false);
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.enabled(), true);
    });
  });

  await test("Regression: NITs - clamped dismissRate, registerDomain notify, sync mock timer, routing-habits cleanup", () => {
    // 1. SuppressionGate clamps reported dismissRate <= 1 even when quickUndo dominates
    const g = Stats.createSuppression();
    for (let i = 0; i < 8; i++) {
      g.record("pad", "shown");
      g.record("pad", "quickUndo");
    }
    const st = g.stats("pad");
    assert.ok(st.dismissRate <= 1, `expected dismissRate <= 1, got ${st.dismissRate}`);
    assert.equal(st.dismissRate, 1);
    assert.equal(st.quiet, true);

    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.clear("all");

      // Check describe() never prints >100%
      for (let i = 0; i < 8; i++) {
        Adaptive.suppression.record("ch", "pad", "shown");
        Adaptive.suppression.record("ch", "pad", "quickUndo");
      }
      const desc = Adaptive.describe();
      assert.ok(desc.suppression.some(l => l.includes("100% dismissed")), `got ${desc.suppression}`);
      assert.ok(!desc.suppression.some(l => /(?:10[1-9]|1[1-9]\d|[2-9]\d{2})%/.test(l)));

      // 2. registerDomain and unregister both notify({ type: "domains", id }) & stale unreg is safe
      const events = [];
      const stop = Adaptive.onChange(ev => events.push(ev));
      const unreg1 = Adaptive.registerDomain("test-dom", { title: "Test 1", describe: () => ["v1"], reset: () => {} });
      assert.equal(events.filter(e => e && e.type === "domains" && e.id === "test-dom").length, 1);
      // Re-registering same id: old unreg1 must NOT delete the newer registration
      const unreg2 = Adaptive.registerDomain("test-dom", { title: "Test 2", describe: () => ["v2"], reset: () => {} });
      assert.equal(events.filter(e => e && e.type === "domains" && e.id === "test-dom").length, 2);
      unreg1();
      assert.equal(events.filter(e => e && e.type === "domains" && e.id === "test-dom").length, 2);
      assert.equal(Adaptive.describe().domains.find(d => d.id === "test-dom")?.title, "Test 2");
      unreg2();
      assert.equal(events.filter(e => e && e.type === "domains" && e.id === "test-dom").length, 3);
      unreg2(); // idempotent: second unreg does not notify again
      assert.equal(events.filter(e => e && e.type === "domains" && e.id === "test-dom").length, 3);
      stop();

      // 3. clear("all", {includeDomains: true}) removes atrium.routing.habits & @* when routing-habits unregistered
      storage.setItem("atrium.routing.habits", '{"routes":5}');
      storage.setItem("atrium.routing.habits@BoardA", '{"routes":3}');
      storage.setItem("atrium.routing.habits@BoardB", '{"routes":2}');
      storage.setItem("unrelated.key", "keep");
      Adaptive.clear("all", { includeDomains: true });
      assert.equal(storage.getItem("atrium.routing.habits"), null);
      assert.equal(storage.getItem("atrium.routing.habits@BoardA"), null);
      assert.equal(storage.getItem("atrium.routing.habits@BoardB"), null);
      assert.equal(storage.getItem("unrelated.key"), "keep");
    });

    // 4. Synchronous mock setTimeout does not leak into activeTimerCount()
    const syncStorage = makeStorage();
    const syncSetTimeout = fn => { fn(); return 999; };
    withGlobals({ localStorage: syncStorage, setTimeout: syncSetTimeout, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.timing.record("sync.test", 100), true);
      assert.equal(Adaptive.activeTimerCount(), 0, "sync mock timer must not leak in timers Set");
      assert.ok(syncStorage.getItem(Adaptive.TIMING_KEY) !== null, "sync mock timer flushed immediately");
      Adaptive.clear("all");
    });
  });

  console.log("Wave-2 polish & future-proofing tests:");

  await test("Wave-2: speculate() re-entrancy (same-channel, global-cap, clear())", async () => {
    const storage = makeStorage();
    await withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, async () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);

      // 1. Same-channel re-entry inside onCancel("replaced") leaves 1 active job & does not invoke stale outer run
      let outerRunCalls = 0;
      let innerHandle = null;
      let innerCancelReason = null;
      let resolveInner = null;
      const first = Adaptive.speculate({
        channel: "route",
        signature: "v1",
        run: () => new Promise(() => {}),
        onCancel: reason => {
          assert.equal(reason, "replaced");
          innerHandle = Adaptive.speculate({
            channel: "route",
            signature: "v3",
            run: () => new Promise(r => { resolveInner = r; }),
            onCancel: r => { innerCancelReason = r; }
          });
        }
      });
      const outerRet = Adaptive.speculate({
        channel: "route",
        signature: "v2",
        run: () => { outerRunCalls++; return new Promise(() => {}); }
      });
      assert.equal(first.status(), "cancelled");
      assert.equal(outerRunCalls, 0, "stale outer run must not execute when replaced re-entrantly");
      assert.equal(outerRet, innerHandle, "outer call returns the newer active handle");
      assert.equal(innerHandle.active(), true);
      assert.equal(innerHandle.signature, "v3");
      assert.equal(innerCancelReason, null);
      resolveInner("inner-ok");
      assert.equal(await innerHandle.promise, "inner-ok");
      assert.equal(innerHandle.active(), false);

      // 2. Global-cap re-entry: onCancel("evicted") repeatedly spawning replacement jobs terminates cleanly
      let spawnCount = 0;
      function spawnSelfReplacing(idx) {
        return Adaptive.speculate({
          channel: "evict-" + idx,
          run: () => new Promise(() => {}),
          onCancel: reason => {
            if (reason === "evicted" && spawnCount < 20) {
              spawnCount++;
              spawnSelfReplacing("re-" + spawnCount);
            }
          }
        });
      }
      const g1 = spawnSelfReplacing(1);
      const g2 = spawnSelfReplacing(2);
      const g3 = Adaptive.speculate({ channel: "evict-3", run: () => new Promise(() => {}) });
      assert.ok(spawnCount <= 6, `eviction loop must terminate bounded, spawnCount=${spawnCount}`);
      assert.equal(g3.skipped, true);
      assert.equal(g3.reason, "capacity");
      assert.equal(g1.active(), false);
      assert.equal(g2.active(), false);
      Adaptive.clear("timing");

      // 3. clear() re-entry: onCancel("clear") attempting to resurrect a job leaves 0 active jobs
      let resurrected = null;
      const doom = Adaptive.speculate({
        channel: "doom",
        run: () => new Promise(() => {}),
        onCancel: reason => {
          assert.equal(reason, "clear");
          resurrected = Adaptive.speculate({
            channel: "zombie",
            run: () => new Promise(() => {})
          });
        }
      });
      assert.equal(doom.active(), true);
      Adaptive.clear("all");
      assert.equal(doom.active(), false);
      assert.equal(doom.status(), "cancelled");
      assert.ok(resurrected && resurrected.skipped === true && resurrected.reason === "clearing");
      assert.equal(Adaptive.cancelSpeculation("zombie"), false);
      assert.equal(Adaptive.cancelSpeculation("doom"), false);
    });
  });

  await test("Wave-2: speculate() dedup, status/peek/elapsedMs, reasons, cancelSpeculation, no unhandled rejection", async () => {
    const storage = makeStorage();
    let now = 10000;
    await withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, async () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.setClock(() => now);

      // Signature dedup returns exact same handle without restarting
      let runCount = 0;
      let resolveJob = null;
      const h1 = Adaptive.speculate({
        channel: "pour",
        signature: "sig-42",
        run: () => { runCount++; return new Promise(r => { resolveJob = r; }); }
      });
      assert.equal(h1.startedAt, 10000);
      assert.equal(h1.status(), "pending");
      assert.equal(h1.peek(), undefined);
      assert.equal(h1.elapsedMs(), 0);

      now = 10050;
      assert.equal(h1.elapsedMs(), 50);
      const h2 = Adaptive.speculate({
        channel: "pour",
        signature: "sig-42",
        run: () => { runCount++; return "should-not-run"; }
      });
      assert.equal(h2, h1, "same active channel + signature returns existing handle");
      assert.equal(runCount, 1);

      // Resolve and verify status, peek (including falsy 0), elapsedMs freeze, and peek cleared on cancel / clear
      now = 10120;
      resolveJob(0);
      assert.equal(await h1.promise, 0);
      assert.equal(h1.status(), "resolved");
      assert.equal(h1.peek(), 0);
      now = 10500;
      assert.equal(h1.elapsedMs(), 120, "elapsedMs freezes at completion");
      h1.cancel();
      assert.equal(h1.peek(), undefined, "peek cleared on cancel()");

      // Verify peek() also cleared on Adaptive.clear()
      const h3 = Adaptive.speculate({ channel: "peek-clear", signature: "pc", run: () => "cached-val" });
      assert.equal(await h3.promise, "cached-val");
      assert.equal(h3.peek(), "cached-val");
      Adaptive.clear("timing");
      assert.equal(h3.peek(), undefined, "peek cleared on Adaptive.clear()");

      // Non-cancelled rejection sets status() === "rejected" and rejects promise cleanly
      const hErr = Adaptive.speculate({
        channel: "err-ch",
        run: () => Promise.reject(new Error("expected-fail"))
      });
      await assert.rejects(hErr.promise, /expected-fail/);
      assert.equal(hErr.status(), "rejected");
      assert.equal(hErr.peek(), undefined);

      // Cancelled job whose run() rejects (via abort OR delayed rejection) NEVER causes UnhandledPromiseRejection
      let cancelReason = null;
      let rejectCancelled = null;
      const unawaitedAbort = Adaptive.speculate({
        channel: "abort-ch",
        run: signal => new Promise((_, rej) => {
          rejectCancelled = rej;
          signal.addEventListener?.("abort", () => rej(new Error("aborted-job")));
        }),
        onCancel: r => { cancelReason = r; }
      });
      assert.equal(Adaptive.cancelSpeculation("abort-ch", "user"), true);
      assert.equal(cancelReason, "user");
      assert.equal(unawaitedAbort.status(), "cancelled");
      assert.equal(Adaptive.cancelSpeculation("abort-ch"), false);
      // Also trigger a second un-awaited job that rejects later after cancel without an abort listener
      let rejLater = null;
      Adaptive.speculate({
        channel: "late-rej",
        run: () => new Promise((_, rej) => { rejLater = rej; })
      });
      assert.equal(Adaptive.cancelSpeculation("late-rej", "user"), true);
      rejLater(new Error("late-after-cancel"));
      // And an awaited cancelled handle resolves cleanly to null
      const awaitedCancel = Adaptive.speculate({
        channel: "awaited-cancel",
        run: () => new Promise((_, rej) => { rejectCancelled = rej; })
      });
      awaitedCancel.cancel("user");
      rejectCancelled(new Error("cancelled-reject"));
      assert.equal(await awaitedCancel.promise, null);
      assert.equal(awaitedCancel.status(), "cancelled");

      // Let microtasks drain to confirm zero unhandled rejections
      await Promise.resolve();
      await Promise.resolve();
      Adaptive.setClock(null);
    });
  });

  await test("Wave-2: lifecycle pagehide & visibilitychange (hidden) cancel jobs and flush", async () => {
    const storage = makeStorage();
    const winListeners = new Map();
    const docListeners = new Map();
    const mockDoc = {
      hidden: false,
      visibilityState: "visible",
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      }
    };
    const mockAddEvent = (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    };

    const adaptivePath = require.resolve("../../app/shell/workbench/adaptive.js");
    const savedCache = require.cache[adaptivePath];
    const savedGlobal = globalThis.WaffleAdaptive;

    try {
      await withGlobals({
        localStorage: storage,
        addEventListener: mockAddEvent,
        document: mockDoc,
        WafflePrefs: undefined,
        navigator: { webdriver: false }
      }, async () => {
        delete require.cache[adaptivePath];
        const FreshAdaptive = require(adaptivePath);
        FreshAdaptive.setTestEnabled(true);

        // visibilitychange -> hidden cancels background job ("hidden") & flushes, preserves immediate job
        let bgReason = null, immReason = null;
        const bgJob = FreshAdaptive.speculate({
          channel: "bg-vis",
          priority: "normal",
          run: () => new Promise(() => {}),
          onCancel: r => { bgReason = r; }
        });
        const immJob = FreshAdaptive.speculate({
          channel: "imm-vis",
          priority: "immediate",
          run: () => new Promise(() => {}),
          onCancel: r => { immReason = r; }
        });
        FreshAdaptive.timing.record("vis.test", 100);
        assert.equal(FreshAdaptive.activeTimerCount(), 1);

        mockDoc.hidden = true;
        mockDoc.visibilityState = "hidden";
        for (const fn of docListeners.get("visibilitychange") || []) fn();

        assert.equal(bgReason, "hidden");
        assert.equal(bgJob.status(), "cancelled");
        assert.equal(immReason, null, "hidden only cancels background jobs");
        assert.equal(immJob.active(), true);
        assert.equal(FreshAdaptive.activeTimerCount(), 0, "hidden flushes and clears timer");
        assert.ok(storage.getItem(FreshAdaptive.TIMING_KEY) !== null);

        // pagehide cancels ALL jobs (including immediate) with "pagehide" & flushes
        FreshAdaptive.timing.record("ph.test", 120);
        assert.equal(FreshAdaptive.activeTimerCount(), 1);
        for (const fn of winListeners.get("pagehide") || []) fn();

        assert.equal(immReason, "pagehide");
        assert.equal(immJob.status(), "cancelled");
        assert.equal(FreshAdaptive.activeTimerCount(), 0, "pagehide flushes and clears timer");
        FreshAdaptive.clear("all");
      });
    } finally {
      require.cache[adaptivePath] = savedCache;
      globalThis.WaffleAdaptive = savedGlobal;
      globalThis.WaffleKernelHost?.provide?.("adaptive", savedGlobal ?? null);
    }
  });

  await test("Wave-2: schema forward-compatibility (version > VERSION read-only, v1.x foreign keys, importHabits errors)", () => {
    const storage = makeStorage();
    withGlobals({ localStorage: storage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);

      // 1. version > VERSION read-only guard: never clobbers storage on record/flush, cleared by clear()
      const futureTiming = JSON.stringify({ version: 2, futureField: { ok: true }, histograms: {} });
      const futureHabits = JSON.stringify({ format: Adaptive.HABITS_FORMAT, version: 2, futurePref: 123 });
      storage.setItem(Adaptive.TIMING_KEY, futureTiming);
      storage.setItem(Adaptive.HABITS_KEY, futureHabits);

      Adaptive.timing.record("pause", 120);
      Adaptive.naming.observe({ activeLow: "_N" });
      assert.equal(Adaptive.activeTimerCount(), 0, "read-only stores must not arm flush timers");
      Adaptive.flush();
      assert.equal(storage.getItem(Adaptive.TIMING_KEY), futureTiming, "v2 timing preserved untouched");
      assert.equal(storage.getItem(Adaptive.HABITS_KEY), futureHabits, "v2 habits preserved untouched");

      // clear() clears read-only guard so new v1 writes persist again
      Adaptive.clear("all");
      assert.equal(storage.getItem(Adaptive.TIMING_KEY), null);
      assert.equal(storage.getItem(Adaptive.HABITS_KEY), null);
      Adaptive.timing.record("pause", 120);
      Adaptive.flush();
      assert.equal(JSON.parse(storage.getItem(Adaptive.TIMING_KEY)).version, 1);

      // 2. v1.x unknown top-level keys preserved on round-trip (up to 16 keys) and dropped first if > 16 KB
      Adaptive._resetMemory();
      const v1Timing = {
        version: 1,
        histograms: {},
        controllers: {},
        suppression: {},
        transitions: {},
        v1ExtA: { hello: "world" },
        v1ExtB: [1, 2, 3]
      };
      const v1Habits = {
        format: Adaptive.HABITS_FORMAT,
        version: 1,
        naming: { activeLow: { "_N": 2 } },
        frecency: [],
        v1HabitExt: { preserved: true }
      };
      storage.setItem(Adaptive.TIMING_KEY, JSON.stringify(v1Timing));
      storage.setItem(Adaptive.HABITS_KEY, JSON.stringify(v1Habits));

      Adaptive.timing.record("pause", 150);
      Adaptive.frecency.record("pcb", "cmd:route", 1_700_000_000_000);
      Adaptive.flush();

      const savedT = JSON.parse(storage.getItem(Adaptive.TIMING_KEY));
      const savedH = JSON.parse(storage.getItem(Adaptive.HABITS_KEY));
      assert.deepEqual(savedT.v1ExtA, { hello: "world" });
      assert.deepEqual(savedT.v1ExtB, [1, 2, 3]);
      assert.deepEqual(savedH.v1HabitExt, { preserved: true });

      // Oversized foreign key is dropped first by shrinkHabits to keep payload <= 16 KB
      Adaptive._resetMemory();
      storage.setItem(Adaptive.HABITS_KEY, JSON.stringify({
        format: Adaptive.HABITS_FORMAT,
        version: 1,
        naming: { activeLow: { "_N": 3 } },
        frecency: [],
        hugeForeign: "x".repeat(20000)
      }));
      Adaptive.frecency.record("pcb", "cmd:keep", 1_700_000_000_000);
      Adaptive.flush();
      const shrunkH = storage.getItem(Adaptive.HABITS_KEY);
      assert.ok(utf8Bytes(shrunkH) <= 16384);
      const parsedShrunkH = JSON.parse(shrunkH);
      assert.equal("hugeForeign" in parsedShrunkH, false, "oversized foreign key dropped first");
      assert.equal(parsedShrunkH.naming.activeLow._N, 3, "known habits preserved");

      // 3. importHabits error messages & non-destructive behavior on failure
      Adaptive.clear("all");
      Adaptive.naming.observe({ activeLow: "_B", pair: "P/N" });
      Adaptive.frecency.record("pcb", "cmd:stay", 1_700_000_000_000);
      Adaptive.flush();

      assert.throws(() => Adaptive.importHabits("{bad json"), /This file is not valid JSON\./);
      assert.throws(() => Adaptive.importHabits("[1, 2, 3]"), /Unsupported adaptive habits format\./);
      assert.throws(() => Adaptive.importHabits("null"), /Unsupported adaptive habits format\./);
      assert.throws(
        () => Adaptive.importHabits(JSON.stringify({ format: Adaptive.HABITS_FORMAT, version: 2 })),
        /These adaptive habits were exported by a newer version of Waffle\./
      );
      // Existing habits remain completely intact after all failed imports
      assert.equal(Adaptive.naming.prior().activeLow, "_B");
      assert.equal(Adaptive.naming.prior().pair, "P/N");
      assert.ok(Adaptive.frecency.bonus("pcb", "cmd:stay", 1_700_000_000_000) > 0);
      Adaptive.clear("all");
    });
  });

  await test("Wave-2: localStorage SecurityError & QuotaExceededError resilience, zero leaked timers", () => {
    // 1. Throwing localStorage getter (SecurityError)
    const savedDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    try {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          const e = new Error("Access denied");
          e.name = "SecurityError";
          throw e;
        }
      });
      withGlobals({ WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
        Adaptive._resetMemory();
        Adaptive.setTestEnabled(null);
        assert.equal(Adaptive.timing.record("sec.test", 100), true);
        assert.equal(Adaptive.naming.observe({ activeLow: "_N" }), true);
        assert.doesNotThrow(() => Adaptive.flush());
        assert.equal(Adaptive.activeTimerCount(), 0);
        assert.doesNotThrow(() => Adaptive.clear("all", { includeDomains: true }));
        assert.equal(Adaptive.activeTimerCount(), 0);
      });
    } finally {
      if (savedDesc) Object.defineProperty(globalThis, "localStorage", savedDesc);
      else delete globalThis.localStorage;
    }

    // 2. Throwing setItem (QuotaExceededError)
    const quotaStorage = makeStorage();
    quotaStorage.setItem = () => {
      const e = new Error("Quota exceeded");
      e.name = "QuotaExceededError";
      throw e;
    };
    withGlobals({ localStorage: quotaStorage, WafflePrefs: undefined, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.timing.record("quota.test", 120), true);
      assert.equal(Adaptive.frecency.record("pcb", "cmd:route", 1_700_000_000_000), true);
      assert.doesNotThrow(() => Adaptive.flush());
      assert.equal(Adaptive.activeTimerCount(), 0);
      Adaptive.clear("all");
    });
  });

  await test("Wave-2: LogHistogram 1e308 clamp, SuppressionGate rounding, Frecency opts/isPortableKey, futureDomain pref, palette-search cleanup", () => {
    // 1. LogHistogram 1e308 bin weight clamp
    const hugeBins = new Array(Stats.LogHistogram.BINS).fill(1e308);
    const h = Stats.createHistogram({ b: hugeBins, n: 1e308 });
    assert.ok(Number.isFinite(h.totalWeight()), `totalWeight must be finite, got ${h.totalWeight()}`);
    assert.ok(h.totalWeight() <= Stats.LogHistogram.BINS * 1e6);
    assert.ok(Number.isFinite(h.quantile(0.5)));
    assert.ok(Number.isFinite(h.mean()));
    assert.ok(Number.isFinite(h.simulateHitRate(100)));
    assert.ok(h.serialize().b.every(v => Number.isFinite(v) && v <= 1e6));

    // 2. SuppressionGate rounds dwellMs in moving path
    const sg = Stats.createSuppression();
    const mv = sg.evaluate("pad", { velocityPxPerMs: 0.9, baseDwellMs: 95.6 });
    assert.equal(mv.reason, "moving");
    assert.equal(mv.dwellMs, 96);

    // 3. ContextFrecency isPortableKey + custom opts
    assert.equal(Stats.ContextFrecency.isPortableKey("cmd:route"), true);
    assert.equal(Stats.ContextFrecency.isPortableKey("  action:drc  "), true);
    assert.equal(Stats.ContextFrecency.isPortableKey("net:VCC"), false);
    assert.equal(Stats.ContextFrecency.isPortableKey(null), false);
    assert.equal(Adaptive.frecency.isPortableKey("tool:via"), true);
    assert.equal(Adaptive.frecency.isPortableKey("file:/tmp/a"), false);

    const t0 = 1_700_000_000_000;
    const custom = Stats.createFrecency(null, t0, {
      keyPattern: null,
      maxEntries: 2,
      halfLifeMs: 1000
    });
    assert.equal(custom.record("ctx", "arbitrary-key-1", t0), true);
    assert.equal(custom.record("ctx", "__proto__", t0), false, "forbidden keys still rejected when keyPattern is null");
    assert.equal(custom.record("ctx", "arbitrary-key-2", t0), true);
    assert.equal(custom.record("ctx", "arbitrary-key-3", t0), true);
    assert.equal(custom.size(), 2, "custom maxEntries=2 enforced");
    assert.equal(custom.bonus("ctx", "arbitrary-key-1", t0), 0, "oldest evicted");
    const b0 = custom.bonus("ctx", "arbitrary-key-3", t0);
    const bLater = custom.bonus("ctx", "arbitrary-key-3", t0 + 5000);
    assert.ok(b0 > bLater && bLater > 0, `custom halfLifeMs=1000 decays quickly: ${b0} -> ${bLater}`);

    // 4. enabled("futureDomain") respects WafflePrefs without PREF_DEFAULTS listing
    const storage = makeStorage();
    const prefsMap = new Map();
    const resetCalls = [];
    const mockPrefs = {
      get: k => prefsMap.get(k),
      reset: keys => { resetCalls.push(keys); }
    };
    withGlobals({ localStorage: storage, WafflePrefs: mockPrefs, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      assert.equal(Adaptive.enabled("futureDomain"), true);
      prefsMap.set("adaptive.futureDomain", false);
      assert.equal(Adaptive.enabled("futureDomain"), false);
      prefsMap.set("adaptive.futureDomain", true);
      assert.equal(Adaptive.enabled("futureDomain"), true);

      // 5. Unloaded palette-search cleanup on clear("all", { includeDomains: true })
      storage.setItem("atrium-palette-recent", '["cmd:route"]');
      storage.setItem("search.usage", '{"cmd:route":3}');
      storage.setItem("unrelated.keep", "yes");
      Adaptive.clear("all", { includeDomains: true });
      assert.equal(storage.getItem("atrium-palette-recent"), null);
      assert.equal(storage.getItem("search.usage"), null);
      assert.equal(storage.getItem("unrelated.keep"), "yes");
      assert.deepEqual(resetCalls, [["search.usage"]]);
    });
  });

  await test("Wave-2: ContextFrecency.delete O(1) removal & empty index cleanup", () => {
    const t0 = 1_700_000_000_000;
    const f = Stats.createFrecency();
    assert.equal(f.record("pcb", "cmd:route", t0), true);
    assert.equal(f.record("sch", "cmd:route", t0), true);
    assert.equal(f.record("pcb", "cmd:via", t0), true);
    assert.equal(f.size(), 3);

    const beforePcb = f.bonus("pcb", "cmd:route", t0);
    const beforeSch = f.bonus("sch", "cmd:route", t0);
    assert.equal(beforePcb, beforeSch);

    // Deleting (pcb, cmd:route) drops pcb context entry while keeping sch global fallback
    assert.equal(f.delete("pcb", "cmd:route"), true);
    assert.equal(f.delete("pcb", "cmd:route"), false, "second delete returns false");
    assert.equal(f.size(), 2);
    const afterPcb = f.bonus("pcb", "cmd:route", t0);
    const afterSch = f.bonus("sch", "cmd:route", t0);
    assert.ok(afterPcb > 0 && afterPcb < afterSch, `expected global fallback only: pcb=${afterPcb}, sch=${afterSch}`);

    // Deleting last context for cmd:route cleans index so bonus is 0 everywhere
    assert.equal(f.delete("sch", "cmd:route"), true);
    assert.equal(f.size(), 1);
    assert.equal(f.bonus("pcb", "cmd:route", t0), 0);
    assert.equal(f.bonus("sch", "cmd:route", t0), 0);
    assert.ok(f.bonus("pcb", "cmd:via", t0) > 0, "unrelated entry preserved");

    // Invalid / forbidden / nonexistent keys return false
    assert.equal(f.delete("pcb", "cmd:missing"), false);
    assert.equal(f.delete("pcb", "__proto__"), false);
    assert.equal(f.delete("pcb", ""), false);
    assert.equal(f.delete("pcb", null), false);

    // Serialized form contains only remaining entry
    const ser = f.serialize();
    assert.equal(ser.length, 1);
    assert.equal(ser[0][1], "cmd:via");

    // Works with keyPattern: null as used by cacheRanker
    const custom = Stats.createFrecency(null, t0, { keyPattern: null, maxEntries: 8, halfLifeMs: 10000 });
    assert.equal(custom.record("scope", "doc-1", t0), true);
    assert.equal(custom.record("scope", "doc-2", t0), true);
    assert.equal(custom.delete("scope", "doc-1"), true);
    assert.equal(custom.size(), 1);
    assert.equal(custom.bonus("scope", "doc-1", t0), 0);
    assert.ok(custom.bonus("scope", "doc-2", t0) > 0);
  });

  await test("Wave-2: WaffleAdaptive.sharedRanker caching, seed(), clear('all') & _resetMemory()", () => {
    const storage = makeStorage();
    const prefsMap = new Map();
    const mockPrefs = { get: k => prefsMap.get(k) };
    let now = 1_700_000_000_000;

    withGlobals({ localStorage: storage, WafflePrefs: mockPrefs, navigator: { webdriver: false } }, () => {
      Adaptive._resetMemory();
      Adaptive.setTestEnabled(null);
      Adaptive.setClock(() => now);

      // sharedRanker caches one frozen instance per sanitized scope; cacheRanker remains isolated
      const r1 = Adaptive.sharedRanker("palette-warm");
      const r2 = Adaptive.sharedRanker("  palette-warm  ");
      const rOther = Adaptive.sharedRanker("other-scope");
      const isolated = Adaptive.cacheRanker("palette-warm");
      assert.equal(r1, r2, "same sanitized scope returns identical cached ranker");
      assert.equal(Object.isFrozen(r1), true);
      assert.notEqual(r1, rOther);
      assert.notEqual(r1, isolated);

      // seed(id, nowMs) touches ONLY when score === 0
      assert.equal(r1.seed("doc-A", now), true);
      assert.equal(r1.size(), 1);
      const scoreAfterSeed = r1.score("doc-A", now);
      assert.ok(scoreAfterSeed > 0);
      assert.equal(r2.score("doc-A", now), scoreAfterSeed, "shared instance reflects seeded state");
      assert.equal(isolated.score("doc-A", now), 0, "isolated cacheRanker unaffected");

      // Second seed on already-scored entry is a no-op (returns false, does not bump score)
      assert.equal(r1.seed("doc-A", now), false);
      assert.equal(r1.score("doc-A", now), scoreAfterSeed, "seed must not bump existing score");

      // After forget(id), seed() succeeds again
      assert.equal(r1.forget("doc-A"), true);
      assert.equal(r1.score("doc-A", now), 0);
      assert.equal(r1.seed("doc-A", now), true);
      assert.ok(r1.score("doc-A", now) > 0);

      // Non-string / prewarm-disabled seed returns false
      assert.equal(r1.seed({ id: "obj" }, now), false);
      prefsMap.set("adaptive.prewarm", false);
      assert.equal(r1.seed("doc-B", now), false);
      prefsMap.set("adaptive.prewarm", true);
      assert.equal(r1.score("doc-B", now), 0);

      // clear("timing") preserves sharedRanker instance & scores
      Adaptive.clear("timing");
      assert.equal(Adaptive.sharedRanker("palette-warm"), r1);
      assert.ok(r1.score("doc-A", now) > 0);

      // clear("all") clears sharedRankers map AND resets previously held references via epoch
      Adaptive.clear("all");
      const r3 = Adaptive.sharedRanker("palette-warm");
      assert.notEqual(r3, r1, "clear('all') drops cached sharedRanker entry");
      assert.equal(r1.size(), 0, "previously held sharedRanker resets on clear('all')");
      assert.equal(r1.score("doc-A", now), 0);
      assert.equal(r3.size(), 0);

      // _resetMemory() also clears sharedRankers map & resets held references
      r3.seed("doc-C", now);
      assert.equal(r3.size(), 1);
      Adaptive._resetMemory();
      const r4 = Adaptive.sharedRanker("palette-warm");
      assert.notEqual(r4, r3);
      assert.equal(r3.size(), 0);
      assert.equal(r4.size(), 0);
      assert.equal(Adaptive.activeTimerCount(), 0);
      assert.equal(storage.length, 0, "sharedRanker never writes to localStorage");
    });
  });

  console.log(`\nAll ${passed} adaptive-core tests passed.`);
}

require("../support/async-suite.cjs")(main);
