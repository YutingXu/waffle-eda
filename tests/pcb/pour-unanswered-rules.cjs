"use strict";
// A pour never takes a default for a copper rule that cannot be asked. Rules measured from an object ("near U1") are
// answered in the middle of an edit or a drag and before the journal has recorded one; where the object has no geometry the
// pour fails, keeps its copper, is not signed as current, and the outputs refuse; so does one named by a rule that fits
// two objects. The failure is told until the pour is filled or the edit is undone. A board whose measured copper rules
// were poured by a version that took the default is filled once more, and no other board is.
// Run: node tests/pcb/pour-unanswered-rules.cjs
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "rooms", "stackup", "impedance", "pcb-pours", "pcb-appearance", "zip",
  "vectorize", "pcb-text-rich", "pcb-text", "query-exchange", "altium-rules", "pcb-draw", "component-classes", "query", "net-intent", "signals", "rules", "length-tuning", "design-query-record",
  "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index", "design-query", "viastack", "polygon-pour", "pour-manager", "connectivity", "drc", "drc-pours",
  "import-link", "source-file", "sch-import", "pcb-import", "io", "save-cache", "bom", "altium-rule-conversion", "import-rules", "fab-outputs", "undo-store", "geometry", "land-contours", "edit-summary",
  "dfa", "project-session", "proposal", "via-fence", "plane-planner"]) require(appFile(m + ".js"));
const {nativeRoundTrip} = require("../support/native-cad.cjs");
const A = Waffle, R = WaffleRules, U = WaffleUndoStore, PP = WafflePolygonPour, B = WafflePCBPours, F = WaffleFabOutputs, clone = v => JSON.parse(JSON.stringify(v));
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], tpl = R.create().list;
const all = {languageVersion: 1, source: "object"}, NEAR = "object near U1 within 3 mm";
const rule = (type, id, priority, source, more) => ({...tpl.find(t => t.type === type), id, name: id, enabled: true, priority, scope: {languageVersion: 1, source}, ...(type === "clearance" ? {scope2: all} : {}), ...more});
const GAPS = [rule("clearance", "Wide gap", 1, NEAR, {gap: .9}), rule("clearance", "Gap", 2, "object", {gap: .2})];
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

function board(list = GAPS, ruleSets) {
  const doc = A.sheet("pcb", "B"), project = A.project("P");
  doc.id = "board"; doc.outline = rect(0, 0, 40, 30);
  doc.items = [{id: "u1", kind: "part", def: "std-r", ref: "U1", value: "1k", x: 20, y: 15, angle: 0, layer: "Top", pinNets: {}},
    {id: "t", kind: "track", layer: "Top", net: "OTHER", width: .3, points: [[19, 17], [23, 17]]}, {id: "g", kind: "via", layer: "Multi", net: "GND", x: 5, y: 5, diameter: .6, drill: .3},
    {...PP.make(rect(1, 1, 39, 29), {net: "GND", layer: "Top", pourIndex: 0}), id: "top"}];
  project.documents = [doc]; project.library = clone(WaffleParts.catalogue); WaffleSignals.attach(project);
  R.store(doc, project, {...R.create(), netClasses: {}, diffPairs: [], list: clone(list), ...(ruleSets && {ruleSets})});
  return {doc, project, defs: defsOf(project)};
}
const area = regions => +regions.flatMap(r => PP.rings(r)).reduce((n, ring) => n + PP._internal.area2(ring) / 2, 0).toFixed(3);
const copperOf = ({doc}) => JSON.stringify(WaffleCopper.regions(doc));
const refill = (c, options) => PP.apply(c.doc, c.defs, {project: c.project, ...options});
const stale = c => PP.stale(c.doc, c.defs, {project: c.project});
const stamped = c => B.matchesSignature(c.doc, c.defs, c.project);
// (The mark an edit starts from comes last: what a command that pours writes is recorded with the edit.)
const follow = c => { U.reset(); U.mark(c.project); U.record(c.project); U.mark(c.project); };
function films(c) {
  const m = F.analyse(c.project, c.doc), plan = F.plan(m, {date: new Date(Date.UTC(2026, 10, 20, 12))}), top = plan.files.find(f => f.kind === "gerber" && /\.GTL$/.test(f.name));
  return F.generate(m, plan, top).content;
}
// The copper there would be with the wide gap (right) and without it (the default a broken rule left).
const right = board(), wrong = board([GAPS[1]]);
U.reset(); refill(right); refill(wrong);
const RIGHT = area(WaffleCopper.regions(right.doc)), WRONG = area(WaffleCopper.regions(wrong.doc));
assert.ok(WRONG > RIGHT + 5, "the rule shapes the copper: " + RIGHT + " and " + WRONG);

// The part's footprint is empty: nothing says where the part is.
const strip = c => { c.project.library.find(x => x.id === "std-r").footprint = {name: "Empty", pads: [], shapes: []}; c.defs = defsOf(c.project); };

