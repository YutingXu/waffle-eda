"use strict";
// Lazy module loader (app/lazy.js): registry consistency with index.html and the files on disk,
// dependency order, de-duplication, stylesheets, failures and retries, against a fake document.
// Runs under Node and under JavaScriptCore (scripts/test-jsc.sh lazy).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const app = path.join(__dirname, "../../app");
const read = f => String(fs.readFileSync(path.join(app, f), "utf8"));
const exists = f => { try { fs.readFileSync(path.join(app, f)); return true; } catch { return false; } };

require("../../app/lazy.js");
const L = globalThis.WaffleLazy;
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("../../app/shell/commands-keymap/keymap.js");
const D = globalThis.WaffleDiagnostics;
const html = read("index.html");
const eager = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
const eagerCss = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]);

const landContours = "kernel/geometry/land-contours.js";
const curveKernel = "kernel/geometry/resolved-geometry-curves.js";
assert.ok(!eager.includes(landContours), "physical land contours are absent from cold canvas startup");
assert.deepEqual(L.files("WaffleLandContours"), [curveKernel, landContours]);
assert.ok(L.files("WafflePolygonPour").includes(curveKernel), "a direct pour request prepares the pad curve sampler");


const commitGraph = "shell/ui/commit-graph.js";
assert.ok(!L.files("WaffleHistoryEntry").includes(commitGraph), "idle History chrome doesn't need commit graph drawing");
const historyViewFiles = L.files("WaffleHistoryView");
assert.ok(historyViewFiles.includes(commitGraph) &&
  historyViewFiles.indexOf(commitGraph) < historyViewFiles.indexOf("history/history-view.js"),
  "cold History loads the graph before the view");

const styledFeatures = ["checks/erc.css", "pcb/stackup.css", "pcb/board-shape.css", "pcb/viastack.css",
  "checks/rules-editor.css", "pcb/polygon-pour.css", "project/variants.css"];
const styleSlots = [...html.matchAll(/<template id="lazy-style:([^"]+)"><\/template>/g)].map(([, href]) => href);
assert.deepEqual(styleSlots, styledFeatures, "feature styles keep their original relative cascade slots");
for (const href of styledFeatures) {
  assert.ok(!eagerCss.includes(href), href + " makes no eager request");
  assert.ok(L.stylesheets().includes(href), href + " still has a lazy owner");
}

