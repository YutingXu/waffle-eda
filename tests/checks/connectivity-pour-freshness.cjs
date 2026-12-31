"use strict";
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
for (const f of ["model", "parts", "sch-objects", "hierarchy", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text",
  "vectorize", "stackup", "net-intent", "signals", "rules", "viastack", "board-shape", "undo-store",
  "component-classes", "rooms", "polygon-pour", "connectivity", "connectivity-live"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));

const A = Waffle, P = WafflePolygonPour, R = WaffleProjectRules, S = WaffleSignals, U = WaffleUndoStore, J = WaffleJournal;
const C = WaffleConnectivity, Q = WaffleDesignQueryRecord;
const clearance = book => book.list.find(rule => rule.type === "clearance" && Q.isAll(rule.scope));
const semantic = ({stats, ...result}) => ({...result, objects: stats.objects, features: stats.features});
const via = (id, x, y, net) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .8, drill: .3});

function fixture(name, prepare, fn) {
  const project = A.project(name), board = project.documents.find(doc => doc.kind === "pcb");
  const defs = new Map(), history = [], future = [];
  let revision = 0;
  U.reset();
  P.live.reset();
  P.live.setMode("manual");
  const host = {project: () => project, doc: () => board, defs: () => defs,
    revision: () => revision, derive(apply) { apply(); }};
  const previousHost = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = host;
  try {
    board.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
    board.items = [
      P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}),
      via("a", 7, 7, "GND"), via("b", 12, 7, "GND"), via("foreign", 20, 14, "FOREIGN")
    ];
    prepare(project, board);
    for (const definition of project.library) defs.set(definition.id, definition);
    WaffleFollowHost.attach(host); P.live.attach(host);
    P.apply(board, defs, {project});
    assert.ok(board.pcbDrawing.pours.some(region => region.links.length > 1));
    J.record(project);
    function check(label, airwires, journal = J) {
      const live = C.inspect(board, defs, journal);
      const full = C.inspectFull(board, defs);
      assert.equal(full.airwires.length, airwires, label + " full sweep");
      assert.deepEqual(semantic(live), semantic(full), label + " live and full connectivity");
      assert.equal(P.state(board, defs), airwires ? "stale" : "source", label + " pour freshness");
    }
    function edit(label, change, hint) {
      const before = U.mark(project);
      J.duringEdit(change);
      U.checkpoint(history, future, before, label);
      J.record(project, hint);
      revision++;
    }
    function jump(direction) {
      assert.ok(U.jump(history, future, U.mark(project), direction));
      J.touch(project);
      revision++;
    }
    check("initial fill", 0);
    fn({project, board, defs, check, edit, jump});
  } finally {
    globalThis.WaffleNavHost = previousHost;
    P.live.reset();
    U.reset();
  }
}

fixture("Inherited rule", project => R.edit(project, book => { clearance(book).gap = .2; }),
  ({project, check, edit, jump}) => {
    edit("Replace the rule book", () => R.edit(project, book => { clearance(book).gap = 1.4; }));
    check("inherited clearance edit", 1);
    jump(-1);
    check("inherited clearance undo", 0);
    jump(1);
    check("inherited clearance redo", 1);
    jump(-1);
    check("original book restored", 0);
    const book = project.rules, rule = clearance(book);
    edit("Patch the clearance rule in place", () => { rule.gap = 1.4; });
    for (const direction of [0, -1, 1]) {
      if (direction) jump(direction);
      assert.equal(project.rules, book);
      assert.equal(clearance(project.rules), rule);
      check("in-place clearance, direction " + direction, direction === -1 ? 0 : 1);
    }
  });

