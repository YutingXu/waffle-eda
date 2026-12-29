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
  for (const m of ["i18n","model","source-file","zip","format-2-models","zipjs-deflate","revisions","format-2-codec","format-2-units","format-2-values","format-2-model","leave-project","folder-project","folder-project-ui"])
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
  const failuresBefore = WaffleDiagnostics.failures().autosaveFailures;
  b.put("s1","quota failure");store.fail="Private store is full";
  await assert.rejects(b.editor.flush(),/full/);assert.equal(diagnostics.length,1);assert.equal(b.rows.size,2);
  assert.equal(WaffleDiagnostics.failures().autosaveFailures,failuresBefore+1,"failed private draft records an autosave failure");
  assert.equal(counts("autosave").failed,1);
  assert.equal([...store.data.values()][0].head.rows.find(r=>r.id==="s1").desiredHash,"after discard");
  store.fail=null;await b.editor.flush();assert.equal([...store.data.values()][0].head.rows.find(r=>r.id==="s1").desiredHash,"quota failure");
  assert.equal(b.editor.metrics().pending,false);
  assert.equal(b.editor.metrics().error,null);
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
  await restoredSheetSavedElsewhereThenUndone();
  await draftFailureWarningAndDiagnostics();
  await settingsAsASaveWritesThem();
  console.log("PASS private per-window draft lifecycle, durable acknowledgement, covered owners, conflicting bases, live-tab retirement, failed storage and copy isolation");
}
// What the editor holds of a project's settings is not what its file has: lengths are decimals in millimetres, and a field
// can be undefined. A draft with a change of them is offered in the next session and restores, once a save wrote the same
// it is not offered any more, and a draft that cannot be compared is offered with the reason, beside the others.
async function settingsAsASaveWritesThem() {
  const {appFile}=require("../support/app-source-paths.cjs"), fs=require("node:fs"), path=require("node:path");
  for (const m of ["rules","format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","revision-store","folder-project"])
    require(appFile(m+".js"));
  const M=WaffleFormat2Model, clone=v=>JSON.parse(JSON.stringify(v)), notes="Kept in the draft";
  const ruled=Waffle.project("Decimal rules");
  ruled.rules=WaffleRules.normalize({list:[WaffleRules.make("width","Width",{min:.2,preferred:.25,max:2.54})]});
  ruled.outputJobs=[{id:"job",name:"Job",outputs:[{id:"o",kind:"pdf",name:"PDF",options:{scale:.75}}]}];
  WaffleRevisionStore.start(ruled,{letter:"A"}); WaffleRevisionStore.freeze(ruled); WaffleRevisionStore.newFrom(ruled,null);
  const made=M.fromEditor(ruled,{}), files=new Map([...made.files.map(row=>[row.path,WaffleFormat2.serialize(row.file)]),...made.assets.map(a=>[a.path,a.bytes])]);
  // (A project with a release of an older Waffle: its letter is undefined in the editor.)
  const dir=path.join(__dirname,"../fixtures/format-2/instrument"), read=name=>new Uint8Array(fs.readFileSync(path.join(dir,name)));
  const released=M.manifest(M.parse(read("Instrument.waffle"))).members.map(ref=>ref.path);
  for (const [manifestPath,design] of [[made.manifestPath,files],["Instrument.waffle",new Map(["Instrument.waffle",...released].map(name=>[name,read(name)]))]]) {
    const folder=Object.assign(WaffleBrowserProject.create(manifestPath,design,{temporary:false}),{draftScope:"decimals"}), store=shelf(), sessions=[];
    const open=async () => {
      const w={}, host={project:()=>w.session.project,info(){},markUnsaved(){},edit(fn) {
        fn();
        w.session.record(w.session.project.documents.map(d=>({id:d.id,kind:d.kind,put:d.items.map(clone)})).concat({id:w.session.project.id,kind:"project",settings:WaffleFolderProject.projectSettings(w.session.project)}),{atomic:true});
        return true;
      }};
      const restoreDraft=await captureRestore(host,()=>w.session), engine=WaffleFolderProjectEngine.create();
      w.session=await WaffleFolderProject.open(folder,{host:{...folder.host,folderClose(){}},draftStore:store,restoreDraft,
        workerFactory:()=>({run:async (op,args,read,readBatch)=>structuredClone(await engine.run({op,...args,read,readBatch})),close(){}})});
      for (const d of w.session.documents()) await w.session.ensureDocument(d.id,{purpose:"test"});
      sessions.push(w.session);
      return Object.assign(w,{host,meaning:()=>clone({...WaffleFolderProject.projectSettings(w.session.project),documents:w.session.project.documents})});
    };
    try {
      const lost=await open();
      lost.host.edit(() => {
        const p=lost.session.project, sheet=p.documents.find(d=>d.kind==="schematic");
        sheet.items.push({id:"wire-1",kind:"wire",points:[[2.54,2.54],[5.08,2.54]]});
        p.notes=notes;
      });
      await lost.session.flushDrafts({required:true});
      const [draft]=[...store.data.values()], next=await open(), [offer,...more]=await next.session.listDrafts();
      assert.deepEqual([offer?.state,more.length],["matches",0],"the draft is offered");
      // A later draft that is damaged hides nothing, and says what is wrong with it.
      const head={...clone(draft.head),writer:"damaged",stamp:"damaged",written:draft.head.written+1,rows:null};
      store.data.set("damaged",{head,members:new Map(),originals:new Map()});
      const offers=await next.session.listDrafts();
      assert.deepEqual(offers.map(o=>[o.head.writer,o.state]),[["damaged","changed"],[draft.head.writer,"matches"]]);
      assert.ok(offers[0].fault && !offers[1].fault);
      store.data.delete("damaged");
      // Settings that a save refuses are kept by their draft alone.
      const {value}=draft.head.settings;
      draft.head.settings.value={...value,savedViews:[{id:"no view"}]};
      assert.equal((await next.session.listDrafts())[0]?.state,"matches");
      draft.head.settings.value=value;
      await next.session.resolveDraft(offer,"restore");
      assert.equal(next.session.project.notes,notes);
      assert.deepEqual(next.meaning(),lost.meaning(),"the draft restores what was lost");
      const kept=new Map(store.data);
      assert.ok((await next.session.save({all:true})).saved);
      await next.session.flushDrafts();
      assert.equal(store.data.size,0,"the save retires the draft");
      // The same draft again: everything in it is in the folder now.
      for (const [key,entry] of kept) store.data.set(key,entry);
      assert.deepEqual((await (await open()).session.listDrafts()).map(o=>o.state),[],"what is saved is not offered");
    } finally { for (const session of sessions) await session.close(); }
  }
}
// Issue #869: restoring a draft that added a sheet, saving that sheet in another window, then undoing
// the restore must never deadlock later drafts, designFiles, save, or copyTo — and must not silently
// delete the sheet the other window saved.
async function restoredSheetSavedElsewhereThenUndone() {
  for (const m of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","revision-store","folder-project"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const clone = v => JSON.parse(JSON.stringify(v));
  const design = Waffle.project("Unread deleted sheet"), board = design.documents.find(d => d.kind === "pcb");
  const model = WaffleFormat2Model.fromEditor(design, {entryDocument: board.id});
  const baseFolder = WaffleBrowserProject.create(model.manifestPath, new Map(model.files.map(row => [row.path, WaffleFormat2.serialize(row.file)])), {temporary: false});
  const folder = Object.assign(baseFolder, {draftScope: "unread-deleted-869"});
  const host = {...folder.host, folderClose() {}};
  const store = shelf();
  async function openWin() {
    let session, undoFn, redoFn, recovered;
    const restoreDraft = await captureRestore({
      project: () => session.project, info() {}, markUnsaved() {}, touchedAll: null,
      replaceProject: async p => { recovered = p; return true; },
      edit(fn) {
        const beforeIds = new Set(session.project.documents.map(d => d.id));
        const beforeDefs = new Set(session.project.library.map(d => d.id));
        fn();
        const added = session.project.documents.filter(d => !beforeIds.has(d.id)).map(clone);
        const addedDefs = session.project.library.filter(d => !beforeDefs.has(d.id)).map(clone);
        session.record([
          ...added.map(d => ({id: d.id, kind: d.kind, owner: clone(d), name: d.name, deleted: false})),
          ...addedDefs.map(d => ({id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false}))
        ], {atomic: true});
        undoFn = () => {
          for (const d of added) {
            const i = session.project.documents.findIndex(x => x.id === d.id);
            if (i >= 0) session.project.documents.splice(i, 1);
          }
          for (const d of addedDefs) {
            const i = session.project.library.findIndex(x => x.id === d.id);
            if (i >= 0) session.project.library.splice(i, 1);
          }
          session.record([
            ...added.map(d => ({id: d.id, kind: d.kind, deleted: true})),
            ...addedDefs.map(d => ({id: d.id, kind: "library", deleted: true}))
          ], {atomic: true, restored: true});
        };
        redoFn = () => {
          for (const d of added) session.project.documents.push(clone(d));
          for (const d of addedDefs) session.project.library.push(clone(d));
          session.record([
            ...added.map(d => ({id: d.id, kind: d.kind, owner: clone(d), name: d.name, deleted: false})),
            ...addedDefs.map(d => ({id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false}))
          ], {atomic: true, restored: true});
        };
        return true;
      }
    }, () => session);
    const engine = WaffleFolderProjectEngine.create();
    session = await WaffleFolderProject.open(folder, {host, draftStore: store, restoreDraft,
      workerFactory: () => ({run: (op, args, read, readBatch) => engine.run({op, ...args, read, readBatch}), close() {}})});
    await session.requireClosure({purpose: "test"});
    return {session, undo: () => undoFn(), redo: () => redoFn(), get recovered() { return recovered; }};
  }
  const w1 = await openWin(), w2 = await openWin();
  try {
    // Window 2 adds Sheet 2 and writes a private draft (without saving yet).
    const s2 = {...Waffle.sheet("schematic", "Sheet 2"), id: "sheet-2-869"};
    s2.items.push({id: "w1", kind: "wire", points: [[0, 0], [10, 0]]});
    w2.session.project.documents.push(s2);
    w2.session.record([{id: s2.id, kind: "schematic", owner: clone(s2), name: s2.name, deleted: false}], {atomic: true});
    await w2.session.flushDrafts({required: true});

    // Window 1 restores the draft (Sheet 2 is live & dirty in w1, not in saved/owners).
    const [offer] = await w1.session.listDrafts();
    assert.equal(offer.state, "matches");
    await w1.session.resolveDraft(offer, "restore");
    assert.ok(w1.session.project.documents.some(d => d.id === s2.id));

    // Window 2 edits Sheet 2 further and saves it to disk.
    const w2Wire = {id: "w2", kind: "wire", points: [[10, 0], [20, 0]]};
    s2.items.push(w2Wire);
    w2.session.record([{id: s2.id, kind: "schematic", put: [clone(w2Wire)]}]);
    assert.equal((await w2.session.save({all: true})).saved, true);

    // Window 1 reloads the manifest: Sheet 2 enters outside-change review (not silently skipped).
    await w1.session.synchronize([], true);
    assert.ok(w1.session.conflicts.has(s2.id), "saving the restored sheet in another window raises a conflict in w1");
    await w1.session.requireClosure({purpose: "test"});
    assert.ok(w1.session.conflicts.has(s2.id), "requireClosure keeps the unresolved outside-change conflict");

    // Window 1 undoes the restore: Sheet 2 leaves project.documents and becomes dirty-deleted.
    w1.undo();
    assert.ok(!w1.session.project.documents.some(d => d.id === s2.id), "undo removes Sheet 2 from project.documents");
    assert.equal(w1.session.modified(s2.id), true);

    // Window 1 edits the board: private drafts and designFiles succeed without resurrecting Sheet 2.
    const liveBoard = w1.session.project.documents.find(d => d.id === board.id);
    const track = {id: "t-after-undo", kind: "track", points: [[0, 0], [4, 0]], width: 0.2, layer: "Top", net: ""};
    liveBoard.items.push(track);
    w1.session.record([{id: board.id, kind: "pcb", put: [clone(track)]}]);
    await w1.session.flushDrafts({required: true});
    assert.equal(w1.session.draftMetrics().error, null);
    assert.ok(w1.session.draftMetrics().writes >= 1);
    assert.ok(!w1.session.project.documents.some(d => d.id === s2.id), "draft write does not resurrect undone Sheet 2");
    assert.equal(w1.session.modified(s2.id), true, "draft write preserves dirty-deleted state");

    const planned = await w1.session.designFiles();
    assert.ok(!planned.files.some(f => f.path === "Sheet 2.wsch"), "designFiles omits the undone Sheet 2 cleanly");

    // Save All and Save As refuse with conflict / changed-on-disk instead of throwing "Read ... before removing it"
    // or silently deleting Window 2's saved Sheet 2.
    await assert.rejects(w1.session.save({all: true}), /Resolve the changed file before saving/);
    await assert.rejects(w1.session.copyTo("Copy.waffle"), /Sheet 2\.wsch changed on disk/);
    const diskClosure = await w2.session.requireClosure({saved: true, purpose: "test"});
    const diskS2 = diskClosure.project.documents.find(d => d.id === s2.id);
    assert.deepEqual(diskS2?.items.map(i => i.id).sort(), ["w1", "w2"], "Window 2's saved Sheet 2 stays intact on disk");

    // A crashed window's draft recovers Window 1's board edit as a separate copy without deleting Sheet 2 on disk.
    const visitor = await openWin();
    try {
      const [w1Offer] = await visitor.session.listDrafts();
      assert.equal(w1Offer.state, "changed", "draft with undone Sheet 2 is offered as a separate copy, not in-place delete");
      await visitor.session.resolveDraft(w1Offer, "separate");
      assert.ok(visitor.recovered.documents.find(d => d.id === board.id).items.some(i => i.id === track.id));
    } finally { await visitor.session.close(); }

    // Redo restore, edit Sheet 2, undo again, then accept disk version and save cleanly.
    w1.redo();
    const redoS2 = w1.session.project.documents.find(d => d.id === s2.id);
    const w3Wire = {id: "w3", kind: "wire", points: [[0, 5], [5, 5]]};
    redoS2.items.push(w3Wire);
    w1.session.record([{id: s2.id, kind: "schematic", put: [clone(w3Wire)]}]);
    await w1.session.flushDrafts({required: true});
    assert.equal(w1.session.draftMetrics().error, null);

    w1.undo();
    await w1.session.flushDrafts({required: true});
    assert.equal(w1.session.draftMetrics().error, null);

    // Resolving with disk installs Window 2's saved Sheet 2, then Save All and Copy succeed.
    await w1.session.resolveConflict(s2.id, "disk");
    assert.equal(w1.session.conflicts.size, 0);
    assert.deepEqual(w1.session.project.documents.find(d => d.id === s2.id).items.map(i => i.id).sort(), ["w1", "w2"]);
    assert.equal((await w1.session.save({all: true})).saved, true);
    const copy = await w1.session.copyTo("Copy.waffle");
    assert.ok(copy.plan.some(p => p.path === "Sheet 2.wsch"), "copy includes Sheet 2 after resolving conflict");

    // Verify keeping local changes after redo also resolves and saves cleanly.
    const w3 = await openWin(), s3 = {...Waffle.sheet("schematic", "Sheet 3"), id: "sheet-3-869"};
    s3.items.push({id: "w10", kind: "wire", points: [[0, 0], [6, 0]]});
    try {
      w2.session.project.documents.push(s3);
      w2.session.record([{id: s3.id, kind: "schematic", owner: clone(s3), name: s3.name, deleted: false}], {atomic: true});
      await w2.session.flushDrafts({required: true});
      const s3Offer = (await w3.session.listDrafts()).find(o => o.head.rows.some(r => r.id === s3.id));
      await w3.session.resolveDraft(s3Offer, "restore");
      assert.equal((await w2.session.save({all: true})).saved, true);
      await w3.session.synchronize([], true);
      w3.undo();
      w3.redo();
      const redoS3 = w3.session.project.documents.find(d => d.id === s3.id);
      const localWire = {id: "w11", kind: "wire", points: [[0, 4], [4, 4]]};
      redoS3.items.push(localWire);
      w3.session.record([{id: s3.id, kind: "schematic", put: [clone(localWire)]}]);
      await w3.session.resolveConflict(s3.id, "keep");
      assert.equal((await w3.session.save({all: true})).saved, true);
      const finalDisk = await w2.session.requireClosure({saved: true, purpose: "test"});
      assert.ok(finalDisk.project.documents.find(d => d.id === s3.id).items.some(i => i.id === "w11"));
    } finally { await w3.session.close(); }

    // Restored draft adding both a new sheet and a new library definition -> other window saves -> reload -> undo:
    // requireClosure({purpose: "release"}) + designFiles() must succeed cleanly without failing on the unread-deleted definition.
    const w4 = await openWin(), def4 = {id: "def-part-869", name: "Part 869", symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1"}]},
      footprint: {name: "Part 869", shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}]}};
    const s4 = {...Waffle.sheet("schematic", "Sheet 4"), id: "sheet-4-869"};
    s4.items.push({id: "u-869", kind: "part", ref: "U99", value: "", def: def4.id, x: 1, y: 1, angle: 0, layer: "Top", pinNets: {}});
    try {
      await w2.session.synchronize([], true);
      w2.session.project.library.push(def4);
      w2.session.project.documents.push(s4);
      w2.session.record([
        {id: def4.id, kind: "library", owner: clone(def4), name: def4.name, deleted: false},
        {id: s4.id, kind: "schematic", owner: clone(s4), name: s4.name, deleted: false}
      ], {atomic: true});
      await w2.session.flushDrafts({required: true});
      const s4Offer = (await w4.session.listDrafts()).find(o => o.head.rows.some(r => r.id === s4.id));
      await w4.session.resolveDraft(s4Offer, "restore");
      assert.equal((await w2.session.save({all: true})).saved, true);
      await w4.session.synchronize([], true);
      w4.undo();
      await w4.session.flushDrafts({required: true});
      assert.equal(w4.session.draftMetrics().error, null);
      await w4.session.requireClosure({purpose: "release"});
      const planned4 = await w4.session.designFiles();
      assert.ok(!planned4.files.some(f => f.path === "Sheet 4.wsch" || f.path.includes(def4.id)), "designFiles omits both undone sheet and unread-deleted library definition");
    } finally { await w4.session.close(); }

    // copyTo() on an unread-dirty document with no conflict queued yet (undo before reload -> reload lists sheet unread
    // -> redo & undo) schedules an unattended synchronize so the outside-change conflict surfaces for review.
    const w5 = await openWin(), s5 = {...Waffle.sheet("schematic", "Sheet 5"), id: "sheet-5-869"};
    s5.items.push({id: "w50", kind: "wire", points: [[0, 0], [5, 0]]});
    try {
      await w2.session.synchronize([], true);
      w2.session.project.documents.push(s5);
      w2.session.record([{id: s5.id, kind: "schematic", owner: clone(s5), name: s5.name, deleted: false}], {atomic: true});
      await w2.session.flushDrafts({required: true});
      const s5Offer = (await w5.session.listDrafts()).find(o => o.head.rows.some(r => r.id === s5.id));
      await w5.session.resolveDraft(s5Offer, "restore");
      assert.equal((await w2.session.save({all: true})).saved, true);
      w5.undo(); // Undo before reload: dirty clears because Sheet 5 is not yet in membership.
      await w5.session.synchronize([], true); // Lists Sheet 5 unread with no conflict.
      assert.equal(w5.session.conflicts.size, 0);
      w5.redo();
      w5.undo();
      assert.equal(w5.session.conflicts.size, 0);
      const surfaced = new Promise(resolve => {
        const off = w5.session.on((ev, detail) => {
          if (ev === "outside" && detail.conflicts?.some(c => c.id === s5.id)) { off(); resolve(true); }
        });
      });
      await assert.rejects(w5.session.copyTo("Copy.waffle"), /Sheet 5\.wsch changed on disk/);
      assert.equal(await surfaced, true, "copyTo queues an unattended reload to surface the conflict for review");
      assert.ok(w5.session.conflicts.has(s5.id));
    } finally { await w5.session.close(); }

    // Manifest-only reload (uncertain=false) when an already-listed unread document becomes dirty via redo/undo
    // also pulls that document into outside-change review through the shared unreadListedDoc predicate.
    const w6 = await openWin(), s6 = {...Waffle.sheet("schematic", "Sheet 6"), id: "sheet-6-869"};
    s6.items.push({id: "w60", kind: "wire", points: [[0, 0], [5, 0]]});
    try {
      await w2.session.synchronize([], true);
      w2.session.project.documents.push(s6);
      w2.session.record([{id: s6.id, kind: "schematic", owner: clone(s6), name: s6.name, deleted: false}], {atomic: true});
      await w2.session.flushDrafts({required: true});
      const s6Offer = (await w6.session.listDrafts()).find(o => o.head.rows.some(r => r.id === s6.id));
      await w6.session.resolveDraft(s6Offer, "restore");
      assert.equal((await w2.session.save({all: true})).saved, true);
      w6.undo();
      await w6.session.synchronize([], true); // Sheet 6 is now listed unread in w6 with no conflict.
      assert.equal(w6.session.conflicts.size, 0);
      w6.redo();
      w6.undo();
      w2.session.project.notes = "Manifest bump";
      w2.session.record([{id: w2.session.project.id, kind: "project", settings: WaffleFolderProject.projectSettings(w2.session.project)}]);
      assert.equal((await w2.session.save({all: true})).saved, true);
      await w6.session.synchronize([w6.session.manifestPath], false);
      assert.ok(w6.session.conflicts.has(s6.id), "manifest-only reload pulls already-listed unread dirty doc into review");
    } finally { await w6.session.close(); }
  } finally {
    await w1.session.close();
    await w2.session.close();
  }
}
// Persistent draft-failure warning in the window (WaffleRecover.warning / hideWarning) and diagnostics recording.
async function draftFailureWarningAndDiagnostics() {
  for (const m of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","folder-project","folder-project-ui"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const design = Waffle.project("Draft warning"), board = design.documents.find(d => d.kind === "pcb");
  const model = WaffleFormat2Model.fromEditor(design, {entryDocument: board.id});
  const folder = Object.assign(
    WaffleBrowserProject.create(model.manifestPath, new Map(model.files.map(row => [row.path, WaffleFormat2.serialize(row.file)])), {temporary: false}),
    {draftScope: "draft-warning-869"});
  const store = shelf();
  const prevDoc = globalThis.document, prevRecover = globalThis.WaffleRecover, prevUndo = globalThis.WaffleUndoStore,
    prevJournal = globalThis.WaffleJournal, prevLazy = globalThis.WaffleLazy, prevRaf = globalThis.requestAnimationFrame;
  const warnings = [], owners = [], hiddenOwners = [];
  let hides = 0, activeSession = null, adoptClose = null, lazyResolve = null;
  const recoverMock = {
    warning(_a, _h, text, owner) { warnings.push(text); owners.push(owner); },
    hideWarning(owner) { hides++; hiddenOwners.push(owner); }
  };
  try {
    globalThis.document = {body: {}, visibilityState: "visible", addEventListener() {}, removeEventListener() {}};
    globalThis.WaffleRecover = recoverMock;
    globalThis.WaffleLazy = {...prevLazy, boardRenderers: () => []};
    globalThis.WaffleUndoStore = {onAuthored: () => () => {}, reconcile: () => 0};
    globalThis.WaffleJournal = {currentInstance: () => ({settleLater() {}})};
    globalThis.requestAnimationFrame = () => 0;
    const host = {
      project: () => activeSession?.project, revision: () => 0, authoredRevision: () => 0,
      isStarter: () => true, isDirty: () => false, fileSession: () => ({}),
      info() {}, act() {}, prepareWorkbench: async () => {}
    };
    const ctx = {
      project: () => activeSession?.project, current: () => activeSession?.activeId,
      host: () => host, session: () => activeSession, derived: () => false,
      info() {}, dirty() {}, pending() {}, saving() {}, updated() {}, explorer() {}, outside: fn => fn(),
      leave: () => ({ask: async () => true, current: () => true, ready: async () => true, commit() {}, cancel() {}}),
      adopt(session, close) { activeSession = session; adoptClose = close; }
    };
    const engine = WaffleFolderProjectEngine.create();
    const openSession = async () => {
      const prevFP = globalThis.WaffleFolderProject;
      globalThis.WaffleFolderProject = {...prevFP, open: (f, opts) => prevFP.open(f, {...opts, draftStore: store,
        workerFactory: () => ({run: (op, args, read, readBatch) => engine.run({op, ...args, read, readBatch}), close() {}})})};
      try {
        assert.equal(await WaffleFolderProjectUI.open({...folder, host: {...folder.host, folderAdopt: async () => true}}, ctx), true);
      } finally { globalThis.WaffleFolderProject = prevFP; }
    };
    await openSession();
    const session = activeSession;
    const live = session.project.documents.find(d => d.id === board.id);
    const edit = id => {
      const t = {id, kind: "track", points: [[0, 0], [3, 0]], width: 0.2, layer: "Top", net: ""};
      live.items.push(t);
      session.record([{id: board.id, kind: "pcb", put: [t]}]);
    };
    // 1. Failing draft records autosaveFailure and shows persistent warning naming the reason.
    const beforeCount = WaffleDiagnostics.failures().autosaveFailures;
    store.fail = "Storage quota exceeded";
    edit("t-fail-1");
    await assert.rejects(session.flushDrafts({required: true}), /Storage quota exceeded/);
    assert.equal(WaffleDiagnostics.failures().autosaveFailures, beforeCount + 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Storage quota exceeded/);
    assert.equal(owners[0], session, "folder warning is scoped to its session owner");
    // Identical repeated failure does not spam diagnostics or warning updates.
    edit("t-fail-2");
    await assert.rejects(session.flushDrafts({required: true}), /Storage quota exceeded/);
    assert.equal(WaffleDiagnostics.failures().autosaveFailures, beforeCount + 1);
    assert.equal(warnings.length, 1);
    // 2. Switching away (parking) hides the warning; switching back shows it again.
    const parkedEvents = [];
    const offPark = session.on((ev, detail) => { if (ev === "draft-error") parkedEvents.push(detail); });
    session.setParked(true);
    assert.equal(hides, 1, "parking hides the draft warning");
    assert.equal(hiddenOwners.at(-1), session, "parking hides only this session's warning");
    assert.equal(parkedEvents.at(-1)?.parked, true, "parking tags its draft-error hide so detached windows keep real errors");
    session.setParked(false);
    offPark();
    assert.equal(warnings.length, 2, "unparking restores the active draft warning");
    assert.match(warnings[1], /Storage quota exceeded/);
    // 3. Recovery clears the persistent warning automatically.
    store.fail = null;
    await session.flushDrafts({required: true});
    assert.equal(hides, 2, "successful draft clears the persistent warning");
    assert.equal(hiddenOwners.at(-1), session);
    assert.equal(session.draftMetrics().error, null);
    // 3b. If a draft error resolves while the session is parked, unparking emits {message: null, unparked: true}
    // for detached window sync without spuriously calling hideWarning again in the main window.
    store.fail = "Temporary full";
    edit("t-fail-park");
    await assert.rejects(session.flushDrafts({required: true}), /Temporary full/);
    const unparkEvents = [];
    const offUnpark = session.on((ev, detail) => { if (ev === "draft-error") unparkEvents.push(detail); });
    session.setParked(true);
    const hidesAfterPark = hides;
    store.fail = null;
    await session.flushDrafts({required: true});
    session.setParked(false);
    offUnpark();
    assert.deepEqual(unparkEvents.at(-1), {message: null, unparked: true}, "unpark emits clear after recovery while parked");
    assert.equal(hides, hidesAfterPark, "main window does not double-hide an already parked warning on unpark");
    // 4. Stale async WaffleRecover load after close does not resurrect a warning.
    delete globalThis.WaffleRecover;
    globalThis.WaffleLazy = {...prevLazy, need: name => name === "WaffleRecover" ? new Promise(r => { lazyResolve = r; }) : prevLazy.need(name)};
    store.fail = "Disk locked";
    edit("t-fail-3");
    await assert.rejects(session.flushDrafts({required: true}), /Disk locked/);
    const beforeClose = warnings.length;
    await adoptClose();
    activeSession = null;
    lazyResolve?.(recoverMock);
    await Promise.resolve();
    assert.equal(warnings.length, beforeClose, "late WaffleRecover load after project close does not show stale warning");

    // 5. Real WaffleRecover.warning / hideWarning isolates independent owners (autosave vs folder session).
    const prevNavCommon = globalThis.WaffleNavCommon, prevKit = globalThis.WaffleUIKit, prevToast = globalThis.WaffleToast;
    try {
      const children = [];
      const makeEl = (tag, text, cls) => {
        const node = {
          tag, textContent: text ?? "", className: cls || "", dataset: {}, children: [], isConnected: false,
          setAttribute() {}, classList: {add() {}},
          append(...items) { for (const x of items) { this.children.push(x); if (this.isConnected) x.isConnected = true; } },
          remove() { this.isConnected = false; const i = children.indexOf(this); if (i >= 0) children.splice(i, 1); },
          querySelector(sel) {
            const clsName = sel.slice(1);
            const walk = n => (n.className || "").split(" ").includes(clsName) ? n : n.children.map(walk).find(Boolean) || null;
            return walk(this);
          }
        };
        return node;
      };
      globalThis.document = {body: {append(node) { node.isConnected = true; children.push(node); }}};
      globalThis.WaffleNavCommon = {el: makeEl};
      globalThis.WaffleToast = {notice(node, old) { old?.remove(); if (node) globalThis.document.body.append(node); }};
      globalThis.WaffleUIKit = {
        button: (text, {run}) => Object.assign(makeEl("button", text), {onclick: run}),
        notice({text, actions}) {
          const node = makeEl("div"), foot = makeEl("div");
          foot.append(...actions); node.append(makeEl("div", text, "ui-notice-text"), foot);
          return node;
        }
      };
      const recoverPath = require("../support/app-source-paths.cjs").appFile("recover.js");
      delete require.cache[require.resolve(recoverPath)];
      require(recoverPath);
      const R = globalThis.WaffleRecover, autosaveOwner = {id: "autosave"}, folderOwner = {id: "folder"};
      const bar1 = R.warning({}, host, "Autosave quota full", autosaveOwner);
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Autosave quota full");
      assert.equal(children.length, 1);
      // Hiding an unrelated owner leaves autosave's warning untouched.
      R.hideWarning(folderOwner);
      assert.equal(children.length, 1);
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Autosave quota full");
      // Folder warning takes front; autosave succeeding does not hide the folder warning.
      R.warning({}, host, "Folder draft failed", folderOwner);
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Folder draft failed");
      R.hideWarning(autosaveOwner);
      assert.equal(children.length, 1);
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Folder draft failed");
      // Re-raising autosave warning beneath folder warning: parking folder restores autosave's warning.
      R.warning({}, host, "Autosave quota full again", autosaveOwner);
      R.warning({}, host, "Folder draft failed again", folderOwner);
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Folder draft failed again");
      R.hideWarning(folderOwner);
      assert.equal(children.length, 1, "parking folder session restores underlying autosave warning");
      assert.equal(bar1.querySelector(".ui-notice-text").textContent, "Autosave quota full again");
      // Clicking Recover… in a detached mirror window delegates to host.act("recover") for main-window handover.
      const prevWindowClient = globalThis.WaffleProjectWindowClient, acted = [];
      try {
        globalThis.WaffleProjectWindowClient = {isMirror: () => true};
        const mirrorHost = {...host, act: action => acted.push(action)};
        const mirrorBar = R.warning({}, mirrorHost, "Detached draft failed", folderOwner);
        const recoverBtn = mirrorBar.children.at(-1).children.find(b => b.textContent === "Recover…");
        recoverBtn.onclick();
        assert.deepEqual(acted, ["recover"], "Recover… delegates to host.act('recover') in a detached mirror window");
      } finally {
        if (prevWindowClient === undefined) delete globalThis.WaffleProjectWindowClient; else globalThis.WaffleProjectWindowClient = prevWindowClient;
      }
      // Clicking Dismiss clears all active warnings.
      const dismissBtn = bar1.children.at(-1).children.find(b => b.textContent === "Close");
      dismissBtn.onclick({type: "click"});
      assert.equal(children.length, 0, "Close clears the warning bar even when passed a DOM event");
    } finally {
      if (prevNavCommon === undefined) delete globalThis.WaffleNavCommon; else globalThis.WaffleNavCommon = prevNavCommon;
      if (prevKit === undefined) delete globalThis.WaffleUIKit; else globalThis.WaffleUIKit = prevKit;
      if (prevToast === undefined) delete globalThis.WaffleToast; else globalThis.WaffleToast = prevToast;
    }
  } finally {
    if (activeSession) await activeSession.close().catch(() => {});
    globalThis.document = prevDoc;
    if (prevRecover === undefined) delete globalThis.WaffleRecover; else globalThis.WaffleRecover = prevRecover;
    if (prevUndo === undefined) delete globalThis.WaffleUndoStore; else globalThis.WaffleUndoStore = prevUndo;
    if (prevJournal === undefined) delete globalThis.WaffleJournal; else globalThis.WaffleJournal = prevJournal;
    globalThis.WaffleLazy = prevLazy;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
  }
}
module.exports = {shelf, captureRestore};
if (require.main === module) require("../support/async-suite.cjs")(main);