async function answerable() {
  // A clearance rule that measures is asked of every row of the layer, far ones too (it can fail for them); others of the rows near the pour.
  for (const [list, all] of [[GAPS, true], [[GAPS[1]], false]]) {
    const {doc, defs, project} = board(list), areas = [];
    PP._internal.prepare(doc, defs, doc.items.find(i => i.id === "top"), {project, byLayer: {*near(layer, area) { areas.push(area); return doc.items; }}});
    assert.deepEqual(areas.map(b => b === null), [all]);
  }
  // An edit the journal has not recorded yet: the outputs, Repour All and settle give the copper of the rule.
  for (const [name, get] of Object.entries({
    "the outputs": c => PP.outputCopper(c.doc, c.defs, {project: c.project}).regions,
    "Repour All": c => PP.repourAll(c.doc, c.defs, {project: c.project, reuse: false}).regions,
    "settle": async c => { await PP.settle(c.doc, c.defs, {project: c.project}); return PP.outputCopper(c.doc, c.defs, {project: c.project}).regions; }
  })) {
    const c = board(); refill(c); follow(c);
    c.doc.items.push({id: "late", kind: "via", layer: "Bottom", net: "GND", x: 6, y: 6, diameter: .6, drill: .3});
    U.touch(c.project);
    assert.equal(U.unrecorded(), true);
    const got = await get(c);
    assert.ok(Math.abs(area(got) - RIGHT) < 1, name + " before the journal has the edit: " + area(got) + ", right " + RIGHT);
  }
  // The films of a board whose copper is made for them.
  const c = board(); follow(c);
  U.touch(c.project);
  const fresh = films(c); follow(c);
  assert.equal(fresh, films(c), "the film of an unrecorded board is the film of the board at rest");
  // A mounting hole placed on its own has no land, only a hole: the rule is measured from the hole.
  const FROM_HOLE = [rule("clearance", "Wide gap", 1, "object near MH1 within 3 mm", {gap: .9}), GAPS[1]];
  for (const hole of [{plated: false, holeOnly: true}, {plated: true}]) {
    const [m, wide] = [FROM_HOLE, [{...GAPS[1], gap: .9}]].map(list => {
      const b = board(list);
      b.doc.items.unshift({id: "mh1", name: "MH1", number: "MH1", kind: "pad", layer: "Multi", net: "", x: 30, y: 8, angle: 0, w: 3.2, h: 3.2, shape: "circle", drill: 3.2, ...hole});
      A.validate(b.project); follow(b); return b;
    });
    assert.deepEqual(refill(m).failed, []); refill(wide);
    // (The pour lies over the hole, so it is itself near it: all it clears, it clears by the wide gap.)
    assert.equal(area(WaffleCopper.regions(m.doc)), area(WaffleCopper.regions(wide.doc)));
    assert.deepEqual(stale(m), []); assert.ok(films(m));
    const checked = R.drc(m.doc, m.defs, R.stored(m.doc, m.project), {project: m.project});
    assert.equal(checked.complete, true); assert.deepEqual(checked.violations.filter(v => v.type === "clearance"), []);
  }
  // A pour made within the edit that places it.
  const d = board(); follow(d);
  const host = globalThis.WaffleNavHost, mark = U.mark(d.project);
  d.doc.items.find(i => i.id === "u1").x = 21; U.touch(d.project);
  const r = refill(d);
  U.record(d.project);
  assert.deepEqual(r.failed, []); assert.deepEqual(stale(d), [], "copper poured within an edit is current after it"); assert.ok(mark); assert.equal(globalThis.WaffleNavHost, host);
  assert.equal(area(WaffleCopper.regions(d.doc)), area(PP.repourAll(d.doc, d.defs, {project: d.project, reuse: false}).regions));
  // Where the journal has no answer the board is measured as it stands: a drag or a pan is held over an edit it has
  // not recorded, the pour is made inside an edit, the board is a copy of the project's.
  const asked = (name, e) => {
    const o = {project: e.project};
    assert.equal(PP.inspectCopper(e.doc, e.defs, o).state, "current", name);
    assert.equal(area(PP.outputCopper(e.doc, e.defs, o).regions), RIGHT, name + ": the outputs");
    const all = PP.repourAll(e.doc, e.defs, {...o, reuse: false});
    assert.deepEqual(all.failed, [], name); assert.equal(area(all.regions), RIGHT, name + ": Repour All");
  };
  const held = board(), gone = board([rule("clearance", "Wide gap", 1, "object near U9 within 3 mm", {gap: .9}), GAPS[1]]);
  refill(held); follow(held);
  const film = films(held);
  globalThis.WaffleNavHost = {drag: () => ({kind: "pan"})};
  try {
    U.touch(held.project); asked("a pan over an unrecorded edit", held);
    assert.equal(films(held), film, "a pan over an unrecorded edit: the film");
    assert.equal(U.unrecorded(), true, "what is dragged is not recorded for it");
    // An object that is not on the board is not there while a drag is held either: the rule governs nothing.
    follow(gone); U.touch(gone.project);
    const none = PP.repourAll(gone.doc, gone.defs, {project: gone.project, reuse: false});
    assert.deepEqual(none.failed, []); assert.equal(area(none.regions), WRONG);
  } finally { globalThis.WaffleNavHost = host; }
  // At rest the journal's answer that it is gone stands: the rules are compiled once.
  follow(gone);
  const rules = globalThis.WaffleRules, stores = [];
  globalThis.WaffleRules = {...rules, compiled: (doc, o) => { stores.push(o.store); return rules.compiled(doc, o); }};
  try { assert.equal(area(PP.repourAll(gone.doc, gone.defs, {project: gone.project, reuse: false}).regions), WRONG); } finally { globalThis.WaffleRules = rules; }
  assert.ok(stores.length); assert.ok(stores.every(s => s === undefined), "measured once");
  follow(held); U.duringEdit(() => asked("inside an edit", held));
  asked("a copy of the board", {...held, doc: clone(held.doc)});
  U.reset();
  console.log("ok - a measured copper rule is answered before the journal has the edit, within one, during a drag and on a copy");
}

// Live pours try a rule that cannot be asked once, not again and again, and pour once it can be.
async function tried(list) {
  const l = board(list), listeners = [], saved = globalThis.WaffleNavHost;
  let revision = 0, derived = 0;
  const history = [], future = [], go = n => { assert.ok(U.jump(history, future, U.mark(l.project), n)); U.record(l.project); l.defs = defsOf(l.project); emit(); };
  const emit = source => { revision++; for (const fn of listeners) fn({source}); }, idle = () => new Promise(done => setTimeout(done, 400));
  refill(l); strip(l); follow(l);
  PP.live.reset(); PP.live.useWorker(false); PP.tiles.useWorker(false); PP.live.setMode("live");
  try {
    globalThis.WaffleNavHost = {doc: () => l.doc, project: () => l.project, defs: () => l.defs, revision: () => revision, info() {}, on(name, fn) { if (name === "change") listeners.push(fn); }, onEdit: fn => listeners.push(fn),
      edit(fn) { const mark = U.mark(l.project); fn(); U.record(l.project); U.checkpoint(history, future, mark); emit(); }, derive(fn) { derived++; fn(); U.record(l.project); emit("pours"); }};
    PP.live.attach(globalThis.WaffleNavHost);
    const kept = copperOf(l), move = () => globalThis.WaffleNavHost.edit(() => { l.doc.items.find(i => i.id === "t").points = [[19, 18], [23, 18]]; });
    move(); await idle();
    assert.equal(copperOf(l), kept); assert.deepEqual(PP.failures(l.doc).top?.reason.slice(0, 13), "a design rule");
    const tries = derived; await idle();
    assert.ok(tries > 0 && derived === tries, "tried again without an edit: " + tries + ", " + derived);
    globalThis.WaffleNavHost.edit(() => { l.project.library = clone(WaffleParts.catalogue); l.defs = defsOf(l.project); });
    for (let k = 0; k < 20 && stale(l).length; k++) await idle();
    assert.deepEqual(stale(l), [], "poured once the part has a shape"); assert.notEqual(copperOf(l), kept);
    // Undo of the edit that stopped the pour takes the failure back with it, Redo brings both again.
    const row = () => { const {state, reason} = WafflePourManager.rows(l.doc, l.defs, {project: l.project})[0]; return [state, reason && reason.includes(list[0].name)]; };
    const good = copperOf(l), warn = console.warn, warned = [];
    assert.deepEqual(row(), ["poured", null]);
    for (let k = 0; k < 20 && !PP.tiles.state; k++) await idle();
    assert.ok(PP.tiles.state, "the tiles the canvas shows ahead of a refill are there");
    console.warn = (...parts) => warned.push(parts.join(" "));
    try { globalThis.WaffleNavHost.edit(() => { strip(l); }); await idle(); } finally { console.warn = warn; }
    assert.deepEqual(warned, [], "the pour says which rule, the console nothing");
    assert.deepEqual(row(), ["failed", true]); assert.deepEqual(stale(l), ["top"]);
    go(-1); await idle();
    assert.deepEqual(stale(l), []); assert.equal(copperOf(l), good);
    assert.deepEqual(row(), ["poured", null], "nothing failed any more"); assert.deepEqual(PP.failures(l.doc), {});
    go(1); await idle();
    assert.deepEqual(row(), ["failed", true]); assert.deepEqual(stale(l), ["top"]);
    // An undone failure is not told of a pour that waits for another one later.
    go(-1); PP.live.setMode("manual"); await idle(); // (The refill Undo asked for is not left waiting for the next board.)
    assert.deepEqual(PP.failures(l.doc), {});
    PP.apply(l.doc, l.defs, {project: l.project, result: {...PP.repourAll(l.doc, l.defs, {project: l.project}), stats: {polygons: {}}, blocked: ["top"], unverified: ["top"]}});
    assert.deepEqual(stale(l), ["top"]); assert.deepEqual(row(), ["stale", null]);
  } finally { PP.live.setMode("manual"); PP.live.reset(); globalThis.WaffleNavHost = saved; U.reset(); }
}

