"use strict";
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/library/component-swap.js");
for(const n of ["spatial","board-shape","pcb-draw","pcb-appearance","pcb-edit"])require(require("../support/app-source-paths.cjs").appFile(n+".js"));
const A=Waffle,S=WaffleSwap;
const fresh=()=>WaffleParts.example();
const defsOf=p=>new Map(p.library.map(d=>[d.id,d]));
const near=(a,b,m)=>assert.ok(Math.abs(a-b)<1e-6,(m||"")+" "+a+" vs "+b);
const nearP=(a,b,m)=>{near(a[0],b[0],m);near(a[1],b[1],m);};
const byRef=(d,r)=>d.items.find(i=>i.ref===r);
const padAt=(d,defs,ref,n)=>A.pins(byRef(d,ref),defs.get(byRef(d,ref).def),d.kind).find(p=>p.number===String(n)).at;
const clone=x=>JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------- swap two capacitors on the board
{
  const p=fresh(),[sch,pcb]=p.documents,defs=defsOf(p);
  const c1=clone(byRef(pcb,"C1")),c2=clone(byRef(pcb,"C2")),tracks=clone(pcb.items.filter(i=>i.kind==="track"));
  const pads={c1:[padAt(pcb,defs,"C1",1),padAt(pcb,defs,"C1",2)],c2:[padAt(pcb,defs,"C2",1),padAt(pcb,defs,"C2",2)]};
  const plan=S.planSwap(pcb,defs,[c1.id,c2.id]);
  assert.equal(plan.ok,true);assert.equal(plan.anchor,"centroid");assert.match(plan.message,/C1 ↔ C2/);
  assert.equal(JSON.parse(JSON.stringify(plan)).ops.length,2,"plans are plain JSON");
  S.apply(p,plan);
  nearP([byRef(pcb,"C1").x,byRef(pcb,"C1").y],[c2.x,c2.y],"C1 takes C2's place");nearP([byRef(pcb,"C2").x,byRef(pcb,"C2").y],[c1.x,c1.y]);
  assert.equal(byRef(pcb,"C1").angle,c2.angle);
  nearP(padAt(pcb,defs,"C1",1),pads.c2[0]);nearP(padAt(pcb,defs,"C2",2),pads.c1[1]);
  assert.deepEqual(byRef(pcb,"C1").pinNets,c1.pinNets,"nets stay with the component");assert.deepEqual(byRef(pcb,"C2").pinNets,c2.pinNets);
  assert.deepEqual(pcb.items.filter(i=>i.kind==="track"),tracks,"tracks are left as they are");
  assert.deepEqual(byRef(sch,"C1").x,94*1.27,"the schematic is untouched");
  A.validate(p);
}
// ---------------------------------------------------------------- centroid versus origin, side and text
{
  const p=fresh(),[,pcb]=p.documents;
  p.library.push({id:"off",name:"Offset part",prefix:"Q",footprint:{name:"OFF",shapes:[],pads:[{number:"1",x:2,y:0,w:1,h:1,drill:0,shape:"rect",angle:0},{number:"2",x:4,y:0,w:1,h:1,drill:0,shape:"rect",angle:0}]}});
  pcb.items.push({id:"q",kind:"part",def:"off",ref:"Q1",value:"Q",link:"lq",x:30,y:15,angle:90,layer:"Bottom",pinNets:{"1":"A","2":"B"},refAt:[1,2]});
  const defs=defsOf(p),r1=clone(byRef(pcb,"R1"));
  const centre=(item)=>{const b=A.bounds(A.itemPoints(item,defs.get(item.def),"pcb"));return [(b[0]+b[2])/2,(b[1]+b[3])/2];};
  const c={r:centre(byRef(pcb,"R1")),q:centre(byRef(pcb,"Q1"))};
  const swapped=S.apply(clone(p),S.planSwap(pcb,defs,["b-R1","q"]));let q=swapped.documents[1];
  for(const d of swapped.library)defs.set(d.id,d);   // the mirrored definitions the swap added
  nearP(centre(byRef(q,"Q1")),c.r,"bodies land on each other (centroid)");nearP(centre(byRef(q,"R1")),c.q);
  assert.equal(byRef(q,"R1").layer,"Bottom");assert.equal(byRef(q,"Q1").layer,undefined,"sides are exchanged");
  assert.equal(A.pcbMirror.rotation(byRef(q,"R1"),defs),A.pcbMirror.rotation(byRef(pcb,"Q1"),defs),"R1 stands as Q1 stood");assert.deepEqual(byRef(q,"Q1").refAt,[-1,2],"designator offsets turn over with the part");
  q=S.apply(clone(p),S.planSwap(pcb,defs,["b-R1","q"],{anchor:"origin",text:true,side:false})).documents[1];
  nearP([byRef(q,"Q1").x,byRef(q,"Q1").y],[r1.x,r1.y],"origin anchor");assert.equal(byRef(q,"R1").layer,undefined);
  assert.deepEqual(byRef(q,"R1").refAt,[1,2]);assert.equal(byRef(q,"Q1").refAt,undefined,"text offsets carried");
}
// ---------------------------------------------------------------- bottom parts of an imported board and of this one
{
  // The same drawing three ways: from the top, turned over left to right (a flip here) and top to bottom (imported).
  const pads=[[-2,-1.5],[2,-1.5],[-2,1]].map(([x,y],k)=>({number:String(k+1),x,y,w:.6+k/10,h:.6,shape:"rect",layer:"Top"})),turn=f=>A.pcbMirror.footprint({name:"L",shapes:[],pads:f(pads)});
  const def=(id,footprint,more)=>({id,name:id,prefix:"U",symbol:{pins:[],shapes:[]},footprint,...more});
  const make=()=>{const p=A.project("Sides",[]),d=p.documents.find(d=>d.kind==="pcb");
    p.library.push(def("top",{name:"L",shapes:[],pads}),def("ours",turn(p=>p),{mirrorOf:"top"}),def("read",turn(p=>p.map(q=>({...q,x:-q.x,y:-q.y})))),def("other",{name:"M",shapes:[],pads:clone(pads)}));
    d.items.push(...[["T1","top","Top",30],["B1","ours","Bottom",30],["B2","read","Bottom",30],["B3","read","Bottom",217.5]].map(([ref,def,layer,angle],k)=>({id:ref,kind:"part",def,ref,value:"",x:20*k+10,y:10,angle,layer,refAt:[1,2],boardLabels:[{field:"ref",text:ref,at:[1,2],angle:10,layer:layer==="Top"?"Silk":"Bottom silk",size:1}],pinNets:{}})));
    return [p,d];};
  // Where a part has its three pads, from its first; the same for equal drawings that stand the same way.
  const stands=(p,ref)=>{const at=[1,2,3].map(n=>padAt(p.documents.find(d=>d.kind==="pcb"),defsOf(p),ref,n));return at.slice(1).map(q=>[q[0]-at[0][0],q[1]-at[0][1]].map(v=>+v.toFixed(6)));};
  for(const [a,b] of [["B1","B2"],["B2","B3"],["T1","B2"],["T1","B1"],["T1","B3"]]){
    const [p,d]=make(),was={[a]:stands(p,a),[b]:stands(p,b)};S.apply(p,S.planSwap(d,defsOf(p),[a,b]));
    assert.deepEqual([stands(p,a),stands(p,b)],[was[b],was[a]],a+" and "+b+" take each other's place, side and turn");
  }
  for(const ref of ["T1","B1","B2","B3"]){
    const [p,d]=make(),was=stands(p,ref),label=()=>{const i=byRef(d,ref),l=i.boardLabels[0];return [...A.world(l.at,i),...A.world(i.refAt,i),(i.angle+l.angle)%360].map(v=>+v.toFixed(6));},text=label();
    S.apply(p,S.planLibrary(d,defsOf(p),ref,"other"));
    assert.equal(defsOf(p).get(byRef(d,ref).def).footprint.name,"M");assert.deepEqual(stands(p,ref),was,ref+" stands as it did with its new part");
    assert.deepEqual(label(),text,ref+" keeps its texts in place");
  }
  // The offsets of the texts go with the place: turned with the drawing they count from.
  {
    const [p,d]=make(),at=ref=>{const i=byRef(d,ref);return A.world(i.refAt,i).map(v=>+v.toFixed(6));};byRef(d,"B1").refAt=[3,1];
    const was=at("B2"),is=at("B1");S.apply(p,S.planSwap(d,defsOf(p),["B1","B2"],{anchor:"origin",text:true}));
    assert.deepEqual([at("B1"),at("B2")],[was,is]);
  }
  // Label rows that the board keeps for a part of its source turn along, and Undo hears of them.
  {
    const [p,d]=make(),i=byRef(d,"B2"),row={field:"ref",text:"B2",at:[1,2],angle:10,layer:"Bottom silk",size:1},touched=[];
    delete i.boardLabels;i.sourceRecord="r";d.pcbDrawing={annotations:{r:[row]}};
    S.apply(p,S.planLibrary(d,defsOf(p),"B2","other"),touched);
    assert.deepEqual(d.pcbDrawing.annotations.r,[{...row,at:[-1,-2],angle:190}]);assert.ok(touched.some(h=>h.doc===d&&h.fields?.includes("pcbDrawing")));
  }
}
// ---------------------------------------------------------------- cycle swap
{
  const p=fresh(),[,pcb]=p.documents,defs=defsOf(p),before=Object.fromEntries(["C1","R1","R2"].map(r=>[r,clone(byRef(pcb,r))]));
  const plan=S.planSwap(pcb,defs,["b-R2","b-R1","b-C1"]);
  assert.match(plan.message,/C1 → R1 → R2 → C1/);S.apply(p,plan);
  for(const [a,b] of [["C1","R1"],["R1","R2"],["R2","C1"]]){nearP([byRef(pcb,a).x,byRef(pcb,a).y],[before[b].x,before[b].y],a+" takes "+b);assert.equal(byRef(pcb,a).angle,before[b].angle);}
  assert.equal(S.planSwap(pcb,defs,["b-R1","b-R2","b-U1"]).ok,false,"cycle swap needs one footprint");
  assert.equal(S.planSwap(pcb,defs,["b-R1"]).ok,false);
}
// ---------------------------------------------------------------- schematic: wires follow when nets survive, else stay
{
  const u=1.27;
  function fixture(d1,d2){
    const p=A.project("t",WaffleParts.catalogue),sch=p.documents[0];
    for(const [ref,x,y] of [["R1",0,0],["R2",0,20]])sch.items.push({id:"s-"+ref,kind:"part",def:"std-r",ref,value:"R",link:"l"+ref,x,y,angle:0,pinNets:{}});
    const lead=(from,d,name)=>{const to=[from[0]+d[0],from[1]+d[1]];sch.items.push({id:"w"+name,kind:"wire",points:[from,to]},{id:"n"+name,kind:"netlabel",text:name,x:to[0],y:to[1]});};
    lead([-4*u,0],d1[0],"A");lead([4*u,0],d1[1],"B");lead([-4*u,20],d2[0],"C");lead([4*u,20],d2[1],"D");
    return p;
  }
  const netsOf=(p,refs)=>{const d=p.documents[0],c=A.connectivity(d,defsOf(p)).byPin;return refs.map(r=>["1","2"].map(n=>c.get(byRef(d,r).id+"/"+n)).join("/"));};
  let p=fixture([[0,5],[0,5]],[[-5,0],[5,0]]);
  let plan=S.planSwap(p.documents[0],defsOf(p),["s-R1","s-R2"]);
  assert.equal(plan.ok,true);assert.equal(plan.netsExchanged,false);assert.ok(plan.wires.length>=4,"wire ends follow the pins");
  S.apply(p,plan);assert.deepEqual(netsOf(p,["R1","R2"]),["A/B","C/D"],"every pin keeps its net");
  assert.equal(byRef(p.documents[0],"R1").y,20);A.validate(p);
  // Wires that would cross the other part: follow refuses, auto keeps the wiring and exchanges nets.
  p=fixture([[-5,0],[5,0]],[[-5,0],[5,0]]);
  assert.equal(S.planSwap(p.documents[0],defsOf(p),["s-R1","s-R2"],{wiring:"follow"}).ok,false);
  plan=S.planSwap(p.documents[0],defsOf(p),["s-R1","s-R2"]);assert.equal(plan.netsExchanged,true);assert.equal(plan.wires.length,0);assert.match(plan.message,/ECO/);
  S.apply(p,plan);assert.deepEqual(netsOf(p,["R1","R2"]),["C/D","A/B"]);
  // The sample sheet: C1 and C2 sit across the op amp, so the wiring stays.
  p=fresh();const sch=p.documents[0],c1=clone(byRef(sch,"C1")),c2=clone(byRef(sch,"C2"));
  plan=S.planSwap(sch,defsOf(p),["s-C1","s-C2"]);assert.equal(plan.netsExchanged,true);S.apply(p,plan);
  nearP([byRef(sch,"C1").x,byRef(sch,"C1").y],[c2.x,c2.y]);nearP([byRef(sch,"C2").x,byRef(sch,"C2").y],[c1.x,c1.y]);A.validate(p);
  // Every net tag on a lead end (Waffle.isNetTag: net label, power port, port, off-sheet connector) moves with the pin.
  for(const kind of A.NET_TAG_KINDS){
    p=A.project("t",WaffleParts.catalogue);const s=p.documents[0];
    for(const [ref,x,y] of [["R1",0,0],["R2",0,20]])s.items.push({id:"s-"+ref,kind:"part",def:"std-r",ref,value:"R",link:"l"+ref,x,y,angle:0,pinNets:{}});
    for(const [name,x,y] of [["A",-4*u,0],["B",4*u,0],["C",-4*u,20],["D",4*u,20]])s.items.push({id:"t"+name,kind,text:name,x,y});
    plan=S.planSwap(s,defsOf(p),["s-R1","s-R2"]);assert.equal(plan.netsExchanged,false,kind);
    S.apply(p,plan);assert.deepEqual(netsOf(p,["R1","R2"]),["A/B","C/D"],kind+" tags follow the pins");
  }
}
// ---------------------------------------------------------------- footprint variants
{
  const p=fresh(),[sch,pcb]=p.documents,defs=defsOf(p);
  const list=S.variants(pcb,defs,"b-C1");
  assert.deepEqual(list.filter(v=>v.family).map(v=>v.code),["0201","0402","0603","0805","1206","1210","2512"]);
  assert.equal(list.find(v=>v.current).id,"std-c");assert.ok(list.some(v=>!v.family&&v.id==="std-r"),"other two-pad footprints are offered");
  assert.equal(S.nextVariant(pcb,defs,"b-C1"),"std-c@0805");assert.equal(S.nextVariant(pcb,defs,"b-C1",-1),"std-c@0402");
  const nets=clone(byRef(pcb,"C1").pinNets),at=clone(byRef(pcb,"C1"));
  const plan=S.planVariant(pcb,defs,"b-C1","std-c@0805",{project:p});
  assert.equal(plan.ok,true);assert.equal(plan.addDefs.length,1);assert.equal(plan.addDefs[0].footprint.name,"C_0805");
  assert.deepEqual(plan.ops.map(o=>o.id).sort(),["b-C1","s-C1"],"the linked schematic part follows");
  S.apply(p,plan);const d2=defsOf(p);
  assert.equal(byRef(pcb,"C1").def,"std-c@0805");assert.equal(byRef(sch,"C1").def,"std-c@0805");assert.equal(byRef(pcb,"C2").def,"std-c");
  assert.deepEqual(byRef(pcb,"C1").pinNets,nets,"pin nets keep their pad numbers");
  nearP(padAt(pcb,d2,"C1",1),A.world([-.9125,0],at),"0805 land pattern");
  A.validate(p);
  assert.equal(S.nextVariant(pcb,d2,"b-C1"),"std-c@1206");assert.equal(S.nextVariant(pcb,d2,"b-C1",-1),"std-c");
  S.apply(p,S.planVariant(pcb,d2,"b-C1","std-c",{project:p}));assert.equal(byRef(pcb,"C1").def,"std-c");assert.equal(byRef(sch,"C1").def,"std-c");
  assert.equal(p.library.filter(d=>d.id==="std-c@0805").length,1,"the created size stays in the library for reuse");
  // A library footprint of the family whose pads are listed in another order keeps the pin mapping by number.
  p.library.push({...clone(p.library.find(d=>d.id==="std-r")),id:"r0402",name:"Resistor 0402",
    footprint:{name:"R_0402",shapes:[],pads:[{number:"2",x:.485,y:0,w:.59,h:.64,drill:0,shape:"roundrect",angle:0},{number:"1",x:-.485,y:0,w:.59,h:.64,drill:0,shape:"roundrect",angle:0}]}});
  const d3=defsOf(p),fam=S.variants(pcb,d3,"b-R1").filter(v=>v.family);
  assert.equal(fam.find(v=>v.code==="0402").id,"r0402","library footprints win over created sizes");
  const rNets=clone(byRef(pcb,"R1").pinNets);S.apply(p,S.planVariant(pcb,d3,"b-R1","r0402"));
  assert.deepEqual(byRef(pcb,"R1").pinNets,rNets);nearP(padAt(pcb,d3,"R1",1),A.world([-.485,0],byRef(pcb,"R1")));
  assert.equal(S.planVariant(pcb,d3,"b-U1","std-c").ok,false,"pad counts must match");
}
// ---------------------------------------------------------------- library replacement keeps position and nets
{
  const p=fresh(),[sch,pcb]=p.documents;
  p.library.push({id:"diode",name:"Diode",prefix:"D",value:"1N4148",symbol:clone(p.library[0].symbol),
    footprint:{name:"D_0603",shapes:[],pads:[{number:"A",x:-.8,y:0,w:.9,h:.95,drill:0,shape:"rect",angle:0},{number:"K",x:.8,y:0,w:.9,h:.95,drill:0,shape:"rect",angle:0}]}});
  // The bodies and height an import gave the part itself belong to its old package.
  const own={bodies3d:[{type:"extruded",side:"Top",points:[[-2,-2],[2,-2],[2,2],[-2,2]],minZ:0,maxZ:7}],height:7,model3d:{offset:[0,0,1],rotation:[0,0,0]}};
  Object.assign(byRef(pcb,"R1"),clone(own));
  const same=clone(p),std=same.library.find(d=>d.id===byRef(pcb,"R1").def);
  same.library.push({...clone(std),id:"same",name:"Same package"});
  S.apply(same,S.planLibrary(same.documents[1],defsOf(same),"b-R1","same",{project:same}));
  assert.deepEqual([byRef(same.documents[1],"R1").def,byRef(same.documents[1],"R1").bodies3d],["same",own.bodies3d],"the same footprint without a body of its own leaves the part its body");
  const defs=defsOf(p),r1=clone(byRef(pcb,"R1"));
  assert.ok(S.libraryCandidates(pcb,defs,"b-R1").some(c=>c.id==="diode"));assert.ok(!S.libraryCandidates(pcb,defs,"b-R1").some(c=>c.id==="std-opamp"));
  S.apply(p,S.planLibrary(pcb,defs,"b-R1","diode",{project:p}));
  const r=byRef(pcb,"R1");assert.equal(r.def,"diode");for(const key of Object.keys(own))assert.equal(r[key],undefined,key+" of the old package");assert.equal(r.x,r1.x);assert.equal(r.value,"1N4148");
  assert.deepEqual(r.pinNets,{A:r1.pinNets["1"],K:r1.pinNets["2"]},"nets follow pad order when numbers differ");
  assert.equal(byRef(sch,"R1").def,"diode","the linked schematic part is replaced too");
  const before=A.connectivity(fresh().documents[0],defsOf(fresh())).byPin.get("s-R1/1");
  assert.equal(A.connectivity(sch,defs).byPin.get("s-R1/1"),before);
  A.validate(p);
}
// ---------------------------------------------------------------- library replacement of a gate above unit 1 pairs that gate's pins
{
  const pin=(n,part,y,x)=>({number:String(n),name:"P"+n,x,y,part,length:5,dir:"left"}),box=[{kind:"rect",x:0,y:0,w:10,h:30}];
  const gates=(x,order)=>({parts:2,shapes:box,pins:order.map(([n,part,y])=>pin(n,part,y,x))});
  const p=A.project("g",[{id:"A",name:"A",prefix:"U",symbol:gates(-10,[[1,1,0],[2,1,10],[3,1,20],[5,2,0],[6,2,10],[7,2,20]])},
    {id:"B",name:"B",prefix:"U",symbol:gates(-20,[[1,1,0],[2,1,10],[3,1,20],[6,2,10],[7,2,20],[5,2,0]])}]),sch=p.documents.find(d=>d.kind==="schematic"),defs=defsOf(p);
  sch.items=[];
  for(const unit of [1,2]){
    const g={id:"u"+unit,kind:"part",def:"A",ref:"U1",unit,x:100*unit,y:0};sch.items.push(g);
    for(const q of A.pins(g,defs.get("A"),"schematic"))sch.items.push({id:"w"+unit+"_"+q.number,kind:"wire",points:[q.at.slice(),[q.at[0]-30,q.at[1]]]},{id:"l"+unit+"_"+q.number,kind:"netlabel",text:"N"+q.number,x:q.at[0]-30,y:q.at[1]});
  }
  const before=A.connectivity(sch,defs).byPin;
  for(const unit of [1,2]){const plan=S.planLibrary(sch,defs,"u"+unit,"B");assert.equal(plan.ok,true,"unit "+unit+": "+plan.message);S.apply(p,plan);}
  const after=A.connectivity(sch,defsOf(p)).byPin;
  for(const n of ["1","2","3","5","6","7"])assert.equal(after.get("u"+(n<"5"?1:2)+"/"+n),before.get("u"+(n<"5"?1:2)+"/"+n),"pin "+n+" keeps its net");
}
// ---------------------------------------------------------------- Top<->Bottom swap with {side:false} agrees across turnedOver:true and turnedOver:false bottom footprints
{
  const makeCase = (turnedOver, angle) => {
    const p = A.project("tb-swap");
    const pcb = p.documents.find(d => d.kind === "pcb");
    const topFp = {name: "ASYM", pads: [{number: "1", x: 1, y: -2, w: 0.6, h: 0.6, drill: 0, layer: "Top", shape: "rect"}, {number: "2", x: -1, y: 2, w: 0.6, h: 0.6, drill: 0, layer: "Top", shape: "rect"}], shapes: []};
    const botFp = turnedOver ? A.pcbMirror.footprint(topFp) : {name: "ASYM", pads: [{number: "1", x: 1, y: 2, w: 0.6, h: 0.6, drill: 0, layer: "Bottom", shape: "rect"}, {number: "2", x: -1, y: -2, w: 0.6, h: 0.6, drill: 0, layer: "Bottom", shape: "rect"}], shapes: []};
    p.library.push({id: "top", name: "Top", prefix: "U", footprint: topFp});
    p.library.push({id: "bot", name: "Bot", prefix: "U", turnedOver, footprint: botFp});
    pcb.items.push(
      {id: "u1", kind: "part", def: "top", ref: "U1", value: "", x: 10, y: 10, angle: 90, layer: "Top", designator: {x: 1, y: -2, angle: 0, height: 1, mirrored: false}},
      {id: "u2", kind: "part", def: "bot", ref: "U2", value: "", x: 30, y: 10, angle, layer: "Bottom", designator: turnedOver ? {x: 1, y: 2, angle: 0, height: 1, mirrored: true} : {x: -1, y: -2, angle: 180, height: 1, mirrored: true}}
    );
    const defs = defsOf(p);
    assert.equal(A.pcbMirror.rotation(byRef(pcb, "U2"), defs), 0, "identical initial physical rotation");
    const plan = S.planSwap(pcb, defs, ["u1", "u2"], {side: false, text: true});
    assert.equal(plan.ok, true);
    S.apply(p, plan);
    const u1 = byRef(pcb, "U1"), u2 = byRef(pcb, "U2");
    const dWorld = u => ({at: A.world([u.designator.x, u.designator.y], u).map(v => +v.toFixed(4)), angle: ((u.angle || 0) + (u.designator.angle || 0)) % 360, mirrored: u.designator.mirrored});
    return {r1: A.pcbMirror.rotation(u1, defs), r2: A.pcbMirror.rotation(u2, defs), p1: padAt(pcb, defs, "U1", 1).map(v => +v.toFixed(4)), p2: padAt(pcb, defs, "U2", 1).map(v => +v.toFixed(4)), d1: dWorld(u1), d2: dWorld(u2)};
  };
  const waffleBot = makeCase(true, 180), altiumBot = makeCase(false, 0);
  assert.deepEqual([waffleBot.r1, waffleBot.r2], [0, 270], "physical rotations exchanged under {side:false}");
  assert.deepEqual(waffleBot, altiumBot, "Waffle-flipped and Altium-imported bottom footprints match identically in world frame");
}
// ---------------------------------------------------------------- bulk retarget + apply across Top/Bottom parts & linked schematic
{
  const fpA = {name: "0402", pads: [{number: "1", x: -0.5, y: 0, w: 0.5, h: 0.5}, {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.5}], shapes: []};
  const fpB = {name: "0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.8}], shapes: []};
  const sym = {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []};
  const defA = {id: "dA", name: "R 0402", prefix: "R", symbol: sym, footprint: fpA};
  const defB = {id: "dB", name: "R 0603", prefix: "R", symbol: sym, footprint: fpB};
  const p = A.project("bulk-swap", [defA, defB]);
  const [sch, pcb] = p.documents;
  sch.items = []; pcb.items = [];
  const ids = [];
  for (let i = 0; i < 60; i++) {
    const link = "lnk-" + i;
    sch.items.push({id: "s" + i, kind: "part", def: "dA", ref: "R" + (i + 1), value: "10k", x: i * 20, y: 0, angle: 0, link});
    const bot = i % 2 === 1;
    const part = {id: "b" + i, kind: "part", def: "dA", ref: "R" + (i + 1), value: "10k", x: i * 5, y: 0, angle: 0, layer: bot ? "Bottom" : "Top", link, pinNets: {"1": "N" + i, "2": "GND"}};
    if (bot) WaffleBoardEdit.redefine(pcb, p, part, defA);
    pcb.items.push(part);
    ids.push(part.id);
  }
  const defs = defsOf(p);
  const plan = S.planVariant(pcb, defs, "b0", "dB", {project: p, ids});
  assert.equal(plan.ok, true, plan.message);
  assert.equal(plan.ops.length, 120, "all 60 PCB parts and 60 linked schematic parts planned");
  S.apply(p, plan);
  const afterDefs = defsOf(p);
  for (const part of sch.items) assert.equal(part.def, "dB");
  for (const part of pcb.items) {
    const d = afterDefs.get(part.def);
    assert.equal(d.mirrorOf || d.id, "dB", "top and bottom parts resolve to dB (or its newly added mirror)");
    assert.equal(part.pinNets["2"], "GND");
  }
}
// ---------------------------------------------------------------- Round 2: high-pin-count BGA pairing O(P) parity & scaling
{
  const N = 512;
  const padsA = [], padsB = [], pinNets = {};
  for (let i = 0; i < N; i++) {
    const num = "P" + (i + 1);
    padsA.push({number: num, x: (i % 32) * 0.8, y: Math.floor(i / 32) * 0.8, w: 0.4, h: 0.4});
    const rev = N - 1 - i;
    padsB.push({number: "P" + (rev + 1), x: (i % 32) * 0.8, y: Math.floor(i / 32) * 0.8, w: 0.45, h: 0.45});
    pinNets[num] = "NET_" + (i + 1);
  }
  const defA = {id: "bgaA", name: "BGA 512A", prefix: "U", footprint: {name: "BGA512A", pads: padsA, shapes: []}};
  const defB = {id: "bgaB", name: "BGA 512B", prefix: "U", footprint: {name: "BGA512B", pads: padsB, shapes: []}};
  const p = A.project("bga-swap", [defA, defB]);
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.items = [{id: "u1", kind: "part", def: "bgaA", ref: "U1", value: "FPGA", x: 0, y: 0, angle: 0, layer: "Top", pinNets}];
  const defs = defsOf(p);
  const t0 = Date.now();
  const plan = S.planLibrary(pcb, defs, "u1", "bgaB", {project: p});
  assert.equal(plan.ok, true, plan.message);
  S.apply(p, plan);
  assert.ok(Date.now() - t0 < 500, "512-pin BGA library swap stays linear");
  assert.equal(pcb.items[0].def, "bgaB");
  assert.equal(pcb.items[0].pinNets["P1"], "NET_1");
  assert.equal(pcb.items[0].pinNets["P512"], "NET_512");
}
// ---------------------------------------------------------------- P0-17b: retarget never silently skips linked parts and keeps footprintName consistent
{
  // 1. Footprint-only target on PCB with linked schematic part: updates PCB def AND schematic footprintName (no silent skip).
  const p = fresh(), [sch, pcb] = p.documents;
  p.library.push({id: "fp-only-0805", name: "FP Only 0805", prefix: "R",
    footprint: {name: "R_0805_ONLY", shapes: [], pads: [
      {number: "1", x: -.9125, y: 0, w: 1.025, h: 1.4, drill: 0, shape: "rect", angle: 0},
      {number: "2", x: .9125, y: 0, w: 1.025, h: 1.4, drill: 0, shape: "rect", angle: 0}
    ]}});
  const planFp = S.planVariant(pcb, defsOf(p), "b-R1", "fp-only-0805", {project: p});
  assert.equal(planFp.ok, true, planFp.message);
  assert.deepEqual(planFp.ops.map(o => o.id).sort(), ["b-R1", "s-R1"], "both PCB and linked schematic part are updated");
  S.apply(p, planFp);
  assert.equal(byRef(pcb, "R1").def, "fp-only-0805");
  assert.equal(byRef(sch, "R1").def, "std-r", "schematic part keeps its symbol definition");
  assert.equal(byRef(sch, "R1").footprintName, "R_0805_ONLY", "schematic footprintName stays in sync with PCB footprint");

  // 2. Symbol-only target on schematic with linked PCB part: refuses explicitly instead of silently skipping PCB part.
  const p2 = fresh(), [sch2, pcb2] = p2.documents;
  p2.library.push({id: "sym-only", name: "Sym Only", prefix: "R", symbol: clone(p2.library[0].symbol)});
  const planSym = S.planLibrary(sch2, defsOf(p2), "s-R1", "sym-only", {project: p2});
  assert.equal(planSym.ok, false, "symbol-only target with linked PCB part must refuse instead of silently skipping PCB");
  assert.match(planSym.message, /no footprint.*R1/i);
  // With linked:false, schematic-only replacement still succeeds cleanly.
  const planSymOnly = S.planLibrary(sch2, defsOf(p2), "s-R1", "sym-only", {project: p2, linked: false});
  assert.equal(planSymOnly.ok, true, planSymOnly.message);

  // 3. Stale footprintName override is cleared when retargeting to a new definition.
  const p3 = fresh(), [sch3, pcb3] = p3.documents;
  byRef(pcb3, "R1").footprintName = "OLD_ALT";
  byRef(sch3, "R1").footprintName = "OLD_ALT";
  const planClear = S.planVariant(pcb3, defsOf(p3), "b-R1", "std-r@0805", {project: p3});
  assert.equal(planClear.ok, true, planClear.message);
  S.apply(p3, planClear);
  assert.equal(byRef(pcb3, "R1").footprintName, undefined, "stale PCB footprintName is cleared");
  assert.equal(byRef(sch3, "R1").footprintName, undefined, "stale schematic footprintName is cleared");
}
// ---------------------------------------------------------------- Review 4 #7: split cross-domain defs, footprintName sync/clear, and placed-part terminals/signature
{
  const fp0603 = {name: "0603", shapes: [], pads: [
    {number: "1", x: -.8, y: 0, w: .9, h: .95, drill: 0, shape: "rect", angle: 0},
    {number: "2", x: .8, y: 0, w: .9, h: .95, drill: 0, shape: "rect", angle: 0}
  ]};
  const fp0805 = {name: "0805", shapes: [], pads: [
    {number: "1", x: -.9, y: 0, w: 1.0, h: 1.4, drill: 0, shape: "rect", angle: 0},
    {number: "2", x: .9, y: 0, w: 1.0, h: 1.4, drill: 0, shape: "rect", angle: 0}
  ]};
  const symA = {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []};
  const symB = {pins: [{number: "1", x: -7, y: 0}, {number: "2", x: 7, y: 0}], shapes: []};
  const defSch = {id: "sym-R", name: "SchR", prefix: "R", symbol: symA, footprint: clone(fp0603)};
  const defPcb0603 = {id: "fp-0603", name: "FP 0603", prefix: "R", footprint: clone(fp0603)};
  const defBoth0805 = {id: "both-0805", name: "Both 0805", prefix: "R", symbol: symB, footprint: clone(fp0805)};
  const defAltList = {id: "alt-only", name: "AltList", prefix: "R", footprints: [clone(fp0805)], activeFootprint: "0805"};
  const p = A.project("SplitCrossSwap", [defSch, defPcb0603, defBoth0805, defAltList]);
  const [sch, pcb] = p.documents;
  sch.items = [{id: "s1", kind: "part", def: "sym-R", ref: "R1", value: "10k", x: 0, y: 0, angle: 0, link: "L-split"}];
  pcb.items = [{id: "b1", kind: "part", def: "fp-0603", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", link: "L-split", pinNets: {"1": "A", "2": "B"}}];

  // 1. PCB-initiated swap to a def that ALSO has a symbol must match linked sch part (even with different def)
  //    and update sch footprintName WITHOUT clobbering sch.def ("sym-R").
  const plan1 = S.planVariant(pcb, defsOf(p), "b1", "both-0805", {project: p});
  assert.equal(plan1.ok, true, plan1.message);
  assert.deepEqual(plan1.ops.map(o => o.id).sort(), ["b1", "s1"], "targets() matches linked cross-domain part with different def");
  S.apply(p, plan1);
  assert.equal(byRef(pcb, "R1").def, "both-0805");
  assert.equal(byRef(sch, "R1").def, "sym-R", "PCB-initiated swap preserves linked schematic symbol def");
  assert.equal(byRef(sch, "R1").footprintName, "0805", "linked schematic footprintName updated to 0805");

  // 2. Switching PCB back to 0603 (matching sym-R's default footprint) clears schematic footprintName.
  const plan2 = S.planVariant(pcb, defsOf(p), "b1", "fp-0603", {project: p});
  assert.equal(plan2.ok, true, plan2.message);
  S.apply(p, plan2);
  assert.equal(byRef(pcb, "R1").def, "fp-0603");
  assert.equal(byRef(sch, "R1").def, "sym-R");
  assert.equal(byRef(sch, "R1").footprintName, undefined, "footprintName cleared when target matches schematic def default footprint");

  // 3. Target whose footprint lives in footprints[] (geom(target, "pcb")?.name) updates schematic footprintName too.
  const plan3 = S.planLibrary(pcb, defsOf(p), "b1", "alt-only", {project: p});
  assert.equal(plan3.ok, true, plan3.message);
  S.apply(p, plan3);
  assert.equal(byRef(sch, "R1").footprintName, "0805", "retarget reads geom(target, 'pcb')?.name");

  // 3b. On the sheet a part becomes a symbol without a footprint, as in an imported project: the board part keeps its own land
  //     pattern and nets, takes the value, and the message says so, with the footprint that the new part calls for. With other pins than the
  //     land pattern was made for, or pins that go to other pads, it is refused.
  p.library.push({id: "sym-22k", name: "RC-22K", value: "22k", prefix: "R", footprintName: "0603", symbol: clone(symA)},
    {id: "sym-crossed", name: "CROSSED", prefix: "R", pinMap: {1: "2", 2: "1"}, symbol: clone(symA)}, {id: "sym-ak", name: "AK", prefix: "R", symbol: {pins: [{number: "A", x: -5, y: 0}, {number: "K", x: 5, y: 0}], shapes: []}});
  byRef(sch, "R1").value = byRef(pcb, "R1").value = defSch.name;
  const nets = clone(byRef(pcb, "R1").pinNets), refused = S.planLibrary(sch, defsOf(p), "s1", "sym-ak", {project: p}), plan3b = S.planLibrary(sch, defsOf(p), "s1", "sym-22k", {project: p});
  assert.match(refused.message, /AK has no footprint for linked R1/);
  assert.match(S.planLibrary(sch, defsOf(p), "s1", "sym-crossed", {project: p}).message, /CROSSED has no footprint for linked R1/);
  assert.deepEqual(plan3b.kept, ["R1 keeps its footprint 0805 on " + pcb.name + ". Its new library part calls for 0603."]);
  assert.equal(plan3b.message, "R1: SchR → RC-22K. " + plan3b.kept[0]);
  S.apply(p, plan3b);
  assert.deepEqual([sch, pcb].map(d => [byRef(d, "R1").def, byRef(d, "R1").value]), [["sym-22k", "22k"], ["alt-only", "22k"]]);
  assert.deepEqual(byRef(pcb, "R1").pinNets, nets);

  // 4. libraryCandidates & planLibrary pass `part` to terminals/signature when part overrides footprintName.
  const fp3 = {name: "SOT23_3", shapes: [], pads: [
    {number: "1", x: -1, y: 0, w: .5, h: .5}, {number: "2", x: 1, y: 0, w: .5, h: .5}, {number: "3", x: 0, y: 1, w: .5, h: .5}
  ]};
  const multiDef = {id: "multi-fp", name: "Multi", prefix: "Q", footprint: clone(fp0603), footprints: [clone(fp0603), clone(fp3)], activeFootprint: "0603"};
  const target3 = {id: "t3", name: "ThreePad", prefix: "Q", footprint: clone(fp3)};
  const p4 = A.project("PartTerm", [multiDef, target3, defPcb0603]);
  const pcb4 = p4.documents.find(d => d.kind === "pcb");
  pcb4.items = [{id: "q1", kind: "part", def: "multi-fp", footprintName: "SOT23_3", ref: "Q1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B", "3": "C"}}];
  const cands = S.libraryCandidates(pcb4, defsOf(p4), "q1");
  assert.ok(cands.some(c => c.id === "t3" && c.exact), "libraryCandidates uses part's resolved 3-pad footprint");
  assert.ok(!cands.some(c => c.id === "fp-0603"), "libraryCandidates rejects 2-pad def when placed part uses 3-pad footprintName");
  const plan4 = S.planLibrary(pcb4, defsOf(p4), "q1", "t3", {project: p4});
  assert.equal(plan4.ok, true, "planLibrary accepts 3-pad target for part using 3-pad footprintName");
}
// ---------------------------------------------------------------- S3 #4 & #5: planFootprint cross-domain PCB retarget, planVariant/variants after footprint-only swap & footprints-only defs, run("swap-library") pin count
{
  const fp0402 = {name: "0402", shapes: [], pads: [{number: "1", x: -.5, y: 0, w: .5, h: .5}, {number: "2", x: .5, y: 0, w: .5, h: .5}]};
  const fp0603 = {name: "0603", shapes: [], pads: [{number: "1", x: -.8, y: 0, w: .8, h: .8}, {number: "2", x: .8, y: 0, w: .8, h: .8}]};
  const fp0805 = {name: "0805", shapes: [], pads: [{number: "1", x: -.9, y: 0, w: 1.0, h: 1.2}, {number: "2", x: .9, y: 0, w: 1.0, h: 1.2}]};
  const fpAK = {name: "AK_0603", shapes: [], pads: [{number: "A", x: -.8, y: 0, w: .8, h: .8}, {number: "K", x: .8, y: 0, w: .8, h: .8}]};
  const fp3 = {name: "SOT23_3", shapes: [], pads: [{number: "1", x: -1, y: 0, w: .5, h: .5}, {number: "2", x: 1, y: 0, w: .5, h: .5}, {number: "3", x: 0, y: 1, w: .5, h: .5}]};
  const sym2 = {pins: [{number: "1", x: -5, y: 0}, {number: "2", x: 5, y: 0}], shapes: []};

  // #4a: planFootprint from schematic when linked PCB part has a different def lacking target.name -> retargets PCB item.def (never writes unresolvable footprintName).
  const multi = {id: "r-multi", name: "R Multi", prefix: "R", symbol: sym2, footprint: clone(fp0402), footprints: [clone(fp0402), clone(fp0603), clone(fpAK)]};
  const pcbOnly0805 = {id: "fp-only-0805", name: "FP 0805", prefix: "R", footprint: clone(fp0805)};
  const pcbOnly3 = {id: "fp-only-3", name: "FP 3", prefix: "R", footprint: clone(fp3)};
  const p = A.project("PlanFpCross", [multi, pcbOnly0805, pcbOnly3]);
  const [sch, pcb] = p.documents;
  sch.items = [{id: "s1", kind: "part", def: "r-multi", ref: "R1", value: "10k", x: 0, y: 0, angle: 0, link: "L1"}];
  pcb.items = [{id: "b1", kind: "part", def: "fp-only-0805", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", link: "L1", pinNets: {"1": "N1", "2": "N2"}}];
  const pf1 = S.planFootprint(sch, defsOf(p), "s1", "0603", {project: p});
  assert.equal(pf1.ok, true, pf1.message);
  S.apply(p, pf1);
  assert.equal(byRef(pcb, "R1").def, "r-multi", "PCB part retargeted to def containing target footprint");
  assert.equal(byRef(pcb, "R1").footprintName, "0603");
  assert.equal(A.placedFootprint(defsOf(p), byRef(pcb, "R1"), pcb).name, "0603");
  assert.deepEqual(byRef(pcb, "R1").pinNets, {"1": "N1", "2": "N2"});
  // Reset PCB to fp-only-0805 and switch to AK_0603 (different pad numbers -> remaps nets).
  byRef(pcb, "R1").def = "fp-only-0805"; delete byRef(pcb, "R1").footprintName;
  const pfAK = S.planFootprint(sch, defsOf(p), "s1", "AK_0603", {project: p});
  assert.equal(pfAK.ok, true, pfAK.message);
  S.apply(p, pfAK);
  assert.equal(byRef(pcb, "R1").def, "r-multi");
  assert.equal(A.placedFootprint(defsOf(p), byRef(pcb, "R1"), pcb).name, "AK_0603");
  assert.deepEqual(byRef(pcb, "R1").pinNets, {A: "N1", K: "N2"}, "planFootprint remaps pinNets when retargeting PCB def");
  // #4b: incompatible pad count on linked PCB part -> refuses explicitly.
  byRef(pcb, "R1").def = "fp-only-3"; delete byRef(pcb, "R1").footprintName; byRef(pcb, "R1").pinNets = {"1": "N1", "2": "N2", "3": "N3"};
  const pfBad = S.planFootprint(sch, defsOf(p), "s1", "0603", {project: p});
  assert.equal(pfBad.ok, false, "planFootprint refuses when linked PCB def lacks target and has incompatible pad count");
  assert.match(pfBad.message, /pad count/i);

  // #5a: After a footprint-only swap, swapping BACK from schematic succeeds (instead of falsely saying "already uses ...") and variants() marks actual placed footprint current.
  const p5 = fresh(), [sch5, pcb5] = p5.documents;
  p5.library.push({id: "fp-only-0805", name: "FP Only 0805", prefix: "R", footprint: clone(fp0805)});
  const toFpOnly = S.planVariant(pcb5, defsOf(p5), "b-R1", "fp-only-0805", {project: p5});
  assert.equal(toFpOnly.ok, true, toFpOnly.message);
  S.apply(p5, toFpOnly);
  assert.equal(byRef(sch5, "R1").def, "std-r");
  assert.equal(byRef(sch5, "R1").footprintName, "0805");
  const schVars = S.variants(sch5, defsOf(p5), "s-R1");
  assert.equal(schVars.find(v => v.id === "std-r")?.current, false, "std-r is not current while footprintName overrides to 0805");
  assert.equal(schVars.find(v => v.id === "fp-only-0805")?.current, true, "fp-only-0805 is marked current");
  const backPlan = S.planVariant(sch5, defsOf(p5), "s-R1", "std-r", {project: p5});
  assert.equal(backPlan.ok, true, "swapping back from schematic after footprint-only swap must succeed: " + backPlan.message);
  S.apply(p5, backPlan);
  assert.equal(byRef(sch5, "R1").footprintName, undefined, "schematic footprintName cleared on swap back");
  assert.equal(byRef(pcb5, "R1").def, "std-r", "linked PCB part restored to std-r");

  // #5b: footprints[]-only defs (without def.footprint) work in variants() and planVariant().
  const fpArrA = {id: "arr-0603", name: "Arr 0603", prefix: "R", footprints: [clone(fp0603)], activeFootprint: "0603"};
  const fpArrB = {id: "arr-0805", name: "Arr 0805", prefix: "R", footprints: [clone(fp0805)], activeFootprint: "0805"};
  const pArr = A.project("FootprintsOnly", [fpArrA, fpArrB]);
  const pcbArr = pArr.documents.find(d => d.kind === "pcb");
  pcbArr.items = [{id: "ra", kind: "part", def: "arr-0603", ref: "R1", value: "10k", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B"}}];
  const arrVars = S.variants(pcbArr, defsOf(pArr), "ra");
  assert.ok(arrVars.some(v => v.id === "arr-0603" && v.current) && arrVars.some(v => v.id === "arr-0805" && !v.current), "footprints[]-only defs appear in variants()");
  const arrPlan = S.planVariant(pcbArr, defsOf(pArr), "ra", "arr-0805", {project: pArr});
  assert.equal(arrPlan.ok, true, "planVariant works with footprints[]-only source and target: " + arrPlan.message);
  S.apply(pArr, arrPlan);
  assert.equal(byRef(pcbArr, "R1").def, "arr-0805");

  // #5c: run("swap-library") passes part to terminals() when reporting pin count on empty candidate list.
  const multi3 = {id: "m-2-3", name: "M23", prefix: "Q", footprint: clone(fp0603), footprints: [clone(fp0603), clone(fp3)]};
  const pRun = A.project("RunPinCount", [multi3]);
  const pcbRun = pRun.documents.find(d => d.kind === "pcb");
  pcbRun.items = [{id: "q1", kind: "part", def: "m-2-3", footprintName: "SOT23_3", ref: "Q1", value: "", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}}];
  let infoMsg = "";
  const okRun = S.run("swap-library", {project: pRun, doc: pcbRun, defs: defsOf(pRun), selection: () => ["q1"], info: m => { infoMsg = m; }, edit: () => true});
  assert.equal(okRun, false);
  assert.match(infoMsg, /3 pins\./, "swap-library empty message uses part's resolved 3-pad footprint, got: " + infoMsg);
}
console.log("PASS component swap: positions, rotation and side exchanged, centroid/origin anchors, cycle swap, nets preserved on boards, schematic wiring follows or stays, footprint variants with pin mapping, library replacement.");
