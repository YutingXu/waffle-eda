"use strict";
const assert = require("node:assert/strict");
const Stats = require("../../app/shared/adaptive/adaptive-stats.js");
const Adaptive = require("../../app/shell/workbench/adaptive.js");
const {
  makeStorage, withGlobals, makeMockPower, makeTestRunner, utf8Bytes, times,
} = require("../support/adaptive-harness.cjs");

const {test, run} = makeTestRunner("adaptive-core", {summary: n => `\nAll ${n} adaptive-core tests passed.`});
const T0 = 1_700_000_000_000;

function withEnv(fn, extra = {}) {
  const storage = extra.localStorage ?? makeStorage();
  return withGlobals({localStorage: storage, WafflePrefs: undefined, navigator: {webdriver: false}, ...extra}, () => {
    Adaptive._resetMemory(); Adaptive.setTestEnabled(null);
    return fn(storage);
  });
}

// ---- WaffleAdaptiveStats tests ------------------------------------------------
test("LogHistogram: empty behavior, outlier rejection, clamping, quantile interpolation, mean, simulateHitRate", () => {
  const h = Stats.createHistogram();
  assert.deepEqual([h.count(), h.totalWeight(), h.quantile(0.5), h.mean(), h.simulateHitRate(100)], [0, 0, null, null, null]);
  for (const bad of [NaN, Infinity, -5, 30001]) assert.equal(h.add(bad), false);
  assert.deepEqual([h.count(), h.add(2), h.add(25000), h.count()], [0, true, true, 2]);
  assert.ok(h.quantile(0) >= 16 && h.quantile(0) <= 16.01 && h.quantile(1) >= 4095.9 && h.quantile(1) <= 4096.01);

  const h2 = Stats.createHistogram();
  times(40, () => { h2.add(100); h2.add(400); });
  const p25 = h2.quantile(0.25), p75 = h2.quantile(0.75), hr200 = h2.simulateHitRate(200);
  assert.ok(p25 > 75 && p25 < 130 && p75 > 320 && p75 < 460 && h2.mean() > 200 && h2.mean() < 300);
  assert.deepEqual([h2.simulateHitRate(10), h2.simulateHitRate(5000)], [1, 0]);
  assert.ok(Math.abs(hr200 - 0.5) < 0.05 && h2.simulateHitRate(80) > hr200 && hr200 > h2.simulateHitRate(500));

  const raw = h2.serialize(), h3 = Stats.createHistogram(raw);
  assert.deepEqual([raw.b.length, raw.n, h3.count()], [24, 80, 80]);
  assert.ok(Math.abs(h3.quantile(0.5) - h2.quantile(0.5)) < 1e-3 && Math.abs(h3.simulateHitRate(200) - hr200) < 1e-3);
});

test("LogHistogram: decay keeps totalWeight bounded past DECAY_AFTER", () => {
  const h = Stats.createHistogram();
  times(250, () => h.add(100));
  assert.ok(h.count() === 250 && h.totalWeight() <= 201 && h.totalWeight() >= 198);
  times(300, () => h.add(1000));
  assert.ok(h.quantile(0.5) > 700);
});

test("ThresholdController: closed-loop adaptation and clamping [0.20, 0.70]", () => {
  const c = Stats.createController();
  assert.deepEqual([c.quantile(), c.hitRate(), c.lateRate()], [0.45, null, null]);
  times(7, () => c.record("miss", {wastedMs: 10})); assert.equal(c.quantile(), 0.45);
  c.record("miss", {wastedMs: 10}); assert.equal(c.quantile(), 0.50);
  times(3, () => c.record("miss", {wastedMs: 5})); assert.equal(c.quantile(), 0.50);
  c.record("miss", {wastedMs: 5}); assert.equal(c.quantile(), 0.55);
  times(20, () => c.record("miss", {wastedMs: 5})); assert.equal(c.quantile(), 0.70);

  const c2 = Stats.createController();
  times(10, () => c2.record("hit", {savedMs: 50})); assert.equal(c2.quantile(), 0.45);
  times(12, () => c2.record("late")); assert.ok(c2.quantile() < 0.45);
  times(24, () => c2.record("late")); assert.equal(c2.quantile(), 0.20);
  const sum = c2.summary(), c3 = Stats.createController(c2.serialize());
  assert.ok(sum.q === 0.20 && sum.savedMs === 500 && sum.hitRate === 1 && sum.lateRate > 0.3);
  assert.deepEqual([c3.quantile(), c3.samples()], [0.20, c2.samples()]);
});

test("SuppressionGate: velocity gating, quiet backoff, recovery on accept, context cap", () => {
  const g = Stats.createSuppression();
  assert.deepEqual(g.evaluate("pad", {velocityPxPerMs: 0.6, settledMs: 500, baseDwellMs: 60}), {show: false, suppressed: true, reason: "moving", dwellMs: 80});
  assert.equal(g.evaluate("pad", {velocityPxPerMs: 0.1, settledMs: 80, baseDwellMs: 80}).reason, "ok");
  times(6, i => { g.record("pad", "shown"); g.record("pad", i < 4 ? "dismiss" : "quickUndo"); });
  const qShort = g.evaluate("pad", {velocityPxPerMs: 0.05, settledMs: 100, baseDwellMs: 120});
  assert.ok(!qShort.show && qShort.suppressed && qShort.reason === "quiet" && qShort.dwellMs > 120 && qShort.dwellMs <= 360);
  assert.equal(g.evaluate("pad", {velocityPxPerMs: 0.05, settledMs: 400, baseDwellMs: 120}).show, true);
  assert.equal(g.evaluate("pad", {velocityPxPerMs: 0, settledMs: 50, baseDwellMs: 250}).dwellMs, 360);
  times(15, () => { g.record("pad", "shown"); g.record("pad", "accept"); });
  const rec = g.evaluate("pad", {velocityPxPerMs: 0.05, settledMs: 120, baseDwellMs: 120});
  assert.ok(rec.show && !rec.suppressed && rec.reason === "ok");

  const g2 = Stats.createSuppression();
  times(45, i => g2.record("ctx-" + i, "shown"));
  assert.deepEqual([Object.keys(g2.stats()).length, Object.keys(g2.serialize()).length], [32, 32]);
  assert.deepEqual(Stats.createSuppression(g.serialize()).stats("pad"), g.stats("pad"));
});