async function unanswerable() {
  // (A pour without a net asks neither how it joins nor a width: its signature holds those rules all the same.)
  for (const [type, net] of [["clearance", "GND"], ["polygonConnect", "GND"], ["width", "GND"], ["polygonConnect", ""], ["width", ""]]) {
    const c = board([...(type === "clearance" ? GAPS : [rule(type, "Local", 1, NEAR), GAPS[1]])]);
    c.doc.items.find(i => i.id === "top").net = net;
    refill(c); follow(c);
    assert.deepEqual(stale(c), []);
    const before = copperOf(c);
    strip(c); follow(c);
    assert.deepEqual(stale(c), ["top"], type + ": copper of a rule that cannot be asked is not current");
    assert.equal(stamped(c), false, type);
    assert.throws(() => PP.outputCopper(c.doc, c.defs, {project: c.project}), /no outputs were made: a design rule could not be applied .*(Wide gap|Local)/, type);
    assert.throws(() => films(c), /no outputs were made/, type);
    const r = refill(c);
    assert.deepEqual(r.failed.map(f => f.id), ["top"], type); assert.match(r.failed[0].reason, /design rule could not be applied/);
    assert.equal(copperOf(c), before, type + ": it keeps the copper it had");
    assert.ok(WaffleCopper.unverified(c.doc.pcbDrawing).includes("top"), type); assert.deepEqual(stale(c), ["top"], type);
    // Saved and reopened it is still not current.
    const p = nativeRoundTrip(c.project), again = {project: p, doc: p.documents.find(d => d.id === c.doc.id), defs: defsOf(p)};
    assert.deepEqual(stale(again), ["top"], type + ", reopened");
    // With the footprint back it pours, and is current.
    c.project.library = clone(WaffleParts.catalogue); c.defs = defsOf(c.project); follow(c);
    assert.deepEqual(refill(c).failed, [], type); assert.deepEqual(stale(c), [], type); assert.equal(stamped(c), true, type);
  }
  // A name that fits two objects is not a default either: the rule cannot choose, until one of them has another name.
  for (const type of ["clearance", "polygonConnect", "width"]) {
    const c = board([...(type === "clearance" ? GAPS : [rule(type, "Local", 1, NEAR), GAPS[1]])]), reason = /design rule could not be applied .*Choose a unique object/;
    refill(c); follow(c);
    const before = copperOf(c), second = {...c.doc.items[0], id: "u1b", x: 32, y: 22};
    c.doc.items.push(second); U.touch(c.project); follow(c);
    assert.deepEqual(stale(c), ["top"], type); assert.throws(() => films(c), reason, type);
    const r = refill(c);
    assert.deepEqual(r.failed.map(f => f.id), ["top"], type); assert.match(r.failed[0].reason, reason);
    assert.equal(copperOf(c), before, type + ": it keeps the copper it had"); assert.deepEqual(stale(c), ["top"], type);
    second.ref = "U2"; U.touch(c.project); U.record(c.project);
    assert.deepEqual(refill(c).failed, [], type); assert.deepEqual(stale(c), [], type); assert.ok(films(c), type);
    // The same before the journal has the edit, with a drag held over it.
    second.ref = "U1"; U.touch(c.project);
    const host = globalThis.WaffleNavHost, all = () => PP.repourAll(c.doc, c.defs, {project: c.project, reuse: false}).failed.map(f => f.reason);
    globalThis.WaffleNavHost = {drag: () => ({kind: "pan"})};
    try {
      assert.match(all()[0], reason, type + ", unrecorded");
      second.ref = "U2"; U.touch(c.project); assert.deepEqual(all(), [], type + ", unrecorded");
    } finally { globalThis.WaffleNavHost = host; }
  }
  // The command says why.
  const c = board(), said = []; strip(c); follow(c);
  await PP.repour(c.doc, c.defs, {project: c.project}, fn => { fn(); U.record(c.project); }, m => said.push(m));
  assert.match(said.at(-1), /^The GND on Top pour has no copper: a design rule could not be applied \(Wide gap[^)]*\)[^)]*\)\.$/, "no other pour was repoured, and none is said to be");
  assert.equal(WaffleCopper.regions(c.doc).length, 0);
  // Repour All fills only what is out of date, and a stopped pour is: it is tried again, forced or not, until the
  // rule can be asked. Then the copper is the one from before, and the pours are current.
  const part = board(), footprint = clone(part.project.library.find(x => x.id === "std-r").footprint);
  const command = async options => { const r = await PP.repour(part.doc, part.defs, {project: part.project, ...options}, fn => { fn(); U.record(part.project); }, m => said.push(m)), o = PP.pourOutcome(r); return [o.repoured, o.failed.map(f => f.id)]; };
  follow(part);
  assert.deepEqual(await command(), [["top"], []]); assert.deepEqual([await command(), said.at(-1)], [[[], []], "Polygon pours are up to date. Force repour all fills them again."]);
  const poured = copperOf(part); strip(part); follow(part);
  for (const options of [{}, {}, {force: true}, {}]) {
    assert.deepEqual([await command(options), stale(part), copperOf(part) === poured], [[[], ["top"]], ["top"], true], "tried each time, and its copper kept");
    assert.match(said.at(-1), /^The GND on Top pour kept its previous copper and stays stale: a design rule could not be applied \(Wide gap/);
  }
  part.project.library.find(x => x.id === "std-r").footprint = footprint; part.defs = defsOf(part.project); follow(part);
  await command(); assert.deepEqual([stale(part), copperOf(part) === poured], [[], true]);
  U.reset();
  await tried([rule("width", "Local", 1, NEAR), GAPS[1]]); await tried(GAPS);
  // A rule that is off stops nothing.
  const off = board([{...GAPS[0], enabled: false}, GAPS[1]]); strip(off);
  assert.deepEqual(refill(off).failed, []); assert.equal(PP.outputCopper(off.doc, off.defs, {project: off.project}).state, "current");
  // A host without the rules module goes by 0.2 mm, as documented.
  const rules = globalThis.WaffleRules; globalThis.WaffleRules = undefined;
  try { const bare = board0(); assert.deepEqual(PP.repourAll(bare.doc, bare.defs, {}).failed, []); } finally { globalThis.WaffleRules = rules; }
  console.log("ok - a pour whose rule cannot be asked fails, keeps its copper and is not current; the outputs refuse");
}
function board0() { const {doc, defs} = right, d = clone(doc); delete d.pcbDrawing; delete d.rules; return {doc: d, defs}; }

