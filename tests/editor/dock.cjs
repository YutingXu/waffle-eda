"use strict";
// Panel docking and workspace layouts (app/shell/workbench/dock.js): the pure layout model, the built-in layouts,
// and the wiring in the shared files (the eager snippet, the lazy registration, Window › Layouts,
// keys, preferences, headless coverage). The DOM side is checked in headless Chrome and WKWebView
//.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh dock).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../.."), read = f => fs.readFileSync(path.join(root, f), "utf8");

require("../../app/shell/workbench/dock.js");
const D = globalThis.WaffleDock;
const ids = L => Object.fromEntries(["left", "right", "bottom"].map(a => [a, L.areas[a].map(g => g.panels.join("+"))]));
const previousDefault = {v:1, name:"Default", custom:false, areas:{
  left:[{panels:["projects"], auto:true}, {panels:["components", "library"]}], right:[{panels:["properties"]}],
  bottom:[{panels:["messages", "pcb-list", "scripting"]}]}};

// ---- built-ins ---------------------------------------------------------------------------------------
{
  const def = D.builtin("default");
  assert.deepEqual(ids(def), {left: ["projects"], right: ["properties+components+library+nets+messages+pcb-list+scripting"], bottom: []});
  assert.deepEqual(ids(D.restoreLayout(previousDefault)), ids(def), "untouched preview layouts gain the right-hand panels");
  assert.equal(D.locate(D.restoreLayout({...previousDefault, name:"My layout"}), "library").where, "left", "saved custom placements survive");
  // 0.8.x saved the built-ins' Title Case names: they restore as today's built-in, so its menu check and Save current… still work.
  assert.equal(D.restoreLayout({...previousDefault, name:"Schematic Capture"}).name, D.BUILTINS.schematic.name);
  assert.equal(D.builtinName("PCB Routing"), D.BUILTINS.pcb.name);
  assert.equal(D.restoreLayout({...previousDefault, name:"My layout"}).name, "My layout", "a user's own name is kept");
  // An older version's Default stacked Components in a half-height group of its own under Properties (saved
  // custom, since that moves a startup panel): it joins Properties as a tab again. A layout the user arranged keeps it.
  const stacked = {v:1, name:"Default", custom:true, areas:{left:[{panels:["projects"], auto:true}], right:[{panels:["properties"]}, {panels:["components"]}]}};
  assert.deepEqual(ids(D.restoreLayout(stacked)).right, ["properties+components+library+nets"], "an old Default's lone Components group rejoins Properties");
  assert.equal(D.restoreLayout(stacked).custom, false);
  assert.deepEqual(ids(D.restoreLayout({...stacked, name:null})).right, ["properties", "components"], "an arranged layout keeps its own Components group");
  assert.deepEqual(ids(D.restoreLayout({...stacked, areas:{...stacked.areas, right:[{panels:["properties"]}]}, floats:[{panels:["components"], x:10, y:10, w:300, h:300}]})).right,
    ["properties+library+nets"], "a floating Components stays floating");
  assert.equal(def.name, "Default"); assert.equal(def.custom, false, "Default keeps the startup panels where index.html has them");
  assert.equal(def.areas.left[0].auto, true, "Projects sizes to its tree");
  for (const k of ["schematic", "pcb", "review"]) {
    const L = D.builtin(k);
    assert.ok(L.name && Array.isArray(L.open), k + " has a name and the panels it opens");
    for (const id of ["projects", "components", "properties"]) assert.ok(D.locate(L, id), k + " keeps " + id);
    // One docking convention: browse and tool panels on the right, the project tree and Navigator on the left.
    for (const id of ["properties", "components", "library", "nets", "filter", "comments", "messages", "pcb-list", "scripting"]) if (D.locate(L, id)) assert.equal(D.locate(L, id).where, "right", k + " docks " + id + " on the right");
    for (const id of ["projects", "navigator"]) if (D.locate(L, id)) assert.equal(D.locate(L, id).where, "left", k + " docks " + id + " on the left");
  }
  assert.equal(D.builtin("pcb").hide.left, true, "PCB Routing folds the left side bar");
  assert.deepEqual(D.builtin("pcb").open, ["nets"]);
  assert.equal(D.builtin("nope"), null);
  // Built-ins are frozen data: builtin() hands out copies.
  const a = D.builtin("default"); a.areas.left.length = 0; assert.equal(D.builtin("default").areas.left.length, 1);
}

