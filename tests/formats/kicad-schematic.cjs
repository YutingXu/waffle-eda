"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),cp=require("node:child_process");
for(const module of ["i18n","keymap","model","parts","sch-objects","hierarchy","sexpr","import-link","import-kicad","kicad-export","kicad-schematic"])require(require("../support/app-source-paths.cjs").appFile(module+".js"));
const A=Waffle,K=WaffleKiCadSchematic;
const child=(node,key)=>node.find(i=>Array.isArray(i)&&i[0]===key);
const children=(node,key)=>node.filter(i=>Array.isArray(i)&&i[0]===key);
const key=p=>p.map(v=>Math.round(v*10000)).join(",");
const at=node=>child(node,"at").slice(1).map(Number);
// A placed symbol names its lib_symbols entry by lib_name when it has one (an edited copy), else by lib_id.
const libOf=node=>(child(node,"lib_name")||child(node,"lib_id"))[1];
function parse(source){
  const root=[],stack=[root];
  for(const token of source.match(/\(|\)|"(?:\\.|[^"\\])*"|[^\s()]+/g)){
    if(token==="("){const node=[];stack.at(-1).push(node);stack.push(node);}
    else if(token===")"){assert.ok(stack.length>1);stack.pop();}
    else stack.at(-1).push(token.startsWith('"')?JSON.parse(token):token);
  }
  assert.equal(stack.length,1);assert.equal(root.length,1);return root[0];
}
function verify(project,doc,dir){
  const defMap=new Map(project.library.map(d=>[d.id,d])),net=A.connectivity(doc,defMap);
  const before=JSON.stringify(project),out=K.exportSheet(project,doc);
  assert.equal(before,JSON.stringify(project));assert.equal(K.exportSheet(project,doc.id).content,out.content);
  const root=parse(out.content);assert.equal(root[0],"kicad_sch");
  const symbolDefs=new Map(children(child(root,"lib_symbols"),"symbol").map(d=>[d[1],d]));
  const placements=children(root,"symbol"),byUuid=new Map(placements.map(i=>[child(i,"uuid")[1],i]));
  const parents=new Map(),find=x=>{while(parents.has(x))x=parents.get(x);return x;},join=(a,b)=>{a=find(a);b=find(b);if(a!==b)parents.set(a,b);};
  for(const wire of children(root,"wire")){
    const xy=children(child(wire,"pts"),"xy").map(p=>key(p.slice(1).map(Number)));
    assert.equal(xy.length,2);join(...xy);
  }
  const labelAt=new Map();
  for(const label of children(root,"label")){
    const p=key(at(label).slice(0,2));
    if(labelAt.has(label[1]))join(labelAt.get(label[1]),p);
    labelAt.set(label[1],p);
  }
  // KiCad joins hidden power_in pins globally by pin name.
  for(const instance of placements){
    const lib=symbolDefs.get(libOf(instance)); if(!lib)continue;
    const [x,y,angle]=at(instance),a=angle*Math.PI/180;
    for(const pin of children(lib,"symbol").flatMap(section=>children(section,"pin"))){
      if(pin[1]!=="power_in"||!pin.includes("hide"))continue;
      const pname=child(pin,"name")?.[1]; if(!pname||pname==="~")continue;
      const [u,v]=at(pin),p=key([x+u*Math.cos(a)-v*Math.sin(a),y-u*Math.sin(a)-v*Math.cos(a)]);
      if(labelAt.has(pname))join(labelAt.get(pname),p); else labelAt.set(pname,p);
    }
  }
  const actual=[],wanted=[];
  const wantWorld=p=>p.map((v,i)=>Math.round((v+out.offset[i])*10000)/10000);
  for(const item of doc.items.filter(i=>i.kind==="part"&&defMap.get(i.def)?.symbol)){
    const uuid=WaffleKiCad.symbolUuid(doc,item),instance=byUuid.get(uuid);assert.ok(instance);
    const lib=symbolDefs.get(libOf(instance));assert.ok(lib);
    const props=Object.fromEntries(children(instance,"property").map(([_,k,v])=>[k,v]));assert.equal(props.Reference,item.ref);assert.equal(props.Value,item.value);
    const [x,y,angle]=at(instance),a=angle*Math.PI/180;
    assert.ok(x>=0&&y>=0);assert.ok([0,90,180,270].includes(angle));
    const pins=children(lib,"symbol").flatMap(unit=>children(unit,"pin")),source=A.pins(item,defMap.get(item.def),"schematic").filter(p=>p.number);
    assert.equal(source.length,pins.length);assert.equal(source.length,children(instance,"pin").length);
    for(const [n,pin] of pins.entries()){
      const [u,v]=at(pin),p=key([x+u*Math.cos(a)-v*Math.sin(a),y-u*Math.sin(a)-v*Math.cos(a)]);
      assert.equal(child(pin,"number")[1],source[n].number);
      const world=wantWorld(source[n].at);assert.equal(p,key(world),"world pin "+item.ref+"."+source[n].number);
      const pinId=item.id+"/"+source[n].number;
      wanted.push(net.byPin.get(pinId)||"isolated/"+pinId);actual.push(find(p));
      if(labelAt.has(wanted.at(-1)))assert.equal(find(p),find(labelAt.get(wanted.at(-1))),"named pin net "+pinId);
    }
    const proj=child(child(instance,"instances"),"project"),instancePath=child(proj,"path");
    assert.equal(instancePath[1],"/"+child(root,"uuid")[1]);assert.equal(child(instancePath,"reference")[1],item.ref);
  }
  for(let i=0;i<wanted.length;i++)for(let j=i+1;j<wanted.length;j++)assert.equal(actual[i]===actual[j],wanted[i]===wanted[j],"pin-net partition "+i+" "+j);
  const ids=[...out.content.matchAll(/\(uuid ([0-9a-f-]+)\)/g)].map(m=>m[1]);assert.equal(new Set(ids).size,ids.length);
  const file=path.join(dir,out.name);fs.writeFileSync(file,out.content);
  if(process.env.KICAD_CLI){
    const result=cp.spawnSync(process.env.KICAD_CLI,["sch","export","netlist","--format","kicadxml","-o",file+".xml",file],{encoding:"utf8"});
    assert.equal(result.status,0,result.stderr||result.error?.message);assert.ok(fs.statSync(file+".xml").size>0);
  }
  return {out,root};
}
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"atrium-sch-"));
try{
  const demo=WaffleParts.example(),doc=demo.documents[0],{out}=verify(demo,doc,dir);
  assert.deepEqual(out.counts,{symbols:7,pins:18,wires:17,junctions:2,labels:11,graphics:0,librarySymbols:7});
  const board=parse(WaffleKiCad.exportBoard(demo,demo.documents[1]).content);
  const footprints=children(board,"footprint");
  for(const item of doc.items.filter(i=>i.kind==="part")){
    const footprint=footprints.find(f=>children(f,"fp_text").some(t=>t[1]==="reference"&&t[2]===item.ref));
    assert.equal(child(footprint,"path")[1],"/"+WaffleKiCad.symbolUuid(doc,item));
  }
  const p=A.project('Rotated "project"',WaffleParts.catalogue),s=p.documents[0];s.name="Geometry";
  const add=(id,kind,props)=>s.items.push({id,kind,...props});
  for(const [j,angle] of [0,90,180,270,37].entries()){
    const part={id:"p"+j,kind:"part",def:"std-c",ref:"C"+(j+1),value:"test",angle,x:-40+j*10.000067,y:-17.000037,refAt:[-2,-3],showValue:false};
    s.items.push(part);
    const pin=A.pins(part,p.library[1],"schematic")[1];
    add("w"+j,"wire",{points:[pin.at,[pin.at[0]+1,pin.at[1]+2]],net:"N_"+j});
  }
  add("h","wire",{points:[[-50,-5],[-20,-5]],net:"H"});add("v","wire",{points:[[-35,-8],[-35,0]],net:"V"});
  add("branch","wire",{points:[[-22,-5],[-22,-2]]});add("l","netlabel",{x:-40,y:-5,text:"H"});
  add("caption","label",{x:-46,y:-6,text:'Quote " and slash \\',size:1.6});
  add("art","graphic",{points:[[-48,-8],[-46,-8],[-47,-7]],closed:true,fill:true});
  s.notes=["Unsupported hierarchical sheet entry from source."];
  const extra=verify(p,s,dir);
  assert.ok(extra.out.diagnostics.some(s=>/Non-cardinal/.test(s)));assert.ok(extra.out.diagnostics.includes(s.notes[0]));
  assert.equal(extra.out.counts.junctions,1);assert.equal(extra.out.counts.labels,8);
  const x=extra.out.offset[0]-35,y=extra.out.offset[1]-5;
  assert.ok(children(extra.root,"wire").every(w=>children(child(w,"pts"),"xy").every(xy=>key(xy.slice(1).map(Number))!==key([x,y]))),"bare crossing stays separate");
  assert.equal(children(extra.root,"text")[0][1],'Quote " and slash \\');
  {
    // A collinear pass-through vertex is not a connection (Waffle.wireVertices), so the export must not
    // split or join wires there: re-importing gives Waffle's own connectivity.
    const nets=(project,doc)=>{
      const defs=new Map(project.library.map(d=>[d.id,d])),c=A.connectivity(doc,defs),groups=new Map();
      for(const i of doc.items)if(i.kind==="part")for(const pin of A.pins(i,defs.get(i.def),"schematic")){
        const n=c.byPin.get(i.id+"/"+pin.number);if(n!=null){if(!groups.has(n))groups.set(n,[]);groups.get(n).push(i.ref+"."+pin.number);}
      }
      return {pins:[...groups.values()].map(g=>g.sort().join(" ")).sort(),named:c.nets.filter(n=>!c.autoNames.has(n.name)).map(n=>n.name+(n.conflict?"!":"")).sort()};
    };
    const roundTrip=(project,doc,why)=>{
      const out=K.exportSheet(project,doc),back=WaffleKiCadImport.readSheet(out.name,out.content);
      assert.deepEqual(nets(back,back.documents[0]),nets(project,doc),why);
      return out;
    };
    const cross=A.project("Collinear crossing",[]),cs=cross.documents[0];
    cs.items.push({id:"h",kind:"wire",points:[[0,0],[5.08,0],[10.16,0]]},{id:"v",kind:"wire",points:[[5.08,-5.08],[5.08,0],[5.08,5.08]]},
      {id:"a",kind:"netlabel",x:0,y:0,text:"NET_A"},{id:"b",kind:"netlabel",x:5.08,y:-5.08,text:"NET_B"});
    assert.equal(roundTrip(cross,cs,"collinear crossing stays two nets").counts.junctions,0);
    const conflict=()=>K.exportSheet(cross,cs).diagnostics.some(m=>/conflicting source labels/.test(m));
    assert.equal(conflict(),false,"two labels on two nets agree");
    cs.items.push({id:"c",kind:"netlabel",x:10.16,y:0,text:"NET_C"});
    assert.equal(conflict(),true,"two labels on one net are reported");
    {
      // A symbol read from KiCad keeps its own Footprint field where the source board places another footprint
      // (navien: D5's symbol names PIPE-2, its footprint is PIPE-1), as Waffle's netlist and BOM read it.
      const ex=WaffleParts.example(),sheet=ex.documents.find(d=>d.kind==="schematic"),r1=sheet.items.find(i=>i.ref==="R1");
      const own={...ex.library.find(d=>d.id===r1.def),id:"kicad-r",footprint:undefined,footprintName:"R_Own",sourceName:"ex.kicad_sch"};
      ex.library.push(own);r1.def=own.id;
      const field=children(parse(K.exportSheet(ex,sheet).content),"symbol").find(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&v==="R1"));
      assert.equal(children(field,"property").find(([,k])=>k==="Footprint")[2],"Waffle:R_Own","a KiCad symbol's own footprint is written");
      // Two definitions with one name drawn differently (an edited copy of a library symbol in KiCad) are placed
      // by lib_name, so read back both keep the name (navien: D1 came back as LED_RKGB_2).
      const twin={...own,id:"kicad-r-2",symbol:{...own.symbol,pins:own.symbol.pins.map((q,k)=>k?q:{...q,name:"OTHER"})}};
      ex.library.push(twin);sheet.items.find(i=>i.ref==="R2").def=twin.id;
      const out=K.exportSheet(ex,sheet),back=WaffleKiCadImport.readSheet(out.name,out.content),names=new Map(back.library.map(d=>[d.id,d.name]));
      assert.deepEqual(back.documents[0].items.filter(i=>/^R[12]$/.test(i.ref)).map(i=>i.ref+" "+names.get(i.def)).sort(),["R1 "+own.name,"R2 "+own.name],"variants keep their definition's name");
      // One drawn as the first is that one, whatever its footprint.
      const same={...own,id:"kicad-r-3",footprintName:"R_Third"},third={...sheet.items.find(i=>i.ref==="R1"),id:"r-third",ref:"R3",link:"r-third",def:same.id};
      ex.library.push(same);third.x+=50.8;sheet.items.push(third);
      assert.equal(K.exportSheet(ex,sheet).counts.librarySymbols,out.counts.librarySymbols,"definitions drawn alike share one library symbol");
    }
    {
      // A net class directive on a wire or a label (import-kicad.js netClassDirectives) is written as a KiCad
      // netclass_flag and read back onto the same wire or label.
      const tagged=A.project("Net class directives",[]),ts=tagged.documents[0];
      ts.items.push({id:"w",kind:"wire",points:[[0,0],[10.16,0]],netClass:"Power"},{id:"n",kind:"netlabel",x:0,y:10.16,text:"VBUS",netClass:"Power,USB"},
        {id:"w2",kind:"wire",points:[[0,20.32],[10.16,20.32]]});
      const cycle=(project,doc)=>{const out=K.exportSheet(project,doc),back=WaffleKiCadImport.readSheet(out.name,out.content);return {back,doc:back.documents[0]};};
      const tags=doc=>doc.items.filter(i=>i.netClass).map(i=>[i.kind,i.netClass,...(i.kind==="wire"?i.points.flat():[])]).sort();
      const once=cycle(tagged,ts),twice=cycle(once.back,once.doc);
      assert.deepEqual(tags(once.doc).map(t=>t.slice(0,2)),[["netlabel","Power,USB"],["wire","Power"]],"directives come back on their wire and label");
      assert.deepEqual(tags(twice.doc),tags(once.doc),"a sheet with directives read back keeps them where they were");
    }
    const turned=WaffleParts.example(),ts=turned.documents[0],u1=ts.items.find(i=>i.ref==="U1"),tdefs=new Map(turned.library.map(d=>[d.id,d]));
    A.transformPart(ts,u1,tdefs.get(u1.def),{angle:((u1.angle||0)+180)%360},undefined,{defs:tdefs});
    roundTrip(turned,ts,"example with U1 turned 180 degrees keeps its nets");
    verify(turned,ts,dir);
    {
      // #380: a compile mask takes the objects inside it out of connectivity (Altium Compile Mask). KiCad has
      // none, so a masked part, wire, label or power port written live joined the nets around it on re-import
      // (garganturam: masked parts and power ports joined VDD and GND).
      const M=require("../support/compile-mask.cjs"),m=M.maskedSheet();
      assert.deepEqual([...WaffleSchObjects.maskedIds(m.doc,m.defs)].sort(),m.masked,"the mask covers R3 and the objects on it");
      const out=K.exportSheet(m.project,m.doc),back=WaffleKiCadImport.readSheet(out.name,out.content);
      assert.deepEqual(M.nets(back,back.documents[0]),M.nets(m.project,m.doc),"masked objects stay out of the re-imported nets");
      // Nothing electrical lies inside the mask: no wire, junction, label, port, No ERC or power symbol.
      const root=parse(out.content),[ox,oy]=out.offset,[x0,y0,x1,y1]=m.rect;
      const inside=([x,y])=>x>x0+ox+1e-6&&x<x1+ox-1e-6&&y>y0+oy+1e-6&&y<y1+oy-1e-6;
      const xys=node=>children(child(node,"pts"),"xy").map(p=>p.slice(1).map(Number));
      assert.deepEqual(children(root,"wire").filter(w=>xys(w).every(inside)).length,0,"no KiCad wire inside the mask");
      for(const kind of ["junction","label","global_label","hierarchical_label","no_connect"])
        assert.deepEqual(children(root,kind).filter(n=>inside(at(n))).map(n=>n[1]),[],"no "+kind+" inside the mask");
      const placed=children(root,"symbol"),ref=r=>placed.find(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&v===r));
      assert.deepEqual(placed.filter(i=>/^"?Atrium_Power:/.test(child(i,"lib_id")[1])&&inside(at(i))).length,0,"no power symbol inside the mask");
      // R3 is a pinless symbol off the BOM and board; its library symbol has no pins either.
      const r3=ref("R3"),lib=children(child(root,"lib_symbols"),"symbol").find(d=>d[1]===libOf(r3));
      const sim=children(r3,"property").find(p=>p[1]==="Sim.Enable");
      assert.deepEqual([children(r3,"pin").length,child(r3,"in_bom"),child(r3,"on_board"),sim?.[2],JSON.stringify(lib).includes('"pin"')],
        [0,["in_bom","no"],["on_board","no"],"0",false],"R3 has no pins and is off the BOM, board and simulation");
      assert.ok(!children(ref("R2"),"property").some(p=>p[1]==="Sim.Enable"),"a live part stays in simulation");
      assert.deepEqual(children(ref("R2"),"pin").length,2,"a live part keeps its pins");
      // The mask is a dashed outline with its caption; the masked wire and labels are drawn.
      const dashed=children(root,"polyline").filter(n=>child(child(n,"stroke"),"type")?.[1]==="dash");
      assert.deepEqual(dashed.map(n=>xys(n).length),[5],"one dashed outline, the mask");
      const texts=children(root,"text").map(t=>t[1]);
      for(const t of ["Not fitted","NET_A","GND","NET_C"])assert.ok(texts.includes(t),"drawn as text: "+t);
      assert.ok(children(root,"polyline").some(n=>xys(n).length===2&&xys(n).every(inside)),"the masked stub is drawn");
    }
    {
      // A masked sheet symbol is a sheet without pins: KiCad still loads its child sheet, whose parts Waffle
      // compiles, and only the entries are drawn. Written as a rectangle, every part on the child was lost.
      const M=require("../support/compile-mask.cjs"),h=M.maskedHierarchy();
      const out=K.exportSheet(h.project,h.parent),root=parse(out.content),sheets=children(root,"sheet");
      assert.deepEqual(sheets.map(n=>[children(n,"property").find(p=>p[1]==="Sheetfile")?.[2],children(n,"pin").length]),[["Sub.kicad_sch",0]],"S1 is a sheet of Sub without pins");
      const texts=children(root,"text").map(t=>t[1]);
      assert.ok(texts.includes("SIGA")&&texts.includes("SIGB"),"its entries are drawn");
      assert.ok(out.diagnostics.some(d=>/without its entries.*child sheet is still compiled/.test(d)),out.diagnostics.join("\n"));
      const back=WaffleKiCadImport.readSheet(out.name,out.content);
      assert.deepEqual(back.documents[0].items.filter(i=>i.kind==="sheetsymbol").map(i=>[i.name,(i.entries||[]).length]),[["Sub",0]],"KiCad reads back a sheet with no entries");
    }
    {
      // One unit of a two-unit part masked: both units come from one library symbol without the masked
      // unit's pins, and the part stays on the BOM, board and in simulation while a unit is live.
      const M=require("../support/compile-mask.cjs"),u=M.maskedUnits();
      const out=K.exportSheet(u.project,u.doc),root=parse(out.content);
      const units=children(root,"symbol").filter(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&v==="U1"));
      const ids=[...new Set(units.map(i=>libOf(i)))],lib=children(child(root,"lib_symbols"),"symbol").find(d=>d[1]===ids[0]);
      const pins=JSON.stringify(lib).match(/\["number","[^"]*"/g)?.map(x=>x.split('"')[3]).sort();
      assert.deepEqual([units.length,ids.length,pins],[2,1,["1","2"]],"U1: two units of one symbol with pins 1 and 2");
      assert.deepEqual(units.map(i=>[child(i,"in_bom")[1],child(i,"on_board")[1],children(i,"property").some(p=>p[1]==="Sim.Enable")]),[["yes","yes",false],["yes","yes",false]],"U1 stays on the BOM and board");
      const back=WaffleKiCadImport.readSheet(out.name,out.content);
      assert.deepEqual(M.nets(back,back.documents[0]),M.nets(u.project,u.doc),"the masked unit's pins stay out of the re-imported nets");
      // With the masked unit on a sheet of its own, each sheet's file still agrees on U1.
      const split=M.maskedUnits({split:true});
      for(const sheet of split.project.documents.filter(d=>d.kind==="schematic")){
        const r=parse(K.exportSheet(split.project,sheet).content),u1=children(r,"symbol").find(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&v==="U1"));
        const def=children(child(r,"lib_symbols"),"symbol").find(d=>d[1]===libOf(u1));
        assert.deepEqual([child(u1,"in_bom")[1],JSON.stringify(def).match(/\["number","[^"]*"/g)?.map(x=>x.split('"')[3]).sort()],["yes",["1","2"]],sheet.name+": U1 as on the other sheet");
      }
      // The pins each unit of a library symbol has, by unit (KiCad names a unit's symbol <name>_<unit>_<style>).
      const byUnit=lib=>Object.fromEntries(children(lib,"symbol").map(u=>[u[1].split("_").at(-2),children(u,"pin").map(n=>child(n,"number")[1]).sort()]).filter(([,p])=>p.length));
      // Hidden power pins every unit shares stay connected through the live unit, and the masked unit has no pin
      // at all, so KiCad compiles one U1 from one library symbol, with pins 1, 2, 5 and 6, whichever unit is masked.
      for(const masked of ["u1b","u1a"]){
        const sh=M.maskedUnits({shared:true}),sheet=sh.doc;
        if(masked==="u1a"){const box=sheet.items.find(i=>i.id==="m"),a=sheet.items.find(i=>i.id==="u1a"),b=sheet.items.find(i=>i.id==="u1b");box.y+=a.y-b.y;}
        const r=parse(K.exportSheet(sh.project,sheet).content),u1=children(r,"symbol").filter(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&v==="U1"));
        const libs=[...new Set(u1.map(i=>libOf(i)))],def=children(child(r,"lib_symbols"),"symbol").find(d=>d[1]===libs[0]);
        assert.deepEqual([libs.length,byUnit(def)],[1,masked==="u1b"?{1:["1","2","5","6"]}:{2:["3","4","5","6"]}],masked+" masked: one symbol, the shared pins on the live unit");
        const back=WaffleKiCadImport.readSheet("Shared.kicad_sch",K.exportSheet(sh.project,sheet).content);
        assert.deepEqual(M.nets(back,back.documents[0]),M.nets(sh.project,sheet),masked+" masked: KiCad's nets are Waffle's");
      }
      // An unannotated U? is a part of its own: masking one leaves the other's pins as they are.
      const loose=M.maskedUnits();
      for(const i of loose.doc.items)if(i.ref==="U1")i.ref="U?";
      const lr=parse(K.exportSheet(loose.project,loose.doc).content),lu=children(lr,"symbol").filter(i=>children(i,"property").some(([,k,v])=>k==="Reference"&&/^U/.test(v)));
      const pinsOf=i=>byUnit(children(child(lr,"lib_symbols"),"symbol").find(d=>d[1]===libOf(i)));
      assert.deepEqual(lu.map(i=>[child(i,"unit")[1],pinsOf(i),child(i,"in_bom")[1]]),[["1",{1:["1","2"],2:["3","4"]},"yes"],["2",{},"no"]],"U? units are parts of their own");
    }
  }
  {
    const pwr=A.project("PowerPin"), ps=pwr.documents[0];
    pwr.library.push({id:"reg",name:"REG",prefix:"U",value:"LDO",symbol:{shapes:[],pins:[
      {x:-2.54,y:0,number:"1",name:"VIN",electrical:7},
      {x:2.54,y:0,number:"2",name:"VOUT",electrical:2}]},footprint:null});
    ps.items.push({id:"u1",kind:"part",def:"reg",ref:"U1",value:"LDO",x:0,y:0,angle:0});
    const res=verify(pwr,ps,dir), sym=children(child(res.root,"lib_symbols"),"symbol")[0], unit=children(sym,"symbol")[0];
    const pins=children(unit,"pin"), vin=pins.find(n=>child(n,"number")[1]==="1"), vout=pins.find(n=>child(n,"number")[1]==="2");
    assert.equal(vin[1],"power_in");assert.equal(vout[1],"output");
    assert.ok(!res.out.diagnostics.some(d=>/unspecified/.test(d)));
  }
  {
    // Hidden power pins connect implicitly to their pin name; when explicitly wired to a different net,
    // KiCad must write them as passive so KiCad does not join them to the global net named after the pin.
    const pwr=A.project("HiddenPower"), ps=pwr.documents[0];
    pwr.library.push({id:"ldo",name:"LDO",prefix:"U",value:"LDO",symbol:{shapes:[],pins:[
      {x:-2.54,y:0,number:"1",name:"VIN",electrical:7,hidden:true},
      {x:0,y:2.54,number:"2",name:"VDD",electrical:7,hidden:true},
      {x:2.54,y:0,number:"3",name:"VOUT",electrical:7}]},footprint:null});
    ps.items.push({id:"u1",kind:"part",def:"ldo",ref:"U1",value:"LDO",x:0,y:0,angle:0},
      {id:"u2",kind:"part",def:"ldo",ref:"U2",value:"LDO",x:20,y:0,angle:0});
    const defs=new Map(pwr.library.map(d=>[d.id,d])), pinAt=(id,n)=>A.pins(ps.items.find(i=>i.id===id),defs.get("ldo"),"schematic").find(q=>q.number===n).at;
    // U1: VIN wired to +5V (off its named net), VDD unwired (implicitly on VDD). U2: both on their named nets.
    for(const [id,n,net] of [["u1","1","+5V"],["u2","1","VIN"],["u2","2","VDD"]]){const at=pinAt(id,n);ps.items.push({id:id+"-w"+n,kind:"wire",net,points:[at,[at[0],at[1]-5.08]]});}
    const res=verify(pwr,ps,dir), libs=new Map(children(child(res.root,"lib_symbols"),"symbol").map(d=>[d[1],d]));
    const typesOf=ref=>{
      const placed=children(res.root,"symbol").find(i=>children(i,"property").some(([_,k,v])=>k==="Reference"&&v===ref));
      const pins=children(child(libs.get(libOf(placed)),"symbol"),"pin");
      return Object.fromEntries(pins.map(n=>[child(n,"number")[1],[n[1],n.includes("hide")]]));
    };
    assert.deepEqual(typesOf("U1"),{"1":["passive",true],"2":["power_in",true],"3":["power_in",false]},"hidden power pin wired off its named net is written passive; unwired hidden VDD stays power_in");
    assert.deepEqual(typesOf("U2"),{"1":["power_in",true],"2":["power_in",true],"3":["power_in",false]},"hidden power pins on their named nets stay power_in");
    assert.ok(res.out.diagnostics.some(d=>/Hidden power pins not on the net named after the pin were written as KiCad passive/.test(d)));
  }
  {
    // A KiCad power_out pin keeps its type across a round trip while electrical stays 7, and follows edits when changed.
    const src=`(kicad_sch (version 20231120) (generator test) (uuid "00000000-0000-0000-0000-000000000001") (paper "A4")
      (lib_symbols
        (symbol "Reg:LDO"
          (symbol "LDO_0_1" (rectangle (start -5.08 5.08) (end 5.08 -5.08) (stroke (width 0.254)) (fill (type background))))
          (symbol "LDO_1_1"
            (pin power_in line (at -7.62 0 0) (length 2.54) (name "IN" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
            (pin power_out line (at 7.62 0 180) (length 2.54) (name "OUT" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
            (pin power_out line (at 0 -7.62 90) (length 2.54) hide (name "AUX" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27))))))))
      (symbol (lib_id "Reg:LDO") (at 50.8 50.8 0) (unit 1) (in_bom yes) (on_board yes) (uuid "00000000-0000-0000-0000-000000000002")
        (property "Reference" "U1" (at 50.8 43.18 0) (effects (font (size 1.27 1.27))))
        (property "Value" "LDO" (at 50.8 58.42 0) (effects (font (size 1.27 1.27))))
        (pin "1" (uuid "00000000-0000-0000-0000-000000000003"))
        (pin "2" (uuid "00000000-0000-0000-0000-000000000004"))
        (pin "3" (uuid "00000000-0000-0000-0000-000000000005"))))`;
    const imported=WaffleKiCadImport.readSheet("reg.kicad_sch",src);
    const ldo=imported.library.find(d=>d.symbol?.pins?.length===3);
    assert.equal(ldo.symbol.pins.find(p=>p.number==="2").electrical,7);
    assert.equal(ldo.symbol.pins.find(p=>p.number==="2").kicadElectrical,"power_out");
    const pinTypes=res=>{
      const sym=children(child(res.root,"lib_symbols"),"symbol")[0];
      const pins=children(sym,"symbol").flatMap(u=>children(u,"pin"));
      return Object.fromEntries(pins.map(n=>[child(n,"number")[1],n[1]]));
    };
    const rt1=verify(imported,imported.documents[0],dir);
    assert.deepEqual(pinTypes(rt1),{"1":"power_in","2":"power_out","3":"power_out"},"power_out survives round trip");
    ldo.symbol.pins.find(p=>p.number==="2").electrical=2;
    const rt2=verify(imported,imported.documents[0],dir);
    assert.deepEqual(pinTypes(rt2),{"1":"power_in","2":"output","3":"power_out"},"edited pin electrical overrides source power_out");
    // Symbol editor (#222): load and drive the real symbol-editor.js edit paths (pin table paste,
    // Update pins by number, pin table Type dropdown, Properties Electrical type dropdown, and
    // name-only rename) so reverting any setPinElectrical call in symbol-editor.js fails this test.
    require(require("../support/app-source-paths.cjs").appFile("leave-project.js"));
    require(require("../support/app-source-paths.cjs").appFile("library-panel.js"));
    require(require("../support/app-source-paths.cjs").appFile("symbol-editor.js"));
    const L=WaffleLibrary;
    const makeNode=(tag,text,cls)=>{
      const attrs={},listeners={},node={
        tagName:String(tag).toUpperCase(),textContent:text ?? "",className:cls || "",children:[],dataset:{},style:{},options:[],value:"",checked:false,open:true,
        classList:{add(){},remove(){},contains(){return false;}},
        append(...items){for(const it of items)if(it!=null&&typeof it==="object")this.children.push(it);},
        replaceChildren(...items){this.children=[];this.append(...items);},
        setAttribute(k,v){attrs[k]=String(v);},getAttribute(k){return attrs[k] ?? null;},
        addEventListener(type,fn){(listeners[type] ||= []).push(fn);},
        dispatchEvent(e){for(const fn of listeners[e.type] || [])fn(e);},
        add(opt){this.options.push(opt);},focus(){},select(){},close(){this.open=false;},
        walk(){return [this,...this.children.flatMap(c=>c.walk ? c.walk() : [])];},
        querySelector(sel){return this.walk().find(n=>sel==="h2" ? n.tagName==="H2" : false) || null;}
      };
      return node;
    };
    const editInSymbolEditor=fn=>{
      const project=WaffleKiCadImport.readSheet("reg.kicad_sch",src),def=project.library.find(d=>d.symbol?.pins?.length===3);
      const prevNav=globalThis.WaffleNavCommon,prevOption=globalThis.Option,prevCam=globalThis.WaffleCamera,prevShell=globalThis.WaffleShell,prevKit=globalThis.WaffleUIKit;
      let paletteApi=null;
      const stubUI={
        mono:"monospace",
        el:(t,text,cls)=>makeNode(t,text,cls),
        button:(text,fn,cls)=>{const b=makeNode("button",text,cls);b.onclick=fn;return b;},
        showOpenTab:()=>null,
        editorSurface:()=>{const d=makeNode("dialog");d.heading=makeNode("div");d.heading.append(makeNode("h2"));return d;},
        editorKeys(){},
        shortcut:()=>{},
        activationKey:()=>false,
        editorSection:(parent,title)=>{const s=makeNode("section");s.title=title;parent.append(s);return s;},
        propertyFields:()=>(parent,label,val,onChange,opts)=>{
          const f=makeNode("field");f.label=label;f.value=val;f.onChange=onChange;f.opts=opts;parent.append(f);return f;
        },
        stage:()=>({render(){},observe(){},fit(){},zoom(){},scale:()=>1,toScreen:p=>p}),
        paletteSurface:(_d,_k,_c,_s,api)=>{paletteApi=api;},
        showSurface:()=>{}
      };
      try{
        globalThis.WaffleLibraryPanelUI={ui:stubUI};
        globalThis.WaffleNavCommon={shortcutParts:t=>t};
        globalThis.WaffleCamera={stopWheel(){}};
        globalThis.Option=function(text,value){this.text=text;this.value=String(value);};
        // The builder's dialog and the kit, as far as the editor uses them: nodes the edits can be found in.
        globalThis.WaffleShell={dialog:o=>{const d=makeNode("dialog"),h=makeNode("h2");d.append(h);d.querySelector=()=>h;
          for(const a of o.actions)a.button=makeNode("button",a.label);d.update=({body})=>{d.append(...body);return d;};return d;}};
        const kitNode=(name,args)=>{
          if(name==="button"){const b=makeNode("button",args[0]);b.onclick=args[1]?.run;return b;}
          if(name==="iconButton"){const b=makeNode("button");b.setAttribute("aria-label",args[1]);b.onclick=args[2]?.run;return b;}
          const n=makeNode(name);n.select=()=>{};
          if(name==="section")n.append(...(args[1]?.actions||[]),...args.slice(2),...(args[1]?.foot||[]));
          if(name==="propRow"||name==="fieldWith")n.append(...args.slice(name==="propRow"?1:0,2));
          return n;
        };
        globalThis.WaffleUIKit=new Proxy({},{get:(_,name)=>(...args)=>kitNode(name,args)});
        const ed=WaffleSymbolEditor.open({def,library:project.library});
        fn(ed,paletteApi);
        def.symbol=ed.build().symbol;
      }finally{
        delete globalThis.WaffleLibraryPanelUI;
        if(prevNav===undefined)delete globalThis.WaffleNavCommon;else globalThis.WaffleNavCommon=prevNav;
        if(prevOption===undefined)delete globalThis.Option;else globalThis.Option=prevOption;
        if(prevCam===undefined)delete globalThis.WaffleCamera;else globalThis.WaffleCamera=prevCam;
        if(prevShell===undefined)delete globalThis.WaffleShell;else globalThis.WaffleShell=prevShell;
        if(prevKit===undefined)delete globalThis.WaffleUIKit;else globalThis.WaffleUIKit=prevKit;
      }
      return pinTypes(verify(project,project.documents[0],dir));
    };
    // 1. Pin table paste ("2 VDD power in / 3 EN input" from row 2): exercises applyRows(rows, at, false).
    assert.deepEqual(editInSymbolEditor(ed=>{
      ed.setTab("pins");
      const table=ed.dialog.walk().find(n=>n.tagName==="TABLE");
      table.dispatchEvent({type:"paste",target:{dataset:{row:"1"}},preventDefault(){},clipboardData:{getData:()=>"2\tVDD\tpower in\n3\tEN\tinput"}});
    }),{"1":"power_in","2":"power_in","3":"input"},"symbol-editor pin table paste retypes the pins");
    // 2. "Update pins by number": exercises applyRows(rows, 0, true).
    assert.deepEqual(editInSymbolEditor(ed=>{
      ed.setTab("pins");
      const all=ed.dialog.walk();
      all.find(n=>n.tagName==="TEXTAREA").value="2\tVDD\tpower in";
      all.find(n=>n.tagName==="BUTTON"&&n.textContent==="Update pins by number").onclick();
    }),{"1":"power_in","2":"power_in","3":"power_out"},"symbol-editor Update pins by number retypes the pin");
    // 3. Pin table Type dropdown (Power -> Output -> Power): exercises pinTable() select onchange.
    assert.deepEqual(editInSymbolEditor(ed=>{
      ed.setTab("pins");
      const sel=()=>ed.dialog.walk().find(n=>n.tagName==="SELECT"&&n.getAttribute("aria-label")==="Type of pin 2");
      sel().value="2";sel().onchange();
      sel().value="7";sel().onchange();
    }),{"1":"power_in","2":"power_in","3":"power_out"},"symbol-editor pin table type dropdown round trip drops power_out hint");
    // 4. Properties inspector Electrical type dropdown (Power -> Output -> Power): exercises pinFields() Electrical type handler.
    assert.deepEqual(editInSymbolEditor((ed,api)=>{
      api.select(1);
      const elec=()=>ed.dialog.walk().find(n=>n.tagName==="FIELD"&&n.label==="Electrical type");
      elec().onChange("2");
      elec().onChange("7");
    }),{"1":"power_in","2":"power_in","3":"power_out"},"symbol-editor Properties Electrical type dropdown round trip drops power_out hint");
    // 5. Name-only edit in the pin table keeps the source power_out type.
    assert.deepEqual(editInSymbolEditor(ed=>{
      ed.setTab("pins");
      const inp=ed.dialog.walk().find(n=>n.tagName==="INPUT"&&n.getAttribute("aria-label")==="Name of pin 2");
      inp.value="VOUT";inp.onchange();
    }),{"1":"power_in","2":"power_out","3":"power_out"},"symbol-editor name-only edit keeps power_out");
  }
  // Switchable footprints, and symbols with more than two display modes
  {
    const fpA={name:"SOIC-8",pads:[{number:"1",x:-2,y:0,w:1,h:0.5,shape:"rect",layer:"Top"}],shapes:[]};
    const fpB={name:"QFN-16",pads:[{number:"1",x:-1,y:0,w:0.5,h:0.3,shape:"rect",layer:"Top"}],shapes:[]};
    const dmDef={
      id:"def-sch-dm",name:"TRI_MODE",prefix:"U",value:"TRI",
      footprint:fpA,footprints:[fpA,fpB],activeFootprint:"SOIC-8",
      symbol:{
        displayModes:["Normal","De Morgan","IEEE"],
        pins:[
          {x:-5.08,y:-2.54,number:"1",name:"A",electrical:0,displayMode:0},
          {x:-5.08,y:2.54,number:"2",name:"B",electrical:0,displayMode:0},
          {x:-7.62,y:-2.54,number:"1",name:"A",electrical:0,displayMode:1},
          {x:-7.62,y:2.54,number:"2",name:"B",electrical:0,displayMode:1},
          {x:-10.16,y:-5.08,number:"1",name:"A",electrical:0,displayMode:2},
          {x:-10.16,y:5.08,number:"2",name:"B",electrical:0,displayMode:2},
          {x:5.08,y:0,number:"3",name:"Y",electrical:2}
        ],
        shapes:[
          {kind:"path",style:"body",points:[[-2.54,-2.54],[2.54,-2.54],[2.54,2.54],[-2.54,2.54]],closed:true,width:0.2,displayMode:0},
          {kind:"path",style:"body",points:[[-5.08,-2.54],[2.54,0],[-5.08,2.54]],closed:true,width:0.2,displayMode:1},
          {kind:"circle",style:"body",x:-2.54,y:0,r:2.54,width:0.2,displayMode:2}
        ]
      }
    };
    const proj=A.project("Placed styles",[dmDef]),sch=proj.documents[0],pcb=proj.documents[1];
    sch.items.push(
      {id:"u1",kind:"part",def:dmDef.id,ref:"U1",value:"TRI",link:"link-u1",x:20,y:20,angle:0,displayMode:0},
      {id:"u2",kind:"part",def:dmDef.id,ref:"U2",value:"TRI",x:50,y:20,angle:0,displayMode:1,footprintName:"TSSOP-8"},
      {id:"u3",kind:"part",def:dmDef.id,ref:"U3",value:"TRI",x:80,y:20,angle:0,displayMode:2}
    );
    pcb.items.push(
      {id:"pcb-u1",kind:"part",def:dmDef.id,ref:"U1",value:"TRI",link:"link-u1",x:10,y:10,angle:0,layer:"Top",footprintName:"QFN-16"}
    );
    const out=K.exportSheet(proj,sch),root=parse(out.content);
    const libSyms=new Map(children(child(root,"lib_symbols"),"symbol").map(s=>[s[1],s]));
    const placed=children(root,"symbol");
    const byRef=ref=>placed.find(s=>children(s,"property").some(p=>p[1]==="Reference"&&p[2]===ref));
    const fpOf=sym=>children(sym,"property").find(p=>p[1]==="Footprint")?.[2];
    const sU1=byRef("U1"),sU2=byRef("U2"),sU3=byRef("U3");
    // linked board alternate footprint & unlinked schematic item.footprintName
    assert.equal(fpOf(sU1),"Waffle:QFN-16","linked board part's alternate footprint propagates to schematic");
    assert.equal(fpOf(sU2),"Waffle:TSSOP-8","schematic item.footprintName honored");
    assert.equal(fpOf(sU3),"Waffle:SOIC-8","default primary footprint preserved");
    // mode 0, mode 1 (convert 2), and mode 2 (mode-specific embedded library symbol with zero duplicate pins)
    assert.equal(child(sU1,"convert"),undefined,"mode 0 has no convert 2");
    assert.equal(child(sU2,"convert")?.[1],"2","displayMode 1 emits (convert 2)");
    assert.equal(child(sU3,"convert"),undefined,"displayMode 2 uses mode-specific single-style symbol without convert");
    assert.equal(libOf(sU1),libOf(sU2),"mode 0 and mode 1 share one embedded library symbol");
    assert.notEqual(libOf(sU3),libOf(sU1),"mode 2 gets its own mode-specific embedded library symbol");
    const u1Lib=libSyms.get(libOf(sU1));
    const u1SecNames=children(u1Lib,"symbol").map(u=>u[1]);
    assert.ok(u1SecNames.some(n=>n.endsWith("_1_0")),"shared section 1_0 emitted");
    assert.ok(u1SecNames.some(n=>n.endsWith("_0_1")),"mode 0 section 0_1 emitted");
    assert.ok(u1SecNames.some(n=>n.endsWith("_0_2")),"mode 1 section 0_2 emitted");
    assert.equal(children(u1Lib,"symbol").flatMap(u=>children(u,"circle")).length,0,"mode 2 shape excluded from normal lib symbol");
    const u3Lib=libSyms.get(libOf(sU3));
    const u3LibPins=children(u3Lib,"symbol").flatMap(u=>children(u,"pin"));
    const u3PinNums=u3LibPins.map(p=>child(p,"number")[1]).sort();
    assert.deepEqual(u3PinNums,["1","2","3"],"mode 2 embedded library symbol has zero duplicate pins");
    assert.equal(children(u3Lib,"symbol").flatMap(u=>children(u,"circle")).length,1,"mode 2 embedded library symbol keeps mode 2 shape");
    assert.equal(children(sU3,"pin").length,3,"placed mode 2 symbol lists exactly 3 pins");
    assert.ok(out.diagnostics.some(d=>/at most 2 symbol body styles/i.test(d)),"diagnostic emitted for mode >= 2 placement");
    // Re-import exported schematic and verify placements (U1 mode 0, U2 convert 2, U3 mode 2 exact pins with zero duplicates).
    const re=WaffleKiCadImport.readSheet(out.name,out.content);
    const reDefs=new Map(re.library.map(d=>[d.id,d]));
    for(const orig of sch.items){
      const rePart=re.documents[0].items.find(i=>i.kind==="part"&&i.ref===orig.ref);
      assert.ok(rePart,"reimported "+orig.ref);
      const got=A.pins(rePart,reDefs.get(rePart.def),"schematic").map(p=>[p.number,Math.round(p.at[0]*1000),Math.round(p.at[1]*1000)]).sort();
      assert.equal(got.length,3,"zero duplicate pins on re-import for "+orig.ref);
      if(orig.ref==="U2"){assert.equal(rePart.alt,true,"U2 round-trips (convert 2) as alt: true");continue;}
      const want=A.pins(orig,dmDef,"schematic").map(p=>[p.number,Math.round((p.at[0]+out.offset[0])*1000),Math.round((p.at[1]+out.offset[1])*1000)]).sort();
      assert.deepEqual(got,want,"round-tripped active pins & positions match for "+orig.ref);
    }
    console.log("PASS KiCad schematic export (switchable footprints + multi-display-mode >= 2)");
  }
  const fx=process.argv.indexOf("--fixtures");
  if(fx>=0){
    global.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");require("../../app/packages/import-export-altium/sch-import.js");require("../../app/packages/import-export-altium/io.js");
    const name="Level.Shifter.SchDoc",real=WaffleIO.read(name,fs.readFileSync(path.join(process.argv[fx+1],name)));
    const result=verify(real,real.documents[0],dir).out;
    assert.deepEqual([result.counts.symbols,result.counts.pins,result.counts.wires,result.counts.junctions,result.counts.labels],[5,20,34,7,13]);
    console.log("PASS real Level.Shifter.SchDoc, 20 electrical endpoints and complete pin-net partitions");
  }
}finally{fs.rmSync(dir,{force:true,recursive:true});}
console.log("PASS editable KiCad sheets, cross-file identities, ordinary and baked rotations, wire splits, named nets and bare crossings");

// Pin names and numbers show in KiCad as on the Waffle sheet (Waffle.pinTextShown): a starter resistor's
// numbers, a Symbol Editor symbol's shown name and number, none for a part with no pin text, and a KiCad
// import's own, with its drawn names written on the pins and read back the same.
{
  for (const module of ["library-store", "library-panel", "footprint-packages", "footprint-wizard", "starter-library", "library-import-kicad"]) require(require("../support/app-source-paths.cjs").appFile(module + ".js"));
  const font = "(effects (font (size 1.27 1.27)))", hide = "(effects (font (size 1.27 1.27)) hide)";
  const kicad = WaffleLibraryImportKiCad.pair([{name: "Orig.kicad_sym", text: `(kicad_symbol_lib (version 20231120) (generator test)
 (symbol "MIX" (pin_names (offset 0.508)) (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${font})
  (symbol "MIX_1_1" (rectangle (start -5.08 5.08) (end 5.08 -5.08) (stroke (width 0)) (fill (type none)))
   (pin input line (at -7.62 2.54 0) (length 2.54) (name "A" ${hide}) (number "1" ${font}))
   (pin input line (at -7.62 0 0) (length 2.54) (name "B" ${font}) (number "2" ${hide}))
   (pin input line (at -7.62 -2.54 0) (length 2.54) (name "C" ${font}) (number "3" ${font})))))`}]).library[0];
  const made = {id: "made", name: "Made", prefix: "U", ...WaffleLibrary.buildSymbol({shapes: [], pins: [
    {number: "1", name: "HID", x: -7.62, y: 0, orientation: "left", length: 2.54, hideName: true},
    {number: "2", name: "VIS", x: 7.62, y: 0, orientation: "right", length: 2.54, hideNumber: true}]})};
  const marked = {id: "marked", name: "Marked", prefix: "U", ...WaffleLibrary.buildSymbol({shapes: [], pins: [
    {number: "1", name: "Q", x: 7.62, y: 0, orientation: "right", length: 2.54, inverted: true}, {number: "2", name: "CK", x: -7.62, y: 0, orientation: "left", length: 2.54, clock: true}]})};
  const defs = [marked, WaffleStarterLibrary.defs().find(d => /^Resistor/.test(d.name)), made, {...kicad, id: "kicad"}, WaffleParts.catalogue.find(d => d.id === "std-r")];
  const project = A.project("Pins", defs), sheet = project.documents.find(d => d.kind === "schematic");
  defs.forEach((d, k) => sheet.items.push({id: "p" + k, kind: "part", def: d.id, ref: "U" + (k + 1), value: "v", x: 50.8 + k * 25.4, y: 50.8, angle: 0, pinNets: {}}));
  const out = K.exportSheet(project, sheet), libs = child(parse(out.content), "lib_symbols");
  const shown = (name, part) => children(libs.find(s => Array.isArray(s) && s[1] === name), "symbol").flatMap(u => children(u, "pin")).map(p => {
    const hidden = field => child(child(p, field), "effects").includes("hide");
    return [child(p, "number")[1], !hidden("name"), !hidden("number")];
  });
  assert.deepEqual(shown("Waffle:Resistor_0402"), [["1", false, true], ["2", false, true]], "starter resistor: numbers shown, names hidden");
  assert.deepEqual(shown("Waffle:Made"), [["1", false, true], ["2", true, false]], "Symbol Editor hidden name and hidden number");
  assert.deepEqual(shown("Waffle:Resistor"), [["1", false, false], ["2", false, false]], "a part with no pin text shows none");
  // KiCad draws a pin's bubble and wedge from its style, on a line of the pin's whole length.
  const units = children(libs.find(s => Array.isArray(s) && s[1] === "Waffle:Marked"), "symbol");
  assert.deepEqual(units.flatMap(u => children(u, "pin")).map(p => [p[2], child(p, "length")[1]]), [["inverted", "2.54"], ["clock", "2.54"]]);
  assert.equal(units.flatMap(u => [...children(u, "circle"), ...children(u, "polyline")]).length, 0, "no second bubble or wedge as artwork");
  assert.deepEqual(shown("Waffle:MIX"), [["1", false, true], ["2", true, false], ["3", true, true]], "a KiCad import keeps its own");
  assert.equal(children(libs.find(s => Array.isArray(s) && s[1] === "Waffle:MIX"), "symbol").flatMap(u => children(u, "text")).length, 0, "its drawn names are written once, on the pins");
  const back = WaffleKiCadImport.readSheet(out.name, out.content).library.find(d => d.name === "MIX");
  assert.deepEqual(A.shownPinText(back).map(t => [t.name, t.number]), [["", "1"], ["B", ""], ["C", "3"]], "read back, the same names and numbers are drawn");
  // KiCad shows pin names and numbers for a whole symbol, so a symbol that hides only some is reported.
  assert.ok(out.diagnostics.some(m => /hide only some of them/.test(m)));
  // A hidden pin shows nothing, so it does not decide whether the symbol shows its names.
  const quiet = {id: "quiet", name: "Quiet", prefix: "U", ...WaffleLibrary.buildSymbol({shapes: [], pins: [
    {number: "1", name: "A", x: -7.62, y: 0, orientation: "left", length: 2.54, hideName: true},
    {number: "2", name: "VCC", x: 0, y: -7.62, orientation: "up", length: 2.54, hidden: true, electrical: 7}]})};
  // Names an Eagle or EasyEDA import draws as text (pinNameText) are written on the pins, not a second time as text.
  const drawn = {id: "drawn", name: "Drawn", prefix: "U", sourceName: "drawn.sch", symbol: {pins: [{number: "1", name: "IN", x: -7.62, y: 0, electrical: 0, hideNumber: true}],
    shapes: [{kind: "path", style: "body", points: [[-7.62, 0], [-5.08, 0]], closed: false, fill: false, width: 0}, {kind: "text", x: -4.48, y: .5, text: "IN", size: 1.42, style: "body", pinNameText: true}]}};
  const again = A.project("Pins", [quiet, drawn]), page = again.documents.find(d => d.kind === "schematic");
  [quiet, drawn].forEach((d, k) => page.items.push({id: "q" + k, kind: "part", def: d.id, ref: "Q" + (k + 1), value: "v", x: 50.8 + k * 25.4, y: 50.8, angle: 0, pinNets: {}}));
  const lib2 = child(parse(K.exportSheet(again, page).content), "lib_symbols"), entry = name => lib2.find(s => Array.isArray(s) && s[1] === name);
  assert.ok(child(entry("Waffle:Quiet"), "pin_names").includes("hide"), "a hidden pin leaves the names hidden");
  assert.ok(!child(entry("Waffle:Drawn"), "pin_names").includes("hide") && child(entry("Waffle:Drawn"), "pin_numbers"), "the drawn name shows on its pin, its number stays hidden");
  assert.equal(children(entry("Waffle:Drawn"), "symbol").flatMap(u => children(u, "text")).length, 0, "the drawn name is not written again as text");
  // A pin text of no gate (a pin every gate shares) belongs to the pin on whichever gate it is drawn.
  const shared = {end: [0, -7.62], name: "VCC", number: "8"};
  assert.equal(A.pinTextFor({x: 0, y: -7.62, number: "8", part: 2}, [shared], new Set()), shared);
  // A pin without a name has none to hide. KiCad's symbol-wide hide reads back on it, and the next export stays the same.
  const bare = hideName => ({id: "bare", name: "Bare", prefix: "R", sourceName: "bare.kicad_sch", symbol: {shapes: [], pins: [{number: "1", x: 0, y: -3.81, electrical: 4, ...(hideName ? {hideName} : {})}]}});
  const [first, next] = [false, true].map(hideName => {
    const p = A.project("Pins", [bare(hideName)]), s = p.documents.find(d => d.kind === "schematic");
    s.items.push({id: "b", kind: "part", def: "bare", ref: "R1", value: "v", x: 50.8, y: 50.8, angle: 0, pinNets: {}});
    return child(parse(K.exportSheet(p, s).content), "lib_symbols");
  });
  assert.deepEqual(next, first, "an unnamed pin is written alike before and after a round trip");
  console.log("PASS KiCad sheet symbols show pin names and numbers as the Waffle sheet does");
}
{
  // One writer for the symbols of a library and of a sheet: read and written again, both hold what the source holds.
  // A pin with a shape or a line of its own in each body style, a stacked pin, arcs, a fill without a line (KiCad's
  // negative width), a turned text and a name with a bar.
  const LE = WaffleKiCadLibraryExport, font = "(effects (font (size 1.27 1.27)))", line = "(stroke (width 0.254) (type default))", none = "(fill (type none))";
  const pin = (shape, x, y, angle, length, name, number) => `(pin input ${shape} (at ${x} ${y} ${angle}) (length ${length}) (name "${name}" ${font}) (number "${number}" ${font}))`;
  const source = `(kicad_symbol_lib (version 20231120) (generator test) (symbol "GATE" (pin_names (offset 0.508)) (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${font})
    (symbol "GATE_1_1" (arc (start -3.81 3.81) (mid -2.589 0) (end -3.81 -3.81) ${line} ${none}) (bezier (pts (xy 0 0) (xy 1 2) (xy 3 2) (xy 4 0)) ${line} ${none})
      (polyline (pts (xy -3.81 3.81) (xy 3 1) (xy -3.81 -3.81)) (stroke (width -25.4) (type default)) (fill (type background))) (text "Hi" (at 1 2 900) (effects (font (size 1 1)) (justify left)))
      ${pin("line", -7.62, 2.54, 0, 4.318, "~{A}", 1)} ${pin("inverted", 7.62, 0, 180, 3.81, "Y", 2)} ${pin("clock", 0, -7.62, 90, 2.54, "CK", 3)} ${pin("line", 0, 7.62, 270, 2.54, "V", 4)} ${pin("line", 0, 7.62, 270, 2.54, "V", 5)})
    (symbol "GATE_1_2" (rectangle (start -3.81 3.81) (end 3.81 -3.81) ${line} (fill (type background)))
      ${pin("inverted", -7.62, 2.54, 0, 3.81, "~{A}", 1)} ${pin("line", 7.62, 0, 180, 3.81, "Y", 2)} ${pin("clock", 0, -7.62, 90, 2.54, "CK", 3)} ${pin("line", 0, 7.62, 270, 2.54, "V", 4)} ${pin("line", 0, 7.62, 270, 2.54, "V", 5)})))`;
  // What each body style draws: a unit's or a style's number 0 is every one.
  const drawn = symbol => [1, 2].map(style => children(symbol, "symbol").filter(u => /_[01]_0$/.test(u[1]) || u[1].endsWith("_" + style)).flatMap(u => u.slice(2).filter(Array.isArray)).map(k => {
    const at = child(k, "at")?.slice(1), pts = child(k, "pts");
    return k[0] === "pin" ? ["pin", k[2], ...at, child(k, "length")[1], child(k, "name")[1], child(k, "number")[1]].join(" ") :
      [k[0], ...pts ? children(pts, "xy").map(p => p.slice(1)) : ["start", "mid", "end"].map(key => child(k, key)?.slice(1)), at, k[0] === "text" ? [k[1], child(child(k, "effects"), "justify")] : child(child(k, "fill"), "type")[1]].flat(3).join(" ");
  }).sort());
  const read = WaffleLibraryImportKiCad.pair([{name: "g.kicad_sym", text: source}]).library, project = A.project("Gate", read), sheet = project.documents.find(d => d.kind === "schematic");
  sheet.items.push({id: "g", kind: "part", def: read[0].id, ref: "U1", value: "v", x: 50.8, y: 50.8, angle: 0, pinNets: {}});
  const want = drawn(child(parse(source), "symbol")).map(list => list.map(s => s.replace(/^polyline (-3.81 3.81 3 1 -3.81 -3.81)  /, "polyline $1 -3.81 3.81  ")));
  assert.deepEqual(drawn(child(parse(LE.exportSymLib(read).content), "symbol")), want, "library");
  assert.deepEqual(drawn(child(child(parse(K.exportSheet(project, sheet).content), "lib_symbols"), "symbol")), want, "sheet");
  // Texts of each justification, at two heights and angles: KiCad's letters stand -0.127, 0.458 or 1.043 heights below the
  // point (kicad-cli 10), which is Waffle's anchor. Written about their middle they stand there again, however often.
  const cases = [1.27, 2.54].flatMap(size => [0, 90].flatMap(angle => [["bottom", -.127], ["", .458], ["top", 1.043]].map(([vertical, below]) => ({size, angle, vertical, below}))));
  let text = `(kicad_symbol_lib (version 20231120) (generator test) (symbol "TEXTS" (in_bom yes) (on_board yes) (symbol "TEXTS_1_1"
    ${cases.map((c, i) => `(text "T${i}" (at ${10 * i} 5 ${c.angle * 10}) (effects (font (size ${c.size} ${c.size})) (justify right ${c.vertical})))`).join(" ")})))`;
  for (let trip = 0; trip < 4; trip++) {
    const defs = WaffleLibraryImportKiCad.pair([{name: "t.kicad_sym", text}]).library, near = (got, want, what) => got.forEach((v, k) => assert.ok(Math.abs(v - want[k]) < .001, `${what}, trip ${trip}: ${got} for ${want}`));
    text = LE.exportSymLib(defs).content;
    const written = children(child(parse(text), "symbol"), "symbol").flatMap(u => children(u, "text"));
    cases.forEach(({size, angle, vertical, below}, i) => {
      const shape = defs[0].symbol.shapes.find(s => s.text === "T" + i), out = written.find(t => t[1] === "T" + i), toMiddle = (below - .458) * size;
      near([shape.x, shape.y], angle ? [10 * i + below * size, -5] : [10 * i, -5 + below * size], "drawn " + (vertical || "middle"));
      near(child(out, "at").slice(1).map(Number), angle ? [10 * i + toMiddle, 5, 900] : [10 * i, 5 - toMiddle, 0], "written " + (vertical || "middle"));
      assert.deepEqual(child(child(out, "effects"), "justify"), ["justify", "right"]);
    });
  }
  console.log("PASS a library and a sheet write a KiCad symbol as it was read: arcs, pin shapes and lines of each body style, fills and text");
}
if (typeof URL === "undefined") console.log("SKIP the Release worker's scripts: JavaScriptCore alone has no worker globals");
else {
  // The Release worker has only the scripts of its list, no require: a sheet whose symbol holds an arc is written there.
  const vm = require("node:vm"), outputs = path.dirname(require("../support/app-source-paths.cjs").appFile("release-worker-modules.js"));
  const worker = vm.createContext({console, TextEncoder, TextDecoder, URL, performance, crypto: globalThis.crypto, setTimeout, clearTimeout, structuredClone, atob, btoa});
  worker.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.resolve(outputs, f), "utf8"), worker, {filename: f}); };
  worker.importScripts("../query/design-query-worker-modules.js", "./release-worker-modules.js");
  vm.runInContext("for (const [name, file] of WaffleReleaseWorkerModules) if (!globalThis[name]) importScripts(file)", worker);
  const written = vm.runInContext(`(() => {
    const project = WaffleParts.example(), sheet = project.documents.find(d => d.kind === "schematic");
    project.library.find(d => d.symbol?.shapes?.length).symbol.shapes.push({kind: "path", style: "body", points: [[0, 0], [1, -1], [2, 0]], closed: false, width: .2, arc: {x: 1, y: 0, r: 1, start: 180, end: 360}});
    return WaffleKiCadSchematic.exportSheet(project, sheet).content;
  })()`, worker);
  assert.match(written, /\(arc \(start /);
  console.log("PASS the Release worker writes a KiCad sheet with the scripts of its list");
}
{
  // KiCad 10 writes pins stacked at one point as one pin with a list of numbers, and moves pins between body styles.
  // The nets below are kicad-cli's (10.0.9); KICAD_CLI runs it again.
  const {pinNumbers} = WaffleKiCadImport;
  for (const [number, pins] of [["[1-3,5]", ["1", "2", "3", "5"]], ["[A1-A3]", ["A1", "A2", "A3"]], ["[01-03]", ["1", "2", "3"]], ["[A,B]", ["A", "B"]], ["[1-3,,5]", ["1", "2", "3", "5"]], ["[7]", ["7"]]])
    assert.deepEqual(pinNumbers(number), pins, number);
  for (const number of ["7", "1,2", "[]", "[1-", "[3-1]", "[A1-3]", "[A1-B2]", "[1A-3A]", "[1-2,x-y]"]) assert.deepEqual(pinNumbers(number), [number], number + " is an ordinary number");
  const text = "(effects (font (size 1.27 1.27)))", pin = (number, name, x, y, angle, more = "") => `(pin passive line (at ${x} ${y} ${angle}) (length 2.54) ${more} (name "${name}" ${text}) (number "${number}" ${text}))`;
  const symbol = (name, styles, sections) => `(symbol "x:${name}" ${styles} (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${text}) (property "Value" "${name}" (at 0 0 0) ${text})
    ${Object.entries(sections).map(([key, body]) => `(symbol "${name}_${key}" ${body})`).join(" ")})`;
  const root = "aaaaaaaa-0000-4000-8000-000000000001";
  const place = (name, ref, x, style) => `(symbol (lib_id "x:${name}") (at ${x} 50.8 0) (unit 1) (body_style ${style}) (in_bom yes) (on_board yes) (dnp no) (uuid "bbbbbbbb-0000-4000-8000-0000000000${ref.slice(1).padStart(2, "0")}")
    (property "Reference" "${ref}" (at ${x} 40 0) ${text}) (property "Value" "${name}" (at ${x} 42 0) ${text}) (instances (project "pins" (path "/${root}" (reference "${ref}") (unit 1)))))`;
  const label = (name, x, y) => `(label "${name}" (at ${x} ${y} 0) ${text} (uuid "cccccccc-0000-4000-8000-${name.padStart(12, "0").replace(/[^0-9a-f]/gi, "0")}"))`;
  const source = `(kicad_sch (version 20260306) (generator "eeschema") (generator_version "10.0") (uuid "${root}") (paper "A4") (lib_symbols
    ${symbol("Stack", "", {"1_1": pin("[1-3,5]", "~{GND}", -7.62, 0, 0) + pin("7", "A", 7.62, 0, 180, '(alternate "SDA" bidirectional line)') + '(text private "note" (at 0 0 0) (effects (font (size 1 1)))) (text "Out" (at 0 2 0) (effects (font (size 1 1)) (justify left bottom)))'})}
    ${symbol("Gate", "(body_styles demorgan)", {"1_1": pin("1", "A", -7.62, 0, 0) + pin("2", "Y", 7.62, 0, 180), "1_2": pin("1", "A", -7.62, 2.54, 0) + pin("2", "Y", 7.62, 0, 180)})}
    ${symbol("Three", '(body_styles "Plain" "Wide" "Tall")', {"1_1": pin("1", "A", -7.62, 0, 0), "1_2": pin("1", "A", -7.62, 2.54, 0), "1_3": pin("1", "A", -7.62, 5.08, 0)})})
    ${place("Stack", "U1", 50.8, 1)} ${label("N1", 43.18, 50.8)} ${label("N2", 58.42, 50.8)}
    ${place("Gate", "U2", 101.6, 1)} ${label("N3", 93.98, 50.8)} ${place("Gate", "U3", 152.4, 2)} ${label("N4", 144.78, 48.26)} ${label("N5", 160.02, 50.8)}
    ${place("Three", "U4", 203.2, 3)} ${label("N6", 195.58, 45.72)} ${place("Three", "U5", 254, 2)} ${label("N7", 246.38, 48.26)}
    (sheet_instances (path "/" (page "1"))))`;
  const nets = {N1: ["U1.1", "U1.2", "U1.3", "U1.5"], N2: ["U1.7"], N3: ["U2.1"], N4: ["U3.1"], N5: ["U3.2"], N6: ["U4.1"], N7: ["U5.1"]};
  const read = WaffleKiCadImport.readSheet("pins.kicad_sch", source), [sheet] = read.documents, defs = new Map(read.library.map(d => [d.id, d])), def = name => read.library.find(d => d.name === name);
  const at = new Map(sheet.items.filter(i => i.kind === "netlabel").map(i => [[i.x, i.y].map(v => v.toFixed(2)).join(), i.text])), found = {};
  for (const part of sheet.items.filter(i => i.kind === "part")) for (const p of A.gate(defs.get(part.def).symbol, part).pins) {
    const name = at.get(A.world([p.x, p.y], part).map(v => v.toFixed(2)).join());
    if (name) (found[name] ||= []).push(part.ref + "." + p.number);
  }
  assert.deepEqual(found, nets, "each placed style is wired where KiCad draws its pins");
  assert.deepEqual(A.displayModesOf(def("Three").symbol).map(m => m.name ?? m), ["Plain", "Wide", "Tall"]);
  assert.equal(def("Gate").symbol.pins.filter(p => p.number === "2").length, 1, "a pin both styles share is one pin");
  assert.deepEqual(A.shownPinText(def("Stack")).map(t => [t.name, t.number]), [["G\\N\\D\\", "1-3,5"], ["A", "7"]], "names and numbers are the sheet's own pin text");
  assert.deepEqual(def("Stack").symbol.pins.at(-1).alternates, ["SDA"]);
  assert.deepEqual(def("Stack").symbol.shapes.filter(s => s.kind === "text").map(s => [s.text, s.x, s.y, s.align]), [["Out", 0, -2.127, "left"]], "private text stays in KiCad's symbol editor");
  if (process.env.KICAD_CLI) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-pins-")), file = path.join(dir, "pins.kicad_sch"), out = path.join(dir, "pins.net");
    try {
      fs.writeFileSync(file, source);
      const p = cp.spawnSync(process.env.KICAD_CLI, ["sch", "export", "netlist", "--format", "kicadsexpr", "-o", out, file], {encoding: "utf8"});
      assert.equal(p.status, 0, p.stderr || p.error?.message);
      const kicad = Object.fromEntries(children(child(parse(fs.readFileSync(out, "utf8")), "nets"), "net").map(n => [child(n, "name")[1].slice(1), children(n, "node").map(x => child(x, "ref")[1] + "." + child(x, "pin")[1]).sort()]));
      assert.deepEqual(Object.fromEntries(Object.keys(nets).map(name => [name, kicad[name]])), nets);
      console.log("PASS KiCad's own netlist has the same stacked and body-style pins");
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  }
  console.log("PASS KiCad stacked pin numbers, body styles, pin text, alternate functions and private artwork import as KiCad reads them");
}
{
  // A project export joins what Waffle joins, on every sheet: each project below is written, read back by KiCad's
  // rules and, where KICAD_CLI names it, compiled by KiCad.
  const H = WaffleHierarchy, temp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-kicad-export-"));
  let count = 0;
  const id = () => "x" + ++count, defs = p => new Map(p.library.map(d => [d.id, d]));
  const groups = lists => lists.map(l => [...new Set(l)].sort().join(" ")).filter(g => g.includes(" ")).sort();
  const project = (scope, ...names) => {
    const p = A.project("Export", A.clone(WaffleParts.catalogue));
    p.documents = names.map(n => A.sheet("schematic", n));
    p.rules = {version: 3, list: [{id: "ns", type: "ercNetScope", enabled: true, scope: {languageVersion: 1, source: "object"}, netScope: scope}]};
    return p;
  };
  const place = (p, sheet, ref, x, y = 40, more = {}) => {
    const part = {id: id(), kind: "part", def: "std-r", ref, value: "1k", link: "link-" + ref, x, y, angle: 0, pinNets: {}, ...more};
    sheet.items.push(part);
    return A.pins(part, defs(p).get(part.def), "schematic").map(pin => pin.at);
  };
  const tag = (sheet, [x, y], kind, text, more = {}) => sheet.items.push({id: id(), kind, x, y, text, ...(kind === "power" ? {style: "bar", direction: 1} : {}), ...more});
  const symbol = (sheet, child, x, y, entries = [], more = {}) => {
    const s = {id: id(), kind: "sheetsymbol", x, y, w: 30, h: 20, name: "U_" + (child?.name || "none"), sheet: child?.id, entries: entries.map((name, k) => ({id: id(), name, side: "left", offset: 5.08 * (k + 1), io: "input"})), ...more};
    sheet.items.push(s);
    return s;
  };
  const written = p => {
    const out = WaffleKiCad.exportProject(p), files = new Map(out.files.filter(f => /\.kicad_sch$/.test(f.name)).map(f => [f.name, parse(f.content)]));
    return {out, files, root: files.get(out.name.replace("-kicad.zip", ".kicad_sch"))};
  };
  const sheets = tree => children(tree, "sheet").map(s => children(s, "property").find(q => q[1] === "Sheetfile")[2]);
  const same = (name, p) => {
    const result = written(p), folder = path.join(temp, name.replace(/\W+/g, "-")), base = result.out.name.replace("-kicad.zip", "");
    const want = groups(H.compile(p, {defs: defs(p)}).nets.map(n => n.pins.map(q => q.ref + "." + q.pin.number)));
    if (process.env.KICAD_CLI) {
      fs.mkdirSync(folder);
      for (const f of result.out.files) fs.writeFileSync(path.join(folder, f.name), f.content);
      const run = cp.spawnSync(process.env.KICAD_CLI, ["sch", "export", "netlist", "-o", path.join(folder, "out.net"), path.join(folder, base + ".kicad_sch")], {encoding: "utf8"});
      assert.equal(run.status, 0, name + ": " + run.stderr);
      const {one, all, val} = WaffleSexpr, nets = all(one(WaffleSexpr.parse(fs.readFileSync(path.join(folder, "out.net"), "utf8")), "nets"), "net");
      assert.deepEqual(groups(nets.map(n => all(n, "node").map(v => val(v, "ref") + "." + val(v, "pin")))), want, name + " in KiCad");
    }
    const read = WaffleImportFormats.readSet(result.out.files.filter(f => /\.kicad_(sch|pro)$/.test(f.name)).map(f => ({name: f.name, path: f.name, bytes: new TextEncoder().encode(f.content)})));
    const back = {...A.project("Back", read.flatMap(r => r.library)), documents: read.flatMap(r => r.documents)};
    WaffleImportLink.reconcile(back, back.documents);
    assert.deepEqual(groups(H.compile(back, {defs: defs(back), scope: "hierarchical"}).nets.map(n => n.pins.map(q => q.ref + "." + q.pin.number))), want, name + ", read back");
    return result;
  };
  try {
    const paint = (type, more) => ({schPaint: {type, ...more}});
    for (const scope of ["global", "flat", "hierarchical", "strict-hierarchical"]) {
      const p = project(scope, "Top", "Child", "Other", "other"), [top, child1, ...others] = p.documents;
      for (const [k, sheet] of p.documents.entries()) {
        const at = n => place(p, sheet, "R" + (k * 10 + n), 20 + n * 20)[0];
        tag(sheet, at(1), "netlabel", "LBL"); tag(sheet, at(2), "port", "PRT", {io: "input"}); tag(sheet, at(3), "power", "+5V A");
        tag(sheet, at(4), "netlabel", "PRT2", paint("port", {style: 3, width: 10})); tag(sheet, at(5), "netlabel", "+5V_A", paint("power", {style: 2, direction: 1}));
      }
      const s = symbol(top, child1, 60, 100, ["PRT"]), end = place(p, top, "R99", 40, 105.08)[1];
      top.items.push({id: id(), kind: "wire", points: [end, WaffleSchObjects.entryPoint(s, s.entries[0])]});
      const {out, files, root} = same(scope + " net scope", p);
      // Three sheets no symbol places, two of one name: all are opened from the root, each from its own file.
      assert.equal(files.size, 5, scope + ": every sheet and the root that holds them");
      assert.deepEqual(sheets(root).sort(), ["Other.kicad_sch", "Top.kicad_sch", "other-2.kicad_sch"]);
      assert.ok(out.diagnostics.some(d => /one root sheet, so .* the 3 top sheets/.test(d)));
      assert.equal(others.length, 2);
      if (scope !== "strict-hierarchical") assert.match(out.files.find(f => f.name === "Top.kicad_sch").content, /\(name "\+5V\{space\}A"/, "KiCad reads a space in the net of a power pin as an underscore");
    }
    {
      // An off-sheet connector joins the sheets below one parent.
      const p = project("hierarchical", "Top", "A", "B"), [top, a, b] = p.documents;
      symbol(top, a, 60, 100); symbol(a, b, 60, 100);
      for (const [k, sheet] of p.documents.entries()) tag(sheet, place(p, sheet, "R" + (k + 1), 20)[0], "offsheet", "OFF", {io: "input"});
      for (const [k, sheet] of p.documents.entries()) tag(sheet, place(p, sheet, "R" + (k + 11), 40)[0], "offsheet", "OFF", {io: "input"});
      same("off-sheet connectors under other parents", p);
    }
    {
      // One name of two kinds, which KiCad would join by its own rules where Waffle's scope keeps them apart, and
      // apart where Waffle joins them. Each sheet: {tags: [[kind, name]], below: [[sheet, entry, name at the entry]]}.
      const cases = {
        "a label named as a global port": ["global", {Top: {tags: [["netlabel", "LB"]], below: [["A", "PO", "LB"], ["B"]]}, A: {tags: [["port", "PO"]]}, B: {tags: [["port", "PO"], ["netlabel", "LB"]]}}],
        "one global port under two symbols": ["global", {Top: {tags: [["netlabel", "LB"]], below: [["A", "PO", "LB"], ["B", "PO", "LB"]]}, A: {tags: [["port", "PO"]]}, B: {tags: [["port", "PO"]]}}],
        "a port named as a power net": ["global", {Top: {tags: [["power", "VCC"]], below: [["A"], ["B"]]}, A: {tags: [["port", "VCC"]]}, B: {tags: [["port", "VCC"]]}}],
        "an off-sheet connector named as a power net": ["hierarchical", {Top: {tags: [["power", "VCC"]], below: [["A"], ["B"]]}, A: {tags: [["offsheet", "VCC"]]}, B: {tags: [["offsheet", "VCC"]]}}],
        "three kinds of one name on flat sheets": ["flat", {Top: {tags: [["power", "VCC"]]}, A: {tags: [["port", "VCC"]]}, B: {tags: [["port", "VCC"], ["offsheet", "VCC"]]}}]
      };
      for (const [name, [scope, plan]] of Object.entries(cases)) {
        const p = project(scope, ...Object.keys(plan)), sheet = n => p.documents.find(d => d.name === n);
        let ref = 0;
        for (const [n, {tags, below = []}] of Object.entries(plan)) {
          for (const [k, [kind, text]] of tags.entries()) tag(sheet(n), place(p, sheet(n), "R" + ++ref, 20 + 20 * k)[0], kind, text, kind === "port" ? {io: "bidirectional"} : {});
          for (const [k, [low, entry, label]] of below.entries()) {
            const s = symbol(sheet(n), sheet(low), 60, 100 + 40 * k, entry ? [entry] : []);
            if (label) tag(sheet(n), WaffleSchObjects.entryPoint(s, s.entries[0]), "netlabel", label);
          }
        }
        const {files} = same(name, p);
        // KiCad gives a wire with two global names one of them, so every global label holds the net's own name.
        if (/global port$/.test(name)) assert.deepEqual([...new Set([...files.values()].flatMap(f => children(f, "global_label").map(l => l[1])))], ["LB"]);
      }
    }
    {
      // A power net of two names, beside net labels that have them: the net goes by one name on every sheet.
      const p = project("hierarchical", "Top", "A", "B"), [top, a, b] = p.documents;
      symbol(top, a, 60, 100); symbol(top, b, 60, 140);
      tag(top, place(p, top, "R1", 20)[0], "power", "LB");
      tag(a, place(p, a, "R2", 20)[0], "power", "VCC"); for (const n of [3, 4]) tag(a, place(p, a, "R" + n, 20 * n)[0], "netlabel", "LB");
      const at = place(p, b, "R5", 20)[0]; tag(b, at, "power", "LB"); tag(b, at, "power", "VCC");
      tag(top, place(p, top, "R6", 40)[0], "netlabel", "VCC"); tag(top, place(p, top, "R7", 60)[0], "netlabel", "VCC");
      const {root, files} = same("a power net of two names", p), values = [root, ...files.values()].flatMap(f => children(f, "symbol")).filter(q => /^Atrium_Power/.test(child(q, "lib_id")[1])).map(q => children(q, "property").find(v => v[1] === "Value")[2]);
      assert.deepEqual([...new Set(values)].length, 1, "one name: " + values);
    }
    {
      // A sheet entry on a wire with no name, beside a net that has the entry's name as its second one.
      const p = project("hierarchical", "Top", "Child"), [top, low] = p.documents, at = place(p, top, "R1", 20)[0];
      tag(top, at, "power", "VCC"); tag(top, at, "netlabel", "EN");
      const s = symbol(top, low, 60, 100, ["EN"]);
      top.items.push({id: id(), kind: "wire", points: [place(p, top, "R2", 40, 105.08)[1], WaffleSchObjects.entryPoint(s, s.entries[0])]});
      tag(low, place(p, low, "R3", 20)[0], "port", "EN", {io: "input"});
      same("a sheet entry named as another net's second name", p);
    }
    {
      // A hidden power pin whose net has a space joins the power symbol of that net, and no label of another.
      const p = project("global", "Top"), [top] = p.documents;
      p.library.push({id: "ic", name: "IC", prefix: "U", value: "IC", category: "x", description: "", parameters: {}, symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1", name: "V X", hidden: true, electrical: 7}, {x: 10.16, y: 0, number: "2", name: "A", electrical: 4}]}});
      place(p, top, "U1", 20, 40, {def: "ic"});
      tag(top, place(p, top, "R1", 60)[0], "power", "V X"); tag(top, place(p, top, "R2", 80)[0], "netlabel", "V_X");
      const {root} = same("a hidden power pin with a space", p);
      assert.deepEqual(children(root, "global_label").map(l => l[1]), ["V X"], "a label joins it, as KiCad reads a space in a pin's name as an underscore");
    }
    {
      // What the sheets of an export share is worked out once, not for each sheet.
      const p = project("global", "Top", "A", "B"), S = WaffleKiCadSchematic, plan = S.exportPlan;
      for (const [k, sheet] of p.documents.entries()) place(p, sheet, "R" + (k + 1), 20);
      let plans = 0;
      S.exportPlan = q => { plans++; return plan(q); };
      try { written(p); } finally { S.exportPlan = plan; }
      assert.equal(plans, 1);
    }
    {
      // KiCad moves a sheet pin beyond the sheet's edge onto it, where two of them join.
      const p = project("hierarchical", "Top", "Child"), [top, low] = p.documents, s = symbol(top, low, 60, 100, ["A", "B", "C"], {h: 7.62});
      for (const [k, e] of s.entries.entries()) {
        tag(low, place(p, low, "R" + (k + 1), 20 + 20 * k)[0], "port", e.name, {io: "input"});
        const at = WaffleSchObjects.entryPoint(s, e), pin = place(p, top, "R" + (k + 11), 20 + 10 * k, 60)[1];
        top.items.push({id: id(), kind: "netlabel", x: at[0], y: at[1], text: "N" + k}, {id: id(), kind: "netlabel", x: pin[0], y: pin[1], text: "N" + k});
      }
      // A symbol that opens no sheet does not open the sheet its file name matches.
      symbol(top, null, 120, 100, [], {file: "Child.SchDoc"});
      const {root, out} = same("entries beyond the sheet symbol", p);
      assert.deepEqual(sheets(root), ["Child.kicad_sch", "Child-2.kicad_sch"]);
      const drawn = children(root, "sheet")[0];
      assert.ok(children(drawn, "pin").every(q => at(q)[1] <= at(drawn)[1] + Number(child(drawn, "size")[2])), "the sheet holds its pins");
      assert.ok(out.diagnostics.some(d => /U_none opens no sheet/.test(d)));
    }
    {
      // A bus that ends on another joins it, and an Altium bus port may connect at its far end.
      const p = project("hierarchical", "Top", "Child"), [top, low] = p.documents, s = symbol(top, low, 100, 100, ["D[0..1]"]);
      top.items.push({id: id(), kind: "bus", points: [[100, 105.08], [80, 105.08]]}, {id: id(), kind: "bus", points: [[80, 90], [80, 120]]}, {id: id(), kind: "netlabel", x: 80, y: 90, text: "D[0..1]"});
      low.items.push({id: id(), kind: "bus", points: [[70, 100], [90, 100]]}, {id: id(), kind: "netlabel", x: 80, y: 100, text: "D[0..1]"},
        {id: id(), kind: "netlabel", x: 60, y: 100, text: "D[0..1]", ...paint("port", {style: 3, width: 10})});
      for (const [k, sheet] of [top, low].entries()) for (const n of [0, 1]) tag(sheet, place(p, sheet, "R" + (k * 10 + n + 1), 20 + 20 * n)[0], "netlabel", "D" + n);
      assert.equal(s.entries.length, 1);
      const {root, files} = same("bus branches", p), sub = files.get("Child.kicad_sch");
      assert.equal(children(root, "junction").length, 1, "KiCad joins a bus that ends on another at a junction");
      const label = key(at(children(sub, "hierarchical_label")[0]).slice(0, 2));
      assert.ok(children(child(children(sub, "bus")[0], "pts"), "xy").some(q => key(q.slice(1).map(Number)) === label), "the port connects where the bus ends");
    }
    {
      // KiCad refuses a sheet whose symbol names hold < or >.
      const p = project("global", "Top"), [top] = p.documents;
      p.library.push({...A.clone(defs(p).get("std-r")), id: "odd", name: "R<1%>"});
      const at = place(p, top, "R1", 20, 40, {def: "odd"}), to = place(p, top, "R2", 60);
      tag(top, at[0], "power", "V<1>"); tag(top, to[0], "netlabel", "V<1>");
      const {root} = same("symbol and power names", p);
      assert.ok(children(root, "symbol").every(s => !/[<>]/.test(child(s, "lib_id")[1])));
    }
    {
      // A part's flags and fields: its own, its definition's, and Altium's no-BOM kinds and fitted parameters.
      const p = project("global", "Top"), [top] = p.documents;
      p.library.push({...A.clone(defs(p).get("std-r")), id: "kinds", name: "Kinds", componentKind: "standardNoBom", parameters: {Tolerance: "1%", MPN: "LIB"}});
      place(p, top, "R1", 20, 40, {excludeFromBOM: true}); place(p, top, "R2", 40, 40, {def: "kinds", parameters: {mpn: "OWN"}});
      place(p, top, "R3", 60, 40, {parameters: {Fitted: "No"}}); place(p, top, "R4", 80);
      const parts = new Map(children(written(p).root, "symbol").map(s => [children(s, "property").find(q => q[1] === "Reference")[2], s]));
      const flags = ref => ["in_bom", "on_board", "dnp"].map(k => child(parts.get(ref), k)?.[1] || "no").join(" ");
      assert.deepEqual(["R1", "R2", "R3", "R4"].map(flags), ["no yes no", "no yes no", "yes yes yes", "yes yes no"]);
      assert.deepEqual(children(parts.get("R2"), "property").filter(q => /^(tolerance|mpn)$/i.test(q[1])).map(q => q[1] + "=" + q[2]).sort(), ["Tolerance=1%", "mpn=OWN"]);
    }
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  console.log("PASS KiCad project export: every sheet reachable, nets by scope, buses, sheet pins, names, flags and fields");
}
