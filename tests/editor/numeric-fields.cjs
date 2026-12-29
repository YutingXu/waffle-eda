"use strict";
const assert=require("node:assert/strict");
for (const file of ["model","parts","source-file","format-2-codec","format-2-units","format-2-values","format-2-model","sch-objects","hierarchy","undo-store","signals","pcb-appearance","stackup","viastack","wire-edit","auto-wire","edit-selection","sch-place","pcb-edit","rules","project-rules","note-fields","calculation-intent",
  "calculation-core","query-fields","calculators","calculation-helpers","calculation-records","calculation-graph","calculation-design","calculation-actions","calculations","numeric-fields","command-bar"])
  require(require("../support/app-source-paths.cjs").appFile(file+".js"));
const N=WaffleNumericFields, mm={unit:"mm",storageUnit:"mm",nanometres:true};
{
  const project=Waffle.project("Revision lock"), doc=project.documents[0];
  assert.equal(globalThis.WaffleRevisions,undefined);
  for(const status of ["draft","released","obsolete","future"]) {
    project.revision={letter:"A",status};
    assert.equal(WaffleCalculationActions.writable(project,doc),status==="draft");
    assert.equal(N.writeAllowed(project,doc,doc),status==="draft");
  }
}
const planned=(project,at,value)=>N.validateChanges(project,[{entry:{target:{scope:"item"}},at,value}],(_,why)=>{throw Error(why);})[0].move;
{
  const A=Waffle;
  const definition={id:"one-pin",name:"Terminal",prefix:"U",symbol:{pins:[{number:"1",name:"A",x:0,y:0}],shapes:[]}};
  const project=A.project("Numeric move",[definition]), doc=project.documents[0];
  const part=A.instantiate(project,definition,[0,0]);
  const wire={id:"wire",kind:"wire",points:[[0,0],[10,0]]};
  const terminal={id:"terminal",kind:"junction",x:0,y:0};
  const branch={id:"branch",kind:"wire",points:[[8,0],[8,4]]};
  const tap={id:"tap",kind:"junction",x:8,y:0};
  doc.items.push(part,wire,terminal,branch,tap);
  const before=JSON.stringify(doc.items);
  const move=planned(project,{owner:part,object:part,doc,field:"x"},5);
  assert.equal(JSON.stringify(doc.items),before,"planning must leave the existing sheet intact");
  for(const {original,next,fields} of move)for(const field of fields){
    if(Object.hasOwn(next,field))original[field]=next[field];else delete original[field];
  }
  assert.equal(part.x,5);
  assert.deepEqual([terminal.x,terminal.y],[5,0],"the pin's junction follows the numeric move");
  assert.deepEqual(wire.points[0],[5,0]);
  assert.deepEqual(wire.points.at(-1),[10,0]);
  const nets=A.connectivity(doc,new Map([[definition.id,definition]]));
  assert.equal(nets.byWire.get(wire.id),nets.byWire.get(branch.id));
  assert.deepEqual([tap.x,tap.y],[8,0]);
  assert.deepEqual(branch.points,[[8,0],[8,4]]);
}
{
  // A field whose object a live-session peer is dragging is read-only (WaffleCollabLive.objectsBlocked).
  const project=Waffle.project("Numeric peer lock",[]), doc=project.documents[0], held={id:"held",kind:"junction",x:0,y:0};
  doc.items.push(held);
  const asked=[];
  globalThis.WaffleCollabLive={objectsBlocked:ids=>{asked.push(...ids);return ids.includes("held");}};
  try {
    assert.equal(N.writeAllowed(project,held,doc),false);
    assert.deepEqual(asked,["held"]);
    globalThis.WaffleCollabLive={objectsBlocked:()=>false};
    assert.equal(N.writeAllowed(project,held,doc),true);
  } finally { delete globalThis.WaffleCollabLive; }
}
{
  // A typed rotation keeps a power port on its pin: a half turn puts pin 1 where GND sat.
  const A=Waffle, R=WaffleParts.catalogue.find(d=>d.id==="std-r"), defs=new Map([[R.id,R]]);
  const project=A.project("Numeric turn",[R]), doc=project.documents[0], part=A.instantiate(project,R,[0,0]);
  const [a,b]=A.pins(part,R,"schematic").map(pin=>pin.at), gnd=WaffleSchObjects.make("power",b,{text:"GND"});
  doc.items.push(part,{id:"in",kind:"wire",points:[a,[a[0]-10,a[1]]]},gnd,{id:"IN",kind:"netlabel",x:a[0]-10,y:a[1],text:"IN"});
  const move=planned(project,{owner:part,object:part,doc,field:"angle"},180);
  assert.deepEqual([gnd.x,gnd.y],b,"planning leaves the sheet intact");
  for(const {original,next,fields} of move)for(const field of fields)original[field]=next[field];
  const nets=A.connectivity(doc,defs);
  assert.deepEqual([1,2].map(n=>nets.byPin.get(part.id+"/"+n)),["IN","GND"]);
  assert.ok(nets.nets.every(n=>!n.conflict));
}
async function liveBoardValues() {
  // A live value that updates later is an edit by the property writer: lands per layer follow, the hole keeps its
  // ring, a hole and its land can grow together, and a dimension attached to a part follows it.
  const A=Waffle,R=WaffleParts.catalogue.find(d=>d.id==="std-r"),project=A.project("Live board values",[R]),doc=project.documents.find(d=>d.kind==="pcb");
  doc.stackup=WaffleStackup.preset("4");
  const lands=(outer,inner)=>({Top:{w:outer,h:outer},Mid:{w:inner,h:inner},Bottom:{w:outer,h:outer}}), rings=(outer,inner)=>({Top:{diameter:outer},Mid:{diameter:inner},Bottom:{diameter:outer}});
  const pad={id:"pad",kind:"pad",x:0,y:0,w:2,h:2,drill:.8,layer:"Multi",stackMode:"tmb",padStack:lands(2,1.2)};
  const via={id:"via",kind:"via",x:9,y:0,diameter:1.6,drill:.6,layer:"Multi",stackMode:"tmb",padStack:rings(1.6,1.2)};
  const part={id:"part",kind:"part",def:R.id,ref:"R1",x:20,y:20};
  const note={id:"note",kind:"graphic",layer:"Mechanical",width:.1,points:[[22,20],[40,20]],locked:true,dimension:{type:"aligned",offset:2,refs:[{id:"part",local:[2,0],at:[22,20]},null]}};
  doc.items.push(pad,via,part,note);
  const set=async values=>{
    for(const [id,field,source] of values){
      const target={scope:"item",documentId:doc.id,itemId:id,path:[field]},r=await N.evaluate("="+source,{...(field==="angle"?{unit:"deg"}:mm),target},{project});
      N.remember(project,target,r.entry);
    }
    project.numericExpressions=A.clone(project.numericExpressions); // as read from a file: not evaluated yet
    const live=N.attachHost({project:()=>project,revision:()=>0,on:()=>{},derive:fn=>fn()});
    for(const [id,field] of values)live.inspect({scope:"item",documentId:doc.id,itemId:id,path:[field]});
    for(let n=0;n<200 && (live.queued || live.pending.size || live.batch);n++)await Promise.resolve();
    return values.map(([id,field])=>N.issue(project,{scope:"item",documentId:doc.id,itemId:id,path:[field]})?.message);
  };
  await set([["pad","w","3 mm"],["pad","h","3 mm"]]);
  assert.deepEqual([pad.w,pad.h,pad.padStack],[3,3,lands(3,1.2)]);
  assert.match((await set([["pad","drill","1.5 mm"]]))[0],/hole must fit inside the pad, with a ring on every layer/);
  assert.equal(pad.drill,.8);
  await set([["via","diameter","2.4 mm"]]);
  assert.deepEqual([via.diameter,via.padStack],[2.4,rings(2.4,1.2)]);
  assert.match((await set([["via","drill","1.4 mm"]]))[0],/smaller than the smallest land/);
  assert.equal(via.drill,.6);
  via.stackMode="simple";delete via.padStack;
  await set([["via","drill","2.6 mm"],["via","diameter","3 mm"]]);
  assert.deepEqual([via.drill,via.diameter],[2.6,3],"a hole and its land grow together");
  await set([["part","x","25 mm"],["part","angle","90 deg"]]);
  assert.deepEqual([part.x,part.angle,doc.items.find(i=>i.id==="note").dimension.refs[0].at],[25,90,[25,22]]);
  // A refused pad keeps all its values and takes nothing with it; the others in the batch change.
  const twins=["a","b"].map(id=>({id,kind:"pad",x:0,y:40,w:2,h:2,drill:.8,layer:"Multi"})),tied={...A.clone(note),id:"tied",points:[[0,40],[9,40]],dimension:{type:"aligned",offset:2,refs:[{id:"a",local:[0,0],at:[0,40]},null]}};
  doc.items.push(...twins,tied);
  const said=await set([["a","x","5 mm"],["a","drill","2 mm"],["b","x","6 mm"],["b","drill","1 mm"]]);
  assert.deepEqual(twins.map(p=>[p.x,p.drill]),[[0,.8],[6,1]]);assert.deepEqual(doc.items.find(i=>i.id==="tied").dimension.refs[0].at,[0,40]);
  assert.deepEqual(said.map(text=>/must fit inside the pad/.test(text)),[true,true,false,false]);
  // One batch walks the board's objects as often for eight live parts as for one.
  const parts=Array.from({length:9},(_,k)=>({id:"p"+k,kind:"part",def:R.id,ref:"R"+(k+10),x:k*5,y:60}));let visits=0;
  doc.items.push(...parts,{kind:"track",layer:"Top",width:.2,points:[[0,0],[1,0]],get id(){visits++;return "last";}});
  const walk=async some=>{visits=0;await set(some.map(p=>[p.id,"x",p.x+1+" mm"]));return visits;};
  const one=await walk(parts.slice(0,1));assert.ok(one>0);assert.equal(await walk(parts.slice(1)),one);
  assert.deepEqual(parts.map(p=>p.x),parts.map((_,k)=>k*5+1));
}
async function main() {
  await liveBoardValues();
  const noScan={get documents(){throw Error("A constant or local input scanned the project");}};
  const evaluate=(s,spec={})=>N.evaluate(s,spec,{project:noScan});
  assert.equal((await evaluate("10mil + 0.1mm",mm)).value,.354);
  const mil=await evaluate("10mil + 0.1mm",{...mm,unit:"mil"});
  assert.equal(mil.display,"13.94 mil"); assert.equal(mil.value,.354);
  assert.equal((await evaluate("0.6 nm",mm)).value,.000001);
  assert.equal((await evaluate("5",{...mm,unit:"mil"})).value,.127);
  assert.equal((await evaluate("2+3",mm)).diagnostic.code,"dimension");
  assert.equal((await evaluate("3.3k in E24")).value,3300);
  assert.equal((await evaluate("3.3kΩ in E24",{unit:"Ω"})).value,3300);
  assert.equal((await evaluate("47 kΩ",{unit:"Ω",textValue:true})).marking,"47 kΩ");
  assert.equal((await evaluate("1 kΩ + 1 kΩ",{unit:"Ω",textValue:true})).marking,undefined);
  assert.equal((await evaluate("抵抗 Ω",{unit:"Ω",textValue:true,allowText:true})).value,"抵抗 Ω");
  assert.equal((await evaluate("1 / 3",{})).value,1/3);
  for(const [source,unit,value,display] of [
    ["2 ea + 3 pcs","ea",5,"5 ea"],["6 ea / 3 ea","",2,"2"],["3 ea * 20 mA","mA",60,"60 mA"],
    ["1.23456789 W","W",1.23456789,"1.235 W"],["250m","W",.25,"0.25 W"],
    ["16.667%","%",16.667,"16.67 %"],["50 ppm/K","ppm/K",50,"50 ppm/K"]]){
    const result=await evaluate(source,{unit});assert.equal(result.value,value);assert.equal(result.display,display);
  }
  const typed=(source,fieldUnit)=>WaffleCalculations.fieldExpression(noScan,{source,fieldUnit}).then(r=>r.result);
  assert.equal((await typed("2 ea + 3 pcs","ea")).tag,"count");
  assert.equal((await typed("6 ea / 3 ea","")).tag,"");
  assert.equal((await typed("2 V / 2 V","ea")).diagnostic.code,"dimension");
  assert.equal((await evaluate("2.5",{integer:true})).diagnostic.code,"range");
  assert.equal((await evaluate("999 mA",{unit:"A",max:.2})).diagnostic.code,"range");
  assert.equal((await evaluate("1 V",mm)).diagnostic.code,"dimension");
  assert.deepEqual((await evaluate("= 1 V",mm)).diagnostic.span,[2,5]);
  assert.equal((await evaluate("10mil +",mm)).ok,false);
  const obj={id:"rect",width:.25,height:.1}, locals=N.geometryLocals(obj,"s");
  assert.equal((await evaluate("2*w",{...mm,locals})).value,.5);
  const target={scope:"item",documentId:"s",itemId:"rect",path:["width"]};
  assert.equal((await evaluate("=2*w",{...mm,locals,target})).diagnostic.code,"cycle");
  const rdef={id:"rdef",name:"Resistor",prefix:"R",symbol:{shapes:[],pins:[]}};
  const p=Waffle.project("Bench",[rdef]), d=p.documents[0]; d.id="s";
  const r={id:"source",kind:"part",ref:"R5",def:"rdef",value:"10k",x:1,y:2};
  const out={...r,id:"out",ref:"R7",value:"1k"};d.items.push(r,out);
  const dst={scope:"item",documentId:d.id,itemId:out.id,path:["value"]};
  const lookup=(text,prior)=>N.evaluate(text,{unit:"Ω",target:dst},{project:p,documentId:d.id,prior});
  r.parameters={Power:"250m"};
  const powerOptions={source:"R5.Power",fieldUnit:"W",documentId:d.id};
  const detail=(fields,opts=powerOptions)=>WaffleCalculations.fieldExpression(p,{...opts,authority:{canReadField:fields}});
  const closed=await detail(k=>k!=="power");
  assert.equal(closed.result.diagnostic.code,"denied");assert.equal(closed.bindings,undefined);assert.equal(closed.watches,undefined);
  const two=await detail(k=>k!=="power",{...powerOptions,source:"R5.Value * R5.Power"});
  assert.deepEqual(two.result.diagnostic.span,[11,19]);
  assert.equal((await detail(()=>true)).result.value,.25);
  assert.equal((await detail(k=>k!=="power")).result.diagnostic.code,"denied");
  let granted=true;
  const revoked=await detail(()=>granted,{...powerOptions,source:"R5.Power * count(part)",countQuery:()=>{
    granted=false;return {count:2,complete:true,status:"complete"};
  }});
  assert.equal(revoked.result.diagnostic.code,"denied");assert.equal(revoked.bindings,undefined);
  const first=await lookup("= R5.Value"); assert.equal(first.value,10000);assert.ok(first.warnings.some(w=>w.includes("tolerance unknown")));
  assert.equal(first.entry.bindings[0].target.itemId,r.id);
  N.remember(p,dst,first.entry);
  const m=WaffleFormat2Model,file=m.createManifest(p,{id:"bench-manifest",entryDocument:d.id});
  const native=m.manifest(m.parse(WaffleFormat2.serialize(file))).project;
  assert.deepEqual(native.numericExpressions,p.numericExpressions);
  r.ref="R8"; r.value="22k";
  assert.equal((await lookup("= R5.Value",first.entry)).value,22000);
  d.items.splice(d.items.indexOf(r),1,{...r,id:"replacement",ref:"R5",value:"330"});
  assert.equal((await lookup("= R5.Value",first.entry)).diagnostic.code,"missing");
  const catalog=Array.from({length:1000},(_,i)=>({...first.entry,target:{...dst,itemId:"row"+i}}));
  const open={get documents(){throw Error("Opening a saved project read document geometry");},numericExpressions:catalog};
  const host={project:()=>open,revision:()=>0,on:()=>{}};
  const state=N.attachHost(host);await Promise.resolve();
  assert.equal(state.records.size,1000);assert.equal(state.pending.size,0);assert.equal(N.stats(host).evaluations,0);
  const board=p.documents.find(doc=>doc.kind==="pcb"), via={id:"v",kind:"via",drill:.25,diameter:.5},track={id:"t",kind:"track",width:.1};
  board.items.push(via,track);
  WaffleProjectRules.edit(p,b=>{b.list.find(r=>r.type==="width").max=.45;});
  const width=p.rules.list.find(r=>r.type==="width");
  const viaDrill={scope:"item",documentId:board.id,itemId:via.id,path:["drill"]};
  const ruleMin={scope:"rule",documentId:board.id,ruleId:width.id,path:["min"]};
  const trackWidth={scope:"item",documentId:board.id,itemId:track.id,path:["width"]};
  const rows=await Promise.all([viaDrill,ruleMin,trackWidth].map(target=>N.evaluate("=.6 mm",{...mm,target},{project:p})));
  const reopened={...p,numericExpressions:JSON.parse(JSON.stringify(rows.map(r=>r.entry)))};
  const derived={project:()=>reopened,revision:()=>1,on:()=>{},derive:fn=>fn()};
  const live=N.attachHost(derived);
  for(const target of [viaDrill,ruleMin,trackWidth])live.inspect(target);
  for(let n=0;n<100 && (live.queued || live.pending.size || live.batch);n++)await Promise.resolve();
  assert.equal(via.drill,.25);assert.equal(reopened.rules.list.find(r=>r.id===width.id).min,.15);
  assert.equal(N.issue(reopened,viaDrill).code,"range");assert.equal(N.issue(reopened,ruleMin).code,"range");
  assert.equal(track.width,.6);
  const row={id:"stable-row",cell:12};out.rows=[row];
  const address={...dst,path:["rows",{id:row.id},"cell"]};
  out.rows.unshift({id:"new",cell:0}); assert.equal(N.locate(p,address).object,row);
  assert.equal(N.locate(p,{...dst,path:["__proto__","x"]}),null);
  N.remember(p,dst,null); assert.ok(!p.numericExpressions);
  const opts={project:p,documentId:d.id,countQuery:()=>({count:3,complete:true,status:"complete"})};
  assert.equal((await N.evaluate("count(part)",{unit:"ea"},opts)).value,3);
  assert.equal((await N.evaluate("count(part)",mm,opts)).diagnostic.code,"dimension");
  assert.equal((await N.evaluate("count(part)",{unit:"ea",readDesign:()=>false},opts)).diagnostic.code,"permission");
  assert.equal((await N.evaluate("count(part)",{unit:"ea"},{...opts,countQuery:()=>({count:0,complete:false})})).diagnostic.code,"query-incomplete");
  assert.equal((await N.evaluate("5 %",{unit:"%"},opts)).value,5);
  assert.ok(Math.abs((await N.evaluate("1 oz/ft²",{unit:"kg/m²"},opts)).value-.305151727273)<1e-7);
  assert.equal((await N.evaluate("50 mW/m/K",{unit:"W/m/K"},opts)).value,.05);
  assert.equal((await N.evaluate("2 ea / 2 ea",mm,opts)).ok,false);
  const unitProject=Waffle.project("Declared units",[rdef]),[unitSheet,unitBoard]=unitProject.documents;
  const resistor={...r,id:"unit-source",ref:"R1",parameters:{Bias:"2"}};
  unitSheet.items.push(resistor);unitProject.parameters={Bias:{value:"1",unit:"mm"}};
  const unitTrack={id:"unit-width",kind:"track",width:2,points:[[0,0],[1,0]],layer:"Top"};
  unitBoard.items.push(unitTrack);
  const widthTarget={scope:"item",documentId:unitBoard.id,itemId:unitTrack.id,path:["width"]};
  const fresh=()=>N.evaluate("=R1.Bias",{...mm,target:widthTarget},{project:unitProject});
  const binding=await fresh();assert.equal(binding.value,2);N.remember(unitProject,widthTarget,binding.entry);
  const U=WaffleUndoStore, J = WaffleJournal, undo=[], redo=[];
  U.reset();J.record(unitProject);
  let revision=0;
  const unitsHost={project:()=>unitProject,revision:()=>revision,derive(fn,{touched}){fn();revision++;J.record(unitProject,touched);}};
  const unitsState=N.attachHost(unitsHost);
  const settled=async()=>{for(let n=0;n<100 && (n===0 || unitsState.pending.size || unitsState.batch || unitsState.queued);n++)await Promise.resolve();};
  function edit(fn){const mark=U.mark(unitProject);fn();U.checkpoint(undo,redo,mark);revision++;J.record(unitProject);}
  edit(()=>{unitProject.parameters.Bias.unit="mil";});await settled();
  assert.equal(unitTrack.width,.0508);assert.equal((await fresh()).value,unitTrack.width);
  edit(()=>{resistor.parameters.Bias={value:"2",unit:"mm"};});await settled();
  assert.equal(unitTrack.width,2);assert.equal((await fresh()).value,unitTrack.width);
  edit(()=>{resistor.parameters.Bias="2";});await settled();
  assert.equal(unitTrack.width,.0508);assert.equal((await fresh()).value,unitTrack.width);
  const evaluations=N.stats(unitsHost).evaluations;
  edit(()=>{unitBoard.items.push({id:"unrelated",kind:"track",layer:"Top",width:.15,points:[[1,0],[2,0]]});});await settled();
  assert.equal(N.stats(unitsHost).evaluations,evaluations);
  for(const [direction,value] of [[-1,.0508],[-1,2],[1,.0508]]) {
    U.jump(undo,redo,U.mark(unitProject),direction);revision++;await settled();
    assert.equal((await fresh()).value,value);assert.equal(unitTrack.width,value);
  }
  // A calculation widget can first paint while a second surface is already opening
  // its renderer. Its provisional canvas still needs exactly one invalidation.
  let finish,joins=0,repaints=0;
  const waiting=new Promise(done=>{finish=done;});
  globalThis.WaffleLazy={pending:()=>true,need(){joins++;return waiting;}};
  globalThis.WaffleWidgetCatalogue={paint(_ctx,_item,_o,request){if(!globalThis.WaffleSheetWidgetRuntime)request("WaffleSheetWidgetRuntime");return true;}};
  globalThis.WaffleNavHost={panes:()=>[{docId:"sheet"},{docId:"board"}],docById:id=>({kind:id==="sheet"?"schematic":"pcb"}),
    invalidateDocument(id,artwork){assert.equal(id,"sheet");assert.equal(artwork,true);repaints++;}};
  const widget={id:"table",kind:"textframe",x:0,y:0,w:10,h:5,widget:{type:"table"}};
  WaffleSchObjects.draw({},widget,{scale:1});WaffleSchObjects.draw({},widget,{scale:1});
  assert.equal(joins,1);assert.equal(repaints,0);
  globalThis.WaffleSheetWidgetRuntime={};finish();await Promise.resolve();
  WaffleSchObjects.draw({},widget,{scale:1});assert.equal(repaints,1);assert.equal(joins,1);
  // Live schematic part geometry move via numeric-fields:
  // 1) deep-clones wire points so a move rejected by a locked wire leaves live wire points intact;
  // 2) runs WaffleWireEdit.finish so moving a 2-pin part onto a wire splits it cleanly.
  require("../../app/packages/schematic-authoring/wire-edit.js");
  {
    const stdR = WaffleParts.catalogue.find(d => d.id === "std-r");
    const fp = Waffle.project("SchNumericWire", [stdR]), [fsch] = fp.documents;
    fsch.grid = 1.27;
    const partA = Waffle.instantiate(fp, stdR, [15.24, 10.16]);
    const [pinA1] = Waffle.pins(partA, stdR, "schematic").map(x => x.at);
    const lockedW = {id: "nf-locked-w", kind: "wire", points: [[0, pinA1[1]], pinA1.slice()], locked: true};
    const origLockedPts = lockedW.points.map(q => q.slice());
    const partB = Waffle.instantiate(fp, stdR, [15.24, 25.4]);
    const splitW = {id: "nf-split-w", kind: "wire", points: [[0, 0], [30.48, 0]]};
    const refPart = Waffle.instantiate(fp, stdR, [0, 40]); refPart.ref = "R99"; refPart.parameters = {TargetY: {value: "10", unit: "mm"}};
    fsch.items.push(partA, lockedW, partB, splitW, refPart);
    const tA = {scope: "item", documentId: fsch.id, itemId: partA.id, path: ["y"]};
    const tB = {scope: "item", documentId: fsch.id, itemId: partB.id, path: ["y"]};
    const bA = await N.evaluate("=R99.TargetY", {...mm, target: tA}, {project: fp});
    const bB = await N.evaluate("=R99.TargetY", {...mm, target: tB}, {project: fp});
    assert.ok(bA.ok && bB.ok, "numeric expressions evaluate cleanly");
    N.remember(fp, tA, bA.entry); N.remember(fp, tB, bB.entry);
    U.reset(); J.record(fp);
    let rev = 0;
    const fh = {project: () => fp, revision: () => rev, derive(fn, {touched}) { fn(); rev++; J.record(fp, touched); }};
    const fs = N.attachHost(fh);
    const settleF = async () => { for (let n = 0; n < 100 && (n === 0 || fs.pending.size || fs.batch || fs.queued); n++) await Promise.resolve(); };
    refPart.parameters.TargetY = {value: "0", unit: "mm"}; rev++; J.record(fp);
    await settleF();
    assert.deepEqual(lockedW.points, origLockedPts, "rejected move (locked attached wire) must not mutate live wire points");
    assert.equal(partA.y, 10.16, "part with locked attached wire did not move");
    assert.equal(partB.y, 0, "unlocked part moved onto wire");
    const fConn = Waffle.connectivity(fsch, new Map(fp.library.map(d => [d.id, d])));
    assert.notEqual(fConn.byPin.get(partB.id + "/1"), fConn.byPin.get(partB.id + "/2"), "numeric-fields move splits wire under 2-pin part");
  }
  console.log("PASS numeric fields: mixed units, SI grid, dimension errors, full precision, domain limits, local geometry, identity and tolerance.");
}
require("../support/async-suite.cjs")(main);
