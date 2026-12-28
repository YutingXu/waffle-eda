"use strict";

// A refilled pour whose holder lists what changed prepares only the changed rows again (polygon-pour.js
// prepareSteps: mending) and writes what they give over what they gave before. The task must be the
// one a preparation from every row makes: after each job the copper of every pour, its links and
// arcs equal a full repour's.
// Covered here: an obstacle, a relief (its spokes and what can cut them), a direct anchor and a
// part's pads moved; a pour last prepared several jobs ago mended with every row changed since; and
// the changes a mend must leave to a full preparation (a row that starts or stops giving shapes, a
// deleted row, a job that lists nothing, a holder with a gap in its log, the board shape, the power
// path an automatic connect style reads).
const assert=require("node:assert/strict");
for(const name of ["model","parts","spatial","pcb-appearance","pcb-pours","pcb-text-rich","pcb-text","vectorize",
  "stackup","net-intent","signals","query","rules","project-rules","viastack","board-shape","polygon-pour","undo-store"])
  require(require("../support/app-source-paths.cjs").appFile(name+".js"));
try{require("../../app/engine-core.js");}catch{/* the JS core uses the same integer predicates */}

const A=Waffle,P=WafflePolygonPour,I=P._internal;
const box=(x,y,X,Y)=>[[x,y],[X,y],[X,Y],[x,Y]];
const via=(id,x,y,net="SIG")=>({kind:"via",id,layer:"Multi",x,y,net,diameter:1.1,drill:.45});
const pour=(id,points,settings)=>Object.assign(P.make(points,{layer:"Top",removeDeadCopper:false,arcApproximation:.008,...settings}),{id});
const project=A.project("Mended pours"),doc=project.documents.find(d=>d.kind==="pcb");
const chip={id:"chip-def",name:"Chip",footprint:{pads:[{number:"1",x:-.8,y:0,w:.7,h:.9,shape:"rect",layer:"Top"},{number:"2",x:.8,y:0,w:.7,h:.9,shape:"rect",layer:"Top"}],shapes:[]}};
project.library.push(chip);
const defs=new Map(project.library.map(d=>[d.id,d]));
// upper: vias of its net get relief spokes, pads too. lower: poured after it, inside it, another net.
// far: a small pour on the other side that few rows reach. under: the other side, poured after it,
// where the part gives nothing.
doc.outline=box(0,0,90,64);
doc.items=[
  pour("upper",box(1,1,89,63),{net:"GND",clearance:.3,pourIndex:0,viaConnectStyle:"relief",removeDeadCopper:true}),
  pour("lower",box(30,20,70,50),{net:"VCC",clearance:.16,pourIndex:1}),
  pour("far",box(2,54,12,62),{net:"SIG",layer:"Bottom",pourIndex:2}),
  pour("under",box(1,1,89,63),{net:"NET5",layer:"Bottom",pourIndex:3,connectStyle:"auto"}),
  via("obstacle",47.5,33.1),via("thermal",20.2,30.4,"GND"),via("direct",50.3,40.2,"VCC"),via("near-far",7,58,"GND"),
  {id:"chip",kind:"part",def:chip.id,x:60,y:12,angle:0,ref:"U1",pinNets:{"1":"GND","2":"SIG"}}
];
for(let y=6;y<=58;y+=4)for(let x=6;x<=84;x+=4){
  if(Math.hypot(x-47,y-33)<4||Math.hypot(x-20,y-30)<4||Math.hypot(x-50,y-40)<4||Math.hypot(x-60,y-12)<4||x<14&&y>52)continue;
  doc.items.push(via("via-"+x+"-"+y,x+(y%3)*.11,y+(x%3)*.13,(x+y)%8?"SIG":"GND"));
}
doc.pcbDrawing={pours:[],annotations:{}};
const find=id=>doc.items.find(i=>i.id===id);
// The small pour takes its clearance from the board's rules.
find("far").clearance=null;

