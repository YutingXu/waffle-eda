"use strict";
// 3D layout view: camera maths, scene building (instancing), picking, layer
// compaction, the build cache, GL resource lifetime against a recording mock
// context, the WebGL fallback decision, and the editor's lazy loading.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
for(const m of ["i18n-core","model","parts","pcb-appearance","canvas","pcb-pours","stackup","board-shape","rigid-flex","zip","bom","variants","fab-outputs","step-export","step-import","part-models","part-files","undo-store","nav-common","view3d","diagnostics","altium-rules","pcb-draw","component-classes","query","rules","flex-fold","collision-3d"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
require("../support/3d-geometry.cjs");
const A=Waffle,S=WaffleSTEP,V=Waffle3D,M=V.math;
const log=(...a)=>(globalThis.console?.log||globalThis.print||(()=>{}))(...a);
const near=(a,b,e=1e-6,msg)=>assert.ok(Math.abs(a-b)<=e,(msg||"")+" "+a+" ≉ "+b);
const vnear=(a,b,e=1e-6,msg)=>a.forEach((v,i)=>near(v,b[i],e,msg));
const now=()=>globalThis.performance?.now?performance.now():Date.now();

// ---- camera maths --------------------------------------------------------------
{
  const cam={target:[10,-5,1],dist:50,yaw:-90,pitch:90,fov:30};
  const f=M.frame(cam);
  vnear(f.fwd,[0,0,-1],1e-9,"top view looks down");vnear(f.up,[0,1,0],1e-9,"top view: +y is up");vnear(f.right,[1,0,0],1e-9,"top view: +x is right");
  const b=M.frame({...cam,...M.BOTTOM});
  vnear(b.fwd,[0,0,1],1e-9,"bottom view looks up");vnear(b.right,[-1,0,0],1e-9,"bottom view mirrors x");
  // Flip turns the board over about the screen's vertical axis; twice is the identity.
  const iso={...cam,yaw:-115,pitch:38},fl=M.flipped(iso),ff=M.frame(fl),fi=M.frame(iso);
  vnear(ff.up,fi.up,1e-9,"flip keeps screen up");vnear(ff.back,fi.back.map(v=>-v),1e-9,"flip views from the other side");
  const fl2=M.flipped(fl);near(((fl2.yaw-iso.yaw)%360+360)%360,0,1e-9);near(fl2.pitch,iso.pitch);
  vnear(M.frame(M.flipped({...cam,...M.TOP})).fwd,[0,0,1],1e-9,"flip of top is bottom");
  // Matrices: the target projects to the centre; the inverse round-trips.
  const m=M.matrices(iso,1.5,{c:iso.target,r:20});
  vnear(M.project(m.vp,iso.target,300,200),[150,100],1e-4,"target at centre");
  const I=M.mul(m.vp,M.invert(m.vp));for(let i=0;i<16;i++)near(I[i],i%5===0?1:0,1e-5,"vp·vp⁻¹");
  assert.ok(m.near>0&&m.far>m.near&&m.far/m.near<=4000.0001,"depth range hugs the scene");
  // Clearance to the nearest drawn box moves the near plane out, by at most the frustum corner's cosine.
  const boxes=[{instances:[{box:[-5,-5,0,5,5,2],k:1},{box:[100,100,0,101,101,1],k:0}]}];
  near(M.clearanceOf([0,0,12],boxes),10);near(M.clearanceOf([0,0,1],boxes),0,0,"inside a box");
  near(M.clearanceOf([100.5,100.5,12],boxes,x=>x.k),Math.hypot(95.5,95.5,10),1e-9,"hidden boxes do not count");
  const inner={...iso,target:[0,0,0],dist:3},mc=M.matrices(inner,1.5,{c:[0,0,0],r:200},12),corner=1/Math.hypot(1,Math.tan(15*Math.PI/180)*Math.hypot(1,1.5));
  near(M.matrices(inner,1.5,{c:[0,0,0],r:200}).near,mc.far/4000,1e-9);near(mc.near,12*corner*0.98,1e-9,"clearance sets the near plane");
  assert.ok(mc.near<12*corner,"a box corner at the frustum edge stays beyond the near plane");
  near(M.matrices(inner,1.5,{c:[0,0,0],r:200},1e9).near,mc.far/2,1e-9,"and never reaches the far plane");
  // A ray through a pixel passes through the points that project there.
  for(const [nx,ny] of [[0,0],[0.5,-0.3],[-0.9,0.8]]){
    const r=M.ray(iso,1.5,nx,ny),p=[r.o[0]+r.d[0]*40,r.o[1]+r.d[1]*40,r.o[2]+r.d[2]*40],s=M.project(m.vp,p,300,200);
    vnear(s,[(nx+1)/2*300,(1-ny)/2*200],1e-3,"ray/projection agree");
  }
  // Orbit clamps the pitch; pan moves the target in the view plane; zoom keeps its anchor still.
  assert.equal(M.orbit(iso,0,1000).pitch,90);assert.equal(M.orbit(iso,0,-1000).pitch,-90);near(M.orbit(iso,10,0).yaw,iso.yaw-3.5);
  const pn=M.pan(iso,30,-20,200),moved=[pn.target[0]-iso.target[0],pn.target[1]-iso.target[1],pn.target[2]-iso.target[2]];
  near(moved[0]*fi.back[0]+moved[1]*fi.back[1]+moved[2]*fi.back[2],0,1e-9,"pan stays in the view plane");
  const anchor=[14,-2,1.6],before=M.project(m.vp,anchor,300,200),z=M.zoomAt(iso,anchor,0.5),after=M.project(M.matrices(z,1.5,{c:iso.target,r:20}).vp,anchor,300,200);
  vnear(after,before,1e-4,"zoom to cursor keeps the point under the cursor");near(z.dist,25);
  assert.equal(M.zoomAt(iso,null,1e-9,2,100).dist,2,"zoom clamps");
  // Camera animation: endpoints, shortest yaw path, monotone ease.
  const a={...iso,yaw:170},c={...iso,yaw:-170,dist:10};
  near(M.lerpCam(a,c,0).yaw,170);near(M.lerpCam(a,c,1).yaw,190);near(M.lerpCam(a,c,0.5).yaw,180,1e-9,"short way round");
  near(M.lerpCam(a,c,1).dist,10);near(M.ease(0),0);near(M.ease(1),1);near(M.ease(0.5),0.5);
  // Fit: every corner of the box lands inside the viewport.
  const box=[0,-30,-1,80,0,6];
  for(const asp of [0.5,1,2.5])for(const ang of [M.HOME,M.TOP,M.BOTTOM]){
    const fc=M.cameraFor(box,asp,ang),mm=M.matrices(fc,asp,{c:fc.target,r:60});
    for(let k=0;k<8;k++){const s=M.project(mm.vp,[box[k&1?3:0],box[k&2?4:1],box[k&4?5:2]],100,100);assert.ok(s[0]>=0&&s[0]<=100&&s[1]>=0&&s[1]<=100,"fit keeps corner "+k+" visible at aspect "+asp);}
  }
  // Ray-box and ray-triangle.
  assert.equal(M.rayBox([0,0,10],[0,0,-1],[-1,-1,0,1,1,2]),8);assert.equal(M.rayBox([5,0,10],[0,0,-1],[-1,-1,0,1,1,2]),Infinity);
  assert.equal(M.rayBox([0,0,1],[0,0,-1],[-1,-1,0,1,1,2]),0,"inside the box");
  const P=new Float32Array([0,0,0,1,0,0,0,1,0]);
  near(M.rayTri([0.2,0.2,5],[0,0,-1],P,0,1,2),5);near(M.rayTri([0.2,0.2,-5],[0,0,1],P,0,1,2),5,1e-9,"double-sided");
  assert.equal(M.rayTri([0.8,0.8,5],[0,0,-1],P,0,1,2),Infinity);
}

// ---- scene, instancing, picking on the sample board ------------------------------
const project=WaffleParts.example(),proj=project,board=project.documents.find(d=>d.kind==="pcb");

{
  const model=S.model(proj,board,{}),meshed=S.mesh(model),scene=V.buildScene(meshed);
  const comps=meshed.parts.filter(x=>x.kind==="component");
  assert.equal(scene.parts.length,comps.length,"one pickable instance per component");
  const unique=new Set(comps.map(c=>c.positions)).size;
  assert.equal(scene.batches.filter(b=>b.kind==="component").length,unique,"one batch per shared body");
  assert.ok(scene.batches.some(b=>b.instances.length>1),"repeated bodies are instanced");
  assert.ok(scene.box[3]>scene.box[0]&&scene.box[5]>model.board.thickness,"scene box covers board and bodies");
  // Pick from straight above each part: it hits that part, at its top.
  for(const inst of scene.parts){
    const c=[(inst.box[0]+inst.box[3])/2,(inst.box[1]+inst.box[4])/2],side=inst.side==="Bottom"?-1:1;
    const o=[c[0],c[1],side*100],d=[0,0,-side];
    const h=V.pick(scene,o,d,{});
    assert.equal(h.inst?.ref,inst.ref,"pick "+inst.ref);
    near(h.point[2],side>0?inst.box[5]:inst.box[2],1e-4,"hit on the body's top");
    assert.equal(V.pick(scene,o,d,{visible:x=>x!==inst}).inst?.ref===inst.ref,false,"hidden parts are not picked");
  }
  // Away from parts: components miss, surfaces hit the board's top.
  const ob=[scene.box[0]+(scene.box[3]-scene.box[0])*0.3,scene.box[1]+(scene.box[4]-scene.box[1])*0.5,100],db=[0,0,-1];
  assert.equal(V.pick(scene,ob,db,{}).inst,null,"no part at the probe point");
  const hb=V.pick(scene,ob,db,{surfaces:true});
  assert.equal(hb.inst?.kind,"board");near(hb.point[2],model.board.thickness,1e-4);
  assert.equal(V.pick(scene,[scene.box[0]+0.2,scene.box[1]+0.2,100],db,{surfaces:true}).inst,null,"the chamfered corner is empty");
  // A section plane hides what lies beyond it.
  const u=scene.parts[0],cx=(u.box[0]+u.box[3])/2,cy=(u.box[1]+u.box[4])/2,sd=u.side==="Bottom"?-1:1;
  assert.equal(V.pick(scene,[cx,cy,sd*100],[0,0,-sd],{clip:{n:[1,0,0],d:u.box[0]-0.01}}).inst===u,false,"clipped part is not picked");
  log("sample: "+scene.parts.length+" parts in "+scene.batches.length+" batches, "+scene.triangles+" triangles");
}

// ---- copper/silk compaction --------------------------------------------------------
{
  const m=S.model(proj,board,{copper:true,silk:true,components:false,holes:false});
  const layers=S.mesh(m).parts.filter(p=>p.kind==="copper"||p.kind==="silk");
  assert.ok(layers.length>0,"the sample has copper or silk");
  const direct=S.mesh(m,{flatLayerCaps:true}).parts.filter(p=>p.kind==="copper"||p.kind==="silk");
  assert.deepEqual(direct,layers.map(V.outerCaps),"the direct viewer caps preserve exact GPU geometry and picking order");
  for(const l of layers){
    const c=V.outerCaps(l),sign=l.side==="Bottom"?-1:1;
    assert.ok(c.indices.length<l.indices.length&&c.positions.length<l.positions.length,"compaction shrinks "+l.name);
    for(let i=0;i<c.indices.length;i++)assert.ok(c.indices[i]<c.positions.length/3);
    for(let v=0;v<c.normals.length;v+=3)assert.ok(c.normals[v+2]*sign>0.5,"only outward caps");
    // Every kept triangle faces outward.
    const P=c.positions,I=c.indices;
    for(let i=0;i<I.length;i+=3){const a=I[i]*3,b=I[i+1]*3,d=I[i+2]*3;
      const nz=(P[b]-P[a])*(P[d+1]-P[a+1])-(P[b+1]-P[a+1])*(P[d]-P[a]);assert.ok(nz*sign>=-1e-9,"winding of "+l.name);}
  }
}

// ---- build cache ---------------------------------------------------------------------
{
  const p=A.project("Numeric revision"), doc=p.documents.find(d=>d.kind==="pcb");
  doc.outline=[[0,0],[20,0],[20,15],[0,15]];
  const track={id:"track",kind:"track",layer:"Top",width:.8,points:[[3,3],[7,3]]};
  doc.items.push(track);
  const a=V.meshFor(p,doc,7,false), b=V.meshFor(p,doc,7,false);
  assert.equal(a,b,"same revision reuses the mesh");
  assert.equal(a.layers,null,"layers are built only when shown");
  const copper=V.meshFor(p,doc,7,true).layers;
  assert.ok(copper.some(l=>l.kind==="copper"),"the detached view supplies physical tracks");
  track.points=[[10,10],[16,10]];
  assert.equal(V.meshFor(p,doc,7,true).layers,copper,"the same numeric revision holds its snapshot");
  const next=V.meshFor(p,doc,8,true);
  assert.notDeepEqual(next.layers,copper,"the next numeric revision contains the moved track");
  const inputRevision={kind:"snapshot",projectId:p.id,rootId:doc.id,generation:"reference"};
  const geometryView=WaffleResolvedGeometry.read({kind:"snapshot",project:p,root:doc,revision:inputRevision});
  const {layers}=S.layersFor(p,doc,S.model(p,doc,{geometryView}),{copper:true,silk:true,maskOpenings:true,geometryView});
  const fresh=S.mesh({board:{bodies:[]},parts:[],layers},{tolerance:.02,flatLayerCaps:true,skipInvalidLayerPrisms:true});
  assert.deepEqual(next.layers,fresh.parts,"numeric input uses the same material as a full detached view");
}

// A fresh STEP build is the reference for both the reusable and invalidating paths.
{
  const U=WaffleUndoStore, J = WaffleJournal, P=WafflePCBPours;
  const p=JSON.parse(JSON.stringify(WaffleParts.example())), [sheet,layout]=p.documents;
  const part=layout.items.find(i=>i.kind==="part"&&i.ref==="R1"), mate=sheet.items.find(i=>i.link===part.link);
  const wire=sheet.items.find(i=>i.kind==="wire"), def=p.library.find(i=>i.id===part.def);
  const hist=[],future=[];let revision=1;
  const fill=x=>P.region([[[1,1],[x,1],[x,6],[1,6]]],"Top","GND");
  layout.stackup=WaffleStackup.build(["Signal","Signal"]);
  layout.pcbDrawing={pours:[fill(5)]};
  layout.sourcePourSignature=P.signature(layout,new Map(p.library.map(d=>[d.id,d])));
  J.record(p);
  function assertFresh(c, project, message) {
    const geometryView=WaffleResolvedGeometry.read({kind:"editor", project, root:layout});
    const body=S.model(project,layout,{geometryView});
    const full=S.mesh(body,{tolerance:0.02,modelMesh:text=>WaffleSTEPImport.cached(text)});
    const {layers:artwork}=S.layersFor(project,layout,body,{copper:true,silk:true,maskOpenings:true,geometryView});
    const layers=S.mesh({board:{bodies:[]},parts:[],layers:artwork},{tolerance:0.02,flatLayerCaps:true,skipInvalidLayerPrisms:true}).parts;
    assert.deepEqual(c.meshed.parts,full.parts,message+" body, placements and materials agree");
    assert.deepEqual(c.layers,layers,message+" copper and silkscreen agree");
    assert.deepEqual(c.model.notes,body.notes,message+" notes agree");
  }
  let c=V.meshFor(p,layout,revision,true);
  assertFresh(c,p,"initial build");
  function check(reuse,message) {
    const next=V.meshFor(p,layout,++revision,true);
    assert.equal(next===c,reuse,message);
    assertFresh(next,p,message);
    return c=next;
  }
  function change(fn,reuse,message) {
    const mark=U.mark(p);fn();U.checkpoint(hist,future,mark,message);J.record(p);
    return check(reuse,message);
  }
  function jump(dir,reuse,message) {
    assert.ok(U.jump(hist,future,U.mark(p),dir));
    return check(reuse,message);
  }
  change(()=>{wire.points[0][0]-=2;},true,"a wire on another sheet retains the mesh");
  change(()=>{sheet.name="Renamed sheet";},true,"an unrelated document outer edit retains the mesh");
  change(()=>{mate.x+=4;},true,"moving a linked symbol without changing fitted state retains the mesh");
  change(()=>{p.componentFamilies=[{id:"passives",name:"Passives",members:[{defId:def.id}]}];},true,"library organization retains the mesh");
  jump(-1,true,"undoing library organization retains the mesh");
  jump(1,true,"redoing library organization retains the mesh");
  const beforeCopper=c.layers;
  change(()=>{layout.pcbDrawing.pours=[fill(8)];},true,"same-count replacement copper retains the body cache");
  assert.notDeepEqual(c.layers,beforeCopper,"new copper has different cap geometry");
  jump(-1,true,"undoing derived copper retains the body cache");
  assert.deepEqual(c.layers,beforeCopper,"undo restores copper geometry");
  jump(1,true,"redoing derived copper retains the body cache");
  change(()=>{mate.dnp=true;},false,"changing linked fitted state removes the board component");
  assert.ok(!c.meshed.parts.some(i=>i.id===part.id),"unfitted body is absent");
  jump(-1,false,"undoing a fitted-state change restores the board component");
  assert.ok(c.meshed.parts.some(i=>i.id===part.id),"restored body is present");
  const bom=globalThis.WaffleBOM;
  try {
    globalThis.WaffleBOM=undefined;
    check(true,"unloading BOM keeps the mesh");
    change(()=>{mate.value="Optional (DNP)";},false,"DNP comments exclude the linked component even before BOM loads");
    assert.ok(!c.meshed.parts.some(i=>i.id===part.id),"DNP body is absent without BOM");
    globalThis.WaffleBOM=bom;
    const ready=V.meshFor(p,layout,revision,true);
    assert.equal(ready,c,"loading BOM preserves the mesh and fitted state");
    assert.ok(!ready.meshed.parts.some(i=>i.id===part.id),"the fitted-state reader excludes marked components");
    assertFresh(ready,p,"late BOM load");
    jump(-1,false,"undoing a fitted-state comment restores the part");
  } finally {globalThis.WaffleBOM=bom;}
  const bodyOf=mesh=>mesh.meshed.parts.find(i=>i.id===part.id);
  const x=bodyOf(c).matrix[12], color=bodyOf(c).color;
  change(()=>{part.x+=1;part.ref="D1";},false,"a board placement and material change rebuilds");
  assert.equal(bodyOf(c).matrix[12],x+1,"placement changed");
  assert.notDeepEqual(bodyOf(c).color,color,"component material changed");
  jump(-1,false,"undo a placement change");assert.equal(bodyOf(c).matrix[12],x);
  jump(1,false,"redo a placement change");assert.equal(bodyOf(c).matrix[12],x+1);
  const thickness=c.model.board.thickness;
  change(()=>{layout.stackup.layers.find(x=>x.type==="Dielectric").thickness+=.2;},false,"same-identity board stack edit rebuilds");
  assert.ok(c.model.board.thickness>thickness,"stack changed board thickness");
  change(()=>{layout.outline[0][0]+=.3;},false,"same-length board outline edit rebuilds");
  const height=c.model.parts.find(i=>i.id===part.id).height;
  change(()=>{def.footprint.height=height+1;},false,"nested same-identity footprint edit rebuilds");
  assert.equal(c.model.parts.find(i=>i.id===part.id).height,height+1,"footprint edit changed body height");
  change(()=>{p.variants=[{id:"no-part",name:"No part",parts:{[part.link]:{fitted:false}}}];p.activeVariant="no-part";},false,"project variant change rebuilds");
  assert.ok(!bodyOf(c),"active variant excludes the part");
  jump(-1,false,"undo the project variant change");assert.ok(bodyOf(c));
  const solid=A.sheet("pcb","Model body");solid.outline=[[0,0],[5,0],[5,2],[0,2]];
  solid.items.push({id:"drill",kind:"via",x:1,y:1,diameter:1,drill:.6,layer:"Multi"});
  const stepText=S.export({name:solid.name,documents:[solid],library:[]},solid,{deterministic:true});
  change(()=>{part.model3d={stepText};},false,"an embedded STEP model replaces the generated body");
  assert.ok(bodyOf(c).boundsOnly,"a bounding box represents the model before tessellation");
  assert.ok(WaffleSTEPImport.ensure(stepText).parts.length,"the embedded model tessellates");
  const detailed=V.meshFor(p,layout,revision,true);
  assert.notEqual(detailed,c,"ready STEP geometry invalidates a placeholder at the same revision");
  assert.ok(!bodyOf(detailed).boundsOnly,"the mesh now uses the actual STEP geometry");
  assertFresh(detailed,p,"tessellated component model");c=detailed;
  change(()=>{p.documents.reverse();},false,"document ordering changes leave a conservative journal gap");
  const sameDocumentNewProject={...p,name:"Replacement project"};J.record(sameDocumentNewProject);
  const replacement=V.meshFor(sameDocumentNewProject,layout,++revision,true);
  assert.notEqual(replacement,c,"project identity invalidates even with the same board object");
  assertFresh(replacement,sameDocumentNewProject,"project replacement");
  U.reset();
}

// ---- GL lifetime against a recording mock -------------------------------------------
function mockGL(version,{exts={},samples=4,allocateVertexArray=()=>true,renderToTexture=true}={}){
  const live=new Map(),log={created:0,deleted:0,lost:false,draws:0,instanced:0,elementBuffers:new Map()};let id=0;
  const obj=k=>{const o={k,id:++id};live.set(o,k);log.created++;return o;};
  const del=o=>{if(o&&live.delete(o))log.deleted++;};
  const consts=new Proxy({},{get:(_,k)=>typeof k==="string"?k:undefined});
  const vertexState=()=>({attributes:[],enabled:[],divisor:[],element:null});
  const defaultVAO=vertexState();
  let activeVAO=defaultVAO,arrayBuffer=null;
  Object.assign(log,{drawStates:[],vertexPointers:0,vertexArrayBinds:0,bufferBinds:0,updates:0});
  const gl={
    createBuffer:()=>obj("buffer"),deleteBuffer:b=>{log.elementBuffers.delete(b);del(b);},createShader:()=>obj("shader"),deleteShader:del,createProgram:()=>obj("program"),deleteProgram:del,
    getShaderParameter:()=>true,getProgramParameter:()=>true,isContextLost:()=>false,getShaderInfoLog:()=>"",getProgramInfoLog:()=>"",
    getUniformLocation:(p,n)=>n,getParameter:k=>k==="SAMPLES"?samples:k==="RENDERER"?"mock":0,
    getExtension:n=>n==="WEBGL_lose_context"?{loseContext:()=>{log.lost=true;}}:exts[n]||null,
    createTexture:()=>obj("texture"),deleteTexture:del,createFramebuffer:()=>obj("framebuffer"),deleteFramebuffer:del,createRenderbuffer:()=>obj("renderbuffer"),deleteRenderbuffer:del,
    checkFramebufferStatus:()=>renderToTexture?"FRAMEBUFFER_COMPLETE":0,
    createVertexArray:()=>allocateVertexArray()?Object.assign(obj("vao"),vertexState()):null,deleteVertexArray:del,
    bindVertexArray:vao=>{activeVAO=vao||defaultVAO;log.vertexArrayBinds++;},
    bindBuffer:(target,b)=>{if(target==="ARRAY_BUFFER")arrayBuffer=b;else activeVAO.element=b;log.bufferBinds++;},
    enableVertexAttribArray:i=>{activeVAO.enabled[i]=true;},
    vertexAttribDivisor:(i,n)=>{activeVAO.divisor[i]=n;},
    vertexAttribPointer:(i,...args)=>{activeVAO.attributes[i]=[arrayBuffer,...args];log.vertexPointers++;},
    bufferData:(target,data)=>{if(target==="ELEMENT_ARRAY_BUFFER")log.elementBuffers.set(activeVAO.element,data);},
    bufferSubData:()=>{log.updates++;},
    drawElementsInstanced:(...args)=>{
      log.draws++;
      const {id,attributes,enabled,divisor,element}=activeVAO;
      log.drawStates.push({id,attributes:[...attributes],enabled:[...enabled],divisor:[...divisor],element,args});
    },
  };
  return {log,live,gl:new Proxy(gl,{get:(t,k)=>k in t?t[k]:typeof k==="string"&&/^[A-Z_0-9]+$/.test(k)?consts[k]:()=>{}})};
}
{
  const mk=mockGL(2),canvas={getContext:k=>k==="webgl2"?mk.gl:null};
  const R=V.createRenderer(canvas);
  assert.equal(R.version,2);assert.equal(R.samples,4);
  const meshed=S.mesh(S.model(proj,board,{})),scene=V.buildScene(meshed);
  R.upload(scene);
  for(const b of scene.batches){for(const x of b.instances)x.rgba=[1,1,1,1];R.instances(b,b.instances);}
  const expected=scene.batches.reduce((n,b)=>n+b.positions.byteLength+b.normals.byteLength+mk.log.elementBuffers.get(b.gl.idx).byteLength+b.instances.length*80,0);
  assert.equal(R.bytes(),expected,"GPU budget counts every buffer once (shared bodies once)");
  assert.equal(R.live(),scene.batches.length*4,"position, normal, index and instance buffers per batch");
  const frame=()=>({w:10,h:10,bg:[0,0,0],m:M.matrices({target:[0,0,0],dist:10,yaw:0,pitch:30,fov:30},1,null),light:[0,0,1],hemi:[0,0,1],clip:null,edge:0.3,core:[1,1,1,1],opaque:scene.batches,blend:[]});
  const calls=R.draw(frame());
  assert.equal(calls,scene.batches.length,"one instanced draw per body");assert.equal(mk.log.draws,calls);
  const cold=mk.log.drawStates.slice();
  for(const [i,b] of scene.batches.entries()){
    assert.equal(cold[i].element,b.gl.idx);
    assert.deepEqual(cold[i].attributes.map(a=>a[0]),[b.gl.pos,b.gl.nor,b.gl.inst,b.gl.inst,b.gl.inst,b.gl.inst,b.gl.inst]);
    assert.deepEqual(cold[i].enabled,Array(7).fill(true));
    assert.deepEqual(cold[i].divisor,[0,0,1,1,1,1,1]);
  }
  const binds=mk.log.bufferBinds,pointers=mk.log.vertexPointers,vaos=mk.log.vertexArrayBinds;
  R.draw({...frame(),clip:[1,0,0,2]});
  assert.deepEqual(mk.log.drawStates.slice(calls),cold,"a new frame retains the same vertex/index inputs and ordering");
  assert.equal(mk.log.vertexPointers,pointers,"a warm frame does not restate attribute pointers");
  assert.equal(mk.log.bufferBinds,binds,"a warm frame does not rebind geometry buffers");
  assert.equal(mk.log.vertexArrayBinds-vaos,calls+1,"one VAO bind per draw and a final reset");
  const original=scene.batches[0],state=original.gl,oldVAO=state.vao,oldInstance=state.inst;
  original.instances[0].rgba=[0,1,0,1];
  R.instances(original,original.instances);
  assert.equal(mk.log.updates,1,"color changes update instance data");
  assert.equal(state.vao,oldVAO,"subdata writes retain the vertex array");
  R.instances(original,[...original.instances,original.instances[0]]);
  assert.notEqual(state.inst,oldInstance,"growing past capacity replaces the instance buffer");
  assert.ok(!mk.live.has(oldVAO),"instance replacement deletes the captured VAO");
  R.draw(frame());
  assert.equal(mk.log.drawStates[calls*2].attributes[6][0],state.inst,"the replacement draw uses the new instance buffer");
  const replacement={...scene,batches:scene.batches.map(b=>({...b}))};
  const retainedVAO=state.vao;
  R.upload(replacement,true);
  assert.equal(replacement.batches[0].gl.vao,retainedVAO,"incremental upload transfers preserved mesh and instance bindings");
  R.instances(replacement.batches[0],[]);
  assert.equal(R.draw({...frame(),opaque:replacement.batches}),calls-1,"an empty batch does not submit its cached VAO");
  R.instances(replacement.batches[0],original.instances);
  assert.equal(R.draw({...frame(),opaque:replacement.batches}),calls,"restored visibility resumes the same batch");
  assert.equal(replacement.batches[0].gl.vao,retainedVAO,"hide/show inside capacity preserves the binding");
  R.upload(scene);assert.equal(R.live(),scene.batches.length*3,"re-upload releases the old buffers first");
  // A folded board says which vertices are on its walls: their normals no longer tell. The rest reads the constant.
  const bent=V.buildScene({parts:meshed.parts.map(p=>p.kind==="board"?{...p,walls:new Float32Array(p.positions.length/3).fill(1)}:p)});
  R.upload(bent);for(const b of bent.batches){for(const x of b.instances)x.rgba=[1,1,1,1];R.instances(b,b.instances);}
  const from=mk.log.drawStates.length;R.draw({...frame(),opaque:bent.batches});
  bent.batches.forEach((b,i)=>{const s=mk.log.drawStates[from+i];assert.equal(!!b.walls,b.kind==="board");assert.equal(!!s.enabled[7],!!b.walls);if(b.walls)assert.equal(s.attributes[7][0],b.gl.wall);});
  R.dispose();
  assert.equal(R.live(),0);assert.equal(mk.live.size,0,"every GL object is deleted on close");assert.equal(mk.log.created,mk.log.deleted);assert.ok(mk.log.lost,"the context is released");
}
{
  // Shadows are baked on the first frame that shows a side and kept: turning the camera or colouring a part costs
  // nothing, a part that moves bakes them again once it rests. A context that cannot draw to a texture, or cannot make
  // the programs, shows the scene without them.
  for(const [renderToTexture,compiles] of [[true,true],[false,true],[true,false]]){
    const mk=mockGL(2,{renderToTexture}),told=[];
    if(!compiles)mk.gl.getShaderParameter=s=>s.id<4;
    const shaded=renderToTexture&&compiles,R=V.createRenderer({getContext:()=>mk.gl},m=>told.push(m));
    const scene=V.buildScene(S.mesh(S.model(proj,board,{}))),count=k=>[...mk.live.values()].filter(v=>v===k).length;
    const colour=c=>{for(const b of scene.batches){for(const x of b.instances)x.rgba=[c,c,c,1];R.instances(b,b.instances);}};
    const frame=(side,dragging=false)=>{const before=mk.log.draws;R.draw({w:10,h:10,bg:[0,0,0],m:M.matrices({target:[0,0,0],dist:10,yaw:0,pitch:30*side,fov:30},1,null),light:M.lightOver(side),hemi:[0,0,side],
      shade:{box:scene.box,floor:.8},dragging,clip:null,edge:0,core:[1,1,1,1],opaque:scene.batches,blend:[]});return mk.log.draws-before-scene.batches.length;};
    R.upload(scene);colour(1);
    const bare=R.bytes(),baked=shaded?2*scene.batches.length:0;
    assert.equal(frame(1),baked,"heights and shade are drawn once per body");assert.equal(frame(1),0,"the next frame keeps them");
    colour(.5);assert.equal(frame(1),0,"a colour keeps them");
    assert.equal(frame(-1),baked,"the other side has its own");assert.equal(frame(1),0);
    assert.equal(count("texture"),shaded?2:0);assert.equal(count("framebuffer")+count("renderbuffer"),0,"only the shade stays on the GPU");
    assert.equal(R.bytes()>bare,shaded,"the budget counts it");
    const part=scene.batches.find(b=>b.kind==="component").instances[0];
    part.matrix=Float32Array.from(part.matrix);part.matrix[12]+=1;colour(.5);
    assert.equal(frame(1,true),0,"a part on the move keeps its shadow");assert.equal(frame(1),baked,"at rest it is baked again");
    assert.equal(count("texture"),shaded?1:0,"a move drops both sides");
    assert.equal(told.length,compiles?0:1,"programs that cannot be made are told once");
    R.dispose();assert.equal(mk.live.size,0,"dispose frees the shade and its programs");
  }
}
{
  // What is drawn as metal: bare copper, and the greys and pale golds of a model that has other colours too.
  const box=()=>({positions:new Float32Array(9),normals:new Float32Array(9),indices:Uint32Array.of(0,1,2),matrix:Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)});
  const metals=(...colors)=>V.buildScene({parts:colors.map((color,i)=>({kind:"component",id:"a",sub:i>0,color,...box()}))}).batches.map(b=>b.metal);
  const dark=[.3,.3,.3];
  for(const c of [[.734,.773,.797],[.792,.82,.933],[.753,.753,.753],[.898,.918,.929],[.859,.738,.496],[.957,.898,.655],[.83,.68,.32]])assert.deepEqual(metals(dark,c),[false,true],c+" beside a dark body is metal");
  for(const c of [[.8,.6,.2],[.883,.711,.492],[.76,.58,.36],[1,.745,.085],[1,.6,0],[1,1,0],[.812,.788,.71],[.99,.99,.99],[.5,.5,.5]])assert.deepEqual(metals(dark,c),[false,false],c+" is plastic or ceramic");
  assert.deepEqual(metals([.55,.55,.57]),[false],"a generated box");assert.deepEqual(metals([.62,.62,.64],[.62,.62,.64]),[false,false],"a model that names no colours");
  assert.deepEqual(V.buildScene({parts:["opening","barrel","copper"].map(kind=>({kind,color:[.83,.68,.32],...box()}))}).batches.map(b=>b.metal),[true,true,false]);
}
{
  let allocations=0;
  const mk=mockGL(2,{allocateVertexArray:()=>++allocations!==2});
  const R=V.createRenderer({getContext:k=>k==="webgl2"?mk.gl:null});
  const scene=V.buildScene(S.mesh(S.model(proj,board,{})));
  assert.ok(scene.batches.length>=2);
  R.upload(scene);
  for(const b of scene.batches){for(const x of b.instances)x.rgba=[1,1,1,1];R.instances(b,b.instances);}
  const args={w:1,h:1,bg:[0,0,0],m:M.matrices({target:[0,0,0],dist:10,yaw:0,pitch:30,fov:30},1,null),light:[0,0,1],hemi:[0,0,1],clip:null,edge:0,core:null,opaque:scene.batches,blend:[]};
  R.draw(args);
  assert.notEqual(mk.log.drawStates[0].id,undefined,"a successful allocation binds a VAO");
  assert.equal(mk.log.drawStates[1].id,undefined,"allocation failure uses the default vertex array");
  assert.equal(mk.log.drawStates[1].element,scene.batches[1].gl.idx);
  R.draw(args);
  assert.deepEqual(mk.log.drawStates[scene.batches.length],mk.log.drawStates[0],"fallback did not overwrite the previous VAO");
  R.dispose();
  assert.equal(mk.live.size,0);
}
// Fallbacks: WebGL1 needs instancing and 32-bit indices; nothing at all returns null.
for(const [name,fault] of [
  ["shader",gl=>{gl.getShaderParameter=shader=>shader.id===1;}],
  ["program",gl=>{gl.getProgramParameter=()=>false;}],
  ["uniform setup",gl=>{gl.getUniformLocation=()=>{throw Error("uniform setup");};}]
]){
  const mk=mockGL(2);
  fault(mk.gl);
  assert.throws(()=>V.createRenderer({getContext:()=>mk.gl}),new RegExp(name));
  assert.equal(mk.live.size,0,name+" failure deletes partial GL objects");
  assert.ok(mk.log.lost,name+" failure releases the context");
}
{
  assert.equal(V.createRenderer({getContext:()=>null}),null);
  const bare=mockGL(1);assert.equal(V.createRenderer({getContext:k=>k==="webgl"?bare.gl:null}),null,"WebGL1 without extensions falls back");
  assert.ok(bare.log.lost,"a rejected context is released");
  let divisors=0,inst=0;
  const ok=mockGL(1,{exts:{ANGLE_instanced_arrays:{vertexAttribDivisorANGLE:()=>divisors++,drawElementsInstancedANGLE:()=>inst++},OES_element_index_uint:{}}});
  const R=V.createRenderer({getContext:k=>k==="webgl"?ok.gl:null});
  assert.equal(R.version,1);assert.equal(divisors,7);
  const scene=V.buildScene(S.mesh(S.model(proj,board,{})));R.upload(scene);for(const b of scene.batches){for(const x of b.instances)x.rgba=[1,1,1,1];R.instances(b,b.instances);}
  R.draw({w:1,h:1,bg:[0,0,0],m:M.matrices({target:[0,0,0],dist:10,yaw:0,pitch:30,fov:30},1,null),light:[0,0,1],hemi:[0,0,1],clip:[1,0,0,5],edge:0,core:null,opaque:scene.batches,blend:[]});
  assert.equal(inst,scene.batches.length,"WebGL1 draws through ANGLE_instanced_arrays");
  R.dispose();assert.equal(ok.live.size,0);
}
for(const version of [1,2]){
  const mk=mockGL(version,{exts:{ANGLE_instanced_arrays:{vertexAttribDivisorANGLE(){},
    drawElementsInstancedANGLE:(...args)=>mk.gl.drawElementsInstanced(...args)},OES_element_index_uint:{}}});
  const api=version===1?"webgl":"webgl2", R=V.createRenderer({getContext:k=>k===api?mk.gl:null});
  const cases=[
    {vertices:65535,last:65534,type:"UNSIGNED_SHORT",ArrayType:Uint16Array},
    {vertices:65536,last:65535,type:"UNSIGNED_INT",ArrayType:Uint32Array},
    {vertices:65537,last:65536,type:"UNSIGNED_INT",ArrayType:Uint32Array},
    {vertices:3,last:65536,type:"UNSIGNED_INT",ArrayType:Uint32Array}, // An invalid index must not wrap into valid geometry.
  ];
  const scene=V.buildScene({parts:cases.map(({vertices,last})=>({
    kind:"board",positions:new Float32Array(vertices*3),normals:new Float32Array(vertices*3),
    indices:Uint32Array.of(0,1,last),matrix:Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1),
  }))});
  R.upload(scene);
  for(const b of scene.batches){b.instances[0].rgba=[1,1,1,1];R.instances(b,b.instances);}
  R.draw({w:1,h:1,bg:[0,0,0],m:M.matrices({target:[0,0,0],dist:10,yaw:0,pitch:30,fov:30},1,null),
    light:[0,0,1],hemi:[0,0,1],clip:null,edge:0,core:null,opaque:scene.batches,blend:[]});
  assert.equal(mk.log.draws,cases.length);
  for(const [i,{last,type,ArrayType}] of cases.entries()){
    const state=mk.log.drawStates[i], uploaded=mk.log.elementBuffers.get(state.element);
    assert.deepEqual(state.args,["TRIANGLES",3,type,0,1],"WebGL "+version+" uses the matching index type and byte offset");
    assert.deepEqual(uploaded,ArrayType.of(0,1,last),"indices survive upload exactly");
    assert.deepEqual(scene.batches[i].indices,Uint32Array.of(0,1,last),"picking keeps the original indices");
  }
  R.dispose();assert.equal(mk.live.size,0);
}
// Options and reduced motion work without a DOM.
assert.equal(V.isOpen(),false);assert.equal(V.command("fit"),false);assert.equal(V.stats(),null);
assert.ok(V.MASKS.some(([n,c])=>n==="Green"&&c==="#0d5426"),"a green solder mask can be picked");
assert.ok(!("mask" in V.DEFAULTS),"the mask colour is the board's, not one for every board");
assert.equal(typeof V.reducedMotion(),"boolean");

