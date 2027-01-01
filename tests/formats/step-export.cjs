"use strict";
// STEP export and 3D mesh: syntax and reference check of the written file,
// closed-shell topology (each edge used twice in opposite directions,
// Euler-Poincaré genus = hole count), face orientation, vertices on curves,
// Y flip, assembly tree, embedded model merge, triangulation and mesh
// watertightness, plus timings for a synthetic 500-part, 10k-hole board.
const assert=require("node:assert/strict");
const {checkStepShell}=require("../support/step-shell.cjs");
for(const m of ["model","parts","pcb-appearance","pcb-pours","stackup","board-shape","rigid-flex","zip","polygon-pour","fab-outputs","step-export","collision-3d","jobs","step-jobs","sexpr","import-formats","import-eagle"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const A=Waffle,S=WaffleSTEP;
const now=()=>globalThis.performance?.now?performance.now():Date.now();
const log=(...a)=>(globalThis.console?.log||globalThis.print||(()=>{}))(...a);
let seed=4242;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;

// ---- STEP checker ------------------------------------------------------------
const byType=(E,t)=>[...E.values()].filter(e=>e.type===t);

// ---- Triangulation -------------------------------------------------------------
{
  const area=(X,tri)=>{let s=0,neg=0;for(let i=0;i<tri.length;i+=3){const a=tri[i],b=tri[i+1],c=tri[i+2];const v=((X[2*b]-X[2*a])*(X[2*c+1]-X[2*a+1])-(X[2*b+1]-X[2*a+1])*(X[2*c]-X[2*a]))/2;s+=v;if(v<-1e-12)neg++;}return {s,neg};};
  const ring=(pts)=>pts.flat();
  const ringArea=r=>{let s=0;for(let i=0;i<r.length;i+=2){const j=(i+2)%r.length;s+=r[i]*r[j+1]-r[j]*r[i+1];}return s/2;};
  for(let trial=0;trial<60;trial++){
    const W=20+rnd()*30,H=10+rnd()*30;
    // outer: rectangle with a notch, axis aligned (many equal y values)
    const outer=ring([[0,0],[W,0],[W,H],[W*0.6,H],[W*0.6,H*0.7],[W*0.4,H*0.7],[W*0.4,H],[0,H]]);
    const rings=[outer],holes=[];
    for(let k=0;k<40;k++){
      const r=0.3+rnd()*1.5,x=r+0.2+rnd()*(W-2*r-0.4),y=r+0.2+rnd()*(H*0.7-2*r-0.4);
      if(holes.some(h=>Math.hypot(h[0]-x,h[1]-y)<h[2]+r+0.1))continue;holes.push([x,y,r]);
      const n=trial%3===0?4:3+Math.floor(rnd()*14),pts=[];
      for(let i=0;i<n;i++){const a=-2*Math.PI*i/n+(trial%2?0:Math.PI/4);pts.push([x+r*Math.cos(a),y+r*Math.sin(a)]);}
      rings.push(ring(pts));
    }
    const X=rings.flat(),tri=S.triangulate(rings),{s,neg}=area(X,tri);
    const want=rings.reduce((a,r)=>a+ringArea(r),0),N=X.length/2;
    assert.equal(neg,0,"clockwise triangle in trial "+trial);
    assert.ok(Math.abs(s-want)<1e-6*Math.max(1,want),"trial "+trial+": area "+s+" != "+want);
    assert.equal(tri.length/3,N+2*(rings.length-1)-2,"triangle count");
  }
  // Rings that meet: at a corner, with a corner on an edge, along an edge, and an outline that comes back to a point.
  {
    const square=[[0,0],[10,0],[10,10],[0,10]];
    const cases={
      "a hole on an outline corner":[square,[[0,0],[2,5],[5,5],[5,2]]],
      "two holes that share a corner":[square,[[2,2],[2,5],[5,5],[5,2]],[[5,5],[5,8],[8,8],[8,5]]],
      "a hole corner on an outline edge":[square,[[5,0],[3,3],[7,3]]],
      "two holes that share an edge":[square,[[2,2],[2,5],[5,5],[5,2]],[[5,2],[5,5],[8,5],[8,2]]],
      "an outline that touches itself":[[[0,0],[5,5],[10,0],[10,10],[5,5],[0,10]]]
    };
    for(const [name,rings] of Object.entries(cases))for(let d=0;d<360;d+=3){
      const c=Math.cos(d*Math.PI/180),s=Math.sin(d*Math.PI/180);
      const turned=rings.map(r=>r.flatMap(([x,y])=>[x*c-y*s,x*s+y*c])).map((r,i)=>(ringArea(r)>0)===(i===0)?r:r.reduceRight((o,v,k)=>k%2?o:[...o,v,r[k+1]],[]));
      const {s:got,neg}=area(turned.flat(),S.triangulate(turned,true)),want=turned.reduce((a,r)=>a+ringArea(r),0);
      assert.ok(Math.abs(got-want)<1e-4&&neg===0,name+" at "+d+" degrees: "+got+" != "+want);
    }
  }
}

// ---- Sample board --------------------------------------------------------------
const project=WaffleParts.example(),pcb=project.documents.find(d=>d.kind==="pcb");
{
  const first={...pcb,id:"first",name:pcb.id};
  const multiple={...project,documents:[first,pcb]};
  assert.equal(S.model(multiple).name,first.name);
  assert.equal(S.model(multiple,pcb.id).name,pcb.name);
  assert.equal(S.model(multiple,pcb.name.toUpperCase()).name,pcb.name);
  assert.throws(()=>S.model(multiple,"missing"),/Choose a PCB/);
}

// Overlapping explicit holes, a pinched boundary, and line-cut islands in
// surface artwork must keep the same filled area in the mesh and STEP.
{
  const p=WaffleParts.example(), d=p.documents.find(d=>d.kind==="pcb"), B=WaffleBoardShape;
  const loop=points=>points.map((a,i)=>B.line(a,points[(i+1)%points.length]));
  function shape(id, layer, points, holes) {
    return {id, kind:"graphic", layer, points, fill:true, closed:true, regionShape:{
      version:1, contour:loop(points), cutouts:holes.map(loop), sig:B.signature(points)
    }};
  }
  d.items=[
    shape("overlap", "Silk", [[0,0],[10,0],[10,8],[7,8],[7,5],[4,5],[4,8],[0,8]],
      [[[1,1],[4,1],[4,3],[1,3]], [[3,2],[5,2],[5,4],[3,4]]]),
    shape("touch", "Bottom silk", [[0,0],[8,0],[8,8],[0,8]],
      [[[0,0],[2,1],[1,2]]]),
    shape("bridge", "Top", [[0,0],[2,0],[2,2],[4,2],[6,2],[6,4],[4,4],[4,2],[2,2],[0,2]], []),
    shape("curve", "Bottom", [[10,0],[18,0],[18,8],[10,8]], []),
  ];
  d.items.at(-1).regionShape.cutouts=[B.circle(2,[14,4]).contour];
  const model=S.model(p,d,{copper:true,silk:true,components:false,holes:false});
  assert.deepEqual(model.layerWarnings,[]);
  assert.ok(model.layers.find(l=>l.name==="Bottom copper").prisms[0].loops[1].every(s=>s.c),"curved holes keep analytic STEP edges");
  const meshed=S.mesh(model);
  assert.deepEqual(meshed.layerWarnings,[]);
  function cap(name, area, covered, empty) {
    const mesh=meshed.parts.find(m=>m.name===name);
    const {positions:P,normals:N,indices:I}=mesh, faces=[];
    const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    for(let i=0;i<I.length;i+=3) if(N[I[i]*3+2]===1)
      faces.push([I[i],I[i+1],I[i+2]].map(k=>[P[k*3],P[k*3+1]]));
    const coveredAt=([x,y])=>faces.some(([a,b,c])=>cross(a,b,[x,-y])>=0&&cross(b,c,[x,-y])>=0&&cross(c,a,[x,-y])>=0);
    assert.ok(Math.abs(faces.reduce((sum,f)=>sum+cross(...f)/2,0)-area)<1e-5,name+" preserves filled area");
    assert.ok(covered.every(coveredAt),name+" keeps ink");
    assert.ok(empty.every(q=>!coveredAt(q)),name+" keeps voids");
  }
  cap("Top silkscreen",62,[[1,5],[8,6]],[[5,6],[1.5,1.5],[3.5,2.5],[4.5,3.5]]);
  cap("Bottom silkscreen",62.5,[[4,4]],[[1,1]]);
  cap("Top copper",8,[[1,1],[5,3]],[[3,2.1]]);
  const step=S.step(model,{deterministic:true}), parsed=checkStepShell(S.parse(step));
  assert.ok(parsed.genera.includes(1),"the merged void remains a hole in the STEP solid");
  assert.equal(parsed.solids,1+model.layers.reduce((n,l)=>n+l.prisms.length,0));

  // The mesh API is strict for export. The viewer can retain good shapes
  // around a bad cap in one film and keep the other films with a diagnostic.
  const badRing=[[10,0],[14,4],[10,4],[14,0]];
  const invalid={z0:0,z1:1,loops:[badRing.map((a,i)=>({a,b:badRing[(i+1)%badRing.length]}))]};
  const [copper,...silk]=model.layers;
  const sketch={...model,layers:[{...copper,prisms:[copper.prisms[0],invalid,...copper.prisms.slice(1)]},...silk]};
  assert.throws(()=>S.mesh(sketch),/Top copper\. Shape 2.*do not cover/);
  const partial=S.mesh(sketch,{skipInvalidLayerPrisms:true});
  // The crescent a hole leaves of a land's end is thinner than the chords' error. It is drawn with shorter chords.
  const crescent={a:[-.03328492,.1447459],b:[.03328492,.1447459]},thin={...sketch,layers:[{name:"Top copper",kind:"copper",side:"Top",prisms:[{z0:0,z1:.035,loops:[[{...crescent,c:[0,0],r:.1485237031,ccw:false},{a:crescent.b,b:crescent.a,c:[0,.0762],r:.0762,ccw:true}]]}]}]};
  for(const flatLayerCaps of [true,false]){const m=S.mesh(thin,{tolerance:.02,flatLayerCaps,skipInvalidLayerPrisms:true});assert.deepEqual([m.layerWarnings,m.parts.filter(p=>p.name==="Top copper").length],[[],1]);}
  assert.deepEqual(partial.parts,meshed.parts);
  assert.equal(partial.layerWarnings.length,1);
  assert.match(partial.layerWarnings[0],/Top copper\. Shape 2.*do not cover/);
}

{
  const m=S.model(project,pcb,{});
  const vias=pcb.items.filter(i=>(i.kind==="via"||i.kind==="pad")&&i.drill>0).length;
  const padHoles=pcb.items.filter(i=>i.kind==="part").reduce((s,i)=>s+(project.library.find(d=>d.id===i.def)?.footprint?.pads||[]).filter(p=>p.drill>0).length,0);
  assert.equal(m.board.holes.length,vias+padHoles,"every through hole is drilled");
  assert.equal(m.parts.length,pcb.items.filter(i=>i.kind==="part").length);
  const stack=WaffleStackup.get(pcb,new Map(project.library.map(d=>[d.id,d]))).layers;
  const dielectric=stack.map((row,i)=>row.type==="Dielectric"?i:-1).filter(i=>i!==-1);
  const substrate=stack.slice(dielectric[0],dielectric.at(-1)+1).reduce((t,row)=>t+row.thickness,0);
  assert.ok(Math.abs(m.board.thickness-substrate)<1e-9);
  const r=m.parts.find(p=>/^R/.test(p.ref));assert.equal(r.height,0.45,"0603 default height");
  const t0=now(),text=S.export(project,pcb,{deterministic:true}),ms=now()-t0;
  const {E,solids}=checkStepShell(S.parse(text),{genus:m.board.holes.length});
  assert.equal(solids,1+m.parts.length);
  assert.equal(text,S.export(project,pcb,{deterministic:true}),"deterministic output");
  assert.match(text,/FILE_NAME\('Sensor board\.step','2000-01-01T00:00:00'/);
  assert.match(text,/SI_UNIT\(\.MILLI\.,\.METRE\.\)/);
  // Products: assembly, board and one per designator, linked by NAUOs.
  const names=byType(E,"PRODUCT").map(p=>p.args[0].str);
  for(const p of m.parts)assert.ok(names.includes(p.ref),"product "+p.ref);
  assert.equal(byType(E,"NEXT_ASSEMBLY_USAGE_OCCURRENCE").length,1+m.parts.length);
  assert.equal(byType(E,"CONTEXT_DEPENDENT_SHAPE_REPRESENTATION").length,1+m.parts.length);
  // Y flip: the outline spans model y 0..22 (Y down), so STEP y spans -22..0 on the board.
  const board=byType(E,"MANIFOLD_SOLID_BREP").find(s=>/PCB/.test(s.args[0].str)||true);
  const ys=byType(E,"CARTESIAN_POINT").map(p=>p.args[1]).filter(p=>p.length===3&&Math.abs(p[2]-m.board.thickness)<1e-9).map(p=>p[1]);
  assert.ok(Math.abs(Math.min(...ys)+22)<1e-6&&Math.abs(Math.max(...ys))<1e-6,"board is Y-flipped, not mirrored");
  // Colour: the default board green is present.
  assert.ok(byType(E,"COLOUR_RGB").some(c=>Math.abs(c.args[1]-0.05)<1e-6&&Math.abs(c.args[2]-0.33)<1e-6));
  log("sample board: "+text.length+" bytes, "+E.size+" entities, "+ms.toFixed(1)+" ms");
  // Board colour option and no components
  const t2=S.export(project,pcb,{deterministic:true,components:false,boardColor:"#ff0000"});
  const c2=checkStepShell(S.parse(t2));assert.equal(c2.solids,1);assert.ok(byType(c2.E,"COLOUR_RGB").some(c=>c.args[1]===1&&c.args[2]===0));
  // The solder mask colour of the layer stack is the board's, in STEP and glTF; one asked for goes before it.
  const black=structuredClone(project),bpcb=black.documents.find(d=>d.id===pcb.id);
  bpcb.stackup=WaffleStackup.preset(2);for(const l of bpcb.stackup.layers)if(l.type==="Solder Mask")l.color="#ff0033";
  const glbBoard=o=>{const g=S.build(black,bpcb.id,{format:"glb",components:false,...o}).data,j=JSON.parse(new TextDecoder().decode(g.slice(20,20+new DataView(g.buffer,g.byteOffset).getUint32(12,true))));return j.materials.find(m=>m.name==="board").pbrMetallicRoughness.baseColorFactor.map(v=>Math.round(v*255));};
  assert.deepEqual(glbBoard(),[255,0,51,255]);assert.deepEqual(glbBoard({boardColor:"#0000ff"}),[0,0,255,255]);
  assert.ok(byType(checkStepShell(S.parse(S.export(black,bpcb,{deterministic:true,components:false}))).E,"COLOUR_RGB").some(c=>c.args[1]===1&&c.args[2]===0&&Math.abs(c.args[3]-.2)<1e-6));
  // Copper and silkscreen
  const t3=now(),m3=S.model(project,pcb,{copper:true,silk:true}),s3=S.step(m3,{deterministic:true}),ms3=now()-t3;
  assert.ok(m3.layers.some(l=>l.kind==="copper")&&m3.layers.some(l=>l.kind==="silk"));
  const c3=checkStepShell(S.parse(s3));
  assert.equal(c3.solids,1+m3.parts.length+m3.layers.reduce((s,l)=>s+l.prisms.length,0));
  log("sample board with copper and silk: "+s3.length+" bytes, "+ms3.toFixed(1)+" ms");
}

// ---- Exact board shape: arcs become circles and cylinders -----------------------
{
  const p=WaffleParts.example(),d=p.documents.find(x=>x.kind==="pcb");
  WaffleBoardShape.apply(d,{...WaffleBoardShape.rect({x:0,y:22,width:36,height:22,corners:{bl:{style:"radius",size:2},br:{style:"radius",size:2},tr:{style:"radius",size:2},tl:{style:"radius",size:2}}}),
    cutouts:[WaffleBoardShape.circle?WaffleBoardShape.circle(4,[18,4]).contour:[]].filter(c=>c.length)});
  const m=S.model(p,d,{components:false});
  assert.equal(m.board.exact,true);
  const text=S.export(p,d,{components:false,deterministic:true});
  const {E}=checkStepShell(S.parse(text),{genus:m.board.bodies[0].prism.loops.length-1}); // a drill meets the cutout
  const cyl=byType(E,"CYLINDRICAL_SURFACE");
  assert.ok(cyl.some(c=>Math.abs(c.args[2]-2)<1e-9),"rounded corners are cylinders");
  assert.ok(byType(E,"CIRCLE").length>=2*(4+m.board.holes.length));
}

// ---- Bottom-side parts, height parameters, a hole across the edge and one outside -------------
{
  const p=WaffleParts.example(),d=p.documents.find(x=>x.kind==="pcb"),part=d.items.find(i=>i.kind==="part"&&/^R/.test(i.ref));
  part.layer="Bottom";part.parameters={Height:"1.2mm"};part.angle=90;
  d.items.push({id:"vx",kind:"via",x:0.1,y:10,diameter:.8,drill:.4,layer:"Multi"});// crosses the left edge
  d.items.push({id:"vy",kind:"via",x:-5,y:5,diameter:.8,drill:.4,layer:"Multi"});// outside
  const m=S.model(p,d,{});
  const b=m.parts.find(q=>q.ref===part.ref);
  assert.equal(b.height,1.2);assert.equal(b.body.z0,-1.2);assert.equal(b.body.z1,0);
  assert.equal(b.placement.origin[2],-.035,"bottom part seats on the default 35 µm outer foil");
  assert.ok(Math.abs(b.placement.refDir[1]+1)<1e-12,"angle 90 on screen is -90 about +Z");
  assert.deepEqual(m.notes.filter(n=>/drill hole/.test(n)),["1 drill hole lies outside the board or in a cutout and was omitted."]);
  checkStepShell(S.parse(S.export(p,d,{deterministic:true})));
}

// ---- Holes that meet the edge, a cutout or each other, and holes of part of the depth ----------
// One solid with the volume of what the drills leave, whatever they meet. Expected values are plain geometry.
{
  const board=(...items)=>{const p=A.project("Drills",[]),d=p.documents.find(x=>x.kind==="pcb");d.outline=[[0,0],[20,0],[20,10],[0,10]];d.stackup=WaffleStackup.build(Array(4).fill("Signal"));
    items.forEach((v,i)=>d.items.push({id:"v"+i,kind:"via",diameter:v.drill+.3,layer:"Multi",...v}));return {p,d};};
  const volume=t=>WaffleSTEPImport.tessellate(t,{tolerance:1e-5}).parts.reduce((v,{positions:P,indices:I})=>{for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>3*I[i+k]);
    v+=(P[a]*(P[b+1]*P[c+2]-P[b+2]*P[c+1])-P[a+1]*(P[b]*P[c+2]-P[b+2]*P[c])+P[a+2]*(P[b]*P[c+1]-P[b+1]*P[c]))/6;}return v;},0);
  const names=E=>byType(E,"NEXT_ASSEMBLY_USAGE_OCCURRENCE").map(n=>n.args[1].str);
  function drills(label,items,removed,{shells=1,faces}={}){
    const {p,d}=board(...items),m=S.model(p,d,{}),text=S.step(m,{deterministic:true}),file=S.parse(text),E=file.entities,found=checkStepShell(file,{folded:true}),full=200*m.board.thickness;
    assert.deepEqual([found.solids,found.shells,names(E)],[1,shells,["PCB"]],label);
    near(full-volume(text),removed(m),2e-3,label);
    assert.deepEqual(m.notes,[],label);
    if(faces)assert.equal(byType(E,"ADVANCED_FACE").length,faces,label);
  }
  function near(a,b,e,label){assert.ok(Math.abs(a-b)<e,label+": "+a+" for "+b);}
  const disk=r=>Math.PI*r*r,lens=(r,d)=>2*r*r*Math.acos(d/2/r)-d/2*Math.sqrt(4*r*r-d*d),t=m=>m.board.thickness;
  drills("half holes on the edge",[{x:5,y:0,drill:1},{x:10,y:0,drill:1}],m=>disk(.5)*t(m),{faces:2+4+4});
  drills("a hole on a corner, its centre outside",[{x:20.1,y:10,drill:1}],m=>t(m)*(disk(.5)/4-.1*.5+.1**3/6),{faces:2+4+1});
  drills("two holes that overlap",[{x:5,y:5,drill:1},{x:5.6,y:5,drill:1}],m=>t(m)*(2*disk(.5)-lens(.5,.6)));
  drills("one hole twice, and one inside another",[{x:5,y:5,drill:1},{x:5,y:5,drill:1},{x:12,y:5,drill:2},{x:12.2,y:5,drill:.5}],m=>t(m)*(disk(.5)+disk(1)),{faces:2+4+4});
  // Depths: from either side, stacked with another width, buried (a void of its own shell), and drilled back.
  const {copper}=WaffleGeometryMaterial.datum(board().d,new Map()),[top,in1,in2,bottom]=copper.keys(),z=k=>copper.get(k);
  const deep=(m,a,b)=>Math.min(m.board.z1,z(a)[1])-Math.max(m.board.z0,z(b)[0]);
  drills("a blind hole",[{x:5,y:5,drill:.4,fromLayer:top,toLayer:in1},{x:9,y:5,drill:.6}],m=>disk(.2)*deep(m,top,in1)+disk(.3)*t(m),{faces:6+3+2});
  drills("blind holes from both sides on one axis",[{x:5,y:5,drill:.4,fromLayer:top,toLayer:in1},{x:5,y:5,drill:.6,fromLayer:in2,toLayer:bottom}],m=>disk(.2)*deep(m,top,in1)+disk(.3)*deep(m,in2,bottom));
  drills("a buried hole",[{x:5,y:5,drill:.4,fromLayer:in1,toLayer:in2},{x:9,y:5,drill:.6}],m=>disk(.2)*deep(m,in1,in2)+disk(.3)*t(m),{shells:2,faces:6+2+4});
  drills("a wide hole from the top on a narrow one through",[{x:5,y:5,drill:.4},{x:5,y:5,drill:.8,fromLayer:top,toLayer:in1}],m=>disk(.2)*t(m)+(disk(.4)-disk(.2))*deep(m,top,in1),{faces:6+4+1});
  // Two blind holes from opposite sides that overlap beside each other have no common wall: the board is cut there, in solids with names of their own.
  {
    const {p,d}=board({x:5,y:5,drill:.6,fromLayer:top,toLayer:in1},{x:5.3,y:5,drill:.6,fromLayer:in1,toLayer:bottom}),file=S.parse(S.export(p,d,{deterministic:true})),E=file.entities,{solids}=checkStepShell(file,{folded:true});
    assert.ok(solids>1);assert.equal(new Set(names(E)).size,solids);assert.equal(new Set(byType(E,"PRODUCT").map(x=>x.args[0].str)).size,solids+1);
  }
}

// ---- Embedded component model: merged with renumbered IDs ------------------------
{
  const donor=A.project("Model",[]),dd=donor.documents.find(x=>x.kind==="pcb");dd.outline=[[0,0],[2,0],[2,1],[0,1]];
  const stepText=S.export(donor,dd,{deterministic:true,boardColor:[0.1,0.1,0.1]});
  const p=WaffleParts.example(),d=p.documents.find(x=>x.kind==="pcb");
  const def=p.library.find(x=>x.id==="std-r");
  def.model3d={stepText,offset:[0,0,0.1],rotation:[0,0,90]};
  const m=S.model(p,d,{});
  const mp=m.parts.filter(q=>q.source==="model");assert.ok(mp.length>=2);
  const text=S.step(m,{deterministic:true});
  const {E}=checkStepShell(S.parse(text));
  const names=byType(E,"PRODUCT").map(x=>x.args[0].str);
  for(const q of mp)assert.ok(names.includes(q.ref));
  assert.ok(names.includes("Board layout PCB")&&names.includes("Board layout"),"model product tree is copied");
  // The donor tree is copied once even when several parts use it.
  assert.equal(names.filter(n=>n==="Board layout PCB").length,1);
  const ms=S.mesh(m);assert.ok(ms.parts.some(x=>x.boundsOnly));
}

// ---- What stands for each part, and why: one record for the notes and the report ----------------
async function partStates(){
  const model=(w,h)=>{const p=A.project("Model",[]),d=p.documents.find(x=>x.kind==="pcb");d.outline=[[0,0],[w,0],[w,h],[0,h]];return S.export(p,d,{deterministic:true});};
  const stepText=model(4,3),L=[[-3,-3],[3,-3],[3,-2.4],[-2.4,-2.4],[-2.4,3],[-3,3]],shapes=points=>[{kind:"path",closed:true,layer:"Mechanical 13",points}];
  const footprint=points=>({name:"F",pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect"}],shapes:shapes(points)});
  const def=(id,model3d)=>({id,name:id,prefix:"U",pins:[],footprint:{...footprint([[-2,-2],[2,-2],[2,2],[-2,2]]),...(model3d&&{model3d})}});
  const part=(ref,def,x,more)=>({id:"id"+ref,kind:"part",def,ref,x,y:10,angle:0,layer:"Top",pinNets:{},...more});
  const p=A.project("States",[def("real",{stepText}),def("hidden",{stepText,hidden:true}),def("scaled",{stepText,scale:[2,2,2]}),def("lost",{file:"soic8.step"}),def("none"),def("broken",{stepText:"ISO-10303-21;"}),
    {id:"bare",name:"bare",prefix:"U",pins:[],footprint:{name:"E",pads:[],shapes:[]}}]),d=p.documents.find(x=>x.kind==="pcb");
  d.outline=[[0,0],[200,0],[200,20],[0,20]];
  d.items.push(...["real","hidden","scaled","lost","none","broken","bare"].map((id,i)=>part("U"+(i+1),id,10+20*i)),part("U8","real",150,{mirror:true}),part("U9","lost",170));
  const states=m=>[...m.components.values()].map(c=>c.ref+" "+c.state).join(", "),notes=[
    "U4, U9: the 3D model soic8.step is not in the project. A body drawn from the footprint stands in for it.",
    "U6: the 3D model could not be read (The STEP text has no DATA section). A body drawn from the footprint stands in for it.",
    "U7: the part has no 3D model, and its footprint draws no body.",
    "U8: the part is mirrored, its 3D model is not."];
  const m=S.model(p,d,{});
  assert.equal(states(m),"U1 real, U2 missing, U3 real, U4 simplified, U5 simplified, U6 simplified, U7 missing, U8 approximated, U9 simplified");
  assert.deepEqual(m.notes,notes);
  assert.ok(!m.parts.some(q=>q.ref==="U2"),"a hidden model shows nothing, and no other body stands in for it");
  const off=S.model(p,d,{generated:false});
  assert.equal(states(off),"U1 real, U2 missing, U3 real, U4 missing, U5 missing, U6 missing, U7 missing, U8 approximated, U9 missing");
  assert.ok(off.notes.includes("U4, U9: the 3D model soic8.step is not in the project. The part is left out."),off.notes.join(" | "));
  // The mesh file has the surfaces of the models, whichever way it is made and however the model is held.
  const boxes=r=>{const json=JSON.parse(new TextDecoder().decode(r.data.subarray(20,20+new DataView(r.data.buffer,r.data.byteOffset).getUint32(12,true))));
    return json.nodes.filter(n=>n.name==="U1").map(n=>json.accessors[json.meshes[n.mesh].primitives[0].attributes.POSITION]).map(a=>a.max.map((v,k)=>+(v-a.min[k]).toFixed(3)).slice(0,2).join("x"));};
  for(const r of [S.build(p,d,{format:"glb"}),await WaffleSTEPJobs.build(p,d,{format:"glb"})]){assert.deepEqual(boxes(r),["4x3"]);assert.deepEqual(r.notes,notes);}
  // Surfaces that cannot be drawn: a box takes their place, and the file says so.
  const box=S.buildModel(S.model(p,d,{}),{format:"glb",modelMesh:()=>null});
  assert.deepEqual(box.notes.slice(notes.length),["U1, U3, U8: the surfaces of the 3D model could not be drawn. A box stands in for it."]);
  assert.deepEqual(boxes(box),["4x3"],"the box has the size of the model");
  // Bodies are shared by shape: a mirrored part and one with another footprint keep their own outline.
  {
    const q=A.project("Shapes",[{id:"l",name:"l",prefix:"U",pins:[],footprint:footprint(L),footprints:[{...footprint([[-4,-3],[4,-3],[4,3],[-4,3]]),name:"Wide"}]}]),e=q.documents.find(x=>x.kind==="pcb");
    e.outline=[[0,0],[80,0],[80,20],[0,20]];
    e.items.push(part("U1","l",10),part("U2","l",30,{mirror:true}),part("U3","l",50,{footprintName:"Wide"}),part("U4","l",70));
    const m=S.model(q,e,{}),ms=S.mesh(m).parts.filter(x=>x.kind==="component"),corners=P=>[...new Set(Array.from({length:P.length/3},(_,i)=>P[3*i].toFixed(3)+","+P[3*i+1].toFixed(3)))].sort();
    for(const [i,x] of ms.entries())assert.deepEqual(corners(x.positions),m.parts[i].body.loops[0].map(s=>s.a.map(v=>v.toFixed(3)).join()).sort(),x.ref);
    assert.equal(ms[0].positions,ms[3].positions,"one shape is meshed once");
  }
}

// A body outline drawn as loose lines and arcs is the body, not the pin 1 mark beside it or the courtyard. KiCad and EAGLE
// draw most packages so. Lines of two layers never join.
{
  const c=[[-1.95,-2.45],[1.95,-2.45],[1.95,2.45],[-1.45,2.45],[-1.95,1.95]],box=q=>{const f=S.flattenLoop(q.body.loops[0],.01),x=f.filter((_,k)=>k%2===0),y=f.filter((_,k)=>k%2);return [Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)].map(v=>+v.toFixed(2));};
  const line=(a,b,layer="F.Fab")=>({kind:"path",layer,points:[a,b],width:.1}),mark={kind:"circle",layer:"F.Fab",x:-1.2,y:-1.7,r:.25,width:.1},court={kind:"path",layer:"F.CrtYd",closed:true,points:[[-4,-3],[4,-3],[4,3],[-4,3]],width:.05};
  // One line runs the other way round, and one end misses its neighbour by a few micrometres.
  const lines=c.map((q,k)=>k===2?line(c[3],[1.953,2.449]):line(q,c[(k+1)%5]));
  const round=A.arcProjection({kind:"arc",c:[1.95,0],r:2.45,start:90,end:270,ccw:false},25),bowed=[line(c[0],c[1]),{kind:"path",layer:"F.Fab",width:.1,arc:{kind:"arc",c:[1.95,0],r:2.45,start:90,end:270,ccw:false},points:round},line(c[2],[-1.95,2.45]),line([-1.95,2.45],c[0])];
  const body=shapes=>{const p=A.project("Fab"),d=A.sheet("pcb","B");p.documents=[d];d.outline=[[0,0],[40,0],[40,30],[0,30],[0,0]];
    p.library.push({id:"s",name:"SOIC-8",prefix:"U",value:"",symbol:{pins:[],shapes:[]},footprint:{name:"SOIC-8",height:1.75,pads:[-2.7,2.7].map((x,k)=>({number:String(k+1),x,y:0,w:1.5,h:4,shape:"rect"})),shapes}});
    d.items.push({id:"a",kind:"part",def:"s",ref:"U1",value:"",x:15,y:15,angle:0,layer:"Top"});return S.model(p,d,{}).parts[0];};
  assert.deepEqual(box(body([mark,court,...lines])),[-1.95,-2.45,1.95,2.45]);
  assert.equal(body([mark,court,...lines]).body.loops[0].length,5,"with its cut corner");
  const loop=body([mark,...bowed]).body.loops[0];
  assert.equal(loop.filter(g=>g.c).length,1,"an arc stays an arc");assert.deepEqual(box({body:{loops:[loop]}}),[-1.95,-2.45,4.4,2.45]);
  assert.deepEqual(box(body([court,...lines.slice(0,3),...lines.slice(3).map(l=>({...l,layer:"Body"}))])),[-4,-3,4,3],"an outline that does not close is none");
  // Parts of one footprint share its outline: it is joined once for each way round, however many parts use it.
  const p=A.project("Many"),d=A.sheet("pcb","B"),chain=WaffleBoardShapeSources.chain;let joined=0;p.documents=[d];d.outline=[[0,0],[90,0],[90,90],[0,90],[0,0]];
  p.library.push({id:"s",name:"SOIC-8",prefix:"U",value:"",symbol:{pins:[],shapes:[]},footprint:{name:"SOIC-8",height:1.75,pads:[{number:"1",x:-2.7,y:0,w:1.5,h:4,shape:"rect"}],shapes:lines}});
  for(let k=0;k<12;k++)d.items.push({id:"u"+k,kind:"part",def:"s",ref:"U"+k,value:"",x:10+k*6,y:15,angle:0,layer:"Top",...(k%3===0&&{mirror:true})});
  const kept=globalThis.WaffleBoardShapeSources;globalThis.WaffleBoardShapeSources={...kept,chain:(...o)=>{joined++;return chain(...o);}};
  let parts;try{parts=S.model(p,d,{}).parts;}finally{globalThis.WaffleBoardShapeSources=kept;}
  assert.equal(joined,2,"once as drawn and once mirrored");
  const cut=q=>S.flattenLoop(q.body.loops[0],.01).reduce((sum,v,k)=>sum+(k%2?0:v),0);
  assert.ok(Math.abs(cut(parts[0])+cut(parts[1]))<1e-6&&Math.abs(cut(parts[1])-cut(parts[2]))<1e-9&&Math.abs(cut(parts[1]))>.1,"a mirrored part has the mirrored outline");
}

// A picture shows the body that a footprint draws. The room that a part takes (its pads with its Height, the courtyard round one
// land) and a part that is none (left out of the bill of materials) are for the checks, as in Altium.
{
  const court={kind:"circle",layer:"F.CrtYd",x:0,y:0,r:2},fab={kind:"circle",layer:"F.Fab",x:0,y:0,r:1},land=n=>Array.from({length:n},(_,k)=>({number:String(k+1),x:k*2-1,y:0,w:1,h:1,shape:"rect"}));
  const defs={drawn:[2,[fab]],header:[2,[court]],height:[2,[]],hole:[1,[court]],fiducial:[1,[fab],{excludeFromBOM:true}]},p=A.project("Pictures"),d=A.sheet("pcb","B");
  d.outline=[[0,0],[60,0],[60,20],[0,20],[0,0]];p.documents=[d];
  for(const [k,[id,[pads,shapes,more]]] of Object.entries(defs).entries()){p.library.push({id,name:id,prefix:"J",value:"",symbol:{pins:[],shapes:[]},footprint:{name:id,height:more?0:22,pads:land(pads),shapes},...more});
    d.items.push({id,kind:"part",def:id,ref:id,value:"",x:5+k*12,y:10,angle:0,layer:"Top",pinNets:{}});}
  const seen=o=>{const m=S.model(p,d,o);return [m.parts.map(q=>q.ref),m.notes];};
  assert.deepEqual(seen({}),[["drawn","header"],["height, hole: the part has no 3D model, and its footprint draws no body."]]);
  assert.deepEqual(seen({estimates:true})[0],Object.keys(defs));
  assert.deepEqual(WaffleCollision3D.bodies(d,new Map(p.library.map(q=>[q.id,q])),{project:p}).list.map(b=>[b.ref,b.empty?"none":b.box[5]-b.box[2]]),Object.keys(defs).map(id=>[id,id==="fiducial"?"none":22]),"clearance measures the box and the Height");
  // A copper region that the file has with all its corners on one line fills nothing, and is no fault of the layer.
  const region=(id,points)=>({id,kind:"graphic",layer:"Top",net:"",closed:true,fill:true,width:0,points});d.items=[region("line",[[1,1],[1.3,1],[1.3,1],[1.3,1]]),region("square",[[5,5],[6,5],[6,6],[5,6]])];
  const filled=S.model(p,d,{copper:true});assert.deepEqual([filled.layers.map(l=>l.prisms.length),filled.notes.filter(n=>/form a solid/.test(n))],[[1],[]]);
}

// ---- Mesh ------------------------------------------------------------------------
function meshCheck(part,holes){
  const P=part.positions,I=part.indices,Nn=part.normals,key=new Map(),id=[];
  for(let i=0;i<P.length;i+=3){const k=Math.round(P[i]*1e5)+","+Math.round(P[i+1]*1e5)+","+Math.round(P[i+2]*1e5);let v=key.get(k);if(v==null)key.set(k,v=key.size);id.push(v);}
  const edges=new Map();let vol=0;
  for(let t=0;t<I.length;t+=3){
    const a=I[t],b=I[t+1],c=I[t+2];
    for(const [u,w] of [[a,b],[b,c],[c,a]]){const k=id[u]+">"+id[w];assert.ok(!edges.has(k),"directed edge used twice");edges.set(k,1);}
    const pa=[P[3*a],P[3*a+1],P[3*a+2]],pb=[P[3*b],P[3*b+1],P[3*b+2]],pc=[P[3*c],P[3*c+1],P[3*c+2]];
    const u=[pb[0]-pa[0],pb[1]-pa[1],pb[2]-pa[2]],w=[pc[0]-pa[0],pc[1]-pa[1],pc[2]-pa[2]],n=[u[1]*w[2]-u[2]*w[1],u[2]*w[0]-u[0]*w[2],u[0]*w[1]-u[1]*w[0]];
    if(Math.hypot(...n)>1e-12){const nn=[Nn[3*a]+Nn[3*b]+Nn[3*c],Nn[3*a+1]+Nn[3*b+1]+Nn[3*c+1],Nn[3*a+2]+Nn[3*b+2]+Nn[3*c+2]];assert.ok(n[0]*nn[0]+n[1]*nn[1]+n[2]*nn[2]>0,"vertex normals disagree with winding");}
    vol+=(pa[0]*(pb[1]*pc[2]-pb[2]*pc[1])-pa[1]*(pb[0]*pc[2]-pb[2]*pc[0])+pa[2]*(pb[0]*pc[1]-pb[1]*pc[0]))/6;
  }
  for(const k of edges.keys()){const [u,w]=k.split(">");assert.ok(edges.has(w+">"+u),"mesh is not watertight at "+k);}
  const V=key.size,Ecount=edges.size/2,F=I.length/3,chi=V-Ecount+F;
  assert.equal(1-chi/2,holes,"mesh genus equals the hole count");
  assert.ok(vol>0,"outward normals enclose a positive volume");
  return vol;
}
{
  const m=S.model(project,pcb,{copper:true,silk:true});
  const t0=now(),ms=S.mesh(m),dt=now()-t0;
  const board=ms.parts.find(p=>p.kind==="board");
  const vol=meshCheck(board,m.board.holes.length+m.board.cutouts);
  const area=Math.abs(pcb.outline.reduce((s,p,i,a)=>{const q=a[(i+1)%a.length];return s+p[0]*q[1]-q[0]*p[1];},0)/2);
  const holeArea=m.board.holes.reduce((s,h)=>s+Math.PI*h.d*h.d/4,0);
  assert.ok(Math.abs(vol-(area-holeArea)*m.board.thickness)<0.01*area*m.board.thickness,"board volume");
  for(const p of ms.parts.filter(p=>p.kind==="component"))meshCheck(p,0);
  assert.ok(board.positions instanceof Float32Array&&board.indices instanceof Uint32Array&&board.matrix.length===16);
  log("sample mesh: "+ms.stats.triangles+" triangles, "+dt.toFixed(1)+" ms");
}

// A drill or a round cutout that touches the board's edge, give or take rounding, is cut whole and leaves a closed solid.
for(const r of [.35,.65,1.2,2.05])for(const off of [0,1e-6,1e-5,1e-4,-1e-6,-1e-5,-1e-4,-5e-4])for(const cutout of [false,true]){
  const d=A.sheet("pcb","Touch"),p={name:"T",documents:[d],library:[]},at=[5,r+off];d.outline=[[0,0],[10,0],[10,20],[0,20]];
  if(cutout)WaffleBoardShape.apply(d,{contour:WaffleBoardShape.polySegments(d.outline,true),cutouts:[[{kind:"arc",c:at,r,start:0,end:360,ccw:true}]]},"test");
  else d.items.push({id:"v",kind:"via",x:at[0],y:at[1],drill:2*r,diameter:2*r+.4,net:""});
  const model=S.model(p,d,{}),[m]=S.mesh(model,{tolerance:1e-4}).parts,P=m.positions,I=m.indices;
  let vol=0;for(let t=0;t<I.length;t+=3){const [a,b,c]=[0,1,2].map(k=>P.slice(3*I[t+k],3*I[t+k]+3));vol+=(a[0]*(b[1]*c[2]-b[2]*c[1])-a[1]*(b[0]*c[2]-b[2]*c[0])+a[2]*(b[0]*c[1]-b[1]*c[0]))/6;}
  const area=vol/model.board.thickness;assert.ok(Math.abs(area-200+Math.PI*r*r)<.04,[r,off,cutout,area].join(" "));
}

// ---- Synthetic 500-part, 10k-hole board -------------------------------------------
{
  const lib=project.library,res=lib.find(d=>d.id==="std-r"),hdr=lib.find(d=>/header/i.test(d.name));
  const p=A.project("Big",lib),d=p.documents.find(x=>x.kind==="pcb");
  d.outline=[[0,0],[200,0],[200,150],[0,150]];
  let n=0;
  for(let i=0;i<25&&n<500;i++)for(let j=0;j<20&&n<500;j++,n++){
    const def=n%10===0?hdr:res;
    d.items.push({id:"p"+n,kind:"part",def:def.id,ref:(def===res?"R":"J")+n,x:6+i*7.6,y:5+j*7,angle:(n%4)*90,layer:n%3?"Top":"Bottom",pinNets:{}});
  }
  for(let k=0;d.items.filter(i=>i.kind==="via").length+0<10000&&k<20000;k++){
    const x=2+(k%140)*1.4,y=3.2+Math.floor(k/140)*2.07;if(y>148)break;
    d.items.push({id:"v"+k,kind:"via",x:x+0.0,y:y+0.0,diameter:.5,drill:.25,layer:"Multi"});
  }
  const t0=now(),m=S.model(p,d,{}),t1=now(),text=S.step(m,{deterministic:true}),t2=now(),ms=S.mesh(m),t3=now();
  log("synthetic: "+m.parts.length+" parts, "+m.board.holes.length+" holes kept; model "+(t1-t0).toFixed(0)+" ms, STEP "+(t2-t1).toFixed(0)+" ms ("+(text.length/1048576).toFixed(1)+" MB), mesh "+(t3-t2).toFixed(0)+" ms ("+ms.stats.triangles+" triangles); notes: "+m.notes.join(" | "));
  assert.ok(m.board.holes.length>=9000);
  const drilled=m.board.bodies[0].prism.loops.length-1;assert.ok(m.board.holes.length-drilled<100,"some vias meet a pin's hole");
  const t4=now(),{solids}=checkStepShell(S.parse(text),{genus:drilled}),t5=now();
  assert.equal(solids,1+m.parts.length);
  log("synthetic check (parse + topology): "+(t5-t4).toFixed(0)+" ms");
  meshCheck(ms.parts.find(x=>x.kind==="board"),drilled);
  // Without vias the file is small.
  const t6=now(),small=S.export(p,d,{deterministic:true,vias:false}),t7=now();
  log("synthetic without vias: "+(small.length/1048576).toFixed(2)+" MB, "+(t7-t6).toFixed(0)+" ms");
  // A file over the reader's limit says so: Waffle cannot import it again.
  const over=/over the 32\.0 MB Waffle reads/;
  assert.ok(!S.build(p,d,{deterministic:true}).notes.some(n=>over.test(n)),"21 MB is within the limit");
  for(const v of d.items.filter(i=>i.kind==="via"))d.items.push({...v,id:v.id+"b",x:v.x+0.7,y:v.y+1.035});
  const big=S.build(p,d,{deterministic:true});
  assert.ok(big.data.length>32*1048576&&big.notes.some(n=>over.test(n)),big.notes.join(" | "));
}

// ---- Helpers -------------------------------------------------------------------------
assert.equal(WafflePartBody.parseLength("50mil"),1.27);assert.equal(WafflePartBody.parseLength("0.1 in"),2.54);assert.equal(WafflePartBody.parseLength("x"),null);
assert.equal(S.packageHeight({ref:"U1"},{footprint:{name:"SOIC-8_3.9x4.9mm"}}),1.75);
assert.equal(S.packageHeight({ref:"U2"},{footprint:{name:"QFN-32-1EP_5x5mm"}}),0.9);
assert.equal(S.packageHeight({ref:"C1"},{footprint:{name:"C_0402_1005Metric"}}),0.35);
assert.equal(S.packageHeight({ref:"C1"},{footprint:{name:"C_0805"}}),0.6);
assert.throws(()=>S.parse("ISO-10303-21;\nHEADER;ENDSEC;\nDATA;\n#1=CARTESIAN_POINT('',(0.,0.,0.));\n#2=VERTEX_POINT('',#3);\nENDSEC;\nEND-ISO-10303-21;\n"),/Unresolved/);
assert.throws(()=>S.parse("ISO-10303-21;\nHEADER;ENDSEC;\nDATA;\n#1=CARTESIAN_POINT('',(0.,0.,0.);\nENDSEC;\nEND-ISO-10303-21;\n"));
assert.match(S.export(project,pcb,{deterministic:true,components:false}).split("\n")[3],/^FILE_NAME/);

// ---- glTF binary ---------------------------------------------------------------------
{
  const r=S.build(project,pcb,{format:"glb"}),b=r.data,dv=new DataView(b.buffer,b.byteOffset,b.byteLength);
  assert.equal(r.name,"Sensor board.glb");
  assert.equal(dv.getUint32(0,true),0x46546C67);assert.equal(dv.getUint32(4,true),2);assert.equal(dv.getUint32(8,true),b.length);
  const jl=dv.getUint32(12,true);assert.equal(dv.getUint32(16,true),0x4E4F534A);
  const j=JSON.parse(new TextDecoder().decode(b.subarray(20,20+jl)));
  const bl=dv.getUint32(20+jl,true);assert.equal(dv.getUint32(24+jl,true),0x004E4942);assert.equal(28+jl+bl,b.length);assert.ok(bl>=j.buffers[0].byteLength);
  for(const v of j.bufferViews){assert.equal(v.byteOffset%4,0);assert.ok(v.byteOffset+v.byteLength<=j.buffers[0].byteLength);}
  for(const a of j.accessors){const v=j.bufferViews[a.bufferView];assert.equal(a.count*(a.type==="VEC3"?12:4),v.byteLength);}
  const root=j.nodes[j.scenes[0].nodes[0]];assert.equal(root.children.length,j.nodes.length-1);
  assert.equal(j.nodes.filter(n=>n.mesh!=null).length,1+S.model(project,pcb,{}).parts.length);
}

// ---- Rigid-flex: one flat body per region at its own substack height ---------------------
{
  const p=WaffleParts.example(),d=p.documents.find(x=>x.kind==="pcb"),defs=new Map(p.library.map(x=>[x.id,x])),RF=WaffleRigidFlex,ST=WaffleStackup;
  const r=RF.splitRegion(d,[[26,-1],[26,23]],{defs});assert.ok(r.ok,r.problem);
  const st=d.stackup,master=st.layers;
  const keys=master.filter(l=>ST.isCopper(l)).map(l=>l.key);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:ST.flexLayers?ST.flexLayers(keys,master):[master.find(l=>l.key==="Top"),{type:"Dielectric",name:"PI",material:"Polyimide",thickness:0.05,dielectric:"Core"},master.find(l=>l.key==="Bottom")]}];
  RF.assignStack(d,r.created[0],"flex",defs);
  const m=S.model(p,d,{components:false});
  const bodies=m.board.bodies.filter(b=>!b.stiffener);
  assert.equal(bodies.length,2);
  const flex=bodies.find(b=>b.flex),rigid=bodies.find(b=>!b.flex);
  assert.ok(flex.prism.z1-flex.prism.z0<rigid.prism.z1-rigid.prism.z0,"flex is thinner");
  // z follows rigid-flex.js: substacks line up on their shared copper layer (depths are measured down from the main stack's
  // top). A region's body is its dielectrics, as the board's is, so the copper lies on it where it can be seen.
  const R=WaffleStackup.regionsResolved(d,defs).regions.find(x=>x.flex),pi=R.layers.filter(l=>l.type==="Dielectric"),top=WaffleGeometryMaterial.datum(d,defs).top;
  assert.ok(Math.abs(flex.prism.z1-(top-pi[0].z0))<1e-9&&Math.abs(flex.prism.z0-(top-pi.at(-1).z1))<1e-9,"flex z range from the resolved substack");
  assert.equal(rigid.prism.z0,0);assert.equal(rigid.prism.z1,S.model(WaffleParts.example()).board.thickness,"a rigid region is the board it was");
  assert.equal(bodies.reduce((s,b)=>s+b.holes,0),m.board.holes.length,"every hole is in one region");
  const c=checkStepShell(S.parse(S.step(m,{deterministic:true})));assert.equal(c.solids,m.board.bodies.length);
  for(const p2 of S.mesh(m).parts)meshCheck(p2,m.board.bodies.find(b=>b.name===p2.name)?.holes??0);
}

