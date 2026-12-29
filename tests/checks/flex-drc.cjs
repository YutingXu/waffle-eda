"use strict";
// Flex routing and flex construction DRC (flex-drc.js through rules.js): teardrops in flex,
// stacked traces, track ends in bend zones, bend-to-rigid transition, stiffener gap,
// overlapping bend zones, bend lines that cannot fold, and coverlay webs.
const assert=require("node:assert/strict");
for(const m of ["model","vectorize","pcb-text-rich","pcb-text","board-shape","rules","impedance","stackup","rigid-flex","flex-drc","mask-openings","polygon-pour","waivers","drc-waivers"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const S=WaffleStackup,RF=WaffleRigidFlex,R=WaffleRules,A=Waffle;
const TYPES=["flexRouting","flexBuild"];

// Rigid ends and a flex tail on Top and Bottom. With two layers the flex core runs on through the rigid ends; with
// four the flex layers are not neighbours there, which is a finding of its own.
function board(layers=4){
  const doc=A.sheet("pcb","Flex");doc.outline=[[0,0],[100,0],[100,30],[0,30]];
  const st=S.preset(layers);delete st.derived;
  if(layers===2)st.layers.find(l=>l.type==="Dielectric").thickness=.05;
  const cu=st.layers.filter(S.isCopper);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S.flexLayers(["Top","Bottom"],cu)},
    {id:"flex-stiff",name:"Flex + stiffener",flex:true,layers:[...S.flexLayers(["Top","Bottom"],cu),{type:"Stiffener",name:"Bottom Stiffener",material:"FR-4",thickness:.3}]}];
  doc.stackup=JSON.parse(JSON.stringify(st));
  S.splitRegion(doc,{a:[30,-1],b:[30,31]});S.splitRegion(doc,{a:[70,-1],b:[70,31]});S.splitRegion(doc,{a:[60,-1],b:[60,31]});
  const at=p=>RF.regions(doc).find(g=>RF.geometry.inside(p,g.points)).id;
  S.assignStack(doc,at([45,15]),"flex");S.assignStack(doc,at([65,15]),"flex-stiff");
  return doc;
}
const rules=R.create();
assert.ok(TYPES.every(t=>rules.list.some(r=>r.type===t)),"default rule set has the flex rules");
R.validate(JSON.parse(JSON.stringify(rules)));
assert.ok(R.categories.includes("Rigid-Flex"));

