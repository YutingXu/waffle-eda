"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
globalThis.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
// View Configuration overrides persist in localStorage; isolate the test from any real store.
const store=new Map(),storage={getItem:k=>store.has(k)?store.get(k):null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)};
Object.defineProperty(globalThis,"localStorage",{value:storage,configurable:true,writable:true});
for(const m of ["theme","model","source-file","pcb-import","altium-rules","io","spatial","connectivity","pcb-appearance","canvas"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const PCB=WafflePCBAppearance;
function recorder(){
  const marks=[],stack=[];let path=[];
  const target={
    beginPath(){path=[];},moveTo(...a){path.push(["M",...a]);},lineTo(...a){path.push(["L",...a]);},
    arc(...a){path.push(["A",...a]);},ellipse(...a){path.push(["E",...a]);},rect(...a){path.push(["R",...a]);},
    fill(){marks.push(["fill",this.fillStyle,path]);},stroke(){marks.push(["stroke",this.strokeStyle,path]);},
    fillRect(){marks.push(["surface",this.fillStyle]);},fillText(t){marks.push(["text",this.fillStyle,t]);},
    save(){stack.push([this.fillStyle,this.strokeStyle]);},restore(){[this.fillStyle,this.strokeStyle]=stack.pop();}
  };
  return {marks,ctx:new Proxy(target,{get:(obj,k)=>obj[k]??(()=>{})})};
}
const {marks,ctx}=recorder(),view=WaffleCanvas.create({getContext:()=>ctx,getBoundingClientRect:()=>({width:900,height:640})});
const board=Waffle.sheet("pcb","Layers");
board.outline=[[-8,-6],[8,-6],[8,6],[-8,6]];
const trace=(id,y,layer)=>({id,kind:"track",points:[[-5,y],[5,y]],width:.35,layer,net:id});
const pad={x:0,y:0,w:1,h:1,drill:0,number:"1",layer:"Top"};
const footprint={shapes:[{kind:"path",points:[[-1,1],[1,1]],layer:"Silk",width:.12}],pads:[pad]};
const part={id:"u",kind:"part",layer:"Top",def:"fp",ref:"U1",x:0,y:3,angle:0,pinNets:{}};
const through={id:"v",kind:"via",x:1,y:-2,diameter:1,drill:.45,layer:"Multi"};
const blind={...through,id:"b",x:4,fromLayer:"Top",toLayer:"Inner 1"};
const top=trace("red",0,"Top"),bottom=trace("blue",0,"Bottom"),defs=new Map([["fp",{footprint}]]);
board.items=[top,part,through,blind,bottom];
view.fit(board,defs);
function render(opts){marks.length=0;view.render(board,defs,{grid:false,...opts});return marks;}
const stroked=(ink,kind="stroke")=>marks.findIndex(m=>m[0]===kind&&m[1]===ink);
render({layer:"Top"});assert.equal(marks[0][1],PCB.system.workspace);
assert.ok(stroked(PCB.color("Bottom"))<stroked(PCB.color("Top")));
assert.ok(stroked(PCB.color("Top"),"fill")>=0,"SMD lands use their own copper color");
assert.ok(stroked(PCB.color("Silk"))>stroked(PCB.color("Top")));
const holeAt=()=>marks.findIndex(m=>m[0]==="fill"&&m[1]===PCB.system.hole);
assert.ok(holeAt()>stroked(PCB.color("Silk")),"vias paint above the overlay");
assert.ok(marks.some(m=>m[0]==="fill"&&m[1]===PCB.system.hole&&m[2][0][0]==="A"&&m[2][0][3]===.225),"drill radius follows finished diameter");
assert.ok(marks.some(m=>m[0]==="fill"&&m[1]===PCB.color("Inner 1")),"a blind via's ring shows its span's end layer");
assert.equal(view.hit(board,defs,[2,0],{layer:"Top"}),top);
render({layer:"Bottom"});assert.ok(stroked(PCB.color("Bottom"))>stroked(PCB.color("Top")));
assert.equal(view.hit(board,defs,[2,0],{layer:"Bottom"}),bottom);
render({layerMode:"single",layer:"Bottom"});
assert.equal(stroked(PCB.color("Top")),-1);assert.equal(stroked(PCB.color("Silk")),-1);assert.equal(stroked(PCB.color("Top"),"fill"),-1);
assert.equal(marks.filter(m=>m[0]==="fill"&&m[1]===PCB.system.hole).length,1,"only the through via reaches Bottom");
assert.ok(stroked(PCB.color("Bottom"),"fill")>=0,"a via takes the current copper layer's colour");
assert.equal(view.hit(board,defs,[4,-2],{layerMode:"single",layer:"Bottom"}),null);
assert.equal(view.selectable(part,board,{layer:"Bottom",layerMode:"single"},defs),false);
render({layerMode:"dim",layer:"Bottom"});assert.ok(stroked(PCB.system.dim)>=0);assert.ok(stroked(PCB.color("Bottom"))>=0);
render({hidden:new Set(["Multi","Silk"])});assert.equal(holeAt(),-1);assert.equal(stroked(PCB.color("Silk")),-1);
// Mixed footprint artwork and free board objects share the renderer's layer order.
{
  const mixed=Waffle.sheet("pcb","Mixed artwork");
  mixed.outline=board.outline;
  const ref={field:"ref",at:[0,-1],angle:0,size:.8,layer:"Mechanical 5"};
  const note={field:"value",at:[0,1],angle:0,size:.8,layer:"Mechanical 4"};
  const placed={...part,id:"p",layer:"Bottom",value:"18Ω",designator:{x:0,y:-1},boardLabels:[ref,note]};
  const shape={...footprint.shapes[0],layer:"Mechanical 3"};
  const mixedDefs=new Map([["fp",{footprint:{shapes:[shape,{...shape,layer:"Bottom silk"}],pads:[pad]}}]]);
  const string={id:"text",kind:"label",text:"Artwork",x:1,y:1,size:.6};
  const via={...through,layer:undefined};
  const smd={...pad,kind:"pad",layer:undefined},drilled={...smd,drill:.3};
  assert.deepEqual([string,via,smd,drilled,{...via,layer:"Inner 1"}].map(WaffleLayers.boardLayer),["Silk","Multi","Top","Multi","Inner 1"]);
  assert.ok(PCB.layerRank("Inner 1",{layer:"Top"})>PCB.layerRank("Inner 126",{layer:"Top"}));
  assert.ok(PCB.layerRank("Inner 1",{layer:"Top",flipped:true})<PCB.layerRank("Inner 126",{layer:"Top",flipped:true}));
  mixed.items=[placed,trace("mechanical",.5,"Mechanical 2"),string,trace("mask-b",0,"Bottom mask"),trace("mask-t",0,"Top mask"),top,bottom,via];
  view.fit(mixed,mixedDefs);
  const paintOrder=(flipped,options={})=>{
    view.setFlipped(flipped);
    const layers=[],opts={layer:"Top",grid:false,origin:false,...options};
    view.render(mixed,mixedDefs,{...opts,recordLayer:layer=>{if(layer)layers.push(layer);}});
    assert.deepEqual(view.internals().paintOrder(mixed,mixedDefs,opts),layers,"the GPU tie-order lookup uses the same layers as the painter");
    return layers;
  };
  const below=["Mechanical 3","Mechanical 4","Mechanical 2","Bottom","Top","Bottom mask","Top mask"];
  assert.deepEqual(paintOrder(false),[...below,"Bottom silk","Silk","Multi"]);
  assert.deepEqual(paintOrder(true),[...below,"Silk","Bottom silk","Multi"]);
  assert.deepEqual(paintOrder(true,{layer:"Mechanical 4",layerMode:"single"}),["Mechanical 4"]);
  assert.deepEqual(paintOrder(false,{hidden:new Set(["Mechanical 4","Bottom silk"])}),below.filter(l=>l!=="Mechanical 4").concat("Silk","Multi"));
  delete placed.designator;
  placed.showValue=false;
  view.invalidate(mixed,[placed]);
  assert.deepEqual(paintOrder(false).slice(0,3),["Mechanical 3","Mechanical 5","Mechanical 2"],"native reference returns when the placed reference is removed");
  view.fit(board,defs);
}
// A via is one copper ring and one dark drill: two discs, no outlines, in the current layer's copper colour
// (tenting adds nothing); a blind via 8 px across splits its ring into its span's colours; filled and
// back-drilled vias add one mark at zoom (viastack.js paintMarks).
{
  require("../../app/packages/pcb-stackup/viastack.js");
  const one=Waffle.sheet("pcb","Via");one.outline=[[-2,-2],[2,-2],[2,2],[-2,2]];
  const v={id:"t",kind:"via",x:0,y:0,diameter:.6,drill:.3,layer:"Multi",net:"N",tent:{top:true,bottom:true}};
  one.items=[v];view.fit(one,new Map());
  const drawn=opts=>{marks.length=0;view.render(one,new Map(),{grid:false,origin:false,...opts});
    return marks.filter(m=>(m[0]==="fill"||m[0]==="stroke")&&m[2].length===1&&["A","E"].includes(m[2][0][0])).map(m=>[m[0],m[1]]);};
  assert.deepEqual(drawn({layer:"Top"}),[["fill",PCB.color("Top")],["fill",PCB.system.hole]],"tented through via on Top: ring and drill");
  assert.deepEqual(drawn({layer:"Bottom"}),[["fill",PCB.color("Bottom")],["fill",PCB.system.hole]],"the ring follows the current layer");
  assert.deepEqual(drawn({layer:"Top",layerMode:"dim"}),[["fill",PCB.color("Top")],["fill",PCB.system.hole]]);
  assert.deepEqual(drawn({layer:"Silk"}),[["fill",PCB.color("Multi")],["fill",PCB.system.hole]],"a non-copper current layer keeps the Multi-Layer colour");
  v.fromLayer="Top";v.toLayer="Inner 1";
  assert.deepEqual(drawn({layer:"Top"}),[["fill",PCB.color("Top")],["fill",PCB.color("Top")],["fill",PCB.color("Inner 1")],["fill",PCB.system.hole]],"blind: ring in its two span colours");
  assert.deepEqual(drawn({layer:"Bottom",layerMode:"dim"}),[["fill",PCB.system.dim],["fill",PCB.system.hole]],"off its span in the dimmed mode: one dim ring");
  delete v.fromLayer;delete v.toLayer;v.ipc4761="V";
  assert.deepEqual(drawn({layer:"Top"}),[["fill",PCB.color("Top")],["fill",PCB.system.hole],["fill","#6e737a"]],"filled: the drill shows closed");
  delete v.ipc4761;v.backdrill={from:"Bottom",to:"Inner 2",diameter:.5};
  assert.deepEqual(drawn({layer:"Top"}).map(m=>m[0]),["fill","fill","stroke"],"back-drilled: one ring at the drill's edge");
  assert.equal(WaffleViaStack.hasMark({kind:"via",tent:{top:true,bottom:true}}),false,"tenting draws no mark");
  view.fit(board,defs);
}
render({selectedIds:new Set(["blue","u"])});assert.ok(stroked(PCB.system.selection)>=0);assert.ok(stroked(PCB.system.selection,"fill")>=0);
// Altium's default 2D scheme, distinct from every system ink the renderer uses.
const altium={Top:"#ff0000",Bottom:"#0000ff",Silk:"#ffff00","Bottom silk":"#808000","Top paste":"#808080","Bottom paste":"#800000",
  "Top mask":"#800080","Bottom mask":"#ff00ff",Multi:"#c0c0c0"};
for(const [k,v] of Object.entries(altium))assert.equal(PCB.color(k),v,k);
assert.equal(PCB.system.board,"#000000");assert.equal(PCB.system.selection,"#ffffff");
const inks=[...Object.keys(altium),"Keepout","Mechanical","Mechanical 2","Drill guide","Drill drawing",...Array.from({length:6},(_,i)=>"Inner "+(i+1))].map(PCB.color);
for(const key of ["selection","dim","hole","padHole","board","workspace","connection","boardGrid","boardGridCoarse"])assert.ok(!inks.includes(PCB.system[key]),key);
assert.equal(new Set(Object.values(PCB.system)).size,Object.keys(PCB.system).length,"system colors are distinct");
assert.equal(WaffleLayers.name("Inner 2"),"Mid-Layer 2");assert.equal(PCB.group("Inner 2"),"Signal Layers");
assert.equal(PCB.group("Mechanical 13"),"Mechanical Layers");assert.equal(PCB.group("Top mask"),"Other Layers");
// Ratsnest is Altium's thin solid connection line.
const unrouted=Waffle.sheet("pcb","Unrouted");
unrouted.items=[{id:"p1",kind:"pad",net:"N",x:0,y:0,w:1,h:1,layer:"Top"},{id:"p2",kind:"pad",net:"N",x:6,y:0,w:1,h:1,layer:"Top"}];
let dashed=false;ctx.setLineDash=a=>{dashed=a.length>0;};
view.fit(unrouted,new Map());marks.length=0;view.render(unrouted,new Map(),{grid:false,showUnrouted:true});
assert.ok(marks.some(m=>m[0]==="stroke"&&m[1]===PCB.system.connection));assert.equal(dashed,false);
delete ctx.setLineDash;view.fit(board,defs);
// The current layer draws above everything once other layers are dimmed.
assert.ok(PCB.order("Bottom","Bottom","dim")>PCB.order("Multi","Bottom","dim"));assert.ok(PCB.order("Bottom","Bottom")<PCB.order("Silk","Bottom"));
// User colors flow through every consumer, persist, and reset to Altium's defaults.
assert.ok(PCB.setColor("Top","#12AB34"));assert.equal(PCB.color("Top"),"#12ab34");assert.ok(PCB.isCustom("Top"));
assert.ok(!PCB.setColor("Top","red"));assert.ok(PCB.setSystem("board","#101010"));assert.equal(PCB.system.board,"#101010");
assert.ok(PCB.setOpacity("track",.5));assert.equal(PCB.opacity.track,.5);
render({layer:"Top"});assert.ok(stroked("#12ab34")>=0);assert.ok(marks.some(m=>m[0]==="fill"&&m[1]==="#101010"));
const saved=JSON.parse(store.get(PCB.storageKey));
assert.deepEqual(saved,{colors:{Top:"#12ab34"},system:{board:"#101010"},opacity:{track:.5}});
PCB.reset();assert.equal(PCB.color("Top"),"#ff0000");assert.equal(PCB.system.board,"#000000");assert.equal(PCB.opacity.track,1);
assert.deepEqual(JSON.parse(store.get(PCB.storageKey)),{colors:{},system:{},opacity:{}});
store.set(PCB.storageKey,"{not json");assert.doesNotThrow(()=>PCB.setColor("Bottom","#0000ff"));
store.set(PCB.storageKey,JSON.stringify({colors:{Top:"#010203",Silk:"yellow"},system:{selection:"#fafafa",bogus:"#000001"},opacity:{pour:2}}));
if(require.cache)delete require.cache[require.resolve("../../app/packages/pcb-editing/pcb-appearance.js")];
require("../../app/packages/pcb-editing/pcb-appearance.js");const reopened=WafflePCBAppearance;globalThis.WafflePCBAppearance=PCB;
assert.notEqual(reopened,PCB);assert.equal(reopened.color("Top"),"#010203");assert.equal(reopened.color("Silk"),"#ffff00");
assert.equal(reopened.system.selection,"#fafafa");assert.equal(reopened.system.bogus,undefined);assert.equal(reopened.opacity.pour,1);
board.items.push(trace("off sheet",30,"Top"));view.fit(board,defs,"board");const edgeOnly=view.scale();
view.fit(board,defs,"document");assert.ok(view.scale()<edgeOnly);
console.log("PASS Altium default palette and system colors; persisted user colors, opacity and reset; solid connection lines.");
console.log("PASS 2D layer palette; active copper and footprint draw order; exact drill sizes and blind-via spans; layer visibility, hit and selection; separate board and artwork zoom.");
{
  // Independently constructed Texts6 and Components6 records. A centred designator on a
  // rotated part and a right-anchored free label have deliberately distinct legacy origins.
  require("../../app/shared/geometry-graphics/vectorize.js");require("../../app/packages/pcb-editing/pcb-text-rich.js");require("../../app/packages/pcb-editing/pcb-text.js");
  const block = b => { const length=Buffer.alloc(4);length.writeUInt32LE(b.length,0);return Buffer.concat([length,b]); };
  const props = s => block(Buffer.from(s+"\0","latin1"));
  function textRecord(text,owner,anchor,x,y,options={}) {
    const g=Buffer.alloc(252),point=(k,n)=>g.writeInt32LE(Math.round(n/.00000254),k);
    g[0]=33;g.writeUInt16LE(65535,3);g.writeUInt16LE(65535,5);g.writeUInt16LE(owner,7);
    point(13,2);point(17,3);point(21,2);g.writeDoubleLE(45,27);
    g[41]=owner!==65535?1:0;g[43]=1;point(124,4);point(128,1);g[132]=anchor;g[240]=1;point(244,x);point(248,y);
    if(options.comment){g[40]=1;g[41]=0;}
    if(options.stroke){g[43]=0;point(36,.2);}
    if(options.baseline)g[240]=0;
    if(options.bottom)g[0]=34;
    if(options.frame)g[230]=1;
    return Buffer.concat([Buffer.from([5]),block(g),block(Buffer.concat([Buffer.from([text.length]),Buffer.from(text)]))]);
  }
  const streams=new Map([["board6/data",props("|RECORD=Board")],["components6/data",props("|SOURCEDESIGNATOR=U1|SOURCECOMMENT=4k7|COMMENTON=TRUE|X=8mm|Y=7mm|ROTATION=90")],
    ["texts6/data",Buffer.concat([textRecord("U1",0,5,20,15),textRecord("AB",65535,9,23,15),
      textRecord(".Comment",0,7,14,10,{comment:true,stroke:true,bottom:true}),
      textRecord("A1",65535,7,99,99,{baseline:true,bottom:true}),textRecord("A\r\nB",65535,3,10,8,{frame:true})])]]);
  // Two invented triangular letters with counters. The bank is shared by
  // text indices 0 and 1; no browser font provider is installed in this test.
  const u32=v=>{const b=Buffer.alloc(4);b.writeUInt32LE(v,0);return b;};
  function triangle(ch,advance){
    const rings=[[[0,0],[200000,0],[0,200000]],[[20000,20000],[20000,40000],[40000,20000]]];
    const contours=Buffer.concat([u32(2),u32(0),u32(1),...rings.flatMap(r=>[u32(r.length),...r.map(q=>{
      const p=Buffer.alloc(16);p.writeDoubleLE(q[0],0);p.writeDoubleLE(q[1],8);return p;
    })])]);
    const head=Buffer.alloc(22);head.writeUInt16LE(ch.charCodeAt(0),0);head.writeInt32LE(advance,10);
    head.writeUInt32LE(contours.length+4,14);
    return Buffer.concat([head,u32(contours.length),contours]);
  }
  streams.set("lettersgeometry/data",Buffer.concat([u32(4),...Array.from("ABU1",ch=>triangle(ch,300000)),u32(2),u32(0),u32(1)]));
  // Openings are independent per face. A one-sided tented via, a
  // hole-only pad, and a manual zero on an SMD pad all survive plotting.
  function material(type,x,flags,w,h,drill,manual,corner=null,stack=null){
    const b=Buffer.alloc(type===2?202:321),dim=(off,n)=>b.writeInt32LE(Math.round(n/.00000254),off);
    b[0]=type===2 && !drill?1:74;b[1]=flags;
    b.writeUInt16LE(65535,3);b.writeUInt16LE(65535,5);b.writeUInt16LE(65535,7);
    dim(13,x);dim(17,2);dim(21,w);dim(25,h);
    if(type===3){
      dim(25,drill);b[29]=1;b[30]=32;b[66]=manual==null?1:2;dim(54,manual||0);
      return Buffer.concat([Buffer.from([3]),block(b)]);
    }
    b[49]=1;b[60]=1;dim(45,drill);b[101]=1;b[102]=manual==null?1:2;dim(90,manual||0);
    if(stack){b[62]=1;b[50]=1;b[51]=1;stack.forEach((n,j)=>dim(29+j*4,n));}
    const extended=Buffer.alloc(corner==null ? 0 : 596);
    if(corner!=null){extended[532]=9;extended[564]=corner;}
    return Buffer.concat([Buffer.from([2]),...Array.from({length:4},()=>block(Buffer.alloc(0))),block(b),block(extended)]);
  }
  const maskStreams=new Map([["board6/data",props("|RECORD=Board")],
    ["vias6/data",Buffer.concat([material(3,2,32,.6,.6,.3,.05),material(3,6,64,.6,.6,.3,null)])],
    ["pads6/data",Buffer.concat([material(2,10,0,0,0,1,.8),material(2,12,0,1,1,0,0),material(2,14,0,2,1,0,null,25),
      material(2,16,0,1,1,.3,.1,null,[1,1,2,2]),material(2,18,0,0,0,.3,0,null,[0,0,1,1])])]]);
  function copperTrace(layer,y){
    const g=Buffer.alloc(40);g[0]=layer;
    for(const n of [3,5,7])g.writeUInt16LE(65535,n);
    for(const [k,v] of [[13,1],[17,y],[21,3],[25,y],[29,.6]])g.writeInt32LE(Math.round(v/.00000254),k);
    return Buffer.concat([Buffer.from([4]),block(g)]);
  }
  maskStreams.set("tracks6/data",Buffer.concat([copperTrace(1,1),copperTrace(32,4),copperTrace(1,3)]));
  maskStreams.set("extendedprimitiveinformation/data",Buffer.concat([
    props("|PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Track|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL=0mil|PASTEMASKEXPANSIONMODE=None"),
    props("|PRIMITIVEINDEX=1|PRIMITIVEOBJECTID=Track|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL=-0.31mm|PASTEMASKEXPANSIONMODE=Manual|PASTEMASKEXPANSION_MANUAL=0.1mm")]));
  const sample=WafflePCB.read("Apertures.PcbDoc",maskStreams,null),board=sample.documents[0],project=Waffle.project("Apertures",[]);
  board.outline=[[0,0],[14,0],[14,-5],[0,-5]];project.documents=[board];project.library=sample.library;
  const hole=board.items.find(i=>i.holeOnly);assert(hole && hole.drill>0 && !hole.plotLand);
  assert.deepEqual(board.items.filter(i=>i.kind==="via").map(v=>v.tent),[{top:true,bottom:false},{top:false,bottom:true}]);
  for(const m of ["zip","fab-outputs"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const built=WaffleFabOutputs.build(project,board.id,{origin:"absolute",tentVias:true});
  const film=ext=>require("../formats/gerber-compare.cjs").parseGerber(built.files.find(f=>f.name.endsWith("."+ext)).content).flashes;
  function aperture(ext,x){
    const flash=film(ext).find(f=>Math.abs(f.x-x)<.00001);
    return flash && flash.ap.params[0];
  }
  assert.equal(aperture("GTS",2),undefined);assert(Math.abs(aperture("GBS",2)-.7)<.00001);
  assert(Math.abs(aperture("GTS",6)-.8032)<.00001);assert.equal(aperture("GBS",6),undefined);
  assert(Math.abs(aperture("GTS",10)-1.6)<.00001);assert.equal(aperture("GTL",10),undefined);
  assert(Math.abs(aperture("GTS",12)-1)<.00001,"manual zero overrides the fabrication default");
  const copperTracks=board.items.filter(i=>i.kind==="track"),parseExt=(f,ext)=>require("../formats/gerber-compare.cjs").parseGerber(f.files.find(a=>a.name.endsWith("."+ext)).content);
  const close=(a,b)=>Math.abs(a-b)<.000005;
  assert.deepEqual(copperTracks.map(i=>[i.maskExpansion,i.pasteExpansion]),[[0,undefined],[-.31,.1],[undefined,undefined]]);
  const topOpening=parseExt(built,"GTS").draws;
  assert.equal(topOpening.length,1);assert(close(topOpening[0].width,.6));
  assert(topOpening[0].points.every(([x,y],k)=>close(x,k?3:1) && close(y,1)));
  assert.equal(parseExt(built,"GBS").draws.length,0);assert.equal(parseExt(built,"GTP").draws.length,0);
  assert(close(parseExt(built,"GBP").draws[0].width,.8));
  const surface=PCB.footprintLayers({layer:"Top"},{pads:[],shapes:[{...copperTracks[0],kind:"path"}]});
  assert(surface.some(g=>g.layer==="Top mask" && close(g.shapes[0].width,.6)));
  marks.length=0;view.fit(board,new Map());view.render(board,new Map(),{grid:false,layer:"Top mask",layerMode:"single"});
  assert(stroked(PCB.color("Top mask"))>=0,"the exposed route is visible when its copper layer is hidden");
  assert.strictEqual(view.hit(board,new Map(),[2,-1],{layer:"Top mask",layerMode:"single"}),copperTracks[0]);
  const e=copperTracks[0];e.width=.4;e.points=[[2,-1.5],[4,-1.5]];
  const moved=parseExt(WaffleFabOutputs.build(project,board.id,{origin:"absolute"}),"GTS").draws;
  assert.equal(moved.length,1);assert(close(moved[0].width,.4));assert.deepEqual(moved[0].points,[[2,1.5],[4,1.5]]);
  const rounded=board.items.find(p=>p.shape==="roundrect");assert.equal(rounded.roundrectRadiusRatio,.125);
  function cornerRadius(ext){return film(ext).find(f=>Math.abs(f.x-14)<.00001).shapes.find(s=>s.k==="circle").r;}
  assert(Math.abs(cornerRadius("GTL")-.125)<.00001);
  assert(Math.abs(cornerRadius("GTS")-.2266)<.00001,"mask expansion offsets the copper corner");
  assert(Math.abs(aperture("GTL",16)-1)<.00001 && Math.abs(aperture("GBL",16)-2)<.00001);
  assert(Math.abs(aperture("GTS",16)-1.2)<.00001 && Math.abs(aperture("GBS",16)-2.2)<.00001);
  assert.equal(aperture("GTL",18),undefined);assert(Math.abs(aperture("GBL",18)-1)<.00001);
  assert.equal(board.items.find(p=>p.stackMode==="tmb" && p.padStack.Top.w===0).holeOnly,undefined,"an inner or bottom land is still copper");
  const zeroTop=board.items.find(p=>p.padStack?.Top.w===0);
  assert.equal(PCB.displayPad(zeroTop,"Top").w,zeroTop.drill,"an empty pad land shows the physical hole");
  require("../../app/packages/pcb-stackup/viastack.js");
  const stackVia={kind:"via",stackMode:"tmb",diameter:.9,drill:.35,padStack:{Top:{diameter:1.2},Mid:{diameter:.7},Bottom:{diameter:1}}};
  assert.equal(PCB.displayPad(stackVia,"Top").diameter,1.2,"via stack rows use their diameter");
  assert.equal(PCB.displayPad(stackVia,"Inner 1").diameter,.7);
  assert.equal(PCB.displayPad(stackVia,"Bottom").diameter,1);
  assert.equal(WaffleViaStack.hasMark({...stackVia,tent:{top:false,bottom:false}}),false);
  assert.equal(WaffleViaStack.hasMark({...stackVia,tent:{top:true,bottom:true}}),false);
  assert.equal(WaffleViaStack.hasMark({...stackVia,ipc4761:"VII"}),true);
  require("../../app/packages/import-export-altium/altium-export.js");
  const ascii=WaffleAltiumExport.exportBoard(project,board).content;
  const asciiPads=WafflePCB.read("Corners.PcbDoc",null,ascii).documents[0].items;
  const openedTrack=asciiPads.find(p=>p.kind==="track" && p.maskExpansion===0);
  assert(openedTrack && close(openedTrack.width,.4) && openedTrack.pasteExpansion===undefined);
  assert(close(asciiPads.find(p=>p.kind==="track" && p.layer==="Bottom").pasteExpansion,.1));
  assert.equal(asciiPads.find(p=>p.shape==="roundrect").roundrectRadiusRatio,.125);
  assert(asciiPads.some(p=>p.stackMode==="tmb" && Math.abs(p.padStack.Bottom.w-2)<.00001));
  const asm=WaffleFabOutputs.assembly({extents:[0,0,20,10],outline:[],doc:board,
    parts:[{item:{x:0,y:0,ref:"J1"},fp:{pads:[hole,{x:12,y:2,w:1,h:1,shape:"rect"}]},side:"Top"}]},"Top",{date:new Date(0)}).content;
  assert.equal(asm.match(/<g id="pads"[^>]*>([\s\S]*?)<\/g>/)[1].match(/<polygon/g).length,1,"drill-only geometry is not a component land");
  // An older board stores writing origins and font programs, before glyph
  // banks/justification. Use the shipped open font to construct an independent
  // source, including a mirrored, rotated glyph with a descender.
  for(const m of ["sexpr","path-record","pdf","shared/pdf-fonts/vendor/dejavu-sans","pdf-fonts","altium-typefaces"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  const font=WafflePDFFonts.font(),packed=WafflePDF.deflate(font.bytes);
  const fontName=s=>block(Buffer.from(s+"\0","utf16le"));
  const embedded=Buffer.concat([fontName("Test typeface"),fontName("Test typeface"),fontName("Regular"),Buffer.from([0,0,1]),block(packed)]);
  const oldText=Buffer.from(textRecord("g",65535,5,0,0));
  oldText[5]=34;oldText[5+35]=1;oldText[5+240]=0;
  oldText.writeInt32LE(0,5+124);oldText.writeInt32LE(0,5+128);
  Buffer.from("Test typeface","utf16le").copy(oldText,5+46);
  const oldStreams=new Map([["board6/data",props("|RECORD=Board")],["texts6/data",oldText],["embeddedfonts6/data",embedded]]);
  const oldBoard=WafflePCB.read("Old.PcbDoc",oldStreams,null).documents[0],oldLabel=oldBoard.items[0],T0=WafflePCBText;
  const ll=T0.layoutItem(T0.withLetters(oldLabel,oldBoard));
  assert.equal(ll.strokes.length,0);assert.equal(ll.polygons.length,1);assert.equal(ll.polygons[0].holes.length,1);
  assert(Math.abs(ll.box[2])<1e-8 && ll.box[3]>0,"mirrored legacy text starts at the ink edge and descends below the writing baseline");
  assert(!JSON.stringify(oldBoard).includes(WaffleFontDejaVuSans),"used outlines only");
  assert.equal(oldBoard.pcbDrawing.letterSets.length,1);
  assert(Number.isInteger(oldBoard.pcbDrawing.letterSets[0]["g".codePointAt(0)][0]));
  const {documents:[d]}=WafflePCB.read("Rotated.PcbDoc",streams,null);
  const part=d.items.find(i=>i.kind==="part"),native=PCB.sourceLabels(d,part)[0],free=d.items.find(i=>i.kind==="label"),T=WafflePCBText;
  const near=(a,b)=>assert.ok(Math.abs(a-b)<.00001,a+" ≈ "+b);
  const [wx,wy]=Waffle.world(native.at,part);
  near(wx,20);near(wy,-15);near(part.angle+native.angle,-45);
  assert.equal(native.justify,"center");near(free.x,23);near(free.y,-15);assert.equal(free.justify,"bottom-right");
  const text=PCB.annotationText(part,native);
  const bound=T.withLetters(free,d),sourceLayout=T.layoutItem(bound);
  assert.equal(d.pcbDrawing.letterSets.length,1);
  assert.equal(sourceLayout.polygons.length,2);assert.equal(sourceLayout.polygons[0].holes.length,1);
  assert.equal(sourceLayout.strokes.length,0);
  const inverted=T.layoutItem(T.withLetters({...free,justify:"center",inverted:true,margin:.1,
    sourceTextBox:{...free.sourceTextBox,mode:"frame",width:6,height:3}},d));
  inverted.box.forEach((v,j)=>near(v,[-3,-1.5,3,1.5][j]));
  assert.equal(inverted.polygons[0].outer.length,4);assert.equal(inverted.polygons[0].holes.length,2);
  assert.equal(inverted.polygons.length,3,"saved counters remain positive islands in the native knockout frame");
  const translated=T.withLetters({...free,x:free.x+4,angle:free.angle+90},d);
  assert.strictEqual(T.layoutItem(translated),sourceLayout,"moving or rotating reuses local glyph contours");
  const restored=JSON.parse(JSON.stringify(d));
  assert.deepEqual(T.toPrimitives(T.withLetters(free,restored)),T.toPrimitives(bound),"saved board retains source outlines");
  const edit=T.withLetters({...free,text:"AA",mirrored:true},d);
  assert.equal(T.layoutItem(edit).polygons.length,2);
  assert.notDeepEqual(T.layoutItem(edit).box,sourceLayout.box);
  assert.equal(T.layoutItem(T.withLetters({...free,family:"Different"},d)).polygons.length,0,"changing typeface releases saved outlines");
  const boxes=[T.layoutItem(text).box,T.layoutItem(free).box];
  for(const [n,expected] of [[0,[-2,-.5,2,.5]],[1,[-4,-1,0,0]]])boxes[n].forEach((v,k)=>near(v,expected[k]));
  assert.notDeepEqual(T.layoutItem({...text,text:"U1234"}).box,boxes[0],"edited text no longer uses the recorded width");
  const value=PCB.sourceLabels(d,part).find(a=>a.field==="value"),label=PCB.annotationText(part,value);
  assert.equal(label.text,"4k7");assert.equal(label.mirrored,false);
  assert.equal(label.justify,"top-right");assert.equal(label.sourceTextBox.font,"stroke");
  const v=T.layoutItem(label);assert.ok(v.strokes.length);
  v.box.forEach((n,k)=>near(n,[-3.9,.1,-.1,.9][k]));
  const manual=d.items.find(i=>i.text==="A1");assert.equal(manual.sourceTextBox.mode,"baseline");
  near(manual.x,2);near(manual.y,-3);assert.equal(manual.mirrored,false);
  assert.equal(d.items.find(i=>i.text==="A\r\nB").sourceTextBox.mode,"frame");
  const v1=WafflePCB.read("Rotated.PcbDoc",streams,null,{textPlacement:1}).documents[0];
  assert.equal(v1.pcbDrawing.textPlacement,1);
  assert.equal(PCB.sourceLabels(v1,v1.items.find(i=>i.kind==="part"))[1].sourceTextBox,undefined);
  const old=WafflePCB.read("Rotated.PcbDoc",streams,null,{textPlacement:false}).documents[0];
  const before=old.items.find(i=>i.kind==="label");near(before.x,2);near(before.y,-3);assert.equal(before.justify,undefined);
}
// Plated & non-plated slot rendering in 2D (cache invalidation, NPTH drillEdge stroke, mirrored capsule alignment, and batch fallthrough).
{
  require(require("../support/app-source-paths.cjs").appFile("path-record.js"));
  require(require("../support/app-source-paths.cjs").appFile("pdf.js"));
  require(require("../support/app-source-paths.cjs").appFile("print.js"));
  require(require("../support/app-source-paths.cjs").appFile("canvas-board-batches.js"));

  const slotPad = {id:"slot-1",kind:"pad",x:0,y:0,w:3.2,h:1.6,shape:"oval",layer:"Multi",drill:.8,slotLength:2.0,slotAngle:0};
  const g0 = PCB.padGeometry(slotPad,"Top");
  assert.equal(g0.slotLength,2.0); assert.equal(g0.slotAngle,0); assert.equal(g0.plated,true);
  assert.equal(PCB.padGeometry(slotPad,"Top"),g0,"cached while unchanged");
  slotPad.slotLength = 2.4;
  const g1 = PCB.padGeometry(slotPad,"Top");
  assert.notEqual(g1,g0,"slotLength edit invalidates padGeometry cache"); assert.equal(g1.slotLength,2.4);
  slotPad.slotAngle = 30;
  const g2 = PCB.padGeometry(slotPad,"Top");
  assert.notEqual(g2,g1,"slotAngle edit invalidates padGeometry cache"); assert.equal(g2.slotAngle,30);
  slotPad.plated = false;
  const g3 = PCB.padGeometry(slotPad,"Top");
  assert.notEqual(g3,g2,"plated edit invalidates padGeometry cache"); assert.equal(g3.plated,false);

  // Plated vs non-plated slot rendering on the 2D canvas.
  const bSlot = Waffle.sheet("pcb","Slots");
  bSlot.outline = [[-10,-10],[10,-10],[10,10],[-10,10]];
  const pthSlot = {id:"pth-slot",kind:"pad",x:-3,y:0,w:3.2,h:1.6,shape:"oval",layer:"Multi",drill:.8,slotLength:2.2,slotAngle:0};
  const npthSlot = {id:"npth-slot",kind:"pad",x:3,y:0,w:3.2,h:1.6,shape:"oval",layer:"Multi",drill:.8,slotLength:2.2,slotAngle:0,plated:false};
  bSlot.items = [pthSlot];
  view.fit(bSlot,new Map());
  marks.length = 0;
  view.render(bSlot,new Map(),{grid:false,origin:false,layer:"Top"});
  const holeFills = marks.filter(m=>m[0]==="fill"&&m[1]===PCB.system.padHole);
  const edgeStrokes = marks.filter(m=>m[0]==="stroke"&&m[1]===PCB.system.drillEdge);
  assert.equal(holeFills.length,1,"plated slot fills one capsule hole");
  assert.equal(holeFills[0][2].filter(op=>op[0]==="A").length,2,"slot capsule uses two semicircular end arcs");
  assert.equal(edgeStrokes.length,0,"plated slot with copper ring does not stroke drillEdge");

  bSlot.items = [npthSlot];
  marks.length = 0;
  view.render(bSlot,new Map(),{grid:false,origin:false,layer:"Top"});
  assert.equal(marks.filter(m=>m[0]==="fill"&&m[1]===PCB.system.padHole).length,1,"NPTH slot fills capsule hole");
  const npthEdges = marks.filter(m=>m[0]==="stroke"&&m[1]===PCB.system.drillEdge);
  assert.equal(npthEdges.length,1,"NPTH slot strokes drillEdge even with a copper ring");
  assert.equal(npthEdges[0][2].filter(op=>op[0]==="A").length,2,"NPTH drillEdge strokes the slot capsule");

  // Mirrored part with rotated slot: exact world coordinates match Waffle.drillCore in both exact and batched 2D paths.
  const fpSlot = {pads:[{number:"1",x:2,y:0,w:3.2,h:1.6,shape:"oval",layer:"Multi",angle:15,drill:.8,slotLength:2.4,slotAngle:30,plated:false}],shapes:[]};
  const slotDefs = new Map([["fp-slot",{id:"fp-slot",name:"SlotPart",footprint:fpSlot}]]);
  const mPart = {id:"u-slot",kind:"part",def:"fp-slot",ref:"J1",showRef:false,x:4,y:1,angle:20,mirror:true,layer:"Bottom",pinNets:{}};
  bSlot.items = [mPart];
  const expectedCore = PCB.padDrillCore(fpSlot.pads[0],mPart);
  const rgb = hex => [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).join();
  for (const batch of [false, true]) {
    const rec = WafflePDF.recorder(800,600), v2 = WaffleCanvas.create(rec.canvas);
    v2.restoreCamera({cx:0,cy:0,scale:40,referenceScale:40});
    v2.internals().lodForce = batch;
    v2.render(bSlot,slotDefs,{layer:"Top",grid:false,origin:false,noReuse:true,hidden:new Set(["Board"]),showUnrouted:false});
    const holeOp = rec.list.find(op=>op.k==="p"&&op.fill&&op.c?.slice(0,3).join()===rgb(PCB.system.padHole));
    const edgeOp = rec.list.find(op=>op.k==="p"&&!op.fill&&op.c?.slice(0,3).join()===rgb(PCB.system.drillEdge));
    assert.ok(holeOp,"mirrored slot hole drawn (batch="+batch+")");
    assert.ok(edgeOp,"mirrored NPTH slot edge stroked (batch="+batch+")");
    const pts = [];
    for (let n=0; n<holeOp.d.length;) {
      const cmd = holeOp.d[n++];
      if (cmd===3) continue;
      if (cmd===2) n+=4;
      pts.push(v2.screenToWorld([holeOp.d[n++],holeOp.d[n++]]));
    }
    // Every vertex on the capsule boundary sits at distance drill/2 from the drillCore segment.
    const r = fpSlot.pads[0].drill / 2;
    for (const q of pts) assert.ok(Math.abs(Waffle.nearSegment(q, expectedCore[0], expectedCore[1]) - r) < 2e-3, "capsule boundary aligns with mirrored drillCore (batch="+batch+")");
    // And the farthest points along the slot axis reach half + r from the pad centre.
    const center = [(expectedCore[0][0]+expectedCore[1][0])/2, (expectedCore[0][1]+expectedCore[1][1])/2];
    const maxDist = Math.max(...pts.map(q=>Math.hypot(q[0]-center[0], q[1]-center[1])));
    assert.ok(Math.abs(maxDist - fpSlot.pads[0].slotLength / 2) < 5e-3, "capsule length matches slotLength (batch="+batch+")");
  }

  // Hole-only mounting slot hit testing in 2D canvas (standalone pad and placed footprint part).
  const mountSlot = {id:"mh-slot",kind:"pad",x:0,y:0,w:1,h:1,shape:"round",layer:"Multi",drill:1,slotLength:4,slotAngle:0,plated:false,holeOnly:true};
  bSlot.items = [mountSlot];
  const recHit = WafflePDF.recorder(800,600), vHit = WaffleCanvas.create(recHit.canvas);
  vHit.restoreCamera({cx:0,cy:0,scale:40,referenceScale:40});
  assert.equal(vHit.hit(bSlot,new Map(),[1.8,0],{layer:"Top"}),mountSlot,"clicking near the end of a holeOnly slot selects it");
  assert.equal(vHit.hit(bSlot,new Map(),[3.0,0],{layer:"Top"}),null,"outside the slot misses");
  const fpMount = {id:"fp-mount-slot",name:"MountSlot",footprint:{pads:[{number:"",x:0,y:0,w:1,h:1,shape:"round",layer:"Multi",drill:1,slotLength:4,slotAngle:0,plated:false,holeOnly:true}],shapes:[]}};
  const mountPart = {id:"u-mh-slot",kind:"part",def:"fp-mount-slot",ref:"H1",showRef:false,x:2,y:1,angle:0,pinNets:{}};
  const mountDefs = new Map([[fpMount.id,fpMount]]);
  bSlot.items = [mountPart];
  vHit.invalidate(bSlot);
  assert.equal(vHit.hit(bSlot,mountDefs,[3.8,1],{layer:"Top"}),mountPart,"clicking near the overhanging end of a placed part's holeOnly slot selects the part");
  assert.equal(vHit.hit(bSlot,mountDefs,[5.0,1],{layer:"Top"}),null,"outside the placed part's holeOnly slot misses");

  // Implicit holeOnly (drill >= min(w, h) without explicit holeOnly:true): never hit-tests against the invisible w x h copper land.
  const implicitSlot = {id:"mh-imp-slot",kind:"pad",x:0,y:0,w:4,h:1,shape:"oval",layer:"Multi",drill:1,slotLength:3,slotAngle:90,plated:false};
  bSlot.items = [implicitSlot];
  vHit.invalidate(bSlot);
  assert.equal(vHit.hit(bSlot,new Map(),[1.8,0],{layer:"Top"}),null,"implicit holeOnly 90-deg slot does NOT hit invisible w x h land at [1.8, 0]");
  assert.equal(vHit.hit(bSlot,new Map(),[0,1.3],{layer:"Top"}),implicitSlot,"implicit holeOnly 90-deg slot hits along its vertical slot at [0, 1.3]");

  const implicitRound = {id:"mh-imp-round",kind:"pad",x:0,y:0,w:4,h:1,shape:"rect",layer:"Multi",drill:1,plated:false};
  bSlot.items = [implicitRound];
  vHit.invalidate(bSlot);
  assert.equal(vHit.hit(bSlot,new Map(),[1.8,0],{layer:"Top"}),null,"implicit holeOnly round pad does NOT hit invisible w x h land at [1.8, 0]");
  assert.equal(vHit.hit(bSlot,new Map(),[0.3,0],{layer:"Top"}),implicitRound,"implicit holeOnly round pad hits inside its drill disc");

  // A land no wider than its hole is copper where it is longer: always of a plated pad, of an unplated one where its file plots it.
  const long = more => { const p = {kind:"pad",number:"1",x:0,y:0,w:3,h:1,shape:"oval",layer:"Multi",drill:1,...more}; return [PCB.padGeometry(p).holeOnly, !!WaffleResolvedLand.film(p, "Top", ["Top", "Bottom"])]; };
  const copper = [false, true], none = [true, false];
  assert.deepEqual([long(), long({slotLength:2}), long({slotLength:3}), long({slotLength:3,slotAngle:90}), long({slotLength:3,angle:30}), long({w:1,h:3,slotLength:3,slotAngle:90}), long({w:1,h:1})],
    [copper, copper, none, copper, none, none, none]);
  assert.deepEqual([long({plated:false}), long({plated:false,plotLand:true}), long({number:""}), long({holeOnly:true})], [none, copper, none, none]);
  console.log("PASS 2D slot rendering: padGeometry cache, plated vs NPTH drillEdge, mirrored capsule alignment, batch fallthrough, holeOnly hit.");
}
const flag=process.argv.indexOf("--fixtures");
if(flag>=0){
  const file="qfsae-0.PcbDoc",data=fs.readFileSync(path.join(process.argv[flag+1],file));
  const {documents:[d],library}=WaffleIO.read(file,data), byDef=new Map(library.map(g=>[g.id,g]));
  const source=WaffleSourceFile.open(data),t=Buffer.from(source.read("Texts6/Data"));
  let actual=0;
  for(let n=0;n<t.length;){
    const size=t.readUInt32LE(n+1)&0xffffff,body=t.subarray(n+5,n+5+size);n+=5+size;
    const textSize=t.readUInt32LE(n)&0xffffff;n+=4+textSize;
    if(!body[41])continue;
    const owner="components6/data#"+body.readUInt16LE(7),part=d.items.find(i=>i.sourceRecord===owner);
    const label=d.pcbDrawing.annotations[owner]?.find(a=>a.field==="ref");
    assert.ok(label);const world=Waffle.world(label.at,part);
    const start=body.length>=252 && body[240] && body[43]<2 && !body[110] && body[132]>=1 && body[132]<=9 && body.readInt32LE(124)>0 && body.readInt32LE(128)>0 ? 244 : 13;
    for(const [i,source] of [body.readInt32LE(start)*.00000254,-body.readInt32LE(start+4)*.00000254].entries())assert.ok(Math.abs(world[i]-source)<1e-7);
    assert.ok(Math.abs(part.angle+label.angle+body.readDoubleLE(27))<1e-8);
    assert.equal(label.size,body.readInt32LE(21)*.00000254);assert.equal(label.mirrored,!!body[35]);actual++;
  }
  assert.equal(actual,52);assert.equal(Object.values(d.pcbDrawing.annotations).flat().length,52);
  view.fit(d,byDef,"board");view.render(d,byDef,{grid:false,layer:"Top"});
  console.log("PASS PDP V3 imported board: all 52 visible designators match source anchors, heights, orientations and mirroring; all suppressed comments stay hidden.");
}
{
  // Dialog thumbnails (via fencing) fill each pad where the part places it: rotation and mirror come from
  // the part's angle and mirror (never a `rot` field), checked on every pad of the dense benchmark board.
  require(require("../support/app-source-paths.cjs").appFile("parts.js"));require("./dense-board.js");
  const {d,defs}=makeWaffleBenchmarkBoard(40),parts=d.items.filter(i=>i.kind==="part");
  parts.forEach((p,i)=>{if(i%3===0)p.mirror=true;});
  assert.ok(parts.some(p=>p.angle%360) && parts.some(p=>p.mirror));
  let shapes=[],path=[],checked=0;
  const ctx={save(){},restore(){},beginPath(){path=[];},moveTo(x,y){path.push([x,y]);},lineTo(x,y){path.push([x,y]);},closePath(){},
    arc(x,y,r){path.push([x,y]);},fill(){path.filled=true;shapes.push(path);},stroke(){if(shapes.at(-1)!==path)shapes.push(path);}};
  for(const p of parts){
    shapes=[];
    const def=PCB.readDefinition(defs,p.def,d,p),pads=def.footprint.pads.filter(q=>WaffleResolvedLand.geometry(q));
    const box=PCB.paintPads(ctx,p,def);
    assert.equal(shapes.length,pads.length,p.ref+": one shape per pad");
    pads.forEach((q,k)=>{
      const pts=shapes[k],c=[pts.reduce((s,a)=>s+a[0],0)/pts.length,pts.reduce((s,a)=>s+a[1],0)/pts.length],at=Waffle.world([q.x,q.y],p);
      assert.ok(Math.hypot(c[0]-at[0],c[1]-at[1])<1e-6,p.ref+" pad "+q.number+" painted at "+c+", placed at "+at);
      assert.ok(pts.length===2||pts.filled,p.ref+" pad "+q.number+" filled");
      assert.ok(at[0]>=box[0]&&at[0]<=box[2]&&at[1]>=box[1]&&at[1]<=box[3],p.ref+" bounds hold pad "+q.number);
      checked++;
    });
  }
  console.log("PASS thumbnail pads painted at their placed positions ("+checked+" pads, rotated and mirrored parts)");
}
{
  // A footprint's via read as a pad has the lands of its own stack.
  const drop={kind:"pad",x:0,y:0,w:1.27,h:1.27,diameter:1.27,drill:.6,layer:"Multi",stackMode:"tmb",padStack:{Top:{diameter:.9},Mid:{diameter:0},Bottom:{diameter:1.27}}};
  assert.deepEqual(["Top","Inner 1","Bottom"].map(l=>WaffleResolvedLand.effective(drop,l)).map(p=>[p.w,p.h]),[[.9,.9],[0,0],[1.27,1.27]]);
}
{
  // Openings of filled copper: an area grows by a stroke along its outline, and shrinks to its inset or stays covered.
  const area={kind:"graphic",layer:"Top",net:"A",fill:true,closed:true,width:0,points:[[0,0],[4,0],[4,2],[0,2]]};
  const open=o=>PCB.traceOpenings({...area,...o},"Top").map(q=>[q.layer,q.width,!!q.strokeOutline,q.points.map(p=>p.map(v=>+v.toFixed(6)))]);
  assert.deepEqual(open({maskExpansion:.1,pasteExpansion:0}),[["Top mask",.2,true,area.points],["Top paste",0,false,area.points]]);
  assert.deepEqual(open({maskExpansion:-.5}),[["Top mask",0,false,[[.5,.5],[3.5,.5],[3.5,1.5],[.5,1.5]]]]);
  assert.deepEqual([open({maskExpansion:-1.1}),open({maskExpansion:-1000}),open({}),open({maskExpansion:.1,keepout:true})],[[],[],[],[]]);
  const [stroked]=open({strokeOutline:true,width:.3,maskExpansion:-.1});
  assert.deepEqual([stroked[0],+stroked[1].toFixed(6),stroked[2]],["Top mask",.1,true],"a stroked outline keeps its pen");
  console.log("PASS openings of filled copper follow its expansion");
}