// ---- Rigid-flex: copper, ink and parts at the height of the stack they lie on, and parts on a stiffener -----
{
  const ST=WaffleStackup,RF=WaffleRigidFlex,d=Waffle.sheet("pcb","Heights"),st=ST.preset(4);delete st.derived;
  d.outline=[[0,0],[60,0],[60,20],[0,20]];
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:ST.flexLayers(["Top","Bottom"],st.layers.filter(ST.isCopper))}];
  st.regions=[{id:"L",name:"L",stack:"main",points:[[0,0],[30,0],[30,20],[0,20]]},{id:"X",name:"X",stack:"flex",points:[[30,0],[60,0],[60,20],[30,20]]}];
  d.stackup=ST.normalize(JSON.parse(JSON.stringify(st)));RF.addStiffener(d,{name:"S",side:"Bottom",thickness:.3,material:"FR-4",points:[[50,1],[59,1],[59,19],[50,19]]});
  const def={id:"r",name:"R",prefix:"R",footprint:{name:"R",height:1,pads:[{number:"1",x:-1,y:0,w:.8,h:1},{number:"2",x:1,y:0,w:.8,h:1}],shapes:[{kind:"circle",style:"package",x:0,y:0,r:.5}]}},p={name:"Heights",documents:[d],library:[def]};
  const part=(id,x,layer)=>({id,kind:"part",def:"r",ref:id,x,y:10,angle:0,layer});
  d.items.push(part("RT",10,"Top"),part("RB",10,"Bottom"),part("XT",40,"Top"),part("XB",40,"Bottom"),part("SB",55,"Bottom"),
    {id:"t",kind:"track",layer:"Top",net:"",width:.3,points:[[5,4],[55,4]]},{id:"b",kind:"track",layer:"Bottom",net:"",width:.3,points:[[5,4],[55,4]]});
  const m=S.model(p,d,{copper:true,silk:true}),seat=id=>m.parts.find(x=>x.ref===id).matrix[14],near=(a,b,what)=>assert.ok(Math.abs(a-b)<1e-6,what+": "+a+" for "+b);
  const bodies=Object.fromEntries(m.board.bodies.map(b=>[b.name,b.prism])),prisms=key=>m.layers.find(l=>l.key===key).prisms;
  // Copper touches the face of the body under it, on both sides, and none of it is inside or away from it.
  for(const [key,z] of [["Top",b=>b.z1],["Bottom",b=>b.z0-.035]])for(const q of prisms(key)){
    const xs=q.loops[0].flatMap(e=>[e.a[0]]),b=Math.max(...xs)<=30.001?bodies.L:bodies.X;if(key==="Bottom")assert.ok(b===bodies.L||Math.min(...xs)>=29.999,"copper is cut where it changes height");near(q.z0,z(b),key+" copper on "+(b===bodies.L?"rigid":"flex"));}
  assert.ok(bodies.X.z0>1&&prisms("Bottom").some(q=>q.z0>1),"the flex underside is not the board's");
  near(seat("RT"),bodies.L.z1+.035,"rigid top");near(seat("RB"),-.035,"rigid bottom");near(seat("XT"),bodies.X.z1+.035,"flex top");near(seat("XB"),bodies.X.z0-.035,"flex bottom");
  near(seat("SB"),bodies.S.z0,"on the stiffener");near(bodies.S.z1-bodies.S.z0,.3,"stiffener");assert.ok(bodies.S.z1<bodies.X.z0-.035,"under the copper and coverlay");
}

