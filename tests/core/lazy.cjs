"use strict";
// Lazy module loader (app/lazy.js): registry consistency with index.html and disk, dependency order,
// de-duplication, stylesheets, failures, retries and prefetch against a fake document.
const {assert, eq, load, eqTable, tick} = require("../support/kernel-test.cjs"), fs = require("node:fs"), path = require("node:path");
const app = path.join(__dirname, "../../app"), read = f => String(fs.readFileSync(path.join(app, f), "utf8"));
const exists = f => { try { fs.readFileSync(path.join(app, f)); return true; } catch { return false; } };
load("lazy", "layers", "diagnostics", "keymap");
const L = globalThis.WaffleLazy, D = globalThis.WaffleDiagnostics, html = read("index.html");
const eager = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]), eagerCss = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]);
const P = "packages/", K = "kernel/", S = "shared/", U = "shell/", pref = (d, ...fs) => fs.map(f => d + f), ticks = async n => { for (; n--;) await tick(); };
const CALL = "WaffleLazy.register("; let inline = 0;
for (const [, body] of html.matchAll(/<script>([\s\S]*?)<\/script>/g))
  for (let at = body.indexOf(CALL); at >= 0; at = body.indexOf(CALL, at + CALL.length)) {
    let dp = 0, q = null, end = at + CALL.length - 1;
    for (; end < body.length; end++) {
      const c = body[end];
      if (q) { if (c === "\\") end++; else if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if ("([{".includes(c)) dp++; else if (")]}".includes(c) && !--dp) break;
    }
    Function("WaffleLazy", body.slice(at, end + 1))(L); inline++;
  }
assert.ok(inline >= 16); for (const n of L.modules()) assert.doesNotThrow(() => L.files(n), n);
const overlay = S + "geometry-graphics/polygon-overlay.js", curves = K + "geometry/resolved-geometry-curves.js", material = K + "geometry/geometry-material.js", land = K + "geometry/land-contours.js";
const commitGraph = U + "ui/commit-graph.js", allFiles = L.files(), before = (l, a, b) => assert.ok(l.includes(a) && l.indexOf(a) < l.indexOf(b), a + "<" + b);
const styledFeatures = pref(P, "erc/erc.css", "pcb-stackup/stackup.css", "pcb-editing/board-shape.css", "pcb-stackup/viastack.css",
  "drc/rules-editor.css", "pcb-pours/polygon-pour.css", "editor-tools/variants.css");
const styleSlots = [...html.matchAll(/<template id="lazy-style:([^"]+)"><\/template>/g)].map(([, h]) => h);
eq([styleSlots, L.files("WaffleLandContours"), L.files("WaffleBoardShape"), L.files("WaffleConnectivity"),
  L.files("WaffleExtensions").filter(f => /revision-store|format2\//.test(f)), L.files("WaffleContextMenu"), L.board()],
[styledFeatures, [overlay, curves, material, land], [overlay, curves, material, P + "pcb-editing/board-shape.js"], [overlay, curves, material, land, P + "connectivity/connectivity.js"], [],
  [...L.files("WaffleLayer"), U + "workbench/context-menu.js"],
  ["WaffleStackup", "WaffleViaStack", "WafflePolygonPour", "WafflePolygonPourUI", "WaffleRooms", "WaffleRules", "WafflePCBDraw", "WafflePCBDrawUI"]]);
assert.ok(!eager.includes(land) && !eager.includes(curves) && L.files("WafflePolygonPour").includes(curves) && !L.files("WaffleHistoryEntry").includes(commitGraph)
  && !L.files("WaffleContextMenu").includes(U + "navigation/crossprobe.js") && L.files("WaffleDesignReview").includes(P + "connectivity/connectivity.js")
  && L.files("WaffleRules").includes(P + "pcb-editing/pcb-draw.js") && !L.files("WafflePCBDraw").includes(P + "drc/rules.js")
  && !L.files(L.board()).includes(P + "pcb-editing/board-shape.js") && L.files(["WaffleSupportPlace"]).includes(P + "pcb-editing/pcb-draw.js")
  && /WaffleOutputJobs"[^)]*"WaffleVariants","WafflePDF"/.test(html) && !allFiles.includes(S + "geometry-graphics/geometry.js"));
for (const m of ["WaffleThermal", "WaffleIPC2152"]) assert.ok(L.files(m).includes(P + "pdn/pdn.js"));
for (const n of ["WaffleBoardShapeEditing", "WaffleBoardShapeSources", "WaffleDXF", "WaffleSTEP", "WaffleViaFence"]) {
  const fs_ = L.files(n); assert.ok(fs_.includes(P + "pcb-editing/board-shape.js") && fs_.indexOf(P + "pcb-editing/board-shape.js") < fs_.length - 1, n);
}
for (const f of styledFeatures) assert.ok(!eagerCss.includes(f) && L.stylesheets().includes(f));
for (const f of allFiles) assert.ok(exists(f) && !eager.includes(f), f); for (const c of L.stylesheets()) assert.ok(exists(c) && !eagerCss.includes(c), c);
const pubRe = s => new RegExp("\\b(?:" + ["globalThis", ...[...s.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\s*[,;]/g)]
  .map(m => m[1].replace(/[$]/g, "\\$&"))].join("|") + ")\\.(Waffle\\w+)\\s*=", "g");
for (const n of L.modules()) assert.ok(L.files(n).some(f => [...read(f).matchAll(pubRe(read(f)))].some(m => m[1] === n)), n);
const menuActions = new Set([...html.matchAll(/data-action="([^"]+)"/g)].map(m => m[1]));
for (const a of L.actions()) for (const k of ["schematic", "pcb"]) for (const n of L.forAction(a, k) || []) assert.ok(L.modules().includes(n));
for (const a of ["bom", "fab", "drc", "erc", "compare", "export", "teardrops", "extensions", "view-config", "stackup"]) assert.ok(menuActions.has(a) && L.forAction(a, "pcb"));
for (const [acts, need] of [[["repour", "repour-selected", "drc", "connectivity"], "WaffleEngine"], [["rules"], "WaffleRulesEditor"], [["stackup"], "WaffleStackupUI"],
  [["board-shape", "board-dimensions", "board-wizard", "import-dxf", "export-dxf"], "WaffleBoardShapeUI"]])
  for (const a of acts) assert.ok(L.forAction(a, "pcb").includes(need), a);
eqTable((a, k) => L.forAction(a, k), [[["route", "schematic"], null], [["route", "pcb"], ["WaffleRouter"]], [["select", "pcb"], null], [["save", "pcb"], null],
  [["via", "pcb"], ["WaffleViaStack", "WaffleRules"]], [["via", "schematic"], null], [["viaTemplates", "pcb"], ["WaffleViaStackUI"]], [["length", "pcb"], ["WaffleLengthUI"]],
  [["length-tune", "pcb"], ["WaffleLengthUI"]], [["eco", "schematic"], ["WaffleECOView", "WaffleRooms"]], [["print", "pcb"], ["WafflePrintUI"]], [["variants", "schematic"], ["WaffleVariants"]],
  ...["cross-probe", "cross-select", "context-menu"].map(x => [[x, "schematic"], ["WaffleCrossProbe"]]),
  [["highlight-net", "pcb"], ["WaffleCrossProbe", "WaffleContextMenu"]],
  [["net-properties", "pcb"], ["WaffleNetsPanel", "WaffleNetsTable"]],
  [["insert-palette", "pcb"], ["WafflePaletteActions"]],
  [["open-foreign", "pcb"], ["WaffleDesignReader"]],
  [["save-import-export", "pcb"], ["WaffleImportExport"]],
  [["open-translator-registry", "pcb"], ["WaffleTranslatorRegistry"]],
  [["import-report", "pcb"], ["WaffleImportReports"]],
  ...["select-net-pick", "delete-net-copper", "unroute-connection"].map(x => [[x, "pcb"], ["WaffleAltiumKeys"]]),
  ...["room-move", "rooms-fit", "rooms-lock", "rooms-show", "room-delete"].map(x => [[x, "pcb"], ["WaffleRooms"]]),
  ...["library-panel", "footprint-wizard", "footprint-editor", "symbol-editor", "edit-footprint", "edit-symbol", "library-sources"].map(x => [[x, "schematic"], ["WaffleLibrary"]])]);
const lazyGlobals = new Set([...L.modules(), "WaffleDiffPair", "WaffleFanout", "WaffleAPI", "WaffleScripting", "WaffleBOMOptimiser", "WaffleSCH", "WafflePCB", "WaffleSourceFile", "CFB"]);
const lateReads = new Set([K + "records/rule-scope-demand.js WaffleDesignQueryRecord", U + "canvas-host/canvas.js WafflePCBText", U + "workbench/workbench.js WaffleContextMenu"]);
for (const f of eager) if (f !== U + "workbench/editor.js" && f !== "lazy.js")
  for (const m of read(f).matchAll(/^ {0,2}(?:const|let|var)\s[^\n]*?=\s*\(?(?:globalThis\.|window\.|root\.)?(Waffle[A-Za-z]+|CFB)\b/gm))
    assert.ok(!lazyGlobals.has(m[1]) || lateReads.has(f + " " + m[1]), f + " " + m[1]);
for (const f of [U + "navigation/crossprobe-input.js", U + "project-io-staging/io-browser.js", K + "geometry/board-shape-core.js", P + "schematic-authoring/sch-objects.js"])
  assert.ok(eager.includes(f));
for (const f of [...pref(U, "navigation/crossprobe.js", "workbench/windowed-table.js", "canvas-host/pcb-net-labels.js"),
  ...pref(S, "pdf-fonts/pdf.js", "geometry-graphics/stroke-font.js", "geometry-graphics/vectorize.js"),
  ...pref(P, "connectivity/nets-table.js", "import-export-altium/io.js", "eco-netlist/eco.js", "pcb-editing/rooms.js", "drc/rules.js", "drc/altium-rules.js", "translator-worker/import-link.js",
    "pcb-stackup/stackup.js", "pcb-stackup/viastack.js", "pcb-pours/polygon-pour.js", "library/library-panel.js", "library/part-inspector.js", "library/footprint-wizard.js",
    "library/footprint-editor.js", "library/symbol-editor.js", "fab-outputs/print.js", "editor-tools/variants.js", "schematic-authoring/multichannel.js",
    "pcb-editing/board-shape-ui.js", "translator-worker/board-shape-sources.js", "pcb-editing/board-shape.js", "pcb-editing/pcb-text.js", "pcb-editing/pcb-text-rich.js",
    "schematic-authoring/sch-object-tools.js")]) assert.ok(allFiles.includes(f) && !eager.includes(f), f);
assert.ok(!/[^.?\w]WaffleDesignReview\.connectivity\}/.test(read(U + "workbench/editor.js").replace(/globalThis\.WaffleDesignReview&&\{open:WaffleDesignReview\.connectivity\}/, "")));
assert.ok(!/(?<![.\w])WaffleWireEdit\./.test(read(U + "workbench/editor.js")), "editor.js must guard every WaffleWireEdit dereference before lazy load");
const pcbText = P + "pcb-editing/pcb-text.js";
for (const [list, a, b] of [[eager, "lazy.js", U + "workbench/editor.js"], [eager, S + "geometry-graphics/path-record.js", U + "canvas-host/canvas.js"],
  [eager, S + "geometry-graphics/geometry.js", K + "model/spatial.js"], [L.files("WaffleHistoryView"), commitGraph, P + "history-diff-merge/history-view.js"],
  [L.files("WaffleImportFormats"), P + "schematic-authoring/sch-curves.js", P + "import-export-kicad/import-kicad.js"],
  [L.files("WaffleImportFormats"), P + "import-export-kicad/kicad-copper.js", P + "import-export-kicad/import-kicad.js"],
  [L.files("WaffleImportFormats"), P + "import-export-kicad/kicad-pcb-fast.js", P + "import-export-kicad/import-kicad.js"],
  [L.files("WaffleImportFormats"), P + "drc/rules.js", P + "import-export-kicad/import-kicad.js"],
  [L.files("WaffleImportFormats"), K + "format2/source-file.js", P + "import-export-eagle-easyeda/import-easyeda.js"],
  [L.files("WaffleKiCad"), P + "import-export-kicad/kicad-copper.js", P + "import-export-kicad/kicad-export.js"],
  [L.files("WaffleKiCad"), S + "parsers/kicad-records.js", P + "import-export-kicad/kicad-export.js"],
  ...[...pref(P, "pcb-routing/router.js", "drc/drc.js", "fab-outputs/fab-outputs.js", "pcb-routing/length-tuning.js", "pcb-stackup/rigid-flex.js", "import-export-kicad/kicad-export.js",
    "pcb-autorouter/autorouter.js", "fab-outputs/fab-profiles.js").map(x => [P + "drc/rules.js", x]), [P + "import-export-altium/io.js", P + "translator-worker/import-worker-client.js"],
  [S + "geometry-graphics/stroke-font.js", pcbText], [S + "geometry-graphics/stroke-font.js", P + "fab-outputs/fab-outputs.js"],
  [S + "geometry-graphics/vectorize.js", P + "pcb-editing/pcb-text-rich.js"], [P + "pcb-editing/pcb-text-rich.js", P + "fab-outputs/fab-outputs.js"],
  [S + "geometry-graphics/vectorize.js", P + "editor-tools/logo-creator.js"], [S + "pdf-fonts/pdf.js", P + "fab-outputs/print.js"],
  [P + "pcb-placement/designator-place.js", P + "pcb-editing/pcb-draw.js"],
  ...[...pref(P, "pcb-editing/pcb-draw.js", "pcb-editing/pcb-text-rich.js", "library/catalogue.js", "library/footprint-editor.js"), S + "pdf-fonts/pdf.js"].map(x => [pcbText, x]),
  ...pref(P, "bom/bom.js", "fab-outputs/fab-outputs.js", "mcad-dxf/step-export.js", "stress/stress.js").map(x => [P + "editor-tools/variants.js", x]),
  ...[...pref(P, "eco-netlist/eco.js", "erc/erc.js", "bom/bom.js", "pcb-editing/rooms.js", "annotate/annotate.js"), K + "runtime/atrium-api.js"]
    .map(x => [P + "schematic-authoring/multichannel.js", x])].map(([a, b]) => [allFiles, a, b])]) before(list, a, b);
assert.ok(!L.files("WaffleKiCad").includes(P + "translator-worker/import-formats.js"), "WaffleKiCad must not pull in WaffleImportFormats");
const scopeBook = (scope, ex = {}) => ({version: 3, list: [{id: "rule", type: "ercUnconnectedPins", enabled: true, scope, ...ex}]});
const allSc = {languageVersion: 1, source: "object"}, scoped = {languageVersion: 1, source: 'object where component.designator = "J1"'};
const bRd = ["WaffleRules", "WaffleGeometryCurves", "WaffleConnectivity"], doc = (kind, ex) => ({documents: [{kind, ...ex}]});
eqTable(p => L.validatorsFor(p), [[[{bomViews: [], layoutBlocks: []}], ["WaffleBOM", "WaffleBlocks"]], [[{}], []], [[doc("pcb")], ["WaffleRules"]],
  [[doc("pcb", {stackup: {substacks: [{id: "flex"}], regions: [{id: "a"}]}})], ["WaffleRules", "WaffleRigidFlex"]], [[{rules: {}, ...doc("schematic")}], ["WaffleRules"]],
  [[{rules: scopeBook(allSc), documents: []}], ["WaffleRules"]], [[{rules: scopeBook(scoped, {enabled: false}), documents: []}], ["WaffleRules"]],
  [[{rules: scopeBook(scoped, {severity: "off"}), documents: []}], ["WaffleRules", "WaffleDesignQuery"]],
  [[{rules: scopeBook(allSc, {type: "clearance", scope2: scoped}), documents: []}], ["WaffleRules", "WaffleDesignQuery"]], [[doc("schematic")], []],
  [[{variants: []}], ["WaffleVariants"]], [[{multichannel: {}}], ["WaffleMultichannel"]], [[doc("schematic", {items: [{kind: "sheetsymbol"}]})], ["WaffleMultichannel"]],
  [[doc("schematic", {items: [{kind: "part"}]})], []], [[doc("pcb", {items: [{kind: "label", text: "A", font: "truetype"}]})], [...bRd, "WafflePCBText", "WafflePCBNetLabels", "WafflePCBTextRich"]],
  [[doc("pcb", {items: [{kind: "label", text: "A", inverted: true}]})], [...bRd, "WafflePCBText", "WafflePCBNetLabels", "WafflePCBTextRich"]],
  [[doc("pcb", {items: [{kind: "label", text: "A"}, {kind: "part"}]})], [...bRd, "WafflePCBText", "WafflePCBNetLabels"]], [[doc("pcb", {items: []})], bRd],
  [[doc("pcb", {items: [], pcbDrawing: {annotations: {"components6/data#0": [{field: "ref", font: "barcode"}]}}})], [...bRd, "WafflePCBTextRich"]],
  [[{library: [{footprint: {shapes: [{kind: "text", font: "truetype"}]}}]}], ["WafflePCBTextRich"]]]);
eq([L.needsRuleQuery({...scopeBook(scoped, {type: "width", set: "Fab"}), ruleSets: [{name: "Fab", enabled: false}]}, "pcb"), L.needsRuleQuery({list: [null], ruleSets: "invalid"}),
  L.boardRenderers(doc("pcb", {stackup: {substacks: [{id: "flex"}], regions: [{id: "a"}]}})).includes("WaffleRigidFlex"),
  L.boardRenderers(doc("pcb", {stackup: {substacks: [], regions: [{id: "a"}]}})).includes("WaffleRigidFlex"),
  L.boardRenderers(doc("pcb", {boardShape: {cutouts: [[]]}})).includes("WaffleGeometryCurves"), L.boardRenderers(doc("pcb")).includes("WaffleGeometryCurves"),
  L.boardRenderers(doc("pcb", {items: []})).includes("WaffleGeometryCurves"),
  L.boardRenderers(doc("pcb", {lengthTuning: {meanders: [{id: "m1"}]}})).includes("WaffleLengthUI")], [false, false, true, false, true, false, true, true]);
require("../support/async-suite.cjs")(async () => {
  const appended = [], cascade = styleSlots.map(href => ({id: "lazy-style:" + href})), stopped = [], alsoDefines = {}, readsAtLoad = {}, defines = {};
  const reg = (n, s, o, acts) => { L.register(n, {scripts: [s], ...o}, acts); defines[s] = n; }, clr = () => (appended.length = 0);
  let failNext = null, variantSheet, failedStyle;
  const failRetry = async (mod, src, n = 2) => { failNext = src; await assert.rejects(L.need(mod), {part: src, message: "Part of Waffle did not load. Try again, or restart Waffle."}); await ticks(n); };
  const probes = {}; // a script that reads this global as it runs, and defines its own whether it is there or not
  const motionProviders = new Set([...pref(U, "ui/surface-motion.js", "workbench/editor-motion.js", "commands-keymap/command-broker.js"),
    "butter-catalog.js", P + "editor-tools/motion-service.js"]);
  const translator = L.files("WaffleTranslatorClient").filter(f => f.startsWith(P + "translator-worker/import-worker-client") || f.endsWith("translator-jobs.js"));
  for (const f of allFiles) if (f.endsWith(".js") && f !== "engine-core.js") { const s = read(f), found = [...s.matchAll(pubRe(s))].map(m => m[1]); if (found.length) defines[f] = found[0]; }
  const attach = node => {
    appended.push(node.src || node.href);
    if (node.href === P + "editor-tools/variants.css") { variantSheet = node; return; }
    setTimeout(() => {
      if (node.src === failNext || node.href === failedStyle && failedStyle) { failNext = failedStyle = null; node.onerror(); return; }
      document.currentScript = node; void globalThis[probes[node.src]];
      if (motionProviders.has(node.src)) require(path.join(app, node.src));
      else if (translator.includes(node.src)) try { new Function(read(node.src))(); } catch { stopped.push(node.src); }
      else if (node.src && defines[node.src] && (!readsAtLoad[node.src] || globalThis[readsAtLoad[node.src]])) globalThis[defines[node.src]] = {from: node.src};
      for (const n of alsoDefines[node.src] || []) globalThis[n] = {from: node.src};
      document.currentScript = null; (node.onload || (() => {}))();
    }, 0);
  };
  globalThis.document = {documentElement: {dataset: {}}, addEventListener() {}, head: {append: attach}, querySelectorAll: () => [],
    getElementById: id => { const s = cascade.find(n => n.id === id); return s && {before(n) { cascade.splice(cascade.indexOf(s), 1, n, s); attach(n); }}; },
    createElement: tag => ({tag, remove() { this.removed = true; }})};
  eq([L.has("WaffleBOM"), D.performance], [false, null]);
  eqTable((a, k) => L.diagnosticAction(a, k), [[["bom", "pcb"], "manufacturing"], [["drc", "pcb"], "drc"], [["review-changes", "pcb"], "history"], [["select", "panel"], "panel"],
    [["route", "schematic"], "schematic"], [["route", "pcb"], "routing"], [["view-3d", "pcb"], "3d"], [["drawing-text", "drawing"], "drawing"],
    [["panelize", "pcb"], "panel"], [["crash-diagnostics", "pcb"], null], [["extension.example-private-id", "private-doc-kind"], null]]);
  const session = D.startPerformance(), rows = () => D.performanceSnapshot().rows, loadCounts = () => rows().find(r => r.component === "ui" && r.operation === "load").counts;
  const a = L.need("WaffleBOM"), b = L.need("WaffleBOM"); assert.equal(L.pending("WaffleBOM"), true); await tick();
  assert.ok(globalThis.WaffleBOM && globalThis.WaffleVariants && !L.has("WaffleBOM") && variantSheet);
  variantSheet.onload(); assert.equal((await Promise.all([a, b]))[0].from, P + "bom/bom.js");
  eq(appended, [...pref(S, "encoding-crypto/base64.js", "encoding-crypto/zip.js"), ...pref(P, "editor-tools/variants.js", "editor-tools/variants-ui.js",
    "editor-tools/variants.css", "schematic-authoring/multichannel.js"), U + "ui/kit.js", ...pref(P, "bom/part-choices.js", "bom/bom.js", "bom/bom-optimiser.js"),
  U + "ui/spreadsheet.css", P + "bom/bom.css", P + "bom/bom-optimiser.css"]);
  const bomLoad = loadCounts(); eq([L.pending("WaffleBOM"), L.has(["WaffleBOM", "WaffleZip"]), bomLoad.started, bomLoad.ready, bomLoad.completed], [false, true, 6, 6, 6]);
  const sheets = JSON.parse(html.match(/WaffleLazy\.register\("WaffleConstraintsView",\{scripts:\["packages\/drc\/constraints-view\.js"\],css:(\[[^\]]+\])/)[1]);
  eq(sheets, [U + "ui/spreadsheet.css", P + "drc/constraints.css"]); reg("WaffleConstraintsView", P + "drc/constraints-view.js", {css: sheets});
  clr(); const passive = L.need("WaffleConstraintsView", {measure: false}); eq(loadCounts(), bomLoad);
  await Promise.all([passive, L.need("WaffleConstraintsView"), L.need("WaffleConstraintsView")]);
  eq([appended, loadCounts().started], [[P + "drc/constraints-view.js", P + "drc/constraints.css"], bomLoad.started + 1]);
  const afterC = loadCounts(); clr(); await L.need("WaffleBOM"); eq([appended.length, loadCounts()], [0, afterC]);
  reg("PassiveProvider", "checks/passive-provider.js"); eq([(await L.need("PassiveProvider", {measure: false})).from, loadCounts()], ["checks/passive-provider.js", afterC]);
  reg("ExampleRuntimeProvider", "checks/example-private-script.js", {}, ["extension.example-private-id"]);
  await L.need("ExampleRuntimeProvider"); const extCmd = WaffleKeymap.registerCommand({id: "extension.example-private-id", category: "Reports"});
  eq([L.diagnosticAction("extension.example-private-id", "pcb"), loadCounts().started], [null, afterC.started + 1]); extCmd.dispose();
  const beforeDiag = rows(); await L.need("WaffleInputDiagnostics"); eq([rows(), JSON.stringify(rows()).includes("example-private")], [beforeDiag, false]);
  clr(); globalThis.WaffleRouter = {eager: true}; const [t, dp] = await L.need(["WaffleTeardrops", "WaffleDiffPair"]);
  eq([t.from, dp.from, globalThis.WaffleRouter.eager], [P + "pcb-editing/teardrops.js", P + "pcb-routing/diffpair.js", true]);
  eq(appended, [overlay, curves, material, land, ...pref(P, "insights/net-intent.js", "insights/net-intent-index.js"), K + "transactions/edit-summary.js", K + "model/signals.js",
    S + "parsers/altium-records.js", P + "drc/altium-rules.js", K + "records/design-query-record.js", ...pref(P, "pcb-stackup/stackup-materials.js", "impedance/impedance.js",
      "pcb-stackup/stackup.js", "pcb-stackup/viastack.js"), ...pref(S + "geometry-graphics/", "vectorize.js", "stroke-font.js"), ...pref(P, "pcb-editing/pcb-text.js",
      "pcb-editing/pcb-text-rich.js", "calculations/calculation-intent.js", "calculations/calculation-core.js"), K + "records/note-fields.js", P + "query/query-fields.js",
    K + "geometry/pcb-pours.js", U + "canvas-host/pour-paint.js", ...pref(P, "pcb-pours/polygon-pour.js", "pcb-editing/component-classes.js", "pcb-editing/rooms.js",
      "pcb-placement/designator-place.js", "pcb-editing/pcb-draw.js", "drc/rules.js"), K + "records/project-rules.js", P + "drc/drc-pours.js", P + "drc/creepage.js",
    K + "geometry/mask-openings.js", ...pref(P, "pcb-stackup/rigid-flex.js", "pcb-routing/region-limits.js", "pcb-routing/diffpair.js", "pcb-routing/route-feel.js",
      "pcb-routing/drag-reroute.js", "pcb-routing/route-feel.css", "pcb-editing/teardrops.js")]);
  new Function(read("translator-worker-modules.js"))();
  for (const f of [pcbText, P + "pcb-editing/pcb-text-rich.js", K + "records/note-fields.js", P + "query/query-fields.js"])
    for (const l of [appended, WaffleTranslatorWorkerModules["polygon-pour"]]) before(l, f, P + "pcb-pours/polygon-pour.js");
  for (const [k, f] of [["mcad-idf", S + "encoding-crypto/zip.js"], ["mcad-idx", S + "encoding-crypto/zip.js"],
    ["kicad-schematic", S + "parsers/sexpr.js"], ["altium-io", P + "translator-worker/import-scrub.js"]]) assert.ok(WaffleTranslatorWorkerModules[k].includes(f), k);
  const core = new Set(appended); clr(); assert.equal((await L.need("WaffleRulesEditor")).from, P + "drc/rules-editor.js");
  eq(appended, [K + "findings/findings.js", P + "query/query-exchange.js", P + "drc/altium-rule-conversion.js", ...pref(U, "ui/motion.js", "ui/spatial-motion.js", "ui/spatial-motion.css",
    "navigation/doc-views.js", "navigation/doc-views.css"), ...L.files("WaffleNumericFields").filter(f => !core.has(f) && f !== K + "findings/findings.js")
      .flatMap(f => f.endsWith("/calculation-checks.js") ? [f, f.replace(/js$/, "css")] : [f]), P + "drc/rules-editor.js", P + "drc/rules-editor.css"]);
  clr(); await failRetry("WaffleDRC", P + "drc/drc.js"); eq([loadCounts().failed, L.pending("WaffleDRC")], [1, false]);
  clr(); assert.equal((await L.need("WaffleDRC")).from, P + "drc/drc.js"); assert.ok(appended.includes(P + "drc/drc.js"));
  eq([globalThis.WaffleDesignators?.from, globalThis.WafflePCBTextRich?.from, globalThis.WaffleMaskOpenings?.from],
    [P + "pcb-placement/designator-place.js", P + "pcb-editing/pcb-text-rich.js", K + "geometry/mask-openings.js"]);
  await assert.rejects(L.need("WaffleNope"), /not available/);
  reg("WaffleExampleWorkerSource", "example-worker-source.js"); await L.need("WaffleExampleWorkerSource");
  eq([L.release("WaffleExampleWorkerSource"), globalThis.WaffleExampleWorkerSource, L.has("WaffleExampleWorkerSource"), L.release("WaffleExampleWorkerSource")], [true, undefined, false, false]);
  clr(); eq([(await L.need("WaffleExampleWorkerSource")).from, appended], ["example-worker-source.js", ["example-worker-source.js"]]);
  reg("WaffleBundle", "bundle.js"); alsoDefines["bundle.js"] = ["WaffleBundleRecords"];
  const [recs, bun] = await L.need(["WaffleBundleRecords", "WaffleBundle"]); eq([recs.from, bun.from], ["bundle.js", "bundle.js"]);
  await assert.rejects(L.need(["WaffleBundle", "WaffleNope"]), {part: "WaffleNope", message: "Part of Waffle is not available in this build."}); assert.equal(loadCounts().failed, 1); session.stop();
  reg("WaffleBase", "base.js"); reg("WaffleOnBase", "on-base.js", {deps: ["WaffleBase"]}); readsAtLoad["on-base.js"] = "WaffleBase";
  await failRetry("WaffleOnBase", "base.js"); assert.equal((await L.need("WaffleOnBase")).from, "on-base.js");
  // One that reads it and runs all the same holds nothing of it: it runs again too, and so does what reads that one. One
  // that does not read it as it runs stays, and so does a script that another module lists, which does without the failed one.
  reg("WaffleHoldsBase", "holds-base.js", {deps: ["WaffleBase"]}); probes["holds-base.js"] = "WaffleBase";
  reg("WaffleHoldsHolder", "holds-holder.js", {deps: ["WaffleHoldsBase"]}); probes["holds-holder.js"] = "WaffleHoldsBase";
  L.register("WaffleUsesBase", {scripts: ["shared.js", "uses-base.js"], deps: ["WaffleBase"]}); L.register("WaffleAlone", {scripts: ["shared.js", "alone.js"]});
  Object.assign(defines, {"shared.js": "WaffleShared", "uses-base.js": "WaffleUsesBase", "alone.js": "WaffleAlone"}); probes["shared.js"] = "WaffleBase";
  L.release("WaffleBase"); failNext = "base.js"; clr();
  const [holder, uses, alone] = await Promise.allSettled(["WaffleHoldsHolder", "WaffleUsesBase", "WaffleAlone"].map(n => L.need(n)));
  eq([holder.reason.part, uses.reason.part, alone.value?.from], ["base.js", "base.js", "alone.js"]);
  eq([["WaffleBase", "WaffleHoldsBase", "WaffleHoldsHolder", "WaffleAlone"].map(n => L.has(n)), globalThis.WaffleHoldsBase, globalThis.WaffleHoldsHolder, L.failed("WaffleHoldsHolder")],
    [[false, false, false, true], undefined, undefined, true]);
  const once = ["base.js", "holds-base.js", "holds-holder.js", "shared.js", "uses-base.js", "alone.js"]; eq(appended, once);
  await L.need(["WaffleHoldsHolder", "WaffleUsesBase"]); eq(appended.slice(once.length), ["base.js", "holds-base.js", "holds-holder.js"]); // what read it ran again, in order, and nothing else
  for (const s of [U + "problems-diagnostics/checks.js", ...pref(P, "cross-checks/cross-findings.js", "drc/drc-findings.js", "erc/erc-findings.js")]) {
    delete globalThis[defines[s]]; readsAtLoad[s] = "WaffleFindings";
  }
  L.release("WaffleFindings"); await failRetry("WaffleChecks", K + "findings/findings.js", 4); await L.need("WaffleChecks");
  assert.ok(globalThis.WaffleChecks && globalThis.WaffleCrossFindings && globalThis.WaffleChecksCross && globalThis.WaffleDRCFindings && globalThis.WaffleERCFindings);
  const [tri, rdr] = pref(P + "mcad-dxf/", "step-triangulation.js", "step-import.js"); readsAtLoad[rdr] = "WaffleSTEPTriangulation";
  delete globalThis.WaffleSTEPTriangulation; delete globalThis.WaffleSTEPImport; L.release("WaffleSTEPImport");
  await failRetry("WaffleSTEPImport", tri, 4); assert.equal((await L.need("WaffleSTEPImport")).from, rdr);
  assert.equal(translator.length, 2); delete globalThis.WaffleJobs; new Function(read(K + "jobs/jobs.js"))(); const jobs = globalThis.WaffleJobs;
  for (const src of [translator[0], K + "jobs/jobs.js", translator[1]]) {
    if (translator.includes(src)) { globalThis.WaffleJobs = jobs; failNext = src; } else globalThis.WaffleJobs = {};
    const ld = assert.rejects(L.need("WaffleTranslatorClient"), translator.includes(src) ? {part: src} : /did not load/);
    for (let i = 0; i < 6; i++) { eq([globalThis.WaffleTranslatorClient, L.has("WaffleTranslatorClient")], [undefined, false]); await tick(); }
    await ld;
  }
  eq([typeof (await L.need("WaffleTranslatorClient")).import, stopped, D.performance], ["function", [translator[1], translator[1]], null]);
  const kept = [globalThis.WaffleVariants, globalThis.WaffleVariantsUI], eng = {};
  L.release("WaffleVariants"); globalThis.WaffleVariants = eng; delete globalThis.WaffleVariantsUI; clr();
  eq([L.has("WaffleVariants"), await L.need("WaffleVariants") === eng, appended.filter(f => f.endsWith(".js"))], [false, true, [P + "editor-tools/variants-ui.js"]]);
  globalThis.WaffleVariantsUI = {}; clr(); eq([L.has("WaffleVariants"), await L.need("WaffleVariants") === eng, appended], [true, true, []]);
  [globalThis.WaffleVariants, globalThis.WaffleVariantsUI] = kept;
  clr(); L.prefetch(["WaffleSwap", "WaffleNope"]); assert.equal(appended.length, 0);
  for (let i = 0; i < 20 && !appended.length; i++) await tick(30); eq(appended, [K + "model/board-edit.js"]);
  const oldIdle = globalThis.WaffleIdle, idleWork = new Map(); let idleSeq = 0, efficient = false;
  globalThis.WaffleIdle = {idle: fn => (idleWork.set(++idleSeq, fn), idleSeq), cancel: id => idleWork.delete(id)};
  globalThis.WafflePower = {visible: () => true, efficient: () => efficient};
  reg("WaffleHintOne", "hint-one.js"); reg("WaffleHintTwo", "hint-two.js");
  clr(); const wd = L.prefetch("WaffleHintOne"), st = idleWork.get(idleSeq); wd(); st(); eq([idleWork.size, appended], [0, []]);
  efficient = true; L.prefetch("WaffleHintOne"); assert.equal(idleWork.size, 0); efficient = false; document.visibilityState = "hidden"; L.prefetch("WaffleHintOne");
  assert.equal(idleWork.size, 0); document.visibilityState = "visible"; L.prefetch(["WaffleHintOne", "WaffleHintTwo"]);
  const first = idleWork.get(idleSeq); idleWork.delete(idleSeq); first(); efficient = true; await ticks(2);
  eq([appended, idleWork.size], [["hint-one.js"], 0]); await L.need("WaffleHintTwo"); eq(appended, ["hint-one.js", "hint-two.js"]);
  efficient = false; clr(); L.prefetch("WaffleMinimap"); L.cancelPrefetch(); assert.equal(idleWork.size, 0);
  if (oldIdle) globalThis.WaffleIdle = oldIdle; else delete globalThis.WaffleIdle;
  reg("WaffleWidget", "widget.js", {css: ["widget.css"]}, ["widget"]); eq(L.forAction("widget", "pcb"), ["WaffleWidget"]);
  eq([L.peekAction("widget", "pcb"), L.peekAction("no-such-action")], [null, null]);
  await L.need("WaffleWidget"); eq(L.peekAction("widget", "pcb"), [globalThis.WaffleWidget]);
  globalThis.WafflePower = {visible: () => true, efficient: () => true}; const req = L.forAction("repour", "schematic");
  assert.ok(req.length && !req.includes("WaffleEngine")); eq(L.forAction("repour", "pcb"), [...req, "WaffleEngine"]);
  document.visibilityState = "hidden"; const hid = L.forAction("repour", "pcb"); eq(hid, req); clr(); const kernels = await L.need(hid);
  eq([kernels, globalThis.WafflePolygonPour.from, L.engine(), appended.includes("engine-core.js")], [req.map(n => globalThis[n]), P + "pcb-pours/polygon-pour.js", null, false]);
  document.visibilityState = "visible"; let settles = 0; defines["engine-core.js"] = "WaffleEngine";
  const loadEng = L.engine(); assert.ok(!appended.includes("engine-core.js")); const engP = loadEng(); await L.need("WaffleEngine");
  globalThis.WaffleEngine = {settled: false, loadBrowser: async () => { settles++; globalThis.WaffleEngine = {settled: true}; }};
  assert.ok(engP instanceof Promise); await engP; await L.engine()(); eq([settles, L.engine(), appended.filter(f => f === "engine-core.js")], [1, null, ["engine-core.js"]]);
  L.release("WaffleEngine"); delete defines["engine-core.js"]; clr(); failNext = "engine-core.js";
  eq(await L.need(L.forAction("repour", "pcb")), [...kernels, undefined]);
  eq([appended.filter(f => f === "engine-core.js"), L.forAction("repour", "pcb"), L.engine()], [["engine-core.js"], req, null]);
  { Function("module", read("lazy.js"))(undefined); const fr = globalThis.WaffleLazy; globalThis.WaffleLazy = L; failNext = "engine-core.js";
    await fr.engine()(); eq([fr.engine(), fr.forAction("repour", "pcb")], [null, fr.forAction("repour", "schematic")]); }
  eq(await L.need(req), kernels); clr(); await Promise.all([L.need("WaffleClipHistory"), L.need("WaffleHistoryPanel"), L.need("WaffleRuleGroups")]);
  eq(appended.filter(f => f.endsWith(".css")), [P + "history-diff-merge/history-artwork.css", U + "ui/history-panels.css", P + "editor-tools/clip-history.css",
    P + "history-diff-merge/history-panel.css", U + "ui/rule-set-lists.css", P + "drc/rule-groups.css"]);
  assert.ok(!L.has("WaffleMotionDiagnostics") && !appended.includes(P + "editor-tools/motion-service.js"));
  clr(); const diag = await L.need("WaffleMotionDiagnostics");
  eq([appended.filter(f => motionProviders.has(f)), diag.inspect("active", {})], [[...motionProviders], {count: 0}]);
  assert.throws(() => diag.inspect("unknown", {}), /Unknown motion diagnostic/);
  await L.need("WaffleMotionDiagnostics"); assert.equal(appended.filter(f => f === P + "editor-tools/motion-service.js").length, 1);
  failedStyle = P + "pcb-editing/board-shape.css";
  const [shape, messages] = await Promise.all([L.need("WaffleBoardShapeUI"), L.need("WaffleMessages"), L.need("WaffleStackupUI"), L.need("WaffleViaStackUI"), L.need("WafflePolygonPourUI")]);
  eq([shape.from, messages.from, cascade.flatMap(n => n.href ? [n.href] : [])], [P + "pcb-editing/board-shape-ui.js", U + "problems-diagnostics/messages.js", styledFeatures]);
  delete globalThis.WafflePower; delete globalThis.document;
  console.log("lazy loader: registry, order, dedupe, CSS, retry and prefetch OK");
});
