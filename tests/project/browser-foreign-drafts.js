"use strict";
// The translator, format worker, closure verifier, and strict IndexedDB transactions are real.
// The host adapter controls Save outcomes independently of any host picker.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{pathToFileURL}=require("node:url");
const url=pathToFileURL(path.resolve(__dirname,"../../app/index.html")).href;
const source=fs.readFileSync(path.join(__dirname,"../fixtures/import/review/proto/p.kicad_pcb"),"utf8");
async function ready(page) {
  await page.goto(url);
  await page.waitForFunction(()=>!!globalThis.WaffleNavHost);
  await page.evaluate(async()=>{
    await WaffleLazy.need(["WaffleForeignDrafts", "WaffleImportReports"]);
    const h=globalThis.qaHost={revision:()=>h.rev,project:()=>h.model,importSession:()=>h.pending,
      isDirty:()=>h.dirty,info:()=>{},rev:0,dirty:true,saves:0,
      async saveProject(){h.saves++;if(h.saveResult){await WaffleForeignDrafts.retire(h.pending);h.pending=null;h.dirty=false;}return h.saveResult;},
      async restoreImportSession({pending,model,entries}){
        h.model=model;h.pending=pending;h.entries=entries;
        WaffleImportReports.installRetained(WaffleNavHost.fileSession(),entries);return true;
      }};
  });
}
module.exports=async function run(browser) {
  const context=await browser.newContext(), first=await context.newPage();
  try {
    await ready(first);
    assert.equal(await first.evaluate(()=>typeof globalThis.WaffleFolderCopperWorkerSource),"undefined");
    const begun=await first.evaluate(async text=>{
      const parser=await WaffleLazy.need("WaffleTranslatorClient"), data=new TextEncoder().encode(text);
      const parsed=await parser.import([{name:"Source.kicad_pcb",bytes:data}],{translator:"kicad"});
      await WaffleLazy.need("WafflePerformanceDiagnostics");
      const recording=WaffleDiagnostics.startPerformance();
      const ids=parsed.model.documents.map(d=>d.id), scopes=[], writes=[];
      const storage=WaffleFolderDrafts.storage, write=storage.write.bind(storage);
      storage.write=(...args)=>{writes.push((args[4] || []).filter(row=>row.id.endsWith("/source")).length);return write(...args);};
      for(const id of ["draft-alpha","draft-bravo"]) {
        const pending={id,kind:"foreign",sourceKey:"same-source",nativeKey:"opaque-binding",sourceLabel:"Source.kicad_pcb",state:"unsaved",name:"Same",translator:"kicad",formatLabel:"KiCad",grant:"never-store"};
        const entry={id,scopeId:id,adopted:true,names:["Source.kicad_pcb"],documents:ids,report:parsed.report,provenance:structuredClone(parsed.provenance)};
        // The import's exact values (translator-adapters.js settle) are one block: it stays with the import, never
        // travels to the conversion worker, and is in the draft's record byte for byte.
        const block=entry.provenance.exactValues, post=Worker.prototype.postMessage, shipped=[];
        Worker.prototype.postMessage=function(message,...rest){shipped.push(/"(?:precision|exactValues)":/.test(JSON.stringify(message) || ""));return post.call(this,message,...rest);};
        let stamp;
        const model={...parsed.model,name:"Same"};
        try {stamp=await WaffleForeignDrafts.begin({pending,model,entries:[entry]});}
        finally {Worker.prototype.postMessage=post;}
        // The record's only rows are the conversion's own: an arc's sweep, computed again from its rounded angles.
        if(!block || entry.provenance.exactValues!==block || !entry.residuals.every(r=>r.property.endsWith("/sweep")) || "precision" in entry.provenance || shipped.some(Boolean))
          throw Error("An import's exact values were not held once: "+JSON.stringify({block:block?.length,rows:entry.residuals.length,kept:"precision" in entry.provenance,shipped:shipped.filter(Boolean).length}));
        scopes.push(stamp);
        if(id==="draft-bravo"){
          qaHost.pending=pending;qaHost.model=model;qaHost.entries=[entry];
          WaffleImportReports.installRetained(WaffleNavHost.fileSession(),[entry]);
          model.documents[0].name="Edited before crash";qaHost.rev++;
          await WaffleForeignDrafts.flush(qaHost);
          const prefs=await WaffleLazy.need("WafflePrefs"), timer=globalThis.setTimeout, delays=[];
          try {
            globalThis.setTimeout=(fn,ms,...rest)=>ms<1000?timer(fn,ms,...rest):(delays.push(ms),0); // the short ones store the preferences
            prefs.set("general.autosaveMinutes",7);WaffleForeignDrafts.schedule(qaHost);
            prefs.set("general.autosaveMinutes",1);WaffleForeignDrafts.configure(qaHost);
            prefs.set("general.autosave",false);WaffleForeignDrafts.configure(qaHost);
            if(delays.length!==2 || delays[0]<410000 || delays[0]>420000 || delays[1]<50000 || delays[1]>60000)
              throw Error("Pending foreign edits did not follow the live autosave interval and enable switch: "+delays);
          } finally {
            globalThis.setTimeout=timer;prefs.set("general.autosaveMinutes",.5);prefs.set("general.autosave",true);
          }
          // By default a draft that took long is followed by a longer rest, this one kept as the project went behind another.
          const quick=storage.write, clock=Date.now, rests=[], drafts=writes.length;
          let late=0;
          try {
            Date.now=()=>clock()+late;
            storage.write=(...args)=>{late+=200;return quick(...args);};
            globalThis.setTimeout=(fn,ms,...rest)=>ms<2000?timer(fn,ms,...rest):(rests.push(ms),0);
            const next=name=>{model.documents[0].name=name;qaHost.rev++;WaffleForeignDrafts.schedule(qaHost);};
            next("Edited before crash");WaffleForeignDrafts.park(qaHost);
            for(const from=performance.now();writes.length===drafts && performance.now()-from<20000;)await new Promise(resolve=>timer(resolve,20));
            await WaffleForeignDrafts.flush(qaHost);
            rests.length=0;next("Edited again");
          } finally {globalThis.setTimeout=timer;Date.now=clock;storage.write=quick;}
          if(!(rests[0]>190000 && rests[0]<=300000))
            throw Error("An import whose draft took 0.2 s did not rest for about 200 s: "+rests);
          const earlier=await WaffleForeignDrafts.resolveClose(qaHost,pending,"discard",true);
          if(!earlier || !await WaffleForeignDrafts.finishReview(qaHost,pending.id,false))throw Error("Canceling aggregate Quit failed");
        }
      }
      const editor=WaffleNavHost, previous=editor.project(), originalPost=Worker.prototype.postMessage;
      let cancelled=false;
      Worker.prototype.postMessage=function(message,...transfer) {
        const sent=originalPost.call(this,message,...transfer);
        if(message?.op==="draftConversionMembers")queueMicrotask(()=>{
          document.querySelector("button.import-cancel").click();
          cancelled=true;
        });
        return sent;
      };
      try {
        const opened=await editor.openFiles([new File([data],"Cancelled.kicad_pcb")]);
        if(!cancelled || opened || editor.project()!==previous || editor.importSession())
          throw Error("The cancelled open replaced the current editor project");
      } finally {
        Worker.prototype.postMessage=originalPost;
      }
      const heads=await WaffleFolderDrafts.storage.list("foreign-import-v1");
      const counts=WaffleDiagnostics.performanceSnapshot().rows.find(r=>r.component==="autosave" && r.operation==="save")?.counts;
      recording.stop();
      return {writes,scopes,counts,ids:heads.map(h=>h.writer).sort(),safe:heads.every(h=>!("grant" in h.pending) && !("sourceFile" in h.pending))};
    },source);
    assert.deepEqual(begun.writes,[1,1,0,0]);
    assert.equal(begun.counts.completed,4);
    assert.equal(begun.counts.cancelled,1,"aborted foreign capture does not finish as a private write");
    assert.equal(begun.counts.durable,0);
    assert.equal(new Set(begun.scopes).size,2);assert.deepEqual(begun.ids,["draft-alpha","draft-bravo"]);assert.ok(begun.safe);
    assert.equal(await first.evaluate(()=>typeof globalThis.WaffleFolderCopperWorkerSource),"string");
    await first.evaluate(()=>{for(const key of Object.keys(localStorage)) if(key.startsWith("waffle-foreign-draft:")) localStorage.removeItem(key);});
    await first.close();
    const page=await context.newPage();await ready(page);
    const result=await page.evaluate(async()=>{
      const D=WaffleForeignDrafts,h=qaHost,heads=await WaffleAutosave.foreignHeads(),outcome=[];
      if(heads.length!==2)throw Error("IndexedDB discovery did not recover both imports after local storage was cleared");
      const first=heads.find(row=>row.writer==="draft-alpha");
      // Display metadata is never trusted as restored source or grant authority.
      const tampered={...first,pending:{...first.pending,sourceKey:"a-forged-offer"}};
      await WaffleLazy.need("WafflePerformanceDiagnostics");
      const recording=WaffleDiagnostics.startPerformance();
      if(!await D.restore(tampered,h))throw Error("Untouched import could not recover");
      const load=WaffleDiagnostics.performanceSnapshot().rows.find(r=>r.component==="project" && r.operation==="load")?.counts;
      recording.stop();
      const baseline={name:h.model.documents[0].name,key:h.pending.sourceKey,original:h.entries[0].provenance.files[0].sha256,
        raw:await WaffleImportSidecars.sha(h.entries[0].provenance.files[0].bytes),status:WaffleForeignDraftUI.status(h.pending)};
      const known=()=>WaffleFolderDrafts.storage.list("foreign-import-v1");
      h.saveResult=false;
      const one=D.review(h),two=D.review(h);
      if(one!==two)throw Error("Double quit prompted twice");
      // A closed dialog can remain in the DOM until its queued close event.
      const prompt=()=>document.querySelector("dialog.foreign-import-close[open]");
      prompt().querySelector("[data-choice=save]").click();
      outcome.push(await one,await two,h.saves,(await known()).length);
      const cancel=D.review(h);
      prompt().close();
      outcome.push(await cancel,h.saves);
      const p=h.pending;
      if(!await D.resolveClose(h,p,"keep"))throw Error("Keep did not preserve the recovered import");
      await D.release(p);h.pending=null;
      const edited=(await known()).find(row=>row.writer==="draft-bravo");
      if(!await D.restore(edited,h))throw Error("Edited import could not recover");
      const editedName=h.model.documents[0].name;
      if(!await D.resolveClose(h,h.pending,"discard"))throw Error("Explicit discard did not complete");
      await D.flush(h);
      outcome.push((await known()).length);
      h.pending=null;
      const kept=(await known())[0];
      if(!await D.restore(kept,h))throw Error("Kept draft missing");
      h.saveResult=true;outcome.push(await D.resolveClose(h,h.pending,"save"),(await known()).length,h.saves);
      return {baseline,editedName,outcome,load};
    });
    const sha=require("node:crypto").createHash("sha256").update(source).digest("hex");
    assert.equal(result.baseline.key,"same-source");assert.equal(result.baseline.original,sha);assert.equal(result.baseline.raw,sha);
    assert.equal(result.baseline.status,"Not saved yet (imported from KiCad)");
    assert.notEqual(result.baseline.name,result.editedName);assert.equal(result.editedName,"Edited before crash");
    assert.equal(result.load.ready,1);
    assert.equal(result.load.completed,1);
    assert.equal(result.load.visible,0,"a restored project is ready before any view is measured");
    assert.deepEqual(result.outcome,[false,false,1,2,false,1,1,true,0,2]);
    assert.equal(await page.evaluate(()=>typeof globalThis.WaffleFolderCopperWorkerSource),"undefined");
  } finally {await context.close();}
};
if(require.main===module) (async()=>{
  const browser=await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath:process.env.CHROME} : {channel:"chrome"});
  try{await module.exports(browser);console.log("PASS foreign import recovery, verified originals, two identities, restore, keep, discard and quit Save");}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
