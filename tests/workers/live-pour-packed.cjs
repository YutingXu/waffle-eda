"use strict";
// The refill worker with its board's rows packed (app/kernel/model/packed-board.js) answers every refill
// as with plain rows: a live session edits a board (moves, additions, removals, undo, redo, nets, layers,
// rules, Repour All, pours taken away, the whole board replaced, a row longer than a message), and what the
// client sent is sent again to workers that hold the rows plain, that keep a journal of two steps, and, with
// --against, to another tree's worker. Every message they answer is the same: each region's fields and run
// keys, every run's bytes, the stamps and signatures. The rows are guarded (packed-mirror.cjs), and with the
// short journal a row that left it and is still read fails the suite.
// Run: node tests/workers/live-pour-packed.cjs [--quick] [--only <board>] [--rounds <n>] [--against <tree>]   (--quick: no downloaded boards)
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const fs = require("node:fs"), path = require("node:path");
const oracle = require("../support/pour-oracle.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
const {thread} = require("../support/packed-mirror.cjs");
const app = path.join(__dirname, "../../app"), quick = process.argv.includes("--quick");
const rounds = process.argv.includes("--rounds") ? +process.argv[process.argv.indexOf("--rounds") + 1] : 40; // (of faults, on the two boards with a measured rule)
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const against = process.argv.includes("--against") ? path.resolve(process.argv[process.argv.indexOf("--against") + 1], "app") : null;
for (const f of ["rooms", "dfa", "query-exchange", "undo-store", "finding-table", "sch-appearance", "vectorize", "live-pour-client", "diagnostics", "edit-selection", "edit-summary", "board-edit", "prefs"]) require(appFile(f + ".js"));
require("../pcb/dense-board.js");
const G = globalThis, A = Waffle, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
function random(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// ---- Workers -----------------------------------------------------------------------------------
const bootstrap = `
  const {parentPort, workerData: app} = require("node:worker_threads"), fs = require("node:fs"), {resolve} = require("node:path");
  globalThis.importScripts = (...files) => { for (const file of files) new Function("require", "module", fs.readFileSync(resolve(app, "packages/pcb-pours", file), "utf8"))(); };
  globalThis.postMessage = data => parentPort.postMessage(data);
  importScripts("live-pour-worker.js");
  // The tables of the board the mirror holds now.
  let tables = null, wrapped = null;
  const watch = () => { const P = globalThis.WafflePackedBoard; if (P && P !== wrapped) { wrapped = P; const {make} = P; P.make = () => tables = make(); } };
  const load = globalThis.importScripts; globalThis.importScripts = (...files) => { load(...files); watch(); };
  parentPort.on("message", data => data.type === "test-bytes" ? parentPort.postMessage({type: "test-bytes", bytes: tables?.bytes() ?? null}) : globalThis.onmessage({data}));`;
let sent = null, answers = null, asked = null; // (asked: called once, when the next refill has been sent)
// (no canvas, as in these workers: TrueType text without saved letters is in the stroke font on both sides)
G.document = {baseURI: "https://waffle.test/app/index.html", createElement: () => ({getContext: () => null})};
G.Worker = require("node:worker_threads").Worker;
G.WaffleWorkerPool = {start: file => WaffleWorkerPool.script(file), script() {
  const w = thread(bootstrap, {workerData: app});
  const client = {postMessage(data) { sent.push(data.type === "cancel" ? data : structuredClone(data)); w.postMessage(data); if (data.type === "refill") { const then = asked; asked = null; then?.(); } }, terminate: () => w.terminate()};
  // (The board takes the marks of a refill as they are, and Undo changes them in place.)
  const kept = data => data.result?.unverified ? {...data, result: {...data.result, unverified: [...data.result.unverified]}} : data;
  w.on("message", data => { answers.push(kept(data)); client.onmessage?.({data}); });
  w.on("error", e => client.onerror?.(e));
  return client;
}};
// The same messages to another worker, each refill after the one before has answered.
async function again(messages, options, tree = app) {
  const w = thread(bootstrap, {...options, workerData: tree}), got = [];
  let done = null, failed = null;
  w.on("message", data => { got.push(data); if (data.type === "result") done?.(); });
  w.on("error", e => { failed = e; done?.(); });
  for (const m of messages) {
    const answered = ["refill", "speculateRefill"].includes(m.type) && new Promise(ok => { done = ok; });
    w.postMessage(m);
    if (answered) await answered;
    if (failed) throw failed;
  }
  const bytes = await new Promise(ok => { w.on("message", data => { if (data.type === "test-bytes") ok(data.bytes); }); w.postMessage({type: "test-bytes"}); });
  await w.terminate();
  return {got: got.filter(m => m.type !== "test-bytes"), bytes};
}
// Without the times a pass took; how is false: nor how it went about it (stats), only what it gave.
const settled = (v, how) => v === null || typeof v !== "object" || ArrayBuffer.isView(v) ? v : Array.isArray(v) ? v.map(x => settled(x, how)) :
  Object.fromEntries(Object.entries(v).filter(([k]) => !/^ms$|Ms$|^milliseconds$|^t[A-Z]/.test(k) && (how || k !== "stats" && k !== "polygons")).map(([k, x]) => [k, settled(x, how)]));

// ---- Boards ------------------------------------------------------------------------------------
function dense(n) {
  const {d: board} = makeWaffleBenchmarkBoard(n), net = y => ["GND", "PWR", "A", "B"][Math.floor(y / 3.44) % 4], project = A.project("Dense");
  for (const i of board.items) { if (i.kind === "part") i.pinNets = {"1": net(i.y), "2": net(i.y)}; else i.net = net(i.y ?? i.points[0][1]); }
  const vias = board.items.filter(i => i.kind === "via"), pads = board.items.filter(i => i.kind === "pad"), tracks = board.items.filter(i => i.kind === "track");
  // Every kind of land and path a pour reads: stacks, back-drills, slots, holes, closed and filled paths, arcs, keepouts.
  Object.assign(vias[3], {stackMode: "full", padStack: {Top: {diameter: .9}, "Inner 1": {diameter: .5}, Bottom: {diameter: .7, shape: "square"}}});
  Object.assign(vias[5], {stackMode: "tmb", padStack: {Top: {diameter: .8}, Mid: {diameter: .5}, Bottom: {diameter: .6}}});
  Object.assign(vias[7], {fromLayer: "Top", toLayer: "Inner 1"});
  Object.assign(vias[9], {backdrill: {side: "bottom", to: "Inner 1", diameter: .5}});
  Object.assign(pads[2], {layer: "Multi", drill: .4, slotLength: .8, slotAngle: 30, plated: true});
  Object.assign(pads[4], {layer: "Multi", drill: .5, plated: false});
  Object.assign(pads[6], {shape: "roundrect", roundrectRadiusRatio: .3});
  Object.assign(pads[8], {shape: "custom", poly: [[-.4, -.3], [.4, -.3], [.2, .3]]});
  Object.assign(pads[10], {stackMode: "tmb", layer: "Multi", drill: .3, padStack: {Mid: {w: .4, h: .4, shape: "round"}, Bottom: {w: .7, h: .5}}});
  Object.assign(pads[12], {drill: .3}); // its land on one layer, its hole through all
  Object.assign(tracks[4], {closed: true, fill: true, points: rect(tracks[4].points[0][0], tracks[4].points[0][1], tracks[4].points[0][0] + 1, tracks[4].points[0][1] + .8)});
  Object.assign(tracks[9], {arc: {kind: "arc", c: [tracks[9].points[0][0], tracks[9].points[0][1]], r: 1, start: 0, end: 120}});
  Object.assign(tracks[14], {width: .2 + 1 / 3e7}); // off the 1e-6 mm grid
  Object.assign(tracks[19], {keepout: true, net: ""});
  const w = n * 2.3, h = n * 1.72, pour = (id, box, fields) => P.make(rect(...box), {id, ...fields});
  board.items.push(pour("top", [1, 1, w - 1, h - 1], {net: "GND", layer: "Top", pourIndex: 0}), pour("bottom", [1, 1, w - 1, h - 1], {net: "PWR", layer: "Bottom", pourIndex: 1, removeDeadCopper: false}),
    pour("hatched", [w / 4, h / 4, w / 2, h / 2], {net: "A", layer: "Top", pourIndex: 2, fillMode: "hatched"}), pour("inner", [2, 2, w - 2, h - 2], {net: "GND", layer: "Inner 1", pourIndex: 3}),
    {id: "void", kind: "polygon", cutout: true, layer: "Top", points: rect(5, 5, 9, 8)});
  // Beside them, with room around each: a pour that keeps off the tracks of its own net, which its relief spokes
  // cross, with an arc, a slot without a barrel and a via's land of its own corners; and one that cuts necks, with an
  // island in the hole of another.
  const x = w + 1, row = (id, kind, fields) => ({id, kind, ...fields}), arc = {kind: "arc", c: [x + 9, 3], r: 2, start: 0, end: 120, ccw: true}; board.outline = rect(0, 0, w + 14, h);
  board.items.push(row("own pad", "pad", {number: "1", layer: "Top", net: "GND", x: x + 3, y: 3, w: 1, h: 1, shape: "rect"}), row("own track", "track", {layer: "Top", net: "GND", width: .2, points: [[x + 3, 3], [x + 6, 3], [x + 6, 6]]}),
    row("arc", "track", {layer: "Top", net: "A", width: .2, arc, points: A.arcProjection(arc)}), row("slot", "pad", {number: "", layer: "Multi", net: "", x: x + 3, y: 9, w: .6, h: .6, shape: "round", drill: .6, slotLength: 3, plated: false}),
    row("corners", "via", {layer: "Multi", net: "PWR", x: x + 9, y: 9, diameter: .9, drill: .3, shape: "roundrect", roundrectRadiusRatio: .05}), row("ring", "track", {layer: "Top", net: "A", width: .2, closed: true, points: rect(x + 3, 16, x + 8, 21)}),
    pour("own net", [x, 1, x + 12, 12], {net: "GND", layer: "Top", pourIndex: 6, pourOverSameNet: false}), pour("nested", [x, 13, x + 12, 25], {net: "B", layer: "Top", pourIndex: 7, neckWidth: .2, removeDeadCopper: false}));
  project.documents = [board, ...project.documents.filter(d => d.kind !== "pcb")]; project.library = WaffleParts.catalogue.map(d => structuredClone(d));
  return project;
}
const corpus = path.join(process.env.HOME || "", ".cache/waffle/permissive-corpus/altium");
const load = file => oracle.load([{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(file))}]).project;
// The census board (tests/support/census-board.cjs): every kind of row, under pours that reach them all. Its
// edits replace each row once.
const census = () => { const {project, board} = require("../support/census-board.cjs").census(); board.items.push(...["Top", "Inner 1", "Bottom"].map((layer, k) => P.make(rect(1, 1, 94, 129), {id: "all-" + k, net: "SIG", layer, pourIndex: 9 + k})));
  project.documents = [board, ...project.documents.filter(d => d !== board)]; return project; };
const signed = project => { P.apply(project.documents.find(d => d.kind === "pcb"), new Map(project.library.map(d => [d.id, d])), {project, reuse: false}); return project; };
// A board whose file named some layers another way: its copper is signed over the names, so the first refill signs the
// board with them (WaffleLayers.asWritten).
function named() {
  const project = dense(16), [board] = project.documents;
  board.items.filter(i => i.kind === "track").slice(20, 24).forEach((i, k) => { i.layer = k % 2 ? "Mechanical 1" : "Top Overlay"; });
  board.items.push(P.make(rect(1, 1, 5, 5), {id: "corner", net: "B", layer: "Bottom", pourIndex: 9}));
  return WaffleLayers.readProject(signed(project));
}
// A board with an import's copper, which has no pour: pours with a net and without one clear it. One pour cuts its necks.
function imported() {
  const project = dense(16), [board] = project.documents, artwork = (layer, net, ...box) => WafflePCBPours.region([rect(...box).flat()], layer, net);
  board.items.push(P.make(rect(2, 2, 12, 9), {id: "no net", layer: "Top", pourIndex: 4}), P.make(rect(14, 2, 26, 9), {id: "necks", net: "GND", layer: "Top", pourIndex: 5, neckWidth: .3, removeDeadCopper: false}));
  board.pcbDrawing = {annotations: {}, pours: [artwork("Top", "", 3, 3, 4, 4), artwork("Top", "", 10, 7, 14, 11), artwork("Bottom", "FREE", 20, 5, 22, 7)]};
  return signed(project);
}
// Text on copper and a footprint's own copper, under a pour on each side: a label that shows a field of a part, one with
// the letters its file saved (edited since, so its box is theirs), one kept upright, one with a leading backslash; a part's text and its imported note, its tab
// over a pad and its line on Multi. "far", on a sheet, and "cap", on the board, are shown by labels that no edit of them
// touches: the worker is sent that part's row, or that sheet, and keeps the label's row.
function lettered() {
  const project = dense(16), [board] = project.documents, x = 55, item = (kind, id, fields) => ({id, kind, angle: 0, ...fields}), label = (id, y, text, more) => item("label", id, {layer: "Top", x, y, size: 1.5, text, ...more});
  const letter = Buffer.alloc(8 + 4 + 64); [1, 0, 4].forEach((n, k) => letter.writeUInt32LE(n, 4 * k)); [[0, 0], [5e5, 0], [5e5, 6e5], [0, 6e5]].flat().forEach((n, k) => letter.writeDoubleLE(n, 12 + 8 * k));
  const pad = (number, px, layer) => ({number, x: px, y: 0, w: 1, h: 1, shape: "rect", layer});
  project.library.push({id: "tabbed", name: "Tabbed", footprint: {name: "Tabbed", pads: [pad("1", 0, "Top"), pad("2", 8, "Top")], shapes: [
    {kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: rect(0, -.4, 3, .4)}, {kind: "path", layer: "Multi", width: .3, points: [[8, 0], [8, 3]]}, {kind: "text", layer: "Top", x: 0, y: 2.5, angle: 0, size: 1.2, text: ".Designator"}]}});
  board.outline = rect(0, 0, 85, 40);
  board.items.push(label("shows", 4, "=C1.Value"), label("far shown", 7, "{R9.Value}"), label("own field", 10, "{C1.X} {C1.Rotation} {C1.Layer} .Revision", {size: 1}), label("upright", 14, "gjpqy", {angle: 180, x: x + 10, upright: true}), label("bar", 17, "\\RESET"),
    label("saved", 20, "AAAA", {size: 2, font: "truetype", family: "None", sourceTextBox: {letterSet: 0, text: "AAA", font: "truetype", mode: "baseline", family: "None", bold: false, italic: false, width: 4, height: 2, size: 2}}),
    item("part", "cap", {def: "none", ref: "C1", value: "1u", x: 80, y: 36, layer: "Top", pinNets: {}}),
    item("part", "tabbed", {def: "tabbed", ref: "J1", value: "", x: 57, y: 27, layer: "Top", pinNets: {1: "GND", 2: "GND"}, boardLabels: [{field: "ref", at: [0, 8], angle: 0, size: 1.6, layer: "Top"}]}),
    ...["Top", "Bottom"].map((layer, k) => P.make(rect(52, 1, 83, 39), {id: "text " + layer, net: "GND", layer, pourIndex: 5 + k, removeDeadCopper: false})));
  board.pcbDrawing = {annotations: {}, letterSets: [{65: [6e5, letter.toString("base64")]}]};
  project.parameters = {Revision: "A"};
  project.documents.push({...A.sheet("schematic", "Far"), id: "far", items: [item("part", "far part", {def: "std-r", ref: "R9", value: "1k", x: 0, y: 0})]});
  return signed(project);
}
// A board with a clearance rule measured from one of its parts, and one measured from a hole. (edge: the board outline
// clearance is measured from the part instead, and keeps the pours farther from the edge than they were drawn.)
function measured(edge) {
  const project = dense(16), [board] = project.documents, of = type => WaffleRules.create().list.find(t => t.type === type), all = {languageVersion: 1, source: "object"};
  board.items.push({id: "hole", name: "MH1", kind: "pad", layer: "Multi", net: "", x: 30, y: 20, w: 2, h: 2, shape: "circle", drill: 2, plated: false, holeOnly: true, number: "MH1"});
  board.items.find(i => i.kind === "part").ref = "U1";
  const near = (name, priority, gap) => ({...of("clearance"), id: name, name: "Near " + name, enabled: true, priority, scope: {languageVersion: 1, source: "object near " + name + " within 3 mm"}, scope2: all, gap});
  const first = edge ? {type: "boardOutlineClearance", id: "U1", name: "Near U1", enabled: true, priority: 1, scope: near("U1").scope, gap: 1.5} : near("U1", 1, .4);
  WaffleRules.store(board, project, {...WaffleRules.create(), netClasses: {}, diffPairs: [], list: [first, near("MH1", 2, .5), {...of("clearance"), id: "gap", name: "Gap", enabled: true, priority: 3, scope: all, scope2: all, gap: .2}]});
  return signed(project);
}
const boards = [["generated", () => dense(24), 30], ["lettered", lettered, 34], ["census", census, 32], ["named", named, 20], ["imported", imported, 24], ["measured", () => measured(false), 20], ["edge", () => measured(true), 12], ["example", () => WaffleParts.example(), 14],
  ...["import/demo.kicad_pcb", "census/kicad/census.kicad_pcb"].map(f => [f, () => load(path.join(__dirname, "../fixtures", f)), 14]),
  ...(quick ? [] : ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"].map(f => path.join(corpus, f)).filter(f => fs.existsSync(f)).map(f => [path.basename(f), () => load(f), 8]))];

// ---- A session ---------------------------------------------------------------------------------
async function session(name, project, steps) {
  const board = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d])), r = random(steps + board.items.length);
  WaffleSignals.attach(project);
  if (!board.items.some(i => i.kind === "polygon" && !i.cutout)) board.items.push(P.make((board.outline?.length > 2 ? board.outline : rect(0, 0, 60, 40)).map(p => [...p]), {id: "gnd", net: "GND", layer: "Top"}));
  if (!board.pcbDrawing?.pourSignatures) P.apply(board, defs, {project, reuse: false});
  let revision = 0, fresh = 0;
  let turn = 0, hand = null, other = null; // (other: a document shown in place of the board)
  const listeners = new Set(), previous = [], future = [], emit = source => { revision++; for (const fn of listeners) fn({source}); };
  const host = {project: () => project, doc: () => other ?? board, defs: () => defs, revision: () => revision, drag: () => hand, on(event, fn) { if (event === "change") listeners.add(fn); }, onEdit(fn) { listeners.add(fn); }, info() {},
    edit(fn) { U.checkpoint(previous, future, U.mark(project)); fn(); J.record(project); emit(); }, derive(fn) { fn(); J.record(project); emit("pours"); }};
  // A drag's pause, and what is solved ahead at it (WaffleAdaptive, WaffleAdaptiveSensors).
  let pause = null, ahead = null;
  G.WaffleAdaptiveSensors = {onDragPause(fn) { pause = fn; return () => { pause = null; }; }};
  G.WaffleAdaptive = {enabled: () => true, cancelSpeculation() {}, speculate({run}) { let value; ahead = Promise.resolve(run()).then(r => value = r); return {promise: ahead, status: () => value ? "resolved" : "pending", peek: () => value}; }};
  G.WaffleKernelHost?.provide?.("adaptive", G.WaffleAdaptive);
  const go = n => { assert.ok(U.jump(previous, future, U.mark(project), n)); emit(); };
  const one = kinds => { const list = board.items.filter(i => kinds.includes(i.kind) && !i.cutout); return list[Math.floor(r() * list.length)]; };
  const shift = i => { const d = r() < .5 ? .25 : r() / 3; if (i.points) i.points = i.points.map(([x, y]) => [x + d, y - d]); else { i.x += d; i.y -= d; } };
  const live = () => board.items.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved), size = p => { const [a, b, c, d] = A.bounds(p.points); return (c - a) * (d - b); };
  const copper = ["track", "via", "pad", "part"], nets = [...new Set(board.items.map(i => i.net).filter(Boolean)), "NEW"];
  const prefer = (on = !WaffleSchAppearance.singleNegation()) => WafflePrefs.set("schematic.singleNegation", on), landed = async () => { assert.ok(P.live.busy, name + ": a refill is asked for"); while (P.live.busy) await new Promise(setImmediate); };
  const row = id => board.items.find(i => i.id === id), far = project.documents.find(d => d.id === "far")?.items[0];
  const edits = {
    // What an object's text shows, and the net its copper has, without an edit of that object ("lettered").
    ...(name === "lettered" && {
      "a shown part's value": () => host.edit(() => { row("cap").value = "4.7u/25V"; }), "a shown part's side": () => host.edit(() => { row("cap").layer = "Bottom"; }),
      "a sheet's shown value": () => host.edit(() => { far.value = "4.75k 1%"; }), "a project parameter": () => host.edit(() => { project.parameters = {Revision: "B27"}; }),
      "a part's designator": () => host.edit(() => { row("tabbed").ref = "J1234"; }), "the net of a tab's pad": () => host.edit(() => { row("tabbed").pinNets = {1: "A", 2: "GND"}; }), "the net of a Multi line's pad": () => host.edit(() => { row("tabbed").pinNets = {1: "A", 2: "PWR"}; }),
      // (switched as in Preferences, which is no edit: nothing but the preference asks for the refill)
      "a preference": async () => { prefer(); await landed(); }, "a preference, the state asked before": async () => { assert.equal(P.state(board, defs), "source"); prefer(); await landed(); },
      "a preference while the worker fills": async () => {
        const from = sent.length;
        asked = () => prefer(); host.edit(() => { row("bar").x += .5; }); P.live.schedule(); await landed();
        assert.ok(sent.slice(from).filter(m => m.type === "refill").length > 1, "what was lettered the other way is not taken");
      },
      "saved letters": () => host.edit(() => { board.pcbDrawing = {...board.pcbDrawing, letterSets: [{65: [9e5, board.pcbDrawing.letterSets[0][65][1]]}]}; }),
      "a value shown again": () => host.edit(() => { row("cap").value = "9"; }), upright: () => host.edit(() => { row("upright").upright = false; })
    }),
    move: () => host.edit(() => shift(one(copper))),
    several: () => host.edit(() => { for (let k = 0; k < 6; k++) shift(one(copper)); }),
    add: () => host.edit(() => { const i = one(["via", "track"]) ?? one(copper), next = {...structuredClone(i), id: "new" + ++fresh}; board.items.push(next); shift(next); }),
    between: () => host.edit(() => { const next = {...structuredClone(one(copper)), id: "new" + ++fresh}; shift(next); board.items.splice(board.items.length >> 1, 0, next); }),
    remove: () => host.edit(() => { board.items.splice(board.items.indexOf(one(copper)), 1); }),
    undo: () => previous.length ? go(-1) : edits.move(), redo: () => future.length ? go(1) : edits.move(),
    net: () => host.edit(() => { one(["track", "via", "pad"].filter(k => board.items.some(i => i.kind === k))).net = nets[Math.floor(r() * nets.length)]; }),
    layer: () => host.edit(() => { const i = one(["track"]) ?? one(["part"]); i.layer = i.layer === "Top" ? "Bottom" : "Top"; }),
    repour: () => host.edit(() => P.apply(board, defs, {project, reuse: false})),
    outline: () => host.edit(() => { const p = one(["polygon"]); p.points = p.points.map(([x, y], k) => k ? [x, y] : [x + .3, y + .3]); }),
    // A row longer than a message, whose points follow in pieces: the smallest pour's, whose refills are slow after it.
    // This edit and those below it are made once.
    long: () => host.edit(() => { const p = live().reduce((a, b) => size(b) < size(a) ? b : a), [x, y] = p.points[0]; p.points = [...p.points, ...Array.from({length: 9000}, (_, k) => [x + .5 * Math.sin(k / 3000), y + .5 * k / 9000])]; }),
    // The rules of the project, so every pour is refilled: before any is taken away.
    rule: () => host.edit(() => { const set = WaffleRules.defaults(); set.defaults.clearance = .23 + Math.floor(r() * 3) / 20; WaffleRules.store(board, project, set); }),
    // A pour's copper that is left on the board when its pour is gone, shelved or a cutout is no reader's. The largest
    // pour stays, and nothing as large on its layer becomes a cutout, so there is copper to the end.
    ...Object.fromEntries([["gone", (p, k) => board.items.splice(k, 1)], ["shelved", p => { p.shelved = true; }], ["cutout", p => { p.cutout = true; }]].map(([what, change]) => [what, () => {
      const all = live(), most = all.reduce((a, b) => size(b) > size(a) ? b : a);
      const pours = all.filter(p => p.layer !== most.layer || size(p) < size(most)); if (all.length < 3 || !pours.length) return edits.move();
      const p = pours[Math.floor(r() * pours.length)]; host.edit(() => change(p, board.items.indexOf(p)));
    }])),
    each: () => host.edit(() => { for (let k = 0; k < 10; k++) shift(board.items[turn++ % board.items.length]); }),
    replace: () => host.edit(() => { board.items = structuredClone(board.items); project.library = [...project.library]; })
  };
  sent = []; answers = [];
  P.live.setMode("live"); WaffleFollowHost.attach(host); P.live.attach(host); P.live.useWorker(true);
  const names = Object.keys(edits), told = [], anchor = board.items.find(i => i.ref === "U1");
  // The copper and the signatures are those of a full repour of the board as it is.
  const repoured = change => {
    const copy = structuredClone(project), full = copy.documents.find(d => d.kind === "pcb"); change?.(full);
    WaffleSignals.attach(copy); return {full, result: P.apply(full, new Map(copy.library.map(d => [d.id, d])), {project: copy, reuse: false})};
  };
  const whole = what => {
    const {full} = repoured();
    // (the copper and the signature of a pour that was taken away stay on the board)
    const signs = full.pcbDrawing.pourSignatures, signatures = board.pcbDrawing.pourSignatures, poured = board.pcbDrawing.pours.filter(r => r.polygon == null || r.polygon in signs);
    assert.deepEqual(JSON.parse(JSON.stringify(poured)), JSON.parse(JSON.stringify(full.pcbDrawing.pours)), name + ", " + what + ": the copper of a full repour");
    assert.deepEqual(Object.fromEntries(Object.keys(signs).map(id => [id, signatures[id]])), signs, name + ", " + what + ": signed as a full repour signs it");
  };
  // An object in the hand is solved ahead of its drop, over the board at rest: the worker measures a rule from where the
  // drag holds the part or the hole, and says which rule would stop the pours there.
  const held = async (id, change) => {
    const {client} = P._internal.keptState().live, item = structuredClone(board.items.find(i => i.id === id)); change(item);
    const ahead = await client.speculate(board, {overlay: [{id, item}], removed: [], defs, project, known: new Set(live().map(p => p.id)), failed: P.failures(board), journal: J});
    const {full, result} = repoured(copy => { copy.items[copy.items.findIndex(i => i.id === id)] = item; }), reasons = list => (list ?? []).map(f => [f.id, f.reason]).sort();
    assert.ok(ahead?.ids.length, name + ": solved ahead of the drop of " + id); assert.deepEqual(reasons(ahead.failed), reasons(result.failed));
    if (!result.failed.length) assert.deepEqual(ahead.drawing.pourSignatures, full.pcbDrawing.pourSignatures, name + ": signed as the drop of " + id + " signs it");
    return result.failed.length;
  };
  // An object is dragged, held still and dropped: the copper solved ahead at the pause is taken at the drop. The board the
  // worker holds is then still the page's: the next refill reads nothing of the drag.
  // switched: the negation preference is switched between the two, and what was solved ahead is not taken.
  const drag = async (id, how, change, switched = false) => {
    const item = row(id), was = structuredClone(item), what = "the drop of " + id + ", " + how, {hits} = P.live.speculativeStats(), put = to => { for (const k of Object.keys(item)) delete item[k]; Object.assign(item, structuredClone(to)); };
    hand = {kind: "move", before: U.mark(project), items: [item], lastDelta: [1, 0]}; change(item); pause({type: "pause"}); assert.ok(await ahead, name + ": solved ahead of " + what);
    put(was); if (switched) prefer(); hand = null; host.edit(() => change(item));
    assert.equal((await P.settle(board, defs, {project})).state, "current", what); assert.equal(P.live.speculativeStats().hits, hits + !switched, name + (switched ? ": not taken at " : ": taken at ") + what); whole(what);
    edits.move(); assert.equal((await P.settle(board, defs, {project})).state, "current", what); whole("an edit after " + what);
  };
  const drawn = () => P.tiles.displayPours(board, defs, {project}).filter(x => x.polygon != null);
  // Once something failed, copper marked unverified is never drawn; any other pour that has copper is, until its refill
  // lands too.
  const seen = what => {
    if (!WaffleFollow.fault("refill", board) && !Object.keys(P.failures(board)).length) return;
    const marked = WaffleCopper.unverified(board.pcbDrawing) ?? [], shown = new Set(drawn().map(x => x.polygon));
    for (const {id} of live()) if (board.pcbDrawing.pours.some(x => x.polygon === id))
      assert.equal(shown.has(id), !marked.includes(id), name + ", " + what + ": " + id + (shown.has(id) ? " is drawn and not verified" : " is verified and not drawn"));
  };
  const idle = async (what = "a refill") => { P.live.schedule(); do { seen(what); await new Promise(setImmediate); } while (P.live.busy || P.tiles.busy); seen(what + ", at rest"); };
  // Whether a point is on the copper a list draws: a tile that is shown stands for what is stored under it.
  const inside = (x, y, rings) => rings.reduce((on, ring) => P._internal.pointInRing(x, y, ring) === 1 ? !on : on, false);
  const covers = (list, id, x, y) => {
    const own = list.filter(q => q.polygon === id), patch = own.find(q => q.patch)?.patch, {grid: g} = patch ?? {};
    const t = g && Math.floor(((y - g.oy) * g.S - g.gy0) / g.TS) * g.cols + Math.floor(((x - g.ox) * g.S - g.gx0) / g.TS);
    return patch?.shown.has(t) ? inside(x, y, patch.tiles.get(t) ?? []) : own.some(q => !q.patch && inside(x, y, P.rings(q)));
  };
  // Round an object in the hand, and where it was, each pour that is drawn has the copper of a full repour of the board
  // as it is now. (Not asked within .05 mm of an edge: the tiles and the whole pour round a curve each their own way.)
  const follows = (what, spots) => {
    const shown = drawn(), {full} = repoured(), wrong = [];
    for (const {id} of live()) if (shown.some(q => q.polygon === id)) for (const [X, Y] of spots) for (let k = 0; k < 16; k++) {
      const x = X + k % 4 * .3 - .45, y = Y + (k >> 2) * .3 - .45, truth = covers(full.pcbDrawing.pours, id, x, y);
      if ([[.05, 0], [-.05, 0], [0, .05], [0, -.05]].some(([a, b]) => covers(full.pcbDrawing.pours, id, x + a, y + b) !== truth)) continue;
      if (covers(shown, id, x, y) !== truth) wrong.push([id, +x.toFixed(2), +y.toFixed(2), truth]);
    }
    assert.deepEqual(wrong, [], name + ", " + what + ": the copper round the object in the hand");
  };
  // An object is dragged: the canvas keeps the pours, and those that are drawn follow it.
  // (near: other places to look at; own: not the object's, as tiles built during a drag start from where it is by then.)
  const dragged = async (what, item = one(["track", "via"]), near = [], own = true) => {
    if (!drawn().length) return;
    const spot = () => item.points ? item.points[0] : [item.x, item.y], from = [...spot()], was = structuredClone(item);
    for (let k = 0; k < 400 && !P.tiles.state; k++) await new Promise(ok => setTimeout(ok, 5));
    hand = {kind: "move", before: U.mark(project), items: [item], lastDelta: [1, 0]};
    for (let k = 0; k < 3; k++) {
      assert.ok(P.tiles.dragVisible(board), name + ", " + what + ": the canvas keeps the pours");
      shift(item); P.tiles.schedule([item.id]); seen(what); while (P.tiles.busy) await new Promise(setImmediate); seen(what); follows(what, [...own ? [from, spot()] : [], ...near]);
    }
    const to = structuredClone(item); for (const k of Object.keys(item)) delete item[k]; Object.assign(item, was);
    hand = null; host.edit(() => Object.assign(item, to));
  };
  // The refill of this edit fails as a whole: it gives no result, or (lost) its worker is gone.
  const broken = async (edit, lost = false) => {
    const {client} = P._internal.keptState().live, {refill} = client;
    client.refill = async () => { client.refill = refill; throw Object.assign(Error("a real fault"), lost && {code: "service-failed"}); };
    try { await edit(); await idle(); } finally { client.refill = refill; }
  };
  // What is drawn, and what outputs take, is the copper of a full repour of the board as it is, or it is left out.
  const honest = what => {
    const {full, result} = repoured(), none = new Set([...result.failed.map(f => f.id), ...result.blocked]), shown = drawn(), text = list => JSON.stringify(list);
    const of = (list, id) => list.filter(x => x.polygon === id);
    for (const id of new Set(shown.map(x => x.polygon))) if (live().some(p => p.id === id)) {
      assert.ok(!none.has(id), name + ", " + what + ": " + id + " cannot be filled and is drawn");
      assert.equal(text(of(shown, id)), text(of(full.pcbDrawing.pours, id)), name + ", " + what + ": the copper drawn for " + id);
    }
    // (which pours differ, not their copper)
    const same = (list, at) => assert.deepEqual(live().map(p => p.id).filter(id => text(of(list, id)) !== text(of(full.pcbDrawing.pours, id))), [], name + ", " + what + ": " + at);
    const quick = P.outputCopper(board, defs, {project, solve: false});
    if (quick.state === "pending") assert.equal(quick.regions, null); else same(quick.regions, "the copper of the outputs, " + quick.state);
    if (!none.size && quick.state === "pending") same(P.outputCopper(board, defs, {project}).regions, "the copper filled for the outputs");
    if (quick.state === "current") assert.equal(shown.length, full.pcbDrawing.pours.filter(x => x.polygon != null).length, name + ", " + what + ": all of it is drawn");
    return quick.state;
  };
  // This edit pours the whole board, the core fails once in it, at this solve, and the run goes on.
  const fails = (calls, edit = () => shift(one(copper))) => {
    const core = P._internal.core, {solve} = core; let result;
    core.solve = task => { if (!calls--) throw Error("a fault of its own"); return solve(task); };
    try { host.edit(() => { edit(); result = P.apply(board, defs, {project, reuse: false}); }); } finally { core.solve = solve; }
    if (calls < 0) assert.ok(result.failed.some(f => f.reason.includes("a fault of its own")));
  };
  const repour = () => P.repour(board, defs, {project}, fn => host.edit(fn), () => {});
  // However a pour that failed is drawn again, the first drag after it finds its copper as it is: the tiles leave it out
  // while it is hidden, and lack what moved in the edit that failed.
  const recovered = async where => {
    const {id, ...home} = structuredClone(board.items.find(i => i.kind === "via" && i.net === "A"));
    const undo = async (n = -1) => { await idle(); go(n); }, back = (away, home) => async () => { host.edit(away); await idle(); await home(); };
    const ways = {
      "an edit": () => host.edit(() => shift(row(id))), "Repour All": repour, "that pour filled alone": () => host.edit(() => P.apply(board, defs, {project, only: ["top"]})),
      undo: () => undo(), "undo, redo and Repour All": async () => { await undo(); await undo(1); await idle(); await repour(); },
      "shelving, back and Repour All": back(() => { row("top").shelved = true; }, async () => { host.edit(() => { delete row("top").shelved; }); await idle(); await repour(); }),
      "deleting, and undo of it all": back(() => { board.items.splice(board.items.indexOf(row("top")), 1); }, async () => { await undo(); await undo(); }),
      "Repour All with another document shown": async () => { other = {id: "other", kind: "schematic", items: []}; emit(); await repour(); other = null; emit(); }
    };
    if (!row("beside")) host.edit(() => board.items.push({...home, id: "beside", net: "BESIDE", y: home.y + .9}));
    for (const way of Object.keys(ways)) for (const built of ["before the failure", "while it was hidden", "before the failure, at once"]) {
      const what = "a drag after " + way + ", " + where + ", tiles built " + built, hidden = () => !drawn().some(x => x.polygon === "top"), spot = () => [row("beside").x, row("beside").y + .2], at = spot();
      host.edit(() => Object.assign(row(id), home)); await idle(); await repour(); await idle(); fails(0, () => { row("beside").x += at[0] > home.x ? -.3 : .3; }); await idle(); assert.ok(hidden(), what + ": the pour failed");
      if (built === "while it was hidden") { P.tiles.enable(false); P.tiles.enable(true); P.tiles.rebuild(); await idle(); assert.deepEqual(P.tiles.state.left, ["top"], what); }
      await ways[way](); if (!built.endsWith("at once")) { await idle(); assert.ok(!hidden(), what + ": it is drawn"); } // (at once: before the refill of that edit)
      await dragged(what, row(id), [at, spot()], !built.endsWith("at once")); await idle();
    }
  };
  // Random edits between refills that fail as a whole, pours that fail alone, pours filled alone and a rule that cannot
  // be asked. Nothing waits for the copper in between (P.settle), which would repour all.
  const faulty = async rounds => {
    const twin = board.items.filter(i => i.kind === "part")[2], {ref} = twin, seen = {}, pick = list => list[Math.floor(r() * list.length)];
    const some = () => pick([edits.move, edits.several, edits.net, edits.add, edits.undo])();
    const ways = {
      edit: some, drag: () => dragged("a drag between faults"), broken: () => broken(edits.several), lost: () => broken(edits.several, true),
      "rule off": () => host.edit(() => { twin.ref = "U1"; }), "rule on": () => host.edit(() => { twin.ref = ref; }),
      "one fails": () => fails(Math.floor(r() * 4)),
      "repour all, drag": async () => { await repour(); await idle(); await dragged("a drag after Repour All"); },
      "one filled": () => {
        const hidden = new Set(live().map(p => p.id)); for (const x of drawn()) hidden.delete(x.polygon);
        const {id} = pick(live()); let filled; host.edit(() => { filled = P.apply(board, defs, {project, only: [id]}); });
        const done = new Set(Object.entries(filled.stats.polygons).filter(([, p]) => !p.failed).map(([id]) => id));
        for (const x of drawn()) assert.ok(!hidden.has(x.polygon) || done.has(x.polygon), name + ": " + x.polygon + " was hidden, was not filled and is drawn after " + id + " alone was");
      }
    };
    for (let k = 0; k < rounds; k++) { const way = pick(Object.keys(ways)); await ways[way](); await idle(way); const state = way + ": " + honest("fault round " + k + ", " + way); seen[state] = (seen[state] || 0) + 1; }
    host.edit(() => { twin.ref = ref; }); await idle();
    assert.equal((await P.settle(board, defs, {project})).state, "current"); honest("the faults are over"); whole("the faults are over");
    return seen;
  };
  // While two parts have the name a rule is measured from, the worker says which rule stopped the pours and they keep
  // their copper; edits made meanwhile, more than a short journal keeps, are in the copper once the rule can be asked.
  const stopped = async round => {
    const twin = board.items.filter(i => i.kind === "part")[1 + round], {ref} = twin, before = JSON.stringify(board.pcbDrawing.pours), from = answers.length;
    // A refill failed as a whole before the rule did: that fault ends with the next refill that runs to its end.
    await broken(() => edits.move()); assert.equal(P.stateOf(board, defs).failed, "a real fault");
    const refused = async () => { assert.equal((await P.settle(board, defs, {project})).state, "pending"); const left = WaffleCopper.unverified(board.pcbDrawing), of = pours => JSON.stringify(pours.filter(x => left.includes(x.polygon))); assert.equal(of(board.pcbDrawing.pours), of(JSON.parse(before)), name + ": they keep their copper"); };
    host.edit(() => { twin.ref = "U1"; }); await idle(); await refused(); assert.equal(P.stateOf(board, defs).failed, null, "the rule stops the pours, not the fault before it");
    const tried = answers.slice(from).filter(m => m.type === "result").map(m => m.result), failed = tried.find(r => r.ids.length)?.failed ?? [];
    assert.ok(failed.length > 1, name + ": the worker tried the pours"); assert.ok(failed.every(f => /^a design rule could not be applied \(Near U1.*Choose a unique object/.test(f.reason)), JSON.stringify(failed));
    // (a pour that now waits for a stopped one keeps the failure of its own last try)
    assert.deepEqual(Object.entries(P.failures(board)).filter(([, f]) => f.reason !== "a real fault").map(([id]) => id).sort(), live().map(p => p.id).filter(id => failed.some(f => f.id === id)).sort());
    for (let k = 0; k < 4 + round; k++) { [edits.move, edits.several, edits.net][k % 3](); await idle("an edit beside stopped pours"); await refused(); }
    if (name === "edge") { assert.ok(drawn().some(x => x.polygon === "inner"), "the rule does not reach this pour"); await dragged("a drag beside stopped pours"); await idle(); }
    host.edit(() => { twin.ref = ref; });
    assert.equal((await P.settle(board, defs, {project})).state, "current"); assert.deepEqual(P.failures(board), {});
    assert.notEqual(JSON.stringify(board.pcbDrawing.pours), before); whole("asked again, round " + round);
  };
  for (let k = 0; k < Math.max(steps, names.length); k++) {
    const what = k < names.length ? names[k] : name === "census" ? "each" : names[Math.floor(r() * (names.length - 7))], from = sent.length, filled = answers.length;
    await edits[what]();
    const out = await P.settle(board, defs, {project});
    assert.equal(out.state, "current", name + ": " + what);
    told.push(what);
    if (what === "rule") for (const id of ["own net", "nested"].filter(id => board.items.some(i => i.id === id))) assert.ok(answers.findLast(m => m.type === "result").result.ids.includes(id), name + ": the rule refills " + id);
    if (name === "lettered" && k < names.indexOf("move")) {
      assert.ok(answers.slice(filled).some(m => m.type === "result" && m.result?.ids.some(id => id.startsWith("text "))), "the worker fills again for " + what);
      if (/^a (shown part|value)/.test(what) && k) assert.deepEqual(sent.slice(from).filter(m => m.rows).flatMap(m => m.rows.map(i => i.id)), ["cap"], what + ": that row alone is sent");
    }
    if (name === "lettered" || ["generated", "imported", "measured", "edge"].includes(name) && k % 5 === 0) whole(what);
    if (name === "lettered" && !k) {
      const by = (x, y) => i => { if (i.points) i.points = i.points.map(p => [p[0] + x, p[1] + y]); else { i.x += x; i.y += y; } }, near = kind => board.items.filter(i => i.kind === kind && !i.keepout).find(i => (i.x ?? i.points[0][0]) > 6 && (i.y ?? i.points[0][1]) > 6).id;
      await drag("cap", "moved", by(-7.123, 0)); await drag("cap", "turned", i => { i.angle = 90; }); await drag("cap", "flipped", i => { i.layer = "Bottom"; }); await drag("cap", "flipped back", i => { i.layer = "Top"; });
      for (const how of ["the preference switched", "the preference switched back"]) await drag("cap", how, by(.4, .3), true);
      for (const id of ["tabbed", "shows", "own field", "void", "text Top", near("via"), near("pad"), near("track"), near("part"), board.items.find(i => i.keepout).id]) await drag(id, "moved", by(.4, .3));
    }
    if (["measured", "edge"].includes(name) && [2, 8].includes(k)) {
      for (const id of [anchor.id, "hole"]) assert.equal(await held(id, i => { i.x += 1.5; i.y += .5; }), 0);
      assert.ok(await held(board.items.filter(i => i.kind === "part")[1].id, i => { i.ref = "U1"; }));
      await stopped(k === 8 ? 1 : 0);
      if (k === 8) { const seen = await faulty(rounds); if (process.argv.includes("--rounds")) console.log(seen); }
    }
  }
  if (name === "edge") { await recovered("with workers"); P.live.useWorker(false); await recovered("in the page"); }
  P.live.reset(); delete G.WaffleAdaptive; G.WaffleKernelHost?.provide?.("adaptive", null); delete G.WaffleAdaptiveSensors; prefer(true);
  return {sent, answers, told, rows: board.items.length};
}