test("ContextFrecency: context vs global bonus, half-life decay, 300-entry LRU cap", () => {
  const f = Stats.createFrecency(), HALF_LIFE = 259200000;
  f.record("pcb", "cmd:route", T0); f.record("pcb", "cmd:route", T0 + 1000);
  const sameCtx = f.bonus("pcb", "cmd:route", T0 + 2000), otherCtx = f.bonus("sch", "cmd:route", T0 + 2000);
  const after3d = f.bonus("pcb", "cmd:route", T0 + 2000 + HALF_LIFE), after15d = f.bonus("pcb", "cmd:route", T0 + 2000 + HALF_LIFE * 5);
  assert.ok(sameCtx > otherCtx && otherCtx > 0 && sameCtx <= 40 && after3d < sameCtx && after15d < after3d);

  const f2 = Stats.createFrecency();
  times(350, i => f2.record("pcb", "cmd:item-" + i, T0 + i * 10));
  assert.deepEqual([f2.size(), f2.bonus("pcb", "cmd:item-0", T0 + 4000)], [300, 0]);
  assert.ok(f2.bonus("pcb", "cmd:item-349", T0 + 4000) > 0);
  assert.equal(Stats.createFrecency(f.serialize(), T0 + 2000).bonus("pcb", "cmd:route", T0 + 2000), sameCtx);
});

test("MarkovTable: predictions, thresholds, state/target caps, decay", () => {
  const m = Stats.createMarkov();
  assert.equal(m.record("route", "route"), false);
  times(3, () => m.record("route", "via")); assert.deepEqual(m.predict("route"), []);
  m.record("route", "via"); m.record("route", "measure");
  assert.deepEqual(m.predict("route").map(p => [p.to, p.prob]), [["via", 0.8]]);
  assert.equal(m.predict("route", {minProb: 0.1, minSamples: 4})[1].to, "measure");
  times(15, i => m.record("sch", "tool-" + i)); assert.ok(Object.keys(m.serialize().sch).length <= 8);
  times(45, i => m.record("state-" + i, "next-" + i)); assert.ok(Object.keys(m.serialize()).length <= 32);

  const m2 = Stats.createMarkov();
  times(260, () => m2.record("a", "b")); assert.ok(m2.serialize().a.b <= 205);
  const topList = m.top(3);
  assert.ok(topList.length > 0 && topList.length <= 3);
  assert.deepEqual(Stats.createMarkov(m.serialize()).top(3), topList);
});

test("NamingPrior: accepts style tokens and strictly rejects arbitrary net names", () => {
  const np = Stats.createNamingPrior();
  assert.equal(np.observe({
    rail: "NET_VCC_MOTOR_BRIDGE_48V", activeLow: "SPI_CS_N", pair: "USB_DP/USB_DM", bus: "DATA_BUS_0",
    case: "SCREAMING_NET", loneN: "RESET_N", stems: {rail: ["SECRET_RAIL"]}, netNames: ["U1_PIN3_SECRET"],
  }), false);
  assert.deepEqual(np.prior(), {rail: null, activeLow: null, pair: null, bus: null, case: null, loneN: null});
  assert.equal(np.observe({rail: {stem: "MOTOR_BRIDGE_", sign: "+", mark: "V", zero: false}}), false);
  assert.equal(np.observe({rail: {stem: "", sign: "+", mark: ".", zero: false}, activeLow: "_N", pairs: ["P/N"], bus: "[n]", upper: true, loneN: "activeLow"}), true);
  assert.equal(np.observe({rail: "+3.3V · +5V", activeLow: "_N", pair: "P/N", bus: "[n]", case: "upper", loneN: "activeLow"}), true);

  const p = np.prior({minCount: 2}), json = JSON.stringify(np.serialize());
  assert.deepEqual([p.activeLow, p.pair, p.bus, p.case, p.loneN], ["_N", "P/N", "[n]", "upper", "activeLow"]);
  assert.ok(p.rail !== null && !json.includes("SECRET") && !json.includes("MOTOR") && !json.includes("SPI_CS") && np.describe().length === 6);

  const cleaned = Stats.createNamingPrior({
    rail: [{value: "RAW_NET_NAME_123", count: 99}], activeLow: {RESET_N: 50, _B: 2},
    pair: {"CAN_TX/CAN_RX": 10, "DP/DM": 3}, bus: {ADDR_0: 10, _: 4}, case: {weird: 10, mixed: 2}, loneN: {hack: 10, pair: 2},
  });
  assert.deepEqual(cleaned.prior(), {rail: null, activeLow: "_B", pair: "DP/DM", bus: "_", case: "mixed", loneN: "pair"});
});

// ---- WaffleAdaptive runtime tests ---------------------------------------------
test("WaffleAdaptive: default ON, pref opt-out, webdriver auto-disable & setTestEnabled", () => {
  const prefsMap = new Map();
  withEnv(() => {
    assert.equal(Adaptive.activeTimerCount(), 0);
    for (const v of Object.values(Adaptive.PREF_DEFAULTS)) assert.equal(v, true);
    for (const d of [undefined, "timing", "prewarm", "suppression", "namingPrior", "contextualSearch"]) assert.equal(Adaptive.enabled(d), true);
    prefsMap.set("adaptive.timing", false);
    assert.deepEqual([Adaptive.enabled("timing"), Adaptive.enabled("prewarm"), Adaptive.timing.record("pause", 120), Adaptive.timing.estimate("pause", {fallbackMs: 222})], [false, true, false, 222]);
    prefsMap.set("adaptive.timing", true); prefsMap.set("adaptive.enabled", false);
    assert.deepEqual([Adaptive.enabled(), Adaptive.enabled("prewarm")], [false, false]);
  }, {WafflePrefs: {get: k => prefsMap.get(k)}});

  withEnv(() => {
    assert.deepEqual([Adaptive.enabled(), Adaptive.enabled("timing")], [false, false]);
    Adaptive.setTestEnabled(true); assert.deepEqual([Adaptive.enabled(), Adaptive.enabled("timing")], [true, true]);
    Adaptive.setTestEnabled(false); assert.equal(Adaptive.enabled(), false);
    Adaptive.setTestEnabled(null);
  }, {navigator: {webdriver: true}});
});