fixture("Signal scope", project => {
  R.edit(project, book => {
    const base = clearance(book);
    base.gap = .2;
    base.priority = 2;
    book.list.push({...base, id: "tag-clearance", name: "Tagged Clearance", priority: 1, gap: 1.4,
      scope: Q.selector("tag", "Wide"), scope2: Q.selector("all")});
  });
  S.edit(project, store => {
    store.tags.push({name: "Wide"});
    store.signals.push({id: "scoped", name: "Wide Signal", kind: "single", tags: ["Wide"],
      legs: [{nets: ["OTHER"]}]});
  });
}, ({project, check, edit, jump}) => {
  edit("Assign the signal", () => S.edit(project, store => { store.signals[0].legs[0].nets[0] = "FOREIGN"; }));
  check("signal edit", 1);
  jump(-1);
  check("signal undo", 0);
  jump(1);
  check("signal redo", 1);
  jump(-1);
  check("original signal store restored", 0);
  const store = project.signals, signal = store.signals[0];
  edit("Modify the signal in place", () => { signal.legs[0].nets[0] = "FOREIGN"; });
  for (const direction of [0, -1, 1]) {
    if (direction) jump(direction);
    assert.equal(project.signals, store);
    assert.equal(store.signals[0], signal);
    check("in-place signal, direction " + direction, direction === -1 ? 0 : 1);
  }
  signal.legs[0].nets[0] = "OTHER";
  J.touch(project);
  check("unrecorded signal edit at the same editor revision", 0);
  assert.ok(J.unrecorded(), "checking connectivity leaves the unrecorded edit alone");
});

fixture("Board rule overrides and library", (project, board) => {
  R.edit(project, book => { book.boardKeys = {[board.id]: {netCurrents: {GND: .4}}}; });
  project.library.push(A.clone(WaffleParts.catalogue.find(def => def.id === "std-r")));
  board.items.push({id: "r", kind: "part", def: "std-r", ref: "R1", x: 22, y: 22, angle: 0});
}, ({project, board, defs, check, edit, jump}) => {
  const overrides = project.rules.boardKeys[board.id].netCurrents;
  edit("Modify the board rule override", () => { overrides.GND = .8; });
  check("board-specific rule edit", 1);
  jump(-1);
  check("board-specific rule undo", 0);
  const pad = defs.get("std-r").footprint.pads[0];
  edit("Change the footprint pad", () => { pad.w += .5; });
  check("in-place library edit", 1);
  jump(-1);
  check("library undo", 0);
  jump(1);
  check("library redo", 1);
  P.live.setMode("live");
  check("automatic mode while the retained fill is stale", 1);
  edit("Publish a derived refill", () => { P.apply(board, defs, {project, derived: true}); },
    {doc: board, items: []});
  check("automatic mode with fresh copper", 0);
});

fixture("Unknown changes without an editor journal", project => R.edit(project, book => { clearance(book).gap = .2; }),
  ({project, check}) => {
    P.live.reset();
    U.reset();
    clearance(project.rules).gap = 1.4;
    check("script mutates a rule in place", 1, null);
    clearance(project.rules).gap = .2;
    check("script restores the original rule", 0, null);
  });

function scopedClearance(project, scope) {
  R.edit(project, book => {
    const base = clearance(book);
    base.gap = .2;
    base.priority = 2;
    book.list.push({...base, id: "scoped-clearance", name: "Scoped Clearance", priority: 1, gap: 1.4,
      scope, scope2: Q.selector("all")});
  });
}

function roomClassDesign(project, board, source) {
  const definition = {id: "def", name: "Class fixture", prefix: "U", footprint: {shapes: [], pads: [
    {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}
  ]}};
  project.library.push(definition);
  board.items.push({id: "anchor", kind: "part", ref: "U3", value: "", def: "def", link: "link", x: 20, y: 14,
    angle: 0, pinNets: {"1": "FOREIGN"}});
  const parameter = {ComponentClass: "Automatic Source"};
  if (source === "library") definition.parameters = parameter;
  else project.documents.find(doc => doc.kind === "schematic").items.push({
    id: "symbol", kind: "part", ref: "U3", def: "def", link: "link", x: 0, y: 0, parameters: parameter
  });
  board.rooms = [{id: "room", name: "Wide", componentClass: "Automatic Source",
    points: [[16, 10], [24, 10], [24, 18], [16, 18]]}];
  scopedClearance(project, Q.selector("componentclass", "Wide"));
}

