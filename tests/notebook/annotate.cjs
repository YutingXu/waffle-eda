"use strict";
// Annotate Schematics: ordering, incremental/reset/duplicate handling, locks,
// sheet options, multi-unit packages and back-annotation to the linked board.
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/packages/eco-netlist/eco.js");require("../../app/packages/annotate/annotate.js");
const A=Waffle,N=WaffleAnnotate,E=WaffleECO;
const parts=d=>d.items.filter(i=>i.kind==="part");
const byRef=(d,ref)=>parts(d).find(i=>i.ref===ref);
const seq=r=>r.rows.map(x=>x.current+">"+x.proposed).join(" ");

// Prefixes come from the existing designator, then the library default.
assert.equal(N.prefixOf("R12"),"R");assert.equal(N.prefixOf("TP?"),"TP");assert.equal(N.prefixOf("#PWR07"),"#PWR");
assert.equal(N.prefixOf("R4_B",null,"_B"),"R");assert.equal(N.prefixOf("",{prefix:"C"}),"C");assert.equal(N.prefixOf("?",null),"U");

// The sample is already annotated: an incremental update proposes nothing.
{
  const p=WaffleParts.example(),r=N.plan(p,{});
  assert.equal(r.rows.length,7);assert.equal(r.changes.length,0);assert.deepEqual(r.duplicates,[]);
  // Designator locations use model coordinates, where y grows down the screen.
  const loc=Object.fromEntries(r.rows.map(x=>[x.current,x.location]));
  assert.ok(loc.C1[1]>loc.U1[1],"C1's designator sits below U1's");
  // Reset All proposes "?" designators and leaves the model untouched.
  const before=JSON.stringify(p),reset=N.plan(p,{action:"reset-all"});
  assert.deepEqual(reset.rows.map(x=>x.proposed).sort(),["C?","C?","J?","J?","R?","R?","U?"]);
  assert.equal(JSON.stringify(p),before);
  // Reset, then re-annotate in each order (default 6 × 4 sheet zones).
  const expected={
    "up-across":"J1>J1 C1>C1 R1>R1 R2>R2 U1>U1 C2>C2 J2>J2",
    "down-across":"J1>J1 R1>R1 C1>C1 C2>C2 U1>U1 R2>R2 J2>J2",
    "across-up":"C1>C1 J1>J1 R1>R1 U1>U1 C2>C2 R2>R2 J2>J2",
    "across-down":"J1>J1 R1>R1 U1>U1 C2>C1 R2>R2 J2>J2 C1>C2"
  };
  for(const o of N.ORDERS){
    const reset=N.plan(p,{order:o.key,action:"reset-all"});
    const next=N.plan(p,{order:o.key,action:"update",proposed:reset.proposed});
    assert.equal(seq(next),expected[o.key],o.key);
    assert.equal(seq(N.plan(p,{order:o.key,action:"annotate"})),expected[o.key],o.key+" (one step)");
  }
}

// Order semantics on a 3 × 3 grid, one part per zone.
function grid(){
  const p=A.project("Grid",WaffleParts.catalogue),[s]=p.documents;
  for(const x of [20,60,100])for(const y of [20,60,100])
    s.items.push({id:"p"+x+"-"+y,kind:"part",def:"std-r",ref:"R?",value:"1k",x,y,angle:0,refAt:[0,0],link:"l"+x+"-"+y,pinNets:{}});
  return p;
}
{
  const p=grid(),name=r=>r.rows.map(x=>x.id.slice(1)+"="+x.proposed).join(" ");
  assert.equal(name(N.plan(p,{order:"up-across"})),"20-100=R1 20-60=R2 20-20=R3 60-100=R4 60-60=R5 60-20=R6 100-100=R7 100-60=R8 100-20=R9");
  assert.equal(name(N.plan(p,{order:"down-across"})),"20-20=R1 20-60=R2 20-100=R3 60-20=R4 60-60=R5 60-100=R6 100-20=R7 100-60=R8 100-100=R9");
  assert.equal(name(N.plan(p,{order:"across-up"})),"20-100=R1 60-100=R2 100-100=R3 20-60=R4 60-60=R5 100-60=R6 20-20=R7 60-20=R8 100-20=R9");
  assert.equal(name(N.plan(p,{order:"across-down"})),"20-20=R1 60-20=R2 100-20=R3 20-60=R4 60-60=R5 100-60=R6 20-100=R7 60-100=R8 100-100=R9");
  // Parts sharing a zone column are ordered by height only, not by x.
  const [s]=p.documents;s.items=s.items.filter(i=>i.id.startsWith("p20-"));
  s.items.push({id:"q35-80",kind:"part",def:"std-r",ref:"R?",value:"1k",x:35,y:80,angle:0,refAt:[0,0],pinNets:{}});
  assert.equal(name(N.plan(p,{order:"up-across"})),"20-100=R1 35-80=R2 20-60=R3 20-20=R4");
  // Finer regions separate the columns.
  assert.equal(name(N.plan(p,{order:"up-across",zonesX:24})),"20-100=R1 20-60=R2 20-20=R3 35-80=R4");
}

