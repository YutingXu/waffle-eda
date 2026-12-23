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
  // above and Mechanical 2 to 32 (Mechanical is Mechanical 1). canonicalLayer maps a key in any case, its display name
  // (Top Paste, Top Overlay, Mid-Layer 2) or that name without spaces and hyphens (MultiLayer) to the key, else null.
  // Altium's MECHANICAL17 to MECHANICAL32, which its import keeps under that source name (pcb-import.js highMechanical),
  // stay as they are: Mechanical 17 to 19 are other formats' adhesive, margin and glue layers.
  const layerKeys=copper=>[...copper,...Object.keys(names).filter(k=>index(k)<0),...Array.from({length:31},(_,i)=>"Mechanical "+(i+2))];
  function canonicalLayer(value,copper){
    if(/^MECHANICAL(1[7-9]|2\d|3[0-2])$/.test(value))return value;
    const flat=s=>String(s).replace(/[\s_-]/g,"").toLowerCase(),want=flat(value);
    return layerKeys(copper).find(k=>flat(k)===want||flat(name(k))===want)??null;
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
  return Object.freeze({index,name,layerKeys,canonicalLayer,padLayer,boardLayer,overlay,shapeLayer,copperInterval,copperSpan,onLayer,throughSpan,partialSpan,isKeepout});
})();