for (const source of ["library", "schematic"]) {
  fixture("Automatic room class from " + source, (project, board) => roomClassDesign(project, board, source),
    ({project, board, defs, check, edit, jump}) => {
    const owner = source === "library" ? defs.get("def") :
      project.documents.find(doc => doc.kind === "schematic").items.find(item => item.id === "symbol");
    const regions = () => P.repourAll(board, defs, {project, reuse: false}).regions.map(region => region.data);
    const original = regions();
    edit("Remove automatic class membership", () => { owner.parameters.ComponentClass = "Other"; });
    assert.notDeepEqual(regions(), original, "the changed membership alters the physical fill");
    check(source + " automatic class edit", 1);
    jump(-1);
    assert.deepEqual(regions(), original);
    check(source + " automatic class undo", 0);
    jump(1);
    assert.notDeepEqual(regions(), original);
    check(source + " automatic class redo", 1);
  });
}

function historicalRoom(project, board) {
  roomClassDesign(project, board, "library");
  board.id = "historical-board";
  project.rules.list.forEach((rule, index) => { rule.id = "historical-rule-" + index; });
}

fixture("Reopened class-scoped copper from the old signature", historicalRoom, ({project, board, defs}) => {
  // Baseline 8f938d5 published this exact stamp both with and without the automatic member.
  const legacy = "4:a017454b3c0aec79";
  board.pcbDrawing.pourSignatures.fill = legacy;
  board.items[0].copperBasis.inputs = legacy;
  defs.get("def").parameters.ComponentClass = "Other";
  const reopened = A.validate(JSON.parse(JSON.stringify(project)));
  const saved = reopened.documents.find(doc => doc.id === board.id);
  const library = new Map(reopened.library.map(def => [def.id, def]));
  assert.equal(saved.pcbDrawing.pourSignatures.fill, legacy);
  assert.equal(P.state(saved, library), "stale", "the old stamp does not prove empty membership");
  assert.equal(C.inspectFull(saved, library).airwires.length, 1);
  assert.deepEqual(semantic(C.inspect(saved, library)), semantic(C.inspectFull(saved, library)));
  P.apply(saved, library, {project: reopened, reuse: false});
  assert.equal(P.state(saved, library), "source");
  assert.equal(C.inspectFull(saved, library).airwires.length, 0);
  assert.deepEqual(semantic(C.inspect(saved, library)), semantic(C.inspectFull(saved, library)));
});

for (const kind of ["signal", "tag"]) {
  fixture("Native-only " + kind + " scope", project => {
    scopedClearance(project, Q.selector(kind, "Native"));
    S.edit(project, store => {
      if (kind === "tag") store.tags.push({name: "Native", as: {net: null, pair: null, xsignal: null}});
      store.signals.push({id: "native", name: "Native", kind: "single", legs: [{nets: ["OTHER"]}],
        ...(kind === "tag" ? {tags: ["Native"]} : {})});
    });
  }, ({project, board, defs, check, edit, jump}) => {
    const before = WafflePCBPours.signalScope(board, project);
    edit("Change native membership", () => { project.signals.signals[0].legs[0].nets[0] = "FOREIGN"; });
    assert.deepEqual(WafflePCBPours.signalScope(board, project), before, "the legacy signal mirror stays unchanged");
    check("native " + kind + " edit", 1);
    jump(-1);
    check("native " + kind + " undo", 0);
    jump(1);
    check("native " + kind + " redo", 1);
  });
}

