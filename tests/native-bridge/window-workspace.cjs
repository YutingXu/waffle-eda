"use strict";

const assert = require("node:assert/strict");
require("../../app/shell/project-io-staging/window-workspace.js");
require("../../app/kernel/runtime/project-session.js");

const W = globalThis.WaffleWindowWorkspace;
const uuid = n => "01938100-0000-7000-8000-" + String(n).padStart(12, "0");
const [project, primary, secondary, next, board, schematic, library, panel] = Array.from({length:8}, (_, i) => uuid(i));
const documents = [board, schematic, library];
const initial = W.initial(project, documents, primary, schematic);
const detached = W.plan(initial, "move-tab-to-new-window", {newWindow:secondary});

assert.deepEqual(initial.windows[0].tabs, documents);
assert.deepEqual(detached.windows.map(window => window.tabs), [[board, library], [schematic]]);
assert.equal(detached.focused, secondary);
assert.equal(detached.windows[0].active, library);
assert.equal(detached.windows[1].active, schematic);

const viewport = {display:"external", left:-1280, top:20, width:1040, height:740};
const split = {direction:"right", secondary:library, ratio:.4};
const changed = W.plan(detached, "window-view", {window:primary, tab:board, bounds:viewport, split});
const restored = W.restore(JSON.parse(JSON.stringify(changed)), project, [board, library, panel], next, library);
assert.deepEqual(restored.missing, [schematic]);
assert.deepEqual(restored.layout, {version:1, project, focused:primary, windows:[{
  id:primary, tabs:[board, library, panel], active:board, bounds:viewport, split
}]});

const merged = W.plan(changed, "merge-all-windows");
assert.deepEqual(merged.windows.map(window => [window.id, window.active, window.tabs]),
  [[secondary, schematic, [board, library, schematic]]]);
assert.equal(merged.focused, secondary);
const closed = W.plan(changed, "close-window", {window:primary});
assert.deepEqual(closed.windows[0].tabs, [schematic, board, library]);
const replaced = W.plan(detached, "move-tab-to-new-window", {newWindow:next});
assert.deepEqual(replaced.windows.map(window => window.id), [primary, next]);

const onlyDetached = W.restore(changed, project, [schematic], primary, schematic, {preserveWriter:true});
assert.deepEqual(onlyDetached.missing, [board, library]);
assert.deepEqual(onlyDetached.layout, {version:1, project, focused:primary, windows:[{
  id:primary, tabs:[schematic], active:schematic, bounds:viewport
}]});
const newWriterTab = W.restore(changed, project, [schematic, panel], primary, panel, {preserveWriter:true});
assert.equal(newWriterTab.layout.focused, secondary);
assert.deepEqual(newWriterTab.layout.windows.map(row=>row.tabs), [[panel],[schematic]]);

assert.throws(() => W.restore({...initial, project:uuid(99)}, project, documents, primary), {code:"invalid_layout"});
assert.throws(() => W.restore({...initial, version:2}, project, documents, primary), {code:"unsupported_layout"});
assert.throws(() => W.restore({...initial, windows:[initial.windows[0], {...initial.windows[0], id:secondary}]},
  project, documents, primary), {code:"invalid_layout"});
assert.throws(() => W.plan(detached, "move-tab-to-new-window", {tab:board, newWindow:next}), {code:"tab_missing"});
assert.throws(() => W.plan(initial, "window-view", {tab:board, bounds:{...viewport, width:-1}}), {code:"invalid_layout"});

