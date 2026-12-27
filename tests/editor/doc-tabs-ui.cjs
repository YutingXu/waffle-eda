"use strict";
// Document tab context menu (app/shell/navigation/doc-tabs.js, context-menu.js explorer) in the real editor DOM (LinkeDOM, as
// tests/integration/integration.cjs): Close, Close others, Close documents to the right / Left, Close all, Close all <type>
// Documents and Close saved documents; one unsaved-changes prompt per batch (Save All / Save Selected, Don't
// Save, Cancel); split panes (Left and Right count in the strip that was clicked); the keyboard Close document;
// the web view's own menu never appears; and Preferences › Schematic › General › Single "\" negation
// redrawing the open sheets. Node: node tests/editor/doc-tabs-ui.cjs
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs");

async function run() {
  const {window, document, folders, onCanvasCall} = await setup({demo:false});
  globalThis.getSelection ??= () => ({toString: () => "", containsNode: () => false}); // LinkeDOM has no selection
  const A = globalThis.Waffle, H = globalThis.WaffleNavHost, L = globalThis.WaffleLazy;
  const step = () => new Promise(done => setTimeout(done, 8));
  async function until(fn, what, timeout = 3000) { const end = Date.now() + timeout; while (!fn()) { if (Date.now() > end) assert.fail(what); await step(); } }
  const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
  let passed = 0;
  const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };
  const T = await L.need("WaffleDocTabs"), K = await L.need("WaffleVSKeys");
  await L.need("WaffleContextMenu");

  // Five documents: four sheets and the board, saved (clean).
  const p = WaffleParts.example();
  for (const n of ["Power", "MCU", "Connectors"]) { const s = A.sheet("schematic", n); s.items.push({id: A.id(), kind: "netlabel", x: 0, y: 0, text: n.toUpperCase()}); p.documents.push(s); }
  await folders.openModel(p);
  for (const d of p.documents) await H.selectDocument(d.id);
  await step(); T.capture();
  const docs = () => H.project().documents, byName = n => docs().find(d => d.name === n), name = id => H.docById(id)?.name;
  const visible = () => $$("#document-tabs [data-tab]").filter(t => !t.hidden).map(t => name(t.dataset.tab));
  const ALL = docs().map(d => d.name);
  const originalTabs = $$("#document-tabs [data-tab]").map(t=>t.dataset.tab);
  assert.equal(originalTabs.length,ALL.length,"Every opened document has a tab: "+JSON.stringify(visible()));
  const reset = () => {
    const active=H.currentId();
    H.folderProject().setView({openTabs:originalTabs.slice()});
    H.selectDocument(originalTabs.find(id=>id!==active));H.selectDocument(active);
    for (const id of originalTabs) K.show(id);
  };
  const tab = (n, strip = "#document-tabs") => { const t = $(strip + ' [data-tab="' + byName(n).id + '"]'); assert.ok(t, "tab " + n); return t; };
  function rightClick(node) {
    const e = new window.Event("contextmenu", {bubbles: true, cancelable: true});
    Object.assign(e, {clientX: 40, clientY: 20, button: 2}); node.dispatchEvent(e); return e;
  }
  await test("a finding of poured copper without a polygon can be waived from its marker's menu and in the inspector", async () => {
    const M = WaffleContextMenu, I = await L.need("WaffleDRCInspector"), board = byName("Sensor board"), saved = globalThis.WaffleDRCView, was = H.currentId();
    await H.selectDocument(board.id);
    const host = {...H, doc:() => board, currentId:() => board.id, selection:() => [], selectDocument:() => {}}, bare = {type:"boardOutlineClearance", id:null, otherId:null, title:"Poured copper A (Top) ↔ Board edge"};
    const offered = marker => {
      globalThis.WaffleDRCView = {...saved, markerAt:() => marker, violations:() => [marker], focus:() => {}};
      M.open(host, 50, 50, {target:{}, hit:{doc:board, pane:{}}, clientX:50, clientY:50});
      const entry = $('.nav-menu [data-menu-action="drc-waive"]');
      I.open(host, marker);
      const inspector = $$(".drc-insp-action").some(b => b.textContent === "Waive…");
      M.close(); I.close();
      return [!!entry && !entry.disabled, inspector];
    };
    try { assert.deepEqual([offered({...bare, copper:"copper:Top|A|1|a.b"}), offered(bare)], [[true, true], [false, false]]); }
    finally { globalThis.WaffleDRCView = saved; await H.selectDocument(was); }
  });
  await test("delayed menu actions retain the requesting board and project session", async () => {
    const M = WaffleContextMenu, project = H.project(), board = byName("Sensor board");
    const part = board.items.find(i => i.kind === "part"), marker = {type:"clearance", id:part.id};
    const history = await L.need("WaffleHistoryEntry");
    await L.need("WaffleSignals");
    const kit = await L.need("WaffleUIKit");
    const move = "butter.windows.move-tab-to-new-window";
    const explorer = ["close-document", "rename-document", "diff-compare-with", move, "project-connection-scope"];
    const markers = ["messages","drc-fix","drc-waive","drc-explain"];
    const copy = A.clone(board);
    assert.equal(M.open({...H, doc:() => copy}, 50, 50, {hit:{item:part, doc:board}}), null, "ignore a late pointer hit from a same-ID board");
    const saved = Object.fromEntries(["WaffleHost","WafflePrefs","WaffleProjectWindowClient","WaffleProjectConnections",
      "WaffleDRCFixes","WaffleDRCFixesUI","WaffleDRCWaivers","WaffleShell","WaffleLazy","WaffleReviewAnnotate","WaffleSignalsPanel","WaffleQuery","WaffleQueryView",
      "WaffleRulesEditor","WaffleDRCView","WaffleMessages","WafflePCBDrawUI"].map(key => [key, globalThis[key]]));
    for (const action of [...explorer, ...markers, "object-history", "comment-add", "signals-panel",
      "rules", "query-panel", "drc-check-net", "polygon-slice"]) {
      const item = action === "polygon-slice" ? {kind:"polygon", id:"pour"} : part;
      const changes = ["none","replace",explorer.includes(action) ? "switch" : "edit"];
      if (action === "query-panel") changes.push("during-query");
      for (const change of changes) {
        const owner = WaffleProjectSession.create(project, board.id);
        const calls = [], record = () => { calls.push(action); };
        const {promise:pending, resolve:resume} = Promise.withResolvers();
        const host = {...H, project:() => owner.project, activeProjectId:() => owner.id, session:() => owner,
          authoredRevision:() => owner.authoredRevision, projectEpoch:() => owner.projectEpoch,
          currentId:() => board.id, doc:() => owner.project.documents.find(d => d.id === board.id),
          refusal:() => "", selection:() => [item.id], select:() => {}, selectDocument:() => pending, edit:fn => fn(), act:a => calls.push(a), info:() => calls.push("info")};
        try {
          const hit = {item, doc:board};
          if ([...markers, "project-connection-scope"].includes(action)) {
            hit.pane = {};
            globalThis.WaffleDRCView = {markerAt:() => marker, violations:() => [marker]};
            globalThis.WaffleDRCFixes = globalThis.WaffleDRCFixesUI = globalThis.WaffleDRCWaivers = null;
            globalThis.WaffleShell = {...saved.WaffleShell, dialog:record};
            const handlers = new Map();
            M.attach(Object.assign(host, {on:null, registerAction:(id,fn) => handlers.set(id,fn)}));
            host.act = id => handlers.get(id)();
          }
          if (action === "drc-check-net") globalThis.WaffleDRCView = null;
          if (action === move) {
            globalThis.WaffleHost = {...saved.WaffleHost, workspaceWindow:true};
            globalThis.WafflePrefs = {...saved.WafflePrefs, get:key => key === "butter.windows" || saved.WafflePrefs.get(key)};
            globalThis.WaffleProjectWindowClient = {isMirror:() => false};
          }
          const target = ["signals-panel","drc-check-net"].includes(action) ? {net:"TestNet"} : {};
          if (action === "project-connection-scope") M.projectActions(host, $('[data-project-menu="more"]'), project);
          else if (explorer.includes(action)) M.explorer(host, tab("Sensor board"), 50, 50);
          else M.open(host, 50, 50, {target, hit, clientX:50, clientY:50});
          const button = $('.nav-menu [data-menu-action="' + action + '"]');
          assert.ok(button && !button.disabled, action);
          Object.assign(globalThis, {WaffleReviewAnnotate:null, WaffleSignalsPanel:null, WaffleQuery:null, WaffleQueryView:null,
            WaffleMessages:null, WaffleRulesEditor:null, WaffleLazy:{...L, has:() => false, need:() => pending}});
          button.click();
          if (change === "replace") { owner.project = A.clone(project); owner.newProjectEpoch(); }
          if (change === "switch") host.activeProjectId = () => "other-session";
          if (change === "edit") owner.authoredRevision++;
          const violation = (h,v) => calls.push(v);
          Object.assign(globalThis, {WaffleDRCFixesUI:{fix:violation}, WaffleDRCWaivers:{waiveDialog:violation},
            WaffleDRCView:{checkNet:net => calls.push(net)}, WaffleProjectConnections:{open:record},
            WaffleReviewAnnotate:{commentOn:record}, WaffleSignalsPanel:{actions:{newSignal:record}},
            WaffleMessages:{revealProblem:v => { calls.push(v); return true; }}, WafflePCBDrawUI:{setContextTarget:id => calls.push(id)},
            WaffleRulesEditor:{rulesFor:s => calls.push(s.component)}, WaffleQuery:{fromItem:() => "isPart"}, WaffleQueryView:{toggle:record,
              applyIndexed:async () => { if (change === "during-query") owner.authoredRevision++; return {ok:true}; }}});
          resume(action === "drc-explain" ? kit : {run:record, targetFor:history.targetFor,
            liveSource:() => ({run:(cmd,o) => calls.push(cmd,o.tab)}),
            open:({target,doc}) => calls.push(doc || (target?.item === item ? action : "wrong target"))});
          await new Promise(setImmediate);
          const expected = {"diff-compare-with":[board.id], [move]:["move-tab-to-new-window",board.id],
            "drc-fix":[marker], "drc-waive":[marker], "drc-check-net":["TestNet"],
            "query-panel":[action,"info"], rules:[part.ref,action], messages:[marker], "polygon-slice":[item.id,action]};
          const stale = change === "during-query" ? [action] : [];
          assert.deepEqual(calls, change === "none" ? expected[action] || [action] : stale, action + " " + change);
        } finally {
          Object.assign(globalThis, saved);
          owner.dispose();
        }
      }
    }
  });
  await test("inactive project menus verify ownership after activation and only restore focus they moved", async () => {
    const leave = WaffleLeaveProject, M = WaffleContextMenu;
    for (const scenario of ["command", "save", "cancel"]) for (const replace of [false,true]) {
      const make = () => WaffleProjectSession.create(A.clone(H.project()), H.currentId());
      const [start,target,other] = [make(),make(),make()], sessions = [start,target,other];
      target.dirty = true;
      let active = start, changed, prompted = false;
      const calls = [], {promise:pending, resolve:resume} = Promise.withResolvers();
      const host = {...H, activeSession:() => active, activeProjectId:() => active.id, project:() => active.project,
        projects:() => sessions, session:id => sessions.find(s => s.id === id), projectEntryInfo:id => ({id,active:active.id === id}),
        on:(event,fn) => { if (event === "replace") changed = fn; }, refusal:() => "", act:a => calls.push(a),
        activateProject:async id => {
          calls.push(id);
          if (id === target.id) await pending;
          active = host.session(id);
          changed?.({switched:true});
          return true;
        },
        saveProject:() => { calls.push("save"); return false; }};
      try {
        globalThis.WaffleLeaveProject = {...leave, confirmSave:() => { prompted = true; return scenario === "cancel" ? pending : "Save"; }};
        if (scenario === "command") {
          const menu = M.explorer(host, tab("Sensor board"), 50, 50, {project:target.project,projectId:target.id});
          menu.querySelector('[data-menu-action="save"]').click();
        }
        const closing = scenario === "command" ? null : M.closeProject(host,target.id);
        if (scenario === "cancel") {
          await until(() => prompted, "the inactive close asks before switching");
          if (replace) active = other;
          resume("Cancel");
          assert.equal(await closing,false);
          assert.deepEqual(calls,[]);
        } else {
          await until(() => calls.length, "activation starts");
          if (replace) { target.project = A.clone(target.project); target.newProjectEpoch(); }
          resume();
          if (closing) assert.equal(await closing,false); else await step();
          assert.deepEqual(calls,replace ? [target.id] : scenario === "command" ? [target.id,"save"] : [target.id,"save",start.id]);
        }
      } finally {
        globalThis.WaffleLeaveProject = leave;
        for (const s of sessions) s.dispose();
      }
    }
  });
  const menu = () => $(".nav-menu:not(.nav-submenu)");
  const labels = () => [...menu().querySelectorAll(":scope > .nav-menu-item, :scope > .nav-sub > .nav-menu-item")].map(b => b.querySelector("span")?.textContent.trim());
  async function choose(node, label) {
    rightClick(node);
    await until(() => menu(), "the tab menu opens");
    const b = [...menu().querySelectorAll(".nav-menu-item")].find(x => x.querySelector("span")?.textContent === label);
    assert.ok(b, label + " in " + labels().join(" | ")); assert.equal(b.disabled, false, label + " is enabled");
    b.click(); await step(); await step();
  }
  const dialog = () => $("dialog.doc-tabs-dialog[open]");
  const press = async label => { const b = [...dialog().querySelectorAll(".work-actions button")].find(x => x.textContent === label); assert.ok(b, label); b.click(); await step(); await step(); };

  await test("right-clicking a tab opens Waffle's menu with the Close commands, then the document entries; the web view's menu never shows", async () => {
    H.selectDocument(byName("Power").id); await step();
    const e = rightClick(tab("Power"));
    assert.equal(e.defaultPrevented, true, "the native menu (Reload …) is suppressed");
    await until(() => menu(), "menu");
    const l = labels();
    assert.deepEqual(l.slice(0, 7), ["Close", "Close others", "Close documents to the right", "Close documents to the left", "Close all",
      "Close all schematic documents", "Close saved documents"]);
    for (const x of ["Open document", "Rename document…", "Save project", "Compare with…", "Validate project (ERC)"]) assert.ok(l.includes(x), x + " is kept");
    assert.ok(!l.some(x => /reload|inspect/i.test(x)));
    menu().dispatchEvent(Object.assign(new window.Event("keydown", {bubbles: true}), {key: "Escape"}));
    globalThis.WaffleContextMenu.close();
    rightClick(tab("Sensor board"));
    await until(() => menu(), "board menu");
    assert.ok(labels().includes("Close all PCB documents"));
    const first = [...menu().querySelectorAll(".nav-menu-item")].find(b => b.textContent.startsWith("Close documents to the left"));
    assert.equal(first.disabled, visible()[0] === "Sensor board", "Left is disabled on the first tab");
    globalThis.WaffleContextMenu.close();
  });

  await test("pick: each command's documents, in tab order", async () => {
    const ids = ["a", "b", "c", "d", "e"], kind = x => x === "c" || x === "e" ? "pcb" : "schematic";
    assert.deepEqual(T.pick("close", "c", ids), ["c"]);
    assert.deepEqual(T.pick("others", "c", ids), ["a", "b", "d", "e"]);
    assert.deepEqual(T.pick("right", "c", ids), ["d", "e"]);
    assert.deepEqual(T.pick("left", "c", ids), ["a", "b"]);
    assert.deepEqual(T.pick("all", "c", ids), ids);
    assert.deepEqual(T.pick("kind", "c", ids, kind), ["c", "e"]);
    assert.deepEqual(T.pick("saved", "c", ids, kind, x => x !== "b"), ["a", "c", "d", "e"]);
    assert.deepEqual(T.pick("right", "e", ids), []); assert.deepEqual(T.pick("left", "a", ids), []);
  });

  await test("each command on a saved project hides the right tabs; documents stay in the project", async () => {
    const order = visible(), at = order.indexOf("Power");
    H.selectDocument(byName("Power").id); await step();
    await choose(tab("Power"), "Close"); assert.ok(!visible().includes("Power")); assert.equal(docs().length, ALL.length); reset();
    await choose(tab("Power"), "Close others"); assert.deepEqual(visible(), ["Power"]); reset();
    await choose(tab("Power"), "Close documents to the right"); assert.deepEqual(visible(), order.slice(0, at + 1)); reset();
    await choose(tab("Power"), "Close documents to the left"); assert.deepEqual(visible(), order.slice(at)); reset();
    await choose(tab("Power"), "Close all schematic documents"); assert.deepEqual(visible(), ["Sensor board"]); reset();
    await choose(tab("Power"), "Close saved documents"); assert.deepEqual(visible(), [], "all saved tabs close: "+JSON.stringify({current:H.doc().name,local:H.folderProject().localState.openTabs,dialogs:$$("dialog[open]").map(d=>d.className),dirty:H.isDirty()})); reset();
    await until(() => !$("dialog[open]") || ($("dialog[open]").close(), true), "start page");
    await choose(tab("Power"), "Close all"); assert.deepEqual(visible(), []);
    assert.ok($("dialog.start-page[open], dialog[open]"), "the Start page opens when every tab is closed");
    $("dialog[open]").close(); await step();
    assert.deepEqual(visible(), [name(H.currentId())], "closing the Start page brings back the shown document's tab");
    reset();
    H.act("reopen-document"); assert.equal(docs().length, ALL.length);
  });

  await test("one unsaved document: Cancel keeps everything; Don't Save goes back to the saved state (undoable); Save writes the project", async () => {
    reset(); H.selectDocument(byName("Power").id); await step();
    const mcu = byName("MCU"), saved = JSON.stringify(mcu);
    H.edit(() => mcu.items.push({id: A.id(), kind: "netlabel", x: 5, y: 5, text: "NEW"}));
    assert.equal(T.modified(mcu.id), true); assert.equal(T.modified(byName("Power").id), false, "only the edited document counts as changed");
    await choose(tab("Power"), "Close others");
    assert.ok(dialog(), "the prompt"); assert.match(dialog().querySelector("h2").textContent, /MCU/);
    await press("Cancel");
    assert.equal(visible().length, ALL.length, "Cancel: nothing closed"); assert.ok(byName("MCU").items.some(i => i.text === "NEW"), "and nothing reverted");
    await choose(tab("Power"), "Close others"); await press("Don’t save");
    assert.deepEqual(visible(), ["Power"]); assert.equal(JSON.stringify(byName("MCU")), saved, "MCU is back to its saved state");
    H.act("undo"); assert.ok(byName("MCU").items.some(i => i.text === "NEW"), "Undo brings the change back");
    reset(); const before = folders.commits.length;
    await choose(tab("Power"), "Close documents to the right");
    assert.ok(dialog(), "MCU (to the right) asks again"); await press("Save");
    await until(() => !H.isDirty(), "saved");
    assert.ok(folders.commits.length > before, "a native owner was committed"); assert.ok(byName("MCU").items.some(i => i.text === "NEW"), "Save keeps the change");
    reset(); await step(); await step();
  });

  await test("several unsaved documents: one dialog for the batch; Save Selected saves the ticked ones and reverts the others", async () => {
    T.capture();
    const mcu = byName("MCU"), con = byName("Connectors"), savedCon = JSON.stringify(con);
    H.edit(() => { mcu.items.push({id: A.id(), kind: "netlabel", x: 9, y: 9, text: "M2"}); con.items.push({id: A.id(), kind: "netlabel", x: 9, y: 9, text: "C2"}); });
    let opened = 0; const S = globalThis.WaffleShell, dlgFn = S.dialog; S.dialog = (...a) => { opened++; return dlgFn(...a); };
    await choose(tab("Analog front end"), "Close all schematic documents");
    S.dialog = dlgFn;
    assert.equal(opened, 1, "asked once for the whole batch");
    const boxes = [...dialog().querySelectorAll("input[type=checkbox]")];
    assert.deepEqual(boxes.map(b => name(b.dataset.doc)).sort(), ["Connectors", "MCU"]);
    boxes.find(b => name(b.dataset.doc) === "Connectors").checked = false;
    boxes.find(b => name(b.dataset.doc) === "Connectors").dispatchEvent(new window.Event("change"));
    const primary = dialog().querySelector(".work-actions .is-primary"); assert.equal(primary.textContent, "Save selected");
    primary.click(); await until(() => !H.isDirty(), "saved");
    assert.deepEqual(visible(), ["Sensor board"]);
    assert.ok(byName("MCU").items.some(i => i.text === "M2"), "MCU saved with its change");
    assert.equal(JSON.stringify(byName("Connectors")), savedCon, "Connectors reverted");
    reset(); await step();
    // Close saved documents leaves the changed ones.
    T.capture(); H.edit(() => byName("Power").items.push({id: A.id(), kind: "netlabel", x: 1, y: 1, text: "P2"}));
    await choose(tab("MCU"), "Close saved documents"); assert.deepEqual(visible(), ["Power"]);
    reset(); await H.saveProject(); await step(); T.capture();
  });

  await test("split panes: Right and Left count in the strip that was clicked; a document open in the other pane does not ask", async () => {
    reset(); H.selectDocument(byName("Analog front end").id); await step();
    H.openSplit("right", byName("Sensor board").id); await step(); await step();
    await until(() => $$(".pane-tabs").length === 2, "two pane strips");
    const strips = $$(".pane-tabs"), ids = k => [...strips[k].querySelectorAll(".pane-tab")].map(t => name(t.dataset.tab));
    const one = ids(1), zero = ids(0);
    assert.ok(zero.length >= 4, "the first pane keeps every document: " + zero.join(", "));
    const pane0 = n => strips[0].querySelector('[data-tab="' + byName(n).id + '"]');
    const at = zero.indexOf("Power");
    await choose(pane0("Power"), "Close documents to the right");
    assert.deepEqual(ids(0), zero.slice(0, at + 1)); assert.deepEqual(ids(1), one, "the other pane is untouched");
    assert.ok(!dialog());
    await step(); assert.deepEqual(ids(0), zero.slice(0, at + 1), "closed tabs do not come back on the next refresh");
    // An unsaved document still open in the other pane closes here without a prompt.
    const board = byName("Sensor board"); if (!ids(0).includes("Sensor board")) globalThis.WaffleSplitTabs.moveTab(null, 0, board.id);
    await step(); T.capture(); H.edit(() => board.items.push({id: A.id(), kind: "graphic", layer: "Top Overlay", points: [[0, 0], [1, 1]], width: .2}));
    const p0 = n => $$(".pane-tabs")[0].querySelector('[data-tab="' + byName(n).id + '"]');
    await choose(p0("Sensor board"), "Close"); assert.ok(!dialog(), "no prompt: the board is still open in the other pane");
    H.act("split-close"); await step(); H.act("undo"); await H.saveProject(); await step(); T.capture();
  });

  await test("keyboard: Close document (Ctrl/⌘+F4) closes the active tab through the same path; Ctrl+W stays Altium's wire and route", async () => {
    reset(); H.selectDocument(byName("Power").id); await step();
    await H.act("close-document"); await step(); await step();
    assert.ok(!visible().includes("Power")); assert.notEqual(name(H.currentId()), "Power");
    const KM = globalThis.WaffleKeymap;
    assert.equal(KM.resolve("Mod+F4", {kind: "schematic", tool: "select", canvas: true, documentId: "d"}), "close-document");
    assert.equal(KM.resolve("Ctrl+W", {kind: "schematic", tool: "select", canvas: true, documentId: "d"}), "start-wire");
    assert.equal(KM.resolve("Ctrl+W", {kind: "pcb", tool: "select", canvas: true, documentId: "d"}), "route");
    reset();
  });
  await test("keyboard: a refused Close document says why, as the tab's × does", async () => {
    const refusal = "This document changed during review. Open the comparison again.", told = [], info = H.info, lazy = globalThis.WaffleLazy;
    H.info = message => told.push(message);
    globalThis.WaffleLazy = {...lazy, need: name => name === "WaffleDocTabs" ? Promise.resolve({run: () => Promise.reject(Error(refusal))}) : lazy.need(name)};
    try { await K.closeDocument(); }
    finally { H.info = info; globalThis.WaffleLazy = lazy; }
    assert.deepEqual(told, [refusal]);
  });

  await test("Single \\ negation: the preference redraws every open sheet", async () => {
    const P = await L.need("WafflePrefs"), S = globalThis.WaffleSchAppearance;
    H.selectDocument(byName("Power").id); await step();
    H.edit(() => { for (let k = 0; k < 6; k++) byName("Power").items.push({id: A.id(), kind: "netlabel", x: 10, y: 2 * k, text: "\\RST" + k}); });
    H.act("fit");
    const frame=()=>new Promise(resolve=>{
      const bars=new Map(),labels=new WeakMap();
      const stop=onCanvasCall((canvas,op,args)=>{
        if(op==="fillText"){
          const text=String(args[0]).replace(/^\\/,"");
          if(/^RST[0-5]$/.test(text)){labels.set(canvas,text);bars.set(text,0);}
          else labels.delete(canvas);
        }
        if(op==="fillRect"&&labels.has(canvas)){const label=labels.get(canvas);bars.set(label,bars.get(label)+1);}
        if(op==="restore")labels.delete(canvas);
      });
      const off=H.on("frame",()=>{off();stop();resolve(bars);});
      H.redraw(true);
    });
    const orig = H.redraw; let redraws = 0; H.redraw = (...a) => { redraws += a[0] === true; return orig(...a); };
    const on = await frame();
    P.set("schematic.singleNegation", false);
    assert.equal(S.singleNegation(), false); assert.equal(redraws, 2, "the toggle redraws every pane");
    const off = await frame();
    P.set("schematic.singleNegation", true); H.redraw = orig;
    for(let k=0;k<6;k++){assert.equal(on.get("RST"+k),1,"one visible negation bar");assert.equal(off.get("RST"+k),0,"the same label without its bar");}
    H.act("undo");
  });

  console.log("PASS doc-tabs-ui: " + passed + " groups");
}
require("../support/async-suite.cjs")(run, {exit: true});
