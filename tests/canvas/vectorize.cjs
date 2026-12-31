"use strict";
// Vectoriser: marching-squares tracing, holes, simplification, colour layers,
// feature checks, rasterisers, keyhole bridging and a 2000 x 2000 benchmark.
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/shared/geometry-graphics/vectorize.js");require("../../app/packages/editor-tools/board-marks.js");require("../../app/packages/editor-tools/logo-creator.js");
const V=WaffleVectorize,L=WaffleLogo;
const now=()=>typeof performance!=="undefined"?performance.now():Date.now();

// RGBA image filled by a coverage function cov(x, y) in [0, 1] sampled with
// s x s supersampling; ink is black on white.
function image(w,h,cov,s=1){
  const data=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    let c=0;
    for(let j=0;j<s;j++)for(let i=0;i<s;i++)c+=cov(x+(i+.5)/s,y+(j+.5)/s)?1:0;
    const v=Math.round(255*(1-c/(s*s))),k=4*(y*w+x);
    data[k]=data[k+1]=data[k+2]=v;data[k+3]=255;
  }
  return {width:w,height:h,data};
}
const totalArea=r=>r.polygons.reduce((s,p)=>s+p.area,0);
const near=(a,b,rel,msg)=>assert.ok(Math.abs(a-b)<=rel*Math.abs(b),msg+": "+a+" vs "+b);

// ---- Circle: binary and anti-aliased -------------------------------------
{
  const R=90,cx=128.3,cy=121.7,disc=(x,y)=>(x-cx)**2+(y-cy)**2<=R*R;
  const hard=V.trace(image(256,256,disc),{tolerance:.25});
  assert.equal(hard.polygons.length,1);assert.equal(hard.polygons[0].holes.length,0);
  near(totalArea(hard),Math.PI*R*R,.01,"binary circle area");
  const soft=V.trace(image(256,256,disc,4),{tolerance:.1});
  near(totalArea(soft),Math.PI*R*R,.002,"anti-aliased circle area");
  // Every vertex of the anti-aliased trace lies close to the true circle.
  let worst=0;for(const p of soft.polygons[0].outer)worst=Math.max(worst,Math.abs(Math.hypot(p[0]-cx,p[1]-cy)-R));
  assert.ok(worst<.35,"sub-pixel contour accuracy "+worst);
  // Outer rings are positive (clockwise on screen) in the Y-down frame.
  assert.ok(V.area(soft.polygons[0].outer)>0);
  // Simplification keeps vertex counts sane.
  assert.ok(soft.stats.vertices<220,"circle vertices "+soft.stats.vertices);
}

// ---- Ring with a hole -------------------------------------------------------
{
  const cx=100,cy=100,R=80,r=45,ring=(x,y)=>{const d=(x-cx)**2+(y-cy)**2;return d<=R*R&&d>=r*r;};
  const t=V.trace(image(200,200,ring,4),{tolerance:.1});
  assert.equal(t.polygons.length,1,"one polygon");
  assert.equal(t.polygons[0].holes.length,1,"hole detected");
  assert.ok(V.area(t.polygons[0].holes[0])<0,"hole is negative");
  near(totalArea(t),Math.PI*(R*R-r*r),.005,"annulus area");
  // Invert: the hole becomes an island and the frame becomes a holed outer.
  const inv=V.trace(image(200,200,ring,4),{tolerance:.1,invert:true});
  assert.equal(inv.polygons.length,2);
  assert.equal(inv.polygons.reduce((n,p)=>n+p.holes.length,0),1);
  near(totalArea(inv),200*200-Math.PI*(R*R-r*r),.005,"inverted area");
  // Alpha mode on a transparent background.
  const img=image(200,200,ring,4);for(let i=0;i<img.data.length;i+=4){img.data[i+3]=255-img.data[i];img.data[i]=img.data[i+1]=img.data[i+2]=0;}
  const a=V.trace(img,{mode:"alpha",tolerance:.1});
  near(totalArea(a),Math.PI*(R*R-r*r),.005,"alpha annulus area");
}

