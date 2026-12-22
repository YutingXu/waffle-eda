"use strict";
// An Altium import whose exact values are more than a record can keep, through the app's own path: the draft's first
// checkpoint (foreign-drafts.js begin), a later checkpoint, the session's exports, a save (project-archive-ui.js
// sidecarPlan) and a reopen. None of them may hold the grid rule, its witness or rows once the values are left out.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{pathToFileURL}=require("node:url");
const url=pathToFileURL(path.resolve(__dirname,"../../app/index.html")).href;
const board=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc"));
module.exports=async function run(browser) {
  const context=await browser.newContext(), page=await context.newPage();
  try {
    await page.goto(url);
    await page.waitForFunction(()=>!!globalThis.WaffleNavHost);
    const result=await page.evaluate(async bytes=>{
      await WaffleLazy.need("WaffleForeignDrafts");
      const S=WaffleImportSidecars, client=await WaffleLazy.need("WaffleTranslatorClient");
      const data=new Uint8Array(bytes), parsed=await client.import([{name:"Board.PcbDoc",bytes:data}],{translator:"altium"});
      const imported={grid:!!parsed.provenance.exactGrid, witness:!!parsed.provenance.exactWitness};
      const h=globalThis.qaHost={revision:()=>h.rev,project:()=>h.model,importSession:()=>h.pending,isDirty:()=>true,info:()=>{},rev:0,
        fileSession:()=>WaffleNavHost.fileSession()};
      const id="draft-omitted", ids=parsed.model.documents.map(d=>d.id);
      const pending={id,kind:"foreign",sourceKey:"omitted-source",nativeKey:"omitted-binding",sourceLabel:"Board.PcbDoc",state:"unsaved",
        name:"Omitted",translator:"altium",formatLabel:"Altium",grant:"never-store"};
      const entry={id,scopeId:id,adopted:true,names:["Board.PcbDoc"],documents:ids,report:parsed.report,provenance:structuredClone(parsed.provenance)};
      // One more exact row than a record holds: a value with more table cells than the reader's bound.
      const rows=entry.provenance.precision.rows;
      rows.push({...rows[0],id:"oversized",samples:new Array(4000001).fill(7)});
      // Every import record a checkpoint writes, as its JSON lines.
      const records=[], heads=[], storage=WaffleFolderDrafts.storage, write=storage.write.bind(storage), text=new TextDecoder();
      storage.write=(...args)=>{
        { const head=Object.fromEntries((args[3]?.rows || []).filter(r=>/\/bindings-[^/]+\.json$/.test(r.id)).map(r=>[r.id,r.hash])); if(Object.keys(head).length) heads.push(head); }
        for(const row of args[4] || []) if(/\/bindings-[^/]+\.json$/.test(row.id)) records.push({path:row.id,text:text.decode(row.bytes)});
        return write(...args);
      };
      const state=t=>({grid:t.includes('"exactGrid"'),witness:t.includes('"exactWitness"'),rows:/"residuals"/.test(t),omitted:/"omitted"/.test(t)});
      const group=g=>({grid:!!g.exactGrid,witness:!!g.exactWitness,rows:g.precision?.rows?.length ?? 0,note:!!g.exactNote});
      const model={...parsed.model,name:"Omitted"};
      h.model=model;h.pending=pending;
      await WaffleForeignDrafts.begin({pending,model,entries:[entry]});
      const first=records.map(r=>state(r.text));
      WaffleImportReports.installRetained(WaffleNavHost.fileSession(),[entry]);
      const session=WaffleImportReports.retained().map(S.exportProvenance).map(group);
      // A later checkpoint after an edit (autosave).
      model.documents[0].name="Edited";h.rev++;
      await WaffleForeignDrafts.flush(h);
      const second=records.slice(first.length).map(r=>state(r.text));
      // A save, as Save and Save As plan it.
      const plan=await WaffleProjectArchiveUI.sidecarPlan({host:h,prior:[],read:async()=>null});
      const saved=plan.plan.filter(row=>/\/bindings-[^/]+\.json$/.test(row.path)).map(row=>state(row.text));
      // Reopened from the saved record.
      const ref=plan.refs[0], row=plan.plan.find(r=>r.path===ref.path);
      const reopened=group(S.exportProvenance(S.restore(S.parse(new TextEncoder().encode(row.text),ref))));
      await WaffleForeignDrafts.retire(pending);
      return {imported,first,session,second,saved,reopened,omitted:entry.omitted,headList:heads,heads:heads.length,sameRecord:JSON.stringify(heads[0])===JSON.stringify(heads.at(-1))};
    },[...board]);
    assert.deepEqual(result.imported,{grid:true,witness:true},"the fixture's import has a grid rule and a witness");
    const none={grid:false,witness:false,rows:false,omitted:true};
    assert.deepEqual(result.first,[none],"the first checkpoint's record");
    assert.deepEqual(result.session,[{grid:false,witness:false,rows:0,note:true}],"the session's exports have only the note");
    // A later checkpoint writes the record again only if it changed: it is the first one, byte for byte.
    assert.ok(result.heads >= 2,"the later checkpoint was written");
    assert.deepEqual(result.second,[],"the later checkpoint did not rewrite the record");
    assert.ok(result.sameRecord,"the later checkpoint names the first record: "+JSON.stringify(result.headList));
    assert.deepEqual(result.saved,[none],"the saved record");
    assert.deepEqual(result.reopened,{grid:false,witness:false,rows:0,note:true},"the reopened project's exports");
    assert.ok(result.omitted?.exactValues > 4000,"the count names every value left out");
  } finally {await context.close();}
};
if(require.main===module) (async()=>{
  const browser=await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath:process.env.CHROME} : {channel:"chrome"});
  try{await module.exports(browser);console.log("PASS an import over the row limit holds no grid rule, witness or rows in its drafts, session exports, save or reopen");}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
