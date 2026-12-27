"use strict";
const assert=require("node:assert/strict"),path=require("node:path"),{pathToFileURL}=require("node:url");
const {takesTouch}=require("../support/page-checks.cjs");
// A refused edit says why in the editor, which covers the status bar, and the field shows what is stored: for every
// widget type when the widget is locked, and in a second window when the main window refuses. There an edit that the
// main window takes shows from the start. A refused number stays, to be put right, until Escape.
async function refusedEdits(browser){
  const page=await browser.newPage({viewport:{width:1250,height:900}}),errors=[];
  page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(7000);
  await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();await page.locator("#doc-name",{hasText:"Sensor board"}).waitFor();
  const editor=page.locator("dialog.sw-editor[open]"),first=":is(.ui-split-manager,.sw-table,.sw-body) :is(input,select:has(option + option))";
  const state=(at=first)=>page.evaluate(at=>{const d=document.querySelector("dialog.sw-editor[open]"),e=d.querySelector(at);
    return {value:e.type==="checkbox"?e.checked:e.value,why:d.querySelector(".ui-status-text").textContent};},at);
  const shows=async(expected,what,at)=>{
    let now;for(let n=0;n<60;n++){now=await state(at);if(JSON.stringify(now)===JSON.stringify(expected))return;await page.waitForTimeout(50);}
    assert.deepEqual(now,expected,what);
  };
  const close=async()=>{await editor.getByRole("button",{name:"Close",exact:true}).click();await editor.waitFor({state:"hidden"});};
  const types=await page.evaluate(async()=>{
    const h=WaffleNavHost;await h.selectDocument(h.project().documents.find(d=>d.kind==="schematic").id);
    await WaffleLazy.need(["WaffleSheetWidgetEditor","WaffleNumericFields","WaffleCalc"]);return Object.keys(WaffleSheetWidgets.types);
  });
  for(const type of types){
    const why=await page.evaluate(async type=>{
      const h=WaffleNavHost,i=WaffleSheetWidgets.make(type,[100,100],{argument:"First"});
      if(type==="power-budget")i.widget.state.sources.push({id:Waffle.id(),rail:"VDD",use:"load",input:{kind:"literal",text:"0 mA"}});
      h.edit(()=>h.doc().items.push(i),"Place widget",[i]);h.edit(()=>{i.locked=true;},"Lock widget",[i]);await WaffleSheetWidgetEditor.open(i.id);
      return Waffle.locks.message([i]);
    },type);
    // The calculator has its numbers, and the choice of the calculator before them.
    for(const at of type==="calculator"?[".sw-body input",first]:[first]){
      const field=editor.locator(at).first();await field.waitFor();
      const kind=await field.evaluate(e=>e.waffleNumeric?"number":e.type),{value}=await state(at);
      if(kind==="checkbox")await field.click();
      else if(kind==="select-one")await field.selectOption({index:await field.evaluate(e=>e.selectedIndex?0:1)});
      else {await field.fill("7");await field.press("Tab");}
      if(kind!=="number"){await shows({value,why},type+", "+kind+": a locked widget",at);continue;}
      await shows({value:"7",why},type+": a number of a locked widget",at);
      await editor.getByRole("button",{name:"Close",exact:true}).click();
      await shows({value:"7",why},"Close keeps the number and its reason",at);
      await field.press("Escape");await shows({value,why:""},"Escape brings back the stored number, without the reason",at);
    }
    await close();
  }
  await page.evaluate(async()=>{
    await WaffleLazy.need(["WaffleUndoStore","WaffleProposal"]);
    const client=await WaffleLazy.need("WaffleProjectWindowClient"),copy=v=>JSON.parse(JSON.stringify(v)),project=Waffle.project("Second window",[]),doc=project.documents.find(d=>d.kind==="schematic");
    const item=WaffleSheetWidgets.make("todo",[50,50],{argument:"First"});project.id="main";doc.items=[item];
    let revision=1;const main=copy(project);window.takes=false;
    window.WaffleHost={workspaceWindow:async({operation,value})=>{
      if(operation==="describe")return {writer:false,project:"main",window:"second",tab:doc.id};
      if(operation==="snapshot")return copy({document:doc.id,revision,epoch:"main",project:main});
      if(value?.kind!=="edit")return true;
      await new Promise(resolve=>{window.answer=resolve;});
      if(!window.takes)return {refused:"The main window takes no edit."};
      main.documents.find(d=>d.id===doc.id).items[0].widget.state.rows[0].done=true;revision++;
      setTimeout(()=>client.receive({type:"change"}));return {id:value.id,revision};
    }};
    await client.receive({type:"arrival",tab:doc.id});await WaffleSheetWidgetEditor.open(item.id);
  });
  const frames=()=>page.evaluate(async()=>{for(let n=0;n<5;n++)await new Promise(requestAnimationFrame);});
  for(const takes of [false,true]){
    await page.evaluate(takes=>{window.takes=takes;window.answer=null;},takes);
    await editor.locator(first).first().click();await page.waitForFunction(()=>window.answer);await frames();
    assert.equal((await state()).value,true,"the tick stays while the main window has not answered");
    await page.evaluate(()=>window.answer());
    await shows({value:takes,why:takes?"":"The main window takes no edit."},"the main window "+(takes?"takes":"refuses")+" the tick");await frames();
    assert.equal((await state()).value,takes);
  }
  assert.deepEqual(errors,[]);await page.close();
}
module.exports=async function(browser){
  await refusedEdits(browser);
  for(const theme of ["light","dark"]){
    const page=await browser.newPage({viewport:{width:1250,height:900},hasTouch:true}),errors=[];
    page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(7000);
    try{
      await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();await page.locator("#doc-name",{hasText:"Sensor board"}).waitFor();
      await page.evaluate(async theme=>{
        WaffleTheme.apply?.(theme);document.documentElement.dataset.theme=theme;
        const h=WaffleNavHost;h.selectDocument(h.project().documents.find(d=>d.kind==="schematic").id);h.canvas().focus();
      },theme);
      await page.keyboard.press("/");const field=page.locator("dialog[open] input").first();await field.fill("todo-list Verify regulator");
      const choice=page.getByRole("option",{name:/to-do list/i}).first();await choice.waitFor();await choice.click();
      await page.waitForFunction(()=>WaffleNavHost.doc().items.some(i=>i.widget?.type==="todo"));
      const initial=await page.evaluate(()=>{const h=WaffleNavHost,i=h.doc().items.find(i=>i.widget?.type==="todo");return {id:i.id,text:i.widget.state.rows[0]?.text};});
      assert.equal(initial.text,"Verify regulator");
      await page.getByRole("button",{name:"Edit widget",exact:true}).click();
      const editor=page.locator("dialog.sw-editor");
      await editor.getByRole("checkbox").check();await editor.getByLabel("Assignee").fill("Mira");await editor.getByLabel("Assignee").press("Tab");
      // Add item names the new item in place; Enter keeps its name.
      await editor.getByRole("button",{name:"Add item",exact:true}).tap();await editor.locator(".ui-row[data-editing] input").press("Enter");
      await page.waitForFunction(()=>document.querySelectorAll(".sw-editor input[type=checkbox]").length===2);
      // A dialog button paints at 28 px and takes a touch over 44 (docs/ui-library.md, Touch, #669).
      assert(await takesTouch(editor.getByRole("button",{name:"Close",exact:true})));
      if(process.env.WIDGET_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WIDGET_SCREENSHOTS,"sheet-widget-"+theme+".png")});
      await editor.getByRole("button",{name:"Close",exact:true}).tap();
      const selected=await page.evaluate(()=>{const h=WaffleNavHost,i=h.doc().items.find(i=>i.widget);return {i:i.widget.state.rows,select:h.selection()};});
      assert.deepEqual(selected.select,[initial.id]);assert.equal(selected.i[0].assignee,"Mira");assert.equal(selected.i[0].done,true);assert.equal(selected.i.length,2);
      await page.evaluate(()=>WaffleNavHost.act("undo"));await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.widget).widget.state.rows.length===1);
      await page.evaluate(()=>WaffleNavHost.act("redo"));await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.widget).widget.state.rows.length===2);
      const results=await page.evaluate(async ()=>{
        const h=WaffleNavHost,p=h.project(),doc=h.doc(),item=doc.items.find(i=>i.widget);await WaffleLazy.need("WaffleInsights");
        return WaffleInsights.check("openSheetTodo").run({project:p,doc}).map(r=>r.sig);
      });
      assert.equal(results.length,1);assert.equal(results[0],selected.i[1].id);
      await page.evaluate(()=>WaffleNavHost.canvas().focus());await page.keyboard.press("Enter");await editor.waitFor();
      await editor.getByRole("button",{name:"Close",exact:true}).click();
      await page.evaluate(()=>{const h=WaffleNavHost;h.canvas().focus();});await page.keyboard.press("/");await field.fill("Pin-map table");
      const pin=page.getByRole("option",{name:/pin-map table/i}).first();await pin.waitFor();await pin.click();
      await page.waitForFunction(()=>WaffleNavHost.doc().items.some(i=>i.widget?.type==="pin-map"));
      await page.getByRole("button",{name:"Edit widget",exact:true}).click();const part=editor.getByLabel("Part",{exact:true});
      await part.selectOption({index:1});await page.waitForFunction(()=>document.querySelector(".sw-result pre")?.textContent.includes("Electrical type"));
      await editor.getByRole("button",{name:"Close",exact:true}).click();
      const paths=await page.evaluate(async ()=>{
        const h=WaffleNavHost,d=h.doc(),i=d.items.find(i=>i.widget?.type==="todo");
        const v=await WaffleSheetWidgetRuntime.prepare(h.project(),d,i,{host:h,revision:h.revision()});
        const canvas=document.createElement("canvas");canvas.width=250;canvas.height=140;const c=canvas.getContext("2d");c.scale(5,5);
        WaffleSchObjects.draw(c,{...i,x:0,y:0},{purpose:"print",widgetViews:new Map([[i.id,v]]),scale:5});
        const drawn=c.getImageData(0,0,250,140).data.some(n=>n>0),ref={sha256:"a".repeat(64),mediaType:"image/png",byteLength:100};
        const ext=WaffleSheetWidgets.make("ext.missing.sample",[0,0],{fallback:{type:"image",assetRef:ref,alt:"Regulator pinout"}});
        const source=document.createElement("canvas");source.width=3;source.height=2;const pixels=source.getContext("2d");
        pixels.fillStyle="#168f32";pixels.fillRect(0,0,3,2);
        const paint=assets=>{WaffleSchObjects.draw(c,ext,{purpose:"print",widgetViews:new Map(),assets,scale:5});return [...c.getImageData(120,80,1,1).data];};
        const original=window.WaffleHost,oldOpen=window.open;let navigated=false,blocked=false;
        try{window.WaffleHost={};window.open=()=>{navigated=true;};try{WaffleSheetWidgets.openURL("https://example.org/");}catch{blocked=true;}}
        finally{window.WaffleHost=original;window.open=oldOpen;}
        return {checked:v.rows.map(r=>r.checked),drawn,image:paint(new Map([[ref.sha256,{surface:source,width:3,height:2}]])),missing:paint(new Map()),blocked,navigated};
      });
      assert.deepEqual(paths.checked,[true,false]);assert(paths.drawn);assert.deepEqual(paths.image,[22,143,50,255]);
      assert.deepEqual(paths.missing,[255,255,255,255]);assert(paths.blocked && !paths.navigated);assert.deepEqual(errors,[]);
      const threadId=await page.evaluate(async()=>{
        const h=WaffleNavHost,p=h.project(),d=h.doc(),i=d.items.find(i=>i.widget?.type==="todo");
        const api=await WaffleLazy.need("WaffleReviewComments");let thread;
        h.edit(()=>{thread=api.add(p,{doc:d.id,anchor:{kind:"point",at:[i.x,i.y]},text:"Verify regulation",author:"QA"});
          i.widget.state.rows[0].threadId=thread.id;},"Connect Review to checklist");h.select([i.id]);return thread.id;
      });
      await page.getByRole("button",{name:"Edit checklist",exact:true}).click();
      await editor.getByRole("checkbox").first().check();await editor.getByRole("button",{name:"Close",exact:true}).click();
      assert.equal(await page.evaluate(id=>WaffleReviewComments.thread(WaffleNavHost.project(),id).status,threadId),"resolved");
      await page.evaluate(()=>WaffleNavHost.act("undo"));await page.waitForFunction(id=>WaffleReviewComments.thread(WaffleNavHost.project(),id).status==="open",threadId);
      const checkbox=await page.evaluate(()=>{
        const h=WaffleNavHost,i=h.doc().items.find(i=>i.widget?.type==="todo");
        h.edit(()=>{i.x=162;i.y=104;},"Move review checklist",[i]);h.view().restoreCamera({...h.view().camera(),cx:i.x+24,cy:i.y+13,scale:8});h.redraw();
        const at=h.view().worldToScreen([i.x+2,i.y+6.7]),b=h.canvas().getBoundingClientRect();return [at[0]+b.x,at[1]+b.y];
      });
      await page.touchscreen.tap(...checkbox);
      await page.waitForFunction(id=>WaffleReviewComments.thread(WaffleNavHost.project(),id).status==="resolved",threadId);
      await page.evaluate(()=>WaffleNavHost.act("undo"));
      await page.waitForFunction(id=>WaffleReviewComments.thread(WaffleNavHost.project(),id).status==="open",threadId);
      if(theme==="light"){
        const folder=path.resolve(__dirname,"../../extensions/examples/widget-inspection");
        const sample=Object.fromEntries(["main.js","waffle-extension.json"].map(f=>[f,require("node:fs").readFileSync(path.join(folder,f),"utf8")]));
        await page.evaluate(async files=>{const X=await WaffleLazy.need("WaffleExtensions");window.__sampleInstall=X.install(files);},sample);
        await page.getByRole("button",{name:"Install",exact:true}).click();await page.evaluate(()=>window.__sampleInstall);
        await page.evaluate(()=>WaffleNavHost.canvas().focus());await page.keyboard.press("/");await field.fill("Inspection counter");
        await page.getByRole("option",{name:/Inspection counter/i}).first().click();
        await page.getByRole("button",{name:"Edit widget",exact:true}).click();
        const action=editor.getByRole("button",{name:"Record inspection",exact:true});await action.focus();await action.press("Enter");
        await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.widget?.type==="ext.example.inspection.counter")?.widget.state.count===1);
        await editor.getByRole("button",{name:"Close",exact:true}).click();
        const widgetId=await page.evaluate(()=>{const h=WaffleNavHost,i=h.doc().items.find(i=>i.widget?.type==="ext.example.inspection.counter");
          h.edit(()=>{i.x=225;i.y=135;},"Move inspection counter",[i]);h.view().restoreCamera({...h.view().camera(),cx:i.x+24,cy:i.y+13,scale:8});h.redraw();return i.id;});
        const point=await page.waitForFunction(id=>{
          const h=WaffleNavHost,d=h.doc(),i=d.items.find(i=>i.id===id),v=WaffleSheetWidgetRuntime.preparedView(h.project(),d,i,h.revision());
          if(!v?.rows[1]?.action)return null;
          const c=h.canvas(),b=c.getBoundingClientRect(),pt=h.view().worldToScreen([i.x+5,i.y+9]),x=b.x+pt[0],y=b.y+pt[1];
          return x>b.left && x<b.right && y>b.top && y<b.bottom && h.hit(c,x,y)?.item===i ? [x,y] : null;
        },widgetId);
        await page.touchscreen.tap(...await point.jsonValue());
        await page.waitForFunction(id=>WaffleNavHost.doc().items.find(i=>i.id===id)?.widget.state.count===2,widgetId);
        await page.evaluate(()=>WaffleNavHost.act("undo"));
        await page.waitForFunction(id=>WaffleNavHost.doc().items.find(i=>i.id===id)?.widget.state.count===1,widgetId);
        await page.evaluate(async()=>{
          const X=await WaffleLazy.need("WaffleExtensions"),m={id:"qa.heavy",name:"Slow widget fixture",version:"1.0.0",apiVersion:1,main:"main.js",permissions:["ui:command","ui:widgets"],
            activationEvents:["onCommand:qa.slow"],contributes:{commands:[{command:"qa.slow",title:"Slow widget"}],widgets:[{id:"test",name:"Load test",render:"qa.slow",state:{},inputs:[],
            size:{min:[10,10],preferred:[40,20],max:[100,80]},fallback:{type:"text",text:"Stopped load test"}}]}};
          window.__widgetInstallation=X.install({"waffle-extension.json":JSON.stringify(m),"main.js":'exports.activate=api=>api.commands.register("qa.slow",()=>{const end=Date.now()+1000;while(Date.now()<end) Math.sqrt(17);return {title:"Late",rows:[]};});'}).then(()=>true);
        });
        await page.getByRole("button",{name:"Install",exact:true}).click();
        const metrics=await page.evaluate(async()=>{
          await window.__widgetInstallation;const h=WaffleNavHost,E=await WaffleLazy.need("WaffleExtensionWidgets"),instance=E.make("ext.qa.heavy.test",[0,0]),samples=[];
          await WaffleExtensions.activate("qa.heavy","onCommand:qa.slow");
          let id;const tick=t=>{samples.push(t);id=requestAnimationFrame(tick);};id=requestAnimationFrame(tick);
          const at=performance.now();let error="";
          try{await E.request(h.project(),h.doc(),instance,{revision:h.revision()});}catch(e){error=e.message;}
          const ms=performance.now()-at;await new Promise(r=>setTimeout(r,50));cancelAnimationFrame(id);
          return {ms,frames:samples.filter(t=>t>=at && t<=at+ms).length,error,live:WaffleExtensions.workers.some(w=>w.members.includes("qa.heavy"))};
        });
        if(process.env.WIDGET_SCREENSHOTS)require("node:fs").writeFileSync(path.join(process.env.WIDGET_SCREENSHOTS,"slow-worker.json"),JSON.stringify(metrics,null,2));
        assert.match(metrics.error,/budget|time limit|stopped/);assert(metrics.ms<700 && metrics.frames>=3 && !metrics.live,JSON.stringify(metrics));
      }
    }catch(e){console.error(await page.evaluate(()=>({dialog:document.querySelector(".sw-editor")?.textContent,selected:WaffleNavHost.selection(),active:WaffleNavHost.doc().items.filter(i=>i.widget).map(i=>[i.id,i.widget.type])})));throw e;}finally{await page.close();}
  }
  console.log("browser-sheet-widgets: palette insertion, keyboard and touch editing, assignments, undo/redo, open Insights and live pin map in both themes, and refused edits passed");
};
if(require.main===module)(async()=>{const b=await require("../support/playwright.cjs").chromium.launch({channel:"chrome"});try{await module.exports(b);}finally{await b.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