// ---- Pour regions: ring 0 is the outer contour and the rest are its holes, whatever their winding --
// (consolidation audit §4: an imported hole that winds like its outer used to become a second solid).
{
  const sq=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  const area=l=>l.reduce((s,q)=>s+(q.a[0]*q.b[1]-q.b[0]*q.a[1])/2,0);
  for(const holeSameWinding of [true,false]){
    const hole=holeSameWinding?sq(4,4,6,6):sq(4,4,6,6).reverse();
    const pours=[WafflePCBPours.region([sq(0,0,10,10),hole],"Top","GND")];
    const doc={...pcb,items:[],pcbDrawing:{pours}};
    const m=S.model({...project,documents:[doc]},doc,{copper:true,components:false,fab:{pourFill:"stored"}});
    const top=m.layers.find(l=>l.name==="Top copper");
    assert.ok(top,"top copper layer");
    assert.equal(top.prisms.length,1,"one solid for the region (hole same winding: "+holeSameWinding+")");
    const [outer,inner]=top.prisms[0].loops;
    assert.equal(top.prisms[0].loops.length,2,"the hole is a hole");
    assert.ok(area(outer)>0&&area(inner)<0,"outer counter-clockwise, hole clockwise (Y up)");
    assert.ok(Math.abs(area(outer)-100)<1e-9&&Math.abs(area(inner)+4)<1e-9);
  }
}

