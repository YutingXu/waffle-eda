"use strict";
// The WebView2 (Windows) branch of native/bridge.js: chrome.webview carries requests,
// host messages carry replies and commands, and subframes never get WaffleHost.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../bridge.js"), "utf8");
const appSource = name => fs.readFileSync(path.join(__dirname,"../../app",name),"utf8");

function load({top = true, mac = false, gtk = false, launch = false, workspace = false, input = false, mcpServerPath = null, flags = {}} = {}) {
  const calls = [], events = [], listeners = [], sharedListeners = [], releasedBuffers = [];
  const webview = {
    postMessage(s) { calls.push(JSON.parse(s)); },
    addEventListener(type, fn) { if (type === "message") listeners.push(fn); else if (type === "sharedbufferreceived") sharedListeners.push(fn); },
    releaseBuffer(buf) { releasedBuffers.push(buf); }
  };
  const windowEvents = new EventTarget(), document = new EventTarget();
  document.hasFocus = () => true;
  if (input) document.documentElement = {dataset:{waffleNativeTitlebar:"macos"}};
  const native = mac || gtk ? {webkit:{messageHandlers:{atriumHost:webview}}} : {chrome:{webview}};
  const window = {...native, dispatchEvent(e) { events.push(e); },
    addEventListener: windowEvents.addEventListener.bind(windowEvents), removeEventListener: windowEvents.removeEventListener.bind(windowEvents)};
  window.top = top ? window : {};
  Object.assign(window, flags);
  if (mcpServerPath !== null) window.__waffleMcpServerPath = mcpServerPath;
  const CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  const context = {window, document, innerWidth:800, innerHeight:600, AbortController, DOMException, File, atob, btoa,
    Uint8Array, TextEncoder, TextDecoder, CustomEvent};
  if (gtk) context.__waffleTopFramePost = text => webview.postMessage(text);
  let notify, dialog = false;
  const frames = [], timers = [];
  if (launch) {
    window.__waffleLaunchSettle = true;
    window.__waffleWorkspaceLaunch = workspace;
    window.document = document;
    document.readyState = "loading";
    document.querySelector = selector => selector === "dialog[open]" && dialog;
    context.MutationObserver = class {
      constructor(handler) { notify = handler; }
      observe() {}
      disconnect() { notify = null; }
    };
    context.requestAnimationFrame = callback => frames.push(callback);
    context.setTimeout = (callback, delay) => timers.push({callback, delay});
  }
  vm.runInNewContext(source, context);
  const host = message => mac || gtk ? window.__waffleReceive(message.id,message.result,message.error) : listeners.forEach(fn => fn({data:message}));
  const sharedBuffer = (buffer, additionalData) => sharedListeners.forEach(fn => fn({getBuffer: () => buffer, additionalData}));
  return {window, windowEvents, calls, events, host, sharedBuffer, releasedBuffers, listeners, context, frames, timers,
    openDialog() { dialog = true; notify?.(); }};
}

async function performanceBoundaries() {
  for (const options of [{mac:true, input:true}, {gtk:true}, {}]) {
    const {window, context, calls, host} = load(options), rows = [];
    context.WaffleDiagnostics = {performance:{begin(...tokens) {
      return {end(...status) {rows.push([...tokens,...status]);}};
    }}};
    context.WaffleHost = window.WaffleHost;
    vm.runInNewContext(appSource("shell/project-io-staging/io-browser.js"), context);
    const reply = (result, error) => host({id:calls.at(-1).id, result, error});
    const support = context.WaffleHost.supportDiagnostics();
    reply({platform:"macos"}); await support;
    if (options.input) {
      const input = context.WaffleHost.inputDiagnostics("read");
      reply({rows:[]}); await input;
    }
    const status = context.WaffleHost.folderStatus({grant:"synthetic"});
    reply({}); await status;
    const saveReport = context.WaffleIO.exportFile("synthetic.json", "private report", {diagnostics:true});
    reply(true); assert.equal(await saveReport,true);
    assert.deepEqual(rows,[],"diagnostic and status requests cannot create more samples");
    const pickerCancels = [
      ["folderPickAsset", {grant:"synthetic", ownerId:"sheet", mediaTypes:["image/png"]}],
      ["nativeMemberExportCopy", {grant:"synthetic", name:"Copy.wsch", data:"YQ=="}],
      ["installProjectArchive", {manifest:"Copy.waffle", version:"2.0", files:[]}],
      ["folderResolve", {grant:"synthetic"}],
    ];
    for (const [action,payload] of pickerCancels) {
      const selection = context.WaffleHost[action](payload);
      assert.equal(calls.at(-1).action,action);
      reply(false);
      assert.equal(await selection,false,action+" preserves the host reply");
      assert.deepEqual(rows.pop(),["native","request","cancelled"],action+" records the user's cancellation");
    }
    for (const [result,error] of [[true,undefined],[false,undefined],[null,"private failure"]]) {
      const publishing = context.WaffleIO.exportFile("synthetic.zip","private design",{manufacturing:true});
      assert.deepEqual(Object.keys(calls.at(-1)).sort(),["action","id","name","text"]);
      assert.equal(calls.at(-1).action,"export");
      reply(result,error);
      if (error) await assert.rejects(publishing,/private failure/);
      else assert.equal(await publishing,result);
    }
    assert.deepEqual(rows,[
      ["native","request","completed"],["manufacturing","publish","durable"],
      ["native","request","cancelled"],["manufacturing","publish","cancelled"],
      ["native","request","failed"],["manufacturing","publish","failed"]
    ]);
  }
}

