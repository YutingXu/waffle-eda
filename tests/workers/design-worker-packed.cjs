"use strict";
// The design worker's boards held packed (app/kernel/model/packed-board.js) against the same worker holding
// plain rows: every Query, Find, comparison, creepage and navigator answer is the same, over seeded edits,
// undo and redo, streams dropped partway, a history that forgets, and a worker started afresh. Every row is
// guarded (tests/support/packed-mirror.cjs), so a whole-row expression on one fails here. The census board
// (tests/support/census-board.cjs) has the rows that readers treat apart: every request is asked of it, each
// after an edit of another row, once with every row in a table and once with the rare shapes loose, as shipped.
// Node: node tests/workers/design-worker-packed.cjs [--quick]
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), util = require("node:util"), vm = require("node:vm");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");
const oracle = require("../support/pour-oracle.cjs"), scoped = require("../checks/support/scope-board.cjs");
const {worker} = require("../support/packed-mirror.cjs"), {census} = require("../support/census-board.cjs"), {appFile} = require("../support/app-source-paths.cjs");
require(appFile("design-worker-client.js"));
const quick = process.argv.includes("--quick");
const KINDS = "object part component resistor track arc via pad hole net polygon region fill label graphic keepout room signal".split(" ");
const FIELDS = ("value power width length x y diameter height clearance holeDiameter rotation pinCount locked plated fitted dnp teardrop paired hasNet signalLayer innerLayer " +
  "outerLayer multilayer smd throughHole inPolygon sheet layer signal net component pin kind name text comment description designator footprint side polarity pin.number " +
  "signal.name net.name layer.name sheet.name component.designator packageClass").split(" ");

// Every operation of the worker, over one board.
function requests(project, board, all) {
  const net = board.items.find(i => i.net)?.net || "GND", ref = board.items.find(i => i.kind === "part")?.ref, documentId = board.id;
  const sheet = project.documents.find(d => d.kind === "schematic")?.id, out = [];
  const query = q => out.push(["query-search", {query: q, documentId, limit: 100, fields: FIELDS}]);
  const relations = ['object in net "' + net + '"', 'object in class "Power"', "object on layer Top", 'object on layer "Inner 1"', "via near " + ref + " within 5 mm",
    "object near " + ref + " within 5 mm", 'track where width < 0.3 mm and in net "' + net + '"', 'object in component "' + ref + '"', 'object in pair "DP"', 'object in room "A"',
    "net where length > 1 mm", "object where width > rule(MinWidth)", "part where value <= " + ref + ".value * 2", "track where length > 2 mm"];
  for (const k of all ? KINDS : ["object", "part", "net"]) query(k);
  if (all) for (const f of FIELDS) { query("object where " + f + " < 1000"); query("object where " + f + ' != "a"'); query("part where " + f + ' like "*1*"'); }
  for (const q of all ? relations : relations.slice(-6)) query(q);
  // A field no row declares lists the fields the rows carry (query-service.js unknownFields).
  out.push(["query-search", {query: "object", documentId, limit: 5, fields: ["noSuchField", "pinNets", "points"]}]);
  out.push(["query-selection", {query: "part", documentId}], ["query-selection", {query: "net", documentId}]);
  if (all) {
    out.push(["query-warm", {documentId}], ["query-saved", {}], ["query-fields", {kind: "part", prefix: ""}]);
    for (const q of ['object in net "' + net + '"', 'track where width < 0.0001 mm and layer = "Nope"']) out.push(["query-lint", {query: q, documentId}]);
  }
  for (const options of [{query: "R", scope: "project"}, {query: "1", scope: "doc", docId: board.id}]) {
    out.push(["find-search", {key: JSON.stringify(options), options}]);
    out.push(["find-replace", {key: JSON.stringify(options), options, replacement: "Z", all: true}]);
  }
  out.push(["eco-compare", {boardId: board.id}], ["pcb-creepage-evidence", {docId: board.id, locale: "en"}], ["schematic-navigator", {}],
    ["schematic-nets", {docId: sheet}], ["schematic-wires", {docId: sheet}], ["schematic-connections", {}], ["schematic-live", {check: true}],
    ["schematic-insights", {docId: sheet, locale: "en", options: {}}]);
  return out;
}
const text = m => util.inspect([m.result, m.error, m.name], {depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: Infinity, compact: true});
// The first difference of two answers, short enough to read.
function same(a, b, label) {
  if (a === b) return;
  let k = 0;
  while (a[k] === b[k]) k++;
  assert.fail(label + ":\n  packed …" + a.slice(Math.max(0, k - 120), k + 120) + "\n  plain  …" + b.slice(Math.max(0, k - 120), k + 120));
}
const mirrored = side => { const doc = side.G.WaffleJournal.root().documents.find(d => d.kind === "pcb"), P = side.G.WafflePackedBoard;
  return structuredClone(doc.items.map(row => P.plain(row))); };

