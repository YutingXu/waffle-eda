"use strict";
const assert = require("node:assert/strict");
// The command-line JavaScriptCore runner has no Web Crypto global. This test needs unique window
// identities only; the signed WebKit acceptance exercises real random IDs and native receipts.
if (!globalThis.crypto) { let id=0; globalThis.crypto={randomUUID:() => "test-window-"+(++id)}; }
if (!globalThis.WaffleFolderDrafts) require("../../app/shell/project-io-staging/folder-drafts.js");
const D = globalThis.WaffleFolderDrafts;
globalThis.WaffleLazy ??= {forContent: () => null, forProject: async () => {}}; // (nothing in these drafts waits for code)
function shelf() {
  const data = new Map();
  let fail;
  return { set fail(value) {fail=value;}, data,
    async write(scope,writer,prior,head,rows=[],assets=[]) {
      if (fail) throw Error(fail);
      const key = JSON.stringify([scope,writer]), old = data.get(key);
      if (old?.head.stamp !== prior) throw Object.assign(Error("stale draft"),{code:old ? "" : "draft-removed"});
      if (!head) {data.delete(key);return;}
      const members = new Map(old?.members), originals = new Map(old?.originals);
      for (const r of rows) members.set(r.id,r);
      for (const r of assets) originals.set(r.key,r);
      // (As the real store does: what the header does not list is gone.)
      const rowIds = head.rows.map(r => r.id);
      for (const id of members.keys()) if (!rowIds.includes(id)) members.delete(id);
      for (const id of originals.keys()) if (!head.assets.includes(id)) originals.delete(id);
      data.set(key,{head:JSON.parse(JSON.stringify(head)),members,originals});
    },
    async list(scope) {return [...data.values()].map(r=>r.head).filter(h=>h.scope===scope);},
    async read(head) {
      const entry = data.get(JSON.stringify([head.scope,head.writer]));
      if (entry?.head.stamp !== head.stamp) throw Error("stale draft");
      return {header:entry.head,rows:[...entry.members.values()],originals:[...entry.originals.values()]};
    },
  };
}
async function captureRestore(host,session) {
  const previous=globalThis.WaffleFolderProject;
  let restore;
  globalThis.WaffleFolderProject={async open(_folder,opts){restore=opts.restoreDraft;throw Error("Captured draft callback");}};
  try {
    await assert.rejects(WaffleFolderProjectUI.open({host:{}},{session,host:()=>host}),/Captured draft callback/);
    return restore;
  } finally {globalThis.WaffleFolderProject=previous;}
}
async function restoreLayoutBlocks() {
  for (const m of ["i18n","model","project-session","source-file","format-2-codec","format-2-units","format-2-values","format-2-model","leave-project","folder-project","folder-project-ui"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const A=Waffle, saved=A.project("Draft layout");
  const block=(name)=>({id:A.id(),format:"atrium-block",version:1,name,size:[3,2],library:[],items:[
    {id:"track",kind:"track",points:[[.5,1],[2.5,1]],width:.2,layer:"Top",net:"SIG"}]});
  const a=block("Saved block"), b=block("Saved owner");
  saved.layoutBlocks=[a,b];
  const bare=A.clone(saved), session={project:saved};
  let replaced;
  const host={project:()=>saved,edit:fn=>fn(),replaceProject:async copy=>{replaced=copy;return true;},
    markUnsaved(){assert.fail("the original project is active again");}};
  const restore=await captureRestore(host,()=>session);
  const {documents,library,blobs,...settings}=saved;
  const bundle={header:{settings:{value:{...settings,notes:"From draft",layoutBlocks:[{...a,name:"Edited block"},b]}}},
    rows:[{id:b.id,kind:"block",owner:{...b,name:"Edited owner"}}],originals:[]};
  const names=value=>value.layoutBlocks.map(row=>row.name);
  const edit=host.edit;
  host.edit=()=>false;
  assert.equal(await restore({separate:false,session,bundle}),false,"a refused recovery is not a successful edit");
  assert.deepEqual(saved,bare);
  host.edit=edit;
  assert.equal(await restore({separate:false,session,bundle}),true);
  assert.equal(saved.notes,"From draft");
  assert.deepEqual(names(saved),["Edited block","Edited owner"]);
  assert.equal(await restore({separate:true,session,bundle:A.clone(bundle),copy:{project:bare}}),null);
  assert.deepEqual(names(replaced),["Edited block","Edited owner"]);
  for(const result of [saved,replaced]){
    const layout=WaffleFormat2Model.fromEditor(result).files.find(row=>row.path.endsWith("Edited block.wblock"));
    assert.ok(layout,"saving the recovered project writes the block as an owner file");
    const reopened=WaffleFormat2Model.parse(WaffleFormat2.serialize(layout.file),{kind:"block"});
    assert.equal(WaffleFormat2Model.block(reopened).name,"Edited block");
  }
}
// Review of #577, P2: a recovery is never blocked by board revisions. A draft holds the chunks no saved pack held when
// it was written; if the folder has since lost them (another window undid a release and saved), the draft's revision
// whose chunks are gone is left out with a note, the folder's saved revisions stay as saved, and the rest saves.
async function recoverRevisions() {
  for (const m of ["i18n","model","source-file","sexpr","zip","format-2-models","zipjs-deflate","revisions","format-2-codec","format-2-units","format-2-values","format-2-model","leave-project","folder-project","folder-project-ui"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const A=Waffle, RV=WaffleRevisions;
  // Saved: Rev A released. The draft: Rev A obsolete, Rev B released, its chunks partly in the draft.
  const saved=A.project("Draft revisions"); saved.id="p1";
  RV.start(saved,{letter:"A",date:"2026-12-01"}); RV.freeze(saved,{date:"2026-12-01",time:1});
  const drafted=A.clone(saved);
  RV.setStatus(drafted,"A","obsolete");
  RV.newFrom(drafted,null,{date:"2026-12-02"}); drafted.documents[1].items.push({id:"t1",kind:"track",points:[[0,0],[5,0]],width:.2,layer:"Top",net:"N"});
  RV.freeze(drafted,{date:"2026-12-02",time:2});
  const savedRevisions=A.clone(saved.revisions);
  for (const [lost,why] of [[false,"the draft holds Rev B's chunks"],[true,"Rev B's chunks are gone"]]) {
    const {documents,library,blobs,revisionStore,...settings}=A.clone(drafted);
    const chunks=Object.fromEntries(Object.entries(revisionStore).filter(([h])=>!saved.revisionStore[h]));
    if (lost) for (const h of Object.keys(chunks).slice(0,1)) delete chunks[h];
    const bundle={header:{settings:{value:{...settings,revisionStore:chunks}}},rows:[],originals:[]};
    const project=A.clone(saved), session={project,savedRevisions:()=>A.clone(savedRevisions),revisionStore:async()=>project.revisionStore};
    const notes=[];
    let revision=0;
    const host={project:()=>project,revision:()=>revision,edit:fn=>fn(),info:m=>notes.push(m),replaceProject:async()=>true,markUnsaved(){}};
    const restore=await captureRestore(host,()=>session);
    assert.equal(await restore({separate:false,session,bundle}),false,"released projects refuse in-place recovery");
    assert.deepEqual(project,saved);
    RV.newFrom(project,null);
    const pending=restore({separate:false,session,bundle});
    revision++;
    assert.equal(await pending,false,"an edit during revision loading stops recovery");
    assert.deepEqual(project.revisions,savedRevisions);
    assert.equal(await restore({separate:false,session,bundle}),true,why);
    assert.deepEqual(project.revisions.map(r=>r.letter+" "+r.status),lost?["A obsolete"]:["A obsolete","B released"],why);
    assert.equal(RV.canon({...project.revisions[0],status:"released"}),RV.canon(savedRevisions[0]),why+": Rev A is the saved one, only its status changed");
    assert.deepEqual(notes,lost?["Rev B is a draft again: its frozen copy could not be read. The other changes are recovered."]:[],why);
    RV.packPlan(project,[]); // the recovered project saves
    WaffleFormat2Model.fromEditor(project);
    if (lost) {
      // The folder has no revisions, and the separate copy's draft names one whose chunks are missing.
      const copy={project:A.project("Copy")}, lazy=globalThis.WaffleLazy, store=WaffleRevisionStore;
      notes.length=0;
      delete globalThis.WaffleRevisionStore;
      delete globalThis.WaffleRevisions;
      globalThis.WaffleLazy={async need(name){
        assert.equal(name,"WaffleRevisionStore");
        return globalThis.WaffleRevisionStore=store;
      }};
      try {
        const draft={...bundle,header:{settings:{value:{...settings,revisions:[settings.revisions[1]],revisionStore:{}}}}};
        await restore({separate:true,session,bundle:draft,copy});
        assert.deepEqual(copy.project.revisions,[]);
        assert.match(notes.at(-1),/Recovered without Rev B/);
      } finally {
        globalThis.WaffleLazy=lazy;
        globalThis.WaffleRevisionStore=store;
        globalThis.WaffleRevisions=RV;
      }
    }
  }
}
// A document can have identical saved bytes before and after release. Only the
// original working draft may accept its private edit in place.
async function recoverReleasedDraft(letter,expected,issued) {
  for (const m of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","folder-project"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const design=Waffle.project("Private edit"), store=shelf(), RV=WaffleRevisionStore;
  RV.start(design,{letter,notes:"Initial notes"});
  const board=design.documents.find(d=>d.kind==="pcb");
  let active,recovered;
  const host={project:()=>active.project,edit:()=>assert.fail("stale edit"),replaceProject:async p=>{recovered=p;return true;}};
  const restoreDraft=await captureRestore(host,()=>active);
  function files(project,previous) {
    const model=WaffleFormat2Model.fromEditor(project,{manifestPath:"Board.waffle",entryDocument:board.id});
    const source=new Map(previous);
    for (const row of model.files) if (row.path===model.manifestPath || !source.has(row.path))
      source.set(row.path,WaffleFormat2.serialize(row.file));
    for (const asset of model.assets) source.set(asset.path,asset.bytes);
    return source;
  }
  async function open(source) {
    const folder=WaffleBrowserProject.create("Board.waffle",source);
    const engine=WaffleFolderProjectEngine.create();
    return WaffleFolderProject.open({...folder,draftScope:"same folder",temporary:false},{host:folder.host,draftStore:store,restoreDraft,
      workerFactory:()=>({run:(op,args,read,readBatch)=>engine.run({op,...args,read,readBatch}),close(){}})});
  }
  const source=files(design),writer=await open(source),reader=await open(source);
  const item={id:"private",kind:"track",points:[[0,0],[5,0]],width:.2,layer:"Top",net:"N"};
  writer.project.documents.find(d=>d.id===board.id).items.push(item);
  writer.record([{id:board.id,kind:"pcb",put:[item]}]);
  // The folder issued D after the private window opened, then relabelled back to A.
  if (issued) {
    RV.relabel(design,"working",issued);
    RV.relabel(design,"working",letter);
  }
  RV.freeze(design);
  const released=await open(files(design,source));
  try {
    for (const settings of [false,true]) {
      if (settings) {
        RV.setNotes(writer.project,"Private notes");
        writer.record([{id:design.id,kind:"project",settings:WaffleFolderProject.projectSettings(writer.project)}]);
      }
      await writer.flushDrafts({required:true});
      active=reader;
      const [offer]=await reader.listDrafts();
      assert.equal(offer.state,"matches");
      const id=reader.project.revision.id;
      assert.equal(released.project.revision.id,id);
      reader.project.revision.id="another-id";
      await assert.rejects(reader.resolveDraft(offer,"restore"),/separately/);
      reader.project.revision.id=id;
      active=released;
      assert.equal((await released.listDrafts())[0].state,"changed");
      await assert.rejects(released.resolveDraft(offer,"restore"),/separately/);
      assert.equal(released.dirty,false);
      await released.resolveDraft(offer,"separate");
      Waffle.validate(recovered);
      assert.equal(recovered.revision.status,"draft");
      assert.equal(recovered.revision.letter,expected);
      assert.equal(recovered.revision.from,design.revision.letter);
      assert.equal(recovered.revision.fromId,id);
      assert.notEqual(recovered.revision.id,id);
      assert.equal(recovered.revision.notes,settings?"Private notes":"Initial notes");
      assert.ok(recovered.documents.find(d=>d.id===board.id).items.some(i=>i.id===item.id));
      assert.deepEqual(recovered.revisions,released.project.revisions);
      const reopened=await open(files(recovered));
      try {
        assert.deepEqual(reopened.project.revision,recovered.revision);
        await reopened.revisionStore();
        RV.newFrom(reopened.project,null);
        assert.deepEqual(reopened.project.revisions[0],released.project.revisions[0]);
        assert.equal(reopened.project.revisions[1].status,"draft");
      } finally { await reopened.close(); }
      assert.ok(writer.modified(board.id));
      if (settings) {
        offer.head.settings.value.revision.id="different";
        assert.equal((await reader.listDrafts())[0].state,"changed");
        offer.head.settings.value.revision.id=id;
      }
      delete offer.head.workingId;
      assert.equal((await reader.listDrafts())[0].state,"changed","legacy draft needs a separate copy");
    }
  } finally { for (const session of [writer,reader,released]) await session.close(); }
}
// A private draft written while Don't Save takes a document's edits back keeps none of them.
async function discardDuringDraft() {
  for (const m of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","folder-project"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const design=Waffle.project("Private discard"), store=shelf(), board=design.documents.find(d=>d.kind==="pcb");
  const model=WaffleFormat2Model.fromEditor(design,{entryDocument:board.id});
  const folder=WaffleBrowserProject.create(model.manifestPath,new Map(model.files.map(row=>[row.path,WaffleFormat2.serialize(row.file)])),{temporary:false});
  const engine=WaffleFolderProjectEngine.create();
  let duringSnapshot;
  const session=await WaffleFolderProject.open({...folder,draftScope:"discard during draft"},{host:folder.host,draftStore:store,
    workerFactory:()=>({async run(op,args,read,readBatch) {
      const result=await engine.run({op,...args,read,readBatch});
      if (op==="draftOwners" && duringSnapshot) { const run=duringSnapshot; duringSnapshot=null; await run(); }
      return result;
    },close(){}})});
  try {
    const live=session.project.documents.find(d=>d.id===board.id);
    const item={id:"discarded",kind:"track",points:[[0,0],[5,0]],width:.2,layer:"Top",net:""};
    live.items.push(item);
    session.record([{id:board.id,kind:"pcb",put:[item]}]);
    duringSnapshot=async () => assert.equal(await session.discardDocument(board.id,() => {
      live.items.splice(live.items.indexOf(item),1);
      session.record([{id:board.id,kind:"pcb",remove:[item.id]}]);
      return true;
    }),true);
    await session.flushDrafts({required:true});
    assert.equal(duringSnapshot,null);
    assert.ok(!session.dirty);
    assert.deepEqual([...store.data.values()].flatMap(entry=>[...entry.members.keys()]),[],"the private draft keeps no discarded edit");
  } finally { await session.close(); }
}
// A revision released here and not saved keeps its chunks in the private draft after another window's save changed the
// pack list (they are held until the revisions are read again).
async function heldChunksInDraft() {
  for (const m of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","revision-store","folder-project"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const RV=WaffleRevisionStore, design=Waffle.project("Held chunks"), board=design.documents.find(d=>d.kind==="pcb"), store=shelf();
  const model=WaffleFormat2Model.fromEditor(design,{entryDocument:board.id});
  const folder=WaffleBrowserProject.create(model.manifestPath,new Map(model.files.map(row=>[row.path,WaffleFormat2.serialize(row.file)])),{temporary:false});
  async function open(drafted) {
    const engine=WaffleFolderProjectEngine.create();
    const session=await WaffleFolderProject.open(drafted?{...folder,draftScope:"held chunks"}:folder,{host:folder.host,draftStore:drafted?store:undefined,
      workerFactory:()=>({run:(op,args,read,readBatch)=>engine.run({op,...args,read,readBatch}),close(){}})});
    await session.requireClosure({purpose:"test"});
    await session.revisionStore();
    return session;
  }
  const change=(session,fn) => { fn(session.project); session.record([{id:session.project.id,kind:"project",settings:WaffleFolderProject.projectSettings(session.project)}]); };
  const one=await open(false);
  change(one,p=>RV.start(p,{}));
  for (let n=0;n<2;n++) { const files=await one.designFiles(); change(one,p=>RV.newFrom(p,null,{files})); }
  await one.save({all:true});
  const two=await open(true), [a,b]=RV.list(two.project).filter(r=>r.id!==two.project.revision.id);
  try {
    change(two,p=>RV.freezeEntry(p,a.id));
    const unsaved=Object.keys(two.project.revisionStore).filter(h=>!(one.project.revisionStore||{})[h]);
    assert.ok(unsaved.length,"the release here made chunks no saved pack holds");
    change(one,p=>RV.freezeEntry(p,b.id));
    await one.save({all:true});
    await two.synchronize([],true);
    assert.ok(!two.project.revisionStore && two.dirty,"the pack list changed: the chunks are held, unsaved");
    await two.flushDrafts({required:true});
    const kept=Object.keys([...store.data.values()][0].head.settings.value.revisionStore||{});
    assert.deepEqual(unsaved.filter(h=>!kept.includes(h)),[],"the private draft keeps every unsaved chunk");
  } finally { await two.close(); await one.close(); }
}
async function main() {
  require("../../app/shell/problems-diagnostics/diagnostics.js");
  const recording = WaffleDiagnostics.startPerformance();
  const counts = component => WaffleDiagnostics.performanceSnapshot().rows.find(row => row.component === component)?.counts;
  const store = shelf(), disk = new Map([["s1","original"]]), diagnostics = [];
  let seq = 0;
  function window(scope="physical folder one") {
    const rows = new Map(), work = new Map(), visited = [], acks = new Map();
    let recovery;
    const editor = D.bind({scope,projectId:"copyable-id",store,diagnose:e=>diagnostics.push(e),
      cursor:() => ({rows:[...rows.values()],current:()=>true}),
      snapshot:async changes => {visited.push(changes.map(x=>x.id));
        return {rows:changes.map(r=>({...r,owner:{id:r.id,working:r.desiredHash},originals:[]})),assets:[]};},
      classify:async h => h.rows.every(r=>r.desiredHash===disk.get(r.id)) ? "saved" :
        h.rows.every(r=>!rows.has(r.id) && r.baseHash===disk.get(r.id)) ? "matches" : "changed",
      restore:(b,separate) => {
        recovery = b;
        if (separate) return;
        for (const row of b.rows) put(row.id,row.owner.working);
        const captured=[...rows.values()];
        return ()=>captured.every(r=>(acks.get(r.id)||0)>=r.seq);
      }});
    function put(id,value) {work.set(id,value);rows.set(id,{id,seq:++seq,baseHash:disk.get(id),desiredHash:value});editor.changed();}
    function saved(id) {const row=rows.get(id);disk.set(id,row.desiredHash);acks.set(id,row.seq);rows.delete(id);editor.changed(true);}
    return {editor,put,saved,rows,work,visited,get recovery(){return recovery;}};
  }
  const a=window(), b=window(), copy=window("equally named different directory");
  assert.deepEqual(a.editor.metrics(),{writes:0,pending:false,error:undefined});
  a.put("s1","A");b.put("s1","B");await Promise.all([a.editor.flush(),b.editor.flush()]);
  assert.equal(counts("autosave").completed,2);
  assert.equal(counts("autosave").durable,0,"private draft transactions do not claim a native Save receipt");
  assert.equal(store.data.size,2);assert.equal(a.rows.size,1);assert.equal(disk.get("s1"),"original");
  assert.deepEqual(await copy.editor.list(),[]);assert.equal(copy.editor.metrics().writes,0);
  const afterCrash=window();let offers=await afterCrash.editor.list();
  assert.deepEqual(offers.map(o=>o.state),["matches","matches"]);
  assert.notEqual(offers[0].head.writer,offers[1].head.writer);
  await afterCrash.editor.decide(offers[0],"keep");assert.equal(store.data.size,2);
  a.put("s1","newer A");await a.editor.flush();
  // (The newest draft is listed first, and either window can have written last.)
  const offered=value=>offers.find(o=>o.head.rows[0].desiredHash===value);
  await assert.rejects(afterCrash.editor.decide(offered("A"),"discard"),/stale/);
  offers=await afterCrash.editor.list();const first=offered("newer A");
  await afterCrash.editor.decide(first,"restore");assert.equal(afterCrash.work.get("s1"),"newer A");
  assert.equal(counts("project").completed,1);
  assert.equal(disk.get("s1"),"original");assert.equal(store.data.size,2);
  afterCrash.saved("s1");await afterCrash.editor.flush();assert.equal(store.data.size,1,"durable Save retires the restored version even before a new local snapshot");
  offers=await afterCrash.editor.list();assert.equal(offers[0].state,"changed");
  await assert.rejects(afterCrash.editor.decide(offers[0],"restore"),/separately/);
  assert.equal(counts("project").cancelled,1);
  await afterCrash.editor.decide(offers[0],"separate");assert.equal(afterCrash.recovery.rows[0].owner.working,"B");
  assert.equal(disk.get("s1"),"newer A");assert.equal(store.data.size,1);
  await afterCrash.editor.decide(offers[0],"discard");assert.equal(store.data.size,0);
  b.put("s1","after discard");await b.editor.flush();assert.equal(store.data.size,1,"a still-open tab can recover after its reviewed version was discarded");
  b.put("s2","unsaved sibling");await b.editor.flush();assert.deepEqual(b.visited.at(-1),["s2"]);
  // A previous Save acknowledges an older revision of the same owner during the next edit.
  // The edit's own sequence stays fixed, but its private base must advance to the receipt.
  b.rows.set("s1",{...b.rows.get("s1"),baseHash:"acknowledged predecessor"});
  b.editor.changed(true);await b.editor.flush();assert.deepEqual(b.visited.at(-1),["s1"]);
  assert.equal([...store.data.values()][0].head.rows.find(r=>r.id==="s1").baseHash,"acknowledged predecessor");
  b.put("s1","quota failure");store.fail="Private store is full";
  await assert.rejects(b.editor.flush(),/full/);assert.equal(diagnostics.length,1);assert.equal(b.rows.size,2);
  assert.equal(counts("autosave").failed,1);
  assert.equal([...store.data.values()][0].head.rows.find(r=>r.id==="s1").desiredHash,"after discard");
  store.fail=null;await b.editor.flush();assert.equal([...store.data.values()][0].head.rows.find(r=>r.id==="s1").desiredHash,"quota failure");
  assert.equal(b.editor.metrics().pending,false);
  b.saved("s2");await b.editor.flush();assert.deepEqual([...store.data.values()][0].head.rows.map(r=>r.id),["s1"]);
  await Promise.all([a.editor.close(),b.editor.close(),afterCrash.editor.close(),copy.editor.close()]);
  const prefs = globalThis.WafflePref;
  try {
    globalThis.WafflePref = {get:(name,fallback)=>name === "general.autosave" ? false : fallback};
    const writer = window("detached recovery"), reopened = window("detached recovery");
    const before = disk.get("s1");
    writer.put("s1", "acknowledged detached edit");
    await writer.editor.flush();
    assert.equal(writer.editor.metrics().writes,0);
    await writer.editor.checkpoint();
    const [offer] = await reopened.editor.list();
    assert.equal(offer.state,"matches");
    await reopened.editor.decide(offer,"restore");
    assert.equal(reopened.work.get("s1"),"acknowledged detached edit");
    assert.equal(disk.get("s1"),before);
    writer.saved("s1");
    await writer.editor.checkpoint();
    assert.deepEqual(await reopened.editor.list(),[]);
    assert.equal(writer.editor.metrics().writes,2);
    await Promise.all([writer.editor.close(),reopened.editor.close()]);
  } finally {globalThis.WafflePref = prefs;}
  let now=0;
  const timers=[],set=globalThis.setTimeout,clear=globalThis.clearTimeout,clock=Date.now,power=globalThis.WafflePower;
  const quiet=window("efficiency");
  try {
    globalThis.setTimeout=(f,ms)=>{timers.push(ms);return timers.length;};
    globalThis.clearTimeout=()=>{};
    globalThis.WafflePower={delay:ms=>ms*2}; Date.now=()=>now;
    assert.equal(timers.length,0);
    quiet.put("s3","one");assert.equal(timers.at(-1),3000);
    now=19500;quiet.put("s3","two");assert.equal(timers.at(-1),500,"continuous edits still reach the 20-second maximum");
    await quiet.editor.flush();assert.equal(quiet.editor.metrics().pending,false);
    assert.deepEqual(timers,[3000,500],"clean and idle windows schedule no polling");
  } finally {
    globalThis.setTimeout=set;globalThis.clearTimeout=clear;Date.now=clock;globalThis.WafflePower=power;
    await quiet.editor.close();
  }
  recording.stop();
  await restoreLayoutBlocks();
  await recoverRevisions();
  await recoverReleasedDraft("A","B");
  await recoverReleasedDraft("A","E","D");
  await recoverReleasedDraft("REV-9999","A");
  await recoverReleasedDraft("99999999","A");
  await discardDuringDraft();
  await heldChunksInDraft();
  console.log("PASS private per-window draft lifecycle, durable acknowledgement, covered owners, conflicting bases, live-tab retirement, failed storage and copy isolation");
}
module.exports = {shelf, captureRestore};
if (require.main === module) require("../support/async-suite.cjs")(main);