// A clean flex tail: perpendicular continuous tracks, teardrops, bend far from rigid.
{
  const doc=board(2);RF.addBend(doc,{a:[45,0],b:[45,30],angle:90,radius:2,name:"B1"});
  doc.items.push({id:"t1",kind:"track",net:"A",points:[[20,10],[55,10]],width:.2,layer:"Top"},
    {id:"t2",kind:"track",net:"B",points:[[20,12],[55,12]],width:.2,layer:"Bottom"});
  const out=R.drc(doc,new Map(),rules,{types:TYPES});
  assert.deepEqual(out.violations.map(v=>v.type+": "+v.title),[]);
  assert.ok(out.rules.some(r=>r.type==="flexRouting")&&out.rules.some(r=>r.type==="flexBuild"));
}
// Routing faults.
{
  const doc=board();RF.addBend(doc,{a:[45,0],b:[45,30],angle:90,radius:2,name:"B1"});
  const T=(id,points,layer="Top",net="S",width=.2)=>({id,kind:"track",net,points,width,layer});
  doc.items.push(
    T("stackTop",[[35,5],[55,5]],"Top","P"),T("stackBot",[[35,5.05],[55,5.05]],"Bottom","Q"),  // I-beam over 20 mm
    T("stub",[[35,20],[45,20]],"Top","R"),                                                 // ends in the bend zone
    T("toVia",[[38,25],[41,25]],"Top","V"),{id:"v1",kind:"via",x:41,y:25,diameter:.8,drill:.4,net:"V"}, // via in flex, no teardrop
    T("toVia2",[[38,27],[41,27]],"Top","W"),{id:"v2",kind:"via",x:41,y:27,diameter:.8,drill:.4,net:"W"},
    {id:"td",kind:"graphic",layer:"Top",net:"W",points:[[40.6,26.8],[39.5,26.9],[39.5,27.1],[40.6,27.2]],closed:true,fill:true,width:0,teardrop:true,teardropTrack:"toVia2",teardropAnchor:"v2",groupId:"teardrop:v2"},
    T("wide",[[38,29],[41,29]],"Top","X",.8),{id:"v3",kind:"via",x:41,y:29,diameter:.8,drill:.4,net:"X"}); // as wide as the land
  const out=R.drc(doc,new Map(),rules,{types:["flexRouting"]}),by=out.violations.map(v=>[v.id,v.severity||"error"]).sort();
  assert.deepEqual(by,[["stackTop","warning"],["stub","warning"],["toVia","warning"]]);
  assert.match(out.violations.find(v=>v.id==="stackTop").detail,/I-beam/);
  // Turning the options off clears them.
  const off=JSON.parse(JSON.stringify(rules)),r=off.list.find(x=>x.type==="flexRouting");r.requireTeardrops=false;r.staggerLayers=false;r.bendTermination=false;
  assert.equal(R.drc(doc,new Map(),off,{types:["flexRouting"]}).total,0);
  // Tracks only in rigid regions are not flex routing.
  const rigid=board();RF.addBend(rigid,{a:[45,0],b:[45,30],angle:90,radius:2});
  rigid.items.push(T("r1",[[2,5],[25,5]],"Top","P"),T("r2",[[2,5],[25,5]],"Bottom","Q"));
  assert.equal(R.drc(rigid,new Map(),rules,{types:["flexRouting"]}).total,0);
}
// Construction faults.
{
  const doc=board();
  RF.addBend(doc,{a:[31,0],b:[31,30],angle:90,radius:2,name:"Near rigid"});        // zone reaches the rigid edge at 30
  RF.addBend(doc,{a:[59,0],b:[59,30],angle:45,radius:2,name:"Near stiffener"});    // stiffened region starts at 60
  RF.addBend(doc,{a:[45,5],b:[45,25],angle:90,radius:2,name:"Short"});             // ends inside the flex
  RF.addBend(doc,{a:[46,0],b:[46,30],angle:90,radius:2,name:"Overlap"});           // zone overlaps Short
  const out=R.drc(doc,new Map(),rules,{types:["flexBuild"]}),titles=out.violations.map(v=>v.title).sort();
  assert.ok(titles.includes("Bend Near rigid near "+RF.regions(doc).find(g=>RF.geometry.inside([10,15],g.points)).name),titles.join(" | "));
  assert.ok(titles.some(t=>/Near stiffener near stiffener/.test(t)),titles.join(" | "));
  assert.ok(titles.includes("Bend Short"),titles.join(" | "));
  assert.ok(titles.includes("Bends Short and Overlap"),titles.join(" | "));
  const tr=out.violations.find(v=>/Near rigid/.test(v.title));assert.equal(tr.required,1.5);assert.ok(tr.actual<1.5);
}
// Coverlay webs: two pads 0.15 mm apart after the 0.1 mm opening growth.
{
  const doc=board(2);
  const fp={id:"fp",name:"FPC",footprint:{shapes:[],pads:[{x:0,y:0,w:.6,h:1.5,number:"1",shape:"rect",layer:"Top"},{x:.95,y:0,w:.6,h:1.5,number:"2",shape:"rect",layer:"Top"},{x:3,y:0,w:.6,h:1.5,number:"3",shape:"rect",layer:"Top"}]}};
  doc.items.push({id:"J1",kind:"part",def:"fp",ref:"J1",value:"",x:45,y:15,angle:0,pinNets:{1:"A",2:"B",3:"C"}});
  const out=R.drc(doc,new Map([["fp",fp]]),rules,{types:["flexBuild"]});
  assert.deepEqual(out.violations.map(v=>[v.id,v.severity]),[["J1","warning"]]);
  assert.match(out.violations[0].detail,/0\.150 mm of coverlay/);
  assert.deepEqual(["A","B","C"].map(net=>R.drc(doc,new Map([["fp",fp]]),rules,{types:["flexBuild"],netFilter:[net]}).total),[1,1,0],"a check of one net finds the web beside its pad");
}
// A region left with little coverlay is reported once for its side; beside a solder mask, artwork on the mask layer opens none.
{
  const cover=(id,x0,x1)=>({id,kind:"graphic",layer:"Top mask",closed:true,fill:true,width:0,points:[[x0,-1],[x1,-1],[x1,31],[x0,31]]});
  const drc=doc=>R.drc(doc,new Map(),rules,{types:["flexBuild"]}).violations.filter(v=>v.title.startsWith("Coverlay")).map(v=>[v.title,v.severity,v.detail]);
  const rigidFlex=board();rigidFlex.items.push(cover("c",29,71));assert.deepEqual(drc(rigidFlex),[]);
  const fpc=A.sheet("pcb","FPC");fpc.outline=[[0,0],[100,0],[100,30],[0,30]];
  fpc.stackup=S.normalize({version:1,main:{name:"FPC",flex:true},layers:S.flexLayers(["Top","Bottom"],S.preset(2).layers.filter(S.isCopper))});
  fpc.items.push(cover("c",0,74));assert.deepEqual(drc(fpc),[]);
  fpc.items[0]=cover("c",0,80);const [found,...more]=drc(fpc);
  assert.deepEqual(more,[]);assert.deepEqual(found.slice(0,2),["Coverlay on Board (Top)","warning"]);assert.match(found[2],/leave 20% of the coverlay/);
}
// A track passing a back-drilled via on its back-drilled layer does not need a teardrop there.
{
  const doc=board();
  doc.items.push(
    {id:"bdv",kind:"via",x:41,y:25,diameter:.8,drill:.4,net:"V",backdrill:{from:"bottom",toLayer:"Inner 1",stubMax:.1,diameter:.6}},
    {id:"tBot",kind:"track",net:"V",points:[[38,25],[44,25]],width:.2,layer:"Bottom"}
  );
  assert.equal(R.drc(doc,new Map(),rules,{types:["flexRouting"]}).total,0,"back-drilled layer has no land needing a teardrop");
}
// A track in flex that ends on the wall of a drill without a land there has no land to take a teardrop; one on a via's
// land no wider than its drill has.
if(!globalThis.WaffleViaStack)require("../../app/packages/pcb-stackup/viastack.js");
for(const [land,want] of [[0,0],[.4,1],[.8,1]]){
  const doc=board();
  doc.items.push({id:"bare",kind:"via",x:41,y:25,diameter:.8,drill:.4,net:"V",stackMode:"full",padStack:{Bottom:{diameter:land}}},
    {id:"tBot",kind:"track",net:"V",points:[[38,25],[41,25]],width:.2,layer:"Bottom"});
  assert.equal(R.drc(doc,new Map(),rules,{types:["flexRouting"]}).violations.filter(v=>v.check==="teardrop").length,want,"a land of "+land);
}
// A via in a flex region that lacks a layer has no land there: a track on it that ends at the via takes no teardrop.
for(const [layer,want] of [["Inner 1",0],["Top",1]]){
  const doc=board();
  doc.items.push({id:"v",kind:"via",x:45,y:25,diameter:.8,drill:.4,net:"V"},{id:"t",kind:"track",net:"V",points:[[42,25],[45,25]],width:.2,layer});
  assert.equal(R.drc(doc,new Map(),rules,{types:["flexRouting"]}).violations.filter(v=>v.check==="teardrop").length,want,"on "+layer);
}
// The checks cut copper by region and by bend zone.
const run=(doc,types,lib=new Map(),set=rules)=>R.drc(doc,lib,set,{types}).violations.map(v=>({...v,text:v.title+" | "+(v.detail||v.actual)}));
const track=(id,points,layer="Top",net="S",width=.2)=>({id,kind:"track",net,points,width,layer});
const line=(id,points,layer="Top",net="S")=>({id,kind:"graphic",layer,net,points,width:.2});
const region=(id,x,y,w,h,layer="Top")=>({id,kind:"graphic",layer,net:"G",points:[[x,y],[x+w,y],[x+w,y+h],[x,y+h]],closed:true,fill:true,width:0});
const ids=list=>[...new Set(list.map(v=>v.id))].sort();
{
  // A track, and a line, along the bend inside its zone; one across it; one beside the zone.
  const doc=board();RF.addBend(doc,{a:[45,0],b:[45,30],angle:90,radius:2});
  doc.items.push(track("along",[[45.5,5],[45.5,25]]),line("lineAlong",[[44.5,5],[44.5,25]]),track("across",[[35,3],[55,3]]),track("beside",[[52,5],[52,25]]),
    track("slant",[[40,8],[50,14]]),track("turns",[[35,28],[44,28],[44,20],[55,20]]));
  assert.deepEqual(ids(run(doc,["bendCrossing"])),["along","lineAlong","slant","turns"]);
}
{
  // Every kind of copper on a layer that the region lacks, and solid copper drawn as regions.
  const doc=board();
  doc.items.push(track("track",[[20,3],[40,3]],"Inner 1"),line("line",[[35,6],[40,6]],"Inner 1"),region("region",25,8,10,3,"Inner 1"),
    {id:"text",kind:"label",layer:"Inner 1",x:40,y:15,text:"HI",size:2},region("onRigid",5,8,10,3,"Inner 1"),region("solid",25,20,10,3,"Top"),region("solidRigid",5,20,10,3,"Top"));
  assert.deepEqual(ids(run(doc,["flexLayers"])),["line","region","text","track"]);
  assert.deepEqual(ids(run(doc,["flexCopper"])),["solid"]);
}
{
  // The radius is judged in every flex region that the bend zone reaches.
  const doc=board();RF.addBend(doc,{a:[59.8,0],b:[59.8,30],angle:90,radius:2});
  const names=run(doc,["bendRadius"]).map(v=>v.title);
  const flex=RF.regionsResolved(doc,new Map()).regions.filter(g=>g.flex);
  const low=JSON.parse(JSON.stringify(rules)),r=low.list.find(x=>x.type==="bendRadius");
  for(const k of ["static1","static2","staticMulti"])r[k]=50;
  const hit=run(doc,["bendRadius"],new Map(),low).map(v=>v.title);
  assert.equal(names.length,0,names.join());assert.equal(hit.length,2,hit.join(" | "));for(const g of flex)assert.ok(hit.some(t=>t.includes(" in "+g.name+" (")),g.name);
}
{
  // A diagonal bend: a part in the corner of the zone's box is not near the zone; one on the zone is.
  const doc=board();RF.addBend(doc,{a:[32,0],b:[58,30],angle:90,radius:1});
  const fp={id:"r",name:"R",footprint:{shapes:[],pads:[{x:-.5,y:0,w:.5,h:.5,number:"1",shape:"rect",layer:"Top"},{x:.5,y:0,w:.5,h:.5,number:"2",shape:"rect",layer:"Top"}]}};
  for(const [id,x,y] of [["far",55,4],["on",45,15]])doc.items.push({id,kind:"part",def:"r",ref:id,value:"",x,y,angle:0,pinNets:{}});
  assert.deepEqual(ids(run(doc,["bendKeepout"],new Map([["r",fp]]))),["on"]);
  // Pads can have a keepout of their own, stricter or looser than the parts'.
  const set=JSON.parse(JSON.stringify(rules)),r=set.list.find(x=>x.type==="bendKeepout");
  doc.items=[{id:"P",kind:"part",def:"r",ref:"P",value:"",x:52,y:8,angle:0,pinNets:{}}];
  const near=(keepout,padKeepout)=>{r.keepout=keepout;if(padKeepout==null)delete r.padKeepout;else r.padKeepout=padKeepout;return run(doc,["bendKeepout"],new Map([["r",fp]]),R.validate(set)??set).length;};
  assert.deepEqual([near(.1),near(20),near(.1,20),near(20,.1)],[0,1,1,1]);
}
{
  // A bend may end at a cutout; one that ends in the flex cannot fold.
  const doc=board(),B=globalThis.WaffleBoardShape,ring=p=>p.map((q,k)=>B.line(q,p[(k+1)%p.length]));
  doc.boardShape={version:1,contour:ring(doc.outline),cutouts:[ring([[44,10],[46,10],[46,14],[44,14]])],sig:B.signature(doc.outline)};
  RF.addBend(doc,{a:[45,0],b:[45,10],angle:90,radius:1,name:"To slot"});
  assert.deepEqual(run(doc,["flexBuild"]).filter(v=>/cannot fold|can fold/.test(v.text)).map(v=>v.title),[]);
  RF.addBend(doc,{a:[38,0],b:[38,10],angle:90,radius:1,name:"Short"});
  assert.deepEqual(run(doc,["flexBuild"]).filter(v=>/can fold/.test(v.text)).map(v=>v.title),["Bend Short"]);
}
{
  // Through-hole parts are soldered from the far side, surface pads from their own.
  const th={id:"th",name:"H",footprint:{shapes:[],pads:[0,1,2,3,4,5,6].map(i=>({x:i*2.54-7.62,y:0,w:1.6,h:1.6,drill:1,number:String(i+1),shape:"round"}))}};
  const sm={id:"sm",name:"S",footprint:{shapes:[],pads:[{x:-1,y:0,w:1,h:1,number:"1",shape:"rect",layer:"Top"},{x:1,y:0,w:1,h:1,number:"2",shape:"rect",layer:"Top"}]}};
  const lib=new Map([["th",th],["sm",sm]]),set=JSON.parse(JSON.stringify(rules)),rule=set.list.find(x=>x.type==="stiffener");
  const at=(def,side,stiff,margin,grow=3)=>{
    const doc=board();doc.items=[def==="pad"?{id:"X",kind:"pad",x:45,y:15,w:1,h:1,shape:"rect",layer:"Top",net:"A",number:"1"}:{id:"X",kind:"part",def,ref:"J1",value:"",x:45,y:15,angle:0,pinNets:{},layer:side}];
    const w=def==="th"?8.42:1.5;if(stiff)RF.addStiffener(doc,{side:stiff,thickness:.2,points:[[45-w-grow,10],[45+w+grow,10],[45+w+grow,20],[45-w-grow,20]]});
    if(margin)rule.padMargin=margin;else delete rule.padMargin;
    return run(doc,["stiffener"],lib,set).map(v=>(v.severity||"error")+": "+v.text);
  };
  assert.deepEqual(at("th","Top","Top"),[],"stiffener under a through-hole part");
  assert.match(at("th","Top","Bottom").join(),/^error: .*solder side/);
  assert.match(at("th","Bottom","Top").join(),/^error: .*solder side/);
  assert.match(at("th","Top",null).join(),/^warning: .*without a top stiffener under it/);
  assert.deepEqual(at("sm","Top","Bottom"),[]);
  assert.match(at("sm","Top","Top").join(),/^error: .*same side/);
  assert.match(at("pad","Top","Top").join(),/^error: Pad .*same side/);
  assert.deepEqual(at("pad","Top","Bottom"),[]);
  // A via is one pad of its component, with one circle through all its layers or a land for each.
  const flexed=pads=>{const doc=board();doc.items=[{id:"X",kind:"part",def:"x",ref:"U1",value:"",x:45,y:15,angle:0,pinNets:{},layer:"Top"}];return run(doc,["stiffener"],new Map([["x",{id:"x",name:"X",footprint:{shapes:[],pads}}]]),set).map(v=>v.text).join();};
  const vias=[-1,0,1].map(y=>({kind:"via",number:String(y+4),layer:"Multi",x:0,y,w:.6,h:.6,diameter:.6,drill:.3})),min=rule.minPads;
  for(const more of [{},{shape:"square"},{stackMode:"full",padStack:{Top:{diameter:.7}}}]){
    const pads=[...sm.footprint.pads,...vias.map(v=>({...v,...more}))];
    rule.minPads=6;assert.equal(flexed(pads),"");rule.minPads=5;assert.match(flexed(pads),/5-pad component in flex/);
  }
  rule.minPads=min;
  // The stiffener's edge beyond the pads, when the rule asks for it.
  assert.deepEqual(at("sm","Top","Bottom",1,1.2),[]);assert.match(at("sm","Top","Bottom",1,.6).join(),/^error: Component J1 at Stiffener 1 \| 0\.6/);
  assert.deepEqual(at("sm","Top","Bottom",0,.6),[]);
}
{
  // Holes without plating are left out near bends, as the rule's help says; a plated pad without a ring is not.
  const doc=board();RF.addBend(doc,{a:[45,0],b:[45,30],angle:90,radius:2});
  const pad=(id,y,plated)=>({id,kind:"pad",x:45,y,w:1,h:1,drill:1,plated,shape:"round",layer:"All",number:id,net:""});
  doc.items.push(pad("bare",5,false),pad("ringless",15,true));
  assert.deepEqual(ids(run(doc,["flexVias"])),["ringless"]);
  assert.match(R.types.flexVias.help,/Holes without plating are not checked/);
}
// Stacked traces against a reference that shares no code with the check: step along each upper trace and look
// straight up and down for a lower one, then join the steps that lie close to each other.
{
  let seed=7;const rnd=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff,STEP=.02;
  const cross=(p,u,a,b)=>{ // where the normal through p meets segment ab, as a distance from p, or null
    const d=[b[0]-a[0],b[1]-a[1]],den=d[0]*u[0]+d[1]*u[1];if(Math.abs(den)<1e-12)return null;
    const t=((p[0]-a[0])*u[0]+(p[1]-a[1])*u[1])/den;return t<0||t>1?null:Math.hypot(a[0]+d[0]*t-p[0],a[1]+d[1]*t-p[1]);};
  const reference=items=>{
    const segs=l=>items.filter(i=>i.layer===l).flatMap(i=>i.points.slice(1).map((q,n)=>({a:i.points[n],b:q,w:i.width}))),low=segs("Bottom"),steps=[];
    for(const s of segs("Top")){
      const len=Math.hypot(s.b[0]-s.a[0],s.b[1]-s.a[1]),u=[(s.b[0]-s.a[0])/len,(s.b[1]-s.a[1])/len],n=Math.max(1,Math.round(len/STEP));
      for(let k=0;k<n;k++){
        const p=[s.a[0]+u[0]*len*(k+.5)/n,s.a[1]+u[1]*len*(k+.5)/n];if(p[0]<30||p[0]>70)continue;
        const over=low.some(q=>{const d=Math.hypot(q.b[0]-q.a[0],q.b[1]-q.a[1]),turn=Math.abs((q.b[0]-q.a[0])*u[0]+(q.b[1]-q.a[1])*u[1])/d;if(turn<Math.cos(20*Math.PI/180))return false;const g=cross(p,u,q.a,q.b);return g!=null&&g<(s.w+q.w)/2;});
        if(over)steps.push({p,len:len/n});
      }
    }
    const left=new Set(steps),out=[];
    while(left.size){const first=left.values().next().value,todo=[first];left.delete(first);let sum=0;while(todo.length){const s=todo.pop();sum+=s.len;for(const o of left)if(Math.hypot(o.p[0]-s.p[0],o.p[1]-s.p[1])<=.2){left.delete(o);todo.push(o);}}out.push(sum);}
    return out;
  };
  const limit=rules.list.find(r=>r.type==="flexRouting").minStackRun;let found=0;
  for(let n=0;n<60;n++){
    const doc=board(),items=[];
    // Each pair of nets of its own: an upper chain, whole or in pieces, and a lower one that wanders off it.
    const y0=5+rnd()*20,chain=(layer,off)=>{let x=22+rnd()*20,y=y0+off,points=[[x,y]];for(let k=0;k<7;k++){x+=.5+rnd()*5;y+=rnd()<.6?0:(rnd()-.5)*1.5;points.push([x,y]);}
      const net=layer==="Top"?"P":"Q";if(rnd()<.5)items.push(track(layer+n,points,layer,net));else points.slice(1).forEach((q,k)=>items.push((k%2?track:line)(layer+n+"_"+k,[points[k],q],layer,net)));};
    chain("Top",0);chain("Bottom",(rnd()-.5)*.3);doc.items.push(...items);
    const want=reference(items),got=run(doc,["flexRouting"]).filter(v=>v.check==="stack").map(v=>+/for ([\d.]+) mm/.exec(v.detail)[1]).sort((a,b)=>a-b);
    // Lengths agree to the reference's step; a stack that close to the limit may fall on either side of it.
    const text="case "+n+": "+got+" against "+want.map(x=>x.toFixed(2)),over=by=>want.filter(x=>x>limit+by).length;
    assert.ok(got.length>=over(.1)&&got.length<=over(-.1),text);
    for(const x of got)assert.ok(want.some(w=>Math.abs(w-x)<.1),text);
    for(const w of want)if(w>limit+.1)assert.ok(got.some(x=>Math.abs(w-x)<.1),text);
    found+=got.length;
  }
  assert.ok(found>15,"the random boards have stacks: "+found);
}
// Near linear: many parallel traces over each other, each in short pieces.
{
  const time=n=>{const doc=board();for(let i=0;i<n;i++){const y=1+(i%70)*.4,x=31+Math.floor(i/70)*.4;doc.items.push(track("p"+i,[[x,y],[x+.4,y]],i%2?"Top":"Bottom","N"+i%70,.1));}const t=process.cpuUsage();R.drc(doc,new Map(),rules,{types:["flexRouting"]});const u=process.cpuUsage(t);return (u.user+u.system)/1000;};
  time(500);const small=Math.min(time(1500),time(1500)),large=Math.min(time(6000),time(6000));
  assert.ok(large<small*10+50,"6000 tracks "+large.toFixed(0)+" ms against "+small.toFixed(0)+" ms for 1500");
}
{
  // Copper layers that follow each other in the flex are neighbours in the rigid part, as far apart as there.
  const stacks=doc=>run(doc,["flexBuild"]).filter(v=>v.check==="stackup");
  assert.deepEqual(stacks(board(2)),[]);
  const apart=stacks(board(4));assert.equal(apart.length,1);assert.match(apart[0].detail,/not neighbours in the rigid part; it has 2 copper layers between them/);
  const thick=board(2);thick.stackup.layers.find(l=>l.type==="Dielectric").thickness=1.04;
  assert.match(stacks(thick)[0].detail,/the flex has 50 µm between these layers and the rigid part 1040 µm/);
  // A waiver of one stack fault covers neither a worse one nor the other kind.
  {
    const W=globalThis.WaffleDRCWaivers,active=()=>W.split(thick,stacks(thick)).active.length;
    const at=mm=>{thick.stackup=A.clone(thick.stackup);thick.stackup.layers.find(l=>l.type==="Dielectric").thickness=mm;return stacks(thick)[0].detail;};
    W.add(thick,stacks(thick)[0],{note:"agreed"});assert.equal(active(),0);
    assert.match(at(.9),/part 900/);assert.equal(active(),0,"closer to equal");assert.match(at(1.5),/part 1500/);assert.equal(active(),1,"worse");at(1.04);assert.equal(active(),0);
    thick.stackup=board(4).stackup;assert.match(stacks(thick)[0].detail,/not neighbours/);assert.equal(active(),1,"the other kind");
  }
}
{
  // A part across the border of a rigid and a flex region; beside it, and over two flex regions, none.
  const fp={id:"r",name:"R",footprint:{shapes:[],pads:[-1,1].map((x,k)=>({x,y:0,w:.5,h:.5,number:String(k+1),shape:"rect",layer:"Top"}))}};
  const doc=board(2);for(const [id,x] of [["on",30.2],["rigid",27],["flex",33],["flexes",60]])doc.items.push({id,kind:"part",def:"r",ref:id,value:"",x,y:15,angle:0,pinNets:{}});
  const got=run(doc,["stiffener"],new Map([["r",fp]])).filter(v=>v.check==="border");
  assert.deepEqual(got.map(v=>[v.id,v.severity]),[["on","warning"]]);assert.match(got[0].title,/^Component on across /);
}
{
  // Track ends in a bend zone: only copper that stops there, or changes width, is told.
  const doc=board();RF.addBend(doc,{a:[45,0],b:[45,30],angle:90,radius:2,name:"Bend 1"});
  const pieces=(id,y,gap,width=.2)=>doc.items.push(track(id+"1",[[35,y],[45,y]],"Top",id),track(id+"2",[[45+gap,y],[55,y]],"Top",id,width));
  pieces("same",3,0);pieces("micron",6,.004);pieces("wider",9,0,.4);pieces("apart",12,.5);
  doc.items.push(track("main",[[35,15],[55,15]],"Top","T"),track("tee",[[45,15.003],[45,18]],"Top","T"),track("deadEnd",[[35,21],[45,21]],"Top","D"),
    track("pour",[[35,25],[45,25]],"Top","G"),region("area",44,24,3,2));
  const got=run(doc,["flexRouting"]).filter(v=>v.check==="end"||v.check==="width").map(v=>v.id+" "+v.check).sort();
  assert.deepEqual(got,["apart1 end","apart2 end","deadEnd end","tee end","wider1 width"]);
  assert.match(run(doc,["flexRouting"]).find(v=>v.id==="deadEnd").title,/ in Bend 1$/);
}
// Teardrops against a reference that walks each track in small steps and asks the drawn shapes for copper beside it.
// After Tools > Teardrops, what is left has a reason.
{
  for(const m of ["router","teardrops"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  let seed=11;const rnd=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;let real=0,left=0,made=0;
  const inPad=(p,q)=>{const a=-(p.angle||0)*Math.PI/180,x=q[0]-p.x,y=q[1]-p.y,X=Math.abs(x*Math.cos(a)-y*Math.sin(a)),Y=Math.abs(x*Math.sin(a)+y*Math.cos(a));
    if(p.shape==="rect")return X<=p.w/2&&Y<=p.h/2;const r=Math.min(p.w,p.h)/2;return Math.hypot(Math.max(0,X-p.w/2+r),Math.max(0,Y-p.h/2+r))<=r;};
  for(let n=0;n<40;n++){
    const doc=board(),pads=[];
    for(let k=0;k<4;k++){
      const long=rnd()<.6,pad={id:"p"+k,kind:"pad",number:String(k),x:38+k*5,y:15,w:long?2.4:.8,h:.8,shape:rnd()<.5?"rect":"round",angle:[0,90,30][Math.floor(rnd()*3)],layer:"Top",net:"N"+k};
      const off=(rnd()-.5)*(long?1.4:.2),t=(pad.angle||0)*Math.PI/180,edge=rnd()<.2,a=edge?t:rnd()*2*Math.PI,side=edge?.34:0,len=rnd()<.15?.1:2;
      const from=[pad.x+Math.cos(t)*off-Math.sin(t)*side,pad.y+Math.sin(t)*off+Math.cos(t)*side];
      pads.push(pad);doc.items.push(pad,track("t"+k,[from,[from[0]+Math.cos(a)*len,from[1]+Math.sin(a)*len]],"Top",pad.net,.1+rnd()*.2));
    }
    const told=()=>run(doc,["flexRouting"]).filter(v=>v.check==="teardrop"),want=[];
    pads.forEach((pad,k)=>{const {points:[a,b]}=doc.items.find(i=>i.id==="t"+k);for(let s=0;s<=1;s+=.001)if(!inPad(pad,[a[0]+(b[0]-a[0])*s,a[1]+(b[1]-a[1])*s])){want.push(["t"+k,[a[0]+(b[0]-a[0])*s,a[1]+(b[1]-a[1])*s]]);break;}});
    const got=told();assert.deepEqual(got.map(v=>v.id).sort(),want.map(w=>w[0]).sort(),"board "+n);
    for(const [id,at] of want){const v=got.find(v=>v.id===id);assert.ok(Math.hypot(v.at[0]-at[0],v.at[1]-at[1])<.01,"board "+n+": "+id+" is marked where the track leaves the pad");}
    real+=want.length;
    const plan=WaffleTeardrops.plan(doc,new Map(),{clearance:false});doc.items.push(...plan.add);made+=plan.add.length;
    assert.deepEqual(R.staleTeardrops(doc,new Map()),[],"board "+n+": no fresh teardrop is stale");
    // Each one made widens its track outside the pad.
    for(const d of plan.add){const pad=pads.find(p=>p.id===d.teardropAnchor);assert.ok(d.points.some(q=>!inPad(pad,q)),"board "+n+": the teardrop reaches past its pad");}
    for(const v of told()){left++;assert.match(v.detail,/nearer its middle|bends too soon/,"board "+n+": "+v.detail);}
  }
  assert.ok(real>100&&made>70&&left>0,JSON.stringify({real,made,left}));
  // Copper of the net that covers the joint widens it, whatever drew it; copper of another net does not.
  const doc=board(),via=y=>({id:"v"+y,kind:"via",x:41,y,diameter:.8,drill:.4,net:"G"});
  doc.items.push(via(5),track("free",[[41,5],[46,5]],"Top","G"),via(10),track("covered",[[41,10],[46,10]],"Top","G"),region("area",40.8,9,2,2),
    via(15),track("inside",[[41,15],[41.2,15]],"Top","G"),via(20),track("other",[[41,20],[46,20]],"Top","G"),{...region("foreign",41.3,19,2,2),net:"X"});
  assert.deepEqual(run(doc,["flexRouting"]).filter(v=>v.check==="teardrop").map(v=>v.id).sort(),["free","other"]);
  // A teardrop is not solid copper, one from an imported file included.
  doc.items.push({...region("imported",25,20,1,1),groupId:"teardrop:imported"});
  assert.deepEqual(ids(run(doc,["flexCopper"])),["area","foreign"]);
}
console.log("flex-drc ok");