// A command that pours within its own edit tells which pour was not filled and why, and counts the pours it filled.
function commands() {
  const D = WafflePCBDraw, V = WaffleViaFence, wide = {gap: .9}, pour = (id, points, net, more) => ({...PP.make(points, {net, layer: "Top", pourIndex: 1}), id, ...more});
  const via = (id, x, y) => ({id, kind: "via", layer: "Multi", net: "GND", x, y, diameter: .6, drill: .3});
  const run = {
    "an outline changed": c => D.modifyOutline(c.doc, c.defs, c.doc.items.find(i => i.id === "top"), rect(2, 2, 38, 28), {project: c.project}),
    "a slice": c => PP.slicePolygons(c.doc, c.defs, [[30, -1], [30, 31]], {project: c.project}),
    "a combine": c => PP.combinePolygons(c.doc, c.defs, ["top", "side"], {project: c.project}),
    "a subtract": c => PP.subtractPolygons(c.doc, c.defs, "top", ["side"], {project: c.project}),
    "a cutout": c => { const it = {...PP.make(rect(30, 20, 34, 24), {layer: "Top", cutout: true}), id: "cut"}; c.doc.items.push(it); return PP.repourWithin(c.doc, c.defs, D.affectedPours(c.doc, it, c.defs, {project: c.project}), {project: c.project, keep: true}); },
    "a pour placed": c => { const r = PP.place(c.doc, c.defs, rect(2, 2, 8, 8), {layer: "Bottom", net: "VCC"}, {project: c.project}); return {...PP.pourOutcome(r.result), why: r.why}; },
    "Repour of one pour": c => PP.pourOutcome(PP.repourOne(c.doc, c.defs, "top", {project: c.project})),
    "a room moved": c => { c.doc.rooms = [{id: "room", name: "Room", points: rect(0, 0, 40, 30)}]; const plan = WaffleRooms.movePlan(c.doc, c.doc.rooms[0], .1, 0); WaffleRooms.applyMove(c.doc, plan, c.defs); return plan.pours; },
    "a via fence": c => { const plan = {add: [via("f1", 8, 25)], stats: {}}; V.applyPlan(c.doc, plan, {defs: c.defs, project: c.project, repour: true}); return plan.pours; },
    "planes": c => WafflePlanePlanner.apply(c.doc, c.defs, {assignments: [{index: 0, layer: "Bottom", net: "GND", kind: "pour", points: rect(1, 1, 39, 29), pourIndex: 5}], keepouts: []}, {project: c.project}).pours
  };
  for (const [name, command] of Object.entries(run)) for (const breaks of [false, true]) {
    const c = board(); c.doc.items.push(pour("side", rect(36, 10, 39.5, 20), "GND", {name: "Side"}));
    refill(c); follow(c);
    if (breaks) { strip(c); follow(c); }
    const kept = new Set(WaffleCopper.regions(c.doc).map(r => r.polygon)), out = command(c), text = (out.message || "") + out.said;
    if (!breaks) {
      assert.deepEqual([out.failed, out.why], [[], ""], name); assert.ok(out.repoured.length, name); assert.match(text, / · repoured \d+ pours?/, name);
      assert.deepEqual(out.repoured.filter(id => stale(c).includes(id)), [], name + ": what it counts is filled");
      continue;
    }
    assert.deepEqual(out.repoured, [], name + ": nothing was filled"); assert.equal(out.regions, 0, name);
    assert.ok(out.failed.length && out.failed.every(f => /^a design rule could not be applied \(Wide gap/.test(f.reason)), name);
    assert.match(text, /a design rule could not be applied \(Wide gap/, name); assert.doesNotMatch(text, /repoured/, name);
    const had = out.failed.filter(f => kept.has(f.id)).length;
    assert.match(text, !had ? / no copper: / : had < out.failed.length ? / were not filled: / : / previous copper and stays? stale: /, name + ": only a pour that had copper keeps some: " + text);
    assert.deepEqual(out.failed.map(f => f.id).filter(id => !stale(c).includes(id)), [], name);
  }
  // A pour that waits for a stopped one is not said to have kept copper it never had.
  const w = board(); strip(w); follow(w); w.doc.items.push(pour("late", rect(25, 5, 35, 12), "VCC"));
  const both = refill(w), late = refill(w, {only: ["late"]});
  assert.deepEqual([both.failed.map(f => f.id), both.blocked, late.failed, late.blocked, WaffleCopper.regions(w.doc).length], [["top"], ["late"], [], ["late"], 0]);
  assert.match(PP.repouredText(both, ""), /^The GND on Top pour has no copper: .*Wide gap.*\. Dependent pours were not filled either\.$/);
  assert.equal(PP.repouredText(late, "Repoured"), "Dependent pours were not filled: an earlier pour needs a refill.");
  // The command stands where its pours cannot be run at all, and says so.
  const c = board(); refill(c); follow(c);
  const rules = globalThis.WaffleRules; globalThis.WaffleRules = undefined;
  let r; try { r = D.modifyOutline(c.doc, c.defs, c.doc.items.find(i => i.id === "top"), rect(2, 2, 38, 28), {project: c.project}); } finally { globalThis.WaffleRules = rules; }
  assert.deepEqual([r.repoured, r.touched, r.points[0]], [[], ["top"], [2, 2]]);
  assert.equal(r.said, ". The GND on Top pour kept its previous copper and stays stale: Load the design rules before repouring polygons");
  // The rules a board came with: the pours they stop are told of.
  const i = board([GAPS[1]]); i.doc.items.push(pour("late", rect(25, 5, 35, 12), "VCC")); refill(i); i.doc.items.find(x => x.id === "t").points[1][0] = 24; strip(i); follow(i);
  const used = PP.adoptRuleTransition(i.doc, i.defs, {project: i.project}, () => R.store(i.doc, i.project, {...R.stored(i.doc, i.project), list: clone(GAPS)}));
  assert.equal(used.repoured, 0); assert.deepEqual([used.failed.map(f => f.id), used.blocked], [["top"], ["late"]]); assert.match(used.why, /kept its previous copper .*Wide gap/);
  U.reset();
  console.log("ok - a command that pours within its edit tells what was filled and what was not");
}

// A scope that names a signal, a tag or a sheet that two records share.
function shared() {
  const signal = (id, name, net, tags = []) => ({id, name, kind: "single", legs: [{nets: [net]}], span: false, tags}), kind = (k, value) => ({kind: k, value});
  const poured = (scope, setup) => {
    const c = board([{...GAPS[0], scope: typeof scope === "string" ? {languageVersion: 1, source: scope} : scope}, GAPS[1]]);
    setup(c); follow(c);
    return {r: refill(c), area: area(WaffleCopper.regions(c.doc)), c};
  };
  const store = (signals, tags = []) => c => { c.project.signals = {version: 1, signals, tags}; };
  const sheets = (...names) => c => { for (const n of names) c.project.documents.push(A.sheet("schematic", n)); };
  const one = store([signal("s1", "Clk", "OTHER")]), tagged = signal("s1", "Clk", "OTHER", ["Fast"]);
  // What governs where one record has the name, and what stops where two do.
  for (const [scope, single, twice] of [
    ['object in signal "Clk"', one, [store([signal("s1", "Clk", "OTHER"), signal("s2", "Clk", "X")]), store([signal("Clk", "Data", "X"), signal("s1", "Clk", "OTHER")])]],
    [kind("signal", "Clk"), one, [store([signal("s2", "Clk", "X"), signal("s1", "Clk", "OTHER")])]],
    ['object in sheet "B"', () => {}, [sheets("B")]], ['object where sheet = "B"', () => {}, [sheets("B")]]]) {
    const a = poured(scope, single), name = JSON.stringify(scope);
    assert.deepEqual(a.r.failed, [], name); assert.ok(a.area < WRONG - 5, name + " governs: " + a.area);
    for (const setup of twice) {
      const b = poured(scope, setup);
      assert.match(b.r.failed[0]?.reason || "", /design rule could not be applied \(Wide gap .*Choose /, name); assert.equal(b.area, 0, name);
      assert.throws(() => films(b.c), /no outputs were made/, name); assert.deepEqual(stale(b.c), ["top"], name);
    }
  }
  // A tag is its name: two records of one name are one tag, and the rule governs.
  for (const scope of ['object in tag "Fast"', kind("tag", "Fast")]) {
    const [a, b] = [[{name: "Fast"}], [{name: "Fast"}, {name: "Fast"}]].map(tags => poured(scope, store([tagged], tags)));
    assert.deepEqual([a.r.failed, b.r.failed], [[], []]); assert.ok(a.area < WRONG - 5); assert.equal(b.area, a.area);
  }
  U.reset();
  console.log("ok - a rule for a signal, tag or sheet name two records share takes no default");
}

// What a rule that cannot be asked leaves behind for the pours, signatures and stamps made after it.
async function afterwards() {
  // Two pours of one layer that keep clear of each other: which waits for which is not known, and both fail.
  const c = board(); c.doc.items.push({...PP.make(rect(36, 10, 39.5, 20), {net: "VCC", layer: "Top", pourIndex: 1}), id: "vcc"});
  refill(c); follow(c); const before = copperOf(c);
  strip(c); follow(c);
  const r = refill(c);
  assert.deepEqual([...r.failed.map(f => f.id), ...r.blocked || []].sort(), ["top", "vcc"]); assert.equal(copperOf(c), before); assert.deepEqual(stale(c), ["top", "vcc"]);
  // What a mirror signed before the rule could not be asked is not taken for an answer once it can: a row changed
  // in between is told of in that pass alone.
  const k = board(); k.doc.items.push({...k.doc.items[0], id: "u2", ref: "U2", x: 35, y: 25}); k.doc.items.find(i => i.id === "top").points = rect(1, 1, 28, 29);
  refill(k); follow(k);
  const held = {sessions: new Map(), basis: new Map(), order: 1, rowBoxes: true, position: id => k.doc.items.findIndex(i => i.id === id)}, mirrorSignatures = new WeakMap();
  const sign = ids => PP.polygonSignatures(k.doc, k.defs, {project: k.project, mirrorSignatures, area: Object.assign(held, {narrowed: !!ids, changedItems: ids && new Set(ids), dirtyBoxes: []})}).top;
  const full = () => PP.polygonSignatures(k.doc, k.defs, {project: k.project}).top;
  const swap = (id, fields) => { const n = held.position(id); k.doc.items[n] = {...k.doc.items[n], ...fields}; U.touch(k.project); U.record(k.project); };
  assert.equal(sign(), full()); swap("t", {points: [[19, 18], [23, 18]]}); assert.equal(sign(["t"]), full());
  swap("u2", {ref: "U1"}); swap("t", {points: [[19, 19], [23, 19]]}); assert.equal(sign(["t", "u2"]) ?? null, null);
  swap("u2", {ref: "U2"}); assert.ok(full()); assert.equal(sign(["u2"]), full());
  // Nor does the table of what the scopes hold, which a mirror keeps, go on from before the rules could not be compiled.
  const x = board([{...GAPS[0], scope: {kind: "componentclass", value: "X"}}, GAPS[1]]), rules = globalThis.WaffleRules, scopes = PP._internal.scopeTable();
  x.doc.items.push({...x.doc.items[0], id: "u2", ref: "U2", x: 35, y: 25}); x.doc.componentClasses = {X: ["U2", "U3"]}; follow(x);
  const kept = {sessions: new Map(), basis: new Map(), order: 1, rowBoxes: true, position: id => x.doc.items.findIndex(i => i.id === id)}, mirror = {project: x.project, mirrorSignatures: new WeakMap(), position: kept.position};
  const read = id => {
    const at = id && kept.position(id), ids = id && new Set([id]), o = {...mirror, ruleSet: PP._internal.heldRules(x.doc, {project: x.project}).ruleSet};
    const touched = PP._internal.scopeTouched(scopes, x.doc, x.defs, x.project, id ? {ids, items: new Map([[id, x.doc.items[at]]])} : null, o);
    for (const other of touched || []) ids.add(other);
    return PP.polygonSignatures(x.doc, x.defs, {...o, area: Object.assign(kept, {narrowed: !!touched, changedItems: ids, dirtyBoxes: []})}).top;
  };
  const change = (id, fields) => { const n = kept.position(id); x.doc.items[n] = {...x.doc.items[n], ...fields}; U.touch(x.project); U.record(x.project); return read(id); };
  read(); globalThis.WaffleRules = {...rules, compiled() { throw Error("broken"); }};
  try { assert.equal(change("u2", {ref: "U3"}), null); } finally { globalThis.WaffleRules = rules; }
  for (const y of [18, 19]) assert.equal(change("t", {points: [[19, y], [23, y]]}), PP.polygonSignatures(x.doc, x.defs, {project: x.project}).top);
  // A board stamped while the rule could not be asked matches no stamp, that one included.
  const s = board(), d = s.doc.pcbDrawing ||= {annotations: {}};
  refill(s); for (const region of WaffleCopper.regions(s.doc)) delete region.source;
  for (const key of ["pourSignatures", "pourSignatureVersion", "importedPourSignature"]) delete (s.doc.pcbDrawing || d)[key];
  for (const i of s.doc.items) delete i.copperBasis;
  s.doc.pcbDrawing.sourceFill = true;
  s.doc.items.push({...s.doc.items[0], id: "u1b", x: 32, y: 22}); follow(s);
  s.doc.sourcePourSignature = B.signature(s.doc, s.defs, s.project);
  assert.equal(stamped(s), false);
  // Repour Selected says it as Repour All does.
  const h = board(), actions = new Map(), said = [], saved = globalThis.WaffleNavHost;
  refill(h); strip(h); follow(h);
  PP.live.reset(); PP.live.useWorker(false); PP.tiles.useWorker(false); PP.live.setMode("manual");
  try {
    const host = globalThis.WaffleNavHost = {doc: () => h.doc, project: () => h.project, defs: () => h.defs, revision: () => 0, info: m => said.push(m), on() {}, onEdit() {}, invalidate() {}, redraw() {},
      drag: () => null, selection: () => ["top"], registerAction: (name, run) => actions.set(name, run), edit(fn) { fn(); U.record(h.project); }, derive(fn) { fn(); }};
    PP.live.attach(host);
    await actions.get("repour-selected")();
    assert.match(said.at(-1), /^The GND on Top pour kept its previous copper and stays stale: a design rule could not be applied \(Wide gap/);
    assert.ok(!said.some(m => /repoured/i.test(m)), said.join(" | "));
  } finally { PP.live.reset(); globalThis.WaffleNavHost = saved; U.reset(); }
  console.log("ok - a rule that could not be asked leaves no signature, stamp or claim behind");
}

function mcp() {
  require("../../mcp/headless.js");
  const call = (op, args, body) => { const r = JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]); if (r.error) throw Error(r.error); return r.result ?? r; };
  const c = board(), good = call("load", {digest: "near-a"}, JSON.stringify(c.project)) && call("pour", {document_id: c.doc.id});
  assert.ok(!good.failed); assert.ok(Math.abs(good.pours[0].area - RIGHT) < .01);
  strip(c);
  call("load", {digest: "near-b"}, JSON.stringify(c.project));
  const bad = call("pour", {document_id: c.doc.id});
  assert.match(bad.failed[0].reason, /design rule could not be applied/); assert.equal(bad.regions, 0); assert.notEqual(bad.pours[0].state, "current");
  // The tools that pour for another purpose count the filled pours alone, and list the others.
  for (const m of ["ipc2152", "calculators", "router", "legacy-command-contract", "commands-headless"]) require(appFile(m + ".js"));
  const w = board();
  w.doc.items.push(...["Top", "Bottom"].map(layer => ({...PP.make(rect(25, 5, 35, 12), {net: "VCC", layer, pourIndex: 90}), id: "late " + layer})),
    {id: "c9", kind: "part", def: "std-c", ref: "C9", value: "1u", x: 10, y: 24, angle: 0, layer: "Top", pinNets: {1: "GND", 2: "VCC"}});
  refill(w); strip(w);
  call("load", {digest: "near-c"}, JSON.stringify(w.project));
  const named = call("pour", {document_id: c.doc.id, polygon_ids: ["top"]});
  assert.deepEqual([named.repoured, named.failed.map(f => f.id), named.blocked], [[], ["top"], ["late Top"]]);
  const planes = call("plane_plan", {document_id: c.doc.id, nets: ["GND"]});
  assert.ok(planes.created >= 1, JSON.stringify(planes)); assert.equal(planes.regions, 0); assert.match(planes.failed[0].reason, /design rule could not be applied/);
  assert.deepEqual(planes.blocked, ["late Bottom"], "a pour that waits for a stopped plane is named");
  call("load", {digest: "near-d"}, JSON.stringify(c.project));
  const fence = call("command", {command: "via_fence", args: {document_id: c.doc.id, action: "add", kind: "path", source: {trackIds: ["t"]}, params: {net: "GND"}}});
  assert.ok(fence.added > 0, JSON.stringify(fence)); assert.equal(fence.pours.repoured, 0); assert.match(fence.pours.failed[0].reason, /design rule could not be applied/);
  console.log("ok - an MCP client is told which rule stopped the pour");
}

// A script or an extension pours a copy of the project: its rules are read as the editor reads them, and what a rule
// stopped is in the report.
async function extensions() {
  for (const m of ["ipc2152", "calculators", "plane-planner", "autoplace", "atrium-api"]) require(appFile(m + ".js"));
  const open = c => WaffleAPI.headless(clone(c.project), {extension: {id: "script", permissions: {...WaffleAPI.SCRIPT_PERMISSIONS}}});
  const at = h => ({project: h.project, doc: h.project.documents[0], defs: defsOf(h.project)});
  const good = open(board()), poured = await good.api.pour({doc: "board"});
  assert.deepEqual(poured.report.failed, []); assert.equal(area(WaffleCopper.regions(at(good).doc)), RIGHT); assert.deepEqual(stale(at(good)), []);
  const twin = c => c.doc.items.push({...c.doc.items[0], id: "u1b", x: 32, y: 22});
  for (const breaks of [strip, twin]) {
    const c = board(); breaks(c);
    const h = open(c), r = await h.api.pour({doc: "board"});
    assert.deepEqual(r.report.failed.map(f => f.id), ["top"]); assert.match(r.report.failed[0].reason, /^a design rule could not be applied \(Wide gap/);
    assert.equal(WaffleCopper.regions(at(h).doc).length, 0); assert.deepEqual(stale(at(h)), ["top"]);
  }
  const supplied = c => { c.doc.items.push({id: "c9", kind: "part", def: "std-c", ref: "C9", value: "1u", x: 10, y: 24, angle: 0, layer: "Top", pinNets: {1: "GND", 2: "VCC"}}); return c; };
  for (const breaks of [false, true]) {
    const c = supplied(board()); c.doc.items.push({...PP.make(rect(25, 5, 35, 12), {net: "VCC", layer: "Bottom", pourIndex: 90}), id: "late"});
    refill(c); if (breaks) strip(c);
    const h = open(c), plan = await h.api.planes({doc: "board", dryRun: true}), {report} = await h.api.planes({doc: "board"});
    assert.ok(!("created" in plan.report) && !("failed" in plan.report)); assert.equal(report.created, 1);
    if (!breaks) { assert.deepEqual([report.failed, report.blocked], [undefined, undefined]); assert.ok(report.regions > 0); continue; }
    assert.equal(report.regions, 0); assert.deepEqual(report.blocked, ["late"]); assert.match(report.failed[0].reason, /^a design rule could not be applied \(Wide gap/);
  }
  // The compiler of the rules' scopes is loaded first.
  for (const [command, layer] of [["pour", "Top"], ["planes", "Bottom"]]) {
    const query = globalThis.WaffleDesignQuery, h = open(supplied(board())), asked = [];
    globalThis.WaffleDesignQuery = undefined; globalThis.WaffleLazy = {needsRuleQuery: () => true, need: async name => { asked.push(name); globalThis.WaffleDesignQuery = query; }};
    try { await h.api[command]({doc: "board"}); } finally { globalThis.WaffleDesignQuery = query; delete globalThis.WaffleLazy; }
    assert.deepEqual(asked, ["WaffleDesignQuery"], command); assert.ok(WaffleCopper.regions(at(h).doc).some(r => r.layer === layer), command);
  }
  U.reset();
  console.log("ok - a script's pours keep the project's rules, and its report names the rule that stopped one");
}

// An error of the rules engine's own (no board is known to give one) that keeps pours from being signed. Copper made then
// would read stale at once and be made again without end: each such pour fails, once and with the reason.
async function unsigned() {
  const rules = globalThis.WaffleRules, saved = globalThis.WaffleNavHost, broken = () => { throw Error("broken"); };
  const failsFor = odd => ({compiled: (...a) => new Proxy(rules.compiled(...a), {get: (c, k) => k === "clearanceRule" ? (x, y) => odd(y) ? broken() : c.clearanceRule(x, y) : c[k]})});
  for (const [name, engine, failing] of [
    ["the scopes of the board", {kit: {...rules.kit, membership: (...a) => ({...rules.kit.membership(...a), digest: broken})}}, ["top", "low"]],
    ["the copper near one pour", failsFor(o => o.net === "ODD"), ["low"]],
    // (A drilled pad with its land on Top has its hole in the lower pour, which signs the gap of that hole apart.)
    ["the hole of a pad on another layer", failsFor(o => o.ck === "hole" && o.item?.id === "one" && o.span[1] > o.span[0]), ["low"]]]) {
    const l = board(), said = [], listeners = []; let revision = 0, commits = 0;
    l.doc.items.push({...PP.make(rect(30, 5, 39, 25), {net: "VCC", layer: "Bottom", pourIndex: 0}), id: "low"},
      {id: "v", kind: "via", layer: "Multi", net: "VCC", x: 37, y: 22, diameter: .6, drill: .3},
      {id: "one", kind: "pad", layer: "Top", net: "SIG", x: 34, y: 20, diameter: 1.4, drill: .7, shape: "round", number: "1"}, {id: "odd", kind: "track", layer: "Bottom", net: "ODD", width: .2, points: [[33, 8], [36, 8]]});
    const emit = source => { revision++; for (const fn of listeners) fn({source}); }, idle = () => new Promise(done => setTimeout(done, 400));
    refill(l); follow(l); assert.deepEqual(stale(l), []);
    PP.live.reset(); PP.live.useWorker(false); PP.tiles.useWorker(false); PP.live.setMode("live");
    try {
      const host = globalThis.WaffleNavHost = {doc: () => l.doc, project: () => l.project, defs: () => l.defs, revision: () => revision, info: m => said.push(m), on(event, fn) { if (event === "change") listeners.push(fn); }, onEdit: fn => listeners.push(fn),
        edit(fn) { fn(); U.record(l.project); emit(); }, derive(fn) { commits++; fn(); U.record(l.project); emit("pours"); }};
      PP.live.attach(host);
      const of = id => JSON.stringify(WaffleCopper.regions(l.doc).filter(r => r.polygon === id)), kept = failing.map(of);
      const move = y => host.edit(() => { for (const [id, x] of [["t", 19], ["odd", 33]]) l.doc.items.find(i => i.id === id).points = [[x, y], [x + 3, y]]; });
      globalThis.WaffleRules = {...rules, ...engine};
      move(18); await idle();
      for (let k = 0; k < 20 && !commits; k++) await idle();
      const tries = commits; await idle(); await idle();
      assert.ok(tries > 0 && commits === tries, name + ": tried again without an edit: " + tries + ", " + commits);
      assert.deepEqual(Object.entries(PP.failures(l.doc)).map(([id, f]) => [id, f.reason]).sort(), failing.map(id => [id, "a design rule could not be applied (broken)"]).sort(), name);
      assert.deepEqual(stale(l).sort(), [...failing].sort(), name); assert.deepEqual(failing.map(of), kept, name);
      await PP.repour(l.doc, l.defs, {project: l.project}, fn => host.edit(fn), m => said.push(m));
      assert.match(said.at(-1), /kept (its|their) previous copper and stays? stale: .*\(broken\)/, name);
      assert.throws(() => PP.outputCopper(l.doc, l.defs, {project: l.project}), /no outputs were made: .*\(broken\)/, name);
      globalThis.WaffleRules = rules;
      move(18.5);
      for (let k = 0; k < 20 && stale(l).length; k++) await idle();
      assert.deepEqual([stale(l), PP.failures(l.doc)], [[], {}], name); assert.ok(failing.every((id, k) => of(id) !== kept[k]), name);
    } finally { globalThis.WaffleRules = rules; PP.live.setMode("manual"); PP.live.reset(); globalThis.WaffleNavHost = saved; U.reset(); }
  }
  // Poured by hand: what was read near a pour before its rule failed is not gone on from after a later edit elsewhere.
  const m = board(), move = (id, points) => host.edit(() => { const n = m.doc.items.findIndex(i => i.id === id); m.doc.items[n] = {...m.doc.items[n], points}; });
  let revision = 0, breaks = false;
  m.doc.items.push({...PP.make(rect(30, 5, 39, 25), {net: "VCC", layer: "Bottom", pourIndex: 0}), id: "low"}, {id: "odd", kind: "track", layer: "Bottom", net: "ODD", width: .2, points: [[33, 8], [36, 8]]},
    {id: "far", kind: "track", layer: "Top", net: "FAR", width: .2, points: [[3, 25], [6, 25]]});
  refill(m); follow(m);
  const host = {doc: () => m.doc, project: () => m.project, defs: () => m.defs, revision: () => revision, info() {}, on() {}, onEdit() {}, edit(fn) { fn(); U.record(m.project); revision++; }, derive(fn) { fn(); }};
  PP.live.reset(); PP.live.setMode("manual");
  try {
    globalThis.WaffleNavHost = host; PP.live.attach(host);
    globalThis.WaffleRules = {...rules, ...failsFor(o => breaks && o.net === "ODD")};
    assert.deepEqual(stale(m), []); move("far", [[3, 25], [6.1, 25]]); assert.deepEqual(stale(m), ["top"]);
    breaks = true; move("odd", [[33, 9], [36, 9]]); assert.deepEqual(stale(m), ["top", "low"]);
    breaks = false; move("far", [[3, 25], [6.2, 25]]); assert.deepEqual(stale(m), ["top", "low"], "the track under it moved");
  } finally { globalThis.WaffleRules = rules; PP.live.reset(); globalThis.WaffleNavHost = saved; U.reset(); }
  console.log("ok - a pour that cannot be signed fails once, with the reason, and the others are filled");
}

// A live refill renews the basis of a pour whose basis names the inputs of now with other copper. One that a rule stops, one
// that waits for it and one that cannot be signed keep theirs: nothing vouches for copper that was not made.
function keptBasis() {
  const rules = globalThis.WaffleRules, broken = {kit: {...rules.kit, membership: (...a) => ({...rules.kit.membership(...a), digest() { throw Error("broken"); }})}};
  for (const [name, stop, start] of [
    ["a stopped pour and the one that waits for it", c => strip(c), c => { c.project.library = clone(WaffleParts.catalogue); c.defs = defsOf(c.project); }],
    ["pours that cannot be signed", () => { globalThis.WaffleRules = {...rules, ...broken}; }, () => { globalThis.WaffleRules = rules; }]]) {
    const c = board(), basis = () => ["top", "side"].map(id => c.doc.items.find(i => i.id === id).copperBasis), live = () => refill(c, {derived: true, only: ["top", "side"]});
    c.doc.items.push({...PP.make(rect(10, 10, 30, 25), {net: "VCC", layer: "Top", pourIndex: 1}), id: "side"});
    refill(c);
    const right = clone(basis());
    for (const id of ["top", "side"]) { const n = c.doc.items.findIndex(i => i.id === id); c.doc.items[n] = {...c.doc.items[n], copperBasis: {...c.doc.items[n].copperBasis, contours: "other"}}; }
    follow(c);
    const other = clone(basis());
    try {
      stop(c); follow(c);
      const r = live();
      assert.deepEqual([...r.failed.map(f => f.id), ...r.blocked].sort(), ["side", "top"], name);
      assert.deepEqual(basis(), other, name + ": the basis stays"); assert.deepEqual(stale(c).sort(), ["side", "top"], name);
      start(c); follow(c);
      assert.deepEqual(live().failed, [], name); assert.deepEqual(basis(), right, name + ": filled, the basis is that of the copper"); assert.deepEqual(stale(c), [], name);
    } finally { globalThis.WaffleRules = rules; U.reset(); }
  }
  console.log("ok - a pour that was not filled keeps the basis it had");
}

function savedWrong() {
  const word = B.measuredCopper, asBefore = fn => { B.measuredCopper = () => false; try { return fn(); } finally { B.measuredCopper = word; } };
  // A file whose copper was poured while the rule matched nothing, with the stamps the right copper had.
  const c = board();
  asBefore(() => {
    refill(c); assert.deepEqual(stale(c), []);
    const pour = b => b.doc.items.find(i => i.id === "top");
    c.doc.pcbDrawing.pours = clone(wrong.doc.pcbDrawing.pours); pour(c).copperBasis.contours = pour(wrong).copperBasis.contours;
    assert.equal(area(WaffleCopper.regions(c.doc)), WRONG); assert.deepEqual(stale(c), [], "it read current");
  });
  const p = asBefore(() => nativeRoundTrip(c.project)), open = {project: p, doc: p.documents.find(d => d.id === c.doc.id), defs: defsOf(p)};
  U.reset();
  assert.equal(area(WaffleCopper.regions(open.doc)), WRONG);
  assert.deepEqual(stale(open), ["top"]); assert.equal(stamped(open), false, "the board's stamp agrees");
  assert.equal(area(PP.outputCopper(open.doc, open.defs, {project: p}).regions), RIGHT, "the outputs fill it");
  refill(open);
  assert.equal(area(WaffleCopper.regions(open.doc)), RIGHT); assert.deepEqual(stale(open), []); assert.equal(stamped(open), true);
  const q = nativeRoundTrip(p), once = {project: q, doc: q.documents.find(d => d.id === c.doc.id), defs: defsOf(q)};
  assert.deepEqual(stale(once), [], "once"); assert.equal(stamped(once), true);

  // Which boards that is: the stamps of every other one are what they were.
  const same = (list, sets) => { const b = board(list, sets), now = refill(b).signatures, stamp = b.doc.sourcePourSignature, o = board(list, sets); const old = asBefore(() => refill(o).signatures);
    return now.top === old.top && stamp === o.doc.sourcePourSignature; };
  const gap = source => [rule("clearance", "Wide gap", 1, source, {gap: .9}), GAPS[1]];
  assert.equal(same(GAPS), false); assert.equal(same([rule("polygonConnect", "Joint", 1, NEAR), GAPS[1]]), false); assert.equal(same([rule("width", "Width", 1, "track near origin of U1 within 3 mm"), GAPS[1]]), false);
  assert.equal(same([{...rule("clearance", "Wide gap", 1, "object", {gap: .9}), scope2: {languageVersion: 1, source: NEAR}}, GAPS[1]]), false, "the other side");
  assert.equal(same([{...GAPS[0], enabled: false}, GAPS[1]]), true, "a disabled rule");
  assert.equal(same([{...GAPS[0], set: "Lab"}, GAPS[1]], [{name: "Lab", enabled: false}]), true, "a rule of a disabled set");
  assert.equal(same([rule("viaStyle", "Vias", 1, NEAR), GAPS[1]]), true, "a rule that shapes no copper");
  assert.equal(same(gap("object")), true); assert.equal(same(gap('net "A near U1 within 3 mm"')), true, "a name"); assert.equal(same(gap("net where length > 1 mm")), true, "a net length is in the digest as it was answered");

  // Copper that came with the board was not poured here.
  const own = board(); refill(own);
  for (const r of own.doc.pcbDrawing.pours) r.source = "artwork";
  const sums = () => [PP.polygonSignatures(own.doc, own.defs, {project: own.project}).top, B.signature(own.doc, own.defs, own.project), B.artworkSignature(own.doc, own.defs, own.project)];
  assert.deepEqual(sums(), asBefore(sums), "imported copper keeps its stamps");
  // Nor does the stamp such artwork is held against say anything of a pour made beside it.
  const beside = board(), artwork = () => B.artworkSignature(beside.doc, beside.defs, beside.project); refill(beside);
  assert.equal(artwork(), asBefore(artwork)); assert.equal(B.heldArtwork(artwork(), beside.doc, beside.defs, beside.project), artwork());
  U.reset();
  console.log("ok - copper saved with a measured rule is filled once more, every other stamp stays");
}
// Repour All on a worker pool prepares the board's stamp while the pours are solved, before the board has any copper.
async function pooledStamp() {
  const saved = {host: globalThis.WaffleNavHost, pools: globalThis.WaffleWorkerPool}, core = PP._internal.core;
  let jobs = 0;
  const pool = {size: 2, available: true, run(task) { jobs++; return new Promise((ok, no) => setTimeout(() => { try { ok(core.solve(task)); } catch (e) { no(e); } })); }, stats: () => ({workerMs: 0})};
  const c = board(); follow(c);
  let revision = 0;
  PP.live.reset(); PP.reuse.clear(); PP.live.setMode("manual");
  try {
    globalThis.WaffleWorkerPool = {get: () => pool, find: () => pool};
    globalThis.WaffleNavHost = {doc: () => c.doc, project: () => c.project, defs: () => c.defs, revision: () => revision, info() {}, on() {}, onEdit() {}, edit(fn) { fn(); revision++; U.record(c.project); }, derive(fn) { this.edit(fn); }};
    PP.live.attach(globalThis.WaffleNavHost);
    const {doc, defs, project} = c, edit = fn => globalThis.WaffleNavHost.edit(fn);
    const current = (b, when) => { assert.deepEqual(stale(b), [], when); assert.equal(stamped(b), true, when + ": the board's stamp says what the pours' say"); };
    await PP.repour(doc, defs, {project}, edit, () => {});
    assert.ok(jobs > 0, "solved on the pool"); assert.equal(area(WaffleCopper.regions(doc)), RIGHT);
    current(c, "the first Repour All");
    const p = nativeRoundTrip(project);
    current({project: p, doc: p.documents.find(d => d.id === doc.id), defs: defsOf(p)}, "reopened");
  } finally { PP.live.reset(); globalThis.WaffleNavHost = saved.host; if (saved.pools) globalThis.WaffleWorkerPool = saved.pools; else delete globalThis.WaffleWorkerPool; U.reset(); }
  console.log("ok - Repour All on a pool stamps the board and its pours alike");
}

// The Board Outline Clearance rule gives a pour the distance it keeps from the board's edge. It is asked as the others are:
// the journal has the edit first, and one that cannot be asked stops the pours it could move, those near an edge, alone.
function edgeRule() {
  const edge = source => [{type: "boardOutlineClearance", id: "edge", name: "Edge", enabled: true, priority: 1, gap: 2, scope: {languageVersion: 1, source}}];
  const [NEAR_EDGE, twin] = ["object near U1 within 3 mm", {kind: "part", def: "std-r", id: "u1b", ref: "U1", value: "1k", x: 32, y: 22, angle: 0, layer: "Top", pinNets: {}}];
  const far = {...PP.make(rect(10, 10, 16, 20), {net: "PWR", layer: "Bottom", pourIndex: 1}), id: "far"}, open = list => { const c = board(list); c.doc.items.push(clone(far)); return c; };
  const least = c => Math.min(...[...films(c).matchAll(/^X(-?\d+)Y/gm)].map(m => m[1] / 1e6)), of = (regions, id) => area(regions.filter(r => r.polygon === id));
  U.reset();
  const plain = open(edge("object")), none = open([]); refill(plain); refill(none);
  const [asked, drawn] = [plain, none].map(c => of(WaffleCopper.regions(c.doc), "top"));
  assert.ok(drawn > asked + 50, "the rule shapes the copper: " + drawn + " and " + asked);
  const right = (regions, what) => assert.ok(Math.abs(of(regions, "top") - asked) < 1, what + ": " + of(regions, "top") + ", right " + asked);
  for (const edit of [false, true]) {
    const what = edit ? "before the journal has the edit" : "at rest", c = open(edge(NEAR_EDGE)); refill(c); follow(c);
    if (edit) { c.doc.items.find(i => i.id === "g").x = 6; U.touch(c.project); }
    const film = least(c); assert.ok(Math.abs(film - 2) < .001, what + ", the film: " + film); assert.equal(U.unrecorded(), false, "the journal records the edit first");
    if (edit) { follow(c); c.doc.items.find(i => i.id === "g").x = 7; U.touch(c.project); }
    right(PP.outputCopper(c.doc, c.defs, {project: c.project}).regions, what + ", the outputs");
    if (edit) { follow(c); c.doc.items.find(i => i.id === "g").x = 8; U.touch(c.project); }
    right(PP.repourAll(c.doc, c.defs, {project: c.project, reuse: false}).regions, what + ", Repour All");
  }
  // An edit that is recorded, then a refill: the copper is current, and the film is made of it.
  const c = open(edge(NEAR_EDGE)); refill(c); follow(c);
  c.doc.items.find(i => i.id === "g").x = 6; U.touch(c.project); U.record(c.project);
  assert.deepEqual(stale(c), ["top"]); assert.deepEqual(refill(c).failed, []); U.touch(c.project); U.record(c.project);
  assert.deepEqual(stale(c), []); assert.equal(PP.outputCopper(c.doc, c.defs, {project: c.project}).state, "current"); assert.ok(Math.abs(least(c) - 2) < .001);
  // Two parts with the name: the pour near the edge keeps its copper and says why, the other is filled as ever.
  const before = JSON.stringify(WaffleCopper.regions(c.doc).filter(r => r.polygon === "top"));
  c.doc.items.push(clone(twin)); U.touch(c.project); U.record(c.project);
  assert.deepEqual(stale(c), ["top"]);
  c.doc.items.push({id: "p", kind: "track", layer: "Bottom", net: "OTHER", width: .3, points: [[11, 15], [14, 15]]}); U.touch(c.project); U.record(c.project);
  assert.deepEqual(stale(c), ["top", "far"]);
  const r = refill(c); U.touch(c.project); U.record(c.project);
  assert.deepEqual(r.failed.map(f => f.id), ["top"]); assert.match(r.failed[0].reason, /design rule could not be applied \(Edge .*unique object/);
  assert.equal(JSON.stringify(WaffleCopper.regions(c.doc).filter(r => r.polygon === "top")), before); assert.deepEqual(stale(c), ["top"]);
  assert.throws(() => films(c), /no outputs were made: a design rule could not be applied \(Edge/);
  c.doc.items = c.doc.items.filter(i => i.id !== "u1b"); U.touch(c.project); U.record(c.project);
  assert.deepEqual(refill(c).failed, []); U.touch(c.project); U.record(c.project); assert.deepEqual(stale(c), []);
  // A pour is signed with the distance the rule gives it, not with the scope: one far from every edge stays current
  // whatever the rule is measured from.
  c.doc.items.find(i => i.id === "u1").x = 24; U.touch(c.project); U.record(c.project);
  assert.deepEqual(stale(c), ["top"]); assert.equal(B.measuredCopper(R.stored(c.doc, c.project)), false);
  U.reset();
  console.log("ok - the Board Outline Clearance rule is answered or stops the pours near an edge, and no other");
}

// A rule set handed to the check need not be the board's own. The copper is current by the board's rules.
function givenRules() {
  const joint = {...tpl.find(t => t.type === "polygonConnect"), id: "joint", name: "Joint", enabled: true, priority: 5, minEntries: 4};
  const c = board([GAPS[1], joint]);
  c.doc.items.push({id: "p1", kind: "pad", layer: "Multi", net: "GND", x: 1.6, y: 10, w: 1.6, h: 1.6, drill: .8, shape: "circle", number: "1"});
  strip(c); refill(c); follow(c); assert.deepEqual(stale(c), []);
  const own = R.stored(c.doc, c.project), check = rules => R.drc(c.doc, c.defs, rules, {project: c.project}), starved = r => r.violations.filter(v => /^Starved/.test(v.detail || "")).length;
  assert.equal(starved(check(own)), 1, "the pad at the pour's edge");
  const given = check({...own, list: [rule("polygonConnect", "Local", 1, NEAR), ...own.list]});
  assert.equal(given.complete, false); assert.equal(starved(given), 0);
  assert.ok(given.notes.some(n => /^Thermal relief connections were not checked: Local .*no available geometry/.test(n)), given.notes.join(" "));
  U.reset();
  console.log("ok - a check with given rules says which one kept it from the thermal reliefs");
}
require("../support/async-suite.cjs")(async () => { savedWrong(); await pooledStamp(); await answerable(); await unanswerable(); edgeRule(); commands(); shared(); await afterwards(); givenRules(); await extensions(); await unsigned(); keptBasis(); mcp(); });
