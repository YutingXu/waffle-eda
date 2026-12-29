"use strict";
// Tests for WaffleAdaptive consumers: route-habits, route-suggest, net-intent-index, palette.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
const {
  makeStorage, withGlobals, withFakeTimers, makeMockAdaptive, makeTestRunner, times,
} = require("../support/adaptive-harness.cjs");

for (const f of [
  "model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "viastack",
  "pcb-pours", "import-link", "connectivity", "net-ties", "net-intent", "altium-rules",
  "query", "signals", "rules", "router", "keymap", "nav-common", "palette-words",
  "palette", "search-data", "search-index", "net-intent-index",
]) require(appFile(f + ".js"));
require("../../app/packages/pcb-routing/route-suggest-engine.js");
require("../../app/packages/pcb-routing/route-habits.js");
require("../../app/packages/pcb-routing/route-suggest.js");

const A = globalThis.Waffle, HB = globalThis.WaffleRouteHabits, RS = globalThis.WaffleRouteSuggest;
const X = globalThis.WaffleNetIntentIndex, P = globalThis.WafflePalette;
const {test, run} = makeTestRunner("adaptive-consumers", {prefix: "ok   ", failPrefix: "FAIL "});

const trackPlan = (net, layer = "Top", width = 0.2) => ({add: [{kind: "track", layer, width, net, points: [[0, 0], [10, 0]]}]});
const mkCmd = (id, label, keywords) => ({key: "cmd:" + id, kind: "command", label, detail: "Tools › " + label, alias: id, keywords, run() {}});

function makeBoard(o = {}) {
  const d = A.sheet("pcb", "Adaptive test");
  d.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const pad = (id, x, y, net) => ({id, kind: "pad", x, y, w: 1.4, h: 1.4, shape: "round", drill: 0.7, layer: "Multi", net});
  d.items.push(pad("pa", 5, 15, "SIG"), pad("pb", 35, 15, "SIG"));
  if (o.wall) d.items.push({id: "wall", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[20, 3], [20, 27]]});
  return {d, defs: new Map()};
}

function makeRouteHost(d, defs) {
  const history = [], infos = [];
  const wires = () => {
    const pads = d.items.filter(i => i.kind === "pad" && i.net === "SIG");
    const routed = d.items.some(i => i.kind === "track" && i.net === "SIG" && i.points.some(p => Math.hypot(p[0] - 35, p[1] - 15) < 1e-6));
    return routed ? [] : [{net: "SIG", from: [pads[0].x, pads[0].y], to: [pads[1].x, pads[1].y], fromLabel: "pa", toLabel: "pb"}];
  };
  return {
    doc: () => d, defs: () => defs, project: () => ({name: "AdaptivePRJ", documents: [d], library: []}),
    tool: () => "route", revision: () => history.length, view: () => ({scale: () => 20}),
    connections: () => ({airwires: wires()}), activeLayer: () => "Top", len: mm => mm.toFixed(2) + " mm",
    edit(fn) { history.push(JSON.stringify(d.items)); fn(); }, info: m => infos.push(m), redrawOverlay() {}, history, infos,
  };
}

let uid = 0;
function makeSchProject(labels = []) {
  const p = A.project("NamingTest", []);
  labels.forEach((text, k) => p.documents[0].items.push({id: "nl" + (++uid), kind: "netlabel", text, x: 100, y: k * 5}));
  return p;
}

function makePaletteHost(project) {
  const sch = project.documents.find(d => d.kind === "schematic"), pcb = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d])), listeners = {};
  let current = pcb.id, selection = [];
  const host = {
    project: () => project, defs: () => defs, currentId: () => current,
    doc: () => project.documents.find(d => d.id === current), selection: () => selection, units: () => "mm",
    registerAction() {}, on(t, f) { (listeners[t] ||= []).push(f); }, onEdit(f, o) { return this.on("change", f, o); },
    selectDocument(id) { current = id; }, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() {},
  };
  return {host, sch, pcb, setCurrent: id => { current = id; }, setSelection: s => { selection = s; }};
}