// The box a changed row dirties, read from the packed row's own points, is the plain row's.
{
  const {library, documents: [board]} = census(), defs = new Map(library.map(d => [d.id, d])), packed = WafflePackedBoard.make(1), box = P._internal.itemBox;
  for (const row of board.items) assert.deepEqual(box(packed.add(row), defs), box(row, defs), "the box of " + row.id);
}

// The slot of a pad without a barrel is cleared along its length, and a via's land has the corners of its own ratio: held
// to the board, since every worker below reads the two by the same code.
{
  const [board] = signed(dense(16)).documents, row = id => board.items.find(i => i.id === id), {x, y, slotLength} = row("slot"), via = row("corners");
  const copper = x => board.pcbDrawing.pours.filter(r => r.polygon === "own net").some(r => WafflePCBPours.contours(r).filter(c => P._internal.pointInRing(x, y, c) > 0).length % 2);
  for (const side of [-1, 1]) assert.deepEqual([.1, .5].map(d => copper(x + side * (slotLength / 2 + d))), [false, true], "the pour ends at the slot's clearance");
  assert.equal(WaffleResolvedLand.geometry(via, "Top").r, via.diameter * via.roundrectRadiusRatio);
}

require("../support/async-suite.cjs")(async () => {
  for (const [name, read, steps] of boards) {
    if (only && name !== only) continue;
    const {sent, answers, rows} = await session(name, read(), steps), refills = sent.filter(m => m.type === "refill").length, results = answers.filter(m => m.type === "result" && !m.speculative);
    assert.ok(refills > steps / 3 && results.length === refills && results.every(m => !m.error), name + ": " + refills + " refills, " + results.length + " answers " + results.map(m => m.error || "").join(""));
    const copper = answers.filter(m => m.type === "regions").length, types = new Set(sent.map(m => m.type));
    assert.ok(copper >= steps / 3, name + ": copper changed: " + copper);
    if (name === "generated") for (const type of ["items", "replace", "append", "remove", "insert", "field", "reset"]) assert.ok(types.has(type), name + " sent " + type);
    const compare = async (label, options, tree, how = true) => { const {got, bytes} = await again(sent, options, tree); assert.deepStrictEqual(settled(got, how), settled(answers, how), name + ": " + label); return bytes; };
    assert.equal(await compare("the rows held plain", {plain: true}), null, "no table is made for them");
    const held = await compare("a journal of two steps", {journal: 1}, app, false);
    if (name === "named") assert.ok(!results[0].result.ids.includes("corner"), "copper signed over the names of the file is current");
    if (name === "census") await compare("the rare shapes loose, as shipped", {many: "undefined"});
    if (name === "generated") await compare("the rows held plain, a journal of two steps", {plain: true, journal: 1}, app, false);
    assert.ok(held.rows >= rows && held.rows <= rows + 2, name + ": the tables hold the board's rows and the journal's: " + held.rows + " for " + rows);
    if (against) await compare("the other tree's worker", {}, against);
    console.log("  " + name + ": " + sent.length + " messages, " + refills + " refills, " + copper + " messages of copper, the same from every worker");
  }
  console.log("live pour, packed rows: passed");
});