// ---- normalize ---------------------------------------------------------------------------------------
{
  const L = D.normalize({areas: {left: [{panels: ["navigator", "navigator", 7, ""]}, {panels: []}], right: [{panels: ["navigator", "filter"], active: "zzz", size: 5}]},
    sizes: {left: 20, right: "300", bottom: "x"}, hide: {left: 1, bottom: true}, floats: [{panels: ["calc"], x: -50, w: 10}]});
  assert.deepEqual(L.areas.left.map(g => g.panels), [["projects"], ["navigator"]], "duplicates and junk dropped; startup panels restored");
  assert.deepEqual(L.areas.right[0].panels, ["properties", "filter", "components"]);
  assert.equal(L.areas.right[0].active, "filter", "an unknown active tab falls back to the group's first panel (Properties joins after)");
  assert.equal(L.areas.right[0].size, D.MIN.group, "group sizes clamp");
  assert.deepEqual(L.sizes, {left: D.MIN.left, right: 300}, "side sizes clamp; junk dropped");
  assert.deepEqual(L.hide, {left: true}, "only the side bars collapse");
  assert.deepEqual([L.floats[0].x, L.floats[0].w], [0, D.MIN.floatW]);
  assert.equal(L.custom, true);
  assert.deepEqual(D.normalize(null).areas.right[0].panels, ["properties", "components"], "anything normalizes");
  assert.deepEqual(D.normalize(JSON.parse(JSON.stringify(D.builtin("review")))), D.builtin("review"), "idempotent");
  // Closed startup panels: only Projects, Properties and Components are listed (the others close with their modules).
  const closed = D.normalize({...D.builtin("default"), closed:["components", "nets", "components", "projects", 3]});
  assert.deepEqual(closed.closed, ["projects", "components"], "closed lists startup panels once each, in a fixed order");
  assert.equal(closed.custom, true, "a closed startup panel hides the side bars until dock.js has closed it (no flash at startup)");
  assert.ok(D.locate(closed, "components"), "a closed startup panel keeps its place to reopen in");
  assert.equal("closed" in D.normalize({...D.builtin("default"), closed:["nets"]}), false);
  assert.ok(D.KNOWN.filter(k => k.startup).map(k => k.id).sort().join() === "components,projects,properties" && !D.KNOWN.some(k => k.core), "every panel closes; three open at startup");
}

