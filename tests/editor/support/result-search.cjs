"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {execFile,execFileSync} = require("node:child_process");
const run = require("node:util").promisify(execFile);
const {fixture} = require("../../support/datasheet-pdf.cjs");
const docs = require("../../support/docs-family-ui.cjs");
const gitReader = require("./git-read-session.cjs");

async function query({page,type,repeat,workload}, distinct = false) {
  const refs = await page.evaluate(async distinct => {
    await WaffleLazy.need("WaffleButterEditor"); await WaffleLazy.need("WaffleIntelUI");
    await (await WaffleLazy.need("WaffleQueryUI")).open();
    if (distinct) return [...new Set(WaffleNavHost.project().documents.flatMap(doc =>
      doc.items.filter(item=>item.kind==="part" && item.ref).map(item=>item.ref)))];
    return WaffleNavHost.doc().items.filter(i=>i.kind==="part").slice(0,2).map(i=>i.ref);
  },distinct);
  if (distinct && refs.length < repeat) throw Error("Too few distinct designators for this run");
  workload.queryDesignators = distinct ? repeat : Math.min(refs.length,repeat);
  const box = page.locator(".intel-query-source");
  const label = distinct ? "design-query-new-expression-first-object" : "design-query-first-object";
  for (let i=0;i<repeat;i++) {
    const ref = refs[distinct ? Math.floor(i*refs.length/repeat) : i%refs.length];
    await type(label,box,'part where designator = "'+ref+'"', ref=>(visible=true) => {
      const first = document.querySelector('.intel-query-results [data-index="0"]');
      if (first?.querySelector(".ui-row-title")?.textContent===ref && (!visible || first.getClientRects().length)) return ref;
    },ref,".intel-query-results");
  }
}

async function find({page,type,repeat}) {
  await page.evaluate(() => WaffleNavHost.act("find-replace"));
  await page.getByLabel("Scope",{exact:true}).selectOption("project");
  const box = page.locator(".fr-find");
  const refs = await page.evaluate(()=>WaffleNavHost.project().documents.filter(d=>d.items.some(o=>o.kind==="part")).slice(1,3)
    .map(d=>({ref:d.items.find(o=>o.kind==="part").ref,doc:d.name})));
  for(let i=0;i<repeat;i++) {
    const target=refs[i%2];
    await type("project-find-matching-row",box,target.ref,t=>()=> {
      // A result row: the match marked in its title, "kind · document" as its meta.
      const row=Array.from(document.querySelectorAll('[data-tool-surface="find-replace"] .ui-list .ui-row')).find(e=>e.querySelector("mark")?.textContent===t.ref && e.querySelector(".ui-row-meta")?.textContent.endsWith(" · "+t.doc));
      return row?.getClientRects().length && t;
    },target);
  }
}

async function comments({page,type,repeat,workload}) {
  workload.localThreads=300;
  await page.evaluate(async count=>{
    const UI=await WaffleLazy.need("WaffleReviewCommentsUI"),R=WaffleReviewComments,h=WaffleNavHost;
    for(let i=0;i<count;i++) R.add(h.project(),{doc:h.currentId(),text:"Check local thread "+String(i).padStart(4,"0"),anchor:{kind:"point",at:[0,0]}});
    UI.toggle(true);
  },workload.localThreads);
  const box=page.getByRole("searchbox",{name:"Search comments"});
  for(let i=0;i<repeat;i++) {
    const term=String(100+i).padStart(4,"0");
    await type("local-review-matching-thread",box,term,t=>()=>{
      const rows=document.querySelectorAll(".rc-thread");
      return rows.length===1 && rows[0].getClientRects().length && rows[0].textContent.includes("Check local thread "+t) && t;
    },term);
  }
}