// A real viewer using a minimal surface and recording GL context. A hidden edit
// must leave both the CPU mesh and the uploaded scene at the last painted revision.
async function viewerLifetime(){
  const restored=new Map(), frames=new Map(), timers=new Map(), powerListeners=new Set(), observers=new Set(), mk=mockGL(2), U=WaffleUndoStore, J = WaffleJournal;
  const install=(name,value)=>{if(!restored.has(name))restored.set(name,Object.getOwnPropertyDescriptor(globalThis,name));globalThis[name]=value;};
  let seq=0, shown=true, builds=0, gl=mk.gl, covered;
  const elt=()=>({style:{},dataset:{},classList:{toggle(){}},children:[],attributes:new Map(),isConnected:true,clientWidth:500,clientHeight:360,
    get lastChild(){return this.children.at(-1);},
    append(...children){this.children.push(...children);},insertBefore(){},setAttribute(k,v){this.attributes.set(k,v);},
    getAttribute(k){return this.attributes.get(k)??null;},hasAttribute(k){return this.attributes.has(k);},removeAttribute(k){this.attributes.delete(k);},
    querySelector(s){return s===":scope > canvas[tabindex]"?covered:null;},
    listeners:{},addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);},
    removeEventListener(){},remove(){this.isConnected=false;},focus(){},contains(){return false;},
    getBoundingClientRect(){return {left:0,top:0,width:500,height:360};},
    getContext:k=>k==="webgl2"?gl:null});
  // Copper and silk build in time slices (one timer each): drain the timers a slice schedules.
  const run=jobs=>{for(let n=0;n<200&&jobs.size;n++)for(const [id,fn] of [...jobs])if(jobs.delete(id))fn();};
  const setVisible=value=>{shown=value;for(const f of powerListeners)f({visible:value});};
  install("document",{createElement:elt,createElementNS:elt,querySelector:()=>null,head:elt(),visibilityState:"visible"});
  const nextTask=globalThis.setTimeout.bind(globalThis);
  install("requestAnimationFrame",fn=>{frames.set(++seq,fn);return seq;});
  install("cancelAnimationFrame",id=>frames.delete(id));
  install("setTimeout",fn=>{timers.set(++seq,fn);return seq;});
  install("clearTimeout",id=>timers.delete(id));
  install("WafflePower",{visible:()=>shown,efficient:()=>false,onChange(fn){powerListeners.add(fn);return ()=>powerListeners.delete(fn);}});
  install("ResizeObserver",class {observe(){observers.add(this);} disconnect(){observers.delete(this);}});
  // One model per build: the board and bodies, or the copper and silk overlay (meshed in chunks).
  install("WaffleSTEP",{...S,model(...args){builds++;return S.model(...args);},
    layerStepsFor(...args){builds++;return S.layerStepsFor(...args);}});
  const project=WaffleParts.example(),[sheet,doc]=project.documents,stage=elt();let revision=1;
  const part=doc.items.find(i=>i.kind==="part"), wire=sheet.items.find(i=>i.kind==="wire");
  project.parameters={...project.parameters,Revision:"A"};
  doc.items.push({id:"revision-silk",kind:"label",layer:"Silk",x:6,y:8,text:".Revision",size:2});
  let v;
  const trace=WaffleDiagnostics.startPerformance();
  const measured=operation=>WaffleDiagnostics.performanceSnapshot().rows.find(row=>row.component==="3d"&&row.operation===operation).counts;
  try {
    covered=elt();covered.setAttribute("tabindex","0");
    J.record(project);v=V.open({doc,stage,project,revision:()=>revision});run(frames);
    assert.ok(mk.log.draws > 0 && !v.scene().hasLayers,"the first GL submission can precede the requested layer artwork");
    assert.deepEqual([measured("load").ready,measured("load").visible],[0,0],"the partial scene leaves opening in flight");
    assert.deepEqual([measured("draw").completed,measured("draw").visible],[1,0],"a partial submission is completed but not a complete visible view");
    run(timers);run(frames);
    assert.equal(builds,2,"first visible view computes body and overlay once");
    assert.deepEqual([measured("load").ready,measured("load").visible],[1,1],"opening publishes only after a real GL frame");
    assert.ok(measured("draw").visible>=1);
    assert.deepEqual([measured("build").queued,measured("build").completed,measured("build").visible],[1,3,0],
      "the sliced overlay is queued and the mesh, overlay and upload are built before drawing");
    covered.inert=true;
    const beforeCover = measured("draw"), coveredDraws=mk.log.draws;
    v.renderNow();
    assert.ok(mk.log.draws>coveredDraws);
    assert.deepEqual([measured("draw").visible,measured("draw").completed],[beforeCover.visible,beforeCover.completed+1],
      "submissions behind a document cover are not visible frames");
    covered.inert=false;
    const first=v.scene(), draws=mk.log.draws;
    v.camera({yaw:35});run(frames);
    assert.equal(v.scene(),first,"moving the camera reuses the uploaded scene");
    assert.ok(mk.log.draws>draws,"the new camera still draws");
    // Depth precision. A STEP package marking stands 1-3 µm proud of its body. With the near plane at
    // far/4000 whenever the eye was inside the scene sphere, one 24-bit depth step spanned 5-12 µm at
    // 40-115 mm and WebKit dropped the marking (z-fighting). The near plane now follows the clearance
    // to the nearest drawn box, so 3 µm keeps many steps, and nothing drawn lies before the near plane.
    {
      const box=first.parts.find(i=>i.id===part.id).box,target=[(box[0]+box[3])/2,(box[1]+box[4])/2,box[5]];
      const depth=(m,p)=>{const P=m.vp,z=P[2]*p[0]+P[6]*p[1]+P[10]*p[2]+P[14],w=P[3]*p[0]+P[7]*p[1]+P[11]*p[2]+P[15];return (z/w+1)/2*(2**24-1);};
      for(const [dist,yaw,pitch] of [[6,-115,25],[30,-33,40],[45,60,60],[90,-90,90]]){
        v.camera({target,dist,yaw,pitch,fov:30});v.renderNow();
        const m=v.lastMatrices,sc=v.scene(),inside=M.frame(v.camera()).eye;
        const steps=depth(m,target)-depth(m,[target[0],target[1],target[2]+0.003]);
        assert.ok(steps>=64,"3 µm above a part top spans "+steps.toFixed(2)+" depth steps at "+dist+" mm (near "+m.near.toFixed(4)+" mm)");
        for(const b of sc.batches)for(const x of b.instances){
          const q=x.box,d=Math.hypot(Math.max(q[0]-inside[0],0,inside[0]-q[3]),Math.max(q[1]-inside[1],0,inside[1]-q[4]),Math.max(q[2]-inside[2],0,inside[2]-q[5]));
          assert.ok(d>=m.near,"no drawn box is nearer than the near plane");
        }
      }
      // An eye inside a drawn box keeps the scene-sphere near plane.
      v.camera({target:[(box[0]+box[3])/2,(box[1]+box[4])/2,(box[2]+box[5])/2],dist:1e-3,yaw:0,pitch:45,fov:30});v.renderNow();
      near(v.lastMatrices.near,v.lastMatrices.far/4000,1e-9,"inside a body the near plane falls back");
      v.camera({yaw:35,dist:first.sphere.r*3,target:first.sphere.c});
    }
    wire.points[0][0]-=1;J.touch(project);revision++;v.refresh();
    assert.equal(J.documentVersions(doc,project),null,"painting does not sync pending history");
    run(timers);run(frames);
    assert.equal(v.scene(),first,"settling an unrelated sheet edit retains the uploaded scene");
    project.parameters={...project.parameters,Revision:"Board B"};J.record(project);revision++;v.refresh();run(timers);run(frames);
    const parameterScene=v.scene(), parameterBuilds=builds;
    const silkPositions=scene=>scene.batches.filter(b=>b.kind==="silk").map(b=>b.positions);
    assert.notDeepEqual(silkPositions(parameterScene),silkPositions(first),"a project parameter changes the uploaded board inscription");
    v.invalidate();
    const cancellations=measured("draw").cancelled, visibleDraws=measured("draw").visible, buildStarts=measured("build").started;
    setVisible(false);
    assert.equal(measured("draw").cancelled,cancellations+1,"hiding cancels a queued frame before it starts");
    const hiddenDraws=mk.log.draws;
    part.x+=1;J.record(project);revision++;v.refresh();v.camera({yaw:45});v.renderNow();v.refold();
    run(timers);run(frames);
    assert.equal(builds,parameterBuilds,"hidden changes leave the mesh untouched");
    assert.equal(measured("draw").visible,visibleDraws);
    assert.equal(measured("build").started,buildStarts);
    assert.equal(mk.log.draws,hiddenDraws,"hidden camera and refold requests do not draw");
    assert.equal(v.scene(),parameterScene,"no scene is uploaded while hidden");
    setVisible(true);run(timers);run(frames);
    assert.equal(builds,parameterBuilds+2,"one current body and overlay build after reveal");
    near(v.scene().parts.find(i=>i.id===part.id).matrix[12],part.x,1e-5,"the revealed mesh uses the current placement");
    v.close();run(timers);

    // The first 3D camera looks straight down (-Z) over what the 2D view framed; the last 3D camera
    // is kept per document (editor.js camera3d) and comes back on the next 3.
    let stored=null;const view2d={cx:40,cy:-25,scale:6,flipped:false};
    const ctx3={doc,stage,project,revision:()=>revision,view2d:()=>view2d,camera3d:c=>c===undefined?stored:(stored=c)};
    v=V.open(ctx3);run(timers);run(frames);
    let cam=v.camera(),f=M.frame(cam);
    vnear(f.fwd,[0,0,-1],1e-9,"the first 3D view looks straight down");
    vnear(f.right,[1,0,0],1e-9,"x runs right as in 2D");vnear(f.up,[0,1,0],1e-9,"design y up the screen as in 2D");
    vnear(cam.target.slice(0,2),[40,25],1e-9,"centred where the 2D view was");
    near(2*cam.dist*Math.tan(cam.fov*Math.PI/360),360/6,1e-6,"the board plane shows the 2D view's height");
    assert.equal(stored,null,"an untouched first camera is not stored");
    const turned={target:[12,-3,1],dist:140,yaw:-60,pitch:35,fov:30};
    v.camera(turned);run(frames);v.close();run(timers);
    assert.deepEqual(stored,turned,"leaving 3D stores the last camera");
    view2d.cx=0;v=V.open(ctx3);run(timers);run(frames);
    assert.deepEqual(v.camera(),turned,"pressing 3 again returns to it, not to the 2D framing");
    v.close();run(timers);
    // A bottom (flipped) 2D view starts from below, mirrored as the 2D view is.
    stored=null;view2d.flipped=true;v=V.open(ctx3);run(timers);run(frames);
    f=M.frame(v.camera());vnear(f.fwd,[0,0,1],1e-9,"a flipped board opens looking up");vnear(f.right,[-1,0,0],1e-9,"mirrored in x like the flipped 2D view");
    // Malformed stored state falls back to the 2D framing.
    v.close();run(timers);stored={target:[NaN,0,0],dist:1,yaw:0,pitch:0};view2d.flipped=false;
    v=V.open(ctx3);run(timers);run(frames);vnear(M.frame(v.camera()).fwd,[0,0,-1],1e-9,"bad stored cameras are ignored");
    v.close();run(timers);
    // Without ctx.camera3d: in memory for the document, and in a folder project's local workspace
    // state (setView merges, as folder-project.js), so a reopen of the folder restores it.
    const session={localState:{cameras:{x:1}},setView(x){this.localState={...this.localState,...x};return Promise.resolve();}};
    v=V.open({doc,stage,project,revision:()=>revision,view2d:()=>view2d,folder:()=>session});run(timers);run(frames);
    v.camera(turned);run(frames);v.close();run(timers);
    assert.deepEqual(session.localState.cameras3d[doc.id],turned,"the folder's workspace state holds the 3D camera");
    assert.deepEqual(session.localState.cameras,{x:1},"beside the 2D cameras, which it leaves alone");
    v=V.open({doc,stage,project,revision:()=>revision,view2d:()=>view2d});run(timers);run(frames);
    assert.deepEqual(v.camera(),turned,"2 then 3 returns to the last camera");v.close();run(timers);
    const reopened={...doc},project2={...project,documents:project.documents.map(d=>d===doc?reopened:d)};
    const disk={localState:JSON.parse(JSON.stringify(session.localState)),setView(){}};
    v=V.open({doc:reopened,stage,project:project2,revision:()=>revision,view2d:()=>view2d,folder:()=>disk});run(timers);run(frames);
    assert.deepEqual(v.camera(),turned,"and so does reopening the folder");
    v.close();run(timers);
    {
      // C4: exercise the actual visible receiver, with the editor's committed
      // view and an independently seeded snapshot for every full comparison.
      const R=WaffleResolvedGeometry, p=A.project("Physical redraw"), d=p.documents.find(d=>d.kind==="pcb");
      d.outline=[[0,0],[40,0],[40,24],[0,24]];
      const track={id:"window-track",kind:"track",layer:"Top",width:.8,points:[[3,3],[7,3]]};
      const resistor=proj.library.find(def=>def.id==="std-r");
      p.library.push(resistor);
      const part=(id,x)=>({id,kind:"part",def:resistor.id,ref:id,x,y:18,angle:0,layer:"Top",pinNets:{}});
      const firstPart=part("R001",10), secondPart=part("R002",25);
      d.items.push(track,firstPart,secondPart,{id:"untouched-silk",kind:"graphic",shape:"line",layer:"Silk",width:.2,points:[[3,9],[7,9]]});
      const second=A.sheet("pcb","Other PCB");
      second.outline=[[0,0],[6,0],[6,6],[0,6]];
      p.documents.push(second);
      let active=d, selected=[], physical=0;
      const layerReads=[], views=new WeakMap();
      const layerOptions={copper:true,silk:true,maskOpenings:true};
      const current=d=>R.read({kind:"editor",project:p,root:d});
      function observe(view){
        if(!views.has(view))views.set(view,{
          get revision(){return view.revision;},get layers(){return view.layers;},
          assertCurrent:()=>view.assertCurrent(),changes:since=>view.changes(since),
          ...Object.fromEntries(["owner","bores","features","area","layerArea","diagnostics"].map(name=>
            [name,(...args)=>{physical++;return view[name](...args);}]))
        });
        return views.get(view);
      }
      globalThis.WaffleSTEP={...S,layerStepsFor(...args){layerReads.push(...args[3].layerKeys);return S.layerStepsFor(...args);}};
      install("WaffleNavHost",{project:()=>p,boardGeometry:doc=>observe(current(doc)),
        prepareBoardGeometry(){throw Error("ready shared input must not be loaded again");}});
      J.record(p);
      v=V.open({doc:d,stage,project:p,document:()=>active,selection:()=>selected,revision:()=>revision});
      const settle=()=>{run(timers);run(frames);};
      const batches=scene=>scene.batches.flatMap(b=>b.kind==="component" ? [] :
        b.instances.map(i=>[b.kind,b.side,b.positions,b.normals,b.indices,i.matrix]));
      const parts=scene=>scene.parts.map(p=>[p.id,p.matrix,p.batch.positions,p.batch.normals,p.batch.indices]);
      function fresh(){
        const view=R.read({kind:"snapshot",project:p,root:active,revision:current(active).revision});
        const model=S.model(p,active,{geometryView:view});
        const {layers}=S.layersFor(p,active,model,{...layerOptions,geometryView:view});
        const mesh=S.mesh({...model,layers},{tolerance:.02,flatLayerCaps:true,skipInvalidLayerPrisms:true});
        return V.buildScene(mesh);
      }
      const compare=label=>{
        const reference=fresh();
        assert.deepEqual(batches(v.scene()),batches(reference),label);
        assert.deepEqual(parts(v.scene()),parts(reference),label);
      };
      settle();compare("first shared publication");
      const first=v.scene(), silk=first.batches.find(b=>b.kind==="silk"), solids=first.batches.find(b=>b.kind==="board");
      assert.ok(silk && solids,"both an unchanged film and substrate are visible");
      physical=0;layerReads.length=0;selected=[track.id];v.refresh();v.camera({yaw:47});settle();
      assert.equal(physical,0,"selection and the camera do not read physical geometry");
      assert.deepEqual(layerReads,[]);
      const undo=[],redo=[];
      function edit(fn, flush=true){
        const mark=U.mark(p);fn();U.checkpoint(undo,redo,mark,"physical edit");J.record(p);
        revision++;v.refresh();if(flush)settle();
      }
      edit(()=>p.library.push({id:"unused-definition",name:"Unused"}));
      assert.equal(physical,0,"an unrelated definition does not read physical geometry");
      assert.deepEqual(layerReads,[]);
      const prev=current(d), token=prev.revision;
      const silkKey={kind:"item",documentId:d.id,instancePath:[],id:"untouched-silk"}, silkOwner=prev.owner(silkKey);
      edit(()=>{track.points=[[23,12],[28,12]];track.layer="Bottom";});
      const next=current(d), change=next.changes(token);
      assert.ok(change.layers.includes("Top") && change.layers.includes("Bottom"));
      assert.deepEqual(change.bounds,[[2.6,2.6,7.4,3.4],[22.6,11.6,28.4,12.4]],"both disjoint swept extents reach the receiver");
      assert.equal(next.owner(silkKey),silkOwner);
      assert.deepEqual(layerReads,["Top","Bottom"],"only the two changed films are encoded");
      assert.equal(v.scene().batches.find(b=>b.kind==="silk").positions,silk.positions,"the unaffected GPU mesh retains its arrays");
      assert.equal(v.scene().batches.find(b=>b.kind==="board").positions,solids.positions,"a track edit reuses the substrate mesh");
      compare("move agrees with a full detached mesh");
      edit(()=>{d.items.splice(d.items.findIndex(i=>i.id===track.id),1);});
      compare("deleted old-layer mesh is absent");
      for(const [direction,label] of [[-1,"Undo delete"],[-1,"Undo move"],[1,"Redo move"],[1,"Redo delete"]]){
        assert.ok(U.jump(undo,redo,U.mark(p),direction));J.record(p);revision++;v.refresh();settle();compare(label);
      }
      edit(()=>{d.items.push({...track,layer:"Top",points:[[8,8],[10,8]]});},false);
      const late=[...timers.values()], replacedBuilds=measured("build").cancelled;
      edit(()=>{d.items.find(i=>i.id===track.id).points=[[12,15],[16,15]];});
      for(const callback of late)callback();
      assert.equal(measured("build").cancelled,replacedBuilds+1,"a superseded layer build ends once as cancelled");
      compare("a delayed publication cannot replace a newer film");
      const secondBody=v.scene().parts.find(part=>part.id===secondPart.id).batch.positions;
      edit(()=>{firstPart.x+=2;});
      compare("a local component edit retains the correct board and placements");
      assert.equal(v.scene().parts.find(part=>part.id===secondPart.id).batch.positions,secondBody);
      edit(()=>{d.items.push({id:"bore",kind:"via",x:6,y:7,diameter:1,drill:.5,layer:"Multi"});});
      compare("a new bore changes the affected substrate");
      assert.equal(v.scene().parts.find(part=>part.id===secondPart.id).batch.positions,secondBody,"redoing the drilled board retains unrelated bodies");
      const beforeSwitch=v.scene().batches.find(b=>b.kind==="silk").positions;
      active=second;v.refresh();settle();compare("other document reads its own root");
      active=d;v.refresh();settle();compare("first document keeps its current mesh");
      assert.equal(v.scene().batches.find(b=>b.kind==="silk").positions,beforeSwitch);
    }
    const canvas=v.canvas, allocated=[];
    let width=canvas.width,height=canvas.height;
    Object.defineProperties(canvas,{width:{get:()=>width,set:w=>{width=w;allocated.push([width,height]);}},
      height:{get:()=>height,set:h=>{height=h;allocated.push([width,height]);}}});
    canvas.clientWidth=150;canvas.clientHeight=1000;
    install("devicePixelRatio",2);
    v.renderNow();allocated.length=0;
    canvas.clientWidth=1000;canvas.clientHeight=150;
    v.renderNow();
    assert.deepEqual(allocated,[[300,300],[2000,300]],"retaining the viewer shrinks one axis before growing the other at 2× DPI");
    v.close();run(timers);
    for(const method of ["bufferData","drawElementsInstanced"]){
      const failed=mockGL(2), pane=elt();
      gl=failed.gl;gl[method]=()=>{throw Error(method);};
      covered=elt();covered.setAttribute("tabindex","0");
      let held=0, message;
      const loadFailures=measured("load").failed;
      const operation=method==="bufferData"?"build":"draw", failures=measured(operation).failed;
      const closed=V.open({doc,stage:pane,project,holdIdle(){held++;return ()=>held--;},info:text=>{message=text;}});
      assert.ok(closed.closed&&!closed.root.isConnected&&!V.isOpen(pane),method+" failure removes the viewer");
      assert.match(message,new RegExp(method));
      assert.equal(measured("load").failed,loadFailures+1);
      assert.equal(measured(operation).failed,failures+1);
      assert.equal(failed.live.size,0,method+" failure deletes buffers, VAOs, shaders and program");
      assert.ok(failed.log.lost);
      assert.equal(covered.getAttribute("aria-hidden"),null,"the 2D canvas is accessible again");
      assert.deepEqual([held,frames.size,timers.size,powerListeners.size,observers.size],[0,0,0,0,0]);
      covered=undefined;
    }
    for(const method of ["bufferData","drawElementsInstanced"]){
      const deferred=mockGL(2), pane=elt();
      gl=deferred.gl;gl[method]=()=>{throw Error("deferred "+method);};
      let message;
      setVisible(false);
      v=V.open({doc,stage:pane,project,info:text=>{message=text;}});
      assert.ok(V.isOpen(pane));
      setVisible(true);run(frames);
      assert.match(message,new RegExp("deferred "+method));
      assert.ok(v.closed&&!V.isOpen(pane)&&deferred.log.lost);
      assert.equal(deferred.live.size,0,"the deferred opening releases allocated GL objects");
      assert.deepEqual([frames.size,timers.size,powerListeners.size,observers.size],[0,0,0,0]);
    }
    // A board that cannot be built says why until it can, and the pointer has nothing to act on meanwhile.
    {
      gl=mockGL(2).gl;
      const working=globalThis.WaffleSTEP, board=JSON.parse(JSON.stringify(doc));let edition=1;
      install("WaffleSTEP",{...working,model(){throw Error("no board here");}});
      const failed=V.open({doc:board,stage:elt(),project:{...project,documents:[board]},revision:()=>edition});
      const hud=failed.root.children.find(c=>c.className==="v3d-hud"), said="3D build failed: no board here";
      const send=(type,more={})=>{for(const fn of failed.canvas.listeners[type]||[])
        fn({type,pointerType:"mouse",pointerId:1,button:0,clientX:200,clientY:150,deltaX:0,deltaY:40,deltaMode:0,key:"ArrowLeft",preventDefault(){},stopPropagation(){},...more});};
      assert.equal(hud.textContent,said);
      run(timers);run(frames);
      assert.equal(hud.textContent,said,"the progress line does not replace the reason");
      for(const type of ["pointermove","pointerdown","pointermove","pointerup","wheel","dblclick","keydown","pointerleave"]){send(type);run(frames);}
      send("pointerdown",{pointerType:"touch"});send("pointermove",{pointerType:"touch"});send("pointerup",{pointerType:"touch"});run(frames);
      assert.equal(hud.textContent,said,"moving the mouse does not clear it");
      globalThis.WaffleSTEP=working;edition++;board.items.pop();
      failed.refresh();run(timers);run(frames);
      assert.ok(failed.scene(),"a later edit builds the board");
      assert.doesNotMatch(hud.textContent,/failed/);
      failed.close();run(timers);
    }
    // Coverlay has the colour of its material, on the board and on the copper under it, also where one track runs from under
    // the solder mask to under the coverlay; the mask colour of the view is for solder mask.
    {
      gl=mockGL(2).gl;
      const S2=WaffleStackup,board=Waffle.sheet("pcb","Flex"),st=S2.preset(4);delete st.derived;board.outline=[[0,0],[40,0],[40,10],[0,10]];
      st.substacks=[{id:"flex",name:"Flex",flex:true,layers:S2.flexLayers(["Top","Bottom"],st.layers.filter(S2.isCopper))}];
      board.stackup=JSON.parse(JSON.stringify(st));S2.splitRegion(board,{a:[20,-1],b:[20,11]});
      const flex=WaffleRigidFlex.regions(board).find(g=>g.points.some(p=>p[0]>30));S2.assignStack(board,flex.id,"flex");
      board.items.push({id:"t",kind:"track",points:[[5,5],[35,5]],width:1,layer:"Top",net:"A"});
      const shown=board=>{
        const view=V.open({doc:board,stage:elt(),project:{...project,documents:[board]},revision:()=>1});run(timers);run(frames);
        const all=view.scene().batches.flatMap(b=>b.instances.filter(x=>x.kind==="board"||x.kind==="copper").map(x=>[x.kind,Math.round(x.box[0]),Math.round(x.box[3]),x.rgba.slice(0,3).map(v=>Math.round(v*255))]));
        view.close();run(timers);return all.sort((a,b)=>a[0].localeCompare(b[0])||a[1]-b[1]);
      };
      const lift=c=>c.map(v=>{const l=(v/255)**2;return Math.round(255*Math.sqrt(l*(1.6-.67*l)+.006));}),green=[13,84,38],amber=[179,118,44];
      const got=shown(board),near=(a,b)=>a.every((v,i)=>Math.abs(v-b[i])<=1);
      assert.deepEqual(got.map(x=>x.slice(0,3)),[["board",0,20],["board",20,40],["copper",5,20],["copper",20,35]]);
      for(const [i,c] of [green,amber,lift(green),lift(amber)].entries())assert.ok(near(got[i][3],c),got[i]+" is not "+c);
      S2.assignStack(board,flex.id,"main");
      for(const x of shown(board))assert.ok(near(x[3],x[0]==="board"?green:lift(green)),"a board without coverlay keeps the mask colour: "+x);
    }
    // Each board is drawn in the solder mask colour of its own layer stack; one picked in the view stands for that board
    // alone, and a colour an older version kept for every board is not used.
    {
      gl=mockGL(2).gl;
      const S2=WaffleStackup,real=globalThis.localStorage;
      Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:()=>JSON.stringify({mask:"#123d8a"}),setItem(){},removeItem(){}}});
      const make=(name,color)=>{const d=Waffle.sheet("pcb",name);d.outline=[[0,0],[40,0],[40,10],[0,10]];d.stackup=S2.preset(4);for(const l of d.stackup.layers)if(l.type==="Solder Mask"&&color)l.color=color;return d;};
      const black=make("Black","#101010"),red=make("Red","#c01010"),plain=make("Plain"),session={localState:{},setView(x){this.localState={...this.localState,...x};}};
      const openOn=(doc,more={})=>{const v=V.open({doc,document:()=>doc,stage:elt(),project:{...project,documents:[black,red,plain]},revision:()=>revision,...more});run(timers);run(frames);return v;};
      const seen=v=>{v.renderNow();return v.scene().batches.flatMap(b=>b.instances).find(x=>x.kind==="board").rgba.slice(0,3).map(x=>Math.round(x*255));};
      let a=openOn(black,{folder:()=>session});const b=openOn(red),c=openOn(plain);
      assert.deepEqual([a,b,c].map(seen),[[16,16,16],[192,16,16],[13,84,38]]);
      for(const l of black.stackup.layers)if(l.type==="Solder Mask")l.color="#e8eaed";
      revision++;a.refresh();run(timers);run(frames);
      assert.deepEqual(seen(a),[232,234,237],"a new colour in the layer stack shows");
      a.setMask("#123d8a");
      assert.deepEqual([a,b,c].map(seen),[[18,61,138],[192,16,16],[13,84,38]],"the colour picked in one view is for its board");
      assert.deepEqual(session.localState.masks3d,{[black.id]:"#123d8a"},"kept in the folder's workspace state, not in the design");
      assert.ok(!JSON.stringify(black).includes("#123d8a"));
      a.close();run(timers);a=openOn(black,{folder:()=>session});assert.deepEqual(seen(a),[18,61,138],"and it is there when the view opens again");
      a.setMask(null);assert.deepEqual(seen(a),[232,234,237],"until the layer stack's colour is chosen again");
      // Print, bare copper and core follow the stack too, and print goes with a mask picked in the view.
      const C=WaffleStackup.boardColors,of=(doc,picked)=>{const {silk,finish,core,matte}=C(doc,picked);return [silk.Top,finish,core,matte];},dark="#1a1a1c",fr4="#c7b580";
      const build=(finish,more={})=>{const d=make("X",more.mask);if(finish!=null)d.stackup.layers.unshift({type:"Surface Finish",name:"Finish",material:finish,thickness:.0001});for(const l of d.stackup.layers){if(l.type==="Overlay"&&more.print)l.color=more.print;if(l.type==="Dielectric"&&more.core)l.material=more.core;if(l.type==="Solder Mask"&&more.name)l.material=more.name;}return d;};
      const gold="#d4ad52",tin="#a8abb0",copper="#a8683f";
      assert.deepEqual(of(build(null)),[null,null,fr4,false],"a stack that names no finish says nothing about it");
      for(const [name,color] of [["ENIG (Ni/Au)",gold],["Immersion gold",gold],["ENEPIG",gold],["Lead-Free HASL",tin],["HAL SnPb",tin],["Immersion tin",tin],["Immersion Silver",tin],["OSP",copper],["HT_OSP",copper],["ImAg",tin],["HASL + gold fingers",tin],["None",null],["Coating",null]])assert.equal(C(build(name)).finish,color,name);
      assert.deepEqual(of(build("OSP",{mask:"#e6e6e2",core:"Polyimide"})),[dark,copper,"#b8782b",false]);
      assert.deepEqual(of(build("OSP",{mask:"#e6e6e2",print:"#e3c52b",name:"LPI Matte White"})),["#e3c52b",copper,fr4,true]);
      assert.equal(C(build(null),{mask:"#e6e6e2"}).silk.Top,dark);assert.equal(C(build(null,{mask:"#e6e6e2"}),{mask:"#141414"}).silk.Top,null);
      const sides=build(null);sides.stackup.layers.at(-1).color=dark;assert.deepEqual(C(sides).silk,{Top:null,Bottom:dark},"each side has its own print");
      const named=build("");named.stackup.layers[0].name="Immersion Silver";assert.equal(C(named).finish,tin);assert.equal(C(build(null,{core:"\n"})).core,fr4);
      const board=make("Tin","#0d5426");board.stackup.layers.unshift({type:"Surface Finish",name:"Finish",material:"HASL",thickness:.0001});
      board.items.push({id:"t1",kind:"track",points:[[5,5],[15,5]],width:2,layer:"Top"},{id:"m1",kind:"track",points:[[8,5],[12,5]],width:1,layer:"Top mask"},{id:"s1",kind:"track",points:[[20,5],[30,5]],width:.3,layer:"Silk"},{id:"s2",kind:"track",points:[[20,5],[30,5]],width:.3,layer:"Bottom silk"});
      const w=openOn(board,{project:{...project,documents:[board]}}),got=kind=>{w.renderNow();return w.scene().batches.flatMap(b=>b.instances).find(x=>x.kind===kind)?.rgba.slice(0,3).map(x=>Math.round(x*255));};
      assert.deepEqual([got("opening"),got("silk")],[[168,171,176],[240,240,240]]);
      const coat=()=>{w.renderNow();return w.scene().batches.find(x=>x.kind==="board").coat;},core=()=>w.scene().core.map(x=>Math.round(x*255));
      assert.deepEqual([coat(),core()],[1,[199,181,128,255]]);
      w.setOption("board",false);assert.deepEqual([coat(),got("copper")],[0,[168,171,176]],"without the mask its copper is bare");w.setOption("board",true);
      const film=board.stackup.layers.find(l=>l.type==="Solder Mask"),was=film.material;film.material="LPI Matte Black";revision++;w.refresh();run(timers);run(frames);assert.equal(coat(),.15);film.material=was;revision++;w.refresh();run(timers);run(frames);
      w.setColor("finishes3d",gold);w.setColor("silks3d",dark);assert.deepEqual([got("opening"),got("silk")],[[212,173,82],[26,26,28]]);
      w.setColor("finishes3d",null);w.setColor("silks3d",null);w.setMask("#e6e6e2");assert.deepEqual([got("opening"),got("silk")],[[168,171,176],[26,26,28]]);
      const print=o=>WaffleSTEP.model({...project,documents:[board]},board,{silk:true,...o}).layers.find(l=>l.kind==="silk").color.map(x=>Math.round(x*255));
      assert.deepEqual([print(),print({boardColor:"#e6e6e2"})],[[240,240,240],[26,26,28]],"an exported board has the print of its mask");
      w.setMask(null);board.stackup.layers.findLast(l=>l.type==="Overlay").color="#e3c52b";revision++;w.refresh();run(timers);run(frames);w.renderNow();
      const both=list=>Object.fromEntries(list.filter(x=>x.kind==="silk").map(x=>[x.side,(x.rgba||x.color).slice(0,3).map(v=>Math.round(v*255))])),each={Top:[240,240,240],Bottom:[227,197,43]};
      assert.deepEqual(both(w.scene().batches.flatMap(b=>b.instances)),each);
      assert.deepEqual(both(WaffleSTEP.model({...project,documents:[board]},board,{silk:true}).layers),each);
      w.close();run(timers);
      for(const v of [a,b,c])v.close();run(timers);
      Object.defineProperty(globalThis,"localStorage",{configurable:true,writable:true,value:real});
    }
    const previousHost=globalThis.WaffleNavHost;
    let completeGeometry;
    install("WaffleNavHost",{project:()=>project,boardGeometry:()=>null,
      prepareBoardGeometry:()=>new Promise(resolve=>{completeGeometry=resolve;})});
    gl=mockGL(2).gl;
    const beforeClose=measured("load");
    const waiting=V.open({doc,stage:elt(),project});
    assert.ok(completeGeometry && !waiting.scene(),"the viewer is waiting for actual geometry");
    waiting.close();
    completeGeometry();await Promise.resolve();
    assert.deepEqual([measured("load").cancelled,measured("load").visible],[beforeClose.cancelled+1,beforeClose.visible],
      "a closed view does not publish late geometry");
    globalThis.WaffleNavHost=previousHost;
    run(timers);

    gl=null;
    const unsupported=elt(), fallback=V.open({doc,stage:unsupported,project});
    assert.ok(fallback.fallback&&V.isOpen(unsupported));
    unsupported.isConnected=false;V.refresh();
    assert.ok(fallback.closed&&!fallback.root.isConnected&&!V.isOpen(unsupported),"detach closes the WebGL fallback");

    gl=mockGL(2).gl;
    const loads=[], ready=new Map(), flush=()=>new Promise(resolve=>nextTask(resolve,0));
    install("WaffleSTEPImport",{cached:text=>ready.get(text)});install("WaffleSTEPJobs",{load(text){
      return new Promise(resolve=>loads.push({text,finish(){const result={parts:[]};ready.set(text,result);resolve(result);}}));
    }});
    const texts=doc.items.filter(i=>i.kind==="part").slice(0,3).map((part,i)=>{
      const p=A.project("Inline STEP "+i), body=p.documents.find(d=>d.kind==="pcb");
      body.outline=[[0,0],[3+i,0],[3+i,2],[0,2]];
      const text=S.export(p,body,{deterministic:true});part.model3d={stepText:text};return text;
    });
    J.record(project);revision++;
    const beforeModels=measured("load");
    v=V.open({doc,stage:elt(),project,revision:()=>revision});await flush();run(timers);run(frames);
    assert.deepEqual(loads.map(job=>job.text),texts.slice(0,1),"only one inline STEP decode is in flight");
    assert.ok(v.scene().hasLayers,"copper and silk can finish before a component model");
    assert.deepEqual([measured("load").ready,measured("load").visible],[beforeModels.ready,beforeModels.visible],
      "a view with requested STEP models still pending is not complete");
    setVisible(false);loads[0].finish();await flush();
    assert.equal(loads.length,1,"settling an inline STEP decode while hidden queues no more work");
    setVisible(true);await flush();
    assert.deepEqual(loads.map(job=>job.text),texts.slice(0,2),"revealing the view resumes at the next body");
    v.close();loads[1].finish();await flush();
    assert.equal(loads.length,2,"settling an inline STEP decode after close queues no more work");
    const fallbackProject=WaffleParts.example(), fallbackBoard=fallbackProject.documents.find(d=>d.kind==="pcb");
    const fallbackPart=fallbackBoard.items.find(i=>i.kind==="part");
    fallbackPart.model3d={stepText:texts[0]};
    let resolveModel;
    install("WaffleSTEPImport",{cached:()=>null});install("WaffleSTEPJobs",{load:()=>new Promise(resolve=>{resolveModel=resolve;})});
    const beforeFallback=measured("load");
    v=V.open({doc:fallbackBoard,stage:elt(),project:fallbackProject});await flush();run(timers);run(frames);
    const boxScene=v.scene();
    assert.ok(resolveModel && boxScene.parts.some(part=>part.id===fallbackPart.id && part.boundsOnly));
    resolveModel({parts:[],error:"unreadable synthetic model"});await flush();
    assert.equal(v.scene(),boxScene,"a resolved failure keeps the submitted bounding-box fallback");
    const afterFallback=measured("load");
    assert.deepEqual([afterFallback.ready-beforeFallback.ready,afterFallback.completed-beforeFallback.completed,
      afterFallback.visible-beforeFallback.visible,afterFallback.failed-beforeFallback.failed],[1,1,0,0]);
    v.close();run(timers);

    // What the view has read of a board's STEP bodies stays with the board through its edits.
    const settle=async()=>{for(let n=0;n<30;n++){run(timers);run(frames);await flush();if(!timers.size&&!frames.size){await flush();if(!timers.size&&!frames.size)return;}}assert.fail("the view is never done");};
    const cube={positions:Float32Array.of(0,0,0,1,0,0,0,1,0),normals:Float32Array.of(0,0,1,0,0,1,0,0,1),indices:Uint32Array.of(0,1,2),color:[.5,.5,.5]};
    const mesh=bytes=>({parts:[{...cube,indices:bytes?Object.defineProperty(cube.indices.slice(),"byteLength",{value:bytes}):cube.indices}],bbox:[0,0,0,1,1,1],stats:{},notes:[]});
    const boardOf=(defs,cover={})=>{
      const p=A.project("Bodies"),d=p.documents.find(d=>d.kind==="pcb");d.outline=[[0,0],[80,0],[80,80],[0,80]];
      defs.forEach((def,i)=>{p.library.push({id:"d"+i,name:"D"+i,...def,footprint:{name:"D",pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[{kind:"circle",style:"package",x:0,y:0,r:1}],...def.footprint}});
        d.items.push({id:"u"+i,kind:"part",def:"d"+i,ref:"U"+i,value:"",x:4+i%10*7,y:4+Math.floor(i/10)*7,angle:0,layer:"Top",pinNets:{}});});
      U.reset();J.record(p);
      const said=[],view=V.open({doc:d,stage:elt(),project:p,revision:()=>revision,info:text=>said.push(text),...cover});
      return {p,d,view,said,drawn:()=>view.scene().parts.filter(x=>x.id&&!x.boundsOnly).map(x=>x.id).sort(),
        async edit(change){J.duringEdit(change);J.record(p);revision++;view.refresh();await settle();}};
    };
    const bodies=(file,model)=>({footprint:{bodyModels:[{id:"m",file,...model}],bodies3d:[{type:"step",side:"Top",ownerSide:"Top",sourceRecord:"b",modelId:"m",at:[0,0],angle:0,rotation:[0,0,0],dz:0}]}});
    {
      // 70 models by their text, and an importer that keeps the last 64 it read.
      const kept=new Map();let read=0;
      install("WaffleSTEPImport",{cached:text=>kept.get(text)});install("WaffleSTEPJobs",{async load(text){
        read++;kept.set(text,text===texts[0]?{parts:[],stats:{},notes:[],error:"damaged"}:mesh());if(kept.size>64)kept.delete(kept.keys().next().value);return kept.get(text);}});
      const b=boardOf(Array.from({length:70},(_,i)=>({model3d:{stepText:texts[0]+" ".repeat(i),offset:[0,0,0],rotation:[0,0,0]}})));
      await settle();
      assert.deepEqual([read,b.drawn().length],[70,69],"the first cannot be read and stays a box");
      await b.edit(()=>{b.d.items[0].x+=1;});
      assert.deepEqual([read,b.drawn().length],[70,69],"moving a part reads no model again, also none that failed");
      b.view.close();run(timers);
    }
    {
      // Bodies stored with the project, by their compressed text or by a file of the folder. One is too large beside the others.
      const size={"a.step":0,"b.step":100*1048576,"c.step":100*1048576};let read=[];
      install("WaffleSTEPImport",{cached:()=>null,cachedAsset:()=>null,assetsLoaded:()=>0});install("WaffleSTEPJobs",{async readAssets(assets,_,receive){for(const a of assets){read.push(a.file);receive(a,mesh(size[a.file]));}}});
      const folder={readModel:async()=>new Uint8Array(1)},file=k=>({model:{mediaType:"model/step",sha256:k.repeat(64),byteLength:9}});
      for(const model of [k=>({zlib:"packed "+k}),file]){
        const b=boardOf([bodies("a.step",model("a")),bodies("b.step",model("b")),bodies("c.step",model("c"))],{folder:()=>folder});
        const hud=()=>b.view.root.children.find(c=>c.className==="v3d-hud").textContent;
        await settle();
        assert.deepEqual([read,b.drawn()],[["a.step","b.step","c.step"],["u0","u1"]]);assert.match(hud(),/STEP body c\.step was omitted/);
        read=[];
        for(let i=0;i<3;i++){
          await b.edit(()=>{b.d.items[0].x+=1;});
          assert.deepEqual([read,b.drawn()],[[],["u0","u1"]],"each body is drawn once after edit "+(i+1)+", and none is read again");
          assert.match(hud(),/STEP body c\.step was omitted/,"and the view still says what is missing");
        }
        await b.edit(()=>{b.d.items.splice(1,1);});
        assert.deepEqual([read,b.drawn()],[["c.step"],["u0","u2"]],"there is room for it now");assert.doesNotMatch(hud(),/omitted/);
        read=[];b.view.close();run(timers);
      }
    }
    {
      // Models that KiCad finds in folders of its own. Without a chosen folder nothing is read and one line tells; then a body from the footprint
      // stands in for the file that is not there, through edits, and only for that one.
      let chosen=false,read=[];const heard={};install("addEventListener",(type,fn)=>{(heard[type]||=[]).push(fn);});const link=k=>"${KICAD10_3DMODEL_DIR}/A.3dshapes/"+k+".step";
      install("WaffleKiCadModels",{known:()=>chosen,read:async l=>{read.push(l);if(!chosen)throw Error("No folder is chosen for KICAD10_3DMODEL_DIR under KiCad 3D model folders.");if(l===link("b"))throw Error("The KiCad 3D model "+l+" was not found.");return new Uint8Array(1);}});
      let sent=[];install("WaffleSTEPJobs",{async readAssets(assets,o,receive){for(const a of assets){sent.push(a.link);let r=mesh();try{await o.readModel(a);}catch(e){r={parts:[],stats:{},notes:[],error:e.message};}receive(a,r);}}});
      const b=boardOf(["a","b","b"].map(k=>({footprint:{model3d:{file:link(k),offset:[0,0,0],rotation:[0,0,0]}}}))),hud=()=>b.view.root.children.find(c=>c.className==="v3d-hud").textContent;
      const seen=()=>b.view.scene().parts.filter(x=>x.id&&!x.boundsOnly).length;
      await settle();
      assert.deepEqual([sent,seen()],[[],3],"nothing is sent to the STEP reader, and every part has a body");assert.match(hud(),/2 KiCad 3D models were not found\. No folder is chosen for KICAD10_3DMODEL_DIR/);
      chosen=true;read=[];for(const fn of heard["atrium-kicad-models-change"])fn();await settle();
      assert.deepEqual([read.sort(),seen()],[[link("a"),link("b")],3]);
      assert.match(hud(),/The KiCad 3D model .*b\.step was not found\. A body drawn from the footprint stands in for it\./);assert.doesNotMatch(hud(),/2 KiCad 3D models/);
      read=[];await b.edit(()=>{b.d.items[0].x+=1;});
      assert.deepEqual([read,seen()],[[],3],"an edit reads neither again");assert.match(hud(),/b\.step was not found/);
      b.view.close();run(timers);
      // A part with one model there and one lost shows the one, without a box round it, whichever of them is first and after an edit too.
      const pose={offset:[0,0,0],rotation:[0,0,0]},two=boardOf([["a","b"],["b","a"]].map(([x,y])=>({footprint:{model3d:{file:"x.step",link:link(x),...pose,more:[{modelId:"m2",...pose}]},bodyModels:[{id:"m2",file:"y.step",link:link(y)}]}})));
      const bodiesOf=()=>["u0","u1"].map(id=>two.view.scene().parts.filter(x=>x.id===id&&!x.boundsOnly).length),line=()=>two.view.root.children.find(c=>c.className==="v3d-hud").textContent;
      await settle();assert.deepEqual(bodiesOf(),[1,1]);assert.match(line(),/b\.step was not found/);assert.doesNotMatch(line(),/stands? in for/);
      await two.edit(()=>{two.d.items[0].x+=1;});assert.deepEqual(bodiesOf(),[1,1]);
      two.view.close();run(timers);
    }
    {
      // A lost WebGL context: nothing is drawn, also when the part under the pointer changes colour, until the context is back.
      const b=boardOf([{}]);await settle();b.view.camera({yaw:-90,pitch:90});await settle();
      const send=(type,more)=>{for(const fn of b.view.canvas.listeners[type]||[])fn({type,preventDefault(){},stopPropagation(){},...more});};
      send("webglcontextlost");
      const at=M.project(b.view.lastMatrices.vp,[4,-4,2],500,360);
      assert.equal(b.view.hover(...at)?.id,"u0");run(frames);b.view.renderNow();
      send("webglcontextrestored");await settle();
      assert.ok(b.view.scene().batches.every(x=>x.gl),"the restored context has the scene");
      b.view.close();run(timers);
    }
    {
      // Collisions by Component Clearance rules: each pair by its own rule, and only by one that holds as the board lies.
      const body={footprint:{height:1,shapes:[{kind:"path",layer:"Mechanical 13",closed:true,points:[[-2,-1],[2,-1],[2,1],[-2,1]]}]}},b=boardOf([body,body,body,body]);
      b.d.items.forEach((part,i)=>{part.x=[10,14.1,40,44.1][i];part.y=10;});
      const rule=(id,priority,gap,more,only)=>({id,type:"componentClearance",name:id,comment:"",enabled:true,priority,scope:only?WaffleDesignQueryRecord.create('part where component.designator = "'+only+'"'):WaffleDesignQueryRecord.selector("all"),
        scope2:WaffleDesignQueryRecord.selector("all"),gap,vertical:gap,mode:"bodies",fold:"both",board:true,...more});
      const collide=async rules=>{const set=WaffleRules.create();set.list=rules;WaffleRules.store(b.d,b.p,set);const found=await b.view.collisions(true);return [found.map(f=>f.a.ref+f.b.ref).sort(),b.view.collisions().text.replace(/ · [\d.]+ ms$/,"")];};
      assert.deepEqual(await collide([rule("near",1,.25)]),[["U0U1","U2U3"],"2 clearance issues (closer than 0.25 / 0.25 mm): U0 ↔ U1 0.10 mm, U2 ↔ U3 0.10 mm"]);
      assert.deepEqual(await collide([rule("exempt",1,.05,{mode:"boxes"},"U0"),rule("rest",2,.25)]),[["U2U3"],"1 clearance issue (closer than their rules allow): U2 ↔ U3 0.10 mm"]);
      const source=[rule("source",1,.25,{mode:"authored"})];
      assert.deepEqual(await collide(source),[[],"No collisions (closer than 0.25 / 0.25 mm) · 4 parts not fully checked"]);
      // An enclosure the board names, whose shape is not there, is no part and was not checked.
      b.d.mcad={enclosure:{name:"case.step",gap:1}};
      assert.deepEqual(await collide(source),[[],"No collisions (closer than 0.25 / 0.25 mm) · 4 parts not fully checked · enclosure case.step not loaded, not checked"]);
      assert.deepEqual(await collide([]),[[],"No collisions (touching) · enclosure case.step not loaded, not checked"]);
      delete b.d.mcad;
      WaffleRigidFlex.addBend(b.d,{name:"B",a:[70,-1],b:[70,81],angle:90,radius:2});
      assert.deepEqual(await collide([rule("bent",1,.25,{fold:"folded"})]),[[],"Collisions not checked: no Component Clearance rule covers the flat board"]);
      assert.deepEqual(await collide([]),[[],"No collisions (touching)"]);b.d.items[1].x=11;
      assert.deepEqual(await collide([]),[["U0U1"],"1 collision (touching): U0 ↔ U1"],"without a rule, what touches");
      b.view.close();run(timers);
    }
  } finally {
    trace.stop();
    V.close();run(timers);U.reset();
    for(const [name,descriptor] of restored)if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];
  }
}