{
  let parentLabel, parentWire, childWire, child, wireReads = 0;
  fixture("Wire tags in a child sheet", project => {
    scopedClearance(project, Q.selector("tag", "Wide"));
    const parent = project.documents.find(doc => doc.kind === "schematic"), objects = WaffleSchObjects;
    child = A.sheet("schematic", "Child");
    project.documents.push(child);
    const symbol = objects.make("sheetsymbol", [40, -10], {name: "Child Channel", sheet: child.id,
      entries: [{id: "entry", name: "SIGNAL", side: "left", offset: 5.08, io: "input"}]});
    const endpoint = objects.entryPoint(symbol, symbol.entries[0]), start = [endpoint[0] - 12, endpoint[1]];
    parentLabel = {id: "label", kind: "netlabel", x: start[0], y: start[1], text: "OTHER"};
    parentWire = {id: "parent-wire", kind: "wire", points: [start, endpoint]};
    parent.items.push(parentLabel, symbol, parentWire);
    let points = [[0, 0], [12, 0]];
    childWire = {id: "child-wire", kind: "wire", tags: ["Wide"],
      get points() { wireReads++; return points; },
      set points(value) { points = value; }};
    child.items.push(objects.make("port", [0, 0], {text: "SIGNAL", io: "input"}), childWire);
  }, ({project, board, check, edit, jump}) => {
    const directive = () => S.directives(project).records.find(row => row.item === childWire.id);
    const initial = directive();
    assert.equal(initial.net, "OTHER");
    edit("Change an unrelated project parameter", () => { project.parameters = {Title: "Unrelated"}; });
    wireReads = 0;
    assert.equal(directive(), initial);
    assert.equal(wireReads, 0, "unchanged hierarchy inputs skip schematic wire geometry");
    function verify(label, net, airwires) {
      assert.equal(directive().net, net, label);
      const fresh = A.clone(project), detached = fresh.documents.find(doc => doc.id === board.id);
      S.attach(fresh);
      assert.equal(C.inspectFull(detached, new Map(fresh.library.map(def => [def.id, def]))).airwires.length,
        airwires, label + " detached full sweep");
      check(label, airwires);
    }
    edit("Rename the parent net", () => { parentLabel.text = "FOREIGN"; });
    verify("parent rename", "FOREIGN", 1);
    jump(-1);
    verify("parent rename undo", "OTHER", 0);
    jump(1);
    verify("parent rename redo", "FOREIGN", 1);
    jump(-1);
    edit("Rewire both sheets and rename the parent net", () => {
      const [start, end] = parentWire.points;
      parentWire.points = [start, [start[0] + 6, start[1] + 1], end];
      parentLabel.text = "FOREIGN";
      childWire.points = [[0, 0], [6, 1], [12, 0]];
    });
    verify("parent and child rewired", "FOREIGN", 1);
    jump(-1);
    verify("rewire undo", "OTHER", 0);
    jump(1);
    verify("rewire redo", "FOREIGN", 1);
  });
}

{
  let visits = 0;
  fixture("Unchanged pour inputs", (project, board) => {
    R.edit(project, book => { clearance(book).gap = .2; });
    for (let i = 0; i < 256; i++) {
      const points = [[1, 35 + i], [2, 35 + i]];
      board.items.push({id: "track-" + i, kind: "track", width: .2, layer: "Top",
        get points() { visits++; return points; }});
    }
  }, ({project, board, defs, check, edit}) => {
    edit("Create component browsing metadata", () => { project.componentFamilies = []; });
    visits = 0;
    assert.equal(C.inspect(board, defs, J).airwires.length, 0);
    assert.equal(visits, 0, "the unchanged edit skips all copper geometry reads");
    check("component browsing metadata", 0);
    edit("Change clearance", () => { clearance(project.rules).gap = 1.4; });
    visits = 0;
    assert.equal(C.inspect(board, defs, J).airwires.length, 1);
    assert.ok(visits >= 256, "a changed pour input needs to read copper geometry");
  });
}

// A pass over a board whose islands read nothing new since the last pass published (a second reader of the
// same board: the ratsnest and the short check) takes that result; one read differently, or after an edit or a
// refill, assembles the islands again and equals the full sweep.
fixture("Unchanged board read twice", () => {}, ({project, board, defs, edit}) => {
  const L = WaffleConnectivityLive, pass = options => { const w = L.stages(board, defs, J, undefined, options); let s = w.next(); while (!s.done) s = w.next(); return s.value; };
  const full = () => semantic(C.inspectFull(board, defs)), a = pass({project});
  assert.equal(pass({project}), a, "a second reader of the same board takes the published result");
  assert.deepEqual(semantic(a), full());
  const plain = pass(undefined);
  assert.notEqual(plain, a, "read without the project, the islands are assembled again");
  assert.notEqual(pass({project}), a, "and again with it");
  const b = pass({project});
  edit("Move a via", () => { board.items.find(i => i.id === "b").x += 3; });
  const c = pass({project});
  assert.notEqual(c, b);
  assert.deepEqual(semantic(c), full(), "after an edit");
  edit("Refill", () => { P.apply(board, defs, {project}); });
  const d = pass({project});
  assert.notEqual(d, c);
  assert.deepEqual(semantic(d), full(), "after a refill");
  assert.equal(pass({project}), d);
  // The board's objects replaced whole by a list of the same length (a draft or revision put back), at the same
  // journal sequence: read again, not taken from the published result.
  const copy = board.items.map(i => i.id === "b" ? {...i, x: i.x - 3} : i);
  board.items = copy;
  const e = pass({project});
  assert.notEqual(e, d, "a list replaced whole is read again");
  assert.deepEqual(semantic(e), full(), "after the list was replaced");
});