// 1. route-habits.js
test("route-habits: defaults ON when pref unset, respects explicit opt-out, registers adaptive domain", () => {
  const {d, defs} = makeBoard(), mock = makeMockAdaptive(), project = {name: "HabitsAdaptiveTest"};
  withGlobals({WafflePref: undefined, WafflePrefs: undefined, WaffleAdaptive: mock, WaffleNavHost: {project: () => project}}, () => {
    try {
      assert.deepEqual([HB.PREF_DEFAULTS["routing.habits"], HB.enabled()], [true, true]);
      withGlobals({WafflePref: {get: k => (k === "routing.habits" ? false : undefined)}}, () => {
        assert.deepEqual([HB.enabled(), HB.observe(trackPlan("N0", "Bottom", 0.25), d, defs, {project})], [false, false]);
      });
      assert.equal(HB.enabled(), true); HB.reset(project);
      assert.equal(HB.observe(trackPlan("N1", "Bottom", 0.25), d, defs, {project}), true);
      assert.deepEqual([HB.load(project).routes, HB.registerAdaptive()], [1, true]);
      const domain = mock._registered.get("routing-habits");
      assert.ok(domain?.title === "Routing habits" && domain.describe().join("\n").includes("Learned from 1 route"));
      domain.reset();
      assert.deepEqual([HB.load(project).routes, domain.describe()], [0, []]);
      assert.ok(HB.describe(HB.empty()).join("\n").includes("Nothing learned yet"));
    } finally { HB.reset(project); }
  });
});

// The Preferences page's parts as renderProfile uses them (prefs.js api): a group with its heading's actions, a row with one.
const prefsApi = status => ({status, confirm: async () => true, headAction: (textContent, onclick) => ({textContent, onclick}),
  actionRow() {}, facts: box => rows => { for (const _ of rows) box.ownerDocument.createElement("li"); },
  group(container, _title, {actions}) {
    const box = container.ownerDocument.createElement("section"); box.ownerDocument = container.ownerDocument; box.append(...actions); container.append(box); return box;
  }});

