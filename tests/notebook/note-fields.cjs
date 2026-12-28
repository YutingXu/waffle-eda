"use strict";
const assert=require("node:assert/strict");
for(const file of ["model","sch-objects","hierarchy","multichannel","undo-store","note-fields"]) require(require("../support/app-source-paths.cjs").appFile(file+".js"));
const F=WaffleNoteFields,A=Waffle,U=WaffleUndoStore, J = WaffleJournal,p=A.project("Preamp",[{id:"res",prefix:"R",value:"1k",parameters:{Tolerance:"1%",Power:"0.25 W"},description:"Thin film"}]);
const doc=p.documents[0], child=A.sheet("schematic","Outputs");p.documents.push(child);
doc.parameters=[{name:"Owner",value:"Bench"}];doc.sheet={params:{Title:"Quiet input"}};
p.parameters={Revision:"C",Current:{value:"10mA",unit:"A"}};p.signals={version:1,signals:[{id:"rail",name:"VDD",kind:"single",legs:[{nets:["CORE"]}],intent:{voltage:3.3,confirmed:"2026-01-01"}},
  {id:"unknown",name:"12V",kind:"single",legs:[{nets:["12V"]}]}]};
const r={id:"abc",kind:"part",ref:"R1",def:"res",value:"4k7",x:0,y:0,parameters:{Tolerance:"2%"}},u={id:"chip",kind:"part",ref:"U3",value:"INA",parameters:{Description:"Current sense",Offset:"10mV"}};
doc.items.push(r,u,{id:"jack",name:"Audio input",kind:"graphic",parameters:{Impedance:"10kΩ"}});
U.mark(p);U.prime();
const get=(str,b,opts)=>F.resolve(p,doc,str,b,opts);
const val=get("{R1.Value}");assert.equal(val.raw,"4k7");assert.equal(val.defaultUnit,"Ω");assert.equal(val.kind,"resistor");assert.equal(val.tolerance,"2%");assert.equal(val.toleranceSource,"placement");
assert.equal(F.key(val.binding),val.sourceId);assert.equal(get("R1").sourceId,val.sourceId); assert.equal(get("R1.Power").raw,"0.25 W"); assert.equal(get("R1.Description").text,"Thin film");
assert.equal(get("U3.Offset").raw,"10mV");assert.equal(get("U3.Value").tolerance,null);assert.equal(get("Audio input.Impedance").raw,"10kΩ");
assert.equal(get("sheet.Title").text,"Quiet input");assert.equal(get("sheet.Owner").text,"Bench");assert.equal(get("project.Revision").raw,"C");
assert.equal(get("project.Current").defaultUnit,"A");assert.equal(get("net VDD.voltage").raw,3.3);assert.equal(get("net CORE.voltage").defaultUnit,"V");assert.ok(get("net 12V.voltage").broken);
assert.equal(get("sheet.CurrentDate",null,{now:"2026-03-14T14:00:00Z"}).text,"2026-03-14");
assert.deepEqual(F.complete(p,doc,"{U3.De").map(v=>[v.expression,v.binding.itemId]),[["U3.Description","chip"],["U3.Designator","chip"]]);
assert.equal(F.altium("=Title"),"sheet.Title");assert.equal(F.altium("=CurrentDate"),"sheet.CurrentDate");
const history=[],future=[];
const m=U.mark(p);r.ref="R42";delete r.parameters.Tolerance;U.checkpoint(history,future,m);J.record(p,{doc,items:[r]});
assert.equal(get("R1.Value",val.binding).label,"R42.Value");assert.equal(get("R42").tolerance,"1%");assert.equal(get("R42").toleranceSource,"library");
const m2=U.mark(p);doc.items.splice(0,1,{...r,id:"different",ref:"R1",value:"22k"});U.checkpoint(history,future,m2);J.record(p,{doc,items:[r]});
assert.equal(get("R1").raw,"22k");assert.ok(get("R1.Value",val.binding).broken,"same name never repairs an authored ID");
U.jump(history,future,U.mark(p),-1);J.record(p);assert.equal(get("R1.Value",val.binding).raw,"4k7");U.jump(history,future,U.mark(p),-1);J.record(p);assert.equal(get("R1.Value",val.binding).label,"R1.Value");
const rebased=F.remap(val.binding,{docIds:new Map([[doc.id,"d"]]),itemIds:{abc:"new"}},true);
assert.equal(rebased.itemId,"new");assert.equal(rebased.docId,"d");assert.equal(rebased.detached,undefined);assert.ok(F.remap(val.binding,{},true).detached);
const same={...r,id:"r2",value:"2k"};child.items.push(same);U.reset();assert.equal(get("R1.Value").code,"ambiguous");assert.equal(get("Outputs::R1.Value").raw,"2k");
child.items.length=0;const s=WaffleSchObjects.make("sheetsymbol",[20,10],{sheet:child.id,name:"Repeat(OUT,1,2)"});doc.items.push(s);child.items.push({...u,id:"part-red",ref:"U4"});
const amb=get("U4.Offset");assert.equal(amb.code,"ambiguous");assert.equal(amb.candidates.length,2);
const picked=amb.candidates[1];assert.equal(get("U4.Offset",picked.binding).raw,"10mV");s.name="OUT";assert.ok(get("U4.Offset",picked.binding).broken);
p.parameters=[{id:"vref",name:"Sense",value:"10mV",unit:"V"}];
const stable=get("project.Sense");assert.equal(stable.binding.parameterId,"vref");assert.equal(stable.authoredUnit,"V");
p.parameters[0].name="Reference";p.parameters[0].value="20mV";assert.equal(get("project.Sense",stable.binding).raw,"20mV");
assert.equal(get("project.Reference").sourceId,stable.sourceId);p.parameters=[{id:"new",name:"Sense",value:"99V"}];assert.ok(get("project.Sense",stable.binding).broken);
const rail=p.signals.signals[1];rail.params={voltage:"12"};assert.equal(get("net 12V.voltage").defaultUnit,"");rail.params.voltage={value:12,unit:"V"};assert.equal(get("net 12V.voltage").authoredUnit,"V");
const special={id:"sig-strange",name:'Battery +/A::sense.1"\\a',kind:"single",legs:[],params:{voltage:{value:48,unit:"V"}}};
p.signals.signals.push(special);const formatted=F.formatSignal(special.name);assert.equal(get(formatted+".voltage").signalId,special.id);
assert.ok(F.complete(p,doc,"net").some(r=>r.expression===formatted+".voltage"));special.name="48V";assert.equal(F.formatSignal(special.name),"net 48V");assert.equal(get("net 48V.voltage").raw,48);
// The text-field index of a board opened from a folder and not yet edited (no undo baseline yet) is built once,
// not once per lookup (a redraw resolves every dynamic text), and an edit (a rename in place) is still seen.
{
  const q=A.project("Board",[{id:"cap",prefix:"C",value:"100n"}]), board=q.documents[0];
  for (let k=0; k<200; k++) board.items.push({id:"c"+k,kind:"part",ref:"C"+k,def:"cap",value:"100n",x:k,y:0});
  board.items.push({id:"label",kind:"text",text:"{C7.Value}",x:0,y:5});
  let walks=0;
  Object.defineProperty(board.items,Symbol.iterator,{configurable:true,value(){walks++;return Array.prototype.values.call(this);}});
  U.reset(q);
  assert.ok(J.isCleanFolder(q) && J.verifiedDocumentVersions(board,q),"a folder opened and not edited");
  for (let k=0; k<50; k++) { assert.equal(F.resolve(q,board,"C7.Value").raw,"100n"); F.resolveInlineText("{C7.Value}",q,board); }
  assert.ok(walks<=1,"the index of an unedited board is built at most once, not "+walks+" times");
  const target=board.items[7], before=U.mark(q);
  target.ref="C700";U.checkpoint([],[],before);J.record(q,{doc:board,items:[target]});
  assert.equal(F.resolve(q,board,"C700.Value").raw,"100n","a rename in place is seen");
  assert.ok(F.resolve(q,board,"C7.Value").broken || F.resolve(q,board,"C7.Value").code==="missing","the old name no longer resolves");
  walks=0;
  for (let k=0; k<50; k++) F.resolve(q,board,"C700.Value");
  assert.ok(walks<=1,"after the edit the index is kept by the journal's versions");
}
console.log("PASS authored values, units, field inheritance, autocomplete, stable identities, copy, channels, history and the unedited index");