test("WaffleAdaptive: timing, suppression, transitions, frecency, naming, persistence & ZERO IDLE TIMERS", () => {
  let now = T0;
  withEnv(storage => {
    Adaptive.setClock(() => now);
    assert.equal(Adaptive.activeTimerCount(), 0);
    times(12, i => assert.equal(Adaptive.timing.record("route.pause", 120 + i * 5, {tool: "route", pointerType: "mouse"}), true));
    assert.equal(Adaptive.activeTimerCount(), 1);
    const est = Adaptive.timing.estimate("route.pause", {tool: "route", pointerType: "mouse", consumer: "route-preview", fallbackMs: 300});
    assert.ok(est >= 110 && est <= 180 && Adaptive.timing.simulateHitRate("route.pause", {tool: "route", pointerType: "mouse", quantile: 0.5}) > 0.4);
    assert.equal(Object.keys(Adaptive.timing.buckets()).length, 1);

    times(12, () => Adaptive.timing.recordOutcome("route-preview", "miss", {wastedMs: 12}));
    assert.ok(Adaptive.timing.estimate("route.pause", {tool: "route", pointerType: "mouse", consumer: "route-preview"}) >= est);
    times(6, () => { Adaptive.suppression.record("route-suggest", "pad", "shown"); Adaptive.suppression.record("route-suggest", "pad", "dismiss"); });
    const se = Adaptive.suppression.evaluate("route-suggest", "pad", {velocityPxPerMs: 0, settledMs: 90, baseDwellMs: 80});
    assert.ok(se.suppressed && se.reason === "quiet");
    times(5, () => Adaptive.transitions.record("route", "via"));
    assert.equal(Adaptive.transitions.predict("route")[0].to, "via");
    Adaptive.frecency.record("pcb", "action:drc");
    assert.ok(Adaptive.frecency.bonus("pcb", "action:drc") > 0);
    assert.equal(Adaptive.naming.observe({activeLow: "_N", pair: "P/N", bus: "[n]", case: "upper", loneN: "activeLow"}), true);

    Adaptive.flush();
    assert.ok(Adaptive.activeTimerCount() === 0 && storage.getItem(Adaptive.TIMING_KEY) && storage.getItem(Adaptive.HABITS_KEY));
    Adaptive._resetMemory();
    assert.ok(Adaptive.transitions.predict("route")[0].to === "via" && Adaptive.naming.prior().activeLow === "_N");
    assert.ok(Adaptive.frecency.bonus("pcb", "action:drc") > 0 && Adaptive.activeTimerCount() === 0);
    Adaptive.setClock(null);
  });
});

test("WaffleAdaptive: speculate concurrency caps, channel replacement, WafflePower.idle() gating & cancellation", async () => {
  const mockPower = makeMockPower(true);
  await withEnv(async () => {
    const skipped = Adaptive.speculate({channel: "a", run: () => "nope"});
    assert.deepEqual([skipped.skipped, skipped.reason, skipped.active(), mockPower.listenerCount()], [true, "power-idle", false, 0]);
    const imm = Adaptive.speculate({channel: "imm", priority: "immediate", run: () => 42});
    assert.deepEqual([await imm.promise, imm.active(), mockPower.listenerCount()], [42, false, 0]);

    mockPower.setIdleSilent(false);
    let a1Cancelled = false, a1Signal = null, oldCancelled = false, bgCancelled = false;
    const resolvers = [], pending = () => new Promise(r => resolvers.push(r));
    const a1 = Adaptive.speculate({channel: "route", signature: "v1", run: s => { a1Signal = s; return pending(); }, onCancel: () => { a1Cancelled = true; }});
    assert.deepEqual([a1.active(), mockPower.listenerCount()], [true, 1]);
    const a2 = Adaptive.speculate({channel: "route", signature: "v2", run: pending});
    assert.deepEqual([a1Cancelled, a1Signal.aborted, a1.active(), a2.active()], [true, true, false, true]);

    const b1 = Adaptive.speculate({channel: "pour", signature: "p1", run: pending});
    assert.deepEqual([a2.active(), b1.active()], [true, true]);
    a2.cancel(); b1.cancel(); assert.equal(mockPower.listenerCount(), 0);

    const j1 = Adaptive.speculate({channel: "ch1", run: pending, onCancel: () => { oldCancelled = true; }});
    const j2 = Adaptive.speculate({channel: "ch2", run: pending}), j3 = Adaptive.speculate({channel: "ch3", run: pending});
    assert.deepEqual([oldCancelled, j1.active(), j2.active(), j3.active()], [true, false, true, true]);
    j2.cancel(); j3.cancel();

    const bg = Adaptive.speculate({channel: "bg", run: () => new Promise(() => {}), onCancel: () => { bgCancelled = true; }});
    assert.equal(mockPower.listenerCount(), 1);
    mockPower.setIdle(true);
    assert.deepEqual([bgCancelled, bg.active(), mockPower.listenerCount(), Adaptive.activeTimerCount()], [true, false, 0, 0]);
    for (const r of resolvers) r();
  }, {WafflePower: mockPower});
});

test("WaffleAdaptive: exportHabits omits timing, importHabits validates, clear scopes & domains", () => {
  withEnv(storage => {
    Adaptive.clear("all");
    let domainResetCount = 0;
    const unreg = Adaptive.registerDomain("route-habits", {title: "Routing habits", describe: () => ["Prefers 45° corners (12 routes)"], reset: () => { domainResetCount++; }});
    times(10, () => Adaptive.timing.record("hover.pause", 150, {tool: "select", pointerType: "mouse"}));
    times(5, () => Adaptive.transitions.record("select", "route"));
    Adaptive.naming.observe({activeLow: "_N", pair: "DP/DM", bus: "_", case: "upper", loneN: "pair"});
    Adaptive.frecency.record("sch", "insert:resistor", T0);
    Adaptive.flush();

    const desc = Adaptive.describe(), exported = Adaptive.exportHabits(), parsed = JSON.parse(exported);
    assert.ok(desc.timing.length && desc.transitions.length && desc.naming.length && desc.frecency.length && desc.domains[0]?.id === "route-habits");
    assert.deepEqual([parsed.format, parsed.version, Array.isArray(parsed.frecency), exported.includes("hover.pause")], [Adaptive.HABITS_FORMAT, 1, true, false]);
    for (const k of ["histograms", "controllers", "suppression", "transitions"]) assert.equal(k in parsed, false);

    Adaptive.clear("timing");
    assert.ok(storage.getItem(Adaptive.TIMING_KEY) === null && storage.getItem(Adaptive.HABITS_KEY));
    assert.deepEqual([Object.keys(Adaptive.timing.buckets()).length, Adaptive.naming.prior().activeLow, domainResetCount], [0, "_N", 0]);
    Adaptive.clear("all"); assert.deepEqual([Adaptive.naming.prior().activeLow, domainResetCount], [null, 0]);
    Adaptive.clear("all", {includeDomains: true}); assert.equal(domainResetCount, 1);

    assert.throws(() => Adaptive.importHabits("not json"));
    assert.throws(() => Adaptive.importHabits(JSON.stringify({format: "wrong", version: 1})));
    assert.equal(Adaptive.importHabits(exported).ok, true);
    assert.ok(Adaptive.naming.prior().pair === "DP/DM" && Adaptive.frecency.bonus("sch", "insert:resistor", T0) > 0);
    unreg(); Adaptive.clear("all"); assert.equal(Adaptive.activeTimerCount(), 0);
  });
});

