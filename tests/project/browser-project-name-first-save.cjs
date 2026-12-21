"use strict";
// An untitled project takes the name of the folder it is first saved to (every host names the project
// file after that folder); a named project keeps its name; Save As names a still-untitled copy after its
// new folder. The tree header and window title change in the same task, and agree with the saved manifest.
// The default name is the app language's; a blank name is untitled too.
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
    // Saves, then waits for the reopened folder and the header showing the project's name. The window title is
    // read whenever the header changes (a mutation observer runs before the next frame), so a title left for a
    // later frame fails here.
    const saved=async(act,manifest)=>{
      await page.evaluate(()=>{
        let last=document.getElementById("project-name")?.textContent;
        const seen=globalThis.headerChanges=[];
        globalThis.headerWatch?.disconnect();
        globalThis.headerWatch=new MutationObserver(()=>{
          const header=document.getElementById("project-name")?.textContent;
          if(header!==last){last=header;seen.push({header,title:document.title.replace(/^• /,"")});}
        });
        globalThis.headerWatch.observe(document.body,{subtree:true,childList:true,characterData:true});
      });
      await page.evaluate(act=>act==="save-as" ? WaffleNavHost.act("save-as") : WaffleNavHost.saveAll({download:false}),act);
      await page.waitForFunction(manifest=>WaffleNavHost.folderProject()?.manifestPath===manifest &&
        document.getElementById("project-name").textContent===WaffleNavHost.project().name,manifest);
      const {name,changes}=await page.evaluate(()=>({name:WaffleNavHost.project().name,changes:globalThis.headerChanges}));
      if(changes.length)assert.deepEqual(changes.at(-1),{header:name,title:name+" — Waffle"},"the window title changes with the header");
    };
    const opened=async(file,manifest)=>{
      picked=file; await page.evaluate(()=>WaffleNavHost.act("open"));
      await page.waitForFunction(manifest=>WaffleNavHost.folderProject()?.manifestPath===manifest,manifest);
    };
    // A copy of a saved project whose manifest says this name.
    const legacyCopy=(folder,name)=>{
      const dir=path.join(tmp,folder);
      fs.cpSync(path.join(tmp,"Bench copy"),dir,{recursive:true});
      fs.renameSync(path.join(dir,"Bench copy.waffle"),path.join(dir,"Untitled.waffle"));
      const text=fs.readFileSync(path.join(dir,"Untitled.waffle"),"utf8");
      fs.writeFileSync(path.join(dir,"Untitled.waffle"),text.replace('"name":"USB Bridge"','"name":'+JSON.stringify(name)));
      return path.join(dir,"Untitled.waffle");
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
    await opened(legacyCopy("Legacy","Untitled"),"Untitled.waffle");
    assert.equal((await shown()).name,"Untitled");
    folders=["Renamed"];
    await saved("save-as","Renamed.waffle");
    assert.deepEqual(await shown(),{name:"Renamed",header:"Renamed",title:"Renamed — Waffle"},"Save As names a still-untitled copy after its folder");
    assert.deepEqual(manifestName(path.join(tmp,"Renamed")),{file:"Renamed.waffle",name:"Renamed"});
    assert.equal(manifestName(legacy).name,"Untitled","the original project is not renamed");
    console.log("PASS Save As names a still-untitled copy after its new folder and leaves the original alone");
    // A blank or whitespace-only name is untitled too.
    await opened(legacyCopy("Blank","   "),"Untitled.waffle");
    folders=["Named from blank"];
    await saved("save-as","Named from blank.waffle");
    assert.equal((await shown()).name,"Named from blank","Save As names a blank-named copy after its folder");
    // In another app language, New Project starts with that language's default name, which counts as untitled.
    const pseudo=await page.evaluate(async()=>{await WaffleI18n.setLocale("en-XA");return WaffleProjectSession.untitledName();});
    assert.notEqual(pseudo,"Untitled");
    await page.evaluate(()=>WaffleNavHost.act("new"));
    const field=page.getByRole("textbox",{name:"New project",exact:true});
    assert.equal(await field.inputValue(),pseudo,"New Project offers the app language's default name");
    await field.press("Enter");
    await page.waitForFunction(pseudo=>WaffleNavHost.project().name===pseudo && !WaffleNavHost.folderProject(),pseudo);
    folders=["Localized"];
    await saved("save","Localized.waffle");
    assert.equal((await shown()).name,"Localized","the first Save names a project with the localized default name");
    assert.equal(manifestName(path.join(tmp,"Localized")).name,"Localized");
    console.log("PASS blank and localized default names count as untitled");
    // A first Save must settle the dirty native folder before adopting another grant.
    const previous=await page.evaluate(async()=>{
      await WaffleI18n.setLocale("en");
      const h=WaffleNavHost, id=h.activeProjectId();
      h.edit(()=>{h.doc().name="Changed sheet";},"Rename sheet");
      await h.openProject(Waffle.project("Other project",WaffleParts.catalogue));
      return id;
    });
    folders=["Cancelled","Adopted"];
    const prompt=page.locator("dialog.close-project-dialog[open]");
    for(const answer of ["Cancel","Save"]){
      await page.evaluate(()=>{globalThis.firstSave=WaffleNavHost.saveAll({download:false});});
      await prompt.getByRole("button",{name:answer,exact:true}).click();
      const result=await page.evaluate(async id=>{
        const h=WaffleNavHost, saved=await firstSave;
        return [saved,h.project().name,h.folderProject()?.manifestPath||null,!!h.session(id)];
      },previous);
      assert.deepEqual(result,answer==="Cancel" ? [false,"Other project",null,true] : [true,"Other project","Adopted.waffle",false]);
    }
    await opened(path.join(tmp,"Localized","Localized.waffle"),"Localized.waffle");
    assert.equal(await page.evaluate(()=>WaffleNavHost.doc().name),"Changed sheet","Save persisted the parked folder's edit");
    console.log("PASS first Save asks before closing a dirty native folder and resumes on the requesting project");
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); server.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch(error=>{console.error(error);process.exitCode=1;});