// The holder (live-pour-worker.js refill): each job's changed rows, the rows the rules kit adds, a log.
const area={sessions:new Map(),dirtyBoxes:null,changedItems:null},table=I.scopeTable();
const hold={log:null,unlisted:false};let jobs=0;
function job(ids,boxes){
  area.changedItems=ids?new Set(ids):null;area.dirtyBoxes=ids?boxes:null;
  delete area.narrowed;delete area.since;
  const changed=area.changedItems,items=new Map();
  if(changed)for(const i of doc.items)if(changed.has(i.id))items.set(i.id,i);
  const touched=I.scopeTouched(table,doc,defs,project,changed?{ids:changed,items}:null);
  if(touched){for(const id of touched)changed.add(id);area.narrowed=true;}
  I.logJob(hold,area,++jobs,doc,defs,id=>{const k=doc.items.findIndex(i=>i.id===id);return k<0?null:k;});
}
let steps=0,followed=0,listedPlaces=0;
// A mended task tells the solve worker that keeps its pour's plan which places changed since it was
// last sent (polygon-pour.js repourParallel follow): every place whose shape differs from the task as
// sent must be listed. Before each job each pour's task is sent as a refill sends it; after it, its
// shapes are compared with the ones sent.
const core=I.core;
function sendTasks(){
  const out=new Map();
  for(const [id,s] of area.sessions){const t=s.prepared?.kept?.task;if(!t)continue;I.follow(t,{stage:1});out.set(id,{task:t,digests:core.shapeDigests(t.shapes)});}
  return out;
}
function checkSent(name,sent){
  for(const [id,s] of area.sessions){
    const t=s.prepared?.kept?.task,was=sent.get(id);if(!t||!was||was.task!==t)continue;
    const now=core.shapeDigests(t.shapes),listed=new Set(t.changes||[]);
    assert.equal(now.length,was.digests.length,name+": pour "+id+" kept its task's length");
    for(let j=0;j<now.length/2;j++)if(now[2*j]!==was.digests[2*j]||now[2*j+1]!==was.digests[2*j+1])
      assert.ok(t.changesLost||listed.has(j),name+": pour "+id+" changed place "+j+" without listing it");
    const next=I.follow(t,{stage:1});
    assert.ok(t.changesLost||next.base!=null&&next.changed.length===listed.size,name+": the next send carries the places");
    followed++;listedPlaces+=listed.size;
  }
}
// A kept shape lives in a packed columnar ShapeStore, and what is remembered about it is held by
// the store. So: a place no changed row wrote keeps its slot offset and bytes; a refill hashes only
// slots it had not hashed; and what a preparation held before a refill reads the same after it.
const storeWords=(T,k)=>[T.cls(k),T.sign(k),T.hatch(k),...T.ring(k),"tags",...(T.tags(k)||[])].join();
let keptShapes=0,hashedOnce=0;
function keptBefore(){
  const out=new Map();
  for(const [id,s] of area.sessions){
    const k=s.prepared;if(!k?.kept)continue;
    const T=k.kept.task.shapes,snap=[];
    for(let j=0;j<T.length;j++)snap.push({buf:T.buf,off:T.off[j],n:T.ringWords(j),flags:T.flags[j],words:storeWords(T,j)});
    out.set(id,{kept:k,T,snap,table:k.arcs,arcs:Array.from(k.arcs)});
  }
  return out;
}
function checkKept(name,before,result){
  for(const [id,s] of area.sessions){
    const k=s.prepared,was=before.get(id);if(!k?.kept)continue;
    const T=k.kept.task.shapes;
    assert.ok(T instanceof core.ShapeStore,name+": pour "+id+" keeps its shapes in a ShapeStore");
    keptShapes+=T.length;
    if(!was)continue;
    for(let j=0;j<was.snap.length;j++){
      const o=was.snap[j],tg=(o.flags&2)!==0,w=core.wordsFromBuf(o.buf,o.off,o.n,tg,tg,0);
      const got=[o.flags>>>3,(o.flags&1)?-1:1,(o.flags&4)!==0,...w.subarray(0,o.n),"tags",...(tg?w.subarray(o.n,o.n+(o.n>>1)):[])].join();
      assert.equal(got,o.words,name+": pour "+id+": the shapes held before read the same");
    }
    assert.deepEqual(Array.from(was.table),was.arcs,name+": pour "+id+": the arc table held before reads the same");
    const how=result.stats.polygons[id]?.preparedItems||{};
    if(was.kept!==k||!how.mended&&!how.stands)continue;
    let fresh=0,same=0;
    for(let j=0;j<T.length;j++){
      const o=was.snap[j];
      if(o&&T.off[j]===o.off&&T.flags[j]===o.flags&&T.ringWords(j)===o.n)same++;
      else fresh+=T.ringWords(j)/2;
    }
    assert.ok(how.stands?same===T.length:same>0,name+": pour "+id+" keeps the shapes no changed row gave");
    const hashed=result.stats.polygons[id].area?.stage1?.indexedPrimitives;
    if(how.mended&&hashed!=null){assert.ok(hashed<=fresh,name+": pour "+id+" hashed "+hashed+" vertices, "+fresh+" are of new shapes");hashedOnce++;}
  }
}
// One job: the edit, a refill of `only` (every pour without it) with the sessions, stored as the
// editor stores it, and a full repour of the same board to compare with.
function refill(name,ids,change,only){
  const sent=sendTasks(),held=keptBefore();
  const before=ids?ids.map(id=>find(id)).filter(Boolean).map(i=>I.itemBox(i,defs)):null;
  change?.();
  job(ids,ids?[...before,...ids.map(id=>find(id)).filter(Boolean).map(i=>I.itemBox(i,defs))]:null);
  const result=P.repourAll(doc,defs,{project,reuse:false,area,...(only?{only}:{})});
  assert.equal(result.failed.length,0,name);
  doc.pcbDrawing.pours=result.regions;
  const exact=P.repourAll(doc,defs,{project,reuse:false});
  const of=(r,id)=>JSON.stringify(r.regions.filter(x=>x.polygon===id));
  for(const p of doc.items)if(p.kind==="polygon"&&(!only||only.includes(p.id)))
    assert.ok(of(result,p.id)===of(exact,p.id),name+": pour "+p.id+" differs from a full repour");
  checkSent(name,sent);checkKept(name,held,result);
  steps++;
  return id=>result.stats.polygons[id]?.preparedItems||{};
}
const move=(id,dx,dy)=>()=>{const i=find(id);i.x+=dx;i.y+=dy;};

