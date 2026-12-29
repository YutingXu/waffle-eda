"use strict";
// Routing feel (app/packages/pcb-routing/route-feel.js): snapping with hysteresis, pad entry, the 45° ray, the Space key
// policy, shove interpolation and release, glossing after commit, reduced motion.
const assert = require("node:assert/strict");
let T = 0;
globalThis.performance = {now: () => T};
let motion = null;   // data-motion on <html>
globalThis.document = {documentElement: {getAttribute: k => k === "data-motion" ? motion : null}, getElementById: () => null};
require("../../app/kernel/model/model.js");
require("../../app/packages/pcb-routing/route-feel.js");
const F = globalThis.WaffleRouteFeel, A = globalThis.Waffle;
let failed = 0;
const test = (name, run) => { try { run(); console.log("PASS " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + (e && e.message || e)); } };
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;
const nearPt = (p, q, tol = 1e-9) => near(p[0], q[0], tol) && near(p[1], q[1], tol);

test("routing options read a saved envelope before Preferences loads", () => {
  globalThis.localStorage = {getItem: () => '{"values":{"routing.padEntry":"edge"}}'};
  try { assert.equal(F.pref("routing.padEntry"), "edge"); }
  finally { delete globalThis.localStorage; }
});

// A board with a pad, a via and a track, a 0.25 mm grid and a view at 10 px/mm.
const board = {kind: "pcb", grid: .25, items: [
  {id: "p1", kind: "pad", x: 5, y: 5, w: 2, h: 1, layer: "Top"},
  {id: "v1", kind: "via", x: 10, y: 10, diameter: .6, drill: .3},
  {id: "t1", kind: "track", layer: "Top", width: .25, points: [[0, 0], [4, 0]]}]};
let scale = 10, prefs = {};
globalThis.WafflePrefs = {get: k => prefs[k]};
globalThis.WaffleNavHost = {doc: () => board, defs: () => new Map(), revision: () => 1, units: () => "mm",
  view: () => ({scale: () => scale, query: (d) => d.items})};
// The object snap of pcb-edit.js: the nearest via, pad centre or track vertex within the radius.
globalThis.WafflePCBEdit = {snapPrefs: {grid: true, objects: true, radius: 8, pads: true, vias: true, tracks: true},
  objectSnap(d, defs, p, o) {
    let best = null, d2 = o.radius * o.radius;
    const consider = (q, kind, id) => { const e = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (e < d2) { d2 = e; best = {point: q, kind, id}; } };
    for (const i of d.items) if (i.kind === "via") consider([i.x, i.y], "via", i.id); else if (i.kind === "track") for (const q of i.points) consider(q, "track", i.id);
    return best;
  }};

test("interpolation keeps the target's vertices and starts on the old shape", () => {
  const from = [[0, 0], [4, 0]], to = [[0, 0], [1, 0], [1.5, .5], [2.5, .5], [3, 0], [4, 0]];
  const a = F.interpolate(from, to, 0), b = F.interpolate(from, to, 1), m = F.interpolate(from, to, .5);
  assert.equal(a.length, to.length);
  for (const p of a) assert.ok(near(p[1], 0), "k=0 lies on the old track");
  b.forEach((p, i) => assert.ok(nearPt(p, to[i]), "k=1 is the new shape"));
  assert.ok(m[2][1] > 0 && m[2][1] < .5, "half way is in between");
});

test("grid snap holds the current point until half a cell plus 3 px", () => {
  F.frame(null, false);
  let q = F.snap([20.13, 20.02]); assert.deepEqual(q, [20.25, 20]);
  q = F.snap([20.11, 20.02]); assert.deepEqual(q, [20.25, 20], "inside the hysteresis band");
  q = F.snap([20.05, 20.02]); assert.deepEqual(q, [20, 20], "past the band");
  assert.equal(F.debug().snap.kind, "grid");
  // Zoomed out the band shrinks to a quarter cell, so the grid still tracks the pointer.
  scale = .5; F.snap([20.2, 23]); q = F.snap([20.04, 23]); assert.deepEqual(q, [20, 23]); scale = 10;
});

