"use strict";
// Every host that runs the whole rule check (WaffleRules.checkBoard) finds in poured copper what Manual DRC finds: the
// page by its loader's list, the board worker, the diff worker, the release worker and plain CommonJS here; the MCP tools
// and the command line in mcp-drc-parity.py, on the same project. Each loads what the check needs (WaffleDRCPours.NEEDS),
// and the check says what is missing instead of answering without it.
// Run: node tests/checks/drc-hosts.cjs   (Node only: scripts/test-jsc.sh skips it; --project prints the project)
const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {appFile} = require("../support/app-source-paths.cjs");
const app = path.join(__dirname, "../../app");
for (const m of ["model", "parts", "board-shape", "drc-pours", "polygon-pour", "connectivity", "pcb-text-rich", "drc", "hierarchy", "component-match", "waivers", "diff"]) require(appFile(m + ".js"));

const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const track = (id, net, points, layer = "Top", width = .2) => ({id, kind: "track", net, layer, width, points});
const region = (net, box, layer = "Top", polygon) => WafflePCBPours.region([rect(...box)], layer, net, polygon ? {polygon} : {});
const pour = (id, net, box, o) => WafflePolygonPour.make(rect(...box), {id, net, layer: "Top", removeDeadCopper: false, ...o});
const plane = (id, net, box, clearance, pourIndex, layer) => pour(id, net, box, {layer, name: id, powerPlane: {sourceLayer: "PLANE" + layer.at(-1)}, clearance, pourIndex});
const boards = {
  // Two split planes, stored .2 mm apart. The clearance is that of the plane filled later, by the pour order: on Inner 1
  // the later one asks .3 mm, on Inner 2, listed first, .15 mm.
  "Split planes": () => ({
    items: [plane("A", "A", [1, 1, 14, 29], .15, 0, "Inner 1"), plane("B", "B", [14, 1, 39, 29], .3, 1, "Inner 1"),
      plane("C", "C", [1, 1, 14, 29], .15, 1, "Inner 2"), plane("D", "D", [14, 1, 39, 29], .3, 0, "Inner 2")],
    pours: [region("A", [1, 1, 14, 29], "Inner 1", "A"), region("B", [14.2, 1, 39, 29], "Inner 1", "B"),
      region("C", [1, 1, 14, 29], "Inner 2", "C"), region("D", [14.2, 1, 39, 29], "Inner 2", "D")]}),
  // Copper of DGND over the bridge of a net tie, which joins it to AGND, and .1 mm from another track of AGND.
  "Net tie": ({tie}) => ({
    items: [{id: "nt", kind: "part", def: tie.id, ref: "NT1", value: "Net Tie", x: 15, y: 10, angle: 0, layer: "Top", pinNets: {1: "AGND", 2: "DGND"}},
      track("ta", "AGND", [[5, 10], [14.45, 10]]), track("td", "DGND", [[25, 10], [15.55, 10]]), track("tb", "AGND", [[16, 12.2], [22, 12.2]])],
    pours: [region("DGND", [15.1, 8, 24, 12])]}),
  // Imported copper without a pour. A track of no net joins two of its nets on an inner layer; a via's own land there is
  // larger than on the outer ones.
  "Imported copper": () => ({
    items: [track("loose", "", [[5, 5], [15, 5]], "Inner 1"), {id: "via", kind: "via", net: "V", layer: "Multi", x: 8.45, y: 15, diameter: .6, drill: .3,
      stackMode: "tmb", padStack: {Top: {diameter: .6}, Mid: {diameter: 1}, Bottom: {diameter: .6}}}],
    pours: [region("A", [1, 3, 6, 7], "Inner 1"), region("B", [14, 3, 19, 7], "Inner 1"), region("E", [9, 12, 12, 18], "Inner 1")]}),
  // Copper past the board's edge, near a cutout and in a keep-out.
  "Board edge": () => ({cutout: rect(20, 10, 24, 14),
    items: [WafflePCBDraw.keepoutItem({type: "fill", a: [10, 20], b: [14, 24]}, {layer: "Top"})],
    pours: [region("A", [-1, 2, 5, 6]), region("B", [24.1, 11, 28, 13]), region("C", [12, 19, 18, 25])]}),
  // Clearance rules for what lies in a room and for the parts of a class.
  Scopes: ({part}) => ({
    room: WaffleRooms.make({name: "Quiet", points: rect(1, 1, 12, 12)}), classes: {Noisy: ["U1"]},
    items: [track("in", "N", [[4, 5], [8, 5]]), track("out", "N", [[24, 5], [28, 5]]),
      {id: "u1", kind: "part", def: part.id, ref: "U1", value: "", x: 8, y: 20, angle: 0, layer: "Top", pinNets: {1: "P"}}, {id: "u2", kind: "part", def: part.id, ref: "X2", value: "", x: 28, y: 20, angle: 0, layer: "Top", pinNets: {1: "P"}}],
    pours: [region("M", [4, 5.4, 8, 8]), region("M", [24, 5.4, 28, 8]), region("Q", [8.8, 18, 11, 22]), region("Q", [28.8, 18, 31, 22])]}),
  // Copper text on Top: a stroke label showing a part's field, a knockout label, and silk text (ignored).
  "Copper text": ({part}) => ({
    items: [
      {id: "tu1", kind: "part", def: part.id, ref: "TU1", value: "10k", x: 35, y: 20, angle: 0, layer: "Top", pinNets: {1: "GND"}},
      {id: "t1", kind: "label", layer: "Top", x: 5, y: 8, angle: 0, size: 2, text: "{TU1.Value} ({TU1.PinCount})"},
      {id: "t2", kind: "label", layer: "Top", x: 5, y: 16, angle: 0, size: 2, text: "REV", inverted: true, margin: .5},
      {id: "silk", kind: "label", layer: "Silk", x: 5, y: 22, angle: 0, size: 2, text: "SILK"}],
    pours: [region("GND", [1, 1, 30, 26])]})
};