test("route-habits: resetAll clears user + @project keys, clean() blocks prototype keys, renderProfile uses ownerDocument & pickFile array", async () => {
  const {d, defs} = makeBoard(), mock = makeMockAdaptive(), fakeLS = makeStorage(), storeMap = fakeLS._map;
  let scopeVal = "user";
  await withGlobals({
    localStorage: fakeLS, WafflePref: {get: k => (k === "routing.habitsScope" ? scopeVal : undefined)},
    WafflePrefs: undefined, WaffleAdaptive: mock, WaffleNavHost: {project: () => ({name: "ProjA"})},
  }, async () => {
    try {
      fakeLS.setItem("unrelated.key", "keep-me");
      HB.observe(trackPlan("N1"), d, defs, {project: {name: "ProjA"}});
      scopeVal = "project";
      HB.observe(trackPlan("N2", "Bottom", 0.25), d, defs, {project: {name: "ProjA"}});
      HB.observe(trackPlan("N3", "Bottom", 0.3), d, defs, {project: {name: "ProjB"}});
      for (const k of ["atrium.routing.habits", "atrium.routing.habits@ProjA", "atrium.routing.habits@ProjB"]) assert.ok(storeMap.has(k));

      HB.registerAdaptive(); mock._registered.get("routing-habits").reset();
      for (const k of ["atrium.routing.habits", "atrium.routing.habits@ProjA", "atrium.routing.habits@ProjB"]) assert.equal(storeMap.has(k), false);
      assert.deepEqual([storeMap.get("unrelated.key"), HB.load({name: "ProjA"}).routes, HB.load({name: "ProjB"}).routes], ["keep-me", 0, 0]);
      scopeVal = "user"; assert.equal(HB.load({name: "ProjA"}).routes, 0);

      const evil = JSON.parse(
        '{"format":"atrium-routing-habits","version":1,"routes":5,' +
        '"classes":{"__proto__":{"routes":9},"constructor":{"routes":9},"prototype":{"routes":9},' +
        '"Default":{"routes":5,"vias":1,"layers":{"__proto__":9,"constructor":9,"Top":10},"widths":{"prototype":9,"0.2":10}}},' +
        '"dirs":{"__proto__":{"h":9},"constructor":{"h":9},"prototype":{"h":9},"Top":{"h":5,"v":1,"d":0}},' +
        '"corners":{"__proto__":9,"constructor":9,"prototype":9,"45":3}}'
      );
      const cleaned = HB.clean(evil);
      for (const obj of [cleaned.classes, cleaned.dirs, cleaned.corners]) {
        for (const k of ["__proto__", "constructor", "prototype"]) assert.equal(Object.hasOwn(obj, k), false);
      }
      assert.deepEqual([
        Object.hasOwn(cleaned.classes.Default.layers, "__proto__"),
        Object.hasOwn(cleaned.classes.Default.layers, "constructor"),
        Object.hasOwn(cleaned.classes.Default.widths, "prototype"),
        cleaned.classes.Default.layers.Top, cleaned.corners["45"],
      ], [false, false, false, 10, 3]);

      const makeEl = tag => ({tag, className: "", dataset: {}, children: [], textContent: "", isConnected: true, setAttribute() {},
        append(...n) { this.children.push(...n); }, replaceChildren(...n) { this.children = n; }});
      const fakeDoc = {createElement: makeEl}, container = {ownerDocument: fakeDoc, children: [], append(...n) { this.children.push(...n); }};
      const pickCalls = [], exportCalls = [], statuses = [];
      let exportReturn = false;
      await withGlobals({
        WaffleIO: {
          pickFile: async (exts, opts) => { pickCalls.push({exts, opts}); return {text: async () => HB.exportText({...HB.empty(), routes: 2})}; },
          exportFile: async (name, text) => { exportCalls.push({name, text}); return exportReturn; },
        },
      }, async () => {
        const stop = HB.renderProfile(container, prefsApi((m, bad) => statuses.push({m, bad})));
        const bar = container.children[0];
        const exportBtn = bar.children.find(b => b.textContent === "Export…"), importBtn = bar.children.find(b => b.textContent === "Import…");
        await exportBtn.onclick(); assert.deepEqual([exportCalls.length, statuses.length], [1, 0]);
        exportReturn = true; await exportBtn.onclick(); assert.equal(statuses.at(-1).m, "Routing habits exported.");
        await importBtn.onclick();
        assert.deepEqual([pickCalls.length, pickCalls[0].exts, HB.load({name: "ProjA"}).routes], [1, [".json"], 2]);
        assert.strictEqual(pickCalls[0].opts.doc, fakeDoc);
        stop?.();
      });
    } finally { HB.resetAll(); }
  });
});

test("route-habits: renderProfile disposes detached search probes after microtask and lazily binds dialog close", async () => {
  const {d, defs} = makeBoard(), project = {name: "DetachedProbeTest"};
  const obs = net => HB.observe(trackPlan(net), d, defs, {project});
  const makeNode = (tag, opts = {}) => ({
    tag, className: "", dataset: {}, children: [], textContent: "",
    isConnected: opts.connected ?? false, closest: opts.closest || (() => null),
    setAttribute() {}, append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
  });
  await withGlobals({WafflePref: undefined, WafflePrefs: undefined, WaffleNavHost: {project: () => project}}, async () => {
    try {
      HB.resetAll(); obs("N0");
      let probeLi = 0;
      const probeDoc = {createElement: tag => { if (tag === "li") probeLi++; return makeNode(tag, {connected: false}); }};
      HB.renderProfile({ownerDocument: probeDoc, children: [], closest: () => null, append(...n) { this.children.push(...n); }}, prefsApi(() => {}));
      const initialLi = probeLi; assert.ok(initialLi >= 1);
      await Promise.resolve(); obs("N1"); assert.equal(probeLi, initialLi);

      let attachedLi = 0, isAttached = false;
      const closeL = [];
      const fakeDialog = {
        open: true,
        addEventListener(type, fn, opts) { if (type === "close") closeL.push({fn, opts}); },
        removeEventListener(type, fn) { const i = closeL.findIndex(x => x.fn === fn); if (type === "close" && i >= 0) closeL.splice(i, 1); },
      };
      const closest = sel => (isAttached && sel === "dialog" ? fakeDialog : null);
      const liveDoc = {createElement: tag => { if (tag === "li") attachedLi++; const n = makeNode(tag, {closest}); Object.defineProperty(n, "isConnected", {get: () => isAttached}); return n; }};
      HB.renderProfile({ownerDocument: liveDoc, children: [], closest, append(...n) { this.children.push(...n); }}, prefsApi(() => {}));
      assert.equal(closeL.length, 0);
      isAttached = true; await Promise.resolve();
      assert.deepEqual([closeL.length, closeL[0].opts?.once], [1, true]);
      const beforeSave = attachedLi; obs("N2"); assert.ok(attachedLi > beforeSave);
      fakeDialog.open = false; closeL.splice(0)[0].fn();
      const afterClose = attachedLi; obs("N3"); assert.equal(attachedLi, afterClose);
    } finally { HB.resetAll(); }
  });
});

