"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = path.join(__dirname, "../../app");
const read = name => String(fs.readFileSync(require("../support/app-source-paths.cjs").appFileFrom(app, name), "utf8"));
const evaluate = (context, code) => vm.runInContext(code, context);
const load = (context, files) => files.forEach(name => evaluate(context, read(name)));
const eager = [...read("index.html").matchAll(/<script src="((?:kernel\/geometry\/)?board-shape[^"]*)"><\/script>/g)].map(match => match[1]);
const modules = ["uuid-v7.js", "layers.js", "copper.js", "packed-board.js", "sch-semantics.js", "model.js", "resolved-land.js", "pcb-appearance.js", "geometry.js", "spatial.js", "land-contours.js", "connectivity.js", "canvas.js"];
const makeContext = shapeFiles => {
  const context = vm.createContext({console, performance: {now: () => 0}, setTimeout, clearTimeout, __waffleUUIDSeed: "dafedcafba0123456789"});
  load(context, ["kernel-host.js", "lazy.js", "geometry.js", ...shapeFiles, ...modules]);
  return context;
};

const fullContext = makeContext(eager);
load(fullContext, evaluate(fullContext, 'WaffleLazy.files("WaffleBoardShape")'));
const fixture = evaluate(fullContext, `(() => {
  const A = Waffle, S = WaffleBoardShape, p = A.project("Native outline"), d = p.documents.find(d => d.kind === "pcb");
  const shape = S.rect({x: 0, y: 20, width: 40, height: 20, corners: {tl: {style: "radius", size: 5}}});
  const hole = [S.arc([20, 10], 4, 0, 0, false)];
  S.apply(d, {...shape, cutouts: [hole]}, "altium");
  // Native outlines may carry unfamiliar metadata. Validation and painting only read it.
  d.boardShape.retained = {version: 7, value: "untouched"};
  d.origin = [5, 11];
  const track = {id: A.id(), kind: "track", layer: "Top", net: "SIG", width: .2, points: [[6, 10], [35, 10]]};
  const via = {id: A.id(), kind: "via", layer: "Multi", net: "SIG", diameter: .8, drill: .3, x: 20, y: 10};
  const region = S.circle(4, [8, 4]), points = S.flattenContour(region.contour);
  const graphic = {id: A.id(), kind: "graphic", layer: "Top", width: 0, fill: true, closed: true, points,
    regionShape: {...region, sig: S.signature(points)}};
  d.items.push(track, via, graphic);
  return JSON.stringify(p);
})()`);

const inspect = context => JSON.parse(evaluate(context, `(() => {
  const A = Waffle, S = WaffleBoardShape, p = JSON.parse(${JSON.stringify(fixture)}), d = p.documents.find(d => d.kind === "pcb");
  const clone = A.clone(p), invalid = clone.documents.find(d => d.kind === "pcb");
  invalid.boardShape.contour[0].kind = "future segment";
  let rejected = false;
  try { A.validate(clone); } catch { rejected = true; }
  A.validate(p);
  const freeze = value => {
    if (value && typeof value === "object") {Object.values(value).forEach(freeze);Object.freeze(value);}
    return value;
  };
  freeze(p);
  const paint = [];
  const ctx = new Proxy({}, {get: (c, name) => c[name] ?? ((...args) => {
    if (["beginPath", "moveTo", "lineTo", "arc", "closePath", "fill", "stroke"].includes(name)) paint.push([name, ...args]);
  })});
  const canvas = {getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})};
  const view = WaffleCanvas.create(canvas);
  view.restoreCamera({cx: 20, cy: 10, scale: 12, referenceScale: 12});
  const defs = new Map();
  view.render(d, defs, {grid:false, origin:false});
  const graph = WaffleConnectivity.inspectFull(d, defs);
  const stale = {...d, outline: [[0,0], [0,8], [7,8], [7,0]]};
  const unchecked = {...d, boardShape: {...d.boardShape, sig: undefined}};
  const moved = A.clone(d.items[2]);
  A.moveItem(moved, 3, -4);
  return JSON.stringify({
    rejected, paint, arcs: paint.filter(step => step[0] === "arc"), evenOdd: paint.some(step => step[0] === "fill" && step[1] === "evenodd"),
    exactRegion: !!WafflePCBAppearance.curvedRegion(d.items[2]), shiftedRegion: S.regionOf(moved)?.contour,
    selected: view.hit(d, defs, [8, 4])?.id, expected: d.items[2].id,
    graph: {nets:graph.nets, airwires:graph.airwires, excluded:graph.excluded},
    stale: S.holes(stale), fresh: S.fresh(unchecked) === unchecked.boardShape,
    roundTrip: S.fromUser(d, S.toUser(d, [9, 14])), retained: d.boardShape.retained
  });
})()`));

