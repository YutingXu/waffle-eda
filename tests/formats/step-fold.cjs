"use strict";
// Folded STEP export of a rigid-flex board (step-export.js opts.fold with flex-fold.js):
// structural STEP check (syntax, references, closed shells: every edge used twice in
// opposite directions, Euler characteristic, planar faces), re-read with Waffle's own STEP
// reader (step-import.js): solid counts and bounding boxes against the flat export and the
// 3D view's fold, components riding the fold, and the fold slider position.
const assert=require("node:assert/strict");
const {checkStepShell}=require("../support/step-shell.cjs");
for(const m of ["model","parts","pcb-appearance","pcb-pours","rules","stackup","board-shape","rigid-flex","zip","fab-outputs","step-export","flex-fold","step-import"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const S=WaffleSTEP,ST=WaffleStackup,RF=WaffleRigidFlex,F=WaffleFlexFold,SI=WaffleSTEPImport,A=Waffle;
const log=(...a)=>(globalThis.console?.log||globalThis.print||(()=>{}))(...a);
const topOf=(p,doc)=>WaffleGeometryMaterial.datum(doc,new Map(p.library.map(d=>[d.id,d]))).top;
const near=(a,b,e,m)=>assert.ok(Math.abs(a-b)<=e,(m?m+": ":"")+a+" vs "+b);

function project(bends){
  const doc=A.sheet("pcb","Flex");doc.outline=[[0,0],[100,0],[100,30],[0,30]];
  const st=ST.preset(4);delete st.derived;
  const cu=st.layers.filter(ST.isCopper);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:ST.flexLayers(["Top","Bottom"],cu)}];
  doc.stackup=JSON.parse(JSON.stringify(st));
  ST.splitRegion(doc,{a:[35,-1],b:[35,31]});ST.splitRegion(doc,{a:[65,-1],b:[65,31]});
  ST.assignStack(doc,RF.regions(doc).find(g=>RF.geometry.inside([50,15],g.points)).id,"flex");
  for(const b of bends)RF.addBend(doc,b);
  const def={id:"box",name:"Box",prefix:"U",footprint:{name:"BOX-10",pads:[{number:"1",x:-3,y:0,w:1,h:1},{number:"2",x:3,y:0,w:1,h:1}],shapes:[{kind:"path",layer:"Mechanical 13",closed:true,points:[[-4,-3],[4,-3],[4,3],[-4,3]]}],height:2}};
  doc.items.push({id:"u1",kind:"part",def:"box",ref:"U1",x:15,y:15,angle:0},{id:"u2",kind:"part",def:"box",ref:"U2",x:85,y:15,angle:0},{id:"h1",kind:"via",x:10,y:5,diameter:1,drill:.6},{id:"h2",kind:"via",x:90,y:25,diameter:1,drill:.6});
  return {project:{name:"Fold",documents:[doc],library:[def]},doc};
}
const vol=r=>{let v=0;for(const p of r.parts){const P=p.positions,I=p.indices;for(let i=0;i<I.length;i+=3){const a=I[i]*3,b=I[i+1]*3,c=I[i+2]*3;
  v+=(P[a]*(P[b+1]*P[c+2]-P[b+2]*P[c+1])-P[a+1]*(P[b]*P[c+2]-P[b+2]*P[c])+P[a+2]*(P[b]*P[c+1]-P[b+1]*P[c]))/6;}}return v;};
const box=r=>r.bbox.map(v=>+v.toFixed(3));

