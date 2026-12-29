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
require("../../app/kernel/model/layers.js");
const L = globalThis.WaffleLazy;
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("../../app/shell/commands-keymap/keymap.js");
const D = globalThis.WaffleDiagnostics;
const html = read("index.html");
const eager = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
const eagerCss = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]);

// index.html registers more modules in its inline scripts. Each of those WaffleLazy.register(...) calls
// is read out of the page (to its closing parenthesis) and made here, so the registry is the editor's.
const CALL = "WaffleLazy.register(";
let inline = 0;
for (const [, body] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
  for (let at = body.indexOf(CALL); at >= 0; at = body.indexOf(CALL, at + CALL.length)) {
    let depth = 0, quote = null, end = at + CALL.length - 1;
    for (; end < body.length; end++) {
      const c = body[end];
      if (quote) { if (c === "\\") end++; else if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c) && --depth === 0) break;
    }
    Function("WaffleLazy", body.slice(at, end + 1))(L);
    inline++;
  }
}
assert.ok(inline >= 16, "index.html's inline registrations are read (" + inline + ")");
// Every dependency names a registered module or an alias of one. need() would reject the
// dependent module in the editor ("Part of Waffle is not available in this build") and files() throws.
for (const name of L.modules()) assert.doesNotThrow(() => L.files(name), name + " depends only on registered modules");

const landContours = "kernel/geometry/land-contours.js";
const overlay = "shared/geometry-graphics/polygon-overlay.js";
const curveKernel = "kernel/geometry/resolved-geometry-curves.js";
assert.ok(!eager.includes(landContours), "physical land contours are absent from cold canvas startup");
assert.deepEqual(L.files("WaffleLandContours"), [overlay, curveKernel, landContours]);
assert.ok(L.files("WafflePolygonPour").includes(curveKernel), "a direct pour request prepares the pad curve sampler");
const importFiles = L.files("WaffleImportFormats"), schCurves = "packages/schematic-authoring/sch-curves.js", kicadCopper = "packages/import-export-kicad/kicad-copper.js";
assert.ok(importFiles.includes(schCurves) && importFiles.indexOf(schCurves) < importFiles.indexOf("packages/import-export-kicad/import-kicad.js"), "the KiCad importer's Bézier sampler loads before it");
assert.ok(importFiles.includes(kicadCopper) && importFiles.indexOf(kicadCopper) < importFiles.indexOf("packages/import-export-kicad/import-kicad.js"), "the KiCad copper index loads before import-kicad.js");
const kicadExportFiles = L.files("WaffleKiCad");
assert.ok(kicadExportFiles.includes(kicadCopper) && kicadExportFiles.indexOf(kicadCopper) < kicadExportFiles.indexOf("packages/import-export-kicad/kicad-export.js"), "the KiCad copper index loads before kicad-export.js");