const boot = makeContext(eager);
assert.equal(boot.WaffleGeometryCurves, undefined, "Welcome leaves the physical sampler unloaded");
// The editor and native owner reader await boardRenderers before installing
// the document. Resolve just its shape dependency here so both paint runs
// use the same other modules.
const shapeDemand = evaluate(boot, `WaffleLazy.boardRenderers(JSON.parse(${JSON.stringify(fixture)}))
  .filter(name => name === "WaffleGeometryCurves")`);
assert.deepEqual(Array.from(shapeDemand), ["WaffleGeometryCurves"], "the opened cutout requests physical geometry");
load(boot, evaluate(boot, `WaffleLazy.files(${JSON.stringify(shapeDemand)})`));
assert.equal(boot.WaffleBoardShapeAuthoring, undefined, "first paint does not load outline authoring");
const oracle = inspect(fullContext);
const result = inspect(boot);
assert.deepEqual(result, oracle, "the first render and physical graph match the full shape library");
assert.equal(result.rejected, true, "native validation must reject unrecognized geometry");
assert.equal(result.evenOdd, true);
assert.ok(result.arcs.length >= 5, "paint traces the rounded perimeter, circular cutout and curved copper region");
assert.equal(result.graph.excluded, 1, "the via lies in the cutout");
assert.equal(result.selected, result.expected, "the curved copper region is selectable immediately");
assert.equal(result.exactRegion, true);
assert.deepEqual(result.shiftedRegion[0].c, [11, 0]);
assert.deepEqual(result.stale, []);
assert.equal(result.fresh, true);
assert.deepEqual(result.roundTrip, [9, 14]);
assert.deepEqual(result.retained, {version:7, value:"untouched"});
console.log("PASS first board paint, cutout connectivity, hit, and native validation match the full shape library");

