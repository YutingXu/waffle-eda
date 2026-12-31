"use strict";
const assert=require("node:assert/strict"),crypto=require("node:crypto"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),cp=require("node:child_process");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/packages/import-export-kicad/kicad-export.js");require("../../app/kernel/geometry/board-shape-core.js");require("../../app/packages/translator-worker/board-shape-sources.js");
const A=Waffle,K=WaffleKiCad;
function parse(text){
  const tokens=text.match(/\(|\)|"(?:\\.|[^"\\])*"|[^()\s]+/g),stack=[[]];
  for(const t of tokens){
    if(t==="("){const v=[];stack.at(-1).push(v);stack.push(v);}
    else if(t===")"){assert.ok(stack.length>1);stack.pop();}
    else stack.at(-1).push(t.startsWith('"')?JSON.parse(t):t);
  }
  assert.equal(stack.length,1);assert.equal(stack[0].length,1);return stack[0][0];
}
const items=(v,name)=>v.filter(i=>Array.isArray(i)&&i[0]===name);
const one=(v,name)=>items(v,name)[0];
const project=WaffleParts.example(),doc=project.documents[1];
const frozen=JSON.stringify(project),result=K.exportBoard(project,doc);
assert.equal(JSON.stringify(project),frozen);
assert.equal(result.content,K.exportBoard(project,doc.id).content);
const tree=parse(result.content);assert.equal(tree[0],"kicad_pcb");
assert.equal(items(tree,"footprint").length,11);assert.equal(items(tree,"segment").length,51);assert.equal(items(tree,"via").length,5);
assert.equal(items(tree,"gr_line").filter(x=>one(x,"layer")[1]==="Edge.Cuts").length,8);
const stamps=[...result.content.matchAll(/\(tstamp ([0-9a-f-]+)\)/g)].map(m=>m[1]);
assert.equal(new Set(stamps).size,stamps.length);
const expected=crypto.createHash("sha1").update(Buffer.from("2777f222749b4685a1d84996d0fa5821","hex")).update(doc.id+"\u001fb-J1/footprint").digest().subarray(0,16);
expected[6]=expected[6]&15|80;expected[8]=expected[8]&63|128;assert.equal(one(items(tree,"footprint")[0],"tstamp")[1].replaceAll("-",""),expected.toString("hex"));
const synthetic=A.project("Interop",WaffleParts.catalogue),b=synthetic.documents[1];
b.outline=[[1,3],[8,3],[8,15],[1,15],[1,3]];
const def=A.clone(synthetic.library[0]);def.id="custom";def.footprint.name='quoted "part"';
def.footprint.pads[0]={number:"P",name:"A",x:-1,y:2,w:1.6,h:.9,drill:0,shape:"octagonal",angle:22,layer:"Bottom"};
def.footprint.pads[1]={number:"Q",x:1.7,y:.3,w:1.8,h:1.2,drill:0,angle:10,shape:"ellipse",layer:"Bottom",net:"OLD"};
synthetic.library.push(def);
b.items.push({id:"instance",kind:"part",def:def.id,ref:'R"1',value:"10k",x:3.4,y:8.1,angle:75,layer:"Bottom",pinNets:{P:"A",Q:""}});
b.items.push({id:"inner",kind:"track",layer:"Inner 1",width:.12,points:[[2,4],[3,.2],[3,8]],net:"A"});
b.items.push({id:"blind",kind:"via",fromLayer:"Top",toLayer:"Inner 1",x:2,y:4,diameter:.7,drill:.3,net:"A"});
b.items.push({id:"hole",kind:"pad",number:"",x:2,y:5,w:2,h:2,drill:2,shape:"circle",layer:"Mechanical"});
b.items.push({id:"unsafe",kind:"graphic",layer:"Keepout",points:[[3,3],[4,4]],width:.15});
b.items.push({id:"solid",kind:"graphic",layer:"Top",net:"A",points:[[2,5],[5,7],[6,5]],fill:true,closed:true});
b.notes=["Source pours omitted."];
const output=K.exportBoard(synthetic,b),board=parse(output.content),fp=items(board,"footprint")[0];
assert.equal(one(fp,"layer")[1],"B.Cu");assert.deepEqual(one(fp,"at").slice(1).map(Number),[3.4,8.1,285]);
const [p0,p1]=items(fp,"pad");assert.deepEqual(one(p0,"at").slice(1).map(Number),[-1,2,263]);assert.equal(p0[3],"custom");assert.equal(one(p0,"net")[2],"A");
assert.equal(one(p1,"net"),undefined);assert.deepEqual(one(p0,"layers").slice(1),["B.Cu","B.Paste","B.Mask"]);
const actual=A.world([-1,2],{x:3.4,y:8.1,angle:-Number(one(fp,"at")[3])}),want=A.world([-1,2],b.items[0]);assert.ok(A.same(actual,want));
assert.equal(items(board,"via")[0][1],"blind");assert.deepEqual(one(items(board,"via")[0],"layers").slice(1),["F.Cu","In1.Cu"]);
assert.ok(items(one(board,"layers"),"2").some(l=>l[1]==="In2.Cu"));
assert.ok(output.diagnostics.some(s=>/unused inner/.test(s)));assert.ok(output.diagnostics.some(s=>/Keepout/.test(s)));/* keep-outs: rule areas or a note (pcb-draw review H2) */
assert.ok(output.diagnostics.some(s=>/copper fills/.test(s)));assert.ok(output.diagnostics.includes(b.notes[0]));
assert.equal(one(items(board,"footprint")[1],"pad")[2],"np_thru_hole");
assert.throws(()=>K.exportBoard(synthetic,synthetic.documents[0]),/PCB layout/);
{ // A stored fill too large for the curve engine to follow its arcs (resolved-geometry-curves.js MAX_POINTS) is still
  // saved: that ring keeps its stored vertices, and the report names the pour. Never a dropped fill.
  require("../../app/kernel/geometry/resolved-geometry-curves.js");require("../../app/kernel/geometry/pcb-pours.js");
  const p=A.project("Notched",WaffleParts.catalogue),d=p.documents[1],N=500,R=1,S=10,ring=[],arcs=[];
  d.outline=[[-1,-2],[2*N+1,-2],[2*N+1,8],[-1,8],[-1,-2]];
  // N semicircular notches of radius 1 along y=0, each stored as S chords over a true-arc run.
  for(let k=0;k<N;k++){
    for(let j=0;j<S;j++){const t=Math.PI*j/S;ring.push([2*k+1-R*Math.cos(t),R*Math.sin(t)]);}
    arcs.push(0,S*k,S*k+S,2*k+1,0);
  }
  ring.push([2*N,0],[2*N,5],[0,5]);
  d.items=[{id:"notched",kind:"polygon",name:"Notched plane",layer:"Top",net:"GND",points:[[0,0],[2*N,0],[2*N,5],[0,5]]}];
  d.pcbDrawing={pours:[WafflePCBPours.region([ring],"Top","GND",{polygon:"notched",arcs})]};
  WafflePCBPours.storeSignature(d,new Map(p.library.map(x=>[x.id,x])),p);
  const edges=WafflePCBPours.contourEdges(d.pcbDrawing.pours[0])[0];
  assert.equal(edges.filter(e=>e.kind==="arc").length,N);
  assert.throws(()=>WaffleGeometryCurves.project(edges,.0005),/budget/,"the ring is over the curve engine's point limit");
  const out=K.exportBoard(p,d),zone=items(parse(out.content),"zone").find(z=>one(z,"name")?.[1]==="Notched plane"),fill=one(zone,"filled_polygon");
  assert.ok(fill,"the fill is written");
  assert.equal(items(one(fill,"pts"),"xy").length,ring.length,"from its stored vertices");
  assert.ok(out.diagnostics.some(s=>/arcs of pour Notched plane were saved as the chords/.test(s)),out.diagnostics.join(" | "));
  assert.ok(!out.diagnostics.some(s=>/could not be read/.test(s)));
  console.log("PASS a pour fill over the curve engine's point limit is saved from its stored vertices, and named in the report");
}
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"atrium-kicad-"));
// A board of these items, exported: its records, its notes, and (with KICAD_CLI) the DRC violations KiCad finds in it.
const box=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
// A region as an import keeps it: its points join the holes to the outline by a cut.
const holed=(outer,...holes)=>{const S=WaffleBoardShape,edges=p=>p.map((a,i)=>({kind:"line",a,b:p[(i+1)%p.length]})),contour=edges(outer),cutouts=holes.map(edges);
  const points=holes.length?WaffleBoardShapeSources.cutInContours(contour,cutouts).map(e=>e.a):outer;
  return {points,closed:true,fill:true,regionShape:{version:1,contour,cutouts,sig:S.signature(points)}};};
