"use strict";

if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WafflePolygonOverlay && typeof require === "function") require("../../shared/geometry-graphics/polygon-overlay.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WafflePCBText && typeof require === "function") require("../pcb-editing/pcb-text.js");
if (!globalThis.WafflePCBTextRich && typeof require === "function") require("../pcb-editing/pcb-text-rich.js");
if (!globalThis.WafflePCBPours && typeof require === "function") require("../../kernel/geometry/pcb-pours.js");
if (!globalThis.WaffleRuleScopeDemand && typeof require === "function") require("../../kernel/records/rule-scope-demand.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleCopper && typeof importScripts === "function") importScripts("../../kernel/geometry/copper.js");

// Altium-style polygon pours. A polygon is an editable board item; pouring it
// produces copper regions in the WafflePCBPours format (one outline plus its
// holes, float64 contours in Altium units, base64), so the board renderer and
// the Gerber writer treat poured and imported copper identically.
//
// The boolean core is an exact integer overlay: every boundary of every input
// class is split at all crossings, coincident edges are merged, each edge is
// classified by the winding numbers on its two sides, and the edges where the
// pour predicate changes are linked into rings. Coordinates are integers of at
// most 2^24, so every orientation product is exact in a double.
globalThis.WafflePolygonPour=(()=>{
  const ALTIUM_UNIT=.00000254,TAU=Math.PI*2,LIMIT=1.6e7,SAFE=2e-5,TRACK_CHORD_ERROR=.001;
  const ARC_STAMP="resolved arc centerline";
  const COPPER=/^(?:Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const now=()=>globalThis.performance?.now?.()??Date.now();
  const own=(o,k)=>o!=null&&Object.prototype.hasOwnProperty.call(o,k);
  const finite=Number.isFinite;
  // The footprint a placed part pours around: Waffle.placedFootprint, the one owner (alternate and legacy-mirror correction).
  const partFp=(defs,item,doc)=>Waffle.placedFootprint(defs,item,doc);

  // ---------------------------------------------------------------- layers
  const appearance=()=>globalThis.WafflePCBAppearance;
  // A row's texts on copper: a board text, a part's footprint text or its imported annotation, as the films plot them and
  // the DRC measures them (WafflePCBText). ink: the box of the plotted ink and its corners, null where nothing is plotted.
  // A pour keeps clear of that box and not of the letters' outlines: so Altium stores its fills, with square corners.
  const onCopper=layer=>COPPER.test(layer||"");
  const hasCopperText=(row,doc,defs)=>row.kind==="label"?onCopper(row.layer):row.kind==="part"&&
    (!!partFp(defs,row,doc)?.shapes?.some(s=>s.kind==="text"&&onCopper(WaffleLayers.shapeLayer(row,s)))||!!appearance().sourceLabels(doc,row)?.some(a=>onCopper(a.layer)));
  // Whether text on the board's copper may show a field, which can be another document's.
  const showsFields=(doc,defs)=>doc.items.some(row=>hasCopperText(row,doc,defs)&&!!globalThis.WafflePCBText?.inkKey(row,doc,null,defs,onCopper));
  // In a worker: the editor's Single "\" negation preference, which changes that ink with no edit.
  const letterText=negation=>globalThis.WaffleSchAppearance?.singleNegation(negation,true);
  function copperTexts(row,doc,defs,options,memo){
    if(!hasCopperText(row,doc,defs))return [];
    let texts=memo?.texts.get(row);
    if(!texts){
      const T=globalThis.WafflePCBText;
      if(!T)throw Error("The text module is not loaded: a pour cannot clear the text on copper.");
      const project=copperProject(doc,options),parent=row.kind==="part"?row:null;
      texts=[];for(const t of T.placedTexts(row,doc,defs,onCopper))texts.push({...t,parent,ink:T.placedBox(t,doc,project)});
      memo?.texts.set(row,texts);
    }
    return texts;
  }
  // The corners of the box a pour cleared for a text before it read the ink: guessed from the number of its letters.
  function guessedBox(s,frame){
    const size=+s.size||.75,w=String(s.text||"").length*size*.65,at={x:+s.x||0,y:+s.y||0,angle:s.angle||0};
    return w>0?[[0,-size],[w,-size],[w,.2*size],[0,.2*size]].map(q=>world(...world(...q,at),frame)):null;
  }
  // Whether a path draws anything: a line with a width, or a filled outline.
  const drawsInk=s=>+s.width>0||!!(s.fill&&s.closed);
  // Same transform as Waffle.world: mirror X (if set), rotate about the origin, then translate.
  function world(x,y,frame){return frame?Waffle.world([x,y],frame):[x,y];}
  const curves=WaffleGeometryCurves;
  const pathArc=item=>!item.fill&&Waffle.pathArc(item);
  const placedArc=(edge,part)=>part?curves.placeEdge(edge,curves.artworkFrame(part)):edge;
  // The points of a packed row (WafflePackedBoard) as x, y, x, y… in out, without the pairs that reading
  // row.points makes, and how many; -1 for a row whose points are to be read as they are.
  const flatPoints=(row,out)=>globalThis.WafflePackedBoard.readPoints(row,out);
  // The board's polygons, cutouts and shelved pours too, in board order.
  const polygonRows=doc=>globalThis.WafflePackedBoard.ofKind(doc.items||[],"polygon");
  const FLAT=[];
  // Waffle.bounds of the first n of them.
  function flatBounds(flat,n){
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(let k=0;k<2*n;k+=2){
      const x=flat[k],y=flat[k+1];
      if(!finite(x)||!finite(y))continue;
      x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);
    }
    return x0===Infinity?null:[x0,y0,x1,y1];
  }
  const flatFinite=(flat,n)=>{for(let k=0;k<2*n;k++)if(!finite(flat[k]))return false;return true;};
  // The runs of a path (world points, finite only, two or more): a track's points as they are when
  // every one is usable (no copy), else filtered; an arc's chords.
  const usablePoint=p=>finite(p?.[0])&&finite(p?.[1]);
  function pathRuns(item,parent,arc,box){
    const edge=arc&&curves.arcEdge(arc),runs=edge?curves.arcRuns(placedArc(edge,parent),TRACK_CHORD_ERROR,box,edge):[item.points||[]];
    const out=[];
    for(const points of runs){
      const placed=parent?points.map(p=>world(p[0],p[1],parent)):points;
      const pts=placed.every(usablePoint)?placed:placed.filter(usablePoint);
      if(pts.length>1)out.push(pts);
    }
    return out;
  }

  // -------------------------------------------------------------- settings
  const {settings,DEFAULTS,SETTINGS,STYLES,FIXED,outlineOf,pourIndexOf,pourOrder}=globalThis.WafflePCBPours;
  // The clearance of a pour that replaces the rules' gaps, or null: none of its own, or one that is only
  // the least it keeps (clearanceMode "minimum", a KiCad zone's), so that each neighbour's rule counts too.
  const replacingClearance=s=>s.clearanceMode==="minimum"?null:s.clearance??null;
  // A new polygon item. The outline lives in `points` with `closed:true`, like
  // other editable path items, so moving, bounds, hit testing, vertex handles
  // and the pcb-pours geometry fingerprint all work without special cases.
  function make(outline,fields={}){
    const id=globalThis.Waffle?.id?.()||("p"+Date.now().toString(36)+Math.random().toString(36).slice(2));
    const item={id,kind:"polygon"};
    for(const k of SETTINGS){
      if(k==="clearance"||k==="boardClearance"||k==="cutout"||k==="shelved")continue;
      item[k]=DEFAULTS[k];
    }
    Object.assign(item,fields);
    delete item.outline;
    item.points=(fields.points||outline||fields.outline||[]).map(p=>[+p[0],+p[1]]);
    item.closed=true;
    return item;
  }
  function validate(item){
    const bad=m=>{throw Error("Invalid polygon pour: "+m);};
    if(!item||item.kind!=="polygon")bad("kind");
    const pts=outlineOf(item);
    if(pts.length<3||!pts.every(p=>Array.isArray(p)&&p.length===2&&p.every(v=>finite(v)&&Math.abs(v)<1e8)))bad("outline");
    if(typeof item.layer!=="string"||!(COPPER.test(item.layer)||item.cutout&&item.layer==="Multi"))bad("layer");
    if(item.net!=null&&typeof item.net!=="string")bad("net");
    for(const k of ["clearance","reliefConductorWidth","reliefAirGap","minPrimLength","arcApproximation","islandAreaThreshold","boardClearance"])
      if(item[k]!=null&&(!finite(item[k])||item[k]<0||item[k]>1000))bad(k);
    if(item.clearanceMode!=null&&item.clearanceMode!=="minimum")bad("clearanceMode");
    if(item.connectStyle!=null&&!STYLES.includes(item.connectStyle))bad("connectStyle");
    if(item.viaConnectStyle!=null&&!STYLES.includes(item.viaConnectStyle))bad("viaConnectStyle");
    if(item.powerPlane){
      if(!/^PLANE(?:[1-9]|1[0-6])$/.test(item.powerPlane.sourceLayer)||!/^Inner /.test(item.layer))bad("power plane");
      for(const g of [item.powerPlane.pad,item.powerPlane.via])if(g&&(![g.expansion,g.airGap,g.width].every(n=>finite(n)&&n>=0&&n<=1000)||![2,4].includes(g.entries)))bad("plane relief");
    }
    if(item.connectOverrides!=null){
      const o=item.connectOverrides;
      if(typeof o!=="object"||Array.isArray(o)||Object.keys(o).length>100000||Object.entries(o).some(([k,v])=>!k||k.length>300||!FIXED.includes(v)))bad("connectOverrides");
    }
    if(item.reliefEntries!=null&&![2,4].includes(item.reliefEntries))bad("reliefEntries");
    if(item.reliefAngle!=null&&![45,90].includes(item.reliefAngle))bad("reliefAngle");
    for(const k of ["pourOverSameNet","removeDeadCopper","cutout","shelved"])if(item[k]!=null&&typeof item[k]!=="boolean")bad(k);
    if(item.sourcePourOver!=null&&(![0,1,2].includes(item.sourcePourOver.style)||typeof item.sourcePourOver.sameNet!=="boolean"))bad("sourcePourOver");
    if(item.fillMode!=null&&!["solid","hatched","outline"].includes(item.fillMode))bad("fillMode");
    if(item.neckWidth!=null&&(!finite(item.neckWidth)||item.neckWidth<0||item.neckWidth>5))bad("neckWidth");
    for(const k of ["hatchPitch","hatchWidth"])if(item[k]!=null&&(!finite(item[k])||item[k]<=0||item[k]>100))bad(k);
    if(item.hatchAngle!=null&&![0,45,90].includes(item.hatchAngle))bad("hatchAngle");
    if(item.pourIndex!=null&&!finite(item.pourIndex))bad("pourIndex");
    return item;
  }
  // Internal planes. A plane pour (powerPlane) sits on a Plane-type inner layer of the stack and
  // carries the layer's internal plane number (sourceLayer, PLANE1-16: from the Altium import, or
  // given here when Waffle makes the plane), one number per layer.
  const PLANE_ID=/^PLANE(?:[1-9]|1[0-6])$/;
  // planeLayer(doc, layer, defs?): the layer is a Plane-type inner layer of the board's stack.
  function planeLayer(doc,layer,defs){
    if(!/^Inner /.test(layer||""))return false;
    let stack=null;try{stack=globalThis.WaffleStackup?.get?.(doc,defs)||null;}catch{/* the stored stack below */}
    const cu=((stack||doc?.stackup)?.layers||[]).filter(l=>l?.type==="Signal"||l?.type==="Plane");
    return cu.some((l,i)=>(l.key||(i===0?"Top":i===cu.length-1?"Bottom":"Inner "+i))===layer&&l.type==="Plane");
  }
  // planeSource(doc, layer, except?): the number the layer's plane pours use, else the lowest one
  // no other layer's plane pours use, else null (all 16 taken). except: pour ids left out.
  function planeSource(doc,layer,except){
    const skip=new Set([].concat(except??[])),used=new Set();
    for(const p of doc?.items||[]){
      const s=p.kind==="polygon"&&!skip.has(p.id)&&p.powerPlane?.sourceLayer;
      if(!PLANE_ID.test(s||""))continue;
      if(p.layer===layer)return s;
      used.add(s);
    }
    for(let n=1;n<=16;n++)if(!used.has("PLANE"+n))return "PLANE"+n;
    return null;
  }
  const planesFull=layer=>Error("All 16 internal plane numbers are used by other layers, so "+layer+" cannot hold an internal plane.");
  // planeOnLayer(doc, item, layer, defs?): the item's powerPlane once it moves to `layer`, numbered
  // for that layer; undefined when it is no plane or the layer is no plane layer (it pours as a
  // positive pour there). Throws when all 16 numbers are taken.
  function planeOnLayer(doc,item,layer,defs){
    const g=item?.powerPlane;if(!g)return undefined;
    if(layer===item.layer&&PLANE_ID.test(g.sourceLayer||""))return g;
    if(!planeLayer(doc,layer,defs))return undefined;
    const s=planeSource(doc,layer,item.id);if(!s)throw planesFull(layer);
    return {...g,sourceLayer:s};
  }

  // ------------------------------------------------------- exact overlay
  // PourCore holds the exact integer overlay and the island post-processing.
  // It refers to no outer binding, so the live-pour worker is built from its
  // source text (PourCore.toString()) and runs the same code as the editor.
  function PourCore(){
    const now=()=>globalThis.performance?.now?.()??Date.now();
    const readShape=(shape,out)=>{
      const end=ringWords(shape);
      out.n=end>>1;
      if(out.n<3)return;
      out.ring=shape.ring;
      out.o=0;
      out.tags=shape.tags||null;
      out.t=0;
    };
    const {orient,pairCrosses,edgeList,planarize,merge,classify,classifyRays,trace,simplify,area2,boxOf,pointInRing,bandsOf,pointIn,islands,overlayRings,overlayInt}=globalThis.WafflePolygonOverlay.core(readShape,shape=>ringWords(shape)>>1);
    function segmentsTouch(ax,ay,bx,by,cx,cy,dx,dy){
      const d1=orient(ax,ay,bx,by,cx,cy),d2=orient(ax,ay,bx,by,dx,dy),d3=orient(cx,cy,dx,dy,ax,ay),d4=orient(cx,cy,dx,dy,bx,by);
      if(((d1>0&&d2<0)||(d1<0&&d2>0))&&((d3>0&&d4<0)||(d3<0&&d4>0)))return true;
      const on=(px,py,qx,qy,rx,ry)=>rx>=Math.min(px,qx)&&rx<=Math.max(px,qx)&&ry>=Math.min(py,qy)&&ry<=Math.max(py,qy);
      return (d1===0&&on(ax,ay,bx,by,cx,cy))||(d2===0&&on(ax,ay,bx,by,dx,dy))||(d3===0&&on(cx,cy,dx,dy,ax,ay))||(d4===0&&on(cx,cy,dx,dy,bx,by));
    }
    function inIsland(x,y,isl){
      const o=pointInRing(x,y,isl.ring);if(o<0)return false;if(o===0)return true;
      for(const h of isl.holes)if(x>=h.box[0]&&x<=h.box[2]&&y>=h.box[1]&&y<=h.box[3]&&pointInRing(x,y,h.ring)>0)return false;
      return true;
    }
    function touches(a,isl){
      const b=a.box,ib=isl.box;
      if(b[0]>ib[2]||b[2]<ib[0]||b[1]>ib[3]||b[3]<ib[1])return false;
      const r=a.ring,n=r.length>>1;
      if(!n)return false;
      if(inIsland(r[0],r[1],isl))return true;
      if(pointInRing(isl.ring[0],isl.ring[1],r)>=0)return true;
      for(let j=-1;j<isl.holes.length;j++){
        const contour=j<0?isl:isl.holes[j],cb=contour.box;
        if(cb[0]>b[2]||cb[2]<b[0]||cb[1]>b[3]||cb[3]<b[1])continue;
        const ring=contour.ring,m=ring.length>>1;
        for(let i=0,j=m-1;i<m;j=i++){
          const x1=ring[2*j],y1=ring[2*j+1],x2=ring[2*i],y2=ring[2*i+1];
          if(Math.max(x1,x2)<b[0]||Math.min(x1,x2)>b[2]||Math.max(y1,y2)<b[1]||Math.min(y1,y2)>b[3])continue;
          for(let k=0,l=n-1;k<n;l=k++)if(segmentsTouch(x1,y1,x2,y2,r[2*l],r[2*l+1],r[2*k],r[2*k+1]))return true;
        }
      }
      return false;
    }
    // A large island's contours (outer, then holes) as an edge grid: each edge in the cells its box
    // meets (CSR), with its contour. touchesGrid answers as touches does, visiting only the cells under
    // the anchor and, for the anchor's first vertex, the cells right of it in its row (pointInRing's ray).
    function edgeGrid(isl){
      const cs=[isl,...isl.holes];let n=0;for(const c of cs)n+=c.ring.length>>1;
      const [x0,y0,x1,y1]=isl.box,side=Math.max(1,Math.min(512,Math.ceil(Math.sqrt(n)/2)));
      const cw=Math.max(1,(x1-x0)/side),ch=Math.max(1,(y1-y0)/side);
      const col=x=>Math.min(side-1,Math.max(0,Math.floor((x-x0)/cw))),row=y=>Math.min(side-1,Math.max(0,Math.floor((y-y0)/ch)));
      const X=new Float64Array(4*n),C=new Int32Array(n),start=new Int32Array(side*side+1);
      let e=0;
      for(let c=0;c<cs.length;c++){
        const r=cs[c].ring,m=r.length>>1;
        for(let i=0,j=m-1;i<m;j=i++){X[4*e]=r[2*j];X[4*e+1]=r[2*j+1];X[4*e+2]=r[2*i];X[4*e+3]=r[2*i+1];C[e++]=c;}
      }
      const cells=(k,f)=>{
        const a=X[4*k],b=X[4*k+1],c=X[4*k+2],d=X[4*k+3];
        for(let y=row(Math.min(b,d)),Y=row(Math.max(b,d));y<=Y;y++)for(let x=col(Math.min(a,c)),Z=col(Math.max(a,c));x<=Z;x++)f(y*side+x);
      };
      for(let k=0;k<n;k++)cells(k,c=>{start[c+1]++;});
      for(let c=0;c<side*side;c++)start[c+1]+=start[c];
      const items=new Int32Array(start[side*side]),at=start.slice(0,side*side);
      for(let k=0;k<n;k++)cells(k,c=>{items[at[c]++]=k;});
      const m=cs.length;
      return {X,C,start,items,side,col,row,seen:new Uint32Array(n),stamp:0,mark:new Uint8Array(m),parity:new Uint8Array(m),on:new Uint8Array(m)};
    }
    // inIsland(x,y,isl) through the grid: each contour's pointInRing from the edges the ray meets.
    function inIslandGrid(x,y,G){
      const {X,C,start,items,side,mark,parity,on,seen}=G,s=++G.stamp,touched=[],r=G.row(y);
      for(let c=r*side+G.col(x),end=r*side+side;c<end;c++)for(let q=start[c];q<start[c+1];q++){
        const k=items[q];if(seen[k]===s)continue;seen[k]=s;
        const ct=C[k];if(on[ct])continue;
        const x1=X[4*k],y1=X[4*k+1],x2=X[4*k+2],y2=X[4*k+3],cr=(x2-x1)*(y-y1)-(y2-y1)*(x-x1);
        const onEdge=cr===0&&x>=Math.min(x1,x2)&&x<=Math.max(x1,x2)&&y>=Math.min(y1,y2)&&y<=Math.max(y1,y2);
        const cross=!onEdge&&(y1>y)!==(y2>y)&&(cr>0)===(y2>y1);
        if(!onEdge&&!cross)continue;
        if(!mark[ct]){mark[ct]=1;touched.push(ct);}
        if(onEdge)on[ct]=1;else parity[ct]^=1;
      }
      let inside;
      if(on[0])inside=true;
      else if(!parity[0])inside=false;
      else{inside=true;for(const ct of touched)if(ct&&!on[ct]&&parity[ct]){inside=false;break;}}
      for(const ct of touched){mark[ct]=0;parity[ct]=0;on[ct]=0;}
      return inside;
    }
    function touchesGrid(a,isl,G){
      const b=a.box,ib=isl.box;
      if(b[0]>ib[2]||b[2]<ib[0]||b[1]>ib[3]||b[3]<ib[1])return false;
      const r=a.ring,n=r.length>>1;
      if(!n)return false;
      if(inIslandGrid(r[0],r[1],G))return true;
      if(pointInRing(isl.ring[0],isl.ring[1],r)>=0)return true;
      const {X,start,items,side,seen}=G,s=++G.stamp;
      for(let y=G.row(b[1]),Y=G.row(b[3]);y<=Y;y++)for(let c=y*side+G.col(b[0]),end=y*side+G.col(b[2]);c<=end;c++)for(let q=start[c];q<start[c+1];q++){
        const k=items[q];if(seen[k]===s)continue;seen[k]=s;
        const x1=X[4*k],y1=X[4*k+1],x2=X[4*k+2],y2=X[4*k+3];
        if(Math.max(x1,x2)<b[0]||Math.min(x1,x2)>b[2]||Math.max(y1,y2)<b[1]||Math.min(y1,y2)>b[3])continue;
        for(let p=0,l=n-1;p<n;l=p++)if(segmentsTouch(x1,y1,x2,y2,r[2*l],r[2*l+1],r[2*p],r[2*p+1]))return true;
      }
      return false;
    }
    // touches(a,isl), through an edge grid once a large island has been asked twice. m: the caller's
    // state for this island ({} at first; it holds the grid while the island's tests last).
    const GRID_VERTICES=1024;
    function islandTest(a,isl,m){
      if(m.grid)return touchesGrid(a,isl,m.grid);
      if(m.asked===undefined){let n=isl.ring.length>>1;for(const h of isl.holes)n+=h.ring.length>>1;m.asked=n<GRID_VERTICES?-1:0;}
      if(m.asked>=0&&++m.asked>=2){m.grid=edgeGrid(isl);return touchesGrid(a,isl,m.grid);}
      return touches(a,isl);
    }
    // The pour predicate. Classes: 0 polygon, 1 board, 2 obstacle, 3 relief
    // annulus, 4 spoke, 5 same-net clearance (a spoke crosses it), 6.. earlier pours.
    function pourInside(K,hasBoard){
      return w=>{
        if(w[0]===0||(hasBoard&&w[1]===0)||w[2]>0)return false;
        for(let c=6;c<K;c++)if(w[c]>0)return false;
        return w[4]!==0||(w[3]===0&&w[5]===0);
      };
    }
    const PARALLEL_EDGES=262144;
    // The shapes `ids` (indices, ascending) joined wherever the padded edges of two of them share a grid
    // cell. Returns {owner, left, width}: owner[k] names the group of ids[k] (one number a group), and
    // left and width the padded extent in x. null: more cell visits than the join is worth.
    function* joinCells(shapes,ids,boxes,n){
      const pad=8;
      let left=Infinity,bottom=Infinity,right=-Infinity,top=-Infinity;
      for(let q=0;q<ids.length;q++){const o=4*ids[q];if(boxes[o]<left)left=boxes[o];if(boxes[o+1]<bottom)bottom=boxes[o+1];if(boxes[o+2]>right)right=boxes[o+2];if(boxes[o+3]>top)top=boxes[o+3];}
      left-=pad;bottom-=pad;right+=pad;top+=pad;
      const width=right-left+1,height=top-bottom+1,limit=Math.min(n*4,8<<20);
      const size=2**Math.ceil(Math.log2(Math.max(1,width/limit,height/limit,Math.sqrt(width*height/limit))));
      const cols=Math.ceil(width/size),rows=Math.ceil(height/size);
      if(!Number.isSafeInteger(cols*rows)||cols*rows>2*limit)return null;
      const cells=new Uint32Array(cols*rows),parent=Uint32Array.from(ids,(_,i)=>i+1),depth=new Uint8Array(ids.length);
      function root(i){while(parent[i-1]!==i)i=parent[i-1]=parent[parent[i-1]-1];return i;}
      function join(a,b){
        b=root(b);if(a===b)return a;
        if(depth[a-1]<depth[b-1]){const t=a;a=b;b=t;}
        parent[b-1]=a;if(depth[a-1]===depth[b-1])depth[a-1]++;return a;
      }
      let visits=0,nextSlice=32768;
      for(let i=0;i<ids.length;i++){
        const r=sRing(shapes,ids[i],0);let id=i+1;
        for(let k=0,j=r.length-2;k<r.length;j=k,k+=2){
          let ax=r[j]-left,ay=r[j+1]-bottom,bx=r[k]-left,by=r[k+1]-bottom;
          if(ax>bx){[ax,bx]=[bx,ax];[ay,by]=[by,ay];}
          const first=Math.floor((ax-pad)/size),last=Math.floor((bx+pad)/size);
          for(let col=first;col<=last;col++){
            let low=Math.min(ay,by),high=Math.max(ay,by);
            if(first!==last && ax!==bx){
              const slope=(by-ay)/(bx-ax);
              const a=ay+(Math.max(ax,col*size-pad)-ax)*slope,b=ay+(Math.min(bx,(col+1)*size+pad)-ax)*slope;
              low=Math.min(a,b);high=Math.max(a,b);
            }
            const start=Math.floor((low-pad)/size),end=Math.floor((high+pad)/size);
            visits+=end-start+1;
            if(visits>32*n)return null;
            if(visits>=nextSlice){nextSlice=visits+32768;yield;}
            for(let row=start;row<=end;row++){const j=row*cols+col;const other=cells[j];if(other){if(other!==id)id=join(id,other);}else cells[j]=id;}
          }
        }
      }
      const owner=new Uint32Array(ids.length);
      for(let i=0;i<ids.length;i++)owner[i]=root(i+1);
      return {owner,left,width};
    }
    // The winding of every class at (x, y) from the shapes `own` does not name, added to `base`: a
    // horizontal ray from the point. bins: the shapes whose box reaches each of 256 columns of x.
    // memo (bandsOf): a long ring asked again reads only the band of y.
    function exteriorAt(shapes,boxes,bins,x,y,own,base,memo=null){
      for(const i of bins){
        const o=4*i;if(own(i)||boxes[o]>x||boxes[o+1]>y||boxes[o+2]<x||boxes[o+3]<y)continue;
        const r=sRing(shapes,i,0),G=r.length>KEEPS_RING?bandsOf(memo,r):null,w=G?bandWinding(G,r,x,y):windingOf(r,x,y);
        if(w)base[sCls(shapes,i)]+=sSign(shapes,i)*w;
      }
      return base;
    }
    // windingOf over only the edges of a ring's bands (bandsOf) that cross row y.
    function bandWinding(G,r,x,y){
      const {start,items,n}=G,q=G.band(y);let w=0;
      for(let t=start[q];t<start[q+1];t++){
        const v=items[t],u=v?v-1:n-1,ax=r[2*u],ay=r[2*u+1],bx=r[2*v],by=r[2*v+1];
        if((ay<=y)===(by<=y))continue;
        const side=(bx-ax)*(y-ay)-(by-ay)*(x-ax);
        if(ay<=y&&side>0)w++;else if(by<=y&&side<0)w--;
      }
      return w;
    }
    // The winding number of ring r round (x, y), off its edges.
    function windingOf(r,x,y){
      let w=0;
      for(let k=0,j=r.length-2;k<r.length;j=k,k+=2){
        const ax=r[j],ay=r[j+1],bx=r[k],by=r[k+1];
        if((ay<=y)===(by<=y))continue;
        const side=(bx-ax)*(y-ay)-(by-ay)*(x-ax);
        if(ay<=y&&side>0)w++;else if(by<=y&&side<0)w--;
      }
      return w;
    }
    // The rings `own` does not name that wind round (x, y), ring by ring: [ring, winding]* in ring order
    // (bins: as exteriorAt's, ascending). Two places with the same list see every other ring alike.
    function ringsAt(shapes,boxes,bins,x,y,own,memo){
      const out=[];
      for(const i of bins){
        const o=4*i;if(own(i)||boxes[o]>x||boxes[o+1]>y||boxes[o+2]<x||boxes[o+3]<y)continue;
        const r=sRing(shapes,i,0),G=r.length>KEEPS_RING?bandsOf(memo,r):null,w=G?bandWinding(G,r,x,y):windingOf(r,x,y);
        if(w)out.push(i,w*sSign(shapes,i));
      }
      return out;
    }
    // Whether every ring outside group `number` winds alike round each shape of `list` (shape indices)
    // and shape `rep` (one vertex each: no such ring meets the group's shapes). cast: columnBins with
    // a memo.
    function windsAlike(shapes,boxes,cast,groupOf,number,rep,list){
      const own=i=>groupOf[i]===number,at=j=>{const r=sRing(shapes,j,0),x=r[0],y=r[1];return ringsAt(shapes,boxes,cast.bins[cast.col(x)],x,y,own,cast.memo);};
      const ref=at(rep);
      for(const j of list){
        if(j===rep)continue;
        const w=at(j);if(w.length!==ref.length)return false;
        for(let q=0;q<w.length;q++)if(w[q]!==ref[q])return false;
      }
      return true;
    }
    function columnBins(boxes,N,left,width){
      const bins=Array.from({length:256},()=>[]),col=x=>Math.min(255,Math.max(0,Math.floor((x-left)*256/width)));
      for(let i=0;i<N;i++)for(let j=col(boxes[4*i]);j<=col(boxes[4*i+2]);j++)bins[j].push(i);
      return {bins,col};
    }
    // A task's shapes in independent groups: {n (edges), boxes, ordered: [{indices, weight, base}]}
    // (heaviest first; base: the winding of the other groups, constant over the group), or null.
    function* partitionGroups(task,local=false) {
      // (task.inside: the three classes of island shaping's last overlay, shapedSolve)
      if(!globalThis.WaffleEngine?.components || task.shapes.length<2 || !Number.isInteger(task.K) || task.K<(task.inside?3:6) || task.K>4096)return null;
      const shapes=task.shapes,N=shapes.length,isS=shapes instanceof ShapeStore;
      let n=0;for(let i=0;i<N;i++)n+=sLen(shapes,i)/2;
      // A revisited tile can reuse entire boundaries locally. A cold parallel
      // solve also has to earn back packing, dispatch and the global trace.
      if(n<(local?1024:PARALLEL_EDGES) || n>8000000)return null;
      yield;
      const boxes=new Int32Array(4*N);
      let left=Infinity,bottom=Infinity,right=-Infinity,top=-Infinity;
      if(isS&&shapes.boxes){
        for(let i=0;i<N;i++){
          const nr=shapes.ringWords(i),cls=shapes.cls(i),sign=shapes.sign(i);
          if(nr<6||nr%2||cls<0||cls>=task.K||(sign!==1&&sign!==-1))return null;
          const o=4*i,x0=shapes.boxes[o],y0=shapes.boxes[o+1],x1=shapes.boxes[o+2],y1=shapes.boxes[o+3];
          boxes[o]=x0;boxes[o+1]=y0;boxes[o+2]=x1;boxes[o+3]=y1;
          if(x0<left)left=x0;if(y0<bottom)bottom=y0;if(x1>right)right=x1;if(y1>top)top=y1;
        }
      }else for(let i=0;i<N;i++){
        if(isS){
          const nr=shapes.ringWords(i),cls=shapes.cls(i),sign=shapes.sign(i);
          if(nr<6||nr%2||cls<0||cls>=task.K||(sign!==1&&sign!==-1))return null;
          const b=boxOf(shapes.ringTemp(i,0));
          boxes[4*i]=b[0];boxes[4*i+1]=b[1];boxes[4*i+2]=b[2];boxes[4*i+3]=b[3];
          if(b[0]<left)left=b[0];if(b[1]<bottom)bottom=b[1];if(b[2]>right)right=b[2];if(b[3]>top)top=b[3];
        }else{
          const {ring,cls,sign,tags}=shapes[i];
          if(!(ring instanceof Int32Array)||ring.length<6||ring.length%2||!Number.isInteger(cls)||cls<0||cls>=task.K||
            (sign!==1&&sign!==-1)||(tags!=null&&(!(tags instanceof Int32Array)||tags.length!==ring.length/2)))return null;
          const b=(local&&shapes[i].box)||boxOf(ring);
          boxes[4*i]=b[0];boxes[4*i+1]=b[1];boxes[4*i+2]=b[2];boxes[4*i+3]=b[3];
          if(b[0]<left)left=b[0];if(b[1]<bottom)bottom=b[1];if(b[2]>right)right=b[2];if(b[3]>top)top=b[3];
        }
        if((i&1023)===1023)yield;
      }
      if(Math.max(-left,-bottom,right,top)>2**24)return null;
      const allIds=new Uint32Array(N);for(let i=0;i<N;i++)allIds[i]=i;
      const joined=yield* joinCells(shapes,allIds,boxes,n);
      if(!joined)return null;
      const groups=new Map(),owners=joined.owner;
      for(let i=0;i<N;i++){
        const k=owners[i];let g=groups.get(k);
        if(!g)groups.set(k,g={owner:k,indices:[],weight:0,base:null});
        g.indices.push(i);g.weight+=sLen(shapes,i)/2;
      }
      if(groups.size<2)return null;
      // Other components have constant winding throughout this connected group of cells.
      // A horizontal ray from one original vertex gives that exterior winding for every class.
      const {bins,col}=columnBins(boxes,N,joined.left,joined.width);
      const ordered=[...groups.values()].sort((a,b)=>b.weight-a.weight);
      const base=new Int32Array(task.K),windings=new Map(),memo=new Map();
      for(const group of ordered){
        yield;
        base.fill(0);
        const first=sRing(shapes,group.indices[0],0),x=first[0],y=first[1];
        exteriorAt(shapes,boxes,bins[col(x)],x,y,i=>owners[i]===group.owner,base,memo);
        const key=base.join(",");let exterior=windings.get(key);
        if(!exterior){exterior=base.slice();windings.set(key,exterior);}
        group.base=exterior;
      }
      return {n,boxes,ordered};
    }
    // The groups in batches for `workers` workers, heaviest first to the lightest batch. With a kept
    // plan's digests (plannedGroups) each group carries its shapes' digests and its plan group, so
    // componentBatch hashes no shape again and keeps the group's content key on the plan; apart: the
    // content keys of the last plan's groups this one took apart (planAgain), where a changed group's
    // shapes came from.
    function batchesOf(task,ordered,workers,n,digests=null,apart=null){
      const shapes=task.shapes,single=workers===1;
      const binsOut=Array.from({length:Math.min(ordered.length,workers)},()=>({groups:[],shapes:single?null:[],weight:0,count:0}));
      // All components share one rounding decision. Solve a small interacting
      // component first, bounding that serial work by the square root of the
      // input. Its result also contributes copper to the final trace.
      const limitFirst=Math.sqrt(n),firstGroup=ordered.find(g=>g.indices.length>1&&g.weight<=limitFirst);
      const initial=firstGroup?{groups:[],shapes:single?null:[],weight:0,count:0}:null;
      for(const group of ordered){
        const batch=group===firstGroup?initial:binsOut.reduce((a,b)=>a.weight<=b.weight?a:b);
        const indices=digests&&group.indices instanceof Uint32Array?group.indices:Uint32Array.from(group.indices),entry={start:batch.count,indices,base:group.base};
        if(digests){entry.plan=group;}
        batch.groups.push(entry);
        batch.count+=indices.length;
        if(!single)for(let k=0;k<indices.length;k++)batch.shapes.push(sView(shapes,indices[k]));
        batch.weight+=group.weight;
      }
      if(initial)binsOut.unshift(initial);
      return binsOut.filter(b=>b.groups.length).map(b=>{
        const t={first:b===initial,groups:b.groups,shapes:single?null:b.shapes,store:single?shapes:null,planBoxes:single?task._planBoxes||null:null,planDigests:single?digests:null,K:task.K,hasBoard:task.hasBoard,inside:task.inside||0,anchors:[],minArea:0,minSize:0};
        if(apart)t.apart=apart;
        return t;
      });
    }
    // A cell joins any original rings whose boundaries could meet there after rounding.
    // Whole rings travel together. No cell side clips copper or introduces a vertex.
    function* partitionSteps(task,workers,local=false) {
      const g=yield* partitionGroups(task,local);
      return g?batchesOf(task,g.ordered,workers,g.n):null;
    }
    // ---- The groups of a pour kept between solves (a content cache's plan). A refill changes a few
    // shapes of a task of a hundred thousand, and joining every shape again cost most of a warm solve.
    // plan: {K, hasBoard, N, digests, boxes, groupOf, groups: [{indices, weight, base}]} of the last task.
    // planAgain gives the new task's groups from it, joining again only what the change can reach:
    //  - shapes are matched to the last task's by content (shapeDigests), in order;
    //  - a group that lost a shape, or that has a shape with an edge within REACH of a new shape's
    //    box, is taken apart: its shapes and the new ones are joined among themselves (joinCells);
    //  - every other group stands. Its shapes are the same, no new shape comes within REACH of them
    //    (the cell join keeps groups 16 units apart at least; REACH is 18), and the shapes of the
    //    groups taken apart were already apart from it. Its exterior winding is the one it had unless
    //    a shape that went or came has the group's first vertex in its box; then it is cast again.
    // Any valid grouping gives the same copper (the groups are solved apart and their edges put back
    // in task order), so this need not be the grouping a fresh join would give. null: join afresh.
    const REACH=18;
    function ringMeetsBox(r,x0,y0,x1,y1){
      const B=[x0,y0,x1,y1];
      for(let k=0,j=r.length-2;k<r.length;j=k,k+=2)if(winSegment(r[j],r[j+1],r[k],r[k+1],B))return true;
      return false;
    }
    // A shape that came: its box written at boxes[4j..]; false where it is no valid shape.
    function cameBox(shapes,j,K,boxes){
      if(shapes instanceof ShapeStore){
        const nr=shapes.ringWords(j),cls=shapes.cls(j),sign=shapes.sign(j);
        if(nr<6||nr%2||cls<0||cls>=K||(sign!==1&&sign!==-1))return false;
        let x0,y0,x1,y1;
        if(shapes.boxes){const o=4*j;x0=shapes.boxes[o];y0=shapes.boxes[o+1];x1=shapes.boxes[o+2];y1=shapes.boxes[o+3];}
        else{const q=boxOf(shapes.ringTemp(j,0));x0=q[0];y0=q[1];x1=q[2];y1=q[3];}
        if(Math.max(-x0,-y0,x1,y1)>2**24)return false;
        boxes[4*j]=x0;boxes[4*j+1]=y0;boxes[4*j+2]=x1;boxes[4*j+3]=y1;
        return true;
      }
      const {ring,cls,sign,tags}=shapes[j];
      if(!(ring instanceof Int32Array)||ring.length<6||ring.length%2||!Number.isInteger(cls)||cls<0||cls>=K||
        (sign!==1&&sign!==-1)||(tags!=null&&(!(tags instanceof Int32Array)||tags.length!==ring.length/2)))return false;
      const q=boxOf(ring);
      if(Math.max(-q[0],-q[1],q[2],q[3])>2**24)return false;
      boxes[4*j]=q[0];boxes[4*j+1]=q[1];boxes[4*j+2]=q[2];boxes[4*j+3]=q[3];
      return true;
    }
    const copyBox=(to,j,from,i)=>{to[4*j]=from[4*i];to[4*j+1]=from[4*i+1];to[4*j+2]=from[4*i+2];to[4*j+3]=from[4*i+3];};
    const pushBox=(list,boxes,j)=>list.push(boxes[4*j],boxes[4*j+1],boxes[4*j+2],boxes[4*j+3]);
    // Uniform CSR 2D box grid (self-contained for worker serialization, zero retained memory).
    // Finite boxes spanning >= GRID_BIG cells in either axis and non-empty infinite boxes go to `big`;
    // empty or NaN boxes (not x0<=x1 and y0<=y1) are skipped.
    // visit(qx0,qy0,qx1,qy1,fn) invokes fn(k) at most once per overlapping entry; returning true stops early.
    const GRID_BIG=48;
    function boxGrid(count,readBox){
      const tmp=[0,0,0,0];
      const finiteBox=b=>b[0]<=b[2]&&b[1]<=b[3]&&Number.isFinite(b[0])&&Number.isFinite(b[1])&&Number.isFinite(b[2])&&Number.isFinite(b[3]);
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(let k=0;k<count;k++){
        readBox(k,tmp);
        if(!finiteBox(tmp))continue;
        if(tmp[0]<x0)x0=tmp[0];if(tmp[1]<y0)y0=tmp[1];if(tmp[2]>x1)x1=tmp[2];if(tmp[3]>y1)y1=tmp[3];
      }
      const hasFinite=count>0&&Number.isFinite(x0);
      if(!hasFinite){x0=y0=0;x1=y1=1;}
      const W=Math.max(1,x1-x0),H=Math.max(1,y1-y0);
      let cs=Math.max(1,Math.sqrt(W*H/Math.max(1,count))*1.5);cs=Math.max(cs,W/1023,H/1023);
      const cols=Math.floor(W/cs)+1,rows=Math.floor(H/cs)+1,cells=cols*rows,C=cols-1,Rw=rows-1;
      const cl=(v,m)=>v<0?0:v>m?m:v;
      const start=new Int32Array(cells+1),spans=new Int32Array(4*count),big=[];
      for(let k=0;k<count;k++){
        readBox(k,tmp);
        if(!(tmp[0]<=tmp[2]&&tmp[1]<=tmp[3])){spans[4*k]=-1;continue;}
        if(!finiteBox(tmp)){big.push(k);spans[4*k]=-1;continue;}
        const c0=cl(Math.floor((tmp[0]-x0)/cs),C),c1=cl(Math.floor((tmp[2]-x0)/cs),C);
        const r0=cl(Math.floor((tmp[1]-y0)/cs),Rw),r1=cl(Math.floor((tmp[3]-y0)/cs),Rw);
        if(c1-c0>=GRID_BIG||r1-r0>=GRID_BIG){big.push(k);spans[4*k]=-1;continue;}
        spans[4*k]=c0;spans[4*k+1]=c1;spans[4*k+2]=r0;spans[4*k+3]=r1;
        for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++)start[r*cols+c+1]++;
      }
      for(let c=0;c<cells;c++)start[c+1]+=start[c];
      const items=new Int32Array(start[cells]),fill=start.slice(0,cells);
      for(let k=0;k<count;k++){
        if(spans[4*k]<0)continue;
        for(let r=spans[4*k+2];r<=spans[4*k+3];r++)for(let c=spans[4*k];c<=spans[4*k+1];c++)items[fill[r*cols+c]++]=k;
      }
      const stamp=new Int32Array(count);let tick=0;
      const visit=(qx0,qy0,qx1,qy1,fn)=>{
        if(!(qx0<=qx1&&qy0<=qy1))return;
        if(++tick===0x7fffffff){stamp.fill(0);tick=1;}
        const t=tick;
        if(hasFinite&&!(qx1<x0||qx0>x1||qy1<y0||qy0>y1)){
          const c0=cl(Math.floor((qx0-x0)/cs),C),c1=cl(Math.floor((qx1-x0)/cs),C),r0=cl(Math.floor((qy0-y0)/cs),Rw),r1=cl(Math.floor((qy1-y0)/cs),Rw);
          for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++){
            const id=r*cols+c;
            for(let q=start[id],end=start[id+1];q<end;q++){const k=items[q];if(stamp[k]!==t){stamp[k]=t;if(fn(k)===true)return;}}
          }
        }
        for(let q=0;q<big.length;q++){const k=big[q];if(stamp[k]!==t){stamp[k]=t;if(fn(k)===true)return;}}
      };
      return {visit};
    }
    // Whether a box of `list` (four numbers each) holds (x, y), indexed when `list` is large.
    const boxesHold=(list,x,y)=>{for(let q=0;q<list.length;q+=4)if(list[q]<=x&&list[q+2]>=x&&list[q+1]<=y&&list[q+3]>=y)return true;return false;};
    function boxChecker(list){
      const n=list.length>>2;if(!n)return ()=>false;
      let mx0=Infinity,my0=Infinity,mx1=-Infinity,my1=-Infinity;
      for(let q=0;q<list.length;q+=4){if(list[q]<mx0)mx0=list[q];if(list[q+1]<my0)my0=list[q+1];if(list[q+2]>mx1)mx1=list[q+2];if(list[q+3]>my1)my1=list[q+3];}
      if(n<16)return (x,y)=>x>=mx0&&x<=mx1&&y>=my0&&y<=my1&&boxesHold(list,x,y);
      const g=boxGrid(n,(k,o)=>{o[0]=list[4*k];o[1]=list[4*k+1];o[2]=list[4*k+2];o[3]=list[4*k+3];});
      return (x,y)=>{
        if(x<mx0||x>mx1||y<my0||y>my1)return false;
        let hit=false;
        g.visit(x,y,x,y,k=>{if(list[4*k]<=x&&list[4*k+2]>=x&&list[4*k+1]<=y&&list[4*k+3]>=y){hit=true;return true;}});
        return hit;
      };
    }
    // The column bins of a plan's shapes, for exteriorAt and windsAlike.
    function castOf(boxes,N){
      let left=Infinity,right=-Infinity;
      for(let j=0;j<N;j++){if(boxes[4*j]<left)left=boxes[4*j];if(boxes[4*j+2]>right)right=boxes[4*j+2];}
      const cast=columnBins(boxes,N,left,right-left+1);cast.memo=new Map();
      return cast;
    }
    const groupExterior=(shapes,boxes,cast,groupOf,K,number,x,y)=>exteriorAt(shapes,boxes,cast.bins[cast.col(x)],x,y,i=>groupOf[i]===number,new Int32Array(K),cast.memo);
    // The old groups that stood (not apart, not skip[g]>=0), renumbered into `ordered` with groupOf.
    function keepStanding(old,to,apart,skip,groupOf,ordered){
      for(let g=0;g<old.groups.length;g++){
        if(apart[g]||(skip&&skip[g]>=0))continue;
        const o=old.groups[g],indices=new Uint32Array(o.indices.length);
        let rising=true;
        for(let k=0;k<indices.length;k++){indices[k]=to[o.indices[k]];if(k&&indices[k]<indices[k-1])rising=false;}
        if(!rising)indices.sort();
        for(let k=0;k<indices.length;k++)groupOf[indices[k]]=ordered.length;
        ordered.push({indices,weight:o.weight,base:o.base,stood:true,key:rising?o.key:undefined});
      }
    }
    // The content keys of the old groups `pick` names (null: one has none).
    function keysOf(old,pick){const out=[];for(let g=0;g<old.groups.length;g++)if(pick(g)){const k=old.groups[g].key;if(k===undefined)return null;out.push(k);}return out;}
    // changed (plannedGroups): the places of the shapes that may differ from the plan's task, which this
    // task is but for them; every other shape is the one the plan has in its place.
    // loose: groups may be kept loose (planLoose), where a changed group is solved in windows (a cache
    // with witnesses: stage 1); elsewhere it is solved whole, and a group that only grows costs more.
    function planAgain(task,old,digests,changed=null,loose=false,longOf=null){
      const shapes=task.shapes,N=shapes.length,M=old.N,od=old.digests,K=task.K;
      if(old.K!==K||old.hasBoard!==task.hasBoard||N<2)return null;
      const eq=(j,i)=>digests[2*j]===od[2*i]&&digests[2*j+1]===od[2*i+1];
      if(changed&&N===M)return planFollowing(task,old,digests,changed,eq,loose,longOf);
      return planMatched(task,old,digests,eq,loose,longOf);
    }
    function planFollowing(task,old,digests,changed,eq,loose,longOf){
      const N=task.shapes.length,from=new Int32Array(N),to=new Int32Array(N);
      for(let j=0;j<N;j++){from[j]=j;to[j]=j;}
      let unmatched=0;
      for(let q=0;q<changed.length;q++){const j=changed[q];if(from[j]>=0&&!eq(j,j)){from[j]=-1;to[j]=-1;unmatched++;}}
      return planFrom(task,old,digests,from,to,unmatched,0,0,loose,longOf);
    }
    function planMatched(task,old,digests,eq,loose,longOf){
      const shapes=task.shapes,N=shapes.length,M=old.N,od=old.digests;
      let a=0;while(a<N&&a<M&&eq(a,a))a++;
      let b=0;while(b<N-a&&b<M-a&&eq(N-1-b,M-1-b))b++;
      // from[j]: the last task's shape that is shape j now; to[i]: where the last task's shape i is now.
      // Between the common ends the shapes are matched by digest, each to the first of its kind not
      // yet taken (a ring that changed early and another late leave everything between in place).
      const from=new Int32Array(N).fill(-1),to=new Int32Array(M).fill(-1);
      for(let i=0;i<a;i++){from[i]=i;to[i]=i;}
      for(let k=0;k<b;k++){from[N-1-k]=M-1-k;to[M-1-k]=N-1-k;}
      let unmatched=Math.max(N,M)-a-b;
      if(N-a-b&&M-a-b){
        // first: the first old shape of each digest; next: the following one of the same digest.
        const first=new Map(),next=new Int32Array(M-a-b).fill(-1),last=new Map();
        for(let i=a;i<M-b;i++){const key=od[2*i],l=last.get(key);if(l===undefined)first.set(key,i);else next[l-a]=i;last.set(key,i);}
        let got=0;
        for(let j=a;j<N-b;j++){
          const key=digests[2*j];let i=first.get(key);
          while(i!==undefined&&i>=0&&(to[i]>=0||od[2*i+1]!==digests[2*j+1]))i=next[i-a];
          if(i===undefined||i<0)continue;
          from[j]=i;to[i]=j;got++;
          // The shapes before i of this digest are taken or of another second word: start after them next time.
          if(first.get(key)===i)first.set(key,next[i-a]);
        }
        unmatched-=got;
      }
      return planFrom(task,old,digests,from,to,unmatched,a,b,loose,longOf);
    }
    // The groups from the shapes matched to the plan's (from, to: -1 for a shape that came or went).
    function planFrom(task,old,digests,from,to,unmatched,a,b,loose=false,longOf=null){
      const shapes=task.shapes,N=shapes.length,M=old.N,K=task.K;
      // A long ring changed in one stretch is the ring it was (planEdited).
      const edits=longOf&&!loose?ringEdits(shapes,old,from,to,a,b,longOf):null;
      if(edits)unmatched-=edits.length;
      if(unmatched>Math.max(64,N>>3))return null;
      if(edits)return planEdited(task,old,digests,from,to,a,b,edits);
      if(loose){const g=planLoose(task,old,digests,from,to,unmatched);if(g)return g;}
      const G=old.groups.length,apart=new Uint8Array(G),ob=old.boxes,boxes=new Int32Array(4*N),came=[],moved=[];
      for(let i=a;i<M-b;i++)if(to[i]<0){apart[old.groupOf[i]]=1;moved.push(ob[4*i],ob[4*i+1],ob[4*i+2],ob[4*i+3]);}
      for(let j=0;j<N;j++){
        const i=from[j];
        if(i>=0){copyBox(boxes,j,ob,i);continue;}
        if(!cameBox(shapes,j,K,boxes))return null;
        came.push(j);pushBox(moved,boxes,j);
      }
      const obGrid=came.length>=8&&M>=32?boxGrid(M,(i,o)=>{if(to[i]<0){o[0]=1;o[2]=-1;return;}o[0]=ob[4*i];o[1]=ob[4*i+1];o[2]=ob[4*i+2];o[3]=ob[4*i+3];}):null;
      for(const j of came){
        const x0=boxes[4*j]-REACH,y0=boxes[4*j+1]-REACH,x1=boxes[4*j+2]+REACH,y1=boxes[4*j+3]+REACH;
        const check=i=>{
          if(to[i]<0||apart[old.groupOf[i]]||ob[4*i]>x1||ob[4*i+2]<x0||ob[4*i+1]>y1||ob[4*i+3]<y0)return;
          if(ringMeetsBox(sRing(shapes,to[i],0),x0,y0,x1,y1))apart[old.groupOf[i]]=1;
        };
        if(obGrid)obGrid.visit(x0,y0,x1,y1,check);
        else for(let i=0;i<M;i++)check(i);
      }
      const again=[];let n=0,edges=0;
      for(let j=0;j<N;j++){const i=from[j],w=sLen(shapes,j)/2;n+=w;if(i<0||apart[old.groupOf[i]]){again.push(j);edges+=w;}}
      if(again.length>N>>1)return null;
      // Each shape's group now, numbered as `ordered` is filled.
      const groupOf=new Int32Array(N).fill(-1),ordered=[];
      keepStanding(old,to,apart,null,groupOf,ordered);
      if(again.length){
        const steps=joinCells(shapes,again,boxes,edges);let r=steps.next();while(!r.done)r=steps.next();
        if(!r.value)return null;
        const byOwner=new Map(),owner=r.value.owner;
        for(let k=0;k<again.length;k++){
          let g=byOwner.get(owner[k]);
          if(!g){byOwner.set(owner[k],g={indices:[],weight:0,base:null,stood:false,number:ordered.length});ordered.push(g);}
          g.indices.push(again[k]);g.weight+=sLen(shapes,again[k])/2;groupOf[again[k]]=g.number;
        }
      }
      if(ordered.length<2)return null;
      // Exterior windings: cast for the new groups, and for a group that stood whose first vertex a
      // shape that went or came may wind around.
      let cast=null;const movedHolds=boxChecker(moved);
      for(let g=0;g<ordered.length;g++){
        const group=ordered[g],first=sRing(shapes,group.indices[0],0),x=first[0],y=first[1];
        if(!group.stood||movedHolds(x,y)){group.base=groupExterior(shapes,boxes,cast||=castOf(boxes,N),groupOf,K,g,x,y);group.key=undefined;}
        // A group joined again may be joined over a wide cell with a ring between its shapes that was
        // not joined with them (one that stood): every other ring must wind alike round all of them.
        if(!group.stood&&group.indices.length>1&&!windsAlike(shapes,boxes,cast,groupOf,g,group.indices[0],group.indices))return null;
      }
      const apartKeys=keysOf(old,g=>apart[g]);
      // batchesOf takes the heaviest first; the plan keeps this order, with each shape's group.
      const state=planOf(task,digests,boxes,ordered,groupOf);
      return {n,boxes,ordered:ordered.slice().sort((p,q)=>q.weight-p.weight),state,apart:apartKeys};
    }
    // ---- Long rings an edit changed in one stretch (stage 2's copper: an island's ring changes only
    // near the edit). A long ring that came is paired with one that went whose copy the plan's group
    // kept (longOf: its cache entry's long rings) when ringEdit finds them the same but for a stretch;
    // the pair is then matched (from, to). Returns [{j, i, box (the stretch's, in both rings)}] or null.
    function ringEditLong(o,ring,tags){
      if(!o.buf)return ringEdit(o.ring,o.tags,ring,tags);
      const w=wordsFromBuf(o.buf,0,o.n,o.tagged,o.tagged,1);
      return ringEdit(w.subarray(0,o.n),o.tagged?w.subarray(o.n,o.n+(o.n>>1)):null,ring,tags);
    }
    function ringEdits(shapes,old,from,to,a,b,longOf){
      const went=[];let out=null;
      for(let i=a;i<old.N-b;i++)if(to[i]<0)went.push(i);
      if(!went.length)return null;
      for(let j=a;j<shapes.length-b;j++){
        if(from[j]>=0||sLen(shapes,j)<2*EDIT_LONG)continue;
        const cls=sCls(shapes,j),sign=sSign(shapes,j),ring=sRing(shapes,j,0),tags=sTags(shapes,j);
        for(let q=0;q<went.length;q++){
          const i=went[q];if(i<0)continue;
          const o=longOf(i);if(!o||o.cls!==cls||o.sign!==sign)continue;
          const box=ringEditLong(o,ring,tags);if(!box)continue;
          from[j]=i;to[i]=j;went[q]=-1;(out||=[]).push({j,i,box});break;
        }
      }
      return out;
    }
    // The groups when long rings changed in a stretch each (ringEdits). planFrom would take apart every
    // group within REACH of such a ring's box, which is most of the pour; here the ring's group is kept
    // (with the ring as it is now, less any shape that went) and only the change is joined again:
    //  - a group with a ring within REACH of a stretch, or of a shape that came, is taken apart (unless
    //    kept); its shapes and those that came are joined among themselves (joinCells);
    //  - a set of them with a shape within REACH of a stretch, or a shape that came within REACH of a
    //    kept group's ring, joins that kept group; the others are groups of their own;
    //  - every other group stands, as in planFrom.
    // A stretch winds only inside its box, and nothing that stands comes within REACH of one, so the
    // winding of the others is constant over a standing group as before, and over a kept group (its
    // rings are those it had, which no change came near, and the sets that joined it). The exterior
    // winding is cast again for a kept group and a new one, and each shape of a set is checked ring by
    // ring against its group's first (windsAlike: a set may be joined over a wide cell): any ring that
    // winds otherwise sends the plan to be joined afresh, as do two kept groups the change brings
    // together. null: join afresh.
    function planEdited(task,old,digests,from,to,a,b,edits){
      const shapes=task.shapes,N=shapes.length,M=old.N,K=task.K,G=old.groups.length,ob=old.boxes;
      // kept[g]: the number of an old group with an edited ring (-1: none); stretches[k]: its boxes.
      const kept=new Int32Array(G).fill(-1),keptGroups=[],stretches=[];
      for(const e of edits){const g=old.groupOf[e.i];if(kept[g]<0){kept[g]=keptGroups.length;keptGroups.push(g);stretches.push([]);}stretches[kept[g]].push(e.box);}
      const edited=new Uint8Array(N);for(const e of edits)edited[e.j]=1;
      const apart=new Uint8Array(G),boxes=new Int32Array(4*N),came=[],moved=[];
      for(let i=a;i<M-b;i++)if(to[i]<0){const g=old.groupOf[i];if(kept[g]<0)apart[g]=1;moved.push(ob[4*i],ob[4*i+1],ob[4*i+2],ob[4*i+3]);}
      for(let j=0;j<N;j++){
        const i=from[j];
        if(i>=0&&!edited[j]){copyBox(boxes,j,ob,i);continue;}
        if(!cameBox(shapes,j,K,boxes))return null;
        if(i<0){came.push(j);pushBox(moved,boxes,j);}
      }
      for(const e of edits)moved.push(e.box[0],e.box[1],e.box[2],e.box[3]);
      // into[j]: the kept group a shape joins (-1: none).
      const into=new Int32Array(N).fill(-1);
      const tGrid=came.length+edits.length>=8&&M>=32?boxGrid(M,(i,o)=>{const t=to[i];if(t<0){o[0]=1;o[2]=-1;return;}o[0]=boxes[4*t];o[1]=boxes[4*t+1];o[2]=boxes[4*t+2];o[3]=boxes[4*t+3];}):null;
      const reachFrom=(x0,y0,x1,y1,k,j)=>{
        let ok=true;
        const check=i=>{
          const t=to[i];if(t<0||boxes[4*t]>x1||boxes[4*t+2]<x0||boxes[4*t+1]>y1||boxes[4*t+3]<y0)return;
          const g=old.groupOf[i],h=kept[g];
          if(h>=0){
            // a shape that came within REACH of a kept group's ring joins it (a stretch: its own group)
            if(h===k||(k<0&&into[j]===h)||!ringMeetsBox(sRing(shapes,t,0),x0,y0,x1,y1))return;
            if(k>=0||into[j]>=0){ok=false;return true;}
            into[j]=h;return;
          }
          if((apart[g]&&k<0)||!ringMeetsBox(sRing(shapes,t,0),x0,y0,x1,y1))return;
          apart[g]=1;
          if(k>=0){if(into[t]>=0&&into[t]!==k){ok=false;return true;}into[t]=k;}
        };
        if(tGrid)tGrid.visit(x0,y0,x1,y1,check);
        else for(let i=0;i<M;i++)if(check(i)===true)break;
        return ok;
      };
      for(const j of came)if(!reachFrom(boxes[4*j]-REACH,boxes[4*j+1]-REACH,boxes[4*j+2]+REACH,boxes[4*j+3]+REACH,-1,j))return null;
      for(let k=0;k<keptGroups.length;k++)for(const B of stretches[k])if(!reachFrom(B[0]-REACH,B[1]-REACH,B[2]+REACH,B[3]+REACH,k,-1))return null;
      const again=[];let n=0,edges=0;
      for(let j=0;j<N;j++){
        const i=from[j],w=sLen(shapes,j)/2;n+=w;
        if(i<0||(kept[old.groupOf[i]]<0&&apart[old.groupOf[i]])){again.push(j);edges+=w;}
      }
      if(again.length>N>>1)return null;
      const groupOf=new Int32Array(N).fill(-1),ordered=[];
      keepStanding(old,to,apart,kept,groupOf,ordered);
      // Kept groups, then the sets of the shapes joined again; joined: the shapes whose winding is read.
      const lists=[],joined=[];
      for(const g of keptGroups){const list=[];for(const i of old.groups[g].indices)if(to[i]>=0)list.push(to[i]);lists.push(list);joined.push([]);}
      if(again.length){
        const steps=joinCells(shapes,again,boxes,edges);let r=steps.next();while(!r.done)r=steps.next();
        if(!r.value)return null;
        const sets=new Map(),owner=r.value.owner;
        for(let q=0;q<again.length;q++){
          const j=again[q];let s=sets.get(owner[q]);if(!s)sets.set(owner[q],s={list:[],to:-1});
          s.list.push(j);
          if(into[j]>=0){if(s.to>=0&&s.to!==into[j])return null;s.to=into[j];}
        }
        for(const s of sets.values()){
          if(s.to>=0){for(const j of s.list){lists[s.to].push(j);joined[s.to].push(j);}}
          else{lists.push(s.list);joined.push(s.list);}
        }
      }
      const first=ordered.length;
      for(let q=0;q<lists.length;q++){
        const list=lists[q];if(!list.length)continue;
        const indices=Uint32Array.from(list).sort();let weight=0;
        for(let k=0;k<indices.length;k++){weight+=sLen(shapes,indices[k])/2;groupOf[indices[k]]=ordered.length;}
        ordered.push({indices,weight,base:null,stood:false,key:undefined,read:joined[q]});
      }
      if(ordered.length<2)return null;
      const cast=castOf(boxes,N),movedHolds=boxChecker(moved);
      for(let g=0;g<ordered.length;g++){
        const group=ordered[g],r0=sRing(shapes,group.indices[0],0),x=r0[0],y=r0[1];
        if(g<first){
          if(movedHolds(x,y)){group.base=groupExterior(shapes,boxes,cast,groupOf,K,g,x,y);group.key=undefined;}
          continue;
        }
        group.base=groupExterior(shapes,boxes,cast,groupOf,K,g,x,y);
        if(group.read.length&&!windsAlike(shapes,boxes,cast,groupOf,g,group.indices[0],group.read))return null;
        delete group.read;
      }
      const apartKeys=keysOf(old,g=>apart[g]||kept[g]>=0);
      const state=planOf(task,digests,boxes,ordered,groupOf);
      return {n,boxes,ordered:ordered.slice().sort((p,q)=>q.weight-p.weight),state,apart:apartKeys,edited:edits.length};
    }
    // groupBoxes (planLoose): each group's box, four numbers a group in `ordered`'s order; without it
    // each is the box of the group's shapes.
    function planOf(task,digests,boxes,ordered,groupOf,groupBoxes=null){
      const N=task.shapes.length,G=ordered.length;
      if(!groupOf){groupOf=new Int32Array(N);ordered.forEach((g,k)=>{for(const i of g.indices)groupOf[i]=k;});}
      let gb=groupBoxes;
      if(!gb){
        gb=new Int32Array(4*G);
        for(let k=0;k<G;k++){let x0=2**31-1,y0=x0,x1=-x0,y1=-x0;for(const i of ordered[k].indices){if(boxes[4*i]<x0)x0=boxes[4*i];if(boxes[4*i+1]<y0)y0=boxes[4*i+1];if(boxes[4*i+2]>x1)x1=boxes[4*i+2];if(boxes[4*i+3]>y1)y1=boxes[4*i+3];}gb[4*k]=x0;gb[4*k+1]=y0;gb[4*k+2]=x1;gb[4*k+3]=y1;}
      }
      // Pack every group's indices into one shared buffer and intern identical exterior winding vectors.
      const idxPool=new Uint32Array(N),bases=new Map(),K=task.K;let off=0;
      for(const g of ordered){
        const ind=g.indices,len=ind.length;
        for(let k=0;k<len;k++)idxPool[off+k]=ind[k];
        g.indices=idxPool.subarray(off,off+len);off+=len;
        const gb0=g.base;
        if(gb0){
          let h=0;for(let k=0;k<K;k++)h=(Math.imul(h,31)+gb0[k])|0;
          const bucket=bases.get(h);
          if(!bucket)bases.set(h,gb0);
          else if(Array.isArray(bucket)){
            let hit=null;
            for(let q=0;q<bucket.length;q++){const b=bucket[q];let eq=true;for(let k=0;k<K;k++)if(b[k]!==gb0[k]){eq=false;break;}if(eq){hit=b;break;}}
            if(hit)g.base=hit;else bucket.push(gb0);
          }else{
            let eq=true;for(let k=0;k<K;k++)if(bucket[k]!==gb0[k]){eq=false;break;}
            if(eq)g.base=bucket;else bases.set(h,[bucket,gb0]);
          }
        }
      }
      return {K:task.K,hasBoard:task.hasBoard,N,digests,boxes,groupOf,groups:ordered,groupBoxes:gb};
    }
    // ---- A plan that keeps every group a change leaves (planLoose). A group need not be one connected
    // set of cells: any grouping in which no two groups meet gives the same copper. So a group that lost
    // shapes is kept (loose: it may now be in pieces) rather than joined again from its shapes, and the
    // shapes that came join each other (joinCells, among themselves) and every group they reach. One
    // thing a loose group needs: the winding of every other group is constant over it, as it is over
    // a connected group (another group's ring between two of its pieces would have met the shapes that
    // joined them). A shape that comes between the pieces without reaching them would break that, so a
    // shape that came into a loose group's box without joining it sends the plan to planFrom's join.
    // A group's box (the plan's groupBoxes) never shrinks: it covers every shape the group had.
    function planLoose(task,old,digests,from,to,unmatched){
      const shapes=task.shapes,N=shapes.length,M=old.N,K=task.K,G=old.groups.length,OB=old.groupBoxes;
      if(N<2||G<2||!OB)return null;
      const ob=old.boxes,boxes=new Int32Array(4*N),came=[],moved=[],lost=new Uint8Array(G);
      for(let i=0;i<M;i++)if(to[i]<0){lost[old.groupOf[i]]=1;moved.push(ob[4*i],ob[4*i+1],ob[4*i+2],ob[4*i+3]);}
      let comeEdges=0;
      for(let j=0;j<N;j++){
        const i=from[j];
        if(i>=0){copyBox(boxes,j,ob,i);continue;}
        if(!cameBox(shapes,j,K,boxes))return null;
        came.push(j);pushBox(moved,boxes,j);comeEdges+=sLen(shapes,j)/2;
      }
      const C=came.length;
      // Nodes: the old groups, then the shapes that came.
      const U=unionFind(G+C);
      if(C>1){
        const steps=joinCells(shapes,came,boxes,comeEdges);let r=steps.next();while(!r.done)r=steps.next();
        if(!r.value)return null;
        const first=new Map(),owner=r.value.owner;
        for(let k=0;k<C;k++){const f=first.get(owner[k]);if(f===undefined)first.set(owner[k],k);else U.join(G+f,G+k);}
      }
      const obGrid=C>=4&&M>=32?boxGrid(M,(i,o)=>{if(to[i]<0){o[0]=1;o[2]=-1;return;}o[0]=ob[4*i];o[1]=ob[4*i+1];o[2]=ob[4*i+2];o[3]=ob[4*i+3];}):null;
      for(let k=0;k<C;k++){
        const j=came[k],x0=boxes[4*j]-REACH,y0=boxes[4*j+1]-REACH,x1=boxes[4*j+2]+REACH,y1=boxes[4*j+3]+REACH;
        const check=i=>{
          if(to[i]<0||ob[4*i]>x1||ob[4*i+2]<x0||ob[4*i+1]>y1||ob[4*i+3]<y0)return;
          const g=old.groupOf[i];if(U.find(g)===U.find(G+k))return;
          // Each ring meets the other's box grown by REACH (two edges within REACH of each other do;
          // a ring that only goes around another does not).
          if(ringMeetsBox(sRing(shapes,to[i],0),x0,y0,x1,y1)&&ringMeetsBox(sRing(shapes,j,1),ob[4*i]-REACH,ob[4*i+1]-REACH,ob[4*i+2]+REACH,ob[4*i+3]+REACH))U.join(g,G+k);
        };
        if(obGrid)obGrid.visit(x0,y0,x1,y1,check);
        else for(let i=0;i<M;i++)check(i);
      }
      // A shape that came into a loose group's box without joining it: join afresh (planFrom).
      const looseList=[];for(let g=0;g<G;g++)if(old.groups[g].loose||lost[g])looseList.push(g);
      if(looseList.length){
        const lGrid=C>=8&&looseList.length>=32?boxGrid(looseList.length,(q,o)=>{const g=looseList[q];o[0]=OB[4*g];o[1]=OB[4*g+1];o[2]=OB[4*g+2];o[3]=OB[4*g+3];}):null;
        for(let k=0;k<C;k++){
          const j=came[k],x0=boxes[4*j]-REACH,y0=boxes[4*j+1]-REACH,x1=boxes[4*j+2]+REACH,y1=boxes[4*j+3]+REACH;
          let bad=false;
          const check=q=>{
            const g=looseList[q];
            if(OB[4*g]>x1||OB[4*g+2]<x0||OB[4*g+1]>y1||OB[4*g+3]<y0)return;
            if(U.find(g)!==U.find(G+k)){bad=true;return true;}
          };
          if(lGrid)lGrid.visit(x0,y0,x1,y1,check);
          else for(let q=0;q<looseList.length;q++)if(check(q)===true)break;
          if(bad)return null;
        }
      }
      // A shape that came round shapes of a group it did not join (a ring round them, clear of them)
      // must wind alike round every shape of that group: the group alone, wholly in its box, each shape
      // with the same winding (checked once the sets are known). Else join afresh.
      let around=null;
      for(let k=0;k<C;k++){
        const j=came[k],c=sRing(shapes,j,0),x0=boxes[4*j],y0=boxes[4*j+1],x1=boxes[4*j+2],y1=boxes[4*j+3];
        let bad=false,seenG=null;
        const check=i=>{
          if(to[i]<0||ob[4*i]>x1||ob[4*i+2]<x0||ob[4*i+1]>y1||ob[4*i+3]<y0)return;
          const g=old.groupOf[i];if(U.find(g)===U.find(G+k))return;
          const r=sRing(shapes,to[i],1),w=windingOf(c,r[0],r[1]);if(!w)return;
          if(OB[4*g]<x0||OB[4*g+2]>x1||OB[4*g+1]<y0||OB[4*g+3]>y1){bad=true;return true;}
          const prev=seenG?.get(g);
          if(prev!==undefined){if(prev!==w){bad=true;return true;}return;}
          (seenG||=new Map()).set(g,w);
          (around||=[]).push(g,j,w);
        };
        if(obGrid)obGrid.visit(x0,y0,x1,y1,check);
        else for(let i=0;i<M;i++)if(check(i)===true)break;
        if(bad)return null;
      }
      // The groups now: each set of old groups and shapes that came, joined.
      const sets=new Map();
      for(let g=0;g<G;g++){const r=U.find(g);let e=sets.get(r);if(!e)sets.set(r,e={groups:[],came:[]});e.groups.push(g);}
      for(let k=0;k<C;k++){const r=U.find(G+k);let e=sets.get(r);if(!e)sets.set(r,e={groups:[],came:[]});e.came.push(came[k]);}
      const same=M===N&&to.every((t,i)=>t===i||t<0);
      const mapped=o=>{
        const out=[];for(let k=0;k<o.indices.length;k++){const t=to[o.indices[k]];if(t>=0)out.push(t);}
        return out;
      };
      if(around)for(let q=0;q<around.length;q+=3){
        const g=around[q],c=sRing(shapes,around[q+1],0),set=sets.get(U.find(g));
        if(set.groups.length>1||set.came.length)return null;
        for(const t of mapped(old.groups[g])){const r=sRing(shapes,t,1);if(windingOf(c,r[0],r[1])!==around[q+2])return null;}
      }
      const groupOf=new Int32Array(N).fill(-1),ordered=[],changed=[],gb=[];let n=0;
      for(const {groups,came:mine} of sets.values()){
        if(groups.length===1&&!mine.length){
          const g=groups[0],o=old.groups[g];
          if(!lost[g]){
            const indices=same?o.indices:Uint32Array.from(mapped(o));
            if(!same)indices.sort();
            ordered.push({indices,weight:o.weight,base:o.base,stood:true,key:same?o.key:undefined,loose:!!o.loose});gb.push(OB[4*g],OB[4*g+1],OB[4*g+2],OB[4*g+3]);
          }else{
            const list=mapped(o);if(!list.length)continue;
            const indices=Uint32Array.from(list).sort();let weight=0;for(const i of indices)weight+=sLen(shapes,i)/2;
            ordered.push({indices,weight,base:o.base,stood:true,key:undefined,loose:true});gb.push(OB[4*g],OB[4*g+1],OB[4*g+2],OB[4*g+3]);changed.push(g);
          }
        }else{
          // read: the shapes that came and one shape of each old group, for windsAlike.
          const list=[...mine],read=[...mine];let loose=false;const b=[Infinity,Infinity,-Infinity,-Infinity];
          for(const g of groups){const o=old.groups[g],m=mapped(o);if(m.length)read.push(m[0]);for(const t of m)list.push(t);loose||=!!o.loose||!!lost[g];b[0]=Math.min(b[0],OB[4*g]);b[1]=Math.min(b[1],OB[4*g+1]);b[2]=Math.max(b[2],OB[4*g+2]);b[3]=Math.max(b[3],OB[4*g+3]);changed.push(g);}
          for(const j of mine){b[0]=Math.min(b[0],boxes[4*j]);b[1]=Math.min(b[1],boxes[4*j+1]);b[2]=Math.max(b[2],boxes[4*j+2]);b[3]=Math.max(b[3],boxes[4*j+3]);}
          if(!list.length)continue;
          const indices=Uint32Array.from(list).sort();let weight=0;for(const i of indices)weight+=sLen(shapes,i)/2;
          ordered.push({indices,weight,base:null,stood:false,key:undefined,loose,read});gb.push(b[0],b[1],b[2],b[3]);
        }
      }
      for(let g=0;g<ordered.length;g++){const o=ordered[g];n+=o.weight;for(let k=0;k<o.indices.length;k++)groupOf[o.indices[k]]=g;}
      if(ordered.length<2)return null;
      // Exterior windings: cast for a new group, and for one whose first vertex a shape that went or
      // came may wind around (the winding of the others is constant over a group, so one point serves).
      let cast=null;const movedHolds=boxChecker(moved);
      for(let g=0;g<ordered.length;g++){
        const group=ordered[g],first=sRing(shapes,group.indices[0],0),x=first[0],y=first[1];
        if(!group.stood||movedHolds(x,y)){group.base=groupExterior(shapes,boxes,cast||=castOf(boxes,N),groupOf,K,g,x,y);group.key=undefined;}
        // (joined over cells as wide as the shapes that came, with a ring between them that stood)
        if(group.read){if(group.read.length>1&&!windsAlike(shapes,boxes,cast,groupOf,g,group.indices[0],group.read))return null;delete group.read;}
      }
      let apartKeys=[];
      for(const g of changed){const k=old.groups[g].key;if(k===undefined){apartKeys=null;break;}apartKeys.push(k);}
      const state=planOf(task,digests,boxes,ordered,groupOf,Int32Array.from(gb));
      return {n,boxes,ordered:ordered.slice().sort((p,q)=>q.weight-p.weight),state,apart:apartKeys,loose:true};
    }
    // A content cache's groups for this task: from the plan it kept, else joined afresh. The new plan
    // goes to cache.next.
    // task.token names this task; task.base the one it follows, with task.changed the places of the
    // shapes that may differ from it. Where the kept plan is of that task, only those are hashed.
    function plannedGroups(task,cache){
      const old=cache.previous.plan,N=task.shapes.length;
      const changed=old&&task.changed&&task.base!=null&&old.token===task.base&&old.N===N?task.changed:null;
      const spliceOps=!changed&&old&&task.spliceOps&&task.base!=null&&old.token===task.base?task.spliceOps:null;
      let digests;
      if(changed){
        digests=old.digests.slice();
        for(let q=0;q<changed.length;q++){const j=changed[q];shapeDigestAt(task.shapes,j,digests,2*j);}
        if(cache.stats)cache.stats.planFollowed=(cache.stats.planFollowed||0)+1;
      }else if(spliceOps){
        digests=new Float64Array(2*N);
        const od=old.digests;let outAt=0;
        for(let q=0;q<spliceOps.length;q+=2){
          const src=spliceOps[q],cnt=spliceOps[q+1];
          if(src>=0)digests.set(od.subarray(2*src,2*(src+cnt)),2*outAt);
          else for(let k=0;k<cnt;k++)shapeDigestAt(task.shapes,outAt+k,digests,2*(outAt+k));
          outAt+=cnt;
        }
        if(cache.stats)cache.stats.planFollowed=(cache.stats.planFollowed||0)+1;
      }else digests=shapeDigests(task.shapes);
      let g=null;
      // A long ring of the last task, as its group's cache entry keeps it (longRings), or null.
      const longOf=i=>{
        const grp=old.groups[old.groupOf[i]],L=grp.key===undefined?null:cache.previous.get(grp.key)?.long;if(!L)return null;
        const x=grp.indices;let lo=0,hi=x.length-1;
        while(lo<=hi){const m=(lo+hi)>>1;if(x[m]<i)lo=m+1;else if(x[m]>i)hi=m-1;else return L.get(m)||null;}
        return null;
      };
      if(old){try{g=planAgain(task,old,digests,changed,cache.witness!==false,longOf);}catch{g=null;}}
      if(cache.stats)cache.stats[g?"planKept":"planJoined"]=(cache.stats[g?"planKept":"planJoined"]||0)+1;
      if(g?.loose&&cache.stats)cache.stats.planLoose=(cache.stats.planLoose||0)+1;
      if(g?.edited&&cache.stats)cache.stats.planEdited=(cache.stats.planEdited||0)+g.edited;
      if(!g){
        const steps=partitionGroups(task,true);let r=steps.next();while(!r.done)r=steps.next();
        g=r.value;if(!g)return null;
        g.state=planOf(task,digests,g.boxes,g.ordered,null);
      }
      g.state.token=task.token??null;
      cache.next.plan=g.state;
      return g;
    }
    // The most words of component records the engine reassembles (bridge.js componentWords). A
    // partitioned solve that passes it stops at once; the whole task then solves in one call.
    const componentWords=()=>globalThis.WaffleEngine?.componentWords||Infinity;
    // ---- A cache that outlives its shape objects (cache.content: the exact refill of a board whose
    // rules read other objects prepares every shape again), by content. shapeDigests: two numbers a
    // shape (four 32-bit lanes over its class, sign, vertices and edge tags); groupKey: a group's
    // shapes in order, its exterior winding, K and the board flag. Equal digests are taken as equal
    // content, as equal task hashes are (jobWords).
    function digestRing(ring,from,end,cls,sign,tags,t0,t1,out,at){
      let a=0x811c9dc5,b=0x9e3779b9,c=0x85ebca6b,d=0xc2b2ae35,v=cls*4+(sign>0?1:0)+(tags?2:0);
      a=Math.imul(a^v,0x01000193);b=Math.imul((b<<5|b>>>27)^(end-from),0x9e3779b1);
      for(let i=from;i<end;i++){
        v=ring[i];
        a=Math.imul(a^v,0x01000193);b=Math.imul((b<<5|b>>>27)^v,0x9e3779b1);
        c=Math.imul(c+v|0,0x85ebca6b);c^=c>>>15;d=Math.imul(d^(v+0x165667b1|0),0xc2b2ae35);d=d<<13|d>>>19;
      }
      if(tags)for(let i=t0;i<t1;i++){
        v=tags[i];
        a=Math.imul(a^v,0x01000193);b=Math.imul((b<<5|b>>>27)^v,0x9e3779b1);
        c=Math.imul(c+v|0,0x85ebca6b);c^=c>>>15;d=Math.imul(d^(v+0x165667b1|0),0xc2b2ae35);d=d<<13|d>>>19;
      }
      out[at]=(a>>>0)*2097152+((b>>>0)>>>11);out[at+1]=(c>>>0)*2097152+((d>>>0)>>>11);
    }
    function shapeDigestAt(shapes,k,out,at){
      if(shapes instanceof ShapeStore){
        const n=shapes.ringWords(k),cls=shapes.cls(k),sign=shapes.sign(k),tagged=shapes.tagged(k);
        if(shapes.data){
          const o=shapes.off[k],end=o+n;
          digestRing(shapes.data,o,end,cls,sign,tagged?shapes.data:null,end,tagged?end+(n>>1):end,out,at);
        }else{
          const w=shapes.words(k,tagged,0);
          digestRing(w,0,n,cls,sign,tagged?w:null,n,tagged?n+(n>>1):n,out,at);
        }
        return;
      }
      const s=shapes[k],ring=s.ring,end=ring.length,tags=s.tags;
      digestRing(ring,0,end,s.cls,s.sign,tags,0,tags?tags.length:0,out,at);
    }
    function shapeDigests(shapes){
      const out=new Float64Array(2*shapes.length);
      for(let k=0;k<shapes.length;k++)shapeDigestAt(shapes,k,out,2*k);
      return out;
    }
    function groupKey(digests,exterior,K,hasBoard,indices=null){
      let a=0x811c9dc5^K,b=hasBoard?0x9e3779b9:0x7f4a7c15,c=0x85ebca6b,d=0xc2b2ae35;
      const word=v=>{
        a=Math.imul(a^v,0x01000193);b=Math.imul((b<<5|b>>>27)^v,0x9e3779b1);
        c=Math.imul(c+v|0,0x85ebca6b);c^=c>>>15;d=Math.imul(d^(v+0x165667b1|0),0xc2b2ae35);d=d<<13|d>>>19;
      };
      if(indices){
        for(let k=0;k<indices.length;k++){
          const o=2*indices[k];
          let x=digests[o];word(x>>>0);word(Math.floor(x/4294967296));
          x=digests[o+1];word(x>>>0);word(Math.floor(x/4294967296));
        }
        word(2*indices.length);
      }else{
        for(let i=0;i<digests.length;i++){const x=digests[i];word(x>>>0);word(Math.floor(x/4294967296));}
        word(digests.length);
      }
      for(let i=0;i<exterior.length;i++)word(exterior[i]);
      return (a>>>0).toString(36)+"."+(b>>>0).toString(36)+"."+(c>>>0).toString(36)+"."+(d>>>0).toString(36);
    }
    // ---- A snap-rounded component solved again only where it changed (windowPatch).
    // The component's directed boundary rows are pieces of its input edges between hot pixels (snap
    // rounding: every edge end and every rounded crossing; an edge is routed through each hot pixel it
    // meets). A changed shape adds or removes hot pixels only within a unit of its own edges, old and
    // new, and winds only inside its own box. So, with a window W around the changed boxes (grown by
    // WIN_CORE + WIN_GUARD):
    //  - an old row that does not meet W is a new row (its ends, its input edge and the winding on
    //    both sides are unchanged);
    //  - the shapes with an edge within WIN_REACH of W, solved alone in the same snap round with the
    //    winding of the others at W as their exterior, give every hot pixel in W, so every row with
    //    both ends in W, and for a row that leaves W its end inside, its direction and its tag;
    //  - the end outside W of such a row is the end of the old row on the same input edge that leaves
    //    W on that side: the hot pixels on the edge outside W are the old ones.
    // The rows keep the solver's order (by shape, input edge, position along the edge). Windows that
    // one old row joins become one. Anything this cannot show (an ambiguous input edge, an old row
    // without its new row, a window that needs a second snap round) returns null and the caller
    // solves the component in full. tests/pcb/engine-pour.cjs compares it with full solves.
    const WIN_CORE=3,WIN_GUARD=8,WIN_REACH=4,WIN_CHANGED=512,WIN_SHARE=.5;
    const winGrow=(b,g)=>[b[0]-g,b[1]-g,b[2]+g,b[3]+g];
    const winJoin=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])];
    const winMeets=(a,b)=>a[0]<=b[2]&&a[1]<=b[3]&&a[2]>=b[0]&&a[3]>=b[1];
    const winHolds=(x,y,b)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3];
    // Whether the closed segment meets the closed box.
    function winSegment(ax,ay,bx,by,b){
      if(ax<b[0]&&bx<b[0]||ax>b[2]&&bx>b[2]||ay<b[1]&&by<b[1]||ay>b[3]&&by>b[3])return false;
      const dx=bx-ax,dy=by-ay;let t0=0,t1=1;
      for(let side=0;side<4;side++){
        const p=side===0?-dx:side===1?dx:side===2?-dy:dy,q=side===0?ax-b[0]:side===1?b[2]-ax:side===2?ay-b[1]:b[3]-ay;
        if(p===0){if(q<0)return false;continue;}
        const r=q/p;
        if(p<0){if(r>t1)return false;if(r>t0)t0=r;}else{if(r<t0)return false;if(r<t1)t1=r;}
      }
      return true;
    }
    // The input edges of `ring` (start vertex index, among `list` or all) a row can lie on: both row
    // ends within .75 of the edge (a hot pixel an edge meets is within half a unit of it), over a
    // stretch of the edge longer than nothing. Writes up to two into `into`, returns how many (3: more).
    function winEdges(ring,list,x1,y1,x2,y2,into){
      const n=ring.length,count=list?list.length:n>>1;let found=0;
      for(let q=0;q<count;q++){
        const i=list?list[q]:2*q,j=i+2===n?0:i+2,ax=ring[i],ay=ring[i+1],dx=ring[j]-ax,dy=ring[j+1]-ay,L=dx*dx+dy*dy;
        if(!L)continue;
        let t=((x1-ax)*dx+(y1-ay)*dy)/L,u=((x2-ax)*dx+(y2-ay)*dy)/L;
        t=t<0?0:t>1?1:t;u=u<0?0:u>1?1:u;
        if(t===u)continue;
        if(Math.abs(ax+t*dx-x1)>.75||Math.abs(ay+t*dy-y1)>.75||Math.abs(ax+u*dx-x2)>.75||Math.abs(ay+u*dy-y2)>.75)continue;
        if(found<2)into[found]=i;
        found++;
      }
      return found;
    }
    const winParam=(ring,i,x,y)=>{const j=i+2===ring.length?0:i+2;return (x-ring[i])*(ring[j]-ring[i])+(y-ring[i+1])*(ring[j+1]-ring[i+1]);};
    // Whether the ordinary split of the shapes around window W provably leaves a crossing inside W
    // (so the whole component needs the snap round, whatever changes away from W). `members` are all
    // the shapes with an edge within WIN_REACH of W. A split piece with both ends in W is the full
    // solve's piece: its ends are crossings of edges that pass through W, all of them here. The proof
    // is a remaining crossing in W with every piece near it of that kind.
    function ordinaryWitness(members,W){
      const stats={witness:[]};
      planarize(edgeList(members),stats);
      const h=stats.witness,F=stats.pieces;
      if(!h.length||!F)return false;
      const inner=winGrow(W,-2),n=F.X1.length;
      for(let q=0;q<h.length&&q<96;q+=3){
        const x=h[q+1],y=h[q+2];
        if(!winHolds(x,y,inner))continue;
        const near=[x-2,y-2,x+2,y+2];let sound=true,count=0;
        for(let e=0;e<n&&sound;e++){
          if(!winSegment(F.X1[e],F.Y1[e],F.X2[e],F.Y2[e],near))continue;
          count++;
          if(!winHolds(F.X1[e],F.Y1[e],W)||!winHolds(F.X2[e],F.Y2[e],W))sound=false;
        }
        if(sound&&count>1)return true;
      }
      return false;
    }
    // Group-indexed shape accessors: `shapes` is either a plain array of shapes or `{store, indices}`
    // (a component group referencing a ShapeStore without allocating a sliced array).
    const gLen=g=>g.indices?g.indices.length:g.length;
    const gRingWords=(g,i)=>g.indices?sLen(g.store,g.indices[i]):ringWords(g[i]);
    const gCls=(g,i)=>g.indices?sCls(g.store,g.indices[i]):g[i].cls;
    const gSign=(g,i)=>g.indices?sSign(g.store,g.indices[i]):g[i].sign;
    const gRing=(g,i,side=0)=>g.indices?sRing(g.store,g.indices[i],side):g[i].ring;
    const gTags=(g,i)=>g.indices?sTags(g.store,g.indices[i]):g[i].tags;
    const gView=(g,i)=>g.indices?sView(g.store,g.indices[i]):g[i];
    // A few places where a component provably needs the snap round (boxes: each witness window grown
    // by WIN_REACH; a later change that keeps clear of one leaves its proof standing).
    function findWitnesses(shapes,boxes){
      const n=gLen(shapes),found=[];let seed=n*2654435761>>>0,spent=0;
      for(let tries=0;tries<WIN_TRIES&&found.length<4*WIN_KNOWN&&spent<WIN_SPEND;tries++){
        seed=Math.imul(seed,1664525)+1013904223>>>0;
        const i=seed%n;
        // A window around one small shape, a quarter of its size wider: its crossings with its
        // neighbours lie inside with every piece that ends near them. Long rings (outlines, earlier
        // copper) make poor windows: their pieces end far away.
        if(gRingWords(shapes,i)>2*WIN_RING)continue;
        const pad=Math.max(WIN_SPAN,Math.max(boxes[4*i+2]-boxes[4*i],boxes[4*i+3]-boxes[4*i+1])>>2);
        const W=[boxes[4*i]-pad,boxes[4*i+1]-pad,boxes[4*i+2]+pad,boxes[4*i+3]+pad],reach=winGrow(W,WIN_REACH),members=[];
        for(let k=0;k<n&&members.length<=WIN_CROWD;k++){
          if(boxes[4*k]>reach[2]||boxes[4*k+2]<reach[0]||boxes[4*k+1]>reach[3]||boxes[4*k+3]<reach[1])continue;
          const g=gRing(shapes,k,0);
          for(let a=0;a<g.length;a+=2){const b=a+2===g.length?0:a+2;if(winSegment(g[a],g[a+1],g[b],g[b+1],reach)){members.push(gView(shapes,k));spent+=g.length;break;}}
        }
        if(members.length<2||members.length>WIN_CROWD)continue;
        if(ordinaryWitness(members,W))found.push(reach[0],reach[1],reach[2],reach[3]);
      }
      return Int32Array.from(found);
    }
    // ---- Two input edges whose split pieces cross (a crossing witness, [e, f] as eight numbers).
    // The ordinary split cuts each input edge at its rounded crossings with the edges that meet it
    // (planarize's first pass) and fails where two pieces still meet. The pieces of an edge are
    // fixed by the edges that meet it, so while no change comes near e or f (every edge that meets
    // them is then as it was) their pieces are as they were and still meet: the component still
    // needs the snap round. edgePieces is that first pass for one edge: its hits with every edge of
    // the component that meets it, each pair rounded as planarize rounds it (along the edge first
    // in the edge list), then its pieces as splitEdge cuts them; null at a tie between two distinct
    // points (their order is the whole split's discovery order).
    const edgeOrder=(s,v,t,w)=>s-t||v-w;
    function edgePieces(shapes,boxes,s,v){
      const nS=gLen(shapes),r=gRing(shapes,s,0),N=r.length,ax=r[v],ay=r[v+1],w=v+2===N?0:v+2,bx=r[w],by=r[w+1];
      const lx=Math.min(ax,bx),hx=Math.max(ax,bx),ly=Math.min(ay,by),hy=Math.max(ay,by),hits=[];
      let dirty=false;
      for(let t=0;t<nS;t++){
        if(boxes[4*t]>hx||boxes[4*t+2]<lx||boxes[4*t+1]>hy||boxes[4*t+3]<ly)continue;
        const g=gRing(shapes,t,1),M=g.length;if(M<6)continue;
        for(let u=0;u<M;u+=2){
          if(t===s&&u===v)continue;
          const z=u+2===M?0:u+2,cx=g[u],cy=g[u+1],dx=g[z],dy=g[z+1];
          if(cx===dx&&cy===dy)continue;
          if(Math.max(cx,dx)<lx||Math.min(cx,dx)>hx||Math.max(cy,dy)<ly||Math.min(cy,dy)>hy)continue;
          const first=edgeOrder(s,v,t,u)<0;
          const hit=(k,x,y)=>{if(k===0){dirty=true;hits.push(x|0,y|0);}};
          if(first)pairCrosses(ax,ay,bx,by,cx,cy,dx,dy,0,1,hit);else pairCrosses(cx,cy,dx,dy,ax,ay,bx,by,1,0,hit);
        }
      }
      const vx=bx-ax,vy=by-ay,len=vx*vx+vy*vy,pts=[];
      for(let q=0;q<hits.length;q+=2){const x=hits[q],y=hits[q+1],p=(x-ax)*vx+(y-ay)*vy;if(p>0&&p<len)pts.push([p,x,y]);}
      pts.sort((p,q)=>p[0]-q[0]);
      for(let q=1;q<pts.length;q++)if(pts[q][0]===pts[q-1][0]&&(pts[q][1]!==pts[q-1][1]||pts[q][2]!==pts[q-1][2]))return null;
      const out=[];let px=ax,py=ay;
      for(const [,x,y] of pts){if((x===px&&y===py)||(x===bx&&y===by))continue;out.push(px,py,x,y);px=x;py=y;}
      out.push(px,py,bx,by);
      return {pieces:out,dirty};
    }
    // Whether the pieces of edges (s, v) and (t, u) still meet after the first pass (as its check
    // over the pieces sees it: only where a piece was cut, or its edge had a hit).
    function piecesMeet(shapes,boxes,s,v,t,u){
      const a=edgePieces(shapes,boxes,s,v);if(!a)return false;
      const b=edgePieces(shapes,boxes,t,u);if(!b||!(a.dirty||b.dirty))return false;
      const P=a.pieces,Q=b.pieces;
      for(let i=0;i<P.length;i+=4)for(let j=0;j<Q.length;j+=4)
        if(pairCrosses(P[i],P[i+1],P[i+2],P[i+3],Q[j],Q[j+1],Q[j+2],Q[j+3],0,1,null))return true;
      return false;
    }
    // Crossing witnesses where the engine's ordinary split stopped (its `stuck` point, a vertex the
    // sweep could not pass): pairs of the edges near the point whose pieces meet. Returns them, or null.
    function stuckWitness(shapes,boxes,x,y){
      const nS=gLen(shapes);
      for(const pad of [4,64]){
        const near=[];
        for(let t=0;t<nS&&near.length<=48;t++){
          if(boxes[4*t]>x+pad||boxes[4*t+2]<x-pad||boxes[4*t+1]>y+pad||boxes[4*t+3]<y-pad)continue;
          const g=gRing(shapes,t,0),M=g.length;if(M<6)continue;
          for(let u=0;u<M;u+=2){const z=u+2===M?0:u+2;if(!(g[u]===g[z]&&g[u+1]===g[z+1])&&winSegment(g[u],g[u+1],g[z],g[z+1],[x-pad,y-pad,x+pad,y+pad]))near.push(t,u);}
        }
        if(near.length>96)return null;
        const found=[];
        for(let i=0;i<near.length&&found.length<16;i+=2)for(let j=i+2;j<near.length&&found.length<16;j+=2){
          const s=near[i],v=near[i+1],t=near[j],u=near[j+1];
          if(!piecesMeet(shapes,boxes,s,v,t,u))continue;
          const r=gRing(shapes,s,0),g=gRing(shapes,t,1),v2=v+2===r.length?0:v+2,u2=u+2===g.length?0:u+2;
          found.push(r[v],r[v+1],r[v2],r[v2+1],g[u],g[u+1],g[u2],g[u2+1]);
        }
        if(found.length)return Int32Array.from(found);
      }
      return null;
    }
    // donor: {snapped: {edges, metrics}, keys (shapeDigests), boxes (four numbers a shape)} of the
    // component before the change; shapes, keys, boxes: the component now; exterior: its exterior
    // winding (the donor's). Returns {edges, metrics, window: {shapes, windows}} or null.
    // ---- Long rings in windows. A component of island shaping (stage 2) holds the copper of stage 1 as
    // shapes, one ring an island, and an edit changes an island's ring only near the edit. EDIT_LONG:
    // the vertices from which a ring is followed by its edits (and kept, copied, on its group's cache
    // entry, longRings) and enters a window solve as the edges near the window (clipMember).
    const EDIT_LONG=1024,CLIP_FRAME=2,TAU=2*Math.PI;
    function longRings(shapes){
      const nS=gLen(shapes);let out=null;
      for(let i=0;i<nS;i++){
        if(gRingWords(shapes,i)<2*EDIT_LONG)continue;
        const r=gRing(shapes,i,0),t=gTags(shapes,i);
        (out||=new Map()).set(i,{cls:gCls(shapes,i),sign:gSign(shapes,i),n:r.length,tagged:!!t,buf:packKept(r,t).slice()});
      }
      return out;
    }
    // How ring b (tags tb) is ring a (ta) changed in one stretch: the box of the edges either has outside
    // the longest run of vertices both have in turn (with the same tag on each edge between them), or
    // null. A row is ordered by the index of its edge, so the run must start as far from vertex 0 in both
    // rings, or not pass it in either: the rows on it then keep their order.
    function ringEdit(a,ta,b,tb){
      const n0=a.length>>1,n1=b.length>>1;
      if(n0<EDIT_LONG||n1<EDIT_LONG||!ta!==!tb)return null;
      const key=(r,v)=>(r[2*v]+16777216)*67108864+(r[2*v+1]+16777216),at=new Map();
      for(let v=n0-1;v>=0;v--)at.set(key(a,v),v);
      const same=(u,v)=>a[2*u]===b[2*v]&&a[2*u+1]===b[2*v+1];
      const edge=(u,v)=>!ta||ta[u]===tb[v];
      let best=null;
      for(const probe of [0,n1>>2,n1>>1,(3*n1)>>2]){
        const j=at.get(key(b,probe));if(j===undefined)continue;
        let f=1;while(f<n1&&f<n0&&same((j+f)%n0,(probe+f)%n1)&&edge((j+f-1)%n0,(probe+f-1)%n1))f++;
        let g=0;while(g+f<n1&&g+f<n0&&same((j-g-1+n0)%n0,(probe-g-1+n1)%n1)&&edge((j-g-1+n0)%n0,(probe-g-1+n1)%n1))g++;
        const L=f+g;
        if(!best||L>best.L)best={L,s0:(j-g+n0)%n0,s1:(probe-g+n1)%n1};
        if(2*L>=n1)break;
      }
      if(!best||2*best.L<Math.min(n0,n1)||best.L>=Math.min(n0,n1))return null;
      const {L,s0,s1}=best;
      // (the run's edges are s..s+L-2; where one passes vertex 0, the other must at the same place)
      const w0=s0+L-2>=n0?n0-s0:-1,w1=s1+L-2>=n1?n1-s1:-1;
      if(w0!==w1)return null;
      // The changed edges: from the run's last vertex round to its first, in each ring.
      const box=[Infinity,Infinity,-Infinity,-Infinity];
      const grow=(r,s,n)=>{for(let k=L-1;k<=n;k++){const v=(s+k)%n,x=r[2*v],y=r[2*v+1];if(x<box[0])box[0]=x;if(y<box[1])box[1]=y;if(x>box[2])box[2]=x;if(y>box[3])box[3]=y;}};
      grow(a,s0,n0);grow(b,s1,n1);
      return box;
    }
    // A long member of a window solve whose reach box is B, as its edges near the window: each run of
    // consecutive edges of `list` (word offsets of edge starts, increasing; those meeting B) closed to
    // the next by a detour outside B: out to a frame F around B, along F, and in to the next run, going
    // round B as the ring's own path between the runs does (angles about B's centre: the two paths
    // differ by whole turns). Inside B every point keeps the ring's winding and every edge there is one
    // of the ring's (window rows are matched to input edges by place, winEdges), so the window's rows
    // are those of the whole ring. null: use the whole ring.
    function clipMember(shape,list,B){
      const ring=shape.ring,tags=shape.tags,N=ring.length,m=list.length;
      if(!m||4*m>N)return null;
      const F=[B[0]-CLIP_FRAME,B[1]-CLIP_FRAME,B[2]+CLIP_FRAME,B[3]+CLIP_FRAME],cx=(B[0]+B[2])/2,cy=(B[1]+B[3])/2;
      const ang=(x1,y1,x2,y2)=>{const ax=x1-cx,ay=y1-cy,bx=x2-cx,by=y2-cy;return Math.atan2(ax*by-ay*bx,ax*bx+ay*by);};
      // Runs of consecutive edges: [first edge start, last edge end] as word offsets.
      const runs=[];
      for(let q=0;q<m;q++){const e=list[q];if(runs.length&&runs[runs.length-1][1]===e)runs[runs.length-1][1]=e+2===N?0:e+2;else runs.push([e,e+2===N?0:e+2]);}
      if(runs.length>1&&runs[runs.length-1][1]===runs[0][0]){runs[0][0]=runs[runs.length-1][0];runs.pop();}
      // A point outside B moved to F without entering B: its nearest point of F, or (between B and F)
      // straight out from the side of B it is beyond.
      const out=(x,y)=>{
        if(x<F[0]||x>F[2]||y<F[1]||y>F[3])return [Math.min(F[2],Math.max(F[0],x)),Math.min(F[3],Math.max(F[1],y))];
        if(x<B[0])return [F[0],y];if(x>B[2])return [F[2],y];if(y<B[1])return [x,F[1]];if(y>B[3])return [x,F[3]];
        return null;
      };
      // F's boundary counterclockwise from its lower left corner: a point's distance along it.
      const W=F[2]-F[0],H=F[3]-F[1],per=2*(W+H),corners=[[F[0],F[1]],[F[2],F[1]],[F[2],F[3]],[F[0],F[3]]],cornerAt=[0,W,W+H,2*W+H];
      const along=(x,y)=>y===F[1]?x-F[0]:x===F[2]?W+y-F[1]:y===F[3]?W+H+F[2]-x:2*W+2*H-(y-F[1]);
      const P=[],T=tags?[]:null;
      const put=(x,y,t)=>{const k=P.length;if(k&&P[k-2]===x&&P[k-1]===y){if(T)T[T.length-1]=t;return;}P.push(x,y);if(T)T.push(t);};
      for(let r=0;r<runs.length;r++){
        const [s,e]=runs[r],[s2]=runs[(r+1)%runs.length];
        // The run's edges, each vertex with the tag of the edge after it (the last one's edge is the detour).
        for(let v=s;v!==e;v=v+2===N?0:v+2)put(ring[v],ring[v+1],tags?tags[v>>1]:0);
        const ex=ring[e],ey=ring[e+1],sx=ring[s2],sy=ring[s2+1];
        put(ex,ey,-1);
        // The ring's own path from the run's end to the next run's start, as an angle.
        let want=0;for(let v=e;v!==s2;){const w=v+2===N?0:v+2;want+=ang(ring[v],ring[v+1],ring[w],ring[w+1]);v=w;}
        const p=out(ex,ey),q=out(sx,sy);if(!p||!q)return null;
        // Out to F, counterclockwise along F to q, then whole turns to match the angle, and in.
        const path=[p];
        const a0=along(p[0],p[1]),a1=along(q[0],q[1]);
        for(let c=0;c<4;c++){const d=(cornerAt[c]-a0+per)%per,dq=(a1-a0+per)%per;if(d>0&&d<dq)path.push(corners[c]);}
        path.sort((u,w)=>((along(u[0],u[1])-a0+per)%per)-((along(w[0],w[1])-a0+per)%per));
        path.push(q);
        let got=ang(ex,ey,p[0],p[1]);for(let k=1;k<path.length;k++)got+=ang(path[k-1][0],path[k-1][1],path[k][0],path[k][1]);got+=ang(q[0],q[1],sx,sy);
        const turns=Math.round((want-got)/TAU);
        if(Math.abs(want-got-turns*TAU)>1e-6)return null;
        for(const [x,y] of path.slice(0,-1))put(x,y,-1);
        // Whole turns at q: counterclockwise round F's corners from q (or clockwise), back to q.
        if(turns){
          const order=[0,1,2,3].sort((u,w)=>((cornerAt[u]-a1+per)%per||per)-((cornerAt[w]-a1+per)%per||per));
          const seq=turns>0?order:order.slice().reverse();
          for(let t=0;t<Math.abs(turns);t++){put(q[0],q[1],-1);for(const c of seq)put(corners[c][0],corners[c][1],-1);}
        }
        put(q[0],q[1],-1);
      }
      // (the last detour ends at the first run's start, where the ring began)
      if(P.length>=4&&P[0]===P[P.length-2]&&P[1]===P[P.length-1]){P.length-=2;if(T)T.length-=1;}
      if(P.length<6)return null;
      return {cls:shape.cls,sign:shape.sign,ring:Int32Array.from(P),tags:T?Int32Array.from(T):null};
    }
    // Why the last windowPatch declined, for the caller's counts.
    let windowWhy=null,winRowsBuf=new Int32Array(0),scatterBuf=new Int32Array(0);
    // donor.witnesses (findWitnesses): with `proof`, null unless one stands clear of every window.
    function windowPatch(donor,shapes,keys,boxes,exterior,K,hasBoard,proof=false,inside=0){
      const decline=why=>{windowWhy=why;return null;};
      const ds=donor.snapped;
      let R;
      if(ds.edges)R=ds.edges;
      else{
        const nw=ds.words;
        if(nw<=2097152){if(winRowsBuf.length<nw)winRowsBuf=new Int32Array(nw);R=winRowsBuf.subarray(0,nw);}
        else R=new Int32Array(nw);
        unpackRows(ds.packed,R,0,null);
      }
      const nOld=donor.keys.length>>1,nNew=gLen(shapes),rows=R.length/6;
      // 1. The shapes both have, in order.
      const where=new Map();
      for(let o=0;o<nOld;o++){const k=donor.keys[2*o],l=where.get(k);if(l===undefined)where.set(k,o);else if(typeof l==="number")where.set(k,[l,o]);else l.push(o);}
      const toOld=new Int32Array(nNew).fill(-1),toNew=new Int32Array(nOld).fill(-1),taken=new Map();
      let last=-1,changedCount=0;
      for(let i=0;i<nNew;i++){
        const l=where.get(keys[2*i]);if(l===undefined){changedCount++;continue;}
        let o=-1;
        if(typeof l==="number"){if(toNew[l]<0)o=l;}
        else{let at=taken.get(l)||0;while(at<l.length&&toNew[l[at]]>=0)at++;taken.set(l,at);if(at<l.length)o=l[at];}
        if(o<0||donor.keys[2*o+1]!==keys[2*i+1]){changedCount++;continue;}
        if(o<last)return decline("order");
        last=o;toOld[i]=o;toNew[o]=i;
      }
      // 1b. A long ring changed in one stretch continues the old one (ringEdit, donor.long: the group's
      // long rings as they were): it is matched, and only the box of its changed edges is a window.
      const edits=[];
      if(donor.long&&changedCount){
        for(let i=0;i<nNew;i++){
          if(toOld[i]>=0||gRingWords(shapes,i)<2*EDIT_LONG)continue;
          const cls=gCls(shapes,i),sign=gSign(shapes,i),ring=gRing(shapes,i,0),tags=gTags(shapes,i);
          for(const [o,old] of donor.long){
            if(toNew[o]>=0||old.cls!==cls||old.sign!==sign)continue;
            const box=ringEditLong(old,ring,tags);
            if(box){toOld[i]=o;toNew[o]=i;edits.push(box);break;}
          }
        }
        if(edits.length){let at=-1;for(let i=0;i<nNew;i++){const o=toOld[i];if(o<0)continue;if(o<at)return decline("order");at=o;}}
      }
      let windows=edits.map(b=>winGrow(b,WIN_CORE+WIN_GUARD));
      for(let o=0;o<nOld;o++)if(toNew[o]<0){changedCount++;windows.push(winGrow([donor.boxes[4*o],donor.boxes[4*o+1],donor.boxes[4*o+2],donor.boxes[4*o+3]],WIN_CORE+WIN_GUARD));}
      if(changedCount>WIN_CHANGED)return decline("many changes");
      for(let i=0;i<nNew;i++)if(toOld[i]<0)windows.push(winGrow([boxes[4*i],boxes[4*i+1],boxes[4*i+2],boxes[4*i+3]],WIN_CORE+WIN_GUARD));
      // 2. Windows that touch, or that one old row passes through, become one rectangle.
      const hit=new Int32Array(rows).fill(-1);
      for(let again=true;again;){
        again=false;
        for(let a=0;a<windows.length;a++)for(let b=a+1;b<windows.length;b++)if(winMeets(winGrow(windows[a],2*WIN_REACH),windows[b])){windows[a]=winJoin(windows[a],windows[b]);windows.splice(b,1);b=a;}
        hit.fill(-1);
        for(let p=0;p<rows&&!again;p++){
          const x1=R[6*p+1],y1=R[6*p+2],x2=R[6*p+3],y2=R[6*p+4];
          for(let k=0;k<windows.length;k++)if(winSegment(x1,y1,x2,y2,windows[k])){
            if(hit[p]<0){hit[p]=k;continue;}
            windows[hit[p]]=winJoin(windows[hit[p]],windows[k]);windows.splice(k,1);again=true;break;
          }
        }
      }
      const standing=[],wit=donor.witnesses;
      if(wit)for(let q=0;q<wit.length;q+=4){
        const box=[wit[q],wit[q+1],wit[q+2],wit[q+3]];
        if(!windows.some(w=>winMeets(winGrow(w,WIN_REACH),box)))standing.push(box[0],box[1],box[2],box[3]);
      }
      // A crossing witness stands while no window comes near either of its edges.
      const crossing=[],cw=donor.crossings;
      if(cw)for(let q=0;q<cw.length;q+=8){
        if(!windows.some(w=>{const g=winGrow(w,WIN_REACH);return winSegment(cw[q],cw[q+1],cw[q+2],cw[q+3],g)||winSegment(cw[q+4],cw[q+5],cw[q+6],cw[q+7],g);}))
          for(let k=0;k<8;k++)crossing.push(cw[q+k]);
      }
      if(proof&&!standing.length&&!crossing.length)return decline("no witness left");
      // Where each old shape's rows are (the rows are in shape order).
      const from=new Int32Array(nOld+1);
      for(let p=0;p<rows;p++)from[R[6*p]+1]++;
      for(let o=0;o<nOld;o++)from[o+1]+=from[o];
      // A changed shape's row outside the windows cannot be: its box is inside one.
      for(let p=0;p<rows;p++)if(hit[p]<0&&toNew[R[6*p]]<0)return decline("row outside");
      // 3. Each window's shapes, solved with the winding of the others at the window.
      const fresh=new Map(),pair=new Int32Array(2),wMemo=new Map();let included=0,weight=0,total=0,clipped=0; // fresh: new shape -> rows [x1,y1,x2,y2,tag,edge,t] flat
      for(let i=0;i<nNew;i++)total+=gRingWords(shapes,i);
      const push=(i,x1,y1,x2,y2,tag,e,t)=>{let l=fresh.get(i);if(!l)fresh.set(i,l=[]);l.push(x1,y1,x2,y2,tag,e,t);};
      for(let k=0;k<windows.length;k++){
        const W=windows[k],wx=W[0],wy=W[1],reach=winGrow(W,WIN_REACH),members=[],lists=[],subs=[],ext=Int32Array.from(exterior),memberOf=new Map();
        for(let i=0;i<nNew;i++){
          const bo=4*i,bx0=boxes[bo],by0=boxes[bo+1],bx1=boxes[bo+2],by1=boxes[bo+3];
          if(bx0>reach[2]||bx1<reach[0]||by0>reach[3]||by1<reach[1])continue;
          const r=gRing(shapes,i,0),list=[];
          for(let a=0;a<r.length;a+=2){const b=a+2===r.length?0:a+2;if(winSegment(r[a],r[a+1],r[b],r[b+1],reach))list.push(a);}
          if(list.length){
            // (a long ring enters as its edges near the window, clipMember)
            const s=gView(shapes,i),c=s.ring.length>=2*EDIT_LONG?clipMember(s,list,reach):null;if(c)clipped++;
            memberOf.set(i,members.length);members.push(i);lists.push(list);subs.push(c||s);weight+=(c||s).ring.length;
          }
          else if(wx>=bx0&&wx<=bx1&&wy>=by0&&wy<=by1){
            const G=r.length>KEEPS_RING?bandsOf(wMemo,r):null,w=G?bandWinding(G,r,wx,wy):windingOf(r,wx,wy);
            if(w)ext[gCls(shapes,i)]+=w*gSign(shapes,i);
          }
        }
        if(weight>total*WIN_SHARE)return decline("wide");
        included+=members.length;
        if(!members.length)continue;
        const sub=globalThis.WaffleEngine?.pourSolve({K,hasBoard,inside,minArea:0,minSize:0,shapes:subs,anchors:[]},2,ext);
        if(!sub||sub.metrics[0]!==13)return decline(sub?"second round":"window solve");
        // The old rows that leave this window, by new shape and input edge.
        const crossing=new Map(),used=new Set();
        for(let p=0;p<rows;p++){
          if(hit[p]!==k)continue;
          const x1=R[6*p+1],y1=R[6*p+2],x2=R[6*p+3],y2=R[6*p+4];
          if(winHolds(x1,y1,W)&&winHolds(x2,y2,W))continue;
          const ni=toNew[R[6*p]],m=ni<0?undefined:memberOf.get(ni);
          if(m===undefined)return decline("old row shape");
          if(winEdges(gRing(shapes,ni,0),lists[m],x1,y1,x2,y2,pair)!==1)return decline("old row edge");
          const key=ni*4194304+pair[0]/2;let l=crossing.get(key);if(!l)crossing.set(key,l=[]);
          l.push(p);
        }
        const E=sub.edges;
        for(let q=0;q<E.length;q+=6){
          const m=E[q],ni=members[m],ring=gRing(shapes,ni,0),tag=E[q+5];let x1=E[q+1],y1=E[q+2],x2=E[q+3],y2=E[q+4];
          if(!winSegment(x1,y1,x2,y2,W))continue;
          if(winEdges(ring,lists[m],x1,y1,x2,y2,pair)!==1)return decline("new row edge");
          const e=pair[0],in1=winHolds(x1,y1,W),in2=winHolds(x2,y2,W);
          if(!in1||!in2){
            const olds=crossing.get(ni*4194304+e/2)||[],forward=winParam(ring,e,x2,y2)>winParam(ring,e,x1,y1);
            // An end outside the window is the end, on that side, of the old row on the same input
            // edge with the same direction and tag.
            for(let side=0;side<2;side++){
              if(side?in2:in1)continue;
              const beyond=winParam(ring,e,side?x2:x1,side?y2:y1)>winParam(ring,e,side?x1:x2,side?y1:y2);
              let got=-1;
              for(const p of olds){
                const ax=R[6*p+1],ay=R[6*p+2],bx=R[6*p+3],by=R[6*p+4];
                if(used.has(p)&&(winHolds(ax,ay,W)||winHolds(bx,by,W)))continue;
                if((winParam(ring,e,bx,by)>winParam(ring,e,ax,ay))!==forward||R[6*p+5]!==tag)continue;
                const ox=side?bx:ax,oy=side?by:ay;
                if(winHolds(ox,oy,W))continue;
                if((winParam(ring,e,ox,oy)>winParam(ring,e,side?ax:bx,side?ay:by))!==beyond)continue;
                if(got>=0)return decline("two old rows");
                got=p;
              }
              if(got<0)return decline("no old row");
              used.add(got);
              if(side){x2=R[6*got+3];y2=R[6*got+4];}else{x1=R[6*got+1];y1=R[6*got+2];}
            }
            for(let j=0;j<windows.length;j++)if(j!==k&&winSegment(x1,y1,x2,y2,windows[j]))return decline("two windows");
          }
          push(ni,x1,y1,x2,y2,tag,e,Math.min(winParam(ring,e,x1,y1),winParam(ring,e,x2,y2)));
        }
        for(const l of crossing.values())for(const p of l)if(!used.has(p))return decline("old row unused");
      }
      // 4. The rows in the solver's order: by shape, input edge and position along it. A shape's old
      // rows are in that order already; its new rows go where the old rows around them say.
      let count=0;for(let p=0;p<rows;p++)if(hit[p]<0)count++;
      for(const l of fresh.values())count+=l.length/7;
      const out=new Int32Array(6*count),memo=new Map();let at=0;
      // Whether old row p comes after a new row on edge e at t; null when p's input edge is unclear.
      const after=(ring,p,e,t)=>{
        let m=memo.get(p);
        if(m===undefined){const n=winEdges(ring,null,R[6*p+1],R[6*p+2],R[6*p+3],R[6*p+4],pair);m=n===1?[pair[0],pair[0]]:n===2?[Math.min(pair[0],pair[1]),Math.max(pair[0],pair[1])]:null;memo.set(p,m);}
        if(!m)return null;
        if(e<m[0])return true;
        if(e>m[1])return false;
        if(m[0]!==m[1])return null;
        return Math.min(winParam(ring,e,R[6*p+1],R[6*p+2]),winParam(ring,e,R[6*p+3],R[6*p+4]))>t;
      };
      for(let i=0;i<nNew;i++){
        const o=toOld[i],l=fresh.get(i),lo=o<0?0:from[o],hi=o<0?0:from[o+1];
        if(!l){for(let p=lo;p<hi;p++){if(hit[p]>=0)continue;out[at]=i;for(let c=1;c<6;c++)out[at+c]=R[6*p+c];at+=6;}continue;}
        const n=l.length/7,order=Array.from({length:n},(_,q)=>q).sort((a,b)=>l[7*a+5]-l[7*b+5]||l[7*a+6]-l[7*b+6]);
        const kept=[];for(let p=lo;p<hi;p++)if(hit[p]<0)kept.push(p);
        const ring=gRing(shapes,i,0);let next=0;
        for(const q of order){
          const e=l[7*q+5],t=l[7*q+6];
          // The first kept old row after this new row (they are sorted: a binary search).
          let a=next,b=kept.length;
          while(a<b){const mid=a+b>>1,v=after(ring,kept[mid],e,t);if(v===null)return decline("row order");if(v)b=mid;else a=mid+1;}
          for(;next<a;next++){const p=kept[next];out[at]=i;for(let c=1;c<6;c++)out[at+c]=R[6*p+c];at+=6;}
          out[at]=i;for(let c=0;c<5;c++)out[at+1+c]=l[7*q+c];at+=6;
        }
        for(;next<kept.length;next++){const p=kept[next];out[at]=i;for(let c=1;c<6;c++)out[at+c]=R[6*p+c];at+=6;}
      }
      return {edges:out,metrics:donor.snapped.metrics,witnesses:Int32Array.from(standing),crossings:crossing.length?Int32Array.from(crossing):null,window:{shapes:included,windows:windows.length,edits:edits.length,clipped}};
    }
    // ---- Kept component records, packed (keptRows). A cache entry holds its group's records from
    // one solve to the next, and most of a pour's are of small groups that only ever go back out
    // whole. Records run along their input edges, so a record mostly starts where the one before it
    // ended (or ends where it started) and keeps its tag. Each record [shape, x1, y1, x2, y2, tag]
    // is a head word, (shape - the last record's shape) << 4 | free end short 8 | same tag 4 | how
    // it starts (0 at the last end, 1 ending at the last start, 2 a short step from the last end,
    // 3 at a point in two words), then the start's words, the other end (one word, a step of two
    // 16-bit halves from the known end, or two), and the tag unless it is the same. A result whose
    // shapes do not rise, or that packs to little, stays as it came.
    let packScratch=new Int32Array(0);
    const short16=(dx,dy)=>dx>=-32768&&dx<32768&&dy>=-32768&&dy<32768;
    function keptRows(r){
      const E=r.edges,n=E.length;
      if(n<60)return r;
      if(packScratch.length<n)packScratch=new Int32Array(n);
      const P=packScratch;
      let w=0,ps=0,px1=0,py1=0,px2=0,py2=0,pt=0;
      for(let q=0;q<n;q+=6){
        const s=E[q],x1=E[q+1],y1=E[q+2],x2=E[q+3],y2=E[q+4],t=E[q+5],ds=s-ps;
        if(ds<0||ds>=1<<27)return r;
        const h=w++;let mode,bx,by,fx,fy;
        if(x1===px2&&y1===py2){mode=0;bx=x1;by=y1;fx=x2;fy=y2;}
        else if(x2===px1&&y2===py1){mode=1;bx=x2;by=y2;fx=x1;fy=y1;}
        else{
          bx=x1;by=y1;fx=x2;fy=y2;
          const dx=x1-px2,dy=y1-py2;
          if(short16(dx,dy)){mode=2;P[w++]=dx&0xffff|dy<<16;}else{mode=3;P[w++]=x1;P[w++]=y1;}
        }
        const ex=fx-bx,ey=fy-by,sh=short16(ex,ey);
        if(sh)P[w++]=ex&0xffff|ey<<16;else{P[w++]=fx;P[w++]=fy;}
        if(t!==pt)P[w++]=t;
        P[h]=ds<<4|(sh?8:0)|(t===pt?4:0)|mode;
        ps=s;px1=x1;py1=y1;px2=x2;py2=y2;pt=t;
      }
      if(w>.8*n)return r;
      return {packed:P.slice(0,w),words:n,metrics:r.metrics};
    }
    // The records of a kept result into out from `at` (each shape through `indices` when given);
    // returns the end.
    function unpackRows(packed,out,at,indices){
      const m=packed.length;let w=0,ps=0,px1=0,py1=0,px2=0,py2=0,pt=0;
      while(w<m){
        const h=packed[w++],mode=h&3;let x1,y1,x2,y2;
        const s=ps+(h>>>4);
        if(mode===0){x1=px2;y1=py2;}
        else if(mode===1){x2=px1;y2=py1;}
        else if(mode===2){const d=packed[w++];x1=px2+(d<<16>>16);y1=py2+(d>>16);}
        else{x1=packed[w++];y1=packed[w++];}
        const bx=mode===1?x2:x1,by=mode===1?y2:y1;let fx,fy;
        if(h&8){const d=packed[w++];fx=bx+(d<<16>>16);fy=by+(d>>16);}else{fx=packed[w++];fy=packed[w++];}
        if(mode===1){x1=fx;y1=fy;}else{x2=fx;y2=fy;}
        const t=h&4?pt:packed[w++];
        out[at]=indices?indices[s]:s;out[at+1]=x1;out[at+2]=y1;out[at+3]=x2;out[at+4]=y2;out[at+5]=t;at+=6;
        ps=s;px1=x1;py1=y1;px2=x2;py2=y2;pt=t;
      }
      return at;
    }
    // ---- A kept group of one shape. Its records are nearly always its ring's edges in order, each as it is
    // or each turned round, or none (the copper is the same on both sides), and the shape comes with every
    // solve. So a small number is kept, not records: which of the three (form 1 none, 2 as it is, 3 turned)
    // and the place of its metrics in loneMetrics, in 15 bits for the ordinary split and 15 above them for
    // the snap round, 0 where that was not solved (30 bits: a Map holds it without an object). It is made
    // only where the rows loneRows gives are the records word for word; any other group keeps its records.
    const loneMetrics=[null],loneMetricsAt=new Map(),LONE_BITS=15;
    function loneRowsAt(store,idx,turned,outIdx,out,at){
      if(store instanceof ShapeStore){
        const n=store.ringWords(idx),tagged=store.tagged(idx);
        let r,o,t0;
        if(store.data){r=store.data;o=store.off[idx];t0=o+n;}
        else{r=store.words(idx,tagged,0);o=0;t0=n;}
        for(let a=0;a<n;a+=2){
          const b=a+2===n?0:a+2,u=turned?b:a,v=turned?a:b;
          out[at]=outIdx;out[at+1]=r[o+u];out[at+2]=r[o+u+1];out[at+3]=r[o+v];out[at+4]=r[o+v+1];out[at+5]=tagged?r[t0+(a>>1)]:-1;at+=6;
        }
        return at;
      }
      const {ring,tags}=store[idx],n=ring.length;
      for(let a=0;a<n;a+=2){
        const b=a+2===n?0:a+2,u=turned?b:a,v=turned?a:b;
        out[at]=outIdx;out[at+1]=ring[u];out[at+2]=ring[u+1];out[at+3]=ring[v];out[at+4]=ring[v+1];out[at+5]=tags?tags[a>>1]:-1;at+=6;
      }
      return at;
    }
    // Header-only packed row counter & direct scattered unpack (eliminates intermediate batch Int32Array).
    function countPacked(packed,indices,counts){
      const m=packed.length;let w=0,ps=0;
      while(w<m){
        const h=packed[w++],mode=h&3,s=ps+(h>>>4);
        if(mode===2)w++;else if(mode===3)w+=2;
        if(h&8)w++;else w+=2;
        if(!(h&4))w++;
        counts[indices[s]]+=6;ps=s;
      }
    }
    function unpackRowsScattered(packed,indices,out,at){
      const m=packed.length;let w=0,ps=0,px1=0,py1=0,px2=0,py2=0,pt=0;
      while(w<m){
        const h=packed[w++],mode=h&3;let x1,y1,x2,y2;
        const s=ps+(h>>>4);
        if(mode===0){x1=px2;y1=py2;}
        else if(mode===1){x2=px1;y2=py1;}
        else if(mode===2){const d=packed[w++];x1=px2+(d<<16>>16);y1=py2+(d>>16);}
        else{x1=packed[w++];y1=packed[w++];}
        const bx=mode===1?x2:x1,by=mode===1?y2:y1;let fx,fy;
        if(h&8){const d=packed[w++];fx=bx+(d<<16>>16);fy=by+(d>>16);}else{fx=packed[w++];fy=packed[w++];}
        if(mode===1){x1=fx;y1=fy;}else{x2=fx;y2=fy;}
        const t=h&4?pt:packed[w++];
        const gs=indices[s],o=at[gs];
        out[o]=gs;out[o+1]=x1;out[o+2]=y1;out[o+3]=x2;out[o+4]=y2;out[o+5]=t;at[gs]=o+6;
        ps=s;px1=x1;py1=y1;px2=x2;py2=y2;pt=t;
      }
    }
    function loneCode(r,store,idx,snap,code){
      const E=r.edges,n=E.length;let form=n?0:1;
      // (a ring that crosses itself: its entry says that the snap round is needed)
      if(!snap&&r.metrics[0]===13)return 0;
      const rw=sLen(store,idx);
      if(n&&n===3*rw){
        if(packScratch.length<n)packScratch=new Int32Array(n);
        for(let turned=0;turned<2&&!form;turned++){
          loneRowsAt(store,idx,turned,0,packScratch,0);
          let i=0;while(i<n&&packScratch[i]===E[i])i++;
          if(i===n)form=2+turned;
        }
      }
      if(!form)return 0;
      const name=r.metrics.join();let m=loneMetricsAt.get(name);
      if(m===undefined){
        if(loneMetrics.length===1<<LONE_BITS-2)return 0;
        loneMetricsAt.set(name,m=loneMetrics.length);loneMetrics.push(r.metrics);
      }
      return code|(form|m<<2)<<(snap?LONE_BITS:0);
    }
    function loneResult(code,store,idx,snap){
      const c=snap?code>>>LONE_BITS:code&(1<<LONE_BITS)-1,form=c&3;
      return form?{lone:store,loneIdx:idx,turned:form===3,words:form===1?0:3*sLen(store,idx),metrics:loneMetrics[c>>2]}:null;
    }
    const keptWords=r=>r.edges?r.edges.length:r.words;
    const rowsOf=r=>r.edges||(()=>{const out=new Int32Array(r.words);unpackRows(r.packed,out,0,null);return out;})();
    // Resolves the earlier component most of a changed group's shapes came from (windowPatch's donor).
    // When the previous solve had a plan, donor keys & boxes live on `oldPlan` instead of being
    // duplicated on every large cache entry (~32 B/shape saved per pour).
    function makeDonorResolver(task,cache,groups,digestsOf,K,hasBoard){
      const oldPlan=cache?.previous?.plan||null;
      let donors=null,oldGroupByKey=null;
      const materialize=e=>{
        if(e.keys&&e.boxes)return e;
        if(!oldPlan)return null;
        const ind=oldGroupByKey?.get(e._k);if(!ind)return null;
        const n=ind.length,dk=e.keys||new Float64Array(2*n),db=e.boxes||new Int32Array(4*n);
        if(!e.keys){const od=oldPlan.digests;for(let q=0;q<n;q++){const o=2*ind[q];dk[2*q]=od[o];dk[2*q+1]=od[o+1];}}
        if(!e.boxes){const ob=oldPlan.boxes;for(let q=0;q<n;q++){const o=4*ind[q];db[4*q]=ob[o];db[4*q+1]=ob[o+1];db[4*q+2]=ob[o+2];db[4*q+3]=ob[o+3];}}
        return {...e,keys:dk,boxes:db};
      };
      return i=>{
        if(!donors){
          donors=new Map();
          if(oldPlan){oldGroupByKey=new Map();for(const og of oldPlan.groups)if(og.key!=null)oldGroupByKey.set(og.key,og.indices);}
          const from=task.apart?task.apart.map(k=>[k,cache.previous.get(k)]):cache.previous.entries();
          for(const [k,e] of from){
            if(!e||typeof e==="number"||!e.snapped||e.snapped.metrics[0]!==13)continue;
            if(e.keys){for(let o=0;o<e.keys.length;o+=2)donors.set(e.keys[o],e);}
            else if(oldGroupByKey){
              const ind=oldGroupByKey.get(k);
              if(ind){e._k=k;const od=oldPlan.digests;for(let q=0;q<ind.length;q++)donors.set(od[2*ind[q]],e);}
            }
          }
        }
        const votes=new Map(),d=digestsOf(i);let best=null,most=0;
        for(let o=0;o<d.length;o+=2){const e=donors.get(d[o]);if(!e)continue;const v=(votes.get(e)||0)+1;votes.set(e,v);if(v>most){most=v;best=e;}}
        const ext=groups[i].base;
        return best&&4*most>=d.length&&best.K===K&&best.hasBoard===hasBoard&&best.exterior.length===ext.length&&best.exterior.every((w,j)=>w===ext[j])?materialize(best):null;
      };
    }
    function groupBoxesOf(g,planBoxes){
      const n=gLen(g),b=new Int32Array(4*n);
      const sb=g.indices?(planBoxes||(g.store instanceof ShapeStore?g.store.boxes:null)):null;
      if(sb){
        const ind=g.indices;
        for(let k=0;k<n;k++){const o=4*ind[k];b[4*k]=sb[o];b[4*k+1]=sb[o+1];b[4*k+2]=sb[o+2];b[4*k+3]=sb[o+3];}
        return b;
      }
      for(let k=0;k<n;k++){const q=boxOf(gRing(g,k,0));b[4*k]=q[0];b[4*k+1]=q[1];b[4*k+2]=q[2];b[4*k+3]=q[3];}
      return b;
    }
    function groupDigestAt(groups,i,planDigests,byStore,store,parts){
      const g=groups[i],ind=g.indices;
      if(g.digests)return g.digests;
      if(planDigests){
        const d=new Float64Array(2*ind.length);
        for(let k=0;k<ind.length;k++){d[2*k]=planDigests[2*ind[k]];d[2*k+1]=planDigests[2*ind[k]+1];}
        return d;
      }
      if(!byStore)return shapeDigests(parts[i].shapes);
      const d=new Float64Array(2*ind.length);
      for(let k=0;k<ind.length;k++)shapeDigestAt(store,ind[k],d,2*k);
      return d;
    }
    // A batch first tests the ordinary split. Once any group witnesses a
    // crossing, all groups must use the same snap round, including earlier ones.
    function componentBatch(task,cache,raw=false){
      const {groups,shapes,store,K,hasBoard}=task,inside=task.inside||0,results=[],cap=componentWords();
      let snap=!!task.snap,words=0;
      const byStore=!!store,srcStore=byStore?store:shapes;
      // Where each shape's words start (spans), when the batch came packed.
      const starts=task.packed?new Float64Array(task.nShapes+1):null;
      if(starts)spans(task,(d,from,end,cls,sign,k,nt)=>{starts[k+1]=end+Math.max(0,nt);});
      const parts=byStore?null:groups.map(g=>{
        const n=g.indices.length,base={K,hasBoard,inside,minArea:0,minSize:0};
        if(!task.packed)return {...base,shapes:shapes.slice(g.start,g.start+n),anchors:[]};
        // Each group is contiguous in the worker message. Hand its two spans
        // directly to WebAssembly, including when the group needs a second pass.
        const head=task.head.subarray(4*g.start,4*(g.start+n));
        return {...base,packed:1,nShapes:n,nAnchors:0,head,data:task.data.subarray(starts[g.start],starts[g.start+n])};
      });
      const groupRef=i=>byStore?{store,indices:groups[i].indices}:parts[i].shapes;
      const partFor=i=>{
        if(!byStore)return parts[i];
        const ind=groups[i].indices;
        if(store instanceof ShapeStore)return packSubset(store,ind,K,hasBoard,inside);
        const list=new Array(ind.length);for(let k=0;k<ind.length;k++)list[k]=store[ind[k]];
        return {K,hasBoard,inside,minArea:0,minSize:0,shapes:list,anchors:[]};
      };
      // By content: each group's shape digests (lazily materialized only when needed) and key.
      const content=!!cache?.content,planDigests=task.planDigests||null,hasPlan=!!planDigests;
      const digestCache=content?new Array(groups.length):null;
      const digestsOf=i=>digestCache[i]||(digestCache[i]=groupDigestAt(groups,i,planDigests,byStore,store,parts));
      const keys=content?groups.map((g,i)=>{
        let k=g.plan?.key;
        if(k==null){k=planDigests?groupKey(planDigests,g.base,K,hasBoard,g.indices):groupKey(digestsOf(i),g.base,K,hasBoard);if(g.plan)g.plan.key=k;}
        return k;
      }):null;
      const held=i=>cache.next.get(keys[i])||cache.previous.get(keys[i]);
      if(content&&!snap)for(let i=0;i<groups.length&&!snap;i++)if(held(i)?.natural)snap=true;
      const donorOf=content?makeDonorResolver(task,cache,groups,digestsOf,K,hasBoard):null;
      const boxesOf=g=>groupBoxesOf(g,task.planBoxes);
      const run=(i,snap)=>{
        const exterior=groups[i].base,nG=groups[i].indices.length;
        const solve=()=>globalThis.WaffleEngine?.pourSolve(partFor(i),snap?2:1,exterior);
        if(!cache)return solve();
        // Tile inputs are immutable. A component can move in the global edge
        // order while its own inputs and surrounding winding stay identical.
        const gRef=groupRef(i),key=content?keys[i]:byStore?store[groups[i].indices[0]]:parts[i].shapes[0];
        let entry=cache.next.get(key)||cache.previous.get(key);
        // A group of one shape goes by a number (loneCode).
        const lone=content&&nG===1,loneIdx=lone?(byStore?groups[i].indices[0]:groups[i].start):0;
        const code=typeof entry==="number"?entry:0;
        if(code){
          const r=loneResult(code,srcStore,loneIdx,snap);if(r){cache.next.set(key,code);return r;}
          entry=undefined;
        }
        // Digests and boxes serve windows alone: when `hasPlan` is set, the plan owns them so
        // cache entries never hold a duplicate copy; without a plan, large entries keep their own.
        const windowed=content&&nG>=WIN_MIN/2;
        if(content)entry||={keys:!hasPlan&&windowed?digestsOf(i):null,boxes:null,exterior,K,hasBoard};
        else{
          const list=byStore?Array.from(groups[i].indices,idx=>store[idx]):parts[i].shapes;
          if(!entry||entry.hasBoard!==hasBoard||entry.exterior.length!==K||
            !exterior.every((w,j)=>w===entry.exterior[j])||entry.shapes.length!==list.length||
            !list.every((s,j)=>s===entry.shapes[j]))entry={shapes:list,exterior,hasBoard};
        }
        let result=snap?entry.snapped:entry.ordinary;
        if(!result){
          let curBoxes=entry.boxes;
          if(windowed&&!curBoxes){curBoxes=boxesOf(gRef);if(!hasPlan)entry.boxes=curBoxes;}
          // A large component a few shapes changed in: only around them (windowPatch). Before the
          // snap round is settled, only with a witness of the donor's that the change left standing:
          // the component then needs the snap round as surely as its ordinary solve would show.
          const donor=content&&nG>=WIN_MIN&&!entry.snapped?donorOf(i):null;
          // Any failure inside the windowed solve means a full solve, never a failed pour.
          let patched=null;
          windowWhy=null;
          if(donor&&(snap||donor.witnesses?.length||donor.crossings?.length))try{patched=windowPatch(donor,gRef,digestsOf(i),curBoxes,exterior,K,hasBoard,!snap,inside);}catch{patched=null;}
          if(donor&&cache.stats){const k=patched?"windowed":snap||donor.witnesses?.length||donor.crossings?.length?"declined: "+(windowWhy||"error"):"windowUnproven";cache.stats[k]=(cache.stats[k]||0)+1;}
          if(patched){
            result=entry.snapped=keptRows(patched);entry.witnesses=patched.witnesses;entry.crossings=patched.crossings;
            if(!snap)entry.natural=true;
          }else{
            result=solve();if(!result)return null;
            if(lone&&!entry.ordinary&&!entry.snapped){
              const c=loneCode(result,srcStore,loneIdx,snap,code);if(c){cache.next.set(key,c);return loneResult(c,srcStore,loneIdx,snap);}
            }
            const stuck=result.stuck;
            result=keptRows(result);
            // A forced snap cannot establish whether the ordinary split worked.
            if(!snap){
              entry.ordinary=result;
              if(content){
                entry.natural=result.metrics[0]===13;
                // (cache.witness false: a cache whose large components change whole, so no window is tried on them)
                if(entry.natural&&nG>=WIN_MIN&&cache.witness!==false){
                  try{entry.witnesses=findWitnesses(gRef,curBoxes);}catch{entry.witnesses=null;}
                  if(cache.stats)cache.stats.witnesses=(cache.stats.witnesses||0)+(entry.witnesses?.length||0)/4;
                }
                // A large component, in any cache: crossing witnesses where the engine's split stopped.
                if(entry.natural&&stuck&&nG>=WIN_MIN){
                  let w=null;try{w=stuckWitness(gRef,curBoxes,stuck[0],stuck[1]);}catch{w=null;}
                  entry.crossings=w;
                }
              }
            }
            if(snap||result.metrics[0]===13)entry.snapped=result;
            // An ordinary result the snap round replaced waits only for that round to end: solved again then.
            if(snap&&entry.ordinary&&entry.ordinary!==result)entry.ordinary=null;
          }
        }
        if(content&&nG>=WIN_MIN&&entry.long===undefined)entry.long=longRings(gRef);
        cache.next.set(key,entry);
        return result;
      };
      for(let i=0;i<groups.length;i++){
        const result=run(i,snap);if(!result||(words+=keptWords(result))>cap)return null;
        snap ||= result.metrics[0]===13;results.push(result);
      }
      const metrics=new Uint32Array(5);
      let length=0;
      for(let i=0;i<groups.length;i++){
        let r=results[i];
        if(snap&&r.metrics[0]<13){r=run(i,true);if(!r)return null;}
        metrics[0]=Math.max(metrics[0],r.metrics[0]);for(let k=1;k<5;k++)metrics[k]+=r.metrics[k];
        results[i]=r;length+=keptWords(r);
      }
      // Keep a few small groups known to need the snap round: when the one that showed it changes,
      // the next solve still starts in that round (their ordinary solves are cheap).
      if(content&&snap){
        let known=0;const small=[];
        for(let i=0;i<groups.length;i++){
          const e=cache.next.get(keys[i]);
          if(e?.natural)known++;
          else if(e&&e.natural===undefined&&groups[i].indices.length>1&&groups[i].indices.length<=WIN_WITNESS)small.push(i);
        }
        for(let q=0;q<small.length&&q<WIN_TRIES&&known<WIN_KNOWN;q++){
          const i=small[q],e=cache.next.get(keys[i]),r=globalThis.WaffleEngine?.pourSolve(partFor(i),1,groups[i].base);
          if(!r)continue;
          // (only whether it needs the round: the round is on, so its snapped result serves)
          e.natural=r.metrics[0]===13;if(e.natural)known++;
        }
      }
      if(raw)return {results,words:length,metrics};
      const out=new Int32Array(length);let at=0;
      for(let i=0;i<results.length;i++){
        const {edges,packed,lone,loneIdx,turned,words}=results[i],{indices}=groups[i];
        if(lone){if(words)at=loneRowsAt(lone,loneIdx,turned,indices[0],out,at);continue;}
        if(packed){at=unpackRows(packed,out,at,indices);continue;}
        out.set(edges,at);
        for(let j=0;j<edges.length;j+=6)out[at+j]=indices[edges[j]];
        at+=edges.length;
      }
      return {edges:out,metrics};
    }
    const WIN_MIN=64,WIN_WITNESS=12,WIN_TRIES=96,WIN_KNOWN=3,WIN_SPAN=64,WIN_RING=128,WIN_CROWD=160,WIN_SPEND=600000;
    function solvePiece(task){
      return task.groups?componentBatch(task):globalThis.WaffleEngine?.pourSolve(task,3,task.componentData);
    }
    // Single 1-pass direct scatter from per-group batch results into shape-ordered `all` Int32Array
    // (eliminates allocating & copying an intermediate unpacked batch Int32Array before scatter).
    function scatterBatches(nShapes,batches,batchRes,total){
      const counts=new Uint32Array(nShapes);
      for(let b=0;b<batches.length;b++){
        const grps=batches[b].groups,res=batchRes[b].results;
        for(let i=0;i<res.length;i++){
          const {edges,packed,lone,words}=res[i],ind=grps[i].indices;
          if(lone){if(words)counts[ind[0]]+=words;continue;}
          if(packed){countPacked(packed,ind,counts);continue;}
          for(let j=0;j<edges.length;j+=6)counts[ind[edges[j]]]+=6;
        }
      }
      let off=0;for(let s=0;s<nShapes;s++){const c=counts[s];counts[s]=off;off+=c;}
      const all=total<=2097152?(scatterBuf.length<total?(scatterBuf=new Int32Array(total)):scatterBuf).subarray(0,total):new Int32Array(total);
      for(let b=0;b<batches.length;b++){
        const grps=batches[b].groups,res=batchRes[b].results;
        for(let i=0;i<res.length;i++){
          const {edges,packed,lone,loneIdx,turned,words}=res[i],ind=grps[i].indices;
          if(lone){if(words){const gs=ind[0];counts[gs]=loneRowsAt(lone,loneIdx,turned,gs,all,counts[gs]);}continue;}
          if(packed){unpackRowsScattered(packed,ind,all,counts);continue;}
          for(let j=0;j<edges.length;j+=6){
            const gs=ind[edges[j]],o=counts[gs];
            all[o]=gs;all[o+1]=edges[j+1];all[o+2]=edges[j+2];all[o+3]=edges[j+3];all[o+4]=edges[j+4];all[o+5]=edges[j+5];
            counts[gs]=o+6;
          }
        }
      }
      return all;
    }
    // The boundary records of a task through a content cache (its groups kept, each group's records
    // by content): {scatter, passes, metrics}, or null when the task does not go by groups.
    function groupedRows(task,cache){
      const g=plannedGroups(task,cache);if(!g)return null;
      task._planBoxes=g.state.boxes;
      const batches=batchesOf(task,g.ordered,1,g.n,g.state.digests,g.apart),cap=componentWords();
      const totalWords=list=>list.reduce((n,r)=>n+r.words,0);
      try{
        const first=batches[0].first?[componentBatch(batches[0],cache,true)]:[];
        if(first.length&&(!first[0]||first[0].words>cap))return null;
        const snap=first[0]?.metrics[0]===13,rest=batches.slice(first.length);
        const results=first.concat(rest.map(b=>componentBatch(snap?{...b,snap:true}:b,cache,true)));
        if(results.some(r=>!r)||totalWords(results)>cap)return null;
        const passes=Math.max(...results.map(r=>r.metrics[0]));
        if(passes===13){
          for(let i=0;i<results.length;i++){
            if(results[i].metrics[0]<13){
              results[i]=componentBatch({...batches[i],snap:true},cache,true);
              if(!results[i])return null;
            }
          }
          if(totalWords(results)>cap)return null;
        }
        const metrics=[0,0,0,0,0];let total=0;
        for(const r of results){total+=r.words;for(let k=1;k<5;k++)metrics[k]+=r.metrics[k];}
        const nShapes=task.shapes.length;
        return {scatter:()=>scatterBatches(nShapes,batches,results,total),passes,metrics};
      }finally{delete task._planBoxes;}
    }
    // ---- Stage 2 with island shaping (task.morph) through a content cache, in the steps of
    // shapeIslands, each kept between refills so that an edit pays for the copper it changed:
    //  1. the task's overlay by groups (groupedRows), traced without shaping or island tests: the
    //     copper P as islands (the engine's assemble; the monolithic solve traces the same records);
    //  2. each island's erosion by T (the engine's erode): it reads that island alone, so it is
    //     kept by the island's content (shaped.byIsland);
    //  3. which of the erosion's closed holes (known by step 2) have an island inside (bareHole);
    //  4. each island of the erosion grown by U (the engine's dilate), kept on that island while the
    //     holes left out of it are the same;
    //  5. the last overlay (P, the grown or eroded rings, keep) by groups in a cache of its own
    //     (cache.next.fin), and the island tests (assemble with the task's anchors and limits).
    // Every step is the monolithic solve's own (engine/src/pour.rs shape_islands calls the same
    // erode_island and dilate_island; a grouped overlay gives the single sweep's records), in the
    // same order, so the islands are the same. null: the caller solves in one call.
    const NO_GROUPS=new Map();
    // ---- A large island's erosion by its components. erode_island (engine/src/pour.rs) is one
    // overlay: the island's rings (class 0), then the box-and-slit ring round its outer ring and each
    // of its holes, grown by T (class 1), copper where class 0 winds and class 1 does not (the last
    // overlay's predicate of Outlines Only with no keep, inside 2). The same overlay by groups in a
    // content cache gives the same islands (groupedRows), and an edit re-solves the groups it reached.
    // The pieces of the erosion that come out as they were are the objects they were, so each keeps
    // its dilation (shapedSolve step 4). Returns mode 4's answer for the island, or null.
    const ERODE_GROUPED=1<<15;
    const islandWords=isl=>{let n=isl.ring.length;for(const h of isl.holes)n+=h.ring.length;return n;};
    function erodeGrouped(isl,m,prev,next,stats){
      const engine=globalThis.WaffleEngine,{shapes,closed}=erosion(isl,m.t);
      const task={shapes,K:3,inside:2,hasBoard:false,anchors:[],removeDead:false,minArea:0,minSize:0};
      const sub={previous:prev?.groups||NO_GROUPS,next:new Map(),content:true,stats,witness:false};
      const rows=groupedRows(task,sub);if(!rows)return null;
      const out=engine.pourSolve({...task,shapes:[]},3,rows.scatter());if(!out)return null;
      next.groups=sub.next;next.pieces=new Map();
      return closed(out.islands).map(S=>{
        const key=S.holes.map(h=>+h.closed).join("")+groupKey(shapeDigests([{cls:0,sign:1,ring:S.ring,tags:null},...S.holes.map(h=>({cls:1,sign:1,ring:h.ring,tags:null}))]),[],S.holes.length,false);
        let piece=prev?.pieces?.get(key);
        if(!piece)piece={ring:S.ring,holes:S.holes.map(h=>({ring:h.ring,closed:h.closed}))};
        next.pieces.set(key,piece);
        return piece;
      });
    }
    function shapedSolve(task,cache){
      const engine=globalThis.WaffleEngine,m=task.morph,start=now();
      if(!engine?.components||!(m.mode===1||m.mode===2))return null;
      const plain={shapes:task.shapes,K:task.K,hasBoard:task.hasBoard,anchors:[],removeDead:false,minArea:0,minSize:0};
      const rows=groupedRows(plain,cache);if(!rows)return null;
      const before=engine.pourSolve({...plain,shapes:[]},3,rows.scatter());if(!before)return null;
      const found=before.islands;
      const template=m.mode+":"+m.t.join(",")+":"+(m.mode===1?m.u.join(","):"");
      const old=cache.previous.shaped?.template===template?cache.previous.shaped.byIsland:null,byIsland=new Map();
      const only={mode:m.mode,t:m.t,u:m.u,keep:[]},shell={K:2,hasBoard:false,removeDead:false,minArea:0,minSize:0,anchors:[],morph:only};
      const outer=ring=>({cls:0,sign:1,ring,tags:null}),inner=ring=>({cls:1,sign:1,ring,tags:null});
      // 2. Erosion. Hash each island's rings directly into a reusable scratch buffer (no wrapper arrays).
      let idig=new Float64Array(64);
      const entries=new Array(found.length),todo=[],big=[];
      for(let i=0;i<found.length;i++){
        const isl=found[i],nh=isl.holes.length,need=2*(1+nh);
        if(idig.length<need)idig=new Float64Array(2*need);
        digestRing(isl.ring,0,isl.ring.length,0,1,null,0,0,idig,0);
        for(let h=0;h<nh;h++){const r=isl.holes[h].ring;digestRing(r,0,r.length,1,1,null,0,0,idig,2*(h+1));}
        const key=groupKey(idig.subarray(0,need),[],nh,false);
        const e=byIsland.get(key)||old?.get(key);
        if(e)byIsland.set(key,e);else if(islandWords(isl)>=ERODE_GROUPED)big.push(i);else todo.push(i);
        entries[i]=e||key;
      }
      // A large island an edit changed: by its components (erodeGrouped), each large island in a
      // cache of its own (cache.next.eroded, by size, the largest first).
      const eroded=[],oldEroded=cache.previous.eroded?.template===template?cache.previous.eroded.by:null;
      big.sort((a,b)=>islandWords(found[b])-islandWords(found[a]));
      big.forEach((i,rank)=>{
        let part=null;
        try{part=erodeGrouped(found[i],m,oldEroded?.[rank]||null,eroded[rank]={},cache.stats);}catch{part=null;}
        if(!part){eroded[rank]=oldEroded?.[rank]||{};todo.push(i);return;}
        byIsland.set(entries[i],part);entries[i]=part;
      });
      cache.next.eroded={template,by:eroded};
      if(todo.length){
        const shapes=[];
        for(const i of todo){shapes.push(outer(found[i].ring));for(const h of found[i].holes)shapes.push(inner(h.ring));}
        const parts=engine.pourSolve({...shell,shapes},4);
        if(!parts||parts.length!==todo.length)return null;
        todo.forEach((i,q)=>{byIsland.set(entries[i],parts[q]);entries[i]=parts[q];});
      }
      cache.next.shaped={template,byIsland};
      const E=entries.flat();
      if(cache.stats){const T=cache.stats;T.shapedIslands=(T.shapedIslands||0)+found.length;T.eroded=(T.eroded||0)+todo.length;T.erodedIslands=(T.erodedIslands||0)+E.length;}
      // 3 and 4. The grown rings (Remove Necks), or the erosion itself (Outlines Only).
      const added=[];
      if(m.mode===2){for(const S of E){added.push(S.ring);for(const h of S.holes)added.push(h.ring);}}
      else{
        const again=[],bare=bareHole(found);
        for(const S of E){
          let bits="";const keep=[];
          for(const h of S.holes){const skip=bare(h);bits+=skip?"1":"0";if(!skip)keep.push(h.ring);}
          if(!S.grown||S.bits!==bits)again.push({S,bits,keep});
        }
        if(again.length){
          const shapes=[];
          for(const x of again){shapes.push(outer(x.S.ring));for(const r of x.keep)shapes.push(inner(r));}
          const parts=engine.pourSolve({...shell,shapes},5);
          if(!parts||parts.length!==again.length)return null;
          again.forEach((x,q)=>{x.S.grown=parts[q];x.S.bits=x.bits;});
        }
        if(cache.stats)cache.stats.dilated=(cache.stats.dilated||0)+again.length;
        for(const S of E)for(const r of S.grown)added.push(r);
      }
      // 5. The last overlay and the island tests.
      const fin=[];
      for(const isl of found){fin.push({cls:0,sign:1,ring:isl.ring,tags:isl.tags});for(const h of isl.holes)fin.push({cls:0,sign:1,ring:h.ring,tags:h.tags});}
      for(const ring of added)fin.push({cls:1,sign:1,ring,tags:null});
      for(const ring of m.keep||[])fin.push({cls:2,sign:1,ring,tags:null});
      const last={shapes:fin,K:3,inside:m.mode,hasBoard:false,anchors:task.anchors,removeDead:task.removeDead,minArea:task.minArea,minSize:task.minSize};
      const sub={previous:cache.previous.fin||NO_GROUPS,next:new Map(),content:true,stats:cache.stats,witness:false};
      const shaped=groupedRows(last,sub);if(!shaped)return null;
      cache.next.fin=sub.next;
      const solved=engine.pourSolve({...last,shapes:[]},3,shaped.scatter());if(!solved)return null;
      // The stats are the main overlay's, as the monolithic solve reports them, with the dead islands of the tests.
      const st={...before.stats,deadIslands:solved.stats.deadIslands};
      st.passes=rows.passes;st.edges=rows.metrics[1];st.merged=rows.metrics[2];
      if(st.merged){st.faces=rows.metrics[3];st.rays=rows.metrics[4];}
      st.tSolve=now()-start;
      return {islands:solved.islands,stats:st};
    }
    function nativeSolve(task,cache){
      // Island shaping through a content cache goes in kept steps (shapedSolve).
      if(cache?.content&&cache.next&&task.morph){
        let r=null;
        try{r=shapedSolve(task,cache);}catch{r=null;}
        if(r&&cache.stats)cache.stats.shaped=(cache.stats.shaped||0)+1;
        return r||engineSolve(task);
      }
      // A content cache keeps the pour's groups between solves and scatters directly into one array.
      if(cache?.content&&cache.next){
        const start=now(),rows=groupedRows(task,cache);
        if(rows){
          const solved=globalThis.WaffleEngine?.pourSolve({...task,shapes:[]},3,rows.scatter());
          if(solved){
            const st=solved.stats;st.passes=rows.passes;st.edges=rows.metrics[1];st.merged=rows.metrics[2];
            if(st.merged){st.faces=rows.metrics[3];st.rays=rows.metrics[4];}
            st.tSolve=now()-start;
            return solved;
          }
        }
        return engineSolve(task);
      }
      const plan=partitionSteps(task,1,!!cache);let planned=plan.next();
      while(!planned.done)planned=plan.next();
      const batches=planned.value;
      if(batches){
        const steps=componentSteps(task,batches);let r=steps.next();
        while(!r.done)r=steps.next(r.value.map(t=>t.groups?componentBatch(t,cache):solvePiece(t)));
        if(r.value)return r.value;
      }
      return engineSolve(task);
    }
    // (a ShapeStore goes to the engine as a packed task: its words in one array, for this call)
    const engineSolve=task=>globalThis.WaffleEngine?.pourSolve?.(task.shapes instanceof ShapeStore?pack(task).task:task);
    // The boundary records of a partitioned task, in steps: yields lists of batches (each answered
    // with its {edges, metrics}), returns {scatter, passes, metrics} or null. scatter() gives the
    // records of every group in original ring and path order: the trace, arc tags, holes, thermal
    // anchors and island tests then see exactly the single sweep's input.
    function* componentRows(task,batches){
      const first=batches[0].first?yield [batches[0]]:[],cap=componentWords();
      const words=list=>list.reduce((n,r)=>n+r.edges.length,0);
      if(first.length&&(!first[0]||words(first)>cap))return null;
      const snap=first[0]?.metrics[0]===13,rest=batches.slice(first.length);
      const results=first.concat(yield snap?rest.map(b=>({...b,snap:true})):rest);
      if(results.some(r=>!r)||words(results)>cap)return null;
      const passes=Math.max(...results.map(r=>r.metrics[0]));
      if(passes===13){
        const rerun=[];results.forEach((r,i)=>{if(r.metrics[0]<13)rerun.push(i);});
        if(rerun.length){
          const forced=yield rerun.map(i=>({...batches[i],snap:true}));
          if(forced.some(r=>!r))return null;
          rerun.forEach((i,k)=>{results[i]=forced[k];});
          if(words(results)>cap)return null;
        }
      }
      const counts=new Uint32Array(task.shapes.length),metrics=[0,0,0,0,0];let total=0;
      for(const {edges,metrics:m} of results){
        for(let i=0;i<edges.length;i+=6)counts[edges[i]]+=6;
        for(let k=1;k<5;k++)metrics[k]+=m[k];
      }
      for(let i=0;i<counts.length;i++){const n=counts[i];counts[i]=total;total+=n;}
      const scatter=()=>{
        const all=new Int32Array(total),at=counts.slice();
        for(const {edges} of results)for(let i=0;i<edges.length;i+=6){const s=edges[i];for(let k=0;k<6;k++)all[at[s]+k]=edges[i+k];at[s]+=6;}
        return all;
      };
      return {scatter,passes,metrics};
    }
    function* componentSteps(task,batches){
      const start=now(),rows=yield* componentRows(task,batches);
      if(!rows)return null;
      const {scatter,passes,metrics}=rows;
      // rebuild (not enumerable, so never posted): the same records again for a crash retry,
      // so a dispatcher may transfer componentData's buffer to the worker.
      const assemble=Object.defineProperty({...task,shapes:[],componentMode:3,componentData:scatter(),previewOpts:undefined},"rebuild",{value:scatter});
      const assembled=yield [assemble],solved=assembled[0];
      if(!solved)return null;
      const st=solved.stats;st.passes=passes;st.edges=metrics[1];st.merged=metrics[2];
      if(st.merged){st.faces=metrics[3];st.rays=metrics[4];}
      st.tSolve=now()-start;
      return solved;
    }
    // solve(task): the transferable part of a pour. task = {shapes:[{cls,
    // ring:Int32Array, sign, tags}], K, hasBoard, anchors:[Int32Array],
    // removeDead, minArea, minSize}. Returns the kept islands (integer rings,
    // edge tags and the indices of the anchors each touches) and stats.
    // A solve whose components are kept between solves under `key` in `kept` (live refills: the pour
    // and stage; only stage 1 looks for places that prove a component needs the snap round).
    function keptSolve(task,kept,key,stats){
      const cache=key?{previous:kept.get(key)||new Map(),next:new Map(),content:true,stats,witness:key.endsWith(":1")}:null;
      const r=solve(task,cache);
      if(cache){if(cache.next.size)kept.set(key,cache.next);else kept.delete(key);}
      return r;
    }
    function solve(task,cache){
      // A packed task holds at least two coordinate words per input edge.
      // Small worker solves can go straight to WebAssembly in their wire format.
      // (not with a component cache: that solve goes by components whatever its size)
      const direct=task.unpartitioned||!cache?.next&&task.packed&&task.data.length<2*PARALLEL_EDGES;
      if(task.packed&&!direct)task=cache?.content&&cache.next?unpackLazy(task):unpack(task);
      const fast=direct?globalThis.WaffleEngine?.pourSolve?.(task):nativeSolve(task,cache?.next?cache:null);
      if(fast)return fast;
      if(task.packed)task=unpack(task);
      const stats={},t0=now();
      const found=overlayInt(task.shapes,task.K,pourInside(task.K,task.hasBoard),stats);
      return keep(shapeIslands(found,task,stats),task,stats,t0);
    }
    // solve() in steps, for a solve on the editor's thread (no worker): yields "atomic" before the
    // Rust/WebAssembly call (one step that cannot be cut), else once after each phase of the JS core.
    // The result is solve()'s.
    function* solveSteps(task){
      if(task.packed)task=unpack(task);
      if(globalThis.WaffleEngine?.pourSolve){yield "atomic";const fast=task.unpartitioned?engineSolve(task):nativeSolve(task);if(fast)return fast;}
      const stats={},t0=now(),K=task.K,inside=pourInside(K,task.hasBoard);
      let t=now();const E=planarize(edgeList(task.shapes),stats);stats.edges=E.X1.length;stats.tPlanar=now()-t;yield;
      t=now();const M=merge(E,K);stats.merged=M.X1.length;stats.tMerge=now()-t;yield;
      t=now();const C=classify(M,inside,stats);stats.tClassify=now()-t;yield;
      t=now();const rings=trace(C,stats);stats.tTrace=now()-t;t=now();
      const found=islands(rings);stats.tIslands=now()-t;yield;
      const shaped=shapeIslands(found,task,stats);if(task.morph)yield;
      return keep(shaped,task,stats,t0);
    }
    // ---- Remove Necks and Outlines Only (task.morph, the last stage of a pour; engine/src/pour.rs
    // ports it line for line). The copper P is changed by integer booleans only, so every core and
    // the pooled run give the same rings. T (task.morph.t) is a convex polygon, symmetric about the
    // origin, whose narrowest width is the neck width (Outlines Only: twice the band width).
    //   Erosion E = P ⊖ T = P less (P's complement ⊕ T). Near an island's outer ring that is the
    //     union of capsules (each edge swept by T: the hull of T at both ends); a hole H is a region
    //     the copper never covers and H ⊕ T = H ∪ (∂H ⊕ T), one shape: its convolution cycle with T
    //     (Guibas, Ramshaw and Stolfi: each edge moved by T's vertex farthest along its outward normal,
    //     T's vertices walked between edges; the points of H ⊕ T are where it winds positively). A
    //     hole costs about its edges plus T's vertices instead of a capsule per edge.
    //   mode 1 (Remove Necks): the opening E ⊕ U ∩ P, plus `keep`. U is T grown by 3 grid units (same
    //     vertex count), so where the opening gives back an edge of P it reaches past it and P's own
    //     edge (and its arc tag) is the boundary. Each island S of E dilates on its own: S ⊕ U is its
    //     outer ring's convolution cycle with U less, inside each hole H' of S, what lies farther than
    //     U from H' (H' less the capsules of its edges). A closed hole of S (exactly one convex hole of
    //     S's own island grown by T: erosion) is left out: closing a convex hole gives it back, so the
    //     opening there is P. That grows S over the whole hole, so it is done only where no other
    //     island of P lies in the hole (bareHole): that island keeps what its own erosion gives back,
    //     not the necks S's growth would cover. Opening a half plane gives it
    //     back exactly; only necks and peninsulas narrower than T and the tips of convex corners
    //     (rounded to T) go. The result lies inside P, so it never comes nearer anything P clears;
    //     `keep` (the relief spokes, counter-clockwise) is never removed, so thermals stay.
    //   mode 2 (Outlines Only): P less E, plus `keep`: a band of T's half width inside every boundary.
    // The islands that come out go through keep() (dead copper, area, size) like any others.
    // morph: {mode, t: Int32Array (CCW template), u: Int32Array (mode 1), keep: [Int32Array]}.
    // The convolution cycle of a ring (interior on its left; `reverse` walks it backwards) with T:
    // each edge moved by the vertex of T farthest along its outward (right-hand) normal (ties: the
    // lowest index), T's vertices walked between edges (forward at a left turn, backward at a right).
    function convolution(r,T,reverse){
      const n=r.length>>1,k=T.length>>1,X=new Float64Array(n),Y=new Float64Array(n);
      for(let i=0;i<n;i++){const j=reverse?n-1-i:i;X[i]=r[2*j];Y[i]=r[2*j+1];}
      const s=new Int32Array(n);
      for(let i=0;i<n;i++){
        const q=i+1===n?0:i+1,nx=Y[q]-Y[i],ny=X[i]-X[q];let best=0,bd=-Infinity;
        for(let j=0;j<k;j++){const d=T[2*j]*nx+T[2*j+1]*ny;if(d>bd){bd=d;best=j;}}
        s[i]=best;
      }
      const out=[];
      for(let i=0;i<n;i++){
        const q=i+1===n?0:i+1,w=q+1===n?0:q+1,a=s[i],b=s[q];
        out.push(X[i]+T[2*a],Y[i]+T[2*a+1],X[q]+T[2*a],Y[q]+T[2*a+1]);
        if(a===b)continue;
        const ex=X[q]-X[i],ey=Y[q]-Y[i],fx=X[w]-X[q],fy=Y[w]-Y[q],c=ex*fy-ey*fx;
        if(c>0||(c===0&&ex*fx+ey*fy<0)){for(let j=(a+1)%k;j!==b;j=(j+1)%k)out.push(X[q]+T[2*j],Y[q]+T[2*j+1]);}
        else{for(let j=(a+k-1)%k;j!==b;j=(j+k-1)%k)out.push(X[q]+T[2*j],Y[q]+T[2*j+1]);}
      }
      return Int32Array.from(out);
    }
    const ringsOf=found=>{const out=[];for(const isl of found){out.push(isl.ring);for(const h of isl.holes)out.push(h.ring);}return out;};
    function convexRing(r){
      const n=r.length>>1;if(n<3)return false;let sg=0;
      for(let i=0;i<n;i++){const p=i?i-1:n-1,q=i+1===n?0:i+1,o=orient(r[2*p],r[2*p+1],r[2*i],r[2*i+1],r[2*q],r[2*q+1]);if(o===0)return false;const t=o>0?1:-1;if(sg&&t!==sg)return false;sg=t;}
      return true;
    }
    // The complement of a ring's region inside a box around it, as one ring: the box (counter-
    // clockwise), a slit from its lower left corner to the ring's lowest vertex (x, then y: every slit
    // point but that vertex lies left of the ring), and the ring as given (interior of the complement
    // on its left). Its convolution with T dilates that complement; the slit only reaches into the
    // region where the ring's own boundary does.
    function boxSlit(r,margin){
      const n=r.length>>1,b=boxOf(r);let v=0;
      for(let i=1;i<n;i++)if(r[2*i]<r[2*v]||(r[2*i]===r[2*v]&&r[2*i+1]<r[2*v+1]))v=i;
      const x0=b[0]-margin,y0=b[1]-margin,x1=b[2]+margin,y1=b[3]+margin,out=[x0,y0,x1,y0,x1,y1,x0,y1,x0,y0];
      for(let i=0;i<=n;i++){const j=(v+i)%n;out.push(r[2*j],r[2*j+1]);}
      return Int32Array.from(out);
    }
    const reversedRing=r=>{const n=r.length>>1,o=new Int32Array(r.length);for(let i=0;i<n;i++){o[2*i]=r[2*(n-1-i)];o[2*i+1]=r[2*(n-1-i)+1];}return o;};
    // An island's erosion by T as an overlay: copper where class 0 (its rings) winds and class 1 (its
    // complement grown by T: the box-and-slit ring round its outer ring, then each hole) does not.
    // closed(islands) marks each hole of the islands that come out: closed when it is exactly one
    // convex hole H of this island grown by T. H's grown ring is connected, so a hole that holds H's
    // first vertex and has the grown ring's area is that ring; the two then share their lowest vertex.
    function erosion(isl,T){
      const lowest=r=>{let v=0;for(let i=2;i<r.length;i+=2)if(r[i]<r[v]||(r[i]===r[v]&&r[i+1]<r[v+1]))v=i;return r[v]*67108864+r[v+1];};
      const ring=(cls,r)=>({cls,ring:r,sign:1,tags:null}),shapes=[ring(0,isl.ring)],grown=new Map();
      for(const h of isl.holes)shapes.push(ring(0,h.ring));
      shapes.push(ring(1,convolution(boxSlit(reversedRing(isl.ring),2*reachOf(T)+4),T,false)));
      for(const h of isl.holes){
        const c=convolution(h.ring,T,true);shapes.push(ring(1,c));
        if(!convexRing(h.ring))continue;
        const at=lowest(c),g={x:h.ring[0],y:h.ring[1],area:area2(c)},l=grown.get(at);
        if(l)l.push(g);else grown.set(at,[g]);
      }
      return {shapes,closed(islands){
        for(const S of islands)for(const h of S.holes)h.closed=!!grown.get(lowest(h.ring))?.some(g=>-area2(h.ring)===g.area&&pointInRing(g.x,g.y,h.ring)>0);
        return islands;
      }};
    }
    // Whether a hole of the erosion is closed with no island of the copper (found) inside it. The
    // islands' first vertices are in a grid of about one cell each, so the holes, which do not
    // overlap but where islands nest, ask about as many cells as there are holes and islands.
    function bareHole(found){
      const n=found.length,b=[Infinity,Infinity,-Infinity,-Infinity];
      for(const {ring:r} of found){b[0]=Math.min(b[0],r[0]);b[1]=Math.min(b[1],r[1]);b[2]=Math.max(b[2],r[0]);b[3]=Math.max(b[3],r[1]);}
      const side=Math.min(512,Math.ceil(Math.sqrt(n))),w=(b[2]-b[0])/side||1,t=(b[3]-b[1])/side||1,cells=new Map();
      const col=x=>Math.max(0,Math.min(side-1,Math.floor((x-b[0])/w))),row=y=>Math.max(0,Math.min(side-1,Math.floor((y-b[1])/t)));
      for(const {ring:r} of found){const k=row(r[1])*side+col(r[0]),l=cells.get(k);if(l)l.push(r);else cells.set(k,[r]);}
      return h=>{
        if(!h.closed||n<2)return h.closed;
        const q=boxOf(h.ring);
        for(let y=row(q[1]),Y=row(q[3]);y<=Y;y++)for(let x=col(q[0]),X=col(q[2]);x<=X;x++)
          for(const r of cells.get(y*side+x)||[])if(r[0]>q[0]&&r[0]<q[2]&&r[1]>q[1]&&r[1]<q[3]&&pointInRing(r[0],r[1],h.ring)>0)return false;
        return true;
      };
    }
    const reachOf=T=>{let x=0;for(let i=0;i<T.length;i++){const v=Math.abs(T[i]);if(v>x)x=v;}return x;};
    function shapeIslands(found,task,stats){
      const m=task.morph;
      if(!m||!(m.mode===1||m.mode===2)||!found.length)return found;
      const t0=now(),P=[],E=[];
      for(const isl of found){P.push({cls:0,ring:isl.ring,sign:1,tags:isl.tags||null});for(const h of isl.holes)P.push({cls:0,ring:h.ring,sign:1,tags:h.tags||null});}
      // Erosion, island by island (T cannot fit across two islands).
      for(const isl of found){const {shapes,closed}=erosion(isl,m.t);for(const e of closed(overlayInt(shapes,2,w=>w[0]>0&&w[1]===0,{})))E.push(e);}
      const fin=P.slice();
      if(m.mode===2){
        for(const r of ringsOf(E))fin.push({cls:1,ring:r,sign:1,tags:null});
        for(const ring of m.keep||[])fin.push({cls:2,ring,sign:1,tags:null});
        const out=overlayInt(fin,3,w=>w[0]>0&&(w[1]===0||w[2]>0),{});
        stats.tShape=now()-t0;
        return out;
      }
      const margin=2*reachOf(m.u)+4,bare=bareHole(found);
      for(const isl of E){
        const outer=convolution(isl.ring,m.u,false),keepHoles=isl.holes.filter(h=>!bare(h)).map(h=>h.ring);
        if(!keepHoles.length){fin.push({cls:1,ring:outer,sign:1,tags:null});continue;}
        // Each kept hole on its own: what of it lies farther than U from its boundary (H' ⊖ U).
        const D=[{cls:0,ring:outer,sign:1,tags:null}];
        for(const h of keepHoles){
          const deep=overlayInt([{cls:0,ring:reversedRing(h),sign:1,tags:null},{cls:1,ring:convolution(boxSlit(h,margin),m.u,false),sign:1,tags:null}],2,w=>w[0]>0&&w[1]===0,{});
          for(const r of ringsOf(deep))D.push({cls:1,ring:r,sign:1,tags:null});
        }
        for(const r of ringsOf(overlayInt(D,2,w=>w[0]>0&&w[1]===0,{})))fin.push({cls:1,ring:r,sign:1,tags:null});
      }
      for(const ring of m.keep||[])fin.push({cls:2,ring,sign:1,tags:null});
      const out=overlayInt(fin,3,w=>w[0]>0&&(w[1]>0||w[2]>0),{});
      stats.tShape=now()-t0;
      return out;
    }
    // The island tests of solve(): anchors each island touches, dead copper, area and size limits.
    // found: islands as islands() gives them (ring, tags, area, box, holes with area and box).
    function keep(found,task,stats,t0,reuseRings=false){
      const t1=now();
      const anchors=task.anchors.map(ring=>({ring,box:boxOf(ring)}));
      const aGrid=found.length>=8&&anchors.length>=16?boxGrid(anchors.length,(k,o)=>{const b=anchors[k].box;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];}):null;
      for(const isl of found){
        isl.links=[];const m={};
        if(aGrid){
          const ib=isl.box;
          aGrid.visit(ib[0],ib[1],ib[2],ib[3],k=>{if(islandTest(anchors[k],isl,m))isl.links.push(k);});
          if(isl.links.length>1)isl.links.sort((a,b)=>a-b);
        }else anchors.forEach((a,k)=>{if(islandTest(a,isl,m))isl.links.push(k);});
      }
      const before=found.length;
      if(task.removeDead)found=found.filter(isl=>isl.links.length);
      stats.deadIslands=before-found.length;
      found=found.filter(isl=>{
        const area=isl.area-isl.holes.reduce((s,h)=>s+h.area,0);
        if(task.minArea>0&&area<task.minArea)return false;
        return !(isl.box[2]-isl.box[0]<task.minSize&&isl.box[3]-isl.box[1]<task.minSize);
      });
      stats.tDead=now()-t1;stats.tSolve=now()-t0;
      const ints=r=>reuseRings&&r instanceof Int32Array?r:Int32Array.from(r||[]);
      const pack=r=>({ring:ints(r.ring),tags:ints(r.tags)});
      return {islands:found.map(isl=>({...pack(isl),links:isl.links,holes:isl.holes.map(pack)})),stats};
    }
    // Stage 2 without earlier copper to clear (two-stage pours): the island tests alone, on the
    // islands stage 1 solved (packed as solve() returns them). The same answer solve() gives for
    // that copper, without a second overlay.
    function keepSolved(solved,task,reuseRings){
      const t0=now(),measure=r=>({ring:r.ring,tags:r.tags,area:Math.abs(area2(r.ring))/2,box:boxOf(r.ring)});
      const found=solved.islands.map(isl=>({...measure(isl),holes:isl.holes.map(measure)}));
      const stats={edges:0,merged:0,passes:0,faces:0,rays:0,tPlanar:0,tMerge:0,tClassify:0,tTrace:0,tIslands:0};
      return keep(shapeIslands(found,task,stats),task,stats,t0,reuseRings);
    }
    // Canonical form of a solution (in place): every ring starts at its lowest vertex (x, then y),
    // the edge tags rotated with it; the holes of an island and the islands themselves sorted by
    // their rings. Rings come out of trace() with repeated and collinear vertices already dropped.
    // So the stored copper depends only on the point set, never on the order edges or tasks came in.
    function canonical(solved,rotations,islands){
      const rot=r=>{
        const ring=r.ring,n=ring.length>>1,memo=rotations?.get(ring);
        if(memo&&memo.sourceTags===r.tags)return {...r,ring:memo.ring,tags:memo.tags};
        let m=memo?.start??0;
        if(!memo)for(let i=1;i<n;i++){const x=ring[2*i],y=ring[2*i+1],mx=ring[2*m];if(x<mx||(x===mx&&y<ring[2*m+1]))m=i;}
        if(!m)return r;
        const out=memo?.ring||new Int32Array(ring.length);
        if(!memo){out.set(ring.subarray(2*m));out.set(ring.subarray(0,2*m),ring.length-2*m);}
        let tags=r.tags;
        if(tags&&tags.length===n){const t=new Int32Array(n);t.set(tags.subarray(m));t.set(tags.subarray(0,m),n-m);tags=t;}
        rotations?.set(ring,{sourceTags:r.tags,start:m,ring:out,tags});
        return {...r,ring:out,tags};
      };
      const cmp=(a,b)=>{
        const p=a.ring,q=b.ring,n=Math.min(p.length,q.length);
        for(let i=0;i<n;i++)if(p[i]!==q[i])return p[i]-q[i];
        if(p.length!==q.length)return p.length-q.length;
        const s=a.tags||[],t=b.tags||[],k=Math.min(s.length,t.length);
        for(let i=0;i<k;i++)if(s[i]!==t[i])return s[i]-t[i];
        return s.length-t.length;
      };
      solved.islands=solved.islands.map(isl=>{
        const m=islands?.get(isl);if(m)return m;
        const r=rot(isl),o=r===isl?{...isl}:r;o.holes=isl.holes.map(rot).sort(cmp);
        islands?.set(isl,o);return o;
      }).sort(cmp);
      return solved;
    }
    // A task for postMessage: its shapes and anchors packed into two Int32Arrays whose buffers are
    // transferred, so posting a large pour costs a copy, not a structured clone of thousands of
    // small arrays; unpack() gives readonly views into the transferred data. head: per shape cls, sign,
    // ring length, tags length (-1: none); per anchor its length. The other fields are copied, except
    // that moveData also transfers an Int32Array componentData that owns its whole buffer.
    function pack(task,moveData=false){
      const sh=task.shapes,an=task.anchors||[],arcs=!task.previewOnly,isS=sh instanceof ShapeStore,ns=sh.length;let n=0;
      if(isS){
        for(let k=0;k<ns;k++){const rw=sh.ringWords(k);n+=rw+(arcs&&sh.tagged(k)?rw>>1:0);}
      }else for(const s of sh)n+=s.ring.length+(arcs&&s.tags?s.tags.length:0);
      for(const r of an)n+=r.length;
      const head=new Int32Array(4*ns+an.length),data=new Int32Array(n);let o=0,h=0;
      if(isS){
        for(let k=0;k<ns;k++){
          const rw=sh.ringWords(k),nt=arcs&&sh.tagged(k)?rw>>1:-1;
          head[h++]=sh.cls(k);head[h++]=sh.sign(k);head[h++]=rw;head[h++]=nt;
          sh.readInto(k,data,o,nt>=0);o+=rw+Math.max(0,nt);
        }
      }else for(const s of sh){
        head[h++]=s.cls;head[h++]=s.sign;
        head[h++]=s.ring.length;head[h++]=arcs&&s.tags?s.tags.length:-1;data.set(s.ring,o);o+=s.ring.length;if(arcs&&s.tags){data.set(s.tags,o);o+=s.tags.length;}
      }
      for(const r of an){head[h++]=r.length;data.set(r,o);o+=r.length;}
      const {shapes,anchors,...rest}=task,transfer=[head.buffer,data.buffer],cd=task.componentData;
      if(moveData&&cd instanceof Int32Array&&cd.byteOffset===0&&cd.byteLength===cd.buffer.byteLength)transfer.push(cd.buffer);
      return {task:{...rest,packed:1,nShapes:ns,nAnchors:an.length,head,data},transfer};
    }
    function packSubset(store,indices,K,hasBoard,inside){
      const ns=indices.length;let n=0;
      for(let q=0;q<ns;q++){const k=indices[q],rw=store.ringWords(k);n+=rw+(store.tagged(k)?rw>>1:0);}
      const head=new Int32Array(4*ns),data=new Int32Array(n);let o=0,h=0;
      for(let q=0;q<ns;q++){
        const k=indices[q],rw=store.ringWords(k),tg=store.tagged(k),nt=tg?rw>>1:-1;
        head[h++]=store.cls(k);head[h++]=store.sign(k);head[h++]=rw;head[h++]=nt;
        store.readInto(k,data,o,tg);o+=rw+Math.max(0,nt);
      }
      return {K,hasBoard,inside,minArea:0,minSize:0,packed:1,nShapes:ns,nAnchors:0,head,data};
    }
    // The packed layout in one place, for every reader of a packed task (unpack, componentBatch,
    // pour-preview.js): shape(data, from, end, cls, sign, k, nTags) for each ring, data[from, end)
    // (its nTags tags, when nTags >= 0, follow at end), then anchor(data, from, end, k) for each anchor.
    function spans(p,shape,anchor){
      const {head,data,nShapes,nAnchors}=p;let o=0,h=0;
      for(let k=0;k<nShapes;k++){
        const cls=head[h++],sign=head[h++],nr=head[h++],nt=head[h++],end=o+nr;
        shape?.(data,o,end,cls,sign,k,nt);o=end+Math.max(0,nt);
      }
      if(anchor)for(let k=0;k<nAnchors;k++){const n=head[h++];anchor(data,o,o+n,k);o+=n;}
    }
    const ringWords=s=>s.ring.length;
    const sLen=(shapes,k)=>shapes instanceof ShapeStore?shapes.ringWords(k):shapes[k].ring.length;
    const sCls=(shapes,k)=>shapes instanceof ShapeStore?shapes.cls(k):shapes[k].cls;
    const sSign=(shapes,k)=>shapes instanceof ShapeStore?shapes.sign(k):shapes[k].sign;
    const sRing=(shapes,k,side=0)=>shapes instanceof ShapeStore?shapes.ringTemp(k,side):shapes[k].ring;
    const sTags=(shapes,k)=>shapes instanceof ShapeStore?shapes.tags(k):shapes[k].tags;
    const sView=(shapes,k)=>shapes instanceof ShapeStore?shapes.view(k):shapes[k];
    // Packed columnar shape store (replaces per-shape KeptShape and PackedShape objects).
    // Two modes:
    //  - packed16 (kept Stage 1 preparation & solver-owned store): 16-bit delta+RLE words in `buf`,
    //    exact integer boxes in `boxes` (Int32Array), per-slot `off`, `wlen`, `plen`, `flags`.
    //  - wire32 (unpackLazy of 32-bit packed wire tasks): raw 32-bit `data`, `off`, `wlen`, `flags`.
    // In packed16, `buf` is append-only on set() so snapshots holding (buf, off, n, flags) keep
    // reading unchanged bytes across in-place mends. Outlines (cls < 2) and long rings (> KEEPS_RING)
    // cache their Int32Array in `rings`; short rings are decoded on demand into `keptRoom`.
    const FAR=-32768,LONG_RUN=32767,KEEPS_RING=512;
    const damaged=(n,o,len,what)=>Error(`A kept shape (${n} words, from ${o} of ${len} numbers) cannot be read: ${what}`);
    function readKeptBuf(d,o,n,tagged,out,at,tags){
      const end=at+n;
      if(o+n+2>d.length)throw damaged(n,o,d.length,"the page is too short");
      if(tags&&!tagged)throw damaged(n,o,d.length,"it has no tags");
      let p=o+4,a=d[p-4]&65535|d[p-3]<<16,b=d[p-2]&65535|d[p-1]<<16;
      out[at]=a;out[at+1]=b;
      for(let i=at+2;i<end;i++){
        let v=d[p++];if(v===FAR){v=d[p]&65535|d[p+1]<<16;p+=2;}
        const w=a+v;a=b;b=w;out[i]=w;
      }
      if(p>d.length)throw damaged(n,o,d.length,"its ring runs past the page");
      if(!tags)return;
      for(let i=end,e=end+(n>>1),last=0;i<e;){
        const to=i+d[p++];if(!(to>i&&to<=e))throw damaged(n,o,d.length,`a run of ${to-i} tags where ${e-i} are left`);
        let v=d[p++];if(v===FAR){v=d[p]&65535|d[p+1]<<16;p+=2;}
        if(v)last+=v>0?v-1:v;
        const tag=v?last:-1;
        while(i<to)out[i++]=tag;
      }
      if(p>d.length)throw damaged(n,o,d.length,"its tags run past the page");
    }
    const keptRoom=[new Int32Array(1024),new Int32Array(1024)];
    function wordsFromBuf(d,o,n,tagged,tags=tagged,side=0){
      const need=n+(n>>1);
      if(keptRoom[side].length<need)keptRoom[side]=new Int32Array(2*need);
      readKeptBuf(d,o,n,tagged,keptRoom[side],0,tags);
      return keptRoom[side];
    }
    // The numbers a kept shape is made of, in an array the next call writes over.
    let keptOut=new Int16Array(4096);
    function packKept(ring,tags){
      const n=ring.length,most=4+3*n+(tags?4*tags.length:0);
      if(keptOut.length<most)keptOut=new Int16Array(2*most);
      const d=keptOut;let p=0;
      const wide=v=>{d[p++]=v;d[p++]=v>>16;},step=v=>{if(v>=-32767&&v<=32767)d[p++]=v;else{d[p++]=FAR;wide(v);}};
      wide(ring[0]);wide(ring[1]);
      for(let i=2;i<n;i++)step(ring[i]-ring[i-2]);
      if(tags)for(let i=0,last=0;i<tags.length;){
        const tag=tags[i],from=i;while(i<tags.length&&tags[i]===tag&&i-from<LONG_RUN)i++;
        d[p++]=i-from;
        if(tag<0)d[p++]=0;else{step(tag>=last?tag-last+1:tag-last);last=tag;}
      }
      return d.subarray(0,p);
    }
    class ShapeStore{
      constructor(cap=64,bufCap=2048){
        this.len=0;this.cap=cap;
        this.buf=new Int16Array(bufCap);this.bufUsed=0;this.deadBuf=0;
        this.data=null;
        this.off=new Uint32Array(cap);
        this.wlen=new Uint16Array(cap);
        this.plen=new Uint16Array(cap);
        this.flags=new Uint16Array(cap);
        this.boxes=new Int32Array(4*cap);
        this.longW=null;this.longP=null;this.farReach=null;this.rings=null;
        this.h1=null;this.h2=null;this.hValid=null;this.tagInfo=null;
        this.epoch=0;this.remote=false;this.storeToken=0;this.baseToken=0;this.pendingPatch=null;this.pendingSplice=null;
      }
      get length(){return this.len;}
      cls(k){return this.flags[k]>>>3;}
      sign(k){return (this.flags[k]&1)?-1:1;}
      tagged(k){return (this.flags[k]&2)!==0;}
      hatch(k){return (this.flags[k]&4)!==0;}
      ringWords(k){const w=this.wlen[k];return w===65535?this.longW.get(k):w;}
      packedWords(k){const p=this.plen[k];return p===65535?this.longP.get(k):p;}
      _growSlots(need){
        if(need<=this.cap)return;
        const cap=Math.max(need,this.cap+(this.cap>>1)+64);
        const grow=(a,T,m=1)=>{const b=new T(cap*m);b.set(a);return b;};
        this.off=grow(this.off,Uint32Array);this.wlen=grow(this.wlen,Uint16Array);
        this.plen=grow(this.plen,Uint16Array);this.flags=grow(this.flags,Uint16Array);
        this.boxes=grow(this.boxes,Int32Array,4);
        if(this.hValid){this.h1=grow(this.h1,Int32Array);this.h2=grow(this.h2,Int32Array);this.hValid=grow(this.hValid,Uint8Array);}
        this.cap=cap;
      }
      _allocBuf(n,tight=false){
        const need=this.bufUsed+n;
        if(need>this.buf.length){
          const grow=tight?Math.min(32768,Math.max(2048,this.buf.length>>4)):(this.buf.length>>1)+1024;
          const next=new Int16Array(Math.max(need,this.buf.length+grow));
          next.set(this.buf.subarray(0,this.bufUsed));
          this.buf=next;
        }
        const o=this.bufUsed;this.bufUsed=need;return o;
      }
      _writeMeta(k,o,n,pn,cls,sign,tagged,hatch,box,far){
        this.off[k]=o;
        if(n>=65535){this.wlen[k]=65535;(this.longW||=new Map()).set(k,n);}
        else{this.wlen[k]=n;this.longW?.delete(k);}
        if(pn>=65535){this.plen[k]=65535;(this.longP||=new Map()).set(k,pn);}
        else{this.plen[k]=pn;this.longP?.delete(k);}
        this.flags[k]=(cls<<3)|(sign<0?1:0)|(tagged?2:0)|(hatch?4:0);
        const bo=4*k;this.boxes[bo]=box[0];this.boxes[bo+1]=box[1];this.boxes[bo+2]=box[2];this.boxes[bo+3]=box[3];
        if(far!=null)(this.farReach||=new Map()).set(k,far);else this.farReach?.delete(k);
      }
      append(ring,tags,cls,sign,hatch,box,far=null){
        const k=this.len++;this._growSlots(this.len);
        const packed=packKept(ring,tags),pn=packed.length,o=this._allocBuf(pn);
        this.buf.set(packed,o);
        this._writeMeta(k,o,ring.length,pn,cls,sign,!!tags,!!hatch,box,far);
        return k;
      }
      set(k,ring,tags,cls,sign,hatch,box,far=null){
        this.deadBuf+=this.packedWords(k);
        if(this.deadBuf>this.bufUsed/2&&this.deadBuf>65536)this.compact();
        const packed=packKept(ring,tags),pn=packed.length,o=this._allocBuf(pn,true);
        this.buf.set(packed,o);
        this._writeMeta(k,o,ring.length,pn,cls,sign,!!tags,!!hatch,box,far);
        this.rings?.delete(k);if(this.hValid)this.hValid[k]=0;this.tagInfo?.delete(k);
      }
      copyFrom(src,sk){
        const k=this.len++;this._growSlots(this.len);
        const pn=src.packedWords(sk),so=src.off[sk],o=this._allocBuf(pn);
        this.buf.set(src.buf.subarray(so,so+pn),o);
        const sb=src.boxes,sbo=4*sk,bo=4*k;
        this.off[k]=o;
        const n=src.ringWords(sk);
        if(n>=65535){this.wlen[k]=65535;(this.longW||=new Map()).set(k,n);}else this.wlen[k]=n;
        if(pn>=65535){this.plen[k]=65535;(this.longP||=new Map()).set(k,pn);}else this.plen[k]=pn;
        this.flags[k]=src.flags[sk];
        this.boxes[bo]=sb[sbo];this.boxes[bo+1]=sb[sbo+1];this.boxes[bo+2]=sb[sbo+2];this.boxes[bo+3]=sb[sbo+3];
        const far=src.farReach?.get(sk);if(far!=null)(this.farReach||=new Map()).set(k,far);
        // The same words have the same hash and the same tags: what areaInputs remembers goes with them.
        if(src.hValid?.[sk]){
          if(!this.hValid){this.h1=new Int32Array(this.cap);this.h2=new Int32Array(this.cap);this.hValid=new Uint8Array(this.cap);}
          this.h1[k]=src.h1[sk];this.h2[k]=src.h2[sk];this.hValid[k]=1;
        }
        const ti=src.tagInfo?.get(sk);if(ti)(this.tagInfo||=new Map()).set(k,ti);
        return k;
      }
      trim(){
        if(this.buf&&this.bufUsed<this.buf.length)this.buf=this.buf.slice(0,this.bufUsed);
        if(this.len<this.cap){
          const n=this.len;this.cap=n;
          this.off=this.off.slice(0,n);this.wlen=this.wlen.slice(0,n);
          if(this.plen)this.plen=this.plen.slice(0,n);
          this.flags=this.flags.slice(0,n);
          if(this.boxes)this.boxes=this.boxes.slice(0,4*n);
          if(this.hValid){this.h1=this.h1.slice(0,n);this.h2=this.h2.slice(0,n);this.hValid=this.hValid.slice(0,n);}
        }
      }
      readInto(k,out,at,tags){
        const n=this.ringWords(k),tg=this.tagged(k);
        if(this.data){
          const o=this.off[k],end=o+n+(tags&&tg?n>>1:0);
          for(let i=o;i<end;)out[at++]=this.data[i++];
          return;
        }
        readKeptBuf(this.buf,this.off[k],n,tg,out,at,tags);
      }
      words(k,tags=this.tagged(k),side=0){
        const n=this.ringWords(k),tg=this.tagged(k),need=n+(n>>1);
        if(keptRoom[side].length<need)keptRoom[side]=new Int32Array(2*need);
        this.readInto(k,keptRoom[side],0,tags);
        return keptRoom[side];
      }
      ringTemp(k,side=0){
        const n=this.ringWords(k);
        if(this.data){const o=this.off[k];return this.data.subarray(o,o+n);}
        const hit=this.rings?.get(k);if(hit)return hit;
        if(n>KEEPS_RING)return this.ring(k);
        return this.words(k,false,side).subarray(0,n);
      }
      ring(k){
        const n=this.ringWords(k);
        if(this.data){const o=this.off[k];return this.data.subarray(o,o+n);}
        const hit=this.rings?.get(k);if(hit)return hit;
        const r=new Int32Array(n);readKeptBuf(this.buf,this.off[k],n,this.tagged(k),r,0,false);
        if(this.cls(k)<2||n>KEEPS_RING)(this.rings||=new Map()).set(k,r);
        return r;
      }
      tags(k){
        if(!this.tagged(k))return null;
        const n=this.ringWords(k);
        if(this.data){const e=this.off[k]+n;return this.data.subarray(e,e+(n>>1));}
        return this.words(k,true,0).slice(n,n+(n>>1));
      }
      box(k){
        if(this.boxes){const o=4*k;return [this.boxes[o],this.boxes[o+1],this.boxes[o+2],this.boxes[o+3]];}
        return boxOf(this.ringTemp(k,0));
      }
      view(k){return {cls:this.cls(k),sign:this.sign(k),tagged:this.tagged(k),hatch:this.hatch(k),ring:this.ring(k),tags:this.tags(k)};}
      bytes(){
        let b=(this.buf?.byteLength||0)+(this.data?.byteLength||0)+(this.off?.byteLength||0)+(this.wlen?.byteLength||0)+(this.plen?.byteLength||0)+(this.flags?.byteLength||0)+(this.boxes?.byteLength||0)+(this.h1?.byteLength||0)+(this.h2?.byteLength||0)+(this.hValid?.byteLength||0);
        if(this.rings)for(const r of this.rings.values())b+=r.byteLength;
        return b;
      }
      compact(){
        if(!this.buf||!this.deadBuf)return;
        let need=0;for(let k=0;k<this.len;k++)need+=this.packedWords(k);
        const next=new Int16Array(Math.max(need,64));let o=0;
        for(let k=0;k<this.len;k++){
          const pn=this.packedWords(k),so=this.off[k];
          next.set(this.buf.subarray(so,so+pn),o);
          this.off[k]=o;o+=pn;
        }
        this.buf=next;this.bufUsed=o;this.deadBuf=0;this.epoch++;
      }
      // Drop packed geometry from the refill worker once a snap-rounded solve worker owns it.
      // Only `flags` (2 B/shape) and `farReach` remain for O(1) mend/splice validation.
      detach(){
        if(this.remote)return;
        // Bytes held remotely on the solve worker (no boxes column: plan.boxes owns them there).
        this.remoteBytes=(this.bufUsed<<1)+this.len*10;
        this.buf=null;this.data=null;this.off=null;this.wlen=null;this.plen=null;this.boxes=null;
        this.longW=null;this.longP=null;this.rings=null;
        this.h1=null;this.h2=null;this.hValid=null;this.tagInfo=null;
        this.bufUsed=0;this.deadBuf=0;
        if(this.flags&&this.flags.length>this.len)this.flags=this.flags.slice(0,this.len);
        this.cap=this.len;this.remote=true;this.baseToken=this.storeToken;
      }
      setRemote(k,ring,tags,cls,sign,hatch,box,far=null){
        this.flags[k]=(cls<<3)|(sign<0?1:0)|(tags?2:0)|(hatch?4:0);
        if(far!=null)(this.farReach||=new Map()).set(k,far);else this.farReach?.delete(k);
        let p=this.pendingPatch;
        if(!p)p=this.pendingPatch={indices:[],delta:new ShapeStore(8,512)};
        p.indices.push(k);
        p.delta.append(ring,tags,cls,sign,hatch,box,null);
      }
      toFullWire(token=this.storeToken){
        const n=this.len,buf=this.buf.slice(0,this.bufUsed),off=this.off.slice(0,n),wlen=this.wlen.slice(0,n),
          plen=this.plen.slice(0,n),flags=this.flags.slice(0,n);
        const wire={token,len:n,bufUsed:this.bufUsed,buf,off,wlen,plen,flags,
          longW:this.longW?[...this.longW]:null,longP:this.longP?[...this.longP]:null};
        const transfer=[buf.buffer,off.buffer,wlen.buffer,plen.buffer,flags.buffer];
        return {wire,transfer};
      }
      takePatchWire(nextToken){
        const p=this.pendingPatch,baseToken=this.baseToken||this.storeToken;
        this.pendingPatch=null;
        const indices=Uint32Array.from(p.indices);
        const {wire:delta,transfer}=p.delta.toFullWire(nextToken);
        transfer.push(indices.buffer);
        this.baseToken=nextToken;this.storeToken=nextToken;
        return {wire:{baseToken,token:nextToken,indices,delta},transfer};
      }
      takeSpliceWire(){
        const sp=this.pendingSplice,baseToken=this.baseToken,token=this.storeToken;
        this.pendingSplice=null;
        const ops=sp.ops,{wire:delta,transfer}=sp.delta.toFullWire(token);
        transfer.push(ops.buffer);
        this.baseToken=token;
        return {wire:{baseToken,token,len:this.len,ops,delta},transfer};
      }
      applyPatch(m){
        const ind=m.indices,d=m.delta;
        if(this.deadBuf>this.bufUsed/2&&this.deadBuf>65536)this.compact();
        const dlW=d.longW?new Map(d.longW):null,dlP=d.longP?new Map(d.longP):null;
        for(let q=0;q<ind.length;q++){
          const k=ind[q],pn=d.plen[q]===65535?dlP.get(q):d.plen[q],n=d.wlen[q]===65535?dlW.get(q):d.wlen[q];
          const oldPn=this.packedWords(k),so=d.off[q];
          let o;
          if(pn<=oldPn){o=this.off[k];this.deadBuf+=oldPn-pn;}
          else{this.deadBuf+=oldPn;o=this._allocBuf(pn,true);this.off[k]=o;}
          this.buf.set(d.buf.subarray(so,so+pn),o);
          if(n>=65535){this.wlen[k]=65535;(this.longW||=new Map()).set(k,n);}else{this.wlen[k]=n;this.longW?.delete(k);}
          if(pn>=65535){this.plen[k]=65535;(this.longP||=new Map()).set(k,pn);}else{this.plen[k]=pn;this.longP?.delete(k);}
          this.flags[k]=d.flags[q];
          this.rings?.delete(k);
        }
        this.storeToken=m.token;
      }
      applySplice(m){
        const ops=m.ops,d=m.delta,N=m.len;
        const dlW=d.longW?new Map(d.longW):null,dlP=d.longP?new Map(d.longP):null;
        let needBuf=0;
        for(let q=0;q<ops.length;q+=2){
          const src=ops[q],cnt=ops[q+1];
          if(src>=0){for(let j=0;j<cnt;j++)needBuf+=this.packedWords(src+j);}
          else{const b=~src;for(let j=0;j<cnt;j++){const p=d.plen[b+j];needBuf+=p===65535?dlP.get(b+j):p;}}
        }
        const next=Object.create(ShapeStore.prototype);
        next.len=N;next.cap=N;next.buf=new Int16Array(Math.max(needBuf,64));next.bufUsed=0;next.deadBuf=0;next.data=null;
        next.off=new Uint32Array(N);next.wlen=new Uint16Array(N);next.plen=new Uint16Array(N);next.flags=new Uint16Array(N);
        next.boxes=null;next.longW=null;next.longP=null;next.farReach=null;next.rings=null;
        next.h1=null;next.h2=null;next.hValid=null;next.tagInfo=null;
        next.epoch=0;next.remote=false;next.storeToken=m.token;next.baseToken=m.token;next.pendingPatch=null;next.pendingSplice=null;
        const nb=next.buf,no=next.off,nw=next.wlen,np=next.plen,nf=next.flags;
        let k=0,bo=0;
        for(let q=0;q<ops.length;q+=2){
          const src=ops[q],cnt=ops[q+1];
          if(src>=0){
            for(let j=0;j<cnt;j++){
              const sk=src+j,pn=this.packedWords(sk),so=this.off[sk],rn=this.ringWords(sk);
              nb.set(this.buf.subarray(so,so+pn),bo);
              no[k]=bo;bo+=pn;
              if(rn>=65535){nw[k]=65535;(next.longW||=new Map()).set(k,rn);}else nw[k]=rn;
              if(pn>=65535){np[k]=65535;(next.longP||=new Map()).set(k,pn);}else np[k]=pn;
              nf[k]=this.flags[sk];
              k++;
            }
          }else{
            const b=~src;
            for(let j=0;j<cnt;j++){
              const dk=b+j,pn=d.plen[dk]===65535?dlP.get(dk):d.plen[dk],so=d.off[dk],rn=d.wlen[dk]===65535?dlW.get(dk):d.wlen[dk];
              nb.set(d.buf.subarray(so,so+pn),bo);
              no[k]=bo;bo+=pn;
              if(rn>=65535){nw[k]=65535;(next.longW||=new Map()).set(k,rn);}else nw[k]=rn;
              if(pn>=65535){np[k]=65535;(next.longP||=new Map()).set(k,pn);}else np[k]=pn;
              nf[k]=d.flags[dk];
              k++;
            }
          }
        }
        next.bufUsed=bo;
        return next;
      }
      static fromWire(w){
        const s=Object.create(ShapeStore.prototype);
        s.len=w.len;s.cap=w.len;s.buf=w.buf;s.bufUsed=w.bufUsed;s.deadBuf=0;s.data=null;
        s.off=w.off;s.wlen=w.wlen;s.plen=w.plen;s.flags=w.flags;s.boxes=null;
        s.longW=w.longW?new Map(w.longW):null;s.longP=w.longP?new Map(w.longP):null;
        s.farReach=null;s.rings=null;s.h1=null;s.h2=null;s.hValid=null;s.tagInfo=null;
        s.epoch=0;s.remote=false;s.storeToken=w.token;s.baseToken=w.token;s.pendingPatch=null;s.pendingSplice=null;
        return s;
      }
      static makeRemote(cap,baseToken,token,remoteBytes=0){
        const s=Object.create(ShapeStore.prototype);
        s.len=0;s.cap=cap;s.buf=null;s.bufUsed=0;s.deadBuf=0;s.data=null;
        s.off=null;s.wlen=null;s.plen=null;s.flags=new Uint16Array(cap);s.boxes=null;
        s.longW=null;s.longP=null;s.farReach=null;s.rings=null;
        s.h1=null;s.h2=null;s.hValid=null;s.tagInfo=null;
        s.epoch=0;s.remote=true;s.remoteBytes=remoteBytes;s.storeToken=token;s.baseToken=baseToken;s.pendingPatch=null;s.pendingSplice=null;
        return s;
      }
      *[Symbol.iterator](){for(let k=0;k<this.len;k++)yield this.view(k);}
      static fromPacked(p){
        const s=Object.create(ShapeStore.prototype),n=p.nShapes;
        s.len=n;s.cap=n;s.buf=null;s.bufUsed=0;s.deadBuf=0;s.data=p.data;
        s.off=new Uint32Array(n);s.wlen=new Uint16Array(n);s.plen=null;s.flags=new Uint16Array(n);
        s.boxes=null;s.longW=null;s.longP=null;s.farReach=null;s.rings=null;
        s.h1=null;s.h2=null;s.hValid=null;s.tagInfo=null;s.epoch=0;
        s.remote=false;s.storeToken=0;s.baseToken=0;s.pendingPatch=null;s.pendingSplice=null;
        const head=p.head;let o=0,h=0;
        for(let k=0;k<n;k++){
          const cls=head[h++],sign=head[h++],nr=head[h++],nt=head[h++];
          s.off[k]=o;
          if(nr>=65535){s.wlen[k]=65535;(s.longW||=new Map()).set(k,nr);}else s.wlen[k]=nr;
          s.flags[k]=(cls<<3)|(sign<0?1:0)|(nt>=0?2:0);
          o+=nr+Math.max(0,nt);
        }
        return s;
      }
    }
    const ringOf=s=>s.ring;
    function unpackLazy(p){
      const {packed,nShapes,nAnchors,head,data,...rest}=p,shapes=ShapeStore.fromPacked(p),anchors=new Array(nAnchors);
      let o=0,h=4*nShapes;
      for(let k=0;k<nShapes;k++){const nr=head[4*k+2],nt=head[4*k+3];o+=nr+Math.max(0,nt);}
      for(let k=0;k<nAnchors;k++){const n=head[h++];anchors[k]=data.subarray(o,o+n);o+=n;}
      return {...rest,shapes,anchors};
    }
    function unpack(p){
      const {packed,nShapes,nAnchors,head,data,...rest}=p,shapes=new Array(nShapes),anchors=new Array(nAnchors);
      spans(p,(d,from,end,cls,sign,k,nt)=>{shapes[k]={cls,ring:d.subarray(from,end),sign,tags:nt>=0?d.subarray(end,end+nt):null};},
        (d,from,end,k)=>{anchors[k]=d.subarray(from,end);});
      return {...rest,shapes,anchors};
    }
    // Union-find over 0..n-1 (path halving; the smaller index is the root): the tile stitch's seams
    // (PourTiles) and the area patch's components (areaRegion, areaChanges) share it.
    function unionFind(n){
      const parent=new Int32Array(n);for(let i=0;i<n;i++)parent[i]=i;
      const find=x=>{while(parent[x]!==x){parent[x]=parent[parent[x]];x=parent[x];}return x;};
      const join=(a,b)=>{a=find(a);b=find(b);if(a!==b)parent[a<b?b:a]=a<b?a:b;};
      return {find,join};
    }
    function releaseScratch(){
      winRowsBuf=new Int32Array(0);scatterBuf=new Int32Array(0);packScratch=new Int32Array(0);
      keptRoom[0]=new Int32Array(1024);keptRoom[1]=new Int32Array(1024);keptOut=new Int16Array(4096);
    }
    return {winSegment,keptSolve,islandTest,pointIn,exteriorAt,ringEdit,clipMember,keptRows,unpackRows,edgePieces,piecesMeet,stuckWitness,unionFind,partitionSteps,solvePiece,componentSteps,windowPatch,shapeDigests,findWitnesses,ordinaryWitness,orient,edgeList,planarize,merge,classify,classifyRays,trace,simplify,area2,boxOf,pointInRing,islands,overlayRings,overlayInt,segmentsTouch,touches,pourInside,solve,solveSteps,keep,keepSolved,canonical,pack,unpack,spans,ringWords,ringOf,ShapeStore,packKept,readKeptBuf,wordsFromBuf,releaseScratch,convolution,boxSlit,shapeIslands};
  }
  // ------------------------------------------------------- tiled repour
  // PourTiles keeps each pour as a grid of square tiles in the pour's integer
  // frame (the same frame as a full pour). A tile holds the copper of the
  // overlay of the shapes that reach it, clipped to the tile by an obstacle
  // frame, solved with the same core (CORE.solve, so the WebAssembly core when
  // it is loaded). An edit dirties the tiles that the old or new shapes of the
  // changed items reach; only those are solved again. Islands are global, so
  // the pieces are stitched with a union-find over the tile seams: two pieces
  // in neighbouring tiles are one island when their boundaries share a seam
  // interval of positive length. Each island then gets the full pour's tests
  // (dead copper, minimum area, minimum size). Earlier pours on the layer
  // enter a tile as the offset of their copper near it (the union of their
  // kept pieces in the tiles around), so a later pour follows an earlier one.
  //
  // Geometry matches a full pour within one integer unit (10 nm at full
  // resolution): a tile seam splits edges at points rounded to the grid, as
  // the overlay rounds every crossing. tests/pour-tiles.cjs measures the XOR.
  // Like PourCore it refers to no outer binding: the tile worker is built from
  // its source text, with PourCore and offsetRing passed in.
  function PourTiles(core,offsetRing){
    const SAFE=2e-5,now=()=>globalThis.performance?.now?.()??Date.now();
    const sessions=new Map();let order=[],lastComponents=new WeakMap();
    const area2=core.area2,boxOf=core.boxOf;
    // A session's shapes are rows of one table (s.I, W words a row: class, sign, the pack its ring is in,
    // the ring's first word and length there, its box, the next row of its key), with flags (s.F: dead,
    // global, anchor). A board's pours hold some hundred thousand shapes: a row each, not an object, a
    // box array and a view each. A ring is read from its pack's data (one buffer a pack, not a copy;
    // nothing writes a pack's data after it is built, packJob) as a view made where a solve needs it
    // (and kept for the rows of tiles an edit solved again: shapeOf).
    // Rows of removed shapes stay until they outnumber the live ones; then the table is compacted.
    // pack: {keys:[string], shapes:Int32Array [key,cls,sign,off,len]*, anchors:Int32Array [key,off,len]*, data:Int32Array}
    const W=10,CLS=0,SIGN=1,SRC=2,OFF=3,LEN=4,BOX=5,NEXT=9,DEAD=1,GLOBAL=2,ANCHOR=4;
    // The table grows by an eighth (an edit adds a few rows); a session's first build leaves no spare rows.
    function grow(s){
      const cap=s.cap+Math.max(1024,s.cap>>3),I=new Int32Array(cap*W),F=new Uint8Array(cap);
      I.set(s.I);F.set(s.F);s.I=I;s.F=F;s.cap=cap;
    }
    function tileBox(s,t){const c=t%s.cols,r=(t-c)/s.cols,x=s.gx0+c*s.TS,y=s.gy0+r*s.TS;return [x,y,x+s.TS,y+s.TS];}
    function range(s,b){
      const c0=Math.max(0,Math.floor((b[0]-s.gx0)/s.TS)),c1=Math.min(s.cols-1,Math.floor((b[2]-s.gx0)/s.TS));
      const r0=Math.max(0,Math.floor((b[1]-s.gy0)/s.TS)),r1=Math.min(s.rows-1,Math.floor((b[3]-s.gy0)/s.TS));
      return c0>c1||r0>r1?null:[c0,c1,r0,r1];
    }
    function eachTile(s,b,fn){const q=range(s,b);if(!q)return;for(let r=q[2];r<=q[3];r++)for(let c=q[0];c<=q[1];c++)fn(r*s.cols+c);}
    const BIG=64;
    const rowBox=(s,i)=>{const o=i*W+BOX;return [s.I[o],s.I[o+1],s.I[o+2],s.I[o+3]];};
    const rowRing=(s,i)=>{const o=i*W;return s.packs[s.I[o+SRC]].subarray(s.I[o+OFF],s.I[o+OFF]+s.I[o+LEN]);};
    function addShape(s,key,cls,sign,src,off,len,anchor){
      if(s.n===s.cap)grow(s);
      const i=s.n++,I=s.I,o=i*W,data=s.packs[src];
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(let k=off;k<off+len;k+=2){const x=data[k],y=data[k+1];if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
      I[o+CLS]=cls;I[o+SIGN]=sign;I[o+SRC]=src;I[o+OFF]=off;I[o+LEN]=len;I[o+BOX]=x0;I[o+BOX+1]=y0;I[o+BOX+2]=x1;I[o+BOX+3]=y1;
      const head=s.byKey.get(key);I[o+NEXT]=head===undefined?-1:head;s.byKey.set(key,i);
      s.F[i]=anchor?ANCHOR:0;
      const q=range(s,[x0-1,y0-1,x1+1,y1+1]);if(!q)return;
      const list=anchor?s.cellAnchors:s.cellShapes;
      if(!anchor&&(q[1]-q[0]+1)*(q[3]-q[2]+1)>BIG){s.global.add(i);s.F[i]|=GLOBAL;}
      else for(let r=q[2];r<=q[3];r++)for(let c=q[0];c<=q[1];c++){const t=r*s.cols+c;(list[t]||(list[t]=[])).push(i);}
      for(let r=q[2];r<=q[3];r++)for(let c=q[0];c<=q[1];c++)s.dirty.add(r*s.cols+c);
    }
    function addPack(s,pack){
      const {keys,shapes,anchors,data}=pack,src=s.packs.length;s.packs.push(data);
      for(let i=0;i<shapes.length;i+=5)addShape(s,keys[shapes[i]],shapes[i+1],shapes[i+2],src,shapes[i+3],shapes[i+4],false);
      for(let i=0;i<anchors.length;i+=3)addShape(s,keys[anchors[i]],0,0,src,anchors[i+1],anchors[i+2],true);
    }
    function removeKey(s,key){
      const head=s.byKey.get(key);if(head===undefined)return;s.byKey.delete(key);
      for(let i=head;i>=0;i=s.I[i*W+NEXT]){
        s.F[i]|=DEAD;s.dead++;s.obj[i]=undefined;if(s.F[i]&GLOBAL)s.global.delete(i);
        const o=i*W+BOX;eachTile(s,[s.I[o]-1,s.I[o+1]-1,s.I[o+2]+1,s.I[o+3]+1],t=>s.dirty.add(t));
      }
    }
    // The live rows in their order, their rings in one new pack; every list keeps its order.
    function compact(s){
      const at=new Int32Array(s.n).fill(-1);let n=0,words=0;
      for(let i=0;i<s.n;i++)if(!(s.F[i]&DEAD)){at[i]=n++;words+=s.I[i*W+LEN];}
      const I=new Int32Array(n*W),F=new Uint8Array(n),data=new Int32Array(words);let w=0;
      for(let i=0;i<s.n;i++){
        const j=at[i];if(j<0)continue;
        const o=i*W,p=j*W,len=s.I[o+LEN],off=s.I[o+OFF];
        data.set(s.packs[s.I[o+SRC]].subarray(off,off+len),w);
        for(let k=0;k<W;k++)I[p+k]=s.I[o+k];
        I[p+SRC]=0;I[p+OFF]=w;I[p+NEXT]=s.I[o+NEXT]<0?-1:at[s.I[o+NEXT]];F[j]=s.F[i];w+=len;
      }
      for(const [key,i] of s.byKey)s.byKey.set(key,at[i]);
      const lists=l=>{for(let t=0;t<l.length;t++){const c=l[t];if(!c)continue;let k=0;for(const i of c)if(at[i]>=0)c[k++]=at[i];c.length=k;if(!k)l[t]=undefined;}};
      lists(s.cellShapes);lists(s.cellAnchors);
      s.global=new Set([...s.global].map(i=>at[i]));
      // A kept object's ring is a view of the pack it came from: it is made again from the new one.
      s.obj=[];s.held=new Set();s.used=new Set();
      s.I=I;s.F=F;s.cap=n;s.n=n;s.dead=0;s.packs=[data];
    }
    // init: a pour's full keyed shape set and its frame and settings.
    function init(p){
      const s={id:p.id,layer:p.layer,net:p.net,S:p.S,ox:p.ox,oy:p.oy,tol:p.tol,K:p.K,hasBoard:p.hasBoard,removeDead:p.removeDead,
        minArea:p.minArea,minSize:p.minSize,earlier:p.earlier||[],gx0:p.gx0,gy0:p.gy0,TS:p.TS,cols:p.cols,rows:p.rows,
        I:new Int32Array(0),F:new Uint8Array(0),cap:0,n:0,dead:0,packs:[],obj:[],held:new Set(),used:new Set(),
        byKey:new Map(),global:new Set(),cellShapes:[],cellAnchors:[],tiles:new Array(p.cols*p.rows).fill(null),dirty:new Set(),changed:new Set(),kept:null,stats:{},epoch:0,offsetCache:new Map()};
      sessions.set(s.id,s);
      addPack(s,p.pack);
      s.I=s.I.slice(0,s.n*W);s.F=s.F.slice(0,s.n);s.cap=s.n;
      for(let t=0;t<s.cols*s.rows;t++)s.dirty.add(t);
      return s;
    }
    // A tile's pieces: T {n, d: Int32Array, m: Float64Array}. d holds, after n+1 offsets, a block a piece:
    // the outer ring's length, the hole count and each hole's length, the lengths of the four seam
    // interval lists [left, right, bottom, top], those lists, the outer ring, the holes. m holds
    // M numbers a piece: its area, box, kept and linked.
    const M=7,AREA=0,MBOX=1,KEPT=5,LINKED=6;
    const holeCount=(T,k)=>T.d[T.d[k]+1];
    const sidesAt=(T,k)=>T.d[k]+2+holeCount(T,k);
    function sideRange(T,k,j){const h=sidesAt(T,k);let o=h+4;for(let q=0;q<j;q++)o+=T.d[h+q];return [o,o+T.d[h+j]];}
    function ringsOf(T,k){
      const d=T.d,o=d[k],nh=d[o+1],h=o+2+nh;let at=h+4+d[h]+d[h+1]+d[h+2]+d[h+3];
      const ring=d.subarray(at,at+d[o]);at+=d[o];const holes=[];
      for(let q=0;q<nh;q++){const len=d[o+2+q];holes.push(d.subarray(at,at+len));at+=len;}
      return {ring,holes};
    }
    // Measure each island's outer ring while finding its seam intervals.
    function tilePieces(islands,b){
      const n=islands.length;if(!n)return null;
      const m=new Float64Array(n*M),blocks=[];let words=n+1;
      for(let k=0;k<n;k++){
        const isl=islands[k],ring=isl.ring,sides=[[],[],[],[]],nv=ring.length>>1;
        let area=0,x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        for(let i=0,j=nv-1;i<nv;j=i++){
          const ax=ring[2*j],ay=ring[2*j+1],bx=ring[2*i],by=ring[2*i+1];
          area+=ax*by-bx*ay;
          if(bx<x0)x0=bx;if(by<y0)y0=by;if(bx>x1)x1=bx;if(by>y1)y1=by;
          if(ax===bx&&ay!==by){const q=ax===b[0]?0:ax===b[2]?1:-1;if(q>=0)sides[q].push(Math.min(ay,by),Math.max(ay,by));}
          else if(ay===by&&ax!==bx){const q=ay===b[1]?2:ay===b[3]?3:-1;if(q>=0)sides[q].push(Math.min(ax,bx),Math.max(ax,bx));}
        }
        for(const h of isl.holes)area+=area2(h.ring);
        const o=k*M;m[o+AREA]=area/2;m[o+MBOX]=x0;m[o+MBOX+1]=y0;m[o+MBOX+2]=x1;m[o+MBOX+3]=y1;m[o+KEPT]=1;m[o+LINKED]=isl.links.length>0?1:0;
        blocks.push(sides);
        words+=2+isl.holes.length+4+sides[0].length+sides[1].length+sides[2].length+sides[3].length+ring.length;
        for(const h of isl.holes)words+=h.ring.length;
      }
      const d=new Int32Array(words);let w=n+1;
      for(let k=0;k<n;k++){
        const isl=islands[k],sides=blocks[k];d[k]=w;
        d[w++]=isl.ring.length;d[w++]=isl.holes.length;for(const h of isl.holes)d[w++]=h.ring.length;
        for(const l of sides)d[w++]=l.length;
        for(const l of sides)for(const v of l)d[w++]=v;
        d.set(isl.ring,w);w+=isl.ring.length;
        for(const h of isl.holes){d.set(h.ring,w);w+=h.ring.length;}
      }
      d[n]=w;
      return {n,d,m};
    }
    // Rings of an earlier pour's copper near box (mm), offset by its clearance, in s's frame.
    function earlierRings(s,A,e,bmm){
      const reach=e.c+SAFE+2*s.tol+2/s.S,q=[bmm[0]-reach,bmm[1]-reach,bmm[2]+reach,bmm[3]+reach];
      const qa=[Math.floor((q[0]-A.ox)*A.S)-1,Math.floor((q[1]-A.oy)*A.S)-1,Math.ceil((q[2]-A.ox)*A.S)+1,Math.ceil((q[3]-A.oy)*A.S)+1];
      // The offset copper of a range of A's tiles is shared by every tile of s (and of other
      // later pours) that asks for the same range while A is unchanged (A.epoch).
      const rq=range(A,qa);if(!rq)return [];
      const ck=A.epoch+":"+qa.join(",")+":"+e.c+":"+s.tol;
      let mm=A.offsetCache.get(ck);
      if(!mm){const t0=now();mm=offsetUnion(A,qa,e.c,s.tol);s.stats.tUnion=(s.stats.tUnion||0)+now()-t0;s.stats.unions=(s.stats.unions||0)+1;if(A.offsetCache.size>4096)A.offsetCache.clear();A.offsetCache.set(ck,mm);}
      const out=[];
      for(const f of mm){
        const rb=f.box;if(rb[0]>bmm[2]||rb[2]<bmm[0]||rb[1]>bmm[3]||rb[3]<bmm[1])continue;
        const ring=[];
        for(let i=0;i<f.length;i+=2){const x=Math.round((f[i]-s.ox)*s.S),y=Math.round((f[i+1]-s.oy)*s.S),k=ring.length;if(k&&ring[k-2]===x&&ring[k-1]===y)continue;ring.push(x,y);}
        while(ring.length>=4&&ring[0]===ring[ring.length-2]&&ring[1]===ring[ring.length-1])ring.length-=2;
        if(ring.length<6||!area2(ring))continue;
        out.push(Int32Array.from(ring));
      }
      return out;
    }
    // A's kept copper over a range of its tiles, unioned, offset by c (+SAFE) in mm.
    function offsetUnion(A,qa,c,tol){
      const input=[];
      eachTile(A,qa,t=>{const T=A.tiles[t];if(!T)return;for(let k=0;k<T.n;k++){if(!T.m[k*M+KEPT])continue;const {ring,holes}=ringsOf(T,k);input.push({cls:0,ring,sign:1});for(const h of holes)input.push({cls:0,ring:h,sign:1});}});
      if(!input.length)return [];
      // Clipped to the query box first: a boundary made by the clip is at least the reach away
      // from the tile, and an offset only grows outwards, so it never reaches the tile.
      let bx0=qa[0],by0=qa[1],bx1=qa[2],by1=qa[3];
      for(const x of input){const b=boxOf(x.ring);if(b[0]<bx0)bx0=b[0];if(b[1]<by0)by0=b[1];if(b[2]>bx1)bx1=b[2];if(b[3]>by1)by1=b[3];}
      input.push({cls:2,ring:Int32Array.of(bx0-2,by0-2,bx1+2,by0-2,bx1+2,by1+2,bx0-2,by1+2),sign:1},{cls:2,ring:Int32Array.of(qa[0],qa[1],qa[2],qa[1],qa[2],qa[3],qa[0],qa[3]),sign:-1});
      const union=core.solve({shapes:input,K:6,hasBoard:false,anchors:[],removeDead:false,minArea:0,minSize:0}).islands;
      const d=c+(c>0?Math.max(SAFE,1.5/A.S):0),out=[],toMm=r=>{const f=new Array(r.length);for(let i=0;i<r.length;i+=2){f[i]=r[i]/A.S+A.ox;f[i+1]=r[i+1]/A.S+A.oy;}return f;};
      for(const isl of union)for(const r of [isl.ring,...isl.holes.map(h=>h.ring)]){
        const off=offsetRing(toMm(r),d,tol,null);if(!off)continue;
        off.box=boxOf(off);out.push(off);
      }
      return out;
    }
    // A shape far larger than the tile, as the tile needs it: on each side of the tile's box (grown by
    // THIN_MARGIN), a run of vertices beyond that side keeps its first and last vertex. The edges
    // that enter the box are the shape's own (a seam crossing is the same point in both tiles), the
    // ones made lie beyond the side, and no winding inside the box changes. A pour outline, a long
    // track or a plane boundary then costs a tile the vertices near it, not all of them.
    const THIN_MIN=24,THIN_MARGIN=64;
    function thinned(e,b){
      const ring=e.ring,q=e.box,x0=b[0]-THIN_MARGIN,y0=b[1]-THIN_MARGIN,x1=b[2]+THIN_MARGIN,y1=b[3]+THIN_MARGIN;
      if(ring.length<THIN_MIN||(q[0]>=x0&&q[1]>=y0&&q[2]<=x1&&q[3]<=y1))return e;
      const lim=[x0,y0,x1,y1];
      let P=ring;
      for(let side=0;side<4;side++){
        const n=P.length>>1;if(n<4)break;
        const axis=side&1,v=lim[side],lower=side<2;
        let out=null;
        for(let i=0;i<n;i++){
          const c=P[2*i+axis],h=P[2*((i+n-1)%n)+axis],j=P[2*((i+1)%n)+axis];
          if(lower?c<v&&h<v&&j<v:c>v&&h>v&&j>v){if(!out){out=[];for(let k=0;k<2*i;k++)out.push(P[k]);}continue;}
          if(out)out.push(P[2*i],P[2*i+1]);
        }
        if(out)P=out;
      }
      if(P===ring)return e;
      if(P.length<6)return null;
      const thin=Int32Array.from(P);
      return {cls:e.cls,sign:e.sign,ring:thin,box:boxOf(thin)};
    }
    // The shape a row gives a solve. The component cache of the solves (core.solve: by its first shape,
    // by identity) finds a component again only through the same objects, so a row solved with the cache
    // keeps its object (s.obj) as long as the cache keeps the components of the last run: a row no
    // tile of that run read loses it (releaseUnused). A cold fill, which seeds no cache, keeps none.
    function shapeOf(s,i,keep){
      let e=s.obj[i];
      if(!e){const o=i*W;e={cls:s.I[o+CLS],sign:s.I[o+SIGN],ring:rowRing(s,i),box:rowBox(s,i)};if(keep)s.obj[i]=e;}
      if(keep)s.used.add(i);
      return e;
    }
    // After a run that solved tiles, the cache holds only that run's components: the objects of rows it
    // did not read could never find theirs again.
    function releaseUnused(){
      for(const s of sessions.values()){
        for(const i of s.held)if(!s.used.has(i))s.obj[i]=undefined;
        s.held=s.used;s.used=new Set();
      }
    }
    function solveTile(s,t,cache){
      const b=tileBox(s,t),shapes=[],I=s.I,F=s.F,keep=!!cache;let bx0=b[0],by0=b[1],bx1=b[2],by1=b[3],outline=false;
      const take=i=>{
        const o=i*W+BOX;if(I[o+2]<b[0]||I[o]>b[2]||I[o+3]<b[1]||I[o+1]>b[3])return;
        const cls=I[i*W+CLS],e=thinned(shapeOf(s,i,keep),b);if(!e)return;
        const q=e.box;
        shapes.push(e);if(cls===0)outline=true;
        if(q[0]<bx0)bx0=q[0];if(q[1]<by0)by0=q[1];if(q[2]>bx1)bx1=q[2];if(q[3]>by1)by1=q[3];
      };
      for(const i of s.global)take(i);
      const cell=s.cellShapes[t];
      if(cell){let w=0;for(const i of cell)if(!(F[i]&DEAD)){cell[w++]=i;take(i);}cell.length=w;}
      if(!outline)return null;
      const bmm=[b[0]/s.S+s.ox,b[1]/s.S+s.oy,b[2]/s.S+s.ox,b[3]/s.S+s.oy],anchors=[];
      let otherIdx=0;
      s.earlier.forEach(e=>{
        const A=sessions.get(e.id);
        if(e.sameNet){
          if(A)for(const ring of earlierRings(s,A,e,bmm)){
            if(area2(ring)<=0)continue;
            const q=boxOf(ring);if(q[2]<b[0]||q[0]>b[2]||q[3]<b[1]||q[1]>b[3])continue;
            anchors.push(ring);
          }
          return;
        }
        const cls=6+otherIdx++;
        if(!A)return;
        for(const ring of earlierRings(s,A,e,bmm)){
          const q=boxOf(ring);if(q[2]<b[0]||q[0]>b[2]||q[3]<b[1]||q[1]>b[3])continue;
          shapes.push({cls,ring,sign:1});
          if(q[0]<bx0)bx0=q[0];if(q[1]<by0)by0=q[1];if(q[2]>bx1)bx1=q[2];if(q[3]>by1)by1=q[3];
        }
      });
      // The clip frame comes last, so every crossing on a seam is computed on the shape's edge
      // (the same point for both tiles of the seam).
      shapes.push({cls:2,ring:Int32Array.of(bx0-2,by0-2,bx1+2,by0-2,bx1+2,by1+2,bx0-2,by1+2),sign:1});
      shapes.push({cls:2,ring:Int32Array.of(b[0],b[1],b[2],b[1],b[2],b[3],b[0],b[3]),sign:-1});
      const ac=s.cellAnchors[t];
      if(ac){let w=0;for(const i of ac)if(!(F[i]&DEAD)){ac[w++]=i;const o=i*W+BOX;if(I[o]<=b[2]&&I[o+2]>=b[0]&&I[o+1]<=b[3]&&I[o+3]>=b[1])anchors.push(shapeOf(s,i,keep).ring);}ac.length=w;}
      const r=core.solve({shapes,K:s.K,hasBoard:s.hasBoard,anchors,removeDead:false,minArea:0,minSize:0},cache);
      s.stats.edges=(s.stats.edges||0)+(r.stats.edges||0);s.stats.shapes=(s.stats.shapes||0)+shapes.length;
      return tilePieces(r.islands,b);
    }
    function overlaps(a,i0,i1,b,j0,j1){
      for(let i=i0;i<i1;i+=2)for(let j=j0;j<j1;j+=2)if(Math.min(a[i+1],b[j+1])>Math.max(a[i],b[j]))return true;
      return false;
    }
    // An edit inside a tile often leaves its connections to every neighbor intact.
    // Reuse the previous island labels only when each keep test has the same outcome
    // for any connected neighbors. A piece wide enough on its own already passes the size test.
    function reuseIslands(s,before,after){
      if(!before||!after)return before===after;
      if(before.n!==after.n)return false;
      const A=before.m,B=after.m,large=(m,o)=>m[o+MBOX+2]-m[o+MBOX]>=s.minSize||m[o+MBOX+3]-m[o+MBOX+1]>=s.minSize;
      for(let k=0;k<after.n;k++){
        const o=k*M;
        if((s.removeDead&&A[o+LINKED]!==B[o+LINKED])||(s.minArea>0&&A[o+AREA]!==B[o+AREA]))return false;
        if(s.minSize>0&&!(large(A,o)&&large(B,o))&&(A[o+MBOX]!==B[o+MBOX]||A[o+MBOX+1]!==B[o+MBOX+1]||A[o+MBOX+2]!==B[o+MBOX+2]||A[o+MBOX+3]!==B[o+MBOX+3]))return false;
        for(let j=0;j<4;j++){
          const [a0,a1]=sideRange(before,k,j),[b0,b1]=sideRange(after,k,j);
          if(a1-a0!==b1-b0)return false;
          for(let q=0;q<a1-a0;q++)if(before.d[a0+q]!==after.d[b0+q])return false;
        }
      }
      for(let k=0;k<after.n;k++)B[k*M+KEPT]=A[k*M+KEPT];
      return true;
    }
    // Join every overlapping open interval pair between side aSide of tile A and bSide of tile B.
    // Fast direct check for small seams; O((I_A + I_B) log(I_A + I_B) + K) sweep for dense seams.
    function joinSeam(A,aSide,aBase,B,bSide,bBase,join){
      let na=0,nb=0;
      for(let k=0;k<A.n;k++){const [s0,s1]=sideRange(A,k,aSide);na+=(s1-s0)>>1;}
      if(!na)return;
      for(let q=0;q<B.n;q++){const [s0,s1]=sideRange(B,q,bSide);nb+=(s1-s0)>>1;}
      if(!nb)return;
      if(na*nb<=64){
        for(let k=0;k<A.n;k++){
          const [a0,a1]=sideRange(A,k,aSide);if(a1<=a0)continue;
          for(let q=0;q<B.n;q++){const [b0,b1]=sideRange(B,q,bSide);if(b1>b0&&overlaps(A.d,a0,a1,B.d,b0,b1))join(aBase+k,bBase+q);}
        }
        return;
      }
      const ev=[];
      const push=(T,side,tag)=>{
        for(let k=0;k<T.n;k++){
          const [s0,s1]=sideRange(T,k,side);
          for(let i=s0;i<s1;i+=2){const lo=T.d[i],hi=T.d[i+1];if(lo<hi)ev.push([lo,hi,k,tag]);}
        }
      };
      push(A,aSide,0);push(B,bSide,1);
      ev.sort((p,q)=>p[0]-q[0]||p[3]-q[3]);
      const actA=[],actB=[];
      for(let i=0;i<ev.length;i++){
        const e=ev[i],lo=e[0],other=e[3]?actA:actB,mine=e[3]?actB:actA;
        let w=0;
        for(let j=0;j<other.length;j++){
          const o=other[j];
          if(o[1]>lo){
            other[w++]=o;
            if(e[3])join(aBase+o[2],bBase+e[2]);else join(aBase+e[2],bBase+o[2]);
          }
        }
        other.length=w;
        mine.push(e);
      }
    }
    // Islands: union-find over the pieces, joined across seams; then the full pour's island tests.
    function stitch(s){
      const first=new Int32Array(s.tiles.length+1);let n=0;
      for(let t=0;t<s.tiles.length;t++){first[t]=n;n+=s.tiles[t]?.n||0;}
      first[s.tiles.length]=n;
      const {find,join}=core.unionFind(n);
      for(let t=0;t<s.tiles.length;t++){
        const T=s.tiles[t];if(!T)continue;
        const c=t%s.cols;
        if(c+1<s.cols&&s.tiles[t+1])joinSeam(T,1,first[t],s.tiles[t+1],0,first[t+1],join);
        if(t+s.cols<s.tiles.length&&s.tiles[t+s.cols])joinSeam(T,3,first[t],s.tiles[t+s.cols],2,first[t+s.cols],join);
      }
      const area=new Float64Array(n),box=new Float64Array(4*n).fill(NaN),linked=new Uint8Array(n);
      for(let t=0;t<s.tiles.length;t++){
        const T=s.tiles[t];if(!T)continue;
        for(let k=0;k<T.n;k++){
          const r=find(first[t]+k),o=k*M,m=T.m;area[r]+=m[o+AREA];if(m[o+LINKED])linked[r]=1;
          if(Number.isNaN(box[4*r])){box[4*r]=m[o+MBOX];box[4*r+1]=m[o+MBOX+1];box[4*r+2]=m[o+MBOX+2];box[4*r+3]=m[o+MBOX+3];}
          else{box[4*r]=Math.min(box[4*r],m[o+MBOX]);box[4*r+1]=Math.min(box[4*r+1],m[o+MBOX+1]);box[4*r+2]=Math.max(box[4*r+2],m[o+MBOX+2]);box[4*r+3]=Math.max(box[4*r+3],m[o+MBOX+3]);}
        }
      }
      let islands=0,keptCount=0;
      for(let t=0;t<s.tiles.length;t++){
        const T=s.tiles[t];if(!T)continue;
        for(let k=0;k<T.n;k++){
          const u=first[t]+k,r=find(u);if(r===u)islands++;
          const keep=(!s.removeDead||linked[r]===1)&&!(s.minArea>0&&area[r]<s.minArea)&&!(box[4*r+2]-box[4*r]<s.minSize&&box[4*r+3]-box[4*r+1]<s.minSize);
          if(r===u&&keep)keptCount++;
          const o=k*M+KEPT,v=keep?1:0;
          if(T.m[o]!==v){T.m[o]=v;s.changed.add(t);}
        }
      }
      s.stats.islands=islands;s.stats.kept=keptCount;s.stats.pieces=n;
    }
    function inWindow(s,t,w,margin=0){
      const c=t%s.cols,r=(t-c)/s.cols;
      return c>=w[0]-margin&&c<=w[1]+margin&&r>=w[2]-margin&&r<=w[3]+margin;
    }
    const viewRange=(s,b,pad=0)=>range(s,[(b[0]-s.ox)*s.S-pad,(b[1]-s.oy)*s.S-pad,(b[2]-s.ox)*s.S+pad,(b[3]-s.oy)*s.S+pad]);
    // Recompute the dirty tiles of every session, in pour order. A changed tile of an earlier
    // pour dirties the tiles of later pours on its layer within its clearance.
    function run(view,ready){
      // Retain only components used in the last edit. A cold fill seeds no
      // cache, and a distant edit releases the previous working set.
      const cache={previous:lastComponents,next:new WeakMap()};
      const t0=now(),stats={tiles:0,pours:{}};
      const windows=new Map(),prerequisites=new Set(),deferred=[];
      // Resolve prerequisites in full. Independent pours can finish their visible
      // tiles and display halo first, then resume the remaining dirty tiles.
      if(view&&ready){
        for(let i=order.length-1;i>=0;i--){
          const s=sessions.get(order[i]);if(!s)continue;
          const w=viewRange(s,view);
          if(w)windows.set(s.id,w);
          if(w||prerequisites.has(s.id))for(const e of s.earlier)prerequisites.add(e.id);
        }
      }
      const solve=(s,w)=>{
        for(const e of s.earlier){
          const A=sessions.get(e.id);if(!A||!A.changed.size)continue;
          const reach=e.c+SAFE+2*s.tol+2/s.S;
          for(const t of A.changed){
            const b=tileBox(A,t),m=[b[0]/A.S+A.ox-reach,b[1]/A.S+A.oy-reach,b[2]/A.S+A.ox+reach,b[3]/A.S+A.oy+reach];
            eachTile(s,[Math.floor((m[0]-s.ox)*s.S)-1,Math.floor((m[1]-s.oy)*s.S)-1,Math.ceil((m[2]-s.ox)*s.S)+1,Math.ceil((m[3]-s.oy)*s.S)+1],u=>s.dirty.add(u));
          }
        }
        const n=s.dirty.size;s.stats.tUnion=0;s.stats.unions=0;s.stats.edges=0;s.stats.shapes=0;
        let relabel=s.stats.pieces==null;
        if(!n&&!relabel){stats.pours[s.id]={tiles:0,solve:0,stitch:0,...s.stats};return;}
        const tile=t=>{
          const before=s.tiles[t],after=solveTile(s,t,s.stats.pieces==null?null:cache);
          if(!relabel&&!reuseIslands(s,before,after))relabel=true;
          s.tiles[t]=after;s.changed.add(t);stats.tiles++;
        };
        let ts=now(),elapsed=0;
        const finish=()=>{
          for(const t of s.dirty)tile(t);
          s.dirty.clear();
          const tt=now();if(relabel)stitch(s);
          if(n){s.epoch++;s.offsetCache.clear();}
          if(s.dead>256&&2*s.dead>s.n)compact(s);
          stats.pours[s.id]={tiles:n,solve:elapsed+tt-ts,stitch:now()-tt,...s.stats};
        };
        if(w&&n&&!relabel){
          for(const t of s.dirty)if(inWindow(s,t,w,1)){tile(t);s.dirty.delete(t);}
          if(s.dirty.size){
            elapsed=now()-ts;deferred.push(()=>{ts=now();finish();});return;
          }
        }
        finish();
      };
      const background=[];
      for(const id of order){
        const s=sessions.get(id);if(!s)continue;
        const w=windows.get(id);
        if(!windows.size||prerequisites.has(id))solve(s,null);
        else if(w)solve(s,w);
        else background.push(s);
      }
      let publishMs=0;
      if(windows.size&&(deferred.length||background.some(s=>s.dirty.size||s.earlier.some(e=>sessions.get(e.id)?.changed.size)))){
        const t=now();ready(windows,{ms:t-t0,tiles:stats.tiles});publishMs=now()-t;
      }
      for(const finish of deferred)finish();
      for(const s of background)solve(s,null);
      if(stats.tiles){lastComponents=cache.next;releaseUnused();}
      stats.ms=now()-t0-publishMs;
      return stats;
    }
    // The kept copper of tiles, as integer rings (outline, then holes, per piece).
    function tileRings(s,t){const T=s.tiles[t],out=[];if(T)for(let k=0;k<T.n;k++)if(T.m[k*M+KEPT]){const {ring,holes}=ringsOf(T,k);out.push(ring);for(const h of holes)out.push(h);}return out;}
    // Whether a tile's copper is settled: not dirty, and every piece kept and passing the island tests alone.
    function settledTile(s,t){
      if(s.dirty.has(t))return false;
      const T=s.tiles[t];if(!T)return true;
      for(let k=0;k<T.n;k++){
        const o=k*M,m=T.m;
        if(!m[o+KEPT]||(s.removeDead&&!m[o+LINKED])||m[o+AREA]<s.minArea||
          (m[o+MBOX+2]-m[o+MBOX]<s.minSize&&m[o+MBOX+3]-m[o+MBOX+1]<s.minSize))return false;
      }
      return true;
    }
    // What changed since the last call: per session, the tiles whose kept copper changed.
    function takeChanged(){
      const out={};
      for(const [id,s] of sessions){if(s.changed.size){out[id]=[...s.changed].sort((a,b)=>a-b);s.changed.clear();}}
      return out;
    }
    return {
      init(list,ord){for(const p of list){sessions.delete(p.id);init(p);}if(ord)order=ord;},
      update(diffs,ord){
        if(ord)order=ord;
        for(const d of diffs){const s=sessions.get(d.id);if(!s)continue;for(const k of d.remove)removeKey(s,k);addPack(s,d.pack);}
      },
      drop(ids){for(const id of ids)sessions.delete(id);order=order.filter(id=>sessions.has(id));},
      clear(){sessions.clear();order=[];lastComponents=new WeakMap();},
      run,takeChanged,tileRings,settledTile,tileBox,inWindow,viewRange,
      session:id=>sessions.get(id),
      ids:()=>[...sessions.keys()],
      // Every kept piece of a pour, {ring, holes} (tests).
      kept(id){const s=sessions.get(id),out=[];if(s)for(const T of s.tiles)if(T)for(let k=0;k<T.n;k++)if(T.m[k*M+KEPT])out.push(ringsOf(T,k));return out;}
    };
  }
  const CORE=PourCore();
  const {area2,boxOf,pointInRing,overlayInt}=CORE;

  // ------------------------------------------------------ shape builders
  // Minkowski sum of a core (point, segment or polygon, model mm) with a
  // disk. "outer" arcs are tangent polygons that contain the true disk;
  // "inner" arcs are inscribed. Clearance cuts use outer arcs so the
  // approximation never violates the clearance. A polygon is traced counter-
  // clockwise whichever way it winds (a custom land's outline may run either
  // way, and a mirrored part turns every land): traced clockwise, its corners
  // become loops round an uncut middle. A concave polygon's reflex corner
  // gives a loop inside the sum, so under the positive-winding rule the ring
  // is still the sum.
  // With `sink` (a flat [cx,cy,R,...] list) the outer arc vertices are
  // registered: out.av[i] is the arc id of vertex i (or -1), so edges between
  // two vertices of one arc can be carried through the overlay as true arcs.
  const {step: roundStep, envelope: roundEnvelope} = WaffleGeometryCurves.roundProjection;
  /** @typedef {number[] & {av?: number[]}} TaggedRing */
  // Scratch for a ring a gather makes and hands on at once (obstacle, then put, which copies it into
  // the preparation's pages or its integer shape): its vertices and arc ids, written again for the
  // next ring, so the gather of a pour makes no array a shape. push() as an array's.
  const RING_SCRATCH=(()=>{
    let xy=new Float64Array(4096),ids=new Int32Array(2048),n=0,m=0;
    // The views of short rings, by length: most rings are pads and vias of a few sizes. Dropped when a
    // buffer is replaced by a longer one.
    const SHORT=512;let plain=new Array(SHORT+1),tagged=new Array(SHORT+1);
    const grown=(old,b)=>{b.set(old);plain=new Array(SHORT+1);tagged=new Array(SHORT+1);return b;};
    // push takes one point, no more: short enough to be compiled into its callers.
    const out={get length(){return n;},push(x,y){if(n===xy.length)xy=grown(xy,new Float64Array(2*n));xy[n++]=x;xy[n++]=y;}};
    const av={push(id){av.run(id,1);},run(id,k){if(m+k>ids.length)ids=grown(ids,new Int32Array(Math.max(2*ids.length,m+k)));const b=ids;let j=m;for(m+=k;j<m;)b[j++]=id;}};
    const pair={out,av};
    // withAv: the ring has an arc id for each vertex (m is n/2).
    return {take(){n=m=0;return pair;},view(withAv){
      const kept=withAv?tagged:plain;
      let v=kept[n];
      if(!v){v=xy.subarray(0,n);if(withAv)v.av=ids.subarray(0,m);if(n<=SHORT)kept[n]=v;}
      return v;
    }};
  })();
  // The same arc id for the next k vertices of a ring (for roundedArc: offsetRing's source text runs in
  // the tile worker, where nothing outside it exists).
  function tagRun(av,id,k){if(av.run)av.run(id,k);else for(let j=0;j<k;j++)av.push(id);}
  // into: RING_SCRATCH (the ring is a view of it until the next one), else a new array.
  function rounded(core,r,tol,mode,sink,into){
    const n=core.length;
    let area=0;
    if(n>=3)for(let i=0,j=n-1;i<n;j=i++)area+=core[j][0]*core[i][1]-core[i][0]*core[j][1];
    if(area<0)core=core.slice().reverse();
    const outer=mode==="outer",scratch=into?.take();
    /** @type {TaggedRing} */
    const out=scratch?scratch.out:[];
    if(!(r>1e-9)){if(n<3)return null;for(const p of core)out.push(p[0],p[1]);return into?into.view(false):out;}
    const av=sink&&outer?scratch?scratch.av:[]:null,step=roundStep(r,tol,outer);
    if(n===1)roundedArc(out,av,sink,r,step,outer,core[0][0],core[0][1],0,TAU);
    else for(let i=0;i<n;i++){
      const p=core[(i+n-1)%n],v=core[i],q=core[(i+1)%n];
      const a0=Math.atan2(-(v[0]-p[0]),v[1]-p[1]),a1=Math.atan2(-(q[0]-v[0]),q[1]-v[1]);
      let sweep=a1-a0;while(sweep<0)sweep+=TAU;while(sweep>=TAU)sweep-=TAU;
      if(n===2)sweep=Math.PI;
      roundedArc(out,av,sink,r,step,outer,v[0],v[1],a0,sweep);
    }
    if(into)return into.view(!!av);
    if(av)out.av=av;
    return out;
  }
  // One corner of rounded's ring: the arc of radius r about (cx, cy) from angle a0 through sweep.
  function roundedArc(out,av,sink,r,step,outer,cx,cy,a0,sweep){
    const full=sweep>=TAU-1e-9;
    if(!full){out.push(cx+r*Math.cos(a0),cy+r*Math.sin(a0));if(av)tagRun(av,-1,1);}
    if(sweep<1e-9)return;
    const before=out.length,R=roundEnvelope(out,cx,cy,r,a0,sweep,step,outer,full,full?256:128);
    if(av){
      const k=(out.length-before)>>1,id=full||k>=2?sink.length/3:-1;
      if(id>=0)sink.push(cx,cy,R);
      tagRun(av,id,k);
    }
    if(!full){out.push(cx+r*Math.cos(a0+sweep),cy+r*Math.sin(a0+sweep));if(av)tagRun(av,-1,1);}
  }
  // A drilled pad with its land on one copper layer: a pour on another layer meets its hole alone, as it does
  // that of a pad on Multi whose land was removed there.
  const oneLand=p=>p.kind!=="via"&&WaffleLayers.index(p.layer)>=0&&WaffleLayers.holeSpan(p)!==null;
  // Whether a pad or via on the layer `named` (WaffleLayers.padLayer) has a land or a hole for a pour on `layer`.
  const reachesLayer=(p,named,layer)=>WaffleLayers.onLayer(named,layer,p)||oneLand(p);
  // bare: the wall of its drill is all the copper it has there (WaffleResolvedLand.bare); wall: a part of that wall is past
  // its land; unseen: of a via with no land at all, which an earlier pour ran over (options.asBefore). absent: its board
  // region lacks the layer (WaffleLayers.holeLayers), so it has no land there and is joined by no pour, its own net's too,
  // and only its hole can reach over the region's edge. authored: read without the regions, as an earlier pour did
  // (signAbsentSteps).
  function padOnLayer(doc,p,parent,layer,authored=false){
    const here=authored?null:WaffleLayers.holeLayers(p,parent,doc),absent=here!==null&&!here.includes(WaffleLayers.keyed(layer));
    const L=WaffleResolvedLand,source=absent||oneLand(p)&&p.layer!==layer?null:L.geometry(p,layer),via=p.kind==="via";
    const open=!absent&&L.bare(p,parent,layer,authored?null:doc),bare=open&&(!source||source.holeOnly);
    const nominal=p.drill>0?L.place(p,parent):null;
    let land=source;
    if(!land){
      const drill=!via||bare?p.drill:WaffleLayers.backdrillOn(p,layer)?.drill??(absent?p.drill:0);
      if(!(drill>0))return null;
      land={...L.profile("circle",drill,drill,p.angle),x:p.x,y:p.y,drill,holeOnly:true};
    }
    const {at:center,angle,mirror}=L.place(land,parent),{core,r:radius}=L.core(land,center,angle,mirror),reach=L.radius(land);
    return {center,angle,core,radius,reach,custom:!!land.poly,w:land.w,h:land.h,drill:land.drill||0,holeOnly:land.holeOnly,nominal,bare,absent,wall:open&&!bare,unseen:bare&&via&&!source};
  }
  // The bare barrel in place of a land, for a pour of its own net. (The spokes at a slot leave from its middle, as those
  // of a land of that shape do.)
  const barrelLand=(p,pc)=>({...drilledShape(p,pc),slot:false,holeOnly:false});
  // On an internal negative plane the drill's envelope defines the antipad. For
  // a thermal the plane's copper land starts at the source relief expansion.
  function drilledShape(p,pc,expansion=0){
    const drill=pc.drill,length=Math.max(drill,+p.slotLength||0),center=pc.nominal?.at??pc.center;
    const angle=(pc.nominal?.angle??pc.angle)+(pc.nominal?.mirror?-1:1)*(+p.slotAngle||0);
    const core=Waffle.drillCore({drill,slotLength:p.slotLength,slotAngle:0},center,angle);
    return {...pc,center,core,radius:drill/2+expansion,reach:Math.hypot(length+2*expansion,drill+2*expansion)/2,custom:false,w:length+2*expansion,h:drill+2*expansion,angle,slot:core.length>1};
  }
  function signedArea(flat){let s=0;const n=flat.length>>1;for(let i=0,j=n-1;i<n;j=i++)s+=flat[2*j]*flat[2*i+1]-flat[2*i]*flat[2*j+1];return s/2;}
  function reversed(flat){const out=[];for(let i=flat.length-2;i>=0;i-=2)out.push(flat[i],flat[i+1]);return out;}
  // Raw offset of a ring with the filled side on its left (positive outer
  // rings, negative holes), outward by d with round joins, as in Clipper's
  // offsetter: convex corners get a tangent arc, reflex corners route through
  // the vertex. Under the positive-winding rule the union of a region's raw
  // offsets is its Minkowski sum with a disk of radius d.
  // A reflex corner whose two offset edges cross within the first and last
  // half of their edges is mitred instead: the crossing is the true corner
  // of the offset, and the detour through the vertex only adds a loop that
  // the union discards. Along a fine concave arc the detours cross each other
  // by the thousand; mitred, they do not cross at all.
  /** @returns {TaggedRing | null} */
  // into: RING_SCRATCH for a ring its caller hands on at once (as rounded's).
  function offsetRing(flat,d,tol,sink,into){
    const pts=[];
    for(let i=0;i<flat.length;i+=2){
      const x=+flat[i],y=+flat[i+1],k=pts.length;
      if(k&&Math.abs(pts[k-2]-x)<1e-9&&Math.abs(pts[k-1]-y)<1e-9)continue;
      pts.push(x,y);
    }
    while(pts.length>=4&&Math.abs(pts[0]-pts[pts.length-2])<1e-9&&Math.abs(pts[1]-pts[pts.length-1])<1e-9)pts.length-=2;
    const n=pts.length>>1;if(n<3)return null;
    if(!(d>0))return pts;
    const scratch=into?.take();
    /** @type {TaggedRing} */
    const out=scratch?scratch.out:[];
    const step=roundStep(d,tol,true),av=sink?scratch?scratch.av:[]:null,mark=(id,c)=>{if(av)for(let j=0;j<c;j++)av.push(id);};
    const len=new Float64Array(n);
    for(let i=0;i<n;i++){const q=(i+1)%n;len[i]=Math.hypot(pts[2*q]-pts[2*i],pts[2*q+1]-pts[2*i+1]);}
    for(let i=0;i<n;i++){
      const p=(i+n-1)%n,q=(i+1)%n,vx=pts[2*i],vy=pts[2*i+1];
      const e1x=vx-pts[2*p],e1y=vy-pts[2*p+1],e2x=pts[2*q]-vx,e2y=pts[2*q+1]-vy;
      const l1=len[p],l2=len[i],n1x=e1y/l1,n1y=-e1x/l1,n2x=e2y/l2,n2y=-e2x/l2;
      const cr=(e1x*e2y-e1y*e2x)/(l1*l2),dot=(e1x*e2x+e1y*e2y)/(l1*l2);
      if(cr< -1e-12){
        // The offset edges cross d*tan(turn/2) before the corner: mitre when that is within half of both edges.
        const t=dot>0?-cr*d/(1+dot):Infinity;
        if(t<=len[p]/2&&t<=len[i]/2){const k=d/(1+dot);out.push(vx+(n1x+n2x)*k,vy+(n1y+n2y)*k);mark(-1,1);}
        else{out.push(vx+n1x*d,vy+n1y*d);out.push(vx,vy);out.push(vx+n2x*d,vy+n2y*d);mark(-1,3);}
        continue;
      }
      out.push(vx+n1x*d,vy+n1y*d);mark(-1,1);
      if(cr<=1e-12&&dot>0)continue;
      const a0=Math.atan2(n1y,n1x);let sweep=Math.atan2(n2y,n2x)-a0;
      while(sweep<0)sweep+=TAU;while(sweep>=TAU)sweep-=TAU;
      if(cr<=1e-12)sweep=Math.PI;
      const before=out.length,R=roundEnvelope(out,vx,vy,d,a0,sweep,step,true,false,64);
      if(av){
        const k=(out.length-before)>>1,id=k>=2?sink.length/3:-1;
        if(id>=0)sink.push(vx,vy,R);
        mark(id,k);
      }
      out.push(vx+n2x*d,vy+n2y*d);mark(-1,1);
    }
    if(into)return into.view(!!av);
    if(av)out.av=av;
    return out;
  }
  // ------------------------------------------------------------- clearance
  function ruleValue(rules,net){
    if(!rules||typeof rules!=="object")return null;
    const o=net&&rules.nets&&own(rules.nets,net)&&rules.nets[net];
    const v=o&&finite(o.clearance)?o.clearance:rules.defaults?.clearance;
    return finite(v)?v:null;
  }
  // options.ruleSet ({doc, project, set}): that board's rule set as pourRules gave it, held by a run
  // or a pass for everything in it that asks (heldRules), with what was made from it for the board
  // as it is during the pass: the compiled rules (compiledFor) and the connect context
  // (connectContext). A run reads the rules as they were when it began (its connect context and
  // rule reach always did). Without it every question compiles the rules again (the signal model,
  // the component classes, the scope plans), and a board with no undo version to go by (a worker's
  // mirror) compares the whole rule book as text to learn that its set is the same.
  const rulesHeld=(doc,options)=>{const held=options?.ruleSet;return held&&held.doc===doc&&held.project===options.project&&options.rules==null?held:null;};
  function pourRules(doc,options){
    if(options?.boardOnly)return doc?.rules??null;
    if(options?.rules!=null)return options.rules;
    const held=rulesHeld(doc,options);
    if(held)return held.set;
    const project=copperProject(doc,options);
    return (globalThis.WaffleRules?.stored?WaffleRules.stored(doc,project):doc.rules)??null;
  }
  // The editor's drag or pan, if there is an editor and one is on.
  const editorDrag=()=>(live.host||globalThis.WaffleNavHost)?.drag?.();
  const heldRules=(doc,options)=>options?.ruleSet?.doc===doc&&options.ruleSet.project===options.project?options:
    {...options,ruleSet:{doc,project:options?.project,set:pourRules(doc,{...options,ruleSet:null})}};
  // A copper rule that cannot be asked. A pour that asks it fails, keeps the copper it has and has no signature.
  // (Without the rules module there is no rule to ask: a pour then goes by its own settings and 0.2 mm.)
  class RuleError extends Error{}
  const ruleError=e=>e instanceof RuleError?e:new RuleError(String(e?.message||e));
  // compile() leaves out a rule whose scope it cannot make. One that measures from an object without geometry, names
  // more than one object, or needs a compiler that is not loaded, might have governed the copper. (One that names
  // nothing on the board, or that cannot be read, governs none: the rule check reports it.)
  function unanswered(compiled,types=scopeTypes,codes=["geometry","unavailable","ambiguous-reference"]){
    const d=compiled?.diagnostics?.find(d=>types.includes(d.type)&&codes.includes(d.code));
    return d?new RuleError(d.message):null;
  }
  // A scope measured from an object is read through the undo journal (design-query-geometry.js), which answers for
  // a board at rest: what it has not recorded is recorded first. In the middle of an edit, a drag or a pan, or for a
  // copy of a board, it has none, and every object reads as gone (broken-reference): the board is then measured as it
  // stands, by a store of this compile's own.
  function compileRules(doc,defs,options){
    const G=globalThis,J=G.WaffleJournal,rules=pourRules(doc,options),project=options?.project;
    const compile=store=>G.WaffleRules.compiled(doc,{rules,defs,project,...store});
    try{
      if(J?.unrecorded?.()&&WafflePCBPours.measuredCopper(rules,fillRuleTypes)&&(!project||J.root?.()===project)&&!editorDrag())J.sync?.();
      const compiled=compile(),unread=J?.unrecorded?.()||J?.documentVersions&&!J.documentVersions(doc,undefined,true);
      return unread&&unanswered(compiled,fillTypes,["broken-reference"])?compile({store:{}}):compiled;
    }catch(e){throw ruleError(e);}
  }
  function compiledFor(doc,defs,options){
    const held=rulesHeld(doc,options);
    if(!held)return compileRules(doc,defs,options);
    if(!held.compiled||held.defs!==defs){held.compiled=null;held.connect=null;held.scopeTable=null;held.scopeDigest=null;held.scopeSets=null;held.text=null;held.defs=defs;held.compiled=compileRules(doc,defs,options);}
    return held.compiled;
  }
  const scopeTypes=["clearance","polygonConnect","width"],copperRuleTypes=new Set(scopeTypes);
  // Every rule type a pour is filled by. The last one gives a pour one distance (edged), which its signature holds, so
  // the signatures do not hold the scopes of such a rule.
  const fillTypes=[...scopeTypes,"boardOutlineClearance"],fillRuleTypes=new Set(fillTypes);
  // The settings a pour is filled with: s (settings()), its copper kept as far from the board's edge as the Board
  // Outline Clearance rule asks where its own Board edge distance is less. An internal plane that has one keeps it,
  // and a pour that no edge comes that near is filled, and signed, as it is without the rule, one that cannot be asked
  // included.
  function edged(s,polygon,doc,defs,options){
    const rules=globalThis.WaffleRules;
    if(!rules?.compiled||polygon.powerPlane&&finite(polygon.boardClearance))return s;
    const most=Math.max(0,...activeCopperRules(pourRules(doc,options),"boardOutlineClearance").map(r=>r.gap));
    if(!(most>s.boardClearance)||!nearEdge(doc,s,most))return s;
    const compiled=compiledFor(doc,defs,options),unknown=unanswered(compiled,["boardOutlineClearance"]);if(unknown)throw unknown;
    const gap=compiled.first("boardOutlineClearance",rules.kit.copperSubject(polygon,null,"polygon"))?.gap;
    return gap>s.boardClearance&&nearEdge(doc,s,gap)?{...s,boardClearance:gap}:s;
  }
  // Whether a side of the board's outline or of a cutout comes within d of a pour's box.
  function nearEdge(doc,s,d){
    const b=Waffle.bounds(s.outline),reach=b&&[b[0]-d,b[1]-d,b[2]+d,b[3]+d];
    return !!reach&&[doc.outline||[],...boardCutouts(doc).list.map(c=>c.ring)].some(ring=>ring.length>=3&&ring.some((q,k)=>{const p=ring.at(k-1);return CORE.winSegment(+p[0],+p[1],+q[0],+q[1],reach);}));
  }
  function activeCopperRules(rules,type){
    const R=globalThis.WaffleRules;
    return (rules?.list||[]).filter(r=>(R?.ruleActive?R.ruleActive(rules,r):r.enabled!==false)&&(type?r.type===type:!r.type||copperRuleTypes.has(r.type)));
  }
  const scopeTable=()=>globalThis.WaffleRules?.kit?.membership?.(scopeTypes,{boxes:true})||null;
  const scopeRules=(doc,defs,project,options)=>compiledFor(doc,defs,options?.ruleSet||options?.rules!==undefined?options:{project});
  function narrowScopes(doc,defs,project,options){
    try{const m=scopeRules(doc,defs,project,options).members?.(scopeTypes);return !!m&&!m.forced.length;}catch{return false;}
  }
  // The rows a change touched beyond the edited ones: those whose rules it changed, and those whose text on copper shows
  // something else now (a field of another object or of the project). null: not known.
  let shownTexts=new WeakMap();
  function scopeTouched(table,doc,defs,project,changes,options){
    const rows=ruleTouched(table,doc,defs,project,changes,options);
    if(!table)return rows;
    // Each row with text on copper and what it prints (WafflePCBText.inkKey). Rows that show no field keep their entry.
    const T=globalThis.WafflePCBText,lettering=T?.lettering(),kept=shownTexts.get(table),known=changes?.ids&&kept?.doc===doc&&kept.lettering===lettering;
    const shown=known?kept:{doc,lettering,rows:new Map()},out=[];
    const read=(row,id)=>{
      if(!row||!hasCopperText(row,doc,defs)){shown.rows.delete(id);return;}
      const key=T?.inkKey(row,doc,project,defs,onCopper),old=shown.rows.get(id);
      if(old?.key!==key)shown.rows.set(id,{row,key});
      return !!old&&old.key!==key;
    };
    if(known){
      for(const [id,{row,key}] of shown.rows)if(key&&!changes.ids.has(id)&&read(row,id))out.push(id);
      for(const id of changes.ids)read(changes.items?.get(id),id);
    }else for(const row of doc.items||[])read(row,row.id);
    shownTexts.set(table,shown);
    if(!rows||!known&&shown.rows.size)return null;
    return out.length?[...new Set([...rows,...out])]:rows;
  }
  function ruleTouched(table,doc,defs,project,changes,options){
    if(!table)return null;
    let answer;
    try{answer=table.update(doc,scopeRules(doc,defs,project,options),changes);}
    catch{table.update(doc,null);return null;} // It has missed this change: the next one is read as its first.
    const held=rulesHeld(doc,options);
    if(held){held.scopeTable=table;held.scopeDigest=null;held.scopeSets=null;}
    if(answer.all||!changes?.ids)return null;
    const hasNets=answer.nets.size>0,hasComps=answer.components.size>0,hasIds=answer.ids.size>0,hasBoxes=answer.boxes.length>0;
    if(!hasNets&&!hasComps&&!hasIds&&!hasBoxes)return [];
    const out=[];
    if(!hasNets&&!hasComps&&!hasBoxes){
      if(options?.position){for(const id of answer.ids)if(!changes.ids.has(id)&&options.position(id)!=null)out.push(id);return out;}
      if(options?.byId){for(const id of answer.ids)if(!changes.ids.has(id)&&options.byId.has(id))out.push(id);return out;}
      for(const item of doc.items||[])if(!changes.ids.has(item.id)&&answer.ids.has(item.id))out.push(item.id);
      return out;
    }
    if(!hasBoxes){
      for(const item of doc.items||[])if(!changes.ids.has(item.id)&&table.touches(answer,item))out.push(item.id);
      return out;
    }
    const mirrored=options?.mirrorSignatures??mirrorBoards.get(doc)??null;
    const rows=options?.rows;
    let rowMap=rows?.byItem;
    if(rows&&!rowMap){rowMap=new Map();for(let k=0;k<rows.items.length;k++)rowMap.set(rows.items[k],4*k);rows.byItem=rowMap;}
    const itemBoxes=options?.itemBoxes||(options?.tileState?(options.tileState.itemBoxes??=new Map()):null);
    const tmpBox=[0,0,0,0];
    for(const item of doc.items||[]){
      if(changes.ids.has(item.id))continue;
      const me=mirrored?.get(item);
      let box=me?(me.box||(tmpBox[0]=me.b0,tmpBox[1]=me.b1,tmpBox[2]=me.b2,tmpBox[3]=me.b3,tmpBox)):null;
      if(!box&&rowMap){const off=rowMap.get(item);if(off!==undefined){const rb=rows.boxes;tmpBox[0]=rb[off];tmpBox[1]=rb[off+1];tmpBox[2]=rb[off+2];tmpBox[3]=rb[off+3];box=tmpBox;}}
      if(!box&&itemBoxes){box=itemBoxes.get(item.id);if(!box){box=itemBox(item,defs);itemBoxes.set(item.id,box);}}
      if(!box)box=itemBox(item,defs);
      if(table.touches(answer,item,box))out.push(item.id);
    }
    return out;
  }
  function pourRuleMask(compiled,poly){
    const K=globalThis.WaffleRules?.kit;
    if(!compiled?.clearanceReady)return null;
    if(replacingClearance(poly)!=null&&!compiled.byType.clearance.some(r=>own(r.objects,K?.clearKey?.("poly","hole"))))return "";
    const sub=K?.copperSubject?.(poly,null,"polygon");
    if(!sub)return null;
    let mask="";
    for(const r of compiled.byType.clearance)mask+=(r.m1(sub)?"1":"0")+(r.m2?.(sub)?"1":"0");
    return mask;
  }
  function hasScopedCopper(rules){
    const K=globalThis.WaffleRules?.kit;
    return activeCopperRules(rules).some(r=>!K?.allScope(r.scope)||r.scope2&&!K?.allScope(r.scope2));
  }
  // null: a host without the rules module. A digest that cannot be worked out is a RuleError.
  function scopeDigest(doc,defs,options,setsOnly){
    const key=setsOnly?"scopeSets":"scopeDigest",held=rulesHeld(doc,options);
    if(held?.[key]!=null)return held[key];
    const table=held?.scopeTable||scopeTable();if(!table||!globalThis.WaffleRules?.compiled)return null;
    const compiled=options?.connect?.compiled||compiledFor(doc,defs,options);
    const unknown=unanswered(compiled);if(unknown)throw unknown;
    try{
      if(table!==held?.scopeTable)table.update(doc,compiled,null);
      const digest=table.digest(setsOnly?"sets":undefined);
      if(held){held.scopeTable=table;held[key]=digest;}
      return digest;
    }catch(e){throw ruleError(e);}
  }
  function scopeDependencies(hash,doc,rules,options,defs,setsOnly){
    if(options.signatureVersion!==4){
      if(!hasScopedCopper(rules))return;
      const d=scopeDigest(doc,defs??options.defs,options,setsOnly);
      if(d!=null){hash.value(["scope-digest",d]);return;}
    }
    const G=globalThis,selected=new Map();
    for(const rule of activeCopperRules(rules,"clearance")){
      for(const scope of [rule.scope,rule.scope2]){
        if(!scope)continue;
        const selector=G.WaffleDesignQueryRecord?.toSelector(scope);
        if(!["all","net","layer","component"].includes(selector?.kind))
          selected.set(selector?selector.kind+"\u0000"+selector.value:"",selector);
      }
    }
    if(!selected.size)return;
    const scopes=[...selected.values()];
    hash.value(doc.componentClasses);hash.value(doc.rooms);
    const p=options.project||G.WaffleSignals?.projectOf?.(doc);
    const legacy=WafflePCBPours.signalScope(doc,p);
    hash.value(legacy);
    // A simple selector does not need a shape trace; sign the derived part
    // of its membership that the stored board records do not describe.
    const classes=new Set(scopes.filter(s=>s?.kind==="componentclass").map(s=>s.value));
    // Older class-scoped stamps cannot prove that an empty membership was empty
    // when the retained copper was filled.
    if(classes.size)hash.value("component class memberships");
    if(classes.size&&G.WaffleComponentClasses){
      const rooms=new Set((doc.rooms||[]).filter(r=>r.componentClass||r.channel).map(r=>r.name));
      const derived=new Map();
      for(const group of G.WaffleComponentClasses.list(doc,p,{order:false})){
        if(!classes.has(group.name)||group.source==="user"||group.source==="room"&&!rooms.has(group.name))continue;
        let members=derived.get(group.name);
        if(!members)derived.set(group.name,members=new Set());
        for(const ref of group.members)members.add(ref);
      }
      for(const name of [...derived.keys()].sort()){
        const declared=new Set(doc.componentClasses?.[name]||[]);
        const members=[...derived.get(name)].filter(ref=>!declared.has(ref)).sort();
        if(members.length)hash.value(["derived component class",name,members]);
      }
    }
    // Single-ended signals and tags without a net-class alias are absent from
    // the legacy signal mirror, but can still select a clearance rule.
    const signalScopes=scopes.filter(s=>s?.kind==="signal"||s?.kind==="tag");
    let env;
    if(signalScopes.length)try{env=G.WaffleSignals?.scopeEnv?.(doc,p);}catch(e){throw ruleError(e);}
    if(env)for(const {kind,value} of signalScopes){
      const members=kind==="tag"?env.netsOfTag(value):env.netsOfSignal(value);
      const mirrored=kind==="tag"?legacy?.netClasses?.[value]:null;
      if(members.size&&!(Array.isArray(mirrored)&&mirrored.length===members.size&&mirrored.every(net=>members.has(net))))
        hash.value([kind,value,[...members].sort()]);
    }
  }
  function needsScopeTrace(rules, type) {
    return activeCopperRules(rules,type).some(rule =>
      (type||rule.type==="clearance"||rule.type==="polygonConnect")&&
      [rule.scope,rule.scope2].some(s=>s?.languageVersion===1&&!globalThis.WaffleDesignQueryRecord?.toSelector(s)));
  }
  // Whether those Clearance scopes compare only what an object's own row says and signs: its kind, designator and
  // pad number (the import writes a KiCad pad's clearance so). The rows and the rules then say every gap.
  const ROW_SCOPE=/^(?:[\s()=]|"(?:[^"\\]|\\.)*"|\b(?:object|pad|via|track|where|and|or|not|component\.designator|pin\.number)\b)*$/i;
  function rowScopes(rules){
    const Q=globalThis.WaffleDesignQueryRecord;
    return needsScopeTrace(rules,"clearance")&&activeCopperRules(rules,"clearance").every(rule=>
      [rule.scope,rule.scope2].every(s=>s?.languageVersion!==1||Q?.toSelector(s)||!s.bindings?.length&&ROW_SCOPE.test(s.source)));
  }
  function scopedBoardView(doc,defs,options){
    // The drawing copy has no entry in the editor journal. Spatial anchors, signals and
    // parameter declarations belong to the actual board used for this solve.
    return !options.connect&&hasScopedCopper(pourRules(doc,options))?
      {...options,connect:connectContext(doc,defs,options)}:options;
  }
  // A broad-phase bound only. Actual gaps use the highest-priority matching object pair below.
  function ruleReach(doc,rules,options={}){
    let minimum=0;
    for(const p of polygonRows(doc))if(p.clearanceMode==="minimum"&&p.clearance>minimum)minimum=p.clearance;
    let gap=Math.max(.2,rules?.defaults?.clearance||0),relief=0,hole=0;
    for(const r of Object.values(rules?.nets||{}))gap=Math.max(gap,r?.clearance||0);
    for(const r of activeCopperRules(rules)){
      if(r.type==="clearance"){
        gap=Math.max(gap,r.gap||0);
        for(const [key,value] of Object.entries(r.objects||{})){
          const kinds=key.split("-");
          if(kinds.includes("poly")){gap=Math.max(gap,value);if(kinds.includes("hole"))hole=Math.max(hole,value);}
        }
      }else if(r.type==="polygonConnect"){
        for(const g of [r,...Object.values(r.kinds||{})])relief=Math.max(relief,(g.airGap||0)+(g.conductorWidth||0));
      }
    }
    return {gap:typeof options.clearanceFor==="function"?Infinity:gap,override:finite(options.clearance)?options.clearance:null,relief,minimum,hole};
  }
  // How far a pour with settings s can keep from copper or a hole. Its own clearance does not replace a rule's hole
  // cell, but for a power plane (clearanceFor). Two minimum clearances: the larger counts for both pours.
  function clearanceReach(s,reach){
    const own=replacingClearance(s);
    return reach.override??(keepsHoleCell(s,reach)?reach.hole:own??(s.clearanceMode?Math.max(reach.minimum,reach.gap):reach.gap));
  }
  // Whether a rule's hole cell is larger than the pour's own clearance and holds beside it.
  const keepsHoleCell=(s,reach)=>reach.override==null&&!s.powerPlane&&reach.hole>(replacingClearance(s)??Infinity);
  function reliefReach(p,reach){
    let m=Math.max(reach.relief,p.reliefAirGap+p.reliefConductorWidth);
    for(const g of Object.values(p.powerPlane||{}))if(g&&typeof g==="object")
      m=Math.max(m,(g.expansion||0)+(g.airGap||0)+(g.width||0));
    return m;
  }
  // clearanceFor(doc, polygon, options)(net, kind, item, parent, at, core, radius): the gap the
  // polygon keeps from an object; .holeCell(net, item, parent, at, core, radius): the Clearance
  // rule's Polygon-Hole cell for a drilled object's barrel, or null where no rule authors one;
  // .measures: whether a rule can read more of an object than what names it (rules.js byKey), and so fail for it.
  // As rules.js clearanceLimit and Altium: a hole keeps a clearance of its own only where the
  // winning rule names the Hole cell (Altium has no Hole object before AD20, and its single-value
  // rules never put a barrel farther out than its land). The polygon's own clearance replaces the
  // rule's gaps, not its hole cell (a power plane's replaces both, as in drc-pours.js pair). A minimum clearance
  // (replacingClearance) only raises them, but for a rule that goes below another (rules.js replaces).
  const noHoleCell=()=>null,HOLE=1,WALL=2;
  // The board's pours by id: once a job (with the rule set it holds, which is the job's), not once a pour.
  function pourOwners(doc,options){
    const held=rulesHeld(doc,options);
    if(held?.owners)return held.owners;
    const owners=new Map(polygons(doc).map(p=>[p.id,p]));
    if(held)held.owners=owners;
    return owners;
  }
  function clearanceFor(doc,poly,options){
    if(finite(options.clearance))return Object.assign(()=>options.clearance,{holeCell:noHoleCell,measures:false});
    if(typeof options.clearanceFor==="function"){
      const fn=(net,kind)=>{const v=options.clearanceFor(net,poly.net,poly,kind);return finite(v)?v:.2;};
      return Object.assign(fn,{holeCell:noHoleCell,measures:true});
    }
    const rules=pourRules(doc,options),R=globalThis.WaffleRules,K=R?.kit,native=Array.isArray(rules?.list),fixed=replacingClearance(poly);
    const defs=options.defs??rulesHeld(doc,options)?.defs;
    const compiled=options.connect?.compiled||(K&&fixed==null&&(!rules||rules.version===1||native)&&compiledFor(doc,defs,options));
    const list=compiled?.clearanceReady?compiled.byType.clearance:[];
    const unknown=native?unanswered(compiled,["clearance"]):null;if(unknown)throw unknown;
    const winner=(a,b)=>{try{return compiled.clearanceRule(a,b);}catch(e){throw ruleError(e);}};
    // (An object's outline and box are made only for a scope that can read them.)
    const outlined=!compiled?.byKey?.("clearance"),cell=K?.clearKey?.("poly","hole"),hasHoleCell=!!((fixed==null||!poly.powerPlane)&&K?.clearanceLimit&&cell&&list.some(r=>own(r.objects,cell)));
    const subject=hasHoleCell||fixed==null&&list.length>0?K.copperSubject(options.owner||poly,null,"polygon",undefined,outlined):null;
    let owners;
    // The layers a rule by layer finds a pad or via on, as the rule check has them (rules.js extract): with its lands apart,
    // or one alone, the pour's layer for the land there and the hole in it, or for the wall of a plated one whose board
    // region lacks the layer. A hole without a land there is on every layer it is drilled through.
    const spanOf=(ck,p,parent,span)=>{
      const {asBefore}=options,through=()=>ck==="hole"?WaffleLayers.holeSpan(p,parent)??span:span;
      if(isBefore(asBefore,BEFORE_LAND))return ck==="via"&&WaffleLayers.landsApart(p,null)?subject.span:asBefore===BEFORE_HOLES?span:through();
      if(!oneLand(p)&&!WaffleLayers.landsApart(p,WaffleLayers.holeLayers(p,parent,doc)))return through();
      const pc=ck==="hole"?padOnLayer(doc,p,parent,poly.layer):null;
      return ck!=="hole"||(pc?.absent?p.plated!==false:pc&&!pc.holeOnly)?subject.span:through();
    };
    const otherSub=(ck,net,item,parent,at,core,radius,physicalKind)=>{
      const o=K.copperSubject(item||{kind:ck,layer:poly.layer,net},parent,physicalKind,at,outlined);
      o.ck=ck;o.net=net;
      if(item&&(ck==="hole"||ck==="th"||ck==="via"))o.span=spanOf(ck,item,parent,o.span);
      if(outlined&&core?.length)Object.assign(o,K.feature({},core,radius));
      return o;
    };
    const holeCell=hasHoleCell?(net,item,parent,at,core,radius=0)=>
      K.clearanceLimit(winner(subject,otherSub("hole",net,item,parent,at,core,radius,item?.kind||"pad")),"poly","hole"):noHoleCell;
    let gapFn;
    const minimumOf=p=>p?.clearanceMode==="minimum"?p.clearance||0:0,least=minimumOf(poly);
    const raised=poly.clearanceMode!=="minimum"?gap=>gap:(gap,kind,item)=>Math.max(gap,least,
      kind==="poly"&&item?minimumOf(item.kind==="polygon"?item:(owners??=pourOwners(doc,options)).get(item.polygon)):0);
    if(fixed!=null)gapFn=hasHoleCell?(net,kind,...at)=>kind==="hole"?Math.max(fixed,holeCell(net,...at)??0):fixed:()=>fixed;
    else if(!compiled?.clearanceReady&&!native){
      const base=ruleValue(rules,poly.net)??.2;
      gapFn=(net,kind,item)=>raised(Math.max(base,ruleValue(rules,net)??base),kind,item);
    }else if(!list.length)gapFn=(net,kind,item)=>raised(.2,kind,item);
    else{
      const unscoped=list.length===1&&K.allScope(list[0].scope)&&K.allScope(list[0].scope2)?list[0]:null;
      // wall: that of a drill no land covers (WALL: wallGap in rules.js), or a hole without a land that keeps the gap to holes
      // but for a plated one under a rule from Altium (HOLE).
      const gapOf=(rule,ck,item,wall)=>!wall||isBefore(options.asBefore,BEFORE_LANDLESS)?K.clearanceGap(rule,"poly",ck):
        wall===WALL&&!options.asBefore||compiled.altium().has(rule.id)?K.wallGap(rule,item):K.clearanceGap(rule,"poly","hole");
      gapFn=(net,kind,item,parent,at,core,radius=0,wall=0)=>{
        if(unscoped)return raised(gapOf(unscoped,kind,item,wall),kind,item);
        const ck=kind||"track";
        if(ck==="poly"&&item?.polygon!=null){owners??=pourOwners(doc,options);item=owners.get(item.polygon)||item;}
        if(!item&&ck==="poly")item={kind:"polygon",layer:poly.layer,net};
        const physicalKind=ck==="poly"?"polygon":ck==="hole"?item?.kind||"pad":ck==="th"||ck==="smd"?"pad":ck;
        const other=otherSub(ck,net,item,parent,at,core,radius,physicalKind);
        const rule=winner(subject,other);
        // A polygon still cuts around mechanical holes using its normal gap when no hole cell is authored.
        const gap=rule?gapOf(rule,ck,item,wall):.2;
        return rule?.replaces?gap:raised(gap,kind,item);
      };
    }
    return Object.assign(gapFn,{holeCell,measures:outlined&&list.length>0});
  }

  // Some legacy, read-only artwork has no editable polygon to repour. Cut the
  // actual land from that one foreign-net island on the manufacturing copy.
  function protectStoredLands(doc,regions,lands,options={}){
    if(!lands.length)return regions;
    const K=globalThis.WaffleRules?.kit,D=globalThis.WaffleDRCPours;
    if(!K||!D)return regions;
    const owners=new Map(polygons(doc).map(p=>[p.id,p])),out=[];
    const compiled=compiledFor(doc,options.defs,options);
    let changed=false;
    for(const r of regions){
      if(r.polygon!=null&&!r.source){out.push(r);continue;}
      const owner=owners.get(r.polygon)||{kind:"polygon",net:r.net,layer:r.layer},P=settings(owner),gaps=clearanceFor(doc,P,{...options,owner,connect:{compiled}});
      const rs=rings(r),cuts=[];
      let grid;
      for(const {v,parent,at,layer,land} of lands){
        if(layer!==r.layer||v.net&&r.net===v.net)continue;
        const pc=K.padCore({w:land.diameter,h:land.diameter,shape:land.shape},at,0);
        if(!pc)continue;
        const gap=gaps(v.net||"","via",v,parent,at,pc.core,pc.radius);
        const f=K.feature({},pc.core,pc.radius),b=r.bounds,t=Math.max(.000001,gap);
        if(f.box[0]>b[2]+t||f.box[2]<b[0]-t||f.box[1]>b[3]+t||f.box[3]<b[1]-t)continue;
        grid??=D.edgeGrid(rs,Math.max(.5,t*2));
        const actual=D.gapTo(f,rs,grid,t).d;
        if(actual!==0&&actual+1e-6>=gap)continue;
        cuts.push(rounded(pc.core,pc.radius+gap+(gap>0?SAFE:0),P.arcApproximation,"outer"));
      }
      if(!cuts.length){out.push(r);continue;}
      const material=rs.map((ring,k)=>(signedArea(ring)>0)===(k===0)?ring:reversed(ring));
      for(const island of difference(material,cuts))out.push(encode([island.outline,...island.holes].map(a=>a.flat()),r.layer,r.net,{polygon:r.polygon}));
      changed=true;
    }
    return changed?out:regions;
  }

  // --------------------------------------------------------------- regions
  const {contours:rings,eachRing,region:encode,regionLike:encodeLike,regionAgain,dataKey}=WafflePCBPours;

  // ------------------------------------------------------------------ pour
  // ------------------------------------------------- smart connect styles
  // Per pad and via of the polygon's own net, decide relief, direct or no
  // connect and explain why. Order: a per-pad override stored on the polygon
  // (connectOverrides, by connectKey), then the highest
  // priority Polygon Connect Style rule (WaffleRules.query "polygonConnect"),
  // then the polygon's Connect Style. "auto" runs the smart classifier.
  // net-intent.js rails when loaded (isRail), plus the output and generic supply names this hint always took
  // (VOUT, VDC, VS, VSUPPLY; anchored, so DAC_VOUT stays a signal); the regex is the fallback for one release.
  const POWER_NAME_RE=/^(?:\+?\d+V\d*|\d+V\d+|[+-]\d+(?:\.\d+)?V\w*|V(?:CC|DD|IN|BUS|BAT|SYS|MAIN|PP|DC|CORE|IO|OUT|SUPPLY|S)\w*|\w*_(?:VCC|VDD|PWR|POWER|VIN|VBUS)\w*|PWR\w*|POWER\w*|\+\w+)$/i,POWER_EXTRA=/^V(?:OUT|DC|S|SUPPLY)(?:\d\w*|_\w*)?$/i;
  const POWER_NAME={test:n=>{const N=globalThis.WaffleNetIntent;return N?.isRail?N.isRail(String(n??""))||POWER_EXTRA.test(n):POWER_NAME_RE.test(n);}};
  // net-intent.js (isGround) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const GROUND_NAME_RE = /^(?:[ADPSCE]?GND\w*|\w*_GND\w*|VSS\w*|0V|GROUND\w*|EARTH|CHASSIS)$/i;
  const GROUND_NAME = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isGround ? N.isGround(String(n ?? "")) : GROUND_NAME_RE.test(n); }};
  const EXPOSED_NAME=/^(?:EP\d*|EPAD|E-PAD|PAD|TAB|THERMAL\w*|EXP\w*|GND_?PAD|SLUG)$/i;
  const SMALL=new Set(["0201","0402","0603","0805"]);
  const POWER_PARTS={L:"inductor",F:"fuse",Q:"transistor",FB:null};
  // IPC-2221 form, I = k·ΔT^0.44·A^0.725 (I in A, ΔT in °C, A in mil²), with
  // k = 0.048 for outer and 0.024 for inner layers. IPC-2152 finds inner
  // conductors closer to outer ones, so inner widths here are conservative.
  // Returns the total conductor width in mm for copper `thickness` mm.
  function ipcWidth(amps,thickness=.035,external=true,rise=10){
    if(!(amps>0))return 0;
    const k=external?.048:.024,area=Math.pow(amps/(k*Math.pow(rise,.44)),1/.725);
    return area/(Math.max(1e-4,thickness)/.0254)*.0254;
  }
  function sizeCode(def,fp){
    const text=[def?.name,fp?.name,def?.value,def?.footprintName].filter(Boolean).join(" ");
    const m=/(?:^|[^\d])(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[^\d]|$)/.exec(text);
    if(m)return m[1];
    const pads=fp?.pads||[];if(pads.length!==2||pads.some(p=>p.drill>0))return null;
    const [a,b]=pads,dx=Math.abs(a.x-b.x),dy=Math.abs(a.y-b.y),along=dx>=dy;
    const span=(along?dx:dy)+(along?(+a.w+ +b.w)/2:(+a.h+ +b.h)/2);
    return span<1.1?"0201":span<1.9?"0402":span<2.75?"0603":span<3.5?"0805":span<4.8?"1206":"large";
  }
  // The current (A) a net is set to carry, by a compiled rule set: its own (Net Currents), else the largest
  // of its classes' (Class Currents), else 0.
  function currentsOf(set){
    const classes=Object.entries(set?.netClasses||{}),netCurrents=set?.netCurrents||{},classCurrents=set?.classCurrents||{};
    return net=>{
      if(own(netCurrents,net))return netCurrents[net];
      let a=0;for(const [c,members] of classes)if(own(classCurrents,c)&&members.includes(net))a=Math.max(a,classCurrents[c]);
      return a;
    };
  }
  function connectContext(doc,defs,options={}){
    const len=mm=>Waffle.units.format(mm,options.unit,3); // for the reasons (options.unit, mm)
    const RU=globalThis.WaffleRules,held=rulesHeld(doc,options);let set=null,resolve=null,compiled=null,error=null;
    if(held?.connect&&held.defs===defs)return held.connect;
    if(RU?.compiled)try{compiled=options.compiled||compiledFor(doc,defs,options);set=compiled.set;resolve=RU.resolver(doc,{compiled});}catch(e){error=ruleError(e);}
    const classes=Object.entries(set?.netClasses||{});
    const fpInfo=new Map(),partInfo=new Map(),netPower=new Map(),onNet=new Map(),thick=new Map();
    function footprint(fp,def){
      if(fpInfo.has(fp))return fpInfo.get(fp);
      const pads=fp?.pads||[],areas=pads.map(p=>(+p.w||+p.diameter||0)*(+p.h||+p.diameter||0));
      let exposed=pads.findIndex(p=>EXPOSED_NAME.test(String(p.number??"")));
      if(exposed<0&&pads.length>=3){
        const order=areas.map((a,i)=>[a,i]).sort((x,y)=>y[0]-x[0]),sorted=[...areas].sort((x,y)=>x-y),median=sorted[sorted.length>>1];
        if(order[0][0]>=1&&order[0][0]>=3*median&&order[0][0]>=1.8*order[1][0])exposed=order[0][1];
      }
      const info={pads,areas,exposed,size:sizeCode(def,fp)};fpInfo.set(fp,info);return info;
    }
    for(const i of doc.items||[]){
      if(i.kind!=="part")continue;
      const def=defs?.get?.(i.def),fp=partFp(defs,i,doc);if(!fp)continue;
      const counts=new Map();
      for(const p of fp.pads||[]){const n=own(i.pinNets,p.number)?i.pinNets[p.number]:p.net||"";if(n)counts.set(n,(counts.get(n)||0)+1);}
      for(const [n,c] of counts){let l=onNet.get(n);if(!l)onNet.set(n,l=[]);l.push({part:i,def,fp,count:c,net:n});}
      partInfo.set(i,{counts});
    }
    const prefix=part=>(/^[A-Za-z]+/.exec(part?.ref||"")?.[0]||"").toUpperCase();
    // Why a component makes its net a power path, or null.
    function powerPart(e){
      const pre=prefix(e.part),f=footprint(e.fp,e.def);
      if(pre==="L"&&!SMALL.has(f.size))return "inductor "+e.part.ref;
      if(pre==="F")return "fuse "+e.part.ref;
      if(pre==="Q")return "transistor "+e.part.ref;
      if(/^(U|IC|VR|PS)$/.test(pre)){
        if(e.count>=3)return e.part.ref+" ("+e.count+" pins on this net)";
        const ep=f.pads[f.exposed];
        if(ep&&(own(e.part.pinNets,ep.number)?e.part.pinNets[ep.number]:ep.net)===e.net)return "exposed pad of "+e.part.ref;
      }
      if(pre==="R"&&(/\d\s*m(?!eg)\s*(?:Ω|ohm|r)?\b/i.test(String(e.part.value||""))||/^(1206|1210|1812|2010|2512|large)$/.test(f.size||"")))return "shunt "+e.part.ref;
      if(/^(J|P|CN|X|CON|USB|BAT|BT)$/.test(pre)&&e.count>=2)return e.count+" paralleled pins of "+e.part.ref;
      return null;
    }
    const currentOf=currentsOf(set);
    // Why a pour cannot be made, or null: any copper rule that cannot be asked, for the signatures hold them all.
    const unknown=error||unanswered(compiled);
    function ask(type,o){
      if(unknown)throw unknown;
      try{return resolve?resolve(type,o):null;}catch(e){throw ruleError(e);}
    }
    function power(net){
      if(netPower.has(net))return netPower.get(net);
      let why=null;const ground=GROUND_NAME.test(net),cls=classes.find(([c,m])=>/power|pwr|supply/i.test(c)&&m.includes(net));
      const amps=currentOf(net),threshold=ask("polygonConnect",{net})?.powerWidth??.5,width=ask("width",{net});
      if(cls)why="net class "+cls[0];
      else if(amps>=.5)why=amps+" A";
      else if(width?.preferred!=null&&width.preferred>=threshold-1e-9)why="Width rule "+width.ruleName+" prefers "+len(width.preferred);
      else if(!ground&&POWER_NAME.test(net))why="power net name";
      else if(!ground){const parts=[];for(const e of onNet.get(net)||[]){const w=powerPart(e);if(w)parts.push(w);if(parts.length>=3)break;}if(parts.length)why=parts.join(", ");}
      const out={power:!!why,reason:why,ground};netPower.set(net,out);return out;
    }
    function thickness(layer){
      if(!thick.has(layer)){let t=.035;try{const info=globalThis.WaffleStackup?.layerInfo?.(doc,layer,defs);if(info?.thickness>0)t=info.thickness;}catch{/* default 1 oz */}thick.set(layer,t);}
      return thick.get(layer);
    }
    function smart(o,f){
      if(o.kind==="via")return {style:"direct",reason:"Via: direct connect. Vias are not soldered and a direct joint has the lowest impedance."};
      if(o.parent&&f&&f.exposed===o.index){
        const w=+o.pad.w||0,h=+o.pad.h||0,n=Math.max(1,Math.floor((w-.3)/1+1))*Math.max(1,Math.floor((h-.3)/1+1));
        return {style:"direct",reason:"Exposed/thermal pad of "+o.parent.ref+": direct for heat transfer.",hint:"Add a via array under the pad: about "+n+(n===1?" via":" vias")+" of "+len(.3)+" at "+len(1)+" pitch."};
      }
      const pre=prefix(o.parent);
      if(o.kind==="smd"&&f&&SMALL.has(f.size)&&f.pads.length===2&&/^(R|C|L|FB|D|LED)$/.test(pre))
        return {style:"relief",reason:f.size+" passive "+o.parent.ref+": relief so both ends heat evenly and it does not tombstone."};
      const pw=power(o.net);
      if(o.kind==="th")return {style:"relief",reason:"Through-hole pad: relief for hand soldering"+(pw.power?" (power net: "+pw.reason+")":"")+"."};
      if(pw.power)return {style:"direct",reason:"Power or high-current net ("+pw.reason+"): direct connect."};
      return {style:"relief",reason:pw.ground?"Ground pad not flagged as a current return (no Power class, current or wide Width rule): relief.":"Signal pad: relief (default)."};
    }
    // o: {P, kind:"th"|"smd"|"via", net, layer, parent?, pad, index?, pc, key, label, id, slot}
    function decide(o){
      const P=o.P,parent=o.parent,f=parent?footprint(o.fp,o.def):null;
      const rule=P.powerPlane?null:ask("polygonConnect",{id:o.id, item:o.pad, part:parent, definition:o.def,
        kind:o.kind==="via"?"via":"pad", net:o.net, layer:o.layer, component:parent?.ref, pin:o.pad.number==null?undefined:String(o.pad.number),
        at:o.pc.center, padKind:o.kind});
      const fromRule=rule&&rule.style!=="polygon";
      let style=fromRule?rule.style:o.kind==="via"?P.viaConnectStyle:P.connectStyle;
      const geom=fromRule?{width:rule.conductorWidth,entries:+rule.entries===2?2:4,angle:+rule.angle===45?45:90,airGap:rule.airGap}
        :{width:P.reliefConductorWidth,entries:P.reliefEntries,angle:P.reliefAngle,airGap:P.reliefAirGap};
      const plane=P.powerPlane?.[o.kind==="via"?"via":"pad"];
      if(plane)Object.assign(geom,{width:plane.width,entries:plane.entries,angle:45,airGap:plane.airGap});
      let source=fromRule?"rule":"polygon",reason=fromRule?"Rule "+rule.ruleName+".":"Polygon connect style.",hint=null;
      const override=P.connectOverrides?.[o.key];
      if(override){style=override;source="override";reason="Override on this polygon.";}
      else if(style==="auto"){const d=smart(o,f);style=d.style;reason=d.reason;hint=d.hint||null;source="auto";}
      let spokeWidth=geom.width;const current=currentOf(o.net);
      if(style==="relief"&&source==="auto"&&current>0){
        const t=thickness(o.layer),need=ipcWidth(current,t,o.layer==="Top"||o.layer==="Bottom",rule?.tempRise??10),per=need/geom.entries;
        if(per>spokeWidth){spokeWidth=per;reason+=" Spokes widened to "+len(per)+" so "+geom.entries+" carry "+current+" A.";}
        const cap=Math.min(+o.pad.w||+o.pad.diameter||Infinity,+o.pad.h||+o.pad.diameter||Infinity);
        if(spokeWidth>cap){spokeWidth=cap;reason+=" Clamped to the pad width; consider a direct connect.";}
      }
      return {key:o.key,id:o.id,slot:o.slot,label:o.label,net:o.net,layer:o.layer,kind:o.kind,component:parent?.ref,
        style,reason,source,hint,spokeWidth,entries:geom.entries,angle:geom.angle,airGap:geom.airGap,minEntries:rule?.minEntries??2,current,at:o.pc?.center};
    }
    const context={decide,power,currentOf,ipcWidth,footprint,set,compiled,unknown};
    if(held&&held.compiled===compiled&&held.defs===defs)held.connect=context;
    return context;
  }
  // The key of a pad's or via's override on polygon P: "partId:number", "partId:#index" for a pad without
  // a number, or the item's id. An override by index is for that one pad among several of its number.
  function connectKey(P,p,parent,id,index){
    if(!parent)return id;
    const place=parent.id+":#"+index;
    return p.number==null||p.number===""||P.connectOverrides&&own(P.connectOverrides,place)?place:parent.id+":"+p.number;
  }
  // A same-net pad or via of a polygon on its layer as a decide() input, or null: its land there, or its barrel where it
  // has none (`bare`, which an earlier pour did not join). With `reached`
  // (the polygon outline flattened), only a pad the outline reaches (centre or a corner of the pad box).
  function connectTarget(doc,P,p,parent,id,slot,index,fp,def,reached,memo){
    const layer=P.layer,net=P.net;if(!net)return null;
    if(!reachesLayer(p,WaffleLayers.padLayer(parent,p),layer))return null;
    const nets=parent?.pinNets,itemNet=parent&&own(nets,p.number)?nets[p.number]:p.net||"";if(itemNet!==net)return null;
    const land=runLand(memo,doc,p,parent,layer,index);let pc=land;if(!pc||pc.holeOnly&&!pc.bare)return null;
    const {bare}=land;if(bare)pc=barrelLand(p,pc);
    if(P.powerPlane&&pc.drill>0)pc=drilledShape(p,pc,P.powerPlane[p.kind==="via"?"via":"pad"]?.expansion||0);
    // The outline before the pad's own fields: it leaves out most pads of a net with many polygons.
    if(reached){
      const r=Math.max(pc.w,pc.h)/2,[x,y]=pc.center,has=typeof reached==="function"?reached:(px,py)=>ringHas(reached,px,py);
      if(!(has(x,y)||has(x-r,y-r)||has(x+r,y-r)||has(x+r,y+r)||has(x-r,y+r)||(pc.custom&&pc.core.some(([cx,cy])=>has(cx,cy)))))return null;
    }
    if(land.drill>0&&p.plated===false)return null;
    const kind=p.kind==="via"?"via":land.drill>0?"th":"smd";id??=p.id;
    const key=connectKey(P,p,parent,id,index);
    const label=parent?parent.ref+"-"+(p.number||"#"+index):kind==="via"?"Via":"Pad "+(p.number||"");
    return {P,kind,net,layer,parent,pad:p,index,fp,def,pc,key,label,id,slot,bare};
  }
  // Point-in-ring tester for a flat mm ring: O(1) bbox reject, plus WafflePCBPours.edgeBands for long rings.
  // Band height bounds total insertions to <= 3*(n) even for tall vertical edges while keeping O(1) edges/band on typical outlines.
  function flatRingTester(ring,b=boxOf(ring)){
    const n=ring.length>>1;
    if(n<=128||!(b[3]>b[1])||!areaFiniteBox(b))return (x,y)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]&&ringHas(ring,x,y);
    let dy=0;
    for(let i=0,j=n-1;i<n;j=i++)dy+=Math.abs(ring[2*i+1]-ring[2*j+1]);
    if(!Number.isFinite(dy))return (x,y)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]&&ringHas(ring,x,y);
    const h=Math.max(1e-6,(b[3]-b[1])/1024,dy/(2*n));
    if(Math.max(Math.abs(b[1]),Math.abs(b[3]))/h>=1e12)return (x,y)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]&&ringHas(ring,x,y);
    const bands=WafflePCBPours.edgeBands([ring],h,null);
    return (x,y)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]&&bands.inside(x,y);
  }
  // Same-net pads and vias of a polygon on its layer that its outline reaches, as decide() inputs.
  function connectTargets(doc,defs,P,visit,items,memo){
    if(!P.net)return;
    const outline=P.outline.flatMap(q=>[+q[0],+q[1]]);if(outline.length<6)return;
    const reached=flatRingTester(outline);
    const take=(p,parent,id,slot,index,fp,def)=>{const o=connectTarget(doc,P,p,parent,id,slot,index,fp,def,reached,memo);if(o)visit(o);};
    for(const i of items||doc.items||[]){
      const {kind}=i;
      if(kind==="via"||kind==="pad")take(i,null,null,0);
      else if(kind==="part"){
        const {id}=i,def=defs?.get?.(i.def),fp=partFp(defs,i,doc);if(!fp)continue;
        runPads(memo,fp).forEach((p,j)=>take(p,i,id,"pad"+j,j,fp,def));
      }
    }
  }
  // Connect decisions for one polygon without pouring (dialog preview table).
  function connections(doc,defs,polygon,options={}){
    const P=settings(polygon),cx=options.connect||connectContext(doc,defs,options),out=[];
    connectTargets(doc,defs,P,o=>out.push(cx.decide(o)));
    return out;
  }
  function hasConnectRules(rules,style){
    const match=v=>style?v===style:v&&v!=="polygon";
    return activeCopperRules(rules,"polygonConnect").some(r=>
      match(r.style)||Object.values(r.kinds||{}).some(k=>match(k?.style)));
  }
  const autoConnections=(s,autoRules)=>!!s.net&&(s.connectStyle==="auto"||s.viaConnectStyle==="auto"||!!autoRules);
  function variableConnections(s,connectRules){
    return !!s.net&&(s.connectStyle==="auto"||s.viaConnectStyle==="auto"||connectRules);
  }
  // Split-plane slot thermals grow from the two ends of the barrel.
  function spokeOrigin(pc,dir){
    if(!pc.slot)return pc.center;
    return pc.core.reduce((a,b)=>a[0]*dir[0]+a[1]*dir[1]>b[0]*dir[0]+b[1]*dir[1]?a:b);
  }
  // Whether a drill's clearance h reaches past its land's clearance c anywhere: by the least ring its land leaves around it.
  const holeReach=(drill,h,pc,c)=>h>c+WaffleResolvedLand.wallRing({core:pc.core,r:pc.radius},drill.core,drill.radius)+1e-9;
  // Whether a land is all beside its drill (an offset one): the two meet nowhere, along a slot too. It joins nothing at the
  // wall, which a relief gives spokes of its own.
  function besideDrill({core,radius},drill){
    const {inRing,segmentDistance}=WaffleGeometry,a=drill.core[0],b=drill.core.at(-1);
    return !(core.length>2&&inRing(a,core))&&core.every((q,i)=>segmentDistance(core.at(i-1),q,a,b)>=radius+drill.radius);
  }
  // A rectangle (four corners, either winding) grown by d with square corners (flat), or null for
  // any other quadrilateral.
  function mitred(core,d){
    if(!(d>0))return null;
    const n=core.length,s=Math.sign(signedArea(core.flatMap(q=>[+q[0],+q[1]])));if(!s)return null;
    const out=[];
    for(let i=0;i<n;i++){
      const a=core[(i+n-1)%n],p=core[i],b=core[(i+1)%n];
      const ux=p[0]-a[0],uy=p[1]-a[1],vx=b[0]-p[0],vy=b[1]-p[1],lu=Math.hypot(ux,uy),lv=Math.hypot(vx,vy);
      if(!(lu>1e-9&&lv>1e-9)||Math.abs(ux*vx+uy*vy)>1e-6*lu*lv)return null;
      // Outward normals of the two edges (the interior is on the left of a positive ring).
      const n1=[s*uy/lu,-s*ux/lu],n2=[s*vy/lv,-s*vx/lv];
      out.push(p[0]+d*(n1[0]+n2[0]),p[1]+d*(n1[1]+n2[1]));
    }
    return out;
  }
  // How far a spoke of half width cw runs from origin along dir before it has left the air gap ring
  // `gap` (flat): the farthest point of the ring within the spoke's band (the crossings of its
  // centre line and both edges, and the ring's vertices between them); null when no line crosses it.
  function spokeReach(gap,origin,dir,cw){
    if(!gap||gap.length<6)return null;
    const n=gap.length>>1,nx=-dir[1],ny=dir[0];let far=-Infinity,cross=false;
    for(let i=0;i<n;i++){
      const ax=gap[2*i]-origin[0],ay=gap[2*i+1]-origin[1];
      if(Math.abs(ax*nx+ay*ny)<=cw)far=Math.max(far,ax*dir[0]+ay*dir[1]);
    }
    for(const s of [-cw,0,cw]){
      const ox=origin[0]+nx*s,oy=origin[1]+ny*s;
      for(let i=0,j=n-1;i<n;j=i++){
        const ax=gap[2*j]-ox,ay=gap[2*j+1]-oy,ex=gap[2*i]-gap[2*j],ey=gap[2*i+1]-gap[2*j+1];
        const den=dir[0]*ey-dir[1]*ex;if(Math.abs(den)<1e-15)continue;
        const u=(dir[1]*ax-dir[0]*ay)/den;if(u<0||u>1)continue;
        const t=(ax*ey-ay*ex)/den;if(t>far)far=t;cross=true;
      }
    }
    return cross&&far>0?far:null;
  }
  // Point-in-region tester over one polygon's poured regions: decodes each hit region lazily once,
  // indexes long outer/hole rings via WafflePCBPours.edgeBands and multi-hole/multi-region sets via mm-scale areaBoxGrid.
  function thermalRegionTester(regs){
    const decoded=new Array(regs.length),pt=[0,0,0,0];
    const rGrid=regs.length>=16?areaBoxGrid(null,regs.length,(k,o)=>{const b=regs[k].bounds;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];},1e-6):null;
    const testOne=(idx,x,y)=>{
      const g=regs[idx],b=g.bounds;
      if(x<b[0]||x>b[2]||y<b[1]||y>b[3])return false;
      let d=decoded[idx];
      if(!d){
        const rs=rings(g);
        if(!rs.length){d=decoded[idx]={rs,outer:()=>false,hBoxes:null,hGrid:null,hTest:null};}
        else{
          const nh=rs.length-1,hBoxes=nh>0?new Array(nh):null;
          if(hBoxes)for(let k=0;k<nh;k++)hBoxes[k]=boxOf(rs[k+1]);
          const hGrid=nh>=8?areaBoxGrid(hBoxes,0,null,1e-6):null;
          d=decoded[idx]={rs,outer:flatRingTester(rs[0],b),hBoxes,hGrid,hTest:nh>0?new Array(nh):null};
        }
      }
      if(!d.outer(x,y))return false;
      if(!d.hBoxes)return true;
      const hitHole=k=>{
        const hb=d.hBoxes[k];
        if(x<hb[0]||x>hb[2]||y<hb[1]||y>hb[3])return false;
        const r=d.rs[k+1];
        if(r.length>256)return (d.hTest[k]||(d.hTest[k]=flatRingTester(r,hb)))(x,y);
        return ringHas(r,x,y);
      };
      if(!d.hGrid){for(let k=0;k<d.hBoxes.length;k++)if(hitHole(k))return false;return true;}
      let inHole=false;pt[0]=pt[2]=x;pt[1]=pt[3]=y;
      areaVisit(d.hGrid,pt,k=>{if(hitHole(k)){inHole=true;return true;}});
      return !inHole;
    };
    if(!rGrid)return (x,y)=>{for(let k=0;k<regs.length;k++)if(testOne(k,x,y))return true;return false;};
    return (x,y)=>{let hit=false;pt[0]=pt[2]=x;pt[1]=pt[3]=y;areaVisit(rGrid,pt,k=>{if(testOne(k,x,y)){hit=true;return true;}});return hit;};
  }
  // Relief spokes that reach the stored pour, per relief pad (starved thermals, gloss): `spokes`, each from the land's
  // middle to just past the air gap.
  function thermals(doc,defs,options={}){
    const byPolygon=new Map(),out=[];
    for(const r of WaffleCopper.regions(doc))if(r.polygon!=null){let l=byPolygon.get(r.polygon);if(!l)byPolygon.set(r.polygon,l=[]);l.push(r);}
    if(!byPolygon.size)return out;
    // options.memo: a padMemo() for calls that ask about one board, polygon by polygon.
    const cx=options.connect||connectContext(doc,defs,options),memo=options.memo||padMemo();
    const active=polygons(doc).filter(p=>byPolygon.has(p.id));
    let byNet=null;
    if(active.length>=2){
      byNet=new Map();
      const put=(n,item)=>{if(!n)return;let l=byNet.get(n);if(!l)byNet.set(n,l=[]);if(l[l.length-1]!==item)l.push(item);};
      for(const i of doc.items||[]){
        const {kind}=i;
        if(kind==="via"||kind==="pad")put(i.net,i);
        else if(kind==="part"){
          const fp=partFp(defs,i,doc);if(!fp)continue;
          const nets=i.pinNets;
          for(const p of runPads(memo,fp))put(own(nets,p.number)?nets[p.number]:p.net||"",i);
        }
      }
    }
    for(const polygon of active){
      const regs=byPolygon.get(polygon.id),P=settings(polygon);
      if(!P.net)continue;
      const items=byNet?byNet.get(P.net)||AREA_NONE:null,inside=thermalRegionTester(regs);
      connectTargets(doc,defs,P,o=>{
        const d=cx.decide(o);if(d.style!=="relief")return;
        const pc=o.pc,base=pc.angle+(d.angle===45?45:0),spokes=[];
        for(let k=0;k<4;k+=d.entries===2?2:1){
          const a=(base+k*90)*Math.PI/180,u=[Math.cos(a),Math.sin(a)];
          const origin=spokeOrigin(pc,u);
          let e=0;for(const q of pc.core)e=Math.max(e,(q[0]-origin[0])*u[0]+(q[1]-origin[1])*u[1]);e+=pc.radius;
          const at=t=>[origin[0]+u[0]*t,origin[1]+u[1]*t];
          const gap=at(e+d.airGap/2),beyond=at(e+d.airGap+Math.max(.05,d.spokeWidth/2));
          if(inside(gap[0],gap[1])&&inside(beyond[0],beyond[1]))spokes.push([origin,beyond]);
        }
        out.push({polygon:polygon.id,id:o.id,key:o.key,label:o.label,net:o.net,layer:o.layer,component:o.parent?.ref,parent:o.parent,pad:o.pad,entries:d.entries,connected:spokes.length,spokes,minEntries:d.minEntries,at:pc.center});
      },items,memo);
    }
    return out;
  }
  function ringHas(r,x,y){
    let ins=false;const n=r.length>>1;
    for(let i=0,j=n-1;i<n;j=i++){const x1=r[2*j],y1=r[2*j+1],x2=r[2*i],y2=r[2*i+1];if((y1>y)!==(y2>y)&&x<x1+(y-y1)*(x2-x1)/(y2-y1))ins=!ins;}
    return ins;
  }

  const CLS={A:0,B:1,O:2,R:3,S:4,N:5};
  const HATCH_MAX=60000,HATCH_SCAN=2000000;
  // pour(doc, defs, polygon, options) -> regions in WafflePCBPours format,
  // each tagged with `polygon` (the source item id) and `links` (the
  // connectivity keys [id, slot] of same-net copper the island touches).
  // options: {poured:[regions of polygons poured before this one], rules,
  //   clearance, clearanceFor(net, polygonNet, polygon), stats:{}}
  // options.arcs:false keeps polylines only (no true-arc metadata).
  function pour(doc,defs,polygon,options={}){
    const job=prepare(doc,defs,polygon,options);
    if(!job.task)return job.regions;
    return finish(job,CORE.solve(job.task));
  }
  // prepare() gathers the shapes on the main thread (it reads the document,
  // rules and footprints); CORE.solve(job.task) is the pure integer part that
  // the live-pour worker runs; finish() encodes the regions.
  // prepareSteps yields (undefined) every SLICE_CHUNK items when options.slices is set, so live
  // pours can gather a large pour's shapes over several idle slices; prepare() drains it.
  // The polygon outline, the board outline (flat mm) and the box a pour works in (their intersection).
  function workBox(doc,outline){
    const poly=outline.flatMap(p=>[+p[0],+p[1]]);
    const board=Array.isArray(doc.outline)&&doc.outline.length>=3?doc.outline.flatMap(p=>[+p[0],+p[1]]):null;
    let work=boxOf(poly);
    if(board){const b=boxOf(board);work=[Math.max(work[0],b[0]),Math.max(work[1],b[1]),Math.min(work[2],b[2]),Math.min(work[3],b[3])];}
    return {poly,board,work};
  }
  // Rigid-flex: a region whose stack lacks the pour's layer ends the board for that layer, as the
  // outline and the cutouts end it for every layer. splitBoard: the stored stack may hold such regions.
  const filled=v=>v!=null&&!(Array.isArray(v)&&!v.length),splitBoard=doc=>filled(doc?.stackup?.substacks)&&filled(doc.stackup.regions);
  const signedEnds=ends=>ends&&(ends.error||ends.signed);
  // A region's ring without the edges that run out and back over themselves: no layer ends there. A board split by an
  // earlier version (0.8.8 and before) holds them where the split line passes a notch, rounded apart when it is slanted.
  function plainRing(ring){
    const q=[...ring];
    for(let i=0,left=q.length;left&&q.length>3;){
      const n=q.length,[x,y]=q[i],p=q[(i+n-1)%n],w=q[(i+1)%n],ax=p[0]-x,ay=p[1]-y,bx=w[0]-x,by=w[1]-y;
      if(ax*bx+ay*by>=0&&Math.abs(ax*by-ay*bx)<=SAFE*Math.max(Math.hypot(ax,ay),Math.hypot(bx,by))){q.splice(i,1);left=n-1;i=(i+n-2)%(n-1);}
      else{left--;i=(i+1)%n;}
    }
    return q;
  }
  // The answer `asked` (a Map) keeps for these inputs, else read()'s.
  function answered(asked,inputs,read){
    const key=termOf(inputs);
    if(!asked.has(key)){if(asked.size>=1024)asked.clear();asked.set(key,read());}
    return asked.get(key);
  }
  // The regions of a split board: null (one stack), {error} (they cannot be read) or {regions, whole, ends}. lost: a
  // region of a stack the board does not have. whole: the regions cover the board exactly once, by stacks it has.
  // ends: what layerEnds said of a pour (a refill of any pour signs them all). Kept by the object regionsResolved gives
  // for the board's stack and outline.
  const regionsOf=new WeakMap();
  function boardRegions(doc,defs){
    if(!splitBoard(doc))return null;
    const G=globalThis,st=doc.stackup;
    let R;
    try{
      if(!G.WaffleRigidFlex)throw Error("the rigid-flex module is not loaded");
      R=G.WaffleRigidFlex.regionsResolved(doc,defs);
      if(!Array.isArray(st.regions)||R.stacks.length<2)throw Error("the layer stack is not readable");
    }catch(e){// silent: probe (layerEnds words the error it returns, prepareSteps throws it, and the signature holds it)
      return {error:e.message};
    }
    if(!R.split)return null;
    const kept=regionsOf.get(R);if(kept)return kept;
    const unknown=new Set(st.regions.filter(r=>r?.stack!=null&&!R.stacks.includes(r.stack)).map(r=>r.id));
    const regions=R.regions.filter(r=>r.points.every(p=>finite(p?.[0])&&finite(p?.[1]))).map(r=>({points:plainRing(r.points),layers:new Set(r.copper.map(WaffleLayers.keyed)),lost:unknown.has(r.id)}));
    const read={regions,whole:Array.isArray(doc.outline)&&doc.outline.length>=3&&R.coverage.ok&&!unknown.size&&regions.length===R.regions.length,ends:new Map()};
    regionsOf.set(R,read);
    return read;
  }
  const wideIsland=({outline:q})=>Math.abs(ringArea2(q))>SAFE*q.reduce((s,p,i)=>s+Math.hypot(p[0]-q[(i+1)%q.length][0],p[1]-q[(i+1)%q.length][1]),0);
  const forwards=flat=>signedArea(flat)<0?reversed(flat):flat;
  // Whether the pour P (settings, and its workBox) loses copper to a ring where the board ends: it runs into it, or
  // comes nearer to one of its edges than the board clearance (the shapes prepareSteps gives them). Not one it ends at.
  function meetsEdge(ring,P,{poly,board,work}){
    const meets=rings=>{
      const near=rings.filter(f=>f&&areaOverlaps(boxOf(f),work));
      return near.length>0&&booleanMm([[poly],[board||poly],near],w=>w[0]!==0&&w[1]!==0&&w[2]!==0).some(wideIsland);
    };
    return meets([forwards(ring.flat())])||P.boardClearance>0&&
      meets(ring.map((p,i)=>rounded([p,ring[(i+1)%ring.length]],P.boardClearance+SAFE,P.arcApproximation,"outer")));
  }
  // The board's cutouts, kept by the rings WaffleBoardShape.holes gives for its shape: list, each {ring, box} (mm), and
  // beside, what cutoutBeside said of a pour (a refill of any pour signs them all).
  const cutoutsOf=new WeakMap(),NO_CUTOUTS={list:[],beside:new Map()};
  function boardCutouts(doc){
    let rings;try{rings=globalThis.WaffleBoardShape?.holes?.(doc);}catch{return NO_CUTOUTS;}
    if(!rings?.length)return NO_CUTOUTS;
    let kept=cutoutsOf.get(rings);
    if(!kept)cutoutsOf.set(rings,kept={list:rings.filter(ring=>ring.length>=3).map(ring=>({ring,box:boxOf(ring.flat())})),beside:new Map()});
    return kept;
  }
  // Whether a cutout outside the box the pour P works in lies within its board clearance.
  function cutoutBeside(doc,P,{list,beside}){
    if(!(P.boardClearance>0)||!list.length)return false;
    const W=workBox(doc,P.outline),reach=clipBox(W.work,P.boardClearance+1);
    const near=list.filter(({box})=>areaOverlaps(box,reach)&&!areaOverlaps(box,W.work));if(!near.length)return false;
    return answered(beside,[P.outline,W.work,P.boardClearance,P.arcApproximation],()=>near.some(({ring})=>meetsEdge(ring,P,W)));
  }
  // layerEnds(doc, defs, P): null where the layer of the pour P (settings) is there all over it, else
  //   {islands, signed, uncertain}: the areas without the layer that reach the pour ([{outline, holes}], mm), the term
  //     (termOf) of what they were read from, and whether the regions leave open that the layer is there in one of them;
  //   {error}: the regions cannot be read, so nobody knows where the layer is.
  function layerEnds(doc,defs,P){
    if(P.cutout||P.shelved||!COPPER.test(P.layer))return null;
    const B=boardRegions(doc,defs);
    if(!B)return null;
    if(B.error)return {error:"The board regions cannot be read ("+B.error+"), so the pour cannot tell where "+P.layer+" exists."};
    const layer=WaffleLayers.keyed(P.layer);
    return answered(B.ends,[layer,P.outline,P.boardClearance,P.arcApproximation],()=>endsIn(doc,B,P,layer));
  }
  function endsIn(doc,B,P,layer){
    const W=workBox(doc,P.outline),{poly,board,work}=W,c=P.boardClearance;
    if(!(work[0]<work[2]&&work[1]<work[3]))return null;
    // Only the regions in reach of the pour: they are what it signs, so one far away must not move a joined corner.
    const reach=clipBox(work,c+1),regions=B.regions.filter(r=>areaOverlaps(boxOf(r.points.flat()),reach));
    const has=r=>!r.lost&&r.layers.has(layer),lacking=regions.filter(r=>!has(r));
    const meets=({outline})=>meetsEdge(outline,P,W);
    let islands=lacking.map(r=>({outline:r.points,holes:[]})),doubt=[];
    // Regions that do not tile the board: what none of them covers has no layer either. Each region is
    // taken SAFE larger, so that two whose shared border was rounded apart leave no slit. The regions
    // without the layer are joined: where two of them overlap, the edge of one is no end of the layer.
    if(!B.whole){
      const [x0,y0,x1,y1]=reach,box=[x0,y0,x1,y0,x1,y1,x0,y1],rings=(rs,d)=>rs.map(r=>offsetRing(forwards(r.points.flat()),d,P.arcApproximation)).filter(Boolean),without=rings(lacking,0);
      const gaps=booleanMm([[box],[board||box],rings(regions,SAFE)],w=>w[0]!==0&&w[1]!==0&&w[2]===0).filter(wideIsland);
      islands=[...union(without),...gaps];
      doubt=[...gaps,...booleanMm([without,rings(regions.filter(has),0),[board||box]],w=>w[0]!==0&&w[1]!==0&&w[2]!==0).filter(wideIsland),...regions.filter(r=>r.lost).map(r=>({outline:r.points}))];
    }
    islands=islands.filter(meets);
    if(!islands.length)return null;
    return {islands,uncertain:doubt.some(meets),signed:termOf(B.whole?islands.map(i=>i.outline):
      regions.map(r=>[has(r),r.points]),fastHasher(true))};
  }
  const uncertainText=layers=>layers.length?"The board regions do not cover the board exactly once, or name a stack it does not have: no copper is poured where "+
    layers.join(" or ")+" is not certain. Correct the regions in the Layer stack manager.":"";
  // What a person must know of the copper of these pours, filled now or stored: "" unless the regions leave open where a layer is.
  function regionsWarning(doc,defs,options={},list=polygons(doc)){
    const B=boardRegions(doc,defs);
    if(!B||B.error||B.whole)return "";
    options={...options,project:copperProject(doc,options)};
    // A pour whose rule cannot be asked is not filled, and says so itself.
    const filled=p=>{const s=settings(p);try{return edged(s,p,doc,defs,options);}catch(e){if(!(e instanceof RuleError))throw e;return s;}};
    return uncertainText([...new Set(list.map(filled).filter(P=>layerEnds(doc,defs,P)?.uncertain).map(P=>P.layer))]);
  }
  // Journaled item deltas can also reuse the preparation of unaffected
  // objects in an unchanged integer frame. Scoped clearance rules can read other
  // objects, so those rules always evaluate on the complete board.
  let areaNothing=new WeakMap();const AREA_NONE=Object.freeze([]);
  // A preparation is mended (prepareSteps) in the usual frame of 10 nm, for at most this many changed rows.
  const MEND_SCALE=1e5,MEND_ROWS=512;
  // What can cut a spoke in stage 3 (job.spokes.env): the polygon, the board and the obstacles
  // whose box meets a spoke's, in the task's order.
  function spokeEnv(rings,input,S){
    const env=[];if(!rings.length)return env;
    const over=boxIndex(rings.map(k=>boxOf(k.ring)),S),q=[0,0,0,0];
    if(input instanceof CORE.ShapeStore){
      const sb=input.boxes,n=input.length;
      for(let k=0;k<n;k++){
        const cls=input.cls(k);
        if(cls!==CLS.A&&cls!==CLS.B){
          if(cls!==CLS.O||input.hatch(k))continue;
          const o=4*k;q[0]=sb[o];q[1]=sb[o+1];q[2]=sb[o+2];q[3]=sb[o+3];
          if(!over(q))continue;
        }
        env.push({cls,sign:input.sign(k),ring:input.ring(k),tags:input.tags(k),slot:k});
      }
      return env;
    }
    for(const e of input){
      if(e.cls!==CLS.A&&e.cls!==CLS.B){
        if(e.cls!==CLS.O||e.hatch)continue;
        const r=CORE.ringOf(e),end=CORE.ringWords(e);let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        for(let i=0;i<end;i+=2){const x=r[i],y=r[i+1];if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
        q[0]=x0;q[1]=y0;q[2]=x1;q[3]=y1;
        if(!over(q))continue;
      }
      env.push(e);
    }
    return env;
  }
  // Whether box meets a spoke of sp (job.spokes), through a grid of the spokes' boxes kept with it.
  function spokeOver(sp,box){
    const rings=sp.rings;if(!rings.length)return false;
    const g=sp.grid||(sp.grid=areaBoxGrid(null,rings.length,(k,o)=>{const b=boxOf(rings[k].ring);o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];}));
    let hit=false;
    areaVisit(g,box,k=>{if(areaOverlaps(boxOf(rings[k].ring),box)){hit=true;return true;}});
    return hit;
  }
  function areaPreparationKey(doc,P,options,connect){
    if(!options.area?.sessions||options.keyed||options.items||options.frame||options.traceClearance||
      typeof options.clearanceFor==="function")return null;
    const rules=pourRules(doc,options),held=rulesHeld(doc,options);
    const scoped=held?(held.scopedCopper??=hasScopedCopper(rules)):hasScopedCopper(rules);
    if(!options.area.narrowed&&scoped)return null;
    const h=fastHasher();
    if(held){
      if(!held.boardWords){const b=fastHasher();b.value(doc.outline);b.value(doc.stackup);held.boardWords=b.words();}
      h.mix(held.boardWords[0]);h.mix(held.boardWords[1]);
    }else{h.value(doc.outline);h.value(doc.stackup);}
    h.value(options.clearance);h.value(options.arcs===false);h.value(preparedSettings(P));
    h.value(globalThis.WafflePCBText?.lettering()); // (a preference changes the ink of texts, and no row)
    return h.hex();
  }
  // The island tests' settings: they decide which islands the solved copper keeps and nothing a
  // preparation makes (they are read only into its final: islandTests), so a preparation stands
  // or is mended when only they change. Every other setting and field of the pour is read by it.
  const ISLAND_SETTINGS=["removeDeadCopper","islandAreaThreshold","minPrimLength"];
  const islandTests=(P,net,S)=>({removeDead:!!(P.removeDeadCopper&&net),minArea:P.islandAreaThreshold*S*S,minSize:P.minPrimLength*S});
  const sameIslandTests=(a,b)=>a.removeDead===b.removeDead&&a.minArea===b.minArea&&a.minSize===b.minSize;
  const sameIslandSettings=(a,b)=>ISLAND_SETTINGS.every(k=>Object.is(a?.[k],b?.[k]));
  function preparedSettings(P){const out={...P};for(const k of ISLAND_SETTINGS)delete out[k];return out;}
  // The pour as its preparation reads it: every field but the island settings and the copper's record.
  function polygonPrepKey(polygon){
    const rest={...globalThis.WafflePackedBoard.plain(polygon)};for(const k of ISLAND_SETTINGS)delete rest[k];delete rest.copperBasis;
    const h=fastHasher();h.value(rest);return h.hex();
  }
  // The copper rules as text, the other half of that key: made once for the pass that holds the set
  // (heldRules) and compared by every pour of it, not written out again for each.
  function areaRulesText(doc,options,defs){
    const held=rulesHeld(doc,options);
    if(held?.text!=null)return held.text;
    let text;
    try{
      const c=held?.compiled||(globalThis.WaffleRules?.compiled&&compiledFor(doc,defs??options.defs,options));
      const m=c?.members?.(scopeTypes);
      if(m){
        const rules=pourRules(doc,options);
        text=m.base+"\0"+m.rules.map(r=>r.json).join("\0")+(!rules?.list?.length&&rules?.nets?"\0"+JSON.stringify(rules.nets):"");
      }
    }catch{/* compiler unavailable */}
    text??=JSON.stringify(held?held.set:pourRules(doc,options));
    if(held)held.text=text;
    return text;
  }
  // A pour has many short rings. Store their coordinates in pages so each
  // ring is a view and the backing store grows with the geometry actually used.
  function ringPages(Type){
    let page=null,used=0;
    return length=>{
      if(!page||length>page.length-used){
        page=new Type(Math.max(length,Math.min(16384,2*(page?.length||32))));used=0;
      }
      const view=page.subarray(used,used+length);used+=length;return view;
    };
  }
  // The board's items by pour layer, in board order (options.byLayer of a repour run). prepareSteps
  // reads only its layer's list, so a board of many layers is not read whole once a pour. An item is
  // listed for a layer exactly when prepareSteps' own first test would let it through there: a track,
  // graphic or label on the layer; a track or graphic on a keep-out layer (every layer); a via or pad
  // with a land or a hole on the layer (reachesLayer); a cutout polygon on the layer or on Multi; a part with
  // such a pad, or a footprint shape on the layer, on Multi or on a keep-out layer.
  const keepoutLayer=l=>/^keep-?out/i.test(l||"");
  function itemsByLayer(doc,defs){
    const by=new Map(),{padLayer}=WaffleLayers;
    for(const i of doc.items||[])if(i.kind==="polygon"&&!i.cutout&&!by.has(i.layer))by.set(i.layer,[]);
    const layers=[...by.keys()],lists=layers.map(l=>by.get(l)),n=layers.length,on=new Uint8Array(n);
    for(const i of doc.items||[]){
      let all=false;on.fill(0);
      switch(i.kind){
        case "track":case "graphic":if(keepoutLayer(i.layer))all=true;else{by.get(i.layer)?.push(i);continue;}break;
        case "label":by.get(i.layer)?.push(i);continue;
        case "via":case "pad":{const l=padLayer(null,i);for(let k=0;k<n;k++)if(reachesLayer(i,l,layers[k]))lists[k].push(i);continue;}
        case "polygon":if(i.cutout){if(i.layer==="Multi")all=true;else by.get(i.layer)?.push(i);}break;
        case "part":{
          const fp=partFp(defs,i,doc);if(!fp)continue;
          for(const p of fp.pads||[]){
            const q={...p,kind:p.kind==="via"?"via":"pad",w:p.w||p.diameter,h:p.h||p.diameter},l=padLayer(i,q);
            for(let k=0;k<n;k++)if(!on[k]&&reachesLayer(q,l,layers[k]))on[k]=1;
          }
          for(const sh of fp.shapes||[]){
            const l=WaffleLayers.shapeLayer(i,sh);
            if(keepoutLayer(l)||l==="Multi"){all=true;break;}
            const k=layers.indexOf(l);if(k>=0)on[k]=1;
          }
          for(const a of appearance().sourceLabels(doc,i)||[]){const k=layers.indexOf(a.layer);if(k>=0)on[k]=1;}
          if(!all){for(let k=0;k<n;k++)if(on[k])lists[k].push(i);continue;}
          break;
        }
        default:continue;
      }
      if(all)for(let k=0;k<n;k++)lists[k].push(i);
    }
    return Object.assign(by,{memo:padMemo()});
  }
  // The same for a run, read when the first pour asks for its layer's list: a refill whose pours all
  // stand or prepare only their changed rows (prepareSteps) never does, and the board is not read.
  // near(layer, area, slices): the rows of the list that can reach the area (a pour's signatureArea, and the 1 mm by
  // which prepareSteps' pad looks beyond it), and every cutout: a pour takes those wherever they lie. Without an
  // area, all of them: a clearance rule that measures can fail for a far row, and the pour then names it.
  // The memo (runLand, runPads) is the run's from the start.
  function runItemsByLayer(doc,defs,options){
    let by=null;const boxed=layerRows(),memo=padMemo();
    return {memo,*near(layer,area,slices){
      const rows=(by||=itemsByLayer(doc,defs)).get(layer)||AREA_NONE,near=[];
      for(let k=boxed.count(layer);k<rows.length;k++){
        if(slices&&k%SLICE_CHUNK===SLICE_CHUNK-1)yield;
        // (Another pour of a sliced run may have read on meanwhile.)
        if(k===boxed.count(layer))boxed.add(layer,rows[k],rowBox(rows[k],doc,defs,layer,memo,options));
      }
      boxed.each(layer,area,i=>near.push(i));
      return near;
    }};
  }
  // A row's box on a layer: reachBox, and its lands there as wide as prepareSteps' pad takes them (a custom land, or
  // one off its pad's place, can reach out of its pad's own size).
  function rowBox(row,doc,defs,layer,memo,options){
    const fp=row.kind==="part"?partFp(defs,row,doc):null;
    if(row.kind==="polygon"||fp?.shapes?.some(s=>s.cutout))return [-Infinity,-Infinity,Infinity,Infinity];
    const b=reachBox(row,doc,defs,options,memo);
    const land=(p,parent,k)=>{
      const pc=reachesLayer(p,WaffleLayers.padLayer(parent,p),layer)&&runLand(memo,doc,p,parent,layer,k);if(!pc)return;
      const [x,y]=pc.center,r=Math.max(pc.w,pc.h,pc.reach*2,+p.slotLength||0);
      b[0]=Math.min(b[0],x-r);b[1]=Math.min(b[1],y-r);b[2]=Math.max(b[2],x+r);b[3]=Math.max(b[3],y+r);
    };
    if(row.kind==="via"||row.kind==="pad")land(row,null);
    else if(fp)runPads(memo,fp).forEach((p,k)=>land(p,row,k));
    return b;
  }
  // What a run's index remembers besides the lists (byLayer.memo): pours on one layer ask the same of
  // the same pads and texts (copperTexts). runLand: a pad's land on a layer (padOnLayer, never changed by its readers);
  // runPads: a footprint's pads as prepareSteps and connectTargets read them (a signature pass holds no lands, and reads
  // the authored ones: padOnLayer).
  const padMemo=(texts=new WeakMap())=>({lands:new Map(),pads:new WeakMap(),texts});
  function runLand(memo,doc,p,parent,layer,index){
    if(!memo?.lands||parent&&index==null)return padOnLayer(doc,p,parent,layer,memo?.authored);
    let owners=memo.lands.get(layer);if(!owners)memo.lands.set(layer,owners=new WeakMap());
    const owner=parent||p,k=parent?index:0;
    let list=owners.get(owner);if(!list)owners.set(owner,list=[]);
    let land=list[k];if(land===undefined)land=list[k]=padOnLayer(doc,p,parent,layer,memo.authored)||null;
    return land;
  }
  function runPads(memo,fp){
    let pads=memo?.pads.get(fp);
    if(!pads){
      pads=(fp.pads||[]).map(p=>({...p,kind:p.kind==="via"?"via":"pad",w:p.w||p.diameter,h:p.h||p.diameter}));
      memo?.pads.set(fp,pads);
    }
    return pads;
  }
  // A pour's arc table [cx, cy, R, ...] as the job and its kept preparation hold it: a view of an array
  // with room after it, where the next preparation appends its arcs instead of copying the table. The
  // values a table has are never written again, so whoever holds it reads what it read before. The room
  // is given once (arcRoom: a table whose room is free, to the table with its room): a second preparation
  // that starts from the same table, after one that was abandoned or beside it, copies the table.
  let arcRoom=new WeakMap();
  function arcList(previous){
    let used=previous?previous.length:0,values=previous&&arcRoom.get(previous);
    if(values)arcRoom.delete(previous);
    else{values=new Float64Array(arcSpace(used));if(used)values.set(previous);}
    return {
      get length(){return used;},
      push(x,y,R){
        if(used+3>values.length){const more=new Float64Array(arcSpace(used+3));more.set(values);values=more;}
        values[used++]=x;values[used++]=y;values[used++]=R;
      },
      // The table as it is now. The list is not written after it.
      table(){const t=values.subarray(0,used);arcRoom.set(t,values);return t;}
    };
  }
  // The length of an array that holds n values of an arc table and grows: a quarter more.
  const ARC_ROOM=192,arcSpace=n=>Math.ceil(1.25*n)+ARC_ROOM;
  // The offsets' table (earlierSteps) starts with the pour's own arcs, so a session keeps that one: the
  // preparation, and stage 1's inputs with it, get their arcs as a view of its start, whose room ends where the
  // earlier copper's arcs begin. With no such table (no earlier copper any more) a view of the last one is
  // copied, so that it does not hold all of it.
  function shareArcs(prepared,stage1,offsets){
    const own=prepared?.arcs,table=offsets?.table;
    if(!own||own.buffer===table?.arcs.buffer)return;
    let room;
    if(table)room=table.arcs.subarray(0,table.start);
    else if(arcRoom.get(own)?.byteLength===own.buffer.byteLength)return;
    else{room=new Float64Array(arcSpace(own.length));room.set(own);}
    prepared.arcs=room.subarray(0,own.length);arcRoom.set(prepared.arcs,room);
    if(stage1?.inputs?.arcs===own)stage1.inputs.arcs=prepared.arcs;
  }
  // Scratch for the integer ring and tags of a shape that keepShape copies into its page: the two
  // arrays intShape asks for, written again for the next shape.
  const intScratch=(()=>{
    let words=new Int32Array(4096),used=0;
    const take=n=>{
      if(used+n>words.length){words=new Int32Array(Math.max(n,2*words.length));used=0;}
      const at=used;used+=n;return words.subarray(at,used);
    };
    return ()=>{used=0;return take;};
  })();
  function prepare(doc,defs,polygon,options={}){const g=prepareSteps(doc,defs,polygon,options);let r=g.next();while(!r.done)r=g.next();return r.value;}
  function* prepareSteps(doc,defs,polygon,options={},deferScale=false){
    const t0=now(),P=edged(settings(polygon),polygon,doc,defs,options),stats=options.stats||{};
    /** @type {ReturnType<typeof encode>[] & {stats?: typeof stats}} */
    const regions=[];regions.stats=stats;
    stats.polygon=P.id;stats.regions=0;
    const done={regions,stats};
    if(P.cutout||P.shelved||!COPPER.test(P.layer))return done;
    const outline=P.outline.filter(p=>Array.isArray(p)&&finite(p[0])&&finite(p[1]));
    if(outline.length<3)return done;
    const net=P.net,tol=P.arcApproximation,layer=P.layer;
    const connect=options.connect||(net?connectContext(doc,defs,options):null);
    // areaPrevious: the clearance lives as long as the refill, and must not hold the preparation it replaces.
    const gapFor=clearanceFor(doc,P,{...options,areaPrevious:null,connect,defs,owner:polygon}), trace=options.traceClearance,{asBefore}=options,inkBefore=isBefore(asBefore,BEFORE_INK),barrelsBefore=isBefore(asBefore,BEFORE_BARRELS);
    const clearance=trace?(...args)=>{const gap=gapFor(...args);trace(gap);return gap;}:gapFor;
    const shapes=[],input=[],anchors=[],spokes=[],uClass=new Map();
    // options.keyed (tile repour): every shape and anchor records the item it comes from
    // ("*" for the polygon, board and hatch); options.items pours only those items and
    // options.noGlobals leaves the polygon-wide shapes out; options.frame fixes the integer frame.
    const keyed=!!options.keyed,subset=options.items||null,globals=!options.noGlobals;let cur="*";
    // The items to read: the given ones, else this layer's list of the run (itemsByLayer), else all.
    // (read when a full preparation walks them: a pour that stands or is mended never asks)
    let scanned;
    function* scan(){
      const run=options.byLayer;
      return scanned===undefined?scanned=subset||(run?.near?yield* run.near(layer,gapFor.measures?null:clipBox(signatureArea(P,reach),1),options.slices):run?run.get(layer)||AREA_NONE:null):scanned;
    }
    // Tiled pours (a display patch until the exact repour lands) and options.earlySpokes keep the
    // relief spokes in stage 1, before the island tests; untiled pours add them in stage 3.
    const deferSpokes=!keyed&&!options.earlySpokes;
    // options.contrib (exact reuse): collects the ids of the items that gave this pour a shape, an anchor or a connect decision.
    const contrib=options.contrib||null;
    const areaKey=areaPreparationKey(doc,P,options,connect),area=options.area,rulesText=areaKey!=null?areaRulesText(doc,options,defs):null;
    let candidate=options.areaPrevious;
    const sourceRecords=areaKey!=null?new Map():null,sourceDecisions=sourceRecords?new Map():null;
    let reusedItems=0,preparedItems=0;
    const {poly,board,work}=workBox(doc,outline);
    // (A pour with no work box still reports its connect decisions: it returns after them, below.)
    const noWork=!(work[0]<work[2]&&work[1]<work[3]);
    // The clearance margin: SAFE, or 1.5 grid units where the frame is coarser than 13 nm (work
    // boxes over about 400 mm), so rounding (under 0.71 units a stage) never eats into a clearance.
    // The frame's scale is estimated from the polygon, the board and the work box; when the shapes
    // reach further, the pour is prepared again with the margin of the frame they need.
    const ox=options.frame?options.frame.ox:(work[0]+work[2])/2,oy=options.frame?options.frame.oy:(work[1]+work[3])/2;
    const reachFromOrigin=b=>Math.max(Math.abs(b[0]-ox),Math.abs(b[2]-ox),Math.abs(b[1]-oy),Math.abs(b[3]-oy));
    const workExtent=keyed?1:Math.max((work[2]-work[0])/2+CLIP_MM,(work[3]-work[1])/2+CLIP_MM,1);
    const frameScale=options.frame?.S??Math.min(1e5,LIMIT/Math.max(workExtent,reachFromOrigin(boxOf(poly)),board?reachFromOrigin(boxOf(board)):0));
    const safe=Math.max(SAFE,options.frame?0:options.safeMm||0,1.5/frameScale);
    // A coarse grid can also retain the prepared copper. Its margin and
    // origin must match, and the resulting scale is checked before using any integer shapes.
    const previous=areaKey!=null&&candidate?.key===areaKey&&candidate.rules===rulesText&&candidate.safe===safe&&candidate.ox===ox&&candidate.oy===oy&&
      Array.isArray(area.dirtyBoxes)&&area.changedItems instanceof Set&&
      (!candidate.arcs||candidate.arcs.length<=2*(candidate.initialArcLength+192))?candidate:null;
    // A preparation made for other settings is of no use to this one: let it go now, not when the
    // refill that replaces it has finished (options.releasePrevious: the session's hold on it).
    const firstFull=!candidate;
    if(candidate&&!previous){candidate=null;options.releasePrevious?.();}
    const reach=options.ruleReach||ruleReach(doc,pourRules(doc,options),options);
    // The preparation stands: no changed row gives this pour anything, so its shapes, anchors and
    // spokes are the ones it had. A pour is refilled for more than its own rows (a part moved over
    // it on another layer changes its signature, an earlier pour's copper may have changed), and
    // reading every row of its layer again to find them all the same is most of what such a refill
    // cost. A changed row gave it nothing if its record says so (none, or the record of a row that
    // gives nothing). It gives nothing now if it lies outside the area within which a row matters
    // to the pour (signatureArea, as its signature goes by), or if preparing it alone leaves no
    // shape, anchor or connect decision (as reuseInput probes).
    // The changed rows are every row changed since this preparation was made, not this job's alone
    // (area.since(seq), the holder's log of its jobs: {ids, rows, boxes}, the rows as they are now,
    // the ones the rules kit named among them; null when the log does not vouch for every job since).
    // Two things every row's part in the pour may read are in no row's record: whether the net is a
    // power path (an automatic connect style asks the parts on the net, wherever they lie) and the
    // board shape's cutouts. The preparation stands, or is mended, only while both are as they were.
    const since=previous&&previous.seq!=null&&area.narrowed&&typeof area.since==="function"?area.since(previous.seq):null;
    // The pour itself is among the changed rows, but only its island settings changed: its
    // preparation stands or is mended as if it had not (the new tests go into its final).
    const polyKey=sourceRecords?polygonPrepKey(polygon):null;
    const pourChanged=!!since&&since.ids.has(P.id)&&!(previous.polygonKey!=null&&previous.polygonKey===polyKey);
    const power=sourceRecords&&connect&&net?JSON.stringify(connect.power(net)):null;
    if(!noWork&&previous?.kept&&since&&!pourChanged&&previous.power===power&&previous.boardShape===doc.boardShape){
      let stands=true;
      for(const id of since.ids){const r=previous.sources.get(id);if(r&&(r.ns||r.na||r.nk||r.decision!==null)){stands=false;break;}}
      if(stands){
        const within=signatureArea(P,reach),probe=since.rows.filter((row,k)=>!missesSignatureArea(since.boxes[k],0,within)||copperTexts(row,doc,defs,options,options.byLayer?.memo).some(t=>t.ink&&!missesSignatureArea(boxOf(t.ink.corners.flat()),0,within)));
        if(probe.length){
          const found=new Set();
          prepare(doc,defs,polygon,{...options,connect,items:probe,noGlobals:true,contrib:found,arcs:false,stats:{},areaPrevious:null,slices:false});
          stands=!found.size;
        }
      }
      if(stands){
        const kept=previous.kept,tests=islandTests(P,net,previous.S);
        if(!sameIslandTests(kept.final,tests))kept.final={...kept.final,...tests};
        previous.seq=area.seq;
        Object.assign(stats,kept.stats);stats.polygon=P.id;stats.regions=0;stats.preparedItems={rebuilt:0,reused:previous.sources.size,stands:true};
        const job={regions,stats,task:kept.task,P,layer,net,S:previous.S,ox,oy,arcs:previous.arcs,links:kept.links,tPrepare:now()-t0,
          prior:options.priorCopper?.(P.id)??null,areaExact:true,areaPrepared:previous,
          final:kept.final,clear:{clearance,tol,work},stands:true};
        if(options.poured?.length)job.poured=options.poured;
        if(kept.spokes)job.spokes=kept.spokes;
        return job;
      }
    }
    // The decisions by connectKey, which the pads of one number in a part share. A bare barrel has its own, by its slot
    // too: it does not take over that of a land of its number, nor the land the barrel's.
    const decided=new Map(),decidedKey=(key,slot,bare)=>bare?key+"\n"+slot:key;
    const targets=items=>{if(connect)connectTargets(doc,defs,P,o=>{
      const id=o.parent?o.parent.id:o.id,d=connect.decide(o);
      if(contrib)contrib.add(id);
      if(sourceDecisions){
        let values=sourceDecisions.get(id);
        if(!values)sourceDecisions.set(id,values=[]);
        values.push(d.key,d.style,d.spokeWidth,d.entries,d.angle,d.airGap);
      }
      decided.set(decidedKey(o.key,o.slot,o.bare),d);
    },items,options.byLayer?.memo);};
    // Mending (below): the changed rows are prepared again and written over what they gave before.
    // whyFull: why this preparation reads every row (stats.preparedItems.full), for measurements.
    let whyFull=!sourceRecords?null:firstFull?"first":!previous?"other-settings":!since?"unlisted":pourChanged?"polygon":!previous.kept||!previous.layout||previous.S!==MEND_SCALE?"frame":
      previous.power!==power?"power":previous.boardShape!==doc.boardShape?"board-shape":since.rows.length>MEND_ROWS?"many-rows":null;
    const mend=since&&!noWork&&!whyFull&&!contrib&&globals?since:null;
    targets(mend?mend.rows:yield* scan());
    if(!mend&&!options.noConnections)stats.connections=[...decided.values()];
    if(noWork)return done;
    // Keeping the previous catalog numbers preserves arc identity between
    // cached shapes. Freshly gathered objects append distinct arcs (a mend appends to the table it
    // keeps: the numbers of the arcs before them stay).
    const arcSink=options.arcs===false?null:arcList(previous?.arcs);
    let extent=workExtent;
    const FAR_LIMIT=LIMIT/1e5-.01;
    const include=b=>{const r=reachFromOrigin(b);if(r>extent)extent=r;return r>FAR_LIMIT?r:null;};
    const floats=ringPages(Float64Array),arcIds=ringPages(Int32Array),integers=ringPages(Int32Array);
    // At the usual 10 nm resolution, write the integer ring as the source is
    // visited. Verify the frame against every actual extent before using it.
    // Keep the doubles for coarse frames and for callbacks that cannot be replayed.
    const gatherScale=options.frame?.S??(!deferScale&&frameScale===1e5&&!options.clearanceFor&&!trace?frameScale:null);
    // Kept Stage 1 shapes live in one packed columnar ShapeStore per pour (no per-shape JS objects).
    const prevKept=previous?.kept,prevT=prevKept?.task.shapes;
    const canRemoteSplice=!!(sourceRecords&&gatherScale!=null&&!keyed&&prevT instanceof CORE.ShapeStore&&prevT.remote&&!prevKept?.spokes);
    let store=null,deltaStore=null,spliceOps=null,mendMode=false,mendShapes=null,itemNulls=null,itemCount=0;
    const pushOp=(src,cnt)=>{
      if(!cnt)return;
      const m=spliceOps.length;
      if(m>=2){
        const ps=spliceOps[m-2],pc=spliceOps[m-1];
        if(src>=0&&ps>=0&&ps+pc===src){spliceOps[m-1]=pc+cnt;return;}
        if(src<0&&ps<0&&(~ps)+pc===~src){spliceOps[m-1]=pc+cnt;return;}
      }
      spliceOps.push(src,cnt);
    };
    const pushRemoteFlag=(flag,far)=>{
      const k=store.len++;
      if(store.len>store.cap){
        const cap=store.cap+(store.cap>>1)+64,nf=new Uint16Array(cap);
        nf.set(store.flags);store.flags=nf;store.cap=cap;
      }
      store.flags[k]=flag;
      if(far!=null)(store.farReach||=new Map()).set(k,far);
      return k;
    };
    const startStore=()=>{
      if(!(sourceRecords&&gatherScale!=null)){store=null;deltaStore=null;spliceOps=null;return;}
      if(canRemoteSplice){
        store=CORE.ShapeStore.makeRemote(prevT.length+16,prevT.baseToken||prevT.storeToken,++storeTokens,prevT.remoteBytes||0);
        deltaStore=new CORE.ShapeStore(16,512);spliceOps=[];
      }else{
        store=new CORE.ShapeStore(prevT?.length||64);deltaStore=null;spliceOps=null;
      }
    };
    if(!mend)startStore();
    const collect=(e,s)=>{
      if(!e)return;
      if(keyed)e.key=s.key;
      if(s.hatch)e.hatch=true;
      input.push(e);
    };
    const put=(s,box=boxOf(s.flat))=>{
      const far=include(box);
      if(keyed)s.key=cur;
      if(contrib&&cur!=="*")contrib.add(cur);
      if(mendMode){
        const e=intShape(s,gatherScale,ox,oy,intScratch());
        if(!e)mendShapes.push({null:true,far});
        else mendShapes.push({ring:e.ring.slice(),tags:e.tags?e.tags.slice():null,cls:e.cls,sign:e.sign,hatch:!!s.hatch,box:boxOf(e.ring),far});
        return;
      }
      if(gatherScale!=null){
        if(store){
          const q=itemCount++,e=intShape(s,gatherScale,ox,oy,intScratch());
          if(!e){(itemNulls||=[]).push(q,far);}
          else if(deltaStore){
            const dk=deltaStore.append(e.ring,e.tags,e.cls,e.sign,!!s.hatch,boxOf(e.ring),null);
            pushRemoteFlag(deltaStore.flags[dk],far);pushOp(~dk,1);
          }else store.append(e.ring,e.tags,e.cls,e.sign,!!s.hatch,boxOf(e.ring),far);
        }else collect(intShape(s,gatherScale,ox,oy,integers),s);
      }else{
        const flat=floats(s.flat.length);flat.set(s.flat);s.flat=flat;
        if(s.av){const av=arcIds(s.av.length);av.set(s.av);s.av=av;}
        if(sourceRecords)s.areaFar=far;
        shapes.push(s);
      }
    };
    const near=b=>areaOverlaps(b,work);
    const add=(cls,flat,box=undefined)=>{if(flat&&flat.length>=6)put({cls,flat,av:flat.av},box);};
    const outlines=()=>{if(globals){put({cls:CLS.A,flat:poly});if(board)put({cls:CLS.B,flat:board});}};
    if(!mend)outlines();
    const maxRule=finite(options.clearance)?options.clearance:clearanceReach(P,reach);
    const maxRelief=reliefReach(P,reach);
    const samePolygonNet=n=>!!net&&n===net;
    // SAFE (20 nm) covers rounding to the 10 nm integer grid, so measured
    // clearance is never below the rule, and copper never rounds into a zero-gap
    // obstacle (a plane void) where the keep-out check would see it.
    // cls CLS.N: the clearance kept from same-net copper the pour does not pour over (Altium's
    // Don't Pour Over Same Net Objects). A relief spoke still crosses it, as Altium's spoke tracks do.
    function obstacle(core,radius,c,cls=CLS.O){
      if(trace)return;
      // Out of reach: no ring is made. (Its corners lie at most tol, or a circle of eight sides, beyond the radius.)
      const r=radius+c+safe,out=1.09*r+tol;let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(const [x,y] of core){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
      if(x0-out>work[2]||x1+out<work[0]||y0-out>work[3]||y1+out<work[1])return;
      const flat=rounded(core,r,tol,"outer",arcSink,RING_SCRATCH);
      if(flat){const b=boxOf(flat);if(near(b))add(cls,flat,b);}
    }
    function anchor(core,radius,link,raw){
      if(trace)return;
      let flat=raw||rounded(core,radius+.002,tol,"outer",null,RING_SCRATCH);
      if(flat&&near(boxOf(flat))){
        // An anchor is kept to the end of the preparation: the scratch ring goes into a page.
        if(!raw){const kept=floats(flat.length);kept.set(flat);flat=kept;}
        if(contrib&&cur!=="*")contrib.add(cur);anchors.push({flat,link,key:cur});
      }
    }
    const PATH=[],SEGMENT=[[0,0],[0,0]];
    function path(item,itemNet,link,keepout,parent){
      const arc=pathArc(item),{fill}=item,closed=!!item.closed&&!arc,w=Math.max(0,+item.width||0);
      if(!drawsInk(item))return;
      const same=!keepout&&samePolygonNet(itemNet),radius=w/2+(arc?TRACK_CHORD_ERROR:0);
      const kind=fill&&closed?item?.fillRect?"fill":"region":item?.arc?"arc":"track";
      // (KiCad fills up to the edge of its rule areas.)
      const gap=core=>item?.planeVoid||keepout&&P.clearanceMode?0:clearance(keepout?"":itemNet||"",kind,item,parent,core[0],core,w/2);
      const reach=arc?(radius+safe+TOUCH+Math.max(0,finite(maxRule)?maxRule:gap(item.points)))/Math.cos(Math.PI/256)+tol+TRACK_CHORD_ERROR:w+maxRule*2+1;
      // A packed row's open track: its points read flat, one segment after another in the same pair.
      const n=parent||arc||closed?0:flatPoints(item,PATH);
      if(n>1&&flatFinite(PATH,n)){
        if(!near(clipBox(flatBounds(PATH,n),reach)))return;
        for(let k=2;k<2*n;k+=2){
          const [a,b]=SEGMENT;a[0]=PATH[k-2];a[1]=PATH[k-1];b[0]=PATH[k];b[1]=PATH[k+1];
          if(same)anchor(SEGMENT,w/2,link);
          if(!same||!P.pourOverSameNet)obstacle(SEGMENT,radius,gap(SEGMENT),same?CLS.N:CLS.O);
        }
        return;
      }
      for(const pts of pathRuns(item,parent,arc,clipBox(work,reach))){
        if(!arc&&!near(clipBox(Waffle.bounds(pts),reach)))continue;
        const close=closed&&pts.length>2,filled=fill&&close,avoid=!same||!P.pourOverSameNet,cls=same?CLS.N:CLS.O;
        const c=filled&&avoid?gap(pts):0;
        if(trace&&filled)continue; // A filled path made its one clearance decision above.
        for(let i=1;i<pts.length+Number(close);i++){
          const s=[pts[i-1],pts[i%pts.length]];
          if(same&&link&&w>0)anchor(s,w/2,link);
          if(avoid&&(w>0||filled))obstacle(s,radius,filled?c:gap(s),cls);
        }
        if(!filled)continue;
        let flat=pts.flat();if(same&&link)anchor(null,0,link,flat);
        if(!avoid)continue;
        if(signedArea(flat)<0)flat=reversed(flat);
        const ring=offsetRing(flat,radius+c+safe,tol,arcSink,RING_SCRATCH);
        if(ring&&near(boxOf(ring)))put({cls,flat:ring,av:ring.av,oriented:true});
      }
    }
    // A relief: the land grown by the air gap is cleared (CLS.R) except for the spokes (CLS.S).
    // As in Altium, whose spokes are tracks from the land's centre, a spoke runs from the centre
    // (a slot's end) across the land to 1 µm past its own air gap, and the land itself is not
    // cleared from it: the stored fill holds the spokes over the land. A spoke stops at its own
    // gap's edge, so it never bridges the air gap of another same-net land nearby. A hatched pour's
    // spoke is a track laid over the hatch openings, on past its gap to meet a hatch line.
    // As in Altium, whose spokes are added to the pour after its island tests, an untiled pour sets
    // its spokes aside (job.spokes). Its island tests see each spoke as a probe 1 µm beyond the
    // spoke's end (the anchor records the land too): copper the air gap cuts off goes with the island
    // tests. Stage 3 (spokeStage) then draws what of each probed spoke survives the obstacles and
    // joins the land to that copper, and links copper to the land only through such a spoke: a
    // spoke cut on its way, or one the polygon outline clips short of the land, connects nothing.
    // Tiled pours (and options.earlySpokes) draw the spokes in the one overlay and link the land.
    // drill: that of a land with a part of its wall past it: its air gap is cleared too, and the spokes run past both.
    function relief(pc,d,link,drill=null){
      if(trace)return;
      const hatched=P.fillMode==="hatched",airGap=d.airGap,cw=d.spokeWidth/2,fallback=Math.max(Math.hypot(pc.w,pc.h)/2,pc.reach)+airGap+Math.max(d.spokeWidth,airGap)+.05;
      // A rectangular land's air gap keeps the land's square corners, as Altium cuts it.
      const gap=!P.powerPlane&&pc.core.length===4&&!(pc.radius>1e-9)&&mitred(pc.core,airGap)||rounded(pc.core,pc.radius+airGap,tol,"outer",arcSink);
      add(CLS.R,gap);
      const around=drill&&rounded(drill.core,drill.radius+airGap,tol,"outer",arcSink);if(around)add(CLS.R,around);
      if(P.powerPlane){
        // A negative plane has no separate land flash. The inner contour of
        // its thermal aperture is copper, including the mouth of the barrel.
        const pad=rounded(pc.core,pc.radius,tol,"inner");
        if(pad)put({cls:CLS.R,flat:signedArea(pad)>0?reversed(pad):pad,oriented:true});
      }
      const base=pc.angle+(d.angle===45?45:0);
      // landed: a spoke is in the one overlay, so the land itself is an anchor.
      let landed=!deferSpokes,land=null;
      for(let k=0;k<4;k+=d.entries===2?2:1){
        const angle=base+k*90,dir=angle?Waffle.rotate([1,0],angle):[1,0],origin=spokeOrigin(pc,dir);
        const frame={x:origin[0],y:origin[1],angle},past=P.powerPlane?null:spokeReach(gap,origin,dir,cw),far=past!=null&&around?Math.max(past,spokeReach(around,origin,dir,cw)??0):past;
        const reach=far==null?fallback:hatched?Math.max(far+.001,fallback):far+.001;
        const spoke=[[0,-cw],[reach,-cw],[reach,cw],[0,cw]].flatMap(q=>world(q[0],q[1],frame));
        if(far==null||!deferSpokes){add(CLS.S,spoke);landed=true;continue;}
        const h=cw/2,at=anchors.length;
        anchor(null,0,link,[[far+.002,-h],[Math.max(far+.003,reach),-h],[Math.max(far+.003,reach),h],[far+.002,h]].flatMap(q=>world(q[0],q[1],frame)));
        // A probe outside the work box meets no copper: that spoke is not drawn.
        if(anchors.length===at)continue;
        anchors[at].land=land||=rounded(pc.core,pc.radius+.002,tol,"outer");
        if(spoke.length>=6&&near(boxOf(spoke)))spokes.push({flat:spoke,anchor:at});
      }
      if(landed){anchor(pc.core,pc.radius,link);if(drill)anchor(drill.core,drill.radius,link);}
    }
    // A land's clearance. Altium cuts a rectangular land's clearance with square corners (as its
    // relief air gap), seen in the stored fill of public boards; other lands grow with round corners.
    function landObstacle(pc,c){
      const flat=!trace&&!P.powerPlane&&pc.core.length===4&&!(pc.radius>1e-9)?mitred(pc.core,c+safe):null;
      if(flat){if(near(boxOf(flat)))add(CLS.O,flat);}
      else obstacle(pc.core,pc.radius,c);
    }
    function pad(p,parent,link,index){
      const on=WaffleLayers.padLayer(parent,p);
      if(asBefore===BEFORE_HOLES?!WaffleLayers.onLayer(on,layer,p):!reachesLayer(p,on,layer))return;
      let pc=runLand(options.byLayer?.memo,doc,p,parent,layer,index);if(!pc||barrelsBefore&&pc.unseen)return;
      const extent=Math.max(pc.w,pc.h,pc.reach*2,+p.slotLength||0)+maxRule*2+maxRelief+2;
      const reached=at=>near(clipBox([...at,...at],extent));
      if(!reached(pc.center)&&(asBefore||!pc.nominal||!reached(pc.nominal.at)))return; // (A land may lie far beside its hole.)
      const itemNet=parent&&own(parent.pinNets,p.number)?parent.pinNets[p.number]:p.net||"";
      // A bare barrel of the pour's net is joined as its land would be; of another net it is a hole of that net. So is
      // one whose region lacks the layer.
      const bare=pc.bare&&!barrelsBefore||pc.absent&&p.plated!==false&&!samePolygonNet(itemNet),wall=bare&&!pc.absent&&samePolygonNet(itemNet),part=pc.wall&&!asBefore;
      if(wall)pc=barrelLand(p,pc);
      const hole=pc.holeOnly;
      // Its drill here without a land, for the gap its rule asks (wallGap); in a region without the layer too.
      const open=(hole||wall)&&WaffleLayers.holeOn(p,parent,layer,null)?(pc.bare||pc.absent&&p.plated!==false)&&!P.powerPlane?WALL:HOLE:0;
      if(P.powerPlane&&pc.drill>0){
        const joined=!hole&&p.plated!==false&&samePolygonNet(itemNet);
        pc=drilledShape(p,pc,joined?P.powerPlane[p.kind==="via"?"via":"pad"]?.expansion||0:0);
        if(!joined){obstacle(pc.core,pc.radius,clearance(itemNet||"","hole",p,parent,pc.center,pc.core,pc.radius));return;}
      }
      if(hole||(pc.drill>0&&p.plated===false)){
        // (A bare barrel and an unplated hole have the net of their pad, and are where they are and not where a land
        // is: signed in bareTerms.)
        const named=bare||p.plated===false&&!isBefore(asBefore,BEFORE_LANDLESS),drill=drilledShape(p,pc),c=clearance(named?itemNet||"":"","hole",p,parent,asBefore?pc.center:drill.center,drill.core,drill.radius,open);
        obstacle(drill.core,drill.radius,c);
        // An unplated land is never joined (contactRegions leaves it out, as connectivity's ratsnest makes it
        // optional): the pour keeps clear of it, another net's pour by the DRC's gap to the land's net.
        if(!hole)obstacle(pc.core,pc.radius,clearance(samePolygonNet(itemNet)?"":itemNet||"","th",p,parent,pc.center,pc.core,pc.radius));
        return;
      }
      const isVia=p.kind==="via",kind=wall?"hole":isVia?"via":pc.drill>0?"th":"smd";
      if(samePolygonNet(itemNet)){
        const key=decidedKey(connectKey(P,p,parent,link[0],index),link[1],wall);
        // A same-net land the outline does not reach (its centre and corners lie outside) can still
        // meet the copper: it connects by its own rule too.
        let d=decided.get(key);
        if(!d&&connect){
          const def=parent?defs?.get?.(parent.def):undefined,fp=parent?partFp(defs,parent,doc):null,o=connectTarget(doc,P,p,parent,link[0],link[1],index,fp,def,null);
          if(o){d=connect.decide(o);decided.set(key,d);}
        }
        d||={style:isVia?"direct":"relief",spokeWidth:P.reliefConductorWidth,entries:P.reliefEntries,angle:P.reliefAngle,airGap:P.reliefAirGap};
        // (A wall with a part past its land is joined as its land is, and kept clear of as it is.)
        const drill=part&&!P.powerPlane?barrelLand(p,pc):null;
        if(d.style==="relief"){
          const apart=drill&&besideDrill(pc,drill);
          relief(pc,d,link,apart?null:drill);if(apart)relief(drill,d,link);
        }
        else if(d.style==="none"){
          landObstacle(pc,clearance(itemNet,kind,p,parent,pc.center,pc.core,pc.radius,open));
          if(drill)obstacle(drill.core,drill.radius,clearance(itemNet,"hole",p,parent,drill.center,drill.core,drill.radius,WALL));
        }else{anchor(pc.core,pc.radius,link);if(drill)anchor(drill.core,drill.radius,link);}
        return;
      }
      const c=clearance(itemNet,kind,p,parent,pc.center,pc.core,pc.radius);
      landObstacle(pc,c);
      // A plated barrel of another net also keeps the rule's hole clearance (Altium's Poly-Hole
      // cell), measured from the drill, wherever that reaches past the land's own clearance. Only
      // a gap that shapes copper enters the clearance trace (pour signatures stay as they were).
      if(part){
        const drill=drilledShape(p,pc);
        obstacle(drill.core,drill.radius,clearance(itemNet,"hole",p,parent,drill.center,drill.core,drill.radius,WALL));
      }else if(pc.drill>0&&!P.powerPlane&&gapFor.holeCell!==noHoleCell){
        const drill=drilledShape(p,pc),h=gapFor.holeCell(itemNet,p,parent,drill.center,drill.core,drill.radius);
        if(h!=null&&h>c+1e-9&&holeReach(drill,h,pc,c)){trace?.(h);obstacle(drill.core,drill.radius,h);}
      }
    }
    function texts(i){
      for(const {source,parent,layer:on,ink} of copperTexts(i,doc,defs,options,options.byLayer?.memo))
        if(on===layer&&ink)landObstacle({core:ink.corners,radius:0},clearance(source.net||"","text",source,parent,ink.corners[0],ink.corners));
    }
    function textBefore(s,frame,itemNet){const box=guessedBox(s,frame);if(box)clearance(itemNet,"text",s,frame,box[0],box);}
    const isKeepout=l=>/^keep-?out/i.test(l||"");
    // What row i gives the pour: its shapes, anchors and spokes, added to the lists. A trace with options.asBefore reads
    // text and footprint copper as a pour did before (signInkSteps).
    const gather=i=>{
      const id=i.id;
      switch(i.kind){
        case "track":case "graphic":{
          if(i.sourcePour!=null&&i.sourcePour===P.id||((i.keepout||isKeepout(i.layer))&&!Waffle.keepoutBlocks(i,"copper")))break;
          if(i.layer===layer)path(i,i.net||"",[id,0],!!i.keepout);
          else if(isKeepout(i.layer))path(i,"",null,true);
          break;
        }
        case "via":pad(i,null,[id,0]);break;
        case "pad":pad(i,null,[id,0]);break;
        case "label":if(!inkBefore)texts(i);else if(i.layer===layer)textBefore(i,null,"");break;
        case "polygon":{
          if(i.id!==P.id&&i.cutout&&(i.layer===layer||i.layer==="Multi")){
            const pts=outlineOf(i);if(pts.length>=3)add(CLS.O,pts.flatMap(p=>[+p[0],+p[1]]));
          }
          break;
        }
        case "part":{
          const fp=partFp(defs,i,doc);if(!fp)break;
          runPads(options.byLayer?.memo,fp).forEach((p,j)=>pad(p,i,[id,"pad"+j],j));
          const joined=WaffleLandContours.joinedToNet(i,defs,doc);
          (inkBefore?fp.shapes||[]:WaffleLandContours.partShapes(i,defs,doc)).forEach((s,j)=>{
            const l=WaffleLayers.shapeLayer(i,s),allKeep=isKeepout(l),keep=allKeep||s.keepout===true;
            if(!allKeep&&!(inkBefore&&!s.cutout?l===layer:WaffleLayers.onLayer(l,layer)))return;
            if(s.cutout){
              if(s.points?.length>=3)add(CLS.O,s.points.flatMap(p=>world(p[0],p[1],i)));
              return;
            }
            if(keep&&!Waffle.keepoutBlocks(s,"copper"))return;
            // Copper that is not joined to its net on this layer keeps no island: the pour runs over it, and gives no link.
            const sNet=keep?"":s.net||"",link=samePolygonNet(sNet)&&joined(s,j,layer)?[id,"shape"+j]:null;
            if(s.kind==="path")path(s,sNet,link,keep,i);
            else if(s.kind==="circle"){
              const c=world(s.x,s.y,i),r=(+s.r||0)+(+s.width||0)/2;
              const same=samePolygonNet(sNet);
              if(same){if(link)anchor([c],r,link);if(P.pourOverSameNet)return;}
              obstacle([c],r,keep?P.clearanceMode?0:clearance(""):clearance(sNet,s.fill?"region":"track",s,i,c),same?CLS.N:CLS.O);
            }else if(inkBefore&&s.kind==="text"&&!keep)textBefore(s,i,sNet);
          });
          if(!inkBefore)texts(i);
          break;
        }
      }
    };
    // The record of a row that gives the pour nothing: one for every pour, not one a pour (a board of
    // 70,000 items with 30 pours refilled would otherwise hold two million records).
    const nothingRecord=(i,def,footprint)=>{
      let record=areaNothing.get(i);
      if(!record||record.def!==def||record.footprint!==footprint){record={item:i,def,footprint,decision:null,inputAt:0,ns:0,ni:0,anchorAt:0,na:0,spokeAt:0,nk:0,nulls:null};areaNothing.set(i,record);}
      return record;
    };
    const decisionKey=id=>{
      const v=sourceDecisions?.get(id);
      if(!v)return null;
      const h=fastHasher();for(let k=0;k<v.length;k++)h.value(v[k]);
      return h.hex();
    };
    const hasGiven=r=>!!r&&(r.ns>0||r.na>0||r.nk>0||r.decision!==null);
    const sameNullPos=(a,b)=>{
      if(!a&&!b)return true;
      if(!a||!b||a.length!==b.length)return false;
      for(let k=0;k<a.length;k+=2)if(a[k]!==b[k])return false;
      return true;
    };
    let tick=0;
    // Mending. A pour is prepared from every row of its layer, though a refill follows the change of
    // a few. The preparation it has (previous) holds what each row gave and where in the task's
    // lists that lies (inputAt, anchorAt, spokeAt), so the changed rows alone are prepared again and
    // each one's shapes, anchors and spokes are written over the ones it gave before: the task is
    // the one a full preparation makes, in the same order.
    if(mend&&gatherScale===previous.S&&previous.kept.task.shapes instanceof CORE.ShapeStore){
      const kept=previous.kept,T=kept.task.shapes,sp=kept.spokes,edits=[],here=new Set();
      const intRing=flat=>{const ring=new Int32Array(flat.length);for(let q=0;q<flat.length;q+=2){ring[q]=Math.round((flat[q]-ox)*previous.S);ring[q+1]=Math.round((flat[q+1]-oy)*previous.S);}return ring;};
      let ok=true,anchored=false,spoked=false;
      mendMode=true;mendShapes=[];
      for(const i of mend.rows){
        const id=i.id,old=previous.sources.get(id),had=hasGiven(old);
        const s0=mendShapes.length,a0=anchors.length,k0=spokes.length;
        here.add(id);cur=id;gather(i);
        const def=i.kind==="part"?defs?.get?.(i.def):null,footprint=def?partFp(defs,i,doc):null,decision=decisionKey(id);
        const ns=mendShapes.length-s0,na=anchors.length-a0,nk=spokes.length-k0;
        if(decision===null&&!ns&&!na&&!nk&&!had){if(old)edits.push({id,record:nothingRecord(i,def,footprint)});continue;}
        if(!had||old.ns!==ns||old.na!==na||old.nk!==nk||(old.decision===null)!==(decision===null)){ok=false;whyFull=!had?"new-giver":"count";break;}
        let ni=0,curNulls=null;
        for(let q=0;q<ns;q++){const m=mendShapes[s0+q];if(m.null)(curNulls||=[]).push(q,m.far);else ni++;}
        if(old.ni!==ni||!sameNullPos(old.nulls,curNulls)){ok=false;break;}
        if(kept.final.morph){
          let at=old.inputAt;
          for(let q=0;ok&&q<ns;q++){const m=mendShapes[s0+q];if(m.null)continue;if(T.cls(at++)===CLS.S||m.cls===CLS.S)ok=false;}
        }
        const rings=[],lands=[],spokeShapes=[];
        for(let q=0;ok&&q<na;q++){
          const a=anchors[a0+q],land=a.land&&a.land.length>=6?intRing(a.land):null;
          const oldLand=sp?sp.lands[old.anchorAt+q]:null;
          if(!land!==!oldLand||land&&!sp)ok=false;
          rings.push(intRing(a.flat));lands.push(land);
        }
        for(let q=0;ok&&q<nk;q++){
          const k=spokes[k0+q],e=intShape({cls:CLS.S,flat:k.flat},previous.S,ox,oy,integers);
          const oldOffset=sp&&kept.spokesExact?sp.rings[old.spokeAt+q].anchor-old.anchorAt:-1;
          if(!e||k.anchor-a0!==oldOffset||!sp||!kept.spokesExact)ok=false;
          spokeShapes.push(e);
        }
        if(!ok)break;
        if(na)anchored=true;if(nk)spoked=true;
        if(spoked&&T.remote){ok=false;whyFull="spokes";break;}
        edits.push({id,i,old,def,footprint,decision,s0,a0,ns,ni,nulls:curNulls,na,nk,rings,lands,spokeShapes});
      }
      mendMode=false;
      // A row no longer on the board gave nothing, or the pour is prepared in full.
      if(ok)for(const id of mend.ids){
        if(here.has(id))continue;
        const old=previous.sources.get(id);
        if(hasGiven(old)){ok=false;whyFull="removed";break;}
        if(old)edits.push({id,gone:true});
      }
      // The frame holds while the new shapes lie within it.
      if(ok&&Math.min(1e5,LIMIT/extent)!==previous.S)ok=false;
      // The connect decisions listed for the pour, in the rows' order: a changed row's replace its own.
      const listed=options.noConnections?null:kept.stats.connections;
      if(ok&&listed)for(const e of edits)if(e.old&&e.decision!==null&&!listed.some(d=>d.id===e.id)){ok=false;break;}
      if(ok){
        if(listed)for(const e of edits){
          if(!e.old||e.decision===null)continue;
          const at=listed.findIndex(d=>d.id===e.id);
          let n=1;while(at+n<listed.length&&listed[at+n].id===e.id)n++;
          const fresh=[];for(const d of decided.values())if(d.id===e.id)fresh.push(d);
          listed.splice(at,n,...fresh);
        }
        const tests=islandTests(P,net,previous.S);
        let final=anchored?{...kept.final,anchors:kept.final.anchors.slice()}:kept.final;const links=anchored?kept.links.slice():kept.links;
        if(!sameIslandTests(final,tests))final={...final,...tests};
        if(anchored&&sp){sp.lands=sp.lands.slice();sp.anchors=sp.anchors.slice();}
        let envAgain=spoked;
        // The places of the task this mend writes, for the solve worker that keeps its plan
        // (repourParallel follow): a task whose list outgrew TASK_CHANGES is sent whole.
        const changes=kept.task.changes||=[];
        for(const e of edits){
          if(e.gone){previous.sources.delete(e.id);continue;}
          if(e.record){previous.sources.set(e.id,e.record);continue;}
          const {old}=e;
          let at=old.inputAt;
          for(let q=0;q<e.ns;q++){
            const b=mendShapes[e.s0+q];
            if(b.null)continue;
            if(changes.length<TASK_CHANGES)changes.push(at);else kept.task.changesLost=true;
            if(T.remote)T.setRemote(at,b.ring,b.tags,b.cls,b.sign,b.hatch,b.box,b.far);
            else T.set(at,b.ring,b.tags,b.cls,b.sign,b.hatch,b.box,b.far);
            // What can cut a spoke (job.spokes.env): kept sorted by slot index and updated in place
            // via binary search so multiple edits in one mend never read stale indices.
            if(sp&&!envAgain){
              let lo=0,hi=sp.env.length;
              while(lo<hi){const mid=(lo+hi)>>1;if(sp.env[mid].slot<at)lo=mid+1;else hi=mid;}
              const was=lo<sp.env.length&&sp.env[lo].slot===at?lo:-1;
              const nowOver=b.cls===CLS.O&&!b.hatch&&spokeOver(sp,b.box);
              if(was>=0&&nowOver)sp.env[was]={cls:b.cls,sign:b.sign,ring:b.ring,tags:b.tags,slot:at};
              else if(was>=0&&!nowOver)sp.env.splice(was,1);
              else if(was<0&&nowOver)sp.env.splice(lo,0,{cls:b.cls,sign:b.sign,ring:b.ring,tags:b.tags,slot:at});
            }
            at++;
          }
          for(let q=0;q<e.na;q++){
            const k=old.anchorAt+q,a=anchors[e.a0+q];
            final.anchors[k]=e.rings[q];links[k]=a.link;
            if(sp){sp.lands[k]=e.lands[q];sp.anchors[k]=e.lands[q]||e.rings[q];}
          }
          for(let q=0;q<e.nk;q++){
            const k=e.spokeShapes[q],offset=sp.rings[old.spokeAt+q].anchor-old.anchorAt;
            sp.rings[old.spokeAt+q]={ring:k.ring,sign:k.sign,anchor:old.anchorAt+offset};
          }
          previous.sources.set(e.id,{item:e.i,def:e.def,footprint:e.footprint,decision:e.decision,
            inputAt:old.inputAt,ns:e.ns,ni:e.ni,nulls:e.nulls,anchorAt:old.anchorAt,na:e.na,spokeAt:old.spokeAt,nk:e.nk});
        }
        if(sp&&spoked)sp.grid=null;
        if(sp&&envAgain)sp.env=spokeEnv(sp.rings,T,previous.S);
        kept.final=final;kept.links=links;previous.seq=area.seq;
        Object.assign(stats,kept.stats);stats.polygon=P.id;stats.regions=0;
        stats.preparedItems={rebuilt:edits.length,reused:previous.sources.size-edits.length,mended:true};
        previous.arcs=arcSink&&arcSink.table();
        const job={regions,stats,task:kept.task,P,layer,net,S:previous.S,ox,oy,arcs:previous.arcs,links,tPrepare:now()-t0,
          prior:options.priorCopper?.(P.id)??null,areaExact:true,areaPrepared:previous,
          final,clear:{clearance,tol,work}};
        if(options.poured?.length)job.poured=options.poured;
        if(sp)job.spokes=sp;
        return job;
      }
      // Not as many as before somewhere: from every row.
      whyFull||="shape";
      mendShapes=null;shapes.length=0;input.length=0;anchors.length=0;spokes.length=0;decided.clear();sourceDecisions.clear();extent=workExtent;
      startStore();
      targets(yield* scan());if(!options.noConnections)stats.connections=[...decided.values()];
      outlines();
    }else if(mend){startStore();targets(yield* scan());if(!options.noConnections)stats.connections=[...decided.values()];outlines();}
    const reuseOk=!previous||previous.seq===area?.seq||!!since||typeof area?.since!=="function";
    const reuseChanged=since?since.ids:area?.changedItems;
    const prevStore=prevT instanceof CORE.ShapeStore&&(!prevT.remote||!!deltaStore)?prevT:null,prevF=prevKept?.final,prevL=prevKept?.links,prevSp=prevKept?.spokes;
    for(const i of (yield* scan())||doc.items||[]){
      if(options.slices&&++tick%SLICE_CHUNK===0)yield;
      if(trace)options.traceItem?.(i);
      const id=i.id;cur=id;
      const old=previous?.sources.get(id),def=sourceRecords&&i.kind==="part"?defs?.get?.(i.def):null;
      const footprint=def?partFp(defs,i,doc):null,decision=decisionKey(id);
      if(reuseOk&&old&&prevStore&&!sourceRecords.has(id)&&old.item===i&&old.def===def&&old.footprint===footprint&&old.decision===decision&&!reuseChanged.has(id)){
        const base=anchors.length,prevIn=old.inputAt,prevAn=old.anchorAt,prevSpAt=old.spokeAt;
        if(old.nulls)for(let q=1;q<old.nulls.length;q+=2){const f=old.nulls[q];if(f!=null&&f>extent)extent=f;}
        const nextIn=store?store.length:shapes.length;
        if(deltaStore){
          if(old.ni){
            pushOp(prevIn,old.ni);
            for(let q=0;q<old.ni;q++){
              const sk=prevIn+q,far=prevStore.farReach?.get(sk);
              if(far!=null&&far>extent)extent=far;
              pushRemoteFlag(prevStore.flags[sk],far);
            }
          }
        }else if(store){
          for(let q=0;q<old.ni;q++){
            const sk=prevIn+q,far=prevStore.farReach?.get(sk);
            if(far!=null&&far>extent)extent=far;
            store.copyFrom(prevStore,sk);
          }
        }else if(old.ni){
          for(let q=0;q<old.ni;q++){
            const sk=prevIn+q,far=prevStore.farReach?.get(sk);
            if(far!=null&&far>extent)extent=far;
            shapes.push({fromStore:prevStore,fromAt:sk});
          }
        }
        const next=hasGiven(old)?{item:i,def,footprint,decision,inputAt:nextIn,ns:old.ns,ni:old.ni,nulls:old.nulls,anchorAt:base,na:old.na,spokeAt:spokes.length,nk:old.nk,
          ...(store?null:{shapeStart:nextIn,shapeEnd:shapes.length,reusedNulls:old.nulls})}:old;
        for(let q=0;q<old.na;q++){
          const k=prevAn+q;
          anchors.push({link:prevL[k],areaRing:prevF.anchors[k],areaLand:prevSp?prevSp.lands[k]:null});
        }
        if(old.spokes){
          for(const k of old.spokes)spokes.push({areaInteger:k.areaInteger,anchor:base+k.offset});
        }else if(old.nk){
          for(let q=0;q<old.nk;q++){const sr=prevSp.rings[prevSpAt+q];spokes.push({areaInteger:sr,anchor:base+(sr.anchor-prevAn)});}
        }
        sourceRecords.set(id,next);reusedItems++;
        continue;
      }
      const shapeStart=shapes.length,anchorStart=anchors.length,spokeStart=spokes.length,inputAt=store?store.length:input.length;
      itemCount=0;itemNulls=null;
      gather(i);
      if(sourceRecords){
        const ns=store?itemCount:shapes.length-shapeStart,ni=store?store.length-inputAt:0,na=anchors.length-anchorStart,nk=spokes.length-spokeStart;
        const nothing=decision===null&&!ns&&!na&&!nk;
        if(nothing)sourceRecords.set(id,nothingRecord(i,def,footprint));
        else if(store){
          sourceRecords.set(id,{item:i,def,footprint,decision,inputAt,ns,ni,nulls:itemNulls,anchorAt:anchorStart,na,spokeAt:spokeStart,nk});
        }else{
          sourceRecords.set(id,{item:i,def,footprint,decision,inputAt:0,ns,ni:0,nulls:null,anchorAt:anchorStart,na,spokeAt:spokeStart,nk,
            shapeStart,shapeEnd:shapes.length});
        }
        preparedItems++;
      }
    }
    if(trace)return done; // Only the actual clearance decisions were requested.
    cur="*";
    // Polygons poured earlier (lower pour index) on this layer and another net.
    // Keyed (tile) pours list them instead: the tile engine clears them from their tiles.
    const earlier=[];
    if(keyed)for(const q of options.earlier||[]){
      if(q.layer!==layer||q.id===P.id)continue;
      if(net&&(q.net||"")===net){
        if(P.removeDeadCopper)earlier.push({id:q.id,c:TOUCH,sameNet:true});
        continue;
      }
      earlier.push({id:q.id,c:clearance(q.net||"","poly",q)});
    }
    // Untiled pours clear the earlier copper in a second stage (earlierSteps, stage2Steps): the
    // task built here is stage 1, the pour less every object, which reads no other pour.
    // Hatched fill (flex regions): a grid of square openings leaves copper
    // lines of hatchWidth at hatchPitch, rotated by hatchAngle. Only cells
    // over the work box are visited, and only cells whose opening can reach
    // the pour are added. Every opening is a hole of the poured region, and a
    // region holds at most 65535 holes (pcbDrawing.pours), so a pour needing
    // more than HATCH_MAX openings is poured solid with a loud warning: the
    // stats and every region carry hatchSkipped, the pour dialog and the
    // Flex Copper Hatching DRC report it.
    if(globals&&P.fillMode==="hatched"){
      const p=P.hatchPitch,h=(p-P.hatchWidth)/2,a=P.hatchAngle*Math.PI/180,c=Math.cos(a),sn=Math.sin(a);
      const cx=(work[0]+work[2])/2,cy=(work[1]+work[3])/2;
      const U=(x,y)=>(x-cx)*c+(y-cy)*sn,V=(x,y)=>-(x-cx)*sn+(y-cy)*c;
      const cs=[[work[0],work[1]],[work[2],work[1]],[work[2],work[3]],[work[0],work[3]]];
      const us=cs.map(q=>U(q[0],q[1])),vs=cs.map(q=>V(q[0],q[1]));
      const i0=Math.floor((Math.min(...us)-p)/p)-1,i1=Math.ceil((Math.max(...us)+p)/p),j0=Math.floor((Math.min(...vs)-p)/p)-1,j1=Math.ceil((Math.max(...vs)+p)/p);
      const r=h*Math.SQRT2,pb=boxOf(poly);
      const cells=[];let over=false;
      for(let i=i0;i<=i1&&!over;i++)for(let j=j0;j<=j1;j++){
        const u=i*p+p/2,v=j*p+p/2,x=cx+u*c-v*sn,y=cy+u*sn+v*c;
        if(x<work[0]-r||x>work[2]+r||y<work[1]-r||y>work[3]+r||x<pb[0]-r||x>pb[2]+r||y<pb[1]-r||y>pb[3]+r)continue;
        cells.push(x,y);
        if(cells.length>2*HATCH_SCAN){over=true;break;}
      }
      // Openings wholly outside the outline are no holes: count the inside
      // ones before giving up on a large or irregular pour.
      let holes=cells.length/2;
      if(holes>HATCH_MAX&&!over){holes=0;for(let k=0;k<cells.length;k+=2)if(ringHas(poly,cells[k],cells[k+1]))holes++;}
      if(over||holes>HATCH_MAX){
        stats.hatchSkipped=true;stats.hatchOpenings=over?Infinity:holes;
        stats.warning="Hatched pour needs "+(over?"over "+HATCH_SCAN:holes)+" openings, above the "+HATCH_MAX+" a poured region can hold: poured SOLID. Split the polygon or use a larger grid size.";
      }else for(let k=0;k<cells.length;k+=2){
        const x=cells[k],y=cells[k+1],q=[];
        for(const [du,dv] of [[-h,-h],[h,-h],[h,h],[-h,h]])q.push(x+du*c-dv*sn,y+du*sn+dv*c);
        // An opening of the fill, not an object: stage 3 does not cut a spoke track with it.
        if(q.length>=6)put({cls:CLS.O,flat:q,hatch:true});
      }
    }
    if(globals&&board&&P.boardClearance>0){
      const n=board.length>>1;
      for(let i=0;i<n;i++){const j=(i+1)%n;obstacle([[board[2*i],board[2*i+1]],[board[2*j],board[2*j+1]]],0,P.boardClearance);}
    }
    // Board cutouts are removed from the pour, with the board clearance around them, also around one beside the pour.
    for(const {ring,box} of globals?boardCutouts(doc).list:[]){
      if(near(box))add(CLS.O,ring.flat());
      if(P.boardClearance>0&&areaOverlaps(box,clipBox(work,P.boardClearance+1)))ring.forEach((p,i)=>obstacle([p,ring[(i+1)%ring.length]],0,P.boardClearance));
    }
    // Where the pour's layer ends inside the board, the pour ends too, with the same clearance.
    const ends=globals?layerEnds(doc,defs,P):null;
    if(ends?.error)throw Error(ends.error);
    if(ends?.uncertain)stats.warning=[stats.warning,uncertainText([P.layer])].filter(Boolean).join(" ");
    for(const {outline,holes} of ends?.islands||[]){
      add(CLS.O,outline.flat());
      for(const h of holes){const flat=h.flat();put({cls:CLS.O,flat:signedArea(flat)>0?reversed(flat):flat,oriented:true});}
      for(const ring of [outline,...holes])ring.forEach((p,i)=>obstacle([p,ring[(i+1)%ring.length]],0,P.boardClearance));
    }
    // Integer frame: 10 nm resolution unless the geometry is too large
    // for exact 2^24 coordinates.
    // A fixed frame (tile updates) holds only while the new shapes fit it.
    if(options.frame&&extent>options.frame.extent)return {...done,frameOverflow:true};
    const S=options.frame?options.frame.S:Math.min(1e5,LIMIT/extent),toInt=v=>Math.round(v*S);
    if(previous&&S!==previous.S)return yield* prepareSteps(doc,defs,polygon,{...options,areaPrevious:null},true);
    if(1.5/S>safe*(1+1e-9))return yield* prepareSteps(doc,defs,polygon,{...options,safeMm:1.5/S*1.01},true);
    if(gatherScale!=null&&S!==gatherScale)return yield* prepareSteps(doc,defs,polygon,options,true);
    if(gatherScale==null){
      if(sourceRecords){
        store=new CORE.ShapeStore(shapes.length||64);
        const startOf=new Int32Array(shapes.length+1);
        for(let i=0;i<shapes.length;i++){
          if(options.slices&&++tick%SLICE_CHUNK===0)yield;
          startOf[i]=store.length;
          const s=shapes[i];
          if(s.fromStore){store.copyFrom(s.fromStore,s.fromAt);continue;}
          const e=intShape(s,S,ox,oy,intScratch());
          if(e)store.append(e.ring,e.tags,e.cls,e.sign,!!s.hatch,boxOf(e.ring),s.areaFar??null);
        }
        startOf[shapes.length]=store.length;
        for(const r of sourceRecords.values()){
          if(r.shapeStart==null)continue;
          const s0=r.shapeStart,s1=r.shapeEnd;
          r.inputAt=startOf[s0];r.ni=startOf[s1]-r.inputAt;
          if("reusedNulls" in r){r.nulls=r.reusedNulls;delete r.reusedNulls;}
          else if(r.ni<r.ns){
            const nulls=[];
            for(let i=s0;i<s1;i++)if(startOf[i+1]===startOf[i])nulls.push(i-s0,shapes[i].areaFar??null);
            r.nulls=nulls;
          }
          // (Last added first: any other order leaves V8 a dictionary for every record.)
          delete r.shapeEnd;delete r.shapeStart;
        }
      }else for(let i=0;i<shapes.length;i++){
        if(options.slices&&++tick%SLICE_CHUNK===0)yield;
        const s=shapes[i];shapes[i]=null;collect(intShape(s,S,ox,oy,integers),s);
      }
    }
    if(deltaStore){
      deltaStore.trim();
      if(store.len<store.cap){store.flags=store.flags.slice(0,store.len);store.cap=store.len;}
      store.pendingSplice={ops:Int32Array.from(spliceOps),delta:deltaStore};
    }else if(store)store.trim();
    const taskShapes=store||input;
    // The spokes set aside (stage 3): integer rings, each with the index of its probe anchor.
    const spokeRings=[];
    for(const k of spokes){
      const e="areaInteger" in k?k.areaInteger:intShape({cls:CLS.S,flat:k.flat},S,ox,oy,integers);
      if(sourceRecords)k.areaInteger=e;
      if(e)spokeRings.push({ring:e.ring,sign:e.sign,anchor:k.anchor});
    }
    const K=6+uClass.size,hasBoard=!!board;
    // Dead copper: islands must touch a same-net object on this layer.
    const intRing=flat=>{const ring=new Int32Array(flat.length);for(let i=0;i<flat.length;i+=2){ring[i]=toInt(flat[i]-ox);ring[i+1]=toInt(flat[i+1]-oy);}return ring;};
    const final={...islandTests(P,net,S),
      anchors:anchors.map(a=>{
        if(a.areaRing)return a.areaRing;
        const ring=intRing(a.flat);
        if(sourceRecords)a.areaRing=ring;
        return ring;
      })};
    // A spoke's probe anchor stands for its land (stage 3 links through drawn spokes only): the land, per anchor, or null.
    let probed=false;
    const lands=anchors.map(a=>{
      if("areaLand" in a){probed||=!!a.areaLand;return a.areaLand;}
      const ring=a.land&&a.land.length>=6?intRing(a.land):null;probed||=!!ring;
      if(sourceRecords)a.areaLand=ring;
      return ring;
    });
    // If a remote-splice prepare unexpectedly gained thermal spokes or morph needs early spoke rings, fall back to a full local prepare.
    if(deltaStore&&(probed||!keyed&&(P.fillMode==="outline"||removesNecks(P))&&store.flags.some(f=>(f>>>3)===4))){
      return yield* prepareSteps(doc,defs,polygon,{...options,areaPrevious:null},deferScale);
    }
    // Remove Necks / Outlines Only (PourCore shapeIslands) on the final copper of an untiled pour.
    if(!keyed){const m=morphOf(P,S,taskShapes);if(m)final.morph=m;}
    // Tiled pours solve in one stage; untiled ones in two: this task leaves the island tests to stage 2.
    const task=keyed?{shapes:taskShapes,K,hasBoard,...final}:{shapes:taskShapes,K,hasBoard,removeDead:false,minArea:0,minSize:0,anchors:[]};
    const arcs=arcSink&&arcSink.table();
    const job={regions,stats,task,P,layer,net,S,ox,oy,arcs,links:anchors.map(a=>a.link),tPrepare:now()-t0,
      prior:options.priorCopper?.(P.id)??null};
    if(area?.sessions)job.areaExact=true;
    const spokesExact=spokeRings.length===spokes.length;
    if(sourceRecords){
      if(!spokesExact){
        for(const r of sourceRecords.values()){
          if(r.nk&&!r.spokes){
            r.spokes=spokes.slice(r.spokeAt,r.spokeAt+r.nk).map(k=>({areaInteger:k.areaInteger,offset:k.anchor-r.anchorAt}));
          }
        }
      }
      // seq: the holder's job this preparation is of; layout: each record holds where its row's
      // shapes, anchors and spokes lie in the task's lists; power, boardShape: what a mend compares.
      job.areaPrepared={key:areaKey,rules:rulesText,S,ox,oy,safe,sources:sourceRecords,arcs,initialArcLength:previous?.initialArcLength??arcSink?.length??0,
        seq:area.seq??null,layout:true,power,boardShape:doc.boardShape,polygonKey:polyKey};
      stats.preparedItems={rebuilt:preparedItems,reused:reusedItems};
      if(whyFull)stats.preparedItems.full=whyFull;
    }
    if(keyed){job.anchorKeys=anchors.map(a=>a.key);job.earlier=earlier;job.work=work;job.extent=extent;job.tol=tol;}
    else{
      job.final=final;job.clear={clearance,tol,work};if(options.poured?.length)job.poured=options.poured;
      if(probed){
        // What can cut a spoke in stage 3: the polygon, the board and the obstacles over any spoke.
        const env=spokeEnv(spokeRings,taskShapes,S);
        // anchors: stage 2's, each probe replaced by its land.
        job.spokes={rings:spokeRings,env,hasBoard,lands,anchors:final.anchors.map((r,k)=>lands[k]||r)};
      }
      // What a preparation that stands gives back (above): the task and what the later stages read.
      if(job.areaPrepared)job.areaPrepared.kept={task,links:job.links,final,spokes:job.spokes||null,stats:{...stats},spokesExact};
    }
    return job;
  }
  // The template of Remove Necks and Outlines Only (PourCore shapeIslands): a regular polygon of k
  // vertices (k a multiple of 4, so two of its sides face each axis) whose narrowest width is 2r
  // grid units, k from the arc approximation tol. Symmetric about the origin by construction (the
  // second half is the first negated), counter-clockwise. Made here, with Math.cos, and passed in the
  // task as integers: every core reads the same template.
  function discTemplate(r,tol,k=0){
    if(!k){k=8;while(k<64&&r/Math.cos(Math.PI/k)*(1-Math.cos(Math.PI/k))>tol)k+=4;}
    const R=r/Math.cos(Math.PI/k),t=new Int32Array(2*k),h=k/2;
    for(let i=0;i<h;i++){const a=Math.PI/k+TAU*i/k,x=Math.round(R*Math.cos(a)),y=Math.round(R*Math.sin(a));t[2*i]=x;t[2*i+1]=y;t[2*(i+h)]=-x;t[2*(i+h)+1]=-y;}
    return {t,k};
  }
  // NECK_MIN: narrower neck widths (mm) are ignored. The relief spokes are kept (counter-clockwise).
  const NECK_MIN=.01,NECK_MAX=5,removesNecks=s=>s.fillMode==="solid"&&s.neckWidth>=NECK_MIN;
  function morphOf(P,S,input){
    const outline=P.fillMode==="outline",neck=removesNecks(P);
    if(!outline&&!neck)return null;
    const r=(outline?P.hatchWidth:P.neckWidth/2)*S,tol=Math.max(1,P.arcApproximation*S);
    if(!(r>=4))return null;
    const keep=[];
    if(input instanceof CORE.ShapeStore){
      for(let k=0;k<input.length;k++){
        if(input.cls(k)!==4)continue;
        const ring=input.ring(k),a=area2(ring)*input.sign(k);if(!(a>0))continue;
        keep.push(area2(ring)>0?ring:Int32Array.from(reversed(Array.from(ring))));
      }
    }else for(const s of input){
      if(s.cls!==4)continue;
      const a=area2(s.ring)*s.sign;if(!(a>0))continue;
      keep.push(area2(s.ring)>0?s.ring:Int32Array.from(reversed(Array.from(s.ring))));
    }
    const {t,k}=discTemplate(r,tol);
    return outline?{mode:2,t,keep}:{mode:1,t,u:discTemplate(r+3,tol,k).t,keep};
  }
  // A shape in the integer frame (S units per mm, origin ox, oy): repeated vertices dropped, edge
  // tags from the arc ids of its vertices (s.av), null when it has no area left.
  function intShape(s,S,ox,oy,allocate=n=>new Int32Array(n)){
    const n=s.flat.length>>1,av=s.av;
    let ring=allocate(2*n),tags=null,k=0;
    for(let i=0;i<n;i++){
      const x=Math.round((s.flat[2*i]-ox)*S),y=Math.round((s.flat[2*i+1]-oy)*S);
      // A malformed contour previously had zero usable area. Typed arrays
      // coerce a non-finite coordinate to zero, which could invent an edge.
      if(!Number.isFinite(x)||!Number.isFinite(y))return null;
      if(!k||ring[k-2]!==x||ring[k-1]!==y){ring[k++]=x;ring[k++]=y;}
      const tag=av&&av[i]>=0&&av[i]===av[i+1===n?0:i+1]?av[i]:-1;
      if(tag>=0&&!tags){tags=allocate(n);tags.fill(-1);}
      if(tags)tags[k/2-1]=tag;
    }
    while(k>=4&&ring[0]===ring[k-2]&&ring[1]===ring[k-1])k-=2;
    if(k<6)return null;
    if(k<ring.length){ring=ring.subarray(0,k);if(tags)tags=tags.subarray(0,k/2);}
    const a=area2(ring);if(!a)return null;
    return {cls:s.cls,ring,sign:s.oriented?1:a>0?1:-1,tags:tags&&tags.some(t=>t>=0)?tags:null};
  }
  // ------------------------------------------------------- two-stage pours
  // Stage 1 (prepare's task) is the pour less every object; it reads no other pour, so every
  // pour's stage 1 can solve at once. Stage 2 clears the copper of earlier pours (same layer,
  // another net, near) from stage 1's islands and runs the island tests (dead copper, area, size).
  // Earlier copper is offset by its clearance and clipped to the work box plus CLIP_MM: the pour
  // lies inside the work box, so the clip changes nothing there but where grid snapping of the
  // overlay lands (nanometres), and a large earlier pour stops costing its whole outline.
  const CLIP_MM=.05;
  const clipBox=(w,margin=CLIP_MM)=>[w[0]-margin,w[1]-margin,w[2]+margin,w[3]+margin];
  // Sutherland-Hodgman against a box: the part of ring `flat` (mm) inside box b, with the arc ids
  // of its vertices (new vertices on the box: -1). Winding inside the box is kept ring by ring.
  function clipRing(flat,av,b){
    const fb=boxOf(flat);
    if(fb[0]>=b[0]&&fb[1]>=b[1]&&fb[2]<=b[2]&&fb[3]<=b[3])return {flat,av};
    if(fb[0]>b[2]||fb[2]<b[0]||fb[1]>b[3]||fb[3]<b[1])return null;
    let P=flat,A=av||null;
    for(let side=0;side<4;side++){
      const n=P.length>>1;if(n<3)return null;
      // side 0: x >= b[0], 1: y >= b[1], 2: x <= b[2], 3: y <= b[3].
      const axis=side&1,lim=b[side],lower=side<2,out=[],oa=A?[]:null;
      const inside=k=>lower?P[2*k+axis]>=lim:P[2*k+axis]<=lim;
      for(let i=0;i<n;i++){
        const h=(i+n-1)%n,ci=inside(i),hi=inside(h);
        if(ci!==hi){
          const ax=P[2*h],ay=P[2*h+1],bx=P[2*i],by=P[2*i+1],t=((axis?ay:ax)-lim)/((axis?ay:ax)-(axis?by:bx));
          if(axis)out.push(ax+t*(bx-ax),lim);else out.push(lim,ay+t*(by-ay));
          if(oa)oa.push(-1);
        }
        if(ci){out.push(P[2*i],P[2*i+1]);if(oa)oa.push(A[i]);}
      }
      P=out;A=oa;
    }
    return P.length>=6?{flat:P,av:A}:null;
  }
  // The earlier copper stage 2 clears, as integer shapes in the job's frame (classes 6.. per
  // earlier pour), and the arc list extended by its offsets. Yields between earlier regions.
  const ARC_BLOCK=1024;
  function* earlierSteps(job,poured,offsets){
    const {P,layer,net}=job,{clearance,tol,work}=job.clear,box=clipBox(work),uClass=new Map(),shapes=[];
    const near=b=>b[0]<=work[2]&&b[2]>=work[0]&&b[1]<=work[3]&&b[3]>=work[1];
    const own=job.arcs||null;
    // What an offset depends on besides its ring, clearance and side: one token for the frame, clip
    // box and tolerance (not a text a ring: a pour clears thousands of earlier rings at each refill).
    let frame=null;
    if(offsets){
      const text=[...box,job.S,job.ox,job.oy,tol,!!own].join(",");
      if(offsets.frameText!==text){offsets.frameText=text;offsets.frame={};}
      frame=offsets.frame;
    }
    // The earlier copper's arcs follow the pour's own in the table. With kept preparation that table
    // grows by the arcs of each changed item (prepareSteps keeps the arcs of the others and appends),
    // which would renumber every earlier arc at every refill, and so change the tags of every earlier
    // shape and every component the solver keeps with one in it. They start at a multiple of
    // ARC_BLOCK instead (the numbers between name no arc): the same until the table grows past it.
    // The table itself is kept with the offsets (offsets.table: the array, how many of the pour's
    // own values it began with, where the earlier arcs start, and the offsets in the order their
    // arcs follow). While the pour's own arcs begin as they did and each earlier ring brings the
    // offset it brought, in the same place, the table is the one kept: the own arcs added since are
    // written into it (they are numbers that named no arc), and nothing is copied. From the first
    // ring that differs it is copied up to there and built on as before. The kept table is a typed
    // array (a pour that clears much copper has some hundred thousand values in it, and as a list
    // they would stay in the JavaScript heap from refill to refill).
    const start=own&&offsets?3*ARC_BLOCK*Math.ceil(own.length/(3*ARC_BLOCK)):0;
    // arcs: the list as it always was, where no table is kept (no offsets). With offsets the table
    // is either the kept one (table, read up to len) or one being built: A, its first n values.
    let arcs=null,table=null,seq=null,at=0,len=0,A=null,n=0;
    if(own&&offsets){
      const T=offsets.table;
      let same=!!T&&T.frame===frame&&T.start===start&&own.length>=T.own;
      for(let i=0;same&&i<T.own;i++)if(!Object.is(own[i],T.arcs[i]))same=false;
      if(same){table=T;len=start;}
      else{A=new Float64Array(Math.max(start+ARC_ROOM,T?T.arcs.length:0));A.set(own);n=start;seq=[];}
    }else if(own)arcs=Array.from(own);
    // The kept table ends before its place `len`: a copy up to there, with the own arcs added since.
    const leave=()=>{
      A=new Float64Array(Math.max(table.arcs.length,len+ARC_ROOM));A.set(table.arcs.subarray(0,len));
      for(let i=table.own;i<own.length;i++)A[i]=own[i];
      n=len;seq=table.seq.slice(0,at);table=null;
    };
    let rebuilt=0,reused=0;
    const offsetShape=(ring,k,c,cls,sink)=>{
      let flat=ring;
      if((signedArea(flat)<0)!==(k>0))flat=reversed(flat);
      const out=offsetRing(flat,c+(c>0?Math.max(SAFE,1.5/job.S):0),tol,sink,RING_SCRATCH);
      const cut=out&&clipRing(out,out.av,box);
      return cut&&intShape({cls,flat:cut.flat,av:cut.av,oriented:true},job.S,job.ox,job.oy);
    };
    for(const r of poured||[]){
      yield;
      earlierRingsOf(r,P,layer,net,near,clearance,tol,(tag,k,c,b,held,j,grid,read)=>{
        if(!uClass.has(tag))uClass.set(tag,6+uClass.size);
        const cls=uClass.get(tag);
        // A hole no wider than 2c is filled by the offset (each of its points is within half its
        // box's smaller side of its boundary): skip it, and the fan its offset ring would make.
        if(k>0&&Math.min(b[2]-b[0],b[3]-b[1])/2<=c)return;
        if(!offsets){
          const shape=offsetShape(read(),k,c,cls,arcs);
          if(shape)shapes.push(shape);
          return;
        }
        // Kept by what names the ring (a run's rings in a list): an integer ring stands for another
        // place once its pour's frame has moved.
        const hole=k>0,list=j<0?null:offsets.get(held)||[],old=list?list[j]:offsets.get(held);
        let entry=old&&old.frame===frame&&old.c===c&&old.hole===hole&&(!grid||old.grid===grid||old.grid.S===grid.S&&old.grid.ox===grid.ox&&old.grid.oy===grid.oy)?old:null;
        if(entry)reused++;
        else{
          const localArcs=own?[]:null,shape=offsetShape(read(),k,c,cls,localArcs);
          // present: the shape as the task last took it, its tags numbered from entry.base (one
          // shape and one tag list a ring, not the offset's own beside the task's).
          entry={frame,grid,c,hole,present:shape,base:0,arcs:localArcs};rebuilt++;
          if(list){list[j]=entry;offsets.set(held,list);}else offsets.set(held,entry);
        }
        if(table){
          if(table.seq[at]===entry&&entry.base===len/3){at++;len+=entry.arcs.length;}
          else leave();
        }
        const base=A?n/3:table?entry.base:0;
        if(A){
          const m=entry.arcs.length;
          if(n+m>A.length){const B=new Float64Array(arcSpace(n+m));B.set(A.subarray(0,n));A=B;}
          A.set(entry.arcs,n);n+=m;seq.push(entry);
        }
        let shape=entry.present;
        if(!shape)return;
        if(shape.cls!==cls||entry.base!==base){
          const d=base-entry.base,tags=shape.tags&&d?Int32Array.from(shape.tags,t=>t<0?t:t+d):shape.tags;
          if(tags&&d){const {ids,pattern}=areaTagInfo(shape.tags);areaTagMemo.set(tags,{ids:ids.map(id=>id+d),pattern});}
          entry.present=shape={...shape,cls,tags};entry.base=base;
        }
        shapes.push(shape);
      });
    }
    if(table){
      // Every ring brought what it brought: the table as it is, with the own arcs added since.
      if(at===table.seq.length){for(let i=table.own;i<own.length;i++)table.arcs[i]=own[i];table.own=own.length;arcs=table.arcs;}
      else leave();
    }
    if(A){arcs=4*n>=3*A.length?A.subarray(0,n):A.slice(0,n);offsets.table={arcs,own:own.length,start,frame,seq};}
    return {shapes,K:6+uClass.size,arcs,preparedOffsets:offsets?{rebuilt,reused,table:!!table}:null};
  }
  // Same-net poured islands on the same layer anchor touching/overlapping islands of later
  // (or revived earlier) same-net pours under removeDeadCopper: true.
  function sameNetRegionsFor(job,poured,ungrounded){
    const {P,layer,net,final}=job,work=job.clear?.work;
    if(!final?.removeDead||!net||!poured?.length||!work)return null;
    let out=null;
    for(const r of poured){
      if(r.layer!==layer||r.net!==net||r.polygon===P.id||!Array.isArray(r.bounds)||ungrounded?.has(r))continue;
      const b=r.bounds;
      if(b[0]-TOUCH>work[2]||b[2]+TOUCH<work[0]||b[1]-TOUCH>work[3]||b[3]+TOUCH<work[1])continue;
      (out||=[]).push(r);
    }
    return out;
  }
  function islandTouchesRegions(isl,job,regions,cache){
    if(!regions?.length)return false;
    const {S,ox,oy}=job,ib=boxOf(isl.ring);
    const box=[ib[0]/S+ox,ib[1]/S+oy,ib[2]/S+ox,ib[3]/S+oy];
    let islRings=null;
    const toMm=r=>{const f=new Float64Array(r.length);for(let i=0;i<r.length;i+=2){f[i]=r[i]/S+ox;f[i+1]=r[i+1]/S+oy;}return f;};
    for(const r of regions){
      const b=r.bounds;
      if(b[0]-TOUCH>box[2]||b[2]+TOUCH<box[0]||b[1]-TOUCH>box[3]||b[3]+TOUCH<box[1])continue;
      if(!islRings){islRings=[toMm(isl.ring)];for(const h of isl.holes||[])islRings.push(toMm(h.ring));}
      let cr=cache.get(r);
      if(cr===undefined){try{cr=rings(r);}catch{cr=null;/* silent: probe: skip unreadable stored contour */}cache.set(r,cr);}
      if(cr&&WafflePCBPours.contoursTouch(islRings,box,cr,b,TOUCH))return true;
    }
    return false;
  }
  function filterSameNetDead(solved,job,sameNetRegions){
    if(!sameNetRegions?.length||!solved?.islands?.length)return solved;
    const cache=new Map(),out=[];
    for(const isl of solved.islands){
      if(isl.links.length||islandTouchesRegions(isl,job,sameNetRegions,cache))out.push(isl);
    }
    const dead=solved.islands.length-out.length;
    if(!dead)return solved;
    return {...solved,islands:out,stats:{...solved.stats,deadIslands:(solved.stats?.deadIslands||0)+dead}};
  }
  // Stage 2 of `job` given stage 1's solution and the earlier regions it may read (in pour order):
  // {job, task} to solve (job: the job finish() encodes with), or {job, solved} at once when no
  // earlier copper reaches the pour. Yields between earlier regions.
  // kept (area sessions): {cache} of areaKeep, read and replaced.
  function* stage2Steps(job,solved1,poured,own=false,offsets,kept,ungrounded){
    const t0=now(),e=yield* earlierSteps(job,poured,offsets),stats=own?job.stats:{...job.stats},regions=own?job.regions:[];regions.stats=stats;
    if(e.preparedOffsets)stats.preparedOffsets=e.preparedOffsets;
    const sameNetAnchors=sameNetRegionsFor(job,poured,ungrounded);
    const job2={...job,regions,stats,arcs:e.arcs,tPrepare:(job.tPrepare||0)+(now()-t0),...(sameNetAnchors?{sameNetAnchors}:null)};
    const final=sameNetAnchors?{...job.final,removeDead:false}:job.final;
    // Remove Necks / Outlines Only go through solve() (the Rust core where it is loaded; the overlay of the islands alone gives them back).
    if(!e.shapes.length&&!job.final.morph){
      // Islands of a full solve, all new objects, come back as those the last keep tested where equal
      // (as for stage 2 in pourSteps); a local patch's already are, or say where they came from.
      let islands=solved1.islands;const c=kept?.cache;
      if(c?.islands&&job.areaExact&&!islands.some(isl=>c.byIsland.has(isl)||areaDerived.has(isl)))islands=sameIslands(islands,c.islands);
      const r=kept&&job.areaExact?areaKeep({islands,stats:{edges:0,merged:0,passes:0,faces:0,rays:0,tPlanar:0,tMerge:0,tClassify:0,tTrace:0,tIslands:0}},final,kept.cache):null;
      if(kept)kept.cache=r?.cache||null;
      return {job:job2,solved:r?r.solved:CORE.keepSolved(solved1,final,!!job.areaExact),sameNetAnchors,stage1:solved1.stats};
    }
    if(kept)kept.cache=null;
    const shapes=[];
    for(const isl of solved1.islands){shapes.push({cls:0,ring:isl.ring,sign:1,tags:isl.tags});for(const h of isl.holes)shapes.push({cls:0,ring:h.ring,sign:1,tags:h.tags});}
    for(const s of e.shapes)shapes.push(s);
    return {job:job2,task:{shapes,K:e.K,hasBoard:false,...final},sameNetAnchors,stage1:solved1.stats};
  }

  // Exact local overlay for settled copper. Complete rings enter the existing
  // integer solver, so there are no tile seams or clipped arc edges in the fill.
  // The widest ordinary split moves an input edge by less than one grid unit.
  // Four units between the patch and an omitted edge also separate the split
  // edges in the second planarity check. Global snap rounding needs a full solve.
  // Why a patch equals a full solve (byte for byte, after canonical()): the region (areaRegion) holds
  // every changed input, old and new, and every input whose boundary comes within AREA_GUARD of it, so
  // no input inside meets one outside and the arrangement splits in two. Outside the region the inputs
  // and their winding are the old ones (a changed ring has no winding outside its own box, which the
  // region holds), so the old rings made of outside inputs are still right; inside, the overlay of the
  // inside inputs with the constant winding of the outside ones gives the new rings. Edge order within
  // the inside inputs is the task's, so every crossing is rounded as the full solve rounds it. Islands,
  // links and the island tests are then decided by the rules of CORE.islands and keep(), asked only
  // where their answer can have changed (areaPatch, areaKeep). tests/pcb/pour-area-random.cjs checks it.
  const AREA_GUARD=4,AREA_LIMIT=.5;
  let areaRingMemo=new WeakMap(),areaTagMemo=new WeakMap();
  let areaCanonical=new WeakMap(),areaCanonicalIslands=new WeakMap(),areaRegionContours=new WeakMap(),areaFinished=new WeakMap();
  function areaRingInfo(ring){
    let info=areaRingMemo.get(ring);
    if(!info){info={box:boxOf(ring)};areaRingMemo.set(ring,info);}
    return info;
  }
  // The box of a shape's ring.
  const shapeBox=shape=>boxOf(CORE.ringOf(shape),0,CORE.ringWords(shape));
  // Record helpers: a record from areaInputs either wraps a plain `shape` or snapshots a slot of a
  // ShapeStore (`{store, idx, buf, off, n, pn, flags}` so prior.inputs survives an in-place mend).
  const recCls=r=>r.shape?r.shape.cls:r.flags>>>3;
  const recSign=r=>r.shape?r.shape.sign:(r.flags&1)?-1:1;
  const recTagged=r=>r.shape?!!r.shape.tags:(r.flags&2)!==0;
  const recWords=r=>r.shape?CORE.ringWords(r.shape):r.n;
  const recShape=r=>{
    if(r.shape)return r.shape;
    const cls=r.flags>>>3,sign=(r.flags&1)?-1:1,tagged=(r.flags&2)!==0;
    if(r.store&&r.store.buf===r.buf&&r.store.off[r.idx]===r.off){
      return {cls,sign,ring:r.store.ring(r.idx),tags:r.store.tags(r.idx)};
    }
    const ring=new Int32Array(r.n);CORE.readKeptBuf(r.buf,r.off,r.n,tagged,ring,0,false);
    const tags=tagged?CORE.wordsFromBuf(r.buf,r.off,r.n,true,true,0).slice(r.n,r.n+(r.n>>1)):null;
    return {cls,sign,ring,tags};
  };
  const areaOf=b=>(b[2]-b[0])*(b[3]-b[1]);
  const areaOverlaps=(a,b)=>a[0]<=b[2]&&a[1]<=b[3]&&a[2]>=b[0]&&a[3]>=b[1];
  const areaEncloses=(a,b,g)=>a[0]+g<b[0]&&a[1]+g<b[1]&&a[2]-g>b[2]&&a[3]-g>b[3];
  const areaJoin=(a,b)=>a?[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])]:b.slice();
  function areaFrameBox(b,job){
    const {ox,oy,S}=job;
    return [Math.floor((b[0]-ox)*S),Math.floor((b[1]-oy)*S),Math.ceil((b[2]-ox)*S),Math.ceil((b[3]-oy)*S)];
  }
  function ordinaryOverlay(stats){
    return stats?.passes<=2&&!stats.unresolved&&!stats.brokenRings&&!stats.faceFallback;
  }
  // Compare full input geometry and the authored arc identities. Local ordinals
  // preserve distinct arcs even if they describe coincident circles. The mapping
  // between two runs' arc tables must be one-to-one for the retained inputs.
  // Whether trueArcSteps reads the same of table B (job.arcs, centre and radius per arc id) as it
  // read before for an island: none when both tables are empty, else the arcs the island's tags
  // name. A finished island keeps those arcs by id (areaArcValues: [id, cx, cy, R]*, null for an
  // empty table), not the table: every refill makes a table, and an island that stands for a
  // hundred refills would hold the one it was finished with (a pour's islands, between them, one for
  // every refill any of them last changed in). By id, so that the order the rings list their arcs in
  // does not matter: the arc scan may start a ring at another vertex.
  function areaArcValues(rs,A){
    if(!A?.length)return null;
    const ids=new Set();for(const r of rs)for(const t of areaTagInfo(r.tags).ids)ids.add(t);
    const V=new Float64Array(4*ids.size);let o=0;
    for(const t of ids){V[o++]=t;for(let j=3*t;j<3*t+3;j++)V[o++]=A[j];}
    return V;
  }
  function areaSameArcs(V,B){
    if(!V||!B?.length)return !V&&!B?.length;
    for(let o=0;o<V.length;o+=4){const j=3*V[o];if(!Object.is(V[o+1],B[j])||!Object.is(V[o+2],B[j+1])||!Object.is(V[o+3],B[j+2]))return false;}
    return true;
  }
  // ids: the registered arcs a ring's tags name, in order of first use. pattern: a number for the
  // sequence of the tags as places in ids (untagged edges all alike), 0 when no edge is tagged.
  function areaTagInfo(tags){
    if(!tags)return {ids:[],pattern:0};
    let info=areaTagMemo.get(tags);
    if(!info){info=areaTagScan(tags,0,tags.length);areaTagMemo.set(tags,info);}
    return info;
  }
  function areaTagScan(tags,from,end){
    const ids=[],ordinals=new Map();let a=2166136261|0,b=0x9747b28c;
    for(let i=from;i<end;i++){
      const tag=tags[i];let place=-1;
      if(tag>=0){
        place=ordinals.get(tag);
        if(place===undefined){place=ids.length;ordinals.set(tag,place);ids.push(tag);}
      }
      a=Math.imul(a^place,16777619);b=Math.imul(b^place,0x5bd1e995);b^=b>>>15;
    }
    // (a copy: the pushed array has room for 17)
    return {ids:ids.slice(),pattern:ids.length?(a>>>0)*2097152+((b>>>0)>>>11):0};
  }
  // The inputs of a solve, grouped by content: an input's key is a number made from its ring, class,
  // sign, tag pattern and the values of its arcs (equal inputs have equal keys; areaDifference compares
  // the inputs it pairs under a key, value for value). No text of an input is built or kept.
  const areaBits=new Float64Array(1),areaWords=new Uint32Array(areaBits.buffer);
  function areaRingHash(ring,words,out){
    let a=2166136261|0,b=0x9747b28c^words;
    for(let i=0;i<words;i++){const x=ring[i];a=Math.imul(a^x,16777619);b=Math.imul(b^x,0x5bd1e995);b^=b>>>15;}
    out[0]=a;out[1]=b;
  }
  function areaInputKey(a,b,cls,sign,pattern,arcIds,arcs){
    const mix=x=>{a=Math.imul(a^x,16777619);b=Math.imul(b^x,0x5bd1e995);b^=b>>>15;};
    mix(cls|0);mix(sign|0);mix(pattern/2097152|0);mix(pattern|0);
    for(let i=0;i<arcIds.length;i++)for(let j=0;j<3;j++){
      const x=arcs[3*arcIds[i]+j];
      areaBits[0]=x===0?0:x!==x?NaN:x;mix(areaWords[0]);mix(areaWords[1]);
    }
    return (a>>>0)*2097152+((b>>>0)>>>11);
  }
  const areaHashOut=new Int32Array(2);
  function areaInputs(task,arcs){
    const groups=new Map(),records=[];let primitives=0,indexedPrimitives=0;
    const sh=task.shapes,add=(key,record,words)=>{
      const group=groups.get(key);
      if(group)group.push(record);else groups.set(key,[record]);
      records.push(record);primitives+=words/2;
    };
    if(sh instanceof CORE.ShapeStore){
      const n=sh.length;
      if(!sh.hValid){sh.h1=new Int32Array(sh.cap);sh.h2=new Int32Array(sh.cap);sh.hValid=new Uint8Array(sh.cap);}
      const h1=sh.h1,h2=sh.h2,hValid=sh.hValid,sb=sh.boxes;
      for(let k=0;k<n;k++){
        const words=sh.ringWords(k),flags=sh.flags[k],cls=flags>>>3,sign=(flags&1)?-1:1,tagged=(flags&2)!==0;
        const box=sb?[sb[4*k],sb[4*k+1],sb[4*k+2],sb[4*k+3]]:sh.box(k);
        let arcIds=AREA_NONE,pattern=0;
        if(tagged){
          let ti=sh.tagInfo?.get(k);
          if(!ti){const w=sh.words(k,true,0);ti=areaTagScan(w,words,words+(words>>1));(sh.tagInfo||=new Map()).set(k,ti);}
          arcIds=ti.ids;pattern=ti.pattern;
        }
        if(!hValid[k]){areaRingHash(sh.ringTemp(k,0),words,areaHashOut);h1[k]=areaHashOut[0];h2[k]=areaHashOut[1];hValid[k]=1;indexedPrimitives+=words/2;}
        add(areaInputKey(h1[k],h2[k],cls,sign,pattern,arcIds,arcs),{store:sh,idx:k,buf:sh.buf,off:sh.off[k],n:words,pn:sh.packedWords(k),flags,arcIds,box,k},words);
      }
      return {groups,records,primitives,indexedPrimitives,arcs};
    }
    for(const shape of sh){
      const info=areaRingInfo(shape.ring),words=CORE.ringWords(shape),{ids:arcIds,pattern}=areaTagInfo(shape.tags);
      if(info.h1==null){areaRingHash(CORE.ringOf(shape),words,areaHashOut);info.h1=areaHashOut[0];info.h2=areaHashOut[1];indexedPrimitives+=words/2;}
      add(areaInputKey(info.h1,info.h2,shape.cls,shape.sign,pattern,arcIds,arcs),{shape,arcIds,box:info.box,k:records.length},words);
    }
    return {groups,records,primitives,indexedPrimitives,arcs};
  }
  // Two slots with the same packed words (packKept) have the same ring and the same tags.
  function areaSameWords(a,b){
    if(a.shape||b.shape||a.n!==b.n||a.pn!==b.pn||a.flags!==b.flags)return false;
    const x=a.buf,y=b.buf,i=a.off,j=b.off;
    if(x!==y||i!==j)for(let k=0;k<a.pn;k++)if(x[i+k]!==y[j+k])return false;
    return true;
  }
  // Whether inputs a (of a solve with arcs A) and b (arcs B) are the same input: the same class, sign,
  // ring, tag pattern and arc values. Two numbers are the same when they print the same.
  function areaSameInput(a,b,A,B){
    if(recCls(a)!==recCls(b)||recSign(a)!==recSign(b))return false;
    const s=a.arcIds,t=b.arcIds;
    if(s.length!==t.length)return false;
    if(a.shape?a.shape!==b.shape:!areaSameWords(a,b)){
      const n=recWords(a);
      if(n!==recWords(b))return false;
      const ak=!a.shape,bk=!b.shape;
      const x=ak?CORE.wordsFromBuf(a.buf,a.off,n,recTagged(a),recTagged(a),0):a.shape.ring;
      const y=bk?CORE.wordsFromBuf(b.buf,b.off,n,recTagged(b),recTagged(b),1):b.shape.ring;
      if(x!==y)for(let i=0;i<n;i++)if(x[i]!==y[i])return false;
      const u=ak?x:a.shape.tags,v=bk?y:b.shape.tags,u0=ak?n:0,v0=bk?n:0;
      if(s.length&&u!==v){
        const sp=new Map(s.map((id,k)=>[id,k])),tp=new Map(t.map((id,k)=>[id,k]));
        for(let i=0;i<n>>1;i++){
          const m=u[u0+i],w=v[v0+i];
          if(m<0||w<0){if(m>=0||w>=0)return false;}
          else if(sp.get(m)!==tp.get(w))return false;
        }
      }
    }
    for(let k=0;k<s.length;k++)for(let j=0;j<3;j++){
      const m=A[3*s[k]+j],n=B[3*t[k]+j];
      if(m!==n&&(m===m||n===n))return false;
    }
    return true;
  }
  // The changed records (old ones gone, new ones added) and, when any kept input's arcs moved to other
  // ids (shifted), the map from old to new ids. Without a shift every kept ring keeps its tags.
  const sameIds=(a,b)=>{if(a===b)return true;if(!a||!b||a.length!==b.length)return false;for(let k=0;k<a.length;k++)if(a[k]!==b[k])return false;return true;};
  function areaDifference(old,next){
    const changed=[];let shifted=false;
    for(const [key,records] of old.groups){
      const newer=next.groups.get(key),n=newer?Math.min(records.length,newer.length):0;
      // Two different inputs under one key (their 53-bit keys met): no pairing is known, a full solve.
      for(let i=0;i<n;i++)if(!areaSameInput(records[i],newer[i],old.arcs,next.arcs))return null;
      for(let i=0;!shifted&&i<n;i++)if(!sameIds(records[i].arcIds,newer[i].arcIds))shifted=true;
      for(let i=n;i<records.length;i++)changed.push(records[i]);
    }
    for(const [key,records] of next.groups){
      const n=old.groups.get(key)?.length||0;
      for(let i=n;i<records.length;i++)changed.push(records[i]);
    }
    if(!shifted)return {changed,arcMap:null,reverse:null,shifted};
    const maps=areaArcMaps(old,next);
    return maps&&{changed,...maps,shifted};
  }
  // The map from old to new arc ids over the inputs both runs have, one to one (null if it is not).
  function areaArcMaps(old,next){
    const arcMap=new Map(),reverse=new Map();
    for(const [key,records] of old.groups){
      const newer=next.groups.get(key)||[],n=Math.min(records.length,newer.length);
      for(let i=0;i<n;i++){
        const a=records[i].arcIds,b=newer[i].arcIds;
        for(let k=0;k<a.length;k++){
          if(arcMap.has(a[k])&&arcMap.get(a[k])!==b[k]||reverse.has(b[k])&&reverse.get(b[k])!==a[k])return null;
          arcMap.set(a[k],b[k]);reverse.set(b[k],a[k]);
        }
      }
    }
    return {arcMap,reverse};
  }
  // Exact segment tests after a bounding-box check. A ring enclosing the
  // patch contributes its winding at one patch corner. No boundary of that
  // ring enters the patch, so its winding is constant throughout.
  function areaBoundary(ring,b,stats){
    const [x,y,X,Y]=b,{segmentsTouch,orient}=CORE;
    let winding=0,touches=false;
    for(let i=0,j=ring.length-2;i<ring.length;j=i,i+=2){
      const ax=ring[j],ay=ring[j+1],bx=ring[i],by=ring[i+1];
      stats.checkedPrimitives++;
      if(Math.min(ax,bx)<=X&&Math.max(ax,bx)>=x&&Math.min(ay,by)<=Y&&Math.max(ay,by)>=y&&
        (ax>=x&&ax<=X&&ay>=y&&ay<=Y||bx>=x&&bx<=X&&by>=y&&by<=Y||
        segmentsTouch(ax,ay,bx,by,x,y,X,y)||segmentsTouch(ax,ay,bx,by,X,y,X,Y)||
        segmentsTouch(ax,ay,bx,by,X,Y,x,Y)||segmentsTouch(ax,ay,bx,by,x,Y,x,y)))touches=true;
      if(ay<=y&&by>y&&orient(ax,ay,bx,by,x,y)>0)winding++;
      else if(ay>y&&by<=y&&orient(ax,ay,bx,by,x,y)<0)winding--;
    }
    return {touches,winding};
  }
  function areaRetag(ring,arcMap){
    if(!ring.tags?.length)return ring;
    const {ids,pattern}=areaTagInfo(ring.tags);
    let shifted=false;
    for(const old of ids){
      if(!arcMap.has(old))return null;
      if(arcMap.get(old)!==old)shifted=true;
    }
    if(!shifted)return ring;
    const tags=Int32Array.from(ring.tags,tag=>tag<0?tag:arcMap.get(tag));
    areaTagMemo.set(tags,{ids:ids.map(id=>arcMap.get(id)),pattern});
    return {...ring,tags};
  }
  // ---- The region a patch solves, and the indexes that keep it proportional to the edit.
  // A uniform grid over boxes in the integer frame. A box over more than AREA_BIG cells either way
  // (the polygon, the board, a large island) goes on a list that every query visits.
  const AREA_BIG=48,AREA_LONG=256;
  const areaFiniteBox=b=>b[0]<=b[2]&&b[1]<=b[3]&&Number.isFinite(b[0])&&Number.isFinite(b[1])&&Number.isFinite(b[2])&&Number.isFinite(b[3]);
  function areaCells(x0,y0,x1,y1,n,minCell=1){
    const W=Math.max(minCell,x1-x0),H=Math.max(minCell,y1-y0);
    let cs=Math.max(minCell,Math.sqrt(W*H/Math.max(1,n))*1.5);cs=Math.max(cs,W/1023,H/1023);
    return {x0,y0,x1,y1,cs,cols:Math.floor(W/cs)+1,rows:Math.floor(H/cs)+1};
  }
  // The cells of box b in grid g, clamped: [c0, c1, r0, r1].
  function areaSpan(g,b){
    let c0=Math.floor((b[0]-g.x0)/g.cs),c1=Math.floor((b[2]-g.x0)/g.cs),r0=Math.floor((b[1]-g.y0)/g.cs),r1=Math.floor((b[3]-g.y0)/g.cs);
    const C=g.cols-1,R=g.rows-1;
    c0=c0<0?0:c0>C?C:c0;c1=c1<0?0:c1>C?C:c1;r0=r0<0?0:r0>R?R:r0;r1=r1<0?0:r1>R?R:r1;
    return [c0,c1,r0,r1];
  }
  const areaWide=s=>s[1]-s[0]>=AREA_BIG||s[3]-s[2]>=AREA_BIG;
  // A static grid over a list of boxes (or count boxes that boxAt(k, out) writes); areaVisit calls
  // fn(k) once for each box whose cells meet b (returning true stops early). Spans are kept in one typed array.
  function areaBoxGrid(boxes,count,boxAt,minCell=1){
    const n=boxes?boxes.length:count,tmp=[0,0,0,0],get=boxes?k=>boxes[k]:k=>{boxAt(k,tmp);return tmp;};
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(let k=0;k<n;k++){const b=get(k);if(!areaFiniteBox(b))continue;if(b[0]<x0)x0=b[0];if(b[1]<y0)y0=b[1];if(b[2]>x1)x1=b[2];if(b[3]>y1)y1=b[3];}
    const hasFinite=n>0&&Number.isFinite(x0);
    if(!hasFinite){x0=y0=0;x1=y1=minCell;}
    const g=areaCells(x0,y0,x1,y1,n,minCell),cells=g.cols*g.rows,start=new Int32Array(cells+1),spans=new Int32Array(4*n),big=[],C=g.cols-1,Rw=g.rows-1;
    const cl=(v,m)=>v<0?0:v>m?m:v;
    for(let k=0;k<n;k++){
      const b=get(k);
      if(!(b[0]<=b[2]&&b[1]<=b[3])){spans[4*k]=-1;continue;}
      if(!areaFiniteBox(b)){big.push(k);spans[4*k]=-1;continue;}
      const c0=cl(Math.floor((b[0]-g.x0)/g.cs),C),c1=cl(Math.floor((b[2]-g.x0)/g.cs),C),r0=cl(Math.floor((b[1]-g.y0)/g.cs),Rw),r1=cl(Math.floor((b[3]-g.y0)/g.cs),Rw);
      if(c1-c0>=AREA_BIG||r1-r0>=AREA_BIG){big.push(k);spans[4*k]=-1;continue;}
      spans[4*k]=c0;spans[4*k+1]=c1;spans[4*k+2]=r0;spans[4*k+3]=r1;
      for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++)start[r*g.cols+c+1]++;
    }
    for(let c=0;c<cells;c++)start[c+1]+=start[c];
    const items=new Int32Array(start[cells]),fill=start.slice(0,cells);
    for(let k=0;k<n;k++){if(spans[4*k]<0)continue;for(let r=spans[4*k+2];r<=spans[4*k+3];r++)for(let c=spans[4*k];c<=spans[4*k+1];c++)items[fill[r*g.cols+c]++]=k;}
    return {...g,hasFinite,start,items,big,stamp:new Int32Array(n),tick:0};
  }
  function areaVisit(g,b,fn){
    if(!(b[0]<=b[2]&&b[1]<=b[3]))return;
    if(++g.tick===0x7fffffff){g.stamp.fill(0);g.tick=1;}
    const t=g.tick,{start,items,stamp}=g;
    if(g.hasFinite&&!(b[2]<g.x0||b[0]>g.x1||b[3]<g.y0||b[1]>g.y1)){
      const s=areaSpan(g,b);
      for(let r=s[2];r<=s[3];r++)for(let c=s[0];c<=s[1];c++){
        const id=r*g.cols+c;
        for(let q=start[id];q<start[id+1];q++){const k=items[q];if(stamp[k]!==t){stamp[k]=t;if(fn(k)===true)return;}}
      }
    }
    for(const k of g.big)if(stamp[k]!==t){stamp[k]=t;if(fn(k)===true)return;}
  }
  const areaRecordGrid=inputs=>inputs.grid||(inputs.grid=areaBoxGrid(null,inputs.records.length,(k,o)=>{const b=inputs.records[k].box;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];}));
  // Exact: edge a-b meets the closed box [x, y, X, Y].
  function areaEdgeTouches(ax,ay,bx,by,x,y,X,Y){
    if(Math.min(ax,bx)>X||Math.max(ax,bx)<x||Math.min(ay,by)>Y||Math.max(ay,by)<y)return false;
    if(ax>=x&&ax<=X&&ay>=y&&ay<=Y||bx>=x&&bx<=X&&by>=y&&by<=Y)return true;
    const T=CORE.segmentsTouch;
    return T(ax,ay,bx,by,x,y,X,y)||T(ax,ay,bx,by,X,y,X,Y)||T(ax,ay,bx,by,X,Y,x,Y)||T(ax,ay,bx,by,x,Y,x,y);
  }
  // Whether the boundary of an input's ring meets box b. A long ring keeps a grid of its edges (by ring array).
  let areaEdgeGrids=new WeakMap();
  function areaShapeTouches(shape,b,stats){
    const rec=!shape.ring&&shape.buf?shape:null,n=(rec?rec.n:CORE.ringWords(shape))>>1,[x,y,X,Y]=b;
    if(n<=AREA_LONG){
      const ring=rec?CORE.wordsFromBuf(rec.buf,rec.off,rec.n,(rec.flags&2)!==0,false,0):CORE.ringOf(shape),end=2*n;
      for(let i=0,j=end-2;i<end;j=i,i+=2){stats.checkedPrimitives++;if(areaEdgeTouches(ring[j],ring[j+1],ring[i],ring[i+1],x,y,X,Y))return true;}
      return false;
    }
    const ring=rec?recShape(rec).ring:shape.ring,g=areaEdgeGrid(ring);
    let hit=false;
    areaVisit(g,b,k=>{
      stats.checkedPrimitives++;
      const i=2*k,j=k?i-2:ring.length-2;
      if(areaEdgeTouches(ring[j],ring[j+1],ring[i],ring[i+1],x,y,X,Y)){hit=true;return true;}
    });
    return hit;
  }
  // Edge k of a ring runs from vertex k-1 to vertex k.
  function areaEdgeGrid(ring){
    let g=areaEdgeGrids.get(ring);
    if(!g){
      g=areaBoxGrid(null,ring.length>>1,(k,o)=>{const i=2*k,j=k?i-2:ring.length-2,ax=ring[j],ay=ring[j+1],bx=ring[i],by=ring[i+1];o[0]=ax<bx?ax:bx;o[1]=ay<by?ay:by;o[2]=ax<bx?bx:ax;o[3]=ay<by?by:ay;});
      areaEdgeGrids.set(ring,g);
    }
    return g;
  }
  // CORE.pointInRing (1 inside, -1 outside, 0 on the boundary); a long ring reads only the edges whose
  // boxes meet the ray from the point to the right, the only ones that can cross it or hold the point.
  function areaPointInRing(x,y,ring){
    const n=ring.length>>1;
    if(n<=AREA_LONG)return CORE.pointInRing(x,y,ring);
    const g=areaEdgeGrid(ring),b=areaRingInfo(ring).box;
    if(x>b[2]||y<b[1]||y>b[3])return x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]?CORE.pointInRing(x,y,ring):-1;
    let inside=false,on=false;
    areaVisit(g,[x,y,b[2],y],k=>{
      const i=2*k,j=k?i-2:ring.length-2,x1=ring[j],y1=ring[j+1],x2=ring[i],y2=ring[i+1];
      const cr=(x2-x1)*(y-y1)-(y2-y1)*(x-x1);
      if(cr===0&&x>=Math.min(x1,x2)&&x<=Math.max(x1,x2)&&y>=Math.min(y1,y2)&&y<=Math.max(y1,y2)){on=true;return true;}
      if((y1>y)!==(y2>y)&&(cr>0)===(y2>y1))inside=!inside;
    });
    return on?0:inside?1:-1;
  }
  // The winding number of an input's ring at a point off its boundary.
  function areaWinding(shape,x,y){
    const orient=CORE.orient,rec=!shape.ring&&shape.buf?shape:null;
    const ring=rec?CORE.wordsFromBuf(rec.buf,rec.off,rec.n,(rec.flags&2)!==0,false,0):CORE.ringOf(shape),end=rec?rec.n:CORE.ringWords(shape);let w=0;
    for(let i=0,j=end-2;i<end;j=i,i+=2){
      const ax=ring[j],ay=ring[j+1],bx=ring[i],by=ring[i+1];
      if(ay<=y&&by>y&&orient(ax,ay,bx,by,x,y)>0)w++;
      else if(ay>y&&by<=y&&orient(ax,ay,bx,by,x,y)<0)w--;
    }
    return w;
  }
  const areaRingArea=ring=>{const info=areaRingInfo(ring);if(info.area==null)info.area=Math.abs(area2(ring))/2;return info.area;};
  // The edges of a ring that meet box b, as start vertex indices (edge i runs from vertex i to i+1;
  // a long ring's edge grid lists edge k as running from vertex k-1 to k).
  function areaEdgesIn(ring,b,stats,fn){
    const n=ring.length>>1,[x,y,X,Y]=b;
    if(n<=AREA_LONG){
      for(let i=0;i<n;i++){const j=i+1===n?0:i+1;stats.checkedPrimitives++;if(areaEdgeTouches(ring[2*i],ring[2*i+1],ring[2*j],ring[2*j+1],x,y,X,Y))fn(i);}
      return;
    }
    areaVisit(areaEdgeGrid(ring),b,k=>{
      const i=k?k-1:n-1,j=k;stats.checkedPrimitives++;
      if(areaEdgeTouches(ring[2*i],ring[2*i+1],ring[2*j],ring[2*j+1],x,y,X,Y))fn(i);
    });
  }
  // Long rings that changed, old and new paired by the edges they share (same class and sign, the
  // most shared edges): a stage-1 island outline seen by stage 2, an earlier pour's copper, a moved
  // polygon outline. A pair enters the region by where it differs: the boxes of the connected sets of
  // edges only one of the two has. Those edges form the cycles that bound where the two rings' winding
  // differs, and a cycle's box holds what it bounds, so outside these boxes both give the same winding
  // and have the same edges. Returns {pairs: [[new record, boxes]], rest: the other changed records}.
  const vertexKey=(x,y)=>(x+33554432)*67108864+(y+33554432);
  function areaPairs(changed,R,isLong){
    const olds=[],news=[],rest=[];
    for(const c of changed)(isLong(c.box)?(R[c.k]===c?news:olds):rest).push(c);
    const pairs=[],taken=new Set();
    // Edges by start vertex: start -> [end, edge index, ...].
    const edgesOf=ring=>{const m=new Map(),n=ring.length>>1;for(let i=0;i<n;i++){const j=i+1===n?0:i+1,a=vertexKey(ring[2*i],ring[2*i+1]),b=vertexKey(ring[2*j],ring[2*j+1]);const l=m.get(a);if(l)l.push(b,i);else m.set(a,[b,i]);}return m;};
    const find=(m,a,b)=>{const l=m.get(a);if(l)for(let q=0;q<l.length;q+=2)if(l[q]===b)return l[q+1];return -1;};
    const has=(m,a,b)=>find(m,a,b)>=0;
    const oldEdges=new Map(),oldEdgesOf=o=>{let e=oldEdges.get(o);if(!e){const shape=recShape(o);oldEdges.set(o,e={shape,edges:edgesOf(shape.ring)});}return e;};
    for(const c of news){
      const cs=recShape(c),r=cs.ring,n=r.length>>1;let best=null,bestShape=null,bestShared=0,bestEdges=null;
      for(const o of olds){
        if(taken.has(o)||recCls(o)!==cs.cls||recSign(o)!==cs.sign||!areaOverlaps(o.box,c.box))continue;
        const {shape:os,edges:m}=oldEdgesOf(o);let shared=0;
        for(let i=0;i<n;i++){const j=i+1===n?0:i+1;if(has(m,vertexKey(r[2*i],r[2*i+1]),vertexKey(r[2*j],r[2*j+1])))shared++;}
        if(shared>bestShared){best=o;bestShape=os;bestShared=shared;bestEdges=m;}
      }
      if(!best||bestShared<n/2){rest.push(c);continue;}
      taken.add(best);
      // The edges only one ring has, joined where they share a vertex; one box per connected set.
      // An edge is shared when the other ring has it too and both or neither carry an arc there (a
      // merged run can lose its arc while keeping its ends).
      const mine=edgesOf(r),nt=cs.tags,ot=bestShape.tags,diff=[];
      const collect=(ring,tags,other,otherTags)=>{const k=ring.length>>1;for(let i=0;i<k;i++){
        const j=i+1===k?0:i+1,a=vertexKey(ring[2*i],ring[2*i+1]),b=vertexKey(ring[2*j],ring[2*j+1]),o=find(other,a,b);
        if(o<0||((tags?tags[i]:-1)<0)!==((otherTags?otherTags[o]:-1)<0))diff.push([a,b,ring[2*i],ring[2*i+1],ring[2*j],ring[2*j+1]]);
      }};
      collect(r,nt,bestEdges,ot);collect(bestShape.ring,ot,mine,nt);
      const ids=new Map();for(const [a,b] of diff){if(!ids.has(a))ids.set(a,ids.size);if(!ids.has(b))ids.set(b,ids.size);}
      const uf=CORE.unionFind(ids.size);for(const [a,b] of diff)uf.join(ids.get(a),ids.get(b));
      const boxes=new Map();
      for(const [a,,x1,y1,x2,y2] of diff){const r=uf.find(ids.get(a)),e=[Math.min(x1,x2),Math.min(y1,y2),Math.max(x1,x2),Math.max(y1,y2)];boxes.set(r,areaJoin(boxes.get(r),e));}
      // The arc ids of the edges both have (old -> new): the kept pieces of rings made of these edges
      // take the new ids, as with any other kept input (areaArcMaps).
      const ids2=[];
      if(ot||nt)for(let i=0;i<n;i++){
        const j=i+1===n?0:i+1,o=find(bestEdges,vertexKey(r[2*i],r[2*i+1]),vertexKey(r[2*j],r[2*j+1]));
        if(o>=0&&(ot?ot[o]:-1)>=0&&(nt?nt[i]:-1)>=0)ids2.push(ot[o],nt[i]);
      }
      pairs.push([c,[...boxes.values()],ids2]);
    }
    for(const o of olds)if(!taken.has(o))rest.push(o);
    return {pairs,rest};
  }
  // The region of a patch: a set of boxes, one round each changed input (old and new) and each input
  // whose boundary comes within AREA_GUARD of a box, grown by 2 AREA_GUARD; closed under that rule.
  // So every input outside the region keeps its boundary more than AREA_GUARD from every box, and every
  // input inside lies, with its interior, in its own box. A box that an input's grown box fits in
  // already is not added again. Connected boxes (within 2 AREA_GUARD) form one component; an input
  // outside the region has one winding number over a component, taken at its first box's corner.
  // A long input (its box longer than an eighth of the pour's either way: the polygon and board
  // outlines, a large island's outline in stage 2, an earlier pour's copper) does not bring its box.
  // It enters edge by edge: an edge that comes within AREA_GUARD of a box brings its own box, unless it
  // is parallel to an axis and carries no arc (a "straddler": it may cross the region's boundary, see
  // areaSplice); and a changed long input that pairs with its old version (areaPairs) brings only the
  // boxes of where the two differ. A long input that meets a component is solved with it in full (its
  // winding is not constant over the component), so the component's overlay is exact inside it.
  // Returns {boxes, grid, components: [{shapes (in task order), winding, boxes, grid}], shapes, longs,
  // area}, or the reason the region is too wide for a patch: its inputs hold more than `limit`
  // vertices, where a full solve costs about as much (exactness does not depend on the limit).
  const areaLongTest=frame=>{const longLen=Math.max(frame[2]-frame[0],frame[3]-frame[1])/8;return b=>Math.max(b[2]-b[0],b[3]-b[1])>longLen;};
  function areaRegion(inputs,{pairs,rest},K,limit,stats,frame){
    const g=areaRecordGrid(inputs),R=inputs.records,N=R.length,inL=new Uint8Array(N),inX=new Uint8Array(N),boxes=[],L=[],X=[],of=new Int32Array(N);
    const isLong=areaLongTest(frame);
    const meets=new Map(),seen=new Map();
    let total=0,vertices=0,straddlers=0;
    const grow=b=>{boxes.push(clipBox(b,2*AREA_GUARD));total+=areaOf(boxes[boxes.length-1]);return boxes.length-1;};
    const widest=(rec,changed)=>{const a=areaOf(rec.box);if(!stats.widest||a>stats.widest.a)stats.widest={a,cls:recCls(rec),w:rec.box[2]-rec.box[0],h:rec.box[3]-rec.box[1],n:recWords(rec)>>1,...(changed?{changed}:{})};};
    const long=k=>{inX[k]=1;X.push(k);meets.set(k,new Set());seen.set(k,new Set());vertices+=recWords(R[k])>>1;};
    for(const [c,diff] of pairs){long(c.k);for(const b of diff)grow(b);}
    for(const c of rest){
      const own=R[c.k]===c;
      if(own&&inL[c.k])continue;
      const q=grow(c.box);widest(c,true);
      if(own){inL[c.k]=1;L.push(c.k);of[c.k]=q;vertices+=recWords(c)>>1;}
    }
    for(let q=0;q<boxes.length;q++){
      if(vertices>limit)return "wide-neighbourhood";
      const b=boxes[q],near=clipBox(b,AREA_GUARD);
      areaVisit(g,near,k=>{
        if(inL[k])return;
        const rec=R[k];
        if(!areaOverlaps(rec.box,near))return;
        if(!inX[k]){
          if(!areaShapeTouches(rec.shape||rec,near,stats))return;
          if(isLong(rec.box))long(k);
          else{
            inL[k]=1;L.push(k);vertices+=recWords(rec)>>1;widest(rec);
            const gb=clipBox(rec.box,2*AREA_GUARD);
            of[k]=gb[0]>=b[0]&&gb[1]>=b[1]&&gb[2]<=b[2]&&gb[3]<=b[3]?q:grow(rec.box);
            return;
          }
        }
        // A long input: each of its edges near this box straddles or brings its own box.
        const rs=recShape(rec),ring=rs.ring,tags=rs.tags,n=ring.length>>1,met=meets.get(k),done=seen.get(k);
        met.add(q);
        areaEdgesIn(ring,near,stats,i=>{
          if(done.has(i))return;done.add(i);
          const j=i+1===n?0:i+1,ax=ring[2*i],ay=ring[2*i+1],bx=ring[2*j],by=ring[2*j+1];
          if((ax===bx||ay===by)&&!(tags&&tags[i]>=0)){straddlers++;return;}
          const e=[Math.min(ax,bx),Math.min(ay,by),Math.max(ax,bx),Math.max(ay,by)],ge=clipBox(e,2*AREA_GUARD);
          if(!(ge[0]>=b[0]&&ge[1]>=b[1]&&ge[2]<=b[2]&&ge[3]<=b[3]))met.add(grow(e));
        });
      });
    }
    if(vertices>limit)return "wide-neighbourhood";
    // Components: boxes whose AREA_GUARD neighbourhoods meet, by a sweep in x.
    const B=boxes.length,uf=CORE.unionFind(B),order=[...boxes.keys()].sort((a,b)=>boxes[a][0]-boxes[b][0]);
    for(let i=0;i<B;i++){
      const a=boxes[order[i]];
      for(let j=i+1;j<B;j++){
        const b=boxes[order[j]];if(b[0]>a[2]+2*AREA_GUARD)break;
        if(b[1]<=a[3]+2*AREA_GUARD&&b[3]>=a[1]-2*AREA_GUARD&&b[2]>=a[0]-2*AREA_GUARD)uf.join(order[i],order[j]);
      }
    }
    const comp=new Map(),components=[];
    for(let q=0;q<B;q++){const r=uf.find(q);if(!comp.has(r)){comp.set(r,components.length);components.push({ref:boxes[q],keys:[],boxes:[]});}components[comp.get(r)].boxes.push(boxes[q]);}
    for(const k of L)components[comp.get(uf.find(of[k]))].keys.push(k);
    for(const k of X){const cs=new Set();for(const q of meets.get(k))cs.add(comp.get(uf.find(q)));for(const c of cs)components[c].keys.push(k);}
    for(const c of components){
      c.keys.sort((a,b)=>a-b);
      // Every input not in the component's overlay winds constantly over it: a long input that meets
      // another component only is one of them.
      const x=c.ref[0],y=c.ref[1],w=new Int32Array(K),mine=new Set(c.keys);
      areaVisit(g,[x,y,x,y],k=>{
        if(inL[k]||inX[k]&&mine.has(k))return;const rec=R[k],b=rec.box;
        if(b[0]<=x&&b[2]>=x&&b[1]<=y&&b[3]>=y)w[recCls(rec)]+=areaWinding(rec.shape||rec,x,y)*recSign(rec);
      });
      c.winding=w;c.shapes=c.keys.map(k=>recShape(R[k]));c.grid=areaBoxGrid(c.boxes);
    }
    return {boxes,components,shapes:L.length+X.length,longs:X.length,straddlers,pairs:pairs.length,area:total,grid:areaBoxGrid(boxes)};
  }
  // ---- Splicing rings across the region's boundary (long inputs that straddle it).
  // Why a ring rebuilt from old and new pieces equals the full solve's ring, byte for byte:
  //  - Only straddlers cross the region's boundary: every other input lies in its box inside the region
  //    or keeps more than AREA_GUARD out of it. A straddler is parallel to an axis, so every point the
  //    overlay splits it at lies exactly on it (its crossings are rounded to the grid, and on a line
  //    x = const or y = const that rounding moves nothing across the line), and its pieces are
  //    collinear. A full solve's ring therefore runs along a straddler straight through the point where
  //    the straddler crosses the boundary (a "cut point", integer: a box side meets the axis line at
  //    right angles), and has no vertex there: simplify() keeps exactly the vertices where the direction
  //    changes, and on either side of a cut point that is decided by the edges at that vertex alone.
  //  - Outside the region the inputs and their winding are the old ones, so the old ring's vertices
  //    between two cut points are the new ring's. Inside, the component's overlay (every input meeting
  //    the component, long ones in full) gives the new ring's vertices between two cut points: edge
  //    order is the task's, so crossings are rounded as the full solve rounds them, and the overlay's
  //    winding is exact inside the component. Which side of the straddler is copper at a cut point is
  //    read just outside the region, so the old and the new solution both run along it there, in the
  //    same direction (checked).
  //  - So the new ring is: old vertices up to a cut point, new vertices from it to the next cut point,
  //    and so on. The edge across a cut point runs along a straddler, whose pieces carry no arc (tag -1,
  //    checked on both sides), so the tags of the simplified edge are those a full solve gives, and arc
  //    identities elsewhere are the old ring's (renumbered with the patch's arc map) or the overlay's.
  //  - canonical() then rotates every ring to its lowest vertex and sorts rings and holes by content,
  //    so the start a ring was rebuilt from does not matter.
  // Anything this cannot show exactly (a vertex on a box side, an edge along one, a slanted edge that
  // leaves the region, an unmatched cut point) returns null and the caller solves in full.
  function areaPointStatus(region,x,y){
    let st=0;
    areaVisit(region.grid,[x,y,x,y],q=>{const b=region.boxes[q];if(x>b[0]&&x<b[2]&&y>b[1]&&y<b[3])st=2;else if(st<1&&x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3])st=1;});
    return st; // 0 outside, 1 on a box side only, 2 inside
  }
  // How a ring meets a region ({boxes, grid}): "outside" (no point of it in a box), "inside" (every
  // vertex strictly inside a box, no edge leaving), or {events} where it crosses the boundary (in ring
  // order: {i (edge from vertex i to i+1), d (distance along it), x, y, into}); null if undecidable.
  function areaCut(ring,region,stats){
    const n=ring.length>>1,edges=new Set();
    if(n<=AREA_LONG)for(let i=0;i<n;i++)edges.add(i);
    else for(const b of region.boxes)areaEdgesIn(ring,b,stats,i=>edges.add(i));
    if(!edges.size)return "outside";
    const status=new Map(),at=v=>{let s=status.get(v);if(s===undefined){s=areaPointStatus(region,ring[2*v],ring[2*v+1]);status.set(v,s);}return s;};
    const events=[];let inner=0,outer=0;
    for(const i of edges){
      const j=i+1===n?0:i+1,ax=ring[2*i],ay=ring[2*i+1],bx=ring[2*j],by=ring[2*j+1],sa=at(i),sb=at(j);
      if(sa===1||sb===1)return null;
      sa===2?inner++:outer++;
      const hit=[];
      areaVisit(region.grid,[Math.min(ax,bx),Math.min(ay,by),Math.max(ax,bx),Math.max(ay,by)],q=>{const b=region.boxes[q];if(areaEdgeTouches(ax,ay,bx,by,b[0],b[1],b[2],b[3]))hit.push(b);});
      if(!hit.length){if(sa===2||sb===2)return null;continue;}
      if(ax!==bx&&ay!==by){
        // A slanted edge lies inside one box (its own, or its input's) or the cut is not exact.
        if(sa===2&&sb===2&&hit.some(b=>ax>b[0]&&ax<b[2]&&ay>b[1]&&ay<b[3]&&bx>b[0]&&bx<b[2]&&by>b[1]&&by<b[3]))continue;
        return null;
      }
      // Along the edge: the union of the boxes' intervals; its ends between the vertices are cut points.
      const vertical=ax===bx,c=vertical?ax:ay,s0=vertical?ay:ax,s1=vertical?by:bx,up=s1>s0,lo=Math.min(s0,s1),hi=Math.max(s0,s1),iv=[];
      for(const b of hit){
        const c0=vertical?b[0]:b[1],c1=vertical?b[2]:b[3];
        if(c===c0||c===c1)return null;
        iv.push([Math.max(lo,vertical?b[1]:b[0]),Math.min(hi,vertical?b[3]:b[2])]);
      }
      iv.sort((p,q)=>p[0]-q[0]);
      const merged=[];for(const p of iv){const m=merged[merged.length-1];if(m&&p[0]<=m[1])m[1]=Math.max(m[1],p[1]);else merged.push(p.slice());}
      for(const [p,q] of merged)for(const [v,into] of [[p,up],[q,!up]]){
        if(v===lo||v===hi)continue; // a vertex: its status says which side it is on
        events.push({i,d:Math.abs(v-s0),x:vertical?c:v,y:vertical?v:c,into,dx:Math.sign(bx-ax),dy:Math.sign(by-ay)});
      }
    }
    if(!events.length){if(inner&&outer)return null;return inner?(edges.size===n?"inside":null):"outside";}
    events.sort((p,q)=>p.i-q.i||p.d-q.d);
    for(let k=0;k<events.length;k++)if(events[k].into===events[(k+1)%events.length].into)return null;
    return {events};
  }
  // The pieces of a crossing ring between consecutive cut points, on one side (inside: true, the
  // pieces in the region; false, those outside): {from, to (cut point keys), ring and tags (its vertices
  // strictly between, and the tags of the edges between them), din, dout (directions at the two cut
  // points)}; null if a cut edge carries an arc.
  const areaPut=(dst,at,src,from,len)=>{if(src.subarray)dst.set(src.subarray(from,from+len),at);else for(let q=0;q<len;q++)dst[at+q]=src[from+q];};
  function areaChains(ring,tags,events,inside){
    const n=ring.length>>1,out=[],E=events.length;
    for(let k=0;k<E;k++){
      const a=events[k],b=events[(k+1)%E];
      if(a.into!==inside)continue;
      if(tags&&(tags[a.i]>=0||tags[b.i]>=0))return null;
      // Vertices strictly between: none when b follows a on the same edge, all of them when the last
      // piece wraps round to the edge it started on.
      const count=k<E-1?b.i-a.i:b.i===a.i?n:(b.i-a.i+n)%n,s=(a.i+1)%n,first=Math.min(count,n-s);
      const r=new Int32Array(2*count),t=new Int32Array(count);
      areaPut(r,0,ring,2*s,2*first);areaPut(r,2*first,ring,0,2*(count-first));
      if(tags){areaPut(t,0,tags,s,first);areaPut(t,first,tags,0,count-first);}else t.fill(-1);
      if(count)t[count-1]=-1; // the edge out to the next cut point lies on a straddler
      out.push({from:vertexKey(a.x,a.y),to:vertexKey(b.x,b.y),inside,ring:r,tags:t,din:a.dx+","+a.dy,dout:b.dx+","+b.dy});
    }
    return out;
  }
  // Joins the old rings' outside pieces with the overlay's inside pieces at their cut points. Returns
  // [{ring, tags, from (old ring entry -> how many of its pieces the ring reuses)}], or null if a piece
  // has no partner or a partner runs the other way.
  function areaSplice(outside,inside){
    const byStart=new Map(),inByStart=new Map(),used=new Set(),rings=[];
    for(const c of outside){if(byStart.has(c.from))return null;byStart.set(c.from,c);}
    for(const c of inside){if(inByStart.has(c.from))return null;inByStart.set(c.from,c);}
    for(const start of outside){
      if(used.has(start))continue;
      const parts=[],from=new Map();let c=start,guard=0;
      for(;;){
        used.add(c);from.set(c.owner,(from.get(c.owner)||0)+1);parts.push(c);
        const piece=inByStart.get(c.to);
        if(!piece||used.has(piece)||piece.din!==c.dout)return null;
        used.add(piece);parts.push(piece);
        c=byStart.get(piece.to);
        if(!c||c.din!==piece.dout)return null;
        if(c===start)break;
        if(used.has(c)||++guard>outside.length)return null;
      }
      let len=0;for(const q of parts)len+=q.tags.length;
      const ring=new Int32Array(2*len),tags=new Int32Array(len);let at=0;
      for(const q of parts){ring.set(q.ring,2*at);tags.set(q.tags,at);at+=q.tags.length;}
      if(len<3||!area2(ring))return null;
      rings.push({ring,tags,from});
    }
    for(const c of inside)if(!used.has(c))return null;
    return rings;
  }
  // ---- The previous solution's rings by box: one entry per ring array {ring, tags, box, area, outer};
  // islands maps an outer entry to its island. A patch copies the cell lists it changes and the island
  // map, so the previous layout stays valid for the solution it describes.
  let areaEntries=new WeakMap(),areaDerived=new WeakMap();
  // areaDerived: the island a patched one came from and the holes it lost and gained, for the next keep (areaKeep).
  // from holds nothing: the island is only looked up in what the last keep kept, which holds it as long as it can
  // be found there. Held, it would keep the one it came from, and so on back through every edit. Of a hole that went or
  // came only its place is kept: its rings may be freed before the island is let go.
  const placeOf=({box,area})=>({box,area});
  function areaEntry(r,outer){
    let e=areaEntries.get(r.ring);
    if(!e||e.tags!==r.tags){e={ring:r.ring,tags:r.tags,box:areaRingInfo(r.ring).box,area:areaRingArea(r.ring),outer};areaEntries.set(r.ring,e);}
    return e;
  }
  function areaLayout(islands,frame){
    let n=0;for(const isl of islands)n+=1+isl.holes.length;
    /** @type {ReturnType<typeof areaCells> & {big: any[], islands: Map<any, any>, own: Set<any> | null, cells?: any[][]}} */
    const L={...areaCells(frame[0],frame[1],frame[2],frame[3],n),big:[],islands:new Map(),own:null};
    L.cells=Array.from({length:L.cols*L.rows},()=>[]);
    for(const isl of islands){const o=areaEntry(isl,true);areaPlace(L,o,false);L.islands.set(o,isl);for(const h of isl.holes)areaPlace(L,areaEntry(h,false),false);}
    return L;
  }
  const areaLayoutCopy=L=>({...L,cells:L.cells.slice(),big:L.big.slice(),islands:new Map(L.islands),own:new Set()});
  function areaPlace(L,e,remove){
    const s=areaSpan(L,e.box);
    if(areaWide(s)){if(remove){const i=L.big.indexOf(e);if(i>=0)L.big.splice(i,1);}else L.big.push(e);return;}
    for(let r=s[2];r<=s[3];r++)for(let c=s[0];c<=s[1];c++){
      const id=r*L.cols+c;
      if(L.own&&!L.own.has(id)){L.cells[id]=L.cells[id].slice();L.own.add(id);}
      const list=L.cells[id];
      if(remove){const i=list.indexOf(e);if(i>=0)list.splice(i,1);}else list.push(e);
    }
  }
  function areaLayoutVisit(L,b,fn){
    const s=areaSpan(L,b),seen=new Set();
    for(let r=s[2];r<=s[3];r++)for(let c=s[0];c<=s[1];c++)for(const e of L.cells[r*L.cols+c])if(!seen.has(e)){seen.add(e);fn(e);}
    for(const e of L.big)if(!seen.has(e)){seen.add(e);fn(e);}
  }
  // The island a hole belongs to, by the rule of CORE.islands: the outer ring of least area, larger
  // than the hole, whose box holds the hole's box and which holds the hole's first vertex off its
  // boundary (or all of them on it). Outers that hold the hole's box are listed in the cell of its
  // lower left corner.
  function areaParent(L,h){
    let best=null;const b=h.box,s=areaSpan(L,b),list=L.cells[s[2]*L.cols+s[0]];
    const test=o=>{
      if(!o.outer||o.area<=h.area||o.box[0]>b[0]||o.box[1]>b[1]||o.box[2]<b[2]||o.box[3]<b[3]||(best&&o.area>=best.area))return;
      let side=0;for(let i=0;i<h.ring.length&&!side;i+=2)side=areaPointInRing(h.ring[i],h.ring[i+1],o.ring);
      if(side>=0)best=o;
    };
    for(const o of list)test(o);for(const o of L.big)test(o);
    return best;
  }
  function areaPatch(job,task,prior,inputs,dirtyBoxes,stats){
    if(!prior)return "first-solve";
    if(!Array.isArray(dirtyBoxes))return "global-change";
    if(prior.S!==job.S||prior.ox!==job.ox||prior.oy!==job.oy||prior.hasBoard!==task.hasBoard||prior.K!==task.K)return "frame-or-classes";
    if(!ordinaryOverlay(prior.solved.stats))return "previous-overlay";
    let tq=now();const diff=areaDifference(prior.inputs,inputs);stats.tDiff=now()-tq;
    if(!diff)return "arc-identities";
    const {changed}=diff,frame=areaFrameBox(job.clear.work,job),limit=inputs.primitives*AREA_LIMIT;
    const overlayStats={...prior.solved.stats,edges:0,merged:0,tPlanar:0,tMerge:0,tClassify:0,tTrace:0,tIslands:0,tSolve:0};
    // Changed long inputs paired with their old versions; the arcs on the edges a pair shares follow
    // the same one-to-one map as the arcs of unchanged inputs.
    const paired=changed.length?areaPairs(changed,inputs.records,areaLongTest(frame)):{pairs:[],rest:[]};
    let {arcMap,reverse,shifted}=diff;
    const pairIds=paired.pairs.flatMap(p=>p[2]);
    let pairShift=false;for(let q=0;q<pairIds.length;q+=2)if(pairIds[q]!==pairIds[q+1])pairShift=true;
    if(pairShift&&!arcMap){const m=areaArcMaps(prior.inputs,inputs);if(!m)return "arc-identities";({arcMap,reverse}=m);shifted=true;}
    if(arcMap)for(let q=0;q<pairIds.length;q+=2){
      const a=pairIds[q],b=pairIds[q+1];if(a<0&&b<0)continue;if(a<0||b<0)return "arc-identities";
      if(arcMap.has(a)&&arcMap.get(a)!==b||reverse.has(b)&&reverse.get(b)!==a)return "arc-identities";
      arcMap.set(a,b);reverse.set(b,a);
    }
    if(!changed.length&&!shifted){
      Object.assign(stats,{mode:"unchanged",bounds:null,mm2:0,shapes:0,primitives:0});
      return {...prior.solved,stats:overlayStats};
    }
    // Arc ids that moved: the kept rings take the new ids (a new ring array where any tag changed).
    // A ring whose arcs are not all mapped can only be one the patch replaces (its inputs changed).
    let islands0=prior.solved.islands,L0=prior.solved.layout;const retagged=new Set(),unmapped=new Set();
    if(shifted){
      const retag=r=>{const k=areaRetag(r,arcMap);if(k)return k;unmapped.add(r.ring);return r;};
      islands0=[];
      for(const isl of prior.solved.islands){
        const o=retag(isl);
        const holes=[];let moved=o!==isl;
        for(const h of isl.holes){const k=retag(h);if(k!==h)moved=true;holes.push(k);}
        if(!moved){islands0.push(isl);continue;}
        const next={ring:o.ring,tags:o.tags,links:[],holes};
        areaDerived.set(next,{from:new WeakRef(isl),lost:[],gained:[]});retagged.add(next);
        islands0.push(next);
      }
      L0=null;
    }
    if(!L0)L0=areaLayout(islands0,frame);
    const t0=now();
    let region=null;
    const added=[],insidePieces=[];
    if(changed.length){
      tq=now();areaRecordGrid(inputs);stats.tGrid=now()-tq;
      stats.frameArea=areaOf(frame);
      region=areaRegion(inputs,paired,task.K,limit,stats,frame);
      stats.tRegion=now()-tq;
      if(typeof region==="string")return region;
      const inside=CORE.pourInside(task.K,task.hasBoard),w=new Int32Array(task.K);
      for(const c of region.components){
        const rings=CORE.overlayRings(c.shapes,task.K,v=>{for(let i=0;i<v.length;i++)w[i]=v[i]+c.winding[i];return inside(w);},overlayStats);
        if(!ordinaryOverlay(overlayStats))return "local-overlay";
        // Only what lies inside the component is the new solution's: a ring inside it is new, a ring
        // that crosses its boundary gives its pieces between cut points (areaSplice), and the rest (long
        // inputs far from the component, solved there without the other inputs) is dropped.
        for(const r of rings){
          const cut=areaCut(r.ring,c,stats);
          if(!cut)return "local-splice";
          if(cut==="inside")added.push(r);
          else if(cut!=="outside"){const ch=areaChains(r.ring,r.tags,cut.events,true);if(!ch)return "local-splice";for(const q of ch)insidePieces.push(q);}
        }
      }
    }
    overlayStats.tSolve=now()-t0;
    const t1=now();
    // The previous rings: made of inputs inside the region (replaced), outside it (kept), or across its
    // boundary on straddlers (their outside pieces are kept and spliced with the new inside pieces).
    const removed=new Set(),outsidePieces=[],crossing=new Map();
    const regionBox=region?region.boxes.reduce((u,q)=>areaJoin(u,q),null):null;
    if(region){
      const near=new Set();for(const b of region.boxes)areaLayoutVisit(L0,b,e=>near.add(e));
      for(const e of near){
        const cut=areaCut(e.ring,region,stats);
        if(!cut)return "contour-crosses-boundary";
        if(cut==="outside")continue;
        removed.add(e);
        if(cut==="inside")continue;
        const ch=areaChains(e.ring,e.tags,cut.events,false);if(!ch)return "contour-crosses-boundary";
        let count=0;
        for(const q of ch){
          // A ring whose arcs were not all renumbered (some came from inputs the patch replaces) keeps
          // its outside pieces only if every arc on them is renumbered.
          if(unmapped.has(e.ring))for(let m=0;m<q.tags.length;m++){const t=q.tags[m];if(t<0)continue;if(!arcMap.has(t))return "contour-arc-identity";q.tags[m]=arcMap.get(t);}
          q.owner=e;outsidePieces.push(q);count++;
        }
        crossing.set(e,count);
      }
    }
    if(unmapped.size){for(const e of removed)unmapped.delete(e.ring);if(unmapped.size)return "contour-arc-identity";}
    const tCut=now()-t1;
    // An old outer whose pieces all go into one new outer is that outer, changed inside the region: its
    // holes away from the region keep it (containment of a point outside the region's box cannot change
    // when a ring changes only inside it), the others find their outer again.
    const replacedBy=new Map(),replaces=new Map();let spliced=0;
    if(outsidePieces.length||insidePieces.length){
      const joined=areaSplice(outsidePieces,insidePieces);
      if(!joined)return "splice-unmatched";
      for(const j of joined){
        added.push(j);spliced++;
        if(j.from.size!==1)continue;
        const [[o,count]]=j.from;
        if(o.outer&&count===crossing.get(o)&&area2(j.ring)>0){const e=areaEntry(j,true);replacedBy.set(o,e);replaces.set(e,o);}
      }
    }
    const tSplice=now()-t1-tCut;
    // Islands: holes of removed outers, holes the new outers may now hold, and new holes find their
    // outer again; every other hole keeps it.
    const E=areaLayoutCopy(L0),lost=new Map(),gained=new Map(),orphans=[],touched=new Set(),carried=new Map();
    const note=(m,o,e)=>{let l=m.get(o);if(!l)m.set(o,l=[]);l.push(e);touched.add(o);};
    for(const e of removed){
      if(e.outer){
        const to=replacedBy.get(e);
        for(const h of L0.islands.get(e)?.holes||[]){
          const he=areaEntry(h,false);if(removed.has(he))continue;
          if(to&&!areaOverlaps(he.box,regionBox)){let m=carried.get(to);if(!m)carried.set(to,m=new Map());m.set(he,h);}
          else orphans.push(he);
        }
      }
      else{const p=areaParent(L0,e);if(p&&!removed.has(p))note(lost,replacedBy.get(p)||p,e);}
    }
    for(const e of removed){areaPlace(E,e,true);if(e.outer)E.islands.delete(e);}
    const outers=[],holes=[];
    for(const r of added){
      const obj={ring:r.ring instanceof Int32Array?r.ring:Int32Array.from(r.ring),tags:r.tags instanceof Int32Array?r.tags:Int32Array.from(r.tags)};
      const e=areaEntry(obj,area2(obj.ring)>0);(e.outer?outers:holes).push(e);areaPlace(E,e,false);
    }
    for(const o of outers)touched.add(o);
    const pending=new Set([...holes,...orphans]),checked=new Set();
    // A rebuilt outer N holds a point outside the region's box exactly when the outer O it replaces did.
    // A hole there with another outer P (so P is less than O) moves to N only if N is now less than P:
    // unless some outer lies between N and O in area, only holes near the region need asking. Any other
    // new outer lies in the region.
    const near=o=>{
      const was=replaces.get(o);if(!was)return o.box;
      for(const p of E.islands.keys())if(p!==o&&p.area>o.area&&p.area<was.area)return o.box;
      return regionBox;
    };
    for(const o of outers)areaLayoutVisit(E,near(o),h=>{
      if(h.outer||pending.has(h)||checked.has(h)||h.area>=o.area||h.box[0]<o.box[0]||h.box[1]<o.box[1]||h.box[2]>o.box[2]||h.box[3]>o.box[3])return;
      checked.add(h);
      const before=areaParent(L0,h),was=replacedBy.get(before)||before,next=areaParent(E,h);
      if(next===was)return;
      if(!carried.get(was)?.delete(h)&&was)note(lost,was,h);
      if(next)note(gained,next,h);else areaPlace(E,h,true);
    });
    for(const h of pending){const p=areaParent(E,h);if(p)note(gained,p,h);else areaPlace(E,h,true);}
    for(const o of touched){
      if(removed.has(o))continue;
      const from=replaces.get(o),old=E.islands.get(o)||(from?L0.islands.get(from):null),drop=new Set(lost.get(o)||[]),add=gained.get(o)||[],list=[];
      if(from)for(const h of carried.get(o)?.values()||[])list.push(h);
      else if(old)for(const h of old.holes)if(!drop.has(areaEntry(h,false)))list.push(h);
      for(const e of add)list.push({ring:e.ring,tags:e.tags});
      const isl={ring:o.ring,tags:o.tags,links:[],holes:list};
      if(old){
        const base=retagged.has(old)?areaDerived.get(old).from.deref():old;
        if(from){
          // Holes it did not carry over count as lost (a hole lost and found again is tested again).
          const carry=carried.get(o),lostHoles=[];
          for(const h of old.holes){const he=areaEntry(h,false);if(!carry?.has(he))lostHoles.push(he);}
          areaDerived.set(isl,{from:new WeakRef(base),lost:lostHoles.map(placeOf),gained:add.map(placeOf),outerBox:regionBox});
        }else areaDerived.set(isl,{from:new WeakRef(base),lost:Array.from(drop,placeOf),gained:add.map(placeOf)});
      }
      E.islands.set(o,isl);
    }
    E.own=null;
    overlayStats.tIslands=now()-t1;overlayStats.tSolve+=overlayStats.tIslands;
    Object.assign(stats,{mode:region?"local":"unchanged",bounds:region?areaBoundsMm(region.boxes,job):null,mm2:region?region.area/(job.S*job.S):0,
      shapes:region?region.shapes:0,primitives:region?region.components.reduce((n,c)=>n+c.shapes.reduce((m,s)=>m+CORE.ringWords(s)/2,0),0):0,
      boxes:region?region.boxes.length:0,longs:region?region.longs:0,straddlers:region?region.straddlers:0,splicedRings:spliced,
      removedRings:removed.size,addedRings:added.length,rehomedHoles:orphans.length,tCut,tSplice,layout:prior.solved.layout&&!shifted?"kept":"built",arcsMoved:shifted,tIslands:overlayStats.tIslands,tOverlay:overlayStats.tSolve-overlayStats.tIslands});
    return {islands:[...E.islands.values()],stats:overlayStats,layout:E};
  }
  // keep() of a patched solution: the anchors each island touches (links), dead copper, area and size,
  // with the answers of the previous keep (cache) where they still hold, the same as keep() gives.
  // An island the patch left alone is the same object: its links follow its anchors to their new
  // index (the same anchor arrays: prepare reuses them for an unchanged item) and only new anchors are
  // tested. An island the patch changed keeps the answers of the island it came from (areaDerived)
  // except for anchors whose box meets a hole it lost or gained. Any other island, or a change of the
  // tests, is tested in full. Touch tests read only the island's holes near the anchor (a grid of its
  // holes), which gives the answer of CORE.touches over all of them. Returns {solved, cache} or null.
  let areaHoleGrids=new WeakMap();
  function areaTouches(anchor,isl){
    const ib=areaRingInfo(isl.ring).box,b=anchor.box;
    if(b[0]>ib[2]||b[2]<ib[0]||b[1]>ib[3]||b[3]<ib[1])return false;
    const holes=[];
    if(isl.holes.length){
      let g=areaHoleGrids.get(isl);
      if(!g)areaHoleGrids.set(isl,g=areaBoxGrid(null,isl.holes.length,(k,o)=>{const b=areaRingInfo(isl.holes[k].ring).box;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];}));
      areaVisit(g,b,k=>{const h=isl.holes[k],hb=areaRingInfo(h.ring).box;if(areaOverlaps(hb,b))holes.push({ring:h.ring,box:hb});});
    }
    // CORE.touches, step for step: an anchor vertex in the island, the island's first vertex in the
    // anchor, or an island edge (outer or hole) touching an anchor edge. A long outer ring is read
    // through its edge grid (point in ring, and only the edges whose boxes meet the anchor's).
    const r=anchor.ring,n=r.length>>1,P=CORE.pointInRing,T=CORE.segmentsTouch,ring=isl.ring,m=ring.length>>1;
    const inIsland=(x,y)=>{
      const o=areaPointInRing(x,y,ring);if(o<0)return false;if(o===0)return true;
      for(const h of holes)if(x>=h.box[0]&&x<=h.box[2]&&y>=h.box[1]&&y<=h.box[3]&&P(x,y,h.ring)>0)return false;
      return true;
    };
    for(let i=0;i<n;i++)if(inIsland(r[2*i],r[2*i+1]))return true;
    if(P(ring[0],ring[1],r)>=0)return true;
    const cross=(x1,y1,x2,y2)=>{
      if(Math.max(x1,x2)<b[0]||Math.min(x1,x2)>b[2]||Math.max(y1,y2)<b[1]||Math.min(y1,y2)>b[3])return false;
      for(let k=0,l=n-1;k<n;l=k++)if(T(x1,y1,x2,y2,r[2*l],r[2*l+1],r[2*k],r[2*k+1]))return true;
      return false;
    };
    if(m<=AREA_LONG){for(let i=0,j=m-1;i<m;j=i++)if(cross(ring[2*j],ring[2*j+1],ring[2*i],ring[2*i+1]))return true;}
    else{let hit=false;areaVisit(areaEdgeGrid(ring),b,k=>{const j=k?k-1:m-1;if(cross(ring[2*j],ring[2*j+1],ring[2*k],ring[2*k+1])){hit=true;return true;}});if(hit)return true;}
    for(const h of holes){const g=h.ring,q=g.length>>1;for(let i=0,j=q-1;i<q;j=i++)if(cross(g[2*j],g[2*j+1],g[2*i],g[2*i+1]))return true;}
    return false;
  }
  function areaKeep(solved,task,cache){
    const t0=now(),A=task.anchors,n=A.length,index=new Map();
    for(let k=0;k<n;k++){if(index.has(A[k]))return null;index.set(A[k],k);}
    const same=!!cache&&cache.removeDead===task.removeDead&&cache.minArea===task.minArea&&cache.minSize===task.minSize;
    const anchor=k=>({ring:A[k],box:areaRingInfo(A[k]).box});
    let to=null;const fresh=[];
    if(same){
      const seen=new Uint8Array(n);to=new Int32Array(cache.anchors.length);
      for(let k=0;k<to.length;k++){const j=index.get(cache.anchors[k]);to[k]=j??-1;if(j!=null)seen[j]=1;}
      for(let k=0;k<n;k++)if(!seen[k])fresh.push(k);
    }
    const byIsland=new WeakMap(),out=[];let dead=0,local=0,aGrid=null,aGridNeed=!same&&solved.islands.length>=2?2:0;
    const anchorGrid=()=>aGrid||(aGrid=areaBoxGrid(null,n,(k,o)=>{const b=areaRingInfo(A[k]).box;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];}));
    for(const isl of solved.islands){
      const c=same?cache.byIsland.get(isl):null,d=!c&&same?areaDerived.get(isl):null,c0=d?cache.byIsland.get(d.from.deref()):null;
      let links,area;
      if(c||c0){
        const base=c||c0,retest=new Set(fresh);
        if(c0){
          // An outer ring rebuilt across the region (d.outerBox) changed only inside the region's box.
          const changedBoxes=[...d.lost,...d.gained].map(e=>e.box);if(d.outerBox)changedBoxes.push(d.outerBox);
          if(changedBoxes.length){
            if(n>=16&&(changedBoxes.length>=2||++aGridNeed>=2)){
              const g=anchorGrid();
              for(const h of changedBoxes)areaVisit(g,h,k=>{if(areaOverlaps(areaRingInfo(A[k]).box,h))retest.add(k);});
            }else{
              let u=null;for(const b of changedBoxes)u=areaJoin(u,b);
              for(let k=0;k<n;k++){const b=areaRingInfo(A[k]).box;if(areaOverlaps(b,u)&&changedBoxes.some(h=>areaOverlaps(b,h)))retest.add(k);}
            }
          }
        }
        links=[];
        for(const k of base.links){const j=to[k];if(j>=0&&!retest.has(j))links.push(j);}
        for(const k of retest)if(areaTouches(anchor(k),isl))links.push(k);
        links.sort((a,b)=>a-b);
        area=c?c.area:d.outerBox?areaRingArea(isl.ring)-isl.holes.reduce((s,h)=>s+areaRingArea(h.ring),0):c0.area+d.lost.reduce((s,e)=>s+e.area,0)-d.gained.reduce((s,e)=>s+e.area,0);
        local++;
      }else{
        links=[];
        if(n>=16&&++aGridNeed>=2){
          areaVisit(anchorGrid(),areaRingInfo(isl.ring).box,k=>{if(areaTouches(anchor(k),isl))links.push(k);});
          if(links.length>1)links.sort((a,b)=>a-b);
        }else for(let k=0;k<n;k++)if(areaTouches(anchor(k),isl))links.push(k);
        area=areaRingArea(isl.ring)-isl.holes.reduce((s,h)=>s+areaRingArea(h.ring),0);
      }
      const prev=c?.out,o=prev&&prev.links.length===links.length&&prev.links.every((k,i)=>k===links[i])?prev:{ring:isl.ring,tags:isl.tags,links,holes:isl.holes};
      byIsland.set(isl,{links,area,out:o});
      if(task.removeDead&&!links.length){dead++;continue;}
      const b=areaRingInfo(isl.ring).box;
      if(task.minArea>0&&area<task.minArea)continue;
      if(b[2]-b[0]<task.minSize&&b[3]-b[1]<task.minSize)continue;
      out.push(o);
    }
    const stats={...solved.stats,deadIslands:dead,tDead:now()-t0,keep:same?"local":"full",keptIslands:local};
    stats.tSolve=(solved.stats?.tSolve||0)+stats.tDead;
    return {solved:{islands:out,stats},cache:{anchors:A,removeDead:task.removeDead,minArea:task.minArea,minSize:task.minSize,byIsland,islands:solved.islands}};
  }
  function areaBoundsMm(boxes,job){
    let b=null;for(const q of boxes)b=areaJoin(b,q);
    // No box: a long ring changed only where its vertex list starts (the same edges).
    return b&&b.map((v,k)=>v/job.S+(k%2?job.oy:job.ox));
  }
  // Why no local solve can start, before its inputs are read (areaPatch gives the same reasons).
  function areaBlocked(job,task,prior,dirtyBoxes){
    if(!prior)return "first-solve";
    if(!Array.isArray(dirtyBoxes))return "global-change";
    if(prior.S!==job.S||prior.ox!==job.ox||prior.oy!==job.oy||prior.hasBoard!==task.hasBoard||prior.K!==task.K)return "frame-or-classes";
    if(!ordinaryOverlay(prior.solved.stats))return "previous-overlay";
    if(!prior.inputs)return "no-inputs";
    return null;
  }
  function* areaSolveSteps({job,task,prior,area,hash,stage,j,id}){
    const blocked=areaBlocked(job,task,prior,area.dirtyBoxes);
    if(blocked){
      // A full solve. Its inputs are read only if the next local solve can build on the solution:
      // one made with snap rounding cannot (areaPatch "previous-overlay"), and reading them costs
      // about as much as preparing the pour. A detached remote ShapeStore has no local buffers.
      const t0=now(),mm2=areaOf(job.clear.work),n=task.shapes.length;
      const stats={fullMm2:mm2,fullShapes:n,checkedPrimitives:0,mode:"full",reason:blocked,mm2,shapes:n};
      const solved=yield {task,hash,stage,j,job,id};
      let inputs=null;
      if(ordinaryOverlay(solved.stats)&&!task.shapes?.remote){
        const ti=now();inputs=areaInputs(task,job.arcs);
        Object.assign(stats,{fullPrimitives:inputs.primitives,indexedPrimitives:inputs.indexedPrimitives,primitives:inputs.primitives,tInputs:now()-ti});
      }
      stats.milliseconds=now()-t0;
      return {S:job.S,ox:job.ox,oy:job.oy,K:task.K,hasBoard:task.hasBoard,inputs,solved,stats};
    }
    const t0=now(),inputs=areaInputs(task,job.arcs),stats={fullMm2:areaOf(job.clear.work),fullShapes:inputs.records.length,
      fullPrimitives:inputs.primitives,indexedPrimitives:inputs.indexedPrimitives,checkedPrimitives:0,tInputs:now()-t0};
    let solved=areaPatch(job,task,prior,inputs,area.dirtyBoxes,stats);    if(typeof solved==="string"){
      Object.assign(stats,{mode:"full",reason:solved,mm2:stats.fullMm2,shapes:stats.fullShapes,primitives:stats.fullPrimitives});
      solved=yield {task,hash,stage,j,job,id};
    }
    stats.milliseconds=now()-t0;
    return {S:job.S,ox:job.ox,oy:job.oy,K:task.K,hasBoard:task.hasBoard,inputs,solved,stats};
  }
  // over(box): whether box meets any of boxes (integer), through a grid of about 1 mm cells.
  function boxIndex(boxes,S){
    const c=Math.max(16,Math.round(S)),cells=new Map(),key=(x,y)=>x*67108864+y;
    boxes.forEach((b,i)=>{for(let x=Math.floor(b[0]/c);x<=Math.floor(b[2]/c);x++)for(let y=Math.floor(b[1]/c);y<=Math.floor(b[3]/c);y++){const k=key(x,y);let l=cells.get(k);if(!l)cells.set(k,l=[]);l.push(i);}});
    return q=>{
      const x0=Math.floor(q[0]/c),x1=Math.floor(q[2]/c),y0=Math.floor(q[1]/c),y1=Math.floor(q[3]/c);
      if((x1-x0+1)*(y1-y0+1)>cells.size)return boxes.some(b=>areaOverlaps(b,q));
      for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)for(const i of cells.get(key(x,y))||[])if(areaOverlaps(boxes[i],q))return true;
      return false;
    };
  }
  // Stage 3 of an untiled pour: the relief spokes it set aside (job.spokes), added to the copper
  // after the island tests (Altium's spokes are tracks it adds to the poured copper). `solved` is
  // stage 2's final solution; `earlier` stage 2's shapes (the earlier pours' copper, cls 6 and up).
  // A generator of the tasks to solve (each answered with its solution), returning the copper:
  //   1. the spokes whose probe the copper reaches, less what stage 1 cut from them (polygon, board,
  //      obstacles) and the earlier pours: their pieces (spokeTask);
  //   2. the pieces that touch their land and copper, joined to that copper (spokeUnion), linked
  //      with each probe replaced by its land.
  // Copper no drawn piece joins keeps only its other links, and goes with Remove Dead Copper when
  // the probes were all it touched (spokeStrip): a probe predicts a spoke, it connects nothing.
  function* spokeStage(job,solved,earlier){
    if(!job.spokes||!solved?.islands?.length)return solved;
    const t=spokeTask(job,solved,earlier),u=t?spokeUnion(job,solved,t,yield t.task):null;
    if(!u){const islands=spokeStrip(job,solved.islands);return islands===solved.islands?solved:{...solved,islands};}
    return spokeMerge(job,solved,u,yield u.task);
  }
  const spokeIsland=isl=>({ring:isl.ring,box:boxOf(isl.ring),holes:isl.holes.map(h=>({ring:h.ring,box:boxOf(h.ring)}))});
  function spokeTask(job,solved,earlier){
    const sp=job.spokes;if(!sp.rings.length)return null;
    const reached=new Set();for(const isl of solved.islands)for(const k of isl.links)reached.add(k);
    const kept=sp.rings.filter(k=>reached.has(k.anchor));if(!kept.length)return null;
    const shapes=kept.map(k=>({cls:CLS.S,ring:k.ring,sign:k.sign,tags:null}));
    for(const e of sp.env){shapes.push(e);if(e.cls===CLS.A)shapes.push({cls:CLS.R,ring:e.ring,sign:e.sign,tags:null});}
    let K=6;
    if(earlier?.length){
      const over=boxIndex(kept.map(k=>boxOf(k.ring)),job.S);
      for(const e of earlier)if(e.cls>=6&&over(boxOf(e.ring))){shapes.push(e);K=Math.max(K,e.cls+1);}
    }
    return {task:{shapes,K,hasBoard:sp.hasBoard,anchors:[],removeDead:false,minArea:0,minSize:0},kept};
  }
  // The pieces that touch a land of their spokes and the copper one of those spokes probed, with
  // that copper, as one task; null when no piece joins any.
  function spokeUnion(job,solved,t,pieces){
    const sp=job.spokes,byLand=new Map();
    for(const k of t.kept){const r=sp.lands[k.anchor];if(!r)continue;let e=byLand.get(r);if(!e)byLand.set(r,e={land:{ring:r,box:boxOf(r)},probes:new Set()});e.probes.add(k.anchor);}
    const probedBy=new Map();
    solved.islands.forEach((isl,i)=>{for(const k of isl.links)if(sp.lands[k]){let l=probedBy.get(k);if(!l)probedBy.set(k,l=[]);l.push(i);}});
    // Each piece against the lands whose box meets its own (a grid of the land boxes), then against
    // the copper its spokes probed: areaTouches is CORE.touches step for step, reading a long ring
    // through its edge grid, so a piece costs the edges near it, not the island's every edge.
    const lands=[...byLand.values()],grid=areaBoxGrid(null,lands.length,(k,o)=>{const b=lands[k].land.box;o[0]=b[0];o[1]=b[1];o[2]=b[2];o[3]=b[3];});
    const touched=new Set(),joins=[];
    for(const piece of pieces.islands||[]){
      const pi=spokeIsland(piece),edge={ring:piece.ring,box:pi.box};let joined=false;
      areaVisit(grid,pi.box,q=>{
        const {land,probes}=lands[q];
        if(!CORE.touches(land,pi))return;
        for(const k of probes)for(const i of probedBy.get(k)||[])if(areaTouches(edge,solved.islands[i])){touched.add(i);joined=true;}
      });
      if(joined)joins.push(piece);
    }
    if(!joins.length)return null;
    const shapes=[],untouched=[];
    solved.islands.forEach((isl,i)=>{
      if(!touched.has(i)){untouched.push(isl);return;}
      shapes.push({cls:CLS.S,ring:isl.ring,sign:1,tags:isl.tags});
      for(const h of isl.holes)shapes.push({cls:CLS.S,ring:h.ring,sign:1,tags:h.tags});
    });
    const islandEnd=shapes.length;
    for(const p of joins){shapes.push({cls:CLS.S,ring:p.ring,sign:1,tags:p.tags});for(const h of p.holes)shapes.push({cls:CLS.S,ring:h.ring,sign:1,tags:h.tags});}
    for(const e of sp.env)if(e.cls===CLS.A||e.cls===CLS.B){shapes.push(e);if(e.cls===CLS.A)shapes.push({cls:CLS.R,ring:e.ring,sign:e.sign,tags:null});}
    return {task:{shapes,K:6,hasBoard:sp.hasBoard,anchors:sp.anchors,removeDead:false,minArea:0,minSize:0},islandEnd,untouched,spokes:joins.length};
  }
  // Islands without the links only a probe gave them; with Remove Dead Copper, those the probes
  // alone kept are gone. The same array when no island has such a link.
  function spokeStrip(job,islands){
    const lands=job.spokes.lands,dead=job.final.removeDead;
    if(!islands.some(isl=>isl.links.some(k=>lands[k])))return islands;
    const out=[];let cache=null;
    for(const isl of islands){
      if(!isl.links.some(k=>lands[k])){out.push(isl);continue;}
      const links=isl.links.filter(k=>!lands[k]);
      if(!dead||links.length||(job.sameNetAnchors&&islandTouchesRegions(isl,job,job.sameNetAnchors,cache||=new Map())))out.push({...isl,links});
    }
    return out;
  }
  // Stage 3 solved: the untouched islands back with the new ones, stage 2's island counts kept. A
  // ring the spokes left as it was (the same vertices, from any start) stays the stage 2 object, so
  // what is keyed by ring identity (canonical rotations, later pours' offsets) is reused.
  function spokeMerge(job,solved,u,s3){
    const low=r=>{let m=0;for(let i=2;i<r.length;i+=2)if(r[i]<r[m]||(r[i]===r[m]&&r[i+1]<r[m+1]))m=i;return m;};
    const byKey=new Map(),key=r=>{const m=low(r);return r.length+":"+r[m]+":"+r[m+1];};
    for(let i=0;i<u.islandEnd;i++){const e=u.task.shapes[i];if(!e.ring.length)continue;const k=key(e.ring);let l=byKey.get(k);if(!l)byKey.set(k,l=[]);l.push(e);}
    const same=(a,b)=>{const n=a.length,ma=low(a),mb=low(b);for(let i=0;i<n;i++)if(a[(ma+i)%n]!==b[(mb+i)%n])return false;return true;};
    const kept=r=>{const l=byKey.get(key(r.ring));const e=l?.find(e=>same(e.ring,r.ring));return e?{ring:e.ring,tags:e.tags}:r;};
    const islands=s3.islands.map(isl=>{const o=kept(isl);return {...isl,ring:o.ring,tags:o.tags,holes:isl.holes.map(kept)};});
    const stats={...solved.stats,spokes:u.spokes,tSolve:(solved.stats?.tSolve||0)+(s3.stats?.tSolve||0)};
    return {...solved,islands:[...spokeStrip(job,u.untouched),...islands],stats};
  }
  // Stage 3 on the caller's thread (pour(), finish() of a stage-1 solution).
  function withSpokes(job,solved,earlier){
    const g=spokeStage(job,solved,earlier);let r=g.next();
    while(!r.done)r=g.next(CORE.solve(r.value));
    return r.value;
  }
  // The final solution, canonical (every path stores the same bytes). stage1: stage 1's stats.
  function finalize(solved,stage1,area=false){
    CORE.canonical(solved,area?areaCanonical:null,area?areaCanonicalIslands:null);solved.final=true;
    if(stage1&&solved.stats&&!solved.stats.stage1){solved.stats.stage1=stage1;solved.stats.tSolve=(solved.stats.tSolve||0)+(stage1.tSolve||0);}
    return solved;
  }
  // Both stages here (pour(), and finish() of a stage-1 solution): job.poured holds the earlier regions.
  function solveStages(job,solved1){
    const g=stage2Steps(job,solved1,job.poured||[],true);let r=g.next();while(!r.done)r=g.next();
    const s=r.value;
    let solved=s.task?CORE.solve(s.task):s.solved;
    if(s.sameNetAnchors)solved=filterSameNetDead(solved,s.job,s.sameNetAnchors);
    return {job:s.job,solved:finalize(withSpokes(s.job,solved,s.task?.shapes),s.stage1)};
  }
  // The rings of an earlier pour's region r that pour P clears (prepare above; the exact reuse key
  // reads the same rings): same layer, another net, within the clearance of the work box.
  // Rings (holes) wholly outside the work box cannot change the winding inside it; skipping them
  // keeps a large earlier pour cheap to clear. visit(tag, k, c, box, held, j, frame, read): the ring's
  // box; what names it from refill to refill (held: its integer ring with the frame that ring is in, j -1;
  // or eachRing's); read() gives its coordinates, which are made for the reader and not kept here.
  function earlierRingsOf(r,P,layer,net,near,clearance,tol,visit){
    if(r.layer!==layer||r.polygon===P.id||(net&&r.net===net)||!Array.isArray(r.bounds))return;
    const c=clearance(r.net||"","poly",r),b=r.bounds;
    if(!near([b[0]-c,b[1]-c,b[2]+c,b[3]+c]))return;
    const tag=r.polygon??"imported",reach=c+Math.max(SAFE,2e-4)+tol;
    const cached=areaRegionContours.get(r),prepared=cached&&cached.data===dataKey(r)&&cached.count===r.count&&!cached.rings.some(freed)?cached:null;
    const one=(k,rb,held,j,read,frame=null)=>{
      if(near([rb[0]-reach,rb[1]-reach,rb[2]+reach,rb[3]+reach]))visit(tag,k,c,rb,held,j,frame,read);
    };
    if(!prepared)eachRing(r,one);
    else prepared.rings.forEach((ring,k)=>one(k,storedGridRing(areaRingInfo(ring).box,prepared.frame),ring,-1,()=>storedGridRing(ring,prepared.frame),prepared.frame));
  }
  // Dependent pours read the coordinates obtained by decoding the file. (Each grows with its whole
  // number, so a ring's box is its integer box converted.)
  function storedGridRing(ring,{S,ox,oy}){
    const stored=new Float64Array(ring.length);
    for(let i=0;i<ring.length;i+=2){
      stored[i]=((ring[i]/S+ox)/ALTIUM_UNIT)*ALTIUM_UNIT;
      stored[i+1]=((ring[i+1]/S+oy)/ALTIUM_UNIT)*ALTIUM_UNIT;
    }
    return stored;
  }
  // A link's text, for telling equal links apart (the link objects are kept with their prepared item).
  let linkText=new WeakMap();
  function finish(job,solved){const g=finishSteps(job,solved);let r=g.next();while(!r.done)r=g.next();return r.value;}
  // What a finished pour reports of its solution (job.stats).
  function finishStats(job,solved){
    const e=solved.stats;
    Object.assign(job.stats,{shapes:job.nShapes??job.task.shapes.length,edges:e.edges,merged:e.merged,passes:e.passes,
      brokenRings:e.brokenRings||0,unresolved:!!e.unresolved,scale:job.S,deadIslands:e.deadIslands,faces:e.faces,rays:e.rays,
      tPrepare:job.tPrepare,tPlanar:e.tPlanar,tMerge:e.tMerge,tClassify:e.tClassify,tTrace:e.tTrace,tIslands:e.tIslands,tDead:e.tDead,tSolve:e.tSolve});
  }
  // finish() as steps: yields after each island's arcs and after its encoding (live pours).
  function* finishSteps(job,solved){
    // A stage-1 solution of an untiled pour (prepare's task, solved by the caller): stage 2 first.
    if(job.final&&!solved.final)({job,solved}=solveStages(job,solved));
    else if(!solved.final)finalize(solved);
    const t0=now(),{regions,stats,P,S,ox,oy,layer,net}=job,e=solved.stats;
    finishStats(job,solved);
    const frame={S,ox,oy};
    let arcCount=0;
    for(const isl of solved.islands){
      // An island's links in the order of their text, not of the board's items: the copper is then the
      // same whatever order the items come in (signatures sum the rows, SIGNATURE_VERSION 5).
      const links=[],seen=new Set(),keys=[];
      for(const k of isl.links){const l=job.links[k];if(!l)continue;let key=linkText.get(l);if(key===undefined)linkText.set(l,key=JSON.stringify(l));if(!seen.has(key)){seen.add(key);links.push(l);keys.push(key);}}
      if(links.length>1){const order=keys.map((_,q)=>q).sort((x,y)=>keys[x]<keys[y]?-1:keys[x]>keys[y]?1:0),was=links.slice();for(let q=0;q<order.length;q++)links[q]=was[order[q]];}
      const rs=[{ring:isl.ring,tags:isl.tags},...isl.holes.map(h=>({ring:h.ring,tags:h.tags}))];
      // An island the area patch left as it was (the same object, areaKeep and areaCanonicalIslands)
      // in the same frame was finished before (areaFinished): its true arcs are the ones found then
      // when the registered arcs its rings are tagged with are the same (areaSameArcs), and it is the
      // region made then while the pour still holds that region with the same links and arcs
      // (regionAgain), so its rings are neither scanned for arcs, converted nor encoded again. The arc
      // scan starts a tagged ring at a change of tag (trueArcSteps); the rings it left are kept too.
      const f0=job.areaExact?areaFinished.get(isl):null,f=f0&&f0.S===S&&f0.ox===ox&&f0.oy===oy&&f0.layer===layer&&f0.net===net?f0:null;
      const arcsAgain=!!f&&(job.sameArcs||areaSameArcs(f.arcs0,job.arcs));
      const arcs0=arcsAgain?f.arcs0:job.areaExact?areaArcValues(rs,job.arcs):null;
      if(arcsAgain)f.rings.forEach((ring,k)=>{rs[k].ring=ring;});
      // The links it had then are the region's too when they are the same objects now (f.links).
      let linksAgain=!!f?.links&&f.links.length===links.length;
      for(let k=0;linksAgain&&k<links.length;k++)linksAgain=links[k]===f.links[k];
      // arcScans: the islands whose rings were scanned for true arcs; arcsKept: the ones that kept theirs.
      if(arcsAgain)stats.arcsKept=(stats.arcsKept||0)+1;else if(job.arcs?.length)stats.arcScans=(stats.arcScans||0)+1;
      const arcs=arcsAgain?f.arcs:job.arcs?.length?yield* trueArcSteps(rs,job,arcs0):null;
      yield;
      /** @type {{polygon: typeof P.id, links: typeof links, hatchSkipped?: boolean, arcs?: NonNullable<typeof arcs>}} */
      const extra={polygon:P.id,links,...(stats.hatchSkipped?{hatchSkipped:true}:{})};
      if(arcs){extra.arcs=arcs;arcCount+=arcs.length/5;}
      // An island identical to one of the pour's regions now (same rings, links and arcs) is that region:
      // not encoded again, and the editor keeps its object and everything cached for it.
      if(job.areaExact){
        let region=f?regionAgain(job.prior,f.region,extra,{links:linksAgain,arcs:arcsAgain&&!!arcs}):null;
        if(region)stats.regionsKept=(stats.regionsKept||0)+1;
        else{
          const contours=rs.map(r=>r.ring);region=encodeLike(job.prior,contours,layer,net,extra,frame);
          if(job.hasDep!==false)areaRegionContours.set(region,{data:dataKey(region),count:region.count,rings:contours,frame});
        }
        areaFinished.set(isl,{region,S,ox,oy,layer,net,arcs0,arcs,links:linksAgain?f.links:links,rings:rs.map(r=>r.ring)});
        regions.push(region);
      }else regions.push(encodeLike(job.prior,rs.map(r=>r.ring),layer,net,extra,frame));
      yield;
    }
    stats.arcs=arcCount;stats.regions=regions.length;stats.tFinish=now()-t0;
    stats.ms=(job.tPrepare||0)+(e.tSolve||0)+stats.tFinish;
    return regions;
  }

  // ------------------------------------------------------------ true arcs
  // A run of two or more consecutive edges tagged with one registered arc,
  // whose vertices all lie on it (within 1.5 grid units), is kept as a true
  // arc through those vertices: region.arcs = [ring, i0, i1, cx, cy, ...]
  // with vertex indices (i1 may equal the ring length: vertex 0) and the
  // centre in mm. The polyline stays the region's geometry (rendering, DRC,
  // fallback). The arc has the vertices' radius, so against the polyline it
  // only removes copper (by less than the arc approximation); a run is
  // dropped when any other edge of the region reaches into that sliver, so
  // the arc contour can never touch or cross another edge.
  function trueArcs(rs,job){const g=trueArcSteps(rs,job);let r=g.next();while(!r.done)r=g.next();return r.value;}
  // What the last arc scan of an area solve's island found, by ring (areaArcRings): the ring as scanned
  // (started at a change of tag), its candidate runs [i0, i1, tag, ...] and, for each, the arc's centre
  // or null when the run was dropped. A run's verdict reads the ring and the edges of the island inside
  // the arc's circle. The next scan of an island made of the same rings but for a few (the area patch
  // keeps a ring it did not change as the same object) therefore keeps every verdict whose circle is
  // clear of the boxes of the rings that went and of the rings that came, and tests only the others,
  // against the rings near them. Rings last scanned in different islands (two islands joined) are all
  // tested again. The arcs are the ones a scan of every ring finds. A record keeps the registered arcs
  // its ring is tagged with (areaArcValues), not the solve's table of every arc.
  let areaArcRings=new WeakMap();const NO_RUNS=Object.freeze([]);
  const ARC_DIRTY_MAX=64;
  // One box per ring around the edges (x0, y0 to x1, y1, in ring order) that the rings in `gone` and
  // the rings in `came` do not share. A ring's start does not matter.
  function changedEdgeBoxes(gone,came){
    let n=0;for(const g of gone)n+=g.length>>1;
    let size=4;while(size<2*n+1)size<<=1;
    const table=new Int32Array(size).fill(-1),at=new Int32Array(4*n),owner=new Int32Array(n),used=new Uint8Array(n),mask=size-1;
    const slot=(a,b,c,d)=>{let h=Math.imul(a,0x9E3779B1)^Math.imul(b,0x85EBCA6B)^Math.imul(c,0xC2B2AE35)^Math.imul(d,0x27D4EB2F);h^=h>>>15;return h&mask;};
    const grow=(box,a,b,c,d)=>{
      box??=[Infinity,Infinity,-Infinity,-Infinity];
      box[0]=Math.min(box[0],a,c);box[1]=Math.min(box[1],b,d);box[2]=Math.max(box[2],a,c);box[3]=Math.max(box[3],b,d);
      return box;
    };
    let e=0;
    gone.forEach((g,q)=>{
      const m=g.length>>1;
      for(let j=0;j<m;j++,e++){
        const k=(j+1)%m;at[4*e]=g[2*j];at[4*e+1]=g[2*j+1];at[4*e+2]=g[2*k];at[4*e+3]=g[2*k+1];owner[e]=q;
        let h=slot(at[4*e],at[4*e+1],at[4*e+2],at[4*e+3]);while(table[h]>=0)h=(h+1)&mask;table[h]=e;
      }
    });
    const boxes=[];
    for(const g of came){
      const m=g.length>>1;let box=null;
      for(let j=0;j<m;j++){
        const k=(j+1)%m,a=g[2*j],b=g[2*j+1],c=g[2*k],d=g[2*k+1];
        let found=false;
        for(let h=slot(a,b,c,d);table[h]>=0;h=(h+1)&mask){
          const i=table[h];
          if(!used[i]&&at[4*i]===a&&at[4*i+1]===b&&at[4*i+2]===c&&at[4*i+3]===d){used[i]=1;found=true;break;}
        }
        if(!found)box=grow(box,a,b,c,d);
      }
      if(box)boxes.push(box);
    }
    const left=new Array(gone.length).fill(null);
    for(let i=0;i<n;i++)if(!used[i])left[owner[i]]=grow(left[owner[i]],at[4*i],at[4*i+1],at[4*i+2],at[4*i+3]);
    for(const box of left)if(box)boxes.push(box);
    return boxes;
  }
  // trueArcs as steps: yields every 500 rings and every 2000 candidate runs (live pours).
  function* trueArcSteps(rs,job,islandArcs=null){
    const A=job.arcs,S=job.S,ox=job.ox,oy=job.oy;
    const on=(ring,v,t)=>{const n=ring.length>>1,w=v%n;return Math.abs(Math.hypot(ring[2*w]-(A[3*t]-ox)*S,ring[2*w+1]-(A[3*t+1]-oy)*S)-A[3*t+2]*S)<=1.5;};
    const onArc=(ring,i0,i1,t)=>{for(let v=i0;v<=i1;v++)if(!on(ring,v,t))return false;return true;};
    let cand=null;
    // Split edges keep their arc's tag, so a run can start or end at a
    // crossing: keep the stretches whose vertices are on the circle.
    const runs=(ring,i,j,t)=>{
      let a=-1;
      for(let v=i;v<=j+1;v++){
        const ok=v<=j&&on(ring,v,t);
        if(ok&&a<0)a=v;
        if(!ok&&a>=0){if(v-1-a>=2)cand.push(a,v-1,t);a=-1;}
      }
    };
    const scan=r=>{
      const n=r.ring.length>>1;
      if(!r.tags||r.tags.length!==n||n<3)return;
      let s=-1;for(let i=0;i<n;i++)if(r.tags[i]!==r.tags[(i+n-1)%n]){s=i;break;}
      if(s<0){
        const t=r.tags[0];if(t<0||n<4||!onArc(r.ring,0,n,t))return;
        cand.push(0,n>>1,t,n>>1,n,t);return;
      }
      if(s>0){
        const ring=new Int32Array(2*n),tags=new Int32Array(n);
        ring.set(r.ring.subarray(2*s));ring.set(r.ring.subarray(0,2*s),2*(n-s));
        tags.set(r.tags.subarray(s));tags.set(r.tags.subarray(0,s),n-s);
        r.ring=ring;r.tags=tags;
      }
      for(let i=0;i<n;){
        let j=i;const t=r.tags[i];while(j<n&&r.tags[j]===t)j++;
        if(t>=0&&j-i>=2)runs(r.ring,i,j,t);
        i=j;
      }
    };
    // Each ring's runs: the ones its last scan found when the ring, its tags and their arcs are the same.
    // Family metadata (S, ox, oy, island arcs, packed boxes/reaches/cands/outs) lives once per island.
    const N=rs.length,memo=job.areaExact?new Array(N):null,source=memo&&rs.map(r=>r.ring),sourceTags=memo&&rs.map(r=>r.tags);
    const lists=new Array(N);
    let family=null,mixed=false,total=0;
    const families=memo&&new Set(),famOk=memo&&new Map();
    const familyValid=f=>{
      let ok=famOk.get(f);
      if(ok===undefined){ok=f.S===S&&f.ox===ox&&f.oy===oy&&areaSameArcs(f.arcs,A);famOk.set(f,ok);}
      return ok;
    };
    for(let k=0;k<N;k++){
      const r=rs[k],e=memo?areaArcRings.get(r.ring):null;
      if(e)families.add(e.family);
      if(e&&e.tags===r.tags&&familyValid(e.family)){
        memo[k]=e;
        if(family===null)family=e.family;else if(family!==e.family)mixed=true;
        r.ring=e.ring;r.tags=e.rtags;lists[k]=e.cands;
      }else{cand=[];scan(r);lists[k]=cand.length?cand:NO_RUNS;}
      total+=lists[k].length;
      if(k%500===499)yield;
    }
    if(!total&&!memo)return null;
    const boxes=new Array(N);
    const boxAt=k=>{
      let b=boxes[k];
      if(b)return b;
      const e=memo?.[k];
      if(e){const fb=e.family.boxes,o=4*e.idx;return boxes[k]=[fb[o],fb[o+1],fb[o+2],fb[o+3]];}
      return boxes[k]=boxOf(rs[k].ring);
    };
    // The boxes where the island's edges are not the ones the kept verdicts read: of the edges that
    // only the rings that went or only the rings that came have (a long ring cut in one place differs
    // there, not over its whole box).
    let dirty=null;
    if(family&&!mixed){
      const here=new Set(source),gone=[],came=[];
      for(const ring of family.rings)if(!here.has(ring))gone.push(ring);
      for(let k=0;k<N;k++)if(!memo[k])came.push(rs[k].ring);
      // (A ring that went may have been freed since that scan, where a refill in between left the island out: which
      // edges went is then unknown, and every run is tested.)
      if(gone.length+came.length<=ARC_DIRTY_MAX&&!gone.some(freed))dirty=changedEdgeBoxes(gone,came);
    }
    // need: [ring, run] pairs to test. outs[k][2c], outs[k][2c+1]: run c's centre in mm (NaN: no arc).
    const outs=new Array(N),need=[];
    let maxR=1,ux0=Infinity,uy0=Infinity,ux1=-Infinity,uy1=-Infinity;
    for(let k=0;k<N;k++){
      const list=lists[k],e=memo?.[k],n=list.length/3;
      if(!n){outs[k]=NO_RUNS;continue;}
      // A kept ring whose circles all lie clear of the changed edges (reach: the box around them) keeps
      // every verdict without a look at its runs.
      if(dirty&&e&&e.family.reaches){
        const fr=e.family.reaches,o=4*e.idx,rx0=fr[o],ry0=fr[o+1],rx1=fr[o+2],ry1=fr[o+3];
        if(rx0<=rx1){
          let near=false;
          for(const b of dirty)if(b[0]<=rx1&&b[2]>=rx0&&b[1]<=ry1&&b[3]>=ry0){near=true;break;}
          if(!near){outs[k]=e.outs;continue;}
        }
      }
      let out=dirty&&e?e.outs:null;
      for(let c=0;c<n;c++){
        const t=list[3*c+2],cx=(A[3*t]-ox)*S,cy=(A[3*t+1]-oy)*S,R=A[3*t+2]*S+1;
        if(dirty&&e){
          let hit=false;
          for(const b of dirty)if(b[0]<=cx+R&&b[2]>=cx-R&&b[1]<=cy+R&&b[3]>=cy-R){hit=true;break;}
          if(!hit)continue;
          if(out===e.outs)out=e.outs.slice();
        }
        need.push(k,c);
        if(R-1>maxR)maxR=R-1;
        if(cx-R<ux0)ux0=cx-R;if(cy-R<uy0)uy0=cy-R;if(cx+R>ux1)ux1=cx+R;if(cy+R>uy1)uy1=cy+R;
      }
      outs[k]=out||new Float64Array(2*n).fill(NaN);
    }
    // stats.arcRuns: candidate runs of the pour's islands scanned for arcs; arcRunsTested: the ones tested.
    if(job.stats){job.stats.arcRuns=(job.stats.arcRuns||0)+total/3;job.stats.arcRunsTested=(job.stats.arcRunsTested||0)+need.length/2;}
    if(need.length){
      // Uniform grid over every edge of the rings that reach the circles under test.
      const sel=[];
      let bx0=Infinity,by0=Infinity,bx1=-Infinity,by1=-Infinity;
      for(let k=0;k<N;k++){
        const b=boxAt(k);
        if(dirty&&!(b[0]<=ux1&&b[2]>=ux0&&b[1]<=uy1&&b[3]>=uy0))continue;
        sel.push(k);
        if(b[0]<bx0)bx0=b[0];if(b[2]>bx1)bx1=b[2];if(b[1]<by0)by0=b[1];if(b[3]>by1)by1=b[3];
      }
      const cs=Math.max(2*maxR+4,(bx1-bx0)/1024,(by1-by0)/1024),cols=Math.floor((bx1-bx0)/cs)+1,rows=Math.floor((by1-by0)/cs)+1;
      const cell=(x,y)=>Math.min(rows-1,Math.max(0,Math.floor((y-by0)/cs)))*cols+Math.min(cols-1,Math.max(0,Math.floor((x-bx0)/cs)));
      // The grid as flat arrays (counts, prefix sums, then the edges of each cell as edge ids;
      // first[q] is the first id of the q-th ring taken): no per-cell arrays, and the candidate scan
      // dedupes by a stamp.
      const first=new Int32Array(sel.length+1);for(let q=0;q<sel.length;q++)first[q+1]=first[q]+(rs[sel[q]].ring.length>>1);
      const ringOf=new Int32Array(first[sel.length]);for(let q=0;q<sel.length;q++)ringOf.fill(q,first[q],first[q+1]);
      const start=new Int32Array(rows*cols+1);
      let fill=null;
      const index=(g,e0,put)=>{
        const n=g.length>>1;
        for(let j=0;j<n;j++){
          const q=(j+1)%n,c0=cell(Math.min(g[2*j],g[2*q]),Math.min(g[2*j+1],g[2*q+1])),c1=cell(Math.max(g[2*j],g[2*q]),Math.max(g[2*j+1],g[2*q+1]));
          const r0=Math.floor(c0/cols),r1=Math.floor(c1/cols),k0=c0%cols,k1=c1%cols;
          for(let a=r0;a<=r1;a++)for(let b=k0;b<=k1;b++){const id=a*cols+b;if(put)put[fill[id]++]=e0+j;else start[id+1]++;}
        }
      };
      for(let q=0;q<sel.length;q++){index(rs[sel[q]].ring,first[q],null);if(q%500===499)yield;}
      for(let c=0;c<rows*cols;c++)start[c+1]+=start[c];
      fill=start.slice(0,rows*cols);
      const items=new Int32Array(start[rows*cols]),stamp=new Int32Array(first[sel.length]);
      for(let q=0;q<sel.length;q++){index(rs[sel[q]].ring,first[q],items);if(q%500===499)yield;}
      const TWO=2*Math.PI,wrap=a=>{a%=TWO;return a<0?a+TWO:a;};
      let done=0;
      for(let p=0;p<need.length;p+=2){
        if(++done%2000===0)yield;
        const k=need[p],c=need[p+1],list=lists[k],i0=list[3*c],i1=list[3*c+1],t=list[3*c+2];
        outs[k][2*c]=outs[k][2*c+1]=NaN;
        const g=rs[k].ring,n=g.length>>1,cx=(A[3*t]-ox)*S,cy=(A[3*t+1]-oy)*S,R=A[3*t+2]*S+1;
        const ang=v=>Math.atan2(g[2*(v%n)+1]-cy,g[2*(v%n)]-cx);
        let sweep=0;for(let v=i0;v<i1;v++){let d=ang(v+1)-ang(v);while(d>Math.PI)d-=TWO;while(d< -Math.PI)d+=TWO;sweep+=d;}
        const dir=sweep<0?-1:1,a0=ang(i0);sweep=Math.abs(sweep);
        if(!(sweep>1e-9&&sweep<TWO-1e-9))continue;
        const rel=a=>wrap(dir*(a-a0));
        // The arc only moves the run's chords out to the circle: copper nearer the centre than every
        // chord of the run (a relief spoke running in to the land's centre) cannot meet it.
        let rIn=Infinity;
        for(let v=i0;v<i1;v++){
          const ax=g[2*(v%n)]-cx,ay=g[2*(v%n)+1]-cy,bx=g[2*((v+1)%n)]-cx,by=g[2*((v+1)%n)+1]-cy,ex=bx-ax,ey=by-ay,l=ex*ex+ey*ey;
          const f=l>0?Math.max(0,Math.min(1,-(ax*ex+ay*ey)/l)):0;rIn=Math.min(rIn,Math.hypot(ax+f*ex,ay+f*ey));
        }
        rIn-=2;
        // The angular stretch of the edge piece from t1 to t2 (relative to the centre) meets the sweep.
        const meets=(px,py,dx,dy,t1,t2)=>{
          if(t2<t1)return false;
          const x1=px+t1*dx,y1=py+t1*dy,x2=px+t2*dx,y2=py+t2*dy;
          const u=rel(Math.atan2(y1,x1)),dl=dir*Math.atan2(x1*y2-y1*x2,x1*x2+y1*y2);
          const lo=Math.min(u,u+dl),hi=Math.max(u,u+dl),eps=1e-7;
          return (hi>eps&&lo<sweep-eps)||(hi-TWO>eps&&lo-TWO<sweep-eps)||(hi+TWO>eps&&lo+TWO<sweep-eps);
        };
        let clear=true;
        const cA=cell(cx-R,cy-R),cB=cell(cx+R,cy+R);
        for(let a=Math.floor(cA/cols);a<=Math.floor(cB/cols)&&clear;a++)for(let b=cA%cols;b<=cB%cols&&clear;b++){
          const id=a*cols+b,q1=start[id+1];
          for(let q=start[id];q<q1&&clear;q++){
            const e=items[q];if(stamp[e]===done)continue;stamp[e]=done;
            const rq=ringOf[e],rk=sel[rq],j=e-first[rq];
            // Edges incident to the run's vertices are the arc's own neighbours.
            if(rk===k&&((j-(i0-1)+n)%n)<=i1-i0+1)continue;
            const h=rs[rk].ring,m=h.length>>1,jq=(j+1)%m,px=h[2*j]-cx,py=h[2*j+1]-cy,dx=h[2*jq]-h[2*j],dy=h[2*jq+1]-h[2*j+1];
            const qa=dx*dx+dy*dy,qb=2*(px*dx+py*dy),qc=px*px+py*py-R*R,disc=qb*qb-4*qa*qc;
            if(!(qa>0)||disc<0)continue;
            const sq=Math.sqrt(disc),t1=Math.max(0,(-qb-sq)/(2*qa)),t2=Math.min(1,(-qb+sq)/(2*qa));
            if(t1>t2)continue;
            // Leave out the piece inside the inner circle.
            const qi=px*px+py*py-rIn*rIn,di=rIn>0?qb*qb-4*qa*qi:-1;
            if(di>0){
              const si=Math.sqrt(di),s1=(-qb-si)/(2*qa),s2=(-qb+si)/(2*qa);
              if(meets(px,py,dx,dy,t1,Math.min(t2,s1))||meets(px,py,dx,dy,Math.max(t1,s2),t2))clear=false;
            }else if(meets(px,py,dx,dy,t1,t2))clear=false;
          }
        }
        if(!clear)continue;
        // Centre on the bisector of the end points: both radii are then equal.
        const sxm=g[2*(i0%n)]/S+ox,sym=g[2*(i0%n)+1]/S+oy,exm=g[2*(i1%n)]/S+ox,eym=g[2*(i1%n)+1]/S+oy;
        let ccx=A[3*t],ccy=A[3*t+1];
        const ux=exm-sxm,uy=eym-sym,ul=Math.hypot(ux,uy);
        if(ul>1e-9){const nx=-uy/ul,ny=ux/ul,mx=(sxm+exm)/2,my=(sym+eym)/2,d=(ccx-mx)*nx+(ccy-my)*ny;ccx=mx+nx*d;ccy=my+ny*d;}
        outs[k][2*c]=Math.round(ccx*1e6)/1e6;outs[k][2*c+1]=Math.round(ccy*1e6)/1e6;
      }
    }
    // Every ring's record changes together, after the last step: a scan dropped part way leaves the
    // records of the scan before it. A ring that left its island loses its record.
    if(memo){
      const flatBoxes=new Int32Array(4*N),flatReaches=total?new Float64Array(4*N):null;
      const candPool=total?new Int32Array(total):null,outPool=total?new Float64Array((total/3)*2):null;
      const next={rings:source,S,ox,oy,arcs:islandArcs??areaArcValues(rs.map((r,k)=>({tags:sourceTags[k]})),A),boxes:flatBoxes,reaches:flatReaches};
      const here=new Set(source);
      for(const f of families)for(const ring of f.rings)if(!here.has(ring))areaArcRings.delete(ring);
      let cOff=0,oOff=0;
      for(let k=0;k<N;k++){
        const e=memo[k],o=4*k;
        if(e){
          const fb=e.family.boxes,eo=4*e.idx;
          flatBoxes[o]=fb[eo];flatBoxes[o+1]=fb[eo+1];flatBoxes[o+2]=fb[eo+2];flatBoxes[o+3]=fb[eo+3];
          if(flatReaches){
            const fr=e.family.reaches;
            if(fr){flatReaches[o]=fr[eo];flatReaches[o+1]=fr[eo+1];flatReaches[o+2]=fr[eo+2];flatReaches[o+3]=fr[eo+3];}
            else{flatReaches[o]=1;flatReaches[o+2]=-1;}
          }
          if(e.cands.length){
            candPool.set(e.cands,cOff);e.cands=candPool.subarray(cOff,cOff+e.cands.length);cOff+=e.cands.length;
            outPool.set(outs[k],oOff);e.outs=outPool.subarray(oOff,oOff+outs[k].length);oOff+=outs[k].length;
          }else e.outs=NO_RUNS;
          e.family=next;e.idx=k;
          continue;
        }
        const b=boxAt(k);
        flatBoxes[o]=b[0];flatBoxes[o+1]=b[1];flatBoxes[o+2]=b[2];flatBoxes[o+3]=b[3];
        const list=lists[k];
        let cView=NO_RUNS,oView=NO_RUNS;
        if(list.length){
          let rx0=Infinity,ry0=Infinity,rx1=-Infinity,ry1=-Infinity;
          for(let c=0;c<list.length;c+=3){
            const t=list[c+2],cx=(A[3*t]-ox)*S,cy=(A[3*t+1]-oy)*S,R=A[3*t+2]*S+1;
            if(cx-R<rx0)rx0=cx-R;if(cy-R<ry0)ry0=cy-R;if(cx+R>rx1)rx1=cx+R;if(cy+R>ry1)ry1=cy+R;
          }
          flatReaches[o]=rx0;flatReaches[o+1]=ry0;flatReaches[o+2]=rx1;flatReaches[o+3]=ry1;
          candPool.set(list,cOff);cView=candPool.subarray(cOff,cOff+list.length);cOff+=list.length;
          outPool.set(outs[k],oOff);oView=outPool.subarray(oOff,oOff+outs[k].length);oOff+=outs[k].length;
        }else if(flatReaches){flatReaches[o]=1;flatReaches[o+2]=-1;}
        areaArcRings.set(source[k],{tags:sourceTags[k],family:next,ring:rs[k].ring,rtags:rs[k].tags,cands:cView,outs:oView,idx:k});
      }
    }
    const out=[];
    for(let k=0;k<N;k++){
      const list=lists[k],o=outs[k];
      for(let c=0;2*c<o.length;c++)if(o[2*c]===o[2*c])out.push(k,list[3*c],list[3*c+1],o[2*c],o[2*c+1]);
    }
    return out.length?out:null;
  }
  // ------------------------------------------------- public boolean helpers
  const booleanMm=(...args)=>WafflePolygonOverlay.boolean(...args);
  const union=rs=>WafflePolygonOverlay.union(rs);
  const difference=(a,b)=>WafflePolygonOverlay.difference(a,b);
  const intersection=(a,b)=>WafflePolygonOverlay.intersection(a,b);

  // ----------------------------------------- polygon slice / combine / subtract
  const r6=v=>Math.round(v*1e6)/1e6+0;
  const roundPt=p=>[r6(p[0]),r6(p[1])];
  const newPolyId=()=>globalThis.Waffle?.id?.()||("p"+Date.now().toString(36)+Math.random().toString(36).slice(2,8));
  function cleanPolylinePts(pts){
    const raw=Array.isArray(pts?.[0])?pts:(()=>{const o=[];if(Array.isArray(pts))for(let i=0;i+1<pts.length;i+=2)o.push([+pts[i],+pts[i+1]]);return o;})();
    const out=[];
    for(const p of raw){
      if(!Array.isArray(p)||p.length<2||!finite(+p[0])||!finite(+p[1]))continue;
      const x=+p[0],y=+p[1],prev=out[out.length-1];
      if(prev&&Math.hypot(x-prev[0],y-prev[1])<1e-9)continue;
      out.push([x,y]);
    }
    return out;
  }
  function cleanRingPts(pts){
    const out=cleanPolylinePts(pts);
    while(out.length>1&&Math.hypot(out[0][0]-out[out.length-1][0],out[0][1]-out[out.length-1][1])<1e-9)out.pop();
    return out;
  }
  function ringArea2(pts){
    let s=0;const n=pts.length;
    for(let i=0,j=n-1;i<n;j=i++)s+=pts[j][0]*pts[i][1]-pts[i][0]*pts[j][1];
    return s;
  }
  // Normalize outer polygon ring to positive signed area (required before booleanMm,
  // which passes sign:1 without re-orienting so opposite-winding rings would cancel).
  function orientPositive(ring){
    const pts=cleanRingPts(ring);
    if(pts.length<3)return pts;
    return ringArea2(pts)<0?pts.slice().reverse():pts;
  }
  function islandArea(isl){
    let a=Math.abs(ringArea2(isl.outline||[]))/2;
    for(const h of isl.holes||[])a-=Math.abs(ringArea2(h))/2;
    return a;
  }
  function cleanIsland(isl){
    const outline=orientPositive(isl.outline||[]).map(roundPt);
    if(outline.length<3||Math.abs(ringArea2(outline))<1e-6)return null;
    const holes=(isl.holes||[]).map(h=>cleanRingPts(h).map(roundPt)).filter(h=>h.length>=3&&Math.abs(ringArea2(h))>=1e-6);
    const out={outline,holes};
    return islandArea(out)>=1e-6?out:null;
  }
  // 1 strictly inside, 0 on boundary (within 1e-7 mm), -1 outside.
  function pointInPoly(px,py,ring){
    const G=globalThis.WaffleGeometry;
    let inside=false;const n=ring.length;
    for(let i=0,j=n-1;i<n;j=i++){
      const x1=ring[j][0],y1=ring[j][1],x2=ring[i][0],y2=ring[i][1];
      if(G.pointSegmentDistanceSquared(px,py,x1,y1,x2,y2)<=1e-14)return 0;
      if((y1>py)!==(y2>py)&&px<x1+(py-y1)*(x2-x1)/(y2-y1))inside=!inside;
    }
    return inside?1:-1;
  }
  function segCrossParams(a,b,c,d){
    const ux=b[0]-a[0],uy=b[1]-a[1],vx=d[0]-c[0],vy=d[1]-c[1];
    const wx=c[0]-a[0],wy=c[1]-a[1],den=ux*vy-uy*vx;
    const lenA=Math.hypot(ux,uy),lenC=Math.hypot(vx,vy);
    if(lenA<1e-12||lenC<1e-12)return null;
    if(Math.abs(den)>1e-12*lenA*lenC){
      const t=(wx*vy-wy*vx)/den,u=(wx*uy-wy*ux)/den;
      if(t>=-1e-9&&t<=1+1e-9&&u>=-1e-9&&u<=1+1e-9)return [Math.max(0,Math.min(1,t))];
      return null;
    }
    // Collinear check.
    if(Math.abs(wx*uy-wy*ux)>1e-9*lenA)return null;
    const dotA=ux*ux+uy*uy;
    const t0=((c[0]-a[0])*ux+(c[1]-a[1])*uy)/dotA,t1=((d[0]-a[0])*ux+(d[1]-a[1])*uy)/dotA;
    const lo=Math.max(0,Math.min(t0,t1)),hi=Math.min(1,Math.max(t0,t1));
    if(hi<lo-1e-9)return null;
    return Math.abs(hi-lo)<1e-9?[Math.max(0,Math.min(1,(lo+hi)/2))]:[lo,hi];
  }
  function polylineSelfIntersects(pts){
    const m=pts.length-1;
    if(m<2)return false;
    for(let i=0;i<m;i++){
      if(i+1<m){
        const ax=pts[i+1][0]-pts[i][0],ay=pts[i+1][1]-pts[i][1];
        const bx=pts[i+2][0]-pts[i+1][0],by=pts[i+2][1]-pts[i+1][1];
        const la=Math.hypot(ax,ay),lb=Math.hypot(bx,by);
        if(la>1e-12&&lb>1e-12&&Math.abs(ax*by-ay*bx)<=1e-9*la*lb&&ax*bx+ay*by<0)return true;
      }
      for(let j=i+2;j<m;j++){
        if(segCrossParams(pts[i],pts[i+1],pts[j],pts[j+1]))return true;
      }
    }
    return false;
  }
  function lineEntersPoly(poly,line){
    for(let k=1;k<line.length-1;k++)if(pointInPoly(line[k][0],line[k][1],poly)===1)return true;
    const n=poly.length;
    for(let k=0;k<line.length-1;k++){
      const a=line[k],b=line[k+1],ts=[0,1];
      for(let i=0,j=n-1;i<n;j=i++){
        const hit=segCrossParams(a,b,poly[j],poly[i]);
        if(hit)for(const t of hit)ts.push(t);
      }
      ts.sort((x,y)=>x-y);
      for(let i=0;i<ts.length-1;i++){
        if(ts[i+1]-ts[i]<1e-9)continue;
        const tm=(ts[i]+ts[i+1])/2;
        if(pointInPoly(a[0]+(b[0]-a[0])*tm,a[1]+(b[1]-a[1])*tm,poly)===1)return true;
      }
    }
    return false;
  }
  function lineNearPoly(poly,line,r){
    if(lineEntersPoly(poly,line))return true;
    for(const p of line)if(pointInPoly(p[0],p[1],poly)>=0)return true;
    const G=globalThis.WaffleGeometry,lim=(r+1e-7)*(r+1e-7),n=poly.length;
    for(let k=0;k<line.length-1;k++){
      const a=line[k],b=line[k+1];
      for(let i=0,j=n-1;i<n;j=i++){
        if(G.segmentDistanceSquared(a[0],a[1],b[0],b[1],poly[j][0],poly[j][1],poly[i][0],poly[i][1])<=lim)return true;
      }
    }
    return false;
  }
  function ringBox(pts){
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(const p of pts){if(p[0]<x0)x0=p[0];if(p[0]>x1)x1=p[0];if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];}
    return [x0,y0,x1,y1];
  }
  function boxesOverlap(a,b,eps=1e-6){
    return a[0]<=b[2]+eps&&a[2]>=b[0]-eps&&a[1]<=b[3]+eps&&a[3]>=b[1]-eps;
  }
  function ringCentroid(pts){
    let a=0,cx=0,cy=0;const n=pts.length;
    for(let i=0,j=n-1;i<n;j=i++){
      const f=pts[j][0]*pts[i][1]-pts[i][0]*pts[j][1];
      a+=f;cx+=(pts[j][0]+pts[i][0])*f;cy+=(pts[j][1]+pts[i][1])*f;
    }
    if(Math.abs(a)<1e-12){const b=ringBox(pts);return [(b[0]+b[2])/2,(b[1]+b[3])/2];}
    return [cx/(3*a),cy/(3*a)];
  }
  // Recursively bisect an island that contains interior holes through a hole's centroid
  // (or bbox midpoint) until every resulting piece is a simple hole-free polygon.
  function splitHoledIsland(island,depth=0){
    const holes=island?.holes||[];
    if(!holes.length||depth>32)return island?[island]:[];
    const outline=orientPositive(island.outline);
    const posHoles=holes.map(orientPositive);
    const ob=ringBox(outline);
    const pad=Math.max(ob[2]-ob[0],ob[3]-ob[1],1)+10;
    let bestHole=posHoles[0],bestArea=Math.abs(ringArea2(bestHole));
    for(let i=1;i<posHoles.length;i++){
      const a=Math.abs(ringArea2(posHoles[i]));
      if(a>bestArea){bestArea=a;bestHole=posHoles[i];}
    }
    const hb=ringBox(bestHole),c=ringCentroid(bestHole);
    const hw=hb[2]-hb[0],hh=hb[3]-hb[1];
    const cx=r6(c[0]>hb[0]+hw*0.1&&c[0]<hb[2]-hw*0.1?c[0]:(hb[0]+hb[2])/2);
    const cy=r6(c[1]>hb[1]+hh*0.1&&c[1]<hb[3]-hh*0.1?c[1]:(hb[1]+hb[3])/2);
    const pred=w=>w[0]!==0&&w[1]===0&&w[2]!==0;
    const tryAxis=axis=>{
      let halfA,halfB;
      if(axis==="x"){
        halfA=[[ob[0]-pad,ob[1]-pad],[cx,ob[1]-pad],[cx,ob[3]+pad],[ob[0]-pad,ob[3]+pad]];
        halfB=[[cx,ob[1]-pad],[ob[2]+pad,ob[1]-pad],[ob[2]+pad,ob[3]+pad],[cx,ob[3]+pad]];
      }else{
        halfA=[[ob[0]-pad,ob[1]-pad],[ob[2]+pad,ob[1]-pad],[ob[2]+pad,cy],[ob[0]-pad,cy]];
        halfB=[[ob[0]-pad,cy],[ob[2]+pad,cy],[ob[2]+pad,ob[3]+pad],[ob[0]-pad,ob[3]+pad]];
      }
      const a=booleanMm([[outline],posHoles,[orientPositive(halfA)]],pred).map(cleanIsland).filter(Boolean);
      const b=booleanMm([[outline],posHoles,[orientPositive(halfB)]],pred).map(cleanIsland).filter(Boolean);
      return [...a,...b];
    };
    const primaryAxis=hw>=hh?"x":"y";
    const fallbackAxis=primaryAxis==="x"?"y":"x";
    let parts=tryAxis(primaryAxis);
    const holeCount=list=>list.reduce((s,p)=>s+(p.holes?.length||0),0);
    if(holeCount(parts)>=holes.length)parts=tryAxis(fallbackAxis);
    if(!parts.length||(parts.length===1&&holeCount(parts)>=holes.length))return [island];
    const out=[];
    for(const part of parts){
      if(part.holes?.length)out.push(...splitHoledIsland(part,depth+1));
      else out.push(part);
    }
    return out;
  }
  // Clamp an outward boundary extension along `dir` so the ribbon cap does not cross a narrow
  // concave bay and re-enter another arm of `poly`.
  function clampedBoundaryExt(poly,pt,dir,maxExt,clearance=0){
    const probe=Math.min(1e-5,maxExt*0.5);
    if(probe>0&&pointInPoly(pt[0]+dir[0]*probe,pt[1]+dir[1]*probe,poly)===1)return 0;
    const far=[pt[0]+dir[0]*(maxExt+clearance+1e-3),pt[1]+dir[1]*(maxExt+clearance+1e-3)];
    const rayLen=maxExt+clearance+1e-3;
    let minD=Infinity;
    const n=poly.length;
    for(let i=0,j=n-1;i<n;j=i++){
      const hit=segCrossParams(pt,far,poly[j],poly[i]);
      if(!hit)continue;
      for(const t of hit){
        const d=t*rayLen;
        if(d>1e-6&&d<minD)minD=d;
      }
    }
    if(!Number.isFinite(minD))return maxExt;
    const avail=minD-clearance;
    if(avail<=1e-6)return 0;
    return Math.min(maxExt,avail*0.5);
  }
  // Exact zero-gap planar face split: clip `line` strictly to the interior of `poly`, subdivide
  // `poly`'s boundary at the crossing points, and walk minimal CCW faces of the half-edge graph.
  function sliceRingExact(poly,line){
    const G=globalThis.WaffleGeometry,n=poly.length;
    const cutSegs=[];
    for(let k=0;k<line.length-1;k++){
      const a=line[k],b=line[k+1],ts=[0,1];
      for(let i=0,j=n-1;i<n;j=i++){
        const hit=segCrossParams(a,b,poly[j],poly[i]);
        if(hit)for(const t of hit)ts.push(t);
      }
      ts.sort((x,y)=>x-y);
      const uniq=[];
      for(const t of ts)if(!uniq.length||t-uniq[uniq.length-1]>1e-9)uniq.push(t);
      for(let i=0;i<uniq.length-1;i++){
        const t0=uniq[i],t1=uniq[i+1];
        if(t1-t0<1e-9)continue;
        const tm=(t0+t1)/2;
        if(pointInPoly(a[0]+(b[0]-a[0])*tm,a[1]+(b[1]-a[1])*tm,poly)===1){
          const p0=[a[0]+(b[0]-a[0])*t0,a[1]+(b[1]-a[1])*t0];
          const p1=[a[0]+(b[0]-a[0])*t1,a[1]+(b[1]-a[1])*t1];
          if(Math.hypot(p1[0]-p0[0],p1[1]-p0[1])>1e-7)cutSegs.push([p0,p1]);
        }
      }
    }
    if(!cutSegs.length)return {pieces:[],status:"missed"};
    const V_EPS2=1e-14,verts=[];
    const addVert=p=>{
      for(let i=0;i<verts.length;i++){
        const dx=verts[i][0]-p[0],dy=verts[i][1]-p[1];
        if(dx*dx+dy*dy<=V_EPS2)return i;
      }
      verts.push([p[0],p[1]]);
      return verts.length-1;
    };
    const polyIds=poly.map(addVert);
    const cutPairs=[];
    const cutVertIds=new Set();
    for(const [p0,p1] of cutSegs){
      const u=addVert(p0),v=addVert(p1);
      if(u===v)continue;
      cutPairs.push([u,v]);
      cutVertIds.add(u);cutVertIds.add(v);
    }
    if(!cutPairs.length)return {pieces:[],status:"missed"};
    // Mark which vertices sit on the polygon boundary and subdivide each CCW boundary edge.
    const onBoundary=new Set(polyIds);
    const edgeSplits=Array.from({length:n},()=>[]);
    for(const vid of cutVertIds){
      const p=verts[vid];
      for(let i=0;i<n;i++){
        const a=poly[i],b=poly[(i+1)%n];
        if(G.pointSegmentDistanceSquared(p[0],p[1],a[0],a[1],b[0],b[1])<=V_EPS2){
          onBoundary.add(vid);
          const dx=b[0]-a[0],dy=b[1]-a[1],l2=dx*dx+dy*dy;
          if(l2>1e-18){
            const t=((p[0]-a[0])*dx+(p[1]-a[1])*dy)/l2;
            if(t>1e-9&&t<1-1e-9)edgeSplits[i].push({t,id:vid});
          }
        }
      }
    }
    // Prune any dangling interior cut-only spur vertices (degree < 2).
    let activeCut=cutPairs.slice();
    for(;;){
      const deg=new Map();
      for(const [u,v] of activeCut){deg.set(u,(deg.get(u)||0)+1);deg.set(v,(deg.get(v)||0)+1);}
      const next=activeCut.filter(([u,v])=>(onBoundary.has(u)||(deg.get(u)||0)>=2)&&(onBoundary.has(v)||(deg.get(v)||0)>=2));
      if(next.length===activeCut.length)break;
      activeCut=next;
    }
    if(!activeCut.length)return {pieces:[],status:"missed"};
    // Build directed half-edges: boundary edges (CCW only) + interior cut edges (both directions).
    const halfEdges=[],seenDir=new Set();
    const outByVert=Array.from({length:verts.length},()=>[]);
    const addHalfEdge=(from,to)=>{
      if(from===to)return;
      const key=from*1048576+to;
      if(seenDir.has(key))return;
      seenDir.add(key);
      const a=verts[from],b=verts[to];
      const idx=halfEdges.length;
      halfEdges.push({from,to,angle:Math.atan2(b[1]-a[1],b[0]-a[0]),used:false});
      outByVert[from].push(idx);
    };
    for(let i=0;i<n;i++){
      const splits=edgeSplits[i].sort((a,b)=>a.t-b.t);
      let prev=polyIds[i];
      for(const s of splits){if(s.id!==prev){addHalfEdge(prev,s.id);prev=s.id;}}
      const endId=polyIds[(i+1)%n];
      if(endId!==prev)addHalfEdge(prev,endId);
    }
    for(const [u,v] of activeCut){
      addHalfEdge(u,v);
      addHalfEdge(v,u);
    }
    const maxSteps=halfEdges.length+2;
    const pieces=[];
    for(let start=0;start<halfEdges.length;start++){
      if(halfEdges[start].used)continue;
      const ring=[];
      let cur=start,steps=0,closed=false;
      while(steps++<maxSteps){
        const he=halfEdges[cur];
        if(he.used)break;
        he.used=true;
        ring.push(verts[he.from]);
        const v=he.to;
        const a=verts[he.from],b=verts[v];
        const revAngle=Math.atan2(a[1]-b[1],a[0]-b[0]);
        let bestIdx=-1,bestDiff=Infinity;
        for(const ei of outByVert[v]){
          let diff=revAngle-halfEdges[ei].angle;
          while(diff<=1e-12)diff+=TAU;
          while(diff>TAU+1e-12)diff-=TAU;
          if(diff<bestDiff){bestDiff=diff;bestIdx=ei;}
        }
        if(bestIdx<0)break;
        if(bestIdx===start){closed=true;break;}
        cur=bestIdx;
      }
      if(closed&&ring.length>=3&&ringArea2(ring)>1e-6){
        const isl=cleanIsland({outline:ring,holes:[]});
        if(isl)pieces.push(isl);
      }
    }
    if(pieces.length<2)return {pieces:[],status:"missed"};
    return {pieces,status:"sliced"};
  }
  function sliceRing(polyRing,cutLine,gap=0){
    const poly=orientPositive(polyRing);
    if(poly.length<3||Math.abs(ringArea2(poly))<1e-9)return {pieces:[],status:"invalid"};
    const line=cleanPolylinePts(cutLine);
    if(line.length<2||polylineSelfIntersects(line))return {pieces:[],status:"invalid"};
    const rawG=finite(+gap)&&+gap>0?+gap:0;
    const g=rawG>2e-6?rawG:0;
    if(g>0){
      const r=g/2,tol=Math.min(0.01,r*0.05);
      if(!lineNearPoly(poly,line,r))return {pieces:[],status:"missed"};
      const work=line.map(p=>[p[0],p[1]]),m=work.length-1,maxExt=Math.max(g*0.5,1e-3);
      if(pointInPoly(work[0][0],work[0][1],poly)===0){
        const dx=work[0][0]-work[1][0],dy=work[0][1]-work[1][1],l=Math.hypot(dx,dy);
        if(l>1e-12){
          const dir=[dx/l,dy/l],ext=clampedBoundaryExt(poly,work[0],dir,maxExt,r);
          if(ext>0)work[0]=[work[0][0]+dir[0]*ext,work[0][1]+dir[1]*ext];
        }
      }
      if(pointInPoly(work[m][0],work[m][1],poly)===0){
        const dx=work[m][0]-work[m-1][0],dy=work[m][1]-work[m-1][1],l=Math.hypot(dx,dy);
        if(l>1e-12){
          const dir=[dx/l,dy/l],ext=clampedBoundaryExt(poly,work[m],dir,maxExt,r);
          if(ext>0)work[m]=[work[m][0]+dir[0]*ext,work[m][1]+dir[1]*ext];
        }
      }
      const bandShapes=[];
      for(let k=0;k<m;k++){
        const a=work[k],b=work[k+1];
        if(Math.hypot(b[0]-a[0],b[1]-a[1])<1e-12)continue;
        const flat=rounded([a,b],r,tol,"outer");
        if(flat&&flat.length>=6){
          const ring=[];
          for(let j=0;j<flat.length;j+=2)ring.push([flat[j],flat[j+1]]);
          bandShapes.push(orientPositive(ring));
        }
      }
      if(!bandShapes.length)return {pieces:[],status:"missed"};
      const res=difference([poly],bandShapes);
      const pieces=res.map(cleanIsland).filter(Boolean);
      if(!pieces.length)return {pieces:[],status:"empty"};
      const origArea=Math.abs(ringArea2(poly))/2,newArea=pieces.reduce((s,p)=>s+islandArea(p),0);
      if(pieces.length===1&&pieces[0].holes.length===0&&Math.abs(newArea-origArea)<1e-6)return {pieces:[],status:"missed"};
      return {pieces,status:"sliced"};
    }
    // Zero-gap slice: split strictly along the drawn polyline segments via exact planar face traversal.
    if(!lineEntersPoly(poly,line))return {pieces:[],status:"missed"};
    if(pointInPoly(line[0][0],line[0][1],poly)===1||pointInPoly(line[line.length-1][0],line[line.length-1][1],poly)===1)return {pieces:[],status:"missed"};
    return sliceRingExact(poly,line);
  }
  function slicePolygonPoints(polyRing,cutLine,gap=0){
    return sliceRing(polyRing,cutLine,gap).pieces;
  }
  function usedPolygonNames(doc){
    const set=new Set();
    for(const i of doc?.items||[])if(i.kind==="polygon"&&i.name)set.add(i.name);
    return set;
  }
  function nextPieceName(baseName,usedNames){
    if(!baseName)return "";
    let n=2;
    while(usedNames.has(baseName+"_"+n))n++;
    const name=baseName+"_"+n;
    usedNames.add(name);
    return name;
  }
  function clonePolygonPiece(source,outline,usedNames){
    const copy={...source};
    copy.id=newPolyId();
    copy.points=orientPositive(outline).map(roundPt);
    copy.closed=true;
    delete copy.outline;
    delete copy.regionShape;
    delete copy.copperBasis;
    delete copy.sourceRecord;
    delete copy.sourcePour;
    delete copy.kicadUuid;
    delete copy.altiumSourceId;
    delete copy.kicadSourceId;
    delete copy.sourcePourOver;
    if(source.connectOverrides)copy.connectOverrides={...source.connectOverrides};
    if(source.powerPlane){
      copy.powerPlane={...source.powerPlane};
      if(source.powerPlane.pad)copy.powerPlane.pad={...source.powerPlane.pad};
      if(source.powerPlane.via)copy.powerPlane.via={...source.powerPlane.via};
    }
    const nm=nextPieceName(source.name,usedNames);
    if(nm)copy.name=nm;else delete copy.name;
    copy.pourIndex=pourIndexOf(source);
    return validate(copy);
  }
  function makeHoleCutout(layer,holeRing){
    const pts=orientPositive(holeRing).map(roundPt);
    if(pts.length<3||Math.abs(ringArea2(pts))<1e-6)return null;
    return validate({id:newPolyId(),kind:"polygon",cutout:true,layer,points:pts,closed:true,width:0});
  }
  function otherPourRings(doc,layer,excludeIds){
    const skip=excludeIds instanceof Set?excludeIds:new Set(excludeIds||[]);
    const rings=(doc.items||[]).filter(i=>i.kind==="polygon"&&!i.cutout&&i.layer===layer&&!skip.has(i.id))
      .map(p=>orientPositive(outlineOf(p))).filter(r=>r.length>=3);
    return {rings,boxes:rings.map(ringBox)};
  }
  function holeOverlapsRings(hole,other){
    if(!other.rings.length)return false;
    const hb=ringBox(hole),posH=orientPositive(hole);
    const hits=other.rings.filter((_,idx)=>boxesOverlap(hb,other.boxes[idx]));
    if(!hits.length)return false;
    const ov=intersection([posH],hits).map(cleanIsland).filter(Boolean);
    return ov.reduce((s,isl)=>s+islandArea(isl),0)>=1e-6;
  }
  function repourTouched(doc,defs,ids,opts){
    const existing=new Set(opts?.repour===false?[]:polygons(doc).map(p=>p.id));
    return repourWithin(doc,defs,[...new Set(ids)].filter(id=>existing.has(id)),{project:opts?.project,rules:opts?.rules,reuse:false});
  }
  function slicePolygons(doc,defs,line,opts={}){
    const empty=(reason,message,extra={})=>({ok:false,sliced:[],created:[],cutouts:[],resultIds:[],skippedLocked:[],lockedIds:[],repoured:[],reason,message,...extra});
    if(doc?.kind!=="pcb")return empty("not-pcb","Open a board layout first.");
    const pts=cleanPolylinePts(line);
    if(pts.length<2)return empty("line-too-short","Draw a slice line with at least two points.");
    if(polylineSelfIntersects(pts))return empty("self-intersecting","The slice line crosses itself.");
    const gap=finite(+opts.gap)&&+opts.gap>0?+opts.gap:0;
    const byId=new Map((doc.items||[]).map(i=>[i.id,i]));
    let candidates=[];
    const explicitIds=opts.ids?Array.from(opts.ids):[];
    if(explicitIds.length){
      const seen=new Set();
      for(const id of explicitIds){
        if(seen.has(id))continue;seen.add(id);
        const it=byId.get(id);
        if(it&&it.kind==="polygon"&&!it.cutout)candidates.push(it);
      }
      if(!candidates.length)return empty("no-target","Select a polygon pour to slice.");
    }else{
      const allowLayers=opts.layers?new Set(opts.layers):null;
      const hidden=opts.hiddenLayers?new Set(opts.hiddenLayers):null;
      candidates=(doc.items||[]).filter(i=>i.kind==="polygon"&&!i.cutout&&(!allowLayers||allowLayers.has(i.layer))&&(!hidden||!hidden.has(i.layer)));
      if(!candidates.length)return empty("no-target","No visible polygon pours to slice.");
    }
    const plans=[],skippedLocked=[],emptied=[];
    const layerPours=new Map();
    for(const poly of candidates){
      const res=sliceRing(outlineOf(poly),pts,gap);
      if(res.status==="missed"||res.status==="invalid")continue;
      if(poly.locked){skippedLocked.push(poly.id);continue;}
      if(res.status==="empty"){emptied.push(poly.id);continue;}
      const pieces=[],holeCutouts=[];
      for(const p of res.pieces){
        if(!p.holes?.length){pieces.push(p);continue;}
        let allOnLayer=layerPours.get(poly.layer);
        if(!allOnLayer){
          allOnLayer=(doc.items||[]).filter(i=>i.kind==="polygon"&&!i.cutout&&i.layer===poly.layer)
            .map(q=>{const ring=orientPositive(outlineOf(q));return ring.length>=3?{id:q.id,ring,box:ringBox(ring)}:null;}).filter(Boolean);
          layerPours.set(poly.layer,allOnLayer);
        }
        const other={rings:[],boxes:[]};
        for(const q of allOnLayer)if(q.id!==poly.id){other.rings.push(q.ring);other.boxes.push(q.box);}
        const overlapHoles=[];
        for(const h of p.holes){
          if(holeOverlapsRings(h,other))overlapHoles.push(h);
          else holeCutouts.push(h);
        }
        if(!overlapHoles.length){
          pieces.push({outline:p.outline,holes:[]});
        }else{
          const split=splitHoledIsland({outline:p.outline,holes:overlapHoles});
          if(split.some(s=>s.holes?.length))return empty("split-failed","Could not split the holed polygon outline without overlapping another pour on this layer.");
          pieces.push(...split);
        }
      }
      pieces.sort((a,b)=>islandArea(b)-islandArea(a));
      plans.push({poly,pieces,holeCutouts});
    }
    if(!plans.length){
      if(skippedLocked.length){
        const msg=skippedLocked.length===1?"That polygon pour is locked — unlock it in Inspector first.":skippedLocked.length+" crossed polygon pours are locked — unlock them in Inspector first.";
        return empty("locked",msg,{skippedLocked,lockedIds:skippedLocked.slice()});
      }
      if(emptied.length)return empty("empty","The slice gap is wider than the polygon.");
      return empty("missed","The slice line did not cross any unlocked polygon pour.");
    }
    if(opts.dryRun){
      return {ok:true,sliced:plans.map(p=>p.poly.id),created:[],cutouts:[],resultIds:plans.map(p=>p.poly.id),skippedLocked,lockedIds:skippedLocked.slice(),repoured:[],message:""};
    }
    const unshelvedBefore=plans.filter(p=>!p.poly.shelved).map(p=>p.poly.id);
    const preAffected=unshelvedBefore.length?affected(doc,unshelvedBefore,defs,opts):[];
    const usedNames=usedPolygonNames(doc);
    const sliced=[],created=[],cutouts=[],unshelvedTouched=[];
    for(const {poly,pieces,holeCutouts} of plans){
      const primary=pieces[0];
      poly.points=orientPositive(primary.outline).map(roundPt);
      poly.closed=true;
      delete poly.outline;
      delete poly.regionShape;
      delete poly.copperBasis;
      validate(poly);
      sliced.push(poly.id);
      const clones=[];
      for(let k=1;k<pieces.length;k++){
        const c=clonePolygonPiece(poly,pieces[k].outline,usedNames);
        clones.push(c);
        created.push(c.id);
      }
      if(clones.length){
        const idx=doc.items.indexOf(poly);
        doc.items.splice(idx+1,0,...clones);
      }
      for(const h of holeCutouts){
        const cut=makeHoleCutout(poly.layer,h);
        if(cut){doc.items.push(cut);cutouts.push(cut.id);}
      }
      if(!poly.shelved)unshelvedTouched.push(poly.id,...clones.map(c=>c.id));
    }
    const postIds=[...unshelvedTouched,...cutouts];
    const postAffected=postIds.length?affected(doc,postIds,defs,opts):[];
    const refill=repourTouched(doc,defs,[...preAffected,...postAffected],opts);
    const totalPieces=sliced.length+created.length;
    const msg="Sliced "+sliced.length+" polygon pour"+(sliced.length===1?"":"s")+" into "+totalPieces+" piece"+(totalPieces===1?"":"s")+
      (cutouts.length?" · "+cutouts.length+" cutout"+(cutouts.length===1?"":"s"):"")+
      (skippedLocked.length?" · skipped "+skippedLocked.length+" locked":"")+
      refill.said+".";
    return {ok:true,sliced,created,cutouts,resultIds:[...sliced,...created],skippedLocked,lockedIds:skippedLocked.slice(),...refill,message:msg};
  }
  function combinePolygons(doc,defs,ids,opts={}){
    const empty=(reason,message,extra={})=>({ok:false,primaryId:null,removedIds:[],created:[],cutouts:[],resultIds:[],lockedIds:[],repoured:[],reason,message,...extra});
    if(doc?.kind!=="pcb")return empty("not-pcb","Open a board layout first.");
    const byId=new Map((doc.items||[]).map(i=>[i.id,i]));
    const pours=[],seen=new Set();
    for(const id of ids||[]){
      if(seen.has(id))continue;seen.add(id);
      const it=byId.get(id);
      if(it&&it.kind==="polygon"&&!it.cutout)pours.push(it);
    }
    if(pours.length<2)return empty("need-two","Select at least two polygon pours to combine.");
    const lockedIds=pours.filter(p=>p.locked).map(p=>p.id);
    if(lockedIds.length){
      const msg=lockedIds.length===1?"A selected polygon pour is locked — unlock it in Inspector first.":lockedIds.length+" selected polygon pours are locked — unlock them in Inspector first.";
      return empty("locked",msg,{lockedIds});
    }
    const primary=(opts.primaryId&&pours.find(p=>p.id===opts.primaryId))||pours[0];
    const layer=primary.layer,net=typeof primary.net==="string"?primary.net:"";
    if(pours.some(p=>p.layer!==layer))return empty("layer-mismatch","Polygons to combine must be on the same copper layer.");
    if(pours.some(p=>(typeof p.net==="string"?p.net:"")!==net))return empty("net-mismatch","Polygons to combine must belong to the same net.");
    const rings=pours.map(p=>orientPositive(outlineOf(p)));
    if(rings.some(r=>r.length<3||Math.abs(ringArea2(r))<1e-9))return empty("invalid","One of the selected polygons has an invalid outline.");
    const islands=union(rings).map(cleanIsland).filter(Boolean);
    if(!islands.length)return empty("empty","Selected polygons produced no valid outline.");
    if(islands.length>1)return empty("disjoint","Selected polygons do not overlap or touch.");
    const merged=islands[0];
    const removedIds=pours.filter(p=>p.id!==primary.id).map(p=>p.id);
    const removedSet=new Set(removedIds);
    // Only emit a layer-wide hole cutout if no other non-removed copper pour on `layer`
    // overlaps that hole; otherwise split the holed outline into simple hole-free pieces.
    let pieces=[merged];
    const holeCutouts=[];
    if(merged.holes?.length){
      const other=otherPourRings(doc,layer,[primary.id,...removedIds]);
      const overlapHoles=[];
      for(const h of merged.holes){
        if(holeOverlapsRings(h,other))overlapHoles.push(h);
        else holeCutouts.push(h);
      }
      if(overlapHoles.length){
        const split=splitHoledIsland({outline:merged.outline,holes:overlapHoles});
        if(split.some(s=>s.holes?.length))return empty("split-failed","Could not split the holed polygon outline without overlapping another pour on this layer.");
        pieces=split.sort((a,b)=>islandArea(b)-islandArea(a));
      }else{
        pieces=[{outline:merged.outline,holes:[]}];
      }
    }
    if(opts.dryRun){
      return {ok:true,primaryId:primary.id,removedIds,created:[],cutouts:[],resultIds:[primary.id],lockedIds:[],repoured:[],message:""};
    }
    const preAffected=affected(doc,pours.map(p=>p.id),defs,opts);
    doc.items=doc.items.filter(i=>!removedSet.has(i.id)&&!(i.sourcePour!=null&&removedSet.has(i.sourcePour)));
    if(removedIds.length)WaffleCopper.drop(doc,removedIds);
    const usedNames=usedPolygonNames(doc);
    primary.points=orientPositive(pieces[0].outline).map(roundPt);
    primary.closed=true;
    delete primary.outline;
    delete primary.regionShape;
    delete primary.copperBasis;
    validate(primary);
    const clones=[],created=[];
    for(let k=1;k<pieces.length;k++){
      const c=clonePolygonPiece(primary,pieces[k].outline,usedNames);
      clones.push(c);
      created.push(c.id);
    }
    if(clones.length){
      const idx=doc.items.indexOf(primary);
      doc.items.splice(idx+1,0,...clones);
    }
    const cutouts=[];
    for(const h of holeCutouts){
      const cut=makeHoleCutout(layer,h);
      if(cut){doc.items.push(cut);cutouts.push(cut.id);}
    }
    const postIds=primary.shelved?cutouts:[primary.id,...created,...cutouts];
    const postAffected=postIds.length?affected(doc,postIds,defs,opts):[];
    const refill=repourTouched(doc,defs,[...preAffected,...postAffected].filter(id=>!removedSet.has(id)),opts);
    const msg="Combined "+pours.length+" polygon pours"+
      (created.length?" into "+(1+created.length)+" pieces":"")+
      (cutouts.length?" · "+cutouts.length+" cutout"+(cutouts.length===1?"":"s"):"")+
      refill.said+".";
    return {ok:true,primaryId:primary.id,removedIds,created,cutouts,resultIds:[primary.id,...created],lockedIds:[],...refill,message:msg};
  }
  // The area the outline of a pour shares with those of others.
  const sharedArea=(p,others)=>intersection([orientPositive(outlineOf(p))],others.map(q=>orientPositive(outlineOf(q)))).map(cleanIsland).filter(Boolean).reduce((s,isl)=>s+islandArea(isl),0);
  function subtractPolygons(doc,defs,targetId,cutterIds,opts={}){
    const empty=(reason,message,extra={})=>({ok:false,targetId:null,created:[],cutouts:[],resultIds:[],lockedIds:[],repoured:[],reason,message,...extra});
    if(doc?.kind!=="pcb")return empty("not-pcb","Open a board layout first.");
    const byId=new Map((doc.items||[]).map(i=>[i.id,i]));
    const target=byId.get(targetId);
    if(!target||target.kind!=="polygon"||target.cutout)return empty("no-target","Select a target polygon pour.");
    if(target.locked)return empty("locked","Target polygon pour is locked — unlock it in Inspector first.",{lockedIds:[target.id]});
    const cutters=[],seen=new Set([target.id]);
    for(const id of cutterIds||[]){
      if(seen.has(id))continue;seen.add(id);
      const it=byId.get(id);
      if(it&&it.kind==="polygon"&&!it.cutout)cutters.push(it);
    }
    if(!cutters.length)return empty("no-cutter","Select or click a cutter polygon pour on the same layer.");
    if(cutters.some(c=>c.layer!==target.layer))return empty("layer-mismatch","Polygons to subtract must be on the same copper layer.");
    const targetRing=orientPositive(outlineOf(target));
    const cutterRings=cutters.map(c=>orientPositive(outlineOf(c)));
    if(targetRing.length<3||Math.abs(ringArea2(targetRing))<1e-9||cutterRings.some(r=>r.length<3||Math.abs(ringArea2(r))<1e-9)){
      return empty("invalid","One of the polygons has an invalid outline.");
    }
    if(sharedArea(target,cutters)<1e-6)return empty("no-overlap","The cutter polygon does not overlap the target polygon.");
    const rawPieces=difference([targetRing],cutterRings).map(cleanIsland).filter(Boolean);
    // Split any holed island into simple hole-free pieces rather than emitting a layer-wide
    // cutout polygon over the interior cutter pour (which would erase the cutter's own copper).
    const pieces=rawPieces.flatMap(p=>p.holes?.length?splitHoledIsland(p):[p]).sort((a,b)=>islandArea(b)-islandArea(a));
    if(!pieces.length)return empty("empty","Subtracting the cutter would remove the entire target polygon.");
    if(pieces.some(p=>p.holes?.length))return empty("split-failed","Could not split the holed polygon outline after subtraction.");
    if(opts.dryRun){
      return {ok:true,targetId:target.id,created:[],cutouts:[],resultIds:[target.id],lockedIds:[],repoured:[],message:""};
    }
    const preAffected=target.shelved?[]:affected(doc,[target.id],defs,opts);
    const usedNames=usedPolygonNames(doc);
    target.points=orientPositive(pieces[0].outline).map(roundPt);
    target.closed=true;
    delete target.outline;
    delete target.regionShape;
    delete target.copperBasis;
    validate(target);
    const clones=[],created=[];
    for(let k=1;k<pieces.length;k++){
      const c=clonePolygonPiece(target,pieces[k].outline,usedNames);
      clones.push(c);
      created.push(c.id);
    }
    if(clones.length){
      const idx=doc.items.indexOf(target);
      doc.items.splice(idx+1,0,...clones);
    }
    const cutouts=[];
    const postIds=target.shelved?cutouts:[target.id,...created,...cutouts];
    const postAffected=postIds.length?affected(doc,postIds,defs,opts):[];
    const refill=repourTouched(doc,defs,[...preAffected,...postAffected],opts);
    const msg="Subtracted "+cutters.length+" polygon"+(cutters.length===1?"":"s")+
      (created.length?" into "+(1+created.length)+" pieces":"")+
      (cutouts.length?" · "+cutouts.length+" cutout"+(cutouts.length===1?"":"s"):"")+
      refill.said+".";
    return {ok:true,targetId:target.id,created,cutouts,resultIds:[target.id,...created],lockedIds:[],...refill,message:msg};
  }

  // ----------------------------------------------- repour, order, staleness
  // The pours that have copper, in the order they are filled.
  const polygons=doc=>pourOrder(doc).filter(p=>!p.shelved);
  // The pour filled first takes the copper where two overlap. Throws when the order `after` swaps a locked pour with one
  // it overlaps on its layer, as that would change the locked copper. before, after: pourOrder lists.
  function checkOrder(before,after){
    const was=new Map(before.map((p,k)=>[p.id,k]));
    after.forEach((p,k)=>{if(was.has(p.id)&&globalThis.Waffle.locks.is(p))after.forEach((q,n)=>{
      if(!was.has(q.id)||q.layer!==p.layer||(n<k)===(was.get(q.id)<was.get(p.id))||sharedArea(p,[q])<1e-6)return;
      throw Object.assign(Error("The new pour order would change the copper of a locked pour where "+(q.name||"another pour")+" overlaps it. "+globalThis.Waffle.locks.message([p])),{quiet:true});
    });});
  }
  const HASH_DIGITS=new Uint8Array(12);
  function hasher(){
    let h1=2166136261,h2=5381;
    const F=16777619;
    function text(s){
      let a=h1,b=h2;
      for(let i=0,n=s.length;i<n;i++){const c=s.charCodeAt(i);a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
      h1=a;h2=b;
    }
    function hashNumber(x,a,b){
      if((x|0)===x&&x>=0){
        if(x<10){const c=48+x;a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
        else{
          let q=x,len=0;
          while(q>0){const next=(q/10)|0;HASH_DIGITS[len++]=48+(q-next*10);q=next;}
          while(len>0){const c=HASH_DIGITS[--len];a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
        }
      }else{
        const s=String(x);
        for(let i=0,n=s.length;i<n;i++){const c=s.charCodeAt(i);a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
      }
      h1=Math.imul(a^44,F);h2=Math.imul(b,33)^44;
    }
    function value(v){
      if(typeof v==="number"){hashNumber(v,h1,h2);return;}
      if(typeof v==="string"){text("s"+v.length+":");text(v);return;}
      if(Array.isArray(v)){
        let a=Math.imul(h1^91,F),b=Math.imul(h2,33)^91;
        for(let i=0,n=v.length;i<n;i++){
          const x=v[i];
          if(typeof x==="number"){
            if((x|0)===x&&x>=0){
              if(x<10){const c=48+x;a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
              else{
                let q=x,len=0;
                while(q>0){const next=(q/10)|0;HASH_DIGITS[len++]=48+(q-next*10);q=next;}
                while(len>0){const c=HASH_DIGITS[--len];a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
              }
            }else{
              const s=String(x);
              for(let j=0,m=s.length;j<m;j++){const c=s.charCodeAt(j);a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
            }
            a=Math.imul(a^44,F);b=Math.imul(b,33)^44;
          }else{h1=a;h2=b;value(x);a=h1;b=h2;}
        }
        h1=Math.imul(a^93,F);h2=Math.imul(b,33)^93;
        return;
      }
      if(v!==null&&typeof v==="object"){text("{");for(const k of Object.keys(v).sort()){value(k);value(v[k]);}text("}");return;}
      text(String(v)+",");
    }
    // Hashes a Copper's runs' true arcs in the exact [ring+k, i0, i1, cx, cy, ...] order of arcsOf(c),
    // without materialising the array or evicting arcLists.
    function runArcs(runs){
      let a=Math.imul(h1^91,F),b=Math.imul(h2,33)^91,k=0;
      for(let r=0;r<runs.length;r++){
        const run=runs[r],arcs=run.arcs;
        if(arcs){
          for(let i=0,n=arcs.length;i<n;i++){
            const x=i%5===0?arcs[i]+k:arcs[i];
            if((x|0)===x&&x>=0){
              if(x<10){const c=48+x;a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
              else{
                let q=x,len=0;
                while(q>0){const next=(q/10)|0;HASH_DIGITS[len++]=48+(q-next*10);q=next;}
                while(len>0){const c=HASH_DIGITS[--len];a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
              }
            }else{
              const s=String(x);
              for(let j=0,m=s.length;j<m;j++){const c=s.charCodeAt(j);a=Math.imul(a^c,F);b=Math.imul(b,33)^c;}
            }
            a=Math.imul(a^44,F);b=Math.imul(b,33)^44;
          }
        }
        k+=run.n;
      }
      h1=Math.imul(a^93,F);h2=Math.imul(b,33)^93;
    }
    return {text,value,runArcs,hex:()=>(h1>>>0).toString(16).padStart(8,"0")+(h2>>>0).toString(16).padStart(8,"0")};
  }
  // Signature hashing, version 2: numbers enter as their IEEE-754 bits (no
  // string conversion), each object is hashed once per call and polygons mix
  // in the two-word hashes of the objects near them.
  const F64=new Float64Array(1),U32=new Uint32Array(F64.buffer);
  // Mixes the word x into the two running words of H (Int32Array). Every bit of x also reaches lower bits of both
  // words, so a change in high bits alone (a coordinate from 1 to 2 mm) stays in them. Another x always gives other words.
  function foldWord(H,x){
    const a=Math.imul(H[0]^x,0x9e3779b1),b=Math.imul(H[1]+x|0,0x85ebca6b);
    H[0]=a^a>>>15;H[1]=b<<13|b>>>19;
  }
  // The step until version 6 of the pours' signatures. It carries bits only upward: the signs of two numbers that change
  // together cancel out in both words, so a ring mirrored about an axis kept its hash. It reads only what such a build signed.
  function foldWord5(H,x){H[0]=Math.imul(H[0]^x,16777619);H[1]=Math.imul(H[1],33)^x;}
  const HASH_SEED0=2166136261|0,HASH_SEED1=5381;
  function fastHasher(projectPrecision=false,seed,old=false){
    const H=old?new Int32Array(2):null;
    let h0=(seed?seed[0]:HASH_SEED0)|0,h1=(seed?seed[1]:HASH_SEED1)|0;
    const projectNum=projectPrecision&&globalThis.Waffle?.projectNumber||null;
    const reset=s=>{h0=(s?s[0]:HASH_SEED0)|0;h1=(s?s[1]:HASH_SEED1)|0;};
    const mix=old
      ? x=>{H[0]=h0;H[1]=h1;foldWord5(H,x);h0=H[0];h1=H[1];}
      : x=>{const a=Math.imul(h0^x,0x9e3779b1),b=Math.imul(h1+x|0,0x85ebca6b);h0=a^a>>>15;h1=b<<13|b>>>19;};
    function field(codes){
      if(old){for(let i=0,n=codes.length;i<n;i++)mix(codes[i]);return;}
      let a=h0,b=h1;
      for(let i=0,n=codes.length;i<n;i++){
        const c=codes[i];
        a=Math.imul(a^c,0x9e3779b1);a^=a>>>15;
        b=Math.imul(b+c|0,0x85ebca6b);b=b<<13|b>>>19;
      }
      h0=a;h1=b;
    }
    function value(v){
      const t=typeof v;
      if(t==="number"){
        F64[0]=projectNum?((v|0)===v||((v<0?-v:v)<1e6&&Math.round(v*1e6)/1e6===v)?(v||0):(projectNum(v)||0)):v;
        if(old){mix(U32[0]);mix(U32[1]);}
        else{
          let x=U32[0],a=Math.imul(h0^x,0x9e3779b1),b=Math.imul(h1+x|0,0x85ebca6b);a^=a>>>15;b=b<<13|b>>>19;
          x=U32[1];a=Math.imul(a^x,0x9e3779b1);b=Math.imul(b+x|0,0x85ebca6b);h0=a^a>>>15;h1=b<<13|b>>>19;
        }
      }
      else if(t==="string"){
        const len=v.length,tag=0x73000000|len;
        if(old){mix(tag);for(let i=0;i<len;i++)mix(v.charCodeAt(i));}
        else{
          let a=Math.imul(h0^tag,0x9e3779b1),b=Math.imul(h1+tag|0,0x85ebca6b);a^=a>>>15;b=b<<13|b>>>19;
          for(let i=0;i<len;i++){const c=v.charCodeAt(i);a=Math.imul(a^c,0x9e3779b1);a^=a>>>15;b=Math.imul(b+c|0,0x85ebca6b);b=b<<13|b>>>19;}
          h0=a;h1=b;
        }
      }
      else if(Array.isArray(v)){
        if(old){mix(0x5b5b5b5b);for(let i=0,n=v.length;i<n;i++)value(v[i]);mix(0x5d5d5d5d);}
        else{
          let a=Math.imul(h0^0x5b5b5b5b,0x9e3779b1),b=Math.imul(h1+0x5b5b5b5b|0,0x85ebca6b);a^=a>>>15;b=b<<13|b>>>19;
          for(let i=0,n=v.length;i<n;i++){
            const el=v[i];
            if(Array.isArray(el)&&el.length===2&&typeof el[0]==="number"&&typeof el[1]==="number"){
              a=Math.imul(a^0x5b5b5b5b,0x9e3779b1);a^=a>>>15;b=Math.imul(b+0x5b5b5b5b|0,0x85ebca6b);b=b<<13|b>>>19;
              let q=el[0];
              F64[0]=projectNum?((q|0)===q||((q<0?-q:q)<1e6&&Math.round(q*1e6)/1e6===q)?(q||0):(projectNum(q)||0)):q;
              let x=U32[0];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
              x=U32[1];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
              q=el[1];
              F64[0]=projectNum?((q|0)===q||((q<0?-q:q)<1e6&&Math.round(q*1e6)/1e6===q)?(q||0):(projectNum(q)||0)):q;
              x=U32[0];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
              x=U32[1];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
              a=Math.imul(a^0x5d5d5d5d,0x9e3779b1);a^=a>>>15;b=Math.imul(b+0x5d5d5d5d|0,0x85ebca6b);b=b<<13|b>>>19;
            }else{h0=a;h1=b;value(el);a=h0;b=h1;}
          }
          a=Math.imul(a^0x5d5d5d5d,0x9e3779b1);b=Math.imul(b+0x5d5d5d5d|0,0x85ebca6b);h0=a^a>>>15;h1=b<<13|b>>>19;
        }
      }
      else if(v!==null&&t==="object"){mix(0x7b7b7b7b);const ks=Object.keys(v);if(ks.length>1)ks.sort();for(let i=0;i<ks.length;i++){const k=ks[i];if(k!=="sourceDrillTool"){value(k);value(v[k]);}}mix(0x7d7d7d7d);}
      else mix(v===true?1:v===false?2:v===null?3:4);
    }
    // value() of a list of points given flat.
    function points(flat,n){
      if(old){
        mix(0x5b5b5b5b);
        for(let k=0;k<2*n;k+=2){mix(0x5b5b5b5b);value(flat[k]);value(flat[k+1]);mix(0x5d5d5d5d);}
        mix(0x5d5d5d5d);
        return;
      }
      let a=Math.imul(h0^0x5b5b5b5b,0x9e3779b1),b=Math.imul(h1+0x5b5b5b5b|0,0x85ebca6b);a^=a>>>15;b=b<<13|b>>>19;
      for(let k=0,end=2*n;k<end;k+=2){
        a=Math.imul(a^0x5b5b5b5b,0x9e3779b1);a^=a>>>15;b=Math.imul(b+0x5b5b5b5b|0,0x85ebca6b);b=b<<13|b>>>19;
        let q=flat[k];
        F64[0]=projectNum?((q|0)===q||((q<0?-q:q)<1e6&&Math.round(q*1e6)/1e6===q)?(q||0):(projectNum(q)||0)):q;
        let x=U32[0];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
        x=U32[1];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
        q=flat[k+1];
        F64[0]=projectNum?((q|0)===q||((q<0?-q:q)<1e6&&Math.round(q*1e6)/1e6===q)?(q||0):(projectNum(q)||0)):q;
        x=U32[0];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
        x=U32[1];a=Math.imul(a^x,0x9e3779b1);a^=a>>>15;b=Math.imul(b+x|0,0x85ebca6b);b=b<<13|b>>>19;
        a=Math.imul(a^0x5d5d5d5d,0x9e3779b1);a^=a>>>15;b=Math.imul(b+0x5d5d5d5d|0,0x85ebca6b);b=b<<13|b>>>19;
      }
      a=Math.imul(a^0x5d5d5d5d,0x9e3779b1);b=Math.imul(b+0x5d5d5d5d|0,0x85ebca6b);h0=a^a>>>15;h1=b<<13|b>>>19;
    }
    // The words value(v) mixes, appended to out and not mixed: mixing them later, in order, is
    // value(v) (rowTerms keeps them for the rows a refill does not change). Branch for branch as value.
    function record(v,out){
      if(typeof v==="number"){F64[0]=projectNum?(projectNum(v)||0):v;out.push(U32[0]|0,U32[1]|0);}
      else if(typeof v==="string"){out.push(0x73000000|v.length);for(let i=0;i<v.length;i++)out.push(v.charCodeAt(i));}
      else if(Array.isArray(v)){out.push(0x5b5b5b5b);for(let i=0;i<v.length;i++)record(v[i],out);out.push(0x5d5d5d5d);}
      else if(v!==null&&typeof v==="object"){out.push(0x7b7b7b7b);for(const k of Object.keys(v).sort())if(k!=="sourceDrillTool"){record(k,out);record(v[k],out);}out.push(0x7d7d7d7d);}
      else out.push(v===true?1:v===false?2:v===null?3:4);
    }
    return {reset,mix,field,value,points,record,term:old?wordsTerm5:wordsTerm,w0:()=>h0>>>0,w1:()=>h1>>>0,words:()=>[h0>>>0,h1>>>0],hex:()=>(h0>>>0).toString(16).padStart(8,"0")+(h1>>>0).toString(16).padStart(8,"0")};
  }
  const geometryFields=["kind","id","x","y","angle","points","outline","arc","fillRect","sourcePour","number","ref","slotLength","slotAngle","holeOnly","roundrectRadiusRatio","w","h","width","diameter","drill","shape","layer","fromLayer","toLayer","plated","net","pinNets","closed","fill","size","text","keepout","cutout","planeVoid","keepoutRestrictions","stackMode","padStack","backdrill","tent","ipc4761"];
  const POINTS_FIELD=geometryFields.indexOf("points"),MIRROR_FIELD=geometryFields.length,POLY_FIELD=MIRROR_FIELD+1;
  const geometryFieldWords=[...geometryFields,"mirror","poly"].map(f=>{const a=new Int32Array(f.length+1);a[0]=0x73000000|f.length;for(let j=0;j<f.length;j++)a[j+1]=f.charCodeAt(j);return a;});
  const FIELD_IDX=new Int32Array(geometryFieldWords.length),FIELD_VAL=new Array(geometryFieldWords.length);
  // Reads all defined geometryFields of `i` in exact geometryFields order via static named loads
  // (polymorphic ICs instead of megamorphic i[geometryFields[k]]).
  function collectGeometryFields(i,hasFlatPoints){
    let n=0,v;
    if((v=i.kind)!==undefined){FIELD_IDX[n]=0;FIELD_VAL[n++]=v;}
    if((v=i.id)!==undefined){FIELD_IDX[n]=1;FIELD_VAL[n++]=v;}
    if((v=i.x)!==undefined){FIELD_IDX[n]=2;FIELD_VAL[n++]=v;}
    if((v=i.y)!==undefined){FIELD_IDX[n]=3;FIELD_VAL[n++]=v;}
    if((v=i.angle)!==undefined){FIELD_IDX[n]=4;FIELD_VAL[n++]=v;}
    if(hasFlatPoints){FIELD_IDX[n]=5;FIELD_VAL[n++]=FLAT;}else if((v=i.points)!==undefined){FIELD_IDX[n]=5;FIELD_VAL[n++]=v;}
    if((v=i.outline)!==undefined){FIELD_IDX[n]=6;FIELD_VAL[n++]=v;}
    if((v=i.arc)!==undefined){FIELD_IDX[n]=7;FIELD_VAL[n++]=v;}
    if((v=i.fillRect)!==undefined){FIELD_IDX[n]=8;FIELD_VAL[n++]=v;}
    if((v=i.sourcePour)!==undefined){FIELD_IDX[n]=9;FIELD_VAL[n++]=v;}
    if((v=i.number)!==undefined){FIELD_IDX[n]=10;FIELD_VAL[n++]=v;}
    if((v=i.ref)!==undefined){FIELD_IDX[n]=11;FIELD_VAL[n++]=v;}
    if((v=i.slotLength)!==undefined){FIELD_IDX[n]=12;FIELD_VAL[n++]=v;}
    if((v=i.slotAngle)!==undefined){FIELD_IDX[n]=13;FIELD_VAL[n++]=v;}
    if((v=i.holeOnly)!==undefined){FIELD_IDX[n]=14;FIELD_VAL[n++]=v;}
    if((v=i.roundrectRadiusRatio)!==undefined){FIELD_IDX[n]=15;FIELD_VAL[n++]=v;}
    if((v=i.w)!==undefined){FIELD_IDX[n]=16;FIELD_VAL[n++]=v;}
    if((v=i.h)!==undefined){FIELD_IDX[n]=17;FIELD_VAL[n++]=v;}
    if((v=i.width)!==undefined){FIELD_IDX[n]=18;FIELD_VAL[n++]=v;}
    if((v=i.diameter)!==undefined){FIELD_IDX[n]=19;FIELD_VAL[n++]=v;}
    if((v=i.drill)!==undefined){FIELD_IDX[n]=20;FIELD_VAL[n++]=v;}
    if((v=i.shape)!==undefined){FIELD_IDX[n]=21;FIELD_VAL[n++]=v;}
    if((v=i.layer)!==undefined){FIELD_IDX[n]=22;FIELD_VAL[n++]=v;}
    if((v=i.fromLayer)!==undefined){FIELD_IDX[n]=23;FIELD_VAL[n++]=v;}
    if((v=i.toLayer)!==undefined){FIELD_IDX[n]=24;FIELD_VAL[n++]=v;}
    if((v=i.plated)!==undefined){FIELD_IDX[n]=25;FIELD_VAL[n++]=v;}
    if((v=i.net)!==undefined){FIELD_IDX[n]=26;FIELD_VAL[n++]=v;}
    if((v=i.pinNets)!==undefined){FIELD_IDX[n]=27;FIELD_VAL[n++]=v;}
    if((v=i.closed)!==undefined){FIELD_IDX[n]=28;FIELD_VAL[n++]=v;}
    if((v=i.fill)!==undefined){FIELD_IDX[n]=29;FIELD_VAL[n++]=v;}
    if((v=i.size)!==undefined){FIELD_IDX[n]=30;FIELD_VAL[n++]=v;}
    if((v=i.text)!==undefined){FIELD_IDX[n]=31;FIELD_VAL[n++]=v;}
    if((v=i.keepout)!==undefined){FIELD_IDX[n]=32;FIELD_VAL[n++]=v;}
    if((v=i.cutout)!==undefined){FIELD_IDX[n]=33;FIELD_VAL[n++]=v;}
    if((v=i.planeVoid)!==undefined){FIELD_IDX[n]=34;FIELD_VAL[n++]=v;}
    if((v=i.keepoutRestrictions)!==undefined){FIELD_IDX[n]=35;FIELD_VAL[n++]=v;}
    if((v=i.stackMode)!==undefined){FIELD_IDX[n]=36;FIELD_VAL[n++]=v;}
    if((v=i.padStack)!==undefined){FIELD_IDX[n]=37;FIELD_VAL[n++]=v;}
    if((v=i.backdrill)!==undefined){FIELD_IDX[n]=38;FIELD_VAL[n++]=v;}
    if((v=i.tent)!==undefined){FIELD_IDX[n]=39;FIELD_VAL[n++]=v;}
    if((v=i.ipc4761)!==undefined){FIELD_IDX[n]=40;FIELD_VAL[n++]=v;}
    if(i.mirror){FIELD_IDX[n]=MIRROR_FIELD;FIELD_VAL[n++]=true;}
    if(i.poly){FIELD_IDX[n]=POLY_FIELD;FIELD_VAL[n++]=i.poly;}
    return n;
  }
  function polyRadius(poly){
    let r=0;
    if(Array.isArray(poly))for(let k=0,len=poly.length;k<len;k++){
      const q=poly[k];if(q&&finite(q[0])&&finite(q[1])){const d=Math.hypot(q[0],q[1]);if(d>r)r=d;}
    }
    return r;
  }
  function landExtent(p){
    let size=Math.max(+p.w||0,+p.h||0,+p.diameter||0,+p.drill||0,+p.slotLength||0,polyRadius(p.poly)*2);
    if(p.backdrill){
      if(Array.isArray(p.backdrill))for(const b of p.backdrill)size=Math.max(size,+b?.diameter||0);
      else size=Math.max(size,+p.backdrill.diameter||0,+p.backdrill.top?.diameter||0,+p.backdrill.bottom?.diameter||0);
    }
    const stack=p.padStack;
    if(stack)for(const k in stack){
      const row=stack[k];if(!row)continue;
      size=Math.max(size,+row.diameter||0,+row.w||0,+row.h||0,polyRadius(row.poly)*2);
    }
    return size;
  }
  function pathBox(item,points,margin,parent){
    const arc=pathArc(item);
    if(!arc){const b=Waffle.bounds(parent?points.map(([x,y])=>world(+x||0,+y||0,parent)):points);return b&&clipBox(b,margin);}
    const b=[Infinity,Infinity,-Infinity,-Infinity];
    curves.edgeBounds(placedArc(curves.arcEdge(arc),parent),b);
    return clipBox(b,margin+TRACK_CHORD_ERROR);
  }
  function itemBox(i,defs,fpOpt,flatN=-2,ptsOpt){
    const n=flatN===-2?flatPoints(i,FLAT):flatN;
    if(n>0&&!pathArc(i)){const b=flatBounds(FLAT,n);return b?clipBox(b,(+i.width||0)/2):[Infinity,Infinity,-Infinity,-Infinity];}
    const points=i.kind==="polygon"?outlineOf(i):ptsOpt!==undefined?ptsOpt:i.points;
    if(Array.isArray(points)&&points.length){
      if(!pathArc(i)){
        let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        for(let k=0,len=points.length;k<len;k++){
          const p=points[k];if(!p)continue;
          const x=p[0],y=p[1];
          if(!finite(x)||!finite(y))continue;
          if(x<x0)x0=x;if(y<y0)y0=y;if(x>x1)x1=x;if(y>y1)y1=y;
        }
        if(x0===Infinity)return [Infinity,Infinity,-Infinity,-Infinity];
        const m=(+i.width||0)/2;
        return [x0-m,y0-m,x1+m,y1+m];
      }
      return pathBox(i,points,(+i.width||0)/2)||[Infinity,Infinity,-Infinity,-Infinity];
    }
    if(i.kind==="part"){
      const fp=fpOpt!==undefined?fpOpt:partFp(defs,i);
      const ang=i.angle||0,rad=ang?ang*Math.PI/180:0,cs=ang?Math.cos(rad):1,sn=ang?Math.sin(rad):0,ix=i.x,iy=i.y,mx=i.mirror?-1:1;
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      const pads=fp?.pads;
      if(pads)for(let k=0,len=pads.length;k<len;k++){
        const p=pads[k],s=landExtent(p)*.75,px=(+p.x||0)*mx,py=+p.y||0;
        const cx=ang?px*cs-py*sn+ix:px+ix,cy=ang?px*sn+py*cs+iy:py+iy;
        if(cx-s<x0)x0=cx-s;if(cy-s<y0)y0=cy-s;if(cx+s>x1)x1=cx+s;if(cy+s>y1)y1=cy+s;
        const stack=p.padStack;
        if(stack)for(const sk in stack){
          const row=stack[sk];if(!row||(row.x==null&&row.y==null))continue;
          const rx=(+(row.x??p.x)||0)*mx,ry=+(row.y??p.y)||0;
          const rcx=ang?rx*cs-ry*sn+ix:rx+ix,rcy=ang?rx*sn+ry*cs+iy:ry+iy;
          const rs=Math.max(+row.diameter||0,+row.w||0,+row.h||0,+p.w||0,+p.h||0,+p.diameter||0,polyRadius(row.poly??p.poly)*2)*.75;
          if(rcx-rs<x0)x0=rcx-rs;if(rcy-rs<y0)y0=rcy-rs;if(rcx+rs>x1)x1=rcx+rs;if(rcy+rs>y1)y1=rcy+rs;
        }
      }
      const shapes=fp?.shapes;
      if(shapes)for(let k=0,len=shapes.length;k<len;k++){
        const s=shapes[k],m=(+s.r||0)+(+s.width||0)+(s.kind==="text"?(String(s.text||"").length+1)*(+s.size||1):0);
        if(!pathArc(s)){
          const pts=s.points;
          if(Array.isArray(pts)){
            for(let j=0,pl=pts.length;j<pl;j++){
              const q=pts[j],px=(+q[0]||0)*mx,py=+q[1]||0;
              const cx=ang?px*cs-py*sn+ix:px+ix,cy=ang?px*sn+py*cs+iy:py+iy;
              if(!finite(cx)||!finite(cy))continue;
              if(cx-m<x0)x0=cx-m;if(cy-m<y0)y0=cy-m;if(cx+m>x1)x1=cx+m;if(cy+m>y1)y1=cy+m;
            }
          }else if(finite(s.x)){
            const px=(+s.x||0)*mx,py=+s.y||0;
            const cx=ang?px*cs-py*sn+ix:px+ix,cy=ang?px*sn+py*cs+iy:py+iy;
            if(finite(cx)&&finite(cy)){if(cx-m<x0)x0=cx-m;if(cy-m<y0)y0=cy-m;if(cx+m>x1)x1=cx+m;if(cy+m>y1)y1=cy+m;}
          }
        }else{
          const b=pathBox(s,s.points||(finite(s.x)?[[s.x,s.y]]:[]),m,i);
          if(b){if(b[0]<x0)x0=b[0];if(b[1]<y0)y0=b[1];if(b[2]>x1)x1=b[2];if(b[3]>y1)y1=b[3];}
        }
      }
      return x0===Infinity?[ix,iy,ix,iy]:[x0,y0,x1,y1];
    }
    const ix=+i.x||0,iy=+i.y||0;
    const s=Math.max(landExtent(i),i.kind==="label"?(String(i.text||"").length+1)*(+i.size||1):0)*.75+.1;
    let x0=ix-s,y0=iy-s,x1=ix+s,y1=iy+s;
    if(i.padStack)for(const sk in i.padStack){
      const row=i.padStack[sk];if(!row||(row.x==null&&row.y==null))continue;
      const rx=+(row.x??ix)||0,ry=+(row.y??iy)||0;
      const rs=Math.max(+row.diameter||0,+row.w||0,+row.h||0,+i.w||0,+i.h||0,+i.diameter||0,polyRadius(row.poly??i.poly)*2)*.75+.1;
      if(rx-rs<x0)x0=rx-rs;if(ry-rs<y0)y0=ry-rs;if(rx+rs>x1)x1=rx+rs;if(ry+rs>y1)y1=ry+rs;
    }
    return [x0,y0,x1,y1];
  }
  // The same with the plotted ink of the row's texts on copper, which can lie outside a box guessed from their length.
  function reachBox(i,doc,defs,options,memo){
    return copperTexts(i,doc,defs,options,memo).reduce((b,t)=>t.ink?boxOf([...b,...t.ink.corners.flat()]):b,itemBox(i,defs));
  }
  // The area whose objects a polygon's pour depends on.
  function signatureArea(s,reach){
    const pb=boxOf(s.outline.flatMap(q=>[+q[0]||0,+q[1]||0]));
    const margin=Math.max(1,clearanceReach(s,reach)*2+reliefReach(s,reach)+s.boardClearance+s.arcApproximation+1);
    return [pb[0]-margin,pb[1]-margin,pb[2]+margin,pb[3]+margin];
  }
  const SIGNATURE_VERSION=6,regionHashes=new WeakMap();
  // Per-item signature cache (object -> its hash words, box and layer), checked against one number
  // of the content of every geometry field (rowWord), so a hit equals a fresh hash, also after an
  // in-place change. Undo's new objects simply miss.
  // Version 5 keeps entries of its own, for the two that sign in it again and again: the stamp of an import, for as long
  // as the import's own fill stands (options.sourceInputs), and the editor where an earlier build left copper stale (keptSigning).
  const itemSigs={rows:new WeakMap(),certs:new WeakMap()},itemSigs5={rows:new WeakMap(),certs:new WeakMap()};
  // The undo journal certifies a board (what it records changed since a point is all that changed) only
  // when the board, as it is now, is a committed member of the chain it records: a document of the
  // project it records, with no edit, sync or pending change in progress (documentVersions answers
  // that), and no drag preview moving objects in place. A detached copy of a board, a board between an
  // in-place change and its sync, and a board under a drag are checked in full instead.
  function journalCovers(doc){
    const J=journalOf();
    if(!J?.documentVersions?.(doc))return false;
    try{if(editorDrag()?.before)return false;}catch{return false;}
    return true;
  }
  function fpWords(fps,defs,i,projectPrecision,old,fpOpt){
    const g=fpOpt!==undefined?fpOpt:partFp(defs,i);
    if (!fps.has(g)) {
      const q = fastHasher(projectPrecision,null,old);
      // Native row identities are for record links and do not change copper geometry.
      const pads = g?.pads || [];
      const geometry = globalThis.Waffle?.terminalGeometry;
      q.value(geometry ? pads.map(geometry) : pads);

      q.value(g?.shapes || []);
      if(g?.shapes?.some(s=>s.kind==="path"&&!s.fill&&s.arc?.kind==="arc"&&Waffle.pathArc(s)))q.value(ARC_STAMP);
      fps.set(g,q.words());
    }
    return fps.get(g);
  }
  // The drills a row brings that are bare (unplated, or perhaps without a land on some copper layer, or with a part of the
  // wall past it: WaffleResolvedLand.mayBeBare) or have their lands apart (WaffleLayers.landsApart): {row, index, part,
  // layer, bare, apart, box}, the pad's place in its footprint, whether a part of the wall is all that may be bare, the
  // layer of its one land (oneLand; null for any other) and the box of the hole on the board. null for none.
  function signedHoles(i,defs,fpOpt,fpHoles){
    const kind=i.kind;
    if(kind==="pad"||kind==="via"){
      if(!(i.drill>0))return null;
      const may=i.plated===false||WaffleResolvedLand.mayBeBare(i),apart=WaffleLayers.landsApart(i,null);
      if(!may&&!apart)return null;
      const r=Math.max(i.drill,+i.slotLength||0)/2,[x,y]=WafflePCBAppearance.padCenter({x:+i.x||0,y:+i.y||0},null);
      return [{row:i,index:0,part:may==="part",layer:oneLand(i)?i.layer:null,bare:!!may,apart,box:[x-r,y-r,x+r,y+r]}];
    }
    if(kind!=="part")return null;
    const fp=fpOpt!==undefined?fpOpt:partFp(defs,i);
    const pads=fp?.pads;if(!pads?.length)return null;
    let specs=fpHoles?.get(fp);
    if(specs===undefined){
      specs=null;
      for(let index=0;index<pads.length;index++){
        const p=pads[index];if(!(p.drill>0))continue;
        const may=p.plated===false||WaffleResolvedLand.mayBeBare(p),apart=WaffleLayers.landsApart(p,null);
        if(!may&&!apart)continue;
        (specs||=[]).push({px:+p.x||0,py:+p.y||0,index,part:may==="part",layer:oneLand(p)?p.layer:null,bare:!!may,apart,r:Math.max(p.drill,+p.slotLength||0)/2});
      }
      fpHoles?.set(fp,specs);
    }
    if(!specs)return null;
    const out=new Array(specs.length);
    for(let j=0;j<specs.length;j++){
      const s=specs[j],[x,y]=WafflePCBAppearance.padCenter({x:s.px,y:s.py},i);
      out[j]={row:i,index:s.index,part:s.part,layer:s.layer,bare:s.bare,apart:s.apart,box:[x-s.r,y-s.r,x+s.r,y+s.r]};
    }
    return out;
  }
  // An item's geometry fields as one number, in two lanes of multiply and shift. The item's signature words cannot stand
  // for it: they round, and those of version 5 are the same for an object at (x, y) and at (-x, -y), whose boxes differ.
  // The shifts carry a number's sign and high bits down before the next one enters.
  function rowWord(i){
    const A=2654435761,B=1540483477;let a=1,b=2;
    const count=collectGeometryFields(i,false);
    for(let q=0;q<count;q++){
      const k=FIELD_IDX[q],x=FIELD_VAL[q],t=typeof x,text=t==="string",number=t==="number";
      // ~k marks what is no number, so a number equal to a content hash still differs. A text's length goes in
      // as ~length, below zero: "" would otherwise be the same as false.
      F64[0]=number?x:text?~x.length:x===null?2:t==="object"?contentWord(x):+x;
      const low=U32[0],high=U32[1];
      a=Math.imul(a^(number?k:~k),A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
      b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
      if(text)for(let j=0,m=x.length;j<m;j++){const c=x.charCodeAt(j);a=Math.imul(a^c,A);a^=a>>>15;b=Math.imul(b^c,B);b^=b>>>13;}
    }
    FIELD_VAL.fill(undefined,0,count);
    return (a>>>0)*2097152+((b>>>0)&2097151);
  }
  function sigValid(e,i,fpw){
    return (fpw?fpw[0]:0)===e.f0&&(fpw?fpw[1]:0)===e.f1&&rowWord(i)===e.word;
  }
  function missesSignatureArea(boxes,k,area){
    return boxes[k]>area[2]||boxes[k+2]<area[0]||boxes[k+1]>area[3]||boxes[k+3]<area[1];
  }
  // Rows by layer in the order they come, each with a box (none: it meets no area); each(layer, area, fn): the rows of a
  // layer whose box meets the area, or all of them without one. Lazily reuses WaffleSpatial once a layer has >= 64 rows
  // and receives a second spatial query (keeping single-pour layers zero-overhead), preserving exact insertion order.
  function layerRows(){
    const layers=new Map(),nowhere=[Infinity,Infinity,-Infinity,-Infinity],S=globalThis.WaffleSpatial;
    const addIndex=(l,k)=>{
      const o=4*k,x0=l.boxes[o],y0=l.boxes[o+1],x1=l.boxes[o+2],y1=l.boxes[o+3];
      if(x0<=x1&&y0<=y1&&Number.isFinite(x0)&&Number.isFinite(y0)&&Number.isFinite(x1)&&Number.isFinite(y1)){
        l.spatial.insert(k,k);l.indexed.push(k);
      }else if(!(x0===Infinity||x1===-Infinity||y0===Infinity||y1===-Infinity))l.special.push(k);
    };
    return {count:layer=>layers.get(layer)?.rows.length||0,
      add(layer,row,box){
        let l=layers.get(layer);if(!l)layers.set(layer,l={rows:[],boxes:[],queries:0,spatial:null,indexed:null,special:null});
        const b=Array.isArray(box)?box:nowhere,k=l.rows.length;
        l.rows.push(row);l.boxes.push(b[0],b[1],b[2],b[3]);
        if(l.spatial)addIndex(l,k);
      },
      each(layer,area,fn){
        const l=layers.get(layer);if(!l)return;
        const n=l.rows.length;
        if(!area||n<64||!S?.create||!areaFiniteBox(area)){
          for(let k=0;k<n;k++)if(!area||!missesSignatureArea(l.boxes,4*k,area))fn(l.rows[k]);
          return;
        }
        if(!l.spatial){
          if(++l.queries<2){
            for(let k=0;k<n;k++)if(!missesSignatureArea(l.boxes,4*k,area))fn(l.rows[k]);
            return;
          }
          l.spatial=S.create([],k=>[l.boxes[4*k],l.boxes[4*k+1],l.boxes[4*k+2],l.boxes[4*k+3]]);
          l.indexed=[];l.special=[];
          for(let k=0;k<n;k++)addIndex(l,k);
        }
        const hits=l.spatial.query(area,l.indexed),sp=l.special;
        if(!sp.length){for(let i=0;i<hits.length;i++)fn(l.rows[hits[i]]);return;}
        let i=0,j=0;
        while(i<hits.length||j<sp.length){
          while(j<sp.length&&missesSignatureArea(l.boxes,4*sp[j],area))j++;
          if(j>=sp.length){while(i<hits.length)fn(l.rows[hits[i++]]);break;}
          if(i>=hits.length||sp[j]<hits[i])fn(l.rows[sp[j++]]);
          else fn(l.rows[hits[i++]]);
        }
      }};
  }
  // Bound consecutive rows so skipping a disjoint page preserves the order of mixed words.
  function boundPagesSlice(boxes,pages,start,end,length,size){
    for(let s=start;s<end;s+=size){
      const stop=s+size<length?s+size:length;
      let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
      for(let k=4*s,e=4*stop;k<e;k+=4){
        const a=boxes[k],b=boxes[k+1],c=boxes[k+2],d=boxes[k+3];
        if(a<x0)x0=a;if(b<y0)y0=b;if(c>x1)x1=c;if(d>y1)y1=d;
      }
      const k=4*(s/size);
      pages[k]=x0;pages[k+1]=y0;pages[k+2]=x1;pages[k+3]=y1;
    }
  }
  function* signaturePages(boxes,length,size,chunk){
    const pages=new Float64Array(Math.ceil(length/size)*4);
    const step=chunk===Infinity?length:Math.max(size,chunk-chunk%size||size);
    for(let start=0;start<length;start+=step){
      if(start)yield;
      boundPagesSlice(boxes,pages,start,Math.min(length,start+step),length,size);
    }
    return pages;
  }
  // Hash of a region's edges that reach into `area` (both end points). key: the area as text, when
  // the caller has it (it asks for one area against many regions).
  function regionWords(r,area,key=area.join(","),old=false){
    if(old)key="5|"+key;
    let entry=regionHashes.get(r);
    if(!entry||entry.data!==dataKey(r)||entry.count!==r.count||entry.layer!==r.layer||entry.net!==r.net){
      entry={data:dataKey(r),count:r.count,layer:r.layer,net:r.net,areas:new Map()};regionHashes.set(r,entry);
    }
    const m=entry.areas;
    let w=m.get(key);
    if(!w){
      const h=fastHasher(false,null,old);h.value(r.layer||"");h.value(r.net||"");
      let rs;try{rs=rings(r);}catch{rs=[];h.value(r.data||"");}
      // Order-free sum of per-edge hashes: ring start and ring order vary
      // between pours of the same copper.
      const ax0=area[0],ay0=area[1],ax1=area[2],ay1=area[3];
      const E=old?new Int32Array(2):null;let s1=0,s2=0,occupied=false;
      for(let ri=0;ri<rs.length;ri++){
        const g=rs[ri],n=g.length>>1;if(!n)continue;
        let x1=g[2*n-2],y1=g[2*n-1];
        for(let i=0;i<n;i++){
          const x2=g[2*i],y2=g[2*i+1];
          // Local edges alone cannot distinguish a surrounding island from a surrounding hole.
          if((y1>ay0)!==(y2>ay0)&&ax0<x1+(ay0-y1)*(x2-x1)/(y2-y1))occupied=!occupied;
          if(!((x1<x2?x2:x1)<ax0||(x1<x2?x1:x2)>ax1||(y1<y2?y2:y1)<ay0||(y1<y2?y1:y2)>ay1)){
            // (the four coordinates in turn, without a list of them for each edge)
            if(old){
              E[0]=2166136261;E[1]=5381;
              for(let q=0;q<4;q++){F64[0]=q===0?x1:q===1?y1:q===2?x2:y2;foldWord5(E,U32[0]);foldWord5(E,U32[1]);}
              s1=(s1+(E[0]>>>0))>>>0;s2=(s2+(E[1]>>>0))>>>0;
            }else{
              let a=HASH_SEED0,b=HASH_SEED1;
              F64[0]=x1;let u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              F64[0]=y1;u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              F64[0]=x2;u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              F64[0]=y2;u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
              s1=(s1+(a>>>0))>>>0;s2=(s2+(b>>>0))>>>0;
            }
          }
          x1=x2;y1=y2;
        }
      }
      h.mix(s1);h.mix(s2);h.value(occupied);w=h.words();if(m.size>16)m.clear();m.set(key,w);
    }
    return w;
  }
  // Fingerprints of board inputs at the precision of a saved project (sums over each pour's rows:
  // sumBasisSteps; packed copper edges keep their exact doubles). Copper saved with version 5 or 4 is
  // judged in that version (priorSignatureSteps); stamps of any other version are stale.
  // polygonSignatureSteps yields every `chunk` items and after each polygon (live pours run it in
  // idle slices); polygonSignatures drains it, so both give the same signatures.
  function polygonSignatures(doc,defs,options={}){const g=polygonSignatureSteps(doc,defs,options);let r=g.next();while(!r.done)r=g.next();return r.value;}
  function* polygonSignatureSteps(doc,defs,options={},chunk=Infinity){
    const basis=yield* polygonBasisSteps(doc,defs,options,chunk);
    options.keepBasis?.(basis);
    const out=yield* regionSignatureSteps(basis,options.sourceInputs?null:doc.pcbDrawing?.pours||[],chunk);
    if(!options.sourceInputs)yield* priorSignatureSteps(doc,defs,options,out,chunk);
    return out;
  }
  const readableVersion=d=>!d?.pourSignatures||d.pourSignatureVersion>3;
  const storedSignatures=d=>readableVersion(d)&&d?.pourSignatures||{};
  // ---- Copper signed while the board's objects had layer names in place of keys (WaffleLayers.asWritten). A board with
  // such a signature is signed once more with those names: one that holds there stands for the one of the same objects in
  // keys (WaffleLayers.signed, which also says when a signature is worth asking for).
  const signatureHolds=WaffleLayers.signed.holds,basisHolds=(basis,now)=>signatureHolds(evidenceOf(basis),now);
  // The signatures of the board as its files name the layers, or null when they name them by key. The rows with other
  // names are copies made for this pass, and a part is signed with its footprint's names: nothing kept by row is read.
  function* writtenSteps(doc,defs,options,chunk){
    const project=copperProject(doc,options),written=WaffleLayers.asWritten(doc,defs,project);
    return written&&(yield* polygonSignatureSteps(written.doc,written.defs,{...options,project,rules:written.rules(pourRules(doc,options)),traced:true,
      area:undefined,keepBasis:undefined,keepItemHashes:undefined,sharedTable:undefined,mirrorSignatures:options.mirrorSignatures&&new WeakMap()},chunk));
  }
  // The end of a signature that holds each row's own answers where the board's scopes would else be traced.
  const BY_ROW="r";
  // ---- Copper signed by an earlier build ("5:", "4:"). foldWord5 takes some mirrored boards for the same one, so such a
  // signature is judged once, by the words of its own version. One that holds stands from then on for the signature of the
  // board as it is at that moment (WaffleLayers.signed): the next edit, mirrored or not, ends it. The file and the board
  // keep it until the pour is filled.
  const EARLIER=/^[45]:/;
  // What a basis is known by there. Two boards that are mirrored can have the same old signature, and not the same copper.
  const evidenceOf=({inputs,contours})=>EARLIER.test(inputs)?inputs+"|"+contours:inputs;
  const earlierPours=doc=>polygons(doc).filter(p=>EARLIER.test(p.copperBasis?.inputs));
  // Copper signed by an earlier build, or over names, is read before staleFromSignatures compares it. What a pass finds
  // while a drag moves the board's objects in place is not of a board that anyone has made: it counts for that place alone.
  function* priorSignatureSteps(doc,defs,options,now,chunk){
    if(options.signatureVersion||options.traced)return;
    const {signed}=WaffleLayers,named=WaffleLayers.named(doc,defs,copperProject(doc,options)),stored=storedSignatures(doc.pcbDrawing),passing=!!options.passing||!!editorDrag()?.before;
    // (Version 5 never read a basis of version 4: that copper is stale.)
    const all=polygons(doc).flatMap(({id,copperBasis:b})=>[[id,b?.inputs?.startsWith("4:")?null:b?.inputs,b&&evidenceOf(b)],[id,stored[id],stored[id]]])
      .filter(([,signature])=>typeof signature==="string"&&(named||EARLIER.test(signature)));
    const open=all.filter(([id,signature,key])=>now[id]!=null&&signed.open(key,now[id],doc,EARLIER.test(signature),passing));
    if(open.length){
      const held=yield* heldSteps(doc,defs,options,open,chunk,row=>signed.open(row[2],now[row[0]],doc,false,passing));
      for(const row of open)signed.settle(row[2],now[row[0]],held.has(row),passing);
    }
    if(named&&all.length)signed.release(doc,all.map(([,,key])=>key));
  }
  // Those of these signatures ([pour, signature], of whichever version) that the build which wrote them would find true.
  // deep(row): whether an un-narrowed fallback pass (over written names, or tracing every scope) is due for row.
  function* heldSteps(doc,defs,options,open,chunk,deep=()=>true){
    const held=new Set(),named=WaffleLayers.named(doc,defs,copperProject(doc,options)),whole={...options,area:undefined,keepBasis:undefined,keepItemHashes:undefined,earlier:undefined};
    const waits=(version,extra)=>open.some(row=>!held.has(row)&&row[1].startsWith(version+":")&&(!extra||extra(row)));
    const take=was=>{for(const row of open)if(was?.[row[0]]===row[1])held.add(row);};
    if(named&&waits(SIGNATURE_VERSION,deep))take(yield* writtenSteps(doc,defs,whole,chunk));
    for(const signatureVersion of [5,4])if(waits(signatureVersion)){
      const as={...whole,signatureVersion},keep=signatureVersion===5?options.earlier?.():null,reuse=keep?{...as,keepSigs:true}:as;
      take(yield* polygonSignatureSteps(doc,defs,keep?{...as,area:keep.area,keepItemHashes:keep.keepItemHashes}:as,chunk));
      keep?.done();
      if(named&&waits(signatureVersion,deep))take(yield* writtenSteps(doc,defs,reuse,chunk));
      // (An earlier build of version 5 traced every scope, also where a signature now holds each row's own answers.)
      if(signatureVersion===5&&waits(5,row=>!row[1].endsWith(BY_ROW)&&deep(row))&&rowScopes(pourRules(doc,options)))
        take(yield* polygonSignatureSteps(doc,defs,{...reuse,traced:true},chunk));
    }
    return held;
  }
  // A board mirror's per-item signature entries, by its board (live-pour-worker.js): every pass over
  // that board reads them, whoever asks (the refill, or a rule check reading the copper's state). A
  // mirror replaces a row it edits, so an entry holds for as long as its row is there.
  const mirrorBoards=new WeakMap(),SIGNED_ROWS=Symbol("rows");
  const mirrorBoard=(doc,entries)=>{if(entries)mirrorBoards.set(doc,entries);else mirrorBoards.delete(doc);};
  // Copper that this engine pours otherwise than an earlier build did signs a word of its own beside the others, which say
  // what that build read (options.asBefore): BEFORE_HOLES before the first of these changes, BEFORE_INK before the second,
  // BEFORE_BARRELS before the third, BEFORE_LANDLESS before the hole of a pad or via that has no land on its layer kept the
  // greater of two gaps under a rule from Altium, BEFORE_LAND before a rule by layer found lands that are apart, or one
  // alone, and the hole in them on their own layer (spanOf in clearanceFor), BEFORE_WALLS before the walls that bareTerms
  // signs. Each reads all that came after it as before too (isBefore).
  const BEFORE_HOLES=1,BEFORE_INK=2,BEFORE_BARRELS=3,BEFORE_LANDLESS=4,BEFORE_LAND=5,BEFORE_WALLS=6,isBefore=(asBefore,change)=>asBefore>0&&asBefore<=change;
  // The clearance gaps rows are given by the pour p (rowTerms' compute).
  const gapsOf=(doc,defs,p,options,chunk)=>function*(rows,emit){let row=null;yield* prepareSteps(doc,defs,p,{...options,items:rows,noGlobals:true,arcs:false,
    slices:chunk!==Infinity,stats:{},traceClearance:gap=>emit(row,gap),traceItem:i=>{row=i;}});};
  // Adds to S the gaps of each of these rows that are others when read as `to` than as `from` (asBefore; 0: as now).
  function* addGapChange(S,h,rows,doc,defs,p,options,from,to,chunk){
    const connect=connectContext(doc,defs,options),read=asBefore=>rowTerms(h,rows,gapsOf(doc,defs,p,{...options,connect,asBefore},chunk));
    const before=yield* read(from),now=yield* read(to);
    for(const [row,term] of now)if(before.get(row)!==term)sumAdd(S,term,1);
  }
  // ---- A pour used to fill across the hole of a drilled pad whose land is on another copper layer. A pour with such a
  // hole in its area, off the land's layer, signs one more word: its fill from before reads stale. So does a pour to which
  // a clearance rule whose scope is a query gives other gaps now, or a rule from Altium at a hole without a land, or a
  // rule by layer at a hole with one land or with its lands apart, and the word holds those. Every other pour signs as
  // it did, and so does copper that came with the board (regionSignatureSteps).
  const holeWords=new WeakMap(); // by a pour's words, the same object while nothing near it changed, with the regions they were read for
  function* signHoleSteps(basis,doc,defs,options,chunk){
    const regions=boardRegions(doc,defs)?.regions,holes=[...basis.holes.values()].flat();if(!holes.length&&!regions)return;
    const h=fastHasher(true,null,basis.version<6),K=globalThis.WaffleRules?.kit,rows=list=>[...new Set(list.map(q=>q.row))];let asks;
    const padsAsk=()=>{if(asks==null){const C=compiledFor(doc,defs,options);asks=(C?.byType.clearance||[]).some(r=>C.altium().has(r.id)&&["pad","via"].some(kind=>K.wallGap(r,{kind})>K.clearanceGap(r,"poly","hole")));}return asks;};
    const scoped=()=>(compiledFor(doc,defs,options)?.byType.clearance||[]).some(r=>!K.allScope(r.scope)||!K.allScope(r.scope2));
    // (The last reading is of the lands the board's regions leave, as the copper is: padOnLayer.)
    const placed={...options,byLayer:{memo:{...options.byLayer.memo,authored:false}}};
    for(const b of basis)if(b.words)try{
      let word=holeWords.get(b.words);
      if(!word||word.regions!==regions){
        const within=holes.filter(q=>!missesSignatureArea(q.box,0,b.area)),reached=within.filter(q=>q.bare),near=reached.filter(q=>q.layer!==null),S=sumOf();
        // (Text and footprint copper as before in these readings: b.words does not tell when they change.)
        if(b.regionGap&&near.length)yield* addGapChange(S,h,[...new Set(near.map(q=>q.row))],doc,defs,b.p,options,BEFORE_HOLES,BEFORE_INK,chunk);
        if(reached.length&&padsAsk())yield* addGapChange(S,h,[...new Set(reached.map(q=>q.row))],doc,defs,b.p,options,BEFORE_LANDLESS,BEFORE_LAND,chunk);
        if(scoped()){
          const alone=within.filter(q=>q.apart||q.layer===b.p.layer),lacking=regions?lackingHoles(basis,doc,defs,options).filter(q=>!missesSignatureArea(basis.boxes,4*q.k,b.area)):[];
          if(alone.length||lacking.length)yield* addGapChange(S,h,rows([...alone,...lacking]),doc,defs,b.p,placed,BEFORE_LAND,BEFORE_WALLS,chunk);
        }
        holeWords.set(b.words,word={regions,holes:S.n||near.some(q=>q.layer!==b.p.layer)?S:null,bare:yield* bareTerms(h,b.p,reached,doc,defs,options)});
        if(chunk!==Infinity)yield;
      }
      b.holes=word.holes;b.bare=word.bare;
    }catch(e){if(!(e instanceof RuleError))throw e;b.words=null;} // (as in sumBasisSteps)
  }
  // Whether the land of a drill lies so far beside it that a pour near the hole alone may have left the pad out, and run
  // over its hole, before such a pour looked for the hole too (pad, in prepareSteps): from its far side at the most.
  const farLand=(p,pc)=>!!pc.nominal&&pc.nominal.at.some((v,k)=>Math.abs(v-pc.center[k])+Math.max(p.drill,+p.slotLength||0)/2>Math.max(pc.w,pc.h,+p.slotLength||0)+2);
  // The holes whose board region lacks a layer of their span, by their row and its place k, with the layers they meet.
  function lackingHoles(basis,doc,defs,options){
    if(basis.lacking)return basis.lacking;
    const out=basis.lacking=[],regions=WaffleLayers.regionsOf(doc);
    const ask=(row,k,p,part,index)=>{const here=WaffleLayers.holeLayers(p,part,doc,regions);if(here)out.push({row,k,p,part,index,here});};
    basis.items.forEach((row,k)=>{
      if(row.kind==="via"||row.kind==="pad")ask(row,k,row,null,0);
      else if(row.kind==="part")runPads(options.byLayer.memo,partFp(defs,row,doc)||{}).forEach((p,index)=>ask(row,k,p,row,index));
    });
    return out;
  }
  // A pour used to run over the bare barrel of a via (WaffleResolvedLand.bare) with no land at all, to keep clear of any
  // other bare barrel of its own net (a plane without its expansion), and to ask the gap to one of another net, or to an
  // unplated hole of any net, as that to a hole of no net. A pour that does otherwise there now signs one more word, of
  // what it reads at the holes its outline comes near enough to for that to change its copper or what it joins: how it
  // connects to one of its net, how far it keeps from any other.
  // Which copper an earlier pour gave a wall that no land covers all of, or a hole far from its land (farLand), depends on
  // the build, and so it does at a hole beside its land where a rule can read the place of an object: the hole was asked
  // about at the land's middle. A pour that can reach such a hole signs what it reads there as a word of its own (WALL),
  // which no earlier build wrote: it reads stale once, whatever its copper is. null for every other pour.
  function* bareTerms(h,polygon,reached,doc,defs,options){
    const holes=[];
    for(const {row,index} of reached){
      const parent=row.kind==="part"?row:null,p=parent?runPads(options.byLayer.memo,partFp(defs,row,doc))[index]:row,pc=padOnLayer(doc,p,parent,polygon.layer,true);
      if(pc&&(pc.holeOnly||pc.wall||p.plated===false))holes.push({p,parent,index:parent?index:null,pc});
    }
    if(!holes.length)return null;
    const P=settings(polygon),connect=connectContext(doc,defs,options),gap=clearanceFor(doc,P,{...options,connect,defs,owner:polygon}),S=sumOf(),outline=P.outline.flatMap(q=>[+q[0],+q[1]]);
    const most=clearanceReach(P,options.ruleReach);
    const terms=yield* rowTerms(h,holes,function*(_,emit){
      for(const {p,parent,index,pc} of holes){
        const row=parent||p,net=WafflePCBAppearance.padNet(p,parent)||"",drill=drilledShape(p,pc);
        const o=connectTarget(doc,P,p,parent,row.id,parent?"pad"+index:0,index,parent&&partFp(defs,parent,doc),parent&&defs?.get?.(parent.def),null,options.byLayer.memo),d=o&&connect.decide(o);
        const {core}=drill,shape=o?o.pc:drill,kept=(net,at=pc.center,wall=0)=>drill.radius+gap(net,"hole",p,parent,at,core,drill.radius,wall);
        // (An obstacle's ring lies up to a tenth and the tolerance beyond its radius: obstacle, in prepareSteps.)
        const meets=(at,far)=>ringHas(outline,...at)||lineNearPoly(P.outline,core.length>1?core:[core[0],core[0]],1.1*far+P.arcApproximation);
        // How a pour of the hole's net connects, and as far as a spoke may be drawn where that is not at its air gap's edge.
        const join=d&&d.style!=="none"?d.style==="direct"?[d.style]:[d.style,d.spokeWidth,d.entries,d.angle,d.airGap]:null;
        const spoke=({w,h})=>Math.hypot(w,h)/2+d.airGap+Math.max(d.spokeWidth,d.airGap)+.05;
        if(farLand(p,pc)||!P.powerPlane&&(pc.bare||pc.wall||gap.measures&&pc.center.some((v,k)=>Math.abs(v-drill.center[k])>1e-9))){
          const wall=P.powerPlane?0:pc.bare||pc.wall?WALL:HOLE;
          if(meets(drill.center,Math.max(drill.radius+most,d?.style==="relief"?spoke(drill):0)))emit(row,[index,"wall",...join||[kept(net,drill.center,wall)]]);
          continue;
        }
        if(!pc.bare&&p.plated!==false)continue;
        // How far from the hole's axis it did something before, and does now.
        const before=pc.unseen?0:kept(P.powerPlane?net:"");let now;
        if(!join){
          now=kept(net)+(shape.radius-drill.radius);if(now===before)continue;
          // (An unplated hole that its land's own clearance covers either way. Rings that touch may each be past the other by the
          // tolerance they are drawn with.)
          if(!pc.holeOnly&&!holeReach(drill,Math.max(before,now)-drill.radius+P.arcApproximation,pc,gap(net===P.net?"":net,"th",p,parent,pc.center,pc.core,pc.radius)))continue;
        }
        else if(d.style==="direct")now=shape.radius+TOUCH;
        else now=P.powerPlane||P.fillMode==="hatched"?spoke(shape):shape.radius+d.airGap;
        if(meets(pc.center,Math.max(before,now)))emit(row,[index,...join||[now]]);
      }
    });
    for(const x of terms.values())sumAdd(S,x,1);
    return S.n?S:null;
  }
  // ---- A pour used to read the land of a hole whose board region lacks the pour's layer: joined to it or kept clear of
  // it, across the region's edge. On a board of several stacks a pour that such a land reached, or that its hole reaches
  // now, signs one more word, of those holes: its fill from before reads stale, and so does one whose hole a changed
  // region takes in or lets go. The other words read each land as authored, so every other pour signs as it did, and so
  // does copper that came with the board (regionSignatureSteps).
  const absentWords=new WeakMap(); // by a pour's words (as holeWords), with the regions they were read for
  function* signAbsentSteps(basis,doc,defs,options,chunk){
    const B=boardRegions(doc,defs);if(!B?.regions)return; // (Where they cannot be read, layerEnds keeps the pour from filling.)
    const h=fastHasher(true,null,basis.version<6),{boxes}=basis,{memo}=options.byLayer;let connect;
    for(const b of basis)if(b.words)try{
      let kept=absentWords.get(b.words);
      if(kept?.regions!==B){
        connect||=connectContext(doc,defs,options);
        const P=settings(b.p),layer=WaffleLayers.keyed(P.layer),gap=clearanceFor(doc,P,{...options,connect,defs,owner:b.p}),S=sumOf();
        const has=B.regions.filter(r=>r.layers.has(layer)),within=(points,pc,reach)=>ringHas(points.flat(),...pc.center)||lineNearPoly(points,pc.core.length>1?pc.core:[pc.core[0],pc.core[0]],reach);
        for(const {k,p,part,index,here} of lackingHoles(basis,doc,defs,options)){
          if(here.includes(layer)||missesSignatureArea(boxes,4*k,b.area)||!reachesLayer(p,WaffleLayers.padLayer(part,p),layer))continue;
          let pc=padOnLayer(doc,p,part,P.layer,true);if(!pc)continue;
          const net=part&&own(part.pinNets,p.number)?part.pinNets[p.number]:p.net||"",mine=net!==""&&net===P.net;
          // (No land there as drawn either: its hole does what it did, but for the bare wall a pour of its net joined.)
          if(pc.holeOnly&&!(pc.bare&&mine))continue;
          // A wall that keeps another gap than it did signs that too.
          const drill=drilledShape(p,pc),kept=wall=>gap(mine?"":net,"hole",p,part,drill.center,drill.core,drill.radius,wall),wall=P.powerPlane?[]:[kept(WALL)].filter(g=>g!==kept(HOLE));
          if(P.powerPlane&&pc.drill>0)pc={...pc,...drilledShape(p,pc,mine?P.powerPlane[p.kind==="via"?"via":"pad"]?.expansion||0:0)};
          // As far as the land did something (its clearance; for one of the pour's net its air gap and spokes) or its hole does.
          const far=kind=>Math.max(gap(net,kind,p,part,pc.center,pc.core,pc.radius),gap("",kind,p,part,pc.center,pc.core,pc.radius));
          const o=mine?connectTarget(doc,P,p,part,(part||p).id,part?"pad"+index:0,index,part&&partFp(defs,part,doc),part&&defs?.get?.(part.def),null,memo):null,d=o&&connect.decide(o);
          let reach=pc.radius+Math.max(TOUCH,far("hole"),far(p.kind==="via"?"via":"th"),...wall);
          if(d?.style==="relief")reach=Math.max(reach,Math.hypot(pc.w,pc.h)/2+d.airGap+Math.max(d.spokeWidth,d.airGap)+.05);
          reach=1.1*reach+P.arcApproximation;
          if(!within(P.outline,pc,reach)||!has.some(r=>within(r.points,pc,reach)))continue;
          const w=[];h.record([(part||p).id,index,...pc.center,...wall],w);sumAdd(S,h.term(w),1);
        }
        absentWords.set(b.words,kept={regions:B,S:S.n?S:null});
        if(chunk!==Infinity)yield;
      }
      b.absent=kept.S;
    }catch(e){if(!(e instanceof RuleError))throw e;b.words=null;} // (as in sumBasisSteps)
  }
  // ---- Copper that a pour reads otherwise than it did: a text, by the box of its plotted ink (its font, the field it
  // shows) and not by one guessed from its length; a footprint's copper of no net, by the net of the pad it reaches; and
  // a footprint's copper on Multi, which it did not read at all. A pour whose area holds such copper on its layer signs it
  // in one more word: its fill from before reads stale, and a changed field makes it stale. Every other pour signs as it
  // did, and so does copper that came with the board (regionSignatureSteps).
  const SIGNED_INK=Symbol("ink");
  // One row's: {row, layer, box, value} of a text (box: its ink and the box it was guessed in; value: where its ink lies
  // on the board), or {row, layer, box, shape, slot} of a shape.
  function inkOf(row,doc,defs,options,memo){
    const out=[];
    for(const {source,layer,role,frame,ink} of copperTexts(row,doc,defs,options,memo)){
      const corners=[...role==="text"&&!(frame&&source.keepout)&&guessedBox(source,frame)||[],...ink?ink.corners:[]];
      if(corners.length)out.push({row,layer,box:boxOf(corners.flat()),
        value:[layer,ink&&ink.corners.map(q=>q.map(v=>Math.round(v*1e6))).sort((p,q)=>p[0]-q[0]||p[1]-q[1])]});
    }
    if(row.kind!=="part")return out;
    const own=partFp(defs,row,doc)?.shapes;
    if(own?.length)WaffleLandContours.partShapes(row,defs,doc).forEach((s,j)=>{
      const multi=s.layer==="Multi"&&!s.cutout&&(!s.keepout||Waffle.keepoutBlocks(s,"copper"));
      if(s===own[j]&&!multi||s.kind==="text"||s.kind==="path"&&!drawsInk(s))return;
      const b=pathBox(s,s.points||[[s.x,s.y]],(+s.width||0)/2+(+s.r||0),row);
      if(b)out.push({row,layer:s.layer,shape:s,slot:j,box:b});
    });
    return out;
  }
  function scanInkSlice(list,start,end,doc,defs,options,memo,rows,fpInk,app){
    for(let q=start;q<end;q++){
      const row=list[q],kind=row.kind;
      if(kind!=="label"&&kind!=="part")continue;
      if(kind==="part"){
        const fp=partFp(defs,row,doc);
        let cand=fpInk.get(fp);
        if(cand===undefined){
          cand=!!fp?.shapes?.some(s=>s.kind==="text"||s.layer==="Multi"||onCopper(s.layer)||WaffleLayers.index(s.layer)>=0);
          fpInk.set(fp,cand);
        }
        if(!cand&&!app.sourceLabels(doc,row))continue;
      }
      const ink=inkOf(row,doc,defs,options,memo);
      if(ink.length)rows.set(row.id,ink);
    }
  }
  function* signInkSteps(basis,doc,defs,options,chunk){
    const area=options.area,ids=basis.changed,lettering=globalThis.WafflePCBText?.lettering(),kept=ids&&area?.basis?.get(SIGNED_INK);
    const held=!!kept&&kept.lettering===lettering,rows=held?kept.rows:new Map(),memo={...padMemo(held?kept.texts:undefined),authored:true};
    const read=row=>{memo.texts.delete(row);const ink=row.kind==="label"||row.kind==="part"?inkOf(row,doc,defs,options,memo):[];if(ink.length)rows.set(row.id,ink);else rows.delete(row.id);};
    if(held){
      for(const id of ids)rows.delete(id);
      if(ids.size&&typeof area.position==="function")for(const id of ids){const at=area.position(id);if(at!=null)read(doc.items[at]);}
      else if(ids.size)for(const row of doc.items)if(ids.has(row.id))read(row);
    }else{
      const list=doc.items||[],fpInk=new Map(),app=appearance();
      for(let start=0;start<list.length;start+=chunk){
        if(start)yield;
        scanInkSlice(list,start,Math.min(list.length,start+chunk),doc,defs,options,memo,rows,fpInk,app);
      }
      area?.basis?.set(SIGNED_INK,{lettering,rows,texts:memo.texts});
    }
    if(!rows.size)return;
    const h=fastHasher(true,null,basis.version<6);
    for(const b of basis)if(b.words)try{
      const net=b.net||"",S=sumOf(),add=value=>{const w=[];h.record(value,w);sumAdd(S,h.term(w),1);},near=new Set();
      let gap=null;
      for(const list of rows.values())for(const t of list){
        if(!WaffleLayers.onLayer(t.layer,b.p.layer)||missesSignatureArea(t.box,0,b.area))continue;
        near.add(t.row);
        if(!t.shape){add(t.value);continue;}
        const s=t.shape,kind=s.fill?"region":s.arc?"arc":"track",at=world(...(s.points?.[0]||[s.x,s.y]),t.row);
        gap||=clearanceFor(doc,settings(b.p),{...options,defs,owner:b.p});
        if(s.layer==="Multi"||s.net===net||!b.regionGap&&gap(s.net,kind,s,t.row,at,[at])!==gap("",kind,{...s,net:""},t.row,at,[at]))add([s.layer,t.slot,s.net||""]);
      }
      // Under a clearance rule whose scope is a query, the gaps too, where they are not those the pour's other words hold.
      if(b.regionGap&&near.size)yield* addGapChange(S,h,[...near],doc,defs,b.p,{...options,byLayer:{memo}},BEFORE_INK,BEFORE_BARRELS,chunk);
      if(S.n)b.ink=S;
      if(chunk!==Infinity)yield;
    }catch(e){if(!(e instanceof RuleError))throw e;b.words=null;} // (as in sumBasisSteps)
  }
  // The circuit inputs and resolved rules do not read the newly poured regions.
  // A revision-guarded repour prepares them once while the geometry worker runs.
  // While a copper rule cannot be asked no pour has a basis (words null), nor a signature: none matches the board,
  // and what a holder kept of an earlier pass goes, for this one did not bring it up to date.
  function* polygonBasisSteps(doc,defs,options={},chunk=Infinity){
    try{return yield* signedBasisSteps(doc,defs,options,chunk);}
    catch(e){
      if(!(e instanceof RuleError))throw e;
      options.area?.basis?.clear();
      return polygons(doc).map(p=>({p,words:null}));
    }
  }
  function* signedBasisSteps(doc,defs,options,chunk){
    options=heldRules(doc,options);
    options={...options,ruleReach:ruleReach(doc,pourRules(doc,options),options),byLayer:{memo:{authored:true,pads:new WeakMap(),texts:new WeakMap()}}};
    const basis=yield* rowBasisSteps(doc,defs,options,chunk);
    if(!basis.length||options.sourceInputs)return basis; // (those sign an import, with the copper it brought)
    yield* signHoleSteps(basis,doc,defs,options,chunk);
    yield* signAbsentSteps(basis,doc,defs,options,chunk);
    yield* signInkSteps(basis,doc,defs,options,chunk);
    return basis;
  }
  const ROW_OUT={w0:0,w1:0,word:0,b0:0,b1:0,b2:0,b3:0};
  function hashRowWeak(i,defs,fp,fpw,np,count,mirrored,h){
    const A=2654435761,B=1540483477;let ptsOpt,a=1,b=2;
    h.reset();
    for(let fq=0;fq<count;fq++){
      const fk=FIELD_IDX[fq],x=FIELD_VAL[fq],codes=geometryFieldWords[fk];
      if(fk===POINTS_FIELD){
        if(np>=0){h.field(codes);h.points(FLAT,np);}
        else{ptsOpt=x;h.field(codes);h.value(x);}
      }else{h.field(codes);h.value(x);}
      if(!mirrored){
        const isFlat=fk===POINTS_FIELD&&np>=0,t=isFlat?"object":typeof x,text=t==="string",number=t==="number";
        F64[0]=number?x:text?~x.length:x===null?2:t==="object"?(isFlat?contentWordFlat(FLAT,np):contentWord(x)):+x;
        const low=U32[0],high=U32[1];
        a=Math.imul(a^(number?fk:~fk),A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
        b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
        if(text)for(let j=0,m=x.length;j<m;j++){const c=x.charCodeAt(j);a=Math.imul(a^c,A);a^=a>>>15;b=Math.imul(b^c,B);b^=b>>>13;}
      }
    }
    if(!i.fill&&i.arc?.kind==="arc"&&Waffle.pathArc(i))h.value(ARC_STAMP);
    if(fpw){h.mix(fpw[0]);h.mix(fpw[1]);}
    const box=itemBox(i,defs,fp,np,ptsOpt);
    ROW_OUT.w0=h.w0();ROW_OUT.w1=h.w1();ROW_OUT.word=(a>>>0)*2097152+((b>>>0)&2097151);
    ROW_OUT.b0=box[0];ROW_OUT.b1=box[1];ROW_OUT.b2=box[2];ROW_OUT.b3=box[3];
  }
  function hashRowV6(i,defs,fp,fpw,np,count,mirrored,h,projectNum){
    const kind=i.kind,A=2654435761,B=1540483477;
    let ptsOpt,hasTrackBox=false,tx0=Infinity,ty0=Infinity,tx1=-Infinity,ty1=-Infinity;
    let h0=HASH_SEED0,h1=HASH_SEED1,a=1,b=2;
    for(let fq=0;fq<count;fq++){
      const fk=FIELD_IDX[fq],x=FIELD_VAL[fq],codes=geometryFieldWords[fk];
      for(let ci=0,cn=codes.length;ci<cn;ci++){
        const c=codes[ci];
        h0=Math.imul(h0^c,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+c|0,0x85ebca6b);h1=h1<<13|h1>>>19;
      }
      if(fk===POINTS_FIELD&&np>=0){
        h0=Math.imul(h0^0x5b5b5b5b,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+0x5b5b5b5b|0,0x85ebca6b);h1=h1<<13|h1>>>19;
        let ca=HASH_SEED0,cb=HASH_SEED1;
        if(!mirrored){
          const tag=np===0?0x5b5b5b5b:0x70707070;
          ca=Math.imul(ca^tag,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+tag|0,0x85ebca6b);cb=cb<<13|cb>>>19;
          ca=Math.imul(ca^np,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+np|0,0x85ebca6b);cb=cb<<13|cb>>>19;
        }
        for(let pk=0,pend=2*np;pk<pend;pk+=2){
          const px=FLAT[pk],py=FLAT[pk+1];
          if(finite(px)&&finite(py)){if(px<tx0)tx0=px;if(py<ty0)ty0=py;if(px>tx1)tx1=px;if(py>ty1)ty1=py;}
          h0=Math.imul(h0^0x5b5b5b5b,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+0x5b5b5b5b|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          F64[0]=projectNum?((px|0)===px||((px<0?-px:px)<1e6&&Math.round(px*1e6)/1e6===px)?(px||0):(projectNum(px)||0)):px;
          let u=U32[0];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          u=U32[1];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          F64[0]=projectNum?((py|0)===py||((py<0?-py:py)<1e6&&Math.round(py*1e6)/1e6===py)?(py||0):(projectNum(py)||0)):py;
          u=U32[0];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          u=U32[1];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          h0=Math.imul(h0^0x5d5d5d5d,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+0x5d5d5d5d|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          if(!mirrored){
            F64[0]=px;u=U32[0];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            u=U32[1];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            F64[0]=py;u=U32[0];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            u=U32[1];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
          }
        }
        h0=Math.imul(h0^0x5d5d5d5d,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+0x5d5d5d5d|0,0x85ebca6b);h1=h1<<13|h1>>>19;
        if(np>0&&!i.arc)hasTrackBox=true;
        if(!mirrored){
          const bu=cb>>>0;F64[0]=((ca^bu>>>21)>>>0)*2097152+(bu&2097151);
          const low=U32[0],high=U32[1];
          a=Math.imul(a^~fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
          b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
        }
        continue;
      }
      const t=typeof x;
      if(t==="number"){
        F64[0]=projectNum?((x|0)===x||((x<0?-x:x)<1e6&&Math.round(x*1e6)/1e6===x)?(x||0):(projectNum(x)||0)):x;
        let u=U32[0];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
        u=U32[1];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
        if(!mirrored){
          F64[0]=x;const low=U32[0],high=U32[1];
          a=Math.imul(a^fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
          b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
        }
      }else if(t==="string"){
        const len=x.length,tag=0x73000000|len;
        h0=Math.imul(h0^tag,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+tag|0,0x85ebca6b);h1=h1<<13|h1>>>19;
        if(!mirrored){
          F64[0]=~len;const low=U32[0],high=U32[1];
          a=Math.imul(a^~fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
          b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
          for(let j=0;j<len;j++){const c=x.charCodeAt(j);h0=Math.imul(h0^c,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+c|0,0x85ebca6b);h1=h1<<13|h1>>>19;a=Math.imul(a^c,A);a^=a>>>15;b=Math.imul(b^c,B);b^=b>>>13;}
        }else for(let j=0;j<len;j++){const c=x.charCodeAt(j);h0=Math.imul(h0^c,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+c|0,0x85ebca6b);h1=h1<<13|h1>>>19;}
      }else if(fk===POINTS_FIELD&&Array.isArray(x)&&x.length>0&&Array.isArray(x[0])){
        ptsOpt=x;
        const plen=x.length;let fast=true,sh0=h0,sh1=h1,ca=HASH_SEED0,cb=HASH_SEED1;
        sh0=Math.imul(sh0^0x5b5b5b5b,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+0x5b5b5b5b|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
        if(!mirrored){
          ca=Math.imul(ca^0x70707070,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+0x70707070|0,0x85ebca6b);cb=cb<<13|cb>>>19;
          ca=Math.imul(ca^plen,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+plen|0,0x85ebca6b);cb=cb<<13|cb>>>19;
        }
        for(let pi=0;pi<plen;pi++){
          const pt=x[pi];
          if(!Array.isArray(pt)||pt.length!==2||typeof pt[0]!=="number"||typeof pt[1]!=="number"){fast=false;break;}
          const px=pt[0],py=pt[1];
          if(finite(px)&&finite(py)){if(px<tx0)tx0=px;if(py<ty0)ty0=py;if(px>tx1)tx1=px;if(py>ty1)ty1=py;}
          sh0=Math.imul(sh0^0x5b5b5b5b,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+0x5b5b5b5b|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          F64[0]=projectNum?((px|0)===px||((px<0?-px:px)<1e6&&Math.round(px*1e6)/1e6===px)?(px||0):(projectNum(px)||0)):px;
          let u=U32[0];sh0=Math.imul(sh0^u,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+u|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          u=U32[1];sh0=Math.imul(sh0^u,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+u|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          F64[0]=projectNum?((py|0)===py||((py<0?-py:py)<1e6&&Math.round(py*1e6)/1e6===py)?(py||0):(projectNum(py)||0)):py;
          u=U32[0];sh0=Math.imul(sh0^u,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+u|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          u=U32[1];sh0=Math.imul(sh0^u,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+u|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          sh0=Math.imul(sh0^0x5d5d5d5d,0x9e3779b1);sh0^=sh0>>>15;sh1=Math.imul(sh1+0x5d5d5d5d|0,0x85ebca6b);sh1=sh1<<13|sh1>>>19;
          if(!mirrored){
            F64[0]=px;u=U32[0];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            u=U32[1];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            F64[0]=py;u=U32[0];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
            u=U32[1];ca=Math.imul(ca^u,0x9e3779b1);ca^=ca>>>15;cb=Math.imul(cb+u|0,0x85ebca6b);cb=cb<<13|cb>>>19;
          }
        }
        if(fast){
          h0=Math.imul(sh0^0x5d5d5d5d,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(sh1+0x5d5d5d5d|0,0x85ebca6b);h1=h1<<13|h1>>>19;
          if(kind!=="polygon"&&!i.arc)hasTrackBox=true;
          if(!mirrored){
            const bu=cb>>>0;F64[0]=((ca^bu>>>21)>>>0)*2097152+(bu&2097151);
            const low=U32[0],high=U32[1];
            a=Math.imul(a^~fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
            b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
          }
        }else{
          h.reset([h0,h1]);h.value(x);h0=h.w0()|0;h1=h.w1()|0;
          if(!mirrored){
            F64[0]=contentWord(x);const low=U32[0],high=U32[1];
            a=Math.imul(a^~fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
            b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
          }
        }
      }else{
        if(fk===POINTS_FIELD)ptsOpt=x;
        if(x===true||x===false||x===null){const tag=x===true?1:x===false?2:3;h0=Math.imul(h0^tag,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+tag|0,0x85ebca6b);h1=h1<<13|h1>>>19;}
        else{h.reset([h0,h1]);h.value(x);h0=h.w0()|0;h1=h.w1()|0;}
        if(!mirrored){
          F64[0]=x===null?2:t==="object"?contentWord(x):+x;const low=U32[0],high=U32[1];
          a=Math.imul(a^~fk,A);a=Math.imul(a^low,A);a=Math.imul(a^high,A);a^=a>>>15;
          b=Math.imul(b^high,B);b^=b>>>13;b=Math.imul(b^low,B);b^=b>>>15;
        }
      }
    }
    if(!i.fill&&i.arc?.kind==="arc"&&Waffle.pathArc(i)){h.reset([h0,h1]);h.value(ARC_STAMP);h0=h.w0()|0;h1=h.w1()|0;}
    if(fpw){
      let u=fpw[0];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
      u=fpw[1];h0=Math.imul(h0^u,0x9e3779b1);h0^=h0>>>15;h1=Math.imul(h1+u|0,0x85ebca6b);h1=h1<<13|h1>>>19;
    }
    ROW_OUT.w0=h0>>>0;ROW_OUT.w1=h1>>>0;ROW_OUT.word=(a>>>0)*2097152+((b>>>0)&2097151);
    if(hasTrackBox){
      if(tx0===Infinity){ROW_OUT.b0=Infinity;ROW_OUT.b1=Infinity;ROW_OUT.b2=-Infinity;ROW_OUT.b3=-Infinity;}
      else{const m=(+i.width||0)/2;ROW_OUT.b0=tx0-m;ROW_OUT.b1=ty0-m;ROW_OUT.b2=tx1+m;ROW_OUT.b3=ty1+m;}
    }else if((kind==="via"||kind==="pad")&&ptsOpt===undefined&&!i.backdrill&&!i.padStack&&!i.poly){
      const s=Math.max(+i.w||0,+i.h||0,+i.diameter||0,+i.drill||0,+i.slotLength||0)*.75+.1,ix=+i.x||0,iy=+i.y||0;
      ROW_OUT.b0=ix-s;ROW_OUT.b1=iy-s;ROW_OUT.b2=ix+s;ROW_OUT.b3=iy+s;
    }else{const box=itemBox(i,defs,fp,np,ptsOpt);ROW_OUT.b0=box[0];ROW_OUT.b1=box[1];ROW_OUT.b2=box[2];ROW_OUT.b3=box[3];}
  }
  // Plain non-generator inner loop for rowBasisSteps so V8 compiles the 25k-item scan without
  // generator frame overhead, fusing field hashing, rowWord, and track bounds into one pass.
  function hashRowSlice(start,end,held,marked,items,defs,fps,fpHoles,mirrored,sigs,certified,named,h,boxes,layerOf,words,holes,projectPrecision,weak){
    const packed=globalThis.WafflePackedBoard,isPackedFn=packed.is,plainFn=packed.plain;
    const projectNum=projectPrecision&&globalThis.Waffle?.projectNumber||null;
    let unreported=false;
    for(let q=start;q<end;q++){
      const k=held?marked[q]:q,row=items[k];
      let entry=mirrored?.get(row);
      if(!entry){
        const isPacked=isPackedFn(row);
        const i=isPacked?plainFn(row):row,kind=i.kind;
        const fp=kind==="part"?partFp(defs,i):null;
        const fpw=kind==="part"?fpWords(fps,defs,i,projectPrecision,weak,fp):null,old=mirrored?null:sigs.rows.get(row);
        // Ordinary editor rows can be mutated in place; mirror rows are replaced by journal messages.
        if(old&&(certified?.(i)&&(fpw?fpw[0]:0)===old.f0&&(fpw?fpw[1]:0)===old.f1||sigValid(old,i,fpw)))entry=old;
        else{
          const np=isPacked?flatPoints(row,FLAT):-1;
          const count=collectGeometryFields(i,np>=0);
          if(weak)hashRowWeak(i,defs,fp,fpw,np,count,mirrored,h);
          else hashRowV6(i,defs,fp,fpw,np,count,mirrored,h,projectNum);
          FIELD_VAL.fill(undefined,0,count);
          // Single-layer copper only reaches pours on its layer.
          const il=i.layer;
          const layer=(kind==="track"||kind==="graphic"||kind==="label")&&!i.keepout&&il&&(il==="Top"||il==="Bottom"||COPPER.test(il))?il:null;
          const {b0,b1,b2,b3,w0,w1,word}=ROW_OUT;
          if(mirrored){entry={b0,b1,b2,b3,layer,w0,w1};mirrored.set(row,entry);}
          else{
            entry={word,f0:fpw?fpw[0]:0,f1:fpw?fpw[1]:0,b0,b1,b2,b3,layer,w0,w1};
            sigs.rows.set(row,entry);if(named&&!named.has(i.id))unreported=true;
          }
          const own=signedHoles(i,defs,fp,fpHoles);if(own)entry.holes=own;
        }
      }
      const o=4*k;
      boxes[o]=entry.b0;boxes[o+1]=entry.b1;boxes[o+2]=entry.b2;boxes[o+3]=entry.b3;
      layerOf[k]=entry.layer;words[2*k]=entry.w0;words[2*k+1]=entry.w1;
      if(entry.holes)holes.set(k,entry.holes);else holes.delete(k);
    }
    return unreported;
  }
  function* rowBasisSteps(doc,defs,options,chunk){
    const list=polygons(doc),basis=[];if(!list.length)return basis;
    // A signature sums each pour's rows. Those of earlier builds are read only to verify copper saved with them
    // (options.signatureVersion): version 5 mixed with foldWord5, version 4 hashed its rows in order.
    const version=options.signatureVersion||SIGNATURE_VERSION,projectPrecision=true,weak=version<6;
    const sigs=weak?itemSigs5:itemSigs,mirrored=!weak?options.mirrorSignatures??mirrorBoards.get(doc)??null:options.sourceInputs||options.area||options.keepSigs?null:new WeakMap();
    // A board mirror keeps the rows' table between passes (with what it signed, options.area.basis):
    // the rows, their boxes, words and layers, the page boxes. While the holder says the list is the
    // one it was but for rows replaced where they were (area.order, a stamp it changes when a row
    // is added, removed or moved in the list; area.position(id), a row's place in doc.items), a pass
    // reads the changed rows alone into it instead of every row of the board.
    const mine=mirrored&&options.area?.basis&&options.area.order!=null&&typeof options.area.position==="function"?options.area:null;
    const table=mine?.basis.get(SIGNED_ROWS);
    let held=table&&table.order===mine.order&&table.count===doc.items.length&&mine.narrowed&&mine.changedItems instanceof Set?table:null;
    // The rows that changed, by their place in the table. A row that enters or leaves the table (a
    // polygon made a cutout) makes it another list: it is built again.
    const marked=[],rowsNow=[];
    if(held)for(const id of mine.changedItems){
      const at=mine.position(id);if(at==null)continue;
      const row=doc.items[at],k=held.at[at];
      if((k>=0)!==(row.kind!=="netlabel"&&!(row.kind==="polygon"&&!row.cutout))){held=null;break;}
      if(k>=0){marked.push(k);rowsNow.push(row);}
    }
    // What the changed rows were in the table (they are taken out of the sums that are kept): the row,
    // its box, its two words and its layer.
    const oldRows=held&&version>4?marked.map(k=>held.items[k]):null,oldVals=oldRows?new Float64Array(6*marked.length):null,oldLayers=oldRows?new Array(marked.length):null;
    if(oldRows)for(let q=0;q<marked.length;q++){const k=marked[q];for(let c=0;c<4;c++)oldVals[6*q+c]=held.boxes[4*k+c];oldVals[6*q+4]=held.words[2*k];oldVals[6*q+5]=held.words[2*k+1];oldLayers[q]=held.layerOf[k];}
    // gen: a stamp of the table's rows, moved each time a pass writes them (a pass may stop before it
    // signs; sums kept against an earlier stamp are not taken apart by difference).
    const genBefore=held?held.gen||0:0;
    if(held){held.gen=genBefore+1;for(let q=0;q<marked.length;q++)held.items[marked[q]]=rowsNow[q];}
    const shared=mirrored&&!held&&!mine&&options.sharedTable;
    const reuseShared=!!(shared&&shared.doc===doc&&shared.version===version&&shared.items);
    const items=reuseShared?shared.items:held?held.items:(doc.items||[]).filter(i=>{const {kind}=i;return kind!=="netlabel"&&!(kind==="polygon"&&!i.cutout);});
    // The words of each footprint: read in this pass, but for the ones the editor's kept signing
    // hands over (keptSigning: footprints of the project's own library, whose every change the
    // journal counts).
    const fps=options.area?.footprints||new Map();
    const boxes=reuseShared?shared.boxes:held?held.boxes:new Float64Array(items.length*4),words=reuseShared?shared.words:held?held.words:new Uint32Array(items.length*2),layerOf=reuseShared?shared.layerOf:held?held.layerOf:new Array(items.length);
    // The drills an earlier pour may have read otherwise (signedHoles), by the place of the row that brings them.
    const holes=reuseShared?shared.holes:held?held.holes:new Map();
    if(options.keepItemHashes)options.keepItemHashes({items,boxes});
    // An item the undo journal certifies unchanged since this board's last pass keeps its entry
    // without a field check (its footprint words are still compared), so Undo and Redo after a small
    // edit check only what they changed. Whatever the journal cannot vouch for is checked as before
    // (journalCovers: the journal vouches only for committed boards of the project it records).
    const J=!mirrored&&Array.isArray(doc.items)&&journalCovers(doc)?journalOf():null,cert=J&&sigs.certs.get(doc);
    const now=J?.recordedChanges?.(doc)?.seq,since=cert&&cert.items===doc.items&&now!=null?J.recordedChanges(doc,cert.seq,4096):null;
    const certified=since?.ids?i=>!since.ids.has(i.id):null;
    // The editor's kept signing (keptSigning) goes by what the journal says changed. An item it did
    // not name whose entry no longer holds (a built-in footprint edited in place, a field written
    // outside an edit) is a change nobody reported: this pass then reads every polygon.
    const named=!mirrored&&options.area?.narrowed&&options.area.changedItems instanceof Set?options.area.changedItems:null;
    let unreported=false;
    // A kept table reads its changed rows; the others are as they were.
    if(!reuseShared){
      const total=held?marked.length:items.length,rowHasher=fastHasher(projectPrecision,null,weak),fpHoles=new Map();
      for(let start=0;start<total;start+=chunk){
        if(start)yield;
        if(hashRowSlice(start,Math.min(total,start+chunk),held,marked,items,defs,fps,fpHoles,mirrored,sigs,certified,named,rowHasher,boxes,layerOf,words,holes,projectPrecision,weak))unreported=true;
      }
    }
    if(J&&now!=null&&now===J.recordedChanges?.(doc)?.seq)sigs.certs.set(doc,{seq:now,items:doc.items});
    // A pass the journal does not cover (a board in a drag) writes entries of items as they are now. The drag may
    // end with nothing recorded, so the next pass checks every entry instead of taking the journal's word.
    else if(!J&&!mirrored)sigs.certs.delete(doc);
    const paged=list.length>=8&&items.length>=128,pageSize=paged?16:items.length;
    let pages=null;
    if(reuseShared&&shared.pageSize===pageSize)pages=shared.pages;
    else if(paged&&held?.pages&&held.pageSize===pageSize){
      // The pages of the changed rows are bounded again.
      pages=held.pages;
      for(const k of marked){
        const start=k-k%pageSize,end=Math.min(items.length,start+pageSize);
        let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        for(let j=4*start;j<4*end;j+=4){x0=Math.min(x0,boxes[j]);y0=Math.min(y0,boxes[j+1]);x1=Math.max(x1,boxes[j+2]);y1=Math.max(y1,boxes[j+3]);}
        const o=4*(start/pageSize);pages[o]=x0;pages[o+1]=y0;pages[o+2]=x1;pages[o+3]=y1;
      }
    }else if(paged)pages=yield* signaturePages(boxes,items.length,pageSize,chunk);
    if(shared&&!reuseShared)Object.assign(shared,{doc,version,items,boxes,words,layerOf,holes,pages,pageSize});
    if(mine&&!held){
      // at: each row's place in the table by its place in doc.items (-1: not a row of the table).
      const at=new Int32Array(doc.items.length).fill(-1);
      for(let k=0,j=0;k<items.length;k++){while(doc.items[j]!==items[k])j++;at[j]=k;}
      mine.basis.set(SIGNED_ROWS,{order:mine.order,count:doc.items.length,items,boxes,words,layerOf,holes,pages,pageSize,at,changedAt:new Uint8Array(items.length),marks:[],gen:0});
    }else if(held){held.pages=pages;held.pageSize=pageSize;}
    const rules=pourRules(doc,options);
    const base=fastHasher(projectPrecision,null,weak);base.value(doc.outline||null);{const ch=globalThis.WaffleBoardShape?.holes?.(doc);if(ch?.length)base.value(ch);}base.value(rules);WafflePCBPours.signScopeLayers(v=>base.value(v),rules);
    const reach=options.ruleReach;
    if(reach.override!=null)base.value(["clearance",reach.override]);
    scopeDependencies(base,doc,rules,options,defs,true);
    // (A board's source stamp, and a signature of an earlier build, trace them all: options.traced.)
    const byRow=version>4&&!options.sourceInputs&&!options.traced&&rowScopes(rules);
    const queryClearance=!byRow&&needsScopeTrace(rules,"clearance")&&!finite(options.clearance)&&!options.clearanceFor;
    const common=base.words(),connectRules=projectPrecision&&hasConnectRules(rules),autoRules=projectPrecision&&hasConnectRules(rules,"auto");
    // Older fills could use a native rule list's serialized mirror after a scoped miss.
    // Only invalidate inherited fills whose old fallback could differ from the normal gap.
    const R=globalThis.WaffleRules;
    const changedFallback=R&&Array.isArray(rules?.list)&&
      [rules.defaults?.clearance,...Object.values(rules.nets||{}).map(r=>r?.clearance)].some(gap=>finite(gap)&&gap!==.2)&&
      !activeCopperRules(rules,"clearance").some(r=>R.kit.allScope(r.scope)&&R.kit.allScope(r.scope2));
    let connect=options.connect;
    // A board mirror keeps what it signed (options.area.basis, by polygon). When the rules kit has
    // named every row this change touched beyond the edited ones (area.narrowed: they are all in
    // area.changedItems), a row outside that set reads through the rules as it did, so:
    //  - a polygon with the same settings and rules, the same nearby rows in the same order and none
    //    of them changed keeps its words;
    //  - otherwise each nearby row that did not change keeps the connect decisions and the scoped
    //    clearance gaps it gave, and only the changed rows are read through the rules again.
    // Automatic connect styles read the rest of a net, so those polygons are always read in full.
    const kept=options.area?.basis||null,changedIds=kept&&!unreported&&options.area.narrowed&&options.area.changedItems instanceof Set?options.area.changedItems:null;
    const changedRow=changedIds?.size?row=>changedIds.has(row.id):null,tally=options.area?.stats||null;
    let changedAt=null;
    if(changedRow&&held){
      // The kept table marks its changed rows in place, and clears the marks of the pass before.
      changedAt=held.changedAt;
      for(const k of held.marks)changedAt[k]=0;
      for(const k of marked)changedAt[k]=1;
      held.marks=marked;
    }else if(changedRow){changedAt=new Uint8Array(items.length);for(let k=0;k<items.length;k++)if(changedIds.has(items[k].id))changedAt[k]=1;}
    else if(held){for(const k of held.marks)held.changedAt[k]=0;held.marks=[];}
    // Where the changed rows were and are (area.rowBoxes: the mirror recorded the box of every edited
    // row before and after, in area.dirtyBoxes; a row the rules kit added did not move, so its box
    // now is its box then). A polygon whose signature area none of these boxes meets has the nearby
    // rows it had, in the same order and unchanged, so its words stand without reading its rows.
    let dirty=null;
    if(changedIds&&options.area.rowBoxes&&Array.isArray(options.area.dirtyBoxes)){
      dirty=options.area.dirtyBoxes.slice();
      if(changedAt&&held)for(const k of marked)dirty.push([boxes[4*k],boxes[4*k+1],boxes[4*k+2],boxes[4*k+3]]);
      else if(changedAt)for(let k=0;k<items.length;k++)if(changedAt[k])dirty.push([boxes[4*k],boxes[4*k+1],boxes[4*k+2],boxes[4*k+3]]);
    }
    Object.assign(basis,{version,changed:changedIds,items,boxes,holes,measured:WafflePCBPours.measuredCopper(rules),byRow});
    // What a word of a pour's signature may say of it: where it ends for another reason than its outline, by the settings
    // it is filled with (s: edged), and whether a hole in its area may keep the rule's hole cell beside its own clearance.
    const cutouts=boardCutouts(doc),split=splitBoard(doc),beside=/** @type {any} */(basis).beside=new Set(),ends=/** @type {any} */(basis).ends=new Map(),holed=/** @type {any} */(basis).holed=new Set();
    const noteEnds=(p,s,area)=>{
      if(cutoutBeside(doc,s,cutouts))beside.add(p.id);if(split)ends.set(p.id,signedEnds(layerEnds(doc,defs,s)));
      // (With this much board clearance an earlier build signed holes that it did not look far enough to cut around.)
      if(keepsHoleCell(s,reach)&&(s.boardClearance+s.arcApproximation>=1||[...holes.values()].some(own=>own.some(q=>q.bare&&!q.part&&!missesSignatureArea(q.box,0,area)))))holed.add(p.id);
    };
    if(version>4)return yield* sumBasisSteps({version,doc,defs,options,list,basis,noteEnds,items,boxes,words,layerOf,pages,pageSize,reach,common,connectRules,autoRules,queryClearance,changedFallback,
      connect,kept,changedIds,changedRow,changedAt,dirty,held,marked,oldRows,oldVals,oldLayers,tally,chunk,genBefore,table:mine?.basis.get(SIGNED_ROWS)||null});
    for(const p of list){
      const own=settings(p),s=edged(own,p,doc,defs,options),h=fastHasher(projectPrecision,null,weak),area=signatureArea(own,reach);
      const targets=projectPrecision&&variableConnections(s,connectRules)?[]:null;
      const nearby=queryClearance&&replacingClearance(s)==null?[]:null;
      h.mix(version);h.mix(common[0]);h.mix(common[1]);
      if(changedFallback&&replacingClearance(s)==null&&!finite(options.clearance)&&!options.clearanceFor)h.value("native clearance fallback");
      const {id,...rest}=s;h.value(rest);if(s.clearanceMode)h.value(reach.minimum);noteEnds(p,s,area);
      for(let start=0,page=0;start<items.length;start+=pageSize,page+=4){
        if(pages&&missesSignatureArea(pages,page,area))continue;
        const end=Math.min(start+pageSize,items.length);
        for(let k=start;k<end;k++){
          if(missesSignatureArea(boxes,4*k,area)||(layerOf[k]&&layerOf[k]!==p.layer))continue;
          h.mix(words[2*k]);h.mix(words[2*k+1]);
          if(nearby)nearby.push(items[k]);
          if(targets&&(items[k].kind==="part"||items[k].kind==="pad"||items[k].kind==="via"))targets.push(items[k]);
        }
      }
      // A transistor elsewhere on the net, copper thickness or a component-scoped rule can
      // change a local pad's connection. Fingerprint the copper-making decisions, not labels.
      if(targets?.length){
        connect||=connectContext(doc,defs,options);
        connectTargets(doc,defs,s,o=>{
          if(o.bare)return; // (signHoleSteps)
          const d=connect.decide(o);h.value(d.key);h.value(d.style);
          if(d.style==="relief")h.value([d.spokeWidth,d.entries,d.angle,d.airGap]);
        },targets,options.byLayer.memo);
      }
      // A typed clearance scope can read comments, custom fields, or geometry
      // elsewhere on the board. Sign the gaps the physical solver selected for
      // this polygon. The trace skips clipping, hatching and integer tasks.
      let regionGap;
      if(nearby){
        connect||=connectContext(doc,defs,options);
        h.value("scoped-clearance");
        yield* prepareSteps(doc,defs,p,{...options,connect,items:nearby,noGlobals:true,arcs:false,asBefore:BEFORE_HOLES,
          slices:chunk!==Infinity,stats:{},traceClearance:gap=>h.value(gap)});
        regionGap=clearanceFor(doc,s,{...options,connect,defs,owner:p});
      }
      basis.push({p,net:s.net,necks:removesNecks(s),area,words:h.words(),regionGap});
      if(chunk!==Infinity)yield;
    }
    return basis;
  }
  // ---- Versions 5 and 6: a pour's signature is its head (version, board inputs, its settings) and three sums
  // over rows, so a refill pays for the rows that changed, not every row near the pour:
  //   A  the rows in its signature area on its layer: each row's two content words mixed to 53 bits;
  //   D  (connect rules or automatic styles) each such pad, via or part's connect decisions;
  //   G  (scoped clearance) the clearance gaps each such row is given.
  // A sum is the number of its rows and two exact integer sums (each row's 53 bits split at 2^26),
  // the same whichever order the rows come in (the copper is too: finish orders each island's links).
  // A board mirror keeps each pour's sums (options.area.basis, by polygon): with its row table kept,
  // a pass takes the changed rows' old terms out and puts their new ones in; otherwise it sums the
  // rows again and reads through the rules only the rows whose terms it does not hold (D and G are
  // kept by row). A pour whose signature area no changed row reaches keeps its words.
  const SUM_SPLIT=67108864;
  function rowTerm(w0,w1){
    let a=Math.imul(w0^0x9e3779b9,0x85ebca6b);a^=a>>>13;a=Math.imul(a^w1,0xc2b2ae35);a^=a>>>16;
    let b=Math.imul(w1^0x7f4a7c15,0xcc9e2d51);b=b<<15|b>>>17;b=Math.imul(b^w0,0x1b873593);b^=b>>>15;b=Math.imul(b^a,0x85ebca6b);b^=b>>>13;
    return (a>>>0)*2097152+((b>>>0)>>>11);
  }
  // The term of the words h.record gave for one row's values.
  const TERM=new Int32Array(2);
  function wordsTerm(M){TERM[0]=0x811c9dc5^M.length;TERM[1]=0x9e3779b9;for(let i=0;i<M.length;i++)foldWord(TERM,M[i]);return rowTerm(TERM[0],TERM[1]);}
  function wordsTerm5(M){
    let a=0x811c9dc5^M.length,b=0x9e3779b9;
    for(let i=0;i<M.length;i++){const x=M[i];a=Math.imul(a^x,16777619);b=Math.imul((b<<5|b>>>27)^x,0x9e3779b1);}
    return rowTerm(a,b);
  }
  // The term of a value, the same in every version, for the signatures of earlier builds hold such terms. One of its two
  // words is turned at each step, so a change of the top bits of two numbers does not cancel out in it as in foldWord5.
  function termOf(v,h=fastHasher()){const words=[];h.record(v,words);return wordsTerm5(words);}
  const sumOf=()=>({n:0,lo:0,hi:0});
  function sumAdd(S,x,sign){const lo=x%SUM_SPLIT;S.n+=sign;S.lo+=sign*lo;S.hi+=sign*((x-lo)/SUM_SPLIT);}
  function sumMix(h,tag,S){h.mix(tag);h.mix(S.n|0);h.mix(S.lo>>>0);h.mix(Math.floor(S.lo/4294967296)|0);h.mix(S.hi>>>0);h.mix(Math.floor(S.hi/4294967296)|0);}
  // Terms of rows by their values: compute(rows, emit) emits (row, value) for some of `rows`; each row's
  // values, in the order emitted, give its term (rows that emit nothing have none).
  function* rowTerms(h,rows,compute){
    const words=new Map();
    if(rows.length)yield* compute(rows,(row,value)=>{let w=words.get(row);if(!w)words.set(row,w=[]);h.record(value,w);});
    const out=new Map();for(const [row,w] of words)out.set(row,h.term(w));
    return out;
  }
  // A pour's kept row terms (its connect decisions D, its scoped gaps G): {rows, terms, extra}, the rows
  // of its area that were read, in the order read, and each one's term, NO_TERM where the row gave
  // nothing (a pad of another net, a row the rules give no gap). Kept, such a row is not read through
  // the rules again: those are most of the rows near a pour on a large board. Two plain arrays, not
  // a Map (a Map entry and its heap number cost several times as much a row).
  // extra: terms the rules gave rows not in the list read (a Map, made only if there are any); they
  // are summed in the pass that read them.
  const NO_TERM=-1;
  // keptTerms: such a list brought to `rows`: a row `old` holds and `dirty` does not name keeps its
  // term (found in its place while the two lists agree, else by a map made for this pass), the others
  // are read (compute). Returns {terms, S}.
  function* keptTerms(h,rows,dirty,old,compute){
    const n=rows.length,terms=[],S=sumOf(),need=[],at=[];
    let index=null;
    for(let j=0;j<n;j++){
      const row=rows[j];let x;
      if(old&&!(dirty&&dirty(row))){
        if(old.rows[j]===row)x=old.terms[j];
        else{
          if(!index){index=new Map();for(let i=0;i<old.rows.length;i++)index.set(old.rows[i],i);}
          const i=index.get(row);if(i!==undefined)x=old.terms[i];
        }
      }
      if(x===undefined){need.push(row);at.push(j);terms.push(NO_TERM);}
      else{terms.push(x);if(x!==NO_TERM)sumAdd(S,x,1);}
    }
    let extra=null;
    if(need.length){
      const got=yield* rowTerms(h,need,compute);
      for(let q=0;q<need.length;q++){const x=got.get(need[q]);if(x!==undefined){terms[at[q]]=x;got.delete(need[q]);sumAdd(S,x,1);}}
      for(const [row,x] of got){(extra||=new Map()).set(row,x);sumAdd(S,x,1);}
    }
    return {terms:{rows,terms,extra},S};
  }
  function sumAreaSlice(start,end,items,boxes,words,layerOf,pages,pageSize,layer,ax0,ay0,ax1,ay1,targets,nearby,A,T,N){
    let an=0,alo=0,ahi=0;
    for(let s=start,page=4*(start/pageSize);s<end;s+=pageSize,page+=4){
      if(pages&&(pages[page]>ax1||pages[page+2]<ax0||pages[page+1]>ay1||pages[page+3]<ay0))continue;
      const stop=s+pageSize<end?s+pageSize:end;
      for(let k=s;k<stop;k++){
        const o=4*k;
        if(boxes[o]>ax1||boxes[o+2]<ax0||boxes[o+1]>ay1||boxes[o+3]<ay0)continue;
        const l=layerOf[k];
        if(l&&l!==layer)continue;
        const w0=words[2*k],w1=words[2*k+1];
        let a=Math.imul(w0^0x9e3779b9,0x85ebca6b);a^=a>>>13;a=Math.imul(a^w1,0xc2b2ae35);a^=a>>>16;
        let b=Math.imul(w1^0x7f4a7c15,0xcc9e2d51);b=b<<15|b>>>17;b=Math.imul(b^w0,0x1b873593);b^=b>>>15;b=Math.imul(b^a,0x85ebca6b);b^=b>>>13;
        an++;
        alo+=(a&31)*2097152+(b>>>11);
        ahi+=a>>>5;
        if(targets){const row=items[k],kind=row.kind;if(kind==="part"||kind==="pad"||kind==="via")T.push(row);}
        if(nearby)N.push(items[k]);
      }
    }
    A.n+=an;A.lo+=alo;A.hi+=ahi;
  }
  function* sumBasisSteps(c){
    const {version,doc,defs,options,list,basis,noteEnds,items,boxes,words,layerOf,pages,pageSize,reach,common,connectRules,autoRules,queryClearance,changedFallback,kept,changedIds,changedRow,changedAt,dirty,held,marked,oldRows,oldVals,oldLayers,tally,chunk,genBefore,table}=c;
    let connect=c.connect;
    const targetKind=row=>row.kind==="part"||row.kind==="pad"||row.kind==="via";
    // A rule that fails for the copper near one pour takes that pour's signature alone: the pour asks it too, and fails.
    for(const p of list)try{yield* sign(p);}
    catch(e){if(!(e instanceof RuleError))throw e;kept?.delete(p.id);basis.push({p,words:null});}
    return basis;
    function* sign(p){
      const own=settings(p),s=edged(own,p,doc,defs,options),area=signatureArea(own,reach);
      const targets=!!variableConnections(s,connectRules),nearby=!!(queryClearance&&(replacingClearance(s)==null||keepsHoleCell(s,reach)));
      const h=fastHasher(true,null,version<6);
      h.mix(version);h.mix(common[0]);h.mix(common[1]);
      if(changedFallback&&replacingClearance(s)==null&&!finite(options.clearance)&&!options.clearanceFor)h.value("native clearance fallback");
      const {id,...rest}=s;h.value(rest);if(s.clearanceMode)h.value(reach.minimum);noteEnds(p,s,area);
      const head=h.words(),auto=autoConnections(s,autoRules);
      const rec=kept&&!auto?kept.get(p.id):null,same=!!rec&&rec.v===5&&rec.h0===head[0]&&rec.h1===head[1]&&!!changedIds&&!changedIds.has(p.id);
      let regionGap;
      if(nearby){connect||=connectContext(doc,defs,options);regionGap=clearanceFor(doc,s,{...options,connect,defs,owner:p});}
      // No changed row reaches the pour: its words stand.
      if(same&&dirty&&dirty.every(b=>missesSignatureArea(b,0,area))){
        // (its sums hold for the table as this pass left it: no row of its area changed)
        rec.table=table;rec.gen=table?table.gen:0;
        basis.push({p,net:s.net,necks:removesNecks(s),area,words:rec.words,regionGap});
        if(tally)tally.stood++;
        if(chunk!==Infinity)yield;
        return;
      }
      const decide=connect=>function*(rows,emit){connectTargets(doc,defs,s,o=>{
        if(o.bare)return; // (signHoleSteps)
        const d=connect.decide(o);emit(o.parent||o.pad,d.key);emit(o.parent||o.pad,d.style);
        if(d.style==="relief")emit(o.parent||o.pad,[d.spokeWidth,d.entries,d.angle,d.airGap]);
      },rows,options.byLayer.memo);};
      if(targets||nearby)connect||=connectContext(doc,defs,options);
      const gaps=gapsOf(doc,defs,p,{...options,connect,asBefore:BEFORE_HOLES},chunk);
      let A,D=null,G=null,Dt=null,Gt=null,R=null;
      if(same&&held&&oldRows&&rec.table===held&&rec.gen===genBefore){
        // The kept table: the changed rows' old terms out, their new terms in. The new terms are read
        // first; the kept sums are then written in one step (a pass stopped while reading writes none).
        const dNew=[],gNew=[];
        for(let q=0;q<marked.length;q++){
          const k=marked[q];
          if(!missesSignatureArea(boxes,4*k,area)&&(!layerOf[k]||layerOf[k]===p.layer)){
            if(targets&&rec.Dt&&targetKind(items[k]))dNew.push(items[k]);
            if(nearby&&rec.Gt)gNew.push(items[k]);
          }
        }
        const dTerms=dNew.length?yield* rowTerms(h,dNew,decide(connect)):null,gTerms=gNew.length?yield* rowTerms(h,gNew,gaps):null;
        R=rec;A=R.A;D=targets?R.D:null;G=nearby?R.G:null;Dt=targets?R.Dt:null;Gt=nearby?R.Gt:null;
        // A changed row's old term out of a kept list and its new one in: in its old place, else at the
        // end (the next pass that reads the area finds it by a map), or the place taken out. A term for
        // a row not in the list goes in extra, replacing what that held for it.
        const swap=(L,S,was,row,got)=>{
          const j=was?L.rows.indexOf(was):-1;
          if(j>=0&&L.terms[j]!==NO_TERM)sumAdd(S,L.terms[j],-1);
          else if(j<0&&was&&L.extra?.has(was)){sumAdd(S,L.extra.get(was),-1);L.extra.delete(was);}
          if(!row){if(j>=0){L.rows.splice(j,1);L.terms.splice(j,1);}return;}
          const x=got?.get(row)??NO_TERM;
          if(x!==NO_TERM){got.delete(row);sumAdd(S,x,1);}
          if(j>=0){L.rows[j]=row;L.terms[j]=x;}else{L.rows.push(row);L.terms.push(x);}
        };
        const others=(L,S,got)=>{
          if(got)for(const [row,x] of got){const e=L.extra||=new Map(),y=e.get(row);if(y!==undefined)sumAdd(S,y,-1);e.set(row,x);sumAdd(S,x,1);}
        };
        for(let q=0;q<marked.length;q++){
          const k=marked[q],o=6*q,was=oldRows[q],row=items[k];
          const wasIn=!missesSignatureArea(oldVals,o,area)&&(!oldLayers[q]||oldLayers[q]===p.layer);
          const nowIn=!missesSignatureArea(boxes,4*k,area)&&(!layerOf[k]||layerOf[k]===p.layer);
          if(wasIn)sumAdd(A,rowTerm(oldVals[o+4],oldVals[o+5]),-1);
          if(nowIn)sumAdd(A,rowTerm(words[2*k],words[2*k+1]),1);
          if(Dt)swap(Dt,D,wasIn?was:null,nowIn&&targetKind(row)?row:null,dTerms);
          if(Gt)swap(Gt,G,wasIn?was:null,nowIn?row:null,gTerms);
        }
        if(Dt)others(Dt,D,dTerms);
        if(Gt)others(Gt,G,gTerms);
        if(tally)tally.summed=(tally.summed||0)+1;
      }else{
        // Every row of the area again; what the rules gave a row that did not change is kept.
        A=sumOf();const T=[],N=[];
        const step=chunk===Infinity?items.length:Math.max(pageSize,chunk-chunk%pageSize||pageSize);
        for(let start=0;start<items.length;start+=step){
          if(start)yield;
          sumAreaSlice(start,Math.min(items.length,start+step),items,boxes,words,layerOf,pages,pageSize,p.layer,area[0],area[1],area[2],area[3],targets,nearby,A,T,N);
        }
        const reuse=rec&&rec.v===5&&rec.h0===head[0]&&rec.h1===head[1]&&!(changedIds&&changedIds.has(p.id))?rec:null;
        if(targets){const r=yield* keptTerms(h,T,changedRow,reuse?.Dt,decide(connect));Dt=r.terms;D=r.S;}
        if(nearby){const r=yield* keptTerms(h,N,changedRow,reuse?.Gt,gaps);Gt=r.terms;G=r.S;}
        if(tally)tally.signed++;
      }
      const f=fastHasher(true,head,version<6);
      sumMix(f,0x41,A);
      if(D)sumMix(f,0x44,D);
      if(G){f.value("scoped-clearance");sumMix(f,0x47,G);}
      const signed=f.words();
      if(R){R.words=signed;R.gen=table?table.gen:0;}
      else if(kept&&!auto)kept.set(p.id,{v:5,h0:head[0],h1:head[1],A,D,G,Dt,Gt,words:signed,table,gen:table?table.gen:0});
      basis.push({p,net:s.net,necks:removesNecks(s),area,words:signed,regionGap});
      if(chunk!==Infinity)yield;
    }
  }
  // Remove Necks used to leave the necks of an island that lies in a convex hole of another island of
  // its pour. A pour that removes necks and has such an island says so in its signature, so its copper
  // from before reads stale; every other pour signs as it did. The answer is kept by the copper it was read from.
  let nestedCopper=new WeakMap();
  function nestedIslands(own){
    if(!(own?.length>1))return false;
    const keys=own.map(dataKey),seen=nestedCopper.get(own[0]);
    if(seen?.keys.length===keys.length&&keys.every((k,i)=>k===seen.keys[i]))return seen.nested;
    let nested=false;
    try{
      const grid=areaBoxGrid(own.map(r=>r.bounds));
      for(const r of own)eachRing(r,(k,b,held,j,read)=>{
        if(k&&!nested)areaVisit(grid,b,q=>{
          const c=own[q].bounds;if(nested||c[0]<b[0]||c[1]<b[1]||c[2]>b[2]||c[3]>b[3])return;
          const hole=read(),[x,y]=rings(own[q])[0];nested=convexHole(hole)&&CORE.pointInRing(x,y,hole)>0;
        });
      });
    }catch{nested=true;} // silent: probe. Copper that cannot be read is not vouched for: it reads stale.
    nestedCopper.set(own[0],{keys,nested});
    return nested;
  }
  // Whether a stored ring turns one way, but for corners up to about 10 nm deep (rounding).
  function convexHole(r){
    let way=0;
    for(let n=r.length,i=0,h=n-2;i<n;h=i,i+=2){
      const j=(i+2)%n,ax=r[i]-r[h],ay=r[i+1]-r[h+1],bx=r[j]-r[i],by=r[j+1]-r[i+1],turn=ax*by-ay*bx;
      if(Math.abs(turn)<=1e-5*(Math.hypot(ax,ay)+Math.hypot(bx,by)))continue;
      if(way*turn<0)return false;
      way=turn;
    }
    return true;
  }
  function* regionSignatureSteps(basis,regions,chunk=Infinity){
    const byPolygon=new Map(),earlier=layerRows(),out={};
    const artwork=artworkOf(regions);
    let sameNetByLN=null;
    if(regions)for(const r of regions)if(r.polygon!=null){
      let rows=byPolygon.get(r.polygon);if(!rows)byPolygon.set(r.polygon,rows=[]);rows.push(r);
      if(r.net&&r.layer&&Array.isArray(r.bounds)){
        const k=r.layer+"\u0000"+r.net;
        let list=(sameNetByLN||=new Map()).get(k);if(!list)sameNetByLN.set(k,list=[]);list.push(r);
      }
    }
    for(const {p,net,necks,area,words,regionGap,holes,bare,absent,ink} of basis){
      out[p.id]=null;
      if(!words)continue;
      const old=basis.version<6,h=fastHasher(true,words,old),areaKey=regions?area.join(","):null;
      // Only earlier copper on this layer that reaches the polygon enters the signature.
      const clears=(r,upstream)=>{
        if(regionGap)h.value(regionGap(r.net||"","poly",upstream));
        const w=regionWords(r,area,areaKey,old);h.mix(w[0]);h.mix(w[1]);
      };
      for(const r of clearedArtwork(p,net,artwork))if(reachesArea(r.bounds,area))clears(r,r);
      if(regions||regionGap)earlier.each(p.layer,regions&&area,({q,r})=>{
        if(net&&q.net===net)return;
        if(r)clears(r,q);else h.value(regionGap(q.net||"","poly",q));
      });
      // What this engine pours otherwise than an earlier build did says nothing of copper that came with the board
      // (source): it was not poured here, and stays current as it was.
      const stored=byPolygon.get(p.id);
      const here=!stored?.some(r=>r.source!==undefined);
      if(here&&net&&sameNetByLN&&settings(p).removeDeadCopper){
        const peers=sameNetByLN.get(p.layer+"\u0000"+net);
        if(peers?.length){
          const o=outlineOf(p),pb=o.length>=3?clipBox(boxOf(o.flatMap(q=>[+q[0],+q[1]])),TOUCH):null;
          if(pb){
            const hits=peers.filter(r=>r.polygon!==p.id&&reachesArea(r.bounds,pb));
            if(hits.length){
              h.value("same-net anchors");
              for(const r of hits){const w=regionWords(r,area,areaKey,old);h.mix(w[0]);h.mix(w[1]);}
            }
          }
        }
      }
      if(here&&necks&&nestedIslands(stored))h.value("necks of nested islands");
      // A pour used to keep no board clearance from a cutout outside the box it works in.
      if(here&&stored?.length&&basis.beside.has(p.id))h.value("clearance from cutouts beside the pour");
      // A pour's own clearance used to replace a rule's hole cell at an unplated or bare hole, and at one far outside.
      if(here&&stored?.length&&basis.holed.has(p.id))h.value("hole cell beside own clearance");
      // A pour that meets a region without its layer (it used to fill it): the regions it was cut by.
      const ends=basis.ends.get(p.id);
      if(ends){h.value("layer ends");h.value(ends);}
      if(here&&holes&&stored)sumMix(h,0x48,holes);
      if(here&&bare)sumMix(h,0x42,bare);
      if(here&&absent)sumMix(h,0x4c,absent);
      if(here&&ink)sumMix(h,0x49,ink);
      // Copper poured while a measured scope matched nothing signed as the right copper does (its digest says where
      // the scope reaches, not what the pour found in it), so such boards are filled once more.
      if(basis.measured&&regions&&!(stored?.length&&stored.every(r=>r.source!==undefined)))h.value("measured copper scopes");
      out[p.id]=(basis.version||SIGNATURE_VERSION)+":"+h.hex()+(basis.byRow?BY_ROW:"");
      if(!regions||byPolygon.has(p.id)){
        if(!regions)earlier.add(p.layer,{q:p});
        else for(const r of stored)earlier.add(p.layer,{q:p,r},r.bounds);
      }
      if(chunk!==Infinity)yield;
    }
    return out;
  }
  // ------------------------------------------------- exact reuse (incremental Repour All)
  // A pour's copper is a pure function of its task (the integer shapes and anchors prepare()
  // builds) plus what finish() reads (links, arcs, frame). Each pour keeps the last copper it
  // computed with two keys, and a repour hands that copper back instead of solving again:
  //  - input key (no prepare at all): the pour's settings, the board outline, holes, rules,
  //    stackup thickness and its net's power class are unchanged; the earlier copper it clears (the
  //    rings earlierRingsOf gives prepare(), by content) is the same; and since the entry was made, the
  //    undo store's change journal names no item that contributed to the pour, and none of the
  //    changed items contributes now (prepare() over just those items finds nothing). Needs the
  //    journal; without it (scripts, MCP, a gap) this key is skipped.
  //  - task key: prepare() ran and its task hashes the same (96 bits over every integer).
  // Both give byte-identical copper to a full serial repour (tests/repour-incremental.cjs).
  // Entries are kept per polygon id (bounded); regions are handed out by reference, and an entry is
  // used only while its regions' data, links, arcs and bounds are the same objects.
  const EntryRef=globalThis.WeakRef;
  // A board owns its entries, including the saved clearance closure. The shared
  // LRU only indexes them, so it cannot keep a board or its project alive.
  const REUSE={on:!!EntryRef,max:256,book:new Map(),byDocument:new WeakMap(),journal:null,inflight:new Map(),
    stats:{runs:0,pours:0,inputHits:0,taskHits:0,stage1Hits:0,solved:0,probed:0,joined:0,msSaved:0}};
  const reuseEntry=(doc,id)=>REUSE.byDocument.get(doc)?.get(id);
  function dropReuseEntry(id){
    const e=REUSE.book.get(id)?.deref();
    REUSE.book.delete(id);
    if(e)REUSE.byDocument.get(e.doc)?.delete(id);
    return e;
  }
  function* reuseEntries(){
    for(const [id,ref] of REUSE.book){const e=ref.deref();if(e)yield e;else REUSE.book.delete(id);}
  }
  function clearReuse(){REUSE.book.clear();REUSE.byDocument=new WeakMap();}
  // A board whose live pours refill on the live pour worker keeps its reuse state there (its area
  // sessions): here the book would only hold a second copy of every pour's preparation and stage-1
  // copper until the next Repour All on this thread. apply() lets go of the board's entries once a
  // run on this thread commits. Where this thread refills the live pours (no worker), the book is
  // their reuse state and stays.
  function releaseReuse(doc){
    const H=live.host;
    if(H?.doc?.()!==doc||!liveEnabled()||!canMirrorBoard(doc,H.project?.()))return;
    for(const id of [...REUSE.byDocument.get(doc)?.keys()||[]])dropReuseEntry(id);
  }
  const journalOf=()=>REUSE.journal||globalThis.WaffleJournal||null;
  function reuseRun(doc,defs,options,connect){
    if(!REUSE.on||options.reuse===false||options.keyed||options.items||typeof options.clearanceFor==="function")return null;
    options=heldRules(doc,options);
    const J=journalOf();let seq=null,outer=null;
    try{if(J?.changed){seq=J.changed(doc).seq;outer=J.outer?.()??null;}}catch{seq=null;}
    const h=fastHasher();
    h.value(doc.outline||null);
    try{const ch=globalThis.WaffleBoardShape?.holes?.(doc);h.value(ch?.length?ch:null);}catch{h.value("holes?");}
    const rules=pourRules(doc,options);h.value(rules);
    try{scopeDependencies(h,doc,rules,options,defs);}catch(e){if(!(e instanceof RuleError))throw e;return null;} // Nothing is known to stand.
    // A changed query operand can live outside this polygon's item journal unless the rules kit tracks it.
    // The prepared task still proves exact reuse after evaluating the rule.
    if(needsScopeTrace(rules)&&!narrowScopes(doc,defs,options.project,options))seq=null;
    // So can the field a text on copper shows, and a preference how it is lettered.
    const T=globalThis.WafflePCBText,shown=[];
    for(const i of doc.items||[])if(hasCopperText(i,doc,defs))shown.push(T?.inkKey(i,doc,copperProject(doc,options),defs,onCopper)??null);
    if(shown.length)h.value([T?.lettering(),shown]);
    h.value(finite(options.clearance)?options.clearance:null);h.value(options.arcs===false);
    REUSE.stats.runs++;
    return {doc,defs,options,connect,J,seq,outer,common:h.words(),changes:new Map()};
  }
  function reuseKey(rc,P){
    const h=fastHasher(),{id,...rest}=P;
    h.mix(rc.common[0]);h.mix(rc.common[1]);h.value(rest);
    if(splitBoard(rc.doc)){
      h.value(signedEnds(layerEnds(rc.doc,rc.defs,P)));
      // (No item changes when a region takes the layer from the holes in it.)
      const R=boardRegions(rc.doc,rc.defs)?.regions,layer=WaffleLayers.keyed(P.layer);
      if(R?.some(r=>!r.layers.has(layer)))h.value(R.map(r=>[r.points,r.layers.has(layer),r.layers.size]));
    }
    if(P.net&&rc.connect){
      h.value(rc.connect.power(P.net));h.value(rc.connect.currentOf(P.net));
      try{h.value(globalThis.WaffleStackup?.layerInfo?.(rc.doc,P.layer,rc.defs)?.thickness??null);}catch{h.value("stack?");}
    }
    return h.hex();
  }
  function intact(e){
    const R=e.regions;
    for(let k=0;k<R.length;k++){const r=R[k],s=e.saved[k];if(dataKey(r)!==s[0]||r.links!==s[1]||r.arcs!==s[2]||r.bounds!==s[3]||r.polygon!==e.id)return false;}
    return true;
  }
  // 96-bit hash of everything solve() and finish() read.
  function jobWords(job){const g=jobWordsSteps(job);let r=g.next();while(!r.done)r=g.next();return r.value;}
  // jobWords as steps: yields every `chunk` shapes (the pooled Repour All hashes in slices).
  function* jobWordsSteps(job,chunk=Infinity){
    let a=2166136261,b=5381,c=0x9e3779b9;
    const m=x=>{a=Math.imul(a^x,16777619);b=(Math.imul(b,33)^x)|0;c=Math.imul(c^(x>>>15|x<<17),0x85ebca6b)+0x632be59b|0;};
    const ints=r=>{m(r.length);for(let i=0;i<r.length;i++){const x=r[i];a=Math.imul(a^x,16777619);b=(Math.imul(b,33)^x)|0;c=Math.imul(c^(x>>>15|x<<17),0x85ebca6b)+0x632be59b|0;}};
    const num=v=>{F64[0]=v;m(U32[0]);m(U32[1]);};
    const t=job.task;
    m(t.shapes.length);let n=0;for(const s of t.shapes){if(++n%chunk===0)yield;m(s.cls);m(s.sign);ints(s.ring);if(s.tags)ints(s.tags);else m(-7);}
    m(t.K);m(t.hasBoard?1:0);m(t.removeDead?1:0);num(t.minArea);num(t.minSize);
    m(t.anchors.length);for(const r of t.anchors)ints(r);
    const q=fastHasher();q.value(job.links);q.value(job.P.id);q.value(job.layer);q.value(job.net||"");q.value(!!job.stats.hatchSkipped);
    const w=q.words();m(w[0]);m(w[1]);num(job.S);num(job.ox);num(job.oy);
    if(job.arcs){m(job.arcs.length);for(const v of job.arcs)num(v);}else m(-9);
    // Stage 2's island tests (two-stage pours): the anchors, dead copper, area and size limits.
    const f=job.final;
    if(f){m(f.removeDead?1:0);num(f.minArea);num(f.minSize);m(f.anchors.length);for(const r of f.anchors)ints(r);}else m(-11);
    // Remove Necks / Outlines Only on the final copper.
    const mo=f?.morph;
    if(mo){m(mo.mode);ints(mo.t);if(mo.u)ints(mo.u);else m(-13);m(mo.keep.length);for(const r of mo.keep)ints(r);}else m(-12);
    // Stage 3: the spokes set aside (each with its probe) and what can cut them.
    const sp=job.spokes;
    if(sp){m(sp.rings.length);for(const k of sp.rings){m(k.anchor);m(k.sign);ints(k.ring);}m(sp.env.length);for(const e of sp.env){m(e.cls);m(e.sign);ints(e.ring);}m(sp.hasBoard?1:0);
      sp.lands.forEach((r,k)=>{if(r){m(k);ints(r);}});m(-15);}else m(-14);
    return (a>>>0).toString(16)+"."+(b>>>0).toString(16)+"."+(c>>>0).toString(16);
  }
  function changesSince(rc,seq){
    let ch=rc.changes.get(seq);
    if(!ch){try{ch=rc.J.changed(rc.doc,seq);}catch{ch={ids:null};}rc.changes.set(seq,ch);}
    return ch;
  }
  // The entry of `p` when its stage-1 inputs are unchanged (input key), else null. Stage 1 reads no
  // other pour; whether its copper is still right also depends on the earlier copper (stage 2).
  function reuseInput(rc,p,P,key){
    const e=reuseEntry(rc.doc,p.id);
    if(!e||e.key!==key||rc.seq==null||e.seq==null||e.outer!==rc.outer)return null;
    for(let k=0;k<e.lib.length;k+=4){const def=rc.defs?.get?.(e.lib[k]);if(def!==e.lib[k+1]||partFp(rc.defs,{def:e.lib[k],footprintName:e.lib[k+3]},rc.doc)!==e.lib[k+2])return null;}
    const ch=changesSince(rc,e.seq);if(!ch.ids)return null;
    const probe=[];
    for(const id of ch.ids){
      if(e.contrib.has(id))return null;
      const i=ch.items.get(id);
      // Pours enter through the key (this one) and the earlier regions (the others).
      if(i&&!(i.kind==="polygon"&&!i.cutout))probe.push(i);
    }
    if(probe.length){
      const found=new Set();REUSE.stats.probed+=probe.length;
      prepare(rc.doc,rc.defs,p,{...rc.options,connect:rc.connect,items:probe,noGlobals:true,contrib:found,arcs:false});
      if(found.size)return null;
    }
    e.seq=ch.seq;
    return e;
  }
  // e: {key, seq, contrib, hash1 (stage-1 task hash, "none": no task), job (stage 1's job without its
  // shapes), solved1 (stage 1's solution), earlier (earlierKey), regions, stats, solved (solved now)}.
  function reuseStore(rc,p,x){
    const book=REUSE.book,old=dropReuseEntry(p.id),spec=!!rc.options.speculative;
    // Speculative copper (specUse below) that is replaced before any Repour used it was wasted work.
    if(old?.spec&&old.regions!==x.regions)specWaste(old);
    // The library entries of contributing parts, by reference (a library swapped outside the undo store).
    if(!rc.byId||rc.byId.n!==rc.doc.items.length){rc.byId=new Map();rc.byId.n=rc.doc.items.length;for(const i of rc.doc.items)rc.byId.set(i.id,i);}
    const lib=[];for(const cid of x.contrib){const i=rc.byId.get(cid);if(i?.kind==="part"){const def=rc.defs?.get?.(i.def);lib.push(i.def,def,partFp(rc.defs,i,rc.doc),i.footprintName||"");}}
    const e={id:p.id,doc:rc.doc,key:x.key,seq:x.seq,outer:rc.outer,contrib:x.contrib,hash1:x.hash1,job:x.job,solved1:x.solved1,earlier:x.earlier,
      regions:x.regions,stats:x.stats,lib,saved:x.regions.map(r=>[dataKey(r),r.links,r.arcs,r.bounds]),
      spec:spec&&x.solved?true:old?.spec&&old.regions===x.regions?old.spec:false};
    if(e.spec===true&&x.solved)SPEC.stats.poursSolved++,SPEC.stats.cpuMs+=x.stats.ms||0;
    let entries=REUSE.byDocument.get(rc.doc);
    if(!entries)REUSE.byDocument.set(rc.doc,entries=new Map());
    entries.set(p.id,e);
    book.set(p.id,new EntryRef(e));
    while(book.size>REUSE.max){const y=dropReuseEntry(book.keys().next().value);if(y?.spec)specWaste(y);}
  }
  // A Repour (not a speculative one) handed out this entry's copper.
  function reuseUsed(rc,e){if(e.spec&&!rc.options.speculative){e.spec=false;SPEC.stats.used++;SPEC.stats.usedMs+=e.stats.ms||0;}}
  const reusedStats=(e,how)=>({...e.stats,reused:how});
  // After a repour's own commit (an edit or derive that stores only copper; the undo store counts it
  // as an "outer" change), the entries made since `seq` move past the commit's journal records, so
  // the commit does not void their input key. Nothing moves when any item changed since `seq`.
  // The undo store's touched set for a live commit: apply() edits no item in place (it writes the pours and
  // signatures and drops replaced imported pour tracks from the list); adopting an imported fill can.
  // What a refill writes: the board's drawing (its pours and their markers), no item.
  function hintFor(doc,only){
    if(doc.pcbDrawing?.sourceFill)return undefined;
    const items=[];
    if(only!==false){
      const set=only?new Set(only):null;
      for(const i of doc.items||[])if(i.sourcePour!=null&&(!set||set.has(i.sourcePour)))items.push(i);
    }
    return {doc,items,fields:["pcbDrawing","sourcePourSignature"]};
  }
  function restamp(doc,seq){
    const J=journalOf();if(seq==null||!J?.changed)return;
    let ch;try{ch=J.recordedChanges?.(doc,seq)??J.changed(doc,seq);}catch{return;}
    if(!ch.ids||ch.ids.size)return;
    const outer=J.outer?.()??null;
    for(const e of REUSE.byDocument.get(doc)?.values()||[])if(e.seq!=null&&e.seq>=seq){e.seq=ch.seq;e.outer=outer;}
  }
  // ---- copper without a pour: an import's artwork (WaffleCopper). It never changes by itself. A pour of another net
  // clears it, as it clears an earlier pour, and the copper of a pour of its net that covers it takes its place.
  const artworkOf=regions=>(regions||[]).filter(r=>r.polygon==null),ARTWORK_NEAR=.002;
  const within=(b,o,near=ARTWORK_NEAR)=>b[0]>=o[0]-near&&b[1]>=o[1]-near&&b[2]<=o[2]+near&&b[3]<=o[3]+near;
  // The artwork a pour clears. Two coppers without a net are apart, unless one pour contains the other.
  const clearedArtwork=(p,net,artwork)=>artwork.filter(r=>r.layer===p.layer&&(net?r.net!==net:!!r.net||!coversCopper([outlineOf(p).flatMap(q=>[+q[0],+q[1]])],r)));
  // Whether a pour's signature reads a region with these bounds: it reaches the pour's area (signatureArea).
  const reachesArea=(b,area)=>Array.isArray(b)&&!missesSignatureArea(b,0,area);
  // Whether the copper of flat rings (even-odd) covers a region's, to 2 µm along its edge.
  function coversCopper(rings,r){
    const b=r.bounds;
    if(!Array.isArray(b)||!rings.length||rings[0].length<6||!within(b,boxOf(rings[0])))return false;
    const out=booleanMm([WafflePCBPours.contours(r),rings],w=>(w[0]&1)!==0&&(w[1]&1)===0);
    return out.reduce((sum,isl)=>sum+islandArea(isl),0)<=2*ARTWORK_NEAR*(b[2]-b[0]+b[3]-b[1]);
  }
  // The rings of a poured region near a box, its outline cut to it.
  function ringsNear(region,b){
    const near=clipBox(b,1),out=[];
    WafflePCBPours.eachRing(region,(k,box,held,j,read)=>{
      if(k&&(box[0]>near[2]||box[2]<near[0]||box[1]>near[3]||box[3]<near[1]))return;
      const ring=k?read():clipRing(read(),null,near)?.flat;
      if(ring)out.push(ring);else if(!k)out.push([]);
    });
    return out;
  }
  // The artwork that stays when a run's result is stored. A pour the run filled takes the place of what its copper
  // covers, except where a pour of another net clears that artwork: without it that pour would fill the place first.
  // So no other pour's copper or signature changes with what is replaced.
  function keptArtwork(doc,defs,options,regions,repoured){
    const artwork=artworkOf(doc.pcbDrawing?.pours);
    if(!artwork.length)return artwork;
    const list=polygons(doc),own=new Map(list.filter(p=>repoured.has(p.id)).map(p=>[p.id,p]));
    let areas=null;
    const cleared=r=>{
      const reach=areas?null:options.ruleReach||ruleReach(doc,pourRules(doc,options),options);
      areas||=list.map(p=>{const s=settings(p);return [p,s.net,signatureArea(s,reach)];});
      return areas.some(([p,net,area])=>p.layer===r.layer&&reachesArea(r.bounds,area)&&clearedArtwork(p,net,[r]).length>0);
    };
    return artwork.filter(r=>!Array.isArray(r.bounds)||!regions.some(g=>{
      const p=own.get(g.polygon);
      return p&&p.layer===r.layer&&(p.net||"")===(r.net||"")&&Array.isArray(g.bounds)&&within(r.bounds,g.bounds)&&coversCopper(ringsNear(g,r.bounds),r);
    })||cleared(r));
  }
  // The stored copper that pour p clears when it is poured by itself (the pour dialog's preview).
  function copperBefore(doc,p){
    const P=settings(p),regions=WaffleCopper.regions(doc),before=new Set(pourOrder(doc).filter(q=>q.id!==p.id&&settings(q).pourIndex<P.pourIndex).map(q=>q.id));
    return [...clearedArtwork(p,P.net,artworkOf(regions)),...regions.filter(r=>before.has(r.polygon))];
  }
  // Whether Repour All would put a pour in the place of artwork it covers.
  function replacesArtwork(doc,defs,options={}){
    const pours=WaffleCopper.regions(doc),artwork=artworkOf(pours);
    return artwork.length>0&&keptArtwork(doc,defs,options,pours,new Set(polygons(doc).map(p=>p.id))).length<artwork.length;
  }
  // The earlier regions a pour may read, in pour order (its pourDependencies).
  function depRegions(deps,j,regionsOf){const out=[];for(const i of deps[j])for(const r of regionsOf[i]||[])out.push(r);return out;}
  // What prepare() reads of earlier copper, by content: the rings it clears (earlierRingsOf) with
  // their pour, index and clearance, hashed. An earlier pour repoured far away keeps this key.
  const ringHashes=new WeakMap();
  function ringWords(ring){
    let w=ringHashes.get(ring);
    if(!w){const h=fastHasher();for(let i=0;i<ring.length;i++)h.value(ring[i]);w=[...h.words(),ring.length];ringHashes.set(ring,w);}
    return w;
  }
  function earlierKey(rc,P,earlier){
    if(P.cutout||P.shelved||!COPPER.test(P.layer))return "-";
    const outline=P.outline.filter(p=>Array.isArray(p)&&finite(p[0])&&finite(p[1]));if(outline.length<3)return "-";
    const {work}=workBox(rc.doc,outline);if(!(work[0]<work[2]&&work[1]<work[3]))return "-";
    const near=b=>b[0]<=work[2]&&b[2]>=work[0]&&b[1]<=work[3]&&b[3]>=work[1];
    const clearance=clearanceFor(rc.doc,P,rc.options),h=fastHasher();
    for(const r of earlier){
      earlierRingsOf(r,P,P.layer,P.net,near,clearance,P.arcApproximation,(tag,k,c,box,held,j,frame,read)=>{h.value(tag);h.mix(k);h.value(c);const w=ringWords(read());h.mix(w[0]);h.mix(w[1]);h.mix(w[2]);});
      if(P.removeDeadCopper&&P.net&&r.layer===P.layer&&r.net===P.net&&r.polygon!==P.id&&Array.isArray(r.bounds)&&near([r.bounds[0]-TOUCH,r.bounds[1]-TOUCH,r.bounds[2]+TOUCH,r.bounds[3]+TOUCH])){
        h.value("same-net");h.value(r.polygon??"imported");
        for(const g of rings(r)){const w=ringWords(g);h.mix(w[0]);h.mix(w[1]);h.mix(w[2]);}
      }
    }
    return h.hex();
  }
  // Pour in pour-index order, one polygon per step. Each step yields the
  // pure task of a polygon to solve and receives its solution, so the same
  // code repours synchronously (repourAll), in the background (live pours) and on the worker pool
  // (repourParallel). A yielded solve is {task, hash, stage, j}: hash (with reuse) names the task
  // for joining a solve already in flight; stage 1 or 2; j the pour's index in pour order.
  // options.slices (live pours, the pool): also yields PAUSE between the main-thread steps, answered
  // with undefined, so a caller can give the browser a frame between them. Other callers never see it.
  // WAIT (the pool only): stage 2 needs the earlier pours this one depends on; resumed once they are done.
  const PAUSE=Object.freeze({pause:true}),WAIT=Object.freeze({wait:true});
  // Re-yield a step generator's pauses as PAUSE and return its value.
  // (a pause at most every PAUSE_MS: the steps inside yield far more often than a slice needs)
  const PAUSE_MS=3;
  function* pauses(g){let r=g.next(),t=now();while(!r.done){const n=now();if(n-t>=PAUSE_MS){yield PAUSE;t=now();}r=g.next();}return r.value;}
  function drain(g){let r=g.next();while(!r.done)r=g.next();return r.value;}
  // The first digest word of a ring that came back as a previous array (sameIslands), with its tags.
  let ringDigest=new WeakMap();
  // `islands` (a solution's) with what `previous` (the islands the pour's last solution finished with)
  // already holds, by content: an island with the same rings, edge tags and other fields is the
  // previous island; otherwise a ring or tag array with the same content is the previous array, in a
  // new island record. Nothing given is changed. Returns the list. A ring it returns that is not a
  // previous one owns its buffer (alone): the list holds nothing of the buffer the solution came in.
  function sameIslands(islands,previous){
    if(!previous?.length||!islands.length)return islands;
    const same=sameIds;
    const old=[];for(const isl of previous){old.push(isl);for(const h of isl.holes)old.push(h);}
    const now=[];for(const isl of islands){now.push(isl);for(const h of isl.holes)now.push(h);}
    const shape=r=>({cls:0,sign:1,ring:r.ring,tags:r.tags||null}),is=CORE.shapeDigests(now.map(shape));
    // The previous rings by the first word of their digest (kept with the ring array: they are the
    // same arrays from refill to refill); equal content is then compared in full.
    const by=new Map(),fresh=[];
    for(const r of old)if(ringDigest.get(r.ring)?.tags!==(r.tags||null))fresh.push(r);
    if(fresh.length){const d=CORE.shapeDigests(fresh.map(shape));fresh.forEach((r,k)=>ringDigest.set(r.ring,{tags:r.tags||null,word:d[2*k]}));}
    for(const r of old){const word=ringDigest.get(r.ring).word,l=by.get(word);if(l===undefined)by.set(word,r);else if(Array.isArray(l))l.push(r);else by.set(word,[l,r]);}
    // The previous record of each ring now, or null.
    const twin=new Array(now.length),equalRing=(o,r)=>same(o.ring,r.ring)&&same(o.tags||null,r.tags||null);
    for(let k=0;k<now.length;k++){
      const l=by.get(is[2*k]),r=now[k];
      twin[k]=l===undefined?null:Array.isArray(l)?l.find(o=>equalRing(o,r))||null:equalRing(l,r)?l:null;
    }
    const whole=new Set(previous);
    const equal=(a,b)=>a===b||(Array.isArray(a)||ArrayBuffer.isView(a))&&(Array.isArray(b)||ArrayBuffer.isView(b))&&same(a,b);
    const out=new Array(islands.length);
    for(let i=0,k=0;i<islands.length;i++){
      const isl=islands[i],first=k,o=twin[first];k+=1+isl.holes.length;
      let any=false,all=!!o&&whole.has(o)&&o.holes.length===isl.holes.length;
      for(let q=first;q<k;q++){if(twin[q])any=true;if(all&&q>first&&twin[q]!==o.holes[q-first-1])all=false;}
      if(all){
        const keys=Object.keys(isl);
        if(keys.length!==Object.keys(o).length)all=false;
        for(let q=0;all&&q<keys.length;q++){const key=keys[q];if(key!=="ring"&&key!=="tags"&&key!=="holes")all=equal(isl[key],o[key]);}
      }
      if(all)out[i]=o;
      else if(!any)out[i]=aloneIsland(isl);
      else{
        const t=twin[first];
        out[i]={...isl,ring:t?t.ring:alone(isl.ring),tags:t?t.tags:alone(isl.tags),holes:isl.holes.map((h,q)=>{const u=twin[first+1+q];return u?{...h,ring:u.ring,tags:u.tags}:aloneRing(h);})};
      }
    }
    return out;
  }
  // A ring or tag array that is a view of a larger buffer (the engine gives a solution's rings as
  // views of one copy of its output), as an array of its own: what is kept of a solution that is
  // otherwise dropped must not hold the whole of it. An array that owns its buffer is itself.
  const alone=a=>a&&a.buffer&&a.byteLength!==a.buffer.byteLength?a.slice():a;
  const aloneRing=h=>{const ring=alone(h.ring),tags=alone(h.tags);return ring===h.ring&&tags===h.tags?h:{...h,ring,tags};};
  function aloneIsland(isl){
    const outer=aloneRing(isl);let same=outer===isl;
    const holes=isl.holes.map(h=>{const x=aloneRing(h);if(x!==h)same=false;return x;});
    return same?isl:{...outer,holes};
  }
  // A solution that a live refill's solve worker sent comes as one buffer with every ring and edge tag in it, and
  // is its pour's alone. arrived: the buffers that came so.
  const arrived=new WeakSet();
  function eachArray(islands,visit){for(const isl of islands||[]){visit(isl.ring);visit(isl.tags);for(const h of isl.holes){visit(h.ring);visit(h.tags);}}}
  // Every ring and tag list of a solution that a session holds to be read again: its solutions, the inputs of
  // stage 2 that are stage 1's islands (cls 0; the others are made here), and what the pour was finished from.
  // Not the rings stage 3 was asked with (refs): they are compared, never read.
  function sessionArrays({stage1,stage2,stage3,kept,final},visit){
    for(const islands of [stage1?.solved.islands,stage2?.solved.islands,kept?.islands,final])eachArray(islands,visit);
    for(const {shape} of stage2?.inputs?.records||[])if(!shape.cls){visit(shape.ring);visit(shape.tags);}
    for(const s of stage3||[])eachArray(s.solved?.islands,visit);
  }
  // Whether a ring or tag list lies in a buffer that was freed: it has length 0 and no error, so a reader would take it
  // for an empty ring. Whatever reads rings an earlier refill left asks first: a pour's session (wholeSession), the
  // arc scan (trueArcSteps: the rings that went) and a region's remembered rings (earlierRingsOf).
  const freed=a=>a?.buffer?.byteLength===0;
  // A pour's session, or none where a ring it would read again is gone: the pour is then solved in full.
  // sessionArrays names every ring a session keeps, so this is not expected to happen: freedSessions counts it, for
  // the tests alone (_internal).
  let freedSessions=0;
  function wholeSession(session){
    let whole=true;
    if(session)sessionArrays(session,a=>{if(freed(a))whole=false;});
    if(!whole)freedSessions++;
    return whole?session:undefined;
  }
  // The pour is finished, and `session` is what its next refill builds on, in place of `previous`: frees the
  // buffers of the solutions it was sent now (`replies`) or held till now that nothing kept lies in. Left to the
  // collector they are much of what the refill worker holds between two full collections. Stored copper has bytes
  // of its own; what is remembered of rings by the rings that are left (freed) is not read once one is gone.
  function releaseSolutions(replies,session,previous){
    const held=new Set(),free=new Set(),drop=a=>{if(a&&arrived.has(a.buffer)&&!held.has(a.buffer))free.add(a.buffer);};
    sessionArrays(session,a=>{if(a)held.add(a.buffer);});
    for(const reply of replies)eachArray(reply.islands,drop);
    if(previous)sessionArrays(previous,drop);
    for(const buffer of free)Waffle.freeBuffer(buffer);
  }
  // One pour: stage 1 (reused by the input key or the task hash, else solved), then once the pours
  // it depends on are done, stage 2 (reused when stage 1 and the earlier copper it clears are the
  // same, else solved), canonical, encoded. Returns {regions, stats}.
  // ctx: {doc, defs, rc (reuse run or null), list, deps, regionsOf, options}.
  // The copper of a pour stands when its preparation does (prepareSteps: job.stands) and the earlier
  // copper it clears is the same regions it cleared last time: every stage then has the inputs it
  // had, and the solution it was finished from is the solution it would get. Finishing that again
  // gives each island the region the pour still holds for it (regionAgain), or encodes it where the
  // board holds something else (an Undo of the copper alone).
  // The arc table is the one it had too (the pour's own arcs and the earlier copper's), so each
  // island keeps the true arcs found for it (job.sameArcs) and no table is kept for the comparison.
  // That takes every island's finished record (areaFinished): without one the pour is solved as usual.
  // P: the pour's settings now; copper finished under other island tests does not stand.
  const weakRef=typeof WeakRef==="function"?v=>new WeakRef(v):v=>({deref:()=>v});
  function standingPour(session,earlier,P,prior){
    const L=session?.last;
    if(!L||!sameIslandSettings(L.P,P)||earlier.length!==L.earlier.length)return null;
    for(let k=0;k<earlier.length;k++)if(L.earlier[k].deref()!==earlier[k])return null;
    if(!prior||L.regions.length>prior.length)return null;
    const has=prior.length>16?new Set(prior):null,held=[];
    for(let k=0;k<L.regions.length;k++){
      const r=L.regions[k].deref();
      if(!r||!(has?has.has(r):prior.includes(r)))return null;
      held.push(r);
    }
    return {L,held};
  }
  // What a kept session holds, in bytes of heap and buffers: measured over its held rings, packed
  // shapes, arc table, inputs and source index.
  function sessionBytes(session,shapes,includeRemote=true){
    let words=0;
    const countIslands=isls=>{for(const isl of isls||[]){words+=isl.ring.length;for(const h of isl.holes)words+=h.ring.length;}};
    countIslands(session.final);
    if(!session.final){countIslands(session.stage2?.solved.islands||session.stage1?.solved.islands);}
    const inputs=a=>a?.inputs?.records.length||0;
    const arcs=session.prepared?.arcs?.byteLength||0;
    const st=session.prepared?.kept?.task?.shapes;
    const shapeBytes=st instanceof CORE.ShapeStore?st.bytes()+(includeRemote&&st.remote?st.remoteBytes||0:0):240*shapes;
    return shapeBytes+300*(inputs(session.stage1)+inputs(session.stage2))+12*words+arcs+80*(session.prepared?.sources.size||0);
  }
  // The area sessions a live refill keeps (live-pour-worker.js), up to `bytes` in all: first those of
  // the pours it refilled (`refilled`, their ids), the largest first, then the others from the newest
  // back; one that does not fit is dropped and a smaller one after it may stay. The first always
  // stays. The next edit is mostly beside the last and refills the same pours: where they do not all
  // fit, dropping the oldest would drop each of them just before its turn, and the largest take
  // longest to prepare again. A dropped pour prepares and solves in full at its next refill, as a
  // pour refilled for the first time does. Map order is refill order: pourSteps deletes a pour's
  // session before it refills the pour and sets it again after.
  function boundSessions(sessions,bytes,refilled){
    const newest=[...sessions].reverse(),last=new Set(refilled);
    let total=0;
    for(const [id,s] of [...newest.filter(([id])=>last.has(id)).sort((a,b)=>b[1].bytes-a[1].bytes),...newest.filter(([id])=>!last.has(id))]){
      if(total&&total+s.bytes>bytes)sessions.delete(id);else total+=s.bytes;
    }
  }
  // The preparations a refill of the pours `ids` cannot build on, the rules or the pour's own settings
  // having changed since: let go before the first pour starts. Each would otherwise stay until its
  // pour's turn, and a change to every pour makes the new ones beside all the old.
  function dropUnusable(doc,defs,ids,options){
    const sessions=options.area?.sessions;
    if(!sessions?.size)return;
    const wanted=new Set(ids),rules=areaRulesText(doc,options,defs);
    for(const p of polygons(doc)){
      const s=wanted.has(p.id)?sessions.get(p.id):null;
      if(!s?.prepared)continue;
      let key=null;
      try{key=areaPreparationKey(doc,edged(settings(p),p,doc,defs,options),options);}catch(e){if(!(e instanceof RuleError))throw e;} // The pour fails in its turn.
      if(key===null||s.prepared.rules!==rules||s.prepared.key!==key)s.prepared=null;
    }
  }
  // While the board holds every region it was finished into (L.regions), those are its copper as
  // they are: no island is looked at.
  function* standSteps({L,held},job){
    const t0=now(),regions=job.regions;
    for(const r of held)regions.push(r);
    finishStats({...job,nShapes:L.nShapes},{stats:{...L.solvedStats,tSolve:0}});
    const stats=job.stats,n=L.islandCount;
    if(n){stats.arcsKept=n;stats.regionsKept=n;}
    stats.arcs=L.arcs;stats.regions=regions.length;stats.tFinish=now()-t0;stats.ms=(job.tPrepare||0)+stats.tFinish;
    stats.area={stage1:{mode:"stands"},stage2:L.stage2?{mode:"stands"}:null};
    return {regions,stats};
  }
  // Stage 1 area solve with seamless full-prepare fallback when a solve worker lost its remote ShapeStore.
  function* areaStage1Steps(doc,defs,p,po,job,previousArea,area,hash1,j,slices,release){
    const held1=job.stands&&previousArea?.stage1?.solved?.islands?previousArea.stage1:null;
    try{
      const area1=held1?{...held1,stats:{...held1.stats,mode:"unchanged",reason:"",bounds:null,mm2:0,shapes:0,primitives:0,milliseconds:0}}:
        yield* areaSolveSteps({job,task:job.task,prior:previousArea?.stage1,area,hash:hash1,stage:1,j,id:p.id});
      return {job,area1};
    }catch(err){
      if(!err?.needStore)throw err;
      release();
      const fresh=slices?yield* pauses(prepareSteps(doc,defs,p,{...po,areaPrevious:null})):prepare(doc,defs,p,{...po,areaPrevious:null});
      if(!fresh.task){area.sessions.delete(p.id);return {job:fresh,area1:null};}
      fresh.nShapes=fresh.task.shapes.length;
      const area1=yield* areaSolveSteps({job:fresh,task:fresh.task,prior:previousArea?.stage1,area,hash:hash1,stage:1,j,id:p.id});
      return {job:fresh,area1};
    }
  }
  function earlierFor(ctx,j,p,net){
    const cleared=clearedArtwork(p,net,ctx.artwork),above=depRegions(ctx.deps,j,ctx.regionsOf),extra=ctx.extraSameNet?.get(j);
    let list=cleared.length||extra?.length?[...cleared,...above,...extra||[]]:above;
    if(ctx.ungroundedSameNet?.size&&net)list=list.filter(r=>!(r.net===net&&ctx.ungroundedSameNet.has(r)));
    return list;
  }
  function* pourSteps(ctx,j){
    const {doc,defs,rc,list,deps,regionsOf}=ctx,o=ctx.options,p=list[j],slices=!!o.slices;
    const area=o.area?.sessions?o.area:null,previousArea=wholeSession(area?.sessions.get(p.id));
    // Until this refill has finished the pour holds no session: its preparation may be mended in
    // place (prepareSteps), and what was solved from the one before must not outlive a refill that
    // fails or waits. A pour that stands keeps its session as it is.
    area?.sessions.delete(p.id);
    const stand=function*(last,job){area.sessions.set(p.id,previousArea);return slices?yield* pauses(standSteps(last,job)):drain(standSteps(last,job));};
    const P=rc?edged(settings(p),p,doc,defs,o):null,key=rc?reuseKey(rc,P):null;
    if(rc)REUSE.stats.pours++;
    const replies=[];
    let job,solved1,area1,area2,hash1=null,contrib=null,seq=null,how=null,solvedHere=false;
    const e=rc?reuseInput(rc,p,P,key):null;
    if(e&&e.hash1==="none"){REUSE.stats.inputHits++;reuseUsed(rc,e);return {regions:e.regions,stats:reusedStats(e,"input")};}
    if(e&&e.solved1){({job,solved1,hash1,contrib,seq}=e);how="input";reuseUsed(rc,e);}
    else{
      if(rc&&rc.seq!=null){try{seq=rc.J.changed(rc.doc).seq;}catch{seq=null;}}
      if(rc)contrib=new Set();
      const po={...o,stats:{}};if(contrib)po.contrib=contrib;delete po.poured;
      // The session's last preparation is let go as soon as a full one replaces it (or prepareSteps
      // finds it made for other settings): the rest of the session (the solutions, offsets and island
      // tests the solves build on) is kept, the preparation's records and task are not.
      const release=()=>{po.areaPrevious=null;if(previousArea)previousArea.prepared=null;};
      if(area){po.areaPrevious=previousArea?.prepared;po.releasePrevious=release;}
      job=slices?yield* pauses(prepareSteps(doc,defs,p,po)):prepare(doc,defs,p,po);
      if(area&&previousArea?.prepared&&job.areaPrepared!==previousArea.prepared)release();
      if(!job.task){
        area?.sessions.delete(p.id);
        if(rc)reuseStore(rc,p,{key,seq,contrib,hash1:"none",job:null,solved1:null,earlier:"-",regions:job.regions,stats:job.stats});
        return {regions:job.regions,stats:job.stats};
      }
      job.nShapes=job.task.shapes.length;
      if(rc){
        hash1=slices?yield* pauses(jobWordsSteps(job,SLICE_CHUNK)):jobWords(job);
        const old=reuseEntry(doc,p.id);
        if(old&&old.hash1===hash1&&old.solved1){solved1=old.solved1;how="task";reuseUsed(rc,old);}
      }
      if(area){
        // A preparation that stands with everything else the pour reads: its copper stands (below).
        if(job.stands&&deps[j].every(i=>regionsOf[i]!==undefined)&&!prerequisiteUnavailable(ctx,j)){
          const last=standingPour(previousArea,earlierFor(ctx,j,p,job.P.net),job.P,job.prior);
          if(last)return yield* stand(last,job);
        }
        // The same task as last time: the solution the session holds for it (it holds none made
        // with snap rounding, which the solver then gives again from what it keeps).
        const s1=yield* areaStage1Steps(doc,defs,p,po,job,previousArea,area,hash1,j,slices,release);
        job=s1.job;area1=s1.area1;
        if(!area1)return {regions:job.regions,stats:job.stats};
        solved1=area1.solved;replies.push(solved1);
      }else if(!solved1){solved1=yield {task:job.task,hash:hash1,stage:1,j,job,id:p.id};solvedHere=true;}
      // The solve and any retries are done. Later stages use the solved rings and metadata,
      // so release the original task before waiting for prerequisites.
      job.task=null;
    }
    if(job.task)job={...job,task:null,regions:null};
    while(!deps[j].every(i=>regionsOf[i]!==undefined))yield WAIT;
    if(prerequisiteUnavailable(ctx,j))return deferredPour(ctx,j);
    const earlier=earlierFor(ctx,j,p,job.P.net),ek=rc?earlierKey(rc,P,earlier):null;
    if(area&&job.stands){
      const last=standingPour(previousArea,earlier,job.P,job.prior);
      if(last)return yield* stand(last,job);
    }
    const old=rc?reuseEntry(doc,p.id):null;
    if(how&&old&&old.hash1===hash1&&old.earlier===ek&&old.regions&&intact(old)){
      REUSE.stats[how==="input"?"inputHits":"taskHits"]++;REUSE.stats.msSaved+=old.stats.ms||0;
      if(how==="task")reuseStore(rc,p,{key,seq,contrib,hash1,job:old.job,solved1,earlier:ek,regions:old.regions,stats:old.stats});
      return {regions:old.regions,stats:reusedStats(old,how)};
    }
    if(how)REUSE.stats.stage1Hits++;
    const offsets=area&&earlier.length?(previousArea?.offsets||new WeakMap()):null;
    // The island tests of the last solve (areaKeep), for an island the patch left alone or changed.
    const kept=area?{cache:previousArea?.kept||null}:null;
    const s2=slices?yield* pauses(stage2Steps(job,solved1,earlier,false,offsets,kept,ctx.ungroundedSameNet)):drain(stage2Steps(job,solved1,earlier,false,offsets,kept,ctx.ungroundedSameNet));
    let solved=s2.solved;
    if(s2.task){
      if(area&&!s2.task.morph){
        const rawTask={...s2.task,anchors:[],removeDead:false,minArea:0,minSize:0};
        area2=yield* areaSolveSteps({job:s2.job,task:rawTask,prior:previousArea?.stage2,area,hash:null,stage:2,j,id:p.id});
        // A full solve gives every island as a new object: one equal to an island the last keep tested
        // comes back as that island (sameIslands), so its tests are kept (areaKeep) and what follows its
        // rings by identity (stage 3's kept solutions, canonical forms) finds them again. A new one is
        // a copy that owns its buffer, so nothing kept holds the whole solution.
        let raw=area2.solved;replies.push(raw);
        if(area2.stats.mode==="full"&&previousArea?.kept?.islands){const islands=sameIslands(raw.islands,previousArea.kept.islands);if(islands!==raw.islands)raw={...raw,islands};}
        const r=areaKeep(raw,s2.task,previousArea?.kept||null);
        if(r){solved=r.solved;kept.cache=r.cache;}
        else{
          solved=CORE.keepSolved(raw,s2.task,true);
          solved.stats={...area2.solved.stats,deadIslands:solved.stats.deadIslands,tDead:solved.stats.tDead,
            tSolve:(area2.solved.stats.tSolve||0)+solved.stats.tSolve};
        }
      }else{
        solved=yield {task:s2.task,hash:rc?hash1+"/"+ek:null,stage:2,j,id:p.id};solvedHere=true;replies.push(solved);
      }
    }
    if(s2.sameNetAnchors)solved=filterSameNetDead(solved,s2.job,s2.sameNetAnchors);
    // Stage 3 (spokeStage). An incremental (area) repour keeps each of its solutions while that task's
    // inputs are the same objects, so later pours still reuse their offsets of this copper.
    let stage3=null;
    {
      const g=spokeStage(s2.job,solved,s2.task?.shapes),prior=area?previousArea?.stage3:null;let r=g.next(),n=0;
      while(!r.done){
        const task=r.value,refs=[...task.shapes.map(e=>e.ring),...task.anchors],p=prior?.[n];
        const same=p&&p.refs.length===refs.length&&p.refs.every((x,k)=>x===refs[k]);
        const s3=same?p.solved:yield {task,hash:null,stage:3,part:n,j,id:list[j].id};
        if(area)(stage3||=[]).push({refs,solved:s3});
        n++;r=g.next(s3);
      }
      solved=r.value;
    }
    // A full solve gives every ring as a new array. Where the session does not keep the solution these
    // islands come from (snap rounding, island shaping: nothing else follows them by identity), what
    // the last solution finished with comes back by content as the arrays and islands it had, so what
    // is kept for them (canonical form, arc verdicts, finished regions) is found again and only the
    // changed copper is finished. The solution itself is left as it was: a copy carries the list.
    const unkept=a=>!a||!a.inputs||!ordinaryOverlay(a.solved.stats);
    let final;
    if(area&&(s2.task?!area2||unkept(area2):unkept(area1))){
      solved={...solved};finalize(solved,s2.stage1,false);
      final=sameIslands(solved.islands,previousArea?.final);solved.islands=final;
    }else finalize(solved,s2.stage1,!!area);
    s2.job.hasDep=!!ctx.hasDep?.[j];
    const regions=slices?yield* pauses(finishSteps(s2.job,solved)):finish(s2.job,solved);
    if(area){
      const J2=s2.job,held=a=>a&&(!a.inputs||!ordinaryOverlay(a.solved.stats))?{S:a.S,ox:a.ox,oy:a.oy,K:a.K,hasBoard:a.hasBoard,inputs:null,solved:{stats:a.solved.stats},stats:a.stats}:a;
      J2.stats.area={stage1:area1.stats,stage2:area2?.stats||(s2.task?.morph?{mode:"full",reason:"island-shaping"}:null)};
      const last={earlier:earlier.map(weakRef),regions:regions.map(weakRef),islandCount:solved.islands.length,solvedStats:solved.stats,stage2:!!s2.task,arcs:J2.stats.arcs,P:J2.P,nShapes:job.nShapes};
      // If a remote snap-rounded pour transitioned back to ordinary, the solve worker already dropped
      // its store; clear `prepared` so the next edit prepares a local ShapeStore cleanly.
      const prepared=job.areaPrepared?.kept?.task?.shapes?.remote&&!area1.inputs&&ordinaryOverlay(area1.solved.stats)?null:job.areaPrepared;
      shareArcs(prepared,area1,offsets);
      const session={stage1:held(area1),stage2:held(area2),stage3,prepared,offsets,kept:kept.cache,cost:job.nShapes||0,final,last};
      session.bytes=sessionBytes(session,session.cost,true);
      session.localBytes=sessionBytes(session,session.cost,false);
      area.sessions.set(p.id,session);releaseSolutions(replies,session,previousArea);
    }
    if(rc){
      if(solvedHere)REUSE.stats.solved++;
      reuseStore(rc,p,{key,seq,contrib,hash1,job:job.regions?{...job,regions:null}:job,solved1,earlier:ek,regions,stats:s2.job.stats,solved:solvedHere});
    }
    return {regions,stats:s2.job.stats};
  }
  // A pour whose solve fails (an error in the core, a worker that crashes or hangs, the time
  // budget) keeps its previous copper: pourSteps under guard returns the regions the pour had
  // before the run, and the run goes on with the others. apply() keeps that pour's old signature,
  // and marks its result and dependent copper unverified. failures(doc) names the failed solve for Design Insights
  // (pourFailed) until it repours, or an Undo brings back the copper from before it: the mark goes with it, and
  // returns with Redo.
  const FAILED=new WeakMap();
  function failures(doc){
    const book=FAILED.get(doc),marked=book&&WaffleCopper.unverified(doc.pcbDrawing);
    return marked?Object.fromEntries(Object.entries(book).filter(([id])=>marked.includes(id))):{};
  }
  // The last refill of each pour this session ({id: {at (epoch ms), ms (solve and encode)}}), for the
  // Pours panel. Not stored in the document: a save or undo never changes because of it.
  const REFILLS=new WeakMap();
  const refills=doc=>REFILLS.get(doc)||{};
  function noteRefills(doc,result,repoured){
    if(!doc||!result)return;
    const book={...refills(doc)},at=Date.now();
    for(const id of repoured){const st=result.stats?.polygons?.[id];if(st&&!st.failed)book[id]={at,ms:+(st.ms||0)};}
    REFILLS.set(doc,book);
  }
  // Called before the run's own marks are written: a failure an Undo took back is not carried on.
  function noteFailures(doc,result){
    if(!doc||!result)return;
    const book={...failures(doc)};
    for(const id of Object.keys(result.stats?.polygons||{}))if(!result.stats.polygons[id]?.failed)delete book[id];
    for(const f of result.failed||[])book[f.id]={reason:f.reason,at:Date.now(),sig:result.signatures?.[f.id]??null};
    if(Object.keys(book).length)FAILED.set(doc,book);else FAILED.delete(doc);
  }
  // What a run did, from its result: the pours it filled (repoured, how many regions they have), those it could not fill,
  // each with its reason (failed), and those that wait for one of them (blocked). `why` says what was not filled ("" when
  // all was) and `said` what a command that poured within its own edit adds to its message. Every command that pours and
  // every MCP reply (pourReport) tells of the pours from here.
  function pourOutcome(result){
    const repoured=Object.entries(result?.stats?.polygons||{}).filter(([,p])=>p&&!p.failed).map(([id])=>id),filled=new Set(repoured),n=filled.size;
    const text=repouredText(result,""),why=text&&". "+text.replace(/\.$/,"");
    return {repoured,regions:(result?.regions||[]).filter(r=>filled.has(r.polygon)).length,failed:result?.failed||[],blocked:result?.blocked||[],
      why,said:why||(n?" · repoured "+n+" pour"+(n===1?"":"s"):"")};
  }
  // The two lists of what was not filled, each only where it has pours.
  const unfilled=o=>({...(o?.failed?.length&&{failed:o.failed}),...(o?.blocked?.length&&{blocked:o.blocked})});
  const pourReport=o=>({repoured:o.repoured.length,regions:o.regions,failed:o.failed,...unfilled(o)});
  // The pours `ids` filled within the edit of another command: pourOutcome() with `touched`, the pours it filled or tried
  // to. keep: the command stands where the pours cannot be run at all, and that is their reason.
  function repourWithin(doc,defs,ids,{keep,...options}={}){
    let result=null;
    if(ids.length)try{result=apply(doc,defs,{...options,only:ids});}
    catch(e){
      if(!keep)throw e;
      const reason=String(e?.message||e).replace(/\.$/,"");
      result={regions:WaffleCopper.regions(doc),failed:polygons(doc).filter(p=>ids.includes(p.id)).map(p=>failedPour(p,reason))};
    }
    return {...pourOutcome(result),touched:ids};
  }
  const failedPour=(p,reason)=>({id:p.id,name:p.name||"",layer:p.layer,net:p.net||"",reason});
  // The editor's message after a run that committed with failed pours (else the given text).
  function repouredText(result,text,doc,defs){
    const f=result?.failed||[],warning=doc?regionsWarning(doc,defs):"",more=warning&&" · Warning: "+warning;
    if(!f.length)return (result?.blocked?.length?"Dependent pours were not filled: an earlier pour needs a refill.":text)+more;
    const name=x=>x.name||((x.net||"no net")+" on "+x.layer),one=f.length===1,regions=new Set((result.regions||[]).map(r=>r.polygon)),had=f.filter(x=>regions.has(x.id)).length;
    return (f.length===1?"The "+name(f[0])+" pour":f.length+" pours ("+f.slice(0,3).map(name).join(", ")+(f.length>3?", …":"")+")")+
      (!had?(one?" has":" have")+" no copper: ":had<f.length?" were not filled: ":" kept "+(one?"its":"their")+" previous copper and stay"+(one?"s":"")+" stale: ")+f[0].reason+
      (result.blocked?.length?". Dependent pours were not filled either.":Object.values(result.stats?.polygons||{}).some(p=>p&&!p.failed)?". The other pours were repoured.":".")+more;
  }
  const seconds=ms=>ms>=1000?Math.round(ms/1000)+" s":Math.round(ms)+" ms";
  const failureText=e=>e instanceof RuleError?"a design rule could not be applied ("+e.message.slice(0,160)+")"
    :e?.predicted?"no background worker is available and its solve would take about "+seconds(e.predicted)+" on the editor's thread (the limit is "+seconds(e.budget)+")"
    :e?.budget?"its solve took longer than "+seconds(e.budget)+(e.main?" on the editor's thread (no background worker)":"")
    :e?.hung?"its worker stopped responding":e?.crashed?"its worker crashed (twice)":"the solve failed ("+String(e?.message||e).slice(0,160)+")";
  const prerequisiteUnavailable=(ctx,j)=>ctx.deps[j].some(i=>ctx.unavailable[i]);
  function deferredPour(ctx,j){
    ctx.unavailable[j]=1;
    return {regions:ctx.copperOf(ctx.list[j].id),blocked:true};
  }
  function* guardedPourSteps(ctx,j){
    if(prerequisiteUnavailable(ctx,j))return deferredPour(ctx,j);
    try{
      if(ctx.options.connect?.unknown)throw ctx.options.connect.unknown;
      // Nor is a pour made whose scopes cannot be signed: without a signature it would read stale as soon as it is
      // stored, and live pours would fill it again without end.
      if(ctx.unsigned){scopeDigest(ctx.doc,ctx.defs,ctx.options,true);ctx.unsigned=false;}
      const result=yield* pourSteps(ctx,j);
      // A cached or empty stage can finish before its prerequisites have finished.
      while(!ctx.deps[j].every(i=>ctx.regionsOf[i]!==undefined))yield WAIT;
      return prerequisiteUnavailable(ctx,j)?deferredPour(ctx,j):result;
    }
    catch(e){
      const id=ctx.list[j].id,reason=failureText(e);
      ctx.unavailable[j]=1;
      return {regions:ctx.copperOf(id),stats:{polygon:id,failed:reason},failed:reason};
    }
  }
  // The run's shared state: pours in order, their dependencies, the copper of each as it is done.
  function runContext(doc,defs,options){
    options=heldRules(doc,options);
    const list=polygons(doc),connect=options.connect||(list.length?connectContext(doc,defs,options):null);
    options={...options,connect,ruleReach:ruleReach(doc,pourRules(doc,options),options)};
    // One reading of the board for the whole run: each pour then prepares from its layer's items.
    if(!options.items&&options.byLayer===undefined)options.byLayer=runItemsByLayer(doc,defs,options);
    for(const k of ["active","onProgress","concurrency","onSolving","onDone"])delete options[k];
    const rc=list.length&&!options.area?.sessions?reuseRun(doc,defs,options,connect):null;
    const unavailable=new Uint8Array(list.length),previous=WaffleCopper.regions(doc),unverified=WaffleCopper.unverified(doc.pcbDrawing);
    // The copper each pour has now. A repoured island identical to one of it keeps that region (finishSteps).
    const byPour=new Map(),copperOf=id=>byPour.get(id)||[];
    for(const r of previous){const rows=byPour.get(r.polygon);if(rows)rows.push(r);else byPour.set(r.polygon,[r]);}
    options.priorCopper=copperOf;
    if(options.only&&unverified?.length){
      const pending=new Set(unverified),selected=new Set(options.only);
      list.forEach((p,j)=>{if(pending.has(p.id)&&!selected.has(p.id))unavailable[j]=1;});
    }
    const deps=pourDependencies(doc,defs,list,options,unverified?.length?previous:null);
    // In a partial repour (`options.only`), retained same-net regions that are not independently
    // grounded (connected to a retained region with real copper links, without going through any
    // pour being repoured) must not bootstrap-anchor a repoured pour whose own anchor was removed.
    let ungroundedSameNet=null;
    if(options.only){
      const selected=new Set(options.only),need=new Set();
      for(const p of list)if(selected.has(p.id)&&p.net&&settings(p).removeDeadCopper)need.add(p.layer+"\u0000"+p.net);
      if(need.size){
        const byLN=new Map();
        for(const p of list){
          if(selected.has(p.id)||!p.net)continue;
          const k=p.layer+"\u0000"+p.net;if(!need.has(k))continue;
          for(const r of copperOf(p.id)){let l=byLN.get(k);if(!l)byLN.set(k,l=[]);l.push(r);}
        }
        let cache=null;
        for(const regs of byLN.values()){
          const grounded=new Set(),queue=[];
          for(const r of regs)if(r.links?.length){grounded.add(r);queue.push(r);}
          for(let q=0;q<queue.length;q++){
            const a=queue[q];
            for(const b of regs)if(!grounded.has(b)&&WafflePCBPours.regionsTouch(a,b,TOUCH,cache||=new Map())){grounded.add(b);queue.push(b);}
          }
          for(const r of regs)if(!grounded.has(r))(ungroundedSameNet||=new Set()).add(r);
        }
      }
    }
    const hasDep=new Uint8Array(list.length);
    for(const listDeps of deps)for(const i of listDeps)hasDep[i]=1;
    return {doc,defs,rc,list,deps,hasDep,regionsOf:new Array(list.length),options,unsigned:hasScopedCopper(pourRules(doc,options)),unavailable,previous,copperOf,artwork:artworkOf(previous),ungroundedSameNet};
  }
  // A failed root can leave a later pour's old signature unchanged (it still hashes the
  // retained copper). Carry this evidence even for dependents not selected in this run.
  function unverifiedPours(ctx,stats,blocked){
    if(!ctx.unavailable.some(Boolean))return [];
    // A moved upstream outline can lose a current dependency while its retained copper still
    // occupies the old site. A result calculated against its intended position is unverified too.
    const deps=pourDependencies(ctx.doc,ctx.defs,ctx.list,ctx.options,ctx.previous);
    const eligible=WaffleCopper.evaluated(ctx.doc),selected=ctx.options.only?new Set(ctx.options.only):null,ids=[];
    forwardMarkPrerequisites(ctx.list,deps,(p,j)=>!ctx.unavailable[j]&&(!selected||eligible.has(p.id)||selected.has(p.id)),i=>ctx.unavailable[i],(p,j)=>{
      ctx.unavailable[j]=1;
      if(stats[p.id]){
        ctx.regionsOf[j]=ctx.copperOf(p.id);
        delete stats[p.id];blocked.push(p.id);
      }
    });
    ctx.list.forEach((p,j)=>{if(ctx.unavailable[j])ids.push(p.id);});
    return ids;
  }
  // Reverse-order same-net anchoring: when an earlier same-net pour with removeDeadCopper dropped
  // islands (deadIslands > 0) and a later same-net pour on the same layer has copper overlapping
  // its work box, supply those later regions as same-net anchors and return the pour indices to re-run.
  function nextSameNetRevival(ctx,only,perPolygon,seen){
    const {doc,list,regionsOf,deps}=ctx,revive=new Set();
    for(let j=0;j<list.length;j++){
      const p=list[j];
      if(only&&!only.has(p.id)||ctx.unavailable[j])continue;
      const st=perPolygon[p.id];
      if(!st||!(st.deadIslands>0)||!p.net)continue;
      const P=settings(p);if(!P.removeDeadCopper)continue;
      const o=P.outline.filter(q=>Array.isArray(q)&&finite(q[0])&&finite(q[1]));if(o.length<3)continue;
      const {work}=workBox(doc,o);if(!(work[0]<work[2]&&work[1]<work[3]))continue;
      const found=[];
      for(let k=j+1;k<list.length;k++){
        const q=list[k];if(q.layer!==P.layer||q.net!==P.net)continue;
        for(const r of regionsOf[k]||[]){
          if(!ctx.ungroundedSameNet?.has(r)&&Array.isArray(r.bounds)&&r.bounds[0]-TOUCH<=work[2]&&r.bounds[2]+TOUCH>=work[0]&&r.bounds[1]-TOUCH<=work[3]&&r.bounds[3]+TOUCH>=work[1])found.push(r);
        }
      }
      if(!found.length)continue;
      const prev=seen.get(j);
      if(prev&&prev.length===found.length&&found.every((r,i)=>r===prev[i]))continue;
      seen.set(j,found);
      (ctx.extraSameNet||=new Map()).set(j,found);
      revive.add(j);
    }
    if(!revive.size)return [];
    for(let j=0;j<list.length;j++){
      if(revive.has(j)||only&&!only.has(list[j].id)||ctx.unavailable[j])continue;
      if(deps[j].some(i=>revive.has(i)))revive.add(j);
    }
    return [...revive].sort((a,b)=>a-b);
  }
  function* repourSteps(doc,defs,options={}){
    const t0=now(),only=options.only?new Set(options.only):null,previous=WaffleCopper.regions(doc);
    const ctx=runContext(doc,defs,options),{list,regionsOf,rc}=ctx,perPolygon={},failed=[],blocked=[];
    let paused=!options.slices;
    for(let j=0;j<list.length;j++){
      const p=list[j];
      if(only&&!only.has(p.id)){regionsOf[j]=ctx.copperOf(p.id);continue;}
      if(!paused)yield PAUSE;
      paused=!options.slices;
      const r=yield* guardedPourSteps(ctx,j);
      regionsOf[j]=r.regions;if(r.blocked)blocked.push(p.id);else perPolygon[p.id]=r.stats;
      if(r.failed)failed.push(failedPour(p,r.failed));
    }
    const seenSameNet=new Map();
    for(let pass=0;pass<list.length;pass++){
      const rerun=nextSameNetRevival(ctx,only,perPolygon,seenSameNet);
      if(!rerun.length)break;
      for(const j of rerun){
        const p=list[j];
        if(!paused)yield PAUSE;
        paused=!options.slices;
        const r=yield* guardedPourSteps(ctx,j);
        regionsOf[j]=r.regions;if(r.blocked){if(!blocked.includes(p.id))blocked.push(p.id);}else perPolygon[p.id]=r.stats;
        if(r.failed)failed.push(failedPour(p,r.failed));
      }
    }
    const unverified=unverifiedPours(ctx,perPolygon,blocked);
    const poured=[];for(const r of regionsOf)poured.push(...r);
    return {regions:poured,failed,blocked,unverified,stats:{ms:now()-t0,polygons:perPolygon,reuseSeq:rc?rc.seq:null}};
  }
  // Solves here; a solve that throws is thrown into the pour's steps (guardedPourSteps). tell({solved}) hears of each,
  // and of each phase of one.
  function runSync(gen,tell){
    let r=gen.next(),solved=0;
    while(!r.done){
      if(r.value===PAUSE||r.value===WAIT){r=gen.next();continue;}
      let v;
      try{
        if(tell){const steps=CORE.solveSteps(r.value.task);let s;do{tell({solved});s=steps.next();}while(!s.done);v=s.value;solved++;}
        else v=CORE.solve(r.value.task);
      }catch(e){r=gen.throw(e);continue;}
      r=gen.next(v);
    }
    return r.value;
  }
  // Repour all polygons in pour-index order (Altium Tools » Polygon Pours »
  // Repour All). Returns the regions without touching the document.
  function repourAll(doc,defs,options={}){
    if(doc?.pcbDrawing?.sourceFill)adopt(doc,defs,options,false);
    options=heldRules(doc,options);
    const result=runSync(repourSteps(doc,defs,options));
    // Signatures as they will read once these regions are stored.
    const pours=[...artworkOf(doc.pcbDrawing?.pours),...result.regions];
    result.signatures=drain(regionSignatureSteps(drain(polygonBasisSteps(doc,defs,options)),pours));
    return result;
  }
  // ------------------------------------------------------------ parallel repour
  // The exact solves of pours that do not read each other's copper run at the same time on the
  // shared worker pool (worker-pool.js). A pour reads the copper of earlier pours on its layer,
  // of another net, near its outline (prepare); every other earlier pour is left out of its
  // shapes, so it may pour before, after or beside them. Each pour gets exactly the earlier copper
  // the serial loop would hand it (its dependencies' regions, in pour order) and the result is
  // assembled in pour order, so the copper is identical to repourAll's
  // (tests/parallel-equivalence.cjs). Shape gathering (prepare) and encoding (finish) stay on
  // this thread between the solves; other pours solve meanwhile.
  // The pour worker gets the Rust/WebAssembly core too when engine-core.js has loaded (else the JS core).
  // A task with previewOpts (Repour All with the progress display) first posts the display-only
  // preview (pour-preview.js, when it was loaded before the workers started) as a progress message.
  // (bufs: the buffers of a solution's rings, each once. The engine gives a solution's rings as views
  // of one buffer; the JS core gives each ring its own.)
  const coreSource=(extra="")=>'"use strict";'+(globalThis.WaffleEngine?.workerSource?.()||"")+WafflePolygonOverlay.source()+extra+'const PourCore='+PourCore.toString()+';const C=PourCore();\n'+
    'const bufs=r=>{const tr=[],seen=new Set();let last=null;const add=b=>{if(b!==last&&!seen.has(b)){seen.add(b);tr.push(b);}last=b;};for(const i of r.islands){add(i.ring.buffer);add(i.tags.buffer);for(const h of i.holes){add(h.ring.buffer);add(h.tags.buffer);}}return tr;};\n';
  const PIECE='if(task.groups||task.componentMode){const r=C.solvePiece(task);postMessage({id,result:r},!r?[]:r.edges?[r.edges.buffer]:bufs(r));return;}';
  const solveSource=()=>coreSource(globalThis.WafflePourPreview?.source?.()||"")+
    'onmessage=e=>{const id=e.data.id;try{const task=e.data.task;'+PIECE+
    'if(task.previewOpts&&typeof PourPreview==="function"){try{const p=PourPreview().solve(task,{...task.previewOpts,core:C});postMessage({id,progress:p},bufs(p));}catch{/* no preview */}}'+
    'if(task.previewOnly){postMessage({id,result:null});return;}const r=C.solve(task);postMessage({id,result:r},r?bufs(r):[]);}catch(err){postMessage({id,error:String(err&&err.message||err)});}};';
  // A solve worker of the live refill (live-pour-worker.js): the same core, with each pour's solved
  // components kept between its solves (C.keptSolve, key: the pour and stage), so the
  // refill worker can hand every stale pour's solve to the worker that knows the pour. {keep: ids}
  // drops the components of pours not named, {drop: key} those of one key (its solves moved to
  // another worker). A reply says how long the solve took (ms) and whether it had nothing kept (cold).
  const stickySolveSource=()=>coreSource()+
    'const kept=new Map(),entryBytes=new Map(),entrySize=new Map(),stores=new Map(),storeBytes=new Map(),EMPTY_CH=new Int32Array(0);let keptTotal=0;\n'+
    'const mapBytes=m=>{if(!(m instanceof Map))return 0;let b=0;const p=m.plan;'+
    'if(p)b+=(p.digests?.byteLength||0)+(p.boxes?.byteLength||0)+(p.groupOf?.byteLength||0)+(p.groupBoxes?.byteLength||0)+(p.N||0)*4+(p.groups?.length||0)*96;'+
    'if(m.fin)b+=mapBytes(m.fin);'+
    'if(m.shaped?.byIsland)for(const arr of m.shaped.byIsland.values())for(const S of arr){b+=(S.ring?.byteLength||0)+64;for(const h of S.holes||[])b+=(h.ring?.byteLength||0)+32;for(const r of S.grown||[])b+=r?.byteLength||0;}'+
    'for(const v of m.values()){if(typeof v==="number"){b+=80;continue;}b+=160+(v.keys?.byteLength||0)+(v.boxes?.byteLength||0)+(v.witnesses?.byteLength||0)+(v.crossings?.byteLength||0);'+
    'for(const r of [v.ordinary,v.snapped])if(r)b+=(r.packed?.byteLength||0)+(r.edges?.byteLength||0)+48;'+
    'if(v.long)for(const l of v.long.values())b+=(l.buf?.byteLength||0)+(l.ring?.byteLength||0)+(l.tags?.byteLength||0)+48;}return b;};\n'+
    'const dropStore=k=>{stores.delete(k);const b=storeBytes.get(k);if(b){keptTotal-=b;storeBytes.delete(k);}};\n'+
    'const setStore=(k,st)=>{stores.set(k,st);const prev=storeBytes.get(k)||0,next=st.bytes();keptTotal+=next-prev;storeBytes.set(k,next);};\n'+
    'const dropKey=k=>{kept.delete(k);entrySize.delete(k);const b=entryBytes.get(k);if(b){keptTotal-=b;entryBytes.delete(k);}dropStore(k);};\n'+
    'const isOrdinary=st=>!!st&&st.passes<=2&&!st.unresolved&&!st.brokenRings&&!st.faceFallback;\n'+
    'onmessage=e=>{const m=e.data;if(m.keep){const keep=new Set(m.keep);for(const k of new Set([...kept.keys(),...stores.keys()]))if(!keep.has(k.slice(0,k.lastIndexOf(":"))))dropKey(k);return;}'+
    'if(m.drop){dropKey(m.drop);return;}'+
    'const id=m.id,t0=performance.now();try{let task=m.task;'+PIECE+
    'let storeOp=task.storeOp,storeKept=undefined,storeToken=undefined;'+
    'if(storeOp&&m.key){const sw=task.store;'+
    'if(storeOp==="full"){const st=C.ShapeStore.fromWire(sw);setStore(m.key,st);task={...task,shapes:st,anchors:[],token:sw.token};delete task.storeOp;delete task.store;}'+
    'else{const st=stores.get(m.key);if(!st||st.storeToken!==sw.baseToken){postMessage({id,error:"need-store",needStore:true});return;}'+
    'if(storeOp==="patch"){st.applyPatch(sw);setStore(m.key,st);task={...task,shapes:st,anchors:[],base:sw.baseToken,token:sw.token,changed:sw.indices};}'+
    'else if(storeOp==="splice"){const next=st.applySplice(sw);setStore(m.key,next);task={...task,shapes:next,anchors:[],base:sw.baseToken,token:sw.token,spliceOps:sw.ops};}'+
    'else{task={...task,shapes:st,anchors:[],base:sw.baseToken,token:sw.token,changed:EMPTY_CH};}'+
    'delete task.storeOp;delete task.store;}}'+
    'const cold=!!m.key&&!kept.has(m.key),stats=m.key?{}:null,r=C.keptSolve(task,kept,m.key,stats);'+
    'if(storeOp&&m.key){if(!r||isOrdinary(r.stats)){dropStore(m.key);storeKept=false;}else{storeKept=true;storeToken=stores.get(m.key)?.storeToken;}}'+
    'if(m.key){const km=kept.get(m.key);if(!km){kept.delete(m.key);entrySize.delete(m.key);const b=entryBytes.get(m.key);if(b){keptTotal-=b;entryBytes.delete(m.key);}}else if(cold||Math.abs(km.size-(entrySize.get(m.key)||0))>16){const prev=entryBytes.get(m.key)||0,next=mapBytes(km);keptTotal+=next-prev;entryBytes.set(m.key,next);entrySize.set(m.key,km.size);}}'+
    'const bytes=keptTotal+(globalThis.WaffleEngine?.memoryBytes||0),keyBytes=m.key?(entryBytes.get(m.key)||0)+(storeBytes.get(m.key)||0):0;'+
    'postMessage({id,result:r,stats,ms:performance.now()-t0,cold,bytes,keyBytes,storeKept,storeToken},r?bufs(r):[]);}catch(err){postMessage({id,error:String(err&&err.message||err)});}};';
  // POOL_WORKERS workers (POOL_SIZE.n when set: poolSize() for measurements). With two stages every
  // pour's stage 1 solves at once, so more than the two single-stage chains of the 25.6k board pay
  // off. worker-pool.js caps it at 2 while
  // WafflePower.efficient() (Efficiency mode: Always, or Automatic in the system power-saving mode).
  const POOL_WORKERS=4,POOL_SIZE={n:0};
  // A solve's time budget on a worker (repourParallel options.budgetMs), and the pool's watchdog
  // behind it (worker-pool.js watchdogMs, where the pool has one: a worker that posts nothing).
  const POUR_BUDGET_MS=60000,FAIL=Symbol("failed");
  const solveVersion=()=>(globalThis.WaffleEngine?.variant||"js")+(globalThis.WafflePourPreview?.source?":preview":":plain");
  // Partitioned solves in progress on each pool (repourParallel run): planning is sliced, so the
  // pool looks idle until its first pieces are posted. One large pour partitions at a time.
  const PARTITIONING=new WeakMap();
  // A crashed solve is retried once in a fresh worker, then fails (the pour keeps its copper); only
  // where no worker can start does a solve run here, in idle time with its budget (mainSolve).
  const workerPool=()=>globalThis.WaffleWorkerPool;
  const solvePool=()=>{const n=POOL_SIZE.n||POOL_WORKERS;return workerPool()?.get?.(n===POOL_WORKERS?"pour-solve":"pour-solve-"+n,solveSource,{size:n,reserveCores:0,local:t=>t.groups||t.componentMode||t.previewOnly?null:mainSolve(t),sourceVersion:solveVersion,watchdogMs:2*POUR_BUDGET_MS})||null;};
  // ---- a pour solve on the editor's thread (no worker can run it)
  // In the page it runs only in idle time (WaffleFollow, client "pour-solve"): the JS core in steps (one per
  // phase), the Rust/WebAssembly core as one step that cannot be cut. No step starts while the user
  // drags or types (interacting()). The budget counts the time of the steps: past it the solve stops
  // and is answered with error.budget (the pour keeps its copper, the pourFailed path). A solve
  // whose predicted time (its edges × the measured rate) is past the budget is not started at all.
  // mainSolve(task, {budgetMs, interacting}) -> Promise with cancel() (rejects {cancelled}).
  const MAIN={rate:.002,runs:0,failed:0,seq:0,input:null,last:null};
  function inputWatch(){
    if(MAIN.input||typeof globalThis.addEventListener!=="function")return;
    const st=MAIN.input={key:-Infinity,down:false},o={capture:true,passive:true};
    globalThis.addEventListener("keydown",()=>{st.key=now();},o);
    globalThis.addEventListener("pointerdown",()=>{st.down=true;},o);
    for(const t of ["pointerup","pointercancel","blur"])globalThis.addEventListener(t,()=>{st.down=false;},o);
  }
  // A drag (the editor's, or any pointer held down) or typing (a key in the last 800 ms).
  function interacting(){
    try{if(editorDrag())return true;}catch{/* no editor */}
    const st=MAIN.input;return !!st&&(st.down||now()-st.key<800);
  }
  function taskEdges(task){
    if(task.packed){let n=0;for(let k=0;k<task.nShapes;k++)n+=task.head[4*k+2]>>1;return n;}
    const sh=task.shapes;
    if(sh instanceof CORE.ShapeStore){let n=0;for(let k=0;k<sh.length;k++)n+=sh.ringWords(k)>>1;return n;}
    let n=0;for(const s of sh||[])n+=s.ring.length>>1;return n;
  }
  function mainSolve(task,o={}){
    const budget=o.budgetMs??POUR_BUDGET_MS,busy=o.interacting||interacting,edges=taskEdges(task);
    inputWatch();
    let cancelled=false,reject=null;
    const F=globalThis.WaffleFollow,WAITV=F?F.WAIT:MAIN; // (only a page has loaded it)
    const promise=new Promise((ok,no)=>{
      reject=no;
      const predicted=edges*MAIN.rate;
      if(predicted>budget){MAIN.failed++;no(Object.assign(Error("budget"),{budget,predicted:Math.round(predicted),main:true}));return;}
      const g=CORE.solveSteps(task);let active=0;
      function* driver(){
        for(;;){
          if(cancelled)return;
          if(busy()){yield WAITV;continue;}
          const t=now();let r;
          try{r=g.next();}catch(e){no(e);return;}
          active+=now()-t;
          if(r.done){MAIN.runs++;MAIN.last={edges,ms:active};if(edges>1000)MAIN.rate=Math.max(MAIN.rate*.5,.7*MAIN.rate+.3*active/edges);ok(r.value);return;}
          if(active>budget){try{g.return(undefined);}catch{/* stopped */}MAIN.failed++;no(Object.assign(Error("budget"),{budget,main:true}));return;}
          // Before an uncut step the slice ends, so that step starts a fresh idle slice.
          yield r.value==="atomic"?WAITV:undefined;
        }
      }
      if(F){
        if(!F.clients().includes("pour-solve"))
          F.client({id:"pour-solve",owner:"pours",manual:true,key:d=>d.key,reads:()=>null,due:()=>false,start:d=>d.run()});
        F.queue("pour-solve",{id:"pour-solve",kind:"pcb",key:"pour-solve:"+(++MAIN.seq),run:driver},"idle");
        return;
      }
      // In a worker or a headless run: 8 ms at a time, so that a message can come between.
      const it=driver(),pump=()=>{
        const t0=now();
        for(;;){const r=it.next();if(r.done)return;if(r.value===WAITV||now()-t0>=8)break;}
        setTimeout(pump,busy()?50:0);
      };
      setTimeout(pump,0);
    });
    return Object.assign(promise,{cancel(){
      if(cancelled)return;
      cancelled=true;reject?.(Object.assign(Error("cancelled"),{cancelled:true}));
    }});
  }
  // The pool module is small and lazy: fetched once this module loads, so Repour All finds it.
  try{if(!workerPool()&&typeof Worker==="function")globalThis.WaffleLazy?.need?.("WaffleWorkerPool")?.catch?.(e=>globalThis.WaffleNavHost?.info?.(e.message));}catch{/* serial repour */}
  // The Repour All progress display and its display-only preview (worker source reads the preview: fetched before the first worker starts).
  try{if(typeof Worker==="function"){if(!globalThis.WafflePourAnim)globalThis.WaffleLazy?.need?.("WafflePourAnim")?.catch?.(e=>globalThis.WaffleNavHost?.info?.(e.message));if(!globalThis.WafflePourPreview)globalThis.WaffleLazy?.need?.("WafflePourPreview")?.catch?.(e=>globalThis.WaffleNavHost?.info?.(e.message));}}catch{/* no animation */}
  // One forward pass over pourDependencies' ordered list. A pour closes when any earlier prerequisite is already closed.
  function forwardMarkPrerequisites(list,deps,accept,prerequisiteMarked,mark){
    list.forEach((p,j)=>{if(accept(p,j)&&deps[j].some(prerequisiteMarked))mark(p,j);});
  }
  // For each pour in list order, the earlier pours whose copper it may read (indices, ascending).
  // Conservative: same layer, not both of one net, outline boxes within the clearance plus 1 mm.
  function pourDependencies(doc,defs,list,options={},retained){
    const previous=new Map(),copper=layerRows(),reach=options.ruleReach||ruleReach(doc,pourRules(doc,options),options);
    for(const r of retained||[])if(r.polygon!=null&&Array.isArray(r.bounds)){
      if(!previous.has(r.polygon))previous.set(r.polygon,[]);
      previous.get(r.polygon).push(r);
    }
    return list.map((owner,j)=>{
      const deps=[],P=settings(owner),o=(P.outline||[]).filter(p=>Array.isArray(p)&&finite(p[0])&&finite(p[1])),w=o.length?boxOf(o.flatMap(p=>[+p[0],+p[1]])):null;
      const pours=w&&!P.cutout&&!P.shelved;
      if(pours&&COPPER.test(P.layer)&&copper.count(P.layer)){
        let c=null;try{c=clearanceFor(doc,P,{...options,defs,owner});}catch(e){if(!(e instanceof RuleError))throw e;}
        const near=(b,net,upstream)=>{
          let m=1;
          try{m+=+c(net||"","poly",upstream)||0;}catch(e){if(!(e instanceof RuleError))throw e;return true;}
          return b[0]-m<=w[2]&&b[2]+m>=w[0]&&b[1]-m<=w[3]&&b[3]+m>=w[1];
        };
        // No rule keeps a pour farther away than this. Where a rule can fail, all are asked: how near is then not known.
        const most=1.001+clearanceReach(P,reach),area=!c||c.measures?null:[w[0]-most,w[1]-most,w[2]+most,w[3]+most];
        copper.each(P.layer,area,({i,b,net,upstream})=>{
          if(deps.at(-1)===i)return;
          const sameNet=!!P.net&&net===P.net;
          if(sameNet){
            if(P.removeDeadCopper&&b[0]-TOUCH<=w[2]&&b[2]+TOUCH>=w[0]&&b[1]-TOUCH<=w[3]&&b[3]+TOUCH>=w[1])deps.push(i);
          }else if(!c||near(b,net,upstream))deps.push(i);
        });
      }
      if(pours)copper.add(P.layer,{i:j,b:w,net:P.net,upstream:owner},w);
      for(const r of previous.get(owner.id)||[])copper.add(r.layer,{i:j,b:r.bounds,net:r.net,upstream:owner},r.bounds);
      return deps;
    });
  }
  // What the canvas shows (noteView, called by the renderers after a board frame): pours in view
  // are prepared and solved first. Only the order of work changes, never the copper.
  const VIEW={box:null,px:0,doc:null};
  // The board is held weakly: the last view noted must not keep a closed project's board alive.
  function noteView(box,pxPerMm,doc){if(Array.isArray(box)&&box.length===4){VIEW.box=box;VIEW.px=+pxPerMm||0;VIEW.doc=doc?new WeakRef(doc):null;}}
  const viewIs=doc=>VIEW.doc==null||VIEW.doc.deref()===doc;
  // Main-thread slices of a pooled run: about SLICE_MS of work, then the browser gets a turn.
  const POOL_SLICE_MS=6;
  function stopRun(run){if(run){run.stopped=true;run.cancel?.();}}
  const yieldTurn=(()=>{
    let channel=null;
    const pending=[];
    return ()=>new Promise(resolve=>{
      if(typeof MessageChannel!=="function"){setTimeout(resolve,0);return;}
      if(!channel){
        channel=new MessageChannel();
        channel.port1.onmessage=()=>{
          const next=pending.shift();
          if(!pending.length)channel.port1.unref?.();
          next?.();
        };
        channel.port2.unref?.();
      }
      if(!pending.length)channel.port1.ref?.();
      pending.push(resolve);
      channel.port2.postMessage(0);
    });
  })();
  // repourAll's result (without signatures), the solves on `pool` (default: the shared pour pool;
  // without one, each solve runs here after a macrotask). Every pour runs pourSteps: stage 1 of every
  // pour goes to the pool at once, stage 2 as soon as the pours it reads are done. The main-thread
  // steps (shape gathering, earlier copper, encoding) run in slices of about POOL_SLICE_MS between
  // turns of the browser, pours in view first, then in pour order. The copper is that of
  // repourAll whatever the order solves come back in (tests/parallel-equivalence.cjs).
  // options.active(): false stops the run (resolves null). options.onProgress({done, total}),
  // options.onSolving(id, stage), options.onDone(id, regions): for the editor's progress display.
  // options.concurrency: at most this many solves at once (speculation: 1).
  // options.idle(ms): work for the caller while every pour waits on a solve (Repour All: the commit
  // plan's board pass, the paths of pours already done); runs about ms, true while more is left.
  // A stage 1 task sent to the worker that keeps its pour's plan (route: a live refill's sticky solvers)
  // goes with a token; a task sent before goes with that token as its base and the places a mend has
  // written since (task.changes), so the worker hashes and matches only those (PourCore plannedGroups).
  // A worker whose plan is of another task (a solve that failed, a fresh worker) plans as before.
  const TASK_CHANGES=4096;let taskTokens=0,storeTokens=0;
  function follow(task,route){
    if(!route||route.stage!==1||!(task.shapes instanceof CORE.ShapeStore||Array.isArray(task.shapes)))return null;
    const base=task.sentToken??null,changes=task.changes,lost=!!task.changesLost,token=++taskTokens;
    task.sentToken=token;task.changes=[];task.changesLost=false;
    return base!=null&&changes&&!lost?{token,base,changed:Int32Array.from(changes)}:{token};
  }
  async function repourParallel(doc,defs,options={},pool=solvePool()){
    const t0=now(),only=options.only?new Set(options.only):null,previous=WaffleCopper.regions(doc),control=options.control;
    const active=()=>!control?.stopped&&(!options.active||options.active());
    const ctx=runContext(doc,defs,{...options,slices:true}),{list,regionsOf,rc}=ctx,n=list.length;
    const statsOf=new Array(n),gens=new Array(n),send=new Array(n),state=new Uint8Array(n),started=new Uint8Array(n),failed=[],blocked=[];// 0 runnable, 1 solving, 2 waiting, 3 done
    const budget=options.budgetMs??POUR_BUDGET_MS;
    // To a worker, tasks go packed (CORE.pack: two transferred buffers instead of a structured clone),
    // except Stage 1 ShapeStores on a sticky solver pool, which transfer the packed store once and
    // send compact patch/splice deltas thereafter.
    const run=(task,progress,route,at)=>{
      // Without a pool: on this thread, in idle time, within the budget (mainSolve).
      if(!pool){
        if(task.shapes instanceof CORE.ShapeStore&&task.shapes.remote)return Object.assign(Promise.reject(Object.assign(Error("need-store"),{needStore:true})),{cancel(){}});
        return mainSolve(task,{budgetMs:budget>0?budget:Infinity});
      }
      const post=(t,progress,withFollow=false)=>{
        if(route?.stage===1&&pool.hasStore&&t.shapes instanceof CORE.ShapeStore&&!t.previewOnly){
          const st=t.shapes,base=st.baseToken||st.storeToken,has=!!base&&pool.hasStore(route,base);
          if(st.remote&&!has)return Object.assign(Promise.reject(Object.assign(Error("need-store"),{needStore:true})),{cancel(){}});
          const prevSent=t.sentToken??null,prevCh=t.changes,prevLost=!!t.changesLost;
          t.changes=[];t.changesLost=false;
          const {shapes,anchors,changes,changesLost,sentToken,...rest}=t;
          if(has&&st.pendingSplice){
            t.sentToken=null;
            const {wire,transfer}=st.takeSpliceWire();
            return pool.run({...rest,nShapes:st.length,storeOp:"splice",store:wire},transfer,progress,null,route,at);
          }
          if(has&&st.pendingPatch){
            t.sentToken=null;
            const {wire,transfer}=st.takePatchWire(++storeTokens);
            return pool.run({...rest,nShapes:st.length,storeOp:"patch",store:wire},transfer,progress,null,route,at);
          }
          if(has&&st.remote){
            t.sentToken=null;
            return pool.run({...rest,nShapes:st.length,storeOp:"noop",store:{baseToken:base,token:base}},[],progress,null,route,at);
          }
          st.storeToken=++storeTokens;st.baseToken=st.storeToken;st.pendingPatch=null;st.pendingSplice=null;
          t.sentToken=st.storeToken;
          const {wire,transfer}=st.toFullWire(st.storeToken);
          const msg={...rest,nShapes:st.length,storeOp:"full",store:wire};
          if(withFollow&&prevSent!=null&&prevCh&&!prevLost){msg.base=prevSent;msg.changed=Int32Array.from(prevCh);transfer.push(msg.changed.buffer);}
          return pool.run(msg,transfer,progress,null,route,at);
        }
        const followed=withFollow?follow(t,route):null;
        const move=typeof t.rebuild==="function",pk=CORE.pack(t,move);
        delete pk.task.changes;delete pk.task.changesLost;delete pk.task.sentToken;
        if(followed){Object.assign(pk.task,followed);if(followed.changed)pk.transfer.push(followed.changed.buffer);}
        return pool.run(pk.task,pk.transfer,progress,move?()=>({...t,componentData:t.rebuild()}):t,route,at);
      };
      const workers=Math.min(pool.size,options.concurrency??Infinity,options.limit?.()??Infinity);
      if(!pool.available||pool.busy||PARTITIONING.get(pool)||workers<2)return post(task,progress,true);
      const plan=CORE.partitionSteps(task,workers);
      if(plan.next().done)return post(task,progress);
      PARTITIONING.set(pool,(PARTITIONING.get(pool)||0)+1);
      const jobs=new Set();let stopped=false;
      const send=(t,p)=>{
        if(stopped)throw Object.assign(Error("cancelled"),{cancelled:true});
        const job=post(t,p);jobs.add(job);
        return Object.assign(job.finally(()=>jobs.delete(job)),{cancel:job.cancel});
      };
      // One step's pieces, in order. A piece that answers null (no exact component result) ends
      // the step at once: its siblings are cancelled and the whole task solves in one job.
      const gather=tasks=>new Promise((ok,no)=>{
        const out=new Array(tasks.length),mine=tasks.map(t=>send(t));let left=tasks.length;
        mine.forEach((job,i)=>job.then(v=>{
          if(v){out[i]=v;if(!--left)ok(out);return;}
          for(const other of mine)if(other!==job)other.cancel?.();
          ok(out.fill(null));
        },no));
      });
      const promise=(async()=>{
        const planned=await driveSlices(plan,()=>!stopped);
        const batches=planned?.value;
        if(!batches)return send({...task,unpartitioned:true},progress);
        if(progress&&task.previewOpts)send({...task,previewOnly:true},progress).catch(()=>{});
        const steps=CORE.componentSteps(task,batches);let r=steps.next();
        while(!r.done)r=steps.next(await gather(r.value));
        return r.value||await send({...task,unpartitioned:true,previewOpts:undefined});
      })().finally(()=>{for(const job of jobs)job.cancel?.();PARTITIONING.set(pool,PARTITIONING.get(pool)-1);});
      return Object.assign(promise,{cancel(hard){stopped=true;for(const job of jobs)job.cancel?.(hard);}});
    };
    const requested=Math.max(1,options.concurrency||Infinity),concurrency=()=>Math.max(1,Math.min(requested,pool?.size||1,options.limit?.()??Infinity));
    const inflight=REUSE.inflight,held=new Set();
    const solve=(task,hash,pv,route,at)=>{
      let entry=hash&&inflight.get(hash);
      if(entry)REUSE.stats.joined++;
      else{
        if(pv)task.previewOpts=pv.opts;
        const answer=run(task,pv?.done,route,at);
        entry={answer,hash,owners:0,done:false};
        if(hash)inflight.set(hash,entry);
        const done=()=>{entry.done=true;if(hash&&inflight.get(hash)===entry)inflight.delete(hash);};
        answer.then(done,done);
      }
      if(!held.has(entry)){held.add(entry);entry.owners++;}
      return entry;
    };
    function release(entry){
      if(!held.delete(entry)||--entry.owners||entry.done)return;
      if(entry.hash&&inflight.get(entry.hash)===entry)inflight.delete(entry.hash);
      entry.answer.cancel?.();
    }
    // Pours in view first (VIEW), then pour order.
    const vb=viewIs(doc)?VIEW.box:null;
    const order=list.map((p,j)=>j);
    if(vb){
      const inView=list.map(p=>{const o=(settings(p).outline||[]).filter(q=>Array.isArray(q)&&finite(q[0])&&finite(q[1]));if(o.length<3)return false;const b=boxOf(o.flatMap(q=>[+q[0],+q[1]]));return b[0]<=vb[2]&&b[2]>=vb[0]&&b[1]<=vb[3]&&b[3]>=vb[1];});
      order.sort((a,b)=>(inView[b]?1:0)-(inView[a]?1:0)||a-b);
    }
    // A live refill knows what each pour cost last time (its session): the heaviest pours start first,
    // and with them the pours they wait for, so the longest chain of solves is not also the last begun.
    const sessions=options.area?.sessions;
    if(sessions?.size){
      const cost=new Float64Array(n);
      for(let j=0;j<n;j++)if(!only||only.has(list[j].id))cost[j]=sessions.get(list[j].id)?.cost||0;
      for(let j=n-1;j>=0;j--)for(const i of ctx.deps[j])if(cost[i]<cost[j])cost[i]=cost[j];
      order.sort((a,b)=>cost[b]-cost[a]||a-b);
    }
    let left=n,error=null,wake=null,main=0,longest=0;
    for(let j=0;j<n;j++){
      if(only&&!only.has(list[j].id)){regionsOf[j]=ctx.copperOf(list[j].id);state[j]=3;left--;}
      else gens[j]=guardedPourSteps(ctx,j);
    }
    // Solves waiting for a free slot (conc), best first: in view, then pour order, stage 2 before stage 1.
    const queued=[];let flying=0;
    const cancel=()=>{queued.length=0;for(const entry of held)release(entry);wake?.();};
    if(control)control.cancel=cancel;
    const rank=new Int32Array(n);order.forEach((j,k)=>rank[j]=k);
    const better=(x,y)=>rank[x.j]<rank[y.j]||rank[x.j]===rank[y.j]&&x.stage>y.stage;
    const routeOf=q=>q.id!=null?{id:q.id,stage:q.stage,part:q.part}:null;
    // A pool whose workers keep each pour's caches (the live refill's solvers: slotFor) is given a
    // solve only for a free worker: the best solve waiting for that worker, else the best one waiting
    // for a busy worker that this one would finish sooner without the cache (cold) than its own worker
    // with it, counting what that worker has still to run before it. The solve's key then moves to
    // this worker (moved). A worker's own queue so never holds a solve while another worker is free,
    // and the best solve waiting for a worker is the next it runs.
    const slotted=!!pool?.slotFor;
    const moved=(q,s)=>{
      if(q.task?.shapes instanceof CORE.ShapeStore&&q.task.shapes.remote)return false;
      const c=pool.cost(routeOf(q));
      if(!c||c.warm<0&&c.cold<0)return true;
      if(c.cold<0)return false;
      let wait=pool.left(q.slot);
      for(const x of queued)if(x!==q&&x.slot===q.slot&&better(x,q)){const e=pool.cost(routeOf(x));if(e)wait+=Math.max(e.warm,e.warm<0?e.cold:0,0);}
      return c.cold<wait+Math.max(c.warm,0);
    };
    const pick=()=>{
      for(let s=0;s<pool.size;s++){
        if(!pool.free(s))continue;
        let own=-1,other=-1;
        for(let k=0;k<queued.length;k++){
          const q=queued[k];
          if(q.slot===s||q.slot<0){if(own<0||better(q,queued[own]))own=k;}
          else if(pool.free(q.slot))continue;
          else if((other<0||better(q,queued[other]))&&moved(q,s))other=k;
        }
        if(own>=0||other>=0)return [own>=0?own:other,s];
      }
      return null;
    };
    const anyFree=()=>{for(let s=0;s<pool.size;s++)if(pool.free(s))return true;return false;};
    // Room to prepare another pour: one prepared solve per worker; with free workers that no waiting
    // solve goes to, up to two.
    const room=()=>queued.length<concurrency()||slotted&&queued.length<2*concurrency()&&anyFree();
    const pump=()=>{
      while(!error&&active()&&flying<concurrency()&&queued.length){
        let b=0,at;
        if(slotted){const p=pick();if(!p)break;[b,at]=p;}
        else for(let k=1;k<queued.length;k++)if(better(queued[k],queued[b]))b=k;
        const q=queued.splice(b,1)[0];
        let entry;
        try{
          options.onSolving?.(list[q.j].id,q.stage);
          const preview=q.stage===1&&q.job&&options.preview?options.preview(list[q.j].id,q.job,q.task):null;
          entry=solve(q.task,q.hash,preview&&{...preview,done:value=>{if(active())preview.done(value);}},routeOf(q),at);
        }catch(e){error=e;break;}
        flying++;
        // The time budget: a solve still running after budgetMs is cancelled (its worker is stopped)
        // and the pour keeps its previous copper. Without workers mainSolve keeps the budget itself.
        let timedOut=false;
        const timer=pool&&budget>0?setTimeout(()=>{timedOut=true;entry.answer.cancel?.(true);},budget):0;
        entry.answer.then(v=>{clearTimeout(timer);release(entry);flying--;if(!error&&active()){if(slotted)eachArray(v?.islands,a=>{if(a?.buffer)arrived.add(a.buffer);});if(q.stage===1&&q.task?.shapes instanceof CORE.ShapeStore&&!q.task.shapes.remote&&pool?.hasStore?.(routeOf(q),q.task.shapes.storeToken))q.task.shapes.detach();send[q.j]=v;state[q.j]=0;pump();}wake?.();},e=>{
          clearTimeout(timer);release(entry);flying--;
          if(!error&&active()){
            // A pour's own failure (error, crash, hang, budget) fails that pour only; a cancel from elsewhere stops the run.
            if(e?.cancelled&&!e.hung&&!timedOut)error=e;
            else{send[q.j]={[FAIL]:timedOut?Object.assign(Error("budget"),{budget}):e};state[q.j]=0;pump();}
          }
          wake?.();
        });
      }
    };
    const ready=j=>state[j]===0||state[j]===2&&ctx.deps[j].every(i=>regionsOf[i]!==undefined);
    try{while(left>0){
      if(!active()||error)break;
      const waiting=options.beforeSlice?.();if(waiting){await waiting;continue;}
      const t=now();let ran=false;
      // Keep at most one prepared task per worker waiting in memory (room): a pour starts only while
      // there is room, but a pour already started always goes on (its solve came back, it paused, the
      // pours it waits for are done), so finishing it and posting its next stage never wait for the
      // solves of others to be taken.
      for(;;){
        let j=-1;const fresh=room();
        for(const k of order)if(gens[k]&&state[k]!==1&&state[k]!==3&&(fresh||started[k])&&ready(k)){j=k;break;}
        if(j<0)break;
        ran=true;started[j]=1;
        const v=send[j];send[j]=undefined;
        let r;
        try{r=v&&v[FAIL]?gens[j].throw(v[FAIL]):gens[j].next(v);}catch(e){error=e;break;}
        if(r.done){
          regionsOf[j]=r.value.regions;statsOf[j]=r.value.stats;state[j]=3;gens[j]=null;left--;
          if(r.value.blocked)blocked.push(list[j].id);
          else if(r.value.failed)failed.push(failedPour(list[j],r.value.failed));
          options.onDone?.(list[j].id,r.value.regions);options.onProgress?.({done:n-left,total:n});
        }
        else if(r.value===WAIT)state[j]=2;
        else if(r.value===PAUSE)state[j]=0;
        else{state[j]=1;if(slotted)r.value.slot=r.value.id!=null?pool.slotFor(routeOf(r.value),r.value.task):-1;queued.push(r.value);pump();}
        if(now()-t>=POOL_SLICE_MS)break;
      }
      main+=now()-t;longest=Math.max(longest,now()-t);
      if(left<=0||error||!active())break;
      const more=order.some(k=>gens[k]&&state[k]!==1&&(started[k]||room())&&ready(k));
      if(more||ran&&now()-t>=POOL_SLICE_MS)await yieldTurn();
      else if(options.idle&&flying){const ti=now(),go=options.idle(POOL_SLICE_MS);main+=now()-ti;if(go)await yieldTurn();else await new Promise(r=>{wake=()=>{wake=null;r();};});}
      else if(flying)await new Promise(r=>{wake=()=>{wake=null;r();};});
      else throw Error("The polygon pour could not continue.");
    }}finally{if(control?.cancel===cancel)control.cancel=null;cancel();}
    if(error){if(!active())return null;throw error;}
    if(!active())return null;
    const perPolygon={};
    for(let j=0;j<n;j++)if(statsOf[j])perPolygon[list[j].id]=statsOf[j];
    const seenSameNet=new Map();
    for(let pass=0;pass<n;pass++){
      const rerun=nextSameNetRevival(ctx,only,perPolygon,seenSameNet);
      if(!rerun.length)break;
      for(const j of rerun){
        if(!active())return null;
        const gen=guardedPourSteps(ctx,j);
        let step=gen.next();
        while(!step.done){
          if(step.value===PAUSE||step.value===WAIT){await yieldTurn();if(!active())return null;step=gen.next();continue;}
          try{const v=await run(step.value.task,null,routeOf(step.value));if(!active())return null;step=gen.next(v);}
          catch(e){if(!active())return null;step=gen.throw(e);}
        }
        const r=step.value;
        regionsOf[j]=r.regions;
        if(r.blocked){if(!blocked.includes(list[j].id))blocked.push(list[j].id);}
        else if(r.stats)perPolygon[list[j].id]=r.stats;
        if(r.failed)failed.push(failedPour(list[j],r.failed));
        options.onDone?.(list[j].id,r.regions);
      }
    }
    const unverified=unverifiedPours(ctx,perPolygon,blocked),poured=[];
    for(const r of regionsOf)poured.push(...r);
    // main: this thread's time in the run (prepare, reuse checks, finish), for the energy figures.
    return {regions:poured,failed,blocked,unverified,stats:{ms:now()-t0,main,longest,polygons:perPolygon,parallel:pool?pool.size:0,reuseSeq:rc?rc.seq:null}};
  }
  // A step generator run in slices of about POOL_SLICE_MS (signatures, path warming before a commit).
  async function driveSlices(gen,still){
    let main=0;
    for(;;){
      const t=now();let r;do r=gen.next();while(!r.done&&now()-t<POOL_SLICE_MS);
      main+=now()-t;
      if(r.done)return {value:r.value,main};
      await yieldTurn();if(!still())return null;
    }
  }
  // Repour All in the editor: the solves on the pool, then one edit that stores the copper (one
  // undo step). The main thread only runs short slices, so the board pans, zooms and selects at
  // frame rate meanwhile, and editing goes on: an edit that lands meanwhile starts the run again on
  // the new board, where the pours it did not reach are handed back by the reuse book (and solves
  // still in flight are joined), so only the affected pours pour again.
  // While it runs, WafflePourAnim (pour-anim.js, when loaded) shows progress on the pours' outlines
  // and reveals each pour's copper as it is done; the commit stores exactly that copper.
  let pooled=null;
  // Expected wall time of a Repour All: the last run's, else the pours' last solve times.
  function expectMs(doc){
    if(REUSE.last?.ms&&REUSE.last.doc===doc?.id)return REUSE.last.ms;
    let ms=0;for(const p of polygons(doc)){const e=reuseEntry(doc,p.id);ms+=e?.stats?.ms||0;}
    return ms||Infinity;
  }
  // The fast, approximate copper of a pour (pour-preview.js: the pour predicate sampled on the screen's
  // pixel grid, under a pixel off at the current zoom) for the progress display only: the worker
  // posts it before the exact solve of the same task (no second copy of the task). It is stage 1's
  // copper (earlier pours not yet cleared), encoded here and handed to WafflePourAnim.preview; it
  // never reaches the document, Gerber, DRC, connectivity or a save, and the exact copper replaces it.
  // Only while the animation shows (its begin() said so) and when the preview is worth it (worthIt).
  function previewFor(A,showing,doc,id,job,task,token){
    const PV=globalThis.WafflePourPreview;
    if(!showing||!PV?.worthIt||typeof A?.preview!=="function"||A.needsPreview?.(token,id)===false)return null;
    const mine=VIEW.box&&viewIs(doc),px=mine&&VIEW.px>0?VIEW.px:4,pixel=job.S/px;
    const view=mine?[(VIEW.box[0]-job.ox)*job.S,(VIEW.box[1]-job.oy)*job.S,(VIEW.box[2]-job.ox)*job.S,(VIEW.box[3]-job.oy)*job.S]:undefined;
    let w;try{w=PV.worthIt(task,{pixel,view,engine:globalThis.WaffleEngine?"wasm":"js"});}catch{return null;}
    if(!w.worth)return null;
    return {opts:{pixel,view},done:pv=>{
      try{
        const stats={};
        /** @type {ReturnType<typeof encode>[] & {stats?: typeof stats}} */
        const regions=[];regions.stats=stats;
        const out=finish({...job,final:undefined,arcs:null,regions,stats},{...pv,final:true});
        for(const r of out)r.preview=true;
        A.preview(token,id,out);
      }catch{/* display only */}
    }};
  }
  // current() as steps: the signatures hashed in chunks.
  function* currentSteps(doc,defs,options,keepBasis){
    const d=doc?.pcbDrawing;
    if(!d||d.sourceFill)return false;
    if(!readableVersion(d))return false;
    const basis=yield* polygonBasisSteps(doc,defs,options,SLICE_CHUNK);
    keepBasis?.(basis);
    const sigs=yield* regionSignatureSteps(basis,d.pours||[],SLICE_CHUNK);
    yield* priorSignatureSteps(doc,defs,options,sigs,SLICE_CHUNK);
    return !staleFromSignatures(doc,sigs).length&&!replacesArtwork(doc,defs,options);
  }
  // Verify stored artwork and fingerprint physical inputs while the worker
  // solves. A revision change discards the whole plan. New copper contributes
  // only the earlier-region suffix once the workers have finished.
  function planAhead(doc,defs,options,basis){
    const P=globalThis.WafflePCBPours,list=polygons(doc),out={sig:null,basis},queue=[];
    const base=(function*(){
      const drawing=doc.pcbDrawing,project=copperProject(doc,options);
      // Custom geometry/rule options have their own input basis. A normal edit
      // can use the verdict already established for the exact editor revision.
      const ordinary=Object.keys(options).every(k=>["project","only","signal","budgetMs","concurrency"].includes(k));
      const check=drawing?.sourceFill&&ordinary&&sourceChecks.get(inspectCopper(doc,defs,{project},true));
      if(check && check.revision===revisionOf(live.host)){out.publication=check;out.basis=check.basis;out.sig=check.sig;}
      else if(drawing?.sourceFill&&P?.signatureSteps){
        const saved=doc.sourcePourSignature??drawing.sourceHatchSignature;
        const publication={drawing,saved};
        publication.verified=!!(yield* P.heldStampSteps(saved,doc,defs,project,true,options.rules,publication,SLICE_CHUNK));
        out.publication=publication;
        out.sig=publication.sig;
      }
      if(!canPlanCommit(doc,options))return;
      out.basis||=yield* polygonBasisSteps(doc,defs,options,SLICE_CHUNK);
      if(!out.sig&&P?.signatureSteps){
        const view=drawing?.sourceFill?{...doc,pcbDrawing:{...drawing,sourceFill:false}}:doc;
        out.sig=yield* P.signatureSteps(view,defs,SLICE_CHUNK,project,false,options.rules);
      }
    })();
    let baseDone=false;
    function* doneSteps(id,regions){
      const at=list.findIndex(p=>p.id===id);if(at<0)return;
      const reach=ruleReach(doc,pourRules(doc,options),options);
      const prior=list[at],later=list.slice(at+1).filter(q=>q.layer===prior.layer&&!(q.net&&q.net===prior.net)).map(q=>signatureArea(settings(q),reach)),keys=later.map(a=>a.join(","));
      for(const r of regions){
        if(P?.warm){P.warm(r);yield;}
        const b=r.bounds;if(!Array.isArray(b))continue;
        for(let q=0;q<later.length;q++){const area=later[q];if(!(b[0]>area[2]||b[2]<area[0]||b[1]>area[3]||b[3]<area[1])){regionWords(r,area,keys[q]);yield;}}
      }
    }
    function* rest(){
      if(!baseDone){yield* base;baseDone=true;}
      while(queue.length){const g=queue[0];let x=g.next();while(!x.done){yield;x=g.next();}queue.shift();}
    }
    let g=null;
    return {out,rest,done:(id,regions)=>{queue.push(doneSteps(id,regions));},
      step:ms=>{const t=now();g=g||rest();let x;do x=g.next();while(!x.done&&now()-t<ms);if(x.done){g=null;return queue.length>0;}return true;}};
  }
  async function repourPooled(doc,defs,options,edit,info,pool,owned){
    const H=live.host,A=globalThis.WafflePourAnim,token={};
    // options.signal (settle(): fabrication outputs waiting for the fill): an abort stops the run, nothing is committed.
    const signal=options.signal,stop=()=>stopRun(token.control);
    // A drag moves the copper as it goes, and Escape takes all of that back: the fill waits for its end.
    let rev=revisionOf(H);const still=()=>owned()&&revisionOf(H)===rev&&!H.drag?.()?.before;
    pooled=token;signal?.addEventListener?.("abort",stop,{once:true});
    const t0=now(),w0=pool?.stats?.().workerMs||0,s0={...REUSE.stats};let main=0,restarts=0;
    try{
      // The stale check also prepares the commit's board inputs for this revision.
      await yieldTurn();if(!owned())return;
      rev=revisionOf(H);let basis=null;
      const rev0=rev,up=await driveSlices(currentSteps(doc,defs,options,value=>{basis=value;}),still);
      if(!owned())return;
      const before=earlierPours(doc).length;
      if(up?.value&&!before&&rev0===revisionOf(H)){info("Polygon pours are up to date");return;}
      // This run fills every pour. A live refill beside it would fill them all twice, and its commit
      // would start this run again: the live refill is stopped, none is due until this run is over
      // (refillDue; a Save waits for this one: pendingSave), and the refill worker lets go of what it kept
      // from the copper replaced here.
      if(!options.only){token.whole=doc;WaffleFollow.cancel("refill");live.client?.release();}
      if(up)main+=up.main;rev=revisionOf(H);if(rev!==rev0||H.drag?.()?.before)basis=null;
      let showing=false;try{showing=!!pool&&!!A?.begin?.({doc,ids:options.only||polygons(doc).map(p=>p.id),estimateMs:expectMs(doc),token});}catch{/* display only */}
      for(;;){
        await H.afterWorkspaceGesture?.(()=>{});
        if(!owned())return;
        const currentDefs=H.defs?.()||defs,opts={...options,project:H.project?.()||options.project};delete opts.signal;
        const ahead=planAhead(doc,currentDefs,opts,basis);basis=null;
        token.control={};
        const result=await repourParallel(doc,currentDefs,{...opts,active:still,control:token.control,
          onSolving:(id,stage)=>{try{A?.solving?.(token,id,stage);}catch{/* display only */}},
          onDone:(id,regions)=>{ahead.done(id,regions);try{A?.done?.(token,id,regions);}catch{/* display only */}},
          onProgress:p=>fillProgress(doc,p),idle:ms=>still()&&ahead.step(ms),
          preview:(id,job,task)=>previewFor(A,showing,doc,id,job,task,token)},pool);
        if(!owned())return;
        if(result)main+=result.stats.main;
        if(result?.failed?.length&&pool&&!pool.available&&await workerPool()?.runs?.()===false){pool=null;continue;}
        if(!result||!still()){rev=revisionOf(H);restarts++;continue;}
        // What planAhead has not done yet, the signatures of the new copper, then the commit. The
        // canvas paths of pours done last are built by the first frame that shows them (pours in
        // view; others when they come into view).
        const pre=await driveSlices(ahead.rest(),still);
        if(!pre){rev=revisionOf(H);restarts++;continue;}
        main+=pre.main;
        const plan=await driveSlices(commitPlanSteps(doc,currentDefs,{...opts,result,boardSig:ahead.out.sig},SLICE_CHUNK,ahead.out.basis),still);
        if(!plan||!still()){rev=revisionOf(H);restarts++;continue;}
        main+=plan.main;
        const ta=now();let applied=null;
        edit(()=>{applied=apply(doc,currentDefs,{...opts,result,plan:plan.value},ahead.out.publication);});
        if(!applied)return;
        token.whole=null;
        restamp(doc,result.stats.reuseSeq);
        const commit=now()-ta,ms=now()-t0;main+=commit;
        // The last Repour All's wall time and CPU (this thread: prepare, reuse checks, finish, signatures, the commit; workers: the solves).
        REUSE.last={doc:doc.id,ms,main,commit,restarts,worker:(pool?.stats?.().workerMs||0)-w0,solved:REUSE.stats.solved-s0.solved,
          inputHits:REUSE.stats.inputHits-s0.inputHits,taskHits:REUSE.stats.taskHits-s0.taskHits,stage1Hits:REUSE.stats.stage1Hits-s0.stage1Hits,joined:REUSE.stats.joined-s0.joined,at:Date.now()};
        try{A?.end?.(token,{committed:true});}catch{/* display only */}
        info(repouredText(applied,repouredAll(doc,before),doc,currentDefs));
        return applied;
      }
    }catch(e){
      if(!owned())return;
      info("Couldn’t repour polygon pours. " + (e?.message || e));
    }finally{
      if(pooled===token)pooled=null;
      // The user has asked for the copper: live refills that were given up are tried again too.
      if(!options.only&&owned())live.client?.again();
      // The live refill stood aside. It is due again when this run ended without its copper.
      if(token.whole)schedule();
      signal?.removeEventListener?.("abort",stop);
      try{A?.end?.(token,{committed:false});}catch{/* display only */}
      wakeSettle();
      wakeVerifying(doc);
    }
  }
  // --------------------------------------------- speculative repour (energy-aware)
  // On a strong sign that Repour All is coming (the Polygon Pours submenu or the pour context menu
  // opens, the palette query names it, or the T G chord prefix), the stale pours are solved ahead into the exact
  // reuse book (above), one solve at a time on the shared pour pool. Repour All then finds them by
  // their input key, and joins a solve still in flight. Nothing is stored in the document, so no undo
  // step and no repaint. An edit cancels unfinished work. Only in manual pour mode and while the window
  // is visible with Efficiency mode off.
  // Mode: pcb.speculativeRepour preference or speculation.setMode(): "auto" (default), "always", "off".
  const SPEC={mode:null,run:null,listening:false,
    stats:{intents:{},started:0,completed:0,stopped:0,skippedPower:0,skippedFresh:0,poursSolved:0,used:0,wasted:0,cpuMs:0,usedMs:0,wastedMs:0}};
  function specWaste(e){e.spec=false;SPEC.stats.wasted++;SPEC.stats.wastedMs+=e.stats?.ms||0;}
  function specMode(){
    if(SPEC.mode)return SPEC.mode;
    let v=null;try{v=(globalThis.WafflePref||globalThis.WafflePrefs)?.get?.("pcb.speculativeRepour");}catch{v=null;}
    return v==="off"||v==="always"?v:"auto";
  }
  function specAllowed(){
    const m=specMode();if(m==="off")return false;
    if(liveMode()==="live")return false;
    if(!editorVisible())return false;
    if(globalThis.WaffleKernelHost?.get?.("power")?.efficient?.()){SPEC.stats.skippedPower++;return false;}
    return true;
  }
  // Only clear intent starts work.
  function intent(kind,strong){
    const H=live.host;if(!H||!REUSE.on)return;
    SPEC.stats.intents[kind]=(SPEC.stats.intents[kind]||0)+1;
    if(!strong||SPEC.run||pooled!=null)return;
    const d=H.doc?.();if(!d||d.kind!=="pcb"||!(d.items||[]).some(i=>i.kind==="polygon"))return;
    if(!specAllowed())return;
    speculate(kind);
  }
  async function speculate(reason){
    const H=live.host,doc=H?.doc?.();
    if(!doc||SPEC.run||pooled!=null||doc.pcbDrawing?.sourceFill||!specAllowed())return false;
    const defs=H.defs(),rev=revisionOf(H),pool=solvePool();
    const run={doc,rev,reason};SPEC.run=run;
    const still=()=>!run.stopped&&editorVisible()&&!globalThis.WaffleKernelHost?.get?.("power")?.efficient?.()&&H.doc?.()===doc&&revisionOf(H)===rev&&pooled==null;
    try{
      await yieldTurn();
      if(!still()){SPEC.stats.stopped++;return false;}
      const up=await driveSlices(currentSteps(doc,defs,{project:H.project?.()}),still);
      if(!up||!still()){SPEC.stats.stopped++;return false;}
      if(up.value){SPEC.stats.skippedFresh++;return false;}
      SPEC.stats.started++;
      const r=await repourParallel(doc,defs,{project:H.project?.(),active:still,control:run,concurrency:1,speculative:true},pool);
      if(r)SPEC.stats.completed++;else SPEC.stats.stopped++;
      return !!r;
    }catch{SPEC.stats.stopped++;return false;}
    finally{if(SPEC.run===run)SPEC.run=null;}
  }
  // DOM intent signals (the menu bar, the palette, the pour context menu, key chords).
  function specListen(){
    const D=globalThis.document;if(!D?.addEventListener||SPEC.listening)return;SPEC.listening=true;
    const hasRepour=el=>!!el?.querySelector?.('[data-action="repour"]');
    const editable=t=>!!t&&(t.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName||""));
    try{
      // Opening the Polygon Pours submenu shows intent. Closing its menu abandons the job.
      D.addEventListener("toggle",e=>{
        const t=/** @type {HTMLDetailsElement | null} */(e.target);
        if(t?.matches?.("details.work-menu")&&!t.open&&hasRepour(t))specOnChange();
      },true);
      const sub=e=>{const s=e.target?.closest?.(".submenu");if(s&&hasRepour(s))intent("submenu",true);};
      D.addEventListener("pointerover",sub,{capture:true,passive:true});D.addEventListener("focusin",sub,true);
      // The command palette's query names the command (repour, refill, fill zones, pour).
      D.addEventListener("input",e=>{
        const t=/** @type {HTMLInputElement | null} */(e.target);
        if(t?.tagName!=="INPUT"||!t.closest?.(".nav-palette"))return;
        if(/repou|refill|fill zone|^pour|polygon pour/i.test(String(t.value||"").trim()))intent("palette",true);
        else if(SPEC.run?.reason==="palette")specOnChange();
      },true);
      D.addEventListener("close",e=>{
        const t=/** @type {Element | null} */(e.target);
        if(t?.matches?.(".nav-palette")&&SPEC.run?.reason==="palette")specOnChange();
      },true);
      // The pour context menu (it lists Repour All) once it is shown.
      D.addEventListener("contextmenu",()=>{
        const f=()=>{
          for(const m of D.querySelectorAll(".context-menu, [role=menu]")){
            if(m instanceof HTMLElement&&m.offsetParent!==null&&hasRepour(m)){intent("context",true);return;}
          }
        };
        (globalThis.requestAnimationFrame||setTimeout)(f);
      },true);
      // T then G is the Altium Tools » Polygon Pours chord prefix of T G A.
      let tAt=0;
      D.addEventListener("keydown",e=>{
        if(e.ctrlKey||e.metaKey||e.altKey||editable(e.target))return;
        const k=String(e.key||"").toLowerCase(),t=Date.now();
        if(k==="t")tAt=t;
        else if(k==="g"&&t-tAt<1500){tAt=0;intent("chord-tg",true);}
        else{tAt=0;if(k!=="shift"&&k!=="a")specOnChange();}
      },true);
    }catch{/* no DOM events */}
  }
  function specOnChange(){stopRun(SPEC.run);}
  // Repour and store in place: doc.pcbDrawing.pours holds the artwork without a pour that stays
  // (keptArtwork) and the poured regions; doc.sourcePourSignature is refreshed so canvas.pourState()
  // reads "source". Call inside ctx.edit() for undo. options.result: a repourAll result computed
  // earlier for this exact document state (live pours).
  function apply(doc,defs,options={},preparedSource){
    if(!rulesReadyForEdit(doc,options))throw Error(ruleDependency(doc,options)==="WaffleRigidFlex"?NO_REGIONS:"Load the design rules before repouring polygons.");
    const publication=preparedSource||{};
    if(doc?.pcbDrawing?.sourceFill)adopt(doc,defs,options,false,publication);
    const result=options.result||runSync(repourSteps(doc,defs,options),options.onProgress),previous=doc.pcbDrawing?.pours||[];
    const repoured=filledBy(doc,options,result),imported=importedStamp(doc,defs,options);
    // Imported pour tracks (sourcePour: hatched or pre-region Altium pours) are replaced by the new copper.
    if((doc.items||[]).some(i=>i.sourcePour!=null&&repoured.has(i.sourcePour))){
      let w=0;for(const i of doc.items)if(!(i.sourcePour!=null&&repoured.has(i.sourcePour)))doc.items[w++]=i;
      result.removedTracks=doc.items.length-w;doc.items.length=w;
    }
    // options.plan (live pours): what commitPlanSteps() computed for exactly this result.
    const plan=options.plan&&options.plan.result===result&&!result.removedTracks?options.plan:
      runSync(storedPlanSteps(doc,defs,{...options,result,boardSig:result.removedTracks?undefined:publication.sig}));
    const {kept,signatures}=plan,all=[...kept,...result.regions],drawing=doc.pcbDrawing;
    result.droppedImported=artworkOf(previous).length-kept.length;
    // An evaluated pour can have zero islands. Keep its signature through save and undo so a
    // subsequent edit can bring the copper back. A never-poured or shelved polygon has no signature.
    result.signatures=signatures;
    const old=storedInputs(doc,signatures,false,{pours:all,skip:repoured}),next={};
    for(const id of Object.keys(signatures)){
      const value=repoured.has(id)?signatures[id]:old[id];
      if(value!=null)next[id]=value;
    }
    let nextBoard;
    if(plan.boardSignatures){
      const oldBoard=drawing?.pourBoardSignatures||{};
      nextBoard={};
      for(const id of Object.keys(signatures)){
        const value=repoured.has(id)?plan.boardSignatures[id]:oldBoard[id];
        if(value!=null&&value!==next[id])nextBoard[id]=value;
      }
      if(!Object.keys(nextBoard).length)nextBoard=undefined;
    }
    if(!options.detached){noteFailures(doc,result);noteRefills(doc,result,repoured);}
    WaffleCopper.replace(doc,{pours:all,signatures:next,boardSignatures:nextBoard,version:SIGNATURE_VERSION,unverified:result.unverified,stamp:plan.sig||doc.sourcePourSignature,
      imported:kept.length?imported:undefined});
    WaffleLayers.signed.made([plan.sig,...[...repoured].map(id=>signatures[id])],doc,defs,copperProject(doc,options));
    if (!options.detached && !options.derived) {
      const bases = copperBases(doc, next, repoured, nextBoard);
      writeBases(doc, bases);
      globalThis.WaffleJournal?.wrote?.(repourHint(doc, [...bases.keys()]));
    } else {
      const bases = result.bases = replacedBases(doc, next, repoured, nextBoard);
      // A copy of the board shares its rows with the board: a row whose basis changes is copied first.
      if (options.detached && bases.size) doc.items = doc.items.map(p => bases.has(p.id) ? {...globalThis.WafflePackedBoard.plain(p)} : p);
      writeBases(doc, bases);
    }
    // options.detached (outputCopper): a copy for outputs; the document's regions keep their canvas caches.
    if(!options.detached){globalThis.WafflePCBPours?.release?.(previous,all);globalThis.WaffleCanvasFast?.releasePours?.(previous,all);releaseReuse(doc);}
    return result;
  }
  // The pours a run filled. Failed and skipped dependent pours keep their old copper and stamps for display and undo.
  function filledBy(doc,options,result){
    const ids=new Set(options.only||polygons(doc).map(p=>p.id));
    for(const f of result.failed||[])ids.delete(f.id);
    for(const id of result.blocked||[])ids.delete(id);
    return ids;
  }
  function canPlanCommit(doc,options){
    if(sourceMode(doc)==="fill")return false;
    const repoured=new Set(options.only||polygons(doc).map(p=>p.id));
    return !(doc.items||[]).some(i=>i.sourcePour!=null&&repoured.has(i.sourcePour));
  }
  // The plan of a commit still to come (storedPlanSteps), or null where apply() has first to adopt a source fill or
  // remove imported pour tracks.
  function* commitPlanSteps(doc,defs,options={},chunk=Infinity,basis){
    return options.result&&canPlanCommit(doc,options)?yield* storedPlanSteps(doc,defs,options,chunk,basis):null;
  }
  // What apply(doc, defs, {...options, result}) stores, computed without touching the document: the artwork that stays
  // (kept), the signatures over the new copper and the board signature.
  function* storedPlanSteps(doc,defs,options,chunk,basis){
    const result=options.result,drawing=doc.pcbDrawing||{annotations:{}};
    const kept=keptArtwork(doc,defs,options,result.regions,filledBy(doc,options,result));
    const d={...drawing,pours:[...kept,...result.regions]};delete d.importedPourSignature;delete d.sourceFill;delete d.sourceHatchSignature;
    const view={...doc,pcbDrawing:d};
    const rules=pourRules(doc,options);
    const signatures=basis?yield* regionSignatureSteps(basis,d.pours,chunk):
      yield* polygonSignatureSteps(view,defs,scopedBoardView(doc,defs,{...options,rules}),chunk);
    let boardSignatures=null;
    const proj=copperProject(doc,options);
    if(!options.detached&&proj?.rules!=null&&doc.rules==null&&!options.boardOnly){
      const keep=keptSigning(doc,defs,proj,null,copperModules(live.host,proj,globalThis.WaffleJournal),"board");
      boardSignatures=yield* polygonSignatureSteps(view,defs,{boardOnly:true,...(keep?{area:keep.area,keepItemHashes:keep.keepItemHashes}:null)},chunk);
      keep?.done();
    }
    // options.boardSig: P.signatureSteps of this board, computed ahead (it reads no pour).
    // (With a measured copper rule it says whether the copper was poured here, so it is made with the new copper.)
    const ahead=WafflePCBPours.measuredCopper(rules)?null:options.boardSig;
    const sig=ahead??(yield* WafflePCBPours.signatureSteps(view,defs,chunk,copperProject(doc,options),false,options.rules));
    return {result,kept,signatures,boardSignatures,sig};
  }
  // A stored contour is authored by a verified import or a committed repour. Bind its
  // exact packed rings and arcs to this polygon and the physical inputs of that fill.
  // Kept by the region's copper when the engine holds it as runs: Undo restores an older version's
  // copper into the live region object, and that version's digest is still known.
  // A region still held as text (opened from a file, or poured on this thread) is kept by its text: Undo
  // gives back an older version as a new object holding the same string, whose digest is then known.
  // Texts are kept while their total stays under TEXT_DIGESTS characters (the most recently used).
  const packedCopperHashes = new WeakMap(), textDigests = new Map(), TEXT_DIGESTS = 1 << 25;
  let textDigestChars = 0;
  function packedCopperHash(region) {
    const key = dataKey(region);
    if (typeof key === "string") {
      const own = region && typeof region === "object" ? packedCopperHashes.get(region) : null;
      if (own && own.data === key) return own.digest;
      let digest = textDigests.get(key);
      if (digest !== undefined) {
        textDigests.delete(key); textDigests.set(key, digest);
        if (region && typeof region === "object") packedCopperHashes.set(region, {data: key, digest});
        return digest;
      }
      const hash = hasher();
      hash.value(key);
      digest = hash.hex();
      if (region && typeof region === "object") packedCopperHashes.set(region, {data: key, digest});
      textDigests.set(key, digest); textDigestChars += key.length;
      for (const [t] of textDigests) { if (textDigestChars <= TEXT_DIGESTS || t === key) break; textDigests.delete(t); textDigestChars -= t.length; }
      return digest;
    }
    const by = typeof key === "object" && key ? key : region;
    let cached = packedCopperHashes.get(by);
    if (!cached || cached.data !== key) {
      // Copper held as runs is hashed from its bytes (the digest of its text, which is not joined).
      const P = globalThis.WafflePCBPours;
      let digest;
      if (by === key && P?.textDigest) digest = P.textDigest(key);
      else { const hash = hasher(); hash.value(region.data); digest = hash.hex(); }
      cached = {data:key, digest};
      packedCopperHashes.set(by, cached);
    }
    return cached.digest;
  }
  // A polygon's contours digest is a function of its regions' layer, net, count, data and arcs, in
  // order: when those are the same values as one of the last BASIS_STATES times (the data by dataKey,
  // the arcs by held Copper or array identity), the digest is the one computed then. Undo and Redo give
  // back the regions of a state seen before, so the copper is not hashed again (its arcs alone are about
  // 10 ms on a large island).
  let basisMemo = new WeakMap();const BASIS_STATES = 4;
  function copperBases(doc, inputs, ids, boardInputs, opts) {
    const parts = new Map();
    for (const id of ids) if (inputs[id]) parts.set(id, []);
    if (!parts.size) return new Map();
    const P = globalThis.WafflePCBPours, heldField = P?.heldField, copperRuns = P?.copperRuns;
    for (const r of opts?.pours ?? doc.pcbDrawing?.pours ?? []) {
      const bucket = parts.get(r.polygon);
      if (!bucket) continue;
      const dk = dataKey(r), heldArcs = heldField?.(r, "arcs") || null;
      bucket.push(r.layer, r.net, r.count, dk, heldArcs || r.arcs || null, r);
    }
    let memo = basisMemo.get(doc);
    if (!memo) basisMemo.set(doc, memo = new Map());
    const out = new Map();
    for (const [id, list] of parts) {
      let seen = memo.get(id);
      if (!seen) memo.set(id, seen = []);
      const at = seen.findIndex(e => e.docId === doc.id && e.list.length === list.length && e.list.every((x, k) => k % 6 === 5 || x === list[k]));
      let contours = at >= 0 ? seen[at].contours : null;
      if (at >= 0) seen.unshift(...seen.splice(at, 1));
      else {
        const hash = hasher();
        hash.value([doc.id, id]);
        for (let k = 0; k < list.length; k += 6) {
          const r = list[k + 5], dk = list[k + 3], arcs = list[k + 4];
          if (arcs && arcs === dk && copperRuns && dk.arcs) {
            hash.text("[");
            hash.value(r.layer); hash.value(r.net); hash.value(r.count); hash.value(packedCopperHash(r));
            hash.runArcs(copperRuns(dk));
            hash.text("]");
          } else {
            hash.value([r.layer, r.net, r.count, packedCopperHash(r), arcs]);
          }
        }
        contours = hash.hex();
        seen.unshift({docId: doc.id, list: list.map((x, k) => k % 6 === 5 ? null : x), contours});
        if (seen.length > BASIS_STATES) seen.pop();
      }
      const board = boardInputs?.[id];
      out.set(id, board && board !== inputs[id] ? {inputs:inputs[id], contours, board} : {inputs:inputs[id], contours});
    }
    return out;
  }
  // The same for a file. A pour that is not filled keeps the basis an earlier build wrote for the copper and the board of now.
  function savedBases(doc, inputs, ids, boardInputs) {
    const bases = copperBases(doc, inputs, ids, boardInputs);
    for (const {id, copperBasis} of earlierPours(doc)) {
      const now = bases.get(id);
      if (now?.contours === copperBasis.contours && basisHolds(copperBasis, now.inputs)) bases.set(id, copperBasis);
    }
    return bases;
  }
  // What a file is to say of the pours an earlier build signed, by pour: its own evidence. But where that held here and
  // does not since an edit that its version cannot see, the next reader would take it for true again: then the signature
  // that it stood for, which holds again when the edit is taken back. shown: only of pours that this very board was seen
  // current with, so that nothing found out on another copy of the design is written into it.
  const seenCurrent = new WeakMap(), misled = new WeakMap();
  WaffleCopper.savedAs(function priorBases(doc, project, shown) {
    const seen = seenCurrent.get(doc), stoodFor = p => WaffleLayers.signed.standsFor(evidenceOf(p.copperBasis));
    const before = earlierPours(doc).filter(p => stoodFor(p) && (!shown || seen?.has(evidenceOf(p.copperBasis))));
    if (!before.length) return [];
    // (The editor's own list of definitions: its report is then the one it keeps.)
    const H = live.host, defs = H?.project?.() === project && H.defs?.() || new Map(project.library.map(d => [d.id, d])), {stale} = inspectCopper(doc, defs, {project});
    if (before.some(p => stale.includes(p.id)) && !misled.has(stale)) {
      const open = earlierPours(doc).filter(p => stoodFor(p) && stale.includes(p.id)).map(p => [p.id, p.copperBasis.inputs]);
      misled.set(stale, new Set([...runSync(heldSteps(doc, defs, {project, earlier: keptSigning5(doc, defs, project)}, open))].map(([id]) => id)));
    }
    return before.map(p => [p.id, misled.get(stale)?.has(p.id) ? {...p.copperBasis, inputs: stoodFor(p)} : p.copperBasis]);
  });
  // Asks for the copper of an earlier build on a project's boards, for a host that edits boards it does not show.
  function look(project, defs) {
    for (const doc of project.documents) if (doc.kind === "pcb" && (earlierPours(doc).some(p => !WaffleLayers.signed.standsFor(evidenceOf(p.copperBasis))) || doc.pcbDrawing?.pourSignatureVersion < SIGNATURE_VERSION)) inspectCopper(doc, defs, {project});
  }
  function writeBases(doc, bases) {
    if (bases.size) for (const p of doc.items) if (bases.has(p.id)) p.copperBasis = bases.get(p.id);
  }
  // The pours whose basis names the inputs they have now: it says which copper goes with those.
  const basisNames = (doc, now) => polygonRows(doc).filter(p => typeof p.copperBasis?.contours === "string" &&
    basisHolds(p.copperBasis, now[p.id]));
  // A live refill leaves the basis of a pour as the last repour, import or save wrote it: a basis of other inputs
  // says nothing of the copper there is now. But an object put back brings its inputs back, and the fill made for
  // them can differ from that copper (the import's own, or one solved before a save rounded the board). The pour
  // would read stale behind each refill, without end, so the refill replaces the basis with that of its own copper.
  // The basis of an earlier build goes with any fill.
  function replacedBases(doc, now, filled, boardInputs) {
    const named = basisNames(doc, now).filter(p => filled.has(p.id)), before = earlierPours(doc).filter(p => filled.has(p.id));
    const bases = copperBases(doc, now, [...named, ...before].map(p => p.id), boardInputs);
    for (const p of named) if (!before.includes(p) && bases.get(p.id)?.contours === p.copperBasis.contours) bases.delete(p.id);
    return bases;
  }
  function storedInputs(doc, now, boardOnly = false, opts = null) {
    const drawing = doc.pcbDrawing;
    const stored = storedSignatures(drawing);
    const skip = opts?.skip;
    const candidates = skip ? basisNames(doc, now).filter(p => !skip.has(p.id)) : basisNames(doc, now);
    const result = {...stored};
    for (const id of Object.keys(stored)) if (signatureHolds(stored[id], now[id])) result[id] = now[id];
    if (candidates.length) {
      const bases = copperBases(doc, now, candidates.map(p => p.id), undefined, opts);
      for (const p of candidates) {
        if (bases.get(p.id)?.contours === p.copperBasis.contours) result[p.id] = now[p.id];
        else delete result[p.id];
      }
    }
    if (boardOnly) {
      const boardStored = drawing?.pourBoardSignatures;
      if (boardStored && typeof boardStored === "object") {
        for (const id of Object.keys(boardStored))
          if (result[id] !== now[id] && signatureHolds(boardStored[id], now[id])) result[id] = now[id];
      }
      const boardCandidates = polygonRows(doc).filter(p =>
        (!skip || !skip.has(p.id)) &&
        typeof p.copperBasis?.contours === "string" && typeof p.copperBasis?.board === "string" &&
        signatureHolds(p.copperBasis.board, now[p.id]));
      if (boardCandidates.length) {
        const bases = copperBases(doc, now, boardCandidates.map(p => p.id), undefined, opts);
        for (const p of boardCandidates) {
          if (bases.get(p.id)?.contours === p.copperBasis.contours) result[p.id] = now[p.id];
          else delete result[p.id];
        }
      }
    }
    return result;
  }
  function adoptSourceCopper(project, options) {
    let defs;
    const defer = !!options?.deferSignatures, adopted = defer ? new Map() : null;
    for (const doc of project.documents) {
      if (doc.pcbDrawing?.sourceFill === true) {
        defs ||= new Map(project.library.map(d => [d.id, d]));
        const opts = defer ? {project, deferSignatures: true, deferred: options.deferred, adopted} : {project};
        const ok = adopt(doc, defs, opts, false);
        if (!ok && options?.deferred?.has(doc)) WafflePCBPours.storeSignature(doc, defs, project);
      }
    }
    return adopted;
  }
  // Includes never-poured active polygons. History and save use the report's
  // verified ids when they need evidence about existing stored copper.
  function stale(doc,defs,options){
    return inspectCopper(doc,defs,options).stale.slice();
  }
  function staleFromSignatures(doc,now,boardOnly=false){
    const d=doc.pcbDrawing,stored=storedInputs(doc,now,boardOnly);
    if(!readableVersion(d))return Object.keys(now);
    const owners=WaffleCopper.unverified(d),unverified=owners?.length?new Set(owners):null;
    return Object.keys(now).filter(id=>stored[id]!==now[id]||unverified?.has(id));
  }
  function current(doc,defs,options){
    const d=doc?.pcbDrawing, report=inspectCopper(doc,defs,options);
    return !!d&&!report.source&&(report.state==="none"||report.state==="current")&&
      !report.stale.length&&!replacesArtwork(doc,defs,options);
  }
  // The editor's Repour All (Tools › Polygon pours): one undo step, none when nothing would change.
  // What a repour writes, for the edit that commits it (the undo journal's hint): the copper basis of the
  // pours it fills (those named, else every pour) and the board's poured copper with its signatures.
  const repourHint=(doc,only)=>[{doc,items:only||polygons(doc).map(p=>p.id),fields:["pcbDrawing","sourcePourSignature"]}];
  // A pour that only an earlier build signed can be wrong and read as current: Repour All fills it too, and says so.
  const repouredAll=(doc,before)=>{
    const n=before-earlierPours(doc).length;
    return "Polygon pours repoured"+(n>0?", including "+n+" last filled by an earlier version of Waffle":"");
  };
  // info hears what came of it, never that it began: a run that is stopped would leave that in the status line for good.
  function repour(doc,defs,options={},edit,info){
    if(!(doc.items||[]).some(i=>i.kind==="polygon"))return info("This board has no polygon pours.");
    // An edit can restart the solver. A different draft or document cannot inherit the request.
    const H=live.host,owner=H?.doc?.()===doc&&WaffleProjectSession.capture(H,{document:true});
    const owned=()=>!options.signal?.aborted&&(!owner||live.host===H&&owner());
    if(queryPending(doc,options)){
      const rev=revisionOf(H);
      return queryReady(doc,options).then(()=>{
        if(owned()&&(!owner||revisionOf(H)===rev))
          return repour(doc,defs,options,edit,info);
      });
    }
    // The editor checks signatures in slices and uses the worker pool even for a single large pour.
    if(owner&&sourceMode(doc)!=="fill"&&typeof H.revision==="function"){
      specOnChange();
      const start=()=>{
        if(!owned())return;
        if(pooled!=null)return;
        const pool=solvePool();
        return repourPooled(doc,H.defs?.()||defs,{...options,project:H.project?.()||options.project},edit,info,pool?.available?pool:null,owned);
      };
      if(!workerPool()&&typeof Worker==="function"&&globalThis.WaffleLazy?.need)return WaffleLazy.need("WaffleWorkerPool").then(start,start);
      return start();
    }
    const before=earlierPours(doc).length;
    if(!before&&current(doc,defs,options))return info(repouredText(null,"Polygon pours are up to date",doc,defs));
    specOnChange();
    const t0=now(),s0={...REUSE.stats};let res=null;
    edit(()=>{res=apply(doc,defs,options);});restamp(doc,res?.stats?.reuseSeq);
    const ms=now()-t0;REUSE.last={ms,main:ms,worker:0,solved:REUSE.stats.solved-s0.solved,inputHits:REUSE.stats.inputHits-s0.inputHits,taskHits:REUSE.stats.taskHits-s0.taskHits,joined:0,at:Date.now()};
    info(repouredText(res,repouredAll(doc,before),doc,defs));
    return res;
  }
  // The physical verdict is a read. It never starts a load, adopts source
  // contours or promotes a preview into the drawing. Callers own those effects.
  // The last report of each board (inspectCopper), by board.
  let stateMemo=new WeakMap();
  // What the editor's own signing pass keeps of a board between edits (keptSigning): dropped with the
  // state memo, whenever something the journal does not record may have changed.
  let pageSigning=null;
  const ruleLoads=new Map(),ruleLoadFailures=new Set();
  const NO_REGIONS="The board's regions have their own layer stacks, and the rigid-flex module that reads them is not loaded.";
  function copperProject(doc,options){
    if(options?.boardOnly)return undefined;
    const G=globalThis,H=live.host,active=H?.doc?.()===doc?H.project?.():G.WaffleNavHost?.project?.();
    return options?.project??G.WaffleSignals?.projectOf?.(doc)??(active?.documents?.includes(doc)?active:undefined);
  }
  function ruleDependency(doc,options){
    const G=globalThis,project=copperProject(doc,options);
    if(!G.WaffleRigidFlex&&splitBoard(doc))return "WaffleRigidFlex";
    if((!G.WaffleRules?.stored||!G.WaffleProjectRules)&&(project?.rules!=null||options?.rules?.list||doc.rules?.list))
      return "WaffleRules";
    if(G.WaffleDesignQuery)return null;
    const book=pourRules(doc,{...options,project}),lazy=G.WaffleLazy?.needsRuleQuery;
    const needs=lazy || G.WaffleRuleScopeDemand;
    const copper=book?.version===1?book:book?.list?{...book,list:book.list.filter(r=>fillRuleTypes.has(r.type))}:null;
    return copper && needs(copper,"pcb",{detached:!lazy})?"WaffleDesignQuery":null;
  }
  function loadRuleDependency(name){
    const L=globalThis.WaffleLazy;
    if(typeof L?.need!=="function")return null;
    let load=ruleLoads.get(name);
    if(!load){
      load=Promise.resolve().then(()=>L.need(name)).then(()=>{
        ruleLoadFailures.delete(name);
      },error=>{ruleLoadFailures.add(name);throw error;}).finally(()=>{
        ruleLoads.delete(name);stateMemo=new WeakMap();pageSigning=null;live.cache=null;
        if(!ruleLoadFailures.has(name))schedule(true);
        live.host?.redraw?.();
      });
      ruleLoads.set(name,load);
    }
    return load;
  }
  function queryPending(doc,options){return !!ruleDependency(doc,options);}
  function loadCommonJSRules(name){
    if(typeof globalThis.WaffleLazy?.need==="function"||typeof module==="undefined"||typeof require!=="function")return false;
    if(name==="WaffleRigidFlex")require("../pcb-stackup/rigid-flex.js");
    else if(name==="WaffleRules")require("../drc/rules.js");
    else require("../query/design-query.js");
    return !!globalThis[name];
  }
  function rulesReadyForEdit(doc,options){
    const seen=new Set();
    for(let name; (name=ruleDependency(doc,options));seen.add(name))
      if(seen.has(name)||!loadCommonJSRules(name))return false;
    return true;
  }
  async function queryReady(doc,options){
    const seen=new Set();
    for(let name; (name=ruleDependency(doc,options));){
      if(seen.has(name))throw Error(name==="WaffleRigidFlex"?NO_REGIONS:"The design rules' scope compiler could not be loaded.");
      seen.add(name);
      const load=loadRuleDependency(name);
      if(load)await load;
      else if(!loadCommonJSRules(name))throw Error(name==="WaffleRigidFlex"?NO_REGIONS:"The design rules' scope compiler is unavailable.");
    }
  }
  function sourceMode(doc){
    const d=doc.pcbDrawing;
    if(d?.sourceFill)return d.sourceFill==="pour"?"fill":"adopt";
    if(d?.pourSignatureVersion===3&&d.pours?.length&&d.pours.every(r=>r.polygon!=null&&r.source==="altium"))return "legacy";
    return null;
  }
  function ownerState(report,id){
    return report.owners[id]??(report.state==="pending"?"pending":"unknown");
  }
  const sourceChecks=new WeakMap();
  function equalDefs(a,b){
    if(a===b)return true;
    if(!(a instanceof Map)||!(b instanceof Map)||a.size!==b.size)return false;
    for(const [key,value] of a)if(!b.has(key)||b.get(key)!==value)return false;
    return true;
  }
  // The optional length provider can affect a cached verdict only for a
  // compiled scope that reads a measured net length. Query plans declare it.
  function readsNetLength(doc,defs,options){
    const R=globalThis.WaffleRules;
    if(!R?.compiled)return true;
    try{
      const c=R.compiled(doc,{defs,project:copperProject(doc,options),rules:pourRules(doc,options)});
      const deps=c.recheckFor(copperRuleTypes).dependencies;
      return deps.has("measurement:length")||deps.has("field:length");
    }catch{return true;}
  }
  // The editor asks for a board's copper state after every edit (connectivity, the status bar, the
  // Pours panel), and the answer signs its polygons. As the board mirror does for a refill
  // (polygonBasisSteps, options.area), the signing keeps what it signed last, by polygon, and reads
  // only the polygons a changed item reaches: the undo journal says which items changed since the
  // last pass, the rules kit which others the change touched through a rule scope, and the pass
  // before left every item's box. It holds while nothing but this board's items (and its copper)
  // changed: the same definitions, project, rule set and modules, and the same versions of the
  // board's other fields, the library, the project and every other document's items.
  // Returns the options of the pass and done() to call after it, or null (sign in full, keep nothing).
  // The host, project, journal, lettering and modules a copper verdict was read with (WaffleLength last).
  const copperModules=(H,project,undo)=>{
    const G=globalThis;
    return [H,project,undo,G.WafflePCBText?.lettering(),G.WaffleLazy,G.WafflePCBPours,G.WaffleBoardShape,
      G.WaffleStackup,G.WaffleRigidFlex,G.WaffleRules,G.WaffleProjectRules,G.WaffleSignals,G.WaffleDesignQueryRecord,
      G.WaffleDesignQuery,G.WaffleQuery,G.WaffleHierarchy,G.WaffleAltiumRules,G.WafflePCBAppearance,
      G.WaffleComponentClasses,G.WaffleRooms,G.WaffleDFA,G.WaffleLength];
  };
  // The kept pass by itself (tests): its signatures and what it kept, or null where nothing is kept.
  function signedKept(doc,defs,project){
    const keep=keptSigning(doc,defs,project,pourRules(doc,{project}),copperModules(live.host,project,globalThis.WaffleJournal));
    if(!keep)return null;
    const signatures=polygonSignatures(doc,defs,{project,area:keep.area,keepItemHashes:keep.keepItemHashes});
    keep.done();
    return {signatures,stats:{...keep.area.stats}};
  }
  // The same for version 5, which keeps its own (heldSteps): for copper of an earlier build that stays stale over the edits.
  const keptSigning5=(doc,defs,project)=>()=>keptSigning(doc,defs,project,pourRules(doc,{project}),copperModules(live.host,project,globalThis.WaffleJournal),true);
  function keptSigning(doc,defs,project,rules,environment,old=false){
    const J=journalOf();
    if(!J?.recordedChanges||!J.projectDocumentVersions||!Array.isArray(project?.documents)||!journalCovers(doc))return null;
    const versions=J.projectDocumentVersions(project,true),at=J.recordedChanges(doc)?.seq,mine=project.documents.indexOf(doc);
    if(!versions||at==null||mine<0)return null;
    // Not the assembly version (it counts part edits, which are item changes), and the board's other
    // fields less its meander records (which tracks a tuning pattern owns: the copper is in the items).
    const key=versions.map((v,k)=>k===mine?[v.floor,v.outer-v.meanders,v.library,v.project,v.parameters].join(":"):v.items+":"+v.outer).join("|");
    const by=(pageSigning||=[new WeakMap(),new WeakMap(),new WeakMap()])[old==="board"?2:+old];let st=by.get(doc);
    if(!st||!equalDefs(st.defs,defs)||st.project!==project||st.rules!==rules||st.key!==key||
        st.environment.length!==environment.length||!environment.every((v,k)=>v===st.environment[k])){
      st={defs,project,rules,key,environment:environment.slice(),seq:null,table:scopeTable(),basis:new Map(),footprints:new Map(),rows:null,stats:{passes:0,narrowed:0,stood:0,signed:0}};
      by.set(doc,st);
    }else if(st.defs!==defs)st.defs=defs;
    const since=st.seq!=null&&st.rows?J.recordedChanges(doc,st.seq,4096):null;
    const ids=since?.ids?new Set(since.ids):null;
    const touched=scopeTouched(st.table,doc,defs,project,ids?{ids,items:since.items}:null,{project,rows:st.rows});
    // A footprint of the project's library keeps its words (a change to the library is in the key).
    // One from anywhere else (a built-in part) can change without the journal knowing: read again.
    const area={basis:st.basis,footprints:new Map(st.footprints),stats:st.stats};
    if(ids&&touched){
      // Where each edited item was: its box at the last pass (where it is now, the pass adds).
      const boxes=[],was=st.rows;
      if(since.ids.size)for(let k=0;k<was.items.length;k++)if(since.ids.has(was.items[k].id))boxes.push([was.boxes[4*k],was.boxes[4*k+1],was.boxes[4*k+2],was.boxes[4*k+3]]);
      for(const id of touched)ids.add(id);
      area.narrowed=true;area.changedItems=ids;area.rowBoxes=true;area.dirtyBoxes=boxes;
    }
    let rows=null;
    st.seq=null; // Until done(): a pass that throws leaves nothing to go on.
    return {area,keepItemHashes:r=>{rows=r;},
      done(){
        st.rows=rows&&{items:rows.items,boxes:rows.boxes};st.seq=rows?at:null;st.stats.passes++;if(area.narrowed)st.stats.narrowed++;
        const own=new Set();for(const d of project.library||[]){if(d?.footprint)own.add(d.footprint);if(Array.isArray(d?.footprints))for(const g of d.footprints)if(g&&typeof g==="object")own.add(g);}
        st.footprints=new Map();for(const [g,w] of area.footprints)if(own.has(g))st.footprints.set(g,w);
      }};
  }
  function inspectCopper(doc,defs,options={},cachedOnly=false){
    const G=globalThis,H=live.host,project=copperProject(doc,options);
    const d=doc.pcbDrawing,pours=d?.pours,unverified=G.WaffleCopper.unverified(d);
    const plain=Object.keys(options).every(k=>k==="project"),shown=H?.doc?.()===doc;
    const rev=project&&shown&&H.project?.()===project&&plain&&!H.drag?.()?.before?revisionOf(H):null;
    // A board the undo store follows is remembered by its versions whether or not the editor shows it
    // (a second board in a split view, read by every connectivity pass): its versions move with every
    // edit of it, shown or not. The shown board while a drag moves its objects in place is not.
    const undo=G.WaffleJournal,tracked=!!project&&plain&&undo?.root?.()===project&&!(shown&&H.drag?.()?.before);
    const version=tracked?undo.documentVersions?.(doc,project,true):null;
    const outer=version?undo.outer():null;
    const environment=version||rev!=null&&!tracked?copperModules(H,project,undo):null;
    const m=stateMemo.get(doc);
    // The rule set the board reads (rules.js stored: a new object whenever the project rule book
    // changes). A rule edit need not move the editor's revision or the board's undo version, and
    // equal defs no longer force a miss, so the verdict is kept only for the same rules.
    const rules=environment?pourRules(doc,options):undefined;
    const sameVersion=!!m&&m.outer===outer&&m.pourVersion===version?.pours;
    const lengthModule=environment?.length-1;
    const sameEnvironment=environment&&m?.environment&&environment.every((v,k)=>k===lengthModule||v===m.environment[k]);
    // Everything the report reads but the board's objects, then the objects.
    const sameBoard=sameEnvironment&&sameVersion&&m.doc===doc&&m.drawing===d&&m.pours===pours&&m.sigs===d?.pourSignatures&&m.boardSigs===d?.pourBoardSignatures&&
      m.unverified===unverified&&m.stamp===doc.sourcePourSignature&&m.sourceFill===d?.sourceFill&&
      m.importedStamp===d?.importedPourSignature&&m.hatchStamp===d?.sourceHatchSignature&&m.items===doc.items&&m.rules===rules&&equalDefs(m.defs,defs);
    let sameInputs=sameBoard&&m.seq===version?.seq&&m.n===doc.items.length;
    if(sameInputs&&m.environment[lengthModule]!==environment[lengthModule]){
      sameInputs=!readsNetLength(doc,defs,options);
      if(sameInputs)m.environment[lengthModule]=environment[lengthModule];
    }
    if(sameInputs&&(rev!=null&&m.rev===rev||version&&H&&H===G.WaffleNavHost&&equalDefs(H.defs?.(),defs)))return m.report;
    // Whether the last report's stale verdict stands over the edits since (staleStands). The frame
    // asks only that ("stale": no report is made). The live refill asks for a report after every
    // edit ("live"): where the verdict stands, the board is not signed again to learn that it
    // does not match, and the report signs only what each pour reads.
    const stood=(cachedOnly==="stale"||cachedOnly==="live")&&!!(sameBoard&&version&&m.environment[lengthModule]===environment[lengthModule])&&
      staleStands(m,doc,project,undo,version.seq);
    if(cachedOnly==="stale")return stood;

    if(cachedOnly===true)return null;
    const context=project===options.project?options:{...options,project};
    const source=sourceMode(doc),evaluated=WaffleCopper.evaluated(doc);
    const active=polygons(doc);
    const unpoured=active.filter(p=>!evaluated.has(p.id)).map(p=>p.id);
    const owners=Object.create(null);
    const report={state:"none",reason:null,regions:WaffleCopper.regions(doc),source,stale:[],verified:[],unpoured,imported:null,owners};
    const imported=artworkOf(report.regions).length;
    const dependency=evaluated.size||unpoured.length||imported||source?ruleDependency(doc,context):null;
    if(dependency){
      report.state=typeof G.WaffleLazy?.need==="function"&&!ruleLoadFailures.has(dependency)?"pending":"unknown";
      report.reason=dependency;
    }else if((evaluated.size||source)&&H?.project?.()===project&&folderPourDependencies(H,doc,project)){
      report.state="pending";
      report.reason="project-members";
    }else if(source==="fill"){
      report.state="unknown";
      report.reason="source-fill";
    }else{
      let matched=stood?false:undefined;
      // The status read already walks the source items and, when stale, signs
      // the effective polygon inputs. Keep both results for this editor revision.
      const check=source&&environment&&version&&rev!=null?{drawing:d,saved:doc.sourcePourSignature??d.sourceHatchSignature,revision:rev}:null;
      const boardMatch=()=>matched??=!!G.WafflePCBPours?.matchesSignature?.(doc,defs,project,options.rules,check||undefined);
      // Artwork is never stale. Whether the board is still the one it came with is signed when an output asks.
      let fresh;
      if(imported)report.imported={count:imported,get fresh(){return fresh??=importedFresh(doc,defs,context,boardMatch);}};
      const rawVerified=source&&boardMatch();
      if(check){check.verified=!!rawVerified;sourceChecks.set(report,check);}
      if(rawVerified){
        if(evaluated.size||d.sourceHatchSignature){
          report.state="unknown";
          report.reason="source-adoption";
        }else if(report.regions.length)report.state="current";
      }else if(evaluated.size||unpoured.length){
        const c=live.cache;
        // A matching live result is valid for the implicit editor inputs only.
        const fromLive=environment&&rev!=null&&c?.doc===doc&&c.rev===rev&&equalDefs(c.defs,defs)&&c.all&&
          !(m?.doc===doc&&m.rev===rev&&!sameInputs);
        let all;
        if(fromLive)all=c.all;
        else{
          const boardOnly=!project&&options.rules==null&&doc.rules==null;
          const keep=environment&&version?keptSigning(doc,defs,project,rules,environment):null;
          const signing={...context,...(check?{keepBasis:b=>{check.basis=b;}}:null),...(keep?{area:keep.area,keepItemHashes:keep.keepItemHashes}:null),
            // (The first look at copper of an earlier build keeps nothing: most of it holds.)
            ...(keep&&m?{earlier:keptSigning5(doc,defs,project)}:null)};
          all=staleFromSignatures(doc,polygonSignatures(doc,defs,signing),boardOnly);
          keep?.done();
        }
        const eligible=eligibleStale(doc,all,evaluated);
        report.stale=all.slice();
        const staleIds=new Set(all);
        if(!source)report.verified=active.filter(p=>evaluated.has(p.id)&&!staleIds.has(p.id)).map(p=>p.id);
        if(environment&&rev!=null&&!source&&!fromLive)live.cache={doc,rev,defs,all,ids:eligible};
        if(source||eligible.length)report.state="stale";
        else if(report.regions.length)report.state="current";
      }else if(source)report.state="stale";
      else if(report.regions.length)report.state="current";
    }
    for(const id of report.stale)owners[id]="stale";
    for(const id of unpoured)owners[id]="unpoured";
    for(const id of report.verified)owners[id]="poured";
    for(const value of [report.stale,report.verified,report.unpoured,report.imported,owners])if(value)Object.freeze(value);
    Object.freeze(report);
    const held=report.verified.length&&!H?.drag?.()?.before?earlierPours(doc).filter(p=>owners[p.id]==="poured"):[];
    if(held.length){if(!seenCurrent.has(doc))seenCurrent.set(doc,new Set());for(const p of held)seenCurrent.get(doc).add(evidenceOf(p.copperBasis));}
    if(environment&&report.reason!=="project-members"&&(source||evaluated.size||imported))stateMemo.set(doc,{doc,rev,drawing:d,pours,sigs:d?.pourSignatures,boardSigs:d?.pourBoardSignatures,unverified,stamp:doc.sourcePourSignature,
      sourceFill:d?.sourceFill,importedStamp:d?.importedPourSignature,hatchStamp:d?.sourceHatchSignature,
      items:doc.items,n:doc.items.length,rules,defs,report,environment,outer,seq:version?.seq,pourVersion:version?.pours});
    // A board that came with its copper and is not stale: remembered by its content (staleStands).
    if(source&&version&&undo.boardHash&&(report.state!=="stale"||report.reason)){
      let seen=freshBoards.get(doc);
      if(!seen)freshBoards.set(doc,seen=new Set());
      seen.add(undo.boardHash(doc));
    }
    return report;
  }
  // A board that came with its copper (sourceMode) reads as current only while it signs as it did
  // when that copper was made (WafflePCBPours.matchesSignature): the report says "stale" for any
  // other board. Once a report said so, an edit of the board's objects leaves it so, and the frame
  // after the edit asks this in place of a report that signs the whole board. The report is made
  // again when the board is again one a report found not stale (the journal's content hash of the
  // board and what surrounds it: an undo, or the objects put back by hand), and when anything else
  // the report reads changed (inspectCopper compares those itself before it asks).
  //   m.stood       the journal position the verdict stands at (m.seq: where the report was made)
  //   freshBoards   document -> the content hashes of the board at each report that was not stale
  const freshBoards=new WeakMap();
  function staleStands(m,doc,project,undo,seq){
    const E=globalThis.WaffleEditSummary,r=m.report;
    if(!E||!undo.boardHash||r.state!=="stale"||r.reason||!r.source)return false;
    const from=m.stood??m.seq;
    // (The summary is asked only whether the journal can name what changed: any object may have.)
    if(from!==seq){const S=E.of(doc,from,{project,store:undo});if(!S||S.to!==seq)return false;}
    const seen=freshBoards.get(doc);
    if(seen?.size){const h=undo.boardHash(doc);if(h==null||seen.has(h))return false;}
    m.stood=seq;
    return true;
  }
  // Compatibility projection for the display and command paths.
  function state(doc,defs,options){
    const report=inspectCopper(doc,defs,options);
    return report.state==="current"?"source":report.state==="none"?"none":"stale";
  }
  function contactRegions(doc,defs,options){
    const regions=doc.pcbDrawing?.pours;
    if(!WafflePCBPours.hasLinkedPours(regions))return [];
    const context=options?.rules!==undefined?{project:options.project,rules:options.rules}:
      options?.project?{project:options.project}:undefined;
    const report=inspectCopper(doc,defs,context);
    return WaffleCopper.currentRegions(report);
  }
  // A new pour from a drawn outline, poured at once with every pour it
  // affects: the placement and its copper are one edit (call inside edit()).
  function place(doc,defs,outline,fields={},options={}){
    const item=validate(make(outline,{pourIndex:polygons(doc).length,...fields}));
    doc.items.push(item);
    const result=apply(doc,defs,{...options,only:affected(doc,[item.id],defs)});
    return {item,result,why:pourOutcome(result).why,regions:result.regions.filter(r=>r.polygon===item.id)};
  }
  // Repour one pour (context menu Repour, MCP): the pour and the poured pours
  // after it on its layer, which clear around its new copper; every other pour
  // keeps its copper. Call inside edit() for undo. Returns apply()'s result
  // plus `repoured` (the ids it filled, in pour order).
  function repourOne(doc,defs,id,options={}){
    const want=[].concat(id),byId=new Map((doc.items||[]).map(i=>[i.id,i]));
    for(const k of want){
      const p=byId.get(k);
      if(!p||p.kind!=="polygon")throw Error("That object is not a polygon pour.");
      if(p.shelved)throw Error("This pour is shelved. Restore it in the polygon pour manager to pour it.");
    }
    if(doc?.pcbDrawing?.sourceFill)adopt(doc,defs,options,false);
    const ids=affected(doc,want,defs);
    const result=apply(doc,defs,{...options,only:ids});
    result.repoured=pourOutcome(result).repoured;
    return result;
  }
  // Pours to repour when the objects `ids` change, in pour order. A polygon
  // id brings itself and every poured polygon after it on its layer (a cutout:
  // every poured polygon on its layer, any layer for Multi); any other object
  // brings the poured polygons whose area its box reaches, and the poured
  // polygons after those on their layers. (The live engine also catches the
  // old position of a moved object through the pour signatures.)
  function affected(doc,ids,defs,options={}){
    const reach=ruleReach(doc,pourRules(doc,options),options);
    const list=polygons(doc),poured=WaffleCopper.evaluated(doc);
    const byId=new Map((doc.items||[]).map(i=>[i.id,i])),hit=new Set();
    const indexOf=new Map(),areas=new Array(list.length);
    for(let k=0;k<list.length;k++)indexOf.set(list[k],k);
    const areaOf=k=>areas[k]||(areas[k]=signatureArea(settings(list[k]),reach));
    const after=k=>{
      const p=list[k];
      for(let j=k;j<list.length;j++){const q=list[j];if(j===k||q.layer===p.layer&&poured.has(q.id))hit.add(q.id);}
      if(p.net){
        const o=outlineOf(p),pb=o.length>=3?clipBox(boxOf(o.flatMap(q=>[+q[0],+q[1]])),TOUCH):null;
        if(pb)for(let j=0;j<k;j++){
          const q=list[j];
          if(hit.has(q.id)||q.layer!==p.layer||q.net!==p.net||!poured.has(q.id)||!settings(q).removeDeadCopper)continue;
          const qo=outlineOf(q),qb=qo.length>=3?boxOf(qo.flatMap(r=>[+r[0],+r[1]])):null;
          if(qb&&reachesArea(qb,pb))after(j);
        }
      }
    };
    for(const id of ids||[]){
      const i=byId.get(id);if(!i)continue;
      if(i.kind==="polygon"){
        if(i.cutout){for(const p of list)if((i.layer==="Multi"||p.layer===i.layer)&&poured.has(p.id))hit.add(p.id);}
        else{const k=indexOf.get(i);if(k!==undefined)after(k);}
        continue;
      }
      const b=reachBox(i,doc,defs,options),only=(i.kind==="track"||i.kind==="graphic"||i.kind==="label")&&COPPER.test(i.layer||"")?i.layer:null;
      for(let k=0;k<list.length;k++){
        const p=list[k];
        if(hit.has(p.id)||!poured.has(p.id)||(only&&p.layer!==only))continue;
        const a=areaOf(k);
        if(b[0]<=a[2]&&b[2]>=a[0]&&b[1]<=a[3]&&b[3]>=a[1])after(k);
      }
    }
    return list.filter(p=>hit.has(p.id)).map(p=>p.id);
  }

  // ------------------------------------------- stored fill from imports
  // Imported pours (Altium Regions6, KiCad filled_polygon) arrive as regions
  // tagged with their polygon, with empty `links` and no signature, and the
  // drawing carries `sourceFill`. (Empty links rather than none: connectivity
  // asks state() only when some region has links, and state() adopts.) adopt() links each island to the same-net copper it touches
  // (as a pour would) and records the polygons' signatures, so the stored
  // copper counts for connectivity until the board changes near it.
  const TOUCH=.002;
  const {pointSegmentDistanceSquared: segDist2, segmentDistanceSquared} = globalThis.WaffleGeometry;
  // Distance from a core (point, segment or convex land) to stored copper.
  function touchesStoredCopper({inside,band,edges:E,lists},center,core,limit,box){
    if(inside(center[0],center[1]))return true;
    const lo=band(box[1]),hi=band(box[3]),len=core.length,poly=len>2,limit2=limit*limit;
    let flatCore=null;
    for(let k=lo;k<=hi;k++){
      const bucket=lists.get(k);if(!bucket)continue;
      for(let bi=0;bi<bucket.length;bi++){
        const e=bucket[bi],ax=E[e],ay=E[e+1],bx=E[e+2],by=E[e+3];
        if((ax>bx?ax:bx)<box[0]||(ax<bx?ax:bx)>box[2]||(ay>by?ay:by)<box[1]||(ay<by?ay:by)>box[3])continue;
        if(len===1){if(segDist2(core[0][0],core[0][1],ax,ay,bx,by)<=limit2)return true;continue;}
        for(let i=0,j=len-1;i<len;j=i++){
          if(!poly&&i===0)continue;
          if(segmentDistanceSquared(ax,ay,bx,by,core[j][0],core[j][1],core[i][0],core[i][1])<=limit2)return true;
        }
        if(poly){
          if(!flatCore){flatCore=new Array(len*2);for(let i=0;i<len;i++){flatCore[i*2]=core[i][0];flatCore[i*2+1]=core[i][1];}}
          if(ringHas(flatCore,ax,ay))return true;
        }
      }
    }
    return false;
  }
  // Same-net copper on each region's layer that the region's copper touches,
  // as connectivity keys [id, slot]. Writes region.links.
  function linkStored(doc,defs,regions){
    const groups=new Map(),groupBox=new Map(),groupGrid=new Map(),byNet=new Map(),index=new Map(),links=new Map(regions.map(r=>[r,new Map()]));
    const gridFor=list=>{
      let g=groupGrid.get(list);
      if(!g)groupGrid.set(list,g=areaBoxGrid(null,list.length,(k,o)=>{const rb=list[k].bounds;o[0]=rb[0];o[1]=rb[1];o[2]=rb[2];o[3]=rb[3];},1e-6));
      return g;
    };
    for(const r of regions){
      if(!r.net||!COPPER.test(r.layer||""))continue;
      const k=r.layer+"\u0000"+r.net;
      let l=groups.get(k);
      if(!l){
        groups.set(k,l=[]);
        groupBox.set(l,[r.bounds[0],r.bounds[1],r.bounds[2],r.bounds[3]]);
        let bn=byNet.get(r.net);if(!bn)byNet.set(r.net,bn=[]);bn.push(l);
      }else{
        const gb=groupBox.get(l),rb=r.bounds;
        if(rb[0]<gb[0])gb[0]=rb[0];if(rb[1]<gb[1])gb[1]=rb[1];
        if(rb[2]>gb[2])gb[2]=rb[2];if(rb[3]>gb[3])gb[3]=rb[3];
      }
      l.push(r);
    }
    const visitBox=[0,0,0,0];
    function visit(list,core,radius,center,link,linkKey){
      const m=radius+TOUCH,len=core.length;
      let x0,y0,x1,y1;
      if(len===1){const p=core[0];x0=p[0]-m;y0=p[1]-m;x1=p[0]+m;y1=p[1]+m;}
      else if(len===2){
        const a=core[0],b=core[1];
        x0=(a[0]<b[0]?a[0]:b[0])-m;y0=(a[1]<b[1]?a[1]:b[1])-m;
        x1=(a[0]>b[0]?a[0]:b[0])+m;y1=(a[1]>b[1]?a[1]:b[1])+m;
      }else{
        const b=Waffle.bounds(core);x0=b[0]-m;y0=b[1]-m;x1=b[2]+m;y1=b[3]+m;
      }
      const gb=groupBox.get(list);
      if(gb&&(x1<gb[0]||x0>gb[2]||y1<gb[1]||y0>gb[3]))return;
      visitBox[0]=x0;visitBox[1]=y0;visitBox[2]=x1;visitBox[3]=y1;
      const key=linkKey??(link[0]+"\u0000"+link[1]);
      const testRegion=ri=>{
        const r=list[ri],rb=r.bounds;
        if(x1<rb[0]||x0>rb[2]||y1<rb[1]||y0>rb[3])return;
        const found=links.get(r);
        if(found.has(key))return;
        let x=index.get(r);if(!x)index.set(r,x=WafflePCBPours.edgeBands(rings(r),null,rb));
        if(touchesStoredCopper(x,center,core,m,visitBox))found.set(key,link);
      };
      if(list.length>=16)areaVisit(gridFor(list),visitBox,testRegion);
      else for(let ri=0;ri<list.length;ri++)testRegion(ri);
    }
    const {padLayer,onLayer}=WaffleLayers;
    const pad=(p,parent,link)=>{
      const net=parent&&own(parent.pinNets,p.number)?parent.pinNets[p.number]:p.net||"";
      if(!net||p.plated===false&&p.drill>0)return;
      const netGroups=byNet.get(net);if(!netGroups)return;
      const l=padLayer(parent,p),key=link[0]+"\u0000"+link[1];
      for(let gi=0;gi<netGroups.length;gi++){
        const g=netGroups[gi],layer=g[0].layer;
        if(!reachesLayer(p,l,layer))continue;
        const pc=padOnLayer(doc,p,parent,layer);if(!pc)continue;
        if(!pc.holeOnly)visit(g,pc.core,pc.radius,pc.center,link,key);
        if(pc.bare||pc.wall){const drill=barrelLand(p,pc);visit(g,drill.core,drill.radius,drill.center,link,key);}
      }
    };
    const path=(item,net,link,parent,joined)=>{
      const lists=net?(parent?(byNet.get(net)||[]).filter(g=>onLayer(item.layer,g[0].layer)&&joined(g[0].layer)):groups.has(item.layer+"\u0000"+net)?[groups.get(item.layer+"\u0000"+net)]:null):null;
      if(!lists?.length)return;
      const arc=pathArc(item),r=Math.max(0,+item.width||0)/2,key=link[0]+"\u0000"+link[1],padM=r+TOUCH+TRACK_CHORD_ERROR;
      const seg=[null,null];
      const runGroup=(group,pts)=>{
        if(item.fill&&(item.closed||!parent&&item.kind==="graphic")&&pts.length>2)visit(group,pts,r,pts[0],link,key);
        else for(let k=1;k<pts.length;k++){seg[0]=pts[k-1];seg[1]=pts[k];visit(group,seg,r,pts[k-1],link,key);}
      };
      if(!arc){
        const runs=pathRuns(item,parent,null,null);
        for(const group of lists)for(const pts of runs)runGroup(group,pts);
        return;
      }
      const edge=curves.arcEdge(arc),b=edge&&[Infinity,Infinity,-Infinity,-Infinity];
      if(edge)curves.edgeBounds(placedArc(edge,parent),b);
      const ab=b&&areaFiniteBox(b)?clipBox(b,padM):null;
      for(const group of lists){
        const gb=groupBox.get(group);
        if(ab&&gb&&(ab[2]<gb[0]||ab[0]>gb[2]||ab[3]<gb[1]||ab[1]>gb[3]))continue;
        const one=ri=>{
          const reg=group[ri],rb=reg.bounds;
          if(ab&&(ab[2]<rb[0]||ab[0]>rb[2]||ab[3]<rb[1]||ab[1]>rb[3]))return;
          for(const pts of pathRuns(item,parent,arc,clipBox(rb,padM)))runGroup([reg],pts);
        };
        if(ab&&group.length>=16)areaVisit(gridFor(group),ab,one);
        else for(let ri=0;ri<group.length;ri++)one(ri);
      }
    };
    for(const i of doc.items||[]){
      if(i.kind==="track"||i.kind==="graphic"){if(!i.keepout)path(i,i.net,[i.id,0]);}
      else if(i.kind==="via")pad(i,null,[i.id,0]);
      else if(i.kind==="pad")pad(i,null,[i.id,0]);
      else if(i.kind==="part"){
        const fp=partFp(defs,i,doc);if(!fp)continue;
        runPads(null,fp).forEach((p,j)=>pad(p,i,[i.id,"pad"+j]));
        const joined=WaffleLandContours.joinedToNet(i,defs,doc);
        WaffleLandContours.partShapes(i,defs,doc).forEach((s,j)=>{if(s.kind==="path"&&!s.cutout&&!s.keepout)path(s,s.net,[i.id,"shape"+j],i,layer=>joined(s,j,layer));});
      }
    }
    for(const [r,found] of links)r.links=[...found.values()];
  }
  // A first board inspection can finish importing stored copper after the project opened.
  // Include those derived fields in the next checkpoint, even if the user edits a different sheet.
  function noteAdoption(doc,hint,liveHost){
    if(liveHost?.derive){liveHost.derive(()=>{},{source:"pours",touched:hint});return;}
    const undo=globalThis.WaffleJournal,project=undo?.root?.();
    if(project?.documents?.includes(doc))undo.touch(project,hint);
  }
  function adopt(doc,defs,options={},repair=true,publication){
    const source=sourceMode(doc);
    if(!source||!rulesReadyForEdit(doc,options))return false;
    const mode=doc.pcbDrawing.sourceFill;
    if(source==="legacy"){
      if(!globalThis.WafflePCBPours?.matchesSignature?.(doc,defs,copperProject(doc,options),options.rules,publication))return false;
      doc.pcbDrawing.sourceFill=true;
      delete doc.pcbDrawing.pourSignatures;
      delete doc.pcbDrawing.pourBoardSignatures;
      delete doc.pcbDrawing.pourSignatureVersion;
    }
    const changed=adoptStored(doc,defs,options,repair,source==="legacy",publication);
    if(!options.detached&&!doc.pcbDrawing.sourceFill){
      stateMemo=new WeakMap();pageSigning=null;
      if(live.cache?.doc===doc)live.cache=null;
      noteAdoption(doc,mode!=="pour"&&!repair?hintFor(doc):undefined,options.liveHost);
    }
    return changed;
  }
  // sourceFill "pour" (Eagle: the file stores no fill): pour the pours that have no copper yet.
  function adoptStored(doc,defs,options,repair,verifiedArchive,publication){
    const d=doc?.pcbDrawing;if(!d?.sourceFill)return false;
    if(d.sourceFill==="pour"){
      delete d.sourceFill;
      const has=new Set((d.pours||[]).map(r=>r.polygon)),ids=polygons(doc).filter(p=>!has.has(p.id)).map(p=>p.id);
      if(ids.length)apply(doc,defs,{...options,only:ids});
      return true;
    }
    // An edit or precision lost in an old project can make the raw stamp unverifiable.
    // An explicit adoption solves the original zones. Status/export queries leave them stale
    // for the normal live queue or Repour All, and never publish ambiguous imported copper.
    const saved=doc.sourcePourSignature??d.sourceHatchSignature;
    const wasDeferred=!!options.deferred?.has(doc);
    let verified=verifiedArchive,verifyCustom=false;
    if(!verified&&wasDeferred){
      const rules=pourRules(doc,options);
      if(!needsScopeTrace(rules))verified=true;
      else if(globalThis.WaffleDesignQuery&&globalThis.WaffleRules?.kit){
        if(options.deferSignatures&&options.adopted){verified=true;verifyCustom=true;}
        else{
          const inputs=polygonSignatures(doc,defs,{rules,project:copperProject(doc,options),sourceInputs:true,signatureVersion:5,mirrorSignatures:new WeakMap()});
          verified=!Object.values(inputs).includes(null);
        }
      }else verified=false;
    }else if(!verified){
      verified=publication?.drawing===d&&publication.saved===saved?publication.verified:
        globalThis.WafflePCBPours?.matchesSignature?.(doc,defs,copperProject(doc,options),options.rules,publication);
    }
    if(!verified){
      const ids=repair?unverifiedZones(doc):[];
      if(!ids.length)return false;
      apply(doc,defs,{...options,only:ids});
      return true;
    }
    // Stored islands of polygons that have no signature yet (the importer gives them links:[]),
    // plus source-filled zones that legitimately produced 0 copper islands.
    const signed=storedSignatures(d);
    const regions=(d.pours||[]).filter(r=>r.polygon!=null&&signed[r.polygon]==null),ids=new Set(regions.map(r=>r.polygon));
    for(const i of doc.items)if(i.sourcePour!=null&&signed[i.sourcePour]==null)ids.add(i.sourcePour);
    const emptyIds=(d.sourceEmptyPours||[]).filter(id=>signed[id]==null&&!ids.has(id));
    for(const id of emptyIds)ids.add(id);
    if(regions.length)try{linkStored(doc,defs,regions);}catch(e){
      if(!(e instanceof RangeError)||e.message!=="Curve point budget exceeded.")throw e;
      return false;
    }
    delete d.sourceFill;
    delete d.sourceHatchSignature;
    delete d.sourceEmptyPours;
    if(options.deferSignatures&&options.adopted){
      // designImport immediately runs quantize(), which re-certifies copper over the canonical
      // quantized board and discards live pourSignatures. Skip redundant pre-quantize hashing;
      // when custom copper rules are present, certifyCopper verifies no rule failed (RuleError).
      options.adopted.set(doc.id,{ids:[...ids],stamp:!!(doc.sourcePourSignature||d.pours?.length&&needsScopeTrace(pourRules(doc,options))),verifyCustom});
      return true;
    }
    if(d.pours?.length&&needsScopeTrace(pourRules(doc,options)))doc.sourcePourSignature=publication?.sig||WafflePCBPours.signature(doc,defs,copperProject(doc,options),false,options.rules);
    if(!ids.size)return false;
    const sigs=polygonSignatures(doc,defs,options),old=storedSignatures(d),next={...old};
    for(const id of ids)if(sigs[id]!=null)next[id]=sigs[id];
    WaffleLayers.signed.made([...ids].map(id=>sigs[id]),doc,defs,copperProject(doc,options));
    d.pourSignatures=next;d.pourSignatureVersion=SIGNATURE_VERSION;
    let boardSigs=null;
    if(copperProject(doc,options)?.rules!=null&&doc.rules==null){
      boardSigs=polygonSignatures(doc,defs,{boardOnly:true});
      const nextBoard={...(d.pourBoardSignatures||{})};
      for(const id of ids)if(boardSigs[id]!=null&&boardSigs[id]!==next[id])nextBoard[id]=boardSigs[id];
      if(Object.keys(nextBoard).length)d.pourBoardSignatures=nextBoard;
    }
    if(emptyIds.length&&!options.detached)writeBases(doc,savedBases(doc,sigs,emptyIds,boardSigs));
    if(publication)publication.signatures=sigs;
    return true;
  }

  // Applying the source tool's rules can re-certify artwork authored under
  // those rules. Keep the decision and both stamps with the pour authority.
  function adoptRuleTransition(doc,defs,options,commit){
    if(!rulesReadyForEdit(doc,options)){commit();return {kept:0,repoured:0};}
    if(sourceMode(doc)&&sourceMode(doc)!=="fill")adopt(doc,defs,options,false);
    const drawing=doc.pcbDrawing, project=copperProject(doc,options);
    const hasPours=doc.items.some(i=>i.kind==="polygon");
    // These checks bracket an authored edit, so never reuse the host's prior revision.
    const before=hasPours?inspectCopper(doc,defs,{...options,rules:pourRules(doc,options)}):null;
    const {sourcePourSignature:boardStamp}=doc,importStamp=drawing?.importedPourSignature;
    const boardHeld=hasPours&&WafflePCBPours.heldStamp(boardStamp,doc,defs,project),importHeld=WafflePCBPours.heldArtwork(importStamp,doc,defs,project);
    commit();
    if(!before||!rulesReadyForEdit(doc,options))return {kept:0,repoured:0};

    const rules=pourRules(doc,options),mirrorSignatures=new WeakMap(),sharedTable={};
    let afterSigs=null,afterStale;
    if(!sourceMode(doc)){
      afterSigs=polygonSignatures(doc,defs,{...options,rules,mirrorSignatures,sharedTable});
      afterStale=staleFromSignatures(doc,afterSigs);
    }else{
      afterStale=inspectCopper(doc,defs,{...options,rules}).stale;
    }
    const edited=new Set(before.stale),generated=new Set((drawing?.pours||[])
      .filter(r=>r.polygon!=null&&r.source==null).map(r=>r.polygon));
    const planes=new Set(pendingPlanes(doc));
    const keep=doc.sourceRulesReplaced||before.source?[]:afterStale.filter(id=>!edited.has(id)&&!generated.has(id));
    const rest=afterStale.filter(id=>!keep.includes(id)&&!planes.has(id));
    if(keep.length){
      const signatures=afterSigs||polygonSignatures(doc,defs,{...options,rules,mirrorSignatures,sharedTable}),next={...storedSignatures(drawing)};
      for(const id of keep)if(signatures[id]!=null)next[id]=signatures[id];
      WaffleLayers.signed.made(keep.map(id=>signatures[id]),doc,defs,project);
      drawing.pourSignatures=next;drawing.pourSignatureVersion=SIGNATURE_VERSION;
      if(project?.rules!=null&&doc.rules==null){
        const boardSigs=polygonSignatures(doc,defs,{boardOnly:true,mirrorSignatures,sharedTable}),nextBoard={...(drawing.pourBoardSignatures||{})};
        for(const id of keep)if(boardSigs[id]!=null&&boardSigs[id]!==next[id])nextBoard[id]=boardSigs[id];
        if(Object.keys(nextBoard).length)drawing.pourBoardSignatures=nextBoard;
      }
      if(boardHeld&&doc.sourcePourSignature===boardStamp)doc.sourcePourSignature=WafflePCBPours.signature(doc,defs,project);
      if(importHeld&&drawing.importedPourSignature===importStamp)drawing.importedPourSignature=WafflePCBPours.artworkSignature(doc,defs,project);
    }
    let poured=pourOutcome(null);
    if(rest.length&&!options.deferRepour){
      const downstream=affected(doc,rest,defs),bare=rest.every(id=>!(drawing?.pours||[]).some(r=>r.polygon===id));
      if(bare)poured=repourWithin(doc,defs,rest,options);
      if(!bare||poured.regions&&downstream.length>rest.length)poured=repourWithin(doc,defs,downstream,options);
    }
    return {kept:keep.length,repoured:poured.regions,...unfilled(poured),...(poured.why&&{why:poured.why})};
  }

  function pendingPlanes(doc){
    const evaluated=WaffleCopper.evaluated(doc);
    return polygons(doc).filter(p=>p.powerPlane&&!evaluated.has(p.id)).map(p=>p.id);
  }

  function unverifiedZones(doc){
    const tagged=new Set((doc.pcbDrawing?.pours||[]).map(r=>r.polygon));
    return polygons(doc).filter(p=>tagged.has(p.id)).map(p=>p.id);
  }
  // Adopt fresh artwork or solve Eagle and unverifiable tagged zones without blocking the editor:
  // computed step by step with the overlay in the pour worker (idle slices without one), then
  // committed by the same apply(). Call before the board is shown; resolves like adopt().
  /** @param {{signal?: AbortSignal, project?: Project, rules?: Rules}} [opts] */
  async function adoptAsync(doc,defs,opts={}){
    const {signal,...options}=opts;
    const aborted=()=>Object.assign(Error("Import cancelled."),{name:"AbortError"});
    if(signal?.aborted)throw aborted();
    if(queryPending(doc,options)){
      await queryReady(doc,options);
      if(signal?.aborted)throw aborted();
    }
    const d=doc?.pcbDrawing,mode=d?.sourceFill;
    const planes=pendingPlanes(doc);
    if(!mode&&!planes.length)return false;
    let ids;
    if(!mode)ids=planes;
    else if(mode==="pour"){
      const has=new Set((d.pours||[]).map(r=>r.polygon));
      ids=polygons(doc).filter(p=>!has.has(p.id)).map(p=>p.id);
    }else{
      if(adopt(doc,defs,options,false)){if(!planes.length)return true;ids=planes;}
      else ids=[...new Set([...unverifiedZones(doc),...planes])];
    }
    if(!ids.length)return adopt(doc,defs,options,false);
    const control={}, cancel=()=>stopRun(control), pool=solvePool();
    signal?.addEventListener("abort",cancel,{once:true});
    try{
      const result=await repourParallel(doc,defs,{...options,only:ids,control,active:()=>!signal?.aborted},pool?.available?pool:null);
      if(!result||signal?.aborted)throw aborted();
      if(d)delete d.sourceFill;
      try{apply(doc,defs,{...options,only:ids,result});}catch(e){if(d&&mode)d.sourceFill=mode;throw e;}
      noteAdoption(doc);
    }finally{signal?.removeEventListener("abort",cancel);}
    return true;
  }

  // ----------------------------------------------------- Altium conversion
  // Polygons6 record properties -> polygon item. `toLayer` and `netName`
  // are the importer's layer and net lookups.
  /** @param {{toLayer?: (layer: string) => LayerName, netName?: (index: number) => string}} [options] */
  function fromAltium(p,options={}){
    const {toLayer,netName}=options;
    // The conversion lives in pcb-import.js (WafflePCB), which the import worker also loads.
    const q=globalThis.WafflePCB?.polygon?.({POLYGONTYPE:"Polygon",...p},{toLayer,netName});
    if(!q)throw Error("Unsupported Altium polygon record.");
    const {points,kind,closed,...fields}=q;
    return make(points,fields);
  }

  // ------------------------------------------------------------ live pours
  // Live pours (Allegro dynamic shapes). After every edit, undo and redo the
  // editor emits "change"; once idle, the pours whose signature no longer
  // matches the board and that were poured before are repoured in pour
  // order. A dedicated worker mirrors journaled board edits and runs the
  // physical input check, prepare, solve and encoding. When workers are
  // unavailable the same work runs in idle slices. Copper uses host.derive(),
  // which changes the document without an undo checkpoint and keeps redo.
  //
  // Why that is one undo step: copper is derived data. An edit's undo
  // snapshot is taken before the edit, so it holds the copper that matched the
  // old geometry; undo restores both together. A repour that lands after the
  // edit only rewrites the current state, never a history entry, and a job
  // whose revision changed before it finishes is discarded. If redo restores
  // a state whose repour had not finished, that state is stale and the live
  // engine repours it again. Polygons never poured (imported zones, Shelved)
  // are left alone: live mode keeps poured copper current. A pour added after
  // its board was first seen (a paste, a script, an applied proposal) is new,
  // so it is poured at once, like one drawn through the dialog.
  const known=new Map();
  function noteKnown(){for(const d of live.host?.project?.()?.documents||[])if(d.kind==="pcb"&&!known.has(d.id))known.set(d.id,new Set((d.items||[]).filter(i=>i.kind==="polygon").map(i=>i.id)));}
  const added=(doc,id)=>{const k=known.get(doc.id);if(!k||k.has(id))return false;const i=(doc.items||[]).find(x=>x.id===id);return !!i&&!i.shelved&&!i.cutout;}; // known pours first: no item scan per pour
  function eligibleStale(doc,staleIds,evaluated=WaffleCopper.evaluated(doc)){
    if(!staleIds.length)return [];
    return staleIds.filter(id=>evaluated.has(id)||added(doc,id));
  }
  function runnableStale(doc,defs,options,all,sigs,failed,eligible){
    const ids=all.filter(eligible);
    if(!sigs)return ids;
    const held=new Set(ids.filter(id=>failed[id]&&failed[id].sig===sigs[id])); // (null: a rule still cannot be asked)
    if(!held.size)return ids;
    // Keep the same-input failure dormant. Its dependents can run when it is
    // eligible again, and separately runnable pours still proceed.
    const list=polygons(doc),deps=pourDependencies(doc,defs,list,options,doc.pcbDrawing?.pours);
    forwardMarkPrerequisites(list,deps,p=>eligible(p.id),i=>held.has(list[i].id),p=>held.add(p.id));
    return ids.filter(id=>!held.has(id));
  }
  // The editor's revision, as copper is worked out at it: with the lettering of its text, which a preference, or a module
  // that draws text, changes with no edit.
  const revisionOf=H=>{const rev=H?.revision?.();return rev==null?null:rev+":"+globalThis.WafflePCBText?.lettering();};
  const live={mode:null,host:null,running:null,edited:null,unplanned:false,asked:null,inputs:null,last:null,cache:null,verifyingWait:null};
  function wakeVerifying(doc){if(live.verifyingWait===doc){live.verifyingWait=null;live.host?.redraw?.();}}
  const workersRun=()=>typeof Worker==="function"&&workerPool()?.canStart?.()!==false;
  const canMirror=()=>live.remoteEnabled!==false&&workersRun()&&
    !!globalThis.document?.baseURI&&!!(globalThis.WaffleLivePourClient||globalThis.WaffleLazy?.need);
  function editorVisible(){return globalThis.WaffleKernelHost?.get?.("power")?.visible?.()!==false;}
  function copperRuleScopes(doc,project){
    const rules=pourRules(doc,{project});
    return fillTypes.flatMap(type=>activeCopperRules(rules,type)).flatMap(r=>[r.scope,r.scope2]).filter(Boolean);
  }
  const scopeSelector=scope=>globalThis.WaffleDesignQueryRecord?.toSelector?.(scope)||scope;
  function scopedWorkerSnapshot(doc,project){
    // A fresh project identity invalidates the spatial and scalar scope indexes.
    return copperRuleScopes(doc,project).some(scope=>scope.kind==="query"||
      scope.languageVersion===1&&!scopeSelector(scope).kind);
  }
  const boardScopeFamilies=new Set(["all","net","layer","component","room","polygon","padkind"]);
  function scopeUsesSheets(node){
    if(!node)return false;
    if(node.args)return node.args.some(scopeUsesSheets);
    if(node.arg)return scopeUsesSheets(node.arg);
    // Named room/near anchors resolve on this PCB. Signal, hierarchy and
    // parameter expressions may read a schematic outside the visible board.
    return node.type==="relation"?!boardScopeFamilies.has(node.family):
      node.type==="near"?!/^\s*(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*(?:mm|um|µm|mil|in|cm)?\s*$/i.test(node.radius?.source):node.type==="compare";
  }
  function folderPourDependencies(host,doc,project){
    const folder=host?.folderProject?.();
    if(!folder||folder.standalone)return null;
    const incomplete=new Set(),check=id=>{if(id&&folder.ownerReady?.(id)===false)incomplete.add(id);};
    check(doc.id);
    let needsSheets=false;
    for(const scope of copperRuleScopes(doc,project)){
      for(const {target} of scope.bindings||[]){
        check(target?.docId);check(target?.ownerId);
      }
      const selector=scopeSelector(scope);
      if(selector.kind==="query"||!selector.kind){
        const parsed=globalThis.WaffleDesignQueryParser?.parse?.(scope.source);
        if(!parsed?.ok||scopeUsesSheets(parsed.ast))needsSheets=true;
      }else if(!boardScopeFamilies.has(selector.kind))needsSheets=true;
    }
    if(!needsSheets){
      const autoRules=hasConnectRules(pourRules(doc,{project}),"auto");
      needsSheets=(doc.items||[]).some(i=>i.kind==="polygon"&&!i.cutout&&!i.shelved&&
        (i.connectStyle==="auto"||i.viaConnectStyle==="auto"||autoRules&&!!i.net));
    }
    const sheets=needsSheets&&folder.completeFor?.("erc")===false;
    return incomplete.size||sheets?{folder,ids:[...incomplete],sheets}:null;
  }
  function waitForFolder(host,doc,project){
    const folder=host.folderProject?.();
    if(live.folderWait?.folder!==folder){
      live.folderWait?.off?.();
      live.folderWait={folder,off:folder?.on?.(event=>{
        if(event!=="loaded"||live.host!==host||host.folderProject?.()!==folder)return;
        if(live.withheld)sourcePreparation.delete(live.withheld.doc);
        stateMemo=new WeakMap();pageSigning=null;live.cache=null;
        live.withheld=null;host.redraw?.();schedule(true);
      })};
    }
    live.withheld={doc,project,rev:revisionOf(host)};
  }
  function canMirrorBoard(doc,project){
    return canMirror()&&doc?.kind==="pcb"&&project?.documents?.includes(doc)&&
      !doc.pcbDrawing?.sourceFill&&doc.pcbDrawing?.pourSignatureVersion!==3;
  }
  // Run by the dedicated worker. All of the work that reads the whole board
  // (including the post-fill signatures) finishes before the editor derives.
  // parallel: the driver has solve workers, so the stale pours are handed to it as one request
  // ({repour: options}; it answers with repourParallel's result) instead of solved one by one here.
  // A live refill job's changed rows (live-pour-worker.js refill: the edited ones and the ones the rules
  // kit named), kept while every job names its own: a pour prepared some jobs ago asks what changed
  // since (job.since(seq): the ids, and the rows still on the board as they are now, each with its
  // box), to learn that no changed row gives it anything or to prepare only the changed ones again
  // (prepareSteps). A job that does not list its changes, or one after anything else reached the
  // mirror (definitions, fields, the project: hold.unlisted), starts the log again after itself:
  // nothing prepared before it is vouched for. hold: {log, unlisted}, kept by the mirror; job: this
  // job's area (changedItems, narrowed), given seq and, with withSince, since; at(id): a row's place.
  function logJob(hold,job,seq,doc,defs,at,withSince=true){
    const listed=!!job.narrowed&&!hold.unlisted&&!!hold.log;
    if(listed){hold.log.push({seq,ids:job.changedItems});if(hold.log.length>32)hold.log.shift();}
    else hold.log=[];
    hold.unlisted=false;job.seq=seq;
    if(!withSince||!job.narrowed)return;
    const log=hold.log,memo=new Map();
    job.since=from=>{
      if(from==null||from>=seq||!log.length||log[0].seq>from+1)return null;
      let answer=memo.get(from);
      if(answer)return answer;
      let ids=job.changedItems;
      if(from<seq-1){ids=new Set();for(const e of log)if(e.seq>from)for(const id of e.ids)ids.add(id);}
      const rows=[],boxes=[];
      for(const id of ids){const k=at(id);if(k!=null){rows.push(doc.items[k]);boxes.push(itemBox(doc.items[k],defs));}}
      memo.set(from,answer={ids,rows,boxes});
      return answer;
    };
  }
  function* liveWorkerSteps(doc,defs,{project,known,failed,area,mirrorSignatures,boardText,parallel,ruleSet,probe,passing}){
    const drawing=doc.pcbDrawing;
    // Source hatches and the old format's verified artwork can require changes to items.
    // The usual source-adoption path handles those edits with its provenance checks.
    if(drawing?.sourceFill||drawing?.pourSignatureVersion===3||
      (doc.items||[]).some(i=>i.sourcePour!=null))return {unsupported:true};
    const options=heldRules(doc,{project,area,mirrorSignatures,slices:true,reuse:false,ruleSet,passing,noConnections:true}),keep=new Set(known),evaluated=WaffleCopper.evaluated(doc);
    const eligible=id=>evaluated.has(id)||!keep.has(id);
    const basis=yield* pauses(polygonBasisSteps(doc,defs,options,SLICE_CHUNK));
    let sigs=yield* pauses(regionSignatureSteps(basis,drawing?.pours||[],SLICE_CHUNK));
    yield* pauses(priorSignatureSteps(doc,defs,options,sigs,SLICE_CHUNK));
    let all=staleFromSignatures(doc,sigs);
    const ids=runnableStale(doc,defs,options,all,sigs,failed,eligible);
    if(!ids.length)return {ids,all,next:[]};
    if(probe)return {engine:true};
    dropUnusable(doc,defs,ids,options);

    // The board's own signature reads no pour: with solve workers it is hashed while every pour
    // waits on its solve (repourParallel's options.idle), and what is left of it after the last one.
    const board=WafflePCBPours.signatureSteps(doc,defs,SLICE_CHUNK,project,false,undefined,undefined,boardText);
    let signed=null;
    const ahead=ms=>{
      if(signed)return false;
      const t=now();let x;
      do x=board.next();while(!x.done&&now()-t<ms);
      if(x.done)signed=x;
      return !x.done;
    };
    const result=parallel?yield {repour:{...options,only:ids,idle:ahead}}:yield* repourSteps(doc,defs,{...options,only:ids});
    while(!signed){const x=board.next();if(x.done)signed=x;else yield;}
    const boardSig=signed.value;
    const plan=yield* pauses(commitPlanSteps(doc,defs,{...options,only:ids,result,boardSig},SLICE_CHUNK,basis));
    const view={...doc,pcbDrawing:{...(drawing||{annotations:{}})}};
    // The view is this board with the new copper: the contour digests of the pours this job left alone
    // are the board's, and the next job reads the ones made here (copperBases).
    let digests=basisMemo.get(doc);
    if(!digests)basisMemo.set(doc,digests=new Map());
    basisMemo.set(view,digests);
    apply(view,defs,{...scopedBoardView(doc,defs,options),only:ids,plan,result,detached:true,derived:true});
    sigs=result.signatures;all=staleFromSignatures(view,sigs);
    const failuresAfter={...failed};
    for(const id of Object.keys(result.stats.polygons))if(!result.stats.polygons[id]?.failed)delete failuresAfter[id];
    for(const f of result.failed)failuresAfter[f.id]={sig:sigs[f.id]};
    const next=runnableStale(view,defs,options,all,sigs,failuresAfter,eligible);
    // Connection descriptions can contain every pad on the board. The editor's
    // live statistics use aggregate timings; the dialog computes details on demand.
    for(const stats of Object.values(result.stats.polygons))delete stats.connections;
    return {ids,all,next,drawing:view.pcbDrawing,stamp:view.sourcePourSignature,
      stats:result.stats,failed:result.failed,signatures:sigs,unverified:result.unverified,bases:[...result.bases]};
  }
  const liveEnabled=()=>liveMode()==="live"&&editorVisible();
  // As the design rule mirror (drc-view.js sessionFor): the refill worker and its mirror stay warm
  // while live pours are on and a board it can mirror is in view, so the next edit finds each pour's
  // sessions and solved components (held as typed arrays). Otherwise it goes by the rule of WaffleHoldings.
  const refillWorkerNeeded=()=>{
    const H=live.host,doc=H?.doc?.();
    return liveEnabled()&&!globalThis.WaffleKernelHost?.get?.("power")?.efficient?.()&&doc?.kind==="pcb"&&canMirrorBoard(doc,H.project?.());
  };
  // Live slices: about SLICE_MS of work each; signatures hash SLICE_CHUNK items between checks.
  const SLICE_MS=8,SLICE_MAX=40,SLICE_CHUNK=1500;
  const slot=fn=>globalThis.requestIdleCallback?globalThis.requestIdleCallback(fn,{timeout:50}):setTimeout(fn,0);
  const idle=fn=>{const idl=globalThis.WaffleKernelHost?.get?.("idle");return globalThis.requestIdleCallback?globalThis.requestIdleCallback(fn,{timeout:150}):idl?.afterFrame?idl.afterFrame(fn):setTimeout(fn,0);};
  function liveMode(){
    if(live.mode)return live.mode;
    let v=null;try{v=(globalThis.WafflePref||globalThis.WafflePrefs)?.get?.("pcb.livePours");}catch{v=null;}
    return v==="manual"?"manual":"live";
  }
  function setLiveMode(mode){
    live.mode=mode==="manual"?"manual":"live";
    try{globalThis.WafflePrefs?.set?.("pcb.livePours",live.mode);}catch{/* not stored */}
    try{globalThis.WaffleNavCommon?.setChecked?.("pour-live",live.mode==="live");}catch{/* no menu */}
    stateMemo=new WeakMap();pageSigning=null;live.cache=null;live.host?.invalidate?.();
    if(live.mode==="live")schedule(true);
    else{
      const hadWait=!!live.verifyingWait;live.verifyingWait=null;
      cancelDragSpec("mode",false);if(live.host)WaffleFollow.cancel("refill");live.client?.cancel();forgetTilePreview();
      if(hadWait)live.host?.redraw?.();
    }
    return live.mode;
  }
  // Stale polygons that were poured before, cached per document revision.
  function liveStale(doc,defs){const g=liveStaleSteps(doc,defs);let r=g.next();while(!r.done)r=g.next();return r.value;}
  // liveStale as steps: the same stale() answer, its signatures hashed in chunks.
  function* liveStaleSteps(doc,defs,chunk=Infinity){
    const H=live.host,rev=revisionOf(H);
    const failed=failures(doc),cached=live.cache;
    if(cached&&cached.doc===doc&&cached.rev===rev&&cached.defs===defs&&rev!=null&&Array.isArray(cached.ids)&&
        (cached.runnable||!Object.keys(failed).length))return cached.ids;
    const d=doc.pcbDrawing,options={project:H?.project?.()};
    let all,sigs,basis;
    if(!d?.sourceFill&&readableVersion(d)){
      // What stale() computes, in steps.
      sigs=yield* polygonSignatureSteps(doc,defs,{...options,keepBasis:b=>{basis=b;}},chunk);
      all=staleFromSignatures(doc,sigs);
    }else all=inspectCopper(doc,defs,options,"live").stale.slice();
    const eligible=new Set(eligibleStale(doc,all));
    const ids=runnableStale(doc,defs,options,all,sigs,failed,id=>eligible.has(id));
    live.cache={doc,rev,defs,ids,all,runnable:true,basis:ids.length?basis:null};
    return ids;
  }
  // Live pours on the shared pour pool (LIVE.pool false: the single live worker, for measurements).
  const LIVE_WORKERS=4,LIVE={pool:true};
  function livePool(){if(!LIVE.pool)return null;const p=solvePool();return p?.available?p:null;}
  const stillHere=(host,doc)=>host.doc?.()===doc||
    (live.saving?.doc===doc&&live.saving.project===host.project?.()&&live.saving.project.documents.includes(doc));
  // The live check of this revision left no pour to refill.
  function refilled(H,doc,rev){
    const c=live.cache;
    return !!c&&c.doc===doc&&c.rev===rev&&rev!=null&&c.defs===H.defs?.()&&Array.isArray(c.ids)&&!c.ids.length;
  }
  // ---- the live refill, a client of WaffleFollow ("refill")
  // What a refill reads, as one value: the board, its rules, the library, the parameters and the sheets its scopes ask
  // about. The editor's revision covers them all, so any edit starts it again (the worker is sent only what changed).
  function refillReads(){
    const H=live.host,project=H.project?.(),docs=project?.documents,rev=revisionOf(H),now=[H,rev,H.defs?.(),project,docs,docs?.length];
    if(rev==null)return null;
    if(!live.inputs||now.some((v,k)=>v!==live.inputs[k]))live.inputs=now;
    return live.inputs;
  }
  // The board a Save waits for, else the one shown. A board left while its refill was due (live.asked) keeps it until
  // its turn: a Save may still ask for it.
  function refillDocs(){
    const H=live.host,saved=live.saving?.doc,shown=H?.doc?.(),left=live.asked;
    if(saved&&stillHere(H,saved))return [saved];
    return [shown,left!==shown?left:null].filter(d=>d?.kind==="pcb");
  }
  // asked: whatever was found when the board was last looked at. Without it, a board that comes into view or is read
  // again is due when it was edited, or when its stored copper is not known to match it.
  function refillDue(doc,asked){
    const H=live.host,rev=revisionOf(H),withheld=live.withheld;
    if(!stillHere(H,doc)&&live.asked!==doc||pooled?.whole===doc||refilled(H,doc,rev)||!(doc.items||[]).some(i=>i.kind==="polygon"))return false;
    if(withheld?.doc===doc&&withheld.rev===rev&&withheld.project===H.project?.())return false;
    if(asked||live.edited===rev&&(!live.asked||live.asked===doc))return true;
    const defs=H.defs(),options={project:H.project?.()};
    // Copper of another tool that its board no longer matches is filled here; what matches is adopted where it is read.
    if(doc.pcbDrawing?.sourceFill){
      if(!WaffleCopper.regions(doc).length)return false;
      const {state,reason}=inspectCopper(doc,defs,options);
      return state!=="none"&&state!=="current"&&reason!=="source-adoption";
    }
    return WaffleCopper.evaluated(doc).size>0&&inspectCopper(doc,defs,options,true)?.state!=="current";
  }
  /** Asks for a refill that no edit asks for. One under way or due already is that refill. */
  function schedule(asked=false){if(live.host&&!WaffleFollow.pending("refill",refillDocs()[0]))WaffleFollow.plan("refill",{asked});}
  // Whether a refill is on its way. An edit is planned in a task of its own: until then its refill is due and not yet
  // asked for. While the window is hidden a refill rests, and whoever needs the copper does not wait for it.
  const refillPending=doc=>liveEnabled()&&(WaffleFollow.pending("refill",doc)||live.unplanned&&refillDue(doc));
  const refillFault=doc=>live.host?WaffleFollow.fault("refill",doc):null;
  // A timed-out or interrupted job has no result whose signatures can be trusted.
  // Track its intended work on this exact revision before an ordinary Save can proceed.
  // Resolves to the step that writes the marks, or null when the board changed meanwhile.
  async function interruptedRefill(H,doc,defs,project,still,error,lost){
    const options={project},nothing=()=>{};
    // A missing dependency cannot establish that retained copper is stale.
    if(queryPending(doc,options)||folderPourDependencies(H,doc,project))return still()?nothing:null;
    const list=polygons(doc),available=list.map(p=>p.id);
    let signatures,all,marked;
    try{
      const check=await driveSlices(polygonSignatureSteps(doc,defs,options,SLICE_CHUNK),still);
      if(!check||!still())return null;
      signatures=check.value;all=staleFromSignatures(doc,signatures);
      const eligible=new Set(eligibleStale(doc,available)),dirty=new Set(all.filter(id=>eligible.has(id)));
      const deps=dirty.size?pourDependencies(doc,defs,list,options,doc.pcbDrawing?.pours):null;
      if(deps)forwardMarkPrerequisites(list,deps,p=>eligible.has(p.id),i=>dirty.has(list[i].id),p=>dirty.add(p.id));
      marked=available.filter(id=>dirty.has(id));
    }catch{
      // A failure while inspecting the inputs cannot establish which prior copper is valid.
      signatures=null;all=available;marked=eligibleStale(doc,all);
    }
    if(!still())return null;
    if(!error&&!marked.length)return nothing;
    return ()=>{
      if(marked.length)H.derive(()=>{
        if(error){
          // Keep failed inputs dormant. An ordinary pause can retry on resume.
          const eligible=new Set(marked);
          if(!lost)noteFailures(doc,{failed:all.filter(id=>eligible.has(id)).map(id=>({id,reason:error})),signatures});
        }
        WaffleCopper.setUnverified(doc.pcbDrawing||={annotations:{}},marked);
      },{source:"pours",touched:{doc,items:[],fields:["pcbDrawing"]},persistDerived:true});
      const rev=revisionOf(H);
      if(error){
        const staleIds=new Set([...all,...marked]);
        live.cache={doc,rev,defs:H.defs(),all:available.filter(id=>staleIds.has(id)),ids:[],runnable:true};
      }else live.cache=null;
      tileSettled(doc,rev);
      wakeVerifying(doc);
    };
  }
  // A refill nobody asked for says what the regions leave open once, not after every edit (the Pours panel keeps it).
  const saidOfRegions=new WeakMap();
  // commit() gives the bases it wrote (replacedBases): the change names those polygons too.
  function publishLiveCopper(host,doc,commit,only){
    const span=globalThis.WaffleDiagnostics?.performance?.begin("pours","publish"),touched=hintFor(doc,only);
    try{host.derive(()=>{const bases=commit();touched?.items.push(...bases.keys());},{source:"pours",touched});span?.end("completed");}
    catch(error){span?.end("failed");throw error;}
    const warning=regionsWarning(doc,host.defs(),{project:host.project?.()});
    if(warning&&warning!==saidOfRegions.get(doc))host.info?.(warning);
    saidOfRegions.set(doc,warning);
  }
  // A DRC pass reads one revision of the stored copper. Let an automatic
  // refill resume its current work after the last reader releases that board.
  const storedReads=new WeakMap();
  async function readStored(doc,read){
    let gate=storedReads.get(doc);
    if(!gate){
      gate={count:0};gate.wait=new Promise(resolve=>{gate.release=resolve;});
      storedReads.set(doc,gate);
    }
    gate.count++;
    try{return await read();}
    finally{if(!--gate.count){storedReads.delete(doc);gate.release();}}
  }
  const waitingReader=doc=>storedReads.get(doc)?.wait;
  // Speculative exact pour refill on drag pause (WaffleAdaptive + WaffleAdaptiveSensors).
  const SPEC_MAX_OVERLAY=64;
  function emptySpecState(){return {handle:null,signature:"",revKey:"",board:null,project:null,defs:null,baseRev:null,baseSeq:null,versions:null,itemCount:0,rowCount:0,pours:null,pourSignatures:null,sourcePourSignature:undefined,unverified:undefined,lettering:undefined,rulesHash:"",failuresHash:"",idSet:null,startedAt:0,recorded:false};}
  let specState=emptySpecState();
  const specStats={started:0,hits:0,misses:0,late:0,promotions:0,skippedPower:0};
  function resetSpecStats(){specStats.started=0;specStats.hits=0;specStats.misses=0;specStats.late=0;specStats.promotions=0;specStats.skippedPower=0;}
  function hashSpecValue(v){const h=fastHasher(true);h.value(v);return h.hex();}
  function overlaySignature(boardRev,rows,defs){
    const list=[...rows].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0),h=fastHasher(true);
    h.value(boardRev);
    for(const item of list){h.value(item);if(item.kind==="part")h.value(fpPrint(defs,item));}
    return h.hex();
  }
  const hasActivePours=doc=>doc?.kind==="pcb"&&polygons(doc).length>0;
  // The drag in the hand, or null while it is back where it started, unless it was turned on the way.
  function movedDrag(H){
    const drag=H.drag?.();
    return !drag?.mirrorItems&&Array.isArray(drag?.lastDelta)&&!drag.lastDelta[0]&&!drag.lastDelta[1]?null:drag;
  }
  function recordDragSpecMiss(state,wastedMs){
    if(!state||state.recorded)return;
    state.recorded=true;
    specStats.misses++;
    globalThis.WaffleKernelHost?.get?.("adaptive")?.timing?.recordOutcome?.("pour-refill","miss",{wastedMs:Math.max(0,wastedMs||0)});
  }
  function cancelDragSpec(reason="user",countMiss=false){
    const state=specState;
    specState=emptySpecState();
    globalThis.WaffleKernelHost?.get?.("adaptive")?.cancelSpeculation?.("pour-refill",countMiss?"user":reason);
    live.client?.cancelSpeculate?.();
    if(countMiss&&state.handle&&!state.recorded){
      recordDragSpecMiss(state,state.handle.elapsedMs?.()||Math.max(0,now()-state.startedAt));
    }
  }
  function onDragPause(event){
    if(!event)return;
    if(event.type==="reset"||event.type==="cancel"){cancelDragSpec("user",true);return;}
    const H=live.host,A=globalThis.WaffleKernelHost?.get?.("adaptive");
    if(event.type==="commit"){
      if(event.outcome==="late"&&H&&liveEnabled()&&!live.running&&A?.enabled?.("timing")&&
        !globalThis.WaffleKernelHost?.get?.("power")?.idle?.()){
        const doc=H.doc?.(),project=H.project?.(),defs=H.defs?.(),journal=journalOf();
        // Too late to work out what follows the drop: what is in the hand says whether it could have been predicted.
        const held=globalThis.WaffleBoardEdit?.inHand(movedDrag(H));
        if(hasActivePours(doc)&&canMirrorBoard(doc,project)&&live.client?.canSpeculate?.(doc,defs,project,journal)&&
          held&&held.length<=SPEC_MAX_OVERLAY){
          specStats.late++;
          A.timing?.recordOutcome?.("pour-refill","late");
        }
      }
      return;
    }
    if(event.type!=="pause")return;
    if(!H||!liveEnabled()||live.running||!A?.enabled?.("timing")||typeof A.speculate!=="function")return;
    if(globalThis.WaffleKernelHost?.get?.("power")?.idle?.()){specStats.skippedPower++;return;}
    const doc=H.doc?.(),project=H.project?.(),defs=H.defs?.();
    if(!hasActivePours(doc)||!canMirrorBoard(doc,project))return;
    const journal=journalOf();
    if(!journal||typeof journal.recordedChanges!=="function")return;
    if(globalThis.WaffleLazy?.engine?.())return; // the refill of the drop loads the engine: until then a solve ahead of it is slow
    const specMeta=live.client?.canSpeculate?.(doc,defs,project,journal);
    if(!specMeta)return;
    // What a drop here would change on the board, or null when that is not known.
    const next=globalThis.WaffleBoardEdit?.afterDrop(movedDrag(H),doc,project,defs,SPEC_MAX_OVERLAY);
    if(!next)return;
    const {rows,removed}=next;
    const baseRev=revisionOf(H),drawing=doc.pcbDrawing;
    const revKey=(doc.id||"")+"@"+String(baseRev??"");
    const sig=overlaySignature(revKey,rows,defs);
    const entry={handle:null,signature:sig,revKey,board:doc,project,defs,baseRev,baseSeq:specMeta.seq,versions:specMeta.versions,
      itemCount:doc.items.length-removed.length,rowCount:rows.length,pours:drawing?.pours,pourSignatures:drawing?.pourSignatures,
      sourcePourSignature:doc.sourcePourSignature,unverified:WaffleCopper.unverified(drawing),lettering:globalThis.WafflePCBText?.lettering(),
      rulesHash:hashSpecValue(pourRules(doc,{project})),failuresHash:hashSpecValue(failures(doc)),
      idSet:new Set([...rows.map(i=>i.id),...removed]),startedAt:now(),recorded:false};
    const still=()=>live.host===H&&liveEnabled()&&H.doc?.()===doc&&H.project?.()===project&&H.defs?.()===defs&&
      !globalThis.WaffleKernelHost?.get?.("power")?.idle?.();
    const handle=A.speculate({
      channel:"pour-refill",
      signature:sig,
      priority:"background",
      run(signal){
        if(signal?.aborted||!still())return null;
        const p=live.client?.speculate?.(doc,{
          overlay:rows.map(item=>({id:item.id,item})),removed,defs,project,known:known.get(doc.id)||new Set(),failed:failures(doc),journal
        },()=>!signal?.aborted&&still());
        if(!p||typeof p.then!=="function")return null;
        return p.catch(()=>{
          if(specState===entry)specState=emptySpecState();
          return null;
        });
      },
      onCancel(reason){
        live.client?.cancelSpeculate?.();
        if(reason==="user"||reason==="replaced")recordDragSpecMiss(entry,Math.max(0,now()-entry.startedAt));
        if(specState===entry)specState=emptySpecState();
      }
    });
    if(!handle||handle.skipped){
      if(handle?.reason==="power-idle")specStats.skippedPower++;
      return;
    }
    if(handle===specState.handle&&specState.signature===sig)return;
    entry.handle=handle;
    specState=entry;
    specStats.started++;
    handle.promise?.then?.(val=>{
      if(val==null&&specState===entry)specState=emptySpecState();
    },()=>{
      if(specState===entry)specState=emptySpecState(); // silent: optional-cache
    });
  }
  function matchSpecState(doc,defs,project,journal){
    const st=specState;
    if(!st.handle||st.board!==doc||st.defs!==defs||st.project!==project)return null;
    const drawing=doc.pcbDrawing;
    if(st.pours!==drawing?.pours||st.pourSignatures!==drawing?.pourSignatures||
      st.sourcePourSignature!==doc.sourcePourSignature||
      st.unverified!==WaffleCopper.unverified(drawing)||st.lettering!==globalThis.WafflePCBText?.lettering())return null;
    const items=doc.items||[];
    if(items.length!==st.itemCount)return null;
    const status=st.handle.status?.();
    if(status!=="resolved"&&status!=="pending")return null;
    const C=live.client||globalThis.WaffleLivePourClient;
    if(!journal||st.baseSeq==null||!st.versions||!C?.sameVersions?.(st.versions,C.versionsFor?.(project,journal),doc))return null;
    const ch=journal.recordedChanges?.(doc,st.baseSeq);
    if(!ch?.ids)return null;
    for(const id of ch.ids)if(!st.idSet.has(id))return null;
    if(hashSpecValue(pourRules(doc,{project}))!==st.rulesHash)return null;
    if(hashSpecValue(failures(doc))!==st.failuresHash)return null;
    const rows=[];
    for(let i=0;i<items.length&&rows.length<st.idSet.size;i++)if(st.idSet.has(items[i].id))rows.push(items[i]);
    if(rows.length!==st.rowCount)return null;
    if(overlaySignature(st.revKey,rows,defs)!==st.signature)return null;
    specState=emptySpecState();
    return st;
  }
  const validLiveWorkerResult=r=>!!r&&!r.unsupported&&Array.isArray(r.ids)&&Array.isArray(r.all)&&Array.isArray(r.next)&&
    (!r.ids.length||!!(r.drawing&&r.stats?.polygons&&r.transport&&Array.isArray(r.unverified)));
  function unbindDragPause(){
    live.offDragPause?.();live.offDragPause=null;
    if(live.offAdaptiveReady){
      try{globalThis.removeEventListener?.("waffle-adaptive-sensors-ready",live.offAdaptiveReady);}catch{/* no DOM */}
      live.offAdaptiveReady=null;
    }
  }
  function bindDragPause(){
    unbindDragPause();
    const S=globalThis.WaffleAdaptiveSensors;
    if(typeof S?.onDragPause==="function"){
      live.offDragPause=S.onDragPause(onDragPause,{consumer:"pour-refill"});
      return;
    }
    if(typeof globalThis.addEventListener==="function"){
      const onReady=()=>{
        if(live.offAdaptiveReady===onReady)live.offAdaptiveReady=null;
        if(live.host&&typeof globalThis.WaffleAdaptiveSensors?.onDragPause==="function")bindDragPause();
      };
      live.offAdaptiveReady=onReady;
      try{globalThis.addEventListener("waffle-adaptive-sensors-ready",onReady,{once:true});}catch{/* no DOM */}
    }
  }
  // One refill. What WaffleFollow waits for is worked out beside the editor; the copper it brings is stored in one short
  // step of its own, and only while everything it was made from stands (refillReads).
  function* refillSteps(doc,_slice,o){
    while(storedReads.has(doc))yield waitingReader(doc);
    const H=live.host,stop=()=>{if(specState.handle)cancelDragSpec("abort",false);};
    if(!stillHere(H,doc)){stop();if(live.asked===doc)live.asked=null;return WaffleFollow.again(o);}
    const project=H.project?.();
    // Both live refill paths wait for the compiler to interpret scoped rules.
    const dependency=ruleDependency(doc,{project});
    if(dependency){
      stop();
      if(!ruleLoadFailures.has(dependency))loadRuleDependency(dependency)?.catch(error=>globalThis.WaffleDiagnostics?.failed?.(error));
      else wakeVerifying(doc);
      return;
    }
    if(folderPourDependencies(H,doc,project)){stop();waitForFolder(H,doc,project);return;}
    live.withheld=null;
    const reads=refillReads(),control={},request=live.running={doc,ids:[],control};
    const still=()=>!control.stopped&&live.host===H&&liveEnabled()&&stillHere(H,doc)&&refillReads()===reads;
    try{
      const mirrored=canMirrorBoard(doc,project);
      let copper=null;
      if(!mirrored)cancelDragSpec("fallback",false);
      else try{copper=yield refillInWorker(doc,request,still);}
      catch(e){
        // None runs in this page: fall back to refillInPage without failing the board.
        if(e?.unavailable&&!workersRun())live.client?.close();
        else throw e;
      }
      if(!copper){
        // (Copper that stands as stale does not match its board: there is nothing to adopt, and the board is not signed to find that out.)
        if(sourceMode(doc)&&sourceMode(doc)!=="fill"&&inspectCopper(doc,H.defs(),{project},"stale")!==true){
          adopt(doc,H.defs(),{project,liveHost:H},false);
          if(refillReads()!==reads)return WaffleFollow.again({asked:true});
        }
        copper=yield refillInPage(doc,request,still,mirrored);
      }
      while(storedReads.has(doc))yield waitingReader(doc);
      if(!still())throw "moved"; // (its board was left meanwhile)
      if(copper.store())return WaffleFollow.again({asked:true});
      if(live.asked===doc)live.asked=null;
    }catch(e){
      if(e?.cancelled||e==="moved"||!still()){if(!stillHere(H,doc)&&live.asked===doc)live.asked=null;return WaffleFollow.again(o);}
      const lost=e?.unavailable||e?.code==="service-failed";
      const error=e?.message||String(e),mark=yield interruptedRefill(H,doc,H.defs(),project,still,error,lost);
      if(!mark)return WaffleFollow.again(o);
      while(storedReads.has(doc))yield waitingReader(doc);
      if(!still())return WaffleFollow.again(o);
      mark();
      if(e?.code!=="service-failed")H.info?.(e?.hung?error+" Repour all to retry.":"Live repour failed ("+error+"); the pours are marked stale. Repour all to retry.");
      throw e;
    }finally{
      stopRun(control);
      if(live.running===request)live.running=null;
    }
  }
  // Both ways resolve to {store()}: stores the copper, and answers whether more pours are due now. The worker's resolves
  // to null when it cannot take this board.
  async function refillInWorker(doc,request,still){
    const H=live.host,project=H.project?.(),control=request.control;
    const defs=H.defs(),journal=journalOf(),t0=now();
    const lazy=globalThis.WaffleLazy;
    const C=await liveClient();
    // Body-distance scopes need the same measured outlines in the editor's
    // direct inspections and in the worker. Demand their reader on first use.
    if(scopedWorkerSnapshot(doc,project)&&!globalThis.WaffleDFA&&lazy?.need)await lazy.need("WaffleDFA");
    if(!globalThis.WaffleLength&&readsNetLength(doc,defs,{project})){
      if(lazy?.need)await lazy.need("WaffleLength");
      else if(typeof module!=="undefined"&&typeof require==="function")require("../pcb-routing/length-tuning.js");
    }
    if(!still())throw "moved";
    const client=live.client??=C.create(undefined,undefined,refillWorkerNeeded,{...C.REFILL,retried:retryRefill});
    let r=null,promoted=false;
    const matched=matchSpecState(doc,defs,project,journal);
    if(matched){
      let candidate=null;
      const st=matched.handle.status?.();
      if(st==="resolved")candidate=matched.handle.peek?.();
      else if(st==="pending"){
        const cancelSpec=()=>{matched.handle.cancel?.("user");live.client?.cancelSpeculate?.();};
        control.cancel=cancelSpec;
        try{candidate=await matched.handle.promise;}
        catch{candidate=null;}
        finally{if(control.cancel===cancelSpec)control.cancel=null;}
      }
      if(!still())throw "moved";
      if(validLiveWorkerResult(candidate)){
        r=candidate;promoted=true;matched.recorded=true;
        specStats.hits++;specStats.promotions++;
        globalThis.WaffleKernelHost?.get?.("adaptive")?.timing?.recordOutcome?.("pour-refill","hit",{savedMs:matched.handle.elapsedMs?.()||0});
      }else{
        recordDragSpecMiss(matched,matched.handle.elapsedMs?.()||Math.max(0,now()-matched.startedAt));
      }
    }else if(specState.handle){
      cancelDragSpec("user",true);
    }
    // A drag moves the board as it goes: nothing more of it is sent then. Once the worker has it all, the answer stands.
    const refill=async probe=>{
      control.cancel=()=>client.cancel();
      try{return await client.refill(doc,defs,project,journal,known.get(doc.id)||new Set(),failures(doc),()=>still()&&!tileDragging(),probe);}
      finally{control.cancel=null;}
    };
    if(!promoted){
      // The solves run on the engine, as Repour All's do (without it, on the JS core). It loads when the
      // worker has found stale pours, so a board whose copper is current leaves it unloaded.
      const loadEngine=lazy?.engine?.();
      r=await refill(!!loadEngine);
      if(r.engine){await loadEngine();r=await refill(false);}
    }
    if(!still())throw "moved";
    if(r.unsupported)return null;
    if(!validLiveWorkerResult(r)){
      throw Error("The live pour worker returned an incomplete refill.");
    }
    request.ids=r.ids;
    let regions=null;
    const previous=doc.pcbDrawing?.pours||[];
    if(r.drawing){
      // Keep the original objects for unchanged regions; the canvas and its GPU
      // buffers can continue to use them. All new regions arrive encoded.
      // A region held as runs comes as its fields and run keys; its runs are the ones sent with it or
      // the ones the regions here already hold (WafflePCBPours.fromRuns, runLookup).
      const C=WafflePCBPours,lookup=r.rows.some(row=>row?.fields)?C.runLookup(previous):null;
      regions=r.rows.map(row=>typeof row==="number"?previous[row]:row?.fields?C.fromRuns(row.fields,row.runs,r.runs,lookup):row);
      if(regions.some(region=>!region||!C.hasData(region)))throw Error("The live pour worker returned incomplete copper.");
      // The commit is short and its copper is ready: it takes the next task, after any input
      // already queued, and does not wait for an idle period.
      await yieldTurn();
    }
    return {store(){
      let commit=0;
      if(r.drawing){
        const start=now();
        publishLiveCopper(H,doc,()=>{
          noteFailures(doc,r);noteRefills(doc,r,new Set(r.ids));
          WaffleCopper.replace(doc,{pours:r.hasPours?regions:null,signatures:r.drawing.pourSignatures,boardSignatures:r.drawing.pourBoardSignatures,version:r.drawing.pourSignatureVersion,
            imported:r.drawing.importedPourSignature,unverified:r.unverified,stamp:r.stamp});
          const bases=new Map(r.bases);writeBases(doc,bases);
          WaffleLayers.signed.made([r.stamp,...r.ids.map(id=>r.drawing.pourSignatures?.[id])],doc,defs,project);
          globalThis.WafflePCBPours?.release?.(previous,regions);
          globalThis.WaffleCanvasFast?.releasePours?.(previous,regions);
          return bases;
        },false);
        commit=now()-start;
      }
      if(r.drawing||promoted)client.accept(r,doc,H.defs(),project,journal);
      const committedRev=revisionOf(H);
      live.cache={doc,rev:committedRev,defs:H.defs(),all:r.all,ids:r.next,runnable:true};
      if(!r.next.length){
        tileSettled(doc,committedRev);
        // Sessions built before a refill loaded the engine are built again: their worker's source has none.
        if(tiles.bare&&!tiles.busy&&!tiles.building&&globalThis.WaffleEngine?.available)dropTileWorker();
        if(!r.all.length&&H.doc?.()===doc)warmMirrorTiles(H);
        wakeVerifying(doc);
      }
      if(r.ids.length)live.last={ids:r.ids,ms:now()-t0,main:r.transport.ms+commit,
        longest:Math.max(r.transport.longest,r.transport.receive,commit),commit,polygons:r.stats.polygons,components:r.stats.components,at:Date.now(),transport:r.transport,
        received:r.bytes,regions:r.rows.length,kept:r.rows.filter(row=>typeof row==="number").length};
      return r.next.length>0;
    }};
  }
  const tileDragging=()=>!!live.host?.drag?.()?.before;
  async function refillInPage(doc,request,stands,fallback){
    const H=live.host,defs=H.defs(),project=H.project?.(),rev=revisionOf(H),t0=now();let main=0,steps=0;const slices=[];
    const timed=(fn,what="step")=>{const t=now();try{return fn();}finally{const d=now()-t;main+=d;steps=Math.max(steps,d);slices.push([what,+d.toFixed(2)]);}};
    // Every main-thread step runs in its own idle slice and the job is dropped as soon as the
    // board changes (cancellable). The canvas keeps showing the last good copper meanwhile
    // (displayState), and the new copper replaces it in one short commit.
    const control=request.control,moved=()=>!stands()||tileDragging();
    // A pause gives the browser its turn; the idle deadline after it sets the next slice's budget:
    // SLICE_MS while frames are due, up to SLICE_MAX when the editor is really idle.
    let budget=SLICE_MS;
    const pause=()=>new Promise(r=>slot(d=>{budget=d&&!d.didTimeout&&typeof d.timeRemaining==="function"?Math.max(SLICE_MS,Math.min(SLICE_MAX,d.timeRemaining())):SLICE_MS;r(waitingReader(doc));}));
    // Run a step generator in slices, pausing for the browser in between.
    const drive=async(gen,what)=>{
      for(;;){
        const t=now(),b=budget,r=timed(()=>{let x;do x=gen.next();while(!x.done&&now()-t<b);return x;},what);
        if(r.done)return r.value;
        await pause();if(moved())throw "moved";
      }
    };
    const span=globalThis.WaffleDiagnostics?.performance?.begin("pours",fallback?"fallback":"build");
    let outcome="cancelled";
    try{
      const ids=await drive(liveStaleSteps(doc,defs,SLICE_CHUNK),"stale");
      if(!ids.length){outcome="completed";return {store(){tileSettled(doc,rev);wakeVerifying(doc);return false;}};}
      const loadEngine=globalThis.WaffleLazy?.engine?.();
      if(loadEngine)await loadEngine();
      request.ids=ids;
      let result;
      // With a worker pool: the two-stage scheduler of Repour All (repourParallel: every stale pour's
      // stage 1 at once, stage 2 as the pours it reads are done, main-thread steps in short slices),
      // at most LIVE_WORKERS solves at once, one in Efficiency mode (WafflePower.efficient()). Else
      // one worker, one solve at a time. Both give the same copper. The pour pool may use every
      // core for Repour All; live pours run beside a drag, so they leave the page one core
      // (worker-pool.js cores(): its default reserve) and on two cores do not partition.
      const pool=livePool();
      if(pool){
        const limit=()=>globalThis.WaffleKernelHost?.get?.("power")?.efficient?.()?1:Math.min(LIVE_WORKERS,workerPool()?.cores?.()??LIVE_WORKERS);
        result=await repourParallel(doc,defs,{project:H.project(),only:ids,active:()=>!moved(),control,limit,beforeSlice:()=>waitingReader(doc),onProgress:p=>fillProgress(doc,p)},pool);
        if(!result||moved())throw "moved";
        main+=result.stats.main;steps=Math.max(steps,result.stats.longest);slices.push(["pool",+result.stats.main.toFixed(2)]);
      }else{
        const gen=repourSteps(doc,defs,{project:H.project(),only:ids,slices:true});
        // Main-thread steps continue through PAUSE until the slice budget is spent; tasks go to the worker.
        const step=first=>{const t=now(),b=budget;let x=first();while(!x.done&&x.value===PAUSE&&now()-t<b)x=gen.next();return x;};
        let r=timed(()=>step(()=>gen.next()),"prepare");
        while(!r.done){
          // A solve that fails (crash, budget) fails its pour only: thrown into its steps (guardedPourSteps).
          let solved,failed=null;
          if(r.value===PAUSE)solved=await pause();
          else{
            const p=mainSolve(r.value.task);
            control.cancel=()=>p.cancel();
            try{solved=await p;}catch(e){if(e?.cancelled)throw "moved";failed=e;}finally{control.cancel=null;}
          }
          if(moved())throw "moved";
          r=timed(()=>step(()=>failed?gen.throw(failed):gen.next(solved)),"prepare");
        }
        if(moved())throw "moved";
        result=r.value;
      }
      // The signatures of the new copper, then its canvas paths, each in their own slices.
      await pause();if(moved())throw "moved";
      const check=live.cache;
      const basis=rev!=null&&check?.doc===doc&&check.rev===rev&&check.defs===defs?check.basis:null;
      const plan=await drive(commitPlanSteps(doc,defs,{project:H.project(),only:ids,result},SLICE_CHUNK,basis),"signatures");
      // Paths in batches of about 8 ms (one large region is one step).
      if(globalThis.WafflePCBPours?.warm)for(let k=0;k<result.regions.length;){
        await pause();if(moved())throw "moved";
        const t=now(),b=budget;timed(()=>{do WafflePCBPours.warm(result.regions[k++]);while(k<result.regions.length&&now()-t<b);},"paths");
      }
      await pause();if(moved())throw "moved";
      span?.ready();
      outcome="completed";
      return {store(){
        const tc=now();timed(()=>{publishLiveCopper(H,doc,()=>apply(doc,defs,{project:H.project(),only:ids,result,plan,derived:true}).bases,ids);restamp(doc,result.stats.reuseSeq);},"commit");
        // Earlier copper can change a previously current neighbour's signature. The commit plan
        // already hashed the new geometry; continue the dependency chain without waiting for paint.
        const staleAfter=staleFromSignatures(doc,result.signatures),eligible=new Set(eligibleStale(doc,staleAfter));
        const next=runnableStale(doc,defs,{project:H.project()},staleAfter,result.signatures,failures(doc),id=>eligible.has(id));
        const committedRev=revisionOf(H);
        live.cache={doc,rev:committedRev,defs,all:staleAfter,ids:next,runnable:true};
        if(!next.length){tileSettled(doc,committedRev);wakeVerifying(doc);}
        live.last={ids,ms:now()-t0,main,longest:steps,commit:now()-tc,polygons:result.stats.polygons,at:Date.now(),slices};
        return next.length>0;
      }};
    }catch(e){
      if(e!=="moved"&&!moved())outcome="failed";
      throw e==="moved"||moved()?"moved":e;
    }finally{span?.end(outcome);}
  }
  function attachLive(host){
    if(!host)return;
    if(typeof host.derive!=="function")return;
    if(live.host!==host){cancelDragSpec("replace",false);live.client?.cancel();}
    live.host=host;
    let owner=host.project?.();
    function bindProject(){
      const project=host.project?.();
      if(project===owner)return;
      owner=project;
      dropTileWorker();
      textDigests.clear();textDigestChars=0;
      stateMemo=new WeakMap();pageSigning=null;live.cache=live.asked=live.inputs=live.verifyingWait=null;live.unplanned=false;
      cancelDragSpec("replace",false);
      if(live.client?.running?.())live.client.cancel();else live.client?.close();
      specOnChange();stopRun(pooled?.control);
      known.clear();noteKnown();wakeSettle();
    }
    WaffleFollow.client({id:"refill",owner:"pours",key:d=>"exact-pour:"+d.id,docs:refillDocs,reads:refillReads,rank:()=>"derive",unrecorded:"sync",
      enabled:()=>liveMode()==="live",due(d,o){live.unplanned=false;const due=refillDue(d,o.asked);if(!due){wakeSettle();wakeVerifying(d);}return due;},start:refillSteps,
      // A board whose mirror worker is already open posts its refill before the edit's frame: the post
      // is the journal's delta, and the worker solves while the frame paints.
      dispatch:rank=>rank==="derive"&&!!live.client&&refillDocs().every(d=>canMirrorBoard(d,host.project?.())),
      moved(){const d=host.doc?.();if(!live.asked&&WaffleFollow.pending("refill",d))live.asked=d;wakeSettle();}});
    host.on?.("replace",()=>{live.folderWait?.off?.();live.folderWait=null;live.withheld=null;cancelDragSpec("replace",false);bindProject();});
    // Read again from disk, by a module that loaded, or shown as it was: the board may be due with no edit.
    host.on?.("reread",()=>schedule());
    host.on?.("document",()=>{
      if(specState.board&&specState.board!==host.doc?.())cancelDragSpec("document",false);
      const owner=tiles.state?.doc||tiles.building?.doc||tiles.warm?.doc;
      if(owner&&owner!==host.doc?.())forgetTilePreview();
    });
    live.offPower?.();
    let wasVisible=editorVisible();
    live.offPower=globalThis.WaffleKernelHost?.get?.("power")?.onChange?.(state=>{
      if(!state.visible||state.efficient||state.idle){
        cancelDragSpec("power-idle",false);
        specOnChange();
      }
      if(!state.visible||state.efficient)forgetTilePreview();
      if(!state.visible){
        live.client?.cancel();
        stopRun(live.running?.control);
      }else if(!wasVisible&&liveEnabled()&&!tiles.off&&!canMirrorBoard(host.doc?.(),host.project?.()))scheduleTileEdit(host);
      wasVisible=state.visible;
      wakeSettle(); // (a hidden window's refill rests, so a Save stops waiting for it)
    });
    host.registerAction?.("pour-live",()=>{const m=setLiveMode(liveMode()==="live"?"manual":"live");host.info?.(m==="live"?"Live pours on: pours repour after each edit.":"Live pours off: repour from Tools → Polygon pours or the polygon pour manager.");});
    noteKnown();
    specListen();
    bindDragPause();
    if(typeof live.offMoveEnd==="function")live.offMoveEnd();
    const offMoveEnd=host.on?.("move-end",()=>{
      wakeSettle();
      // (A drop that changed the board has a refill coming, which looks at what was worked out ahead.)
      if(live.host===host&&specState.handle&&revisionOf(host)===specState.baseRev)cancelDragSpec("move-end",true);
    });
    live.offMoveEnd=typeof offMoveEnd==="function"?offMoveEnd:null;
    // After an edit (a project shown has its "replace", and keeps its pours and their tiles as it left them).
    host.onEdit?.(detail=>{
      if(detail?.source==="pours")return;
      bindProject();
      if(specState.board&&specState.board!==host.doc?.())cancelDragSpec("document",false);
      noteKnown();specOnChange();
      stopRun(pooled?.control);
      live.edited=revisionOf(host);live.asked=host.doc?.();live.unplanned=liveEnabled()&&refillDocs().length>0;
      if(!liveEnabled()){cancelDragSpec("mode",false);return;}
      // The tile pass is staged here, before WaffleFollow plans the refill of this edit: it goes first.
      if(canMirrorBoard(host.doc?.(),host.project?.()))scheduleMirrorTileEdit(host);
      else if(!tiles.off)scheduleTileEdit(host);
    });
    // A drag starts without an editor event: the first pointer move of a drag starts the tile loop.
    try{globalThis.document?.addEventListener?.("pointermove",dragWatch,{capture:true,passive:true});}catch{/* no DOM */}
    // Preferences › PCB › Interactive editing (prefs.js): repour after edits, and while dragging.
    // The mode is kept from here on, so that the listener tells a change made elsewhere from setLiveMode's own.
    live.mode=liveMode();
    try{
      const prefs=globalThis.WafflePrefs;
      prefs?.on?.("pcb.livePours",e=>{if((e.value==="manual"?"manual":"live")!==liveMode())setLiveMode(e.value);});
      prefs?.on?.("pcb.livePourDrag",e=>{tiles.pref=e.value==="drop"||e.value==="off"?e.value:"live";host.redraw?.();});
      prefs?.on?.("schematic.singleNegation",()=>schedule());
    }catch{/* no preferences */}
    try{
      globalThis.WaffleNavCommon?.setChecked?.("pour-live",liveMode()==="live");
    }catch{/* no menu */}
    // The board shown before this engine loaded.
    schedule();
  }
  // What the canvas should show. In live mode, stale engine pours are about
  // to be replaced, so the last copper stays visible instead of vanishing
  // between an edit and its repour; after a failed repour it is "stale".
  const ownDisplayOptions=options=>(!options?.project||options.project===live.host?.project?.())&&options?.rules==null&&!options?.boardOnly;
  const sameLiveDisplay=(doc,options)=>liveMode()==="live"&&live.host&&live.host.doc?.()===doc&&ownDisplayOptions(options);
  function displayState(doc,defs,options){
    const liveOwn=sameLiveDisplay(doc,options);
    // In live mode, with no failed repour, the answer is "source" whether or not the copper is stale (a stale
    // pour is about to be replaced), so the signature check moves out of the frame into the live job's idle slice.
    if(liveOwn&&!refillFault(doc)&&!doc?.pcbDrawing?.sourceFill&&WaffleCopper.regions(doc).length)return "source";
    // The kept report where it is current; true where its stale verdict stands over the edits since (staleStands).
    const opts=options||{};
    const kept=inspectCopper(doc,defs,opts,"stale"),report=kept===true?null:kept||inspectCopper(doc,defs,opts);
    if(report?.reason==="source-adoption")return "source";
    const s=!report?"stale":report.state==="current"?"source":report.state==="none"?"none":"stale";
    if(s!=="stale")return s;
    if(liveOwn&&!refillFault(doc))return "source";
    return (report?WaffleCopper.currentRegions(report).length:!doc?.pcbDrawing?.sourceFill&&WaffleCopper.regions(doc).some(r=>r.polygon==null))?"partial":"stale";
  }
  // A cold view can explicitly request preparation. Keep the initial graph
  // back until source links have been indexed, without adopting in a read.
  let sourcePreparation=new WeakMap();
  function prepareLiveCopper(doc,defs){
    const H=live.host,project=H?.project?.();let revision=revisionOf(H);
    if(H?.doc?.()!==doc||H.drag?.()?.before||!globalThis.WaffleLazy?.need)return null;
    const options={project}, dependency=ruleDependency(doc,options), source=sourceMode(doc);
    if(!dependency&&!source&&!folderPourDependencies(H,doc,project))return null;
    const previous=sourcePreparation.get(doc);
    if(previous?.host===H&&previous.project===project&&previous.revision===revision)return previous.promise;
    const still=()=>H===live.host&&H.doc()===doc&&H.project()===project&&revisionOf(H)===revision&&!H.drag?.()?.before;
    const preparation={host:H,project,revision,promise:null};
    preparation.promise=Promise.resolve().then(async()=>{
      await queryReady(doc,options);
      if(!still())return;
      if(folderPourDependencies(H,doc,project)){waitForFolder(H,doc,project);return;}
      if(sourceMode(doc)!=="fill"){
        adopt(doc,H.defs?.()||defs,{...options,liveHost:H},false);
        if(H===live.host&&H.doc()===doc&&H.project()===project){revision=revisionOf(H);preparation.revision=revision;}
      }
      schedule(true);
    }).catch(error=>globalThis.WaffleDiagnostics?.failed?.(error)).finally(()=>{
      preparation.promise=null;
      if(still()){H.invalidate?.();H.redraw?.();}
      else if(sourcePreparation.get(doc)===preparation)sourcePreparation.delete(doc);
    });
    sourcePreparation.set(doc,preparation);
    return preparation.promise;
  }
  function verifying(doc,defs){
    const H=live.host;
    // In live mode, a board whose copper has not been checked yet defers its first signature scan to the
    // background refill instead of blocking pcb draw on the main thread; once the refill settles it wakes redraw.
    if(liveEnabled()&&H?.doc?.()===doc&&!H.drag?.()?.before&&!refillFault(doc)&&!sourceMode(doc)){
      const kept=inspectCopper(doc,defs,{},true);
      if(kept)return kept.state==="pending"||kept.reason==="source-adoption"||kept.state==="stale"&&displayState(doc,defs)==="source";
      const rev=revisionOf(H),c=live.cache,project=copperProject(doc,{});
      const fromLive=rev!=null&&c?.doc===doc&&c.rev===rev&&equalDefs(c.defs,defs)&&c.all;
      if(!fromLive&&WaffleCopper.evaluated(doc).size&&!ruleDependency(doc,{project})&&!folderPourDependencies(H,doc,project)){
        if(!refillPending(doc)&&pooled?.whole!==doc)schedule();
        if(refillPending(doc)||pooled?.whole===doc){live.verifyingWait=doc;return true;}
      }
    }
    const report=inspectCopper(doc,defs);
    return report.state==="pending"||report.reason==="source-adoption"||
      report.state==="stale"&&displayState(doc,defs)==="source";
  }
  function stateOf(doc,defs,options){
    const checked=inspectCopper(doc,defs,options);
    const pending=new Set(live.running?.doc===doc?live.running.ids:[]);
    const polygonsOut={};
    for(const i of doc.items||[]){
      if(i.kind!=="polygon")continue;
      polygonsOut[i.id]=i.cutout?"cutout":i.shelved?"shelved":pending.has(i.id)?"pending":ownerState(checked,i.id);
    }
    return {mode:liveMode(),state:checked.state==="current"?"source":checked.state,reason:checked.reason,pending:[...pending],
      stale:checked.stale.filter(id=>polygonsOut[id]==="stale"),polygons:polygonsOut,last:live.last,
      failed:refillFault(doc)?.message??null};
  }
  // ------------------------------------------------ copper for fabrication outputs
  // What Gerber, drill, IPC-2581, STEP and the drawings plot (fab-outputs.js analyse): never copper
  // that is out of date, and never no copper in its place. outputCopper(doc, defs, {project, solve})
  // -> {state, regions, filled, pending, imported}:
  //   "none"     no pours.
  //   "current"  the stored copper is the exact fill for the board as it stands.
  //   "filled"   pours out of date or never poured in the document (`filled`, ids in pour order;
  //              `unpoured` the never-poured ones) were filled on a copy, exactly as Repour All
  //              would: the document is unchanged.
  //   "pending"  (solve false) `pending` lists the pours that need the fill; regions is null.
  //   warning:   what must be said of the copper, filled or stored (regionsWarning).
  //   imported:  regions imported without an editable pour (noneditable artwork). They are always
  //              plotted as stored, never solved: {count, fresh} (fresh false: the board changed since).
  // Output preparation runs on a private drawing. A no-solve probe never
  // adopts links or fills source zones, including imported Eagle polygons.
  function outputCopper(doc,defs,options={}){
    const context=options.rules===undefined?{project:copperProject(doc,options)}:
      {project:copperProject(doc,options),rules:options.rules};
    // On a board with other layer names a verdict kept for this revision rests on what was asked before.
    WaffleLayers.signed.again();
    if(WaffleLayers.named(doc,defs,context.project)){stateMemo.delete(doc);if(live.cache?.doc===doc)live.cache=null;}
    const known=stateMemo.get(doc)?.report,report=inspectCopper(doc,defs,context);
    const importedOf=regions=>{const count=artworkOf(regions).length;return count?{count,fresh:report.imported?.fresh??false}:null;};
    const imported=importedOf(report.regions);
    const warning=regionsWarning(doc,defs,context),said=warning?{warning}:null;
    const ready=regions=>({state:regions.length?"current":"none",regions,filled:[],pending:[],imported,...said});
    if(!report.source&&!report.stale.length&&!report.unpoured.length&&!report.reason)return ready(report.regions);
    const active=polygons(doc);
    const evaluated=WaffleCopper.evaluated(doc);
    if(options.evaluatedOnly)for(const i of doc.items)if(i.sourcePour!=null)evaluated.add(i.sourcePour);
    const requested=ids=>options.evaluatedOnly?ids.filter(id=>evaluated.has(id)):ids;
    const pending=ids=>({state:"pending",regions:null,filled:[],pending:ids,imported});
    if(report.reason==="project-members"){
      if(options.solve===false)return pending(requested(active.map(p=>p.id)));
      throw Error("The copper rules need unavailable project members. No outputs were made.");
    }
    if(report.reason==="WaffleRules"||report.reason==="WaffleDesignQuery"||report.reason==="WaffleRigidFlex"){
      if(options.solve===false)return pending(requested(active.map(p=>p.id)));
      if(report.reason==="WaffleRigidFlex")throw Error(NO_REGIONS+" No outputs were made.");
      throw Error(report.state==="pending"?"The design rules' scopes are still loading. Try the outputs again in a moment.":
        "The design rules' scopes cannot be verified. No outputs were made.");
    }
    let ids=requested(report.source?active.map(p=>p.id):report.stale);
    const adoptSource=report.reason==="source-adoption";
    if(!ids.length&&!adoptSource)return ready(report.regions);
    if(options.solve===false)return pending(ids);
    const drawing={...(doc.pcbDrawing||{annotations:{}})},view={...doc,items:[...doc.items],pcbDrawing:drawing};
    const viewOptions=scopedBoardView(doc,defs,context);
    if(drawing.pours)drawing.pours=adoptSource?drawing.pours.map(r=>r.polygon==null?r:{...r}):[...drawing.pours];
    if(drawing.pourSignatures)drawing.pourSignatures={...drawing.pourSignatures};
    // (A report made now has verified the stamp; one that was remembered has not seen an edit nobody reported.)
    const publication=report===known?{}:{drawing,saved:doc.sourcePourSignature??drawing.sourceHatchSignature,verified:true};
    if(adoptSource&&adopt(view,defs,{...context,detached:true},false,publication)){
      ids=requested(publication.signatures?staleFromSignatures(view,publication.signatures):inspectCopper(view,defs,context).stale);
      if(!ids.length)return ready(WaffleCopper.regions(view));
    }
    // Eagle has outlines only. Solve once here, within the exact output loop.
    if(report.source==="fill")delete drawing.sourceFill;
    const filled=new Set();
    for(let guard=active.length+1;ids.length;guard--){
      if(guard<0)throw Error("The copper pours did not settle to one fill, so no outputs were made. Run Repour all and check the pours.");
      const {signatures,failed}=apply(view,defs,{...viewOptions,only:ids,detached:true,reuse:false,onProgress:options.onProgress});
      if(failed.length)throw Error("The copper pours could not be filled, so no outputs were made: "+failed[0].reason+".");
      for(const id of ids)filled.add(id);
      ids=requested(staleFromSignatures(view,signatures));
    }
    const regions=[...WaffleCopper.regions(view)];
    const order=active.map(p=>p.id).filter(id=>filled.has(id));
    const unpoured=new Set(report.unpoured);
    return {state:"filled",regions,filled:order,unpoured:order.filter(id=>unpoured.has(id)),pending:[],imported:importedOf(regions),...said};
  }
  function importedFresh(doc,defs,context,boardMatch){
    // The board's own stamp, until a repour writes that one again and keeps the artwork's apart (importedStamp).
    const kept=doc.pcbDrawing?.importedPourSignature,stamp=kept??doc.sourcePourSignature;
    return kept==null&&boardMatch()||!!WafflePCBPours.heldArtwork(stamp,doc,defs,context.project,context.rules);
  }
  // What a repour stores of the board its artwork came with: that board without its pours; "" when it has changed since.
  function importedStamp(doc,defs,options){
    const d=doc.pcbDrawing,context={project:copperProject(doc,options),rules:options.rules};
    if(d?.importedPourSignature!=null||!artworkOf(d?.pours).length)return d?.importedPourSignature;
    return importedFresh(doc,defs,context,()=>!!WafflePCBPours.matchesSignature(doc,defs,context.project,context.rules))?WafflePCBPours.artworkSignature(doc,defs,context.project,context.rules):"";
  }
  // Editor: resolves once the stored copper of `doc` is the exact fill (outputCopper "current" or "none"),
  // waiting for the live repour or a Repour All in flight, else starting Repour All itself (its progress
  // display on the board; one undo step). options: project, signal (an abort stops a Repour All this call
  // started, commits nothing and rejects with an AbortError), onProgress({done, total}), dueOnly (wait
  // for the live repour that is due or in flight and start no Repour All), landing(edit) (makes the edit of a
  // Repour All this call started). Resolves
  // outputCopper(..., {solve: false}). Away from the editor (no live host showing `doc`) it resolves at
  // once and outputCopper fills on a copy.
  // Whoever waits for copper (a save, outputs) waits on one promise: the next turn. wakeSettle ends it wherever a refill is asked for
  // or a Repour All ends, gives up or is dropped, and the waiters look again.
  const following=new Set();let turned=null;
  function nextTurn(){
    if(!turned){turned={};turned.promise=new Promise(resolve=>{turned.resolve=resolve;});}
    return turned.promise;
  }
  function wakeSettle(){const t=turned;turned=null;t?.resolve();}
  // Whether a refill of the board is on its way: its poured copper may be replaced without another edit. A drag puts it off.
  function owesCopper(doc){
    const H=live.host;
    return !!H&&H.project?.()?.documents?.includes(doc)===true&&
      (refillPending(doc)||pooled?.whole===doc||liveEnabled()&&H.doc?.()===doc&&!!H.drag?.()?.before&&!refilled(H,doc,revisionOf(H)))&&
      (doc.items||[]).some(i=>i.kind==="polygon");
  }
  async function copperSettled(doc){while(owesCopper(doc))await nextTurn();}
  function fillProgress(doc,p){for(const f of [...following])f(doc,p);}
  // fn({done, total}) for every pour filled on `doc` (null: on any board); returns the end of it.
  function onFill(doc,fn){
    const told=(d,p)=>{if(!doc||d===doc)try{fn(p);}catch{/* display only */}};
    following.add(told);return ()=>following.delete(told);
  }
  async function settle(doc,defs,options={}){
    const H=live.host,signal=options.signal,o={project:options.project,rules:options.rules};
    const abort=()=>Object.assign(Error("Cancelled."),{name:"AbortError"});
    const off=onFill(doc,p=>options.onProgress?.(p));
    let told=false;
    const waits=()=>{if(!told)options.onProgress?.({done:0,total:polygons(doc).length});told=true;};
    signal?.addEventListener?.("abort",wakeSettle,{once:true});
    let started=false;
    try{
      for(;;){
        if(signal?.aborted)throw abort();
        if(queryPending(doc,o)){
          await queryReady(doc,o);
          if(signal?.aborted)throw abort();
        }
        if(!options.dueOnly&&H?.doc?.()===doc&&scopedWorkerSnapshot(doc,H.project?.())&&!globalThis.WaffleDFA){
          await globalThis.WaffleLazy?.need?.("WaffleDFA");
          if(signal?.aborted)throw abort();
        }
        const project=H?.project?.(), owned=!!H?.folderProject?.()&&project?.documents?.includes(doc);
        const here=!!H&&H.doc?.()===doc,d=here||owned?H.defs?.()||defs:defs;
        const deps=!options.dueOnly&&owned&&folderPourDependencies(H,doc,project);
        if(deps){
          // Explicit outputs can read dependencies. Background edits and normal
          // saves never expand the folder's resident document set.
          if(deps.ids.length)await deps.folder.requireClosure({purpose:"copper scopes",only:deps.ids,signal,assets:false});
          if(deps.sheets)await deps.folder.requireClosure({purpose:"erc",signal,assets:false});
          if(H.project?.()!==project||folderPourDependencies(H,doc,project))
            throw Error("The copper rules need unavailable project members. No outputs were made.");
          continue;
        }
        if(here&&(pooled!=null||refillPending(doc))){waits();await nextTurn();continue;}
        if(!options.dueOnly&&here&&sourceMode(doc)&&sourceMode(doc)!=="fill")adopt(doc,d,o,false);
        const out=outputCopper(doc,d,{...o,solve:false});
        if(out.state!=="pending"||!here||started)return out;
        // Live pours repour what edits made stale; a pour they leave (a failed run, never poured) gets Repour All.
        if(liveEnabled()&&!refillFault(doc)&&eligibleStale(doc,out.pending).length===out.pending.length){
          schedule(true);if(refillPending(doc))continue;
        }
        if(options.dueOnly)return out;
        started=true;
        waits();
        const land=options.landing||(edit=>edit());
        await repour(doc,d,{...o,signal},fn=>land(()=>H.edit(fn,undefined,()=>repourHint(doc,o.only))),m=>H.info?.(m));
      }
    }finally{off();signal?.removeEventListener?.("abort",wakeSettle);}
  }
  // Save waits for an already-requested fill, or records stale copper when it is paused.
  function pendingSave(asked,only){
    const H=live.host,project=H?.project?.();
    if(!H)return null;
    const candidate=d=>d?.kind==="pcb"&&project?.documents?.includes(d)&&(!only||only.includes(d.id))&&(refillPending(d)||pooled?.whole===d);
    const doc=asked||[live.asked,...refillDocs(),H.doc?.()].find(candidate)||H.doc?.();
    const owned=()=>live.host===H&&H?.project?.()===project&&project?.documents?.includes(doc);
    const pending=()=>owned()&&liveEnabled()&&(refillPending(doc)||pooled?.whole===doc);
    if(doc?.kind!=="pcb"||only&&!only.includes(doc.id)||!pending()||
      !(doc.items||[]).some(i=>i.kind==="polygon"))return null;
    if(live.saving?.doc===doc)return live.saving.promise;
    const saving={doc,project};
    live.saving=saving;
    saving.promise=(async()=>{
      try{
        while(owned()){
          if(pending()){await nextTurn();continue;}
          if(liveEnabled())break;
          const rev=revisionOf(H),defs=H.defs();
          const still=()=>owned()&&!liveEnabled()&&revisionOf(H)===rev&&H.defs()===defs;
          const mark=await interruptedRefill(H,doc,defs,project,still);
          if(mark){mark();break;}
        }
      }finally{if(live.saving===saving){live.saving=null;schedule();}}
    })();
    return saving.promise;
  }
  // ------------------------------------------------------ tiled live pours
  // The fast half of live pours. Every pour is kept as tiles in a tile worker
  // (PourTiles); after an edit only the items that changed are prepared again
  // (keyed shapes, in the pour's fixed integer frame), sent as a diff, and the
  // worker re-solves the tiles they reach. The tiles it reports are shown at
  // once as a display patch over the stored copper: the stored regions are
  // clipped out of the changed tiles (device-pixel-snapped rectangles, so the
  // seam has no anti-aliasing gap) and the tiles' copper is painted there.
  // The exact repour (live pours above) still runs and commits; its copper is
  // the same within one integer unit, so the patch is dropped when it lands.
  // Gerber, DRC and connectivity always read the committed, exact copper.
  // While a part is dragged the same diff runs every frame (latest wins: one
  // request in flight), so the copper follows the part.
  const TILE_TARGET=1024,TILE_MIN=2,DIFF_SLICE=6;
  // A dense pour takes smaller tiles: about TILE_SHAPES input shapes to a tile, at most TILE_MOST tiles.
  const TILE_SHAPES=24,TILE_MOST=8192;
  // The tile worker's message handler (also run in-process when workers are unavailable).
  function tileMessage(T,m,progress){
    if(m.op==="init")T.init(m.list,m.order);
    else if(m.op==="update")T.update(m.diffs,m.order);
    else if(m.op==="drop")T.drop(m.ids);
    else if(m.op==="clear")T.clear();
    const sent=new Map();
    function patch(s,changed,tr){
      const want=new Set();
      for(const t of changed){
        const c=t%s.cols,r=(t-c)/s.cols;
        for(let y=Math.max(0,r-1);y<=Math.min(s.rows-1,r+1);y++)
          for(let x=Math.max(0,c-1);x<=Math.min(s.cols-1,c+1);x++)want.add(y*s.cols+x);
      }
      const tiles=[];
      for(const t of want){
        const rings=T.tileRings(s,t).map(r=>{const f=new Float64Array(r.length);for(let i=0;i<r.length;i+=2){f[i]=r[i]/s.S+s.ox;f[i+1]=r[i+1]/s.S+s.oy;}tr.push(f.buffer);return f;});
        tiles.push({t,rings});
      }
      return {changed,tiles,grid:{gx0:s.gx0,gy0:s.gy0,TS:s.TS,cols:s.cols,rows:s.rows,S:s.S,ox:s.ox,oy:s.oy,layer:s.layer,net:s.net}};
    }
    // A distant edit can change whether an untouched visible island survives.
    // A patch needs settled copper in its own display halo and in every pour
    // overlapping that patch on the same layer.
    function settledWindow(s,w){
      for(let y=Math.max(0,w[2]-1);y<=Math.min(s.rows-1,w[3]+1);y++)
        for(let x=Math.max(0,w[0]-1);x<=Math.min(s.cols-1,w[1]+1);x++)if(!T.settledTile(s,y*s.cols+x))return false;
      return true;
    }
    const visible=(windows,stats)=>{
      const out={},tr=[],groups=[],held=new Set(),pending=[...windows.keys()].map(T.session).filter(s=>s.dirty.size);
      for(const [id,w] of windows){
        const s=T.session(id);if(!s.changed.size||held.has(s.layer))continue;
        const changed=[];
        const peers=pending.filter(p=>p.layer===s.layer&&p!==s);
        for(const t of s.changed){
          if(!T.inWindow(s,t,w))continue;
          const c=t%s.cols,r=(t-c)/s.cols;
          if(s.dirty.size&&!settledWindow(s,[c,c,r,r])){held.add(s.layer);break;}
          if(peers.length){
            const b=T.tileBox(s,t),mm=[b[0]/s.S+s.ox,b[1]/s.S+s.oy,b[2]/s.S+s.ox,b[3]/s.S+s.oy];
            if(peers.some(p=>{const q=T.viewRange(p,mm,1);return q&&!settledWindow(p,q);})){held.add(s.layer);break;}
          }
          changed.push(t);
        }
        if(changed.length)groups.push({s,changed});
      }
      for(const {s,changed} of groups)if(!held.has(s.layer)){
        changed.sort((a,b)=>a-b);sent.set(s.id,new Set(changed));out[s.id]=patch(s,changed,tr);
      }
      if(sent.size)progress({msg:{id:m.id,partial:true,stats,out},transfer:tr});
    };
    const stats=m.run?T.run(m.view,progress&&!m.quiet?visible:null):null,ch=T.takeChanged(),out={},tr=[];
    if(!m.quiet)for(const id of Object.keys(ch)){
      const s=T.session(id),early=sent.get(id),changed=early?ch[id].filter(t=>!early.has(t)):ch[id];
      if(s&&changed.length)out[id]=patch(s,changed,tr);
    }
    return {msg:{id:m.id,stats,out},transfer:tr};
  }
  const tiles={hold:false,settle:null,engine:null,worker:null,project:null,state:null,busy:false,again:false,full:false,only:null,
    patches:new Map(),version:0,list:null,listKey:null,clipped:new WeakMap(),last:null,dragLoop:0,pref:null,syncRev:null};
  function tileEngineLocal(){if(!tiles.engine)tiles.engine=PourTiles(CORE,offsetRing);return tiles.engine;}
  function tileWorkerSource(){
    tiles.bare=!globalThis.WaffleEngine?.available;
    return '"use strict";const TAU=Math.PI*2;const {step:roundStep,envelope:roundEnvelope}='+WaffleGeometryCurves.roundProjectionSource()+';'+(globalThis.WaffleEngine?.workerSource?.()||"")+WafflePolygonOverlay.source()+'const PourCore='+PourCore.toString()+';const offsetRing='+offsetRing.toString()+
        ';const PourTiles='+PourTiles.toString()+';const tileMessage='+tileMessage.toString()+';const T=PourTiles(PourCore(),offsetRing);\n'+
        'const reply=r=>postMessage(r.msg,r.transfer);onmessage=e=>{try{reply(tileMessage(T,e.data,reply));}catch(err){postMessage({id:e.data.id,error:String(err&&err.stack||err)});}};';
  }
  // (Here, not where the first request is made: they are kept, and would hold its board.)
  const retryRefill=()=>{live.cache=null;schedule(true);};
  const TILE_SERVICE={source:tileWorkerSource,of:()=>(tiles.state||tiles.building)?.project||tiles.project,doc:()=>tiles.state?.doc,needed:()=>!!(tiles.state||tiles.building),lost(){tiles.state=null;tiles.project=null;},
    retried(){const H=live.host;if(canMirrorBoard(H?.doc?.(),H?.project?.()))warmMirrorTiles(H);else tileSchedule();}};
  const liveClient=()=>globalThis.WaffleLivePourClient||globalThis.WaffleLazy.need("WaffleLivePourClient");
  // Send one message to the tile engine: its worker, or this thread in a host that has none (Node). Resolves with
  // {stats, out}. A worker that is lost takes the sessions along: they are built again with the next edit.
  async function tileCall(m,transfer=[],progress=null){
    if(tiles.useWorker===false||!workersRun())
      return tileMessage(tileEngineLocal(),m).msg;
    // (A warm worker is asked at once: it has the edit before the paint.)
    if(!tiles.worker){
      const C=await liveClient();
      if(!workersRun()||typeof workerPool()?.blobWorker!=="function")
        return tileMessage(tileEngineLocal(),m).msg;
      tiles.worker||=C.tiles(TILE_SERVICE);
    }
    tiles.project=(tiles.state||tiles.building)?.project||live.host?.project?.()||tiles.project;
    try{return await tiles.worker.run(m,transfer,progress);}
    catch(e){
      if(e?.unavailable&&!workersRun())return tileMessage(tileEngineLocal(),m).msg;
      throw e;
    }
  }
  // A keyed job packed into one Int32Array (transferable).
  function packJob(job){
    const keys=[],kidx=new Map(),meta=[],am=[];let size=0;
    const ki=k=>{let v=kidx.get(k);if(v===undefined){v=keys.length;kidx.set(k,v);keys.push(k);}return v;};
    const shapes=job.task?.shapes||[],anchors=job.task?.anchors||[];
    for(const s of shapes)size+=s.ring.length;for(const a of anchors)size+=a.length;
    const data=new Int32Array(size);let o=0;
    for(const s of shapes){meta.push(ki(s.key),s.cls,s.sign,o,s.ring.length);data.set(s.ring,o);o+=s.ring.length;}
    anchors.forEach((a,i)=>{am.push(ki(job.anchorKeys[i]),o,a.length);data.set(a,o);o+=a.length;});
    return {keys,shapes:Int32Array.from(meta),anchors:Int32Array.from(am),data};
  }
  // The tile grid of a keyed job: square tiles of at least TILE_MIN mm and twice the largest
  // clearance to an earlier pour, about TILE_TARGET of them over the work box, or more and smaller
  // ones where the pour holds more than TILE_SHAPES shapes to a tile (a tile's solve grows with the
  // shapes in it; an edit dirties the tiles its object reaches, however small they are).
  // A later pour's tiles are at least as large as its earlier pours' (each of its tiles clears
  // the earlier copper around it, so fewer, larger tiles re-solve less of it).
  function tileSpec(job,minMm=0){
    const S=job.S,w=job.work,gx0=Math.floor((w[0]-job.ox)*S)-1,gy0=Math.floor((w[1]-job.oy)*S)-1,gx1=Math.ceil((w[2]-job.ox)*S)+1,gy1=Math.ceil((w[3]-job.oy)*S)+1;
    const maxC=Math.max(0,...job.earlier.map(e=>e.c)),area=(w[2]-w[0])*(w[3]-w[1]);
    const shapes=job.task?.shapes?.length||0;
    const even=Math.sqrt(area/TILE_TARGET),dense=shapes?Math.sqrt(area*TILE_SHAPES/shapes):even;
    const mm=Math.max(TILE_MIN,minMm,2*(maxC+job.tol)+.1,Math.sqrt(area/TILE_MOST),Math.min(even,dense)),TS=Math.max(16,Math.ceil(mm*S));
    const P=job.P,net=P.net;
    return {id:P.id,layer:P.layer,net,S,ox:job.ox,oy:job.oy,tol:job.tol,K:6+job.earlier.filter(e=>!e.sameNet).length,hasBoard:job.task.hasBoard,
      removeDead:job.task.removeDead,minArea:job.task.minArea,minSize:job.task.minSize,earlier:job.earlier,
      gx0,gy0,TS,cols:Math.max(1,Math.ceil((gx1-gx0)/TS)),rows:Math.max(1,Math.ceil((gy1-gy0)/TS)),pack:packJob(job)};
  }
  // What an item contributes to a pour, compared field by field (references first).
  const PRINT_FIELDS=[...new Set(["kind","x","y","angle","mirror","points","poly","w","h","width","diameter","drill","slotLength","slotAngle","holeOnly","roundrectRadiusRatio","shape","layer","fromLayer","toLayer","plated","net","pinNets","closed","fill","size","text","keepout","keepoutRestrictions","cutout","stackMode","padStack","backdrill","tent","ipc4761","def","footprintName","sourcePour","r","style","pourIndex"])];
  const fpPrints=new WeakMap();
  function fpPrint(defs,i){
    if(i.kind!=="part")return null;
    const def=defs?.get?.(i.def),fp=partFp(defs,i);if(!fp)return null;
    const old=fpPrints.get(fp);
    if(old&&old.pads===fp.pads&&old.shapes===fp.shapes&&old.name===fp.name&&old.defName===def.name&&old.value===def.value&&old.footprintName===def.footprintName)return old.hash;
    const h=fastHasher();h.value(fp.pads||[]);h.value(fp.shapes||[]);h.value([fp.name,def.name,def.value,def.footprintName]);
    const hash=h.hex();fpPrints.set(fp,{pads:fp.pads,shapes:fp.shapes,name:fp.name,defName:def.name,value:def.value,footprintName:def.footprintName,hash});return hash;
  }
  // The fields prepare() reads, per kind (any other kind compares them all).
  const KIND_FIELDS={
    track:["kind","points","width","layer","net","fill","closed","keepout","keepoutRestrictions","sourcePour"],
    via:["kind","x","y","diameter","drill","layer","fromLayer","toLayer","net","plated","stackMode","padStack","backdrill","tent","ipc4761"],
    pad:["kind","x","y","w","h","diameter","angle","shape","poly","drill","slotLength","slotAngle","holeOnly","roundrectRadiusRatio","layer","fromLayer","toLayer","net","plated","stackMode","padStack","backdrill"],
    part:["kind","x","y","angle","mirror","def","footprintName","componentKind","pinNets","layer","ref","value"],
    label:["kind","x","y","angle","size","text","layer","font","fontWidth","width","strokeFont","family","bold","italic","justify","align","upright","mirrored","lineSpacing","inverted","frame","margin","barcode","sourceTextBox","keepout"],
    polygon:["kind","points","outline","layer","cutout"]};
  KIND_FIELDS.graphic=KIND_FIELDS.track;
  // Arrays and objects (points, pinNets, pad stacks) enter a print, and a kept row (rowWord), as a hash of
  // their content, never by reference: a move writes new points into the same object.
  const CONTENT=new Int32Array(2);
  function foldNumber(v){F64[0]=v;foldWord(CONTENT,U32[0]);foldWord(CONTENT,U32[1]);}
  // A point list ([[x, y], ...], the common case) point by point; false when v is not one.
  function foldPoints(v){
    let a=CONTENT[0],b=CONTENT[1],u=0x70707070;
    a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
    u=v.length;
    a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
    for(let i=0,n=v.length;i<n;i++){
      const q=v[i];
      if(!Array.isArray(q)||q.length!==2||typeof q[0]!=="number"||typeof q[1]!=="number"){CONTENT[0]=a;CONTENT[1]=b;return false;}
      F64[0]=q[0];
      u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      F64[0]=q[1];
      u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
    }
    CONTENT[0]=a;CONTENT[1]=b;
    return true;
  }
  function contentWordFlat(flat,n){
    let a=HASH_SEED0,b=HASH_SEED1,u;
    if(n===0){
      u=0x5b5b5b5b;a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      a=Math.imul(a^0,0x9e3779b1);a^=a>>>15;b=Math.imul(b+0|0,0x85ebca6b);b=b<<13|b>>>19;
    }else{
      u=0x70707070;a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      u=n;a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      for(let k=0,end=2*n;k<end;k++){
        F64[0]=flat[k];
        u=U32[0];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
        u=U32[1];a=Math.imul(a^u,0x9e3779b1);a^=a>>>15;b=Math.imul(b+u|0,0x85ebca6b);b=b<<13|b>>>19;
      }
    }
    const bu=b>>>0;
    return ((a^bu>>>21)>>>0)*2097152+(bu&2097151);
  }
  function foldContent(v){
    if(typeof v==="number")foldNumber(v);
    else if(typeof v==="string"){foldWord(CONTENT,0x73737373);foldWord(CONTENT,v.length);for(let i=0;i<v.length;i++)foldWord(CONTENT,v.charCodeAt(i));}
    else if(Array.isArray(v)){
      if(Array.isArray(v[0])&&foldPoints(v))return;
      foldWord(CONTENT,0x5b5b5b5b);foldWord(CONTENT,v.length);for(let i=0;i<v.length;i++)foldContent(v[i]);
    }
    else if(v!==null&&typeof v==="object"){foldWord(CONTENT,0x7b7b7b7b);for(const k in v){foldContent(k);foldContent(v[k]);}foldWord(CONTENT,0x7d7d7d7d);}
    else foldWord(CONTENT,v===true?1:v===false?2:v===null?3:4);
  }
  // A whole number of 53 bits: the second word's upper bits, which do not fit beside the first, are folded into it.
  function contentWord(v){
    CONTENT[0]=2166136261;CONTENT[1]=5381;foldContent(v);
    const b=CONTENT[1]>>>0;
    return ((CONTENT[0]^b>>>21)>>>0)*2097152+(b&2097151);
  }
  function printOf(i,defs){
    const f=KIND_FIELDS[i.kind]||PRINT_FIELDS,v=new Array(f.length),t=new Uint8Array(f.length);
    const refs=new Array(f.length);
    for(let k=0;k<f.length;k++){const x=i[f[k]];refs[k]=x;if(x!==null&&typeof x==="object"){t[k]=1;v[k]=contentWord(x);}else v[k]=x;}
    return {o:i,refs,f,v,t,fp:fpPrint(defs,i)};
  }
  // The quick pass: the same object with the same field references (no content compared).
  function sameRefs(p,i){
    if(p.o!==i)return false;const f=p.f,r=p.refs;
    if(f!==(KIND_FIELDS[i.kind]||PRINT_FIELDS))return false;
    for(let k=0;k<f.length;k++)if(r[k]!==i[f[k]])return false;
    return true;
  }
  function unchanged(p,i,defs){
    const f=p.f,v=p.v,t=p.t;
    if(f!==(KIND_FIELDS[i.kind]||PRINT_FIELDS))return false;
    for(let k=0;k<f.length;k++){
      const x=i[f[k]];
      if(t[k]){if(x===null||typeof x!=="object"||contentWord(x)!==v[k])return false;}
      else if(x!==v[k]&&!(x!==x&&v[k]!==v[k]))return false;
    }
    return p.fp===fpPrint(defs,i);
  }
  // Pour items (non-cutout polygons) are not keyed: their settings are part of the global key.
  const keyedItem=i=>i.kind!=="netlabel"&&!(i.kind==="polygon"&&!i.cutout);
  // Everything a tile session depends on besides the keyed items.
  function globalKey(doc,defs,options){
    const h=fastHasher(),rules=pourRules(doc,options),connectRules=hasConnectRules(rules);
    let smart=false;
    for(const p of polygons(doc)){const {outline,...s}=settings(p);h.value(p.id);h.value(s);h.value(outline);smart||=variableConnections(s,connectRules);}
    h.value(doc.outline||null);
    {const ch=boardCutouts(doc).list;if(ch.length)h.value(ch);}
    h.value(rules);
    if(smart||splitBoard(doc))h.value(termOf(doc.stackup||null));
    return h.hex();
  }
  // Build every session from scratch (keyed full prepare in idle slices, then one init).
  function* tileBuildSteps(doc,defs,options){
    // Prints first: an item edited while the sessions build differs from its print, so the next
    // diff sends it again.
    const prints=new Map();let scanned=0;
    for(const i of doc.items||[]){
      if(keyedItem(i))prints.set(i.id,printOf(i,defs));
      if(options.slices&&++scanned%DIFF_CHUNK===0)yield;
    }
    options=heldRules(doc,options);
    const rules=pourRules(doc,options);
    options={...options,ruleReach:ruleReach(doc,rules,options)};
    const list=polygons(doc),specs=[],specById=new Map(),ord=[],earlier=[],connectRules=hasConnectRules(rules),autoRules=hasConnectRules(rules,"auto"),byLayer=itemsByLayer(doc,defs);
    const variable=list.some(p=>variableConnections(settings(p),connectRules));
    const auto=list.some(p=>autoConnections(settings(p),autoRules));
    const connect=list.length?connectContext(doc,defs,options):null;
    // Remove Necks and Outlines Only are not local (a tile cannot tell a neck): pours on a layer with
    // such a pour are left to the exact repour, and so are the pours after them there. A neck width
    // no wider than the pour's spokes (KiCad's zone minimum width, imported as one) cuts only
    // slivers narrower than a spoke: the tiles show them until the exact repour lands, as they show
    // the spokes before the island tests.
    const whole=new Set(list.filter(p=>{const s=settings(p);return s.fillMode==="outline"||removesNecks(s)&&s.neckWidth>s.reliefConductorWidth+1e-9;}).map(p=>p.layer));
    for(const p of list){
      if(whole.has(p.layer))continue;
      const job=yield* prepareSteps(doc,defs,p,{...options,connect,keyed:true,arcs:false,poured:[],earlier:earlier.slice(),slices:options.slices,byLayer});
      earlier.push({...p,polygon:p.id});
      if(!job.task)continue;
      let maxRatio=0;
      for(const e of job.earlier){const s=specById.get(e.id);if(s&&s.TS/s.S>maxRatio)maxRatio=s.TS/s.S;}
      const spec=tileSpec(job,maxRatio);
      specs.push(spec);specById.set(p.id,spec);ord.push(p.id);
      if(options.slices)yield;
    }
    return {specs,ord,prints,variable,auto,connect,byPolygon:new Map(list.map(p=>[p.id,p]))};
  }
  function anchorIds(cx){
    const m=cx?.compiled?.members?.(scopeTypes);
    if(!m||(!m.distances.length&&!m.objectAnchors.length))return null;
    const ids=new Set(m.objectAnchors);
    for(const d of m.distances)ids.add(d.anchor);
    return ids;
  }
  // The items that changed since the sessions were last told, and the diff for each session.
  function tileDiff(doc,defs,st,options,only,itemsById){const g=tileDiffSteps(doc,defs,st,options,only,false,itemsById);let r=g.next();while(!r.done)r=g.next();return r.value;}
  // tileDiff in steps: yields every DIFF_CHUNK items of the scan (live pours run it in short tasks).
  const DIFF_CHUNK=3000;
  // The old and new role of a component can affect pads anywhere on one of its nets.
  const partRoleFields=["def","ref","value","pinNets"].map(k=>KIND_FIELDS.part.indexOf(k));
  function partRoleChanged(a,b){
    if(a?.f!==KIND_FIELDS.part&&b?.f!==KIND_FIELDS.part)return false;
    return a?.f!==b?.f||a.fp!==b.fp||partRoleFields.some(k=>a.v[k]!==b.v[k]);
  }
  // quick: skip objects whose field references are all unchanged (an edit replaces values; an
  // in-place change inside an array is left to the next full pass).
  function* tileDiffSteps(doc,defs,st,options,only,quick,itemsById){
    const changed=[],removed=[];
    let relink=false;
    const update=(id,cur,old)=>{
      const next=cur&&printOf(cur,defs);
      if((st.mirror?st.auto:st.variable)&&partRoleChanged(old,next))relink=true;
      if(cur){changed.push(cur);st.prints.set(id,next);}
      else{removed.push(id);st.prints.delete(id);}
    };
    if(only){
      // A drag frame: the items by id from a map kept while the item list is the same.
      const items=doc.items||[],force=options.tileEdit?.force;
      if(!itemsById){
        if(!st.byId||st.byId.items!==items||st.byId.n!==items.length){const m=new Map();for(const x of items)m.set(x.id,x);st.byId={items,n:items.length,m};}
        itemsById=st.byId.m;
      }
      for(const id of only){const cur=itemsById.get(id);
        const p=st.prints.get(id);
        if(!cur||cur.id!==id||!keyedItem(cur)){if(p)update(id,null,p);continue;}
        if(!p||force?.has(id)||!unchanged(p,cur,defs))update(id,cur,p);
      }
    }else{
      const seen=new Set();let tick=0;
      for(const i of doc.items||[]){
        if(++tick%DIFF_CHUNK===0)yield;
        if(!keyedItem(i))continue;seen.add(i.id);
        const p=st.prints.get(i.id);
        if(quick&&p&&sameRefs(p,i)&&(i.kind!=="part"||p.fp===fpPrint(defs,i)))continue;
        if(!p||!unchanged(p,i,defs))update(i.id,i,p);
      }
      if(seen.size!==st.prints.size)for(const [id,p] of st.prints)if(!seen.has(id))update(id,null,p);
    }
    if(relink)return null;
    if(!changed.length&&!removed.length)return {diffs:[],changed,removed};
    const remove=[...changed.map(i=>i.id),...removed],diffs=[];
    const byId=options.tileEdit?.byPolygon||new Map((doc.items||[]).filter(i=>i.kind==="polygon").map(i=>[i.id,i]));
    // The connect context of this revision (a drag sends many diffs within one revision).
    const rev=revisionOf(live.host);
    const baseConnect=options.tileEdit?.baseConnect;
    options=heldRules(doc,options);
    if(changed.length&&!baseConnect&&!(st.connect&&st.connect.doc===doc&&st.connect.rev===rev&&rev!=null&&st.connect.defs===defs&&!(st.connect.anchors&&changed.some(i=>st.connect.anchors.has(i.id))))){
      const cx=connectContext(doc,defs,options);
      st.connect={doc,rev,defs,cx,anchors:anchorIds(cx)};
    }
    const connect=changed.length?(baseConnect||st.connect.cx):null;
    // Once for all the pours: it looks through the whole board.
    if(changed.length)options={...options,ruleReach:ruleReach(doc,pourRules(doc,options),options)};
    for(const spec of st.specs){
      const p=byId.get(spec.id);if(!p)return null;
      const job=changed.length?prepare(doc,defs,p,{...options,connect,keyed:true,arcs:false,poured:[],items:changed,noGlobals:true,frame:{S:spec.S,ox:spec.ox,oy:spec.oy,extent:LIMIT/spec.S}}):{task:null};
      if(job.frameOverflow)return null;
      diffs.push({id:spec.id,remove,pack:packJob(job)});
    }
    return {diffs,changed,removed};
  }
  // ---- display patches
  // patch: {id, grid, tiles: Map(t -> Float64Array rings), shown: Set(t), path, region, alpha}
  function patchRegion(pt){
    const g=pt.grid,cell=t=>{const c=t%g.cols,r=(t-c)/g.cols;return [(g.gx0+c*g.TS)/g.S+g.ox,(g.gy0+r*g.TS)/g.S+g.oy,(g.gx0+(c+1)*g.TS)/g.S+g.ox,(g.gy0+(r+1)*g.TS)/g.S+g.oy];};
    const b=[Infinity,Infinity,-Infinity,-Infinity];
    // Clip rectangles: runs of shown tiles along each row (fewer, larger rectangles).
    const rows=new Map();for(const t of pt.shown){const c=t%g.cols,r=(t-c)/g.cols;(rows.get(r)||rows.set(r,[]).get(r)).push(c);}
    const rects=[];
    for(const [r,cs] of rows){cs.sort((a,b)=>a-b);for(let i=0;i<cs.length;){let j=i;while(j+1<cs.length&&cs[j+1]===cs[j]+1)j++;const a=cell(r*g.cols+cs[i]),z=cell(r*g.cols+cs[j]);rects.push([a[0],a[1],z[2],z[3]]);i=j+1;}}
    for(const q of rects){b[0]=Math.min(b[0],q[0]);b[1]=Math.min(b[1],q[1]);b[2]=Math.max(b[2],q[2]);b[3]=Math.max(b[3],q[3]);}
    pt.rects=rects;
    let path=null;
    if(typeof Path2D==="function"){
      path=new Path2D();
      const near=new Set();
      for(const t of pt.shown){const c=t%g.cols,r=(t-c)/g.cols;for(let dr=-1;dr<=1;dr++)for(let dc=-1;dc<=1;dc++){const cc=c+dc,rr=r+dr;if(cc>=0&&rr>=0&&cc<g.cols&&rr<g.rows)near.add(rr*g.cols+cc);}}
      for(const t of near)for(const f of pt.tiles.get(t)||[]){path.moveTo(f[0],f[1]);for(let i=2;i<f.length;i+=2)path.lineTo(f[i],f[i+1]);}
    }
    pt.path=path;
    pt.region={layer:g.layer,net:g.net,polygon:pt.id,bounds:[b[0]-1,b[1]-1,b[2]+1,b[3]+1],count:0,data:"",patch:pt};
  }
  function applyTileOut(out,doc,reveal,staged){
    // Patches already on screen that show copper newer than the stored copper (an earlier edit's, not
    // yet committed): holding them back would show older copper.
    let shown=false;for(const pt of tiles.patches.values())if(pt.doc===doc&&pt.shown.size&&!pt.exact)shown=true;
    const before=[],after=[];
    for(const [id,o] of Object.entries(out||{})){
      let pt=tiles.patches.get(id);
      if(pt)before.push({rects:pt.rects,grid:pt.grid});
      if(!pt||pt.grid.TS!==o.grid.TS||pt.grid.S!==o.grid.S||pt.grid.cols!==o.grid.cols){pt={id,grid:o.grid,tiles:new Map(),shown:new Set(),alpha:1};tiles.patches.set(id,pt);}
      pt.doc=doc;pt.grid=o.grid;pt.exact=false;
      for(const x of o.tiles)pt.tiles.set(x.t,x.rings);
      for(const t of o.changed)pt.shown.add(t);
      patchRegion(pt);after.push(pt);
    }
    bumpTiles([...before,...after]);tiles.settle=null;
    if(reveal&&Object.keys(out||{}).length)fadePatches(out,doc,shown&&!tiles.hold,staged);
  }
  function retainTileOut(st,out){
    const pending=st.unshown??=new Map();
    for(const [id,row] of Object.entries(out||{})){
      let group=pending.get(id);
      if(!group){group={grid:row.grid,changed:new Set(),tiles:new Map()};pending.set(id,group);}
      for(const t of row.changed)group.changed.add(t);
      for(const tile of row.tiles)group.tiles.set(tile.t,tile);
    }
  }
  function showTileOut(st,doc,reveal,staged){
    if(!st.unshown?.size)return;
    const out=Object.fromEntries([...st.unshown].map(([id,r])=>[id,{grid:r.grid,changed:[...r.changed],tiles:[...r.tiles.values()]}]));
    st.unshown.clear();applyTileOut(out,doc,reveal,staged);
  }
  // A short cross-fade from the old copper to the patch (motion.js; instant when motion is off). Every
  // fade frame repaints the whole board (the tile version is in its key), and a patch costs its clip of
  // the stored copper even at alpha 0. So when that is slow the patches are held back for one frame
  // instead: the next frame draws the stored copper alone (as cheap as a frame without patches), and
  // the one after shows the final copper (an undo: 41-50 ms of work in that frame in WebKit at fit,
  // against 51-68 with the patch drawn and 41-56 with the old fade; the fade then repainted the board
  // 8-10 times). Slow: motion reduced, the last whole board layer took over FADE_MAX_MS to draw (8 ms:
  // half a 60 Hz frame; the 25.6k-object test board takes 20-28 ms at fit in WebKit, 5-7 in Chrome), or
  // the stored copper is over DRAG_DRAW_MAX vertices (the drag-drawing limit). When patches were
  // already shown (`shown`), they snap in: hiding them for a frame would flash older copper.
  const FADE_MAX_MS=8;
  function fadePatches(out,doc,shown,staged){
    const M=globalThis.WaffleMotion;if(!M?.animate||M.level?.()==="off")return;
    tiles.fade?.cancel?.(true);
    if(M.level?.()!=="full"||(globalThis.WaffleCanvasFast?.lastBoardMs?.()||0)>FADE_MAX_MS||large(doc)){
      // A journal edit already owns a geometry redraw. Let that frame show its
      // tile if the worker won the race, or show it on the next redraw.
      if(!shown&&!staged)holdPatches();
      return;
    }
    const ps=[];for(const id in out){const pt=tiles.patches.get(id);if(pt){pt.alpha=0;ps.push(pt);}}
    tiles.fade=M.animate({duration:"fast",ease:"decelerate",fromInput:true,step:a=>{for(const pt of ps)pt.alpha=a;bumpTiles(ps);live.host?.redraw?.();},
      done:()=>{const faded=[...tiles.patches.values()].filter(pt=>pt.alpha!==1);for(const pt of faded)pt.alpha=1;if(faded.length)bumpTiles(faded);}});
  }
  // Patches are held back until the next animation frame. Frame callbacks run in the order asked: a
  // board frame already requested (the edit's or the undo's own) draws first without them and this one
  // asks for the next; when none was requested, the caller's redraw comes after this, so that frame
  // draws the patches and no frame is spent. A page that draws no frames releases them after 150 ms.
  function holdPatches(){
    if(tiles.hold)return;
    tiles.hold=true;bumpTiles(tiles.patches.values());
    const go=()=>{if(!tiles.hold)return;tiles.hold=false;bumpTiles(tiles.patches.values());live.host?.redraw?.();};
    const raf=globalThis.requestAnimationFrame;
    if(typeof raf==="function")raf(go);
    setTimeout(go,150);
  }
  function clearPatches(ids){
    const gone=[];
    for(const id of ids||[...tiles.patches.keys()]){const pt=tiles.patches.get(id);if(pt&&tiles.patches.delete(id))gone.push(pt);}
    if(gone.length)bumpTiles(gone);
    return gone.length>0;
  }
  // What the tile patches change on screen, for the canvas's retained board (WafflePourPaint.view and
  // viewDamage): every display version records the clip rectangles of the patches it shows, hides,
  // fades or replaces (null: unknown). A patch draws only inside its rectangles (paintPatch), and so
  // does the clipping out of the stored copper under it.
  const TILE_MARKS=64;
  tiles.marks=[];
  function bumpTiles(patches){
    let boxes=null;
    if(patches){boxes=[];boxes.layers=new Set();for(const pt of patches){if(!pt?.rects)continue;boxes.push(...pt.rects);if(pt.grid)boxes.layers.add(pt.grid.layer);}}
    tiles.version++;tiles.list=null;
    tiles.marks.push({v:tiles.version,boxes});
    if(tiles.marks.length>TILE_MARKS)tiles.marks.shift();
  }
  // The canvas's token for what the patches show: the display version, and whether the preview shows
  // at all (a mirror preview hides itself once the board's revision moves past it, with no new version).
  const tileView=()=>{const doc=live.host?.doc?.();return 2*tiles.version+(!tiles.hold&&!!doc&&currentTilePreview(doc)?1:0);};
  function tileViewDamage(a,b){
    if(a===b)return [];
    if(!Number.isInteger(a)||!Number.isInteger(b))return null;
    const out=tileDamage(a>>1,b>>1);
    if(out&&(a&1)!==(b&1))for(const pt of tiles.patches.values())if(pt.rects){out.push(...pt.rects);if(pt.grid)out.layers.add(pt.grid.layer);}
    return out;
  }
  function tileDamage(from,to){
    // Damage always carries its layers: tileViewDamage adds the patches' layers to it when only the
    // preview's visibility changed (same version, so no boxes from the marks).
    if(from===to){const none=[];/** @type {any} */(none).layers=new Set();return none;}
    if(!(to>from)||!tiles.marks.length||tiles.marks[0].v>from+1)return null;
    /** @type {any[] & {layers?: Set<string>}} */
    const out=[];out.layers=new Set();
    for(const m of tiles.marks){
      if(m.v<=from||m.v>to)continue;
      if(!m.boxes)return null;
      out.push(...m.boxes);for(const l of m.boxes.layers)out.layers.add(l);
    }
    return out;
  }
  // The pours the canvas paints: the stored regions plus a patch region per pour with tiles
  // shown. Stored regions of a patched pour are clipped out of its patch (pcb-pours.js paint).
  // What the canvas paints: displayTiles, through the Repour All progress display (pour-anim.js) when loaded.
  function displayPours(doc,defs,options){
    const own=ownDisplayOptions(options),l=own?displayTiles(doc):WaffleCopper.regions(doc),A=globalThis.WafflePourAnim;
    const shown=A?.display?A.display(doc,l):l;
    if(!defs||!shown.length||A?.active?.(doc))return shown;
    if(sameLiveDisplay(doc,options)&&!(live.failed&&live.failed.doc===doc)&&!doc?.pcbDrawing?.sourceFill)return shown;
    const report=inspectCopper(doc,defs,options||{});
    if(report.state==="current"||report.reason==="source-adoption")return shown;
    const currentList=WaffleCopper.currentRegions(report);
    if(shown===report.regions)return currentList;
    const current=new Set(currentList);
    if(current.size===shown.length&&shown.every(r=>current.has(r)))return shown;
    return shown.filter(r=>r.patch||current.has(r));
  }
  function displayTiles(doc){
    const pours=WaffleCopper.regions(doc);
    if(!tiles.patches.size||tiles.hold||!currentTilePreview(doc))return pours;
    if(tiles.list&&tiles.listKey===pours&&tiles.listVersion===tiles.version)return tiles.list;
    // A pour still showing another tool's fill (regions tagged source, e.g. "altium") keeps it
    // untouched until its exact repour replaces the whole pour: no tile copper next to it.
    const foreign=new Set();for(const r of pours)if(r.source!=null&&r.polygon!=null)foreign.add(r.polygon);
    const extra=[];
    for(const pt of tiles.patches.values())if(pt.doc===doc&&pt.region&&pt.shown.size&&!foreign.has(pt.id))extra.push(pt.region);
    if(!extra.length)return pours;
    const by=new Map(extra.map(r=>[r.polygon,r.patch]));
    for(const r of pours){const pt=r.polygon!=null&&by.get(r.polygon);if(pt)tiles.clipped.set(r,pt);else tiles.clipped.delete(r);}
    tiles.list=[...pours,...extra];tiles.listKey=pours;tiles.listVersion=tiles.version;
    return tiles.list;
  }
  function currentTilePreview(doc){
    const st=tiles.state;
    return !st?.mirror||st.doc===doc&&live.host?.doc?.()===doc&&st.previewRevision===revisionOf(live.host);
  }
  // pcb-pours.js paint hook: how to paint `region`, or null for a plain fill.
  function paintPatch(ctx,region,fill){
    const pt=region.patch||tiles.clipped.get(region);
    if(!pt||!pt.rects||tiles.hold||tiles.patches.get(pt.id)!==pt||!currentTilePreview(pt.doc))return false;
    const m=typeof ctx.getTransform==="function"?ctx.getTransform():null;
    // Snap the clip rectangles to device pixels, so a clip edge covers whole pixels.
    const axis=m&&Math.abs(m.b)<1e-12&&Math.abs(m.c)<1e-12;
    const sx=x=>axis?(Math.round(m.a*x+m.e)-m.e)/m.a:x,sy=y=>axis?(Math.round(m.d*y+m.f)-m.f)/m.d:y;
    const clip=new Path2D();
    if(!region.patch)clip.rect(-1e7,-1e7,2e7,2e7);
    for(const q of pt.rects){const x0=sx(q[0]),x1=sx(q[2]),y0=sy(q[1]),y1=sy(q[3]);clip.rect(Math.min(x0,x1),Math.min(y0,y1),Math.abs(x1-x0),Math.abs(y1-y0));}
    const a=ctx.globalAlpha;
    ctx.save();ctx.clip(clip,"evenodd");
    if(region.patch){if(pt.path){ctx.globalAlpha=a*pt.alpha;ctx.fill(pt.path,"evenodd");}}
    else fill();
    ctx.restore();
    // While the patch fades in, the old copper fades out inside it.
    if(!region.patch&&pt.alpha<1){
      const inside=new Path2D();for(const q of pt.rects){const x0=sx(q[0]),x1=sx(q[2]),y0=sy(q[1]),y1=sy(q[3]);inside.rect(Math.min(x0,x1),Math.min(y0,y1),Math.abs(x1-x0),Math.abs(y1-y0));}
      ctx.save();ctx.clip(inside);ctx.globalAlpha=a*(1-pt.alpha);fill();ctx.restore();
    }
    return true;
  }
  if(globalThis.WafflePCBPours){
    globalThis.WafflePCBPours.setDisplaySlot?.({paint:paintPatch,version:tileView,damage:tileViewDamage});
    globalThis.WafflePCBPours.setSourceScopeProvider?.({
      needsScopeTrace,
      canVerify:()=>!!globalThis.WafflePolygonPour&&!!globalThis.WaffleDesignQuery,
      canRun:()=>!!globalThis.WafflePolygonPour&&!!globalThis.WaffleRules?.kit,
      sourceInputsSteps:(doc,defs,rules,project,chunk)=>polygonSignatureSteps(doc,defs,{rules,project,sourceInputs:true,signatureVersion:5},chunk),
    });
  }
  function tileReset(){tiles.state=null;tiles.patches.clear();bumpTiles(null);tiles.busy=false;tiles.again=false;tiles.full=false;tiles.quick=false;tiles.only=null;tiles.recorded=null;tiles.building=null;tiles.warm=null;tiles.fullTimer=0;tiles.hold=false;tiles.settle=null;tiles.staged=null;releaseHeld();}
  // ---- the fast path: diff, tile worker, patch
  function tilePref(){
    if(tiles.pref)return tiles.pref;
    let v=null;try{v=(globalThis.WafflePref||globalThis.WafflePrefs)?.get?.("pcb.livePourDrag");}catch{v=null;}
    v=v==="drop"||v==="off"||v==="always"?v:"live";
    // Efficiency mode (power.js): pours repaint on the drop, not every drag frame (the same copper after it).
    try{if(v!=="off"&&globalThis.WaffleKernelHost?.get?.("power")?.efficient?.())return "drop";}catch{/* no power module */}
    return v;
  }
  // Following a drag repaints the pours every frame. That costs about 5 ms a frame on the 25.6k
  // board (580k pour vertices), so "live" follows only while the stored copper is at most
  // DRAG_DRAW_MAX vertices; "always" follows regardless.
  const DRAG_DRAW_MAX=200000,vertexCount=new WeakMap();
  function pourVertices(doc){
    const pours=doc?.pcbDrawing?.pours;if(!Array.isArray(pours))return 0;
    let n=vertexCount.get(pours);
    if(n===undefined){n=0;for(const r of pours)n+=Math.max(0,(WafflePCBPours.dataLength(r)*3/4-4*(r.count||1))/16);vertexCount.set(pours,n);}
    return n;
  }
  // Whether a board has so much stored copper that work which reads it all is kept for a pause (also insights-ui.js).
  const large=doc=>pourVertices(doc)>DRAG_DRAW_MAX;
  // What the vertex cap allows this board. kept: its tile sessions, which show the copper of an edit until
  // the exact refill lands and weigh more than the copper they redraw; drag: they also follow a drag, where
  // the preference asks for it.
  function tileUse(doc){const p=tilePref(),kept=p==="always"||!large(doc);return {kept,drag:kept&&(p==="always"||p==="live")};}
  // A lost worker and a rule that cannot be asked are not faults of the tiles (the pour itself says which rule).
  function tileFault(e){if(!(e instanceof RuleError)&&!e.cancelled&&!e.code)globalThis.console?.warn?.("tile repour",e);}
  // This board keeps no sessions, or none could be built: nothing is left to diff.
  // (So what waited for a pass to end has none to wait for.)
  function tileRefused(){
    tiles.quick=tiles.full=false;tiles.only=null;
    const s=tiles.settle;if(s&&!tiles.busy){tiles.settle=null;tileSettled(s.doc,s.rev);}
  }
  // Start (or restart) the sessions for the host's board.
  async function tileRebuild(){
    if(!editorVisible()||tiles.building||tiles.worker?.failed)return;
    const H=live.host,doc=H?.doc?.();if(!doc||doc.kind!=="pcb"||doc.pcbDrawing?.sourceFill){tiles.state=null;return;}
    if(!polygons(doc).length||!tileUse(doc).kept||(doc.pcbDrawing?.pours||[]).some(r=>r.polygon==null)){tiles.state=null;return;}
    const defs=H.defs(),rev=revisionOf(H),options={project:H.project?.()};
    const J=journalOf(),at=(J?.recordedChanges?.(doc)??J?.changed?.(doc))?.seq,outer=J?.outer?.();
    const pours=doc.pcbDrawing?.pours,mirror=canMirrorBoard(doc,options.project),token={doc,project:options.project};
    const draft=H.drag?.()?.before;
    tiles.building=token;
    const ownsBuild=()=>tiles.building===token;
    const usable=()=>ownsBuild()&&live.host===H&&H.doc()===doc&&H.defs()===defs&&
      H.project?.()===options.project&&editorVisible()&&(!mirror||revisionOf(H)===rev&&H.drag?.()?.before===draft);
    const abandon=()=>{if(ownsBuild()){tiles.building=null;if(live.host&&liveEnabled()&&!mirror)scheduleTileEdit(live.host);}};
    const failed=e=>{
      if(ownsBuild()){tiles.building=null;tiles.state=null;tileRefused();}
      tileFault(e);
    };
    const g=tileBuildSteps(doc,defs,{...options,slices:true});
    let r;
    for(;;){
      const t=now();
      try{do r=g.next();while(!r.done&&now()-t<SLICE_MS);}catch(e){failed(e);return;}
      if(r.done)break;
      await new Promise(f=>slot(f));
      // (An edit made meanwhile: the rules these steps hold are of the board before it.)
      if(!usable()||revisionOf(H)!==rev){abandon();return;}
    }
    const {specs,ord,prints,variable,auto,connect,byPolygon}=r.value;
    const tr=[];for(const s of specs)tr.push(s.pack.data.buffer);
    const t0=now();
    try{
      await tileCall({op:"clear"});
      if(usable())await tileCall({op:"init",list:specs,order:ord,run:true,quiet:true},tr);
    }catch(e){failed(e);return;}
    if(!usable()){
      abandon();
      return;
    }
    tiles.building=null;tiles.quick=false;tiles.full=false;
    const evaluated=mirror?WaffleCopper.evaluated(doc):null;
    // A mirror preview reads only the edited objects, so it is for boards where an edit changes no
    // other object's rules: no automatic connect styles, and rule scopes the kit can narrow (each
    // preview then asks the table what the edit touched; anything beyond the edited objects and the
    // preview goes off for the session). Connect rules alone do not need that: their scopes are read
    // through the same table.
    const scopes=mirror?scopeTable():null;
    const narrow=!!scopes&&narrowScopes(doc,defs,options.project)&&(scopeTouched(scopes,doc,defs,options.project,null),true);
    const eligible=mirror&&specs.length>0&&narrow&&!auto&&specs.every(s=>evaluated.has(s.id));
    const polyMasks=eligible?new Map([...byPolygon.values()].map(p=>[p.id,pourRuleMask(connect?.compiled,p)])):null;
    tiles.state={doc,defs,project:options.project,gk:globalKey(doc,defs,options),specs:specs.map(s=>({...s,pack:null})),
      ord,prints,variable,auto,baseConnect:connect,byPolygon,polyMasks,initMs:now()-t0,rev,at,scopesAt:at,pendingTouched:null,
      rescopeConnect:scopedWorkerSnapshot(doc,options.project),outer,pours,mirror,eligible,scopes};
    // Legacy sessions reconcile edits made while they were built.
    if(!mirror&&revisionOf(H)!==rev)scheduleTileEdit(H);
  }
  // Reuse a warm tile session solely for an ordinary committed geometry change.
  // The exact board mirror still owns connectivity, stored copper and outputs.
  const mirrorMoveFields={part:new Set(["x","y","angle"]),via:new Set(["x","y"]),track:new Set(["points"])};
  function sameObj(a,b,skip){
    let n=0;
    for(const k of Object.keys(a)){if(skip?.has(k)||a[k]===undefined)continue;n++;if(!own(b,k)||!sameJsonValue(a[k],b[k]))return false;}
    for(const k of Object.keys(b))if(!(skip?.has(k)||b[k]===undefined))n--;
    return n===0;
  }
  function sameJsonValue(a,b){
    if(a===b)return true;
    if(a==null||b==null||typeof a!==typeof b)return false;
    if(typeof a!=="object")return Number.isNaN(a)&&Number.isNaN(b);
    if(Array.isArray(a)){
      if(!Array.isArray(b)||a.length!==b.length)return false;
      for(let i=0;i<a.length;i++)if(!sameJsonValue(a[i],b[i]))return false;
      return true;
    }
    return !Array.isArray(b)&&sameObj(a,b);
  }
  function onlyMirrorMove(before,after){
    const fields=mirrorMoveFields[before.kind];
    return !!fields&&before.kind===after.kind&&(before.kind!=="track"||!(before.points?.length>64||after.points?.length>64))&&sameObj(before,after,fields);
  }
  function forgetTilePreview(){
    // The tile engine's sessions go with the page's state: nothing reads them until the next build.
    tiles.worker?.clear();tiles.engine?.clear();
    tiles.state=null;tiles.building=null;tiles.recorded=null;tiles.warm=null;tiles.list=tiles.listKey=null;tiles.clipped=new WeakMap();
    if(clearPatches())live.host?.redraw?.();
  }
  function dropTileWorker(){
    forgetTilePreview();
    // (A build an edit had set aside may still wait for a reply, and holds its board until told that none comes.)
    tiles.worker?.close();tiles.project=null;tiles.bare=false;
  }
  // Unkeyed or pour items cannot update an active tile session in place.
  function isKeyedTileItem(st,doc,id){
    if(st.prints.has(id))return !st.byPolygon.has(id)&&st.prints.get(id)?.f!==KIND_FIELDS.polygon;
    const item=doc.items?.find(i=>i.id===id);
    return !!item&&keyedItem(item)&&item.kind!=="polygon";
  }
  function mirrorTileBoard(doc,project){
    if(tiles.off||globalThis.WaffleKernelHost?.get?.("power")?.efficient?.()||!canMirrorBoard(doc,project)||!tileUse(doc).kept)return false;
    const drawing=doc.pcbDrawing;
    return !!drawing?.pours?.length&&!drawing.pours.some(r=>r.source!=null||r.polygon==null)&&
      !WaffleCopper.unverified(drawing)?.length&&!queryPending(doc,{project});
  }
  // Prepare once in idle time after an accepted fill of the visible board.
  function warmMirrorTiles(H){
    const doc=H.doc?.(),project=H.project?.(),rev=revisionOf(H);
    if(tiles.state||tiles.building||tiles.warm||!mirrorTileBoard(doc,project)||!journalOf()?.recordedChanges)return;
    const ticket={doc};tiles.warm=ticket;
    idle(()=>{
      if(tiles.warm!==ticket)return;
      tiles.warm=null;
      if(tiles.state||tiles.building||tiles.busy||!liveEnabled()||tileDragging()||H!==live.host||
          H.doc?.()!==doc||H.project?.()!==project||revisionOf(H)!==rev||!mirrorTileBoard(doc,project))return;
      const active=polygons(doc),evaluated=WaffleCopper.evaluated(doc),autoRules=hasConnectRules(pourRules(doc,{project}),"auto");
      if(active.some(p=>!evaluated.has(p.id)||autoConnections(settings(p),autoRules))||!narrowScopes(doc,H.defs(),project))return;
      tileRebuild();
    });
  }
  function scheduleMirrorTileEdit(H){
    if(!mirrorTileBoard(H.doc?.(),H.project?.())){forgetTilePreview();return;}
    const previous=tiles.state;
    if(previous&&!previous.eligible){forgetTilePreview();return;}
    if(previous?.mirror&&previous.previewRevision!=null){
      previous.previewRevision=null;bumpTiles(tiles.patches.values());
    }
    const preview=current=>{
      tiles.staged=null;
      if(!current()||H!==live.host||!liveEnabled())return;
      const doc=H.doc?.(),project=H.project?.(),st=tiles.state,J=journalOf();
      if(!st)return;
      if(st.doc!==doc||st.defs!==H.defs()||st.project!==project||
          st.pours!==doc.pcbDrawing?.pours||!mirrorTileBoard(doc,project)||st.outer!==J?.outer?.()||!st.eligible){
        forgetTilePreview();
        return;
      }
      const changes=J?.recordedChanges?.(doc,st.at,12);
      if(!changes?.ids||changes.ids.size>12||!changes.ids.size&&st.gk!==globalKey(doc,st.defs,{project})){
        forgetTilePreview();
        return;
      }
      const moves=!!changes.ids.size&&!!J?.onlyRecordedItemUpdates?.(doc,st.at,onlyMirrorMove);
      if(!moves&&changes.ids.size)for(const id of changes.ids){
        const item=changes.items.get(id),print=st.prints.get(id);
        if(item?!keyedItem(item)||item.kind==="polygon"||print?.f===KIND_FIELDS.polygon:!print||print.f===KIND_FIELDS.polygon){
          forgetTilePreview();
          return;
        }
      }
      const seqNow=J?.recordedChanges?.(doc)?.seq??J?.changed?.(doc)?.seq;
      const scopeChanges=st.scopesAt===st.at?changes:J?.recordedChanges?.(doc,st.scopesAt,64);
      if(scopeChanges?.ids&&st.itemBoxes)for(const id of scopeChanges.ids)st.itemBoxes.delete(id);
      const previewOpts=heldRules(doc,{project,tileState:st});
      const touched=scopeChanges?.ids?scopeTouched(st.scopes,doc,st.defs,project,scopeChanges,previewOpts):null;
      const compiledNow=touched?.length?scopeRules(doc,st.defs,project,previewOpts):null;
      const bad=id=>!isKeyedTileItem(st,doc,id)&&!(st.byPolygon.has(id)&&compiledNow&&st.polyMasks?.get(id)!=null&&pourRuleMask(compiledNow,st.byPolygon.get(id))===st.polyMasks.get(id));
      if(!touched||touched.some(bad)){
        forgetTilePreview();
        return;
      }
      st.scopesAt=scopeChanges.seq??seqNow;
      if(!moves)st.byId=null;
      if(touched.length||!moves&&changes.ids.size){
        const f=st.pendingTouched??=new Set();
        for(const id of touched)if(!st.byPolygon.has(id))f.add(id);
        if(!moves)for(const id of changes.ids)f.add(id);
      }
      if(!changes.ids.size&&!st.pendingTouched?.size)return;
      tiles.recorded={st,changes,outer:st.outer,current,mirror:true,structural:!moves};
      if(tiles.busy)tiles.again=true;else tileRun();
    };
    // Online DRC gives way to this preview (tiles.previewing): its worker reply costs editor time too.
    tiles.staged=WaffleFollow.stage("derive","live-pour-tiles",preview,{short:true,dispatch:!!(previous?.eligible&&tiles.worker?.running&&!tiles.busy)});
  }
  function scheduleTileEdit(H){
    const start=(current,deadline)=>{
      if(!current()||H!==live.host||!liveEnabled())return;
      const st=tiles.state,doc=H.doc?.(),J=journalOf();
      if(canMirrorBoard(doc,H.project?.()))return; // (shown since the edit: its refill prepares its tiles)
      const locate=J?.recordedChanges||J?.changed,limit=deadline?12:8192;
      const changes=st?.doc===doc&&st.at!=null?locate?.(doc,st.at,limit):null,outer=J?.outer?.();
      if(deadline&&(!changes?.ids||changes.ids.size>limit||st.outer!==outer||deadline.timeRemaining()<1)){
        WaffleFollow.stage("derive","live-pour-tiles",start);
        // Staged again, the pass now comes after the refill that is to wait for it: that takes its turn again too.
        if(WaffleFollow.pending("refill",doc)&&!WaffleFollow.running("refill"))WaffleFollow.queue("refill",doc,"derive");
        return;
      }
      if(changes?.ids&&st.outer===outer){
        st.byId=null;tiles.recorded={st,changes,outer,current};
        if(tiles.busy)tiles.again=true;else tileRun();
      }else{tiles.recorded=null;tileSchedule();}
    };
    WaffleFollow.stage("derive","live-pour-tiles",start,{short:true});
  }
  // tileSchedule() diffs every item; tileSchedule(ids) only those (a drag frame). A full request wins.
  // tileSchedule() after an edit: a quick pass now (objects whose field references changed), then a
  // full content pass when idle (in-place changes). tileSchedule("full") only the full pass;
  // tileSchedule(ids) a drag frame's items.
  function tileSchedule(only){
    if(!only){tiles.quick=true;tiles.full=true;}
    else if(only==="full")tiles.full=true;
    else if(!tiles.quick){if(!tiles.only)tiles.only=new Set();for(const id of only)tiles.only.add(id);}
    if(tiles.busy){tiles.again=true;return;}
    tileRun();
  }
  // Diff the board against the sessions and show the tiles that changed.
  async function tileRun(){
    const H=live.host;if(!H||!liveEnabled())return;
    const doc=H.doc?.();if(!doc||doc.kind!=="pcb")return;
    const defs=H.defs(),options={project:H.project?.()};
    let st=tiles.state;
    const mirror=tiles.recorded?.st===st&&tiles.recorded?.mirror&&tiles.recorded.current();
    if(st&&(st.doc!==doc||!tileUse(doc).kept||!mirror&&st.gk!==globalKey(doc,defs,options))){st=tiles.state=null;clearPatches();}
    if(!st){
      if(!tiles.building)tileRebuild();
      if(!tiles.building)tileRefused();
      return;
    }
    if(tiles.recorded&&(tiles.recorded.st!==st||!tiles.recorded.current()))tiles.recorded=null;
    // Order: the quick pass, then a drag frame's items, then the full pass (idle).
    const quick=!!tiles.quick,record=!quick&&tiles.recorded?.st===st?tiles.recorded:null;
    const force=record&&st.pendingTouched?.size?st.pendingTouched:null;
    const only=quick?null:record?(force?new Set([...record.changes.ids,...force]):record.changes.ids):tiles.only,full=!quick&&!only&&tiles.full;
    const staged=!!record;
    if(quick)tiles.quick=false;else if(record){tiles.recorded=null;st.pendingTouched=null;}else if(only)tiles.only=null;else if(full)tiles.full=false;
    if(!quick&&!only&&!full)return;
    tiles.busy=true;tiles.syncRev=revisionOf(H);
    // Checks and idle work resume when the worker's patch paints, or after 250 ms when the reply or the frame takes longer.
    // So does a refill that runs in the page: its slices would take that frame. One in its worker goes on beside it.
    const inPage=!canMirrorBoard(doc,options.project);
    if(staged||quick&&inPage){
      const prev=tiles.release;
      tiles.release=WaffleFollow.hold(inPage?"derive":"check",{owner:"pours",reason:"the preview of the copper is on its way",limit:250});
      prev?.();
    }
    try{
      // The quick pass starts after the edit frame. Unknown changes are verified in idle slices.
      const t0=now();let d,tScan=0;
      // Added parts and vias are not in the session's connect context: a structural edit reads this revision's.
      let diffOpts=options;
      if(only&&record?.mirror){
        const opts=heldRules(doc,options);
        let reuseBase=false;
        if(!record.structural&&!force&&st.baseConnect&&st.defs===defs){
          const anchors=st.baseAnchors??=anchorIds(st.baseConnect);
          let hit=false;
          if(anchors)for(const id of only)if(anchors.has(id)){hit=true;break;}
          if(!hit&&st.baseConnect.compiled===scopeRules(doc,defs,options.project,opts))reuseBase=true;
        }
        diffOpts={...opts,tileEdit:reuseBase?st:{byPolygon:st.byPolygon,force}};
      }
      if(only)d=tileDiff(doc,defs,st,diffOpts,only,force?null:record?.changes.items);
      else if(quick){const g=tileDiffSteps(doc,defs,st,options,null,true);let r=g.next();while(!r.done)r=g.next();d=r.value;tScan=now()-t0;}
      else{
        const g=tileDiffSteps(doc,defs,st,options,null,false);let r;
        for(;;){
          await new Promise(f=>idle(f));
          if(tiles.state!==st||H.doc?.()!==doc||!editorVisible())return;
          const t=now();do r=g.next();while(!r.done&&now()-t<DIFF_SLICE);tScan+=now()-t;
          if(r.done)break;
        }
        d=r.value;
        tiles.verified=(tiles.verified||0)+1;
        if(d&&d.diffs.length)tiles.corrections=(tiles.corrections||0)+1;
      }
      if(!d){tiles.state=null;clearPatches();tileRebuild();return;}
      if(full&&revisionOf(H)===tiles.syncRev){const J=journalOf();st.at=(J?.recordedChanges?.(doc)??J?.changed?.(doc))?.seq;st.outer=J?.outer?.();}
      if(!d.diffs.length){
        if(record){st.at=record.changes.seq;st.outer=record.outer;}
        if(revisionOf(H)!==tiles.syncRev||record&&!record.current())return;
        if(st.mirror&&tiles.patches.size&&st.previewRevision!==tiles.syncRev){
          st.previewRevision=tiles.syncRev;bumpTiles(tiles.patches.values());H.redraw?.();
        }
        if(st.unshown?.size){
          if(st.mirror)st.previewRevision=tiles.syncRev;
          showTileOut(st,doc,true,staged);H.redraw?.();
        }
        return;
      }
      const tDiff=only?now()-t0:tScan,tr=[];for(const x of d.diffs)tr.push(x.pack.data.buffer);
      let shown=false;
      const publish=(globalThis.WaffleDiagnostics?.performance?.carry??(f=>f))(r=>{
        if(tiles.state!==st)return false;
        if(H.doc?.()!==doc||revisionOf(H)!==tiles.syncRev||record&&!record.current()||!liveEnabled()){retainTileOut(st,r.out);return false;}
        const t1=now(),reveal=(!only||!!record)&&!shown;
        if(st.mirror)st.previewRevision=tiles.syncRev;
        if(st.unshown?.size){retainTileOut(st,r.out);showTileOut(st,doc,reveal,staged);}
        else if(Object.keys(r.out).length)applyTileOut(r.out,doc,reveal,staged);
        H.redraw?.();shown=true;
        if(!tiles.painting){tiles.painting=true;afterFrame(()=>{tiles.painting=false;if(!tiles.busy)releaseHeld();});}
        tiles.last={t0,ms:now()-t0,diff:tDiff,reply:r.arrived!=null?r.arrived-t0:null,worker:r.stats?.ms,apply:now()-t1,tiles:r.stats?.tiles,items:d.changed.length+d.removed.length,drag:!!only,at:Date.now()};
        return true;
      });
      // The mirror reveals patches as one revision. Reconcile any outstanding
      // patches together before exposing them under a newer revision.
      const pending=st.unshown?.size||st.mirror&&tiles.patches.size;
      const view=!pending&&viewIs(doc)?VIEW.box:null;
      const r=await tileCall({op:"update",diffs:d.diffs,order:st.ord,run:true,view},tr,publish);
      if(tiles.state!==st)return;
      if(record){st.at=record.changes.seq;st.outer=record.outer;}
      if(!publish(r))return;
      (tiles.history||(tiles.history=[])).push(tiles.last);if(tiles.history.length>200)tiles.history.shift();
    }catch(e){tiles.state=null;clearPatches();tileFault(e);}
    finally{
      tiles.busy=false;
      // A pass that ends after the refill it was to preview leaves no patch over the exact copper.
      const rev=revisionOf(H),st=tiles.settle||tiles.patches.size&&refilled(H,doc,rev)&&{doc,rev};
      if(st&&!tiles.again&&!tiles.quick&&!tiles.only&&!tiles.recorded){tiles.settle=null;tileSettled(st.doc,st.rev);}
      if(tiles.again||tiles.quick||tiles.only||tiles.recorded?.st===tiles.state){tiles.again=false;tileRun();}
      else if(tiles.full&&!tiles.fullTimer)tiles.fullTimer=idle(()=>{tiles.fullTimer=0;if(!tiles.busy)tileRun();});
      if(!tiles.busy&&!tiles.painting)releaseHeld();
    }
  }
  function releaseHeld(){tiles.release?.();tiles.release=null;}
  const afterFrame=fn=>{const idl=globalThis.WaffleKernelHost?.get?.("idle");return idl?.afterFrame?idl.afterFrame(fn):setTimeout(fn,0);};
  // The stored copper is exact for this revision: the patches show the same copper, drop them.
  function tileSettled(doc,rev){
    const H=live.host;if(!H)return;
    if(H.doc?.()!==doc){
      // Saving can commit the exact copper after switching tabs.
      if(tiles.state?.doc===doc)forgetTilePreview();
      clearPatches([...tiles.patches].filter(([,pt])=>pt.doc===doc).map(([id])=>id));
      return;
    }
    // This copper took the board over the cap: its sessions and their worker go (a pass in flight ends first;
    // a build under way is told its worker is gone).
    if(!tileUse(doc).kept){
      if(tiles.busy){forgetTilePreview();tiles.settle={doc,rev};}
      else dropTileWorker();
      return;
    }
    // A drag moves items in place without a new revision: the patches show the dragged copper, the stored
    // copper does not. The drop's edit (or its "no change" frame) settles them.
    if(H.drag?.()?.before)return;
    // Patches kept (the commit itself moved the revision) show the stored copper: fadePatches may hide them.
    if(!tiles.busy&&!tiles.quick&&!tiles.only&&!tiles.recorded)for(const pt of tiles.patches.values())if(pt.doc===doc)pt.exact=true;
    if(revisionOf(H)!==rev)return;
    // A tile pass still running (the commit's change listener starts one): drop them when it ends.
    if(tiles.busy||tiles.quick||tiles.only||tiles.recorded){tiles.settle={doc,rev};return;}
    tiles.settle=null;
    if(tiles.state?.doc===doc){
      tiles.state.pours=doc.pcbDrawing?.pours;
      tiles.state.unshown?.clear();
    }
    if(clearPatches())H.redraw?.();
  }
  // While a selection is dragged, the moved items are diffed every frame.
  function dragTick(){
    tiles.dragLoop=0;
    const H=live.host,dr=H?.drag?.();
    if(!H||!dr||!dr.before){
      tiles.dragging=false;
      if(canMirrorBoard(H?.doc?.(),H?.project?.())){
        // Cancel and a zero-distance drop have no authored change to supersede these tiles.
        if(tiles.dragRevision===H.revision?.())forgetTilePreview();
      }else tileSchedule();
      return;
    }
    if(!tiles.dragging)tiles.dragRevision=H.revision?.();
    tiles.dragging=true;
    const doc=H.doc?.();
    if(dragVisible(doc)&&!tiles.busy)tileSchedule(H.selection?.()||[]);
    else if(!tiles.off&&!tiles.state&&!tiles.building&&doc&&tileUse(doc).drag&&canMirrorBoard(doc,H.project?.()))tileRebuild();
    tiles.dragLoop=(globalThis.requestAnimationFrame||(f=>setTimeout(f,16)))(dragTick);
  }
  function dragWatch(){
    const H=live.host;if(!H||tiles.dragLoop||liveMode()!=="live")return;
    const dr=H.drag?.();if(dr&&dr.kind==="move")tiles.dragLoop=(globalThis.requestAnimationFrame||(f=>setTimeout(f,16)))(dragTick);
  }
  // Pours stay visible while dragging when the tiles follow the part (canvas.js asks).
  function dragVisible(doc){
    const st=tiles.state;
    return !tiles.off&&liveMode()==="live"&&tileUse(doc).drag&&!!st&&st.doc===doc&&(!st.mirror||st.eligible);
  }
  globalThis.WaffleNavCommon?.ready?.(attachLive);

  // ----------------------------------------------------------- SVG preview
  function svgPath(regions){
    let d="";
    for(const r of regions)for(const ring of rings(r)){
      for(let i=0;i<ring.length;i+=2)d+=(i?"L":"M")+ring[i].toFixed(4)+" "+ring[i+1].toFixed(4);
      d+="Z";
    }
    return d;
  }

  // The net a new pour connects to when none is given: a ground net when the board has one
  // (GND first, then other grounds), otherwise the net with the most pads. "" when no pad has a net.
  function defaultNet(doc,defs){
    const pads=new Map();
    for(const i of doc.items||[]){
      if(i.kind!=="part")continue;
      const fp=partFp(defs,i,doc);
      for(const p of fp?.pads||[]){const n=own(i.pinNets||{},p.number)?i.pinNets[p.number]:p.net||"";if(n)pads.set(n,(pads.get(n)||0)+1);}
    }
    for(const i of doc.items||[])if(i.net&&!pads.has(i.net))pads.set(i.net,0);
    const names=[...pads.keys()],up=n=>n.toUpperCase();
    const ground=names.find(n=>up(n)==="GND")||names.find(n=>/^(DGND|PGND|GND\w*|VSS|GROUND|0V)$/.test(up(n)))||names.find(n=>/GND/.test(up(n)));
    if(ground)return ground;
    let best="",most=0;for(const [n,c] of pads)if(c>most){best=n;most=c;}
    return best;
  }

  // Releases module-level WeakMap caches populated during live area refills (rings, arc scans,
  // edge/hole grids, decoded region contours) so idle release returns memory to the OS.
  function releaseAreaCaches(){
    shownTexts=new WeakMap();areaNothing=new WeakMap();arcRoom=new WeakMap();
    areaRingMemo=new WeakMap();areaTagMemo=new WeakMap();areaCanonical=new WeakMap();
    areaCanonicalIslands=new WeakMap();areaRegionContours=new WeakMap();
    areaFinished=new WeakMap();areaEdgeGrids=new WeakMap();areaEntries=new WeakMap();
    areaDerived=new WeakMap();areaHoleGrids=new WeakMap();linkText=new WeakMap();
    areaArcRings=new WeakMap();nestedCopper=new WeakMap();ringDigest=new WeakMap();
    basisMemo=new WeakMap();CORE.releaseScratch();
  }

  WaffleCopper.provide({
    inspect:(...a)=>(globalThis.WafflePolygonPour?.inspectCopper??inspectCopper)(...a),
    signatures:(...a)=>(globalThis.WafflePolygonPour?.polygonSignatures??polygonSignatures)(...a),
    savedBases,adoptSource:adoptSourceCopper,showsFields,letterText,
  });

  return Object.freeze({DEFAULTS,COPPER,PLANE_ID,partFp,boxOf,planesFull,make,validate,planeLayer,planeSource,planeOnLayer,settings,outline:outlineOf,failures,refills,regionsWarning,pour,copperBefore,repourAll,repourParallel,pourDependencies,repour,repourHint,apply,stale,current,state,inspectCopper,copperModules,ownerState,contactRegions,hasLinkedPours:WafflePCBPours.hasLinkedPours,place,affected,checkOrder,stateOf,displayState,verifying,queryPending,queryReady,outputCopper,settle,onFill,
    tiles:Object.freeze({engine:(core)=>PourTiles(core||CORE,offsetRing),spec:tileSpec,pack:packJob,build:(doc,defs,o={})=>{const g=tileBuildSteps(doc,defs,o);let r=g.next();while(!r.done)r=g.next();return r.value;},
      diff:tileDiff,message:tileMessage,displayPours,dragVisible,paint:paintPatch,rebuild:tileRebuild,schedule:tileSchedule,
      get version(){return tiles.version;},get corrections(){return tiles.corrections||0;},get state(){return tiles.state;},get last(){return tiles.last;},get history(){return tiles.history||[];},get patches(){return tiles.patches;},get busy(){return tiles.busy||!!tiles.building||!!tiles.quick||!!tiles.full;},get pending(){return tiles.busy||!!tiles.quick||!!tiles.only;},get waiting(){return tiles.worker?.waiting??0;},
      // A tile preview of the last edit is staged, or holds the check rank (derive in the page) until its patch paints.
      get previewing(){return !!(tiles.state&&tiles.staged?.current?.()||tiles.release);},
      setPref(v){tiles.pref=v==="drop"||v==="off"||v==="always"?v:"live";if(tiles.pref!=="always")try{globalThis.WafflePrefs?.set?.("pcb.livePourDrag",tiles.pref);}catch{/* not stored */}return tiles.pref;},
      useWorker(v){tiles.useWorker=v;},enable(v){tiles.off=!v;if(!v)forgetTilePreview();},reset:tileReset}),
    displayPours,large,noteView,poolSize(n){POOL_SIZE.n=Math.max(0,Math.floor(+n||0));return POOL_SIZE.n||POOL_WORKERS;},
    live:Object.freeze({attach:attachLive,prepare:prepareLiveCopper,readStored,mode:liveMode,setMode:setLiveMode,schedule:()=>schedule(true),get running(){return live.running;},get busy(){return !!live.host&&refillDocs().some(refillPending);},get last(){return live.last;},usePool(v){if(v!=null)LIVE.pool=!!v;return LIVE.pool;},
      useWorker(v){live.remoteEnabled=!!v;if(!v){cancelDragSpec("worker",false);live.client?.close();}},pendingSave,owes:owesCopper,settled:copperSettled,
      speculativeStats(){return {...specStats,active:!!specState.handle,hasBoardRef:!!specState.board};},
      reset(){known.clear();stateMemo=new WeakMap();pageSigning=null;ruleLoadFailures.clear();sourcePreparation=new WeakMap();unbindDragPause();if(typeof live.offMoveEnd==="function")live.offMoveEnd();live.offMoveEnd=null;cancelDragSpec("reset",false);resetSpecStats();live.offPower?.();live.client?.close();live.client=null;live.saving=null;live.folderWait?.off?.();live.folderWait=null;live.withheld=null;live.offPower=null;if(live.host)WaffleFollow.cancel("refill");live.unplanned=false;live.host=live.running=live.edited=live.asked=live.inputs=live.last=live.cache=live.mode=live.verifyingWait=null;tileReset();}}),
    // Exact reuse of unchanged pours (Repour All, live and parallel repours): stats, on/off, clear; journal(j) for tests.
    reuse:Object.freeze({get stats(){return {...REUSE.stats,entries:[...reuseEntries()].length};},get last(){return REUSE.last||null;},enable(v){REUSE.on=!!v&&!!EntryRef;if(!REUSE.on)clearReuse();},clear:clearReuse,journal(j){REUSE.journal=j||null;},get on(){return REUSE.on;}}),
    // Speculative Repour All (energy-aware): mode, intent(kind, strong), run(), stats.
    speculation:Object.freeze({mode:specMode,setMode(m){SPEC.mode=m==="off"||m==="always"||m==="auto"?m:null;if(specMode()==="off")specOnChange();return specMode();},
      intent,run:speculate,get running(){return SPEC.run;},get stats(){const p=[...reuseEntries()].filter(e=>e.spec).length;return {...SPEC.stats,intents:{...SPEC.stats.intents},pending:p};},
      reset(){specOnChange();SPEC.run=null;SPEC.stats={intents:{},started:0,completed:0,stopped:0,skippedPower:0,skippedFresh:0,poursSolved:0,used:0,wasted:0,cpuMs:0,usedMs:0,wastedMs:0};}}),
    connections,thermals,padMemo,connectContext,currents:currentsOf,ipcWidth,
    signature: (doc,defs,project,rules) => WafflePCBPours.signature(doc,defs,project,false,rules),
    copperBases,letterText,showsFields,adoptSourceCopper,adoptRuleTransition,needsScopeTrace,polygonSignatureSteps,polygonSignatures,signatureHolds,basisHolds,savedBases,look,rings,encode,protectStoredLands,svgPath,fromAltium,polygons,adopt,adoptAsync,pendingPlanes,linkStored,repourOne,repourWithin,pourOutcome,unfilled,pourReport,repouredText,
    boolean:booleanMm,union,difference,intersection,defaultNet,
    orientPositive,polylineSelfIntersects,pointInPoly,slicePolygonPoints,slicePolygons,combinePolygons,subtractPolygons,
    mainSolve,_internal:{keptState:()=>({REUSE,SPEC,live,tiles}),freedSessions:()=>freedSessions,releaseAreaCaches,logJob,boundSessions,follow,heldRules,signedKept,sameIslands,fastHasher,contentWord,areaArcValues,areaSameArcs,areaInputs,areaSameInput,areaShapeTouches,areaWinding,stickySolveSource,repourParallel,runItemsByLayer,itemsByLayer,refillWorkerNeeded,narrowScopes,scopeTable,scopeTouched,mirrorBoard,forwardMarkPrerequisites,MAIN,interacting,liveWorkerSteps,yieldTurn,scopedWorkerSnapshot,itemBox,overlaySignature,pool:solvePool,discTemplate,morphOf,rounded,ringScratch:RING_SCRATCH,arcList,overlayInt,pointInRing,area2,core:CORE,prepare,prepareSteps,finish,finishSteps,PourCore,PourTiles,offsetRing,jobWords,clipRing,stage2Steps,finalize,solveStages,CLIP_MM}});
})();
