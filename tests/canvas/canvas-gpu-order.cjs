"use strict";
// The order of tied layers the GPU renderer keeps over an edit (canvas-gpu.js scope, orderStands).
// Layers that tie in PCB.order paint in the order the objects in view are met, which the renderer
// asks of the reference painter; after an edit of objects that paint only on layers with a rank of
// their own it keeps the order it has. Seeded random edits run through the real undo journal
// (moves in and out of view, new and removed objects, layer changes, the list reordered, a field
// of the board, undo and redo, with the view panned and layers hidden in between, and the selection changed:
// a chosen object of a batch is met where it stands), on a small board and on one of thousands of objects;
// after every step the kept order must equal the order a renderer that kept nothing gets.
// Run: node tests/canvas/canvas-gpu-order.cjs [--quick]
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "pcb-appearance", "resolved-geometry-curves", "spatial", "undo-store", "edit-summary"]) require(appFile(m + ".js"));
const PCB = WafflePCBAppearance, U = WaffleUndoStore, J = WaffleJournal, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const coreCode = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-core.js"), "utf8");
const gpuCode = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8"), sceneExport = "{render, damage, stats,";
assert.ok(gpuCode.includes(sceneExport));
// The renderer's own scope(), with the real change summary and journal.
function renderer() {
  const context = vm.createContext({Waffle, WaffleLayers, WafflePCBAppearance, WaffleSpatial, WaffleEditSummary, WaffleJournal, WaffleCanvas: {registerRenderer() {}, resizeBacking(c, w, h) { c.width = w; c.height = h; }}});
  vm.runInContext(coreCode, context);
  vm.runInContext(gpuCode.replace(sceneExport, "{scope, render, damage, stats,"), context);
  return context.WaffleCanvasGPU.scope;
}

function run(size, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const doc = Waffle.sheet("pcb", "Tied layers"), project = {documents: [doc], library: []}, defs = new Map();
  const MECH = ["Mechanical 1", "Mechanical 2", "Mechanical 3", "Mechanical 7"], COPPER = ["Top", "Bottom"];
  let uid = 0;
  const at = () => [r() * 80 - 40, r() * 60 - 30];
  const make = {
    via: () => { const [x, y] = at(); return {id: "v" + (++uid), kind: "via", x, y, diameter: .6, drill: .3, layer: "Multi", net: "N"}; },
    track: () => { const [x, y] = at(); return {id: "t" + (++uid), kind: "track", layer: pick(COPPER), width: .2, net: "N", points: [[x, y], [x + 1, y]]}; },
    graphic: () => { const [x, y] = at(); return {id: "g" + (++uid), kind: "graphic", layer: pick([...MECH, "Top Silk"]), width: .1, points: [[x, y], [x + 1, y]]}; }};
  doc.items = [];
  for (let k = 0; k < size; k++) doc.items.push(make[k % 7 === 0 ? "graphic" : k % 2 ? "track" : "via"]());
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  // The painter's answers, as canvas.js gives them: the layers an object paints, and the layers of
  // the objects in view in the order they are met, by rank.
  const boxOf = i => i.points ? [Math.min(...i.points.map(p => p[0])), Math.min(...i.points.map(p => p[1])), Math.max(...i.points.map(p => p[0])), Math.max(...i.points.map(p => p[1]))] : [i.x, i.y, i.x, i.y];
  const inside = (i, v) => { const b = boxOf(i); return !(b[0] > v[2] || b[1] > v[3] || b[2] < v[0] || b[3] < v[1]); };
  const paintLayers = (d, f, i) => { const layer = WaffleLayers.boardLayer(i); return [layer, ...PCB.traceOpenings(i, layer).map(o => o.layer)]; };
  // Some objects are drawn in batches, whose layers the painter meets after every object drawn on its
  // own; a chosen (selected) one is drawn on its own, where it stands (canvas.js collectBoardLayers).
  const batched = i => i.kind !== "track" && +i.id.slice(1) % 3 === 0;
  const chosen = (i, opts) => i.id === opts.selected || !!opts.selectedIds?.has(i.id);
  function painter(counter) {
    let first = null;
    return {paintLayers, firstMet: () => first, itemBox: (d, f, i) => boxOf(i), query: (d, f, viewport) => doc.items.filter(i => inside(i, viewport)),
      paintOrder(d, f, opts, candidates, viewport) {
        counter.asked++;
        // (With where each layer is first met, as an index of the candidates, a batch's after them all.)
        const names = new Set(), tail = [], met = new Map();
        candidates.forEach((i, k) => {
          if (inside(i, viewport)) for (const layer of paintLayers(d, f, i)) {
            if (!PCB.visible(layer, i, opts)) continue;
            if (batched(i) && !chosen(i, opts)) tail.push(layer);
            else if (!names.has(layer)) { names.add(layer); met.set(layer, k); }
          }
        });
        for (const layer of tail) if (!names.has(layer)) { names.add(layer); met.set(layer, candidates.length); }
        first = {met, candidates};
        return [...names].sort((a, b) => PCB.layerRank(a, opts, opts.flipped) - PCB.layerRank(b, opts, opts.flipped));
      }};
  }
  // The scene's layers: one for every layer an object of the board paints.
  const sceneLayers = () => { const m = new Map(); for (const i of doc.items) for (const layer of paintLayers(doc, defs, i)) if (!m.has(layer)) m.set(layer, {layer, rep: i}); return m; };
  const bounds = () => [-45, -35, 45, 35];
  const scope = renderer(), kept = {asked: 0}, I = painter(kept);
  const st = {scene: {layers: sceneLayers(), cache: {bounds: bounds(), rev: 1, all: doc.items}}, stats: {}};
  let cam = [0, 0, 10, false, 500, 400, 1], opts = {layer: "Top"};
  let rev = 1, n = 0, stood = 0, tiedSteps = 0, selections = 0, selectionStood = 0;
  function check(name) {
    // The scene follows the board, as the renderer's update does before it asks for the view.
    const layers = sceneLayers();
    for (const key of [...st.scene.layers.keys()]) if (!layers.has(key)) st.scene.layers.delete(key);
    for (const [key, l] of layers) if (!st.scene.layers.has(key)) st.scene.layers.set(key, l);
    if (st.scene.cache.rev !== rev || st.scene.cache.all !== doc.items) st.scene.cache = {bounds: bounds(), rev, all: doc.items, byId: new Map(doc.items.map(i => [i.id, i]))};
    const before = kept.asked;
    scope(I, st, doc, defs, opts, cam, null);
    // A renderer that kept nothing, with the same scene (layers out of view tie in the scene's order).
    const fresh = {scene: {layers: new Map(st.scene.layers), cache: {bounds: bounds(), rev, all: doc.items}}, stats: {}};
    renderer()(painter({asked: 0}), fresh, doc, defs, opts, cam, null);
    // (As text: each renderer runs in a realm of its own.)
    const text = order => order ? JSON.stringify([...order]) : "none";
    assert.equal(text(st.scene.order), text(fresh.scene.order), label + ", " + name + ": the kept order is a fresh renderer's");
    n++;
    if (st.scene.order) { tiedSteps++; if (kept.asked === before) stood++; }
  }
  const kinds = k => doc.items.filter(i => i.kind === k);
  const ops = [
    ["move a via", () => { const v = pick(kinds("via")); if (!v) return undefined; [v.x, v.y] = at(); return [v]; }],
    ["move a track", () => { const t = pick(kinds("track")); if (!t) return undefined; const [x, y] = at(); t.points = [[x, y], [x + 1, y]]; return [t]; }],
    ["a track changes layer", () => { const t = pick(kinds("track")); if (!t) return undefined; t.layer = pick([...COPPER, "Inner 1"]); return [t]; }],
    ["a via comes", () => { const v = make.via(); doc.items.push(v); return [v]; }],
    ["a track comes in the middle of the list", () => { const t = make.track(); doc.items.splice(Math.floor(r() * doc.items.length), 0, t); return [t]; }],
    ["copper goes", () => { const l = doc.items.filter(i => i.kind !== "graphic"); if (l.length < 4) return undefined; const i = pick(l); doc.items.splice(doc.items.indexOf(i), 1); return [i]; }],
    ["nudge a mechanical line", () => { const g = pick(kinds("graphic")); if (!g) return undefined; g.points = g.points.map(q => [q[0] + .5, q[1]]); return [g]; }],
    ["move a mechanical line", () => { const g = pick(kinds("graphic")); if (!g) return undefined; const [x, y] = at(); g.points = [[x, y], [x + 1, y]]; return [g]; }],
    ["a mechanical line changes layer", () => { const g = pick(kinds("graphic")); if (!g || r() < .4) return undefined; g.layer = pick([...MECH, "Mechanical 9"]); return [g]; }],
    ["a mechanical line comes", () => { if (r() < .5) return undefined; const g = make.graphic(); doc.items.splice(Math.floor(r() * doc.items.length), 0, g); return [g]; }],
    ["a mechanical line goes", () => { const l = kinds("graphic"); if (l.length < 5 || r() < .5) return undefined; const g = pick(l); doc.items.splice(doc.items.indexOf(g), 1); return [g]; }],
    ["two objects change places in the list", () => { if (r() < .6) return undefined; const a = Math.floor(r() * doc.items.length), b = Math.floor(r() * doc.items.length); [doc.items[a], doc.items[b]] = [doc.items[b], doc.items[a]]; return null; }],
    // The view moves, or shows other layers, with no edit.
    ["the view pans", () => { if (r() < .5) return undefined; cam = [r() * 40 - 20, r() * 30 - 15, pick([6, 10, 30]), false, 500, 400, 1]; return "view"; }],
    ["a layer is hidden or shown", () => { if (r() < .6) return undefined; opts = r() < .5 ? {layer: "Top"} : {layer: "Top", hidden: new Set([pick(MECH)])}; return "view"; }],
    // The selection changes, with no edit.
    ["an object is selected", () => { const i = pick(doc.items); opts = {...opts, selected: i.id, selectedIds: new Set([i.id])}; return "select"; }],
    ["a batched object is selected", () => { const i = pick(doc.items.filter(batched)); if (!i) return undefined; opts = {...opts, selected: i.id, selectedIds: new Set([i.id])}; return "select"; }],
    ["two objects are selected", () => { const a = pick(doc.items), b = pick(doc.items); opts = {...opts, selected: a.id, selectedIds: new Set([a.id, b.id])}; return "select"; }],
    ["nothing is selected", () => { opts = {...opts, selected: null, selectedIds: new Set()}; return "select"; }],
    ["a field of the board", () => { if (r() < .8) return undefined; doc.grid = pick([.5, 1, 2.54]); return null; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  check("first");
  for (let k = 0; k < steps; k++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told === "select") { const before = kept.asked; check(name + " (step " + k + ")"); if (st.scene.order) { selections++; if (kept.asked === before) selectionStood++; } continue; }
    if (told === "view") { if (r() < .5) { check(name + " (step " + k + ")"); continue; } const v = pick(kinds("via")); [v.x, v.y] = at(); }
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .6) J.record(project, {doc, items: told}); else J.record(project);
    rev++;
    check(name + " (step " + k + ")");
  }
  console.log("ok - " + label + ": " + doc.items.length + " objects, " + n + " orders equal a fresh renderer's, " + stood + " kept without asking the painter (" + selectionStood + " of " + selections + " selections)");
  assert.ok(selectionStood > selections * .2 && selectionStood < selections, label + ": the order stood over some selections and was asked again over others (" + selectionStood + " of " + selections + ")");
  assert.ok(tiedSteps > n * .6, label + ": the board has tied layers at most steps (" + tiedSteps + " of " + n + ")");
  assert.ok(stood > tiedSteps * .3, label + ": the order stood over the edits of copper (" + stood + " of " + tiedSteps + ")");
  U.reset();
}
run(40, quick ? 200 : 900, 3, "small board");
run(40, quick ? 200 : 900, 12, "small board, another seed");
run(3000, quick ? 60 : 250, 5, "board of thousands");
console.log("PASS the kept order of tied layers equals a fresh one after every edit");