let probes=0;
function probe(items,footprints=[],patch={},project={}){
  const p=A.project("Probe"),d=A.sheet("pcb","Probe");
  d.outline=[[0,0],[60,0],[60,40],[0,40],[0,0]];d.items=items.map((o,i)=>({id:"o"+i,...o}));Object.assign(d,patch);
  p.library=footprints.map((f,i)=>({id:"f"+i,name:"F"+i,prefix:"U",symbol:{pins:[],shapes:[]},footprint:{name:"F"+i,pads:[],shapes:[],...f}}));p.documents=[d];Object.assign(p,project);
  const out=K.exportBoard(p,d),tree=parse(out.content);
  const drc=()=>{
    const file=path.join(temp,"probe"+probes+++".kicad_pcb"),report=file+".json";fs.writeFileSync(file,out.content);
    for(const f of out.files)fs.writeFileSync(file.replace(/\.kicad_pcb$/,path.extname(f.name)),f.content);
    const r=cp.spawnSync(process.env.KICAD_CLI,["pcb","drc","--format","json","--severity-all","-o",report,file],{encoding:"utf8"});assert.equal(r.status,0,r.stderr||r.error?.message);
    return JSON.parse(fs.readFileSync(report,"utf8")).violations.map(v=>v.type);
  };
  return {out,tree,drc,notes:out.diagnostics,all:name=>{const found=[];(function walk(v){if(Array.isArray(v)){if(v[0]===name)found.push(v);v.forEach(walk);}})(tree);return found;}};
}
const corners=v=>items(one(v,"pts"),"xy").map(c=>c.slice(1).map(Number));
const part=(x,y,more={})=>({kind:"part",def:"f0",ref:"U1",value:"",x,y,angle:0,layer:"Top",pinNets:{},...more});
try{
  { // Keep-outs and polygon cut-outs inside a footprint are rule areas where the part lies, never copper.
    const fp={shapes:[{kind:"path",layer:"Top",keepout:true,style:"body",width:.05,...holed(box(1,1,4,2))},
      {kind:"path",layer:"Multi",cutout:true,style:"body",width:.05,points:box(6,0,2,2),closed:true},{kind:"circle",layer:"Keepout",x:-3,y:0,r:1,width:.2}]};
    const r=probe([part(20,20,{angle:90}),{kind:"track",layer:"Top",net:"A",width:.2,points:[[15,23],[25,23]]}],[fp]),zones=r.all("zone");
    assert.equal(r.all("fp_poly").length,0,"no copper polygon");assert.equal(zones.length,3);assert.equal(r.out.counts.keepouts,3);
    assert.deepEqual(corners(one(zones[0],"polygon")),box(1,1,4,2).map(p=>A.world(p,{x:20,y:20,angle:90})),"on the board, KiCad reads a footprint's rule area in board coordinates");
    assert.deepEqual(one(zones[0],"layer").slice(1),["F.Cu"]);assert.deepEqual(one(zones[1],"layers").slice(1),["F.Cu","B.Cu"]);
    assert.deepEqual(one(zones[1],"keepout").slice(1).map(v=>v.join(" ")),["tracks allowed","vias allowed","pads allowed","copperpour not_allowed","footprints allowed"]);
    assert.ok(r.notes.some(s=>/cut-outs became KiCad rule areas/.test(s))&&r.notes.some(s=>/Keepout objects became/.test(s)));
    if(process.env.KICAD_CLI)assert.ok(r.drc().includes("items_not_allowed"),"KiCad finds the track in the footprint's keep-out");
  }
  { // A region keeps its holes: on a net, without one, on silkscreen and in a footprint. A stroked outline keeps its stroke.
    const region=holed(box(5,5,20,10),box(10,8,4,4)),cross={kind:"track",layer:"Top",net:"B",width:.2,points:[[11,10],[13,10]]};
    const r=probe([{kind:"graphic",layer:"Top",net:"A",width:0,...region},cross]),[zone]=r.all("zone");
    assert.deepEqual(items(zone,"polygon").map(corners),[box(5,5,20,10),box(10,8,4,4)],"the zone's hole");
    assert.ok(Math.abs(Math.abs(WaffleKiCadRecords.signedArea(corners(one(zone,"filled_polygon"))))-184)<1e-6,"and its saved copper");
    if(process.env.KICAD_CLI)assert.ok(!r.drc().some(t=>/short|clearance/.test(t)),"another net lies clear in the hole");
    for(const layer of ["Top","Top mask","Silk"])assert.equal(corners(probe([{kind:"graphic",layer,width:.4,...region}]).all("gr_poly")[0]).length,11,layer+": the hole joins the outline by a cut");
    assert.equal(corners(probe([part(0,0)],[{shapes:[{kind:"path",layer:"Silk",width:0,...region}]}]).all("fp_poly")[0]).length,11);
    const inPart=probe([part(30,10,{angle:90})],[{shapes:[{kind:"path",layer:"Top",net:"A",width:0,points:box(0,0,4,2),closed:true,fill:true}]}]);
    assert.deepEqual(corners(one(inPart.all("zone")[0],"polygon")),box(0,0,4,2).map(p=>A.world(p,{x:30,y:10,angle:90})),"a footprint's copper with a net is a board zone where the part lies");
    const stroked=probe([{kind:"graphic",layer:"Top",net:"A",width:1,strokeOutline:true,points:box(5,5,20,10),closed:true,fill:true}]);
    assert.deepEqual([stroked.all("zone").length,stroked.all("segment").map(s=>+one(s,"width")[1])],[1,[1,1,1,1]],"tracks along a stroked outline");
  }
  { // A filled area is its outline alone; its stored line width only counts when it is stroked too.
    const width=o=>+one(probe([{kind:"graphic",layer:"Silk",points:box(5,5,4,4),closed:true,...o}]).all("gr_poly")[0],"width")[1];
    assert.deepEqual([width({fill:true,width:.05}),width({fill:true,width:.05,strokeOutline:true}),width({width:.05})],[0,.05,.05]);
  }
  { // A part says how it is mounted, by its pads, and which of them a net tie joins.
    const land=(number,x,more)=>({kind:"pad",number,x,y:0,shape:"rect",w:1,h:1,drill:0,angle:0,layer:"Top",...more}),bridge={kind:"path",layer:"Top",width:.4,points:[[0,0],[2,0]]};
    const attr=r=>r.all("attr").map(a=>a.slice(1).join(" "))[0];
    const smd=probe([part(20,20)],[{pads:[land("1",0),land("2",2),land("2",2,{drill:.4,layer:"Multi"})]}]);
    assert.equal(attr(smd),"smd");assert.equal(attr(probe([part(20,20,{excludeFromBOM:true})],[{pads:[land("1",0,{drill:.4,layer:"Multi"})]}])),"through_hole exclude_from_bom");
    const typed=kind=>attr(probe([part(20,20,kind&&{componentKind:kind})],[{}],{},{library:[{id:"f0",name:"F0",prefix:"U",componentKind:"standardNoBom",symbol:{pins:[],shapes:[]},footprint:{name:"F0",pads:[land("1",0)],shapes:[]}}]}));
    assert.deepEqual([typed(),typed("standard")],["smd exclude_from_bom","smd"],"the part's own type stands before its definition's");
    assert.equal(attr(probe([part(20,20)],[{pads:[land("",0,{drill:1,layer:"Multi",plated:false})]}])),undefined);
    const tie=probe([part(20,20,{pinNets:{1:"A",2:"B"}})],[{netTie:true,pads:[land("1",0),land("2",2)],shapes:[bridge]}]);
    assert.deepEqual(tie.all("net_tie_pad_groups").map(g=>g.slice(1)),[["1,2"]]);
    if(process.env.KICAD_CLI)assert.ok(!tie.drc().some(t=>/short|clearance/.test(t)),"KiCad takes the tie as meant");
  }
  { // Text stands where Waffle draws it: one that is only centred stands on its lower edge.
    const at=o=>one(one(probe([{kind:"label",layer:"Silk",text:"H",x:5,y:5,size:2,width:.2,...o}]).all("gr_text")[0],"effects"),"justify")?.slice(1).join(" ");
    assert.deepEqual([at({}),at({align:"center"}),at({align:"right"}),at({justify:"center"})],["left bottom","bottom","right bottom",undefined]);
  }
  console.log("PASS footprint keep-outs and cut-outs are rule areas; regions keep their holes and strokes");
  { // The solder mask opens along a track and a drawing as far as each says; the paste over one is named.
    const line=(kind,y,o)=>({kind,layer:"Top",width:1,points:[[5,y],[15,y]],...o});
    const r=probe([line("track",5,{net:"A",maskExpansion:.25}),line("track",10,{net:"A"}),line("graphic",15,{maskExpansion:0}),line("graphic",20,{layer:"Bottom",maskExpansion:-.1,pasteExpansion:0}),line("track",25,{net:"A",maskExpansion:-.5})]);
    const film=v=>[one(v,"layers")?.slice(1).join(" ")??one(v,"layer")[1],one(v,"solder_mask_margin")?.[1]];
    assert.deepEqual(r.all("segment").map(film),[["F.Cu F.Mask","0.25"],["F.Cu",undefined],["F.Cu",undefined]]);
    assert.deepEqual(r.all("gr_line").filter(v=>film(v)[0]!=="Edge.Cuts").map(film),[["F.Cu F.Mask","0"],["B.Cu B.Mask","-0.1"]]);
    assert.equal(one(r.tree,"version")[1],"20241229");
    assert.ok(r.notes.some(s=>/KiCad 9 or later.*follow a track or drawing/.test(s))&&r.notes.some(s=>/paste openings over tracks/.test(s)),r.notes.join("\n"));
    if(process.env.KICAD_CLI){
      const file=path.join(temp,"open.kicad_pcb"),out=path.join(temp,"open-F_Mask.gts");fs.writeFileSync(file,r.out.content);
      const p=cp.spawnSync(process.env.KICAD_CLI,["pcb","export","gerbers","--no-x2","-l","F.Mask","-o",temp+path.sep,file],{encoding:"utf8"});assert.equal(p.status,0,p.stderr);
      assert.deepEqual([...fs.readFileSync(out,"utf8").matchAll(/%ADD\d+C,([\d.]+)\*%/g)].map(m=>+m[1]).sort(),[1,1.5],"KiCad opens both, no other");
    }
  }
  { // Filled copper too. A net's own fill is a KiCad zone, which has no opening: that is drawn on the mask.
    const area=(x,o)=>({kind:"graphic",layer:"Top",fill:true,closed:true,width:0,points:[[x,5],[x+2,5],[x+2,7],[x,7]],...o});
    const r=probe([area(5,{maskExpansion:.1}),area(10,{net:"A",maskExpansion:.1}),area(15,{net:"A"}),area(20,{net:"A",maskExpansion:-1000})]);
    const drawn=r.all("gr_poly").map(v=>[one(v,"layers")?.slice(1).join(" ")??one(v,"layer")[1],one(v,"solder_mask_margin")?.[1],Math.round(Math.min(...one(v,"pts").slice(1).map(q=>+q[1])))]);
    assert.deepEqual(drawn,[["F.Cu F.Mask","0.1",5],["F.Mask",undefined,10]]);
  }
  { // An edge of the outline too short for KiCad joins its neighbours; the outline stays closed.
    const S=WaffleBoardShape,ring=[[0,0],[60,0],[60,40],[59.999998,40.000001],[0,40]],line=(a,i)=>({kind:"line",a,b:ring[(i+1)%5]});
    const d={outline:[...ring,ring[0]]};d.boardShape={version:1,contour:ring.map(line),cutouts:[],sig:S.signature(d.outline)};
    for(const board of [d,{outline:d.outline}]){
      const edges=probe([],[],board).all("gr_line").map(e=>[one(e,"start"),one(e,"end")].map(v=>v.slice(1).map(Number)));
      assert.equal(edges.length,4);edges.forEach(([,end],i)=>assert.deepEqual(end,edges[(i+1)%4][0]));
    }
  }
  { // A zone keeps the narrowest copper its pour leaves; one without copper, or of an outline alone, is named.
    const pour=(o,y)=>({kind:"polygon",layer:"Top",net:"A",points:box(5,y,10,5),...o}),r=probe([pour({name:"NECK",neckWidth:.5},5),pour({name:"PLAIN"},12),pour({name:"LINE",fillMode:"outline"},19)]);
    assert.deepEqual(r.all("zone").map(z=>+one(z,"min_thickness")[1]),[.5,.25,.25]);
    assert.ok(r.notes.some(s=>/without saved copper.*\(NECK, PLAIN, LINE\)/.test(s))&&r.notes.some(s=>/outline alone.*\(LINE\)/.test(s)),r.notes.join("\n"));
  }
  const hole={kind:"pad",number:"1",x:0,y:0,shape:"round",w:3,h:3,drill:1,angle:0,layer:"Multi"},version=r=>+one(r.tree,"version")[1];
  const inside={kind:"track",layer:"Inner 1",width:.2,points:[[1,1],[2,1]]},padsOf=pads=>probe([part(20,20),inside],[{pads}]);
  { // A land of its own on each layer is KiCad 9's pad stack; the file says so, and only then.
    const row=(w,more={})=>({w,h:w,shape:"round",...more}),stack=(Top,Mid,Bottom)=>({...hole,stackMode:"tmb",padStack:{Top,Mid,Bottom}});
    const r=padsOf([{...stack(row(3),row(1.5),{w:2,h:4,shape:"rect",angle:90}),net:"A"}]),pad=r.all("pad")[0],[stacked]=items(pad,"padstack");
    assert.deepEqual(items(stacked,"layer").map(l=>[l[1],one(l,"shape")[1],...one(l,"size").slice(1).map(Number)]),[["Inner","circle",1.5,1.5],["B.Cu","rect",4,2]],"a land turned against its pad is written along the pad");
    assert.equal(version(r),20241229);assert.ok(r.notes.some(s=>/needs KiCad 9 or later/.test(s)));
    const plain=padsOf([hole,stack(row(3),row(3),row(3))]);
    assert.deepEqual([version(plain),plain.all("padstack").length,plain.notes.some(s=>/KiCad 9/.test(s))],[20211014,0,false],"equal lands need no stack");
    const moved=row(3,{x:.5,y:0}),offset=padsOf([{...stack(moved,moved,moved),angle:90}]);
    assert.deepEqual([one(one(offset.all("pad")[0],"drill"),"offset").slice(1).map(Number),version(offset)],[[0,-.5],20211014],"a land off its hole is the drill's offset, along the pad's axes");
    const gone=padsOf([stack(row(3),{w:0,h:0,shape:"round"},row(3)),stack(row(3),row(3),{w:0,h:0,shape:"round"})]),[bare,ended]=gone.all("pad");
    assert.deepEqual([items(bare,"remove_unused_layers").length,items(bare,"keep_end_layers").length,items(bare,"padstack").length],[1,1,0],"an inner layer without a land is one KiCad leaves out");
    assert.deepEqual([items(ended,"remove_unused_layers").length,items(ended,"keep_end_layers").length,items(ended,"padstack").length,one(ended,"zone_layer_connections")?.slice(1)],[1,0,0,["F.Cu","In1.Cu","In2.Cu"]],"an outer layer without a land omits keep_end_layers instead of writing a drill-sized row");
    const inner=probe([{kind:"via",x:5,y:5,diameter:1,drill:.4,net:"A",stackMode:"tmb",padStack:{Top:{diameter:1},Mid:{diameter:.6},Bottom:{diameter:.8}}},inside]);
    assert.deepEqual(items(one(inner.all("via")[0],"padstack"),"layer").map(l=>[l[1],+one(l,"size")[1]]),[["In1.Cu",.6],["In2.Cu",.6],["B.Cu",.8]]);
    const via=(Top,Mid,Bottom,more)=>({kind:"via",x:5,y:5,diameter:Math.max(Top,Mid,Bottom),drill:.4,net:"A",stackMode:"tmb",padStack:{Top:{diameter:Top},Mid:{diameter:Mid},Bottom:{diameter:Bottom}},...more});
    const lands=o=>{const v=probe([o,inside]).all("via")[0];return [+one(v,"size")[1],...items(one(v,"padstack")||[],"layer").map(l=>+one(l,"size")[1])];};
    assert.deepEqual(lands(via(.6,.6,1.4)),[.6,.6,.6,1.4],"a via's size is its front land, not its largest");
    assert.deepEqual(lands(via(1.2,.6,1,{diameter:.8,fromLayer:"Inner 1",toLayer:"Bottom"})),[1.2,1.2,.6,1],"a buried via's lands follow its span");
    const slot=padsOf([{...stack(row(3),{w:3,h:1.4,shape:"rect"},{w:3,h:1.4,shape:"roundrect"}),drill:.8,slotLength:1.6,slotAngle:30}]).all("pad")[0],[mid,back]=items(one(slot,"padstack"),"layer");
    assert.deepEqual([one(mid,"shape")[1],one(back,"shape")[1]],["custom","custom"],"a rectangle keeps its angle in a pad turned to fit its slot");
    const first=corners(one(one(mid,"primitives"),"gr_poly"))[0];assert.ok(Math.abs(Math.hypot(...first)-Math.hypot(1.5,.7))<1e-4&&Math.abs(Math.abs(first[0])-1.5)>.05);
    if(process.env.KICAD_CLI)for(const board of [r,gone,offset,inner])assert.ok(!board.drc().includes("padstack_invalid"));
    assert.ok(padsOf([{...hole,backdrill:{side:"bottom",toLayer:"Inner 1",drill:1.4}}]).notes.some(s=>/back-drill of a pad.*U1 pad 1/.test(s)),"named, not silent");
  }
  { // On an internal power plane a hole has no land of its own, as in the Gerbers; a shelved plane is no copper.
    const plane=(n,more={})=>({kind:"polygon",layer:"Inner "+n,net:"G",powerPlane:true,points:box(1,1,50,30),...more}),via={kind:"via",x:5,y:5,diameter:.8,drill:.4,net:"A"},pad={...hole,x:15,y:5,net:"A"};
    const board=(...planes)=>{const r=probe([via,pad,inside,...planes]);return [r,[r.all("via")[0],r.all("pad")[0]].map(v=>items(v,"remove_unused_layers").length?one(v,"zone_layer_connections")?.slice(1)||[]:null)];};
    const [split,kept]=board(plane(1)),[both,none]=board(plane(1),plane(2)),[,shelved]=board(plane(1,{shelved:true}));
    assert.deepEqual([kept,none,shelved],[[["In2.Cu"],["In2.Cu"]],[[],[]],[null,null]]);
    assert.deepEqual([version(split),version(both)],[20241229,20211014],"only the list of layers needs a newer file");
  }
  { // Every hole is written, whatever its land: smaller than the drill, unplated with a net, or none.
    const types=o=>{const r=padsOf([{...hole,...o}]),[pad]=r.all("pad");return [pad[2],+one(pad,"size")[1],+one(pad,"drill")[1],one(pad,"net")?.[2]||"",r.notes.some(s=>/omitted/.test(s))];};
    assert.deepEqual(types({drill:3.4,plated:false}),["np_thru_hole",3,3.4,"",false]);
    assert.deepEqual(types({drill:3.4,net:"A"}),["thru_hole",3,3.4,"A",false]);
    assert.deepEqual(types({plated:false,net:"A"}),["np_thru_hole",3,1,"A",false]);
    assert.deepEqual(types({plated:false,holeOnly:true}),["np_thru_hole",1,1,"",false],"no land: the drill's size");
    // Its mask opening is measured from no land at all, as Altium's films have it, and turns with its slot.
    const bare=o=>padsOf([{...hole,plated:false,holeOnly:true,...o}]).all("pad").map(p=>[p[3],+one(p,"at")[3]||0,one(p,"size").slice(1).join(),one(p,"layers").slice(1).join(),one(p,"solder_mask_margin")?.[1]]);
    assert.deepEqual(bare({maskExpansion:.8}),[["circle",0,"1,1","*.Cu,*.Mask","0.3"]]);
    assert.deepEqual(bare({}),[["circle",0,"1,1","*.Cu",undefined]]);
    assert.deepEqual(bare({w:1,h:1,slotLength:3,slotAngle:60,maskExpansion:.8}),[["oval",300,"3,1","*.Cu,*.Mask","0.3"]]);
    const ended=padsOf([{...hole,maskExpansion:.1,stackMode:"tmb",padStack:{Top:{w:3,h:3,shape:"round"},Mid:{w:3,h:3,shape:"round"},Bottom:{w:0,h:0,shape:"round"}}}]).all("pad").map(p=>[p[2],one(p,"layers").slice(1).join(),one(p,"size")[1]]);
    assert.deepEqual(ended,[["thru_hole","*.Cu,F.Mask","3"],["smd","B.Mask","0.2"]],"an outer layer without a land opens as wide as Waffle's film does");
    const [turned]=padsOf([{...hole,shape:"rect",w:4,h:3,drill:.8,slotLength:2,slotAngle:30}]).all("pad"),corner=corners(one(one(turned,"primitives"),"gr_poly")).map(([x,y])=>{const t=-(+one(turned,"at")[3])*Math.PI/180;return [x*Math.cos(t)-y*Math.sin(t),x*Math.sin(t)+y*Math.cos(t)].map(v=>+Math.abs(v).toFixed(4));});
    assert.deepEqual([one(turned,"drill").slice(1),corner],[["oval","2","0.8"],[[2,1.5],[2,1.5],[2,1.5],[2,1.5]]],"a slot at an angle to its rectangle keeps it");
  }
  { // A margin that closes an opening leaves its layer out; one that only shrinks it is written.
    const flat=o=>{const [pad]=padsOf([{...hole,drill:0,w:1,h:1,layer:"Top",...o}]).all("pad");return [one(pad,"layers").slice(1).join(" "),one(pad,"solder_paste_margin")?.[1],one(pad,"solder_mask_margin")?.[1]];};
    assert.deepEqual(flat({pasteExpansion:-999}),["F.Cu F.Mask",undefined,undefined]);
    assert.deepEqual(flat({pasteExpansion:-.1}),["F.Cu F.Paste F.Mask","-0.1",undefined]);
    assert.deepEqual(flat({maskExpansion:-.5}),["F.Cu F.Paste",undefined,undefined]);
  }
  { // A via open in the solder mask says so in KiCad 9's file, and then every via does.
    const via=(x,tent)=>({kind:"via",x,y:5,diameter:.6,drill:.3,net:"A",...(tent?{tent}:{})});
    const open=probe([via(5,{top:false,bottom:true}),via(8,{top:false,bottom:false}),via(11)]);
    assert.deepEqual(open.all("via").map(v=>one(v,"tenting")?.slice(1)),[["back"],undefined,["front","back"]]);
    assert.deepEqual([version(open),one(one(open.tree,"setup"),"tenting")?.[1]],[20241229,"none"]);
    const high=probe([{kind:"graphic",layer:"Mechanical 25",width:.2,points:[[1,1],[5,1]]}]);
    assert.ok(version(high)===20241229&&high.notes.some(s=>/drawings on User\.10 or above/.test(s)),"KiCad 6 has nine user layers");
    const odd=probe([{...via(5),drill:.6},{...via(8),drill:0},{...via(11),fromLayer:"Top",toLayer:"Inner 1",microvia:true}]);
    assert.deepEqual(odd.all("via").map(v=>v[1]==="micro"),[false,true],"a hole as wide as its land is still drilled");
    assert.ok(odd.notes.some(s=>/as large as their land were kept.*\(5, 5 mm\)/.test(s))&&odd.notes.some(s=>/without a land or a drill omitted.*\(8, 5 mm\)/.test(s)),odd.notes.join("\n"));
    const closed=probe([via(5,{top:true,bottom:true}),via(11)]);
    assert.deepEqual([version(closed),closed.all("tenting").length],[20211014,0],"covered vias are what every KiCad draws");
    if(process.env.KICAD_CLI)open.drc();
  }
  console.log("PASS pad stacks, holes with any land, closed paste and mask openings and open vias export as they are plotted");
  { // Rules between groups of classes keep their distance in KiCad's words; what it has no words for is named.
    const {appFile}=require("../support/app-source-paths.cjs");for(const f of ["query","altium-rules","signals","rules"])require(appFile(f+".js"));
    const R=WaffleRules,Q=WaffleDesignQueryRecord,rule=(id,type,priority,scope,scope2,fields)=>({id,type,name:id,enabled:true,priority,scope:Q.create(scope),...(scope2?{scope2:Q.create(scope2)}:{}),...fields});
    const tracks=[["HV",5],["HI",10],["SEL",15],["D+",20],["DD",25]].map(([net,y])=>({kind:"track",layer:"Top",net,width:.2,points:[[5,y],[15,y]]}));
    const rules={format:"atrium-rules",version:2,units:"mm",list:[
      rule("isolation","clearance",1,'object where in class "HV" or in class "HI"','object where not (in class "HV" or in class "HI") and net.name != "DD"',{gap:7}),
      rule("vias only","clearance",2,'via where in class "SEL"',"object",{gap:.3}),rule("near U1","clearance",3,'object where component.designator = "U1"',"object",{gap:3}),
      rule("own choice","polygonConnect",1,"object",null,{style:"polygon"}),rule("all","clearance",4,"object","object",{gap:.2})]};
    const sourceClasses=[["HV","HV"],["HI","HI"],["SEL","SEL"],["PAIR","D+"]].map(([name,net])=>"RECORD=Class|NAME="+name+"|KIND=0|SUPERCLASS=FALSE|M0="+net);
    const r=probe(tracks,[],{sourceClasses},{rules}),dru=r.out.files.find(f=>/dru$/.test(f.name)).content,condition=name=>one(items(parse("(d "+dru+")"),"rule").find(v=>v[1]===name)||[],"condition")?.[1];
    assert.equal(condition("isolation"),"(A.NetClass == 'HV' || A.NetClass == 'HI') && (!(B.NetClass == 'HV' || B.NetClass == 'HI') && (B.NetName != 'DD' && B.NetName != ''))");
    assert.equal(condition("vias only"),"A.Type == 'Via' && A.NetClass == 'SEL'");
    assert.equal(condition("near U1"),undefined);assert.ok(r.notes.some(s=>/^1 design rule not transferred: .*\(near U1\)\.$/.test(s)),r.notes.join("\n"));
    assert.ok(!/thermal|zone_connection/.test(dru)&&!r.notes.some(s=>/own choice/.test(s)),"a rule that leaves the choice to the pour is no rule");
    assert.deepEqual(JSON.parse(r.out.files.find(f=>/pro$/.test(f.name)).content).net_settings.netclass_patterns.find(p=>p.netclass==="PAIR").pattern,"D\\+","a net's name is no expression");
    if(process.env.KICAD_CLI)assert.deepEqual(r.drc().filter(t=>t==="clearance").length,1,"KiCad holds HI from SEL, 5 mm apart");
    // What Waffle has no rule for, KiCad does not check: neither by a limit of its own nor by one of a single class.
    const ruled=(list,more={},items=tracks)=>{
      const b=probe(items,[],more.doc||{},{rules:{...rules,list,...more.rules}}),file=e=>b.out.files.find(f=>f.name.endsWith(e))?.content,pro=JSON.parse(file("pro"));
      return {...b,limits:pro.board.design_settings.rules,classes:pro.net_settings.classes,dru:file("dru")||""};
    };
    const quiet=[{kind:"via",x:30,y:30,diameter:.12,drill:.1,net:"HV"},{kind:"via",x:30,y:30.17,diameter:.12,drill:.1,net:"HI"},{kind:"via",x:35,y:30,diameter:.1,drill:.05,net:"HV",fromLayer:"Top",toLayer:"Inner 1",microvia:true},
      {kind:"pad",number:"",x:40,y:30,w:1,h:1,drill:1,plated:false,shape:"round",layer:"Multi"},{kind:"track",layer:"Top",net:"HV",width:.05,points:[[40.6,29],[40.6,31]]},{kind:"graphic",shape:"text",layer:"Silk",text:"x",x:45,y:30,size:.2,width:.02}];
    const narrow=ruled([rule("wide","width",1,'object in class "HV"',null,{min:.5}),rule("far","clearance",1,'object in class "HV"',"object",{gap:.4})],{doc:{sourceClasses}},[...tracks,...quiet]);
    assert.deepEqual(["min_clearance","min_track_width","min_hole_clearance","min_microvia_drill","min_text_height","min_text_thickness","min_resolved_spokes"].map(k=>narrow.limits[k]),[0,0,0,0,0,0,0]);
    const free=ruled([],{},quiet);
    // The .kicad_dru holds what the project file cannot say: there a clearance replaces a zone's own, and says so again for the zone.
    const zone=(clearance,more)=>({id:"z"+clearance,kind:"polygon",layer:"Top",net:"SEL",name:"z",points:box(5,2,40,30),closed:true,pourIndex:0,clearance,...more});
    const all=(id,type,fields,at=9)=>rule(id,type,at,"object",type==="clearance"||type==="holeToHole"?"object":null,fields),names=b=>[...b.dru.matchAll(/^\(rule "(.*)"/gm)].map(m=>m[1]);
    const stated=[all("all","clearance",{gap:.2}),rule("HV","clearance",5,'object in class "HV"',"object",{gap:.3}),all("w","width",{min:.1,preferred:.2}),all("v","viaStyle",{diameterMin:.4,diameterPreferred:.6,holeMin:.2,holePreferred:.3}),
      all("h","holeSize",{min:.2}),all("hh","holeToHole",{gap:.25}),all("ring","annularRing",{min:.1}),all("edge","boardOutlineClearance",{gap:.3})];
    const said=ruled(stated,{doc:{sourceClasses}},[...tracks,zone(.5,{clearanceMode:"minimum"})]);
    assert.deepEqual([names(said),said.classes.find(c=>c.name==="HV").clearance],[["HV"],.3]);
    assert.ok(!/constraint clearance/.test(said.dru)&&/constraint hole_clearance \(min 0\.3mm\)/.test(said.dru)&&said.limits.min_hole_clearance===.2,"KiCad fills up to a bare hole but for a hole clearance");
    const near=ruled([rule("near","clearance",1,'object where net.name = "HV"','object where net.name = "HI"',{gap:.1}),...stated.slice(0,1)],{},[...tracks,zone(.5),zone(.05,{layer:"Bottom"})]);
    assert.deepEqual(names(near),["Hole clearance (zones of 0.5mm)","all","all (zones of 0.5mm)","near","near (zones of 0.5mm)"]);
    assert.match(near.dru,/B\.NetName == 'HI' && \(\(A\.Type == 'Zone' && A\.Clearance == 0\.5mm\) \|\| \(B\.Type == 'Zone' && B\.Clearance == 0\.5mm\)\)"\)\s*\(constraint clearance \(min 0\.5mm\)\)/);
    // One that goes below another replaces the clearance of a KiCad zone here too. One with no larger rule below it does not, nor
    // with that rule turned off, and is written again for those zones.
    const low=mode=>names(ruled([rule("low","clearance",1,'object where net.name = "HV"','object where net.name = "HI"',{gap:.1}),all("all","clearance",{gap:.2})],{},[...tracks,zone(.5,mode)])).filter(n=>/^low/.test(n));
    assert.deepEqual([low({clearanceMode:"minimum"}),low()],[["low"],["low","low (zones of 0.5mm)"]]);
    const alone=list=>names(ruled([rule("low","clearance",1,'object where net.name = "HV"','object where net.name = "HI"',{gap:.1}),...list],{},[...tracks,zone(.5,{clearanceMode:"minimum"})])).filter(n=>/^low/.test(n));
    for(const list of [[all("all","clearance",{gap:.05})],[all("all","clearance",{gap:.2,enabled:false}),all("floor","clearance",{gap:.05},10)]])assert.deepEqual(alone(list),["low","low (zones of 0.5mm)"]);
    const pads=ruled([rule("pads","clearance",1,"pad","object",{gap:.3}),all("all","clearance",{gap:.2})],{},[...tracks,zone(.5,{clearanceMode:"minimum"})]);
    assert.deepEqual(names(pads).filter(n=>/^pads/.test(n)),["pads","pads (zones of 0.5mm)"],"nor one for pads");
    // A rule stays over one that stays below it, and one that never holds is named.
    const under=ruled([rule("top","width",1,'object where net.name = "HV"',null,{min:.1}),rule("most","width",2,"object",null,{min:.1,max:3}),rule("none","width",3,'object where net.name = "HI"',null,{min:.4})]);
    assert.deepEqual([names(under),under.notes.filter(s=>/without effect.*\(none\)/.test(s)).length],[["most","top"],1]);
    assert.deepEqual(free.classes.map(c=>[c.clearance,c.diff_pair_gap,c.microvia_diameter]),[[0,0,undefined]]);
    if(process.env.KICAD_CLI)assert.deepEqual(free.drc().filter(t=>!/dangling|lib_|silk_/.test(t)),[]);
    // KiCad reads * and ? in a net's name, and no case: named where another net of the board is really caught.
    const named=nets=>ruled([rule("net","width",1,"object where net.name = "+JSON.stringify(nets[0]),null,{min:.1})],{},nets.map((net,i)=>({...tracks[i],net}))).notes.filter(s=>/cannot tell apart/.test(s));
    assert.match(named(["RESET*","RESET_N"])[0],/rule net cannot tell apart: nets RESET\* and RESET_N\.$/);assert.equal(named(["VCC","vcc"]).length,1);
    assert.deepEqual([named(["RESET*","SDA"]),named(["A.B","AxB"])],[[],[]]);
    // KiCad's tracks include the arcs, which have no type of their own.
    const kinds=where=>{const b=ruled([rule("kind","width",1,"object where "+where,null,{min:.1})]);return /condition "(.*)"/.exec(b.dru)?.[1]||b.notes.find(s=>/not transferred/.test(s));};
    assert.equal(kinds('(kind = "track" or kind = "arc")'),"A.Type == 'Track'");assert.match(kinds('kind = "arc"'),/not transferred.*\(kind\)/);
    // A pair rule holds Waffle's pairs, not those KiCad finds by name.
    const pairRule=rule("pairs","diffPairsRouting",1,"object",null,{widthMin:.3,widthPreferred:.3,widthMax:.3,gapMin:.1,gapPreferred:.1,gapMax:.1});
    assert.match(ruled([pairRule],{doc:{sourceClasses:["RECORD=DifferentialPair|NAME=D|POSITIVENETNAME=HV|NEGATIVENETNAME=HI"]}}).dru,/condition "\(A\.NetName == 'HV' \|\| A\.NetName == 'HI'\)"/);
    const unpaired=ruled([pairRule]);assert.ok(unpaired.dru===""&&unpaired.notes.some(s=>/pair rules on a board without a pair \(pairs\)/.test(s)));
    // A mask rule covers pads as it covers vias.
    const covers=ruled([rule("mask","solderMask",1,"object",null,{expansion:.1,tentTop:true,tentBottom:false})],{},[{kind:"pad",number:"1",x:5,y:5,w:2,h:2,drill:1,shape:"round",layer:"Multi",net:"A"},{kind:"pad",number:"1",x:9,y:5,w:2,h:2,shape:"rect",layer:"Top",net:"A"}]);
    assert.deepEqual(covers.all("pad").map(p=>one(p,"layers").slice(1)),[["*.Cu","B.Mask"],["F.Cu","F.Paste"]]);
    // One that shrinks a via's opening to nothing closes it, and a pad's own zero margin holds in every KiCad.
    const mask=(expansion,item)=>ruled([rule("mask","solderMask",1,"object",null,{expansion})],{},[{x:5,y:5,net:"A",...item}]),via={kind:"via",diameter:.6,drill:.3,tent:{top:false,bottom:false}};
    assert.deepEqual([-.4,.1].map(v=>+one(mask(v,via).tree,"version")[1]),[20211014,20241229]);
    const flat={kind:"pad",number:"1",x:5,y:5,w:2,h:2,shape:"rect",layer:"Top",net:"A"},margin=r=>one(r.all("pad")[0],"solder_mask_margin")?.[1];
    assert.equal(margin(mask(.1,{...flat,maskExpansion:0})),"0.000001");
    const scoped=ruled([rule("others","solderMask",1,'object where not net.name = "B"',null,{expansion:.2}),rule("mask","solderMask",2,"object",null,{expansion:.1})],{},[{...flat,maskExpansion:.2}]);
    assert.deepEqual([one(one(scoped.tree,"setup"),"pad_to_mask_clearance")[1],margin(scoped)],["0.1","0.2"],"a pad's margin is told from the one the board's setup has");
  }
  { // An unplated hole with copper on some layers names them: KiCad plots none of it when a land in its pad stack is the hole.
    const bare={w:.6,h:.6,shape:"round"},rows=land=>({Top:{w:2,h:2,shape:"round"},"Inner 1":land,"Inner 2":bare,Bottom:bare}),inner={kind:"track",layer:"Inner 1",width:.2,points:[[1,1],[2,1]]};
    const hole=(land,more)=>probe([part(10,10),inner],[{pads:[{number:"",x:0,y:0,w:2,h:2,shape:"round",layer:"Multi",drill:.6,plated:false,maskExpansion:.1,stackMode:"full",padStack:rows(land),...more}]}]).all("pad").map(p=>[p[2],one(p,"layers").slice(1).join(),one(p,"size")[1],!!one(p,"padstack")]);
    assert.deepEqual(hole(bare),[["np_thru_hole","F.Cu,F.Mask","2",false],["smd","B.Mask","0.8",false]]);
    assert.deepEqual(hole({w:1,h:1,shape:"round"},{tent:{bottom:true}}),[["np_thru_hole","F.Cu,In1.Cu,F.Mask","2",true]]);
    // Across a slot a land no wider than it has copper at the ends, and a circle no longer than it is an oval to KiCad.
    const end={w:3,h:1,shape:"round"},slot=(Top,rest,more)=>probe([part(10,10),inner],[{pads:[{number:"",x:0,y:0,...Top,layer:"Multi",drill:1,slotLength:3,plated:false,tent:{bottom:true},stackMode:"full",padStack:{Top,"Inner 1":rest,"Inner 2":rest,Bottom:rest},...more}]}]).all("pad").map(p=>[p[3],one(p,"layers").slice(1).join()]);
    assert.deepEqual(slot({w:4,h:1,shape:"oval"},end,{plotLand:true}),[["oval","F.Cu,F.Mask"]]);
    assert.deepEqual(slot({w:1,h:4,shape:"oval"},{...end,w:1,h:3},{plotLand:true,slotAngle:90}),[["oval","F.Cu,F.Mask"]]);
    assert.deepEqual(slot({w:2.4,h:2.4,shape:"round"},end),[["oval","F.Cu,F.Mask"]]);
  }
  { // Pads that join a pour in another way than it does: a zone with reliefs on through-hole pads only where that says it,
    // else the pad's own zone_connect, and a note where one setting cannot say it.
    const R=WaffleRules;for(const f of ["net-intent","component-classes","rooms","polygon-pour"])require(require("../support/app-source-paths.cjs").appFile(f+".js"));
    const lands=[["1",0],["2",3,.6],["3",6],["4",9,.6],["5",12],["5",15]].map(([number,x,drill])=>({number,x,y:0,w:1.2,h:1.2,shape:"rect",layer:drill?"Multi":"Top",drill:drill||0}));
    const pinNets=Object.fromEntries(["1","2","3","4","5"].map(n=>[n,"GND"])),pour=(id,more)=>({id,kind:"polygon",layer:"Top",net:"GND",name:id,points:box(5,5,40,20),closed:true,connectStyle:"relief",pourIndex:0,...more});
    const joined=(pours,more=[],project)=>{
      const r=probe([part(15,15,{pinNets}),...more,...pours],[{pads:lands}],{},project);
      return {...r,zones:r.all("zone").map(z=>one(z,"connect_pads").slice(1).filter(v=>!Array.isArray(v))[0]||""),
        pads:r.all("pad").map(p=>one(p,"zone_connect")?.[1]??""),told:r.notes.filter(s=>/join/.test(s))};
    };
    const smd={"o0:1":"direct","o0:3":"direct","o0:5":"direct"};
    let r=joined([pour("a",{connectOverrides:smd})]);
    assert.deepEqual([r.zones,r.pads,r.told],[["thru_hole_only"],["","","","","",""],[]]);
    if(process.env.KICAD_CLI)assert.ok(!r.drc().includes("starved_thermal"));
    r=joined([pour("a",{connectOverrides:{...smd,"o0:2":"none","o0:#5":"relief"}})]);
    assert.deepEqual([r.zones,r.pads,r.told],[["thru_hole_only"],["","0","","","","1"],[]],"one pad of two with a number, by its place");
    r=joined([pour("a",{connectOverrides:{"o0:4":"direct"}})]);
    assert.deepEqual([r.zones,r.pads],[[""],["","","","2","",""]]);
    r=joined([pour("a",{connectOverrides:{"o0:1":"none","o0:4":"direct"}}),pour("b",{layer:"Bottom",connectOverrides:{"o0:4":"direct"}})]);
    assert.deepEqual([r.zones,r.pads,r.told],[["",""],["0","","","2","",""],[]],"a pad's zones agree");
    r=joined([pour("a",{connectOverrides:{"o0:4":"direct"}}),pour("b",{layer:"Bottom"})]);
    assert.deepEqual([r.zones,r.pads,r.told.length],[["",""],["","","","","",""],1],"they do not");assert.match(r.told[0],/U1-4/);
    r=joined([pour("a",{connectOverrides:{o1:"relief"}})],[{kind:"via",x:20,y:20,diameter:.8,drill:.4,net:"GND"}]);
    assert.ok(r.told.some(s=>/vias directly/.test(s)));
    // A connect rule is above KiCad's zone setting, so each overridden pad says it itself.
    r=joined([pour("a",{connectOverrides:smd})],[],{rules:{format:"atrium-rules",version:2,units:"mm",list:[R.make("polygonConnect","C",{id:"c",style:"relief"})]}});
    assert.deepEqual([r.zones,r.pads],[[""],["2","","2","","2","2"]]);
  }
  { // Issue #874: remove_unused_layers / keep_end_layers / zone_layer_connections export and round-trip.
    for (const f of ["sexpr", "import-formats", "import-kicad"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
    const vNoEnd = {id: "v-no-end", kind: "via", x: 10, y: 10, diameter: 0.8, drill: 0.3, layer: "Multi", net: "A", stackMode: "full",
      padStack: {Top: {diameter: 0}, "Inner 1": {diameter: 0}, "Inner 2": {diameter: 0.8}, Bottom: {diameter: 0.8}}};
    const vTrack = {id: "v-track", kind: "via", x: 20, y: 10, diameter: 0.8, drill: 0.3, layer: "Multi", net: "A", stackMode: "full",
      padStack: {Top: {diameter: 0.8}, "Inner 1": {diameter: 0.8}, "Inner 2": {diameter: 0}, Bottom: {diameter: 0.8}}};
    const vZone = {id: "v-zone", kind: "via", x: 15, y: 15, diameter: 0.8, drill: 0.3, layer: "Multi", net: "A", stackMode: "full",
      padStack: {Top: {diameter: 0.8}, "Inner 1": {diameter: 0}, "Inner 2": {diameter: 0.8}, Bottom: {diameter: 0.8}}};
    const tBot = {id: "t-bot", kind: "track", layer: "Bottom", width: 0.2, net: "A", points: [[10, 10], [10, 18]]};
    const tIn1 = {id: "t-in1", kind: "track", layer: "Inner 1", width: 0.2, net: "A", points: [[20, 10], [24, 10]]};
    const zIn2 = {id: "z-in2", kind: "polygon", layer: "Inner 2", net: "A", name: "Z2", points: box(8, 8, 10, 10), closed: true, connectStyle: "direct", pourIndex: 0};
    const r = probe([vNoEnd, vTrack, vZone, tBot, tIn1, zIn2]);
    const viaByX = x => r.all("via").find(v => Math.abs(+one(v, "at")[1] - x) < 1e-6);

    const eNoEnd = viaByX(10);
    assert.deepEqual([+one(eNoEnd, "size")[1], items(eNoEnd, "remove_unused_layers").length, items(eNoEnd, "keep_end_layers").length,
      items(eNoEnd, "padstack").length, one(eNoEnd, "zone_layer_connections")?.slice(1)],
      [0.8, 1, 0, 0, ["In2.Cu"]], "missing end layer omits keep_end_layers and drill-sized padstack; Bottom kept by track, In2.Cu by zone");

    const eTrack = viaByX(20);
    assert.deepEqual([items(eTrack, "remove_unused_layers").length, items(eTrack, "keep_end_layers").length,
      one(eTrack, "zone_layer_connections"), items(eTrack, "padstack").length],
      [1, 1, undefined, 0], "inner layer connected only by a track omits zone_layer_connections");

    const eZone = viaByX(15);
    assert.deepEqual([items(eZone, "remove_unused_layers").length, items(eZone, "keep_end_layers").length,
      one(eZone, "zone_layer_connections")?.slice(1)],
      [1, 1, ["In2.Cu"]], "inner layer connected by zone lists zone_layer_connections");

    // Track-only board stays KiCad 6 compatible (20211014) without zone_layer_connections.
    const rTrackOnly = probe([vTrack, tIn1]);
    assert.equal(version(rTrackOnly), 20211014, "track-connected inner land needs no KiCad 9 zone_layer_connections");

    // Round-trip back through import-kicad.js preserves every per-layer land identically.
    const re = WaffleKiCadImport.readBoard("roundtrip-874.kicad_pcb", r.out.content).documents[0];
    const reVia = x => re.items.find(i => i.kind === "via" && Math.abs(i.x - x) < 1e-6);
    const layers = ["Top", "Inner 1", "Inner 2", "Bottom"];
    assert.deepEqual(layers.map(l => reVia(10).padStack[l].diameter), [0, 0, 0.8, 0.8], "v-no-end round-trip");
    assert.deepEqual(layers.map(l => reVia(20).padStack[l].diameter), [0.8, 0.8, 0, 0.8], "v-track round-trip");
    assert.deepEqual(layers.map(l => reVia(15).padStack[l].diameter), [0.8, 0, 0.8, 0.8], "v-zone round-trip");

    // Round 1 review regressions: footprint-owned vias, hollow fp_circle, NPTH holeOnly, and #padIndex / standalone overrides.
    const fpVia = {kind: "via", x: 0, y: 0, diameter: 0.8, drill: 0.3, layer: "Multi", net: "A", stackMode: "full",
      padStack: {Top: {diameter: 0.8}, "Inner 1": {diameter: 0}, "Inner 2": {diameter: 0.8}, Bottom: {diameter: 0.8}}};
    const fpViaPlain = {...fpVia, padStack: {Top: {diameter: 0.8}, "Inner 1": {diameter: 0}, "Inner 2": {diameter: 0}, Bottom: {diameter: 0.8}}};
    const rFpVia = probe([part(10, 10), inside], [{pads: [fpVia]}]);
    const eFpVia = rFpVia.all("via")[0];
    assert.deepEqual([items(eFpVia, "remove_unused_layers").length, items(eFpVia, "keep_end_layers").length,
      items(eFpVia, "padstack").length, one(eFpVia, "zone_layer_connections")?.slice(1)],
      [1, 1, 0, ["In2.Cu"]], "footprint-owned via does not self-hit in barrelJoins");
    const rFpVia6 = probe([part(10, 10), inside], [{pads: [fpViaPlain]}]);
    assert.deepEqual([version(rFpVia6), items(rFpVia6.all("via")[0], "padstack").length, one(rFpVia6.all("via")[0], "zone_layer_connections")],
      [20211014, 0, undefined], "footprint-owned via without kept inner lands stays KiCad 6 with no padstack");

    const hollowPad = {number: "1", x: 0, y: 0, w: 1.2, h: 1.2, drill: 0.4, shape: "round", layer: "Multi", net: "A", stackMode: "full",
      padStack: {Top: {w: 1.2, h: 1.2}, "Inner 1": {w: 0, h: 0}, "Inner 2": {w: 0, h: 0}, Bottom: {w: 1.2, h: 1.2}}};
    const rHollow = probe([part(15, 15), inside], [{pads: [hollowPad], shapes: [{kind: "circle", x: 0, y: 0, r: 4, width: 0.1, fill: false, layer: "Inner 1"}]}]);
    assert.equal(items(rHollow.all("pad")[0], "padstack").length, 0, "hollow fp_circle around pad does not cause drill-sized padstack row");

    const mh = {number: "", x: 0, y: 0, w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", plated: false};
    const netlessVia = {id: "v-npth", kind: "via", x: 16.5, y: 15, diameter: 0.8, drill: 0.3, layer: "Multi", net: "", stackMode: "full",
      padStack: {Top: {diameter: 0.8}, "Inner 1": {diameter: 0}, "Inner 2": {diameter: 0}, Bottom: {diameter: 0.8}}};
    const rNpth = probe([part(15, 15), netlessVia, inside], [{pads: [mh]}]);
    assert.equal(items(rNpth.all("via")[0], "padstack").length, 0, "NPTH holeOnly pad does not trigger drill-sized padstack on netless via");

    const dupStack = {Top: {w: 1.6, h: 1.6}, "Inner 1": {w: 0, h: 0}, "Inner 2": {w: 1.6, h: 1.6}, Bottom: {w: 1.6, h: 1.6}};
    const dupPads = [0, 3].map(x => ({number: "1", x, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", stackMode: "full", padStack: dupStack}));
    const zDup = {id: "z-dup", kind: "polygon", layer: "Inner 2", net: "A", name: "Z2", points: box(8, 8, 25, 10), closed: true, connectStyle: "direct", pourIndex: 0,
      connectOverrides: {"o0:#0": "none", sp1: "none"}};
    const tDup0 = {id: "t-dup0", kind: "track", layer: "Inner 2", width: 0.2, net: "A", points: [[10, 10], [10, 16]]};
    const tSp1 = {id: "t-sp1", kind: "track", layer: "Inner 2", width: 0.2, net: "A", points: [[20, 10], [20, 16]]};
    const sp1 = {id: "sp1", kind: "pad", number: "1", x: 20, y: 10, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", net: "A", stackMode: "full", padStack: dupStack};
    const rOv = probe([part(10, 10, {pinNets: {"1": "A"}}), sp1, zDup, tDup0, tSp1], [{pads: dupPads}]);
    const [eP0, eP1, eSp1] = rOv.all("pad");
    assert.deepEqual([one(eP0, "zone_connect")?.[1], one(eP0, "zone_layer_connections")], ["0", undefined], "#padIndex none override omits zone_layer_connections");
    assert.deepEqual([one(eP1, "zone_connect"), one(eP1, "zone_layer_connections")?.slice(1)], [undefined, ["In2.Cu"]], "sibling pad keeps In2.Cu zone_layer_connections");
    assert.deepEqual([one(eSp1, "zone_connect")?.[1], one(eSp1, "zone_layer_connections")], ["0", undefined], "standalone pad none override omits zone_layer_connections");
  }
  { // P0-10 & P0-22 & P0-25: linear wildcard in isNet (no ReDoS), no silent drop of poured copper / rule resolver errors, and custom mask opening guards.
    const R = WaffleRules, SC = WaffleDesignQueryRecord;
    const redosPat = "a*".repeat(14) + "b";
    const redosBoard = A.project("KiCadWildcardReDoS", []);
    const redosDoc = redosBoard.documents[1];
    redosDoc.outline = box(0, 0, 20, 20);
    redosDoc.items = [
      {id: "t1", kind: "track", layer: "Top", width: 0.2, net: redosPat, points: [[1, 1], [5, 1]]},
      {id: "t2", kind: "track", layer: "Top", width: 0.2, net: "a".repeat(28) + "c", points: [[1, 3], [5, 3]]},
      {id: "t3", kind: "track", layer: "Top", width: 0.2, net: "NET_ALPHA_1", points: [[1, 5], [5, 5]]},
      {id: "t4", kind: "track", layer: "Top", width: 0.2, net: "gnd", points: [[1, 7], [5, 7]]}
    ];
    redosBoard.rules = {format: "atrium-rules", version: 2, units: "mm", list: [
      R.make("clearance", "ReDoSNet", {id: "r-redos", priority: 1, gap: 0.3, scope: SC.selector("net", redosPat)}),
      R.make("clearance", "CaseWild", {id: "r-wild", priority: 2, gap: 0.25, scope: SC.selector("net", "net*1")}),
      R.make("clearance", "CaseExact", {id: "r-case", priority: 3, gap: 0.22, scope: SC.selector("net", "GND")})
    ]};
    const savedImportFormats = globalThis.WaffleImportFormats;
    globalThis.WaffleImportFormats = undefined;
    let dru, elapsed;
    try {
      const t0 = Date.now();
      dru = K.designRules(redosDoc, redosBoard, [redosPat, "a".repeat(28) + "c", "net*1", "NET_ALPHA_1", "GND", "gnd"], "redos");
      elapsed = Date.now() - t0;
    } finally { globalThis.WaffleImportFormats = savedImportFormats; }
    assert.ok(elapsed < 100, "isNet wildcard matching must be linear, not exponential ReDoS (took " + elapsed + " ms)");
    assert.ok(dru.notes.some(s => s.includes("nets net*1 and NET_ALPHA_1")), "wildcard matching remains case-insensitive without WaffleImportFormats");
    assert.ok(dru.notes.some(s => s.includes("nets GND and gnd")), "case-only net ambiguity still noted");

    // WaffleRules.resolver error must surface a diagnostic note instead of being silently swallowed.
    const savedResolver = WaffleRules.resolver;
    try {
      const pErr = A.project("KiCadRuleErr", []);
      pErr.documents[1].outline = box(0, 0, 20, 20);
      WaffleRules.resolver = (d, opts) => { if (!opts?.rules) throw Error("synthetic resolver failure"); return savedResolver(d, opts); };
      const outErr = K.exportBoard(pErr, pErr.documents[1]);
      assert.ok(outErr.diagnostics.some(s => /synthetic resolver failure/i.test(s)), "resolver failure surfaced in diagnostics");
    } finally { WaffleRules.resolver = savedResolver; }

    // Unowned stored pour with unreadable contours must surface a diagnostic note instead of silently dropping copper.
    const pPour = A.project("KiCadBadPour", []);
    const dPour = pPour.documents[1];
    dPour.outline = box(0, 0, 20, 20);
    dPour.pcbDrawing = {pours: [{layer: "Top", net: "GND", contours: "corrupt-not-base64!!!"}]};
    const savedContours = WafflePCBPours.contours;
    try {
      WafflePCBPours.contours = r => { if (r.contours === "corrupt-not-base64!!!") throw Error("corrupt contour"); return savedContours(r); };
      const outPour = K.exportBoard(pPour, dPour);
      assert.ok(outPour.diagnostics.some(s => /pour fill could not be read/i.test(s)), "dropped unreadable pour surfaced in diagnostics");
    } finally { WafflePCBPours.contours = savedContours; }

    // kicad-footprint.js: guard landRecord() returning null and open.min === 0 (NaN) in custom mask openings.
    const pMask = A.project("KiCadCustomMask", []);
    const dMask = pMask.documents[1];
    dMask.outline = box(0, 0, 20, 20);
    const badMaskPad = {number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", stackMode: "full",
      padStack: {Top: {w: 0, h: 0}, Bottom: {w: 1.6, h: 1.6}}};
    const savedMask = globalThis.WaffleMaskOpenings;
    try {
      // Case 1: open.min === 0 with roundrect must not produce NaN.
      globalThis.WaffleMaskOpenings = {...savedMask, expandPad: () => ({x: 0, y: 0, w: 1.2, h: 1.2, min: 0, r: 0, shape: "roundrect", angle: 0})};
      const rZero = probe([part(10, 10), inside], [{pads: [badMaskPad]}]);
      assert.ok(!rZero.out.content.includes("NaN"), "open.min === 0 must not emit NaN");
      // Case 2: landRecord() returning null (unsupported shape) must not crash with TypeError.
      globalThis.WaffleMaskOpenings = {...savedMask, expandPad: () => ({x: 0, y: 0, w: 1.2, h: 1.2, min: 1.2, r: 0, shape: "unsupported_shape", angle: 0})};
      const rNull = probe([part(10, 10), inside], [{pads: [badMaskPad]}]);
      assert.ok(rNull.out.diagnostics.some(s => /Unsupported pad shape/i.test(s)), "null landRecord omitted cleanly with note");
    } finally { globalThis.WaffleMaskOpenings = savedMask; }
  }
  console.log("PASS rules over several net classes, exact net names, and every rule left out by name");
  const demo=path.join(temp,"demo.kicad_pcb"),rotated=path.join(temp,"rotated.kicad_pcb");
  fs.writeFileSync(demo,result.content);fs.writeFileSync(rotated,output.content);
  if(process.env.KICAD_CLI)for(const board of [demo,rotated]){const p=cp.spawnSync(process.env.KICAD_CLI,["pcb","export","svg","--layers","F.Cu","-o",board+".svg",board],{encoding:"utf8"});assert.equal(p.status,0,p.stderr||p.error?.message);}
}finally{fs.rmSync(temp,{recursive:true,force:true});}
console.log("PASS editable KiCad board, stable object UUIDs, pad mapping, millimetre geometry and angles, multilayer connectivity and omission report");