async function launchSettle() {
  const gtk = load({gtk:true, launch:true});
  assert.deepEqual(gtk.calls, [], "GTK stays transparent during page load");
  gtk.context.document.readyState = "interactive";
  gtk.openDialog();
  gtk.frames.shift()();
  assert.deepEqual(gtk.calls, [], "Welcome paints before GTK is asked to reveal");
  gtk.frames.shift()();
  gtk.timers.find(timer => timer.delay === 100).callback();
  assert.deepEqual(gtk.calls, [{action:"launchReady"}], "the frame and timer paths only reveal once");

  const windows = load({launch:true});
  windows.context.document.readyState = "complete";
  windows.context.WafflePref = {get: () => "never"};
  let restore;
  let starter = true, preparations = 0;
  windows.context.WaffleNavHost = {isStarter: () => starter, prepareLaunch: () => ++preparations};
  windows.context.WaffleAutosave = {boot: () => new Promise(resolve => {
    restore = () => { starter = false; resolve(); };
  })};
  windows.timers.shift().callback();
  assert.deepEqual(windows.calls, [], "disabling Welcome still waits for recovery");
  assert.equal(windows.frames.length, 0);
  assert.equal(preparations, 0);
  restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(preparations, 1, "the recovered project prepares Properties before the host reveals");
  windows.timers.find(timer => timer.delay === 100).callback();
  assert.deepEqual(windows.calls, [{action:"launchReady"}], "an occluded WebView2 can reveal without animation frames");

  const detached = load({launch:true, workspace:true});
  detached.window.__waffleOpeningProject = true;
  detached.context.document.readyState = "complete";
  detached.context.WafflePref = {get: () => "never"};
  let finishArrival;
  let displayed = false;
  detached.context.WaffleNavHost = {isStarter: () => !displayed};
  detached.context.WaffleLazy = {need: async () => ({receive: () => new Promise(resolve => {
    finishArrival = () => { displayed = true; resolve(); };
  })})};
  const arrival = detached.window.__waffleWorkspaceEvent({type:"arrival"});
  await new Promise(resolve => setImmediate(resolve));
  detached.openDialog();
  assert.deepEqual(detached.calls, []);
  assert.equal(detached.timers.length, 0, "a detached window does not use the ordinary reveal timer");
  assert.equal(detached.window.__waffleOpeningProject, true);
  finishArrival();
  await arrival;
  assert.equal(detached.window.__waffleOpeningProject, false);
  detached.frames.shift()();
  detached.frames.shift()();
  assert.deepEqual(detached.calls, [{action:"launchReady"}], "a detached window reveals after its own document loads");

  const missing = load({gtk:true, launch:true, workspace:true});
  missing.window.__waffleOpeningProject = true;
  missing.context.WaffleNavHost = {isStarter: () => true};
  await missing.window.__waffleWorkspaceEvent({type:"arrival"});
  assert.deepEqual(missing.calls, [{action:"workspaceLaunchFailed"}], "an unavailable detached project requests a native failure dialog");
}

async function currentFolderActions(mac) {
  const {window, calls, host} = load({mac}), H = window.WaffleHost;
  const reply = result => host({id:calls.at(-1).id, result});
  assert.equal(H.canRevealProject,false);
  assert.equal(await H.revealProject(),false);
  await assert.rejects(H.collabLocks(),{name:"AbortError"});
  assert.equal(calls.length,0,"transient and foreign views have no folder actions");
  const adopt = H.folderAdopt({grant:"file-backed"});
  reply(true); await adopt;
  assert.equal(H.canRevealProject,mac);
  if (mac) {
    const reveal = H.revealProject();
    assert.deepEqual([calls.at(-1).action,calls.at(-1).grant],["revealProject","file-backed"]);
    reply(true); await reveal;
  }
  const status = H.gitQuery("lfsStatus");
  assert.deepEqual([calls.at(-1).op,calls.at(-1).token],["lfsStatus","file-backed"]);
  reply({git:true}); await status;
  const write = H.collabLockWrite("file-backed","d-sheet",{doc:"sheet"},"create");
  const earlier = calls.at(-1);
  assert.equal(earlier.grant,"file-backed");
  const close = H.folderClose({grant:"file-backed"});
  reply(true); await close;
  host({id:earlier.id,result:{written:true}});
  await assert.rejects(write,{name:"AbortError"});
  assert.equal(H.canRevealProject,false);
  const cancelled = H.folderAdopt({grant:"cancelled"});
  const pending = calls.at(-1);
  const closing = H.folderClose({grant:"cancelled"});
  reply(true); await closing;
  host({id:pending.id,result:true});
  assert.equal(await cancelled,false);
  assert.equal(H.folderGitGrant,null);
  await assert.rejects(H.collabLockRemove("file-backed","d-sheet"),{name:"AbortError"});
}