// Incremental update keeps numbered parts, fills gaps, and avoids every
// designator on every sheet, including locked parts and excluded sheets.
{
  const p=grid(),[s]=p.documents,other=A.sheet("schematic","Power");p.documents.push(other);
  s.items[0].ref="R2";s.items[1].ref="R5";s.items[1].designatorLocked=true;
  other.items.push({id:"o1",kind:"part",def:"std-r",ref:"R1",value:"1k",x:0,y:0,angle:0,pinNets:{}});
  other.items.push({id:"o2",kind:"part",def:"std-c",ref:"C?",value:"1n",x:30,y:0,angle:0,pinNets:{}});
  const r=N.plan(p,{order:"up-across",sheets:{[other.id]:{enabled:false}}});
  assert.equal(r.rows.length,9,"excluded sheets are not listed");
  const proposals=r.rows.map(x=>x.proposed);
  assert.equal(proposals[r.rows.findIndex(x=>x.id===s.items[0].id)],"R2");
  assert.equal(proposals[r.rows.findIndex(x=>x.id===s.items[1].id)],"R5");
  assert.ok(r.rows.find(x=>x.id===s.items[1].id).locked);
  assert.deepEqual(r.changes.map(x=>x.proposed),["R3","R4","R6","R7","R8","R9","R10"]);
  assert.ok(!proposals.includes("R1"),"R1 on the excluded sheet is reserved");
  // Reset All never touches locked parts.
  const reset=N.plan(p,{action:"reset-all",sheets:{[other.id]:{enabled:false}}});
  assert.equal(reset.rows.find(x=>x.id===s.items[1].id).proposed,"R5");
  // A per-sheet start index and suffix.
  const indexed=N.plan(p,{action:"annotate",sheets:{[s.id]:{startIndex:100,suffix:"_A"}},locks:{[s.items[1].id]:false}});
  assert.deepEqual(indexed.rows.filter(x=>x.sheet===s.id).map(x=>x.proposed),["R100_A","R101_A","R102_A","R103_A","R104_A","R105_A","R106_A","R107_A","R108_A"]);
  assert.deepEqual(indexed.rows.filter(x=>x.sheet===other.id).map(x=>x.proposed).sort(),["C1","R1"]);
  // Scope by selection.
  const only=N.plan(p,{action:"annotate",selected:["o2"],sheets:{[s.id]:{scope:"only-selected"},[other.id]:{scope:"only-selected"}}});
  assert.deepEqual(only.rows.map(x=>x.id),["o2"]);assert.equal(only.rows[0].proposed,"C1");
}

// Duplicates: the first part in processing order keeps its designator.
{
  const p=WaffleParts.example(),[s]=p.documents;
  byRef(s,"R2").ref="R1";byRef(s,"C2").ref="C1";
  const r=N.plan(p,{action:"none"});
  assert.deepEqual(r.duplicates,["C1","R1"]);
  assert.ok(r.issues.some(m=>m.includes("Duplicate designators")));
  const dup=N.plan(p,{order:"up-across",action:"reset-duplicates"});
  assert.equal(seq(dup),"J1>J1 C1>C1 R1>R1 R1>R? U1>U1 C1>C? J2>J2");
  assert.deepEqual(dup.duplicates,[]);
  const fixed=N.plan(p,{order:"up-across",action:"update",proposed:dup.proposed});
  assert.equal(seq(fixed),"J1>J1 C1>C1 R1>R1 R1>R2 U1>U1 C1>C2 J2>J2");
  // A locked duplicate wins over unlocked ones and is reported if it cannot.
  const locked=N.plan(p,{action:"reset-duplicates",locks:{["s-R2"]:true}});
  assert.equal(locked.rows.find(x=>x.id==="s-R1").proposed,"R?");
  const both=N.plan(p,{action:"reset-duplicates",locks:{"s-R2":true,"s-R1":true}});
  assert.ok(both.issues.some(m=>m.includes("cannot be reset")));
}