refill("first fill",null);
let how=refill("an obstacle moves",["obstacle"],move("obstacle",.4,-.3));
assert.equal(how("lower").mended,true,"an obstacle that moved gives as many shapes as before: mended");
assert.equal(how("lower").rebuilt,1);
assert.equal(how("upper").mended,true);
assert.equal(how("far").stands,true,"a pour the via does not reach stands");
// A relief: its land's gap, its four spokes and their probes move, and so does what can cut them.
how=refill("a relief moves",["thermal"],move("thermal",.9,.7));
assert.equal(how("upper").mended,true,"the relief's spokes are written over the ones it had");
// An obstacle beside one of its spokes cuts into the spoke's side: where it lies decides how much of
// the spoke is drawn (stage 3 cuts the spokes with the obstacles over them, job.spokes.env).
const cutter="via-26-26",spokes=()=>JSON.stringify(doc.pcbDrawing.pours.filter(r=>r.polygon==="upper"));
assert.equal(find(cutter).net,"SIG");
how=refill("a relief moves beside an obstacle",["thermal"],()=>{const t=find("thermal"),o=find(cutter);t.x=o.x-.7;t.y=o.y-.9;});
assert.equal(how("upper").mended,true);
let cut=spokes();
how=refill("the obstacle moves a little over the spoke",[cutter],move(cutter,.01,-.04));
assert.equal(how("upper").mended,true,"an obstacle over a spoke before and after takes the same place among what can cut it");
assert.notEqual(spokes(),cut,"the spoke is cut elsewhere");
how=refill("and back",[cutter],move(cutter,-.01,.04));
assert.equal(spokes(),cut);
how=refill("the obstacle beside a relief moves",[cutter],move(cutter,.3,.25));
assert.equal(how("upper").mended,true);
assert.notEqual(spokes(),cut,"the obstacle lets the spoke through");
how=refill("the obstacle leaves the relief",[cutter],move(cutter,2.2,1.6));
assert.equal(how("upper").mended,true,"what can cut the spokes is read again when an obstacle leaves them");
how=refill("the obstacle comes back",[cutter],move(cutter,-2.5,-1.85));
assert.equal(how("upper").mended,true);
assert.equal(spokes(),cut,"and cuts the spoke as before");
// A direct anchor of the later pour, and an obstacle to the earlier one.
how=refill("a direct anchor moves",["direct"],move("direct",-.6,.5));
assert.equal(how("lower").mended,true,"the anchor is written into a copy of the anchor list");
assert.equal(how("upper").mended,true);
// A part: a relief pad of the upper pour's net and an obstacle pad; nothing to the pours under it,
// one of which reads the power path of its net for its connect style.
how=refill("a part moves",["chip"],move("chip",1.1,.6));
assert.equal(how("upper").mended,true);
assert.equal(how("under").stands,true,"a surface-mount part gives the other side nothing");
how=refill("a part turns",["chip"],()=>{find("chip").angle=90;});
assert.equal(how("upper").mended,true);
// Two rows in one job, and two jobs before one pour is refilled: the pour left out is mended with
// every row changed since it was prepared.
how=refill("two rows move",["obstacle","direct"],()=>{move("obstacle",-.3,.2)();move("direct",.3,-.2)();});
assert.equal(how("lower").mended,true);assert.equal(how("lower").rebuilt,2);
refill("a row moves while a pour waits",["obstacle"],move("obstacle",.5,.5),["upper","under","far"]);
how=refill("another row moves, the pour is refilled",["direct"],move("direct",.2,.3));
assert.equal(how("lower").mended,true,"the pour that waited is mended");
assert.equal(how("lower").rebuilt,2,"with the row of the job it missed and the row of this one");
// What a mend leaves to a full preparation.
how=refill("a via changes net",["obstacle"],()=>{find("obstacle").net="VCC";});
assert.equal(how("lower").full,"count","a row that gives another number of shapes: from every row");
how=refill("and back",["obstacle"],()=>{find("obstacle").net="SIG";});
assert.equal(how("lower").full,"count");
how=refill("a via arrives",["new-via"],()=>{doc.items.push(via("new-via",44.2,27.3));});
assert.equal(how("lower").full,"new-giver","a row that gave nothing has no place in the lists");
assert.equal(how("far").stands,true);
how=refill("the new via moves",["new-via"],move("new-via",.3,.3));
assert.equal(how("lower").mended,true,"the row has a place after a full preparation");
how=refill("a via is deleted",["new-via"],()=>{doc.items.splice(doc.items.indexOf(find("new-via")),1);});
assert.equal(how("lower").full,"removed");
how=refill("a job that lists nothing",null,move("obstacle",.1,.1));
assert.equal(how("lower").mended,undefined,"no list of changed rows: every row is read");
how=refill("a listed job after it",["obstacle"],move("obstacle",.1,-.2));
assert.equal(how("lower").mended,true,"the log begins again with the job after");
// A gap in the log (anything but rows reached the holder): nothing prepared before it is mended.
hold.unlisted=true;
how=refill("after something unlisted",["obstacle"],move("obstacle",-.2,.1));
assert.equal(how("lower").full,"unlisted");
how=refill("the next job",["obstacle"],move("obstacle",.2,.1));
assert.equal(how("lower").mended,true);
// The board shape's cutouts are cut from every pour, and are in no row: with another board shape a
// pour neither stands (the part gives the pour under it nothing) nor is mended.
{
  const S=WaffleBoardShape,ring=pts=>pts.map((q,k)=>S.line(q,pts[(k+1)%pts.length]));
  const under=()=>JSON.stringify(doc.pcbDrawing.pours.filter(r=>r.polygon==="under")),whole=under();
  doc.boardShape={version:1,contour:ring(doc.outline),cutouts:[ring(box(40,5,44,9))],sig:S.signature(doc.outline)};
  assert.equal(S.holes(doc).length,1,"the board has a cutout");
  how=refill("a part moves on a board with a new cutout",["chip"],move("chip",.2,.2));
  assert.equal(how("under").full,"board-shape");assert.equal(how("upper").full,"board-shape");
  assert.notEqual(under(),whole,"the cutout is cut from the pour under the part");
  how=refill("the part moves again",["chip"],move("chip",.2,-.1));
  assert.equal(how("upper").mended,true);assert.equal(how("under").stands,true);
}
// The spokes move far away, then an obstacle comes to cut one where they are now: what is over a
// spoke is asked of the spokes as they are (the grid kept for the question is made again).
{
  const t=find("thermal"),c=find(cutter),copper=()=>JSON.stringify(doc.pcbDrawing.pours.filter(r=>r.polygon==="upper"));
  how=refill("an obstacle moves (the grid of spokes is asked)",["obstacle"],move("obstacle",.1,.1));
  assert.equal(how("upper").mended,true);
  how=refill("the relief moves far",["thermal"],()=>{t.x=10.5;t.y=56.5;});
  assert.equal(how("upper").mended,true);
  const open=copper();
  how=refill("an obstacle comes to cut its spoke",[cutter],()=>{c.x=t.x+.7;c.y=t.y+.9;});
  assert.equal(how("upper").mended,true);
  const shut=copper();
  how=refill("and leaves",[cutter],()=>{c.x=26;c.y=26.3;});
  assert.equal(how("upper").mended,true);
  assert.notEqual(shut,open);
}
// The power path of a net (an automatic connect style reads it from the parts on the net, wherever
// they lie): a part on the other side with three pins on the net makes it one, and every pad of the
// net in the pour connects directly. That part gives the pour nothing before or after, and the pour
// neither stands nor is mended.
{
  const quad={id:"quad-def",name:"Quad",footprint:{pads:[0,1,2,3].map(k=>({number:String(k+1),x:-1.5+k,y:0,w:.5,h:.9,shape:"rect",layer:"Bottom"})),shapes:[]}};
  const three={id:"three-def",name:"Three",footprint:{pads:[0,1,2].map(k=>({number:String(k+1),x:-1+k,y:0,w:.5,h:.9,shape:"rect",layer:"Top"})),shapes:[]}};
  project.library.push(quad,three);defs.set(quad.id,quad);defs.set(three.id,three);
  const copper=()=>JSON.stringify(doc.pcbDrawing.pours.filter(r=>r.polygon==="under"));
  refill("parts on the automatic pour's net",["quad","driver"],()=>{
    doc.items.push({id:"quad",kind:"part",def:quad.id,x:40,y:10,angle:0,ref:"R7",layer:"Bottom",pinNets:{"1":"NET5","2":"NET5","3":"SIG","4":"SIG"}},
      {id:"driver",kind:"part",def:three.id,x:70,y:44,angle:0,ref:"U9",pinNets:{"1":"SIG","2":"SIG","3":"SIG"}});
  });
  how=refill("the part in the pour moves",["quad"],move("quad",.6,.4));
  assert.equal(how("under").mended,true,"the part's pads are mended while the net's power path is the same");
  const relief=copper();
  how=refill("the other side's part joins the net",["driver"],()=>{find("driver").pinNets={"1":"NET5","2":"NET5","3":"NET5"};});
  assert.equal(how("under").full,"power","a net that becomes a power path: prepared from every row ("+JSON.stringify(how("under"))+")");
  assert.notEqual(copper(),relief,"the pads of a power path connect directly");
  how=refill("the part in the pour moves again",["quad"],move("quad",.4,-.3));
  assert.equal(how("under").mended,true);
  how=refill("the other side's part leaves the net",["driver"],()=>{find("driver").pinNets={"1":"SIG","2":"SIG","3":"SIG"};});
  assert.equal(how("under").full,"power");
  how=refill("the other side's part moves",["driver"],move("driver",.5,.5));
  assert.equal(how("under").stands,true,"a part on the other side that changes nothing");
}
// A relief is deleted and another arrives in the same job: the copper's islands may be the ones they
// were, joined to as many anchors, and their links name the new via.
{
  const gone=find("via-30-10");
  assert.equal(gone.net,"GND");
  how=refill("a relief is deleted and another added",["via-30-10","swap"],()=>{doc.items.splice(doc.items.indexOf(gone),1);doc.items.push(via("swap",34.3,12.2,"GND"));});
  assert.ok(doc.pcbDrawing.pours.some(r=>r.polygon==="upper"&&r.links.some(l=>l[0]==="swap")),"the copper links to the new via");
  assert.ok(!doc.pcbDrawing.pours.some(r=>r.links.some(l=>l[0]==="via-30-10")),"and not to the deleted one");
  how=refill("the new relief moves",["swap"],move("swap",.3,.2));
  assert.equal(how("upper").mended,true);
  // The same in a pour without spokes, whose islands the refill keeps where it can: an island joined
  // to as many anchors as before holds the same link numbers, and they name another via.
  refill("a second direct anchor",["vcc-a"],()=>{doc.items.push(via("vcc-a",36.3,24.2,"VCC"));});
  const linked=()=>doc.pcbDrawing.pours.filter(r=>r.polygon==="lower").flatMap(r=>r.links.map(l=>l[0])).sort().join();
  assert.equal(linked(),"direct,vcc-a");
  how=refill("a direct anchor is deleted and another added",["direct","vcc-b"],()=>{doc.items.splice(doc.items.indexOf(find("direct")),1);doc.items.push(via("vcc-b",62.1,44.3,"VCC"));});
  assert.equal(linked(),"vcc-a,vcc-b","the island's links name the vias there are");
  refill("the first one is back",["direct"],()=>{doc.items.push(via("direct",50.3,40.2,"VCC"));});
}
// The rule set is part of what a kept preparation is of: under another one no row keeps what it
// gave, whatever the job lists.
{
  const gap=()=>WaffleRules.stored(doc,project).list.find(r=>r.type==="clearance").gap;
  const far=()=>JSON.stringify(doc.pcbDrawing.pours.filter(r=>r.polygon==="far")),narrow=far(),was=gap();
  WaffleProjectRules.edit(project,book=>{for(const r of book.list)if(r.type==="clearance")r.gap=was+.25;});
  assert.equal(gap(),was+.25,"the board reads the edited rule");
  how=refill("a row moves under another clearance rule",["near-far"],move("near-far",.1,.1));
  assert.ok(!how("far").mended&&!how("far").stands&&how("far").reused===0,"every row is prepared again: "+JSON.stringify(how("far")));
  assert.notEqual(far(),narrow,"the pour keeps the wider clearance");
  WaffleProjectRules.edit(project,book=>{for(const r of book.list)if(r.type==="clearance")r.gap=was;});
  refill("the rule as it was",["near-far"],move("near-far",-.1,-.1));
  assert.equal(far(),narrow);
}
// A refill that fails after the pour was prepared. The preparation was mended in place, so what the
// pour's session held (the solution of the preparation before) must not serve the next refill: the
// pour holds no session until a refill of it has finished.
{
  const solve=core.solve;
  let failing=true;
  core.solve=function(task,...rest){if(failing&&task.shapes?.length>50){failing=false;throw Error("solve failed (test)");}return solve.call(this,task,...rest);};
  const before=I.itemBox(find("obstacle"),defs);
  move("obstacle",.7,.4)();
  job(["obstacle"],[before,I.itemBox(find("obstacle"),defs)]);
  const broken=P.repourAll(doc,defs,{project,reuse:false,area});
  core.solve=solve;
  assert.ok(broken.failed.length>0,"a pour's solve failed");
  doc.pcbDrawing.pours=broken.regions;
  for(const f of broken.failed)assert.ok(!area.sessions.has(f.id),"the failed pour "+f.id+" holds no session");
  how=refill("a row far away moves after a failed refill",["near-far"],move("near-far",.2,.1));
  how=refill("and the obstacle moves again",["obstacle"],move("obstacle",-.2,.1));
}
// Two preparations that begin with the same one: the first is abandoned half way (an edit came), and in
// the other order both run at once, their steps taking turns. Each appends its own arcs after the ones
// they share, so each must have a table of its own from there.
{
  const table=()=>area.sessions.get("upper").prepared;
  const from=table(),upper=find("upper"),plain=from.arcs.slice();
  assert.ok(plain.length>300,"the pour has true arcs: "+plain.length/3);
  const idle=Array.from({length:14},(_,k)=>({kind:"track",id:"idle-"+k,layer:"Bottom",net:"SIG",points:[[1,1],[2,1]],width:.1}));
  const steps=change=>{
    // (rows that give the pour nothing between the others: a preparation pauses every so many rows)
    const d={...doc,items:doc.items.flatMap(i=>[i.net==="SIG"&&i.kind==="via"?{...i,x:i.x+change}:i,...idle])};
    const a={sessions:area.sessions,dirtyBoxes:[doc.outline.flat()],changedItems:new Set(d.items.filter(i=>i.net==="SIG"&&i.kind==="via").map(i=>i.id)),narrowed:true};
    const o=I.heldRules(d,{project,area:a});
    const g=I.prepareSteps(d,defs,upper,{...o,areaPrevious:from,slices:true}),alone=I.prepare(d,defs,upper,{...o,areaPrevious:{...from,arcs:plain}});
    return {g,alone,job:null};
  };
  const turn=x=>{const r=x.g.next();if(r.done)x.job=r.value;return !r.done;};
  const check=(x,label)=>{
    assert.deepEqual(Array.from(x.job.arcs),Array.from(x.alone.arcs),label+": the arc table");
    const listWords=T=>Array.from({length:T.length},(_,k)=>storeWords(T,k));
    assert.deepEqual(listWords(x.job.task.shapes),listWords(x.alone.task.shapes),label+": the task");
    assert.ok(x.job.stats.preparedItems.reused>50,label+": it keeps the shapes of the rows that stay");
    assert.deepEqual(Array.from(from.arcs),Array.from(plain),label+": the table both began with");
    assert.ok(x.job.arcs.length>plain.length,label+": it appended arcs");
  };
  const left=steps(.11);assert.ok(turn(left),"a preparation pauses among its rows");
  const next=steps(.17);while(turn(next));
  check(next,"after an abandoned preparation");
  const a=steps(.21),b=steps(.27);while(!a.job||!b.job)for(const x of [a,b])if(!x.job)turn(x);
  check(a,"beside another preparation");check(b,"beside another preparation");
  while(turn(left));check(left,"the abandoned one, had it gone on");
  // The next one takes up where the last left its table: no copy, the same values.
  const L=I.arcList(null);for(let k=0;k<500;k++)L.push(k,k+.5,1);
  const t=L.table(),one=I.arcList(t),two=I.arcList(t);one.push(-1,-1,-1);two.push(-2,-2,-2);
  const o=one.table(),w=two.table();
  assert.ok(o.buffer===t.buffer&&w.buffer!==t.buffer,"the room after a table is given to one");
  assert.deepEqual([o[1500],w[1500],o.length,w.length,t.length],[-1,-2,1503,1503,1500]);
  assert.deepEqual(Array.from(o.subarray(0,1500)),Array.from(t));assert.deepEqual(Array.from(w.subarray(0,1500)),Array.from(t));
}
// The packed task of kept shapes is the one of the same shapes held as arrays, with and without arcs.
{
  let packed=0;
  for(const s of area.sessions.values()){
    const t=s.prepared?.kept?.task;if(!t)continue;
    const plain={...t,shapes:[...t.shapes].map(e=>({cls:e.cls,ring:Int32Array.from(e.ring),sign:e.sign,tags:e.tags&&Int32Array.from(e.tags)}))};
    for(const previewOnly of [false,true]){
      const a=core.pack({...t,previewOnly}).task,b=core.pack({...plain,previewOnly}).task;
      assert.deepEqual(a.head,b.head);assert.deepEqual(a.data,b.data);packed+=a.nShapes;
    }
  }
  assert.ok(packed>400);
}
// A long run of small moves of every kind of row, each compared with a full repour.
{
  let seed=7;const r=()=>{seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};
  const movable=doc.items.filter(i=>i.kind==="via"||i.kind==="part").map(i=>i.id);
  let mended=0;
  for(let k=0;k<40;k++){
    const ids=[movable[Math.floor(r()*movable.length)]];if(r()<.25)ids.push(movable[Math.floor(r()*movable.length)]);
    const only=r()<.3?["upper","under"]:null;
    how=refill("random move "+k+" of "+ids,[...new Set(ids)],()=>{for(const id of new Set(ids))move(id,(r()-.5)*1.6,(r()-.5)*1.6)();},only);
    for(const id of ["upper","lower","under","far"])if(how(id).mended)mended++;
  }
  assert.ok(mended>30,"random moves were mended: "+mended);
}
// A refill lets go of the preparations it cannot build on before its first pour starts, not one by one
// as their pours get their turn (dropUnusable); the others stay for theirs.
{
  refill("before the settings change",null);
  const boxes=[];
  const changed=["upper","under","obstacle"];
  for(const id of changed)boxes.push(I.itemBox(find(id),defs));
  for(const id of ["upper","under"])find(id).arcApproximation=(+find(id).arcApproximation||.0125)+.001;
  move("obstacle",.1,.1)();
  for(const id of changed)boxes.push(I.itemBox(find(id),defs));
  job(changed,boxes);
  const g=I.liveWorkerSteps(doc,defs,{project,known:new Set(),failed:{},area,mirrorSignatures:new WeakMap()});
  let x=g.next();
  while(!x.done&&!x.value?.task)x=g.next();
  assert.ok(!x.done,"the first pour asks for its solve");
  assert.ok(!area.sessions.has("upper"),"the first pour is under way");
  assert.ok(area.sessions.get("under").prepared===null,"a later pour whose setting changed holds its old preparation no longer");
  assert.ok(area.sessions.get("lower").prepared&&area.sessions.get("far").prepared,"the others hold theirs");
  while(!x.done)x=x.value?.task?g.next(I.core.solve(x.value.task)):g.next();
  assert.deepEqual(x.value.failed,[]);
  const exact=P.repourAll(doc,defs,{project,reuse:false}).regions;
  assert.equal(JSON.stringify(x.value.drawing.pours),JSON.stringify(exact),"the refill equals a full repour");
  assert.ok(x.value.stats.polygons.lower.preparedItems.mended,"and mended what it kept");
}
// Multiple obstacles entering and leaving thermal-relief spokes in the same mend must keep sp.env
// sorted and exact (no stale pre-splice slot indices leaving ghost obstacles or missing cuts).
{
  const th=find("thermal"),sIds=["sp-in-1","sp-in-2","sp-out-1","sp-out-2"];
  doc.items.push(
    via("sp-in-1",th.x+0.95,th.y,"SIG"),via("sp-in-2",th.x-0.95,th.y,"SIG"),
    via("sp-out-1",th.x,th.y+2.8,"SIG"),via("sp-out-2",th.x,th.y-2.8,"SIG")
  );
  refill("multi-spoke setup",null);
  // Swap both inner obstacles out and both outer obstacles in during one single mend.
  how=refill("multi-spoke simultaneous swap",sIds,()=>{
    move("sp-in-1",2.2,0)();move("sp-in-2",-2.2,0)();
    move("sp-out-1",0,-1.85)();move("sp-out-2",0,1.85)();
  },["upper"]);
  assert.ok(how("upper").mended,"simultaneous 4-obstacle spoke swap was mended");
  // Move 3 obstacles back out while moving 1 back in during one mend.
  how=refill("multi-spoke 3-out 1-in",sIds,()=>{
    move("sp-in-1",-2.2,0)();move("sp-out-1",0,1.85)();move("sp-out-2",0,-1.85)();move("sp-in-2",-0.3,0)();
  },["upper"]);
  assert.ok(how("upper").mended,"simultaneous 3-out 1-in spoke edit was mended");
}
assert.ok(followed>50&&listedPlaces>50,"mended tasks listed their changed places: "+followed+" tasks, "+listedPlaces+" places");
assert.ok(keptShapes>1000&&hashedOnce>50,"kept shapes were checked: "+keptShapes+", mended pours whose hashing was: "+hashedOnce);
console.log("pour-mend: "+steps+" jobs, every refilled pour equals a full repour");
