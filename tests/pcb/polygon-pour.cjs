"use strict";

// Polygon pour engine: geometry, clearance, relief, dead copper, priority,
// stored-region compatibility and performance. Run with Node 18+.
const assert=require("node:assert/strict");
const {segSeg} = require("../support/segment-distance.cjs");
const {checkThroughput} = require("../analysis/timing-check.js");
for(const m of ["model","spatial","pcb-appearance","pcb-pours","pcb-import","polygon-pour"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
if(!globalThis.performance)globalThis.performance=require("node:perf_hooks").performance;
const PP=WafflePolygonPour;
const ok=(c,msg)=>assert.ok(c,msg);
function near(a,b,eps,msg){ok(Math.abs(a-b)<=eps,msg+" (got "+a+", want "+b+" ±"+eps+")");}
function ringArea(r){let s=0;const n=r.length>>1;for(let i=0,j=n-1;i<n;j=i++)s+=r[2*j]*r[2*i+1]-r[2*i]*r[2*j+1];return s/2;}
function regionArea(reg){const rs=PP.rings(reg);return Math.abs(ringArea(rs[0]))-rs.slice(1).reduce((s,r)=>s+Math.abs(ringArea(r)),0);}
const totalArea=regs=>regs.reduce((s,r)=>s+regionArea(r),0);
function pip(x,y,r){let ins=false;const n=r.length>>1;for(let i=0,j=n-1;i<n;j=i++){const x1=r[2*j],y1=r[2*j+1],x2=r[2*i],y2=r[2*i+1];if((y1>y)!==(y2>y)&&x<x1+(y-y1)*(x2-x1)/(y2-y1))ins=!ins;}return ins;}
function inRegions(x,y,regs){for(const g of regs){const rs=PP.rings(g);if(pip(x,y,rs[0])&&!rs.slice(1).some(h=>pip(x,y,h)))return true;}return false;}
// minimum distance between region boundaries and a set of segments (centre lines / polygon edges)
function minDist(regs,segs){
  let m=Infinity;
  for(const g of regs)for(const r of PP.rings(g)){const n=r.length>>1;for(let i=0,j=n-1;i<n;j=i++){const a=[r[2*j],r[2*j+1]],b=[r[2*i],r[2*i+1]];for(const [c,d] of segs)m=Math.min(m,segSeg(a,b,c,d));}}
  return m;
}
const rect=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
function board(items,outline=rect(0,0,50,40),extra={}){return {kind:"pcb",items,outline,rules:{format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.2,trackWidth:.15,viaDrill:.3},nets:{}},...extra};}
let nid=0;const id=()=>"i"+(++nid);
const via=(x,y,net,d=.6)=>({id:id(),kind:"via",x,y,diameter:d,drill:.3,layer:"Multi",net});
const track=(pts,net,width=.25,layer="Top")=>({id:id(),kind:"track",points:pts,width,layer,net});

// ---- cases
{
  const p=PP.make(rect(0,0,30,20),{id:"ground",layer:"Top",removeDeadCopper:false});
  const invalid={id:"void",kind:"polygon",layer:"Top",cutout:true,points:[[5,5],[10,5],[10,NaN],[5,10]]};
  const shapes=(d,options)=>PP._internal.prepare(d,new Map(),p,options).task.shapes.map(s=>Array.from(s.ring));
  for(const options of [{},{keyed:true,frame:{ox:15,oy:10,S:100000,extent:160}}])
    assert.deepEqual(shapes(board([p,invalid]),options),shapes(board([p]),options),"a non-finite cutout cannot turn into copper geometry at zero");
}
{
  // The outline alone fits the finest frame. A cutout that overlaps the pour
  // can extend well beyond it, even far enough to require a larger clearance margin.
  const p=PP.make(rect(0,0,30,20),{id:"plane",layer:"Top",removeDeadCopper:false});
  for(const reach of [180,500]){
    const cutout=PP.make(rect(5,5,reach,10),{id:"void",layer:"Top",cutout:true});
    const doc=board([p,cutout,via(3,3,"SIG")]);
    const prepare=opts=>PP._internal.prepare(doc,new Map(),p,opts);
    const eager=prepare({clearance:.2}),deferred=prepare({clearanceFor:()=>.2});
    assert.ok(eager.S<100000);
    assert.equal(eager.S,deferred.S);
    assert.deepEqual(eager.task,deferred.task,"all rings use the final verified scale");
    assert.deepEqual(eager.arcs,deferred.arcs);
  }
}

// 1. simple full-board pour, one anchor
{
  const p=PP.make(rect(-5,-5,55,45),{net:"GND",layer:"Top"});
  const doc=board([via(25,20,"GND"),p]);
  const regs=PP.pour(doc,null,p,{});
  ok(regs.length===1,"simple: one region");
  near(totalArea(regs),2000,1e-6,"simple: clipped to board outline area");
  ok(regs[0].links.length===1&&regs[0].links[0][0]===doc.items[0].id,"simple: link to via");
  ok(regs[0].polygon===p.id&&regs[0].layer==="Top"&&regs[0].net==="GND","simple: tags");
  const c=WafflePCBPours.contours(regs[0]);ok(c.length===1&&c[0].length===8,"simple: pcb-pours decodes 4-vertex outline");
}
// 2. other-net track crossing the pour splits it
{
  const t=track([[-5,20],[55,20]],"SIG",.25);
  const p=PP.make(rect(0,0,50,40),{net:"GND"});
  const doc=board([t,via(10,10,"GND"),via(10,30,"GND"),p]);
  const regs=PP.pour(doc,null,p,{});
  ok(regs.length===2,"track: two halves, got "+regs.length);
  near(totalArea(regs),2000-50*(.25+.4),.003,"track: area minus clearance band");
  const d=minDist(regs,[[[-5,20],[55,20]]]);
  near(d,.125+.2,1e-4,"track: boundary-to-centreline distance = w/2+clearance");
  // diagonal track: clearance >= w/2+c and close to it
  const t2=track([[3,3],[47,36]],"SIG",.3);
  const doc2=board([t2,via(40,5,"GND"),via(5,35,"GND"),p]);
  const r2=PP.pour(doc2,null,p,{});
  const d2=minDist(r2,[[[3,3],[47,36]]]);
  ok(d2>=.15+.2-1e-5&&d2<=.15+.2+.0127+1e-4,"diagonal track clearance "+d2);
  // stadium caps: track end inside pour
  const t3=track([[20,20],[30,20]],"SIG",.4);
  const r3=PP.pour(board([t3,via(5,5,"GND"),p]),null,p,{});
  const d3=minDist(r3,[[[20,20],[30,20]]]);
  ok(d3>=.2+.2-1e-5&&d3<=.4+.0127+1e-4,"stadium cap clearance "+d3);
  near(totalArea(r3),2000-(10*.8+Math.PI*.4*.4),.02,"stadium hole area");
}
// 3. same-net pad with thermal relief
{
  const pad={id:id(),kind:"pad",x:10,y:10,w:1.5,h:1.5,drill:.8,shape:"round",layer:"Multi",net:"GND",number:"1"};
  const p=PP.make(rect(0,0,50,40),{net:"GND",reliefAirGap:.3,reliefConductorWidth:.25});
  const doc=board([pad,p]);
  const regs=PP.pour(doc,null,p,{});
  ok(regs.length===1,"relief: one region");
  ok(inRegions(10+.75+.15,10,regs),"relief: spoke +x present");
  ok(inRegions(10,10-.75-.15,regs),"relief: spoke -y present");
  ok(!inRegions(10+.75+.15,10+.4,regs),"relief: air gap between spokes");
  // As Altium's spoke tracks, the spokes run from the land's centre across the land.
  ok(inRegions(10,10,regs)&&inRegions(10+.5,10,regs),"relief: spokes cross the land");
  ok(!inRegions(10+.4,10+.4,regs),"relief: the land between the spokes is not poured");
  ok(inRegions(10+.75+.35,10+.6,regs),"relief: copper beyond gap");
  ok(regs[0].links.length===1,"relief: island linked to pad via spokes");
  // expected area: board - the gap disc r=1.05 less the spoke cross within it
  const rg=1.05,cw=.125,strip=r=>2*(cw*Math.sqrt(r*r-cw*cw)+r*r*Math.asin(cw/r));
  const holeArea=Math.PI*rg*rg-(2*strip(rg)-4*cw*cw);
  near(totalArea(regs),2000-holeArea,.03,"relief: area");
  // 45 degree, 2 entries
  const p2=PP.make(rect(0,0,50,40),{net:"GND",reliefEntries:2,reliefAngle:45});
  const r2=PP.pour(board([pad,p2]),null,p2,{});
  const s=Math.SQRT1_2*(.75+.2);
  ok(inRegions(10+s,10+s,r2)&&inRegions(10-s,10-s,r2)&&!inRegions(10+s,10-s,r2),"relief: two 45° spokes");
  // direct connect
  const p3=PP.make(rect(0,0,50,40),{net:"GND",connectStyle:"direct"});
  const r3=PP.pour(board([pad,p3]),null,p3,{});
  near(totalArea(r3),2000,1e-6,"direct: no hole");
  // other-net pad: clearance to rotated rect pad
  const sp={id:id(),kind:"pad",x:25,y:20,w:2,h:1,angle:30,shape:"rect",layer:"Top",net:"SIG"};
  const r4=PP.pour(board([sp,via(5,5,"GND"),p]),null,p,{});
  const c=Math.cos(Math.PI/6),sn=Math.sin(Math.PI/6),corners=[[-1,-.5],[1,-.5],[1,.5],[-1,.5]].map(([x,y])=>[25+x*c-y*sn,20+x*sn+y*c]);
  const d=minDist(r4,corners.map((q,i)=>[q,corners[(i+1)%4]]));
  ok(d>=.2-1e-5&&d<=.2+.0127+1e-4,"rect pad clearance "+d);
  // As Altium cuts it, a rectangular land's clearance keeps square corners (the land grown by .2 on each side).
  near(totalArea(r4),2000-(2+.4)*(1+.4),.01,"rect pad cut area");
}
// 3b. relief shapes as Altium cuts them
{
  const smd=(x,y,w,h,net="GND",o={})=>({id:id(),kind:"pad",x,y,w,h,shape:"rect",layer:"Top",net,number:"1",...o});
  const gnd=o=>PP.make(rect(0,0,50,40),{net:"GND",reliefAirGap:.3,reliefConductorWidth:.25,...o});
  // A spoke stops at its own air gap: the long land's spoke does not fill its neighbour's gap. (Its
  // edge meets the copper below that gap; a spoke whose end lies wholly in it meets none and is not drawn.)
  {
    const p=gnd(),long=smd(10,10,4,.6),small=smd(12.9,10.6,.6,.6),regs=PP.pour(board([long,small,via(30,30,"GND"),p]),null,p,{});
    ok(inRegions(12.2,9.94,regs),"relief: the long land's spoke crosses its own gap");
    ok(!inRegions(12.45,10.05,regs),"relief: no spoke in the neighbouring land's air gap");
    const lone=smd(12.9,10.45,.6,.6),r2=PP.pour(board([long,lone,via(30,30,"GND"),p]),null,p,{});
    ok(!inRegions(12.2,10,r2)&&!inRegions(11.5,10,r2),"relief: a spoke ending in a neighbour's air gap is not drawn");
  }
  // A rectangular land's air gap keeps square corners.
  {
    const p=gnd(),regs=PP.pour(board([smd(10,10,1,1),via(30,30,"GND"),p]),null,p,{});
    ok(!inRegions(10.5+.28,10.5+.28,regs),"relief: square corner of the air gap");
    ok(inRegions(10.5+.32,10.5+.32,regs),"relief: copper past the square corner");
    near(totalArea(regs),2000-(1.6*1.6-(2*1.6*.25-.25*.25)),.001,"relief: square gap area");
  }
  // Not pouring over same-net objects keeps their clearance, but a spoke still crosses it.
  {
    const p=gnd({pourOverSameNet:false}),t=track([[10,10],[10.3,10]],"GND",.4);
    const regs=PP.pour(board([smd(10,10,1,1),t,via(30,30,"GND"),p]),null,p,{});
    ok(inRegions(10.6,10,regs)&&inRegions(10.15,10,regs),"relief: the spoke crosses the same-net track's clearance");
    ok(!inRegions(10.6,10.3,regs),"relief: the same-net track's clearance stays clear beside the spoke");
  }
  // A land the outline does not reach connects by its own style, not as a default relief.
  {
    const p=PP.make(rect(0,0,20,20),{net:"GND",connectStyle:"direct",reliefAirGap:.3});
    const regs=PP.pour(board([smd(20.6,10,1,1),via(5,5,"GND"),p]),null,p,{});
    ok(inRegions(19.9,10.3,regs),"relief: no air gap cut for a direct land outside the outline");
  }
  // Spokes that reach no copper are not poured (a land walled in by another net).
  {
    const p=gnd(),c=[[9,9],[11,9],[11,11],[9,11],[9,9]],loop=track(c,"SIG",.2);
    const regs=PP.pour(board([smd(10,10,1,1),loop,via(30,30,"GND"),p]),null,p,{});
    ok(!inRegions(10,10,regs)&&!inRegions(10.6,10,regs),"relief: no spokes where none reaches copper");
    ok(regs.length===1,"relief: only the main island ("+regs.length+")");
  }
  // Spokes join the copper after the island tests, as Altium adds its spoke tracks: a pocket that
  // only a spoke ties to the pour is an island of its own (here under the area limit), and a spoke
  // that meets no copper is not drawn, with Remove Dead Copper off too (seen on public Altium boards).
  for(const removeDeadCopper of [false,true]){
    const p=gnd({removeDeadCopper,islandAreaThreshold:2}),pad=smd(10,10,.6,.6);
    const walls=[track([[9.7,10.8],[12,10.8]],"SIG"),track([[9.7,9.2],[12,9.2]],"SIG"),track([[12,9.2],[12,10.8]],"SIG")];
    const regs=PP.pour(board([pad,...walls,via(30,30,"GND"),p]),null,p,{}),tag=" (dead copper "+(removeDeadCopper?"on":"off")+")";
    ok(inRegions(9.5,10,regs)&&inRegions(9.9,10,regs),"relief: the spoke to the pour is drawn"+tag);
    ok(!inRegions(11.1,10,regs),"relief: the pocket reached only through the land goes with the area limit"+tag);
    ok(!inRegions(10.45,10,regs),"relief: no spoke into the removed pocket"+tag);
    ok(!inRegions(10,10.4,regs)&&!inRegions(10,9.6,regs),"relief: no spoke into the other net's clearance"+tag);
    ok(regs.length===1&&regs[0].links.length===2,"relief: one island, linked to the via and the land"+tag);
  }
  // Copper links to a land only through a drawn spoke that joins them, never through the probe
  // that predicted the spoke: a spoke the outline clips short of the land, or one an obstacle cuts
  // on its way across the gap, connects nothing (and the copper it alone kept is dead).
  for(const removeDeadCopper of [true,false]){
    const tag=" (dead copper "+(removeDeadCopper?"on":"off")+")";
    {
      // The land lies 0.1 mm outside the outline, within its air gap of it.
      const p=PP.make(rect(0,0,20,20),{net:"GND",reliefAirGap:.3,reliefConductorWidth:.25,removeDeadCopper});
      const land=smd(20.4,10,.6,.6),regs=PP.pour(board([land,p]),null,p,{});
      ok(regs.every(r=>!r.links.some(l=>l[0]===land.id)),"relief: no link to a land the clipped spoke does not reach"+tag);
      ok(removeDeadCopper?regs.length===0:regs.length===1,"relief: the unconnected pour goes with dead copper ("+regs.length+")"+tag);
    }
    {
      // Foreign vias inside a 1 mm air gap cut both spokes; the probes past the gap still meet copper.
      const p=PP.make(rect(0,0,20,20),{net:"GND",reliefAirGap:1,reliefConductorWidth:.25,reliefEntries:2,reliefAngle:90,removeDeadCopper});
      const land=smd(10,10,.6,.6),cut=x=>({id:id(),kind:"via",x,y:10,diameter:.2,drill:.1,layer:"Multi",net:"SIG"});
      const regs=PP.pour(board([land,cut(10.7),cut(9.3),p]),null,p,{});
      ok(regs.every(r=>!r.links.length),"relief: no link through spokes cut on their way"+tag);
      ok(removeDeadCopper?regs.length===0:regs.length===1&&inRegions(5,10,regs),"relief: the copper only cut spokes reached is dead ("+regs.length+")"+tag);
      ok(!inRegions(10.35,10,regs)&&!inRegions(11.15,10,regs),"relief: no stub of a cut spoke is drawn"+tag);
    }
  }
  // A hatched pour's spokes are tracks over the hatch openings that run on past the gap to meet a
  // hatch line: nearly every land joins the hatch (a land whose spokes all end in openings does not).
  {
    const lands=[];for(let i=0;i<20;i++)for(let j=0;j<10;j++)lands.push(smd(5+i*1.737+j*.113,5+j*2.913,.6,.6));
    const p=PP.make(rect(0,0,50,40),{net:"GND",fillMode:"hatched",hatchPitch:1,hatchWidth:.25,reliefAirGap:.254,reliefConductorWidth:.254});
    const v=via(1,1,"GND"),regs=PP.pour(board([...lands,v,p]),null,p,{});
    const main=regs.filter(r=>r.links.some(l=>l[0]===v.id)),linked=new Set(main.flatMap(r=>r.links.map(l=>l[0])));
    const n=lands.filter(q=>linked.has(q.id)).length;
    ok(regs.length===1&&n>=185,"relief: hatched spokes join "+n+" of 200 lands to the hatch in "+regs.length+" island(s)");
  }
}
// 4. nested islands and dead copper
{
  const loop=track([[15,10],[35,10],[35,30],[15,30],[15,10]],"SIG",.3);
  const inner=track([[22,17],[28,17],[28,23],[22,23],[22,17]],"SIG2",.3);
  const p=PP.make(rect(0,0,50,40),{net:"GND"});
  const anchors=[via(5,5,"GND"),via(25,13,"GND"),via(25,20,"GND")];
  const regs=PP.pour(board([loop,inner,...anchors,p]),null,p,{});
  ok(regs.length===3,"nested: three islands (outer, ring, centre) got "+regs.length);
  ok(regs.some(r=>PP.rings(r).length===2),"nested: ring island has a hole");
  const outer=regs.find(r=>r.bounds[0]<1);ok(outer&&PP.rings(outer).length===2,"nested: outer island has the loop hole");
  // remove centre anchor: centre island is dead
  const st={};
  const r2=PP.pour(board([loop,inner,anchors[0],anchors[1],p]),null,p,{stats:st});
  ok(r2.length===2&&st.deadIslands===1,"dead copper: centre removed ("+r2.length+","+st.deadIslands+")");
  const st3={};const p3={...p,removeDeadCopper:false};
  const r3=PP.pour(board([loop,inner,anchors[0],p3]),null,p3,{stats:st3});
  ok(r3.length===3,"dead copper off keeps all islands");
}
// 5. board clipping non-convex board, priority between polygons
{
  const outline=[[0,0],[40,0],[40,30],[20,30],[20,15],[0,15]];
  const gnd=PP.make(rect(-1,-1,41,31),{net:"GND",pourIndex:0});
  const vcc=PP.make(rect(10,5,30,25),{net:"VCC",pourIndex:1});
  const doc=board([via(5,5,"GND"),via(30,25,"GND"),via(15,8,"VCC"),gnd,vcc],outline);
  const res=PP.repourAll(doc,null,{});
  const g=res.regions.filter(r=>r.net==="GND"),v=res.regions.filter(r=>r.net==="VCC");
  near(totalArea(g),40*15+20*15-Math.PI*.25,.02,"board clip: gnd fills non-convex board minus VCC via clearance");
  ok(v.length===1&&Math.abs(totalArea(v)-Math.PI*.09)<.005,"priority: vcc only fills the clearance hole around its via (got "+v.length+")");
  // reverse priority: VCC first then GND avoids VCC with clearance
  vcc.pourIndex=0;gnd.pourIndex=1;
  const res2=PP.repourAll(doc,null,{});
  const g2=res2.regions.filter(r=>r.net==="GND"),v2=res2.regions.filter(r=>r.net==="VCC");
  const vArea=totalArea(v2);
  ok(v2.length>=1&&vArea>100,"priority: vcc poured first ("+vArea+")");
  const vsegs=[];for(const r of v2)for(const ring of PP.rings(r)){const n=ring.length>>1;for(let i=0,j=n-1;i<n;j=i++)vsegs.push([[ring[2*j],ring[2*j+1]],[ring[2*i],ring[2*i+1]]]);}
  const d=minDist(g2,vsegs);
  ok(d>=.2-1e-5&&d<.2+.0127+1e-4,"priority: gnd keeps clearance from vcc pour "+d);
  ok(PP.polygons(doc)[0]===vcc,"pour order by pourIndex");
}
// 6. apply / signature / stale
{
  const p=PP.make(rect(0,0,50,40),{net:"GND"});
  const t=track([[5,20],[45,20]],"SIG");
  const doc=board([t,via(10,10,"GND"),via(10,30,"GND"),p],undefined,{name:"b",id:"d",grid:.25,notes:[]});
  const defs=new Map();
  PP.apply(doc,defs);
  ok(doc.pcbDrawing.pours.length===1,"apply stores regions");
  ok(/^[0-9a-f]{16}$/.test(doc.sourcePourSignature),"apply stores signature");
  ok(doc.sourcePourSignature===WafflePCBPours.signature(doc,defs),"canvas pourState would read source");
  ok(PP.state(doc,defs)==="source"&&PP.stale(doc,defs).length===0,"fresh");
  t.points[1][0]=40;
  ok(PP.state(doc,defs)==="stale"&&PP.stale(doc,defs)[0]===p.id,"track edit marks stale");
  t.points[1][0]=45;p.reliefAirGap=.5;
  ok(PP.stale(doc,defs)[0]===p.id,"setting change marks polygon stale");
  PP.apply(doc,defs);ok(PP.state(doc,defs)==="source","repoured");
  // model validation of stored regions (polygon item removed: model.js does not know the kind yet)
  // (the scratch board's own rules are not a project field: boards read the project rule book)
  const proj={format:"atrium",version:1,name:"x",library:[],documents:[{...doc,rules:undefined,items:doc.items.filter(i=>i.kind!=="polygon")}]};
  let valid=true;try{Waffle.validate(JSON.parse(JSON.stringify(proj)));}catch(e){valid=e.message;}
  ok(valid===true,"stored regions pass Waffle.validate: "+valid);
  // imported copper stays, whatever the board does
  const imp={layer:"Bottom",net:"GND",bounds:[0,0,1,1],count:1,data:PP.encode([[0,0,1,0,1,1]],"Bottom","GND").data};
  const d2=board([via(10,10,"GND")],undefined,{});d2.pcbDrawing={annotations:{},pours:[imp]};d2.sourcePourSignature=WafflePCBPours.signature(d2,defs);
  const p2=PP.make(rect(0,0,50,40),{net:"GND"});d2.items.push(p2);
  PP.apply(d2,defs);ok(d2.pcbDrawing.pours.length===2&&d2.pcbDrawing.pours[0]===imp,"imported region kept when only polygons changed");
  d2.items[0].x=11;PP.apply(d2,defs);ok(d2.pcbDrawing.pours.length===2&&d2.pcbDrawing.pours[0]===imp,"and when other objects changed");
  ok(PP.validate(p2)===p2,"validate");
}
// 7. booleans
{
  const u=PP.union([rect(0,0,2,2),rect(1,1,3,3)]);ok(u.length===1&&u[0].outline.length===8,"union L-shape");
  const d=PP.difference([rect(0,0,4,4)],[rect(1,1,3,3)]);ok(d.length===1&&d[0].holes.length===1,"difference hole");
  const t=PP.difference([rect(0,0,2,2),rect(2,2,4,4)],[]);ok(t.length===2,"touching squares stay separate rings: "+t.length);
  const x=PP.intersection([rect(0,0,2,2)],[rect(1,1,3,3)]);ok(x.length===1&&Math.abs(Math.abs(ringArea(x[0].outline.flat()))-1)<1e-9,"intersection");
  const s=PP.union([rect(0,0,2,2),rect(0,0,2,2),rect(2,0,4,2)]);ok(s.length===1&&s[0].outline.length===4,"coincident edges merge: "+s[0]?.outline.length);
}
// Rounded crossings between these two triangles require a snap round. The
// points (5,6) and (5,7) are shared by both paths. Each fragment must retain
// its original class, winding and arc tag, including custom overlay metadata.
{
  const core=PP._internal.core;
  const rings=[[5,8,3,4,7,0],[8,2,10,0,5,7]];
  const paths=[
    [[5,8],[5,7],[3,4],[7,0],[5,6],[5,7],[5,8]],
    [[8,2],[10,0],[8,2],[5,6],[5,7],[5,6],[8,2]]
  ];
  for(const [classes,signs] of [[[2,3],[1,-1]],[[258,0],[0.5,-1]]]){
    const shapes=rings.map((ring,i)=>({ring,cls:classes[i],sign:signs[i],tags:[4097+i,4097+i,4097+i]}));
    const stats={},edges=core.planarize(core.edgeList(shapes),stats);
    const expected=paths.flatMap((points,i)=>points.slice(1).map((end,j)=>
      [...points[j],...end,classes[i],signs[i],4097+i]));
    const rows=Array.from(edges.X1,(_,i)=>[edges.X1[i],edges.Y1[i],edges.X2[i],edges.Y2[i],edges.C[i],edges.S[i],edges.T[i]]);
    assert.equal(stats.passes,13);
    assert.deepEqual(rows,expected);
  }
}
// Merge uses fixed-width winding storage on large integer inputs. Coincidence
// can cancel one class and leave another while vertex IDs and arc tags stay ordered.
{
  const core=PP._internal.core,K=6;
  const rows=[
    [0,0,0,0,0,0,0],
    [3,0,1,0,1,3,15], [1,0,3,0,1,3,15], [1,0,3,0,5,2,16],
    [4,0,5,0,0,7,20], [6,0,6,0,2,-1,25], [7,0,7,0,2,0,26],
    [8,0,9,0,0,1,30], [9,0,8,0,0,1,30],
  ];
  const columns=["X1","Y1","X2","Y2","C","S","T"];
  function snapped(size,sign) {
    const E=Object.fromEntries(columns.map(c=>[c,c==="S"?new Float64Array(size):new Int32Array(size)]));
    for(let i=0;i<rows.length;i++)for(let j=0;j<columns.length;j++)E[columns[j]][i]=rows[i][j];
    E.S[4]=sign;
    return E;
  }
  const small=core.merge(snapped(rows.length,7),K);
  const large=core.merge(snapped(175000,7),K);
  assert.deepEqual(large,small,"storage size must not change winding sums or output IDs");
  assert.deepEqual(Array.from(large.A),[1,3,5]);
  assert.deepEqual(Array.from(large.B),[2,4,5]);
  assert.deepEqual(Array.from(large.T),[-1,20,25]);
  assert.deepEqual(Array.from(large.D),[0,0,0,0,0,2, 7,0,0,0,0,0, 0,0,-1,0,0,0]);
  assert.equal(large.D.buffer.byteLength,large.X1.length*K*Int32Array.BYTES_PER_ELEMENT);
  // A winding above the signed range is live before the final Int32 conversion.
  const wide=core.merge(snapped(175000,2**32),K);
  assert.deepEqual(wide,core.merge(snapped(rows.length,2**32),K));
  assert.equal(wide.D[K],0);
  assert.equal(wide.X1.length,3);
}
// 8. footprint pads, part rotation, SMD on other side ignored
{
  const fp={pads:[{number:"1",x:-1,y:0,w:.8,h:1.2,shape:"rect",layer:"Top"},{number:"2",x:1,y:0,w:.8,h:1.2,shape:"rect",layer:"Top"},{number:"3",x:0,y:3,w:1,h:1,shape:"rect",layer:"Bottom"}],shapes:[]};
  const defs=new Map([["fp",{id:"fp",footprint:fp}]]);
  const part={id:id(),kind:"part",def:"fp",x:20,y:20,angle:90,pinNets:{"1":"GND","2":"SIG","3":"SIG"}};
  const p=PP.make(rect(0,0,50,40),{net:"GND"});
  const regs=PP.pour(board([part,p]),defs,p,{});
  ok(regs.length===1&&regs[0].links.some(l=>l[1]==="pad0"),"part: relief to pad 1 links "+JSON.stringify(regs[0]?.links));
  ok(!inRegions(20,21,regs)&&!inRegions(20.75,21,regs)&&inRegions(20,21.7,regs),"part: pad 2 at rotated position is cleared");
  ok(inRegions(17,20,regs),"part: bottom pad ignored on Top");
}

// ---- conversion, selective repour, cutouts, keep-outs, rules
{
const rec={LAYER:"TOP",NET:"0",POLYGONTYPE:"Polygon",POUROVER:"TRUE",REMOVEDEAD:"TRUE",POURINDEX:"2",MINPRIMLENGTH:"3mil",ARCRESOLUTION:"0.5mil",
  KIND0:"0",VX0:"0mil",VY0:"0mil",KIND1:"1",VX1:"1000mil",VY1:"0mil",CX1:"1000mil",CY1:"-500mil",SA1:"90",EA1:"270",VX2:"1000mil",VY2:"-1000mil",KIND2:"0",VX3:"0mil",VY3:"-1000mil"};
const p=PP.fromAltium(rec,{toLayer:l=>l==="TOP"?"Top":l,netName:i=>["GND"][i]});
ok(p.layer==="Top"&&p.net==="GND"&&p.pourIndex===2&&Math.abs(p.minPrimLength-.0762)<1e-9&&Math.abs(p.arcApproximation-.0127)<1e-9,"fromAltium settings");
const xs=p.points.map(q=>q[0]);ok(Math.max(...xs)<=25.4+1e-9&&Math.min(...p.points.filter(q=>q[1]>1&&q[1]<24).map(q=>q[0]))<13,"fromAltium arc bulges inward (CCW y-up sweep)");
ok(PP.validate(p)===p,"fromAltium validates");
// repour only one polygon keeps the other's regions
const a=PP.make(rect(0,0,20,40),{net:"GND"}),b=PP.make(rect(30,0,50,40),{net:"VCC",pourIndex:1});
const doc=board([via(5,5,"GND"),via(35,5,"VCC"),a,b]);
PP.apply(doc,null);const before=doc.pcbDrawing.pours.filter(r=>r.polygon===a.id);
b.points[0][0]=31;const res=PP.repourAll(doc,null,{only:[b.id]});
ok(res.regions.filter(r=>r.polygon===a.id)[0]===before[0]&&res.stats.polygons[b.id]&&!res.stats.polygons[a.id],"repour selected");
WaffleCopper.drop(doc,[a.id]);ok(doc.pcbDrawing.pours.every(r=>r.polygon===b.id),"drop");
WaffleCopper.drop(doc,[b.id]);ok(!doc.pcbDrawing.pours&&!doc.sourcePourSignature,"dropping all clears");
// cutout and keepout
const c=PP.make(rect(5,5,10,10),{cutout:true});const k={id:"k",kind:"track",points:[[12,0],[12,40]],width:.2,layer:"Keepout"};
const g=PP.make(rect(0,0,50,40),{net:"GND"});
const r=PP.pour(board([via(2,2,"GND"),via(45,2,"GND"),c,k,g]),null,g,{});
ok(!inRegions(7,7,r)&&inRegions(4,4,r)&&!inRegions(12.25,20,r)&&inRegions(12.5,20,r),"cutout and keepout");
// no-net polygon keeps all islands, other copper all obstacles
const n=PP.make(rect(0,0,50,40),{});const rn=PP.pour(board([track([[-1,20],[51,20]],"GND"),n]),null,n,{});ok(rn.length===2,"no-net polygon floating islands kept");
// pourOverSameNet false clears same-net tracks
const s=PP.make(rect(0,0,50,40),{net:"GND",pourOverSameNet:false});const rs=PP.pour(board([via(2,2,"GND"),track([[10,10],[20,10]],"GND",.3),s]),null,s,{});
ok(!inRegions(15,10.3,rs)&&inRegions(15,10.5,rs),"don't pour over same net");
// rule overrides: net-specific clearance
const rd=board([track([[-1,20],[51,20]],"HV",.2),via(2,2,"GND"),via(2,38,"GND"),g]);rd.rules.nets.HV={clearance:1};
const rr=PP.pour(rd,null,g,{});const dd=minDist(rr,[[[-1,20],[51,20]]]);ok(dd>=1.1&&dd<1.1+.014,"per-net rule clearance "+dd);
}
// ---- boolean fuzzing against point sampling
let s2=777;const r2=()=>((s2=Math.imul(s2,1103515245)+12345>>>0)/4294967296);
const R=PP._internal.rounded;
function shapeSet(n,grid){
  const out=[];
  for(let i=0;i<n;i++){
    const k=r2();
    if(grid){const x=Math.floor(r2()*20),y=Math.floor(r2()*20),w=1+Math.floor(r2()*4),h=1+Math.floor(r2()*4);out.push(rect(x,y,x+w,y+h).flat());continue;}
    const cx=r2()*20,cy=r2()*20;
    if(k<.3)out.push(R([[cx,cy]],.3+r2()*2,.01,"outer"));
    else if(k<.6){const a=r2()*6.28,l=r2()*8;out.push(R([[cx,cy],[cx+l*Math.cos(a),cy+l*Math.sin(a)]],.1+r2(),.01,"outer"));}
    else {const a=r2()*90,w=r2()*4+.2,h=r2()*4+.2,c=Math.cos(a),s=Math.sin(a);out.push([[-w,-h],[w,-h],[w,h],[-w,h]].flatMap(([x,y])=>[cx+x*c-y*s,cy+x*s+y*c]));}
  }
  return out;
}
const pipFlat=(x,y,f)=>pip(x,y,f);
function inIsl(x,y,res){for(const o of res){if(pip(x,y,o.outline.flat())&&!o.holes.some(h=>pip(x,y,h.flat())))return true;}return false;}
for(const [label,grid] of [["random",false],["grid-aligned",true]]){
  for(let trial=0;trial<4;trial++){
    const A1=shapeSet(150,grid),B1=shapeSet(60,grid);
    const t=performance.now();
    const U=PP.union(A1),D=PP.difference(A1,B1);
    const ms=performance.now()-t;
    let bad=0,N=20000;
    for(let i=0;i<N;i++){
      const x=r2()*24-1,y=r2()*24-1;
      const inA=A1.some(f=>pipFlat(x,y,f)),inB=B1.some(f=>pipFlat(x,y,f));
      if(inIsl(x,y,U)!==inA)bad++;
      if(inIsl(x,y,D)!==(inA&&!inB))bad++;
    }
    ok(bad===0,label+" fuzz trial "+trial+": "+bad+" mismatches");
  }
}

// ---- dense board performance and clearance
let seed=12345;const rnd=()=>((seed=Math.imul(seed,1103515245)+12345>>>0)/4294967296);
// The board of 100 by 80 mm, or a part of it as dense: k times fewer objects on k times less area.
function dense(k=1){
  const W=100/Math.sqrt(k),H=80/Math.sqrt(k);
  const items=[];nid=0;
  const fp={pads:[{number:"1",x:-.8,y:0,w:.9,h:1,shape:"roundrect"},{number:"2",x:.8,y:0,w:.9,h:1,shape:"roundrect"}],shapes:[]};
  const th={pads:[{number:"1",x:0,y:0,w:1.6,h:1.6,drill:.9,shape:"rect"},{number:"2",x:2.54,y:0,w:1.6,h:1.6,drill:.9,shape:"round"},{number:"3",x:5.08,y:0,w:1.6,h:1.6,drill:.9,shape:"round"}],shapes:[]};
  const defs=new Map([["r",{id:"r",footprint:fp}],["h",{id:"h",footprint:th}]]);
  const nets=["GND","SIG1","SIG2","SIG3","VCC","SIG4"];
  let count=0;
  for(let i=0;i<220/k;i++){ // 440 pads
    const net=()=>nets[Math.floor(rnd()*nets.length)];
    items.push({id:id(),kind:"part",def:"r",x:4+rnd()*(W-8),y:4+rnd()*(H-8),angle:Math.floor(rnd()*4)*90+ (rnd()<.2?30:0),layer:"Top",pinNets:{"1":net(),"2":net()}});count+=2;
  }
  for(let i=0;i<30/k;i++){items.push({id:id(),kind:"part",def:"h",x:4+rnd()*(W-12),y:4+rnd()*(H-8),angle:0,pinNets:{"1":"GND","2":"SIG1","3":"VCC"}});count+=3;}
  for(let i=0;i<250/k;i++){items.push(via(2+rnd()*(W-4),2+rnd()*(H-4),nets[Math.floor(rnd()*nets.length)]));count++;}
  for(let i=0;i<120/k;i++){ // tracks with 3 segments
    let x=2+rnd()*(W-4),y=2+rnd()*(H-4);const pts=[[x,y]];
    for(let k=0;k<3;k++){const a=Math.floor(rnd()*8)*Math.PI/4,l=3+rnd()*10;x=Math.max(1,Math.min(W-1,x+l*Math.cos(a)));y=Math.max(1,Math.min(H-1,y+l*Math.sin(a)));pts.push([x,y]);}
    items.push(track(pts,nets[Math.floor(rnd()*nets.length)],.2+rnd()*.3));count+=3;
  }
  const p=PP.make(rect(0,0,W,H),{net:"GND"});items.push(p);
  return {doc:board(items,rect(0,0,W,H)),defs,p,count};
}
const {doc,defs,p,count}=dense();
const poured=(b,clock)=>{const st={},t=clock(),regs=PP.pour(b.doc,b.defs,b.p,{stats:st});return {regs,st,ms:clock()-t};};
const few=dense(8);
for(let k=0;k<2;k++)poured({doc,defs,p},()=>0); // warm the JIT
const {regs,st}=checkThroughput(clock=>poured({doc,defs,p},clock),"dense: "+count+" obstacles poured in",300,clock=>poured(few,clock),count/few.count);
// verify clearance numerically against every other-net track segment and via
const segs=[];for(const i of doc.items){if(i.kind==="track"&&i.net!=="GND")for(let k=1;k<i.points.length;k++)segs.push([i.points[k-1],i.points[k],i.width/2]);}
let worst=Infinity;
for(const [a,b,h] of segs){const d=minDist(regs,[[a,b]])-h;worst=Math.min(worst,d);}
for(const i of doc.items)if(i.kind==="via"&&i.net!=="GND"){const d=minDist(regs,[[[i.x,i.y],[i.x,i.y]]])-i.diameter/2;worst=Math.min(worst,d);}
ok(worst>=.2-1e-5,"dense: min clearance to other-net tracks/vias "+worst.toFixed(6));
ok(!st.brokenRings&&!st.unresolved,"dense: clean arrangement");

// Hatched fill: openings at the pitch, copper fraction 1 - ((p - w) / p)^2.
// A pour needing more openings than a region can hold (65535 holes) is poured
// solid, never silently: stats, every region and the warning say so.
{
  const rect=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  const run=(L,ang)=>{
    const p=PP.make(rect(0,0,L,L),{net:"GND",layer:"Top"});Object.assign(p,{fillMode:"hatched",hatchAngle:ang,hatchPitch:.5,hatchWidth:.15});
    const doc={kind:"pcb",outline:rect(-1,-1,L+1,L+1),items:[{id:"v",kind:"via",x:L/2+.01,y:L/2+.01,diameter:.6,drill:.3,layer:"Multi",net:"GND"},p],
      rules:{format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.2,trackWidth:.15,viaDrill:.3},nets:{}}};
    const stats={},regs=PP.pour(doc,null,p,{stats});return {regs,stats,frac:totalArea(regs)/(L*L)};
  };
  for(const ang of [45,0]){
    const h=run(20,ang);ok(!h.stats.hatchSkipped&&!h.regs[0].hatchSkipped,"20 mm hatches");near(h.frac,1-(.35/.5)**2,.02,"hatch copper fraction "+ang);
    ok(PP.rings(h.regs[0]).length>1000,"openings are holes");
  }
  const big=run(140,45);
  ok(big.stats.hatchSkipped&&/poured SOLID/.test(big.stats.warning),"over the hole limit: warned");
  ok(big.regs.length&&big.regs.every(r=>r.hatchSkipped===true),"regions carry hatchSkipped");
  ok(big.regs.every(r=>r.count<=65536),"no region over the stored hole limit");
}
// A new pour's default net (newcomer review F7): ground first, else the net with the most pads.
{
  const fp={footprint:{pads:[{number:"1"},{number:"2"}]}},defs=new Map([["r",fp]]);
  const part=(id,a,b)=>({id,kind:"part",def:"r",pinNets:{1:a,2:b}});
  ok(PP.defaultNet({items:[part("a","VCC","Net-1"),part("b","GND","VCC")]},defs)==="GND","GND when there is one");
  ok(PP.defaultNet({items:[part("a","VCC","AGND"),part("b","VCC","SIG")]},defs)==="AGND","another ground");
  ok(PP.defaultNet({items:[part("a","VCC","SIG"),part("b","VCC","OUT")]},defs)==="VCC","otherwise the most-connected net");
  ok(PP.defaultNet({items:[]},defs)==="","no nets: No Net");
}
// One forward close matches a full prerequisite traversal: chain, fan-in, unrelated pour.
{
  const ids=["chain0","chain1","chain2","pre0","pre1","fan","sibling","clearChild"];
  const deps=[[],[0],[1],[],[],[3,4],[],[4]],list=ids.map(id=>({id})),seed=["chain0","pre0"];
  const full=new Set(seed);
  for(let pass=0;pass<ids.length;pass++)for(let j=0;j<ids.length;j++)if(!full.has(ids[j])&&deps[j].some(i=>full.has(ids[i])))full.add(ids[j]);
  const closed=new Set(seed);
  PP._internal.forwardMarkPrerequisites(list,deps,()=>true,i=>closed.has(ids[i]),p=>closed.add(p.id));
  ok([...closed].join(",")===[...full].join(",")&&closed.has("chain2")&&closed.has("fan")&&!closed.has("sibling")&&!closed.has("clearChild"),"chain, fan-in and unrelated pour match the full traversal");
}
// A reduced AFC inner-layer failure. Changing clearance edges around the track
// at x=6 used to move the exposed edge of the independent graphic at x=18.
{
  const layer="Top",net="SIGNAL";
  const pour={id:"zone",kind:"polygon",layer,net:"GND",arcApproximation:.00254,removeDeadCopper:false,
    points:[[18.649999,-18.350002],[18.649999,20.500007],[-5.9,20.500007]]};
  const graphic=(id,points)=>({id,kind:"graphic",layer,net,closed:true,fill:true,points});
  const doc={kind:"pcb",outline:[[-105,-50],[75,-50],[-105,110]],items:[pour,
    {id:"trace",kind:"track",layer,net,width:.08001,points:[[6.156399,-9.332799],[6.65,-8.839198]]},
    graphic("exposed",[[17.984814,-9.273122],[17.974809,-9.277396],[17.963826,-9.280721]]),
    graphic("near-trace",[[6.351527,-9.081095],[6.340036,-9.091174],[6.398025,-9.149162],[6.408103,-9.137671]])]};
  const regions=PP.pour(doc,null,pour);
  assert.equal(regions.length,1);
  const rings=PP.rings(regions[0]);
  assert.deepEqual(rings.map(r=>r.length/2),[4,125]);
  const hole=rings[1],edges=[];
  for(let i=0,j=hole.length-2;i<hole.length;j=i,i+=2)edges.push([hole[j],hole[j+1],hole[i],hole[i+1]]);
  for(const expected of [[18.0919895,-9.4448475,18.0872295,-9.4468775],
                         [18.0630895,-9.4596575,18.0432595,-9.4656575]]){
    ok(edges.some(e=>e.every((v,i)=>v===expected[i])),"snap rounding preserves the exposed clearance segment");
  }
}
// A plane pour made in Waffle fills exactly as an imported one with the same settings (antipads
// from the drill, thermals from the barrel with the plane's own reliefs), whatever its number.
{
  const relief={expansion:.2,airGap:.25,width:.3,entries:4};
  const fill=powerPlane=>{
    const p=PP.make(rect(0,0,30,20),{id:"plane",net:"GND",layer:"Inner 1",clearance:.3,connectStyle:"relief",viaConnectStyle:"relief",powerPlane});
    PP.validate(p);
    return PP.pour(board([via(10,10,"GND",.8),via(20,10,"SIG",.8),p],rect(0,0,30,20)),null,p,{});
  };
  const native=fill({sourceLayer:PP.planeSource(board([]),"Inner 1"),pad:relief,via:relief}),imported=fill({sourceLayer:"PLANE3",pad:relief,via:relief});
  assert.deepEqual(native.map(r=>PP.rings(r).map(x=>Array.from(x))),imported.map(r=>PP.rings(r).map(x=>Array.from(x))),"a native plane fills as an imported one");
  const pos=PP.make(rect(0,0,30,20),{net:"GND",layer:"Inner 1",clearance:.3,removeDeadCopper:false});
  const positive=PP.pour(board([via(20,10,"SIG",.8),pos],rect(0,0,30,20)),null,pos,{});
  ok(inRegions(20.5,10,native)&&!inRegions(20.4,10,native),"plane antipad: drill radius .15 + clearance .3 from the barrel");
  ok(positive.length&&!inRegions(20.5,10,positive)&&inRegions(20.8,10,positive),"a positive pour clears the land instead");
  ok(!inRegions(10.5,10,native),"plane thermal air gap round the barrel and its expansion");
  assert.throws(()=>PP.validate(PP.make(rect(0,0,5,5),{layer:"Inner 2",powerPlane:{}})),/power plane/,"a plane pour carries its plane number");
  assert.throws(()=>PP.validate(PP.make(rect(0,0,5,5),{layer:"Top",powerPlane:{sourceLayer:"PLANE1"}})),/power plane/,"a plane pour sits on an inner layer");
  assert.throws(()=>PP.validate(PP.make(rect(0,0,5,5),{layer:"Inner 1",powerPlane:{sourceLayer:"MID1"}})),/power plane/,"a plane number is PLANE1-16");
}
// Plane numbers: one per layer, the lowest free for a new plane layer, none past 16. Plane layers
// are the stack's Plane-type inner layers; a plane pour moved to another layer is renumbered there,
// and off a plane layer it is a positive pour.
{
  const plane=(id,layer,n)=>PP.make(rect(0,0,5,5),{id,layer,net:"GND",powerPlane:{sourceLayer:n}});
  const copper=types=>types.map((type,i)=>({type,key:i===0?"Top":i===types.length-1?"Bottom":"Inner "+i}));
  const d=board([plane("a","Inner 1","PLANE2"),plane("b","Inner 3","PLANE1")],undefined,{stackup:{layers:copper(["Signal","Plane","Signal","Plane","Plane","Signal"])}});
  assert.equal(PP.planeSource(d,"Inner 1"),"PLANE2","the layer's own number");
  assert.equal(PP.planeSource(d,"Inner 4"),"PLANE3","the lowest number no other layer uses");
  assert.equal(PP.planeSource(d,"Inner 1","a"),"PLANE2","leaving a layer's only pour out frees its number");
  assert.equal(PP.planeSource(d,"Inner 4","b"),"PLANE1");
  const full=board(Array.from({length:16},(_,k)=>plane("p"+k,"Inner "+(k+1),"PLANE"+(k+1))));
  assert.equal(PP.planeSource(full,"Inner 17"),null,"all 16 numbers taken");
  assert.equal(PP.planeSource(full,"Inner 3"),"PLANE3");
  assert.deepEqual(["Top","Inner 1","Inner 2","Inner 3","Inner 4","Bottom"].map(l=>PP.planeLayer(d,l)),[false,true,false,true,true,false],"Plane-type inner layers");
  assert.equal(PP.planeLayer(board([]),"Inner 1"),false,"a board without a stack has no plane layers");
  assert.equal(PP.planeOnLayer(d,d.items[0],"Inner 1"),d.items[0].powerPlane,"same layer: unchanged");
  assert.deepEqual(PP.planeOnLayer(d,d.items[0],"Inner 4"),{sourceLayer:"PLANE2"},"the only pour of a plane keeps its number on a new layer");
  assert.deepEqual(PP.planeOnLayer(d,d.items[0],"Inner 3"),{sourceLayer:"PLANE1"},"onto another plane layer: that layer's number");
  assert.equal(PP.planeOnLayer(d,d.items[0],"Inner 2"),undefined,"off a plane layer: a positive pour");
  assert.equal(PP.planeOnLayer(d,d.items[0],"Top"),undefined);
  assert.throws(()=>PP.planeOnLayer({...full,stackup:{layers:copper(["Signal",...Array(17).fill("Plane"),"Signal"])}},plane("x","Inner 18","PLANE1"),"Inner 17"),/All 16 internal plane numbers/);
}
console.log("polygon-pour: ok");