// ---- move / remove / place / activate ----------------------------------------------------------------
{
  let L = D.place(D.normalize(previousDefault), "navigator", "left");
  assert.deepEqual(L.areas.left[1].panels, ["components", "library", "navigator"], "a new panel joins its side's last group as a tab");
  assert.equal(D.place(L, "navigator", "right"), L, "placing a known panel is a no-op");
  L = D.move(L, "navigator", {area: "right", mode: "tab", group: 0});
  assert.deepEqual(ids(L).right, ["properties+navigator"]); assert.equal(L.areas.right[0].active, "navigator");
  assert.equal(L.name, null, "a move makes the layout custom-named");
  L = D.move(L, "navigator", {area: "right", mode: "after", group: 0});
  assert.deepEqual(ids(L).right, ["properties", "navigator"], "split below");
  assert.deepEqual(ids(D.move(L, "navigator", {area: "right", mode: "before", group: 1})).right, ["properties", "navigator"], "splitting a lone panel off itself is a no-op");
  L = D.move(L, "navigator", {area: "bottom", mode: "before", group: 0});
  assert.deepEqual(ids(L).bottom, ["navigator", "messages+pcb-list+scripting"], "split left of a bottom group");
  assert.deepEqual(ids(L).right, ["properties"], "the emptied group is gone");
  L = D.move(L, "navigator", {area: "float", rect: {x: 10, y: 20, w: 300, h: 200}});
  assert.deepEqual(L.floats.map(f => [f.panels, f.x, f.y, f.w, f.h]), [[["navigator"], 10, 20, 300, 200]]);
  L = D.move(L, "filter", {area: "float", mode: "tab", group: 0});
  assert.deepEqual(L.floats[0].panels, ["navigator", "filter"], "a panel can join a floating window as a tab");
  L = D.move(L, "navigator", {area: "left", mode: "end"});
  assert.deepEqual(ids(L).left, ["projects", "components+library", "navigator"]);
  L = D.activate(L, "library"); assert.equal(L.areas.left[1].active, "library");
  L = D.remove(L, "library"); assert.equal(L.areas.left[1].active, "components", "removing the active tab picks a neighbour");
  L = D.move(L, "properties", {area: "left", mode: "tab", group: 1});
  assert.equal(L.custom, true, "Properties in the left side bar needs the module before first paint");
  assert.deepEqual(ids(L).right, []);
  L = D.remove(L, "properties");
  assert.deepEqual(ids(L).right, ["properties"], "startup panels keep a place in the layout (closing one hides it there)");
  assert.equal(D.move(L, "navigator", {area: "nowhere"}).areas.left.length, L.areas.left.length, "an unknown area changes nothing");
  assert.equal(D.locate(L, "missing"), null);

  // Transient tools: stripTransient removes them cleanly while keeping core panels and layout metadata.
  let T = D.builtin("default");
  T = D.move(T, "via-fence", {area: "float", rect: {x: 40, y: 50, w: 100, h: 100}, minW: 300, minH: 280});
  const vf = D.locate(T, "via-fence");
  assert.equal(vf.where, "float");
  assert.deepEqual([vf.group.w, vf.group.h], [300, 280], "float move enforces per-tool minW/minH");
  T = D.move(T, "pdn", {area: "right", mode: "end"});
  const stripped = D.stripTransient(T, new Set(["via-fence", "pdn"]));
  assert.equal(D.locate(stripped, "via-fence"), null, "stripTransient removes floating tool");
  assert.equal(D.locate(stripped, "pdn"), null, "stripTransient removes docked tool");
  assert.deepEqual(ids(stripped), ids(D.builtin("default")), "core panels stay untouched after stripping transient tools");
  assert.equal(stripped.custom, false, "default layout remains non-custom after stripping transient tools");
}

// ---- wiring in shared files --------------------------------------------------------------------------
{
  const html = read("app/index.html");
  const eager = html.match(/<script>\/\* dock: the saved workspace layout[\s\S]*?<\/script>/);
  assert.ok(eager, "eager snippet before first paint");
  assert.ok(eager[0].length < 1200, "the eager snippet stays tiny: " + eager[0].length);
  assert.ok(html.includes('<main id="workbench">\n' + eager[0]), "it runs as the workbench opens, before any of it is painted");
  assert.ok(/WaffleLazy\.register\("WaffleDock",\{scripts:\["shell\/workbench\/dock\.js"\],css:\["shell\/workbench\/dock\.css"\](?:,deps:\[[^\]]+\])?\}/.test(html), "dock.js is lazy");
  assert.ok(html.includes('id="i-popout"'), "index.html defines #i-popout symbol");
  assert.ok(html.includes('id="i-float"'), "index.html defines #i-float symbol");
  assert.ok(html.includes('<script src="shell/ui/host-documents.js"></script>'), "index.html loads shell/ui/host-documents.js eagerly");
  for (const a of ["layout-save", "layout-manage", "layout-default", "layout-schematic", "layout-pcb", "layout-review", "layout-auto", "move-panel", "zen-mode", "focus-pane-other"])
    assert.ok(html.includes('data-action="' + a + '"'), "Window menu has " + a);
  assert.ok(html.includes("<hr data-dock-user>"), "saved layouts have a place in Window › Layouts");
  const lazy = read("app/lazy.js");
  assert.ok(lazy.includes("WaffleToolSurface:") && lazy.includes("WaffleToolWindow:"), "lazy.js registers WaffleToolSurface and WaffleToolWindow");
  assert.ok(read("app/shell/workbench/shell.js").includes("openTool"), "shell.js exposes openTool");
  const {keybindings} = JSON.parse(read("app/shell/commands-keymap/commands.json")), keyed = key => keybindings.filter(row => row.key === key).map(row => row.command);
  assert.deepEqual(["F6", "Shift+F6", "Mod+K Z"].map(keyed), [["focus-part-next"], ["focus-part-prev"], ["zen-mode"]], "F6 cycles parts (panes included), not only panes");
  const dock = read("app/shell/workbench/dock.js");
  assert.ok(dock.includes('"general.layoutByKind"') && read("app/shell/prefs-theme-i18n/prefs.js").includes('"general.layoutByKind": ["shell/workbench/dock.js"]'), "Preferences reader for the auto switch");
  assert.ok(dock.includes('WaffleKernelHost.provide("dock", api)') && !dock.includes("WaffleDockPending"), "dock.js provides dock via WaffleKernelHost without WaffleDockPending");
  for (const a of ["move-panel", "zen-mode", "layout-save", "focus-part-next"]) assert.ok(read("mcp/commands.py").includes('"' + a + '": I(VIEW)'), "headless coverage: " + a);
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(read("app/shell/workbench/dock.css")), "dock.css uses tokens only");
}