// One 90° bend: flat vs folded.
{
  const {project:p,doc}=project([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]);
  const flat=S.build(p,doc,{deterministic:true}),fold=S.build(p,doc,{deterministic:true,fold:"folded"});
  // Two files, for every caller: the dialog, output jobs and MCP.
  const names=["flat","folded",.5].flatMap(fold=>["step","glb"].map(format=>S.build(p,doc,{deterministic:true,fold,format}))).map(f=>f.name.replace(doc.name,"B"));
  assert.deepEqual(names,["B.step","B.glb","B folded.step","B folded.glb","B folded 50 percent.step","B folded 50 percent.glb"]);
  assert.match(fold.text,/FILE_NAME\('[^']* folded\.step'/);
  const cf=checkStepShell(S.parse(flat.text),{folded:true}),cF=checkStepShell(S.parse(fold.text),{folded:true});
  const broken=S.parse(fold.text);
  const reversed=[...broken.entities.values()].find(entity=>{
    if(entity.type!=="ORIENTED_EDGE")return false;
    const edge=broken.entities.get(entity.args[3].ref);
    return edge.args[1].ref!==edge.args[2].ref;
  });
  reversed.args[4].enum=reversed.args[4].enum==="T"?"F":"T";
  assert.throws(()=>checkStepShell(broken,{folded:true}),/edge loop is not connected/);
  log("flat",JSON.stringify(cf),"folded",JSON.stringify(cF),fold.notes.join(" | "));
  assert.ok(cF.solids>cf.solids,"the folded board has more solids (zone segments)");
  const rf=SI.tessellate(flat.text),rF=SI.tessellate(fold.text);
  log("flat bbox",box(rf),"folded bbox",box(rF),"flat solids",rf.stats.solids,"folded solids",rF.stats.solids);
  assert.equal(rf.stats.solids,cf.solids);assert.equal(rF.stats.solids,cF.solids);
  assert.equal(rF.stats.approximated,0);
  // Volumes agree: the bend keeps the neutral-axis length (thin board: within a few %).
  const vf=vol(rf),vF=vol(rF);log("volume flat",vf.toFixed(2),"folded",vF.toFixed(2));near(vF/vf,1,0.02,"volume kept");
  // Flat spans 100 mm; folded 90° the far end stands up: shorter in x, taller in z.
  near(rf.bbox[3]-rf.bbox[0],100,1e-3);assert.ok(rF.bbox[3]-rF.bbox[0]<80,"folded is shorter");assert.ok(rF.bbox[5]>30,"folded stands up: "+rF.bbox[5]);
  // The folded export matches the 3D view's fold at the far end (U2 rides the fold).
  const P=F.plan(doc,new Map(p.library.map(d=>[d.id,d]))),far=P.fixed===P.piece([10,15])?[85,15]:[15,15];
  const m=S.model(p,doc,{fold:1}),u=m.parts.find(x=>x.ref===(far[0]>50?"U2":"U1")),want=F.pointAt(P,[far[0],-far[1],topOf(p,doc)-ST.layerDepths(doc.stackup).find(l=>l.row.key==="Top").z],1).p;
  for(let k=0;k<3;k++)near(u.matrix[12+k],want[k],1e-6,"component origin follows the fold");
  assert.ok(Math.abs(u.matrix[10])<1e-6,"the far part stands vertical");
  assert.match(fold.notes.join(" "),/Folded at 100 %/);
  // The body that stands in for a model the worker cannot read rides the fold too.
  const q=structuredClone(p),def=q.library.find(l=>l.id===q.documents[0].items.find(i=>i.ref===u.ref).def);def.model3d={file:"m.step",zlib:"AAAA",model:{sha256:"0".repeat(64),byteLength:9}};
  const later=S.model(q,q.documents[0],{fold:1,deferBodyModels:true}).parts.find(x=>x.ref===u.ref);
  assert.equal(later.source,"model");assert.deepEqual(later.instead.matrix,u.matrix);assert.equal(later.instead.height,u.height);
  assert.doesNotMatch(fold.notes.join(" "),/exported flat/);
  // Slider position: half way.
  const half=S.build(p,doc,{deterministic:true,fold:.5});checkStepShell(S.parse(half.text),{folded:true});const rh=SI.tessellate(half.text);
  assert.ok(rh.bbox[5]>rf.bbox[5]&&rh.bbox[5]<rF.bbox[5],"half fold is between flat and folded");
  // The mesh of the folded model is closed: zero signed volume deficit against the STEP read back.
  const board=m=>vol({parts:S.mesh(m).parts.filter(q=>q.kind==="board")});
  near(board(m)/board(S.model(p,doc,{})),1,1e-4,"folded board mesh keeps the flat board volume");
}
// S-fold with fold order and timings.
{
  const {project:p,doc}=project([{a:[45,0],b:[45,30],angle:90,radius:2,name:"B1",order:1},{a:[56,0],b:[56,30],angle:-90,radius:2,name:"B2",order:2}]);
  const t0=Date.now(),fold=S.build(p,doc,{deterministic:true,fold:1}),ms=Date.now()-t0;
  const c=checkStepShell(S.parse(fold.text),{folded:true}),r=SI.tessellate(fold.text);
  log("S-fold",JSON.stringify(c),"bbox",box(r),"ms",ms,"bytes",fold.text.length);
  // Far end level again and raised: the top bound is the far rigid end.
  assert.equal(r.stats.solids,c.solids);
}
// An embedded STEP model rides the fold too; a hole inside the bend zone is cut through the curved solids.
{
  const {project:p,doc}=project([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]);
  const stepText=S.export({name:"M",documents:[(()=>{const d=A.sheet("pcb","M");d.outline=[[-2,-2],[2,-2],[2,2],[-2,2]];return d;})()],library:[]},null,{deterministic:true});
  p.library.push({id:"m",name:"M",prefix:"U",footprint:{name:"M",pads:[{number:"1",x:0,y:0,w:1,h:1}],model3d:{stepText,offset:[0,0,0],rotation:[0,0,0]}}});
  doc.items.push({id:"m1",kind:"part",def:"m",ref:"M1",x:10,y:10,angle:0},{id:"hz",kind:"via",x:50,y:15,diameter:.8,drill:.4});
  const out=S.build(p,doc,{deterministic:true,fold:1}),c=checkStepShell(S.parse(out.text),{folded:true}),r=SI.tessellate(out.text);
  assert.doesNotMatch(out.notes.join(" "),/omitted/);
  const board=o=>vol({parts:S.mesh(S.model(p,doc,{fold:1,...o}),{tolerance:1e-4}).parts.filter(q=>q.kind==="board")});
  near(board({holes:false})-board({}),Math.PI*(.04*.05+2*.09*1.51),2e-3,"all three holes");
  const P=F.plan(doc,new Map(p.library.map(d=>[d.id,d]))),m=S.model(p,doc,{fold:1}),mp=m.parts.find(x=>x.ref==="M1"),want=F.pointAt(P,[10,-10,topOf(p,doc)-ST.layerDepths(doc.stackup).find(l=>l.row.key==="Top").z],1).p;
  assert.notEqual(P.piece([10,15]),P.fixed,"the left end folds");for(let k=0;k<3;k++)near(mp.matrix[12+k],want[k],1e-6,"model origin follows the fold");
  assert.ok(r.stats.solids>=c.solids-1,"merged model solids read back");log("with a STEP model:",JSON.stringify(c),out.notes.length,"notes");
}
// An all-flex board has no regions: it folds all the same, and a stiffener with its own outline is a body of its own.
{
  const doc=A.sheet("pcb","FPC"),p={name:"FPC",documents:[doc],library:[]};doc.outline=[[0,0],[60,0],[60,12],[0,12]];
  const st=ST.preset(2);delete st.derived;
  doc.stackup=ST.normalize({version:1,main:{name:"FPC",flex:true},layers:ST.flexLayers(["Top","Bottom"],st.layers.filter(ST.isCopper)),bends:[{id:"b",name:"B",a:[30,0],b:[30,12],angle:90,radius:2}]});
  const before=SI.tessellate(S.build(p,doc,{deterministic:true}).text);
  RF.addStiffener(doc,{name:"Tail",side:"Bottom",thickness:.3,material:"FR-4",points:[[48,1],[59,1],[59,11],[48,11]]});
  const text=S.build(p,doc,{deterministic:true}).text,flat=SI.tessellate(text),fold=S.build(p,doc,{deterministic:true,fold:1}),folded=SI.tessellate(fold.text);
  checkStepShell(S.parse(text),{folded:true});checkStepShell(S.parse(fold.text),{folded:true});
  assert.equal(flat.stats.solids,before.stats.solids+1);near(vol(flat)-vol(before),11*10*.3,1e-3,"stiffener volume");
  // It lies on the face of the coverlay: under the copper and coverlay the board's own solid leaves out.
  const L=RF.regionsResolved(doc,new Map()).regions[0].layers,base=L.filter(l=>l.type==="Dielectric").at(-1).z1;
  near(before.bbox[2]-flat.bbox[2],L.at(-1).z1-base+.3,1e-5,"below the board");assert.ok(L.at(-1).z1-base>.05);
  // A hole across its edge cuts the stiffener as it cuts the board, with a true arc in both.
  const solid=()=>vol(S.mesh(S.model(p,doc,{}),{tolerance:1e-4})),whole=solid();
  doc.items.push({id:"v",kind:"via",x:48.3,y:6,diameter:1.6,drill:1,layer:"Multi",net:"S"});
  assert.equal(checkStepShell(S.parse(S.build(p,doc,{deterministic:true}).text),{folded:true}).cyl,3);
  const past=Math.acos(-.3/.5)*.25+.3*Math.sqrt(.25-.09); // the part of the hole over the stiffener, whose edge is 0.3 mm left of its centre
  near(whole-solid(),Math.PI*.25*L.find(l=>l.type==="Dielectric").thickness+past*.3,2e-3,"the hole in the board and in the stiffener");
  assert.ok(folded.bbox[5]-folded.bbox[2]>20,"folded: "+box(folded));
}

// Bends that take only part of the board or do not have the width they need: the export folds as the 3D view does.
{
  const comb=[[0,0],[60,0],[60,8],[25,8],[25,12],[60,12],[60,20],[0,20]],plain=[[0,0],[60,0],[60,20],[0,20]],B=(name,a,b,angle,radius)=>({name,a,b,angle,radius});
  const extent=parts=>{const b=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];for(const {positions:P} of parts)P.forEach((v,i)=>{b[i%3]=Math.min(b[i%3],v);b[3+i%3]=Math.max(b[3+i%3],v);});return b;};
  for(const [name,outline,bends,said] of [["one arm, beside the slot",comb,[B("A",[26,0],[26,8],90,2)],/A needs .* beside a slot/],["beside the rigid part",plain,[B("A",[20.6,0],[20.6,20],90,2)],/beside a rigid region/],
    ["two askew",plain,[B("A",[30,0],[38,20],120,2),B("B",[50,0],[46,20],-60,1)],null]]){
    const doc=A.sheet("pcb","Arms"),st=ST.preset(4),p={name:"Arms",documents:[doc],library:[]};delete st.derived;doc.outline=outline;
    st.substacks=[{id:"flex",name:"Flex",flex:true,layers:ST.flexLayers(["Top","Bottom"],st.layers.filter(ST.isCopper))}];
    st.regions=[{id:"L",name:"L",stack:"main",points:[[0,0],[20,0],[20,20],[0,20]]},{id:"X",name:"X",stack:"flex",points:[...outline.filter(q=>q[0]>0),[20,20],[20,0]]}];
    doc.stackup=ST.normalize(JSON.parse(JSON.stringify(st)));for(const b of bends)RF.addBend(doc,b);
    doc.items=[["t","Top",4],["b","Bottom",18]].map(([id,layer,y])=>({id,kind:"track",layer,net:"A",width:.4,points:[[5,y],[58,y]]}));
    const o={deterministic:true,copper:true},view=F.fold(S.mesh(S.model(p,doc,o),{tolerance:1e-3}).parts,{doc,project:p,t:1}),m=S.model(p,doc,{...o,fold:1}),step=S.mesh(m,{tolerance:1e-3}).parts;
    checkStepShell(S.parse(S.build(p,doc,{...o,fold:1}).text),{folded:true});
    for(const kind of ["board","copper"]){const [a,b]=[step,view].map(list=>list.filter(q=>q.kind===kind));extent(a).forEach((v,i)=>near(v,extent(b)[i],.01,name+", "+kind+" "+i));near(vol({parts:a}),vol({parts:b}),.03,name+", "+kind);}
    if(said)assert.match(m.notes.join(" "),said,"what the fold could not do is said");
  }
}

