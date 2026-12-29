"use strict";
// A folder project changed outside Waffle (an MCP write, a git pull): the open editor installs the
// new part with its definition and the new project name, in a session that never needed the
// format-2 model. The window title follows the rename. A sheet changed on disk while the user edits it
// during the read of its new definition is a conflict, not an overwrite. A one-sheet PDF reads what it draws
// (the schematic sheets and their definitions), so a broken board cannot fail it, and it equals the PDF made
// with everything loaded; a whole-project PDF refuses, naming the broken file. Open sheets deleted outside
// (file and manifest row) leave the project with one notice and no prompt; open sheets whose files alone went
// missing get one prompt between them, whose Restore saved copies writes each back. The conflict's Keep my changes keeps the
// edit made here (tests/project/browser-project-prompts.cjs presses Use disk version). Undo and Redo of an edit keep
// what changed on disk after it, also when it comes in the middle of a drag. In a project with board revisions Undo stops at it.
// Real app controls and workers, with native folder grants backed by an in-memory fixture.
// Run with installed Chrome and Playwright Core.
const assert=require("node:assert/strict"),path=require("node:path"),{pathToFileURL}=require("node:url");
const {chromium}=require("../support/playwright.cjs"), app=path.resolve(__dirname,"../../app");
for(const name of ["model","source-file","format-2-codec","format-2-units","format-2-values","format-2-model","parts"])
  require(require("../support/app-source-paths.cjs").appFileFrom(app, name+".js"));
