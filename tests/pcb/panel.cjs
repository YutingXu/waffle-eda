"use strict";
// Panelization (app/packages/panelize/panel.js): layout and profile tracing, the embedded-array behaviour (board
// edits flow into the panel), panel Gerber/drill/pick-and-place through fab-outputs.js (every
// Gerber passes gerber-check), V-score, the approximate panel check, order notes, the flat
// preview document, panel STEP and output jobs with a panel.
const assert=require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/i18n.js");
if(!globalThis.performance)globalThis.performance={now:()=>Date.now()};
const mem=new Map();globalThis.localStorage??={getItem:k=>mem.has(k)?mem.get(k):null,setItem:(k,v)=>mem.set(k,String(v)),removeItem:k=>mem.delete(k)};
for(const m of ["model","parts","altium-rules","rules","connectivity","drc","messages","erc","spatial","stackup","impedance","pcb-pours","pcb-appearance","board-shape","rigid-flex","zip",
  "fab-outputs","fab-presets","packages/fab-outputs/presets/jlcpcb","fab-profiles","bom","step-export","kicad-export","kicad-schematic","ipc2581","shared/encoding-crypto/vendor/zipjs-deflate","odb-eda","odb","board-edit","panel","output-jobs"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const {check:gerberCheck}=require("../formats/gerber-check.cjs");
const A=Waffle,P=WafflePanel,F=WaffleFabOutputs,J=WaffleOutputJobs;
const date=new Date(Date.UTC(2026,10,18,12,0,0));
const boardOf=p=>p.documents.find(d=>d.kind==="pcb");
function withPanel(options={}){const p=WaffleParts.example(),b=boardOf(p),d=P.create(p,{board:b.id,...options});p.documents.push(d);return {p,b,d};}
const file=(r,re)=>r.files.find(f=>re.test(f.name));
const hits=t=>t.split("\n").filter(l=>/^X-?[\d.]+Y-?[\d.]+$/.test(l)).length;
const text=d=>typeof d==="string"?d:new TextDecoder().decode(d);
// The sample board has 1.5 mm chamfered corners; V-score needs a rectangle.
const rectangular=b=>{b.outline=[[0,0],[36,0],[36,22],[0,22]];delete b.boardShape;return b;};
// Profile vertices (mm, Y up from the panel's lower-left) from a Gerber profile file.
const vertices=t=>[...t.matchAll(/X(-?\d+)Y(-?\d+)D0[12]/g)].map(m=>[+m[1]/1e6,+m[2]/1e6]);

// ---- data and validation ----------------------------------------------------------
{
  const n=P.normalize({board:"b",rows:99,cols:0,separation:"vscore",rotation:95,rails:{left:true,width:-1},tabs:{perEdge:3.4},cells:{"0,0":{rotation:270},"9,9":{skip:true},"x":{}}});
  assert.equal(n.rows,30);assert.equal(n.cols,1);assert.equal(n.spacing,0,"V-score defaults to abutting boards");assert.equal(n.rotation,90);
  assert.equal(n.rails.left,true);assert.equal(n.rails.width,0);assert.equal(n.tabs.perEdge,3);assert.deepEqual(n.cells,{"0,0":{rotation:270}});
  assert.throws(()=>P.validate({rows:2}),/name its board/);assert.throws(()=>P.validate({board:"b",separation:"laser"}),/separation/);
  const {p,d}=withPanel();
  assert.equal(d.kind,"panel");assert.equal(d.name,"Sensor board panel");assert.deepEqual(d.items,[]);
  const saved=JSON.parse(JSON.stringify(p));A.validate(saved);
  saved.documents.at(-1).items.push({id:"zz",kind:"track",points:[[0,0],[1,1]],width:.2,layer:"Top"});
  assert.throws(()=>A.validate(saved),/Invalid Waffle editor model\.$/,"panels carry no items");
  assert.equal(P.create(p,{board:boardOf(p).id}).name,"Sensor board panel 2","names stay unique");
}

// A legacy cell name cannot satisfy a missing primary ID, even when cached first.
for(const name of ["main","Main"]){
  const {p,b,d}=withPanel({rows:1,cols:2});
  d.panel.board="main";
  d.panel.cells={"0,0":{board:"main"}};
  b.name=name;
  assert.deepEqual(P.sourceBoards(p,d,{allowIncomplete:true}),[b]);
  assert.throws(()=>P.build(p,d),/Panel board.*main/);
  const outputs=[{kind:"gerber"},{kind:"bom"},{kind:"pnp"}];
  assert.throws(()=>J.run(p,{name:"Order",panel:d.id,outputs},{date}),/Panel board.*main/);
}

// Mixed panels keep board-specific placement settings and original designators.
{
  const {p,b,d}=withPanel({rows:1,cols:2});
  b.pickAndPlace={centroidMode:"pad-area"};
  const other={...b,id:"secondary",name:"Other board",items:b.items.map(item=>item.ref==="R1"?{...item,ref:"R_A1"}:item),
    pickAndPlace:{centroidMode:"origin",overrides:[{match:"ref",pattern:"R_A1",offset:35}]}};
  p.documents.push(other);
  d.panel.cells={"0,1":{board:other.id}};
  const model=P.analyse(p,d), rows=(m,options)=>WafflePickAndPlace.computePlacements(m,options).placements;
  const panel=rows(model), part=ref=>panel.find(row=>row.ref===ref);
  assert.ok(part("J1_1").centroidShifted);
  assert.deepEqual(part("J1_2").centroidDelta,rows(F.analyse(p,other.id)).find(row=>row.ref==="J1").centroidDelta);
  assert.equal(part("R_A1_2").rotationOffset,35);
  const csv=P.build(p,d,{date,pnpStyle:"jlc",pnpProvenance:true}).files.find(f=>f.kind==="pnp").content;
  assert.match(csv,/^"J1_2",.*,"origin","0.0000","0.0000",/m);
  const explicit=rows(model,{pnpCentroid:"origin",pnpRotationOverrides:[{match:"ref",pattern:"R_A1_2",offset:90}]});
  assert.ok(explicit.every(row=>!row.centroidShifted));
  assert.equal(explicit.find(row=>row.ref==="R_A1_2").rotationOffset,90);
}

// Layout and fabrication resolve exactly the same active cells, in row order.
{
  const {p,b,d}=withPanel({rows:1,cols:4});
  const other={...b,id:"secondary",name:"Other board"};
  b.name=other.id;
  p.documents.push(other);
  d.panel.board="unused";
  d.panel.cells={"0,0":{board:other.id},"0,1":{board:b.id},"0,2":{board:"OTHER BOARD"},"0,3":{skip:true,board:"missing"}};
  assert.deepEqual(P.sourceBoards(p,d),[other,b]);
  assert.deepEqual(P.prepare(p,d.name.toUpperCase()).layout.instances.map(i=>i.board),[other,b,other]);
  assert.match(P.orderNotes(p,d,{board:b.id}).text,/^Order notes: secondary/);
  d.panel.cells["0,3"].skip=false;
  assert.throws(()=>P.sourceBoards(p,d),/Cell 1,4.*missing/);
  assert.throws(()=>P.build(p,d),/Cell 1,4.*missing/);
  assert.ok(P.check(p,d).items.some(i=>i.level==="error"&&i.code==="board"));
  assert.equal(P.flatten(p,d,null,{canvas:true}).layout.instances.length,3);
  assert.throws(()=>P.step(p,d),/Cell 1,4.*missing/);
  delete d.panel.cells["0,3"].board;
  assert.throws(()=>P.build(p,d),/Panel board.*unused/);
  assert.match(P.report(p,d).blocked,/Panel board.*unused/);
  other.name=b.name;
  d.panel.cells["0,3"].skip=true;
  d.panel.cells["0,2"].board=b.name.toUpperCase();
  assert.throws(()=>P.build(p,d),/ambiguous/i);
  for(const cell of Object.values(d.panel.cells))cell.skip=true;
  assert.throws(()=>P.sourceBoards(p,d),/no boards/);
  assert.throws(()=>P.build(p,d),/no boards/);
}

// ---- rectangle-union profile ---------------------------------------------------------
{
  const t=P.trace([[0,0,10,10],[2,2,4,4]]);assert.equal(t.outer.length,1);assert.equal(t.holes.length,0);assert.equal(t.outer[0].length,4);
  const frame=P.trace([[0,0,10,2],[0,8,10,10],[0,0,2,10],[8,0,10,10]]);
  assert.equal(frame.outer.length,1);assert.equal(frame.holes.length,1);
  assert.deepEqual(frame.holes[0].map(q=>q.join()).sort(),["2,2","2,8","8,2","8,8"]);
}

// ---- 2 x 3 with mouse bites --------------------------------------------------------------
{
  const {p,b,d}=withPanel({rows:2,cols:3});
  const G=P.layout(p,d,null,{date});
  // 36 x 22 mm board, 2 mm gaps, 5 mm rails top and bottom (2 mm routing gap to the boards).
  assert.deepEqual([G.W,G.H],[112,60]);assert.equal(G.instances.length,6);
  assert.deepEqual(G.instances.map(i=>i.box[0]),[0,38,76,0,38,76]);assert.deepEqual(G.instances.map(i=>i.box[1]),[7,7,7,31,31,31]);
  // Tabs: 2 per edge toward rails (top row up, bottom row down) and between neighbours, each made once.
  assert.equal(G.tabs.length,6*2+4*2+3*2);
  assert.ok(G.tabs.every(t=>t.rect[2]-t.rect[0]===3||t.rect[3]-t.rect[1]===3));
  // Mouse bites: floor((3 - .6) / .95) + 1 = 3 holes per board edge of each tab.
  assert.equal(G.bites.length,3*(12+2*(8+6)));
  assert.equal(G.fiducials.length,3);assert.equal(G.tooling.length,4);assert.equal(G.vlines.length,0);
  assert.equal(G.profile.outer.length,1,"one panel");assert.ok(G.profile.holes.length>=10,"routed channels between the tabs");
  assert.match(G.texts[0].value,/^Sensor board  2026-11-18$/);
  const r=P.build(p,d,{date});
  for(const f of r.files.filter(f=>f.kind==="gerber")){const c=gerberCheck(f.content);assert.deepEqual(c.issues,[],f.name);}
  const one=F.build(p,b.id,{date});
  const count=(res,ext,re)=>(file(res,new RegExp("\\."+ext+"$")).content.match(re)||[]).length;
  assert.ok(count(r,"GTL",/D03\*/g)>=6*count(one,"GTL",/D03\*/g)+3,"copper repeated per instance plus fiducials");
  assert.match(file(r,/\.GTL$/).content,/%TA\.AperFunction,FiducialPad,Global\*%/);
  const npth=file(r,/-NonPlated\.TXT$/).content;
  assert.match(npth,/TF\.FileFunction,NonPlated,1,2,NPTH/);
  assert.equal(hits(npth),G.bites.length+G.tooling.length+6*(hits(file(one,/-NonPlated\.TXT$/)?.content||"")));
  assert.equal(hits(file(r,/-Plated\.TXT$/).content),6*hits(file(one,/-Plated\.TXT$/).content));
  const profile=file(r,/\.GM1$/).content;assert.match(profile,/Profile,NP/);
  assert.equal((profile.match(/D02\*/g)||[]).length,1+G.profile.holes.length,"outer contour and every routed channel");
  const pnp=text(file(r,/^Pick Place/).content);
  assert.deepEqual(pnp.match(/"R1_\d"/g)?.sort(), [1,2,3,4,5,6].map(k=>"\"R1_"+k+"\""));
  assert.ok(!r.files.some(f=>/\.GM2$/.test(f.name)),"no V-cut layer for tab routing");
  assert.match(file(r,/-Panel\.txt$/).content,/Array: 2 rows x 3 columns, 6 boards/);
  // Panel check: clean (the chamfered outline is routed, see H2 below).
  const c=P.check(p,d,{date});
  assert.equal(c.approximate,true);assert.deepEqual(c.items.filter(i=>i.level!=="info"),[],JSON.stringify(c.items));
  // Embedded array: a board edit shows in the panel without touching it.
  const before=JSON.stringify(d.panel),part=b.items.find(i=>i.kind==="part"&&i.ref==="R1");
  part.x+=1;
  const moved=P.analyse(p,d,{date}).parts.filter(x=>/^R1_/.test(x.item.ref)).map(x=>x.item.x);
  assert.deepEqual(moved.map(x=>x-part.x).map(v=>Math.round(v*1e4)/1e4),G.instances.map(i=>i.box[0]),"every instance follows the board");
  assert.equal(JSON.stringify(d.panel),before);
  // Flat preview document: every board item per instance, plus the panel's holes and fiducials.
  const flat=P.flatten(p,d).doc;
  assert.equal(flat.kind,"pcb");assert.equal(flat.items.filter(i=>/^P\d+:/.test(i.id)).length,6*b.items.length);
  assert.equal(flat.items.filter(i=>i.id.startsWith("panel:")&&i.kind==="pad"&&i.drill).length,G.bites.length+G.tooling.length);
  assert.ok(WaffleBoardShape.fresh(flat),"the panel profile is a current board shape");
  assert.equal(WaffleBoardShape.holes(flat).length,G.profile.holes.length);
  // Web too thin between holes is an error; tabs that do not fit are reported.
  d.panel.tabs={...d.panel.tabs,hole:.8,pitch:.9,width:3};
  assert.ok(P.check(p,d).items.some(i=>i.code==="bite-web"&&i.level==="error"));
  d.panel.tabs={...d.panel.tabs,width:12,perEdge:3};
  assert.ok(P.check(p,d).items.some(i=>i.code==="tab-fit"));
}

// ---- V-score, rotation, mixed boards ----------------------------------------------------
{
  const {p,b:b0,d}=withPanel({rows:2,cols:2,separation:"vscore"});rectangular(b0);
  const G=P.layout(p,d,null,{date});
  assert.deepEqual([G.W,G.H],[72,54]);assert.equal(G.tabs.length,0);assert.equal(G.bites.length,0);
  assert.deepEqual(G.vlines.map(l=>l.axis+l.at),["x36","y5","y27","y49"]);
  assert.equal(G.profile.outer[0].length,4);assert.equal(G.profile.holes.length,0);
  const r=P.build(p,d,{date}),v=file(r,/\.GM2$/);
  assert.ok(v,"V-cut layer (Mechanical 2 is free on this board)");assert.match(v.content,/%TF\.FileFunction,Vcut\*%/);assert.deepEqual(gerberCheck(v.content).issues,[]);
  assert.ok(r.warnings.some(w=>/V-score lines are on Mechanical 2/.test(w)));
  const c=P.check(p,d,{date});
  assert.ok(c.items.some(i=>i.code==="vscore-panel-size"&&i.level==="error"),"54 mm is below JLC's 70 mm V-score minimum");
  // Copper near a V-score line.
  const b=boardOf(p);b.items.push({id:"edge-track",kind:"track",layer:"Top",net:"GND",width:.25,points:[[35.7,5],[35.7,15]]});
  const cc=P.check(p,d,{date}).items.find(i=>i.code==="vscore-copper");
  assert.ok(cc&&/0\.175 mm from the V-score line at X 36/.test(cc.message),JSON.stringify(cc));
  // A bigger, rotated panel passes the size check.
  d.panel=P.normalize({...d.panel,rows:3,cols:4,rotation:90});
  const R=P.layout(p,d);assert.deepEqual([R.instances[0].box[2]-R.instances[0].box[0],R.instances[0].box[3]-R.instances[0].box[1]],[22,36]);
  assert.ok(!P.check(p,d).items.some(i=>i.code==="vscore-panel-size"));
}
// V-score and routed gaps in one panel: rows scored, columns routed with tabs (cuts).
{
  const off={enabled:false},{p,b,d}=withPanel({rows:2,cols:3,spacing:2,rails:{top:false,bottom:false,left:false,right:false,width:5},fiducials:off,tooling:off,text:off,cuts:{"y:0":"vscore"}});
  rectangular(b);
  assert.deepEqual(d.panel.cuts,{"y:0":"vscore"});
  const G=P.layout(p,d,null,{date});
  assert.deepEqual([G.W,G.H],[112,44]);assert.equal(G.mixed,true);
  assert.deepEqual(G.gaps.map(g=>g.key+"="+g.cut+":"+g.width),["x:0=mousebite:2","x:1=mousebite:2","y:0=vscore:0"]);
  for(let c=0;c<3;c++){const [top,bottom]=G.instances.filter(i=>i.col===c);assert.equal(bottom.box[1],top.box[3],"boards abut across the scored gap");}
  assert.deepEqual(G.vlines.map(l=>[l.axis,l.at,l.a,l.b]),[["y",22,[0,22],[112,22]]],"one V-cut, at the row gap, across the whole panel");
  assert.equal(G.tabs.length,8,"two tabs in each column gap of each row; none across the scored gap");
  assert.equal(G.bites.length,8*6);
  assert.ok(G.bites.every(h=>[36,38,74,76].some(x=>Math.abs(h.at[0]-x)<1e-6)),"mouse bites only on the column gaps");
  assert.equal(G.profile.outer.length,1,"the scored columns route as one panel");
  const ring=G.profile.outer[0],n=ring.length,cross=(a,b,c,e)=>{const o=(p,q,r)=>Math.sign((q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]));return o(a,b,c)*o(a,b,e)<0&&o(c,e,a)*o(c,e,b)<0;};
  assert.equal(new Set(ring.map(q=>q.join())).size,n,"no repeated vertex");
  for(let i=0;i<n;i++)for(let j=i+2;j<n;j++)if((j+1)%n!==i)assert.ok(!cross(ring[i],ring[(i+1)%n],ring[j],ring[(j+1)%n]),"profile edges "+i+" and "+j+" cross");
  assert.ok(!G.profile.holes.some(h=>h.some(q=>Math.abs(q[1]-22)<1e-6&&q[0]>0&&q[0]<36)),"no routed channel along the scored gap");
  const r=P.build(p,d,{date});
  for(const f of r.files.filter(f=>f.kind==="gerber"))assert.deepEqual(gerberCheck(f.content).issues,[],f.name);
  const vcut=r.files.find(f=>/%TF\.FileFunction,Vcut\*%/.test(f.content||""));assert.ok(vcut,"V-cut layer");
  const one=F.build(p,b.id,{date});
  assert.equal(hits(file(r,/-NonPlated\.TXT$/).content),G.bites.length+6*hits(file(one,/-NonPlated\.TXT$/)?.content||""));
  const desc=file(r,/-Panel\.txt$/).content;
  assert.match(desc,/Separation: V-score and tab routing with mouse bites \(8 tabs/);assert.match(desc,/V-score \(lines on Mechanical 2 \/ GM2\): between rows 1 and 2/);
  assert.match(desc,/Tab routing: between columns 1 and 2, between columns 2 and 3/);
  const notes=P.orderNotes(p,d,{date}).text;
  assert.match(notes,/V-score and tab routing with mouse bites/);assert.match(notes,/V-scored gaps: +between rows 1 and 2\r\n/);assert.match(notes,/Routed gaps: +between columns 1 and 2, between columns 2 and 3 \(tabs/);
  const c=P.check(p,d,{date});
  assert.ok(!c.items.some(i=>/vscore-shape|route-gap|no-tabs|pieces/.test(i.code)),JSON.stringify(c.items));
  assert.ok(c.items.some(i=>i.code==="vscore-panel-size"),"the scored panel is held to the V-score minimum size");
  // Validation: unknown or out-of-range gap keys and unknown separations are refused; normalize drops them.
  assert.throws(()=>P.validate({board:"b",rows:2,cols:3,cuts:{"z:1":"vscore"}}),/not a gap/);
  assert.throws(()=>P.validate({board:"b",rows:2,cols:3,cuts:{"x:2":"vscore"}}),/not a gap/);
  assert.throws(()=>P.validate({board:"b",cuts:{"y:0":"laser"}}),/mousebite or vscore/);
  assert.doesNotThrow(()=>P.validate({board:"b",cuts:{"y:0":"laser","q":"x"}},true),"a newer file's cuts are kept");
  assert.deepEqual(P.normalize({board:"b",rows:2,cols:3,cuts:{"z:1":"vscore","x:2":"vscore","rail:top":"vscore","x:1":"mousebite"}}).cuts,{"rail:top":"vscore","x:1":"mousebite"});
  assert.equal("cuts" in P.normalize({board:"b",cuts:{}}),false);
  // Overrides equal to the separation change nothing.
  const same=P.layout(p,{...d,panel:{...d.panel,cuts:{"x:0":"mousebite"},separation:"mousebite"}}),plainG=P.layout(p,{...d,panel:{...d.panel,cuts:undefined}});
  assert.equal(JSON.stringify({...same,params:null}),JSON.stringify({...plainG,params:null}));
  // The effective cut of a gap is cuts[key] ?? separation: every gap scored through cuts is the V-score panel, every
  // gap routed through cuts the mouse-bite panel, file for file.
  const gaps={"x:0":1,"x:1":1,"y:0":1,"y:1":1,"rail:top":1,"rail:bottom":1,"rail:left":1,"rail:right":1},rails4={top:true,bottom:true,left:true,right:true,width:5};
  const files=o=>{const p=WaffleParts.example();rectangular(boardOf(p));const pd=P.create(p,{board:boardOf(p).id,rows:3,cols:3,rails:rails4,...o});pd.id="pn";p.documents.push(pd);
    return Object.fromEntries(P.build(p,pd,{date}).files.map(f=>[f.name,text(f.content)]));};
  for(const [cut,other] of [["vscore","mousebite"],["mousebite","vscore"]]){
    const viaCuts=files({separation:other,cuts:Object.fromEntries(Object.keys(gaps).map(k=>[k,cut]))}),plainFiles=files({separation:cut});
    assert.deepEqual(Object.keys(viaCuts),Object.keys(plainFiles));
    for(const k of Object.keys(plainFiles))assert.equal(viaCuts[k],plainFiles[k],cut+" through cuts: "+k);
  }
  const scoredDesc=Object.entries(files({cuts:Object.fromEntries(Object.keys(gaps).map(k=>[k,"vscore"]))})).find(([k])=>/-Panel\.txt$/.test(k))[1];
  assert.match(scoredDesc,/Separation: V-score \(lines/);
  {
    const q=withPanel({rows:2,cols:2,rails:rails4,cuts:Object.fromEntries(["x:0","y:0","rail:top","rail:bottom","rail:left","rail:right"].map(k=>[k,"vscore"]))});rectangular(q.b);
    assert.equal(q.d.panel.spacing,0,"boards abut by default when every gap is scored");
    assert.match(P.orderNotes(q.p,q.d,{date}).text,/mm, V-score, 5 mm rails/);
  }
  // A scored gap beside a board that is not rectangular is refused (the sample board has chamfered corners).
  const q=withPanel({rows:2,cols:2,cuts:{"y:0":"vscore"}});
  const e=P.check(q.p,q.d).items.find(i=>i.code==="vscore-shape");
  assert.ok(e&&e.level==="error"&&/borders the V-score gap between rows 1 and 2/.test(e.message),JSON.stringify(e));
  // Headless setup merges cuts and refuses an unknown gap.
  const h=P.headless(p,{op:"setup",panel_id:d.id,params:{cuts:{"x:1":"vscore"}}});
  assert.deepEqual(h.gaps.map(g=>g.gap+"="+g.cut),["x:0=mousebite","x:1=vscore","y:0=vscore"]);
  assert.throws(()=>P.headless(p,{op:"setup",panel_id:d.id,params:{cuts:{"x:7":"vscore"}}}),/not a gap/);
}
{
  const {p,b,d}=withPanel({rows:1,cols:2,rails:{top:false,bottom:false,left:true,right:true,width:5}});
  const other=JSON.parse(JSON.stringify(b));other.id="b2";other.name="Small";other.outline=[[0,0],[20,0],[20,10],[0,10]];
  for(const i of other.items)i.id="b2-"+i.id;
  p.documents.push(other);d.panel.cells={"0,1":{board:"b2",rotation:180}};
  const G=P.layout(p,d);
  assert.deepEqual(G.instances.map(i=>i.board.name),["Sensor board","Small"]);assert.equal(G.instances[1].rotation,180);
  assert.equal(G.fiducials.length,3);assert.equal(G.texts.length,0,"the text is longer than this rail");
  const tall=P.layout(p,{...d,panel:{...d.panel,rows:4}}),[text]=tall.texts;
  assert.equal(text.angle,-90,"text runs along vertical rails");assert.match(text.value,/Sensor board \+ Small/);
  const ink=A.bounds(WafflePCBText.strokeText(text.value,text.at,text.angle,text.size).strokes.flat());
  assert.ok(ink[0]>0&&ink[2]<5&&ink[1]>9&&ink[3]<tall.H-9,"the text lies on the rail, clear of the fiducials: "+ink);
  const r=P.build(p,d,{date});for(const f of r.files.filter(f=>f.kind==="gerber"))assert.deepEqual(gerberCheck(f.content).issues,[],f.name);
  // Mechanical 15 is footprint artwork on both boards. Selecting its film includes both copies.
  assert.ok(r.model.optInMechanical.has("Mechanical 15"));
  assert.ok(!file(r,/\.GM15$/));
  const selected=P.build(p,d,{date,layers:{GM15:true}});
  assert.ok(file(selected,/\.GM15$/));
  assert.equal(selected.model.layers.get("Mechanical 15").length, r.model.layers.get("Mechanical 15").length);
  // A real board-level primitive on either constituent opts the whole layer in.
  other.items.push({id:"board-gm15",kind:"graphic",layer:"Mechanical 15",points:[[1,1],[3,1]],width:.1});
  const withBoardArt=P.build(p,d,{date});
  assert.ok(file(withBoardArt,/\.GM15$/));
  assert.equal(withBoardArt.model.layers.get("Mechanical 15").length,r.model.layers.get("Mechanical 15").length+1);
}

// ---- order notes -------------------------------------------------------------------------
{
  const {p,b,d}=withPanel({rows:2,cols:3});
  const n=P.orderNotes(p,b.id,{date,vendor:"JLCPCB"});
  const q=A.clone(p), foreign=q.documents.find(doc=>doc.id===b.id);
  foreign.name="Other project";
  assert.throws(()=>P.orderNotes(p,foreign),/document/);
  assert.throws(()=>P.orderNotes(p,q.documents.find(doc=>doc.id===d.id)),/document/);
  assert.match(P.orderNotes(q,foreign).text,/^Order notes: Other project/);
  assert.equal(P.orderNotes(p,b,{date,vendor:"JLCPCB"}).text,n.text);
  assert.equal(n.facts.layers,2);assert.deepEqual(n.facts.size,[36,22]);assert.equal(n.facts.minTrack,.32);
  assert.ok(n.facts.minSpace>0&&n.facts.minSpace<5);assert.equal(n.facts.minHole,.4);assert.equal(n.facts.castellated,0);assert.equal(n.facts.impedance,false);
  assert.match(n.text,/^Order notes: Sensor board \(JLCPCB\)/);assert.match(n.text,/Castellated holes: +no/);assert.match(n.text,/Impedance control: +no/);
  assert.match(n.text,/https:\/\/jlcpcb\.com\/help\/article\/pcb-panelization/);
  assert.match(P.orderNotes(p,d,{date}).text,/panel by customer, 2 x 3 \(6 boards\), 112 x 60 mm/);
  // A plated hole on the edge reads as castellated; an impedance profile on a rule turns on impedance control.
  b.items.push({id:"cast",kind:"pad",x:36,y:11,w:1.2,h:1.2,drill:.6,shape:"round",layer:"Multi",number:"1",net:"GND"});
  assert.equal(P.orderNotes(p,b.id).facts.castellated,1);
}

// ---- output jobs with a panel, STEP --------------------------------------------------------
{
  const {p,d}=withPanel({rows:2,cols:3});
  const out=J.run(p,"JLCPCB order",{date,panel:d.id}),names=out.files.map(f=>f.name);
  assert.equal(out.report.panel,"Sensor board panel");
  const notes=text(out.files.find(f=>/Order-Notes/.test(f.name)).data);assert.match(notes,/panel by customer/);
  const cpl=text(out.files.find(f=>/CPL-/.test(f.name)).data);assert.ok(cpl.includes("\"R1_6\""),cpl);
  assert.ok(names.some(n=>/Gerber\.zip$/.test(n)));
  assert.equal(J.resolve(p,"PCBWay").name,"PCBWay order","the old preset name still resolves");
  const s=P.step(p,d,{format:"step",timestamp:"2026-11-18T12:00:00"});
  assert.equal(s.name,"Sensor board panel.step");assert.match(text(s.data),/^ISO-10303-21;/);
}
// Panel BOM designators must match the instance names in pick and place.
{
  const p = A.project("Padded panel references", []);
  const b = boardOf(p);
  rectangular(b);
  p.library.push({id: "r", name: "R", footprint: {name: "R0603", shapes: [], pads: [
    {number: "1", x: -.8, y: 0, w: .8, h: .9, shape: "rect"},
    {number: "2", x: .8, y: 0, w: .8, h: .9, shape: "rect"}
  ]}});
  const refs = ["R01", "R02", "R03", "R04"];
  refs.forEach((ref, i) => b.items.push({id: ref, kind: "part", def: "r", ref, value: "10k",
    x: 5 + i * 5, y: 10, angle: 0, pinNets: {}}));
  const d = P.create(p, {board: b.id, rows: 1, cols: 2});
  p.documents.push(d);
  const out = J.run(p, {name: "Order", panel: d.id, outputs: [
    {kind: "bom", options: {style: "default", format: "csv", source: "pcb"}},
    {kind: "pnp", options: {style: "altium"}}
  ]}, {date});
  const expected = refs.flatMap(ref => [ref + "_1", ref + "_2"]);
  const cpl = text(file(out, /Pick Place/).data);
  const placements = [...cpl.matchAll(/^"(R0[0-9]+_[0-9]+)",/gm)].map(m => m[1]).sort();
  assert.deepEqual(placements, expected);
  const bom = text(file(out, /BOM/).data);
  assert.ok(bom.includes('"' + expected.join(", ") + '"'),
    "the panel BOM preserves the exact pick-and-place designators");
}

// ---- review regressions ----------------------------------
// H1: V-score lines never cut a board; misaligned boards are refused.
{
  const {p,b,d}=withPanel({rows:2,cols:2,separation:"vscore",cells:{"0,0":{rotation:90}}});rectangular(b);
  const G=P.layout(p,d);
  for(const l of G.vlines)for(const i of G.instances){const k=l.axis==="x"?0:1;assert.ok(!(i.box[k]<l.at-1e-6&&i.box[k+2]>l.at+1e-6),"line "+l.axis+l.at+" crosses board "+i.index);}
  assert.ok(P.check(p,d).items.some(i=>i.code==="vscore-misaligned"&&i.level==="error"));
  assert.throws(()=>P.build(p,d,{date}),/cannot be fabricated.*V-score line/);
}
// The routed outline is the rails, tabs and boards, whatever edges lie on each other: outlines with a cut-out on a grid of
// places put tabs flush with a step of either board. Points are asked, not the code that joins the edges.
{
  const cuts=(w,h,x,cw,ch)=>[[[0,0],[w-cw,0],[w-cw,ch],[w,ch],[w,h],[0,h]],[[0,0],[x,0],[x,ch],[x+cw,ch],[x+cw,0],[w,0],[w,h],[0,h]],[[0,0],[x,0],[x+ch/2,ch],[x+cw+ch,ch],[x+cw+ch,0],[w,0],[w,h],[0,h]],
    [[cw,0],[w-cw,0],[w-cw,ch],[w,ch],[w,h-ch],[w-cw,h-ch],[w-cw,h],[cw,h],[cw,h-ch],[0,h-ch],[0,ch],[cw,ch]]];
  for(const [w,h] of [[100,60],[60,60],[41,37]])for(const cw of [5,8,10])for(const ch of [5,10,12])for(const x of [7,15])cuts(w,h,x,cw,ch).forEach((outline,shape)=>{
    const {p,b,d}=withPanel({rows:2,cols:2,spacing:2,mill:{radius:0},alternate:x===7?"none":"both",rails:{top:x===7,bottom:true,left:false,right:false,width:5}});
    b.outline=outline;delete b.boardShape;b.items=[];
    const G=P.layout(p,d),{outer,holes}=G.profile,name=[w,h,cw,ch,x,shape].join(),inside=WaffleGeometry.inRing;
    assert.deepEqual(G.errors,[],name);
    for(let i=0;i<41;i++)for(let j=0;j<41;j++){
      const q=[(i+.37)*G.W/41,(j+.41)*G.H/41],made=[...G.rails,...G.tabs].some(({rect:r})=>q[0]>r[0]&&q[0]<r[2]&&q[1]>r[1]&&q[1]<r[3])||G.instances.some(k=>inside(q,k.poly));
      assert.equal(outer.some(l=>inside(q,l))&&!holes.some(l=>inside(q,l)),made,name+" at "+q);
    }
  });
}

// One V-scored board without rails has nothing to score, and is made.
{
  const off={top:false,bottom:false,left:false,right:false,width:5},{p,b,d}=withPanel({rows:1,cols:1,separation:"vscore",rails:off});rectangular(b);
  assert.match(file(P.build(p,d,{date}),/-Panel\.txt$/).content,/Separation: V-score \(no lines\)/);
}

// H2: the real outline is routed (chamfers reach GM1) and tabs land on it; V-score refuses it.
{
  const {p,d}=withPanel({rows:1,cols:1});
  const r=P.build(p,d,{date}),G=r.model.panel,gm1=vertices(file(r,/\.GM1$/).content);
  const i=G.instances[0],x0=i.box[0],yTop=G.H-i.box[1];
  assert.ok(gm1.some(([x,y])=>Math.abs(x-(x0+1.5))<1e-6&&Math.abs(y-yTop)<1e-6),"chamfer start on the top edge");
  assert.ok(gm1.some(([x,y])=>Math.abs(x-x0)<1e-6&&Math.abs(y-(yTop-1.5))<1e-6),"chamfer end on the left edge");
  assert.ok(!gm1.some(([x,y])=>Math.abs(x-x0)<1e-6&&Math.abs(y-yTop)<1e-6),"no square corner");
  assert.deepEqual(gerberCheck(file(r,/\.GM1$/).content).issues,[]);
  // A board with a notch on its left edge: the tab and its mouse bites reach into the notch.
  const {p:q,b:nb,d:nd}=withPanel({rows:1,cols:1,rails:{left:true,right:false,top:false,bottom:false,width:5},tabs:{perEdge:1,width:3}});
  nb.outline=[[0,0],[36,0],[36,22],[0,22],[0,13],[2,13],[2,9],[0,9]];delete nb.boardShape;
  const N=P.layout(q,nd),tab=N.tabs.find(t=>t.side==="left"),bx=N.instances[0].box[0];
  assert.ok(tab.rect[2]>=bx+2,"tab reaches the notch bottom");
  assert.ok(N.bites.filter(h=>h.at[0]>bx+1).length>=3,"bites sit on the real edge in the notch");
  const sq=withPanel({rows:1,cols:2,separation:"vscore"});
  assert.ok(P.check(sq.p,sq.d).items.some(i=>i.code==="vscore-shape"&&i.level==="error"));
  assert.throws(()=>P.build(sq.p,sq.d,{date}),/not rectangular/);
}
// H3: rigid-flex boards are refused in the check, the build and an output job.
{
  const St=WaffleStackup,p=A.project("Flex"),doc=A.sheet("pcb","Flex");doc.outline=[[0,0],[60,0],[60,20],[0,20]];
  const st=St.preset(4);delete st.derived;const cu=st.layers.filter(St.isCopper);
  st.substacks=[{id:"flex",name:"Flex",flex:true,layers:St.flexLayers(["Top","Bottom"],cu)}];doc.stackup=JSON.parse(JSON.stringify(st));
  St.splitRegion(doc,{a:[20,-1],b:[20,21]});const fr=WaffleRigidFlex.regions(doc).find(g=>WaffleRigidFlex.geometry.inside([40,10],g.points));St.assignStack(doc,fr.id,"flex");
  doc.items.push({id:"t1",kind:"track",layer:"Top",net:"A",width:.2,points:[[5,5],[50,5]]});p.documents.push(doc);
  const d=P.create(p,{board:doc.id});p.documents.push(d);
  assert.ok(P.check(p,d).items.some(i=>i.code==="rigid-flex"&&i.level==="error"));
  assert.throws(()=>P.build(p,d,{date}),/rigid-flex/);
  const job=J.run(p,{name:"Flex panel",folder:"",panel:d.id,outputs:[{kind:"gerber"}]},{date}).report;
  assert.equal(job.ok,false);assert.match(job.outputs[0].message,/rigid-flex/);
}
// H4: a panel order's BOM lists the same designators as its CPL.
{
  const {p,d}=withPanel({rows:2,cols:2});
  const out=J.run(p,"JLCPCB order",{date,panel:d.id});
  const bom=text(out.files.find(f=>/BOM-/.test(f.name)).data),cpl=text(out.files.find(f=>/CPL-/.test(f.name)).data);
  const cplRefs=new Set(cpl.split("\r\n").slice(1).filter(Boolean).map(l=>l.split(",")[0].replace(/"/g,"")));
  const bomRefs=new Set();for(const line of bom.split("\r\n").slice(1).filter(Boolean)){const m=/^[^,]*,"?([^"]*)"?,/.exec(line);for(const r of m[1].split(/\s*,\s*/))bomRefs.add(r);}
  assert.deepEqual([...bomRefs].sort(),[...cplRefs].sort(),"BOM and CPL designators agree");
  assert.ok(bomRefs.has("C1_4"));
}
// Slots follow the same placement as the round drill hits on each board.
{
  const {p,b,d}=withPanel({rows:1,cols:2,alternate:"cols"});
  b.items.push({id:"slot",kind:"pad",number:"12",x:10,y:8,layer:"Multi",w:3,h:2,shape:"rect",drill:1,slotLength:2,slotAngle:15,plated:true});
  const source=F.analyse(p,b.id).drills.find(h=>h.endpoints), panel=P.build(p,d,{date,origin:"absolute"});
  const nc=file(panel,/-Plated\.TXT$/).content, slots=[];
  for(const match of nc.matchAll(/^X([-\d.]+)Y([-\d.]+)G85X([-\d.]+)Y([-\d.]+)/gm))
    slots.push([[+match[1],-match[2]],[+match[3],-match[4]]]);
  assert.equal(slots.length,2);
  for(const inst of panel.model.panel.instances){
    const expected=source.endpoints.map(inst.T);
    assert.ok(slots.some(line=>line.every(([x,y],i)=>Math.hypot(x-expected[i][0],y-expected[i][1])<.0001)),
      "each slot's two NC endpoints follow the instance translation and rotation");
  }
}
// H5: V-cut takes a free mechanical layer, so a board's own Mechanical 2 keeps its file; names stay unique.
{
  const {p,b,d}=withPanel({rows:3,cols:3,separation:"vscore"});rectangular(b);
  b.items.push({id:"m2",kind:"graphic",layer:"Mechanical 2",points:[[1,1],[10,1]],width:.1});
  const r=P.build(p,d,{date}),names=r.files.map(f=>f.name);
  assert.equal(new Set(names).size,names.length,"unique names");
  const vcut=r.files.find(f=>/%TF\.FileFunction,Vcut\*%/.test(f.content||""));
  assert.ok(vcut&&!/\.GM2$/.test(vcut.name),vcut?.name);
  assert.ok(r.warnings.some(w=>/V-score lines are on Mechanical \d+ \(GM\d+/.test(w)));
  // The description, the drawing, the notes and the canvas name the layer the lines are really on.
  const ext=vcut.name.match(/GM\d+$/)[0],where=text=>[...text.matchAll(/GM\d+/g)].map(m=>m[0]);
  for(const re of [/-Panel\.txt$/,/-Panel-Drawing\.svg$/])assert.deepEqual([...new Set(where(file(r,re).content))],[ext],re.source);
  assert.equal(P.layout(p,d).vcut.ext,ext);
  assert.ok(P.flatten(p,d).doc.items.some(i=>i.layer==="Mechanical "+ext.slice(2)));
}
// M1: a board with another copper stack is an error and the panel is not built.
{
  const {p,b,d}=withPanel({rows:1,cols:2});
  const other=JSON.parse(JSON.stringify(b));other.id="b4";other.name="Four";for(const i of other.items)i.id="b4-"+i.id;
  other.items.push({id:"in1",kind:"track",layer:"Inner 1",points:[[2,2],[10,2]],width:.2,net:"X"});p.documents.push(other);
  d.panel.cells={"0,1":{board:"b4"}};
  assert.ok(P.check(p,d).items.some(i=>i.code==="stack-mismatch"&&i.level==="error"));
  assert.throws(()=>P.build(p,d,{date}),/same copper stack/);
}
// M2: order-notes min space uses the real pad corners.
{
  const p=A.project("Space"),doc=A.sheet("pcb","Space");doc.outline=[[0,0],[20,0],[20,20],[0,20]];
  doc.items.push({id:"p1",kind:"pad",x:5,y:5,w:1,h:1,shape:"rect",layer:"Top",net:"A",number:"1"},{id:"p2",kind:"pad",x:6.15,y:6.15,w:1,h:1,shape:"rect",layer:"Top",net:"B",number:"1"},
    {id:"t1",kind:"track",layer:"Top",net:"C",width:.2,points:[[1,15],[19,15]]},{id:"t2",kind:"track",layer:"Top",net:"D",width:.2,points:[[1,15.5],[19,15.5]]});
  p.documents.push(doc);
  assert.equal(P.orderNotes(p,doc.id).facts.minSpace,.2121);
}
// Min space and the touching pairs of random tracks, against every pair measured by its own (a pair may share many grid cells).
{
  let seed=7;const rnd=()=>(seed=(seed*48271)%2147483647)/2147483647;
  const segment=(a,b,c,d)=>{const point=(p,q,r)=>{const u=[r[0]-q[0],r[1]-q[1]],t=Math.max(0,Math.min(1,((p[0]-q[0])*u[0]+(p[1]-q[1])*u[1])/(u[0]**2+u[1]**2)));return Math.hypot(p[0]-q[0]-t*u[0],p[1]-q[1]-t*u[1]);};
    const side=(p,q,r)=>Math.sign((q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]));
    return side(a,b,c)!==side(a,b,d)&&side(c,d,a)!==side(c,d,b)?0:Math.min(point(a,c,d),point(b,c,d),point(c,a,b),point(d,a,b));};
  for(let n=0;n<25;n++){
    const p=A.project("Random"),doc=A.sheet("pcb","Random");doc.outline=[[0,0],[20,0],[20,20],[0,20]];p.documents.push(doc);
    for(let i=0;i<14;i++){const x=1+rnd()*18,y=1+rnd()*18,l=rnd()*(i%3?3:12),t=rnd()*2*Math.PI;doc.items.push({id:"t"+i,kind:"track",layer:i%4?"Top":"Bottom",net:"N"+i%5,width:.1+rnd()*.4,points:[[x,y],[x+l*Math.cos(t),y+l*Math.sin(t)]]});}
    let min=Infinity,touching=0;const T=doc.items;
    for(let i=0;i<T.length;i++)for(let j=i+1;j<T.length;j++)if(T[i].layer===T[j].layer&&T[i].net!==T[j].net){const d=segment(...T[i].points,...T[j].points)-(T[i].width+T[j].width)/2;if(d<=1e-6)touching++;else min=Math.min(min,d);}
    const f=P.orderNotes(p,doc.id).facts;assert.equal(f.touching,touching);if(min<1)assert.ok(Math.abs(f.minSpace-min)<=1.01e-4,f.minSpace+" "+min);
  }
}
// M4: a panel that falls apart is an error and is not built.
{
  const {p,d}=withPanel({rows:1,cols:2,rails:{top:false,bottom:false,left:false,right:false,width:5},tabs:{perEdge:0}});
  assert.ok(P.check(p,d).items.some(i=>i.code==="pieces"&&i.level==="error"));
  assert.throws(()=>P.build(p,d,{date}),/falls apart/);
}
// M5: a mechanical layer only the second board uses is kept.
{
  const {p,b,d}=withPanel({rows:1,cols:2});
  const other=JSON.parse(JSON.stringify(b));other.id="b5";other.name="Second";for(const i of other.items)i.id="b5-"+i.id;
  other.items.push({id:"m5",kind:"graphic",layer:"Mechanical 5",points:[[1,1],[10,1]],width:.1});p.documents.push(other);
  d.panel.cells={"0,1":{board:"b5"}};
  const m=P.analyse(p,d,{date});assert.equal(m.layers.get("Mechanical 5")?.length,1);
}
// ---- panel check cost: one layout and one analysis per board, copper read through the spatial grid ----
{
  const real=globalThis.WaffleFabOutputs;let analysed=0;
  globalThis.WaffleFabOutputs={...real,analyse:(...a)=>(analysed++,real.analyse(...a))};
  const near=A.nearSegment,segment=WaffleGeometry.segmentDistance;
  try{
    // Mouse bites: every bite against all the copper of the flattened panel was 2,162,472 nearSegment calls here.
    const {p,b,d}=withPanel({rows:4,cols:4,separation:"mousebite",spacing:2});rectangular(b);
    // The second track's capsule is 0.375 mm from the bites beside it, nearer than the clearance plus the hole radius;
    // the third's centreline is 1 mm from the bites on the board's left edge, its capsule 0.4 mm
    // (main's all-pairs search gives the same message).
    b.items.push({id:"edge-track",kind:"track",layer:"Top",net:"GND",width:.25,points:[[35.7,5],[35.7,15]]},{id:"near-track",kind:"track",layer:"Bottom",net:"GND",width:.25,points:[[35.5,1],[35.5,21]]},
      {id:"wide-track",kind:"track",layer:"Bottom",net:"GND",width:1.2,points:[[1,1],[1,21]]});
    const G=P.layout(p,d),bites=new Set(G.bites.map(x=>x.at.join(",")));let calls=0;
    A.nearSegment=(...a)=>{if(bites.has(a[0].join(",")))calls++;return near(...a);};
    const c=(analysed=0,P.check(p,d,{date}));
    analysed=0;calls=0;const again=P.check(p,d,{date});
    assert.deepEqual(again,c);
    const bc=c.items.find(i=>i.code==="bite-copper");
    assert.deepEqual([bc?.message.split(". ")[0],bc?.at],["144 mouse-bite holes are closer than 0.2 mm to copper (closest 0 mm)",[36,13.3833]]);
    assert.equal(analysed,1,"the one board is analysed once");
    assert.ok(G.bites.length>300&&calls<=2*G.bites.length,calls+" nearSegment calls for "+G.bites.length+" bites");
    A.nearSegment=near;
    // V-score: every line against all the copper was 24,282 segmentDistance calls here.
    const v=withPanel({rows:3,cols:3,separation:"vscore"});rectangular(v.b);
    v.b.items.push({id:"edge-track",kind:"track",layer:"Top",net:"GND",width:.25,points:[[35.7,5],[35.7,15]]},{id:"wide-track",kind:"track",layer:"Bottom",net:"GND",width:1.4,points:[[5,21],[30,21]]});
    let dist=0;WaffleGeometry.segmentDistance=(...a)=>(dist++,segment(...a));
    analysed=0;const vc=P.check(v.p,v.d,{date});
    assert.equal(analysed,1);
    assert.deepEqual(vc.items.filter(i=>i.code==="vscore-copper").map(i=>i.message.match(/^Copper ([\d.]+) mm .* at ([XY] [\d.]+)/).slice(1).join(" ")+" at "+i.at),
      ["0.175 X 36 at 36,10","0.175 X 72 at 72,10","0.3 Y 49 at 5,27","0.3 Y 27 at 5,49","0.3 Y 5 at 5,71"]);
    assert.ok(dist<=50,dist+" segmentDistance calls for "+vc.vlines+" V-score lines");
  }finally{globalThis.WaffleFabOutputs=real;A.nearSegment=near;WaffleGeometry.segmentDistance=segment;}
}
// ---- the copper grid holds each track by its capsule, not its centreline ----
{
  // One 1.2 mm track beside a single bite, left of it, above the top bite of a run and below the bottom one:
  // the centreline is outside the bite's query box, the copper edge inside it.
  for (const [name, by, pts] of [["left", 7.333333, [[35.35, 7.283333], [35.35, 7.383333]]], ["above", 8.283333, [[35.9, 8.933333], [36, 8.933333]]],
    ["below", 6.383333, [[35.9, 5.733333], [36, 5.733333]]]]) {
    const {p, b, d} = withPanel({rows: 1, cols: 2, separation: "mousebite", spacing: 2}); rectangular(b);
    const G = P.layout(p, d), bite = G.bites.find(x => x.at[0] === 36 && Math.abs(x.at[1] - G.instances[0].box[1] - by) < 1e-6);
    assert.ok(bite, name + ": the bite");
    b.items.push({id: "t", kind: "track", layer: "Top", net: "GND", width: 1.2, points: pts});
    const found = P.check(p, d, {date}).items.find(i => i.code === "bite-copper");
    assert.deepEqual(found?.at, bite.at.map(v => Math.round(v * 1e4) / 1e4), name + ": the track's edge is nearer the bite than the clearance");
  }
  // 2e-6 mm either side of the clearance: a 1.2 mm track parallel to the cut, beside a bite and beside a V-score line.
  for (const [sep, code, gap] of [["mousebite", "bite-copper", r => r.edgeClearance + .3], ["vscore", "vscore-copper", r => r.vScoreClearance]]) {
    for (const off of [-2e-6, 2e-6]) {
      const {p, b, d} = withPanel({rows: 1, cols: 2, separation: sep, spacing: sep === "vscore" ? 0 : 2}); rectangular(b);
      const x = 36 - .6 - gap(P.profileFor(p, d).rules) - off, y = sep === "vscore" ? 11 : P.layout(p, d).bites[0].at[1] - 7;
      b.items.push({id: "t", kind: "track", layer: "Top", net: "GND", width: 1.2, points: [[x, y - .05], [x, y + .05]]});
      const found = P.check(p, d, {date}).items.filter(i => i.code === code);
      assert.equal(found.length, off < 0 ? 1 : 0, sep + ": copper " + off + " mm from the clearance");
    }
  }
}
// ---- the outline of a board, its tabs and what stands on the rails ----
// A plain board for one test: a closed outline and the items given.
function plain(outline,items=[],options={},prepare){
  const p=A.project("Plain"),b=A.sheet("pcb","Plain");p.documents=[b];b.outline=outline;b.items.push(...items);prepare?.(b);
  const d=P.create(p,{board:b.id,...options});p.documents.push(d);return {p,b,d};
}
const boxOf=(w,h)=>[[0,0],[w,0],[w,h],[0,h]];
const errorsOf=G=>G.errors.map(e=>e.code);
{
  // V-score: corners come out square, which is said; a notch as small as the corners is refused.
  const arcs=(w,h,r)=>[[r,r,180],[w-r,r,270],[w-r,h-r,0],[r,h-r,90]].flatMap(([x,y,a])=>Array.from({length:9},(_,i)=>{const t=(a+i*90/8)*Math.PI/180;return [x+r*Math.cos(t),y+r*Math.sin(t)];}));
  const score={rows:1,cols:2,separation:"vscore"},of=outline=>{const {p,d}=plain(outline,[],score);return P.layout(p,d);};
  const round=of(arcs(100,100,1.05));
  assert.deepEqual(errorsOf(round),[]);assert.ok(round.warnings.some(w=>/corners come out square/.test(w)),round.warnings.join());
  assert.ok(!of(boxOf(100,100)).warnings.some(w=>/corners/.test(w)));
  assert.deepEqual(errorsOf(of([[0,0],[100,0],[100,40],[99,40],[99,40.9],[100,40.9],[100,100],[0,100]])),["vscore-shape"],"a notch is not a corner");
}
{
  // A tab over a step in the outline would fill the recess beside it, welded along a side without holes.
  const step=[[0,0],[20,0],[20,8],[40,8],[40,30],[0,30]],{p,d}=plain(step,[],{rows:1,cols:1,tabs:{perEdge:1,width:3}});
  const G=P.layout(p,d),x0=G.instances[0].box[0],top=G.tabs.find(t=>t.side==="top");
  assert.ok(top.rect[2]<=x0+20+1e-6||top.rect[0]>=x0+20-1e-6,"the tab moves off the step: "+top.rect);
  assert.ok(top.rect[2]-top.rect[0]>2.99);
  // A tab between two boards holds to both: the step may be on the second. Without a straight stretch there is no tab.
  const pair=plain([[0,0],[40,0],[40,30],[0,30],[0,15],[8,15],[8,0]],[],{rows:1,cols:2,tabs:{perEdge:1,width:3}}),G2=P.layout(pair.p,pair.d);
  const between=G2.tabs.find(t=>t.side==="right"&&t.to===2),y0=G2.instances[1].box[1];
  assert.ok(between.rect[3]<=y0+15+1e-6||between.rect[1]>=y0+15-1e-6,"the tab clears the step of the board on its right: "+between.rect);
  const teeth=Array.from({length:20},(_,i)=>[[2*i,3],[2*i,0],[2*i+1,0],[2*i+1,3]]).flat(),comb=plain([...teeth,[40,3],[40,30],[0,30]],[],{rows:1,cols:1,tabs:{perEdge:1,width:3}}),G3=P.layout(comb.p,comb.d);
  assert.deepEqual(G3.tabs.map(t=>t.side).filter(s=>s==="top"),[]);assert.deepEqual(G3.skipped.map(s=>s.side),["top"]);assert.match(G3.skipped[0].reason,/no straight stretch is free/);
  d.panel.tabs={...d.panel.tabs,manual:{[top.key]:[.5]}};
  const hand=P.layout(p,d);
  assert.ok(hand.tabs.some(t=>t.key===top.key&&Math.abs(t.frac-.5)<1e-9),"a tab set by hand stays");
  assert.ok(hand.warnings.length>G.warnings.length,"and is warned about");
}
{
  // No room for the router beside a side rail.
  const {p,d}=plain(boxOf(40,20),[],{rows:2,cols:1,spacing:0,spacingY:2,rails:{left:true,right:true,top:false,bottom:false,width:5}});
  assert.ok(errorsOf(P.layout(p,d)).includes("route-gap-zero"));
  assert.match(P.layout(p,d).errors.find(e=>e.code==="route-gap-zero").message,/and the rails/);
  d.panel.spacing=2;assert.ok(!errorsOf(P.layout(p,d)).includes("route-gap-zero"));
}
{
  // Tooling holes that would be off the panel stop the build.
  const {p,d}=plain(boxOf(10,10),[],{rows:1,cols:1,tooling:{enabled:true,diameter:2,inset:15}});
  assert.ok(errorsOf(P.layout(p,d)).includes("rail-features"));assert.throws(()=>P.build(p,d,{date}));
  // Across the rail: a hole leaves material on both sides, and the mask opening of a fiducial, not its copper, lies on it.
  const rail=(w,panel)=>{const {p,d}=plain(boxOf(w,30),[],{rows:1,cols:1,...panel});return P.layout(p,d);};
  const holes=diameter=>rail(60,{tooling:{enabled:true,diameter,inset:6},fiducials:{enabled:false}}),marks=opening=>rail(60,{tooling:{enabled:false},fiducials:{enabled:true,diameter:1,opening}});
  assert.equal(holes(4.4).params.rails.width,5);
  assert.deepEqual([holes(4.4),holes(4.6),holes(5),marks(5),marks(6)].map(errorsOf),[[],["rail-features"],["rail-features"],[],["rail-features"]]);
  // Along the rail: fiducials on the tooling holes are an error, a third one without room is left out and said.
  const short=rail(12);
  assert.deepEqual(errorsOf(short),["rail-features"]);assert.match(short.errors[0].message,/^The fiducials do not fit/);assert.equal(short.tooling.length,4);assert.equal(short.fiducials.length,0);
  const one=w=>rail(w,{rails:{top:true,bottom:false,left:false,right:false,width:5}}),said=G=>G.warnings.some(w=>/third fiducial/.test(w));
  assert.deepEqual([one(24),one(60)].map(G=>[errorsOf(G),G.fiducials.length,said(G)]),[[[],2,true],[[],3,false]]);
}
{
  // Arcs of the outline are arcs in the panel's profile, and an island in a cutout has a contour of its own.
  const S=WaffleBoardShape,ring=q=>q.map((a,i)=>S.line(a,q[(i+1)%q.length]));
  const contour=[S.line([0,0],[40,0]),S.line([40,0],[40,20]),{kind:"arc",c:[30,20],r:10,start:0,end:270,ccw:false,a:[40,20],b:[30,30]},S.line([30,30],[0,30]),S.line([0,30],[0,0])];
  const cutin=ring([[10,6],[25,6],[25,18],[10,18],[10,6],[14,9],[14,14],[20,14],[20,9],[14,9]]);
  const {p,b,d}=plain(S.flattenContour(contour),[],{rows:1,cols:2,tabs:{perEdge:1}},b=>{
    b.boardShape={version:1,contour,cutouts:[cutin],cutoutRegions:{0:{version:1,contour:ring([[10,6],[25,6],[25,18],[10,18]]),cutouts:[ring([[14,9],[20,9],[20,14],[14,14]])],sig:S.signature(S.flattenContour(cutin))}},sig:S.signature(b.outline)};
  });
  assert.ok(S.fresh(b));
  const arcs=t=>t.split("\n").filter(l=>/I-?\d+J-?\d+D01/.test(l)).length,contours=t=>t.split("\n").filter(l=>/D02\*/.test(l)).length;
  const board=file(F.build(p,b.id,{date}),/\.GM1$/).content,gm1=file(P.build(p,d,{date}),/\.GM1$/).content;
  assert.deepEqual([arcs(board),contours(board)],[1,3]);
  assert.equal(arcs(gm1),2,"the arc of each board is an arc of the panel");
  const traced=P.layout(p,d).profile;assert.equal(contours(gm1),traced.outer.length+traced.holes.length+4,"each void and each island is a contour of its own");
  assert.deepEqual(gerberCheck(gm1).issues,[]);
  assert.ok(WaffleIPC2581.build(p,b.id,{date}).warnings.some(w=>/Islands in cutouts are/.test(w)));
}
// ---- the names and layers of a panel in the other formats ----
{
  const X=WaffleIPC2581,{p,b,d}=withPanel({rows:1,cols:2,separation:"vscore"});rectangular(b);
  // A part really called R1_1 must not take the pads of R1 on the first board.
  const r1=b.items.find(i=>i.ref==="R1");b.items.push({...JSON.parse(JSON.stringify(r1)),id:"twin",ref:"R1_1",y:r1.y+4});
  const single=X.build(p,b.id,{date}),model=P.analyse(p,d,{date}),r=X.build(p,d.id,{date,model}),c=X.check(r.content);
  assert.deepEqual(c.errors,[]);
  const named=(xml,el)=>new Set([...xml.matchAll(new RegExp("<"+el+" name=\"([^\"]*)\"","g"))].map(m=>m[1]));
  const own=named(single.content,"LogicalNet"),nets=named(r.content,"LogicalNet");
  assert.ok(own.size>2);assert.deepEqual([...nets].sort(),[1,2].flatMap(k=>[...own].map(n=>"B"+k+"_"+n)).sort(),"the nets of the boards are apart");
  assert.deepEqual([...named(r.content,"PhyNet")].filter(n=>!/^B[12]_/.test(n)),[]);
  const pins=t=>[...t.matchAll(/<Pad>.*?<\/Pad>/g)].map(m=>/<PinRef[^>]*componentRef="([^"]*)"/.exec(m[0])?.[1]).filter(Boolean);
  assert.ok(pins(single.content).length>0);assert.equal(pins(r.content).length,2*pins(single.content).length,"each pad names its pin");
  const count=ref=>pins(r.content).filter(x=>x===ref).length;
  assert.equal(count("R1_1"),count("R1_2"));assert.equal(count("R1_1_1"),count("R1_1"));
  // A width rule for one net of the board holds for that net of each board.
  const net=[...own].find(n=>b.items.some(i=>i.kind==="track"&&i.net===n)),top=b.items.find(i=>i.kind==="track"&&i.net===net).layer;
  b.stackup={...WaffleStackup.preset(2),impedanceProfiles:[{id:"se50",name:"SE 50",type:"single",target:50,tolerance:10,layers:{[top]:{enabled:true}}}]};
  const rules=WaffleRules.create();rules.list.unshift({...rules.list.find(x=>x.type==="width"),id:"one",name:"One net",priority:1,scope:WaffleDesignQueryRecord.selector("net",net),impedanceProfile:"se50"});WaffleRules.store(b,p,rules);
  const controlled=xml=>[...xml.matchAll(/<Set net="([^"]*)"[^>]*><SpecRef id="IMPEDANCE_/g)].map(m=>m[1]).sort();
  assert.deepEqual([...new Set(controlled(X.build(p,b.id,{date,impedance:true}).content))],[net]);
  assert.deepEqual([...new Set(controlled(X.build(p,d.id,{date,impedance:true,model:P.analyse(p,d,{date})}).content))],["B1_"+net,"B2_"+net]);
  // V-score lines are a layer of the file, and every format's note names its own.
  assert.match(r.content,/<Layer name="V_CUT"[^>]*layerFunction="V_CUT"/);assert.match(r.content,/<LayerFeature layerRef="V_CUT">/);
  assert.ok(r.warnings.some(w=>/V_CUT in IPC-2581/.test(w)));
  assert.match(P.step(p,d).notes.join(),/before it is scored/);
  // STEP names the parts as the pick and place file does; the designator the rules use stays.
  const step=text(P.step(p,d).data);
  for(const ref of ["U1_1","U1_2"])assert.equal(step.split("PRODUCT('"+ref+"'").length,2,ref);
  assert.ok(!step.includes("PRODUCT('U1'"));
  assert.ok(P.flatten(p,d).doc.items.some(i=>i.ref==="U1"));
}
// ---- one board flipped over: what it carries turns, what belongs to the panel stays ----
for(const separation of ["vscore","mousebite"]) {
  const {p,b,d}=withPanel({rows:1,cols:2,separation,rails:{top:true,bottom:true,width:5},fiducials:{enabled:true},tooling:{enabled:true}});rectangular(b);
  const make=()=>P.build(p,d,{date}),same=(G,H)=>assert.deepEqual(G,H,separation+": the frame does not change");
  const frame=()=>{const G=P.layout(p,d);return [G.W,G.H,G.vlines,G.tabs.map(t=>t.rect),G.bites,G.fiducials,G.tooling];};
  const before=frame(),plain=make();d.panel.cells={"0,1":{mirror:true}};d.panel=P.normalize(d.panel);
  assert.deepEqual(d.panel.cells,{"0,1":{mirror:true}});same(frame(),before);
  const turned=make(),flashes=(r,re)=>new Set(vertices(file(r,re).content.replace(/D03/g,"D01")).map(q=>q.map(v=>v.toFixed(3)).join()));
  for(const f of turned.files.filter(f=>/\.G/.test(f.name)))assert.deepEqual(gerberCheck(f.content).errors||[],[]);
  // A pad of the board at x from its left edge is on the other side, at x from the right edge.
  const G=P.layout(p,d),box=G.instances[1].box,centre=box[0]+box[2],r1=b.items.find(i=>i.ref==="R1"),def=p.library.find(x=>x.id===r1.def);
  const pad=def.footprint.pads[0],[px,py]=A.world([pad.x,pad.y],r1),at=x=>[x,G.H-(box[1]+py)].map(v=>v.toFixed(3)).join(),right=box[0]+px;
  assert.ok(flashes(plain,/\.GTL$/).has(at(right))&&!flashes(turned,/\.GTL$/).has(at(right)),separation);
  assert.ok(!flashes(plain,/\.GBL$/).has(at(centre-right))&&flashes(turned,/\.GBL$/).has(at(centre-right)),separation);
  for(const re of [/\.GTL$/,/\.GBL$/])for(const f of G.fiducials)assert.ok(flashes(turned,re).has([f.at[0],G.H-f.at[1]].map(v=>v.toFixed(3)).join()),"the panel's fiducials stay on both sides");
  // Boards of one build-up both ways up: said only where the layers are not the same from below.
  const said=()=>P.check(p,d,{date}).items.filter(i=>i.code==="stack-difference").map(i=>i.message);
  b.stackup=WaffleStackup.preset(4);assert.deepEqual(said(),[]);
  const sheets=b.stackup.layers.filter(l=>l.type==="Dielectric");sheets[0].thickness+=.1;
  assert.equal(said().length,1);assert.match(said()[0],/Sensor board \(flipped\) have different layer stacks/);
}
{ // A cell that says it is not flipped is an ordinary one.
  assert.deepEqual(P.normalize({board:"b",rows:1,cols:2,cells:{"0,0":{mirror:false},"0,1":{mirror:true,later:1}}}).cells,{"0,1":{mirror:true,later:1}});
}
// ---- the BOM, its cost and the order notes cover every board of the panel ----
{
  const {p,b,d}=withPanel({rows:1,cols:3});
  const other=JSON.parse(JSON.stringify(b));other.id="b2";other.name="Second";for(const i of other.items)i.id="b2-"+i.id;
  other.items.find(i=>i.ref==="R1").value="1 MΩ";other.items.push({id:"thin",kind:"track",layer:"Top",net:"GND",points:[[5,2],[8,2]],width:.08});
  p.documents.push(other);d.panel.cells={"0,1":{board:"b2",mirror:true}};
  const run=(kind,options={},extra={})=>J.run(p,{name:"o",panel:d.id,...extra,outputs:[{kind,options}]},{date});
  const refsIn=t=>new Set(t.match(/\b[A-Z]+\d+_\d+\b/g)),bom=run("bom"),pnp=run("pnp"),table=text(bom.files[0].data);
  const placed=refsIn(text(pnp.files.find(f=>/Pick Place/.test(f.name)).data));
  assert.ok(placed.has("R1_2"));assert.deepEqual([...refsIn(table)].sort(),[...placed].sort(),"BOM and pick and place name the same parts");
  assert.ok(!bom.report.warnings.some(w=>/covers .* only/.test(w)));
  assert.match(table.split("\n").find(l=>l.includes("1 MΩ")),/R1_2/);assert.match(table,new RegExp("Total parts,"+placed.size+"\\r?\\n"));
  // R1 of two boards is not one part used twice; R1 twice on one board is.
  p.bomViews=[{name:"Kinds",columns:["designator","status"]},{name:"By footprint",columns:["designator","comment"],groupBy:["footprint"]}];
  const kinds=()=>text(run("bom",{format:"csv",view:"Kinds"}).files[0].data),r2=b.items.find(i=>i.ref==="R2");
  assert.match(kinds(),/Status/);assert.doesNotMatch(kinds(),/Duplicate/);
  r2.ref="R1";assert.match(kinds(),/Duplicate/);r2.ref="R2";
  // The release record of parts that share a line names each part's own designators.
  const [{rows}]=J.releaseBOMs(p,{name:"o",panel:d.id,outputs:[{kind:"bom",enabled:true,options:{view:"By footprint"}}]}),record=J.bomSnapshot(rows);
  assert.deepEqual(record.filter(r=>r[1]==="1 MΩ").map(r=>r[0]),["R1_2"]);
  assert.deepEqual(record.flatMap(r=>r[0].split(",")).sort(),[...placed].sort());
  const cost=text(run("bomcost",{format:"csv"}).files[0].data).split("\r\n"),head=cost[0].split(",");
  assert.ok(head.includes("Per panel"));
  assert.equal(cost.slice(1,-2).reduce((n,l)=>n+ +l.split(",").at(-3),0),placed.size,"the cost counts every instance");
  assert.ok(run("kicad",{sheets:false}).report.outputs[0].warnings.some(w=>/not the panel/.test(w)));
  const notes=P.orderNotes(p,d,{date}),one=P.orderNotes(p,d,{date,board:b.id});
  assert.equal(notes.facts.minTrack,.08);assert.ok(one.facts.minTrack>.08);assert.equal(notes.facts.parts,placed.size);
  assert.match(notes.text,/^Order notes: Sensor board panel/);assert.match(notes.text,/Boards: +Sensor board \(2\), Second \(1\)/);
  assert.match(notes.text,/Assembly sides: +top and bottom/,"a flipped board has parts at the bottom");
  assert.match(one.text,/Also on the panel: +Second/);
  assert.match(text(run("notes").files[0].data),/^Order notes: Sensor board panel/);
  assert.match(text(run("notes",{},{board:b.id}).files[0].data),/^Order notes: Sensor board\b(?! panel)/);
}
// ---- the panel inspector reuses one check until the panel, the project or the fab profiles change ----
{
  const node=()=>({children:[],append(...c){this.children.push(...c);},replaceChildren(){this.children=[];},dataset:{},classList:{add(){}}});
  globalThis.document={createElement:node};globalThis.WaffleNavCommon={actionButton:()=>node()};
  require(require("../support/app-source-paths.cjs").appFile("panel-ui.js"));
  const {p,d}=withPanel({rows:2,cols:2});let revision=1,checks=0;
  const lines=[];
  const host={doc:()=>d,project:()=>p,revision:()=>revision,ui:{section:n=>n,row:(s,label,value)=>lines.push(label+": "+value)}};
  globalThis.WafflePanel={...P,check:(...a)=>(checks++,P.check(...a))};
  try{
    const inspect=()=>{lines.length=0;WafflePanelUI.inspect(node(),host);return lines.find(l=>l.startsWith("Check"));};
    const first=inspect();inspect();
    assert.equal(checks,1,"an unchanged panel is checked once");
    revision++;inspect();assert.equal(checks,2,"a project edit checks again");
    d.panel={...d.panel,rows:3};assert.notEqual(inspect(),undefined);assert.equal(checks,3,"a panel edit checks again");
    WaffleFabProfiles.saveUser({name:"Shop",track:.1,space:.1,viaDrill:.2,viaDiameter:.4,annularRing:.1});inspect();
    assert.equal(checks,4,"a fab profile edit checks again");
    revision=undefined;inspect();inspect();assert.equal(checks,6,"a host without a revision keeps nothing");
    // A profile stored without a valid id is given a new one on every read; the key is the stored text.
    revision=5;localStorage.setItem("atrium.fabProfiles.v1",JSON.stringify([{name:"No id",track:.1,space:.1,viaDrill:.2,viaDiameter:.4,annularRing:.1}]));
    inspect();inspect();assert.equal(checks,7,"a stored profile without an id still keeps the check");
    assert.ok(first.startsWith("Check: "));
    // Another panel with the same parameters, and the same panel in another project, are checked again.
    const twin={...d,id:"twin"};host.doc=()=>twin;inspect();assert.equal(checks,8,"another panel document checks again");
    const copy=JSON.parse(JSON.stringify(p));host.project=()=>copy;inspect();assert.equal(checks,9,"another project checks again");
    // A check that could not analyse the boards is not kept: the pour engine loads later without a revision change.
    host.project=()=>p;host.doc=()=>d;
    const board=boardOf(p),items=board.items;
    board.items=[...items,{id:"pour1",kind:"polygon",net:"GND",layer:"Bottom",points:[[0,0],[36,0],[36,22],[0,22]],clearance:.2}];
    let shown=null;globalThis.WafflePanel={...P,check:(...a)=>(checks++,shown=P.check(...a))};
    const codes=()=>shown.items.filter(i=>i.level!=="info").map(i=>i.code).join(",");
    const engine=globalThis.WafflePolygonPour;assert.ok(engine,"the pour engine is loaded here");delete globalThis.WafflePolygonPour;
    revision++;inspect();assert.equal(codes(),"analyse","without the pour engine the boards cannot be analysed");
    globalThis.WafflePolygonPour=engine;inspect();
    assert.deepEqual([checks,codes()],[11,"bite-copper"],"with the engine loaded, at the same revision, the check runs again and finds the pour at the bites");
    inspect();assert.equal(checks,11,"and that check is kept");
    board.items=items;
    // An emptied cell keeps its place and can be picked there, also where its whole column is empty.
    for(const cells of [{"0,1":{skip:true}},{"0,1":{skip:true},"1,1":{skip:true},"2,1":{skip:true}}]){
      const G=P.layout(p,{...d,panel:{...d.panel,cells}}),[x0,y0,x1,y1]=G.empty.find(e=>e.row===0).box,hit=WafflePanelUI.hitAt(G,[(x0+x1)/2,(y0+y1)/2],.3);
      assert.deepEqual([hit?.kind,hit?.inst.row,hit?.inst.col],["cell",0,1]);assert.ok(x1-x0>=4);
      const drawn=[],pick=[],dom={createElementNS:()=>{const n={attrs:{},on:{},setAttribute(k,v){this.attrs[k]=v;},append(){},addEventListener(k,f){this.on[k]=f;}};drawn.push(n);return n;}};
      WafflePanelUI.preview(G,i=>pick.push(i.row+","+i.col),dom);
      const cell=drawn.find(n=>n.attrs["data-cell"]==="0,1");assert.match(cell?.attrs.class??"",/is-empty/);cell.on.click();assert.deepEqual(pick,["0,1"],"the preview shows it and picks it too");
    }
  }finally{globalThis.WafflePanel=P;delete globalThis.document;delete globalThis.WaffleNavCommon;localStorage.removeItem("atrium.fabProfiles.v1");}
}
// ---- a panel whose boards all lie flipped has their build-up turned over, in every output -------------------------
{
  const {p,b,d}=withPanel({rows:1,cols:2,cells:{"0,0":{mirror:true},"0,1":{mirror:true}}}),S=WaffleStackup;
  b.stackup=S.preset("6");
  const rows=b.stackup.layers,own=rows.filter(l=>l.type==="Dielectric");
  own.forEach((l,i)=>{l.thickness=.1+i/50;l.material="M"+i;});
  rows.find(l=>l.key==="Inner 4").type="Signal";b.stackup.drillPairs=[{from:"Top",to:"Inner 1"}];
  b.items.push({id:"blind",kind:"via",x:18,y:3,diameter:.5,drill:.2,fromLayer:"Top",toLayer:"Inner 1",net:"GND"});
  const drawn=own.map(l=>l.material),turned=drawn.slice().reverse(),of=stack=>stack.layers.filter(l=>l.type==="Dielectric").map(l=>l.material);
  const model=P.analyse(p,d),r=P.build(p,d,{date});
  assert.deepEqual(of(model.physicalStack),turned);
  assert.deepEqual(of(P.flatten(p,d).doc.stackup),turned,"the 3D model");
  // Inner 1, the ground plane next to the drawn top, is Inner 4 of the panel, and the blind vias come from the other side.
  assert.deepEqual(model.physicalStack.layers.filter(l=>l.type==="Plane").map(l=>l.key),["Inner 4"]);
  assert.match(text(file(r,/drill-report|\.drr$|drill.*\.txt$/i).content),/Inner 4|Mid-Layer 4|GND/);
  assert.doesNotMatch(r.files.map(f=>text(f.content)).join("\n")+r.warnings.join("\n"),/not (on )?a drill pair/i);
  const order=t=>[...new Set(t.match(/\bM\d\b/g))];
  assert.deepEqual(order(text(WaffleIPC2581.build(p,b,{model,date}).content)),turned,"IPC-2581");
  const odb=require("node:zlib").gunzipSync(WaffleODB.build(p,b,{panelId:d.id,date}).bytes).toString("latin1");
  assert.deepEqual(order(odb.slice(odb.indexOf("<",odb.indexOf("matrix/stackup.xml")))),turned,"ODB++");
  // One board of a mixed panel that lies as drawn keeps the panel's build-up as drawn.
  d.panel.cells={"0,0":{mirror:true}};
  assert.deepEqual([of(P.analyse(p,d).physicalStack),of(P.flatten(p,d).doc.stackup)],[drawn,drawn]);
}

// ---- UX regressions: tooling-hole error matches UI controls; stack-difference warning uses unit-aware lengths ----
{
  const {p,b,d}=withPanel({rows:1,cols:1});
  d.panel.rails={top:true,bottom:true,left:false,right:false,width:2};
  d.panel.tooling={enabled:true,diameter:3,inset:5};
  const err=P.layout(p,d).errors.find(e=>/tooling holes do not fit/.test(e.message))?.message;
  assert.ok(err,"narrow rail triggers tooling hole error");
  assert.doesNotMatch(err,/inset/i,"tooling error must not tell user to change a non-existent inset control");
  assert.match(err,/diameter or the rail width/,"tooling error points to actual UI controls");
  const s=WaffleStackup.preset(4);
  const d1=s.layers.find(l=>l.name==="Dielectric 1"),d3=s.layers.find(l=>l.name==="Dielectric 3");
  d1.thickness=0.3;d3.thickness=0.2;b.stackup=s;
  const flipped=P.create(p,{rows:1,cols:2,cells:{"0,1":{mirror:true}}});
  const warn=P.check(p,flipped).items.find(i=>i.code==="stack-difference");
  assert.ok(warn,"asymmetric flipped board emits stack-difference warning");
  assert.doesNotMatch(warn.message,/\bum\b/,"stack-difference must not hardcode ASCII um");
  assert.match(warn.message,/0\.3 mm.*0\.2 mm/,"mm message formats layer thickness");
  assert.match(Waffle.units.told(warn,"message","mil"),/mil.*mil/,"mil mode formats layer thickness in mil");
  // Bottom-only (all-flipped) panel orderNotes reports "bottom", not "top and bottom".
  const botOnly=withPanel({rows:1,cols:2,cells:{"0,0":{mirror:true},"0,1":{mirror:true}}});
  for(const i of botOnly.b.items)if(i.kind==="part")i.layer="Top";
  assert.match(P.orderNotes(botOnly.p,botOnly.d).text,/Assembly sides:\s+bottom, /,"all-flipped panel orderNotes reports bottom-only assembly");
}

// ---- panel canvas projection & project ownership (headless, explicit project, kernel ownership, cache isolation) ----
{
  const appFile = require("../support/app-source-paths.cjs").appFile;
  for (const m of ["signals", "pcb-text", "pcb-draw", "path-record", "pdf", "print", "canvas"]) require(appFile(m + ".js"));
  const PP = WafflePolygonPour, C = WaffleCanvas, PDF = WafflePDF, S = WaffleSignals;
  const defsOf = p => new Map(p.library.map(d => [d.id, d]));
  function makePouredPanelProject(name, width, height, trackY) {
    const p = A.project(name, []);
    const board = p.documents.find(d => d.kind === "pcb");
    board.outline = [[0, 0], [width, 0], [width, height], [0, height]];
    const def = {id: "pkg1", footprint: {
      pads: [{number: "1", x: 0, y: 0, w: 2, h: 2, shape: "rect", layer: "Top"}],
      shapes: [{kind: "rect", x: -1.5, y: -1.5, w: 3, h: 3, layer: "Silk"}]
    }};
    p.library.push(def);
    board.items = [
      {id: "part1", kind: "part", def: "pkg1", ref: "U1", x: 6, y: 6, angle: 0, layer: "Top"},
      {id: "via1", kind: "via", net: "GND", x: 14, y: 6, diameter: .8, drill: .4, layer: "Multi"},
      {id: "trk1", kind: "track", layer: "Top", width: .4, net: "SIG", points: [[3, trackY], [width - 3, trackY]]},
      {...PP.make([[1, 1], [width - 1, 1], [width - 1, height - 1], [1, height - 1]], {layer: "Bottom", net: "GND", pourIndex: 0}), id: "pour1"}
    ];
    const defs = defsOf(p);
    PP.apply(board, defs, {project: p});
    assert.ok(board.pcbDrawing?.pours?.length > 0, "source board has poured copper");
    const panel = P.create(p, {board: board.id, rows: 1, cols: 2, spacing: 2,
      rails: {top: false, bottom: false, left: false, right: false},
      fiducials: {enabled: false}, tooling: {enabled: false}, text: {enabled: false}});
    p.documents.push(panel);
    return {p, board, panel, defs};
  }
  const pathsOf = rec => rec.list.filter(op => op.k === "p").length;
  const savedHost = globalThis.WaffleNavHost;
  try {
    delete globalThis.WaffleNavHost;
    // 1. Completely headless (no WaffleNavHost, unattached JSON-cloned project): fit, render (with pours), hit/hits.
    const base = makePouredPanelProject("Headless", 20, 14, 10);
    const cloned = JSON.parse(JSON.stringify(base.p));
    const clonedPanel = cloned.documents.find(d => d.kind === "panel");
    const clonedDefs = defsOf(cloned);
    assert.equal(A.projectOf(clonedPanel), null, "JSON-cloned panel is not attached in Waffle.projectOf");
    assert.equal(S.projectOf(clonedPanel), null, "JSON-cloned panel is not attached in WaffleSignals");
    const layoutCloned = P.layout(cloned, clonedPanel, clonedDefs);
    const cell2PartAt = layoutCloned.instances[1].T([6, 6]);
    const rec = PDF.recorder(400, 240), view = C.create(rec.canvas);
    view.fit(clonedPanel, clonedDefs, undefined, undefined, cloned);
    const fitCam = view.camera();
    assert.ok(Math.abs(fitCam.cx - layoutCloned.W / 2) < 1e-6 && Math.abs(fitCam.cy - layoutCloned.H / 2) < 1e-6,
      "fit() with explicit project centers on the flattened panel bounds");
    view.render(clonedPanel, clonedDefs, {project: cloned, grid: false, origin: false, noReuse: true});
    const drawnWithPours = pathsOf(rec);
    const flatCloned = P.view(clonedPanel, clonedDefs, cloned);
    assert.equal(flatCloned?.kind, "pcb", "headless view flattens panel to pcb view");
    assert.equal(flatCloned?.panelView, clonedPanel.id);
    assert.equal(A.projectOf(flatCloned), cloned, "flattened panel registers derived project owner in kernel");
    assert.ok(flatCloned.items.some(i => i.id === "P1:part1") && flatCloned.items.some(i => i.id === "P2:part1"),
      "flattened panel contains occurrences for both cells");
    assert.ok(["source", "partial"].includes(view.pourState(flatCloned, P.definitionsFor(flatCloned, clonedDefs), cloned)),
      "flattened panel pours read as drawable against explicit project");
    const recNoPour = PDF.recorder(400, 240), viewNoPour = C.create(recNoPour.canvas);
    viewNoPour.restoreCamera(fitCam);
    viewNoPour.render(clonedPanel, clonedDefs, {project: cloned, grid: false, origin: false, noReuse: true, hidden: new Set(["Source pours"])});
    assert.ok(drawnWithPours > pathsOf(recNoPour), "headless render draws the panel's pours when not hidden");
    assert.equal(view.hit(clonedPanel, clonedDefs, cell2PartAt, {project: cloned, kinds: ["part"]})?.id, "P2:part1",
      "hit() with explicit project resolves cell 2 part");
    assert.deepEqual(view.hits(clonedPanel, clonedDefs, cell2PartAt, {project: cloned, kinds: ["part"]}).map(i => i.id), ["P2:part1"],
      "hits() with explicit project resolves cell 2 part");
    assert.equal(view.hit(clonedPanel, clonedDefs, cell2PartAt, {kinds: ["part"]})?.id, "P2:part1",
      "hit() after render() remembers rendered panel project via last[2].project");
    view.restoreCamera({cx: 0, cy: 0, scale: 1, referenceScale: 1});
    view.fit(clonedPanel, clonedDefs);
    assert.ok(Math.abs(view.camera().cx - layoutCloned.W / 2) < 1e-6,
      "fit() after render() reuses rendered panel project via last[2].project");

    // 2. While WaffleNavHost is open on a DIFFERENT project: explicit project, kernel owner, explicit null, and refusal on unattached foreign panel.
    const hostData = makePouredPanelProject("HostProject", 50, 30, 20);
    let hostRev = 7;
    globalThis.WaffleNavHost = {project: () => hostData.p, revision: () => hostRev, boardGeometry: () => null};
    // 2a. Unattached foreign panel with no explicit project must NOT silently use hostData.p.
    assert.equal(P.view(clonedPanel, clonedDefs), null,
      "WafflePanel.view refuses to fall back to an unrelated host project");
    // 2a'. Explicit null project stays null even for the host's own panel.
    assert.equal(P.view(hostData.panel, hostData.defs, null), null,
      "WafflePanel.view preserves explicit null and never falls back to WaffleNavHost");
    // 2b. Explicit project still wins over WaffleNavHost.
    const rec2 = PDF.recorder(400, 240), view2 = C.create(rec2.canvas);
    view2.fit(clonedPanel, clonedDefs, undefined, undefined, cloned);
    assert.ok(Math.abs(view2.camera().cx - layoutCloned.W / 2) < 1e-6,
      "fit() with explicit project ignores unrelated WaffleNavHost");
    view2.render(clonedPanel, clonedDefs, {project: cloned, grid: false, origin: false, noReuse: true});
    assert.equal(view2.hit(clonedPanel, clonedDefs, cell2PartAt, {project: cloned, kinds: ["part"]})?.id, "P2:part1");
    // 2c. Attached panel via Waffle.attachProject / WaffleSignals works without explicit project even when WaffleNavHost is open on another project.
    const attached = JSON.parse(JSON.stringify(base.p));
    S.attach(attached);
    const attachedPanel = attached.documents.find(d => d.kind === "panel"), attachedDefs = defsOf(attached);
    assert.equal(A.projectOf(attachedPanel), attached, "WaffleSignals.attach shares Waffle.projectOf WeakMap");
    const rec3 = PDF.recorder(400, 240), view3 = C.create(rec3.canvas);
    view3.fit(attachedPanel, attachedDefs);
    assert.ok(Math.abs(view3.camera().cx - layoutCloned.W / 2) < 1e-6,
      "fit() resolves attached project even when WaffleNavHost holds another project");
    view3.render(attachedPanel, attachedDefs, {grid: false, origin: false, noReuse: true});
    const attachedFlat = P.view(attachedPanel, attachedDefs);
    assert.equal(attachedFlat?.panelView, attachedPanel.id);
    assert.ok(["source", "partial"].includes(view3.pourState(attachedFlat, P.definitionsFor(attachedFlat, attachedDefs))),
      "pourState() resolves attached panel project through derived owner");
    assert.equal(view3.hit(attachedPanel, attachedDefs, cell2PartAt, {kinds: ["part"]})?.id, "P2:part1",
      "hit() resolves attached project without explicit opts.project");

    // 3. Per-project views cache isolation + O(1)/stamp reuse for unchanged foreign projects + rebuild on mutation.
    const hostFlat1 = P.view(hostData.panel, hostData.defs);
    assert.ok(hostFlat1 && hostFlat1.kind === "pcb");
    const altBoard = JSON.parse(JSON.stringify(hostData.board));
    altBoard.items.find(i => i.id === "trk1").points = [[3, 5], [47, 5]];
    const variantProject = {...hostData.p, documents: hostData.p.documents.map(d => d === hostData.board ? altBoard : d)};
    const v1 = P.view(hostData.panel, hostData.defs, variantProject);
    assert.notEqual(v1, hostFlat1, "non-host project does not reuse host cached projection");
    assert.equal(v1.items.find(i => i.id === "P1:trk1").points[0][1], 5, "non-host project flattens its own board");
    // Repeated view() for unchanged foreign project (pan/zoom, fit+render pairs) reuses cached flat doc!
    const v1Again = P.view(hostData.panel, hostData.defs, variantProject);
    assert.equal(v1Again, v1, "unchanged foreign project reuses its cached panel projection");
    // Host cache entry is completely untouched by the foreign projection.
    assert.equal(P.view(hostData.panel, hostData.defs), hostFlat1,
      "rendering foreign project does not clobber host panel cache");
    assert.equal(hostFlat1.items.find(i => i.id === "P1:trk1").points[0][1], 20, "host projection keeps host geometry");
    // Mutating the foreign board in place invalidates the foreign cache stamp and rebuilds!
    altBoard.items.find(i => i.id === "trk1").points = [[3, 12], [47, 12]];
    const v2 = P.view(hostData.panel, hostData.defs, variantProject);
    assert.notEqual(v2, v1, "mutated foreign board rebuilds instead of returning stale foreign cache");
    assert.equal(v2.items.find(i => i.id === "P1:trk1").points[0][1], 12,
      "rebuilt foreign projection reflects in-place board mutation");
    // Mutating part coordinates in place also rebuilds.
    altBoard.items.find(i => i.id === "part1").x += 4;
    const v3 = P.view(hostData.panel, hostData.defs, variantProject);
    assert.notEqual(v3, v2, "in-place part coordinate mutation invalidates foreign panel cache");
    assert.equal(v3.items.find(i => i.id === "P1:part1").x, v2.items.find(i => i.id === "P1:part1").x + 4);

    // 4. Direct flatten() registers derived owner so WaffleCanvas.boardText() resolves dynamic text without WaffleNavHost.
    cloned.parameters = {Revision: "CLONED-R2"};
    hostData.p.parameters = {Revision: "HOST-R1"};
    const clonedBoard = cloned.documents.find(d => d.kind === "pcb");
    clonedBoard.items.push({id: "revLbl", kind: "label", layer: "Silk", x: 10, y: 10, size: 1.2, text: "Rev .Revision"});
    const directFlat = P.flatten(cloned, clonedPanel, clonedDefs, {canvas: true});
    assert.equal(P.projectionOf(directFlat.doc)?.project, cloned, "direct flatten() records owning project on projection");
    assert.equal(A.projectOf(directFlat.doc), cloned, "direct flatten() registers derived owner in Waffle.projectOf");
    const flatLabel = directFlat.doc.items.find(i => i.id === "P1:revLbl");
    assert.equal(C.boardText(flatLabel, directFlat.doc).text, "Rev CLONED-R2",
      "boardText() resolves flattened panel label against derived owner, not WaffleNavHost");
    // Pre-flattened render without opts.project still lets subsequent hit() resolve panel project via derived owner.
    const recPre = PDF.recorder(400, 240), viewPre = C.create(recPre.canvas);
    viewPre.restoreCamera(fitCam);
    viewPre.render(directFlat.doc, directFlat.defs, {grid: false, origin: false, noReuse: true});
    assert.equal(viewPre.hit(clonedPanel, clonedDefs, cell2PartAt, {kinds: ["part"]})?.id, "P2:part1",
      "hit() after pre-flattened render without opts.project resolves project via last[0] derived owner");

    // 5. Prove flatten() passes project to WafflePCBPours.signature (when WaffleRules is absent and project.rules is set).
    const rulesWithGap = WaffleRules.kit.migrate(WaffleRules.defaults());
    rulesWithGap.list = rulesWithGap.list.map(r => r.type === "clearance" ? {...r, gap: .45} : r);
    const ruledProj = JSON.parse(JSON.stringify(base.p));
    ruledProj.rules = rulesWithGap;
    const ruledBoard = ruledProj.documents.find(d => d.kind === "pcb");
    const ruledPanel = ruledProj.documents.find(d => d.kind === "panel");
    const ruledDefs = defsOf(ruledProj);
    ruledBoard.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([[[2, 2], [18, 2], [18, 12], [2, 12]]], "Bottom", "GND")]};
    const savedRules = globalThis.WaffleRules;
    try {
      delete globalThis.WaffleRules;
      const ruledFlat = P.flatten(ruledProj, ruledPanel, ruledDefs, {canvas: true});
      assert.equal(ruledFlat.doc.rules, undefined, "without WaffleRules, flat.rules is unset");
      assert.ok(ruledFlat.doc.pcbDrawing?.pours?.length > 0, "board pours produce panel pours without WaffleRules");
      assert.equal(WafflePCBPours.matchesSignature(ruledFlat.doc, ruledFlat.defs, ruledProj), true,
        "flatten() signs panel pours with project so matchesSignature(..., project) matches without WaffleRules");
    } finally { globalThis.WaffleRules = savedRules; }

    // 6. Prove isHost gates rev/prior when WaffleNavHost switches to another project at the SAME revision.
    globalThis.WaffleNavHost = {project: () => hostData.p, revision: () => hostRev, boardGeometry: () => null};
    const cachedHostFlat = P.view(hostData.panel, hostData.defs);
    assert.equal(cachedHostFlat.items.find(i => i.id === "P1:trk1").points[0][1], 20);
    // Switch WaffleNavHost to another project at the SAME revision, then mutate hostData.board.
    globalThis.WaffleNavHost = {project: () => cloned, revision: () => hostRev, boardGeometry: () => null};
    hostData.board.items.find(i => i.id === "trk1").points = [[3, 25], [47, 25]];
    const rebuiltAfterSwitch = P.view(hostData.panel, hostData.defs, hostData.p);
    assert.notEqual(rebuiltAfterSwitch, cachedHostFlat,
      "switching host project at same revision must not reuse stale cached host projection");
    assert.equal(rebuiltAfterSwitch.items.find(i => i.id === "P1:trk1").points[0][1], 25,
      "rebuilt projection reflects board mutation after host switched away");

    // 7. Lock down consecutive renderFrame non-reuse via public hit() assertions:
    // render({project: variant}) then render({}) returns to host project.
    globalThis.WaffleNavHost = {project: () => hostData.p, revision: () => ++hostRev, boardGeometry: () => null};
    const layoutHost = P.layout(hostData.p, hostData.panel, hostData.defs);
    const trackAtVariant = layoutHost.instances[0].T([25, 12]);
    const trackAtHost = layoutHost.instances[0].T([25, 25]);
    const recSeq = PDF.recorder(400, 240), viewSeq = C.create(recSeq.canvas);
    viewSeq.fit(hostData.panel, hostData.defs);
    viewSeq.render(hostData.panel, hostData.defs, {project: variantProject, grid: false, origin: false, noReuse: true});
    assert.equal(viewSeq.hit(hostData.panel, hostData.defs, trackAtVariant, {kinds: ["track"]})?.id, "P1:trk1",
      "first render uses explicit variantProject (track hits at y=12)");
    assert.equal(viewSeq.hit(hostData.panel, hostData.defs, trackAtHost, {kinds: ["track"]}), null,
      "first render does not place host track at y=25");
    viewSeq.render(hostData.panel, hostData.defs, {grid: false, origin: false, noReuse: true});
    assert.equal(viewSeq.hit(hostData.panel, hostData.defs, trackAtHost, {kinds: ["track"]})?.id, "P1:trk1",
      "subsequent render without opts.project returns to hostData.p (track hits at y=25)");
    assert.equal(viewSeq.hit(hostData.panel, hostData.defs, trackAtVariant, {kinds: ["track"]}), null,
      "subsequent render without opts.project drops stale variantProject track at y=12");

    // 8. Foreign-project panel stamp catches interior track vertex, via diameter, project.library changes,
    //    and handles WafflePackedBoard rows cleanly with caching.
    {
      const foreign = A.clone(hostData.p);
      const fBoard = foreign.documents.find(d => d.id === hostData.board.id);
      const fPanel = foreign.documents.find(d => d.id === hostData.panel.id);
      fBoard.items.push(
        {id: "trk3", kind: "track", layer: "Top", width: .4, net: "SIG", points: [[5, 5], [20, 5], [35, 5]]},
        {id: "via1", kind: "via", layer: "Multi", net: "GND", x: 10, y: 15, diameter: .8, drill: .4}
      );
      const v0 = P.view(fPanel, undefined, foreign);
      const v0Again = P.view(fPanel, undefined, foreign);
      assert.equal(v0Again, v0, "unchanged foreign panel reuses cached projection");

      // Interior vertex mutation on a 3-point track must invalidate foreignStamp.
      fBoard.items.find(i => i.id === "trk3").points[1][1] = 11;
      const v1 = P.view(fPanel, undefined, foreign);
      assert.notEqual(v1, v0, "interior track vertex mutation rebuilds foreign panel");
      assert.equal(v1.items.find(i => i.id === "P1:trk3").points[1][1], 11);

      // Via diameter mutation must invalidate foreignStamp.
      fBoard.items.find(i => i.id === "via1").diameter = 1.4;
      const v2 = P.view(fPanel, undefined, foreign);
      assert.notEqual(v2, v1, "via diameter mutation rebuilds foreign panel");
      assert.equal(v2.items.find(i => i.id === "P1:via1").diameter, 1.4);

      // project.library mutation when defs is omitted must rebuild definitions & projection.
      foreign.library = [...(foreign.library || []), {id: "fp-extra", name: "ExtraFP", footprint: {pads: [], shapes: []}}];
      const v3 = P.view(fPanel, undefined, foreign);
      assert.notEqual(v3, v2, "project.library mutation rebuilds foreign panel when defs omitted");

      // Packed board rows in a foreign project must cache & rebuild without crashing or allocating i.points.
      if (globalThis.WafflePackedBoard) {
        const packed = A.clone(foreign);
        const pBoard = packed.documents.find(d => d.id === hostData.board.id);
        const pPanel = packed.documents.find(d => d.id === hostData.panel.id);
        const table = WafflePackedBoard.make(1);
        pBoard.items = pBoard.items.map(i => table.add(i));
        assert.ok(pBoard.items.some(i => WafflePackedBoard.is(i)), "foreign board uses packed rows");
        const pv0 = P.view(pPanel, undefined, packed);
        const pv1 = P.view(pPanel, undefined, packed);
        assert.equal(pv1, pv0, "unchanged packed foreign panel reuses cached projection");
        assert.equal(P.view(pPanel, undefined, packed, {snapshot: true}), pv0, "snapshot render reuses cached foreign panel in O(1)");
        const idxTrk = pBoard.items.findIndex(i => i.id === "trk3");
        table.replace(pBoard.items[idxTrk], {...WafflePackedBoard.plain(pBoard.items[idxTrk]), width: 0.9});
        const pv2 = P.view(pPanel, undefined, packed);
        assert.notEqual(pv2, pv0, "WafflePackedBoard.replace() invalidates cached packed foreign panel");
      }
    }

    // 9. Panel + real WaffleVariants.apply: copper text & auto-connect pours stay on base while Silkscreen updates.
    for (const m of ["variants", "note-fields", "query-fields", "sch-appearance", "sch-objects", "hierarchy", "print", "pcb-draw", "mask-openings", "resolved-geometry"]) {
      require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
    }
    const V = WaffleVariants, PR = WafflePrint, PP = WafflePolygonPour, PC = WafflePCBPours;
    const sample = WaffleParts.example();
    const pvDef = A.clone(sample.library.find(d => d.id === "std-r"));
    pvDef.footprint.shapes.push(
      {kind: "text", layer: "Top", x: 0, y: 3, angle: 0, size: 1.2, text: ".Comment"},
      {kind: "text", layer: "Silk", x: 0, y: -3, angle: 0, size: 1.2, text: ".Comment"}
    );
    const pvProj = A.project("Panel Variant Copper", [pvDef]);
    const [pvSch, pvBrd] = pvProj.documents;
    pvBrd.outline = [[0, 0], [36, 0], [36, 24], [0, 24]];
    const pvS1 = {...A.instantiate(pvProj, pvDef, [10, 10], 0, {ref: "R1", link: "link-R1"}), value: "10k"};
    const pvB1 = {...A.instantiate(pvProj, pvDef, [10, 10], 0, {ref: "R1", link: "link-R1"}), layer: "Top", value: "10k", pinNets: {"1": "SIG1", "2": "GND"}};
    pvB1.boardLabels = [{field: "value", at: [0, -5], angle: 0, size: 1.2, layer: "Top"}];
    pvSch.items.push(pvS1);
    pvBrd.items.push(
      pvB1,
      Object.assign(PP.make([[2, 2], [34, 2], [34, 22], [2, 22]], {layer: "Top", net: "SIG1", connectStyle: "auto", removeDeadCopper: false}), {id: "p1"}),
      {id: "lbl-cu", kind: "label", layer: "Top", x: 20, y: 14, angle: 0, size: 1.3, text: "{R1.Value}"}
    );
    S.attach(pvProj);
    const pvDefs = defsOf(pvProj);
    PP.apply(pvBrd, pvDefs, {project: pvProj, reuse: false});
    const pvPanel = P.create(pvProj, {board: pvBrd.id, rows: 1, cols: 2, spacing: 2});
    pvProj.documents.push(pvPanel);
    const pvVar = V.create(pvProj, {name: "PanelAlt"});
    V.setParts(pvProj, pvVar.id, ["link-R1"], {alternate: {value: "4.7k 0.1%"}});
    const pvCopy = V.apply(pvProj, pvVar.id), pvCopyPanel = pvCopy.documents.find(d => d.kind === "panel");

    // Flattened variant panel shares bare-board copper identity, keeps Top copper text on base, updates Silk.
    const flatBasePanel = P.flatten(pvProj, pvPanel, pvDefs, {canvas: true});
    const flatVarPanel = P.flatten(pvCopy, pvCopyPanel, pvDefs, {canvas: true});
    assert.notEqual(WaffleCopper.baseOf(flatVarPanel.doc, pvCopy).doc, flatVarPanel.doc, "flattened variant panel links to bare-board shadow doc");
    assert.equal(PC.matchesSignature(flatVarPanel.doc, flatVarPanel.defs, pvCopy), true, "flattened variant panel pour signature matches");
    const flatR1Base = flatBasePanel.doc.items.find(i => i.id === "P1:" + pvB1.id);
    const flatR1Var = flatVarPanel.doc.items.find(i => i.id === "P1:" + pvB1.id);
    const flatLblBase = flatBasePanel.doc.items.find(i => i.id === "P1:lbl-cu");
    const flatLblVar = flatVarPanel.doc.items.find(i => i.id === "P1:lbl-cu");
    assert.deepEqual(C.partVectorText(flatR1Var, pvDefs.get(flatR1Var.def), flatVarPanel.doc, pvCopy).filter(t => t.layer === "Top"),
      C.partVectorText(flatR1Base, pvDefs.get(flatR1Base.def), flatBasePanel.doc, pvProj).filter(t => t.layer === "Top"),
      "panelized variant partVectorText keeps Top copper text on base");
    assert.notDeepEqual(C.partVectorText(flatR1Var, pvDefs.get(flatR1Var.def), flatVarPanel.doc, pvCopy).filter(t => t.layer === "Silk"),
      C.partVectorText(flatR1Base, pvDefs.get(flatR1Base.def), flatBasePanel.doc, pvProj).filter(t => t.layer === "Silk"),
      "panelized variant partVectorText updates Silkscreen text");
    assert.deepEqual(C.itemVectorText(flatLblVar, flatVarPanel.doc, pvCopy), C.itemVectorText(flatLblBase, flatBasePanel.doc, pvProj),
      "panelized variant itemVectorText keeps Top copper {R1.Value} on base");

    // Canvas & PDF render of panelized variant: Top copper ops & pour fills match base while Silkscreen updates.
    const pvFitView = C.create(PDF.recorder(600, 360).canvas);
    pvFitView.fit(pvPanel, pvDefs, undefined, undefined, pvProj);
    const pvCam = pvFitView.camera();
    const renderPanelLayers = (projIn, panelIn) => {
      const recL = PDF.recorder(600, 360), vL = C.create(recL.canvas);
      let cur = null, start = 0;
      const byLayer = new Map();
      vL.restoreCamera(pvCam);
      vL.render(panelIn, defsOf(projIn), {
        project: projIn, print: true, grid: false, origin: false, noReuse: true,
        recordLayer(layer) {
          if (cur) byLayer.set(cur, recL.list.slice(start));
          cur = layer; start = recL.list.length;
        }
      });
      if (cur) byLayer.set(cur, recL.list.slice(start));
      const shape = ops => (ops || []).map(op => ({k: op.k, fill: op.fill, d: op.d, w: op.w}));
      return {fills: recL.list.filter(op => op.k === "p" && op.fill).length, top: shape(byLayer.get("Top")), silk: shape(byLayer.get("Silk"))};
    };
    const basePanelCanvas = renderPanelLayers(pvProj, pvPanel), varPanelCanvas = renderPanelLayers(pvCopy, pvCopyPanel);
    assert.ok(basePanelCanvas.top.length > 0 && basePanelCanvas.silk.length > 0, "panelized render recorded both Top copper and Silkscreen vector ops");
    assert.equal(varPanelCanvas.fills, basePanelCanvas.fills, "panelized variant render keeps bare-board pour fills");
    assert.deepEqual(varPanelCanvas.top, basePanelCanvas.top, "panelized variant Top copper vector ops match base identically");
    assert.notDeepEqual(varPanelCanvas.silk, basePanelCanvas.silk, "panelized variant Silkscreen vector ops update to variant value");

    const panelPdf = variant => {
      const built = PR.build(pvProj, {
        date,
        presentation: [{id: "vp1", documentId: pvPanel.id, title: pvPanel.name, viewport: {pixelWidth: 600, pixelHeight: 360}, camera: pvCam}],
        variant, attachments: false
      });
      const page = built.pages[0];
      return {fills: page.list.filter(op => op.k === "p" && op.fill).length, ops: page.list.map(op => ({k: op.k, fill: op.fill, d: op.d, w: op.w}))};
    };
    const basePanelPdf = panelPdf(null), varPanelPdf = panelPdf(pvVar.id);
    assert.equal(varPanelPdf.fills, basePanelPdf.fills, "panelized variant PDF keeps bare-board pour fills");
    assert.notDeepEqual(varPanelPdf.ops, basePanelPdf.ops, "panelized variant PDF updates Silkscreen ops");

    // STEP of panelized variant via stepInput + stepArtwork keeps Top copper text on base while Silk updates.
    const stepBaseIn = P.stepInput(pvProj, pvPanel, {copper: true, silk: true});
    const stepVarIn = P.stepInput(pvCopy, pvCopyPanel, {copper: true, silk: true});
    const stepPanelTexts = (input, layer) => [...F.stepArtwork(input.project, input.doc).view.features({layer})]
      .filter(f => f.text).map(f => [f.key.owner.id, f.key.member.join("/"), f.text.content]).sort();
    assert.deepEqual(stepPanelTexts(stepVarIn, "Top"), stepPanelTexts(stepBaseIn, "Top"),
      "panelized variant STEP Top copper text matches base");
    assert.ok(stepPanelTexts(stepVarIn, "Top").every(([, , t]) => t === "10k"),
      "panelized variant STEP Top copper text keeps base 10k");
    assert.ok(stepPanelTexts(stepVarIn, "Silk").some(([, , t]) => t === "4.7k 0.1%"),
      "panelized variant STEP Silkscreen text updates to variant value");

    // 10. Multi-board panel updateProjection falls back to fresh flatten() when a child board with pours is edited.
    const mbProj = A.project("MultiBoard Panel", [A.clone(pvDef)]);
    const mbBrdA = mbProj.documents.find(d => d.kind === "pcb");
    mbBrdA.name = "BoardA"; mbBrdA.outline = [[0, 0], [20, 0], [20, 14], [0, 14]];
    mbBrdA.items.push(
      {id: "ta", kind: "track", layer: "Top", net: "SIG1", width: 0.25, points: [[5, 7], [15, 7]]},
      Object.assign(PP.make([[2, 2], [18, 2], [18, 12], [2, 12]], {layer: "Top", net: "GND", removeDeadCopper: false}), {id: "pa"})
    );
    const mbBrdB = A.clone(mbBrdA);
    mbBrdB.id = "brd-b"; mbBrdB.name = "BoardB";
    mbBrdB.items[0].id = "tb"; mbBrdB.items[1].id = "pb";
    mbProj.documents.push(mbBrdB);
    S.attach(mbProj);
    const mbDefs = defsOf(mbProj);
    PP.apply(mbBrdA, mbDefs, {project: mbProj, reuse: false});
    PP.apply(mbBrdB, mbDefs, {project: mbProj, reuse: false});
    const mbPanel = P.create(mbProj, {board: mbBrdA.id, rows: 1, cols: 2, spacing: 2, cells: {"0,1": {board: mbBrdB.id}}});
    mbProj.documents.push(mbPanel);
    require(require("../support/app-source-paths.cjs").appFile("undo-store.js"));
    WaffleUndoStore.reset(); WaffleUndoStore.mark(mbProj);
    let mbRev = 1;
    globalThis.WaffleNavHost = {
      project: () => mbProj,
      revision: () => mbRev,
      boardGeometry: d => WaffleResolvedGeometry.readEditor(mbProj, d)
    };
    const flat1 = P.view(mbPanel, mbDefs);
    assert.equal(flat1.pcbDrawing?.pours?.length, 2, "multi-board panel starts with pours from both boards");
    // Edit BoardA's track without repouring BoardA (simulating a child refillFault / stale board):
    // updateProjection must fall back to flatten() so BoardA's stale pour is dropped while BoardB's pour stays!
    const trkA = mbBrdA.items.find(i => i.id === "ta");
    trkA.points = [[5, 8], [15, 8]];
    WaffleJournal.record(mbProj, [{doc: mbBrdA, items: [trkA]}]);
    mbRev++;
    const flat2 = P.view(mbPanel, mbDefs);
    assert.notEqual(flat2, flat1, "editing a poured child board falls back from updateProjection to fresh flatten()");
    assert.equal(flat2.pcbDrawing?.pours?.length, 1, "untouched BoardB pour stays intact while stale BoardA pour is dropped");
    assert.equal(PC.matchesSignature(flat2, mbDefs, mbProj), true, "freshly flattened multi-board panel signature matches remaining pours");
    WaffleUndoStore.reset();
  } finally {
    if (savedHost === undefined) delete globalThis.WaffleNavHost; else globalThis.WaffleNavHost = savedHost;
  }
}
console.log("PASS panel: layout, profile, embedded array, Gerber/drill/PnP (gerber-check), V-score, mixed boards, check, order notes, jobs, STEP");
