"use strict";
// Rigid-flex folding for the 3D view (flex-fold.js): the fold tree from the fixed region,
// the cylinder mapping of a bend zone (arc length kept), rigid motion past the zone, fold
// order, mesh slicing, and folding a real STEP mesh with components. Random boards are checked
// against a reference that carries a frame along the arms, and for tears and bent rigid parts.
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
// The first fold asks each vertex for its piece: it looks at the edges near it, not at the whole outline.
{
  const G=globalThis.WaffleGeometry,W=globalThis.Waffle,looks=n=>{
    const doc=board([{a:[50,-1],b:[50,31],angle:90,radius:3,name:"B"}]),wave=k=>+(100*k/n).toFixed(4);
    doc.outline=[...Array.from({length:n+1},(_,k)=>[wave(k),k%2*.05]),...Array.from({length:n+1},(_,k)=>[wave(n-k),30+k%2*.05])];
    const project={name:"Wave",documents:[doc],library:[]},parts=WaffleSTEP.mesh(WaffleSTEP.model(project,doc,{})).parts;F.plan(doc,new Map());
    let count=0;
    globalThis.WaffleGeometry={...G,inRingAt:(x,y,r)=>{count+=r.length;return G.inRingAt(x,y,r);},crosses:(...a)=>{count++;return G.crosses(...a);}};
    globalThis.Waffle={...W,nearSegment:(...a)=>{count++;return W.nearSegment(...a);}};
    try{const vertices=F.fold(parts,{doc,project,t:1}).reduce((v,p)=>v+p.positions.length/3,0);return count/vertices;}finally{globalThis.WaffleGeometry=G;globalThis.Waffle=W;}
  };
  const few=looks(100),many=looks(800);assert.ok(few>0&&many<60,"edges looked at for each vertex: "+few+" on 200 points, "+many+" on 1600");
}
// Folding a real mesh: board bodies curve, components follow.
{
  const project=A.project("Fold"),doc=board([{a:[50,0],b:[50,30],angle:90,radius:3,name:"B1"}]);
  const fp={id:"fp",name:"R",footprint:{shapes:[{kind:"path",style:"package",closed:true,points:[[-1,-.5],[1,-.5],[1,.5],[-1,.5]]}],pads:[{x:-1,y:0,w:.8,h:.8,number:"1",shape:"rect",layer:"Top"},{x:1,y:0,w:.8,h:.8,number:"2",shape:"rect",layer:"Top"}]}};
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
// ---- random tree-shaped boards (U, J, T, S, combs) at any angle, with straight and oblique bends
{
  const defs=new Map(),PP=WafflePolygonPour,{point,direction}=WaffleGeometry.affine3D,gap=(u,v)=>Math.hypot(u[0]-v[0],u[1]-v[1],u[2]-v[2]);
  let s0=0;const rnd=()=>{s0=(s0*1103515245+12345)&0x7fffffff;return s0/0x7fffffff;},r=(a,b)=>a+(b-a)*rnd(),mm=v=>Math.round(v*100)/100,pick=a=>a[Math.floor(rnd()*a.length)];
  // Square nodes on a lattice joined by arms as wide as they are; ends and some others are rigid. In a crowded board
  // the bends have any radius, lie anywhere in their arm or have a neighbour; else every bend fits its arm.
  function tree(n,crowded){
    s0=n*104729+7;rnd();rnd();
    const pitch=crowded?mm(r(12,30)):30,W=2*mm(pitch*(crowded?r(.3,.97):r(.25,.45))/2),turn=r(0,2*Math.PI),nodes=[[1,1]],arms=[],count=3+Math.floor(r(0,6)),half=W/2;
    const T=p=>[p[0]*Math.cos(turn)-p[1]*Math.sin(turn),p[0]*Math.sin(turn)+p[1]*Math.cos(turn)];
    for(let k=0;k<200&&nodes.length<count;k++){const p=pick(nodes),d=pick([[1,0],[-1,0],[0,1],[0,-1]]),q=[p[0]+d[0],p[1]+d[1]];if(q.every(v=>v>=0&&v<3)&&!nodes.some(v=>v[0]===q[0]&&v[1]===q[1])){nodes.push(q);arms.push({p,q});}}
    const box=(...ps)=>{const [x,y,X,Y]=[0,1,2,3].map(k=>mm((k<2?Math.min:Math.max)(...ps.map(p=>p[k&1]))*pitch+(k<2?-half:half)));return [[x,y],[X,y],[X,Y],[x,Y]];},clean=ring=>ring.map(p=>p.map(mm));
    const shape=PP.union(arms.map(a=>box(a.p,a.q))),hard=nodes.filter(p=>arms.filter(a=>a.p===p||a.q===p).length===1||rnd()<.2);
    if(shape.length!==1||shape[0].holes.length)return null; // the arms close a ring
    const doc=A.sheet("pcb","Tree"),st=S.preset(4),outline=clean(shape[0].outline);delete st.derived;
    st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S.flexLayers(["Top","Bottom"],st.layers.filter(S.isCopper))}];
    st.regions=[...hard.map((p,i)=>({id:"R"+i,name:"R"+i,stack:"main",points:box(p).map(T)})),...PP.difference([outline],hard.map(p=>box(p))).map((f,i)=>({id:"F"+i,name:"F"+i,stack:"flex",points:clean(f.outline).map(T)}))];
    doc.outline=outline.map(T);doc.stackup=S.normalize(JSON.parse(JSON.stringify(st)));
    for(const [i,a] of arms.entries())if(rnd()<.7){
      const level=a.p[1]===a.q[1]?0:1,len=pitch-W,skew=rnd()<.5?0:r(-.25,.25)*Math.min(W,len),room=len-Math.abs(skew),radius=crowded?r(.2,9):r(.1,.7)*room/Math.PI-.1,line=shift=>{
        const c=[0,1].map(k=>(a.p[k]+a.q[k])/2*pitch),e=[-1,1].map(k=>{const p=c.slice();p[level]+=shift+k*skew/2;p[1-level]+=k*half;return T(p);});return {a:e[0],b:e[1]};};
      if(!(radius>.02))continue;
      const shift=crowded?r(-.45,.45)*room:0;
      a.bend=RF.addBend(doc,{...line(shift),angle:r(20,180)*(rnd()<.5?-1:1),radius,...(rnd()<.3?{order:1+Math.floor(r(0,3))}:null)},defs).id;
      if(crowded&&rnd()<.25)RF.addBend(doc,{...line(shift+r(.5,6)),angle:r(20,120),radius:r(.2,4)},defs);
    }
    return RF.regionsResolved(doc,defs).bends.length?{doc,nodes,arms,hard,W,at:p=>T([p[0]*pitch,p[1]*pitch]),corners:p=>box(p).map(v=>T([0,1].map(k=>p[k]*pitch+(v[k]-p[k]*pitch)*.99))),pitch}:null;
  }
  // The reference knows which arm has which bend, not where the board is cut: it walks from node p to node q in
  // small steps and turns about the bend line by angle / width for every millimetre it moves across it.
  function walk({nodes,arms,at,pitch},bends,p,q,been=[p]){
    const M=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];if(p===q)return M;
    const spin=(M,n,a)=>{const c=Math.cos(a),s=Math.sin(a),K=[n[1],-n[0]],e=[[1,0,0],[0,1,0],[0,0,1]].map(v=>{const k=K[0]*v[0]+K[1]*v[1],x=[K[1]*v[2],-K[0]*v[2],K[0]*v[1]-K[1]*v[0]];return direction(M,v.map((w,i)=>w*c+x[i]*s+(i<2?K[i]*k*(1-c):0)));});return [...e[0],0,...e[1],0,...e[2],0,M[12],M[13],M[14],1];};
    for(const a of arms){
      const w=a.p===p?a.q:a.q===p?a.p:null;if(!w||been.includes(w))continue;
      const rest=walk({nodes,arms,at,pitch},bends,w,q,[...been,w]);if(!rest)continue;
      const [x,y]=[at(p),at(w)],dir=[(y[0]-x[0])/pitch,(x[1]-y[1])/pitch,0],b=bends.find(b=>b.id===a.bend);let N=M;
      const run=L=>{N=[...N.slice(0,12),...point(N,dir.map(v=>v*L)),1];};
      if(b){
        const n=[b.axis.normal[0],-b.axis.normal[1]],v=dir[0]*n[0]+dir[1]*n[1],s=(x[0]-b.a[0])*n[0]-(x[1]-b.a[1])*n[1],start=(-Math.sign(v)*b.width/2-s)/v,L=b.width/Math.abs(v),k=300,a=b.angle*Math.PI/180/b.width*v*L/k/2;
        run(start);for(let i=0;i<k;i++){N=spin(N,n,a);run(L/k);N=spin(N,n,a);}run(pitch-start-L);
      }else run(pitch);
      return Array.from({length:16},(_,k)=>[0,1,2,3].reduce((t,i)=>t+N[i*4+k%4]*rest[(k>>2)*4+i],0));
    }
    return null;
  }
  let compared=0,narrowed=0;
  for(let n=0;n<60;n++){
    const B=tree(n,false);if(!B)continue;
    const {doc,nodes,hard,at,W}=B,bends=RF.regionsResolved(doc,defs).bends;
    // Whichever region stays flat, two places lie from each other as the reference says.
    for(const fixed of new Set([0,hard.length-1])){
      RF.fixRegion(doc,"R"+fixed,true,defs);const P=F.plan(doc,defs),hits=F.through(P,1),thick=RF.regionsResolved(doc,defs).regions.map(g=>g.thickness);
      // A tree may fold into itself: that alone is noted, and the two places named do meet.
      assert.deepEqual(P.notes.filter(t=>!/passes through itself/.test(t)),[],"tree "+n);assert.equal(P.notes.length,hits.length);
      for(const {at:[a,b]} of hits){const G=([x,y])=>F.pointAt(P,[x,-y,P.bends[0].zUp],1).p;assert.ok(gap(G(a),G(b))<2*Math.max(...thick),"tree "+n+": "+a+" and "+b+" do not meet");}
      for(const p of nodes)for(const q of nodes)if(p!==q){
        const off=[W*.3,-W*.2,0],G=([x,y],[dx,dy])=>F.pointAt(P,[x+dx,-y+dy,P.bends[0].zUp],1).p,want=point(walk(B,bends,p,q),off);
        near(gap(G(at(p),[0,0]),G(at(q),off)),Math.hypot(...want),1e-3,"tree "+n+" flat R"+fixed+" from "+p+" to "+q);compared++;
      }
    }
  }
  for(let n=0;n<250;n++){
    const B=tree(n,true);if(!B)continue;
    const {doc,hard,corners}=B,P=F.plan(doc,defs),drawn=RF.regionsResolved(doc,defs).bends,box=RF.geometry.box(doc.outline),h=.02;
    const short=P.bends.filter((b,i)=>!b.folds||b.width<drawn[i].width-1e-3);narrowed+=short.length;
    for(const b of short)assert.ok(P.notes.some(t=>t.startsWith(b.name+" ")),"tree "+n+": "+b.name+" does not fold as drawn and nothing says so");
    for(const t of [.4,1]){
      const st=F.stateOf(P,t),G=([x,y])=>F.pointAt(P,[x,-y,P.bends[0].zUp],t,st).p;
      for(let k=0;k<80;k++){
        const p=[r(box[0],box[2]),r(box[1],box[3])],a=r(0,7),q=[p[0]+h*Math.cos(a),p[1]+h*Math.sin(a)];
        if([0,.25,.5,.75,1].every(f=>RF.geometry.inside([0,1].map(i=>p[i]+(q[i]-p[i])*f),doc.outline)))assert.ok(gap(G(p),G(q))<h*1.1+1e-3,"tree "+n+" is torn at "+p);
      }
      for(const p of hard){const c=corners(p);for(const [i,j] of [[0,1],[0,2],[1,3]])near(gap(G(c[i]),G(c[j])),dist([...c[i],0],[...c[j],0]),1e-6,"tree "+n+" bends rigid part "+p);}
    }
  }
  assert.ok(compared>1500&&narrowed>100,compared+" distances, "+narrowed+" bends that did not fit");
}
// ---- bends that do not fit, and lines drawn in parts
{
  const flex=(outline,bends)=>{const doc=A.sheet("pcb","FPC"),st=S.preset(2);delete st.derived;doc.outline=outline;
    doc.stackup=S.normalize({version:1,main:{name:"FPC",flex:true},layers:S.flexLayers(["Top","Bottom"],st.layers.filter(S.isCopper))});for(const b of bends)RF.addBend(doc,{angle:90,radius:2,...b},new Map());return doc;};
  const planOf=doc=>F.plan(doc,new Map()),at=(P,x,y)=>F.pointAt(P,[x,-y,P.bends[0].zUp],1).p,still=(P,x,y,m)=>near(dist(at(P,x,y),[x,-y,P.bends[0].zUp]),0,1e-9,m);
  // Two tails 1 mm apart, the first bent close to the body: its zone ends at the slot and the other tail stays flat.
  let P=planOf(flex([[0,0],[20,0],[60,0],[60,10],[20,10],[20,11],[60,11],[60,21],[0,21]],[{name:"B",a:[21,0],b:[21,10],angle:180}]));
  assert.match(P.notes.join(),/^B needs 6\.59 mm to bend but only 4\.29 mm fits beside a slot or a wider part of the flex, so it folds at an inside radius of 1\.27 mm instead of 2 mm\./);
  for(let x=1;x<60;x+=.5)still(P,x,12,"the tail beside the bend");for(const x of [5,19.9])still(P,x,5,"the body");assert.ok(at(P,50,5)[2]>2);
  // One of two arms between the same parts cannot bend alone; both together fold.
  const ring=[[0,0],[60,0],[60,30],[0,30]],arms=bends=>{const doc=flex(ring,bends),BS=WaffleBoardShape;BS.apply(doc,{contour:BS.polySegments(ring,true),cutouts:[BS.polySegments([[20,10],[40,10],[40,12],[20,12]],true)]},"t");return doc;};
  P=planOf(flex(ring,[{name:"B",a:[30,0],b:[30,10]}]));assert.equal(P.bends[0].folds,false);assert.match(P.notes.join(),/^B does not cut across/);still(P,55,5);
  P=planOf(arms([{name:"B",a:[30,0],b:[30,10]}]));assert.equal(P.bends[0].folds,false);assert.match(P.notes.join(),/^B cannot fold: the board also goes round it/);still(P,55,5);
  for(const bends of [[{name:"B",a:[30,0],b:[30,30]}],[{name:"B",a:[30,0],b:[30,10]},{name:"C",a:[30,12],b:[30,30]}]]){
    P=planOf(arms(bends));assert.deepEqual(P.notes,[]);assert.ok(P.bends.every(b=>b.folds));near(dist(at(P,5,5),at(P,55,5)),dist(at(P,5,25),at(P,55,25)),1e-6,"both arms turn alike");assert.ok(dist(at(P,5,5),at(P,55,5))<45);
  }
  // Turned any way, with corners rounded to 0.1 um or 1 um, and the zone ending on the slot: only the bent tail moves.
  {
    const {random}=require("../pcb/support/copper-truth/boards.cjs"),N=1000;
    for(let seed=1;seed<=N;seed++){
      const r=random(seed),pick=(a,b)=>+(a+(b-a)*r()).toFixed(1),turn=r()*2*Math.PI,digits=3+seed%2,cos=Math.cos(turn),sin=Math.sin(turn);
      const T=([x,y])=>[+(x*cos-y*sin+100).toFixed(digits),+(x*sin+y*cos+80).toFixed(digits)],root=pick(8,20),w=pick(4,9),slot=pick(.5,3),W=w+slot+pick(4,9),end=root+pick(15,30),x=root+pick(.5,3);
      const P=planOf(flex([[0,0],[end,0],[end,w],[root,w],[root,w+slot],[end,w+slot],[end,W],[0,W]].map(T),[{name:"B",a:T([x,0]),b:T([x,w]),...(seed%4<2?{width:2*(x-root)}:{radius:5})}]));
      assert.equal(P.bends[0].folds,true);
      const [body,beside,bent]=[[1,1],[(root+end)/2,(w+slot+W)/2],[end-.5,w/2]].map(p=>F.chainAt(P,T(p)).length);
      assert.ok(body===beside&&body!==bent,"tails "+seed+": bends that move the body "+body+", the tail beside "+beside+", the bent tail "+bent);
    }
  }
  // A line that region borders split into parts is one line.
  P=planOf(flex(ring,[{name:"A",a:[30,0],b:[30,4]},{name:"B",a:[30,4],b:[30,30]}]));
  assert.deepEqual(P.notes,[]);assert.deepEqual(P.bends.map(b=>[b.folds,b.joined??null]),[[false,1],[true,null]]);assert.ok(Math.abs(at(P,5,2)[2]-at(P,55,2)[2])>10);
}
console.log("flex-fold ok");