// 2. route-suggest.js
test("route-suggest: respects adaptive dwell, cancels cleanly without leaked timers, records shown/accept/dismiss", () => {
  const {d, defs} = makeBoard({wall: true}), host = makeRouteHost(d, defs), mock = makeMockAdaptive();
  const acceptedNotes = [], timers = withFakeTimers();
  let vel = 1.8, still = 10;
  withGlobals({
    WaffleNavHost: host, WaffleAdaptive: mock,
    WaffleAdaptiveSensors: {pointerVelocity: () => vel, stillMs: () => still, noteAccept: (ch, ctx) => acceptedNotes.push({ch, ctx})},
  }, () => {
    try {
      // 2a. Moving suppression (110ms) + cancel before fire
      mock._setEvaluate(() => ({show: false, dwellMs: 110, suppressed: true, reason: "moving"}));
      RS.probe([12, 15]);
      assert.deepEqual([mock._evalLog.length, mock._evalLog[0].channel, mock._evalLog[0].ctxKey], [1, "route-suggest", "pcb:hover"]);
      assert.deepEqual([mock._evalLog[0].info.velocityPxPerMs, mock._evalLog[0].info.settledMs, mock._evalLog[0].info.baseDwellMs], [1.8, 10, 12]);
      assert.deepEqual([timers.pending().length, timers.pending()[0].delay], [1, 110]);
      timers.advance(109); assert.equal(RS.visible(), false);
      RS.probe(null); assert.equal(timers.pending().length, 0);
      timers.advance(500); assert.deepEqual([RS.visible(), mock._suppressionLog.length], [false, 0]);

      // 2b. Cooldown skips scheduling
      mock._setEvaluate(() => ({show: false, dwellMs: 360, suppressed: true, reason: "cooldown"}));
      RS.probe([12, 15]); assert.equal(timers.pending().length, 0);
      timers.advance(500); assert.equal(RS.visible(), false); RS.probe(null);

      // 2c-2d. Normal 25ms dwell -> shown -> dismiss; then accept + noteAccept
      vel = 0; still = 200;
      mock._setEvaluate(() => ({show: true, dwellMs: 25, suppressed: false, reason: "ok"}));
      RS.probe([12, 15]); assert.equal(timers.pending()[0].delay, 25);
      timers.advance(24); assert.equal(RS.visible(), false);
      timers.advance(1); assert.equal(RS.visible(), true);
      RS.dismiss();
      const sup = o => ({channel: "route-suggest", ctxKey: "pcb:hover", outcome: o});
      assert.deepEqual(mock._suppressionLog, [sup("shown"), sup("dismiss")]);

      RS._state.dismissed = ""; mock._suppressionLog.length = 0;
      RS.probe([12, 15]); timers.advance(25);
      assert.deepEqual([RS.visible(), RS.accept("all")], [true, true]);
      assert.deepEqual(mock._suppressionLog, [sup("shown"), sup("accept")]);
      assert.deepEqual(acceptedNotes, [{ch: "route-suggest", ctx: "pcb:hover"}]); RS.probe(null);

      // 2e. Mid-live-route bypasses hover suppression & never records pcb:hover stats
      const host2 = makeRouteHost(makeBoard({wall: true}).d, defs);
      host2.routeSessionNow = () => ({anchor: () => ({point: [5, 15], layer: "Top", anchors: 0, width: 0.25}), state: {net: "SIG"}});
      withGlobals({WaffleNavHost: host2}, () => {
        mock._evalLog.length = mock._suppressionLog.length = acceptedNotes.length = 0;
        mock._setEvaluate(() => ({show: false, dwellMs: 360, suppressed: true, reason: "cooldown"}));
        RS.probe(null); timers.advance(12); RS.dismiss();
        RS._state.dismissed = ""; RS.probe(null); timers.advance(12);
        assert.deepEqual([RS.accept("all"), mock._evalLog.length, mock._suppressionLog.length, acceptedNotes.length], [true, 0, 0, 0]);
        host2.routeSessionNow = null; RS.probe(null);
      });

      // 2f-2h. Quiet mode, velocity deferral cap + SuppressionGate constants, pinned, replace/document GC & mainMs cap
      const {d: d3, defs: defs3} = makeBoard({wall: true});
      withGlobals({WaffleNavHost: makeRouteHost(d3, defs3)}, () => {
        RS._state.dismissed = ""; mock._suppressionLog.length = 0; vel = 0; still = 200;
        mock._setEvaluate(() => ({show: false, dwellMs: 0, suppressed: true, reason: "quiet"}));
        RS.probe([12, 15]); assert.ok(RS._state.timer && timers.pending()[0].delay === 80);
        timers.advance(79); assert.equal(RS.visible(), false);
        timers.advance(1); assert.equal(RS.visible(), true);
        assert.deepEqual(mock._suppressionLog, [sup("shown")]);

        RS._state.dismissed = ""; RS.probe(null); vel = 1.5; still = 0;
        mock._setEvaluate(() => ({show: false, dwellMs: 80, suppressed: true, reason: "moving"}));
        RS.probe([12, 15]);
        times(2, () => { assert.equal(timers.pending()[0].delay, 80); timers.advance(80); assert.equal(RS.visible(), false); });
        assert.equal(timers.pending()[0].delay, 80); timers.advance(80); assert.equal(RS.visible(), true);

        RS._state.dismissed = ""; RS.probe(null);
        withGlobals({WaffleAdaptiveStats: {SuppressionGate: {VELOCITY_THRESHOLD: 2.0, MAX_DWELL_MS: 240}}}, () => {
          mock._setEvaluate(() => ({show: false, dwellMs: 500, suppressed: true, reason: "quiet"}));
          RS.probe([12, 15]); assert.equal(timers.pending()[0].delay, 240);
          timers.advance(240); assert.equal(RS.visible(), true);
        });
        vel = 0; RS.probe(null);

        mock._suppressionLog.length = acceptedNotes.length = 0;
        RS._state.pinned = true; RS.dismiss(); assert.equal(mock._suppressionLog.length, 0);
        RS._state.dismissed = ""; RS.probe(null);

        const evListeners = {}, host4 = {...makeRouteHost(d3, defs3), on(ev, fn) { (evListeners[ev] ||= []).push(fn); }};
        const prevInstalled = RS._state.installed; RS._state.installed = false;
        withGlobals({WaffleNavHost: host4}, () => {
          RS.install(); RS._state.mainMs.length = 0;
          times(405, () => RS._state.mainMs.push(["probe", 1]));
          mock._setEvaluate(() => ({show: true, dwellMs: 12, suppressed: false, reason: "ok"}));
          RS.probe([12, 15]); timers.advance(12);
          assert.ok(RS.visible() && RS._state.aw && RS._state.mainMs.length <= 405);
          RS._state.mainMs.length = 400; RS._state.dismissed = "SIG|x"; RS.probe(null);
          RS._state.dismissed = ""; RS.probe([12, 15]); timers.advance(12);
          assert.equal(RS._state.mainMs.length, 400);
          for (const fn of evListeners.replace || []) fn();
          assert.deepEqual([RS._state.aw, RS._state.lastPointer, RS._state.dismissed, RS.visible()], [null, null, "", false]);
          RS._state.aw = {fake: true};
          for (const fn of evListeners.document || []) fn();
          assert.equal(RS._state.aw, null);
        });
        RS._state.installed = prevInstalled;
      });
    } finally { RS.probe(null); RS._state.dismissed = ""; RS.stopWorker(); timers.restore(); }
  });
});