function pair(options) {
  const packed = worker(options), plain = worker({...options, plain: true}), both = [packed, plain];
  const seen = {answers: 0, failed: new Set(), found: new Map()};
  return {packed, plain, seen,
    async each(fn) { for (const w of both) await fn(w); assert.deepEqual(packed.errors, plain.errors); },
    async check(project, board, all, label) {
      const held = mirrored(packed);
      assert.deepStrictEqual(held, structuredClone(board.items), label + ": every row reads back");
      held.forEach((row, k) => assert.deepEqual(Object.keys(row), Object.keys(board.items[k]), label + ": in its key order"));
      for (const [operation, args] of requests(project, board, all)) {
        const [a, b] = [await packed.ask(operation, args), await plain.ask(operation, args)];
        if (b.error) seen.failed.add(operation + ": " + b.error);
        same(text(a), text(b), label + ": " + operation + " " + JSON.stringify(args).slice(0, 200));
        seen.answers++;
        // What each request finds at some point: two empty answers agree whatever the rows hold.
        const {result} = b, found = result && !result.error && (result.count ?? result.ids?.length ?? result.changes?.length ?? result.findings?.length ?? 1), key = operation + " " + (args.query ?? JSON.stringify(args.options ?? ""));
        seen.found.set(key, Math.max(found || 0, seen.found.get(key) || 0));
      }
    }};
}

// Seeded edits of a board's items, as a stream sends them, and their undo and redo.
function editor(board, r) {
  const past = [], ahead = [], byId = () => new Map(board.items.map(i => [i.id, i])), one = list => list[Math.floor(r() * list.length)];
  let n = 0;
  const sent = (was, now) => {
    const before = new Map(was.map(i => [i.id, i])), after = new Map(now.map(i => [i.id, i]));
    return {changes: [...was.filter(i => !after.has(i.id)).map(i => [i.id, null]), ...now.filter(i => before.has(i.id) && before.get(i.id) !== i).map(i => [i.id, i])],
      append: now.filter(i => !before.has(i.id))};
  };
  const change = {
    move: i => i.points ? {...i, points: i.points.map(([x, y]) => [x + .25, y - r()])} : {...i, x: i.x + r(), y: i.y - .5},
    field: i => ({...i, net: "N" + Math.floor(r() * 20), locked: r() < .5}),
    without: i => { const {net, value, ...rest} = i; return rest; },
    order: i => Object.fromEntries(Object.entries(i).reverse()),
    points: i => i.points ? {...i, points: [...i.points, [r() * 50, r() * 30]]} : {...i, angle: -0},
    odd: i => ({...i, note: null, parameters: {["P" + n++]: "v"}, width: 1 / 3})
  };
  const actions = {
    edit() { const ids = new Set(Array.from({length: 1 + Math.floor(r() * 6)}, () => one(board.items).id)), how = change[one(Object.keys(change))]; return board.items.map(i => ids.has(i.id) ? how(i) : i); },
    rename() { return board.items.map(i => i.ref && r() < .5 ? {...i, ref: i.ref + "9"} : i); },
    remove() { const gone = one(board.items).id; return board.items.filter(i => i.id !== gone); },
    append() { return [...board.items, ...Array.from({length: 1 + Math.floor(r() * 90)}, () => ({...structuredClone(one(board.items)), id: "new" + ++n}))]; }
  };
  // The mirror appends what comes back, so the board's order follows it.
  function to(now) {
    const s = sent(board.items, now), after = new Map(now.map(i => [i.id, i])), had = byId();
    board.items = [...board.items.filter(i => after.has(i.id)).map(i => after.get(i.id)), ...now.filter(i => !had.has(i.id))];
    return s;
  }
  return {
    step() {
      const roll = r();
      if (roll < .2 && past.length) { ahead.push(board.items); return to(past.pop()); }
      if (roll < .3 && ahead.length) { past.push(board.items); return to(ahead.pop()); }
      // Renamed first, while each part is one of the schematic's: the comparison has something to find.
      const next = past.length || ahead.length ? one(["edit", "edit", "edit", "remove", "append"]) : "rename";
      ahead.length = 0; past.push(board.items);
      return to(actions[next]());
    },
    // An edit that never lands.
    dropped() { return sent(board.items, actions.edit()); }
  };
}

