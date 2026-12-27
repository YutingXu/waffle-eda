"use strict";
// Rigid-flex: substacks, board regions, bend lines, rigid-flex DRC, fab layers,
// impedance profiles through the rules resolver, and key remapping.
const assert=require("node:assert/strict");
for(const m of ["model","board-shape","rules","impedance","stackup","rigid-flex","flex-drc","viastack","polygon-pour","mask-openings"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const S=WaffleStackup,RF=WaffleRigidFlex,R=WaffleRules,A=Waffle;
const close=(a,b,eps=1e-9,m)=>assert.ok(Math.abs(a-b)<=eps,(m?m+": ":"")+a+" vs "+b);
const now=()=>globalThis.performance?.now?performance.now():Date.now();

function board(){
  const doc=A.sheet("pcb","Flex");
  doc.outline=[[0,0],[60,0],[60,20],[0,20]];
  const st=S.preset(4);delete st.derived;
  const cu=st.layers.filter(S.isCopper);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S.flexLayers(["Top","Bottom"],cu)},
    {id:"flex-stiff",name:"Flex + stiffener",flex:true,layers:[...S.flexLayers(["Top","Bottom"],cu),{type:"Stiffener",name:"Bottom Stiffener",material:"FR-4",thickness:.3}]}];
  doc.stackup=JSON.parse(JSON.stringify(st));
  return doc;
}
// A bend is a signed fold: -90 is not 270. Every angle comes back from the project file as it was, half a turn down apart
// from half a turn up, and the comparison tells them apart.
{
  for(const m of ["source-file","format-2-codec","format-2-units","format-2-values","format-2-model","diff"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const F=WaffleFormat2,M=WaffleFormat2Model,text=file=>new TextDecoder().decode(F.serialize(file));
  const doc=board(),project=A.project("Folds",[]);project.documents=[doc];
  let seed=7;const rnd=()=>(seed=(Math.imul(seed,1103515245)+12345)>>>0)/2**32;
  const angles=[90,-90,-45,180,-180,-10,0,-1e-9,1e-9,-179.999999999,179.999999999,...Array.from({length:300},(_,i)=>Number((360*rnd()-180).toFixed(i%10)))];
  doc.stackup.bends=angles.map((angle,i)=>({id:"b"+i,name:"Bend "+(i+1),a:[30,0],b:[30,20],angle,radius:3,width:0,dynamic:false}));
  const saved=M.fromEditor(project).files.find(f=>f.file.header.kind==="pcb").file,open=M.document(M.parse(text(saved)),{name:"Flex"});
  assert.deepEqual(open.stackup.bends.map(b=>b.angle),angles);
  assert.deepEqual(RF.regionsResolved(open).bends.map(b=>b.angle),angles);
  assert.ok(open.stackup.bends.every(b=>!("bendAngle" in b)));
  const stored=JSON.parse(text(saved).split("\n").find(l=>l.includes('"bends"'))).value.stackup.bends;
  for(const [i,b] of stored.entries())assert.ok(b.angle>=0&&b.angle<360e9&&("bendAngle" in b)===(angles[i]===-180),"the file keeps the unsigned angle older versions read");
  // An edit of another setting keeps the line as it is; a new angle takes the direction mark away.
  const next=JSON.parse(JSON.stringify(open)),was=angles.indexOf(-180);
  next.stackup.bends[was].angle=90;
  const edited=JSON.parse(text(F.edit(saved,M.documentEdits(saved,next,{settings:true,settingsBefore:open}))).split("\n").find(l=>l.includes('"bends"'))).value.stackup.bends;
  assert.deepEqual(edited.map((b,i)=>i===was?{...b,angle:180e9,bendAngle:-180e9}:b),stored);
  assert.deepEqual([edited[was].angle,"bendAngle" in edited[was]],[270e9,false]);
  // The mark an older version left beside an angle it changed counts for nothing.
  const stale=text(saved).replace('"angle":180000000000,"b":[30000000,20000000],"bendAngle"','"angle":270000000000,"b":[30000000,20000000],"bendAngle"');
  assert.notEqual(stale,text(saved));
  assert.equal(M.document(M.parse(stale),{name:"Flex"}).stackup.bends[was].angle,90);
  // Other angles are orientations and stay in [0, 360).
  doc.items.push({id:"t",kind:"label",text:"T",x:1,y:1,angle:-90,size:1,layer:"Silk"});
  assert.equal(M.document(M.fromEditor(project).files.find(f=>f.file.header.kind==="pcb").file,{name:"Flex"}).items[0].angle,270);
  // Plain values an earlier version wrote after reading -90 as 270.
  assert.deepEqual([270,317.7,359,181,360,-200,"x"].map(angle=>S.cleanFlex("bends",{a:[0,0],b:[0,1],angle}).angle),[-90,-42.3,-1,-179,180,-180,90]);
  const up=JSON.parse(JSON.stringify(project)),down=JSON.parse(JSON.stringify(project));up.documents[0].stackup.bends[0].angle=180;down.documents[0].stackup.bends[0].angle=-180;
  assert.ok(WaffleDiff.compare(up,down).changes.some(c=>c.text==="Bend line Bend 1: angle 180° → -180°"));
  // The folds of the fixture every later version has to read alike.
  const at=require("node:path").join(__dirname,"../fixtures/format-2/folded-bends/Tail.wpcb");
  assert.deepEqual(M.document(M.parse(require("node:fs").readFileSync(at,"utf8")),{name:"Tail"}).stackup.bends.map(b=>[b.name,b.angle]),
    [["Up",90],["Down",-90],["Half turn up",180],["Half turn down",-180]]);
}
// Split lines as objects: a line moves, lines that end on it follow, every region keeps its side. Against which side of each
// line a point lies on, which needs no polygons.
{
  let seed=11;const rnd=(a,b)=>a+(b-a)*((seed=(Math.imul(seed,1103515245)+12345)>>>0)/2**32);
  const side=([a,b],p)=>(b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0])>0;
  const cross=([a,b],[c,d])=>{const u=[b[0]-a[0],b[1]-a[1]],v=[d[0]-c[0],d[1]-c[1]],k=u[0]*v[1]-u[1]*v[0],t=((c[0]-a[0])*v[1]-(c[1]-a[1])*v[0])/k;return [a[0]+u[0]*t,a[1]+u[1]*t];};
  for(let n=0;n<60;n++){
    const doc=A.sheet("pcb","Splits"),W=100,H=60;doc.outline=[[0,0],[W,0],[W,H],[0,H]];doc.stackup=JSON.parse(JSON.stringify(S.preset(4)));
    const main=()=>[[rnd(25,75),0],[rnd(25,75),H]],was=main(),now=main(),stems=[[],[]];
    assert.ok(RF.splitRegion(doc,was).ok);
    // Up to two lines end on it from either side, with 15 mm between them so that they cannot meet.
    for(const [k,x] of [[0,0],[1,W]])for(const y of [15,40].slice(0,Math.floor(rnd(0,3)))){
      const line=[[x,y+rnd(-5,5)],[50,y+rnd(-5,5)]],at=cross(line,was);
      assert.ok(RF.splitRegion(doc,[line[0],at],{extend:1e-3}).ok);stems[k].push([line[0],at]);
    }
    const key=(p,line)=>{const k=side(line,p)?0:1;return k+":"+stems[k].map(s=>+side(s,p)).join("");},names=new Map(),R0=RF.regionsResolved(doc);
    const inner=()=>[rnd(.1,W-.1),rnd(.1,H-.1)];
    for(let i=0;i<400;i++){const p=inner(),g=R0.regionAt(p).id;if(names.has(key(p,was)))assert.equal(names.get(key(p,was)),g);names.set(key(p,was),g);}
    const lines=RF.splitLines(R0),line=lines.find(l=>l.seams.length===1+stems[0].length+stems[1].length||l.regions.length===2+stems[0].length+stems[1].length);
    assert.equal(lines.length,1+stems[0].length+stems[1].length);
    // The ends are given short of the board's edge or past it, and run on or back to it.
    const f=rnd(.05,.2)*(n%2?1:-1),d=[now[1][0]-now[0][0],now[1][1]-now[0][1]],given=[[now[0][0]+d[0]*f,now[0][1]+d[1]*f],[now[1][0]-d[0]*f,now[1][1]-d[1]*f]];
    RF.moveSplit(doc,line.id,line.points[0][1]<line.points.at(-1)[1]?given:given.reverse());
    const R=RF.regionsResolved(doc);
    assert.ok(R.coverage.ok,"the regions tile the board");assert.equal(R.regions.length,R0.regions.length);
    for(let i=0;i<400;i++){const p=inner();if([now,...stems.flat()].some(([a,b])=>Math.abs((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]))/Math.hypot(b[0]-a[0],b[1]-a[1])<.01))continue;
      const g=R.regionAt(p);if(names.has(key(p,now)))assert.equal(g.id,names.get(key(p,now)),"board "+n+" at "+p);}
    assert.equal(RF.splitLines(R).find(l=>l.id===line.id)?.regions.length,line.regions.length,"it is the same split line after the move");
  }
}
{
  const doc=board();RF.splitRegion(doc,{a:[20,-1],b:[20,21]});RF.splitRegion(doc,{a:[40,-1],b:[40,21]});
  const regs=()=>RF.regionsResolved(doc).regions,named=n=>regs().find(g=>g.name===n),at=x=>RF.regionAt(doc,[x,10]),lines=()=>RF.splitLines(RF.regionsResolved(doc));
  RF.editRegion(doc,at(10).id,{name:"Left"});RF.editRegion(doc,at(30).id,{name:"Tail",stack:"flex"});RF.editRegion(doc,at(50).id,{name:"Right",fixed:true});
  assert.deepEqual(regs().map(g=>[g.name,g.stack,g.fixed]).sort(),[["Left","main",false],["Right","main",true],["Tail","flex",false]]);
  // A bend across the tail, along it, still reaches the edges of its region.
  RF.addBend(doc,{name:"Along",a:[20,10],b:[40,10],radius:3});RF.addBend(doc,{name:"Across",a:[30,0],b:[30,20],radius:3});
  const line=x=>lines().find(l=>l.points.every(p=>Math.abs(p[0]-x)<1e-6)),bend=n=>RF.regionsResolved(doc).bends.find(b=>b.name===n),move=(l,points)=>RF.moveSplit(doc,l.id,l.points[0][1]<l.points.at(-1)[1]?points:points.reverse());
  move(line(40),[[44,0],[44,20]]);
  assert.deepEqual([bend("Along"),bend("Across")].map(b=>[b.a,b.b].map(p=>p.map(v=>Math.round(v*1e6)/1e6))),[[[20,10],[44,10]],[[30,0],[30,20]]]);
  close(named("Tail").area,480,1e-6);
  const before=JSON.stringify(doc.stackup);
  assert.throws(()=>move(line(44),[[10,0],[10,20]]),/no room for|not cross/);assert.throws(()=>move(line(44),[[80,0],[80,20]]),/not cross/);
  assert.equal(JSON.stringify(doc.stackup),before,"a refused move changes nothing");
  // A corner in the line. Deleting the line gives its area to the larger region; a region goes to the neighbour with the longest edge.
  move(line(44),[[44,0],[50,10],[44,20]]);assert.equal(lines().length,2);close(named("Tail").area,540,1e-6);
  const copy=JSON.parse(JSON.stringify(doc.stackup)),bent=lines().find(l=>l.points.length===3);
  assert.deepEqual(Object.values(RF.removeSplit(doc,bent.id)).map(g=>g.name),["Tail","Right"]);assert.deepEqual(regs().map(g=>g.name).sort(),["Left","Tail"]);assert.ok(RF.regionsResolved(doc).coverage.ok);
  doc.stackup=copy;S.touch(doc);
  assert.deepEqual(Object.values(RF.removeRegion(doc,named("Tail").id)).map(g=>g.name),["Right","Tail"]);
  RF.removeRegion(doc,named("Left").id);assert.throws(()=>RF.removeRegion(doc,regs()[0].id),/at least one region/);
  // Lines that meet are not joined by guess.
  RF.splitRegion(doc,{a:[30,-1],b:[30,21]});RF.splitRegion(doc,{a:[-1,10],b:[30,10]});const main=lines().find(l=>l.regions.length===3);
  assert.throws(()=>RF.removeSplit(doc,main.id),/Other split lines meet this one/);assert.equal(RF.splitLines(RF.regionsResolved(A.sheet("pcb","Empty"))).length,0);
}
// Board Planning's labels never cover each other and stay at their object; the ones without room come as the view zooms in.
{
  const doc=board();for(let x=2;x<60;x+=2)RF.splitRegion(doc,{a:[x,-1],b:[x,21]});
  RF.addBend(doc,{a:[0,10],b:[2,10],radius:3});RF.addStiffener(doc,{side:"Bottom",thickness:.2,points:[[10,2],[20,2],[20,18],[10,18]]});RF.addStiffener(doc,{side:"Top",thickness:.3,points:[[30,2],[50,2],[50,18],[30,18]]});
  const labels=(scale,selected)=>{const out=[],rects=[],ctx=new Proxy({},{get:(_,k)=>k==="measureText"?t=>({width:6*t.length}):k==="fillText"?(...a)=>out.push(a):k==="fillRect"?(...a)=>rects.push(a):()=>{},set:()=>true});
    RF.drawPlanning(ctx,doc,{scale,dpr:1,selected,worldToScreen:p=>[p[0]*scale,p[1]*scale]});
    assert.equal(out.length,rects.length);for(let i=0;i<rects.length;i++)for(let j=0;j<i;j++){const [a,b,c,d]=rects[i],[e,f,g,h]=rects[j];assert.ok(a+c<=e||e+g<=a||b+d<=f||f+h<=b,out[i][0]+" covers "+out[j][0]+" at "+scale);}
    for(const [,x,y] of out)assert.ok(x>=-120&&x<=60*scale+120&&y>=-40&&y<=20*scale+40);return out.map(o=>o[0]);};
  const far=labels(10),near=labels(200),regs=RF.regionsResolved(doc).regions;
  assert.ok(far.length<regs.length);assert.deepEqual(regs.filter(g=>!near.some(t=>t.startsWith(g.name))).map(g=>g.name),[]);
  assert.ok(near.some(t=>t==="Stiffener 1 · Bottom · 0.2 mm")&&near.some(t=>t==="Stiffener 2 · Top · 0.3 mm"));
  assert.ok(far.some(t=>/Bottom/.test(t))&&far.some(t=>/Top/.test(t)),"far out a stiffener still says its side");
  const hidden=regs.find(g=>!far.some(t=>t.startsWith(g.name)));assert.ok(labels(10,[hidden.id]).some(t=>t.startsWith(hidden.name)),"the selected object keeps its label");
}
// Segment distance in mm, including origins where reconstructing a global
// nearest point would round off the perpendicular distance.
{
  const origin=1e7,ulp=2**-29;
  const examples=[
    [[3,4],[0,0],[0,0],5],
    [[-3,4],[0,0],[5,0],5],
    [[7,4],[0,0],[4,0],5],
    [[3,4],[0,0],[6,0],4],
    [[1e-120,1e-120],[0,0],[2e-120,0],1e-120],
    [[origin+ulp,-origin+2*ulp],[origin,-origin],[origin+4*ulp,-origin+4*ulp],Math.hypot(ulp/2,ulp/2)]
  ];
  for(const [point,first,last,expected] of examples) {
    assert.equal(A.nearSegment(point,first,last),expected);
    assert.equal(RF.geometry.segDist(point,first,last),expected);
    assert.equal(RF.geometry.segDist(point,last,first),expected);
  }
  assert.equal(RF.geometry.segSegDist([2,3],[2,3],[0,0],[4,0]),3);
}

