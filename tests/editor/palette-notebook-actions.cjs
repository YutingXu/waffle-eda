"use strict";

// Exercise the provider at its lazy-loader and native picker boundaries, including a
// folder/tab switch while either endpoint is still settling.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/runtime/project-session.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/editor-tools/palette-actions.js");
const actions = globalThis.WafflePaletteActions;

async function main() {
  const sheet = {id:"sheet",kind:"schematic",items:[]}, panel = {id:"panel",kind:"panel",items:[]};
  let active = sheet, editable = true, edits = 0;
  const project = {documents:[sheet,panel],library:[]};
  const folder = {canEdit:id => id === sheet.id && editable}, listeners = new Set(), loads = [], calls = [];
  let session = folder, gate = null, release;
  const host = {
    currentId:() => active.id, doc:() => active, folderProject:() => session, project:() => project,
    defs:() => new Map(), view:() => ({scale:() => 1, query:() => []}),
    edit() {edits++;},
    on(type, f) {assert.equal(type,"document"); listeners.add(f); return () => listeners.delete(f);}
  };
  const available = ["WaffleNotebookImageUI","WaffleCalculationSheet"];
  const media = {canCamera:() => true, insert:async request => {calls.push(request); return gate ? gate : request.source;}};
  const calc = {compose:(h, item, context) => {calls.push({h,item,context}); return "composed";}};
  globalThis.WaffleLazy = {modules:() => available, need:async key => {
    loads.push(key); if (release) await new Promise(resolve => {release.waiter = resolve;});
    return key === "WaffleNotebookImageUI" ? media : calc;
  }};
  globalThis.WaffleHost = {folderPickAsset() {}, folderStageAsset() {}, notebookClip() {}, notebookTransfer() {}, notebookPaste() {}};
  const context = () => {
    const c = {point:Object.freeze([17.5,-4]),kind:active.kind,docId:active.id,selection:[],host};
    return Object.freeze({...c,...actions.context(host,c)});
  };
  const entries = (c=context()) => actions.entries(c);
  const rows = () => entries().filter(e => e.key.startsWith("insert:media-")).map(e => e.key.split("-").at(-1));
  const one = (key, c) => entries(c).find(e => e.key === "insert:" + key);
  const request = c => ({context:c, argument:"", signal:new AbortController().signal});
  const change = doc => {active = doc; for (const f of [...listeners]) f();};

  const initial = context();
  assert.deepEqual(rows(), ["image","pdf","clipboard"]);
  assert.deepEqual(loads,[],"listing and filtering never load a media or expression editor");
  for (const source of rows()) {
    const entry = one("media-" + source,initial), req = request(initial);
    assert.equal(entry.preview(req).kind,"text");
    assert.equal(await entry.run(req),source);
    const call = calls.at(-1); assert.equal(call.host,host); assert.equal(call.source,source);
    assert.deepEqual(call.point,[17.5,-4]); assert.equal(call.signal.aborted,false); assert.equal(listeners.size,0);
  }
  const count = calls.length;
  const stale = one("media-image",initial);
  session = null; assert.deepEqual(rows(),[]); await assert.rejects(stale.run(request(initial)),/editable schematic/);
  session = folder; editable = false;
  assert.deepEqual(rows(),[]); await assert.rejects(stale.run(request(initial)),/editable schematic/);
  editable = true; session = {...folder};
  await assert.rejects(stale.run(request(initial)),/editable schematic/);
  session = folder; assert.equal(calls.length,count);
  assert.equal(edits,0,"denied media actions never enter the editor's Undo transaction");
  delete globalThis.WaffleHost.notebookPaste; assert.ok(!rows().includes("clipboard"));
  delete globalThis.WaffleHost.notebookClip; assert.ok(!rows().includes("pdf"));
  globalThis.WaffleHost.notebookPaste = () => {}; globalThis.WaffleHost.notebookClip = () => {};
  globalThis.WaffleNotebookImageUI = media;
  assert.ok(rows().includes("camera"));
  assert.equal(await one("media-camera",initial).run(request(initial)),"camera");
  delete globalThis.WaffleNotebookImageUI;

  release = {};
  const pending = stale.run(request(initial));
  change(panel); change(sheet); release.waiter(); release = null;
  assert.equal(await pending,undefined); assert.equal(calls.length,count+1);
  const c = context(), req = request(c);
  let complete; gate = new Promise(resolve => {complete = resolve;});
  const picked = one("media-clipboard",c).run(req);
  while (calls.length < count+2) await Promise.resolve();
  change(panel); assert.equal(calls.at(-1).signal.aborted,true); assert.deepEqual(rows(),[]);
  complete(false); await picked; assert.equal(listeners.size,0); gate = null;
  change(sheet);

  const calcContext = context(), row = one("calculation",calcContext);
  assert.deepEqual(row.inline,["calc"]);
  assert.equal(await row.run({...request(calcContext),argument:"3 V * 2"}),"composed");
  assert.equal(calls.at(-1).context.source,"3 V * 2"); assert.deepEqual(calls.at(-1).context.point,[17.5,-4]);
  const dead = new AbortController(); dead.abort();
  assert.equal(await row.run({...request(calcContext),signal:dead.signal}),undefined);
  available.length = 0; assert.deepEqual(rows(),[]); assert.equal(one("calculation",context()),undefined);
  require("../../app/kernel/runtime/project-session.js");
  const board = {id:"board",kind:"pcb",items:[]}, effects = [];
  const def = {id:"part", name:"Part", symbol:{}};
  globalThis.WafflePalette = {};
  globalThis.WaffleSignalsPanelUI = {show:() => effects.push("class")};
  globalThis.WaffleLibraryPanelUI = {reveal:() => effects.push("reveal")};
  Object.assign(host, {docById:() => board, selectDocument:() => effects.push("select"),
    defs:() => new Map([[def.id,def]]), act:id => effects.push(id), watchFocus:() => () => false, afterWait:(moved, run) => run()});
  for (const [target,id] of [[{type:"net",docId:board.id,net:"GND"},"class"], [{type:"library",id:def.id},"library"]]) {
    const run = () => actions.actions({target},request(context())).find(a => a.id === id).run();
    const pending = run();
    change(panel);
    await pending;
    assert.deepEqual(effects, [], "the " + id + " action does not reopen on another tab");
    change(sheet);
    await run();
    assert.deepEqual(effects.splice(0), id === "class" ? ["select","class"] : ["library","reveal"]);
  }
  // Async provider inversion checks: toolGroup loads via forAction("insert-palette") and library placement
  // falls back to host.placeDef when no provider is registered, or delegates to provider.placeLibrary.
  {
    require("../../app/shell/workbench/nav-common.js");
    require("../../app/shell/palette-search/search-index.js");
    delete globalThis.WafflePalette;
    require("../../app/shell/palette-search/palette.js");
    const P = globalThis.WafflePalette;
    const prevActions = globalThis.WafflePaletteActions;
    delete globalThis.WafflePaletteActions;
    const libDef = {id: "inv-r", name: "InvResistor", symbol: {pins: []}};
    const invProj = {documents: [sheet], library: [libDef]};
    const invDefs = new Map([[libDef.id, libDef]]);
    const placedFallback = [], placedByProvider = [], loadedMods = [];
    let actionModules = null, rendered = [], shownActions = null;
    const fakeInput = {value: "", addEventListener() {}, setSelectionRange() {}, focus() {}};
    const attrs = new Set();
    const fakeDialog = {
      open: true, dataset: {mode: "search"}, paletteRequest: null,
      hasAttribute: a => attrs.has(a),
      toggleAttribute(a, on) { if (on) attrs.add(a); else attrs.delete(a); },
      removeAttribute(a) { attrs.delete(a); },
      querySelector: s => s === "[role=combobox]" ? fakeInput : null,
      querySelectorAll: () => [],
      addEventListener() {}, close() { this.open = false; }
    };
    const invHost = {
      project: () => invProj, defs: () => invDefs, currentId: () => sheet.id, doc: () => sheet, units: () => "mm",
      placeDef(d) { placedFallback.push(d.id); },
      on() {}, onEdit() {}, selectDocument() {}, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() { return null; }
    };
    globalThis.WafflePaletteView = {
      resultTitle: e => e.label,
      create: () => ({open() {}, close() {}, clearCache() {}, results(list) { rendered = list.slice(); }, select() {}, actions(_i, list) { shownActions = list; return true; }})
    };
    globalThis.WafflePaletteWords = {};
    globalThis.WaffleWidgetCatalogue = {};
    globalThis.requestAnimationFrame = () => 0;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.WaffleIdle = {afterFrame() {}, idle: () => 0, cancel() {}};
    globalThis.WaffleLazy = {
      modules: () => [],
      forAction: a => a === "insert-palette" ? actionModules : null,
      need: async names => { loadedMods.push(names); return null; }
    };
    P.attach(invHost);
    P.readyIndex();
    assert.deepEqual(await P.toolGroup(["Notes"]), [], "toolGroup returns [] cleanly when insert provider is absent");
    assert.deepEqual(loadedMods, [], "toolGroup does not request any module when forAction('insert-palette') is null");

    fakeDialog.open = true; fakeInput.value = "InvResistor";
    const req1 = {docId: sheet.id, selection: [], source: "test"};
    fakeDialog.paletteRequest = req1;
    P.resume(fakeDialog, req1);
    const libRow = rendered.find(e => e.key === "lib:" + libDef.id);
    assert.ok(libRow, "library item found without palette-actions");
    assert.equal(P.actions(rendered.indexOf(libRow)), true);
    assert.ok(shownActions.every(a => a.id !== "custom-act"), "no provider actions when absent");
    await libRow.run({context: P.context()});
    assert.deepEqual(placedFallback, [libDef.id], "library placement falls back to host.placeDef when no provider implements placeLibrary");
    P.close(false);

    actionModules = ["WaffleInsertProviderStub"];
    globalThis.WaffleInsertProviderStub = {};
    const off = P.registerProvider("test-insert", {
      entries: () => [{key: "insert:stub-note", kind: "insert", group: "Notes", label: "Stub note", run: () => "ok"}],
      placeLibrary: d => { placedByProvider.push(d.id); return "via-provider"; },
      actions: () => [{id: "custom-act", label: "Custom provider action", run() {}}]
    });
    loadedMods.length = 0;
    const rows = await P.toolGroup(["Notes"]);
    assert.deepEqual(loadedMods, [["WaffleInsertProviderStub"]], "toolGroup loads via forAction('insert-palette')");
    assert.deepEqual(rows.map(r => r.id), ["insert:stub-note"]);

    fakeDialog.open = true; fakeInput.value = "InvResistor";
    const req2 = {docId: sheet.id, selection: [], source: "test"};
    fakeDialog.paletteRequest = req2;
    P.resume(fakeDialog, req2);
    const libRow2 = rendered.find(e => e.key === "lib:" + libDef.id);
    P.actions(rendered.indexOf(libRow2));
    assert.ok(shownActions.some(a => a.id === "custom-act"), "actionList includes registered provider actions");
    assert.equal(await libRow2.run({context: P.context()}), "via-provider");
    assert.deepEqual(placedByProvider, [libDef.id], "library placement delegates to registered provider placeLibrary");
    P.close(false);
    off();
    delete globalThis.WaffleInsertProviderStub;
    globalThis.WafflePaletteActions = prevActions;
  }
  console.log("PASS notebook palette source/permission gates, cold discovery, frozen placement, stale cancellation and calculation composer");
}
require("../support/async-suite.cjs")(main);