test("WaffleAdaptive: hard 16 KB serialized byte cap per store", () => {
  withEnv(storage => {
    Adaptive.clear("all");
    times(64, i => times(20, j => Adaptive.timing.record(`metric_${i}_long_name_bucket`, 50 + j * 100, {tool: "tool_" + i, pointerType: "mouse"})));
    times(300, i => Adaptive.frecency.record("context_" + (i % 10), `cmd:very_long_command_identifier_key_${i}_0123456789abcdef`, T0 + i));
    Adaptive.flush();
    for (const k of [Adaptive.TIMING_KEY, Adaptive.HABITS_KEY]) { const raw = storage.getItem(k); assert.ok(raw && utf8Bytes(raw) <= 16384); }
    assert.equal(Adaptive.activeTimerCount(), 0);
  });
});

// ---- Code review regression tests ---------------------------------------------
test("Regression: ContextFrecency portable key allowlist & score/ts clamping", () => {
  const f = Stats.createFrecency();
  const allowed = ["cmd:route", "menu:file.save", "set:grid.mm", "pref:theme.dark", "help:shortcuts", "insert:resistor", "action:drc", "view:top", "tool:via", "panel:signals"];
  const forbidden = [
    "net:VCC_MOTOR_48V", "file:/Users/alice/secret.waffle", "ncls:HV_BUS", "obj:U1", "pad:U1.1", "pin:J1.2",
    "doc:MainSheet", "project:SecretBoard", "recent:board.waffle", "query:secret", "note:todo",
    "lbl:SPI_CS_N", "lib:corp-parts", "part:resistor", "bare_key", "__proto__:x",
  ];
  for (const k of allowed) assert.equal(f.record("pcb", k, T0), true);
  for (const k of forbidden) assert.deepEqual([f.record("pcb", k, T0), f.bonus("pcb", k, T0)], [false, 0]);
  assert.equal(f.size(), allowed.length);
  const imported = Stats.createFrecency([
    ["pcb", "net:SECRET_NET", 50, T0], ["pcb", "file:/etc/passwd", 50, T0],
    ["pcb", "project:Confidential", 50, T0], ["pcb", "cmd:pinned", 999999, T0 + 365 * 86400 * 1000],
  ], T0);
  assert.deepEqual(imported.serialize(), [["pcb", "cmd:pinned", 1000, T0 + 60000]]);
});

test("Regression: ThresholdController all-late step-down, no bang-bang, cooldown serialization", () => {
  const cLate = Stats.createController();
  times(7, () => cLate.record("late")); assert.equal(cLate.quantile(), 0.45);
  cLate.record("late"); assert.equal(cLate.quantile(), 0.40);
  times(3, () => cLate.record("late")); assert.equal(cLate.quantile(), 0.40);
  cLate.record("late"); assert.equal(cLate.quantile(), 0.35);

  const cNoBang = Stats.createController();
  times(8, () => cNoBang.record("miss")); assert.equal(cNoBang.quantile(), 0.50);
  times(8, () => cNoBang.record("hit")); assert.equal(cNoBang.quantile(), 0.50);

  const cSer = Stats.createController();
  times(10, () => cSer.record("miss"));
  const raw = cSer.serialize(), cRestored = Stats.createController(raw);
  assert.equal(raw.c, 2);
  cRestored.record("miss"); assert.equal(cRestored.quantile(), 0.50);
  cRestored.record("miss"); assert.equal(cRestored.quantile(), 0.55);
});

test("Regression: hierarchical timing fallback dynamically aggregates matching histograms", () => {
  withEnv(() => {
    Adaptive.clear("all");
    times(5, () => { Adaptive.timing.record("pause", 100, {tool: "select", pointerType: "mouse"}); Adaptive.timing.record("pause", 120, {tool: "move", pointerType: "mouse"}); });
    times(12, () => Adaptive.timing.record("other.metric", 2000, {tool: "route", pointerType: "mouse"}));
    const est = (tool, pointerType) => Adaptive.timing.estimate("pause", {tool, pointerType, minSamples: 8, fallbackMs: 999});
    const t2 = est("route", "mouse"); assert.ok(t2 >= 80 && t2 <= 150);
    times(5, () => { Adaptive.timing.record("pause", 400, {tool: "route", pointerType: "mouse"}); Adaptive.timing.record("pause", 500, {tool: "route", pointerType: "touch"}); });
    const t3 = est("route", "pen"), t4 = est("measure", "pen");
    assert.ok(t3 >= 340 && t3 <= 560 && t4 >= 80 && t4 <= 560 && t4 !== 999);
    times(10, () => Adaptive.timing.record("pause", 1000, {tool: "measure", pointerType: "pen"}));
    const t1 = est("measure", "pen"); assert.ok(t1 >= 800 && t1 <= 1200);
    Adaptive.clear("all");
  });
});