// ---- registry against the tree ------------------------------------------------------
assert.ok(eager.includes("lazy.js") && eager.indexOf("lazy.js") < eager.indexOf("shell/workbench/editor.js"), "index.html loads lazy.js before editor.js");
for (const f of L.files()) {
  assert.ok(exists(f), f + " exists");
  assert.ok(!eager.includes(f), f + " is lazy, so index.html must not load it");
}
for (const c of L.stylesheets()) { assert.ok(exists(c), c + " exists"); assert.ok(!eagerCss.includes(c), c + " is lazy"); }
function publishes(source, name) {
  const aliases = [...source.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\s*[,;]/g)]
    .map(match => match[1].replace(/[$]/g, "\\$&"));
  const receiver = ["globalThis", ...aliases].join("|");
  return new RegExp("\\b(?:" + receiver + ")\\." + name + "\\s*=").test(source);
}
for (const name of L.modules()) {
  const files = L.files(name), defined = files.some(file => publishes(read(file), name));
  assert.ok(defined, name + " is defined by one of its files");
}
// Every action the editor gates names registered modules, and every lazy-gated menu item exists.
const menuActions = new Set([...html.matchAll(/data-action="([^"]+)"/g)].map(m => m[1]));
for (const a of L.actions()) for (const kind of ["schematic", "pcb"]) for (const n of L.forAction(a, kind) || []) assert.ok(L.modules().includes(n), a + " -> " + n);
for (const a of ["bom", "fab", "drc", "erc", "compare", "export", "teardrops", "extensions", "view-config", "stackup"]) assert.ok(menuActions.has(a) && L.forAction(a, "pcb"), a);
assert.equal(L.forAction("route", "schematic"), null, "schematic wires need no router");
assert.deepEqual(L.forAction("route", "pcb"), ["WaffleRouter"], "interactive routing uses its own JavaScript solver");
for (const a of ["repour", "repour-selected", "drc", "connectivity"])
  assert.ok(L.forAction(a, "pcb").includes("WaffleEngine"), a + " requests its board kernel");
assert.equal(L.forAction("select", "pcb"), null);
// Design Review's Board connectivity dialog reads the solver's result (ctx.connections), so it loads the solver.
assert.ok(L.files("WaffleDesignReview").includes("checks/connectivity.js"), "Design Review loads the connectivity solver");

// Eager modules must not capture a lazy global when they load (it would stay undefined).
const lazyGlobals = new Set(L.modules().concat(["WaffleDiffPair", "WaffleFanout", "WaffleAPI", "WaffleScripting", "WaffleBOMOptimiser", "WaffleSCH", "WafflePCB", "WaffleSourceFile", "CFB"]));
for (const f of eager) {
  if (f === "shell/workbench/editor.js" || f === "lazy.js") continue;
  for (const m of read(f).matchAll(/^ {0,2}(?:const|let|var)\s[^\n]*?=\s*\(?(?:globalThis\.|window\.|root\.)?(Waffle[A-Za-z]+|CFB)\b/gm))
    assert.ok(!lazyGlobals.has(m[1]), f + " captures lazy " + m[1] + " at load");
}
// Startup only installs the gesture and browser-file entry points. Each consumer demands its provider.
for (const f of ["shell/navigation/crossprobe-input.js", "shell/project-io-staging/io-browser.js"]) assert.ok(eager.includes(f), f + " installs before the editor");
for (const f of ["shell/navigation/crossprobe.js", "formats/io.js", "shell/workbench/windowed-table.js"]) assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
for (const a of ["cross-probe", "cross-select", "context-menu"]) assert.deepEqual(L.forAction(a, "schematic"), ["WaffleCrossProbe"]);
const contextMenuFiles = L.files("WaffleContextMenu");
assert.deepEqual(contextMenuFiles, [...L.files("WaffleLayer"), "shell/workbench/context-menu.js"], "context menus depend only on the shared owner layer");
assert.ok(!contextMenuFiles.includes("shell/navigation/crossprobe.js"), "laying out ordinary menus keeps Cross Probe cold");
for (const action of ["select-net", "highlight-net", "net-properties", "delete-net-copper"])
  assert.deepEqual(L.forAction(action, "pcb"), ["WaffleCrossProbe", "WaffleContextMenu"]);
assert.ok(L.files().indexOf("formats/io.js") < L.files().indexOf("workers/import-worker-client.js"), "the import client gets the raw source reader");

// The editor resolves workflow modules only through optional lookups.
assert.ok(!/[^.?\w]WaffleDesignReview\.connectivity\}/.test(read("shell/workbench/editor.js").replace(/globalThis\.WaffleDesignReview&&\{open:WaffleDesignReview\.connectivity\}/, "")), "workflow() must not dereference a missing WaffleDesignReview");
assert.deepEqual(L.validatorsFor({bomViews: [], layoutBlocks: []}), ["WaffleBOM", "WaffleBlocks"]);
assert.deepEqual(L.validatorsFor({}), []);
// Lazy pass 2: the board core and the library editors are lazy, gated and validated.
for (const f of ["schematic/eco.js", "pcb/rooms.js", "checks/rules.js", "checks/altium-rules.js", "formats/import-link.js", "pcb/stackup.js", "pcb/viastack.js", "pcb/polygon-pour.js", "library/library-panel.js", "shell/navigation/nets-table.js", "library/part-inspector.js", "library/footprint-wizard.js", "library/footprint-editor.js", "library/symbol-editor.js"])
  assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
assert.deepEqual(L.board(), ["WaffleStackup", "WaffleViaStack", "WafflePolygonPour", "WaffleRooms", "WaffleRules", "WafflePCBDraw"]);
for (const a of ["room-move", "rooms-fit", "rooms-lock", "rooms-show"]) assert.deepEqual(L.forAction(a, "pcb"), ["WaffleRooms"], a);
assert.deepEqual(L.forAction("eco", "schematic"), ["WaffleECO", "WaffleRooms"]);
assert.deepEqual(L.forAction("save", "pcb"), ["WaffleECO"], "saving writes the sorted ECO file format");
assert.deepEqual(L.validatorsFor({documents: [{kind: "pcb"}]}), ["WaffleRules"]);
assert.deepEqual(L.validatorsFor({rules: {}, documents: [{kind: "schematic"}]}), ["WaffleRules"]);
const scopeBook=(scope,extra={})=>({version:3,list:[{id:"rule",type:"ercUnconnectedPins",enabled:true,scope,...extra}]});
const all={languageVersion:1,source:"object"}, scoped={languageVersion:1,source:'object where component.designator = "J1"'};
assert.deepEqual(L.validatorsFor({rules:scopeBook(all),documents:[]}),["WaffleRules"]);
assert.deepEqual(L.validatorsFor({rules:scopeBook(scoped,{enabled:false}),documents:[]}),["WaffleRules"]);
assert.deepEqual(L.validatorsFor({rules:scopeBook(scoped,{severity:"off"}),documents:[]}),["WaffleRules","WaffleDesignQuery"],"a scoped ERC suppression still needs applicability");
assert.deepEqual(L.validatorsFor({rules:scopeBook(all,{type:"clearance",scope2:scoped}),documents:[]}),["WaffleRules","WaffleDesignQuery"],"second-side queries count");
assert.equal(L.needsRuleQuery({...scopeBook(scoped,{type:"width",set:"Fab"}),ruleSets:[{name:"Fab",enabled:false}]},"pcb"),false);
assert.equal(L.needsRuleQuery({list:[null],ruleSets:"invalid"}),false,"structural validators handle malformed books");
assert.deepEqual(L.validatorsFor({documents: [{kind: "schematic"}]}), []);
for (const a of ["library-panel", "footprint-wizard", "footprint-editor", "symbol-editor", "edit-footprint", "edit-symbol", "library-sources"])
  assert.deepEqual(L.forAction(a, "schematic"), ["WaffleLibrary"], a);
assert.ok(L.forAction("rules", "pcb").includes("WaffleRules") && L.forAction("stackup", "pcb").includes("WaffleStackup"));
assert.deepEqual(L.forAction("viaTemplates", "pcb"), ["WaffleViaStack"]);
assert.deepEqual(L.forAction("via", "pcb"), ["WaffleViaStack", "WaffleRules"], "placing a via checks manufacturing rules for its stack");
assert.equal(L.forAction("via", "schematic"), null);
// Modules that call the board core get it as a dependency.
for (const n of ["WaffleRouter", "WaffleDRC", "WafflePCBDraw", "WaffleFabOutputs", "WaffleLength", "WaffleRigidFlex", "WaffleKiCad", "WaffleAutorouter", "WaffleFabProfiles"]) {
  const order = []; for (const f of L.files()) order.push(f);
  assert.ok(order.indexOf("checks/rules.js") < order.indexOf({WaffleRouter: "pcb/router.js", WaffleDRC: "checks/drc.js", WafflePCBDraw: "pcb/pcb-draw.js", WaffleFabOutputs: "formats/fab-outputs.js",
    WaffleLength: "pcb/length-tuning.js", WaffleRigidFlex: "pcb/rigid-flex.js", WaffleKiCad: "formats/kicad-export.js", WaffleAutorouter: "pcb/autorouter.js", WaffleFabProfiles: "formats/fab-profiles.js"}[n]), n + " loads after rules.js");
}

// Lightweight pass 3: printing, variants, multichannel and the board shape dialog are lazy; the
// Path2D recorder stays eager so cached paths print.
assert.ok(eager.includes("shared/geometry-graphics/path-record.js") && eager.indexOf("shared/geometry-graphics/path-record.js") < eager.indexOf("shell/canvas-host/canvas.js"), "the Path2D recorder runs before any drawing");
for (const f of ["shared/pdf-fonts/pdf.js", "formats/print.js", "project/variants.js", "schematic/multichannel.js", "pcb/board-shape-ui.js", "formats/board-shape-sources.js"]) assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
assert.ok(eager.includes("kernel/geometry/board-shape-core.js"), "board shape rendering and validation stay eager");
assert.ok(L.files().includes("pcb/board-shape.js") && !eager.includes("pcb/board-shape.js"), "board shape authoring is lazy");
const curves = "kernel/geometry/resolved-geometry-curves.js";
assert.ok(!eager.includes(curves), "the curve resolver loads only on board or format demand");
assert.deepEqual(L.files("WaffleBoardShape"), [curves, "pcb/board-shape.js"], "authoring loads its physical curve dependency first");
assert.deepEqual(L.files("WaffleConnectivity"), [curves, "checks/connectivity.js"], "physical connectivity loads its copper geometry first");
assert.ok(L.boardRenderers({documents:[{kind:"pcb", boardShape:{cutouts:[[]]}}]}).includes("WaffleGeometryCurves"));
assert.ok(!L.boardRenderers({documents:[{kind:"pcb"}]}).includes("WaffleGeometryCurves"), "board references stay cold");
assert.ok(L.boardRenderers({documents:[{kind:"pcb", items:[]}]}).includes("WaffleGeometryCurves"), "materialized boards load synchronous copper geometry before paint");
for (const n of ["WaffleBoardShapeEditing", "WaffleBoardShapeSources", "WaffleDXF", "WaffleSTEP", "WaffleViaFence"]) {
  const files = L.files(n);
  assert.ok(files.includes("pcb/board-shape.js") && files.indexOf("pcb/board-shape.js") < files.length - 1, n + " gets authoring before first use");
}
assert.ok(!L.files(L.board()).includes("pcb/board-shape.js"), "the board readers leave authoring cold");
assert.deepEqual(L.forAction("print", "pcb"), ["WafflePrint"]);
assert.deepEqual(L.forAction("variants", "schematic"), ["WaffleVariants"]);
for (const a of ["board-shape", "board-dimensions", "board-wizard", "import-dxf", "export-dxf"]) assert.ok(L.forAction(a, "pcb").includes("WaffleBoardShapeUI"), a);
assert.deepEqual(L.validatorsFor({variants: []}), ["WaffleVariants"]);
assert.deepEqual(L.validatorsFor({multichannel: {}}), ["WaffleMultichannel"]);
assert.deepEqual(L.validatorsFor({documents: [{kind: "schematic", items: [{kind: "sheetsymbol"}]}]}), ["WaffleMultichannel"], "hierarchical projects get channel designators");
assert.deepEqual(L.validatorsFor({documents: [{kind: "schematic", items: [{kind: "part"}]}]}), []);
{ // PCB text and net names are demanded before the first nonempty board. Rich lettering adds vectorization.
  for (const f of ["shared/geometry-graphics/stroke-font.js", "pcb/pcb-text.js", "shared/geometry-graphics/vectorize.js", "pcb/pcb-text-rich.js", "shell/canvas-host/pcb-net-labels.js"])
    assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
  const base = "WafflePCBText", nets = "WafflePCBNetLabels", rich = "WafflePCBTextRich", board = items => ({documents: [{kind: "pcb", items}]});
  const boardReaders = ["WaffleRules", "WaffleGeometryCurves", "WaffleConnectivity"];
  assert.deepEqual(L.validatorsFor(board([{kind: "label", text: "A", font: "truetype"}])), [...boardReaders, base, nets, rich]);
  assert.deepEqual(L.validatorsFor(board([{kind: "label", text: "A", inverted: true}])), [...boardReaders, base, nets, rich]);
  assert.deepEqual(L.validatorsFor(board([{kind: "label", text: "A"}, {kind: "part"}])), [...boardReaders, base, nets]);
  assert.deepEqual(L.validatorsFor(board([])), boardReaders);
  assert.deepEqual(L.validatorsFor({documents: [{kind: "pcb", items: [], pcbDrawing: {annotations: {"components6/data#0": [{field: "ref", font: "barcode"}]}}}]}), [...boardReaders, rich]);
  assert.deepEqual(L.validatorsFor({library: [{footprint: {shapes: [{kind: "text", font: "truetype"}]}}]}), [rich], "footprint text");
  const order = L.files();
  assert.ok(order.indexOf("shared/geometry-graphics/stroke-font.js") < order.indexOf("pcb/pcb-text.js") && order.indexOf("shared/geometry-graphics/stroke-font.js") < order.indexOf("formats/fab-outputs.js"));
  for (const consumer of ["pcb/pcb-draw.js", "pcb/pcb-text-rich.js", "library/catalogue.js", "library/footprint-editor.js", "shared/pdf-fonts/pdf.js"])
    assert.ok(order.indexOf("pcb/pcb-text.js") < order.indexOf(consumer), consumer + " loads after the stroke renderer");
  assert.ok(order.indexOf("shared/geometry-graphics/vectorize.js") < order.indexOf("pcb/pcb-text-rich.js") && order.indexOf("pcb/pcb-text-rich.js") < order.indexOf("formats/fab-outputs.js"));
  assert.ok(order.indexOf("shared/geometry-graphics/vectorize.js") < order.indexOf("editor/logo-creator.js"), "the Logo Creator traces with vectorize.js");
}
// Schematic objects draw eagerly; placing them (sch-object-tools.js) loads on the first Place command.
assert.ok(eager.includes("schematic/sch-objects.js") && L.files().includes("schematic/sch-object-tools.js") && !eager.includes("schematic/sch-object-tools.js"));
{ // Outputs that follow variants and channels get them as dependencies.
  const order = L.files();
  for (const f of ["formats/bom.js", "formats/fab-outputs.js", "formats/step-export.js", "analysis/stress.js"]) assert.ok(order.indexOf("project/variants.js") < order.indexOf(f), f + " loads after variants.js");
  for (const f of ["schematic/eco.js", "checks/erc.js", "formats/bom.js", "pcb/rooms.js", "notebook/annotate.js", "kernel/runtime/atrium-api.js"]) assert.ok(order.indexOf("schematic/multichannel.js") < order.indexOf(f), f + " loads after multichannel.js");
  assert.ok(order.indexOf("shared/pdf-fonts/pdf.js") < order.indexOf("formats/print.js"));
  // output-jobs.js is registered in index.html: it needs the writer and variants too.
  assert.ok(/WaffleOutputJobs"[^)]*"WaffleVariants","WafflePDF"/.test(html), "output jobs load variants and the PDF writer");
}

// ---- loader behaviour against a fake document -----------------------------------------
async function main() {
  const appended = [], tick = () => new Promise(r => setTimeout(r, 0));
  let failNext = null, variantSheet, failedStyle;
  const cascade = styleSlots.map(href => ({id:"lazy-style:" + href}));
  function attach(node) {
    appended.push(node.src || node.href);
    if (node.href === "project/variants.css") { variantSheet = node; return; }
    // Scripts run in insertion order (async=false); stylesheets just load.
    setTimeout(() => {
      if (node.src === failNext || node.href === failedStyle && failedStyle) {
        failNext = failedStyle = null; node.onerror(); return;
      }
      if (motionProviders.has(node.src)) require(path.join(app, node.src));
      else if (node.src && defines[node.src]) globalThis[defines[node.src]] = {from: node.src};
      (node.onload || (() => {}))();
    }, 0);
  }
  const motionProviders = new Set(["shell/ui/surface-motion.js", "shell/workbench/editor-motion.js", "shell/commands-keymap/command-broker.js",
    "automation/command-catalog.js", "editor/motion-service.js"]);
  const defines = {"shared/encoding-crypto/zip.js": "WaffleZip", "shared/encoding-crypto/base64.js": "WaffleBase64", "formats/bom.js": "WaffleBOM", "formats/bom-optimiser.js": "WaffleBOMOptimiser", "pcb/router.js": "WaffleRouter", "shared/geometry-graphics/geometry.js": "WaffleGeometry", "kernel/geometry/land-contours.js": "WaffleLandContours", [curves]: "WaffleGeometryCurves",
    "checks/connectivity.js": "WaffleConnectivity",
    "shared/parsers/altium-records.js": "WaffleAltiumRecords", "checks/altium-rules.js": "WaffleAltiumRules", "kernel/records/design-query-record.js":"WaffleDesignQueryRecord", "pcb/designator-place.js": "WaffleDesignators",
    "pcb/diffpair.js": "WaffleDiffPair", "pcb/route-feel.js": "WaffleRouteFeel", "pcb/teardrops.js": "WaffleTeardrops", "analysis/impedance.js": "WaffleImpedance", "checks/drc.js": "WaffleDRC",
    "shared/geometry-graphics/stroke-font.js": "WaffleStrokeFont", "pcb/pcb-pours.js": "WafflePCBPours", "kernel/geometry/pour-marker.js": "WafflePourMarker",
    "shared/geometry-graphics/vectorize.js": "WaffleVectorize", "pcb/pcb-text-rich.js": "WafflePCBTextRich", "kernel/geometry/mask-openings.js": "WaffleMaskOpenings",
    "pcb/stackup.js": "WaffleStackup", "pcb/viastack.js": "WaffleViaStack", "pcb/polygon-pour.js": "WafflePolygonPour", "checks/rules.js": "WaffleRules", "pcb/rooms.js": "WaffleRooms", "pcb/component-classes.js": "WaffleComponentClasses", "pcb/pcb-draw.js": "WafflePCBDraw", "pcb/pcb-text.js": "WafflePCBText", "checks/z-clearance.js": "WaffleZClearance", "pcb/rigid-flex.js": "WaffleRigidFlex", "checks/flex-drc.js": "WaffleFlexDRC", "canvas/flex-fold.js": "WaffleFlexFold",
    "project/variants.js": "WaffleVariants", "schematic/multichannel.js": "WaffleMultichannel", "checks/query.js": "WaffleQuery", "checks/net-intent.js": "WaffleNetIntent", "checks/net-intent-index.js": "WaffleNetIntentIndex", "kernel/model/signals.js": "WaffleSignals", "shell/navigation/doc-views.js": "WaffleDocViews",
    "shell/ui/motion.js": "WaffleMotionUI", "shell/ui/spatial-motion.js": "WaffleSpatialMotion"};
  globalThis.document = {
    documentElement: {dataset: {}},
    addEventListener() {},
    head: {append:attach},
    getElementById(id) {
      const slot = cascade.find(node => node.id === id);
      if (slot) return {before(node) {cascade.splice(cascade.indexOf(slot),1,node,slot); attach(node);}};
    },
    createElement: tag => ({tag, remove() { this.removed = true; }}),
    querySelectorAll: () => []
  };
  assert.equal(L.has("WaffleBOM"), false);
  assert.equal(D.performance,null);
  assert.equal(L.diagnosticAction("bom","pcb"),"manufacturing");
  assert.equal(L.diagnosticAction("drc","pcb"),"drc");
  assert.equal(L.diagnosticAction("review-changes","pcb"),"history");
  assert.equal(L.diagnosticAction("select","panel"),"panel");
  assert.equal(L.diagnosticAction("route","schematic"),"schematic");
  assert.equal(L.diagnosticAction("route","pcb"),"routing");
  assert.equal(L.diagnosticAction("view-3d","pcb"),"3d");
  assert.equal(L.diagnosticAction("drawing-text","drawing"),"drawing");
  assert.equal(L.diagnosticAction("panelize","pcb"),"panel");
  assert.equal(L.diagnosticAction("crash-diagnostics","pcb"),null);
  assert.equal(L.diagnosticAction("extension.example-private-id","private-doc-kind"),null);
  const session = D.startPerformance();
  const rows = () => D.performanceSnapshot().rows;
  const loadCounts = () => rows().find(row => row.component === "ui" && row.operation === "load").counts;
  const a = L.need("WaffleBOM"), b = L.need("WaffleBOM");
  assert.equal(L.pending("WaffleBOM"), true);
  await tick();
  assert.ok(globalThis.WaffleBOM && globalThis.WaffleVariants, "the real provider scripts completed");
  assert.equal(L.has("WaffleBOM"), false, "dependent actions stay gated while the provider stylesheet loads");
  assert.ok(variantSheet, "the first use requests the deferred stylesheet");
  variantSheet.onload();
  const [bom] = await Promise.all([a, b]);
  assert.equal(bom.from, "formats/bom.js");
  assert.deepEqual(appended, ["shared/encoding-crypto/zip.js", "project/variants.js", "project/variants.css", "schematic/multichannel.js", "formats/bom.js", "formats/bom-optimiser.js", "shell/ui/spreadsheet.css", "formats/bom.css", "formats/bom-optimiser.css"], "deps first, each file once, with CSS");
  assert.equal(L.pending("WaffleBOM"), false);
  assert.equal(L.has(["WaffleBOM", "WaffleZip"]), true);
  const bomLoad = loadCounts();
  assert.equal(bomLoad.started,4,"concurrent BOM requests share one load for each registered module");
  assert.equal(bomLoad.ready,bomLoad.started);
  assert.equal(bomLoad.completed,bomLoad.started);
  const constraintSheets = html.match(/WaffleLazy\.register\("WaffleConstraints",\{scripts:\["checks\/constraints\.js"\],css:(\[[^\]]+\])/);
  assert.ok(constraintSheets, "the Constraint Manager declares its CSS in index.html");
  const sheets = JSON.parse(constraintSheets[1]);
  assert.deepEqual(sheets, ["shell/ui/spreadsheet.css", "checks/constraints.css"], "shared chrome comes before the surface overrides");
  L.register("WaffleConstraints", {scripts:["checks/constraints.js"], css:sheets});
  defines["checks/constraints.js"] = "WaffleConstraints";
  appended.length = 0;
  const passive = L.need("WaffleConstraints",{measure:false});
  assert.deepEqual(loadCounts(),bomLoad,"diagnostic demand is passive");
  await Promise.all([passive,L.need("WaffleConstraints"),L.need("WaffleConstraints")]);
  assert.deepEqual(appended, ["checks/constraints.js", "checks/constraints.css"], "opening Constraints reuses the already loaded BOM stylesheet");
  assert.equal(loadCounts().started,bomLoad.started+1,"ordinary demand can join a passive flight and counts it once");
  const afterConstraints = loadCounts();
  // Already loaded: nothing injected.
  appended.length = 0; await L.need("WaffleBOM"); assert.equal(appended.length, 0);
  assert.deepEqual(loadCounts(),afterConstraints,"cache hits record no load");
  const beforeRuntime = loadCounts();
  L.register("PassiveProvider",{scripts:["checks/passive-provider.js"]});
  defines["checks/passive-provider.js"] = "PassiveProvider";
  assert.equal((await L.need("PassiveProvider",{measure:false})).from,"checks/passive-provider.js");
  assert.deepEqual(loadCounts(),beforeRuntime,"an exclusively passive request does not create a load row");
  L.register("ExampleRuntimeProvider",{scripts:["checks/example-private-script.js"]},["extension.example-private-id"]);
  defines["checks/example-private-script.js"] = "ExampleRuntimeProvider";
  defines["shell/canvas-host/input-diagnostics.js"] = "WaffleInputDiagnostics";
  await L.need("ExampleRuntimeProvider");
  const extensionCommand = WaffleKeymap.registerCommand({id:"extension.example-private-id", category:"Reports"});
  assert.equal(L.diagnosticAction("extension.example-private-id","pcb"),null);
  extensionCommand.dispose();
  assert.equal(loadCounts().started,beforeRuntime.started+1,"runtime provider contributes an anonymous aggregate load");
  const beforeDiagnostics = rows();
  await L.need("WaffleInputDiagnostics");
  assert.deepEqual(rows(),beforeDiagnostics,"diagnostics UI does not report its own load");
  assert.equal(JSON.stringify(rows()).includes("example-private"),false);
  appended.length = 0;
  // Aliases and dependencies across modules; a defined global is never injected again.
  globalThis.WaffleRouter = {eager: true};
  const [t, dp] = await L.need(["WaffleTeardrops", "WaffleDiffPair"]);
  assert.equal(t.from, "pcb/teardrops.js"); assert.equal(dp.from, "pcb/diffpair.js");
  assert.deepEqual(appended, [curves, "kernel/geometry/land-contours.js", "shared/geometry-graphics/geometry.js", "shell/ui/motion.js", "shell/ui/spatial-motion.js", "shell/ui/spatial-motion.css", "shell/navigation/doc-views.js", "shell/navigation/doc-views.css", "checks/net-intent.js", "checks/net-intent-index.js", "kernel/model/signals.js", "shared/parsers/altium-records.js", "checks/altium-rules.js", "kernel/records/design-query-record.js", "analysis/impedance.js", "pcb/stackup.js", "pcb/stackup.css", "pcb/viastack.js", "pcb/viastack.css", "shared/encoding-crypto/base64.js", "pcb/pcb-pours.js", "kernel/geometry/pour-marker.js", "pcb/polygon-pour.js", "pcb/polygon-pour.css", "pcb/rooms.js", "pcb/component-classes.js", "checks/rules.js", "kernel/records/project-rules.js", "checks/drc-pours.js", "checks/creepage.js", "checks/rules-editor.css", "pcb/diffpair.js", "pcb/route-feel.js", "pcb/drag-reroute.js", "pcb/route-feel.css", "pcb/teardrops.js"],
    "the board core loads first; router.js was present, so only diffpair.js and route-feel.js load");
  assert.equal(globalThis.WafflePourMarker.from, "kernel/geometry/pour-marker.js");
  assert.equal(globalThis.WaffleRouter.eager, true);
  // A failed load rejects, and a later need() retries.
  appended.length = 0; failNext = "checks/drc.js"; // impedance.js already came in with stackup.js
  await assert.rejects(L.need("WaffleDRC"), /Couldn't load checks\/drc\.js/);
  assert.equal(loadCounts().failed,1);
  await tick(); await tick();
  assert.equal(L.pending("WaffleDRC"), false);
  appended.length = 0;
  assert.equal((await L.need("WaffleDRC")).from, "checks/drc.js");
  assert.ok(appended.includes("checks/drc.js"), "retried");
  assert.equal(globalThis.WaffleDesignators?.from, "pcb/designator-place.js");
  assert.equal(globalThis.WafflePCBTextRich?.from, "pcb/pcb-text-rich.js");
  assert.equal(globalThis.WaffleMaskOpenings?.from, "kernel/geometry/mask-openings.js");
  assert.ok(L.files().indexOf("pcb/designator-place.js") < L.files().indexOf("pcb/pcb-draw.js"), "board rendering loads authored designators first");
  await assert.rejects(L.need("WaffleNope"), /not available/);
  assert.equal(loadCounts().failed,1,"a successful retry preserves the earlier failure");
  session.stop();
  assert.equal(D.performance,null);
  // prefetch never throws and loads on idle.
  appended.length = 0; L.prefetch(["WaffleSwap", "WaffleNope"]); assert.equal(appended.length, 0, "nothing before idle");
  for (let i = 0; i < 20 && !appended.length; i++) await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(appended, ["library/component-swap.js"]);
  // Cancel queued preparation even if the host has already taken a stale callback out of its queue.
  const oldIdle = globalThis.WaffleIdle, idleWork = new Map();
  let idleSeq = 0, efficient = false;
  globalThis.WaffleIdle = {idle(fn) { idleWork.set(++idleSeq, fn); return idleSeq; }, cancel(id) { idleWork.delete(id); }};
  globalThis.WafflePower = {visible: () => true, efficient: () => efficient};
  for (const [name, file] of [["WaffleHintOne", "hint-one.js"], ["WaffleHintTwo", "hint-two.js"]]) {
    L.register(name, {scripts: [file]}); defines[file] = name;
  }
  appended.length = 0;
  const withdrawn = L.prefetch("WaffleHintOne"), stale = idleWork.get(idleSeq);
  withdrawn(); stale();
  assert.equal(idleWork.size, 0); assert.deepEqual(appended, [], "leaving the control withdraws the pending hint");
  efficient = true;
  L.prefetch("WaffleHintOne");
  assert.equal(idleWork.size, 0, "no speculative load in Efficiency");
  efficient = false; globalThis.document.visibilityState = "hidden";
  L.prefetch("WaffleHintOne");
  assert.equal(idleWork.size, 0, "no hidden preparation");
  globalThis.document.visibilityState = "visible";
  L.prefetch(["WaffleHintOne", "WaffleHintTwo"]);
  const first = idleWork.get(idleSeq); idleWork.delete(idleSeq); first();
  efficient = true;
  await tick(); await tick();
  assert.deepEqual(appended, ["hint-one.js"], "entering Efficiency cancels the rest of a begun preparation");
  assert.equal(idleWork.size, 0);
  await L.need("WaffleHintTwo");
  assert.deepEqual(appended, ["hint-one.js", "hint-two.js"], "an explicit command still loads the identical feature");
  efficient = false; appended.length = 0;
  L.prefetch("WaffleMinimap"); L.cancelPrefetch();
  assert.equal(idleWork.size, 0, "a superseding edit cancels queued preparation");
  if (oldIdle) globalThis.WaffleIdle = oldIdle; else delete globalThis.WaffleIdle;
  // register() adds modules for other features.
  L.register("WaffleWidget", {scripts: ["widget.js"], css: ["widget.css"]}, ["widget"]);
  assert.deepEqual(L.forAction("widget", "pcb"), ["WaffleWidget"]);
  globalThis.WafflePower = {visible: () => true, efficient: () => true};
  // The registered JS provider can also supply physical clearance rules. Only
  // the optional engine changes with visibility or an unavailable Wasm bridge.
  const required = L.forAction("repour", "schematic"), enabled = L.forAction("repour", "pcb");
  assert.ok(required.length && !required.includes("WaffleEngine"));
  assert.deepEqual(enabled, [...required, "WaffleEngine"], "an explicit repour can use the engine in Efficiency mode");
  globalThis.document.visibilityState = "hidden";
  const hidden = L.forAction("repour", "pcb");
  assert.deepEqual(hidden, required, "a hidden board requests exactly the mandatory JS providers");
  appended.length = 0;
  const kernels = await L.need(hidden);
  assert.deepEqual(kernels, required.map(n => globalThis[n]));
  assert.equal(globalThis.WafflePolygonPour.from, "pcb/polygon-pour.js");
  assert.ok(!appended.includes("engine-core.js"), "executing the hidden command never starts Wasm");
  globalThis.document.visibilityState = "visible";
  failNext = "engine-core.js";
  assert.deepEqual(await L.need(L.forAction("repour", "pcb")), [...kernels, undefined], "an unavailable optional engine leaves every JS provider usable");
  assert.deepEqual(appended.filter(f => f === "engine-core.js"), ["engine-core.js"], "the visible command actually attempted the optional bridge once");
  assert.deepEqual(L.forAction("repour", "pcb"), required, "subsequent commands can run directly with JS");
  assert.deepEqual(await L.need(required), kernels);
  Object.assign(defines, {"history/history-artwork.js":"WaffleHistoryArtwork", "history/clip-history.js":"WaffleClipHistory",
    "kernel/transactions/undo-store.js":"WaffleUndoStore", "history/history-panel.js":"WaffleHistoryPanel", "checks/rule-groups.js":"WaffleRuleGroups"});
  appended.length = 0;
  await Promise.all([L.need("WaffleClipHistory"), L.need("WaffleHistoryPanel"), L.need("WaffleRuleGroups")]);
  assert.deepEqual(appended.filter(file=>file.endsWith(".css")), ["history/history-artwork.css", "shell/ui/history-panels.css",
    "history/clip-history.css", "history/history-panel.css", "shell/ui/rule-set-lists.css", "checks/rule-groups.css"]);
  assert.equal(L.has("WaffleMotionDiagnostics"), false, "the optional extension has not requested diagnostics");
  assert.ok(!appended.includes("editor/motion-service.js"));
  appended.length = 0;
  const diagnostics = await L.need("WaffleMotionDiagnostics");
  assert.deepEqual(appended.filter(file => motionProviders.has(file)), [...motionProviders],
    "the optional diagnostics service loads its motion, broker and catalogue providers first");
  assert.deepEqual(diagnostics.inspect("active", {}), {count: 0});
  assert.throws(() => diagnostics.inspect("unknown", {}), /Unknown motion diagnostic/);
  await L.need("WaffleMotionDiagnostics");
  assert.equal(appended.filter(file => file === "editor/motion-service.js").length, 1);
  // Both these features are requested after the variants sheet, which remains last in the cascade.
  Object.assign(defines, {"pcb/board-shape.js":"WaffleBoardShapeAuthoring", "pcb/board-shape-editing.js":"WaffleBoardShapeEditing",
    "pcb/board-shape-ui.js":"WaffleBoardShapeUI", "shell/problems-diagnostics/messages.js":"WaffleMessages"});
  failedStyle = "pcb/board-shape.css";
  const [shape, messages] = await Promise.all([L.need("WaffleBoardShapeUI"), L.need("WaffleMessages")]);
  assert.equal(shape.from, "pcb/board-shape-ui.js", "a failed stylesheet keeps the feature available");
  assert.equal(messages.from, "shell/problems-diagnostics/messages.js");
  assert.deepEqual(cascade.flatMap(node => node.href ? [node.href] : []), styledFeatures,
    "reverse and concurrent demand still inserts styles into their original positions");
  delete globalThis.WafflePower;
  delete globalThis.document;
  console.log("lazy loader: registry, order, dedupe, CSS, retry and prefetch OK");
}
globalThis.__testDone = main();
globalThis.__testDone.catch(e => { console.error(e); if (typeof process !== "undefined") process.exitCode = 1; });
