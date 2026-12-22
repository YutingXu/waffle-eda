"use strict";

// A pour whose island settings alone change (Remove dead copper, Min island area, Min primitive:
// polygon-pour.js ISLAND_SETTINGS) keeps its preparation: it stands, or is mended with the rows
// that changed beside it, and only the island tests run with the new settings. Each change must give
// the copper, links and arcs of a full repour, and must change the copper (else it shows nothing).
// A change of a setting the preparation reads (here the clearance) still prepares the pour in full.
const assert=require("node:assert/strict");
for(const name of ["model","parts","spatial","pcb-appearance","pcb-pours","pcb-text-rich","pcb-text","vectorize",
  "stackup","net-intent","signals","query","rules","project-rules","viastack","board-shape","polygon-pour","undo-store"])
  require(require("../support/app-source-paths.cjs").appFile(name+".js"));
try{require("../../app/engine-core.js");}catch{/* the JS core uses the same integer predicates */}

const A=Waffle,P=WafflePolygonPour,I=P._internal;
const box=(x,y,X,Y)=>[[x,y],[X,y],[X,Y],[x,Y]];
const via=(id,x,y,net="SIG")=>({kind:"via",id,layer:"Multi",x,y,net,diameter:1.1,drill:.45});
const loop=(id,x,y,X,Y,width=.3)=>({id,kind:"track",layer:"Top",net:"SIG",width,points:[[x,y],[X,y],[X,Y],[x,Y],[x,y]]});
const project=A.project("Island settings"),doc=project.documents.find(d=>d.kind==="pcb");
const defs=new Map(project.library.map(d=>[d.id,d]));
// The pour: GND over the board, anchored by a GND via. Closed SIG track loops cut islands out of it
// that touch nothing of its net: a large one (about 20 mm²) and a small one (about 0.7 mm a side,
// under a millimetre: Min primitive drops an island whose box is narrower than it both ways). A
// second pour of another net is poured after it, so the first one's copper is earlier copper to it.
doc.outline=box(0,0,60,40);
doc.items=[
  Object.assign(P.make(box(1,1,59,39),{layer:"Top",net:"GND",clearance:.2,pourIndex:0,removeDeadCopper:false,arcApproximation:.008}),{id:"pour"}),
  Object.assign(P.make(box(40,25,58,38),{layer:"Top",net:"VCC",clearance:.2,pourIndex:1,removeDeadCopper:false,arcApproximation:.008}),{id:"later"}),
  via("anchor",30,20,"GND"),via("vcc",50,30,"VCC"),
  loop("large",5,5,10,10),loop("small",15,5,16.4,6.4),
  via("mover",35,10)
];
doc.pcbDrawing={pours:[],annotations:{}};
const find=id=>doc.items.find(i=>i.id===id);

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
const of=(regions,id)=>JSON.stringify(regions.filter(x=>x.polygon===id));
// One job: the edit, a refill with the sessions, stored as the editor stores it, and a full repour
// of the same board to compare with. Returns how each pour was prepared, and its copper before.
function refill(name,ids,change){
  const before=ids?ids.map(id=>I.itemBox(find(id),defs)):null,was=doc.pcbDrawing.pours;
  change?.();
  job(ids,ids?[...before,...ids.map(id=>I.itemBox(find(id),defs))]:null);
  const result=P.repourAll(doc,defs,{project,reuse:false,area});
  assert.equal(result.failed.length,0,name);
  doc.pcbDrawing.pours=result.regions;
  const exact=P.repourAll(doc,defs,{project,reuse:false});
  for(const p of doc.items)if(p.kind==="polygon")
    assert.ok(of(result.regions,p.id)===of(exact.regions,p.id),name+": pour "+p.id+" differs from a full repour");
  return {how:id=>result.stats.polygons[id]?.preparedItems||{},changed:id=>of(was,id)!==of(result.regions,id)};
}
const kept=h=>h.stands===true||h.mended===true;
const set=(k,v)=>()=>{find("pour")[k]=v;};

refill("first fill",null);
let r=refill("a via moves",["mover"],()=>{find("mover").x+=.5;});
assert.ok(kept(r.how("pour")),"the harness mends or stands a pour: "+JSON.stringify(r.how("pour")));

// Each island setting, on its own and with a row changed beside it in the same job.
const steps=[
  ["remove dead copper",set("removeDeadCopper",true)],
  ["keep dead copper",set("removeDeadCopper",false)],
  ["min island area drops the small island",set("islandAreaThreshold",1)],
  ["min island area drops the large island",set("islandAreaThreshold",30)],
  ["min island area off",set("islandAreaThreshold",0)],
  ["min primitive drops the small island",set("minPrimLength",1)],
  ["min primitive back",set("minPrimLength",.0762)],
];
for(const [name,change] of steps){
  r=refill(name,["pour"],change);
  assert.ok(r.changed("pour"),name+": the setting changes the pour's copper");
  assert.ok(kept(r.how("pour")),name+": the pour keeps its preparation ("+JSON.stringify(r.how("pour"))+")");
}
for(const [name,change] of steps){
  r=refill(name+", a via moved too",["pour","mover"],()=>{change();find("mover").y+=.3;});
  assert.ok(kept(r.how("pour")),name+" with a via: the pour is mended ("+JSON.stringify(r.how("pour"))+")");
}
// Several island settings at once.
r=refill("all three",["pour"],()=>{const p=find("pour");p.removeDeadCopper=true;p.islandAreaThreshold=1;p.minPrimLength=1;});
assert.ok(r.changed("pour")&&kept(r.how("pour")));
// A setting the preparation reads: the pour is prepared in full.
r=refill("clearance",["pour"],set("clearance",.25));
assert.ok(r.changed("pour"));
assert.equal(r.how("pour").full,"other-settings","a changed clearance prepares the pour in full");
// The outline: the pour itself changed.
r=refill("outline",["pour"],()=>{find("pour").points=box(1,1,58,39);});
assert.equal(r.how("pour").full,"other-settings");
console.log("pour-island-settings: "+(2*steps.length+3)+" island-setting refills equal full repours and keep their preparation");