// The pours' contact state comes to current with nothing edited (the rule-scope module a pour's rules need loads):
// a pass made before it is not served after it. Then seeded moves, refills, undo, redo and that module coming and
// going, each answer of two readers on the shared cache and one on its own against a full sweep.
{
  const app = require("../support/app-source-paths.cjs").appFile;
  for (const f of ["rule-scope-demand", "design-query-parser", "design-query-index", "design-query-geometry", "design-query-context", "design-query"]) { try { require(app(f + ".js")); } catch { /* optional parts */ } }
  const DQ = globalThis.WaffleDesignQuery, L = WaffleConnectivityLive, lazy = globalThis.WaffleLazy, host0 = globalThis.WaffleNavHost;
  assert.ok(DQ, "the design query module");
  globalThis.WaffleLazy = {need: () => new Promise(() => {})};
  const tagged = project => {
    R.edit(project, book => { const base = clearance(book); base.priority = 2; book.list.push({...base, id: "tag", name: "Tagged", priority: 1, gap: .3, scope: Q.selector("tag", "Wide"), scope2: Q.selector("all")}); });
    S.edit(project, store => { store.tags.push({name: "Wide"}); store.signals.push({id: "w", name: "W", kind: "single", tags: ["Wide"], legs: [{nets: ["OTHER"]}]}); });
  };
  const loaded = on => { if (on) { globalThis.WaffleDesignQuery = DQ; WaffleKernelHost.provide("designQuery", DQ); } else { delete globalThis.WaffleDesignQuery; WaffleKernelHost.provide("designQuery", null); } };
  try {
    const project = A.project("Pending"), board = project.documents.find(d => d.kind === "pcb"), defs = new Map();
    U.reset(); P.live.reset(); P.live.setMode("manual");
    globalThis.WaffleNavHost = {project: () => project, doc: () => board, defs: () => defs, revision: () => 0, derive(f) { f(); }};
    board.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
    board.items = [P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}), via("a", 7, 7, "GND"), via("b", 12, 7, "GND")];
    tagged(project);
    WaffleFollowHost.attach(globalThis.WaffleNavHost); P.live.attach(globalThis.WaffleNavHost);
    P.apply(board, defs, {project});
    J.record(project);
    loaded(false);
    const pass = () => { const w = L.stages(board, defs, J, undefined, {project}); let s = w.next(); while (!s.done) s = w.next(); return s.value; };
    const a = pass();
    assert.equal(a.airwires.length, C.inspectFull(board, defs, {project}).airwires.length, "while the module loads, as a full sweep");
    loaded(true);
    assert.equal(P.inspectCopper(board, defs, {project}).state, "current");
    const b = pass();
    assert.notEqual(b, a, "the module loaded: the contacts are read again");
    assert.deepEqual(semantic(b), semantic(C.inspectFull(board, defs, {project})));
    assert.equal(pass(), b, "and the next pass takes that result");
  } finally { P.live.reset(); U.reset(); }
  let served = 0, kept = 0;
  for (let seed = 1; seed <= 6; seed++) {
    let t = seed; const r = () => { t = t + 0x6D2B79F5 | 0; let x = Math.imul(t ^ t >>> 15, 1 | t); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; }, pick = l => l[Math.floor(r() * l.length)];
    const project = A.project("Arrival " + seed), board = project.documents.find(d => d.kind === "pcb"), defs = new Map(), history = [], future = [];
    let revision = 0;
    U.reset(); P.live.reset(); P.live.setMode("manual");
    const host = {project: () => project, doc: () => board, defs: () => defs, revision: () => revision, derive(f) { f(); }};
    globalThis.WaffleNavHost = host;
    board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
    board.items = [P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}),
      P.make([[32, 1], [58, 1], [58, 38], [32, 38]], {id: "fill2", net: "VCC", layer: "Bottom", removeDeadCopper: r() < .5})];
    for (let k = 0; k < 12; k++) board.items.push(via("v" + k, 2 + r() * 56, 2 + r() * 36, pick(["GND", "GND", "VCC", "SIG"])));
    tagged(project);
    WaffleFollowHost.attach(host); P.live.attach(host);
    loaded(true); P.apply(board, defs, {project}); J.record(project);
    const edit = (change) => { const before = U.mark(project); J.duringEdit(change); U.checkpoint(history, future, before, "edit"); J.record(project); revision++; };
    const own = new WeakMap(), last = new Map();
    try {
      for (let step = 0; step < 30; step++) {
        const op = pick(["move", "move", "refill", "undo", "redo", "module", "module", "none"]);
        if (op === "move") { const v = pick(board.items.filter(i => i.kind === "via")); edit(() => { v.x = Math.min(58, Math.max(2, v.x + (r() - .5) * 8)); }); }
        else if (op === "refill") { const was = !!globalThis.WaffleDesignQuery; loaded(true); edit(() => P.apply(board, defs, {project})); loaded(was); }
        else if (op === "undo" || op === "redo") { if (U.jump(history, future, U.mark(project), op === "undo" ? -1 : 1)) { J.touch(project); revision++; } }
        else if (op === "module") loaded(!globalThis.WaffleDesignQuery);
        for (const cache of [undefined, undefined, own]) {
          const w = L.stages(board, defs, J, cache, {project}); let s = w.next(); while (!s.done) s = w.next();
          if (last.get(cache) === s.value) kept++;
          last.set(cache, s.value); served++;
          assert.deepEqual(semantic(s.value), semantic(C.inspectFull(board, defs, {project})), "seed " + seed + " step " + step + " (" + op + ")");
        }
      }
    } finally { P.live.reset(); U.reset(); }
  }
  assert.ok(kept > 0, "some passes take the published result");
  globalThis.WaffleLazy = lazy; globalThis.WaffleNavHost = host0; loaded(true);
  console.log("ok - the pours' contacts read again when their state comes to current with nothing edited; " + served + " answers equal a full sweep (" + kept + " the published result)");
}

