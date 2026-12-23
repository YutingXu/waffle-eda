"use strict";

// Which layer an object is on: the keys the model stores, the names people read, and the copper a pad, via or
// drawing reaches. Every question here is answered from the key alone; the copper of one board is WaffleStackup's.
globalThis.WaffleLayers = (() => {
  const names={Top:"Top Layer",Bottom:"Bottom Layer",Silk:"Top Overlay","Bottom silk":"Bottom Overlay",Multi:"Multi-Layer",
    "Top mask":"Top Solder","Bottom mask":"Bottom Solder","Top paste":"Top Paste","Bottom paste":"Bottom Paste",
    Keepout:"Keep-Out Layer",Mechanical:"Mechanical 1","Drill guide":"Drill Guide","Drill drawing":"Drill Drawing"};
  const copperIndices=new Map([["Top",0],["Bottom",127]]);
  for(let i=1;i<=126;i++)copperIndices.set("Inner "+i,i);
  const index=layer=>copperIndices.get(layer)??-1;
  function name(layer){
    if(names[layer])return names[layer];
    const mid=index(layer);
    if(mid>0)return "Mid-Layer "+mid;
    return layer;
  }
  // The layer keys a board's objects may use, given its copper (WaffleStackup.copperLayers): the copper, the fixed keys
  // above and Mechanical 2 to 32 (Mechanical is Mechanical 1).
  const drawn=[...Object.keys(names).filter(k=>index(k)<0),...Array.from({length:31},(_,i)=>"Mechanical "+(i+2))];
  const keys=copper=>[...copper,...drawn];
  // Altium's MECHANICAL17 to MECHANICAL32, which its import keeps under that source name (pcb-import.js highMechanical):
  // Mechanical 17 to 19 are other formats' adhesive, margin and glue layers.
  const highMechanical=Array.from({length:16},(_,i)=>"MECHANICAL"+(i+17));
  const known=new Set([...copperIndices.keys(),...drawn,...highMechanical]);
  const flat=s=>s.replace(/[\s_.-]/g,"").toLowerCase(),spelled=new Map();
  for(const k of [...copperIndices.keys(),...drawn])for(const s of [k,name(k)])spelled.set(flat(s),k);
  for(const [k,list] of Object.entries({Top:["F.Cu"],Bottom:["B.Cu"],Silk:["Top silk","Silkscreen","Top silkscreen"],"Bottom silk":["Bottom silkscreen"],
    "Top mask":["Top solder mask"],"Bottom mask":["Bottom solder mask"]}))for(const s of list)spelled.set(flat(s),k);
  for(let i=1;i<=126;i++)for(const s of ["Mid"+i,"In"+i,"In"+i+".Cu"])spelled.set(flat(s),"Inner "+i);
  // The key a name means: a key, its display name (Top Paste, Mid-Layer 2) or another program's common name for it
  // (F.Cu, Top Solder Mask), in any case, with or without spaces, dots and hyphens. null for any other name. Whether a
  // board has the layer is another question: boardKey, null for a copper layer the board has not.
  const key=value=>known.has(value)?value:typeof value==="string"?spelled.get(flat(value))??null:null;

  const boardKey=(value,copper)=>{const k=key(value);return k&&(index(k)<0||copper.includes(k))?k:null;};

  // ---- Names read from outside. The model holds keys only, so a file, a proposal or a tool that names a layer some
  // other way is read through these. A name with no key stays as it is.
  const keyed=value=>key(value)??value;
  // An object whose fields are layers, by to(name) (of two fields for one layer, the one under its key stays): itself
  // when they all are.
  function readFields(map,to){
    const list=Object.entries(map).map(([k,v])=>[to(k),v,k]);
    return list.some(([k,,was])=>k!==was)?Object.fromEntries(list.filter(([k,,was])=>k===was||!Object.hasOwn(map,k))):map;
  }
  // A row (a board object, a footprint's pad or shape, a label row) with to(name) for every layer it names: the
  // row itself when that changes nothing, else a copy.
  function withLayers(row,to){
    let out=row;
    const set=(k,value)=>{if(value===row[k])return;if(out===row)out={...row};out[k]=value;};
    const rows=(list,f)=>{const next=list.map(f);return next.some((r,i)=>r!==list[i])?next:list;};
    for(const k of ["layer","fromLayer","toLayer"])if(row[k]!=null)set(k,to(row[k]));
    const inner=r=>r&&typeof r==="object"?withLayers(r,to):r;
    if(row.padStack)set("padStack",readFields(row.padStack,to));
    if(row.backdrill){
      const b=row.backdrill,sides=Object.entries(b).map(([k,v])=>[k,inner(v)]);
      // One stop, a list of them, or one for each side.
      if(Array.isArray(b))set("backdrill",rows(b,inner));
      else if(b.toLayer!=null)set("backdrill",inner(b));
      else if(sides.some(([k,v])=>v!==b[k]))set("backdrill",Object.fromEntries(sides));
    }
    for(const k of ["boardLabels","hiddenBoardLabels"])if(Array.isArray(row[k]))set(k,rows(row[k],inner));
    return out;
  }
  // The names a board's objects, or a definition's pads and shapes, had before they were read as keys:
  // layerSpellings = {name: [row]}, a row being an object's ID or its place in the footprint. The field is never saved
  // (the file still holds the names). Signatures made over the names are compared with it (asWritten).
  // Most rows name their layers by key: those cost three lookups and no copy.
  const isKey=value=>value==null||known.has(value);
  const inKeys=row=>isKey(row.layer)&&isKey(row.fromLayer)&&isKey(row.toLayer)&&!row.padStack&&!row.backdrill&&!row.boardLabels&&!row.hiddenBoardLabels;
  function read(row,id,spellings){
    return inKeys(row)?row:withLayers(row,name=>{
      const k=keyed(name);
      if(k!==name){const list=spellings[name]||=[];if(list.at(-1)!==id)list.push(id);}
      return k;
    });
  }
  function readList(owner,field,spellings,idOf){
    const list=owner?.[field];if(!Array.isArray(list))return;
    for(let i=0;i<list.length;i++){
      const row=list[i];if(!row||typeof row!=="object")continue;
      const next=read(row,idOf(row,i),spellings);if(next!==row)list[i]=next;
    }
  }
  const keep=(owner,spellings)=>{
    if(!Object.keys(spellings).length)return;
    const all={...owner.layerSpellings};
    for(const [name,list] of Object.entries(spellings))all[name]=[...all[name]||[],...list];
    owner.layerSpellings=all;
  };
  const footprints=def=>[["footprint",def.footprint],...(Array.isArray(def.footprints)?def.footprints:[]).map((fp,i)=>["footprints/"+i,fp])];
  function readDefinition(def){
    if(!def||typeof def!=="object")return def;
    const spellings={};
    for(const [at,fp] of footprints(def))for(const field of ["pads","shapes"])readList(fp,field,spellings,(_,i)=>at+"/"+field+"/"+i);
    keep(def,spellings);
    return def;
  }
  // What a board stores beside its objects: the stack-up, drill pairs, poured copper, labels, length tuning and the
  // names its designer gave its layers.
  function readSettings(doc){
    const none={},rows=(owner,field)=>readList(owner,field,none,()=>""),stack=doc.stackup,drawing=doc.pcbDrawing;
    for(const layers of [stack?.layers,...(Array.isArray(stack?.substacks)?stack.substacks:[]).map(s=>s?.layers)])
      for(const l of Array.isArray(layers)?layers:[])if(l?.key!=null&&keyed(l.key)!==l.key)l.key=keyed(l.key);
    for(const p of Array.isArray(stack?.drillPairs)?stack.drillPairs:[])for(const end of ["from","to"])if(p?.[end]!=null&&keyed(p[end])!==p[end])p[end]=keyed(p[end]);
    rows(drawing,"pours");
    if(drawing?.annotations&&typeof drawing.annotations==="object")for(const k of Object.keys(drawing.annotations))rows(drawing.annotations,k);
    rows(doc.lengthTuning,"meanders");
    if(doc.layerNames&&typeof doc.layerNames==="object"){
      const names=readFields(doc.layerNames,keyed);
      if(names!==doc.layerNames){
        const spellings={};
        for(const name of Object.keys(doc.layerNames))if(keyed(name)!==name)spellings[name]=["layerNames"];
        doc.layerNames=names;keep(doc,spellings);
      }
    }
    return doc;
  }
  // A whole project in place: each value that is already in keys stays the same value.
  function readProject(project){
    for(const def of project.library)readDefinition(def);
    for(const doc of project.documents)if(doc?.kind==="pcb"&&Array.isArray(doc.items)){
      const spellings={};
      readList(doc,"items",spellings,row=>row.id);keep(doc,spellings);readSettings(doc);
    }
    for(const block of project.layoutBlocks||[]){readList(block,"items",{},row=>row.id);(block.library||[]).forEach(readDefinition);}
    return project;
  }
  // What to say of the names that are no layer, when a design opens and when its files are made: a line for each board
  // and one for the footprints. Their objects stay on them, and no reader takes them for another layer.
  function unknownNotes(project){
    const notes=[],tell=(owner,lists)=>{
      const names=new Map();
      for(const list of lists)for(const row of list||[])if(row&&!isKey(row.layer)){const n=JSON.stringify(row.layer);names.set(n,(names.get(n)||0)+1);}
      if(names.size)notes.push(owner+" use layer names that Waffle does not have: "+[...names].map(([n,count])=>n+" ("+count+")").join(", ")+
        ". The objects stay on them, and are in no copper, check or fabrication file.");
    };
    for(const doc of project.documents)if(doc.kind==="pcb")tell("Objects of "+doc.name,[doc.items]);
    tell("Footprints",project.library.flatMap(def=>footprints(def).flatMap(([,fp])=>[fp?.pads,fp?.shapes])));
    return notes;
  }
  // Each row of `spellings` with its names: Map row -> Map key -> name.
  const byRow=new WeakMap();
  function writtenRows(spellings){
    let rows=byRow.get(spellings);
    if(!rows){
      byRow.set(spellings,rows=new Map());
      for(const [name,list] of Object.entries(spellings))for(const id of Array.isArray(list)?list:[]){
        let m=rows.get(id);if(!m)rows.set(id,m=new Map());
        m.set(key(name),name);
      }
    }
    return rows;
  }
  // An object with the layer names its file has. `only`: the keys to give back.
  function itemAsWritten(owner,item,only,id=item.id){
    const names=owner?.layerSpellings&&writtenRows(owner.layerSpellings).get(id);
    return names?withLayers(item,k=>names.has(k)&&(!only||only(k))?names.get(k):k):item;
  }
  function definitionAsWritten(def,only){
    if(!def?.layerSpellings)return def;
    const {layerSpellings,...out}=def;
    const pattern=(fp,at)=>fp&&{...fp,...Object.fromEntries(["pads","shapes"].filter(f=>Array.isArray(fp[f])).map(f=>
      [f,fp[f].map((row,i)=>itemAsWritten(def,row,only,at+"/"+f+"/"+i))]))};
    if(def.footprint)out.footprint=pattern(def.footprint,"footprint");
    if(Array.isArray(def.footprints))out.footprints=def.footprints.map((fp,i)=>pattern(fp,"footprints/"+i));
    return out;
  }
  function documentAsWritten(doc,only){
    if(!doc?.layerSpellings)return doc;
    const {layerSpellings,...out}=doc;
    const names=writtenRows(layerSpellings).get("layerNames");
    return {...out,items:doc.items.map(i=>itemAsWritten(doc,i,only)),...(names&&{layerNames:readFields(doc.layerNames||{},k=>names.get(k)??k)})};
  }
  // A board and its definitions with the names of their files, for a signature of poured copper made over them; null when
  // they were all keys. Copper layers stay keys: an object on "Top Layer" was no copper to the pour that was signed, so
  // that pour is not current now that it is.
  function asWritten(doc,defs){
    if(!doc.layerSpellings&&![...defs?.values()||[]].some(d=>d.layerSpellings))return null;
    const only=k=>index(k)<0&&k!=="Multi";
    return {doc:documentAsWritten(doc,only),defs:new Map([...defs||[]].map(([id,d])=>[id,definitionAsWritten(d,only)]))};
  }
  const padLayer=(item,p)=>p.layer || (p.kind==="via"||p.drill>0?"Multi":item?.layer||"Top");
  const boardLayer=i=>i.layer || (i.kind==="via" || i.kind==="pad"?padLayer(null,i):i.kind==="label"?"Silk":"Top");
  const overlay=item=>item.layer==="Bottom"?"Bottom silk":"Silk";
  const shapeLayer=(item,s)=>s.layer || (s.style==="package"?"Mechanical":s.style==="silk"?overlay(item):item.layer||"Top");
  function copperInterval(from,to,lookup=index){
    const a=lookup(from),b=lookup(to);
    return [Math.min(a,b),Math.max(a,b)];
  }
  function copperSpan(item, lookup=index, last=127){
    if(item?.fromLayer==null && item?.toLayer==null)return [0,last];
    const span=copperInterval(item.fromLayer,item.toLayer,lookup);
    return span[0]>=0 && span[0]!==span[1] ? span : null;
  }
  function onLayer(layer,active,item){
    if(layer===active)return true;
    const c=index(active);
    if(layer!=="Multi" || c<0)return false;
    const span=copperSpan(item);
    return span!==null && span[0]<=c && c<=span[1];
  }
  function throughSpan(p){
    const span=copperSpan(p);
    return span?.[0]===0 && span[1]===127;
  }
  const partialSpan=p=>index(p.fromLayer)>=0 && index(p.toLayer)>=0 && !throughSpan(p);
  // (Text on the Keep-Out Layer is text: it keeps nothing out.)
  const isKeepout=item=>!!item&&(item.keepout===true||item.layer==="Keepout"||/^keep-?out/i.test(item.layer||""))&&item.kind!=="part"&&item.kind!=="label";
  return Object.freeze({index,name,keys,key,boardKey,keyed,withLayers,read,keep,readDefinition,readSettings,readProject,itemAsWritten,definitionAsWritten,documentAsWritten,asWritten,unknownNotes,
    padLayer,boardLayer,overlay,shapeLayer,copperInterval,copperSpan,onLayer,throughSpan,partialSpan,isKeepout});
})();