// before: every board without poured copper; after: with it.
function projects() {
  const p = Waffle.project("Hosts"), tie = JSON.parse(JSON.stringify(WaffleNetTies.starter()));
  const part = {id: "land", name: "Land", pins: [{number: "1", x: 0, y: 0}], footprint: {name: "Land", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []}};
  p.library.push(tie, part);
  p.documents = p.documents.filter(d => d.kind !== "pcb");
  for (const [name, make] of Object.entries(boards)) {
    const d = Waffle.sheet("pcb", name), {items, pours, cutout, room, classes} = make({tie, part});
    Object.assign(d, {outline: rect(0, 0, 40, 30), items, pcbDrawing: {annotations: {}, pours}, sourcePourSignature: "0".repeat(16)});
    if (room) d.rooms = [room];
    if (classes) d.componentClasses = classes;
    if (cutout) WaffleBoardShape.apply(d, {...WaffleBoardShape.rect({x: 0, y: 30, width: 40, height: 30}), cutouts: [cutout.map((q, k) => WaffleBoardShape.line(q, cutout[(k + 1) % 4]))]});
    p.documents.push(d);
  }
  const book = WaffleProjectRules.book(p), clearance = book.list.find(r => r.type === "clearance"), {selector} = WaffleDesignQueryRecord;
  book.list = [...book.list.filter(r => r.type === "short"), {...clearance, gap: .2, priority: 3},
    {...clearance, id: "quiet", name: "Quiet room", gap: .6, priority: 1, scope: {languageVersion: 1, source: 'object in room "Quiet"'}},
    {...clearance, id: "noisy", name: "Noisy parts", gap: .5, priority: 2, scope: selector("componentclass", "Noisy")},
    {id: "edge", name: "Edge", type: "boardOutlineClearance", enabled: true, priority: 1, scope: selector("all"), gap: .3}];
  WaffleSignals.attach(p);
  p.rules = book;
  const after = JSON.parse(JSON.stringify(p)), before = JSON.parse(JSON.stringify(p));
  for (const d of before.documents) if (d.kind === "pcb") {d.items = d.items.filter(i => i.kind !== "polygon"); delete d.pcbDrawing.pours; delete d.sourcePourSignature;}
  for (const x of [before, after]) Waffle.validate(x);
  return {before, after};
}
// What a host that has R's modules finds in the poured copper of each board: type, title, the actual and the required value.
const mm = x => x == null ? null : +x.toFixed(4);
function found(project, G) {
  const p = G === globalThis ? project : G.JSON.parse(JSON.stringify(project)), defs = new G.Map(p.library.map(d => [d.id, d])), out = {};
  const check = G.WaffleDRC?.batch || G.WaffleRules.checkBoard;
  for (const d of p.documents) if (d.kind === "pcb") {
    const r = check(d, defs, G.WaffleRules.stored(d, p), {project: p, limit: 1e6});
    out[d.name] = [...r.violations].filter(v => v.poured).map(v => [v.type, v.title, mm(v.actual), mm(v.required)].join(" | ")).sort();
  }
  return out;
}
function opened(source, name, G = globalThis) {
  const project = G === globalThis ? source : G.JSON.parse(JSON.stringify(source)), board = project.documents.find(d => d.name === name);
  return {project, board, defs: new G.Map(project.library.map(d => [d.id, d])), rules: G.WaffleRules.stored(board, project)};
}
// How many findings a host has for a track where the bar over a copper text stands: the Single "\" negation preference,
// on by default, letters it so.
function overlined(G) {
  const board = G.JSON.parse(JSON.stringify({id: "text", kind: "pcb", name: "Text", outline: [[0, 0], [20, 0], [20, 20], [0, 20]], items: [
    {id: "name", kind: "label", layer: "Top", x: 5, y: 10, angle: 0, size: 2, text: "\\RESET"},
    {id: "over", kind: "track", net: "N", layer: "Top", width: .2, points: [[6, 7.4], [10, 7.4]]}]}));
  return G.WaffleRules.checkBoard(board, new G.Map(), G.WaffleRules.defaults()).violations.length;
}
const {before, after} = projects();
const manual = found(after, globalThis);
if (process.argv.includes("--project")) {
  process.stdout.write(JSON.stringify({before, after, manual}));
  process.exit(0);
}
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };

// A page or a worker: the files run in a scope of their own, which resolves importScripts against the folder of the first.
function host(files, dir = path.dirname(path.join(app, files[0]))) {
  const G = vm.createContext({TextDecoder, TextEncoder, console}), replies = [];
  G.self = G;
  G.replies = replies;
  G.postMessage = m => { replies.push(m); };
  const run = file => vm.runInContext(fs.readFileSync(file, "utf8"), G, {filename: file});
  G.importScripts = (...names) => names.forEach(name => run(path.resolve(dir, name)));
  for (const file of files) run(path.join(app, file));
  for (const name of ["JSON", "Map"]) G[name] = vm.runInContext(name, G);
  return G;
}
const absent = G => WaffleDRCPours.NEEDS.filter(name => !G[name]);
// The page's scripts for a module: those index.html starts with, but for the shell's own, and what the loader adds.
function page(...names) {
  require(appFile("lazy.js")); require(appFile("commit.js"));
  const html = fs.readFileSync(path.join(app, "index.html"), "utf8"), eager = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
  // (index.html registers the release's modules itself.)
  if (!WaffleLazy.modules().includes("WaffleReleaseUI")) vm.runInThisContext([...html.matchAll(/<script>(.*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('register("WaffleReleaseUI"')));
  return [...eager.filter(f => !f.startsWith("shell/")), ...new Set(names.flatMap(name => WaffleLazy.files(name)).filter(f => f.endsWith(".js") && !eager.includes(f)))];
}

require("../support/async-suite.cjs")(async () => {
  await test("Manual DRC reports the copper of each board and no other", () => {
    assert.deepEqual(Object.fromEntries(Object.entries(manual).map(([name, rows]) => [name, rows.length])),
      {"Split planes": 1, "Net tie": 1, "Imported copper": 4, "Board edge": 3, Scopes: 2, "Copper text": 2}, JSON.stringify(manual, null, 1));
    assert.deepEqual(Object.values(found(before, globalThis)).flat(), []);
  });
  await test("the page has what the check needs with the rules, and finds the same", () => {
    const G = host(page("WaffleRules"));
    assert.deepEqual(absent(G), []);
    // (the project's rule scopes need the query compiler, which the page loads as it opens the project)
    const {project, defs, board, rules} = opened(after, "Scopes", G), early = G.WaffleRules.checkBoard(board, defs, rules, {project});
    assert.deepEqual([early.complete, early.violations.filter(v => v.poured).length, early.notes.includes("Poured copper checks are waiting for the design rules.")], [false, 0, true]);
    assert.ok(WaffleLazy.validatorsFor(after).includes("WaffleDesignQuery"));
    assert.equal(overlined(G), 1);
    assert.deepEqual(found(after, host(page("WaffleRules", "WaffleDesignQuery"))), manual);
  });
  await test("the board worker finds the same", () => {
    globalThis.WaffleDRCWorkerSource ??= (vm.runInThisContext(fs.readFileSync(path.join(app, "drc-worker-source.js"), "utf8")), globalThis.WaffleDRCWorkerSource);
    const G = host([], app);
    vm.runInContext(WaffleDRCWorkerSource, G);
    assert.deepEqual(absent(G), []);
    assert.deepEqual(found(after, G), manual);
    assert.equal(overlined(G), 1);
  });
  await test("the release worker, which loads what the page has, finds the same", () => {
    const G = host(["packages/translator-worker/import-worker.js"]);
    G.onmessage({data: {type: "init", id: 1, part: {files: page("WaffleRules", "WaffleDesignQuery", "WaffleReleaseUI"), settings: null, language: "en"}}});
    assert.deepEqual(G.replies.map(m => m.message || m.type), ["ready", "more"]);
    assert.deepEqual(absent(G), []);
    assert.deepEqual(found(after, G), manual);
    assert.equal(overlined(G), 1);
  });
  await test("CommonJS that loads the rules alone finds the same", () => {
    const out = execFileSync(process.execPath, ["-e", `const {appFile} = require(${JSON.stringify(require.resolve("../support/app-source-paths.cjs"))});
      for (const m of ["model", "rules", "project-rules", "signals"]) require(appFile(m + ".js"));
      const project = JSON.parse(require("node:fs").readFileSync(0, "utf8")), mm = ${mm}, found = ${found}, overlined = ${overlined};
      console.log(JSON.stringify([found(project, globalThis), overlined(globalThis)]));`], {input: JSON.stringify(after), encoding: "utf8"});
    assert.deepEqual(JSON.parse(out), [manual, 1]);
  });
  await test("a comparison in the page and in its worker finds what the poured copper of the later version breaks", async () => {
    // The comparison lists the findings of the Clearance rules.
    const want = Object.entries(manual).flatMap(([name, rows]) => rows.filter(row => /^(pourC|c)learance /.test(row)).map(row => {
      const [, title, actual, required] = row.split(" | ");
      return "New DRC violation on " + name + ": " + title + " (" + actual + " mm, required " + required + " mm)";
    })).sort();
    const news = result => Array.from(result.changes).filter(c => c.kind === "drc.new").map(c => c.text).sort();
    assert.deepEqual(news(WaffleDiff.compare(before, after, {drc: true})), want);
    const G = host(["packages/history-diff-merge/diff-worker.js"]);
    let reply;
    G.postMessage = m => { if (!m.progress) reply = m; };
    await G.onmessage({data: {before, after, opts: {drc: true}}});
    assert.ok(reply.result, reply.error);
    assert.deepEqual(absent(G), []);
    assert.deepEqual(news(reply.result), want);
    assert.deepEqual([...reply.result.stats.warnings], []);
  });
  await test("without a module it needs, the check names it and a comparison says that the board was not checked", () => {
    const {board, defs, rules} = opened(after, "Net tie");
    const without = (name, fn) => { const was = globalThis[name]; delete globalThis[name]; try { return fn(); } finally { globalThis[name] = was; } };
    for (const name of WaffleDRCPours.NEEDS) for (const check of [WaffleDRCPours.verify, (...a) => WaffleDRCPours.session().steps(...a).next()])
      assert.throws(() => without(name, () => check(board, defs, rules, {project: after})), {message: "Poured copper cannot be checked: " + name + " is not loaded."});
    // No other module loaded here has a part in its answer, but for the compiler of rule scopes (two modules), which the
    // check waits for. (Each check reads the project afresh: copper once decoded is kept.)
    const others = Object.keys(globalThis).filter(name => /^Waffle/.test(name) && !WaffleDRCPours.NEEDS.includes(name) && !/^WaffleD(RCPours|esignQuery(Context)?)$/.test(name));
    assert.ok(others.length > 9, others.join());
    for (const name of others) assert.deepEqual(without(name, () => found(JSON.parse(JSON.stringify(after)), globalThis)), manual, "without " + name);
    const result = without("WaffleNetTies", () => WaffleDiff.compare(before, after, {drc: true})), {changes, stats} = result;
    const failed = ["The design rule check failed for 6 boards: their violations are not compared."];
    assert.equal(changes.filter(c => c.category === "drc").length, 0);
    assert.deepEqual(stats.warnings, failed);
    assert.ok(WaffleDiff.toMarkdown(result).includes("\n\n" + failed[0] + "\n\n") && WaffleDiff.toHTML(result).includes("<p>" + failed[0] + "</p>"), "and so do its reports");
    // (without the rules a project's rule book cannot be validated either)
    assert.deepEqual(without("WaffleRules", () => WaffleDiff.compare(before, after, {drc: true, validate: false})).stats.warnings, failed);
    // A page whose rules came without the check of poured copper. (CommonJS loads it with the rules.)
    const G = host(page("WaffleRules", "WaffleDesignQuery").filter(f => !f.endsWith("/drc-pours.js")));
    assert.throws(() => found(after, G), {message: "The check of poured copper is not loaded."});
  });
  console.log("PASS " + passed + " tests: every host checks poured copper as Manual DRC does");
});