// Hold the native acknowledgement and the first image-tool load independently. The
// same real bridge handles delayed host messages and the final single-use placement.
async function notebookDrops() {
  const {window, windowEvents, calls, host, context} = load();
  vm.runInNewContext(appSource("shell/prefs-theme-i18n/labs.js"),context);
  const sheets = [{kind:"schematic", id:"cover"}, {kind:"schematic", id:"gallery"}], session = {grant:"folder"};
  let doc = sheets[0], currentSession = session, inputLoads = 0, imageLoads = 0, resumeLoad;
  const events = new EventTarget(), placed = [];
  const editor = context.WaffleNavHost = {doc:()=>doc, folderProject:()=>currentSession,
    on(type, fn) { events.addEventListener(type, fn); return () => events.removeEventListener(type, fn); }, info:assert.fail};
  context.WaffleNotebookImageDrop = {capture() {
    const first = doc, folder = currentSession, stop = new AbortController();
    const current = () => !stop.signal.aborted && first === doc && folder === currentSession;
    const offDoc = editor.on("document", () => { if (!current()) stop.abort(); });
    const offProject = editor.on("replace", () => stop.abort());
    return {doc:first, session:folder, signal:stop.signal, current, close() { offDoc(); offProject(); }};
  }};
  const ui = {dropCaptured(grant, token, x, y, {signal}) { placed.push({grant, token, x, y, signal}); }};
  context.WaffleLazy = {need(name) {
    if (name === "WaffleNotebookNativeInput") {
      inputLoads++; vm.runInNewContext(appSource("packages/notebook-authoring/notebook-native-input.js"),context);
      return Promise.resolve(context.WaffleNotebookNativeInput);
    }
    assert.equal(name,"WaffleNotebookImageUI");
    imageLoads++; return new Promise(resolve => { resumeLoad = () => resolve(ui); });
  }};
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const last = action => calls.findLast(c => c.action === action);
  const reply = (request, result) => host({id:request.id, result});
  const go = n => { doc = sheets[n]; events.dispatchEvent(new Event("document")); };
  function offer(token, target = last("notebookDropTarget")) {
    host({type:"notebookDropOffer", grant:target.grant, ownerId:target.ownerId, epoch:target.epoch, dropToken:token, x:.25, y:.5});
  }
  const adopted = window.WaffleHost.folderAdopt({grant:session.grant});
  reply(last("folderAdopt"), true); await adopted; await tick();
  assert.equal(inputLoads,1);
  const first = last("notebookDropTarget");
  go(1); go(0); offer("delayed", first);
  assert.equal(last("notebookDropCancel").dropToken, "delayed");
  assert.equal(last("notebookDropAccept"), undefined, "a queued offer cannot bind a sheet after leaving and returning");

  offer("reading"); const inspection = last("notebookDropAccept");
  go(1); go(0); reply(inspection, true); await tick();
  assert.equal(imageLoads, 0, "a cancelled inspection cannot begin a lazy tool load");
  offer("loading"); reply(last("notebookDropAccept"), true); await tick();
  assert.equal(imageLoads, 1);
  go(1); go(0); resumeLoad(); await tick();
  assert.equal(placed.length, 0, "returning to the same sheet while the tool loads cannot revive a drop");
  offer("unfocused"); reply(last("notebookDropAccept"), true); await tick();
  windowEvents.dispatchEvent(new Event("blur")); resumeLoad(); await tick();
  assert.equal(placed.length, 0, "leaving the editor window revokes a classified offer");

  offer("old"); const earlier = last("notebookDropAccept");
  offer("new"); const fresh = last("notebookDropAccept");
  host({type:"notebookDropCancelled", grant:session.grant, dropToken:"old"});
  reply(earlier, false); reply(fresh, true); await tick(); resumeLoad(); await tick();
  assert.deepEqual(placed.map(({grant, token, x, y}) => [grant, token, x, y]), [["folder","new",200,300]],
    "a later gesture lands once at its own point despite a late revocation of an earlier one");
  offer("navigating"); const leaving = last("notebookDropAccept");
  windowEvents.dispatchEvent(new Event("pagehide")); reply(leaving, true); await tick();
  assert.equal(last("notebookDropTarget").ownerId, null, "a hidden or navigating page withdraws its receiving sheet");
  windowEvents.dispatchEvent(new Event("pageshow"));
  assert.equal(last("notebookDropTarget").ownerId, "cover");
  offer("closing"); const closing = last("notebookDropAccept");
  currentSession = {grant:"replacement"}; events.dispatchEvent(new Event("replace")); reply(closing, true); await tick();
  assert.equal(last("notebookDropTarget").ownerId, null);
  assert.equal(placed.length, 1, "a replacement project with the same sheet ID cannot consume the old grant");
}

