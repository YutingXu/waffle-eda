"use strict";
// The online design rule check on a board with pours (app/packages/drc/drc-view.js halves): after an edit that a refill
// follows, what does not depend on the poured copper is answered at once and what does once the copper is there for good,
// each once. Until then the last findings of the copper stay to be seen and are told as pending: they are never given as
// current, they do not go and come back, and one of an object that is gone goes at once. A board without pours, or one
// whose copper stays, has one request. The view here is the page's own, over the board worker's engine in this thread.
// Run: node tests/checks/drc-two-halves.cjs
const {assert, withOwnTime} = require("../support/kernel-test.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "nav-common", "spatial", "connectivity", "connectivity-live", "rules", "drc", "drc-findings", "checks", "drc-pours", "drc-online", "drc-fixes", "drc-view", "shell/problems-diagnostics/problem-marks",
  "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text",
  "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves", "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "finding-table", "drc-worker"]) require(appFile(m + ".js"));
const P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, V = WaffleDRCView, K = WaffleChecks, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const track = (id, net, ...points) => ({id, kind: "track", net, layer: "Top", width: .2, points}), via = (id, net, x, y) => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"});
// Four pads of the pour's net, each with tracks of another net about it that leave it one spoke. Two of those tracks are
// too near each other (Clearance), two vias of one net are not joined (Un-Routed Net), and
// two tracks cross (Short-Circuit).
function board(pours) {
  const project = Waffle.project("Halves"), doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 60, 30);
  for (let k = 0; k < 4; k++) {
    const x = 8 + 14 * k, y = 15;
    doc.items.push({id: "pad" + k, kind: "pad", number: "1", net: "GND", x, y, w: 1, h: 1, shape: "rect", layer: "Top"},
      track("wall" + k, "SIG", [x - 1.3, y + 3], [x - 1.3, y - 1.3], [x + 1.3, y - 1.3], [x + 1.3, y + 3]));
  }
  doc.items.push(track("near", "OTHER", [20.7 - .3, 20], [20.7 - .3, 24]), track("near2", "THIRD", [20.7, 20], [20.7, 24]), track("x", "X", [40, 25], [44, 25]), track("y", "Y", [42, 24], [42, 27]), via("a", "LONG", 3, 3), via("b", "LONG", 57, 3), via("free", "FREE", 50, 26), {...track("below", "FAR", [30, 27], [33, 27]), layer: "Bottom"});
  if (pours) doc.items.push(P.make(rect(1, 1, 59, 29), {id: "gnd", net: "GND", layer: "Top", connectStyle: "relief", reliefAirGap: .5, reliefConductorWidth: .2}));
  WaffleSignals?.attach?.(project);
  if (pours) P.apply(doc, new Map(), {project, reuse: false});
  return {project, doc};
}
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]])), types = list => [...new Set(list.map(v => v.type))].sort();
const {page: pageOf} = require("../support/follow.cjs"), defs = new Map(), events = new Map(), emit = (name, ...a) => { for (const fn of events.get(name) || []) fn(...a); };
let project, doc, requests = [], runs = [], waiting = [], told = [], broken = false, from = null;
// The refill as the page's live pours tell of it. (owed: one is on its way)
let owed = false, settled = [];
const land = change => { owed = false; if (change) { change(); J.touch(project); J.sync(project); emit("change", {source: "pours"}); } for (const done of settled.splice(0)) done(); };
globalThis.WafflePolygonPour = {...P, live: {...P.live, owes: d => d === doc && owed, settled: () => new Promise(done => settled.push(done))}};
const none = {getElementById: () => null, addEventListener() {}, removeEventListener() {}};
globalThis.window = globalThis; globalThis.document = none;
globalThis.WaffleStartPage = {isOpen: () => false};
// The board worker, on this thread: it answers when the suite says so.
globalThis.WaffleLivePourClient = {check(d, lib, p, still, options) {
  requests.push(options.operation + (options.copper === false ? " without copper" : ""));
  return new Promise((resolve, reject) => waiting.push(async () => {
    if (broken) return reject(Error("The worker broke."));
    const changes = from == null ? null : J.recordedChanges(d, from, 8192);
    const r = still() && await WaffleDRCWorker.check(p, d, lib, {...options, preferences: {}, from: changes ? from : null}, {reader: J, ids: changes?.ids, items: changes?.items});
    if (r && options.operation === "online") from = options.version.seq;
    if (still()) resolve({...r, worker: 1}); else reject(Object.assign(Error("Cancelled"), {cancelled: true}));
  }));
}};
const host = {project: () => project, doc: () => doc, panes: () => [{docId: doc.id}], docById: id => project.documents.find(d => d.id === id), defs: () => defs, units: () => "mm", revision: () => 0,
  invalidate() {}, invalidateDocument() {}, registerAction() {}, addRenderer() {}, info: text => told.push(text), drag: () => null, selection: () => new Set(), connections: () => WaffleConnectivity.inspect(doc, defs),
  on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); return () => {}; }};
