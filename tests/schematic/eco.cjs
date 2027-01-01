"use strict";
const assert=require("node:assert/strict");
const {now,checkThroughput}=require("../analysis/timing-check.js");
const {load,defsOf}=require("./support/helpers.cjs");
load(["model","parts","sch-objects","hierarchy","altium-rules","net-intent","signals","rules","pcb-appearance","board-shape","pcb-edit","eco","sch-author","eco-findings","eco-parts"]);
const A=Waffle,E=WaffleECO;
const dualDef=(extraPins=[],padCount=4,fpName="D")=>{
  const g=s=>[[-2,0],[2,0]].map(([x,y],k)=>({number:String(s*2+k-1),name:"P"+(s*2+k-1),x:x*1.27,y,part:s}));
  return {id:"dual",name:"Dual",prefix:"U",value:"Dual",symbol:{parts:2,pins:[...g(1),...g(2),...extraPins],shapes:[]},
    footprint:{name:fpName,shapes:[],pads:Array.from({length:padCount},(_,i)=>({number:String(i+1),x:i+1,y:0,w:.6,h:.6,shape:"rect",angle:0}))}};
};
assert.equal(E.serialize({z:["b","a"],a:{k:1,b:3}}),E.serialize({a:{b:3,k:1},z:["b","a"]}));
assert.deepEqual(JSON.parse(E.serialize({z:["b","a"]})).z,["b","a"]);
const p=WaffleParts.example(),[s,b]=p.documents;
const source=s.items.find(i=>i.ref==="R1"),target=b.items.find(i=>i.ref==="R1");
const all=()=>E.preview(p,"*",b.id);
const routed=b.items.filter(i=>i.kind==="track"||i.kind==="via");
const copper=E.serialize(routed);
assert.equal(all().eco.rows.length,0);
source.ref="R11";source.value="2 kΩ";target.pinNets["1"]="STALE";
const {eco}=all();
assert.equal(eco.rows.length,3);
assert.deepEqual(new Set(eco.rows.map(r=>r.field)),new Set(["ref","value","net"]));
const pick=rows=>({...eco,rows});
assert.equal(E.apply(p,pick(eco.rows.filter(r=>r.field==="value"))),1);
assert.equal(target.value,"2 kΩ");assert.equal(target.ref,"R1");assert.equal(target.pinNets["1"],"STALE");
const remaining=all().eco;
let snap=E.serialize(p);
assert.throws(()=>E.apply(p,eco),/stale/);assert.equal(E.serialize(p),snap);
assert.throws(()=>E.apply(p,{...remaining,rows:[remaining.rows[0],remaining.rows[0]]}),/duplicate/);
assert.equal(E.serialize(p),snap);
const serialized=E.serialize(remaining),copy=JSON.parse(serialized);assert.deepEqual(copy,remaining);
const fresh=A.validate(JSON.parse(E.serialize(p)));E.apply(fresh,copy);
let ftarget=fresh.documents[1].items.find(i=>i.id===target.id);
assert.equal(ftarget.ref,"R11");assert.equal(ftarget.pinNets["1"],"VIN");
assert.equal(E.serialize(fresh.documents[1].items.filter(i=>i.kind==="track"||i.kind==="via")),copper);
assert.equal(E.apply(p,remaining),2);assert.equal(all().eco.rows.length,0);
const r2=s.items.find(i=>i.ref==="R2");r2.ref="R11";const conflicting=all();
assert.ok(conflicting.issues.some(m=>m.includes("already in use")));
snap=E.serialize(p);assert.throws(()=>E.apply(p,conflicting.eco),/duplicate/);assert.equal(E.serialize(p),snap);
r2.ref="R2";
const orphan=A.clone(target);orphan.id=A.id();orphan.ref="R99";orphan.link=A.id();b.items.push(orphan);
assert.ok(all().issues.some(m=>m.includes("R99")&&m.includes("no linked component")));
orphan.link=target.link;source.value="3 kΩ";const ambiguous=all();assert.ok(ambiguous.issues.some(m=>m.includes("Ambiguous")));
assert.ok(!ambiguous.eco.rows.some(r=>r.link===source.link));
b.items.pop();const current=all().eco;
const bad={...current,rows:current.rows.map(r=>({...r,field:"__proto__"}))};
assert.throws(()=>E.apply(p,bad),/Invalid/);
const alien=WaffleParts.example();assert.throws(()=>E.apply(alien,current),/Choose/);
console.log("PASS v1: deterministic Git serialization; selective ECO transfer and portable replay; immutable routed copper; stale, ambiguous, invalid and conflicting changes rejected atomically");

