"use strict";

// Siemens ODB++Design 8.1 update 4, Product Model, Step, Layer and Symbols chapters.
// https://odbplusplus.com/wp-content/uploads/sites/2/2024/08/odb_spec_user.pdf
globalThis.WaffleODB = (() => {
  const G = globalThis;
  const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  const digits = value => String(Math.round(value * 1e6) / 1e6);
  const direction = arc => arc.ccw ? "N" : "Y";
  const same = (a,b) => a[0] === b[0] && a[1] === b[1];
  const cleanName = value => String(value).toLowerCase().replace(/[^a-z0-9_+.-]+/g, "_").replace(/^[^a-z0-9]+|[._-]+$/g, "");
  const nameOf = (value, fallback) => cleanName(value).slice(0, 42) || fallback;
  const odbText = value => String(value ?? "").replace(/[\r\n]+/g, " ").replace(/;/g, "_").replace(/[^\x20-\x7e]/g, "?").trim();
  const cwPoints = points => G.WaffleBoardShape.polyArea(points) < 0 ? points.slice().reverse() : points;
  const block = (type, fields) => type + " {\n" + Object.entries(fields).map(([key,value]) => key + "=" + value).join("\n") + "\n}\n";
  const text = lines => lines.join("\n") + "\n";
  const linear = points => points.map((a,i) => ({kind:"line", a, b:points[(i+1)%points.length]}));
  const angle = degrees => {
    const d = Number.isFinite(degrees) ? ((degrees % 360) + 360) % 360 : 0;
    return String((Math.round(d * 1e6) % 360e6) / 1e6);
  };
  const decimal = (value, dp = 8) => {
    const s = value.toFixed(dp).replace(/\.?0+$/, "");
    return s === "-0" ? "0" : s;
  };

  let standardFontData;
  function standardFont() {
    if (standardFontData) return standardFontData;
    // The required font is unit-independent. Waffle's stroke grid runs from
    // x=0 to 4 and y=-2 to 7. Lift the baseline to the lower-left origin.
    const rows=["XSIZE 0.4","YSIZE 0.9","OFFSET 0.2"];
    for (let code=33;code<=126;code++) {
      const character=String.fromCharCode(code);
      rows.push("CHAR "+character);
      for (const points of G.WaffleFabOutputs.glyphs.get(character)) {
        for (let i=1;i<points.length;i++) {
          const [x1,y1]=points[i-1], [x2,y2]=points[i];
          rows.push("LINE "+[x1/10,(y1+2)/10,x2/10,(y2+2)/10].map(digits).join(" ")+" P R 0.03");
        }
      }
      rows.push("ECHAR");
    }
    standardFontData=text(rows);
    return standardFontData;
  }

  // Deterministic POSIX ustar and RFC 1952 framing. Reuse the offline raw DEFLATE encoder
  // already used for native STEP references, on desktop and JavaScriptCore alike.
  function tgz(root, files) {
    const directories = new Set([root]), entries = [];
    const padded = length => Math.ceil(length / 512) * 512;
    const encode = value => encoder ? encoder.encode(value) : G.WaffleZip.utf8(value);
    function byteLength(value) {
      if (!/[^\x00-\x7f]/.test(value)) return value.length;
      let size = 0;
      for (let i=0; i<value.length; i++) {
        const code = value.charCodeAt(i);
        if ((code & 0xfc00) === 0xd800 && (value.charCodeAt(i+1) & 0xfc00) === 0xdc00) {
          size += 4;
          i++;
        } else size += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
      }
      return size;
    }
    for (const [relative,value] of files) {
      const path = root + "/" + relative, parts = path.split("/");
      if (value === null) directories.add(path);
      else {
        const data = String(value ?? "");
        entries.push({path,data,length:byteLength(data)});
      }
      while (parts.length > 1) {parts.pop(); directories.add(parts.join("/"));}
    }
    for (const path of directories) entries.push({path:path + "/",data:null,length:0});
    entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const size = entries.reduce((n,e) => n + 512 + padded(e.length), 1024);
    if (size > 192 * 1024 ** 2) throw Error("The ODB++ product model exceeds the archive byte limit.");

    // Preserve the same 1 MiB compressor input boundaries regardless of member
    // alignment or the UTF-8 encoding slices used to fill the tar block.
    const deflate = new G.WaffleZipDeflate({level:6}), chunks = [];
    const tar = new Uint8Array(Math.min(size,1024*1024)), entry = new Uint8Array(512), zero = new Uint8Array(1024);
    let used = 0, crc = 0;
    function flushBlock() {
      const bytes = tar.subarray(0,used);
      crc = G.WaffleZip.crc32(bytes,crc);
      chunks.push(deflate.append(bytes));
      used = 0;
    }
    function append(bytes) {
      for (let offset=0; offset<bytes.length;) {
        const count = Math.min(bytes.length-offset,tar.length-used);
        tar.set(bytes.subarray(offset,offset+count),used);
        offset += count;
        used += count;
        if (used === tar.length) flushBlock();
      }
    }
    function appendText(value,length) {
      // Only ASCII has the same UTF-8 and UTF-16 length. Encode that common
      // artwork case directly into the tar block where encodeInto exists.
      if (encoder?.encodeInto && value.length === length) {
        for (let start=0; start<length;) {
          const count = Math.min(length-start,tar.length-used);
          encoder.encodeInto(value.slice(start,start+count),tar.subarray(used,used+count));
          start += count;
          used += count;
          if (used === tar.length) flushBlock();
        }
        return;
      }
      const encodingSlice = 64*1024;
      for (let start=0; start<value.length;) {
        let end = Math.min(start+encodingSlice,value.length);
        // Keep paired surrogates together. TextEncoder replaces any lone
        // surrogate with U+FFFD, including at the start or end of the file.
        if ((value.charCodeAt(end-1) & 0xfc00) === 0xd800 && (value.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
        append(encode(value.slice(start,end)));
        start = end;
      }
    }
    function write(entry, value, start, width) {
      const bytes = encode(value);
      if (bytes.length > width) throw Error("An ODB++ archive member name is too long.");
      entry.set(bytes, start);
    }
    function octal(entry,value,start,width) {write(entry, value.toString(8).padStart(width-1,"0") + "\0",start,width);}
    for (const {path,data,length} of entries) {
      const file = data !== null;
      entry.fill(0);
      const boundary = path.length > 100 ? path.lastIndexOf("/", path.length-2) : -1;
      write(entry, path.slice(boundary+1), 0, 100);
      if (boundary >= 0) write(entry, path.slice(0,boundary),345,155);
      octal(entry,file ? 0o644 : 0o755,100,8);
      octal(entry,0,108,8); octal(entry,0,116,8); octal(entry,length,124,12); octal(entry,0,136,12);
      entry.fill(32,148,156);
      write(entry, file ? "0" : "5", 156, 1);
      write(entry, "ustar\0", 257, 6); write(entry, "00", 263, 2);
      const checksum = entry.reduce((sum,byte) => sum+byte,0).toString(8).padStart(6,"0");
      write(entry, checksum + "\0 ", 148, 8);
      append(entry);
      if (file) {
        appendText(data,length);
        append(zero.subarray(0,padded(length)-length));
      }
    }
    append(zero);
    if (used) flushBlock();
    chunks.push(deflate.flush());
    const out = new Uint8Array(18+chunks.reduce((sum,chunk)=>sum+(chunk?.length??0),0));
    out.set([31,139,8,0,0,0,0,0,0,255]);
    let at=10;
    for (const chunk of chunks) if (chunk) {out.set(chunk,at); at+=chunk.length;}
    const trailer = new DataView(out.buffer,at,8);
    trailer.setUint32(0,crc,true);
    trailer.setUint32(4,size,true);
    return out;
  }

  function coordinates(model, options) {
    const F = G.WaffleFabOutputs, mm = F.projectCam(F.originFor(model,options));
    const scale = options.units === "in" ? 1/25.4 : 1;
    const position = options.units === "in" ? "INCH" : "MM";
    const inRange = ([x,y]) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x)<=2450 && Math.abs(y)<=2450;
    const plot = point => {
      if (!inRange(point))
        throw Error("A coordinate exceeds the ODB++ Design 8.1 range.");
      return [Math.round(point[0]*scale*1e6),Math.round(point[1]*scale*1e6)];
    };
    return {units:"UNITS="+position, raw:point=>plot(mm(point)), fits:point=>inRange(mm(point)),
      local:point=>plot([point[0],-point[1]]), dimension:value=>digits(value*scale),
      macroPoint:([x,y])=>[x,-y].map(n=>Math.round(Number((n*scale).toFixed(6))*1e6)),
      aperture:value=>digits(Number((value*scale).toFixed(6))*1000), scale,
      drillPoint:point=>mm(point).map(n=>Math.round(Number((n*scale).toFixed(scale===1?4:5))*1e6)),
      drillSize:value=>digits(Number((value*scale).toFixed(scale===1?3:4))*1000)};
  }
  const pos = point => point.map(value => String(value/1e6)).join(" ");
  function tape(units,id) {
    const symbols=new Map(), attributes=new Map(), strings=new Map(), rows=[];
    function indexOf(table,name) {
      if (!table.has(name)) table.set(name,table.size);
      return table.get(name);
    }
    return {symbol:name=>indexOf(symbols,name), attr:name=>indexOf(attributes,name),
      str:value=>indexOf(strings,odbText(value)),
      rows, add:record=>rows.push(record)-1,
      output:()=>text([units,...(id==null?[]:["ID="+id]),"F "+rows.length,
        ...[...symbols].map(([name,i])=>"$"+i+" "+name),
        ...[...attributes].map(([name,i])=>"@"+i+" "+name),
        ...[...strings].map(([value,i])=>"&"+i+" "+value),...rows])};
  }
  function stroke(path,width,t,xy,tool=0,attributes="",polarity="P") {
    const d=xy.aperture(width);
    if (!(Number(d)>0)) return;
    const aperture=t.symbol("r"+d);
    let previous=null, first=null, drew=false;
    for (const point of path) {
      const q=xy.raw(point);
      if (!first) first=q;
      if (previous && !same(previous,q)) {
        t.add("L "+pos(previous)+" "+pos(q)+" "+aperture+" "+polarity+" "+tool+attributes);
        drew=true;
      }
      previous=q;
    }
    if (!drew && first) t.add("P "+pos(first)+" "+aperture+" "+polarity+" "+tool+" 0"+attributes);
  }
  function safeSegments(segments,fits) {
    if (!fits || !segments.some(g=>g.kind==="arc" && !fits(g.c))) return segments;
    const S=G.WaffleBoardShape, out=[];
    for (const g of segments) {
      if (g.kind==="arc" && !fits(g.c)) {
        const pts=S.arcPoints(g,.0005);
        for (let i=1; i<pts.length; i++) out.push({kind:"line", a:pts[i-1], b:pts[i]});
      } else out.push(g);
    }
    return out;
  }
  // A stroked contour (WaffleFabOutputs.contourPlan) as L and A records.
  function strokeContour(t,segments,xy,aperture,attributes="",polarity="P") {
    const plan=G.WaffleFabOutputs.contourPlan(safeSegments(segments,xy.fits),xy.raw);
    if (!plan) return;
    let prev=plan.first;
    for (const op of plan.ops) {
      if (op.kind==="arc") t.add("A "+pos(op.p)+" "+pos(op.q)+" "+pos(op.c)+" "+aperture+" "+polarity+" 0 "+direction(op)+attributes);
      else t.add("L "+pos(prev)+" "+pos(op.q)+" "+aperture+" "+polarity+" 0"+attributes);
      prev=op.q;
    }
  }
  function arcStroke(t,arc,points,width,xy,polarity) {
    const d=xy.aperture(width);
    if (!(Number(d)>0)) return;
    const A=G.Waffle, p0=A.arcPoint(arc,arc.start), p1=A.arcPoint(arc,arc.end);
    if (!xy.fits(arc.c) || !G.WaffleFabOutputs.arcFits(xy.raw(p0),xy.raw(p1),xy.raw(arc.c),A.arcSweep(arc))) {
      const chord=points?.length>2 ? points : G.WaffleBoardShape.arcPoints({...arc,kind:"arc"},.0005);
      stroke(chord.length>=2?chord:points,width,t,xy,0,"",polarity);
      return;
    }
    strokeContour(t,[{...arc,kind:"arc"}],xy,t.symbol("r"+d),"",polarity);
  }
  function profileStroke(t,rings,width,xy) {
    const d=xy.aperture(width);
    if (!(Number(d)>0)) return;
    const aperture=t.symbol("r"+d);
    const drill=t.attr(".drill"), chain=t.attr(".rout_chain");
    for (const [i,ring] of rings.entries()) strokeContour(t,ring,xy,aperture,";"+drill+"=1,"+chain+"="+(i+1));
  }
  function quantizedArea(pts) {
    if (pts.length<3) return 0;
    const refX=BigInt(Math.round(pts[0][0])), refY=BigInt(Math.round(pts[0][1]));
    let twice=0n;
    for (let i=0, n=pts.length; i<n; i++) {
      const a=pts[i], b=pts[(i+1)%n];
      twice+=(BigInt(Math.round(a[0]))-refX)*(BigInt(Math.round(b[1]))-refY)-(BigInt(Math.round(b[0]))-refX)*(BigInt(Math.round(a[1]))-refY);
    }
    return twice===0n ? 0 : Number(twice);
  }
  function contourPlanArea(plan) {
    const refX=plan.first[0], refY=plan.first[1];
    let area=0, prev=plan.first;
    for (const op of plan.ops) {
      const q=op.q;
      area+=((prev[0]-refX)*(q[1]-refY)-(q[0]-refX)*(prev[1]-refY))/2;
      if (op.kind==="arc") {
        const c=op.c, dir=op.ccw?1:-1;
        const r=(Math.hypot(prev[0]-c[0],prev[1]-c[1])+Math.hypot(q[0]-c[0],q[1]-c[1]))/2;
        const a=Math.atan2(prev[1]-c[1],prev[0]-c[0]), b=Math.atan2(q[1]-c[1],q[0]-c[0]);
        const sw=same(prev,q) ? 2*Math.PI : ((dir*(b-a))+2*Math.PI)%(2*Math.PI);
        area+=dir*0.5*r*r*(sw-Math.sin(sw));
      }
      prev=q;
    }
    return area;
  }
  function reversePlan(plan) {
    const starts=[plan.first];
    for (let i=0; i<plan.ops.length-1; i++) starts.push(plan.ops[i].q);
    const ops=[];
    for (let i=plan.ops.length-1; i>=0; i--) {
      const op=plan.ops[i], target=starts[i];
      if (op.kind==="arc") ops.push({kind:"arc",p:op.q,q:target,c:op.c,ccw:!op.ccw});
      else ops.push({kind:"line",q:target});
    }
    return ops;
  }
  // A surface contour (WaffleFabOutputs.contourPlan, closed) as OB/OS/OC/OE records.
  function contour(segments,map,type="I",fits=null) {
    const plan=G.WaffleFabOutputs.contourPlan(safeSegments(segments,fits),map,{close:true});
    if (!plan?.ops.length) return [];
    const area=contourPlanArea(plan);
    if (!(Math.abs(area)>1e-6)) return [];
    const ops=(area<0)===(type==="I") ? plan.ops : reversePlan(plan);
    return ["OB "+pos(plan.first)+" "+type,...ops.map(op => op.kind==="arc" ? "OC "+pos(op.q)+" "+pos(op.c)+" "+direction(op) : "OS "+pos(op.q)),"OE"];
  }
  function inspectProfileRings(profile,xy) {
    const S=G.WaffleBoardShape, {orient,boxPairs}=G.WaffleGeometry;
    const edges=[], spans=[], outlineCutouts=new Set(), routeOnly=new Set(), intersecting=new Set(), adj=new Map();
    let outlineSelfCross=false, minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
    const pair=(i,j)=>Math.min(i,j)+":"+Math.max(i,j);
    const link=(i,j)=>{
      if (i===j) return;
      let s=adj.get(i); if (!s) adj.set(i,s=new Set()); s.add(j);
      s=adj.get(j); if (!s) adj.set(j,s=new Set()); s.add(i);
    };
    for (const [ring,segments] of profile.entries()) {
      // Check the plotted topology using fine chords. The output keeps the original arcs.
      const points=S.flattenContour(segments,.0005).map(xy.raw).filter((p,i,q)=>!same(p,q[(i+q.length-1)%q.length]));
      for (const [i,a] of points.entries()) {
        const b=points[(i+1)%points.length];
        const x0=Math.min(a[0],b[0]), x1=Math.max(a[0],b[0]), y0=Math.min(a[1],b[1]), y1=Math.max(a[1],b[1]);
        if (x0<minX) minX=x0; if (y0<minY) minY=y0; if (x1>maxX) maxX=x1; if (y1>maxY) maxY=y1;
        spans.push(Math.max(x1-x0,y1-y0));
        edges.push({a,b,ring,i,count:points.length,x0,x1,y0,y1});
      }
    }
    const boxes=new Float64Array(edges.length*4);
    for (let i=0; i<edges.length; i++) {
      const e=edges[i], o=i*4;
      boxes[o]=e.x0; boxes[o+1]=e.y0; boxes[o+2]=e.x1; boxes[o+3]=e.y1;
    }
    spans.sort((a,b)=>a-b);
    const medianSpan=spans[spans.length>>1]||1;
    const boardSpan=edges.length?Math.max(maxX-minX,maxY-minY):1;
    const pitch=Math.max(1,Math.round(Math.max(boardSpan/2048,Math.min(medianSpan*2,boardSpan/Math.sqrt(Math.max(1,edges.length))))));
    boxPairs(boxes,pitch,0,(i,j)=>{
      const e=edges[i], b=edges[j], key=pair(e.ring,b.ring), delta=Math.abs(e.i-b.i);
      if (intersecting.has(key) || (e.ring===b.ring && (delta===1 || delta===e.count-1))) return;
      if (orient(e.a,e.b,b.a)*orient(e.a,e.b,b.b)>0 || orient(b.a,b.b,e.a)*orient(b.a,b.b,e.b)>0) return;
      intersecting.add(key);
      link(e.ring,b.ring);
      if (!e.ring && !b.ring) outlineSelfCross=true;
      else if (!e.ring || !b.ring) outlineCutouts.add(e.ring || b.ring);
      else {
        routeOnly.add(e.ring);
        routeOnly.add(b.ring);
      }
    });
    return {outlineSelfCross,outlineCutouts,routeOnly,intersecting:(i,j)=>intersecting.has(pair(i,j)),
      neighbors:i=>adj.get(i)||[]};
  }
  function profileEncloses(rings) {
    const S=G.WaffleBoardShape, bounds=rings.map(ring=>S.contourBounds(ring));
    return (i,j)=>bounds[i][0]<=bounds[j][0] && bounds[i][1]<=bounds[j][1] &&
      bounds[i][2]>=bounds[j][2] && bounds[i][3]>=bounds[j][3] &&
      rings[j].length>0 && S.crossings(rings[i],S.head(rings[j][0]));
  }
  function cleanProfileRing(points,xy) {
    const {orient}=G.WaffleGeometry;
    const dedup=[];
    for (const p of points) if (!dedup.length || !same(xy.raw(dedup[dedup.length-1]),xy.raw(p))) dedup.push(p);
    if (dedup.length>1 && same(xy.raw(dedup[dedup.length-1]),xy.raw(dedup[0]))) dedup.pop();
    let pts=dedup, changed=true;
    while (changed && pts.length>=3) {
      changed=false;
      const next=[];
      for (let i=0; i<pts.length; i++) {
        if (i===pts.length-1 && !next.length) break;
        const a=next.length?next[next.length-1]:pts[pts.length-1];
        const b=pts[i], c=i+1<pts.length?pts[i+1]:next[0];
        const qa=xy.raw(a), qb=xy.raw(b), qc=xy.raw(c);
        if (same(qa,qb) || same(qb,qc) || orient(qa,qb,qc)===0) {changed=true; continue;}
        next.push(b);
      }
      pts=next;
    }
    return pts;
  }
  function addCutoutCluster(cluster,seeds,neighbors) {
    const queue=[];
    for (const i of seeds) if (!cluster.has(i)) {cluster.add(i); queue.push(i);}
    while (queue.length) {
      const i=queue.pop();
      for (const j of neighbors(i)) {
        if (j>0 && !cluster.has(j)) {cluster.add(j); queue.push(j);}
      }
    }
  }
  function convexHull(points) {
    const pts=points.slice().sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    if (pts.length<3) return pts;
    const cross=(o,a,b)=>(a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]);
    const lo=[], hi=[];
    for (const p of pts) {
      while (lo.length>=2 && cross(lo[lo.length-2],lo[lo.length-1],p)<=0) lo.pop();
      lo.push(p);
    }
    for (let i=pts.length-1; i>=0; i--) {
      const p=pts[i];
      while (hi.length>=2 && cross(hi[hi.length-2],hi[hi.length-1],p)<=0) hi.pop();
      hi.push(p);
    }
    lo.pop(); hi.pop();
    return lo.concat(hi);
  }
  function normalizeStepProfile(profile,xy,info,encloses,islandError) {
    const S=G.WaffleBoardShape, P=G.WafflePolygonPour;
    const selfCrossError="The ODB++ board outline crosses or touches itself. Check the board shape.";
    const meetError="An ODB++ profile cutout meets the board outline. Incorporate that cut into the outline before exporting.";
    const outsideError="An ODB++ profile cutout must be inside the board outline. Check the board shape.";
    if (!P) {
      if (info.outlineSelfCross) throw Error(selfCrossError);
      if (info.outlineCutouts.size) throw Error(meetError);
      throw Error(outsideError);
    }
    const flattenPts=(ring,selfCross)=>{
      const pts=S.flattenContour(ring,.001).filter((p,i,q)=>!same(xy.raw(p),xy.raw(q[(i+q.length-1)%q.length])));
      if (pts.length<3 || (!selfCross && Math.abs(S.signedArea(ring))<1e-12)) throw Error("The ODB++ board shape is degenerate.");
      return pts;
    };
    const nonSliver=islands=>islands.filter(isl=>Math.abs(S.polyArea(isl.outline))>=1e-4);
    const outerPts=flattenPts(profile[0],info.outlineSelfCross);
    const cutPts=new Map();
    for (let i=1; i<profile.length; i++) cutPts.set(i,flattenPts(profile[i],info.intersecting(i,i)));

    let onlyOutline=null, outerHull=null;
    const inNotchPocket=pts=>{
      outerHull??=convexHull(outerPts);
      return outerHull.length>=3 && P.intersection([outerHull],[pts]).some(isl=>Math.abs(S.polyArea(isl.outline))>1e-9);
    };
    if (info.outlineSelfCross) {
      onlyOutline=nonSliver(P.union([outerPts]));
      if (!onlyOutline.length) throw Error("The ODB++ board shape is degenerate.");
      const realHoles=onlyOutline[0].holes.filter(h=>Math.abs(S.polyArea(h))>=1e-4);
      const netArea=Math.abs(S.polyArea(onlyOutline[0].outline))-realHoles.reduce((s,h)=>s+Math.abs(S.polyArea(h)),0);
      if (onlyOutline.length!==1 || realHoles.length>0 ||
          Math.abs(netArea-Math.abs(S.polyArea(outerPts)))>1e-3)
        throw Error(selfCrossError);
    }

    const initialSeeds=[], droppedCutouts=new Set();
    for (let i=1; i<profile.length; i++) {
      if (!encloses(0,i)) {
        if (!nonSliver(P.intersection([outerPts],[cutPts.get(i)])).length) {
          if (inNotchPocket(cutPts.get(i))) { droppedCutouts.add(i); continue; }
          throw Error(outsideError);
        }
        initialSeeds.push(i);
      } else if (info.outlineCutouts.has(i)) initialSeeds.push(i);
    }
    const edgeCutouts=new Set();
    addCutoutCluster(edgeCutouts,initialSeeds,info.neighbors);

    if (!info.outlineSelfCross && !edgeCutouts.size && droppedCutouts.size) {
      const effectiveProfile=[profile[0],...profile.slice(1).filter((_,idx)=>!droppedCutouts.has(idx+1))];
      const effInfo=inspectProfileRings(effectiveProfile,xy), effEncloses=profileEncloses(effectiveProfile);
      if (!effInfo.outlineSelfCross && !effInfo.outlineCutouts.size && effectiveProfile.every((_,k)=>!k || effEncloses(0,k)))
        return {effectiveProfile,effInfo,effEncloses,droppedCutouts:droppedCutouts.size};
    }

    for (let iter=0; iter<=profile.length; iter++) {
      const islands=edgeCutouts.size
        ? nonSliver(P.difference([outerPts],[...edgeCutouts].map(i=>cutPts.get(i))))
        : (onlyOutline || nonSliver(P.union([outerPts])));
      if (!islands.length) throw Error("The ODB++ board shape is degenerate.");
      if (islands.length>1) throw Error(edgeCutouts.size?islandError:selfCrossError);
      const isl=islands[0];

      const cleanOuter=cleanProfileRing(isl.outline,xy);
      if (cleanOuter.length<3) throw Error("The ODB++ board shape is degenerate.");
      const islandHoles=isl.holes.filter(h=>Math.abs(S.polyArea(h))>=1e-4).map(h=>cleanProfileRing(h,xy));
      if (islandHoles.some(h=>h.length<3)) throw Error("The ODB++ board shape is degenerate.");
      const remainingIndices=[];
      for (let i=1; i<profile.length; i++) if (!edgeCutouts.has(i) && !droppedCutouts.has(i)) remainingIndices.push(i);
      const effectiveProfile=[linear(cleanOuter),...islandHoles.map(linear),...remainingIndices.map(i=>profile[i])];
      const effInfo=inspectProfileRings(effectiveProfile,xy), effEncloses=profileEncloses(effectiveProfile);

      const extra=[], holeOffset=1+islandHoles.length;
      let droppedMore=false;
      for (let k=holeOffset; k<effectiveProfile.length; k++) {
        const origIdx=remainingIndices[k-holeOffset];
        if (effInfo.outlineCutouts.has(k) || !effEncloses(0,k)) {
          if (!nonSliver(P.intersection([cleanOuter],[cutPts.get(origIdx)])).length) {
            if (inNotchPocket(cutPts.get(origIdx))) { droppedCutouts.add(origIdx); droppedMore=true; continue; }
            throw Error(outsideError);
          }
          extra.push(origIdx);
        }
      }
      if (extra.length || droppedMore) {
        if (extra.length) addCutoutCluster(edgeCutouts,extra,info.neighbors);
        continue;
      }
      if (effInfo.outlineSelfCross) throw Error(selfCrossError);
      if (effInfo.outlineCutouts.size) throw Error(meetError);
      return {effectiveProfile,effInfo,effEncloses,droppedCutouts:droppedCutouts.size};
    }
    throw Error(meetError);
  }
  function emitProfileRings(t,rings,xy,info,encloses,islandError) {
    const S=G.WaffleBoardShape;
    const polygons=rings.flatMap((ring,i)=>{
      if (i && !encloses(0,i)) throw Error("An ODB++ profile cutout must be inside the board outline. Check the board shape.");
      // A step profile permits only one material island (ODB++ Design 8.1, p. 138).
      if (i && rings.some((_,j)=>j>0 && i!==j && !info.intersecting(i,j) && encloses(j,i))) throw Error(islandError);
      // Keep intersecting cuts on the ROUT layer so the step profile holes are disjoint.
      if (info.routeOnly.has(i)) return [];
      const type=i?"H":"I", oriented=S.orient(ring,i>0);
      // Model Y points down. After plotting, the island is clockwise and holes are counterclockwise.
      let rows=contour(oriented,xy.raw,type,xy.fits);
      if (rows.length<5) {
        const split=oriented.flatMap(segment=>{
          if (segment.kind!=="arc") return [segment];
          const third=S.sweep(segment)/3;
          return S.splitArc(segment,[segment.start+third,segment.start+2*third]);
        });
        rows=contour(split,xy.raw,type,xy.fits);
      }
      if (rows.length<5 || Math.abs(S.signedArea(ring))<1e-12) throw Error("The ODB++ board shape is degenerate.");
      return [rows];
    });
    surface(t,polygons[0],polygons.slice(1));
  }
  function stepProfile(t,model,xy) {
    const S=G.WaffleBoardShape;
    const profile=model.boardShape ? S.profileContours(model.boardShape) : [linear(model.outline)];
    if (!profile[0].length) throw Error("Define a closed board shape before exporting ODB++.");
    const islandError="The board shape contains a material island inside a cutout. Export Gerber for this shape, or revise the board to have one connected outline for ODB++.";
    if (model.boardShape && S.islandNote(model.boardShape)) throw Error(islandError);
    const info=inspectProfileRings(profile,xy), encloses=profileEncloses(profile);
    const needsNormalization=info.outlineSelfCross || info.outlineCutouts.size>0 || profile.some((_,i)=>i>0 && !encloses(0,i));
    if (!needsNormalization) {
      emitProfileRings(t,profile,xy,info,encloses,islandError);
      return {profile,routedCutouts:info.routeOnly.size,droppedCutouts:0};
    }
    const {effectiveProfile,effInfo,effEncloses,droppedCutouts}=normalizeStepProfile(profile,xy,info,encloses,islandError);
    emitProfileRings(t,effectiveProfile,xy,effInfo,effEncloses,islandError);
    return {profile,routedCutouts:effInfo.routeOnly.size,droppedCutouts};
  }
  function pointRing(points, map, type="I") {
    const q=[];
    for (const p of points) {
      const pt=map(p);
      if (!q.length || !same(q[q.length-1],pt)) q.push(pt);
    }
    if (q.length>1 && same(q[0],q[q.length-1])) q.pop();
    if (q.length<3) return [];
    const twice=quantizedArea(q);
    if (twice===0) return [];
    if ((twice<0)!==(type==="I")) q.reverse();
    const rows=["OB "+pos(q[0])+" "+type];
    for (let i=1; i<q.length; i++) rows.push("OS "+pos(q[i]));
    rows.push("OS "+pos(q[0]),"OE");
    return rows;
  }
  function surface(t, island, holes=[], polarity="P", attributes="") {
    if (island.length) t.add(text(["S "+polarity+" 0"+attributes,...island,...holes.flat(),"SE"]).trimEnd());
  }
  function plotRegion(t,f,xy,polarity) {
    const F=G.WaffleFabOutputs, identity=p=>p;
    const simple=(points,type)=>pointRing(F.tidy(points),identity,type);
    if (f.contour) {
      const holes=f.holeContours||(f.holes||[]).map(linear);
      if (!holes.length || (polarity==="N" ? G.WaffleGeometryMaterial.cutoutsClear(f.contour,holes) : G.WaffleBoardShapeSources.cutInContours(f.contour,holes))) {
        surface(t,contour(f.contour,xy.raw,"I",xy.fits),holes.map(h=>contour(h,xy.raw,"H",xy.fits)),polarity);
        return;
      }
    }
    const quantized=points=>points.map(xy.raw).filter((p,i,all)=>!i||!same(p,all[i-1]));
    if (polarity==="N") {
      const holes=f.holeContours||f.holes;
      const ringOf=(loop,type)=>loop.some(e=>e.kind==="arc") ? contour(loop,xy.raw,type,xy.fits) : simple(quantized(loop.map(e=>e.a)),type);
      if (holes?.length) {
        for (const {outer,holes:inner} of G.WaffleGeometryMaterial.profile(f.contour||f.points,holes))
          surface(t,ringOf(outer,"I"),inner.map(h=>ringOf(h,"H")),polarity);
      } else surface(t,simple(quantized(f.points),"I"),[],polarity);
      return;
    }
    const outer=quantized(f.points);
    const island=simple(outer,"I");
    if (!island.length) return;
    const holes=f.holes?.length ? F.cutIns(outer,f.holes.map(quantized)) : {contained:[],failed:[]};
    // ODB holes must be inside their island. Gerber's unattachable voids are explicit clears.
    surface(t,island,holes.contained.map(h=>simple(h,"H")),polarity);
    for (const hole of holes.failed) surface(t,simple(hole,"I"),[],"N");
  }
  function symbolOf(g,xy,library) {
    const w=xy.aperture(g.w), h=xy.aperture(g.h), nw=Number(w), nh=Number(h);
    const standard=name=>({name,orient:angle(g.angle)});
    if (g.shape==="circle") return nw>0 ? standard("r"+w) : null;
    if (g.shape==="custom" || g.shape==="ellipse") {
      const polygon=pointRing(G.WaffleFabOutputs.padOutline(g),xy.local);
      return polygon.length ? customSymbol(library,{polygon},angle(g.angle)) : null;
    }
    if (!(nw>0 && nh>0)) return null;
    const box="rect"+w+"x"+h;
    if (g.shape==="obround") return standard("oval"+w+"x"+h);
    const corner=value=>digits(Math.min(Number(xy.aperture(value)),nw/2,nh/2));
    if (g.shape==="octagon" && g.t>1e-9) {
      const c=corner(g.t);
      return Number(c)>0 ? standard(box+"xc"+c) : standard(box);
    }
    if (g.shape==="roundrect" && g.r>1e-9) {
      const rc=xy.aperture(2*g.r);
      if (!(Number(rc)>0)) return standard(box);
      // The common Gerber film rounds each part of a rounded aperture separately.
      // A single parametric ODB radius would derive different corner centres.
      const r=g.r,cx=g.w/2-r,cy=g.h/2-r,primitives=[];
      for (const [width,height] of [[g.w,g.h-2*r],[g.w-2*r,g.h]]) {
        const aw=xy.aperture(width), ah=xy.aperture(height);
        if (width>1e-9 && height>1e-9 && Number(aw)>0 && Number(ah)>0)
          primitives.push({name:"rect"+aw+"x"+ah,at:[0,0],orient:angle(g.angle)});
      }
      for (const at of [[cx,cy],[-cx,cy],[-cx,-cy],[cx,-cy]])
        primitives.push({name:"r"+rc,at:xy.macroPoint(G.Waffle.rotate(at,g.angle)),orient:"0"});
      return customSymbol(library,{primitives},"0");
    }
    return standard(box);
  }
  function customSymbol(library,content,orient) {
    const key=JSON.stringify(content);
    if (!library.has(key)) library.set(key,{name:"waffle_pad_"+(library.size+1),...content});
    return {name:library.get(key).name,orient};
  }
  function plotFeature(t,f,xy,options,symbols) {
    const F=G.WaffleFabOutputs;
    const polarity=f.polarity==="clear" ? "N" : "P";
    if (f.t==="flash") {
      const shape=F.plotPad(f,options);
      const sym=shape && symbolOf(shape,xy,symbols);
      if (sym) t.add("P "+pos(xy.raw(f.at))+" "+t.symbol(sym.name)+" "+polarity+" 0 8 "+sym.orient);
    } else if (f.t==="stroke") {
      if (f.arc) arcStroke(t,f.arc,f.points,f.width,xy,polarity);
      else stroke(f.points,f.width,t,xy,0,"",polarity);
    } else if (f.t==="circle") {
      const d=xy.aperture(f.width);
      if (!(Number(d)>0)) return;
      const c=xy.raw(f.c), at=xy.raw([f.c[0]+f.r,f.c[1]]);
      if (same(at,c)) t.add("P "+pos(c)+" "+t.symbol("r"+d)+" "+polarity+" 0 0");
      else t.add("A "+pos(at)+" "+pos(at)+" "+pos(c)+" "+t.symbol("r"+d)+" "+polarity+" 0 "+direction({ccw:true}));
    } else if (f.t==="region") plotRegion(t,f,xy,polarity);
    else if (f.t==="pour") {
      const [outer,...holes]=G.WafflePCBPours.contourSegments(f, f.rings).map((ring,i)=>{
        const cut=!!f.cut?.has(i), type=cut ? "H" : "I";
        return {cut, rows:ring.some(g => g.kind === "arc") ? contour(ring,xy.raw,type,xy.fits) : pointRing(ring.map(g => g.a),xy.raw,type)};
      });
      if (!outer?.rows?.length) return;
      surface(t,outer.rows,holes.filter(h=>h.cut).map(h=>h.rows));
      for (const hole of holes) if (!hole.cut) surface(t,hole.rows,[],"N");
    }
  }
  function drillRows(t,group,xy,electrical,layer,options) {
    const tools=new Map(), drillXY={raw:xy.drillPoint,aperture:xy.drillSize};
    let count=0;
    for (const hit of group.hits) {
      const type=group.plated ? hit.via ? "VIA" : "PLATED" : "NON_PLATED";
      const type2=group.laser ? "LASER" : "STANDARD";
      const width=xy.drillSize(hit.d), key=type+" "+type2+" "+width;
      if (!(Number(width)>0)) {
        options?.plottedFeature?.(hit,false,layer.name);
        continue;
      }
      if (!tools.has(key)) tools.set(key,{NUM:tools.size+1,TYPE:type,TYPE2:type2,MIN_TOL:0,MAX_TOL:0,BIT:"",
        FINISH_SIZE:hit.backdrill?-1:width,DRILL_SIZE:width});
      const start=t.rows.length, tool=tools.get(key).NUM;
      const fields=[t.attr(".drill")+"="+["PLATED","NON_PLATED","VIA"].indexOf(type)];
      if (hit.endpoints && group.plated) fields.push(t.attr(".rout_plated"));
      if (hit.backdrill) fields.push(t.attr(".backdrill_max_stub_drill")+"="+digits(hit.stub*xy.scale*1000));
      const attributes=";"+fields.join(",");
      if (hit.endpoints) stroke(hit.endpoints,hit.d,t,drillXY,tool,attributes);
      else t.add("P "+pos(xy.drillPoint(hit.at))+" "+t.symbol("r"+width)+" P "+tool+" 0"+attributes);
      const plotted=t.rows.length>start;
      if (plotted) count++;
      options?.plottedFeature?.(hit,plotted,layer.name);
      electrical.hole(hit,layer,start,t.rows.length);
    }
    return {tools:xy.units+"\n"+[...tools.values()].map(tool=>block("TOOLS",tool)).join(""),count};
  }

  function physicalStack(model) {
    const S=G.WaffleStackup, name=model.doc.name;
    const stored=model.physicalStack ? model.stackStored && model.physicalStack : S.stored(model.doc);
    if (model.doc.stackup!=null && !stored) throw Error("ODB++ cannot export "+name+" because its saved physical stack could not be read.");
    const stack=model.physicalStack||stored||S.derive(model.doc,model.defs);
    if (stack.layers.filter(S.isCopper).map(l=>l.key).join("|")!==model.stack.join("|"))
      throw Error("The ODB++ matrix cannot represent the mismatched copper stack of "+name+".");
    return stack;
  }

  function stackMaterials(stack) {
    const rowKey=row=>JSON.stringify([row.type,row.key,row.thickness,row.material,row.dielectric,row.dk,row.df]);
    const rows=stack.layers.map(rowKey);
    for (const sub of stack.substacks||[]) rows.push("SUB:"+sub.id+":"+(sub.flex?1:0)+":"+sub.layers.map(rowKey).join(";"));
    return rows;
  }

  function productLayers(models, prepared) {
    const F=G.WaffleFabOutputs, S=G.WaffleStackup, model=models[0];
    const keys=new Map(), drills=new Map(), films=new Map(), materials=[], copper=new Map(), names=new Set();
    const stack=physicalStack(model), expected=stackMaterials(stack);
    for (const other of models.slice(1)) {
      if (other.panel) continue;
      const next=physicalStack(other), seen=stackMaterials(next);
      const difference=Array.from({length:Math.max(expected.length,seen.length)},(_,i)=>i).find(i=>expected[i]!==seen[i]);
      if (difference!==undefined || !!next.main?.flex!==!!stack.main?.flex)
        throw Error("ODB++ panel boards "+model.doc.name+" and "+other.doc.name+" have different physical stacks"+
          (difference===undefined?".":" at layer "+(difference+1)+" ("+(stack.layers[difference]?.name||"missing")+
          " / "+(next.layers[difference]?.name||"missing")+")."));
    }
    const add=(key,name,type,extra={})=>{
      if (!keys.has(key)) {
        const base=name;
        let n=1;
        while (names.has(name)) name=base+"_"+ ++n;
        names.add(name);
        keys.set(key,{key,name,type,context:"BOARD",polarity:"POSITIVE",...extra});
      }
      return keys.get(key);
    };
    const subs=S.substacks(stack);
    const rf=G.WaffleRigidFlex?.regionsResolved?.(model.doc,model.defs)||null;
    const isRigidFlex=Boolean(rf?.flexBoard);
    const flex=!!stack.main?.flex, topKey=model.stack[0], botKey=model.stack.at(-1);
    const flexCopper=new Set(subs.filter(s=>s.flex).flatMap(s=>s.layers.filter(S.isCopper).map(l=>l.key)));
    const surfaceLayers={
      "Solder Mask":{type:"SOLDER_MASK",keys:["Top mask","Bottom mask"],names:["solder_mask_top","solder_mask_bottom"]},
      Overlay:{type:"SILK_SCREEN",keys:["Silk","Bottom silk"],names:["silk_top","silk_bottom"]},
      Coverlay:{type:"SOLDER_MASK",subtype:"COVERLAY",keys:["Top coverlay","Bottom coverlay"],names:["coverlay_top","coverlay_bottom"]},
      Stiffener:{type:"MASK",subtype:"STIFFENER",keys:["Top stiffener","Bottom stiffener"],names:["stiffener_top","stiffener_bottom"]}
    };
    function outer(type,bottom,ref) {
      const f=surfaceLayers[type], i=bottom?1:0;
      return add(f.keys[i],f.names[i],f.type,{subtype:f.subtype,side:bottom?"BOTTOM":"TOP",ref:ref||(bottom?botKey:topKey)});
    }
    const first=stack.layers.findIndex(S.isCopper), last=stack.layers.findLastIndex(S.isCopper);
    const above=stack.layers.slice(0,first), below=stack.layers.slice(last+1);
    const needsMask=rows=>!flex&&!rows.some(r=>r.type==="Solder Mask" || r.type==="Coverlay");
    const materialRows=new Map();

    // Order master and extra-substack layers topologically so every substack preserves
    // strictly monotonic matrix row order in both matrix/matrix and stackup.xml.
    const extraSubs=subs.slice(1);
    const copperIdx=new Map(model.stack.map((k,i)=>[k,i])), M=model.stack.length;
    const nodes=new Map(), edges=new Map(), indeg=new Map();
    const ensureNode=(id,info)=>{
      if (!nodes.has(id)) {
        nodes.set(id,info);
        edges.set(id,new Set());
        indeg.set(id,0);
      } else if (!nodes.get(id).row && info.row) {
        nodes.get(id).row=info.row;
      }
      return id;
    };
    const addEdge=(a,b)=>{
      if (a===b || edges.get(a).has(b)) return;
      edges.get(a).add(b);
      indeg.set(b,indeg.get(b)+1);
    };
    const surfaceBand=(type,bottom)=>bottom
      ? (type==="Solder Mask"?M*10+20 : type==="Coverlay"?M*10+25 : type==="Stiffener"?M*10+40 : M*10+50)
      : (type==="Overlay"?-50 : type==="Stiffener"?-40 : type==="Solder Mask"?-30 : -25);
    const privateBand=(layers,idx,firstCu,lastCu)=>{
      if (firstCu<0 || idx<firstCu) {
        let hasStiffBefore=false, hasMaskBefore=false, hasMaskAfter=false;
        for (let j=0; j<idx; j++) {
          if (layers[j].type==="Stiffener") hasStiffBefore=true;
          if (layers[j].type==="Coverlay" || layers[j].type==="Solder Mask") hasMaskBefore=true;
        }
        const limit=firstCu<0?layers.length:firstCu;
        for (let j=idx+1; j<limit; j++)
          if (layers[j].type==="Coverlay" || layers[j].type==="Solder Mask") hasMaskAfter=true;
        return hasStiffBefore && hasMaskAfter && !hasMaskBefore ? -35 : -20;
      }
      if (idx>lastCu) {
        let hasMaskBefore=false;
        for (let j=lastCu+1; j<idx; j++)
          if (layers[j].type==="Coverlay" || layers[j].type==="Solder Mask") hasMaskBefore=true;
        return hasMaskBefore ? M*10+35 : M*10+10;
      }
      let prevCu=0;
      for (let j=idx-1; j>=0; j--) if (S.isCopper(layers[j])) {prevCu=copperIdx.get(layers[j].key)??0; break;}
      return prevCu*10+5;
    };
    const buildChain=(layers,subIdx,subId,isFlex)=>{
      const isMain=subIdx===0, sFirst=layers.findIndex(S.isCopper), sLast=layers.findLastIndex(S.isCopper);
      const topCu=layers[sFirst]?.key||topKey, botCu=layers[sLast]?.key||botKey;
      const surfaceSeen=new Set(), chain=[], entries=[];
      for (let idx=0; idx<layers.length; idx++) {
        const row=layers[idx];
        if (WaffleStackupMaterials.unknownFinish(row)) continue;
        const side=sFirst<0?"TOP":idx<=sFirst?"TOP":idx>=sLast?"BOTTOM":"INNER";
        if (isMain && idx===first && needsMask(above))
          chain.push(ensureNode("Top mask",{kind:"surface",type:"Solder Mask",bottom:false,ref:topKey,band:surfaceBand("Solder Mask",false),subIdx:0,idx:-1}));
        let id;
        if (S.isCopper(row)) {
          id=ensureNode(row.key,{kind:"copper",row,side,band:(copperIdx.get(row.key)??0)*10,subIdx:0,idx});
        } else if (Object.hasOwn(surfaceLayers,row.type)) {
          const bottom=sLast>=0 && idx>sLast;
          const key=surfaceLayers[row.type].keys[bottom?1:0];
          if (surfaceSeen.has(key))
            throw Error("ODB++ cannot export "+model.doc.name+" with multiple "+row.type.toLowerCase()+" layers on the same side.");
          surfaceSeen.add(key);
          id=ensureNode(key,{kind:"surface",type:row.type,bottom,ref:bottom?botCu:topCu,
            row,band:surfaceBand(row.type,bottom),subIdx,idx});
        } else {
          id=ensureNode((isMain?"main:":"sub:"+subId+":")+idx,{kind:"dielectric",row,side,isFlex,
            ref:idx<sFirst?topCu:botCu,
            band:privateBand(layers,idx,sFirst,sLast),subIdx,idx});
        }
        chain.push(id);
        entries.push({id,row});
        if (isMain && idx===last && needsMask(below))
          chain.push(ensureNode("Bottom mask",{kind:"surface",type:"Solder Mask",bottom:true,ref:botKey,band:surfaceBand("Solder Mask",true),subIdx:0,idx:layers.length}));
      }
      for (let i=1; i<chain.length; i++) addEdge(chain[i-1],chain[i]);
      return entries;
    };
    const mainEntries=buildChain(stack.layers,0,"main",flex);
    const subChains=extraSubs.map((sub,i)=>({sub,entries:buildChain(sub.layers,i+1,sub.id,!!sub.flex)}));
    const cmpNode=(a,b)=>{
      const na=nodes.get(a), nb=nodes.get(b);
      return na.band-nb.band || na.subIdx-nb.subIdx || na.idx-nb.idx;
    };
    const ready=[...nodes.keys()].filter(id=>indeg.get(id)===0).sort(cmpNode);
    const ordered=[];
    while (ready.length) {
      const id=ready.shift();
      ordered.push(id);
      for (const next of edges.get(id)) {
        const d=indeg.get(next)-1;
        indeg.set(next,d);
        if (d===0) {
          ready.push(next);
          ready.sort(cmpNode);
        }
      }
    }
    if (ordered.length!==nodes.size)
      throw Error("ODB++ cannot export "+model.doc.name+" because its substacks order shared layers inconsistently.");

    let dielectric=0;
    const addDielectric=(row,side,isFlex,ref)=>{
      const n=++dielectric, material=nameOf(row.material||row.name,row.type==="Adhesive"?"adhesive":"dielectric");
      const finish=row.type==="Surface Finish";
      const dType=row.type==="Adhesive"?"ADHESIVE":(row.dielectric?.toUpperCase()||"NONE");
      const layer=add("material:"+n,"material_"+n,finish?"MASK":"DIELECTRIC",{side,...(finish ?
        {ref} : {dielectricType:dType,material,form:isFlex?"FLEX":"RIGID"})});
      materialRows.set(layer.key,row);
      return layer;
    };
    const nodeLayers=new Map();

    add("component-top","comp_+_top","COMPONENT");
    const ownStiffener=side=>rf?.stiffeners.some(s=>s.region==null && s.side===side);
    if (ownStiffener("Top")) outer("Stiffener",false);
    add("Top paste","paste_top","SOLDER_PASTE",{ref:topKey});
    if (!nodes.has("Silk")) outer("Overlay",false);
    for (const id of ordered) {
      const node=nodes.get(id);
      let layer;
      if (node.kind==="copper") {
        const plane=node.row.type==="Plane", cuFlex=flexCopper.has(node.row.key);
        layer=add(node.row.key,nameOf(node.row.key,"copper"),plane?"POWER_GROUND":"SIGNAL",{
          side:node.side,...(cuFlex?{subtype:plane?"PG_FLEX":"SIGNAL_FLEX"}:{})});
        copper.set(node.row.key,layer);
      } else if (node.kind==="surface") {
        layer=outer(node.type,node.bottom,node.ref);
      } else {
        layer=addDielectric(node.row,node.side,node.isFlex,node.ref);
      }
      if (node.row && !materialRows.has(layer.key)) materialRows.set(layer.key,node.row);
      nodeLayers.set(id,layer);
    }
    if (!nodes.has("Bottom silk")) outer("Overlay",true);
    if (ownStiffener("Bottom")) outer("Stiffener",true);
    add("Bottom paste","paste_bottom","SOLDER_PASTE",{ref:botKey});
    add("component-bottom","comp_+_bot","COMPONENT");
    for (const {id,row} of mainEntries) materials.push({layer:nodeLayers.get(id),row});
    if (models.some(fm=>fm.panel) && [...keys.values()].some(layer=>layer.subtype==="COVERLAY" || layer.subtype==="STIFFENER"))
      throw Error("ODB++ panel export does not support boards with coverlay or stiffeners.");
    if (isRigidFlex) {
      add("rigid-flex-zones","rigid_flex_zones","DOCUMENT",{subtype:"RIGID_FLEX"});
      if (rf?.bends?.length) add("bend-area","bend_area","DOCUMENT",{subtype:"BEND_AREA"});
    }
    add("outline","profile_rout","ROUT");
    for (const fm of models) {
      const featureOverrides=new Map();
      for (const l of prepared?.catalogue(fm) ?? F.gerberLayers(fm)) {
        if (l.features) featureOverrides.set(l.key,l.features);
        else featureOverrides.delete(l.key);
        if (keys.has(l.key) || l.key==="outline") continue;
        if (["Top mask","Bottom mask"].includes(l.key)) continue;
        add(l.key,"document_"+nameOf(l.key,"layer"),"DOCUMENT",{context:"MISC"});
      }
      films.set(fm,featureOverrides);
      const groups=new Map(), outerBottom=fm.stack.length-1;
      for (const group of F.drillGroups(fm)) for (const hit of group.hits) {
        const slots=!!hit.endpoints, back=hit.backdrill;
        // (The kind and direction are of the span as drawn; the layers named, those its region has: drillGroups.)
        let [start,end]=group.stated;
        const fromBottom=back ? back==="bottom" : group.span[0]>0&&group.span[1]===outerBottom;
        if (back) {
          // The shared span lists removed copper. The ODB++ operation also
          // names the next, retained layer as its endpoint and its stop.
          const stop=fm.stack.indexOf(hit.stop), [firstRemoved,lastRemoved]=hit.span;
          const fromOuterLayer=back==="top" ? firstRemoved===0 && stop===lastRemoved+1 :
            lastRemoved===outerBottom && stop===firstRemoved-1;
          if (stop<0 || !fromOuterLayer || slots || !Number.isFinite(hit.stub) || hit.stub<0)
            throw Error("ODB++ cannot resolve the "+back+" back-drill to "+hit.stop+" on "+fm.doc.name+".");
          [start,end]=back==="top" ? [start,stop] : [stop,end];
        }
        if (start<0 || end>outerBottom || start>end || (start===end && !group.region && outerBottom>0))
          throw Error("ODB++ cannot resolve a drill span on "+fm.doc.name+".");
        const direction=fromBottom?"bottom2top":"top2bottom";
        const span=[copper.get(fm.stack[start]).name,copper.get(fm.stack[end]).name];
        const operation=back?"backdrill_"+back+"_"+span.join("_"):group.key;
        const key=(slots?"rout_":"drill_")+cleanName(operation);
        const row=add(key,key,slots?"ROUT":"DRILL",{start:span[0],end:span[1],direction,
          ...(back?{subtype:"BACKDRILL",stop:copper.get(hit.stop).name}:{})});
        if (!groups.has(row)) groups.set(row,{row,group:{plated:hit.plated,laser:hit.laser,hits:[]}});
        groups.get(row).group.hits.push(hit);
      }
      drills.set(fm,[...groups.values()]);
    }
    const layers=[...keys.values()];
    layers.forEach((l,i)=>{l.number=i; l.uid=i+1;});
    let rigidFlex=null;
    if (isRigidFlex) {
      const usedStackupNames=new Set(), stackupNameById=new Map();
      const canonicalStackupName=(raw,fallback)=>{
        const base=odbText(raw)||odbText(fallback)||"PCB";
        let name=base, n=1;
        while (usedStackupNames.has(name)) name=base+"_"+ ++n;
        usedStackupNames.add(name);
        return name;
      };
      const mainName=canonicalStackupName(subs[0].name,"PCB");
      stackupNameById.set("main",mainName);
      const substacks=[
        {id:"main",name:mainName,flex:!!subs[0].flex,materials},
        ...subChains.map(({sub,entries})=>{
          const name=canonicalStackupName(sub.name,sub.id);
          stackupNameById.set(sub.id,name);
          return {
            id:sub.id,name,flex:!!sub.flex,
            materials:entries.map(({id,row})=>({layer:nodeLayers.get(id),row}))
          };
        })
      ];
      const regionsById=new Map((rf?.regions||[]).map(r=>[r.id,r]));
      const zones=(rf?.regions||[]).map(r=>({id:r.id,name:r.name,stackId:r.stack,stackName:stackupNameById.get(r.stack)||mainName,flex:!!r.flex,thickness:r.thickness,points:r.points,stiffeners:r.stiffeners}));
      const bends=(rf?.bends||[]).map(b=>({id:b.id,name:b.name,regionName:regionsById.get(b.region)?.name||"",angle:b.angle,radius:b.radius,width:b.width,
        dynamic:!!b.dynamic,order:b.order,a:b.a,b:b.b,zone:b.zone}));
      rigidFlex={substacks,zones,bends,stackupNameById};
    }
    return {layers,keys,copper,materials,materialRows,drills,films,rigidFlex};
  }

  function step(files,name,model,schema,settings,symbols,options,assembly,children,index) {
    const F=G.WaffleFabOutputs, xy=coordinates(model,settings), root="steps/"+name+"/";
    const stats={features:0,arcs:0,drills:0,components:0,nets:0};
    const shape=tape(xy.units);
    const {profile,routedCutouts,droppedCutouts}=stepProfile(shape,model,xy);
    if (routedCutouts) stats.routedCutouts=routedCutouts;
    if (droppedCutouts) stats.droppedCutouts=droppedCutouts;
    files.set(root+"profile",shape.output());
    const featureIds=new Map(schema.layers.filter(l=>l.type!=="DIELECTRIC" && l.type!=="COMPONENT")
      .map(l=>[l,schema.layers.length*(index+1)+l.uid]));
    const films=schema.films.get(model);
    const fids=G.WaffleODBData.electrical(model,schema,xy,assembly,featureIds,settings,films);
    const repeats=(model.panel?.instances||[]).filter(inst=>!inst.mirror).map(inst=>{
      const child=children.get(inst.board.id);
      const datum=F.originFor(child.model,settings), at=xy.raw(inst.T(datum));
      return block("STEP-REPEAT",{NAME:child.name,X:at[0]/1e6,Y:at[1]/1e6,DX:0,DY:0,NX:1,NY:1,
        ANGLE:angle(inst.rotation),FLIP:"NO",MIRROR:"NO"}).trimEnd();
    });
    files.set(root+"stephdr",text([xy.units,"X_DATUM=0","Y_DATUM=0","X_ORIGIN=0","Y_ORIGIN=0",
      ...(assembly.active&&model.parts.length?["AFFECTING_BOM=0"]:[]),...repeats]));
    const rfStep=schema.rigidFlex && !model.panel ? G.WaffleRigidFlex?.regionsResolved?.(model.doc,model.defs) : null;
    const stepAttrs=[...(assembly.rows.length?[".current_variant="+assembly.active]:[]),
      ...(rfStep?[".rigid_flex=yes",".stackup_zones="+rfStep.regions.length,".bend_count="+rfStep.bends.length]:[])];
    if (stepAttrs.length) files.set(root+"attrlist",text([xy.units,...stepAttrs]));
    const groups=new Map(schema.drills.get(model).map(({row,group})=>[row,group]));
    for (const layer of schema.layers) {
      if (layer.type==="COMPONENT") continue;
      const path=root+"layers/"+layer.name+"/", attributes=[];
      const material=schema.materialRows.get(layer.key);
      if (Number.isFinite(material?.dk)) attributes.push(".dielectric_constant="+decimal(material.dk,6));
      if (Number.isFinite(material?.df)) attributes.push(".loss_tangent="+decimal(material.df,8));
      if (layer.subtype==="STIFFENER" && material?.material) {
        const mat=odbText(material.material);
        if (mat) attributes.push(".stiffener_material="+mat);
      }
      if (layer.subtype==="STIFFENER" && material?.thickness!=null) attributes.push(".stiffener_thickness="+xy.dimension(material.thickness));
      if (layer.direction) attributes.push(".drill_layer_direction="+layer.direction);
      if (layer.stop) attributes.push(".backdrill_penetrate_stop_layer="+layer.stop);
      if (layer.type==="DIELECTRIC" || attributes.length) files.set(path+"attrlist",text([xy.units,...attributes]));
      if (layer.type==="DIELECTRIC") continue;
      const t=tape(xy.units,featureIds.get(layer));
      const group=groups.get(layer);
      if (group) {
        const drilled=drillRows(t,group,xy,fids,layer,options);
        files.set(path+"tools",drilled.tools);
        stats.drills+=drilled.count;
      } else if (layer.key==="outline") {
        // The panel's finished contour includes every routed channel and the tab gaps.
        // A repeated board contributes its profile for reference and no machining paths.
        if (!options.panelId || model.panel) profileStroke(t,profile,settings.profileWidth,xy);
      } else if (layer.subtype==="COVERLAY") {
        const film=model.flex?.layers.find(f=>f.key===layer.key);
        if (!film && !schema.rigidFlex) throw Error("ODB++ cannot resolve "+layer.key.toLowerCase()+" openings for "+model.doc.name+".");
        // Write the shared film's pad openings as clockwise clearance islands.
        for (const opening of film?.openings||[]) {
          surface(t,pointRing(cwPoints(opening.poly),xy.raw));
        }
      } else if (layer.subtype==="STIFFENER") {
        const side=layer.side==="BOTTOM"?"Bottom":"Top";
        for (const st of rfStep?.stiffeners||[]) {
          if (st.side!==side) continue;
          const fields=[t.attr(".stiffener"),t.attr(".region_name")+"="+t.str(st.name)];
          const stMat=st.material?odbText(st.material):"";
          if (stMat) fields.push(t.attr(".stiffener_material")+"="+t.str(stMat));
          if (st.thickness!=null) fields.push(t.attr(".stiffener_thickness")+"="+xy.dimension(st.thickness));
          surface(t,pointRing(cwPoints(st.points),xy.raw),[],"P",";"+fields.join(","));
        }
      } else if (layer.subtype==="RIGID_FLEX") {
        for (const reg of rfStep?.regions||[]) {
          const sName=schema.rigidFlex?.stackupNameById?.get(reg.stack)||reg.stackName;
          const fields=[
            t.attr(reg.flex?".flex_region":".rigid_region"),
            t.attr(".region_name")+"="+t.str(reg.name),
            t.attr(".stackup_name")+"="+t.str(sName),
            t.attr(".board_thickness")+"="+xy.dimension(reg.thickness)
          ];
          surface(t,pointRing(cwPoints(reg.points),xy.raw),[],"P",";"+fields.join(","));
        }
      } else if (layer.subtype==="BEND_AREA") {
        for (const b of rfStep?.bends||[]) {
          const shared=[
            t.attr(".bend_name")+"="+t.str(b.name),
            t.attr(".bend_angle")+"="+digits(b.angle),
            t.attr(".bend_radius")+"="+xy.dimension(b.radius),
            t.attr(".bend_width")+"="+xy.dimension(b.width),
            t.attr(".bend_type")+"="+t.str(b.dynamic?"dynamic":"static"),
            ...(b.order?[t.attr(".bend_order")+"="+b.order]:[])
          ];
          if (b.width>1e-6 && b.zone?.length>=3)
            surface(t,pointRing(cwPoints(b.zone),xy.raw),[],"P",";"+[t.attr(".bend_area"),...shared].join(","));
          stroke([b.a,b.b],.15,t,xy,0,";"+[t.attr(".bend_line"),...shared].join(","));
        }
      } else {
        const rows=films.get(layer.key)||model.layers.get(layer.key)||[];
        const plot=f=>{
          const before=t.rows.length;
          plotFeature(t,f,xy,settings,symbols);
          options.plottedFeature?.(f,t.rows.length>before,layer.name);
          fids.graphic(f,layer,before,t.rows.length);
        };
        for (const f of rows) if (f.t==="pour") plot(f);
        for (const f of rows) if (f.t!=="pour") plot(f);
      }
      stats.features+=t.rows.length;
      stats.arcs+=t.rows.reduce((n,row)=>n+(row.startsWith("A ")?1:(row.match(/\nOC /g)||[]).length),0);
      files.set(path+"features",t.output());
    }
    Object.assign(stats,fids.write(files,root));
    return stats;
  }
  function build(project,requested,options={},prepared) {
    const F=G.WaffleFabOutputs, date=options.date==null?new Date(0):new Date(options.date);
    if (!Number.isFinite(date.getTime())) throw Error("Choose a valid ODB++ creation date.");
    const settings=F.settle({...options,date,units:options.units==="in"?"in":"mm"});
    const panel=options.panelId&&G.WafflePanel.analyse(project,options.panelId,{...options,date,odbRepeat:true},prepared?.panel?.(date));
    const boards=panel ? [...panel.odbBoards.values()] : [options.model||
      F.analyse(project,requested,{variant:options.variant,strictLayers:options.strictLayers,provenance:options.provenance,
        omitUnconnectedMidLayerPads:options.omitUnconnectedMidLayerPads})];
    const models=panel?[...boards,panel]:boards, board=models[0], schema=productLayers(models,prepared?.writers);
    const assembly=G.WaffleODBData.variants(project,options.variant);
    const title=panel?.doc.name||board.doc.name, root="waffle_"+nameOf(options.fileStem||title,"board");
    const files=new Map(), symbols=new Map(), stats={steps:{}};
    const steps=boards.map((_,i)=>i?"pcb_"+(i+1):"pcb");
    const children=new Map(boards.map((model,i)=>[model.doc.id,{model,name:steps[i]}]));
    if (panel) steps.push("panel");
    const stamp=date.toISOString().slice(0,19).replace(/[-:]/g,"").replace("T",".");
    files.set("fonts/standard",standardFont());
    files.set("misc/info",text(["UNITS="+(settings.units==="in"?"INCH":"MM"),"PRODUCT_MODEL_NAME="+root,"ODB_VERSION_MAJOR=8",
      "ODB_VERSION_MINOR=1","ODB_SOURCE=Waffle","CREATION_DATE="+stamp,"SAVE_DATE="+stamp,"SAVE_APP=Waffle","MAX_UID="+schema.layers.length*(models.length+1)]));
    if (assembly.rows.length) files.set("misc/attrlist",text([coordinates(board,settings).units,
      ".variant_list="+assembly.rows.map(row=>row.token).join(":")]));
    files.set("matrix/matrix",steps.map((name,i)=>block("STEP",{COL:i+1,NAME:name})).join("\n")+
      schema.layers.map(l=>block("LAYER",{ROW:l.number+1,CONTEXT:l.context,TYPE:l.type,ID:l.uid,NAME:l.name,POLARITY:l.polarity,
        START_NAME:l.start||"",END_NAME:l.end||"",OLD_NAME:"",ADD_TYPE:l.subtype||"",
        ...(l.dielectricType?{DIELECTRIC_TYPE:l.dielectricType,DIELECTRIC_NAME:l.material,FORM:l.form}:{}),
        ...(l.ref?{REF:schema.copper.get(l.ref).uid}:{})})).join("\n"));
    files.set("matrix/stackup.xml",G.WaffleODBData.stackup(schema));
    for (const [i,model] of models.entries()) stats.steps[steps[i]]=step(files,steps[i],model,schema,settings,symbols,options,assembly,children,i);
    for (const {name,polygon,primitives} of symbols.values()) {
      const t=tape(coordinates(board,settings).units);
      if (polygon) surface(t,polygon);
      for (const p of primitives||[]) t.add("P "+pos(p.at)+" "+t.symbol(p.name)+" P 0 8 "+p.orient);
      files.set("symbols/"+name+"/features",t.output());
    }
    stats.layers=schema.layers.length; stats.symbols=symbols.size;
    const warnings=[...new Set(models.flatMap((model,i)=>{
      const st=stats.steps[steps[i]], list=[...F.warnings(model)], unknown=G.WaffleStackupMaterials.unknownFinishNote(model.doc.stackup,"ODB++");
      if (unknown) list.push(model.doc.name+": "+unknown);
      if (st.routedCutouts) list.push(model.doc.name+": Intersecting cutout paths are on the profile_rout layer.");
      if (st.droppedCutouts) list.push(model.doc.name+": "+st.droppedCutouts+" board cutout"+(st.droppedCutouts===1?" lies":"s lie")+" outside the board outline and "+(st.droppedCutouts===1?"was":"were")+" omitted from the ODB++ step profile.");
      return list;
    }))];
    return {name:F.baseName(options.fileStem||title)+".tgz",bytes:tgz(root,files),stats,warnings};
  }
  return Object.freeze({build});
})();