function project(name) {
  if (name === "scopes") {
    const {project: p, doc} = scoped.board(scoped.rng(1), scoped.narrow());
    WaffleSignals.applyClasses(p, doc, {netClasses: doc.rules.netClasses});
    return p;
  }
  if (name === "example") return WaffleParts.example();
  const file = path.join(__dirname, "../fixtures", name);
  return oracle.load([{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(file))}]).project;
}

// What the worker keeps from one request to the next that follows a row through its edits: each answer after
// an edit in place is a worker's that never held the row as it was, and not the one before.
async function caches() {
  const scopes = structuredClone(project("scopes")), board = scopes.documents[0], add = (...items) => board.items.push(...items);
  const defs = new Map(scopes.library.map(d => [d.id, d])), resistor = (ref, x, nets) => ({id: ref, kind: "part", def: "std-r", ref, x, y: 60, angle: 0, value: "1k", pinNets: {"1": nets[0], "2": nets[1]}});
  const [a, b] = [resistor("R901", 0, ["A901", "LEN"]), resistor("R902", 20, ["LEN", "B902"])], pin = (part, n) => Waffle.pins(part, defs.get(part.def), "pcb").find(q => String(q.number) === n).at;
  const from = pin(a, "2"), to = pin(b, "1");
  add(a, b, {id: "len", kind: "track", net: "LEN", layer: "Top", width: .2, points: [from, to]}, {id: "far", kind: "via", net: "N1", layer: "Multi", x: 500, y: 500, diameter: .6, drill: .3});
  const query = (q, fields = []) => ["query-search", {query: q, documentId: board.id, limit: 100, fields}], find = {query: "4.7k", scope: "project"}, example = project("example");
  const kept = [
    ["the grid and projections of a nearby search", query("via near R901 within 5 mm"), "far", {x: 1, y: 61}],
    ["the names an anchor goes by", query("part near R901 within 1 mm"), "R902", {ref: "R901"}],
    ["a path's own length", query("track where length > 40 mm"), "len", {points: [from, [10, 90], to]}],
    ["a net's routed length", query('net where name = "LEN"', ["length"]), "len", {points: [from, [10, 90], to]}],
    ["net class membership", query('via in class "Power"'), "far", {net: "N3"}],
    ["net names read for their voltage", ["pcb-creepage-evidence", {docId: board.id, locale: "en"}], "len", {net: "48V"}],
    ["the navigator's rows", ["schematic-navigator", {}], "R901", {ref: "R999"}],
    ["the text searched", ["find-search", {key: "k", options: find}], "R901", {value: "4.7k"}],
    ["the board side of a comparison", ["eco-compare", {boardId: example.documents.find(d => d.kind === "pcb").id}], "b-R1", {ref: "R998"}, example]
  ];
  for (const [name, request, id, change, p = scopes] of kept) {
    const warm = worker(), cold = worker(), k = p.documents.findIndex(d => d.kind === "pcb"), board = p.documents[k], at = board.items.findIndex(i => i.id === id);
    await warm.open(p);
    // Two workers count their generations apart, and a kept answer visits no rows.
    const plain = s => s.replace(/(generation|snapshotId|seq|revision|visited): \d+/g, "$1"), before = plain(text(await warm.ask(...request)));
    assert.equal(plain(text(await warm.ask(...request))), before);
    const edited = {...p, documents: p.documents.with(k, {...board, items: board.items.with(at, {...board.items[at], ...change})})};
    await warm.edit(k, [[id, edited.documents[k].items[at]]]);
    await cold.open(edited);
    const after = plain(text(await warm.ask(...request)));
    same(after, plain(text(await cold.ask(...request))), name + ", after an edit");
    assert.notEqual(after, before, name + ": the edit shows");
  }
  console.log("  " + kept.length + " kept answers follow an edit in place");
}