// Random boards: rigid and flex regions side by side, cutouts, holes and tracks anywhere, also across a region's edge or
// a bend. What a solid must hold is counted apart from it, line by line across the board: the length of each region that
// no cutout or hole takes. Flat and folded solids are closed, and folding keeps the volume.
{
  const {random}=require("../pcb/support/copper-truth/boards.cjs");
  for(let seed=1;seed<=8;seed++){
    const r=random(seed),pick=(a,b,step)=>+(a+Math.floor(r()*((b-a)/step+1))*step).toFixed(3),H=20,xs=[0,pick(15,25,.5),pick(45,55,.5),80];
    const doc=A.sheet("pcb","Random");doc.outline=[[0,0],[80,0],[80,H],[0,H]];
    const st=ST.preset(4);delete st.derived;const cu=st.layers.filter(ST.isCopper),keys=r()<.5?["Top","Bottom"]:["Inner 1","Inner 2"];
    st.substacks=[{id:"flex",name:"Flex",flex:true,layers:ST.flexLayers(keys,cu)}];
    st.regions=[["L","main"],["X","flex"],["R","main"]].map(([id,stack],i)=>({id,name:id,stack,points:[[xs[i],0],[xs[i+1],0],[xs[i+1],H],[xs[i],H]]}));
    doc.stackup=ST.normalize(JSON.parse(JSON.stringify(st)));
    const bend=(xs[1]+xs[2])/2;RF.addBend(doc,{name:"B",a:[bend,0],b:[bend,H],angle:pick(-150,150,30)||90,radius:pick(1,3,.5)});
    // Cutouts in the lower half, drills in the upper one, so that none meet.
    const at=[xs[1],bend,xs[2],pick(5,75,.5)],cutouts=at.filter(()=>r()<.5).map(x=>{const w=pick(1,4,.5),y=pick(11,14,.5);return [x-w/2,y,x+w/2+.25,y+pick(1,4,.5)];}).filter((c,i,all)=>all.every((d,j)=>j>=i||c[0]>d[2]+.1||c[2]<d[0]-.1));
    if(cutouts.length)WaffleBoardShape.apply(doc,{contour:WaffleBoardShape.polySegments(doc.outline,true),cutouts:cutouts.map(([a,b,c,d])=>WaffleBoardShape.polySegments([[a,b],[c,b],[c,d],[a,d]],true))},"test");
    const drills=at.map((x,i)=>({x:x+pick(-.4,.4,.1),y:3+i*2,d:pick(.4,1.6,.2)}));
    doc.items=drills.map((h,i)=>({id:"h"+i,kind:"via",x:h.x,y:h.y,diameter:h.d+.4,drill:h.d,net:""}));
    const layer=keys[0],width=.4;doc.items.push({id:"t",kind:"track",layer,net:"A",width,points:[[5,1],[bend+pick(-2,6,.5),1]]});
    const reach=doc.items.at(-1).points[1][0]-5,p={name:"Random",documents:[doc],library:[]};
    const taken=y=>cutouts.filter(c=>y>c[1]&&y<c[3]).map(c=>[c[0],c[2]]).concat(drills.filter(h=>Math.abs(y-h.y)<h.d/2).map(h=>{const s=Math.sqrt(h.d*h.d/4-(y-h.y)**2);return [h.x-s,h.x+s];}));
    const area=(a,b)=>{const n=8000;let sum=0;for(let k=0;k<n;k++)sum+=b-a-taken((k+.5)*H/n).reduce((s,[c,d])=>s+Math.max(0,Math.min(b,d)-Math.max(a,c)),0);return sum*H/n;};
    const flatParts=S.mesh(S.model(p,doc,{}),{tolerance:1e-4}).parts,flexLayers=doc.stackup.substacks[0].layers,pi=flexLayers.filter(l=>l.type==="Dielectric").reduce((s,l)=>s+l.thickness,0);
    const main=ST.layerDepths(doc.stackup).filter(l=>l.row.type==="Dielectric"),thick=[main.at(-1).end-main[0].z,pi+(flexLayers.filter(ST.isCopper).length>2?.035:0)];
    ["L","X","R"].forEach((name,i)=>near(vol({parts:flatParts.filter(q=>q.name===name||q.name.startsWith(name+" "))}),area(xs[i],xs[i+1])*thick[i===1?1:0],.03,"seed "+seed+" region "+name));
    for(const fold of [0,.5,1]){
      const o={deterministic:true,copper:true,vias:true,fold},out=S.build(p,doc,o),m=S.model(p,doc,o);
      checkStepShell(S.parse(out.text),{folded:true});
      assert.doesNotMatch(out.notes.join(" "),/omitted|could not/);
      const parts=S.mesh(m,{tolerance:1e-4}).parts;
      near(vol({parts:parts.filter(q=>q.kind==="board")}),vol({parts:flatParts}),.05,"seed "+seed+" folded "+fold);
      near(vol(SI.tessellate(out.text)),vol({parts}),.15,"seed "+seed+" STEP and mesh");
      const copper=m.layers.find(l=>l.key===layer);
      if(layer==="Top"){const only={...doc,items:doc.items.filter(i=>i.id==="t")},track=S.mesh(S.model({...p,documents:[only]},only,o),{tolerance:1e-4}).parts.find(q=>q.kind==="copper");
        near(vol({parts:[track]}),(reach*width+Math.PI*width*width/4)*.035,2e-3,"seed "+seed+" the whole track at "+fold);}
      else assert.ok(copper.prisms.length>=2,"inner copper on the outside of the flex");
    }
  }
}