async function typedDrops() {
  const {window, calls, host, context} = load();
  const {document}=context, canvas={}, events=new EventTarget();
  const item={id:"table",widget:{type:"table",state:"initial"}}, doc={id:"sheet",kind:"schematic"}, project={};
  let edits=0, target=canvas, hit=item;
  window.innerWidth=800; window.innerHeight=600;
  document.elementFromPoint=()=>target;
  document.querySelector=()=>null;
  context.WafflePrefs={get:key=>key==="butter.drop",on:()=>()=>{}};
  context.WaffleNavHost={canvas:()=>canvas,doc:()=>doc,project:()=>project,revision:()=>0,folderProject:()=>null,
    hit:()=>({doc,item:hit,point:[1,2]}),on(type,fn){events.addEventListener(type,fn);return ()=>events.removeEventListener(type,fn);},
    info:assert.fail,edit(change){change();edits++;return true;}};
  let dropUIRegistered=false;
  context.WaffleLazy={
    register(name, spec) {
      assert.equal(name,"WaffleDropUI");
      assert.deepEqual([...spec.scripts],["packages/editor-tools/drop-ui.js"]);
      dropUIRegistered=true;
    },
    async need(name) {
      if (name==="WaffleDropUI") {
        assert.ok(dropUIRegistered);
        return {install(){}};
      }
      assert.equal(name,"WaffleDropEditor");
      return context.WaffleDropEditor;
    }
  };
  context.WaffleDropData={table(_item,bytes){return {state:new TextDecoder().decode(bytes)};}};
  for (const name of ["kernel/trace/kernel-host.js","kernel/records/revision-record.js","kernel/runtime/project-session.js","translator-table.js","shell/project-io-staging/translator-registry.js","shell/project-io-staging/drop-receiver.js","packages/editor-tools/drop-editor.js"]) vm.runInNewContext(appSource(name),context);
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const last=action=>calls.findLast(row=>row.action===action);
  function offer(token) {
    host({type:"butterDropOffer",token,x:.25,y:.5,file:{name:"drop.csv",mime:"text/csv",size:3}});
  }
  target={};
  offer("toolbar");await tick();
  assert.equal(last("butterDropTake"),undefined);
  assert.deepEqual(last("butterDropFinish"),{action:"butterDropFinish",token:"toolbar",handled:false});
  target=canvas;hit=null;
  offer("blank-sheet");await tick();
  assert.equal(last("butterDropTake"),undefined);
  hit=item;
  offer("cancelled");await tick();
  const pending=last("butterDropTake");
  assert.equal(pending.token,"cancelled");
  const escape=new Event("keydown");Object.defineProperty(escape,"key",{value:"Escape"});
  document.dispatchEvent(escape);
  assert.deepEqual(last("butterDropCancel"),{action:"butterDropCancel",token:"cancelled"});
  host({id:pending.id,result:{name:"drop.csv",mime:"text/csv",data:"YSxi"}});
  await tick();
  assert.equal(edits,0);
  offer("applied");await tick();
  const take=last("butterDropTake");
  assert.equal(take.token,"applied");
  host({id:take.id,result:{name:"drop.csv",mime:"text/csv",data:"YSxi"}});
  await tick();
  assert.equal(edits,1);
  assert.equal(item.widget.state,"a,b");
  assert.deepEqual(last("butterDropFinish"),{action:"butterDropFinish",token:"applied",handled:true});

  // Dropping a PDF onto the Datasheet Reader panel (.panel-datasheet) must work on native hosts.
  let readerOpened = null, hoverEvents = [], unsupportedEvents = [];
  context.WafflePrefs={get:key=>key==="butter.drop" || key==="butter.datasheets",on:()=>()=>{}};
  context.WaffleDropUI={
    track(){return ()=>true;},
    settle(){},
    nativeHover(phase,x,y,files){hoverEvents.push({phase,x,y,files});},
    unsupported(files){unsupportedEvents.push({files});},
    summary(info){unsupportedEvents.push(info);}
  };
  const realNeed = context.WaffleLazy.need;
  context.WaffleLazy.need = async name => {
    if (name === "WaffleDatasheets") return {async referenceBytes({name}){return {id:"ds-1", name};}};
    if (name === "WaffleDatasheetReader") return {async show(id, page){readerOpened = {id, page};}};
    if (name === "WaffleDropUI") return context.WaffleDropUI;
    return realNeed(name);
  };
  target = {closest: sel => sel === ".panel-datasheet" ? {} : null};
  host({type:"butterDropOffer",token:"pdf-reader",x:.8,y:.4,file:{name:"LMV321.pdf",mime:"application/pdf",size:12}});
  await tick();
  const pdfTake = last("butterDropTake");
  assert.equal(pdfTake.token, "pdf-reader");
  host({id:pdfTake.id, result:{name:"LMV321.pdf", mime:"application/pdf", data:Buffer.from("%PDF-1.7\nabc").toString("base64")}});
  await tick();
  assert.deepEqual(readerOpened, {id:"ds-1", page:1});
  assert.deepEqual(last("butterDropFinish"), {action:"butterDropFinish", token:"pdf-reader", handled:true});

  // Dropping an image onto Logo Creator (.logo-stage) and Gerber onto Gerber Viewer (.gv-stage) works natively.
  let logoFile = null, gerberFiles = null;
  const logoStage = {__waffleReceiveFile: f => { logoFile = f; }};
  target = {closest: sel => sel === ".logo-stage" ? logoStage : null};
  host({type:"butterDropOffer",token:"logo-img",x:.5,y:.5,file:{name:"mark.png",mime:"image/png",size:4}});
  await tick();
  host({id:last("butterDropTake").id, result:{name:"mark.png", mime:"image/png", data:Buffer.from([137,80,78,71]).toString("base64")}});
  await tick();
  assert.equal(logoFile?.name, "mark.png");
  const gerberStage = {__waffleReceiveFiles: list => { gerberFiles = list; }};
  target = {closest: sel => sel === ".gv-stage" ? gerberStage : null};
  host({type:"butterDropOffer",token:"gerber-top",x:.5,y:.5,file:{name:"top.gtl",mime:"application/octet-stream",size:4}});
  await tick();
  host({id:last("butterDropTake").id, result:{name:"top.gtl", mime:"application/octet-stream", data:Buffer.from("G04*").toString("base64")}});
  await tick();
  assert.equal(gerberFiles?.[0]?.name, "top.gtl");

  // Native drag hover and unsupported drop notifications reach WaffleDropUI.
  host({type:"butterDropHover", phase:"over", x:.5, y:.5, files:[{name:"slides.pptx", mime:"", directory:false}]});
  host({type:"butterDropUnsupported", files:["slides.pptx"], accepted:0});
  assert.equal(hoverEvents.length, 1);
  assert.equal(hoverEvents[0].files[0].name, "slides.pptx");
  assert.equal(unsupportedEvents.length, 1);
  assert.deepEqual(unsupportedEvents[0].files, ["slides.pptx"]);
}