test("pad entry: centre by default, the nearest edge when asked, none for any", () => {
  assert.deepEqual(F.snap([5.8, 5.1]), [5, 5]);
  assert.equal(F.debug().snap.kind, "pad");
  prefs["routing.padEntry"] = "edge";
  const e = F.snap([5.8, 5.1]); assert.ok(nearPt(e, [6, 5]), "edge " + e);
  const e2 = F.snap([5.1, 5.45]); assert.ok(nearPt(e2, [5, 5.5]), "top edge " + e2);
  prefs["routing.padEntry"] = "any";
  assert.notDeepEqual(F.snap([5.8, 5.1]), [5, 5]);
  delete prefs["routing.padEntry"];
});

test("object snap is sticky up to 1.6x the radius and labels track ends", () => {
  assert.deepEqual(F.snap([10.7, 10]), [10, 10]); assert.equal(F.debug().snap.label, "Via");
  assert.deepEqual(F.snap([11.1, 10]), [10, 10], "still held at 1.1 mm (radius 0.8 mm)");
  const rel = F.snap([11.4, 10]); assert.ok(!nearPt(rel, [10, 10]), "released past 1.28 mm: " + rel + " " + JSON.stringify(F.debug().snap));
  F.snap([4.5, .3]); assert.equal(F.debug().snap.kind, "track-end");
  // Object snap off (Shift+E): grid only, but a pad still takes the head.
  WafflePCBEdit.snapPrefs.objects = false;
  assert.deepEqual(F.snap([10.7, 10]), [10.75, 10]);
  assert.deepEqual(F.snap([5.8, 5.1]), [5, 5]);
  WafflePCBEdit.snapPrefs.objects = true;
});

test("45° ray from the last anchor", () => {
  // A routing frame whose head starts at the pad: the anchor is the pad centre.
  F.frame({preview: [{points: [[5, 5], [6, 6]], width: .25, layer: "Top", head: true}], vias: [], pushed: [], hidden: [], corner: "45"}, true);
  const q = F.snap([8.05, 7.95]);
  assert.ok(near(q[0] - 5, q[1] - 5), "on the diagonal " + q);
  assert.equal(F.debug().snap.label, "45° from pad");
  F.frame(null, false);
});

// (What the two keys do then is the key map's: tests/editor/keymap.cjs.)
test("Space three times offers to cycle the corner style, once, and only where that exchanges the two keys", () => {
  const space = {code: "Space", key: " "}, offers = [], stored = [], set = {keymap: globalThis.WaffleKeymap, document: globalThis.document, storage: Object.getOwnPropertyDescriptor(globalThis, "localStorage")};
  let mode = "route-mode";
  globalThis.WaffleKeymap = {resolve: () => mode, stateOf: s => s};
  globalThis.document = {getElementById: id => { offers.push(id); return null; }};
  Object.defineProperty(globalThis, "localStorage", {configurable: true, writable: true, value: {getItem: () => null, setItem: (...a) => stored.push(a)}});
  const tap = (n, action = "route-bend", e = space) => { for (; n; n--) { T += 100; F.spaceTapped(action, e); } return offers.length; };
  try {
    prefs["routing.spaceCyclesCorner"] = true; assert.equal(tap(4), 0, "it is on already"); delete prefs["routing.spaceCyclesCorner"];
    mode = "route-bend"; assert.equal(tap(4), 0, "Shift+Space turns the corner in this set"); mode = "route-mode";
    assert.equal(tap(4, "route-mode"), 0); assert.equal(tap(4, "route-bend", {...space, shiftKey: true}), 0); assert.equal(tap(4, "route-bend", {code: "Slash", key: "/"}), 0);
    assert.equal(tap(2), 0); T += 4000; assert.equal(tap(2), 0, "three within three seconds");
    assert.equal(tap(1), 1); assert.equal(stored.length, 1); assert.equal(tap(5), 1, "once");
  } finally {
    globalThis.WaffleKeymap = set.keymap; globalThis.document = set.document;
    if (set.storage) Object.defineProperty(globalThis, "localStorage", set.storage); else delete globalThis.localStorage;
  }
});

const preview = (pushed, extra = {}) => ({preview: [{points: [[0, -2], [2, -2]], width: .25, layer: "Top", head: true}], vias: [], pushed, hidden: pushed.map(p => p.id), corner: "45", status: "pushed", ...extra});