test("Regression: NamingPrior rejects '-' sign, aligns rail separators, caps deserialization", () => {
  const np = Stats.createNamingPrior();
  const badRails = [
    {stem: "", sign: "-", mark: "V", zero: false}, "-3V3", "-3.3V · -5V", "VDD3V3",
    {stem: "VDD", sign: "", mark: "V", zero: false}, {stem: "BATT", sign: "", mark: "V", zero: false}, {stem: "V", sign: "", mark: "V", zero: false},
  ];
  for (const bad of badRails) assert.equal(np.observe({rail: bad}), false);
  assert.equal(np.prior().rail, null);

  for (const sample of [
    {stem: "VDD_", sign: "", mark: "V", zero: false}, {stem: "VDDCORE_", sign: "", mark: "V", zero: false},
    {stem: "VOUT-", sign: "", mark: ".", zero: false}, {stem: "VREG.", sign: "+", mark: "V", zero: false},
    {stem: "PVCC_", sign: "", mark: "V", zero: true}, {stem: "BATT_", sign: "", mark: "V", zero: false}, {stem: "V_", sign: "", mark: "V", zero: false},
  ]) {
    const one = Stats.createNamingPrior();
    assert.equal(one.observe({rail: sample}), true);
    assert.deepEqual(Stats.createNamingPrior(one.serialize()).prior().rail, one.prior().rail);
    assert.ok(Stats.NamingPrior.sanitizeRail(one.prior().rail.id) !== null);
  }
  const spoof = Stats.NamingPrior.sanitizeRail({id: "+3.3V · +5V", stem: "BATT_", sign: "", mark: "V", zero: false});
  assert.deepEqual([spoof?.value.id, spoof?.key], ["BATT_3V3 · BATT_5V", "BATT_3V3 · BATT_5V"]);

  const NP = Stats.NamingPrior;
  for (const [fn, inp, exp] of [
    [NP.sanitizeActiveLow, "~", null], [NP.sanitizeActiveLow, "_BAR", null], [NP.sanitizeActiveLow, "~{}", "~{}"], [NP.sanitizeActiveLow, "n suffix", "n suffix"],
    [NP.sanitizePair, "t/c", "t/c"], [NP.sanitizePair, "T/C", "T/C"], [NP.sanitizePair, "p/n", "P/N"], [NP.sanitizePair, " dp / dm ", "DP/DM"], [NP.sanitizePair, "D+/D-", null],
    [NP.sanitizeBus, "<n>", null], [NP.sanitizeBus, "[n]", "[n]"], [NP.sanitizeCase, "lower", null], [NP.sanitizeCase, "upper", "upper"], [NP.sanitizeCase, "mixed", "mixed"],
  ]) assert.equal(fn(inp), exp);

  const flooded = {activeLow: {}};
  times(20, i => { flooded.activeLow["BAD_" + i] = 5; }); flooded.activeLow._L = 10;
  assert.equal(Stats.createNamingPrior(flooded).prior().activeLow, null);
  const bigSer = Stats.createNamingPrior({rail: [{value: "+3V3", count: 0.4}, {value: "+5V", count: 500000}], activeLow: {_N: 0.5, _B: 999999}}).serialize();
  assert.deepEqual([bigSer.rail.length, bigSer.rail[0].count, bigSer.activeLow._N, bigSer.activeLow._B], [1, 1000, undefined, 1000]);
  assert.equal(Stats.createNamingPrior({rail: Array.from({length: 30}, () => ({value: "+3V3", count: 10}))}).serialize().rail[0].count, 160);
});

test("Regression: prototype hardening, importHabits >64KB & non-string rejection", () => {
  const supp = Stats.createSuppression(JSON.parse('{"__proto__":[10,0,10,0],"constructor":[5,0,5,0],"prototype":[5,0,5,0],"pad":[2,1,1,0]}'));
  const mk = Stats.createMarkov(JSON.parse('{"__proto__":{"a":5},"route":{"__proto__":5,"constructor":5,"via":5}}'));
  const np = Stats.createNamingPrior(JSON.parse('{"activeLow":{"__proto__":5,"constructor":5,"_N":3}}'));
  assert.ok(Object.keys(supp.stats()).length === 1 && Object.getPrototypeOf(supp.serialize()) === null);
  assert.ok(Object.keys(mk.serialize()).length === 1 && Object.keys(mk.serialize().route).length === 1 && Object.getPrototypeOf(mk.serialize()) === null);
  assert.ok(np.prior().activeLow === "_N" && Object.getPrototypeOf(np.serialize().activeLow) === null && Object.prototype.polluted === undefined);

  withEnv(() => {
    for (const bad of [{format: Adaptive.HABITS_FORMAT, version: 1}, null, 12345]) assert.throws(() => Adaptive.importHabits(bad), /Invalid/);
    assert.throws(() => Adaptive.importHabits("x".repeat(65537)), /maximum size/i);
    const payload = '{"format":"waffle-adaptive-habits","version":1,"naming":{"activeLow":{"__proto__":5,"_N":2}},"frecency":[["__proto__","cmd:ok",5,1700000000000]]}';
    assert.equal(Adaptive.importHabits(payload).ok, true);
    assert.deepEqual([Object.prototype.polluted, Adaptive.naming.prior().activeLow], [undefined, "_N"]);
    Adaptive.clear("all");
  });
});

test("Regression: setTestEnabled(false) disables adaptive even outside webdriver", () => {
  for (const nav of [{webdriver: false}, undefined]) {
    withEnv(() => {
      assert.equal(Adaptive.enabled(), true); Adaptive.setTestEnabled(false);
      assert.deepEqual([Adaptive.enabled(), Adaptive.enabled("timing"), Adaptive.timing.record("pause", 100)], [false, false, false]);
      Adaptive.setTestEnabled(null); assert.equal(Adaptive.enabled(), true);
    }, {navigator: nav});
  }
});

test("Regression: NITs - clamped dismissRate, registerDomain notify, sync mock timer, routing-habits cleanup", () => {
  const g = Stats.createSuppression();
  times(8, () => { g.record("pad", "shown"); g.record("pad", "quickUndo"); });
  assert.deepEqual([g.stats("pad").dismissRate, g.stats("pad").quiet], [1, true]);

  withEnv(storage => {
    Adaptive.clear("all");
    times(8, () => { Adaptive.suppression.record("ch", "pad", "shown"); Adaptive.suppression.record("ch", "pad", "quickUndo"); });
    const desc = Adaptive.describe();
    assert.ok(desc.suppression.some(l => l.includes("100% dismissed")) && !desc.suppression.some(l => /(?:10[1-9]|1[1-9]\d|[2-9]\d{2})%/.test(l)));

    const events = [], stop = Adaptive.onChange(ev => events.push(ev));
    const domCount = () => events.filter(e => e?.type === "domains" && e.id === "test-dom").length;
    const u1 = Adaptive.registerDomain("test-dom", {title: "Test 1", describe: () => ["v1"], reset() {}});
    const u2 = Adaptive.registerDomain("test-dom", {title: "Test 2", describe: () => ["v2"], reset() {}});
    u1(); assert.deepEqual([domCount(), Adaptive.describe().domains.find(d => d.id === "test-dom")?.title], [2, "Test 2"]);
    u2(); u2(); assert.equal(domCount(), 3); stop();

    const rKeys = ["atrium.routing.habits", "atrium.routing.habits@BoardA", "atrium.routing.habits@BoardB"];
    for (const k of rKeys) storage.setItem(k, '{"routes":3}');
    storage.setItem("unrelated.key", "keep");
    Adaptive.clear("all", {includeDomains: true});
    for (const k of rKeys) assert.equal(storage.getItem(k), null);
    assert.equal(storage.getItem("unrelated.key"), "keep");
  });

  withEnv(syncStorage => {
    assert.deepEqual([Adaptive.timing.record("sync.test", 100), Adaptive.activeTimerCount()], [true, 0]);
    assert.ok(syncStorage.getItem(Adaptive.TIMING_KEY) !== null); Adaptive.clear("all");
  }, {setTimeout: fn => { fn(); return 999; }});
});

