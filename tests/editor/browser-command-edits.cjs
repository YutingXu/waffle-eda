"use strict";
// Every registered command, run at rest with everything selected, on a board and on a sheet: one that changes the
// design at once says so in its registry row (keymap.js edits), which is what ends a live operation before it runs
// (editor.js ready). A new command that edits without the field fails here. (An extension's command runs itself.)
// The project is in mil, so whatever a command shows, and what its window shows once its main button is pressed, gives
// lengths in mil (Waffle.units with the host's units()). A window with "0.2 mm" in it fails here, and so does a field
// labelled mm. The same walk is made of what lists and measures the faults of a board that breaks nearly every rule.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// These leave the project or the page, or go through its history.
const LEAVES = /^(?:new|open|save|close|exit|undo|redo|next-project|prev-project|reopen|add-existing|reload|reveal|start-page|tutorial|share)(?:-|$)/;

// Texts that keep millimetres on a mil board, by command.
const LIBRARY = /./;                                                          // library parts are named, listed and drawn in millimetres
const PAPER = /^(?:A\d|Letter|Legal|Tabloid|ANSI .) · |^\d+ mm$/, FAB_FILES = /^T\d+ .* × \d+$|\bCPL\b|^Pick and place \(mm\)$/;
const FAB = /^“|\bJLCPCB\b|^FPC, |^(?:0\.8|1\.0|1\.2) mm$|^(?:RS-274X|Excellon|CPL-)/;   // the names of a fab's boards, its own words and its files
const PARTS = /\d_[\d.]+mm|^PinHeader|\bTestPoint_|^Net Tie|^Joins two nets/, UNIT = /^Millimetres \(mm\)$/;   // library parts by name, the choice of a unit
const IN_MM = {
  "toggle-units":/./, "keyboard-shortcuts":/Toggle units/, shortcuts:/Toggle units/, rules:/^mm$/, "rules-current-capacity":/^mm$/, "preferences general":UNIT, "preferences-page":UNIT,
  "measure-selected":/ mil \([\d.]+ mm\)/, stackup:/ mm (?:·|\().* mil|^[\d.]+ ps\/mm$/, "preferences schematic":/ mil \([\d.]+ mm\)/,   // both units; a delay per length
  "pdn-analysis":/A\/mm²/,                                                    // a current density
  "query-panel":/HoleSize > 0\.3mm/, "design-query-panel":/width < 0\.2 mm/, "diffpair-retrace":/such as 0\.12mm/, "grid-custom":/^e\.g\. /,   // what may be typed
  calculators:/^The IPC-2152 chart method applies/,   // what a standard publishes
  "footprint-wizard":LIBRARY, "footprint-editor":LIBRARY, "edit-footprint":LIBRARY, "symbol-editor":LIBRARY, "edit-symbol":LIBRARY, "symbol-wizard":LIBRARY, "generic-part":LIBRARY, "generic-connector":LIBRARY,
  "quick-place":PARTS, "insert-palette":PARTS,
  "board-shape":/^(?:100 × 100|50 × 50) mm$/, "board-dimensions":/^(?:100 × 100|50 × 50) mm$/, "board-wizard":/^(?:100 × 100|50 × 50) mm$/, panelize:/^Mouse-bite tabs, |^2 mm routed gaps, /,   // named sizes
  print:PAPER, "export-pdf":PAPER, export:/^No layer stack is saved for this board|fixed sheet size/, "export-altium":/fixed sheet size/, "import-dxf":/^(?:100 × 100|50 × 50) mm$/, "export-dxf":/^(?:100 × 100|50 × 50) mm$/, fab:FAB_FILES, "fab-outputs":FAB_FILES,   // paper, a file's own notes, and the files of a fab
  "fab-preset":FAB, fabProfiles:FAB,   // one window
  "gerber-diff":/ px\/mm$|^X 0\.000 mm/, "gerber-viewer":/ (?:regions|holes) · | px\/mm$|^mm$/, "output-jobs":/./, "add-drawing":/./, "drawing-templates":/./   // fabrication files and drawings
};

// The objects of the three designs.
const PLACED = {pcb:["r1", "v", "t", "p"], schematic:["r1", "w", "n", "rule"], faulty:["r1", "t2", "v1", "v6", "p1", "p2", "l1"]};

// The visible texts, and those drawn on a canvas, with millimetres in them: a figure ("0.2 mm", "0.2mm") or the bare unit (a label, a field's suffix, a hint).
const bareMm = () => { const MM = /(?:\d\s?|\b)mm\b/, P = CanvasRenderingContext2D.prototype, fillText = P.fillText; globalThis.__drawnMm = new Set();
P.fillText = function (text, ...at) { if (MM.test(text)) __drawnMm.add(String(text)); return fillText.call(this, text, ...at); };
globalThis.__bareMm = (root = document.body) => {
  const out = new Set(__drawnMm);
  for (const d of root.querySelectorAll("details:not([open])")) d.open = true;
  for (const e of [root, ...root.querySelectorAll("*")]) {
    if (/^(?:SCRIPT|STYLE|TEMPLATE)$/.test(e.tagName) || !(e.tagName === "OPTION" ? e.closest("select") || e : e).checkVisibility()) continue;
    const own = [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim());
    for (const text of [e.title, e.placeholder, e.getAttribute("aria-label"), e.tagName === "INPUT" && e.type !== "hidden" && e.value, own && e.textContent]) if (MM.test(text || "")) out.add(text.trim());
  }
  return out;
}; };

// A rigid-flex board in mil that breaks nearly every rule: least lengths too long (long), or greatest ones too short.
const faultyBoard = () => { globalThis.__faultyBoard = async long => {
  await WaffleLazy.need(["WaffleTemplates", "WaffleRules", "WaffleViaStack", "WafflePolygonPour", "WaffleSignals", "WaffleDFM", "WaffleInsights", "WafflePCBDraw", "WaffleDiffModel", "WaffleDRC", "WaffleDRCWaivers", "WaffleDRCMarkers"]);
  const p = await WaffleTemplates.build("rigid-flex", {}), d = p.documents.find(d => d.kind === "pcb"), R = WaffleRules, nets = ["A", "B", "CLK_P", "CLK_N", "GND", "VCC", "A", "B"];
  const def = (id, n, pitch, w) => ({id, name:id, category:"R", prefix:"R", value:"1k", symbol:{pins:Array.from({length:n}, (_, k) => ({number:String(k + 1), name:String(k + 1), x:k * 5, y:0})), shapes:[]},
    footprint:{height:9, shapes:[], pads:Array.from({length:n}, (_, k) => ({number:String(k + 1), name:String(k + 1), x:(k - (n - 1) / 2) * pitch, y:0, w, h:w * 1.5, shape:"rect", layer:"Top"}))}});
  const part = (id, def, x, y, nets) => ({id, kind:"part", def, ref:id.toUpperCase(), value:"1k", x, y, angle:0, layer:"Top", pinNets:Object.fromEntries(nets.map((n, k) => [k + 1, n]))});
  const track = (id, layer, net, width, ...points) => ({id, kind:"track", layer, net, width, points}), via = (id, net, x, y, o) => ({id, kind:"via", x, y, diameter:.5, drill:.3, layer:"Multi", net, ...o});
  p.units = "mil"; p.library = [def("r", 2, .5, .4), def("ic", 8, .65, .3)];
  d.items = [part("r1", "r", 10, 10, nets), part("r2", "r", 10.6, 10.4, ["B", "CLK_P"]), part("u1", "ic", 20, 15, nets), part("u2", "ic", 50, 15, nets), part("u3", "ic", 80, 15, nets),
    track("t1", "Top", "A", .1, [10, 10], [20, 10], [19, 10.6], [30, 12]), track("t2", "Top", "B", .6, [10, 10.3], [30, 10.6], [99.9, 10.6]), track("t3", "Inner 1", "CLK_P", .2, [20, 20], [80, 20]),
    track("t4", "Inner 1", "CLK_N", .2, [20, 20.3], [70, 20.3], [70, 25]), track("t5", "Top", "CLK_P", .2, [20, 18], [34, 18]), track("t6", "Inner 2", "A", .2, [20, 20], [80, 20]), track("t7", "Top", "B", .2, [20, 18.25], [34, 18.25]),
    via("v1", "A", 30, 12), via("v2", "B", 30.3, 12.2), via("v3", "A", 50, 16), via("v4", "CLK_P", 20, 18), via("v5", "CLK_P", 20, 20), via("v6", "GND", .1, 2, {diameter:.35}),
    ...[["p1", "Top", 1, 34], ["p2", "Inner 1", 36, 60]].map(([id, layer, a, b]) => WafflePolygonPour.make([[a, 1], [b, 1], [b, 29], [a, 29]], {id, net:"GND", layer, clearance:.05})),
    {id:"l1", kind:"label", layer:"Top Overlay", text:"SILK", x:10, y:10, size:1, net:""}];
  WaffleSignals.attach(p);
  const set = R.migrate(R.defaults()), VALUE = {amps:40, volts:400, ps:.01};
  set.diffPairs = [{name:"CLK", positive:"CLK_P", negative:"CLK_N"}];
  for (const [type, {fields}] of Object.entries(R.types)) {
    let r = set.list.find(r => r.type === type); if (!r) set.list.push(r = R.make(type));
    r.enabled = true;
    for (const f of fields) if (!f.signed) {
      if (f.kind === "length") r[f.key] = f.info ? null : /max|limit|minStackRun|istance|olerance/i.test(f.key) ? long ? 2.8 : .013 : long ? 2.7 : .005;
      else if (f.kind === "integer" && /^(?:max$|static|dynamic)/.test(f.key)) r[f.key] = f.key === "max" ? 0 : 500;
      else if (VALUE[f.kind]) r[f.key] = VALUE[f.kind] * (/max/i.test(f.key) ? 1.1 : 1);
    }
  }
  R.store(d, p, set); await WaffleLazy.need([...R.modulesFor(set, d)]);
  const defs = new Map(p.library.map(x => [x.id, x])); WafflePolygonPour.apply(d, defs, {project:p});
  return {p, d, defs, items:d.items};
}; };

module.exports = async function commandEdits(browser) {
  let page;
  const load = async () => {
    await page?.close();
    page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "routing.suggest":false, "pcb.livePours":"manual"}})));
    await page.addInitScript(bareMm); await page.addInitScript(faultyBoard);
    page.on("dialog", d => d.dismiss().catch(() => {}));
    page.on("popup", p => p.close().catch(() => {}));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WaffleRouter", "WaffleKeymapPresets", "WaffleSchPlace", "WaffleSchObjects", "WaffleSchChannels", "WaffleUndoStore"].filter(n => WaffleLazy.modules().includes(n))));
  };
  const run = (kind, action) => page.evaluate(async ([kind, action]) => {
    const h = WaffleNavHost, K = WaffleKeymap, wait = ms => new Promise(r => setTimeout(r, ms));
    const simple = () => {
      const pads = [1, 2].map(n => ({number:String(n), name:String(n), x:n * 2, y:0, w:1, h:1, shape:"rect", layer:"Top"}));
      const def = {id:"r", name:"R", category:"R", prefix:"R", value:"1k", symbol:{pins:pads.map(p => ({number:p.number, name:p.name, x:p.x * 5 - 15, y:0})), shapes:[]}, footprint:{pads, shapes:[]}};
      const part = (id, x, y) => ({id, kind:"part", def:"r", ref:id.toUpperCase(), value:"1k", x, y, angle:0, layer:"Top", ...(kind === "pcb" ? {pinNets:{1:"A", 2:"B"}} : {})});
      const items = kind === "pcb" ? [part("r1", 10, 10), part("r2", 20.3, 12.2), {id:"v", kind:"via", x:40, y:20, diameter:1, drill:.6, layer:"Multi", net:"A", ipc4761:"I"}, {id:"v2", kind:"via", x:45.2, y:24, diameter:1, drill:.5, layer:"Multi", net:"A"},
        {id:"t", kind:"track", layer:"Top", width:.2, net:"A", points:[[12, 10], [22.3, 12.2]]}, {id:"p", kind:"polygon", layer:"Top", net:"GND", points:[[30, 2], [40, 2], [40, 12], [30, 12]], closed:true, clearance:.2},
        {id:"p2", kind:"polygon", layer:"Top", net:"GND", points:[[38, 4], [50, 4], [50, 14], [38, 14]], closed:true, clearance:.2}]
        : [part("r1", 20, 20), part("r2", 40, 27.5), part("r3", 60, 22.5), {id:"w", kind:"wire", points:[[25, 20], [35, 20]]}, {id:"n", kind:"netlabel", text:"N", x:30, y:20}, {id:"w2", kind:"wire", points:[[70.2, 30], [80, 30]]},
          {id:"rule", kind:"directive", directiveKind:"rule", x:30, y:25, angle:0, rules:[{type:"width", min:.2, preferred:.3, max:1}]}];
      const p = Waffle.project("Sweep", [def]), d = p.documents.find(d => d.kind === kind); p.units = "mil";
      d.grid = .5; if (kind === "pcb") {d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; d.rooms = [{id:"room", name:"Room", points:[[5, 5], [28, 5], [28, 18], [5, 18]]}];} d.items = items;
      if (kind === "pcb") WafflePolygonPour.apply(d, new Map([["r", def]]), {project:p});  // (a stale pour is refilled in the background, under any command)
      return {p, d, items};
    }, faulty = kind === "faulty", {p, d, items} = faulty ? await __faultyBoard(true) : simple();
    __drawnMm.clear(); await h.replaceProject(p, {force:true, copy:true}); h.selectDocument(d.id);
    const need = WaffleLazy.forAction(action, d.kind); if (need) await WaffleLazy.need(need).catch(() => {});
    for (let k = 0; k < 20; k++) { h.select(items.map(i => i.id), items[0].id); await wait(15); if (k && h.selection().length === items.length) break; }
    // (The window of the command before may still be on its way out.)
    for (let k = 0; k < 60 && [...document.querySelectorAll("dialog:not([open])")].some(d => d.checkVisibility()); k++) await wait(15);
    h.canvas().focus();
    const texts = __bareMm, before = texts(), tabs = new Set(document.querySelectorAll("[role=tab]"));
    // (A step that was not there, not a longer history: the sweep fills Undo's 500 steps, and then each new one replaces the oldest.)
    const steps = new Set(h.undoSteps().history), c = K.commands().find(c => c.action === action);
    let error = ""; const inMm = new Set(), [, place, name] = /^(select|preferences) (.*)$/.exec(action) || [];
    try { if (place === "select") h.select(name ? [name] : [], name || undefined); else if (place) (await WaffleLazy.need("WafflePrefs"), WafflePrefs.open(name)); else if (c) h.executeKey(c.action, c.param); else h.act(action); } catch (e) { error = e.message; }
    await wait(faulty ? 700 : 90);
    const edited = h.project().id === p.id && h.undoSteps().history.some(s => !steps.has(s)), said = document.querySelector("#status").textContent;
    const note = () => texts().forEach(t => before.has(t) || inMm.add(t)); note();
    // Every page of what opened, then what its main button shows.
    for (const tab of [...document.querySelectorAll("[role=tab]")].filter(t => !tabs.has(t) && t.checkVisibility() && t.getAttribute("aria-selected") !== "true").slice(0, 12)) { tab.click(); await wait(60); note(); }
    const main = document.querySelector("dialog[open] [data-variant=primary]:not([disabled])");
    if (main) { await wait(150); note(); main.click(); await wait(250); note(); }
    document.querySelectorAll("dialog[open]").forEach(d => d.close()); h.act("view-2d"); h.setTool("select");
    return {edited, edits:faulty || !c || K.edits(action), said, error, inMm:[...inMm], rest:[...before]};
  }, [kind, action]);
  const missing = [], metric = [], seen = new Set(); let ran = 0;
  for (const kind of ["pcb", "schematic", "faulty"].filter(k => !process.env.COMMAND_EDITS_KIND || k === process.env.COMMAND_EDITS_KIND)) {
    await load();
    const other = kind === "pcb" ? "schematic" : "pcb";
    // On the board with faults, what lists or measures them, and the actions with no command row.
    const actions = await page.evaluate(([kind, other]) => kind === "faulty" ? [...WaffleLazy.actions().filter(a => !/^(?:ui-gallery|check-updates|input-diagnostics|frame-monitor)$/.test(a) && !WaffleKeymap.commands().some(c => c.action === a)), ...WaffleKeymap.commands().map(c => c.action).filter(a => /^(?:messages|drc|drc-next|insights-(?:panel|next|markers)|rules|stackup|pour-manager|signals-panel|nets-panel|components-panel|pcb-list|pdn-analysis|calculators|length|component-classes|layer-sets|view-planning|board-properties|navigator-panel|pin-swap|measure-selected|eco|revision-new)$/.test(a))] : [...kind === "pcb" ? ["fab-preset"] : [], ...new Set(WaffleKeymap.commands().filter(c => !c.run && !c.focus && !new RegExp("^" + other + "\\b").test(c.when || "")).map(c => c.action))], [kind, other]);
    // Then the Properties of each object and of none, and every page of Preferences.
    const PAGES = ["general", "appearance", "schematic", "pcb", "routing", "checks", "insights", "display", "mouse", "library"];
    for (const action of [...actions, ...["", ...PLACED[kind]].map(id => "select " + id), ...PAGES.map(page => "preferences " + page)]) {
      if (LEAVES.test(action) || process.env.COMMAND_EDITS_ONLY && !new RegExp(process.env.COMMAND_EDITS_ONLY).test(action)) continue;
      if (process.env.COMMAND_EDITS_LOG) console.log(kind, action);
      let timer; const r = await Promise.race([run(kind, action), new Promise(done => { timer = setTimeout(done, 15000, null); })]); clearTimeout(timer);
      if (!r) { missing.push(kind + " " + action + ": did not return"); continue; }
      ran++; if (r.edited && r.edits) seen.add(action);
      for (const text of r.rest) if (text !== "Switch to mm") metric.push(kind + " at rest: " + text.slice(0, 200));
      for (const text of r.inMm) if (!IN_MM[action]?.test(text)) metric.push(kind + " " + action + ": " + text.slice(0, 200));
      if (r.edited && !r.edits) missing.push(kind + " " + action + ": " + r.said);
    }
    assert.ok(process.env.COMMAND_EDITS_ONLY || kind === "faulty" || (await run(kind, "delete")).edited, "control: after the last command of the " + kind + " sweep, Delete still edits");
  }
  // Every finding of that board, as each reader words it: the rule check's two ways of breaking a limit, DFM and Insights.
  const findings = /^(?:|findings)$/.test(process.env.COMMAND_EDITS_ONLY || ""); if (findings) await load();
  const found = !findings ? null : await page.evaluate(async () => {
    const U = Waffle.units, MM = /(?:\d\s?|\b)mm\b/, kinds = new Set(), metric = [];
    const read = (kind, ...texts) => { kinds.add(kind); for (const text of texts) if (MM.test(text || "")) metric.push(kind + ": " + text); };
    for (const long of [true, false]) {
      const {p, d, defs} = await __faultyBoard(long);
      // Drawn after the pour was filled: what its copper then shorts, a keep-out in it and an edge across it.
      d.items.push({id:"t8", kind:"track", layer:"Top", net:"A", width:.2, points:[[5, 20], [15, 20]]}, WafflePCBDraw.keepoutItem({type:"fill", a:[5, 23], b:[9, 26]}, {layer:"Top"}));
      d.outline = d.outline.map(([x, y]) => [Math.max(x, 2), y]);
      const rules = WaffleRules.effective(d, p), drc = WaffleRules.checkBoard(d, defs, rules, {project:p, limit:5000});
      for (const v of drc.violations) read((v.poured ? "poured " : "drc ") + v.type, WaffleDRC.message(v, "mil"), WaffleDRC.describe(v, rules, "mil"), WaffleDRCMarkers.statusText(v, "mil"), JSON.stringify(WaffleDRCMarkers.describe(v, "mil")));
      for (const k of drc.notes.keys()) read("drc note", U.told(drc.notes, k, "mil"));
      // The saved report, with a note whose one length is 0.
      read("drc report", ...WaffleDRC.report({...drc, notes:U.record([["The cut is at ", 0, "."]], 0)}, {unit:"mil", rules}).split(/(?=<(?:p|h2|td|li)\b)/));
      read("waived in the report", ...WaffleDRCWaivers.reportSection(drc.violations.map(violation => ({violation, waiver:{}})), "mil").split("<td>"));
      for (const i of WaffleDFM.run(d, defs, {project:p}).issues) read("dfm " + i.check, i.title, U.told(i, "text", "mil"), U.told(i, "fix", "mil"));
      // What two revisions of it have newly broken or put right, as the comparison lists it.
      const other = Waffle.clone(p); for (const i of other.documents.find(x => x.id === d.id).items) if (i.kind === "polygon") i.clearance = 5;
      for (const [before, after] of [[p, other], [other, p]]) {
        const model = WaffleDiffModel.create(before, after, {unit:"mil"}); await model.run({});
        const {added, fixed} = await model.drcDelta({limit:Infinity});
        for (const v of [...added, ...fixed]) read("compared " + v.type, v.title);
        for (const c of WaffleDiff.compare(before, after, {drc:true, validate:false}).changes) if (c.category === "drc") read("compared " + c.kind, U.told(c, "text", "mil"));
      }
      for (const x of WaffleInsights.analyze(p, d, defs, {}).insights) read("insight " + x.check, U.told(x, "message", "mil"), U.sentence(x.fix?.label || "", "mil"));
    }
    // The source rules of an import whose limits are not taken as they are: in Messages, and in the rules window that a row opens.
    const h = WaffleNavHost, {p, d} = await __faultyBoard(true), source = (kind, name, priority, rest) => "|RECORD=Rule|RULEKIND=" + kind + "|NAME=" + name + "|ENABLED=TRUE|PRIORITY=" + priority + "|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|" + rest;
    d.sourceRules = [source("Clearance", "Odd", 1, "GAP=4mil").replace("=All|", "=Unknown(1)|"), source("Clearance", "Wide", 2, "GAP=10mil"),
      source("RoutingVias", "Vias", 1, "MINWIDTH=50mil|WIDTH=50mil|MAXWIDTH=50mil|MINHOLEWIDTH=28mil|HOLEWIDTH=28mil|MAXHOLEWIDTH=28mil|USEVIATEMPLATES=TRUE|VIATEMPLATEGUID#1={1}|VIATEMPLATENAME#1=70u/200u")];
    await h.replaceProject(p, {force:true, copy:true}); h.selectDocument(d.id);
    await WaffleLazy.need(["WaffleImportRules", "WaffleImportReports", "WaffleMessages"]); await WaffleImportRules.offer(h); h.act("messages");
    const shown = async (kind, selector, text) => {
      for (let k = 0; k < 100; k++) {
        for (const card of document.querySelectorAll(".source-rule:not([open]), .import-report-details details:not([open])")) card.open = true;
        const e = [...document.querySelectorAll(selector)].find(e => e.checkVisibility() && e.textContent.includes(text));
        // (The unit's own name stands on the choice of a unit, and in the help of a length field.)
        if (e) { read(kind, ...[...__bareMm()].filter(t => !/^(?:Switch to )?mm$|Suffixes such as/.test(t))); return e; }
        await new Promise(r => setTimeout(r, 50));
      }
      throw Error("not shown: " + text);
    };
    (await shown("imported rules in Messages", "[role=row], tr, li", "“Wide” asks for")).dispatchEvent(new MouseEvent("dblclick", {bubbles:true}));
    await shown("source rules", ".source-rule .rules-note", "It asks for");
    [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Replace with supported rules").click();
    await shown("source rules replaced", "dialog[open] *", "“Wide” asks for");
    document.querySelectorAll("dialog[open]").forEach(d => d.close());
    // The import's report, as it opens and after the units were changed under it.
    WaffleImportReports.remember(h.fileSession(), {report:{translator:"altium", kinds:[]}, provenance:{}}, [d.id], ["Board.PcbDoc"]);
    await WaffleImportReports.openDocument(); const reason = ".import-report-details details details > p";
    await shown("import report", reason, "It asks for");
    h.act("toggle-units"); if (![...document.querySelectorAll(reason)].some(e => /It asks for [\d.]+ mm/.test(e.textContent))) throw Error("the open import report keeps the units it had");
    h.act("toggle-units"); await shown("import report in changed units", reason, "It asks for");
    return {kinds:[...kinds], metric:[...new Set(metric)]};
  });
  await page.close();
  assert.deepEqual(found?.metric || [], [], "findings that give millimetres on a mil board");
  assert.ok(!found || found.kinds.length >= 40, "control: the board breaks many kinds of rule: " + found?.kinds.join(", "));
  assert.ok(!found || ["clearance", "short", "pourClearance", "boardOutlineClearance"].every(k => found.kinds.includes("poured " + k)), "control: poured copper breaks rules too: " + found?.kinds.join(", "));
  assert.ok(!found || ["pourClearance", "drc.new", "drc.fixed"].every(k => found.kinds.includes("compared " + k)), "control: two revisions break different rules: " + found?.kinds.join(", "));
  assert.deepEqual(missing, [], "commands that change the design without an edits field in their registry row");
  assert.deepEqual([...new Set(metric)], [], "commands that show millimetres on a mil board");
  assert.ok(process.env.COMMAND_EDITS_ONLY || process.env.COMMAND_EDITS_KIND || ["delete", "align-left", "mirror-x", "unroute-all", "grid-next"].every(a => seen.has(a)), "control: commands that edit are seen to: " + [...seen].join(" "));
  console.log("PASS command edits: " + ran + " commands run, " + seen.size + " seen to edit, all declared");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error.message); process.exitCode = 1;});
}
