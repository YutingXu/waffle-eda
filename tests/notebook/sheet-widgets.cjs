"use strict";
const assert=require("node:assert/strict");
for (const m of ["model","project-session","calculators","review-comments","collab-crdt","widget-catalogue","sheet-widgets","extension-widgets"]) require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const W=WaffleSheetWidgets,A=Waffle,C=WaffleCollabCRDT,copy=x=>JSON.parse(JSON.stringify(x));
const d=A.sheet("schematic","Notes"),p=A.project();p.documents=[d];p.library=[];
const make=(type,o)=>{const i=W.make(type,[2,4],o);d.items.push(i);return i;};
const todo=make("todo",{argument:"Review the rail"}),table=make("table"),map=make("pin-map"),power=make("power-budget"),bode=make("bode"),cal=make("calculator"),link=make("link");
assert.equal(Object.keys(W.types).length,7);
for (const item of d.items) assert(W.valid(item));
const invalidBoard=A.project("Widget validation");invalidBoard.documents[1].items.push(copy(todo));assert.throws(()=>A.validate(invalidBoard));
const unicodeState=count=>({rows:Array.from({length:count},()=>({text:"電".repeat(3000)}))});
assert(W.stateOK(unicodeState(7)));assert(!W.stateOK(unicodeState(8)));
const assetRef={sha256:"a".repeat(64),mediaType:"image/png",byteLength:100};
const external=W.make("ext.example.preview",[0,0],{fallback:{type:"image",assetRef,alt:"Connector pin arrangement"}});
const fallbackView=W.storedFallback(external);
assert.equal(fallbackView.rows[0].cells[0].text,"Connector pin arrangement");
assert(Object.isFrozen(fallbackView.fallback.assetRef) && !Object.isFrozen(assetRef));
assert.notEqual(fallbackView.fallback.assetRef,assetRef);
assert.equal(W.view(p,d,todo).rows[0].checked,false);const t=todo.widget.state.rows[0];
t.assignee="Alex";t.due="2028-04-01";W.setDone(p,todo,t.id,true);assert(W.view(p,d,todo).rows[0].checked);
t.threadId="review"; const review={thread:()=>({status:"open"}),setStatus(_p,id,status){assert.equal(id,"review");assert.equal(status,"resolved");}};
assert.equal(W.checked(p,t,{reviews:review}),false);W.setDone(p,todo,t.id,true,{reviews:review});
delete t.threadId;
const s=table.widget.state;s.rows[0][W.keyFor(s.columns[0].id)]={kind:"field",expression:"R1.Value"};
s.rows[0][W.keyFor(s.columns[1].id)]={kind:"calculation",documentId:d.id,blockId:"calc"};
const values={revision:1,fields:{resolve:()=>({text:"10 kΩ"})},calculation:()=>({result:{ok:true,display:"10 mA",dimensions:[0,0,0,1,0,0,0],value:.01}})};
assert.deepEqual(W.view(p,d,table,values).rows[1].cells,[{text:"10 kΩ"},{text:"10 mA"}]);
assert.equal(W.view(p,d,table,{}).rows[1].cells[1].token,"broken");
assert(W.view(p,d,table,values).rows.every(Object.isFrozen));
p.library.push({id:"D",name:"IC",symbol:{shapes:[],pins:[{number:"1",name:"VDD",x:0,y:0,electrical:7},{number:"2",name:"IN",x:10,y:0,electrical:0}]}});
d.items.push({id:"ic",kind:"part",def:"D",x:0,y:0,ref:"U1",value:"IC",parameters:{"Power rail":"VDD","Supply current":"15 mA","Output current rating":"20 mA"}});
map.widget.state.part={docId:d.id,itemId:"ic"};assert.equal(W.view(p,d,map).rows[2].cells[2].text,"Input");
power.widget.state.sources.push({id:"source",rail:"VDD",use:"load",input:{kind:"calculation",documentId:d.id,blockId:"calc"}});
const out=W.view(p,d,power,values).rows[1].cells;assert.equal(out[1].text,"25 mA");assert.equal(out[3].text,"Over rating");
assert.equal(W.view(p,d,power,{}).rows[1].cells[3].text,"1 unavailable");
assert.equal(W.view(p,d,cal).rows[0].cells[1].text,WaffleCalc.calculate("voltage_divider",{}).rows[0].text);
assert.equal(WaffleCalc.calculate("led_resistor",{supply:5,forward:2,current:10}).values.resistance,300);
assert.throws(()=>WaffleCalc.calculate("led_resistor",{supply:1,forward:2,current:10}));
cal.widget.state={calculator:"rclc",r:1000,c:100};assert.equal(W.view(p,d,cal).rows.length,2);
link.widget.state.url="javascript:alert(1)";assert.equal(W.view(p,d,link).rows[0].cells[0].token,"broken");assert.equal(W.safeURL("https://secrets@example.org/"),null);
bode.widget.state.probe="OUT";const trace=W.bodeResult({x:[10,100,1000],signals:{OUT:{db:[-1,-6,-12],phase:[-4,-20,-55]}}},"OUT");
assert.equal(W.view(p,d,bode,{bode:()=>trace}).plot.points.length,3);
for(const k of ["role","math","richText","calculation"]) assert(!W.valid({...todo,[k]:true}));
d.items.push({id:"wire",kind:"wire",points:[[0,0],[10,0]]});
const defs=new Map(p.library.map(x=>[x.id,x])),oldRef=A.connectivity(d,defs);
const noNotes={...d,items:d.items.filter(i=>!i.widget)};assert.deepEqual(oldRef,A.connectivity(noNotes,defs));
const a=C.create({replica:"a",project:p}),b=C.create({replica:"b",project:p});
const ad=copy(a.project()),bd=copy(b.project()),as=ad.documents[0].items[0].widget.state,bs=bd.documents[0].items[0].widget.state;
as.rows[0].assignee="Mira";as.rows.push({id:"alice-new",text:"Review A",done:false});bs.rows[0].done=false;bs.rows.push({id:"bob-new",text:"Review B",done:false});
ad.documents[0].items[1].widget.state.rows[0][W.keyFor(s.columns[0].id)]={kind:"literal",text:"left"};
bd.documents[0].items[1].widget.state.rows[0][W.keyFor(s.columns[1].id)]={kind:"literal",text:"right"};
const ba=a.commit(ad),bb=b.commit(bd);const touched=a.receive(bb).touched;b.receive(ba);assert(touched.has(todo.id) && touched.has(table.id));assert.equal(C.canon(a.project()),C.canon(b.project()));
const merged=a.project().documents[0].items;assert.equal(merged[0].widget.state.rows.length,3);assert.equal(merged[0].widget.state.rows[0].assignee,"Mira");assert.equal(merged[0].widget.state.rows[0].done,false);
assert.equal(merged[1].widget.state.rows[0][W.keyFor(s.columns[0].id)].text,"left");assert.equal(merged[1].widget.state.rows[0][W.keyFor(s.columns[1].id)].text,"right");
const target=copy(p);a.patch(target,touched);assert.equal(target.documents[0].items[0].widget.state.rows.length,3);
const reopened=C.create({replica:"c",snapshot:a.snapshot()});assert.equal(C.canon(reopened.project()),C.canon(a.project()));
const undo=a.undo();b.receive(undo);const undone=a.project().documents[0].items[0].widget.state.rows;
assert.deepEqual(undone.map(r=>r.id),[t.id,"bob-new"]);assert.equal(undone[0].assignee,"Alex");assert.equal(undone[0].done,false);
const red=a.redo();b.receive(red);const del=copy(a.project()),edit=copy(b.project());
del.documents[0].items[0].widget.state.rows.shift();edit.documents[0].items[0].widget.state.rows[0].text="Edited as removed";
const da=a.commit(del),eb=b.commit(edit);a.receive(eb);b.receive(da);assert.equal(C.canon(a.project()),C.canon(b.project()));
assert(!a.project().documents[0].items[0].widget.state.rows.some(r=>r.id===t.id));