// ---- Wave-2 polish & future-proofing tests ------------------------------------
test("Wave-2: speculate() re-entrancy (same-channel, global-cap, clear())", async () => {
  await withEnv(async () => {
    let outerRunCalls = 0, innerHandle = null, innerCancelReason = null, resolveInner = null;
    const first = Adaptive.speculate({
      channel: "route", signature: "v1", run: () => new Promise(() => {}),
      onCancel: reason => {
        assert.equal(reason, "replaced");
        innerHandle = Adaptive.speculate({
          channel: "route", signature: "v3",
          run: () => new Promise(r => { resolveInner = r; }),
          onCancel: r => { innerCancelReason = r; },
        });
      },
    });
    const outerRet = Adaptive.speculate({channel: "route", signature: "v2", run: () => { outerRunCalls++; return new Promise(() => {}); }});
    assert.deepEqual([first.status(), outerRunCalls, outerRet, innerHandle.active(), innerHandle.signature, innerCancelReason], ["cancelled", 0, innerHandle, true, "v3", null]);
    resolveInner("inner-ok");
    assert.deepEqual([await innerHandle.promise, innerHandle.active()], ["inner-ok", false]);

    let spawnCount = 0;
    const spawnSelf = idx => Adaptive.speculate({
      channel: "evict-" + idx, run: () => new Promise(() => {}),
      onCancel: reason => { if (reason === "evicted" && spawnCount < 20) spawnSelf("re-" + (++spawnCount)); },
    });
    const g1 = spawnSelf(1), g2 = spawnSelf(2), g3 = Adaptive.speculate({channel: "evict-3", run: () => new Promise(() => {})});
    assert.ok(spawnCount <= 6 && g3.skipped === true && g3.reason === "capacity" && !g1.active() && !g2.active());
    Adaptive.clear("timing");

    let resurrected = null;
    const doom = Adaptive.speculate({
      channel: "doom", run: () => new Promise(() => {}),
      onCancel: reason => { assert.equal(reason, "clear"); resurrected = Adaptive.speculate({channel: "zombie", run: () => new Promise(() => {})}); },
    });
    Adaptive.clear("all");
    assert.deepEqual(
      [doom.active(), doom.status(), resurrected?.skipped, resurrected?.reason, Adaptive.cancelSpeculation("zombie"), Adaptive.cancelSpeculation("doom")],
      [false, "cancelled", true, "clearing", false, false]
    );
  });
});

test("Wave-2: speculate() dedup, status/peek/elapsedMs, reasons, cancelSpeculation, no unhandled rejection", async () => {
  let now = 10000;
  await withEnv(async () => {
    Adaptive.setClock(() => now);
    let runCount = 0, resolveJob = null;
    const h1 = Adaptive.speculate({channel: "pour", signature: "sig-42", run: () => { runCount++; return new Promise(r => { resolveJob = r; }); }});
    assert.deepEqual([h1.startedAt, h1.status(), h1.peek(), h1.elapsedMs()], [10000, "pending", undefined, 0]);
    now = 10050;
    assert.deepEqual([h1.elapsedMs(), Adaptive.speculate({channel: "pour", signature: "sig-42", run: () => { runCount++; return "no"; }}), runCount], [50, h1, 1]);
    now = 10120; resolveJob(0);
    assert.deepEqual([await h1.promise, h1.status(), h1.peek()], [0, "resolved", 0]);
    now = 10500; assert.equal(h1.elapsedMs(), 120);
    h1.cancel(); assert.equal(h1.peek(), undefined);

    const h3 = Adaptive.speculate({channel: "peek-clear", signature: "pc", run: () => "cached-val"});
    assert.equal(await h3.promise, "cached-val"); Adaptive.clear("timing"); assert.equal(h3.peek(), undefined);

    const hErr = Adaptive.speculate({channel: "err-ch", run: () => Promise.reject(new Error("expected-fail"))});
    await assert.rejects(hErr.promise, /expected-fail/);
    assert.deepEqual([hErr.status(), hErr.peek()], ["rejected", undefined]);

    let cancelReason = null, rejCancel = null, rejLater = null;
    const unawaited = Adaptive.speculate({
      channel: "abort-ch", onCancel: r => { cancelReason = r; },
      run: sig => new Promise((_, rej) => { rejCancel = rej; sig.addEventListener?.("abort", () => rej(new Error("aborted-job"))); }),
    });
    assert.deepEqual([Adaptive.cancelSpeculation("abort-ch", "user"), cancelReason, unawaited.status(), Adaptive.cancelSpeculation("abort-ch")], [true, "user", "cancelled", false]);

    Adaptive.speculate({channel: "late-rej", run: () => new Promise((_, rej) => { rejLater = rej; })});
    assert.equal(Adaptive.cancelSpeculation("late-rej", "user"), true);
    rejLater(new Error("late-after-cancel"));

    const awaited = Adaptive.speculate({channel: "awaited-cancel", run: () => new Promise((_, rej) => { rejCancel = rej; })});
    awaited.cancel("user"); rejCancel(new Error("cancelled-reject"));
    assert.deepEqual([await awaited.promise, awaited.status()], [null, "cancelled"]);
    await Promise.resolve(); await Promise.resolve(); Adaptive.setClock(null);
  });
});

test("Wave-2: lifecycle pagehide & visibilitychange (hidden) cancel jobs and flush", async () => {
  const winL = new Map(), docL = new Map();
  const push = (m, t, fn) => (m.has(t) ? m.get(t) : m.set(t, []).get(t)).push(fn);
  const mockDoc = {hidden: false, visibilityState: "visible", addEventListener: (t, fn) => push(docL, t, fn)};
  const adaptivePath = require.resolve("../../app/shell/workbench/adaptive.js");
  const savedCache = require.cache[adaptivePath], savedGlobal = globalThis.WaffleAdaptive;
  try {
    await withGlobals({localStorage: makeStorage(), addEventListener: (t, fn) => push(winL, t, fn), document: mockDoc, WafflePrefs: undefined, navigator: {webdriver: false}}, async () => {
      delete require.cache[adaptivePath];
      const Fresh = require(adaptivePath); Fresh.setTestEnabled(true);
      let bgReason = null, immReason = null;
      const bgJob = Fresh.speculate({channel: "bg-vis", priority: "normal", run: () => new Promise(() => {}), onCancel: r => { bgReason = r; }});
      const immJob = Fresh.speculate({channel: "imm-vis", priority: "immediate", run: () => new Promise(() => {}), onCancel: r => { immReason = r; }});
      Fresh.timing.record("vis.test", 100); assert.equal(Fresh.activeTimerCount(), 1);
      mockDoc.hidden = true; mockDoc.visibilityState = "hidden";
      for (const fn of docL.get("visibilitychange") || []) fn();
      assert.deepEqual([bgReason, bgJob.status(), immReason, immJob.active(), Fresh.activeTimerCount()], ["hidden", "cancelled", null, true, 0]);
      assert.ok(globalThis.localStorage.getItem(Fresh.TIMING_KEY) !== null);
      Fresh.timing.record("ph.test", 120);
      for (const fn of winL.get("pagehide") || []) fn();
      assert.deepEqual([immReason, immJob.status(), Fresh.activeTimerCount()], ["pagehide", "cancelled", 0]);
      Fresh.clear("all");
    });
  } finally {
    require.cache[adaptivePath] = savedCache; globalThis.WaffleAdaptive = savedGlobal;
    globalThis.WaffleKernelHost?.provide?.("adaptive", savedGlobal ?? null);
  }
});