// 3. net-intent-index.js
test("net-intent-index: strict precedence (kept/forgotten > group > project-learned > user prior > default) and privacy-safe observe()", () => {
  const fullPrior = {rail: "3V3 · 5V0", activeLow: "n", pair: "DP/DM", bus: "_", case: "upper", loneN: "pair"};
  const mock = makeMockAdaptive({prior: fullPrior});
  withGlobals({WaffleAdaptive: mock}, () => {
    const cold = makeSchProject([]), C0 = X.conventions(cold).effective;
    assert.deepEqual([X.renderRail(3.3, C0.rail), X.renderRail(5, C0.rail), C0.activeLow, C0.pairs, C0.bus, C0.upper, C0.loneN], ["3V3", "5V0", "n", ["DP/DM"], "_", true, "pair"]);
    assert.deepEqual(
      [X.complete(cold, "3.3", {kind: "power"})[0].name, X.complete(cold, "rst")[0].name, X.complete(cold, "spi_clk")[0].name, mock._namingObserved.length],
      ["3V3", "nRST", "SPI_CLK", 0]
    );

    mock._setPrior({rail: {stem: "VCC_", sign: "", mark: "V", zero: false}});
    assert.equal(X.renderRail(1.8, X.conventions(cold).effective.rail), "VCC_1V8");
    for (const bad of [{stem: "", sign: "-", mark: "V", zero: false}, {stem: "", sign: "EVIL", mark: "V", zero: false}, {stem: "BAD STEM!", sign: "+", mark: "V", zero: false}]) {
      mock._setPrior({rail: bad}); assert.equal(X.conventions(cold).effective.rail, null);
    }

    mock._setPrior(fullPrior);
    for (const slot of ["rail", "activeLow", "pair", "bus", "case", "loneN"]) X.conventionEdits.forget(cold, slot);
    const Cf = X.conventions(cold).effective;
    assert.deepEqual([Cf.rail, Cf.activeLow, Cf.pairs, Cf.bus, Cf.upper, Cf.loneN], [null, null, [], null, false, "activeLow"]);

    const keptProj = makeSchProject([]);
    X.conventionEdits.keep(keptProj, "rail", X.railStyleOf("+3.3V"));
    X.conventionEdits.keep(keptProj, "activeLow", "_N");
    X.conventionEdits.set(keptProj, "loneN", "activeLow");
    const Ck = X.conventions(keptProj).effective;
    assert.deepEqual([X.renderRail(3.3, Ck.rail), Ck.activeLow, Ck.loneN, mock._namingObserved.length], ["+3.3V", "_N", "activeLow", 1]);
    assert.deepEqual([mock._namingObserved[0].rail, mock._namingObserved[0].activeLow, mock._namingObserved[0].loneN], ["+3.3V · +5V", "_N", "activeLow"]);

    mock._namingObserved.length = 0;
    const grpProj = makeSchProject([]);
    grpProj.signals = {conventions: {group: {id: "acme-hw", name: "ACME HW", key: "a".repeat(64), rev: 1, conventions: {keep: {activeLow: "#", bus: "[n]", case: "mixed"}, loneN: "activeLow"}}}};
    const Cg = X.conventions(grpProj).effective;
    assert.deepEqual([Cg.activeLow, Cg.bus, Cg.upper, Cg.loneN, X.renderRail(3.3, Cg.rail), mock._namingObserved.length], ["#", "[n]", false, "activeLow", "3V3", 0]);

    mock._namingObserved.length = 0;
    const learnedProj = makeSchProject(["+3.3V", "+5.0V", "+1.8V", "+2.5V", "+12.0V", "SECRET_RST_B", "SECRET_CS_B", "SECRET_OE_B", "SECRET_WE_B", "SECRET_IRQ_B"]);
    const Cl = X.conventions(learnedProj).effective;
    assert.deepEqual([X.renderRail(1.5, Cl.rail), Cl.activeLow, mock._namingObserved.length, mock._namingObserved[0].activeLow, mock._namingObserved[0].rail], ["+1.5V", "_B", 1, "_B", "+3.3V · +5V"]);
    assert.ok(!JSON.stringify(mock._namingObserved[0]).includes("SECRET_"));
    X.conventions(learnedProj); X.conventions(learnedProj, X.facts(learnedProj));
    assert.equal(mock._namingObserved.length, 1);

    const liveMock = makeMockAdaptive({prior: {}}), origObs = liveMock.naming.observe;
    liveMock.naming.observe = t => { origObs(t); liveMock._setPrior({...liveMock.naming.prior(), ...t}); };
    withGlobals({WaffleAdaptive: liveMock}, () => {
      const memoProj = makeSchProject(["+3.3V", "+5.0V", "+1.8V", "+2.5V", "+12.0V"]), Fm = X.facts(memoProj);
      assert.strictEqual(X.conventions(memoProj, Fm), X.conventions(memoProj, Fm));
    });

    mock.setDomain("namingPrior", false);
    const coldOff = makeSchProject([]);
    assert.deepEqual([X.conventions(coldOff).effective.rail, X.complete(coldOff, "3.3", {kind: "power"})[0].name], [null, "+3V3"]);
  });
});

