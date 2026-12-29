"use strict";
// Scope and acknowledgement of the editor's folder session, using the actual save planner and
// exact native ABI shape with a stub codec. Codec/product integration is covered by the workers.
const assert = require("node:assert/strict"), crypto = require("node:crypto");
require("../../app/kernel/format2/source-file.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/format2/format-2-units.js");
require("../../app/kernel/format2/format-2-values.js");
require("../../app/kernel/format2/format-2-model.js");
require("../../app/kernel/format2/format-2-closure.js");
require("../../app/shell/project-io-staging/folder-project-engine.js");
require("../../app/shell/project-io-staging/folder-project.js");
require("../../app/shell/prefs-theme-i18n/i18n.js");
require("../../app/shell/project-io-staging/editor-files.js");
require("../../app/shell/problems-diagnostics/diagnostics.js");

const F = WaffleFolderProjectEngine, C = WaffleFolderProject;
const encode = text => new TextEncoder().encode(text);
const codec = WaffleFormat2;
const make = (header, children) => codec.create({formatVersion: "2.0", ...header}, children);
const model = {
  parse: codec.parse, dependencies: WaffleFormat2Model.dependencies,
  manifest(file) { return {project:{id:file.header.id,name:file.header.name,documents:[],library:[]},
    members:codec.manifestMembers(file),entryDocument:file.header.entryDocument}; },
  manifestField: WaffleFormat2Model.manifestField,
  manifestChanges: WaffleFormat2Model.manifestChanges,
  documentWithDependencies(file,{name}) {
    const items = [...file.records()];
    return {owner:{...file.header,name,items}, dependencies:{libraries:items.filter(r=>r.kind==="part").map(r=>r.def),assets:[]}};
  },
  library(file) { return file.header; },
  manifestEdits(file, project) { return project.name === file.header.name ? {} : {header:{...file.header,name:project.name}}; },
  documentEdits(_, __, {put,remove}) {return {put,remove};},
  createDocument(d) {return make({id:d.id,kind:d.kind},d.items.slice());},
  createLibrary({id,name}) {return make({kind:"library",id,name},[]);},
};
const workerFactory = () => {
  const e = F.create(codec,model);
  return {run:(op,m,read) => e.run({op,...m,read}),close() {}};
};
const hash = b => crypto.createHash("sha256").update(b).digest("hex");
function mock({formatVersion="2.0"} = {}) {
  const paths = new Map(), reads = [], writes = [], leases = new Set(), staged = new Map();
  const manifests = new Set();
  let next = 0, gate, state, readGate;
  const manifest = "Fixture.waffle", doc = i => "Board " + i + ".wpcb";
  const header = {kind:"project",id:"project",name:"Fixture",entryDocument:"doc-1",formatVersion};
  const source = {id:"layout-library",kind:"library",path:"libraries/part.wlib"};
  const owners = Array.from({length:6}, (_, i) => ({id:"doc-"+(i+1),kind:"document",docKind:"pcb",name:"Board "+(i+1),path:doc(i+1)}));
  paths.set(manifest, codec.serialize(make(header,[...owners,source])));
  paths.set(source.path,codec.serialize(make({kind:"library",id:source.id,name:"Fixture part"},[])));
  for (const r of owners) paths.set(r.path,codec.serialize(make({kind:"pcb",id:r.id},[{kind:"part",id:"part-"+r.id,def:source.id,x:0,y:0}])));
  const host = {
    async folderReadLease() { const lease = "lease-"+(++next); leases.add(lease); return {lease}; },
    async folderRead({lease,paths:requested}) {
      assert.ok(leases.has(lease)); reads.push(...requested);
      if (readGate && requested.includes(readGate.path)) await readGate.done;
      if (formatVersion !== "2.0" && !manifests.has(lease)) {
        assert.equal(requested[0],manifest,"a later-version member is scoped by the same lease's manifest");
        manifests.add(lease);
      }
      return {files: requested.filter(path=>paths.has(path)).map(path=>({path,bytes:paths.get(path),length:paths.get(path).length,sha256:hash(paths.get(path))}))};
    },
    async folderRelease({lease}) { assert.ok(leases.delete(lease)); },
    async folderReadAsset({lease,ownerId,assetToken,assetRef,offset,length}) {
      assert.ok(leases.has(lease)); assert.equal(ownerId,"doc-2");
      const bytes = assetToken ? staged.get(assetToken) : paths.get("assets/"+assetRef.sha256);
      const cut = bytes.subarray(offset,offset+length);
      return {data:F.dataOf(cut),offset,length:cut.length,eof:offset+cut.length===bytes.length};
    },
    async folderLocalState({localState:next}) { if (next) state=next; else return state; },
    async folderCommit({plan}) {
      writes.push(plan); if (gate) await gate;
      const result = new Map();
      for (const item of plan) {
        const before = paths.get(item.path), asText = before && new TextDecoder().decode(before);
        assert.equal(item.expected, before ? hash(before) : null);
        if (item.remove) result.set(item.path,null);
        else if (item.assetToken) result.set(item.path,staged.get(item.assetToken));
        else if (item.data) result.set(item.path,F.bytesOf(item));
        else {
          assert.ok(item.splice); assert.equal(item.splice.base,item.expected);
          // All test records use ASCII, so code unit and byte offsets coincide.
          let pos=0,out="";
          for (const edit of item.splice.edits) {out+=asText.slice(pos,edit.offset)+edit.insert; pos=edit.offset+edit.remove;}
          result.set(item.path,encode(out+asText.slice(pos)));
        }
      }
      for (const [path,bytes] of result) if (bytes) paths.set(path,bytes); else paths.delete(path);
      return {saved:true,transaction:"save-"+writes.length,hashes:Object.fromEntries([...result].map(([p,b])=>[p,b?hash(b):null]))};
    },
    async folderClose() {assert.equal(leases.size,0);}
  };
  return {host,paths,reads,writes,manifest,doc,staged,open: {grant:"root", manifest, name:"Fixture"},
    hold(p) { gate=p; },
    // holdRead(path): reads of path wait until the returned release() is called.
    holdRead(path) { let release; readGate = {path,done:new Promise(resolve => release = resolve)}; return () => { readGate = null; release(); }; }};
}
require("../support/async-suite.cjs")(async () => {
  {
    // A library member deleted outside Waffle (its file gone, still listed): the open loads every definition
    // that exists and reports the missing one by the parts that use it and the member they are on.
    const gone = mock(), other = {id:"other-library",kind:"library",path:"libraries/other.wlib"};
    const root = codec.parse(gone.paths.get(gone.manifest));
    gone.paths.set(gone.manifest,codec.serialize(codec.create(root.header,[...root.records(),other])));
    gone.paths.set(other.path,codec.serialize(make({kind:"library",id:other.id,name:"Other part"},[])));
    const board = codec.parse(gone.paths.get(gone.doc(1)));
    gone.paths.set(gone.doc(1),codec.serialize(codec.edit(board,{put:[{kind:"part",id:"d1",ref:"D1",def:other.id,x:4,y:0}]})));
    gone.paths.delete("libraries/part.wlib");
    const p = await C.open(gone.open,{host:gone.host,workerFactory});
    try {
      assert.deepEqual(p.project.library.map(def => def.id),[other.id],"the definition that exists is loaded");
      assert.deepEqual(p.loadedDocument("doc-1")?.items.filter(i => i.kind === "part").map(i => i.def).sort(),["layout-library",other.id],
        "the board opens with every part: the one whose definition is missing draws as a missing definition");
      assert.equal(p.initialDiagnostic,"Board 1.wpcb: part-doc-1 uses library definition layout-library, which is missing from the project folder.");
      await assert.rejects(p.requireClosure({purpose:"compare"}),/Board 1\.wpcb: part-doc-1 uses library definition layout-library/);
    } finally { await p.close(); }
  }
  {
    // Members removed outside in one change (their manifest rows and files, as MCP delete_document writes them).
    // A board without unsaved edits leaves the open project; a library member in use stays live, marked missing
    // (decision 103); boards with unsaved edits stay as documents added here. One event tells all of it, and a
    // repeated watcher event tells nothing again.
    const removed = mock(), p = await C.open(removed.open,{host:removed.host,workerFactory});
    try {
      const told = [], diagnostics = [];
      p.on((kind,detail) => {
        if (kind === "outside") told.push(detail);
        if (kind === "diagnostic") diagnostics.push(detail.message);
      });
      for (const id of ["doc-2","doc-3"]) {
        await p.ensureDocument(id);
        const board = p.loadedDocument(id);
        p.record([{id,kind:"pcb",put:[{...board.items[0],x:7}]}]);
      }
      const root = codec.parse(removed.paths.get(removed.manifest)), gone = new Set(["layout-library","doc-1","doc-2","doc-3"]);
      removed.paths.set(removed.manifest,codec.serialize(codec.create(root.header,[...root.records()].filter(row => !gone.has(row.id)))));
      const paths = [removed.manifest,"libraries/part.wlib",removed.doc(1),removed.doc(2),removed.doc(3)];
      for (const path of paths.slice(1)) removed.paths.delete(path);
      await p.synchronize(paths);
      await p.synchronize(paths);
      assert.deepEqual(told,[{notice:"2 documents were removed from the project outside Waffle: Board 1, part.",
        edited:[{id:"doc-2",name:"Board 2"},{id:"doc-3",name:"Board 3"}],conflicts:[]}]);
      assert.deepEqual(diagnostics,[]);
      assert.deepEqual(p.project.documents.map(doc => doc.id),["doc-2","doc-3"],"Board 1 left the project; the edited boards stay");
      assert.equal(p.getDocumentRef("doc-1"),undefined);
      assert.deepEqual(p.documents().map(doc => doc.id),["doc-4","doc-5","doc-6","doc-2","doc-3"]);
      assert.equal(p.getDocumentRef("layout-library").missing,true);
      assert.ok(p.project.library.some(def => def.id === "layout-library"),"the definition stays live");
      assert.equal(p.conflicts.size,0);
      // Undo replaying an edit on the board that left changes nothing that could be saved.
      p.record([{id:"doc-1",kind:"pcb",put:[{id:"part-doc-1",kind:"part",def:"layout-library",x:3,y:0}]}]);
      assert.equal(p.modified("doc-1"),false);
      const [replaced,notice] = told[0].edited, doc = p.project.documents.find(d => d.id === notice.id);
      const shown = p.project.documents.find(d => d.id === replaced.id);
      const replacement = {...shown,items:shown.items.map(item => ({...item,x:7}))}; // whole, with the edit made to it
      p.record([{id:replaced.id,kind:replacement.kind,owner:replacement}]);
      assert.equal(p.reviewRemoved(replaced),null,"a replacement cannot inherit an old removal prompt");
      const pending = p.discardRemoved([notice]);
      p.record([{id:doc.id,kind:doc.kind,put:[{...doc.items[0],x:8}]}]);
      assert.equal(await pending,null);
      assert.ok(p.modified("doc-3"));
      const reviewed = p.reviewRemoved(notice);
      assert.ok(reviewed && reviewed !== notice);
      assert.equal(await p.discardRemoved([reviewed],() => false),null,"a switched session refuses the discard");
      assert.equal(await p.discardRemoved([reviewed]),1);
      assert.deepEqual(p.project.documents.map(doc => doc.id),["doc-2"],"a discarded board leaves the project");
      await p.save({all:true});
      assert.equal(codec.parse(removed.paths.get(removed.doc(2))).get("part-doc-2").x,7,"the kept board is written back with its edit");
      assert.equal(codec.parse(removed.paths.get(removed.manifest)).get("doc-2")?.path,removed.doc(2),"and listed again");
      assert.ok(codec.parse(removed.paths.get(removed.manifest)).get("layout-library"),"with the definition its part uses");
      assert.equal(removed.paths.has(removed.doc(3)),false);
      assert.equal(p.getDocumentRef("doc-2")?.path,removed.doc(2));
      assert.equal(p.dirty,false);
    } finally { await p.close(); }
  }
  {
    // A truncated library file: the diagnostic and a refused closure name the library file, not the sheet.
    const cut = mock(), bytes = cut.paths.get("libraries/part.wlib");
    cut.paths.set("libraries/part.wlib",bytes.subarray(0,bytes.length-1));
    const p = await C.open(cut.open,{host:cut.host,workerFactory});
    try {
      assert.match(p.initialDiagnostic,/^libraries\/part\.wlib: A native file needs [^:;]*final LF\.$/);
      await assert.rejects(p.requireClosure({purpose:"compare"}),error => {
        assert.match(error.message,/; libraries\/part\.wlib: A native file needs [^:;]*final LF\./);
        assert.doesNotMatch(error.message,/wpcb: A native file/);
        return true;
      });
    } finally { await p.close(); }
  }
  {
    // Two reads of the same unopened document (a closure and a navigation) overlap: the first install stays,
    // so an edit made to it is never replaced by the second read's copy.
    const twice = mock(), p = await C.open(twice.open,{host:twice.host,workerFactory});
    try {
      const release = twice.holdRead(twice.doc(2));
      const closure = p.requireClosure({purpose:"compare"}), navigation = p.ensureDocument("doc-2");
      await new Promise(resolve => setTimeout(resolve,20));
      release();
      const [, owner] = await Promise.all([closure,navigation]);
      assert.equal(p.project.documents.filter(doc => doc.id === "doc-2").length,1);
      assert.equal(p.project.documents.find(doc => doc.id === "doc-2"),owner,"one owner for doc-2: the first read's");
    } finally { await p.close(); }
  }
  {
    // Settings edited here while an outside manifest change is read are kept; the change waits for review.
    const settings = mock();
    let manifestGate = null;
    const gatedWorker = () => {
      const inner = workerFactory();
      return {run:async (op,m,read) => { if (op === "manifest" && manifestGate) await manifestGate.done; return inner.run(op,m,read); },close() {}};
    };
    const p = await C.open(settings.open,{host:settings.host,workerFactory:gatedWorker});
    try {
      const root = codec.parse(settings.paths.get(settings.manifest));
      settings.paths.set(settings.manifest,codec.serialize(codec.create({...root.header,name:"Renamed outside"},[...root.records()])));
      let release; manifestGate = {done:new Promise(resolve => release = resolve)};
      const reading = p.synchronize([settings.manifest]);
      await new Promise(resolve => setTimeout(resolve,20));
      p.record([{id:p.project.id,kind:"project",settings:{...p.project,documents:undefined,library:undefined,name:"Named here"}}]);
      p.project.name = "Named here";
      release(); manifestGate = null;
      await reading;
      assert.equal(p.project.name,"Named here","the settings edited during the read stay");
      assert.equal(p.dirty,true);
    } finally { await p.close(); }
  }
  {
    // A change made outside Waffle (an MCP write, a git pull) adds a library member, places a part
    // that uses it and renames the project: one reload installs all three. This suite runs the worker
    // in its own realm, so it loads the worker's model; the editor has none until something needs it.
    const outside = mock(), p = await C.open(outside.open,{host:outside.host,workerFactory});
    const model = globalThis.WaffleFormat2Model;
    delete globalThis.WaffleFormat2Model;
    try {
      const led = {id:"led",kind:"library",path:"libraries/led.wlib"};
      const root = codec.parse(outside.paths.get(outside.manifest));
      outside.paths.set(outside.manifest,codec.serialize(codec.create({...root.header,name:"Renamed fixture"},[...root.records(),led])));
      outside.paths.set(led.path,codec.serialize(make({kind:"library",id:led.id,name:"LED"},[])));
      const board = codec.parse(outside.paths.get(outside.doc(1)));
      outside.paths.set(outside.doc(1),codec.serialize(codec.edit(board,{put:[{kind:"part",id:"d1",def:led.id,x:4,y:0}]})));
      await p.synchronize([outside.manifest,led.path,outside.doc(1)]);
      assert.equal(p.project.name,"Renamed fixture");
      assert.ok(p.project.documents[0].items.some(item => item.def === led.id));
      assert.ok(p.project.library.some(def => def.id === led.id),"the part's new definition is installed with it");
      assert.equal(p.ownerReady("doc-1"),true);
    } finally { globalThis.WaffleFormat2Model = model; await p.close(); }
  }
  {
    // The undo store leaves the record of a board edit for later (undo-store.js recordLater). Whatever the session decides
    // or captures has it recorded first; here nothing else does. edit(x) moves the first board's part and leaves its record;
    // after(op, fn) runs fn between the worker's reply to op and what the session does with it.
    const opened = async () => {
      const disk = mock(), replies = new Map();
      let waiting = null;
      const settle = () => { const record = waiting; waiting = null; record?.(); };
      const p = await C.open(disk.open,{host:disk.host,settle,workerFactory:() => {
        const worker = workerFactory();
        return {...worker,async run(op,...rest) {
          const result = await worker.run(op,...rest), then = replies.get(op);
          replies.delete(op); then?.();
          return result;
        }};
      }});
      const board = p.project.documents[0], path = disk.doc(1), part = () => board.items.find(item => item.id === "part-doc-1");
      const edit = x => { settle(); const next = {...part(),x}; board.items[board.items.indexOf(part())] = next; waiting = () => p.record([{id:board.id,kind:board.kind,put:[next]}]); };
      const written = bytes => codec.parse(bytes).get("part-doc-1").x;
      const outside = async y => {
        const file = codec.parse(disk.paths.get(path));
        disk.paths.set(path,codec.serialize(codec.edit(file,{put:[{...file.get("part-doc-1"),y}]})));
        await p.synchronize([path]);
        await p.synchronize([]); // (a version refused for a late edit is read again)
      };
      return {disk,p,board,path,part,edit,written,outside,waits:() => !!waiting,after:(op,fn) => replies.set(op,fn),onDisk:() => written(disk.paths.get(path))};
    };
    const using = async run => { const w = await opened(); try { await run(w); } finally { await w.p.close(); } };
    await using(async ({p,board,edit,waits,onDisk,disk}) => {
      edit(1);
      p.documents(); p.loadedDocument(board.id); p.ownerReady(board.id); p.completeFor("project");
      assert.deepEqual([p.recordedDirty,waits()],[false,true],"what an edit's own display reads leaves its record for later");
      assert.equal(p.modified(board.id),true);
      edit(2);
      await p.save({documentId:board.id});
      assert.deepEqual([onDisk(),p.dirty],[2,false],"Save writes the edit just made");
      edit(3);
      let release;
      disk.hold(new Promise(resolve => release = resolve));
      const writes = disk.writes.length, saving = p.save({all:true});
      while (disk.writes.length === writes) await new Promise(resolve => setTimeout(resolve));
      edit(4); release(); disk.hold();
      await saving;
      assert.deepEqual([onDisk(),p.dirty],[3,true],"Save All writes the edit just made, and one made during the write stays unsaved");
      await p.save({all:true});
      assert.equal(onDisk(),4);
    });
    await using(async ({p,path,edit,written,after}) => {
      edit(1);
      const copy = await p.copyTo("Copy.waffle");
      assert.equal(written(F.bytesOf(copy.plan.find(row => row.path === path))),1,"Save As has the edit just made");
      after("copy",() => edit(2));
      await assert.rejects(p.copyTo("Copy.waffle"),/changed while preparing the copy/,"an edit made during the copy is seen");
    });
    await using(async ({p,board,edit,after}) => {
      await p.requireClosure();
      after("savedOwners",() => edit(1));
      assert.equal((await p.savedOwners()).has(board.id),false,"a document edited since is not its saved copy");
      edit(2);
      await assert.rejects(p.resolveGitOwner(board.id,"",() => [],() => {}),/any edits to this document/);
    });
    await using(async ({p,board,part,edit,after,outside}) => {
      after("finishRead",() => edit(1));
      await outside(5);
      assert.deepEqual([p.conflicts.has(board.id),part().x],[true,1],"an edit made just before the disk version enters is a conflict");
      after("acceptExternal",() => edit(2));
      await assert.rejects(p.resolveConflict(board.id,"disk"),/changed during review/);
      assert.equal(part().x,2,"a choice does not cover an edit made after it");
      edit(3);
      await p.resolveConflict(board.id,"keep");
      assert.deepEqual([p.conflicts.size,p.dirty,p.project.documents[0].items[0].x],[0,true,3],"the choice covers the edit just made");
    });
    await using(async ({p,board,part,edit,after}) => {
      const putBack = owner => Object.assign(board,owner);
      edit(1);
      assert.equal(await p.discardDocument(board.id,putBack),true);
      assert.deepEqual([part().x,p.dirty],[0,false],"a discard takes back the edit just made");
      edit(2);
      after("savedOwner",() => edit(3));
      await assert.rejects(p.discardDocument(board.id,putBack),/changed during review/);
      assert.deepEqual([part().x,p.dirty],[3,true],"a discard does not take an edit made after it");
    });
    // (Node alone lists a folder: the JavaScriptCore shell cannot, and the Node inventory runs this suite too.)
    if (process.versions.node) {
      const fs = require("node:fs"), app = require("node:path").resolve(__dirname,"../../app");
      const raw = fs.readdirSync(app,{recursive:true}).filter(file => file.endsWith(".js"))
        .flatMap(file => (fs.readFileSync(app + "/" + file,"utf8").match(/\.recordedDirty\b/g) || []).map(() => file.replaceAll("\\","/")));
      assert.deepEqual(raw,["shell/workbench/editor.js"],"only the edit itself reads the unsaved state without the edit that waits");
    }
    console.log("PASS Save, Save As, a review, a discard and an outside change see an edit whose record waits");
  }
  {
    const view = mock(), panel = {kind:"document",docKind:"panel",id:"panel",name:"Assembly",path:"Assembly.wpanel"};
    const original = codec.parse(view.paths.get(view.manifest));
    view.paths.set(view.manifest,codec.serialize(codec.create(original.header,[...original.records(),panel])));
    view.paths.set(panel.path,codec.serialize(make({kind:"panel",id:panel.id,panel:{board:"doc-2"}},[])));
    const project = await C.open(view.open,{host:view.host,workerFactory});
    try {
      const [assembly, source] = await project.workspaceDocuments(panel.id);
      assert.equal(assembly.id,panel.id);
      assert.equal(source.id,"doc-2");
      assembly.panel = {board:"doc-3",cells:{"0,1":{board:"doc-4"}}};
      project.record([{id:assembly.id,kind:assembly.kind,settings:true}]);
      assert.deepEqual((await project.workspaceDocuments(panel.id)).map(row=>row.id),[panel.id,"doc-3","doc-4"]);
    } finally { await project.close(); }
  }
  {
    const view = mock(), p = await C.open(view.open,{host:view.host,workerFactory});
    try {
      const owner = {id:"exact-copy",name:"Future circuit",kind:"pcb",items:[]};
      const bytes = encode(codec.canonical({kind:owner.kind,id:owner.id,formatVersion:"2.0",
        requires:["future-overlay"],readerRequires:{"future-overlay":"2.8"}}) + "\r\n");
      const proof = {grant:"selected-source",sha256:hash(bytes)}, path = "Future circuit.wpcb";
      (await p.prepareNativeCopy(owner,owner.kind,bytes,proof))();
      const add = {id:owner.id,kind:owner.kind,owner,name:owner.name};
      p.record([add]);
      await p.save({documentId:owner.id});
      assert.deepEqual(view.writes.at(-1)[0],{path,expected:null,data:F.dataOf(bytes),nativeCopy:proof});
      assert.deepEqual(view.paths.get(path),bytes);
      assert.equal(p.canEdit(owner.id),false);
      p.record([{id:owner.id,kind:owner.kind,deleted:true}]);
      await p.save({all:true});
      assert.deepEqual(view.writes.at(-1)[0],{path,expected:proof.sha256,remove:true,nativeCopy:proof});
      assert.equal(view.paths.has(path),false);
      p.record([add]);
      await p.save({documentId:owner.id});
      assert.deepEqual(view.paths.get(path),bytes);
    } finally { await p.close(); }
  }
  {
    const view = mock();
    let restore;
    const state = new Promise(resolve => {restore = resolve;});
    view.host.folderLocalState = () => state;
    const opening = C.open(view.open,{host:view.host,workerFactory});
    await new Promise(resolve => setTimeout(resolve,0));
    const beforeRestore = view.reads.slice();
    restore({activeDocument:"doc-6"});
    const restored = await opening;
    try {
      assert.deepEqual(beforeRestore,[view.manifest],"manifest validation can begin while local view state is pending");
      assert.equal(restored.activeId,"doc-6");
      assert.deepEqual(view.reads,[view.manifest,view.doc(6),"libraries/part.wlib"]);
      const active = restored.project.documents[0];
      await restored.ensureDocument("doc-2");
      assert.deepEqual(restored.project.documents.map(d => d.id),["doc-2","doc-6"]);
      const complete = await restored.requireClosure({purpose:"comparison"});
      assert.deepEqual(complete.documents.map(d => d.id),["doc-1","doc-2","doc-3","doc-4","doc-5","doc-6"]);
      assert.equal(complete.documents[5],active);
      assert.equal(restored.activeId,active.id);
      assert.equal(restored.dirty,false);
    } finally { await restored.close(); }
  }
  const disk = mock(), acknowledgements = [];
  let p;
  disk.host.finishedOpening = ok => acknowledgements.push(ok);
  globalThis.WaffleHost = disk.host;
  try {
    const folderUI = async () => ({async open(folder) {
      p = await C.open(folder,{host:disk.host,workerFactory});
      return true;
    }});
    const selection = [{name:disk.manifest,folderProject:disk.open}];
    assert.equal(await WaffleEditorFiles.open(selection,{},{
      folderUI, folderContext:()=>({}), info(){}
    }),true);
    assert.deepEqual(acknowledgements,[],"the editor's finishedOpening acknowledges the native open, once, not the file reader");
  } finally {delete globalThis.WaffleHost;}
  assert.deepEqual(disk.reads,[disk.manifest,disk.doc(1),"libraries/part.wlib"]);
  assert.equal(p.project.documents.length,1);
  assert.equal(p.documents().length,6);
  assert.equal(p.activeId,"doc-1");
  await p.activate("doc-2");
  assert.deepEqual(disk.reads.slice(-1),[disk.doc(2)]);
  assert.equal(p.project.documents.length,2);
  await p.setView({activeDocument:"doc-2"});
  const readBoth = await p.requireClosure({purpose:"compare"});
  assert.equal(readBoth.documents.length,6);
  assert.equal(p.dirty,false,"hydrating documents does not create edits");
  const a = p.project.documents.find(d=>d.id==="doc-1"), b = p.project.documents.find(d=>d.id==="doc-2");
  const change = (d,x) => ({id:d.id,kind:d.kind,put:[{...d.items[0],x}]});
  const recording = WaffleDiagnostics.startPerformance();
  const counts = (component, operation) => WaffleDiagnostics.performanceSnapshot().rows
    .find(row => row.component === component && row.operation === operation)?.counts;
  assert.equal((await p.save()).clean,true);
  assert.equal(counts("save","save"),undefined,"an unchanged project never pretends to write");
  p.record([change(a,1)]); p.record([change(b,2)]);
  let resume, posted;
  const handedOff = new Promise(resolve => {posted=resolve;});
  const hostCommit = disk.host.folderCommit;
  disk.host.folderCommit = payload => {posted();return hostCommit(payload);};
  disk.hold(new Promise(resolve=>{resume=resolve;}));
  const first = p.save({documentId:a.id});
  assert.equal(p.pendingSave,true);
  assert.equal(counts("save","save").queued,1);
  p.record([change(a,3)]); // New edit to the same record while the captured save is in flight.
  await handedOff;
  assert.equal(counts("save","save").ready,1);
  assert.equal(counts("save","save").durable,0,"posting a Save is not a durable acknowledgment");
  resume();
  await first;
  disk.host.folderCommit = hostCommit;
  assert.equal(counts("save","save").durable,1);
  assert.equal(p.modified(a.id),true); assert.equal(p.modified(b.id),true);
  assert.deepEqual(disk.writes[0].map(x=>x.path),[disk.doc(1)]);
  assert.equal(disk.writes[0][0].splice.edits.length,1);
  p.record([change(a,1)]); // Undo the pending move to the saved cursor.
  await p.save({documentId:a.id});
  assert.equal(disk.writes.length,1,"undo to saved cursor produces no disk writes");
  assert.equal(p.modified(a.id),false); assert.equal(p.modified(b.id),true);
  disk.host.folderCommit = async () => ({saved:false,error:"busy"});
  await assert.rejects(p.save({documentId:b.id}),/busy/);
  disk.host.folderCommit = hostCommit;
  assert.equal(counts("save","save").durable,1);
  assert.equal(counts("save","save").failed,1);
  p.record([change(a,4),change(b,5)],{atomic:true});
  assert.equal((await p.save({documentId:a.id})).needsSaveAll,true);
  assert.equal(counts("save","save").cancelled,1);
  await p.save({all:true});
  assert.deepEqual(disk.writes[1].map(x=>x.path).sort(),[disk.doc(1),disk.doc(2)]);

  const bytes=encode("photo"), assetRef={sha256:hash(bytes),mediaType:"image/png",byteLength:bytes.length}, assetPath="assets/"+assetRef.sha256;
  disk.staged.set("one",bytes);
  const preview = await p.readAsset({ownerId:b.id,assetRef,assetToken:"one"});
  assert.deepEqual(preview.bytes,bytes,"a staged image can be previewed before authoring its row");
  p.stageAttachment({ownerId:b.id,assetRef,assetToken:"one"});
  const image={id:"asset",kind:"image",asset:assetRef,x:0,y:0};
  p.record([{id:b.id,kind:b.kind,put:[image]}]);
  await p.save({documentId:b.id});
  assert.deepEqual(disk.writes[2].map(x=>x.path),[assetPath,disk.doc(2)]);
  assert.equal(hash(disk.paths.get(assetPath)),assetRef.sha256);
  const savedImage=await p.readAsset({ownerId:b.id,assetRef});
  assert.deepEqual(savedImage.bytes,bytes,"the read path uses committed bytes after acknowledge");
  const inode = codec.parse(disk.paths.get(disk.doc(2)));
  const altered = codec.edit(inode,{put:[{id:"ext",kind:"label",x:2,y:0,text:"External"}]});
  disk.paths.set(disk.doc(2),codec.serialize(altered));
  const otherRead = disk.reads.length;
  p.record([change(b,6)]);
  await p.synchronize([disk.doc(2)]);
  assert.equal(counts("project","sync").completed,1);
  assert.deepEqual(disk.reads.slice(otherRead),[disk.manifest,disk.doc(2)],"the watcher checks identity and reads only the changed document");
  assert.ok(p.conflicts.has(b.id));
  await assert.rejects(p.save({documentId:b.id}),/resolve/i);
  assert.equal(counts("save","save").failed,2);
  const discard=p.resolveConflict(b.id,"disk");
  p.record([change(b,7)]);
  await assert.rejects(discard,/changed during review/);
  assert.ok(p.conflicts.has(b.id),"an edit after approval invalidates discard");
  p.record([change(b,6)]);
  await p.resolveConflict(b.id,"merge");
  const merged = p.project.documents.find(d=>d.id===b.id);
  assert.equal(merged.items.find(i=>i.id===b.items[0].id).x,6);
  assert.ok(merged.items.some(i=>i.id==="ext"));
  await p.save({documentId:b.id});
  assert.deepEqual(disk.writes[3].map(x=>x.path),[disk.doc(2)]);
  assert.equal(p.metrics().lastSave.rowsEncoded,1);
  const lease=await p.readLease();
  const closure=await p.requireClosure({purpose:"zip",saved:true,lease});
  assert.ok(closure.members.some(x=>x.path===assetPath));
  assert.equal(closure.project.documents.length,6);
  await lease.release();
  const earlier = disk.paths.get(disk.doc(2));
  p.record([change(b,32)]);
  const copy = await p.copyTo("Different.waffle");
  assert.equal(copy.projectId,"project");
  assert.ok(copy.plan.some(row => row.path === "Different.waffle"));
  assert.ok(copy.plan.some(row => row.path === assetPath));
  const copied = F.bytesOf(copy.plan.find(row => row.path === disk.doc(2)));
  assert.equal(codec.parse(copied).get("part-doc-2").x,32);
  assert.equal(disk.paths.get(disk.doc(2)),earlier,"Save As keeps the original owner untouched");
  assert.equal(codec.parse(F.bytesOf(copy.plan.find(row => row.path === "Different.waffle"))).header.name,"Fixture");
  const named = await p.copyTo("Bench copy.waffle",undefined,"Bench copy");
  assert.equal(codec.parse(F.bytesOf(named.plan.find(row => row.path === "Bench copy.waffle"))).header.name,"Bench copy",
    "Save As can name the copy after its new folder");
  assert.equal(p.project.name,"Fixture","naming the copy leaves this project's name alone");
  assert.equal(p.modified(b.id),true);
  const missing = disk.doc(3), preserved = disk.paths.get(missing), told = [];
  const untell = p.on((kind,detail) => { if (kind === "outside") told.push(...detail.conflicts.map(conflict => conflict.id)); });
  disk.paths.delete(missing);
  await p.synchronize([missing]);
  await p.synchronize([missing]);
  untell();
  assert.deepEqual(told,["doc-3"],"two reads of the same missing member tell its conflict once");
  assert.ok(p.conflicts.has("doc-3"));
  await assert.rejects(p.restoreMissing("doc-3",earlier),/id|identity/i);
  assert.equal(disk.paths.has(missing),false);
  assert.ok(await p.restoreMissing("doc-3"));
  assert.deepEqual(disk.paths.get(missing),preserved);
  assert.equal(p.conflicts.has("doc-3"),false);
  // A library member deleted outside gets the same: it stays live, marked missing, and Restore saved copy
  // writes it back, after which a cold open reads what the live window shows.
  const library = "libraries/part.wlib", kept = disk.paths.get(library);
  disk.paths.delete(library);
  await p.synchronize([library]);
  assert.equal(p.getDocumentRef("layout-library").missing,true);
  assert.match(p.conflicts.get("layout-library")?.message ?? "",/^part is missing on disk\./);
  assert.ok(p.project.library.some(def => def.id === "layout-library"),"the definition stays live");
  assert.ok(await p.restoreMissing("layout-library"));
  assert.deepEqual(disk.paths.get(library),kept);
  assert.equal(p.getDocumentRef("layout-library").missing,undefined);
  const workspace = {activeDocument:b.id,openTabs:[b.id],split:{doc:a.id,orientation:"right",ratio:0.6}};
  await p.setView(workspace);
  await p.close();
  const reopenedAt = disk.reads.length;
  const reopened = await C.open(disk.open,{host:disk.host,workerFactory});
  try {
    assert.equal(reopened.activeId,b.id);
    assert.deepEqual(reopened.localState,workspace);
    assert.deepEqual(disk.reads.slice(reopenedAt),[disk.manifest,disk.doc(2),"libraries/part.wlib"],
      "restoring open tabs does not eagerly hydrate the split pane");
  } finally { await reopened.close(); }
  const future = mock({formatVersion:"2.1"});
  const versioned = await C.open(future.open,{host:future.host,workerFactory});
  assert.deepEqual(future.reads,[future.manifest,future.doc(1),"libraries/part.wlib"]);
  const navigation = future.reads.length;
  await versioned.activate("doc-2");
  assert.deepEqual(future.reads.slice(navigation),[future.manifest,future.doc(2)]);
  const previous = codec.parse(future.paths.get(future.manifest));
  const revised = codec.edit(previous,{header:{...previous.header,name:"Updated manifest"}});
  future.paths.set(future.manifest,codec.serialize(revised));
  await assert.rejects(versioned.activate("doc-3"),/manifest changed/i);
  assert.equal(versioned.activeId,"doc-2");
  await versioned.synchronize([future.manifest]);
  await versioned.activate("doc-3");
  assert.equal(versioned.activeId,"doc-3");
  await versioned.close();
  const browser = mock();
  const temporary = await C.open({...browser.open,temporary:true},{host:browser.host,workerFactory});
  try {
    const {durable,completed} = counts("save","save");
    temporary.record([change(temporary.project.documents[0],18)]);
    await temporary.save();
    assert.equal(counts("save","save").completed,completed + 1);
    assert.equal(counts("save","save").durable,durable,"an in-memory save never claims a native receipt");
    recording.stop();
    const stopped = WaffleDiagnostics.performanceSnapshot();
    temporary.record([change(temporary.project.documents[0],19)]);
    await temporary.save();
    assert.deepEqual(WaffleDiagnostics.performanceSnapshot(),stopped,"a Save after recording stops adds no diagnostic sample");
  } finally { await temporary.close(); recording.stop(); }
  console.log("PASS visible-only folder open, six boards, coherent leases, document scope, Undo, concurrent Save, atomic asset and Save All");
});