// Install Update (app/shell/workbench/update-check.js): only a host that sets __waffleUpdateInstall offers it;
// a version started by the updater reports updateReady only once its editor has started.
async function updateBridge() {
  for (const options of [{}, {gtk:true}, {mac:true}]) {
    const plain = load(options).window.WaffleHost;
    assert.equal(plain.capabilities.installUpdate, undefined, "no install capability by default");
    assert.equal(plain.readUpdateFile, undefined);
    assert.equal(plain.installUpdate, undefined);
  }
  const {window, calls, host} = load({flags:{__waffleUpdateInstall:true}});
  const api = window.WaffleHost;
  assert.equal(api.capabilities.installUpdate, true);
  assert.equal(api.capabilities.toolWindows, true);
  const asked = api.updateCapability("0.9.0");
  assert.equal(calls.at(-1).action, "updateCapability");
  assert.equal(calls.at(-1).version, "0.9.0", "the host is asked about the offered version");
  host({id:calls.at(-1).id, result:{canInstall:true, platform:"windows", reason:null}, error:null});
  assert.equal((await asked).canInstall, true);
  const url = "https://github.com/o/r/releases/latest/download/waffle-release.json";
  const reading = api.readUpdateFile(url, 3);
  assert.deepEqual({...calls.at(-1), id:0}, {id:0, action:"readUpdateFile", url, limit:3});
  host({id:calls.at(-1).id, result:{status:200, data:"AQID"}});
  assert.deepEqual({...await reading}, {status:200, ok:true, bytes:new Uint8Array([1, 2, 3])});
  const oversize = api.readUpdateFile(url, 2);
  host({id:calls.at(-1).id, result:{status:200}});
  assert.equal((await oversize).bytes, null, "a refused body stays distinct from an empty file");
  const installing = api.installUpdate({manifest:new TextEncoder().encode("{}"), signature:"c2ln", data:new Uint8Array([1, 2, 3])});
  assert.deepEqual({...calls.at(-1), id:0}, {id:0, action:"installUpdate", manifest:"e30=", signature:"c2ln", data:"AQID"});
  host({id:calls.at(-1).id, result:{outcome:"cancelled"}, error:null});
  assert.deepEqual(await installing, {outcome:"cancelled"});
  const refused = api.installUpdate({manifest:new Uint8Array(1), signature:"", data:new Uint8Array(1)});
  host({id:calls.at(-1).id, result:null, error:"The release manifest's signature is not valid, so nothing was installed."});
  await assert.rejects(refused, /signature is not valid/);

  const settle = () => new Promise(resolve => setImmediate(resolve));
  // workbench: the page's prepareWorkbench; startPage: the launch shows the start page, so prepareLaunch never runs.
  const started = async ({prepareLaunch = () => {}, workbench = async () => {}, startPage = false, flags = {__waffleUpdateReady:true}} = {}) => {
    const w = load({launch:true, flags});
    w.context.document.readyState = "complete";
    if (startPage) w.context.document.querySelector = selector => selector === "dialog[open]" ? {matches: s => s === ".sp-dialog.sp-launch"} : null;
    let launches = 0;
    w.context.WaffleNavHost = {isStarter: () => startPage, isDirty: () => false, prepareWorkbench: workbench,
      prepareLaunch: () => { launches++; return prepareLaunch(); }};
    w.timers.shift().callback();
    await settle();
    w.timers.find(timer => timer.delay === 100).callback();
    await settle();
    return {calls: w.calls, launches};
  };
  const ready = [{action:"launchReady"}, {action:"updateReady"}], revealed = [{action:"launchReady"}];
  assert.deepEqual((await started()).calls, ready, "a started workbench reports ready");
  assert.deepEqual((await started({prepareLaunch: () => Promise.reject(Error("Properties failed"))})).calls, revealed,
    "a launch whose preparation failed is revealed but never reported ready");
  assert.deepEqual((await started({prepareLaunch: () => { throw Error("Properties failed"); }})).calls, revealed);
  assert.deepEqual((await started({workbench: async () => { throw Error("workbench failed"); }})).calls, revealed,
    "a workbench that fails to load is never reported ready");
  const home = await started({startPage: true});
  assert.equal(home.launches, 0, "the start page does not prepare a project launch");
  assert.deepEqual(home.calls, ready, "the start page reports ready once the workbench has loaded");
  assert.deepEqual((await started({startPage: true, workbench: async () => { throw Error("workbench failed"); }})).calls, revealed,
    "on the start page too, a workbench that fails to load is never reported ready");
  let finishLoading;
  const pending = await started({startPage: true, workbench: () => new Promise(resolve => { finishLoading = resolve; })});
  assert.deepEqual(pending.calls, revealed, "ready waits for the workbench, not for the start page");
  finishLoading();
  await settle();
  assert.deepEqual(pending.calls, ready);
  assert.deepEqual((await started({flags: {}})).calls, revealed, "an ordinary launch never reports updateReady");

  const slow = load({launch:true, flags:{__waffleUpdateReady:true}}), ordinary = load({launch:true});
  for (const w of [slow, ordinary]) {
    w.context.document.readyState = "interactive";
    for (let i = 0; i < 200 && w.timers.length; i++) w.timers.shift().callback();
  }
  assert.equal(ordinary.timers.length, 0, "an ordinary launch stops looking after about two seconds");
  assert.equal(slow.timers.length, 1, "a version started by the updater keeps looking");
  assert.equal(slow.timers[0].delay, 250, "more slowly");
  slow.context.WaffleNavHost = {isStarter: () => false, isDirty: () => false, prepareWorkbench: async () => {}};
  slow.timers.shift().callback();
  slow.timers.find(timer => timer.delay === 100).callback();
  await settle();
  assert.deepEqual(slow.calls, ready, "a slow healthy start still reports ready");
  // ... but not forever: after about two minutes it stops, and says so.
  const stuck = load({launch:true, flags:{__waffleUpdateReady:true}}), said = [];
  stuck.context.document.readyState = "interactive";
  stuck.context.WaffleNavHost = {info: message => said.push(message)};
  let ticks = 0;
  for (; ticks < 1000 && stuck.timers.length; ticks++) stuck.timers.shift().callback();
  assert.ok(ticks > 600 && ticks < 610 && stuck.timers.length === 0, "an updated launch that never settles stops looking: " + ticks);
  assert.deepEqual(said, ["Waffle didn't finish starting after the update."]);
}