// A pour that cannot be filled takes nothing else with it, and the note says what is missing.
{
  const p=A.project("Failed pour",[]),d=p.documents.find(d=>d.kind==="pcb"),core=WafflePolygonPour._internal.core,solve=core.solve;
  d.outline=[[0,0],[40,0],[40,30],[0,30]];
  d.items=[{id:"t",kind:"track",layer:"Bottom",width:.3,points:[[12,10],[30,10]]},{id:"s",kind:"graphic",layer:"Silk",width:.2,points:[[5,5],[15,5]]},
    {id:"g",kind:"polygon",layer:"Bottom",net:"GND",points:[[2,2],[38,2],[38,28],[2,28]]}];
  let m,silk;
  core.solve=()=>{throw Error("injected failure");};
  try{m=S.model(p,d,{copper:true,silk:true});silk=S.model(p,d,{copper:false,silk:true});}finally{core.solve=solve;}
  assert.deepEqual(m.layers.map(l=>l.key),["Bottom","Silk"]);
  assert.equal(m.layers[0].prisms.length,1,"the track, without the pour");
  const note=m.notes.find(n=>/missing from this file/.test(n));
  assert.ok(/GND on Bottom.*injected failure/.test(note)&&!/no outputs/i.test(m.notes.join(" ")),m.notes.join(" "));
  assert.deepEqual(silk.layers.map(l=>l.key),["Silk"]);
  assert.ok(!silk.notes.some(n=>/pours/.test(n)),"silkscreen alone needs no pour");
}
// Read actual AP214 roof loops: add 190 mm², clear 32 mm² and restore 4 mm².
{
  const p=A.project("Signed STEP",[]), doc=p.documents.find(d=>d.kind==="pcb");
  doc.outline=[[0,0],[25,0],[25,16],[0,16]];
  doc.stackup=WaffleStackup.build(["Signal","Signal"]);
  doc.stackup.layers.find(l=>l.type==="Dielectric").thickness=1.6;
  const rect=(id,x0,y0,x1,y1,polarity)=>({id,kind:"graphic",layer:"Top",fill:true,polarity,
    points:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]]});
  doc.items=[rect("base",3,3,22,13,"add"),rect("clear",7,6,15,10,"clear"),rect("restore",10,7,12,9,"add")];
  const options={components:false,holes:false};
  const F=WaffleFabOutputs;
  let prepares=0;
  globalThis.WaffleFabOutputs={...F,stepArtwork(...args){prepares++;return F.stepArtwork(...args);}};
  let exportData;
  try {
    S.build(p,doc,options);
    assert.equal(prepares,0,"a board-only export leaves artwork cold");
    exportData=S.build(p,doc,{...options,copper:true}).data;
    assert.equal(prepares,1,"a direct STEP request prepares one artwork view");
  } finally { globalThis.WaffleFabOutputs=F; }
  const parsed=S.parse(exportData), roof=1.635;
  checkStepShell(parsed);
  const get=r=>parsed.entities.get(r.ref);
  const boundPoints=bound=>get(bound.args[1]).args[1].map(ref=>{
    const edge=get(ref), curve=get(edge.args[3]);
    const start=curve.args[edge.args[4].enum==="T"?1:2];
    return get(get(start).args[1]).args[1];
  });
  const caps=[...parsed.entities.values()].filter(e=>e.type==="MANIFOLD_SOLID_BREP"&&/ Top copper(?: \d+)?$/.test(e.args[0].str));
  const band=solid=>get(solid.args[1]).args[1].map(get).filter(f=>{
    const plane=get(f.args[2]);
    if(plane.type!=="PLANE")return false;
    const [,origin,normal]=get(plane.args[1]).args;
    return get(normal).args[1][2]*(f.args[3].enum==="T"?1:-1)>0&&Math.abs(get(origin).args[1][2]-roof)<1e-7;
  }).flatMap(f=>f.args[1].map(get)).map(bound=>{
    const points=boundPoints(bound);
    assert.ok(points.every(([x,y,z])=>x>=3-1e-6&&x<=22+1e-6&&y>=-13-1e-6&&y<=-3+1e-6&&z===roof),"exported vertices retain the authored XY and physical Z");
    const twice=points.reduce((sum,[x,y],i)=>{
      const [nx,ny]=points[(i+1)%points.length];
      return sum+x*ny-nx*y;
    },0);
    const area=Math.abs(twice)/2;
    assert.ok(Math.abs(area-Math.round(area))<1e-5,"the face area survives output precision");
    return [bound.type,Math.round(area)];
  });
  const areas=caps.flatMap(band).sort((a,b)=>a[1]-b[1]);
  assert.deepEqual(areas,[["FACE_OUTER_BOUND",4],["FACE_BOUND",32],["FACE_OUTER_BOUND",190]]);
}

