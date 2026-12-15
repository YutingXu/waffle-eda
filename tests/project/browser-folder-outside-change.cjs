"use strict";
// A folder project changed outside Waffle (an MCP write, a git pull): the open editor installs the
// new part with its definition and the new project name, in a session that never needed the
// format-2 model. The window title follows the rename. A sheet changed on disk while the user edits it
// during the read of its new definition is a conflict, not an overwrite. Print and Export PDF wait for every
// member and definition.
// Real app controls and workers, with native folder grants backed by an in-memory fixture.
// Run with installed Chrome and Playwright Core.
const assert=require("node:assert/strict"),path=require("node:path"),{pathToFileURL}=require("node:url");
const {chromium}=require("../support/playwright.cjs"), app=path.resolve(__dirname,"../../app");
for(const name of ["model","source-file","format-2-codec","format-2-units","format-2-values","format-2-model","parts"])
  require(require("../support/app-source-paths.cjs").appFileFrom(app, name+".js"));
const defs=new Map(WaffleParts.catalogue.map(def=>[def.id,def]));
// The project before and after the outside changes. Stage 1: one more part (TP1, with its new definition) and a
// new name. Stage 2: one more part again (C1, with its new definition).
function files(stage) {
  const after=stage>0, p=Waffle.project(after?"Bench supply rev B":"Bench supply",[]), [root,board]=p.documents, load=Waffle.sheet("schematic","Load");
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
  assert.equal(await page.evaluate(()=>WaffleNavHost.folderProject().completeFor("print")),false,"the Load sheet is not loaded yet");
  await page.evaluate(()=>WaffleNavHost.act("export-pdf"));
  await page.locator("dialog[open]").first().waitFor();
  assert.deepEqual(await page.evaluate(()=>({complete:WaffleNavHost.folderProject().completeFor("print"),
    sheets:WaffleNavHost.project().documents.filter(d=>d.kind==="schematic").map(d=>d.id).sort()})),{complete:true,sheets:["load","root"]},
    "Export PDF lists and prints every sheet with every definition");
  console.log("PASS Export PDF waits for every member and definition before it opens");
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
  assert.deepEqual(errors,[]);
 } catch(error) {
  const state=await page.evaluate(()=>({status:document.querySelector("#status")?.textContent,
    library:globalThis.WaffleNavHost?.project().library.map(d=>d.id)})).catch(()=>null);
  console.error(state);
  throw error;
 } finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