async function sharedBufferReads() {
  const {window, calls, host, sharedBuffer, releasedBuffers} = load();
  const api = window.WaffleHost;

  // 1. Buffer arrives BEFORE JSON metadata reply (normal WebView2 order).
  const req1 = api.folderRead({grant:"g1", lease:"l1", paths:["A.waffle", "Board.wpcb"]});
  const id1 = calls.at(-1).id;
  const raw1 = new Uint8Array([10, 20, 30, 40, 50]).buffer;
  sharedBuffer(raw1, {type:"folderReadBuffer", id:id1, index:0});
  assert.equal(releasedBuffers.length, 1, "shared buffer is released immediately after copying");
  assert.equal(releasedBuffers[0], raw1);
  host({id:id1, result:{files:[
    {path:"A.waffle", data:"e30=", sha256:"a".repeat(64), length:2},
    {path:"Board.wpcb", sha256:"b".repeat(64), length:5, __sharedBuffer:0}
  ]}, error:null});
  const res1 = await req1;
  assert.equal(res1.files[0].data, "e30=");
  assert.equal(res1.files[1].__sharedBuffer, undefined);
  assert.deepEqual([...res1.files[1].bytes], [10, 20, 30, 40, 50]);

  // 2. JSON metadata reply arrives BEFORE shared buffer (reverse order).
  const req2 = api.folderRead({grant:"g1", lease:"l1", paths:["B1.wpcb", "B2.wpcb"]});
  const id2 = calls.at(-1).id;
  let settled2 = false;
  req2.then(() => { settled2 = true; });
  host({id:id2, result:{files:[
    {path:"B1.wpcb", sha256:"c".repeat(64), length:2, __sharedBuffer:0},
    {path:"B2.wpcb", sha256:"d".repeat(64), length:3, __sharedBuffer:1}
  ]}, error:null});
  await new Promise(r => setImmediate(r));
  assert.equal(settled2, false, "reply waits until all expected shared buffers arrive");
  const raw2b = new Uint8Array([7, 8, 9]).buffer;
  const raw2a = new Uint8Array([1, 2]).buffer;
  sharedBuffer(raw2b, {type:"folderReadBuffer", id:id2, index:1});
  await new Promise(r => setImmediate(r));
  assert.equal(settled2, false, "reply waits for remaining shared buffer");
  sharedBuffer(raw2a, {type:"folderReadBuffer", id:id2, index:0});
  const res2 = await req2;
  assert.deepEqual([...res2.files[0].bytes], [1, 2]);
  assert.deepEqual([...res2.files[1].bytes], [7, 8, 9]);
  assert.equal(releasedBuffers.length, 3, "every shared buffer is released");

  // 3. Error reply cleans up any stray state, and a late shared buffer arriving AFTER error
  // is released immediately without allocating or retaining an orphaned entry.
  const req3 = api.folderRead({grant:"g1", lease:"l1", paths:["Missing.wpcb"]});
  const id3 = calls.at(-1).id;
  host({id:id3, result:null, error:"The project file is missing."});
  await assert.rejects(req3, /missing/);
  const lateAfterError = { get byteLength() { throw Error("orphaned buffer must not be copied"); } };
  sharedBuffer(lateAfterError, {type:"folderReadBuffer", id:id3, index:0});
  assert.equal(releasedBuffers.length, 4, "late buffer after error is released immediately without copying");
  assert.equal(releasedBuffers[3], lateAfterError);
  // Stray buffer for an unknown request ID is also ignored and released; null buffer is tolerated safely.
  const stray = { get byteLength() { throw Error("stray buffer must not be copied"); } };
  sharedBuffer(stray, {type:"folderReadBuffer", id:999999, index:0});
  assert.equal(releasedBuffers.length, 5, "stray buffer for unknown id is released without copying");
  sharedBuffer(null, {type:"folderReadBuffer", id:999999, index:0});
  assert.equal(releasedBuffers.length, 5, "null shared buffer does not invoke releaseBuffer");

  // 4. A buffer that cannot be taken ends its read with an error, before or after the reply, and nothing waits for it.
  const tooLarge = {get byteLength() { throw RangeError("Array buffer allocation failed"); }};
  for (const buffer of [null, tooLarge]) for (const first of ["buffer", "reply"]) {
    const read = api.folderRead({grant:"g1", lease:"l1", paths:["Large.wpcb"]}), id = calls.at(-1).id;
    const send = {buffer: () => sharedBuffer(buffer, {type:"folderReadBuffer", id, index:0}),
      reply: () => host({id, result:{files:[{path:"Large.wpcb", sha256:"e".repeat(64), length:9, __sharedBuffer:0}]}, error:null})};
    send[first](); send[first === "buffer" ? "reply" : "buffer"]();
    await assert.rejects(Promise.race([read, new Promise(r => setTimeout(r, 200))]), /could not be read/);
  }
  assert.equal(releasedBuffers.length, 7);
}