// ---- Letter "A" (polygon with a counter) rasterised and traced ----------------
{
  // Outer A and its triangular counter, Y down, in a 400 x 400 frame.
  const outer=[[40,380],[170,20],[230,20],[360,380],[290,380],[262,300],[138,300],[110,380]];
  const counter=[[160,240],[240,240],[200,120]];
  const exact=V.area(outer)-Math.abs(V.area(counter));
  const f=new Uint8Array(400*400);
  V.rasterPolygons(f,400,400,[outer,counter],{scale:1,ox:0,oy:0});
  // Winding: the counter must be clear.
  assert.equal(f[200*400+200],0);assert.equal(f[340*400+100],255);
  const t=V.traceField(f,400,400,127.5,{tolerance:.2});
  assert.equal(t.polygons.length,1);assert.equal(t.polygons[0].holes.length,1,"A counter detected");
  near(totalArea(t),exact,.002,"letter A area");
  assert.ok(t.stats.vertices<=40,"A vertices "+t.stats.vertices);
  // Keyhole bridge: one ring with the same area, no hole needed.
  const ring=V.bridge(t.polygons[0]);
  near(V.area(ring),exact,.002,"bridged area");
  assert.ok(ring.length===t.polygons[0].outer.length+t.polygons[0].holes[0].length+2);
  // The bridge is a zero-width cut: the counter centre is outside the ring
  // (even-odd) while the stroke is inside.
  assert.equal(V.contains(ring,200,215),false);assert.equal(V.contains(ring,100,340),true);
}

// ---- Bridge with several holes, nested islands ----------------------------
{
  const sq=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  const poly={outer:sq(0,0,100,60),holes:[sq(10,10,30,50).reverse(),sq(40,10,60,50).reverse(),sq(70,25,90,35).reverse()]};
  const ring=V.bridge(poly);
  near(V.area(ring),6000-800-800-200,1e-9,"multi-hole bridge area");
  for(const [x,y,inside] of [[20,30,false],[50,30,false],[80,30,false],[35,30,true],[65,30,true],[80,15,true]])assert.equal(V.contains(ring,x,y),inside,"point "+x+","+y);
  // Proper intersections (excluding shared or collinear bridge edges) must not exist.
  const segs=ring.map((p,i)=>[p,ring[(i+1)%ring.length]]);
  const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  let bad=0;
  for(let i=0;i<segs.length;i++)for(let j=i+1;j<segs.length;j++){
    const [a,b]=segs[i],[c,d]=segs[j],d1=cross(a,b,c),d2=cross(a,b,d),d3=cross(c,d,a),d4=cross(c,d,b);
    if(((d1>0&&d2<0)||(d1<0&&d2>0))&&((d3>0&&d4<0)||(d3<0&&d4>0)))bad++;
  }
  assert.equal(bad,0,"bridged ring does not self-intersect");
}

