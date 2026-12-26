"use strict";
const assert=require("node:assert/strict"),path=require("node:path");
const {pathToFileURL}=require("node:url"),{chromium}=require("../support/playwright.cjs");
const appURL=pathToFileURL(path.resolve(__dirname,"../../app/index.html")).href;
// A length typed before numeric-fields.js arrives commits on blur under a held rebuild: the rebuild waits
// for the module and its commit instead of removing the field first.
async function heldBeforeNumericFields(browser) {
  const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
  await page.addInitScript(()=>{
    const append=Element.prototype.append;
    Element.prototype.append=function(...nodes){
      if(!window.releaseNumericFields && nodes.some(n=>n instanceof HTMLScriptElement && /\/numeric-fields\.js(\?|$)/.test(n.src))){
        window.releaseNumericFields=()=>append.apply(this,nodes);return;}
      return append.apply(this,nodes);
    };
  });
  await page.goto(appURL);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(()=>!!globalThis.WaffleNavHost?.doc());
  await page.evaluate(async()=>{
    const h=WaffleNavHost;await h.replaceProject(Waffle.project("Held numeric field",[]),{force:true,dirty:false});
    h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    h.edit(()=>h.doc().items.push({kind:"pad",id:"held-pad",x:5,y:5,w:2,h:2,shape:"round",layer:"Top"}),"Place pad");
    h.select(["held-pad"]);
    // The board's own background loads land first, so only the notification below holds the rebuild.
    await WaffleLazy.need(["WaffleStackup","WaffleViaStack","WafflePolygonPour","WaffleRooms","WaffleRules","WafflePCBDrawUI","WafflePCBTextRich","WafflePCBNetLabels"]);
    await new Promise(resolve=>setTimeout(resolve,50));
  });
  const padWidth=page.locator('#inspector input[aria-label^="X size"]');
  await padWidth.focus();await padWidth.fill("3 mm");
  assert.equal(await page.evaluate(()=>!!globalThis.WaffleNumericFields),false,"numeric-fields.js is held back");
  await padWidth.evaluate(input=>{window.draftField=input;WaffleNavHost.moduleLoaded("WafflePCBTextRich");});
  await page.locator("#canvas").focus();
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
  await page.evaluate(()=>window.releaseNumericFields());
  await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="held-pad").w===3,null,{timeout:5000})
    .catch(()=>assert.fail("a length typed before numeric-fields.js loaded was dropped by a held rebuild"));
  await page.waitForFunction(()=>!window.draftField.isConnected);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  console.log("PASS a held Properties rebuild waits for numeric-fields.js and the length committing on blur");
}
// Properties follows a selection, an Undo or a Redo in the next frame. The suite types right after one, so it
// brings Properties at once (flushChrome), as a user sees it before typing.
const actNow=(page,action)=>page.evaluate(a=>{WaffleNavHost.act(a);WaffleNavHost.flushChrome();},action);
const selectNow=(page,ids)=>page.evaluate(ids=>{WaffleNavHost.select(ids);WaffleNavHost.flushChrome();},ids);
// A press that leaves a number field while its value is still evaluating (here every calculation answers
// 150 ms late) waits for that value, which lands through the Tab path on the object, document and selection
// it was typed for. Then the press acts: it selects, drags or opens what it pressed, as its own Undo step.
const undoVerify=process.env.ATRIUM_UNDO_VERIFY ?? "throw";
const noMissedHints=async page=>{if(undoVerify)assert.equal(await page.evaluate(()=>globalThis.WaffleUndoStore?.stats?.().missed ?? 0),0,"undo hints missed a change");};
const slowCalculations=(page,ms=150)=>page.evaluate(async ms=>{
  const real=globalThis.WaffleCalculations || await WaffleLazy.need("WaffleCalculations");
  globalThis.WaffleCalculations=Object.freeze({...real,fieldExpression:async(...args)=>{await new Promise(r=>setTimeout(r,ms));return real.fieldExpression(...args);}});
},ms);
async function leavingPage(browser,{holdNumericFields=false}={}) {
  const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
  await page.addInitScript(v=>{if(v)globalThis.ATRIUM_UNDO_VERIFY=v==="true" ? true : v;},undoVerify);
  if(holdNumericFields)await page.addInitScript(()=>{
    const append=Element.prototype.append;
    Element.prototype.append=function(...nodes){
      if(!window.releaseNumericFields && nodes.some(n=>n instanceof HTMLScriptElement && /\/numeric-fields\.js(\?|$)/.test(n.src))){
        window.releaseNumericFields=()=>append.apply(this,nodes);return;}
      return append.apply(this,nodes);
    };
  });
  await page.goto(appURL);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(()=>!!globalThis.WaffleNavHost?.doc());
  return {page,pageErrors};
}
// Screen point of a world point on the open document's canvas, once the camera has stopped moving.
const screenAt=(page,at)=>page.evaluate(async at=>{
  const h=WaffleNavHost,point=()=>{const b=h.canvas().getBoundingClientRect(),[x,y]=h.view().worldToScreen(at);return [x+b.left,y+b.top];};
  for(let last=null,i=0;i<60;i++){const p=point();if(last && p[0]===last[0] && p[1]===last[1])return p;last=p;await new Promise(r=>requestAnimationFrame(()=>r()));}
  return point();
},at);
async function leftByPress(browser) {
  let {page,pageErrors}=await leavingPage(browser);
  await page.evaluate(async()=>{
    const h=WaffleNavHost;await h.replaceProject(Waffle.project("Leaving fields",[]),{force:true,dirty:false});
    h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    h.edit(()=>h.doc().items.push({kind:"pad",id:"a",x:5,y:5,w:2,h:2,shape:"round",layer:"Top"},
      {kind:"pad",id:"b",x:15,y:5,w:2,h:2,shape:"round",layer:"Top"},
      {kind:"track",id:"t1",layer:"Top",net:"A",width:.3,points:[[4,12],[8,12]]},
      {kind:"track",id:"t2",layer:"Top",net:"A",width:.3,points:[[4,14],[8,14]]}),"Place pads");
    await WaffleLazy.need(["WaffleNumericFields","WaffleUndoStore","WaffleStackup","WaffleViaStack","WafflePolygonPour","WaffleRooms","WaffleRules","WafflePCBDrawUI","WafflePCBTextRich","WafflePCBNetLabels"]);
    await new Promise(resolve=>setTimeout(resolve,100));
  });
  await slowCalculations(page);
  const board=()=>page.evaluate(()=>{const h=WaffleNavHost,d=h.project().documents.find(d=>d.kind==="pcb"),it=id=>d.items.find(i=>i.id===id);
    return {a:it("a").w,b:[it("b").x,it("b").y],tracks:[it("t1").width,it("t2").width],selection:h.selection().join(),open:h.doc().kind};});
  const toBoard=()=>page.evaluate(()=>{const h=WaffleNavHost;h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);});
  const undo=()=>actNow(page,"undo"),redo=()=>actNow(page,"redo");
  const settled=()=>page.evaluate(async()=>{await WaffleLazy.finishNumericEdits();await new Promise(r=>setTimeout(r,100));});
  const typeIn=async(ids,label,text)=>{
    await toBoard();await selectNow(page,ids);
    const field=page.getByRole("textbox",{name:label});await field.fill(text);return field;
  };
  const padWidth=/^X size/;
  // A click on another object: the length lands on the first pad, then the second pad is selected.
  await typeIn(["a"],padWidth,"3 mm");
  await page.mouse.click(...await screenAt(page,(await board()).b));await settled();
  assert.deepEqual(await board(),{a:3,b:[15,5],tracks:[.3,.3],selection:"b",open:"pcb"},"a length left by clicking another object on the canvas");
  await undo();assert.equal((await board()).a,2,"one Undo reverts the length");
  await redo();assert.equal((await board()).a,3);
  // A drag started by that press moves the second pad once the length has landed, as its own Undo step.
  await typeIn(["a"],padWidth,"4 mm");
  let [x,y]=await screenAt(page,(await board()).b);
  await page.mouse.move(x,y);await page.mouse.down();await page.waitForTimeout(400);
  await page.mouse.move(x+60,y,{steps:6});await page.mouse.up();await settled();
  let after=await board();
  assert.equal(after.a,4,"a length left by a press that starts a drag");
  assert.equal(after.selection,"b");assert.ok(after.b[0]>15,"the drag moved the pressed pad: "+JSON.stringify(after));
  await undo();assert.deepEqual([(await board()).a,(await board()).b],[4,[15,5]],"Undo reverts the drag alone");
  await undo();assert.equal((await board()).a,3,"the next Undo reverts the length");
  await redo();await redo();assert.deepEqual(await board(),after);
  // The same drag finished before the length has evaluated.
  await typeIn(["a"],padWidth,"5 mm");
  [x,y]=await screenAt(page,after.b);
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x,y+60,{steps:3});await page.mouse.up();await settled();
  const quick=await board();
  assert.equal(quick.a,5,"a length left by a quick drag");assert.ok(quick.b[1]>5,"the quick drag moved the pressed pad: "+JSON.stringify(quick));
  await undo();assert.deepEqual([(await board()).a,(await board()).b],[5,after.b]);
  await undo();assert.equal((await board()).a,4);await redo();await redo();
  // Tab, then a click before the length has evaluated.
  await (await typeIn(["a"],padWidth,"6 mm")).press("Tab");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  assert.deepEqual([(await board()).a,(await board()).selection],[6,"b"],"a length left by Tab, then a click");
  // Another document in the Projects tree.
  await typeIn(["a"],padWidth,"7 mm");
  const sheet=await page.evaluate(()=>WaffleNavHost.project().documents.find(d=>d.kind==="schematic").name);
  await page.locator("#documents [role=treeitem]").filter({hasText:sheet}).first().click();await settled();
  assert.deepEqual([(await board()).a,(await board()).open],[7,"schematic"],"a length left by choosing another document in the Projects tree");
  await toBoard();await undo();assert.equal((await board()).a,6);await redo();
  // A rejected value lets the press act, and keeps its text and error when returning to the field.
  await typeIn(["a"],padWidth,"3 V");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  assert.deepEqual([(await board()).a,(await board()).selection],[7,"b"]);
  await page.mouse.click(...await screenAt(page,[5,5]));await settled();
  const fieldA=page.getByRole("textbox",{name:padWidth});
  assert.deepEqual([await fieldA.inputValue(),await fieldA.getAttribute("aria-invalid"),await fieldA.evaluate(el=>document.activeElement!==el)],
    ["3 V","true",true],"returning to pad a restores the rejected text and error without stealing focus");
  await fieldA.focus();await fieldA.press("Escape");
  assert.deepEqual([await fieldA.inputValue(),await fieldA.getAttribute("aria-invalid")],["7",null],"Escape discards the rejected draft");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  await page.mouse.click(...await screenAt(page,[5,5]));await settled();
  assert.deepEqual([await fieldA.inputValue(),await fieldA.getAttribute("aria-invalid")],["7",null],"after Escape, returning shows the saved value");
  // An Undo or external edit clears a stale rejected draft when the underlying value changes.
  await typeIn(["a"],padWidth,"3 V");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  await undo();assert.equal((await board()).a,6);
  await page.mouse.click(...await screenAt(page,[5,5]));await settled();
  assert.deepEqual([await fieldA.inputValue(),await fieldA.getAttribute("aria-invalid")],["6",null],"external change clears stale rejected draft");
  await redo();assert.equal((await board()).a,7);
  // Committing a valid value (even matching state.saved) clears a restored rejected draft.
  await typeIn(["a"],padWidth,"3 V");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  await page.mouse.click(...await screenAt(page,[5,5]));await settled();
  assert.equal(await fieldA.inputValue(),"3 V");
  await fieldA.focus();await fieldA.fill("7 mm");
  await page.mouse.click(...await screenAt(page,quick.b));await settled();
  await page.mouse.click(...await screenAt(page,[5,5]));await settled();
  assert.deepEqual([await fieldA.inputValue(),await fieldA.getAttribute("aria-invalid")],["7",null],"valid commit clears rejected draft");
  // A width below the design rules asks first. The press that left the field does not change the selection
  // under the question, and the answer applies to the tracks it was typed for.
  const rules=page.locator("dialog.pcb-edit-rules[open]");
  for(const answer of ["Cancel","Apply anyway"]) {
    await typeIn(["t1","t2"],/^Width$/,"0.01 mm");
    await page.mouse.click(...await screenAt(page,quick.b));
    await rules.waitFor({timeout:3000}).catch(async()=>assert.fail("a width below the rules left by a click skipped the rule question: "+JSON.stringify(await board())));
    assert.deepEqual([(await board()).tracks,(await board()).selection],[[.3,.3],"t1,t2"],"the question comes first, over the tracks");
    await rules.getByRole("button",{name:answer}).click();await settled();
    assert.deepEqual([(await board()).tracks,(await board()).selection],[answer==="Cancel"?[.3,.3]:[.01,.01],"t1,t2"]);
  }
  await undo();assert.deepEqual((await board()).tracks,[.3,.3],"one Undo reverts the width");
  // A key pressed while the press waits acts after it, on what the press selected: Delete removes the second pad.
  await typeIn(["a"],padWidth,"8 mm");
  await page.mouse.click(...await screenAt(page,quick.b));await page.keyboard.press("Delete");await settled();
  assert.deepEqual(await page.evaluate(()=>{const d=WaffleNavHost.doc();return [d.items.find(i=>i.id==="a")?.w,d.items.some(i=>i.id==="b")];}),[8,false],
    "Delete pressed during the wait deletes the pad the click selected");
  await undo();assert.deepEqual([(await board()).a,(await board()).b],[8,quick.b]);
  await undo();assert.equal((await board()).a,7);
  // A wheel zoom during the wait waits too, so the press still selects what was under the pointer.
  await typeIn(["a"],padWidth,"9 mm");
  await page.mouse.click(...await screenAt(page,quick.b));await page.mouse.move(...await page.evaluate(()=>{const r=WaffleNavHost.canvas().getBoundingClientRect();return [r.left+r.width*.9,r.top+r.height*.9];}));await page.mouse.wheel(0,-400);await settled();
  assert.deepEqual([(await board()).a,(await board()).selection],[9,"b"],"a wheel zoom during the wait moved the held press");
  // The view moving while the press waits (an animated pan) does not move the press off the pad it pressed.
  await typeIn(["a"],padWidth,"9.5 mm");
  await page.mouse.click(...await screenAt(page,quick.b));
  await page.evaluate(()=>{WaffleNavHost.view().pan(0,80);WaffleNavHost.redraw?.();});await settled();
  assert.deepEqual([(await board()).a,(await board()).selection],[9.5,"b"],"a pan during the wait moved the held press");
  await page.evaluate(()=>{WaffleNavHost.view().pan(0,-80);WaffleNavHost.redraw?.();});
  // A right-button pan that waits behind a commit pans as far as the pointer moved.
  await (await typeIn(["a"],padWidth,"9.7 mm")).press("Tab");
  const before=await page.evaluate(()=>WaffleNavHost.view().worldToScreen([0,0]));
  const [px,py]=await page.evaluate(()=>{const r=WaffleNavHost.canvas().getBoundingClientRect();return [r.left+r.width*.6,r.top+r.height*.8];});
  await page.mouse.move(px,py);await page.mouse.down({button:"right"});
  for(let i=1;i<=5;i++)await page.mouse.move(px+20*i,py);
  await page.mouse.up({button:"right"});await settled();
  const panned=await page.evaluate(b=>WaffleNavHost.view().worldToScreen([0,0]).map((v,i)=>Math.round(v-b[i])),before);
  assert.deepEqual([(await board()).a,panned],[9.7,[100,0]],"a pan that waited behind a commit");
  await page.keyboard.press("Escape");
  // Keys during the wait keep their native action: Enter presses a focused button once, and a text field's
  // own shortcuts still edit it.
  await page.evaluate(()=>{const b=document.createElement("button"),t=document.createElement("input");
    b.id="probe-button";b.textContent="Probe";window.probeClicks=0;b.onclick=()=>window.probeClicks++;
    t.id="probe-text";t.value="abc";t.setAttribute("aria-label","Probe text");
    const off=document.createElement("fieldset");off.disabled=true;off.append(document.createElement("button"));
    const radios=["one","two"].map(v=>Object.assign(document.createElement("input"),{type:"radio",name:"probe-radio",value:v,id:"probe-"+v}));
    radios[0].checked=true;document.body.append(b,off,t,...radios);});
  await (await typeIn(["a"],padWidth,"10 mm")).press("Tab");
  await page.evaluate(()=>document.getElementById("probe-button").focus());await page.keyboard.press("Enter");await settled();
  assert.deepEqual([(await board()).a,await page.evaluate(()=>window.probeClicks)],[10,1],"Enter on a button during the wait");
  await (await typeIn(["a"],padWidth,"10.5 mm")).press("Tab");
  await page.evaluate(()=>document.getElementById("probe-button").focus());await page.keyboard.press(" ");await page.keyboard.press("Tab");await settled();
  assert.deepEqual([(await board()).a,await page.evaluate(()=>[window.probeClicks,document.activeElement.id])],[10.5,[2,"probe-text"]],
    "Space presses a button and Tab moves focus, past a disabled fieldset, during the wait");
  await (await typeIn(["a"],padWidth,"10.7 mm")).press("Tab");
  await page.evaluate(()=>document.getElementById("probe-one").focus());await page.keyboard.press("ArrowDown");await settled();
  assert.deepEqual([(await board()).a,await page.evaluate(()=>document.getElementById("probe-two").checked)],[10.7,true],"an arrow key on a radio during the wait");
  // Escape during the wait closes the modal dialog it was pressed in.
  const closed=await page.evaluate(async()=>{
    const dialog=document.createElement("dialog"),field=document.createElement("input"),done=document.createElement("button");
    field.inputMode="decimal";field.setAttribute("aria-label","Probe length");done.textContent="Done";
    WaffleLazy.numericField(field,{unit:"mm",storageUnit:"mm"});dialog.append(field,done);document.body.append(dialog);dialog.showModal();
    window.probeDialog=dialog;field.focus();await new Promise(r=>setTimeout(r,50));return true;});
  assert.ok(closed);
  const probeLength=page.getByRole("textbox",{name:"Probe length"});await probeLength.fill("3 mm");await probeLength.press("Tab");
  await page.keyboard.press("Escape");await settled();
  assert.deepEqual(await page.evaluate(()=>[window.probeDialog.open,document.activeElement?.textContent]),[false,""],"Escape during the wait closes its dialog");
  await page.evaluate(()=>window.probeDialog.remove());
  await (await typeIn(["a"],padWidth,"11 mm")).press("Tab");
  await page.evaluate(()=>document.getElementById("probe-text").focus());
  await page.keyboard.press("ControlOrMeta+A");await page.keyboard.type("z");await settled();
  assert.deepEqual([(await board()).a,await page.evaluate(()=>document.getElementById("probe-text").value)],[11,"z"],"Select all and typing in a text field during the wait");
  await page.evaluate(()=>{for(const el of document.querySelectorAll("#probe-button,#probe-text,fieldset,[name=probe-radio]"))el.remove();});
  // Cut during the wait cuts what the click selected, after the length has landed.
  await typeIn(["a"],padWidth,"11.5 mm");
  await page.mouse.click(...await screenAt(page,quick.b));await page.keyboard.press("ControlOrMeta+X");await settled();
  assert.deepEqual(await page.evaluate(()=>{const d=WaffleNavHost.doc();return [d.items.find(i=>i.id==="a")?.w,d.items.some(i=>i.id==="b")];}),[11.5,false],
    "Cut pressed during the wait cuts the pad the click selected");
  await undo();assert.deepEqual([(await board()).a,(await board()).b],[11.5,quick.b]);
  // A commit that never answers holds a press for three seconds at most, and only once.
  await page.evaluate(()=>{const slow=globalThis.WaffleCalculations;window.slowCalculations=slow;
    globalThis.WaffleCalculations=Object.freeze({...slow,fieldExpression:()=>new Promise(()=>{})});});
  await typeIn(["a"],padWidth,"12 mm");
  let since=Date.now();
  await page.mouse.click(...await screenAt(page,quick.b));
  await page.waitForFunction(()=>WaffleNavHost.selection().join()==="b",null,{timeout:4500});
  assert.ok(Date.now()-since<4000,"a press held past the cap");
  await page.evaluate(()=>{globalThis.WaffleCalculations=window.slowCalculations;WaffleNavHost.select(["a"]);});
  since=Date.now();
  await page.mouse.click(...await screenAt(page,quick.b));
  await page.waitForFunction(()=>WaffleNavHost.selection().join()==="b",null,{timeout:4500});
  assert.ok(Date.now()-since<1500,"an abandoned commit still holds later presses: "+(Date.now()-since)+" ms");
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  // A length typed while numeric-fields.js is still loading waits for it, then lands on the first pad.
  ({page,pageErrors}=await leavingPage(browser,{holdNumericFields:true}));
  await page.evaluate(async()=>{
    const h=WaffleNavHost;await h.replaceProject(Waffle.project("Leaving held fields",[]),{force:true,dirty:false});
    h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    h.edit(()=>h.doc().items.push({kind:"pad",id:"a",x:5,y:5,w:2,h:2,shape:"round",layer:"Top"},
      {kind:"pad",id:"b",x:15,y:5,w:2,h:2,shape:"round",layer:"Top"}),"Place pads");
    h.select(["a"]);
    await WaffleLazy.need(["WaffleStackup","WaffleViaStack","WafflePolygonPour","WaffleRooms","WaffleRules","WafflePCBDrawUI","WafflePCBTextRich","WafflePCBNetLabels"]);
    await new Promise(resolve=>setTimeout(resolve,100));
  });
  const held=page.getByRole("textbox",{name:padWidth});await held.focus();await held.fill("3 mm");
  assert.equal(await page.evaluate(()=>!!globalThis.WaffleNumericFields),false,"numeric-fields.js is held back");
  await page.mouse.click(...await screenAt(page,[15,5]));
  await page.waitForTimeout(100);
  await page.evaluate(()=>window.releaseNumericFields());
  await page.waitForFunction(()=>!!globalThis.WaffleNumericFields);await settled();
  assert.deepEqual(await page.evaluate(()=>{const d=WaffleNavHost.doc();return [d.items.find(i=>i.id==="a").w,d.items.find(i=>i.id==="b").w,WaffleNavHost.selection().join()];}),
    [3,2,"b"],"a length typed before numeric-fields.js loaded and left by a click");
  await undo();assert.equal(await page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.id==="a").w),2);
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  console.log("PASS a press that leaves an evaluating length waits for it: canvas click, drag, Tab then click, Projects tree, rejected value, design-rule question, keys, wheel, a pan and a held pan during the wait, a commit that never answers, held numeric-fields.js");
}
// The demo project: part X, a wire vertex, a locked rotation and a rule, each left by a press while it evaluates.
async function demoLeftByPress(browser) {
  const {page,pageErrors}=await leavingPage(browser);
  await page.waitForFunction(()=>!globalThis.__waffleOpeningProject);
  await page.evaluate(async()=>{
    const h=WaffleNavHost,name="Leaving demo",sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    for(let since=Date.now();Date.now()-since<500;await sleep(50))
      if(h.project().name!==name){await h.replaceProject(Object.assign(WaffleParts.example(),{name}),{force:true,dirty:false}).catch(()=>{});since=Date.now();}
    await WaffleLazy.need(["WaffleNumericFields","WaffleUndoStore","WaffleSchFields","WaffleProjectRules","WaffleRules"]);
  });
  await slowCalculations(page);
  const {sheetId,boardId,names}=await page.evaluate(()=>{const docs=WaffleNavHost.project().documents;
    return {sheetId:docs.find(d=>d.kind==="schematic").id,boardId:docs.find(d=>d.kind==="pcb").id,names:Object.fromEntries(docs.map(d=>[d.id,d.name]))};});
  const open=id=>page.evaluate(id=>WaffleNavHost.selectDocument(id),id);
  const settled=()=>page.evaluate(async()=>{await WaffleLazy.finishNumericEdits();await new Promise(r=>setTimeout(r,100));});
  const undoOn=id=>page.evaluate(id=>{WaffleNavHost.selectDocument(id);WaffleNavHost.act("undo");WaffleNavHost.flushChrome();},id);
  const items=(doc,kind)=>page.evaluate(([d,k])=>Object.fromEntries(WaffleNavHost.project().documents.find(x=>x.id===d).items.filter(i=>i.kind===k)
    .map(i=>[i.id,JSON.parse(JSON.stringify({x:i.x,y:i.y,points:i.points,angle:i.angle||0,locked:!!i.locked}))])),[doc,kind]);
  const pointOn=id=>page.evaluate(id=>{
    const h=WaffleNavHost,c=h.canvas(),b=c.getBoundingClientRect(),item=h.doc().items.find(i=>i.id===id),at=item.points?.[0]||[item.x,item.y];
    for(let r=0;r<=4;r+=.25)for(let a=0;a<16;a++){const p=[at[0]+r*Math.cos(a*Math.PI/8),at[1]+r*Math.sin(a*Math.PI/8)],[sx,sy]=h.view().worldToScreen(p);
      if(sx>20&&sy>20&&sx<c.clientWidth-20&&sy<c.clientHeight-20&&h.hitAt(p)?.id===id)return [sx+b.left,sy+b.top];}
    return null;},id);
  // Part X, left by clicking another part on the canvas: only that part moves, as one Undo step.
  await open(sheetId);
  const parts=Object.keys(await items(sheetId,"part")),pair=[];
  for(const id of parts){if(await pointOn(id))pair.push(id);if(pair.length===2)break;}
  assert.equal(pair.length,2,"two demo parts are on screen");
  const before=await items(sheetId,"part"),grid=await page.evaluate(()=>WaffleNavHost.doc().grid||1);
  await selectNow(page,[pair[0]]);
  const partX=page.locator('#inspector input[aria-label^="X ("]').first();
  await partX.fill(String(Number(await partX.inputValue())+grid*2));
  await page.mouse.click(...await pointOn(pair[1]));await settled();
  const moved=await items(sheetId,"part");
  assert.notEqual(moved[pair[0]].x,before[pair[0]].x,"a part X left by clicking another part was dropped");
  assert.deepEqual({...moved,[pair[0]]:before[pair[0]]},before,"only that part moves");
  assert.equal(await page.evaluate(()=>WaffleNavHost.selection().join()),pair[1]);
  await undoOn(sheetId);assert.deepEqual(await items(sheetId,"part"),before,"one Undo moves it back");
  // A wire vertex, left by opening the board in the Projects tree.
  const wire=await page.evaluate(id=>WaffleNavHost.project().documents.find(d=>d.id===id).items.find(i=>i.kind==="wire" && i.points?.length===2)?.id,sheetId);
  assert.ok(wire,"the demo sheet has a two-point wire");
  await selectNow(page,[wire]);
  const vertices=page.locator("#inspector details").filter({has:page.locator("summary",{hasText:"Vertices"})});
  if(!await vertices.evaluate(d=>d.open))await vertices.locator("summary").click();
  const wires=await items(sheetId,"wire"),x1=page.locator('#inspector input[aria-label^="X1"]').first();
  await x1.fill(String(Number(await x1.inputValue())+1));
  await page.locator("#documents [role=treeitem]").filter({hasText:names[boardId]}).first().click();await settled();
  assert.equal(await page.evaluate(()=>WaffleNavHost.currentId()),boardId);
  assert.notDeepEqual((await items(sheetId,"wire"))[wire].points,wires[wire].points,"a wire vertex left through the Projects tree was dropped");
  await undoOn(sheetId);assert.deepEqual(await items(sheetId,"wire"),wires,"one Undo reverts the vertex");
  // A rotation over locked parts, left by a click on the canvas, refuses in place with a padlock
  // cue and leaves the parts and undo stack unchanged.
  const boardParts=Object.keys(await items(boardId,"part")),rotated=boardParts.slice(0,2);
  await page.evaluate(([d,ids])=>{const h=WaffleNavHost;h.selectDocument(d);h.edit(()=>{for(const i of h.doc().items)if(ids.includes(i.id))i.locked=true;},"Lock");},[boardId,rotated]);
  const locked=await items(boardId,"part"),angle=[90,180,270,45].find(a=>rotated.every(id=>locked[id].angle!==a));
  await selectNow(page,rotated);
  await page.locator('#inspector input[aria-label^="Rotation"]').first().fill(String(angle));
  const empty=await page.evaluate(()=>{const h=WaffleNavHost,c=h.canvas(),b=c.getBoundingClientRect();
    for(let sy=40;sy<c.clientHeight-40;sy+=20)for(let sx=40;sx<c.clientWidth-40;sx+=20)if(!h.hitAt(h.view().screenToWorld([sx,sy])))return [sx+b.left,sy+b.top];return null;});
  await page.mouse.click(...empty);
  assert.equal(await page.locator("dialog.pcb-edit-lock[open]").count(),0,"locked rotation refuses in place without a modal dialog");
  await page.locator(".pcb-lock-cue").waitFor({timeout:3000});
  assert.match(await page.locator("#status").textContent(),/locked/i);
  assert.deepEqual(await items(boardId,"part"),locked,"a rotation over locked parts left by a click leaves them unchanged");
  await selectNow(page,rotated);
  const again=page.locator('#inspector input[aria-label^="Rotation"]').first();
  await again.fill(String((angle+90)%360));await again.press("Tab");
  await settled();
  assert.equal(await page.locator("dialog.pcb-edit-lock[open]").count(),0);
  assert.deepEqual(await items(boardId,"part"),locked,"pressing Tab over locked parts also refuses in place");
  // Restoring a rejected draft on a type="number" part field converts it to text without stealing focus, then restores type="number" on Escape + blur.
  await selectNow(page,[boardParts[0]]);
  const numRot=page.locator('#inspector input[aria-label^="Rotation"]').first();
  assert.equal(await numRot.evaluate(el=>el.type),"number");
  await numRot.focus();await numRot.fill("3 V");
  await page.mouse.click(...empty);await settled();
  await selectNow(page,[boardParts[0]]);await settled();
  assert.deepEqual(await numRot.evaluate(el=>[el.type,el.value,el.getAttribute("aria-invalid"),document.activeElement!==el]),
    ["text","3 V","true",true],"type=number part input restores rejected text without stealing focus");
  await numRot.focus();await numRot.press("Escape");
  assert.deepEqual([await numRot.inputValue(),await numRot.getAttribute("aria-invalid")],[String(locked[boardParts[0]].angle),null]);
  await page.locator("#canvas").focus();
  assert.equal(await numRot.evaluate(el=>el.type),"number","Escape + blur restores type=number");
  // A rule length, left by choosing another rule.
  await page.evaluate(()=>WaffleNavHost.act("rules"));
  const rulesEditor=page.getByRole("dialog",{name:"Rules and constraints"});
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
  const gap=rulesEditor.getByLabel(/^Minimum clearance \(/),initialGap=await gap.inputValue();
  await gap.fill("0.777 mm");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasNotText:/^Clearance$/}).first().click();await settled();
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
  assert.equal(await gap.inputValue(),"0.777","a length left by choosing another rule was dropped");
  await gap.fill("3 V");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasNotText:/^Clearance$/}).first().click();await settled();
  assert.notEqual(await rulesEditor.locator('[data-key^="rule:"][aria-selected="true"]').first().textContent(),"Clearance",
    "choosing another rule acts even when leaving a rejected value");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();await settled();
  assert.deepEqual([await gap.inputValue(),await gap.getAttribute("aria-invalid")],["3 V","true"],
    "returning to the rule restores the rejected text and error");
  await gap.focus();await gap.press("Escape");
  assert.deepEqual([await gap.inputValue(),await gap.getAttribute("aria-invalid")],["0.777",null],
    "Escape discards the rule's rejected draft");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasNotText:/^Clearance$/}).first().click();await settled();
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();await settled();
  assert.deepEqual([await gap.inputValue(),await gap.getAttribute("aria-invalid")],["0.777",null]);
  // Range validation rejection in Rules preserves both the rejected text and feedback error message across rule switches.
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Width$/}).first().click();
  const maxWidth=rulesEditor.getByLabel(/^Max width \(/);
  await maxWidth.fill("0.01 mm");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();await settled();
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Width$/}).first().click();await settled();
  const feedback=()=>rulesEditor.evaluate(d=>d.querySelector(".rules-footer .ui-status-line[data-tone=danger]")?.textContent||"");
  const rangeFeedback=await feedback();
  assert.deepEqual([await maxWidth.inputValue(),await maxWidth.getAttribute("aria-invalid"),rangeFeedback.length>0],
    ["0.01 mm","true",true],"returning to Width restores range rejection text and feedback error");
  await maxWidth.focus();await maxWidth.press("Escape");
  assert.deepEqual([await maxWidth.getAttribute("aria-invalid"),await feedback()],
    [null,""],"Escape clears range error and feedback");
  // Closing Rules without saving discards any rejected rule drafts from that session.
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
  await gap.fill("3 V");
  await rulesEditor.locator('[data-key^="rule:"]').filter({hasNotText:/^Clearance$/}).first().click();await settled();
  await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving
  await page.evaluate(()=>WaffleNavHost.act("rules"));
  const reopenedRules=page.getByRole("dialog",{name:"Rules and constraints"});
  await reopenedRules.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();await settled();
  assert.deepEqual([await reopenedRules.getByLabel(/^Minimum clearance \(/).inputValue(),await reopenedRules.getByLabel(/^Minimum clearance \(/).getAttribute("aria-invalid")],
    [initialGap,null],"closing Rules without saving discards rejected rule drafts");
  await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  console.log("PASS a press that leaves an evaluating length waits for it: part X, wire vertex, locked rotation, rule");
}
async function run() {
  const browser=await chromium.launch({channel:"chrome",headless:true});
  const themes=process.env.WAFFLE_NUMERIC_THEME?[process.env.WAFFLE_NUMERIC_THEME]:["light","dark"];
  try {
    await heldBeforeNumericFields(browser);
    await leftByPress(browser);
    await demoLeftByPress(browser);
    // WAFFLE_NUMERIC_ONLY=leave runs the cases above alone.
    for(const theme of process.env.WAFFLE_NUMERIC_ONLY==="leave" ? [] : themes) {
      const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce",colorScheme:theme});
      page.setDefaultTimeout(8000);
      const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
      await page.clock.install();
      await page.addInitScript(()=>{globalThis.ATRIUM_UNDO_VERIFY="throw";});
      await page.goto(appURL);
      assert.equal(await page.evaluate(()=>!!globalThis.WaffleNumericFields || !!globalThis.WaffleCalculationCore),false);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.waitForFunction(()=>!!globalThis.WaffleNavHost?.doc());
      await page.evaluate(async theme=>{
        await WaffleLazy.need(["WaffleUndoStore","WaffleTheme","WaffleConnectionPreview","WaffleInsightsUI"]);WaffleTheme.setPreset(theme);
        const resistor={id:"res",name:"Resistor",category:"Resistors",prefix:"R",symbol:{pins:[],shapes:[]}};
        const project=Waffle.project("Numeric fields",[resistor]),sheet=project.documents[0];sheet.id="s";sheet.grid=1;
        sheet.items=[{id:"r5",kind:"part",def:"res",ref:"R5",value:"10k",x:2,y:3},
          {id:"r7",kind:"part",def:"res",ref:"R7",value:"1k",x:10,y:10}];
        await WaffleNavHost.replaceProject(project,{force:true,dirty:false});WaffleNavHost.selectDocument("s");WaffleNavHost.select(["r7"]);
      },theme);
      const x=page.locator('#inspector input[aria-label^="X ("]').first(),source=page.getByRole("textbox",{name:"Comment",exact:true});
      await x.waitFor();
      const snap=()=>page.evaluate(()=>({h:WaffleNavHost.undoSteps().history.length,f:WaffleNavHost.undoSteps().future.length,x:WaffleNavHost.doc().items.find(i=>i.id==="r7")?.x,active:document.activeElement?.outerHTML.slice(0,95)}));
      assert.equal(await page.evaluate(()=>WafflePref.get("butter.numericFields") === true),false);
      await x.focus();
      await page.waitForFunction(()=>!!globalThis.WaffleNumericFields);
      await x.evaluate(input=>{
        window.numericTrustedKeystrokes=0;
        document.addEventListener("input",event=>{
          if (event.isTrusted && event.target.id===input.id &&
              event.target.getAttribute("aria-label")===input.getAttribute("aria-label")) window.numericTrustedKeystrokes++;
        },true);
        input.focus();
        input.select();
      });
      await x.pressSequentially("10mil + 0.1mm");
      assert.equal(await x.inputValue(),"10mil + 0.1mm");
      assert.equal(await page.evaluate(()=>window.numericTrustedKeystrokes),13);
      const unentered=await snap();await x.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      const entered=await snap();assert.equal(entered.h,unentered.h+1,"Enter is one Undo step");assert.match(entered.active,/^<body/,"after Enter the keys are the drawing's");
      assert.equal(await page.locator(".numeric-field-preview,.numeric-field-chip").count(),0);
      assert.equal(await page.locator('link[href$="/numeric-fields.css"]').count(),0);
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===10);
      assert.equal(await page.evaluate(()=>!!WaffleKeymap.command("butter.numericFields.evaluate")),false);
      const broker=await page.evaluate(async()=>{
        await WaffleLazy.need("WafflePrefs");
        WafflePrefs.set("butter.numericFields",true);
        await WaffleLazy.need("WaffleButterEditor");
        const target={scope:"item",documentId:"s",itemId:"r7",path:["x"]};
        const commands=["evaluate","inspect","set","clear"].map(id=>!!WaffleKeymap.command("butter.numericFields."+id));
        const measured=await WaffleButter.run("butter.numericFields.evaluate", {source:"10mil + 0.1mm",target});
        const macro=await WaffleButter.run("butter.numericFields.set", {source:"0.425 mm",target},{source:"macro",mode:"plan"});
        const before=WaffleNavHost.doc().items.find(i=>i.id==="r7").x;
        const applied=await WaffleButterEditor.apply("butter.numericFields.set",{source:"0.425 mm",target});
        return {commands,measured:measured.result.value,plan:macro.changes,applied:applied.changes,before};
      });
      assert.deepEqual(broker,{commands:[true,true,true,true],measured:.354,plan:1,applied:1,before:10});
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.425);
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===10);
      const before=await snap();
      await x.fill("10mil + 0.1mm");
      await page.waitForFunction(()=>document.querySelector("#inspector .numeric-field-preview")?.textContent.includes("0.354"));
      assert.equal(await x.inputValue(),"10mil + 0.1mm");
      await x.press("Enter");
      const item=(k,id="r7")=>page.evaluate(([id,k])=>WaffleNavHost.doc().items.find(i=>i.id===id)[k],[id,k]);
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      assert.equal((await snap()).h,before.h+1);
      await actNow(page,"undo");await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===10);
      await actNow(page,"redo");await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      await x.fill("=1 V");await x.press("Enter");
      await page.waitForFunction(()=>document.querySelector('#inspector input[aria-label^="X ("]')?.getAttribute("aria-invalid")==="true");
      assert.equal(await x.getAttribute("data-error-start"),"1");assert.equal(await item("x"),.354);
      await x.press("Escape");
      await page.evaluate(async()=>{
        const h=WaffleNavHost,r=h.doc().items.find(i=>i.id==="r5");
        h.select([]);
        const target={scope:"item",documentId:"s",itemId:"r7",path:["value"]};
        const applied=await WaffleButterEditor.apply("butter.numericFields.set",{source:"= R5.Value",target});
        if(!applied.result.ok)throw Error(applied.result.diagnostic.message);
        h.edit(()=>{r.value="22k";},"Edit source without selecting target",[r]);
      });
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="22000");
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="10000");
      await page.evaluate(()=>WaffleNavHost.act("undo"));await selectNow(page,["r7"]);
      await source.fill("10k ±1%");await source.press("Tab");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="10k ±1%");
      await actNow(page,"undo");
      await source.fill("47 kΩ");await source.press("Tab");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="47 kΩ");
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="1k");
      await source.fill("= R5.Value");await source.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.project().numericExpressions?.length===1);
      assert.equal(await item("value"),"10000");
      await page.getByRole("button",{name:/Edit live expression/}).waitFor();
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="1k");assert.equal(await page.evaluate(()=>WaffleNavHost.project().numericExpressions?.length || 0),0);
      await actNow(page,"redo");
      await page.waitForFunction(()=>WaffleNavHost.project().numericExpressions?.length===1);
      await page.evaluate(()=>{const h=WaffleNavHost,r=h.doc().items.find(i=>i.id==="r5");h.edit(()=>{r.ref="R8";r.value="22k";},"Change source",[r]);});
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="22000");
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").value==="10000");
      assert.equal(await item("ref","r5"),"R5");
      const idle=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      await idle();const scans=await page.evaluate(()=>WaffleNumericFields.stats(WaffleNavHost).evaluations);
      await page.evaluate(()=>{const h=WaffleNavHost,i=h.doc().items.find(r=>r.id==="r7");h.edit(()=>{i.x=3;},"Unrelated position",[i]);});
      await idle();assert.equal(await page.evaluate(()=>WaffleNumericFields.stats(WaffleNavHost).evaluations),scans);
      await page.evaluate(()=>{const h=WaffleNavHost,d=h.doc(),i=d.items.find(r=>r.id==="r5");
        h.edit(()=>{d.items.splice(d.items.indexOf(i),1,{...i,id:"other-r5",value:"99k"});},"Replace reference");});
      await page.waitForFunction(()=>{const h=WaffleNavHost,e=h.project().numericExpressions?.[0];return e && WaffleNumericFields.issue(h.project(),e.target)?.code==="missing";});
      assert.equal(await item("value"),"10000");
      assert.ok(await page.locator("#inspector .numeric-field-preview.is-error").count());
      await actNow(page,"undo");
      await page.waitForFunction(()=>{const h=WaffleNavHost,e=h.project().numericExpressions?.[0];return e && !WaffleNumericFields.issue(h.project(),e.target);});
      await page.evaluate(async()=>{await WaffleLazy.need("WaffleKeymapPresets");await WaffleLazy.need("WaffleCommandBar");WaffleCommandBar.show();});
      const command=page.getByRole("textbox",{name:"Command",exact:true});
      await command.fill("x 10mil + 0.1mm, 2 mm");await command.press("Enter");
      await page.waitForFunction(()=>document.querySelector('[data-tool-surface="coordinate-entry"] .ui-prop-help')?.textContent.includes("0.354 mm, 2 mm"));
      await command.fill("ix 1 V");await command.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".cmdbar-input")?.getAttribute("aria-invalid")==="true");
      assert.equal(await command.inputValue(),"ix 1 V");
      // One Escape from the field closes Coordinate entry and gives the keyboard back to the canvas.
      await command.press("Escape");
      await page.locator('[data-tool-surface="coordinate-entry"]').waitFor({state:"detached",timeout:2000});
      assert.ok(await page.evaluate(()=>document.activeElement===WaffleNavHost.canvas()),"Escape from the Command field returns focus to the canvas");
      assert.equal(await page.evaluate(()=>!!globalThis.WaffleDesignQuery),false);
      await x.fill("count(part) * 0.1 mm");await x.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.2);
      assert.equal(await page.evaluate(()=>!!globalThis.WaffleDesignQuery),true);
      await actNow(page,"undo");
      const cycle=await page.evaluate(async()=>{
        const h=WaffleNavHost,project=h.project(),r7=h.doc().items.find(i=>i.id==="r7");
        const target={scope:"item",documentId:"s",itemId:"r7",path:["value"]};
        const before=r7.value,entries=project.numericExpressions.length;
        const applied=await WaffleButterEditor.apply("butter.numericFields.set",{source:"=count(part where value < 5 kΩ) * 10 kΩ + 1 kΩ",target});
        return {code:applied.result.diagnostic?.code,unchanged:r7.value===before && project.numericExpressions.length===entries};
      });
      assert.deepEqual(cycle,{code:"cycle",unchanged:true});
      const indirect=await page.evaluate(async()=>{
        const target={scope:"item",documentId:"s",itemId:"r5",path:["value"]};
        const applied=await WaffleButterEditor.apply("butter.numericFields.set",{
          source:'=count(part where designator = "R7" and value < 5 kΩ) * 10 kΩ + 1 kΩ',target});
        return applied.result.diagnostic?.code;
      });
      assert.equal(indirect,"cycle");
      await x.fill("=count(part where value < 5 kΩ) * 0.1 mm");await x.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===0);
      await page.evaluate(()=>{const h=WaffleNavHost,r=h.doc().items.find(i=>i.id==="r5");h.edit(()=>{r.value="2k";},"Move source below threshold",[r]);});
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===.2);
      await idle();const stabilized=await page.evaluate(()=>WaffleNumericFields.stats(WaffleNavHost).evaluations);
      await page.clock.runFor(650);
      assert.equal(await page.evaluate(()=>WaffleNumericFields.stats(WaffleNavHost).evaluations),stabilized);
      await actNow(page,"undo");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="r7").x===0);
      await actNow(page,"undo");
      const oldGrid=await page.evaluate(()=>WaffleNavHost.doc().grid);
      await page.evaluate(()=>WaffleNavHost.executeKey("grid-custom"));
      const grid=page.getByRole("dialog",{name:"Schematic snap grid"});
      await grid.getByLabel(/Custom grid spacing/).fill("=2mil + 0.1mm");
      await grid.getByRole("button",{name:"Apply"}).click();
      await page.waitForFunction(()=>WaffleNavHost.doc().grid===.1508);
      assert.equal(await page.evaluate(()=>WaffleNavHost.project().numericExpressions.find(e=>e.target.path[0]==="grid")?.source),"2mil + 0.1mm");
      await actNow(page,"undo");
      await page.waitForFunction(grid=>WaffleNavHost.doc().grid===grid,oldGrid);
      const calcId=await page.evaluate(async()=>{
        await WaffleLazy.need(["WaffleSheetWidgetEditor","WaffleCalc"]);
        const h=WaffleNavHost,i=WaffleSheetWidgets.make("calculator",[15,25],{calculator:"voltage_divider"});
        h.edit(()=>h.doc().items.push(i),"Place calculator");WaffleSheetWidgetEditor.open(i.id,h);return i.id;
      });
      const widget=page.locator(".sw-editor"),volts=widget.getByLabel("Input voltage (V)");
      await volts.focus();await volts.fill("500 mV + 1 V");
      await widget.getByRole("status").filter({hasText:"1.5 V"}).first().waitFor();
      await volts.press("Enter");
      await page.waitForFunction(id=>WaffleNavHost.doc().items.find(i=>i.id===id)?.widget.state.vin===1.5,calcId);
      await widget.getByRole("button",{name:"Close"}).click();
      await page.evaluate(async()=>{
        const h=WaffleNavHost;await WaffleLazy.need(["WaffleProjectRules","WaffleRules"]);
        const board=h.project().documents.find(d=>d.kind==="pcb");h.selectDocument(board.id);h.act("rules");
      });
      const rules=page.getByRole("dialog",{name:"Rules and constraints"});
      await rules.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
      const gap=rules.getByLabel(/^Minimum clearance \(/);
      await gap.fill("=10mil + 0.1mm");await rules.getByRole("button",{name:"Save",exact:true}).click();
      await page.waitForFunction(()=>WaffleNavHost.project().numericExpressions?.some(e=>e.target.scope==="rule"));
      assert.ok(await page.evaluate(()=>WaffleNavHost.project().rules.list.some(r=>r.type==="clearance" && r.gap===.354)));
      await actNow(page,"undo");
      await page.waitForFunction(()=>!WaffleNavHost.project().numericExpressions?.some(e=>e.target.scope==="rule"));
      await page.evaluate(()=>{
        const h=WaffleNavHost;
        h.edit(()=>h.doc().items.push({kind:"pad",id:"field-pad",x:5,y:5,w:1,h:1,shape:"round",layer:"Top"}),"Place pad");
        h.select(["field-pad"]);
      });
      const padWidth=page.getByRole("textbox",{name:/^X size/}),padHole=page.getByRole("textbox",{name:/^Hole/});
      await padWidth.fill("=2*h");await padWidth.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      assert.ok(await page.evaluate(()=>WaffleNavHost.project().numericExpressions.some(e=>e.target.itemId==="field-pad" && e.target.path[0]==="w")));
      // A hole that leaves no ring is refused, and no live value is stored for it.
      await padHole.fill("=3 mm");await padHole.press("Enter");
      await page.waitForFunction(()=>/hole must fit inside the pad/.test(document.getElementById("status").textContent));
      await padHole.evaluate(()=>WaffleNumericFields.finishEdits?.());
      assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll("#status, .numeric-field-preview:not([hidden])")].map(n=>n.textContent).filter(text=>/did not accept/.test(text))),[],"the field gives the writer's reason");
      assert.deepEqual(await page.evaluate(()=>{const pad=WaffleNavHost.doc().items.find(i=>i.id==="field-pad");return [pad.drill,pad.layer,WaffleNavHost.project().numericExpressions.some(e=>e.target.path[0]==="drill")];}),[undefined,"Top",false]);
      await padHole.fill("=0.6 mm");await padHole.press("Enter");
      await page.waitForFunction(()=>{const pad=WaffleNavHost.doc().items.find(i=>i.id==="field-pad");return pad.drill===.6 && pad.layer==="Multi";});
      await padHole.focus();await padHole.fill("0 mm");await padHole.press("Enter");
      await page.waitForFunction(()=>{const pad=WaffleNavHost.doc().items.find(i=>i.id==="field-pad");return pad.drill===undefined && pad.layer==="Top";});
      // A module that arrives in the background (here rich PCB text, which the board requests on first
      // draw) does not rebuild Properties under a draft: the field, its text and its caret stay until focus leaves.
      await padWidth.focus();await padWidth.fill("3 mm");
      const draft=await padWidth.evaluate(input=>{window.draftField=input;WaffleNavHost.moduleLoaded("WafflePCBTextRich");
        return {same:document.activeElement===input && input.isConnected,value:input.value,caret:input.selectionStart};});
      assert.deepEqual(draft,{same:true,value:"3 mm",caret:4},"a background module load keeps the field being typed in");
      await padWidth.press("Escape");
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>!window.draftField.isConnected); // the held rebuild runs once focus leaves Properties
      assert.equal(await page.evaluate(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w),2,"Escape discarded the draft");
      // A length typed under a held rebuild commits when focus leaves at once, before the calculation answers:
      // the held rebuild waits for that commit instead of replacing the field under it.
      await padWidth.focus();await padWidth.fill("3 mm");
      await padWidth.evaluate(()=>WaffleNavHost.moduleLoaded("WafflePCBTextRich"));
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w===3,null,{timeout:5000})
        .catch(()=>assert.fail("a length committed on blur under a held rebuild was dropped"));
      await padWidth.focus();await padWidth.fill("2 mm");await padWidth.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))); // Enter's own rebuild
      // A held rebuild leaves Properties dirty. A resize that catches up a dirty panel waits for the draft too.
      await padWidth.focus();await padWidth.fill("3 mm");
      await padWidth.evaluate(input=>{window.draftField=input;WaffleNavHost.moduleLoaded("WafflePCBTextRich");});
      const inspectorHeight=await page.evaluate(()=>document.getElementById("inspector").getBoundingClientRect().height);
      await page.setViewportSize({width:1200,height:800});
      await page.waitForFunction(h=>document.getElementById("inspector").getBoundingClientRect().height!==h,inspectorHeight);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,0)))));
      assert.deepEqual(await page.evaluate(()=>({same:document.activeElement===window.draftField && window.draftField.isConnected,
        value:window.draftField.value,w:WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w})),{same:true,value:"3 mm",w:2},
        "a resize keeps a held draft focused and uncommitted");
      await page.setViewportSize({width:1280,height:850});
      // A board appearance change (colours, layer sets) is a background rebuild too.
      assert.equal(await page.evaluate(()=>{dispatchEvent(new Event("atrium-pcb-appearance"));
        return document.activeElement===window.draftField && window.draftField.isConnected;}),true,"an appearance change keeps a held draft");
      await padWidth.press("Escape");await page.locator("#canvas").focus();
      await page.waitForFunction(()=>!window.draftField.isConnected);
      // A rejected length under a held rebuild keeps its text and its error, so it can be corrected.
      await padWidth.focus();await padWidth.fill("3 V");
      await padWidth.evaluate(input=>{window.draftField=input;WaffleNavHost.moduleLoaded("WafflePCBTextRich");});
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>window.draftField.getAttribute("aria-invalid")==="true");
      await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
      assert.deepEqual(await page.evaluate(()=>({connected:window.draftField.isConnected,value:window.draftField.value,
        error:!!document.querySelector("#inspector .numeric-field-preview.is-error:not([hidden])"),
        w:WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w})),{connected:true,value:"3 V",error:true,w:2},
        "a rejected length under a held rebuild keeps its text and its error");
      await padWidth.focus();await padWidth.fill("3 mm");await page.locator("#canvas").focus();
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w===3 && !window.draftField.isConnected);
      await padWidth.focus();await padWidth.fill("2 mm");await padWidth.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      await page.evaluate(()=>{
        const h=WaffleNavHost;
        h.edit(()=>{
          h.doc().items.push({kind:"track",id:"width-a",layer:"Top",width:.2,points:[[4,10],[5,10]]},
            {kind:"track",id:"width-b",layer:"Top",width:.3,points:[[9,10],[10,10]]});
        },"Place tracks");
        h.select(["width-a","width-b"]);
      });
      const shared=page.getByRole("textbox",{name:"Width",exact:true});
      await shared.fill("10mil + 0.1mm");await shared.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.filter(i=>i.id.startsWith("width-")).every(i=>i.width===.354));
      await page.evaluate(async()=>{await WaffleLazy.need("WaffleGuides");WaffleNavHost.act("make-row");});
      const pitch=page.getByRole("textbox",{name:"Row pitch",exact:true});
      await pitch.fill("1 mm + 1 mm");await pitch.press("Enter");
      await page.waitForFunction(()=>WaffleNavHost.doc().items.find(i=>i.id==="width-b").points[0][0]===6);
      const manifest={id:"test.numeric-form",name:"Numeric form fixture",publisher:"Fixture",version:"1.0.0",apiVersion:1,main:"main.js",
        description:"A deterministic numeric form.",activationEvents:["onCommand:numbers.open"],permissions:["ui:panel","ui:command"],
        contributes:{commands:[{command:"numbers.open",title:"Open numeric form"},{command:"numbers.accept",title:"Accept numeric form"}],
          panels:[{id:"numericForm",title:"Numeric form fixture",location:"dialog"}]}};
      const main=`exports.activate=api=>{
        api.commands.register("numbers.open",async()=>{await api.ui.showPanel("numericForm");return api.ui.setPanel("numericForm",[{type:"form",
          fields:[{key:"supply",label:"Fixture voltage",type:"number",unit:"V",value:2,required:true}],submit:{label:"Evaluate numeric form",command:"numbers.accept"}}]);});
        api.commands.register("numbers.accept",values=>api.ui.setPanel("numericForm",[{type:"text",text:"Received "+typeof values.supply+" "+values.supply}]));
      };`;
      await page.evaluate(async()=>{await WaffleLazy.need("WaffleExtensions");});
      const install=page.evaluate(files=>WaffleExtensions.install(files).then(r=>r.id),{"waffle-extension.json":JSON.stringify(manifest),"main.js":main});
      await page.getByRole("button",{name:"Install",exact:true}).click();await install;
      await page.evaluate(()=>WaffleExtensions.execute("numbers.open"));
      const ext=page.getByLabel("Fixture voltage");await ext.focus();await ext.fill("R5.Value");
      await page.getByRole("button",{name:"Evaluate numeric form"}).click();
      await page.waitForFunction(()=>document.querySelector(".ext-form input")?.getAttribute("aria-invalid")==="true");
      assert.match(await page.locator(".ext-form").innerText(),/cannot read design fields/);
      await ext.fill("500 mV + 1 V");await page.getByRole("button",{name:"Evaluate numeric form"}).click();
      try{await page.getByText("Received number 1.5",{exact:true}).waitFor();}catch(e){
        console.error(await page.locator(".ext-form").count()?await page.locator(".ext-form").innerText():"submitted",
          await page.evaluate(()=>[WaffleExtensions._panel("test.numeric-form","numericForm"),WaffleExtensions.logs("test.numeric-form"),
            [...document.querySelectorAll(".ext-form input")].map(i=>[i.value,i.type,i.validationMessage])]),pageErrors);throw e;}
      assert.deepEqual(pageErrors,[]);
      await page.close();
      console.log("PASS "+theme+" numeric Properties, inline previews/errors, Undo/Redo, binding updates and cycles, geometry and placement dialogs, rules, widgets and extension forms");
    }
  } finally {await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