require("../support/async-suite.cjs")(async () => {
  let revision = 50, epoch = "first writer", shown, barrier, rejectEdit;
  const commands = [], listeners = {};
  globalThis.WaffleNavHost = {on(type, f){listeners[type]=f;}, currentId:()=>schematic, info:message=>{throw Error(message);},
    async replaceProject(view) { shown = view.name; }};
  globalThis.WaffleHost = {async workspaceWindow(request) {
    if (request.operation === "describe") return {writer:false, project, window:secondary, tab:schematic};
    if (request.operation === "command") {
      commands.push(request.value.kind);
      if (request.value.kind === "edit") return new Promise((_,reject)=>{rejectEdit=reject;});
      return true;
    }
    assert.equal(request.operation,"snapshot");
    const packet = {document:request.value.document, auxiliary:{revision}, project:{id:project,name:`${epoch} revision ${revision}`}, epoch, revision};
    if (barrier) {
      const pending = barrier;
      barrier = null;
      pending.read();
      await pending.resume;
    }
    return packet;
  }};
  require("../../app/shell/project-io-staging/project-window-client.js");
  const client = WaffleProjectWindowClient;
  await client.receive({type:"arrival",tab:schematic});
  await client.receive({type:"change",revision});
  globalThis.WaffleNavHost.info = () => {};
  await client.receive({type:"writer-unavailable"});
  globalThis.WaffleNavHost.info = message => {throw Error(message);};
  epoch = "recovered writer";
  revision = 1;
  await client.receive({type:"view",tab:schematic});
  let read, resume;
  const started = new Promise(resolve=>{read=resolve;});
  barrier = {read,resume:new Promise(resolve=>{resume=resolve;})};
  const firstRefresh = client.receive({type:"change",revision:++revision});
  await started;
  await client.receive({type:"change",revision:++revision});
  resume();
  await firstRefresh;
  assert.equal(shown,"recovered writer revision 3");
  const edit = client.forward("edit"), save = client.forward("save",{all:true});
  await Promise.resolve();
  rejectEdit(Error("Project changed before the field could be committed."));
  assert.deepEqual((await Promise.allSettled([edit,save])).map(row=>row.status),["rejected","rejected"]);
  assert.deepEqual(commands,["edit"]);
  assert.equal(await client.forward("save",{all:true}),true);
  assert.deepEqual(commands,["edit","save"]);

  // Supersede a view while the editor is waiting on leave checks, then refuse its replacement.
  const replacing = new Promise(resolve=>{read=resolve;});
  const resumeReplace = new Promise(resolve=>{resume=resolve;});
  let obsolete;
  WaffleNavHost.replaceProject = async (view, options) => {
    if (options.document === board) {
      read();
      await resumeReplace;
      obsolete = !options.current();
      if (!obsolete) shown = view.name;
      return !obsolete;
    }
    return false;
  };
  epoch = "another writer";
  revision = 4;
  const pending = client.receive({type:"view",tab:board});
  await replacing;
  const refused = client.receive({type:"view",tab:schematic});
  resume();
  await Promise.all([pending, refused]);
  assert.equal(obsolete,true);
  assert.equal(shown,"recovered writer revision 3");
  assert.deepEqual(client.presenter(),{revision:3});
  let submitted;
  const mirrorHost = WaffleHost.workspaceWindow;
  const lazy = globalThis.WaffleLazy;
  globalThis.WaffleLazy = {need:async () => ({diff:()=>[{}]})};
  WaffleHost.workspaceWindow = async request => { submitted = request.value.data; return {revision:3,dirty:true}; };
  assert.deepEqual(await client.submit({}, {}, "Edit the displayed snapshot"),{revision:3,dirty:true,held:true,alone:true},"the receipt; the view holds the edit already");
  assert.deepEqual([submitted.document,submitted.epoch,submitted.revision],[schematic,"recovered writer",3]);
  // An edit settles with the refresh that holds it, and says whether another edit came with it.
  let sameRevision;
  WaffleNavHost.replaceProject = async (view, options) => { shown = view.name; sameRevision = options.sameRevision; };
  epoch = "recovered writer";
  for (const [made, settled, alone] of [[5,5,true],[6,8,false]]) {
    WaffleHost.workspaceWindow = async request => request.operation === "command" ? {revision:made} : mirrorHost(request);
    let view = null;
    const sent = client.submit({}, {}, "Edit").then(value => { view = value; });
    revision = made-1;
    await client.receive({type:"change",revision});
    assert.equal(view,null,"a refresh from before the edit does not settle it");
    revision = settled;
    await client.receive({type:"change",revision});
    await sent;
    assert.deepEqual(view,{revision:made,held:true,alone});
  }
  assert.equal(sameRevision,false);
  await client.receive({type:"change",revision});
  assert.equal(sameRevision,true,"a refresh at the revision shown: only copper was refilled");
  // Another edit submitted here meanwhile is not the caller's, so what the caller planned before it is out of date.
  // The writer refuses that edit, and says so in its answer; any other rejection leaves the outcome unknown.
  let answers = [];
  WaffleHost.workspaceWindow = async request => request.operation === "command" ? answers.shift()() : mirrorHost(request);
  answers = [() => ({revision:++revision}), () => ({refused:"The project changed."}), () => { throw Error("The main window has gone."); }];
  const submits = await Promise.allSettled([1,2,3].map(n => client.submit({}, {}, "Edit "+n)));
  assert.deepEqual(submits[0].value,{revision,held:true,alone:false});
  assert.deepEqual(submits.slice(1).map(({reason}) => [reason.message,!!reason.unknown]),
    [["The project changed.",false],["The main window has gone.",true]]);
  // The wait for the refresh ends without one: the writer no longer has the tab, or has gone while it was asked for it.
  const said = [], info = WaffleNavHost.info;
  WaffleNavHost.info = message => said.push(message);
  const early = client.submit({}, {}, "Edit before a project switch");
  answers = [() => ({revision:++revision})];
  WaffleHost.workspaceWindow = async request => { if (request.operation === "command") return answers.shift()(); throw Error("The selected project tab is unavailable."); };
  assert.deepEqual(await early,{revision,held:false,alone:false});
  assert.deepEqual(said,["The selected project tab is unavailable."]);
  let asked;
  const snapshotAsked = new Promise(resolve => { asked = resolve; });
  answers = [() => ({revision:++revision})];
  WaffleHost.workspaceWindow = request => request.operation === "command" ? Promise.resolve(answers.shift()()) : new Promise(() => asked());
  const orphan = client.submit({}, {}, "Edit before the main window goes");
  await snapshotAsked;
  await client.receive({type:"writer-unavailable"});
  assert.deepEqual(await orphan,{revision,held:false,alone:false});
  await assert.rejects(client.submit({}, {}, "Edit without a main window"), error => /writer is unavailable/.test(error.message) && !error.unknown);
  // So does the wait for its answer.
  WaffleHost.workspaceWindow = mirrorHost;
  await client.receive({type:"view",tab:schematic});
  const sending = new Promise(resolve => { WaffleHost.workspaceWindow = () => { resolve(); return new Promise(() => {}); }; });
  const unanswered = assert.rejects(client.submit({}, {}, "Edit while the main window goes"), {unknown:true});
  await sending;
  await client.receive({type:"writer-unavailable"});
  await unanswered;
  WaffleHost.workspaceWindow = mirrorHost;
  await client.receive({type:"view",tab:schematic});
  WaffleNavHost.info = info;
  globalThis.WaffleLazy = lazy;

  // Refusing or failing a switch must not redirect the next refresh to the rejected tab.
  WaffleHost.workspaceWindow = mirrorHost;
  const attempts = [], errors = [];
  let active = schematic;
  WaffleNavHost.info = message => errors.push(message);
  WaffleNavHost.currentId = () => active;
  WaffleNavHost.replaceProject = async (_, {document}) => {
    attempts.push(document);
    if (document === board) return false;
    if (document === library) throw Error("Cannot open library");
    active = document;
  };
  for (const tab of [board, library]) {
    await client.receive({type:"view",tab});
    await client.receive({type:"change",revision:++revision});
  }
  assert.deepEqual(attempts,[board,schematic,library,schematic]);
  assert.deepEqual(errors,["Cannot open library"]);

  // A lazy probe cannot mute local selection or run in a replacement snapshot.
  globalThis.WafflePrefs = {get:key => key === "butter.windows"};
  WaffleNavHost.selection = () => [];
  WaffleNavHost.highlight = () => "";
  WaffleNavHost.replaceProject = async (_, {document}) => { active = document; };
  const probes = [];
  globalThis.WaffleLazy = {need:() => new Promise(resolve => {resume = resolve;})};
  const delayedProbe = client.receive({type:"probe",value:{docId:schematic}});
  listeners.selection();
  assert.equal(commands.at(-1),"selection");
  await client.receive({type:"view",tab:board});
  const probe = {go:value => { probes.push(value.docId); listeners.selection(); }};
  resume(probe);
  await delayedProbe;
  globalThis.WaffleLazy = {need:async () => probe};
  await client.receive({type:"probe",value:{docId:board}});
  assert.deepEqual(probes,[board]);
  assert.deepEqual(commands,["edit","save","selection"],"the applied probe does not echo its selection");
  assert.deepEqual(errors,["Cannot open library"]);
  globalThis.WaffleLazy = lazy;

  // The writer tells its detached windows about its own edits only: a project shown in the main window (a
  // workspace tab, an open) edits nothing they show, so it is not published as a "change" for them to refetch.
  const heard = {}, broadcasts = [], session = {grant:"grant", setView:async () => true,
    localState:{projectWindows:{version:W.version, project, owner:primary, current:detached, saved:[]}}};
  globalThis.WaffleNavHost = {on(type, f) { (heard[type] ||= []).push(f); }, onEdit(f) { (heard.edit ||= []).push(f); },
    folderProject:() => session, project:() => ({id:project}), authoredRevision:() => 7, info:message => { throw Error(message); }};
  globalThis.WaffleHost = {async workspaceWindow(request) {
    if (request.operation === "describe") return {writer:true, project, window:primary, tab:board};
    if (request.operation === "broadcast") broadcasts.push(request.value.type);
    return true;
  }};
  const writerClient = "../../app/shell/project-io-staging/project-window-client.js";
  delete require.cache[require.resolve(writerClient)];
  require(writerClient);
  await WaffleProjectWindowClient.discardPending();
  for (const f of heard.change || []) f({shown:true});
  assert.deepEqual(broadcasts, [], "a project shown in the writer is not published to its windows");
  for (const f of heard.edit || []) f({});
  assert.deepEqual(broadcasts, ["change"], "the writer's edit is");
  // The receipt of a detached window's edit names the revision that edit made, not a later one: the user can edit in
  // this window while the edit is written to the recovery store.
  let authored = 7;
  WaffleNavHost.authoredRevision = () => authored;
  WaffleNavHost.project = () => ({id:project,name:"Project",documents:[]});
  WaffleNavHost.isDirty = () => true;
  WaffleNavHost.edit = () => { authored++; return true; };
  WaffleNavHost.afterWorkspaceGesture = action => action();
  session.requireClosure = async () => {};
  session.flushDrafts = async () => { authored++; };
  session.workspaceDocuments = async () => [{id:schematic}];
  const epochOf = (await WaffleProjectWindowClient.serve({operation:"snapshot",from:secondary,value:{document:schematic}})).epoch;
  globalThis.WaffleLazy = {need:async () => ({inspect(){}, applyChecked:(p, proposal, {edit}) => edit(() => {}) ? 1 : 0})};
  globalThis.Waffle = {locks:{declared:(kind, change) => change}};
  const receipt = await WaffleProjectWindowClient.serve({from:secondary,value:{kind:"edit",
    data:{id:uuid(50),document:schematic,epoch:epochOf,revision:7,label:"Edit",ops:[{op:"set",target:"library"}]}}});
  assert.deepEqual([receipt.revision,receipt.dirty,receipt.error,authored],[8,true,undefined,9]);
  // An edit the project holds is never answered as refused, whatever fails after it.
  const second = () => WaffleProjectWindowClient.serve({from:secondary,value:{kind:"edit",
    data:{id:uuid(51),document:schematic,epoch:epochOf,revision:9,label:"Edit",ops:[{op:"set",target:"library"}]}}});
  session.flushDrafts = async () => { throw Error("The recovery store is full."); };
  assert.deepEqual(await second(),{id:uuid(51),revision:10,error:"The recovery store is full."});
  assert.match((await second()).refused,/The project changed/,"an edit of an older design is refused");
  assert.equal(authored,10);
  globalThis.WaffleLazy = lazy;
  // Work held on a draft is out of date in both windows or in neither. A design without a draft ID (0.8, or none yet) is
  // told from the one that replaced it in the folder by the main window's count alone, which its snapshot carries.
  {
    const PS = WaffleProjectSession, main = WaffleNavHost, bridge = WaffleHost, writer = WaffleProjectWindowClient, mainProject = main.project;
    const windowOf = project => ({project, projectEpoch:1});
    const held = (host, entry) => {
      Object.assign(host, {activeProjectId:() => "slot", projectEpoch:() => 1, session:() => entry, project:() => entry.project});
      return [PS.holdDraft(host), PS.capture(host, {object:false})];
    };
    const mainEntry = windowOf({id:project,name:"Project",documents:[],revision:{letter:"A",status:"draft"}});
    const here = {currentId:() => schematic, on() {}, info:message => { throw Error(message); },
      async replaceProject(view) { hereEntry.project = view; }}, hereEntry = windowOf(null);
    globalThis.WaffleNavHost = here;
    globalThis.WaffleHost = {async workspaceWindow({operation, value}) {
      if (operation === "describe") return {writer:false, project, window:secondary, tab:schematic};
      if (operation !== "snapshot") return true;
      globalThis.WaffleNavHost = main;
      try { return JSON.parse(JSON.stringify(await writer.serve({operation, from:secondary, value}))); }
      finally { globalThis.WaffleNavHost = here; }
    }};
    delete require.cache[require.resolve(writerClient)];
    require(writerClient);
    const mirror = WaffleProjectWindowClient;
    held(main, mainEntry);
    await mirror.receive({type:"arrival",tab:schematic});
    let work;
    const hold = () => { work = [held(main, mainEntry), held(here, hereEntry)]; };
    const current = async change => {
      change?.(mainEntry.project);
      await mirror.receive({type:"change"});
      return work.map(checks => checks.map(check => !!check()));
    };
    const all = kept => [[kept,kept],[kept,kept]];
    for (const count of [0, 1, 2]) {
      hold();
      assert.deepEqual(await current(), all(true), "a refresh, " + count + " designs after the first");
      assert.deepEqual(await current(p => WaffleRevisionRecord.follow(p)), all(false), "the folder's design was replaced");
    }
    for (const id of [undefined, uuid(60)]) {
      mainEntry.project.revision = {id, letter:"A", status:"draft"};
      await current();
      hold();
      assert.deepEqual(await current(p => { p.name = "Renamed"; }), all(true), "the project was renamed");
      if (id) assert.deepEqual(await current(p => { p.revision.letter = "B"; }), all(true), "the draft was renamed");
      assert.deepEqual(await current(p => { p.revision = {id:id && uuid(61), letter:"C", status:"draft"}; }), all(false), "another draft");
    }
    Object.assign(globalThis, {WaffleNavHost:main, WaffleHost:bridge, WaffleProjectWindowClient:writer});
    main.project = mainProject;
    for (const key of ["activeProjectId", "projectEpoch", "session"]) delete main[key];
  }
  // What this window reads from its folder reaches the others too; a document it only loads does not.
  broadcasts.length = 0;
  for (const purpose of ["idle", "disk"]) for (const f of heard["folder-owner"] || []) f({kind:"project", purpose});
  assert.deepEqual(broadcasts, ["change"]);
  // A command from a detached window must not launch its tool in a different project.
  const actions = [];
  let current = session;
  WaffleNavHost.folderProject = () => current;
  assert.equal(WaffleProjectWindowClient.routeProbe({docId:schematic}), true);
  current = {...session};
  assert.equal(WaffleProjectWindowClient.routeProbe({docId:schematic}), false, "a copy cannot target the original's detached tab");
  WaffleNavHost.act = action => actions.push(action);
  WaffleNavHost.selectDocument = async () => { current = null; };
  for (const stage of ["closure", "module", "selection"]) {
    current = session;
    session.requireClosure = async () => { if (stage === "closure") current = null; };
    globalThis.WaffleLazy = {need:async () => {
      if (stage === "module") current = null;
      return {open:() => actions.push("panelize")};
    }};
    const data = {action:stage === "selection" ? "eco" : "panelize",args:{docId:board}};
    await assert.rejects(WaffleProjectWindowClient.serve({from:secondary,value:{kind:"tool-action",data}}), /writer is unavailable/);
  }
  assert.deepEqual(actions,[]);

  // Document activation may be cancelled or fail without rejecting.
  current = session;
  WaffleNavHost.currentId = () => library;
  WaffleNavHost.selectDocument = async () => {};
  await assert.rejects(WaffleProjectWindowClient.serve({from:secondary,value:{kind:"tool-action",
    data:{action:"eco",args:{docId:board}}}}), /tab is unavailable/);
  assert.deepEqual(actions, []);
  WaffleNavHost.currentId = () => board;
  await WaffleProjectWindowClient.serve({from:secondary,value:{kind:"tool-action",data:{action:"eco",args:{docId:board}}}});
  assert.deepEqual(actions, ["eco"]);

  // Recovery readiness belongs to the session that raised the event.
  const loaded = [], diagnostics = [];
  const other = {grant:"other",localState:{workspacePending:{label:"Other project's edit"}}};
  current = session;
  const menu = {};
  WaffleNavHost.registerAction = (id,run) => {menu[id]=run;};
  WaffleNavHost.info = message => diagnostics.push(message);
  WafflePrefs.on = () => {};
  globalThis.WaffleNavCommon = {menuItem(){}};
  globalThis.addEventListener = (type, fn) => {listeners[type] = fn;};
  globalThis.WaffleLazy = {need:async name => {
    loaded.push(name);
    if (name === "WaffleButterEditor") current = other;
    return {installTabs(){}};
  }};
  WaffleProjectWindowClient.install();
  await WaffleProjectWindowClient.discardPending(); // wait for install's initial readiness check
  session.workspaceRecoveryReady = true;
  await listeners["atrium-window-workspace-ready"]();
  assert.deepEqual(loaded,["WaffleWindowsUI","WaffleButterEditor"]);
  assert.deepEqual(diagnostics,[]);
  assert.equal(WaffleProjectWindowClient.status().recovery,null);
  // A queued discard or lazy menu action must not act on the copy now in front.
  const writes = [];
  current = session;
  const discard = WaffleProjectWindowClient.discardPending();
  current = {...session, setView:async value => writes.push(value)};
  await assert.rejects(discard, /writer is unavailable/);
  assert.deepEqual(writes, []);
  const owner = {id:project}, moved = [];
  let live = owner, tab = board;
  WaffleNavHost.project = () => live;
  WaffleNavHost.currentId = () => tab;
  const move = menu["butter.windows.move-tab-to-new-window"];
  const need = async () => ({apply:id => moved.push(id)});
  globalThis.WaffleLazy = {need};
  globalThis.WaffleButter = {failure:()=>null};
  require("../../app/shell/project-io-staging/window-commands-ui.js");
  const source = WaffleWindowsUI.liveSource();
  const drag = () => source.run("move-tab-to-new-window", {tab:board});
  const menuWait = move(), dragWait = drag();
  live = {...owner};
  await menuWait;
  await assert.rejects(dragWait, /project changed/);
  live = owner;
  const tabWait = move();
  tab = library;
  await tabWait;
  assert.deepEqual(moved, []);
  await move();
  await drag();
  assert.deepEqual(moved, Array(2).fill("butter.windows.move-tab-to-new-window"));
  globalThis.WaffleLazy = lazy;
  console.log("Window workspaces preserve tab ownership, recover removed documents, refresh after writer replacement, and publish the writer's edits only");
});