// 4. palette.js
test("palette: contextualSearch records context frecency and boosts context-matched commands over other doc kinds", () => {
  const mock = makeMockAdaptive(), {host, sch, pcb, setCurrent, setSelection} = makePaletteHost(globalThis.WaffleParts.example());
  withGlobals({WaffleAdaptive: mock}, () => {
    P.attach(host); P.startIndex(); assert.ok(P.readyIndex());
    const cmdAlpha = mkCmd("adaptive-alpha", "Adaptive Probe Alpha", "probe"), cmdBeta = mkCmd("adaptive-beta", "Adaptive Probe Beta", "probe");
    P.index().setGroup("adaptive-test-cmds", [cmdAlpha, cmdBeta]);

    setCurrent(pcb.id); setSelection([]); times(3, () => P.remember(cmdAlpha.key));
    assert.equal(mock._frecencyStore.get("pcb:empty")?.get(cmdAlpha.key)?.count, 3);
    setCurrent(sch.id); setSelection([]); times(3, () => P.remember(cmdBeta.key));
    assert.equal(mock._frecencyStore.get("schematic:empty")?.get(cmdBeta.key)?.count, 3);
    setSelection(["item-1"]); P.remember("cmd:adaptive-sel-only");
    assert.equal(mock._frecencyStore.get("schematic:sel")?.get("cmd:adaptive-sel-only")?.count, 1);
    setSelection([]);

    const nowMs = Date.now();
    setCurrent(pcb.id);
    assert.ok(P.usageBonus(cmdAlpha.key, nowMs) > P.usageBonus(cmdBeta.key, nowMs) && P.usageBonus(cmdAlpha.key, nowMs) <= 110);
    assert.equal(P.searchAll("adaptive probe", ">")[0].key, cmdAlpha.key);
    setCurrent(sch.id);
    assert.ok(P.usageBonus(cmdBeta.key, nowMs) > P.usageBonus(cmdAlpha.key, nowMs));
    assert.equal(P.searchAll("adaptive probe", ">")[0].key, cmdBeta.key);
    mock.setDomain("contextualSearch", false);
    assert.ok(Math.abs(P.usageBonus(cmdAlpha.key, nowMs) - P.usageBonus(cmdBeta.key, nowMs)) < 1);
  });
});