test("shoved copper eases to its new shape, then back when released", () => {
  T = 1000; F.frame(null, false);
  const shoved = {id: "t1", kind: "track", layer: "Top", width: .25, points: [[0, 1], [4, 1]]};
  let out = F.frame(preview([shoved]), true);
  assert.ok(nearPt(out.pushed[0].points[0], [0, 0]), "starts where it was");
  T += 45; out = F.frame(preview([shoved]), true);
  const y = out.pushed[0].points[0][1]; assert.ok(y > .5 && y < 1, "eased past half way at 45 ms: " + y);
  T += 60; out = F.frame(preview([shoved]), true);
  assert.deepEqual(out.pushed[0].points, shoved.points, "there by 90 ms");
  assert.equal(out.halo, null); assert.deepEqual(out.boundaries, []);
  // The head moves away: the track eases back and stays hidden until it lands.
  T += 10; out = F.frame(preview([]), true);
  assert.ok(out.hidden.includes("t1")); assert.equal(out.pushed.length, 1);
  T += 200; out = F.frame(preview([]), true);
  assert.ok(!out.hidden.includes("t1") && !out.pushed.length, "released");
  assert.equal(F.debug().anims, 0);
  F.frame(null, false);
});

test("anchoring flashes the head; a new via drops in with a ring", () => {
  T += 1000;
  F.frame(preview([]), true);
  const anchored = {preview: [{points: [[0, -2], [2, -2]], width: .25, layer: "Top"}, {points: [[2, -2], [3, -1]], width: .25, layer: "Top", head: true}],
    vias: [{x: 2, y: -2, diameter: .6, drill: .3}], pushed: [], hidden: [], corner: "45"};
  T += 16; F.frame(anchored, true);
  assert.equal(F.debug().flashes, 1); assert.equal(F.debug().rings, 1);
  T += 5000; F.frame(null, false);
});

test("a conflict fades in instead of blinking", () => {
  T += 1000;
  let out = F.frame(preview([], {status: "violation"}), true);
  assert.notEqual(out.status, "violation", "the canvas does not switch the head to red at once");
  const a0 = F.debug().conflict;
  T += 30; F.frame(preview([], {status: "violation"}), true);
  const a1 = F.debug().conflict;
  assert.ok(a1 > a0 && a1 < 1, "rising: " + a0 + " -> " + a1);
  for (let i = 0; i < 10; i++) { T += 50; F.frame(preview([], {status: "violation"}), true); }
  assert.equal(F.debug().conflict, 1);
  for (let i = 0; i < 20; i++) { T += 50; F.frame(null, false); }
  assert.equal(F.debug().conflict, 0);
});

test("commit: the glossed result eases from the drawn path", () => {
  T += 1000;
  const pre = {preview: [{points: [[0, 0], [2, 0], [2, 2]], width: .25, layer: "Top"}]};
  const plan = {add: [{id: "n1", kind: "track", layer: "Top", width: .25, points: [[0, 0], [1, 0], [2, 1], [2, 2]]}], modify: [], remove: []};
  F.committed(plan, pre);
  let out = F.frame(null, false);
  assert.ok(F.debug().gloss); assert.ok(out.hidden.includes("n1"));
  T += 500; out = F.frame(null, false);
  assert.ok(!F.debug().gloss);
});

test("reduced motion: geometry jumps, no flashes", () => {
  motion = "reduce"; T += 1000;
  assert.equal(F.motionOK(), false);
  const shoved = {id: "t1", kind: "track", layer: "Top", width: .25, points: [[0, 1], [4, 1]]};
  const out = F.frame(preview([shoved]), true);
  assert.deepEqual(out.pushed[0].points, shoved.points);
  F.committed({add: [{id: "n2", kind: "track", layer: "Top", width: .25, points: [[0, 0], [1, 0]]}]}, {preview: [{points: [[0, 0], [1, 1]]}]});
  assert.ok(!F.debug().gloss);
  F.frame(null, false); motion = null;
});