{
  const p=A.project("STEP mask policy",[]), doc=p.documents.find(d=>d.kind==="pcb");
  doc.outline=[[0,0],[20,0],[20,20],[0,20]];
  doc.items=[{id:"v",kind:"via",layer:"Multi",x:6,y:8,diameter:1,drill:.3}];
  const opts={copper:true,components:false,maskOpenings:true};
  const mask=(fab)=>S.model(p,doc,{...opts,fab}).layers.find(l=>l.key==="Top mask");
  assert.equal(mask({tentVias:true}),undefined,"a tented via contributes no mask opening");
  const opening=mask({tentVias:false,maskExpansion:.2,overrideExpansions:true}).prisms[0].loops[0];
  assert.ok(opening.every(edge=>Math.abs(edge.r-.7)<1e-8),"mask expansion has the physical radius");
  const invalid=S.model(p,doc,{...opts,fab:{maskExpansion:3}});
  assert.ok(invalid.notes.some(n=>/Expansions must be between -2 and 2 mm/.test(n)));
  assert.deepEqual(invalid.layers,[]);
}

// Copper under a coverlay is bare where the coverlay opens, not where the solder mask film does.
{
  const p=A.project("STEP coverlay",[]),doc=p.documents.find(d=>d.kind==="pcb"),K=WaffleStackup,st=K.preset(4);delete st.derived;
  const rect=(x0,x1)=>[[x0,0],[x1,0],[x1,20],[x0,20]];
  doc.outline=rect(0,40);
  doc.stackup=K.normalize({...st,main:{name:"Rigid"},substacks:[{id:"f",name:"Flex",flex:true,layers:K.flexLayers(["Inner 1","Inner 2"],st.layers.filter(K.isCopper))}],regions:[{id:"r",name:"R",stack:"main",points:rect(0,20)},{id:"t",name:"T",stack:"f",points:rect(20,40)}]});
  const smd=(id,x)=>({id,kind:"pad",number:"1",x,y:10,w:2,h:2,shape:"rect",layer:"Top"});
  doc.items=[smd("a",10),smd("b",30),{id:"off",kind:"graphic",layer:"Top mask",closed:true,fill:true,width:0,points:rect(20,41)}];
  const open=S.layersFor(p,doc,S.model(p,doc,{}),{copper:true,maskOpenings:true}).layers.filter(l=>l.key==="Top mask");
  const wide=open.flatMap(l=>l.prisms).map(q=>{const xs=q.loops[0].map(e=>e.a[0]);return [Math.min(...xs),Math.max(...xs)].map(v=>+v.toFixed(2));}).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(wide.at(-1),[28.9,31.1],"only the pad opens the coverlay");assert.equal(wide.length,2);
  assert.ok(open[0].prisms.some(q=>q.z1<1.5),"on the copper of the flex");
  const middle=q=>{const ys=q.loops[0].map(e=>e.a[1]);return +((Math.min(...ys)+Math.max(...ys))/2).toFixed(2);};
  assert.deepEqual(open.flatMap(l=>l.prisms).filter(q=>q.loops[0].some(e=>Math.abs(e.a[0]-31.1)<.01)).map(middle),[-10],"over its pad");
  // Covered copper is one solid at the height of its layer, with the hole through it.
  doc.items=[{id:"v",kind:"via",layer:"Multi",x:30,y:10,diameter:1,drill:.4}];
  const model=S.model(p,doc,{}),{layers}=S.layersFor(p,doc,model,{copper:true,maskOpenings:true}),copper=layers.filter(l=>l.kind==="copper");
  assert.ok(copper.some(l=>l.cover),"tinted by its coverlay");
  assert.ok(copper.every(l=>l.prisms.length===1&&l.prisms.every(q=>q.loops.length===2&&q.z1>q.z0&&typeof q.z1==="number")),"one drilled solid on each face");
  for(const part of S.mesh({board:{bodies:[]},parts:[],layers},{tolerance:.02,flatLayerCaps:true}).parts)assert.ok(part.positions.every(Number.isFinite),part.name);
  // One copper layer between two coverlays, with no other base: it lies on the film below, and its pads open the one above.
  const film=(type,thickness)=>({name:type,type,material:"Polyimide",thickness}),only=st.layers.find(K.isCopper);
  doc.stackup=K.normalize({version:1,main:{name:"FPC",flex:true},layers:st.layers,substacks:[{id:"one",name:"One",flex:true,layers:[film("Coverlay",.025),film("Adhesive",.025),{...only,thickness:.035},film("Coverlay",.025)]}],regions:[{id:"r",name:"R",stack:"one",points:rect(0,40)}]});
  doc.items=[smd("a",10)];
  const thin=S.model(p,doc,{}),drawn=S.layersFor(p,doc,thin,{copper:true,maskOpenings:true}).layers,at=kind=>drawn.filter(l=>l.kind===kind).flatMap(l=>l.prisms.map(q=>[+q.z0.toFixed(4),+q.z1.toFixed(4)]));
  assert.equal(at("opening").length,1);assert.equal(at("copper").length,1);assert.equal(+thin.board.z1.toFixed(4),at("copper")[0][0],"on the film");
}