// The kept meshes follow the definition that the active variant fits, which no part of the board names.
{
  const p=A.project("Alternate"),d=p.documents.find(d=>d.kind==="pcb"),def=(id,height)=>({id,name:id,prefix:"U",footprint:{name:id,height,pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[{kind:"circle",style:"package",x:0,y:0,r:1}]}});
  d.outline=[[0,0],[20,0],[20,20],[0,20]];d.items.push({id:"u",kind:"part",def:"base",ref:"U1",x:9,y:9,angle:0,layer:"Top",pinNets:{}});
  p.library.push(def("base",1));p.variants=[{id:"v",name:"V",parts:{u:{alternate:{def:"other"}}}}];p.activeVariant="v";
  WaffleUndoStore.reset();WaffleJournal.record(p);let rev=0;
  const height=()=>{const z=V.buildScene(V.meshFor(p,d,++rev,false).meshed).parts.find(x=>x.id==="u").box;return +(z[5]-z[2]).toFixed(3);};
  const edit=change=>{WaffleJournal.duringEdit(change);WaffleJournal.record(p);return height();};
  assert.equal(height(),1,"the alternate is not in the library yet");
  assert.equal(edit(()=>{p.library.push(def("other",3));}),3);
  assert.equal(edit(()=>{p.library[p.library.findIndex(x=>x.id==="other")]=def("other",5);}),5);
  const kept=V.meshFor(p,d,rev,false);
  edit(()=>{p.library.push(def("unrelated",2));});
  assert.equal(V.meshFor(p,d,rev,false),kept,"another definition keeps the meshes");
  // So does the alternate of a part that is not fitted. When nothing can name what changed, the meshes are built again.
  p.variants[0].parts.gone={fitted:false,alternate:{def:"unfitted"}};d.items.push({id:"gone",kind:"part",def:"base",ref:"U2",x:15,y:9,angle:0,layer:"Top",pinNets:{}});
  edit(()=>{p.library.push(def("unfitted",2));});
  const before=V.meshFor(p,d,rev,false);
  edit(()=>{p.library[p.library.findIndex(x=>x.id==="unfitted")]=def("unfitted",4);});
  assert.equal(V.meshFor(p,d,rev,false),before,"an alternate that is not fitted");
  p.library[p.library.findIndex(x=>x.id==="other")]=def("other",7);WaffleUndoStore.reset();WaffleJournal.record(p);
  assert.equal(height(),7,"a change the journal does not name");
  const store=WaffleJournal;
  try{globalThis.WaffleJournal={...store,libraryChanges:()=>null};assert.equal(edit(()=>{p.library[p.library.findIndex(x=>x.id==="other")]=def("other",9);}),9,"nor when its log no longer reaches back");}
  finally{globalThis.WaffleJournal=store;}
  WaffleUndoStore.reset();
}

