"use strict";
// Exercise the real editor entry points with the real session/codec and an in-memory native host.
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs");
const {createHash} = require("node:crypto");
const {Worker} = require("node:worker_threads");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const hash = b => createHash("sha256").update(b).digest("hex");
const td = new TextDecoder(), te = new TextEncoder();

require("../support/async-suite.cjs")(async () => {
  const {document,window} = await setup({demo:false,coldScripts:["packages/connectivity/connectivity.js","packages/pcb-editing/pcb-draw.js"]});
  await WaffleLazy.need(["WaffleFormat2Closure","WaffleAI"]);
  const C = WaffleFormat2, M = WaffleFormat2Model, H = WaffleNavHost;
  const native = WaffleHost, writes = [], reads = [], acknowledgements = [], readGroups = [], closed = [];
  let leases = 0, refuseBatch = false, cancelWrite = false, lastPlan, rejectTableProof=false;
  const sentPlans=[], benchTables=process.argv.includes("--benchmark-table-save");
  const paths = new Map(), manifest = "Folder.waffle", entry = {grant:"root",manifest,name:"Folder"};
  const owner = {formatVersion:"2.0",kind:"project",name:"Folder",id:"abc",entryDocument:"sheet"};
  const r = (id,name,kind) => ({kind:"document",id,docKind:kind,name,path:name+(kind==="pcb"?".wpcb":".wsch")});
  const sheet = r("sheet","One","schematic"), board = r("board","Two","pcb");
  paths.set(manifest,C.serialize(C.create(owner,[sheet,board])));
  for (const ref of [sheet,board]) {
    paths.set(ref.path,C.serialize(M.createDocument({...Waffle.sheet(ref.docKind,ref.name),id:ref.id,
      items:[{kind:"netlabel",id:"name-"+ref.id,x:1.27,y:2.54,text:"Design"},...(ref.docKind==="pcb" ? [
        {kind:"track",id:"track-a",layer:"Top",width:.2,net:"N",points:[[0,0],[1,0]]},
        {kind:"track",id:"track-b",layer:"Top",width:.2,net:"N",points:[[5,0],[6,0]]},
        {kind:"graphic",id:"left-behind",layer:"Mechanical",width:.1,points:[[1,0],[4,0]],dimension:{type:"aligned",offset:2,
          refs:[{id:"track-a",vertex:1,at:[1,0]},{id:"track-b",vertex:0,at:[4,0]}]}}
      ] : [])]})));
  }
  const workerPool = globalThis.WaffleWorkerPool;
  function startWorker(name) {
    const worker = new Worker(`
      const {workerData,parentPort} = require("node:worker_threads");
      const {dirname, resolve} = require("node:path");
      globalThis.self = globalThis;
      globalThis.importScripts = (...files) => {
        for (const file of files) {
          const installed = require(resolve(dirname(workerData.entry), file));
          if (file === "../vendor/cfb.min.js") globalThis.CFB = installed;
        }
      };
      globalThis.postMessage = (result,transfer) => parentPort.postMessage(result,transfer);
      require(workerData.entry);
      parentPort.on("message",data => globalThis.onmessage({data}));
    `,{eval:true,workerData:{entry:path.join(__dirname,"../../app",name)}});
    const browser = {postMessage(message,...args){
      if(name==="shell/loader-workers/folder-project-worker.js" && message.op==="plan"){
        sentPlans.push(message.changes.map(({id,put,tableCells})=>({id,owners:put.length,cells:tableCells?.length??0})));
        if(rejectTableProof && message.changes.some(change=>change.tableCells?.length)){
          rejectTableProof=false;
          message={...message,changes:message.changes.map(change=>change.tableCells?.length?{...change,tableBase:"stale-proof"}:change)};
        }
      }
      worker.postMessage(message,...args);
    },terminate:()=>worker.terminate()};
    worker.on("message",data => browser.onmessage?.({data}));
    worker.on("error",error => browser.onerror?.(error));
    return browser;
  }
  globalThis.WaffleWorkerPool = {...workerPool,
    script(name) {return name === "shell/loader-workers/folder-project-worker.js" ? startWorker(name) : workerPool.script(name);},
    get(name, ...args) {
      // Run the calculation graph directly in the LinkeDOM harness. Folder saves still use a worker.
      return name === "calculations" ? {run:async task => WaffleCalculationGraph.task(task)} : workerPool.get(name,...args);
    }
  };
  globalThis.Worker = function(){return startWorker("packages/translator-worker/import-worker.js");};
  Object.assign(native,{
    async open() { return [{name:manifest,folderProject:entry}]; },
    finishedOpening(ok) { acknowledgements.push(ok); },
    async folderReadLease() { return {lease:"reader-"+ ++leases}; },
    async folderRead({lease,paths:list}) {
      readGroups.push({lease,paths:list});
      if (refuseBatch && list.length>1) throw Error("Mock native aggregate read byte limit.");
      if (list.some(path=>!paths.has(path))) throw Error("A project member is missing.");
      reads.push(...list);
      return {files:list.map(path=>({path,bytes:paths.get(path),sha256:hash(paths.get(path)),length:paths.get(path).length}))};
    },
    async folderRelease() {}, async folderAdopt() {return true;},
    async folderClose({grant}) {closed.push(grant);}, async folderLocalState(){return {}},
    async folderCommit({plan}) {
      if (cancelWrite) { cancelWrite = false; throw Error("Cancelled write"); }
      lastPlan = plan;
      writes.push(plan.map(r=>r.path));
      const hashes={};
      for (const item of plan) {
        const previous=paths.get(item.path);
        assert.equal(item.expected,previous?hash(previous):null);
        let text=td.decode(previous),out="",at=0;
        for (const {offset,remove,insert} of item.splice.edits) {out+=text.slice(at,offset)+insert;at=offset+remove;}
        const bytes=te.encode(out+text.slice(at));
        hashes[item.path]=hash(bytes);paths.set(item.path,bytes);
      }
      return {saved:true,transaction:"txn",hashes};
    }
  });
  async function until(f,message) {
    for(let t=Date.now()+4000;!f();){if(Date.now()>t)assert.fail(message+"; "+document.getElementById("status").textContent);await new Promise(r=>setTimeout(r,10));}
  }
  const initialPower = WafflePower.state();
  WafflePower.host({occluded:true});
  await WaffleLazy.need("WaffleEditorFiles");
  {
    const lazy = WaffleLazy, files = [{name:"board.gbr",arrayBuffer:async()=>new ArrayBuffer(0)}];
    let stale = false, views = 0;
    try {
      for (const cancel of [true,false]) {
        stale = false;
        globalThis.WaffleLazy = {...lazy,async need(name) {
          assert.equal(name,"WaffleGerberViewer");
          stale = cancel;
          return {open(){views++;}};
        }};
        const current = () => { if (stale) throw Object.assign(Error("drop cancelled"),{code:"cancelled"}); };
        assert.equal(await WaffleEditorFiles.open(files,{current},{host:H,info(){}}),!cancel);
      }
      assert.equal(views,1);
    } finally { globalThis.WaffleLazy = lazy; }
  }
  {
    const bytes = paths.get(sheet.path), file = {name:sheet.path,size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer};
    const before = H.project().documents.length, messages = [];
    const added = await WaffleEditorFiles.open([file],{into:true,documentCurrent:()=>false},{host:H,info:m=>messages.push(m)});
    assert.equal(added,false);
    assert.match(messages.join(" "),/project changed/i);
    assert.equal(H.project().documents.length,before);
    document.querySelector("dialog[open]")?.close();
  }
  {
    const ui = await WaffleLazy.need("WaffleNativeMemberUI");
    const component = {id:"lib",name:"Loose component",prefix:"R"};
    const file = new File([C.serialize(M.createLibrary(component))],"Loose.wlib");
    let folder, loads = 0;
    const host = {fileSession:()=>folder,folderProject:()=>folder,project:H.project,info(){}};
    for (const change of ["open","load","none"]) {
      const opened = await ui.open(file,{host,async openFolder({standalone}) {
        const other = {standalone:{...standalone},ensureDocument:()=>assert.fail("read the replacement folder")};
        folder = change === "open" ? other : {standalone,async ensureDocument(id) {
          assert.equal(id,component.id);
          loads++;
          if (change === "load") folder = other;
          return component;
        }};
        return true;
      }});
      assert.equal(opened,change === "none");
      const dialog = [...document.querySelectorAll("dialog[open]")].find(d=>d.textContent.includes(component.name));
      assert.equal(!!dialog,opened);
      dialog?.close();
    }
    assert.equal(loads,2);
  }
  document.querySelector('[data-action="open"]').click();
  await until(()=>acknowledgements.length,"normal File Open acknowledged folder adoption");
  assert.deepEqual(acknowledgements,[true]);
  assert.ok(H.folderProject());
  assert.equal(H.currentId(), sheet.id);
  assert.deepEqual(reads.slice(0,2),[manifest,sheet.path]);
  assert.equal(H.doc().items[0].text,"Design");
  assert.deepEqual([H.doc().items[0].x,H.doc().items[0].y],[1.27,2.54]);
  const session=H.folderProject();
  assert.equal(session.loadedDocument(board.id),undefined,"schematic-first open leaves the PCB unhydrated");
  assert.ok(!WaffleLazy.boardRenderers({documents:[{kind:"pcb",id:board.id}]}).includes("WaffleConnectivity"),
    "a board reference requests no physical solver");
  assert.deepEqual([globalThis.WaffleConnectivity,globalThis.WafflePCBDraw],[undefined,undefined],"a reference-only PCB leaves what a board needs cold");
  {
    const power = WafflePower.state();
    const savedSnapshot = () => session.requireClosure({purpose:"explicit saved verification",saved:true});
    WafflePower.host({occluded:true});
    try {
      const start = readGroups.length;
      const saved = await savedSnapshot();
      const first = readGroups.slice(start);
      const group = first.find(call => call.paths.length>1);
      assert.deepEqual(new Set(group?.paths),new Set([sheet.path,board.path]));
      assert.ok(first.every(call => call.lease===group.lease));
      assert.equal(saved.project.documents.length,2);
      assert.equal(H.currentId(),sheet.id,"the saved verifier leaves the visible sheet selected");
      refuseBatch = true;
      const again = await savedSnapshot();
      assert.equal(again.version,saved.version,"splitting a refused batch verifies the same full snapshot");
      assert.deepEqual(again.project,saved.project);
      const original = paths.get(board.path);
      paths.delete(board.path);
      try { await assert.rejects(savedSnapshot(), /member is missing/); }
      finally { paths.set(board.path,original); }
    } finally {
      refuseBatch = false; WafflePower.host({occluded:power.occluded});
    }
  }
  let atMaterialization;
  const stopBoardLoad = session.on((event,detail) => {
    if (event === "loaded" && detail.id === board.id) atMaterialization = {selected:H.currentId(), solver:globalThis.WaffleConnectivity};
  });
  await H.selectDocument(board.id);
  stopBoardLoad();
  assert.equal(atMaterialization?.selected,sheet.id,"board initialization precedes changing the active document");
  assert.equal(typeof atMaterialization?.solver?.inspectFull,"function","physical connectivity is ready when the deferred board materializes");
  assert.equal(H.currentId(),board.id);
  // Its file has the dimension where its track was. A board read later loads what an edit of it needs first, so it shows
  // the dimension on the track, as one opened does, and that is no unsaved change.
  assert.deepEqual(H.doc().items.find(i=>i.id==="left-behind").points,[[1,0],[5,0]]);
  assert.deepEqual([session.modified(board.id),session.dirty,H.isDirty(),H.undoSteps().history.length],[false,false,false,0]);
  const graph = H.view().boardConnectivity(H.doc(),H.defs());
  assert.deepEqual(graph,atMaterialization.solver.inspectFull(H.doc(),H.defs()));
  assert.equal(graph.airwires.length,1,"the first synchronous graph joins the two separate tracks");
  WafflePower.host({occluded:initialPower.occluded});
  const item=H.doc().items[0];
  H.edit(()=>{item.text="Changed";},"Edit label",[item.id],{documents:[board.id],items:[item.id]});
  const docs = H.project().documents, other = docs.findIndex(d => d.id === sheet.id);
  assert.ok(other >= 0);
  const own = Object.getOwnPropertyDescriptor(docs,other);
  let unrelated = 0, readerRefreshes = 0;
  const wasOccluded = WafflePower.state().occluded;
  WafflePower.host({occluded:true});
  // The edit left its record, a Problems status update and the views to the frame. Let them finish before
  // watching Save.
  H.flushChrome(); await Promise.resolve();
  assert.equal(session.modified(board.id),true);
  Object.defineProperty(docs,other,{configurable:true,get() {
    unrelated++; throw Error("Saving a board visited an unrelated sheet.");
  }});
  const stopReaderRefresh = H.on("saved-write-pending", pending => {
    if (!pending) return;
    readerRefreshes++;
    H.moduleLoaded("WaffleStackup");
  });
  try { assert.equal(await H.saveProject(),true); }
  finally {
    stopReaderRefresh();
    Object.defineProperty(docs,other,own);
    WafflePower.host({occluded:wasOccluded});
  }
  assert.equal(readerRefreshes,1,"the reader notification runs during the scoped write");
  assert.equal(unrelated,0);
  assert.deepEqual(writes,[[board.path]]);
  assert.equal(session.dirty,false);
  {
    const view = H.view(), pending = view.saveWritePending, states = [];
    view.saveWritePending = flag => {states.push(flag);pending(flag);};
    try {
      H.edit(()=>{item.text="Abandoned";},"Edit before a cancelled save",[item]);
      cancelWrite = true;
      const result = H.saveProject();
      assert.equal(states[0],true,"capturing the active-file row defers projections before posting to native");
      assert.equal(await result,false);
      assert.equal(states.at(-1),false,"the cancelled write releases the derived hold");
      assert.equal(session.modified(board.id),true,"the failed write leaves the new row dirty");
      assert.deepEqual(writes,[[board.path]]);
      H.act("undo");
      assert.equal(item.text,"Changed");
      await until(()=>!session.modified(board.id),"undo after the cancelled write returns to the durable row");
    } finally { view.saveWritePending = pending; }
  }
  H.act("undo");
  assert.equal(H.doc().items[0].text,"Design");
  assert.equal(session.modified(board.id),true,"Undo after a save creates a pending owner edit");
  await H.saveAll();
  assert.deepEqual(writes,[[board.path],[board.path]]);
  assert.match(td.decode(paths.get(board.path)),/"text":"Design"/);
  const project=H.project(), edited=structuredClone(project), originalSheet=paths.get(sheet.path);
  edited.documents.find(d=>d.id===board.id).items[0].text="Proposal value";
  const saved=await H.requireProjectClosure({saved:true,purpose:"proposal"});
  const {proposal}=WaffleProposal.build(project,edited,{source_sha256:saved.version,allowV1:false});
  proposal.format2_base={project_id:project.id};
  const reviewers={folderProject:session,project,currentProject:H.project,defs:H.defs(),edit:H.edit};
  await WaffleAI.prepareFolderProposal(reviewers,proposal);
  const savedSheet=M.parse(originalSheet,{kind:"schematic"});
  paths.set(sheet.path,C.serialize(C.edit(savedSheet,{put:[{...savedSheet.get("name-sheet"),text:"New saved sibling"}]})));
  await assert.rejects(WaffleAI.prepareFolderProposal(reviewers,proposal),/saved project changed/i);
  assert.equal(H.doc().items[0].text,"Design");
  paths.set(sheet.path,originalSheet);
  await WaffleAI.prepareFolderProposal(reviewers,proposal);
  assert.equal(WaffleAI.apply(reviewers,proposal),1);
  assert.equal(H.doc().items[0].text,"Proposal value");
  H.act("undo");
  assert.equal(H.doc().items[0].text,"Design");
  await until(()=>!session.dirty,"Undo to the saved row clears the unsaved marker");
  const disk = M.parse(paths.get(board.path),{kind:"pcb"});
  paths.set(board.path,C.serialize(C.edit(disk,{put:[{...disk.get("name-board"),text:"External edit"}]})));
  // What is shown anew without an edit says so ("reread"): copper that is worked out from the board follows it.
  // (During a drag: tests/project/browser-folder-outside-change.cjs.)
  let rereads = 0;
  H.on("reread",() => { rereads++; });
  await session.synchronize([board.path]);
  assert.ok(rereads,"a board read from disk is told");
  rereads = 0; H.moduleLoaded("WaffleStackup");
  assert.equal(rereads,1,"a module that loaded is told");
  rereads = 0; H.edit(() => {},"Nothing");
  assert.equal(rereads,0,"an edit is told as an edit");
  H.act("undo");
  assert.equal(H.doc().items[0],item,"disk refresh retains the authoring identity used by Undo");
  assert.equal(item.text,"External edit");
  assert.equal(H.isDirty(),false);
  {
    // The manifest owns the project's settings: one removed outside Waffle is gone from the open project and
    // stays gone after a Save; one this version does not know, added outside, is kept through a Save.
    const settings = () => M.parse(paths.get(manifest),{kind:"project"});
    H.edit(() => { H.project().units = "mil"; },"Units");
    await H.saveAll();
    const saved = settings(), units = [...saved.records()].find(row => row.kind === "projectSetting" && row.key === "units");
    assert.ok(units,"the units setting is saved");
    const future = {...units,id:"future-setting",key:"futureSetting"};
    paths.set(manifest,C.serialize(C.edit(saved,{remove:[units.id],put:[future]})));
    await session.synchronize([manifest]);
    assert.equal(Object.hasOwn(H.project(),"units"),false,"a setting removed outside is gone from the open project");
    assert.equal(H.project().futureSetting,"mil","a setting added outside is read");
    H.edit(() => { H.project().description = "Edited here"; },"Description");
    await H.saveAll();
    const keys = [...settings().records()].filter(row => row.kind === "projectSetting").map(row => row.key).sort();
    assert.deepEqual(keys,["description","futureSetting"],"Save writes neither the removed setting back nor drops the unknown one");
  }
  const additive = JSON.parse(fs.readFileSync(path.join(__dirname,"../../native/tests/folder-transaction/additive.json"),"utf8"));
  for (const [name,text] of Object.entries(additive.files)) paths.set(name,te.encode(text));
  const withFuture = {grant:"additive",manifest:additive.manifest,name:"Forward sensor"};
  const beforeAdditive = reads.length;
  rereads = 0;
  assert.equal(await H.openFiles([{name:additive.manifest,folderProject:withFuture}]),true);
  assert.ok(rereads,"a project shown is told");
  const sense = H.doc().items[0];
  assert.deepEqual([sense.x,sense.y,sense.text],[0.001,0.002,"SENSE"]);
  H.edit(() => Object.assign(sense,{x:0.0011,y:0.0022,text:"DRIVE"}),"Edit label",[sense.id],
    {documents:[H.currentId()],items:[sense.id]});
  assert.equal(await H.saveProject(),true);
  assert.deepEqual(writes.at(-1),[additive.member]);
  const moved = additive.files[additive.member], rowOffset = te.encode(moved.slice(0,moved.indexOf(additive.edit.from))).length;
  assert.deepEqual(lastPlan,[{path:additive.member,expected:additive.expected,splice:{base:additive.expected,
    edits:[{offset:rowOffset,remove:te.encode(additive.edit.from).length,insert:additive.edit.to}]}}]);
  assert.equal(hash(paths.get(additive.member)),additive.desired);
  assert.equal(td.decode(paths.get(additive.manifest)),additive.files[additive.manifest]);
  assert.equal(td.decode(paths.get(additive.opaque)),additive.files[additive.opaque]);
  assert.ok(!reads.slice(beforeAdditive).includes(additive.opaque));

  {
    for (const feature of ["tables", "numericFields", "links"]) await WafflePrefs.set("butter."+feature,true);
    await WaffleLazy.need(["WaffleButterEditor", "WaffleTableFormat", "WaffleSheetWidgets", "WaffleLinkRecord"]);
    const T = WaffleTableData, run = WaffleButterEditor.apply;
    const project = Waffle.project("Native binding edits");
    const a = Waffle.sheet("schematic","Table A"), b = Waffle.sheet("schematic","Table B");
    const untouched = project.documents[1];
    project.documents = [a,b,untouched];
    const prepare = doc => {
      const item = WaffleSheetWidgets.make("table",[1,1]);
      const large=benchTables&&doc===b;
      let state = T.create(large?1000:1,large?50:1,Waffle.id);
      const rowId = state.rows[0].id, columnId = state.columns[0].id;
      if(large)state=T.batch(state,state.rows.flatMap(row=>state.columns.slice(0,32).map(column=>({
        rowId:row.id,columnId:column.id,content:{kind:"literal",text:"1"}
      }))));
      else state = T.change(state,rowId,columnId,{content:{kind:"literal",text:"1"}});
      item.widget = {...item.widget,state}; doc.items.push(item);
      return {target:T.target(doc.id,item.id,rowId,columnId),rowId,columnId};
    };
    const first = prepare(a), second = prepare(b);
    const link = WaffleLinkRecord.authoredRecord({objectId:a.id,kind:"schematic"},{projectId:project.id,objectId:b.id},"Check sheet");
    project.links = {[link.id]:link};
    const nativeProject = M.fromEditor(project);
    for (const row of nativeProject.files) paths.set(row.path,C.serialize(row.file));
    const root = nativeProject.manifestPath;
    const raw = td.decode(paths.get(root)).replace('"projectId":"'+project.id+'"','"projectId":"'+project.id+'","x-opaque":9.1987e65');
    assert.match(raw,/"x-opaque":9\.1987e65/);
    paths.set(root,te.encode(raw));
    const refPath = id => nativeProject.files.find(r=>r.file.header.id===id).path;
    const unchanged = paths.get(refPath(untouched.id));
    let opens = 0;
    const openBindings = () => H.openFiles([{name:root,folderProject:{grant:"binding-"+ ++opens,manifest:root,name:project.name}}]);
    const savedBindings = async () => (await H.folderProject().requireClosure({purpose:"saved table test",saved:true})).project;
    const verify = (saved, data, text, source) => {
      const value = T.resolveTarget(saved,data.target)?.cell?.content;
      const binding = saved.numericExpressions?.find(entry=>entry.target.documentId===data.target.documentId);
      assert.equal(value?.text,text);
      assert.equal(binding?.source,source);
    };
    async function saveDependents(...expected) {
      const before = writes.length;
      const saving = H.saveProject();
      const approval = () => [...document.querySelectorAll("dialog[open] button")].find(node=>node.textContent==="Save all");
      await until(approval,"active Save requests approval for the related owners");
      assert.equal(writes.length,before);
      approval().click();
      assert.equal(await saving,true);
      assert.equal(writes.length,before+1);
      assert.deepEqual(new Set(writes.at(-1)),new Set([root,...expected.map(refPath)]));
      assert.deepEqual(paths.get(refPath(untouched.id)),unchanged);
      return savedBindings();
    }
    const set = async ({target},source) => assert.equal((await run("butter.numericFields.set",{target,source})).result.ok,true);
    assert.equal(await openBindings(),true);
    await H.selectDocument(a.id);
    assert.equal(H.currentId(),a.id);
    assert.equal((await run("butter.links.rebind",{recordId:link.id,url:`waffle://${project.id}/${untouched.id}`})).changes,1);
    assert.equal(await H.saveAll(),true);
    assert.deepEqual(writes.at(-1),[root]);
    assert.equal(td.decode(paths.get(root)),raw.replace('"objectId":"'+b.id+'"','"objectId":"'+untouched.id+'"'));
    assert.equal((await savedBindings()).links[link.id].id,link.id);
    await set(first,"=8+9");
    verify(await saveDependents(a.id),first,"17","8+9");
    assert.equal(await openBindings(),true);
    await H.selectDocument(a.id);
    verify(H.project(),first,"17","8+9");
    const replace = () => run("butter.tables.edit-cells",{documentId:a.id,itemId:first.target.itemId,
      cells:[{rowId:first.rowId,columnId:first.columnId,content:{kind:"literal",text:"12"}}]});
    assert.equal((await replace()).changes,2);
    verify(await saveDependents(a.id),first,"12",undefined);
    H.act("undo");
    verify(await saveDependents(a.id),first,"17","8+9");
    H.act("redo");
    verify(await saveDependents(a.id),first,"12",undefined);
    await set(first,"=9+9");
    await H.selectDocument(b.id);
    await set(second,"=2+3");
    assert.equal((await H.folderProject().save({documentId:b.id})).needsSaveAll,true);
    await H.selectDocument(a.id);
    const both = await saveDependents(a.id,b.id);
    verify(both,first,"18","9+9");
    verify(both,second,"5","2+3");
    assert.equal(await openBindings(),true);
    await H.selectDocument(a.id);
    await H.selectDocument(b.id);
    verify(H.project(),first,"18","9+9");
    verify(H.project(),second,"5","2+3");
    const active=H.folderProject(),target=H.doc().items.find(item=>item.id===second.target.itemId);
    const editCell=(text,scoped=true)=>{
      const prior=target.widget.state,state=T.change(prior,second.rowId,second.columnId,{content:text===null?null:{kind:"literal",text}});
      return H.edit(()=>{
        T.clearReplacedNumericTargets(H.project(),b.id,target,prior,state);
        target.widget={...target.widget,state};
      },"Edit table cell",scoped?[T.cellUndoScope(H.doc(),target,prior,state)]:[target]);
    };
    editCell("6");
    verify(await saveDependents(b.id),second,"6",undefined);
    assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:0,cells:1}]);
    H.act("undo");
    verify(await saveDependents(b.id),second,"5","2+3");
    assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:0,cells:1}]);
    H.act("redo");
    verify(await saveDependents(b.id),second,"6",undefined);
    assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:0,cells:1}]);
    const manifestSaved=paths.get(root),ownerPath=refPath(b.id);
    for(const scoped of benchTables?[true,false]:[true]){
      const samples=[],retained=globalThis.WaffleJournal;
      if(!scoped)globalThis.WaffleJournal={...retained,tableCellEdit:()=>null};
      try{
        for(let i=0;i<(benchTables?30:1);i++){
          const text=String(11+i),started=performance.now();
          const beforeRecord=globalThis.WaffleJournal.stats();
          editCell(text,scoped);
          const recordMs=performance.now()-started;
          const afterRecord=globalThis.WaffleJournal.stats();
          assert.equal(afterRecord.tableCells-beforeRecord.tableCells,Number(scoped));
          if(scoped)assert.equal(afterRecord.tableSnapshots,beforeRecord.tableSnapshots);
          assert.equal(await H.saveProject(),true);
          const measured=active.metrics().lastSave;
          samples.push({recordMs,editorMs:measured.editorMs,planMs:measured.planReady-measured.started,ackMs:measured.acknowledged-measured.started});
          assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:Number(!scoped),cells:Number(scoped)}]);
          assert.equal(measured.rowsEncoded,1);
          assert.equal(measured.splices,1);
          assert.deepEqual(writes.at(-1),[ownerPath]);
        }
      }finally{globalThis.WaffleJournal=retained;}
      if(benchTables){
        const summary=Object.fromEntries(Object.keys(samples[0]).map(key=>{
          const values=samples.map(row=>row[key]).sort((a,b)=>a-b);
          return [key,{median:(values[14]+values[15])/2,p95:values[28],max:values.at(-1)}];
        }));
        console.log("32,000 cells via Editor Save, "+(scoped?"certified cell":"whole table fallback")+" (mock native acknowledgement, milliseconds): "+JSON.stringify(summary));
      }
    }
    rejectTableProof=true;
    editCell("100");
    assert.equal(await H.saveProject(),true);
    assert.deepEqual(sentPlans.slice(-2),[[{id:b.id,owners:0,cells:1}],[{id:b.id,owners:1,cells:0}]]);
    assert.deepEqual(paths.get(root),manifestSaved);
    verify({...H.project(),documents:[M.document(M.parse(paths.get(ownerPath)))]},second,"100",undefined);
    editCell(null);
    assert.equal(await H.saveProject(),true);
    assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:0,cells:1}]);
    assert.equal(active.metrics().lastSave.splices,1);
    verify({...H.project(),documents:[M.document(M.parse(paths.get(ownerPath)))]},second,undefined,undefined);
    editCell("101");
    assert.equal(await H.saveProject(),true);
    assert.deepEqual(sentPlans.at(-1),[{id:b.id,owners:0,cells:1}]);
    assert.equal(active.metrics().lastSave.rowsEncoded,1);
    verify({...H.project(),documents:[M.document(M.parse(paths.get(ownerPath)))]},second,"101",undefined);
    const beforeUnsaved=WaffleJournal.stats().tableSnapshots;
    editCell("102");
    H.act("undo");assert.equal(active.modified(b.id),false);
    H.act("redo");assert.equal(active.modified(b.id),true);
    H.act("undo");assert.equal(active.modified(b.id),false);
    assert.equal(WaffleJournal.stats().tableSnapshots,beforeUnsaved);
    if(!benchTables){
      H.edit(()=>{H.doc().items.splice(H.doc().items.indexOf(target),1);},"Remove table",[target]);
      assert.equal(await H.saveProject(),true);
      assert.equal(M.document(M.parse(paths.get(ownerPath))).items.some(item=>item.id===target.id),false);
      H.act("undo");
      assert.equal(await H.saveProject(),true);
      verify({...H.project(),documents:[M.document(M.parse(paths.get(ownerPath)))]},second,"101",undefined);
    }
  }

  const large = {grant:"many-references",manifest:"Many.waffle",name:"Many"};
  const dormant = Array.from({length:1000},(_,i) => {
    const ref = r("dormant-"+i,"Dormant "+i,"schematic");
    return {...ref,path:"Dormant/"+ref.path,order:String(1000-i).padStart(4,"0")+"1"};
  });
  const target = dormant[0];
  paths.set(large.manifest,C.serialize(C.create(owner,[sheet,...dormant])));
  paths.set(target.path,C.serialize(M.createDocument({...Waffle.sheet("schematic",target.name),id:target.id,
    items:[{kind:"netlabel",id:"dormant-label",x:1.27,y:2.54,text:"Opened by Explorer"}]})));
  const power = WafflePower.mode();
  WafflePower.setMode("always");
  const tree = document.getElementById("documents");
  const rows = () => [...tree.querySelectorAll("button[data-doc]")].map(node => node.dataset.doc);
  let firstRows;
  const stopObserving = H.on("frame",() => {
    if (H.folderProject()?.grant === large.grant) firstRows ??= rows();
  });
  try {
    const before = reads.length;
    assert.equal(await H.openFiles([{name:large.manifest,folderProject:large}]),true);
    const largeSession = H.folderProject();
    const more = () => [...tree.querySelectorAll("button")].find(node => node.textContent === "Show more documents");
    await until(more,"the first Explorer page opens");
    assert.deepEqual(firstRows,[sheet.id],"the first frame has only the open document");
    assert.ok(rows().length <= 48,"the first page is bounded");
    assert.equal(H.currentId(),sheet.id);
    assert.equal(H.project().documents.length,1);
    assert.deepEqual(reads.slice(before),[large.manifest,sheet.path]);
    for (let page = 0; more() && page < 25; page++) more().click();
    assert.ok(!more(),"the last page is reachable");
    assert.deepEqual(rows(),[sheet.id,...dormant.toReversed().map(ref => ref.id)]);
    assert.deepEqual(reads.slice(before),[large.manifest,sheet.path],"paging reads only manifest metadata");
    const beforeNavigation = readGroups.length;
    tree.querySelector('[data-doc="'+target.id+'"]').click();
    await until(() => H.currentId() === target.id,"opening the last Explorer row reaches its real owner");
    assert.equal(H.doc().items[0].text,"Opened by Explorer");
    assert.deepEqual(readGroups.slice(beforeNavigation).map(group => group.paths),[[large.manifest,target.path]],"one navigation read pins the manifest alongside the selected sheet");
    for (const [name,ref,error] of [
      ["Duplicate",{...dormant[1],name:"dOrmanT 0",path:"dormant/dOrmanT 0.wsch"},/is taken by another document/],
      ["Private",{...target,path:".WAFFLE/private/"+target.name+".wsch"},/Private paths/],
      ["Traversal",{...target,path:"../"+target.path},/Invalid portable project path component/],
      ["Wrong name",{...target,path:"Dormant/Other.wsch"},/Invalid manifest member path/]
    ]) {
      const invalid = {grant:"invalid-"+name,manifest:name+".waffle",name};
      paths.set(invalid.manifest,C.serialize(C.create(owner,[sheet,ref,...dormant.filter(row => row.id !== ref.id)])));
      const beforeInvalid = reads.length;
      assert.equal(await H.openFiles([{name:invalid.manifest,folderProject:invalid}]),false);
      assert.match(document.getElementById("status").textContent,error);
      assert.deepEqual(reads.slice(beforeInvalid),[invalid.manifest]);
      assert.equal(closed.at(-1),invalid.grant);
      assert.equal(H.folderProject(),largeSession);
      assert.equal(H.currentId(),target.id);
      [...document.querySelectorAll("dialog\u005bopen\u005d button")].find(button => button.textContent === "Done").click();
    }
  } finally {stopObserving(); WafflePower.setMode(power);}
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(),"waffle-sibling-proof-"));
  try {
    let source, published, copiedManifest, installs = 0;
    let choice = "cancel", prompts = 0, drafts = 0, retired = 0, bound, failInstall = false, cancelLocation = false, locations = [];
    globalThis.WaffleImportSaveView = {hint() {},clearHint() {},async firstSave(value) {
      prompts++; assert.equal(value.file,source); return choice;
    }};
    globalThis.WaffleImportExport = {async recall() { return null; }};
    globalThis.WaffleForeignDrafts = {...globalThis.WaffleForeignDrafts,
      needsReview: host => !!host.importSession(),
      schedule() {},
      async begin({pending,model,entries}) {
        assert.notEqual(H.project(),model,"private draft is prepared before replacing the editor");
        assert.equal(pending.id,entries[0].scopeId);
        assert.equal(pending.nativeKey,"source-proof");
        drafts++;
      },
      async retire() {retired++;}
    };
    Object.assign(native,{
      canConvertSibling:file => file === source,
      importSaveKey:file => file === source ? "source-proof" : null,
      bindImportSave({file,files}) {
        assert.equal(file,source);
        assert.equal(files.length,3);
        assert.equal(H.importSession()?.sourceKey,"source-proof");
        bound=file;
        return "source-proof";
      },
      async folderLocateImportSource() {return {git:null};},
      async folderConvertSibling({file,manifest:next,files,version,folderName,signal}) {
        assert.equal(file,source,"the authorized originally selected file is used");
        assert.equal(signal.aborted,false);
        locations.push(folderName);
        // The host's location panel was dismissed: nothing is written.
        if(cancelLocation)return false;
        if(failInstall)throw Error("Test installation failure.");
        const verified = JSON.parse(execFileSync("python3",["-c",`
import json, pathlib, sys
from native.project_archive import install
job = json.load(sys.stdin)
installed = install(pathlib.Path(job["parent"]).resolve(), job["manifest"], job["files"], job["version"])
print(json.dumps(str(installed)))
`],{cwd:path.join(__dirname,"../.."),input:JSON.stringify({parent:scratch,manifest:next,files,version}),encoding:"utf8"}));
        published = path.dirname(verified);
        copiedManifest = verified;
        for (const {path:member} of files) paths.set(member,new Uint8Array(fs.readFileSync(path.join(published,member))));
        const folderProject = {grant:"copy-"+(++installs),name:path.basename(published),manifest:next};
        return installs === 1 ? folderProject : {name:next,folderProject};
      }
    });
    async function openSelection(selection) {
      const opened = await H.openFiles(selection);
      assert.equal(opened,true,document.getElementById("status").textContent);
    }
    const folder = path.join(__dirname,"../fixtures/altium/pidp11-io-expander");
    const originals = new Map(fs.readdirSync(folder).filter(name => /\.(PrjPcb|PcbDoc|SchDoc)$/i.test(name))
      .map(name => [name,fs.readFileSync(path.join(folder,name))]));
    const altium = [...originals].map(([name,bytes]) => {
      fs.writeFileSync(path.join(scratch,name),bytes);
      const chosen = new File([bytes],name);
      Object.defineProperty(chosen,"altiumPath",{value:name});
      return chosen;
    });
    source = altium.find(file => /\.PrjPcb$/i.test(file.name));
    await openSelection(altium);
    assert.equal(H.folderProject(),undefined);
    assert.equal(H.importSession().state,"unsaved");
    assert.equal(H.isDirty(),true);
    assert.equal(installs,0,"Open did not install a destination");
    assert.equal(prompts,0);
    assert.equal(drafts,1);
    assert.equal(bound,source);
    const pendingId = H.importSession().id;
    assert.equal(await H.saveProject(),false);
    assert.equal(H.importSession().id,pendingId);
    assert.equal(H.isDirty(),true);
    assert.equal(installs,0);
    assert.equal(retired,0);
    const authored = H.documentRefs().find(doc=>doc.kind==="schematic");
    await H.selectDocument(authored.id);
    H.edit(()=>H.doc().items.push({id:"first-save-edit",kind:"netlabel",x:25.4,y:12.7,text:"AFTER_IMPORT"}),"Place net label");
    choice="waffle";
    failInstall=true;
    assert.equal(await H.saveProject(),false);
    assert.equal(H.importSession().id,pendingId);
    assert.ok(H.isDirty() && H.doc().items.some(item=>item.id==="first-save-edit"));
    assert.equal(installs,0);
    assert.equal(retired,0);
    failInstall=false;
    // Cancelling the save-location choice keeps the import open, dirty and unwritten.
    cancelLocation=true;
    const scratchBefore=fs.readdirSync(scratch).sort();
    assert.equal(await H.saveProject(),false);
    assert.equal(H.importSession().id,pendingId);
    assert.ok(H.isDirty() && H.doc().items.some(item=>item.id==="first-save-edit"));
    assert.equal(H.folderProject(),undefined);
    assert.deepEqual(fs.readdirSync(scratch).sort(),scratchBefore,"a cancelled location writes nothing");
    assert.equal(installs,0);
    assert.equal(retired,0);
    assert.equal(locations.at(-1),"PCB-PiDP11IOExpander","the host suggests the first-save project name");
    cancelLocation=false;
    // The first Save reopens the project from its new folder: an open editor tab stays, and is not asked.
    if(!globalThis.WaffleDocViews)await WaffleLazy.need("WaffleDocViews");
    let draftAsked=0,draftClosed=0;
    WaffleDocViews.open("first-save-draft",{title:"Draft",mayDiscard:()=>{draftAsked++;return false;},onClose:()=>{draftClosed++;}});
    const first = H.saveProject(), second = H.saveAll();
    assert.deepEqual(await Promise.all([first,second]),[true,true]);
    assert.deepEqual([WaffleDocViews.isOpen("first-save-draft"),draftAsked,draftClosed],[true,0,0],"Save keeps the editor tab through the reopen");
    WaffleDocViews.close("first-save-draft");
    assert.equal(prompts,4,"simultaneous saves share a single first-save decision");
    assert.equal(installs,1);
    assert.equal(retired,1);
    assert.equal(H.importSession(),null);
    assert.equal(H.isDirty(),false);
    assert.ok(H.doc().items.some(item=>item.id==="first-save-edit" && item.text==="AFTER_IMPORT"));
    const session2 = H.folderProject();
    assert.equal(H.currentId(),M.parse(fs.readFileSync(copiedManifest),{kind:"project"}).header.entryDocument);
    assert.deepEqual(session2.documents().map(doc => doc.kind).sort(),["pcb","schematic"]);
    assert.ok(session2.importIndexes().length > 0);
    assert.ok(fs.readdirSync(path.join(published,"models")).some(name => name.endsWith(".step.gz")));
    for (const [name,bytes] of originals) {
      assert.deepEqual(fs.readFileSync(path.join(scratch,name)),bytes);
      assert.deepEqual(fs.readFileSync(path.join(published,".waffle","imports",hash(bytes),"source")),bytes);
    }
    await H.folderProject().close();
  } finally {fs.rmSync(scratch,{recursive:true,force:true});}
  {
    const [browser,sidecars,reports] = await WaffleLazy.need(["WaffleBrowserProject","WaffleImportSidecars","WaffleImportReports"]);
    const model = Waffle.project("Records",[]), doc = model.documents[0].id;
    const origin = name => ({name,bytes:te.encode(name),sha256:hash(te.encode(name)),documents:[doc],library:[]});
    const report = name => ({report:{translator:"kicad",version:1,kinds:[]},provenance:{version:1,files:[origin(name)]}});
    const prior = await sidecars.prepare([{...report("prior.sch"),scopeId:"prior",adopted:true,names:["prior.sch"],documents:[doc]}]);
    const stored = M.fromEditor(model,{importIndexes:prior.refs});
    const files = new Map(stored.files.map(row=>[row.path,C.serialize(row.file)]));
    let committed;
    const folder = browser.create(stored.manifestPath,new Map([...files,...prior.files]),{temporary:false,
      commit(_old,next){committed=next;}});
    // Pause the initial import-index check at its read lease, then park this folder.
    const host = folder.host;
    let resume, held, checked = 0, released = false;
    folder.host = {...host,folderReadLease(options) {
      const reader = host.folderReadLease(options);
      if (held || H.folderProject()?.grant !== folder.grant) return reader;
      held = reader.lease;
      return new Promise(resolve=>{resume=()=>resolve(reader);});
    },folderRead(options) {
      if (options.lease === held) checked++;
      return host.folderRead(options);
    },folderRelease(options) {
      if (options.lease === held) released = true;
      return host.folderRelease(options);
    }};
    assert.ok(await H.openFiles([{name:stored.manifestPath,folderProject:folder}]));
    await until(()=>resume,"the initial diagnostic requests its lease");
    const parked = H.folderProject();
    reports.remember(H.fileSession(),report("parked.sch"),[doc],["parked.sch"]);
    await H.openProject(Waffle.clone(model),{forceNewSlot:true,dirty:false});
    reports.remember(H.fileSession(),report("active.sch"),[doc],["active.sch"]);
    resume();
    await until(()=>released,"the parked folder releases the initial diagnostic lease");
    assert.equal(checked,0,"the diagnostic cannot read the parked index as the active project");
    assert.ok((await parked.save({all:true})).saved);
    const hasSource = name => committed.has(sidecars.logical(hash(te.encode(name))));
    assert.ok(hasSource("prior.sch") && hasSource("parked.sch"));
    assert.ok(!hasSource("active.sch"),"a parked folder saves its own retained originals");
    assert.deepEqual(reports.retained().flatMap(e=>e.names),["active.sch"]);
    await parked.close();
  }
  {
    const previous = WaffleFolderProject;
    await H.openProject(Waffle.project("Reopen",[]),{forceNewSlot:true,dirty:true});
    const original = H.project();
    const browser = await WaffleLazy.need("WaffleBrowserProject");
    const rename = name => H.edit(()=>{H.doc().name=name;},"Rename",[{doc:H.doc(),fields:["name"],items:[]}]);
    let closed = false;
    native.chooseProjectFolder = async ({name}) => browser.create(name,new Map(),{
      commit:async()=>rename("During commit"),close:()=>{closed=true;}
    });
    assert.equal(await H.saveProject(),false,"closing the temporary snapshot leaves no saved copy");
    assert.ok(closed && H.isDirty());
    assert.match(document.getElementById("status").textContent,/Save again/);
    let switchOnCommit = false;
    native.chooseProjectFolder = async ({name}) => browser.create(name,new Map(),{async commit(){
      if (switchOnCommit) await H.openProject(Waffle.project("Other",[]),{forceNewSlot:true,dirty:false});
    }});
    try {
      globalThis.WaffleFolderProject = {...previous,async open(...args) {
        const saved = await previous.open(...args);
        rename("Later edit");
        return saved;
      }};
      assert.equal(await H.saveProject({download:false}),false);
      assert.equal(H.project(),original);
      assert.equal(H.doc().name,"Later edit");
      assert.ok(H.isDirty());
    } finally { globalThis.WaffleFolderProject = previous; }
    H.act("undo");
    assert.equal(H.doc().name,"During commit","stale first saves preserve the two rename steps");
    H.act("redo");
    assert.equal(H.doc().name,"Later edit");
    assert.ok(H.isDirty());
    const io = WaffleIO, downloads = [];
    let deliver = false;
    try {
      globalThis.WaffleIO = {...io,async exportFile(name,bytes){
        assert.equal(name,"Reopen.zip");
        assert.ok(bytes.length>0);
        downloads.push(name);
        if (deliver === "fail") throw Error("Download failed");
        return deliver;
      }};
      assert.equal(await H.saveProject(),false,"cancelled first ZIP");
      assert.equal(H.doc().name,"Later edit");
      const reopened = H.folderProject(), owner = H.activeProjectId();
      assert.ok(H.isDirty() && reopened.dirty);
      deliver = true;
      assert.equal(await H.saveProject(),true);
      assert.ok(!H.isDirty() && !reopened.dirty);
      const shell = WaffleShell;
      let choice = "Save all and zip";
      try {
        globalThis.WaffleShell = {...shell,dialog({actions}){
          const save = actions.find(action=>action.label===choice);
          assert.ok(save);
          return {done:Promise.resolve(save.value)};
        }};
        rename("Archive edit");
        for (deliver of [false,true]) {
          assert.equal(await WaffleProjectArchiveUI.save({host:H}),deliver);
          assert.equal(H.isDirty(),!deliver);
          assert.equal(reopened.dirty,!deliver);
        }
        choice = "Save all";
        rename("Smart PDF");
        const snapshot = await WaffleProjectArchiveUI.chooseSavedExportSnapshot({host:H,project:H.project()});
        try { assert.ok((await snapshot.projectArchive()).bytes.length>0); }
        finally { await snapshot.release(); }
        assert.equal(downloads.length,4,"a PDF attachment must not trigger a second ZIP");
        assert.ok(H.isDirty() && reopened.dirty,"the PDF snapshot is only in memory");
        choice = "Zip last saved";
        assert.equal(await WaffleProjectArchiveUI.save({host:H}),true);
        assert.ok(!H.isDirty() && !reopened.dirty);
      } finally { globalThis.WaffleShell = shell; }
      for (const previous of [true,false,"fail"]) {
        let finish;
        deliver = new Promise((resolve,reject)=>{
          finish = () => previous==="fail" ? reject(Error("Earlier download failed")) : resolve(previous);
        });
        const count = downloads.length;
        rename("Older snapshot "+previous);
        const older = H.saveProject();
        await until(()=>downloads.length>count,"older ZIP is awaiting delivery");
        rename("Newer snapshot "+previous);
        deliver = previous !== true;
        assert.equal(await H.saveProject(),deliver);
        const status = H.lastInfo();
        finish();
        assert.equal(await older,previous===true);
        assert.equal(H.lastInfo(),status,"the newer save owns the status");
        assert.equal(H.isDirty(),!deliver);
      }
      switchOnCommit = true;
      for (const outcome of ["fail",true]) {
        deliver = outcome;
        rename("Save "+outcome);
        assert.equal(await H.saveProject(),outcome===true);
        assert.equal(H.project().name,"Other");
        assert.equal(H.isDirty(),false);
        assert.equal(reopened.dirty,outcome!==true);
        await H.activateProject(owner);
        assert.equal(H.isDirty(),outcome!==true);
        if (outcome !== true) {
          deliver = true;
          assert.equal(await H.saveProject(),true,"retry the parked project's saved ZIP");
          assert.equal(H.isDirty(),false);
        }
      }
      assert.equal(downloads.length,14);
      await reopened.close();
    } finally { globalThis.WaffleIO = io; }
  }
  // Regression checks for WaffleFolderProjectUI:
  // 1) ownerChanges() inserting a PCB document keeps pcbDrawing.pours regions by reference (no copper getter stringify).
  // 2) open() skips a duplicate prepareWorkbench() walk when prepareOwner() already prepared every loaded PCB document.
  // 3) create() closes its conversion worker before folderCommit() runs.
  {
    let getterReads = 0;
    const region = {polygon: "p1", layer: "Top", net: "GND"};
    Object.defineProperty(region, "data", {enumerable: true, get() { getterReads++; return "BASE64"; }});
    Object.defineProperty(region, "arcs", {enumerable: true, get() { getterReads++; return [0, 1, 2, 3, 4]; }});
    const insertedBoard = {id: "b-ins", kind: "pcb", name: "Board", items: [{id: "v1", kind: "via", x: 1, y: 2}], pcbDrawing: {pours: [region], pourSignatures: {p1: "sig"}}};
    const changes = WaffleFolderProjectUI.ownerChanges([{node: {t: "l"}, t: "s", removed: [], inserted: [[0, insertedBoard]]}], 1, {id: "p"});
    assert.equal(getterReads, 0, "inserting a poured PCB document must not materialize copper getters");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].owner.pcbDrawing.pours[0], region, "poured regions are kept by reference");
    assert.notEqual(changes[0].owner.items[0], insertedBoard.items[0], "placed items are still cloned");

    let prepareCalls = 0;
    const origFP = globalThis.WaffleFolderProject, origLazy = globalThis.WaffleLazy;
    const pcbDoc = {id: "b-one", kind: "pcb", name: "Board", items: []};
    try {
      globalThis.WaffleFolderProject = {...origFP, open: async (_folder, opts) => {
        await opts.prepareOwner(pcbDoc);
        return {
          project: {id: "p-one", name: "One", documents: [pcbDoc], library: []},
          activeId: pcbDoc.id, dirty: false, readOnly: false,
          on: () => () => {}, hasImportIndexes: () => false, close: async () => {}
        };
      }};
      globalThis.WaffleLazy = {...origLazy, forProject: async () => {}};
      const hostStub = {
        fileSession: () => ({}), project: () => null, revision: () => 1, isStarter: () => false, isDirty: () => false, authoredRevision: () => 1,
        prepareWorkbench: async () => { prepareCalls++; },
        beginFolderAdoption: () => () => {}
      };
      const opened = await WaffleFolderProjectUI.open({grant: "g-prep", manifest: "One.waffle", host: {folderAdopt: async () => true, folderClose: async () => {}}}, {
        session: () => null, host: () => hostStub, project: () => null, current: () => pcbDoc.id,
        derived: () => false, leave: () => ({ask: async () => true, ready: async () => true, current: () => true, commit() {}, cancel() {}}),
        adopt() {}, dirty() {}, pending() {}, info() {}, updated() {}, explorer() {}
      });
      assert.equal(opened, true);
      assert.equal(prepareCalls, 1, "open() runs prepareWorkbench once when prepareOwner already prepared the loaded PCB");
    } finally { globalThis.WaffleFolderProject = origFP; globalThis.WaffleLazy = origLazy; }

    let workerClosedBeforeCommit = false, workerClosed = false;
    try {
      globalThis.WaffleFolderProject = {...origFP, conversionWorker: async () => ({
        run: async op => op === "convert" ? {modelDiagnostics: []} : {plan: [{path: "T.waffle", expected: null, data: "e30="}], projectId: "p-c", version: 1},
        close() { workerClosed = true; }
      })};
      const hostStub = {
        fileSession: () => ({}), revision: () => 1, authoredRevision: () => 1
      };
      const targetHost = {
        folderCommit: async () => { workerClosedBeforeCommit = workerClosed; return {saved: true}; },
        folderClose: async () => {}
      };
      const prevChoose = native.chooseProjectFolder;
      native.chooseProjectFolder = async () => ({grant: "g-create", manifest: "T.waffle", host: targetHost});
      try {
        let rev = 1;
        hostStub.revision = () => rev;
        targetHost.folderCommit = async () => { workerClosedBeforeCommit = workerClosed; rev = 2; return {saved: true}; };
        await WaffleFolderProjectUI.create({
          host: () => hostStub, session: () => null, project: () => ({name: "Test", documents: [], library: []}),
          current: () => null, info() {}
        });
      } finally { native.chooseProjectFolder = prevChoose; }
      assert.equal(workerClosedBeforeCommit, true, "create() releases its conversion worker before folderCommit");
    } finally { globalThis.WaffleFolderProject = origFP; }
  }
  console.log("PASS folder editor Open, 1,000 dormant documents, invalid manifest isolation, Save, Undo, reload, additive 2.1 and explicit first Save of an imported design");
  void window;
}, {exit: true});