// ---------------------------------------------------------------- ECO v2
const W=WaffleSchAuthor;
const byAction=(plan,a)=>plan.changes.filter(c=>c.action===a);
const parts=d=>d.items.filter(i=>i.kind==="part");
function scratch(){
  const p=A.project("Scratch",WaffleParts.catalogue),[sch,pcb]=p.documents;
  pcb.outline=[[0,0],[30,0],[30,20],[0,20]];
  const j=W.placePart(p,{def:"std-j2",x:0,y:0}),r=W.placePart(p,{def:"Resistor",x:20.32,y:0,value:"1 kΩ"}),c=W.placePart(p,{def:"std-c",x:40.64,y:0});
  W.addWire(p,{from:{designator:j.ref,pin:"1"},to:{designator:r.ref,pin:"1"}});
  W.addNetLabel(p,{text:"VOUT",at:{designator:r.ref,pin:"2"}});W.addNetLabel(p,{text:"VOUT",at:{designator:c.ref,pin:"1"}});
  W.addPowerPort(p,{net:"GND",at:{designator:c.ref,pin:"2"}});W.addPowerPort(p,{net:"GND",at:{designator:j.ref,pin:"2"}});
  return {p,sch,pcb,j,r,c};
}
// 1. A schematic drawn from scratch reaches an empty board in one ECO.
{
  const {p,sch,pcb,j,r,c}=scratch();
  assert.equal(E.preview(p,"*",pcb.id).eco.rows.length,0,"v1 sees nothing to change");
  const plan=E.plan(p,{board:pcb.id});
  assert.equal(plan.version,2);
  assert.deepEqual(byAction(plan,"addComponent").map(x=>x.object),["C1","J1","R1"]);
  assert.deepEqual(byAction(plan,"addNet").map(x=>x.object).sort(),["GND","Net-J1-1","VOUT"]);
  assert.equal(byAction(plan,"padNet").length,6);
  assert.ok(byAction(plan,"padNet").every(x=>x.requires?.length===2));
  for(const a of byAction(plan,"addComponent"))assert.ok(a.at[0]>30,"placed beside the board edge");
  const snap=E.serialize(p),check=E.validate(p,plan);
  assert.equal(E.serialize(p),snap,"validate never changes the project");
  assert.ok(check.valid&&check.failed===0,JSON.stringify(check.rows.filter(x=>x.state!=="done")));
  const done=E.execute(p,plan);
  assert.equal(done.failed,0);assert.equal(parts(pcb).length,3);
  const R1=parts(pcb).find(i=>i.ref===r.ref);
  assert.equal(R1.link,sch.items.find(i=>i.id===r.id).link,"links written both ways");
  assert.deepEqual(R1.pinNets,{"1":"Net-J1-1","2":"VOUT"});assert.equal(R1.value,"1 kΩ");
  A.validate(p);
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0,"in sync afterwards");
  assert.equal(E.preview(p,"*",pcb.id).eco.rows.length,0);
  // Boxes in the placement cluster do not overlap.
  const defs=defsOf(p),box=i=>A.bounds(A.itemPoints(i,defs.get(i.def),"pcb"));
  const bs=parts(pcb).map(box);for(let a=0;a<bs.length;a++)for(let b=a+1;b<bs.length;b++)assert.ok(bs[a][2]<=bs[b][0]||bs[b][2]<=bs[a][0]||bs[a][3]<=bs[b][1]||bs[b][3]<=bs[a][1]);
  void j;void c;
}
// 2. Unticked rows are skipped with their dependants; the rest still runs.
{
  const {p,pcb}=scratch(),plan=E.plan(p,{board:pcb.id});
  const off=byAction(plan,"addComponent").find(x=>x.object==="C1");off.selected=false;
  const r=E.execute(p,plan);
  assert.equal(parts(pcb).length,2);
  assert.ok(r.rows.filter(x=>x.object.startsWith("C1-")).every(x=>x.state==="skipped"&&/Needs/.test(x.message)));
  const again=E.plan(p,{board:pcb.id});
  assert.deepEqual(byAction(again,"addComponent").map(x=>x.object),["C1"]);
}
// 3a. A pad whose schematic pin is left open is disconnected, and a parameter the schematic part dropped leaves the
// board part, both ticked by default (Altium: every change of an ECO starts enabled).
{
  const {p,sch,pcb,c}=scratch();
  const sC=sch.items.find(i=>i.ref===c.ref);sC.parameters={LCSC:"C1525",MPN:"OLD"};
  E.update(p,{board:pcb.id});
  const bC=parts(pcb).find(i=>i.ref===c.ref);
  assert.deepEqual(bC.parameters,{LCSC:"C1525",MPN:"OLD"});assert.equal(bC.pinNets["2"],"GND");
  sC.parameters={MPN:"NEW"};sch.items.splice(sch.items.findIndex(i=>i.kind==="power"),1);
  const plan=E.plan(p,{board:pcb.id}),open=byAction(plan,"padNet");
  assert.deepEqual(open.map(x=>[x.object,x.before,x.after,x.selected]),[[c.ref+"-2","GND","",true]]);
  assert.deepEqual(byAction(plan,"param").map(x=>[x.key,x.before,x.after,x.selected]),[["LCSC","C1525",null,true],["MPN","OLD","NEW",true]]);
  assert.match(E.describe(plan.changes.find(x=>x.key==="LCSC")),/LCSC C1525 → \(none\)/);
  const r=E.execute(p,plan);assert.equal(r.failed+r.skipped,0,JSON.stringify(r.rows.filter(x=>x.state!=="done")));
  assert.deepEqual(bC.parameters,{MPN:"NEW"});assert.ok(!bC.pinNets["2"]);
  sC.parameters=null;E.update(p,{board:pcb.id});assert.ok(!("parameters" in bC),"no empty parameter object is left");
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0);
}
// 3. Designator, comment, parameter, footprint, rename and remove nets, extras and locks.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const sR=sch.items.find(i=>i.ref==="R1"),bR=parts(pcb).find(i=>i.ref==="R1");
  sR.ref="R7";sR.value="4k7";sR.parameters={TOLERANCE:"1%"};
  const big={...A.clone(p.library.find(d=>d.id==="std-r")),id:"r-1206",name:"Resistor 1206"};big.footprint.name="R_1206";big.footprint.pads.forEach(q=>q.x*=2);p.library.push(big);
  sR.def="r-1206";bR.height=7;
  for(const l of sch.items)if(l.kind==="netlabel"&&l.text==="VOUT")l.text="SENSE";
  pcb.items.push({id:"t1",kind:"track",points:[[1,1],[2,1]],width:.25,layer:"Top",net:"VOUT"});
  pcb.items.push({id:"x1",kind:"part",def:"std-tp",ref:"TP9",value:"",link:"zz",x:5,y:5,angle:0,pinNets:{"1":"OLD"}});
  pcb.items.push({id:"x2",kind:"part",def:"std-tp",ref:"TP8",value:"",link:"yy",x:9,y:5,angle:0,pinNets:{},locked:true});
  pcb.netColors={VOUT:"#ff0000",GND:"#00ff00"};
  const plan=E.plan(p,{board:pcb.id});
  const one=a=>{const l=byAction(plan,a);assert.equal(l.length,1,a+": "+JSON.stringify(l));return l[0];};
  assert.deepEqual([one("ref").before,one("ref").after],["R1","R7"]);
  assert.equal(one("value").after,"4k7");assert.equal(one("param").key,"TOLERANCE");
  assert.deepEqual([one("footprint").before,one("footprint").after],["R_0603","R_1206"]);
  assert.deepEqual([one("renameNet").before,one("renameNet").after],["VOUT","SENSE"]);
  assert.ok(!byAction(plan,"padNet").some(x=>!x.via),"pad moves are covered by the rename");
  const rm=one("removeComponent");assert.equal(rm.object,"TP9");assert.equal(rm.selected,false,"removal is opt-in");
  assert.ok(plan.issues.some(i=>/TP8/.test(i)&&/locked/.test(i)));
  assert.equal(byAction(plan,"removeNet").length,0,"a net on a footprint that was not compared is kept");
  assert.ok(plan.issues.some(i=>/Net OLD/.test(i)&&/kept/.test(i)));
  assert.equal(E.plan(p,{board:pcb.id,removeExtras:true}).changes.find(x=>x.action==="removeComponent").selected,true);
  const r=E.execute(p,plan);assert.equal(r.failed,0,JSON.stringify(r.rows.filter(x=>x.state==="failed")));
  assert.equal(bR.ref,"R7");assert.equal(bR.def,"r-1206");assert.equal(bR.height,undefined,"the height of the old package goes with it");assert.equal(bR.parameters.TOLERANCE,"1%");assert.equal(bR.pinNets["2"],"SENSE");
  assert.equal(pcb.items.find(i=>i.id==="t1").net,"SENSE","routed copper follows a renamed net");assert.deepEqual(pcb.netColors,{SENSE:"#ff0000",GND:"#00ff00"},"and its colour");
  assert.ok(pcb.items.some(i=>i.id==="x1"),"unticked removal keeps the footprint");
  assert.ok(pcb.items.some(i=>i.id==="x2"));
  rm.selected=true;
  const plan2=E.plan(p,{board:pcb.id,removeExtras:true});E.execute(p,plan2);
  assert.ok(!pcb.items.some(i=>i.id==="x1")&&pcb.items.some(i=>i.id==="x2"),"locked footprints are never removed");
  // Stale plans fail per change and change nothing for that row.
  const {p:q,pcb:qb}=scratch(),stale=E.plan(q,{board:qb.id});E.execute(q,stale);
  const again=E.execute(q,stale);assert.ok(again.failed>0&&parts(qb).length===3);
}
// 4. Multi-gate parts: the gates are one footprint; pins take the net of the gate that owns them.
{
  const p=A.project("Gates",WaffleParts.catalogue),[sch,pcb]=p.documents;
  p.library.push(dualDef([{number:"5",name:"V",x:0,y:2.54,part:0}],5,"DUAL"));
  const a=W.placePart(p,{def:"dual",x:0,y:0}),b=W.placePart(p,{def:"dual",x:20.32,y:0,designator:a.ref});
  assert.equal(b.unit,2);assert.equal(b.ref,"U1");assert.equal(b.link,a.link);
  W.addNetLabel(p,{text:"A",at:{designator:"U1",pin:"1"}});W.addNetLabel(p,{text:"A",at:{designator:"U1",pin:"4"}});
  W.addNetLabel(p,{text:"VCC",at:{designator:"U1",pin:"5"}});
  const plan=E.plan(p,{board:pcb.id});
  assert.equal(byAction(plan,"addComponent").length,1);
  E.execute(p,plan);
  const u=parts(pcb)[0];assert.equal(u.pinNets["1"],"A");assert.equal(u.pinNets["4"],"A");assert.equal(u.pinNets["5"],"VCC");
  for(const s of parts(sch))assert.equal(s.link,u.link);
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0);
  assert.throws(()=>W.placePart(p,{def:"dual",x:0,y:10,designator:"U1"}),/Every gate/);
  // A later gate takes the package's parameters (Altium: they belong to the component); its own win.
  W.placePart(p,{def:"dual",x:0,y:20,designator:"U7",parameters:{MPN:"LM358DR",Tolerance:"1%"}});
  const g=W.placePart(p,{def:"dual",x:20.32,y:20,designator:"U7",parameters:{Tolerance:"5%"}});
  assert.deepEqual(sch.items.find(i=>i.id===g.id).parameters,{MPN:"LM358DR",Tolerance:"5%"});
  // A parameter leaves the board part only when no gate has it: one gate's missing key is no removal.
  E.update(p,{board:pcb.id});
  const [ga,gb]=sch.items.filter(i=>i.ref==="U7"),mpn=()=>byAction(E.plan(p,{board:pcb.id}),"param").filter(x=>x.key==="MPN").map(x=>x.after);
  assert.equal(parts(pcb).find(i=>i.ref==="U7").parameters.MPN,"LM358DR");
  delete ga.parameters.MPN;assert.deepEqual(mpn(),[]);
  delete gb.parameters.MPN;assert.deepEqual(mpn(),[null]);
}
// 5. Net class and differential pair directives act on the board live (signals.js); Update PCB copies
//    nothing, and once the nets exist on the board the classes and the pair are there.
{
  const {p,pcb,r,c}=scratch();
  W.addNetLabel(p,{text:"USB_P",at:{designator:r.ref,pin:"1"},diffPair:"USB",netClass:"HS"});
  W.addNetLabel(p,{text:"USB_N",at:{designator:c.ref,pin:"2"},diffPair:"USB",netClass:"HS"});
  const plan=E.plan(p,{board:pcb.id});
  assert.ok(!plan.changes.some(x=>x.action==="netClass"||x.action==="diffPair"),"no class or pair rows");
  E.execute(p,plan);
  assert.deepEqual(WaffleRules.netClasses(pcb,{project:p}).HS,["USB_N","USB_P"]);
  assert.deepEqual(WaffleRules.diffPairs(pcb,{project:p}).map(x=>[x.name,x.positive,x.negative]),[["USB","USB_P","USB_N"]]);
  assert.equal(pcb.rules,undefined,"nothing was copied into the board rules");
  A.validate(p);
  assert.ok(!E.plan(p,{board:pcb.id}).changes.some(x=>x.action==="netClass"||x.action==="diffPair"));
  // Polarity without suffixes: USB_DP/USB_DM (net-intent), and arbitrary names are accepted with a note.
  const {p:q,pcb:qb,r:qr,c:qc}=scratch();
  W.addNetLabel(q,{text:"LINK_A",at:{designator:qr.ref,pin:"1"},diffPair:"LINK"});
  W.addNetLabel(q,{text:"LINK_B",at:{designator:qc.ref,pin:"2"},diffPair:"LINK"});
  E.execute(q,E.plan(q,{board:qb.id}));
  assert.deepEqual(WaffleRules.diffPairs(qb,{project:q}).map(x=>[x.positive,x.negative]),[["LINK_A","LINK_B"]]);
  assert.ok([...E.plan(q,{board:qb.id}).issues].some(t=>/Polarity of LINK was assumed/.test(t)));
}
// 6. Update Schematic from PCB: designator swaps, comments and footprints flow back.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const bR=parts(pcb).find(i=>i.ref==="R1"),bC=parts(pcb).find(i=>i.ref==="C1");
  bR.ref="C1";bC.ref="R1";bR.value="2k2";
  bC.def="std-tp";  // a footprint-only swap on the board
  const tp=p.library.find(d=>d.id==="std-tp");void tp;
  const back=E.plan(p,{board:pcb.id,direction:"sch"});
  assert.deepEqual(byAction(back,"ref").map(x=>x.before+">"+x.after).sort(),["C1>R1","R1>C1"]);
  const fp=byAction(back,"footprint")[0];assert.equal(fp.after,"TestPoint_1.5mm");
  const sC=sch.items.find(i=>i.ref==="C1");
  const r=E.execute(p,back);assert.equal(r.failed,0,JSON.stringify(r.rows));
  assert.equal(sch.items.find(i=>i.id===sC.id).ref,"R1");
  assert.equal(sch.items.find(i=>i.ref==="C1").value,"2k2");
  A.validate(p);
  assert.ok(!E.plan(p,{board:pcb.id}).changes.some(x=>x.action==="ref"||x.action==="value"),"forward ECO is clean after back-annotation");
}
// 7. Export and reopen: the selection survives; outdated changes are left out.
{
  const {p,pcb}=scratch(),plan=E.plan(p,{board:pcb.id});
  byAction(plan,"addComponent").find(x=>x.object==="J1").selected=false;
  const file=JSON.parse(E.serialize({...plan,changes:plan.changes.filter(x=>x.selected)}));
  const back=E.reopen(p,file);assert.equal(back.stale,0);
  assert.equal(back.plan.changes.find(x=>x.object==="J1").selected,false);
  const added=back.plan.changes.find(x=>x.object==="R1"&&x.action==="addComponent");
  assert.equal(added.partId,plan.changes.find(x=>x.object==="R1"&&x.action==="addComponent").partId);
  assert.ok(/Add R1/.test(E.report(plan,null)));
}
console.log("PASS v2: schematic from scratch to board in one ECO, dependencies, component/net/footprint/parameter changes, net rename keeps copper, opt-in removal never touches locks, gates share a footprint, net classes and diff pairs, update schematic from PCB, reopen");

