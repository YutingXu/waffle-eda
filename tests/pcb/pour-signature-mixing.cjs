"use strict";
// What a pour's signature mixes (polygon-pour.js foldWord), and the copper an earlier build signed. Until version 6 an
// even number of coordinates that changed sign together left the hash as it was, so copper round a mirrored track, via or
// pad read as current. Such copper is judged as that build did, and by what it stood for then (priorSignatureSteps).
const assert = require("node:assert/strict");
for (const name of ["model", "undo-store", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "vectorize", "stackup",
  "net-intent", "signals", "rules", "viastack", "board-shape", "rigid-flex", "polygon-pour", "land-contours", "design-query-record", "design-query-parser", "query-fields", "design-query", "length-tuning", "follow", "project-session", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
require("../support/follow.cjs").page({runs: true});   // (what follows an edit comes by itself, as in the page)
const E = require("../support/earlier-copper.cjs"), P = WafflePolygonPour, U = WaffleUndoStore, {boardOf, defsOf, covers} = E, polygons = doc => doc.items.filter(row => row.kind === "polygon");
const stale = p => P.stale(boardOf(p), defsOf(p), {project: p}), find = (p, id) => boardOf(p).items.find(row => row.id === id);
// A project as it was read from its files, with the copper of an earlier build.
function opened(version) { const p = E.sign(E.project(), version); U.reset(); U.mark(p); return p; }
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
    derive(fn, {touched} = {}) { fn(); WaffleJournal.record(p, touched); moved(); }, edit(fn) { fn(); WaffleJournal.record(p); moved(); }, ...more};
  P.live.reset(); P.live.setMode("manual"); WaffleFollowHost.attach(WaffleNavHost); P.live.attach(WaffleNavHost);
  return {host: WaffleNavHost, moved, close() { P.live.reset(); delete globalThis.WaffleNavHost; }};
}
const query = (id, source, more) => ({...WaffleRules.create().list.find(rule => rule.type === "clearance"), id, name: id, enabled: true, priority: 1, scope: {languageVersion: 1, source}, scope2: {languageVersion: 1, source: "object"}, ...more});
// Its clearance is that of nets of some length, or of the pins of one part. more: a rule of another type.
function ruled(source, version = 5, more = {}) {
  const p = E.project();
  p.rules = {version: 3, units: "mm", list: [query("Scoped", source, {gap: .8, ...more})]};
  P.apply(boardOf(p), defsOf(p), {project: p, reuse: false}); E.sign(p, version); U.reset(); U.mark(p);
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
  assert.deepEqual(words(flexible, 6), {first: "6:9876df1ee2dabc72", top: "6:487d2cfd3700a065", bottom: "6:fabdeeb7303e3301"});
  assert.deepEqual(words(flexible, 5), {first: "5:28ff8ab2410ea458", top: "5:d835da0cb17e9bfa", bottom: "5:67e9bb832c5345ab"});
  assert.deepEqual(words(flexible, 4), {first: "4:1ba0105ef2caa198", top: "4:35ce6132a5dd91d0", bottom: "4:11e0c0b52a8ab8a3"});
  // A rule for one pin: from version 5 on such a signature says at its end that it holds each row's own answers.
  const scoped = ruled('pad where component.designator = "U1" and pin.number = "1"');
  assert.deepEqual(words(scoped, 5), {top: "5:d3bcc85856cf5238r", bottom: "5:69c80db77f1fe9a1r"});
  assert.deepEqual(words(scoped, 4), {top: "4:26e786bba23f3363", bottom: "4:7ec677989988f4c6"});
});

