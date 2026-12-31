"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");

globalThis.WaffleConnectivity = (() => {
  const A=Waffle, EPS=1e-6; // one nanometre, in model millimetres
  const cmp=(a,b)=>a<b?-1:a>b?1:0;
  const sub=(a,b)=>[a[0]-b[0],a[1]-b[1]];
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1];
  const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
  const dist2=(a,b)=>(a[0]-b[0])**2+(a[1]-b[1])**2;
  const compareKey=(a,b)=>cmp(a.key,b.key);
  // A board row as a plain object, for {...row}: a worker's board can be packed (WafflePackedBoard).
  const plainRow=row=>globalThis.WafflePackedBoard.plain(row);
  // A point of an entity an airwire may end at. Its id and label are its entity's, and its key (the
  // entity's key and its place among the entity's anchors) is made when it is first read: most
  // anchors never end an airwire.
  class Anchor{
    constructor(e,at,n){this.e=e;this.at=at;this.n=n;this.text=undefined;}
    get id(){return this.e.id;}
    get label(){return this.e.label;}
    get key(){return this.text??=this.e.key+"/"+this.n;}
  }
  // A conductive object of the board. Its JSON key and Anchor objects are materialized only when read:
  // on a large board most entities sit inside one connected island and never place an airwire or short.
  class Entity{
    constructor(id,slot,label,net,kind,pt,pour=false){
      this.id=id;this.slot=slot;this.label=label;this.net=net;this.kind=kind;
      this.pt=pt;this.pour=pour;
      this._key=undefined;this._anchors=null;
      this.k=0;this.pin=undefined;this.twin=false;this.tie=null;
      this.fs=null;this.rec=null;this.g=null;this.n=0;this.m=null;this.v=null;
    }
    get key(){return this._key??=JSON.stringify([this.id,this.slot]);}
    get anchors(){
      return this._anchors??=(this.pt.length===2?[new Anchor(this,this.pt,0)]
        :[new Anchor(this,[this.pt[0],this.pt[1]],0),new Anchor(this,[this.pt[2],this.pt[3]],1)]);
    }
  }
  // Entities in a stable order: by key, then by place among the entities of their object (k), then by
  // label and first anchor. Entities that compare equal report the same in a short (its ids, labels
  // and points), so a short does not depend on the order the board lists or a pass visits them.
  function order(a,b){
    if(a===b)return 0;
    if(a.slot===undefined||b.slot===undefined||a.id!==b.id||a.slot!==b.slot){const ak=a.key,bk=b.key;if(ak!==bk)return ak<bk?-1:1;}
    if(a.k!==b.k)return a.k-b.k;
    if(a.label!==b.label)return a.label<b.label?-1:1;
    const p=a.pt||a.anchors?.[0]?.at,q=b.pt||b.anchors?.[0]?.at;if(!p||!q)return 0;
    return p[0]<q[0]?-1:p[0]>q[0]?1:p[1]<q[1]?-1:p[1]>q[1]?1:0;
  }
  // A short's witness: the least pair of contacting entities of two nets on its island, the lesser of
  // each pair first, pairs by their first then their second.
  const witness=(a,b)=>order(a,b)<=0?[a,b]:[b,a];
  const pouredPair=p=>!!(p[0].pour||p[1].pour);
  const lessPair=(p,q)=>{const pa=pouredPair(p),pb=pouredPair(q);if(pa!==pb)return !pa;const c=order(p[0],q[0]);return c<0||c===0&&order(p[1],q[1])<0;};
  // The two ends a short reports: its witness, else (copper of no net joins the nets) its least named
  // entity and the least of another net.
  function ends(named){
    let first=null,second=null;
    for(const e of named){
      if(!first||order(e,first)<0){if(first&&e.net!==first.net)second=first;first=e;}
      else if(e.net!==first.net&&(!second||order(e,second)<0))second=e;
    }
    return [first,second];
  }
  // A short's row. A short through a contact (direct, given each entity's features: fsOf) is marked
  // where its two entities meet (at; contactAt below). island: the ids of its island's least contact of
  // two nets (else its ends), when they are not its own: the ids one short of the whole island named
  // when an island reported one short, by which a waiver of that short still finds the island's shorts.
  function shortRow(names,pair,direct,fsOf,island){
    const row={nets:names,direct,from:pair[0].anchors[0].at,to:pair[1].anchors[0].at,fromId:pair[0].id,toId:pair[1].id,fromLabel:pair[0].label,toLabel:pair[1].label};
    if(pair[0].pour||pair[1].pour)row.poured=true;
    const at=direct&&fsOf?contactAt(pair[0],pair[1],fsOf):null;
    if(at)row.at=at;
    if(island&&island!==pair&&(island[0].id!==pair[0].id||island[1].id!==pair[1].id))row.island=[island[0].id,island[1].id];
    return row;
  }
  // A run of copper of no net that joins nets no contact of theirs joins: one short naming its least
  // object (bridge), marked at that object.
  function bridgeRow(names,e,island,poured=false,solid=null){
    const at=e.anchors[0].at,row={nets:names,direct:false,bridge:true,from:at,to:at,fromId:e.id,toId:e.id,fromLabel:e.label,toLabel:e.label};
    if(poured||e.pour)row.poured=true;
    if(row.poured&&solid?.length)row.solid=solid.map(s=>({nets:s.nets,from:s.e.anchors[0].at,fromId:s.e.id,fromLabel:s.e.label}));
    if(island)row.island=[island[0].id,island[1].id];
    return row;
  }
  // The shorts in a stable order: by everything they report.
  const shortKey=s=>JSON.stringify([s.nets,s.fromId,s.toId,s.from,s.to,s.fromLabel,s.toLabel,s.direct,s.netTie??null,s.bridge?1:0,s.island??null,s.poured?1:0,s.solid??null]);
  // ---- an island's shorts
  // An island of two nets or more reports one short per pair of its nets that touch, at their least
  // contact (witness order: the same whatever order the contacts were found in), and one per run of
  // copper of no net (its objects in contact) that joins nets that neither contacts nor a lesser run
  // join, naming its least object. An island of n nets of which p pairs touch reports p shorts and at
  // most n - 1 runs, however many objects each contact or run has.
  //   names     the island's nets, sorted
  //   pairs     pair key (pairKey) -> the least contact of those two nets
  //   netless() the island's runs of copper of no net that touch two nets or more: [{e: the run's least
  //             entity (order), nets: Set}] (read only when some of the island's nets touch no other)
  //   named()   the island's entities of a net (read only when no two of its nets touch)
  // Returns the island's state: {names, pairs: key -> {pair, row}, bridges: [{e, nets, row}], loose: a
  // short of the nets nothing above joins (copper of no net the island's contacts do not show: none
  // expected), island: the pair of entities the island's legacy short named, rows: every row}.
  const pairKey=(a,b)=>a<b?a+"\u0000"+b:b+"\u0000"+a;
  function shortState(names,pairs,netless,named,fsOf){
    let least=null;
    for(const pair of pairs.values())if(!least||lessPair(pair,least))least=pair;
    const island=least||ends(named());
    const S={names,pairs:new Map(),bridges:[],loose:null,island,rows:[]};
    for(const [k,pair] of pairs){const row=shortRow(pair[0].net<pair[1].net?[pair[0].net,pair[1].net]:[pair[1].net,pair[0].net],pair,true,fsOf,island);S.pairs.set(k,{pair,row});S.rows.push(row);}
    // The nets the contacts join: one group each; runs of copper of no net join groups.
    if(pairs.size<names.length-1||names.length>2){
      const at=new Map(names.map((n,k)=>[n,k])),u=sets(names.length);let groups=names.length;
      for(const pair of pairs.values())if(u.join(at.get(pair[0].net),at.get(pair[1].net)))groups--;
      if(groups>1){
        // The runs in order, each that joins groups no contact nor lesser run joined: at most one fewer
        // than the island's nets, however many runs touch them.
        const runs=netless().map(c=>({e:c.e,nets:[...c.nets].sort(cmp),poured:!!c.poured,solid:c.solid||null})).sort((a,b)=>order(a.e,b.e));
        for(const c of runs){
          if(groups===1)break;
          let joins=false;for(const n of c.nets)if(u.join(at.get(c.nets[0]),at.get(n))){groups--;joins=true;}
          if(!joins)continue;
          const row=bridgeRow(c.nets,c.e,island,c.poured,c.solid);S.bridges.push({e:c.e,nets:c.nets,solid:c.solid,row});S.rows.push(row);
        }
        if(groups>1){const pair=ends(named());S.loose={pair,row:shortRow(names,pair,false,null,island)};S.rows.push(S.loose.row);}
      }
    }
    return S;
  }
  // The rows of an island's state again, with its entities as they are now (each named one replaced in
  // place: an entity with the same contacts), or null when no row names one of `swapped`
  // (Map old entity -> new).
  function restate(S,swapped,fsOf){
    const now=e=>swapped.get(e)||e,hit=p=>swapped.has(p[0])||swapped.has(p[1]);
    let named=hit(S.island);
    for(const s of S.pairs.values())if(hit(s.pair)){named=true;break;}
    for(const b of S.bridges)if(swapped.has(b.e)||b.solid?.some(s=>swapped.has(s.e)))named=true;
    if(S.loose&&hit(S.loose.pair))named=true;
    if(!named)return null;
    const island=S.island.map(now),out={...S,pairs:new Map(),bridges:[],loose:null,island,rows:[]};
    for(const [k,s] of S.pairs){const pair=s.pair.map(now);out.pairs.set(k,{pair,row:shortRow(s.row.nets,pair,true,fsOf,island)});}
    for(const b of S.bridges){const e=now(b.e),solid=b.solid?b.solid.map(s=>({e:now(s.e),nets:s.nets})):null;out.bridges.push({e,nets:b.nets,solid,row:bridgeRow(b.nets,e,island,b.row.poured,solid)});}
    if(S.loose){const pair=S.loose.pair.map(now);out.loose={pair,row:shortRow(S.names,pair,false,null,island)};}
    for(const s of out.pairs.values())out.rows.push(s.row);
    for(const b of out.bridges)out.rows.push(b.row);
    if(out.loose)out.rows.push(out.loose.row);
    return out;
  }
  function sets(n){
    const parent=Array.from({length:n},(_,i)=>i),sizes=parent.map(()=>1);
    function root(i){while(i!==parent[i]){parent[i]=parent[parent[i]];i=parent[i];}return i;}
    function join(i,j){i=root(i);j=root(j);if(i===j)return false;if(sizes[i]<sizes[j])[i,j]=[j,i];parent[j]=i;sizes[i]+=sizes[j];return true;}
    return {root,join};
  }
  /** @returns {[number, number] | null} */
  function copperSpan(i,parent,layer=WaffleLayers.padLayer(parent,i)){
    if(i.kind==="via"){
      if(!i.fromLayer&&!i.toLayer)return WaffleLayers.copperSpan(null);
      if(i.fromLayer!==i.toLayer)return WaffleLayers.copperSpan(i);
      layer=i.fromLayer; // Same-endpoint vias retain their single contact plane.
    }
    if(layer==="Multi")return i.kind==="pad"&&i.drill>0&&i.plated!==false?WaffleLayers.copperSpan(null):null;
    const n=WaffleLayers.index(layer);return n<0?null:[n,n];
  }
  // A filled region's convex pieces, packed in one array: [count, start of each piece and the end of
  // the last (indices into the array), then each piece's corners as x, y]. A piece is read through a
  // view {xy, i0, i1, radius} (corners xy[i0..i1), two numbers each), which support(), farthest() and
  // inBore() take as they take a core of points.
  function packPieces(pieces){
    let corners=0;for(const p of pieces)corners+=p.length;
    const count=pieces.length,xy=new Float64Array(2+count+2*corners);
    xy[0]=count;let o=2+count;
    for(let k=0;k<count;k++){xy[1+k]=o;for(const q of pieces[k]){xy[o++]=q[0];xy[o++]=q[1];}}
    xy[1+count]=o;
    return xy;
  }
  const view=()=>({xy:null,i0:0,i1:0,radius:0});
  const pieceView=(flat,k,radius,v)=>{v.xy=flat;v.i0=flat[1+k];v.i1=flat[2+k];v.radius=radius;return v;};
  // A view's box, as boxOf gives a core's: its extreme corners less or plus the radius.
  function viewBox(v,out){
    const xy=v.xy,r=v.radius;let x0=xy[v.i0],y0=xy[v.i0+1],x1=x0,y1=y0,ok=Number.isFinite(x0)&&Number.isFinite(y0);
    for(let i=v.i0+2;ok&&i<v.i1;i+=2){const x=xy[i],y=xy[i+1];if(!Number.isFinite(x)||!Number.isFinite(y)){ok=false;break;}if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
    if(ok){out[0]=x0+r*-1;out[1]=y0+r*-1;out[2]=x1+r;out[3]=y1+r;}
    else{out[0]=support(v,[-1,0])[0];out[1]=support(v,[0,-1])[1];out[2]=support(v,[1,0])[0];out[3]=support(v,[0,1])[1];}
    return out;
  }
  // One array per copper span, shared by every entity on it (nothing changes a span in place).
  const spans=new Map();
  function shared(span){
    if(!span||!Number.isInteger(span[0])||!Number.isInteger(span[1])||span.length!==2)return span;
    const k=span[0]*65536+span[1];let s=spans.get(k);
    if(!s){if(spans.size>4096)spans.clear();spans.set(k,s=[span[0],span[1]]);}
    return s;
  }
  function support(shape,d) {
    const len=Math.hypot(...d)||1;
    if(shape.xy){
      const xy=shape.xy;let best=shape.i0,score=xy[best]*d[0]+xy[best+1]*d[1];
      for(let i=best+2;i<shape.i1;i+=2){const next=xy[i]*d[0]+xy[i+1]*d[1];if(next>score){best=i;score=next;}}
      return [xy[best]+shape.radius*d[0]/len,xy[best+1]+shape.radius*d[1]/len];
    }
    if(shape.ellipse){
      const {a,b,c,s}=shape.ellipse,dx=c*d[0]+s*d[1],dy=-s*d[0]+c*d[1],den=Math.hypot(a*dx,b*dy)||1;
      const x=a*a*dx/den,y=b*b*dy/den;
      return [shape.center[0]+c*x-s*y,shape.center[1]+s*x+c*y];
    }
    let best=shape.core[0],score=dot(best,d);
    for(let i=1;i<shape.core.length;i++){const next=dot(shape.core[i],d);if(next>score){best=shape.core[i];score=next;}}
    return [best[0]+shape.radius*d[0]/len,best[1]+shape.radius*d[1]/len];
  }
  function edgeClosest(a,b){
    const delta=sub(b,a),den=dot(delta,delta),u=den?-dot(a,delta)/den:0;
    if(u<=0)return {p:a,points:[a]};if(u>=1)return {p:b,points:[b]};
    return {p:[a[0]+delta[0]*u,a[1]+delta[1]*u],points:[a,b]};
  }
  function closest(points){
    if(points.length===2)return edgeClosest(points[0],points[1]);
    const [a,b,c]=points,ab=cross(a,b),bc=cross(b,c),ca=cross(c,a);
    if(cross(sub(b,a),sub(c,a))!==0 && ((ab>=0&&bc>=0&&ca>=0)||(ab<=0&&bc<=0&&ca<=0)))return {p:[0,0],points};
    const options=[edgeClosest(a,b),edgeClosest(b,c),edgeClosest(c,a)];
    return options.reduce((best,x)=>dot(x.p,x.p)<dot(best.p,best.p)?x:best);
  }
  // Support points in the Minkowski difference handle circles, true ellipses,
  // capsules, rotated polygons and the canvas's rounded rectangle radius.
  function outerContact(a,b){
    const difference=d=>sub(support(a,d),support(b,[-d[0],-d[1]]));
    const p=difference([1,0]);let current={p,points:[p]};
    for(let loop=0;loop<80;loop++){
      const v=current.p,length=Math.hypot(...v);if(length<=EPS)return true;
      const w=difference([-v[0]/length,-v[1]/length]);
      if(dot(v,w)/length>EPS)return false; // Separating support plane.
      if(current.points.some(q=>dist2(q,w)<1e-22))return length<=EPS;
      current=closest([...current.points,w]);
    }
    return Math.hypot(...current.p)<=EPS;
  }
  // Exact maximum radial extent for a rotated ellipse relative to a hole.
  // In the reflected first quadrant the stationary condition is monotonic.
  function farthest(shape,center){
    if(shape.xy){
      let maximum=0;const xy=shape.xy;for(let i=shape.i0;i<shape.i1;i+=2)maximum=Math.max(maximum,(xy[i]-center[0])**2+(xy[i+1]-center[1])**2);
      return Math.sqrt(maximum)+shape.radius;
    }
    if(!shape.ellipse){
      let maximum=0;for(const p of shape.core)maximum=Math.max(maximum,dist2(p,center));
      return Math.sqrt(maximum)+shape.radius;
    }
    const {a,b,c,s}=shape.ellipse,[dx,dy]=sub(shape.center,center);
    const x=Math.abs(c*dx+s*dy),y=Math.abs(-s*dx+c*dy);
    let lo=0,hi=Math.PI/2;
    for(let i=0;i<52;i++){const t=(lo+hi)/2,si=Math.sin(t),co=Math.cos(t);
      if(b*y*co-a*x*si+(b*b-a*a)*co*si>0)lo=t;else hi=t;}
    const t=(lo+hi)/2;return Math.max(Math.hypot(x+a,y), Math.hypot(x,y+b), Math.hypot(x+a*Math.cos(t),y+b*Math.sin(t)));
  }
  function inBore(owner,shape){
    if(!owner.hole)return false;
    const limit=owner.hole-EPS;
    if(!owner.slot)return farthest(shape,owner.center)<limit;
    const [a,b]=owner.slot;
    if(shape.xy){for(let i=shape.i0;i<shape.i1;i+=2)if(!(A.nearSegment([shape.xy[i],shape.xy[i+1]],a,b)+shape.radius<limit))return false;return true;}
    if(!shape.ellipse)return shape.core.every(p=>A.nearSegment(p,a,b)+shape.radius<limit);
    const {a:rx,b:ry,c,s}=shape.ellipse;
    const tolerance=Math.max(EPS,Math.max(rx,ry)*1e-7);
    const boundary=WaffleGeometryCurves.flatten([{kind:"ellipseArc",center:shape.center,
      cosineAxis:[rx*c,rx*s],sineAxis:[-ry*s,ry*c],start:0,sweep:360}],tolerance);
    // The capsule is convex. Reserve the curve projection error at its boundary.
    return boundary.every(p=>A.nearSegment(p,a,b)<limit-tolerance);
  }
  // (views of the pieces of the two sides, and their boxes: contact() never meets pieces below pieces)
  const sideA=view(),sideB=view(),boxA=new Float64Array(4),boxB=new Float64Array(4);
  const pieceCount=s=>s.flat?s.flat[0]:s.pieces?s.pieces.length:1;
  function pieceAt(s,k,v,out){
    if(s.flat){pieceView(s.flat,k,s.radius,v);viewBox(v,out);return v;}
    const p=s.pieces?s.pieces[k]:s;
    if(p.box){out[0]=p.box[0];out[1]=p.box[1];out[2]=p.box[2];out[3]=p.box[3];}else out[0]=NaN;
    return p;
  }
  function pieceOnly(s,k,v){
    if(s.flat)return pieceView(s.flat,k,s.radius,v);
    return s.pieces?s.pieces[k]:s;
  }
  const finiteBox=b=>Number.isFinite(b[0])&&Number.isFinite(b[1])&&Number.isFinite(b[2])&&Number.isFinite(b[3]);
  function pieceBox(s,k,v,out){const p=pieceAt(s,k,v,out);if(!(out[0]===out[0]))shapeBox(p,out);return p;}
  function shapeBox(s,out){
    if(s.box){out[0]=s.box[0];out[1]=s.box[1];out[2]=s.box[2];out[3]=s.box[3];return out;}
    if(s.xy)return viewBox(s,out);
    const c=s.core,r=s.radius||0;
    if(!s.ellipse&&c?.length){
      let x0=c[0][0],y0=c[0][1],x1=x0,y1=y0,ok=Number.isFinite(x0)&&Number.isFinite(y0);
      for(let k=1;ok&&k<c.length;k++){const x=c[k][0],y=c[k][1];if(!Number.isFinite(x)||!Number.isFinite(y)){ok=false;break;}if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
      if(ok){out[0]=x0-r;out[1]=y0-r;out[2]=x1+r;out[3]=y1+r;return out;}
    }
    out[0]=support(s,[-1,0])[0];out[1]=support(s,[0,-1])[1];out[2]=support(s,[1,0])[0];out[3]=support(s,[0,1])[1];
    return out;
  }
  // Compact flat binary BVH for multi-piece copper regions and multi-edge cutout rims:
  // O(log M + K) per test against a track/pad and O(log M + K) dual-tree traversal for region-region pairs.
  const BVH_MIN=16,BVH_LEAF=4,bvhCache=new WeakMap();
  function nthIndex(order,vals,lo,hi,target){
    while(hi-lo>1){
      const mid=(lo+hi)>>1,a=vals[order[lo]],b=vals[order[mid]],c=vals[order[hi-1]];
      const pv=a<=b?(b<=c?b:a<=c?c:a):(a<=c?a:b<=c?c:b);
      let lt=lo,i=lo,gt=hi-1;
      while(i<=gt){
        const v=vals[order[i]];
        if(v<pv){const t=order[lt];order[lt]=order[i];order[i]=t;lt++;i++;}
        else if(v>pv){const t=order[i];order[i]=order[gt];order[gt]=t;gt--;}
        else i++;
      }
      if(target<lt)hi=lt;else if(target>gt)lo=gt+1;else return;
    }
  }
  function buildBvh(boxes,n){
    const order=new Int32Array(n),cx=new Float64Array(n),cy=new Float64Array(n);
    for(let i=0;i<n;i++){
      const o=4*i,x0=boxes[o],y0=boxes[o+1],x1=boxes[o+2],y1=boxes[o+3];
      if(!(Number.isFinite(x0)&&Number.isFinite(y0)&&Number.isFinite(x1)&&Number.isFinite(y1)))return null;
      order[i]=i;cx[i]=0.5*x0+0.5*x1;cy[i]=0.5*y0+0.5*y1;
    }
    const nBox=new Float64Array(4*n),nLeft=new Int32Array(n),nRight=new Int32Array(n);
    let nodeCount=0;
    function make(lo,hi){
      const ni=nodeCount++,o=4*ni;
      if(hi-lo<=BVH_LEAF){
        let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        for(let t=lo;t<hi;t++){
          const bo=4*order[t];
          if(boxes[bo]<x0)x0=boxes[bo];if(boxes[bo+1]<y0)y0=boxes[bo+1];
          if(boxes[bo+2]>x1)x1=boxes[bo+2];if(boxes[bo+3]>y1)y1=boxes[bo+3];
        }
        nBox[o]=x0;nBox[o+1]=y0;nBox[o+2]=x1;nBox[o+3]=y1;
        nLeft[ni]=~lo;nRight[ni]=hi;
        return ni;
      }
      let cx0=Infinity,cy0=Infinity,cx1=-Infinity,cy1=-Infinity;
      for(let t=lo;t<hi;t++){
        const k=order[t],vx=cx[k],vy=cy[k];
        if(vx<cx0)cx0=vx;if(vx>cx1)cx1=vx;if(vy<cy0)cy0=vy;if(vy>cy1)cy1=vy;
      }
      const mid=(lo+hi)>>1;
      nthIndex(order,cx1-cx0>=cy1-cy0?cx:cy,lo,hi,mid);
      const l=make(lo,mid),r=make(mid,hi),lo4=4*l,ro4=4*r;
      nBox[o]=nBox[lo4]<nBox[ro4]?nBox[lo4]:nBox[ro4];
      nBox[o+1]=nBox[lo4+1]<nBox[ro4+1]?nBox[lo4+1]:nBox[ro4+1];
      nBox[o+2]=nBox[lo4+2]>nBox[ro4+2]?nBox[lo4+2]:nBox[ro4+2];
      nBox[o+3]=nBox[lo4+3]>nBox[ro4+3]?nBox[lo4+3]:nBox[ro4+3];
      nLeft[ni]=l;nRight[ni]=r;
      return ni;
    }
    make(0,n);
    return {boxes,order,nBox:nBox.subarray(0,4*nodeCount),nLeft:nLeft.subarray(0,nodeCount),nRight:nRight.subarray(0,nodeCount)};
  }
  const bvhTmpView=view(),bvhTmpBox=new Float64Array(4);
  function pieceBvh(s){
    const key=s.flat||s.pieces;
    if(!key)return null;
    const hit=bvhCache.get(key);
    if(hit&&Object.is(hit.r,s.radius))return hit.bvh;
    const n=pieceCount(s),boxes=new Float64Array(4*n);
    for(let i=0;i<n;i++){
      pieceBox(s,i,bvhTmpView,bvhTmpBox);
      boxes[4*i]=bvhTmpBox[0];boxes[4*i+1]=bvhTmpBox[1];boxes[4*i+2]=bvhTmpBox[2];boxes[4*i+3]=bvhTmpBox[3];
    }
    const bvh=buildBvh(boxes,n);
    bvhCache.set(key,{r:s.radius,bvh});
    return bvh;
  }
  function rimBvh(region){
    const rim=region.rim;
    const hit=bvhCache.get(rim);
    if(hit!==undefined)return hit;
    const n=rim.length,boxes=new Float64Array(4*n);
    for(let i=0;i<n;i++){
      const e=rim[i],a=e.core[0],b=e.core[1],r=e.radius||0,ax=a[0],ay=a[1],bx=b[0],by=b[1];
      if(!(Number.isFinite(ax)&&Number.isFinite(ay)&&Number.isFinite(bx)&&Number.isFinite(by)&&Number.isFinite(r))){bvhCache.set(rim,null);return null;}
      boxes[4*i]=(ax<bx?ax:bx)-r;boxes[4*i+1]=(ay<by?ay:by)-r;
      boxes[4*i+2]=(ax>bx?ax:bx)+r;boxes[4*i+3]=(ay>by?ay:by)+r;
    }
    const bvh=buildBvh(boxes,n);
    bvhCache.set(rim,bvh);
    return bvh;
  }
  function bvhQueryBox(bvh,qx0,qy0,qx1,qy1,visit){
    const {boxes,order,nBox,nLeft,nRight}=bvh,stack=[0];
    while(stack.length){
      const ni=stack.pop(),o=4*ni;
      if(nBox[o]>qx1+EPS||qx0>nBox[o+2]+EPS||nBox[o+1]>qy1+EPS||qy0>nBox[o+3]+EPS)continue;
      const l=nLeft[ni];
      if(l<0){
        for(let t=~l,hi=nRight[ni];t<hi;t++){
          const k=order[t],bo=4*k;
          if(boxes[bo]>qx1+EPS||qx0>boxes[bo+2]+EPS||boxes[bo+1]>qy1+EPS||qy0>boxes[bo+3]+EPS)continue;
          if(visit(k))return true;
        }
      }else{stack.push(nRight[ni],l);}
    }
    return false;
  }
  function bvhQueryPair(ba,bb,visit){
    const {boxes:bA,order:oA,nBox:nbA,nLeft:nlA,nRight:nrA}=ba;
    const {boxes:bB,order:oB,nBox:nbB,nLeft:nlB,nRight:nrB}=bb;
    const stack=[0,0];
    while(stack.length){
      const ib=stack.pop(),ia=stack.pop(),oa=4*ia,ob=4*ib;
      if(nbA[oa]>nbB[ob+2]+EPS||nbB[ob]>nbA[oa+2]+EPS||nbA[oa+1]>nbB[ob+3]+EPS||nbB[ob+1]>nbA[oa+3]+EPS)continue;
      const la=nlA[ia],lb=nlB[ib];
      if(la<0&&lb<0){
        for(let ta=~la,ha=nrA[ia];ta<ha;ta++){
          const i=oA[ta],i4=4*i,ax0=bA[i4],ay0=bA[i4+1],ax1=bA[i4+2],ay1=bA[i4+3];
          for(let tb=~lb,hb=nrB[ib];tb<hb;tb++){
            const j=oB[tb],j4=4*j;
            if(ax0>bB[j4+2]+EPS||bB[j4]>ax1+EPS||ay0>bB[j4+3]+EPS||bB[j4+1]>ay1+EPS)continue;
            if(visit(i,j))return true;
          }
        }
      }else if(la<0){
        stack.push(ia,nrB[ib],ia,lb);
      }else if(lb<0){
        stack.push(nrA[ia],ib,la,ib);
      }else if((nbA[oa+2]-nbA[oa])+(nbA[oa+3]-nbA[oa+1])>=(nbB[ob+2]-nbB[ob])+(nbB[ob+3]-nbB[ob+1])){
        stack.push(nrA[ia],ib,la,ib);
      }else{
        stack.push(ia,nrB[ib],ia,lb);
      }
    }
    return false;
  }
  const polyContains=(poly,p)=>globalThis.WaffleBoardShape?.polyContains?WaffleBoardShape.polyContains(poly,p):WaffleGeometry.inRing(p,poly);
  function touches(a,b){
    if(a.pieces||b.pieces||a.flat||b.flat){
      const na=pieceCount(a),nb=pieceCount(b);
      if(na>=BVH_MIN||nb>=BVH_MIN){
        const ba=na>=BVH_MIN?pieceBvh(a):null,bb=nb>=BVH_MIN?pieceBvh(b):null;
        if(ba&&bb)return bvhQueryPair(ba,bb,(i,j)=>touches(pieceOnly(a,i,sideA),pieceOnly(b,j,sideB)));
        if(ba){
          for(let j=0;j<nb;j++){
            const q=pieceBox(b,j,sideB,boxB);
            if(finiteBox(boxB)){if(bvhQueryBox(ba,boxB[0],boxB[1],boxB[2],boxB[3],i=>touches(pieceOnly(a,i,sideA),q)))return true;}
            else for(let i=0;i<na;i++)if(touches(pieceOnly(a,i,sideA),q))return true;
          }
          return false;
        }
        if(bb){
          for(let i=0;i<na;i++){
            const p=pieceBox(a,i,sideA,boxA);
            if(finiteBox(boxA)){if(bvhQueryBox(bb,boxA[0],boxA[1],boxA[2],boxA[3],j=>touches(p,pieceOnly(b,j,sideB))))return true;}
            else for(let j=0;j<nb;j++)if(touches(p,pieceOnly(b,j,sideB)))return true;
          }
          return false;
        }
      }
      for(let i=0;i<na;i++){
        const p=pieceAt(a,i,sideA,boxA);
        for(let j=0;j<nb;j++){
          const q=pieceAt(b,j,sideB,boxB);
          if(boxA[0]===boxA[0]&&boxB[0]===boxB[0]&&(boxA[0]>boxB[2]+EPS||boxB[0]>boxA[2]+EPS||boxA[1]>boxB[3]+EPS||boxB[1]>boxA[3]+EPS))continue;
          if(touches(p,q))return true;
        }
      }
      return false;
    }
    if(a.rim||b.rim){
      const [region,other]=a.rim?[a,b]:[b,a];
      if(other.rim&&region.rim.length>=BVH_MIN&&other.rim.length>=BVH_MIN){
        const ba=rimBvh(region),bb=rimBvh(other);
        if(ba&&bb){if(bvhQueryPair(ba,bb,(i,j)=>touches(region.rim[i],other.rim[j])))return true;}
        else if(region.rim.some(edge=>touches(edge,other)))return true;
      }else if(region.rim.length>=BVH_MIN){
        const br=rimBvh(region);
        shapeBox(other,boxB);
        if(br&&finiteBox(boxB)){if(bvhQueryBox(br,boxB[0],boxB[1],boxB[2],boxB[3],k=>touches(region.rim[k],other)))return true;}
        else if(region.rim.some(edge=>touches(edge,other)))return true;
      }else if(region.rim.some(edge=>touches(edge,other)))return true;
      const point=other.rim?other.core[0]:support(other,[1,0]);
      if(polyContains(region.core,point)&&!region.cutouts.some(loop=>polyContains(loop,point)))return true;
      if(other.rim){const q=region.core[0];return polyContains(other.core,q)&&!other.cutouts.some(loop=>polyContains(loop,q));}
      return false;
    }
    if(!outerContact(a,b))return false;
    if(inBore(a,b)||inBore(b,a))return false;
    return true;
  }
  // Two features in contact: their copper touches, or one is a stretch of track that the other's drill of its own net takes
  // away whole. Nothing is left of that to connect.
  const drilledAway=(h,t)=>t.e?.kind==="track"&&!!t.e.net&&t.e.net===h.e?.net&&(h.pieces||[h]).some(p=>inBore(p,t));
  const contact=(a,b)=>touches(a,b)||drilledAway(a,b)||drilledAway(b,a);
  // ---- where two touching features meet: a short's marker
  // A convex shape's core as corners (a view's, its core, or an ellipse's centre) and its reach from
  // the core toward direction d (its radius, or an ellipse's radius along d).
  function cornersOf(s){
    if(s.xy){const out=[];for(let i=s.i0;i<s.i1;i+=2)out.push([s.xy[i],s.xy[i+1]]);return out;}
    return s.ellipse?[s.center]:s.core;
  }
  function reach(s,d){
    if(!s.ellipse)return s.radius||0;
    const {a,b,c,s:n}=s.ellipse,len=Math.hypot(d[0],d[1]);
    if(!len)return Math.min(a,b);
    return 1/Math.hypot((c*d[0]+n*d[1])/len/a,(-n*d[0]+c*d[1])/len/b);
  }
  // The closest points of two segments (either may be a point), and their squared distance.
  function segmentPoints(p1,q1,p2,q2){
    const d1=sub(q1,p1),d2=sub(q2,p2),r=sub(p1,p2),a=dot(d1,d1),e=dot(d2,d2),f=dot(d2,r),clamp=x=>x<0?0:x>1?1:x;
    let s=0,t=0;
    if(a<=1e-24){if(e>1e-24)t=clamp(f/e);}
    else{
      const c=dot(d1,r);
      if(e<=1e-24)s=clamp(-c/a);
      else{
        const b=dot(d1,d2),den=a*e-b*b;
        s=den>0?clamp((b*f-c*e)/den):0;t=(b*s+f)/e;
        if(t<0){t=0;s=clamp(-c/a);}else if(t>1){t=1;s=clamp((b-c)/a);}
      }
    }
    const x=[p1[0]+d1[0]*s,p1[1]+d1[1]*s],y=[p2[0]+d2[0]*t,p2[1]+d2[1]*t];
    return [x,y,dist2(x,y)];
  }
  function insideConvex(poly,p){
    let pos=false,neg=false;
    for(let n=0;n<poly.length;n++){const o=cross(sub(poly[(n+1)%poly.length],poly[n]),sub(p,poly[n]));if(o>0)pos=true;else if(o<0)neg=true;if(pos&&neg)return false;}
    return true;
  }
  // The closest points of two convex cores (corner lists of one point, a segment or a polygon): a
  // point of both when they meet.
  function closestCores(P,Q){
    if(Q.length>=3)for(const p of P)if(insideConvex(Q,p))return [p,p,0];
    if(P.length>=3)for(const q of Q)if(insideConvex(P,q))return [q,q,0];
    const edges=L=>L.length<3?[[L[0],L[L.length-1]]]:L.map((p,n)=>[p,L[(n+1)%L.length]]);
    let best=null;
    for(const [a,b] of edges(P))for(const [c,d] of edges(Q)){const m=segmentPoints(a,b,c,d);if(!best||m[2]<best[2])best=m;}
    return best;
  }
  // Where two convex shapes that touch meet: a point of both cores when they cross, else the point
  // between the closest points of their cores that is as far from each as its reach allows (inside both
  // shapes when they overlap). A region with cutouts meets through its first edge that touches, else
  // at the point of the other shape found inside it.
  function meet(p,q){
    if(p.rim||q.rim){
      const [region,other]=p.rim?[p,q]:[q,p];
      if(region.rim.length>=BVH_MIN){
        const br=rimBvh(region);
        shapeBox(other,meetBoxB);
        if(br&&finiteBox(meetBoxB)){
          const hits=[];
          bvhQueryBox(br,meetBoxB[0],meetBoxB[1],meetBoxB[2],meetBoxB[3],k=>{hits.push(k);return false;});
          hits.sort((a,b)=>a-b);
          for(const k of hits)if(contact(region.rim[k],other))return meet(region.rim[k],other);
          return other.rim?[...other.core[0]]:support(other,[1,0]);
        }
      }
      for(const edge of region.rim)if(contact(edge,other))return meet(edge,other);
      return other.rim?[...other.core[0]]:support(other,[1,0]);
    }
    const [x,y,d]=closestCores(cornersOf(p),cornersOf(q));
    if(!(d>0))return [x[0],x[1]];
    const dir=sub(y,x),ra=reach(p,dir),rb=reach(q,[-dir[0],-dir[1]]),t=ra+rb>0?Math.min(1,ra/(ra+rb)):.5;
    return [x[0]+dir[0]*t,x[1]+dir[1]*t];
  }
  // (views of the pieces of the two features, apart from contact()'s)
  const meetA=view(),meetB=view(),meetBoxA=new Float64Array(4),meetBoxB=new Float64Array(4);
  function contactPoint(f,g){
    const na=pieceCount(f),nb=pieceCount(g);
    if(na>=BVH_MIN||nb>=BVH_MIN){
      const ba=na>=BVH_MIN?pieceBvh(f):null,bb=nb>=BVH_MIN?pieceBvh(g):null;
      if(ba&&bb){
        const hits=[];
        bvhQueryPair(ba,bb,(i,j)=>{hits.push([i,j]);return false;});
        hits.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
        for(const [i,j] of hits){const p=pieceOnly(f,i,meetA),q=pieceOnly(g,j,meetB);if(contact(p,q))return meet(p,q);}
        return null;
      }
      if(ba){
        const hits=[];
        for(let j=0;j<nb;j++){
          pieceBox(g,j,meetB,meetBoxB);
          if(finiteBox(meetBoxB))bvhQueryBox(ba,meetBoxB[0],meetBoxB[1],meetBoxB[2],meetBoxB[3],i=>{hits.push([i,j]);return false;});
          else for(let i=0;i<na;i++)hits.push([i,j]);
        }
        hits.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
        for(const [i,j] of hits){const p=pieceOnly(f,i,meetA),q=pieceOnly(g,j,meetB);if(contact(p,q))return meet(p,q);}
        return null;
      }
      if(bb){
        for(let i=0;i<na;i++){
          const p=pieceBox(f,i,meetA,meetBoxA);
          if(finiteBox(meetBoxA)){
            const hits=[];
            bvhQueryBox(bb,meetBoxA[0],meetBoxA[1],meetBoxA[2],meetBoxA[3],j=>{hits.push(j);return false;});
            hits.sort((a,b)=>a-b);
            for(const j of hits){const q=pieceOnly(g,j,meetB);if(contact(p,q))return meet(p,q);}
          }else for(let j=0;j<nb;j++){const q=pieceOnly(g,j,meetB);if(contact(p,q))return meet(p,q);}
        }
        return null;
      }
    }
    for(let i=0;i<na;i++){
      const p=pieceAt(f,i,meetA,meetBoxA);
      for(let j=0;j<nb;j++){
        const q=pieceAt(g,j,meetB,meetBoxB);
        if(meetBoxA[0]===meetBoxA[0]&&meetBoxB[0]===meetBoxB[0]&&(meetBoxA[0]>meetBoxB[2]+EPS||meetBoxB[0]>meetBoxA[2]+EPS||meetBoxA[1]>meetBoxB[3]+EPS||meetBoxB[1]>meetBoxA[3]+EPS))continue;
        if(contact(p,q))return meet(p,q);
      }
    }
    return null;
  }
  // Where two entities in contact meet: their first features that touch (each entity's features in the
  // order the builder makes them; fsOf gives them), at their point of contact. null when none touch.
  function contactAt(a,b,fsOf){
    const others=fsOf(b);
    for(const f of fsOf(a))for(const g of others){
      if(f.box[0]>g.box[2]+EPS||g.box[0]>f.box[2]+EPS||f.box[1]>g.box[3]+EPS||g.box[1]>f.box[3]+EPS||f.layers[1]<g.layers[0]||g.layers[1]<f.layers[0])continue;
      if(contact(f,g))return contactPoint(f,g);
    }
    return null;
  }
  // Convex pieces covering a simple polygon: itself when convex, else ear-clipped
  // triangles; null when the outline is not simple (rules.js has the same helper).
  function isConvex(pts){
    let pos=false,neg=false;
    for(let n=0;n<pts.length;n++){const o=cross(sub(pts[(n+1)%pts.length],pts[n]),sub(pts[(n+2)%pts.length],pts[n]));if(o>1e-12)pos=true;else if(o< -1e-12)neg=true;}
    return !(pos&&neg);
  }
  function fillPieces(points){
    let pts=points.filter((p,n)=>!n||dist2(p,points[n-1])>1e-18);
    if(pts.length>3&&dist2(pts[0],pts.at(-1))<=1e-18)pts=pts.slice(0,-1);
    if(pts.length<3)return null;
    const orient=(a,b,c)=>cross(sub(b,a),sub(c,a));
    let area=0,pos=false,neg=false;
    for(let n=0;n<pts.length;n++){const a=pts[n],b=pts[(n+1)%pts.length],c=pts[(n+2)%pts.length];area+=cross(a,b);const o=orient(a,b,c);if(o>1e-12)pos=true;else if(o< -1e-12)neg=true;}
    if(!(Math.abs(area)>1e-12))return null;
    if(!(pos&&neg))return [pts];
    const triangles=A.triangulateRing(pts,area,"complete");
    return triangles && A.mergeConvex(triangles,isConvex);
  }
  function padGeometry(p,parent,layer){
    const L=WaffleResolvedLand,land=L.geometry(p,layer);
    if(!land||land.holeOnly)return null;
    const {at:center,angle,mirror}=L.place(land,parent),hole=(p.drill||0)/2;
    const bore={center,hole};
    if(hole>0&&p.kind==="pad"&&p.slotLength>p.drill){
      const local=A.drillCore(p,[p.x,p.y],p.angle||0);
      bore.slot=parent?local.map(q=>A.world(q,parent)):local;
    }
    if(land.shape==="ellipse")return {...bore,ellipse:{a:land.w/2,b:land.h/2,c:Math.cos(A.rad(angle)),s:Math.sin(A.rad(angle))}};
    const {core,r:radius}=L.core(land,center,angle,mirror);
    if(land.shape==="custom"){
      const pieces=fillPieces(core);
      return pieces?{pieces:pieces.map(core=>({...bore,core,radius})),center}:null;
    }
    return {...bore,core,radius};
  }
  // A net's islands as the ratsnest's terminals, when the net has lands of unplated pads (entity.pin).
  // The lands of one pad are one terminal, like a pin: no copper joins them (no barrel, so they stay apart
  // for shorts), and the ratsnest never asks for a zero-length join between them; reaching the pad on
  // any layer reaches it. A terminal of nothing but such lands is optional: nothing plates the hole to a
  // pin and pours keep clear of it (polygon-pour.js), so the ratsnest asks for it only through copper
  // of its net that touches it. A net of optional terminals only keeps its first as its one island.
  function terminals(islands){
    const first=new Map(),join=sets(islands.length);let merged=false;
    islands.forEach((members,k)=>{for(const e of members)if(e.pin){const j=first.get(e.pin);if(j==null)first.set(e.pin,k);else if(join.join(j,k))merged=true;}});
    let out=islands;
    if(merged){
      const by=new Map();out=[];
      islands.forEach((members,k)=>{const r=join.root(k);let g=by.get(r);if(!g){by.set(r,g=[]);out.push(g);}for(const e of members)g.push(e);});
    }
    const wanted=out.filter(members=>members.some(e=>!e.pin));
    return wanted.length===out.length?out:wanted.length?wanted:out.slice(0,1);
  }
  function airwireEdges(islands,net) {
    if(islands.length<2)return [];
    // Anchors of each island (its pads when it has any); n is the point's slot in rootOf.
    const all=[];
    islands.forEach((group,index)=>{
      const pads=group.filter(e=>e.kind==="pad");
      for(const e of pads.length?pads:group)for(const a of e.anchors)all.push({at:a.at,id:a.id,label:a.label,key:a.key,index,n:all.length});
    });
    const group=sets(islands.length),out=[],rootOf=new Int32Array(all.length);
    function tree(points){
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity; // A.bounds of the anchors, without the copy
      for(const {at:[x,y]} of points){if(!Number.isFinite(x)||!Number.isFinite(y))continue;x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);}
      const b=x0===Infinity?null:[x0,y0,x1,y1];
      const node={box:b,root:-1};
      if(points.length<=12){node.points=points;return node;}
      const axis=b[2]-b[0]>=b[3]-b[1]?0:1;
      points.sort((a,c)=>a.at[axis]-c.at[axis]||compareKey(a,c));
      const mid=points.length>>1;node.left=tree(points.slice(0,mid));node.right=tree(points.slice(mid));return node;
    }
    const kd=tree([...all]);
    function mark(n){
      if(n.points){const first=rootOf[n.points[0].n];n.root=n.points.every(p=>rootOf[p.n]===first)?first:-1;}
      else {const a=mark(n.left),b=mark(n.right);n.root=a===b?a:-1;}return n.root;
    }
    const boxDist=(p,b)=>Math.max(b[0]-p[0],0,p[0]-b[2])**2+Math.max(b[1]-p[1],0,p[1]-b[3])**2;
    // Candidate edges are made only when they can win; the tie-break key only on equal lengths.
    function edge(a,b,d){
      if(compareKey(a,b)>0)[a,b]=[b,a];
      return {a,b,d,key:null};
    }
    const keyOf=e=>e.key??=JSON.stringify([e.a.key,e.b.key]);
    const better=(a,b)=>!b||a.d<b.d||(a.d===b.d&&cmp(keyOf(a),keyOf(b))<0);
    function nearest(p,n,root,best){
      if(n.root===root||best&&boxDist(p.at,n.box)>best.d)return best;
      if(n.points){for(const q of n.points){if(rootOf[q.n]===root)continue;const d=dist2(p.at,q.at);if(best&&d>best.d)continue;const candidate=edge(p,q,d);if(better(candidate,best))best=candidate;}return best;}
      const l=boxDist(p.at,n.left.box),r=boxDist(p.at,n.right.box);
      if(l<=r){best=nearest(p,n.left,root,best);return nearest(p,n.right,root,best);}
      best=nearest(p,n.right,root,best);return nearest(p,n.left,root,best);
    }
    // Borůvka on the implicit Euclidean graph. No quadratic edge list is stored.
    while(out.length<islands.length-1){
      // Island roots do not change while the round looks for each one's nearest neighbour.
      for(const p of all)rootOf[p.n]=group.root(p.index);
      mark(kd);const best=new Map();
      for(const p of all){const r=rootOf[p.n],hit=nearest(p,kd,r,best.get(r));if(hit)best.set(r,hit);}
      let joins=0;
      for(const e of [...best.values()].sort((a,b)=>a.d-b.d||cmp(keyOf(a),keyOf(b)))){
        if(!group.join(e.a.index,e.b.index))continue;
        joins++;out.push(e);
      }
      if(!joins)break;
    }
    // The wires in the order of their weight (length, then the key of their ends): the order is the
    // tree's own, not the rounds', so a pass that keeps the tree (connectivity-live.js) gives it too.
    out.sort((a,b)=>a.d-b.d||cmp(keyOf(a),keyOf(b)));
    return out.map(e=>({net,from:e.a.at,to:e.b.at,fromId:e.a.id,toId:e.b.id,fromLabel:e.a.label,toLabel:e.b.label,distance:Math.sqrt(e.d)}));
  }
  // The candidate pairs: features whose boxes meet within EPS on a shared copper layer, each pair
  // visited once, in no order anything reads (the union, the witnesses and the shorts are the same in
  // any order). A uniform grid of about twice the median feature extent finds them. A feature over BIG
  // cells of it lives in a grid BIG times coarser (and so on), where it covers few cells, and the finer
  // features find it there; a feature whose box is not finite (or too large for any level) is tested
  // against every other.
  function visitCandidates(features,visit){
    const count=features.length,x0=new Float64Array(count),y0=new Float64Array(count),x1=new Float64Array(count),y1=new Float64Array(count);
    const l0=new Float64Array(count),l1=new Float64Array(count);
    for(let n=0;n<count;n++){const f=features[n],b=f.box;x0[n]=b[0];y0[n]=b[1];x1[n]=b[2];y1[n]=b[3];l0[n]=f.layers[0];l1[n]=f.layers[1];}
    const meets=(n,j)=>!(x0[j]>x1[n]+EPS||x0[n]>x1[j]+EPS||y0[j]>y1[n]+EPS||y0[n]>y1[j]+EPS||l1[n]<l0[j]||l1[j]<l0[n]);
    const sample=[],stride=Math.max(1,Math.floor(count/1024));
    for(let n=0;n<count;n+=stride){const w=Math.max(x1[n]-x0[n],y1[n]-y0[n]);if(Number.isFinite(w))sample.push(w);}
    sample.sort((a,b)=>a-b);
    const BIG=64,LEVELS=6,OFF=1048576,SPAN=2097152,sizes=[Math.max(2*(sample[sample.length>>1]||0),1e-3)];
    for(let m=1;m<LEVELS;m++)sizes.push(sizes[m-1]*BIG);
    const grids=sizes.map(()=>new Map()),level=new Int8Array(count),odd=[];
    for(let n=0;n<count;n++){
      let m=0;
      if(!(Number.isFinite(x0[n])&&Number.isFinite(y0[n])&&Number.isFinite(x1[n])&&Number.isFinite(y1[n])))m=LEVELS;
      else while(m<LEVELS&&!(Math.floor((x1[n]+EPS)/sizes[m])-Math.floor((x0[n]-EPS)/sizes[m])<BIG&&Math.floor((y1[n]+EPS)/sizes[m])-Math.floor((y0[n]-EPS)/sizes[m])<BIG))m++;
      level[n]=m;
      if(m===LEVELS){odd.push(n);continue;}
      const s=sizes[m],grid=grids[m],a=Math.floor((x0[n]-EPS)/s),b=Math.floor((x1[n]+EPS)/s),c=Math.floor((y0[n]-EPS)/s),d=Math.floor((y1[n]+EPS)/s);
      for(let x=a;x<=b;x++)for(let y=c;y<=d;y++){const k=(x+OFF)*SPAN+(y+OFF);let l=grid.get(k);if(!l)grid.set(k,l=[]);l.push(n);}
    }
    // A pair is visited from the feature of the finer level, or of the lesser index on one level.
    const stamp=new Int32Array(count).fill(-1);
    for(let n=0;n<count;n++){
      const own=level[n];
      if(own===LEVELS){
        for(let j=0;j<count;j++)if(j!==n&&(level[j]<LEVELS||j>n)&&meets(n,j))visit(features[n],features[j]);
        continue;
      }
      for(let m=own;m<LEVELS;m++){
        const s=sizes[m],grid=grids[m];if(!grid.size)continue;
        const a=Math.floor((x0[n]-EPS)/s),b=Math.floor((x1[n]+EPS)/s),c=Math.floor((y0[n]-EPS)/s),d=Math.floor((y1[n]+EPS)/s);
        for(let x=a;x<=b;x++)for(let y=c;y<=d;y++){
          const l=grid.get((x+OFF)*SPAN+(y+OFF));if(!l)continue;
          for(let k=0;k<l.length;k++){const j=l[k];if(m===own&&j<=n||stamp[j]===n)continue;stamp[j]=n;if(meets(n,j))visit(features[n],features[j]);}
        }
      }
    }
  }
  // Ownerless stored copper region (imported artwork without a pour polygon): joins same-net copper
  // and can short foreign nets or bridge two nets when it has no net, without creating islands on its own.
  function addCopperRegion(b,r,idx){
    const P=globalThis.WafflePCBPours;
    if(!P||r?.polygon!=null||r.links?.length||r.data==null)return;
    const layerIdx=WaffleLayers.index(r.layer);
    if(layerIdx<0)return;
    let loops;
    try{loops=P.contours(r);}catch{return; /* silent: probe */}
    if(!loops?.length)return;
    const toPts=arr=>{
      const pts=[];
      for(let k=0;k<arr.length;k+=2)pts.push([arr[k],arr[k+1]]);
      if(pts.length>3&&A.same(pts[0],pts.at(-1)))pts.pop();
      return pts;
    };
    const line=toPts(loops[0]);
    if(line.length<3)return;
    const holes=[];
    for(let k=1;k<loops.length;k++){const h=toPts(loops[k]);if(h.length>=3)holes.push(h);}
    const layers=shared([layerIdx,layerIdx]),net=r.net||"",slot="copper"+idx;
    const entities=b.entities,features=b.features,node=entities.length,shapes=[];
    if(holes.length){
      const rim=[line,...holes].flatMap(loop=>loop.map((p,j)=>({core:[p,loop[(j+1)%loop.length]],radius:0})));
      shapes.push({core:line,radius:0,rim,cutouts:holes});
    }else{
      const pieces=fillPieces(line);
      if(pieces)shapes.push({flat:packPieces(pieces),radius:0});
      else for(let j=0;j<line.length;j++)shapes.push({core:[line[j],line[(j+1)%line.length]],radius:.0005});
    }
    const entity=new Entity(null,slot,net?"Copper region ("+net+")":"Copper region",net,"region",[line[0][0],line[0][1]],true);
    entities.push(entity);
    const boxOf=shape=>{
      const c=shape.core,rad=shape.radius;
      let x0=c[0][0],y0=c[0][1],x1=x0,y1=y0;
      for(let k=1;k<c.length;k++){const x=c[k][0],y=c[k][1];if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
      return [x0-rad,y0-rad,x1+rad,y1+rad];
    };
    for(const shape of shapes){
      if(shape.flat){
        const box=[Infinity,Infinity,-Infinity,-Infinity],v=view(),b4=new Float64Array(4);
        for(let k=0;k<shape.flat[0];k++){viewBox(pieceView(shape.flat,k,shape.radius,v),b4);box[0]=Math.min(box[0],b4[0]);box[1]=Math.min(box[1],b4[1]);box[2]=Math.max(box[2],b4[2]);box[3]=Math.max(box[3],b4[3]);}
        features.push({flat:shape.flat,radius:shape.radius,box,layers,node,e:entity});
      }else if(shape.rim)features.push({core:shape.core,radius:shape.radius,rim:shape.rim,cutouts:shape.cutouts,box:boxOf(shape),layers,node,e:entity});
      else features.push({core:shape.core,radius:shape.radius,box:boxOf(shape),layers,node,e:entity});
    }
  }
  // Copper -> entities and features (feature.node indexes b.entities; feature.e is it).
  const cutoutsOf=doc=>{const holes=globalThis.WaffleBoardShape?.holes?.(doc);return holes?.length?holes:null;};
  // cut: the board's cutouts (cutoutsOf), read once for all its objects.
  function builder(doc,defs,cut){
    const b={entities:[],features:[],excluded:0,unassigned:0};
    const {index,padLayer}=WaffleLayers, {hasPadRows,padPlanes}=globalThis.WafflePCBAppearance;
    const copper=globalThis.WaffleLandContours.copperLookup(doc,defs);
    // Drill-only pads have no copper that could take part in the connectivity check.
    const drillOnly = i => i.kind === "pad" && (i.holeOnly ||
      !hasPadRows(i) && WaffleResolvedLand.geometry(i)?.holeOnly);
    function addEntity(i,parent,slot,cutouts=[]){
      const declared=padLayer(parent,i);
      if(index(declared)<0&&declared!=="Multi")return;
      // The land of an unplated hole is copper of its pad's net (none when the pad has none), as the DRC
      // sees it (rules.js extract): a track of another net touching it is a short, and netless lands
      // can join two nets. Nothing plates the hole, so no barrel joins its lands: one node per copper
      // layer, one object for the counts. The ratsnest takes the lands of one pad as one terminal (terminals()).
      if(i.kind==="pad"&&i.plated===false&&i.drill>0&&declared==="Multi"){
        const excluded=b.excluded,unassigned=b.unassigned,first=b.entities.length,pin=JSON.stringify([parent?.id||i.id,slot]);
        for(const key of copper())addEntity({...plainRow(i),layer:key},parent,slot+"/"+key);
        for(let n=first;n<b.entities.length;n++){b.entities[n].pin=pin;if(n>first)b.entities[n].twin=true;}
        b.excluded=Math.min(b.excluded,excluded+1);b.unassigned=Math.min(b.unassigned,unassigned+1);
        return;
      }
      const layers=shared(copperSpan(i,parent,declared));
      if(!layers){if(!drillOnly(i))b.excluded++;return;}
      const id=parent?.id||i.id;
      const net=(i.kind==="pad"||i.kind==="via"?WafflePCBAppearance.padNet(i,parent):i.net)||"";
      const label=parent ? parent.ref+(i.kind==="pad"?"."+String(i.number||"?"):" copper") : i.kind==="pad"?"Pad "+(i.number||"?"):i.kind==="track"?"Track":i.kind==="region"?(i.teardrop?"Teardrop":"Copper region"):"Via";
      const entities=b.entities,features=b.features,node=entities.length,shapes=[];
      let pt=null;
      const setPt=p=>{if(!pt)pt=[p[0],p[1]];else pt=[pt[0],pt[1],p[0],p[1]];};
      if(i.kind==="region"){
        // Filled copper (teardrops): the whole area conducts, not just its outline.
        const place=loop=>parent?loop.map(p=>A.world(p,parent)):loop,line=place(i.points),r=Math.max(0,(i.width||0)/2);
        if(cutouts.length){
          const holes=cutouts.map(place),rim=[line,...holes].flatMap((loop,index)=>loop.map((p,j)=>
            ({core:[p,loop[(j+1)%loop.length]],radius:index===0?r:0})));
          shapes.push({core:line,radius:r,rim,cutouts:holes});
        }else{
          const pieces=fillPieces(line);
          if(pieces)shapes.push({flat:packPieces(pieces),radius:r});
          else for(let j=0;j<line.length;j++)shapes.push({core:[line[j],line[(j+1)%line.length]],radius:Math.max(r,.0005)});
        }
        setPt(line[0]);
      }else if(i.kind==="track"){
        if(!(i.width>0)||globalThis.WafflePackedBoard.pointCount(i)<2){b.excluded++;return;}
        const path=WaffleGeometryCurves.pathPoints(i,.001),line=parent?path.map(p=>A.world(p,parent)):path;
        if(cut&&!parent&&!i.clipped){const runs=WaffleBoardShape.clipPolyline(doc,line,cut);if(runs.length!==1||runs[0].length!==line.length){runs.forEach((pts,k)=>addEntity({...plainRow(i),points:pts,arc:undefined,clipped:true},null,slot+"/"+k));if(!runs.length)b.excluded++;return;}}
        for(let j=1;j<line.length;j++)shapes.push({core:[line[j-1],line[j]],radius:i.width/2});
        if(i.closed&&!A.same(line[0],line.at(-1)))shapes.push({core:[line.at(-1),line[0]],radius:i.width/2});
        setPt(line[0]);if(!A.same(line[0],line.at(-1)))setPt(line.at(-1));
      }else{
        // A back-drill removes the land and barrel beyond its stop layer (WaffleViaStack.padOn, as DRC).
        for(const key of i.kind==="via"&&i.backdrill&&!copper.here(i,parent)?copper():padPlanes(i,declared,copper,parent)){
          const plane=key==null?-1:index(key);
          if(plane>=0&&(plane<layers[0]||plane>layers[1]))continue;
          const geom=padGeometry(i,parent,key);
          if(!geom||cut&&WaffleBoardShape.inCutout(doc,geom.center,cut))continue;
          shapes.push({...geom,layerSpan:plane<0?layers:shared([plane,plane])});
          if(!pt)setPt(geom.center);
        }
        // Where no land covers it, the wall of its drill is the copper (WaffleResolvedLand.bare).
        const walls=WaffleResolvedLand.bareLayers(i,parent,copper,doc),center=walls.length?WafflePCBAppearance.padCenter(i,parent):null;
        if(center&&!(cut&&WaffleBoardShape.inCutout(doc,center,cut))){
          const core=WafflePCBAppearance.padDrillCore(i,parent,center);
          for(const key of walls)shapes.push({center,hole:0,core,radius:i.drill/2,layerSpan:shared([index(key),index(key)])});
          if(!pt)setPt(center);
        }
        if(!shapes.length){if(!drillOnly(i))b.excluded++;return;}
      }
      const entity=new Entity(id,slot,label,net,i.kind,pt,false);
      if(i.kind==="pad"&&i.plated===false&&i.drill>0)entity.pin=entity.key;
      entities.push(entity);
      if(!net)b.unassigned++;
      // A shape's box: support() in the four axis directions. For finite core points that is the extreme
      // coordinate less or plus the radius, the same arithmetic without four passes and arrays.
      const boxOf=shape=>{
        const c=shape.core,r=shape.radius;
        if(!shape.ellipse&&c?.length){
          let x0=c[0][0],y0=c[0][1],x1=x0,y1=y0,ok=Number.isFinite(x0)&&Number.isFinite(y0);
          for(let k=1;ok&&k<c.length;k++){const x=c[k][0],y=c[k][1];if(!Number.isFinite(x)||!Number.isFinite(y)){ok=false;break;}if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
          if(ok)return [x0+r*-1,y0+r*-1,x1+r,y1+r];
        }
        return [support(shape,[-1,0])[0],support(shape,[0,-1])[1],support(shape,[1,0])[0],support(shape,[0,1])[1]];
      };
      for(const shape of shapes){
        // A filled region is one feature (one sweep entry) holding its convex pieces.
        if(shape.flat){
          const box=[Infinity,Infinity,-Infinity,-Infinity],v=view(),b4=new Float64Array(4);
          for(let k=0;k<shape.flat[0];k++){viewBox(pieceView(shape.flat,k,shape.radius,v),b4);box[0]=Math.min(box[0],b4[0]);box[1]=Math.min(box[1],b4[1]);box[2]=Math.max(box[2],b4[2]);box[3]=Math.max(box[3],b4[3]);}
          features.push({flat:shape.flat,radius:shape.radius,box,layers,node,e:entity});
        }else if(shape.pieces){
          for(const q of shape.pieces)q.box=boxOf(q);
          const box=shape.pieces.reduce((b,q)=>[Math.min(b[0],q.box[0]),Math.min(b[1],q.box[1]),Math.max(b[2],q.box[2]),Math.max(b[3],q.box[3])],[Infinity,Infinity,-Infinity,-Infinity]);
          features.push({pieces:shape.pieces,box,layers:shape.layerSpan??layers,node,e:entity});
        }else features.push({...shape,box:boxOf(shape),layers:shape.layerSpan??layers,node,e:entity});
      }
    }
    function graphic(s,parent,slot){
      if(index(s.layer)<0&&s.layer!=="Multi")return;
      if(s.keepout===true||s.cutout)return; // a keep-out on one copper layer is a rule, not copper (pcb-draw.js)
      if(s.regionShape&&!globalThis.WaffleBoardShape&&typeof require==="function")require("../../kernel/geometry/board-shape-core.js");
      const C=WaffleGeometryCurves;
      let accepted=false;
      const handled=C.artworkInk(s,s.width||0,(ink,part)=>{
        if(ink.kind==="stroke"){
          if(s.fill||!(ink.width>0))return;
          accepted=true;
          addEntity({...plainRow(s),kind:"track",points:C.project(ink.centerline,.001,{closed:!!s.closed||part==="ring"}),arc:undefined},parent,slot);
        }else{
          // An unassigned fill can conduct through any pads it touches.
          const project=loop=>C.project(loop,.001,{closed:true}).slice(0,-1);
          accepted=true;
          ink.islands.forEach(({outer,holes},n)=>addEntity({...plainRow(s),kind:"region",points:project(outer),width:part==="disk"?0:s.width},parent,n?slot+"/"+n:slot,holes.map(project)));
        }
      });
      if(!accepted&&handled!=="empty")b.excluded++;
    }
    b.copper=(r,idx)=>addCopperRegion(b,r,idx);
    // (k: an entity's place among those of its object)
    b.item=i=>{
      const start=b.entities.length;
      item(i);
      for(let n=start;n<b.entities.length;n++)b.entities[n].k=n-start;
    };
    function item(i){
      if(["pad","track","via"].includes(i.kind))addEntity(i,null,0);
      if(i.kind==="graphic")graphic(i,null,0);
      if(i.kind!=="part")return;
      const fp=Waffle.placedFootprint(defs, i, doc);if(!fp){b.excluded++;return;}
      (fp.pads||[]).forEach((p,j)=>addEntity({...p,kind:p.kind==="via"?"via":"pad",diameter:p.diameter||p.w},i,"pad"+j));
      (fp.shapes||[]).forEach((s,j)=>graphic(s,i,"shape"+j));
    }
    return b;
  }
  // An island's runs of copper of no net (its entities of no net, joined by their contacts) that touch
  // two nets or more, each with its least entity and the nets it touches (shortState's netless): every
  // pair of the island's features with an end of no net is tested, but a contact that tells nothing new
  // (two ends already of one run, a net the end is known to touch). skip(a, b): a contact through a net
  // tie's copper, which joins nothing.
  function netlessRuns(group,fsOf,skip){
    const index=new Map(),features=[];
    let hasPour=false;
    for(const e of group){if(e.pour)hasPour=true;if(!e.net)index.set(e,index.size);for(const f of fsOf(e))features.push(f);}
    if(!index.size)return [];
    const runs=sets(index.size),solid=hasPour?sets(index.size):null,touches=new Map(),solidTouches=hasPour?new Map():null;
    visitCandidates(features,(a,b)=>{
      const x=a.e,y=b.e;
      if(x===y||x.net&&y.net||skip&&skip(a,b))return;
      if(!x.net&&!y.net){
        const i=index.get(x),j=index.get(y),both=solid&&!x.pour&&!y.pour;
        if((runs.root(i)!==runs.root(j)||both&&solid.root(i)!==solid.root(j))&&contact(a,b)){runs.join(i,j);if(both)solid.join(i,j);}
        return;
      }
      const [own,other]=x.net?[y,x]:[x,y],t=touches.get(own),both=solid&&!own.pour&&!other.pour,st=both?solidTouches.get(own):null;
      if(t?.has(other.net)&&(!both||st?.has(other.net))||!contact(a,b))return;
      if(t)t.add(other.net);else touches.set(own,new Set([other.net]));
      if(both){if(st)st.add(other.net);else solidTouches.set(own,new Set([other.net]));}
    });
    const by=new Map(),bySolid=hasPour?new Map():null;
    for(const [e,i] of index){
      const r=runs.root(i);let c=by.get(r);
      if(!c)by.set(r,c={e,nets:new Set(),sub:hasPour?new Set():null});else if(order(e,c.e)<0)c.e=e;
      const t=touches.get(e);if(t)for(const n of t)c.nets.add(n);
      if(hasPour&&!e.pour){
        const sr=solid.root(i);c.sub.add(sr);
        let sn=bySolid.get(sr);if(!sn)bySolid.set(sr,sn={e,nets:new Set()});else if(order(e,sn.e)<0)sn.e=e;
        const st=solidTouches.get(e);if(st)for(const n of st)sn.nets.add(n);
      }
    }
    const out=[];
    for(const c of by.values()){
      if(c.nets.size<=1)continue;
      if(!hasPour){out.push({e:c.e,nets:c.nets});continue;}
      let solidAll=false;
      const subs=[];
      for(const sr of c.sub){
        const sn=bySolid.get(sr);
        if(!sn||sn.nets.size<=1)continue;
        if(sn.nets.size===c.nets.size){solidAll=true;break;}
        subs.push({e:sn.e,nets:[...sn.nets].sort(cmp)});
      }
      if(!solidAll&&subs.length)subs.sort((a,b)=>order(a.e,b.e));
      out.push({e:c.e,nets:c.nets,poured:!solidAll,...(!solidAll&&subs.length?{solid:subs}:null)});
    }
    return out;
  }
  // Touching/overlapping same-net poured regions on the same copper layer conduct as one island
  // (e.g., holed pours split by slice/combine/subtract, or overlapping same-net pours).
  // Calls visit(indices) for each connected component of >= 2 touching regions in a (layer, net)
  // group that has at least two linked regions. O(N log N) sweep-and-prune over bounds.
  function sameNetRegionComponents(copper,visit){
    const P=globalThis.WafflePCBPours;
    if(!P?.regionsTouch||!copper||copper.length<2)return;
    const TOL=0.002,buckets=new Map();
    for(let i=0;i<copper.length;i++){
      const r=copper[i];
      if(!r?.net||!r.layer||!Array.isArray(r.bounds)||r.data==null)continue;
      const k=r.layer+"\u0000"+r.net;
      let b=buckets.get(k);
      if(!b)buckets.set(k,b={indices:[],linked:0});
      b.indices.push(i);
      if(r.links?.length)b.linked++;
    }
    let cache=null;
    for(const {indices,linked} of buckets.values()){
      if(indices.length<2||linked<2)continue;
      const m=indices.length;
      const ord=indices.slice().sort((a,b)=>copper[a].bounds[0]-copper[b].bounds[0]);
      const uf=sets(m),active=[];
      for(let i=0;i<m;i++){
        const ri=copper[ord[i]],bi=ri.bounds;
        let w=0;
        for(let k=0;k<active.length;k++){
          const j=active[k],rj=copper[ord[j]],bj=rj.bounds;
          if(bj[2]+TOL<bi[0])continue;
          active[w++]=j;
          if(uf.root(i)===uf.root(j))continue;
          if(bj[1]-TOL>bi[3]||bj[3]+TOL<bi[1])continue;
          if(ri.polygon!=null&&ri.polygon===rj.polygon&&ri.source===undefined&&rj.source===undefined)continue;
          if(P.regionsTouch(ri,rj,TOL,cache||=new Map()))uf.join(i,j);
        }
        active.length=w;
        active.push(i);
      }
      const comps=new Map();
      for(let i=0;i<m;i++){
        const root=uf.root(i);
        let g=comps.get(root);
        if(!g)comps.set(root,g=[]);
        g.push(ord[i]);
      }
      for(const g of comps.values())if(g.length>1)visit(g);
    }
  }
  // Stored pour islands share this union. Full and incremental connectivity both call it after contactRegions.
  // (only the entities a region links are looked up: the last of the board's entities with that key, as a map of
  // every entity by key would give)
  function joinIslandLinks(union,entities,copper){
    if(!copper?.length)return;
    const want=new Map();
    for(const r of copper)if(r.links)for(const l of r.links){
      const id=l[0]??null;
      let slots=want.get(id);
      if(!slots)want.set(id,slots=new Map());
      slots.set(l[1]??null,-1);
    }
    if(!want.size)return;
    for(let n=0;n<entities.length;n++){
      const e=entities[n],slots=want.get(e.id??null),slot=e.slot??null;
      if(slots?.has(slot))slots.set(slot,n);
    }
    const rep=new Int32Array(copper.length).fill(-1);
    for(let i=0;i<copper.length;i++){
      const links=copper[i].links;
      if(!links)continue;
      let first=-1;
      for(const l of links){
        const n=want.get(l[0]??null).get(l[1]??null);
        if(n<0)continue;
        if(first<0)first=n;else union.join(first,n);
      }
      rep[i]=first;
    }
    sameNetRegionComponents(copper,group=>{
      let first=-1;
      for(const idx of group){
        const n=rep[idx];if(n<0)continue;
        if(first<0)first=n;else union.join(first,n);
      }
    });
  }
  // The whole pass (connectivity-live.js, lazy, answers local edits incrementally, equal to it).
  // o.airwires === false: the caller reads shorts only (DRC without the un-routed check); nets carry no
  // missing count and there are no airwires (the minimum spanning trees are most of a large board's pass).
  function inspectFull(doc,defs,o){
    if(doc.kind!=="pcb")throw Error("Choose a PCB layout to inspect connectivity.");
    // Board cutouts (WaffleBoardShape.holes) remove copper: tracks are clipped, pads and vias inside are dropped.
    const B=builder(doc,defs,cutoutsOf(doc));
    for(const i of doc.items)B.item(i);
    if(globalThis.WaffleCopper){const list=WaffleCopper.regions(doc);for(let k=0;k<list.length;k++)if(list[k].polygon==null)B.copper(list[k],k);}
    const {entities,features}=B,excluded=B.excluded,unassigned=B.unassigned;
    // Net ties (net-ties.js): contacts through a tie's own copper are resolved after the contacts.
    // (each entity's features, for where a short's entities meet: read when the board has a short)
    let featuresOf=null;
    const fsOf=e=>{if(!featuresOf){featuresOf=new Map();for(const f of features){const l=featuresOf.get(f.e);if(l)l.push(f);else featuresOf.set(f.e,[f]);}}return featuresOf.get(e)||[];};
    const T=globalThis.WaffleNetTies?.prepare(doc,defs,entities,order,(a,b)=>contactAt(a,b,fsOf))||null;
    const union=sets(entities.length),stats={objects:entities.length,features:features.length,candidates:0,contacts:0};
    // Contacts join islands; a pair of features already on one island is not tested again unless its
    // entities carry two nets: such a contact witnesses a short. Each entity keeps, per other net, the
    // least witness it is the lesser end of (best: entity -> net -> pair): what is kept is bounded by
    // the pairs of an entity and a net in contact, and a pair on one island that cannot be less than its
    // end's best for that net is not tested.
    const best=new Map();
    visitCandidates(features,(a,b)=>{
      const x=a.node,y=b.node;
      if(T&&T.skip(x,y)){if(contact(a,b))T.touch(x,y);return;}
      const first=entities[x],second=entities[y],cross=!!first.net&&!!second.net&&first.net!==second.net;
      let pair=null,end=0;
      if(union.root(x)===union.root(y)){
        if(!cross)return;
        pair=witness(first,second);end=pair[0]===first?x:y;
        const was=best.get(end)?.get(pair[1].net);
        if(was&&!lessPair(pair,was))return;
      }else if(cross){pair=witness(first,second);end=pair[0]===first?x:y;}
      stats.candidates++;
      if(!contact(a,b))return;
      if(union.join(x,y))stats.contacts++;
      if(pair){
        let m=best.get(end);if(!m)best.set(end,m=new Map());
        const was=m.get(pair[1].net);if(!was||lessPair(pair,was))m.set(pair[1].net,pair);
      }
    });
    // The stored current islands join the same-net copper they touch.
    const copper=globalThis.WafflePolygonPour?.contactRegions?.(o?.scopeDoc||doc,defs,o);
    joinIslandLinks(union,entities,copper);
    const tied=T?T.resolve(union):null;
    const roots=new Map(),byNet=new Map(),pinned=new Set();
    for(let n=0;n<entities.length;n++){
      const e=entities[n],r=union.root(n);
      if(!roots.has(r))roots.set(r,[]);roots.get(r).push(e);
      if(!e.net||e.pour)continue;
      if(e.pin)pinned.add(e.net);
      if(!byNet.has(e.net))byNet.set(e.net,new Map());
      const groups=byNet.get(e.net);if(!groups.has(r))groups.set(r,[]);groups.get(r).push(e);
    }
    const shorts=[],shorted=new Set(),direct=new Map();
    // (each island's least contact of each pair of its nets)
    for(const [x,m] of best){
      const root=union.root(x);let pairs=direct.get(root);if(!pairs)direct.set(root,pairs=new Map());
      for(const pair of m.values()){const k=pairKey(pair[0].net,pair[1].net),previous=pairs.get(k);if(!previous||lessPair(pair,previous))pairs.set(k,pair);}
    }
    const skip=T?(a,b)=>T.skip(a.node,b.node):null;
    for(const [root,group] of roots){
      // Most islands hold one net: tell without sorting.
      let one=null,many=false;for(const e of group)if(e.net){if(one===null)one=e.net;else if(e.net!==one){many=true;break;}}
      if(!many)continue;
      const names=[...new Set(group.filter(e=>e.net).map(e=>e.net))].sort(cmp);
      names.forEach(name=>shorted.add(name));
      const S=shortState(names,direct.get(root)||new Map(),()=>netlessRuns(group,fsOf,skip),()=>group.filter(e=>e.net),fsOf);
      for(const row of S.rows)shorts.push(row);
    }
    if(tied)for(const s of tied.shorts){shorts.push(s);s.nets.forEach(n=>shorted.add(n));}
    {const key=new Map(shorts.map(s=>[s,shortKey(s)]));shorts.sort((a,b)=>cmp(key.get(a),key.get(b)));}
    // Airwires: Rust/WebAssembly (engine-core.js, lazy) for all nets at once, else airwireEdges.
    // Unplated lands: groups are the ratsnest's terminals (terminals()); the counts take every island.
    const air=o?.airwires!==false,nets=[],airwires=[],names=[...byNet.keys()].sort(cmp),all=names.map(n=>[...byNet.get(n).values()]),
      groups=all.map((g,k)=>pinned.has(names[k])?terminals(g):g),batch=air?globalThis.WaffleEngine?.airwires?.(groups,names):null;
    for(const [k,name] of names.entries()){
      const islands=groups[k], items=all[k].flat();
      const links=!air?null:batch?batch[k]:airwireEdges(islands,name);
      nets.push({name,pads:items.filter(i=>i.kind==="pad"&&!i.twin).length,tracks:items.filter(i=>i.kind==="track").length,
        vias:items.filter(i=>i.kind==="via").length,islands:islands.length,missing:links?links.length:null,shorted:shorted.has(name)});
      if(links)for(const link of links)airwires.push(link);
    }
    const sourceNotes=(doc.notes||[]).filter(note=>/polygon|pour|plane|region|pad.stack/i.test(note));
    return {nets,airwires,shorts,excluded,unassigned,stats,sourceNotes,...(tied?{ties:tied.allowed}:{})};
  }
  // The board's copper islands as the full pass joins them (contacts, then the stored pours' links; net ties are not
  // resolved): each island a list of its entities ({id, net, kind, anchors}; a pad's id is its part's). o as inspectFull's;
  // o.pours === false leaves the pours' links out (the islands of the routed copper and pads alone).
  function islands(doc,defs,o){
    const B=builder(doc,defs,cutoutsOf(doc));
    for(const i of doc.items)B.item(i);
    if(o?.pours!==false&&globalThis.WaffleCopper){const list=WaffleCopper.regions(doc);for(let k=0;k<list.length;k++)if(list[k].polygon==null)B.copper(list[k],k);}
    const union=sets(B.entities.length);
    visitCandidates(B.features,(a,b)=>{if(union.root(a.node)!==union.root(b.node)&&contact(a,b))union.join(a.node,b.node);});
    if(o?.pours!==false)joinIslandLinks(union,B.entities,globalThis.WafflePolygonPour?.contactRegions?.(o?.scopeDoc||doc,defs,o));
    const groups=new Map();
    B.entities.forEach((e,n)=>{if(e.pour)return;const r=union.root(n);const g=groups.get(r);if(g)g.push(e);else groups.set(r,[e]);});
    return [...groups.values()];
  }
  const inspect=(doc,defs,journal,o)=>doc.kind==="pcb"&&o?.airwires!==false&&globalThis.WaffleConnectivityLive?.inspect(doc,defs,journal,o)||inspectFull(doc,defs,o);
  return {inspect,inspectFull,islands,fillPieces,copperSpan,kit:{A,EPS,cmp,compareKey,order,witness,lessPair,ends,shortRow,bridgeRow,shortKey,pairKey,shortState,restate,sets,contact,contactAt,builder,terminals,airwireEdges,joinIslandLinks,sameNetRegionComponents}};
})();