test("motion levels: reduced keeps fades, off keeps nothing", () => {
  motion = "reduce"; assert.equal(F.level(), "reduced"); assert.equal(F.fadesOK(), true); assert.equal(F.motionOK(), false);
  motion = "off"; assert.equal(F.level(), "off"); assert.equal(F.fadesOK(), false);
  T += 1000; F.frame(preview([]), true);
  const anchored = {preview: [{points: [[0, -2], [2, -2]], width: .25, layer: "Top"}, {points: [[2, -2], [3, -1]], width: .25, layer: "Top", head: true}], vias: [{x: 2, y: -2, diameter: .6}], pushed: [], hidden: [], corner: "45"};
  T += 16; F.frame(anchored, true);
  assert.equal(F.debug().flashes, 0); assert.equal(F.debug().rings, 0);
  F.frame(null, false); motion = null; assert.equal(F.level(), "full");
});

// ---------------------------------------------------------------- router layer changes
require("../../app/packages/pcb-routing/router.js");
const RT = globalThis.WaffleRouter;
const layerBoard = (extra = []) => ({kind: "pcb", items: [...extra], outline: [[-5, -5], [30, -5], [30, 10], [-5, 10]],
  layers: ["Top", "Bottom"], stackup: {layers: [{name: "Top", type: "signal"}, {name: "Bottom", type: "signal"}]}});

test("+ then − without moving takes the via back instead of stacking a second one", () => {
  const b = layerBoard(), s = RT.begin(b, new Map(), {net: "SIG", layer: "Top", start: [0, 0], mode: "walkaround"});
  s.move([5, 0]); s.click(); s.move([8, 0]);
  const a = s.switchLayer("Bottom"); assert.ok(a.ok, a.message);
  const n = s.state.anchors;
  const r = s.switchLayer("Top"); assert.ok(r.ok && r.removed, JSON.stringify(r));
  assert.equal(s.state.layer, "Top"); assert.ok(s.state.anchors < n);
  const plan = s.commit();
  assert.equal(plan.add.filter(i => i.kind === "via").length, 0, "no via left");
});

test("a layer change that does not fit leaves the route as it was", () => {
  // A foreign via under the head end and along the leg: no room for our via anywhere near.
  const block = [];
  for (let x = 0; x <= 9; x += .5) block.push({id: "fv" + x, kind: "via", x, y: .75, diameter: .6, drill: .3, net: "OTHER"}, {id: "gv" + x, kind: "via", x, y: -.75, diameter: .6, drill: .3, net: "OTHER"});
  const b = layerBoard(block), s = RT.begin(b, new Map(), {net: "SIG", layer: "Top", start: [0, 0], mode: "walkaround"});
  const m = s.move([8, 0]); assert.equal(m.status, "ok", "precondition: the track fits between the vias");
  const before = s.state.anchors;
  const r = s.switchLayer("Bottom");
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(s.state.anchors, before, "the head was not anchored");
  assert.equal(s.state.layer, "Top");
  const v = s.addVia(); assert.equal(v.ok, false); assert.equal(s.state.anchors, before);
});

test("never two vias of a route within a via diameter", () => {
  const b = layerBoard(), s = RT.begin(b, new Map(), {net: "SIG", layer: "Top", start: [0, 0], mode: "walkaround"});
  s.move([5, 0]); assert.ok(s.addVia().ok);
  const r = s.addVia(); assert.equal(r.ok, false, "a second via on the first");
});