test("copper of an earlier build is current while its signature holds, and tells every edit after the first look", () => {
  for (const inMap of [false, true]) for (const version of inMap ? [4, 5] : [5]) {
    const p = opened(version), d = boardOf(p), rows = () => JSON.stringify(d.items);
    if (inMap) {
      Object.assign(d.pcbDrawing, {pourSignatures: Object.fromEntries(polygons(d).map(row => [row.id, row.copperBasis.inputs])), pourSignatureVersion: version});
      for (const row of polygons(d)) delete row.copperBasis;
      U.reset(); U.mark(p);
    }
    const was = rows(), drawing = JSON.stringify(d.pcbDrawing);
    assert.deepEqual(stale(p), []);
    assert.equal(P.outputCopper(d, defsOf(p), {project: p}).state, "current");
    assert.deepEqual([rows(), JSON.stringify(d.pcbDrawing)], [was, drawing], "looking at a board writes nothing");
    const t = find(p, "track"), points = t.points, history = [], future = [], mark = U.mark(p);
    t.points = mirror(points); U.checkpoint(history, future, mark); WaffleJournal.record(p);
    assert.deepEqual(stale(p), ["top"]);
    assert.notEqual(P.outputCopper(d, defsOf(p), {project: p, solve: false}).state, "current");
    assert.ok(covers(d, "Top", 0, 12), "the copper there is of the track's old place");
    U.jump(history, future, U.mark(p), -1);
    assert.deepEqual(stale(p), [], "undone");
    U.jump(history, future, U.mark(p), 1);
    assert.deepEqual(stale(p), ["top"], "and done again");
  }
});

test("a pour that an earlier build left stale is current again when its objects are put back", () => {
  const p = opened(5), t = find(p, "track"), was = t.points;
  t.points = was.map(([x, y]) => [x, y + 3]); WaffleJournal.record(p);
  assert.deepEqual(stale(p), ["top"]);
  t.points = was; WaffleJournal.record(p);
  assert.deepEqual(stale(p), []);
});

test("where a drag has a track says nothing of the copper once it is put down", () => {
  const p = opened(5), doc = boardOf(p), t = find(p, "track"), right = t.points;
  t.points = right.map(([x, y]) => [x, y + 3]); WaffleJournal.record(p);
  const drag = {before: true}, {moved, close} = editor(p, {drag: () => drag.before ? drag : null});
  drag.before = false;
  try {
    assert.deepEqual(stale(p), ["top"], "the board as it was opened");
    drag.before = true;
    t.points = mirror(right);
    assert.deepEqual(P.inspectCopper(doc, defsOf(p), {project: p}).stale, [], "judged as the earlier build does");
    t.points = right; drag.before = false; WaffleJournal.record(p); moved();
    assert.deepEqual(stale(p), []);
    t.points = mirror(right); WaffleJournal.record(p); moved();
    assert.deepEqual(stale(p), ["top"]);
  } finally { close(); }
});

test("copper that was stale when the board was opened is asked again at an edit by what the edit changed", () => {
  for (const [mode, y0] of [["plain", -12], ["rowScope", -11.5], ["named", -11], ["namedStamped", -10.5]]) {
    const p = E.project(), doc = boardOf(p), start = [[-16, y0], [16, y0]];
    find(p, "track").points = start;
    doc.items.push({id: "far", kind: "track", layer: "Bottom", net: "S", width: .3, points: [[-20, 15], [20, 15]]});
    if (mode === "rowScope") p.rules = {version: 3, units: "mm", list: [query("Pad", 'pad where component.designator = "U1" and pin.number = "1"', {gap: .4})]};
    P.apply(doc, defsOf(p), {project: p, reuse: false}); E.sign(p);
    if (mode.startsWith("named")) {
      delete doc.pcbDrawing.pourSignatures;
      if (mode === "named") delete doc.sourcePourSignature;
      for (const row of doc.items) if (row.layer === "Top") row.layer = "Top Layer";
      WaffleLayers.readProject(p);
    }
    const t = find(p, "track"), far = find(p, "far"), right = t.points;
    t.points = right.map(([x, y]) => [x, y + 3]); U.reset(); U.mark(p);
    // How often a row that no edit touches is read (namedStamped checks it is not re-hashed via itemBox/fastHasher).
    const {width} = far, defs = defsOf(p), {host, moved, close} = editor(p, {defs: () => defs});
    let reads = 0;
    Object.defineProperty(far, "width", {enumerable: true, configurable: true, get() { reads++; return width; }});
    const edit = points => { reads = 0; t.points = points; WaffleJournal.record(p, [{doc, items: [t]}]); moved(); return P.inspectCopper(doc, host.defs(), {project: p}).stale; };
    try {
      assert.deepEqual(P.inspectCopper(doc, host.defs(), {project: p}).stale, ["top"], mode + ": stale at open");
      for (const dy of [4, 5, 6]) assert.deepEqual(edit(right.map(([x, y]) => [x, y + dy])), ["top"], mode + ": edit " + dy);
      assert.ok(reads <= (mode === "namedStamped" ? 1 : 0), mode + ": untouched rows are not re-hashed (" + reads + ")");
      assert.deepEqual(edit(right), [], mode + ": put right");
    } finally { close(); }
  }
});