const page = pageOf(), F = WaffleFollow;
globalThis.WaffleFollow = {...F, client: spec => F.client({...spec, start(...a) { runs.push(spec.id); return spec.start.apply(this, a); }})};
const soon = () => new Promise(done => setTimeout(done, 1));
// The work goes on until it waits for the worker (and, without copper, for the refill).
async function rest() { for (let n = 0; n < 15; n++) { page.settle(); await soon(); } }
async function answer() { assert.equal(waiting.length, 1, "one request waits for the worker"); await waiting.shift()(); await rest(); }
const edit = fn => { fn(); J.touch(project); J.sync(project); emit("change", {}); };
const move = (id, dy) => { const k = doc.items.findIndex(i => i.id === id), i = doc.items[k]; doc.items[k] = i.points ? {...i, points: i.points.map(([x, y]) => [x, y + dy])} : {...i, y: i.y + dy}; };
const remove = id => { doc.items = doc.items.filter(i => i.id !== id); };
const stored = () => K.query({doc: doc.id, engine: "drc"}), of = type => list => list.filter(v => v.type === type);
const shown = () => V.published(doc.id), current = () => V.violations(doc.id);
const COPPER = ["polygonConnect", "short"], thermals = of("polygonConnect"), apart = list => of("clearance")(list).filter(v => [v.id, v.otherId].includes("near"));
// (A live refill leaves the polygon as it is: its basis stays the one of the last repour.)
const refill = () => land(() => {
  const copy = structuredClone(project), board = copy.documents.find(d => d.id === doc.id);
  P.apply(board, defs, {project: copy, reuse: false}); Object.assign(doc.pcbDrawing, board.pcbDrawing);
});
const facts = list => list.map(key).sort();
// What a check of the whole board as it is finds, without the shorts, which the page finds.
const whole = () => WaffleDRCOnline.create({shorts: false, unrouted: false});
function fresh() { const E = whole(), v = J.documentVersions(doc, project, true); return facts(E.update(doc, defs, R.stored(doc, project) || R.defaults(), {project, from: null, to: v.seq, ids: null, items: null, pours: v.pours, outer: "o"}).violations); }
const same = what => assert.deepEqual(facts(shown().filter(v => !v.poured && !["short", "netAntennae"].includes(v.type))), fresh(), what + ": as a check of the whole board");
const begin = () => { requests = []; runs = []; };
const count = (list, id) => list.filter(x => x === id).length;
async function open(pours) {
  from = null; waiting = []; owed = false; settled = [];
  ({project, doc} = board(pours)); U.reset(); J.touch(project); J.sync(project);
  if (!open.attached) { WaffleFollowHost.attach(host); K.attach(host); V.attach(host); open.attached = true; }
  else emit("replace");
  await rest(); while (waiting.length) await answer();
  assert.equal(V.status(), null); begin();
}
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };
require("../support/async-suite.cjs")(() => withOwnTime(async () => {
  await test("an edit that a refill follows: each half once, and the copper's last findings stay, pending", async () => {
    await open(true); same("opened");
    assert.equal(thermals(shown()).length, 4); assert.deepEqual(of("unrouted")(V.netWide(doc.id)).map(v => v.net).includes("LONG"), true);
    const was = shown(), kept = COPPER.flatMap(type => of(type)(was));
    assert.equal(kept.length, 5);
    owed = true;
    edit(() => move("near", .3));
    assert.deepEqual(current(), [], "nothing is current before an answer"); assert.deepEqual(shown(), was, "and all of it can be seen");
    await rest();
    assert.deepEqual(requests, ["online without copper"]);
    await answer();
    assert.equal(apart(current()).length, 1, "the clearance is answered before the copper");
    assert.notDeepEqual(apart(current()), apart(was), "for the board as it is now");
    assert.deepEqual(COPPER.flatMap(type => of(type)(shown())), kept, "the same findings of the copper stay to be seen");
    assert.deepEqual(COPPER.flatMap(type => of(type)(current())), [], "and none is given as current");
    assert.deepEqual(of("unrouted")(V.netWide(doc.id)), [], "nor is an un-routed net");
    assert.equal(V.status(), "Checking…"); assert.equal(waiting.length, 0, "the copper is not checked before it is there");
    refill(); assert.equal(apart(current()).length, 1, "copper that lands takes nothing off that does not depend on it"); await rest();
    assert.deepEqual(requests, ["online without copper", "online"]);
    assert.deepEqual(thermals(shown()).length, 4, "they stay while the copper is checked");
    await answer();
    assert.equal(V.status(), null); same("the copper landed"); assert.equal(thermals(current()).length, 4);
    assert.ok(of("unrouted")(V.netWide(doc.id)).some(v => v.net === "LONG"));
    assert.deepEqual([count(runs, "drc"), count(runs, "drc-shorts")], [1, 1], "one edit starts each check once");
  });
  await test("a refill that changes nothing: the copper is checked once, and nothing is asked again", async () => {
    begin(); owed = true; edit(() => move("below", .1)); await rest(); await answer();
    land(); await rest(); await answer(); assert.equal(thermals(current()).length, 4);
    assert.deepEqual(requests, ["online without copper", "online"]); assert.equal(waiting.length, 0); assert.equal(V.status(), null); same("no new copper");
  });
  await test("two edits before the refill: the first half for each, the copper once", async () => {
    begin(); owed = true;
    edit(() => move("near", -.3)); await rest(); await answer();
    edit(() => move("pad1", .2)); await rest(); await answer();
    assert.equal(thermals(shown()).length, 4);
    refill(); await rest(); await answer();
    assert.deepEqual(requests, ["online without copper", "online without copper", "online"]); assert.equal(V.status(), null); same("both edits");
  });
  await test("copper that lands while the first half is on its way does not stop it", async () => {
    begin(); owed = true; edit(() => move("near2", .4)); await rest();
    refill(); await rest(); assert.deepEqual(requests, ["online without copper"]); await answer();
    assert.equal(waiting.length, 1); assert.equal(apart(current()).length, 1, "its answer is shown"); await answer();
    assert.deepEqual(requests, ["online without copper", "online"]); assert.equal(V.status(), null); same("landed early");
  });
  await test("a finding of an object that is gone goes at once, the copper's too", async () => {
    begin(); owed = true; const was = thermals(shown()); assert.ok(was.some(v => v.id === "pad2"));
    edit(() => remove("pad2")); await rest(); await answer();
    assert.deepEqual(thermals(shown()), was.filter(v => v.id !== "pad2"));
    refill(); await rest(); await answer(); same("the pad gone");
  });
  await test("an edit while the copper's half is on its way starts over, with one answer for each half", async () => {
    begin(); owed = true; edit(() => move("free", .2)); await rest(); await answer(); refill(); await rest();
    assert.equal(waiting.length, 1); owed = true;
    edit(() => move("free", .2)); await rest(); await waiting.shift()(); await rest();
    assert.equal(waiting.length, 1); await answer(); refill(); await rest(); await answer();
    assert.deepEqual(requests, ["online without copper", "online", "online without copper", "online"]); assert.equal(V.status(), null); same("the newer edit");
  });
  await test("no refill owed: one request, all of it current when it lands", async () => {
    begin(); const was = thermals(shown()); assert.ok(was.length);
    edit(() => move("below", .2)); await rest(); await answer();
    assert.deepEqual(requests, ["online"]); assert.equal(V.status(), null); assert.deepEqual(thermals(current()), was);
  });
  await test("the copper's half fails: said once and not tried again, until the next edit", async () => {
    begin(); owed = true; edit(() => move("below", .1)); await rest(); await answer(); assert.deepEqual(told, []);
    const warn = console.warn; console.warn = () => {}; broken = true; land(); await rest(); await answer(); broken = false; console.warn = warn;
    assert.deepEqual([waiting.length, V.status(), told, current(), requests], [0, "DRC unavailable", ["The worker broke."], [], ["online without copper", "online"]]);
    edit(() => move("below", .1)); await rest(); await answer();
    assert.equal(V.status(), null); same("the next edit"); assert.equal(told.length, 1);
  });
  await test("a board without pours costs one request, whatever the live pours say", async () => {
    await open(false); owed = true;
    edit(() => move("near", .3)); await rest(); await answer();
    assert.deepEqual(requests, ["online"]); assert.equal(settled.length, 0, "and waits for no copper"); assert.equal(V.status(), null);
    assert.deepEqual([count(runs, "drc"), count(runs, "drc-shorts")], [1, 1]); same("without pours");
  });
  await test("P0-7: viaStub rule change defers when copper is false, and netAntennae does not run on stale pours", async () => {
    require(appFile("via-stubs.js"));
    assert.equal(R.types.viaStub.poured(), "board", "rules.js already declares viaStub reads poured copper");
    // Part 1: viaStub must NOT be in SELF, so editing a viaStub rule while copper===false defers until refill.
    const p4 = Waffle.project("ViaStubDefer"), d4 = p4.documents.find(x => x.kind === "pcb");
    d4.outline = rect(0, 0, 30, 30);
    d4.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"]);
    d4.items = [
      via("v1", "GND", 10, 10),
      track("t1", "GND", [5, 10], [10, 10]),
      P.make(rect(2, 2, 28, 28), {id: "p_in1", net: "GND", layer: "Inner 1", removeDeadCopper: false})
    ];
    P.apply(d4, defs, {project: p4, reuse: false});
    const r4 = R.create();
    r4.list.push({id: "vs1", type: "viaStub", name: "Via stub", enabled: true, priority: 1, scope: {languageVersion: 1, source: "object"}, max: 5});
    R.store(d4, p4, r4);
    const E = WaffleDRCOnline.create({shorts: false, unrouted: false});
    let res = E.update(d4, defs, r4, {project: p4, from: null, to: 1, ids: null, items: null, outer: "o1", pours: 1});
    assert.equal(res.violations.filter(v => v.type === "viaStub").length, 0);
    // Tighten viaStub max to 0.05 while copper===false: must NOT run viaStub on stale pours yet!
    const r4b = structuredClone(r4);
    r4b.list.find(r => r.id === "vs1").max = 0.05;
    R.store(d4, p4, r4b);
    res = E.update(d4, defs, r4b, {project: p4, from: 1, to: 2, ids: new Set(), items: new Map(), outer: "o2", pours: 1, copper: false});
    assert.equal(res.violations.filter(v => v.type === "viaStub").length, 0, "viaStub must defer during copper:false instead of running via SELF on stale pours");
    // Once copper settles (copper !== false), viaStub runs fresh and reports the stub violation.
    res = E.update(d4, defs, r4b, {project: p4, from: 2, to: 3, ids: new Set(), items: new Map(), outer: "o2", pours: 2});
    assert.ok(res.violations.filter(v => v.type === "viaStub").length > 0, "viaStub reports violation after copper settles");

    // Part 2: netAntennae must NOT run on stale pours when request.copper === false, and updates when refill lands (even if pour regions don't change).
    await open(true);
    // Add a GND track completely inside the GND pour (not an antenna).
    edit(() => { doc.items.push(track("ant", "GND", [3, 5], [5, 5])); });
    await rest(); await answer();
    assert.equal(of("netAntennae")(shown()).filter(v => v.id === "ant").length, 0, "track inside GND pour is not an antenna");
    // Move the track outside the GND pour while refill is owed (copper: false).
    begin(); owed = true;
    edit(() => move("ant", -4.5)); // moves to y=0.5, outside pour rect(1,1,59,29)
    await rest(); await answer();
    assert.deepEqual(requests, ["online without copper"]);
    assert.equal(of("netAntennae")(current()).filter(v => v.id === "ant").length, 0, "netAntennae must not report as current while copper is false");
    assert.equal(of("netAntennae")(shown()).filter(v => v.id === "ant").length, 0, "netAntennae must not run on stale pours during copper:false");
    // Land without changing pour regions (no-op refill): owed netAntennae must still re-run now that copper is settled!
    land(); await rest(); await answer();
    assert.equal(of("netAntennae")(current()).filter(v => v.id === "ant").length, 1, "netAntennae runs once copper settles and flags the dangling track");
  });
  await test("Review 3 #2: impedance-controlled width rule defers on copper:false instead of running rulesChange fast path", async () => {
    const pZ = Waffle.project("ImpWidthDefer"), dZ = pZ.documents.find(x => x.kind === "pcb");
    dZ.outline = rect(0, 0, 30, 30);
    dZ.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"]);
    dZ.items = [
      track("tw", "SIG", [5, 10], [20, 10]),
      P.make(rect(2, 2, 28, 28), {id: "gnd_p", net: "GND", layer: "Inner 1", removeDeadCopper: false})
    ];
    P.apply(dZ, defs, {project: pZ, reuse: false});
    const rZ = R.create();
    rZ.list.push({id: "w-imp", type: "width", name: "50 ohm", enabled: true, priority: 1, scope: {languageVersion: 1, source: "object"}, min: .15, max: .5, impedanceProfile: "p50"});
    R.store(dZ, pZ, rZ);
    const E = WaffleDRCOnline.create({shorts: false, unrouted: false});
    let res = E.update(dZ, defs, rZ, {project: pZ, from: null, to: 1, ids: null, items: null, outer: "o1", pours: 1});
    assert.equal(res.mode, "full");
    const rZ2 = structuredClone(rZ);
    rZ2.list.find(r => r.id === "w-imp").min = .25;
    R.store(dZ, pZ, rZ2);
    res = E.update(dZ, defs, rZ2, {project: pZ, from: 1, to: 2, ids: new Set(), items: new Map(), outer: "o2", pours: 1, copper: false});
    assert.equal(res.mode, "full", "impedance-controlled width rule change during copper:false must fall back to full (deferring poured width) instead of rulesChange fast path");
  });
  await test("Auditor 4 #4: editing scoped clearance with impedance-controlled diffPairsRouting defers on copper:false", async () => {
    const pD = Waffle.project("ImpDiffClearDefer"), dD = pD.documents.find(x => x.kind === "pcb");
    dD.outline = rect(0, 0, 30, 30);
    dD.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"]);
    dD.items = [
      track("dp1", "USB_P", [5, 10], [20, 10]),
      track("dp2", "USB_N", [5, 10.4], [20, 10.4]),
      P.make(rect(2, 2, 28, 28), {id: "gnd_d", net: "GND", layer: "Inner 1", removeDeadCopper: false})
    ];
    P.apply(dD, defs, {project: pD, reuse: false});
    const rD = R.create();
    rD.diffPairs = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
    const dpBase = rD.list.find(r => r.type === "diffPairsRouting");
    // Remove default All/All clearance rule so R.pairClearance(compiled, dD) is active (requires scoped clearance + Altium-imported rule).
    rD.list = rD.list.filter(r => r.type !== "clearance");
    const usbScope = WaffleDesignQueryRecord.fromSelector({kind: "diffpair", value: "USB"});
    rD.list.push(
      {id: "clr-dp", type: "clearance", name: "USB Clr", enabled: true, priority: 1, gap: .15, scope: usbScope, scope2: usbScope},
      {...dpBase, id: "dp-imp", name: "90 ohm", enabled: true, priority: 1, scope: usbScope, impedanceProfile: "p90"}
    );
    R.store(dD, pD, rD);
    // Attach Altium origin on the project rule book entry so R.altiumRules sees it.
    const markAltium = () => { const b = pD.rules.list.find(r => r.id === "clr-dp"); if (b) b.origin = {kind: "import", tool: "Altium"}; };
    markAltium();
    const E = WaffleDRCOnline.create({shorts: false, unrouted: false});
    let res = E.update(dD, defs, rD, {project: pD, from: null, to: 1, ids: null, items: null, outer: "o1", pours: 1});
    assert.equal(res.mode, "full");
    // Edit the scoped clearance rule while copper:false: pairNeed adds diffPairsRouting (impedance-controlled -> poured!),
    // so rulesChange MUST bail out and defer diffPairsRouting via full(copper:false) instead of running it on stale pours!
    const rD2 = structuredClone(rD);
    rD2.list.find(r => r.id === "clr-dp").gap = .18;
    R.store(dD, pD, rD2);
    markAltium();
    const seenTypes = [];
    const origDrc = R.drc;
    R.drc = (docArg, defsArg, rulesArg, optsArg) => { seenTypes.push(...(optsArg?.types || [])); return origDrc(docArg, defsArg, rulesArg, optsArg); };
    try {
      res = E.update(dD, defs, rD2, {project: pD, from: 1, to: 2, ids: new Set(), items: new Map(), outer: "o2", pours: 1, copper: false});
    } finally {
      R.drc = origDrc;
    }
    assert.equal(res.mode, "full", "clearance edit triggering impedance-controlled diffPairsRouting during copper:false must fall back to full");
    assert.ok(!seenTypes.includes("diffPairsRouting"), "diffPairsRouting must not run synchronously on stale pours during copper:false");
  });
  await test("Auditor 4 #5: shrinking inner-layer pour below minPlaneArea refreshes currentCapacity in WaffleDRCOnline.update", async () => {
    require(appFile("ipc2152.js"));
    assert.equal(R.types.currentCapacity.poured(), "board", "currentCapacity must be classified as poured: () => 'board'");
    const pC = Waffle.project("CurrCapPourArea"), dC = pC.documents.find(x => x.kind === "pcb");
    dC.outline = rect(0, 0, 30, 30); // outlineArea = 900 -> minPlaneArea = 4 mm^2
    // 4-layer stackup where Inner 1 is Signal (NOT Plane), so only poured copper >= 4 mm^2 makes it a solid reference plane!
    dC.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
    const innerPour = P.make(rect(2, 2, 28, 28), {id: "p_in1", net: "GND", layer: "Inner 1", removeDeadCopper: false});
    dC.items = [
      {id: "t_pwr", kind: "track", net: "PWR", layer: "Top", width: .3, points: [[5, 10], [20, 10]]},
      innerPour
    ];
    P.apply(dC, defs, {project: pC, reuse: false});
    // Measure exact capacity with large inner pour vs tiny inner pour so we pick a current strictly between them.
    const probeCap = () => WaffleIPC2152.evaluate(dC, defs, {ruleFor: () => ({rule: "Power", maxRise: 10, current: 10, method: "ipc2152", source: "rule", checkVias: false, checkPads: false, plating: 25})}).rows[0].allowed;
    const capBig = probeCap();
    // Shrink pour to 1x1 mm (area = 1 mm^2 < minPlaneArea = 4 mm^2) — Inner 1 STILL has poured copper, so carriersOf(doc) is unchanged!
    const savedPts = innerPour.points;
    innerPour.points = rect(2, 2, 3, 3);
    P.apply(dC, defs, {project: pC, reuse: false});
    const capSmall = probeCap();
    assert.ok(capBig > capSmall + 0.05, `large inner pour increases IPC-2152 capacity (big=${capBig}, small=${capSmall})`);
    const midCurrent = (capBig + capSmall) / 2;
    // Restore large pour for initial online DRC pass
    innerPour.points = savedPts;
    P.apply(dC, defs, {project: pC, reuse: false});
    const rC = R.create();
    rC.list = [{id: "cc1", type: "currentCapacity", name: "Power", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.fromSelector({kind: "net", value: "PWR"}), current: midCurrent, maxRise: 10, method: "ipc2152", source: "rule", checkVias: false, checkPads: false, plating: 25}];
    R.store(dC, pC, rC);
    const E = WaffleDRCOnline.create({shorts: false, unrouted: false});
    let res = E.update(dC, defs, rC, {project: pC, from: null, to: 1, ids: null, items: null, outer: "o1", pours: 1});
    assert.equal(res.violations.filter(v => v.type === "currentCapacity").length, 0, "initially clear with large Inner 1 pour (>= minPlaneArea)");
    // Shrink Inner 1 pour below minPlaneArea and repour (only pours stamp changes, Inner 1 still carries copper!)
    innerPour.points = rect(2, 2, 3, 3);
    P.apply(dC, defs, {project: pC, reuse: false});
    res = E.update(dC, defs, rC, {project: pC, from: 1, to: 2, ids: new Set(["p_in1"]), items: new Map(), outer: "o1", pours: 2});
    assert.equal(res.violations.filter(v => v.type === "currentCapacity").length, 1, "shrinking Inner 1 pour below minPlaneArea refreshes currentCapacity violation in online DRC");
  });
  console.log(passed + " tests of the two halves of the online check passed");
}));