// Stored format: substacks round-trip; old single stacks are unchanged.
{
  const doc=board(),st=S.stored(doc);
  assert.equal(st.substacks.length,2);assert.deepEqual(st.substacks[0].layers.filter(S.isCopper).map(l=>l.key),["Top","Bottom"]);
  assert.deepEqual(S.normalize(JSON.parse(JSON.stringify(st))),st,"normalize is idempotent");
  assert.deepEqual(S.substacks(st).map(s=>[s.id,s.flex]),[["main",false],["flex",true],["flex-stiff",true]]);
  assert.equal(S.substacks(st)[0].name,"Rigid");
  assert.equal(S.normalize(S.preset(2)).substacks,undefined,"single stacks stay single");
  // Shared copper must exist in the main stack and keep its order.
  const bad=JSON.parse(JSON.stringify(doc.stackup));bad.substacks[0].layers.find(S.isCopper).key="Inner 9";
  assert.throws(()=>S.normalize(bad),/must share a copper layer/);
  const swapped=JSON.parse(JSON.stringify(doc.stackup)),cu=swapped.substacks[0].layers.filter(S.isCopper);[cu[0].key,cu[1].key]=[cu[1].key,cu[0].key];
  assert.throws(()=>S.normalize(swapped),/keep the main stack order/);
  // A single-layer flex substack is valid; a substack without copper is not.
  const one=JSON.parse(JSON.stringify(doc.stackup));one.substacks[0].layers=S.flexLayers(["Top"],S.stored(doc).layers.filter(S.isCopper));S.normalize(one);
  one.substacks[0].layers=one.substacks[0].layers.filter(l=>!S.isCopper(l));assert.throws(()=>S.normalize(one),/at least one copper layer/);
  assert.equal(S.layerInfo(doc,"Top coverlay").fileFunction,"Other,CoverlayTop");assert.equal(S.layerInfo(doc,"Bottom stiffener").fileFunction,"Other,StiffenerBot");
  assert.equal(S.layerInfo(S.normalize(S.preset(2))&&A.sheet("pcb","x"),"Top coverlay"),null);
  // The project validator accepts the stored record.
  const project=A.project("Flex");project.documents.push(doc);A.validate(JSON.parse(JSON.stringify(project)));
}
// Regions: split, assign, resolve z-ranges and coverage.
const doc=board(),defs=new Map();
{
  assert.equal(RF.regions(doc).length,1);assert.equal(RF.regions(doc)[0].implicit,true);
  assert.equal(S.splitRegion(doc,{a:[70,0],b:[70,20]}).ok,false,"a line outside the board splits nothing");
  let r=S.splitRegion(doc,{a:[20,0],b:[20,20]});assert.equal(r.ok,true);assert.equal(r.created.length,1);
  r=S.splitRegion(doc,[[40,-1],[40,21]]);assert.equal(r.ok,true);
  const regs=RF.regions(doc);assert.equal(regs.length,3);
  const mid=regs.find(g=>RF.geometry.inside([30,10],g.points)),end=regs.find(g=>RF.geometry.inside([50,10],g.points));
  S.assignStack(doc,mid.id,"flex");S.assignStack(doc,end.id,"flex-stiff");
  assert.throws(()=>S.assignStack(doc,mid.id,"nope"),/Unknown substack/);
  const res=S.regionsResolved(doc,defs);
  assert.ok(res.coverage.ok,"regions cover the outline");close(res.coverage.regionArea,1200,1e-6);
  const f=res.regions.find(g=>g.id===mid.id),rigid=res.regions.find(g=>g.stack==="main");
  assert.equal(f.flex,true);assert.deepEqual(f.copper,["Top","Bottom"]);assert.equal(rigid.copper.length,4);
  const masterTop=S.layerInfo(doc,"Top").z,flexTop=f.layers.find(l=>l.key==="Top");
  close(flexTop.z0,masterTop,1e-9,"shared copper lines up in z");
  close(f.thickness,2*.0125+2*.025+2*S.stored(doc).layers.find(l=>l.key==="Top").thickness+.05,1e-9,"flex thickness");
  assert.deepEqual(res.regions.find(g=>g.id===end.id).stiffeners.map(s=>s.side),["Bottom"]);
  // Bends with axes for 3D/STEP.
  RF.addBend(doc,{a:[30,0],b:[30,20],angle:90,radius:.5,name:"B1"});
  const b=S.regionsResolved(doc,defs).bends[0];
  assert.equal(b.region,mid.id);assert.deepEqual(b.axis.direction,[0,1]);close(b.width,(.5+b.thickness/2)*Math.PI/2,1e-12,"zone = arc length of the neutral axis");close(b.zoneRadius,.5,1e-12,"which leaves the inside radius");
  assert.equal(b.copperCount,2);assert.ok(b.zone.length===4);
  // IPC-2223 ratios.
  assert.deepEqual(RF.minBendRadius(.1,2,false),{ratio:10,radius:1});assert.equal(RF.minBendRadius(.1,1,true).ratio,100);assert.equal(RF.minBendRadius(.1,2,true).ratio,150);assert.equal(RF.minBendRadius(.1,3,true).ratio,200);assert.equal(RF.minBendRadius(.1,4,false).ratio,15);
}
// Rigid-flex DRC.
{
  const flexRules=R.create();
  assert.ok(["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener"].every(t=>flexRules.list.some(r=>r.type===t)));
  R.validate(JSON.parse(JSON.stringify(flexRules)));
  const T=(id,points,layer="Top",net="S")=>({id,kind:"track",net,points,width:.2,layer});
  doc.items.push(
    T("inner",[[10,5],[35,5]],"Inner 1"),                       // Inner 1 runs into flex
    T("skew",[[25,2],[35,12]]),                                  // 45 deg across the bend
    T("straight",[[25,15],[35,15]]),                             // perpendicular: fine
    T("corner",[[22,8],[26,8],[26,11]]),                         // 90 deg corner in flex
    {id:"v1",kind:"via",x:24,y:17,diameter:.6,drill:.3,layer:"Multi",net:"S"},  // via in flex
    {id:"v2",kind:"via",x:10,y:17,diameter:.6,drill:.3,layer:"Multi",net:"S",fromLayer:"Top",toLayer:"Inner 1"}, // blind via in rigid: fine
    {id:"pp",kind:"polygon",layer:"Bottom",net:"GND",points:[[22,1],[38,1],[38,4],[22,4]],closed:true});
  const fp={id:"fp",name:"Conn",footprint:{shapes:[],pads:[{x:0,y:0,w:.6,h:1.2,number:"1",shape:"rect",layer:"Top"},{x:1,y:0,w:.6,h:1.2,number:"2",shape:"rect",layer:"Top"}]}};
  // A part on the bottom takes the mirrored footprint, with its pads on Bottom.
  const under={...fp,id:"fpBottom",footprint:{shapes:[],pads:fp.footprint.pads.map(p=>({...p,x:-p.x,layer:"Bottom"}))}};
  const lib=new Map([["fp",fp],["fpBottom",under]]);
  doc.items.push({id:"U1",kind:"part",def:"fp",ref:"U1",value:"",x:29.8,y:8,angle:0,pinNets:{}},  // in the bend zone
    {id:"J1",kind:"part",def:"fp",ref:"J1",value:"",x:26,y:16,angle:0,pinNets:{}},                // connector in flex, no stiffener
    {id:"J2",kind:"part",def:"fp",ref:"J2",value:"",x:50,y:10,angle:0,pinNets:{}},                // backed by the bottom stiffener
    {id:"J3",kind:"part",def:"fpBottom",ref:"J3",value:"",x:50,y:14,angle:0,pinNets:{},layer:"Bottom"}); // on the stiffener side
  const t0=now(),out=R.drc(doc,lib,flexRules,{types:["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener"]}),ms=now()-t0;
  const by=t=>out.violations.filter(v=>v.type===t);
  assert.deepEqual(by("flexLayers").map(v=>v.id),["inner"]);
  assert.deepEqual(by("flexVias").map(v=>v.id),["v1"]);
  assert.deepEqual(by("bendKeepout").map(v=>v.id),["U1"]);
  assert.deepEqual(by("bendCrossing").map(v=>[v.id,v.severity||"error"]).sort(),[["corner","warning"],["skew","error"]]);
  const radius=by("bendRadius");assert.equal(radius.length,1);close(radius[0].required,10*S.regionsResolved(doc,lib).regions.find(g=>g.stack==="flex").thickness,1e-9);
  assert.equal(radius[0].actual,.5);
  assert.deepEqual(by("flexCopper").map(v=>v.id),["pp"]);
  assert.deepEqual(by("stiffener").map(v=>[v.id,v.severity||"error"]).sort(),[["J1","warning"],["J3","error"]]);
  // Hatched pours are fine; vias may be allowed in flex.
  doc.items.find(i=>i.id==="pp").fillMode="hatched";
  const set=JSON.parse(JSON.stringify(flexRules));set.list.find(r=>r.type==="flexVias").allowInFlex=true;
  const again=R.drc(doc,lib,set,{types:["flexVias","flexCopper"]});assert.equal(again.total,0);
  // Rigid-flex rules are only listed for boards with regions.
  const plain=A.sheet("pcb","Plain");plain.outline=doc.outline;
  assert.ok(!R.drc(plain,lib,flexRules).rules.some(r=>r.type==="bendRadius"));assert.ok(out.rules.some(r=>r.type==="bendRadius"));
  // Fab layers: coverlay both sides with pad openings, stiffener, region drawing.
  const fab=RF.fabLayers(doc,lib);
  assert.deepEqual(fab.layers.map(l=>[l.ext,l.fileFunction]),[["GCT","Other,CoverlayTop"],["GCB","Other,CoverlayBot"],["GSTB","Other,StiffenerBot"],["GM15","OtherDrawing,BoardRegions"]]);
  const top=fab.layers[0];assert.equal(top.features.length,2,"one coverlay region per flex region");
  assert.ok(top.features.some(f=>f.rings.length>1),"pad openings cut the coverlay");
  assert.ok(fab.layers[3].features.length>3&&fab.layers[3].labels.length===5,"a label for each region, bend line and stiffener");
  const {F5}=require("../support/a1-geometry.cjs"), witness=[24+F5.witness[0],10+F5.witness[1]];
  const pcbItems=doc.items;
  for(const shape of ["oblong","ellipse"]){
    doc.items=[{kind:"pad",id:"F5",x:24,y:10,w:F5.w,h:F5.h,shape,layer:"Top"}];
    const apertures=RF.coverlayOpenings(doc,lib,"Top",{expansion:0});
    assert.equal(apertures.length,1);
    assert.equal(RF.geometry.inside(witness,apertures[0].poly),shape==="oblong","F5 coverlay aperture "+shape);
  }
  doc.items=pcbItems;
  // Fabrication notes: build-ups, the bend with its minimum radius, coverlay and stiffener.
  const notes=fab.notes.join("\n");
  assert.match(notes,/^RIGID-FLEX FABRICATION NOTES/);assert.match(notes,/Flex build-up "Flex"/);assert.match(notes,/Bend B1: 90 deg toward the top side, inside radius 0.5 mm, static \(minimum 1.95 mm = 10x/);
  assert.match(notes,/Coverlay on top and bottom/);assert.match(notes,/Stiffeners: S1 .* on the bottom side, FR-4, 0.3 mm/);
  // Each copper layer names its file, on a board that lies bottom side up the one of the panel's other side; a coverlay film shows coverlay.
  assert.match(notes,/Top Layer \(GTL\) Copper .*Bottom Layer \(GBL\) Copper/);assert.match(notes,/per GCT\/GCB\. What is drawn there is coverlay and what is blank is an opening/);
  assert.match(RF.fabNotes(doc,lib,undefined,null,{mirror:true}).join("\n"),/Bottom Layer \(GTL\) Copper .*Top Layer \(GBL\) Copper/);
  assert.deepEqual(RF.fabNotes(A.sheet("pcb","none"),lib),[]);
  console.log("rigid-flex DRC "+ms.toFixed(1)+" ms");
}
// An all-flex board has no regions or substacks to its name: the flex rules, coverlay, notes and stiffeners apply all the same.
{
  const flex=A.sheet("pcb","FPC");flex.outline=[[0,0],[60,0],[60,20],[0,20]];
  const st=S.preset(2);delete st.derived;
  flex.stackup=S.normalize({version:1,main:{name:"FPC",flex:true},layers:S.flexLayers(["Top","Bottom"],st.layers.filter(S.isCopper)),bends:[{id:"b",name:"B",a:[30,0],b:[30,20],angle:90,radius:.2}]});
  const fp={id:"fp",name:"Tail",footprint:{shapes:[],pads:[0,1].map(k=>({x:k*.6,y:0,w:.3,h:1.2,number:String(k+1),shape:"rect",layer:"Top"}))}},lib=new Map([["fp",fp]]);
  const via=(id,x,y=10)=>({id,kind:"via",x,y,diameter:.6,drill:.3,layer:"Multi",net:"S"});
  flex.items.push(via("inBend",30),via("away",10),{id:"J1",kind:"part",def:"fp",ref:"J1",value:"",x:50,y:10,angle:0,pinNets:{}});
  const found=(types,d=flex)=>{const r=R.drc(d,lib,R.create(),{types});return r.violations.map(v=>v.type+":"+v.id).sort();};
  assert.deepEqual(found(["flexVias","bendRadius"]),["bendRadius:b","flexVias:inBend"],"a via in the bend and a tight bend are reported; a via elsewhere has nowhere better to go");
  assert.ok(R.drc(flex,lib,R.create()).rules.some(r=>r.type==="bendRadius"),"the rule summary lists the flex rules");
  // The bend zone sets the radius when it is narrower than the radius needs.
  RF.editBend(flex,"b",{radius:3,width:1});
  assert.deepEqual(found(["bendRadius"]),["bendRadius:b"],"a 1 mm zone cannot hold a 3 mm radius");
  RF.editBend(flex,"b",{width:0});assert.deepEqual(found(["bendRadius"]),[]);
  assert.throws(()=>RF.editBend(flex,"nope",{radius:3}),/Unknown bend line/);
  const added=RF.addBend(flex,{a:[45,0],b:[45,20]});assert.equal(added.angle,90);
  assert.deepEqual(found(["bendRadius"]),[],"a new bend starts at a radius the region allows");assert.ok(RF.removeBend(flex,added.id));
  // A free-standing stiffener backs the connector.
  assert.deepEqual(found(["stiffener"]),["stiffener:J1"]);
  RF.addStiffener(flex,{name:"Tail",side:"Bottom",thickness:.2,material:"Polyimide",points:[[45,2],[58,2],[58,18],[45,18]]});
  assert.deepEqual(found(["stiffener"]),[]);
  assert.deepEqual(S.normalize(JSON.parse(JSON.stringify(flex.stackup))),flex.stackup,"stiffeners survive the stored format");
  const res=RF.regionsResolved(flex,lib),s=res.stiffeners[0];close(s.z0,res.regions[0].zBottom,1e-12);close(s.z1-s.z0,.2,1e-12);
  for(const add of [d=>RF.addBend(d,{a:[0,0],b:[0,9]}),d=>RF.addStiffener(d,{side:"Top",thickness:.2,points:[[1,1],[5,1],[5,5]]})])assert.throws(()=>add({...board(),outline:[]}),/Define the board shape/);
  assert.throws(()=>RF.addStiffener(flex,{side:"Left",thickness:.2,points:s.points}),/needs a side/);
  for(const [fields,say] of [[{radius:-1},/radius must be more than 0/],[{radius:5000},/at most 1000 mm/],[{angle:200},/from -180° to 180°/],[{width:-1},/width must be/],[{order:0},/a whole number from 1 to 99/],[{order:2.5},/a whole number from 1 to 99/]])assert.throws(()=>RF.editBend(flex,flex.stackup.bends[0].id,fields),say,"a number out of range is refused, not replaced");
  assert.throws(()=>RF.addStiffener(flex,{side:"Top",thickness:.2,points:[[1,1],[5,1],[5,1],[1,1]]}),/encloses an area/);
  // Fabrication: coverlay on both sides, the stiffener's own outline, notes.
  let fab=RF.fabLayers(flex,lib);
  assert.deepEqual(fab.layers.map(l=>l.ext),["GCT","GCB","GSTB","GM15"]);assert.deepEqual(fab.layers[2].features[0].points,s.points);
  assert.match(fab.notes.join("\n"),/^FLEX FABRICATION NOTES/);assert.match(fab.notes.join("\n"),/Stiffeners: S1 Tail on the bottom side, Polyimide, 0.2 mm/);
  assert.equal(fab.layers[0].features[0].rings.length,3,"one opening per pad");
  // The openings are 0.1 mm apart: too thin a web, until a shape on the solder mask layer gangs them.
  assert.deepEqual(found(["flexBuild"]).filter(v=>v.endsWith("J1")),["flexBuild:J1"]);
  flex.items.push({id:"gang",kind:"graphic",layer:"Top mask",fill:true,closed:true,points:[[49.7,9.3],[50.9,9.3],[50.9,10.7],[49.7,10.7]]});
  assert.deepEqual(found(["flexBuild"]).filter(v=>v.endsWith("J1")),[]);
  fab=RF.fabLayers(flex,lib);assert.equal(fab.layers[0].features[0].rings.length,2,"one joint opening");
  // The openings take the rule's expansion.
  const rules=JSON.parse(JSON.stringify(R.create()));rules.list.find(r=>r.type==="flexBuild").coverlayExpansion=.05;
  const project=A.project("FPC");project.documents.push(flex);project.rules=rules;
  const width=o=>{const xs=o.poly.map(p=>p[0]);return Math.max(...xs)-Math.min(...xs);};
  close(width(RF.coverlayOpenings(flex,lib,"Top",{project})[0]),.4,1e-9);assert.match(RF.fabLayers(flex,lib,{project}).notes.join("\n"),/pads grown 0.05 mm/);
  // Polyimide nobody marked as flex: the report says the rules did not run.
  const plain=A.sheet("pcb","PI");plain.outline=flex.outline;plain.stackup=S.normalize({version:1,layers:flex.stackup.layers});
  const out=R.drc(plain,lib,R.create());
  assert.ok(!out.rules.some(r=>r.type==="bendRadius"));assert.match(out.notes.join("\n"),/Rigid-flex rules were not evaluated.*Turn on Flex/);
  assert.match(out.notes.join("\n"),/Not evaluated: Region Layer Availability, .*Minimum Bend Radius/);
  assert.ok(!R.drc(flex,lib,R.create()).notes.some(n=>/not evaluated|no bend to check/.test(n)));
  RF.removeBend(flex,"b");assert.match(R.drc(flex,lib,R.create()).notes.join("\n"),/no bend lines.*Bend Zone Components, Bend Line Crossing, Minimum Bend Radius/);
}
// Coverlay openings against a point test: pads and vias at any angle, on the board and in parts, mirrored or not, and lines
// and shapes drawn on the solder mask layer, overlapping each other. A coverlay is there where nothing opens it, and
// the mask film a flex board has instead shows the same openings.
{
  let seed=20261118;const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;},span=(a,b)=>a+(b-a)*rnd(),pick=l=>l[Math.floor(rnd()*l.length)];
  const cross=(ring,x,y)=>{let n=0;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [ax,ay]=ring[i],[bx,by]=ring[j];if(ay>y!==by>y&&x<(bx-ax)*(y-ay)/(by-ay)+ax)n++;}return n;};
  const pairs=r=>r[0]?.length?r:Array.from({length:r.length/2},(_,i)=>[r[2*i],r[2*i+1]]),grow=.1,near=.012;
  let open=0,both=0,covered=0;
  for(let round=0;round<12;round++){
    const flex=A.sheet("pcb","FPC");flex.outline=[[0,0],[30,0],[30,20],[0,20]];
    flex.stackup=S.normalize({version:1,main:{name:"FPC",flex:true},layers:S.flexLayers(["Top","Bottom"],S.preset(2).layers.filter(S.isCopper))});
    const shape=()=>{const round=rnd()<.4,w=span(.5,3);return {w,h:round?w:span(.5,3),shape:round?"round":"rect"};},pads=[0,1,2].map(k=>({number:String(k+1),x:span(-3,3),y:span(-3,3),angle:span(0,360),...shape()}));
    const def={id:"fp",name:"FP",footprint:{pads,shapes:[]}},lib=new Map([["fp",def]]),wanted={Top:[],Bottom:[]};
    // Distance outside a land in its own frame, within the frame of its part, which may be mirrored.
    const land=(p,part)=>(x,y)=>{
      let q=[x,y];
      for(const f of part?[part,p]:[p]){const a=-(f.angle||0)*Math.PI/180,dx=q[0]-f.x,dy=q[1]-f.y;q=[dx*Math.cos(a)-dy*Math.sin(a),dx*Math.sin(a)+dy*Math.cos(a)];if(f===part&&part.mirror)q[0]=-q[0];}
      if(p.shape==="round")return Math.hypot(...q)-p.w/2-grow;
      const ox=Math.abs(q[0])-p.w/2,oy=Math.abs(q[1])-p.h/2;return ox<=0&&oy<=0?-grow+Math.max(ox,oy):Math.hypot(Math.max(0,ox),Math.max(0,oy))-grow;
    };
    for(const layer of ["Top","Bottom"]){const part={id:"U"+layer,kind:"part",def:"fp",ref:"U",value:"",x:span(5,25),y:span(5,15),angle:pick([0,90,33]),layer,...(rnd()<.5&&{mirror:true}),pinNets:{}};flex.items.push(part);for(const p of pads)wanted[layer].push(land(p,part));}
    for(let i=0;i<4;i++){const p={id:"p"+i,kind:"pad",number:"",x:span(2,28),y:span(2,18),angle:span(0,360),layer:pick(["Top","Bottom"]),...shape()};flex.items.push(p);wanted[p.layer].push(land(p));}
    for(const side of ["Top","Bottom"]){
      const a=[span(2,28),span(2,18)],b=[span(2,28),span(2,18)],w=span(.2,1.5);
      flex.items.push({id:"line"+side,kind:"graphic",layer:side+" mask",width:w,points:[a,b]});
      wanted[side].push((x,y)=>{const dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy)));return Math.hypot(x-a[0]-t*dx,y-a[1]-t*dy)-w/2;});
      // A ganged opening, drawn either way round.
      const [bx,by]=[span(2,26),span(2,16)],box=[[bx,by],[bx+3,by],[bx+3,by+2],[bx,by+2]];
      flex.items.push({id:"gang"+side,kind:"graphic",layer:side+" mask",fill:true,closed:true,points:rnd()<.5?box:box.slice().reverse()});
      wanted[side].push((x,y)=>Math.max(Math.abs(x-bx-1.5)-1.5,Math.abs(y-by-1)-1));
    }
    flex.items.push({id:"tented",kind:"via",x:span(2,28),y:span(2,18),diameter:.6,drill:.3,layer:"Multi",net:"S"});
    const bare={id:"open",kind:"via",x:span(2,28),y:span(2,18),diameter:.8,drill:.3,layer:"Multi",net:"S",tent:{top:false,bottom:false}};flex.items.push(bare);
    for(const side of ["Top","Bottom"])wanted[side].push((x,y)=>Math.hypot(x-bare.x,y-bare.y)-bare.diameter/2-grow);
    const fab=RF.fabLayers(flex,lib);
    for(const side of ["Top","Bottom"]){
      const film=fab.layers.find(l=>l.key===side+" coverlay").features.flatMap(f=>f.rings.map(pairs)),mask=fab.coverOpenings[side].map(f=>f.points);
      for(let i=0;i<250;i++){
        const by=pick(flex.items),[cx,cy]=by.points?.[0]||[by.x,by.y],x=i%2?span(.1,29.9):cx+span(-3,3),y=i%2?span(.1,19.9):cy+span(-3,3);
        if(!(x>.05&&x<29.95&&y>.05&&y<19.95))continue;
        const d=wanted[side].map(f=>f(x,y));
        if(d.some(v=>Math.abs(v)<near))continue;
        const hit=d.filter(v=>v<0).length;
        if(hit)open++;else covered++;if(hit>1)both++;
        const at="round "+round+" "+side+" "+x.toFixed(3)+","+y.toFixed(3)+" under "+hit+" openings";
        assert.equal(film.reduce((n,r)=>n+cross(r,x,y),0)%2===1,!hit,"coverlay, "+at);
        assert.equal(mask.some(r=>cross(r,x,y)%2===1),hit>0,"mask film, "+at);
      }
    }
  }
  assert.ok(open>200&&both>40&&covered>1000,"the points meet openings, overlaps and coverlay: "+[open,both,covered]);
}
// What a person at the fab reads: the fold side of each bend, a panel's mirrored board, and regions that do not cover the board.
{
  const d=board();for(const x of [20,40])S.splitRegion(d,{a:[x,0],b:[x,20]});S.assignStack(d,RF.regionAt(d,[30,10]).id,"flex");
  RF.addBend(d,{a:[25,0],b:[25,20],angle:90,radius:1,name:"Up"});RF.addBend(d,{a:[35,20],b:[35,0],angle:-90,radius:1,name:"Down"});
  const fab=RF.fabLayers(d,new Map()),notes=fab.notes.join("\n"),labels=fab.layers.at(-1).labels.map(l=>l.text).join("\n");
  assert.deepEqual(fab.warnings,[]);
  assert.match(notes,/Bend Up: 90 deg toward the top side/);assert.match(notes,/Bend Down: 90 deg toward the bottom side/);assert.match(labels,/^Up.* to the top/m);assert.match(labels,/^Down.* to the bottom/m);
  // The fold agrees with the 3D model: a positive angle lifts the part toward the top side.
  const back=RF.fabNotes(d,new Map(),fab.resolved,null,{mirror:true,board:"Arm (_2)",drawing:17}).join("\n");
  assert.match(back,/^RIGID-FLEX FABRICATION NOTES - Arm \(_2\)/);assert.match(back,/Bend Up: 90 deg toward the bottom side/);assert.match(back,/Mechanical 17 \(GM17\)/);
  // A label stays on the board, clear of the others.
  const boxes=fab.layers.at(-1).labels.map(l=>{const half=Array.from(l.text).length*l.size/2,t=l.angle*Math.PI/180,w=Math.abs(Math.cos(t))*half+Math.abs(Math.sin(t))*l.size/2,h=Math.abs(Math.sin(t))*half+Math.abs(Math.cos(t))*l.size/2;return [l.at[0]-w,l.at[1]-h,l.at[0]+w,l.at[1]+h];});
  boxes.forEach((a,i)=>{assert.ok(a[0]>=0&&a[1]>=0&&a[2]<=60&&a[3]<=20,"label "+i+" is on the board");boxes.forEach((b,j)=>assert.ok(j<=i||a[2]<=b[0]||b[2]<=a[0]||a[3]<=b[1]||b[3]<=a[1],"labels "+i+" and "+j+" are apart"));});
  const far=JSON.parse(JSON.stringify(d));far.stackup.regions.push({id:"far",name:"Far",stack:"flex",points:[[100,0],[110,0],[110,10],[100,10]]});
  assert.match(RF.fabLayers(far,new Map()).warnings.join("\n"),/Board regions cover .*1 outside the outline/);
  const over=JSON.parse(JSON.stringify(d));over.stackup.regions.push({id:"twice",name:"Twice",stack:"main",points:[[2,2],[10,2],[10,10],[2,10]]});
  assert.match(RF.fabLayers(over,new Map()).warnings.join("\n"),/1 overlapping pair/);
}
// Regions follow the board outline: split lines run on to the new edge and every piece keeps its region.
{
  const make=()=>{const d=board();for(const x of [20,40])S.splitRegion(d,{a:[x,0],b:[x,20]});S.assignStack(d,RF.regionAt(d,[30,10]).id,"flex");RF.addBend(d,{a:[30,0],b:[30,20]});return d;};
  const at=(d,...pts)=>pts.map(p=>RF.regionAt(d,p,new Map())?.stack);
  const outlines={
    longer:[[[0,0],[90,0],[90,20],[0,20]],[[10,10],[30,10],[80,10]]],
    taller:[[[0,-4],[60,-4],[60,30],[0,30]],[[10,28],[30,28],[50,28]]],
    shorter:[[[0,0],[45,0],[45,20],[0,20]],[[10,10],[30,10],[44,10]]],
    "U-shaped":[[[0,0],[60,0],[60,50],[50,50],[50,20],[10,20],[10,50],[0,50]],[[5,45],[30,10],[55,45]]]
  };
  for(const [name,[outline,points]] of Object.entries(outlines)){
    const d=make();d.outline=outline;
    const r=RF.regionsResolved(d,new Map());
    assert.ok(r.coverage.ok,name+": the regions cover the new outline");assert.equal(r.regions.length,3,name);
    assert.deepEqual(at(d,...points),["main","flex","main"],name);
    const ends=[r.bends[0].a[1],r.bends[0].b[1]].sort((p,q)=>p-q);
    if(name==="taller"){close(ends[0],-4,1e-9,"the bend still crosses its region");close(ends[1],30,1e-9,"the bend still crosses its region");}
  }
  // An edit stores the regions on the new outline; the bend that reached the old edges is stored reaching the new ones.
  const cut=make();cut.outline=outlines.taller[0];assert.equal(RF.splitRegion(cut,{a:[10,-4],b:[10,30]}).ok,true);
  assert.deepEqual(cut.stackup.bends.map(b=>[b.a[1],b.b[1]].map(y=>+y.toFixed(9)).sort((p,q)=>p-q)),[[-4,30]],"the bend still crosses its region after a split");
  const gone=make();gone.outline=[[0,0],[35,0],[35,20],[0,20]];
  assert.equal(RF.regionsResolved(gone,new Map()).regions.length,2);assert.match(R.drc(gone,new Map(),R.create()).notes.join("\n"),/Outside the board outline and not checked: board region/);
  gone.outline=[[0,0],[60,0],[60,20],[0,20]];assert.deepEqual(at(gone,[10,10],[30,10],[50,10]),["main","flex","main"],"nothing is lost when the outline comes back");
  // T and cross junctions.
  for(const second of [{line:[[20,10],[60,10]],region:[50,5]},{line:[[0,10],[60,10]]}]){
    const d=board();S.splitRegion(d,{a:[20,0],b:[20,20]});
    S.splitRegion(d,second.line,second.region?{region:RF.regionAt(d,second.region).id}:{});
    const before=RF.regions(d).map(r=>r.id);d.outline=[[-5,-5],[70,-5],[70,30],[-5,30]];
    const r=RF.regionsResolved(d,new Map());assert.ok(r.coverage.ok);assert.deepEqual(r.regions.map(g=>g.id),before);
  }
  // Regions that never tiled the board are left for the design rule check to report.
  const odd=board();odd.stackup.regions=[{id:"a",name:"A",stack:"main",points:[[0,0],[20,0],[20,20],[0,20]]},{id:"b",name:"B",stack:"flex",points:[[30,0],[60,0],[60,20],[30,20]]}];
  assert.equal(RF.regionsResolved(odd,new Map()).coverage.ok,false);
}
// Outline changes that meet a split line: a tab cut from a split board, a flex tail that starts at the
// rigid part's edge, two lines from one point and a line with a sharp corner. Nothing is lost or handed over.
{
  const none=new Map(),big=[[0,0],[70,0],[70,25],[0,25]];
  const after=(lines,outline,stacks={})=>{
    const d=board();for(const l of lines)assert.ok(RF.splitRegion(d,l,{defs:none}).ok);
    for(const [stack,p] of Object.entries(stacks))RF.assignStack(d,RF.regionAt(d,p,none).id,stack,none);
    const n=RF.regions(d).length;d.outline=outline;const res=RF.regionsResolved(d,none);
    assert.ok(res.coverage.ok);assert.deepEqual(res.coverage.gone,[]);assert.ok(res.regions.length>=n);return res;
  };
  let res=after([{a:[0,5],b:[60,5]},[[14,0],[14,16],[25,16],[25,0]]],big,{flex:[20,3]});
  assert.equal(res.regionAt([20,3]).stack,"flex");assert.equal(res.regionAt([65,3]).stack,"main");
  for(const corner of [[[0,2],[2,0],[60,0],[60,20],[0,20]],big]){
    res=after([[[30,20],[15,0]],[[30,20],[45,0]]],corner,{flex:[30,5]});
    assert.equal(res.regionAt([30,5]).stack,"flex","between two lines from one point");assert.equal(res.regionAt([5,10]).stack,"main");
  }
  res=after([[[15,0],[15,12],[25,16],[15,20]]],[[0,2],[2,0],[60,0],[60,20],[0,20]],{flex:[40,10]});
  assert.equal(res.regions.length,2);assert.equal(res.regionAt([40,10]).stack,"flex","a line that turns back");
  const tail=(x0,x1,y1=40,y=20)=>[[0,0],[60,0],[60,y],[x1,y],[x1,y1],[x0,y1],[x0,y],[0,y]];
  const d=board();d.outline=tail(25,35);assert.ok(RF.splitRegion(d,{a:[25,20],b:[35,20]},{defs:none}).ok,"a split where the tail starts");
  RF.assignStack(d,RF.regionAt(d,[30,30],none).id,"flex",none);
  for(const [name,o,area] of [["longer",tail(25,35,60),400],["wider",tail(20,40),400],["narrower",tail(28,32),80],["chamfer",[[0,2],[2,0],...tail(25,35).slice(1)],200]]){
    d.outline=o;const g=RF.regionsResolved(d,none);
    assert.ok(g.coverage.ok,name);assert.equal(g.regionAt([30,30]).stack,"flex",name);assert.equal(g.regionAt([5,10]).stack,"main",name);
    close(g.regions.find(r=>r.stack==="flex").area,area,1e-6,name);
  }
  // A track on an inner layer in the tail is still found after the tail was widened.
  d.outline=tail(20,40);d.items=[{id:"in",kind:"track",layer:"Inner 1",net:"A",width:.2,points:[[30,25],[30,35]]}];
  assert.deepEqual(R.drc(d,none,R.create(),{types:["flexLayers"]}).violations.map(v=>v.id),["in"]);
}
// Rows this version cannot read, as a later one might store them, are left out: every check still runs.
{
  for(const [key,rows] of [["stiffeners",[null,{id:"s",side:"Top",thickness:.2,shape:"rect"}]],["bends",[null,{id:"b"}]],["regions",[{id:"r",stack:"main",points:[[0,0],null,[1,1]]}]]]){
    const d=board(),none=new Map();d.stackup[key]=rows;S.touch(d);
    d.items=[{id:"a",kind:"track",layer:"Top",net:"A",width:.2,points:[[5,5],[15,5]]},{id:"b",kind:"track",layer:"Top",net:"B",width:.2,points:[[5,5.1],[15,5.1]]}];
    const out=R.drc(d,none,R.create());
    assert.equal(RF.regionsResolved(d,none).regions.length,1);assert.ok(out.violations.some(v=>v.type==="clearance"),key);assert.ok(!out.notes.some(n=>/skipped/.test(n)),key);
  }
}
// Coverlay openings cut every coverlay they cover, wherever their centre lies, and footprints can bring their own.
{
  const d=board(),none=new Map(),ringArea=r=>Math.abs(r.reduce((a,v,i)=>i%2?a:a+v*r[(i+3)%r.length]-r[(i+2)%r.length]*r[i+1],0)/2);
  for(const x of [20,40])RF.splitRegion(d,{a:[x,0],b:[x,20]},{defs:none});
  for(const x of [30,50])RF.assignStack(d,RF.regionAt(d,[x,10],none).id,"flex",none);
  const left=(lib=none)=>RF.fabLayers(d,lib).layers.find(l=>l.key==="Top coverlay").features.reduce((s,f)=>s+ringArea(f.rings[0])-f.rings.slice(1).reduce((t,h)=>t+ringArea(h),0),0);
  for(const [x0,x1,open] of [[35,46,55],[12,26,30]]){
    // Beside a solder mask, a coverlay opening is drawn in a footprint.
    const lib=new Map([["w",{id:"w",name:"W",footprint:{pads:[],shapes:[{kind:"path",layer:"Top mask",fill:true,closed:true,points:[[x0,5],[x1,5],[x1,10],[x0,10]]}]}}]]);
    d.items=[{id:"o",kind:"part",def:"w",ref:"W1",x:0,y:0,angle:0,pinNets:{}}];close(left(lib),800-open,1e-3,x0+" to "+x1);
  }
  const lib=new Map([["fp",{id:"fp",name:"T",footprint:{pads:[],shapes:[{kind:"path",layer:"Top mask",fill:true,closed:true,points:[[-2,-1],[2,-1],[2,1],[-2,1]]}]}}]]);
  d.items=[{id:"J1",kind:"part",def:"fp",ref:"J1",x:50,y:10,angle:90,pinNets:{}}];close(left(lib),800-8,1e-3,"a footprint's own opening");
}
// Curved and stepped split lines, and merging.
{
  const d=board(),arc=[];for(let k=0;k<=24;k++){const t=-Math.PI/2+Math.PI*k/24;arc.push([20+6*Math.cos(t),10+10*Math.sin(t)]);}
  assert.equal(RF.splitRegion(d,arc).ok,true);assert.ok(RF.regionsResolved(d,new Map()).coverage.ok);
  assert.notEqual(RF.regionAt(d,[24,10]).id,RF.regionAt(d,[24,1]).id,"the curve, not its chord, divides the regions");
  const tab=board();assert.equal(RF.splitRegion(tab,[[20,0],[20,8],[40,8],[40,0]]).ok,true,"both ends on one board edge");
  close(RF.regionsResolved(tab,new Map()).regionAt([30,4]).area,160,1e-6);
  assert.match(RF.splitRegion(tab,[[5,0],[5,20],[10,20],[0,5]]).problem,/crosses itself/);
  const q=board();S.splitRegion(q,{a:[20,0],b:[20,20]});S.splitRegion(q,{a:[0,10],b:[60,10]});
  assert.equal(new Set(RF.regions(q).map(r=>r.name)).size,4,"every region has a name of its own");
  const id=p=>RF.regionAt(q,p,new Map()).id,a=id([10,5]),b=id([10,15]),c=id([50,15]);
  assert.match(RF.mergeRegions(q,[a,c]).problem,/do not share an edge/);
  assert.equal(RF.mergeRegions(q,[a,b]).ok,true);assert.equal(RF.regions(q).length,3);assert.equal(id([10,15]),a);assert.ok(RF.regionsResolved(q,new Map()).coverage.ok);
  assert.equal(RF.mergeRegions(q,RF.regions(q).map(r=>r.id)).ok,true);assert.equal(RF.regions(q).length,1);assert.equal(RF.regions(q)[0].points.length,4);
}
// A region whose substack is gone is checked with the main stack, and DRC says so, on a board without other flex too.
{
  const d=board();S.splitRegion(d,{a:[20,0],b:[20,20]});S.assignStack(d,RF.regions(d)[1].id,"flex");
  const notes=()=>R.drc(d,new Map(),R.create(),{types:["clearance"]}).notes.filter(n=>/main stack/.test(n));
  assert.deepEqual(notes(),[]);
  d.stackup=JSON.parse(JSON.stringify(d.stackup));d.stackup.regions[1].stack="gone";
  assert.match(notes().join(),new RegExp("not on the board: board region "+d.stackup.regions[1].name));
  delete d.stackup.substacks;d.stackup.regions=[{...d.stackup.regions[1],points:d.outline}];
  assert.equal(notes().length,1);
}
// Performance: 20k tracks on a 3-region flex board.
{
  const big=board();S.splitRegion(big,{a:[20,0],b:[20,20]});S.assignStack(big,RF.regions(big).find(g=>RF.geometry.inside([30,10],g.points)).id,"flex");
  RF.addBend(big,{a:[30,0],b:[30,20],angle:60,radius:3});
  for(let i=0;i<20000;i++){const y=(i%200)/10,x=(i/200|0)*.6;big.items.push({id:"t"+i,kind:"track",net:"N"+(i%50),points:[[x,y],[x+.5,y+.05]],width:.1,layer:i%3?"Top":"Inner 1"});}
  const rules=R.create(),types=["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener"];
  const t0=now(),out=R.drc(big,new Map(),rules,{types}),ms=now()-t0;
  assert.ok(out.violations.length>0);assert.ok(ms<3000,"20k-track rigid-flex DRC took "+ms+" ms");
  console.log("rigid-flex DRC, 20k tracks: "+ms.toFixed(0)+" ms");
}
// Impedance profiles drive router widths through WaffleRules.resolver.
{
  const b=board();
  b.stackup.impedanceProfiles=[{id:"se50",name:"SE 50",type:"single",target:50,tolerance:10,layers:{Top:{enabled:true},Bottom:{enabled:true,width:.3}}},
    {id:"d90",name:"USB 90",type:"diff",target:90,tolerance:10,layers:{Top:{gap:.15},"Inner 2":{reference:["Inner 1","Bottom"]}}}];
  const profiles=S.impedanceProfiles(b);assert.equal(profiles.length,2);
  const v=S.profileValues(b,"se50","Top");assert.ok(v.solved);close(v.z,50,1e-6);assert.ok(v.minWidth<v.width&&v.width<v.maxWidth);
  const fixed=S.profileValues(b,"se50","Bottom");assert.equal(fixed.width,.3);assert.equal(fixed.solved,false);
  assert.equal(S.profileValues(b,"se50","Inner 1"),null,"layer not in the profile");
  const d=S.profileValues(b,"d90","Inner 2");assert.equal(d.geometry.structure,"stripline");close(d.result.zdiff,90,1e-6);assert.ok(d.minGap<=d.gap&&d.gap<=d.maxGap);
  const rules=R.create();
  rules.list.find(r=>r.type==="width").impedanceProfile="se50";
  rules.list.find(r=>r.type==="diffPairsRouting").impedanceProfile="d90";
  rules.diffPairs=[{name:"USB",positive:"USB_P",negative:"USB_N"}];
  R.validate(JSON.parse(JSON.stringify(rules)));
  const q=R.resolver(b,{rules});
  const w=q("width",{net:"X",layer:"Top"});assert.equal(w.preferred,v.width);assert.equal(w.min,v.minWidth);assert.equal(w.impedance.target,50);
  assert.equal(q("width",{net:"X"}).preferred,null,"no layer: the rule's own values");
  const dp=q("diffPairsRouting",{net:"USB_P",pairName:"USB",layer:"Inner 2"});assert.equal(dp.widthPreferred,d.width);assert.equal(dp.gapPreferred,d.gap);
  // Without a profile the stored rule omits the key (older readers stay compatible).
  const plain=R.normalize(R.create());assert.ok(plain.list.filter(r=>r.type==="width").every(r=>!("impedanceProfile" in r)));
  assert.equal(R.normalize(rules).list.find(r=>r.type==="width").impedanceProfile,"se50");
  // DRC: a too-narrow track on Top violates the profile; the right width passes.
  b.items.push({id:"n",kind:"track",net:"X",points:[[1,1],[5,1]],width:+(v.minWidth*.8).toFixed(4),layer:"Top"},{id:"ok",kind:"track",net:"X",points:[[1,3],[5,3]],width:v.width,layer:"Top"});
  const out=R.drc(b,new Map(),rules,{types:["width"]});
  assert.deepEqual(out.violations.map(x=>[x.id,x.what,x.limit]),[["n","Impedance width","min"]]);assert.match(out.violations[0].title,/Z \d+\.\d Ω \(profile 50 Ω ±10 %\)/);
  // Delay from the solver.
  const ps=S.delay(b,"Inner 1",.15);assert.ok(ps>6&&ps<8);
  // Renumbering: a new top layer moves profile and substack keys with their layers.
  const list=S.stored(b).layers.map(l=>S.isCopper(l)?{...l,source:l.key}:{...l}),first=list.findIndex(S.isCopper);
  list.splice(first,0,S.blank("Signal","New"),S.blank("Prepreg"));
  const p=S.plan(b,new Map(),list);assert.equal(p.ok,true,p.problems.join(" "));S.apply(b,new Map(),p);
  const st=S.stored(b);
  assert.deepEqual(Object.keys(st.impedanceProfiles[0].layers),["Inner 1","Bottom"]);
  assert.deepEqual(st.impedanceProfiles[1].layers["Inner 3"].reference,["Inner 2","Bottom"]);
  assert.deepEqual(st.substacks[0].layers.filter(S.isCopper).map(l=>l.key),["Inner 1","Bottom"]);
  // Removing a layer a substack shares drops it from the substack (here leaving one copper).
  const less=S.stored(b).layers.map(l=>S.isCopper(l)?{...l,source:l.key}:{...l}),bi=less.findIndex(l=>l.source==="Inner 1");less.splice(bi,2);
  b.items=b.items.filter(i=>i.layer!=="Inner 1");
  const p2=S.plan(b,new Map(),less);assert.equal(p2.ok,true,p2.problems.join(" "));
  assert.deepEqual(p2.stackup.substacks[0].layers.filter(S.isCopper).map(l=>l.key),["Bottom"]);
}
// Review fixes.
function split3(){
  const d=board();S.splitRegion(d,{a:[20,-1],b:[20,21]});S.splitRegion(d,{a:[40,-1],b:[40,21]});
  S.assignStack(d,RF.regions(d).find(g=>RF.geometry.inside([30,10],g.points)).id,"flex");return d;
}
const flexTypes=["flexLayers","flexVias","bendKeepout","bendCrossing","bendRadius","flexCopper","stiffener"];
const ids=(d,types=flexTypes,lib=new Map())=>R.drc(d,lib,R.create(),{types}).violations.map(v=>v.type+":"+v.id);
// #8 no false positives on the rigid/flex boundary; #13 vias whose land reaches flex, bends running into rigid.
{
  const T=(id,points,layer="Top")=>({id,kind:"track",net:"S",points,width:.2,layer});
  let d=split3();d.items.push(T("ends",[[10,5],[20,5]],"Inner 1"),T("along",[[20,2],[20,18]],"Inner 1"));assert.deepEqual(ids(d),[]);
  d=split3();d.items.push(T("into",[[10,5],[20.5,5]],"Inner 1"));assert.deepEqual(ids(d),["flexLayers:into"]);
  d=split3();d.items.push({id:"pin",kind:"polygon",layer:"Inner 1",net:"GND",points:[[0,0],[20,0],[20,20],[0,20]],closed:true});assert.deepEqual(ids(d),[],"pour bounded by the rigid region");
  d=split3();d.items.push({id:"over",kind:"polygon",layer:"Inner 1",net:"GND",points:[[0,0],[21,0],[21,20],[0,20]],closed:true});assert.deepEqual(ids(d),["flexLayers:over"]);
  // flexCopper only for layers the flex region has (flexLayers reports the others).
  d=split3();d.items.push({id:"inner",kind:"polygon",layer:"Inner 1",net:"GND",points:[[22,1],[38,1],[38,4],[22,4]],closed:true});assert.deepEqual(ids(d),["flexLayers:inner"]);
  d=split3();d.items.push({id:"vOut",kind:"via",x:19.8,y:10,diameter:.6,drill:.3,layer:"Multi",net:"S"});assert.deepEqual(ids(d),["flexVias:vOut"],"land overlaps flex");
  // A check of one net finds a component's pads: a hole in the flex region, and a land on a layer it does not have.
  const conn={id:"conn",name:"Conn",footprint:{shapes:[],pads:[{number:"1",x:0,y:0,w:1,h:1,drill:.5,shape:"round",layer:"Multi"},{number:"2",x:3,y:0,w:1,h:1,shape:"rect",layer:"Inner 1"}]}};
  d=split3();d.items.push({id:"J1",kind:"part",def:"conn",ref:"J1",value:"",x:30,y:10,angle:0,layer:"Top",pinNets:{1:"A",2:"B"}});
  assert.deepEqual(["A","B","C"].map(net=>R.drc(d,new Map([["conn",conn]]),R.create(),{types:["flexVias","flexLayers"],netFilter:[net]}).violations.map(v=>v.type+":"+v.id)),[["flexVias:J1"],["flexLayers:J1"],[]]);
  d=split3();d.items.push({id:"vClear",kind:"via",x:19,y:10,diameter:.6,drill:.3,layer:"Multi",net:"S"});assert.deepEqual(ids(d),[]);
  d=split3();const across=RF.addBend(d,{a:[25,10],b:[45,10],angle:90,radius:5});assert.deepEqual(ids(d),["bendRadius:"+across.id]);
  assert.match(R.drc(d,new Map(),R.create(),{types:flexTypes}).violations[0].detail,/runs into rigid region/);
}
// #6 a hatched pour that was poured solid counts as solid copper.
{
  const d=split3();d.items.push({id:"hp",kind:"polygon",layer:"Top",net:"GND",points:[[22,1],[38,1],[38,4],[22,4]],closed:true,fillMode:"hatched"});
  assert.deepEqual(ids(d),[]);
  d.pcbDrawing={annotations:{},pours:[{layer:"Top",net:"GND",polygon:"hp",hatchSkipped:true,bounds:[22,1,38,4],count:1,data:""}]};
  assert.deepEqual(ids(d),["flexCopper:hp"]);assert.match(R.drc(d,new Map(),R.create(),{types:flexTypes}).violations[0].detail,/poured solid/);
}
// #11 coverage: overlapping regions plus an equal-area gap are not a tiling; #12 in-place outline edits; #14 slivers.
{
  const d=split3(),regs=d.stackup.regions,r=regs.find(g=>RF.geometry.inside([10,10],g.points));
  assert.ok(S.regionsResolved(d).coverage.ok);
  r.points=r.points.map(p=>[p[0]===20?25:p[0],p[1]]);                       // overlaps flex by 5 x 20
  const f=regs.find(g=>RF.geometry.inside([50,10],g.points));f.points=f.points.map(p=>[p[0]===60?55:p[0],p[1]]); // equal-area gap
  S.touch(d); // in-place stack edits announce themselves (stackup.js revision)
  const cov=S.regionsResolved(d).coverage;close(cov.regionArea,1200,1e-6);assert.equal(cov.ok,false);assert.equal(cov.overlaps,1);
  const e=split3(),before=S.regionsResolved(e).coverage.ok;e.outline[1][0]=70;e.outline[2][0]=70;
  const after=S.regionsResolved(e).coverage;
  assert.equal(before,true);assert.equal(after.ok,true);assert.ok(after.regionArea>cov.regionArea,"an in-place outline edit is seen, and the regions follow it");
  const sq=[[0,0],[20,0],[20,20],[0,20]];
  assert.equal(RF.splitPolygon(sq,[1e-8,-1],[1e-8,21]).length,1,"no sliver region");assert.equal(RF.splitPolygon(sq,[5,-1],[5,21]).length,2);
}
// #2 profiles by region: a main-stack 50 ohm width is 11.5 ohm in a 2-layer polyimide flex.
{
  const d=board();
  d.stackup.impedanceProfiles=[{id:"se50",name:"SE 50",type:"single",target:50,tolerance:10,layers:{Top:{},Bottom:{width:.6}}},{id:"t0",name:"t0",type:"single",target:50,tolerance:0,layers:{Top:{}}}];
  const diel=d.stackup.layers.find(l=>l.type==="Dielectric");diel.dk=4.5;diel.thickness*=2; // the review's case (rules1.cjs)
  S.splitRegion(d,{a:[20,-1],b:[20,21]});const fr=RF.regions(d).find(g=>RF.geometry.inside([40,10],g.points));S.assignStack(d,fr.id,"flex");
  const main=S.profileValues(d,"se50","Top"),flex=S.profileValues(d,"se50","Top",undefined,"flex");
  assert.equal(main.stack,"main");assert.equal(flex.stack,"flex");close(flex.z,50,1e-6);assert.ok(flex.width<main.width/5);
  const zMainOnFlex=WaffleImpedance.solve({...flex.geom,w:main.width}).z;close(zMainOnFlex,11.5,.05,"main-stack width on flex");
  // Along a track: one entry per substack it passes through.
  const along=S.profileAlong(d,"se50","Top",[[5,5],[50,5]]);
  assert.deepEqual(along.map(a=>a.stack),["main","flex"]);assert.equal(along[1].values.width,flex.width);
  assert.deepEqual(RF.stacksAlong(d,[[5,5],[20,5]]).map(a=>a.stack),["main"],"ending on the edge stays in main");
  assert.deepEqual(RF.piecesAlong(d,[[5,5],[50,5]]).map(p=>[p.stack,p.a[0],p.b[0]]),[["main",5,20],["flex",20,50]]);
  assert.equal(S.stackAt(d,[40,5]),"flex");{const pb=A.sheet("pcb","P");pb.outline=[[0,0],[10,0],[10,10],[0,10]];assert.equal(S.stackAt(pb,[5,5]),null,"no regions");}
  // A fixed row width belongs to the profile's own substack; elsewhere the width is solved.
  const fb=S.profileValues(d,"se50","Bottom",undefined,"flex");assert.equal(fb.solved,true);close(fb.z,50,1e-6);
  // #7 a fixed width outside tolerance never widens the window; it is flagged instead.
  const fixed=S.profileValues(d,"se50","Bottom");
  assert.equal(fixed.within,false);assert.ok(fixed.maxWidth<.6&&fixed.minWidth<fixed.maxWidth);assert.match(fixed.warning,/outside 50/);
  close(WaffleImpedance.solve({...fixed.geom,w:fixed.maxWidth}).z,45,.01);close(WaffleImpedance.solve({...fixed.geom,w:fixed.minWidth}).z,55,.01);
  // #15 tolerance 0: a solved width is within.
  const t0=S.profileValues(d,"t0","Top");assert.equal(t0.within,true);assert.equal(t0.minWidth,t0.maxWidth);
  // #3 the stack-up signature (router rule cache key) changes on in-place edits, which call touch().
  {const sig=S.signature(d);assert.equal(S.signature(d),sig,"stable without edits");d.stackup.layers.find(l=>l.type==="Dielectric").thickness+=.01;S.touch(d);assert.notEqual(S.signature(d),sig);d.stackup.layers.find(l=>l.type==="Dielectric").thickness-=.01;S.touch(d);}
  // DRC and resolver (needs scratchpad/agent-flex/flex-rules-router.py applied to rules.js).
  const rules=R.create();rules.list.find(r=>r.type==="width").impedanceProfile="se50";
  d.items.push({id:"tf",kind:"track",net:"X",points:[[30,5],[50,5]],width:main.width,layer:"Top"},{id:"tm",kind:"track",net:"X",points:[[2,5],[15,5]],width:main.width,layer:"Top"},
    {id:"tok",kind:"track",net:"X",points:[[30,8],[50,8]],width:flex.width,layer:"Top"});
  const out=R.drc(d,new Map(),rules,{types:["width"]}).violations.map(v=>v.id);
  if(String(R.drc).includes("stacksAlong")||/stacksAlong/.test(String(R.resolver))||out.includes("tf")){
    assert.deepEqual(out,["tf"],"flex-region track checked against the flex profile");
    const q=R.resolver(d,{rules});close(q("width",{net:"X",layer:"Top",at:[40,5]}).preferred,flex.width,1e-9);close(q("width",{net:"X",layer:"Top",at:[5,5]}).preferred,main.width,1e-9);
  }else console.log("SKIP region-aware width DRC: apply scratchpad/agent-flex/flex-rules-router.py to rules.js");
}
// Routers refuse what the design rule check reports: copper on a layer its region lacks, and vias the Flex Via
// Keepout rule forbids. The board is rigid with a flex notch (Top and Bottom) at its lower edge, so the straight
// route on Inner 1 from one side to the other crosses the notch and has to go round it.
for(const m of ["connectivity","router","diffpair","drag-reroute","route-feel","bus-route","multi-route","route-suggest-engine","autorouter","fanout","autorouter-v2","length-tuning","via-fence"])
  require(require("../support/app-source-paths.cjs").appFile(m+".js"));
{
  const Rt=WaffleRouter,none=new Map(),limited=["flexLayers","flexVias"];
  const FLEX=[[20,0],[40,0],[40,12],[20,12]],RIGID=[[0,0],[20,0],[20,12],[40,12],[40,0],[60,0],[60,20],[0,20]];
  const regions=(d,list)=>{d.stackup.regions=list.map(([name,stack,points],i)=>({id:"r"+i,name,stack,points}));S.touch(d);return d;};
  const notch=(...items)=>{const d=regions(board(),[["Rigid","main",RIGID],["Flex","flex",FLEX]]);d.items.push(...items);return d;};
  const pad=(id,x,y,net,layer="Inner 1")=>({id,kind:"pad",number:"1",x,y,w:.6,h:.6,shape:"rect",layer,net});
  const track=(id,points,layer="Inner 1",net="S")=>({id,kind:"track",net,points,width:.2,layer});
  const via=(x,y,o={})=>({id:"v",kind:"via",x,y,diameter:.6,drill:.3,layer:"Multi",net:"S",...o});
  // The plan applied to its board leaves nothing to report.
  const legal=(d,plan,what,lib=none)=>{Rt.apply(d,plan);assert.deepEqual(ids(d,limited,lib),[],what);return d;};
  // The lowest track over the middle of the notch.
  const lowest=items=>Math.min(...items.filter(i=>i.kind==="track").flatMap(t=>t.points.slice(1).flatMap((b,i)=>{
    const a=t.points[i];return (a[0]>30)===(b[0]>30)?[]:[a[1]+(b[1]-a[1])*(30-a[0])/(b[0]-a[0])];})));

  // The limits are those of the check, for tracks, through and blind vias, with and without the rule's ban, by a bend.
  {
    const d=notch(),one=structuredClone(d.stackup.substacks[0]);
    Object.assign(one,{id:"top",name:"Top only"});one.layers=S.flexLayers(["Top"],S.stored(d).layers.filter(S.isCopper));
    d.stackup.substacks.push(one);
    regions(d,[["Rigid","main",[[0,0],[20,0],[20,20],[0,20]]],["Flex","flex",[[20,0],[40,0],[40,20],[20,20]]],["Tail","top",[[40,0],[60,0],[60,20],[40,20]]]]);
    RF.addBend(d,{a:[30,0],b:[30,20],angle:90,radius:1});S.touch(d);
    const limits=WaffleRegionLimits.of(d,none);
    for(const allowInFlex of [false,true]) {
      const rules=R.create();rules.list.find(r=>r.type==="flexVias").allowInFlex=allowInFlex;
      const ask=R.resolver(d,{rules}),seen=new Set();
      for(const [from,to,lo,hi] of [["Top","Bottom",0,127],["Top","Inner 1",0,1]]) for(let x=18.05;x<42;x+=.31) {
        const v=via(x,7,lo||hi<127?{fromLayer:from,toLayer:to}:{});
        const refused=!!limits.viaDenial(limits.vias(ask,"S",lo,hi),[x,7],.3,.15);
        assert.equal(refused,R.drc({...d,items:[v]},none,rules,{types:limited}).violations.length>0,JSON.stringify([allowInFlex,to,x]));
        seen.add(refused);
      }
      assert.equal(seen.size,2);
    }
    for(const layer of ["Top","Inner 1","Bottom"]) for(const x of [10,20,20.000002,30,40,40.000002,50])
      assert.equal(!!limits.denial(layer,[x,5]),ids({...d,items:[track("t",[[x,5],[x,6]],layer)]},limited).length>0,layer+" "+x);
  }
  // A board without regions, or whose regions all have every layer, limits nothing.
  assert.equal(WaffleRegionLimits.of(board(),none),null);
  assert.equal(WaffleRegionLimits.of(regions(board(),[["Left","main",[[0,0],[30,0],[30,20],[0,20]]],["Right","main",[[30,0],[60,0],[60,20],[30,20]]]]),none),null);

  // Interactive routing.
  for(const mode of ["push","walkaround"]) {
    const d=notch(),s=Rt.begin(d,none,{layer:"Inner 1",start:[10,5],net:"S",mode});
    assert.equal(s.move([50,5]).status,"ok");s.click();
    const plan=s.commit({makeId:()=>A.id()});close(lowest(plan.add),12,1e-3,mode+" follows the notch");legal(d,plan,mode);
  }
  {
    const go=(start,to,layer="Inner 1")=>Rt.begin(notch(),none,{layer,start,net:"S",mode:"push"}).move(to);
    assert.throws(()=>go([30,5],[50,5]),/^Error: Layer Inner 1 does not exist in board region Flex\.$/);
    assert.deepEqual(go([10,5],[20,5]).end,[20,5],"ends on the region's edge");
    assert.deepEqual(go([20,2],[20,11]).end,[20,11],"runs along it");
    const into=go([20,5],[30,5]);assert.equal(into.status,"blocked");assert.ok(into.end[0]<=20+1e-6,"does not enter from it");
    assert.deepEqual(go([10,5],[50,5],"Top").end,[50,5]);
    // A stack edit is seen by the next route on the same board.
    const d=notch(),reach=()=>Rt.begin(d,none,{layer:"Inner 1",start:[10,5],net:"S",mode:"push"}).move([50,5]).length;
    const round=reach();assert.ok(round>43);d.stackup.regions[1].stack="main";S.touch(d);assert.ok(reach()<41);
    // Vias: none in flex, moved back out of it when the route came from outside; none by a bend, which is all an all-flex board forbids.
    const s=Rt.begin(notch(),none,{layer:"Top",start:[30,5],net:"S",mode:"push"});s.move([35,5]);s.click();
    assert.deepEqual([s.switchLayer("Bottom").message,s.addVia().message],Array(2).fill("The Flex Via Keepout rule allows no vias in flex region Flex."));
    const from=Rt.begin(notch(),none,{layer:"Top",start:[10,5],net:"S",mode:"push"});from.move([30,5]);
    const moved=from.switchLayer("Inner 1");assert.equal(moved.ok,true);assert.ok(moved.via.x<=19.7+1e-6&&moved.via.x>19);
    const all=regions(board(),[["Flex","flex",[[0,0],[60,0],[60,20],[0,20]]]]);RF.addBend(all,{a:[30,0],b:[30,20],angle:90,radius:1});S.touch(all);
    const at=(x,unit)=>{const r=Rt.begin(all,none,{layer:"Top",start:[5,5],net:"S",mode:"push",unit});r.move([x,5]);r.click();return r.addVia();};
    assert.equal(at(15).ok,true);assert.match(at(30).message,/^The Flex Via Keepout rule keeps vias 1 mm from bend /);assert.match(at(30,"mil").message,/ keeps vias 39\.37 mil from bend /);
  }
  // A pushed track stays out of the notch too.
  {
    const d=notch(track("n",[[5,12.3],[55,12.3]],"Inner 1","B")),s=Rt.begin(d,none,{layer:"Inner 1",start:[10,18],net:"S",mode:"push",width:.2});
    s.move([20,12.65]);const r=s.move([40,12.65]);assert.equal(r.status,"pushed");s.click();legal(d,s.commit({makeId:()=>A.id()}),"push");
    const e=notch(track("n",[[5,12.3],[55,12.3]],"Inner 1","B")),t=Rt.begin(e,none,{layer:"Inner 1",start:[10,18],net:"S",mode:"push",width:.2});
    t.move([20,12.2]);t.move([40,12.2]);t.click();legal(e,t.commit({makeId:()=>A.id()}),"push with no room below");
  }
  // One-shot routes, with the walkaround and on the grid.
  for(const method of ["walkaround","grid"]) {
    const d=notch(),r=Rt.route(d,none,{from:[10,5],to:[50,5],net:"S",layer:"Inner 1",method});
    assert.equal(r.ok,true,method+": "+r.status);legal(d,r.plan,method);
  }
  {
    const d=notch(),r=Rt.route(d,none,{from:[10,5],to:[50,5],net:"S",layers:["Top","Inner 1"],layer:"Inner 1",toLayer:"Inner 1",method:"grid"});
    assert.equal(r.ok,true,r.status);legal(d,r.plan,"grid with vias");
  }

  // Differential pairs, buses and multi-track routes: the outermost track keeps out, not the middle of the group.
  const pair={pair:{name:"D",positive:"D_P",negative:"D_N"},gap:.2,width:.2,rules:{clearance:.2}};
  {
    const d=notch(pad("p1",10,5,"D_P"),pad("n1",10,4,"D_N"),pad("p2",50,5,"D_P"),pad("n2",50,4,"D_N"));
    const s=WaffleDiffPair.begin(d,none,{...pair,layer:"Inner 1",start:[10,5]});assert.equal(s.move([48,4.5]).status,"ok");s.click();
    const plan=s.commit({makeId:()=>A.id()});close(lowest(plan.add),12,1e-3,"inner trace of the pair");legal(d,plan,"pair");
    const f=notch(pad("p1",30,5,"D_P","Top"),pad("n1",30,4,"D_N","Top")),t=WaffleDiffPair.begin(f,none,{...pair,layer:"Top",start:[30,5]});t.move([33,4.5]);
    assert.equal(t.switchLayer("Bottom").message,"The Flex Via Keepout rule allows no vias in flex region Flex.");
    const m=notch(pad("p1",30,5,"D_P","Multi"),pad("n1",30,4,"D_N","Multi"));for(const i of m.items)i.drill=.3;
    assert.throws(()=>WaffleDiffPair.begin(m,none,{...pair,layer:"Inner 1",start:[30,5]}),/Layer Inner 1 does not exist in board region Flex\./);
  }
  {
    const nets=["N0","N1","N2","N3"],pads=(x,layer)=>nets.map((n,i)=>pad(n+x,x,3+i,n,layer));
    for(const mode of ["push","walkaround"]) {
      const d=notch(...pads(10),...pads(50)),s=WaffleBusRoute.begin(d,none,{nets,near:[10,4],layer:"Inner 1",mode});
      assert.equal(s.move([48,4.5]).status,"ok");s.click();
      const plan=s.commit();close(lowest(plan.add),12,1e-3,"innermost track of the bus");legal(d,plan,"bus "+mode);
    }
    const d=notch(...pads(25,"Top"),...pads(50,"Top"));
    assert.throws(()=>WaffleBusRoute.begin(d,none,{nets,near:[25,4],layer:"Inner 1"}),/Layer Inner 1 does not exist in board region Flex \(N0\)\./);
    const s=WaffleBusRoute.begin(d,none,{nets,near:[25,4],layer:"Top"});s.move([32,4.5]);
    assert.equal(s.switchLayer("Inner 1").ok,true);s.move([55,4.5]);s.click();legal(d,s.commit(),"the via array leaves the flex");
    const r=WaffleMultiRoute.plan(notch(),none,{starts:[0,1,2].map(i=>({at:[10,3+i],net:"N"+i})),to:[50,5],layer:"Inner 1"});
    assert.equal(r.routed,3);legal(notch(),r.plan,"multi-route");
  }
  // Dragging a part re-routes its tracks.
  {
    const lib=new Map([["one",{id:"one",footprint:{pads:[{number:"1",x:0,y:0,w:.6,h:.6,shape:"round",layer:"Multi",drill:.3}]}}]]);
    const part=(id,x,y)=>({id,kind:"part",ref:id,def:"one",x,y,angle:0,layer:"Top",pinNets:{1:"S"}});
    const d=notch(part("U1",10,16),part("U2",50,5),track("t",[[10,16],[21,5],[50,5]]));
    const s=WaffleDragReroute.dragSession(d,lib,["U1"],{});s.move([0,-11]);const plan=s.commit();
    assert.equal(plan.routed,1);legal(d,plan,"drag",lib);
    const t=d.items.find(i=>i.kind==="track");assert.deepEqual([t.points[0],t.points.at(-1)],[[10,5],[50,5]],"the track follows the part");
  }
  // Route suggestions.
  {
    const E=WaffleRouteSuggestEngine,query=(from,fromLayer,o={})=>E.suggest(notch(),none,{net:"S",from,to:[50,5],fromLayer,toLayer:"Inner 1",layers:["Top","Inner 1","Bottom"],budgetMs:1e6,...o});
    for(const r of [query([10,5],"Inner 1"),query([30,5],"Top"),
      query([10,4.6],"Inner 1",{net:"D_P",to:[50,4.6],layers:["Inner 1"],pair:{partner:"D_N",from2:[10,5.4],to2:[50,5.4],gap:.3,width:.2}})]) {
      assert.ok(r.alternatives.length,r.reason);
      for(const a of r.alternatives)legal(notch(),E.toPlan(a,{net:"S"}),"suggestion "+a.kind);
    }
    assert.equal(query([30,5],"Inner 1").reason,"Layer Inner 1 does not exist in board region Flex.");
  }
  // The autorouters: round the notch on inner layers, vias outside flex, and a pad on a missing layer explained.
  for(const [engine,M] of [["v1",WaffleAutorouter],["v2",WaffleAutorouterV2]]) {
    const run=(layers,...items)=>{const d=notch(...items),out=M.routeBoard(d,none,{layers});return {d,out};};
    const round=run(["Inner 1"],pad("a",10,5,"S"),pad("b",50,5,"S"));
    assert.equal(round.out.report.routed,1,engine);assert.ok(lowest(round.out.add)>12-1e-3);legal(round.d,round.out,engine);
    const change=run(["Top","Bottom"],pad("a",30,5,"S","Top"),pad("b",34,5,"S","Bottom"));
    assert.equal(change.out.report.routed,1,engine);legal(change.d,change.out,engine+" with a via");
    const lost=run(["Top","Inner 1"],pad("a",30,5,"S"),pad("b",50,5,"S"));
    assert.equal(lost.out.report.routed,0,engine);assert.ok(lost.out.report.notes.includes("S: Layer Inner 1 does not exist in board region Flex."),engine);
  }
  // A bend crossed at a wrong angle: every router says it, in the terms of the rule, as the full check does.
  {
    const flex=(...items)=>{
      const d=A.sheet("pcb","Tail");d.outline=[[0,0],[60,0],[60,20],[0,20]];
      d.stackup=S.normalize({version:1,main:{name:"FPC",flex:true},layers:S.flexLayers(["Top","Bottom"],S.preset(2).layers.filter(S.isCopper))});
      RF.addBend(d,{id:"b",name:"Bend 1",a:[30,0],b:[30,20],angle:90,radius:2},none);d.items=items;return d;
    };
    const errors=(d,add)=>R.drc({...d,items:add},none,R.create(),{types:["bendCrossing"]}).violations.filter(v=>!v.warning).length;
    const ends=(dy,layer="Top")=>Array.from({length:6},(_,i)=>[pad("a"+i,24,2+i*1.2,"S"+i,layer),pad("c"+i,36,2+dy+i*1.2,"S"+i,layer)]).flat();
    for(const [engine,M] of [["v1",WaffleAutorouter],["v2",WaffleAutorouterV2]]) {
      const d=flex(...ends(6)),out=M.routeBoard(d,none,{layers:["Top","Bottom"]}),n=errors(d,out.add);
      assert.ok(n>0,engine);assert.equal(out.report.flexErrors,n,engine);
      assert.ok(out.report.notes.some(t=>t.startsWith("The new copper has "+n+" flex rule error")&&t.includes("Bend Line Crossing "+n)),engine);
      const good=M.routeBoard(flex(...ends(0)),none,{layers:["Top","Bottom"]});
      assert.equal(good.report.routed,6,engine);assert.equal(good.report.flexErrors,undefined,engine);
    }
    // The status line of every interactive router, and what a finished route or drag reports.
    const L=WaffleRegionLimits,F=WaffleRouteFeel,host=globalThis.WaffleNavHost,say=/ at a wrong angle, (?:up to )?[\d.]+° from perpendicular \(limit 10°\)/;
    const pair={pair:{name:"D",positive:"D_P",negative:"D_N"},gap:.2,width:.2},nets=["N0","N1","N2"];
    const begin={
      track:[()=>flex(pad("p",22,4,"S","Top")),d=>WaffleRouter.begin(d,none,{net:"S",start:[22,4],layer:"Top"}),/^S runs through Bend 1/],
      pair:[()=>flex(pad("p",22,4.4,"D_P","Top"),pad("n",22,4,"D_N","Top")),d=>WaffleDiffPair.begin(d,none,{...pair,layer:"Top",start:[22,4.4]}),/^2 nets run through Bend 1/],
      bus:[()=>flex(...nets.map((n,i)=>pad(n,22,3+i,n,"Top"))),d=>WaffleBusRoute.begin(d,none,{nets,near:[22,4],layer:"Top"}),/^3 nets run through Bend 1/]};
    for(const [name,[make,start,who]] of Object.entries(begin)) for(const [to,wrong] of [[[45,12],true],[[45,4],false]]) {
      const d=make(),s=start(d);globalThis.WaffleNavHost={doc:()=>d,defs:()=>none,project:()=>undefined,pointer:()=>null};
      const status=F.status(s.move(to),x=>x+" mm");s.click();const plan=s.commit(),note=L.bendNote(d,none,undefined,plan.add);
      globalThis.WaffleNavHost=host;
      assert.equal(errors(d,plan.add)>0,wrong,name);assert.equal(say.test(status),wrong,name+": "+status);
      assert.equal(!!note,wrong,name);if(wrong){assert.match(note,who,name);assert.match(note,say,name);}
    }
    {
      const lib=new Map([["one",{id:"one",footprint:{pads:[{number:"1",x:0,y:0,w:.6,h:.6,shape:"round",layer:"Top"}]}}]]),part=(id,x,y)=>({id,kind:"part",ref:id,def:"one",x,y,angle:0,layer:"Top",pinNets:{1:"S"}});
      const d=flex(part("U1",26,4),part("U2",34,4),track("t",[[26,4],[34,4]],"Top")),s=WaffleDragReroute.dragSession(d,lib,["U1"],{});
      s.move([0,8]);const plan=s.commit(),touched=[];WaffleRouter.apply(d,plan,touched);
      const laid=[...plan.add,...touched];assert.ok(errors(d,laid)>0);assert.match(L.bendNote(d,lib,undefined,laid),/^S runs through Bend 1/);
    }
    const off=flex();off.stackup.bends=[];S.touch(off);assert.equal(L.bendNote(off,none,undefined,[track("t",[[20,2],[40,18]],"Top")]),"","no bends, nothing to say");
  }
  // Fanout: no via in flex, with the reason for each pad; a part across the edge fans out on its rigid side.
  {
    const pads=[];for(let i=0;i<8;i++)for(const [n,x] of [[i+1,-2.5],[i+9,2.5]])pads.push({number:String(n),x,y:i-3.5,w:1,h:.5,shape:"rect",layer:"Top"});
    const lib=new Map([["ic",{id:"ic",name:"IC",footprint:{name:"SO",pads}}]]),pinNets=Object.fromEntries(pads.map(p=>[p.number,"N"+p.number]));
    const ic=(id,x)=>({id,kind:"part",ref:id,def:"ic",x,y:6,angle:0,layer:"Top",pinNets});
    for(const plan of ["plan","planV2"]) {
      const inside=WaffleFanout[plan](notch(ic("U1",30),ic("U2",52)),lib,{components:["U1"]});
      assert.equal(inside.add.length,0,plan);assert.deepEqual([...new Set(inside.report.skipped.map(s=>s.reason))],["The Flex Via Keepout rule allows no vias in flex region Flex."]);
      const d=notch(ic("U1",19),ic("U2",52)),across=WaffleFanout[plan](d,lib,{components:["U1"]});
      assert.ok(across.report.fanned>=8,plan);legal(d,across,plan,lib);
    }
  }
  // Length tuning along the notch, and via fences across it.
  {
    const t=track("t",[[21,12.1],[39,12.1]]),d=notch(t),clearanceFn=WaffleLength.clearanceFor(d,none,{net:"S",layer:"Inner 1",clearance:.2,gap:.3,skip:new Map([["t",new Set([0])]])});
    for(const side of [1,-1]) {
      const r=WaffleLength.tune({a:t.points[0],b:t.points[1],width:.2,length:18},{extra:4,style:"accordion",side,amplitude:1.5,maxAmplitude:3,gap:.3,clearanceFn});
      assert.deepEqual(ids({...d,items:[{...t,points:r.points||t.points}]},limited),[],"tuning on side "+side);
    }
    const rf=notch(track("rf",[[5,6],[55,6]],"Top","RF")),p=WaffleViaFence.plan(rf,none,{kind:"path",source:{net:"RF"},params:{net:"GND"}});
    assert.ok(p.add.length>20&&p.stats.reasons.flex>0);legal(rf,p,"via fence");
  }
}
// Board planning tints a region by the kind of its stack, in any order of the stacks.
{
  const tints=d=>{
    const fills=[],ctx=new Proxy({},{get:(o,k)=>k==="fill"?()=>fills.push(o.fillStyle):k==="measureText"?t=>({width:6*t.length}):o[k]??(()=>{}),set:(o,k,v)=>(o[k]=v,true)});
    RF.drawPlanning(ctx,d,{scale:10,worldToScreen:p=>p},new Map());return fills.slice(0,RF.regionsResolved(d,new Map()).regions.length);
  };
  const mixed=board(),all=board(),points=x=>[[x,0],[x+30,0],[x+30,20],[x,20]];
  mixed.stackup.regions=[{id:"a",name:"A",stack:"main",points:points(0)},{id:"b",name:"B",stack:"flex",points:points(30)}];S.touch(mixed);
  all.stackup.main={flex:true};all.stackup.regions=[{id:"a",name:"A",stack:"main",points:points(0)},{id:"b",name:"B",stack:"main",points:points(30)}];S.touch(all);
  const [rigid,flex]=tints(mixed);assert.notEqual(rigid,flex);assert.deepEqual(tints(all),[flex,flex],"a flex main stack has a flex tint");
}
// A saved stack this version cannot read: the reason is told, nothing about it can be edited and it stays as saved.
{
  require(require("../support/app-source-paths.cjs").appFile("step-export.js"));
  const faults={
    "newer version":[st=>{st.version=2;},/newer version of Waffle/],
    "newer layer type in a substack":[st=>{st.substacks[0].layers.push({type:"Shield film",name:"EMI",thickness:.02});},/newer version of Waffle/],
    "substack on a copper layer the main stack lost":[st=>{st.substacks[0].layers.find(l=>l.key==="Bottom").key="Inner 5";},/can't be read: Flex: copper layer .* must share/],
    "substack layer without a thickness":[st=>{st.substacks[0].layers[0].thickness=0;},/can't be read: Flex: layer 1 needs a thickness/]
  };
  for(const [name,[fault,why]] of Object.entries(faults)) {
    const doc=board();RF.splitRegion(doc,{a:[20,0],b:[20,20]});RF.splitRegion(doc,{a:[40,0],b:[40,20]});
    RF.assignStack(doc,RF.regionAt(doc,[30,10]).id,"flex");
    const bend=RF.addBend(doc,{a:[30,0],b:[30,20],radius:3}).id,stiff=RF.addStiffener(doc,{side:"Top",points:[[0,0],[9,0],[9,9]],thickness:.2}).id;
    assert.equal(S.unreadable(doc),"");
    fault(doc.stackup);S.touch(doc);
    const saved=JSON.stringify(doc.stackup),[a,b]=RF.regions(doc).map(g=>g.id);
    assert.match(S.unreadable(doc),why,name);assert.equal(S.stored(doc),null);
    for(const edit of [()=>RF.splitRegion(doc,{a:[10,0],b:[10,20]}),()=>RF.setRegions(doc,RF.regions(doc)),()=>RF.assignStack(doc,a,"main"),()=>RF.fixRegion(doc,b,true),
      ()=>RF.addBend(doc,{a:[33,0],b:[33,20],radius:3}),()=>RF.editBend(doc,bend,{angle:45}),()=>RF.removeBend(doc,bend),
      ()=>RF.addStiffener(doc,{side:"Top",points:[[0,0],[9,0],[9,9]],thickness:.2}),()=>RF.editStiffener(doc,stiff,{thickness:.3}),()=>RF.removeStiffener(doc,stiff),()=>S.guard(doc)])
      assert.throws(edit,e=>e.quiet===true&&why.test(e.message),name+": "+edit);
    const plan=S.plan(doc,new Map(),S.preset(2).layers);assert.equal(plan.ok,false);assert.match(plan.problems[0],why);
    assert.equal(JSON.stringify(doc.stackup),saved,name+": the saved stack is unchanged");
    const p=A.project("x");p.documents=[doc];
    assert.ok(R.drc(doc,new Map(),R.create()).notes.some(n=>why.test(n)),name+": DRC says it");
    assert.ok(WaffleSTEP.model(p,doc,{}).notes.some(n=>why.test(n)),name+": the 3D model says it");
  }
  assert.equal(S.unreadable(A.sheet("pcb","x")),"");
}
// Regions, bends and stiffeners after the outline changes, against straight lines worked out here.
{
  let seed=7;const rnd=()=>{seed=(seed+0x6D2B79F5)|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;},r=(a,b)=>a+(b-a)*rnd(),cpu=()=>{const u=process.cpuUsage();return (u.user+u.system)/1000;};
  const plain=o=>{const d=A.sheet("pcb","F");d.outline=o;const st=S.preset(4);delete st.derived;st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S.flexLayers(["Top","Bottom"],st.layers.filter(S.isCopper))}];d.stackup=S.normalize(st);return d;};
  // A board with slots from both long edges, their mouths beside split lines x = at + tilt*y, which so run through slot corners.
  const slotted=(W,H,lines,chance)=>{
    const top=[],bottom=[];
    for(const {at,tilt} of lines)for(const [edge,y] of [[top,0],[bottom,H]])if(rnd()<chance){const w=r(1,3),h=r(2,H*.35),x=at+tilt*y-(rnd()<.5?w:0)+r(-.2,.2);edge.push(y?[[x+w,H],[x+w,H-h],[x,H-h],[x,H]]:[[x,0],[x,h],[x+w,h],[x+w,0]]);}
    return [[0,0],...top.flat(),[W,0],[W,H],...bottom.reverse().flat(),[0,H]];
  };
  // Every point keeps its substack, also beside a sliver that a split line cut off at a slot's corner.
  let boards=0,slivers=0;
  for(let n=0;n<1500;n++) {
    const W=r(60,110),H=r(16,40),lines=[1,2,3].slice(0,1+Math.floor(r(0,3))).map((k,i,all)=>({at:W*(k+r(-.2,.2))/(all.length+1),tilt:r(-.12,.12)})),d=plain(slotted(W,H,lines,.8));
    for(const l of lines)RF.splitRegion(d,{a:[l.at-l.tilt,-1],b:[l.at+l.tilt*(H+1),H+1]});
    for(const g of RF.regions(d))if(rnd()<.5)RF.assignStack(d,g.id,"flex");
    const before=RF.regionsResolved(d);assert.ok(before.coverage.ok,"split board "+n);const wide=before.regions.filter(g=>g.area>9);
    if(wide.length<=lines.length)continue;
    boards++;if(wide.length<before.regions.length)slivers++;
    const e=structuredClone(d);e.outline=slotted(W+r(-3,12),H+r(-2,8),lines,.2);
    const after=RF.regionsResolved(e);assert.ok(after.coverage.ok,"board "+n);
    for(let i=0;i<40;i++){const p=[r(0,W),r(0,H)],g=wide.find(x=>RF.geometry.inside(p,x.points)),h=after.regionAt(p);if(g&&h)assert.equal(h.stack,g.stack,"board "+n+" at "+p);}
  }
  assert.ok(boards>1000&&slivers>500,boards+" boards, "+slivers+" with slivers");
  // A bend line drawn from edge to edge still reaches both edges, on an all-flex board and on one with regions.
  for(let n=0;n<200;n++) {
    const quad=()=>[[0,r(-4,4)],[80,r(-4,4)],[80,r(16,30)],[0,r(16,30)]],on=(o,x)=>[[x,o[0][1]+(o[1][1]-o[0][1])*x/80],[x,o[3][1]+(o[2][1]-o[3][1])*x/80]],x=r(30,75),d=plain(quad());
    if(n%2)RF.splitRegion(d,{a:[25,-9],b:[25,40]});
    const [a,b]=on(d.outline,x),id=RF.addBend(d,{a,b,radius:2}).id;
    for(let k=0;k<2;k++) {
      d.outline=quad();
      const bend=RF.regionsResolved(d).bends[0],want=on(d.outline,x);
      [bend.a,bend.b].forEach((p,i)=>assert.ok(Math.hypot(p[0]-want[i][0],p[1]-want[i][1])<2e-3,"bend "+n+": "+p+" for "+want[i]));
      RF.editBend(d,id,{angle:45+k});
    }
  }
  // One stored region is the whole board, whatever the new outline measures.
  for(const o of [[[100,0],[140,0],[140,20],[100,20]],[[0,0],[20,0],[20,40],[0,40]]]) {
    const d=plain([[0,0],[40,0],[40,20],[0,20]]);RF.assignStack(d,"board","flex");d.outline=o;
    assert.deepEqual(RF.regionsResolved(d).regions.map(g=>[g.stack,g.points]),[["flex",o]]);
  }
  // Outlines of thousands of points: the areas on each side of the split lines, and no time to speak of.
  {
    const wavy=(n,k)=>Array.from({length:n},(_,i)=>{const t=i/n*2*Math.PI,q=1+.05*Math.sin(40*t);return [50+(50+k)*q*Math.cos(t),20+(20+k)*q*Math.sin(t)];}),d=plain(wavy(4000,0)),start=cpu();
    for(const x of [20,40,60,80])assert.ok(RF.splitRegion(d,{a:[x,-9],b:[x,60]}).ok);
    RF.assignStack(d,RF.regionAt(d,[50,20]).id,"flex");d.outline=wavy(4000,3);
    const R=RF.regionsResolved(d),took=cpu()-start;
    assert.ok(R.coverage.ok);assert.equal(R.regions.length,5);
    for(let i=0;i<400;i++){const p=[r(0,100),r(0,40)],g=R.regionAt(p);if(g)assert.equal(g.stack,p[0]>40&&p[0]<60?"flex":"main");}
    assert.ok(took<2500,"4000 points: "+took.toFixed(0)+" ms");
    const m=RF.mergeRegions(d,R.regions.slice(0,2).map(g=>g.id));assert.ok(m.ok||/share an edge/.test(m.problem));
  }
}
// Every edit of the stack keeps the bends, stiffeners and regions this version cannot read, each as it was saved and in its
// place, and the substack a region or an impedance profile names although the board does not have it.
{
  const defs=new Map(),box=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]],copy=v=>JSON.parse(JSON.stringify(v));
  const doc=board();RF.splitRegion(doc,{a:[20,0],b:[20,20]});
  const [left,right]=doc.stackup.regions.map(g=>g.id),round={id:"round",name:"Round",stack:"flex",circle:{c:[5,5],r:3}};
  const odd={bends:{id:"curve",name:"Curved",path:[[40,0],[41,10],[40,20]],angle:45},stiffeners:{id:"both",name:"Both sides",side:"Both",points:box(1,1,5,5)},regions:round};
  Object.assign(doc.stackup,{bends:[{id:"b1",a:[30,0],b:[30,20]},odd.bends],stiffeners:[odd.stiffeners,{id:"s1",side:"Top",thickness:.2,points:box(2,2,5,5)}],
    impedanceProfiles:[{id:"z",name:"Z",target:50,stack:"lost",layers:{}}]});
  doc.stackup.regions.push(round);doc.stackup.regions.find(g=>g.id===right).stack="lost";
  const manager=(d,change=()=>{},extras)=>{const layers=S.get(d,defs).layers.map(l=>({...l,...(S.isCopper(l)&&{source:l.key})}));change(layers);
    const plan=S.plan(d,defs,layers,{extras});assert.ok(plan.ok,plan.problems[0]);S.apply(d,defs,plan);};
  const edits={thickness:d=>manager(d,l=>{l.find(x=>x.type==="Dielectric").thickness=.8;}),"the manager's own rows":d=>manager(d,undefined,S.get(d,defs)),
    split:d=>assert.ok(RF.splitRegion(d,{a:[10,0],b:[10,20]},{defs}).ok),assign:d=>RF.assignStack(d,left,"flex",defs),bend:d=>RF.addBend(d,{a:[50,0],b:[50,20]},defs),
    "remove the last bend and stiffener":d=>{RF.removeBend(d,"b1");RF.removeStiffener(d,"s1");manager(d);},"drill pairs":d=>WaffleViaStack.hdi.applyPairs(d,defs)};
  for(const [name,edit] of Object.entries(edits)){
    const d=copy(doc);edit(d);
    for(const [key,row] of Object.entries(odd))assert.deepEqual(d.stackup[key].filter(r=>r.id===row.id),[row],name+" keeps the "+key+" row");
    assert.equal(d.stackup.bends.length>1&&d.stackup.bends[1].id!=="curve",false,name+" keeps its place");
    assert.equal(d.stackup.regions.find(g=>g.id===right).stack,"lost",name+" keeps the region's substack");
    assert.equal(d.stackup.impedanceProfiles[0].stack,"lost",name+" keeps the profile's substack");
    const twice=copy(d);manager(twice);assert.deepEqual(copy(twice.stackup),copy({...d.stackup,...S.keepSaved(S.stored(d),d.stackup)}),name+": a second save changes nothing");
  }
  // A region given a substack, and one whose substack the edit takes away, are on what the edit says.
  const d=copy(doc);RF.assignStack(d,right,"flex",defs);manager(d);assert.equal(d.stackup.regions.find(g=>g.id===right).stack,"flex");
  manager(d,undefined,{...S.get(d,defs),substacks:[]});assert.equal(d.stackup.regions.find(g=>g.id===right).stack,"main");
}
// Stored rows: ids stay apart, one region stays flat, what a newer version wrote is kept, and a row without a shape stays where it is.
{
  const defs=new Map(),line=x=>({a:[x,0],b:[x,20]}),box=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
  const doc=board();RF.splitRegion(doc,{a:[20,0],b:[20,20]});RF.splitRegion(doc,{a:[40,0],b:[40,20]});
  const flexId=RF.regionAt(doc,[30,10]).id;RF.assignStack(doc,flexId,"flex");
  const st=doc.stackup;
  st.bends=[null,{id:"b",name:"One",...line(28),radius:3,angle:30,shade:"red"},{id:"b",name:"Two",...line(32),radius:3},{name:"Bad",a:[1,1],b:[1,1]},{name:"Three",...line(34),radius:3},{id:"b-2",name:"Four",...line(36),radius:3}];
  st.stiffeners=[{id:"s",name:"S1",side:"Top",points:box(2,2,5,5),thickness:.2,glue:{kind:"PSA"}},{id:"s",name:"S2",side:"Top",points:box(10,2,5,5),thickness:.2}];
  st.regions=st.regions.map((g,i)=>({...g,fixed:true,mark:i}));st.main={name:"Rigid",flex:false,tone:1};st.substacks[0].tone=2;S.touch(doc);
  const rows=()=>RF.regionsResolved(doc,defs).bends,at=name=>rows().find(b=>b.name===name);
  assert.equal(at("One").id,"b");assert.equal(at("Four").id,"b-2");assert.equal(new Set(rows().map(b=>b.id)).size,4);
  assert.equal(new Set(RF.regionsResolved(doc,defs).stiffeners.map(s=>s.id)).size,2);
  assert.equal(S.stored(doc).regions.filter(g=>g.fixed).length,1);
  assert.ok(R.drc(doc,defs,R.create()).notes.includes("Saved without a usable shape and not checked: 1 bend line."));
  const two=at("Two").id;RF.editBend(doc,two,{angle:45});
  assert.deepEqual([at("One").angle,at("Two").angle],[30,45]);
  RF.removeBend(doc,at("Two").id);assert.deepEqual(rows().map(b=>b.name),["One","Three","Four"]);
  assert.equal(doc.stackup.bends.find(b=>b?.name==="Bad").name,"Bad","a row without a shape stays in the file");
  RF.editBend(doc,"b",{radius:4});RF.editStiffener(doc,"s",{thickness:.3});RF.splitRegion(doc,{a:[10,0],b:[10,20]});
  const now=S.stored(doc);
  assert.equal(now.bends[0].shade,"red");assert.deepEqual(now.stiffeners[0].glue,{kind:"PSA"});assert.ok(now.regions.every(g=>g.mark!=null));
  assert.equal(now.main.tone,1);assert.equal(now.substacks[0].tone,2);
  const plan=S.plan(doc,defs,now.layers.map(l=>({...l,source:l.key})));assert.ok(plan.ok);assert.equal(plan.stackup.bends[0].shade,"red");assert.equal(plan.stackup.main.tone,1);
  // The region that stays flat is a rigid one while there is one.
  const rigid=RF.regionAt(doc,[50,10],defs).id,fixed=()=>RF.regionsResolved(doc,defs).regions.filter(g=>g.fixed).map(g=>g.id);
  RF.fixRegion(doc,rigid,true,defs);assert.deepEqual(fixed(),[rigid]);
  RF.assignStack(doc,rigid,"flex");assert.deepEqual(fixed(),[]);RF.assignStack(doc,rigid,"main");assert.deepEqual(fixed(),[rigid]);
  // What does not belong on the board is refused and leaves the stack as it was.
  const saved=JSON.stringify(doc.stackup),stiff=points=>()=>RF.addStiffener(doc,{side:"Top",points,thickness:.2});
  for(const [edit,why] of [[stiff(box(200,0,9,9)),/off the board/],[stiff([[0,0],[9,9],[9,0],[0,12]]),/crosses itself/],[()=>RF.editStiffener(doc,"s",{points:box(200,0,9,9)}),/off the board/],
    [()=>RF.addBend(doc,{a:[90,0],b:[90,20],radius:3}),/off the board/],[()=>RF.editBend(doc,"b",{a:[70,0],b:[70,20]}),/off the board/]])
    assert.throws(edit,e=>e.quiet===true&&why.test(e.message));
  assert.equal(JSON.stringify(doc.stackup),saved);
  RF.addStiffener(doc,{side:"Top",points:doc.outline.map(p=>[...p]),thickness:.2});RF.addStiffener(doc,{side:"Top",points:box(-3,-3,99,40),thickness:.2});
  // The outline moved from under a stiffener and a bend: both are named, and can still be changed.
  doc.stackup.stiffeners.push({id:"far",name:"Far",side:"Top",points:box(200,0,9,9),thickness:.2});S.touch(doc);
  assert.ok(R.drc(doc,defs,R.create()).notes.includes("Stiffener Far: it lies off the board."));
  assert.equal(RF.editStiffener(doc,"far",{thickness:.4}).thickness,.4);
}
// A new bend takes the ratio of the board's own Bend Radius rule.
{
  const doc=board();RF.assignStack(doc,"board","flex");
  const p=A.project("x");p.documents=[doc];p.rules=R.create();
  const thick=RF.regionsResolved(doc).regions[0].thickness,rule=p.rules.list.find(r=>r.type==="bendRadius");
  Object.assign(rule,{static2:25});
  assert.ok(Math.abs(RF.addBend(doc,{a:[30,0],b:[30,20]},undefined,p).radius-Math.max(1,Math.ceil(thick*250-1e-6)/10))<1e-9);
  assert.match(RF.fabNotes(doc,undefined,undefined,p).join("\n"),/\(minimum [\d.]+ mm = 25x/);
}
{ // The area the regions are held against leaves out the cutouts the board has now, after Undo too (the outline's own list stays).
  const S=WaffleBoardShape,ring=(a,b,c,d)=>S.fromPolygon([[a,b],[c,b],[c,d],[a,d]]).contour,doc={id:"cut",kind:"pcb",name:"Cut",items:[],outline:[]};
  const area=()=>RF.regionsResolved(doc).coverage.outlineArea,plain=S.apply(doc,{contour:ring(0,0,60,40),cutouts:[]},"test"),outline=doc.outline;
  assert.equal(area(),2400);
  S.apply(doc,{contour:plain.contour,cutouts:[ring(20,10,30,20)]},"test");doc.outline=outline;assert.equal(area(),2300);
  doc.boardShape=plain;assert.equal(area(),2400);
}
console.log("PASS rigid-flex: substacks, regions, bends, z-ranges, DRC (layers, vias, bend zones, crossings, IPC-2223 radius, hatching, stiffeners), fab layers, impedance profiles in rules, key remapping, routers.");