async function pdf({page,type,repeat,workload}) {
  workload.pdfPages=24;
  await docs.enable(page,["datasheets"]);
  await docs.run(page,"butter.datasheets.reader");
  const panel=page.locator(".panel-datasheet");
  const [chooser]=await Promise.all([page.waitForEvent("filechooser"),panel.getByRole("button",{name:"Open PDF…"}).click()]);
  await chooser.setFiles({name:"Trace datasheet.pdf",mimeType:"application/pdf",buffer:fixture(workload.pdfPages)});
  await panel.locator(".docs-page img").first().waitFor();
  await panel.getByRole("button",{name:"Find in datasheet"}).click();
  for(let i=0;i<repeat;i++){
    const n=i%2?12:22;
    await type("pdf-first-visible-matching-page",panel.getByRole("searchbox"),"page "+n,n=>{
      const count=document.querySelector(".docs-find .ui-pager-position");
      let receivedAt, reset=count.textContent!=="1 of 1";
      const observer=new MutationObserver(()=>{
        if(!window.waffleResult.input) return;
        if(count.textContent!=="1 of 1") reset=true;
        else if(reset && receivedAt===undefined) receivedAt=performance.now();
      });
      observer.observe(count,{subtree:true,childList:true,characterData:true});
      return ()=>{
      const root=document.querySelector(".panel-datasheet"),img=root.querySelector('[data-page="'+n+'"] img');
      if(!img?.naturalWidth || root.querySelector(".docs-find .ui-pager-position")?.textContent!=="1 of 1") return;
      const r=img.getBoundingClientRect(),v=root.querySelector(".docs-pages").getBoundingClientRect();
      // The fixture prints the matching line 50 PDF points from the page top.
      const y=r.top+r.height*50/220, x=r.left+r.width*30/320;
      if(receivedAt!==undefined && y>v.top && y<v.bottom && x>v.left && x<v.right) {
        observer.disconnect();
        return {page:n,countMs:receivedAt-window.waffleResult.input.time,pager:root.querySelector(".docs-foot .ui-pager-position").textContent};
      }
      };
    },n);
  }
}

async function wizard({page,repeat,clipboard,measure,workload}) {
  await page.evaluate(()=>{WaffleNavHost.act("symbol-wizard");});
  const ta=page.locator(".sw-paste");
  await ta.waitFor();
  await page.evaluate(()=>{
    // The stage repaints after parsing, building the symbol and fitting its camera.
    const proto=CanvasRenderingContext2D.prototype,fillText=proto.fillText;
    proto.fillText=function(s,...args){
      if(this.canvas.matches('[aria-label="Symbol preview"]')) window.waffleWizardText?.add(String(s));
      return fillText.call(this,s,...args);
    };
  });
  workload.symbolPins=[48,64];
  for(let i=0;i<repeat;i++) {
    const n=workload.symbolPins[i%2], tag="SIG"+i+"X";
    await clipboard("Pin\tName\tType\n"+Array.from({length:n},(_,j)=>(j+1)+"\t"+tag+j+"\tinput").join("\n"));
    await ta.focus(); await ta.press("ControlOrMeta+a");
    await measure("symbol-pin-paste-preview",{type:"paste",selector:".sw-paste"},({tag,n})=>{
      window.waffleWizardText=new Set();
      return ()=>[...document.querySelectorAll("dialog.sw-dialog[open] p")].some(p=>p.textContent.startsWith(n+" pins")) &&
        Array.from(window.waffleWizardText).some(s=>s.includes(tag)) && n;
    },{tag,n},()=>page.keyboard.press("ControlOrMeta+v"));
  }
}