// ---------------------------------------------------------------- review fixes
// H1. A scoped ECO never clears nets of footprints it did not compare; nor does a skipped pin.
{
  const {p,sch,pcb}=scratch();
  const second=A.sheet("schematic","Second");p.documents.push(second);
  const t=W.placePart(p,{sheet:second.id,def:"std-tp",x:0,y:0});
  W.addNetLabel(p,{sheet:second.id,text:"SPI_CLK",at:{designator:t.ref,pin:"1"}});
  W.addNetLabel(p,{sheet:second.id,text:"SPI_CLK",x:20,y:20});
  E.update(p,{board:pcb.id});
  const tp=parts(pcb).find(i=>i.ref===t.ref);assert.equal(tp.pinNets["1"],"SPI_CLK");
  const scoped=E.plan(p,{board:pcb.id,scope:sch.id});
  assert.equal(byAction(scoped,"removeNet").length,0,"nets of other sheets are not removed");
  assert.deepEqual(E.plan(p,{board:pcb.id,scope:"Second"}).scope,[second.id],"scope by sheet name");
  assert.throws(()=>E.plan(p,{board:pcb.id,scope:"Nope"}),/No schematic sheet/);
  E.execute(p,scoped);assert.equal(tp.pinNets["1"],"SPI_CLK");
  // A conflicting label skips C1-2: GND stays on every pad.
  W.addNetLabel(p,{text:"AGND",at:{designator:"C1",pin:"2"}});
  const conflict=E.plan(p,{board:pcb.id});
  assert.ok(conflict.issues.some(i=>/conflicting/.test(i)));
  assert.ok(!byAction(conflict,"removeNet").some(c=>c.object==="GND"));
  E.execute(p,conflict);
  assert.equal(parts(pcb).find(i=>i.ref==="J1").pinNets["2"],"GND");assert.equal(parts(pcb).find(i=>i.ref==="C1").pinNets["2"],"GND");
}
// H1 (gates). Scoped to one sheet, a part whose other gate is on another sheet keeps that gate's nets.
{
  const p=A.project("Gates2",WaffleParts.catalogue),[s1,pcb]=p.documents,s2=A.sheet("schematic","Two");p.documents.push(s2);
  p.library.push(dualDef());
  W.placePart(p,{sheet:s1.id,def:"dual",x:0,y:0,designator:"U1"});W.placePart(p,{sheet:s2.id,def:"dual",x:0,y:0,designator:"U1B"});
  W.addNetLabel(p,{sheet:s1.id,text:"A",at:{designator:"U1",pin:"1"}});W.addNetLabel(p,{sheet:s2.id,text:"B",at:{designator:"U1",pin:"3"}});
  E.update(p,{board:pcb.id});assert.equal(parts(pcb)[0].pinNets["3"],"B");
  assert.equal(E.plan(p,{board:pcb.id,scope:s1.id}).changes.length,0);
}
// H2. add_wire never shorts what its route passes over: the other elbow, else a refusal.
{
  const p=A.project("Short",WaffleParts.catalogue),sch=p.documents[0];
  const r1=W.placePart(p,{def:"std-r",x:0,y:0}),r3=W.placePart(p,{def:"std-r",x:15.24,y:0}),r2=W.placePart(p,{def:"std-r",x:20.32,y:10.16});
  W.addPowerPort(p,{net:"GND",at:{designator:r3.ref,pin:"1"}});
  const w=W.addWire(p,{from:{designator:r1.ref,pin:"2"},to:{designator:r2.ref,pin:"1"}});
  assert.deepEqual(w.points,[[5.08,0],[5.08,10.16],[15.24,10.16]],"took the vertical-first elbow");
  const g=A.connectivity(sch,defsOf(p));
  assert.notEqual(g.byPin.get(r3.id+"/1"),g.byPin.get(r1.id+"/2"));
  // Both elbows blocked: refused, listing what it would hit; allow_join connects on purpose.
  const r4=W.placePart(p,{def:"std-r",x:40.64,y:20.32}),r5=W.placePart(p,{def:"std-r",x:60.96,y:40.64});
  W.addNetLabel(p,{text:"X",x:55.88,y:20.32});W.addNetLabel(p,{text:"Y",x:45.72,y:40.64});
  const before=sch.items.length;
  assert.throws(()=>W.addWire(p,{from:{designator:r4.ref,pin:"2"},to:{designator:r5.ref,pin:"1"}}),/would connect to net label X/);
  assert.throws(()=>W.addWire(p,{points:[[0,30],[100,30],[100,20.32],[0,20.32]]}),/would connect to/);
  assert.equal(sch.items.length,before,"nothing is drawn on a refusal");
  W.addWire(p,{from:{designator:r4.ref,pin:"2"},to:{designator:r5.ref,pin:"1"},allowJoin:true});
}
// M1. A footprint change on the bottom side uses the mirrored definition.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const bR=parts(pcb).find(i=>i.ref==="R1");WaffleBoardEdit.flip(pcb,p,[bR.id]);assert.equal(bR.layer,"Bottom");
  const big={...A.clone(p.library.find(d=>d.id==="std-r")),id:"r-1206",name:"R 1206"};big.footprint.name="R_1206";p.library.push(big);
  sch.items.find(i=>i.ref==="R1").def="r-1206";
  E.execute(p,E.plan(p,{board:pcb.id}));
  const d=p.library.find(x=>x.id===bR.def);assert.equal(d.mirrorOf,"r-1206");assert.equal(bR.layer,"Bottom");
  assert.equal(byAction(E.plan(p,{board:pcb.id}),"footprint").length,0);
}
// A bottom part of an imported board has its footprint turned over top to bottom, the new one is turned over left to
// right: the part gets another angle, and its pads stay where they are.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const bR=parts(pcb).find(i=>i.ref==="R1"),std=p.library.find(d=>d.id==="std-r"),half=q=>({...q,x:0-q.x,y:0-q.y,angle:((q.angle||0)+180)%360});
  const big={...A.clone(std),id:"r-new",name:"R new"};big.footprint.name="R_new";
  const over=A.pcbMirror.footprint(std.footprint);p.library.push(big,{...A.clone(std),id:"r-below",name:"R below",footprint:{...over,pads:over.pads.map(half)}});
  Object.assign(bR,{def:"r-below",layer:"Bottom",angle:30});
  const pads=()=>p.library.find(d=>d.id===bR.def).footprint.pads.map(q=>[q.number,...A.world([q.x,q.y],bR).map(v=>+v.toFixed(6))]),was=pads();
  sch.items.find(i=>i.ref==="R1").def="r-new";
  E.execute(p,E.plan(p,{board:pcb.id}));
  assert.equal(p.library.find(d=>d.id===bR.def).mirrorOf,"r-new");assert.deepEqual(pads(),was);assert.equal(bR.angle,210);
}
// M2. Pad rows against a new footprint wait for the footprint change.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const three={...A.clone(p.library.find(d=>d.id==="std-j3")),id:"j3b",name:"J3b",symbol:A.clone(p.library.find(d=>d.id==="std-j3").symbol)};
  p.library.push(three);
  const j=sch.items.find(i=>i.ref==="J1");j.def="j3b";
  const plan=E.plan(p,{board:pcb.id}),fp=byAction(plan,"footprint")[0];fp.selected=false;
  const r=E.execute(p,plan),rows=r.rows.filter(x=>x.object.startsWith("J1-")&&x.message!=="Not selected");
  assert.ok(rows.length&&rows.every(x=>x.state==="skipped"&&/Change footprint/.test(x.message)),JSON.stringify(rows));
  assert.equal(r.failed,0);
}
// M3. A rename moves only the pads the schematic keeps on the net.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  for(const l of sch.items)if(l.kind==="netlabel"&&l.text==="VOUT")l.text="VS";
  const cLabel=sch.items.find(l=>l.kind==="netlabel"&&l.text==="VS"&&A.same([l.x,l.y],W.pinAt(p,sch,"C1","1").at));
  sch.items.splice(sch.items.indexOf(cLabel),1);
  const plan=E.plan(p,{board:pcb.id});
  assert.equal(byAction(plan,"renameNet")[0].after,"VS");
  const drop=byAction(plan,"padNet").find(x=>x.object==="C1-1");assert.equal(drop.after,"");assert.equal(drop.selected,true,"ticked: its net goes away");
  const r=E.execute(p,plan);assert.equal(r.failed,0,JSON.stringify(r.rows.filter(x=>x.state==="failed")));
  assert.equal(parts(pcb).find(i=>i.ref==="C1").pinNets["1"],"");
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0,"converges in one pass");
}
// M3b. Two board nets that both map to one schematic net: one is renamed, the other removed.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const pads=parts(pcb).flatMap(bp=>Object.entries(bp.pinNets||{}).filter(([,n])=>n==="VOUT").map(([k])=>[bp,k]));
  assert.ok(pads.length>=2);
  pads.forEach(([bp,k],i)=>{bp.pinNets[k]=i?"VOUT_Y":"VOUT_X";});
  const plan=E.plan(p,{board:pcb.id});
  assert.deepEqual(byAction(plan,"renameNet").map(c=>c.before+">"+c.after),["VOUT_X>VOUT"],"only one board net takes the schematic name");
  assert.deepEqual(byAction(plan,"removeNet").map(c=>c.before),["VOUT_Y"]);
  const r=E.execute(p,plan);assert.equal(r.failed,0,JSON.stringify(r.rows.filter(x=>x.state==="failed")));
  assert.ok(pads.every(([bp,k])=>bp.pinNets[k]==="VOUT"));
  void sch;
}
// M6. Rooms need at least one added footprint and are not duplicated (rooms.js).
{
  require("../../app/packages/pcb-editing/rooms.js");
  try{
    const {p,pcb}=scratch(),plan=E.plan(p,{board:pcb.id,rooms:true}),rooms=()=>pcb.rooms||[];
    for(const c of byAction(plan,"addComponent"))c.selected=false;
    const r=E.execute(p,plan);assert.equal(rooms().length,0);assert.ok(/None of its footprints/.test(r.rows.find(x=>x.action==="room").message));
    E.execute(p,E.plan(p,{board:pcb.id,rooms:true}));assert.equal(rooms().length,1);assert.equal(rooms()[0].members.length,3);
    W.placePart(p,{def:"std-tp",x:80,y:0});
    const r2=E.execute(p,E.plan(p,{board:pcb.id,rooms:true}));
    assert.equal(rooms().length,1,"the sheet's room takes the new footprint");assert.equal(rooms()[0].members.length,4);
    assert.ok(/added to room/.test(r2.rows.find(x=>x.action==="room").message));A.validate(p);
  }finally{delete globalThis.WaffleRooms;}
}
// L1. "U1B" places gate B of U1.
{
  const p=A.project("Gate",WaffleParts.catalogue);
  p.library.push(dualDef());
  W.placePart(p,{def:"dual",x:0,y:0,designator:"U1"});
  const b=W.placePart(p,{def:"dual",x:20.32,y:0,designator:"U1B"});
  assert.deepEqual([b.ref,b.unit],["U1",2]);
  assert.throws(()=>W.placePart(p,{def:"dual",x:0,y:20,designator:"U2C"}),/gates/);
  assert.equal(byAction(E.plan(p,{board:p.documents[1].id}),"addComponent").length,1);
}
// L4. A net class follows a renamed net and drops names the schematic no longer has.
{
  const {p,sch,pcb}=scratch();
  for(const l of sch.items)if(l.kind==="netlabel"&&l.text==="VOUT")l.netClass="PWR";
  assert.deepEqual(WaffleRules.netClasses(pcb,{project:p}).PWR,["VOUT"],"live, without an update");
  for(const l of sch.items)if(l.kind==="netlabel"&&l.text==="VOUT")l.text="VSENSE";
  const r=E.update(p,{board:pcb.id});assert.equal(r.report.failed,0,JSON.stringify(r.report.rows.filter(x=>x.state==="failed")));
  assert.deepEqual(WaffleRules.netClasses(pcb,{project:p}).PWR,["VSENSE"]);
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0);
}
// L5. Giving an unlinked schematic part a link keeps its assembly-variant entry.
{
  const {p,sch,pcb}=scratch(),r=sch.items.find(i=>i.ref==="R1");delete r.link;
  p.variants=[{id:"v1",name:"Lite",parts:{[r.id]:{fitted:false}}}];
  E.update(p,{board:pcb.id});
  assert.ok(r.link);assert.deepEqual(p.variants[0].parts,{[r.link]:{fitted:false}});
}
// L7. A new outline does not silently drop board-shape cutouts.
{
  const {p,pcb}=scratch();pcb.outline=[[0,0],[40,0],[40,40],[0,40]];
  const ring=q=>q.map((a,i)=>({kind:"line",a,b:q[(i+1)%q.length]}));
  pcb.boardShape={version:1,contour:ring(pcb.outline),cutouts:[ring([[5,5],[10,5],[10,10]])],sig:WaffleBoardShape.signature(pcb.outline)};
  assert.throws(()=>W.setBoardOutline(p,{rect:[0,0,10,10]}),/cutout/);
  assert.equal(W.setBoardOutline(p,{rect:[0,0,10,10],replaceCutouts:true}).replaced.cutouts,1);
  load(["paste-plan","edit-selection","pcb-edit"]);
  assert.throws(()=>W.deleteItems(p,{designators:["R1"]}),/Name the document/);
  assert.equal(W.deleteItems(p,{designators:["R1"],document:p.documents[0].id}).removed.length,1);
}
// A footprint drawn with its pads on the bottom for a part on the top (a contact, a socket) is used as drawn there, and
// turned over for a part on the bottom.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const [bR,bC]=["R1","C1"].map(ref=>parts(pcb).find(i=>i.ref===ref)),std=p.library.find(d=>d.id==="std-r"),contact={...A.clone(std),id:"contact",name:"Contact"};
  contact.footprint.name="CONTACT";for(const q of contact.footprint.pads){q.layer="Bottom";q.y=1;}
  p.library.push(contact);WaffleBoardEdit.flip(pcb,p,[bC.id]);
  for(const i of sch.items)if(["R1","C1"].includes(i.ref))i.def="contact";
  E.execute(p,E.plan(p,{board:pcb.id}));
  const lands=i=>[...new Set(p.library.find(d=>d.id===i.def).footprint.pads.map(q=>q.layer))];
  assert.equal(bR.def,"contact");assert.deepEqual(lands(bR),["Bottom"]);
  assert.equal(bC.layer,"Bottom");assert.equal(p.library.find(d=>d.id===bC.def).mirrorOf,"contact");assert.deepEqual(lands(bC),["Top"]);
}
// The other way, the component made for the schematic has the footprint as its library draws it, not as an imported bottom part lies.
{
  const {p,sch,pcb}=scratch();E.update(p,{board:pcb.id});
  const bR=parts(pcb).find(i=>i.ref==="R1"),std=p.library.find(d=>d.id==="std-r"),fp={...A.clone(std.footprint),name:"R_board"};for(const q of fp.pads){q.layer="Top";q.y=.25;}
  const over=A.pcbMirror.footprint(fp);
  p.library.push({id:"r-below",name:"R below",prefix:"R",category:"KiCad footprints",footprint:{...over,pads:over.pads.map(q=>({...q,x:0-q.x,y:0-q.y,angle:((q.angle||0)+180)%360}))}});
  Object.assign(bR,{def:"r-below",layer:"Bottom"});
  const plan=E.plan(p,{board:pcb.id,direction:"sch"}),change=plan.changes.find(c=>c.action==="footprint");assert.ok(change.cloneOf);
  E.execute(p,plan,[change.id]);
  const made=p.library.find(d=>d.id===sch.items.find(i=>i.ref==="R1").def);
  assert.equal(made.footprint.name,"R_board");assert.deepEqual(made.footprint.pads.map(q=>[q.number,q.x,q.y,q.layer]),fp.pads.map(q=>[q.number,q.x,q.y,q.layer]));
}
// M4. A board with 2,000 parts and 20,000 tracks validates within the test budget.
{
 const big=parts=>{
  const p=A.project("Big",WaffleParts.catalogue),[sch,pcb]=p.documents,nets=Math.round(parts*.35);
  for(let n=0;n<parts;n++){const r=W.placePart(p,{def:"std-r",x:(n%40)*12.7,y:Math.floor(n/40)*7.62,designator:"R"+(n+1)});
    W.addNetLabel(p,{text:"N"+(n%nets),at:{designator:r.ref,pin:"1"}});W.addNetLabel(p,{text:"M"+((n+1)%nets),at:{designator:r.ref,pin:"2"}});}
  E.update(p,{board:pcb.id});
  for(let n=0;n<parts*10;n++)pcb.items.push({id:"t"+n,kind:"track",points:[[n,0],[n,1]],width:.2,layer:"Top",net:"N"+(n%nets)});
  for(const l of sch.items)if(l.kind==="netlabel"&&l.text.startsWith("N"))l.text="Q"+l.text;
  const planStart=now(),plan=E.plan(p,{board:pcb.id}),planned=now()-planStart;
  assert.equal(byAction(plan,"renameNet").length,nets);
  return {plan,planned,validate(clock){
    const start=clock(),result=E.validate(p,plan),ms=clock()-start;
    assert.equal(result.failed,0);
    assert.ok(result.valid,result.error);
    return {ms};
  }};
 };
 const {plan,planned,validate}=big(2000),{ms:validated}=checkThroughput(validate,"ECO validation took",1000,big(250).validate);
  console.log("perf: plan "+planned.toFixed(1)+" ms, validate "+validated.toFixed(1)+" ms for "+plan.changes.length+" changes");
}
// Footprint-owned vias (kind: "via") and thermal vias (thermalVia: true) are excluded from ECO pad matching.
{
  const p=A.project("FootprintVias",WaffleParts.catalogue),[sch,pcb]=p.documents;
  pcb.outline=[[0,0],[30,0],[30,20],[0,20]];
  p.library.push({
    id:"fp-via-part",name:"FPViaPart",prefix:"U",value:"FPVia",
    symbol:{pins:[{number:"1",name:"A",x:-2.54,y:0},{number:"2",name:"B",x:2.54,y:0}],shapes:[]},
    footprint:{name:"FP_VIA",shapes:[],pads:[
      {number:"1",x:-2,y:0,w:.8,h:.8,shape:"rect",angle:0},
      {number:"2",x:2,y:0,w:.8,h:.8,shape:"rect",angle:0},
      {kind:"via",number:"9",x:0,y:0,w:.6,h:.6,diameter:.6,drill:.3,shape:"round",layer:"Multi",net:"GND"},
      {number:"2",x:0,y:1,w:.6,h:.6,drill:.3,shape:"circle",layer:"Multi",thermalVia:true,net:"OTHER"}
    ]}
  });
  const u=W.placePart(p,{def:"fp-via-part",x:0,y:0});
  W.addNetLabel(p,{text:"SIG_A",at:{designator:u.ref,pin:"1"}});
  W.addNetLabel(p,{text:"SIG_B",at:{designator:u.ref,pin:"2"}});
  const plan=E.plan(p,{board:pcb.id});
  assert.deepEqual([...plan.issues],[]);
  const res=E.execute(p,plan);
  assert.equal(res.failed,0,JSON.stringify(res.rows.filter(x=>x.state==="failed")));
  assert.deepEqual(parts(pcb)[0].pinNets,{"1":"SIG_A","2":"SIG_B"});
  assert.equal(E.plan(p,{board:pcb.id}).changes.length,0);
  assert.deepEqual(E.preview(p,"*",pcb.id).issues,[]);
  void sch;
}
// Multi-unit via def.unitCount: omitted designator starts a new package; explicit unit or gate designator joins.
{
  const p=A.project("UnitCountAuthor",WaffleParts.catalogue),[sch,pcb]=p.documents;
  p.library.push({id:"uc-dual",name:"UCDual",prefix:"U",value:"LM358",unitCount:2,
    symbol:{pins:[{number:"1",name:"A",x:-2.54,y:0,part:1},{number:"2",name:"B",x:2.54,y:0,part:2}],shapes:[]},
    footprint:{name:"UC_FP",shapes:[],pads:[1,2].map(n=>({number:String(n),x:n,y:0,w:.6,h:.6,shape:"rect",angle:0}))}});
  const g1=W.placePart(p,{def:"uc-dual",x:0,y:0});
  assert.deepEqual([g1.ref,g1.unit],["U1",1]);
  const g2=W.placePart(p,{def:"uc-dual",x:20.32,y:0});
  assert.deepEqual([g2.ref,g2.unit],["U2",1],"omitted designator without unit allocates a fresh package");
  assert.notEqual(g2.link,g1.link);
  const g1b=W.placePart(p,{def:"uc-dual",x:40.64,y:0,unit:2});
  assert.deepEqual([g1b.ref,g1b.unit,g1b.link],["U1",2,g1.link],"explicit unit joins open package on the same sheet");
  const plan=E.plan(p,{board:pcb.id});
  assert.equal(byAction(plan,"addComponent").length,2,"ECO merges U1 gates via unitCount");
  E.execute(p,plan);
  // Back-annotating board U1 -> U9 updates both schematic gates without duplicate refusal.
  const bU1=parts(pcb).find(i=>i.ref==="U1");
  bU1.ref="U9";
  const back=E.plan(p,{board:pcb.id,direction:"sch"});
  const res=E.execute(p,back);
  assert.equal(res.failed,0,JSON.stringify(res.rows));
  assert.deepEqual(parts(sch).filter(i=>i.link===g1.link).map(i=>i.ref),["U9","U9"]);
}
// Regression (#8): padCopper / warnings resolves alternate footprintName via A.resolveFootprint.
{
  const p=A.project("AltFpCopper",WaffleParts.catalogue),[sch,pcb]=p.documents;
  p.library.push({id:"alt-fp-def",name:"AltFp",prefix:"R",value:"10k",
    symbol:{pins:[{number:"1",name:"1",x:-2.54,y:0},{number:"2",name:"2",x:2.54,y:0}],shapes:[]},
    footprint:{name:"FP_DEFAULT",shapes:[],pads:[{number:"1",x:-5,y:0,w:1,h:1,shape:"rect"},{number:"2",x:5,y:0,w:1,h:1,shape:"rect"}]},
    footprints:[
      {name:"FP_DEFAULT",shapes:[],pads:[{number:"1",x:-5,y:0,w:1,h:1,shape:"rect"},{number:"2",x:5,y:0,w:1,h:1,shape:"rect"}]},
      {name:"FP_ALT",shapes:[],pads:[{number:"1",x:0,y:10,w:1,h:1,shape:"rect"},{number:"2",x:0,y:14,w:1,h:1,shape:"rect"}]}
    ]
  });
  pcb.items.push(
    {id:"b-alt",kind:"part",def:"alt-fp-def",footprintName:"FP_ALT",ref:"R1",value:"10k",link:"L-alt",x:0,y:0,angle:0,pinNets:{"1":"NET1"}},
    {id:"tr-alt",kind:"track",layer:"Top",net:"NET1",width:0.25,points:[[0,10],[5,10]]}
  );
  const plan=E.plan(p,{board:pcb.id,removeExtras:true});
  const rm=byAction(plan,"removeComponent");
  assert.equal(rm.length,1);
  rm[0].selected=true;
  const warns=E.warnings(p,plan,E.validate(p,plan));
  assert.ok(warns.some(w=>w.kind==="copper"&&/R1/.test(w.text)),"warnings detects routed copper on alternate footprint pads");
  void sch;
}
// Problems findings point at the board part each plan row changes (targetId), not at whichever part
// now carries the designator: board R1 and R2 swap designators, then the schematic R1 changes.
{
  const p=WaffleParts.example(),[s,b]=p.documents,F=WaffleECOFindings;
  const sR1=s.items.find(i=>i.ref==="R1"),bR1=b.items.find(i=>i.ref==="R1"),bR2=b.items.find(i=>i.ref==="R2");
  bR1.ref="R2";bR2.ref="R1";sR1.value="47 kΩ";bR1.pinNets["1"]="STALE";
  b.items.push({id:"b-extra",kind:"part",def:bR1.def,ref:"R9",value:"",x:70,y:70,angle:0,pinNets:{}});
  const plan=E.plan(p,{board:b.id,scope:"*",direction:"pcb"});
  for(const c of plan.changes)c.selected=true;
  const findings=F.forBoard(p,b,plan),onBoard=f=>f.objects.filter(o=>o.doc===b.id).map(o=>o.id);
  const rows=plan.changes.filter(c=>c.targetId&&!/^addComponent$/.test(c.action));
  assert.ok(["value","padNet","removeComponent"].every(a=>rows.some(c=>c.action===a)),JSON.stringify(rows.map(c=>c.action)));
  for(const c of rows){
    const f=findings.find(x=>x.sig===c.action+"|"+c.object+"|"+(c.after??""));
    assert.ok(f,c.action+" "+c.object+" has a finding");
    assert.deepEqual(onBoard(f),[c.targetId],c.action+" "+c.object+" points at its target, not at the part printed "+c.component);
    assert.equal(f.domain,"layout");
  }
  // A row with no board part (a net only the board has) points at no board part.
  for(const c of plan.changes.filter(c=>c.action==="removeNet")){const f=findings.find(x=>x.sig.startsWith("removeNet|"+c.object+"|"));if(f)assert.deepEqual(onBoard(f),[]);}
  console.log("PASS ECO findings follow targetId: "+rows.map(c=>c.action+" "+c.object).join(", "));
}
// A net that the board calls by another name is one difference to the status bar, also when one more part joins it there.
{
  const p=WaffleParts.example(),[s,b]=p.documents,count=()=>E.comparisonSummary(E.plan(p,{board:b.id,scope:"*",direction:"pcb"})).count;
  assert.equal(count(),0);
  for(const i of b.items){if(i.net==="VDD")i.net="VDD_1";for(const k in i.pinNets)if(i.pinNets[k]==="VDD")i.pinNets[k]="VDD_1";}
  assert.equal(count(),1,"whatever pads the net has");
  // Pads on a net that the sheets have as well are wired wrong, each for itself.
  const joined=A.clone(p),wrong=joined.documents[1];let pads=0;
  for(const i of wrong.items){if(i.net==="VDD_1")i.net="GND";for(const k in i.pinNets)if(i.pinNets[k]==="VDD_1"){i.pinNets[k]="GND";pads++;}}
  assert.ok(pads>1);assert.equal(E.comparisonSummary(E.plan(joined,{board:wrong.id,scope:"*",direction:"pcb"})).count,1+pads,"the net, and each pad that goes to it");
  const c=W.placePart(p,{sheet:s.id,def:"std-c",x:200,y:100,snap:false});
  W.addPowerPort(p,{sheet:s.id,net:"VDD",x:c.pins[0].at[0],y:c.pins[0].at[1],snap:false});
  assert.equal(count(),1+2,"the part, and the net of its pad");
  E.execute(p,WaffleECOParts.of(E.plan(p,{board:b.id,scope:"*",direction:"pcb"}),[c.ref],p),null,{});
  assert.equal(b.items.find(i=>i.ref===c.ref).pinNets["1"],"VDD_1");
  assert.equal(count(),1,"it joined the board's own net");
}
// Rows of a component still to be added are skipped by its partId, not its designator: a second sheet adds
// another R1 while the board's R1 changes value. A room row points at the members already on the board.
{
  const p=WaffleParts.example(),[s,b]=p.documents,F=WaffleECOFindings,sR1=s.items.find(i=>i.ref==="R1"),bR1=b.items.find(i=>i.ref==="R1");
  sR1.value="47 kΩ";
  p.documents.push({...structuredClone(s),id:"s2",name:"Second",items:[{...structuredClone(sR1),id:"dupR1",link:undefined}]});
  const plan=E.plan(p,{board:b.id,scope:"*",direction:"pcb"}),add=plan.changes.find(c=>c.action==="addComponent");
  assert.equal(add?.object,"R1","the second R1 is added");
  plan.changes.push({action:"room",id:"room-test",object:"Sheet",sheet:s.id,sheetName:s.name,before:"",after:"Sheet",members:[bR1.id,add.partId],selected:true});
  const findings=F.forBoard(p,b,plan),sig=x=>findings.filter(f=>f.sig.startsWith(x));
  assert.deepEqual(sig("value|R1|").map(f=>f.objects.filter(o=>o.doc===b.id).map(o=>o.id)),[[bR1.id]],"the board R1's value row keeps its finding");
  assert.equal(sig("padNet|").length,0,"the added R1's pad rows come with it");
  assert.deepEqual(sig("room|").map(f=>[f.domain,f.objects.map(o=>o.id)]),[["layout",[bR1.id]]],"a room row points at its members on the board");
  // Without a position index, one index per document: a handful of reads per row, not a scan of the board.
  for(let k=0;k<400;k++)b.items.unshift({id:"filler"+k,kind:"track",net:"",layer:"Top",width:.2,points:[[k,90],[k,91]]});
  let reads=0;const raw=b.items;
  b.items=new Proxy(raw,{get(t,k,r){if(typeof k==="string"&&/^\d+$/.test(k))reads++;return Reflect.get(t,k,r);}});
  try{F.forBoard(p,b,plan);}finally{b.items=raw;}
  assert.ok(reads<=raw.length+plan.changes.length*2,"board item reads "+reads+" for "+raw.length+" items and "+plan.changes.length+" rows");
  console.log("PASS ECO findings skip added parts by partId and follow room members; "+reads+" board reads");
}
console.log("PASS review fixes: scoped ECO keeps other nets (H1), wires refuse unintended joins (H2), bottom-side footprints mirror, pad rows wait for footprints, renames keep disconnected pads, rooms, gate designators, net classes follow renames, variants re-keyed, cutouts kept");