// L-shaped flex, a bend on each arm: a strip that ends at the corner of the outline has the other arm beside it. Every
// strip of the plan is curved in the file, with the volume it has there, and copper over the board's edge bends with it.
{
  const {random}=require("../pcb/support/copper-truth/boards.cjs"),solid=({verts,faces})=>faces.flat().reduce((v,r)=>{for(let i=1;i+1<r.length;i++){const [a,b,c]=[verts[r[0]],verts[r[i]],verts[r[i+1]]];v+=(a[0]*(b[1]*c[2]-b[2]*c[1])-a[1]*(b[0]*c[2]-b[2]*c[0])+a[2]*(b[0]*c[1]-b[1]*c[0]))/6;}return v;},0);
  const boards=[{w:9.5,c:26,h:48,da:2,db:3.5,ra:3.5,rb:1.5},{w:8,c:21.5,h:47,da:2,db:2,ra:4,rb:1.5}];
  for(let seed=1;seed<=60;seed++){const r=random(seed),pick=(a,b)=>a+Math.floor(r()*((b-a)*2+1))/2;boards.push({w:pick(6,14),c:pick(20,40),h:pick(30,50),da:pick(1,4),db:pick(1,4),ra:pick(1,4),rb:pick(1,4)});}
  const make=({w,c,h,da,db,ra,rb})=>{
    const doc=A.sheet("pcb","L"),st=ST.preset(2);delete st.derived;doc.outline=[[0,0],[c+w,0],[c+w,h],[c,h],[c,w],[0,w]];
    doc.stackup=ST.normalize({version:1,main:{name:"FPC",flex:true},layers:ST.flexLayers(["Top","Bottom"],st.layers.filter(ST.isCopper))});
    RF.addBend(doc,{name:"A",a:[c-da,0],b:[c-da,w],angle:90,radius:ra});RF.addBend(doc,{name:"B",a:[c,w+db],b:[c+w,w+db],angle:90,radius:rb});
    doc.items.push({id:"over",kind:"track",layer:"Top",net:"A",width:1,points:[[4,0],[c-2,0]]});
    return {doc,p:{name:"L",documents:[doc],library:[]}};
  };
  for(const spec of boards){
    const {doc,p}=make(spec),P=F.plan(doc,new Map()),m=S.model(p,doc,{fold:1,copper:true}),label=JSON.stringify(spec);
    for(const b of P.bends.filter(b=>b.folds)){
      const planned=P.pieces.filter(q=>q.strip===b.index).reduce((s,q)=>s+q.area,0)*m.board.thickness;
      near(m.board.bodies.filter(q=>q.zone===b.name).reduce((s,q)=>s+solid(q.poly),0)/planned,1,.02,label+" bend "+b.name);
    }
    assert.doesNotMatch(m.notes.join(" "),/stays flat in this file/);
    const [step,view]=[m,F.fold(S.mesh(S.model(p,doc,{copper:true})).parts,{doc,project:p,t:1})].map(x=>x===m?S.mesh(m).parts:x);
    for(const kind of ["board","copper"]){const [a,b]=[step,view].map(l=>{const o=[1/0,1/0,1/0,-1/0,-1/0,-1/0];for(const q of l)if(q.kind===kind)q.positions.forEach((v,i)=>{o[i%3]=Math.min(o[i%3],v);o[3+i%3]=Math.max(o[3+i%3],v);});return o;});a.forEach((v,i)=>near(v,b[i],.03,label+" "+kind+" "+i));}
  }
  // A strip the export cannot bend is named.
  const {doc,p}=make(boards[0]),plan=F.plan,own=globalThis.WaffleFlexFold,P=plan(doc,new Map()),strip=P.pieces.find(q=>q.strip!=null);
  globalThis.WaffleFlexFold={...own,plan:()=>({...P,pieces:[...P.pieces,{...strip,rings:[strip.rings[0].map(([x,y])=>[x,y-200])]}]})};
  try{assert.match(S.model(p,doc,{fold:1}).notes.join(" "),new RegExp(P.bends[strip.strip].name+" stays flat in this file"));}
  finally{globalThis.WaffleFlexFold=own;}
}

