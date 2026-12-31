"use strict";
// Board shape geometry: chaining, flattening tolerance, exact area/bounds,
// parametric rectangles, wizard presets, vertex edits and origin.
const assert=require("node:assert/strict");
for(const m of ["model","board-shape","board-shape-editing","board-shape-sources"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const S=WaffleBoardShape,A=Waffle;
const close=(a,b,eps=1e-6,m)=>assert.ok(Math.abs(a-b)<=eps,(m?m+": ":"")+a+" differs from "+b);
const D=Math.PI/180;

// Seeded shuffle so failures reproduce.
let seed=12345;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
const shuffle=a=>{for(let i=a.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;};

// Exact area of a rounded rectangle: w*h - (4 - pi) r^2.
{
  const w=60,h=40,r=5,c={style:"radius",size:r};
  const s=S.rect({x:10,y:50,width:w,height:h,corners:{bl:c,br:c,tr:c,tl:c}});
  close(S.area(s),w*h-(4-Math.PI)*r*r,1e-9,"rounded rect area");
  close(S.perimeter(s),2*(w+h)-8*r+2*Math.PI*r,1e-9,"rounded rect perimeter");
  assert.deepEqual(S.bounds(s).map(v=>+v.toFixed(9)),[10,10,70,50]);
  assert.equal(S.contains(s,[11,11]),false,"rounded corner excludes the corner point");
  assert.equal(S.contains(s,[40,30]),true);
  assert.equal(S.contains(s,[15,15]),true,"inside near the arc");
  // Analysis round-trips the parameters.
  const p=S.analyze(s);
  assert.deepEqual(p,{x:10,y:50,width:60,height:40,corners:{bl:c,br:c,tr:c,tl:c}});
  // Mixed corners.
  const m=S.rect({x:0,y:0,width:30,height:20,corners:{bl:{style:"chamfer",size:2},tr:{style:"radius",size:3}}});
  close(S.area(m),600-2-(4-Math.PI)*9/4,1e-9,"mixed corners area");
  assert.deepEqual(S.analyze(m).corners,{bl:{style:"chamfer",size:2},br:{style:"sharp",size:0},tr:{style:"radius",size:3},tl:{style:"sharp",size:0}});
}

// Flatten tolerance: every chord deviates at most 0.005 mm from its arc.
{
  for(const r of [.3,2,25,400]){
    const s=S.circle(2*r,[1,2]),f=S.flatten(s,.005).outline;
    let worst=0;
    for(let i=0;i<f.length;i++){
      const a=f[i],b=f[(i+1)%f.length],m=[(a[0]+b[0])/2,(a[1]+b[1])/2];
      worst=Math.max(worst,r-Math.hypot(m[0]-1,m[1]-2));
      close(Math.hypot(a[0]-1,a[1]-2),r,2e-6,"vertex on circle");
    }
    assert.ok(worst<=.005+1e-6,"chord error "+worst+" at r="+r);
    assert.ok(worst>.0015||r<1,"not grossly over-tessellated at r="+r+" ("+worst+")");
    close(S.area(s),Math.PI*r*r,1e-9,"circle area");
  }
}

// Chaining: shuffled, reversed segments of a rounded board with a slot cutout,
// expressed as polylines like imported tracks and arcs, with one gap.
{
  const c={style:"radius",size:4},outer=S.rect({x:0,y:0,width:50,height:30,corners:{bl:c,br:c,tr:c,tl:c}});
  const slot=S.rect({x:20,y:-10,width:10,height:4,corners:{bl:{style:"radius",size:2},br:{style:"radius",size:2},tr:{style:"radius",size:2},tl:{style:"radius",size:2}}});
  const items=[];let n=0;
  // Arcs as 6 degree tessellated polylines (as pcb-import produces), lines as two-point tracks.
  const add=(g,flip)=>{
    let pts=g.kind==="arc"?(()=>{const w=S.sweep(g),k=Math.max(2,Math.ceil(Math.abs(w)/6));return Array.from({length:k+1},(_,i)=>S.pointAt(g.c,g.r,g.start+w*i/k));})():[g.a,g.b];
    if(flip)pts=pts.slice().reverse();
    // 3 um endpoint noise, within the 10 um tolerance.
    pts=pts.map((p,i)=>i===0||i===pts.length-1?[p[0]+.003*(rnd()-.5),p[1]+.003*(rnd()-.5)]:p);
    items.push({id:"g"+(++n),kind:n%2?"graphic":"track",layer:"Mechanical 1",width:.1,points:pts});
  };
  for(const g of [...outer.contour,...slot.contour])add(g,rnd()<.5);
  shuffle(items);
  const doc=A.sheet("pcb","B");doc.items=items;
  const ids=items.map(i=>i.id);
  const r=S.fromItems(doc,ids);
  assert.equal(r.loops,2);assert.equal(r.gaps.length,0);
  assert.ok(r.shape);assert.equal(r.shape.cutouts.length,1);
  close(S.area(r.shape),S.area(outer)-S.area(slot),.01,"chained area");
  // Arcs were recognised rather than kept as chords.
  assert.equal(r.shape.contour.filter(g=>g.kind==="arc").length,4,"outer arcs recognised");
  assert.equal(r.shape.cutouts[0].filter(g=>g.kind==="arc").length,4,"slot corner arcs recognised");
  // Lines that leave their arc by more than two outlines may differ are the shape itself, from selected objects or a board without one.
  const gon=Array.from({length:18},(_,i)=>[20*Math.cos(i*Math.PI/9),20*Math.sin(i*Math.PI/9)]);
  for(const s of [S.current({outline:gon},{fitArcs:true}),S.fromItems({items:[{id:"p",kind:"graphic",layer:"Mechanical 1",closed:true,points:gon}]},["p"]).shape])
    assert.deepEqual(s.contour.map(g=>g.kind),Array(18).fill("line"));
  // Outer is counter-clockwise on screen (negative model area), cutouts clockwise.
  assert.ok(S.signedArea(r.shape.contour)<0);assert.ok(S.signedArea(r.shape.cutouts[0])>0);
  // Remove one straight edge: one gap with a location, no closed outer loop.
  const edge=items.find(i=>i.points.length===2&&Math.abs(i.points[0][1]-i.points[1][1])<.01&&Math.abs(i.points[0][1])<.01);
  const r2=S.fromItems(doc,ids.filter(id=>id!==edge.id));
  assert.equal(r2.loops,1,"only the slot closes");
  assert.equal(r2.gaps.length,1);
  close(r2.gaps[0].distance,42,.01,"gap length");
  close(r2.gaps[0].at[0],25,.01);close(r2.gaps[0].at[1],0,.01);
  assert.equal(r2.gaps[0].ids.length,2);
  // The slot is the only closed loop, but the open outline reaches beyond it: no board.
  assert.equal(r2.shape,null);assert.ok(r2.warnings.some(w=>/does not close/.test(w)));assert.equal(r2.openSegments.length,1);
  const r3=S.fromItems(doc,ids.filter(id=>id!==edge.id),{closeGaps:50});
  assert.equal(r3.bridged,1);assert.equal(r3.shape.cutouts.length,1);
  close(S.area(r3.shape),S.area(outer)-S.area(slot),.01,"bridged area");
  // The same outline selected on two layers (and drawn reversed) chains once.
  const twice=A.sheet("pcb","T");twice.items=[...items,...items.map(i=>({...i,id:i.id+"b",layer:"Keep-Out",points:i.points.slice().reverse()}))];
  const r5=S.fromItems(twice,twice.items.map(i=>i.id));
  assert.equal(r5.loops,2);close(S.area(r5.shape),S.area(outer)-S.area(slot),.01,"duplicates ignored");
  assert.ok(r5.warnings.some(w=>/duplicate/.test(w)));
  // Tolerance below the endpoint noise breaks the chain.
  const r4=S.fromItems(doc,ids,{tolerance:.0001});
  assert.ok(r4.gaps.length>0);
  // Applying stores the exact shape and a flattened outline.
  const d2=A.sheet("pcb","C");S.apply(d2,r.shape,"primitives");
  assert.equal(S.current(d2),d2.boardShape);assert.equal(S.holes(d2).length,1);
  assert.ok(A.validOutline(d2.outline));
  // Editing doc.outline elsewhere makes the stored shape stale.
  d2.outline=[[0,0],[10,0],[10,10]];
  assert.notEqual(S.current(d2),d2.boardShape);assert.equal(S.holes(d2).length,0);
}

// Closed region and polygon pour outlines.
{
  const doc=A.sheet("pcb","R");
  doc.items.push({id:"r",kind:"graphic",closed:true,fill:true,layer:"Mechanical 1",width:0,points:[[0,0],[20,0],[20,-10],[0,-10]]});
  const r=S.fromItems(doc,["r"]);close(S.area(r.shape),200,1e-9);
  assert.deepEqual(S.analyze(r.shape),{x:0,y:0,width:20,height:10,corners:{bl:{style:"sharp",size:0},br:{style:"sharp",size:0},tr:{style:"sharp",size:0},tl:{style:"sharp",size:0}}});
}

// Component courtyard and body.
{
  const defs=new Map([["fp",{id:"fp",name:"Module",footprint:{pads:[{x:0,y:0,w:1,h:1,number:"1"}],shapes:[
    {kind:"path",layer:"Mechanical 15",closed:true,points:[[-10,-5],[10,-5],[10,5],[-10,5]]},
    {kind:"path",layer:"Mechanical 13",closed:true,points:[[-8,-4],[8,-4],[8,4],[-8,4]]}]}}]]);
  const doc=A.sheet("pcb","C");doc.items.push({id:"u1",kind:"part",def:"fp",x:50,y:20,angle:90,ref:"U1",value:"M"});
  const c=S.fromComponent(doc,defs,"u1");assert.equal(c.from,"courtyard");close(S.area(c.shape),200,1e-9);
  const b=S.bounds(c.shape);close(b[2]-b[0],10,1e-9,"rotated width");
  const body=S.fromComponent(doc,defs,"u1",{from:"body"});close(S.area(body.shape),128,1e-9);
}

// Dimension edits keep cutouts and move with the board.
{
  const c={style:"radius",size:3};
  let s=S.rect({x:0,y:0,width:40,height:30,corners:{bl:c,br:c,tr:c,tl:c}});
  s=S.addCutout(s,S.circle(4,[20,-15]).contour);
  const r=S.resize(s,{width:60,height:35,corners:{bl:{style:"chamfer",size:1},br:c,tr:c,tl:c}});
  close(S.area(r),60*35-3*(4-Math.PI)*9/4-.5-Math.PI*4,1e-9,"resized area");
  assert.equal(r.cutouts.length,1);
  const moved=S.resize(r,{x:5,y:7});assert.deepEqual(S.bounds(moved).map(v=>+v.toFixed(6)),[5,-28,65,7]);
  close(S.contourBounds(moved.cutouts[0])[0],23,1e-9,"cutout moved with the board");
  // Non-rectangular boards scale.
  const tri={version:1,contour:[S.line([0,0],[10,0]),S.line([10,0],[0,-10]),S.line([0,-10],[0,0])],cutouts:[]};
  close(S.area(S.resize(tri,{width:20})),100,1e-9);
  assert.throws(()=>S.resize(tri,{corners:{bl:{style:"radius",size:1}}}),/rectangular/);
}

// Dimension edits keep a cutout's material island, on rectangular and scaled boards alike.
{
  const sq=(x0,y0,x1,y1)=>S.orient(S.fromPolygon([[x0,y0],[x1,y0],[x1,y1],[x0,y1]]).contour,false);
  const islands=s=>[...S.profileCutouts(s)].map(r=>r.cutouts.length);
  for(const base of [S.rect({x:0,y:40,width:50,height:40}),S.fromPolygon([[0,40],[50,40],[50,0],[25,-5],[0,0]])]){
    const hole=sq(10,10,20,20),s={...base,cutouts:[hole],cutoutRegions:{0:{version:1,contour:hole,cutouts:[sq(13,13,17,17)],sig:S.signature(S.flattenContour(hole))}}};
    assert.deepEqual(islands(s),[1]);
    assert.deepEqual(islands(S.resize(s,{width:60})),[1],"a width change keeps the island");
    assert.deepEqual(islands(S.resize(s,{height:30})),[1],"a height change keeps the island");
    const moved=S.resize(s,{x:5});
    assert.deepEqual(islands(moved),[1],"a move keeps the island");
    close(S.contourBounds([...S.profileCutouts(moved)][0].cutouts[0])[0],18,1e-9,"the island moves with the board");
  }
}

// Wizard presets.
{
  const hat=S.wizard({type:"preset",preset:"rpi-hat",x:0,y:0});
  close(S.area(hat.shape),65*56.5-(4-Math.PI)*9,1e-9,"HAT area");
  assert.equal(hat.holes.length,4);assert.deepEqual(hat.holes[0],{x:3.5,y:-3.5,d:2.75});
  const m2=S.wizard({type:"preset",preset:"m2-2280"});
  close(S.area(m2.shape),22*80-Math.PI*1.75*1.75/2,1e-9,"M.2 notch area");
  const circ=S.wizard({type:"circle",diameter:50,holes:true,holeInset:5,holeCount:3});
  close(S.area(circ.shape),Math.PI*625,1e-9);assert.equal(circ.holes.length,3);
  const pads=S.holeItems(hat.holes);assert.equal(pads[0].plated,false);assert.equal(pads[0].drill,2.75);
  const plated=S.holeItems(hat.holes,{pad:5});assert.equal(plated[0].w,5);assert.equal(plated[0].plated,undefined);
  for(const p of S.PRESETS){const w=S.wizard({type:"preset",preset:p.id});assert.ok(S.area(w.shape)>0,p.id);S.validate(w.shape);}
}

// Vertex editing.
{
  let s=S.rect({x:0,y:0,width:10,height:10});
  s=S.moveVertex(s,{contour:-1,index:2},[12,-12]);
  close(S.area(s),100+10+10,1e-9,"moved vertex");
  s=S.insertVertex(s,{contour:-1,index:0},[5,0]);assert.equal(s.contour.length,5);
  s=S.moveVertex(s,{contour:-1,index:1},[5,2]);close(S.area(s),120+10,1e-9,"inserted vertex moved");
  s=S.deleteVertex(s,{contour:-1,index:1});close(S.area(s),120,1e-9,"deleted vertex");
  // Bottom edge becomes a semicircle bulging down (outside).
  const a=S.convertToArc(s,{contour:-1,index:0},{through:[5,5]});
  close(S.area(a),120+Math.PI*25/2,1e-9,"edge to semicircle");
  const back=S.convertToLine(a,{contour:-1,index:0});close(S.area(back),120,1e-9);
  // Moving an arc's end keeps its bulge.
  const m=S.moveVertex(a,{contour:-1,index:1},[20,0]);
  close(S.bulgeOf(m.contour[0]),S.bulgeOf(a.contour[0]),1e-9,"bulge kept");
  assert.equal(S.vertices(a).length,8);
  assert.throws(()=>S.deleteVertex(S.fromPolygon([[0,0],[1,0],[0,1]]),{contour:-1,index:0}),/three vertices/);
}

// Corner fillets and chamfers on any outline (roundCorners, shared corner math with the panel's fillets).
{
  const closed=c=>c.every((g,i)=>{const e=S.tail(g),h=S.head(c[(i+1)%c.length]);return Math.hypot(e[0]-h[0],e[1]-h[1])<1e-6;});
  // L-shaped board: five convex corners and one concave corner at (20,-20).
  const L=S.normalize(S.fromPolygon([[0,0],[40,0],[40,-20],[20,-20],[20,-40],[0,-40]]));
  close(S.area(L),1200,1e-9,"L area");
  const r=S.roundCorners(L,"all",{style:"radius",size:3});
  assert.equal(r.applied.length,6);assert.deepEqual(r.skipped,[]);
  const c=r.shape.contour,arcs=c.filter(g=>g.kind==="arc");
  assert.equal(c.length,12);assert.ok(closed(c),"filleted contour stays closed");
  assert.ok(arcs.every(g=>Math.abs(g.r-3)<1e-9&&Math.abs(Math.abs(S.sweep(g))-90)<1e-6),"every fillet is a 90 degree arc of radius 3");
  const inside=arcs.filter(g=>S.contains(r.shape,g.c));
  assert.equal(inside.length,5,"convex fillets centre inside the board");
  const concave=arcs.find(g=>!S.contains(r.shape,g.c));
  close(concave.c[0],23,1e-9);close(concave.c[1],-23,1e-9);
  assert.ok(inside.every(g=>g.ccw)&&!concave.ccw,"the concave fillet turns the other way");
  close(S.area(r.shape),1200-4*(1-Math.PI/4)*9,1e-9,"five corners cut, one filled");
  const doc={outline:[]};S.apply(doc,r.shape);assert.ok(S.fresh(doc),"the result applies as a board shape");
  // Chamfer: each 90 degree corner moves a 2 x 2 / 2 triangle.
  const ch=S.roundCorners(L,"all",{style:"chamfer",size:2}).shape;
  assert.ok(ch.contour.every(g=>g.kind==="line")&&ch.contour.length===12&&closed(ch.contour));
  close(S.area(ch),1200-5*2+2,1e-9,"chamfered L");
  // Short edges: neighbours share the edge, a lone corner may take all of it.
  const bar=S.normalize(S.fromPolygon([[0,0],[30,0],[30,-4],[0,-4]]));
  const both=S.roundCorners(bar,"all",{style:"radius",size:5}).shape;
  assert.equal(both.contour.length,6,"the short edges are used up");assert.ok(closed(both.contour));
  assert.ok(both.contour.filter(g=>g.kind==="arc").every(g=>Math.abs(g.r-2)<1e-9),"each corner gets half the 4 mm edge");
  const k=bar.contour.findIndex(g=>Math.abs(g.a[0]-30)<1e-9&&Math.abs(g.a[1])<1e-9);
  const one=S.roundCorners(bar,[{contour:-1,index:k}],{style:"radius",size:5}).shape;
  assert.ok(one.contour.some(g=>g.kind==="arc"&&Math.abs(g.r-4)<1e-9),"a lone corner takes the whole short edge");
  // An outline with an arc: the arc's non-tangent ends are refused, smooth joints skipped, the rest cut.
  const bump=S.convertToArc(S.normalize(S.fromPolygon([[0,0],[10,0],[10,-10],[0,-10]])),{contour:-1,index:0},{bulge:.3});
  const b=S.roundCorners(bump,"all",{style:"radius",size:1});
  assert.equal(b.applied.length,2);assert.equal(b.skipped.length,2);assert.ok(b.skipped.every(s=>/two straight edges/.test(s.reason)));
  assert.ok(closed(b.shape.contour));
  assert.throws(()=>S.roundCorner(bump,{contour:-1,index:0},{style:"radius",size:1}),/two straight edges/);
  const rounded=S.rect({x:0,y:0,width:20,height:10,corners:{bl:{style:"radius",size:2},br:{style:"radius",size:2},tr:{style:"radius",size:2},tl:{style:"radius",size:2}}});
  const smooth=S.roundCorners(rounded,"all",{style:"chamfer",size:1});
  assert.equal(smooth.applied.length,0);assert.equal(smooth.skipped.length,8);assert.ok(smooth.skipped.every(s=>/already smooth/.test(s.reason)));
  assert.equal(smooth.shape,rounded,"nothing to cut leaves the shape as it is");
  // A cutout: its corners are concave for the board, so the fillets add material.
  const holed=S.addCutout(L,S.fromPolygon([[5,-5],[12,-5],[12,-12],[5,-12]]).contour);
  const h=S.roundCorners(holed,{contour:0},{style:"radius",size:1});
  assert.deepEqual(h.applied.map(x=>x.contour),[0,0,0,0]);assert.equal(h.shape.contour,holed.contour,"the outline is untouched");
  close(S.area(h.shape),S.area(holed)+4*(1-Math.PI/4),1e-9,"cutout fillets");
  assert.ok(h.shape.cutouts[0].filter(g=>g.kind==="arc").every(g=>!S.contains(h.shape,g.c)),"cutout fillets centre in the hole");
  // Sharp has no history to restore; bad input throws.
  assert.equal(S.roundCorners(r.shape,"all",{style:"sharp"}).shape,r.shape);
  assert.throws(()=>S.roundCorners(L,"all",{style:"radius",size:0}),/above zero/);
  assert.throws(()=>S.roundCorners(L,[{contour:-1,index:9}],{style:"radius",size:1}),/No such vertex/);
  // Dimensions: a rectangle stays parametric; other outlines round through roundCorners.
  const rr=S.rect({x:0,y:0,width:30,height:20}),all={style:"radius",size:2};
  assert.deepEqual(S.resize(rr,{corners:{all}}).contour,S.resize(rr,{corners:{bl:all,br:all,tr:all,tl:all}}).contour);
  assert.deepEqual(S.analyze(S.resize(rr,{corners:{all}})).corners.tr,all);
  close(S.area(S.resize(L,{corners:{all:{style:"chamfer",size:2}}})),1192,1e-9,"L chamfered through resize");
  close(S.area(S.resize(L,{width:80,corners:[{ref:"all",style:"chamfer",size:2}]})),2400-8,1e-9,"scaled first, then chamfered");
  // The result stays simple: a fillet that would cross the far wall of a 1 mm channel, or run through a cutout, or leave
  // a cutout outside the board, is made as large as still fits (reduced) and the shape never crosses itself.
  const bent=S.normalize(S.fromPolygon([[0,0],[40,0],[40,-40],[0,-40],[0,-11],[29,-11],[29,-30],[30,-30],[30,-10],[0,-10]]));
  const vk=(s,p,ci=-1)=>[s.contour,...s.cutouts][ci+1].findIndex(g=>Math.hypot(S.head(g)[0]-p[0],S.head(g)[1]-p[1])<1e-9);
  assert.equal(S.crossingProblem(bent),null);assert.deepEqual(S.misplacedCutouts(bent),[]);
  const bow={version:1,contour:S.fromPolygon([[0,0],[10,-10],[10,0],[0,-10]]).contour,cutouts:[]};
  assert.match(S.crossingProblem(bow),/outline would cross or touch itself/);
  for(const [name,shape,p] of [["channel",bent,[30,-10]],["cutout",S.addCutout(L,S.fromPolygon([[36,-1],[38.5,-1],[38.5,-3],[36,-3]]).contour),[40,0]],
    ["island",S.addCutout(L,S.fromPolygon([[39.2,-.5],[39.5,-.5],[39.5,-.8],[39.2,-.8]]).contour),[40,0]]]){
    const k=vk(shape,p),one=S.roundCorners(shape,{contour:-1,index:k},{style:"radius",size:8});
    assert.deepEqual(one.applied,[{contour:-1,index:k}],name);assert.equal(one.reduced.length,1,name);
    assert.ok(one.reduced[0].size<8&&one.reduced[0].size>.05&&/cross|cutout/.test(one.reduced[0].reason),name+": "+JSON.stringify(one.reduced));
    assert.equal(S.crossingProblem(one.shape),null,name);assert.deepEqual(S.misplacedCutouts(one.shape),[],name);
    const all=S.roundCorners(shape,"all",{style:"radius",size:8});assert.equal(S.crossingProblem(all.shape),null,name+" all");assert.deepEqual(S.misplacedCutouts(all.shape),[],name+" all");
    assert.doesNotThrow(()=>S.roundCorner(shape,{contour:-1,index:k},{style:"chamfer",size:8}),name);
  }
  // Refs name the shape as given, also in a list; roundCornersEach applies requests in order against the given vertices.
  const pair=S.roundCorners(L,[{contour:-1,index:0},{contour:-1,index:2}],{style:"chamfer",size:2});
  assert.deepEqual(pair.applied,[{contour:-1,index:0},{contour:-1,index:2}]);
  for(const i of [0,2]){const p=S.head(L.contour[i]);assert.ok(!pair.shape.contour.some(g=>Math.hypot(S.head(g)[0]-p[0],S.head(g)[1]-p[1])<1e-9),"vertex "+i+" is cut");}
  const each=S.roundCornersEach(L,[{ref:{contour:-1,index:0},style:"chamfer",size:2},{ref:{contour:-1,index:2},style:"radius",size:2},{ref:{contour:-1,index:0},style:"radius",size:1}]);
  assert.deepEqual(each.applied,[{contour:-1,index:0},{contour:-1,index:2}]);assert.match(each.skipped[0].reason,/earlier request/);
  assert.equal(each.shape.contour.filter(g=>g.kind==="arc").length,1);
  for(const i of [0,2]){const p=S.head(L.contour[i]);assert.ok(!each.shape.contour.some(g=>Math.hypot(S.head(g)[0]-p[0],S.head(g)[1]-p[1])<1e-9),"request "+i+" cut its own vertex");}
  // resize keeps cutout corners: by contour and with all.
  const byHole=S.resize(holed,{corners:[{ref:{contour:0},style:"radius",size:1}]});
  assert.equal(byHole.cutouts[0].filter(g=>g.kind==="arc").length,4);close(S.area(byHole),S.area(holed)+4*(1-Math.PI/4),1e-9,"resize cuts the cutout");
  const allHole=S.resize(holed,{corners:{all:{style:"radius",size:1}}});
  assert.equal(allHole.cutouts[0].filter(g=>g.kind==="arc").length,4);assert.equal(allHole.contour.filter(g=>g.kind==="arc").length,6);
  const rectHole=S.resize(S.addCutout(S.rect({x:0,y:0,width:30,height:20}),S.fromPolygon([[5,-5],[10,-5],[10,-10],[5,-10]]).contour),{corners:{all:{style:"radius",size:1}}});
  assert.equal(rectHole.cutouts[0].filter(g=>g.kind==="arc").length,4,"a rectangle's all reaches its cutouts");
  // A duplicate point does not block the real corner.
  const dup={version:1,contour:[S.line([0,0],[40,0]),S.line([40,0],[40,0]),S.line([40,0],[40,-20]),S.line([40,-20],[0,-20]),S.line([0,-20],[0,0])],cutouts:[]};
  const dr=S.roundCorners(dup,"all",{style:"radius",size:3});
  assert.equal(dr.applied.length,4);assert.deepEqual(dr.skipped,[]);close(S.area(dr.shape),800-4*(1-Math.PI/4)*9,1e-9,"duplicate point");
  assert.equal(dr.shape.contour.length,8);
  // The shared corner math: a 90 degree corner, fillet radius 1.
  const q=S.cornerCut([0,0],[10,0],[10,-10],1);
  assert.deepEqual([q.T1,q.T2,q.C].map(p=>p.map(v=>+v.toFixed(9))),[[9,0],[10,-1],[9,-1]]);assert.equal(q.r,1);
}

// Bulge arcs and three-point arcs.
{
  const g=S.fromBulge([1,0],[0,-1],Math.tan(Math.PI/8));
  close(g.r,1,1e-9);close(g.c[0],0,1e-9);close(g.c[1],0,1e-9);assert.equal(g.ccw,true);close(S.sweep(g),90,1e-9);
  const h=S.arcThrough([1,0],[Math.SQRT1_2,-Math.SQRT1_2],[0,-1]);close(S.sweep(h),90,1e-9);
}

// Origin: lower-left, centre and user coordinates with Y up.
{
  const doc=A.sheet("pcb","O");S.apply(doc,S.rect({x:10,y:40,width:30,height:20}));
  assert.deepEqual(S.originPoint(doc,"lower-left"),[10,40]);assert.deepEqual(S.originPoint(doc,"centre"),[25,30]);
  S.setOrigin(doc,[10,40]);assert.deepEqual(S.toUser(doc,[40,20]),[30,20]);assert.deepEqual(S.fromUser(doc,[30,20]),[40,20]);
  S.setOrigin(doc,null);assert.equal(doc.origin,undefined);assert.deepEqual(S.toUser(doc,[1,2]),[1,2]);
}

// Large chains stay fast: 20k segments in a single loop.
{
  const N=20000,pts=Array.from({length:N},(_,i)=>{const a=2*Math.PI*i/N;return [100*Math.cos(a)+50*Math.cos(7*a),100*Math.sin(a)];});
  const input=shuffle(pts.map((p,i)=>({seg:S.line(p,pts[(i+1)%N]),id:"s"+i})));
  const t=Date.now(),r=S.chain(input);const ms=Date.now()-t;
  // Near the cusps consecutive vertices sit closer than the tolerance and collapse.
  assert.equal(r.loops.length,1);assert.ok(r.loops[0].contour.length>N*.95);assert.equal(r.gaps.length,0);
  assert.ok(ms<2000,"chain 20k in "+ms+"ms");
}

// Strokes that do not meet: each loose end pairs with its closest other one, and only the ends near it are looked at.
{
  const N=1500,input=Array.from({length:N},(_,i)=>({seg:S.line([rnd()*100,rnd()*100],[rnd()*100,rnd()*100]),id:"s"+i}));
  const create=WaffleSpatial.create;let looked=0,r;
  WaffleSpatial={...WaffleSpatial,create:(...o)=>{const index=create(...o);return {...index,query:(...q)=>{const hits=index.query(...q);looked+=hits.length;return hits;}};}};
  try{r=S.chain(input);}finally{WaffleSpatial={...WaffleSpatial,create};}
  // The same pairing by looking at every end.
  const ends=r.open.flatMap(o=>o.ends),taken=new Set(),far=(i,j)=>Math.hypot(ends[i][0]-ends[j][0],ends[i][1]-ends[j][1]),closest=i=>{let best=-1;for(let j=0;j<ends.length;j++)if(j!==i&&!taken.has(j)&&(best<0||far(i,j)<far(i,best)))best=j;return best;},want=[];
  for(let i=0;i<ends.length;i++){if(taken.has(i))continue;const j=closest(i);if(j<0||closest(j)!==i)continue;taken.add(i);taken.add(j);want.push(far(i,j));}
  assert.ok(r.open.length>N-9);
  const got=r.gaps.filter(g=>g.to).map(g=>g.distance);want.sort((a,b)=>a-b);
  assert.equal(got.length,want.length);got.forEach((d,k)=>close(d,want[k],1e-4,"gap "+k));
  assert.ok(looked>0&&looked<200*N,"looked at "+looked+" ends of "+4*N*N);
}

// Validation rejects malformed shapes.
assert.throws(()=>S.validate({version:1,contour:[{kind:"arc",c:[0,0],r:-1,start:0,end:1,ccw:true}]}),/Invalid board shape/);
assert.throws(()=>S.validate({version:2,contour:[]}),/Invalid board shape/);

// A drag from one captured mark and a one-shot move share item translation.
{
  const paths=require("../support/app-source-paths.cjs");
  require(paths.appFile("edit-selection.js"));
  require(paths.appFile("undo-store.js"));
  const E=WaffleEditSelection,U=WaffleUndoStore, J = WaffleJournal;
  const outer=S.rect({x:0,y:16,width:30,height:16,corners:{tl:{style:"radius",size:6}}});
  const hole=S.rect({x:20,y:9,width:6,height:6});
  const points=S.flattenContour(outer.contour);
  const region={id:"region",kind:"graphic",layer:"Top",fill:true,closed:true,points,arc:{kind:"arc",c:[15,4],r:6},
    regionShape:{...outer,cutouts:[hole.contour],sig:S.signature(points)}};
  const part={id:"U1",kind:"part",ref:"U1",x:100,y:40};
  const bend={id:"bend",kind:"track",layer:"Top",width:.2,points:[[1,2],[8,2]],arc:{kind:"bend"}};
  assert.equal(S.regionOf(region),region.regionShape);
  const project=A.project("Authored move"),doc=project.documents[1];
  doc.items=[region,part,bend];
  const mark={points:region.points,arc:region.arc,shape:region.regionShape,bend:bend.points,bendArc:bend.arc};
  const shot=doc.items.map(item=>A.clone(item));
  for(const item of shot)A.moveItem(item,6,-3);
  const drag=E.translation(doc,new Map(),doc.items);
  drag.apply(6,-3);drag.apply(2,1);
  assert.deepEqual(bend.points[0],[3,3],"a later drag sample replaces the captured mark");
  drag.apply(0,0);
  assert.equal(region.points,mark.points);assert.equal(region.arc,mark.arc);assert.equal(region.regionShape,mark.shape);
  assert.equal(bend.points,mark.bend);assert.equal(bend.arc,mark.bendArc);
  assert.deepEqual([part.x,part.y],[100,40]);
  const before=JSON.stringify(doc.items),history=[],future=[],marked=U.mark(project);
  drag.apply(6,-3);
  assert.deepEqual(doc.items,shot);
  assert.equal(S.regionOf(region),region.regionShape);
  assert.equal(bend.arc,mark.bendArc);assert.deepEqual(region.arc.c,[21,1]);
  const vertex=hole.contour[0].a;
  assert.deepEqual(region.regionShape.cutouts[0][0].a,[vertex[0]+6,vertex[1]-3]);
  U.checkpoint(history,future,marked);J.record(project,{doc,items:drag.affected});
  assert.ok(U.jump(history,future,U.mark(project),-1));
  assert.equal(JSON.stringify(doc.items),before);
  const acc={kind:"track",points:[[1,2],[8,2]]};A.moveItem(acc,6,-3);A.moveItem(acc,0,0);
  assert.deepEqual(acc.points,[[7,-1],[14,-1]],"a one-shot move keeps its first delta");
}

// Cutout editing helpers: analyzeCircle, replaceCutout, removeCutout + cutoutRegions, cutoutProblem.
{
  const board=S.rect({x:0,y:40,width:60,height:40});
  const c1=S.circle(8,[15,20]).contour;
  const c1OneArc=[S.arc([15,20],4,0,0,false)];
  const r1=S.rect({x:30,y:30,width:10,height:8}).contour;
  const r2=S.rect({x:45,y:25,width:8,height:6}).contour;
  // analyzeCircle recognises 1-arc and 2-arc full circles (either winding) and rejects non-circles.
  assert.deepEqual(S.analyzeCircle(c1),{center:[15,20],r:4,diameter:8});
  assert.deepEqual(S.analyzeCircle(S.orient(c1,false)),{center:[15,20],r:4,diameter:8});
  assert.deepEqual(S.analyzeCircle(c1OneArc),{center:[15,20],r:4,diameter:8});
  assert.equal(S.analyzeCircle(r1),null,"rectangle is not a circle");
  assert.equal(S.analyzeCircle([S.arc([15,20],4,0,180,true)]),null,"half arc is not a full circle");
  assert.equal(S.analyzeCircle([S.arc([15,20],4,0,180,true),S.arc([16,20],4,180,0,true)]),null,"offset centers rejected");
  assert.equal(S.analyzeCircle([S.arc([15,20],4,0,180,true),S.arc([15,20],4,180,0,false)]),null,"opposite winding rejected");
  // replaceCutout orients CW, drops stale cutoutRegions[i], keeps other cutoutRegions.
  const dummyReg=c=>({version:1,contour:c,cutouts:[],sig:S.signature(S.flattenContour(c))});
  let s=S.addCutout(S.addCutout(board,r1),r2);
  s={...s,cutoutRegions:{0:dummyReg(s.cutouts[0]),1:dummyReg(s.cutouts[1])}};
  const replaced=S.replaceCutout(s,0,c1);
  assert.ok(S.signedArea(replaced.cutouts[0])>0,"replaceCutout orients CW");
  assert.equal(replaced.cutoutRegions[0],undefined,"replaced cutout drops its stale region");
  assert.ok(replaced.cutoutRegions[1],"other cutout region preserved");
  assert.throws(()=>S.replaceCutout(s,5,c1),/No such cutout/);
  // removeCutout shifts higher cutoutRegions indices and deletes empty cutoutRegions.
  const rm0=S.removeCutout(s,0);
  assert.equal(rm0.cutouts.length,1);
  assert.ok(rm0.cutoutRegions[0]&&!rm0.cutoutRegions[1],"cutoutRegions index shifted down");
  const rmLast=S.removeCutout(rm0,0);
  assert.equal(rmLast.cutouts.length,0);
  assert.equal(rmLast.cutoutRegions,undefined,"empty cutoutRegions deleted");
  // A cutout with an island keeps it: its corners are left as they are, and an edit of it is refused with the reason.
  const region={version:1,contour:r1,cutouts:[S.rect({x:33,y:27,width:3,height:2}).contour]},joined=S.addCutout(board,S.cutInContours(r1,region.cutouts));
  for(const shape of [joined,S.addCutout(board,r1)]){ // cut in to the island, and the void alone as older projects have it
    const held={...shape,cutoutRegions:{0:{...region,sig:S.signature(S.flattenContour(shape.cutouts[0]))}}},rounded=S.roundCorners(held,"all",{style:"radius",size:1});
    assert.equal(rounded.applied.length,4,"the corners of the board");
    assert.ok(rounded.skipped.length&&rounded.skipped.every(x=>/island/.test(x.reason)));
    assert.equal([...S.profileCutouts(rounded.shape)][0].cutouts.length,1,"the island is kept");
    assert.match(S.cutoutProblem(held,S.moveVertex(held,{contour:0,index:0},[29,31]).cutouts[0],0),/island/);
  }
  // Rounding a corner of an imported board over MCP keeps the islands too: welding moves an arc's end by up to 1e-6.
  require(require("../support/app-source-paths.cjs").appFile("sch-author.js"));
  for(let n=0,seed=7;n<400;n++){
    const next=()=>(seed=seed*16807%2147483647)/2147483647,x=30+next()*.01,y=25+next()*.01,c={style:"radius",size:1.27+next()};
    const outer=S.rect({x:x-10,y:y+10,width:20.123456,height:20.7,corners:{bl:c,br:c,tl:c,tr:c}}).contour,shape=S.addCutout(board,outer);
    shape.cutoutRegions={0:{version:1,contour:outer,cutouts:[S.circle(6,[x,y]).contour],sig:S.signature(S.flattenContour(shape.cutouts[0]))}};
    const outline=S.flattenContour(shape.contour),doc={id:"b",kind:"pcb",name:"b",items:[],outline,boardShape:{...shape,sig:S.signature(outline)}};
    WaffleSchAuthor.setBoardOutline({name:"p",documents:[doc],library:[],nets:[]},{board:"b",corners:[{style:"radius",size:1,at:[0,40]}]});
    assert.equal([...S.profileCutouts(S.fresh(doc))][0].cutouts.length,1,"board "+n+" keeps its island");
  }
  // cutoutProblem edge cases.
  assert.equal(S.cutoutProblem(board,r1),null,"valid cutout inside board");
  assert.match(S.cutoutProblem(board,[]),/no area/);
  assert.match(S.cutoutProblem(board,[S.line([10,10],[20,10]),S.line([20,10],[10,10])]),/no area/);
  assert.match(S.cutoutProblem(board,S.rect({x:70,y:20,width:5,height:5}).contour),/inside the board outline/);
  assert.match(S.cutoutProblem(board,S.rect({x:55,y:20,width:10,height:6}).contour),/cross or touch/);
  assert.match(S.cutoutProblem(board,S.rect({x:0,y:20,width:10,height:6}).contour),/cross or touch/);
  assert.match(S.cutoutProblem(board,S.fromPolygon([[10,10],[20,20],[20,10],[10,20]]).contour),/cross or touch itself/);
  const withR1=S.addCutout(board,r1);
  assert.match(S.cutoutProblem(withR1,S.rect({x:35,y:28,width:10,height:6}).contour),/cross or touch/);
  assert.match(S.cutoutProblem(withR1,S.rect({x:32,y:28,width:4,height:4}).contour),/inside the board outline and outside other cutouts/);
  assert.match(S.cutoutProblem(withR1,S.rect({x:28,y:32,width:14,height:12}).contour),/enclose another cutout/);
  // Replacing cutout 0 in place succeeds even though new rect overlaps old rect 0.
  assert.equal(S.cutoutProblem(withR1,S.rect({x:31,y:30,width:10,height:8}).contour,0),null,"ignoreIndex allows editing cutout in place");
  // Pre-existing misplaced cutout elsewhere is tolerated when adding a valid cutout.
  const preBad={...board,cutouts:[S.orient(S.rect({x:80,y:20,width:5,height:5}).contour,false)]};
  assert.equal(S.cutoutProblem(preBad,r1),null,"tolerates pre-existing misplaced cutout elsewhere");
}
// A point level with an arc's centre, where two pieces of the contour meet: circles in one, two and quarter pieces,
// and rounded rectangles, wherever they stand.
{
  const arc=(c,r,a,b)=>({kind:"arc",c,r,start:a,end:b,ccw:true});
  const at=[[0,0],[1e-3,0],[20,-20],[25.4,-12.7],[33.333333,41.123457]];
  for(const c of at)for(const r of [.5,5,15.123]){
    for(const contour of [[arc(c,r,0,360)],[arc(c,r,0,0)],[arc(c,r,90,90)],[arc(c,r,0,180),arc(c,r,180,360)],[arc(c,r,0,180),arc(c,r,180,0)],
      [arc(c,r,-90,90),arc(c,r,90,270)],[0,90,180,270].map(a=>arc(c,r,a,a+90))])for(const ring of [contour,S.orient(contour,false)]){
      assert.deepEqual([-2,-.5,0,.5,2].map(k=>S.crossings(ring,[c[0]+k*r,c[1]])),[false,true,true,true,false],"circle at "+c+" of "+contour.length);
      assert.deepEqual([-2,-.5,.5,2].map(k=>S.crossings(ring,[c[0],c[1]+k*r])),[false,true,true,false]);
    }
    const disc={version:1,contour:[arc(c,2*r,0,360)],cutouts:[]},hole=[arc(c,r,0,0)];
    assert.equal(S.cutoutProblem(disc,hole),null,"a concentric hole in a disc");
    assert.deepEqual(S.misplacedCutouts(S.addCutout(disc,hole)),[]);
  }
  for(const [x,y] of at){
    const k={style:"radius",size:3},board=S.rect({x,y,width:50,height:30,corners:{tl:k,tr:k,bl:k,br:k}});
    for(const g of board.contour)if(g.kind==="arc"){
      assert.deepEqual([-5,1,25,49,55].map(d=>S.contains(board,[x+d,g.c[1]])),[false,true,true,true,false],"level with a corner's centre at "+[x,y]);
      assert.equal(S.cutoutProblem(board,[arc(g.c,.6,0,360)]),null,"a hole concentric with a corner");
    }
  }
}
// Two pieces whose ends are a few micrometres apart meet all the same: a ray between or on both ends crosses the side once.
for(const gap of [4e-3,-4e-3]){
  const P=[[0,0],[10,0],[10,5-gap/2],[10,5+gap/2],[10,10],[0,10]],line=(a,b)=>({kind:"line",a,b});
  const ring=[line(P[0],P[1]),line(P[1],P[2]),line(P[3],P[4]),line(P[4],P[5]),line(P[5],P[0])];
  assert.deepEqual([-1,5,11].map(x=>S.crossings(ring,[x,5])),[false,true,false],"ends "+gap+" apart");
}
console.log("board-shape tests passed");