// ---- Oracle parity & scaling for nest() and bridge() -------------------------
{
  const G=globalThis.WaffleGeometry;
  const flatRect=(x0,y0,x1,y1,ccw)=>{
    const pts=ccw?[[x0,y0],[x0,y1],[x1,y1],[x1,y0]]:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
    return Float64Array.from(pts.flat());
  };
  const flatPoly=(cx,cy,r,n,ccw)=>{
    const out=new Float64Array(2*n);
    for(let i=0;i<n;i++){
      const a=(ccw?-1:1)*2*Math.PI*i/n;
      out[2*i]=cx+r*Math.cos(a);out[2*i+1]=cy+r*Math.sin(a);
    }
    return out;
  };
  const naiveNest=raw=>{
    const outers=[],holes=[];
    const box=p=>{let a=Infinity,b=Infinity,c=-Infinity,d=-Infinity;for(let i=0;i<p.length;i+=2){if(p[i]<a)a=p[i];if(p[i]>c)c=p[i];if(p[i+1]<b)b=p[i+1];if(p[i+1]>d)d=p[i+1];}return [a,b,c,d];};
    const pts=p=>Array.from({length:p.length>>1},(_,i)=>[p[2*i],p[2*i+1]]);
    for(const c of raw){const item={ring:c.ring,area:c.area,box:box(c.ring),holes:[]};(c.area>0?outers:holes).push(item);}
    outers.sort((a,b)=>a.area-b.area);
    for(const h of holes){
      const hb=h.box,x=h.ring[0],y=h.ring[1];
      for(const o of outers){
        const b=o.box;
        if(b[0]>hb[0]||b[1]>hb[1]||b[2]<hb[2]||b[3]<hb[3]||o.area<-h.area)continue;
        if(G.inFlatRing(x,y,o.ring)){o.holes.push(h);break;}
      }
    }
    outers.sort((a,b)=>a.box[1]-b.box[1]||a.box[0]-b.box[0]);
    return outers.map(o=>({outer:pts(o.ring),holes:o.holes.map(h=>pts(h.ring)),area:o.area+o.holes.reduce((s,h)=>s+h.area,0)}));
  };
  // Edge cases: empty, 1 outer, 0 holes, nested concentric, equal-area ties, large outer with many holes.
  assert.deepEqual(V.nest([]),[]);
  const raw=[];
  // Large 160-vertex outer with 40 holes inside (triggers lazy flatBands + BVH).
  const big=flatPoly(500,500,400,160,false);
  raw.push({ring:big,area:Math.abs(V.area(Array.from({length:160},(_,i)=>[big[2*i],big[2*i+1]])))});
  for(let i=0;i<40;i++){
    const hx=300+(i%8)*50,hy=300+Math.floor(i/8)*50;
    raw.push({ring:flatRect(hx,hy,hx+20,hy+20,true),area:-400});
  }
  // 40 disjoint small outers with holes, plus nested island-in-hole-in-outer and equal-area duplicates.
  for(let i=0;i<40;i++){
    const x=1000+(i%8)*30,y=100+Math.floor(i/8)*30;
    raw.push({ring:flatRect(x,y,x+20,y+20,false),area:400});
    raw.push({ring:flatRect(x+4,y+4,x+16,y+16,true),area:-144});
    if(i%5===0)raw.push({ring:flatRect(x+7,y+7,x+13,y+13,false),area:36});
  }
  // Two identical-area overlapping outers to test tie-breaking parity.
  raw.push({ring:flatRect(0,0,50,50,false),area:2500});
  raw.push({ring:flatRect(0,0,50,50,false),area:2500});
  raw.push({ring:flatRect(10,10,20,20,true),area:-100});
  assert.deepEqual(V.nest(raw.map(c=>({ring:c.ring,area:c.area}))),naiveNest(raw),"nest() matches naive oracle");

  // bridge() edge cases & 16x16=256-hole grid (stacked, collinear, rotated/mirrored, zero self-crossings).
  const sq=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  assert.deepEqual(V.bridge({outer:sq(0,0,10,10),holes:[]}),sq(0,0,10,10));
  const holes=[];
  const GSIZE=16;
  for(let r=0;r<GSIZE;r++)for(let c=0;c<GSIZE;c++){
    const x=10+c*10,y=10+r*10;
    holes.push(sq(x,y,x+6,y+6).reverse());
  }
  const outer=sq(0,0,10+GSIZE*10+10,10+GSIZE*10+10);
  const expectedArea=V.area(outer)-holes.length*36;
  const bridged=V.bridge({outer,holes});
  assert.equal(bridged.length,outer.length+holes.length*6,"bridged vertex count");
  near(V.area(bridged),expectedArea,1e-9,"256-hole bridged area");
  assert.equal(G.selfCrossing(bridged),0,"256-hole bridged ring has zero self-crossings");
  for(let r=0;r<GSIZE;r+=3)for(let c=0;c<GSIZE;c+=3){
    assert.equal(V.contains(bridged,13+c*10,13+r*10),false,"hole interior excluded");
    assert.equal(V.contains(bridged,8+c*10,8+r*10),true,"outer interior included");
  }
  // Rotated 37 deg and mirrored version of a multi-hole polygon.
  const ang=37*Math.PI/180,ca=Math.cos(ang),sa=Math.sin(ang);
  const xform=(pts,mx)=>pts.map(([x,y])=>[mx*(x*ca-y*sa),x*sa+y*ca]);
  for(const mx of [1,-1]){
    const ro=xform(sq(0,0,100,80),mx),rh=[sq(10,10,30,30),sq(45,10,65,30),sq(10,45,30,65),sq(45,45,65,65)].map(h=>xform(h,mx));
    const br=V.bridge({outer:ro,holes:rh});
    near(V.area(br),100*80-4*400,1e-9,"transformed bridge area mx="+mx);
    assert.equal(G.selfCrossing(br),0,"transformed bridge zero self-crossings mx="+mx);
  }
  // Adversarial bridge() layouts: clustered BGA inside a huge outer, and tall staggered vertical slots.
  {
    const bgaHoles=[];
    for(let r=0;r<15;r++)for(let c=0;c<15;c++)bgaHoles.push(sq(100+c*2,100+r*2,101+c*2,101+r*2).reverse());
    const bgaOut=V.bridge({outer:sq(0,0,10000,10000),holes:bgaHoles});
    assert.equal(bgaOut.length,4+bgaHoles.length*6,"clustered BGA bridged vertex count");
    near(V.area(bgaOut),1e8-bgaHoles.length,1e-9,"clustered BGA bridged area");
    assert.equal(G.selfCrossing(bgaOut),0,"clustered BGA zero self-crossings");
  }
  {
    const slotHoles=[];
    let slotArea=0;
    for(let i=0;i<120;i++){
      const y0=100+(i%7),y1=900-(i%5);
      slotHoles.push(sq(10+i*4,y0,12+i*4,y1).reverse());
      slotArea+=2*(y1-y0);
    }
    const slotOut=V.bridge({outer:sq(0,0,20+120*4,1000),holes:slotHoles});
    assert.equal(slotOut.length,4+slotHoles.length*6,"tall vertical slots bridged vertex count");
    near(V.area(slotOut),(20+120*4)*1000-slotArea,1e-9,"tall vertical slots bridged area");
    assert.equal(G.selfCrossing(slotOut),0,"tall vertical slots zero self-crossings");
  }
  // Adversarial nest() layouts: shuffled 1D vertical column + subnormal tiny-Y span (flatBands Infinity/NaN guard).
  {
    const col=[];
    let seed=0x9e3779b9;
    const idxs=Array.from({length:200},(_,i)=>i);
    for(let i=idxs.length-1;i>0;i--){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const j=seed%(i+1);[idxs[i],idxs[j]]=[idxs[j],idxs[i]];}
    for(const i of idxs){
      const y=i*20;
      col.push({ring:flatRect(0,y,16,y+16,false),area:256});
      col.push({ring:flatRect(4,y+4,12,y+12,true),area:-64});
    }
    const gotCol=V.nest(col.map(c=>({ring:c.ring,area:c.area})));
    assert.equal(gotCol.length,200,"1D vertical column outer count");
    assert.ok(gotCol.every(o=>o.holes.length===1),"1D vertical column every outer gets its hole");
    assert.deepEqual(gotCol,naiveNest(col),"1D vertical column nest() matches naive oracle");
  }
  {
    const n=100,tinyOuter=new Float64Array(2*n);
    for(let i=0;i<n;i++){const a=2*Math.PI*i/n;tinyOuter[2*i]=100+50*Math.cos(a);tinyOuter[2*i+1]=1e-310*(1+Math.sin(a));}
    const tinyRaw=[{ring:tinyOuter,area:1e-290}];
    for(let k=0;k<5;k++)tinyRaw.push({ring:flatRect(95+k,0.5e-310,96+k,1.5e-310,true),area:-1e-310});
    const tinyGot=V.nest(tinyRaw.map(c=>({ring:c.ring,area:c.area})));
    assert.equal(tinyGot.length,1,"subnormal tiny-Y outer count");
    assert.equal(tinyGot[0].holes.length,5,"subnormal tiny-Y flatBands keeps all holes");
  }
  // Concentric rings in nest() (coincident centroids split by area rank).
  {
    const conc=[];
    for(let i=0;i<200;i++){
      const s=(200-i)*5;
      conc.push({ring:flatRect(-s,-s,s,s,i%2===1),area:(i%2===1?-1:1)*4*s*s});
    }
    const gotConc=V.nest(conc.map(c=>({ring:c.ring,area:c.area})));
    assert.equal(gotConc.length,100,"concentric nest() outer count");
    assert.ok(gotConc.every(o=>o.holes.length===1),"concentric nest() every outer gets its hole");
    assert.deepEqual(gotConc,naiveNest(conc),"concentric nest() matches naive oracle");
  }
  // Regression (Round 2): bridge() hitting a vertex with prior bridges must pick the copy whose
  // interior cone contains M; wrong copy creates twisted/overlapping wedges that corrupt triangulation area.
  {
    const diamond=(cx,cy,r)=>[[cx+r,cy],[cx,cy-r],[cx-r,cy],[cx,cy+r]];
    const pentOuter=[[0,0],[100,0],[105,50],[100,100],[0,100]];
    for(const [label,hs] of [
      ["lower first then mid",[diamond(90,65,3),diamond(80,50,3)]],
      ["upper+lower then mid",[diamond(90,35,3),diamond(88,65,3),diamond(80,50,3)]],
      ["lower+upper then mid",[diamond(90,65,3),diamond(88,35,3),diamond(80,50,3)]],
      ["7-hole shared-vertex fan",[diamond(90,50,3),diamond(80,35,3),diamond(80,65,3),diamond(70,50,3),diamond(60,40,3),diamond(60,60,3),diamond(50,50,3)]],
    ]){
      const ring=V.bridge({outer:pentOuter,holes:hs});
      const expA=V.area(pentOuter)-hs.reduce((s,h)=>s+Math.abs(V.area(h)),0);
      near(V.area(ring),expA,1e-9,label+" ring area");
      assert.equal(G.selfCrossing(ring),0,label+" zero self-crossings");
      const tris=G.triangulateRing(ring,undefined,"paint");
      let triArea=0;
      for(const [a,b,c] of tris)triArea+=Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))/2;
      near(triArea,expA,1e-9,label+" triangulated area matches exact area (no twisted bridge)");
    }
  }
  // Regression (Round 2): rasterPolygons must not throw RangeError on >130k edges (spread overflow).
  {
    const bigN=140000,poly=new Array(bigN);
    for(let i=0;i<bigN;i++){const a=2*Math.PI*i/bigN;poly[i]=[8+6*Math.cos(a),8+6*Math.sin(a)];}
    const f=new Uint8Array(16*16);
    V.rasterPolygons(f,16,16,[poly],{scale:1,ox:0,oy:0});
    assert.equal(f[8*16+8],255,"large-edge rasterPolygons fills centre without stack overflow");
    assert.equal(f[0],0,"large-edge rasterPolygons leaves corner clear");
  }
}