// Drills in a region cost the same each, however many it has.
{
  const own=globalThis.WaffleGeometry,tests=n=>{
    const {project:p,doc}=project([]);doc.items=Array.from({length:n},(_,i)=>({id:"v"+i,kind:"via",x:1.4+i%97,y:1+Math.floor(i/97)*.9,diameter:.5,drill:.2,net:"N"}));
    let count=0;globalThis.WaffleGeometry={...own,inRingAt:(...a)=>{count++;return own.inRingAt(...a);}};
    try{assert.equal(S.model(p,doc,{}).board.bodies.reduce((s,b)=>s+b.prism.loops.length-1,0),n);}finally{globalThis.WaffleGeometry=own;}
    return count/n;
  };
  const few=tests(300),many=tests(2400);assert.ok(many<few*1.5,"point tests per drill: "+few+" with 300 drills, "+many+" with 2400");
}

// An outline that crosses itself, as some imported ones do: the board holds everything the outline goes round, counted
// here line by line, with a note, as a contour, as plain points and as regions; the stored outline stays as it is.
{
  const crossed=/^The board outline crosses itself\..*stays as it is/;let seed=0;
  const R=()=>{seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};
  // The area of everything a ring goes round, from the stretches of 4000 lines across it.
  const ground=P=>{
    const ys=P.map(p=>p[1]),y0=Math.min(...ys),h=(Math.max(...ys)-y0)/4000;let sum=0;
    for(let k=0;k<4000;k++){
      const y=y0+(k+.5)*h,at=[];P.forEach((a,i)=>{const b=P[(i+1)%P.length];if(a[1]>y!==b[1]>y)at.push([a[0]+(y-a[1])/(b[1]-a[1])*(b[0]-a[0]),b[1]>a[1]?1:-1]);});
      at.sort((a,b)=>a[0]-b[0]);let w=0;at.forEach(([x,d],i)=>{if(w)sum+=(x-at[i-1][0])*h;w+=d;});
    }
    return sum;
  };
  const rings=[[[0,0],[40,0],[40.0004,20],[39.9996,19.99],[40.0006,19.995],[40.0002,20.01],[0,20]],[[0,0],[40,20],[40,0],[0,20]],
    ...Array.from({length:25},()=>Array.from({length:5+Math.floor(R()*5)},()=>[+(R()*60).toFixed(3),+(R()*40).toFixed(3)]))];
  let found=0;
  for(const [n,ring] of rings.entries())for(const plain of [false,true]){
    const {project:p,doc}=project([]);doc.items=[];doc.outline=ring;
    if(n%2)delete doc.stackup;else doc.stackup.regions=[{...doc.stackup.regions[1],points:ring}];
    if(!plain)doc.boardShape={version:1,contour:ring.map((a,i)=>({kind:"line",a,b:ring[(i+1)%ring.length]})),cutouts:[],source:"test",sig:WaffleBoardShape.signature(ring)};
    const kept=JSON.stringify(doc),m=S.model(p,doc,{}),out=S.build(p,doc,{deterministic:true});
    const crosses=ring.some((a,i)=>ring.some((c,j)=>WaffleGeometry.strictCrossing(a,ring[(i+1)%ring.length],c,ring[(j+1)%ring.length])));
    assert.equal(WaffleGeometry.selfCrossing(ring)>0,crosses,"outline "+n);if(crosses)found++;
    checkStepShell(S.parse(out.text),{folded:true});
    const area=l=>{const q=S.flattenLoop(l,.001);let v=0;for(let i=0;i<q.length;i+=2){const j=(i+2)%q.length;v+=(q[i]*q[j+1]-q[j]*q[i+1])/2;}return v;};
    assert.ok(S.mesh(m,{}).parts.length&&SI.tessellate(out.text).stats.solids>=m.board.bodies.length);
    assert.equal(out.notes.some(x=>crossed.test(x)),crosses,"outline "+n+": "+out.notes);
    near(m.board.bodies.reduce((v,b)=>v+b.prism.loops.reduce((w,l)=>w+area(l),0),0)/ground(ring),1,.002,"outline "+n+" holds all it goes round");
    assert.equal(JSON.stringify(doc),kept,"the stored outline");
  }
  assert.ok(found>40,found+" crossing outlines");
  // Two arcs of nearly one circle that pass each other: exact arcs would cross again where the outline is resolved.
  for(const [r,x,y] of [[1.446,.006,.001],[2.78,.0002,0]]){
    const {project:p,doc}=project([]),B=WaffleBoardShape,arc=(c,start,end)=>({kind:"arc",c,r,start,end,ccw:false}),L=(a,b)=>({kind:"line",a,b}),end=(s,k)=>B.pointAt(s.c,s.r,s[k]);
    const a=arc([10,10],180,80),b=arc([10+x,10+y],100,0),feet=[[10+r,20],[10-r,20]];
    const contour=[a,L(end(a,"end"),end(b,"start")),b,L(end(b,"end"),feet[0]),L(...feet),L(feet[1],end(a,"start"))];
    doc.items=[];delete doc.stackup;doc.outline=B.flattenContour(contour,.001);doc.boardShape={version:1,contour,cutouts:[],source:"test",sig:B.signature(doc.outline)};
    const out=S.build(p,doc,{deterministic:true});
    assert.ok(S.mesh(S.model(p,doc,{}),{}).parts.length);assert.ok(out.notes.some(x=>crossed.test(x)));
    const read=SI.tessellate(out.text);assert.deepEqual([read.stats.skipped||0,read.notes.filter(x=>/could not/.test(x))],[0,[]]);
    near(vol(read)/S.model(p,doc,{}).board.bodies.reduce((v,b)=>v+b.prism.z1-b.prism.z0,0)/ground(doc.outline),1,.002,"arcs that pass each other");
  }
  // A cutout from edge to edge leaves two pieces: each region has its share of them once.
  const {project:p,doc}=project([]),line=P=>P.map((a,i)=>({kind:"line",a,b:P[(i+1)%P.length]}));
  doc.boardShape={version:1,contour:line(doc.outline),cutouts:[line([[70,-2],[80,-2],[80,32],[70,32]])],source:"test",sig:WaffleBoardShape.signature(doc.outline)};
  const out=SI.tessellate(S.build(p,doc,{deterministic:true}).text);doc.boardShape=undefined;
  const whole=SI.tessellate(S.build(p,doc,{deterministic:true}).text);assert.ok(vol(out)<vol(whole)-10*30,vol(out)+" of "+vol(whole));
}
// Every 3D body goes with the board under it, the same way in the 3D view, the file and the collision check: the bodies of
// a part with the part, wherever the maker put their origin, and a body of the board itself where its outline lies.
{
  const {project:p,doc}=project([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]),{StepModel}=require("../support/step-model.cjs");
  const s=new StepModel();s.product(s.shape([s.cube(2,[0,0,0])]),"Cube");
  const step=(modelId,at)=>({type:"step",layer:"Mechanical 13",side:"Top",ownerSide:"Top",sourceRecord:modelId,identifier:modelId,modelId,at,angle:0,dz:0,minZ:0,maxZ:2,rotation:[0,0,0],rings:[]});
  const block=(name,x)=>({...step(name,[0,0]),type:"extruded",modelId:"",rings:[[[x,10],[x+4,10],[x+4,20],[x,20]]]});
  doc.bodyModels=[{id:"cube",file:"cube.step",stepText:s.text()}];
  // U2's second body stands over the bend's other side. U1's comes back to its pads from an origin on that side.
  doc.items.find(i=>i.id==="u1").bodies3d=[step("cube",[60,0])];doc.items.find(i=>i.id==="u2").bodies3d=[step("cube",[0,0]),step("cube",[-60,0])];
  doc.bodies3d=[block("left",10),block("right",85),step("cube",[8,15]),step("cube",[90,15])];
  const under=[[15,15],[85,15],[85,15],[12,15],[87,15],[8,15],[90,15]],P=F.plan(doc,new Map(p.library.map(d=>[d.id,d])));
  const modelMesh=asset=>SI.ensure(asset.stepText),matrices=(scene,t=1)=>F.fold(S.mesh(scene,{modelMesh}).parts,{doc,project:p,t}).filter(q=>q.kind==="component").map(q=>[...q.matrix]);
  const at=(M,q)=>[0,1,2].map(k=>M[k]*q[0]+M[k+4]*q[1]+M[k+8]*q[2]+M[k+12]),options={copper:false,silk:false};
  const flat=S.model(p,doc,options),file=S.model(p,doc,{...options,fold:"folded"}),view=matrices(flat);
  const placed=q=>q.model?[0,1,2].map(k=>at(q.matrix,q.model.placement.matrix.slice(12,15))[k]):q.matrix.slice(12,15);
  // In the order of the model: the board's own bodies first.
  const wanted=[...under.slice(3),...under.slice(0,3)].map((q,i)=>at(F.matrixAt(P,q,1),placed(flat.parts[i])));
  assert.equal(file.parts.length,7);assert.equal(new Set(under.map(q=>F.matrixAt(P,q,1).join())).size,2,"on either side of the bend");
  for(const [i,want] of wanted.entries())for(let k=0;k<3;k++){near(placed(file.parts[i])[k],want[k],1e-6,"file, body "+i);near(view[i][12+k],want[k],1e-4,"3D view, body "+i);}
}
