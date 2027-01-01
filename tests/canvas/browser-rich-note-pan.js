"use strict";
const assert=require("node:assert/strict"),path=require("node:path"),fs=require("node:fs/promises"),{pathToFileURL}=require("node:url"),{chromium}=require("../support/playwright.cjs"),{startTrace}=require("../../scripts/ci/interaction_trace.cjs");
function stats(list){const s=list.slice().sort((a,b)=>a-b),v=q=>Number(s[Math.min(s.length-1,Math.floor(s.length*q))].toFixed(3));return {n:s.length,p50:v(.5),p95:v(.95),max:v(1),over16:s.filter(n=>n>16).length};}
// One pass in an editor of its own; the time limits are judged below.
async function pass(){
  const browser=await chromium.launch(process.env.CHROME?{executablePath:process.env.CHROME}:{channel:"chrome"});
  const page=await browser.newPage({viewport:{width:1440,height:900},reducedMotion:"reduce"});
  try {
    await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();await page.locator("#doc-name").filter({hasText:"Sensor board"}).waitFor();
    await page.evaluate(async()=>{
      const H=WaffleNavHost,A=Waffle,P=A.project("Notebook pan",[]),d=P.documents[0];
      await WaffleLazy.need("WafflePrefs");WafflePrefs.set("checks.liveErc",false);
      d.id="bench";P.documents=[d];P.parameters={Owner:"Analog team",Gain:"4k7",Temperature:"23 °C"};const size=2.2;
      for(let n=0;n<500;n++) {
        const key=n?"owner":"gain";
        d.items.push({id:"n"+n,kind:"textframe",x:(n%25)*65,y:Math.floor(n/25)*24,w:63,h:22,size,border:false,text:"Bench "+n,richText:{font:["sans","serif","mono","hand"][n%4],blocks:[
          {style:"h2",runs:[{type:"text",text:"Measurement "+n}]},{style:"paragraph",runs:[{type:"text",text:"Probe at "},{type:"field",expression:"project."+key,binding:{scope:"project",field:key}},{type:"text",text:" before enabling output.",italic:true}]},
          {style:"check",checked:n%3===0,runs:[{type:"text",text:"Record DC offset",bold:true}]}]}});
      }
      await H.replaceProject(P,{force:true,dirty:false});H.selectDocument(d.id);await WaffleLazy.need("WaffleRichText");await WaffleRichText.ready();
      for(const item of d.items)WaffleRichText.layout(P,d,item);
      window.benchNotes={n:d.items.length,initial:{...WaffleRichText.stats}};
      H.edit(()=>{P.parameters.Gain="8k2";},"Change amplifier gain",[]);
      for(const item of d.items)WaffleRichText.layout(P,d,item);
      benchNotes.edited={...WaffleRichText.stats};
    });
    await page.waitForFunction(() => !!globalThis.benchNotes?.edited && !globalThis.WaffleMotion?.active());
    const setup=await page.evaluate(async()=>{
      const h=WaffleNavHost;h.view().restoreCamera({cx:635,cy:226,scale:2.6,referenceScale:1.5});h.redraw();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const b=h.canvas().getBoundingClientRect();
      return {cx:b.left+b.width/2,cy:b.top+b.height/2,revision:h.revision(),camera:h.view().camera(),bench:benchNotes};
    });
    assert.equal(setup.bench.edited.paragraphs-setup.bench.initial.paragraphs,1,"only the changed field's paragraph relays out");
    await page.mouse.move(setup.cx,setup.cy);await page.mouse.down({button:"middle"});
    const stop=await startTrace(await page.context().newCDPSession(page),["toplevel","blink.user_timing","devtools.timeline"]);
    await page.evaluate(()=>{window.frames=[];window.recording=true;performance.mark("notes-start");requestAnimationFrame(function loop(t){if(recording){frames.push(t);performance.mark("notes-frame");requestAnimationFrame(loop);}});});
    for(let i=0;i<140;i++) {await page.mouse.move(setup.cx+150*Math.sin(i/16),setup.cy+75*Math.cos(i/19));await page.waitForTimeout(11);}
    await page.mouse.up({button:"middle"});
    const out=await page.evaluate(()=>{window.recording=false;performance.mark("notes-end");return {frames:window.frames,stats:{...WaffleRichText.stats},cam:WaffleNavHost.view().camera()};});
    assert.notEqual(out.cam.cx,setup.camera.cx,"trusted middle-button drag pans the live editor");
    const t=await stop(),start=t.find(x=>x.name==="notes-start"),end=t.find(x=>x.name==="notes-end"),main=t.filter(e=>e.pid===start.pid&&e.tid===start.tid&&e.ts<=end.ts&&e.ts+(e.dur||0)>=start.ts);
    const marks=main.filter(e=>e.name==="notes-frame").sort((a,b)=>a.ts-b.ts),tasks=main.filter(e=>e.ph==="X"&&["RunTask","ThreadControllerImpl::RunTask"].includes(e.name)&&e.dur>0),wall=[],cpu=[];
    for(let i=1;i<marks.length;i++){const a=marks[i-1].ts,b=marks[i].ts;
      wall.push(tasks.reduce((sum,t)=>sum+Math.max(0,Math.min(b,t.ts+t.dur)-Math.max(a,t.ts)),0)/1000);
      cpu.push((marks[i].tts-marks[i-1].tts)/1000);}
    const dispatch=main.filter(e=>e.name==="EventDispatch"&&e.args?.data?.type==="pointermove");
    const report={chromium:browser.version(),owners:500,paragraphs:1500,editedParagraphLayouts:setup.bench.edited.paragraphs-setup.bench.initial.paragraphs,
      panParagraphLayouts:out.stats.paragraphs-setup.bench.edited.paragraphs,rendererCPUPerFrameMs:stats(cpu),rendererTaskWallPerFrameMs:stats(wall),pointerDispatchMs:stats(dispatch.map(e=>e.dur/1000)),
      headlessRefreshMs:stats(out.frames.slice(1).map((n,i)=>n-out.frames[i]))};
    console.log(JSON.stringify(report,null,2));if(process.env.NOTEBOOK_PERF_JSON)await fs.writeFile(process.env.NOTEBOOK_PERF_JSON,JSON.stringify(report,null,2)+"\n");
    assert.ok(cpu.length>75&&dispatch.length>80);assert.equal(report.panParagraphLayouts,0);
    return Math.max(report.rendererCPUPerFrameMs.max,report.rendererTaskWallPerFrameMs.max);
  } finally {await browser.close();}
}
(async()=>{
  // A busy machine can stop one of the 140 frames. Slow code is as slow in a second editor, which starts as cold.
  const first=await pass();if(first<=16)return;
  const second=await pass();assert.ok(second<=16,`a frame took ${first} ms, and ${second} ms in a second editor (limit 16 ms)`);
  console.log(`timing retry passed after a frame of ${first} ms`);
})().catch(e=>{console.error(e);process.exitCode=1;});