// Accepting renames the schematic and back-annotates linked board footprints in one mutation.
{
  const p=WaffleParts.example(),[s,b]=p.documents;
  const r=N.plan(p,{order:"across-down",action:"annotate"});
  assert.deepEqual(r.changes.map(x=>x.current+">"+x.proposed),["C2>C1","C1>C2"]);
  const back=N.backAnnotation(p,r.changes,b.id);
  assert.deepEqual(back.rows.map(x=>x.before+">"+x.after).sort(),["C1>C2","C2>C1"]);
  assert.deepEqual(back.issues,[]);
  for(const row of back.rows)assert.equal(row.link,b.items.find(i=>i.id===row.targetId).link);
  const job=N.prepare(p,r,{boards:"*",locks:{"s-U1":true}});
  const counts=job.execute();
  assert.deepEqual(counts,{schematic:2,board:2,locks:1});
  assert.equal(s.items.find(i=>i.id==="s-C2").ref,"C1");assert.equal(b.items.find(i=>i.id==="b-C2").ref,"C1");
  assert.equal(s.items.find(i=>i.id==="s-C1").ref,"C2");assert.equal(b.items.find(i=>i.id==="b-C1").ref,"C2");
  assert.equal(byRef(s,"U1").designatorLocked,true);
  for(const bp of parts(b))assert.equal(bp.ref,parts(s).find(sp=>sp.link===bp.link).ref);
  assert.equal(E.preview(p,"*",b.id).eco.rows.length,0,"the ECO comparison is clean afterwards");
  A.validate(JSON.parse(JSON.stringify(p)));
  // The accepted plan is now stale.
  assert.throws(()=>N.prepare(p,r,{}),/changed since/);
  // Unlocking removes the flag.
  N.apply(p,N.plan(p,{}),{locks:{"s-U1":false}});assert.ok(!("designatorLocked" in byRef(s,"U1")));
  // Without back-annotation the board is left alone and the ECO reports the difference.
  const again=N.plan(p,{order:"up-across",action:"annotate"});
  N.apply(p,again,{boards:null});
  assert.equal(byRef(s,"C1").id,"s-C1");assert.equal(b.items.find(i=>i.id==="b-C1").ref,"C2");
  assert.deepEqual(E.preview(p,"*",b.id).eco.rows.filter(x=>x.field==="ref").map(x=>x.before+">"+x.after).sort(),["C1>C2","C2>C1"]);
}

// Board renames that would collide are dropped with a note; "?" never reaches the board.
{
  const p=WaffleParts.example(),[s,b]=p.documents;
  b.items.find(i=>i.id==="b-C2").designatorLocked=true;
  const r=N.plan(p,{order:"across-down",action:"annotate"}),back=N.backAnnotation(p,r.changes,"*");
  assert.deepEqual(back.rows,[]);
  assert.ok(back.issues.some(m=>m.includes("is locked")));
  assert.ok(back.issues.some(m=>m.includes("would duplicate designator C2")));
  const reset=N.plan(p,{action:"reset-all"}),pendingBack=N.backAnnotation(p,reset.changes,"*");
  assert.deepEqual(pendingBack.rows,[]);assert.ok(pendingBack.issues.some(m=>m.includes("is annotated")));
  // Accepting "?" designators is allowed on the schematic, as in Altium.
  N.apply(p,reset,{boards:"*"});
  assert.ok(parts(s).every(i=>i.ref.endsWith("?")));assert.ok(parts(b).every(i=>!i.ref.includes("?")));
  // Re-annotating restores the pairing with the untouched board.
  const restored=N.plan(p,{order:"up-across",action:"update"});
  N.apply(p,restored,{boards:"*"});
  for(const bp of parts(b))assert.equal(bp.ref,parts(s).find(sp=>sp.link===bp.link).ref);
}