// The outline of a body that the footprint draws in pieces: a chip as its two terminals and two lines, a header as a mark over each
// pin. A body over no pad or over one in the middle of them stays as it is drawn, and a lone mark over pin 1 says nothing.
{
  const box=(x0,y0,x1,y1,more)=>({kind:"path",layer:"Mechanical 13",closed:true,points:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]],...more}),line=(a,b)=>({kind:"path",layer:"Mechanical 13",points:[a,b],width:.1});
  const at=(...xs)=>xs.map((x,i)=>({number:String(i+1),x,y:0,w:.9,h:1,shape:"rect",layer:"Top"})),mark=box(.4,-.43,.85,.43,{fill:true});
  const seen=(pads,shapes,mirror,o={})=>{const p=Waffle.project("Bodies"),d=p.documents.find(d=>d.kind==="pcb");d.outline=[[0,0],[40,0],[40,20],[0,20]];
    p.library.push({id:"x",name:"X",prefix:"R",footprint:{name:"X",pads,shapes}});d.items.push({id:"p",kind:"part",def:"x",ref:"R1",x:10,y:10,angle:0,layer:"Top",mirror});
    const [q]=S.model(p,d,o).parts,xs=q.body.loops[0].flatMap(s=>[s.a[0]]),ys=q.body.loops[0].map(s=>s.a[1]);return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)].map(v=>+v.toFixed(3));};
  const chip=[mark,box(-.85,-.43,-.4,.43,{fill:true}),line([-.4,-.43],[.4,-.43]),line([-.4,.43],[.4,.43])];
  assert.deepEqual(seen(at(-.85,.85),chip),[-.85,-.43,.85,.43]);
  assert.deepEqual(seen(at(-2.5,0,2.5),[-2.5,0,2.5].map(x=>box(x-.25,-.25,x+.25,.25))),[-2.75,-.25,2.75,.25]);
  for(const mirror of [false,true])assert.deepEqual(seen(at(-.85,.85),[mark],mirror,{estimates:true}),[-1.35,-.5,1.35,.5]);
  assert.deepEqual(seen(at(-2.5,0,2.5),[box(-1,-1,1,1),mark]),[-1,-1,1,1]);
  assert.deepEqual(seen(at(-2.5,2.5),[box(-1.5,-1,1.6,1),line([-1.5,2],[1,2])]),[-1.5,-1,1.6,1]);
  // A body drawn as one, over pad 1 alone, stays where it is.
  assert.deepEqual(seen(at(-.85,.85),[box(.4,-.43,1.3,.43,{layer:undefined,style:"package"})]),[.4,-.43,1.3,.43]);
  // As an EAGLE board has them: every shape of its documentation layers comes with the style of a body, and without a layer.
  const smd=(n,x)=>`<smd name="${n}" x="${x}" y="0" dx="0.9" dy="1" layer="1"/>`,rect=(a,b)=>`<rectangle x1="${a}" y1="-0.43" x2="${b}" y2="0.43" layer="51"/>`,wire=y=>`<wire x1="-0.4" y1="${y}" x2="0.4" y2="${y}" width="0.1" layer="51"/>`;
  const brd=`<?xml version="1.0"?><eagle version="9.6.2"><drawing><board><plain/><libraries><library name="L"><packages>
    <package name="R0603">${smd(1,-.85)}${smd(2,.85)}${wire(.43)}${wire(-.43)}${rect(.4,.85)}${rect(-.85,-.4)}</package>
    <package name="MA03-1">${[1,2,3].map(n=>`<pad name="${n}" x="${2.5*n-5}" y="0" drill="0.8"/><rectangle x1="${2.5*n-5.25}" y1="-0.25" x2="${2.5*n-4.75}" y2="0.25" layer="51"/>`).join("")}</package>
    </packages></library></libraries><elements><element name="R1" library="L" package="R0603" x="5" y="5"/><element name="SV1" library="L" package="MA03-1" x="15" y="5"/></elements><signals/></board></drawing></eagle>`;
  const [read]=WaffleImportFormats.readSet([{name:"chip.brd",bytes:new TextEncoder().encode(brd)}]),board=read.documents.find(d=>d.kind==="pcb");
  board.outline=[[0,-10],[20,-10],[20,0],[0,0]];
  assert.ok(read.library.every(d=>d.footprint.shapes.every(s=>s.style==="package"&&!s.layer)));
  const parts=S.model({name:"chip",documents:[board],library:read.library},board,{}).parts;
  assert.deepEqual(parts.map(q=>[q.ref,...[0,1].map(k=>{const v=q.body.loops[0].map(s=>s.a[k]);return +(Math.max(...v)-Math.min(...v)).toFixed(3);})]),[["R1",1.7,.86],["SV1",5.5,.5]]);
}
// The writer keeps source comments out of copied bodies and preserves complex part order.
{
  const source = "ISO-10303-21;HEADER;ENDSEC;DATA;#1=FI/* comment */RST('O''Brien;()',*,\"0A\");#2=(A()A(1));endsec;END-ISO-10303-21;";
  const {entities} = S.parse(source);
  assert.deepEqual(entities.get(1), {type:"FIRST",args:[{str:"O'Brien;()"},{omit:"*"},{bin:true}]});
  assert.deepEqual(entities.get(2).complex, [{type:"A",args:[]},{type:"A",args:[1]}]);
}
require("../support/async-suite.cjs")(partStates);