// ---- Smoothing and speckle removal ------------------------------------------
{
  const noisy=image(120,120,(x,y)=>(x>20&&x<100&&y>20&&y<100)||((x|0)%17===3&&(y|0)%19===5));
  const raw=V.trace(noisy,{tolerance:.3});
  const clean=V.trace(noisy,{tolerance:.3,turdSize:4});
  assert.ok(raw.polygons.length>1);assert.equal(clean.polygons.length,1,"specks removed");
  const smooth=V.trace(noisy,{tolerance:.3,turdSize:4,smoothing:3});
  assert.equal(smooth.polygons.length,1);
  near(totalArea(smooth),80*80,.03,"smoothed square area");
}

// ---- Colour layers ----------------------------------------------------------
{
  const w=160,h=100,data=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const k=4*(y*w+x),c=x>=20&&x<70&&y>=20&&y<80?[220,30,30]:x>=90&&x<140&&y>=20&&y<80?[20,40,200]:[250,250,250];
    data[k]=c[0];data[k+1]=c[1];data[k+2]=c[2];data[k+3]=255;
  }
  const t=V.trace({width:w,height:h,data},{mode:"color",colors:3,tolerance:.2});
  assert.equal(t.layers.length,3);
  const bg=t.layers.filter(l=>l.background);assert.equal(bg.length,1);assert.equal(bg[0].hex,"#fafafa");
  const red=t.layers.find(l=>l.color[0]>200&&l.color[2]<60),blue=t.layers.find(l=>l.color[2]>180&&l.color[0]<100);
  assert.ok(red&&blue);near(totalArea({polygons:red.polygons}),50*60,.001,"red square");near(totalArea({polygons:blue.polygons}),50*60,.001,"blue square");
}

