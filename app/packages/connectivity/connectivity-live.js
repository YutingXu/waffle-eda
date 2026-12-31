"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// WaffleConnectivityLive (lazy, prefetched at idle): incremental connectivity.js inspect().
// Per document: each item's entities and features (kept while the hash of the item's JSON, less
// non-copper part fields, and its footprint's definition are unchanged; a feature's geometry only while
// a pass runs: Feature below), the contact graph between features (a grid finds the neighbours of
// changed features only; each feature lists those it touches), and each net's airwires while its
// islands are the same entities. The result equals inspectFull's (nets, shorts, airwires, net ties,
// excluded, unassigned): a short names the least contact of two nets on its island (connectivity.js
// order), which the contacts of the island give whatever order they were found in.
// stats.candidates is the pairs tested in this pass. Board cutout changes invalidate the copper cache.
// The islands themselves are kept too (kept below), with their shorts, while no pour joins copper: an
// edit the journal names then costs the islands its objects touch, and each net keeps its airwire
// tree (kept airwires below), which costs the anchors that changed. The net ties are kept by
// components above the islands: an edit answers again the ties that read what it changed, at the cost
// of their contacts.
globalThis.WaffleConnectivityLive = (() => {
  const {EPS,cmp,sets,contact,contactAt,builder,airwireEdges,joinIslandLinks,sameNetRegionComponents,order,witness,lessPair,shortKey,pairKey,shortState,restate,terminals}=WaffleConnectivity.kit;
  const hasLinkedPours=pours=>globalThis.WafflePCBPours?.hasLinkedPours?WafflePCBPours.hasLinkedPours(pours):!!pours?.some(r=>r.links?.length>1);
  // (an entity's own features, and where two entities in contact meet: a short's marker)
  const addOne=(l,x)=>!l?x:Array.isArray(l)?(l.length<16?l.concat([x]):(l.push(x),l)):[l,x];
  const eachOne=(l,fn)=>{if(!l)return;if(Array.isArray(l))for(let i=0;i<l.length;i++)fn(l[i]);else fn(l);};
  const featuresOf=e=>!e.fs?[]:Array.isArray(e.fs)?e.fs.map(f=>f.shape):[e.fs.shape],meetAt=(a,b)=>contactAt(a,b,featuresOf);
  const caches=new WeakMap(),BIG=24,FACTOR=8,MAX_LEVEL=5,OFF=16384,MASK=32767,CHUNK=2048,CUTOUT_CHUNK=64,SCOPE_MAX=256,NEXT_TASK=Symbol();
  const qx0=new Float64Array(MAX_LEVEL+1),qx1=new Float64Array(MAX_LEVEL+1),qy0=new Float64Array(MAX_LEVEL+1),qy1=new Float64Array(MAX_LEVEL+1);
  // A text's hash: two 32-bit FNV-style lanes in one number below 2^53 (a print keeps a number, not
  // its text).
  function hashText(s){
    let a=0x811c9dc5,b=0x9747b28c;
    for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);a=Math.imul(a^c,16777619);b=Math.imul(b^c,0x5bd1e995);b^=b>>>15;}
    return (a>>>0)*2097152+((b^s.length)&2097151);
  }
  // An item's print: the hash of its JSON, less the part fields no copper depends on (the builder never
  // reads them), so a BOM edit of a comment, parameter or DNP flag keeps the part's features and contacts.
  const NON_COPPER=new Set(["value","parameters","dnp"]);
  function printOf(i){
    if(i?.kind!=="part"||!(Object.hasOwn(i,"value")||Object.hasOwn(i,"parameters")||Object.hasOwn(i,"dnp")))return hashText(JSON.stringify(i)??"");
    const o={};for(const k of Object.keys(i))if(!NON_COPPER.has(k))o[k]=i[k];
    return hashText(JSON.stringify(o));
  }
  // A definition's copper print: the hash of the fields the builder (resolveFootprint) and the net ties
  // read; its lifecycle, symbol, parameters and the rest never reach the copper. (1 + the hash: 0 is no
  // definition.)
  const printNumber=d=>1+hashText(JSON.stringify([d.footprint,d.footprints,d.activeFootprint,d.footprintName,d.netTie,d.netTieGroups,d.componentKind]));
  // A feature as the graph keeps it: its box, layers and contacts. Its geometry (points, radius, hole, packed
  // pieces), which only a contact test and a short's marker read, is the builder's feature at its place
  // (ord) in the record's shapes: there from the pass that built it until a pass publishes, and built again
  // from the object when a later pass tests it (but for the regions costly() to cut in pieces again).
  function allocBox(c,b){
    const bi=c.freeBoxes.length?c.freeBoxes.pop():c.boxCount++;
    const o=bi*4;
    if(o+4>c.boxes.length){const next=new Float64Array(Math.max(1024,c.boxes.length*2));next.set(c.boxes);c.boxes=next;}
    c.boxes[o]=b[0];c.boxes[o+1]=b[1];c.boxes[o+2]=b[2];c.boxes[o+3]=b[3];
    return bi;
  }
  class Feature{
    constructor(c,s,ord){
      this.bi=allocBox(c,s.box);
      this.ls=(s.layers[0]<<12)|s.layers[1];
      this.e=s.e;this.ord=ord;this.links=null;this.q=0;this.placed=false;
    }
    get shape(){const r=this.e.rec;return (r.graph.builder&&r.shapes||shapesOf(r))[this.ord];}
  }
  const read=(B,i)=>{B.entities.length=0;B.features.length=0;B.excluded=0;B.unassigned=0;B.item(i);};
  const sameFeature=(B,f,s)=>{const o=f.bi*4;return (f.ls>>12)===s.layers[0]&&(f.ls&4095)===s.layers[1]&&Object.is(B[o],s.box[0])&&Object.is(B[o+1],s.box[1])&&Object.is(B[o+2],s.box[2])&&Object.is(B[o+3],s.box[3]);};
  const finiteFeature=(B,f)=>{const o=f.bi*4;return Number.isFinite(B[o])&&Number.isFinite(B[o+1])&&Number.isFinite(B[o+2])&&Number.isFinite(B[o+3]);};
  // The geometry must be the one the record's contacts were found with, or the pass ends without an answer
  // (inspectStages): UNRECORDED, the object was changed in place and the journal does not name it yet (a
  // drag), so the graph waits for that edit; OUTDATED, something else its copper is read from changed.
  const UNRECORDED=Symbol("unrecorded"),OUTDATED=Symbol("outdated");
  function shapesOf(r){
    const c=r.graph,B=c.builder;
    if(!B)throw Error("A feature's geometry is read outside a connectivity pass.");
    if(printOf(r.item)!==r.print)throw UNRECORDED;
    read(B,r.item);
    if(B.features.length!==r.feats.length||!r.feats.every((f,k)=>sameFeature(c.boxes,f,B.features[k])))throw OUTDATED;
    c.hot.push(r);
    return r.shapes=B.features.slice();
  }
  // Cutting a region in convex pieces takes time by the square of its corners, and as long when it cannot be
  // cut and is its edges instead (a logo of a thousand: tens of milliseconds, for each edit beside it). A
  // record whose regions together take more than one of some sixty corners (a fraction of a millisecond)
  // keeps its geometry; a teardrop or a pad is far below.
  function costly(r){
    const ents=r.ents,shapes=r.shapes;
    let work=0;
    for(let i=0;i<ents.length;i++){
      const e=ents[i],fs=e.fs;
      if(!fs)continue;
      const isReg=e.kind==="region";
      let n=0;
      eachOne(fs,f=>{const s=shapes[f.ord];if(s.flat)n+=s.flat.length;else if(s.pieces)for(const p of s.pieces)n+=2*p.core.length;else if(isReg)n+=2;});
      work+=n*n;
    }
    return work>16384;
  }
  // Multi-level spatial pyramid: level 0 uses cell size c.cell, level m uses c.cell * 8^m.
  // Small features live at level 0 with zero extra overhead while c.maxLevel === 0; long tracks and
  // large regions live at coarser levels so neither big-vs-all nor small-vs-big degrades to O(N * B).
  function boxBounds(c,bx0,by0,bx1,by1){
    const cell=c.cell;
    let x0=Math.floor((bx0-EPS)/cell),x1=Math.floor((bx1+EPS)/cell);
    let y0=Math.floor((by0-EPS)/cell),y1=Math.floor((by1+EPS)/cell);
    for(let m=0;m<=MAX_LEVEL;m++){
      qx0[m]=x0;qx1[m]=x1;qy0[m]=y0;qy1[m]=y1;
      if(x1-x0<=BIG&&y1-y0<=BIG&&x0>=-OFF&&x1<OFF&&y0>=-OFF&&y1<OFF)return m;
      x0=Math.floor(x0/FACTOR);x1=Math.floor(x1/FACTOR);
      y0=Math.floor(y0/FACTOR);y1=Math.floor(y1/FACTOR);
    }
    return MAX_LEVEL+1;
  }
  function markOccupied(c,lv,x,y,k){
    const occ=c.occ,grids=c.grids;
    while(lv<MAX_LEVEL){
      const px=x>>3,py=y>>3,pk=((px+OFF)<<15)|(py+OFF);
      const next=occ[lv+1];
      const kids=next.get(pk);
      const was=!!kids||!!grids[lv+1]?.has(pk);
      if(kids)kids.push(k);else next.set(pk,[k]);
      if(was)return;
      x=px;y=py;k=pk;lv++;
    }
  }
  function unmarkOccupied(c,lv,x,y,k){
    const occ=c.occ,grids=c.grids;
    while(lv<MAX_LEVEL){
      const px=x>>3,py=y>>3,pk=((px+OFF)<<15)|(py+OFF);
      const next=occ[lv+1],kids=next.get(pk);
      if(!kids)return;
      const idx=kids.indexOf(k);
      if(idx>=0){kids[idx]=kids[kids.length-1];kids.pop();}
      if(kids.length)return;
      next.delete(pk);
      if(grids[lv+1]?.has(pk))return;
      x=px;y=py;k=pk;lv++;
    }
  }
  function ensureOcc(c){
    if(c.occ)return;
    c.occ=Array.from({length:MAX_LEVEL+1},()=>new Map());
    for(const k of c.grid.keys())markOccupied(c,0,(k>>15)-OFF,(k&MASK)-OFF,k);
  }
  function unplace(c,f){
    const B=c.boxes,o=f.bi*4;
    if(c.big.delete(f)||!finiteFeature(B,f))return;
    const m=boxBounds(c,B[o],B[o+1],B[o+2],B[o+3]);
    if(m>MAX_LEVEL)return;
    const grid=c.grids[m];
    if(!grid)return;
    const x0=qx0[m],x1=qx1[m],y0=qy0[m],y1=qy1[m],occ=c.occ;
    for(let x=x0;x<=x1;x++){
      const xk=(x+OFF)<<15;
      for(let y=y0;y<=y1;y++){
        const k=xk|(y+OFF),l=grid.get(k);
        if(!l)continue;
        const i=l.indexOf(f);
        if(i>=0){l[i]=l[l.length-1];l.pop();}
        if(!l.length){
          grid.delete(k);
          if(occ&&(m===0||!occ[m].has(k)))unmarkOccupied(c,m,x,y,k);
        }
      }
    }
  }
  // A contact: each feature lists the other (c.contacts counts them).
  function link(c,a,b){a.links=addOne(a.links,b);b.links=addOne(b.links,a);c.contacts++;}
  function unlinkOne(o,f){
    const l=o.links;
    if(!l)return;
    if(l===f){o.links=null;return;}
    if(Array.isArray(l)){
      const i=l.indexOf(f);
      if(i>=0){if(l.length===2)o.links=l[1-i];else{l[i]=l[l.length-1];l.pop();}}
    }
  }
  function unlink(c,f){
    const l=f.links;
    if(!l)return;
    if(Array.isArray(l))for(let i=0;i<l.length;i++){c.contacts--;unlinkOne(l[i],f);}
    else{c.contacts--;unlinkOne(l,f);}
    f.links=null;
  }
  function testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1){
    const B=c.boxes;
    let tested=0;
    for(let i=0;i<l.length;i++){
      const g=l[i];
      if(g.q===stamp||g.e===fe)continue;
      g.q=stamp;
      const o=g.bi*4;
      if(B[o]>ex1||bx0>B[o+2]+EPS||B[o+1]>ey1||by0>B[o+3]+EPS||fl1<(g.ls>>12)||(g.ls&4095)<fl0)continue;
      tested++;if(contact(f.shape,g.shape))link(c,f,g);
    }
    return tested;
  }
  function testBig(c,f,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1){
    const B=c.boxes;
    let tested=0;
    for(const g of c.big){
      if(g.q===stamp||g.e===fe)continue;
      g.q=stamp;
      const o=g.bi*4;
      if(B[o]>ex1||bx0>B[o+2]+EPS||B[o+1]>ey1||by0>B[o+3]+EPS||fl1<(g.ls>>12)||(g.ls&4095)<fl0)continue;
      tested++;if(contact(f.shape,g.shape))link(c,f,g);
    }
    return tested;
  }
  function testUp(c,f,fromLv,x0,x1,y0,y1,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1){
    const grids=c.grids,maxL=c.maxLevel;
    let tested=0,ux0=x0,ux1=x1,uy0=y0,uy1=y1;
    for(let m=fromLv+1;m<=maxL;m++){
      ux0>>=3;ux1>>=3;uy0>>=3;uy1>>=3;
      const gm=grids[m];
      if(!gm||!gm.size)continue;
      for(let x=ux0;x<=ux1;x++){
        const xk=(x+OFF)<<15;
        for(let y=uy0;y<=uy1;y++){
          const l=gm.get(xk|(y+OFF));
          if(l)tested+=testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
        }
      }
    }
    return tested;
  }
  function visitDown(c,f,lv,kids,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1){
    const gl=c.grids[lv],ol=lv>0?c.occ[lv]:null;
    const ax0=qx0[lv],ax1=qx1[lv],ay0=qy0[lv],ay1=qy1[lv];
    let tested=0;
    for(let i=0;i<kids.length;i++){
      const ck=kids[i],cx=(ck>>15)-OFF,cy=(ck&MASK)-OFF;
      if(cx<ax0||cx>ax1||cy<ay0||cy>ay1)continue;
      if(gl){const l=gl.get(ck);if(l)tested+=testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);}
      if(ol){const gk=ol.get(ck);if(gk)tested+=visitDown(c,f,lv-1,gk,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);}
    }
    return tested;
  }
  // A feature's contacts with what is already placed; then it is placed itself.
  function connect(c,f,stamp,all){
    const B=c.boxes,at=f.bi*4,bx0=B[at],by0=B[at+1],bx1=B[at+2],by1=B[at+3];
    if(!finiteFeature(B,f)){c.odd.add(f);return 0;}
    const fe=f.e,fl0=f.ls>>12,fl1=f.ls&4095,ex1=bx1+EPS,ey1=by1+EPS;
    const own=boxBounds(c,bx0,by0,bx1,by1);
    let tested=0;
    // (a test that ends the pass, shapesOf, leaves no contact of a feature that is not placed)
    try{
      if(own>MAX_LEVEL){
        for(const r of all){
          const fs=r.feats;
          for(let i=0;i<fs.length;i++){
            const g=fs[i];
            if(!g.placed||g.q===stamp||g.e===fe)continue;
            g.q=stamp;
            const o=g.bi*4;
            if(B[o]>ex1||bx0>B[o+2]+EPS||B[o+1]>ey1||by0>B[o+3]+EPS||fl1<(g.ls>>12)||(g.ls&4095)<fl0)continue;
            tested++;if(contact(f.shape,g.shape))link(c,f,g);
          }
        }
        c.big.add(f);f.placed=true;
        return tested;
      }
      const x0=qx0[own],x1=qx1[own],y0=qy0[own],y1=qy1[own];
      if(own===0){
        const grid=c.grid;
        if(x0===x1&&y0===y1){
          const k=((x0+OFF)<<15)|(y0+OFF),l=grid.get(k);
          if(l)tested+=testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
          if(c.maxLevel>0)tested+=testUp(c,f,0,x0,x1,y0,y1,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
          if(c.big.size)tested+=testBig(c,f,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
          if(l)l.push(f);else{grid.set(k,[f]);if(c.occ)markOccupied(c,0,x0,y0,k);}
          f.placed=true;
          return tested;
        }
        for(let x=x0;x<=x1;x++){
          const xk=(x+OFF)<<15;
          for(let y=y0;y<=y1;y++){
            const l=grid.get(xk|(y+OFF));
            if(l)tested+=testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
          }
        }
        if(c.maxLevel>0)tested+=testUp(c,f,0,x0,x1,y0,y1,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
        if(c.big.size)tested+=testBig(c,f,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
        for(let x=x0;x<=x1;x++){
          const xk=(x+OFF)<<15;
          for(let y=y0;y<=y1;y++){
            const k=xk|(y+OFF),l=grid.get(k);
            if(l)l.push(f);else{grid.set(k,[f]);if(c.occ)markOccupied(c,0,x,y,k);}
          }
        }
        f.placed=true;
        return tested;
      }
      ensureOcc(c);
      const grids=c.grids,occ=c.occ;
      const ownGrid=grids[own]||(grids[own]=new Map()),ownOcc=occ[own];
      for(let x=x0;x<=x1;x++){
        const xk=(x+OFF)<<15;
        for(let y=y0;y<=y1;y++){
          const k=xk|(y+OFF),l=ownGrid.get(k);
          if(l)tested+=testList(c,f,l,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
          const kids=ownOcc.get(k);
          if(kids)tested+=visitDown(c,f,own-1,kids,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
        }
      }
      if(c.maxLevel>own)tested+=testUp(c,f,own,x0,x1,y0,y1,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
      if(c.big.size)tested+=testBig(c,f,stamp,fe,bx0,by0,ex1,ey1,fl0,fl1);
      for(let x=x0;x<=x1;x++){
        const xk=(x+OFF)<<15;
        for(let y=y0;y<=y1;y++){
          const k=xk|(y+OFF),l=ownGrid.get(k);
          if(l)l.push(f);
          else{
            const was=ownOcc.has(k);
            ownGrid.set(k,[f]);
            if(!was)markOccupied(c,own,x,y,k);
          }
        }
      }
      if(own>c.maxLevel)c.maxLevel=own;
    }catch(e){unlink(c,f);throw e;}
    f.placed=true;
    return tested;
  }
  // Views: online DRC (drc-view.js) checks a neighbourhood as {...board, items: nearby}, a new object
  // each time that shares every other field with its board. A cache for it would be built once and
  // dropped; building one tests and keeps every contact, where the full pass stops at the first
  // contact that joins two islands, so a view takes the full pass (on a board of stacked parts, where
  // every pad touches every other, that is milliseconds against a second).
  const boards=new Map(),Weak=globalThis.WeakRef;
  function isView(doc){
    const b=Weak&&doc.id!=null?boards.get(doc.id)?.deref():null;
    if(!b||b===doc||b.items===doc.items)return false;
    const ks=Object.keys(doc);if(ks.length!==Object.keys(b).length)return false;
    for(const k of ks)if(k!=="items"&&doc[k]!==b[k])return false;
    return true;
  }
  // Stable sort in runs, so a pass with many shorts yields while it orders them.
  function* sortRuns(values, compare, current){
    const n=values.length;
    if(n<=CHUNK)return values.sort(compare);
    let src=values,dst=new Array(n);
    for(let start=0;start<n;start+=CHUNK){
      const run=src.slice(start,start+CHUNK).sort(compare);
      for(let i=0;i<run.length;i++)src[start+i]=run[i];
      yield;if(!current())return null;
    }
    for(let width=CHUNK;width<n;width*=2){
      for(let start=0;start<n;start+=2*width){
        const mid=Math.min(start+width,n),end=Math.min(mid+width,n);
        let a=start,b=mid;
        for(let i=start;i<end;i++){
          dst[i]=b===end||a<mid&&compare(src[a],src[b])<=0?src[a++]:src[b++];
          if((i+1)%CHUNK===0){yield;if(!current())return null;}
        }
      }
      [src,dst]=[dst,src];
    }
    return src;
  }
  // Multiple feature contacts between the same two entities are one adjacency.
  function neighbours(record,out){
    if(record.ents.length>32||record.feats.length>128)return false;
    for(const e of record.ents)out.set(e,new Set());
    let contacts=0;
    for(const f of record.feats){
      const links=f.links;
      if(!links)continue;
      if(Array.isArray(links)){
        if((contacts+=links.length)>256)return false;
        const s=out.get(f.e);for(let i=0;i<links.length;i++)s.add(links[i].e);
      }else{
        if(++contacts>256)return false;
        out.get(f.e).add(links.e);
      }
    }
    return true;
  }
  // The objects of a pass that were changed in place, each with its record before and after:
  // the neighbours of what goes are read before the contact graph changes. null when an object is
  // too large for the comparison (the islands it touches are then found again).
  function replacementPlan(pairs){
    const before=new Map(),prior=new Map();
    for(const [old,next] of pairs){
      if(old.ents.length!==next.ents.length||old.feats.length!==next.feats.length)return null;
      for(let j=0;j<old.ents.length;j++){
        const a=old.ents[j],b=next.ents[j];
        if(a.key!==b.key||a.kind!==b.kind||a.net!==b.net||a.pin!==b.pin||!a.twin!==!b.twin||a.tie?.tie!==b.tie?.tie||!a.tie?.bridge!==!b.tie?.bridge)return null;
        prior.set(b,a);
      }
      if(!neighbours(old,before))return null;
      next.index=old.index;
    }
    return {before,prior};
  }
  // Unchanged neighbours preserve every island. Match all replacement entities
  // together so contacts between two moved items compare against their old endpoints.
  function sameNeighbours(pairs,{before,prior}){
    const after=new Map();
    for(const [,next] of pairs){
      after.clear();
      if(!neighbours(next,after))return false;
      for(const [b,now] of after){
        const was=before.get(prior.get(b));
        if(was.size!==now.size)return false;
        for(const e of now)if(!was.has(prior.get(e)||e))return false;
      }
    }
    return true;
  }
  // ---- kept airwires
  // A net's airwires are the minimum spanning tree of its islands, an island pair weighing what its
  // nearest two anchors weigh (squared length, then the key of the two ends): airwireEdges' tree,
  // in its order (by weight). wires(name) keeps that tree from one pass to the next:
  //   points  each anchor of each island (its pads' when it has pads, as airwireEdges takes them), in
  //           a k-d tree whose leaves take the points that come and give up those that go
  //   out     per point p and per octant around it, the nearest other points (all of them at that
  //           distance), and every point closer than a nanometre (near). A pair (p, q) that joins two
  //           islands in the tree is among them: a point r of the octant of q nearer p than q is
  //           also nearer q than p is (the octant is 45 degrees wide), so p-r-q weighs less than
  //           p-q, whichever islands r is on. ins: the points whose out holds this one.
  //   tree    the wires in a link-cut tree, for the heaviest wire on the path between two islands
  // An island that goes cuts the tree into pieces: every piece but the largest is walked (the walks
  // take turns, so the largest is the one left unfinished), and the lightest pairs out of the
  // walked pieces join the pieces again (the pairs of a wire of the new tree are in the out of both
  // ends). An island that comes offers the pairs in the out of its points, lightest first: each joins
  // two parts, or takes the place of the heaviest wire on the path it closes when lighter.
  const NEAR=1e-12,LEAF=16;
  // The octant of the direction (dx, dy), 0..7 counterclockwise from +x, each [k*45, (k+1)*45)
  // degrees; by comparisons only, so the octant of (-dx, -dy) is the opposite one exactly.
  const octant=(dx,dy)=>dy>=0?(dx>0?(dy<dx?0:1):dy>0?(-dx<dy?2:3):4):(dx<0?(-dy<-dx?4:5):(dx<-dy?6:7));
  const boxDist=(x,y,n)=>{const dx=Math.max(n.x0-x,0,x-n.x1),dy=Math.max(n.y0-y,0,y-n.y1);return dx*dx+dy*dy;};
  // The octants around (x, y) that meet the box of node n: those of its corners and between them
  // (a box that does not hold the point is seen under less than half a turn, and a point in it
  // differs from (x, y) between the corners' differences, rounding being monotonic).
  function arc(x,y,n){
    if(x>=n.x0&&x<=n.x1&&y>=n.y0&&y<=n.y1)return 255;
    const o=octant(n.x0-x,n.y0-y);let lo=0,hi=0,r;
    r=(octant(n.x1-x,n.y0-y)-o+8)&7;if(r>4)r-=8;if(r<lo)lo=r;if(r>hi)hi=r;
    r=(octant(n.x0-x,n.y1-y)-o+8)&7;if(r>4)r-=8;if(r<lo)lo=r;if(r>hi)hi=r;
    r=(octant(n.x1-x,n.y1-y)-o+8)&7;if(r>4)r-=8;if(r<lo)lo=r;if(r>hi)hi=r;
    if(hi-lo>=5)return 255;
    let m=0;for(r=lo;r<=hi;r++)m|=1<<((o+r+8)&7);
    return m;
  }
  const spin=m=>(m>>4|m<<4)&255;
  // The weight order of two wires {p, q (the end of the lesser key first, ordered lazily when a tie
  // or a winning wire reads the keys), d}. Because JSON string literals are prefix-free (no valid
  // JSON string is a proper prefix of another), comparing JSON.stringify([a, b]) equals comparing
  // (JSON.stringify(a), JSON.stringify(b)) lexicographically — cached on the point only on ties.
  function jkeyOf(p){return p.jk||(p.jk=JSON.stringify(p.a.key));}
  function normEnds(e){if(!e.norm){if(cmp(e.p.a.key,e.q.a.key)>0){const t=e.p;e.p=e.q;e.q=t;}e.norm=true;}}
  function cmpKey(e,f){
    normEnds(e);normEnds(f);
    const ea=jkeyOf(e.p),fa=jkeyOf(f.p);
    if(ea!==fa)return ea<fa?-1:1;
    const eb=jkeyOf(e.q),fb=jkeyOf(f.q);
    return eb<fb?-1:eb>fb?1:0;
  }
  const sameKey=(e,f)=>{normEnds(e);normEnds(f);return e.p.a.key===f.p.a.key&&e.q.a.key===f.q.a.key;};
  const heavier=(e,f)=>e.d>f.d||e.d===f.d&&cmpKey(e,f)>0;
  const weigh=(e,f)=>e.d-f.d||cmpKey(e,f);
  function pairOf(p,q){
    const dx=p.x-q.x,dy=p.y-q.y;
    return {p,q,d:dx*dx+dy*dy,norm:false,node:null,link:null,u:null,v:null};
  }
  // Link-cut tree: a node per island (e null) and per wire (e the wire); mx the heaviest wire of a
  // splay subtree.
  const lct=e=>({c0:null,c1:null,p:null,rev:false,e,mx:e});
  const top=x=>!x.p||x.p.c0!==x&&x.p.c1!==x;
  function pull(x){
    let m=x.e;const a=x.c0?.mx,b=x.c1?.mx;
    if(a&&(!m||heavier(a,m)))m=a;
    if(b&&(!m||heavier(b,m)))m=b;
    x.mx=m;
  }
  function push(x){if(x.rev){const t=x.c0;x.c0=x.c1;x.c1=t;if(x.c0)x.c0.rev=!x.c0.rev;if(x.c1)x.c1.rev=!x.c1.rev;x.rev=false;}}
  function rotate(x){
    const y=x.p,z=y.p,left=y.c0===x;
    if(!top(y)){if(z.c0===y)z.c0=x;else z.c1=x;}
    x.p=z;
    if(left){y.c0=x.c1;if(x.c1)x.c1.p=y;x.c1=y;}else{y.c1=x.c0;if(x.c0)x.c0.p=y;x.c0=y;}
    y.p=x;pull(y);pull(x);
  }
  const route=[];
  function splay(x){
    for(let y=x;;y=y.p){route.push(y);if(top(y))break;}
    for(let k=route.length-1;k>=0;k--)push(route[k]);
    route.length=0;   // (a node left here would hold its whole board)
    while(!top(x)){
      const y=x.p;
      if(!top(y))rotate((y.c0===x)===(y.p.c0===y)?y:x);
      rotate(x);
    }
  }
  function access(x){let last=null;for(let y=x;y;y=y.p){splay(y);y.c1=last;pull(y);last=y;}splay(x);}
  function evert(x){access(x);x.rev=!x.rev;push(x);}
  function rootOf(x){access(x);for(;;){push(x);if(!x.c0)break;x=x.c0;}splay(x);return x;}
  function join(x,y){evert(x);x.p=y;}
  function part(x,y){evert(x);access(y);y.c0=null;x.p=null;pull(y);}
  function heaviest(x,y){evert(x);access(y);return y.mx;}
  // A net's points and tree. Edit-only structures (isl/at maps, p.ins back-edges, link-cut tree nodes,
  // vertex adjacency sets and k-d tree octant bounds) are built lazily in prepareWireEdit on the
  // first edit to this net, so open/save only pays for the MST itself.
  function wires(name){
    return {name,isl:null,at:null,verts:null,ready:false,list:[],root:leaf(null,[]),links:[],made:null,cut:null};
  }
  function prepareWireEdit(W){
    W.ready=true;
    const isl=W.isl=new Map(),at=W.at=new Map(),verts=W.verts;
    W.verts=null;
    settleTree(W.root);
    for(let vi=0;vi<verts.length;vi++){
      const V=verts[vi];
      isl.set(V.g,V);V.node=lct(null);V.adj=new Set();
      const pts=V.pts;
      for(let i=0;i<pts.length;i++){
        const p=pts[i];
        at.set(p.a,p);
        const out=p.out;
        for(let o=0;o<8;o++){
          const list=out[o];
          if(list)for(let j=0;j<list.length;j++)(list[j].ins||=new Set()).add(p);
        }
      }
    }
    const list=W.list;
    for(let i=0;i<list.length;i++){
      const e=list[i];
      e.u=e.p.V;e.v=e.q.V;e.node=lct(e);
      join(e.u.node,e.node);join(e.node,e.v.node);
      e.u.adj.add(e);e.v.adj.add(e);
    }
  }
  function leaf(parent,pts){
    const n={parent,x0:Infinity,y0:Infinity,x1:-Infinity,y1:-Infinity,count:pts.length,mr:new Float64Array(8),pts,c0:null,c1:null,axis:0,split:0};
    pts.forEach((p,k)=>{p.leaf=n;p.slot=k;grow(n,p);});
    return n;
  }
  const grow=(n,p)=>{if(p.x<n.x0)n.x0=p.x;if(p.x>n.x1)n.x1=p.x;if(p.y<n.y0)n.y0=p.y;if(p.y>n.y1)n.y1=p.y;};
  // In-place 3-way quickselect on pts[lo..hi) so build() runs in O(N log N) without per-level sorts/slices.
  function nthElement(pts,lo,hi,target,axis){
    while(hi-lo>1){
      const mid=(lo+hi)>>1;
      const a=axis?pts[lo].y:pts[lo].x,b=axis?pts[mid].y:pts[mid].x,c=axis?pts[hi-1].y:pts[hi-1].x;
      const pv=a<=b?(b<=c?b:a<=c?c:a):(a<=c?a:b<=c?c:b);
      let lt=lo,i=lo,gt=hi-1;
      while(i<=gt){
        const v=axis?pts[i].y:pts[i].x;
        if(v<pv){const t=pts[lt];pts[lt]=pts[i];pts[i]=t;lt++;i++;}
        else if(v>pv){const t=pts[i];pts[i]=pts[gt];pts[gt]=t;gt--;}
        else i++;
      }
      if(target<lt)hi=lt;
      else if(target>gt)lo=gt+1;
      else return;
    }
  }
  // A node of the points pts[lo..hi): a leaf, or a split at the median of the wider axis.
  function build(parent,pts,lo=0,hi=pts.length){
    const count=hi-lo;
    if(count<=LEAF)return leaf(parent,pts.slice(lo,hi));
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(let i=lo;i<hi;i++){const p=pts[i];if(p.x<x0)x0=p.x;if(p.x>x1)x1=p.x;if(p.y<y0)y0=p.y;if(p.y>y1)y1=p.y;}
    const axis=x1-x0>=y1-y0?0:1,mid=(lo+hi)>>1;
    nthElement(pts,lo,hi,mid,axis);
    const n={parent,x0,y0,x1,y1,count,mr:new Float64Array(8),pts:null,c0:null,c1:null,axis,split:axis?pts[mid].y:pts[mid].x};
    n.c0=build(n,pts,lo,mid);n.c1=build(n,pts,mid,hi);
    return n;
  }
  function settle(n){
    for(;n;n=n.parent){
      const m=n.mr;m.fill(0);
      if(n.pts){const pts=n.pts;for(let i=0;i<pts.length;i++){const r=pts[i].rho;for(let o=0;o<8;o++)if(r[o]>m[o])m[o]=r[o];}}
      else{const a=n.c0.mr,b=n.c1.mr;for(let o=0;o<8;o++)m[o]=a[o]>=b[o]?a[o]:b[o];}
    }
  }
  function settleTree(n){
    const m=n.mr;
    if(n.pts){
      m.fill(0);
      const pts=n.pts;
      for(let i=0;i<pts.length;i++){const r=pts[i].rho;for(let o=0;o<8;o++)if(r[o]>m[o])m[o]=r[o];}
    }else{
      settleTree(n.c0);settleTree(n.c1);
      const a=n.c0.mr,b=n.c1.mr;
      for(let o=0;o<8;o++)m[o]=a[o]>=b[o]?a[o]:b[o];
    }
  }
  // p's nearest points in the octants of mask (and its near points when mask is every octant).
  const scanNodes=[],scanDists=[];
  function scan(W,p,mask,fresh=false){
    const best=p.rho,out=p.out,x=p.x,y=p.y,all=mask===255;
    if(!fresh){
      for(let o=0;o<8;o++)if(mask>>o&1){
        const list=out[o];
        if(list)for(let i=0;i<list.length;i++)list[i].ins?.delete(p);
        out[o]=null;best[o]=Infinity;
      }
      if(all&&p.near){
        const nl=p.near;
        for(let i=0;i<nl.length;i++){const t=nl[i];if(t.near)t.near=t.near.filter(z=>z!==p);}
        p.near=null;
      }
    }
    if(!W.root.count)return;
    let maxBest=Infinity,minBest=Infinity,sp=0;
    scanNodes[sp]=W.root;scanDists[sp]=0;sp++;
    if(all){
      while(sp>0){
        sp--;
        const n=scanNodes[sp],nd=scanDists[sp];
        if(nd>0){
          if(nd>maxBest&&nd>=NEAR)continue;
          if(nd>minBest&&nd>=NEAR){
            const m=arc(x,y,n);
            if(!((m&1&&nd<=best[0])||(m&2&&nd<=best[1])||(m&4&&nd<=best[2])||(m&8&&nd<=best[3])||
                 (m&16&&nd<=best[4])||(m&32&&nd<=best[5])||(m&64&&nd<=best[6])||(m&128&&nd<=best[7])))continue;
          }
        }
        if(n.pts){
          const pts=n.pts;
          for(let i=0;i<pts.length;i++){
            const q=pts[i];
            if(q===p)continue;
            const dx=q.x-x,dy=q.y-y,d=dx*dx+dy*dy;
            if(d<NEAR){(p.near||=[]).push(q);if(!fresh)(q.near||=[]).push(p);continue;}
            if(d>maxBest)continue;
            const o=octant(dx,dy),bo=best[o];
            if(d>bo)continue;
            if(d<bo){
              best[o]=d;
              const lo=out[o];
              if(lo){lo.length=1;lo[0]=q;}else out[o]=[q];
              if(d<minBest)minBest=d;
              if(bo===maxBest){
                let mb=best[0];
                if(best[1]>mb)mb=best[1];if(best[2]>mb)mb=best[2];if(best[3]>mb)mb=best[3];
                if(best[4]>mb)mb=best[4];if(best[5]>mb)mb=best[5];if(best[6]>mb)mb=best[6];if(best[7]>mb)mb=best[7];
                maxBest=mb;
              }
            }else out[o].push(q);
          }
          continue;
        }
        const a=n.c0,b=n.c1,ac=a.count,bc=b.count;
        if(!ac&&!bc)continue;
        if(!ac){
          const db=boxDist(x,y,b);
          if(db<=maxBest||db<NEAR){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
        }else if(!bc){
          const da=boxDist(x,y,a);
          if(da<=maxBest||da<NEAR){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
        }else{
          const da=boxDist(x,y,a),db=boxDist(x,y,b);
          if(da<=db){
            if(db<=maxBest||db<NEAR){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
            if(da<=maxBest||da<NEAR){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
          }else{
            if(da<=maxBest||da<NEAR){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
            if(db<=maxBest||db<NEAR){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
          }
        }
      }
      scanNodes.length=0;
      if(!fresh)for(let o=0;o<8;o++){
        const list=out[o];
        if(list)for(let i=0;i<list.length;i++)(list[i].ins||=new Set()).add(p);
      }
      return;
    }
    while(sp>0){
      sp--;
      const n=scanNodes[sp],nd=scanDists[sp];
      if(nd>0){
        if(nd>maxBest)continue;
        const m=arc(x,y,n)&mask;
        if(!m)continue;
        let hit=false;
        for(let o=0;o<8;o++)if((m>>o&1)&&nd<=best[o]){hit=true;break;}
        if(!hit)continue;
      }
      if(n.pts){
        const pts=n.pts;
        for(let i=0;i<pts.length;i++){
          const q=pts[i];
          if(q===p)continue;
          const dx=q.x-x,dy=q.y-y,d=dx*dx+dy*dy;
          if(d<NEAR||d>maxBest)continue;
          const o=octant(dx,dy);
          if(!(mask>>o&1))continue;
          const bo=best[o];
          if(d>bo)continue;
          if(d<bo){
            best[o]=d;
            const lo=out[o];
            if(lo){lo.length=1;lo[0]=q;}else out[o]=[q];
            if(bo===maxBest){
              let mb=0;
              for(let k=0;k<8;k++)if((mask>>k&1)&&best[k]>mb)mb=best[k];
              maxBest=mb;
            }
          }else out[o].push(q);
        }
        continue;
      }
      const a=n.c0,b=n.c1,ac=a.count,bc=b.count;
      if(!ac&&!bc)continue;
      if(!ac){
        const db=boxDist(x,y,b);
        if(db<=maxBest){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
      }else if(!bc){
        const da=boxDist(x,y,a);
        if(da<=maxBest){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
      }else{
        const da=boxDist(x,y,a),db=boxDist(x,y,b);
        if(da<=db){
          if(db<=maxBest){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
          if(da<=maxBest){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
        }else{
          if(da<=maxBest){scanNodes[sp]=a;scanDists[sp]=da;sp++;}
          if(db<=maxBest){scanNodes[sp]=b;scanDists[sp]=db;sp++;}
        }
      }
    }
    scanNodes.length=0;
    for(let o=0;o<8;o++)if(mask>>o&1){
      const list=out[o];
      if(list)for(let i=0;i<list.length;i++)(list[i].ins||=new Set()).add(p);
    }
  }
  function plant(W,p){
    let n=W.root;
    for(;;){n.count++;grow(n,p);if(n.pts)break;n=(n.axis?p.y:p.x)<n.split?n.c0:n.c1;}
    p.slot=n.pts.length;p.leaf=n;n.pts.push(p);
    if(n.pts.length>2*LEAF){
      const pts=n.pts,k=n.x1-n.x0>=n.y1-n.y0?"x":"y";
      pts.sort((a,b)=>a[k]-b[k]);
      const mid=pts.length>>1;
      if(pts[0][k]!==pts[pts.length-1][k]){
        n.pts=null;n.axis=k==="y"?1:0;n.split=pts[mid][k];
        // (points equal to the split go right, as plant() sends them)
        let cut=mid;while(cut>0&&pts[cut-1][k]===n.split)cut--;
        n.c0=leaf(n,pts.slice(0,cut));n.c1=leaf(n,pts.slice(cut));
        return [n.c0,n.c1];
      }
    }
    return [n];
  }
  function lift(p){
    const n=p.leaf,last=n.pts.pop();
    if(last!==p){n.pts[p.slot]=last;last.slot=p.slot;}
    for(let m=n;m;m=m.parent)m.count--;
    p.leaf=null;
  }
  // Points that come: placed, scanned, and taken into the out of the points they are now nearest.
  function addPoints(W,pts){
    const leaves=new Set();
    for(const p of pts){p.fresh=true;for(const n of plant(W,p))leaves.add(n);}
    // (a leaf a point split holds old points: its octant reaches count before the pairs are looked for)
    for(const n of leaves)settle(n);
    for(const p of pts)scan(W,p,255);
    for(const s of pts){
      const x=s.x,y=s.y;
      const visit=n=>{
        if(n.pts){
          for(const p of n.pts){
            if(p.fresh)continue;
            const dx=x-p.x,dy=y-p.y,d=dx*dx+dy*dy;
            if(d<NEAR)continue;   // (near: s's scan joined them both ways)
            const o=octant(dx,dy);
            if(d>p.rho[o])continue;
            if(d<p.rho[o]){for(const t of p.out[o]||[])t.ins?.delete(p);p.out[o]=[s];p.rho[o]=d;leaves.add(n);}
            else p.out[o].push(s);
            (s.ins||=new Set()).add(p);
          }
          return;
        }
        for(const c of [n.c0,n.c1]){
          if(!c.count)continue;
          const d=boxDist(x,y,c);
          if(d<NEAR){visit(c);continue;}
          const m=spin(arc(x,y,c));
          for(let o=0;o<8;o++)if(m>>o&1&&d<=c.mr[o]){visit(c);break;}
        }
      };
      if(W.root.count)visit(W.root);
    }
    for(const p of pts)p.fresh=false;
    for(const n of leaves)settle(n);
  }
  // Points that go: lifted out; a point whose octant held one of them looks in that octant again.
  function dropPoints(W,pts){
    const leaves=new Set(),again=new Map();
    for(const p of pts){p.dead=true;leaves.add(p.leaf);lift(p);if(W.at.get(p.a)===p)W.at.delete(p.a);}
    for(const s of pts){
      for(const list of s.out)for(const t of list||[])if(!t.dead)t.ins?.delete(s);
      for(const t of s.near||[])if(!t.dead&&t.near)t.near=t.near.filter(x=>x!==s);
      for(const p of s.ins||[]){
        if(p.dead)continue;
        const o=octant(s.x-p.x,s.y-p.y),list=p.out[o];
        // (the octant is read again as the point read it, in case rounding put s elsewhere)
        let at=list?list.indexOf(s):-1,k=o;
        if(at<0)for(k=0;k<8;k++)if(p.out[k]&&(at=p.out[k].indexOf(s))>=0)break;
        if(at<0)continue;
        p.out[k].splice(at,1);
        if(!p.out[k].length)again.set(p,(again.get(p)||0)|1<<k);
      }
      s.ins=null;
    }
    for(const [p,mask] of again){scan(W,p,mask);leaves.add(p.leaf);}
    for(const n of leaves)if(n)settle(n);
  }
  function linkOf(e,net){normEnds(e);return {net,from:e.p.a.at,to:e.q.a.at,fromId:e.p.a.id,toId:e.q.a.id,fromLabel:e.p.a.label,toLabel:e.q.a.label,distance:Math.sqrt(e.d)};}
  function listAt(W,e){
    let lo=0,hi=W.list.length;
    while(lo<hi){const mid=lo+hi>>1;if(weigh(W.list[mid],e)<0)lo=mid+1;else hi=mid;}
    return lo;
  }
  function wire(W,e){
    e.u=e.p.V;e.v=e.q.V;e.node=lct(e);
    join(e.u.node,e.node);join(e.node,e.v.node);
    e.u.adj.add(e);e.v.adj.add(e);
    W.list.splice(listAt(W,e),0,e);
    W.made?.add(e);
  }
  function unwire(W,e){
    part(e.u.node,e.node);part(e.node,e.v.node);
    e.u.adj.delete(e);e.v.adj.delete(e);
    const at=listAt(W,e);
    if(W.list[at]===e)W.list.splice(at,1);else W.list.splice(W.list.indexOf(e),1);
    if(W.made?.has(e))W.made.delete(e);else W.cut?.push(e);
  }
  // A pair offered to the tree: it joins two parts, or replaces the heaviest wire of the path it closes.
  function offer(W,e){
    const u=e.p.V,v=e.q.V;
    if(rootOf(u.node)!==rootOf(v.node)){wire(W,e);return true;}
    const m=heaviest(u.node,v.node);
    if(!m||!heavier(m,e))return false;
    unwire(W,m);wire(W,e);return true;
  }
  const finite=a=>Number.isFinite(a.at[0])&&Number.isFinite(a.at[1]);
  function point(W,a,V,track=true){
    const p={a,x:a.at[0],y:a.at[1],V,leaf:null,slot:0,rho:[Infinity,Infinity,Infinity,Infinity,Infinity,Infinity,Infinity,Infinity],out:[null,null,null,null,null,null,null,null],near:null,ins:null,jk:null,fresh:false,dead:false};
    if(track)W.at.set(a,p);
    return p;
  }
  function vertex(W,g,anchors,ready=true){
    const V={g,pts:new Array(anchors.length),node:ready?lct(null):null,adj:ready?new Set():null,dead:false,claimed:false,k:0,stamp:null,walk:0};
    for(let i=0;i<anchors.length;i++)V.pts[i]=point(W,anchors[i],V,ready);
    return V;
  }
  const pairsOut=(p,sink)=>{for(const list of p.out)if(list)for(const q of list)if(q.V!==p.V)sink(q);if(p.near)for(const q of p.near)if(q.V!==p.V)sink(q);};
  // The tree from nothing: islands is [[island, anchors], ...]; false when an anchor is not finite.
  function wiresFrom(name,islands){
    const W=wires(name),vk=islands.length,verts=new Array(vk),pts=[];
    for(let ii=0;ii<vk;ii++){
      const [g,anchors]=islands[ii];
      for(let j=0;j<anchors.length;j++)if(!finite(anchors[j]))return false;
      const V=vertex(W,g,anchors,false);V.k=ii;verts[ii]=V;
      for(let j=0;j<V.pts.length;j++)pts.push(V.pts[j]);
    }
    W.verts=verts;
    W.root=build(null,pts.slice(),0,pts.length);
    for(let i=0;i<pts.length;i++)scan(W,pts[i],255,true);
    const pairs=[];
    for(let i=0;i<pts.length;i++){
      const p=pts[i],px=p.x,py=p.y,pV=p.V,out=p.out;
      for(let o=0;o<8;o++){
        const list=out[o];
        if(!list)continue;
        for(let j=0;j<list.length;j++){
          const q=list[j];
          if(q.V===pV)continue;
          if(px<q.x||(px===q.x&&(py<q.y||(py===q.y&&cmp(p.a.key,q.a.key)<0))))pairs.push(pairOf(p,q));
        }
      }
      const near=p.near;
      if(near)for(let j=0;j<near.length;j++){
        const q=near[j];
        if(q.V===pV)continue;
        if(px<q.x||(px===q.x&&(py<q.y||(py===q.y&&cmp(p.a.key,q.a.key)<0))))pairs.push(pairOf(p,q));
      }
    }
    pairs.sort(weigh);
    const need=vk-1,u=sets(vk),list=W.list;
    for(let i=0;i<pairs.length&&list.length<need;i++){const e=pairs[i];if(u.join(e.p.V.k,e.q.V.k))list.push(e);}
    const links=new Array(list.length);
    for(let i=0;i<list.length;i++){const e=list[i];links[i]=e.link=linkOf(e,name);}
    W.links=links;
    return W;
  }
  // The islands of `touched` went, changed or came: island -> anchors now, or null when it left.
  // Returns whether an airwire changed (W.links is then a new list), or null when an anchor is not
  // finite (W is then left as it was: the net is solved whole).
  function rewired(W,touched){
    for(const [,anchors] of touched)if(anchors&&!anchors.every(finite))return null;
    if(!W.ready)prepareWireEdit(W);
    // An island that changed keeps its vertex, and so its wires: one still here under its name, or
    // the one that held most of a new island's anchors (an island found again after an edit).
    const olds=new Set(),plan=[];
    for(const [g] of touched){const V=W.isl.get(g);if(V){W.isl.delete(g);olds.add(V);}}
    for(const [g,anchors] of touched){
      if(!anchors)continue;
      let V=null;
      for(const o of olds)if(o.g===g&&!o.claimed){V=o;break;}
      if(!V){
        const votes=new Map();
        for(const a of anchors){const p=W.at.get(a);if(p&&olds.has(p.V)&&!p.V.claimed)votes.set(p.V,(votes.get(p.V)||0)+1);}
        let most=0;for(const [o,n] of votes)if(n>most){most=n;V=o;}
      }
      if(V)V.claimed=true;
      plan.push([V,g,anchors]);
    }
    // (made, cut: the wires this change made and those it cut, to tell whether the airwires changed)
    const made=W.made=new Set(),cut=W.cut=[],dropped=[],kept=new Map();
    for(const [V,,anchors] of plan)if(V){const now=new Set(anchors);kept.set(V,now);for(const p of V.pts)if(!now.has(p.a))dropped.push(p);}
    for(const V of olds)if(!V.claimed){V.dead=true;for(const p of V.pts)dropped.push(p);}
    if(dropped.length)dropPoints(W,dropped);
    // The wires of an island that went, and those a point that went held, are cut.
    const seeds=new Set();
    for(const V of olds){
      if(V.claimed)V.pts=V.pts.filter(p=>!p.dead);
      for(const e of [...V.adj]){
        if(!V.dead&&!e.p.dead&&!e.q.dead)continue;
        unwire(W,e);
        for(const o of [e.u,e.v])if(!o.dead)seeds.add(o);
      }
    }
    if(seeds.size>1)reconnect(W,[...seeds]);
    const placed=[];
    for(const [V0,g,anchors] of plan){
      let V=V0;
      if(V){
        V.claimed=false;V.g=g;
        const have=new Set(V.pts.map(p=>p.a));
        for(const a of anchors)if(!have.has(a)){const p=point(W,a,V);V.pts.push(p);placed.push(p);}
      }else{V=vertex(W,g,anchors);for(const p of V.pts)placed.push(p);}
      W.isl.set(g,V);
    }
    if(placed.length)addPoints(W,placed);
    const offers=[];
    for(const p of placed)pairsOut(p,q=>offers.push(pairOf(p,q)));
    offers.sort(weigh);
    for(const e of offers)offer(W,e);
    W.made=W.cut=null;
    if(!made.size&&!cut.length)return false;
    // Wires made in the place of the same wires (an island that changed but places the same ends,
    // same weight and key): the airwires stand, and the new wires take the old ones' airwires.
    if(made.size===cut.length){
      const now=[...made].sort(weigh);cut.sort(weigh);
      if(now.every((e,k)=>e.d===cut[k].d&&sameKey(e,cut[k])&&sameLink(linkOf(e,W.name),cut[k].link))){now.forEach((e,k)=>e.link=cut[k].link);return false;}
    }
    W.links=W.list.map(e=>e.link||=linkOf(e,W.name));
    return true;
  }
  const sameEntityAnchors=(a,b)=>{const p=a.pt,q=b.pt;if(p.length!==q.length||a.id!==b.id||a.label!==b.label||a.slot!==b.slot)return false;for(let k=0;k<p.length;k++)if(p[k]!==q[k])return false;return true;};
  const sameLink=(a,b)=>a.from[0]===b.from[0]&&a.from[1]===b.from[1]&&a.to[0]===b.to[0]&&a.to[1]===b.to[1]&&a.fromId===b.fromId&&a.toId===b.toId&&a.fromLabel===b.fromLabel&&a.toLabel===b.toLabel&&a.distance===b.distance;
  // The pieces the seeds are in, walked in turns until one is left unfinished: the finished ones
  // are joined to each other and to the rest by their lightest pairs out.
  function reconnect(W,seeds){
    const stamp={},walks=seeds.map((v,k)=>({queue:[v],head:0,k,done:false,into:k}));
    seeds.forEach((v,k)=>{v.stamp=stamp;v.walk=k;});
    const find=k=>{while(walks[k].into!==k)k=walks[k].into=walks[walks[k].into].into;return k;};
    let open=walks.length;
    while(open>1){
      for(const w of walks){
        if(open<=1)break;
        if(w.done||w.into!==w.k)continue;
        if(w.head===w.queue.length){w.done=true;open--;continue;}
        const v=w.queue[w.head++];
        for(const e of v.adj){
          const o=e.u===v?e.v:e.u;
          if(o.stamp!==stamp){o.stamp=stamp;o.walk=w.k;w.queue.push(o);continue;}
          const r=find(o.walk);
          if(r===w.k)continue;
          // Two walks met: one piece. The other walk's queue goes on in this one.
          const x=walks[r];x.into=w.k;open--;
          for(let j=x.head;j<x.queue.length;j++)w.queue.push(x.queue[j]);
          x.queue.length=x.head;
        }
      }
    }
    // The piece of each island walked: its finished walk, else -1 (the rest of the net).
    for(const w of walks)if(w.into===w.k)w.piece=w.done?w.k:-1;
    const piece=V=>V.stamp===stamp?walks[find(V.walk)].piece:-1;
    const offers=[];
    for(const w of walks){
      if(!w.done||w.into!==w.k)continue;
      for(const x of walks)if(find(x.k)===w.k)for(const V of x.queue)for(const p of V.pts)pairsOut(p,q=>{if(piece(q.V)!==w.k)offers.push(pairOf(p,q));});
    }
    offers.sort(weigh);
    const u=new Map(),root=k=>{while(u.has(k))k=u.get(k);return k;};
    for(const e of offers){
      const a=root(piece(e.p.V)),b=root(piece(e.q.V));
      if(a===b)continue;
      u.set(a,b);wire(W,e);
    }
  }
  // ---- kept islands
  // What a pass keeps of its answer, for the next one to bring up to date (kept.update):
  //   entity.g            its island, the copper its contacts join (none through a net tie's copper):
  //                       {ents: Set of entities, net: the first net its named entities carry ("" when
  //                       none does), short: null, or when they carry two nets or more {names (sorted),
  //                       ends (the two entities it reports), direct, row (the result's short), dup (two
  //                       of its entities share a key)}, top: null, or the islands of its net a net tie
  //                       joins it to (below), ties: null, or the ids of the net ties that read it,
  //                       dead: true once it is found again as another}
  //   entity.tie          its role, when it is of a net-tie part (net-ties.js assign)
  //   kept.nets           name -> {name, groups: Map group -> {ents: Set of the net's entities on it,
  //                       pads}, pads, tracks, vias (the counts of the result's row), pins (entities
  //                       that are lands of an unplated hole), shorted (its islands that carry another
  //                       net too), tieShorts (the shorts through a tie that name it), links (its
  //                       airwires), row}; a group is an island, or a top: {isl: the islands of one net
  //                       net ties join, net, comp}
  //   kept.shorted        the islands with a short; kept.shorts the result's list of them
  //   kept.ties           {parts: tie id -> Set of its entities, comp: tie id -> its component, allowed:
  //                       the result's list of allowed ties, count: the tie parts on the board}; a
  //                       component is the ties that read an island in common, answered together
  //                       (net-ties.js resolveContacts): {ids, reads: Set of the islands they read,
  //                       tops, shorts (the result's rows), allowed}
  //   kept.excluded, .unassigned, .objects, .features   the result's totals
  // A short is its island's least contact of two nets (connectivity.js order): an island found again
  // reads it off the contacts the walk passes anyway, so a short costs what its island costs and keeps
  // two entities however many of its contacts are of two nets. An edit answers again the components of
  // the ties that read what it changed, at the cost of their contacts.
  const tally=(N,e,d)=>{if(e.kind==="pad"){if(!e.twin)N.pads+=d;}else if(e.kind==="track")N.tracks+=d;else if(e.kind==="via")N.vias+=d;if(e.pin)N.pins+=d;};
  const netOf=(kept,name)=>{let N=kept.nets.get(name);if(!N)kept.nets.set(name,N={name,groups:new Map(),pads:0,tracks:0,vias:0,pins:0,shorted:0,tieShorts:0,links:null,islands:0,row:null});return N;};
  const namesOf=g=>g.short?g.short.names:g.net?[g.net]:[];
  const groupOf=g=>g.top||g;
  function group(N,key){
    const ents=new Set();let pads=0;
    if(key.isl){
      for(let i=0;i<key.isl.length;i++)for(const e of key.isl[i].ents)if(e.net===N.name){ents.add(e);if(e.kind==="pad")pads++;}
    }else{
      for(const e of key.ents)if(e.net===N.name){ents.add(e);if(e.kind==="pad")pads++;}
    }
    N.groups.set(key,{ents,pads});
  }
  // A contact runs through a net tie's copper (net-ties.js skips): one end is a tie's bridge, or both
  // ends are of one tie. Such a contact joins no islands; the ties answer it.
  const throughTie=(a,b)=>!!(a.tie?.bridge||b.tie?.bridge||a.tie&&b.tie&&a.tie.tie===b.tie.tie);
  // Disjoint sets over any values.
  function anySets(){
    const up=new Map();
    const find=x=>{let r=x;while(up.get(r)!==r)r=up.get(r);while(x!==r){const n=up.get(x);up.set(x,r);x=n;}return r;};
    const add=x=>{if(!up.has(x))up.set(x,x);};
    const unite=(a,b)=>{add(a);add(b);a=find(a);b=find(b);if(a!==b)up.set(b,a);};
    return {up,find,add,unite};
  }
  // The net ties' answer from the contacts through their copper ([an entity of a tie, the other end];
  // a contact may come twice), each entity's island named by rootOf and the named nets of an island
  // given by netsOf. The ties that read an island in common (or whose copper meets) are a component,
  // answered together: [{ids: Set of tie ids, reads: Set of islands, joins, shorts, allowed}].
  function solveTies(contacts,rootOf,netsOf){
    const ties=anySets(),reader=new Map();
    for(const [e,o] of contacts){
      const t=e.tie.tie;ties.add(t);
      if(o.tie)ties.unite(t,o.tie.tie);
      for(const g of [rootOf(e),rootOf(o)]){const r=reader.get(g);if(r===undefined)reader.set(g,t);else ties.unite(r,t);}
    }
    const parts=new Map();
    for(const pair of contacts){
      const [e,o]=pair,k=ties.find(e.tie.tie);let p=parts.get(k);
      if(!p)parts.set(k,p={ids:new Set(),reads:new Set(),contacts:[]});
      p.contacts.push(pair);p.ids.add(e.tie.tie);if(o.tie)p.ids.add(o.tie.tie);p.reads.add(rootOf(e));p.reads.add(rootOf(o));
    }
    const out=[];
    for(const p of parts.values()){const r=WaffleNetTies.resolveContacts(p.contacts,{rootOf,netsOf,order,at:meetAt});out.push({ids:p.ids,reads:p.reads,joins:r.joins,shorts:r.shorts,allowed:r.allowed});}
    return out;
  }
  // The islands the joins of a component make one, each of two islands or more.
  function topsOf(joins,rootOf){
    const u=anySets();
    for(const [a,b] of joins)u.unite(rootOf(a),rootOf(b));
    const by=new Map();
    for(const x of u.up.keys()){const r=u.find(x);let l=by.get(r);if(!l)by.set(r,l=[]);l.push(x);}
    return [...by.values()].filter(l=>l.length>1);
  }
  const islandNets=g=>g.short?new Set(g.short.names):g.net?new Set([g.net]):undefined;
  function addPart(K,e){let l=K.parts.get(e.tie.tie);if(!l)K.parts.set(e.tie.tie,l=new Set());l.add(e);}
  function dropPart(K,e){const l=K.parts.get(e.tie.tie);if(l){l.delete(e);if(!l.size)K.parts.delete(e.tie.tie);}}
  // From a whole assembly: roots (root -> entities) holds every island, shortOf the shorted ones'
  // states (connectivity.js shortState); names are the board's net names in order. ties: the net ties'
  // answer ({comps: solveTies' with their tops (lists of roots), count, allowed}), or null.
  // Yields periodically so building kept islands on a large board never blocks a frame.
  function* keepSteps(roots,shortOf,shorts,totals,names,ties,current){
    const K={parts:new Map(),comp:new Map(),allowed:ties?ties.allowed:[],count:ties?ties.count:0};
    const kept={nets:new Map(),names,shorted:new Set(),shorts,ties:K,...totals};
    const island=new Map();
    let work=0;
    for(const [root,members] of roots){
      const g={ents:new Set(members),net:"",short:null,top:null,ties:null,dead:false};island.set(root,g);
      for(let i=0;i<members.length;i++){const e=members[i];e.g=g;if(e.tie)addPart(K,e);if(e.net){if(!g.net)g.net=e.net;tally(netOf(kept,e.net),e,1);}}
      const S=shortOf.get(root);
      if(S){
        const keys=new Set();let dup=false;
        for(let i=0;i<members.length;i++){const e=members[i];if(keys.has(e.key)){dup=true;break;}keys.add(e.key);}
        S.dup=dup;g.short=S;kept.shorted.add(g);
        for(const name of S.names)kept.nets.get(name).shorted++;
      }
      if((++work&2047)===0){yield;if(!current())return null;}
    }
    const tops=[];
    if(ties)for(const s of ties.comps){
      const comp={ids:[...s.ids],reads:new Set([...s.reads].map(r=>island.get(r))),tops:[],shorts:s.shorts,allowed:s.allowed};
      for(const t of comp.ids)K.comp.set(t,comp);
      for(const g of comp.reads)for(const t of comp.ids)(g.ties||=new Set()).add(t);
      for(const list of s.tops){const isl=list.map(r=>island.get(r)),h={isl,net:isl[0].net,comp};for(const g of isl)g.top=h;comp.tops.push(h);tops.push(h);}
      for(const row of s.shorts)for(const name of row.nets){const N=kept.nets.get(name);if(N)N.tieShorts++;}
    }
    work=0;
    for(const g of island.values()){
      if(g.short)for(const name of g.short.names)group(kept.nets.get(name),g);
      else if(g.net&&!g.top)group(kept.nets.get(g.net),g);
      if((++work&2047)===0){yield;if(!current())return null;}
    }
    for(const h of tops)group(kept.nets.get(h.net),h);
    return kept;
  }
  const sameWires=(a,b)=>a.length===b.length&&JSON.stringify(a)===JSON.stringify(b);
  // Kept airwires for a whole assembly: builds each multi-island net's kept tree once and takes its
  // airwires directly from that tree (falling back to airwireEdges only for pinned or non-finite nets).
  function* wireKeptSteps(keeping,c,names,groups,same,air,nets,airwires,current){
    const todo=[];
    let made=0;
    for(let k=0;k<names.length;k++){
      const name=names[k],N=keeping.nets.get(name),prev=c.air.get(name),reused=same(groups[k],prev?.islands);
      if(!N.pins&&N.groups.size>=2){
        const W=treeOf(N);
        if(W){
          N.wires=W;
          N.links=reused?prev.links:W.links;
          W.links=N.links;
          N.islands=N.groups.size;
          air.set(name,reused?prev:{islands:groups[k],links:N.links});
        }else if(reused){N.links=prev.links;N.islands=groups[k].length;air.set(name,prev);}
        else todo.push(k);
        if((made+=N.groups.size)>=256){made=0;yield;if(!current())return false;}
      }else if(!N.pins){
        N.links=reused?prev.links:[];
        N.islands=groups[k].length;
        air.set(name,reused?prev:{islands:groups[k],links:N.links});
      }else if(reused){N.links=prev.links;N.islands=groups[k].length;air.set(name,prev);}
      else todo.push(k);
    }
    for(let start=0;start<todo.length;start+=8){
      const group=todo.slice(start,start+8);
      const batch=globalThis.WaffleEngine?.airwires?.(group.map(k=>groups[k]),group.map(k=>names[k]));
      for(const [j,k] of group.entries()){
        const name=names[k],links=batch?batch[j]:airwireEdges(groups[k],name),N=keeping.nets.get(name);
        N.links=links;N.islands=groups[k].length;
        air.set(name,{islands:groups[k],links});
      }
      if(start+8<todo.length){yield;if(!current())return false;}
    }
    for(let k=0;k<names.length;k++){
      const N=keeping.nets.get(names[k]),row=N.row=rowOf(N);
      nets.push(row);
      for(let j=0;j<N.links.length;j++)airwires.push(N.links[j]);
    }
    return true;
  }
  // The airwires of the nets in `dirty` again, each from its islands as they are now. A net with
  // nothing left on the board leaves. Returns whether any wire changed.
  // The anchors of an island of a net, as airwireEdges takes them: its pads', else every entity's.
  function anchorsOf(G){
    const out=[];
    for(const e of G.ents)if(!G.pads||e.kind==="pad")for(const a of e.anchors)out.push(a);
    return out;
  }
  const treeOf=N=>wiresFrom(N.name,[...N.groups].map(([g,G])=>[g,anchorsOf(G)]));
  const sameLinks=(a,b)=>!!a&&a.length===b.length&&a.every((l,k)=>l===b[k]||sameLink(l,b[k]));
  // The airwires of the nets in `dirty` again. A net keeps its tree (wires above) and brings it up to
  // date with the islands that changed (N.touched); a net whose lands are joined into terminals
  // first, or with an anchor that is not finite, is solved whole. Copper of one island has no airwire
  // and gets no tree: the edit that splits it makes the tree. A net with nothing left on the board
  // leaves. Returns whether any wire changed.
  function rewire(kept,dirty,air){
    const todo=[],gone=[];let wires=false;
    for(const N of dirty){
      if(!N.groups.size){gone.push(N);continue;}
      const touched=N.touched;N.touched=null;
      if(N.pins){N.wires=null;todo.push(N);continue;}
      const one=!N.wires&&N.groups.size<2;
      let links=one?[]:null;
      if(N.wires&&touched){
        const change=new Map();
        for(const g of touched){const G=N.groups.get(g);change.set(g,G?anchorsOf(G):null);}
        if(rewired(N.wires,change)===null)N.wires=null;else links=N.wires.links;
      }
      if(!N.wires&&!one){N.wires=treeOf(N);if(!N.wires){N.wires=null;todo.push(N);continue;}links=N.wires.links;}
      // The same wires keep their list: a reader that holds the last answer's sees no change.
      if(links&&links!==N.links&&!sameLinks(N.links,links)){N.links=links;wires=true;}
      if(N.wires)N.wires.links=N.links;
      N.islands=N.groups.size;
      air.set(N.name,{islands:null,links:N.links});
    }
    const groups=todo.map(N=>{
      const g=[...N.groups.values()].map(x=>[...x.ents]);
      return N.pins?terminals(g):g;
    });
    const batch=todo.length?globalThis.WaffleEngine?.airwires?.(groups,todo.map(N=>N.name)):null;
    todo.forEach((N,k)=>{
      const links=batch?batch[k]:airwireEdges(groups[k],N.name);
      if(!N.links||!sameWires(N.links,links)){N.links=links;wires=true;}
      N.islands=groups[k].length;
      air.set(N.name,{islands:groups[k],links:N.links});
    });
    for(const N of gone){kept.nets.delete(N.name);air.delete(N.name);if(N.links?.length)wires=true;}
    return wires;
  }
  // The result of a pass from what is kept. last: the result before it, whose rows and lists stand
  // where nothing changed (a published result is never changed in place).
  const rowOf=N=>({name:N.name,pads:N.pads,tracks:N.tracks,vias:N.vias,islands:N.islands,missing:N.links.length,shorted:N.shorted>0||N.tieShorts>0});
  function resultOf(kept,last,dirty,wires,stats){
    let nets=last.nets,airwires=last.airwires,named=false;
    for(const N of dirty)if(!N.row||kept.nets.get(N.name)!==N)named=true;
    if(named){
      // A net came or went: the names in order again.
      kept.names=[...kept.nets.keys()].sort(cmp);
      for(const N of dirty)if(kept.nets.get(N.name)===N)N.row=rowOf(N);
      nets=kept.names.map(name=>kept.nets.get(name).row);
    }else for(const N of dirty){
      const was=N.row;
      if(was.pads===N.pads&&was.tracks===N.tracks&&was.vias===N.vias&&was.islands===N.islands&&was.missing===N.links.length&&was.shorted===(N.shorted>0||N.tieShorts>0))continue;
      if(nets===last.nets)nets=nets.slice();
      // (names are in the order of cmp: the row's place by halving)
      let lo=0,hi=kept.names.length-1;
      while(lo<hi){const mid=lo+hi>>1;if(cmp(kept.names[mid],N.name)<0)lo=mid+1;else hi=mid;}
      nets[lo]=N.row=rowOf(N);
    }
    if(wires){airwires=[];for(const name of kept.names)for(const l of kept.nets.get(name).links)airwires.push(l);}
    const out={...last,nets,airwires,shorts:kept.shorts,excluded:kept.excluded,unassigned:kept.unassigned,stats};
    if(kept.ties.count)out.ties=kept.ties.allowed;else delete out.ties;
    return out;
  }
  // The key a short is ordered by in the result's list (connectivity.js shortKey), once per short.
  const shortKeys=new WeakMap();
  const keyOfShort=row=>{let k=shortKeys.get(row);if(k===undefined)shortKeys.set(row,k=shortKey(row));return k;};
  const sameSolid=(a,b)=>(a?.length||0)===(b?.length||0)&&(!a||a.every((x,i)=>{const y=b[i];return x.fromId===y.fromId&&x.fromLabel===y.fromLabel&&x.from[0]===y.from[0]&&x.from[1]===y.from[1]&&x.nets.length===y.nets.length&&x.nets.every((n,k)=>n===y.nets[k]);}));
  const sameShort=(a,b)=>a.direct===b.direct&&!a.bridge===!b.bridge&&!a.poured===!b.poured&&sameSolid(a.solid,b.solid)&&a.at?.[0]===b.at?.[0]&&a.at?.[1]===b.at?.[1]&&a.fromId===b.fromId&&a.toId===b.toId&&a.fromLabel===b.fromLabel&&a.toLabel===b.toLabel&&
    a.island?.[0]===b.island?.[0]&&a.island?.[1]===b.island?.[1]&&
    a.from[0]===b.from[0]&&a.from[1]===b.from[1]&&a.to[0]===b.to[0]&&a.to[1]===b.to[1]&&a.nets.length===b.nets.length&&a.nets.every((n,k)=>n===b.nets[k]);
  // The rows of an island's state now, the rows that are the same as one before kept (was: the rows
  // before; went and came: the result's rows that leave and come).
  function sameRows(S,was,went,came){
    const old=new Map();for(const r of was)old.set(keyOfShort(r),r);
    const keepRow=r=>{const k=keyOfShort(r),o=old.get(k);if(o&&sameShort(o,r)){old.delete(k);return o;}came.push(r);return r;};
    for(const s of S.pairs.values())s.row=keepRow(s.row);
    for(const b of S.bridges)b.row=keepRow(b.row);
    if(S.loose)S.loose.row=keepRow(S.loose.row);
    S.rows=[];for(const s of S.pairs.values())S.rows.push(s.row);for(const b of S.bridges)S.rows.push(b.row);if(S.loose)S.rows.push(S.loose.row);
    for(const r of old.values())went.add(r);
  }
  // The result's list of shorts less the rows that went, with the rows that came in their places.
  function reshort(kept,went,came){
    if(!went.size&&!came.length)return;
    const list=went.size?kept.shorts.filter(r=>!went.has(r)):kept.shorts.slice();
    came.sort((a,b)=>cmp(keyOfShort(a),keyOfShort(b)));
    const out=[];let i=0,j=0;
    while(i<list.length||j<came.length)out.push(j===came.length||i<list.length&&cmp(keyOfShort(list[i]),keyOfShort(came[j]))<=0?list[i++]:came[j++]);
    kept.shorts=out;
  }
  // An island's runs of copper of no net that touch two nets or more (connectivity.js shortState's
  // netless), from the contacts in the graph: every contact of the island is there.
  function netlessRuns(ents){
    const seen=new Set(),out=[];
    let hasPour=false;
    for(const e of ents)if(e.pour){hasPour=true;break;}
    for(const s of ents){
      if(s.net||seen.has(s))continue;
      const c={e:s,nets:new Set()},stack=[s],members=[s];seen.add(s);
      while(stack.length){
        const e=stack.pop();if(order(e,c.e)<0)c.e=e;
        eachOne(e.fs,f=>eachOne(f.links,h=>{
          const o=h.e;
          if(o===e||throughTie(e,o))return;
          if(o.net)c.nets.add(o.net);else if(!seen.has(o)){seen.add(o);stack.push(o);if(hasPour)members.push(o);}
        }));
      }
      if(c.nets.size<=1)continue;
      if(hasPour){
        const subSeen=new Set(),subs=[];let solidAll=false;
        for(const m of members){
          if(m.pour||subSeen.has(m))continue;
          const sn=new Set(),st=[m];let se=m;subSeen.add(m);
          while(st.length){
            const e=st.pop();if(order(e,se)<0)se=e;
            eachOne(e.fs,f=>eachOne(f.links,h=>{
              const o=h.e;
              if(o===e||o.pour||throughTie(e,o))return;
              if(o.net)sn.add(o.net);else if(!subSeen.has(o)){subSeen.add(o);st.push(o);}
            }));
          }
          if(sn.size===c.nets.size){solidAll=true;break;}
          if(sn.size>1)subs.push({e:se,nets:[...sn].sort(cmp)});
        }
        c.poured=!solidAll;
        if(!solidAll&&subs.length){subs.sort((a,b)=>order(a.e,b.e));c.solid=subs;}
      }
      out.push(c);
    }
    return out;
  }
  // A shorted island's state from what the walk found: the least contact of each pair of its nets.
  function shortOf(g,names,pairs){
    let dup=false;const keys=new Set();
    for(const e of g.ents){if(keys.has(e.key)){dup=true;break;}keys.add(e.key);}
    const named=()=>{const out=[];for(const e of g.ents)if(e.net)out.push(e);return out;};
    const S=shortState([...names].sort(cmp),pairs,()=>netlessRuns(g.ents),named,featuresOf);
    S.dup=dup;
    return S;
  }
  const sameTieShort=(a,b)=>a.netTie===b.netTie&&sameShort(a,b);
  const sameAllowed=(a,b)=>a.ref===b.ref&&a.id===b.id&&a.nets.length===b.nets.length&&a.nets.every((n,k)=>n===b.nets[k]);
  // The net ties whose answer may change (seeds) answered again, with every tie of their components
  // and every tie that reads an island they read now: the contacts through their copper, the islands
  // those touch, and nothing else of the board. A top whose islands stand is kept; the result's rows
  // and lists stand where the answer is the same.
  function retie(kept,seeds,touch,went,came){
    const K=kept.ties,ids=new Set(),queue=[],contacts=[];
    const add=t=>{if(ids.has(t))return;ids.add(t);queue.push(t);const comp=K.comp.get(t);if(comp)for(const u of comp.ids)add(u);};
    for(const t of seeds)add(t);
    while(queue.length){
      const t=queue.pop();
      for(const e of K.parts.get(t)||[])eachOne(e.fs,f=>eachOne(f.links,h=>{
        const o=h.e;if(!throughTie(e,o))return;
        contacts.push([e,o]);
        if(o.tie)add(o.tie.tie);
        if(e.g.ties)for(const u of e.g.ties)add(u);
        if(o.g.ties)for(const u of o.g.ties)add(u);
      }));
    }
    const olds=new Set();for(const t of ids){const comp=K.comp.get(t);if(comp)olds.add(comp);}
    const rootOf=e=>e.g,standing=new Set();
    const comps=solveTies(contacts,rootOf,islandNets).map(s=>{
      const comp={ids:[...s.ids],reads:s.reads,tops:[],shorts:s.shorts,allowed:s.allowed};
      for(const isl of topsOf(s.joins,rootOf)){
        // (a top of the same islands stands, with its group of the net)
        let h=isl[0].top;
        if(h&&olds.has(h.comp)&&!standing.has(h)&&h.isl.length===isl.length&&isl.every(g=>g.top===h)){standing.add(h);h.comp=comp;}
        else h={isl,net:isl[0].net,comp};
        comp.tops.push(h);
      }
      return comp;
    });
    // The shorts and allowed ties that are the same keep their rows.
    const oldRows=[],oldAllowed=[];
    for(const comp of olds){for(const r of comp.shorts)oldRows.push(r);for(const a of comp.allowed)oldAllowed.push(a);}
    let allowedChanged=false;
    for(const comp of comps){
      comp.shorts=comp.shorts.map(r=>{const k=oldRows.findIndex(o=>o&&sameTieShort(o,r));if(k<0){came.push(r);for(const name of r.nets){const N=kept.nets.get(name);if(N){N.tieShorts++;touch(N);}}return r;}const o=oldRows[k];oldRows[k]=null;return o;});
      comp.allowed=comp.allowed.map(a=>{const k=oldAllowed.findIndex(o=>o&&sameAllowed(o,a));if(k<0){allowedChanged=true;return a;}const o=oldAllowed[k];oldAllowed[k]=null;return o;});
    }
    for(const r of oldRows)if(r){went.add(r);for(const name of r.nets){const N=kept.nets.get(name);if(N){N.tieShorts--;touch(N);}}}
    if(oldAllowed.some(a=>a))allowedChanged=true;
    for(const comp of olds){
      for(const g of comp.reads)if(g.ties){for(const t of comp.ids)g.ties.delete(t);if(!g.ties.size)g.ties=null;}
      for(const t of comp.ids)K.comp.delete(t);
      for(const h of comp.tops){
        if(standing.has(h))continue;
        const N=kept.nets.get(h.net);N.groups.delete(h);touch(N,h);
        for(const g of h.isl){if(g.top===h)g.top=null;if(!g.dead){group(N,g);touch(N,g);}}
      }
    }
    for(const comp of comps){
      for(const t of comp.ids)K.comp.set(t,comp);
      for(const g of comp.reads)for(const t of comp.ids)(g.ties||=new Set()).add(t);
      for(const h of comp.tops){
        if(standing.has(h))continue;
        const N=kept.nets.get(h.net);
        for(const g of h.isl){N.groups.delete(g);touch(N,g);g.top=h;}
        group(N,h);touch(N,h);
      }
    }
    if(allowedChanged){
      const gone=new Set();for(const comp of olds)for(const a of comp.allowed)gone.add(a);
      const list=K.allowed.filter(a=>!gone.has(a));
      for(const comp of comps)for(const a of comp.allowed)list.push(a);
      K.allowed=list.sort(WaffleNetTies.allowedOrder);
    }
  }
  // Brings what is kept to the board after an edit of some objects. The contact graph already holds
  // the edit; gone and come are the entities it took away and brought.
  //   swap    each entity that went has one in its place with the same neighbours (replacementPlan):
  //           the islands stand, and a net is wired again only where the entity places an airwire;
  //           a short that names an entity names the one in its place
  //   else    the islands that held what went, and those that touch what came, are found again from
  //           their own contacts (and their shorts with them); the nets on them are wired again
  // Either way the net ties of what went or came, and those that read the islands found again, are
  // answered again (retie). null when a contact leaves the islands in hand (the pass assembles the
  // whole board).
  function update(kept,gone,come,swap){
    const dirty=new Set(),went=new Set(),came=[],K=kept.ties,seeds=new Set();
    const touch=(N,key)=>{dirty.add(N);N.ver=(N.ver||0)+1;if(key)(N.touched||=new Set()).add(key);};
    for(const e of gone)if(e.tie){seeds.add(e.tie.tie);dropPart(K,e);}
    for(const e of come)if(e.tie){seeds.add(e.tie.tie);addPart(K,e);}
    // (an island with two entities of one key: which of them a short names may change; found again)
    if(swap)for(const [,a] of swap)if(a.g.short?.dup){swap=null;break;}
    if(swap){
      const named=new Map();
      for(const [b,a] of swap){
        const g=a.g;b.g=g;g.ents.delete(a);g.ents.add(b);
        // (a contact through a tie's copper: the tie names the entity in its answer)
        eachOne(b.fs,f=>eachOne(f.links,h=>{if(h.e.tie&&throughTie(b,h.e))seeds.add(h.e.tie.tie);}));
        if(g.short){let m=named.get(g);if(!m)named.set(g,m=new Map());m.set(a,b);}
        if(!b.net)continue;
        const N=kept.nets.get(b.net),G=N.groups.get(groupOf(g));
        G.ents.delete(a);G.ents.add(b);
        // Its anchors place airwires when it is a pad, when its island has no pad of the net, and
        // on a net whose lands are joined into terminals first.
        if((b.kind==="pad"||!G.pads||N.pins)&&!sameEntityAnchors(a,b))touch(N,groupOf(g));
      }
      // (an island's shorts that name an entity replaced name the one in its place)
      for(const [g,m] of named){
        const S=restate(g.short,m,featuresOf);
        if(!S)continue;
        S.dup=g.short.dup;sameRows(S,g.short.rows,went,came);g.short=S;
      }
      if(seeds.size)retie(kept,seeds,touch,went,came);
      reshort(kept,went,came);
      return dirty;
    }
    const hit=new Set(),out=new Set(gone),token={};
    for(const e of gone)hit.add(e.g);
    for(const e of come)eachOne(e.fs,f=>eachOne(f.links,h=>{const g=h.e.g;if(g)hit.add(g);}));
    for(const g of hit)if(g.ties)for(const t of g.ties)seeds.add(t);
    const members=[];
    for(const g of hit)for(const e of g.ents)if(!out.has(e)){e.m=token;members.push(e);}
    for(const e of come){e.m=token;members.push(e);}
    const islands=[];
    for(const first of members){
      if(first.v===token)continue;
      const g={ents:new Set(),net:"",short:null,top:null,ties:null,dead:false},stack=[first];first.v=token;
      let names=null,pairs=null,escaped=false;
      while(stack.length&&!escaped){
        const e=stack.pop();g.ents.add(e);
        if(e.net){if(!g.net)g.net=e.net;else if(g.net!==e.net)(names||=new Set([g.net])).add(e.net);}
        eachOne(e.fs,f=>eachOne(f.links,h=>{
          if(escaped)return;
          const o=h.e;
          // (a contact through a net tie's copper joins nothing: the ties answer it)
          if(throughTie(e,o)){if(e.tie)seeds.add(e.tie.tie);if(o.tie)seeds.add(o.tie.tie);return;}
          // (a contact of two nets: the least of those of its pair of nets is that pair's witness)
          if(e.net&&o.net&&e.net!==o.net){
            const p=witness(e,o),k=pairKey(e.net,o.net),q=(pairs||=new Map()).get(k);
            if(!q||lessPair(p,q))pairs.set(k,p);
          }
          if(o.v===token)return;
          if(o.m!==token){escaped=true;return;}   // a contact that leaves the islands in hand: not kept right
          o.v=token;stack.push(o);
        }));
      }
      if(escaped)return null;
      if(names)g.short=shortOf(g,names,pairs||new Map());
      islands.push(g);
    }
    // An island found again with the very entities it had stands (its wires too; its short is the
    // one found now).
    const stands=new Set();
    for(let k=0;k<islands.length;k++){
      const g=islands[k];let was=null;
      for(const e of g.ents){was=e.g;break;}
      if(!was||!hit.has(was)||stands.has(was)||was.ents.size!==g.ents.size)continue;
      let same=true;for(const e of g.ents)if(e.g!==was){same=false;break;}
      if(!same)continue;
      stands.add(was);islands[k]=null;
      if(was.short){sameRows(g.short,was.short.rows,went,came);was.short=g.short;}
    }
    for(const g of hit){
      if(stands.has(g))continue;
      g.dead=true;
      // (an island of a top leaves it when its ties are answered again: retie)
      for(const name of namesOf(g)){const N=kept.nets.get(name);if(!g.top)N.groups.delete(g);touch(N,groupOf(g));if(g.short)N.shorted--;}
      if(g.short){kept.shorted.delete(g);for(const r of g.short.rows)went.add(r);}
    }
    for(const e of gone)if(e.net)tally(kept.nets.get(e.net),e,-1);
    for(const e of come)if(e.net)tally(netOf(kept,e.net),e,1);
    for(const g of islands){
      if(!g)continue;
      for(const e of g.ents)e.g=g;
      for(const name of namesOf(g)){const N=kept.nets.get(name);group(N,g);touch(N,g);if(g.short)N.shorted++;}
      if(g.short){kept.shorted.add(g);for(const r of g.short.rows)came.push(r);}
    }
    if(seeds.size)retie(kept,seeds,touch,went,came);
    reshort(kept,went,came);
    return dirty;
  }
  // ---- the pours' contacts over the kept islands
  // On a board whose pours join copper the islands are kept without the pours (the base: contact-only islands,
  // which is the answer while the pours are not current), and while they are current their contacts are an
  // overlay: the islands a region links (the board's last entity with a linked key, as joinIslandLinks reads it)
  // are joined, and the nets on them are read again; every other net, with its islands, airwires and shorts, is
  // the base's. The base is never changed by the overlay. Returns the result for the contacts (base itself when
  // they join no two islands), or null when it cannot answer exactly (an island a net tie reads, an entity with
  // no island).
  function overlay(c,doc,kept,base,copper){
    if(kept.ties.count)return null;
    const want=new Map();
    for(const r of copper){
      const links=r.links;
      if(!links)continue;
      for(let k=0;k<links.length;k++){
        const l=links[k],id=l[0]??null;
        let slots=want.get(id);
        if(!slots)want.set(id,slots=new Map());
        slots.set(l[1]??null,null);
      }
    }
    if(want.size){
      for(let k=0,items=doc.items;k<items.length;k++){
        const i=items[k],slots=want.get(i.id??null);
        if(!slots)continue;
        const r=c.items.get(i);
        if(r)for(let j=0;j<r.ents.length;j++){const e=r.ents[j];if(slots.has(e.slot??null))slots.set(e.slot??null,e);}
      }
    }
    // The islands each region joins, as disjoint sets of islands.
    const up=new Map(),find=g=>{let r=g;for(let n=up.get(r);n!==r;n=up.get(r))r=n;for(let n=up.get(g);n!==r;n=up.get(g)){up.set(g,r);g=n;}return r;};
    const rep=new Array(copper.length).fill(null);
    let joins=0;
    for(let i=0;i<copper.length;i++){
      const links=copper[i].links;
      if(!links)continue;
      let first=null;
      for(let k=0;k<links.length;k++){
        const l=links[k],e=want.get(l[0]??null)?.get(l[1]??null);
        if(!e)continue;
        const g=e.g;
        if(!g||g.dead||g.top)return null;
        if(!up.has(g))up.set(g,g);
        if(first===null){first=find(g);continue;}
        const x=find(g);
        if(x!==first){up.set(x,first);joins++;}
      }
      rep[i]=first;
    }
    sameNetRegionComponents(copper,group=>{
      let first=null;
      for(const idx of group){
        const g=rep[idx];if(!g)continue;
        if(first===null){first=find(g);continue;}
        const x=find(g);
        if(x!==first){up.set(x,first);joins++;}
      }
    });
    if(!joins)return base;
    // The joined islands (two or more), and the nets on them.
    const members=new Map(),names=new Set();
    for(const g of up.keys()){const r=find(g);let l=members.get(r);if(!l)members.set(r,l=[]);l.push(g);}
    for(const [r,l] of members){if(l.length<2){members.delete(r);continue;}for(const g of l)for(const n of namesOf(g))names.add(n);}
    const rootOf=g=>up.has(g)&&members.has(find(g))?find(g):g;
    // Each joined island's state: its nets, and their short when it has two or more (the least contact of each
    // pair of its nets from its islands', runs of copper of no net, the island's entities of a net).
    const joined=new Map(),shorts=[],gone=new Set();
    for(const [r,l] of members){
      const nets=new Set();for(const g of l)for(const n of namesOf(g))nets.add(n);
      const J={nets,short:null};joined.set(r,J);
      if(nets.size<2)continue;
      const pairs=new Map(),ents=[];
      for(const g of l){
        if(g.short){gone.add(g);for(const [k,{pair}] of g.short.pairs){const q=pairs.get(k);if(!q||lessPair(pair,q))pairs.set(k,pair);}}
        for(const e of g.ents)ents.push(e);
      }
      J.short=shortState([...nets].sort(cmp),pairs,()=>netlessRuns(ents),()=>ents.filter(e=>e.net),featuresOf);
      for(const row of J.short.rows)shorts.push(row);
    }
    // The nets on joined islands: their islands, airwires (kept for the next pass while the net and its islands
    // stand: c.over) and row.
    const over=c.over?.kept===kept?c.over.nets:new Map(),rows=new Map(),todo=[];
    for(const name of names){
      const N=kept.nets.get(name),by=new Map();
      let shorted=false;
      for(const [g,G] of N.groups){
        const r=rootOf(g),J=joined.get(r);
        if(J?J.nets.size>1:!!g.short)shorted=true;
        let l=by.get(r);if(!l)by.set(r,l=[]);l.push(G);
      }
      const islands=[...by.values()],was=over.get(name);
      const same=!!was&&was.N===N&&was.ver===N.ver&&sameParts(was.islands,islands);
      const entry={N,ver:N.ver,islands,links:same?was.links:null,count:same?was.count:0,shorted};
      over.set(name,entry);
      if(!entry.links)todo.push(entry);
    }
    if(todo.length){
      const groups=todo.map(x=>{const g=x.islands.map(l=>{const out=[];for(const G of l)for(const e of G.ents)out.push(e);return out;});return x.N.pins?terminals(g):g;});
      const batch=globalThis.WaffleEngine?.airwires?.(groups,todo.map(x=>x.N.name));
      todo.forEach((x,k)=>{x.links=batch?batch[k]:airwireEdges(groups[k],x.N.name);x.count=groups[k].length;});
    }
    for(const name of names){const x=over.get(name);rows.set(name,x);}
    for(const name of [...over.keys()])if(!names.has(name))over.delete(name);
    c.over={kept,nets:over};
    // The result: the base's, with the joined nets' rows and airwires and the joined islands' shorts.
    const nets=base.nets.map(row=>{const x=rows.get(row.name);return x?{...row,islands:x.count,missing:x.links.length,shorted:x.shorted}:row;});
    const airwires=[];
    for(const name of kept.names){const x=rows.get(name);for(const l of x?x.links:kept.nets.get(name).links)airwires.push(l);}
    for(const g of kept.shorted)if(!gone.has(g))for(const row of g.short.rows)shorts.push(row);
    shorts.sort((a,b)=>cmp(keyOfShort(a),keyOfShort(b)));
    return {...base,nets,airwires,shorts};
  }
  // Two partitions of a net's island groups (lists of groups), the same groups in the same parts.
  function sameParts(a,b){
    if(a.length!==b.length)return false;
    const at=new Map();a.forEach((l,k)=>{for(const G of l)at.set(G,k);});
    let n=0;
    for(const l of b){const k=at.get(l[0]);if(k===undefined||a[k].length!==l.length)return false;for(const G of l)if(at.get(G)!==k)return false;n+=l.length;}
    return n===at.size;
  }
  // What a published pass read beyond its objects (inspectStages' same).
  // (copper: the pours' contacts the islands were assembled with, contactRegions: the regions while the pours are
  // current, else none; two readings agree when they are the same list, or both empty)
  const NO_COPPER=Object.freeze([]);
  const sameCopper=(a,b)=>a===b||a.length===b.length&&a.every((r,k)=>r===b[k]);
  const artworkOf=doc=>{
    if(!globalThis.WafflePCBPours)return NO_COPPER;
    const list=WaffleCopper.regions(doc);
    let out=null;
    for(let k=0;k<list.length;k++)if(list[k].polygon==null&&!list[k].links?.length&&list[k].data!=null)(out||=[]).push([list[k],k]);
    return out||NO_COPPER;
  };
  const artworkKey=a=>a.map(([r,k])=>[r,k,r.layer,r.net||"",globalThis.WafflePCBPours?.dataKey?.(r)]);
  const sameArtwork=(a,b)=>a.length===b.length&&a.every((x,i)=>x[0]===b[i][0]&&x[1]===b[i][1]&&x[2]===b[i][2]&&x[3]===b[i][3]&&x[4]===b[i][4]);
  const readOf=(seq,docv,doc,options,linked,ties,copper,art)=>seq==null||!docv?null:{copper,art,seq,floor:docv.floor,pours:docv.pours,library:docv.library,project:docv.project,parameters:docv.parameters,others:docv.others,
    outer:docv.outer,items:doc.items,length:doc.items.length,options:options?.project??null,rules:options?.rules,linked,ties};
  const sameRead=(r,seq,docv,doc,options,linked,ties,copper,art)=>!!r&&!!docv&&sameCopper(r.copper,copper)&&sameArtwork(r.art,art)&&r.seq===seq&&r.floor===docv.floor&&r.pours===docv.pours&&r.library===docv.library&&r.project===docv.project&&
    r.parameters===docv.parameters&&r.others===docv.others&&r.outer===docv.outer&&r.items===doc.items&&r.length===doc.items.length&&r.options===(options?.project??null)&&r.rules===options?.rules&&r.linked===linked&&r.ties===ties;
  // A pass; null when it has no answer (the caller takes the full pass). One that met an unrecorded change
  // leaves its graph as a pass cut short does: until the journal names that object, every later pass meets it
  // again, wherever its edit is, and has no answer either (the ratsnest and the short check wait for a drag's
  // end). An outdated graph goes.
  function* inspectStages(doc,defs,journal,cache=caches,options){
    try{return yield* passStages(doc,defs,journal,cache,options);}
    catch(e){
      if(e!==UNRECORDED&&e!==OUTDATED)throw e;
      if(e===OUTDATED){const c=cache.get(doc);if(c){c.holding?.end();c.holding=null;}cache.delete(doc);}
      return null;
    }
  }
  // What a board's graph is held as (WaffleHoldings). A board of the project at hand needs it: the next edit, and the
  // light on a short's copper (copperOf), are answered from it. It goes with its project, or for room.
  function holdConnectivity(doc,proj,cache){
    if(cache!==caches||!globalThis.WaffleHoldingsHost)return null;
    const docRef=Weak?new Weak(doc):null,fallbackDoc=Weak?null:doc;
    const projRef=Weak&&proj?new Weak(proj):null,fallbackProj=Weak?null:proj;
    const docOf=()=>docRef?docRef.deref():fallbackDoc;
    const entryOf=()=>{const d=docOf();return d?caches.get(d):null;};
    const of=()=>{
      const cur=entryOf();
      if(cur)return cur.projectRef?cur.projectRef.deref()??null:cur.project??null;
      return projRef?projRef.deref()??null:fallbackProj;
    };
    return globalThis.WaffleHoldingsHost.hold({
      id:"connectivity-live",owner:"connectivity",
      of,
      bytes:()=>{
        const cur=entryOf();
        if(!cur)return 0;
        let bytes=cur.items.size*320+cur.contacts*24+cur.grids.reduce((n,g)=>n+(g?.size||0),0)*96+cur.air.size*128+cur.boxes.byteLength;
        if(cur.kept){
          for(const N of cur.kept.nets.values())if(N.wires)bytes+=N.wires.list.length*448;
          bytes+=cur.kept.objects*128;
        }
        if(cur.over)bytes+=cur.over.nets.size*512;
        return bytes;
      },
      busy:()=>{const d=docOf();return !!(d&&passes.get(caches)?.get(d)?.readers);},
      needed:()=>{const cur=entryOf(),p=of();return !!p&&cur?.journal?.root?.()===p;},
      letGo(){
        const d=docOf(),cur=d?caches.get(d):null;
        if(cur){cur.holding=null;caches.delete(d);}
      }
    });
  }
  function* passStages(doc,defs,journal,cache,options){
    const holes=globalThis.WaffleBoardShape?.holes?.(doc),cutouts=holes?.length?holes:null;
    const chunk=cutouts?CUTOUT_CHUNK:CHUNK;
    const ties=globalThis.WaffleNetTies?.assign?globalThis.WaffleNetTies:null;
    let c=cache.get(doc);
    // (an entity's tie role is read with its object: another net-ties module reads the board again)
    if(c&&(c.cutouts!==cutouts||c.tieModule!==ties)){c.holding?.end();c.holding=null;c=null;}
    if(!c){
      if(isView(doc))return null;
      const grid=new Map();
      c={items:new Map(),artwork:[],artworkKey:NO_COPPER,grid,grids:[grid],occ:null,maxLevel:0,big:new Set(),odd:new Set(),contacts:0,cell:0,boxes:new Float64Array(1024),boxCount:0,freeBoxes:[],air:new Map(),stamp:0,byDef:new Map(),pend:new Set(),hot:[],builder:null,cutouts,tieModule:ties,holding:null,projectRef:null,project:null};cache.set(doc,c);
      if(Weak&&doc.id!=null)boards.set(doc.id,new Weak(doc));
    }
    const proj=options?.project??journal?.root?.()??null;
    if(proj){
      if(Weak)c.projectRef=new Weak(proj);
      else c.project=proj;
    }
    const passStart=globalThis.performance?.now?.()||0;
    const drop=()=>{c.holding?.end();c.holding=null;cache.delete(doc);};
    const ensureHold=()=>c.holding||(c.holding=holdConnectivity(doc,proj,cache));
    ensureHold()?.used();
    const work=c.work=(c.work||0)+1;
    const current=()=>cache.get(doc)===c&&c.work===work;
    // The editor calls this after the edit frame, when it can share the recorded changes.
    // Plain design or preview callers continue to check the items' actual content.
    const delta=journal?.recordedChanges?.(doc,c.seq)??journal?.changed(doc,c.seq),outer=journal?.outer(),docv=journal?.documentVersions?.(doc,undefined,true)??null;
    // The last pass's reading of everything but the objects stands while the journal counts no change
    // outside them, or only changes of library definitions it names (libraryParts: the parts of those
    // read with another copper print; a change that is not geometric reaches none).
    let libraryParts=null;
    let stands=c.journal===journal&&c.outer===outer&&c.defs===defs;
    if(!stands&&c.journal===journal&&c.docv&&docv&&journal.definitionsChanged){
      const v0=c.docv,named=docv.floor===v0.floor&&docv.outer===v0.outer&&docv.project===v0.project&&docv.parameters===v0.parameters?
        (docv.library===v0.library?new Map():journal.definitionsChanged(v0.library)):null;
      if(named){
        stands=true;libraryParts=new Set();
        for(const [d] of named){
          const id=c.idOf.get(d);
          // (a definition this board did not read, or whose id changed: read whole)
          if(id===undefined){if(defs.get(d?.id)===d&&!c.byDef.has(d.id))continue;stands=false;break;}
          if(id!==d.id||defs.get(id)!==d){stands=false;break;}
          // (by each part's record: a pass cut short may have read some with a change since put back)
          const now=printNumber(d);
          for(const i of c.byDef.get(id)||[])if(c.items.get(i).def!==now)libraryParts.add(i);
        }
      }
    }
    const changed=stands?delta?.ids:null;
    // The objects the journal names: those that are on the board now (touched: changed in place, or
    // new) and those that left it (went). Their number must account for the length of the list.
    let touched=null,went=null;
    if(changed&&c.docItems===doc.items){
      const sides=journal.recordedSides?.(doc,c.seq);
      if(sides?.sides&&sides.seq===delta.seq){
        const here=[],gone=[];let n=c.items.size;
        for(const e of sides.sides){
          if(e.present){here.push(e.item);if(!c.items.has(e.item))n++;}
          else if(c.items.has(e.item)){gone.push(e.item);n--;}
        }
        if(n===doc.items.length){touched=here;went=gone;}
      }else if(delta.items.size===changed.size&&c.items.size===doc.items.length){
        const here=[...delta.items.values()];
        if(here.every(i=>c.items.has(i)))touched=here;
      }
      if(touched&&libraryParts?.size){const named=new Set([...touched,...went||[]]);for(const i of libraryParts)if(!named.has(i))touched.push(i);}
    }
    const artwork=artworkOf(doc),artKey=artwork.length?artworkKey(artwork):NO_COPPER,artSame=sameArtwork(c.artworkKey,artKey);
    const local=!!touched&&artSame;
    // Pours that join copper change the islands of every net they reach when their state changes
    // (contactRegions): such a board is assembled whole. While the journal counts no change to the
    // pours, nor to anything else outside the objects, the last pass's reading of them stands.
    const pourVersion=docv?.pours??null;
    const linked=pourVersion!=null&&stands&&c.pourVersion===pourVersion?c.linked:hasLinkedPours(doc.pcbDrawing?.pours);
    // Nothing the islands read changed since the last pass published (the journal names no object since it, the
    // pours, the library, the project and its rules and the other documents read the same, the board's
    // list of objects is the same array (a document replaced whole brings another), no feature waits): its result stands. (A
    // second reader of the same board, the ratsnest and the short check, or a pass that runs again,
    // takes it as it is instead of assembling every island again.)
    // (and the pours' contacts are what they were: their state can come to current, or leave it, with nothing
    // edited, as the modules they read load)
    const P=globalThis.WafflePolygonPour,readsPours=()=>!!(P?.contactRegions&&hasLinkedPours(doc.pcbDrawing?.pours));
    let copper=NO_COPPER;
    if(c.result&&local&&!touched.length&&!went?.length&&!libraryParts?.size&&!c.pend.size&&delta?.seq!=null){
      if(readsPours()){
        if(cutouts){yield NEXT_TASK;if(!current())return;}
        copper=P.contactRegions(doc,defs,options);
      }
      if(sameRead(c.read,delta.seq,docv,doc,options,linked,ties,copper,artKey))return publish(c.result,c.kept,c.last,"same");
      copper=NO_COPPER;
    }
    // A part's entities depend on its definition too: each definition's copper print gets a small number
    // (kept with the definition while the library's version stands: a pass that starts again reads it once).
    const B=c.builder=builder(doc,defs,cutouts),defPrints=new Map(),order=[],added=[],removed=[],pairs=[],seen=local?null:new Set();
    // The regions of a board of several stacks: another reading of them can give a hole other lands (WaffleLayers.holeLayers).
    const regions=WaffleLayers.regionsOf(doc),holed=i=>i?.kind==="via"||i?.kind==="pad"||i?.kind==="part";
    const idOf=c.idOf||=new WeakMap(),numbers=c.numbers||=new WeakMap(),libv=docv?.library;
    const defPrint=id=>{
      let v=defPrints.get(id);
      if(v===undefined){
        const d=defs.get(id),k=d&&numbers.get(d);
        v=!d?0:k&&libv!=null&&k[0]===libv?k[1]:printNumber(d);
        if(d){idOf.set(d,id);if(libv!=null)numbers.set(d,[libv,v]);}
        defPrints.set(id,v);
      }
      return v;
    };
    // A whole pass that starts where another stopped (a first pass that edits keep cutting short) takes
    // the records it finds as they stand, but for the objects the journal names since c.scanSeq (the
    // journal's position when the oldest of them was read; null while some may be older than any).
    const v1=c.scanDocv,unread=!local&&c.scanSeq!=null&&c.scanJournal===journal&&c.scanDefs===defs&&docv&&v1&&docv.floor===v1.floor&&docv.outer===v1.outer&&docv.library===v1.library&&docv.project===v1.project&&docv.parameters===v1.parameters?
      journal.recordedChanges?.(doc,c.scanSeq)?.ids??null:null;
    const skip=local?changed:unread,startSeq=delta?.seq??null;
    if(!local&&!unread){c.scanSeq=c.items.size||startSeq==null?null:startSeq;c.scanJournal=journal;c.scanDefs=defs;c.scanDocv=docv;}
    // (a record that goes: its features leave the graph, at once and whole)
    const lose=(i,r)=>{
      if(r.defId!==undefined)c.byDef.get(r.defId)?.delete(i);
      // (a feature not placed yet is in neither the grid nor the graph)
      for(const f of r.feats){if(f.placed){unlink(c,f);unplace(c,f);}c.odd.delete(f);f.placed=false;c.freeBoxes.push(f.bi);}
      c.pend.delete(r);
      if(c.items.get(i)===r)c.items.delete(i);
    };
    const take=(i,r)=>{
      c.items.set(i,r);c.pend.add(r);
      if(r.defId!==undefined){let l=c.byDef.get(r.defId);if(!l)c.byDef.set(r.defId,l=new Set());l.add(i);}
    };
    let scanned=0;
    const scanChunk=cutouts?CUTOUT_CHUNK:512;
    for(const i of local?touched:doc.items){
      if(scanned&&scanned%scanChunk===0){yield;if(!current())return;}
      scanned++;
      if(seen?.has(i)){drop();return null;}
      seen?.add(i);
      const def=i?.kind==="part"?defPrint(i.def):0;
      let r=c.items.get(i);
      if(r&&r.def===def&&r.defId===i.def&&skip&&!skip.has(i.id)&&!libraryParts?.has(i)){order.push(r);continue;}
      const print=printOf(i);
      if(!r||r.print!==print||r.def!==def||r.defId!==i.def||r.regions!==regions&&holed(i)){
        const old=r;
        read(B,i);
        // (the lists at their length: the builder's grow by push)
        r={print,def,regions,defId:i?.kind==="part"?i.def:undefined,ents:B.entities.slice(),feats:B.features.map((s,k)=>new Feature(c,s,k)),shapes:B.features.slice(),item:i,graph:c,excluded:B.excluded,unassigned:B.unassigned,tie:false};
        c.hot.push(r);for(const e of r.ents)e.rec=r;
        // (the entities of a net-tie part carry their roles: net-ties.js assign)
        if(ties&&i?.kind==="part")r.tie=ties.assign(i,defs,r.ents);
        // (fs: an entity's own features, for the walk over its contacts)
        for(const f of r.feats)f.e.fs=addOne(f.e.fs,f);
        // A whole pass changes the graph as it reads; one that is cut short keeps what it read.
        if(local){if(old)removed.push([i,old]);added.push([i,r]);if(old)pairs.push([old,r]);}
        else{if(old)lose(i,old);take(i,r);added.push([i,r]);}
      }
      if(!local)order.push(r);
    }
    if(seen){
      for(const [i,r] of c.items)if(!seen.has(i))removed.push([i,r]);
      for(const [i,r] of removed)lose(i,r);
      if(!artSame){
        for(const r of c.artwork){
          for(const f of r.feats){if(f.placed){unlink(c,f);unplace(c,f);}c.odd.delete(f);f.placed=false;c.freeBoxes.push(f.bi);}
          c.pend.delete(r);
        }
        c.artwork=[];c.artworkKey=artKey;
        for(const [reg,idx] of artwork){
          B.entities.length=0;B.features.length=0;B.excluded=0;B.unassigned=0;
          B.copper(reg,idx);
          const r={print:null,def:0,regions,defId:undefined,ents:B.entities.slice(),feats:B.features.map((s,k)=>new Feature(c,s,k)),shapes:B.features.slice(),item:reg,artwork:true,graph:c,excluded:0,unassigned:0,tie:false};
          for(const e of r.ents)e.rec=r;
          for(const f of r.feats)f.e.fs=addOne(f.e.fs,f);
          c.artwork.push(r);c.pend.add(r);
        }
      }
      for(const r of c.artwork)order.push(r);
      c.scanSeq=startSeq;c.scanJournal=journal;c.scanDefs=defs;c.scanDocv=docv;
    }
    if(went)for(const i of went)removed.push([i,c.items.get(i)]);
    // What the last pass kept (kept islands above) serves this one when the journal named the edit and
    // no pour joins copper.
    const last=c.last,kept=!artwork.length&&local&&last&&c.kept&&delta.seq!=null&&outer!=null&&c.ties===ties&&removed.length+added.length<=SCOPE_MAX?c.kept:null;
    // Every changed object replaced in place: its neighbours before the graph changes.
    const inPlace=pairs.length===removed.length&&pairs.length===added.length;
    const plan=kept&&inPlace&&pairs.length?replacementPlan(pairs):null;
    const entities=[];let excluded=0,unassigned=0,featureCount=0,tieCount=0;
    const gather=r=>{for(const e of r.ents){e.n=entities.length;entities.push(e);}excluded+=r.excluded;unassigned+=r.unassigned;featureCount+=r.feats.length;if(r.tie)tieCount++;};
    // The graph changes in steps that leave it whole: a record leaves with all its contacts, and a
    // record that comes waits in c.pend until each of its features is placed. A pass cut short leaves
    // the rest to the next, which places what waits before it reads the graph.
    if(removed.length||added.length||!kept||c.pend.size){c.kept=null;c.last=null;}
    let candidates=0,n=0;
    if(local){
      // (in one go: an object never stands without its record)
      for(const [i,r] of removed)lose(i,r);
      for(const [i,r] of added)take(i,r);
    }
    if(!c.cell){
      let area=0,count=0;
      const B=c.boxes;
      for(const r of c.pend)for(const f of r.feats)if(finiteFeature(B,f)){const o=f.bi*4;area+=(B[o+2]-B[o])*(B[o+3]-B[o+1]);count++;}
      c.cell=Math.min(50,Math.max(.25,2*Math.sqrt(area/Math.max(1,count))||1));
      if(count>chunk){yield;if(!current())return;}
    }
    n=0;
    const allRecs=local?(c.artwork.length?[...c.items.values(),...c.artwork]:c.items.values()):order;
    for(const r of c.pend){
      for(const f of r.feats){
        if(f.placed||c.odd.has(f))continue;
        candidates+=connect(c,f,++c.stamp,allRecs);
        if(++n%chunk===0){yield;if(!current())return;}
      }
      c.pend.delete(r);
    }
    if(!local){
      for(let k=0;k<order.length;k++){
        if(k&&k%CHUNK===0){yield;if(!current())return;}
        const r=order[k];r.index=k;gather(r);
      }
    }
    // The contact graph is consistent. Assemble exact islands and airwires in
    // cancellable slices before allowing the edit's live pour tiles to start.
    yield;
    if(!current())return;
    // (base: the contact-only result a result with the pours' contacts was made over, which the next pass's kept
    // islands continue from)
    function publish(result,keeping=null,base=result,how="whole"){
      (c.passes||={whole:0,kept:0,same:0})[how]++;
      for(const r of c.hot)if(!costly(r))r.shapes=null;
      c.hot=[];c.builder=null;
      c.result=result;c.read=readOf(delta?.seq,docv,doc,options,linked,ties,copper,artKey);
      c.kept=keeping;c.last=keeping?base:null;c.ties=ties;c.linked=linked;c.pourVersion=pourVersion;
      c.journal=journal;c.seq=delta?.seq;c.outer=outer;c.defs=defs;c.docItems=doc.items;c.docv=docv;
      c.scanSeq=delta?.seq??null;c.scanJournal=journal;c.scanDefs=defs;c.scanDocv=docv;
      const h=ensureHold();if(h){h.used();if(how==="whole")h.built((globalThis.performance?.now?.()||0)-passStart);}
      return result;
    }
    if(kept){
      const gone=[],come=[];
      for(const [,r] of removed)for(const e of r.ents)gone.push(e);
      for(const [,r] of added)for(const e of r.ents)come.push(e);
      const swap=plan&&sameNeighbours(pairs,plan)?plan.prior:null;
      const dirty=gone.length||come.length?update(kept,gone,come,swap):new Set();
      if(dirty){
        for(const [,r] of removed){kept.excluded-=r.excluded;kept.unassigned-=r.unassigned;kept.objects-=r.ents.length;kept.features-=r.feats.length;if(r.tie)kept.ties.count--;}
        for(const [,r] of added){kept.excluded+=r.excluded;kept.unassigned+=r.unassigned;kept.objects+=r.ents.length;kept.features+=r.feats.length;if(r.tie)kept.ties.count++;}
        const wires=rewire(kept,dirty,c.air),out=resultOf(kept,last,dirty,wires,{...last.stats,objects:kept.objects,features:kept.features,candidates,contacts:c.contacts});
        if(!readsPours())return publish(out,kept,out,"kept");
        if(cutouts){yield NEXT_TASK;if(!current())return;}
        copper=P.contactRegions(doc,defs,options);
        const joined=copper.length?overlay(c,doc,kept,out,copper):out;
        if(!joined){drop();return null;}
        return publish(joined,kept,out,"kept");
      }
    }
    if(local){
      // (a caller can run the pass on after an edit made while it waited: a list that is not the records'
      // any more is for the next pass. A copy, as it can change at each wait)
      const list=doc.items.slice();
      if(list.length!==c.items.size)return;
      for(let n=0;n<list.length;n++){
        if(n&&(n&2047)===0){yield;if(!current())return;}
        const r=c.items.get(list[n]);
        if(!r)return;
        r.index=n;order.push(r);gather(r);
      }
      for(let k=0;k<c.artwork.length;k++){const r=c.artwork[k];r.index=list.length+k;order.push(r);gather(r);}
    }
    // Islands: every contact edge but those through a net tie's own copper (net-ties.js: recorded for
    // the ties to answer), then pours that are current join their copper.
    const union=sets(entities.length),tieContacts=[];
    // (each contact is met from both its features)
    let nEdges=0;
    for(const r of order)for(const f of r.feats){
      const links=f.links;
      if(!links)continue;
      const isArr=Array.isArray(links),len=isArr?links.length:1;
      for(let j=0;j<len;j++){
        const x=f.e,y=(isArr?links[j]:links).e;
        if(tieCount&&throughTie(x,y)){if(x.tie)tieContacts.push([x,y]);}
        else union.join(x.n,y.n);
        if((++nEdges&2047)===0){yield;if(!current())return;}
      }
    }
    // (a board whose pours join copper and has no net tie, read with the journal: its contact-only islands are kept
    // and the pours' contacts laid over them at the end, overlay)
    const based=!artwork.length&&linked&&!tieCount&&delta?.seq!=null&&outer!=null;
    if(readsPours()&&!based){
      // Cutout boards with retained artwork can need a whole copper signature.
      if(cutouts){yield NEXT_TASK;if(!current())return;}
      copper=P.contactRegions(doc,defs,options);
      joinIslandLinks(union,entities,copper);
    }
    const roots=new Map(),byNet=new Map(),pinned=new Set();
    for(let n=0;n<entities.length;n++){
      if(n&&(n&2047)===0){yield;if(!current())return;}
      const e=entities[n],r=union.root(n);
      let g=roots.get(r);if(!g)roots.set(r,g=[]);g.push(e);
    }
    // Net ties, answered by components (solveTies): the islands of one net a tie joins are one group
    // of the net (top: island -> the first island of its top).
    let tied=null,top=null;
    if(tieCount){
      const named=new Map(),rootOf=e=>union.root(e.n);
      const netsOf=root=>{if(named.has(root))return named.get(root);let found;for(const e of roots.get(root))if(e.net)(found||=new Set()).add(e.net);named.set(root,found);return found;};
      const comps=solveTies(tieContacts,rootOf,netsOf);
      for(const s of comps){s.tops=topsOf(s.joins,rootOf);for(const list of s.tops)for(const r of list)(top||=new Map()).set(r,list[0]);}
      const allowed=[];for(const s of comps)for(const a of s.allowed)allowed.push(a);
      tied={comps,count:tieCount,allowed:allowed.sort(ties.allowedOrder)};
    }
    for(let n=0;n<entities.length;n++){
      if(n&&(n&2047)===0){yield;if(!current())return;}
      const e=entities[n];
      if(!e.net||e.pour)continue;
      if(e.pin)pinned.add(e.net);
      const r=union.root(n),key=top?.get(r)??r;
      let groups=byNet.get(e.net);if(!groups)byNet.set(e.net,groups=new Map());
      let h=groups.get(key);if(!h)groups.set(key,h=[]);h.push(e);
    }
    const shorts=[],shorted=new Set(),shortedRoots=new Set(),shortOf=new Map();
    let nRoots=0;
    for(const [root,group] of roots){
      let first=null;for(const e of group)if(e.net){if(first===null)first=e.net;else if(e.net!==first){shortedRoots.add(root);break;}}
      if((++nRoots&2047)===0){yield;if(!current())return;}
    }
    if(shortedRoots.size){
      // The shorts' witnesses: the least contact of each pair of nets on an island (every contact is in
      // the graph).
      const direct=new Map();let n=0;
      for(const r of order)for(const f of r.feats){
        const links=f.links;
        if(!links)continue;
        const isArr=Array.isArray(links),len=isArr?links.length:1;
        for(let j=0;j<len;j++){
          if(++n%CHUNK===0){yield;if(!current())return;}
          const x=f.e,y=(isArr?links[j]:links).e;
          if(!x.net||!y.net||x.net===y.net||tieCount&&throughTie(x,y))continue;
          const root=union.root(x.n),pair=witness(x,y),k=pairKey(x.net,y.net);
          let pairs=direct.get(root);if(!pairs)direct.set(root,pairs=new Map());
          const previous=pairs.get(k);
          if(!previous||lessPair(pair,previous))pairs.set(k,pair);
        }
      }
      for(const root of shortedRoots){
        const group=roots.get(root),named=[],namesSet=new Set();
        for(const e of group){if(++n%CHUNK===0){yield;if(!current())return;}if(e.net){named.push(e);namesSet.add(e.net);}}
        const names=[...namesSet].sort(cmp);
        names.forEach(name=>shorted.add(name));
        const S=shortState(names,direct.get(root)||new Map(),()=>netlessRuns(group),()=>named,featuresOf);
        shortOf.set(root,S);for(const row of S.rows)shorts.push(row);
      }
    }
    if(tied)for(const s of tied.comps)for(const row of s.shorts){shorts.push(row);row.nets.forEach(n=>shorted.add(n));}
    if(shorts.length){
      const ordered=yield* sortRuns(shorts.map(s=>[keyOfShort(s),s]),(a,b)=>cmp(a[0],b[0]),current);
      if(!ordered)return;
      for(let k=0;k<ordered.length;k++)shorts[k]=ordered[k][1];
    }
    yield;
    if(!current())return;
    // Airwires: only nets whose islands changed are solved again. When the pass keeps islands and
    // per-net airwire trees (`canKeep`), each multi-island net builds its kept tree once and takes its
    // airwires from that tree instead of solving the MST twice (airwireEdges + wiresFrom).
    // Unplated lands: groups are the ratsnest's terminals (connectivity.js terminals()); the counts take every island.
    const names=[...byNet.keys()].sort(cmp),all=names.map(n=>[...byNet.get(n).values()]),groups=all.map((g,k)=>pinned.has(names[k])?terminals(g):g);
    const same=(a,b)=>{if(!b||a.length!==b.length)return false;for(let k=0;k<a.length;k++){const x=a[k],y=b[k];if(x.length!==y.length)return false;for(let j=0;j<x.length;j++)if(x[j]!==y[j])return false;}return true;};
    const air=new Map(),canKeep=!artwork.length&&delta?.seq!=null&&outer!=null&&(!linked||based);
    let keeping=null;
    const nets=[],airwires=[];
    if(canKeep){
      keeping=yield* keepSteps(roots,shortOf,shorts,{excluded,unassigned,objects:entities.length,features:featureCount},names,tied,current);
      if(!keeping||!(yield* wireKeptSteps(keeping,c,names,groups,same,air,nets,airwires,current)))return;
    }else{
      const todo=[];
      names.forEach((name,k)=>{const prev=c.air.get(name);if(same(groups[k],prev?.islands))air.set(name,prev);else todo.push(k);});
      for(let start=0;start<todo.length;start+=8){
        const group=todo.slice(start,start+8);
        const batch=globalThis.WaffleEngine?.airwires?.(group.map(k=>groups[k]),group.map(k=>names[k]));
        for(const [j,k] of group.entries())air.set(names[k],{islands:groups[k],links:batch?batch[j]:airwireEdges(groups[k],names[k])});
        if(start+8<todo.length){yield;if(!current())return;}
      }
      let count=0;
      for(const [k,name] of names.entries()){
        const islands=groups[k];let pads=0,tracks=0,vias=0;
        for(const g of all[k])for(const i of g){
          if(i.kind==="pad"){if(!i.twin)pads++;}else if(i.kind==="track")tracks++;else if(i.kind==="via")vias++;
          if(++count%CHUNK===0){yield;if(!current())return;}
        }
        const links=air.get(name).links;
        nets.push({name,pads,tracks,vias,islands:islands.length,missing:links.length,shorted:shorted.has(name)});
        for(const l of links)airwires.push(l);
      }
    }
    c.air=air;
    const sourceNotes=(doc.notes||[]).filter(note=>/polygon|pour|plane|region|pad.stack/i.test(note));
    // (the kept islands hold each net's entities and links: the lists the airwires were solved from go)
    if(keeping)for(const a of air.values())a.islands=null;
    const out={nets,airwires,shorts,excluded,unassigned,stats:{objects:entities.length,features:featureCount,candidates,contacts:c.contacts},sourceNotes,...(tied?{ties:tied.allowed}:{})};
    if(!based||!readsPours())return publish(out,keeping);
    if(cutouts){yield NEXT_TASK;if(!current())return;}
    copper=P.contactRegions(doc,defs,options);
    const joined=copper.length?overlay(c,doc,keeping,out,copper):out;
    if(!joined){drop();return null;}
    return publish(joined,keeping,out);
  }
  function inspect(doc,defs,journal,options){const work=inspectStages(doc,defs,journal,undefined,options);let r=work.next();while(!r.done)r=work.next();return r.value;}
  // What a pass is of: two readers that see the same here ask the same. null without a journal, or while an edit
  // is not recorded yet.
  function stateOf(doc,defs,journal,options){
    const project=options?.project,v=journal?.documentVersions?.(doc,project,true)??journal?.verifiedDocumentVersions?.(doc,project);
    return v?[doc.items,doc.items.length,defs,journal,project,options?.rules,v.floor,v.items,v.outer,v.pours,v.project,v.parameters,v.library,v.others]:null;
  }
  const sameState=(a,b)=>!!a&&!!b&&a.every((x,k)=>x===b[k]);
  // The pass of a board, in stages: one for any number of readers (the ratsnest, the short check, the panels). A
  // reader that comes while it runs joins it, each takes it a stage on in its own time, and all have its result;
  // it ends with its last reader. undefined: the board changed meanwhile, and what is asked next is another pass.
  // (options: as inspect's, read by the stored pours' contacts: {project} reads them with the project's rules)
  const passes=new WeakMap();
  function* stages(doc,defs,journal,cache=caches,options){
    const state=stateOf(doc,defs,journal,options);
    if(!state)return yield* wholePass(doc,defs,journal,cache,options);
    let running=passes.get(cache);if(!running)passes.set(cache,running=new WeakMap());
    for(;;){
      let pass=running.get(doc);
      if(!pass||!sameState(pass.state,state))running.set(doc,pass={state,work:wholePass(doc,defs,journal,cache,options),readers:0,step:null});
      pass.readers++;
      try{
        while(!pass.step?.done){pass.step=pass.work.next();if(!pass.step.done)yield pass.step.value;}
      }finally{
        pass.readers--;
        if((!pass.readers||pass.step?.done)&&running.get(doc)===pass){running.delete(doc);if(!pass.step?.done)pass.work.return();}
      }
      if(!sameState(state,stateOf(doc,defs,journal,options)))return;
      // (undefined: a caller with no journal, which can join no pass, read the board with the same graph)
      if(pass.step.value!==undefined)return pass.step.value;
    }
  }
  function* wholePass(doc,defs,journal,cache,options){
    const result=yield* inspectStages(doc,defs,journal,cache,options);
    if(result!==null)return result;
    yield NEXT_TASK;
    return WaffleConnectivity.inspectFull(doc,defs,options);
  }
  // The board's connections for readers that can wait (a panel, a tool): the pass that runs already, or one beside the
  // editor's work (WaffleFollow, client "connections"); again when the board changes meanwhile, until the answer is of
  // the board as it is. All who wait have the one answer, null when another project came. defs(): the library then.
  const waiting=new Map();
  function ask(doc,defs,journal,options){
    let reader=waiting.get(doc);
    if(!reader){
      waiting.set(doc,reader={});
      reader.answer=new Promise((resolve,reject)=>Object.assign(reader,{resolve,reject,work:()=>stages(doc,defs(),journal,undefined,options)}));
      if(!WaffleFollow.clients().includes("connections"))connectionsClient();
      WaffleFollow.queue("connections",doc,"base");
    }
    return reader.answer;
  }
  function connectionsClient(){
    const say=(doc,how,value)=>{const reader=waiting.get(doc);waiting.delete(doc);reader?.[how](value);};
    WaffleFollow.client({id:"connections",owner:"connectivity",key:doc=>"connections:"+doc.id,manual:true,
      // (an edit does not start it again: the pass sees for itself that the board changed)
      reads:()=>null,due:()=>false,
      *start(doc){
        for(;;){
          const work=waiting.get(doc).work();
          let step;
          try{for(step=work.next();!step.done;step=work.next())yield step.value===NEXT_TASK?WaffleFollow.WAIT:undefined;}
          finally{work.return();}
          if(step.value)return step.value;
        }
      },
      done:(doc,result)=>say(doc,"resolve",result),failed:(doc,error)=>say(doc,"reject",error),
      onDocument(replaced){if(replaced)for(const doc of [...waiting.keys()])say(doc,"resolve",null);}});
  }
  // The pass run now for up to `budget` ms: {result,cost} when it finished, else {work,cost}. (options:
  // as stages')
  function quick(doc,defs,journal,budget,options){
    const at=performance.now(),work=stages(doc,defs,journal,undefined,options);let r=work.next();
    while(!r.done&&r.value!==NEXT_TASK&&performance.now()-at<budget)r=work.next();
    const cost=performance.now()-at;return r.done?{result:r.value,cost}:{work,cost};
  }
  // started: a number runs the pass now for that many ms first (in the edit's own frame, with its
  // geometry): finished, it is published at once (publish(result,cost,true)). Or quick()'s pass.
  // options: as stages' ({project}: the stored pours' contacts read with the project's rules, as a
  // batch check reads them).
  function deferAirwires(doc,defs,journal,stage,key,ready,publish,started,options){
    const recorder=globalThis.WaffleDiagnostics?.performance;
    function put(result,cost,immediate){
      const span=recorder?.begin("connectivity","publish");
      try{publish(result,cost,immediate);span?.end("completed");}
      catch(error){span?.end("failed");throw error;}
    }
    if(typeof started==="number"){
      const span=recorder?.begin("connectivity","compute");
      try{started=quick(doc,defs,journal,started,options);}
      catch(error){span?.end("failed");throw error;}
      if(started.result)span?.ready();
      span?.end("completed");
      if(started.result){if(ready())put(started.result,started.cost,true);return {current:()=>false,cancel(){}};}
    }
    const span=recorder?.queue("connectivity","compute");
    let job, work, cost=0;
    const clock=()=>performance.now();
    const usable=()=>job.current()&&ready();
    const stop=()=>{job.cancel();work?.return();};
    const cancel=()=>{span?.end("cancelled");stop();};
    function run(step,deadline){
      if(!usable()){cancel();return;}
      span?.start();
      try{step(deadline);}
      catch(error){span?.end("failed");throw error;}
    }
    const continueProjection=()=>stage("view",key,(_current,deadline)=>run(projectAirwires,deadline),{short:true});
    function projectAirwires(deadline){
      const at=clock(),budget=Math.min(4,deadline?.timeRemaining()??4);
      let result=work.next();while(!result.done&&result.value!==NEXT_TASK&&clock()-at<budget)result=work.next();
      cost+=clock()-at;
      if(result.done){
        const use=usable();
        if(use&&!result.value){work=stages(doc,defs,journal,undefined,options);job=continueProjection();return;}
        if(!use){cancel();return;}
        span?.ready();
        stop();
        put(result.value,cost);
        span?.end("completed");
      }
      else job=continueProjection();
    }
    if(started?.work){work=started.work;cost=started.cost;job=continueProjection();return {current:()=>job.current(),cancel};}
    function beginProjection(){
      const at=clock();
      work=stages(doc,defs,journal,undefined,options);
      work.next();cost+=clock()-at;
      job=continueProjection();
    }
    job=stage("base",key,()=>run(beginProjection));
    return {current:()=>job.current(),cancel};
  }
  // The copper of a short, as the last pass of this board read it: the entities of the short's island
  // that carry one of its nets (a DRC finding's: its objects id and otherId, subject.nets, and
  // subject.bridge for copper of no net that joins nets), each as {id: its object's, at: its first
  // anchor, box: its features' bounds}. The island is found from the short's two objects in contact
  // (a bridge: from its object's copper of no net) through the contact graph, at the cost of the island;
  // [] when the short's objects are not in contact there. null when the last pass is not of the board
  // as it is now (the caller asks after the next one).
  // last: an earlier answer for the same finding. While the islands it read stand (kept islands above:
  // the pass kept them, none of them was found again with other entities, and the edits since named
  // neither of the short's two objects), the answer is only what changed: {edited: Map id -> the
  // entries of that object now, [] when it has none on the island or left the board, items: Map id ->
  // the object, for those on the board}, for every object edited since, at the cost of those objects.
  const COPPER=Symbol("copper");
  const entryOf=e=>{
    const b=[Infinity,Infinity,-Infinity,-Infinity],B=e.rec.graph.boxes;
    eachOne(e.fs,f=>{const o=f.bi*4;b[0]=Math.min(b[0],B[o]);b[1]=Math.min(b[1],B[o+1]);b[2]=Math.max(b[2],B[o+2]);b[3]=Math.max(b[3],B[o+3]);});
    return {id:e.id,at:e.anchors[0]?.at,box:b};
  };
  function copperOf(doc,defs,journal,v,last){
    const c=caches.get(doc),nets=new Set(v?.subject?.nets||[]);
    if(!c||!nets.size||c.pend.size||c.docItems!==doc.items||c.defs!==defs||c.journal!==journal||c.seq==null)return null;
    const now=journal?.recordedChanges?.(doc,c.seq);
    if(!now||now.seq==null||!now.ids||now.ids.size)return null;
    const was=last?.[COPPER],library=c.docv?.library;
    const answer=(out,islands)=>{if(islands&&c.kept)Object.defineProperty(out,COPPER,{value:{v,kept:c.kept,islands,library,seq:c.seq}});return out;};
    if(was&&was.v===v&&was.kept===c.kept&&was.library===library){
      let stands=true;for(const g of was.islands)if(g.dead){stands=false;break;}
      const ch=stands?journal.recordedChanges(doc,was.seq):null;
      if(ch?.ids&&!ch.ids.has(v.id)&&!ch.ids.has(v.otherId)){
        const edited=new Map();
        for(const id of ch.ids){
          const item=ch.items.get(id),r=item&&c.items.get(item),list=[];
          if(r)for(const e of r.ents)if(was.islands.has(e.g)&&nets.has(e.net))list.push(entryOf(e));
          edited.set(id,list);
        }
        return answer({edited,items:ch.items},was.islands);
      }
    }
    // (the short's objects by id from the journal's projection of the board, else from the records)
    const ends=new Set([v.id,v.otherId]),seeds=[],byId=journal.documentItems?.(doc,journal.root?.())?.byId;
    const seedsOf=r=>{
      for(const e of r.ents){
        if(v.subject.bridge){if(!e.net)seeds.push(e);continue;}
        if(!nets.has(e.net))continue;
        let hit=false;
        eachOne(e.fs,f=>eachOne(f.links,h=>{const o=h.e;if(o.net!==e.net&&nets.has(o.net)&&ends.has(o.id)&&!throughTie(e,o))hit=true;}));
        if(hit)seeds.push(e);
      }
    };
    if(byId){for(const id of ends){const i=id!=null&&byId.get(id),r=i&&c.items.get(i);if(r)seedsOf(r);}}
    else for(const [i,r] of c.items)if(i&&ends.has(i.id))seedsOf(r);
    if(!seeds.length)return [];
    const seen=new Set(seeds),stack=[...seeds],out=[],islands=new Set();
    while(stack.length){
      const e=stack.pop();
      if(e.g)islands.add(e.g);
      if(nets.has(e.net))out.push(entryOf(e));
      eachOne(e.fs,f=>eachOne(f.links,h=>{const o=h.e;if(!seen.has(o)&&!throughTie(e,o)){seen.add(o);stack.push(o);}}));
    }
    return answer(out,islands);
  }
  // (wires: a net's kept tree, for tests: from([[island, anchors], ...]) and change(W, Map island ->
  // anchors or null), W.links its airwires)
  // (for tests: a board's last result, the contact-only result it was made over, and how its passes were answered)
  const kept=(doc,cache=caches)=>{const c=cache.get(doc);return c?{result:c.result,base:c.last,passes:{...c.passes}}:null;};
  return Object.freeze({inspect, stages, quick, ask, deferAirwires, copperOf, kept, wires:Object.freeze({from:wiresFrom,change:rewired})});
})();