// Regression tests for canvas widget drawing: fallback/invalid routing, dark-paper polarity,
// header reading order, and PDF ActualText/save-restore nesting.
function mockCtx() {
  const texts = [], ops = [], stack = [];
  const noop = () => {};
  const ctx = {
    fillStyle: "#000", strokeStyle: "#000", font: "", textAlign: "left", textBaseline: "top", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
    shadowColor: "", shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    save() { stack.push({fillStyle: this.fillStyle, strokeStyle: this.strokeStyle}); ops.push("save"); },
    restore() { const s = stack.pop(); if (s) Object.assign(this, s); ops.push("restore"); },
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arcTo: noop, arc: noop, quadraticCurveTo: noop, rect: noop, clip: noop, fill: noop, stroke: noop, setLineDash: noop,
    fillRect: noop, strokeRect: noop, translate: noop,
    measureText: s => ({width: String(s).length * 0.9}),
    beginActualText(t) { ops.push("beginActual:" + t); },
    endActualText() { ops.push("endActual"); },
    fillText(t, x, y) { texts.push({text: String(t), x, y, fill: this.fillStyle}); }
  };
  return {ctx, texts, ops};
}
for (const type of ["todo", "link", "bode"]) {
  const item = W.make(type, [0, 0]);
  const fb = W.storedFallback({...item, widget: {...item.widget, fallback: {type: "text", text: "Stored fallback for " + type}}});
  const m1 = mockCtx();
  W.draw(m1.ctx, fb, {x: 0, y: 0, w: 60, h: 30, scale: 4});
  const joined1 = m1.texts.map(t => t.text).join(" | ");
  assert(joined1.includes("Stored fallback for " + type), type + " fallback text rendered");
  assert(!joined1.includes("Add a datasheet"), type + " fallback did not fabricate link prompt");
  assert(!joined1.includes("Awaiting AC sweep"), type + " fallback did not fabricate bode prompt");
  assert(!m1.ops.some(op => op.startsWith("beginActual:☐") || op.startsWith("beginActual:☑")), type + " fallback did not draw checkboxes");

  const invalidView = W.view(p, d, {...item, text: "Invalid widget", widget: {type, state: null}});
  assert.equal(invalidView.invalid, true);
  const m2 = mockCtx();
  W.draw(m2.ctx, invalidView, {x: 0, y: 0, w: 60, h: 30, scale: 4});
  const joined2 = m2.texts.map(t => t.text).join(" | ");
  assert(joined2.includes("Widget unavailable") && joined2.includes("Invalid widget"), type + " invalid view rendered error text");
  assert(!joined2.includes("Add a datasheet") && !joined2.includes("Awaiting AC sweep"));
}
{
  const darkM = mockCtx();
  W.draw(darkM.ctx, W.view(p, d, todo), {x: 0, y: 0, w: 60, h: 24, scale: 4, theme: {paper: "#1a1c20"}});
  assert(darkM.texts.some(t => t.text === "To-do list" && t.fill === "#e8ecf1"), "dark paper uses light ink");
  const titleIdx = darkM.texts.findIndex(t => t.text === "To-do list");
  const badgeIdx = darkM.texts.findIndex(t => /^\d+\/\d+$/.test(t.text));
  assert(titleIdx >= 0 && badgeIdx > titleIdx, "header title paints before badge pill for reading order");
  // Every beginActualText/endActualText pair stays at the same save/restore nesting depth.
  let depth = 0, actualDepth = null;
  for (const op of darkM.ops) {
    if (op === "save") depth++;
    else if (op === "restore") { assert.notEqual(actualDepth, depth, "restore inside ActualText"); depth--; }
    else if (op.startsWith("beginActual:")) actualDepth = depth;
    else if (op === "endActual") { assert.equal(actualDepth, depth, "ActualText crossed save/restore boundary"); actualDepth = null; }
  }
  assert.equal(actualDepth, null);
  const shortDarkM = mockCtx();
  W.draw(shortDarkM.ctx, W.view(p, d, todo), {x: 0, y: 0, w: 60, h: 24, scale: 4, theme: {paper: "#123"}});
  assert(shortDarkM.texts.some(t => t.text === "To-do list" && t.fill === "#e8ecf1"), "3-digit dark hex paper uses light ink");
}
console.log("sheet-widgets: built-ins, circuit isolation, stable list and property merges, snapshot rejoin, personal undo and deletion passed");

// A cold flyout loads the widget runtime before it can invoke the insert command.
require("../support/async-suite.cjs")(async()=>{
  let provider, project=A.project("Notes");
  const host={project:()=>project,doc:()=>project.documents[0],edit:fn=>fn(),setTool(){},select(){},canvas:()=>null};
  const context={host,kind:"schematic",docId:host.doc().id,point:[2,4],selection:[]};
  globalThis.WafflePalette={registerProvider:(_,entries)=>{provider=entries;}};
  WaffleWidgetCatalogue.attach();
  globalThis.WaffleLazy={need:async()=>{require("../../app/packages/widgets/sheet-widget-runtime.js");return WaffleSheetWidgetRuntime;}};
  const insert=()=>provider(context).find(e=>e.key==="widget:todo").run({context});
  for (const phase of ["runtime loading","insertion pending"]) {
    const first=project, pending=insert();
    project=copy(first);
    await assert.rejects(pending,/sheet changed/,phase);
    assert.equal(first.documents[0].items.length,0);
    assert.equal(host.doc().items.length,0);
  }
  await insert();
  assert.equal(host.doc().items[0].widget.type,"todo");
});