test("Wave-2: schema forward-compatibility (version > VERSION read-only, v1.x foreign keys, importHabits errors)", () => {
  withEnv(storage => {
    const futureT = JSON.stringify({version: 2, futureField: {ok: true}, histograms: {}});
    const futureH = JSON.stringify({format: Adaptive.HABITS_FORMAT, version: 2, futurePref: 123});
    storage.setItem(Adaptive.TIMING_KEY, futureT); storage.setItem(Adaptive.HABITS_KEY, futureH);
    Adaptive.timing.record("pause", 120); Adaptive.naming.observe({activeLow: "_N"});
    assert.equal(Adaptive.activeTimerCount(), 0); Adaptive.flush();
    assert.deepEqual([storage.getItem(Adaptive.TIMING_KEY), storage.getItem(Adaptive.HABITS_KEY)], [futureT, futureH]);

    Adaptive.clear("all"); Adaptive.timing.record("pause", 120); Adaptive.flush();
    assert.equal(JSON.parse(storage.getItem(Adaptive.TIMING_KEY)).version, 1);

    Adaptive._resetMemory();
    storage.setItem(Adaptive.TIMING_KEY, JSON.stringify({version: 1, histograms: {}, controllers: {}, suppression: {}, transitions: {}, v1ExtA: {hello: "world"}, v1ExtB: [1, 2, 3]}));
    storage.setItem(Adaptive.HABITS_KEY, JSON.stringify({format: Adaptive.HABITS_FORMAT, version: 1, naming: {activeLow: {_N: 2}}, frecency: [], v1HabitExt: {preserved: true}}));
    Adaptive.timing.record("pause", 150); Adaptive.frecency.record("pcb", "cmd:route", T0); Adaptive.flush();
    const sT = JSON.parse(storage.getItem(Adaptive.TIMING_KEY)), sH = JSON.parse(storage.getItem(Adaptive.HABITS_KEY));
    assert.deepEqual([sT.v1ExtA, sT.v1ExtB, sH.v1HabitExt], [{hello: "world"}, [1, 2, 3], {preserved: true}]);

    Adaptive._resetMemory();
    storage.setItem(Adaptive.HABITS_KEY, JSON.stringify({format: Adaptive.HABITS_FORMAT, version: 1, naming: {activeLow: {_N: 3}}, frecency: [], hugeForeign: "x".repeat(20000)}));
    Adaptive.frecency.record("pcb", "cmd:keep", T0); Adaptive.flush();
    const shrunkH = storage.getItem(Adaptive.HABITS_KEY);
    assert.ok(utf8Bytes(shrunkH) <= 16384 && !("hugeForeign" in JSON.parse(shrunkH)) && JSON.parse(shrunkH).naming.activeLow._N === 3);

    Adaptive.clear("all");
    Adaptive.naming.observe({activeLow: "_B", pair: "P/N"}); Adaptive.frecency.record("pcb", "cmd:stay", T0); Adaptive.flush();
    for (const [inp, re] of [
      ["{bad json", /This file is not valid JSON\./], ["[1, 2, 3]", /Unsupported adaptive habits format\./], ["null", /Unsupported adaptive habits format\./],
      [JSON.stringify({format: Adaptive.HABITS_FORMAT, version: 2}), /These adaptive habits were exported by a newer version of Waffle\./],
    ]) assert.throws(() => Adaptive.importHabits(inp), re);
    assert.deepEqual([Adaptive.naming.prior().activeLow, Adaptive.naming.prior().pair], ["_B", "P/N"]);
    assert.ok(Adaptive.frecency.bonus("pcb", "cmd:stay", T0) > 0);
    Adaptive.clear("all");
  });
});

test("Wave-2: localStorage SecurityError & QuotaExceededError resilience, zero leaked timers", () => {
  const savedDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {configurable: true, get() { const e = new Error("Access denied"); e.name = "SecurityError"; throw e; }});
    withGlobals({WafflePrefs: undefined, navigator: {webdriver: false}}, () => {
      Adaptive._resetMemory(); Adaptive.setTestEnabled(null);
      assert.deepEqual([Adaptive.timing.record("sec.test", 100), Adaptive.naming.observe({activeLow: "_N"})], [true, true]);
      assert.doesNotThrow(() => Adaptive.flush()); assert.equal(Adaptive.activeTimerCount(), 0);
      assert.doesNotThrow(() => Adaptive.clear("all", {includeDomains: true})); assert.equal(Adaptive.activeTimerCount(), 0);
    });
  } finally { if (savedDesc) Object.defineProperty(globalThis, "localStorage", savedDesc); else delete globalThis.localStorage; }

  const quotaStorage = makeStorage();
  quotaStorage.setItem = () => { const e = new Error("Quota exceeded"); e.name = "QuotaExceededError"; throw e; };
  withEnv(() => {
    assert.deepEqual([Adaptive.timing.record("quota.test", 120), Adaptive.frecency.record("pcb", "cmd:route", T0)], [true, true]);
    assert.doesNotThrow(() => Adaptive.flush()); assert.equal(Adaptive.activeTimerCount(), 0); Adaptive.clear("all");
  }, {localStorage: quotaStorage});
});