// ---- WaffleKernelHost "dock" service: queued registration & unsubscribe-on-withdraw ------------------
{
  const H = globalThis.WaffleKernelHost, prevDock = H.get("dock");
  const saved = {
    WaffleButter: globalThis.WaffleButter, WaffleButterCatalog: globalThis.WaffleButterCatalog,
    WaffleLazy: globalThis.WaffleLazy, WafflePrefs: globalThis.WafflePrefs,
    WaffleNavCommon: globalThis.WaffleNavCommon, WaffleKeymap: globalThis.WaffleKeymap,
    WaffleButterEditor: globalThis.WaffleButterEditor,
  };
  try {
    H.provide("dock", null);
    const flags = {datasheets: false, slides: false, savedViews: false}, listeners = [];
    const registered = new Map(), calls = [];
    const mockDock = {
      register(spec) { calls.push({...spec}); registered.set(spec.id, {...registered.get(spec.id), ...spec}); return registered.get(spec.id); },
      panels: () => [...registered.values()],
    };
    globalThis.WaffleButter = {state: f => ({enabled: !!flags[f]}), eligible: () => false, argumentSchema: () => ({}), bind() {}, run: async () => ({result: {}})};
    globalThis.WaffleButterCatalog = {
      datasheets: {feature: "datasheets", title: "Datasheets", commands: [], editorActions: []},
      slides: {feature: "slides", title: "Slides", commands: [], editorActions: []},
      savedViews: {feature: "savedViews", title: "Saved views", commands: [], editorActions: []},
    };
    globalThis.WaffleLazy = {register() {}, need: async () => ({})};
    globalThis.WafflePrefs = {on: (_p, fn) => listeners.push(fn)};
    globalThis.WaffleNavCommon = {showMenuRow() {}, setMenuLabel() {}, ready: fn => fn({on() {}, selection: () => [], doc: () => null, project: () => null})};
    globalThis.WaffleKeymap = {registerCommand: () => ({dispose() {}})};
    const emit = feature => { for (const fn of listeners) fn({key: "butter." + feature}); };
    const setFlag = (feature, on) => { flags[feature] = on; emit(feature); };

    new Function(read("app/shell/commands-keymap/editor-command-host.js"))();

    // 1. Toggle ON before dock -> toggle OFF before dock -> dock starts: panel MUST NOT appear.
    setFlag("datasheets", true);
    setFlag("datasheets", false);
    // 2. Toggle slides ON, then savedViews ON before dock -> dock starts: views registers once as "Views".
    setFlag("slides", true);
    setFlag("savedViews", true);
    assert.equal(calls.length, 0, "nothing registered before dock starts");

    H.provide("dock", mockDock);
    assert.equal(registered.has("datasheet"), false, "withdrawn datasheet registration does not appear when dock starts");
    assert.deepEqual(calls, [{id: "views", title: "Views", area: "right", action: "views-panel"}]);

    // 3. Toggle views OFF after dock started -> action cleared; toggle slides ON again -> re-registers with action.
    setFlag("savedViews", false);
    setFlag("slides", false);
    assert.equal(registered.get("views").action, null);
    setFlag("slides", true);
    assert.deepEqual(registered.get("views"), {id: "views", title: "Slides", area: "right", action: "views-panel"});

    // 4. Toggle datasheets ON -> OFF -> ON after dock started: re-registers cleanly with action.
    setFlag("datasheets", true);
    assert.equal(registered.get("datasheet").action, "butter.datasheets.reader");
    setFlag("datasheets", false);
    assert.equal(registered.get("datasheet").action, null);
    setFlag("datasheets", true);
    assert.equal(registered.get("datasheet").action, "butter.datasheets.reader");

    // Clean up watchers before restoring dock.
    setFlag("datasheets", false); setFlag("slides", false);

    // 5. Interleaved pre-dock sequences (panel module watcher + editor-command-host feature watcher):
    //    distinct keys prevent one watcher from deleting the other; dynamic state at dock-start prevents stale title/action.
    const hostSrc = read("app/shell/commands-keymap/editor-command-host.js");
    const dsSrc = read("app/packages/datasheets/datasheet-reader.js");
    const vwSrc = read("app/packages/slides-views/views-panel.js");
    assert.ok(hostSrc.includes('"dock:datasheet:feature"') && hostSrc.includes('"dock:views:feature"'),
      "editor-command-host uses distinct :feature watcher keys");
    assert.ok(/WaffleKernelHost\.when\("dock",[\s\S]*?state\("datasheets"\)\?\.enabled === false[\s\S]*?"dock:datasheet"\)/.test(dsSrc),
      "datasheet-reader computes action dynamically inside dock watcher");
    assert.ok(/WaffleKernelHost\.when\("dock",[\s\S]*?panelTitle\(\)[\s\S]*?"dock:views"\)/.test(vwSrc),
      "views-panel computes title and action dynamically inside dock watcher");

    H.provide("dock", null);
    calls.length = 0; registered.clear();
    const dsEl = {id: "datasheet-el"}, vwEl = {id: "views-el"};
    const regDatasheetPanel = () => H.when("dock", d => d.register({
      id: "datasheet", title: "Datasheet reader", element: dsEl, area: "right",
      action: globalThis.WaffleButter?.state("datasheets")?.enabled === false ? null : "butter.datasheets.reader"
    }), "dock:datasheet");
    const regViewsPanel = () => H.when("dock", d => {
      const on = globalThis.WaffleButter?.state("slides")?.enabled === true || globalThis.WaffleButter?.state("savedViews")?.enabled === true;
      d.register({id: "views", title: globalThis.WaffleButter?.state("savedViews")?.enabled === true ? "Views" : "Slides", element: vwEl, area: "right", action: on ? "views-panel" : null});
    }, "dock:views");

    // 5a. datasheets ON -> panel loads -> datasheets OFF -> dock loads: panel keeps element with action: null.
    setFlag("datasheets", true);
    const offDsPanel = regDatasheetPanel();
    setFlag("datasheets", false);
    // 5b. slides ON -> views-panel loads (when title was "Slides") -> savedViews ON -> dock loads:
    //     views keeps element AND gets title "Views" with action "views-panel".
    setFlag("slides", true);
    const offVwPanel = regViewsPanel();
    setFlag("savedViews", true);
    H.provide("dock", mockDock);
    assert.deepEqual(registered.get("datasheet"), {id: "datasheet", title: "Datasheet reader", element: dsEl, area: "right", action: null},
      "toggling datasheets OFF after panel loaded before dock yields action: null");
    assert.deepEqual(registered.get("views"), {id: "views", title: "Views", element: vwEl, area: "right", action: "views-panel"},
      "toggling savedViews ON after views-panel loaded before dock preserves element and title 'Views'");

    // 5c. slides ON -> views-panel loads -> slides & savedViews OFF -> dock loads: action: null.
    offDsPanel(); offVwPanel();
    setFlag("savedViews", false); setFlag("slides", false);
    H.provide("dock", null);
    calls.length = 0; registered.clear();
    setFlag("slides", true);
    const offVwPanel2 = regViewsPanel();
    setFlag("slides", false);
    H.provide("dock", mockDock);
    assert.deepEqual(registered.get("views"), {id: "views", title: "Slides", element: vwEl, area: "right", action: null},
      "toggling slides OFF after views-panel loaded before dock yields action: null");
    offVwPanel2();
  } finally {
    H.provide("dock", prevDock);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  }
}
console.log("dock ok");