// Multi-unit packages (optional item.unit, def.unitCount).
{
  const p=A.project("Units",WaffleParts.catalogue),[s]=p.documents,def=p.library.find(d=>d.id==="std-opamp");def.unitCount=2;
  const add=(id,ref,unit,x)=>s.items.push({id,kind:"part",def:"std-opamp",ref,value:"",x,y:20,angle:0,refAt:[0,0],unit,pinNets:{}});
  add("a","U?",1,10);add("b","U?",2,20);add("c","U?",1,80);
  assert.deepEqual(N.plan(p,{order:"across-down"}).rows.map(x=>x.proposed),["U1","U1","U2"]);
  s.items.length=0;add("a","U1",1,10);add("b","U?",2,80);
  assert.equal(N.plan(p,{matching:"none"}).changes[0].proposed,"U2");
  assert.equal(N.plan(p,{matching:"sheet"}).changes[0].proposed,"U1");
  assert.deepEqual(N.plan(p,{action:"none"}).duplicates,[]);
  s.items.find(i=>i.id==="b").ref="U1";s.items.find(i=>i.id==="b").unit=1;
  assert.deepEqual(N.plan(p,{action:"none"}).duplicates,["U1"],"two copies of unit A are duplicates");
}

// One-click Quiet, Force and Reset via run(ctx, mode) & workflows.
{
  const storage=new Map();
  const prevStorage=globalThis.localStorage;
  const prevToast=globalThis.WaffleToast;
  globalThis.localStorage={
    getItem:k=>storage.has(k)?storage.get(k):null,
    setItem:(k,v)=>storage.set(k,String(v)),
    removeItem:k=>storage.delete(k)
  };
  const toasts=[];
  globalThis.WaffleToast={show:(text,opts={})=>toasts.push({text,kind:opts.kind||"info"})};

  function makeCtx(project,{rejectEdit=false}={}){
    const infos=[],edits=[],history=[];
    return {
      project,
      infos,
      edits,
      history,
      info(msg){infos.push(msg);},
      edit(fn,label,touched,scope){
        edits.push({label,touched,scope});
        if(rejectEdit)return false;
        const snap=JSON.stringify(project);
        fn();
        history.push(snap);
        return true;
      },
      undo(){
        assert.ok(history.length>0,"nothing to undo");
        const prev=JSON.parse(history.pop());
        project.documents.length=0;
        project.documents.push(...prev.documents);
      }
    };
  }

  try{
    assert.ok(typeof N.run==="function","WaffleAnnotate.run exported");
    assert.ok(N.workflows && typeof N.workflows["annotate-quiet"]?.open==="function","workflows annotate-quiet");
    assert.ok(typeof N.workflows["annotate-force"]?.open==="function","workflows annotate-force");
    assert.ok(typeof N.workflows["annotate-reset"]?.open==="function","workflows annotate-reset");

    // Empty project (no schematic parts): no-op, no undo step.
    {
      const p=A.project("Empty",WaffleParts.catalogue);
      const ctx=makeCtx(p);
      toasts.length=0;
      const res=N.run(ctx,"quiet");
      assert.equal(res.schematic,0);
      assert.equal(ctx.edits.length,0,"no-op does not push undo step");
      assert.equal(ctx.infos.length,1);
      assert.equal(toasts.at(-1).kind,"info");
      assert.match(toasts.at(-1).text,/no schematic components/i);
    }

    // Quiet: annotates "?" only, honors remembered order & matching, syncs linked PCB.
    {
      const p=A.project("Quiet",WaffleParts.catalogue);
      const [s,b]=p.documents;
      const opamp=p.library.find(d=>d.id==="std-opamp");opamp.unitCount=2;
      s.items.push(
        {id:"r-kept",kind:"part",def:"std-r",ref:"R5",value:"1k",x:10,y:20,angle:0,refAt:[0,0],link:"lk-r5",pinNets:{}},
        {id:"r-q1",kind:"part",def:"std-r",ref:"R?",value:"1k",x:80,y:20,angle:0,refAt:[0,0],link:"lk-q1",pinNets:{}},
        {id:"r-q2",kind:"part",def:"std-r",ref:"R?",value:"1k",x:20,y:80,angle:0,refAt:[0,0],link:"lk-q2",pinNets:{}},
        {id:"u-1a",kind:"part",def:"std-opamp",ref:"U1",value:"",x:10,y:10,angle:0,refAt:[0,0],unit:1,pinNets:{}},
        {id:"u-q2",kind:"part",def:"std-opamp",ref:"U?",value:"",x:90,y:90,angle:0,refAt:[0,0],unit:2,pinNets:{}}
      );
      b.items.push(
        {id:"b-r5",kind:"part",def:"std-r",ref:"R5",value:"1k",x:10,y:10,angle:0,link:"lk-r5",pinNets:{}},
        {id:"b-q1",kind:"part",def:"std-r",ref:"R99",value:"1k",x:20,y:10,angle:0,link:"lk-q1",pinNets:{}},
        {id:"b-q2",kind:"part",def:"std-r",ref:"R98",value:"1k",x:30,y:10,angle:0,link:"lk-q2",pinNets:{}}
      );
      // Remember across-down & sheet matching.
      storage.set("atrium-annotate-v1",JSON.stringify({order:"across-down",matching:"sheet"}));
      const ctx=makeCtx(p);
      toasts.length=0;
      const res=N.run(ctx,"quiet");
      assert.equal(res.schematic,3);
      assert.equal(res.board,2);
      assert.equal(ctx.edits.length,1,"single edit step");
      assert.deepEqual(ctx.edits[0].scope.documents.sort(),[s.id,b.id].sort(),"scope.documents includes schematic and board");
      assert.equal(s.items.find(i=>i.id==="r-kept").ref,"R5","existing numbered ref untouched");
      // across-down: (80,20) comes before (20,80).
      assert.equal(s.items.find(i=>i.id==="r-q1").ref,"R1","remembered across-down order");
      assert.equal(s.items.find(i=>i.id==="r-q2").ref,"R2");
      assert.equal(b.items.find(i=>i.id==="b-q1").ref,"R1","board synced");
      assert.equal(b.items.find(i=>i.id==="b-q2").ref,"R2","board synced");
      assert.equal(s.items.find(i=>i.id==="u-q2").ref,"U1","remembered sheet matching completes U1");
      assert.equal(toasts.at(-1).kind,"ok");
      assert.match(toasts.at(-1).text,/Undo reverts/);

      // Second Quiet run is a clean no-op with no undo step.
      toasts.length=0;
      const noop=N.run(ctx,"quiet");
      assert.equal(noop.schematic,0);
      assert.equal(ctx.edits.length,1,"no second undo step on no-op");
      assert.equal(toasts.at(-1).kind,"info");
      assert.match(toasts.at(-1).text,/already annotated/i);

      // Single Undo reverts schematic and board together.
      ctx.undo();
      assert.equal(p.documents[0].items.find(i=>i.id==="r-q1").ref,"R?");
      assert.equal(p.documents[1].items.find(i=>i.id==="b-q1").ref,"R99");
    }

    // Quiet warns via toast when duplicates exist (with no "?" parts left).
    {
      const p=WaffleParts.example(),[s]=p.documents;
      byRef(s,"R2").ref="R1";
      const ctx=makeCtx(p);
      toasts.length=0;
      const res=N.run(ctx,"quiet");
      assert.equal(res.schematic,0);
      assert.equal(ctx.edits.length,0,"duplicate warning does not push undo step");
      assert.equal(toasts.at(-1).kind,"warn");
      assert.match(toasts.at(-1).text,/duplicates/i);
      assert.match(toasts.at(-1).text,/R1/);
    }

    // Force: multi-sheet renumbering, skips locked schematic parts, syncs PCB, warns when board part locked.
    {
      const p=WaffleParts.example(),[s,b]=p.documents;
      const s2=A.sheet("schematic","Sheet2");
      s2.items.push({id:"s2-r",kind:"part",def:"std-r",ref:"R99",value:"10k",x:20,y:20,angle:0,refAt:[0,0],link:"lk-s2-r",pinNets:{}});
      p.documents.push(s2);
      b.items.push({id:"b-s2-r",kind:"part",def:"std-r",ref:"R99",value:"10k",x:40,y:10,angle:0,link:"lk-s2-r",pinNets:{}});
      // Lock schematic R1 so it stays R1; across-down swaps C1 and C2 on s1.
      byRef(s,"R1").designatorLocked=true;
      storage.set("atrium-annotate-v1",JSON.stringify({order:"across-down",matching:"none"}));
      const ctx=makeCtx(p);
      toasts.length=0;
      N.workflows["annotate-force"].open(ctx);
      assert.equal(ctx.edits.length,1,"single edit step across sheets and board");
      assert.deepEqual(ctx.edits[0].scope.documents.sort(),[s.id,s2.id,b.id].sort(),"scope.documents covers both sheets and board");
      assert.equal(s.items.find(i=>i.id==="s-R1").ref,"R1","locked schematic part untouched");
      assert.equal(s.items.find(i=>i.id==="s-C2").ref,"C1","across-down swapped C2->C1");
      assert.equal(b.items.find(i=>i.id==="b-C2").ref,"C1","PCB footprint synced");
      assert.equal(s2.items.find(i=>i.id==="s2-r").ref,"R3","second sheet renumbered");
      assert.equal(b.items.find(i=>i.id==="b-s2-r").ref,"R3","second sheet PCB footprint synced");
      assert.equal(toasts.at(-1).kind,"ok");
      assert.match(toasts.at(-1).text,/Undo reverts/);

      // Second Force run is a no-op (already in order).
      toasts.length=0;
      N.run(ctx,"force");
      assert.equal(ctx.edits.length,1,"already in order pushes no undo step");
      assert.equal(toasts.at(-1).kind,"info");
      assert.match(toasts.at(-1).text,/already in order/i);

      // Single Undo reverts all sheets and board.
      ctx.undo();
      assert.equal(p.documents[0].items.find(i=>i.id==="s-C2").ref,"C2");
      assert.equal(p.documents[1].items.find(i=>i.id==="b-C2").ref,"C2");
      assert.equal(p.documents[2].items.find(i=>i.id==="s2-r").ref,"R99");

      // Locked board footprint triggers warn toast.
      p.documents[1].items.find(i=>i.id==="b-C2").designatorLocked=true;
      toasts.length=0;
      const warnRes=N.run(ctx,"force");
      assert.ok(warnRes.issues.length>0);
      assert.equal(toasts.at(-1).kind,"warn");
      assert.match(toasts.at(-1).text,/Undo reverts/);
    }

    // Reset: resets unlocked parts to "?", leaves PCB intact, preserves item.unit, skips locked parts.
    {
      const p=WaffleParts.example(),[s,b]=p.documents;
      const opamp=p.library.find(d=>d.id==="std-opamp");opamp.unitCount=2;
      s.items.push(
        {id:"u-a",kind:"part",def:"std-opamp",ref:"U5",value:"",x:10,y:90,angle:0,refAt:[0,0],unit:1,pinNets:{}},
        {id:"u-b",kind:"part",def:"std-opamp",ref:"U5",value:"",x:30,y:90,angle:0,refAt:[0,0],unit:2,pinNets:{}}
      );
      byRef(s,"U1").designatorLocked=true;
      const boardRefsBefore=parts(b).map(i=>i.ref);
      const ctx=makeCtx(p);
      toasts.length=0;
      N.workflows["annotate-reset"].open(ctx);
      assert.equal(ctx.edits.length,1);
      assert.deepEqual(ctx.edits[0].scope.documents,[s.id],"reset scope.documents only includes schematic");
      assert.equal(s.items.find(i=>i.id==="s-U1").ref,"U1","locked part not reset");
      assert.ok(parts(s).filter(i=>i.id!=="s-U1").every(i=>i.ref.endsWith("?")),"unlocked parts reset to ?");
      assert.deepEqual(parts(b).map(i=>i.ref),boardRefsBefore,"PCB footprints completely untouched");
      assert.equal(s.items.find(i=>i.id==="u-a").unit,1,"unit 1 preserved on reset");
      assert.equal(s.items.find(i=>i.id==="u-b").unit,2,"unit 2 preserved on reset");
      assert.equal(toasts.at(-1).kind,"ok","reset reports ok, not warn");
      assert.match(toasts.at(-1).text,/Undo reverts/);

      // Second Reset is a clean no-op.
      toasts.length=0;
      N.run(ctx,"reset");
      assert.equal(ctx.edits.length,1,"second reset pushes no undo step");
      assert.equal(toasts.at(-1).kind,"info");
      assert.match(toasts.at(-1).text,/already reset/i);

      // Single Undo restores all schematic designators.
      ctx.undo();
      assert.equal(p.documents[0].items.find(i=>i.id==="s-R1").ref,"R1");
      assert.equal(p.documents[0].items.find(i=>i.id==="u-b").ref,"U5");
    }

    // Guard when ctx.edit returns false (read-only / frozen / collab-locked document).
    {
      const p=WaffleParts.example(),[s,b]=p.documents;
      byRef(s,"R1").ref="R?";
      const ctx=makeCtx(p,{rejectEdit:true});
      toasts.length=0;
      const res=N.run(ctx,"quiet");
      assert.equal(res.aborted,true);
      assert.equal(ctx.edits.length,1);
      assert.equal(s.items.find(i=>i.id==="s-R1").ref,"R?","model untouched when edit rejected");
      assert.equal(ctx.infos.length,0,"no false info message");
      assert.equal(toasts.length,0,"no false success toast");
    }
  }finally{
    if(prevStorage===undefined)delete globalThis.localStorage;else globalThis.localStorage=prevStorage;
    if(prevToast===undefined)delete globalThis.WaffleToast;else globalThis.WaffleToast=prevToast;
  }
}
console.log("annotate tests passed");
