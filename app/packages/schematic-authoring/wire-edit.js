"use strict";

globalThis.WaffleWireEdit = (() => {
  const A=Waffle;
  // Same contact tolerance as the schematic connectivity model, in millimetres.
  const contact=0.00011;
  const copy=p=>p.slice();
  const axis=(a,b)=>a[1]===b[1] && a[0]!==b[0]?0:a[0]===b[0] && a[1]!==b[1]?1:null;
  const same=(a,b)=>A.same(a,b);
  const on=(p,a,b)=>A.nearSegment(p,a,b)<contact;
  function around(a,b,r){
    return [Math.min(a[0],b[0])-r,Math.min(a[1],b[1])-r,Math.max(a[0],b[0])+r,Math.max(a[1],b[1])+r];
  }
  function closest(wire,p){
    let best=null;
    for(let n=0;n+1<wire.points.length;n++){
      const a=wire.points[n],b=wire.points[n+1],dx=b[0]-a[0],dy=b[1]-a[1],l=dx*dx+dy*dy;
      if(!l)continue;
      const t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/l));
      let at=t===0?a:t===1?b:[a[0]+t*dx,a[1]+t*dy];
      if(same(at,a))at=a;else if(same(at,b))at=b;
      const distance=Math.hypot(at[0]-p[0],at[1]-p[1]);
      if(!best || distance<best.distance)best={index:n,at,distance};
    }
    return best;
  }
  // Collect only electrically meaningful locations. A crossing of two bare
  // segment interiors is deliberately absent until a junction is placed.
  function anchors(doc,wire,defs,a,b,query){
    const points=new Map();
    const add=p=>{if(on(p,a,b))points.set(A.pointKey(p),p);};
    for(const item of query?query(around(a,b,contact)):doc.items){
      if(item===wire)continue;
      if(item.kind==="part"){
        for(const pin of A.pins(item,defs.get(item.def),"schematic"))add(pin.at);
      }else if(item.kind==="junction" || item.kind==="netlabel")add([item.x,item.y]);
      else if(item.kind==="wire"){
        for(let i=0;i<item.points.length;i++){
          add(item.points[i]);
          if(i){
            const f=item.points[i-1],t=item.points[i];
            if(on(a,f,t))add(a);
            if(on(b,f,t))add(b);
          }
        }
      }else {
        for(const [point] of globalThis.WaffleSchObjects?.netSources(item) || [])add(point);
      }
    }
    return [...points.values()];
  }
  function endpointAt(wire,press,tolerance){
    if(wire?.kind!=="wire" || wire.points.length<2 || A.isImplicitWire?.(wire))return null;
    const last=wire.points.length-1,distance=p=>Math.hypot(p[0]-press[0],p[1]-press[1]);
    const firstDistance=distance(wire.points[0]),lastDistance=distance(wire.points[last]);
    if(Math.min(firstDistance,lastDistance)>tolerance)return null;
    return firstDistance<=lastDistance?0:last;
  }
  function moveEnd(doc,wire,defs,press,query,index,snap){
    const original=wire.points.map(copy),points=index===0?original:original.slice().reverse();
    const [tip,next]=points,along=axis(tip,next);
    // The first tap along the old segment stays connected when the endpoint passes it.
    const dist=p=>Math.hypot(p[0]-tip[0],p[1]-tip[1]);
    const fixed=anchors(doc,wire,defs,tip,next,query).filter(p=>!same(p,tip)).reduce((near,p)=>dist(p)<dist(near)?p:near,next);
    return {pointsAt(pointer,grid){
      if(same(pointer,press))return original.map(copy);
      const aim=tip.map((v,k)=>v+pointer[k]-press[k]);
      const target=snap?snap(aim):grid>0?aim.map(v=>A.snap(v,grid)):aim;
      if(same(target,tip))return original.map(copy);
      const result=[copy(target)],add=p=>{if(!same(result.at(-1),p))result.push(copy(p));};
      if(along!==null){const bend=fixed.slice();bend[along]=target[along];add(bend);}
      add(fixed);points.slice(1).forEach(add);
      if(result.length<2)return original.map(copy);
      return index===0?result:result.reverse();
    }};
  }
  // Wires joined end to end at a dragged end follow it ([{wire, original, session}]).
  function joined(doc,wire,defs,press,query,tip,snap){
    const out=[];
    for(const o of query?query(around(tip,tip,contact)):doc.items){
      const end=o===wire||o.kind!=="wire"||A.isImplicitWire?.(o)?-1:same(o.points[0],tip)?0:o.points.findLastIndex(p=>same(p,tip));
      if(end===0||end>0&&end===o.points.length-1)out.push({wire:o,original:o.points,session:moveEnd(doc,o,defs,press,query,end,snap)});
    }
    return out;
  }
  function begin(doc,wire,defs,press,query,grip){
    if(doc.kind!=="schematic" || wire?.kind!=="wire" || A.isImplicitWire?.(wire))return null;
    if(grip){const end=endpointAt(wire,press,grip.tolerance);if(end!==null){
      const s=moveEnd(doc,wire,defs,press,query,end,grip.snap);s.followers=joined(doc,wire,defs,press,query,wire.points[end],grip.snap);return s;}}
    const pick=closest(wire,press);if(!pick)return null;
    const original=wire.points.map(copy),index=pick.index,a=original[index],b=original[index+1];
    const along=axis(a,b);
    const support=anchors(doc,wire,defs,a,b,query);
    if(along===null){
      // 45° and any-angle segment drag: translate parallel along the segment normal while
      // keeping interior taps fixed and sliding unanchored adjacent bends along their lines.
      const dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
      if(!(len>1e-9))return null;
      const ux=dx/len,uy=dy/len,nx=-uy,ny=ux;
      const r6=p=>[Math.round(p[0]*1e6)/1e6,Math.round(p[1]*1e6)/1e6];
      const proj=p=>(p[0]-a[0])*ux+(p[1]-a[1])*uy;
      const stops=new Set([0,len]);
      for(const p of support){const s=proj(p);if(s>contact && s<len-contact)stops.add(s);}
      const ordered=[...stops].sort((x,y)=>x-y);
      const pickS=proj(pick.at);
      let n=0;while(n<ordered.length-2 && pickS>=ordered[n+1]-contact)n++;
      const sL=ordered[n],sR=ordered[n+1];
      const left=sL===0?a:[a[0]+sL*ux,a[1]+sL*uy],right=sR===len?b:[a[0]+sR*ux,a[1]+sR*uy];
      const first=same(left,a),last=same(right,b);
      let lower=-Infinity,upper=Infinity;
      function slideInfo(endpoint,neighbor){
        if(!neighbor || support.some(q=>same(q,endpoint)))return null;
        const vx=neighbor[0]-endpoint[0],vy=neighbor[1]-endpoint[1],vlen=Math.hypot(vx,vy);
        if(!(vlen>1e-9))return null;
        const denom=vx*nx+vy*ny;
        if(Math.abs(denom)<1e-6*vlen)return null; // collinear neighbor cannot intersect shifted line
        const sign=Math.sign(denom);
        let maxK=1;
        for(const q of [neighbor,...anchors(doc,wire,defs,endpoint,neighbor,query)]){
          if(same(q,endpoint))continue;
          const k=((q[0]-endpoint[0])*vx+(q[1]-endpoint[1])*vy)/(vlen*vlen);
          if(k>1e-9 && k<maxK)maxK=k;
        }
        const bound=maxK*denom;
        if(sign>0)upper=Math.min(upper,bound);else lower=Math.max(lower,bound);
        return {endpoint,vx,vy,denom};
      }
      const leftSlide=first?slideInfo(a,original[index-1]):null;
      const rightSlide=last?slideInfo(b,original[index+2]):null;
      const posAt=(pt,slide,d)=>slide?r6([slide.endpoint[0]+(d/slide.denom)*slide.vx,slide.endpoint[1]+(d/slide.denom)*slide.vy]):r6([pt[0]+d*nx,pt[1]+d*ny]);
      return {
        pointsAt(pointer,grid){
          let sx=pointer[0]-press[0],sy=pointer[1]-press[1];
          if(Math.hypot(sx,sy)>1e-10 && grid>0){
            sx=A.snap(a[0]+sx,grid)-a[0];
            sy=A.snap(a[1]+sy,grid)-a[1];
          }
          let d=sx*nx+sy*ny;
          d=Math.max(lower,Math.min(upper,d));
          if(Math.abs(d)<1e-10)return original.map(copy);
          const pL=posAt(left,leftSlide,d),pR=posAt(right,rightSlide,d);
          // Prevent adjacent sliding segments from inverting the dragged segment.
          if((pR[0]-pL[0])*ux+(pR[1]-pL[1])*uy<=1e-6)return original.map(copy);
          const result=[];
          function add(p){if(!result.length || !same(result[result.length-1],p))result.push(copy(p));}
          original.slice(0,index).forEach(add);
          if(!first)add(a);
          if(!leftSlide)add(left);
          add(pL);add(pR);
          if(!rightSlide)add(right);
          if(!last)add(b);
          original.slice(index+2).forEach(add);
          return result;
        }
      };
    }
    const across=1-along,forward=Math.sign(b[along]-a[along]);
    // A tap inside a long wire holds the adjacent span in place. Move only
    // the interval under the pointer, even if the native wire is a single record.
    const stops=new Set([a[along],b[along]]);
    for(const p of support)if((p[along]-a[along])*forward>0 && (b[along]-p[along])*forward>0)stops.add(p[along]);
    const ordered=[...stops].sort((x,y)=>(x-y)*forward);
    let n=0;while(n<ordered.length-2 && (pick.at[along]-ordered[n+1])*forward>=0)n++;
    function at(v){const p=a.slice();p[along]=v;return p;}
    const left=at(ordered[n]),right=at(ordered[n+1]),first=same(left,a),last=same(right,b);
    let lower=-Infinity,upper=Infinity;
    // At an unanchored bend the adjoining perpendicular segment stretches.
    // Clamp shortening to its nearest attached pin, branch, or other end.
    function stretch(endpoint,neighbor){
      if(!neighbor || support.some(q=>same(q,endpoint)) || axis(endpoint,neighbor)!==across)return false;
      const sign=Math.sign(neighbor[across]-endpoint[across]);
      for(const q of [neighbor,...anchors(doc,wire,defs,endpoint,neighbor,query)]){
        const offset=q[across]-endpoint[across];
        if(offset*sign<=0)continue;
        if(sign<0)lower=Math.max(lower,offset);else upper=Math.min(upper,offset);
      }
      return true;
    }
    const slideLeft=first && stretch(a,original[index-1]);
    const slideRight=last && stretch(b,original[index+2]);
    return {
      pointsAt(pointer,grid){
        let delta=pointer[across]-press[across];
        if(Math.abs(delta)>1e-10 && grid>0)delta=A.snap(a[across]+delta,grid)-a[across];
        delta=Math.max(lower,Math.min(upper,delta));
        if(Math.abs(delta)<1e-10)return original.map(copy);
        const result=[];
        function add(p){if(!result.length || !same(result[result.length-1],p))result.push(copy(p));}
        const displaced=p=>{const moved=copy(p);moved[across]+=delta;return moved;};
        original.slice(0,index).forEach(add);
        if(!first)add(a);
        if(!slideLeft)add(left);
        add(displaced(left));add(displaced(right));
        if(!slideRight)add(right);
        if(!last)add(b);
        original.slice(index+2).forEach(add);
        return result;
      }
    };
  }
  function segmentCrossing(a,b,c,d){
    const dx=b[0]-a[0],dy=b[1]-a[1],ex=d[0]-c[0],ey=d[1]-c[1];
    const cross=dx*ey-dy*ex;
    if(!cross)return null;
    const x=c[0]-a[0],y=c[1]-a[1],t=(x*ey-y*ex)/cross,u=(x*dy-y*dx)/cross;
    return t>=0 && t<=1 && u>=0 && u<=1 ? [a[0]+t*dx,a[1]+t*dy] : null;
  }
  function nearbyCrossing(wire,candidates,p,tolerance){
    let closest=null,distance=tolerance;
    for(let i=1;i<wire.points.length;i++){
      const a=wire.points[i-1],b=wire.points[i];
      if(A.nearSegment(p,a,b)>tolerance)continue;
      for(const other of candidates){
        if(other===wire || other.kind!=="wire")continue;
        for(let j=1;j<other.points.length;j++){
          const c=other.points[j-1],d=other.points[j];
          if(A.nearSegment(p,c,d)>tolerance)continue;
          const at=segmentCrossing(a,b,c,d);
          if(!at)continue;
          const gap=Math.hypot(at[0]-p[0],at[1]-p[1]);
          if(gap<=distance){closest=at;distance=gap;}
        }
      }
    }
    return closest;
  }
  function place(doc,mode,p,tolerance,query){
    const no=message=>({changed:false,message});
    if(doc.kind!=="schematic" || !["junction","split-wire"].includes(mode))return no("Choose a schematic wire.");
    const candidates=query?query(around(p,p,tolerance+contact)):doc.items;
    let target=null;
    for(const wire of candidates){
      if(wire.kind!=="wire")continue;
      const hit=closest(wire,p);
      if(!hit || hit.distance>tolerance+contact)continue;
      const inside=!same(hit.at,wire.points[0])&&!same(hit.at,wire.points.at(-1));
      if(!target || hit.distance<target.distance-1e-9 || (Math.abs(hit.distance-target.distance)<1e-9 && inside&&!target.inside))target={...hit,wire,inside};
    }
    if(!target)return no("Choose a wire or a crossing.");
    const {wire,index}=target;
    const at=mode==="junction" ? nearbyCrossing(wire,candidates,p,tolerance+contact) || target.at : target.at;
    const junction=candidates.find(i=>i.kind==="junction" && same([i.x,i.y],at));
    if(mode==="junction"){
      if(junction)return no("A junction already exists here.");
      return {changed:true,message:"Junction placed",apply(){doc.items.push({id:A.id(),kind:"junction",x:at[0],y:at[1]});}};
    }
    if(!target.inside)return no("Choose a point between the wire ends.");
    if(!junction){
      // Splitting creates an endpoint. At a bare crossing it would also
      // join two previously distinct signals under schematic contact rules.
      let connects=false,crossed=false;
      for(const i of candidates){
        if(i.kind==="wire"){
          if(i.points.some(point=>same(point,at)))connects=true;
          if(i!==wire && i.points.some((point,j)=>j>0&&on(at,i.points[j-1],point)))crossed=true;
        }
        if(i.kind==="netlabel"&&same([i.x,i.y],at))connects=true;
      }
      if(crossed&&!connects)return no("This is a bare crossing. Place a junction to connect it, or split the wire away from the crossing.");
    }
    return {changed:true,message:"Wire split",apply(){
      const left=wire.points.slice(0,index+1).map(copy),right=wire.points.slice(index+1).map(copy);
      if(!same(left.at(-1),at))left.push(copy(at));
      if(!same(right[0],at))right.unshift(copy(at));
      const other={...wire,id:A.id(),points:right};
      delete other.schSource;delete other.sourceRecord;
      wire.points=left;
      doc.items.splice(doc.items.indexOf(wire)+1,0,other);
    }};
  }
  // Locate point p on wire polyline: {index, at, distAlong} or null if not within contact tolerance.
  function locateOnWire(wire,p){
    let cum=0;
    for(let n=0;n+1<wire.points.length;n++){
      const a=wire.points[n],b=wire.points[n+1],dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
      if(len>1e-12 && A.nearSegment(p,a,b)<contact){
        const t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(len*len)));
        let at=t===0?a:t===1?b:[a[0]+t*dx,a[1]+t*dy];
        if(same(at,a))at=a;else if(same(at,b))at=b;
        return {index:n,at:copy(at),distAlong:cum+Math.hypot(at[0]-a[0],at[1]-a[1])};
      }
      cum+=len;
    }
    return null;
  }
  function cleanPoints(pts){
    const out=[];
    for(const p of pts)if(!out.length || !same(out[out.length-1],p))out.push(copy(p));
    return out;
  }
  // Split a wire when a two-pin part is dropped onto it so the wire breaks across the two pins
  // instead of shorting them together. Mutates doc.items in place; call inside edit()/checkpoint().
  function splitForPart(doc,defs,part,opts={}){
    const empty={changed:false,added:[],removed:[],modified:[],touched:[]};
    if(!doc || doc.kind!=="schematic" || part?.kind!=="part")return empty;
    if(!opts.force && globalThis.WafflePref?.get?.("schematic.autoSplitWire",true)===false)return empty;
    const def=defs?.get?defs.get(part.def):defs?.[part.def];
    if(!def || globalThis.WaffleSchObjects?.notElectrical?.(part,def))return empty;
    const pins=A.pins(part,def,"schematic").filter(p=>!p.hidden);
    if(pins.length!==2 || same(pins[0].at,pins[1].at))return empty;
    const [p0,p1]=[pins[0].at,pins[1].at];
    const query=opts.query;
    const box=[Math.min(p0[0],p1[0])-contact,Math.min(p0[1],p1[1])-contact,Math.max(p0[0],p1[0])+contact,Math.max(p0[1],p1[1])+contact];
    const candidates=(query?query(box):doc.items).filter(i=>i.kind==="wire" && !A.isImplicitWire?.(i) && i.points?.length>=2);
    // Check whether any stationary contact lies strictly inside the sub-polyline between aLoc and bLoc.
    function hasInteriorTap(wire,aLoc,bLoc){
      const spanPts=[aLoc.at];
      for(let k=aLoc.index+1;k<=bLoc.index;k++)spanPts.push(wire.points[k]);
      spanPts.push(bLoc.at);
      const spanBox=A.bounds(spanPts);
      const near=query?query([spanBox[0]-contact,spanBox[1]-contact,spanBox[2]+contact,spanBox[3]+contact]):doc.items;
      const strictlyBetween=pt=>{
        if(same(pt,aLoc.at) || same(pt,bLoc.at))return false;
        const loc=locateOnWire(wire,pt);
        return !!loc && loc.distAlong>aLoc.distAlong+contact && loc.distAlong<bLoc.distAlong-contact;
      };
      for(const item of near){
        if(item===wire || item===part)continue;
        if(item.kind==="part"){
          for(const pin of A.pins(item,defs?.get?defs.get(item.def):defs?.[item.def],"schematic"))if(!pin.hidden && strictlyBetween(pin.at))return true;
        }else if(item.kind==="junction" || item.kind==="netlabel"){
          if(strictlyBetween([item.x,item.y]))return true;
        }else if(item.kind==="wire" && !A.isImplicitWire?.(item)){
          for(const pt of item.points)if(strictlyBetween(pt))return true;
          for(let k=1;k<spanPts.length;k++)for(let j=1;j<item.points.length;j++){
            const c=segmentCrossing(spanPts[k-1],spanPts[k],item.points[j-1],item.points[j]);
            if(c && strictlyBetween(c))return true;
          }
        }else if(globalThis.WaffleSchObjects?.KINDS?.has(item.kind)){
          for(const pt of WaffleSchObjects.hotspots(item))if(strictlyBetween(pt))return true;
        }
      }
      return false;
    }
    for(const wire of candidates){
      const l0=locateOnWire(wire,p0),l1=locateOnWire(wire,p1);
      if(!l0 || !l1 || Math.abs(l0.distAlong-l1.distAlong)<contact)continue;
      const [aLoc,bLoc]=l0.distAlong<l1.distAlong?[l0,l1]:[l1,l0];
      if(hasInteriorTap(wire,aLoc,bLoc))continue;
      const left=cleanPoints([...wire.points.slice(0,aLoc.index+1),aLoc.at]);
      const right=cleanPoints([bLoc.at,...wire.points.slice(bLoc.index+1)]);
      const idx=doc.items.indexOf(wire);
      if(idx<0)continue;
      const added=[],removed=[],modified=[];
      if(left.length>=2 && right.length>=2){
        const other={...wire,id:A.id(),points:right};
        delete other.schSource;delete other.sourceRecord;
        wire.points=left;
        doc.items.splice(idx+1,0,other);
        modified.push(wire);added.push(other);
      }else if(left.length>=2){
        wire.points=left;modified.push(wire);
      }else if(right.length>=2){
        wire.points=right;modified.push(wire);
      }else{
        doc.items.splice(idx,1);removed.push(wire);
      }
      const touched=[part,...modified,...added,...removed];
      if(Array.isArray(opts.touched))opts.touched.push(...touched);
      return {changed:true,added,removed,modified,touched};
    }
    // Also handle two separate wires meeting end-to-end strictly between the two pins with no other tap.
    const on0=candidates.filter(w=>locateOnWire(w,p0)),on1=candidates.filter(w=>locateOnWire(w,p1));
    for(const w0 of on0)for(const w1 of on1){
      if(w0===w1)continue;
      const ends0=[w0.points[0],w0.points[w0.points.length-1]],ends1=[w1.points[0],w1.points[w1.points.length-1]];
      let joint=null,e0=-1,e1=-1;
      for(let i=0;i<2;i++)for(let j=0;j<2;j++)if(same(ends0[i],ends1[j])){joint=ends0[i];e0=i;e1=j;}
      if(!joint || same(joint,p0) || same(joint,p1))continue;
      // Ensure joint only connects w0 and w1 (no third wire, pin, label or junction).
      const nearJoint=query?query(around(joint,joint,contact)):doc.items;
      const busy=nearJoint.some(it=>{
        if(it===w0 || it===w1 || it===part)return false;
        if(it.kind==="part")return A.pins(it,defs?.get?defs.get(it.def):defs?.[it.def],"schematic").some(pin=>!pin.hidden && same(pin.at,joint));
        if(it.kind==="junction" || it.kind==="netlabel")return same([it.x,it.y],joint);
        if(it.kind==="wire" && !A.isImplicitWire?.(it))return it.points.some((q,n)=>same(q,joint) || n>0 && on(joint,it.points[n-1],q));
        return (globalThis.WaffleSchObjects?.hotspots?.(it)||[]).some(q=>same(q,joint));
      });
      if(busy)continue;
      const loc0=locateOnWire(w0,p0),loc1=locateOnWire(w1,p1);
      const j0=locateOnWire(w0,joint),j1=locateOnWire(w1,joint);
      if(!loc0 || !loc1 || !j0 || !j1)continue;
      const [a0,b0]=loc0.distAlong<j0.distAlong?[loc0,j0]:[j0,loc0];
      const [a1,b1]=loc1.distAlong<j1.distAlong?[loc1,j1]:[j1,loc1];
      if(hasInteriorTap(w0,a0,b0) || hasInteriorTap(w1,a1,b1))continue;
      const trim=(w,loc,endIdx)=>{
        const pts=endIdx===1?cleanPoints([...w.points.slice(0,loc.index+1),loc.at]):cleanPoints([loc.at,...w.points.slice(loc.index+1)]);
        if(pts.length>=2){w.points=pts;return {modified:w};}
        const k=doc.items.indexOf(w);if(k>=0)doc.items.splice(k,1);return {removed:w};
      };
      const r0=trim(w0,loc0,e0),r1=trim(w1,loc1,e1);
      const modified=[r0.modified,r1.modified].filter(Boolean),removed=[r0.removed,r1.removed].filter(Boolean);
      const touched=[part,...modified,...removed];
      if(Array.isArray(opts.touched))opts.touched.push(...touched);
      return {changed:true,added:[],removed,modified,touched};
    }
    return empty;
  }
  // Automatic junctions for any touched schematic wires (route commit, wire drag, part move/rotate/mirror,
  // paste). Places a junction where a wire end or corner lands strictly on another wire's interior (T-join),
  // or where 3+ wire arms meet at a vertex. Bare 4-way crossings of continuous segments never get a dot.
  function autoJunctions(doc,wires=null,opts={}){
    const out=[];
    if(doc?.kind!=="schematic")return out;
    if(!opts.force && globalThis.WafflePref?.get?.("schematic.autoJunctions",true)===false)return out;
    const all=doc.items.filter(i=>i.kind==="wire" && !A.isImplicitWire?.(i) && i.points?.length>=2);
    if(all.length<2)return out;
    const list=wires==null?all:(Array.isArray(wires)||wires instanceof Set?[...wires]:[wires]).filter(w=>w?.kind==="wire" && !A.isImplicitWire?.(w) && w.points?.length>=2 && doc.items.includes(w));
    if(!list.length)return out;
    const inside=(p,w,b)=>{
      if(p[0]<b[0]||p[0]>b[2]||p[1]<b[1]||p[1]>b[3])return false;
      const pts=w.points;
      for(let n=1;n<pts.length;n++){
        if(A.nearSegment(p,pts[n-1],pts[n])<contact && !same(p,pts[n-1]) && !same(p,pts[n]))return true;
      }
      return false;
    };
    const at=new Set(doc.items.filter(i=>i.kind==="junction").map(i=>A.pointKey([i.x,i.y])));
    const add=p=>{
      const k=A.pointKey(p);if(at.has(k))return;
      at.add(k);
      const j={id:A.id(),kind:"junction",x:p[0],y:p[1]};
      doc.items.push(j);out.push(j);
      if(Array.isArray(opts.touched))opts.touched.push(j);
    };
    const armCount=new Map(),armPoint=new Map();
    const CELL=25.4,boxes=new Array(all.length),indexOf=new Map(),buckets=new Map(),large=[];
    for(let idx=0;idx<all.length;idx++){
      const w=all[idx],pts=w.points;
      indexOf.set(w,idx);
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(let i=0;i<pts.length;i++){
        const p=pts[i],k=A.pointKey(p);
        if(p[0]<x0)x0=p[0];if(p[0]>x1)x1=p[0];if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];
        const arms=(i>0 && !same(pts[i-1],p)?1:0)+(i+1<pts.length && !same(pts[i+1],p)?1:0);
        if(arms){armCount.set(k,(armCount.get(k)||0)+arms);armPoint.set(k,p);}
      }
      const b=[x0-contact,y0-contact,x1+contact,y1+contact];
      boxes[idx]=b;
      const gx0=Math.floor(b[0]/CELL),gx1=Math.floor(b[2]/CELL),gy0=Math.floor(b[1]/CELL),gy1=Math.floor(b[3]/CELL);
      if((gx1-gx0+1)*(gy1-gy0+1)>64){large.push(idx);continue;}
      for(let gx=gx0;gx<=gx1;gx++)for(let gy=gy0;gy<=gy1;gy++){
        const ck=gx+","+gy;
        let arr=buckets.get(ck);if(!arr){arr=[];buckets.set(ck,arr);}
        arr.push(idx);
      }
    }
    const seen=new Uint32Array(all.length);
    let stamp=0;
    const checkSet=new Set(list);
    for(const wire of checkSet){
      for(const p of wire.points){
        const k=A.pointKey(p);
        if((armCount.get(k)||0)>=3)add(armPoint.get(k));
      }
      const wi=indexOf.get(wire);
      if(wi==null)continue;
      const bw=boxes[wi];
      stamp++;
      seen[wi]=stamp;
      const testPair=oi=>{
        if(seen[oi]===stamp)return;
        seen[oi]=stamp;
        const bo=boxes[oi];
        if(bw[2]<bo[0]||bw[0]>bo[2]||bw[3]<bo[1]||bw[1]>bo[3])return;
        const other=all[oi];
        for(const p of wire.points)if(inside(p,other,bo))add(p);
        for(const p of other.points)if(inside(p,wire,bw))add(p);
      };
      const gx0=Math.floor(bw[0]/CELL),gx1=Math.floor(bw[2]/CELL),gy0=Math.floor(bw[1]/CELL),gy1=Math.floor(bw[3]/CELL);
      if((gx1-gx0+1)*(gy1-gy0+1)>64){
        for(let oi=0;oi<all.length;oi++)testPair(oi);
      }else{
        for(const oi of large)testPair(oi);
        for(let gx=gx0;gx<=gx1;gx++)for(let gy=gy0;gy<=gy1;gy++){
          const arr=buckets.get(gx+","+gy);
          if(arr)for(const oi of arr)testPair(oi);
        }
      }
    }
    return out;
  }
  return {begin,place,endpointAt,splitForPart,autoJunctions};
})();
