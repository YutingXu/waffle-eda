"use strict";
// The design rule worker with its board's rows packed (app/kernel/model/packed-board.js) finds what it finds
// with plain rows. A session edits a board (moves, additions, removals, undo, redo, nets, layers, rules, Repour
// All, a polygon's outline, a row longer than a message, the whole board replaced) and asks for an online check
// after each edit, now and then also for the certificates, the nets' own check, a report and a Manual DRC. What
// the client sent is sent again to a worker that holds the rows plain, and to both kinds with a journal of one
// step, whose readers find their edits gone: each pair answers alike, message for message, so the findings,
// their order, places, texts and numbers, the pour findings, the shorts and the un-routed nets are the same. A
// Manual DRC gives the findings that the edits' checks had arrived at. The rows are guarded (packed-mirror.cjs):
// a whole-row expression on one, one left in an answer, and one read after its slot was given back fail the suite.
// Run: node tests/workers/drc-worker-packed.cjs [--only <board>] [--against <tree>]   (another tree's worker, as it is)
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const oracle = require("../support/pour-oracle.cjs");
const {appFile} = require("../support/app-source-paths.cjs"), {thread, refillSource} = require("../support/packed-mirror.cjs");
const option = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null, only = option("--only"), against = option("--against");
for (const f of ["rooms", "dfa", "query-exchange", "undo-store", "finding-table", "live-pour-client", "diagnostics", "stackup", "rigid-flex", "sch-appearance", "drc-worker-source"]) require(appFile(f + ".js"));
require("../pcb/dense-board.js");
const G = globalThis, A = Waffle, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, SOURCE = WaffleDRCWorkerSource;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
function random(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// ---- Workers -----------------------------------------------------------------------------------
G.document = {baseURI: "https://waffle.test/app/index.html"};
const bootstrap = `const {parentPort, workerData} = require("node:worker_threads");
  globalThis.postMessage = data => parentPort.postMessage(data);
  new Function("require", "module", workerData)();
  parentPort.on("message", data => globalThis.onmessage({data}));`;
const start = ({journal, plain, many, source} = {}) => thread(bootstrap, {many, later: true, workerData: source ?? refillSource(SOURCE, {journal, plain})});
const sourceOf = tree => { const G = {}; new Function("globalThis", fs.readFileSync(path.join(tree, "app/drc-worker-source.js"), "utf8"))(G); return G.WaffleDRCWorkerSource; };
// The same messages to another worker, each request after the one before has answered.
async function again(messages, options) {
  const w = start(options), got = [];
  let done = null, failed = null;
  w.on("message", data => { got.push(data); if (data.type === "result") done?.(); });
  w.on("error", e => { failed = e; done?.(); });
  for (const m of messages) {
    const answered = m.type === "drc" && new Promise(ok => { done = ok; });
    w.postMessage(m);
    if (answered) await answered;
    if (failed) throw failed;
  }
  await w.terminate();
  return settled(got);
}
// Without the times a pass took, what is told of them, and the reply's mark, which holds a random number.
const settled = v => v === null || typeof v !== "object" || ArrayBuffer.isView(v) ? v : Array.isArray(v) ? v.map(settled) :
  Object.fromEntries(Object.entries(v).filter(([k]) => !/^ms$|Ms$|^milliseconds$|^mark$|^overBudget$/.test(k)).map(([k, x]) => [k, settled(x)]));

// ---- Boards ------------------------------------------------------------------------------------
const library = () => WaffleParts.catalogue.map(d => structuredClone(d));
const withBoard = (project, board) => { project.documents = [board, ...project.documents.filter(d => d.kind !== "pcb")]; return project; };
function dense(n) {
  const {d: board} = makeWaffleBenchmarkBoard(n), nets = ["GND", "PWR", "A", "B"], w = n * 2.3, h = n * 1.72;
  board.items.forEach((i, k) => { const net = nets[Math.floor((i.y ?? i.points[0][1]) / 3.44) % 4]; if (i.kind === "part") i.pinNets = {"1": net, "2": nets[k % 4]}; else i.net = k % 9 ? net : nets[k % 4]; });
  board.items.push(P.make(rect(1, 1, w - 1, h - 1), {id: "top", net: "GND", layer: "Top"}), P.make(rect(1, 1, w - 1, h - 1), {id: "bottom", net: "PWR", layer: "Bottom", clearance: .1}),
    {id: "tie", kind: "part", def: "std-nettie-2", ref: "NT1", x: w / 2, y: h / 2, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}}, {id: "keep", kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[8, 3], [8, h - 3]]},
    {id: "text", kind: "label", layer: "Top", text: "R7", x: 12, y: 12, size: 1.2, net: ""});
  const project = withBoard(A.project("Dense"), board); project.library = library();
  return project;
}
// A rigid board with a flex tail that bends, tracks and vias on both.
function flex() {
  const S = WaffleStackup, RF = WaffleRigidFlex, project = dense(18), [board] = project.documents, st = S.preset(4);
  delete st.derived; board.outline = rect(0, 0, 41, 31);
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper))}];
  board.stackup = structuredClone(st);
  S.splitRegion(board, {a: [20, -1], b: [20, 32]});
  S.assignStack(board, RF.regions(board).find(g => RF.geometry.inside([30, 15], g.points)).id, "flex");
  RF.addBend(board, {a: [30, 0], b: [30, 31], angle: 90, radius: 2, name: "B1"});
  // Openings in the coverlay that tracks and a drawing carry themselves, and a text whose project field is long
  // enough to reach a track that the text as written does not.
  const line = (id, kind, y) => ({id, kind, layer: "Top", width: .3, net: kind === "track" ? id : "", maskExpansion: .1, points: [[22, y], [27, y]]});
  project.parameters = {Rev: "REV B, SECOND"};
  board.items.push(line("open-1", "track", 5), line("open-2", "track", 5.55), line("open-3", "graphic", 6.1),
    {id: "field", kind: "label", layer: "Top", text: ".Rev", x: 23, y: 12, size: 1.2, angle: 0, net: ""}, {id: "tail", kind: "track", layer: "Top", width: .2, net: "TAIL", points: [[34, 10], [34, 14]]});
  return project;
}
// A board from an Altium file, with tracks 13 and 60 nm nearer than the rule.
function altium() {
  const project = dense(12), [board] = project.documents;
  board.sourceArcVersion = 1;
  [["near", 40, 13e-6], ["nearer", 42, 60e-6]].forEach(([id, y, short]) => { for (const [net, dy] of [["", 0], ["-2", .4 - short]]) board.items.push({id: id + net, kind: "track", layer: "Top", width: .2, net: id + net, points: [[0, y + dy], [5, y + dy]]}); });
  return project;
}
function census() {
  const {project, board, partial} = require("../support/census-board.cjs").census();
  board.items = board.items.filter(i => !partial.has(i.id));
  board.items.push(...["Top", "Bottom"].map((layer, k) => P.make(rect(1, 1, 94, 129), {id: "all-" + k, net: "SIG", layer, pourIndex: 9})),
    // A pad whose stack names no land for an inner layer (its own is there), beside a track on that layer.
    {id: "inner-pad", kind: "pad", number: "1", layer: "Multi", net: "N8", x: 10, y: 100, w: 2, h: 2, drill: .6, shape: "round", angle: 0, stackMode: "full", padStack: {Top: {w: 1, h: 1}, Bottom: {w: 1, h: 1}}},
    {id: "inner-track", kind: "track", layer: "Inner 1", width: .2, net: "N9", points: [[8, 101.15], [12, 101.15]]},
    // A part that is higher in the active variant, under a body that hangs over it.
    {id: "raised", kind: "part", def: "std-r", ref: "R90", value: "1k", x: 30, y: 100, angle: 0, layer: "Top", pinNets: {}},
    {id: "over", kind: "part", def: "std-r", ref: "R91", value: "1k", x: 30, y: 101, angle: 0, layer: "Top", pinNets: {}, bodies3d: [{type: "extruded", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "r", identifier: "b", modelId: "", at: [0, 0], angle: 0, dz: 0, minZ: 5, maxZ: 6, rotation: [0, 0, 0], rings: [rect(-2, -2, 2, 2)]}]});
  project.variants = [{id: "v1", name: "V1", parts: {raised: {params: {Height: "9mm"}}}}]; project.activeVariant = "v1";
  return withBoard(project, board);
}
const file = name => () => oracle.load([{name: path.basename(name), bytes: new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures", name)))}]).project;
// steps; every: whether every rule type is on; shows: findings of the first Manual DRC that need a reader the other
// boards do not reach, or reach without a change of the answer. hides: findings it must not have.
const boards = [["dense", () => dense(20), 40, false], ["dense, every rule", () => dense(12), 30, true],
  ["altium", altium, 24, false, [["clearance", "nearer ↔ "]], [["clearance", "near ↔ "]]],
  ["flex", flex, 28, true, [["flexBuild", "Opening open-1 – Opening open-2"], ["flexBuild", "Opening open-2 – Opening open-3"], ["clearance", 'Text ".Rev" (Top Layer) ↔ Track (Top Layer) TAIL']]],
  ["census", census, 44, true, [["clearance", "N8 ↔ Track (Mid-Layer 1) N9"], ["componentClearance", "R90 ↔ R91"]]], ["demo.kicad_pcb", file("import/demo.kicad_pcb"), 28, true], ["census.kicad_pcb", file("census/kicad/census.kicad_pcb"), 28, true]];

// ---- A session ---------------------------------------------------------------------------------
async function session(name, project, steps, every, shows = [], hides = []) {
  const board = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d])), r = random(steps + board.items.length);
  WaffleSignals.attach(project);
  const book = R.migrate(R.stored(board, project) ?? R.create()), have = new Set(book.list.map(x => x.type));
  if (every) for (const type of R.checkedTypes) if (!have.has(type)) book.list.push(R.make(type, type, {id: "every-" + type}));
  R.store(board, project, book);
  if (!board.items.some(i => i.kind === "polygon" && !i.cutout)) board.items.push(P.make((board.outline?.length > 2 ? board.outline : rect(0, 0, 60, 40)).map(p => [...p]), {id: "gnd", net: "GND", layer: "Top"}));
  P.apply(board, defs, {project, reuse: false});
  const previous = [], future = [], sent = [], answers = [], modes = {}, found = new Set();
  U.reset(); U.mark(project);
  const edit = fn => { U.checkpoint(previous, future, U.mark(project)); fn(); J.record(project); };
  const go = n => assert.ok(U.jump(previous, future, U.mark(project), n));
  const one = (...kinds) => { const list = board.items.filter(i => (!kinds.length || kinds.includes(i.kind)) && !i.cutout); return list[Math.floor(r() * list.length)] ?? board.items[0]; };
  const shift = i => { const d = (r() - .5) / 2; if (i.points) i.points = i.points.map(([x, y]) => [x + d, y - d]); else if (Number.isFinite(i.x)) { i.x += d; i.y -= d; } };
  const nets = [...new Set(board.items.map(i => i.net).filter(Boolean)), "NEW"], rule = (type, change) => edit(() => { const next = structuredClone(R.stored(board, project)); change(next.list.find(x => x.type === type)); R.store(board, project, next); });
  let turn = 0, fresh = 0;
  const edits = {
    move: () => edit(() => shift(one("track", "via", "pad", "part"))),
    several: () => edit(() => { for (let k = 0; k < 6; k++) shift(one("track", "via", "pad", "part")); }),
    add: () => edit(() => { const next = {...structuredClone(one("track", "via")), id: "new" + ++fresh}; board.items.push(next); shift(next); }),
    between: () => edit(() => { const next = {...structuredClone(one("track", "via", "pad")), id: "new" + ++fresh}; shift(next); board.items.splice(board.items.length >> 1, 0, next); }),
    remove: () => edit(() => { board.items.splice(board.items.indexOf(one("track", "via", "part")), 1); }),
    undo: () => previous.length ? go(-1) : edits.move(), redo: () => future.length ? go(1) : edits.move(),
    net: () => edit(() => { one("track", "via").net = nets[Math.floor(r() * nets.length)]; }),
    layer: () => edit(() => { const i = one("track"); i.layer = i.layer === "Top" ? "Bottom" : "Top"; }),
    clearance: () => rule("clearance", x => { x.gap = .12 + Math.floor(r() * 5) / 20; }),
    width: () => rule("width", x => { x.min = .1 + Math.floor(r() * 4) / 20; }),
    repour: () => edit(() => P.apply(board, defs, {project, reuse: false})),
    outline: () => edit(() => { const p = one("polygon"); p.points = p.points.map(([x, y], k) => k ? [x, y] : [x + .3, y + .3]); }),
    each: () => edit(() => { for (let k = 0; k < 12; k++) shift(board.items[turn++ % board.items.length]); }),
    // Once each: a row longer than a message, whose points follow in pieces, and the whole board replaced.
    long: () => edit(() => { const p = one("polygon"), [x, y] = p.points[0]; p.points = [...p.points, ...Array.from({length: 5000}, (_, k) => [x + .3 * Math.sin(k / 1700), y + .3 * k / 5000])]; }),
    replace: () => edit(() => { board.items = structuredClone(board.items); project.library = [...project.library]; })
  };
  const client = WaffleLivePourClient.create(() => {
    const w = start(), port = {postMessage(data) { sent.push(structuredClone(data)); w.postMessage(data); }, terminate: () => w.terminate()};
    w.on("message", data => { answers.push(structuredClone(data)); port.onmessage?.({data}); });
    w.on("error", e => port.onerror?.(e));
    return port;
  });
  const ask = (operation, options) => {
    const version = J.documentVersions(board, project, true), outer = [version.floor, version.outer, version.project, version.parameters, version.library].join("/");
    return client.check(board, defs, project, J, () => true, {operation, version, outer, preferences: {"checks.courtyard": true}, checkPours: true, seedOnline: true, budget: 30, ...options});
  };
  // Not of these two types, for which an online check in the worker reads only the objects near an edit, however the
  // rows are held: a short, and a back-drill's connected layers. (The workers' answers are compared with them.)
  const text = list => list.filter(v => v.type !== "short" && v.type !== "viaStub").map(v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]))).sort();
  const online = async () => { const got = await ask("online"); modes[got.mode] = (modes[got.mode] ?? 0) + 1; for (const v of [...got.violations, ...got.netWide ?? [], ...got.pours ?? []]) found.add(v.type); return got; };
  try {
    await online();
    const {violations} = (await ask("batch")).result;
    for (const [type, title] of shows) assert.ok(violations.some(v => v.type === type && v.title.includes(title)), name + ": " + type + ", " + title);
    for (const [type, title] of hides) assert.ok(!violations.some(v => v.type === type && v.title.includes(title)), name + ": no " + type + ", " + title);
    await ask("certificates");
    const names = Object.keys(edits), random = names.slice(0, -2);
    for (let k = 0; k < Math.max(steps, names.length); k++) {
      const what = k < names.length ? names[k] : name.startsWith("census") && k % 2 ? "each" : random[Math.floor(r() * random.length)];
      edits[what]();
      const got = await online();
      if (k % 6 === 5) await ask("nets", {nets: [nets[k % nets.length], nets[0]]});
      if (k % 9 === 8) await ask("certificates");
      if (k % 8 === 7) {
        const manual = await ask("batch");
        assert.deepEqual(text(manual.list), text(got.violations), name + ", " + what + ": a Manual DRC finds what the edits' checks arrived at");
        assert.deepEqual(text(manual.pours ?? []), text(got.pours ?? []), name + ", " + what + ": in the poured copper too");
      }
    }
    await ask("report");
  } finally { client.close(); }
  return {sent, answers: settled(answers), modes, found, items: board.items.length};
}

require("../support/async-suite.cjs")(async () => {
  const types = new Set();
  for (const [name, read, steps, every, shows, hides] of boards) {
    if (only && name !== only) continue;
    const {sent, answers, modes, found, items} = await session(name, read(), steps, every, shows, hides), requests = sent.filter(m => m.type === "drc").length, results = answers.filter(m => m.type === "result");
    assert.ok(results.length === requests && results.every(m => !m.error), name + ": " + results.map(m => m.error || "").join(""));
    for (const type of found) types.add(type);
    const [plain, short, shortPlain] = await Promise.all([{plain: true}, {journal: 1}, {journal: 1, plain: true}].map(options => again(sent, options)));
    assert.deepStrictEqual(answers, plain, name + ": the rows held plain");
    assert.deepStrictEqual(short, shortPlain, name + ": a journal of one step");
    if (against) assert.deepStrictEqual(answers, await again(sent, {source: sourceOf(against)}), name + ": the other tree's worker");
    console.log("  " + name + ": " + items + " rows, " + requests + " requests, the same from every worker; " + found.size + " types found; modes " + JSON.stringify(modes));
  }
  console.log("design rule worker, packed rows: passed; found " + [...types].sort().join(" "));
}, {exit: true});