test("Wave-2: LogHistogram 1e308 clamp, SuppressionGate rounding, Frecency opts/isPortableKey, futureDomain pref, palette-search cleanup", () => {
  const h = Stats.createHistogram({b: new Array(Stats.LogHistogram.BINS).fill(1e308), n: 1e308});
  assert.ok(Number.isFinite(h.totalWeight()) && h.totalWeight() <= Stats.LogHistogram.BINS * 1e6);
  assert.ok(Number.isFinite(h.quantile(0.5)) && Number.isFinite(h.mean()) && Number.isFinite(h.simulateHitRate(100)));
  assert.ok(h.serialize().b.every(v => Number.isFinite(v) && v <= 1e6));

  const mv = Stats.createSuppression().evaluate("pad", {velocityPxPerMs: 0.9, baseDwellMs: 95.6});
  assert.deepEqual([mv.reason, mv.dwellMs], ["moving", 96]);
  for (const [k, exp] of [["cmd:route", true], ["  action:drc  ", true], ["net:VCC", false], [null, false]]) assert.equal(Stats.ContextFrecency.isPortableKey(k), exp);
  assert.deepEqual([Adaptive.frecency.isPortableKey("tool:via"), Adaptive.frecency.isPortableKey("file:/tmp/a")], [true, false]);

  const custom = Stats.createFrecency(null, T0, {keyPattern: null, maxEntries: 2, halfLifeMs: 1000});
  assert.deepEqual(
    ["arbitrary-key-1", "__proto__", "arbitrary-key-2", "arbitrary-key-3"].map(k => custom.record("ctx", k, T0)),
    [true, false, true, true]
  );
  assert.deepEqual([custom.size(), custom.bonus("ctx", "arbitrary-key-1", T0)], [2, 0]);
  const b0 = custom.bonus("ctx", "arbitrary-key-3", T0), bLater = custom.bonus("ctx", "arbitrary-key-3", T0 + 5000);
  assert.ok(b0 > bLater && bLater > 0);

  const prefsMap = new Map(), resetCalls = [];
  withEnv(storage => {
    assert.equal(Adaptive.enabled("futureDomain"), true);
    prefsMap.set("adaptive.futureDomain", false); assert.equal(Adaptive.enabled("futureDomain"), false);
    prefsMap.set("adaptive.futureDomain", true); assert.equal(Adaptive.enabled("futureDomain"), true);
    storage.setItem("atrium-palette-recent", '["cmd:route"]'); storage.setItem("search.usage", '{"cmd:route":3}'); storage.setItem("unrelated.keep", "yes");
    Adaptive.clear("all", {includeDomains: true});
    assert.deepEqual(
      [storage.getItem("atrium-palette-recent"), storage.getItem("search.usage"), storage.getItem("unrelated.keep"), resetCalls],
      [null, null, "yes", [["search.usage"]]]
    );
  }, {WafflePrefs: {get: k => prefsMap.get(k), reset: keys => resetCalls.push(keys)}});
});

test("Wave-2: ContextFrecency.delete O(1) removal & empty index cleanup", () => {
  const f = Stats.createFrecency();
  assert.deepEqual([f.record("pcb", "cmd:route", T0), f.record("sch", "cmd:route", T0), f.record("pcb", "cmd:via", T0), f.size()], [true, true, true, 3]);
  assert.equal(f.bonus("pcb", "cmd:route", T0), f.bonus("sch", "cmd:route", T0));
  assert.deepEqual([f.delete("pcb", "cmd:route"), f.delete("pcb", "cmd:route"), f.size()], [true, false, 2]);
  assert.ok(f.bonus("pcb", "cmd:route", T0) > 0 && f.bonus("pcb", "cmd:route", T0) < f.bonus("sch", "cmd:route", T0));
  assert.deepEqual([f.delete("sch", "cmd:route"), f.size(), f.bonus("pcb", "cmd:route", T0), f.bonus("sch", "cmd:route", T0)], [true, 1, 0, 0]);
  assert.ok(f.bonus("pcb", "cmd:via", T0) > 0);
  for (const bad of ["cmd:missing", "__proto__", "", null]) assert.equal(f.delete("pcb", bad), false);
  assert.deepEqual(f.serialize().map(r => r[1]), ["cmd:via"]);

  const custom = Stats.createFrecency(null, T0, {keyPattern: null, maxEntries: 8, halfLifeMs: 10000});
  custom.record("scope", "doc-1", T0); custom.record("scope", "doc-2", T0);
  assert.deepEqual([custom.delete("scope", "doc-1"), custom.size(), custom.bonus("scope", "doc-1", T0)], [true, 1, 0]);
  assert.ok(custom.bonus("scope", "doc-2", T0) > 0);
});

test("Wave-2: WaffleAdaptive.sharedRanker caching, seed(), clear('all') & _resetMemory()", () => {
  const prefsMap = new Map();
  withEnv(storage => {
    Adaptive.setClock(() => T0);
    const r1 = Adaptive.sharedRanker("palette-warm"), r2 = Adaptive.sharedRanker("  palette-warm  ");
    const rOther = Adaptive.sharedRanker("other-scope"), isolated = Adaptive.cacheRanker("palette-warm");
    assert.ok(r1 === r2 && Object.isFrozen(r1) && r1 !== rOther && r1 !== isolated);
    assert.equal(r1.seed("doc-A", T0), true);
    const s = r1.score("doc-A", T0);
    assert.ok(r1.size() === 1 && s > 0 && r2.score("doc-A", T0) === s && isolated.score("doc-A", T0) === 0);
    assert.deepEqual([r1.seed("doc-A", T0), r1.score("doc-A", T0)], [false, s]);
    assert.deepEqual([r1.forget("doc-A"), r1.score("doc-A", T0), r1.seed("doc-A", T0)], [true, 0, true]);
    assert.equal(r1.seed({id: "obj"}, T0), false);
    prefsMap.set("adaptive.prewarm", false); assert.equal(r1.seed("doc-B", T0), false);
    prefsMap.set("adaptive.prewarm", true); assert.equal(r1.score("doc-B", T0), 0);

    Adaptive.clear("timing"); assert.ok(Adaptive.sharedRanker("palette-warm") === r1 && r1.score("doc-A", T0) > 0);
    Adaptive.clear("all");
    const r3 = Adaptive.sharedRanker("palette-warm");
    assert.ok(r3 !== r1 && r1.size() === 0 && r1.score("doc-A", T0) === 0 && r3.size() === 0);
    r3.seed("doc-C", T0); Adaptive._resetMemory();
    const r4 = Adaptive.sharedRanker("palette-warm");
    assert.ok(r4 !== r3 && r3.size() === 0 && r4.size() === 0 && Adaptive.activeTimerCount() === 0 && storage.length === 0);
    Adaptive.setClock(null);
  }, {WafflePrefs: {get: k => prefsMap.get(k)}});
});

require("../support/async-suite.cjs")(run);
