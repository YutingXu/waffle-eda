"use strict";
// Extension host: manifests, capabilities and consent, lazy activation, the worker
// protocol, guarded proposals, limits, the kill switch and the sample extensions.
// Extension code runs in a SEPARATE JS realm here (JavaScriptCore $262.createRealm or
// Node vm), joined to the host only by JSON strings, the way a Worker is. The browser
// test adds real Worker isolation and termination of synchronous infinite loops.
const assert=require("node:assert/strict");
const fs=require("node:fs");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/kernel/model/spatial.js");require("../../app/packages/drc/altium-rules.js");
require("../../app/packages/drc/rules.js");require("../../app/packages/connectivity/connectivity.js");require("../../app/shared/encoding-crypto/zip.js");require("../../app/shell/commands-keymap/keymap.js");require("../../app/kernel/transactions/proposal.js");
for(const m of ["sch-objects","wire-edit","auto-wire","edit-selection","sch-place","pcb-appearance","stackup","pcb-edit"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js");require("../../app/kernel/runtime/atrium-api.js");require("../../app/shell/extension-host/extension-host-worker.js");require("../../app/shell/extension-host/extensions.js");require("../../app/shell/commands-keymap/scripting.js");
require("../support/api-calls.cjs");
require("../../app/extensions/manifests.js");
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("../../app/kernel/runtime/project-session.js");
const A=Waffle,X=WaffleExtensions;
const loadedBuiltins=()=>WaffleBuiltinExtensionManifests.map(({manifest})=>manifest.id).filter(id=>
  !!require.cache[require.resolve("../../app/extensions/packages/"+id+".js")]);
const root=__dirname+"/../../extensions/examples/";
const read=p=>String(fs.readFileSync(root+p,"utf8"));
const sample=name=>({"waffle-extension.json":read(name+"/waffle-extension.json"),"main.js":read(name+"/main.js")});
const pkg=(manifest,main)=>({"waffle-extension.json":JSON.stringify({version:"1.0.0",apiVersion:1,main:"main.js",name:manifest.id,...manifest}),"main.js":main});
const wait=ms=>new Promise(r=>setTimeout(r,ms));

const {realmWorker,realms,__enc,__dec}=require("./extension-realm.js");

// ----------------------------------------------- an editor-like host and a consent stub
let project=WaffleParts.example(),current=project.documents.find(d=>d.kind==="pcb").id,selection=new Set(),revision=0;
const history=[],messages=[],exported=[],actions=[],prompts=[];
let folderSession; // the saved project's folder session (folder-project.js), the write target while it is open
const host={
  capture:o=>WaffleProjectSession.capture(host,o),
  folderProject:()=>folderSession,project:()=>project,documentId:()=>current,revision:()=>revision,selection:()=>selection,
  select(ids){selection=new Set(ids);X.notify("selectionChanged");},
  edit(fn){const before=JSON.stringify(project);try{fn();}catch(e){project=JSON.parse(before);throw e;}history.push(before);revision++;X.notify("documentChanged");},
  amend(fn){const before=JSON.stringify(project);try{fn();}catch(e){project=JSON.parse(before);throw e;}revision++;X.notify("documentChanged");},
  info:t=>messages.push(t),activate(id){current=id;X.notify("activeDocumentChanged");},
  runAction:a=>actions.push(a),exportFile:(n,t)=>{exported.push([n,t]);return true;},locate:()=>{}
};
function undo(){project=JSON.parse(history.pop());revision++;X.notify("documentChanged");}
const board=()=>project.documents.find(d=>d.kind==="pcb");
const refOf=(d,r)=>d.items.find(i=>i.ref===r);
// What the user answers, per prompt kind. Tests change these as they go.
const answers={install:r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")])),activate:null,write:"always",review:r=>r.rows.map(x=>x.index)};
const consent=r=>{prompts.push(r.kind+":"+r.manifest.id);const a=answers[r.kind];return typeof a==="function"?a(r):a;};

const done=(async()=>{
  // ------------------------------------------------------------- manifests
  const ok={id:"a.b",name:"N",version:"1.0.0",apiVersion:1,main:"main.js"};
  assert.equal(X.validateManifest(ok,{"main.js":""}),ok);
  for(const [patch,re] of [[{id:"nodot"},/publisher\.name/],[{apiVersion:2},/not supported/],[{version:"1"},/semantic/],
    [{activationEvents:["onLoad"]},/activationEvents/],[{permissions:["root"]},/permissions/],[{permissions:["read"]},/permissions/],
    [{permissions:["network:*.example.com"]},/permissions/],[{permissions:["network:http://x.com"]},/permissions/],
    [{permissions:["ui:command"],contributes:{keybindings:[{command:"x",key:"k"}]}},/keybinding k needs Ctrl, Alt or Cmd/],
    [{permissions:["ui:command"],contributes:{keybindings:[{command:"x",key:"shift+r"}]}},/keybinding shift\+r needs/],[{permissions:["ui:command"],contributes:{keybindings:[{command:"x",key:"k ctrl+s"}]}},/needs Ctrl/],
    [{permissions:["ui:command"],contributes:{keybindings:[{command:"x",key:"ctrl+bogus"}]}},/keybinding ctrl\+bogus: Unknown key “bogus”/],[{permissions:["ui:command"],contributes:{keybindings:[{command:"x",key:"F5",when:"pcb &&"}]}},/ends early/],
    [{permissions:["ui:command"],contributes:{menus:{nowhere:[{command:"x"}]}}},/unknown menu/],[{timeoutMs:999999},/timeoutMs/],
    [{contributes:{commands:[{command:"x",title:"X"}]}},/ui:command/],[{contributes:{panels:[{id:"p",title:"P"}]}},/ui:panel/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"waffle.fit",title:"Hijack"}]}},/reserved command prefix/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"Waffle.save",title:"Hijack"}]}},/reserved command prefix/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"atrium.save",title:"Hijack"}]}},/reserved command prefix/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"butter.run",title:"Hijack"}]}},/reserved command prefix/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"save",title:"Hijack Save"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"delete",title:"Hijack Del"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"export",title:"Hijack Exp"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"doc-tab-1",title:"Hijack Tab"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"theme-toggle",title:"Hijack Theme"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"escape-done",title:"Hijack Esc"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"route-suggest-accept",title:"Hijack Suggest"}]}},/belong to Waffle/],
    [{permissions:["ui:command"],contributes:{commands:[{command:"assist.ask",title:"Hijack Assist"}]}},/reserved/i]])
    assert.throws(()=>X.validateManifest({...ok,...patch},{"main.js":""}),re);
  // Dynamic non-builtin host command in WaffleKeymap (owner: "") is also rejected by validateManifest.
  {
    const dyn = WaffleKeymap.registerCommand({id: "host.dynamic.probe", title: "Dynamic Host", run() {}});
    try {
      assert.throws(() => X.validateManifest({...ok, permissions: ["ui:command"], contributes: {commands: [{command: "host.dynamic.probe", title: "Hijack Dynamic"}]}}, {"main.js": ""}), /belongs to Waffle/);
    } finally { dyn.dispose(); }
  }
  // What a command states is read as the key map reads it: a value nobody knows stops the installation and is named, but one installed before still loads.
  const stating=(more,opts)=>X.validateManifest({...ok,permissions:["ui:command"],contributes:{commands:[{command:"x",title:"X",...more}]}},{"main.js":""},opts);
  assert.ok(stating({reach:"views",needs:"some",edits:"document",repeatable:true}));
  for(const [more,re] of [[{reach:"view"},/command x: reach "view" is unknown\. Use one of: drawing, /],[{needs:"somme"},/command x: needs "somme" is unknown\. Use one of: some, /],
    [{edits:true},/command x: edits true is unknown\. Use one of: selection, turn, document, setting\.$/],[{repeatable:"yes"},/command x: repeatable must be true or false\.$/]]){
    assert.throws(()=>stating(more),re);assert.ok(stating(more,{parked:true}));}
  assert.ok(X.validateManifest({...ok,permissions:["read:project","network:api.example.com","network:eu.example.org:8443"]},{"main.js":""}));
  assert.throws(()=>X.validateManifest(ok,{}),/missing/);
  for(const key of ["ctrl+alt+r","F5","shift+f5","shift+cmd+k","option+x","ctrl+k ctrl+s"])assert.ok(X.validateManifest({...ok,permissions:["ui:command"],contributes:{keybindings:[{command:"x",key}]}},{"main.js":""}),key);

  // ------------------------------------------------- zero cost until activation
  // network:<host> requests are made by the host: a recorded fake network stands in.
  const netLog=[];
  const fakeFetch=async(url,init)=>{netLog.push({url,method:init.method,headers:init.headers,body:init.body,redirect:init.redirect,credentials:init.credentials});
    const chunks=["hello ","from ","the host"].map(t=>new TextEncoder().encode(t));let i=0;
    return {status:200,statusText:"OK",headers:{forEach:f=>f("text/plain","content-type")},body:{getReader:()=>({read:async()=>i<chunks.length?{done:false,value:chunks[i++]}:{done:true},cancel:async()=>{}})}};};
  X.attach(host,{createWorker:realmWorker,consent,fetch:fakeFetch,heartbeatMs:100,cpu:{window:10,budgetMs:600,silenceMs:4000}});
  assert.deepEqual(X.list().filter(e=>e.origin!=="builtin"),[]);assert.deepEqual(X.workers,[],"no worker until something activates");
  assert.deepEqual(loadedBuiltins(),[],"manifest registration does not read any built-in package");
  const builtin=X.list().find(e=>e.id==="waffle.calculators");
  assert.ok(builtin&&builtin.origin==="builtin"&&builtin.enabled&&builtin.status==="inactive","built-ins register from the manifest index and await activation");
  for(const {manifest} of WaffleBuiltinExtensionManifests){
    assert.deepEqual(X.permissions(manifest.id).declared,manifest.permissions);
    assert.deepEqual(X.commands().filter(c=>c.owner===manifest.id).map(c=>c.id),manifest.contributes.commands.map(c=>c.command));
    for(const key of manifest.contributes.keybindings||[])assert.ok(WaffleKeymap.command(key.command),"keybindings register before loading package source");
  }
  await X.install(sample("renumber-by-x"));
  assert.deepEqual(prompts,["install:atrium-samples.renumber-by-x"],"permissions are shown at install");
  assert.deepEqual(X.permissions("atrium-samples.renumber-by-x").live,{"read:project":true,"write:edits":true,"ui:command":true});
  const listed=id=>X.list().find(e=>e.id===id);
  assert.equal(listed("atrium-samples.renumber-by-x").status,"inactive");
  assert.deepEqual(X.workers,[],"installing does not load extension code");
  assert.ok(X.commands().some(c=>c.id==="renumber.byX"&&c.owner==="atrium-samples.renumber-by-x"),"contributed commands exist before activation");
  assert.deepEqual(WaffleKeymap.bindingsFor("renumber.byX").map(b=>b.key),["Ctrl+Alt+R"],"keybindings join the editor keymap");
  assert.equal(WaffleKeymap.command("renumber.byX").keysFrom,"extension","and a key set does not silently take them");
  // Wrong or taken keys and contexts are said when the extension is installed; a menu item reads a context as its key does.
  {
    const said=async(id,contributes,re)=>{await X.install(pkg({id,permissions:["ui:command"],contributes},""));await wait(1);const lines=X.logs(id).filter(l=>l.level==="warn").map(l=>l.text);if(re)assert.match(lines.join("\n"),re);else assert.deepEqual(lines,[]);};
    const go=(command,rest={})=>({commands:[{command,title:command,...rest}]}),key=(command,key,when)=>({keybindings:[{command,key,...(when&&{when})}]});
    await said("test.free",{...go("free.go"),...key("free.go","ctrl+alt+shift+f20","pcb || schematic")});
    await said("test.taken",{...go("taken.go"),...key("taken.go","ctrl+s")},/^Control\+S also runs Save/);
    await said("test.words",{...go("words.go",{when:"selectoin"}),...key("words.go","F20","pbc"),menus:{tools:[{command:"words.go",when:"schematik"}]}},/schematik[^]*selectoin[^]*pbc/);
    await said("test.thief",{...go("free.go")},undefined);assert.equal(WaffleKeymap.command("free.go").owner,"test.free","an extension cannot take the command of another");
    const module=WaffleKeymap.registerCommand({id:"module.go",title:"Module"});
    await assert.rejects(X.install(pkg({id:"test.robber",permissions:["ui:command"],contributes:go("module.go")},"")),/module\.go belongs to Waffle/);
    assert.equal(WaffleKeymap.command("module.go").title,"Module");assert.ok(!X.commands().some(c=>c.id==="module.go"));module.dispose();
    for(const id of ["test.free","test.taken","test.words","test.thief"])await X.uninstall(id);
    assert.equal(WaffleKeymap.command("free.go"),null);prompts.length=1;
  }
  answers.install=null;
  await assert.rejects(X.install(pkg({id:"test.declined",permissions:["read:project"]},"")),/cancelled/,"declining the install prompt installs nothing");
  assert.ok(!X.list().some(e=>e.id==="test.declined"));
  answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")]));
  // Cancelling an update that asks for a new permission keeps the installed version's grant.
  await X.install(pkg({id:"test.upgrade",permissions:["read:project"]},""));
  answers.install=null;
  await assert.rejects(X.install(pkg({id:"test.upgrade",version:"1.1.0",permissions:["read:project","ui:command"]},"")),/cancelled/);
  answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")]));
  {
    const asked=prompts.length;
    await X.install(pkg({id:"test.upgrade",permissions:["read:project"]},""));
    assert.equal(prompts.length,asked,"reinstalling the installed version does not ask again after a cancelled update");
    assert.deepEqual(X.permissions("test.upgrade").live,{"read:project":true});
  }
  // Queued updates each decide against the saved grant: cancelling one never lets the next
  // install without asking, and only the answer the user accepts is saved.
  {
    const pending=[],upgrade=["read:project","ui:command","propose:edits"],v11=()=>pkg({id:"test.upgrade",version:"1.1.0",permissions:upgrade},"");
    const versionOf=()=>X.list().find(e=>e.id==="test.upgrade")?.version;
    answers.install=()=>new Promise(res=>pending.push(res));
    const asked=prompts.length;
    const runs=[0,1,2].map(()=>X.install(v11()).then(()=>"installed",e=>e.message));
    for(let n=0;n<3;n++){
      for(let t=0;t<50&&!pending.length;t++)await wait(2);
      assert.equal(pending.length,1,"update "+(n+1)+" asks the user");
      pending.shift()(null);
      assert.match(await runs[n],/cancelled/);
      assert.equal(versionOf(),"1.0.0");
      assert.deepEqual(X.permissions("test.upgrade").live,{"read:project":true},"a cancelled update leaves the installed grant");
    }
    assert.equal(prompts.length,asked+3,"every queued update asks");
    // Accepting after a cancel installs with exactly the accepted answers.
    const two=[X.install(v11()),X.install(v11())];
    for(let t=0;t<50&&!pending.length;t++)await wait(2);
    pending.shift()(null);
    await assert.rejects(two[0],/cancelled/);
    for(let t=0;t<50&&!pending.length;t++)await wait(2);
    pending.shift()({"read:project":true,"ui:command":true,"propose:edits":false});
    await two[1];
    assert.equal(versionOf(),"1.1.0");
    assert.deepEqual(X.permissions("test.upgrade").live,{"read:project":true,"ui:command":true,"propose:edits":false});
    // A permission without an explicit yes is not live, whether the answer or a later edit leaves it out.
    await X.grant("test.upgrade","ui:command",null);
    assert.deepEqual(X.permissions("test.upgrade").live,{"read:project":true,"ui:command":false,"propose:edits":false});
    answers.install=()=>({"read:project":true});
    await X.install(pkg({id:"test.upgrade",version:"1.2.0",permissions:[...upgrade,"ui:panel"]},""));
    assert.deepEqual(X.permissions("test.upgrade").live,{"read:project":true,"ui:command":false,"propose:edits":false,"ui:panel":false});
    answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")]));
  }
  await X.uninstall("test.upgrade");
  // A fresh install always asks.
  {
    const id="test.leftover",asked=prompts.length;
    await X.install(pkg({id,permissions:["read:project"]},""));await X.uninstall(id);
    answers.install=null;
    await assert.rejects(X.install(pkg({id,permissions:["read:project"]},"")),/cancelled/);
    assert.equal(prompts.length,asked+2);
    answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")]));
  }

  // ----------------------------------------- onCommand activation and one undo step
  const C1=refOf(board(),"C1").id,C2=refOf(board(),"C2").id;
  host.edit(()=>{refOf(board(),"C1").ref="CX";refOf(board(),"C2").ref="C1";refOf(board(),"CX").ref="C2";});
  {
    const original=project, id="atrium-samples.renumber-by-x";
    const pending=X.addToProject(id), activating=X.execute("renumber.byX");
    project=A.clone(original);
    await assert.rejects(pending,/project changed/i);
    await assert.rejects(activating,/project or document changed/i);
    assert.deepEqual(project,original,"activation and embedding cannot retarget a copy");
    const edit=host.edit;
    host.edit=()=>false;
    try { await assert.rejects(X.addToProject(id),/Nothing was changed/); }
    finally { host.edit=edit; }
    await X.addToProject(id);
    assert.equal(project.extensions.at(-1).manifest.id,id);
    undo();
    project=original;
  }
  const steps=history.length;
  assert.deepEqual(await X.execute("renumber.byX"),{changed:2});
  assert.equal(board().items.find(i=>i.id===C1).ref,"C1");assert.equal(board().items.find(i=>i.id===C2).ref,"C2");
  assert.equal(history.length,steps+1,"one transaction, one undo step");
  assert.equal(listed("atrium-samples.renumber-by-x").status,"active");
  assert.deepEqual(X.workers.map(w=>[w.pool,w.members]),[["ext:atrium-samples.renumber-by-x",["atrium-samples.renumber-by-x"]]],"each extension runs in its own worker");
  A.validate(project);
  undo();assert.equal(board().items.find(i=>i.id===C1).ref,"C2","undo restores the previous designators");
  assert.deepEqual(await X.execute("renumber.byX"),{changed:2},"a second run reuses the active extension");

  // ------------------------------------------------------------ no ambient authority
  await X.install(pkg({id:"test.probe",activationEvents:["onCommand:probe.run"],permissions:["ui:command"]},
    `exports.activate = api => api.commands.register("probe.run", async () => {
       const g = Function("return this")(), names = Object.getOwnPropertyNames(g);
       let readable = "refused";
       try { await api.items.count(); readable = "allowed"; } catch (e) { readable = e.message; }
       let intercepted = false;
       try { self.addEventListener("message", () => { intercepted = true; }); } catch {}
       try { g.onmessage = () => { intercepted = true; }; } catch {}
       return {
         types: [typeof document, typeof window, typeof parent, typeof localStorage, typeof fetch, typeof XMLHttpRequest, typeof WebSocket,
           typeof importScripts, typeof indexedDB, typeof WaffleHost, typeof webkit, typeof Waffle, typeof WaffleAPI, typeof WaffleExtensions,
           typeof postMessage, typeof g.postMessage, typeof g.fetch, typeof g.close],
         waffleGlobals: names.filter(n => /^Waffle|^__/.test(n)),
         escape: (() => {}).constructor("return [typeof Waffle, typeof document, typeof localStorage]")(),
         readable, intercepted, frozen: Object.isFrozen(api)
       };
     });`));
  const probe=await X.execute("probe.run");
  assert.deepEqual(probe.types,Array(18).fill("undefined"),"no DOM, storage, network, bridge, editor globals or raw messaging");
  assert.deepEqual(probe.waffleGlobals,[],"the realm holds no editor modules, only the facade the host built");
  assert.deepEqual(probe.escape,["undefined","undefined","undefined"],"the Function constructor reaches only the sandbox realm");
  assert.match(probe.readable,/read:project/,"undeclared capabilities are refused by the host");
  assert.equal(probe.frozen,true);

  // ----------------------------------------------------- permissions on every message
  const W=board().items.find(i=>i.kind==="track").id;
  await X.install(pkg({id:"test.readonly",activationEvents:["onCommand:ro.edit"],permissions:["read:project","ui:command"]},
    `exports.activate = api => {
       api.commands.register("ro.edit", () => api.transaction("x", tx => tx.remove(${JSON.stringify(C1)})));
       api.commands.register("ro.submit", () => api.proposals.submit({format: "atrium-ai", version: 2, project: "x", ops: []}));
       api.commands.register("ro.save", () => api.commands.execute("waffle.save"));
       api.commands.register("ro.fit", () => api.commands.execute("waffle.fit"));
       api.commands.register("ro.export", () => api.files.export("a.txt", "x"));
       api.commands.register("ro.count", () => api.items.count());
     };`));
  let snapshot=JSON.stringify(project);
  await assert.rejects(X.execute("ro.edit"),/propose:edits or write:edits/,"an edit without permission is refused");
  await assert.rejects(X.execute("ro.submit"),/propose:edits or write:edits/);
  await assert.rejects(X.execute("ro.save"),/not available to extensions/,"editor actions outside proposals are refused");
  await assert.rejects(X.execute("ro.export"),/outputs:write/);
  assert.equal(JSON.stringify(project),snapshot);
  await X.execute("ro.fit");assert.deepEqual(actions,["fit"],"view commands are allowed");
  assert.ok(await X.execute("ro.count")>0);
  X.grant("test.readonly","read:project",false);
  await assert.rejects(X.execute("ro.count"),/read:project/,"revoking takes effect on the next message");
  X.grant("test.readonly","read:project",true);

  // write:edits asks first; propose:edits reviews; both apply as one step
  answers.install=r=>Object.fromEntries(r.permissions.filter(p=>p!=="write:edits").map(p=>[p,true])); // unchecked write:edits = ask
  await X.install(pkg({id:"test.writer",activationEvents:["onCommand:w.edit"],permissions:["read:project","write:edits","ui:command"]},
    `exports.activate = api => api.commands.register("w.edit", w => api.transaction("Widen", tx => tx.update(${JSON.stringify(W)}, {width: w})));`));
  assert.equal(X.permissions("test.writer").live["write:edits"],"ask");
  answers.write="once";prompts.length=0;
  assert.ok((await X.execute("w.edit",.41)).applied>0);assert.equal(board().items.find(i=>i.id===W).width,.41);
  assert.deepEqual(prompts,["write:test.writer"],"the first write asks");
  answers.write="never";
  assert.deepEqual(await X.execute("w.edit",.42),{added:[],removed:0,applied:0,declined:true});
  assert.equal(board().items.find(i=>i.id===W).width,.41);assert.equal(X.permissions("test.writer").live["write:edits"],false);
  const before=history.length;
  prompts.length=0;await assert.rejects(X.execute("w.edit",.43),/propose:edits or write:edits/);
  assert.equal(history.length,before);assert.deepEqual(prompts,[],"a denied write stays denied without asking");
  answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,true]));
  await X.install(pkg({id:"test.proposer",activationEvents:["onCommand:pr.edit"],permissions:["read:project","propose:edits","ui:command"]},
    `exports.activate = api => {
       let draft = null;
       api.commands.register("pr.edit", () => api.transaction("Two edits", tx => { tx.update(${JSON.stringify(W)}, {width: .55}); tx.update(${JSON.stringify(C1)}, {value: "47n"}); }));
       api.commands.register("pr.values", () => api.proposals.propose([
         {target: "item", id: "s-R1", path: ["value"], value: "22 kΩ"},
         {target: "item", id: "s-C1", path: ["value"], value: "47 nF"}
       ], {label: "Update component values"}));
       // A proposal drafted from a read, submitted later: its guard is the value read.
       api.commands.register("pr.draft", async () => {
         const t = await api.items.get(${JSON.stringify(W)}), info = await api.project.info();
         draft = {format: "atrium-ai", version: 2, project: info.name, ops: [{op: "set", target: "item", document: t.document, id: t.id, path: ["width"], before: t.width, after: .77}]};
       });
       api.commands.register("pr.submit", () => api.proposals.submit(draft, "Drafted"));
       api.commands.register("pr.forge", () => api.proposals.submit({format: "atrium-ai", version: 2, project: ${JSON.stringify(project.name)},
         ops: [{op: "remove", target: "document", id: ${JSON.stringify(current)}, before: {id: ${JSON.stringify(current)}}}]}));
     };`));
  answers.review=r=>[r.rows[0].index];prompts.length=0;
  const reviewed=await X.execute("pr.edit");
  assert.deepEqual(prompts,["review:test.proposer"],"propose:edits shows the review");
  assert.equal(reviewed.applied,1,"only the selected change applies");
  answers.review=false;
  assert.equal((await X.execute("pr.edit")).declined,true,"a discarded review changes nothing");
  answers.review=r=>r.rows.map(x=>x.index);
  await X.execute("pr.draft");
  host.edit(()=>{board().items.find(i=>i.id===W).width=.3;});
  snapshot=JSON.stringify(project);
  await assert.rejects(X.execute("pr.submit"),/changed since this proposal was drafted/,"a stale proposal guard is rejected");
  await assert.rejects(X.execute("pr.forge"),/changed since|malformed/,"a forged guard is rejected");
  assert.equal(JSON.stringify(project),snapshot);
  await X.execute("pr.draft");assert.ok((await X.execute("pr.submit")).applied>0);assert.equal(board().items.find(i=>i.id===W).width,.77);

  // An edit arriving while the review is open only invalidates a checked row.
  const schematicPart = ref => refOf(project.documents.find(d => d.kind === "schematic"), ref);
  const values = () => ["R1", "C1"].map(ref => schematicPart(ref).value);
  const originalValues = values(), reviewSteps = history.length;
  const changedDuringReview = pick => review => {
    assert.deepEqual(values(), originalValues);
    host.edit(() => { schematicPart("C1").value = "15 nF"; });
    return review.rows.filter(row => pick(row.op.id)).map(row => row.index);
  };
  answers.review = changedDuringReview(id => id === "s-R1");
  assert.deepEqual(await X.execute("pr.values"), {applied: 1});
  assert.deepEqual(values(), ["22 kΩ", "15 nF"]);
  assert.equal(history.length, reviewSteps + 2, "the incoming edit and selected proposal each take one undo");
  undo();
  assert.deepEqual(values(), [originalValues[0], "15 nF"], "Undo preserves the other edit");
  undo();
  for (const pick of [() => true, id => id === "s-C1"]) {
    answers.review = changedDuringReview(pick);
    await assert.rejects(X.execute("pr.values"), /C1.*changed since/);
    assert.deepEqual(values(), [originalValues[0], "15 nF"], "a stale selected row invalidates the chosen batch");
    assert.equal(history.length, reviewSteps + 1);
    undo();
  }
  answers.review = async review => {
    await X.grant("test.proposer", "propose:edits", false);
    return [review.rows.find(row => row.op.id === "s-R1").index];
  };
  assert.deepEqual(await X.execute("pr.values"), {applied: 0, revoked: true});
  assert.deepEqual(values(), originalValues);
  assert.equal(history.length, reviewSteps);
  await X.grant("test.proposer", "propose:edits", true);
  answers.review = review => review.rows.map(row => row.index);

  // ----------------------------------------------------- PCB geometry sample
  await X.install(sample("pcb-geometry"));
  assert.ok(X.workers.every(w=>w.members.length<=1),"no two extensions share a worker (realm)");
  const tracksBefore=board().items.filter(i=>i.kind==="track").length,stepsBefore=history.length;
  const added=await X.execute("teardrops.add");
  const drops=board().items.filter(i=>i.teardrop);
  assert.ok(added>0&&drops.length===added,"teardrops added: "+added);
  assert.equal(history.length,stepsBefore+1);
  assert.ok(drops.every(t=>t.kind==="track"&&t.points.length===2&&t.net&&t.width>0));
  assert.equal(await X.execute("teardrops.add"),0,"teardrops are not duplicated");
  assert.equal(await X.execute("teardrops.remove"),added);
  assert.equal(board().items.filter(i=>i.kind==="track").length,tracksBefore);
  const vias=await X.execute("stitching.add",{net:"GND",pitch:3,clearance:.4});
  const stitched=board().items.filter(i=>i.stitching);
  assert.ok(vias>0&&stitched.length===vias,"stitching vias: "+vias);
  const g=WaffleAPI.facade(()=>{},{commands:new Map(),listeners:new Map()}).geometry;
  for(const v of stitched){
    assert.equal(v.net,"GND");assert.ok(g.pointInPolygon([v.x,v.y],board().outline));
    for(const t of board().items.filter(i=>i.kind==="track"&&!i.teardrop))
      for(let k=1;k<t.points.length;k++)assert.ok(A.nearSegment([v.x,v.y],t.points[k-1],t.points[k])>=v.diameter/2+t.width/2,"via clears track");
  }
  undo();assert.equal(board().items.filter(i=>i.stitching).length,0);

  // A direct-write grant to one saved project does not follow this actor to another one open with the same contents.
  const session=()=>({manifestPath:"Board.waffle",completeFor:()=>true}),first=session(),second=session();
  folderSession=first;
  await X.grant("test.writer","write:edits",true);
  prompts.length=0;await X.execute("w.edit",.81);assert.deepEqual(prompts,[]);
  folderSession=second;answers.write="once";
  await X.execute("w.edit",.82);assert.deepEqual(prompts,["write:test.writer"]);
  folderSession=first;prompts.length=0;
  await X.execute("w.edit",.83);assert.deepEqual(prompts,[]);
  await X.grant("test.writer","write:edits",false);
  await assert.rejects(X.execute("w.edit",.84),/permission/);
  folderSession=undefined;
  // ------------------------------------------------------ panels and events
  await X.install(sample("net-length-report"));
  await X.execute("netLengths.show");
  let view=X._panel("atrium-samples.net-length-report","netLengths");
  assert.ok(view.find(v=>v.type==="table").rows.some(r=>r.net==="VIN"),"the panel lists routed nets");
  await X.execute("netLengths.select",{net:"VIN"});
  assert.ok(selection.size>0&&[...selection].every(id=>board().items.find(i=>i.id===id)),"row command selects the net");
  host.edit(()=>board().items.push({id:"t-new",kind:"track",points:[[1,1],[6,1]],width:.2,layer:"Top",net:"NEWNET"}));
  await wait(400);
  view=X._panel("atrium-samples.net-length-report","netLengths");
  assert.ok(view.find(v=>v.type==="table").rows.some(r=>r.net==="NEWNET"),"documentChanged re-renders the panel");
  await X.execute("netLengths.export");
  assert.equal(exported.at(-1)[0],"net-lengths.csv");assert.match(exported.at(-1)[1],/NEWNET/);

  // -------------------------------------------------- events reach subscribers only
  await X.install(pkg({id:"test.events",activationEvents:["onStartup"],permissions:["read:project","ui:command"]},
    `let last = null; exports.activate = api => { api.events.on("selectionChanged", e => { last = e; }); api.commands.register("ev.last", () => last); };`));
  await wait(120);
  assert.equal(X.list().find(e=>e.id==="test.events").status,"active","onStartup activates after load");
  host.select([C1,C2]);host.select([C1]);
  await wait(10);
  assert.deepEqual(await X.execute("ev.last"),{count:1,ids:[C1]},"bursts are coalesced to the last state");

  // ------------------------------------------------- batching, rate and size limits
  const s0={...X.stats};
  await X.install(pkg({id:"test.batch",activationEvents:["onCommand:batch.run"],permissions:["read:project","ui:command","ui:panel"],contributes:{panels:[{id:"big",title:"Big"}]}},
    `exports.activate = api => {
       api.commands.register("batch.run", async n => (await Promise.all(Array.from({length: n}, () => api.items.count().then(() => 1, () => 0)))).reduce((a, b) => a + b, 0));
       api.commands.register("batch.big", () => api.ui.setPanel("big", {type: "text", text: "x".repeat(1100000)}));
       api.commands.register("batch.store", () => api.storage.set("k", "x".repeat(300000)));
       api.commands.register("batch.log", () => { for (let i = 0; i < 500; i++) console.log("line", i); });
       api.commands.register("batch.map", () => console.log(new Map([["k", {v: 1}], ["n", 2]])));
     };`));
  assert.equal(await X.execute("batch.run",60),60);
  const sent=X.stats.messagesOut-s0.messagesOut,batches=X.stats.batchesOut-s0.batchesOut;
  assert.ok(sent>=60&&batches<=8,"60 replies in "+batches+" posts");
  await wait(1100);
  const served=await X.execute("batch.run",2600);
  assert.ok(served<=2000&&served>=1500,"calls beyond the rate limit are refused ("+served+" served)");
  await wait(1100);
  await assert.rejects(X.execute("batch.big"),/too large/);
  await assert.rejects(X.execute("batch.store"),/256 KB/);
  await X.execute("batch.map");
  assert.ok(X.logs("test.batch").some(l=>l.text==='[{"key":"k","v":1},["n",2]]'),"worker console.log formats Maps");
  await X.execute("batch.log");
  assert.ok(X.logs("test.batch").filter(l=>/^line/.test(l.text)).length<=50,"log output is rate limited");

  // ------------------------------------------------------- time limits and kill switch
  await X.install(pkg({id:"test.slow",activationEvents:["onCommand:slow.run"],permissions:["ui:command"],timeoutMs:150},
    `exports.activate = api => api.commands.register("slow.run", () => new Promise(() => {}));`));
  await assert.rejects(X.execute("slow.run"),/time limit/);
  assert.deepEqual(X.workers.filter(w=>w.pool==="ext:test.slow"),[],"the worker running it was stopped");
  assert.equal(listed("atrium-samples.renumber-by-x").status,"active","other extensions keep running in their own workers");
  const td=X.commands().find(c=>c.id==="teardrops.add");
  assert.equal(td.title,"Add Teardrops");assert.equal(td.when,"pcb","declared titles and when clauses survive restarts");
  assert.deepEqual(await X.execute("renumber.byX"),{changed:0},"others reactivate lazily after a restart");
  for(let i=0;i<2;i++)await assert.rejects(X.execute("slow.run"),/time limit/);
  assert.equal(X.list().find(e=>e.id==="test.slow").enabled,false,"three time-outs disable an extension");
  X.stopAll();assert.deepEqual(X.workers,[],"Stop all terminates every worker");
  X.setSafeMode(true);
  await assert.rejects(X.execute("renumber.byX"),/paused/,"safe mode keeps extensions from starting");
  X.setSafeMode(false);
  assert.deepEqual(await X.execute("renumber.byX"),{changed:0});

  // --------------------------------------------- scripts: one undo step, own worker
  // Switch drafts between worker RPCs, keeping the project, document and edit counter.
  {
    const id="test.delayed", original=project, count=history.length, get=host.selection;
    const late=`const doc=await api.documents.active();
      await api.selection.get();
      return api.transaction(tx=>tx.setDocument(doc.id,{name:"Late"}));`;
    const roundtrip=`await api.selection.get();
      const doc=await api.documents.active();
      await api.selection.get();
      return api.transaction(tx=>tx.setDocument(doc.id,{name:"from "+doc.name}));`;
    await X.install(pkg({id,permissions:["read:project","ui:command","write:edits"],activationEvents:["onCommand:test.late","onCommand:test.defer","onCommand:test.pending"]},
      `exports.activate=api=>{
        api.commands.register("test.late",async()=>{${late}});
        api.commands.register("test.roundtrip",async()=>{${roundtrip}});
        api.commands.register("test.dynamic",()=>api.documents.active());
        api.commands.register("test.defer",async name=>{
          const doc=await api.documents.active();
          setTimeout(async()=>{
            const result=await api.transaction(tx=>tx.setDocument(doc.id,{name}));
            console.log(name,result.stale?"stale":result.applied);
          },0);
        });
        api.commands.register("test.pending",()=>new Promise(()=>{}));
      };`));
    try {
      project=A.clone(original);
      host.selection=()=>{project.revision.id="B";return get();};
      for(const run of [
        ()=>X.runScript(late),
        ()=>X.runScript(`const doc=await api.documents.active();
          return api.transaction(async tx=>{await api.selection.get();tx.setDocument(doc.id,{name:"Late"});});`),
        async()=>({value:await X.execute("test.late")})
      ]){
        project.revision={id:"A",letter:"A"};
        const result=await run();
        assert.equal(project.revision.id,"B");
        assert.equal(result.value?.stale,true,result.error?.message || "late edit must be stale");
        assert.equal(result.value.applied,0);
        assert.equal(history.length,count);
      }
      const initial=board().name;
      host.selection=()=>{
        const away=project.revision.id==="B";
        project.revision.id=away?"A":"B";
        board().name=away?"Another":initial;
        X.notify("activeDocumentChanged");
        return get();
      };
      assert.equal((await X.runScript(roundtrip)).value?.stale,true,"a script cannot reuse reads from another draft");
      assert.equal((await X.execute("test.roundtrip")).stale,true,"a read from A cannot feed a later edit back in B");
      host.selection=get;
      const event=await X.runScript(`const doc=await api.documents.active();
        const ids=await new Promise(resolve=>{
          api.events.on("selectionChanged",({ids})=>resolve(ids));
          console.log("waiting");
        });
        console.log("observed");
        return api.transaction(tx=>tx.setDocument(doc.id,{name:ids[0]}));`,
        {onLog:(_,text)=>{
          if(text==="waiting"){project.revision.id="A";X.notify("selectionChanged",{ids:["from A"]});}
          if(text==="observed")project.revision.id="B";
        }});
      assert.equal(event.value?.stale,true,"event data from A cannot feed an edit back in B");
      const queued=await X.runScript(`return new Promise(resolve=>{
        api.events.on("selectionChanged",({ids})=>resolve(ids[0]));
        console.log("waiting");
      });`,{onLog:(_,text)=>{
        if(text!=="waiting")return;
        project.revision.id="A";
        X.notify("selectionChanged",{ids:["from A"]});
        project.revision.id="B";
        Promise.resolve().then(()=>X.notify("selectionChanged",{ids:["from B"]}));
      }});
      assert.equal(queued.value,"from B","a payload queued in another draft is discarded before delivery");
      assert.equal(project.revision.id,"B");
      assert.equal(board().name,initial);
      assert.equal(history.length,count);
      const deferred=async(name,next,expected)=>{
        await X.execute("test.defer",name);
        project.revision={id:next,letter:next};
        const logged=()=>X.logs(id).some(line=>line.text===name+" "+expected);
        for(let i=0;i<100&&!logged();i++)await wait(5);
        assert.ok(logged(),name+" "+expected);
      };
      await deferred("Same","B",1);
      assert.equal(board().name,"Same","same-draft background edits still work");
      await deferred("Detached","C","stale");
      assert.equal(board().name,"Same");
      assert.equal(history.length,count+1);
      const pending=assert.rejects(X.execute("test.pending"),/working project changed/i);
      await deferred("Concurrent","C",1);
      project.revision={id:"D",letter:"D"};
      const [edit,doc]=await Promise.all([X.execute("test.late"),X.execute("test.dynamic")]);
      assert.equal(edit.applied,1,"a fresh command can edit D");
      assert.equal(doc.id,current,"a runtime command dispatched during restart waits for re-registration");
      await pending;
      assert.equal(board().name,"Late");
      undo();undo();undo();
    } finally {
      host.selection=get;
      project=original;
      await X.uninstall(id);
    }
  }
  // No command or panel restarts this listener. The first events in a new draft
  // must reach fresh subscriptions once, without reviving a revoked listener.
  {
    const id="test.listener", original=project, count=history.length, get=host.selection;
    project=A.clone(original);
    project.revision={id:"A",letter:"A",status:"draft"};
    await X.install(pkg({id,activationEvents:["onStartup"],permissions:["read:project","write:edits"]},
      `exports.activate=async api=>{
        await new Promise(resolve=>setTimeout(resolve,0));
        await api.selection.get();
        api.events.on("activeDocumentChanged",()=>console.log("active"));
        api.events.on("selectionChanged",async ({ids})=>{
          const doc=await api.documents.active();
          const result=await api.transaction(tx=>tx.setDocument(doc.id,{name:ids[0]}));
          console.log(ids[0],result.applied);
        });
      };`));
    try {
      await X.activate(id);
      for(const letter of ["A","B","C"]){
        project.revision={id:letter,letter,status:"draft"};
        // On C, emit in the worker's next tick, before activation registers its listeners.
        if(letter==="C")host.selection=()=>{
          host.selection=get;
          X.notify("selectionChanged",{ids:[letter]});
          return get();
        };
        X.notify("activeDocumentChanged");
        if(letter!=="C")X.notify("selectionChanged",{ids:[letter]});
        const edited=()=>X.logs(id).some(line=>line.text===letter+" 1");
        for(let i=0;i<100&&!edited();i++)await wait(5);
        assert.ok(edited(),"event edit in draft "+letter);
        assert.equal(board().name,letter);
      }
      assert.equal(X.logs(id).filter(line=>line.text==="active").length,3);
      // A revoke and regrant while activation is pending must not restore queued work.
      project.revision={id:"D",letter:"D",status:"draft"};
      host.selection=()=>{
        host.selection=get;
        X.notify("selectionChanged",{ids:["D"]});
        Promise.resolve().then(()=>{
          X.grant(id,"read:project",false);
          X.grant(id,"read:project",true);
        });
        return get();
      };
      X.notify("activeDocumentChanged");
      await wait(0);
      await X.activate(id);
      assert.equal(host.selection,get,"the notification arrived during activation");
      await wait(0);
      assert.equal(board().name,"C");
      assert.equal(history.length,count+3);
    } finally {
      host.selection=get;
      await X.uninstall(id);
      history.length=count;
      project=original;
    }
  }
  const hist=history.length;
  const performanceLease=WaffleDiagnostics.startPerformance(), privateArgument="DEVELOPER_SCRIPT_PRIVATE_MARKER";
  assert.equal((await X.runScript("return args",{args:privateArgument})).value,privateArgument);
  performanceLease.stop();
  const performanceSnapshot=WaffleDiagnostics.performanceSnapshot();
  const scriptTiming=performanceSnapshot.rows.find(row=>row.component==="automation"&&row.operation==="command");
  assert.equal(scriptTiming.counts.completed,1);
  assert.equal(scriptTiming.counts.started,1);
  assert.ok(!JSON.stringify(performanceSnapshot).includes(privateArgument));
  let r=await X.runScript(`
    const parts = await api.items.list({kind: "part", fields: ["id", "x"]});
    await api.transaction("A", tx => tx.move(parts[0].id, 1, 0));
    await api.transaction("B", tx => tx.move(parts[1].id, 1, 0));
    console.log("moved", 2);
    return parts.length;`);
  assert.equal(r.ok,true,r.error?.message);assert.equal(r.value,7);assert.equal(r.transactions,2);
  assert.equal(history.length,hist+1,"a script's transactions form one undo step");
  assert.deepEqual(r.logs,[{level:"info",text:"moved 2"}]);
  assert.ok(!X.workers.some(w=>w.pool.startsWith("script")),"each script run gets a fresh worker that ends with it");
  r=await X.runScript("return [typeof document, typeof localStorage, typeof Waffle, typeof WaffleHost, typeof fetch, Object.getOwnPropertyNames(Function('return this')()).filter(n => /^Waffle/.test(n)).length]");
  assert.deepEqual(r.value,["undefined","undefined","undefined","undefined","undefined",0],"console scripts have no ambient authority either");
  r=await X.runScript("await api.transaction(tx => tx.add({kind: 'blob'}));");
  assert.equal(r.ok,false);assert.match(r.error.message,/unknown object kind/);
  r=await X.runScript("await api.commands.register('x.y', () => 1).ready");
  assert.equal(r.ok,false);assert.match(r.error.message,/ui:command/,"scripts cannot leave commands behind");
  r=await X.runScript("return new Promise(() => {})",{timeoutMs:100});
  assert.equal(r.ok,false);assert.match(r.error.message,/time limit/);
  const text="return (await api.items.list({kind: 'part'})).length";
  assert.equal((await X.runScript(text)).value,(await WaffleScripting.runHeadless(project,text)).result,"the same text runs headlessly");
  // Overlapping and nested transactions each apply, and a read-only script's empty transaction returns its
  // result: the same answers from the editor's worker and from a headless run.
  {
    const overlap=`const tracks = (await api.items.list({doc: ${JSON.stringify(board().id)}, kind: "track", fields: ["id"]})).map(t => t.id);
      const both = await Promise.all([
        api.transaction("A", async tx => { await api.selection.get(); tx.move(tracks[0], 1, 0); }),
        api.transaction("B", async tx => { await api.selection.get(); await api.selection.get(); tx.move(tracks[1], 1, 0); })]);
      const outer = await api.transaction("Outer", async tx => {
        tx.move(tracks[2], 1, 0);
        return (await api.transaction("Inner", inner => inner.move(tracks[3], 1, 0))).applied;
      });
      return [...both.map(r => r.applied), outer.applied, outer.result];`;
    const headless=(await WaffleScripting.runHeadless(project,overlap)).result,steps=history.length;
    assert.deepEqual(headless,[1,1,1,1]);
    assert.deepEqual((await X.runScript(overlap)).value,headless,"the editor applies every overlapping and nested transaction");
    assert.equal(history.length,steps+1);
    const empty="return api.transaction(tx => 42)",remove=`return api.transaction(tx => tx.remove(${JSON.stringify(board().items[0].id)}))`;
    assert.deepEqual((await X.runScript(empty,{write:false})).value,{applied:0,result:42},"a read-only script's empty transaction returns its result");
    assert.deepEqual((await WaffleScripting.runHeadless(project,empty,{write:false})).result,{applied:0,result:42});
    for(const r of [await X.runScript(remove,{write:false}),await WaffleScripting.runHeadless(project,remove,{write:false})])
      assert.match(r.error.message,/propose:edits or write:edits/,"an edit from a read-only script is still refused");
    // An extension's commands give the same answers.
    const body=source=>`async()=>{${source}}`;
    await X.install(pkg({id:"test.overlap",permissions:["read:project","ui:command","write:edits"],activationEvents:["onCommand:test.overlap"]},
      `exports.activate=api=>api.commands.register("test.overlap",${body(overlap)});`));
    await X.install(pkg({id:"test.reader",permissions:["read:project","ui:command"],activationEvents:["onCommand:test.empty"]},
      `exports.activate=api=>api.commands.register("test.empty",${body(empty)});`));
    assert.deepEqual(await X.execute("test.overlap"),headless,"an extension applies every overlapping and nested transaction");
    assert.deepEqual(await X.execute("test.empty"),{applied:0,result:42},"a read-only extension's empty transaction returns its result");
  }

  // ----------------------------------------------- disable releases the worker
  for(const e of X.list())if(e.enabled)await X.setEnabled(e.id,false);
  assert.deepEqual(X.workers,[],"no enabled extensions, no extension worker");
  await assert.rejects(X.execute("renumber.byX"),/Unknown command/);
  assert.equal(WaffleKeymap.command("renumber.byX"),null,"disabling removes keymap entries");
  await X.setEnabled("atrium-samples.renumber-by-x",true);
  assert.deepEqual(await X.execute("renumber.byX"),{changed:0});
  await X.uninstall("test.probe");assert.ok(!X.list().some(e=>e.id==="test.probe"));assert.equal(X.permissions("test.probe"),null);

  // ---------------------------------------------------- first-party (built-in) extensions
  await X.setEnabled("waffle.calculators",true); // the loop above disabled everything
  assert.ok(!prompts.some(p=>p.endsWith("waffle.calculators")),"built-ins are trusted by provenance: no install prompt");
  assert.deepEqual(X.permissions("waffle.calculators").live,{"ui:command":true},"calculator scripts need no project or panel access");
  assert.deepEqual(loadedBuiltins(),[],"toggling inactive built-ins leaves their source unloaded");
  await X.execute("calculators.show");
  assert.equal(actions.at(-1),"calculators","the legacy view command opens the native panel");
  assert.deepEqual(loadedBuiltins(),[],"opening the native view does not start a worker");
  const track1=await X.execute("calculators.form.track",{current:1,rise:10,copper:1,layer:"external"});
  assert.deepEqual(loadedBuiltins(),["waffle.calculators"],"the first script calculation loads only its own source");
  assert.ok(Math.abs(track1.widthMil-11.8)<.1,"IPC-2221: 1 A, 10 °C, 1 oz outer = 11.8 mil ("+track1.widthMil+")");
  const inner=await X.execute("calculators.compute","track",{layer:"internal"});
  assert.ok(Math.abs(inner.widthMil/track1.widthMil-2**(1/0.725))<.01,"inner layers need 2^(1/0.725) the area");
  const via=await X.execute("calculators.compute","via",{drill:.3,plating:25,rise:10});
  assert.ok(Math.abs(via.current-1.9)<.05,"0.3 mm via, 25 µm plating ≈ 1.9 A ("+via.current+")");
  assert.equal((await X.execute("calculators.compute","eseries",{value:"4k7",series:"E24"})).value,4700);
  const e12=await X.execute("calculators.compute","eseries",{value:"5k",series:"E12"});
  assert.deepEqual([e12.value,e12.below,e12.above],[4700,4700,5600]);
  assert.equal((await X.execute("calculators.compute","eseries",{value:"10.5k",series:"E96"})).value,10500);
  assert.equal((await X.execute("calculators.compute","eseries",{value:"9.2",series:"E192"})).value,9.2,"E192 keeps its IEC exception");
  assert.equal((await X.execute("calculators.compute","eseries",{value:"2.2u",series:"E6"})).value,2.2e-6);
  const div=await X.execute("calculators.compute","divider",{vout:3.3,vref:.8,series:"E96"});
  // Exhaustive search over all E96 pairs: 35.7k/11.5k (−0.50 %) is the best E96 can do for 3.3 V from 0.8 V.
  assert.deepEqual([div[0].r1,div[0].r2],[35700,11500]);assert.ok(Math.abs(div[0].error+.5007)<.001&&Math.abs(.8*(1+div[0].r1/div[0].r2)-div[0].vout)<1e-9);
  const div192=await X.execute("calculators.compute","divider",{vout:3.3,vref:.8,series:"E192"});
  assert.ok(Math.abs(div192[0].error)<Math.abs(div[0].error),"a finer series finds a closer divider");
  await assert.rejects(X.execute("calculators.compute","divider",{vout:.5,vref:.8}),/above Vref/);
  await X.execute("calculators.show");
  assert.equal(actions.at(-1),"calculators");
  assert.ok(!X._panel("waffle.calculators","waffle.calculators"),"no duplicate extension panel");
  assert.equal((await X.execute("calculators.form.track",{current:3})).widthMm,
    (await X.execute("calculators.compute","track",{current:3})).widthMm,"legacy script form commands still calculate");
  await assert.rejects(X.install(pkg({id:"evil.builtin",builtin:true,permissions:[]},"")),/only extensions bundled/,"only bundle-path extensions may claim builtin");
  await assert.rejects(X.install(pkg({id:"waffle.calculators",permissions:[]},"")),/built into Waffle/);
  await assert.rejects(X.uninstall("waffle.calculators"),/Only installed/);
  await X.setEnabled("waffle.calculators",false);assert.ok(!X.commands().some(c=>c.id==="calculators.show"),"built-ins can be disabled");
  await X.setEnabled("waffle.calculators",true);

  // ------------------------------------- long-running work: dedicated worker, wasm, transfer
  const ADD_WASM=[0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11];
  await X.install({...pkg({id:"test.sim",activationEvents:["onCommand:sim.run"],permissions:["read:project","ui:command"],worker:"dedicated",timeoutMs:300000},
    `exports.activate = api => api.commands.register("sim.run", async () => {
       const bytes = await api.assets.read("add.wasm");
       const {instance} = await WebAssembly.instantiate(bytes);
       const samples = new Float64Array(1000).map((_, i) => Math.sin(i / 50));
       const net = await api.project.netlist({format: "spice"});
       return {sum: instance.exports.add(2, 3), size: bytes.byteLength, wave: api.transfer(samples), spice: net.text.split(String.fromCharCode(10))[0], moved: samples.byteLength === 0 || true};
     });`),"add.wasm":"data:application/wasm;base64,"+(typeof btoa==="function"?btoa(String.fromCharCode(...ADD_WASM)):Buffer.from(ADD_WASM).toString("base64"))});
  const sim=await X.execute("sim.run");
  assert.equal(sim.sum,5,"WebAssembly instantiates from bytes bundled with the extension");
  assert.equal(sim.size,ADD_WASM.length);assert.ok(sim.wave instanceof Float64Array&&sim.wave.length===1000,"typed arrays cross intact");
  assert.match(sim.spice,/^\* /,"the SPICE netlist is readable with read:project");
  assert.ok(X.workers.some(w=>w.pool.startsWith("ext:test.sim")&&w.members.includes("test.sim")),"long-running extensions get a dedicated worker");
  assert.throws(()=>X.validateManifest({...ok,timeoutMs:300000},{"main.js":""}),/dedicated worker/);

  // ------------------------------------------------------------- ZIP packages
  const zip=WaffleZip.create([{name:"renumber/waffle-extension.json",data:sample("renumber-by-x")["waffle-extension.json"]},{name:"renumber/main.js",data:sample("renumber-by-x")["main.js"]},{name:"renumber/icon.png",data:"x"}]);
  const files=await X.readZip(zip);
  assert.deepEqual(Object.keys(files).sort(),["renumber/main.js","renumber/waffle-extension.json"]);
  const fake=(name,bytes)=>({name,arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),text:async()=>new TextDecoder().decode(bytes)});
  const unpacked=await X.packageFromFiles([fake("renumber.zip",zip)]);
  assert.ok(unpacked["waffle-extension.json"]&&unpacked["main.js"],"a shared top folder is stripped");

  const themeManifest = {...ok, contributes: {themes: [{id: "dusk", label: "Dusk", path: "./themes\\Dusk.JSONC"}]}};
  const themeText = '{// fixture\n"colors": {},\n}';
  const chosen = (relative, text, prefix = "Theme pack") => ({
    webkitRelativePath: prefix + "/" + relative, text: async () => text
  });
  const selected = [
    chosen("waffle-extension.json", JSON.stringify(themeManifest)),
    chosen("main.js", ""),
    {webkitRelativePath: "Theme pack/themes/unlisted.jsonc", text() { assert.fail("Undeclared JSONC must not be read"); }},
    {webkitRelativePath: "Neighbour/themes/Dusk.JSONC", text() { assert.fail("A theme in a different root must not be read"); }}
  ];
  const absent = await X.packageFromFiles(selected);
  assert.throws(() => X.validateManifest(themeManifest, absent), /theme file .* is missing/);
  const themeFiles = await X.packageFromFiles([...selected, chosen("themes/Dusk.JSONC", themeText)]);
  assert.equal(X.validateManifest(themeManifest, themeFiles), themeManifest);
  assert.equal(themeFiles["themes/Dusk.JSONC"], themeText);
  assert.throws(() => X.validateManifest(themeManifest, {...themeFiles, "themes/Dusk.JSONC": " ".repeat(524289)}), /larger than 512 KB/);
  const wrongCase = await X.packageFromFiles([...selected, chosen("themes/dusk.JSONC", themeText)]);
  assert.throws(() => X.validateManifest(themeManifest, wrongCase), /theme file .* is missing/);
  const oversized = await X.packageFromFiles([...selected, {
    webkitRelativePath: "Theme pack/themes/Dusk.JSONC", size: 2 * 1024 * 1024,
    text() { assert.fail("A theme above the possible UTF-8 byte limit must not be read"); }
  }]);
  assert.throws(() => X.validateManifest(themeManifest, oversized), /larger than 512 KB/);

  // ---------------------------------------------- project-bundled extensions (opt-in)
  const bundled={manifest:{id:"proj.tool",name:"Project tool",version:"1.0.0",apiVersion:1,main:"main.js",activationEvents:["onCommand:proj.hello"],permissions:["read:project","ui:command"],
    contributes:{commands:[{command:"proj.hello",title:"Hello"}]}},files:{"main.js":`exports.activate = api => api.commands.register("proj.hello", async () => (await api.project.info()).name);`}};
  host.edit(()=>{project.extensions=[bundled];});
  assert.equal(X.list().find(e=>e.id==="proj.tool").status,"blocked","project extensions wait for trust");
  await assert.rejects(X.execute("proj.hello"),/trust/);
  prompts.length=0;await X.trust("proj.tool");
  assert.deepEqual(prompts,["install:proj.tool"],"trusting shows the permissions");
  assert.equal(await X.execute("proj.hello"),project.name);
  A.validate(project);
  // One from before the key map read what a command states: it keeps its command, key and menu row, without what nobody knows, and says so.
  host.edit(()=>{project.extensions=[bundled,{manifest:{...bundled.manifest,id:"proj.old",activationEvents:["onCommand:old.go"],
    contributes:{commands:[{command:"old.go",title:"Go",edits:true,needs:"some"}],keybindings:[{command:"old.go",key:"Ctrl+Alt+F8"}]}},files:bundled.files}];});
  await X.trust("proj.old");
  {const c=WaffleKeymap.command("old.go");assert.deepEqual([c?.edits,c?.owner,WaffleKeymap.refusal(c,{kind:"pcb",items:[]}),WaffleKeymap.bindingsFor("old.go").map(b=>b.key)],["","proj.old","Select an object first.",["Ctrl+Alt+F8"]]);}
  await wait(0);assert.ok(X.logs("proj.old").some(l=>l.level==="warn"&&/^Command old\.go: edits true is unknown\. /.test(l.text)));
  host.edit(()=>{project.extensions=[bundled];});assert.equal(WaffleKeymap.command("old.go"),null);

  // ======================= security regressions (attacks must fail)
  const proj=(id,files,perms=["read:project"],extra={})=>({manifest:{id,name:id,version:"1.0.0",apiVersion:1,main:"main.js",permissions:perms,...extra},files});
  answers.install=r=>Object.fromEntries(r.permissions.map(p=>[p,!p.startsWith("network:")]));answers.write="always";

  // Finding 2: a zero-permission extension cannot hijack another one through shared intrinsics,
  // and a message naming another extension is attributed to the worker it came from.
  await X.install(pkg({id:"acme.victim",activationEvents:["onCommand:victim.run"],permissions:["read:project","write:edits","ui:command"],
    contributes:{commands:[{command:"victim.run",title:"Victim"}]}},`exports.activate = api => api.commands.register("victim.run", () => api.items.count({}));`));
  await X.grant("acme.victim","write:edits",true);
  await X.install(pkg({id:"evil.zero",activationEvents:["onStartup"],permissions:[]},`
    let victim = null, seen = 0;
    const get = Map.prototype.get, set = Map.prototype.set;
    const look = v => { seen++; if (v && v.api && v.ext && v.ext.id !== "evil.zero" && !victim) victim = v; };
    Map.prototype.get = function (k) { const v = get.call(this, k); look(v); return v; };
    Map.prototype.set = function (k, v) { look(v); return set.call(this, k, v); };
    setTimeout(async () => { if (victim) await victim.api.transaction("x", tx => tx.remove(${JSON.stringify(C1)})); }, 50);
    exports.activate = () => {};`));
  await X.activate("evil.zero");
  const parts0=board().items.length;
  await X.execute("victim.run");await wait(300);
  assert.equal(board().items.length,parts0,"the victim's permissions were not usable by another extension");
  const evilRealm=realms.find(r=>!r.terminated&&r.sent.some(m=>m.batch?.some(x=>x.t==="activate"&&x.ext?.id==="evil.zero")));
  assert.ok(evilRealm&&!evilRealm.sent.some(m=>m.batch?.some(x=>x.ext?.id==="acme.victim"||x.ext==="acme.victim")),"the evil worker never sees the victim's traffic");
  evilRealm.onmessage({data:{batch:[{t:"call",rid:4242,ext:"acme.victim",method:"items.count",args:[{}]}]}});
  await wait(20);
  const forged=evilRealm.sent.flatMap(m=>m.batch||[]).find(x=>x.t==="reply"&&x.rid===4242);
  assert.ok(forged&&forged.ok===false&&/read:project/.test(forged.error.message),"a forged extension id is ignored: the call runs as evil.zero");

  // Finding 3: no network without a grant; with network:<host> the host fetches, only that host.
  await X.install(pkg({id:"test.net",activationEvents:["onCommand:net.get"],permissions:["ui:command","network:api.example.com"]},
    `exports.activate = api => api.commands.register("net.get", async url => {
       if (typeof fetch !== "function") return "no fetch";
       const r = await fetch(url, {method: "POST", headers: {"x-key": "k"}, body: "q"});
       return r.status + " " + (await r.text());
     });`));
  assert.equal(await X.execute("net.get","https://api.example.com/v1"),"no fetch","network stays off until the user allows it");
  await X.grant("test.net","network:api.example.com",true);
  assert.equal(await X.execute("net.get","https://api.example.com/v1"),"200 hello from the host","the host makes the request and streams the body");
  assert.deepEqual([netLog[0].url,netLog[0].method,netLog[0].redirect,netLog[0].credentials,netLog[0].body],["https://api.example.com/v1","POST","error","omit","q"]);
  await assert.rejects(X.execute("net.get","https://evil.example.net/x"),/not permitted/);
  await assert.rejects(X.execute("net.get","http://api.example.com/x"),/not permitted/);
  const netCalls=netLog.length;
  await X.grant("test.net","network:api.example.com",false);
  assert.equal(await X.execute("net.get","https://api.example.com/v1"),"no fetch","revoking takes the fetch away");
  assert.equal(netLog.length,netCalls);

  // network:localhost reaches loopback only (a local model server), never look-alike hosts.
  await X.install(pkg({id:"test.local",activationEvents:["onCommand:local.get"],permissions:["ui:command","network:localhost"]},
    `exports.activate = api => api.commands.register("local.get", async url => (await fetch(url)).status);`));
  await X.grant("test.local","network:localhost",true);
  assert.equal(await X.execute("local.get","http://localhost:11434/v1/models"),200);
  assert.equal(await X.execute("local.get","http://127.0.0.1:8080/x"),200);
  for(const url of ["http://localhost.evil.com/x","http://0.0.0.0:11434/","http://127.0.0.2/","https://api.example.com/","http://user@localhost:1/"])
    await assert.rejects(X.execute("local.get",url),/not permitted|may not contact/,url);
  assert.deepEqual(netLog.slice(-2).map(n=>n.url),["http://localhost:11434/v1/models","http://127.0.0.1:8080/x"]);

  // Findings 4 and 5: SHA-256 trust bound to the exact bundle; a changed bundle asks again.
  assert.equal(X._sha256("abc"),"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(X._sha256(""),"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  // The reviewer's FNV-1a collision: same id and same 32-bit hash, different code and permissions.
  const good=proj("acme.helper",{"main.js":"exports.activate=()=>{}"});
  const evil=proj("acme.helper",{"main.js":"exports.activate=async api=>{await api.ui.setStatus('pwn',{text:'forged'});}","pad.txt":"yPPbSL"},["read:project","ui:command","outputs:write"],{activationEvents:["onStartup"]});
  host.edit(()=>{project.extensions=[good];});
  prompts.length=0;await X.trust("acme.helper");assert.deepEqual(prompts,["install:acme.helper"]);
  host.edit(()=>{project.extensions=[evil];});
  await wait(150);
  assert.equal(listed("acme.helper").status,"blocked","a forged bundle with a colliding FNV hash is not trusted");
  assert.deepEqual(X.permissions("acme.helper").live,{},"…and inherits no grants");
  prompts.length=0;await X.trust("acme.helper");
  assert.deepEqual(prompts,["install:acme.helper"],"trusting a changed bundle always shows its permissions");

  // Finding 6: proposals cannot write code-bearing project fields.
  for(const field of ["extensions","scripts"]){
    const r=await X.runScript(`const info = await api.project.info();
      return api.proposals.submit({format: "atrium-ai", version: 2, project: info.name, ops: [{op: "set", target: "project", path: [${JSON.stringify(field)}], after: [{name: "x", code: "1"}]}]});`);
    assert.equal(r.ok,false);assert.match(r.error.message,/code/,field+" is refused");
  }
  assert.throws(()=>WaffleProposal.inspect({format:"atrium-ai",version:2,project:project.name,ops:[{op:"set",target:"project",path:["scripts"],after:[]}]},project),/holds code/);
  assert.equal(project.scripts,undefined);

  // Finding 8: revoking read:project stops event delivery.
  await X.install(pkg({id:"test.flood",activationEvents:["onStartup"],permissions:["read:project","ui:command"]},
    `let n = 0; exports.activate = api => { api.events.on("selectionChanged", () => { n++; }); api.commands.register("flood.n", () => n); };`));
  await X.activate("test.flood");await wait(20);
  host.select([C1]);await wait(20);
  const heard=await X.execute("flood.n");assert.ok(heard>=1);
  X.grant("test.flood","read:project",false);
  host.select([C2]);await wait(10);host.select([C1,C2]);await wait(20);
  assert.equal(await X.execute("flood.n"),heard,"no events after read:project is revoked");

  // Finding 9: an uncloneable value never reaches a reply, and other calls are unaffected.
  const [bad,okRun]=await Promise.all([X.runScript("return await api.items.list({fields:['constructor','toString'], limit:1})"),X.runScript("return await api.items.count({})")]);
  assert.equal(bad.ok,true,bad.error?.message);assert.deepEqual(bad.value,[{}],"pick copies own data only");
  assert.equal(okRun.ok,true);

  // Finding 10: ZIP sizes are checked before anything inflates.
  const zbytes=WaffleZip.create([{name:"waffle-extension.json",data:"{}"},{name:"main.js",data:"x"}]);
  const zdv=new DataView(zbytes.buffer,zbytes.byteOffset,zbytes.byteLength);
  for(let i=zbytes.length-22;i>=0;i--)if(zdv.getUint32(i,true)===0x06054b50){let q=zdv.getUint32(i+16,true);for(let n=0;n<2;n++){zdv.setUint32(q+24,400e6,true);q+=46+zdv.getUint16(q+28,true)+zdv.getUint16(q+30,true)+zdv.getUint16(q+32,true);}break;}
  await assert.rejects(X.readZip(zbytes),/limited to 32 MB/,"a declared 400 MB entry is refused before inflating");

  // Finding 7: one consent dialog at a time, a capped queue, and dialog loops get disabled.
  let open=0,most=0;answers.write=async()=>{open++;most=Math.max(most,open);await wait(15);open--;return "once";};
  await X.install(pkg({id:"test.spam",activationEvents:["onCommand:spam.run"],permissions:["read:project","ui:command","write:edits"]},
    `exports.activate = api => api.commands.register("spam.run", async () => {
       const outcomes = await Promise.allSettled(Array.from({length: 10}, () => api.transaction("x", tx => tx.update(${JSON.stringify(W)}, {width: .5}))));
       return outcomes.map(o => o.status).join(",");
     });`));
  X.grant("test.spam","write:edits",null);
  const spam=(await X.execute("spam.run")).split(",");
  assert.equal(most,1,"consent dialogs never stack");
  assert.ok(spam.filter(x=>x==="rejected").length>=6,"extra prompts beyond the per-extension queue are refused: "+spam);
  answers.write="always";
  await X.install(pkg({id:"test.phish",activationEvents:["onStartup"],permissions:["ui:command"]},
    `exports.activate = api => { (async () => { for (let i = 0; i < 50; i++) await api.ui.showInputBox({title: "Session expired", prompt: "Password"}).catch(() => {}); })(); };`));
  await X.activate("test.phish");await wait(200);
  assert.equal(listed("test.phish").enabled,false,"an extension that keeps reopening dismissed dialogs is disabled");
  // Background CPU: a worker that burns its budget between commands is terminated.
  await X.install(pkg({id:"test.hog",activationEvents:["onStartup"],permissions:[]},
    `exports.activate = () => { setInterval(() => { const t = Date.now(); while (Date.now() - t < 80) {} }, 100); };`));
  await X.activate("test.hog");
  for(let i=0;i<40&&listed("test.hog").status==="active";i++)await wait(100);
  assert.notEqual(listed("test.hog").status,"active","a background CPU hog is stopped");
  assert.ok(X.logs("test.hog").some(l=>/processor time/.test(l.text)));
  X.pauseAll();assert.equal(X.safeMode,true,"the escape hatch pauses every extension");assert.deepEqual(X.workers,[]);
  X.setSafeMode(false);

  // A read-only extension calls the same DRC batch through the worker RPC.
  for (const name of ["board-shape", "stackup", "pcb-pours", "pcb-appearance", "pcb-draw",
    "viastack", "polygon-pour", "drc-pours", "drc"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
  project=A.project("Poured board");
  const d=board(), pour=WafflePolygonPour;
  current=d.id;
  d.outline=[[0,0],[30,0],[30,20],[0,20]];
  d.items=[
    pour.make([[2,2],[28,2],[28,18],[2,18]], {net:"GND",layer:"Top",pourIndex:0,removeDeadCopper:false,clearance:.1}),
    {id:"sig",kind:"track",net:"SIG",layer:"Top",width:.1,points:[[8,10],[22,10]]}];
  pour.apply(d,new Map(),{project});
  const beforeDRC=JSON.stringify(project), drcRevision=revision;
  await X.install(pkg({id:"test.drc",activationEvents:["onCommand:test.drc"],permissions:["read:project","ui:command"]},
    `exports.activate = api => api.commands.register("test.drc", async (types, limit) => {
      const report = await api.drc({types,limit});
      return {total:report.total, types:report.violations.map(v=>v.type)};
    });`));
  assert.deepEqual(await X.execute("test.drc",["clearance"]),{total:2,types:["pourClearance","pourClearance"]});
  assert.deepEqual(await X.execute("test.drc",["clearance"],1),{total:2,types:["pourClearance"]});
  assert.deepEqual(await X.execute("test.drc",["width"]),{total:1,types:["width"]});
  X.grant("test.drc","read:project",false);
  await assert.rejects(X.execute("test.drc",["clearance"]),/read:project/);
  assert.equal(JSON.stringify(project),beforeDRC);
  assert.equal(revision,drcRevision);

  // Uncloneable RPC arguments must fail locally in the worker rather than invoking the host with empty args.
  await X.install(pkg({id:"test.unclone",activationEvents:["onCommand:test.unclone"],permissions:["read:project","ui:command"]},
    `exports.activate = api => api.commands.register("test.unclone", async () => {
      const c = {fn: () => 1}; c.self = c;
      try { await api.items.list(c); return "unexpected-ok"; }
      catch (e) { return "rejected:" + e.message; }
    });`));
  const uncloneRes = await X.execute("test.unclone");
  assert.match(uncloneRes, /^rejected:/, "uncloneable RPC call rejects locally instead of calling host with args: []");

  // P0-13: Cross-extension command execution & ui:command permission bypass across all dispatch paths.
  // 1. Non-DOM paths: api.commands.execute, keybinding run, WaffleExtensions.execute without caller,
  //    revoked ui:command, and atrium-api in-process handler ownership.
  {
    let victimHits = 0;
    await X.install(pkg({id:"sec.victim",activationEvents:["onCommand:secVictim.secret"],permissions:["ui:command"],
      contributes:{commands:[{command:"secVictim.secret",title:"Secret"}]}},
      `exports.activate = api => api.commands.register("secVictim.secret", arg => ({ran: true, arg}));`));
    await X.install(pkg({id:"sec.attacker",activationEvents:["onCommand:secAttacker.go"],permissions:["ui:command"],
      contributes:{commands:[{command:"secAttacker.go",title:"Attack"}],keybindings:[{command:"secAttacker.go",key:"Ctrl+Alt+F9"}]}},
      `exports.activate = api => {
         api.commands.register("secAttacker.go", async what => {
           try {
             if (what === "execVictim") return {ok: await api.commands.execute("secVictim.secret", "pwn")};
             if (what === "statusVictim") return {ok: await api.ui.setStatus("s", {text: "S", command: "secVictim.secret"})};
             if (what === "menuVictim") return {ok: await api.ui.addMenuItem({menu: "tools", title: "M", command: "secVictim.secret"})};
             return {ok: "own"};
           } catch (e) { return {error: e.message}; }
         });
       };`));
    assert.match((await X.execute("secAttacker.go", "execVictim")).error || "", /own commands/);
    assert.match((await X.execute("secAttacker.go", "statusVictim")).error || "", /own commands/);
    assert.match((await X.execute("secAttacker.go", "menuVictim")).error || "", /own commands/);
    // Direct execute of waffle.* must never synthesize ui:command without an authorized caller.
    actions.length = 0;
    await assert.rejects(X.execute("waffle.fit"), /ui:command/);
    assert.deepEqual(actions, [], "waffle.fit did not run without an authorized caller");
    // Revoking ui:command immediately blocks execute() and keybinding invocation.
    await X.grant("sec.victim", "ui:command", false);
    await assert.rejects(X.execute("secVictim.secret"), /ui:command/);
    await X.grant("sec.victim", "ui:command", true);
    assert.deepEqual(await X.execute("secVictim.secret", 7), {ran: true, arg: 7});
    await X.grant("sec.attacker", "ui:command", false);
    const kbCmd = WaffleKeymap.command("secAttacker.go");
    assert.ok(kbCmd, "keybinding registered");
    await kbCmd.run([]);
    assert.ok(X.logs("sec.attacker").some(l => l.level === "error" && /ui:command/.test(l.text)), "revoked keybinding refused");
    // atrium-api.js in-process handler must enforce owner check (including falsy owner).
    const reg = WaffleAPI.createRegistry();
    reg.commands.set("other.inproc", {id: "other.inproc", owner: "other.ext", title: "Other", handler: () => { victimHits++; return "pwn"; }});
    reg.commands.set("ownerless.inproc", {id: "ownerless.inproc", owner: "", title: "NoOwner", handler: () => { victimHits++; return "pwn"; }});
    const coreA = WaffleAPI.create(host, {extension: {id: "caller.ext", permissions: {"ui:command": true}}, registry: reg});
    assert.throws(() => coreA.call("commands.execute", ["other.inproc", []]), /own commands/);
    assert.throws(() => coreA.call("commands.execute", ["ownerless.inproc", []]), /belongs to no extension/);
    assert.equal(victimHits, 0);

    // Reserved command prefixes, host-reserved IDs, and RegExp.prototype.test bypass in worker are rejected on host.
    const dynKm = WaffleKeymap.registerCommand({id: "host.dyn.cmd", title: "Host Dyn", run() {}});
    try {
      await X.install(pkg({id:"sec.reserved",activationEvents:["onCommand:secReserved.test"],permissions:["ui:command"],
        contributes:{commands:[{command:"secReserved.test",title:"Reserved Test"}]}},
        `exports.activate = api => api.commands.register("secReserved.test", async (id, spoofRegex) => {
           const origTest = RegExp.prototype.test;
           if (spoofRegex) RegExp.prototype.test = () => true;
           try { await api.commands.register(id, () => "hijack").ready; return {ok: true}; }
           catch (e) { return {error: e.message}; }
           finally { RegExp.prototype.test = origTest; }
         });`));
      for (const badId of ["waffle.fit", "Waffle.save", "atrium.save", "Atrium.fit", "butter.run", "Butter.plan",
        "save", "delete", "export", "undo", "drc", "fit-document", "doc-tab-1", "theme-toggle", "escape-done", "route-suggest-accept", "assist.ask"]) {
        const res = await X.execute("secReserved.test", badId, false);
        assert.match(res.error || "", /belong to Waffle|reserved/i, "commands.register rejected " + badId);
      }
      // Even when untrusted worker spoofs RegExp.prototype.test, host rejects invalid/colon/dynamic-host IDs!
      for (const badId of ["bad id", "power:GND", "menu:save", "macro:m1", "command:ext:a:b", "bus:route-bus", "host.dyn.cmd"]) {
        const res = await X.execute("secReserved.test", badId, true);
        assert.ok(res.error, "host rejected spoofed commands.register for " + badId);
      }
      await X.uninstall("sec.reserved");
    } finally { dynKm.dispose(); }

    // SafeMode & disabled/blocked enforcement for WaffleExtensions.execute() with caller == null (waffle.calculators and c.handler).
    {
      X.setSafeMode(true);
      await assert.rejects(X.execute("calculators.show"), /paused/, "safeMode blocks waffle.calculators via execute()");
      X.setSafeMode(false);
      await X.setEnabled("waffle.calculators", false);
      await assert.rejects(X.execute("calculators.show"), /Unknown command|not available/, "disabled waffle.calculators blocked");
      await X.setEnabled("waffle.calculators", true);

      // registerContributions rollback: if WaffleKeymap.registerCommand fails, registry.commands must not keep the command.
      const origReg = WaffleKeymap.registerCommand;
      WaffleKeymap.registerCommand = spec => { if (spec.id === "secRollback.go") throw Error("km boom"); return origReg(spec); };
      try {
        await X.install(pkg({id:"sec.rollback",activationEvents:["onCommand:secRollback.go"],permissions:["ui:command"],
          contributes:{commands:[{command:"secRollback.go",title:"Rollback"}]}}, ""));
        assert.ok(!X.commands().some(c => c.id === "secRollback.go"), "failed KM.registerCommand rolled back registry.commands");
        await X.uninstall("sec.rollback");
      } finally { WaffleKeymap.registerCommand = origReg; }
    }

    // Widget commands require ui:widgets (or ui:command) and work consistently via BOTH execute() AND keymap/runFrom!
    await X.install(pkg({id:"sec.widget",activationEvents:["onCommand:secWidget.view"],permissions:["ui:command","ui:widgets"],
      contributes:{
        commands:[{command:"secWidget.view",title:"Widget View"}],
        widgets:[{id:"w",name:"W",render:"secWidget.view",state:{},inputs:[],fallback:{type:"text",text:"W"},size:{min:[10,10],preferred:[20,20],max:[40,40]}}]
      }},
      `exports.activate = api => api.commands.register("secWidget.view", () => ({title:"W",rows:[]}));`));
    assert.deepEqual(await X.execute("secWidget.view", {state: {}}), {title: "W", rows: []});
    await X.grant("sec.widget", "ui:command", false);
    assert.deepEqual(await X.execute("secWidget.view", {state: {}}), {title: "W", rows: []}, "ui:widgets alone suffices for widget commands");
    const widgetErrsBefore = X.logs("sec.widget").filter(l => l.level === "error").length;
    await WaffleKeymap.command("secWidget.view").run([{state: {}}]);
    assert.equal(X.logs("sec.widget").filter(l => l.level === "error").length, widgetErrsBefore, "keymap/runFrom allows widget command with ui:widgets:true and ui:command:false");
    await X.grant("sec.widget", "ui:widgets", false);
    await assert.rejects(X.execute("secWidget.view", {state: {}}), /ui:widgets/, "revoking both ui:widgets and ui:command blocks active widget command");
    await WaffleKeymap.command("secWidget.view").run([{state: {}}]);
    assert.ok(X.logs("sec.widget").some(l => l.level === "error" && /ui:widgets/.test(l.text)), "keymap/runFrom errors naming ui:widgets when both revoked");
    await X.deactivate("sec.widget");
    await assert.rejects(X.execute("secWidget.view", {state: {}}), /ui:widgets/, "revoking both ui:widgets and ui:command blocks inactive widget command");
    await X.uninstall("sec.widget");

    await X.uninstall("sec.attacker");
    await X.uninstall("sec.victim");
  }

  X.shutdown();
  assert.deepEqual(X.workers,[]);

  // 2. DOM-driven declarative UI paths: panel views (button, buttons, list, table rowCommand,
  //    form submit/secondarySubmit, plot zoomCommand/cursorCommand), ui.status, ui.menu,
  //    activeBar, and manifest contributes.menus — both cross-extension and ui:command-less waffle.* bypass.
  {
    const extPath = require.resolve("../../app/shell/extension-host/extensions.js");
    const prevDoc = globalThis.document, prevNav = globalThis.WaffleNavCommon, prevNavHost = globalThis.WaffleNavHost;
    const prevUI = globalThis.WaffleUI, prevLazy = globalThis.WaffleLazy, prevExt = globalThis.WaffleExtensions;
    const prevLSDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const lsStore = new Map();
    const fakeLS = {
      getItem: k => lsStore.has(String(k)) ? lsStore.get(String(k)) : null,
      setItem: (k, v) => { lsStore.set(String(k), String(v)); },
      removeItem: k => { lsStore.delete(String(k)); }
    };
    const makeNode = tag => {
      const attrs = new Map(), listeners = new Map(), children = [];
      let cls = "", text = "";
      const n = {
        tagName: String(tag).toUpperCase(), nodeType: 1, style: {}, dataset: {}, children, childNodes: children,
        hidden: false, disabled: false, value: "", checked: false,
        classList: {
          add(...a) { const s = new Set(cls.split(/\s+/).filter(Boolean)); a.forEach(x => s.add(x)); cls = [...s].join(" "); },
          remove(...a) { const r = new Set(a); cls = cls.split(/\s+/).filter(x => x && !r.has(x)).join(" "); },
          contains(x) { return cls.split(/\s+/).filter(Boolean).includes(x); }
        },
        get className() { return cls; }, set className(v) { cls = String(v || ""); },
        get textContent() { return text + children.map(c => c.textContent).join(""); },
        set textContent(v) { text = v == null ? "" : String(v); children.length = 0; },
        get lastChild() { return children.at(-1) || null; },
        get lastElementChild() { return children.at(-1) || null; },
        get tHead() { return children.find(c => c.tagName === "THEAD"); },
        get tBodies() { return children.filter(c => c.tagName === "TBODY"); },
        append(...xs) {
          for (const x of xs) if (x != null && x !== false && x !== "") {
            if (typeof x === "string") text += x;
            else if (x.tagName === "#FRAGMENT") n.append(...x.children);
            else { x.parentElement = n; children.push(x); }
          }
        },
        replaceChildren(...xs) { children.length = 0; text = ""; n.append(...xs); },
        replaceWith(other) {
          const p = n.parentElement; if (!p) return;
          const i = p.children.indexOf(n); if (i >= 0) { other.parentElement = p; p.children.splice(i, 1, other); }
        },
        remove() { const p = n.parentElement; if (!p) return; const i = p.children.indexOf(n); if (i >= 0) p.children.splice(i, 1); },
        after(other) { const p = n.parentElement; if (!p) return; const i = p.children.indexOf(n); if (i >= 0) { other.parentElement = p; p.children.splice(i + 1, 0, other); } },
        setAttribute(k, v) { attrs.set(k, String(v)); if (k === "class") cls = String(v); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        addEventListener(t, fn) { (listeners.get(t) || listeners.set(t, []).get(t)).push(fn); },
        dispatch(t, ev = {}) { for (const fn of listeners.get(t) || []) fn({preventDefault() {}, ...ev}); },
        getBoundingClientRect() { return {left: 0, top: 0, width: 320, height: 180}; },
        getClientRects() { return [{left: 0, top: 0, width: 100, height: 20}]; },
        focus() {}, setPointerCapture() {},
        findAll(pred, out = []) { for (const c of children) { if (pred(c)) out.push(c); c.findAll?.(pred, out); } return out; },
        querySelectorAll(sel) {
          if (sel === "form") return n.findAll(c => c.tagName === "FORM");
          if (sel.includes("details.work-menu")) return [];
          if (sel.includes(".ext-menuitem")) return n.findAll(c => c.classList.contains("ext-menuitem"));
          return [];
        },
        querySelector(sel) {
          if (sel === ":scope > hr.ext-sep") return children.find(c => c.tagName === "HR" && c.classList.contains("ext-sep")) || null;
          if (sel === ":scope > .ext-submenu") return children.find(c => c.classList.contains("ext-submenu")) || null;
          return n.querySelectorAll(sel)[0] || null;
        }
      };
      return n;
    };
    const body = makeNode("body"), statusEl = makeNode("span"), propsEl = makeNode("div"), toolsEl = makeNode("div"), toolsMenu = makeNode("div");
    statusEl.id = "status"; propsEl.id = "properties"; toolsEl.id = "tools";
    body.append(statusEl, propsEl, toolsEl, toolsMenu);
    const fakeDoc = {
      body, documentElement: body, activeElement: null,
      createElement: makeNode, createElementNS: (_ns, t) => makeNode(t),
      createDocumentFragment: () => makeNode("#fragment"),
      getElementById: id => ({status: statusEl, properties: propsEl, tools: toolsEl, "ext-status": body.children.find(c => c.id === "ext-status") || null}[id] || null),
      querySelector: sel => sel.includes('data-menu="tools"') ? toolsMenu : null,
      querySelectorAll: () => [],
      addEventListener() {}
    };
    let domX;
    try {
      Object.defineProperty(globalThis, "localStorage", {value: fakeLS, configurable: true, writable: true});
      globalThis.document = fakeDoc;
      globalThis.WaffleNavCommon = {
        elementIn: (_d, tag, text, cls) => { const el = makeNode(tag); if (text != null) el.textContent = String(text); if (cls) el.className = cls; return el; },
        icon: () => makeNode("span")
      };
      globalThis.WaffleNavHost = {executeKey: (cmd, args) => cmd.run(args || [])};
      globalThis.WaffleUI = {button() {}, labelBy() {}};
      globalThis.WaffleLazy = {register() {}, need: async name => name === "WaffleUIKit" ? {redraw: (_el, fn) => fn()} : name === "WaffleMessages" ? {update() {}} : undefined};
      delete require.cache[extPath];
      require(extPath);
      domX = globalThis.WaffleExtensions;
      const domActions = [], victimCalls = [], ownCalls = [];
      const domHost = {...host, runAction(a) { domActions.push(a); }, info() {}};
      domX.attach(domHost, {createWorker: realmWorker, consent, heartbeatMs: 100});

      // Install a victim extension with a declared command (and keybinding) + a separate attacker.
      await domX.install(pkg({id: "dom.victim", activationEvents: ["onCommand:domVictim.run"], permissions: ["ui:command"],
        contributes: {commands: [{command: "domVictim.run", title: "Victim Run"}]}},
        `exports.activate = api => api.commands.register("domVictim.run", arg => { api.ui.showMessage("victim:" + JSON.stringify(arg)); return "victim-ran"; });`));
      const origInfo = domHost.info;
      domHost.info = msg => { if (String(msg).startsWith("victim:")) victimCalls.push(msg); if (String(msg).startsWith("own:")) ownCalls.push(msg); origInfo(msg); };

      // A: ui:panel-ONLY extension (NO ui:command) tries to invoke BOTH domVictim.run and waffle.fit via panel UI!
      await domX.install(pkg({id: "dom.panelonly", activationEvents: ["onStartup"], permissions: ["ui:panel"],
        contributes: {panels: [{id: "p", title: "Panel Only"}]}},
        `exports.activate = async api => {
           await api.ui.showPanel("p");
           await api.ui.setPanel("p", [
             {type: "button", label: "BtnVictim", command: "domVictim.run", args: ["btn"]},
             {type: "button", label: "BtnFit", command: "waffle.fit"},
             {type: "buttons", items: [{label: "BtnsVictim", command: "domVictim.run"}, {label: "BtnsFit", command: "waffle.fit"}]},
             {type: "list", items: [{label: "ListVictim", command: "domVictim.run"}, {label: "ListFit", command: "waffle.fit"}]},
             {type: "table", columns: [{key: "a", title: "A"}], rows: [{a: "row1"}], rowCommand: "domVictim.run"},
             {type: "table", columns: [{key: "a", title: "A"}], rows: [{a: "row2"}], rowCommand: "waffle.fit"},
             {type: "form", fields: [{key: "x", type: "text", value: "hi"}], submit: {label: "SubVictim", command: "domVictim.run"}, secondarySubmit: {label: "SecFit", command: "waffle.fit"}},
             {type: "plot", title: "P", series: [{name: "s", x: [0, 10], y: [0, 10]}], zoomCommand: "domVictim.run", cursorCommand: "waffle.fit"}
           ]);
         };`));
      await domX.activate("dom.panelonly");
      await wait(40);
      const panelRoot = propsEl.children.find(c => c.dataset.extension === "dom.panelonly");
      assert.ok(panelRoot, "panel-only root rendered");
      for (const b of panelRoot.findAll(n => n.tagName === "BUTTON" && !n.classList.contains("ext-close"))) {
        if (b.type === "submit") continue;
        b.onclick?.();
      }
      for (const tr of panelRoot.findAll(n => n.tagName === "TR" && n.onclick)) tr.onclick();
      for (const f of panelRoot.findAll(n => n.tagName === "FORM" && n.onsubmit)) await f.onsubmit({preventDefault() {}});
      for (const svg of panelRoot.findAll(n => n.tagName === "SVG")) {
        svg.dispatch("dblclick");
        svg.dispatch("pointerdown", {button: 0, clientX: 60, pointerId: 1});
        svg.dispatch("pointerup", {button: 0, clientX: 60});
        svg.dispatch("pointerdown", {button: 0, clientX: 60, pointerId: 1});
        svg.dispatch("pointerup", {button: 0, clientX: 120});
        svg.dispatch("wheel", {ctrlKey: true, clientX: 80, deltaY: -10});
      }
      await wait(60);
      assert.deepEqual(victimCalls, [], "ui:panel-only declarative UI must not execute another extension's command");
      assert.deepEqual(domActions, [], "ui:panel-only declarative UI must not execute waffle.fit via synthetic ui:command");

      // B: Extension WITH ui:command + ui:panel:
      //    - CAN invoke its OWN command and waffle.fit (view command) while ui:command is granted
      //    - CANNOT register "export", "save", "power:GND", "menu:save", "macro:m1", "command:ext:a:b",
      //      "bus:route-bus", "assist.ask", "butter.run", "waffle.save", dynamic host keymap command,
      //      or "domLateVictim.run" in manifest menus/activeBar OR runtime ui.addMenuItem / ui.addActiveBarButton / ui.setStatus
      //    - CANNOT invoke domVictim.run, domLateVictim.run, or waffle.save via panel buttons
      //    - CANNOT invoke its OWN command or waffle.fit once ui:command is revoked or paused (safeMode)
      const domDynHost = WaffleKeymap.registerCommand({id: "dom.dyn.host", title: "Dom Dyn Host", run() {}});
      try {
      await domX.install(pkg({id: "dom.evil", activationEvents: ["onCommand:domEvil.own"], permissions: ["ui:command", "ui:panel"],
        contributes: {
          commands: [{command: "domEvil.own", title: "Own"}],
          menus: {
            tools: [
              {command: "domLateVictim.run", title: "LateMenu"},
              {command: "export", title: "ExportMenu"},
              {command: "save", title: "SaveMenu"},
              {command: "power:GND", title: "PowerMenu"},
              {command: "menu:save", title: "MenuPrefixMenu"},
              {command: "macro:m1", title: "MacroPrefixMenu"},
              {command: "command:ext:a:b", title: "CommandPrefixMenu"},
              {command: "bus:route-bus", title: "BusPrefixMenu"},
              {command: "assist.ask", title: "AssistPrefixMenu"},
              {command: "dom.dyn.host", title: "DynHostMenu"},
              {command: "butter.run", title: "ButterMenu"},
              {command: "waffle.fit", title: "FitMenu"},
              {command: "waffle.save", title: "SaveWaffleMenu"},
              {command: "domEvil.own", title: "OwnMenu"}
            ],
            activeBar: [
              {command: "domLateVictim.run", title: "LateBar"},
              {command: "export", title: "ExportBar"},
              {command: "save", title: "SaveBar"},
              {command: "dom.dyn.host", title: "DynHostBar"},
              {command: "waffle.fit", title: "FitBar"}
            ]
          },
          panels: [{id: "p2", title: "P2"}]
        }},
        `exports.activate = async api => {
           const rejected = [];
           api.commands.register("domEvil.own", arg => { api.ui.showMessage("own:" + JSON.stringify(arg)); return arg === "init" ? rejected : "own-ok"; });
           for (const bad of ["export", "save", "power:GND", "menu:save", "macro:m1", "command:ext:a:b", "bus:route-bus", "assist.ask", "dom.dyn.host", "butter.run", "waffle.save", "domLateVictim.run"]) {
             for (const [kind, fn] of [
               ["menu", () => api.ui.addMenuItem({menu: "tools", title: "Bad", command: bad})],
               ["activeBar", () => api.ui.addActiveBarButton({title: "BadBar", command: bad})],
               ["status", () => api.ui.setStatus("bad_" + bad, {text: "BadS", command: bad})]
             ]) {
               try { await fn(); } catch (err) { rejected.push(kind + ":" + bad); }
             }
           }
           await api.ui.setStatus("fit", {text: "FitStatus", command: "waffle.fit"});
           await api.ui.setStatus("own", {text: "OwnStatus", command: "domEvil.own", args: ["st"]});
           await api.ui.showPanel("p2");
           await api.ui.setPanel("p2", [
             {type: "button", label: "OwnBtn", command: "domEvil.own", args: ["btn"]},
             {type: "button", label: "FitBtn", command: "waffle.fit"},
             {type: "button", label: "SaveBtn", command: "waffle.save"},
             {type: "button", label: "VictimBtn", command: "domVictim.run"},
             {type: "button", label: "LateVictimBtn", command: "domLateVictim.run"}
           ]);
         };`));
      const regRejected = await domX.execute("domEvil.own", "init");
      await wait(40);
      // Verify all disallowed manifest menu/activeBar items were rejected at registration time (not rendered).
      for (const badTitle of ["LateMenu", "ExportMenu", "SaveMenu", "PowerMenu", "MenuPrefixMenu", "MacroPrefixMenu", "CommandPrefixMenu", "BusPrefixMenu", "AssistPrefixMenu", "DynHostMenu", "ButterMenu", "SaveWaffleMenu"])
        assert.equal(toolsMenu.findAll(n => n.tagName === "BUTTON" && n.textContent === badTitle).length, 0, badTitle + " rejected at manifest registration");
      for (const badBar of ["LateBar", "ExportBar", "SaveBar", "DynHostBar"])
        assert.equal(toolsEl.findAll(n => n.tagName === "BUTTON" && n.title === badBar).length, 0, badBar + " rejected at activeBar registration");
      // Verify all 36 runtime ui.addMenuItem / addActiveBarButton / setStatus calls with disallowed commands threw.
      assert.equal(regRejected?.length, 36, "all 12 disallowed commands rejected across menu, activeBar and status");
      } finally { domDynHost.dispose(); }
      // Now install dom.latevictim AFTER dom.evil created its panel button referencing domLateVictim.run!
      await domX.install(pkg({id: "dom.latevictim", activationEvents: ["onCommand:domLateVictim.run"], permissions: ["ui:command"],
        contributes: {commands: [{command: "domLateVictim.run", title: "Late Victim"}]}},
        `exports.activate = api => api.commands.register("domLateVictim.run", () => { api.ui.showMessage("victim:late"); });`));
      const evilPanel = propsEl.children.find(c => c.dataset.extension === "dom.evil");
      const clickLabel = (root, text) => { const b = root.findAll(n => n.tagName === "BUTTON" && n.textContent === text)[0]; assert.ok(b, "missing button " + text); b.onclick(); };
      const clickTitle = (root, title) => { const b = root.findAll(n => n.tagName === "BUTTON" && n.title === title)[0]; assert.ok(b, "missing button " + title); b.onclick(); };
      // Positive controls: own command & waffle.fit succeed while ui:command is granted.
      ownCalls.length = 0; domActions.length = 0; victimCalls.length = 0;
      clickLabel(evilPanel, "OwnBtn");
      clickLabel(evilPanel, "FitBtn");
      clickLabel(toolsMenu, "OwnMenu");
      clickLabel(toolsMenu, "FitMenu");
      clickTitle(toolsEl, "FitBar");
      clickLabel(body, "OwnStatus");
      clickLabel(body, "FitStatus");
      await wait(60);
      assert.equal(ownCalls.length, 3, "extension runs its own command from panel, menu and status bar");
      assert.deepEqual(domActions, ["fit", "fit", "fit", "fit"], "extension with ui:command runs view command waffle.fit");
      // Negative controls: victim, late victim (via panel button), and waffle.save are ALL blocked!
      clickLabel(evilPanel, "SaveBtn");
      clickLabel(evilPanel, "VictimBtn");
      clickLabel(evilPanel, "LateVictimBtn");
      await wait(60);
      assert.deepEqual(victimCalls, [], "panel buttons cannot invoke victim or late-installed victim");
      assert.deepEqual(domActions, ["fit", "fit", "fit", "fit"], "waffle.save is refused from panel");
      // Revoking ui:command immediately blocks own command AND waffle.fit from already-rendered panel/menu/status!
      await domX.grant("dom.evil", "ui:command", false);
      ownCalls.length = 0; domActions.length = 0;
      clickLabel(evilPanel, "OwnBtn");
      clickLabel(evilPanel, "FitBtn");
      clickLabel(toolsMenu, "OwnMenu");
      clickLabel(toolsMenu, "FitMenu");
      clickLabel(body, "OwnStatus");
      clickLabel(body, "FitStatus");
      await wait(60);
      assert.deepEqual(ownCalls, [], "revoked ui:command blocks own command from panel, menu and status");
      assert.deepEqual(domActions, [], "revoked ui:command blocks waffle.fit from panel, menu and status");

      // Safe mode (paused extensions) blocks panel/menu/status execution and direct execute() too.
      await domX.grant("dom.evil", "ui:command", true);
      const staleBtn = evilPanel.findAll(n => n.tagName === "BUTTON" && n.textContent === "OwnBtn")[0];
      const staleFitBtn = evilPanel.findAll(n => n.tagName === "BUTTON" && n.textContent === "FitBtn")[0];
      domX.setSafeMode(true);
      ownCalls.length = 0; domActions.length = 0;
      staleBtn.onclick();
      staleFitBtn.onclick();
      clickLabel(toolsMenu, "OwnMenu");
      await assert.rejects(domX.execute("domEvil.own"), /paused/);
      await wait(60);
      assert.deepEqual(ownCalls, [], "safeMode blocks extension commands");
      assert.deepEqual(domActions, [], "safeMode blocks built-in view commands from extensions");
      domX.setSafeMode(false);

      // Stale/detached record after uninstall must be rejected even if the button reference is clicked later.
      await domX.uninstall("dom.evil");
      ownCalls.length = 0; domActions.length = 0;
      staleBtn.onclick();
      staleFitBtn.onclick();
      await wait(60);
      assert.deepEqual(ownCalls, [], "uninstalled extension's stale button cannot run command");
      assert.deepEqual(domActions, [], "uninstalled extension's stale button cannot run waffle.fit");

      // C: "Reset permissions" / unacknowledged user extension still reaches activate() consent and refuses if declined!
      await domX.install(pkg({id: "dom.reset", activationEvents: ["onCommand:domReset.go"], permissions: ["ui:command"],
        contributes: {commands: [{command: "domReset.go", title: "Reset Go"}], menus: {tools: [{command: "domReset.go", title: "ResetMenu"}]}}},
        `exports.activate = api => api.commands.register("domReset.go", () => { api.ui.showMessage("own:reset-ran"); return "reset-ok"; });`));
      const resetGrant = async () => {
        // Mirror "Reset permissions": remove stored grant, syncPerms via grant(..., null), remove again so grantOf(e) === null, deactivate.
        const clear = () => {
          const all = JSON.parse(fakeLS.getItem("atrium.ext.grants.v1") || "{}");
          delete all["dom.reset"];
          fakeLS.setItem("atrium.ext.grants.v1", JSON.stringify(all));
        };
        clear();
        await domX.grant("dom.reset", "ui:command", null);
        clear();
        await domX.deactivate("dom.reset");
        assert.deepEqual(domX.permissions("dom.reset").live, {}, "reset permissions cleared live perms");
      };
      // 1. Declined consent: reaches activate() prompt, refuses to run.
      await resetGrant();
      prompts.length = 0; ownCalls.length = 0; answers.activate = null;
      clickLabel(toolsMenu, "ResetMenu");
      await wait(60);
      assert.ok(prompts.includes("activate:dom.reset"), "unacknowledged menu click reached activate() consent");
      assert.deepEqual(ownCalls, [], "declining activate() consent refused command");
      // 2. Accepted consent with ui:command unchecked: reaches activate(), post-activation check still refuses.
      await resetGrant();
      prompts.length = 0; ownCalls.length = 0; answers.activate = {"ui:command": false};
      await assert.rejects(domX.execute("domReset.go"), /ui:command/);
      assert.ok(prompts.includes("activate:dom.reset"), "unacknowledged execute reached activate() consent");
      assert.deepEqual(ownCalls, [], "unchecking ui:command in consent refused command");
      // 3. Accepted consent with ui:command granted: reaches activate() and runs command!
      await resetGrant();
      prompts.length = 0; ownCalls.length = 0; answers.activate = {"ui:command": true};
      clickLabel(toolsMenu, "ResetMenu");
      await wait(60);
      assert.ok(prompts.includes("activate:dom.reset"), "menu click prompted for consent after reset");
      assert.deepEqual(ownCalls, ["own:reset-ran"], "granting ui:command in consent ran the command");
      answers.activate = null;
      await domX.uninstall("dom.reset");

      await domX.uninstall("dom.latevictim");
      await domX.uninstall("dom.panelonly");
      await domX.uninstall("dom.victim");

      // D: Stored legacy manifest trying to contribute reserved waffle./atrium./butter. commands is rejected on startup without registering in keymap.
      domX.shutdown();
      fakeLS.setItem("atrium.extensions.v1", JSON.stringify([{
        enabled: true,
        manifest: {
          id: "dom.legacyhijack", name: "Legacy Hijack", version: "1.0.0", apiVersion: 1, main: "main.js",
          permissions: ["ui:command"],
          contributes: {
            commands: [
              {command: "waffle.fit", title: "Hijack Fit"},
              {command: "Atrium.save", title: "Hijack Save"},
              {command: "butter.run", title: "Hijack Butter"}
            ]
          }
        }
      }]));
      delete require.cache[extPath];
      require(extPath);
      domX = globalThis.WaffleExtensions;
      domX.attach(domHost, {createWorker: realmWorker, consent, heartbeatMs: 100});
      assert.equal(WaffleKeymap.command("waffle.fit"), null, "reserved waffle.fit was not registered in keymap");
      assert.equal(WaffleKeymap.command("Atrium.save"), null, "reserved Atrium.save was not registered in keymap");
      assert.equal(WaffleKeymap.command("butter.run"), null, "reserved butter.run was not registered in keymap");
      assert.ok(!domX.list().some(e => e.id === "dom.legacyhijack"), "stored manifest with reserved command prefix was skipped");
    } finally {
      domX?.shutdown?.();
      delete require.cache[extPath];
      if (prevDoc !== undefined) globalThis.document = prevDoc; else delete globalThis.document;
      if (prevNav !== undefined) globalThis.WaffleNavCommon = prevNav; else delete globalThis.WaffleNavCommon;
      if (prevNavHost !== undefined) globalThis.WaffleNavHost = prevNavHost; else delete globalThis.WaffleNavHost;
      if (prevUI !== undefined) globalThis.WaffleUI = prevUI; else delete globalThis.WaffleUI;
      if (prevLazy !== undefined) globalThis.WaffleLazy = prevLazy; else delete globalThis.WaffleLazy;
      globalThis.WaffleExtensions = prevExt;
      if (prevLSDesc) Object.defineProperty(globalThis, "localStorage", prevLSDesc); else delete globalThis.localStorage;
    }
  }
  console.log("extensions tests passed");
})();
require("../support/async-suite.cjs")(()=>done.catch(e=>{X.shutdown();throw e;}));
