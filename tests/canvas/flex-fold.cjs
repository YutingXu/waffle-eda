"use strict";
// Rigid-flex folding for the 3D view (flex-fold.js): the fold tree from the fixed region,
// the cylinder mapping of a bend zone (arc length kept), rigid motion past the zone, fold
// order, mesh slicing, and folding a real STEP mesh with components.
const assert=require("node:assert/strict");
for(const m of ["model","parts","pcb-appearance","pcb-pours","rules","stackup","board-shape","rigid-flex","zip","fab-outputs","step-export","flex-fold"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const S=WaffleStackup,RF=WaffleRigidFlex,F=WaffleFlexFold,A=Waffle;
const near=(a,b,e=1e-6,m)=>assert.ok(Math.abs(a-b)<=e,(m?m+": ":"")+a+" vs "+b);
const dist=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1],p[2]-q[2]);

// The template layout: rigid | flex | rigid, a bend across the middle of the flex.
function board(bends){
  const doc=A.sheet("pcb","Flex");doc.outline=[[0,0],[100,0],[100,30],[0,30]];
  const st=S.preset(4);delete st.derived;
  const cu=st.layers.filter(S.isCopper);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S.flexLayers(["Top","Bottom"],cu)}];
  doc.stackup=JSON.parse(JSON.stringify(st));
  S.splitRegion(doc,{a:[35,-1],b:[35,31]});S.splitRegion(doc,{a:[65,-1],b:[65,31]});
  S.assignStack(doc,RF.regions(doc).find(g=>RF.geometry.inside([50,15],g.points)).id,"flex");
  // Make the left end the bigger rigid region, so it is the fixed one.
  for(const b of bends)RF.addBend(doc,b);
  return doc;
}
{
  const doc=board([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]),T=S.thickness(doc,new Map());
  const P=F.plan(doc,new Map(),{thickness:T});
  assert.deepEqual(P.notes,[]);
  assert.equal(P.bends[0].folds,true);assert.equal(P.groups,1);
  // The fixed piece is a rigid end; the far end's chain holds the bend.
  const left=P.piece([10,15]),right=P.piece([90,15]);
  assert.ok(left&&right&&left!==right);
  const fixedLeft=P.fixed===left;
  assert.equal((fixedLeft?left:right).chain.length,0);assert.deepEqual((fixedLeft?right:left).chain.map(b=>b.name),["B1"]);
  const far=fixedLeft?90:10,sgn=fixedLeft?1:-1,b=P.bends[0],hw=b.width/2,z0=b.zUp;
  near(b.width,(3+b.thickness/2)*Math.PI/2,1e-12,"zone = arc length of the neutral axis");const Rn=3+b.thickness/2;
  // t = 0 is flat; t = 1 folds the far end straight up (90°), centre of curvature at the zone start.
  const flat=F.pointAt(P,[far,-15,z0],0).p;near(flat[0],far);near(flat[2],z0);
  const up=F.pointAt(P,[far,-15,z0],1).p,s=Math.abs(far-50);
  near(up[0],50+sgn*(-hw+Rn),1e-6,"x after a 90° fold");near(up[2],z0+Rn+s-hw,1e-6,"z after a 90° fold");near(up[1],-15);
  // The face on the inside of the fold bends to the radius that was entered.
  const face=x=>F.pointAt(P,[x,-15,z0+b.thickness/2],1).p,[p0,p1,p2]=[-.4,0,.4].map(k=>face(50+sgn*hw*k)),la=dist(p0,p1),lb=dist(p1,p2),lc=dist(p0,p2),sh=(la+lb+lc)/2;
  near(la*lb*lc/(4*Math.sqrt(sh*(sh-la)*(sh-lb)*(sh-lc))),3,1e-6,"inside radius");
  // Rigid past the zone: distances between far-end points are kept.
  const q1=[far,-5,z0+.1],q2=[far-sgn*10,-25,z0-.1];
  near(dist(F.pointAt(P,q1,1).p,F.pointAt(P,q2,1).p),dist(q1,q2),1e-6,"rigid motion");
  // The neutral axis keeps its length through the zone.
  let L=0,prev=null;for(let k=0;k<=200;k++){const x=50-sgn*hw+sgn*b.width*k/200,p=F.pointAt(P,[x,-15,z0],1).p;if(prev)L+=dist(prev,p);prev=p;}
  near(L,b.width,1e-3,"arc length kept");
  // The fixed side does not move; the near half of the zone starts curving.
  const fixedPt=[100-far,-15,z0+.2];assert.deepEqual(F.pointAt(P,fixedPt,1).p.map(v=>+v.toFixed(9)),fixedPt.map(v=>+v.toFixed(9)));
  assert.ok(F.pointAt(P,[50-sgn*hw*.5,-15,z0],1).p[2]>z0+1e-4,"root half of the zone bends");
  // A negative angle folds toward the bottom.
  doc.stackup.bends[0].angle=-90;S.touch(doc);
  const P2=F.plan(doc,new Map(),{thickness:T});near(F.pointAt(P2,[far,-15,z0],1).p[2],z0-Rn-s+hw,1e-6,"fold down");
  // Component matrix: the fold at the part origin.
  doc.stackup.bends[0].angle=90;S.touch(doc);
  const M=F.matrixAt(F.plan(doc,new Map(),{thickness:T}),[far,15],1);
  near(M[2]*far+M[6]*-15+M[14],F.pointAt(P,[far,-15,0],1).p[2],1e-6,"matrix moves the part origin with the board");
  near(M[8]*M[8]+M[9]*M[9]+M[10]*M[10],1,1e-9,"rotation");
}
// Two bends with fold order: the second group waits for the first.
{
  const doc=board([{a:[45,0],b:[45,30],angle:90,radius:2,name:"B1"},{a:[56,0],b:[56,30],angle:-90,radius:2,name:"B2"}]);
  doc.stackup.bends[0].order=1;doc.stackup.bends[1].order=2;
  doc.stackup=S.normalize(doc.stackup);
  assert.deepEqual(doc.stackup.bends.map(b=>b.order),[1,2],"fold order is stored");
  const P=F.plan(doc,new Map(),{});
  assert.equal(P.groups,2);
  const st=F.stateOf(P,.5);assert.ok(st[P.bends.findIndex(b=>b.name==="B1")],"first group folded at t=.5");assert.equal(st[P.bends.findIndex(b=>b.name==="B2")],null,"second waits");
  const far=P.fixed===P.piece([10,15])?95:5,pc=P.piece([far,15]);
  assert.equal(pc.chain.length,2,"far end moves with both bends");
  // B1 up 90° then B2 down 90°: the far end ends parallel to the base, raised.
  const a=F.pointAt(P,[far,-10,1],1).p,c=F.pointAt(P,[far+(far>50?-5:5),-10,1],1).p;
  near(a[2],c[2],1e-6,"far end level again");
  assert.ok(Math.abs(a[2]-1)>5,"far end offset by the S-fold: "+a[2]);
}
// Bend lines that do not cut across cannot fold.
{
  const doc=board([{a:[50,5],b:[50,25],angle:90,radius:3,name:"Short"}]);
  const P=F.plan(doc,new Map(),{});
  assert.equal(P.bends[0].folds,false);assert.match(P.notes.join(" "),/does not cut across|not on a path/);
  assert.equal(F.stateOf(P,1)[0],null);
}
// Slicing keeps area and adds vertices in the zone.
{
  const mesh={positions:new Float32Array([0,0,0,10,0,0,10,10,0,0,10,0]),normals:new Float32Array([0,0,1,0,0,1,0,0,1,0,0,1]),indices:new Uint32Array([0,1,2,0,2,3])};
  const out=F.slice(mesh,[{nx:1,ny:0,d:3},{nx:1,ny:0,d:6}]);
  let area=0;for(let i=0;i<out.indices.length;i+=3){const P=k=>[out.positions[k*3],out.positions[k*3+1]],[a,b,c]=[P(out.indices[i]),P(out.indices[i+1]),P(out.indices[i+2])];area+=Math.abs((b[0]-a[0])*(c[1]-a[1])-(c[0]-a[0])*(b[1]-a[1]))/2;}
  near(area,100,1e-4,"slicing keeps area");assert.ok(out.indices.length/3>=6);
  for(let i=0;i<out.indices.length;i+=3){const xs=[0,1,2].map(k=>out.positions[out.indices[i+k]*3]);assert.ok(!(Math.min(...xs)<3-1e-5&&Math.max(...xs)>3+1e-5),"no triangle straddles a cut");}
}
// Folding a real mesh: board bodies curve, components follow.
{
  const project=A.project("Fold"),doc=board([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]);
  const fp={id:"fp",name:"R",footprint:{shapes:[],pads:[{x:-1,y:0,w:.8,h:.8,number:"1",shape:"rect",layer:"Top"},{x:1,y:0,w:.8,h:.8,number:"2",shape:"rect",layer:"Top"}]}};
  project.library.push(fp);project.documents.push(doc);
  doc.items.push({id:"R1",kind:"part",def:"fp",ref:"R1",value:"",x:10,y:15,angle:0,pinNets:{}},{id:"R2",kind:"part",def:"fp",ref:"R2",value:"",x:90,y:15,angle:0,pinNets:{}});
  const model=WaffleSTEP.model(project,doc,{copper:true,silk:false}),meshed=WaffleSTEP.mesh(model,{tolerance:.02});
  const t0=Date.now(),folded=F.fold(meshed.parts,{doc,project,thickness:model.board.thickness,t:1}),ms=Date.now()-t0;
  assert.equal(folded.length,meshed.parts.length);
  const zmax=parts=>Math.max(...parts.filter(p=>p.kind==="board").map(p=>{let m=-Infinity;for(let i=2;i<p.positions.length;i+=3)m=Math.max(m,p.positions[i]);return m;}));
  assert.ok(zmax(meshed.parts)<model.board.thickness+.1,"flat board");
  assert.ok(zmax(folded)>40,"folded end stands up: "+zmax(folded));
  const flexBody=folded.find((p,i)=>p.kind==="board"&&p.positions.length>meshed.parts[i].positions.length);
  assert.ok(flexBody,"the flex body was sliced across the zone");
  const comps=folded.filter(p=>p.kind==="component"),moved=comps.filter((c,i)=>Math.abs(c.matrix[14]-meshed.parts.filter(p=>p.kind==="component")[i].matrix[14])>1);
  assert.equal(moved.length,1,"one component rides the folded end");
  assert.equal(F.fold(meshed.parts,{doc,project,thickness:model.board.thickness,t:0}),meshed.parts,"t=0 returns the flat parts");
  // A second fold reuses the sliced geometry.
  const t1=Date.now();F.fold(meshed.parts,{doc,project,thickness:model.board.thickness,t:.5});
  console.log("fold "+ms+" ms first, "+(Date.now()-t1)+" ms again");
}
// ---- a board installed in a product (one flat region, stable ids, poses between any two places)
{
  const defs=new Map(),big=()=>board([{a:[45,0],b:[45,30],angle:70,radius:3,order:1,name:"B1"},{a:[56,0],b:[56,30],angle:-110,radius:2,order:2,name:"B2"}]);
  const doc=big(),T=S.thickness(doc,defs),at=p=>RF.regions(doc).find(g=>RF.geometry.inside(p,g.points)).id,L=at([10,15]),R=at([90,15]);
  const plan=d=>F.plan(d,defs,{thickness:T}),flat=(d,xy)=>F.chainAt(plan(d),xy).length===0;
  assert.ok(flat(doc,[10,15])||flat(doc,[90,15]));
  // Where a contact lies from a datum: the same whichever region stays flat, so a product can place the board by any datum.
  const inverse=m=>{const r=[m[0],m[4],m[8],m[1],m[5],m[9],m[2],m[6],m[10]],o=new Array(16).fill(0);for(let c=0;c<3;c++)for(let i=0;i<3;i++)o[c*4+i]=r[c*3+i];
    for(let i=0;i<3;i++)o[12+i]=-(o[i]*m[12]+o[4+i]*m[13]+o[8+i]*m[14]);o[15]=1;return o;};
  const times=(a,b)=>Array.from({length:16},(_,k)=>[0,1,2,3].reduce((n,i)=>n+a[i*4+k%4]*b[(k>>2)*4+i],0));
  const from=(d,datum,contact,t)=>{const P=plan(d);return times(inverse(F.matrixAt(P,datum,t)),F.matrixAt(P,contact,t));};
  const pairs=[[[10,15],[90,5]],[[90,15],[10,20]],[[50.5,15],[95,8]],[[5,5],[50.5,20]]],poses=t=>pairs.map(([a,b])=>from(doc,a,b,t));
  for(const t of [.3,.5,.8,1]){
    RF.fixRegion(doc,L,true,defs);assert.ok(flat(doc,[10,15])&&!flat(doc,[90,15]));const left=poses(t);
    RF.fixRegion(doc,R,true,defs);assert.ok(flat(doc,[90,15])&&!flat(doc,[10,15]));const right=poses(t);
    left.forEach((m,i)=>m.forEach((v,k)=>near(v,right[i][k],1e-6,"pair "+i+" at "+t)));
  }
  // The choice is one rigid region, and is kept by the file, a split, a merge and a new outline that makes another region larger.
  assert.deepEqual(RF.regions(doc).filter(g=>g.fixed).map(g=>g.id),[R]);
  assert.throws(()=>RF.fixRegion(doc,at([50,15]),true,defs),/is flexible\. Choose a rigid region/);
  assert.deepEqual(S.normalize(JSON.parse(JSON.stringify(doc.stackup))).regions,doc.stackup.regions);
  const grown=structuredClone(doc);grown.outline=[[-80,0],[100,0],[100,30],[-80,30]];
  assert.ok(flat(grown,[90,15])&&!flat(grown,[-40,15]),"a later revision of the board stays the same way round");
  const cut=RF.splitRegion(doc,{a:[80,0],b:[80,30]},{defs});assert.equal(RF.regions(doc).filter(g=>g.fixed).length,1);
  RF.mergeRegions(doc,[cut.created[0],R],defs);assert.equal(RF.regions(doc).filter(g=>g.fixed).length,1);
  RF.fixRegion(doc,RF.regions(doc).find(g=>g.fixed).id,false,defs);assert.ok(!RF.regions(doc).some(g=>g.fixed));
  // An id is never given out again, and a piece the outline cuts off has the same id on every read.
  const first=RF.addBend(doc,{a:[50,0],b:[50,30],radius:3}).id;RF.removeBend(doc,first);assert.notEqual(RF.addBend(doc,{a:[50,0],b:[50,30],radius:3}).id,first);
  const notch=big();notch.outline=[[0,0],[80,0],[80,20],[84,20],[84,0],[100,0],[100,30],[0,30]];
  assert.deepEqual(RF.regions(notch).map(g=>g.id),RF.regions(structuredClone(notch)).map(g=>g.id));
  // Two installed copies fold by different amounts, and boards of two projects that share an id stay apart.
  const twin=structuredClone(doc);twin.stackup.bends[0].angle=20;S.touch(twin);
  const x=(d,t)=>F.pointAt(plan(d),flat(d,[10,15])?[90,-15,0]:[10,-15,0],t).p,before=x(doc,1);x(twin,1);assert.notDeepEqual(x(twin,1),before);x(doc,.4);assert.deepEqual(x(doc,1),before);
}
console.log("flex-fold ok");