// ---- Minimum feature check ---------------------------------------------------
{
  // A 3 px line and a 20 px bar; radius 3 px flags only the thin line.
  const f=new Uint8Array(100*60);
  for(let y=10;y<13;y++)for(let x=10;x<90;x++)f[y*100+x]=1;
  for(let y=25;y<45;y++)for(let x=10;x<90;x++)f[y*100+x]=1;
  const r=V.features(f,100,60,3);
  assert.equal(r.thinCount,240,"thin line flagged");
  assert.ok(r.gapCount===0,"no narrow gaps (12 px apart): "+r.gapCount);
  const g=V.features(f,100,60,7);assert.ok(g.gapCount>0,"12 px gap below 14 px flagged");
}

// ---- Stroke raster ----------------------------------------------------------
{
  const f=new Uint8Array(200*100);
  V.rasterStrokes(f,200,100,[{points:[[2,5],[18,5]],width:2}],{scale:10,ox:0,oy:0});
  const t=V.traceField(f,200,100,127.5,{tolerance:.1});
  near(totalArea(t)/100,16*2+Math.PI,.01,"capsule area");
}

// ---- Logo Creator pipeline: scale, layers, mirroring, grouping, checks ------
{
  // Annulus (R 80, r 45 px) plus a 1 px hairline.
  const img=image(240,200,(x,y)=>{const d=(x-100)**2+(y-100)**2;return (d<=80*80&&d>=45*45)||(x>=200&&x<201&&y>=40&&y<160);},4);
  const r=L.process(img,{width:24,minFeature:.15,tolerance:.3});
  // Ink spans x 20..201 = 181 px -> 24 mm, so the hairline is 0.13 mm.
  near(r.scale[0],24/181,.001,"mm per pixel");near(r.size[0],24,1e-9,"target width");
  assert.equal(r.trace.polygons.length,2);
  assert.ok(r.thinCount>0&&r.warnings.some(w=>/thinner than 0.15 mm/.test(w)),"hairline flagged: "+r.warnings.join("|"));
  const top=L.build(r,{layer:"Top+mask",groupId:"g1"});
  assert.equal(top.items.length,4,"copper and mask opening for each polygon");
  assert.deepEqual([...new Set(top.items.map(i=>i.layer))],["Top","Top mask"]);
  assert.ok(top.items.every(i=>i.groupId==="g1"&&i.kind==="graphic"&&i.fill&&i.closed&&i.width===0));
  const annulus=top.items.find(i=>i.points.length>20);
  near(Math.abs(V.area(annulus.points)),Math.PI*(80*80-45*45)*r.scale[0]**2,.01,"annulus area in mm²");
  // Centred on the origin; bottom layers mirror automatically.
  const xsTop=top.items.flatMap(i=>i.points.map(p=>p[0])),bot=L.build(r,{layer:"Bottom silk",groupId:"g2"});
  near(Math.max(...xsTop),12,.01,"centred right edge");
  const xsBot=bot.items.flatMap(i=>i.points.map(p=>p[0]));near(Math.min(...xsBot),-12,.01,"mirrored");
  assert.ok(bot.items.every(i=>V.area(i.points)>0),"mirrored rings keep their orientation");
  // Removing thin features drops the hairline.
  const clean=L.process(img,{width:24,minFeature:.15,tolerance:.3,enforce:true});
  assert.equal(clean.trace.polygons.length,1);
  // Model validation accepts the grouped graphics.
  const p=Waffle.project("Logo",[]),pcb=p.documents.find(d=>d.kind==="pcb");pcb.items.push(...top.items);Waffle.validate(p);
}