// What a request reads of the packed rows, counted: the points copied, the rows made whole, and that a nearby
// search, which reads every row whole once, keeps no copy.
async function work() {
  const p = structuredClone(project("scopes")), board = p.documents[0], W = worker();
  // Copper in convex pieces, each naming its object.
  board.items.push({id: "custom", kind: "pad", number: "1", net: "N1", layer: "Top", x: 1, y: 1, w: 3, h: 3, shape: "custom", poly: [[-1, -1], [1, -1], [1, 1], [0, 0], [-1, 1]]});
  // An arc of 90 chords, its points checked against its circle.
  board.items.push({id: "arc", kind: "track", net: "N1", layer: "Top", width: .2, arc: {kind: "arc", c: [0, 0], r: 10, start: 0, end: 90, ccw: true},
    points: Array.from({length: 91}, (_, k) => [10 * Math.cos(k * Math.PI / 180), -10 * Math.sin(k * Math.PI / 180)])});
  await W.open(p);
  const seen = W.G.__seen = {points: 0, whole: []}, tracks = board.items.filter(i => i.kind === "track");
  vm.runInContext(`{
    const {plain} = WafflePackedBoard, row = WaffleJournal.root().documents[0].items.find(i => i.points), fields = Object.getPrototypeOf(row), points = Object.getOwnPropertyDescriptor(fields, "points");
    Object.defineProperty(fields, "points", {...points, get() { const out = points.get.call(this); __seen.points += out?.length ?? 0; return out; }});
    globalThis.WafflePackedBoard = {...WafflePackedBoard, plain(row) { const out = plain(row); if (out !== row) __seen.whole.push(new WeakRef(out)); return out; }};
  }`, W.G);
  const ask = async query => { seen.points = 0; seen.whole.length = 0; assert.equal((await W.ask("query-search", {query, documentId: board.id, limit: 1, fields: []})).result?.status, "complete", query); };
  await ask("track where length > 2 mm");
  const held = tracks.reduce((n, t) => n + t.points.length, 0);
  assert.ok(seen.points <= held + 2 && !seen.whole.length, "a length copies a path's points once: " + seen.points + " for " + held);
  await ask('object in net "N3"');
  assert.ok(seen.points <= 2 && !seen.whole.length);
  await ask("via near R1 within 5 mm");
  assert.equal(seen.whole.length, board.items.length, "a nearby search makes each row whole once");
  await W.settle();
  gc();
  assert.equal(seen.whole.filter(ref => ref.deref()).length, 0, "and lets every copy go");
  seen.points = 0;
  await W.ask("query-search", {query: "net", documentId: board.id, limit: 100, fields: ["length"]});
  assert.ok(seen.points && seen.points <= 3 * held, "every net's length copies a path's points a few times: " + seen.points + " for " + held);
}

// The rows a history step holds, replaced or removed, are let go with the step.
async function letGo() {
  const p = structuredClone(project("scopes")), {items} = p.documents[0], W = worker({historyLimit: 40});
  await W.open(p);
  const rows = () => W.boards.at(-1).bytes().rows;
  for (let k = 0; k < 60; k++) await W.edit(0, [[items[0].id, {...items[0], x: k}]]);
  assert.equal(rows(), items.length + 40, "replaced");
  for (const {id} of items.slice(-50)) await W.edit(0, [[id, null]]);
  assert.equal(rows(), items.length - 50 + 40, "removed");
}

