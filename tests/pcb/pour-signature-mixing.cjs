"use strict";
// What a pour's signature mixes (polygon-pour.js foldWord), and the copper an earlier build signed. Until version 6 an
// even number of coordinates that changed sign together left the hash as it was, so copper round a mirrored track, via or
// pad read as current. Such evidence counts once, on a board as its file has it (settleSteps).
const assert = require("node:assert/strict");
for (const name of ["model", "undo-store", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "vectorize", "stackup",
  "net-intent", "signals", "rules", "viastack", "board-shape", "rigid-flex", "polygon-pour", "land-contours", "design-query-record", "design-query-parser", "query-fields", "design-query", "length-tuning", "project-session", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const E = require("../support/earlier-copper.cjs"), P = WafflePolygonPour, U = WaffleUndoStore, {boardOf, defsOf, covers} = E;
const stale = p => P.stale(boardOf(p), defsOf(p), {project: p}), find = (p, id) => boardOf(p).items.find(row => row.id === id);
// A project as it was read from its files, with the copper of an earlier build.
function opened(version) { const p = E.sign(E.project(), version); WaffleCopper.reads(boardOf(p)); U.reset(); U.mark(p); return p; }
const SAID = ["Polygon pours repoured, including 2 last filled by an earlier version of Waffle", "Polygon pours are up to date"];
const mirror = points => points.map(([x, y]) => [x, -y]);
// Runs fn(count): count says how often the board was signed since fn began.
function signings(fn) {
  const real = globalThis.WafflePCBPours;
  let n = 0;
  globalThis.WafflePCBPours = {...real, signScopeLayers: (...a) => { n++; return real.signScopeLayers(...a); }};
  try { fn(() => n); } finally { globalThis.WafflePCBPours = real; }
}
// The editor with this project, its pours filled by hand.
function editor(p, more = {}) {
  const doc = boardOf(p), listeners = new Set();
  let revision = 0;
  const moved = () => { revision++; for (const fn of listeners) fn({source: "edit"}); };
  globalThis.WaffleNavHost = {project: () => p, doc: () => doc, defs: () => defsOf(p), revision: () => revision, activeProjectId: () => p.id, on(name, fn) { if (name === "change") listeners.add(fn); }, onEdit(fn) { listeners.add(fn); }, info() {},
    derive(fn, {touched} = {}) { fn(); U.record(p, touched); moved(); }, edit(fn) { fn(); U.record(p); moved(); }, ...more};
  P.live.reset(); P.live.setMode("manual"); P.live.attach(WaffleNavHost);
  return {host: WaffleNavHost, moved, close() { P.live.reset(); delete globalThis.WaffleNavHost; }};
}
const query = (id, source, more) => ({...WaffleRules.create().list.find(rule => rule.type === "clearance"), id, name: id, enabled: true, priority: 1, scope: {languageVersion: 1, source}, scope2: {languageVersion: 1, source: "object"}, ...more});
// Its clearance is that of nets of some length, or of the pins of one part. more: a rule of another type.
function ruled(source, version = 5, more = {}) {
  const p = E.project();
  p.rules = {version: 3, units: "mm", list: [query("Scoped", source, {gap: .8, ...more})]};
  P.apply(boardOf(p), defsOf(p), {project: p, reuse: false}); E.sign(p, version); WaffleCopper.reads(boardOf(p)); U.reset(); U.mark(p);
  return p;
}
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("a list of points mixes the words of its value", () => {
  const values = [0, -0, 1, -1, 2, .1, -7.25, 1e-9, 12345.678901];
  for (const precise of [false, true]) for (let n = 0; n < 200; n++) {
    const flat = Array.from({length: 2 * (n % 9)}, (_, k) => values[(n * 7 + k * k * 3 + k) % values.length]);
    const list = Array.from({length: flat.length / 2}, (_, k) => [flat[2 * k], flat[2 * k + 1]]);
    const a = P._internal.fastHasher(precise), b = P._internal.fastHasher(precise);
    a.mix(n); b.mix(n);
    a.points(flat, list.length); b.value(list);
    assert.deepEqual(a.words(), b.words(), JSON.stringify(list));
  }
});

test("an even number of signs that change together changes every signature it reaches", () => {
  const edits = {
    "a track mirrored": p => { const t = find(p, "track"); t.points = mirror(t.points); },
    "a via moved through the origin": p => { const v = find(p, "via"); v.x = -v.x; v.y = -v.y; },
    "a cutout mirrored": p => { const c = find(p, "cutout"); c.points = mirror(c.points); },
    "the board outline mirrored": p => { const d = boardOf(p); d.outline = mirror(d.outline); },
    "a pad moved in the library": p => { const [pad] = p.library.find(d => d.id === "land").footprint.pads; pad.x = 5; pad.y = 5; },
    "copper poured before it mirrored": p => {
      const d = boardOf(p).pcbDrawing;
      d.pours = d.pours.map(r => r.polygon === "first" ? {...WafflePCBPours.region(P.rings(r).map(g => mirror(Array.from({length: g.length / 2}, (_, k) => [g[2 * k], g[2 * k + 1]]))), r.layer, r.net), polygon: r.polygon} : r);
    }
  };
  for (const [what, edit] of Object.entries(edits)) for (const inPlace of [true, false]) {
    const p = E.crowded(), d = boardOf(p);
    assert.deepEqual(stale(p), []);
    const old = P.polygonSignatures(d, defsOf(p), {project: p, signatureVersion: 5}).top;
    if (!inPlace) d.items = d.items.map(row => structuredClone(row));
    edit(p);
    assert.ok(stale(p).includes("top"), what + (inPlace ? ", in place" : ""));
    assert.equal(P.polygonSignatures(d, defsOf(p), {project: p, signatureVersion: 5}).top, old, what + ": the signature of version 5 did not see it");
  }
});

test("the signatures of each version are read as they were written", () => {
  const words = (p, version) => P.polygonSignatures(boardOf(p), defsOf(p), {project: p, signatureVersion: version}), crowded = E.crowded(), flexible = E.flexible();
  assert.ok(!covers(boardOf(flexible), "Top", 0, 14) && !covers(boardOf(flexible), "Top", 25, 15) && covers(boardOf(flexible), "Bottom", 25, 15));
  assert.deepEqual(words(crowded, 6), {first: "6:9876df1ee2dabc72", top: "6:4b04661566a9b2a8", bottom: "6:3627646f9e78c96d"});
  assert.deepEqual(words(crowded, 5), {first: "5:28ff8ab2410ea458", top: "5:a222b4b8d74c91e4", bottom: "5:1e0bf6579cc5de1d"});
  assert.deepEqual(words(crowded, 4), {first: "4:1ba0105ef2caa198", top: "4:4caaf03517cebecd", bottom: "4:ce01dabefb149766"});
  assert.deepEqual(words(flexible, 6), {first: "6:9876df1ee2dabc72", top: "6:a78041398bb39690", bottom: "6:15241b2fb6490e32"});
  assert.deepEqual(words(flexible, 5), {first: "5:28ff8ab2410ea458", top: "5:cb54c5adf34fffa1", bottom: "5:9f6a010c7acb5f3c"});
  assert.deepEqual(words(flexible, 4), {first: "4:1ba0105ef2caa198", top: "4:d91d4ee7bbb5f98b", bottom: "4:56c2b65ae807de34"});
  // A rule for one pin: from version 5 on such a signature says at its end that it holds each row's own answers.
  const scoped = ruled('pad where component.designator = "U1" and pin.number = "1"');
  assert.deepEqual(words(scoped, 5), {top: "5:d3bcc85856cf5238r", bottom: "5:69c80db77f1fe9a1r"});
  assert.deepEqual(words(scoped, 4), {top: "4:26e786bba23f3363", bottom: "4:7ec677989988f4c6"});
});

test("copper of an earlier build is current as read, and stays so by the signature of that moment", () => {
  for (const version of [4, 5]) {
    const p = opened(version), d = boardOf(p), rows = d.items.map(row => JSON.stringify(row)), copper = d.pcbDrawing.pours;
    assert.deepEqual(stale(p), []);
    assert.equal(P.outputCopper(d, defsOf(p), {project: p}).state, "current");
    assert.deepEqual(d.items.map(row => JSON.stringify(row)), rows, "no row is written for it");
    assert.equal(d.pcbDrawing.pours, copper);
    assert.deepEqual(Object.keys(d.pcbDrawing.pourSignatures), ["top", "bottom"]);
    const t = find(p, "track"), was = t.points;
    t.points = mirror(was); U.record(p);
    assert.deepEqual(stale(p), ["top"]);
    assert.ok(covers(d, "Top", 0, 12), "the copper there is of the track's old place");
    t.points = was; U.record(p);
    assert.deepEqual(stale(p), []);
  }
});

test("after an edit nothing of an earlier build counts, also when the edit is taken back", () => {
  const edits = {
    "of the board": p => { const t = find(p, "track"); t.points = mirror(t.points); return () => { t.points = mirror(t.points); }; },
    "recorded alone": () => () => {}
  };
  for (const [what, edit] of Object.entries(edits)) {
    const p = opened(5), back = edit(p);
    WaffleCopper.edited(boardOf(p));
    U.record(p);
    assert.deepEqual(stale(p), ["top", "bottom"], what);
    back(); U.record(p);
    assert.deepEqual(stale(p), ["top", "bottom"], what + ", taken back");
  }
  // Evidence that did not hold as read holds at no later moment.
  const p = opened(5), t = find(p, "track"), was = t.points;
  t.points = [[-20, -11], [20, -12]]; U.reset(); U.mark(p);
  assert.deepEqual(stale(p), ["top"]);
  t.points = was; U.record(p);
  assert.deepEqual(stale(p), ["top"]);
});

test("undo and redo keep what the board had as read", () => {
  for (const looked of [true, false]) {
    const p = opened(5), back = [], forward = [];
    if (looked) assert.deepEqual(stale(p), []);
    U.checkpoint(back, forward, U.mark(p));
    const t = find(p, "track"); t.points = mirror(t.points);
    WaffleCopper.edited(boardOf(p)); U.record(p);
    const all = looked ? [] : ["top", "bottom"];
    assert.deepEqual(stale(p), looked ? ["top"] : all);
    for (const step of [-1, 1, -1]) {
      assert.ok(U.jump(back, forward, U.mark(p), step));
      assert.deepEqual(stale(p), step < 0 ? all : looked ? ["top"] : all, looked + " " + step);
    }
  }
});

test("what is found on a board holds in every state its history has", () => {
  const p = E.sign(E.project()), d = boardOf(p), sheet = p.documents.find(row => row.kind === "schematic"), back = [], forward = [];
  WaffleCopper.reads(d); U.reset(); U.mark(p);
  for (const text of ["One", "Two"]) {
    U.checkpoint(back, forward, U.mark(p));
    sheet.items.push({id: text, kind: "label", x: 0, y: 0, text}); U.record(p, {doc: sheet, items: [sheet.items.at(-1)]});
  }
  assert.deepEqual(stale(p), []);
  const copy = U.project(back[0]);
  WaffleSignals.attach(copy);
  assert.deepEqual(stale(copy), [], "a copy of the state before the edits");
  for (const step of [-1, -1, 1, 1]) { assert.ok(U.jump(back, forward, U.mark(p), step)); assert.deepEqual(stale(p), [], "step " + step); }
  assert.equal(sheet.items.length, 2);
});

test("nothing is decided inside an edit, on a view, or before the library is read", () => {
  const moved = d => { const t = d.items.find(row => row.id === "track"); return {...d, items: d.items.map(row => row === t ? {...t, points: mirror(t.points)} : row)}; };
  {
    const p = opened(5), t = find(p, "track"), was = t.points;
    U.duringEdit(() => { t.points = mirror(was); assert.deepEqual(stale(p), ["top", "bottom"], "asked inside the edit"); });
    assert.equal(boardOf(p).pcbDrawing.pourSignatures, undefined);
    WaffleCopper.edited(boardOf(p)); U.record(p);
    assert.ok(stale(p).includes("top"), "asked after it");
  }
  {
    const p = opened(5), d = boardOf(p), view = moved(d);
    assert.deepEqual(P.stale(view, defsOf(p), {project: p}), ["top", "bottom"], "a view with another track");
    assert.equal(d.pcbDrawing.pourSignatures, undefined, "the board has no word of it");
    assert.deepEqual(stale(p), []);
    d.items = view.items; WaffleCopper.edited(d); U.record(p);
    assert.deepEqual(stale(p), ["top"]);
  }
  {
    const p = opened(5), d = boardOf(p), library = p.library.splice(0);
    let ready = false;
    const E = editor(p, {folderProject: () => ({standalone: false, ownerReady: () => ready, completeFor: () => ready, on: () => () => {}})});
    try {
      assert.notEqual(P.inspectCopper(d, new Map(), {project: p}).state, "current");
      assert.equal(d.pcbDrawing.pourSignatures, undefined);
      p.library.push(...library); ready = true; E.moved();
      assert.deepEqual(P.inspectCopper(d, defsOf(p), {project: p}).stale, []);
    } finally { E.close(); }
  }
  {
    // A rule that measures from a part cannot be asked before the part's footprint is there.
    const p = E.project(), d = boardOf(p);
    p.rules = {version: 3, units: "mm", list: [query("Near", "object near U1 within 1 mm", {gap: .4})]};
    P.apply(d, defsOf(p), {project: p, reuse: false}); E.sign(p); WaffleCopper.reads(d); U.reset(); U.mark(p);
    const [land] = p.library, {footprint} = land;
    land.footprint = {name: "Land", pads: [], shapes: []};
    assert.deepEqual(P.polygonSignatures(d, defsOf(p), {project: p}), {top: null, bottom: null});
    assert.deepEqual(stale(p), ["top", "bottom"]);
    land.footprint = footprint; U.reset(); U.mark(p);
    assert.deepEqual(stale(p), []);
  }
  {
    // The board under other rules than its project's.
    const p = opened(5), d = boardOf(p), rules = {...WaffleRules.create(), defaults: {clearance: 1}};
    assert.deepEqual(P.inspectCopper(d, defsOf(p), {project: p, rules}).stale, ["top", "bottom"]);
    assert.equal(d.pcbDrawing.pourSignatures, undefined);
    assert.deepEqual(stale(p), []);
  }
  {
    // An edit between two steps of the signing.
    const p = opened(5), d = boardOf(p), t = find(p, "track");
    signings(count => {
      const {signScopeLayers} = WafflePCBPours;
      WafflePCBPours.signScopeLayers = (...a) => { if (count() === 1 && WaffleCopper.isRead(d)) { t.points = mirror(t.points); WaffleCopper.edited(d); } return signScopeLayers(...a); };
      stale(p);
    });
    U.record(p);
    assert.equal(d.pcbDrawing.pourSignatures, undefined);
    assert.ok(stale(p).includes("top"));
  }
});

test("nothing is decided between an edit and its record", () => {
  // The undo store records an edit when the page is idle.
  for (const named of [true, false]) {
    const p = opened(5), d = boardOf(p), t = find(p, "track");
    t.points = mirror(t.points);
    U.touch(p, ...named ? [{doc: d, items: [t]}] : []);
    assert.deepEqual(stale(p), ["top", "bottom"], named ? "the edit names the track" : "the edit names nothing");
    assert.equal(d.pcbDrawing.pourSignatures, undefined);
    assert.ok(covers(d, "Top", 0, 12), "the track lies in the copper");
    U.reset();
  }
});

test("nothing is decided before the modules that a signature reads are loaded", () => {
  for (const [name, make] of [["WaffleRules", E.project], ["WaffleProjectRules", E.project], ["WaffleRigidFlex", E.flexible]]) {
    const p = make(), d = boardOf(p), module = globalThis[name];
    E.sign(p); WaffleCopper.reads(d); U.reset(); U.mark(p);
    assert.equal(p.rules, undefined, "the board has the default rules");
    globalThis[name] = undefined;
    try {
      const {state, reason} = P.inspectCopper(d, defsOf(p), {project: p});
      assert.deepEqual([state, reason], ["unknown", name === "WaffleRigidFlex" ? name : "WaffleRules"]);
      assert.ok(WaffleCopper.isRead(d));
    } finally { globalThis[name] = module; }
    assert.deepEqual(stale(p), [], name + " came later");
  }
  // The measuring of nets, where a rule asks for their length.
  const {WaffleLength: length} = globalThis;
  const edge = {type: "boardOutlineClearance", scope2: undefined, gap: 3};
  for (const [source, reads, more] of [["net where length > 14 mm", true], ["net where length > 100 mm", true], ["net where length < 14 mm", true, edge], ['object.net = "S"', false]]) for (const version of [4, 5]) {
    const p = ruled(source, version, more), d = boardOf(p), look = () => P.inspectCopper(d, defsOf(p), {project: p});
    globalThis.WaffleLength = undefined;
    globalThis.WaffleLazy = {need: async name => { globalThis[name] = length; }};
    try {
      const {state, reason} = look();
      assert.deepEqual([state, reason], reads ? ["pending", "WaffleLength"] : ["current", null], source);
      assert.equal(WaffleCopper.isRead(d), reads);
      assert.throws(() => reads ? P.outputCopper(d, defsOf(p), {project: p}) : assert.fail("still loading"), /still loading/);
    } finally { delete globalThis.WaffleLazy; globalThis.WaffleLength = length; }
    assert.deepEqual(look().stale, [], source);
  }
  // Only evidence that still counts waits for it: not that of an edited board, and not a pour of this version.
  for (const change of [WaffleCopper.edited, (d, p) => { P.apply(d, defsOf(p), {project: p, reuse: false}); WaffleCopper.reads(d); }]) {
    const p = ruled("net where length > 14 mm"), d = boardOf(p);
    change(d, p);
    globalThis.WaffleLength = undefined;
    try { assert.notEqual(P.inspectCopper(d, defsOf(p), {project: p}).reason, "WaffleLength"); } finally { globalThis.WaffleLength = length; }
  }
});

test("what the evidence is judged with is loaded before a copy is made", async () => {
  const p = ruled("net where length > 14 mm"), {WaffleLength: length} = globalThis, asked = [];
  globalThis.WaffleLength = undefined;
  globalThis.WaffleLazy = {need: async name => { asked.push(name); globalThis[name] = length; }};
  try {
    await P.evidenceReady(p);
    WaffleCopper.look(p, P);
    await P.evidenceReady(p);
  } finally { delete globalThis.WaffleLazy; globalThis.WaffleLength = length; }
  assert.deepEqual(asked, ["WaffleLength"]);
  const copy = JSON.parse(JSON.stringify(p));
  assert.deepEqual(stale(copy), []);
  // One that cannot be loaded leaves the evidence open, and a copy without it.
  const q = ruled("net where length > 14 mm");
  globalThis.WaffleLength = undefined;
  globalThis.WaffleLazy = {need: async () => { throw Error("offline"); }};
  try { await P.evidenceReady(q); WaffleCopper.look(q, P); } finally { delete globalThis.WaffleLazy; globalThis.WaffleLength = length; }
  assert.ok(WaffleCopper.isRead(boardOf(q)));
  assert.equal(boardOf(q).pcbDrawing.pourSignatures, undefined);
});

test("whoever is about to copy boards looks first, and loads the engine only for such evidence", async () => {
  let asked = 0;
  for (const [p, loads] of [[opened(5), 1], [E.project(), 0]]) {
    WaffleCopper.reads(boardOf(p)); U.reset(); U.mark(p); asked = 0;
    WaffleCopper.engineFrom(async () => { asked++; return P; });
    try { await WaffleCopper.lookFirst(p); } finally { WaffleCopper.engineFrom(() => P); }
    assert.equal(asked, loads);
    const copy = JSON.parse(JSON.stringify(p));
    assert.deepEqual(stale(copy), []);
  }
  // It waits for a gesture on the open project, and for the record of an edit elsewhere in it.
  const p = opened(5), d = boardOf(p), sheet = p.documents.find(row => row.kind === "schematic");
  let done;
  const {close} = editor(p, {afterWorkspaceGesture: () => new Promise(resolve => { done = resolve; })});
  try {
    const looked = WaffleCopper.lookFirst(p);
    await new Promise(setImmediate);
    assert.equal(d.pcbDrawing.pourSignatures, undefined, "the gesture runs");
    sheet.name = "Renamed"; U.touch(p, {doc: sheet, items: []});
    done(); await looked;
    assert.deepEqual(Object.keys(d.pcbDrawing.pourSignatures), ["top", "bottom"]);
  } finally { close(); }
});

test("nothing is decided while a track is in the hand", () => {
  for (const back of [true, false]) {
    const p = opened(5), d = boardOf(p), t = find(p, "track"), was = t.points;
    let hand = null;
    const {host, close} = editor(p, {drag: () => hand});
    try {
      hand = {kind: "move", before: U.mark(p), items: [t], lastDelta: [1, 0]};
      t.points = mirror(was);
      P.inspectCopper(d, defsOf(p), {project: p});
      assert.equal(d.pcbDrawing.pourSignatures, undefined);
      t.points = was; hand = null;
      if (!back) host.edit(() => { WaffleCopper.edited(d); t.points = mirror(was); });
      assert.equal(covers(d, "Top", 0, t.points[0][1]), !back);
      assert.deepEqual(stale(p), back ? [] : ["top", "bottom"], back ? "dropped where it was" : "dropped over the copper");
    } finally { close(); }
  }
});

test("a revision taken into the project inside an edit is judged as its own files have it", () => {
  const p = opened(5), q = opened(5), d = boardOf(q);
  U.reset(); U.mark(p);
  U.duringEdit(() => {
    WaffleCopper.lastLook(q, P);
    assert.deepEqual(Object.keys(d.pcbDrawing.pourSignatures), ["top", "bottom"]);
    WaffleCopper.lastLook(p, P);
    assert.equal(boardOf(p).pcbDrawing.pourSignatures, undefined, "the board being edited is not");
  });
  assert.ok(!WaffleCopper.isRead(d) && !WaffleCopper.isRead(boardOf(p)));
});

test("an import whose own fill stands is not signed for the evidence on its polygons", () => {
  const p = E.sign(E.project()), d = boardOf(p), defs = defsOf(p);
  d.pcbDrawing.sourceFill = true;
  WafflePCBPours.storeSignature(d, defs, p);
  WaffleCopper.reads(d); U.reset(); U.mark(p);
  assert.equal(P.inspectCopper(d, defs, {project: p}).reason, "source-adoption");
  assert.equal(d.pcbDrawing.pourSignatures, undefined);
  assert.equal(P.outputCopper(d, defs, {project: p}).state, "current");
});

test("evidence of other copper than the board has does not count", () => {
  const p = E.sign(E.project()), d = boardOf(p), full = WafflePCBPours.region([E.rect(-28, -18, 28, 18)], "Top", "GND");
  d.pcbDrawing.pours = d.pcbDrawing.pours.map(region => region.polygon === "top" ? {...full, polygon: "top"} : region);
  WaffleCopper.reads(d); U.reset(); U.mark(p);
  assert.ok(covers(d, "Top", 0, -12), "the copper runs over the track");
  assert.deepEqual(stale(p), ["top"]);
  assert.notEqual(P.outputCopper(structuredClone(d), defsOf(p), {project: p, solve: false}).state, "current");
});

test("the first look in the editor signs the board once in each version, and later looks as often as before", () => {
  const p = opened(5), {host, close} = editor(p);
  try {
    signings(count => {
      assert.deepEqual(stale(p), []);
      assert.equal(count(), 2);
      stale(p);
      assert.equal(count(), 2);
      host.edit(() => { const t = find(p, "track"); t.points = mirror(t.points); });
      assert.deepEqual(stale(p), ["top"]);
      assert.equal(count(), 3);
    });
  } finally { close(); }
});

test("the look after the first edit signs only what the edit reached, also on a board that names its layers", () => {
  for (const named of [false, true]) {
    const p = E.project(), d = boardOf(p), defs = defsOf(p);
    if (named) { d.items.push({id: "note", kind: "label", layer: "Silk", x: 100, y: 100, text: "Note", size: 1, angle: 0}); d.layerSpellings = {"Top Overlay": ["note"]}; }
    E.sign(p); WaffleCopper.reads(d); U.reset(); U.mark(p);
    const {host, close} = editor(p, {defs: () => defs}), look = () => P.inspectCopper(d, defs, {project: p}).stale;
    try {
      assert.deepEqual(look(), []);
      host.edit(() => { const t = find(p, "track"); t.points = mirror(t.points); });
      if (named) signings(count => { P.polygonSignatures(d, defs, {project: p}); assert.equal(count(), 1, "the layers' other names are not asked again"); });
      else {
        const {passes, narrowed} = P._internal.signedKept(d, defs, p).stats;
        assert.deepEqual([passes, narrowed], [2, 1], "the first look kept what it signed");
      }
      assert.deepEqual(look(), ["top"]);
    } finally { close(); }
  }
});

test("an import's stamp is verified again without hashing every row", () => {
  const p = E.project(), d = boardOf(p), defs = defsOf(p);
  p.rules = {version: 3, units: "mm", list: [query("Net", 'object.net = "S"', {gap: .4})]};
  d.pcbDrawing.pours = d.pcbDrawing.pours.map(({polygon, ...region}) => region);
  d.pcbDrawing.sourceFill = true;
  delete d.pcbDrawing.pourSignatures; delete d.pcbDrawing.pourSignatureVersion;
  // How often a field of the track is read: to hash it, and to see that it is the same.
  const t = find(p, "track"), {width} = t;
  let reads = 0;
  Object.defineProperty(t, "width", {enumerable: true, configurable: true, get() { reads++; return width; }});
  const count = () => { reads = 0; const stamp = WafflePCBPours.signature(d, defs, p); return [stamp, reads]; };
  const [first, all] = count(), [again, few] = count();
  assert.equal(again, first);
  assert.ok(few < all, few + " reads of " + all);
  // What it keeps is not the board's own signing's: that sees the track mirrored.
  const own = P.polygonSignatures(d, defs, {project: p});
  assert.ok(Object.values(own).every(signature => signature.startsWith("6:")));
  t.points = mirror(t.points);
  assert.notEqual(P.polygonSignatures(d, defs, {project: p}).top, own.top);
});

test("a pour is solved again when the edge of the one poured before it moves between 0 and 2 mm", () => {
  const p = E.project(), d = boardOf(p), options = {project: p};
  const top = () => WaffleCopper.regions(d).filter(r => r.polygon === "top").map(r => P.rings(r).map(ring => Array.from(ring)));
  const first = {...P.make(E.rect(2, 4, 9, 7), {layer: "Top", net: "V", pourIndex: -1, clearance: .2, removeDeadCopper: false}), id: "first"};
  d.items.push(first);
  P.apply(d, defsOf(p), options); U.reset(); U.mark(p);
  first.points = E.rect(0, 4, 9, 7); U.record(p);
  P.apply(d, defsOf(p), options); U.record(p);
  assert.deepEqual(stale(p), []);
  const solved = top(), under = {...d, pcbDrawing: {...d.pcbDrawing, pours: d.pcbDrawing.pours.filter(r => r.polygon === "top")}};
  assert.ok(!covers(under, "Top", 1, 5.5), "copper of two nets on each other");
  P.apply(d, defsOf(p), {...options, reuse: false});
  assert.deepEqual(solved, top());
});

test("Repour All fills copper known only by an earlier build's evidence, and says so once", () => {
  const p = opened(5), d = boardOf(p), said = [], repour = () => P.repour(d, defsOf(p), {project: p}, fn => { fn(); U.record(p); }, text => said.push(text));
  // Wrong copper such a build took for current: the track moved to the other side of the axis.
  const t = find(p, "track"); t.points = mirror(t.points); U.reset(); U.mark(p);
  assert.deepEqual(stale(p), [], "it cannot be told apart");
  assert.ok(covers(d, "Top", 0, 12));
  repour();
  assert.ok(!covers(d, "Top", 0, 12) && covers(d, "Top", 0, -12));
  assert.deepEqual(E.inputs(d), ["6:", "6:"]);
  repour();
  assert.deepEqual(said, SAID);
  assert.deepEqual(stale(p), []);
});

test("Repour All leaves a shelved pour and its evidence, and is up to date after it", () => {
  const p = opened(5), d = boardOf(p), said = [];
  find(p, "bottom").shelved = true; U.reset(); U.mark(p);
  for (let k = 0; k < 2; k++) P.repour(d, defsOf(p), {project: p}, fn => { fn(); U.record(p); }, text => said.push(text));
  assert.deepEqual(said, [SAID[0].replace("2", "1"), SAID[1]]);
  assert.deepEqual(E.inputs(d), ["6:", "5:"]);
});

test("so does Repour All in the editor", async () => {
  const p = opened(5), d = boardOf(p), said = [], t = find(p, "track");
  t.points = mirror(t.points); U.reset(); U.mark(p);
  const {host, close} = editor(p);
  try {
    assert.deepEqual(P.inspectCopper(d, defsOf(p), {project: p}).stale, []);
    for (let k = 0; k < 2; k++) await P.repour(d, defsOf(p), {project: p}, host.edit, text => said.push(text));
    assert.deepEqual(said.filter(text => !text.endsWith("…")), SAID);
    assert.ok(!covers(d, "Top", 0, 12) && covers(d, "Top", 0, -12));
    assert.deepEqual(E.inputs(d), ["6:", "6:"]);
  } finally { close(); }
});

test("a fill of one pour before anything looked leaves the others as read", async () => {
  const p = opened(5), d = boardOf(p), {host, close} = editor(p);
  try {
    await P.repour(d, defsOf(p), {project: p, only: ["bottom"]}, fn => { WaffleCopper.edited(d); host.edit(fn); }, () => {});
    assert.deepEqual(E.inputs(d), ["5:", "6:"]);
    assert.deepEqual(stale(p), []);
  } finally { close(); }
});

test("a fill writes the new evidence also where the copper comes out equal", () => {
  const p = opened(5), d = boardOf(p), contours = find(p, "bottom").copperBasis.contours;
  assert.deepEqual(stale(p), []);
  P.apply(d, defsOf(p), {project: p, derived: true, only: ["bottom"], reuse: false});
  assert.deepEqual(E.inputs(d), ["5:", "6:"]);
  assert.equal(find(p, "bottom").copperBasis.contours, contours);
  assert.deepEqual(stale(p), []);
});

test("a board written whole keeps the evidence that holds, looked at before or not", () => {
  const written = p => {
    const before = JSON.stringify(boardOf(p)), rows = WaffleFormat2Model.fromEditor(p).files.flatMap(member => [...member.file.records()]);
    assert.equal(JSON.stringify(boardOf(p)), before, "the board written is not changed");
    return ["top", "bottom"].map(id => rows.find(row => row.id === id).copperBasis?.inputs.slice(0, 2) ?? null);
  };
  const p = opened(5);
  assert.deepEqual(written(p), ["5:", "5:"]);
  assert.deepEqual(stale(p), []);
  assert.deepEqual(written(p), ["5:", "5:"]);
  const t = find(p, "track"); t.points = mirror(t.points); WaffleCopper.edited(boardOf(p)); U.record(p);
  assert.deepEqual(written(p), [null, "5:"]);
  const q = opened(5); WaffleCopper.edited(boardOf(q));
  assert.deepEqual(written(q), [null, null], "edited before anything looked at it");
});

require("../support/async-suite.cjs")(async () => {
  for (const [name, fn] of tests) { await fn(); console.log("ok - " + name); }
  U.reset();
  console.log(tests.length + " pour-signature-mixing tests passed");
});