// ---- Place > Waffle icon: the bundled marks ----------------------------------
{
  const extent=items=>[0,1].map(k=>{const v=items.flatMap(i=>i.points.map(p=>p[k]));return [Math.min(...v),Math.max(...v)];});
  const placed=action=>{let out;L.workflows[action].open({place:items=>{out=items;}});return out;};
  for(const [action,layers,w,h] of [["waffle-icon",["Silk"],5.7,5],["waffle-typemark",["Silk"],13.2,3],["waffle-lockup",["Silk"],24,5],["waffle-icon-copper",["Top","Top mask"],9.1,8]]){
    const items=placed(action),[x,y]=extent(items);
    assert.deepEqual([...new Set(items.map(i=>i.layer))],layers,action+" layers");
    near(x[1]-x[0],w,.01,action+" width");near(y[1]-y[0],h,.01,action+" height");
    assert.ok(Math.abs(x[0]+x[1])<.02&&Math.abs(y[0]+y[1])<.02,action+" is centred on the cursor");
    assert.equal(new Set(items.map(i=>i.groupId)).size,1,action+" moves as one");
    assert.notEqual(placed(action)[0].groupId,items[0].groupId,"each placement is its own group");
    // Every stroke survives a 0.15 mm pen, and only corner slivers of the gaps fill in.
    const px=50,W=Math.ceil(w*px)+20,H=Math.ceil(h*px)+20,mask=new Uint8Array(W*H);
    for(const {points} of items.filter(i=>i.layer===layers[0]))for(let r=0;r<H;r++){
      const yy=(r+.5-H/2)/px,hits=[];
      points.forEach((a,i)=>{const b=points[(i+1)%points.length];if(a[1]<=yy!==b[1]<=yy)hits.push(a[0]+(yy-a[1])*(b[0]-a[0])/(b[1]-a[1]));});
      hits.sort((a,b)=>a-b);
      for(let i=0;i+1<hits.length;i+=2)for(let c=Math.ceil(hits[i]*px+W/2-.5);c<=hits[i+1]*px+W/2-.5;c++)mask[r*W+c]=1;
    }
    const ink=mask.reduce((s,v)=>s+v,0),f=V.features(mask,W,H,.15*px/2-.5);
    assert.ok(ink>0&&f.thinCount<.005*ink,action+" ink too thin for silkscreen: "+f.thinCount+" of "+ink);
    assert.ok(f.gapCount<.01*ink,action+" gaps too narrow for silkscreen: "+f.gapCount+" of "+ink);
    const p=Waffle.project("Marks",[]),pcb=p.documents.find(d=>d.kind==="pcb");pcb.items.push(...items);Waffle.validate(p);
  }
}