async function everyKind() {
  const {project: any, board: one} = census(), known = new Set(requests(any, one, true).map(([operation]) => operation));
  for (const file of ["design-worker.js", "design-worker-modules.js", "design-query-worker.js", "find-worker.js", "schematic-worker.js"]) for (const [, name] of fs.readFileSync(appFile(file), "utf8").matchAll(/"((?:eco|pcb|find|query|schematic)-[a-z-]+)"/g))
    assert.ok(known.has(name), "requests() asks no " + name);
  for (const many of [1, "undefined"]) {
    const {project: p, board} = census(), index = p.documents.indexOf(board), asked = requests(p, board, true), W = pair({many}), r = scoped.rng(3);
    asked.push(...["STACK", "WIDE", "SIG"].map(net => ["query-search", {query: 'net where name = "' + net + '"', documentId: board.id, limit: 9, fields: ["length"]}]));
    await W.each(w => w.open(p));
    const length = async net => { const {result} = await W.packed.ask(...asked.find(([, a]) => a.query?.includes('"' + net + '"') && a.fields?.length === 1)); return result.rows[0].fields.length?.magnitude ?? null; };
    assert.equal(await length("STACK"), null, "a land no wider than its hole joins nothing beside the hole"); assert.ok(await length("WIDE") > 0);
    // A path of one point has no length, which is not a length of 0.
    const {result: short} = await W.packed.ask("query-search", {query: "track where length < 100 mm", documentId: board.id, limit: 200, fields: []}), found = JSON.stringify(short.rows), points = n => board.items.filter(i => i.kind === "track" && i.points.length === n && !i.arc);
    assert.ok(found.includes('"' + points(2)[0].id + '"') && points(1).length && points(1).every(i => !found.includes('"' + i.id + '"')));
    // As many edits as rows at the least, so each row is replaced, and read again, once.
    for (let k = 0; k < Math.max(asked.length, board.items.length); k++) {
      const at = k * 5 % board.items.length, row = board.items[at], [operation, args] = asked[k % asked.length];
      board.items[at] = row.points ? {...row, points: row.points.map(([x, y]) => [x + .25, y])} : k % 3 ? {...row, x: row.x + r()} : {...row, locked: !row.locked};
      await W.each(w => w.edit(index, [[row.id, board.items[at]]]));
      const [a, b] = [await W.packed.ask(operation, args), await W.plain.ask(operation, args)];
      same(text(a), text(b), "census board, " + operation + " " + JSON.stringify(args).slice(0, 200) + " after an edit of " + row.id);
    }
    await W.check(p, board, true, "census board, at the end");
    const {tables, loose} = W.packed.boards.at(-1).bytes();
    assert.throws(() => W.packed.boards.at(-1).add({id: "s", [Symbol("source")]: 1}), /symbol key/, "the guard refuses what the board would not keep");
    assert.ok(many === 1 ? tables > 100 && loose < 100 : tables < 10 && loose > 10000, tables + " tables, " + loose + " bytes of loose rows");
  }
  console.log("  the census board: every request the same, packed and loose");
}

// The requests that the client lets go on over a refill (readsCopper) may read a mirror whose copper is behind: they
// read none of what a repour writes.
async function noCopper() {
  const p = structuredClone(project("example")), board = p.documents.find(d => d.kind === "pcb"), W = worker({plain: true}), read = new Set();
  // An ERC rule for a class or a query, which ERC looks up on the board.
  p.rules = {format: "atrium-rules", version: 3, units: "mm", list: [{kind: "componentclass", value: "Any"}, {kind: "query", value: "InNet('GND') Or InPolygon"}].map((scope, i) =>
    ({id: "r" + i, type: "ercUnconnectedPins", name: "R" + i, enabled: true, priority: i + 1, scope, where: "schematic", severity: "error"}))};
  board.componentClasses = {Any: board.items.filter(i => i.kind === "part").map(i => i.ref)};
  await W.open(p);
  const trap = (owner, key, value) => Object.defineProperty(owner, key, {configurable: true, enumerable: true, get() { read.add(key); return value; }});
  const mirror = W.G.WaffleJournal.root().documents[p.documents.indexOf(board)];
  mirror.pcbDrawing ??= {annotations: {}};
  for (const [key, value] of [["pours", [{net: "GND", layer: "Top", polygon: "p", data: ""}]], ["pourSignatures", {p: "1"}], ["pourSignatureVersion", 3], ["importedPourSignature", "1"], ["sourceHatchSignature", "1"]]) trap(mirror.pcbDrawing, key, value);
  trap(mirror, "sourcePourSignature", "1");
  let free = 0;
  for (const [operation, args] of requests(p, board, true)) if (!WaffleDesignWorker.readsCopper(operation)) {
    const {result, error} = await W.ask(operation, args);
    assert.ok(result && !error, operation + ": " + error);
    assert.deepEqual([...read], [], operation + " reads poured copper: a refill must start it again (design-worker-client.js readsCopper)");
    free++;
  }
  assert.ok(free >= 6);
  W.G.WaffleCopper.regions(mirror);
  assert.ok(read.has("pours"), "a reader of the worker's copper is seen");
}