async function git({page,repeat,measure,clipboard,workload,cleanup}) {
  const root=path.resolve(__dirname,"../../..");
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"waffle-trace-history-"));
  cleanup.push(()=>fs.rm(dir,{recursive:true,force:true}));
  const src=path.join(root,"tests/fixtures/butter-acceptance/slides"),file="Slide study.waffle";
  for(const name of await fs.readdir(src)) await fs.copyFile(path.join(src,name),path.join(dir,name));
  await run("git",["init","-q","-b","main",dir]);
  await run("git",["-C",dir,"add","."]);
  await run("git",["-C",dir,"-c","user.name=Trace","-c","user.email=trace@example.invalid","-c","commit.gpgSign=false","commit","-qm","Initial fixture"]);
  // Give the native picker actual history to search. Every commit changes a file.
  let input="";
  for(let i=1;i<=100;i++) {
    const subject="Revision fixture "+String(i).padStart(3,"0"), data=String(i);
    input+="commit refs/heads/main\ncommitter Trace <trace@example.invalid> "+(1720000000+i)+" +0000\ndata "+subject.length+"\n"+subject+"\n"+
      (i===1?"from refs/heads/main^0\n":"")+"M 100644 inline notes.txt\ndata "+data.length+"\n"+data+"\n\n";
  }
  execFileSync("git",["-C",dir,"fast-import","--quiet"],{input});
  workload.gitCommits=101;
  workload.gitTransport="Browser binding to one isolated Python picker session per folder grant";
  workload.gitColdOpen="Fresh folder grant and an unstarted helper for each opening";
  workload.gitWarmSearch="One open picker, retaining the last folder grant and its helper";
  const helper=path.join(root,"native/git_head.py"), project=path.join(dir,file);
  let active;
  await page.exposeFunction("waffleReadGit",(grant,op,args)=>{
    if(active?.grant!==grant) throw Error("The fixture Git grant changed.");
    return active.reader.read(op,args);
  });
  const projectMenu=page.locator('details[data-menu="project"]');
  const compareBranches='button[data-action="compare-branches"]';
  const dialog=page.locator("dialog.gp-dialog[open]");
  const search=dialog.locator(".gp-search");
  try {
    for(let i=0;i<repeat;i++) {
      await active?.reader.close();
      const grant="trace-folder-"+i;
      active={grant,reader:gitReader(helper,project)};
      await page.evaluate(({grant,i})=>{
        const reads=window.waffleGitReads={refs:[], logs:[]};
        window.waffleDebug=()=>{
          const rows=document.querySelectorAll("dialog.gp-dialog[open] .gp-subject");
          return {rows:rows.length,first:rows[0]?.textContent,reads:JSON.stringify(reads)};
        };
        window.WaffleHost={...window.WaffleHost,folderGitGrant:grant,projectGeneration:i,parallelGitReads:true,
          async gitQuery(op,args){
            if(op!=="refs" && op!=="log") throw Error("Unexpected fixture query "+op);
            const entry={term:args?.search,start:performance.now()};
            (op==="refs" ? reads.refs : reads.logs).push(entry);
            const {value,transport,startedSession}=await window.waffleReadGit(grant,op,args);
            Object.assign(entry,{end:performance.now(),transport,startedSession});
            return value;
          }};
      },{grant,i});
      await projectMenu.locator("summary").click();
      await projectMenu.getByRole("menuitem",{name:"Git",exact:true}).click();
      const opened=await measure("git-picker-cold-session-first-history",{type:"click",selector:compareBranches},()=>()=>{
        const rows=document.querySelectorAll("dialog.gp-dialog[open] .gp-subject");
        const {refs,logs}=window.waffleGitReads, first=refs[0], history=logs[0];
        if(rows.length!==101 || rows[0].textContent!=="Revision fixture 100" || !rows[0].getClientRects().length ||
           !first?.end || !history?.end) return;
        return {nativeReads:refs.length+logs.length,coldRefsMs:first.end-first.start,historyMs:history.end-history.start,
          refsTransport:first.transport,historyTransport:history.transport,coldHelper:first.startedSession,
          historyStartedHelper:history.startedSession};
      },null,()=>projectMenu.locator(compareBranches).click());
      assert.equal(opened.detail.nativeReads,2);
      assert.equal(opened.detail.coldHelper,true);
      assert.equal(opened.detail.historyStartedHelper,false);
      assert.equal(opened.detail.refsTransport,"session");
      assert.equal(opened.detail.historyTransport,"session");

      if(i+1<repeat) {
        await dialog.getByRole("button",{name:"Cancel",exact:true}).click();
        await dialog.waitFor({state:"hidden"});
      }
    }

    async function searchFor(label,subject,action) {
      await search.focus();
      await search.press("ControlOrMeta+a");
      const searched=await measure(label,{type:"input",value:subject,keyOrigin:true,resultRoot:".gp-list"},t=>{
        const logs=window.waffleGitReads.logs, initialReads=logs.length;
        return (visible=true)=>{
          const rows=document.querySelectorAll("dialog.gp-dialog[open] .gp-subject"), log=logs.at(-1);
          if(log?.term!==t || !log.end || rows.length!==1 || rows[0].textContent!==t ||
              (visible && !rows[0].getClientRects().length)) return;
          const terms=logs.slice(initialReads).map(entry=>entry.term);
          return {subject:t,nativeReads:terms.length,finalReads:terms.filter(term=>term===t).length,terms,
            requestMs:log.end-log.start,requestStartMs:log.start-window.waffleResult.input.time,
            transport:log.transport,startedSession:log.startedSession};
        };
      },subject,action);
      assert.equal(searched.detail.finalReads,1,JSON.stringify(searched.detail));
      assert.equal(searched.detail.startedSession,false);
      return searched.detail;
    }

    for(let i=0;i<repeat;i++) {
      const subject="Revision fixture "+String(1+(i*13+1)%100).padStart(3,"0");
      await clipboard(subject);
      const pasted=await searchFor("git-search-pasted-matching-commit",subject,()=>page.keyboard.press("ControlOrMeta+v"));
      assert.equal(pasted.nativeReads,1,JSON.stringify(pasted));
      assert.equal(pasted.transport,"session");
    }
    for(let i=0;i<repeat;i++) {
      const subject="Revision fixture "+String(1+(i*13)%100).padStart(3,"0");
      await searchFor("git-search-matching-commit",subject,()=>page.keyboard.type(subject));
    }
  } finally { await active?.reader.close(); }
}
module.exports={query,queryFresh:env=>query(env,true),find,comments,pdf,wizard,git};