// ---- Benchmark: 2000 x 2000 --------------------------------------------------
{
  const w=2000,h=2000,data=new Uint8ClampedArray(w*h*4);
  // Concentric rings and a grid of dots: many contours plus large shapes.
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const d=Math.hypot(x-1000,y-1000),ring=Math.floor(d/60)%2===0&&d<900,dot=((x%50)-25)**2+((y%50)-25)**2<64&&d>=900;
    const k=4*(y*w+x),v=ring||dot?0:255;data[k]=data[k+1]=data[k+2]=v;data[k+3]=255;
  }
  const img={width:w,height:h,data};
  V.trace({width:200,height:200,data:data.subarray(0,200*200*4)},{});
  const t0=now(),r=V.trace(img,{tolerance:.5,turdSize:4});const t1=now();
  const t2=now(),rs=V.trace(img,{tolerance:.5,turdSize:4,smoothing:2});const t3=now();
  console.log("vectorize 2000x2000: "+(t1-t0).toFixed(0)+" ms, "+r.stats.polygons+" polygons, "+r.stats.rings+" rings, "+r.stats.vertices+" vertices; smoothed "+(t3-t2).toFixed(0)+" ms");
  assert.ok(r.stats.rings>500);
  assert.ok(t1-t0<2500,"trace time "+(t1-t0));
}
console.log("vectorize tests passed");
