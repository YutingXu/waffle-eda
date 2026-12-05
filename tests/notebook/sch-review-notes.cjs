"use strict";
const assert=require("node:assert/strict");
for(const name of ["model","parts","erc","sch-objects","hierarchy","multichannel","diff","diff-model","project-history-summary","review-comments","widget-catalogue","sheet-widgets","note-fields","notebook","sch-note-layer","sch-note-ink","sch-note-leader","review-notes-model"])require(require("../support/app-source-paths.cjs").appFile(name+".js"));
const M=WaffleMarkup,A=Waffle;
const project=A.project("Authored review"),doc=A.sheet("schematic","Front end"),other=A.sheet("schematic","Detail");
project.documents=[doc,other];
const part={kind:"label",id:"target",text:"SENSE",x:40,y:6};
doc.items.push(part);
const ref=M.reference(project,doc,part,null,null,new Map());
const card=M.card("callout",[3,3],"Check {Project.Title}","blue",project,doc,ref);
const sticky=M.card("sticky",[5,30],"Review","green",project,doc);
const ink=M.stroke([[20,25,0],[25,28,128],[30,25,255]],"highlighter","violet",2);
doc.items.push(card,sticky,ink);
for(const item of [card,sticky,ink])assert.ok(M.valid(item));
assert.equal(M.valid({...ink,ink:{...ink.ink,p:300}}),false);
assert.equal(M.valid({...ink,ink:{...ink.ink,path:[Infinity,0,2]}}),false);
assert.equal(M.valid({...card,callout:{...card.callout,anchor:{docId:doc.id,at:[0,NaN]}}}),false);
assert.deepEqual(M.points(ink),[[20,25,0],[25,28,128],[30,25,255]]);
assert.deepEqual(WaffleNotebook.describe(project,doc,card).anchor.at,ref.at);
doc.items.splice(doc.items.indexOf(part),1);other.items.push(part);
const remote=M.locate(project,doc,ref);
assert.equal(remote.live,true);assert.equal(remote.docId,other.id);assert.equal(remote.remote,"Detail");
const missingPin=M.locate(project,doc,{...ref,pin:"gone"});assert.equal(missingPin.live,false);assert.deepEqual(missingPin.at,ref.at);
other.items.splice(0);assert.equal(M.locate(project,doc,ref).live,false);
assert.deepEqual(M.locate(project,doc,ref).at,ref.at);
const before=JSON.parse(JSON.stringify(project));doc.items[0].callout.colour="red";
const cmp=WaffleNotebook.compare(before,project,{doc:before.documents[0],item:before.documents[0].items[0]},{doc,item:card});
assert.ok(cmp.some(r=>r.fields.includes("callout")));
const diff=WaffleDiff.compare(before,project,{validate:false});
assert.ok(diff.changes.length);assert.ok(diff.changes.every(c=>c.category==="notes"));
const ui=WaffleDiffModel.create(before,project,{result:diff});
assert.equal(ui.groups(WaffleDiffModel.fromEngine(diff,before,project)).at(-1).label,"Notes");
assert.ok(WaffleHistorySummary.fromProjects(before,project,"all").regions.some(r=>r.group==="Notes"));
const check=WaffleSheetWidgets.make("todo",[3,50],{argument:"Measure rail"}),row=check.widget.state.rows[0];
row.threadId=WaffleReviewComments.add(project,{doc:doc.id,anchor:{kind:"item",id:check.id,at:[3,50]},text:row.text}).id;
assert.ok(WaffleSheetWidgets.valid(check));assert.equal(M.kind(check),"reviewChecklist");doc.items.push(check);
const camera={visible:false,hiddenKinds:new Set(["sticky"])};
Object.assign(M.localView(doc),camera);
assert.equal(M.hit(sticky,doc,[10,35],.1),Infinity);assert.equal(M.policy(doc,{purpose:"print"}).visible({kind:"sticky"}),true);
const duplicate=M.stroke([[30,25,255],[28,24,128]],"highlighter","violet",2);duplicate.ink.gesture=ink.ink.gesture="one";doc.items.push(duplicate);
const circuit=WaffleParts.example(),sch=circuit.documents.find(d=>d.kind==="schematic"),defs=new Map(circuit.library.map(d=>[d.id,d]));
const circuitNets=()=>{const r=A.connectivity(sch,defs);return JSON.stringify([[...r.byPin],[...r.byWire],[...r.nets]]);};
const findings=()=>WaffleERC.run(circuit).messages.map(({time,...message})=>message);
const nets=circuitNets(),messages=findings();assert.ok(messages.length);
sch.items.push(...A.clone(doc.items));
assert.equal(circuitNets(),nets);assert.deepEqual(findings(),messages);
async function run(){
  const scene=await M.notebookScene(project,{documentIds:[doc.id]});
  doc.notesLayer={id:"notes",print:false};sticky.text="Revised after snapshot";
  const rows=scene.sheetNotes({sheetId:doc.id,purpose:"print"});
  assert.equal(rows.length,5);assert.equal(rows.find(r=>r.item.sticky).item.text,"Review");
  assert.equal(scene.sheetNotes({sheetId:doc.id,includeNotes:false}).length,0);
  assert.equal(scene.sheetNotes({sheetId:doc.id,clip:[200,200,300,300]}).length,0);
  const without=await M.notebookScene(project);assert.equal(without.sheetNotes({sheetId:doc.id}).length,0);assert.equal(without.sheetNotes({sheetId:doc.id,includeNotes:true}).length,5);
  let fills=0,alpha;const noop=()=>{},ctx={globalAlpha:1,save:noop,restore:noop,beginPath:noop,closePath:noop,arc:noop,moveTo:noop,lineTo:noop,fill(){fills++;alpha=this.globalAlpha;}};
  scene.draw(ctx,rows.filter(r=>r.item.ink));assert.equal(fills,1);assert.equal(alpha,WaffleSchNoteInk.highlighterAlpha);
  let foreign;M.registerForeign({register(kind,fn){assert.equal(kind,"inkStroke");foreign=fn;}});
  const raster=({box,alt,scale},paint)=>{ctx.globalAlpha=1;paint(ctx);return {type:"image",box,alt,width:Math.ceil((box[2]-box[0])*scale),height:Math.ceil((box[3]-box[1])*scale)};};
  const portable=foreign(ink,{scale:12,raster}),canonical=foreign({kind:"inkStroke",at:[20000000,25000000],p:0,path:[5000000,3000000,128,5000000,-3000000,255],brush:"highlighter",colour:"violet",width:2000000},{scale:12,raster});
  assert.deepEqual(portable,canonical);assert.deepEqual(portable.box,WaffleSchNoteInk.bounds(M.points(ink),ink.ink));assert.equal(alpha,WaffleSchNoteInk.highlighterAlpha);
  const fallback=foreign(ink,{});assert.equal(fallback.type,"text");assert.ok(fallback.text.includes("violet"));assert.ok(fallback.reason);

  // Dark-paper reviewChecklist rendering and Frame tiny/dark/pill hit-test regression checks.
  M.localView(doc).visible=true;
  const drawnTexts=[], frameOps=[];
  const mock={globalAlpha:1,fillStyle:"",strokeStyle:"",font:"",textAlign:"left",textBaseline:"top",lineWidth:1,lineCap:"butt",lineJoin:"miter",
    shadowColor:"",shadowBlur:0,shadowOffsetX:0,shadowOffsetY:0,
    save:noop,restore:noop,beginPath:noop,closePath:noop,arc:noop,arcTo(x1,y1,x2,y2,r){assert.ok([x1,y1,x2,y2,r].every(Number.isFinite) && r>=0);},
    moveTo:noop,lineTo:noop,rect:noop,clip:noop,fill:noop,stroke:noop,setLineDash:noop,fillRect:noop,strokeRect:noop,translate:noop,
    measureText:s=>({width:String(s).length*0.9}),
    fillText(t,x,y){drawnTexts.push({text:String(t),x,y,fill:this.fillStyle});frameOps.push([x,y]);}};
  M.draw(mock,check,doc,new Map(),{project,notesDark:true,scale:4});
  assert.ok(drawnTexts.some(t=>t.text.includes("Measure rail") && t.fill==="#edf1f5"),"dark-sheet reviewChecklist uses light ink");
  const darkSticky=M.paint("amber",true,"sticky"), darkCallout=M.paint("blue",true,"callout"), lightCallout=M.paint("blue",false,"callout");
  assert.equal(darkSticky.paper,"#ead27f"); assert.equal(darkSticky.ink,"#1c1e22");
  assert.equal(darkCallout.paper,"#24272c"); assert.equal(darkCallout.ink,"#edf1f5"); assert.equal(darkCallout.line,"#6cb4ff");
  assert.equal(lightCallout.paper,"#ffffff"); assert.equal(lightCallout.line,"#1e64a8");
  const frame=WaffleSchObjects.make("frame",[10,10],{w:40,h:25,text:"Power"});
  const tiny=WaffleSchObjects.make("frame",[10,10],{w:1,h:1,text:"Tiny"});
  WaffleSchObjects.draw(mock,frame,{paper:"#1a1c20"});
  assert.ok(drawnTexts.some(t=>t.text==="Power" && t.fill==="#e2e8f0"),"dark-sheet Frame uses light pill ink");
  WaffleSchObjects.draw(mock,tiny,{paper:"#fffcf8"});
  assert.equal(WaffleSchObjects.hit(frame,[13,10.5],1),0,"Frame hit-test covers drawn title pill");
  console.log("PASS compact pressure validity, cross-sheet and missing pins, Notes in Compare/History, unchanged real connectivity and ERC, snapshot-only print/filtering, stable Review linkage and single-opacity stroke continuations");
}
run().catch(e=>{console.error(e);throw e;});