// ---- lazy loading ---------------------------------------------------------------------
{
  const html=fs.readFileSync(path.join(__dirname,"../../app/index.html"),"utf8"),editor=fs.readFileSync(path.join(__dirname,"../../app/shell/workbench/editor.js"),"utf8");
  assert.ok(!/<script[^>]+view3d\.js/.test(html),"view3d.js is not loaded at startup");
  assert.ok(!/<link[^>]+view3d\.css/.test(html),"view3d.css is not loaded at startup");
  const at=editor.indexOf("function load3D(then){");
  if(at<0)log("SKIP lazy-load check: the view3d integration patch is not applied to editor.js");
  else{
    // Run the editor's public loader against the registry, including a failed first demand.
    let end=at,depth=0;for(let i=editor.indexOf("{",at);i<editor.length;i++){if(editor[i]==="{")depth++;else if(editor[i]==="}"&&--depth===0){end=i+1;break;}}
    const src=editor.slice(at,end),requests=[],notes=[];
    let ready=false;
    const G={WaffleLazy:{
      has:name=>name==="Waffle3D"&&ready,
      need:name=>({then:(resolve,reject)=>requests.push({name,resolve,reject})})
    }};
    const load=new Function("info","globalThis","let load3DBusy=false;"+src+";return load3D;")(text=>notes.push(text),G);
    let opened=0;
    load(()=>opened++);load(()=>opened++);
    assert.equal(requests.length,1,"one registry request while loading");
    assert.equal(requests[0].name,"Waffle3D");
    requests[0].reject();
    assert.equal(opened,0,"a failed load never opens the scene");
    assert.match(notes.at(-1),/Export → 3D model…/,"failure offers the 3D model export");
    load(()=>opened++);
    assert.equal(requests.length,2,"retry after a failure");
    ready=true;requests[1].resolve();
    assert.equal(opened,1,"opens once after its dependencies are ready");
    load(()=>opened++);
    assert.equal(opened,2);
    assert.equal(requests.length,2,"a warm open makes no new request");
    log("lazy load: one registry request on the first 3, none at startup");
  }
}

