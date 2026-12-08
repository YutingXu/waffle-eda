"use strict";
// Open the frozen 2.0 project through the normal folder grant and persist an
// unrelated net rename. The grant serves private copies of the fixture bytes.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const {pathToFileURL}=require("node:url"),{chromium}=require("../support/playwright.cjs");
const root=path.resolve(process.argv[2] || path.join(__dirname,"../.."));
const fixture=process.env.APRICOT_NOTEBOOK_FIXTURE || path.join(root,"tests/fixtures/format-2/notebook");
const hash=b=>crypto.createHash("sha256").update(b).digest("hex");
function files(dir){
  const out=new Map();
  for(const f of fs.readdirSync(dir,{recursive:true,withFileTypes:true}))if(f.isFile()){
    const name=path.join(f.parentPath || f.path,f.name);out.set(path.relative(dir,name),fs.readFileSync(name));
  }
  return out;
}
async function run(){
  const browser=await chromium.launch({...(process.env.CHROME?{executablePath:process.env.CHROME}:{channel:"chrome"}),
    args:["--allow-file-access-from-files"]});
  const page=await browser.newPage({viewport:{width:1350,height:940}});
  page.setDefaultTimeout(10000);
  const original=files(fixture),disk=new Map(original),writes=[],errors=[],requested=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>requested.push(new URL(r.url()).pathname.split("/").pop()));
  async function grant(page){
  await page.exposeFunction("readMembers",names=>({files:names.map(name=>{
    const bytes=disk.get(name);assert.ok(bytes,name);return {path:name,data:bytes.toString("base64"),length:bytes.length,sha256:hash(bytes)};
  })}));
  await page.exposeFunction("readImage",({assetRef,offset,length})=>{
    const bytes=disk.get("assets/"+assetRef.sha256),part=bytes.subarray(offset,offset+length);
    return {data:part.toString("base64"),offset,length:part.length,eof:offset+part.length===bytes.length};
  });
  await page.exposeFunction("saveMembers",({plan})=>{
    writes.push(plan);const hashes={};
    for(const member of plan){
      const old=disk.get(member.path);assert.equal(hash(old),member.expected);
      let bytes;
      if(member.data)bytes=Buffer.from(member.data,"base64");
      else {
        const pieces=[];let offset=0;
        for(const edit of member.splice.edits){pieces.push(old.subarray(offset,edit.offset),Buffer.from(edit.insert));offset=edit.offset+edit.remove;}
        bytes=Buffer.concat([...pieces,old.subarray(offset)]);
      }
      disk.set(member.path,bytes);hashes[member.path]=hash(bytes);
    }
    return {saved:true,transaction:"txn-"+writes.length,hashes};
  });
  await page.addInitScript(()=>{
    const entry={grant:"fixture",manifest:"Notebook.waffle",name:"Notebook"};
    window.WaffleHost={platform:"mac",open:async()=>[{name:entry.manifest,folderProject:entry}],finishedOpening(){},markOpened(){},
      folderReadLease:async()=>({lease:"frozen"}),folderRelease:async()=>{},folderClose:async()=>{},folderLocalState:async()=>({}),
      folderAdopt:async()=>true,clearProjectPath(){},setDirty(){},folderRead:q=>readMembers(q.paths),folderCommit:q=>saveMembers(q),folderReadAsset:q=>readImage(q)};
    window.previewDraws={math:[],rich:[],image:[],widget:[]};window.nativeEquationOpen=null;
    window.addEventListener("dblclick",event=>{
      const host=window.WaffleNavHost;
      if(!event.isTrusted || event.target!==host?.canvas?.())return;
      const hit=host.hit(event.target,event.clientX,event.clientY);
      if(hit?.item?.id==="math-note" && !window.nativeEquationOpen)window.nativeEquationOpen={event:event.type,at:performance.now()};
    },true);
    for(const [name,key,method] of [["WaffleMath","math","drawItem"],["WaffleRichTextView","rich","draw"],["WaffleNotebookImages","image","draw"],["WaffleWidgetCatalogue","widget","paint"]]){
      let module;
      Object.defineProperty(window,name,{configurable:true,get(){return module;},set(loaded){
        module={...loaded,[method](ctx,item,...opts){(previewDraws[key] ||= []).push(item?.id);return loaded[method](ctx,item,...opts);}};
      }});
    }
    const text=CanvasRenderingContext2D.prototype.fillText;window.seenText=new Set();
    CanvasRenderingContext2D.prototype.fillText=function(s,...a){window.seenText.add(String(s));return text.call(this,s,...a);};
  });
  }
  await grant(page);
  const raw=()=>page.evaluate(()=>JSON.stringify(WaffleNavHost.doc().items.filter(Waffle.notebookItemKind)));
  const state=()=>page.evaluate(()=>({history:WaffleNavHost.undoSteps().history.length,future:WaffleNavHost.undoSteps().future.length,dirty:WaffleNavHost.isDirty()}));
  const select=(...ids)=>page.evaluate(ids=>{WaffleNavHost.select(ids);WaffleNavHost.flushChrome?.();WaffleNavHost.canvas().focus();},ids);
  const act=id=>page.evaluate(id=>WaffleNavHost.act(id),id);
  async function screenPoint(id,offset=[2.5,2.5]){
    return page.evaluate(async({id,offset})=>{const h=WaffleNavHost,i=h.doc().items.find(x=>x.id===id),v=h.view(),c=h.canvas(),r=c.getBoundingClientRect();
      v.restoreCamera({...v.camera(),cx:i.x+10,cy:i.y+5,scale:7});h.redraw(true);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const xy=v.worldToScreen([i.x+offset[0],i.y+offset[1]]);
      return [r.left+xy[0],r.top+xy[1]];},{id,offset});
  }
  try{
    await page.goto(pathToFileURL(path.join(root,"app/index.html")).href);
    await page.getByRole("button",{name:"Continue to editor",exact:true}).click();
    await page.evaluate(()=>WafflePower.setMode("always"));await act("open");
    await page.waitForFunction(()=>WaffleNavHost.folderProject()?.hasPresented("notebook-sheet"));
    await page.evaluate(()=>{const h=WaffleNavHost;h.view().fit(h.doc(),h.defs());h.redraw(true);});
    await page.waitForFunction(()=>previewDraws.math.includes("math-note") && previewDraws.rich.includes("rich-note") &&
      previewDraws.image?.includes("photo") && previewDraws.widget?.includes("fallback-widget") && seenText.has("Lab") && [...seenText].some(s=>s.includes("Confirm the rail")));
    for(const name of ["rich-text-editor.js","math-editor.js","sheet-widget-editor.js"]){
      assert.ok(!requested.includes(name),name+" must not load to display saved geometry");
    }
    const initial=await raw(),before=await state();
    await select("plain-label");
    const label=page.locator('#inspector input').filter({visible:true});let edited=false;
    for(const field of await label.all())if(await field.inputValue()==="SENSE"){
      await field.fill("SENSE_RENAMED");await field.press("Enter");edited=true;break;
    }
    assert.equal(edited,true);
    await page.evaluate(()=>WaffleNavHost.saveAll());
    assert.equal(writes.length,1);assert.deepEqual(writes[0].map(i=>i.path),["Notebook.wsch"]);
    for(const [member,bytes] of original){
      if(member!=="Notebook.wsch"){assert.deepEqual(disk.get(member),bytes,member);continue;}
      const diffs=bytes.toString().split("\n").filter((line,i)=>line!==disk.get(member).toString().split("\n")[i]);
      assert.equal(diffs.length,1);assert.equal(JSON.parse(diffs[0]).id,"plain-label");
      assert.equal(disk.get(member).toString(),bytes.toString().replace('"text":"SENSE"}','"text":"SENSE_RENAMED"}'));
    }
    assert.equal(await raw(),initial);
    await select("callout-note");await page.locator("#inspector").getByRole("button",{name:"Edit in Review Notes"}).waitFor();
    await select("math-note");
    await page.mouse.dblclick(...await screenPoint("math-note"));const dialog=page.locator("dialog.math-editor[open]");await dialog.waitFor();
    const firstEquation=await page.evaluate(()=>window.nativeEquationOpen && {...nativeEquationOpen,open:performance.now()});
    assert.equal(firstEquation?.event,"dblclick");assert.ok(firstEquation.open>=firstEquation.at);
    const source=dialog.locator("textarea");await source.fill("V=I R + 1");
    await source.press("Control+Enter");await dialog.waitFor({state:"detached"});
    const authored=await raw();assert.notEqual(authored,initial);
    await act("undo");assert.equal(await raw(),initial);
    // The folder worker compares the restored journal with the saved member asynchronously.
    await page.waitForFunction(()=>!WaffleNavHost.isDirty());
    await act("redo");assert.equal(await raw(),authored);
    await act("undo");assert.equal(await raw(),initial);
    assert.equal(writes.length,1,"Undo to saved content must not write to the folder");
    await select("rich-note");await page.mouse.dblclick(...await screenPoint("rich-note"));
    const editor=page.locator(".rn-editor[contenteditable]");await editor.waitFor();
    await editor.fill("Pending rich note");await editor.press("Control+Enter");await editor.waitFor({state:"detached"});
    assert.equal(await page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.id==="rich-note").text),"Pending rich note");
    await act("undo");assert.equal(await raw(),initial);
    await select("rich-note");await page.mouse.dblclick(...await screenPoint("rich-note"));await editor.waitFor();
    await editor.press("Escape");assert.equal(await raw(),initial);
    // A fresh browser context has never painted this sheet. The normal PDF
    // entry must await its passive readers and resolve the selected assets.
    const cold=await browser.newPage({viewport:{width:1200,height:840}});
    let pdfProof;
    try{
      await grant(cold);cold.on("pageerror",e=>errors.push(e.message));
      await cold.goto(pathToFileURL(path.join(root,"app/index.html")).href);
      await cold.getByRole("button",{name:"Continue to editor",exact:true}).click();
      pdfProof=await cold.evaluate(async()=>{
        const h=WaffleNavHost;await WaffleLazy.need("WaffleFolderProjectUI");
        const folder=await WaffleFolderProject.open({grant:"fixture",manifest:"Notebook.waffle",name:"Notebook"},{host:WaffleHost});
        try{
          await folder.ensureDocument("notebook-sheet",{purpose:"validation"});
          if(h.currentId()==="notebook-sheet" || window.WaffleMath || window.WaffleNotebookImages)throw Error("Print fixture was already rendered");
          const print=await WaffleLazy.need("WafflePrint"),p=folder.project,id="notebook-sheet",doc=p.documents.find(d=>d.id===id);
          const before=JSON.stringify(p),resolveAsset=q=>folder.readAsset(q);
          const bytes=await print.preparePDF(p,{documents:[id],compress:false,titleBlock:false,scale:"fit"},{resolveAsset});
          const proof={
            pdf:String.fromCharCode(...bytes.subarray(0,5)),
            glyphs:previewDraws.math.includes("math-note"),
            rich:previewDraws.rich.includes("rich-note"),
            hidden:!previewDraws.rich.includes("sticky-note") && !previewDraws.rich.includes("callout-note"),
            image:previewDraws.image?.includes("photo"),fallback:previewDraws.widget?.includes("fallback-widget"),
            same:JSON.stringify(p)===before && !folder.dirty,editors:!!(window.WaffleRichTextEditor || window.WaffleMathEditor || window.WaffleSheetWidgetEditor)
          };
          const orphan={...p,documents:[{...doc,items:doc.items.filter(i=>i.id==="fallback-widget")}]};
          const isolated=await WaffleNotebookImages.prepareAssets(orphan,{documentIds:[id],resolveAsset});
          try{proof.orphan=!!isolated.get(orphan.documents[0].items[0].widget.fallback.assetRef.sha256)?.bitmap;}finally{isolated.release();}
          let binary="";for(let n=0;n<bytes.length;n+=8192)binary+=String.fromCharCode(...bytes.subarray(n,n+8192));
          return {proof,data:btoa(binary)};
        }finally{await folder.close();}
      });
      const pdf=Buffer.from(pdfProof.data,"base64");delete pdfProof.data;
      assert.deepEqual(pdfProof.proof,{pdf:"%PDF-",glyphs:true,rich:true,hidden:true,image:true,fallback:true,same:true,editors:false,orphan:true});
      assert.match(pdf.toString("latin1"),/\/Subtype \/Image/);assert.match(pdf.toString("latin1"),/\/ActualText/);
      if(process.env.APRICOT_NOTEBOOK_PDF)fs.writeFileSync(process.env.APRICOT_NOTEBOOK_PDF,pdf);
      pdfProof.sha256=hash(pdf);pdfProof.bytes=pdf.length;
    }finally{await cold.close();}
    assert.deepEqual(errors,[]);console.log(JSON.stringify({before,notebookItems:JSON.parse(initial).length,changedMembers:writes[0].map(i=>i.path),changedRows:1,firstEquation,coldPDF:pdfProof,errors}));
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
