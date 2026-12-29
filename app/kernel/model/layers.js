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
  // The file name extension of a copper layer's Gerber file, as Altium Designer writes it.
  const copperExtension=layer=>layer==="Top"?"GTL":layer==="Bottom"?"GBL":"G"+index(layer);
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
  // Altium's MECHANICAL17 and up, which its import keeps under that source name (pcb-import.js highMechanical):
  // Mechanical 17 to 19 are other formats' adhesive, margin and glue layers. Above 32 only an import names one: it is a
  // layer of the boards whose objects are on it (the callers of key and boardKey ask for that), and no unknown name.
  const highMechanical=Array.from({length:16},(_,i)=>"MECHANICAL"+(i+17));
  const known=new Set([...copperIndices.keys(),...drawn,...highMechanical]);
  const imported=value=>/^MECHANICAL[1-9]\d{1,4}$/.test(value)&&+value.slice(10)>32&&+value.slice(10)<=32767;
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
  // other way is read through these. A name with no key stays as it is. (Only the lists of layers to show, a board's
  // layer sets and the project's saved views, stay as they were saved: layer-sets.js and saved-views.js read them.)
  const keyed=value=>key(value)??value;
  const keyedList=list=>[...new Set(list.map(keyed))];
  // An object whose fields are layers, by to(name) (of two fields for one layer, the one under its key stays): itself
  // when they all are.
  function readFields(map,to){
    const list=Object.entries(map).map(([k,v])=>[to(k),v,k]);
    return list.some(([k,,was])=>k!==was)?Object.fromEntries(list.filter(([k,,was])=>k===was||!Object.hasOwn(map,k))):map;
  }
  // Each entry of a list by f, a field of an object with its new value: the list or the object itself when that changes nothing.
  const each=(list,f)=>{if(!Array.isArray(list))return list;const next=list.map(f);return next.some((r,i)=>r!==list[i])?next:list;};
  const withField=(owner,k,value)=>value===owner[k]?owner:{...owner,[k]:value};
  const fieldsBy=(map,f)=>Object.keys(map).reduce((out,k)=>withField(out,k,f(map[k])),map);
  // A row (a board object, a footprint's pad or shape, a label row, a 3D body) with to(name) for every layer
  // it names: the row itself when that changes nothing, else a copy. (Mid, in the stack of a pad or via, is every layer between the
  // outer two: a row of the stack, no layer.)
  function withLayers(row,to){
    let out=row;
    // (A packed row gives its fields through plain. Where the module is not loaded, as in a folder's worker, no row is packed.)
    const set=(k,value)=>{if(value===row[k])return;if(out===row)out={...(globalThis.WafflePackedBoard?.plain(row)||row)};out[k]=value;};
    for(const k of ["layer","fromLayer","toLayer"])if(row[k]!=null)set(k,to(row[k]));
    const inner=r=>r&&typeof r==="object"?withLayers(r,to):r;
    if(row.padStack)set("padStack",readFields(row.padStack,k=>k==="Mid"?k:to(k)));
    if(row.backdrill){
      const b=row.backdrill,sides=Object.entries(b).map(([k,v])=>[k,inner(v)]);
      // One stop, a list of them, or one for each side.
      if(Array.isArray(b))set("backdrill",each(b,inner));
      else if(b.toLayer!=null)set("backdrill",inner(b));
      else if(sides.some(([k,v])=>v!==b[k]))set("backdrill",Object.fromEntries(sides));
    }
    for(const k of ["boardLabels","hiddenBoardLabels","bodies3d"])if(row[k])set(k,each(row[k],inner));
    return out;
  }
  // The names a board's objects and settings, or the rows of a definition's footprints, had before they were read as keys:
  // layerSpellings = {name: [row]}, a row being an object's ID, a setting's field or a place in the footprint. The field
  // is never saved: a save writes the names again (itemAsWritten, settingsAsWritten, definitionAsWritten), so the
  // file and the session name a layer alike. Signatures made over the names are compared with it (asWritten).
  // Most rows name their layers by key: those cost three lookups and no copy.
  const isKey=value=>value==null||known.has(value);
  const inKeys=row=>isKey(row.layer)&&isKey(row.fromLayer)&&isKey(row.toLayer)&&!row.padStack&&!row.backdrill&&!row.boardLabels&&!row.hiddenBoardLabels&&!row.bodies3d;
  const reader=(id,spellings)=>name=>{
    const k=keyed(name);
    if(k!==name){const list=spellings[name]||=[];if(list.at(-1)!==id)list.push(id);}
    return k;
  };
  const read=(row,id,spellings)=>inKeys(row)?row:withLayers(row,reader(id,spellings));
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
    for(const [name,list] of Object.entries(spellings))all[name]=[...new Set([...all[name]||[],...list])];
    owner.layerSpellings=all;
  };
  // A footprint's rows, by field, and a footprint with toOf(field, n) for each of them (null: as it is): the footprint
  // itself when that changes nothing.
  const ROWS=["pads","shapes","bodies3d"];
  const footprintWith=(fp,toOf)=>fp&&ROWS.reduce((out,field)=>withField(out,field,each(fp[field],(row,i)=>{
    const to=row&&toOf(field,i);return to?withLayers(row,to):row;})),fp);
  const footprints=def=>[["footprint",def.footprint],...(Array.isArray(def.footprints)?def.footprints:[]).map((fp,i)=>["footprints/"+i,fp])];
  function readDefinition(def){
    if(!def||typeof def!=="object")return def;
    const spellings={};
    for(const [at,fp] of footprints(def))for(const field of ROWS)readList(fp,field,spellings,(_,i)=>at+"/"+field+"/"+i);
    keep(def,spellings);
    return def;
  }
  // What a board stores beside its objects, by field, with to(name) for every layer: its own 3D bodies, the stack-up
  // with its drill pairs, backdrill pairs and impedance profiles, poured copper and imported labels, length tuning, via templates, via delays and
  // the names its designer gave its layers.
  const placed=to=>row=>row&&typeof row==="object"?withLayers(row,to):row;
  const templates=(library,to)=>library?.list?withField(library,"list",each(library.list,placed(to))):library;
  const settings={
    stackup(stack,to){
      const at=(...ends)=>row=>row?ends.reduce((r,k)=>r[k]==null?r:withField(r,k,to(r[k])),row):row;
      const layers=stack=>stack?.layers?withField(stack,"layers",each(stack.layers,at("key"))):stack;
      // A profile's values by layer, each with the layers it takes for its reference (null: none).
      const reference=row=>row?.reference?withField(row,"reference",each(row.reference,name=>name==null?name:to(name))):row;
      const profile=p=>p?.layers?withField(p,"layers",fieldsBy(readFields(p.layers,to),reference)):p;
      let out=layers(stack.substacks?withField(stack,"substacks",each(stack.substacks,layers)):stack);
      if(out.drillPairs)out=withField(out,"drillPairs",each(out.drillPairs,at("from","to")));
      // (The side a backdrill enters from is top or bottom, or the layer there. Its stop has had three names.)
      const backdrill=row=>at(...["toLayer","stopLayer","to"],...(/^(top|bottom)$/.test(row?.from)?[]:["from"]))(row);
      if(out.backdrillPairs)out=withField(out,"backdrillPairs",each(out.backdrillPairs,backdrill));
      return out.impedanceProfiles?withField(out,"impedanceProfiles",each(out.impedanceProfiles,profile)):out;
    },
    pcbDrawing(drawing,to){
      const out=drawing.pours?withField(drawing,"pours",each(drawing.pours,placed(to))):drawing;
      let labels=out.annotations;
      if(labels&&typeof labels==="object")for(const k of Object.keys(labels))labels=withField(labels,k,each(labels[k],placed(to)));
      return labels===out.annotations?out:{...out,annotations:labels};
    },
    lengthTuning:(tuning,to)=>tuning.meanders?withField(tuning,"meanders",each(tuning.meanders,placed(to))):tuning,
    viaTemplates:templates,
    bodies3d:(bodies,to)=>each(bodies,placed(to)),
    // (The delay of a via by its two layers, as "Top|Inner 1".)
    timing:(timing,to)=>timing.viaDelays?.pairs?withField(timing,"viaDelays",withField(timing.viaDelays,"pairs",readFields(timing.viaDelays.pairs,pair=>pair.split("|").map(to).join("|")))):timing,
    layerNames:readFields
  };
  const SETTINGS=Object.freeze(Object.keys(settings));
  // The board with its settings by toOf(field): the board itself when that changes nothing.
  const withSettings=(doc,toOf)=>SETTINGS.reduce((out,field)=>{
    const value=doc[field],to=value&&typeof value==="object"&&toOf(field);
    return to?withField(out,field,settings[field](value,to)):out;
  },doc);
  function readSettings(doc){
    const spellings={},next=withSettings(doc,field=>reader(field,spellings));
    if(next!==doc)for(const field of SETTINGS)if(next[field]!==doc[field])doc[field]=next[field];
    keep(doc,spellings);
    return doc;
  }
  // A design rule with to(name) for its layers: the values a width or pair rule has by layer, and the layers a routing
  // rule leaves out. (The layers of a parallel segment rule are a choice, no layer.)
  function ruleWith(rule,to){
    const out=rule.layers&&typeof rule.layers==="object"?withField(rule,"layers",readFields(rule.layers,to)):rule;
    const left=each(rule.excluded,to);
    return left===rule.excluded?out:{...out,excluded:[...new Set(left)]};
  }
  // The project's rule book, its rule sets and its via templates with toOf(row) for each rule and for the templates; row:
  // where layerSpellings has their names.
  const booksWith=(project,toOf)=>{
    const list=(book,at)=>book?.list?withField(book,"list",each(book.list,rule=>{const to=rule&&toOf(at+rule.id);return to?ruleWith(rule,to):rule;})):book;
    let out=project.rules?withField(project,"rules",list(project.rules,"rules/")):project;
    const sets=out.ruleSets,to=out.viaTemplates&&toOf("viaTemplates");
    if(to)out=withField(out,"viaTemplates",templates(out.viaTemplates,to));
    return sets?.sets?withField(out,"ruleSets",withField(sets,"sets",each(sets.sets,set=>set?.rules?withField(set,"rules",list(set.rules,"ruleSets/"+set.name+"/")):set))):out;
  };
  const BOOKS=Object.freeze(["rules","ruleSets","viaTemplates"]);
  function readRules(project){
    const spellings={},next=booksWith(project,row=>reader(row,spellings));
    for(const field of BOOKS)if(next[field]!==project[field])project[field]=next[field];
    keep(project,spellings);
    return project;
  }
  function projectAsWritten(project){
    if(!project?.layerSpellings)return project;
    const {layerSpellings,...out}=project;
    return booksWith(out,row=>writer(project,row));
  }
  // A whole project in place: each value that is already in keys stays the same value.
  function readProject(project){
    const had=hasNames(project);
    readRules(project);
    for(const def of project.library)readDefinition(def);
    for(const doc of project.documents)if(doc?.kind==="pcb"&&Array.isArray(doc.items)){
      const spellings={};
      readList(doc,"items",spellings,row=>row.id);keep(doc,spellings);readSettings(doc);
    }
    for(const block of project.layoutBlocks||[]){readList(block,"items",{},row=>row.id);(block.library||[]).forEach(readDefinition);}
    // (A project that comes with its names already read is a copy of one, not a file.)
    if(!had)for(const doc of project.documents)if(doc?.kind==="pcb")signed.reads(doc,project);
    return project;
  }
  const hasNames=project=>project.documents.some(doc=>named(doc,project.library,project));
  // What to say of the names that are no layer, when a design opens and when its files are made: a line for each board
  // and one for the footprints. Their objects stay on them, and no reader takes them for another layer.
  function unknownNotes(project){
    const notes=[],tell=(owner,lists)=>{
      const names=new Map();
      for(const list of lists)for(const row of list||[])if(row&&!isKey(row.layer)&&!imported(row.layer)){const n=JSON.stringify(row.layer);names.set(n,(names.get(n)||0)+1);}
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
  // The name a row's file has for a key; null for a row that was all keys. `only`: the keys to give back.
  function writer(owner,id,only){
    const names=owner?.layerSpellings&&writtenRows(owner.layerSpellings).get(id);
    return names?k=>names.has(k)&&(!only||only(k))?names.get(k):k:null;
  }
  // An object, or a board's settings, with the layer names the file has.
  function itemAsWritten(owner,item,only,id=item.id){
    const to=writer(owner,id,only);
    return to?withLayers(item,to):item;
  }
  const settingsAsWritten=(doc,only)=>doc.layerSpellings?withSettings(doc,field=>writer(doc,field,only)):doc;
  // The names of some objects alone, for a save that sends those objects and not their board; null for none.
  function spellingsOf(doc,ids){
    if(!doc?.layerSpellings)return null;
    const rows=writtenRows(doc.layerSpellings),out={};
    for(const id of ids)for(const name of rows.get(id)?.values()||[])(out[name]||=[]).push(id);
    return Object.keys(out).length?out:null;
  }
  function definitionAsWritten(def,only){
    if(!def?.layerSpellings)return def;
    const {layerSpellings,...out}=def;
    const pattern=(fp,at)=>footprintWith(fp,(field,i)=>writer(def,at+"/"+field+"/"+i,only));
    if(def.footprint)out.footprint=pattern(def.footprint,"footprint");
    if(Array.isArray(def.footprints))out.footprints=def.footprints.map((fp,i)=>pattern(fp,"footprints/"+i));
    return out;
  }
  function documentAsWritten(doc,only){
    if(!doc?.layerSpellings)return doc;
    const {layerSpellings,...out}=settingsAsWritten(doc,only);
    return {...out,items:doc.items.map(i=>itemAsWritten(doc,i,only))};
  }
  // Whether a board, its definitions or its project's rules were read from other names.
  const named=(doc,defs,project)=>[doc,project,...defs?.values()||[]].some(owner=>owner?.layerSpellings);
  // A board, its definitions and its project's rules with the names of their files, for a signature of poured copper made
  // over them; null when they were all keys. Copper layers stay keys: an object on "Top Layer" was no copper to the pour
  // that was signed, so that pour is not current now that it is. (A rule only names a layer: it has its own names.)
  // rules(set): the rules of the board, a set made from the project's, in the same way.
  function asWritten(doc,defs,project){
    if(!named(doc,defs,project))return null;
    const only=k=>index(k)<0&&k!=="Multi";
    return {doc:documentAsWritten(doc,only),defs:new Map([...defs||[]].map(([id,d])=>[id,definitionAsWritten(d,only)])),project:projectAsWritten(project),
      rules:set=>booksWith({rules:set},row=>writer(project,row)).rules};
  }
  // The signatures stored with a board's copper, when some may be made over the names. holds: it is `now`, the signature of
  // the same board in keys, or was seen to stand for it. open: whether to sign the board as written and compare (then
  // settle says what came of it). That costs as much as signing the board, so a signature is asked for once, and those
  // made over keys (made: what this session signs on such a board) never. Only one that did not hold on an edited board
  // is asked again: when the board has the rows it was read with again (asRead: the edit was undone), and once for each
  // file made of the board (again), whose edits may not be the ones it was asked with. Ask for a board that has names
  // only: on another, a signature says nothing of what it was made over.
  const standsFor=new Map(),asked=new Map(),OVER_KEYS=Symbol("keys"),rowsRead=new WeakMap();
  let round=0;
  const remember=(signature,answer)=>{if(asked.size>8192)asked.clear();asked.set(signature,answer);};
  const signed=Object.freeze({
    standsFor:signature=>standsFor.get(signature),
    holds(signature,now){
      const last=standsFor.has(signature)?undefined:asked.get(signature);
      return signature!=null&&(signature===now||(last?.held?last.now:standsFor.get(signature))===now);
    },
    made(signatures,...board){if(named(...board))for(const signature of signatures)if(signature!=null)remember(signature,OVER_KEYS);},
    // earlier: a signature by an earlier version of the pours' signature (polygon-pour.js EARLIER), asked for every board.
    // passing: the board is as a drag has it now. A signature that held there counts for that place, and is asked again after it.
    open(signature,now,doc,earlier,passing){
      if(signature===now){remember(signature,OVER_KEYS);return false;}
      if(standsFor.has(signature))return false;
      const last=asked.get(signature);
      if(last?.held)return !passing||last.now!==now;
      return last===undefined||last!==OVER_KEYS&&last.now!==now&&(earlier||last.round!==round||asRead(doc));
    },
    settle(signature,now,held,passing){if(held&&!passing)standsFor.set(signature,now);else remember(signature,{now,round,held});},
    // What was settled, for a worker that is sent a board: it has not seen the board before its edits. keep: what is known
    // here already stays. The page takes a worker's answers so, for the worker may have looked after an edit.
    pairs:()=>standsFor.size?[...standsFor]:undefined,
    take(pairs,keep=false){for(const [signature,now] of pairs||[])if(!keep||!standsFor.has(signature))standsFor.set(signature,now);},
    again(){round++;},
    // The rows of a board with stored copper, as its project with other names is read, until every signature is settled
    // (release). By the board's drawing, which a view of the board shares.
    reads(doc,project){const d=doc.pcbDrawing;if(d&&(d.pourSignatures||stamps(doc).length)&&named(doc,project.library,project))rowsRead.set(d,doc.items.slice());},
    release(doc,signatures){if(rowsRead.has(doc.pcbDrawing)&&[...signatures,...stamps(doc)].every(s=>standsFor.has(s)||asked.get(s)===OVER_KEYS))rowsRead.delete(doc.pcbDrawing);}
  });
  const stamps=doc=>[doc.sourcePourSignature,doc.pcbDrawing.importedPourSignature].filter(stamp=>stamp!=null);
  function asRead(doc){
    const rows=rowsRead.get(doc.pcbDrawing);if(!rows)return false;
    let at=0;
    for(const row of rows){
      const item=doc.items[at];
      if(item===row||item?.id===row.id&&JSON.stringify(item)===JSON.stringify(row))at++;
      // (A view of the board without its polygons.)
      else if(row.kind!=="polygon"||item?.id===row.id)return false;
    }
    return at===doc.items.length;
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
  // The copper layers the drill of a pad or via passes through, whether or not it has a land there: a via's span, and
  // every layer for a pad on Multi or on one copper layer (its land is there, its hole goes through the board). null
  // without a drill, and for a pad on a layer that is no copper. What a back-drill takes away is backdrillOn's.
  function holeSpan(item,parent){
    if(!(item.drill>0))return null;
    if(item.kind==="via")return copperSpan(item);
    const layer=padLayer(parent,item);
    return layer==="Multi"||index(layer)>=0?copperSpan(null):null;
  }
  // The back-drill that takes the barrel of `via` away on a copper layer, {side, stopLayer, drill, stubMax}, or null: of
  // two the wider one. It bores BACKDRILL_OVERSIZE mm wider than the drill where it names no diameter. (Asked of every
  // back-drilled via on every layer: nothing is allocated but the answer.)
  const BACKDRILL_OVERSIZE=.2;
  const plain=o=>o!==null&&typeof o==="object"&&!Array.isArray(o),sixDigits=v=>Math.round(v*1e6)/1e6+0;
  function backdrillReach(via,raw,side,i){
    if(!plain(raw))return null;
    const stop=index(raw.toLayer);
    if(stop<0||!crossesSpan(via,stop)||(side==="bottom"?i<=stop:i>=stop))return null;
    return {side,stopLayer:raw.toLayer,drill:sixDigits(Number.isFinite(raw.diameter)&&raw.diameter>0?raw.diameter:(via.drill||0)+BACKDRILL_OVERSIZE),
      stubMax:Number.isFinite(raw.stubMax)&&raw.stubMax>=0?sixDigits(raw.stubMax):.2};
  }
  function crossesSpan(via,i){const span=copperSpan(via);return span!==null&&span[0]<=i&&i<=span[1];}
  function backdrillOn(via,layer){
    const bd=via?.backdrill,i=index(layer);
    if(!bd||i<0||!crossesSpan(via,i))return null;
    if(!Array.isArray(bd)){
      if(!plain(bd))return null;
      if(!plain(bd.top)&&!plain(bd.bottom))return backdrillReach(via,bd,bd.from==="bottom"?"bottom":"top",i);
      const top=backdrillReach(via,bd.top,"top",i),bottom=backdrillReach(via,bd.bottom,"bottom",i);
      return top&&bottom?(bottom.drill>top.drill?bottom:top):top||bottom;
    }
    let best=null,seenTop=false,seenBottom=false;
    for(const raw of bd){
      if(!plain(raw))continue;
      const side=(raw.side??raw.from)==="bottom"?"bottom":"top";
      if(side==="bottom"?seenBottom:seenTop)continue;
      if(index(raw.toLayer)>=0){if(side==="bottom")seenBottom=true;else seenTop=true;}
      const hit=backdrillReach(via,raw,side,i);
      if(hit&&(!best||hit.drill>best.drill))best=hit;
    }
    return best;
  }
  // Whether the drill of a pad or via has its wall on a copper layer, with a land there or without: the drill passes the
  // layer (holeSpan) and no back-drill took the barrel away. Every reader that asks which layers a hole meets asks
  // this. `board` is the board the hole is in: the answer depends on where on it the hole lies (holeLayers).
  function holeOn(item,parent,layer,board){
    const span=holeSpan(item,parent),i=index(layer);
    if(span===null||i<span[0]||i>span[1]||item.backdrill&&backdrillOn(item,layer))return false;
    const here=holeLayers(item,parent,board);
    return here===null||here.includes(key(layer));
  }
  // ---- The regions of a rigid-flex board. Each has the copper of its own layer stack, a part of the board's or all of
  // it, so a hole meets the layers of the region its centre lies in. Their reader (rigid-flex.js regionsResolved) is
  // given here by its own module.
  let readRegions=null;
  const regionsFrom=read=>{readRegions=read;};
  // Whether a board may have another stack from place to place: it stores regions and stacks for them.
  const splitStack=board=>board?.stackup?.substacks?.length>0&&board.stackup.regions?.length>0;
  // The regions of such a board, or null for every other one.
  function regionsOf(board){
    if(!splitStack(board))return null;
    if(!readRegions)throw Error("The board's regions have layer stacks of their own, and the module that reads them (rigid-flex.js) is not loaded.");
    return readRegions(board);
  }
  // The copper layers the hole of a pad or via, or a via without one, meets where it lies, in stack order: those of its
  // span that its region has. They may have a gap, and there may be none. null: all of its span, as on a board of one
  // stack, in no region, and for a pad without a drill. Whoever asks for many holes at once gives the regions
  // (regionsOf) himself.
  function holeLayers(item,parent,board,regions=regionsOf(board)){
    const via=item.kind==="via";
    if(!regions||!via&&!(item.drill>0))return null;
    const region=regions.regionAt(parent?globalThis.Waffle.world([item.x,item.y],parent):[item.x,item.y]);
    if(!region?.lacks.length)return null;
    const span=via?copperSpan(item):holeSpan(item,parent);
    if(!span)return via?[]:null;
    const within=i=>i>=span[0]&&i<=span[1];
    return region.lacks.some(within)?region.copper.filter(k=>within(index(k))):null;
  }
  // The layers of `copper` a hole is drilled through that its region has not, for its answer `here` of holeLayers. It has no
  // land and joins nothing there, but it can reach over the region's edge: other copper keeps clear of its wall.
  function holeBeyond(item,parent,copper,here){
    const span=here&&holeSpan(item,parent);
    return span?copper.filter(k=>{const i=index(k);return i>=span[0]&&i<=span[1]&&!here.includes(k)&&!backdrillOn(item,k);}):[];
  }
  // Whether the lands of a pad or via are apart, each there to a rule by layer on its own layer alone: they may differ along
  // the stack, or its board region has not all of its layers (`here`). Any other is one piece on every layer of its span.
  const landsApart=(p,here)=>here!==null||!!(p.stackMode&&p.stackMode!=="simple"||p.backdrill||p.kind==="via"&&p.shape&&p.shape!=="round");
  // The span of a pad's or via's copper, [first, last], as narrow as the layers it meets where it lies (holeLayers):
  // `span` itself where they are all of it, and null for none. Between the two a layer may be missing: no copper is there.
  function spanHere(span,item,parent,board,regions){
    const here=holeLayers(item,parent,board,regions);
    return here===null?span:here.length?[index(here[0]),index(here.at(-1))]:null;
  }
  // The layer rows of the stack a hole is drilled in, where that is not the board's main one; else null.
  function stackHere(item,parent,board,regions=regionsOf(board)){
    const region=regions?.regionAt(parent?globalThis.Waffle.world([item.x,item.y],parent):[item.x,item.y]);
    return region&&region.stack!=="main"?region.layers:null;
  }
  // landLayers: a hole as the canvas shows it (pcb-appearance.js shown), whose layers may have a gap or be one alone.
  function onLayer(layer,active,item){
    if(layer===active)return true;
    const c=index(active);
    if(layer!=="Multi" || c<0)return false;
    if(item?.landLayers?.length)return item.landLayers.some(k=>index(k)===c);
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
  return Object.freeze({index,copperExtension,name,keys,key,boardKey,keyed,keyedList,readFields,withLayers,footprintWith,read,keep,readDefinition,SETTINGS,readSettings,BOOKS,readRules,readProject,
    itemAsWritten,settingsAsWritten,definitionAsWritten,documentAsWritten,projectAsWritten,spellingsOf,named,asWritten,signed,unknownNotes,
    padLayer,boardLayer,overlay,shapeLayer,copperInterval,copperSpan,holeSpan,BACKDRILL_OVERSIZE,backdrillOn,holeOn,regionsFrom,splitStack,regionsOf,holeLayers,holeBeyond,landsApart,spanHere,stackHere,onLayer,throughSpan,partialSpan,isKeepout});
})();