test("one earlier signature on two boards that are mirrored is not one answer", () => {
  const p = opened(5), q = E.project(), t = find(q, "track");
  t.points = mirror(t.points);
  P.apply(boardOf(q), defsOf(q), {project: q, reuse: false}); E.sign(q);
  assert.equal(find(p, "top").copperBasis.inputs, find(q, "top").copperBasis.inputs);
  assert.deepEqual([stale(p), stale(q), stale(p)], [[], [], []]);
});

test("evidence of other copper than the board has does not count", () => {
  const p = E.sign(E.project()), d = boardOf(p), full = WafflePCBPours.region([E.rect(-28, -18, 28, 18)], "Top", "GND");
  d.pcbDrawing.pours = d.pcbDrawing.pours.map(region => region.polygon === "top" ? {...full, polygon: "top"} : region);
  U.reset(); U.mark(p);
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
  first.points = E.rect(0, 4, 9, 7); WaffleJournal.record(p);
  P.apply(d, defsOf(p), options); WaffleJournal.record(p);
  assert.deepEqual(stale(p), []);
  const solved = top(), under = {...d, pcbDrawing: {...d.pcbDrawing, pours: d.pcbDrawing.pours.filter(r => r.polygon === "top")}};
  assert.ok(!covers(under, "Top", 1, 5.5), "copper of two nets on each other");
  P.apply(d, defsOf(p), {...options, reuse: false});
  assert.deepEqual(solved, top());
});

test("Repour All fills copper known only by an earlier build's evidence, and says so once", () => {
  const p = opened(5), d = boardOf(p), said = [], repour = () => P.repour(d, defsOf(p), {project: p}, fn => { fn(); WaffleJournal.record(p); }, text => said.push(text));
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
  for (let k = 0; k < 2; k++) P.repour(d, defsOf(p), {project: p}, fn => { fn(); WaffleJournal.record(p); }, text => said.push(text));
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
    await P.repour(d, defsOf(p), {project: p, only: ["bottom"]}, fn => { host.edit(fn); }, () => {});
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

test("a board written whole keeps the evidence of an earlier build unless this session knows better", () => {
  const written = p => {
    const before = JSON.stringify(boardOf(p)), rows = WaffleFormat2Model.fromEditor(p).files.flatMap(member => [...member.file.records()]);
    assert.equal(JSON.stringify(boardOf(p)), before, "the board written is not changed");
    return ["top", "bottom"].map(id => rows.find(row => row.id === id).copperBasis?.inputs.slice(0, 2) ?? null);
  };
  const p = opened(5);
  assert.deepEqual(written(p), ["5:", "5:"]);
  assert.deepEqual(stale(p), []);
  assert.deepEqual(written(p), ["5:", "5:"]);
  const t = find(p, "track"); t.points = mirror(t.points); WaffleJournal.record(p);
  assert.deepEqual(written(p), ["6:", "5:"]);
  t.points = mirror(t.points); WaffleJournal.record(p);
  assert.deepEqual(written(p), ["5:", "5:"], "put back");
});

require("../support/async-suite.cjs")(async () => {
  for (const [name, fn] of tests) { await fn(); console.log("ok - " + name); }
  U.reset();
  console.log(tests.length + " pour-signature-mixing tests passed");
});
