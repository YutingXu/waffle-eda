"use strict";
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");for(const f of ["sch-objects.js","hierarchy.js"])require(require("../support/app-source-paths.cjs").appFile(f));require("../../app/packages/translator-worker/import-link.js");
const A=Waffle,L=WaffleImportLink;
function fixture(){
  const p=A.project("Dual import",[]);p.documents=[];
  function imp(kind,name,parts,opts={}){
    const ext=kind==="pcb"?".PcbDoc":".SchDoc",d=A.sheet(kind,name);d.sourceName=name+ext;
    for(const [ref,fp,pins] of parts){
      const def={id:A.id(),name:kind==="pcb"?fp:"Symbol",prefix:"U",value:"IC",sourceName:d.sourceName};
      if(kind==="pcb")def.footprint={name:fp,shapes:[],pads:pins.map((number,i)=>({number,x:i,y:0,w:1,h:1}))};
      else {def.footprintName=fp;def.symbol={shapes:[],pins:pins.map((number,i)=>({number,x:i,y:0}))};}
      p.library.push(def);
      d.items.push({id:A.id(),kind:"part",def:def.id,ref,value:"IC",link:A.id(),pinNets:{},x:0,y:0,angle:0});
    }
    Object.assign(d,opts);p.documents.push(d);return d;
  }
  return {p,imp};
}
for(const first of ["pcb","schematic"]){
  const {p,imp}=fixture(),other=first==="pcb"?"schematic":"pcb",data=[["U1","QFN-24",["1","2"]]];
  const d1=imp(first,"First",data);L.reconcile(p,[d1]);const id=d1.items[0].link;
  const empty=L.placeholder(other,"Canvas");p.documents.push(empty);
  const d2=imp(other,"Second",data),r=L.reconcile(p,[d2]);
  assert.equal(r.linked,1);assert.deepEqual(r.removed,[empty.id]);assert.equal(d2.items[0].link,id);assert.equal(d1.items[0].link,id);
  assert.equal(L.preferred(p,other,empty.id),d2);assert.equal(L.reconcile(p,[d2]).linked,0);
  assert.doesNotThrow(()=>A.validate(p));
}
{
  const {p,imp}=fixture();
  const sc=imp("schematic","Sensors",[["U1","TSSOP",["A"]],["R1","",["1","2"]],["D1","",["P","N"]],["C1","SMD",["1","2"]],["U?","QFN",["1"]]]);
  const bd=imp("pcb","PCB",[["u1","QFN",["A"]],["r1","0603",["2","1"]],["D1","SMALL",["1","2"]],["C1","smd",["1","2",""]],["U?","QFN",["1"]]]);
  const r=L.reconcile(p,[sc,bd]);assert.equal(r.linked,2);assert.match(r.notes.join(" "),/U1/);
  assert.equal(sc.items[1].link,bd.items[1].link);assert.equal(sc.items[3].link,bd.items[3].link);
  assert.notEqual(sc.items[4].link,bd.items[4].link);
}
{
  const {p,imp}=fixture(),row=[["U1","QFN",["1"]]];
  const s1=imp("schematic","SheetA",row),s2=imp("schematic","SheetB",row),b=imp("pcb","Main",row);
  const keep=s1.items[0].link;b.items[0].link=keep;
  const r=L.reconcile(p,[s2]);assert.equal(r.linked,0);assert.equal(b.items[0].link,keep);assert.match(r.notes.join(" "),/Ambiguous/);
  s2.items[0].ref="U2";const b2=imp("pcb","NewBoard",[["U2","QFN",["1"]]]);
  s2.items[0].link=keep;assert.equal(L.reconcile(p,[b2]).linked,0);assert.notEqual(b2.items[0].link,keep);
}
{
  const {p,imp}=fixture(),old=L.placeholder("pcb","Edited");
  old.grid=.5;const blank=A.sheet("pcb","Original blank");p.documents.push(old,blank);
  const board=imp("pcb","Real",[]);assert.deepEqual(L.reconcile(p,[board]).removed,[]);
  assert.equal(L.preferred(p,"pcb"),board);assert.equal(L.preferred(p,"pcb",blank.id),blank);
  const s=imp("schematic","Other",[["R1","0603",["1","2"]]],{sourceProject:"Other"});
  const b=imp("pcb","Main",[["R1","0603",["1","2"]]],{sourceProject:"Main"});
  assert.equal(L.reconcile(p,[s,b]).linked,0);
}
{
  // Two files of a child sheet's name: the symbol opens the first, and one note names the file.
  const {p,imp}=fixture(),top=imp("schematic","Top",[]),first=imp("schematic","Child",[]),second=imp("schematic","Old",[]);
  second.sourceName="old/Child.SchDoc";
  for(const id of ["s1","s2"])top.items.push({id,kind:"sheetsymbol",x:0,y:0,w:10,h:10,name:id,entries:[],file:"Child.SchDoc"});
  const {notes}=L.reconcile(p,p.documents);
  assert.deepEqual(top.items.map(s=>s.sheet),[first.id,first.id]);
  assert.deepEqual(notes.filter(n=>/Child\.SchDoc/.test(n)),["Several sheets have the file name of a child sheet; its sheet symbols open the first · Child.SchDoc."]);
}
{
  // The Altium project's net colours take the names that the sheets spell; a colour that is there stays.
  const {p,imp}=fixture(),sheet=imp("schematic","Nets",[]),colours={GND:"#6fa8dc",main_reset:"#ff0000",ABSENT:"#00ff00"};
  ["GND","Main_Reset"].forEach((text,y)=>sheet.items.push({id:text,kind:"netlabel",x:0,y,text},{id:text+"-w",kind:"wire",points:[[0,y],[5,y]]}));
  p.netColors={GND:"#111111"};
  L.reconcile(p,[sheet],"",colours);
  assert.deepEqual(p.netColors,{GND:"#111111",Main_Reset:"#ff0000",ABSENT:"#00ff00"});
  // A colour whose net is on a sheet that comes later takes that sheet's spelling then.
  const later=imp("schematic","Later",[]);later.items.push({id:"l",kind:"netlabel",x:0,y:0,text:"Absent"},{id:"lw",kind:"wire",points:[[0,0],[5,0]]});
  L.reconcile(p,[later]);assert.deepEqual(p.netColors,{GND:"#111111",Main_Reset:"#ff0000",Absent:"#00ff00"});
  L.reconcile(p,[],"",{OTHER:"#123456"});assert.equal(p.netColors.OTHER,undefined,"an import that brings nothing brings no colours");
}
{
  // namingFile matches normalized paths before basename fallback, and basename fallback excludes files matching a below document.
  const {p,imp}=fixture(),child=imp("schematic","Block",[]),top=imp("schematic","Top",[]);
  child.sourceName="BLOCK.DSN"; top.sourceName="TOP.DSN";
  top.items.push({id:"s1",kind:"sheetsymbol",x:0,y:0,w:10,h:10,name:"B1",sheet:child.id,entries:[]});
  assert.equal(L.namingFile([child,top],[{name:"dir/BLOCK.DSN"},{name:"dir/TOP.DSN"}]).name,"dir/TOP.DSN");
  // Slash/case-normalized path match selects the exact top sheet over an earlier same-basename file.
  child.sourceName="sub/Main.DSN"; top.sourceName="root/Main.DSN";
  assert.equal(L.namingFile([child,top],[{name:"other/Main.DSN"},{name:"ROOT\\main.dsn"}]).name,"ROOT\\main.dsn");
  // Basename fallback excludes a file whose normalized path matches a child (below) document.
  top.sourceName="Main.DSN";
  assert.equal(L.namingFile([child,top],[{name:"sub\\Main.DSN"},{name:"root/Main.DSN"}]).name,"root/Main.DSN");
  // reconcile does not require/load WaffleProjectRules when doc.netScope is "global" or empty, and lazy-loads it for non-global netScope.
  assert.equal(globalThis.WaffleProjectRules,undefined,"rules not preloaded");
  top.netScope="global"; child.netScope="";
  L.reconcile(p,[child,top]);
  assert.equal(globalThis.WaffleProjectRules,undefined,"global/empty doc.netScope does not load rules");
  top.netScope="hierarchical"; child.netScope="hierarchical";
  L.reconcile(p,[child,top]);
  assert.equal(WaffleHierarchy.scopeSetting(p),"hierarchical","doc.netScope survives CommonJS reconcile");
}
console.log("PASS separate imports in either order, stable links, pin/package compatibility, ambiguous hierarchy, explicit counterpart preservation and safe placeholder cleanup");
