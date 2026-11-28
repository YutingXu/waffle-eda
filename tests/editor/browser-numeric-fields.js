"use strict";
const assert=require("node:assert/strict"),path=require("node:path");
const {pathToFileURL}=require("node:url"),{chromium}=require("../support/playwright.cjs");
const appURL=pathToFileURL(path.resolve(__dirname,"../../app/index.html")).href;
// Every page checks each undo hint against a full sync: ATRIUM_UNDO_VERIFY="" turns it off, "true" counts misses.
const undoVerify=process.env.ATRIUM_UNDO_VERIFY ?? "throw";
const verifyUndo=page=>page.addInitScript(v=>{if(v)globalThis.ATRIUM_UNDO_VERIFY=v==="true" ? true : v;},undoVerify);
const noMissedHints=async page=>{if(undoVerify)assert.equal(await page.evaluate(()=>globalThis.AtriumUndoStore?.stats?.().missed ?? 0),0,"undo hints missed a change");};
// A board with two pads whose Properties numeric-fields.js has not reached yet: the script is held back
// until window.releaseNumericFields() runs.
async function heldPadPage(browser) {
  const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
  await verifyUndo(page);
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
  await page.waitForFunction(()=>!!globalThis.AtriumNavHost?.doc());
  await page.evaluate(async()=>{
    const h=AtriumNavHost;await h.replaceProject(Atrium.project("Held numeric field",[]),{force:true,dirty:false});
    h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    h.edit(()=>h.doc().items.push({kind:"pad",id:"held-pad",x:5,y:5,w:2,h:2,shape:"round",layer:"Top"},
      {kind:"pad",id:"other-pad",x:15,y:5,w:2,h:2,shape:"round",layer:"Top"}),"Place pads");
    h.select(["held-pad"]);
    // The board's own background loads land first, so only the notification below holds the rebuild.
    await AtriumLazy.need(["AtriumStackup","AtriumViaStack","AtriumPolygonPour","AtriumRooms","AtriumRules","AtriumPCBDraw","AtriumPCBTextRich","AtriumPCBNetLabels"]);
    await new Promise(resolve=>setTimeout(resolve,50));
  });
  const padWidth=page.locator('#inspector input[aria-label^="X size"]');
  const pads=()=>page.evaluate(()=>{const all=AtriumNavHost.project().documents.flatMap(d=>d.items);
    return {held:all.find(i=>i.id==="held-pad").w,other:all.find(i=>i.id==="other-pad").w};});
  const clickOtherPad=async()=>{
    const [x,y]=await page.evaluate(()=>{const h=AtriumNavHost,b=h.canvas().getBoundingClientRect(),[sx,sy]=h.view().worldToScreen([15,5]);return [sx+b.left,sy+b.top];});
    await page.mouse.click(x,y);
    await page.waitForFunction(()=>AtriumNavHost.selection().join()==="other-pad");
  };
  return {page,pageErrors,padWidth,pads,clickOtherPad};
}
async function heldBeforeNumericFields(browser) {
  // A length typed before numeric-fields.js arrives commits on blur under a held rebuild: the rebuild waits
  // for the module and its commit instead of removing the field first.
  let {page,pageErrors,padWidth,pads,clickOtherPad}=await heldPadPage(browser);
  await padWidth.focus();await padWidth.fill("3 mm");
  assert.equal(await page.evaluate(()=>!!globalThis.AtriumNumericFields),false,"numeric-fields.js is held back");
  await padWidth.evaluate(input=>{window.draftField=input;AtriumNavHost.moduleLoaded("AtriumPCBTextRich");});
  await page.locator("#canvas").focus();
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
  await page.evaluate(()=>window.releaseNumericFields());
  await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="held-pad").w===3,null,{timeout:5000})
    .catch(()=>assert.fail("a length typed before numeric-fields.js loaded was dropped by a held rebuild"));
  await page.waitForFunction(()=>!window.draftField.isConnected);
  // Leaving a length by choosing another object (on the canvas, in the Projects tree) rebuilds Properties for
  // that object at once, and the length still lands on the object it was typed for.
  await padWidth.focus();await padWidth.fill("4 mm");await clickOtherPad();
  await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="held-pad").w===4,null,{timeout:5000})
    .catch(()=>assert.fail("a length left by clicking another object on the canvas was dropped"));
  await page.evaluate(()=>AtriumNavHost.select(["held-pad"]));
  await padWidth.focus();await padWidth.fill("5 mm");
  const sheet=await page.evaluate(()=>AtriumNavHost.project().documents.find(d=>d.kind==="schematic").name);
  await page.locator("#documents [role=treeitem]").filter({hasText:sheet}).first().click();
  await page.waitForFunction(()=>AtriumNavHost.doc().kind==="schematic");
  await page.waitForFunction(()=>AtriumNavHost.project().documents.flatMap(d=>d.items).find(i=>i.id==="held-pad").w===5,null,{timeout:5000})
    .catch(()=>assert.fail("a length left by choosing another document in the Projects tree was dropped"));
  assert.deepEqual(await pads(),{held:5,other:2});
  // That length is its own Undo step on the board, and undoing a later edit elsewhere leaves it.
  const toKind=kind=>page.evaluate(k=>{const h=AtriumNavHost;h.selectDocument(h.project().documents.find(d=>d.kind===k).id);},kind);
  await toKind("pcb");await page.evaluate(()=>AtriumNavHost.act("undo"));
  assert.deepEqual(await pads(),{held:4,other:2},"one Undo reverts a length that landed after another document opened");
  await page.evaluate(()=>AtriumNavHost.act("redo"));assert.deepEqual(await pads(),{held:5,other:2});
  await toKind("schematic");
  await page.evaluate(()=>{const h=AtriumNavHost;h.edit(()=>h.doc().items.push({id:"late-note",kind:"textframe",x:1,y:1,w:10,h:5,text:"Note"}),"Place text");});
  await page.evaluate(()=>AtriumNavHost.act("undo"));
  assert.deepEqual(await pads(),{held:5,other:2},"undoing a later edit on the schematic leaves the late length");
  assert.equal(await page.evaluate(()=>AtriumNavHost.doc().items.some(i=>i.id==="late-note")),false);
  // The late edit runs the board's own guards: while another user holds the board, it is refused there as Tab
  // would be, whatever document is open.
  const holdBoard=()=>page.evaluate(()=>{const h=AtriumNavHost,id=h.project().documents.find(d=>d.kind==="pcb").id,real=globalThis.AtriumCollabLock;
    window.realCollabLock=real;globalThis.AtriumCollabLock=Object.assign(Object.create(real||null),{guard:doc=>doc===id || !!real?.guard?.(doc)});});
  const releaseBoard=()=>page.evaluate(()=>{globalThis.AtriumCollabLock=window.realCollabLock;});
  const leaveForSheet=async()=>{await page.locator("#documents [role=treeitem]").filter({hasText:sheet}).first().click();
    await page.waitForFunction(()=>AtriumNavHost.doc().kind==="schematic");await page.evaluate(()=>AtriumLazy.finishNumericEdits());
    await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,100)));};
  await toKind("pcb");await page.evaluate(()=>AtriumNavHost.select(["held-pad"]));
  await padWidth.fill("7 mm");await holdBoard();
  try {await leaveForSheet();} finally {await releaseBoard();}
  assert.deepEqual(await pads(),{held:5,other:2},"a pad length that landed after the schematic opened skipped the board's collab lock");
  // A width shared by several tracks commits against the board it was typed for, with the same design-rule
  // question as Tab, never against the document chosen to leave the field.
  const tracks=()=>page.evaluate(()=>AtriumNavHost.project().documents.flatMap(d=>d.items).filter(i=>i.id.startsWith("rule-t")).map(i=>i.width));
  const selectTracks=()=>page.evaluate(()=>{const h=AtriumNavHost;h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);h.select(["rule-t1","rule-t2"]);});
  await page.evaluate(()=>{const h=AtriumNavHost;h.selectDocument(h.project().documents.find(d=>d.kind==="pcb").id);
    h.edit(()=>h.doc().items.push({kind:"track",id:"rule-t1",layer:"Top",net:"A",width:.3,points:[[4,12],[8,12]]},
      {kind:"track",id:"rule-t2",layer:"Top",net:"A",width:.3,points:[[4,14],[8,14]]}),"Place tracks");});
  await selectTracks();
  const sharedWidth=page.getByRole("textbox",{name:"Width",exact:true}),ruleDialog=page.locator("dialog.pcb-edit-rules[open]");
  await sharedWidth.fill("0.01 mm");await sharedWidth.press("Tab");
  await ruleDialog.waitFor();assert.deepEqual(await tracks(),[.3,.3]);
  await ruleDialog.getByRole("button",{name:"Cancel"}).click();
  await selectTracks();await sharedWidth.fill("0.01 mm");
  await page.locator("#documents [role=treeitem]").filter({hasText:sheet}).first().click();
  await page.waitForFunction(()=>AtriumNavHost.doc().kind==="schematic");
  await page.evaluate(()=>AtriumLazy.finishNumericEdits());
  await ruleDialog.waitFor({timeout:3000}).catch(async()=>assert.fail("a below-minimum width left through the Projects tree skipped the rule check: "+JSON.stringify(await tracks())));
  assert.deepEqual(await tracks(),[.3,.3],"the rule question comes before the width is written");
  await ruleDialog.getByRole("button",{name:"Cancel"}).click();
  assert.deepEqual(await tracks(),[.3,.3]);
  await selectTracks();await sharedWidth.fill("0.4 mm");await holdBoard();
  try {await leaveForSheet();} finally {await releaseBoard();}
  assert.deepEqual(await tracks(),[.3,.3],"a shared width that landed after the schematic opened skipped the board's collab lock");
  await selectTracks();await sharedWidth.fill("0.4 mm");await leaveForSheet();
  assert.deepEqual(await tracks(),[.4,.4]);
  await toKind("pcb");await page.evaluate(()=>AtriumNavHost.act("undo"));
  assert.deepEqual(await tracks(),[.3,.3],"one Undo reverts a shared width that landed after another document opened");
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  // The same while numeric-fields.js is still loading: the commit waits for it, then lands on the first pad.
  ({page,pageErrors,padWidth,pads,clickOtherPad}=await heldPadPage(browser));
  await padWidth.focus();await padWidth.fill("3 mm");await clickOtherPad();
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
  await page.evaluate(()=>window.releaseNumericFields());
  await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="held-pad").w===3,null,{timeout:5000})
    .catch(()=>assert.fail("a length left by clicking another object before numeric-fields.js loaded was dropped"));
  assert.deepEqual(await pads(),{held:3,other:2});
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  console.log("PASS a held Properties rebuild waits for numeric-fields.js; a length left by choosing another object commits to its own object");
}
// The demo project: lengths typed in Properties and left by clicking another object on the canvas, or another
// document in the Projects tree, land on the object they were typed for, as one Undo step there.
async function partLeftBySelection(browser) {
  const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
  await verifyUndo(page);
  await page.goto(appURL);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(()=>!!globalThis.AtriumNavHost?.doc() && !globalThis.__atriumOpeningProject);
  // The demo opens in steps: open a fresh copy of the sample and wait until it has stayed open for a moment.
  await page.evaluate(async()=>{
    const h=AtriumNavHost,name="Late commits",sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    for(let since=Date.now();Date.now()-since<500;await sleep(50))
      if(h.project().name!==name){await h.replaceProject(Object.assign(AtriumParts.example(),{name}),{force:true,dirty:false}).catch(()=>{});since=Date.now();}
  });
  const {sheetId,boardId,names}=await page.evaluate(async()=>{
    const h=AtriumNavHost,docs=h.project().documents,sheet=docs.find(d=>d.kind==="schematic");h.selectDocument(sheet.id);
    await AtriumLazy.need(["AtriumNumericFields","AtriumSchFields"]);await new Promise(resolve=>setTimeout(resolve,100));
    return {sheetId:sheet.id,boardId:docs.find(d=>d.kind==="pcb").id,names:Object.fromEntries(docs.map(d=>[d.id,d.name]))};
  });
  const leaveTo=async id=>{await page.locator("#documents [role=treeitem]").filter({hasText:names[id]}).first().click();
    await page.waitForFunction(id=>AtriumNavHost.currentId()===id,id);};
  const undoOn=id=>page.evaluate(id=>{AtriumNavHost.selectDocument(id);AtriumNavHost.act("undo");},id);
  // A screen point that hits the object, inside the canvas.
  const pointOn=id=>page.evaluate(id=>{
    const h=AtriumNavHost,c=h.canvas(),b=c.getBoundingClientRect(),item=h.doc().items.find(i=>i.id===id),at=item.points?.[0]||[item.x,item.y];
    for(let r=0;r<=4;r+=.25)for(let a=0;a<16;a++){const p=[at[0]+r*Math.cos(a*Math.PI/8),at[1]+r*Math.sin(a*Math.PI/8)],[sx,sy]=h.view().worldToScreen(p);
      if(sx>20&&sy>20&&sx<c.clientWidth-20&&sy<c.clientHeight-20&&h.hitAt(p)?.id===id)return [sx+b.left,sy+b.top];}
    return null;},id);
  const choice=await page.evaluate(()=>AtriumNavHost.doc().items.filter(i=>i.kind==="part").map(i=>i.id));
  let pair=[];
  for(const id of choice){if(await pointOn(id))pair.push(id);if(pair.length===2)break;}
  assert.equal(pair.length,2,"two demo parts are on screen");
  const [first,second]=pair;
  const positions=()=>page.evaluate(id=>Object.fromEntries(AtriumNavHost.project().documents.find(d=>d.id===id).items
    .filter(i=>i.kind==="part").map(i=>[i.id,[i.x,i.y]])),sheetId);
  const partX=page.locator('#inspector input[aria-label^="X ("]').first();
  const moveBy=async(leave,undo)=>{
    await page.evaluate(([sheet,id])=>{AtriumNavHost.selectDocument(sheet);AtriumNavHost.select([id]);},[sheetId,first]);
    const before=await positions(),shown=Number(await partX.inputValue()),grid=await page.evaluate(()=>AtriumNavHost.doc().grid||1);
    await partX.fill(String(shown+grid*2));
    await leave();
    await page.evaluate(()=>AtriumLazy.finishNumericEdits());
    await page.waitForFunction(([sheet,id,x])=>AtriumNavHost.project().documents.find(d=>d.id===sheet).items.find(i=>i.id===id).x!==x,
      [sheetId,first,before[first][0]],{timeout:5000}).catch(()=>{});
    const after=await positions();
    assert.notEqual(after[first][0],before[first][0],"the typed X lands on "+first);
    assert.deepEqual({...after,[first]:before[first]},before,"only "+first+" moves");
    if(undo){await undoOn(sheetId);assert.deepEqual(await positions(),before,"one Undo moves "+first+" back");}
  };
  await moveBy(async()=>{const [x,y]=await pointOn(second);await page.mouse.click(x,y);
    await page.waitForFunction(id=>AtriumNavHost.selection().join()===id,second);});
  await moveBy(()=>leaveTo(boardId),true);
  // One value in the open document: read(doc, item id, reader source) evaluates the reader on that item.
  const read=(doc,id,body)=>()=>page.evaluate(([d,i,b])=>{const it=AtriumNavHost.project().documents.find(x=>x.id===d).items.find(x=>x.id===i);
    return JSON.parse(JSON.stringify(new Function("it","h","return ("+b+")")(it,AtriumNavHost) ?? null));},[doc,id,body]);
  // Type into a Properties field of the objects ids in doc, leave through the Projects tree, expect the value
  // to land, then one Undo there to restore it.
  const late=async({doc,ids,prepare,field,text,value,label})=>{
    await page.evaluate(([d,ids])=>{AtriumNavHost.selectDocument(d);AtriumNavHost.select(ids);},[doc,ids]);
    if(prepare)await prepare();
    const input=page.locator(field).first();await input.waitFor();
    const before=await value();
    await input.fill(typeof text==="function" ? await text(input) : text);
    await leaveTo(doc===sheetId ? boardId : sheetId);
    await page.evaluate(()=>AtriumLazy.finishNumericEdits());
    for(let i=0;i<50 && JSON.stringify(await value())===JSON.stringify(before);i++)await page.waitForTimeout(100);
    assert.notDeepEqual(await value(),before,label+" left through the Projects tree was dropped");
    await undoOn(doc);
    assert.deepEqual(await value(),before,label+": one Undo reverts it");
  };
  // A wire vertex.
  const wire=await page.evaluate(id=>AtriumNavHost.project().documents.find(d=>d.id===id).items.find(i=>i.kind==="wire" && i.points?.length===2)?.id,sheetId);
  assert.ok(wire,"the demo sheet has a two-point wire");
  const vertices=page.locator("#inspector details").filter({has:page.locator("summary",{hasText:"Vertices"})});
  await late({doc:sheetId,ids:[wire],label:"a wire vertex",field:'#inspector input[aria-label^="X1"]',
    prepare:async()=>{if(!await vertices.evaluate(d=>d.open))await vertices.locator("summary").click();},
    text:async input=>String(Number(await input.inputValue())+1),value:read(sheetId,wire,"it.points")});
  // Schematic object lengths (sch-object-inspector).
  await page.evaluate(id=>{const h=AtriumNavHost;h.selectDocument(id);
    h.edit(()=>h.doc().items.push({id:"late-frame",kind:"textframe",x:0,y:0,w:20,h:10,text:"Note"}),"Place text");},sheetId);
  await late({doc:sheetId,ids:["late-frame"],label:"a text frame's width",field:'#inspector input[aria-label^="Width ("]',text:"30",
    value:read(sheetId,"late-frame","it.w")});
  // A part parameter with a unit (sch-object-inspector).
  await page.evaluate(([d,id])=>{const h=AtriumNavHost;h.selectDocument(d);const p=h.doc().items.find(i=>i.id===id);
    h.edit(()=>{p.parameters=Array.isArray(p.parameters)?[...p.parameters,{name:"Power",value:"0.25 W"}]:{...p.parameters,Power:"0.25 W"};},"Set power");},[sheetId,first]);
  await late({doc:sheetId,ids:[first],label:"a part's Power parameter",field:'#inspector input[aria-label="Power value"]',text:"0.5 W",
    value:read(sheetId,first,'Array.isArray(it.parameters)?it.parameters.find(r=>r.name==="Power")?.value:(it.parameters.Power?.value ?? it.parameters.Power)')});
  // A designator's position (sch-fields), chosen by clicking the designator on the canvas.
  const designatorAt=()=>page.evaluate(id=>{const h=AtriumNavHost,F=AtriumSchFields,f=F.find(h.doc(),h.defs(),{id,key:"ref"}),c=h.canvas(),b=c.getBoundingClientRect();
    for(let r=0;r<=3;r+=.1)for(let a=0;a<16;a++){const p=[f.at[0]+r*Math.cos(a*Math.PI/8),f.at[1]+r*Math.sin(a*Math.PI/8)],t=F.pick(h.view(),h.doc(),h.defs(),p);
      if(t?.item?.id===id && t.key==="ref"){const [sx,sy]=h.view().worldToScreen(p);return [sx+b.left,sy+b.top];}}
    return null;},first);
  await late({doc:sheetId,ids:[],label:"a designator's X",field:'#inspector input[aria-label="X (from part)"]',
    prepare:async()=>{const at=await designatorAt();assert.ok(at,"the designator is on screen");await page.mouse.click(...at);},
    text:async input=>String(Number(await input.inputValue())+2),
    value:read(sheetId,first,'AtriumSchFields.find(h.project().documents.find(d=>d.items.includes(it)),h.defs(),{id:it.id,key:"ref"}).at')});
  // Board text height (pcb-text-inspector) and a part's 3D height (part-inspector).
  await page.evaluate(id=>{const h=AtriumNavHost;h.selectDocument(id);
    h.edit(()=>h.doc().items.push({id:"late-text",kind:"label",text:"T",x:2,y:2,layer:"Silk",size:1}),"Place text");},boardId);
  await late({doc:boardId,ids:["late-text"],label:"a board text height",field:'#inspector input[aria-label^="Text height ("]',text:"2",
    value:read(boardId,"late-text","it.size")});
  const boardParts=await page.evaluate(id=>AtriumNavHost.project().documents.find(d=>d.id===id).items.filter(i=>i.kind==="part").map(i=>i.id),boardId);
  const body=page.locator("#inspector details").filter({has:page.locator("summary",{hasText:"3D body"})});
  await late({doc:boardId,ids:[boardParts[0]],label:"a part's 3D height",field:'#inspector input[aria-label^="3D height ("]',text:"3",
    prepare:async()=>{if(await body.count() && !await body.first().evaluate(d=>d.open))await body.first().locator("summary").click();},
    value:read(boardId,boardParts[0],"it.height")});
  // Locked parts: the late Rotation asks about them, and Unlock acts on the board, then rotates them.
  const rotated=boardParts.slice(0,2),parts=()=>page.evaluate(([d,ids])=>ids.map(id=>{const i=AtriumNavHost.project().documents.find(x=>x.id===d).items.find(x=>x.id===id);
    return [i.angle||0,!!i.locked];}),[boardId,rotated]);
  await page.evaluate(([d,ids])=>{const h=AtriumNavHost;h.selectDocument(d);h.edit(()=>{for(const i of h.doc().items)if(ids.includes(i.id))i.locked=true;},"Lock");},[boardId,rotated]);
  const locked=await parts(),angle=[90,180,270,45].find(a=>locked.every(([was])=>was!==a));
  await page.evaluate(([d,ids])=>{AtriumNavHost.selectDocument(d);AtriumNavHost.select(ids);},[boardId,rotated]);
  await page.locator('#inspector input[aria-label^="Rotation"]').first().fill(String(angle));
  await leaveTo(sheetId);
  const lockDialog=page.locator("dialog.pcb-edit-lock[open]");await lockDialog.waitFor();
  await lockDialog.getByRole("button",{name:"Unlock all in selection"}).click();
  await page.waitForFunction(([d,ids,a])=>ids.every(id=>{const i=AtriumNavHost.project().documents.find(x=>x.id===d).items.find(x=>x.id===id);return !i.locked && i.angle===a;}),
    [boardId,rotated,angle],{timeout:5000}).catch(async()=>assert.fail("Unlock all in selection, asked after the schematic opened: "+JSON.stringify(await parts())));
  assert.equal(await lockDialog.count(),0,"the lock question does not come back");
  await undoOn(boardId);assert.deepEqual(await parts(),locked.map(([a])=>[a,false]),"one Undo reverts the rotation");
  await undoOn(boardId);assert.deepEqual(await parts(),locked,"the next Undo locks them again");
  await noMissedHints(page);
  assert.deepEqual(pageErrors,[]);
  await page.close();
  console.log("PASS lengths left by choosing another object or document land on their own object as one Undo step: part X, wire vertex, text frame, parameter, designator, board text, 3D height, locked rotation");
}
async function run() {
  const browser=await chromium.launch({channel:"chrome",headless:true});
  const themes=process.env.WAFFLE_NUMERIC_THEME?[process.env.WAFFLE_NUMERIC_THEME]:["light","dark"];
  try {
    await heldBeforeNumericFields(browser);
    await partLeftBySelection(browser);
    for(const theme of themes) {
      const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:"reduce",colorScheme:theme});
      page.setDefaultTimeout(8000);
      const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
      await page.clock.install();
      await verifyUndo(page);
      await page.goto(appURL);
      assert.equal(await page.evaluate(()=>!!globalThis.AtriumNumericFields || !!globalThis.AtriumCalculationCore),false);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.waitForFunction(()=>!!globalThis.AtriumNavHost?.doc());
      await page.evaluate(async theme=>{
        await AtriumLazy.need(["AtriumUndoStore","AtriumTheme","AtriumConnectionPreview","AtriumInsightsUI"]);AtriumTheme.setPreset(theme);
        AtriumPref.set("labs.notebook",true);
        const resistor={id:"res",name:"Resistor",category:"Resistors",prefix:"R",symbol:{pins:[],shapes:[]}};
        const project=Atrium.project("Numeric fields",[resistor]),sheet=project.documents[0];sheet.id="s";sheet.grid=1;
        sheet.items=[{id:"r5",kind:"part",def:"res",ref:"R5",value:"10k",x:2,y:3},
          {id:"r7",kind:"part",def:"res",ref:"R7",value:"1k",x:10,y:10}];
        await AtriumNavHost.replaceProject(project,{force:true,dirty:false});AtriumNavHost.selectDocument("s");AtriumNavHost.select(["r7"]);
      },theme);
      const x=page.locator('#inspector input[aria-label^="X ("]').first(),source=page.getByRole("textbox",{name:"Comment",exact:true});
      await x.waitFor();
      const snap=()=>page.evaluate(()=>({h:AtriumNavHost.undoSteps().history.length,f:AtriumNavHost.undoSteps().future.length,x:AtriumNavHost.doc().items.find(i=>i.id==="r7")?.x,active:document.activeElement?.outerHTML.slice(0,95)}));
      assert.equal(await page.evaluate(()=>AtriumPref.get("butter.numericFields") === true),false);
      await x.focus();
      await page.waitForFunction(()=>!!globalThis.AtriumNumericFields);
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
      await x.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      assert.equal(await page.locator(".numeric-field-preview,.numeric-field-chip").count(),0);
      assert.equal(await page.locator('link[href$="/numeric-fields.css"]').count(),0);
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===10);
      assert.equal(await page.evaluate(()=>!!AtriumKeymap.command("butter.numericFields.evaluate")),false);
      const broker=await page.evaluate(async()=>{
        await AtriumLazy.need("AtriumPrefs");
        AtriumPrefs.set("butter.numericFields",true);
        await AtriumLazy.need("AtriumButterEditor");
        const target={scope:"item",documentId:"s",itemId:"r7",path:["x"]};
        const commands=["evaluate","inspect","set","clear"].map(id=>!!AtriumKeymap.command("butter.numericFields."+id));
        const measured=await AtriumButter.run("butter.numericFields.evaluate", {source:"10mil + 0.1mm",target});
        const macro=await AtriumButter.run("butter.numericFields.set", {source:"0.425 mm",target},{source:"macro",mode:"plan"});
        const before=AtriumNavHost.doc().items.find(i=>i.id==="r7").x;
        const applied=await AtriumButterEditor.apply("butter.numericFields.set",{source:"0.425 mm",target});
        return {commands,measured:measured.result.value,plan:macro.changes,applied:applied.changes,before};
      });
      assert.deepEqual(broker,{commands:[true,true,true,true],measured:.354,plan:1,applied:1,before:10});
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.425);
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===10);
      const before=await snap();
      await x.fill("10mil + 0.1mm");
      await page.waitForFunction(()=>document.querySelector("#inspector .numeric-field-preview")?.textContent.includes("0.354"));
      assert.equal(await x.inputValue(),"10mil + 0.1mm");
      await x.press("Enter");
      const item=(k,id="r7")=>page.evaluate(([id,k])=>AtriumNavHost.doc().items.find(i=>i.id===id)[k],[id,k]);
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      assert.equal((await snap()).h,before.h+1);
      await page.evaluate(()=>AtriumNavHost.act("undo"));await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===10);
      await page.evaluate(()=>AtriumNavHost.act("redo"));await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.354);
      await x.fill("=1 V");await x.press("Enter");
      await page.waitForFunction(()=>document.querySelector('#inspector input[aria-label^="X ("]')?.getAttribute("aria-invalid")==="true");
      assert.equal(await x.getAttribute("data-error-start"),"1");assert.equal(await item("x"),.354);
      await x.press("Escape");
      await page.evaluate(async()=>{
        const h=AtriumNavHost,r=h.doc().items.find(i=>i.id==="r5");
        h.select([]);
        const target={scope:"item",documentId:"s",itemId:"r7",path:["value"]};
        const applied=await AtriumButterEditor.apply("butter.numericFields.set",{source:"= R5.Value",target});
        if(!applied.result.ok)throw Error(applied.result.diagnostic.message);
        h.edit(()=>{r.value="22k";},"Edit source without selecting target",[r]);
      });
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="22000");
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="10000");
      await page.evaluate(()=>{AtriumNavHost.act("undo");AtriumNavHost.select(["r7"]);});
      await source.fill("10k ±1%");await source.press("Tab");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="10k ±1%");
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await source.fill("47 kΩ");await source.press("Tab");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="47 kΩ");
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="1k");
      await source.fill("= R5.Value");await source.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.project().numericExpressions?.length===1);
      assert.equal(await item("value"),"10000");
      await page.getByRole("button",{name:/Edit live expression/}).waitFor();
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="1k");assert.equal(await page.evaluate(()=>AtriumNavHost.project().numericExpressions?.length || 0),0);
      await page.evaluate(()=>AtriumNavHost.act("redo"));
      await page.waitForFunction(()=>AtriumNavHost.project().numericExpressions?.length===1);
      await page.evaluate(()=>{const h=AtriumNavHost,r=h.doc().items.find(i=>i.id==="r5");h.edit(()=>{r.ref="R8";r.value="22k";},"Change source",[r]);});
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="22000");
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").value==="10000");
      assert.equal(await item("ref","r5"),"R5");
      const idle=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      await idle();const scans=await page.evaluate(()=>AtriumNumericFields.stats(AtriumNavHost).evaluations);
      await page.evaluate(()=>{const h=AtriumNavHost,i=h.doc().items.find(r=>r.id==="r7");h.edit(()=>{i.x=3;},"Unrelated position",[i]);});
      await idle();assert.equal(await page.evaluate(()=>AtriumNumericFields.stats(AtriumNavHost).evaluations),scans);
      await page.evaluate(()=>{const h=AtriumNavHost,d=h.doc(),i=d.items.find(r=>r.id==="r5");
        h.edit(()=>{d.items.splice(d.items.indexOf(i),1,{...i,id:"other-r5",value:"99k"});},"Replace reference");});
      await page.waitForFunction(()=>{const h=AtriumNavHost,e=h.project().numericExpressions?.[0];return e && AtriumNumericFields.issue(h.project(),e.target)?.code==="missing";});
      assert.equal(await item("value"),"10000");
      assert.ok(await page.locator("#inspector .numeric-field-preview.is-error").count());
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>{const h=AtriumNavHost,e=h.project().numericExpressions?.[0];return e && !AtriumNumericFields.issue(h.project(),e.target);});
      await page.evaluate(async()=>{await AtriumLazy.need("AtriumKeymapPresets");await AtriumLazy.need("AtriumCommandBar");AtriumCommandBar.show();});
      const command=page.getByRole("textbox",{name:"Command",exact:true});
      await command.fill("x 10mil + 0.1mm, 2 mm");await command.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".cmdbar-note")?.textContent.includes("0.354 mm, 2 mm"));
      await command.fill("ix 1 V");await command.press("Enter");
      await page.waitForFunction(()=>document.querySelector(".cmdbar-input")?.getAttribute("aria-invalid")==="true");
      assert.equal(await command.inputValue(),"ix 1 V");
      await command.press("Escape");
      assert.equal(await page.evaluate(()=>!!globalThis.AtriumDesignQuery),false);
      await x.fill("count(part) * 0.1 mm");await x.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.2);
      assert.equal(await page.evaluate(()=>!!globalThis.AtriumDesignQuery),true);
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      const cycle=await page.evaluate(async()=>{
        const h=AtriumNavHost,project=h.project(),r7=h.doc().items.find(i=>i.id==="r7");
        const target={scope:"item",documentId:"s",itemId:"r7",path:["value"]};
        const before=r7.value,entries=project.numericExpressions.length;
        const applied=await AtriumButterEditor.apply("butter.numericFields.set",{source:"=count(part where value < 5 kΩ) * 10 kΩ + 1 kΩ",target});
        return {code:applied.result.diagnostic?.code,unchanged:r7.value===before && project.numericExpressions.length===entries};
      });
      assert.deepEqual(cycle,{code:"cycle",unchanged:true});
      const indirect=await page.evaluate(async()=>{
        const target={scope:"item",documentId:"s",itemId:"r5",path:["value"]};
        const applied=await AtriumButterEditor.apply("butter.numericFields.set",{
          source:'=count(part where designator = "R7" and value < 5 kΩ) * 10 kΩ + 1 kΩ',target});
        return applied.result.diagnostic?.code;
      });
      assert.equal(indirect,"cycle");
      await x.fill("=count(part where value < 5 kΩ) * 0.1 mm");await x.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===0);
      await page.evaluate(()=>{const h=AtriumNavHost,r=h.doc().items.find(i=>i.id==="r5");h.edit(()=>{r.value="2k";},"Move source below threshold",[r]);});
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===.2);
      await idle();const stabilized=await page.evaluate(()=>AtriumNumericFields.stats(AtriumNavHost).evaluations);
      await page.clock.runFor(650);
      assert.equal(await page.evaluate(()=>AtriumNumericFields.stats(AtriumNavHost).evaluations),stabilized);
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="r7").x===0);
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      const oldGrid=await page.evaluate(()=>AtriumNavHost.doc().grid);
      await page.evaluate(()=>AtriumNavHost.executeKey("grid-custom"));
      const grid=page.getByRole("dialog",{name:"Schematic snap grid"});
      await grid.getByLabel(/Custom grid spacing/).fill("=2mil + 0.1mm");
      await grid.getByRole("button",{name:"Apply"}).click();
      await page.waitForFunction(()=>AtriumNavHost.doc().grid===.1508);
      assert.equal(await page.evaluate(()=>AtriumNavHost.project().numericExpressions.find(e=>e.target.path[0]==="grid")?.source),"2mil + 0.1mm");
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(grid=>AtriumNavHost.doc().grid===grid,oldGrid);
      const calcId=await page.evaluate(async()=>{
        await AtriumLazy.need(["AtriumSheetWidgetEditor","AtriumCalc"]);
        const h=AtriumNavHost,i=AtriumSheetWidgets.make("calculator",[15,25],{calculator:"voltage_divider"});
        h.edit(()=>h.doc().items.push(i),"Place calculator");AtriumSheetWidgetEditor.open(i.id,h);return i.id;
      });
      const widget=page.locator(".sw-editor"),volts=widget.getByLabel("Input voltage (V)");
      await volts.focus();await volts.fill("500 mV + 1 V");
      await widget.getByRole("status").filter({hasText:"1.5 V"}).first().waitFor();
      await volts.press("Enter");
      await page.waitForFunction(id=>AtriumNavHost.doc().items.find(i=>i.id===id)?.widget.state.vin===1.5,calcId);
      await widget.getByRole("button",{name:"Done"}).click();
      // A part's X left by opening the board in the Projects tree moves that part on its own sheet.
      await page.evaluate(()=>{AtriumNavHost.selectDocument("s");AtriumNavHost.select(["r7"]);});
      const sheetParts=()=>page.evaluate(()=>Object.fromEntries(AtriumNavHost.project().documents.find(d=>d.id==="s").items
        .filter(i=>i.kind==="part").map(i=>[i.id,[i.x,i.y]])));
      const beforeParts=await sheetParts();
      await x.fill(String(beforeParts.r7[0]+2));
      const boardName=await page.evaluate(()=>AtriumNavHost.project().documents.find(d=>d.kind==="pcb").name);
      await page.locator("#documents [role=treeitem]").filter({hasText:boardName}).first().click();
      await page.waitForFunction(()=>AtriumNavHost.doc().kind==="pcb");
      await page.evaluate(()=>AtriumLazy.finishNumericEdits());await page.clock.runFor(100);
      assert.deepEqual(await sheetParts(),{...beforeParts,r7:[beforeParts.r7[0]+2,beforeParts.r7[1]]},
        "a part's X left through the Projects tree lands on that part");
      assert.deepEqual(pageErrors,[]);
      await page.evaluate(async()=>{
        const h=AtriumNavHost;await AtriumLazy.need(["AtriumProjectRules","AtriumRules"]);
        const board=h.project().documents.find(d=>d.kind==="pcb");h.selectDocument(board.id);h.act("rules");
      });
      const rules=page.getByRole("dialog",{name:"Rules and Constraints Editor"});
      await rules.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
      const gap=rules.getByLabel(/^Minimum clearance \(/);
      // Choosing another rule while a length evaluates keeps the length in the rule it was typed for.
      await gap.fill("0.777 mm");await rules.locator('[data-key^="rule:"]').filter({hasNotText:/^Clearance$/}).first().click();
      await page.evaluate(()=>AtriumLazy.finishNumericEdits());
      await rules.locator('[data-key^="rule:"]').filter({hasText:/^Clearance$/}).first().click();
      assert.equal(await gap.inputValue(),"0.777","a length left by choosing another rule was dropped");
      await gap.fill("=10mil + 0.1mm");await rules.getByRole("button",{name:"OK",exact:true}).click();
      await page.waitForFunction(()=>AtriumNavHost.project().numericExpressions?.some(e=>e.target.scope==="rule"));
      assert.ok(await page.evaluate(()=>AtriumNavHost.project().rules.list.some(r=>r.type==="clearance" && r.gap===.354)));
      await page.evaluate(()=>AtriumNavHost.act("undo"));
      await page.waitForFunction(()=>!AtriumNavHost.project().numericExpressions?.some(e=>e.target.scope==="rule"));
      await page.evaluate(()=>{
        const h=AtriumNavHost;
        h.edit(()=>h.doc().items.push({kind:"pad",id:"field-pad",x:5,y:5,w:1,h:1,shape:"round",layer:"Top"}),"Place pad");
        h.select(["field-pad"]);
      });
      const padWidth=page.getByRole("textbox",{name:/^X size/}),padHole=page.getByRole("textbox",{name:/^Hole/});
      await padWidth.fill("=2*h");await padWidth.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      assert.ok(await page.evaluate(()=>AtriumNavHost.project().numericExpressions.some(e=>e.target.itemId==="field-pad" && e.target.path[0]==="w")));
      await padHole.fill("=3 mm");await padHole.press("Enter");
      await page.waitForFunction(()=>{const pad=AtriumNavHost.doc().items.find(i=>i.id==="field-pad");return pad.drill===1 && pad.layer==="Multi";});
      await padHole.focus();await padHole.fill("0 mm");await padHole.press("Enter");
      await page.waitForFunction(()=>{const pad=AtriumNavHost.doc().items.find(i=>i.id==="field-pad");return pad.drill===undefined && pad.layer==="Top";});
      // A module that arrives in the background (here rich PCB text, which the board requests on first
      // draw) does not rebuild Properties under a draft: the field, its text and its caret stay until focus leaves.
      await padWidth.focus();await padWidth.fill("3 mm");
      const draft=await padWidth.evaluate(input=>{window.draftField=input;AtriumNavHost.moduleLoaded("AtriumPCBTextRich");
        return {same:document.activeElement===input && input.isConnected,value:input.value,caret:input.selectionStart};});
      assert.deepEqual(draft,{same:true,value:"3 mm",caret:4},"a background module load keeps the field being typed in");
      await padWidth.press("Escape");
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>!window.draftField.isConnected); // the held rebuild runs once focus leaves Properties
      assert.equal(await page.evaluate(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w),2,"Escape discarded the draft");
      // A length typed under a held rebuild commits when focus leaves at once, before the calculation answers:
      // the held rebuild waits for that commit instead of replacing the field under it.
      await padWidth.focus();await padWidth.fill("3 mm");
      await padWidth.evaluate(()=>AtriumNavHost.moduleLoaded("AtriumPCBTextRich"));
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w===3,null,{timeout:5000})
        .catch(()=>assert.fail("a length committed on blur under a held rebuild was dropped"));
      await padWidth.focus();await padWidth.fill("2 mm");await padWidth.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      // A held rebuild leaves Properties dirty. A resize that catches up a dirty panel waits for the draft too.
      await padWidth.focus();await padWidth.fill("3 mm");
      await padWidth.evaluate(input=>{window.draftField=input;AtriumNavHost.moduleLoaded("AtriumPCBTextRich");});
      const inspectorHeight=await page.evaluate(()=>document.getElementById("inspector").getBoundingClientRect().height);
      await page.setViewportSize({width:1200,height:800});
      await page.waitForFunction(h=>document.getElementById("inspector").getBoundingClientRect().height!==h,inspectorHeight);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,0)))));
      assert.deepEqual(await page.evaluate(()=>({same:document.activeElement===window.draftField && window.draftField.isConnected,
        value:window.draftField.value,w:AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w})),{same:true,value:"3 mm",w:2},
        "a resize keeps a held draft focused and uncommitted");
      await page.setViewportSize({width:1280,height:850});
      // A board appearance change (colours, layer sets) is a background rebuild too.
      assert.equal(await page.evaluate(()=>{dispatchEvent(new Event("atrium-pcb-appearance"));
        return document.activeElement===window.draftField && window.draftField.isConnected;}),true,"an appearance change keeps a held draft");
      await padWidth.press("Escape");await page.locator("#canvas").focus();
      await page.waitForFunction(()=>!window.draftField.isConnected);
      // A rejected length under a held rebuild keeps its text and its error, so it can be corrected.
      await padWidth.focus();await padWidth.fill("3 V");
      await padWidth.evaluate(input=>{window.draftField=input;AtriumNavHost.moduleLoaded("AtriumPCBTextRich");});
      await page.locator("#canvas").focus();
      await page.waitForFunction(()=>window.draftField.getAttribute("aria-invalid")==="true");
      await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
      assert.deepEqual(await page.evaluate(()=>({connected:window.draftField.isConnected,value:window.draftField.value,
        error:!!document.querySelector("#inspector .numeric-field-preview.is-error:not([hidden])"),
        w:AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w})),{connected:true,value:"3 V",error:true,w:2},
        "a rejected length under a held rebuild keeps its text and its error");
      await padWidth.focus();await padWidth.fill("3 mm");await page.locator("#canvas").focus();
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w===3 && !window.draftField.isConnected);
      await padWidth.focus();await padWidth.fill("2 mm");await padWidth.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="field-pad").w===2);
      await page.evaluate(()=>{
        const h=AtriumNavHost;
        h.edit(()=>{
          h.doc().items.push({kind:"track",id:"width-a",layer:"Top",width:.2,points:[[4,10],[5,10]]},
            {kind:"track",id:"width-b",layer:"Top",width:.3,points:[[9,10],[10,10]]});
        },"Place tracks");
        h.select(["width-a","width-b"]);
      });
      const shared=page.getByRole("textbox",{name:"Width",exact:true});
      await shared.fill("10mil + 0.1mm");await shared.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.filter(i=>i.id.startsWith("width-")).every(i=>i.width===.354));
      await page.evaluate(async()=>{await AtriumLazy.need("AtriumGuides");AtriumNavHost.act("make-row");});
      const pitch=page.getByRole("textbox",{name:"Row pitch",exact:true});
      await pitch.fill("1 mm + 1 mm");await pitch.press("Enter");
      await page.waitForFunction(()=>AtriumNavHost.doc().items.find(i=>i.id==="width-b").points[0][0]===6);
      const manifest={id:"test.numeric-form",name:"Numeric form fixture",publisher:"Fixture",version:"1.0.0",apiVersion:1,main:"main.js",
        description:"A deterministic numeric form.",activationEvents:["onCommand:numbers.open"],permissions:["ui:panel","ui:command"],
        contributes:{commands:[{command:"numbers.open",title:"Open numeric form"},{command:"numbers.accept",title:"Accept numeric form"}],
          panels:[{id:"numericForm",title:"Numeric form fixture",location:"dialog"}]}};
      const main=`exports.activate=api=>{
        api.commands.register("numbers.open",async()=>{await api.ui.showPanel("numericForm");return api.ui.setPanel("numericForm",[{type:"form",
          fields:[{key:"supply",label:"Fixture voltage",type:"number",unit:"V",value:2,required:true}],submit:{label:"Evaluate numeric form",command:"numbers.accept"}}]);});
        api.commands.register("numbers.accept",values=>api.ui.setPanel("numericForm",[{type:"text",text:"Received "+typeof values.supply+" "+values.supply}]));
      };`;
      await page.evaluate(async()=>{await AtriumLazy.need("AtriumExtensions");});
      const install=page.evaluate(files=>AtriumExtensions.install(files).then(r=>r.id),{"waffle-extension.json":JSON.stringify(manifest),"main.js":main});
      await page.getByRole("button",{name:"Install",exact:true}).click();await install;
      await page.evaluate(()=>AtriumExtensions.execute("numbers.open"));
      const ext=page.getByLabel("Fixture voltage");await ext.focus();await ext.fill("R5.Value");
      await page.getByRole("button",{name:"Evaluate numeric form"}).click();
      await page.waitForFunction(()=>document.querySelector(".ext-form input")?.getAttribute("aria-invalid")==="true");
      assert.match(await page.locator(".ext-form").innerText(),/cannot read design fields/);
      await ext.fill("500 mV + 1 V");await page.getByRole("button",{name:"Evaluate numeric form"}).click();
      try{await page.getByText("Received number 1.5",{exact:true}).waitFor();}catch(e){
        console.error(await page.locator(".ext-form").count()?await page.locator(".ext-form").innerText():"submitted",
          await page.evaluate(()=>[AtriumExtensions._panel("test.numeric-form","numericForm"),AtriumExtensions.logs("test.numeric-form"),
            [...document.querySelectorAll(".ext-form input")].map(i=>[i.value,i.type,i.validationMessage])]),pageErrors);throw e;}
      assert.deepEqual(pageErrors,[]);
      await page.close();
      console.log("PASS "+theme+" numeric Properties, inline previews/errors, Undo/Redo, binding updates and cycles, geometry and placement dialogs, rules, widgets and extension forms");
    }
  } finally {await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
