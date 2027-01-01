"use strict";
// Net names that differ only in letter case. Altium takes them for one name, Waffle does not.
globalThis.WaffleAltiumNetCase = (() => {
  const capitals=s=>typeof s==="string"?s.toUpperCase():s;
  // The names a sheet connects by: its net tags and wires, its entries, and the hidden pins of its parts.
  const spellings=(d,defs)=>d.items.flatMap(i=>Waffle.isNetTag(i)?[i.text]:i.entries?i.entries.map(e=>e.name):i.kind==="wire"?[i.net]:
    i.kind==="part"?(defs.get(i.def)?.symbol?.pins||[]).map(Waffle.implicitPowerNet):[]).filter(Boolean);
  // A project whose sheets have the names that name() gives; pin() does so for the hidden pins.
  const renamed=(model,sheets,name,pin=name)=>({...model,
    documents:model.documents.map(d=>!sheets.has(d)?d:{...d,items:d.items.map(i=>Waffle.isNetTag(i)?{...i,text:name(i.text)}:i.entries?{...i,entries:i.entries.map(e=>({...e,name:name(e.name)}))}:
      i.kind==="wire"&&i.net?{...i,net:name(i.net)}:i)}),
    library:model.library.map(d=>!d.symbol?.pins?.some(Waffle.implicitPowerNet)?d:{...d,symbol:{...d.symbol,pins:d.symbol.pins.map(p=>Waffle.implicitPowerNet(p)?{...p,connectTo:pin(Waffle.implicitPowerNet(p))}:p)}})});
  // The nets of one compilation that are on the same pins, wires and tags as each net of the other: Map(net => Set).
  function meet(from,to,seen) {
    const met=new Map();
    for(const [id,a] of from.byInstance){
      const b=to.byInstance.get(id);
      for(const map of ["byPin","byWire","byTag"])for(const [k,n] of a[map]){
        const other=b?.[map].get(k);
        if(!n||!other)continue;
        if(!met.has(other))met.set(other,new Set());
        met.get(other).add(n);seen?.(other,a.instance.doc);
      }
    }
    return met;
  }
  // The nets that Altium joins and Waffle does not because their names differ only in letter case: a list of the names
  // of each. The nets are those that meet once every name of the given sheets is in capitals, so scopes, buses and
  // hierarchy count as they do elsewhere. on: only those on this sheet.
  function joined(model,sheets,now,on) {
    const here=new Set(),met=meet(now,WaffleHierarchy.compile(renamed(model,sheets,capitals)),(net,doc)=>{if(!on||doc.id===on.id)here.add(net);});
    return [...met].filter(([net,names])=>names.size>1&&here.has(net)).map(([,names])=>[...names].sort());
  }
  // Each name in capitals to its spellings on the sheets, bus members one by one.
  function spelled(sheets,defs) {
    const out=new Map();
    for(const d of sheets)for(const n of new Set(spellings(d,defs)))for(const m of globalThis.WaffleSchObjects.busMembers(n)){const k=capitals(m);if(!out.has(k))out.set(k,new Set());out.get(k).add(m);}
    return out;
  }
  // The nets of this sheet, and those on the project's other Altium sheets, that Altium joins by letter case.
  function joins(doc,library,project) {
    const docs=(project?.documents||[]).map(d=>d.id===doc.id?doc:d),model={...project,documents:docs.includes(doc)?docs:[...docs,doc],library},defs=new Map(library.map(d=>[d.id,d]));
    const sheets=new Set(model.documents.filter(d=>d.kind==="schematic"&&(d.id===doc.id||/\.schdoc$/i.test(d.sourceName||"")))),all=spelled(sheets,defs);
    if(![...spelled([doc],defs).keys()].some(k=>all.get(k).size>1))return [];
    return joined(model,sheets,WaffleHierarchy.compile(model),doc);
  }
  // The net names of a project written as new Altium files. Of the nets that Altium would join by letter case, or that
  // a board has as two, one keeps its name (one of the sheets, if they have any) and the others get a number, the same
  // on every sheet and board. Members of buses and harnesses, repeated entries and hidden pins keep theirs.
  // Altium knows a differential pair by the ends of its names (_P and _N, + and -): they stay last, and both nets of a
  // pair get the same number.
  // name(n): a name of a sheet as written; net(n): a board's net; joined: the nets that stay joined, by their names.
  function apartNames(project,boardNets) {
    const drawing=model=>new Set(model.documents.filter(d=>d.kind==="schematic")),sheets=drawing(project),defs=new Map(project.library.map(d=>[d.id,d])),same=n=>n;
    const all=spelled(sheets,defs),onBoard=new Map();
    for(const n of boardNets){const k=capitals(n);if(!onBoard.has(k))onBoard.set(k,new Set());onBoard.get(k).add(n);}
    const several=map=>[...map].filter(([,s])=>s.size>1).map(([k])=>k),apart=new Set(several(onBoard));
    if(!apart.size&&!several(all).length)return {name:same,net:same,joined:[]};
    const now=WaffleHierarchy.compile(project),met=several(all).length?joined(project,sheets,now):[];
    const nets=new Map(now.nets.map(n=>[n.name,n]));
    for(const join of met)for(const net of join)for(const n of [net,...nets.get(net)?.names||[]])if(all.get(capitals(n))?.size>1)apart.add(capitals(n));
    const SO=globalThis.WaffleSchObjects,fixed=new Set(),chosen=new Map(),taken=new Set([...all.keys(),...onBoard.keys(),...now.nets.map(n=>capitals(n.name))]);
    for(const d of sheets)for(const i of d.items){
      for(const n of spellings({items:[i]},defs))if(i.kind==="part"||i.kind==="harnessconnector"||SO.isBus(n))for(const m of SO.busMembers(n))fixed.add(m);
        else if(SO.repeatEntry(n))fixed.add(SO.repeatEntry(n));
    }
    const known=n=>[all,onBoard].some(m=>m.get(capitals(n))?.has(n)),parts=n=>/^(.+?)(_[PN]|[+-])$/i.exec(n)?.slice(1)||[n,""];
    const other={P:"N",N:"P",p:"n",n:"p","+":"-","-":"+"},partner=n=>{const [stem,end]=parts(n),m=end&&stem+end.slice(0,-1)+other[end.slice(-1)];return m&&known(m)?m:null;};
    for(const k of apart){
      const drawn=all.get(k)||new Set(),rank=n=>fixed.has(n)?0:fixed.has(partner(n))?1:drawn.has(n)?2:3;
      const list=[...new Set([...drawn,...onBoard.get(k)||[]])].filter(n=>!chosen.has(n)).sort((a,b)=>rank(a)-rank(b)||(a<b?-1:1));
      for(const n of list.slice(1))if(!fixed.has(n)){
        const both=[n,partner(n)].filter(m=>m&&!fixed.has(m)&&!chosen.has(m)),numbered=x=>both.map(m=>{const [stem,end]=parts(m);return stem+"_"+x+end;});
        let x=2;
        while(numbered(x).some(m=>taken.has(capitals(m))))x++;
        numbered(x).forEach((m,i)=>{taken.add(capitals(m));chosen.set(both[i],m);});
      }
    }
    if(!chosen.size)return {name:same,net:same,joined:met};
    // The new names are used only if they leave every net as it was.
    const name=n=>chosen.get(n)??n,model=renamed(project,sheets,name,same),after=WaffleHierarchy.compile(model),to=meet(after,now),back=meet(now,after);
    if([...to.values(),...back.values()].some(s=>s.size>1))return {name:same,net:same,joined:met};
    return {name,net:n=>to.has(n)?[...to.get(n)][0]:name(n),joined:joined(model,drawing(model),after)};
  }
  // The names that the project's nets have when its sheets, with the names that name() gives, are read back from new
  // Altium files: Map(net => Set). A net without a name gets Altium's own there.
  function writtenNames(project,name) {
    const sheets=new Set(project.documents.filter(d=>d.kind==="schematic")),model=renamed(project,sheets,name,n=>n);
    return meet(WaffleHierarchy.compile({...model,documents:model.documents.map(d=>d.kind==="schematic"?{...d,netNaming:"first-pin"}:d)}),WaffleHierarchy.compile(project));
  }
  return {joins,apartNames,writtenNames};
})();