async function shapeBeforeItsStyle() {
  load(fullContext, ["shell/workbench/editor-workflows.js"]);
  const calls = [], api = {
    open: (_ctx, opts) => { calls.push(["open", opts?.tab]); return "dialog"; },
    properties: () => { calls.push(["properties"]); }
  };
  let sheet;
  fullContext.document = {
    createElement: () => ({}),
    head: {append(node) {
      if (node.href === "packages/pcb-editing/board-shape.css") { sheet = node; return; }
      if (node.src === "packages/pcb-editing/board-shape-ui.js") fullContext.WaffleBoardShapeUI = api;
      else load(fullContext, [node.src]);
      node.onload();
    }}
  };
  const loadUI = fullContext.WaffleLazy.need("WaffleBoardShapeUI");
  assert.equal(fullContext.WaffleBoardShapeUI, api);
  assert.ok(sheet && fullContext.WaffleLazy.pending("WaffleBoardShapeUI"));
  assert.equal(fullContext.WaffleLazy.has("WaffleBoardShapeUI"), false, "pending CSS means WaffleLazy.has is still false");
  // Simulate editor.js lazyRetry (checks !L.has(name)) + editor-workflows.js open("board-shape").
  const retried = [];
  let openedAfterRetry = null;
  const retry = name => {
    const L = fullContext.WaffleLazy;
    if (!name || !L || L.has(name) || !L.modules().includes(name)) return false;
    retried.push(name);
    openedAfterRetry = L.need(name).then(() => fullContext.WaffleEditorWorkflows.open("board-shape", {
      selectBoard: () => true, retry: () => false, context: () => ({}), info: msg => { throw Error(msg); }
    }));
    return true;
  };
  fullContext.WaffleEditorWorkflows.open("board-shape", {
    selectBoard: () => true, retry, context: () => ({}), info: msg => { throw Error(msg); }
  });
  assert.deepEqual(retried, ["WaffleBoardShapeUI"], "editor-workflows retries while style is in flight");
  // Simulate inspector-host.js Board shape section wait (connected vs disconnected).
  const mountProps = container => {
    const ui = fullContext.WaffleLazy.pending("WaffleBoardShapeUI") ? null : fullContext.WaffleBoardShapeUI;
    if (ui) ui.properties(container, {}, {compact: true});
    else fullContext.WaffleLazy.need("WaffleBoardShapeUI").then(U => { if (container.isConnected !== false) U.properties(container, {}, {compact: true}); });
  };
  mountProps({replaceChildren() {}});
  mountProps({isConnected: false, replaceChildren() {}});
  assert.deepEqual(calls, [], "dialog and inspector entries wait while the style is in flight");
  sheet.onerror(); // Preserve usable controls if a stylesheet cannot be read.
  await loadUI;
  await openedAfterRetry;
  assert.deepEqual(calls, [["open", "define"], ["properties"]]);
  fullContext.WaffleEditorWorkflows.open("board-shape", {
    selectBoard: () => true, retry: () => false, context: () => ({}), info: msg => { throw Error(msg); }
  });
  assert.equal(calls.length, 3, "a settled UI still opens synchronously");
  console.log("PASS Board Shape dialog and inspector wait for their shared startup stylesheet");

  // Lazy-registered workflow actions (such as output-jobs): wait while CSS/deps are still pending,
  // and forward document kind to WaffleLazy.forAction(action, kind).
  const opened = [], lazyRetried = [], notices = [];
  let releaseSheet = null, openedAfterReleaseRetry = null;
  fullContext.WaffleLazy.register("WaffleOutputJobs", {
    scripts: ["packages/release/output-jobs.js"],
    css: ["packages/release/output-jobs.css"]
  }, ["output-jobs"]);
  const outputApi = {open: ctx => { opened.push(["output-jobs", ctx]); }};
  fullContext.document = {
    createElement: () => ({}),
    head: {append(node) {
      if (node.href === "packages/release/output-jobs.css") { releaseSheet = node; return; }
      if (node.src === "packages/release/output-jobs.js") fullContext.WaffleOutputJobs = outputApi;
      node.onload();
    }}
  };
  const loadRelease = fullContext.WaffleLazy.need("WaffleOutputJobs");
  assert.equal(fullContext.WaffleOutputJobs, outputApi);
  assert.ok(releaseSheet && fullContext.WaffleLazy.pending("WaffleOutputJobs"));
  assert.equal(fullContext.WaffleLazy.has("WaffleOutputJobs"), false, "pending CSS keeps WaffleLazy.has false");
  const retryRelease = name => {
    const L = fullContext.WaffleLazy;
    if (!name || !L || L.has(name) || !L.modules().includes(name)) return false;
    lazyRetried.push(name);
    openedAfterReleaseRetry = L.need(name).then(() => fullContext.WaffleEditorWorkflows.open("output-jobs", {
      selectBoard: () => true, kind: "pcb", retry: () => false, context: () => ({from: "retry"}), info: msg => { throw Error(msg); }
    }));
    return true;
  };
  fullContext.WaffleEditorWorkflows.open("output-jobs", {
    selectBoard: () => true, kind: "pcb", retry: retryRelease, context: () => ({from: "early"}), info: msg => { throw Error(msg); }
  });
  assert.deepEqual(opened, [], "lazy workflow does not call open() while its stylesheet is still in flight");
  assert.deepEqual(lazyRetried, ["WaffleOutputJobs"], "lazy workflow falls through to retry while pending");
  releaseSheet.onload();
  await loadRelease;
  await openedAfterReleaseRetry;
  assert.deepEqual(opened, [["output-jobs", {from: "retry"}]], "lazy workflow opens once settled");

  // Kind-scoped lazy action (find-similar is registered for schematic only in app/lazy.js).
  fullContext.WaffleUIKit = {};
  fullContext.WaffleFindSimilarDialog = {};
  fullContext.WaffleSchSimilar = {open: ctx => { opened.push(["find-similar", ctx]); }};
  assert.equal(fullContext.WaffleLazy.has("WaffleSchSimilar"), true);
  fullContext.WaffleEditorWorkflows.open("find-similar", {
    selectBoard: () => true, kind: "pcb", retry: () => false, context: () => ({from: "pcb"}), info: msg => notices.push(msg)
  });
  assert.equal(opened.length, 1, "kind-scoped lazy action does not open for another document kind");
  assert.equal(notices.length, 1);
  fullContext.WaffleEditorWorkflows.open("find-similar", {
    selectBoard: () => true, kind: "schematic", retry: () => false, context: () => ({from: "schematic"}), info: msg => { throw Error(msg); }
  });
  assert.deepEqual(opened[1], ["find-similar", {from: "schematic"}], "kind-scoped lazy action opens when kind matches");
  console.log("PASS lazy workflow fallback waits for pending stylesheets and forwards document kind");
}
require("../support/async-suite.cjs")(shapeBeforeItsStyle);