// A board of several stacks: the worker has the reader of its regions, and answers for a hole by the stack it lies in.
async function regions() {
  const p = structuredClone(project("scopes")), board = p.documents[0], x = board.items.filter(i => i.kind === "via").map(i => i.x).sort((a, b) => a - b), far = 1e4, seam = x[x.length >> 1] + .01;
  const at = (id, a, b) => ({id: "r-" + id, name: id, stack: id, points: [[a, -far], [b, -far], [b, far], [a, far]]});
  const W = pair({}); await W.each(async w => { await w.open(p); await w.ask("query-search", {query: "net where length > 1 mm", documentId: board.id, limit: 1, fields: []}); });
  const S = W.packed.G.WaffleStackup, stack = S.preset(4); delete stack.derived;
  stack.substacks = [{id: "flex", name: "flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], stack.layers.filter(S.isCopper))}];
  board.stackup = {...stack, regions: [at("main", -far, seam), at("flex", seam, far)]};
  await W.each(w => w.open(p)); await W.check(p, board, true, "a board of several stacks");
  assert.ok(![...W.seen.failed].some(e => /not loaded|regions/.test(e)), [...W.seen.failed].join("; "));
  const {G} = W.packed, doc = G.WaffleJournal.root().documents[0], lands = doc.items.filter(i => i.kind === "via").map(i => G.WaffleLayers.holeLayers(i, null, doc));
  assert.ok(lands.includes(null) && lands.some(l => l?.join() === "Inner 1,Inner 2"), "vias on both sides of the seam");
}

require("../support/async-suite.cjs")(async () => {
  await noCopper();
  await regions();
  await everyKind();
  await caches();
  await work();
  await letGo();
  const found = new Map();
  for (const [name, historyLimit] of [["scopes", 40], ["example"], ["import/demo.kicad_pcb"], ["census/kicad/census.kicad_pcb"]]) {
    const p = structuredClone(project(name)), index = p.documents.findIndex(d => d.kind === "pcb"), board = p.documents[index], r = scoped.rng(7);
    p.library ||= [];
    let W = pair({historyLimit}), answers = 0;
    await W.each(w => w.open(p));
    assert.ok(mirrored(W.packed).length && W.packed.G.WafflePackedBoard.is(W.packed.G.WaffleJournal.root().documents[index].items[0]), "the mirror is packed");
    await W.check(p, board, true, name);
    const E = editor(board, r), steps = quick ? 8 : name === "scopes" ? 60 : 15;
    for (let k = 1; k <= steps; k++) {
      if (k % 3 === 0) { const d = E.dropped(); await W.each(w => w.edit(index, d.changes, d.append, "discard")); }
      const s = E.step();
      await W.each(w => w.edit(index, s.changes, s.append));
      await W.check(p, board, k === steps, name + ", step " + k);
      if (k === steps >> 1) {
        // The worker is let go when idle, and the next request starts one with the whole design again.
        answers += W.seen.answers;
        W = pair({historyLimit});
        // Its first stream dropped partway, then sent again.
        await W.each(async w => { const at = w.begin({ids: p.documents.map(d => d.id), reset: true, fields: {}, library: true}); w.document(board, index); w.send({type: "discard", generation: at}); });
        await W.each(w => w.open(p));
      }
    }
    for (const [key, n] of W.seen.found) found.set(key, Math.max(n, found.get(key) || 0));
    // A change to a row the mirror does not hold fails the stream.
    await W.packed.edit(index, [["no such row", {id: "no such row", kind: "via"}]]);
    assert.deepEqual(W.packed.errors, ["A design mirror update has no source row."]);
    console.log("  " + name + ": " + (answers + W.seen.answers) + " answers the same" + (W.seen.failed.size ? "; refused in both: " + [...W.seen.failed].join("; ") : ""));
  }
  // A design with no saved query lists none. Every other operation, and most queries, found something to compare.
  const empty = [...found].filter(([, n]) => !n).map(([key]) => key), operation = key => key.split(" ")[0], some = new Set([...found].filter(([, n]) => n).map(([key]) => operation(key)));
  assert.deepEqual([...new Set([...found.keys()].map(operation))].filter(o => !some.has(o)), ["query-saved"]);
  assert.ok(empty.length < found.size / 5, empty.length + " of " + found.size + " requests never found anything: " + empty.join(" | "));
  console.log("design worker, packed boards: passed");
}, {exit: true});
