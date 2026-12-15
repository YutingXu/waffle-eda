"use strict";
const assert=require("node:assert/strict");
for(const f of ["model","note-fields","calculation-intent","calculation-core","query-fields"])require(require("../support/app-source-paths.cjs").appFile(f+".js"));
const F=WaffleQueryFields;
const resistor={id:"res",prefix:"R",parameters:{"Ripple":{id:"ripple",value:12,unit:"mV"},"Unspecified":7}};
const capacitor={id:"cap",prefix:"C",parameters:[{id:"f-knee",name:"Knee",value:.4,unit:"V"}]};
const project={library:[resistor,capacitor],parameters:{"Limit":{id:"project-limit",value:1,unit:"W"}}};
const schema=(kind,field,extra)=>F.describe(project,{kind,field,...extra});
for(const [kind,field,unit] of [["resistor","value","Ω"],["capacitor","Value","F"],["resistor","power","W"],["resistor","voltage","V"],
  ["resistor","tolerance","%"],["resistor","tcr","ppm/K"],["track","width","mm"],["net","length","mm"]])assert.equal(schema(kind,field).unit,unit);
const mixed=schema("part","value");assert.equal(mixed.type,"polymorphic");
assert.equal(schema("object","inPolygon").type,"boolean");
assert.deepEqual(F.complete(project,{kind:"track",prefix:"inpoly"}).map(f=>f.id),["inPolygon"]);
// Every placed schematic object offers the geometry fields: text, frames, notes, net tags and junctions.
for(const kind of ["label","textframe","note","netlabel","power","port","offsheet","junction"])
  assert.deepEqual(["x","y","rotation"].filter(id=>F.complete(project,{kind,prefix:id}).some(f=>f.id===id)),["x","y","rotation"],kind+" geometry fields");
const r={kind:"part",item:{id:"r",kind:"part",ref:"R1",value:"4k7",parameters:{Ripple:"1000 uV",Unspecified:8,TCR:"25"}},definition:resistor};
const c={kind:"part",item:{id:"c",kind:"part",ref:"C1",value:"1n"},definition:capacitor};
{ // A part's pin count is its pads on a board and its symbol pins on a sheet.
  const def={id:"u",symbol:{pins:[{number:"1"},{number:"2"}]},footprint:{pads:[{number:"1"},{number:"2"},{number:"EP"}]}};
  const u=doc=>({kind:"part",item:{id:"u",kind:"part",ref:"U1",def:"u"},definition:def,project,doc});
  const count=doc=>{const out=F.fieldValue(u(doc),"pinCount");return out.value ?? out.quantity?.value;};
  assert.equal(count({kind:"pcb"}),3,"a footprint's pads, including the exposed pad, on the board");
  assert.equal(count({kind:"schematic"}),2,"the symbol's pins on a sheet");
  const pad={kind:"pad",item:{id:"u/1",kind:"pad",number:"1"},definition:def,project,doc:{kind:"pcb"}};
  assert.equal(F.fieldValue(pad,"pinCount").ok,false,"a pad has no pin count of its own");
}
assert.equal(F.fieldValue(r,"value",mixed).quantity.value,4700);assert.equal(F.fieldValue(c,"value",mixed).quantity.value,1e-9);
const ripple=schema("part","Ripple",r);assert.equal(ripple.unit,"mV");assert.equal(ripple.owner.parameterId,"ripple");
assert.equal(F.fieldValue(r,"Ripple",ripple).quantity.value,.001);
assert.ok(Math.abs(F.fieldValue(r,"tcr",schema("resistor","tcr")).quantity.value-25e-6)<1e-18);
assert.equal(schema("part","Limit",r).source,"project");
const marked={kind:"part",item:{id:"x"},definition:capacitor};
const held=schema("part","Knee",marked);capacitor.parameters[0].name="Threshold";
capacitor.parameters.push({name:"Knee",id:"different",value:12,unit:"V"});
assert.equal(F.fieldValue(marked,"Knee",held).quantity.value,.4);
capacitor.parameters[0].name="Knee";capacitor.parameters.pop();
assert.equal(schema("part","Missing",{parameterId:"removed"}).diagnostic.code,"missing");
assert.equal(schema("part","Ripple",{...r,item:{parameters:{Ripple:{unit:"A",value:1}}}}).diagnostic.code,"declaration-conflict");
const unknown=schema("part","Unspecified",{definition:resistor});
assert.equal(unknown.type,"undeclared");assert.equal(F.fieldValue(r,"Unspecified",unknown).ok,false);
F.declare(project,unknown,"mA");assert.equal(resistor.parameters.Unspecified.value,7);
assert.equal(F.fieldValue(r,"Unspecified",schema("part","Unspecified",r)).quantity.value,.008);
const named=schema("part","Knee",{definition:capacitor});F.declare(project,named,"mV");assert.equal(capacitor.parameters[0].id,"f-knee");assert.equal(capacitor.parameters[0].value,.4);
assert.deepEqual(F.complete(project,{kind:"part",definition:resistor,allowedFields:new Set(["Ripple"])}).map(f=>f.id),["Ripple"]);
assert.equal(schema("resistor","power",{allowedFields:new Set()}).type,"unavailable");
assert.equal(F.fieldValue({kind:"part",item:{ref:"U1"}},"packageClass",schema("part","packageClass")).missing,true);
assert.throws(()=>F.declare(project,{source:"project",owner:{scope:"project",name:"__proto__"}},"mm"));
if(WaffleCalculationCore.evaluateField) {
  const compared=(kind,key,text,context={})=>F.adapt(text,schema(kind,key),context);
  assert.equal(compared("resistor","power","250m").quantity.value,.25);
  assert.equal(compared("resistor","tolerance","5").quantity.value,.05);
  assert.equal(compared("resistor","voltage","500mV").quantity.value,.5);
  assert.equal(compared("resistor","power","1 V",{span:[22,25]}).diagnostic.span[0],22);
  assert.equal(compared("resistor","power","2*2").diagnostic.code,"dimension");
  assert.equal(compared("part","value","1k").diagnostic.code,"unit-required");
  assert.equal(compared("part","value","1kΩ").quantity.value,1000);
  assert.equal(compared("bom","Qty","3 pcs").quantity.tag,"count");
  assert.equal(compared("bom","Qty","3 %").diagnostic.code,"dimension");
  assert.equal(compared("resistor","voltage","5%").diagnostic.code,"dimension");
  console.log("PASS shared scalar integration for literal prefixes, explicit dimensionless values, count and located errors");
}
console.log("PASS native field declarations, coherent SI projection, mixed families, permission filtering, custom dimensions, unverified geometry and stable IDs");
