"use strict";
const assert=require("node:assert/strict");
const {chromium}=require("../support/playwright.cjs"),{relay,editor}=require("../project/collab-pair-browser.cjs");
async function wire(page,port) {
  const state={held:false,waiting:[]};
  await page.routeWebSocket("ws://127.0.0.1:"+port+"/**",socket=>{
    const remote=socket.connectToServer();
    socket.onMessage(frame=>{if(state.held)state.waiting.push(()=>remote.send(frame));else remote.send(frame);});
  });
  state.release=()=>{state.held=false;for(const send of state.waiting.splice(0))send();};return state;
}
async function row(page,index) {
  await page.waitForFunction(n=>WaffleNavHost.project().documents.some(d=>d.kind==="schematic" && d.items.filter(i=>i.widget?.type==="todo").length>n),index,{timeout:14000}).catch(async e=>{throw Error("Missing review rows. "+JSON.stringify(await page.evaluate(()=>({project:WaffleNavHost.project().name,engine:WaffleCollabLive.session()?.r?.project?.()?.name,status:WaffleCollabLive.session()?.status,records:Object.values(WaffleNavHost.project().review?.records||{}).length,docs:WaffleNavHost.project().documents.map(d=>[d.kind,d.items.map(i=>i.widget?.type).filter(Boolean)])})))+" "+e.message);});
  await page.evaluate(async n=>{
    const h=WaffleNavHost,d=h.project().documents.find(v=>v.kind==="schematic");
    await WaffleLazy.need("WaffleReviewNotes");h.selectDocument(d.id);
    h.select([d.items.filter(i=>i.widget?.type==="todo")[n].id]);WaffleReviewNotes.open();
  },index);
  return page.locator("#review-notes-panel");
}
async function waitFor(page,expected) {
  await page.waitForFunction(expected=>{
    const h=WaffleNavHost,d=h.project().documents.find(x=>x.kind==="schematic"),r=globalThis.WaffleReviewComments;
    if(!r || !d)return false;
    const states=d.items.filter(i=>i.widget?.type==="todo").map(i=>r.thread(h.project(),i.widget.state.rows[0].threadId)?.status||"missing");
    return JSON.stringify(states)===JSON.stringify(expected);
  },expected,{timeout:16000});
}
async function main(){
  const {p,port}=await relay(),url="ws://127.0.0.1:"+port;
  const browser=await chromium.launch({channel:"chrome",headless:true});
  try{
    // Wire before loading so the route also catches any WebSocket the app opens during startup. A route
    // added after loading would still catch the sockets the session opens later.
    const options={setup:page=>wire(page,port)};
    const alice=await editor(browser,port,"Ada",url,options),bob=await editor(browser,port,"Ben",url,options),A=alice.page,B=bob.page;
    await Promise.all([A,B].map(page=>page.evaluate(()=>{globalThis.RTCPeerConnection=undefined;})));
    const [wa,wb]=[alice.setup,bob.setup];
    await A.evaluate(async()=>{
      const h=WaffleNavHost,p=Waffle.project("Collaborative review"),d=Waffle.sheet("schematic","Review sheet");p.documents=[d];
      await h.replaceProject(p,{force:true,copy:true,dirty:false});await WaffleLazy.need("WaffleReviewNotes");
      WaffleReviewNotes.place("reviewChecklist",[32,28],"Inspect return path");WaffleReviewNotes.place("reviewChecklist",[75,28],"Check sensor rail");WaffleReviewNotes.close();
    });
    if(process.env.NOTES_DEBUG)console.log("host data",await A.evaluate(()=>({name:WaffleNavHost.project().name,records:Object.keys(WaffleNavHost.project().review?.records||{}),items:WaffleNavHost.doc().items.map(i=>[i.kind,i.widget?.type])})));
    const invite=await A.evaluate(u=>WaffleCollabLive.start(u),url);
    await B.evaluate(v=>WaffleCollabLive.join(v),invite.text);
    await B.waitForFunction(()=>WaffleCollabLive.session()?.r);await row(B,1);await waitFor(B,["open","open"]);
    await A.waitForFunction(()=>WaffleCollabLive.peers().length>0);
    const first=await row(A,0),second=await row(B,1);
    wa.held=wb.held=true;
    await Promise.all([first.getByRole("checkbox",{name:"Inspect return path"}).check(),second.getByRole("checkbox",{name:"Check sensor rail"}).check()]);
    await Promise.all([A,B].map(x=>x.evaluate(()=>WaffleCollabLive.flush())));
    await waitFor(A,["resolved","open"]);await waitFor(B,["open","resolved"]);
    await new Promise(r=>setTimeout(r,160));assert(wa.waiting.length&&wb.waiting.length,"both browsers have independently encrypted outgoing packets");
    wa.release();wb.release();await Promise.all([A,B].map(x=>waitFor(x,["resolved","resolved"])));
    await A.evaluate(()=>WaffleNavHost.act("undo"));await Promise.all([A,B].map(x=>waitFor(x,["open","resolved"])));
    await A.evaluate(()=>WaffleNavHost.act("redo"));await Promise.all([A,B].map(x=>waitFor(x,["resolved","resolved"])));
    await (await row(A,0)).getByRole("button",{name:"Open in Comments",exact:true}).click();
    await A.locator(".rc-delete").click();await Promise.all([A,B].map(x=>waitFor(x,["missing","resolved"])));
    const bpanel=await row(B,1);await bpanel.getByRole("button",{name:"Open in Comments",exact:true}).click();
    await B.getByRole("textbox",{name:"Reply",exact:true}).fill("Verified against the drawing");
    await B.getByRole("button",{name:"Reply",exact:true}).click();
    await A.waitForFunction(()=>Object.values(WaffleNavHost.project().review.records).some(r=>r.type==="reply"));
    await A.evaluate(()=>WaffleNavHost.act("undo"));await Promise.all([A,B].map(x=>waitFor(x,["resolved","resolved"])));
    await B.evaluate(async()=>{WaffleCollabLive.leave();await WaffleNavHost.saveProject({as:true});WaffleNavHost.canvas().focus();});
    await B.evaluate(v=>WaffleCollabLive.join(v),invite.text);
    await B.waitForFunction(()=>WaffleCollabLive.session()?.r);await row(B,1);await waitFor(B,["resolved","resolved"]);
    const saved=x=>x.evaluate(()=>JSON.parse(JSON.stringify(WaffleNavHost.project().review)));
    assert.deepEqual(await saved(A),await saved(B));
    assert.equal(Object.values((await saved(B)).records).filter(r=>r.type==="reply").length,1);
    assert.deepEqual([...alice.errors,...bob.errors],[]);
    console.log("PASS two independent browser profiles over the local encrypted relay: simultaneous review resolutions, actor-only Undo/Redo, delete, independent reply, restore and reconnect.");
  } finally {await browser.close();p.kill();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