const defs=new Map(WaffleParts.catalogue.map(def=>[def.id,def]));
// The project before and after the outside changes. Stage 1: one more part (TP1, with its new definition) and a
// new name. Stage 2: one more part again (C1, with its new definition).
function files(stage, name=stage>0?"Bench supply rev B":"Bench supply") {
  const after=stage>0, p=Waffle.project(name,[]), [root,board]=p.documents, load=Waffle.sheet("schematic","Load");
  p.id="bench";root.id="root";root.name="Supply";board.id="board";load.id="load";p.documents.push(load);
  p.library.push(structuredClone(defs.get("std-r")));
  root.items.push({kind:"part",id:"r1",def:"std-r",ref:"R1",value:"10k",x:20,y:20,angle:0});
  if(after) {
    p.library.push(structuredClone(defs.get("std-tp")));
    root.items.push({kind:"part",id:"tp1",def:"std-tp",ref:"TP1",value:"TP",x:40,y:20,angle:0});
  }
  if(stage>1) {
    p.library.push(structuredClone(defs.get("std-c")));
    root.items.push({kind:"part",id:"c1",def:"std-c",ref:"C1",value:"100n",x:60,y:20,angle:0});
  }
  const {files}=WaffleFormat2Model.fromEditor(p,{entryDocument:root.id});
  return new Map(files.map(({path,file})=>{
    const bytes=WaffleFormat2.serialize(file);
    return [path.endsWith(".waffle") ? "Bench supply.waffle" : path,{path,base64:Buffer.from(bytes).toString("base64"),sha256:WaffleFormat2.sha256(bytes)}];
  }));
}
const before=files(0), after=files(1), later=files(2);
// Six open sheets, deleted outside Waffle as MCP delete_document deletes them (file and manifest row, one
// transaction) or with their rows kept and only the files gone (a git checkout, an Explorer delete). Each case
// asks at most once, however many watcher events repeat it: no notice per sheet, no stack of modal dialogs.
const sheets=["S1 Power","S2 MCU","S3 Headers","S4 ADC","S5 Sensors","S6 Display"];
function benchFiles(listed) {
  const p=Waffle.project("Bench supply",[]), [root,board]=p.documents;
  p.id="bench";root.id="root";root.name="Supply";board.id="board";
  sheets.forEach((name,i)=>{const s=Waffle.sheet("schematic",name);s.id="s"+(i+1);if(listed(s.id))p.documents.push(s);});
  const {files}=WaffleFormat2Model.fromEditor(p,{entryDocument:root.id});
  return files.map(({path,file})=>{
    const bytes=WaffleFormat2.serialize(file), key=path.endsWith(".waffle") ? "Bench supply.waffle" : path;
    return {path:key,base64:Buffer.from(bytes).toString("base64"),sha256:WaffleFormat2.sha256(bytes)};
  });
}
// A folder host in the page over files kept in memory. Every outside change must name to the undo store all it writes.
function folderHost(all) {
  globalThis.ATRIUM_UNDO_VERIFY="throw";
  const files=new Map(all.map(f=>[f.path,f]));
  let seq=0;
  // The paths changed: the manifest, the files written, and any other path is removed.
  globalThis.outside=(paths,manifest,written=[])=>{
    if(manifest) files.set(manifest.path,manifest);
    for(const path of paths) if(path!==manifest?.path) files.delete(path);
    for(const f of written) files.set(f.path,f);
    dispatchEvent(new CustomEvent("folderChanged",{detail:{grant:"root-grant",seq:++seq,paths}}));
  };
  globalThis.again=(paths,overflow=false)=>dispatchEvent(new CustomEvent("folderChanged",{detail:{grant:"root-grant",seq:++seq,paths,overflow}}));
  globalThis.onDisk=path=>files.has(path);
  const hex=buffer=>[...new Uint8Array(buffer)].map(b=>b.toString(16).padStart(2,"0")).join("");
  globalThis.WaffleHost={
    platform:"mac",async open(){return [{name:"Bench supply.waffle",folderProject:{grant:"root-grant",manifest:"Bench supply.waffle",name:"Bench supply"}}];},
    async folderReadLease(){return {lease:"read-lease"};}, async folderRelease(){}, async folderAdopt(){return true;},
    async folderClose(){}, async folderLocalState(){return {};}, finishedOpening(){}, markOpened(){}, clearProjectPath(){}, setDirty(){},
    async folderCommit({plan}){
      const hashes={};
      for(const row of plan){
        // (A restored copy is base64, a saved document its bytes.)
        const bytes=typeof row.data==="string" ? Uint8Array.from(atob(row.data),x=>x.charCodeAt(0)) : new Uint8Array(row.data);
        const sha256=hex(await crypto.subtle.digest("SHA-256",bytes));
        files.set(row.path,{path:row.path,base64:btoa(Array.from(bytes,x=>String.fromCharCode(x)).join("")),sha256});hashes[row.path]=sha256;
      }
      return {saved:true,hashes};
    },
    async folderRead({paths}){
      return {files:paths.map(path=>{const f=files.get(path);if(!f)throw Error("Missing "+path);
        const bytes=Uint8Array.from(atob(f.base64),x=>x.charCodeAt(0));return {path,bytes,length:bytes.length,sha256:f.sha256};})};
    }
  };
}
// Undo and Redo of a saved edit take back and make again that edit and nothing else, whatever changed on disk after it:
// each way an outside change enters the editor, one after the other in one session, against the same project made
// without the edit. Nothing that came from outside is part of a later edit either: an edit that does not name what it
// changes takes it all as its own when the undo store was not told. An outside change to what the edit changed ends Undo
// there, with one notice.
async function undoAcross(browser, revised) {
  // (A place between two nanometers, which the file rounds: read back, it is no change.)
  const part=(id,def="std-r",x=20+1/3)=>({kind:"part",id,def,ref:id.toUpperCase(),value:"10k",x,y:20,angle:0});
  const bench=changes=>{
    const p=Waffle.project("Bench supply",[]), [root,board]=p.documents, load=Waffle.sheet("schematic","Load");
    p.id="bench";root.id="root";root.name="Supply";board.id="board";load.id="load";p.documents.push(load);
    p.library.push(...["std-r","std-c","std-opamp"].map(id=>structuredClone(defs.get(id))));
    if(revised) p.revision={id:"rev-a",letter:"A",status:"draft"};
    root.items.push(part("r1"),part("r2"),part("r3"),part("m1","std-r",60));load.items.push(part("c9","std-c"),part("d9","std-opamp"));
    board.pdn={ac:{vrmL:1.2e-6}};
    for(const change of changes) change(p,root,board);
    return p;
  };
  const files=changes=>WaffleFormat2Model.fromEditor(bench(changes),{entryDocument:"root"}).files.map(({path,file})=>{
    const bytes=WaffleFormat2.serialize(file);
    return {path:path.endsWith(".waffle") ? "Bench supply.waffle" : path,base64:Buffer.from(bytes).toString("base64"),sha256:WaffleFormat2.sha256(bytes)};
  });
  const context=await browser.newContext({viewport:{width:1400,height:900}}), page=await context.newPage(), errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await context.addInitScript(folderHost,files([]));
    await page.goto(pathToFileURL(path.join(app,"index.html")).href);
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await page.evaluate(()=>{WafflePower.setMode("always");WaffleNavHost.act("open");});
    await page.waitForFunction(()=>WaffleNavHost.folderProject()?.hasPresented("root"),null,{timeout:15000});
    const show=async id=>{await page.evaluate(id=>WaffleNavHost.selectDocument(id),id);await page.waitForFunction(id=>WaffleNavHost.doc().id===id,id);};
    for(const id of ["board","root"]) await show(id);
    // "reread" says that what is shown was read anew without an edit; "folder-owner" that a file was read.
    await page.evaluate(()=>{globalThis.told=[];for(const type of ["reread","folder-owner"])WaffleNavHost.on(type,()=>told.push(type));});
    const what=p=>({name:p.name,documents:p.documents.map(d=>d.id),blocks:(p.layoutBlocks||[]).map(b=>b.name),vrmL:p.documents.find(d=>d.id==="board").pdn.ac.vrmL,items:p.documents.find(d=>d.id==="root").items.map(i=>i.id+"="+i.value+" at "+i.x.toFixed(3))});
    const state=async act=>{
      if(act) await page.evaluate(act=>WaffleNavHost.act(act),act);
      const {project,library}=await page.evaluate(()=>{const {name,documents,layoutBlocks,library}=WaffleNavHost.project();return JSON.parse(JSON.stringify({project:{name,documents,layoutBlocks},library:library.map(d=>d.id)}));});
      for(const d of project.documents) for(const i of d.items) if(i.kind==="part") assert.equal(library.filter(id=>id===i.def).length,1,i.ref+" has its definition once: "+library.join(", "));
      return what(project);
    };
    const place=async item=>{
      await page.evaluate(([item,def])=>{const h=WaffleNavHost,p=h.project(),doc=h.docById("root"),add=p.library.some(d=>d.id===def.id)?[]:[def];
        h.edit(()=>{p.library.push(...add);doc.items.push(item);},"Place part",[{doc,items:[item]},{library:add}]);},[item,defs.get(item.def)]);
      await page.evaluate(()=>WaffleNavHost.act("save-all"));
      await page.waitForFunction(()=>!WaffleNavHost.folderProject().dirty);
    };
    // Holds M1 with the mouse while the disk changes, then drops it further on.
    const dragging=async during=>{
      await page.evaluate(()=>WaffleNavHost.zoomTo([-10,-10,90,60]));
      const [a,b,c]=await page.evaluate(xs=>{const h=WaffleNavHost,r=h.canvas().getBoundingClientRect();return xs.map(x=>{const [u,v]=h.view().worldToScreen([x,20]);return [r.left+u,r.top+v];});},[60,70,80]);
      await page.mouse.move(...a);await page.mouse.down();await page.mouse.move(...b,{steps:6});
      await page.waitForFunction(()=>!!WaffleNavHost.drag()?.before);
      await during();
      await page.mouse.move(...c,{steps:6});await page.mouse.up();await page.waitForFunction(()=>!WaffleNavHost.drag());
    };
    // (The editor starts to read a turn after the event. A new layout block is read when an output needs the whole project.)
    const disk=changes=>page.evaluate(async files=>{outside(files.map(f=>f.path),null,files);await new Promise(done=>setTimeout(done));const folder=WaffleNavHost.folderProject();await folder.synchronize([]);await folder.requireClosure({purpose:"print"});},files(changes));
    const outside={
      "a sheet read late, using the definition placed and one of its own":null,
      "an object and its definition in front":(p,root)=>{p.library.push(structuredClone(defs.get("std-tp")));root.items.unshift(part("tp1","std-tp"));},
      "an object changed":(p,root)=>{root.items.find(i=>i.id==="r2").value="22k";},
      "an object removed":(p,root)=>{root.items=root.items.filter(i=>i.id!=="r3");},
      "a small value of a board":(p,root,board)=>{board.pdn.ac.vrmL=1e-6;},
      "a layout block":p=>{p.layoutBlocks=[{format:"waffle-block",version:2,id:"lb1",name:"Block",size:[12,4],items:[],library:[]}];},
      "a layout block renamed, and one before it":p=>{p.layoutBlocks[0].name="Renamed block";p.layoutBlocks.unshift({...structuredClone(p.layoutBlocks[0]),id:"lb0",name:"First block"});},
      "the documents in another order":p=>{p.documents.push(p.documents.shift());},
      "a project field":p=>{p.name="Bench supply rev B";},
      "a sheet removed":p=>{p.documents=p.documents.filter(d=>d.id!=="load");}
    }, done=[];
    let n=0;
    for(const [name,change] of Object.entries(outside)) {
      const item=part("s"+n++,"std-c"), placed=(p,root)=>root.items.push(item);
      await place(item);
      if(change) await dragging(async()=>{
        await page.evaluate(()=>{told.length=0;});
        await disk([...done,placed,change]);
        if(name!=="an object changed") return;
        const told=await page.evaluate(()=>globalThis.told);
        assert.deepEqual([told[0],told.at(-1)],["reread","reread"],"the drag taken up again and the file read are both told: "+told);
        assert.ok(told.includes("folder-owner"));
      });
      else {await show("load");await show("root");await page.waitForFunction(()=>WaffleNavHost.project().documents.some(d=>d.id==="load"));}
      const both=what(bench([...done,placed,...(change?[change]:[])])), without=revised&&change ? both : what(bench([...done,...(change?[change]:[])]));
      if(change) {
        const rest=/^m1=.* at 60\.000$/, moved=await state();
        assert.deepEqual({...moved,items:moved.items.filter(i=>!i.startsWith("m1="))},{...both,items:both.items.filter(i=>!rest.test(i))},name+": it is in the editor");
        assert.ok(!moved.items.some(i=>rest.test(i)),name+": the drag went on");
        assert.deepEqual(await state("undo"),both,name+": Undo takes back the drag only");
      } else assert.deepEqual(await state(),both,name+": it is in the editor");
      assert.deepEqual(await state("undo"),without,name+": Undo takes back the placed part only");
      if(without!==both) assert.deepEqual(await state("redo"),both,name+": Redo places it again");
      await page.evaluate(()=>WaffleNavHost.edit(()=>{WaffleNavHost.docById("root").items[0].value="1M";},"Edit value"));
      assert.deepEqual(await state("undo"),both,name+": it is no part of the next edit");
      done.push(placed,...(change?[change]:[]));
    }
    console.log("PASS "+(revised?"with board revisions, ":"")+"Undo and Redo keep "+Object.keys(outside).join(", "));
    const last=(p,root)=>{root.items.push({...root.items.pop(),value:"1n"});};
    await disk([...done,last]);
    assert.deepEqual(await page.evaluate(()=>[WaffleNavHost.undoSteps().history.length,document.getElementById("status").textContent]),
      [0,revised ? "Changes saved in another window are open here. Undo starts again from this point." :
        "Some of your changes can no longer be undone: the same objects changed outside Waffle."]);
    assert.deepEqual(await state("undo"),what(bench([...done,last])),"nothing is left to undo");
    console.log("PASS an outside change to the part last placed ends Undo there, with one notice");
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}
async function removedOutside(browser) {
  const all=benchFiles(()=>true), fewer=benchFiles(id=>!["s1","s2","s3"].includes(id)).find(f=>f.path==="Bench supply.waffle");
  const context=await browser.newContext({viewport:{width:1400,height:900}}), page=await context.newPage(), errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await context.addInitScript(folderHost,all);
    await page.goto(pathToFileURL(path.join(app,"index.html")).href);
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await page.evaluate(()=>{WafflePower.setMode("always");WaffleNavHost.act("open");});
    await page.waitForFunction(()=>WaffleNavHost.folderProject()?.hasPresented("root"),null,{timeout:15000});
    // Every sheet open in a tab, S3 shown.
    for(const id of ["s1","s2","s3","s4","s5","s6","s3"]) {
      await page.evaluate(id=>WaffleNavHost.selectDocument(id),id);
      await page.waitForFunction(id=>WaffleNavHost.doc().id===id,id);
    }
    // Waits for every reload the watcher events started; returns what the window shows.
    const settled=()=>page.evaluate(async()=>{
      const f=WaffleNavHost.folderProject();
      await f.synchronize([]);
      const modals=[...document.querySelectorAll("dialog")].filter(d=>d.matches(":modal"));
      return {modals:modals.map(d=>({title:d.querySelector("h2")?.textContent,text:d.textContent,
          backdrop:getComputedStyle(d,"::backdrop").backgroundColor})),
        documents:WaffleNavHost.project().documents.map(d=>d.id),shown:WaffleNavHost.doc().id,
        tabs:[...document.querySelectorAll("#document-tabs [data-tab]")].map(t=>t.dataset.tab),
        openTabs:f.localState.openTabs,status:document.getElementById("status")?.textContent,conflicts:[...f.conflicts.keys()]};
    });
    const removed=["S1 Power.wsch","S2 MCU.wsch","S3 Headers.wsch"];
    await page.evaluate(([paths,manifest])=>outside(paths,manifest),[[fewer.path,...removed],fewer]);
    const gone=await settled();
    assert.deepEqual(gone.modals,[],"no prompt for documents deliberately removed from the project");
    assert.equal(gone.status,"3 documents were removed from the project outside Waffle: S1 Power, S2 MCU, S3 Headers.");
    for(const id of ["s1","s2","s3"]) {
      assert.ok(!gone.documents.includes(id) && !gone.tabs.includes(id) && !gone.openTabs.includes(id),id+" left the project and its tab closed: "+JSON.stringify(gone));
    }
    assert.notEqual(gone.shown,"s3","the shown sheet left; another document shows");
    assert.ok(gone.tabs.includes(gone.shown));
    await page.evaluate(paths=>again(paths),removed);
    assert.deepEqual((await settled()).modals,[],"a repeated event asks nothing");
    await page.evaluate(()=>again([],true));
    const overflow=await settled();
    assert.deepEqual(overflow.modals,[],"an overflow event asks nothing");
    assert.deepEqual(overflow.documents,gone.documents);
    console.log("PASS three open sheets removed from the project outside Waffle leave it with one notice and no prompt, however often the watcher repeats");
    const missing=["S4 ADC.wsch","S5 Sensors.wsch","S6 Display.wsch"];
    await page.evaluate(paths=>outside(paths),missing);
    const asked=await settled();
    assert.equal(asked.modals.length,1,"one prompt for three missing files: "+JSON.stringify(asked.modals));
    assert.equal(asked.modals[0].title,"Documents missing");
    assert.match(asked.modals[0].text,/S4 ADC, S5 Sensors and S6 Display are missing on disk/);
    assert.deepEqual(asked.conflicts.sort(),["s4","s5","s6"]);
    await page.evaluate(paths=>again(paths),missing);
    assert.equal((await settled()).modals.length,1,"a repeated event opens no second prompt");
    await page.evaluate(()=>again([],true));
    assert.equal((await settled()).modals.length,1,"an overflow event opens no second prompt");
    const prompt=page.locator("dialog[open]").filter({hasText:"are missing on disk"});
    assert.deepEqual(await prompt.locator(".ui-dialog-actions button").allTextContents(),["Cancel","Restore saved copies"]);
    await prompt.getByRole("button",{name:"Restore saved copies",exact:true}).click();
    await page.waitForFunction(()=>!WaffleNavHost.folderProject().conflicts.size,null,{timeout:10000})
      .catch(()=>assert.fail("Restore saved copies restores every listed document"));
    const restored=await settled();
    assert.deepEqual(restored.modals,[]);
    assert.equal(restored.status,"3 documents restored.");
    assert.deepEqual(await page.evaluate(paths=>paths.map(onDisk),missing),[true,true,true]);
    assert.deepEqual(await page.evaluate(()=>["s4","s5","s6"].map(id=>WaffleNavHost.folderProject().getDocumentRef(id).missing)),[undefined,undefined,undefined]);
    console.log("PASS three open sheets whose files went missing are asked about once, and Restore saved copies writes each back");
    // Locate reads asynchronously. A file returning and disappearing again creates a new conflict for the same ID.
    const located=all.find(row=>row.path===missing[0]);
    await page.evaluate(row=>{
      WaffleHost.pickFile=async()=>({async arrayBuffer(){
        if (!window.finishLocate) await new Promise(resolve=>{window.finishLocate=resolve;});
        return Uint8Array.from(atob(row.base64),c=>c.charCodeAt(0)).buffer;
      }});
      outside([row.path]);
    },located);
    const locate=page.getByRole("button",{name:"Locate document…",exact:true});
    await locate.click();
    await page.waitForFunction(()=>!!window.finishLocate);
    await page.evaluate(row=>outside([row.path],row),located);
    assert.deepEqual((await settled()).conflicts,[]);
    await page.evaluate(path=>outside([path]),located.path);
    assert.deepEqual((await settled()).conflicts,["s4"]);
    await page.evaluate(()=>finishLocate());
    await locate.waitFor();
    assert.equal(await page.evaluate(path=>onDisk(path),located.path),false,"the old Locate cannot restore a new conflict");
    await locate.click();
    await page.waitForFunction(path=>onDisk(path)&&!WaffleNavHost.folderProject().conflicts.size,located.path);
    console.log("PASS only a fresh Locate can restore a replacement conflict for the same document");

    const two=benchFiles(id=>["s5","s6"].includes(id)).find(f=>f.path===fewer.path);
    await page.evaluate(async manifest=>{
      const h=WaffleNavHost;
      await h.selectDocument("s4");
      const doc=h.doc(), item={id:"local",kind:"netlabel",text:"VCC",x:0,y:0};
      h.edit(()=>doc.items.push(item),"Add label",[{doc,items:[item]}]);
      outside([manifest.path,"S4 ADC.wsch"],manifest);
    },two);
    const removal=page.getByRole("dialog",{name:"Document removed",exact:true});
    await removal.getByText(/S4 ADC was removed/).waitFor();
    await removal.getByRole("button",{name:"Discard document",exact:true}).click();
    await page.waitForFunction(()=>!WaffleNavHost.project().documents.some(doc=>doc.id==="s4"));

    // A removal confirmation only covers the edit shown. A later change needs its own answer.
    const rename=(id,name)=>page.evaluate(([id,name])=>{
      const h=WaffleNavHost, doc=h.docById(id);
      return h.edit(()=>{doc.name=name;}, "Rename", [{doc,items:[],fields:["name"]}]);
    },[id,name]);
    const unlist=async n=>{
      const manifest=benchFiles(id=>+id.slice(1)>n).find(f=>f.path==="Bench supply.waffle");
      await page.evaluate(([file,root])=>outside([root.path,file],root),[missing[n-4],manifest]);
    };
    const removedDialog=page.getByRole("dialog",{name:"Document removed",exact:true});
    const discard=removedDialog.getByRole("button",{name:"Discard document",exact:true});
    assert.ok(await rename("s5","First edit"));
    await unlist(5);
    await removedDialog.waitFor();
    assert.ok(await rename("s5","Later edit"));
    await discard.click();
    await removedDialog.getByText(/Later edit/).waitFor();
    await removedDialog.getByRole("button",{name:"Keep in project"}).click();
    assert.deepEqual(await page.evaluate(()=>[WaffleNavHost.docById("s5").name,WaffleNavHost.folderProject().modified("s5")]),["Later edit",true]);
    assert.ok(await rename("s6","Fresh edit"));
    await unlist(6);
    await discard.click();
    await page.waitForFunction(()=>!WaffleNavHost.docById("s6"));
    // (An edit that does not name what it changes would take the sheet that left as its own, and Undo would bring it back.)
    await page.evaluate(()=>{const h=WaffleNavHost;h.edit(()=>{h.docById("s5").name="Next edit";},"Rename");h.act("undo");});
    const left=await settled();
    assert.ok(left.documents.includes("s5") && !left.documents.includes("s6"),"a discarded sheet is no part of the next edit: "+left.documents.join(", "));
    console.log("PASS late edits need fresh removal approval and Keep in project preserves them");
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}
// A board edit leaves its journal record to the next frame (undo-store.js recordLater). Nothing in between takes the
// project for saved: another window's save, the handover to another window, a page that closes or is hidden (which runs
// no frame), a discard, a switch to another project.
async function waitingRecord(browser) {
  const bench=text=>{
    const p=Waffle.project("Bench supply",[]), [root,board]=p.documents;
    p.id="bench";root.id="root";root.name="Supply";board.id="board";board.name="Board";
    board.items.push({kind:"netlabel",id:"t1",x:1,y:1,text});
    return WaffleFormat2Model.fromEditor(p,{entryDocument:"root"}).files.map(({path,file})=>{
      const bytes=WaffleFormat2.serialize(file);
      return {path:path.endsWith(".waffle") ? "Bench supply.waffle" : path,base64:Buffer.from(bytes).toString("base64"),sha256:WaffleFormat2.sha256(bytes)};
    });
  };
  const context=await browser.newContext({viewport:{width:1400,height:900}}), page=await context.newPage(), errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await context.addInitScript(folderHost,bench("SAVED"));
    await context.addInitScript(()=>{
      // (Verification records every edit at once.)
      globalThis.ATRIUM_UNDO_VERIFY=undefined;
      const open=WaffleHost.open;
      WaffleHost.open=async()=>{const files=await open();files[0].folderProject.draftScope="bench";return files;};
      WaffleHost.setDirty=value=>{globalThis.hostTold=value;};
    });
    await page.goto(pathToFileURL(path.join(app,"index.html")).href);
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await page.evaluate(()=>{WafflePower.setMode("always");WaffleNavHost.act("open");});
    await page.waitForFunction(()=>WaffleNavHost.folderProject()?.hasPresented("root"),null,{timeout:15000});
    await page.evaluate(()=>WaffleNavHost.selectDocument("board"));
    await page.waitForFunction(()=>WaffleNavHost.folderProject().hasPresented("board"));
    await page.evaluate(()=>{
      const h=WaffleNavHost, folder=h.folderProject(), frame=window.requestAnimationFrame, timeout=window.setTimeout;
      globalThis.label=()=>h.docById("board").items[0].text;
      globalThis.edit=text=>{const item=h.docById("board").items[0];h.edit(()=>{item.text=text;},"Edit",[item.id]);};
      // No frame and no later timer (a draft's own delay) runs from now on, until frames(true).
      globalThis.frames=on=>{
        window.requestAnimationFrame=on ? frame : ()=>1;
        window.setTimeout=on ? timeout : (fn,ms,...rest)=>ms>=1000 ? 0 : timeout(fn,ms,...rest);
        if(on)h.flushChrome();
      };
      globalThis.drafted=async text=>{
        const S=WaffleFolderDrafts.storage;
        for(const head of await S.list(JSON.stringify(["bench","bench"]))) if(JSON.stringify(await S.read(head)).includes(text)) return true;
        return false;
      };
      globalThis.kept=async text=>{
        for(let n=0;n<80 && !await drafted(text);n++) await new Promise(done=>setTimeout(done,50));
        return drafted(text);
      };
      globalThis.saved=async()=>{await h.saveAll();return [folder.dirty,label()];};
    });
    // (A design request still under way reads the journal at the next edit, which ends it. So the second edit is the one asked about.)
    assert.deepEqual(await page.evaluate(async()=>{
      const records=[], off=WaffleUndoStore.onAuthored(()=>records.push(1));
      edit("ZERO");edit("ONE");
      const before=records.length;
      await new Promise(done=>requestAnimationFrame(()=>setTimeout(done)));
      off();
      return [before,records.length];
    }),[1,2],"an ordinary edit leaves its record to the frame");
    assert.deepEqual(await page.evaluate(()=>saved()),[false,"ONE"]);
    assert.deepEqual(await page.evaluate(async()=>{
      frames(false);edit("TWO");
      const told=[WaffleNavHost.hasAnyDirty(),WaffleNavHost.folderProject().modified("board")];
      edit("THREE");
      const {files}=await WaffleNavHost.designFiles({}), board=files.find(file=>file.path==="Board.wpcb");
      frames(true);
      return [told,new TextDecoder().decode(board.bytes).includes("THREE"),await saved()];
    }),[[true,true],true,[false,"THREE"]],"the unsaved state and a release have the edit at once");
    // The edit lands between the worker's last reply and the disk version's entry.
    const disk=bench("DISK").filter(f=>f.path==="Board.wpcb");
    assert.deepEqual(await page.evaluate(async disk=>{
      const folder=WaffleNavHost.folderProject(), post=Worker.prototype.postMessage;
      let edited=false;
      Worker.prototype.postMessage=function(message,...rest) {
        if(!edited && message?.op==="finishRead") {
          const reply=this.onmessage;
          this.onmessage=event=>{if(event.data.requestId===message.requestId){this.onmessage=reply;edited=true;edit("MINE");}return reply.call(this,event);};
        }
        return post.call(this,message,...rest);
      };
      try {outside(["Board.wpcb"],null,disk);await new Promise(done=>setTimeout(done));await folder.synchronize([]);}
      finally {Worker.prototype.postMessage=post;}
      return [edited,label()];
    },disk),[true,"MINE"],"an edit made as the disk version enters is kept and asked about");
    await page.getByRole("dialog",{name:"Document changed on disk"}).getByRole("button",{name:"Keep my changes",exact:true}).click();
    await page.waitForFunction(()=>!WaffleNavHost.folderProject().conflicts.size);
    assert.deepEqual(await page.evaluate(()=>saved()),[false,"MINE"]);
    console.log("PASS an edit whose record waits is not overwritten by another window's save");
    assert.deepEqual(await page.evaluate(async()=>{
      frames(false);edit("HANDED OVER");
      await WaffleNavHost.folderProject().flushDrafts({required:true});
      const held=await drafted("HANDED OVER");
      frames(true);
      return [held,await saved()];
    }),[true,[false,"HANDED OVER"]],"the draft another window waits for holds its edit");
    assert.deepEqual(await page.evaluate(async()=>{
      frames(false);edit("PAGE CLOSED");dispatchEvent(new PageTransitionEvent("pagehide"));
      const held=await kept("PAGE CLOSED");
      frames(true);
      return [held,await saved()];
    }),[true,[false,"PAGE CLOSED"]],"a page that closes keeps the edit in a draft");
    assert.deepEqual(await page.evaluate(async()=>{
      const before=hostTold;
      frames(false);edit("HIDDEN");
      Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});
      Object.defineProperty(document,"hidden",{configurable:true,value:true});
      document.dispatchEvent(new Event("visibilitychange"));
      const told=[before,hostTold], held=await kept("HIDDEN");
      // An edit made while the page stays hidden. (Only what the host was told is read, once the save has cleared the
      // draft: asking the project, as that does too, would record the edit.)
      const between=[await saved(),hostTold];
      await WaffleNavHost.folderProject().flushDrafts();
      edit("STILL HIDDEN");
      for(let n=0;n<40 && !hostTold;n++) await new Promise(done=>setTimeout(done,50));
      const later=hostTold;
      delete document.visibilityState;delete document.hidden;document.dispatchEvent(new Event("visibilitychange"));frames(true);
      return [told,held,between,later,await saved()];
    }),[[false,true],true,[[false,"HIDDEN"],false],true,[false,"STILL HIDDEN"]],"a hidden page tells the host of each edit and keeps it in a draft");
    console.log("PASS the handover, a page that closes and a hidden page keep an edit whose record waits");
    assert.deepEqual(await page.evaluate(async()=>{
      const h=WaffleNavHost, folder=h.folderProject();
      frames(false);edit("DISCARDED");
      const done=await WaffleFolderProjectUI.revertOwner(folder,"board",h);
      frames(true);
      return [done,label(),folder.dirty];
    }),[true,"STILL HIDDEN",false],"Don't Save takes back the edit just made");
    assert.deepEqual(await page.evaluate(async()=>{
      const h=WaffleNavHost, session=h.activeSession(), folder=h.folderProject();
      frames(false);edit("PARKED");
      await h.openProject(Waffle.project("Other",[]),{dirty:false});
      const parked=[h.activeSession()!==session,session.isDirty(),h.hasAnyDirty(),folder.modified("board")];
      frames(true);
      await h.activateProject(session.id);
      return [parked,h.isDirty(),await saved()];
    }),[[true,true,true,true],true,[false,"PARKED"]],"a project left right after an edit is unsaved");
    // (Closing a project first ends what the pointer holds, which can be an edit after the last question.)
    assert.equal(await page.evaluate(async()=>{
      const h=WaffleNavHost;
      frames(false);edit("PROJECT CLOSED");
      h.closeProjectEntry(h.activeProjectId());
      return kept("PROJECT CLOSED");
    }),true,"a project closed right after an edit keeps it in a draft");
    console.log("PASS a discard, a switch to another project and a closed project right after an edit know of it");
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}
const pick=(stage,keys)=>keys.map(key=>({...stage.get(key),path:key}));
const changed=pick(after,["Bench supply.waffle","Supply.wsch","libraries/Test point.wlib"]);
const changedLater=pick(later,["Bench supply.waffle","Supply.wsch","libraries/Capacitor.wlib"]);
for(const [key,file] of before) file.path=key;
(async()=>{
 const browser=await chromium.launch({headless:true,args:["--allow-file-access-from-files"],
   ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})});
 const context=await browser.newContext({viewport:{width:1400,height:900}});
 const page=await context.newPage(), errors=[];
 page.on("pageerror",e=>errors.push(e.message));
 page.setDefaultTimeout(10000);
 try{
  await context.addInitScript(payload=>{
    // Every outside change below must enter the undo store with all it writes named.
    globalThis.ATRIUM_UNDO_VERIFY="throw";
    const files=new Map(payload.before.map(f=>[f.path,f]));
    let seq=0, held=null;
    globalThis.outsideChange=list=>{
      for(const f of list) files.set(f.path,f);
      dispatchEvent(new CustomEvent("folderChanged",{detail:{grant:"root-grant",seq:++seq,paths:list.map(f=>f.path)}}));
    };
    // holdRead(path): the next read of path waits until release(); held() says whether it is waiting.
    globalThis.holdRead=path=>{held={path,waiting:false};held.done=new Promise(resolve=>held.release=resolve);};
    globalThis.readHeld=()=>!!held?.waiting;
    globalThis.releaseRead=()=>{const h=held;held=null;h.release();};
    // breakFile(path): the file loses its final byte (a truncated write); restoreFile(path) puts it back.
    const intact=new Map();
    globalThis.breakFile=path=>{const f=files.get(path);intact.set(path,f);files.set(path,{...f,base64:btoa(atob(f.base64).slice(0,-1))});};
    globalThis.restoreFile=path=>files.set(path,intact.get(path));
    globalThis.WaffleHost={
      platform:"mac",async open(){return [{name:"Bench supply.waffle",folderProject:{grant:"root-grant",manifest:"Bench supply.waffle",name:"Bench supply"}}];},
      async folderReadLease(){return {lease:"read-lease"};}, async folderRelease(){}, async folderAdopt(){return true;},
      async folderClose(){}, async folderLocalState(){return {};}, finishedOpening(){}, markOpened(){}, clearProjectPath(){}, setDirty(){},
      async folderRead({paths}){
        if(held && paths.includes(held.path)){held.waiting=true;await held.done;}
        return {files:paths.map(path=>{const f=files.get(path);if(!f)throw Error("Missing "+path);
          const bytes=Uint8Array.from(atob(f.base64),x=>x.charCodeAt(0));return {path,bytes,length:bytes.length,sha256:f.sha256};})};
      }
    };
  },{before:[...before.values()]});
  await page.goto(pathToFileURL(path.join(app,"index.html")).href);
  await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
  await page.evaluate(()=>{WafflePower.setMode("always");WaffleNavHost.act("open");});
  await page.waitForFunction(()=>WaffleNavHost.folderProject()?.hasPresented("root"),null,{timeout:15000});
  assert.equal(await page.evaluate(()=>typeof globalThis.WaffleFormat2Model),"undefined",
    "a folder open does not load the format-2 model, so the outside change below meets a session without it");
  await page.evaluate(changed=>outsideChange(changed),changed);
  await page.waitForFunction(()=>WaffleNavHost.project().library.some(def=>def.id==="std-tp"),null,{timeout:10000})
    .catch(()=>assert.fail("the new part's definition is installed with the sheet that places it"));
  const state=await page.evaluate(()=>({parts:WaffleNavHost.doc().items.filter(i=>i.kind==="part").map(i=>i.ref),
    ready:WaffleNavHost.folderProject().ownerReady("root"),name:WaffleNavHost.project().name,
    header:document.getElementById("project-name")?.textContent,title:document.title}));
  assert.deepEqual(state,{parts:["R1","TP1"],ready:true,name:"Bench supply rev B",header:"Bench supply rev B",title:"Bench supply rev B — Waffle"});
  // TP1 is not on the board, so live checks report that; they never report its footprint as missing.
  const findings=()=>page.evaluate(()=>[...(WaffleChecks.violations()||[])].filter(v=>v.objects?.some(o=>o.id==="tp1")).map(v=>v.check));
  await page.waitForFunction(()=>[...(WaffleChecks.violations()||[])].some(v=>v.objects?.some(o=>o.id==="tp1")),null,{timeout:15000});
  assert.ok(!(await findings()).includes("schematic.missingFootprint"),"TP1 has a footprint: "+(await findings()).join(", "));
  console.log("PASS an outside change installs the new part with its definition and the new project name, without the format-2 model");
  const boardPath=await page.evaluate(()=>{const f=WaffleNavHost.folderProject();return f.getDocumentRef(f.documents().find(d=>d.kind==="pcb").id).path;});
  assert.deepEqual(await page.evaluate(()=>({load:WaffleNavHost.folderProject().ownerReady("load"),board:WaffleNavHost.folderProject().ownerReady("board")})),
    {load:false,board:false},"neither the Load sheet nor the board is read yet");
  await page.evaluate(path=>breakFile(path),boardPath);
  // Export PDF opens at once with the current sheet chosen and lists every document of the manifest.
  await page.evaluate(()=>WaffleNavHost.act("export-pdf"));
  const dialog=page.locator("dialog.print-dialog[open]");
  await dialog.waitFor();
  assert.deepEqual(await dialog.locator("input.ui-checkbox").evaluateAll(boxes=>boxes.slice(0,3).map(b=>b.checked)),[true,false,false]);
  await page.waitForFunction(()=>/page/.test(document.querySelector("dialog.print-dialog .ui-dialog-status")?.textContent));
  await page.keyboard.press("Escape");
  const previewReads=await page.evaluate(()=>WaffleNavHost.folderProject().metrics().reads.map(r=>r.path));
  assert.ok(previewReads.includes("Load.wsch") && !previewReads.includes(boardPath),"the preview reads the Load sheet, not the board: "+previewReads.join(", "));
  // The one-sheet PDF reads the schematic sheets it links to (Load) and nothing else: not the broken board.
  const vectors=o=>page.evaluate(async o=>{
    const reads=WaffleNavHost.folderProject().metrics().reads.length;
    const pages=await WafflePrint.prepareDocument(WaffleNavHost.project(),{...o,date:new Date(0)},{},r=>r.pages.map(p=>JSON.stringify(p.list)));
    return {pages,read:WaffleNavHost.folderProject().metrics().reads.slice(reads).map(r=>r.path)};
  },o);
  const one=await vectors({documents:["root"],attachments:false});
  assert.equal(await page.evaluate(()=>WaffleNavHost.folderProject().ownerReady("board")),false,"the board is not read");
  await assert.rejects(page.evaluate(()=>WafflePrint.prepareDocument(WaffleNavHost.project(),{attachments:false},{},r=>r)),
    error=>error.message.includes(boardPath+": A native file needs"),"a whole-project PDF refuses, naming the broken board");
  await page.evaluate(path=>restoreFile(path),boardPath);
  await page.evaluate(()=>WaffleNavHost.folderProject().requireClosure({purpose:"print"}));
  const full=await vectors({documents:["root"],attachments:false});
  assert.deepEqual(full.read,[],"with everything loaded, nothing more is read");
  assert.deepEqual(one.pages,full.pages,"the one-sheet PDF equals the one made with everything loaded");
  console.log("PASS a one-sheet PDF reads only what it draws, is unaffected by a broken board, and equals the fully loaded one");
  await page.keyboard.press("Escape");
  // The next outside change places C1; while its new definition is read, the user edits R1 on the same sheet.
  await page.evaluate(()=>holdRead("libraries/Capacitor.wlib"));
  await page.evaluate(changed=>outsideChange(changed),changedLater);
  await page.waitForFunction(()=>readHeld());
  await page.evaluate(()=>{const r1=WaffleNavHost.doc().items.find(i=>i.id==="r1");WaffleNavHost.edit(()=>{r1.value="22k";},"Edit value",[r1.id]);});
  await page.evaluate(()=>releaseRead());
  await page.waitForFunction(()=>WaffleNavHost.folderProject().conflicts.has("root"),null,{timeout:10000})
    .catch(()=>assert.fail("a sheet edited while its outside change was read is a conflict"));
  assert.deepEqual(await page.evaluate(()=>WaffleNavHost.doc().items.filter(i=>i.kind==="part").map(i=>i.ref+"="+i.value)),["R1=22k","TP1=TP"],
    "the edit made during the read stays; the disk version waits for review");
  console.log("PASS an edit made while an outside change's definition is read is kept, and the change becomes a conflict");
  // Its prompt, by the label a person reads: Keep my changes keeps the edit made here (R1 stays 22k; the disk version would
  // put back 10k). The part the outside change added comes with it.
  await page.getByRole("dialog",{name:"Document changed on disk"}).getByRole("button",{name:"Keep my changes",exact:true}).click();
  await page.waitForFunction(()=>!WaffleNavHost.folderProject().conflicts.size,null,{timeout:10000})
    .catch(()=>assert.fail("Keep my changes resolves the conflict"));
  assert.deepEqual(await page.evaluate(()=>WaffleNavHost.doc().items.filter(i=>i.kind==="part").map(i=>i.ref+"="+i.value)),["R1=22k","TP1=TP","C1=100n"],
    "Keep my changes keeps the edit made here");
  console.log("PASS Keep my changes keeps the edit made here");
  // Dispatch a real editor edit after the manifest request leaves the page.
  const renamed=await page.evaluate(async changed=>{
    const h=WaffleNavHost, folder=h.folderProject(), post=Worker.prototype.postMessage;
    let edited=false;
    Worker.prototype.postMessage=function(message,...args) {
      const result=post.call(this,message,...args);
      if(!edited && message.op==="manifest" && message.install!==false) {
        edited=true;
        queueMicrotask(()=>h.edit(()=>{h.project().name="Local rename";},"Rename",[{fields:["name"]}]));
      }
      return result;
    };
    try {
      outsideChange(changed);
      await folder.synchronize([],true);
      return {edited,name:h.project().name,dirty:folder.dirty,undo:h.undoSteps().history.length>0};
    } finally {Worker.prototype.postMessage=post;}
  },pick(files(2,"Disk name"),["Bench supply.waffle"]));
  assert.deepEqual(renamed,{edited:true,name:"Local rename",dirty:true,undo:true});
  console.log("PASS a rename made during a manifest refresh stays dirty and undoable");
  const settings=page.getByRole("dialog",{name:"Project settings changed on disk"});
  await settings.getByText(/Both windows changed name/).waitFor();
  assert.equal(await settings.getByRole("button",{name:"Merge",exact:true}).count(),0);
  await settings.getByRole("button",{name:"Use disk version",exact:true}).click();
  await page.waitForFunction(()=>WaffleNavHost.project().name==="Disk name"&&!WaffleNavHost.folderProject().conflicts.size);
  assert.equal(await page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.id==="r1").value),"22k");
  console.log("PASS resolving a conflicting project name preserves the local sheet edit");
  assert.deepEqual(errors,[]);
  await removedOutside(browser);
  await waitingRecord(browser);
  for(const revised of [false,true]) await undoAcross(browser,revised);
 } catch(error) {
  const state=await page.evaluate(()=>({status:document.querySelector("#status")?.textContent,
    library:globalThis.WaffleNavHost?.project().library.map(d=>d.id)})).catch(()=>null);
  console.error(state);
  throw error;
 } finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
