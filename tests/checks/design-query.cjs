"use strict";
const assert = require("node:assert/strict");
for (const name of ["layers","design-query-record","calculation-intent","calculation-core","note-fields","query-fields","design-query-parser",
  "design-query-geometry","design-query-context","design-query-index","design-query"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
const Q = WaffleDesignQuery, R = WaffleDesignQueryRecord;
const board = {id:"b",kind:"pcb",name:"Power",items:[
  {id:"r1",kind:"part",ref:"R1",generic:{family:"resistor"},value:"680"},
  {id:"c1",kind:"part",ref:"C1",generic:{family:"capacitor"},value:"680"},
  {id:"a",kind:"track",net:"GND",layer:"Top",width:.1999995},
  {id:"b",kind:"track",net:"gnd",layer:"Bottom",width:.3},
  {id:"u3",kind:"part",ref:"U3",x:10,y:4}
]};
const project = {id:"p",documents:[board],library:[]};
const context = Q.context(project,board);
function ok(source,ctx=context) {
  const result=Q.compile(source,ctx);
  assert.ok(result.ok,source+" "+JSON.stringify(result.diagnostics));
  return result;
}
function ids(source) { return board.items.filter(ok(source).plan.matches).map(i=>i.id); }
assert.deepEqual(ids('object where net.name = "GND"'),["a"]);
assert.deepEqual(ids('object where net.name like "GND"'),["a","b"]);
assert.deepEqual(ids('object where net.name like case "GND"'),["a"]);
assert.deepEqual(ids("resistor where value < 1k and sheet = Power"),["r1"]);
assert.deepEqual(ids("part where value < 1 kΩ"),["r1"]);
assert.deepEqual(ids("track where width < 0.2 mm"),["a"]);
const inferred=ok("track where width < 0.2");
assert.equal(inferred.hints[0].unit,"mm");
assert.strictEqual(Q.compile("part where value < 1k",context).diagnostics[0].code,"unit-required");
assert.strictEqual(Q.compile("track where width < 3 V",context).diagnostics[0].code,"dimension");
assert.deepEqual(ids('track where (width < 0.2 mm or net.name = "gnd") and not on layer Bottom'),["a"]);
assert.deepEqual(ok('track where net.name = "GND" or width < 0.4 mm').plan.indexTerms.map(t=>t.type),["kind"]);
assert.strictEqual(ok('part where not name like "*"').plan.test(board.items[0]),null);
const special='A"\\β';
for (const k of ["net","component","netclass","componentclass","diffpair","diffpairclass","signal","tag","layer","xsignal","xsignalclass"])
  assert.deepEqual(R.toSelector(R.selector(k,special)),{kind:k,value:special});
assert.throws(()=>R.create("object",{}));
assert.equal(R.valid({languageVersion:1,source:"object",bindings:[{id:"b",name:"x",span:[0,1],target:{scope:"item",itemId:1}}]}),false);
assert.throws(()=>R.create("object where legacy.query(1)"));
assert.ok(R.valid(R.selector("net","legacy.literal")));
const nearSource="pad on layer Top near origin of U3 within 2 mm";
const stable=R.create(nearSource,[{id:"occ",name:"U3",span:[32,34],target:{scope:"item",docId:"b",itemId:"u3"}}]);
const geoCalls=[];
const geo=Q.context(project,board,{geometry:{prepareNear(o){geoCalls.push(o);return {ok:true,bounds:[0,0,4,4],matches:row=>row.gap<=o.radius,dependencies:["anchor:u3"]};}}});
const near=ok(stable,geo);
assert.equal(geoCalls[0].mode,"origin");
assert.equal(geoCalls[0].anchor.id,"u3");
assert.equal(near.plan.test({kind:"pad",layer:"Top",gap:2}),true);
assert.equal(near.plan.test({kind:"pad",layer:"Top",gap:2.1}),false);
const broken=R.copy(stable);broken.bindings[0].target.itemId="deleted";
assert.equal(Q.compile(broken,geo).diagnostics[0].code,"broken-reference");
const neg=ok("pad where not near U3 within 1 mm",geo);
assert.ok(!neg.plan.indexTerms.some(t=>t.type==="spatial"));
const first=ok("track where width < rule(MinWidth)",Q.context(project,board,{ruleValue:()=>({value:.2,unit:"mm"})}));
assert.ok(first.plan.matches(board.items[2]));
assert.equal(Q.compile("track where width < rule(MinWidth)",Q.context(project,board,{ruleType:"width"})).diagnostics[0].code,"cycle");
const quantityContext=Q.context(project,board);
for(const [key,raw,cond] of [["power","200m","250m"],["voltage","3.3 V","5"],["tolerance","4%","5"],["tcr","20 ppm/K","25"]]) {
  const p=ok("resistor where "+key+" < "+cond,quantityContext);
  assert.ok(p.plan.matches({kind:"part",ref:"R7",generic:{family:"resistor"},[key]:raw}),key);
}
assert.deepEqual(ids("track where width + 0.1 mm < 0.3 mm"),["a"]);
assert.equal(ok('object where comment = "0" and comment = "00"').plan.test({kind:"track",comment:0}),null);
const dim=Q.compile("track where width < 5 V",context).diagnostics[0];
assert.deepEqual(dim.span,[20,23]);
const rs={id:"r",kind:"part",ref:"R4",generic:{family:"resistor"},value:"1k"};
const sd={id:"sheet",kind:"schematic",name:"Power",items:[rs]};
const pp={id:"part-values",library:[],documents:[sd]};
const external="resistor where value < R4.Value * 2";
const linked=R.create(external,[{id:"ref",name:"R4.Value",span:[23,31],target:{scope:"item",docId:"sheet",itemId:"r",field:"value"}}]);
rs.ref="R5";
assert.ok(ok(linked,Q.context(pp,sd)).plan.matches(rs));
const restored=sd.items;
sd.items=[{...rs,id:"different",ref:"R4"}];
assert.equal(Q.compile(linked,Q.context(pp,sd)).diagnostics[0].code,"broken-reference");
sd.items=restored;
assert.ok(ok(linked,Q.context(pp,sd)).plan.matches(rs));
const physicallyUnknown=Q.context(project,board,{geometry:{prepareNear:()=>({ok:true,matches:()=>null})}});
for(const [src,wanted,missing] of [
  ['pad where near U3 within 1 mm and false',false,false],
  ['pad where near U3 within 1 mm or true',true,false],
  ['pad where not near U3 within 1 mm',null,true],
  ['pad where name = "missing"',null,false]
]) {
  const p=ok(src,physicallyUnknown).plan,row={kind:"pad"};
  assert.strictEqual(p.test(row),wanted);
  assert.equal(!!p.requiredMissing(row),missing);
}
assert.equal(ok('pad near U3 within 2 mm on layer Top',geo).plan.ast.args[1].family,"layer");
const frozen=Q.bind(nearSource,geo,{newId:()=>"loc"});
assert.ok(frozen.ok);
assert.deepEqual(frozen.record.bindings,[{id:"loc",name:"U3",span:[32,34],target:{scope:"item",docId:"b",itemId:"u3"}}]);
assert.deepEqual(Q.bind(frozen.record,geo).record,frozen.record);
const minTrace="track where width < project.MinTrace",parameterProject={...project,parameters:{MinTrace:{id:"p-min",unit:"mm",value:"0.20"}}};
const parameter=Q.bind(minTrace,Q.context(parameterProject,board));
assert.ok(parameter.ok);
assert.deepEqual(parameter.record.bindings[0].target,{scope:"project",field:"mintrace",parameterId:"p-min"});
parameterProject.parameters.Renamed=parameterProject.parameters.MinTrace;delete parameterProject.parameters.MinTrace;
assert.ok(ok(parameter.record,Q.context(parameterProject,board)).plan.matches(board.items[2]));
assert.equal(ok("object where inPolygon").plan.matches({kind:"track",polygonId:"pour1"}),true);
assert.equal(ok("object where teardrop").plan.test({kind:"track"}),false);
assert.equal(ok("object where teardrop").plan.matches({kind:"region",groupId:"teardrop:track1"}),true);
assert.equal(ok("object where innerLayer").plan.test({kind:"via",fromLayer:"Top",toLayer:"Inner 2"}),false);
assert.equal(ok("object where multilayer").plan.test({kind:"via",fromLayer:"Top",toLayer:"Inner 2"}),true);
assert.equal(ok('object where polarity = "+"').plan.test({kind:"track"}),null);
const geometryLayers=Q.context(project,board,{geometry:{prepareNear:()=>({ok:true,basis:"courtyard",matches:row=>row.layer!=="Top"})}});
const through={kind:"pad",drill:.3,layer:"Multi"};
assert.ok(ok("pad near U3 within 1 mm",geometryLayers).plan.matches(through));
const topOnly=ok("pad near U3 within 1 mm on layer Top",geometryLayers).plan;
assert.equal(topOnly.matches(through),false);
assert.deepEqual(topOnly.measurements[0].layers,["Top"]);
assert.equal(topOnly.measurements[0].basis,"courtyard");
assert.equal(topOnly.measurements[0].anchor.id,"u3");
const branched=ok("pad where (on layer Top and near U3 within 1 mm) or (on layer Bottom and near origin of U3 within 1 mm)",geometryLayers).plan;
assert.ok(branched.matches(through));assert.deepEqual(branched.measurements.map(r=>r.layers),[["Top"],["Bottom"]]);
async function indexing() {
  const tracks=[{id:"t1",kind:"track",net:"vCc",layer:"Top",width:.2},{id:"t2",kind:"track",layer:"Bottom",width:.1},
    {id:"n",kind:"note",color:"black"}];
  const doc={id:"x",kind:"pcb",items:tracks},pr={id:"px",library:[],documents:[doc]};
  // A journal as the undo store keeps it: one step per edit, each edited row with its value before.
  let seq=1,sides=null;
  const edit=(row,change,gap=false)=>{const was=JSON.stringify(row);change(row);sides=gap ? null : [{item:row,was,now:undefined,present:true}];seq++;};
  const store={documentVersions:()=>({seq,floor:0,outer:0,pours:0,project:0,library:0,parameters:0,assembly:0,others:""}),
    recordedChanges:()=>({seq,ids:null,items:null}),recordedSides:(d,since)=>({seq,sides:since===seq-1 ? sides : null})};
  const ctx=Q.context(pr,doc,{store}),p=ok("track where width < 0.3 mm",ctx).plan;
  async function run(plan,opts={}) {
    const index=await WaffleDesignQueryIndex.documentIndex(pr,doc,ctx,plan,{project:pr,revision:seq,store});
    return plan.run(index,{...opts,revision:seq});
  }
  assert.deepEqual((await run(p)).rows.map(r=>r.id),["t1","t2"]);
  edit(tracks[0],t=>{t.width=.5;});
  const edited=await run(p);
  assert.equal(edited.checked,1);assert.equal(edited.count,tracks.filter(p.matches).length);
  edit(tracks[2],t=>{t.color="red";});
  assert.equal((await run(p)).checked,0);
  edit(tracks[0],t=>{t.width=.2;},true);
  const rebuild=await run(p);
  assert.equal(rebuild.count,2);assert.equal(rebuild.checked,2);
  assert.equal((await run(ok("track where width < 0.15 mm",ctx).plan)).checked,1);
  const nets=ok('net where name = "vCc"',ctx).plan;
  assert.equal((await run(nets)).count,1);
  edit(tracks[0],t=>{t.net="RENAMED";});
  const renamed=await run(nets);
  assert.equal(renamed.count,0);assert.equal(renamed.checked,1);
  edit(tracks[0],t=>{t.net="vCc";});
  assert.equal((await run(nets)).count,1);
  const result=await run(ok('track where net.name = "VCC"',ctx).plan,{suggestions:true});
  assert.equal(result.suggestions[0].value,"vCc");
  assert.deepEqual((await run(ok('track where net.name = "VCC" and width < 0.01 mm',ctx).plan,{suggestions:true})).suggestions,[]);
  assert.equal("item" in rebuild.rows[0],false);
  const auth={readProject:true,documentIds:new Set(["x"]),fields:new Set(["width"])};
  const authorized={project:pr,documentId:"x",revision:"live",authority:auth};
  assert.equal((await Q.count("track where width < 1 mm",authorized)).count,2);
  auth.fields.delete("width");
  assert.equal(Q.countSnapshot("track where width < 1 mm",authorized).diagnostic.code,"denied");
  let calls=0;
  const locked=Q.context(pr,doc,{authority:{readProject:false},describeField:()=>{calls++;},resolveRef:()=>{calls++;}});
  assert.equal(Q.compile("track near secret within 1 mm",locked).diagnostics[0].code,"denied");assert.equal(calls,0);
  const cancel={aborted:false};
  const stopped=await p.run({rows:tracks},{limit:1,signal:cancel,onPage:()=>{cancel.aborted=true;}});
  assert.equal(stopped.diagnostic.code,"cancelled");
  const available=new Set(["x"]);
  const restricted=Q.context(pr,doc,{authority:{documentIds:available}});
  const revoked=await ok("track",restricted).plan.run({rows:tracks},{limit:1,onPage:()=>available.clear()});
  assert.equal(revoked.diagnostic.code,"denied");
  const devices=[{id:"l1",kind:"part",ref:"D1",def:"led"},{id:"l2",kind:"part",ref:"D2",def:"led"},
    {id:"d",kind:"part",ref:"D3",def:"diode"},{id:"res",kind:"part",ref:"R7"}];
  const dd={id:"lights",kind:"schematic",items:devices},catalog={library:[{id:"led",generic:{family:"led"}},{id:"diode",generic:{family:"diode"}}],documents:[dd]};
  assert.equal((await Q.count("LED",{project:catalog,documentId:"lights",revision:1})).count,2);
}
async function repeatedPadNumbers() {
  for(const n of ["model","spatial","board-shape","viastack","rules","dfa","query"]) require(require("../support/app-source-paths.cjs").appFile(n+".js"));
  const anchor={id:"anchor",footprint:{pads:[],courtyard:[0,0,2,2]}};
  const land={number:"1",y:0,w:1,h:1,shape:"rect"};
  const probe={id:"probe",footprint:{pads:[{...land,x:6,layer:"Bottom"},{...land,x:0,layer:"Multi",drill:.3}]}};
  const doc={id:"board",kind:"pcb",items:[
    {id:"u",kind:"part",def:"anchor",ref:"U3",x:10,y:10,angle:0,layer:"Top"},
    {id:"tp",kind:"part",def:"probe",ref:"TP1",x:12.5,y:11,angle:0,layer:"Bottom"}
  ]};
  const project={id:"with-two-lands",documents:[doc],library:[anchor,probe]},defs=new Map(project.library.map(d=>[d.id,d]));
  const options={project,documentId:doc.id,defs,revision:1},ctx=Q.context(project,doc,options);
  const filterPads=WaffleQuery.run(project,doc,"IsPad",options).subs;
  assert.deepEqual(filterPads.map(p=>[p.id,p.padIndex]),[["tp/1",0],["tp/1/1",1]]);
  for(const layer of ["on layer Top ","on layer Bottom ",""]) {
    const source="pad "+layer+"near U3 within 0.1 mm",plan=ok(source,ctx).plan;
    const index=await WaffleDesignQueryIndex.documentIndex(project,doc,ctx,plan,options);
    const rows=(await plan.run(index)).rows.map(r=>r.id);
    assert.deepEqual(rows,["tp/1/1"]);
    assert.equal((await Q.count(source,options)).count,1);
    const filtered=globalThis.WaffleQueryExchange ? WaffleQuery.run(project,doc,source,options).subs :
      filterPads.filter(p=>plan.matches({...p,kind:"pad",ownerId:p.part.id}));
    assert.deepEqual(filtered.map(p=>p.id),rows);
  }
}
async function read() {
  await indexing();
  await repeatedPadNumbers();
  const chunks=[];
  const p=ok("track where width < 1 mm").plan;
  const result=await p.run({rows:board.items},{limit:1,onPage:page=>chunks.push(page)});
  assert.equal(result.count,2);assert.equal(result.rows.length,1);assert.equal(chunks[0].complete,false);assert.equal(chunks.at(-1).complete,true);
  const opts={project,documentId:"b",revision:"r1"};
  const n=await Q.count("resistor where value < 1k",opts);
  assert.equal(n.count,1);assert.equal(Q.countSnapshot("resistor where value < 1k",opts).count,1);
  assert.equal(Q.countSnapshot("resistor where value < 1k",{...opts,revision:"r2"}).complete,false);
  assert.equal((await Q.count("track",{...opts,signal:{aborted:true}})).diagnostic.code,"cancelled");
  assert.equal((await Q.count("track",{...opts,authority:{readProject:false}})).diagnostic.code,"denied");
  await coreSecurityAndFieldsRegressions();
  console.log("Native query records, field units, Boolean plans, bindings, geometry, read streaming and counts passed.");
}
async function coreSecurityAndFieldsRegressions() {
  // P0-1: Prototype-property lookups never throw TypeError.
  const protoBoard = {id:"pb",kind:"pcb",name:"Power Supply",items:[
    {id:"t1",kind:"track",net:"VCC",layer:"Top",width:.25,points:[[0,0],[3,4],[3,8]]},
    {id:"a1",kind:"graphic",net:"VCC",layer:"Top",width:.2,arc:{kind:"arc",c:[0,0],r:2,start:0,end:90,ccw:true}},
    {id:"v1",kind:"via",x:1,y:1,diameter:.6,drill:.3,fromLayer:"Top",toLayer:"Bottom"},
    {id:"v2",kind:"via",x:2,y:2,diameter:.5,layer:"Multi"},
    {id:"p1",kind:"part",ref:"U1",def:"ic",x:0,y:0,layer:"Bottom",locked:true,dnp:true,value:"LM358",parameters:{Manufacturer:"Yageo"}},
    {id:"p2",kind:"part",ref:"U2",def:"ic",x:5,y:5,layer:"Top",value:"TL072",parameters:{Manufacturer:"Murata"}},
    {id:"r1",kind:"part",ref:"R1",def:"res",x:10,y:0,generic:{family:"resistor"},value:"10k"}
  ]};
  const icDef = {id:"ic",footprint:{pads:[{id:"pad1",number:"1",x:0,y:0,w:1.2,h:.8,layer:"Top"},{id:"pad2",number:"2",x:1,y:0,w:1,h:1,drill:.4,layer:"Multi"}]}};
  const resDef = {id:"res",generic:{family:"resistor"},footprint:{pads:[{id:"rp1",number:"1",x:0,y:0,w:.5,h:.5}]}};
  const protoProject = {id:"pp",documents:[protoBoard],library:[icDef,resDef]};
  const pCtx = Q.context(protoProject,protoBoard);
  for (const src of ['track in pair class "toString"','track in tag "toString"','track in tag "constructor"']) {
    const plan = ok(src,pCtx).plan;
    assert.strictEqual(plan.matches(protoBoard.items[0]),false);
  }
  const padPart = {id:"ppart",kind:"part",ref:"U9",def:"ic",pinNets:{"1":"VCC"}};
  const term = WaffleDesignQueryContext.terminalSubjects({docId:"pb",docKind:"pcb",item:padPart,definition:icDef,component:"U9"});
  assert.equal(term[0].net,"VCC");
  const protoPinDef = {id:"icp",footprint:{pads:[{id:"pt",number:"toString",x:0,y:0,w:1,h:1}]}};
  const protoTerm = WaffleDesignQueryContext.terminalSubjects({docId:"pb",docKind:"pcb",item:{id:"px",kind:"part",ref:"UX",def:"icp",pinNets:{"1":"GND"}},definition:protoPinDef,component:"UX"});
  assert.equal(protoTerm[0].net,undefined);

  // P0-2: Field-authority checks across canonical aliases, relations, kind=net, and target.id anchors.
  const denyNet = Q.context(protoProject,protoBoard,{authority:{canReadField:f => f !== "net"}});
  assert.equal(Q.compile("net",denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where net.name = "VCC"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where NET.NAME = "VCC"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile("track where hasNet",denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in net "VCC"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in class "HighSpeed"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in signal "CLK"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in pair "DP"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in xSignal "XS"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile("track where paired",denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where signal.name = "CLK"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where polarity = "+"',denyNet).diagnostics[0].code,"denied");
  assert.equal(Q.compile("track where width < rule(MinWidth)",denyNet).diagnostics[0].code,"denied");
  const denyDes = Q.context(protoProject,protoBoard,{authority:{canReadField:f => f !== "component.designator"}});
  assert.equal(Q.compile('part where designator = "U1"',denyDes).diagnostics[0].code,"denied");
  assert.equal(Q.compile('part where ref = "U1"',denyDes).diagnostics[0].code,"denied");
  assert.equal(Q.compile('pad in component "U1"',denyDes).diagnostics[0].code,"denied");
  assert.equal(Q.compile("track where width < rule(MinWidth)",denyDes).diagnostics[0].code,"denied");
  const denyLayer = Q.context(protoProject,protoBoard,{authority:{canReadField:f => f !== "layer.name"}});
  assert.equal(Q.compile("track on layer Top",denyLayer).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where layer = "Top"',denyLayer).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track where side = "Top"',denyLayer).diagnostics[0].code,"denied");
  for (const lf of ["signalLayer","innerLayer","outerLayer","multilayer"])
    assert.equal(Q.compile("track where " + lf,denyLayer).diagnostics[0].code,"denied",lf);
  assert.equal(Q.compile("track where width < rule(MinWidth)",denyLayer).diagnostics[0].code,"denied");
  const allowWidthOnly = Q.context(protoProject,protoBoard,{authority:{fields:new Set(["width"])}});
  assert.ok(Q.compile("track where width < 1 mm",allowWidthOnly).ok);
  assert.equal(Q.compile("net",allowWidthOnly).diagnostics[0].code,"denied");
  assert.equal(Q.compile('track in net "VCC"',allowWidthOnly).diagnostics[0].code,"denied");
  // An allowlist grants signal fields only together with the net, as the canReadField deny groups do.
  const allowSignalOnly = Q.context(protoProject,protoBoard,{authority:{fields:new Set(["signal.name","polarity","paired","width"])}});
  for (const src of ['track where signal.name = "CLK"','track where polarity = "+"',"track where paired"])
    assert.equal(Q.compile(src,allowSignalOnly).diagnostics[0].code,"denied",src);
  for (const f of ["signal","signal.name","polarity","paired"]) assert.equal(allowSignalOnly.canReadField(f),false,f);
  const allowSignalAndNet = Q.context(protoProject,protoBoard,{authority:{fields:new Set(["signal.name","net"])}});
  assert.equal(allowSignalAndNet.canReadField("signal.name"),true);
  assert.ok(Q.compile('track where signal.name = "CLK"',allowSignalAndNet).ok);
  const anchorAuth = {canReadItem:id => id !== "p1",version:1};
  const anchorGeoCtx = Q.context(protoProject,protoBoard,{authority:anchorAuth,
    resolveRef:({family,name}) => family === "anchor" ? {target:{id:"p1",docId:"pb",name}} : {target:{name}},
    geometry:{prepareNear:() => ({ok:true,bounds:[0,0,1,1],matches:() => true})}});
  assert.equal(Q.compile("pad near U1 within 1 mm",anchorGeoCtx).diagnostics[0].code,"denied");
  const anchorDynamic = {canReadItem:id => anchorAllowed,version:1};
  let anchorAllowed = true;
  const anchorDynCtx = Q.context(protoProject,protoBoard,{authority:anchorDynamic,
    resolveRef:({family,name}) => family === "anchor" ? {target:{id:"p1",docId:"pb",name}} : {target:{name}},
    geometry:{prepareNear:() => ({ok:true,bounds:[0,0,1,1],matches:() => true})}});
  const anchorPlan = ok("pad near U1 within 1 mm",anchorDynCtx).plan;
  assert.equal(anchorPlan.authorized(),true);
  anchorAllowed = false;
  assert.equal(anchorPlan.authorized(),false);

  // P0-3: Documented built-in fields and 3-valued null preservation.
  assert.equal(ok('track where layer.name = "Top"',pCtx).plan.matches(protoBoard.items[0]),true);
  assert.equal(ok('part where sheet.name = "Power Supply"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where side = "Bottom"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where side = "Top"',pCtx).plan.matches(protoBoard.items[5]),true);
  assert.equal(ok("part where locked",pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok("part where not locked",pCtx).plan.matches(protoBoard.items[5]),true);
  assert.equal(ok("part where dnp and not fitted",pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok("part where fitted and not dnp",pCtx).plan.matches(protoBoard.items[5]),true);
  assert.equal(ok("via where throughHole",pCtx).plan.matches(protoBoard.items[2]),true);
  assert.equal(ok("via where not throughHole",pCtx).plan.matches(protoBoard.items[3]),true);
  assert.equal(ok("via where drill = 0.3 mm",pCtx).plan.matches(protoBoard.items[2]),true);
  assert.equal(ok("via where diameter = 0.6 mm",pCtx).plan.matches(protoBoard.items[2]),true);
  assert.equal(ok("track where length = 9 mm",pCtx).plan.matches(protoBoard.items[0]),true);
  assert.ok(ok("arc where length > 3.1 mm and length < 3.2 mm",pCtx).plan.matches(protoBoard.items[1]));
  assert.equal(ok('part where ref = "U1"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.strictEqual(ok("track where hole = 0 mm",pCtx).plan.test(protoBoard.items[0]),null);
  assert.strictEqual(ok("via where length = 0 mm",pCtx).plan.test(protoBoard.items[2]),null);
  const padRow = WaffleDesignQueryContext.terminalSubjects({docId:"pb",docKind:"pcb",item:protoBoard.items[4],definition:icDef,component:"U1"})[0];
  assert.equal(ok("pad where not throughHole and smd",pCtx).plan.matches(padRow),true);
  assert.equal(ok("pad where width = 1.2 mm and height = 0.8 mm",pCtx).plan.matches(padRow),true);
  assert.equal(ok('pad where ref = "U1"',pCtx).plan.matches(padRow),true);
  const projTrack = ok("track",pCtx).plan.projectRow(protoBoard.items[0],["layer.name","sheet.name","side","locked","length","hole"]);
  assert.equal(projTrack.fields["layer.name"],"Top");
  assert.equal(projTrack.fields["sheet.name"],"Power Supply");
  assert.equal(projTrack.fields.side,"Top");
  assert.equal(projTrack.fields.locked,false);
  assert.equal(projTrack.fields.length.magnitude,9);
  assert.equal(projTrack.fields.hole,null);

  // P0-4 & P1-B & P2: Quoted references, sheet like display name, polymorphic/undeclared text comparisons.
  assert.equal(ok('part where sheet = "Power Supply"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where sheet like "Power*"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('via where layer = "Top"',pCtx).plan.matches(protoBoard.items[2]),true);
  assert.equal(ok("pad where pin = 1",pCtx).plan.matches(padRow),true);
  assert.equal(ok('part where side = "Bottom"',pCtx).plan.matches({...protoBoard.items[5],layer:"Bottom"}),true);
  assert.equal(ok('part where value = "LM358"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where value != "LM358"',pCtx).plan.matches(protoBoard.items[5]),true);
  assert.equal(ok('part where value != "LM358"',pCtx).plan.matches(protoBoard.items[6]),true);
  assert.strictEqual(ok('part where value != "LM358"',pCtx).plan.test({id:"p-none",kind:"part",ref:"U9"}),null);
  assert.equal(ok('part where value = "10k"',pCtx).plan.matches(protoBoard.items[6]),true);
  assert.equal(ok('part where value like "10k*"',pCtx).plan.matches(protoBoard.items[6]),true);
  assert.equal(ok('part where value like "lm*"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where Manufacturer = "Yageo"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where Manufacturer like "Yag*"',pCtx).plan.matches(protoBoard.items[4]),true);
  assert.equal(ok('part where Manufacturer like case "yag*"',pCtx).plan.matches(protoBoard.items[4]),false);
  const numPart = {id:"pn",kind:"part",ref:"U8",parameters:{NumLike:"10"}};
  assert.equal(ok('part where NumLike = "10"',pCtx).plan.matches(numPart),true);
  assert.equal(ok('part where NumLike like "1*"',pCtx).plan.matches(numPart),true);
  assert.strictEqual(ok('part where NumLike = "10"',pCtx).plan.test(protoBoard.items[4]),null);
  assert.strictEqual(Q.compile("part where value < 1k",pCtx).diagnostics[0].code,"unit-required");
  const projPart = ok("part",pCtx).plan.projectRow(protoBoard.items[4],["value","Manufacturer"]);
  assert.equal(projPart.fields.value,"LM358");
  assert.equal(projPart.fields.Manufacturer,"Yageo");

  // P1-1: Exponential ReDoS fix in WaffleNoteFields.resolve (parse).
  const t0 = performance.now();
  const redos = WaffleNoteFields.resolve(protoProject,protoBoard,"net '" + "\\\\".repeat(30) + "x");
  assert.ok(performance.now() - t0 < 50);
  assert.equal(redos.field,"value");

  // P1-3: Parser & count() & case-insensitive rule() & nativeInput.
  assert.ok(Q.parse("track near U3 within 2 mm in differential pair DP1").ok);
  const notMultiRel = Q.parse("pad where not on layer Top near U3 within 2 mm");
  assert.ok(notMultiRel.ok);
  // "not" covers only the relation it precedes; the next relation joins with an implied "and".
  assert.equal(notMultiRel.ast.type,"and");
  assert.deepEqual(notMultiRel.ast.args.map(a => a.type),["not","near"]);
  assert.equal(notMultiRel.ast.args[0].arg.type,"relation");
  const notLayerPlan = ok('track where not on layer Top in net "VCC"',pCtx).plan;
  assert.equal(notLayerPlan.matches({...protoBoard.items[0],layer:"Bottom"}),true);
  assert.equal(notLayerPlan.matches(protoBoard.items[0]),false);
  assert.equal(notLayerPlan.matches({...protoBoard.items[0],layer:"Bottom",net:"GND"}),false,"not must not cover the net relation");
  assert.equal(Q.compile("track where count(via) > 0",pCtx).diagnostics[0].code,"query-incomplete");
  assert.equal(Q.compile("track where width + count(via) * 1 mm < 2 mm",pCtx).diagnostics[0].code,"query-incomplete");
  const ciRule = ok("track where width < rule(minwidth)",Q.context(protoProject,protoBoard,{ruleValue:()=>({value:.3,unit:"mm"})}));
  assert.ok(ciRule.plan.dependencies.includes("rule:MinWidth"));
  assert.equal(ciRule.plan.matches(protoBoard.items[0]),true);

  // P1-4: documentIndex without options.
  const noOptsIndex = await WaffleDesignQueryIndex.documentIndex(protoProject,protoBoard,pCtx,ok("track",pCtx).plan);
  assert.equal(noOptsIndex.lookup(WaffleDesignQueryIndex.idOf({docId:"pb",id:"t1"})).id,"t1");

  // P0-5 & P1-3: prepare loads WaffleRules even when WaffleDFA is already defined; nativeInput covers all parser kinds.
  require(require("../support/app-source-paths.cjs").appFile("packages/query/query-exchange.js"));
  for (const k of ["inductor","led","hole","layer","offsheet","powerport","graphic","room","tag","note","footprint","widget"]) {
    assert.equal(WaffleQueryExchange.nativeInput(k + " where name = \"x\""),true,k);
  }
  // Without the parser loaded (the import-rules path), singular and plural kinds still read as native.
  const savedParser = globalThis.WaffleDesignQueryParser;
  delete globalThis.WaffleDesignQueryParser;
  try {
    for (const k of savedParser.kinds) assert.equal(WaffleQueryExchange.nativeInput(k + " where name = \"x\""),true,k);
    for (const k of ["components","tracks","busentries","sheets"]) assert.equal(WaffleQueryExchange.nativeInput(k + " where name = \"x\""),true,k);
    assert.equal(WaffleQueryExchange.nativeInput("InNet('GND')"),false);
  } finally { globalThis.WaffleDesignQueryParser = savedParser; }
  const savedRules = globalThis.WaffleRules, savedDFA = globalThis.WaffleDFA, savedLazy = globalThis.WaffleLazy;
  const loadedModules = [];
  globalThis.WaffleDFA = {outlineEvidence:()=>({}),record:()=>null};
  delete globalThis.WaffleRules;
  const prevRules = WaffleKernelHost.provide("rulesEngine", null);
  globalThis.WaffleLazy = {async need(name){ loadedModules.push(name); if (name === "WaffleRules") { globalThis.WaffleRules = savedRules; WaffleKernelHost.provide("rulesEngine", savedRules); } }};
  try {
    await Q.prepare("pad near U1 within 1 mm",{project:protoProject,doc:protoBoard,
      geometry:{prepareNear:()=>({ok:true,bounds:[0,0,1,1],matches:()=>true})}});
    assert.deepEqual(loadedModules,[]);
    await Q.prepare("pad near U1 within 1 mm",Q.context(protoProject,protoBoard));
    assert.ok(loadedModules.includes("WaffleRules"));
  } finally {
    if (savedRules !== undefined) globalThis.WaffleRules = savedRules; else delete globalThis.WaffleRules;
    WaffleKernelHost.provide("rulesEngine", prevRules);
    if (savedDFA !== undefined) globalThis.WaffleDFA = savedDFA; else delete globalThis.WaffleDFA;
    if (savedLazy !== undefined) globalThis.WaffleLazy = savedLazy; else delete globalThis.WaffleLazy;
  }

  // PR 2 regression: kind: "label" is text, never aliased to "netlabel" (IsText vs IsNetLabel).
  assert.equal(WaffleDesignQueryContext.kind({kind:"label"}),"label");
  const labelSheet = {id:"ls",kind:"schematic",name:"Labels",items:[
    {id:"txt",kind:"label",x:10,y:20,text:"Rev A"},
    {id:"nl",kind:"netlabel",x:0,y:0,text:"VCC"}
  ]};
  const labelBoard = {id:"lb",kind:"pcb",name:"Silk",items:[
    {id:"plbl",kind:"label",x:0,y:0,text:"R1",layer:"Silk"}
  ]};
  const labelProj = {id:"lp",documents:[labelSheet,labelBoard],library:[]};
  assert.equal((await Q.count("label",{project:labelProj,documentId:"ls",revision:1})).count,1);
  assert.deepEqual(WaffleQuery.run(labelProj,labelSheet,"IsText").ids,["txt"]);
  assert.deepEqual(WaffleQuery.run(labelProj,labelSheet,"IsNetLabel").ids,["nl"]);
  assert.deepEqual(WaffleQuery.run(labelProj,labelBoard,"IsText").ids,["plbl"]);
  assert.deepEqual(WaffleQuery.run(labelProj,labelBoard,"IsNetLabel").ids,[]);
  // text is the stored label (Altium's IsText), textframe parses, and a note frame (Waffle.isNoteTextFrame) is also a note.
  labelSheet.items.push({id:"tf",kind:"textframe",x:0,y:0,w:20,h:10,text:"Frame"},{id:"nt",kind:"textframe",x:0,y:20,w:20,h:10,text:"Check",note:true});
  for (const [source,expected] of [["text",["txt"]],["textframe",["tf","nt"]],["note",["nt"]],["text where x > 5 mm",["txt"]]]) {
    const compiled=Q.compile(source,Q.context(labelProj,labelSheet));
    assert.ok(compiled.ok,source+" "+JSON.stringify(compiled.diagnostics));
    assert.deepEqual(labelSheet.items.filter(compiled.plan.matches).map(i=>i.id),expected,source);
    assert.equal((await Q.count(source,{project:labelProj,documentId:"ls",revision:2})).count,expected.length,source+" (indexed)");
  }
  // WaffleQuery.run (List, Filter panel) finds the same notes.
  for (const source of ["note","note where y > 1 mm"]) assert.deepEqual(WaffleQuery.run(labelProj,labelSheet,source).ids,["nt"],source+" (run)");
}
// A pad row on a turned part: rotation is the pad's world angle as the board draws it (WaffleResolvedLand.place),
// width and height its own size (Altium's pad rotation and X/Y size); a mirrored part turns its pads the other way.
{
  for (const n of ["model","pcb-appearance"]) require(require("../support/app-source-paths.cjs").appFile(n+".js"));
  const def={id:"d2",footprint:{pads:[{number:"1",x:-1,y:0,w:.9,h:.95,shape:"rect"},{number:"2",x:1,y:0,w:.9,h:.95,angle:30,shape:"rect"}]}};
  const doc={id:"pb",kind:"pcb",name:"Turned",items:[{id:"u",kind:"part",def:"d2",ref:"U1",x:10,y:10,angle:90,pinNets:{}},
    {id:"m",kind:"part",def:"d2",ref:"U2",x:20,y:10,angle:90,mirror:true,pinNets:{}}]};
  const ctx=Q.context({id:"pp",documents:[doc],library:[def]},doc), D=WaffleDesignQueryContext;
  const read=(item,key)=>[...D.projectOwner(doc,item,ctx,{terminals:true})].map(row=>D.raw(row,key,doc,ctx.defs));
  assert.deepEqual(read(doc.items[0],"rotation"),[90,120]);
  assert.deepEqual(read(doc.items[1],"rotation"),[90,60]);
  assert.deepEqual([read(doc.items[0],"width"),read(doc.items[0],"height")],[[.9,.9],[.95,.95]]);
}
// Queries as they are written: several kinds, a kind after or, relations without and, a place for what is drawn through points, parts as they are marked.
{
  const doc={id:"n",kind:"pcb",name:"N",items:[{id:"t1",kind:"track",net:"A",layer:"Top",width:.2,points:[[0,0],[10,0],[10,5]]},{id:"t2",kind:"track",net:"B",layer:"Bottom",width:.4,points:[[20,0],[30,0]]},
    {id:"v",kind:"via",net:"B",layer:"Multi",x:25,y:2,diameter:.6,drill:.3},{id:"r1",kind:"part",ref:"R1",generic:{family:"resistor"},value:"2.2R",x:4,y:4,parameters:{"Case style":"0805"}},{id:"r2",kind:"part",ref:"R2",generic:{family:"resistor"},value:"10K",x:5,y:4}]};
  const ctx=Q.context({id:"n",documents:[doc],library:[]},doc), found=source=>doc.items.filter(ok(source,ctx).plan.matches).map(i=>i.id);
  for(const [source,want] of [["track or via",["t1","t2","v"]],["track or via in net B",["t2","v"]],["track in net A or track in net B",["t1","t2"]],["track in net A or via in net B",["t1","v"]],
    ["(track in net A) or (via in net B)",["t1","v"]],["(track) and x > 12 mm",["t2"]],["track where width > 0.1 mm in net A",["t1"]],["track where x > 5 mm and x < 12 mm and y > 3 mm",["t1"]],["track where y > 6 mm",[]],["track where x = 25 mm",["t2"]],
    ["track where x2 = 10 mm and y2 = 5 mm",["t1"]],["resistor where value = 2.2 Ω",["r1"]],["resistor where value = 10 kΩ",["r2"]],['part where "Case style" = "0805"',["r1"]]])
    assert.deepEqual(found(source),want,source);
  assert.match(Q.compile("track or net in net A",ctx).diagnostics[0].message,/nets in a query of their own/);
}
require("../support/async-suite.cjs")(read);