test("palette: privacy prefix allowlist, imported frecency on empty search.usage, and domain reset", () => {
  const mock = makeMockAdaptive(), fakeLS = makeStorage(), storeMap = fakeLS._map, prefsResetCalls = [];
  const {host, sch, pcb, setCurrent} = makePaletteHost(globalThis.WaffleParts.example());
  withGlobals({
    localStorage: fakeLS, WafflePrefs: {get: () => undefined, set() {}, on() {}, reset: keys => prefsResetCalls.push(keys)}, WaffleAdaptive: mock,
  }, () => {
    P.attach(host); P.startIndex(); assert.ok(P.readyIndex() && P.registerAdaptive() === true);
    const domain = mock._registered.get("palette-search");
    assert.equal(domain?.title, "Quick search ranking");
    domain.reset(); mock._frecencyStore.clear();

    const forbidden = [
      "net:GND", "file:/Users/secret/project.wfl", "project:top-secret", "ncls:USB_DIFF", "obj:d1:u1",
      "pad:d1:u1:1", "pin:d1:u1:1", "doc:sheet1", "recent:slot0", "query:R1", "note:n1", "lbl:l1", "lib:part-123",
    ];
    for (const k of forbidden) P.remember(k);
    assert.equal(mock._frecencyStore.size, 0);

    const allowed = ["cmd:route", "menu:drc", "set:units-mm", "pref:routing.suggest", "help:guide#start", "insert:wire", "action:fit", "view:zoom", "tool:select", "panel:layers"];
    for (const k of allowed) P.remember(k);
    const pcbRecs = mock._frecencyStore.get("pcb:empty");
    for (const k of allowed) assert.equal(pcbRecs.get(k)?.count, 1);
    for (const k of forbidden) assert.equal(pcbRecs.has(k), false);
    assert.ok(P.recent().length > 0 && storeMap.has("atrium-palette-recent"));
    const desc = domain.describe();
    assert.ok(desc.length === 1 && desc[0].endsWith("remembered locally.") && !/quick search/i.test(desc[0]));

    const checkedKeys = [];
    mock.frecency.isPortableKey = k => { checkedKeys.push(k); return k === "custom:allowed"; };
    P.remember("custom:allowed"); P.remember("cmd:blocked-by-delegate");
    assert.ok(checkedKeys.includes("custom:allowed") && checkedKeys.includes("cmd:blocked-by-delegate"));
    assert.deepEqual([pcbRecs.get("custom:allowed")?.count, pcbRecs.has("cmd:blocked-by-delegate")], [1, false]);
    delete mock.frecency.isPortableKey;

    prefsResetCalls.length = 0; domain.reset();
    assert.deepEqual([P.recent(), storeMap.has("atrium-palette-recent"), prefsResetCalls, domain.describe()], [[], false, [["search.usage"]], []]);

    mock._frecencyStore.clear();
    const impA = mkCmd("imported-alpha", "Imported Probe Alpha", "imported"), impB = mkCmd("imported-beta", "Imported Probe Beta", "imported");
    P.index().setGroup("imported-test-cmds", [impA, impB]);
    const nowMs = Date.now();
    times(2, () => { mock.frecency.record("pcb:empty", impB.key, nowMs); mock.frecency.record("schematic:empty", impA.key, nowMs); });
    setCurrent(pcb.id); assert.equal(P.searchAll("imported probe", ">")[0].key, impB.key);
    setCurrent(sch.id); assert.equal(P.searchAll("imported probe", ">")[0].key, impA.key);

    let rendered = [];
    const fakeInput = {value: ">imported probe", addEventListener() {}, setSelectionRange() {}, focus() {}};
    const fakeDialog = {
      open: true, dataset: {mode: "command"}, paletteRequest: null, hasAttribute: a => a === "data-palette-commands",
      toggleAttribute() {}, removeAttribute() {}, querySelector: s => (s === "[role=combobox]" ? fakeInput : null),
      querySelectorAll: () => [], addEventListener() {}, close() { this.open = false; },
    };
    withGlobals({
      WafflePaletteView: {create: () => ({open() {}, close() {}, results(l) { rendered = l.slice(); }, select() {}})},
      WaffleLazy: {modules: () => [], need: async () => null}, WafflePaletteActions: {}, WaffleWidgetCatalogue: {},
      cancelAnimationFrame() {}, requestAnimationFrame: () => 0,
    }, () => {
      for (const [docId, expectedKey] of [[pcb.id, impB.key], [sch.id, impA.key]]) {
        setCurrent(docId); fakeDialog.open = true;
        const req = {docId, selection: [], source: "test"};
        fakeDialog.paletteRequest = req; P.resume(fakeDialog, req);
        assert.equal(rendered[0]?.key, expectedKey); P.close(false);
      }
    });
  });
});

require("../support/async-suite.cjs")(run);