const commitGraph = "shell/ui/commit-graph.js";
assert.deepEqual(L.files("WaffleExtensions").filter(f => /revision-store|format2\//.test(f)), [],
  "every window pre-warms extensions: the revision store and the format-2 model wait for a proposal that needs them");
assert.ok(!L.files("WaffleHistoryEntry").includes(commitGraph), "idle History chrome doesn't need commit graph drawing");
const historyViewFiles = L.files("WaffleHistoryView");
assert.ok(historyViewFiles.includes(commitGraph) &&
  historyViewFiles.indexOf(commitGraph) < historyViewFiles.indexOf("packages/history-diff-merge/history-view.js"),
  "cold History loads the graph before the view");

const styledFeatures = ["packages/erc/erc.css", "packages/pcb-stackup/stackup.css", "packages/pcb-editing/board-shape.css", "packages/pcb-stackup/viastack.css",
  "packages/drc/rules-editor.css", "packages/pcb-pours/polygon-pour.css", "packages/editor-tools/variants.css"];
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
assert.ok(L.files("WaffleDesignReview").includes("packages/connectivity/connectivity.js"), "Design Review loads the connectivity solver");

// The temperature map takes pad and via lands from the PDN module, and both it and the current
// capacity check add the PDN's own currents, so each loads it.
for (const m of ["WaffleThermal", "WaffleIPC2152"]) assert.ok(L.files(m).includes("packages/pdn/pdn.js"), m + " loads the PDN module");

// Eager modules must not capture a lazy global when they load (it would stay undefined).
const lazyGlobals = new Set(L.modules().concat(["WaffleDiffPair", "WaffleFanout", "WaffleAPI", "WaffleScripting", "WaffleBOMOptimiser", "WaffleSCH", "WafflePCB", "WaffleSourceFile", "CFB"]));
// These reads match the pattern but run inside a function body or are refreshed after load.
const lateReads = new Set(["kernel/records/rule-scope-demand.js WaffleDesignQueryRecord", "shell/canvas-host/canvas.js WafflePCBText", "shell/workbench/workbench.js WaffleContextMenu"]);
for (const f of eager) {
  if (f === "shell/workbench/editor.js" || f === "lazy.js") continue;
  for (const m of read(f).matchAll(/^ {0,2}(?:const|let|var)\s[^\n]*?=\s*\(?(?:globalThis\.|window\.|root\.)?(Waffle[A-Za-z]+|CFB)\b/gm))
    assert.ok(!lazyGlobals.has(m[1]) || lateReads.has(f + " " + m[1]), f + " captures lazy " + m[1] + " at load");
}
// Startup only installs the gesture and browser-file entry points. Each consumer demands its provider.
for (const f of ["shell/navigation/crossprobe-input.js", "shell/project-io-staging/io-browser.js"]) assert.ok(eager.includes(f), f + " installs before the editor");
for (const f of ["shell/navigation/crossprobe.js", "packages/import-export-altium/io.js", "shell/workbench/windowed-table.js"]) assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
for (const a of ["cross-probe", "cross-select", "context-menu"]) assert.deepEqual(L.forAction(a, "schematic"), ["WaffleCrossProbe"]);
const contextMenuFiles = L.files("WaffleContextMenu");
assert.deepEqual(contextMenuFiles, [...L.files("WaffleLayer"), "shell/workbench/context-menu.js"], "context menus depend only on the shared owner layer");
assert.ok(!contextMenuFiles.includes("shell/navigation/crossprobe.js"), "laying out ordinary menus keeps Cross Probe cold");
for (const action of ["highlight-net", "net-properties"])
  assert.deepEqual(L.forAction(action, "pcb"), ["WaffleCrossProbe", "WaffleContextMenu"]);
for (const action of ["select-net-pick", "delete-net-copper", "unroute-connection"]) assert.deepEqual(L.forAction(action, "pcb"), ["WaffleAltiumKeys"]);
assert.ok(L.files().indexOf("packages/import-export-altium/io.js") < L.files().indexOf("packages/translator-worker/import-worker-client.js"), "the import client gets the raw source reader");

// The editor resolves workflow modules only through optional lookups.
assert.ok(!/[^.?\w]WaffleDesignReview\.connectivity\}/.test(read("shell/workbench/editor.js").replace(/globalThis\.WaffleDesignReview&&\{open:WaffleDesignReview\.connectivity\}/, "")), "workflow() must not dereference a missing WaffleDesignReview");
assert.deepEqual(L.validatorsFor({bomViews: [], layoutBlocks: []}), ["WaffleBOM", "WaffleBlocks"]);
assert.deepEqual(L.validatorsFor({}), []);
// Lazy pass 2: the board core and the library editors are lazy, gated and validated.
for (const f of ["packages/eco-netlist/eco.js", "packages/pcb-editing/rooms.js", "packages/drc/rules.js", "packages/drc/altium-rules.js", "packages/translator-worker/import-link.js", "packages/pcb-stackup/stackup.js", "packages/pcb-stackup/viastack.js", "packages/pcb-pours/polygon-pour.js", "packages/library/library-panel.js", "shell/navigation/nets-table.js", "packages/library/part-inspector.js", "packages/library/footprint-wizard.js", "packages/library/footprint-editor.js", "packages/library/symbol-editor.js"])
  assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
assert.deepEqual(L.board(), ["WaffleStackup", "WaffleViaStack", "WafflePolygonPour", "WafflePolygonPourUI", "WaffleRooms", "WaffleRules", "WafflePCBDraw", "WafflePCBDrawUI"]);
for (const a of ["room-move", "rooms-fit", "rooms-lock", "rooms-show", "room-delete"]) assert.deepEqual(L.forAction(a, "pcb"), ["WaffleRooms"], a);
assert.deepEqual(L.forAction("eco", "schematic"), ["WaffleECOView", "WaffleRooms"]);
assert.equal(L.forAction("save", "pcb"), null, "a save waits for no code in the editor's gate, where Escape or a tool could withdraw it");
assert.deepEqual(L.validatorsFor({documents: [{kind: "pcb"}]}), ["WaffleRules"]);
assert.deepEqual(L.validatorsFor({documents: [{kind: "pcb", stackup: {substacks: [{id: "flex"}], regions: [{id: "a"}]}}]}), ["WaffleRules", "WaffleRigidFlex"], "a board of several stacks says which lands a hole has");
assert.ok(L.boardRenderers({documents: [{kind: "pcb", stackup: {substacks: [{id: "flex"}], regions: [{id: "a"}]}}]}).includes("WaffleRigidFlex"), "before its first frame, which counts the open connections");
assert.ok(!L.boardRenderers({documents: [{kind: "pcb", stackup: {substacks: [], regions: [{id: "a"}]}}]}).includes("WaffleRigidFlex"), "a board of one stack leaves the regions' reader cold");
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
assert.ok(L.forAction("rules", "pcb").includes("WaffleRulesEditor") && L.forAction("stackup", "pcb").includes("WaffleStackupUI"));
assert.deepEqual([L.forAction("length", "pcb"), L.forAction("length-tune", "pcb")], [["WaffleLengthUI"], ["WaffleLengthUI"]], "the tuning tools are the module's own");
assert.deepEqual(L.forAction("viaTemplates", "pcb"), ["WaffleViaStackUI"]);
assert.deepEqual(L.forAction("via", "pcb"), ["WaffleViaStack", "WaffleRules", "WaffleFabProfiles"], "placing a via checks manufacturing rules for its stack");
assert.equal(L.forAction("via", "schematic"), null);
// Modules that call the board core get it as a dependency.
for (const n of ["WaffleRouter", "WaffleDRC", "WaffleFabOutputs", "WaffleLength", "WaffleRigidFlex", "WaffleKiCad", "WaffleAutorouter", "WaffleFabProfiles"]) {
  const order = []; for (const f of L.files()) order.push(f);
  assert.ok(order.indexOf("packages/drc/rules.js") < order.indexOf({WaffleRouter: "packages/pcb-routing/router.js", WaffleDRC: "packages/drc/drc.js", WaffleFabOutputs: "packages/fab-outputs/fab-outputs.js",
    WaffleLength: "packages/pcb-routing/length-tuning.js", WaffleRigidFlex: "packages/pcb-stackup/rigid-flex.js", WaffleKiCad: "packages/import-export-kicad/kicad-export.js", WaffleAutorouter: "packages/pcb-autorouter/autorouter.js", WaffleFabProfiles: "packages/fab-outputs/fab-profiles.js"}[n]), n + " loads after rules.js");
}
// The rule check of poured copper reads the board's keep-outs (pcb-draw.js), which need no rules.
assert.ok(L.files("WaffleRules").includes("packages/pcb-editing/pcb-draw.js") && !L.files("WafflePCBDraw").includes("packages/drc/rules.js"));

// Lightweight pass 3: printing, variants, multichannel and the board shape dialog are lazy; the
// Path2D recorder stays eager so cached paths print.
assert.ok(eager.includes("shared/geometry-graphics/path-record.js") && eager.indexOf("shared/geometry-graphics/path-record.js") < eager.indexOf("shell/canvas-host/canvas.js"), "the Path2D recorder runs before any drawing");
for (const f of ["shared/pdf-fonts/pdf.js", "packages/fab-outputs/print.js", "packages/editor-tools/variants.js", "packages/schematic-authoring/multichannel.js", "packages/pcb-editing/board-shape-ui.js", "packages/translator-worker/board-shape-sources.js"]) assert.ok(L.files().includes(f) && !eager.includes(f), f + " is lazy");
assert.ok(eager.includes("kernel/geometry/board-shape-core.js"), "board shape rendering and validation stay eager");
const geometry = "shared/geometry-graphics/geometry.js";
assert.ok(eager.includes(geometry) && eager.indexOf(geometry) < eager.indexOf("kernel/model/spatial.js") && !L.files().includes(geometry), "WaffleGeometry is eager: the spatial index builds on its grid");
assert.ok(L.files().includes("packages/pcb-editing/board-shape.js") && !eager.includes("packages/pcb-editing/board-shape.js"), "board shape authoring is lazy");
const curves = "kernel/geometry/resolved-geometry-curves.js";
assert.ok(!eager.includes(curves), "the curve resolver loads only on board or format demand");
assert.deepEqual(L.files("WaffleBoardShape"), [overlay, curves, "packages/pcb-editing/board-shape.js"], "authoring loads its physical curve dependency first");
assert.deepEqual(L.files("WaffleConnectivity"), [overlay, curves, "kernel/geometry/land-contours.js", "packages/connectivity/connectivity.js"], "physical connectivity loads its copper geometry first");
assert.ok(L.boardRenderers({documents:[{kind:"pcb", boardShape:{cutouts:[[]]}}]}).includes("WaffleGeometryCurves"));
assert.ok(!L.boardRenderers({documents:[{kind:"pcb"}]}).includes("WaffleGeometryCurves"), "board references stay cold");
assert.ok(L.boardRenderers({documents:[{kind:"pcb", items:[]}]}).includes("WaffleGeometryCurves"), "materialized boards load synchronous copper geometry before paint");
assert.ok(L.boardRenderers({documents:[{kind:"pcb", lengthTuning:{meanders:[{id:"m1"}]}}]}).includes("WaffleLengthUI"), "boards with stored meanders preload WaffleLengthUI for grips and context menus");
for (const n of ["WaffleBoardShapeEditing", "WaffleBoardShapeSources", "WaffleDXF", "WaffleSTEP", "WaffleViaFence"]) {
  const files = L.files(n);
  assert.ok(files.includes("packages/pcb-editing/board-shape.js") && files.indexOf("packages/pcb-editing/board-shape.js") < files.length - 1, n + " gets authoring before first use");
}
assert.ok(!L.files(L.board()).includes("packages/pcb-editing/board-shape.js"), "the board readers leave authoring cold");
assert.deepEqual(L.forAction("print", "pcb"), ["WafflePrintUI"]);
assert.deepEqual(L.forAction("variants", "schematic"), ["WaffleVariants"]);
for (const a of ["board-shape", "board-dimensions", "board-wizard", "import-dxf", "export-dxf"]) assert.ok(L.forAction(a, "pcb").includes("WaffleBoardShapeUI"), a);
assert.deepEqual(L.validatorsFor({variants: []}), ["WaffleVariants"]);
assert.deepEqual(L.validatorsFor({multichannel: {}}), ["WaffleMultichannel"]);
assert.deepEqual(L.validatorsFor({documents: [{kind: "schematic", items: [{kind: "sheetsymbol"}]}]}), ["WaffleMultichannel"], "hierarchical projects get channel designators");
assert.deepEqual(L.validatorsFor({documents: [{kind: "schematic", items: [{kind: "part"}]}]}), []);
{ // PCB text and net names are demanded before the first nonempty board. Rich lettering adds vectorization.
  for (const f of ["shared/geometry-graphics/stroke-font.js", "packages/pcb-editing/pcb-text.js", "shared/geometry-graphics/vectorize.js", "packages/pcb-editing/pcb-text-rich.js", "shell/canvas-host/pcb-net-labels.js"])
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
  assert.ok(order.indexOf("shared/geometry-graphics/stroke-font.js") < order.indexOf("packages/pcb-editing/pcb-text.js") && order.indexOf("shared/geometry-graphics/stroke-font.js") < order.indexOf("packages/fab-outputs/fab-outputs.js"));
  for (const consumer of ["packages/pcb-editing/pcb-draw.js", "packages/pcb-editing/pcb-text-rich.js", "packages/library/catalogue.js", "packages/library/footprint-editor.js", "shared/pdf-fonts/pdf.js"])
    assert.ok(order.indexOf("packages/pcb-editing/pcb-text.js") < order.indexOf(consumer), consumer + " loads after the stroke renderer");
  assert.ok(order.indexOf("shared/geometry-graphics/vectorize.js") < order.indexOf("packages/pcb-editing/pcb-text-rich.js") && order.indexOf("packages/pcb-editing/pcb-text-rich.js") < order.indexOf("packages/fab-outputs/fab-outputs.js"));
  assert.ok(order.indexOf("shared/geometry-graphics/vectorize.js") < order.indexOf("packages/editor-tools/logo-creator.js"), "the Logo Creator traces with vectorize.js");
}
// Schematic objects draw eagerly; placing them (sch-object-tools.js) loads on the first Place command.
assert.ok(eager.includes("packages/schematic-authoring/sch-objects.js") && L.files().includes("packages/schematic-authoring/sch-object-tools.js") && !eager.includes("packages/schematic-authoring/sch-object-tools.js"));
{ // Outputs that follow variants and channels get them as dependencies.
  const order = L.files();
  for (const f of ["packages/bom/bom.js", "packages/fab-outputs/fab-outputs.js", "packages/mcad-dxf/step-export.js", "packages/stress/stress.js"]) assert.ok(order.indexOf("packages/editor-tools/variants.js") < order.indexOf(f), f + " loads after variants.js");
  for (const f of ["packages/eco-netlist/eco.js", "packages/erc/erc.js", "packages/bom/bom.js", "packages/pcb-editing/rooms.js", "packages/annotate/annotate.js", "kernel/runtime/atrium-api.js"]) assert.ok(order.indexOf("packages/schematic-authoring/multichannel.js") < order.indexOf(f), f + " loads after multichannel.js");
  assert.ok(order.indexOf("shared/pdf-fonts/pdf.js") < order.indexOf("packages/fab-outputs/print.js"));
  assert.ok(L.files(["WaffleSupportPlace"]).includes("packages/pcb-editing/pcb-draw.js"), "support placement reads keep-outs through pcb-draw.js");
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
    if (node.href === "packages/editor-tools/variants.css") { variantSheet = node; return; }
    // Scripts run in insertion order (async=false); stylesheets just load.
    setTimeout(() => {
      if (node.src === failNext || node.href === failedStyle && failedStyle) {
        failNext = failedStyle = null; node.onerror(); return;
      }
      globalThis.document.currentScript = node; void globalThis[probes[node.src]];
      if (motionProviders.has(node.src)) require(path.join(app, node.src));
      else if (translator.includes(node.src)) try { new Function(read(node.src))(); } catch { stopped.push(node.src); }
      else if (node.src && defines[node.src] && (!readsAtLoad[node.src] || globalThis[readsAtLoad[node.src]])) globalThis[defines[node.src]] = {from: node.src};
      for (const n of alsoDefines[node.src] || []) globalThis[n] = {from: node.src};
      globalThis.document.currentScript = null; (node.onload || (() => {}))();
    }, 0);
  }
  const motionProviders = new Set(["shell/ui/surface-motion.js", "shell/workbench/editor-motion.js", "shell/commands-keymap/command-broker.js",
    "shell/commands-keymap/command-catalog.js", "packages/editor-tools/motion-service.js"]);
  const translator = L.files("WaffleTranslatorClient").filter(f => f.startsWith("packages/translator-worker/import-worker-client") || f.endsWith("translator-jobs.js")), stopped = [];
  const alsoDefines = {};
  const probes = {}; // a script that reads this global as it runs, and defines its own whether it is there or not
  const readsAtLoad = {}; // a script that stops, defining nothing, unless this global is there when it runs
  const defines = {"shared/encoding-crypto/zip.js": "WaffleZip", "shared/encoding-crypto/base64.js": "WaffleBase64", "shell/ui/kit.js": "WaffleUIKit", "packages/bom/bom.js": "WaffleBOM", "packages/bom/bom-optimiser.js": "WaffleBOMOptimiser", "packages/pcb-routing/router.js": "WaffleRouter", "packages/pcb-routing/region-limits.js": "WaffleRegionLimits", "shared/geometry-graphics/geometry.js": "WaffleGeometry", [overlay]: "WafflePolygonOverlay", "kernel/geometry/land-contours.js": "WaffleLandContours", [curves]: "WaffleGeometryCurves",
    "packages/connectivity/connectivity.js": "WaffleConnectivity",
    "shared/parsers/altium-records.js": "WaffleAltiumRecords", "packages/drc/altium-rules.js": "WaffleAltiumRules", "kernel/records/design-query-record.js":"WaffleDesignQueryRecord", "kernel/findings/findings.js": "WaffleFindings", "packages/pcb-placement/designator-place.js": "WaffleDesignators",
    "packages/pcb-routing/diffpair.js": "WaffleDiffPair", "packages/pcb-routing/route-feel.js": "WaffleRouteFeel", "packages/pcb-editing/teardrops.js": "WaffleTeardrops", "packages/impedance/impedance.js": "WaffleImpedance", "packages/drc/drc.js": "WaffleDRC",
    "shared/geometry-graphics/stroke-font.js": "WaffleStrokeFont", "kernel/geometry/pcb-pours.js": "WafflePCBPours", "shell/canvas-host/pour-paint.js": "WafflePourPaint",
    "shared/geometry-graphics/vectorize.js": "WaffleVectorize", "packages/pcb-editing/pcb-text-rich.js": "WafflePCBTextRich", "kernel/geometry/mask-openings.js": "WaffleMaskOpenings",
    "packages/pcb-stackup/stackup-materials.js": "WaffleStackupMaterials", "packages/pcb-stackup/stackup.js": "WaffleStackup", "packages/pcb-stackup/viastack.js": "WaffleViaStack", "packages/pcb-pours/polygon-pour.js": "WafflePolygonPour", "packages/drc/rules.js": "WaffleRules", "kernel/records/project-rules.js": "WaffleProjectRules", "packages/drc/drc-pours.js": "WaffleDRCPours", "packages/drc/creepage.js": "WaffleCreepage", "packages/query/query-exchange.js": "WaffleQueryExchange", "packages/drc/altium-rule-conversion.js": "WaffleAltiumRuleConversion", "packages/drc/rules-editor.js": "WaffleRulesEditor", "packages/pcb-editing/rooms.js": "WaffleRooms", "packages/pcb-editing/component-classes.js": "WaffleComponentClasses", "packages/pcb-editing/pcb-draw.js": "WafflePCBDraw", "packages/pcb-editing/pcb-text.js": "WafflePCBText", "packages/drc/z-clearance.js": "WaffleZClearance", "packages/pcb-stackup/rigid-flex.js": "WaffleRigidFlex", "packages/drc/flex-drc.js": "WaffleFlexDRC", "packages/view3d/flex-fold.js": "WaffleFlexFold",
    "packages/editor-tools/variants.js": "WaffleVariants", "packages/editor-tools/variants-ui.js": "WaffleVariantsUI", "packages/schematic-authoring/multichannel.js": "WaffleMultichannel", "packages/query/query.js": "WaffleQuery", "packages/insights/net-intent.js": "WaffleNetIntent", "packages/insights/net-intent-index.js": "WaffleNetIntentIndex", "kernel/model/signals.js": "WaffleSignals", "kernel/transactions/edit-summary.js": "WaffleEditSummary", "shell/navigation/doc-views.js": "WaffleDocViews",
    "packages/drc/same-net-clearance.js": "WaffleSameNetClearance", "packages/drc/more-rules.js": "WaffleMoreRules",
    "packages/calculations/calculation-intent.js": "WaffleCalculationIntent", "packages/calculations/calculation-core.js": "WaffleCalculationCore", "shared/engineering-constants/preferred-values.js": "WafflePreferredValues", "packages/calculations/calculation-helpers.js": "WaffleCalculationHelpers", "kernel/records/note-fields.js": "WaffleNoteFields", "kernel/records/calculation-records.js": "WaffleCalculationRecords", "packages/calculations/calculation-checks.js": "WaffleCalculationChecks", "packages/query/query-fields.js": "WaffleQueryFields", "packages/calculations/calculation-graph.js": "WaffleCalculationGraph", "packages/calculations/calculation-design.js": "WaffleCalculationDesign", "packages/calculations/calculation-actions.js": "WaffleCalculationActions", "kernel/faults/faults.js": "WaffleFaults", "shell/loader-workers/worker-pool.js": "WaffleWorkerPool", "packages/calculations/calculations.js": "WaffleCalculations", "packages/calculations/numeric-fields.js": "WaffleNumericFields",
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
  assert.equal(bom.from, "packages/bom/bom.js");
  assert.deepEqual(appended, ["shared/encoding-crypto/base64.js", "shared/encoding-crypto/zip.js", "packages/editor-tools/variants.js", "packages/editor-tools/variants-ui.js", "packages/editor-tools/variants.css", "packages/schematic-authoring/multichannel.js", "shell/ui/kit.js", "packages/bom/part-choices.js", "packages/bom/bom.js", "packages/bom/bom-optimiser.js", "shell/ui/spreadsheet.css", "packages/bom/bom.css", "packages/bom/bom-optimiser.css"], "deps first, each file once, with CSS");
  assert.equal(L.pending("WaffleBOM"), false);
  assert.equal(L.has(["WaffleBOM", "WaffleZip"]), true);
  const bomLoad = loadCounts();
  assert.equal(bomLoad.started,6,"concurrent BOM requests share one load for each registered module");
  assert.equal(bomLoad.ready,bomLoad.started);
  assert.equal(bomLoad.completed,bomLoad.started);
  const constraintSheets = html.match(/WaffleLazy\.register\("WaffleConstraintsView",\{scripts:\["packages\/drc\/constraints-view\.js"\],css:(\[[^\]]+\])/);
  assert.ok(constraintSheets, "the Constraint Manager declares its CSS in index.html");
  const sheets = JSON.parse(constraintSheets[1]);
  assert.deepEqual(sheets, ["shell/ui/spreadsheet.css", "packages/drc/constraints.css"], "shared chrome comes before the surface overrides");
  L.register("WaffleConstraintsView", {scripts:["packages/drc/constraints-view.js"], css:sheets});
  defines["packages/drc/constraints-view.js"] = "WaffleConstraintsView";
  appended.length = 0;
  const passive = L.need("WaffleConstraintsView",{measure:false});
  assert.deepEqual(loadCounts(),bomLoad,"diagnostic demand is passive");
  await Promise.all([passive,L.need("WaffleConstraintsView"),L.need("WaffleConstraintsView")]);
  assert.deepEqual(appended, ["packages/drc/constraints-view.js", "packages/drc/constraints.css"], "opening Constraints reuses the already loaded BOM stylesheet");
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
  assert.equal(t.from, "packages/pcb-editing/teardrops.js"); assert.equal(dp.from, "packages/pcb-routing/diffpair.js");
  assert.deepEqual(appended, [overlay, curves, "kernel/geometry/land-contours.js", "packages/insights/net-intent.js", "packages/insights/net-intent-index.js", "kernel/transactions/edit-summary.js", "kernel/model/signals.js", "shared/parsers/altium-records.js", "packages/drc/altium-rules.js", "kernel/records/design-query-record.js", "packages/pcb-stackup/stackup-materials.js", "packages/impedance/impedance.js", "packages/pcb-stackup/stackup.js", "packages/pcb-stackup/viastack.js", "shared/geometry-graphics/vectorize.js", "shared/geometry-graphics/stroke-font.js", "packages/pcb-editing/pcb-text.js", "packages/pcb-editing/pcb-text-rich.js", "packages/calculations/calculation-intent.js", "packages/calculations/calculation-core.js", "kernel/records/note-fields.js", "packages/query/query-fields.js", "kernel/geometry/pcb-pours.js", "shell/canvas-host/pour-paint.js", "packages/pcb-pours/polygon-pour.js", "packages/pcb-editing/component-classes.js", "packages/pcb-editing/rooms.js", "packages/pcb-placement/designator-place.js", "packages/pcb-editing/pcb-draw.js", "packages/drc/rules.js", "kernel/records/project-rules.js", "packages/drc/drc-pours.js", "packages/drc/creepage.js", "kernel/geometry/mask-openings.js", "packages/pcb-stackup/rigid-flex.js", "packages/pcb-routing/region-limits.js", "packages/pcb-routing/diffpair.js", "packages/pcb-routing/route-feel.js", "packages/pcb-routing/drag-reroute.js", "packages/pcb-routing/route-feel.css", "packages/pcb-editing/teardrops.js"],
    "the board core loads first; router.js was present, so only diffpair.js and route-feel.js load");
  // The page letters text on copper as the refill worker does, so it loads what the worker reads a text and its fields with.
  new Function(fs.readFileSync(path.join(__dirname, "../../app/translator-worker-modules.js"), "utf8"))();
  for (const file of ["packages/pcb-editing/pcb-text.js", "packages/pcb-editing/pcb-text-rich.js", "kernel/records/note-fields.js", "packages/query/query-fields.js"])
    for (const [host, list] of [["the page", appended], ["the refill worker", WaffleTranslatorWorkerModules["polygon-pour"]]])
      assert.ok(list.includes(file) && list.indexOf(file) < list.indexOf("packages/pcb-pours/polygon-pour.js"), host + " loads " + file + " before the pour engine");
  // Translator worker closures for IDF/IDX decodeText, KiCad PNG pHYs, and standalone Altium scrubbing.
  assert.ok(WaffleTranslatorWorkerModules["mcad-idf"].includes("shared/encoding-crypto/zip.js"), "mcad-idf worker closure includes zip.js for decodeText");
  assert.ok(WaffleTranslatorWorkerModules["mcad-idx"].includes("shared/encoding-crypto/zip.js"), "mcad-idx worker closure includes zip.js for decodeText");
  assert.ok(WaffleTranslatorWorkerModules["kicad-schematic"].includes("shared/parsers/sexpr.js"), "kicad-schematic worker closure includes sexpr.js for PNG DPI");
  assert.ok(WaffleTranslatorWorkerModules["altium-io"].includes("packages/translator-worker/import-scrub.js"), "altium-io worker closure includes import-scrub.js");
  assert.equal(globalThis.WaffleRouter.eager, true);
  // The Rules and Constraints Editor brings its dialog, its stylesheet, its tab, the number fields and the Altium rule conversion; the board core is already loaded.
  const core = new Set(appended);
  appended.length = 0;
  assert.equal((await L.need("WaffleRulesEditor")).from, "packages/drc/rules-editor.js");
  assert.deepEqual(appended, ["kernel/findings/findings.js", "packages/query/query-exchange.js", "packages/drc/altium-rule-conversion.js",
    "shell/ui/motion.js", "shell/ui/spatial-motion.js", "shell/ui/spatial-motion.css", "shell/navigation/doc-views.js", "shell/navigation/doc-views.css",
    ...L.files("WaffleNumericFields").filter(f => !core.has(f) && f !== "kernel/findings/findings.js")
      .flatMap(f => f.endsWith("/calculation-checks.js") ? [f, f.replace(/js$/, "css")] : [f]), "packages/drc/rules-editor.js", "packages/drc/rules-editor.css"]);
  // A failed load rejects, and a later need() retries.
  appended.length = 0; failNext = "packages/drc/drc.js"; // impedance.js already came in with stackup.js
  await assert.rejects(L.need("WaffleDRC"), {part: "packages/drc/drc.js", message: "Part of Waffle did not load. Try again, or restart Waffle."});
  assert.equal(loadCounts().failed,1);
  await tick(); await tick();
  assert.equal(L.pending("WaffleDRC"), false);
  appended.length = 0;
  assert.equal((await L.need("WaffleDRC")).from, "packages/drc/drc.js");
  assert.ok(appended.includes("packages/drc/drc.js"), "retried");
  assert.equal(globalThis.WaffleDesignators?.from, "packages/pcb-placement/designator-place.js");
  assert.equal(globalThis.WafflePCBTextRich?.from, "packages/pcb-editing/pcb-text-rich.js");
  assert.equal(globalThis.WaffleMaskOpenings?.from, "kernel/geometry/mask-openings.js");
  assert.ok(L.files().indexOf("packages/pcb-placement/designator-place.js") < L.files().indexOf("packages/pcb-editing/pcb-draw.js"), "board rendering loads authored designators first");
  await assert.rejects(L.need("WaffleNope"), /not available/);
  // A data-only module (a worker's source text) let go is loaded again by the next need().
  L.register("WaffleExampleWorkerSource", {scripts:["example-worker-source.js"]}); defines["example-worker-source.js"] = "WaffleExampleWorkerSource";
  await L.need("WaffleExampleWorkerSource");
  assert.equal(L.release("WaffleExampleWorkerSource"), true);
  assert.equal(globalThis.WaffleExampleWorkerSource, undefined);
  assert.equal(L.has("WaffleExampleWorkerSource"), false);
  assert.equal(L.release("WaffleExampleWorkerSource"), false, "nothing is held to let go");
  appended.length = 0;
  assert.equal((await L.need("WaffleExampleWorkerSource")).from, "example-worker-source.js");
  assert.deepEqual(appended, ["example-worker-source.js"], "its script runs again");
  // A name another module of the same request defines (WaffleProjectRules comes with WaffleRules) is
  // looked for once that module has loaded, whatever the order of the names.
  L.register("WaffleBundle", {scripts: ["bundle.js"]}); defines["bundle.js"] = "WaffleBundle"; alsoDefines["bundle.js"] = ["WaffleBundleRecords"];
  const [records, bundle] = await L.need(["WaffleBundleRecords", "WaffleBundle"]);
  assert.equal(records.from, "bundle.js"); assert.equal(bundle.from, "bundle.js");
  await assert.rejects(L.need(["WaffleBundle", "WaffleNope"]), {part: "WaffleNope", message: "Part of Waffle is not available in this build."});
  assert.equal(loadCounts().failed,1,"a successful retry preserves the earlier failure");
  session.stop();
  // A script that reads its dependency when it runs stops when that one failed; both run again for the next need().
  L.register("WaffleBase", {scripts: ["base.js"]}); defines["base.js"] = "WaffleBase";
  L.register("WaffleOnBase", {scripts: ["on-base.js"], deps: ["WaffleBase"]}); defines["on-base.js"] = "WaffleOnBase"; readsAtLoad["on-base.js"] = "WaffleBase";
  failNext = "base.js";
  await assert.rejects(L.need("WaffleOnBase"), {part: "base.js"});
  await tick(); await tick();
  assert.equal((await L.need("WaffleOnBase")).from, "on-base.js");
  // One that reads it and runs all the same holds nothing of it: it runs again too, and so does what reads that one. One
  // that does not read it as it runs stays, and so does a script that another module lists, which does without the failed one.
  const module = (name, scripts, deps, reads) => { L.register(name, {scripts, deps}); for (const [src, global] of Object.entries(reads)) defines[src] = global; };
  module("WaffleHoldsBase", ["holds-base.js"], ["WaffleBase"], {"holds-base.js": "WaffleHoldsBase"}); probes["holds-base.js"] = "WaffleBase";
  module("WaffleHoldsHolder", ["holds-holder.js"], ["WaffleHoldsBase"], {"holds-holder.js": "WaffleHoldsHolder"}); probes["holds-holder.js"] = "WaffleHoldsBase";
  module("WaffleUsesBase", ["shared.js", "uses-base.js"], ["WaffleBase"], {"shared.js": "WaffleShared", "uses-base.js": "WaffleUsesBase"}); probes["shared.js"] = "WaffleBase";
  module("WaffleAlone", ["shared.js", "alone.js"], [], {"alone.js": "WaffleAlone"});
  L.release("WaffleBase"); failNext = "base.js"; appended.length = 0;
  const [holder, uses, alone] = await Promise.allSettled(["WaffleHoldsHolder", "WaffleUsesBase", "WaffleAlone"].map(name => L.need(name)));
  assert.deepEqual([holder.reason.part, uses.reason.part], ["base.js", "base.js"]);
  assert.equal(alone.value?.from, "alone.js", "a module that does not need the failed script is there");
  assert.deepEqual(["WaffleBase", "WaffleHoldsBase", "WaffleHoldsHolder", "WaffleAlone"].map(name => L.has(name)), [false, false, false, true]);
  assert.deepEqual([globalThis.WaffleHoldsBase, globalThis.WaffleHoldsHolder, L.failed("WaffleHoldsHolder")], [undefined, undefined, true]);
  const once = ["base.js", "holds-base.js", "holds-holder.js", "shared.js", "uses-base.js", "alone.js"];
  assert.deepEqual(appended, once);
  await L.need(["WaffleHoldsHolder", "WaffleUsesBase"]);
  assert.deepEqual(appended.slice(once.length), ["base.js", "holds-base.js", "holds-holder.js"], "what read it ran again, in order, and nothing else");
  // The real ones: Checks and its cross-domain checks read WaffleFindings as they load.
  for (const f of L.files("WaffleChecks").filter(f => f.endsWith(".js"))) defines[f] ??= /^globalThis\.(\w+) = /m.exec(fs.readFileSync(path.join(app, f), "utf8"))?.[1];
  for (const src of ["shell/problems-diagnostics/checks.js", "packages/cross-checks/cross-findings.js", "packages/drc/drc-findings.js", "packages/erc/erc-findings.js"]) {
    delete globalThis[defines[src]]; readsAtLoad[src] = "WaffleFindings";
  }
  L.release("WaffleFindings"); failNext = "kernel/findings/findings.js";
  await assert.rejects(L.need("WaffleChecks"), {part: "kernel/findings/findings.js"});
  for (let i = 0; i < 4; i++) await tick();
  await L.need("WaffleChecks");
  assert.ok(globalThis.WaffleChecks && globalThis.WaffleCrossFindings && globalThis.WaffleChecksCross && globalThis.WaffleDRCFindings && globalThis.WaffleERCFindings, "all of them ran again");
  // Two files of one module: the STEP reader reads its triangulation as it loads.
  const [triangulation, reader] = ["step-triangulation.js", "step-import.js"].map(f => "packages/mcad-dxf/" + f);
  Object.assign(defines, {[triangulation]: "WaffleSTEPTriangulation", [reader]: "WaffleSTEPImport"}); readsAtLoad[reader] = "WaffleSTEPTriangulation";
  delete globalThis.WaffleSTEPTriangulation; delete globalThis.WaffleSTEPImport; L.release("WaffleSTEPImport"); failNext = triangulation;
  await assert.rejects(L.need("WaffleSTEPImport"), {part: "packages/mcad-dxf/step-triangulation.js"});
  for (let i = 0; i < 4; i++) await tick();
  assert.equal((await L.need("WaffleSTEPImport")).from, reader);
  // The translator's own two scripts: it is there once it can ask, and not before, whichever of them did not load.
  assert.equal(translator.length, 2);
  for (const f of L.files("WaffleTranslatorClient").filter(f => f.endsWith(".js"))) defines[f] ??= /^globalThis\.(\w+) = /m.exec(read(f))?.[1];
  delete globalThis.WaffleJobs; new Function(read("kernel/jobs/jobs.js"))();
  const jobs = globalThis.WaffleJobs;
  for (const src of [translator[0], "kernel/jobs/jobs.js", translator[1]]) {
    if (translator.includes(src)) { globalThis.WaffleJobs = jobs; failNext = src; } else globalThis.WaffleJobs = {};
    const loading = assert.rejects(L.need("WaffleTranslatorClient"), translator.includes(src) ? {part: src} : /did not load/);
    for (let i = 0; i < 6; i++) { assert.equal(globalThis.WaffleTranslatorClient, undefined); assert.equal(L.has("WaffleTranslatorClient"), false); await tick(); }
    await loading;
  }
  assert.equal(typeof (await L.need("WaffleTranslatorClient")).import, "function", "asked for again");
  assert.deepEqual(stopped, [translator[1], translator[1]], "without what it needs, the second one does nothing");
  assert.equal(D.performance,null);
  // An engine and its UI in one entry: a file loaded by hand (a Node harness) is not loaded again.
  {
    const kept = [globalThis.WaffleVariants, globalThis.WaffleVariantsUI], engine = {};
    L.release("WaffleVariants");
    globalThis.WaffleVariants = engine; delete globalThis.WaffleVariantsUI; appended.length = 0;
    assert.equal(L.has("WaffleVariants"), false, "its UI is still to load");
    assert.equal(await L.need("WaffleVariants"), engine);
    assert.deepEqual(appended.filter(f => f.endsWith(".js")), ["packages/editor-tools/variants-ui.js"], "the engine is not loaded again");
    globalThis.WaffleVariantsUI = {}; appended.length = 0;
    assert.equal(L.has("WaffleVariants"), true, "both files loaded by hand");
    assert.equal(await L.need("WaffleVariants"), engine);
    assert.deepEqual(appended, []);
    [globalThis.WaffleVariants, globalThis.WaffleVariantsUI] = kept;
  }
  // prefetch never throws and loads on idle.
  appended.length = 0; L.prefetch(["WaffleSwap", "WaffleNope"]); assert.equal(appended.length, 0, "nothing before idle");
  for (let i = 0; i < 20 && !appended.length; i++) await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(appended, ["kernel/model/board-edit.js"], "what WaffleSwap stands on comes first");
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
  assert.equal(globalThis.WafflePolygonPour.from, "packages/pcb-pours/polygon-pour.js");
  assert.equal(L.engine(), null, "nor does board work no command starts, in a hidden window");
  assert.ok(!appended.includes("engine-core.js"), "executing the hidden command never starts Wasm");
  globalThis.document.visibilityState = "visible";
  // The live refill loads the engine itself: the bridge loads and settles once, then there is nothing to load.
  let settles = 0;
  defines["engine-core.js"] = "WaffleEngine";
  const load = L.engine();
  assert.ok(!appended.includes("engine-core.js"), "asking whether there is an engine to load loads nothing");
  const engine = load();
  await L.need("WaffleEngine");
  globalThis.WaffleEngine = {settled:false, loadBrowser: async () => { settles++; globalThis.WaffleEngine = {settled:true}; }};
  assert.ok(engine instanceof Promise);
  await engine;
  await L.engine()();
  assert.equal(settles, 1, "a bridge whose kernels have not settled is asked for them");
  assert.equal(L.engine(), null, "a settled engine needs no wait");
  assert.deepEqual(appended.filter(f => f === "engine-core.js"), ["engine-core.js"]);
  L.release("WaffleEngine"); delete defines["engine-core.js"]; appended.length = 0;
  failNext = "engine-core.js";
  assert.deepEqual(await L.need(L.forAction("repour", "pcb")), [...kernels, undefined], "an unavailable optional engine leaves every JS provider usable");
  assert.deepEqual(appended.filter(f => f === "engine-core.js"), ["engine-core.js"], "the visible command actually attempted the optional bridge once");
  assert.deepEqual(L.forAction("repour", "pcb"), required, "subsequent commands can run directly with JS");
  assert.equal(L.engine(), null, "and the live refill does not ask for a missing engine again");
  {
    // Asked for by the live refill first, a missing engine leaves it on the JS kernels.
    Function("module", read("lazy.js"))(undefined);
    const fresh = globalThis.WaffleLazy;
    globalThis.WaffleLazy = L; failNext = "engine-core.js";
    await fresh.engine()();
    assert.equal(fresh.engine(), null, "a missing engine is asked for once");
    assert.deepEqual(fresh.forAction("repour", "pcb"), fresh.forAction("repour", "schematic"), "by commands and the live refill alike");
  }
  assert.deepEqual(await L.need(required), kernels);
  Object.assign(defines, {"packages/history-diff-merge/history-artwork.js":"WaffleHistoryArtwork", "packages/editor-tools/clip-history.js":"WaffleClipHistory",
    "kernel/journal/fixed-journal.js":"WaffleFixedJournal", "kernel/journal/journal.js":"WaffleJournal", "kernel/transactions/undo-store.js":"WaffleUndoStore", "packages/history-diff-merge/history-panel.js":"WaffleHistoryPanel", "packages/drc/rule-groups.js":"WaffleRuleGroups"});
  appended.length = 0;
  await Promise.all([L.need("WaffleClipHistory"), L.need("WaffleHistoryPanel"), L.need("WaffleRuleGroups")]);
  assert.deepEqual(appended.filter(file=>file.endsWith(".css")), ["packages/history-diff-merge/history-artwork.css", "shell/ui/history-panels.css",
    "packages/editor-tools/clip-history.css", "packages/history-diff-merge/history-panel.css", "shell/ui/rule-set-lists.css", "packages/drc/rule-groups.css"]);
  assert.equal(L.has("WaffleMotionDiagnostics"), false, "the optional extension has not requested diagnostics");
  assert.ok(!appended.includes("packages/editor-tools/motion-service.js"));
  appended.length = 0;
  const diagnostics = await L.need("WaffleMotionDiagnostics");
  assert.deepEqual(appended.filter(file => motionProviders.has(file)), [...motionProviders],
    "the optional diagnostics service loads its motion, broker and catalogue providers first");
  assert.deepEqual(diagnostics.inspect("active", {}), {count: 0});
  assert.throws(() => diagnostics.inspect("unknown", {}), /Unknown motion diagnostic/);
  await L.need("WaffleMotionDiagnostics");
  assert.equal(appended.filter(file => file === "packages/editor-tools/motion-service.js").length, 1);
  // These features are requested after the variants sheet, which remains last in the cascade.
  Object.assign(defines, {"packages/pcb-editing/board-shape.js":"WaffleBoardShapeAuthoring", "packages/pcb-editing/board-shape-editing.js":"WaffleBoardShapeEditing",
    "packages/pcb-editing/board-shape-ui.js":"WaffleBoardShapeUI", "shell/problems-diagnostics/messages.js":"WaffleMessages", "kernel/findings/findings.js":"WaffleFindings", "shell/ui/owner-layer.js":"WaffleLayer",
    "packages/pcb-stackup/stackup-ui.js":"WaffleStackupUI", "packages/pcb-stackup/viastack-ui.js":"WaffleViaStackUI", "packages/pcb-pours/polygon-pour-ui.js":"WafflePolygonPourUI",
    "packages/fab-outputs/fab-presets.js":"WaffleFabPresets", "packages/fab-outputs/presets/jlcpcb.js":"WaffleFabPresetsJLCPCB", "packages/fab-outputs/fab-profiles.js":"WaffleFabProfiles"});
  failedStyle = "packages/pcb-editing/board-shape.css";
  const [shape, messages] = await Promise.all([L.need("WaffleBoardShapeUI"), L.need("WaffleMessages"), L.need("WaffleStackupUI"), L.need("WaffleViaStackUI"), L.need("WafflePolygonPourUI")]);
  assert.equal(shape.from, "packages/pcb-editing/board-shape-ui.js", "a failed stylesheet keeps the feature available");
  assert.equal(messages.from, "shell/problems-diagnostics/messages.js");
  assert.deepEqual(cascade.flatMap(node => node.href ? [node.href] : []), styledFeatures,
    "reverse and concurrent demand still inserts styles into their original positions");
  delete globalThis.WafflePower;
  delete globalThis.document;
  console.log("lazy loader: registry, order, dedupe, CSS, retry and prefetch OK");
}
require("../support/async-suite.cjs")(main);