async function main() {
  await launchSettle();
  await updateBridge();
  await sharedBufferReads();
  await currentFolderActions(false);
  await currentFolderActions(true);
  await typedDrops();
  const framed = load({top: false});
  assert.equal(framed.window.WaffleHost, undefined, "a subframe gets no bridge");
  assert.equal(framed.listeners.length, 0);

  const {window, calls, events, host, context} = load();
  const api = window.WaffleHost;
  assert.ok(api, "the top-level document gets WaffleHost");
  const listed = api.refreshRecentFiles();
  assert.equal(calls.at(-1).action, "recentFiles");
  host({id: calls.at(-1).id, result: [{name: "A.waffle", path: "C:\\design\\A.waffle", openedAt: 1}], error: null});
  assert.equal((await listed)[0].path, "C:\\design\\A.waffle");

  const failing = api.folderCommit({grant:"current",plan:[{path:"A.wsch",data:"e30="}]});
  assert.equal(calls.at(-1).action,"folderCommit");
  assert.equal(calls.at(-1).grant,"current");
  host({id: calls.at(-1).id, result: null, error: "The project file changed on disk."});
  await assert.rejects(failing, /changed on disk/);

  // folderOpenChild: returns child selection on success, propagates structured error.code on refusal.
  const childOk = api.folderOpenChild({grant:"parent-grant", path:"Card/Card.waffle", projectId:"c1"});
  assert.equal(calls.at(-1).action, "folderOpenChild");
  assert.equal(calls.at(-1).grant, "parent-grant");
  assert.equal(calls.at(-1).path, "Card/Card.waffle");
  assert.equal(calls.at(-1).projectId, "c1");
  host({id: calls.at(-1).id, result: {grant:"child-grant", manifest:"Card.waffle", name:"Card", draftScope:"abc"}, error: null});
  assert.equal((await childOk).grant, "child-grant");
  const childErr = api.folderOpenChild({grant:"parent-grant", path:"Card/Card.waffle", projectId:"wrong"});
  host({id: calls.at(-1).id, result: {code:"wrong-project"}, error: "The child project has a different identifier than expected."});
  await assert.rejects(childErr, err => err.code === "wrong-project" && /different identifier/.test(err.message));

  // Library reloads accept Windows drive and UNC paths, never relative or device paths.
  for (const ok of ["C:\\libs\\parts.atrlib", "\\\\server\\share\\parts.atrlib", "/libs/parts.atrlib"]) {
    const read = api.readFile(ok);
    assert.equal(calls.at(-1).path, ok);
    host({id: calls.at(-1).id, result: {name: "parts.atrlib", path: ok, text: "{}"}});
    assert.equal((await read).path, ok);
  }
  for (const bad of ["parts.atrlib", "..\\parts.atrlib", "\\\\?\\C:\\x.atrlib", "\\\\.\\pipe\\x", "C:parts.atrlib"])
    await assert.rejects(api.readFile(bad), /library file path/, bad);

  // Host commands: menu actions and the extension kill switch.
  host({command: "open"});
  assert.equal(events.at(-1).type, "atrium-command");
  assert.equal(events.at(-1).detail, "open");
  const before = events.length;
  host({command: "pause-extensions"});
  assert.equal(events.length, before, "pause does not dispatch a page command");
  // Save on the native close prompt: the page's own save, then {action:"saveForClose", saved} for the host.
  const until = async test => { for (let n = 0; n < 50 && !test(); n++) await new Promise(r => setTimeout(r, 0)); };
  let dirty = true, saveResult = true;
  context.WaffleNavHost = {saveProject: async () => { if (saveResult) dirty = false; return saveResult; }, isDirty: () => dirty};
  host({command: "save-for-close"});
  await until(() => calls.at(-1).action === "saveForClose");
  assert.deepEqual(calls.at(-1), {action: "saveForClose", saved: true}, "a finished save reports saved");
  assert.equal(events.at(-1).detail, "open", "save-for-close is not a page command");
  dirty = true; saveResult = false;
  const count = calls.length;
  host({command: "save-for-close"});
  await until(() => calls.length > count);
  assert.deepEqual(calls.at(-1), {action: "saveForClose", saved: false}, "a cancelled save dialog reports not saved");
  context.WaffleNavHost.saveProject = async () => true;
  assert.equal(await window.__waffleSaveForClose(), false, "a save that leaves edits unsaved is not saved");
  assert.equal(calls.length, count + 1, "without report nothing is posted");
  delete context.WaffleNavHost;
  assert.equal(await window.__waffleSaveForClose(), false, "no editor, nothing saved");
  host("not an object"); host(null); host({id: 99999, result: 1});
  assert.equal(load().window.WaffleHost.mcpServerPath, undefined);
  assert.equal(load({mcpServerPath: "C:\\Waffle\\mcp\\server.py"}).window.WaffleHost.mcpServerPath, "C:\\Waffle\\mcp\\server.py");
  assert.equal(load({top: false, mcpServerPath: "C:\\Waffle\\mcp\\server.py"}).window.WaffleHost, undefined);
  // WebView2 agentEvent routing through chrome.webview messages
  const agentEvents = [];
  const offAgent = api.onAgentEvent(ev => agentEvents.push(ev));
  host({type: "agentEvent", event: {type: "mcp_request", turnId: "t1", requestId: "t1:1", message: {jsonrpc: "2.0", id: 1, method: "initialize"}}});
  assert.equal(agentEvents.length, 1);
  assert.equal(agentEvents[0].requestId, "t1:1");
  offAgent();
  host({type: "agentEvent", event: {type: "exit", turnId: "t1", code: 0}});
  assert.equal(agentEvents.length, 1, "unsubscribed listener stops receiving agentEvent");
  // Library folders are the same calls on every host. Opening links in the system browser stays off under WebView2.
  for (const [name, args, fields] of [["chooseLibraryFolder", ["write"], {purpose: "write"}], ["personalLibraryFolder", [true], {create: true}],
      ["libraryFolderList", ["g"], {grant: "g"}], ["libraryFolderRead", ["g", ["a.kicad_sym"]], {grant: "g", paths: ["a.kicad_sym"]}],
      ["libraryFolderWrite", ["g", "components/a.json", "{}"], {grant: "g", path: "components/a.json", text: "{}"}], ["forgetLibraryFolder", ["g"], {grant: "g"}]]) {
    const answer = api[name](...args), {id, ...message} = calls.at(-1);
    assert.deepEqual(message, {action: name, ...fields});
    host({id, result: "answer"});
    assert.equal(await answer, "answer", name);
  }
  assert.ok(!("openURL" in api) && !("openKiCadLicence" in api));
  await notebookDrops();
  await performanceBoundaries();
  console.log("Passed GTK/WebView2 launch and WebView2 bridge, including ownership of delayed native drops.");
}
require("../../tests/support/async-suite.cjs")(main);
