"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");

globalThis.WaffleWireEdit = (() => {
  const A=Waffle;
  // Same contact tolerance as the schematic connectivity model, in millimetres.
  const contact=0.00011;
  const copy=p=>p.slice();
  const axis=(a,b)=>a[1]===b[1] && a[0]!==b[0]?0:a[0]===b[0] && a[1]!==b[1]?1:null;
  const same=(a,b)=>A.same(a,b);
  const on=(p,a,b)=>A.nearSegment(p,a,b)<contact;
  /** @param {any} x one item, a list or a Set */
  const listOf=x=>Array.isArray(x)?x:x instanceof Set?[...x]:x?[x]:[];
  /** The library as a map, from a Map or a plain object keyed by def id. */
  const defMapOf=defs=>defs?.get?defs:{get:id=>defs?.[id]};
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
      if(item.kind==="wire"){
        const pts=A.wireVertices(item.points);
        for(let i=0;i<pts.length;i++){
          add(pts[i]);
          if(i){
            const f=pts[i-1],t=pts[i];
            if(on(a,f,t))add(a);
            if(on(b,f,t))add(b);
          }
        }
      }else for(const point of A.terminalContacts(item,defs))add(point);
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
      if(result.length>=3 && same(fixed,next) && same(result[1],next) && A.nearSegment(result[0],result[1],result[2])<contact){
        const blocked=anchors(doc,wire,defs,result[0],result[1],query).some(p=>!same(p,result[0]));
        if(!blocked){
          result.splice(1,1);
          if(result.length>=2 && same(result[0],result[1]))result.splice(1,1);
        }
      }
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
    // Segment drag (orthogonal or any-angle): translate parallel along the segment normal while
    // keeping interior taps fixed and sliding unanchored adjacent bends along their lines.
    const dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
    if(!(len>1e-9))return null;
    const ux=dx/len,uy=dy/len,nx=-uy,ny=ux;
    const norm=p=>along===null?[Math.round(p[0]*1e6)/1e6,Math.round(p[1]*1e6)/1e6]:p;
    const proj=p=>(p[0]-a[0])*ux+(p[1]-a[1])*uy;
    const stops=new Set([0,len]);
    for(const p of support){const s=proj(p);if(s>contact && s<len-contact)stops.add(s);}
    const ordered=[...stops].sort((x,y)=>x-y),pickS=proj(pick.at);
    let n=0;while(n<ordered.length-2 && pickS>=ordered[n+1]-contact)n++;
    const sL=ordered[n],sR=ordered[n+1];
    const left=sL===0?a:[a[0]+sL*ux,a[1]+sL*uy],right=sR===len?b:[a[0]+sR*ux,a[1]+sR*uy];
    const first=same(left,a),last=same(right,b);
    let lower=-Infinity,upper=Infinity;
    function slideInfo(endpoint,neighbor){
      if(!neighbor || support.some(q=>same(q,endpoint)))return null;
      if(along!==null && axis(endpoint,neighbor)!==1-along)return null;
      const vx=neighbor[0]-endpoint[0],vy=neighbor[1]-endpoint[1],vlen=Math.hypot(vx,vy);
      if(!(vlen>1e-9))return null;
      const denom=vx*nx+vy*ny;
      if(Math.abs(denom)<1e-6*vlen)return null;
      let maxK=1;
      for(const q of [neighbor,...anchors(doc,wire,defs,endpoint,neighbor,query)]){
        if(same(q,endpoint))continue;
        const k=((q[0]-endpoint[0])*vx+(q[1]-endpoint[1])*vy)/(vlen*vlen);
        if(k>1e-9 && k<maxK)maxK=k;
      }
      const bound=maxK*denom;
      if(denom>0)upper=Math.min(upper,bound);else lower=Math.max(lower,bound);
      return {endpoint,vx,vy,denom};
    }
    const leftSlide=first?slideInfo(a,original[index-1]):null;
    const rightSlide=last?slideInfo(b,original[index+2]):null;
    const posAt=(pt,slide,d)=>norm(slide?[slide.endpoint[0]+(d/slide.denom)*slide.vx,slide.endpoint[1]+(d/slide.denom)*slide.vy]:[pt[0]+d*nx,pt[1]+d*ny]);
    return {
      pointsAt(pointer,grid){
        let d;
        if(along!==null){
          const ac=1-along;
          let delta=pointer[ac]-press[ac];
          if(Math.abs(delta)>1e-10 && grid>0)delta=A.snap(a[ac]+delta,grid)-a[ac];
          d=delta*(ac?ny:nx);
        }else{
          let sx=pointer[0]-press[0],sy=pointer[1]-press[1];
          if(Math.hypot(sx,sy)>1e-10 && grid>0){sx=A.snap(a[0]+sx,grid)-a[0];sy=A.snap(a[1]+sy,grid)-a[1];}
          d=sx*nx+sy*ny;
        }
        d=Math.max(lower,Math.min(upper,d));
        if(Math.abs(d)<1e-10)return original.map(copy);
        const pL=posAt(left,leftSlide,d),pR=posAt(right,rightSlide,d);
        if((pR[0]-pL[0])*ux+(pR[1]-pL[1])*uy<=1e-6)return original.map(copy);
        const result=[];
        const add=p=>{if(!result.length || !same(result[result.length-1],p))result.push(copy(p));};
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
  // A plan's apply returns the objects it changed or added.
  // defs: the library, so a part's pins count as contacts.
  function place(doc,mode,p,tolerance,query,defs=new Map()){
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
      // A dot placed on an automatic one makes it the user's: it stays when its wires no longer need it.
      if(junction?.auto)return {changed:true,message:"Junction placed",apply(){return [manualFor(doc,junction),junction];}};
      if(junction)return no("A junction already exists here.");
      return {changed:true,message:"Junction placed",apply(){const made={id:A.id(),kind:"junction",x:at[0],y:at[1]};doc.items.push(made);return [made];}};
    }
    if(!target.inside)return no("Choose a point between the wire ends.");
    if(!junction){
      // Splitting creates an endpoint. At a bare crossing it would also join two previously distinct
      // signals under schematic contact rules, unless a wire vertex or another object's contact (a pin,
      // net label, power port, port, off-sheet connector or sheet entry: Waffle.terminalContacts) joins them there.
      let connects=false,crossed=false;
      for(const i of candidates){
        if(i.kind==="wire"){
          const pts=A.wireVertices(i.points);
          if(pts.some(point=>same(point,at)))connects=true;
          if(i!==wire && pts.some((point,j)=>j>0&&on(at,pts[j-1],point)))crossed=true;
        }else if(A.terminalContacts(i,defs).some(point=>same(point,at)))connects=true;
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
      return [wire,other];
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
    const def=defMapOf(defs).get(part.def);
    if(!def || globalThis.WaffleSchObjects?.notElectrical?.(part,def))return empty;
    const pins=A.pins(part,def,"schematic").filter(p=>!p.hidden);
    if(pins.length!==2 || same(pins[0].at,pins[1].at))return empty;
    const [p0,p1]=[pins[0].at,pins[1].at],query=opts.query;
    // opts.before: the pin positions before the edit. A wire is cut only where a pin newly landed on
    // it, so rotating or mirroring a part in place over a wire it already sat on leaves the net whole.
    if(opts.before?.has(A.pointKey(p0))&&opts.before.has(A.pointKey(p1)))return empty;
    const candidates=(query?query(around(p0,p1,contact)):doc.items).filter(i=>i.kind==="wire" && !A.isImplicitWire?.(i) && i.points?.length>=2);
    // Not Waffle.terminalContacts: a cut must miss anything a wire visibly touches (drawn hotspots, bus
    // labels) and may cross a hidden pin.
    const contactsOf=(item,fn,wireFn)=>{
      if(item.kind==="part")return A.pins(item,defMapOf(defs).get(item.def),"schematic").some(pin=>!pin.hidden && fn(pin.at));
      if(item.kind==="junction" || item.kind==="netlabel")return fn([item.x,item.y]);
      if(item.kind==="wire" && !A.isImplicitWire?.(item))return wireFn(item);
      return (globalThis.WaffleSchObjects?.hotspots?.(item)||[]).some(fn);
    };
    const half=(w,loc,head)=>head?cleanPoints([...w.points.slice(0,loc.index+1),loc.at]):cleanPoints([loc.at,...w.points.slice(loc.index+1)]);
    const finish=(added,removed,modified)=>{
      const touched=[part,...modified,...added,...removed];
      if(Array.isArray(opts.touched))opts.touched.push(...touched);
      return {changed:true,added,removed,modified,touched};
    };
    // Check whether any stationary contact lies strictly inside the sub-polyline between aLoc and bLoc.
    // For co-splitting wires in splitPlans, only their surviving halves (outside their removed span) count as taps.
    const polyList=(w,splitPlans)=>{
      const halves=splitPlans?.get(w);
      return halves||[w.points];
    };
    function hasInteriorTap(wire,aLoc,bLoc,splitPlans=null){
      const spanPts=[aLoc.at,...wire.points.slice(aLoc.index+1,bLoc.index+1),bLoc.at],sb=A.bounds(spanPts);
      const near=query?query([sb[0]-contact,sb[1]-contact,sb[2]+contact,sb[3]+contact]):doc.items;
      const strictlyBetween=pt=>{
        if(same(pt,aLoc.at) || same(pt,bLoc.at))return false;
        const loc=locateOnWire(wire,pt);
        return !!loc && loc.distAlong>aLoc.distAlong+contact && loc.distAlong<bLoc.distAlong-contact;
      };
      const wVerts=A.wireVertices(wire.points);
      const interiorVerts=wVerts.filter(v=>strictlyBetween(v));
      const touchesPoly=pts=>{
        if(pts.length<2)return false;
        const vPts=A.wireVertices(pts);
        return vPts.some(strictlyBetween)||interiorVerts.some(v=>pts.some((q,n)=>n>0&&on(v,pts[n-1],q)));
      };
      const wireTaps=w=>polyList(w,splitPlans).some(touchesPoly);
      return near.some(item=>item!==wire && item!==part && contactsOf(item,strictlyBetween,wireTaps));
    }
    function hasJointTap(joint,w0,w1,splitPlans){
      const nearJoint=query?query(around(joint,joint,contact)):doc.items;
      const touchesJoint=pts=>pts.length>=2&&pts.some((q,n)=>same(q,joint)||n>0&&on(joint,pts[n-1],q));
      return nearJoint.some(it=>it!==w0 && it!==w1 && it!==part && contactsOf(it,q=>same(q,joint),w=>polyList(w,splitPlans).some(touchesJoint)));
    }
    const exclude=opts.exclude;
    const on0=[],on1=[],added=[],removed=[],modified=[],plans=[];
    const planByWire=new Map();
    for(const wire of candidates){
      if(exclude?.has(wire))continue;
      const l0=locateOnWire(wire,p0),l1=locateOnWire(wire,p1);
      if(l0)on0.push([wire,l0]);
      if(l1)on1.push([wire,l1]);
      if(!l0 || !l1 || Math.abs(l0.distAlong-l1.distAlong)<contact)continue;
      const [aLoc,bLoc]=l0.distAlong<l1.distAlong?[l0,l1]:[l1,l0];
      const left=half(wire,aLoc,true),right=half(wire,bLoc,false);
      const halves=[];if(left.length>=2)halves.push(left);if(right.length>=2)halves.push(right);
      plans.push({kind:"single",wire,aLoc,bLoc,left,right});
      planByWire.set(wire,halves);
    }
    // Also collect two separate wires meeting end-to-end strictly between the two pins.
    for(const [w0,loc0] of on0){
      if(planByWire.has(w0))continue;
      const ends0=[w0.points[0],w0.points.at(-1)];
      for(const [w1,loc1] of on1){
        if(w0===w1 || planByWire.has(w1))continue;
        const ends1=[w1.points[0],w1.points.at(-1)];
        let joint=null,e0=-1,e1=-1;
        for(let i=0;i<2;i++)for(let j=0;j<2;j++)if(same(ends0[i],ends1[j])){joint=ends0[i];e0=i;e1=j;}
        if(!joint || same(joint,p0) || same(joint,p1))continue;
        const j0=locateOnWire(w0,joint),j1=locateOnWire(w1,joint);
        if(!j0 || !j1)continue;
        const [a0,b0]=loc0.distAlong<j0.distAlong?[loc0,j0]:[j0,loc0];
        const [a1,b1]=loc1.distAlong<j1.distAlong?[loc1,j1]:[j1,loc1];
        const keep0=half(w0,loc0,e0===1),keep1=half(w1,loc1,e1===1);
        plans.push({kind:"pair",w0,w1,joint,a0,b0,a1,b1,keep0,keep1});
        planByWire.set(w0,keep0.length>=2?[keep0]:[]);
        planByWire.set(w1,keep1.length>=2?[keep1]:[]);
        break;
      }
    }
    if(plans.length){
      const active=new Set(plans);
      let pruned=true;
      while(pruned){
        pruned=false;
        for(const s of active){
          const blocked=s.kind==="single"
            ? hasInteriorTap(s.wire,s.aLoc,s.bLoc,planByWire)
            : hasJointTap(s.joint,s.w0,s.w1,planByWire) || hasInteriorTap(s.w0,s.a0,s.b0,planByWire) || hasInteriorTap(s.w1,s.a1,s.b1,planByWire);
          if(blocked){
            active.delete(s);
            if(s.kind==="single")planByWire.delete(s.wire);
            else{planByWire.delete(s.w0);planByWire.delete(s.w1);}
            pruned=true;
          }
        }
      }
      for(const s of plans){
        if(!active.has(s))continue;
        if(s.kind==="single"){
          const {wire,left,right}=s,idx=doc.items.indexOf(wire);
          if(idx<0)continue;
          if(left.length>=2 && right.length>=2){
            const other={...wire,id:A.id(),points:right};
            delete other.schSource;delete other.sourceRecord;delete other.net;
            wire.points=left;doc.items.splice(idx+1,0,other);
            modified.push(wire);added.push(other);
          }else if(left.length>=2 || right.length>=2){
            wire.points=left.length>=2?left:right;modified.push(wire);
          }else{
            doc.items.splice(idx,1);removed.push(wire);
          }
        }else{
          for(const [w,pts] of [[s.w0,s.keep0],[s.w1,s.keep1]]){
            if(pts.length>=2){w.points=pts;modified.push(w);}
            else{const k=doc.items.indexOf(w);if(k>=0){doc.items.splice(k,1);removed.push(w);}}
          }
        }
      }
    }
    if(added.length || removed.length || modified.length)return finish(added,removed,modified);
    return empty;
  }
  // Whether an object is a part with nothing on any of its pins.
  function loose(doc,defs,item){
    if(item.kind!=="part")return false;
    const nodes=[],{byWire}=A.connectivity(doc,defs,nodes),own=item.id+"/";
    const others=new Set([...byWire.values(),...nodes.filter(([key])=>!key.startsWith(own)).map(([,net])=>net)]);
    return nodes.every(([key,net])=>!key.startsWith(own)||!others.has(net));
  }
  // Whether finish() would set a lone part into a wire: both its pins land on one net and the cut parts them.
  function inserts(doc,defs,items,beforePolys){
    const parts=items.filter(i=>i.kind==="part");
    if(parts.length!==1)return false;
    const copies=new Map(doc.items.map(i=>[i,{...i}])),sheet={...doc,items:[...copies.values()]},nets=()=>{
      const groups=A.pinGroups(sheet.items,defs);
      return new Set(A.pins(parts[0],defs.get(parts[0].def),"schematic").map(p=>groups.get(parts[0].id+"/"+p.number))).size;
    };
    if(nets()!==1)return false;
    finish(sheet,defs,items.map(i=>copies.get(i)),{allowSplit:true,beforePolys});
    return nets()===2;
  }
  // The one rule for an automatic junction at p, which placing and pruning both ask (#382): wire corners
  // or ends meet there in three or more directions, or a wire ends or bends there on another wire's
  // interior, off its line (a T). Two wires that only pass through cross unconnected and get no dot.
  // A wire passing over a pin end, or over a power port, port, off-sheet connector or sheet entry, is joined
  // to it as connectivity joins them, and gets a dot too (Altium's compiler-generated junction). A net label
  // names the wire under it and gets none.
  // items: at least the wires and terminals near p; with via, only a T or a pass-over that item takes part
  // in counts (what an edit touched). defs: the library, for pins.
  function needsJunction(p,items,via=null,defs=new Map()){
    const dirs=[],at=[];
    const ray=(v,q)=>{
      if(!q||same(v,q))return;
      const dx=q[0]-v[0],dy=q[1]-v[1],len=Math.hypot(dx,dy);if(!len)return;
      const ux=dx/len,uy=dy/len;
      if(!dirs.some(([vx,vy])=>Math.abs(ux*vy-uy*vx)<=1e-6&&ux*vx+uy*vy>0))dirs.push([ux,uy]);
    };
    const runs=[],terms=[];
    for(const w of items){
      if(passesOver(w)){terms.push(w);continue;}
      if(w.kind!=="wire"||A.isImplicitWire?.(w)||!(w.points?.length>=2))continue;
      const pts=A.wireVertices(w.points);runs.push([w,pts]);
      for(let i=0;i<pts.length;i++)if(same(pts[i],p)){ray(pts[i],pts[i-1]);ray(pts[i],pts[i+1]);at.push([w,pts,i]);}
    }
    if(dirs.length>=3)return true;
    // A side of this wire's vertex leaves the segment (a,b) of another wire's line.
    const offLine=(pts,i,a,b)=>{
      const v=pts[i],dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
      if(!len)return false;
      for(const q of [pts[i-1],pts[i+1]]){
        if(!q||same(v,q))continue;
        const qx=q[0]-v[0],qy=q[1]-v[1];
        if(Math.abs(dx*qy-dy*qx)>1e-6*len*Math.hypot(qx,qy))return true;
      }
      return false;
    };
    for(const [w,pts,i] of at)for(const [o,other] of runs){
      if(o===w||via&&w!==via&&o!==via)continue;
      for(let n=1;n<other.length;n++){
        const a=other[n-1],b=other[n];
        if(A.nearSegment(pts[i],a,b)<contact&&!same(pts[i],a)&&!same(pts[i],b)&&offLine(pts,i,a,b))return true;
      }
    }
    for(const t of terms){
      if(!A.terminalContacts(t,defs).some(q=>same(q,p)))continue;
      for(const [w,pts] of runs)if((!via||w===via||t===via)&&!pts.some(q=>same(q,p))&&pts.some((q,n)=>n&&A.nearSegment(p,pts[n-1],q)<contact))return true;
    }
    return false;
  }
  // The objects whose terminals a wire may pass over and join (needsJunction).
  const passesOver=i=>i.kind==="part"||!!globalThis.WaffleSchObjects?.KINDS?.has(i.kind);
  // Those terminals by point, skipping what a compile mask hides from connectivity: from the view's spatial
  // query when there is one, else read from the whole sheet once (one per finish, shared by its steps).
  // within(box): a map of point key -> {p, items}, at least the terminals in box; at(p): the items at p.
  function passOverIndex(doc,defs,query){
    const masked=globalThis.WaffleSchObjects?.maskedIds?.(doc,defs),live=query&&new Set(doc.items);
    const over=t=>passesOver(t)&&!masked?.has(t.id)&&(!live||live.has(t));
    const index=items=>{
      const m=new Map();
      for(const t of items)if(over(t))for(const q of A.terminalContacts(t,defs)){
        const k=A.pointKey(q);let e=m.get(k);if(!e)m.set(k,e={p:q,items:[]});if(!e.items.includes(t))e.items.push(t);
      }
      return m;
    };
    let sheet=null;
    const within=box=>query?index(query(box)):sheet??=index(doc.items);
    return {over,within,at:p=>within(around(p,p,contact)).get(A.pointKey(p))?.items||[]};
  }
  // Replace an automatic junction with a manual one under a new id, in its place in the list. A new id, not
  // the mark cleared on the old one: when a peer's concurrent edit prunes the automatic dot, the collaboration
  // merge lets that delete win over an edit, and the user's junction would go with it.
  function manualFor(doc,j){
    const {id,auto,...rest}=j,made={...rest,id:A.id()};
    doc.items[doc.items.indexOf(j)]=made;
    return made;
  }
  // Remove a set of items from the sheet, keeping the items array.
  function removeItems(doc,drop){
    if(!drop.size)return;
    let next=0;
    for(const item of doc.items)if(!drop.has(item))doc.items[next++]=item;
    doc.items.length=next;
  }
  // Of these automatic dots, the ones that join wires that would otherwise be apart. One connectivity run, on
  // the sheet without them and without any automatic junction (an automatic dot never carries a join), gives
  // each wire its group; then each dot in turn unites the groups of the wires through its point, and is kept
  // only if it joined two. Of two dots joining the same wires the first is kept. A wire vertex, a terminal or
  // a manual dot at the point already joins its wires there; a masked wire is in no group.
  function joining(doc,defs,dots){
    const loose=new Set(dots);
    const groups=A.connectivity({...doc,items:doc.items.filter(i=>!(i.kind==="junction"&&(i.auto||loose.has(i))))},defMapOf(defs)).wireGroup;
    const wires=[];
    for(const w of doc.items){
      if(w.kind!=="wire"||!groups.has(w.id))continue;
      const v=A.wireVertices(w.points),b=A.bounds(v);
      if(!b)continue;
      wires.push({g:groups.get(w.id),v,box:[b[0]-contact,b[1]-contact,b[2]+contact,b[3]+contact]});
    }
    const wireIndex=wires.length>8?WaffleSpatial.create(wires,w=>w.box,25.4):null;
    const parent=new Map(),keep=new Set();
    const root=k=>{let r=k;while(parent.has(r))r=parent.get(r);while(k!==r){const n=parent.get(k);parent.set(k,r);k=n;}return r;};
    for(const j of dots){
      const p=[j.x,j.y],roots=new Set();
      const cands=wireIndex?wireIndex.query([p[0]-contact,p[1]-contact,p[0]+contact,p[1]+contact]):wires;
      for(const {g,v} of cands)if(v.some((q,n)=>n&&on(p,v[n-1],q)))roots.add(root(g));
      if(roots.size<2)continue;
      const [first,...rest]=roots;
      for(const r of rest)parent.set(r,first);
      keep.add(j);
    }
    return keep;
  }
  // Automatic junctions for any touched schematic wires (route commit, wire drag, part move/rotate/mirror,
  // paste), at the wire vertices on or along them where needsJunction holds.
  // Each is marked auto: pruning removes only those (#382), so it applies after a paste, a channel copy or
  // a reload too. A junction placed by hand or imported has no mark and stays.
  // opts.defs: the library, so pins count; opts.terminals: objects the edit moved, whose terminals may now
  // sit on a wire; opts.query: the view's spatial query, to find terminals near the wires; opts.passOver: a
  // passOverIndex to share.
  function autoJunctions(doc,wires=null,opts={}){
    const out=[];
    if(doc?.kind!=="schematic")return out;
    if(!opts.force && globalThis.WafflePref?.get?.("schematic.autoJunctions",true)===false)return out;
    const {defs=new Map(),query=null}=opts,passOver=opts.passOver||passOverIndex(doc,defs,query),terminals=(opts.terminals||[]).filter(passOver.over);
    const rawAll=doc.items.filter(i=>i.kind==="wire" && !A.isImplicitWire?.(i) && i.points?.length>=2);
    if(!rawAll.length)return out;
    const termPoints=terminals.flatMap(t=>A.terminalContacts(t,defs));
    // When finishing a subset of wires, pre-filter doc wires to those whose raw bounding box
    // overlaps the dirty wires' union bounding box so untouched wires on large sheets are skipped.
    let all=rawAll,targetList=null;
    if(wires!=null){
      const rawSet=new Set(rawAll);
      targetList=listOf(wires).filter(w=>rawSet.has(w));
      if(!targetList.length&&!termPoints.length)return out;
      if(targetList.length*4<rawAll.length){
        let tx0=Infinity,ty0=Infinity,tx1=-Infinity,ty1=-Infinity;
        for(const p of [...targetList.flatMap(w=>w.points),...termPoints]){
          if(p[0]<tx0)tx0=p[0];if(p[0]>tx1)tx1=p[0];if(p[1]<ty0)ty0=p[1];if(p[1]>ty1)ty1=p[1];
        }
        tx0-=contact;ty0-=contact;tx1+=contact;ty1+=contact;
        all=[];
        for(const w of rawAll){
          let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
          for(const p of w.points){if(p[0]<x0)x0=p[0];if(p[0]>x1)x1=p[0];if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];}
          if(x1>=tx0&&x0<=tx1&&y1>=ty0&&y0<=ty1)all.push(w);
        }
        if(!all.length)return out;
      }
    }
    const onWire=(p,pts,b)=>{
      if(p[0]<b[0]||p[0]>b[2]||p[1]<b[1]||p[1]>b[3])return false;
      for(let n=1;n<pts.length;n++)if(A.nearSegment(p,pts[n-1],pts[n])<contact)return true;
      return false;
    };
    const CELL=25.4,entries=new Array(all.length),indexOf=new Map();
    let ax0=Infinity,ay0=Infinity,ax1=-Infinity,ay1=-Infinity;
    for(let idx=0;idx<all.length;idx++){
      const w=all[idx],pts=A.wireVertices(w.points);
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(let i=0;i<pts.length;i++){
        const p=pts[i];
        if(p[0]<x0)x0=p[0];if(p[0]>x1)x1=p[0];if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];
      }
      const box=[x0-contact,y0-contact,x1+contact,y1+contact];
      if(box[0]<ax0)ax0=box[0];if(box[1]<ay0)ay0=box[1];if(box[2]>ax1)ax1=box[2];if(box[3]>ay1)ay1=box[3];
      entries[idx]={w,pts,box};
      indexOf.set(w,idx);
    }
    const wireIndex=entries.length>8?WaffleSpatial.create(entries,e=>e.box,CELL):null;
    // The terminals near the wires, by point: the objects a wire may pass over (needsJunction).
    let termState=null;
    const termAt=()=>{
      if(termState)return termState;
      const map=new Map([...passOver.within([ax0,ay0,ax1,ay1])].map(([k,e])=>[k,{p:e.p,items:e.items.slice()}]));
      for(const t of terminals)for(const q of A.terminalContacts(t,defs)){
        const k=A.pointKey(q);let e=map.get(k);if(!e)map.set(k,e={p:q,items:[]});if(!e.items.includes(t))e.items.push(t);
      }
      const list=[...map.values()];
      const index=list.length>16?WaffleSpatial.create(list,e=>[e.p[0],e.p[1],e.p[0],e.p[1]],CELL):null;
      return termState={map,list,index};
    };
    const at=new Set(doc.items.filter(i=>i.kind==="junction").map(i=>A.pointKey([i.x,i.y])));
    const add=(p,via)=>{
      const k=A.pointKey(p);if(at.has(k))return;
      const nearWires=wireIndex?wireIndex.query([p[0]-contact,p[1]-contact,p[0]+contact,p[1]+contact]).map(e=>e.w):all;
      if(!needsJunction(p,[...nearWires,...(termAt().map.get(k)?.items||[])],via,defs))return;
      at.add(k);
      const j={id:A.id(),kind:"junction",x:p[0],y:p[1],auto:true};
      doc.items.push(j);out.push(j);
      if(Array.isArray(opts.touched))opts.touched.push(j);
    };
    // A moved object's terminal that now sits on a wire.
    for(const t of terminals)for(const q of A.terminalContacts(t,defs))add(q,t);
    const list=targetList?targetList.filter(w=>indexOf.has(w)):all;
    if(!list.length)return out;
    const {list:tList,index:tIndex}=termAt();
    for(const wire of new Set(list)){
      const e=entries[indexOf.get(wire)],bw=e.box,wPts=e.pts;
      // The candidates: the touched wire's own vertices, the vertices of nearby wires that lie on it, and
      // the terminals it passes over.
      for(const p of wPts)add(p,wire);
      for(const {p} of tIndex?tIndex.query(bw):tList)if(onWire(p,wPts,bw))add(p,wire);
      for(const o of wireIndex?wireIndex.query(bw):entries){
        if(o.w===wire)continue;
        if(!wireIndex&&(bw[2]<o.box[0]||bw[0]>o.box[2]||bw[3]<o.box[1]||bw[1]>o.box[3]))continue;
        for(const q of o.pts)if(onWire(q,wPts,bw))add(q,wire);
      }
    }
    return out;
  }
  // The items near a point that needsJunction should see: from the view's spatial query plus the items
  // this edit touched (the index may not hold them yet), else the sheet's wires whose box is near and its
  // terminals at the point. passOver: the edit's passOverIndex.
  function nearItems(doc,query,passOver,extra=[]){
    if(!query){
      const entries=[];
      for(const i of doc.items)if(i.kind==="wire"&&!A.isImplicitWire?.(i)&&i.points?.length>=2){
        const b=A.bounds(i.points);
        if(b)entries.push({w:i,box:[b[0]-contact,b[1]-contact,b[2]+contact,b[3]+contact]});
      }
      const wireIndex=entries.length>8?WaffleSpatial.create(entries,e=>e.box,25.4):null;
      return p=>{
        const ws=wireIndex
          ? wireIndex.query([p[0]-contact,p[1]-contact,p[0]+contact,p[1]+contact]).map(e=>e.w)
          : entries.filter(e=>!(p[0]<e.box[0]||p[0]>e.box[2]||p[1]<e.box[1]||p[1]>e.box[3])).map(e=>e.w);
        return [...ws,...passOver.at(p)];
      };
    }
    const live=new Set(doc.items.map(i=>i.id));
    return p=>{
      const seen=new Set(),list=[];
      for(const i of [...query(around(p,p,contact)),...extra])if(i&&live.has(i.id)&&!seen.has(i)&&(!passesOver(i)||passOver.over(i))){seen.add(i);list.push(i);}
      return list;
    };
  }
  // Remove the auto junctions on touched wire paths that needsJunction no longer holds for, so a sheet
  // keeps exactly the automatic dots it would place.
  function pruneJunctions(doc,defs,wires,extraPolys=[],opts={}){
    const removed=[];
    if(doc?.kind!=="schematic")return removed;
    if(globalThis.WafflePref?.get?.("schematic.autoJunctions",true)===false)return removed;
    const polyEntries=[];
    const addPoly=pts=>{
      if(!(pts?.length>=2))return;
      const b=A.bounds(pts);
      if(b)polyEntries.push({pts,box:[b[0]-contact,b[1]-contact,b[2]+contact,b[3]+contact]});
    };
    for(const pts of extraPolys)addPoly(pts);
    for(const w of wires||[])addPoly(w?.points);
    if(!polyEntries.length)return removed;
    const polyIndex=polyEntries.length>8?WaffleSpatial.create(polyEntries,e=>e.box,25.4):null;
    const onTouched=p=>{
      const s=Math.max(1e-9,(Math.abs(p[0])+Math.abs(p[1]))*1e-12);
      const cands=polyIndex?polyIndex.query([p[0]-s,p[1]-s,p[0]+s,p[1]+s]):polyEntries;
      for(const {pts,box:b} of cands){
        if(!polyIndex&&(p[0]<b[0]-s||p[0]>b[2]+s||p[1]<b[1]-s||p[1]>b[3]+s))continue;
        for(let n=1;n<pts.length;n++)if(A.nearSegment(p,pts[n-1],pts[n])<contact)return true;
      }
      return false;
    };
    const candidates=[];
    for(const item of doc.items){
      // A junction bound to a record of an Altium source stays: that copy writes no removal of it.
      if(item.kind!=="junction"||item.auto!==true||item.schSource)continue;
      if(onTouched([item.x,item.y]))candidates.push(item);
    }
    if(!candidates.length)return removed;
    const near=nearItems(doc,opts.query,opts.passOver,opts.extraItems||wires||[]);
    const drop=new Set();
    for(const item of candidates){
      const p=[item.x,item.y];
      if(needsJunction(p,near(p),null,defs))continue;
      drop.add(item);removed.push(item);
    }
    removeItems(doc,drop);
    return removed;
  }
  // Snapshot polylines (and electrical terminal points) before a transform or deletion so
  // finish() can prune any auto-placed junctions that become orphaned along those paths.
  function wireSnapshot(doc,defs,items=[],query=null){
    if(doc?.kind!=="schematic")return [];
    const list=listOf(items);
    if(!list.length)return [];
    const out=[],seenWires=new Set(),seenPts=new Set();
    const defMap=defMapOf(defs);
    const addWire=w=>{
      if(w?.kind==="wire"&&!A.isImplicitWire?.(w)&&w.points?.length>=2&&!seenWires.has(w)){
        seenWires.add(w);
        out.push(w.points.map(copy));
      }
    };
    const addPt=pt=>{
      const k=A.pointKey(pt);
      if(seenPts.has(k))return;
      seenPts.add(k);
      out.push([copy(pt),copy(pt)]);
      if(query){
        for(const o of query(around(pt,pt,0.02)))if(o.kind==="wire"&&!seenWires.has(o)&&!A.isImplicitWire?.(o)&&o.points?.length>=2&&
          (same(o.points[0],pt)||same(o.points.at(-1),pt)))addWire(o);
      }
    };
    for(const item of list){
      if(!item)continue;
      if(item.kind==="wire")addWire(item);
      else for(const pt of A.terminalContacts(item,defMap))addPt(pt);
    }
    if(!query&&seenPts.size){
      for(const o of doc.items){
        if(o.kind==="wire"&&!seenWires.has(o)&&!A.isImplicitWire?.(o)&&o.points?.length>=2&&
          (seenPts.has(A.pointKey(o.points[0]))||seenPts.has(A.pointKey(o.points.at(-1)))))addWire(o);
      }
    }
    return out;
  }
  // Canonical schematic post-edit wire finish: optional drop-in split for a single part,
  // auto-junction placement on touched wires, and orphan auto-junction pruning along
  // touched & prior wire paths. Returns every added, modified, or removed item.
  function finish(doc,defs,items=[],opts={}){
    const out=[];
    if(doc?.kind!=="schematic")return out;
    const list=listOf(items);
    const {allowSplit=false,beforePolys=[],query,invalidate,forceSplit=false}=opts,defMap=defMapOf(defs);
    if(list.length)invalidate?.(list);
    const ws=list.filter(x=>x?.kind==="wire");
    const parts=list.filter(x=>x?.kind==="part");
    if(allowSplit&&parts.length===1){
      const def=defMap.get(parts[0].def);
      const pinKeys=new Set(A.pins(parts[0],def,"schematic").map(p=>A.pointKey(p.at)));
      const isCarriedTag=x=>{
        if(x?.kind==="netlabel")return pinKeys.has(A.pointKey([x.x,x.y]));
        return !!globalThis.WaffleSchObjects?.KINDS?.has(x?.kind)&&(globalThis.WaffleSchObjects.netSources(x)||[]).some(([pt])=>pinKeys.has(A.pointKey(pt)));
      };
      if(list.every(x=>x===parts[0]||x?.kind==="wire"||x?.kind==="junction"||isCarriedTag(x))){
        const before=new Set(beforePolys.filter(q=>q.length===2&&same(q[0],q[1])).map(q=>A.pointKey(q[0]))); // wireSnapshot's terminal points
        const sp=splitForPart(doc,defs,parts[0],{exclude:new Set(ws),query,force:forceSplit,before});
        if(sp.changed){out.push(...sp.touched);invalidate?.(sp.touched);}
      }
    }
    const postWs=[...ws,...out.filter(x=>x?.kind==="wire")],terminals=list.filter(x=>x&&x.kind!=="wire");
    const passOver=passOverIndex(doc,defMap,query);
    if(postWs.length||terminals.length)out.push(...autoJunctions(doc,postWs,{defs:defMap,query,terminals,passOver}));
    // A junction this edit moved, pasted or added: where the rule holds it is (or becomes) automatic, as a
    // dot moved with its wires. Where it does not, an automatic one is removed like any other, unless it joins
    // wires that would otherwise be apart (a dot dropped on a bare crossing, joining): then it becomes manual,
    // so no later edit prunes it and splits the net. A manual one stays as it is, and so does one bound to a
    // record of an Altium source (as pruning leaves it), which that copy could not write otherwise.
    const dots=list.filter(x=>x?.kind==="junction"&&!x.schSource);
    if(dots.length){
      const kept=new Set(doc.items),near=nearItems(doc,query,passOver,[...list,...out]),loose=[];
      for(const j of dots){
        if(!kept.has(j)||!!j.auto===needsJunction([j.x,j.y],near([j.x,j.y]),null,defMap))continue;
        if(j.auto)loose.push(j);else{j.auto=true;out.push(j);}
      }
      if(loose.length){
        const keep=joining(doc,defMap,loose);
        for(const j of loose)out.push(...keep.has(j)?[manualFor(doc,j),j]:[j]);
        removeItems(doc,new Set(loose.filter(j=>!keep.has(j))));
      }
    }
    if(postWs.length||beforePolys.length){
      out.push(...pruneJunctions(doc,defMap,postWs,beforePolys,{query,passOver,extraItems:[...list,...out]}));
    }
    A.locks.automatic("attached",out.filter(x=>x.kind==="junction"));
    return out;
  }
  function finishForHost(doc,host,items=[],opts={}){
    if(doc?.kind!=="schematic")return [];
    const defs=opts.defs||host?.defs?.()||new Map((host?.project?.()?.library||[]).map(d=>[d.id,d]));
    const invalidate=host?.invalidateDocument?xs=>host.invalidateDocument(doc.id,true,xs):undefined;
    const query=invalidate&&host?.view?.()?.query?b=>host.view().query(doc,defs,b):undefined;
    return finish(doc,defs,items,{...opts,query,invalidate});
  }
  WaffleKernelHost.when("apiCalls", C => C.provideTransactionHost("wireEdit", {wireSnapshot, finish}), "tx:wireEdit");
  return {begin,place,endpointAt,splitForPart,loose,inserts,autoJunctions,wireSnapshot,finish,finishForHost};
})();
