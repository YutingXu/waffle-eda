"use strict";
// An untitled project takes the name of the folder it is first saved to (every host names the project
// file after that folder); a named project keeps its name; Save As names a still-untitled copy after its
// new folder. The tree header, window title and saved manifest agree at once.
// Real app controls and workers, with native folder grants backed by a temporary directory.
// Run with installed Chrome and Playwright Core.
const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto");
const {chromium}=require("../support/playwright.cjs");
const {createStaticServer}=require("../support/browser-app-server.cjs");
const app=path.resolve(__dirname,"../../app"), sha=bytes=>createHash("sha256").update(bytes).digest("hex");
(async()=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"waffle-first-save-")));
  const server=createStaticServer({root:app,decode:true,requireFile:true});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const browser=await chromium.launch({headless:true,...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})});
  const grants=new Map(), errors=[];
  // The next folder the user creates in the host's chooser; the host names the project file after it.
  let folders=[], picked=null;
  const offer=manifest=>{const grant="grant-"+grants.size;grants.set(grant,manifest);return {grant,manifest:path.basename(manifest),name:path.basename(path.dirname(manifest))};};
  const member=(grant,file)=>path.resolve(path.dirname(grants.get(grant)),file);
  const manifestName=folder=>{const file=fs.readdirSync(folder).find(name=>name.endsWith(".waffle") && !name.startsWith("."));
    return {file,name:fs.readFileSync(path.join(folder,file),"utf8").match(/"name":"([^"]*)"/)?.[1]};};
  try {
    const context=await browser.newContext({viewport:{width:1400,height:900}}), page=await context.newPage();
    page.on("pageerror",e=>errors.push(e.message)); page.setDefaultTimeout(20000);
    await page.exposeFunction("testHost",async(action,q={})=>{
      if(action==="pick")return [{name:path.basename(picked),folderProject:offer(picked)}];
      if(action==="create"){const dir=path.join(tmp,folders.shift());fs.mkdirSync(dir);return offer(path.join(dir,path.basename(dir)+".waffle"));}
      if(action==="read")return {files:q.paths.flatMap(file=>{const f=member(q.grant,file);if(!fs.existsSync(f))return [];
        const data=fs.readFileSync(f);return [{path:file,sha256:sha(data),length:data.length,data:data.toString("base64")}];})};
      if(action==="commit"){const hashes={};
        for(const item of q.plan){const f=member(q.grant,item.path),was=fs.existsSync(f)?fs.readFileSync(f):null;
          assert.equal(item.expected,was?sha(was):null,item.path);
          if(item.remove){fs.unlinkSync(f);continue;}
          let next;
          if(item.data!=null)next=Buffer.from(item.data,"base64");
          else{let at=0;const pieces=[];for(const e of item.splice.edits){pieces.push(was.subarray(at,e.offset),Buffer.from(e.insert));at=e.offset+e.remove;}
            pieces.push(was.subarray(at));next=Buffer.concat(pieces);}
          fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,next);hashes[item.path]=sha(next);}
        return {saved:true,hashes,transaction:"t"+Math.random()};}
      throw Error("Unexpected host action "+action);
    });
    await page.addInitScript(()=>{const call=(action,q)=>testHost(action,q);globalThis.WaffleHost={
      open:()=>call("pick"),chooseProjectFolder:()=>call("create"),folderRead:q=>call("read",q),folderCommit:q=>call("commit",q),
      folderReadLease:async q=>({lease:q.grant+"/lease"}),folderRelease:async()=>true,folderAdopt:async()=>true,folderClose:async()=>true,
      folderLocalState:async()=>({}),setDirty(){},finishedOpening(){},markOpened(){},clearProjectPath(){}};});
    await page.goto("http://127.0.0.1:"+server.address().port+"/index.html");
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    const shown=()=>page.evaluate(()=>({name:WaffleNavHost.project().name,header:document.getElementById("project-name").textContent,
      title:document.title.replace(/^• /,"")}));
    const saved=async(act,manifest)=>{
      await page.evaluate(act=>act==="save-as" ? WaffleNavHost.act("save-as") : WaffleNavHost.saveAll({download:false}),act);
      await page.waitForFunction(manifest=>WaffleNavHost.folderProject()?.manifestPath===manifest,manifest);
    };
    assert.equal((await shown()).name,"Untitled");
    folders=["USB Bridge"];
    await saved("save","USB Bridge.waffle");
    assert.deepEqual(await shown(),{name:"USB Bridge",header:"USB Bridge",title:"USB Bridge — Waffle"},"the first Save names the project after its folder");
    assert.deepEqual(manifestName(path.join(tmp,"USB Bridge")),{file:"USB Bridge.waffle",name:"USB Bridge"});
    folders=["Bench copy"];
    await saved("save-as","Bench copy.waffle");
    assert.deepEqual(await shown(),{name:"USB Bridge",header:"USB Bridge",title:"USB Bridge — Waffle"},"a named project keeps its name in a copy");
    assert.deepEqual(manifestName(path.join(tmp,"Bench copy")),{file:"Bench copy.waffle",name:"USB Bridge"});
    console.log("PASS the first Save names an untitled project after its folder; Save As keeps a named project's name");
    // A project saved as "Untitled" before this fix: its next Save As to a new folder names the copy after that folder.
    const legacy=path.join(tmp,"Legacy");
    fs.cpSync(path.join(tmp,"Bench copy"),legacy,{recursive:true});
    fs.renameSync(path.join(legacy,"Bench copy.waffle"),path.join(legacy,"Untitled.waffle"));
    const text=fs.readFileSync(path.join(legacy,"Untitled.waffle"),"utf8");
    fs.writeFileSync(path.join(legacy,"Untitled.waffle"),text.replace('"name":"USB Bridge"','"name":"Untitled"'));
    picked=path.join(legacy,"Untitled.waffle");
    await page.evaluate(()=>WaffleNavHost.act("open"));
    await page.waitForFunction(()=>WaffleNavHost.folderProject()?.manifestPath==="Untitled.waffle");
    assert.equal((await shown()).name,"Untitled");
    folders=["Renamed"];
    await saved("save-as","Renamed.waffle");
    assert.deepEqual(await shown(),{name:"Renamed",header:"Renamed",title:"Renamed — Waffle"},"Save As names a still-untitled copy after its folder");
    assert.deepEqual(manifestName(path.join(tmp,"Renamed")),{file:"Renamed.waffle",name:"Renamed"});
    assert.equal(manifestName(legacy).name,"Untitled","the original project is not renamed");
    console.log("PASS Save As names a still-untitled copy after its new folder and leaves the original alone");
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); server.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch(error=>{console.error(error);process.exitCode=1;});