// ---------------------------------------------------------------- board scope
// The sheets a board implements: board.sync.scope (Waffle.boardScope), a sheet with the sheets below it. A
// write stores the scope it compared, a dry run does not, All schematics removes it, and it is part of the
// ECO's undo step. A plan without a scope compares the stored one. Format 2 keeps it with the board.
{
  for(const m of ["shared/encoding-crypto/uuid-v7","undo-store","source-file","copper","format-2-codec","format-2-units","format-2-values","format-2-model"])
    require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const {declared}=require("../support/declared-edit.cjs");
  const p=A.project("Two boards",WaffleParts.catalogue),[sch,pcb]=p.documents;
  const cart=A.sheet("schematic","Cartridge"),power=A.sheet("schematic","Cartridge power"),pcb2=A.sheet("pcb","Cartridge board");
  p.documents.push(cart,power,pcb2);
  cart.items.push({id:A.id(),kind:"sheetsymbol",name:"Power",sheet:power.id,x:100,y:0,w:20,h:20,entries:[]});
  for(const [sheet,n] of [[sch,3],[cart,2],[power,1]])for(let k=0;k<n;k++)W.placePart(p,{sheet:sheet.id,def:"std-r",x:15.24*k,y:0});
  const refs=b=>parts(b).map(i=>i.ref).sort(),sheetRefs=d=>parts(d).map(i=>i.ref).sort();
  E.update(p,{board:pcb.id,scope:sch.id});
  assert.deepEqual(pcb.sync.scope,[sch.id],"a write stores its scope");
  assert.deepEqual(refs(pcb),sheetRefs(sch));
  E.update(p,{board:pcb2.id,scope:"Cartridge",dryRun:true});
  assert.equal(pcb2.sync?.scope,undefined,"a dry run stores nothing");
  const r=E.update(p,{board:pcb2.id,scope:"Cartridge"}).report;
  assert.ok(r.scopeChanged);assert.deepEqual(pcb2.sync.scope,[cart.id]);
  assert.deepEqual(refs(pcb2),[...sheetRefs(cart),...sheetRefs(power)].sort(),"a sheet's scope holds the sheets below it");
  assert.deepEqual(A.boardScope(p,pcb2),[cart.id]);assert.deepEqual([...A.boardSheets(p,pcb2)].sort(),[cart.id,power.id].sort());
  const stored=E.plan(p,{board:pcb2.id});
  assert.deepEqual(stored.scope,[cart.id],"a plan without a scope compares the stored one");assert.equal(stored.changes.length,0);
  // No stored scope ("*") is every sheet no other board's stored scope claims, so the boards never ask for each other's parts.
  assert.equal(byAction(E.plan(p,{board:pcb2.id,scope:"*"}),"addComponent").length,0,"* leaves out the sheets Board layout claims");
  delete pcb.sync.scope;
  assert.deepEqual([...A.boardSheets(p,pcb)],[sch.id]);
  const unscoped=E.plan(p,{board:pcb.id});
  assert.equal(unscoped.scope,"*");assert.equal(unscoped.changes.filter(c=>c.selected).length,0,"an unscoped board leaves out the sheets Cartridge board claims");
  pcb2.sync.scope=[cart.id,sch.id];
  assert.equal(A.boardSheets(p,pcb).size,0);assert.equal(byAction(E.plan(p,{board:pcb.id}),"addComponent").length,0,"a board left with no sheet plans nothing to add");
  pcb2.sync.scope=[cart.id];pcb.sync.scope=[sch.id];
  // Executing stores a new scope even with nothing to change: how a board already in sync gets one.
  delete pcb2.sync.scope;
  const again=E.execute(p,E.plan(p,{board:pcb2.id,scope:cart.id}));
  assert.equal(again.applied,0);assert.ok(again.scopeChanged);assert.deepEqual(pcb2.sync.scope,[cart.id]);
  assert.ok(!E.execute(p,E.plan(p,{board:pcb2.id})).scopeChanged,"the same scope is not written again");
  assert.ok(!E.execute(p,E.plan(p,{board:pcb2.id,scope:"*"}),[],{keepScope:true}).scopeChanged,"keepScope (import_netlist) leaves the scope");assert.deepEqual(pcb2.sync.scope,[cart.id]);
  // All schematics removes the scope, in the ECO's one undo step (the editor declares every document whole).
  const every=E.plan(p,{board:pcb2.id,scope:"*"});
  const cleared=declared(p,t=>{t.push(...p.documents.map(doc=>({doc,items:doc.items,fields:true})),{library:true},{fields:true});return E.execute(p,every,[]);},{label:"All schematics, nothing ticked"});
  assert.ok(cleared.scopeChanged);assert.equal(pcb2.sync?.scope,undefined,"All schematics removes the scope");
  E.execute(p,stored);
  // Boards without a stored scope share the sheets (Waffle.boardExpects): a populated one leaves out the parts the
  // other holds; an empty one shares nothing and takes every part.
  delete pcb.sync.scope;delete pcb2.sync.scope;
  assert.deepEqual([byAction(E.plan(p,{board:pcb.id}),"addComponent").length,byAction(E.plan(p,{board:pcb2.id}),"addComponent").length],[0,0],"neither board asks for the other's parts");
  const spare=A.sheet("pcb","Spare board");p.documents.push(spare);
  assert.equal(byAction(E.plan(p,{board:spare.id}),"addComponent").length,6,"an empty board takes every part");
  p.documents.pop();pcb.sync.scope=[sch.id];pcb2.sync.scope=[cart.id];
  // A deleted sheet leaves the scope; with none left the board implements every sheet again.
  assert.deepEqual(A.boardScope({...p,documents:p.documents.filter(d=>d!==cart)},pcb2),"*");
  // Format 2 keeps the scope in the board's settings.
  const M=WaffleFormat2Model,F2=WaffleFormat2;
  const file=M.fromEditor(p).files.map(f=>M.parse(F2.serialize(f.file))).find(f=>f.header.id===pcb2.id);
  assert.deepEqual(M.document(file).sync.scope,[cart.id],"Format 2 round trip");
  console.log("PASS board scope: stored on write, not on a dry run, subtrees, default plan, cleared by All schematics in one undo step, deleted sheets, Format 2");
}

// P0-14: ECO never silently swallows hierarchy compilation errors into a broken flat fallback.
{
  const p=WaffleParts.example(),pcb=p.documents.find(d=>d.kind==="pcb");
  const orig=WaffleHierarchy.compileCached;
  WaffleHierarchy.compileCached=()=>{throw Error("simulated hierarchy failure");};
  try{
    assert.throws(()=>E.plan(p,{board:pcb.id}),/simulated hierarchy failure/,"ECO propagates hierarchy errors");
  }finally{WaffleHierarchy.compileCached=orig;}
  console.log("PASS P0-14: ECO propagates hierarchy compilation errors");
}