// Kept islands on a board whose pours join copper: the contact-only islands are kept (the base) and the pours'
// contacts laid over them while the pours are current. Seeded edits (moves of vias and tracks, which leave the
// pours stale: the stale -> current -> stale alternation of every edit), refills, pour reshapes, net changes,
// removal and addition, Repour All, undo, redo, the board's objects replaced whole, a rule module coming and going,
// passes cut short. After every step each answer of three readers equals a full sweep, the base of the shared cache
// equals a contact-only full sweep (the overlay never reaches it), and most passes are answered from kept islands
// in both states.
{
  const L = WaffleConnectivityLive, DQ = globalThis.WaffleDesignQuery, lazy = globalThis.WaffleLazy, host0 = globalThis.WaffleNavHost, real = globalThis.WafflePolygonPour;
  globalThis.WaffleLazy = {need: () => new Promise(() => {})};
  const loaded = on => { if (on) { globalThis.WaffleDesignQuery = DQ; WaffleKernelHost.provide("designQuery", DQ); } else { delete globalThis.WaffleDesignQuery; WaffleKernelHost.provide("designQuery", null); } };
  // (a full sweep without the pours' contacts: what the kept base must be)
  const contactOnly = (doc, defs, options) => { globalThis.WafflePolygonPour = new Proxy({}, {get: (_, k) => k === "contactRegions" ? () => [] : real[k]}); try { return C.inspectFull(doc, defs, options); } finally { globalThis.WafflePolygonPour = real; } };
  const steps = +(process.env.STEPS || 40), seeds = 3 + +(process.env.SEEDS || 0);
  let answered = 0, overlaid = 0, states = {current: 0, other: 0};
  const passes = {whole: 0, kept: 0, same: 0};
  for (let seed = 1; seed <= seeds; seed++) {
    let t = seed * 7919; const r = () => { t = t + 0x6D2B79F5 | 0; let x = Math.imul(t ^ t >>> 15, 1 | t); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; }, pick = l => l[Math.floor(r() * l.length)];
    const project = A.project("Kept pours " + seed), defs = new Map(), history = [], future = [];
    let board = project.documents.find(d => d.kind === "pcb"), revision = 0;
    U.reset(); P.live.reset(); P.live.setMode("manual");
    const host = {project: () => project, doc: () => board, defs: () => defs, revision: () => revision, derive(f) { f(); }};
    globalThis.WaffleNavHost = host;
    board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
    board.items = [P.make([[1, 1], [30, 1], [30, 30], [1, 30]], {id: "fill", net: "GND", layer: "Top", removeDeadCopper: false}),
      P.make([[32, 1], [58, 1], [58, 38], [32, 38]], {id: "fill2", net: "VCC", layer: "Bottom", removeDeadCopper: r() < .5}),
      P.make([[2, 32], [28, 32], [28, 38], [2, 38]], {id: "fill3", net: "GND", layer: "Bottom", removeDeadCopper: false})];
    const NETS = ["GND", "GND", "GND", "VCC", "VCC", "SIG", ""];
    board.items.push(via("ga", 7, 7, "GND"), via("gb", 12, 7, "GND"), via("gc", 20, 20, "GND"), via("va", 40, 10, "VCC"), via("vb", 50, 30, "VCC"), via("gd", 10, 35, "GND"));
    for (let k = 0; k < 18; k++) board.items.push(via("v" + k, 2 + r() * 56, 2 + r() * 36, pick(NETS)));
    for (let k = 0; k < 8; k++) { const x = 2 + r() * 50, y = 2 + r() * 34; board.items.push({id: "t" + k, kind: "track", net: pick(NETS), layer: pick(["Top", "Bottom"]), width: .3, points: [[x, y], [x + 2 + r() * 8, y + (r() - .5) * 5]]}); }
    R.edit(project, book => { const base = clearance(book); base.priority = 2; book.list.push({...base, id: "tag", name: "Tagged", priority: 1, gap: .3, scope: Q.selector("tag", "Wide"), scope2: Q.selector("all")}); });
    S.edit(project, store => { store.tags.push({name: "Wide"}); store.signals.push({id: "w", name: "W", kind: "single", tags: ["Wide"], legs: [{nets: ["OTHER"]}]}); });
    WaffleFollowHost.attach(host); P.live.attach(host);
    loaded(true); P.apply(board, defs, {project}); J.record(project);
    assert.ok(board.pcbDrawing.pours.some(x => x.links?.length > 1), "a pour joins copper");
    const edit = change => { const before = U.mark(project); J.duringEdit(change); U.checkpoint(history, future, before, "edit"); J.record(project); revision++; };
    const refill = () => { const was = !!globalThis.WaffleDesignQuery; loaded(true); const stale = P.inspectCopper(board, defs, {project}).stale.slice(); if (stale.length) edit(() => P.apply(board, defs, {project, only: stale, derived: true})); loaded(was); };
    const pours = () => board.items.filter(i => i.kind === "polygon");
    const ops = [
      ["move via", () => { const v = pick(board.items.filter(i => i.kind === "via")); edit(() => { v.x = Math.min(58, Math.max(2, v.x + (r() - .5) * 8)); v.y = Math.min(38, Math.max(2, v.y + (r() - .5) * 6)); }); }],
      ["move track", () => { const x = pick(board.items.filter(i => i.kind === "track")); const dx = (r() - .5) * 6; edit(() => { x.points = x.points.map(q => [q[0] + dx, q[1]]); }); }],
      ["via net", () => { const v = pick(board.items.filter(i => i.kind === "via")); edit(() => { v.net = pick(NETS); }); }],
      // (the strokes of an imported hatched pour join and short, and are no islands to route)
      ["a track is a pour's stroke, or no longer", () => { const x = pick(board.items.filter(i => i.kind === "track")); edit(() => { if (x.sourcePour) delete x.sourcePour; else x.sourcePour = "hatch"; if (r() < .3) x.net = pick([...NETS, "STROKES"]); }); if (r() < .5) refill(); }],
      ["refill", refill], ["refill", refill], ["refill", refill],
      ["pour reshape", () => { const p = pick(pours()); const x0 = 1 + r() * 20, y0 = 1 + r() * 20; edit(() => { p.points = [[x0, y0], [x0 + 10 + r() * 30, y0], [x0 + 10 + r() * 30, y0 + 8 + r() * 15], [x0, y0 + 8 + r() * 15]]; }); if (r() < .7) refill(); }],
      ["pour net", () => { const p = pick(pours()); edit(() => { p.net = pick(["GND", "VCC", "SIG"]); }); if (r() < .7) refill(); }],
      ["pour removed", () => { const p = pours().length > 1 ? pick(pours()) : null; if (!p) return; edit(() => { board.items.splice(board.items.indexOf(p), 1); }); if (r() < .7) refill(); }],
      ["pour added", () => { const x0 = 2 + r() * 40, y0 = 2 + r() * 25; const p = P.make([[x0, y0], [x0 + 6 + r() * 12, y0], [x0 + 6 + r() * 12, y0 + 5 + r() * 8], [x0, y0 + 5 + r() * 8]], {id: "p" + Math.floor(r() * 1e9), net: pick(["GND", "VCC"]), layer: pick(["Top", "Bottom"]), removeDeadCopper: false}); edit(() => { board.items.push(p); }); if (r() < .7) refill(); }],
      ["repour all", () => { const was = !!globalThis.WaffleDesignQuery; loaded(true); edit(() => P.apply(board, defs, {project})); loaded(was); }],
      ["undo", () => { if (U.jump(history, future, U.mark(project), -1)) { J.touch(project); revision++; board = project.documents.find(d => d.kind === "pcb"); } }],
      ["redo", () => { if (U.jump(history, future, U.mark(project), 1)) { J.touch(project); revision++; board = project.documents.find(d => d.kind === "pcb"); } }],
      ["objects replaced whole", () => { board.items = board.items.map(i => i.kind === "via" && r() < .3 ? {...i, x: Math.min(58, i.x + .5)} : i); }],
      ["module", () => loaded(!globalThis.WaffleDesignQuery)],
      ["cut short", () => { const w = L.stages(board, defs, J, undefined, {project}); for (let k = Math.floor(r() * 4); k > 0; k--) if (w.next().done) break; w.return(); }]
    ];
    const own = new WeakMap();
    try {
      for (let step = 0; step < steps; step++) {
        const [name, op] = pick(ops);
        op();
        const where = "seed " + seed + " step " + step + " (" + name + ")", full = C.inspectFull(board, defs, {project});
        for (const cache of [undefined, undefined, own]) {
          const w = L.stages(board, defs, J, cache, {project}); let s = w.next(); while (!s.done) s = w.next();
          assert.deepEqual(semantic(s.value), semantic(full), where + ": the answer equals a full sweep");
          answered++;
        }
        const k = L.kept(board);
        if (k?.base) assert.deepEqual(semantic(k.base), semantic(contactOnly(board, defs, {project})), where + ": the kept base equals a contact-only full sweep");
        if (k?.base && k.result !== k.base) overlaid++;
        states[P.inspectCopper(board, defs, {project}).state === "current" ? "current" : "other"]++;
      }
      for (const cache of [board, null]) { const k = cache && L.kept(board); if (k) for (const x of Object.keys(passes)) passes[x] += k.passes[x] || 0; }
    } finally { P.live.reset(); U.reset(); }
  }
  globalThis.WaffleLazy = lazy; globalThis.WaffleNavHost = host0; loaded(true);
  assert.ok(states.current > 10 && states.other > 10, "both pour states: " + JSON.stringify(states));
  assert.ok(passes.kept + passes.same > passes.whole, "passes answered from kept islands: " + JSON.stringify(passes));
  assert.ok(overlaid > 10, "results with the pours' contacts laid over the kept islands: " + overlaid);
  console.log("ok - kept islands under the pours' contacts: " + answered + " answers equal a full sweep, the base a contact-only sweep (" + JSON.stringify(states) + " steps, " + overlaid + " overlaid, passes " + JSON.stringify(passes) + ")");
}

console.log("PASS pour connectivity through rule, signal, room membership and hierarchy edits, undo and redo");