// ---- synthetic 500-part, 10k-hole board: CPU side of opening and picking -------------
{
  const lib=project.library,res=lib.find(d=>d.id==="std-r"),hdr=lib.find(d=>/header/i.test(d.name));
  const p=A.project("Big",lib),d=p.documents.find(x=>x.kind==="pcb");
  d.outline=[[0,0],[200,0],[200,150],[0,150]];
  let n=0;
  for(let i=0;i<25&&n<500;i++)for(let j=0;j<20&&n<500;j++,n++){const def=n%10===0?hdr:res;
    d.items.push({id:"p"+n,kind:"part",def:def.id,ref:(def===res?"R":"J")+n,x:6+i*7.6,y:5+j*7,angle:(n%4)*90,layer:n%3?"Top":"Bottom",pinNets:{}});}
  for(let k=0;k<20000;k++){const x=2+(k%140)*1.4,y=3.2+Math.floor(k/140)*2.07;if(y>148)break;d.items.push({id:"v"+k,kind:"via",x,y,diameter:.5,drill:.25,layer:"Multi"});}
  const t0=now(),c=V.meshFor(p,d,1,false),t1=now(),scene=V.buildScene({parts:c.meshed.parts}),t2=now();
  assert.equal(scene.parts.length,500);
  assert.ok(scene.batches.filter(b=>b.kind==="component").length<=8,"500 parts share a handful of bodies");
  const cam=M.cameraFor(scene.box,1.6,M.HOME);let hits=0;const t3=now();
  for(let i=0;i<200;i++){const r=M.ray(cam,1.6,(i%20)/10-0.95,Math.floor(i/20)/5-0.95);if(V.pick(scene,r.o,r.d,{}).inst)hits++;}
  const t4=now();
  const r=M.ray({...cam,yaw:-90,pitch:90},1.6,0.01,0.02),t5=now(),hb=V.pick(scene,r.o,r.d,{surfaces:true}),t6=now();
  assert.equal(hb.inst?.kind,"board","surface pick reaches the board");
  log("synthetic: model+mesh "+(t1-t0).toFixed(0)+" ms, scene "+(t2-t1).toFixed(1)+" ms, "+scene.triangles+" triangles (no copper/silk), "+(scene.cpuBytes/1048576).toFixed(1)+" MB; hover pick "+((t4-t3)/200).toFixed(3)+" ms ("+hits+"/200 hits); board surface pick "+(t6-t5).toFixed(1)+" ms");
}
// Every edit builds the view again: the state before it goes, or the memory of an open view grows with each edit.
async function earlierStates() {
  const gc=globalThis.gc||(()=>{try{require("node:v8").setFlagsFromString("--expose-gc");return require("node:vm").runInNewContext("gc");}catch{return null;}})();
  if(!gc)return;
  const p=A.project("States"),d=p.documents.find(d=>d.kind==="pcb"),part={id:"u",kind:"part",def:"base",ref:"U1",x:9,y:9,angle:0,layer:"Top",pinNets:{}},states=[];
  d.outline=[[0,0],[20,0],[20,20],[0,20]];d.items.push(part);
  p.library.push({id:"base",name:"base",prefix:"U",footprint:{name:"base",height:1,pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[]}});
  WaffleUndoStore.reset();WaffleJournal.record(p);
  for(let k=0;k<8;k++){
    part.x+=.1;WaffleJournal.record(p,{doc:d,items:[part]});
    states.push(new WeakRef(V.meshFor(p,d,k+1,false).meshed));
    await new Promise(done=>setTimeout(done));
  }
  gc();await new Promise(done=>setTimeout(done));gc();
  const held=states.map(state=>state.deref()!==undefined);
  assert.equal(held.at(-1),true);assert.ok(held.filter(Boolean).length<=2,"states held: "+held);
  WaffleUndoStore.reset();
}
require("../support/async-suite.cjs")(async()=>{
  await viewerLifetime();
  await earlierStates();
  log("PASS view3d: camera maths, instanced scene, picking, layer compaction, cache, GL and STEP lifetime, fallback and lazy loading.");
});