test("padLayer does not double-flip Bottom SMD pads, blind vias filter by layer, standalone pads work in start()", () => {
  const prevHost = globalThis.WaffleNavHost;
  const defs = new Map([["fp", {id: "fp", footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Bottom"}]}}]]);
  const b2 = {kind: "pcb", grid: .25, items: [
    {id: "u1", kind: "part", def: "fp", ref: "U1", x: 2.13, y: 2.13, angle: 0, layer: "Bottom", pinNets: {1: "NET1"}},
    {id: "bv", kind: "via", x: 8.13, y: 2.13, diameter: .6, drill: .3, fromLayer: "Top", toLayer: "Inner 1", net: "NET1"},
    {id: "sp", kind: "pad", x: 14, y: 2, w: 2, h: 2, layer: "Top", net: "STANDALONE"}
  ]};
  let liveLayer = "Bottom";
  globalThis.WaffleNavHost = {
    doc: () => b2, defs: () => defs, revision: () => 2, units: () => "mm",
    view: () => ({scale: () => 10, query: () => b2.items, hit: () => null}),
    liveRoute: () => ({net: "NET1", preview: {layer: liveLayer}}),
    redraw: () => {}
  };
  try {
    // Bottom SMD pad with pad.layer === "Bottom" on a Bottom part must snap on Bottom (not double-flipped to Top).
    const qBot = F.snap([2.18, 2.18]);
    assert.ok(nearPt(qBot, [2.13, 2.13]), "snaps to Bottom SMD pad on Bottom: " + JSON.stringify(qBot));
    // Blind via Top..Inner 1 must NOT snap while routing on Bottom.
    const qMiss = F.snap([8.18, 2.18]);
    assert.ok(!nearPt(qMiss, [8.13, 2.13]), "blind Top..Inner 1 via does not snap on Bottom");
    // Blind via Top..Inner 1 MUST snap while routing on Inner 1.
    liveLayer = "Inner 1";
    const qHit = F.snap([8.18, 2.18]);
    assert.ok(nearPt(qHit, [8.13, 2.13]), "blind Top..Inner 1 via snaps on Inner 1");
    // Standalone pad off-center start()
    const st = F.start([14.4, 2.1], {
      netAt: () => ({hit: false, net: ""}),
      pointer: [14.4, 2.1],
      opts: {layer: "Top"},
      view: {query: () => b2.items, hit: () => null},
      doc: b2, defs
    });
    assert.equal(st.net, "STANDALONE");
    assert.deepEqual(st.point, [14, 2]);
  } finally {
    globalThis.WaffleNavHost = prevHost;
  }
});

test("pairDeclared memoises within a revision and updates immediately when revision changes", () => {
  const prevHost = globalThis.WaffleNavHost, prevDoc = globalThis.document, prevRules = globalThis.WaffleRules;
  let rev = 1, calls = 0, declared = [];
  const offerBtn = {id: "route-pair-offer", hidden: true, textContent: "", title: "", setAttribute() {}, after() {}};
  const d = {kind: "pcb", items: []};
  globalThis.document = {
    getElementById: id => id === "route-pair-offer" ? offerBtn : null,
    documentElement: {getAttribute: () => "off"}
  };
  globalThis.WaffleRules = {
    diffPairs: () => { calls++; return declared; }
  };
  globalThis.WaffleNavHost = {
    doc: () => d, project: () => null, revision: () => rev, defs: () => new Map(),
    view: () => ({scale: () => 10}), redraw: () => {}
  };
  const pv = {pair: {name: "USB", positive: "USB_P", negative: "USB_N", source: "names"}, preview: [], pushed: [], hidden: []};
  try {
    for (let i = 0; i < 5; i++) F.frame(pv, true);
    assert.equal(calls, 1, "diffPairs called once across 5 frames at the same revision");
    assert.equal(offerBtn.hidden, false, "declare offer shown for undeclared name-matched pair");
    // Declare the pair and advance revision: cache must immediately refresh and hide the offer.
    declared = [{name: "USB", positive: "USB_P", negative: "USB_N"}];
    rev = 2;
    F.frame(pv, true); F.frame(pv, true);
    assert.equal(calls, 2, "diffPairs re-evaluated once on new revision");
    assert.equal(offerBtn.hidden, true, "declare offer hidden once declared");
    // Undo declaration and advance revision: offer must reappear immediately.
    declared = [];
    rev = 3;
    F.frame(pv, true);
    assert.equal(calls, 3, "diffPairs re-evaluated after undo revision bump");
    assert.equal(offerBtn.hidden, false, "declare offer shown again after undo");
  } finally {
    globalThis.WaffleNavHost = prevHost;
    globalThis.document = prevDoc;
    globalThis.WaffleRules = prevRules;
  }
});

test("mid-segment same-net track snap for T-junctions; rotated pad bounds in start(); routeOptions prefs", () => {
  // While routing net SIG on Top, mid-segment of same-net track snaps; endpoints/vias still win near ends.
  const tBoard = {kind: "pcb", grid: .25, items: [
    {id: "tSig", kind: "track", layer: "Top", width: .25, net: "SIG", points: [[0, 10], [10, 10]]},
    {id: "tOther", kind: "track", layer: "Top", width: .25, net: "OTHER", points: [[0, 12], [10, 12]]}
  ]};
  const savedDoc = globalThis.WaffleNavHost.doc, savedLive = globalThis.WaffleNavHost.liveRoute;
  globalThis.WaffleNavHost.doc = () => tBoard;
  globalThis.WaffleNavHost.liveRoute = () => ({net: "SIG", preview: {layer: "Top"}});
  try {
    F.frame({preview: [{points: [[5, 5], [5, 9]], width: .25, layer: "Top", head: true}], vias: [], pushed: [], hidden: [], corner: "45", layer: "Top"}, true);
    const hit = F.snap([5.13, 10.2]);
    assert.ok(nearPt(hit, [5.13, 10]), "snapped onto mid-segment of same-net track: " + hit);
    assert.equal(F.debug().snap.kind, "track");
    const endWin = F.snap([.3, 10.1]);
    assert.deepEqual(endWin, [0, 10], "track end still wins within radius");
    const missOther = F.snap([5.13, 12.2]);
    assert.notDeepEqual(missOther, [5.13, 12], "does not snap onto other-net track mid-segment");
  } finally {
    F.frame(null, false);
    globalThis.WaffleNavHost.doc = savedDoc;
    globalThis.WaffleNavHost.liveRoute = savedLive;
  }

  // start() uses exact rotated rectangular pad bounds (not bounding circle).
  globalThis.Waffle.pins = (part, def) => def.footprint.pads.map(pd => ({...pd, at: [part.x + pd.x, part.y + pd.y]}));
  globalThis.WaffleCanvas = {canContact: () => true};
  try {
    const defs = new Map([["fp", {footprint: {pads: [{number: "1", x: 0, y: 0, w: 2, h: .4, angle: 0}]}}]]);
    const pBoard = {kind: "pcb", items: [{id: "U1", kind: "part", def: "fp", x: 5, y: 5, angle: 0, pinNets: {1: "SIG"}}]};
    const mockC = {
      netAt: () => ({hit: false}),
      opts: {},
      doc: pBoard,
      defs,
      view: {query: () => pBoard.items, hit: () => null}
    };
    // (5, 5.6) is inside radius 1.0 of a 2x0.4 pad, but outside its 0.2 half-height!
    mockC.pointer = [5, 5.6];
    assert.equal(F.start([5, 5.6], mockC).net, "", "outside narrow pad short side is not a hit");
    mockC.pointer = [5.8, 5.1];
    assert.equal(F.start([5.8, 5.1], mockC).net, "SIG", "inside pad long side hits and picks pad centre");
  } finally {
    delete globalThis.WaffleCanvas;
  }

  // routeOptions reads conflictMode, glossEffort, and pushVias.
  prefs["routing.conflictMode"] = "hug";
  prefs["routing.glossEffort"] = "off";
  prefs["routing.pushVias"] = false;
  const opts = F.routeOptions("45", "walkaround");
  assert.equal(opts.mode, "hug");
  assert.equal(opts.glossEffort, "off");
  assert.equal(opts.pushVias, false);
  delete prefs["routing.conflictMode"];
  delete prefs["routing.glossEffort"];
  delete prefs["routing.pushVias"];
});

test("Ctrl+Shift+G cycles the gloss effort of the route in progress and the preference", () => {
  globalThis.WafflePrefs.set = (k, v) => { prefs[k] = v; };
  try {
    const items = [{id: "a", kind: "pad", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top", net: "SIG"}];
    const s = RT.begin({kind: "pcb", items}, new Map(), {net: "SIG", layer: "Top", start: [0, 0], interactive: true, width: .25});
    assert.equal(F.glossKey(s), "Gloss on finish: Strong");
    assert.equal(prefs["routing.glossEffort"], "strong");
    // The route commits with the cycled effort: strong straightens the clicked jog.
    s.move([5, 0]); s.click(); s.move([9, 4]); s.click(); s.move([10, 4]); s.click();
    assert.equal(s.commit().add[0].points.length, 3);
    assert.equal(F.glossKey(s), "Gloss on finish: Off");
    // Without a session (or in a pair session) the preference cycles: off -> weak.
    assert.equal(F.glossKey(null), "Gloss on finish: Weak (keep clicks)");
    assert.equal(prefs["routing.glossEffort"], "weak");
  } finally { delete globalThis.WafflePrefs.set; delete prefs["routing.glossEffort"]; }
});

test("Gloss selected and Retrace selected: one undo step, counts, pair tracks left to the pair commands", () => {
  require("../../app/packages/pcb-routing/diffpair.js");
  const doc = {kind: "pcb", rules: {defaults: {trackWidth: .6, clearance: .2}}, items: [
    {id: "w", kind: "track", points: [[0, 5], [2, 5], [2, 6], [4, 6], [4, 5], [8, 5]], width: .25, layer: "Top", net: "Y"},
    {id: "t", kind: "track", points: [[0, 0], [10, 0]], width: .15, layer: "Top", net: "S"},
    {id: "n", kind: "track", points: [[0, 2], [1.5, .5], [8.5, .5], [10, 2]], width: .15, layer: "Top", net: "A"},
    {id: "p", kind: "track", points: [[0, -3], [10, -3]], width: .15, layer: "Top", net: "CLK_P"},
    {id: "q", kind: "track", points: [[0, -3.6], [10, -3.6]], width: .15, layer: "Top", net: "CLK_N"}]};
  let sel = [], edits = 0, text = "", mode;
  const host = {doc: () => doc, defs: () => new Map(), selection: () => sel, project: () => null, revision: () => 0,
    info: t => { text = t; }, edit: fn => { edits++; fn(); return true; }};
  const run = (action, ids) => { sel = ids; edits = 0; F.editTracks(action, host, {mode: () => mode}); return text; };
  try {
    // Weak (the default) keeps the deliberate wiggle; strong straightens it. Off has nothing to do.
    assert.equal(run("route-gloss", ["w", "p"]), "Nothing to gloss · 1 pair track left to Smooth pair width and gap transitions");
    assert.equal(edits, 0);
    prefs["routing.glossEffort"] = "off";
    assert.match(run("route-gloss", ["w"]), /^Gloss on finish is Off/);
    prefs["routing.glossEffort"] = "strong";
    assert.equal(run("route-gloss", ["w"]), "Glossed 1 track");
    assert.equal(edits, 1);
    assert.deepEqual(doc.items[0].points, [[0, 5], [8, 5]]);
    assert.match(run("route-gloss", ["p", "q"]), /^Differential pair tracks: use Route › Differential pairs › Smooth pair width and gap transitions/);
    // Retrace at the rule's 0.6 mm: walkaround (the last mode) goes round the neighbour; the push preference shoves it.
    mode = "walkaround";
    assert.equal(run("route-retrace", ["t"]), "Retraced 1 track");
    assert.equal(doc.items[1].width, .6);
    assert.equal(doc.items[2].points[1][1], .5, "the neighbour stays put");
    doc.items[1].points = [[0, 0], [10, 0]];
    prefs["routing.conflictMode"] = "push";
    assert.equal(run("route-retrace", ["t", "q"]), "Retraced 1 track · pushed 1 · 1 pair track left to Retrace differential pair");
    assert.equal(edits, 1);
    assert.deepEqual(doc.items[1].points, [[0, 0], [10, 0]]);
    assert.ok(doc.items[2].points[1][1] > .5, "the neighbour was pushed");
  } finally { delete prefs["routing.glossEffort"]; delete prefs["routing.conflictMode"]; }
});

test("track commands honour the push-vias preference and report nothing when the edit is refused", () => {
  const mk = () => ({kind: "pcb", rules: {defaults: {trackWidth: .6, clearance: .2}}, outline: [[-2, -5], [12, -5], [12, 5], [-2, 5]], items: [
    {id: "t", kind: "track", points: [[0, 0], [10, 0]], width: .15, layer: "Top", net: "S"},
    {id: "w", kind: "track", points: [[0, 3], [2, 3], [2, 4], [4, 4], [4, 3], [8, 3]], width: .25, layer: "Top", net: "Y"},
    {id: "q", kind: "via", x: 5, y: .65, diameter: .6, drill: .3, layer: "Multi", net: "Q"}]});
  let doc = mk(), text = "", allow = true;
  const host = {doc: () => doc, defs: () => new Map(), selection: () => ["t"], project: () => null, revision: () => 0, units: () => "mm",
    info: t => { text = t; }, edit: fn => { if (!allow) { text = "This revision is released and read-only."; return false; } fn(); return true; }};
  prefs["routing.conflictMode"] = "push"; prefs["routing.pushVias"] = false;
  try {
    F.editTracks("route-retrace", host, {});
    assert.deepEqual([doc.items[2].x, doc.items[2].y], [5, .65], "the via stays put: " + text);
    assert.equal(doc.items[0].width, .6, "the track walked round it instead");
    delete prefs["routing.pushVias"];
    doc = mk(); F.editTracks("route-retrace", host, {});
    assert.ok(doc.items[2].y > .65, "with the default the via is pushed");
    // A refused edit (released revision) leaves the guard's notice, not a count.
    allow = false; prefs["routing.glossEffort"] = "strong";
    for (const [action, sel] of [["route-retrace", ["t"]], ["route-gloss", ["w"]]]) {
      doc = mk(); host.selection = () => sel;
      F.editTracks(action, host, {len: v => v + " mm", transition: () => "mitered"});
      assert.equal(text, "This revision is released and read-only.", action);
      assert.deepEqual(doc, mk(), action + " leaves the board unchanged");
    }
  } finally { delete prefs["routing.conflictMode"]; delete prefs["routing.pushVias"]; delete prefs["routing.glossEffort"]; }
});

test("returnPath updates chip/state cleanly, guards missing via coordinates, and clears when routing ends", () => {
  const prevLazy = globalThis.WaffleLazy, prevRP = globalThis.WaffleReturnPath;
  const needed = [];
  globalThis.WaffleLazy = {need: name => { needed.push(name); return Promise.resolve(); }};
  delete globalThis.WaffleReturnPath;
  try {
    F.frame(null, false);
    prefs["routing.liveReturnPath"] = false;
    F.frame(preview([]), true);
    assert.equal(needed.length, 0, "does not lazy-load WaffleReturnPath when routing.liveReturnPath is false");
    F.frame(null, false);
    delete prefs["routing.liveReturnPath"];
    F.frame(preview([]), true);
    assert.deepEqual(needed, ["WaffleReturnPath"], "lazy-loads WaffleReturnPath when liveReturnPath is enabled");
    F.returnPath({summary: "Missing GND stitch via", chip: "No GND return via", tone: "fail", suggestedVia: {net: "GND"}});
    assert.equal(F.debug().returnPath.chip, "No GND return via");
    F.frame(null, false);
    assert.equal(F.debug().returnPath, null, "returnPath state clears when routing session ends");
  } finally {
    globalThis.WaffleLazy = prevLazy;
    globalThis.WaffleReturnPath = prevRP;
    delete prefs["routing.liveReturnPath"];
  }
});

if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " route-feel test(s) failed"); }

require("../support/async-suite.cjs")(async () => {
  require("../../app/kernel/runtime/project-session.js");
  let project = {documents: [{id: "pcb", kind: "pcb", items: [{id: "t", kind:"track"}]}]}, edits = 0;
  const host = globalThis.WaffleNavHost = {project: () => project, doc: () => project.documents[0], selection: () => ["t"],
    edit: fn => { edits++; fn(); }, info: text => { throw Error(text); }};
  globalThis.WaffleLazy = {modules: () => ["WaffleSignalsPanel"], need: async () => {
    globalThis.WaffleSignalsPanel = {actions: {accept: p => { p.declared = true; }}};
  }};
  let confirm;
  F.editTracks("diffpair-retrace", host, {promptValue: (_label, _initial, submit) => { confirm = submit; }});
  const pending = F.declarePair({name: "Pair"});
  project = Waffle.clone(project);
  confirm("preferred");
  await pending;
  assert.equal(edits, 0, "a pending pair offer cannot change a same-ID replacement");
  await F.declarePair({name: "Pair"});
  assert.equal(project.declared, true);
});
