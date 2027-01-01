"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
for(const m of ["model","sch-objects","wire-edit"])require(require("../support/app-source-paths.cjs").appFile(m));
const A=Waffle,W=WaffleWireEdit,defs=new Map();
const wire=(id,...points)=>({id,kind:"wire",points});
const doc=(...items)=>({...A.sheet("schematic","Sheet"),items});
const label=(x,y,text)=>({id:A.id(),kind:"netlabel",x,y,text});
const start=[0,0],finish=[12,0],tap=[4,0];
{
  const w=wire("editable",start,finish),branch=wire("tap",tap,[4,3]),target=wire("target",[2,5],[8,5]);
  const sheet=doc(w,branch,target,label(0,0,"OLD"),label(2,5,"DEST"));
  assert.equal(W.endpointAt(w,[.1,.1],.2),0);assert.equal(W.endpointAt(w,[8,0],.2),null);
  const g=W.begin(sheet,w,defs,[.1,.1],null,{tolerance:.2,snap:p=>p.map(Math.round)});
  w.points=g.pointsAt([6.1,5.1],1);assert.deepEqual(w.points,[[6,5],[6,0],tap,finish]);
  const nets=A.connectivity(sheet,defs).byWire;assert.equal(nets.get(w.id),"DEST");assert.equal(nets.get(branch.id),"DEST");
  assert.deepEqual(g.pointsAt([.1,.1],1),[start,finish],"returning the grip to its starting position restores imported vertices");
  const free=wire("free",[0,0],[0,4],[4,4]),g2=W.begin(doc(free),free,defs,[4,4],null,{tolerance:.2});
  assert.deepEqual(g2.pointsAt([5.2,5.8],1),[[0,0],[0,4],[5,4],[5,6]],"the free tail extends from its adjacent bend");
  const diagonal=wire("diag",[2,1],[4,3]);
  assert.deepEqual(W.begin(doc(diagonal),diagonal,defs,[2,1],null,{tolerance:.2}).pointsAt([1,2],1),[[1,2],[4,3]]);
}
{
  // Wires joined end to end keep the joint when it is dragged: the other wire's end follows (beta feedback).
  const a=wire("a",[0,0],[10,0]),b=wire("b",[10,0],[10,8]),side=wire("side",[0,0],[0,-4]),sheet=doc(a,b,side,label(0,-4,"L"));
  const g=W.begin(sheet,a,defs,[10.05,0],null,{tolerance:.2});
  assert.deepEqual(g.followers.map(f=>f.wire.id),["b"],"only the wire ending at the dragged end follows");
  a.points=g.pointsAt([13,-3],1);for(const f of g.followers)f.wire.points=f.session.pointsAt([13,-3],1);
  assert.deepEqual([a.points.at(-1),b.points[0]],[[13,-3],[13,-3]]);
  const nets=A.connectivity(sheet,defs).byWire;assert.equal(nets.get("b"),nets.get("a"),"the joint stays connected");
  assert.equal(nets.get("a"),"L");
  assert.deepEqual(W.begin(sheet,side,defs,[0,-4],null,{tolerance:.2}).followers,[],"a net label at the end does not move");
}
{
  const w=wire("native",start,finish);w.schSource={record:12,role:"wire"};
  const sheet=doc(w,label(0,0,"VDD"),label(12,0,"VDD"),wire("branch",tap,[4,-2]));
  const plan=W.begin(sheet,w,defs,[8,.1]);
  assert.deepEqual(plan.pointsAt([9,2.3],1),[[0,0],[4,0],[4,2],[12,2],[12,0]]);
  w.points=plan.pointsAt([8,3.2],1);
  assert.deepEqual(w.points,[[0,0],[4,0],[4,3],[12,3],[12,0]]);
  assert.equal(A.connectivity(sheet,defs).byWire.get("branch"),"VDD");
  assert.deepEqual(plan.pointsAt([8,.1],1),[start,finish]);
  const vertical=wire("v",[0,0],[0,3],[10,3],[10,6]);
  const context=doc(vertical,label(10,4,"DATA"),wire("tap",[0,1],[3,1]));
  const moving=W.begin(context,vertical,defs,[5,3]);
  assert.deepEqual(moving.pointsAt([5,9],1),[[0,0],[0,4],[10,4],[10,6]]);
  assert.deepEqual(moving.pointsAt([5,-4],1),[[0,0],[0,1],[10,1],[10,6]]);
  const diag45=wire("x",[0,0],[4,4]);
  const diagDrag=W.begin(doc(diag45),diag45,defs,[2,2]);
  assert.ok(diagDrag,"45-degree segment is draggable");
  assert.deepEqual(diagDrag.pointsAt([2,2],1),[[0,0],[4,4]]);
  const movedDiag=diagDrag.pointsAt([2,4],1);
  assert.ok(movedDiag.length>=4 && Math.abs((movedDiag[2][1]-movedDiag[1][1])-(movedDiag[2][0]-movedDiag[1][0]))<1e-5,"45-degree drag preserves 45-degree slope");
}
{
  const w=wire("bend",[0,0],[10,0],[10,10]);
  const power=WaffleSchObjects.make("power",[10,0],{text:"GND",style:"gnd"});
  const s=doc(w,power);
  assert.equal(A.connectivity(s,defs).byWire.get(w.id),"GND");
  w.points=W.begin(s,w,defs,[5,0]).pointsAt([5,3],1);
  assert.deepEqual([power.x,power.y],[10,0]);
  assert.equal(A.connectivity(s,defs).byWire.get(w.id),"GND","a span drag preserves its stationary power connection");
}
{
  const a=wire("a",[0,3],[12,3]),b=wire("b",[6,0],[6,10]);
  a.schSource={record:12,role:"wire"};
  const s=doc(a,b,label(0,3,"BUS_A"),label(6,0,"BUS_B"));
  const nets=()=>A.connectivity(s,defs);
  assert.notEqual(nets().byWire.get("a"),nets().byWire.get("b"));
  const refused=W.place(s,"split-wire",[6,3],.1);assert.equal(refused.changed,false);assert.match(refused.message,/crossing/);
  assert.equal(W.place(s,"split-wire",[0,3],.1).changed,false);
  const split=W.place(s,"split-wire",[2,3.06],.2);assert.ok(split.changed);split.apply();
  assert.equal(s.items[0].id,"a");assert.deepEqual(s.items[0].points,[[0,3],[2,3]]);
  assert.deepEqual(s.items[1].points,[[2,3],[12,3]]);assert.equal(s.items[1].schSource,undefined);
  assert.equal(nets().byWire.get(s.items[1].id),"BUS_A");
  assert.notEqual(nets().byWire.get("a"),nets().byWire.get("b"));
  W.place(s,"junction",[6,3],.1).apply();
  assert.equal(W.place(s,"junction",[6,3],.1).changed,false);assert.equal(nets().byWire.get("a"),nets().byWire.get("b"));
  assert.ok(nets().nets.find(n=>n.conflict));W.place(s,"split-wire",[6,3],.1).apply();
  assert.deepEqual(A.validate({format:"atrium",version:1,name:"Bus",library:[],documents:[JSON.parse(JSON.stringify(s))]}).documents[0],s);
}
{
  for(const crossing of [[[5,-5],[5,5]],[[1,-4],[9,4]]]){
    const h=wire("horizontal",[0,0],[10,0]),v=wire("crossing",...crossing);
    const s=doc(h,v,label(0,0,"H"),label(...crossing[0],"V"));
    const nets=()=>A.connectivity(s,defs).byWire;
    assert.notEqual(nets().get(h.id),nets().get(v.id));
    const placed=W.place(s,"junction",[5.01,0],.5,()=>s.items);
    assert.equal(placed.changed,true,placed.message);
    placed.apply();
    const dot=s.items.at(-1);
    assert.deepEqual([dot.kind,dot.x,dot.y],["junction",5,0]);
    assert.equal(nets().get(h.id),nets().get(v.id),"a junction picked near a crossing joins the two wires");
  }
}
{
  // Collinear wire overlap (e.g. a stretched drop overlapping a horizontal bus end, or landing its L-corner
  // right on that end, or 3 collinear arms meeting at a vertex) must not place a junction; real T/L-joins still do.
  const horiz=wire("horiz",[0,0],[7,0]),stretched=wire("stretched",[4,0],[9,0],[9,4]);
  const s=doc(horiz,stretched,{id:"j0",kind:"junction",x:4,y:0});
  assert.deepEqual(W.autoJunctions(s,[stretched],{force:true}),[],"collinear wire end overlap does not add a spurious junction");
  const atEnd=wire("atEnd",[4,0],[7,0],[7,4]);
  const sEnd=doc(horiz,atEnd,{id:"j1",kind:"junction",x:4,y:0});
  assert.deepEqual(W.autoJunctions(sEnd,[atEnd],{force:true}),[],"L-corner landing on collinear wire endpoint has only 2 distinct directions");
  const c1=wire("c1",[0,10],[10,10]),c2=wire("c2",[10,10],[20,10]),c3=wire("c3",[4,10],[10,10]);
  assert.deepEqual(W.autoJunctions(doc(c1,c2,c3),[c3],{force:true}),[],"3 collinear wire arms at a vertex do not add a junction");
  const corner=wire("corner",[0,0],[7,0],[7,4]),bus=wire("bus",[0,0],[10,0]);
  const placed=W.autoJunctions(doc(bus,corner),[corner],{force:true});
  assert.deepEqual(placed.map(j=>[j.x,j.y]),[[7,0]],"non-collinear L-corner on a wire interior still gets a junction");
  const dBus=wire("dBus",[0,0],[10,10]),dTap=wire("dTap",[5,5],[8,2]),dCol=wire("dCol",[2,2],[6,6]);
  assert.deepEqual(W.autoJunctions(doc(dBus,dTap),[dTap],{force:true}).map(j=>[j.x,j.y]),[[5,5]],"45-degree T-join gets a junction");
  assert.deepEqual(W.autoJunctions(doc(dBus,dCol),[dCol],{force:true}),[],"45-degree collinear overlap does not add a junction");

  // Endpoint drag back onto its adjacent segment collapses the foldback when unanchored (and avoids [p,p]).
  const mf=wire("mf",[0,0],[10,0]),md=doc(mf);
  let mg=W.begin(md,mf,defs,[10,0],null,{tolerance:.2});mf.points=mg.pointsAt([12,4],1);
  mg=W.begin(md,mf,defs,[12,4],null,{tolerance:.2});mf.points=mg.pointsAt([10,0],1);
  assert.deepEqual(mf.points,[[0,0],[10,0]],"moveEnd collapses unanchored collinear foldbacks");
  const ml=wire("ml",[0,0],[10,0],[10,4]),mld=doc(ml);
  const mlg=W.begin(mld,ml,defs,[10,4],null,{tolerance:.2});
  assert.deepEqual(mlg.pointsAt([0,0],1),[[0,0],[10,0],[10,4]],"moveEnd never collapses a 3-point L-wire to a zero-length wire");

  // splitForPart must not short via copied wire.net, bare perpendicular crossing, or duplicate wires.
  const rDefs=new Map([["R2",{symbol:{pins:[{number:"1",name:"1",x:-2,y:0},{number:"2",name:"2",x:2,y:0}]}}]]);
  const rPart=(x,y)=>({id:"R1",kind:"part",def:"R2",x,y,ref:"R1"});
  {
    const wNet={id:"wn",kind:"wire",points:[[0,0],[10,0]],net:"SIG"},r=rPart(5,0),d=doc(wNet,r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true);
    const byPin=A.connectivity(d,rDefs).byPin;
    assert.notEqual(byPin.get("R1/1"),byPin.get("R1/2"),"splitting a wire with explicit wire.net must not short both pins");
  }
  {
    const wMain=wire("wm",[0,0],[10,0]),wCross=wire("wc",[5,-4],[5,4]),r=rPart(5,0),d=doc(wMain,wCross,r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true);
    const byPin=A.connectivity(d,rDefs).byPin;
    assert.notEqual(byPin.get("R1/1"),byPin.get("R1/2"),"bare perpendicular crossing under body must not block splitForPart");
  }
  {
    const w1=wire("dup1",[0,0],[10,0]),w2=wire("dup2",[0,0],[10,0]),r=rPart(5,0),d=doc(w1,w2,r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true);
    const byPin=A.connectivity(d,rDefs).byPin;
    assert.notEqual(byPin.get("R1/1"),byPin.get("R1/2"),"duplicate overlapping wires are all split");
  }
  // Overlapping copy with an extra interior vertex at (5,0): pins must separate in both wire orders.
  for(const reverse of [false,true]){
    const wStraight=wire("ov1",[0,0],[10,0]),wMid=wire("ov2",[0,0],[5,0],[10,0]),r=rPart(5,0);
    const d=doc(...(reverse?[wMid,wStraight]:[wStraight,wMid]),r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true);
    const byPin=A.connectivity(d,rDefs).byPin;
    assert.notEqual(byPin.get("R1/1"),byPin.get("R1/2"),"overlapping wire with interior vertex separates pins regardless of order (reverse="+reverse+")");
  }
  // Same overlapping wires with a real T-tap at (5,0): neither wire splits in either order.
  for(const reverse of [false,true]){
    const wStraight=wire("ovt1",[0,0],[10,0]),wMid=wire("ovt2",[0,0],[5,0],[10,0]),tap=wire("tap",[5,0],[5,4]),r=rPart(5,0);
    const d=doc(...(reverse?[wMid,wStraight]:[wStraight,wMid]),tap,r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,false,"real T-tap blocks splitting overlapping wires in both orders (reverse="+reverse+")");
  }
  // Spanning wire + overlapping end-to-end pair meeting at (5,0): all three split and separate pins in both orders.
  for(const reverse of [false,true]){
    const wStraight=wire("se1",[0,0],[10,0]),wA=wire("se2a",[0,0],[5,0]),wB=wire("se2b",[5,0],[10,0]),r=rPart(5,0);
    const d=doc(...(reverse?[wA,wB,wStraight]:[wStraight,wA,wB]),r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true);
    const byPin=A.connectivity(d,rDefs).byPin;
    assert.notEqual(byPin.get("R1/1"),byPin.get("R1/2"),"spanning + overlapping end-to-end wires separate pins (reverse="+reverse+")");
  }
  // Collinear interior vertex at (5,0) crossed by bare vertical wire: NOT connected, no auto-junction, and splitForPart splits cleanly.
  {
    const wVertex=wire("wv",[0,0],[5,0],[10,0]),wCross=wire("wvc",[5,-4],[5,4]),d=doc(wVertex,wCross);
    const conn0=A.connectivity(d,rDefs);
    assert.notEqual(conn0.byWire.get("wv"),conn0.byWire.get("wvc"),"collinear interior vertex does not short bare perpendicular crossing");
    assert.equal(W.autoJunctions(d,[wVertex,wCross],{force:true}).length,0,"collinear interior vertex at bare crossing emits no auto-junction");
    const r=rPart(5,0); d.items.push(r);
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,true,"bare crossing on collinear interior vertex does not block splitForPart");
    const conn1=A.connectivity(d,rDefs);
    assert.notEqual(conn1.byPin.get("R1/1"),conn1.byPin.get("R1/2"));
    assert.notEqual(conn1.byWire.get("wvc"),conn1.byPin.get("R1/1"));
    assert.notEqual(conn1.byWire.get("wvc"),conn1.byPin.get("R1/2"));
  }
  // Real non-collinear corner at (5,0) touched by vertical wire segment (electrically joined): must still block splitForPart.
  {
    const wCorner=wire("wc",[0,0],[5,0],[5,2],[7,2],[7,0],[10,0]),wCross=wire("wcc",[5,-4],[5,4]),r=rPart(5,0),d=doc(wCorner,wCross,r);
    assert.equal(A.connectivity(d,rDefs).byWire.get("wc"),A.connectivity(d,rDefs).byWire.get("wcc"),"real corner on segment is electrically connected");
    assert.equal(W.splitForPart(d,rDefs,r,{force:true}).changed,false,"real corner segment-on-vertex crossing still blocks splitForPart");
  }

  // Finishing an edit prunes the auto junctions on touched paths that the rule no longer holds for, and keeps
  // manual, imported and off-path dots and the auto dots the rule still holds for (3+ directions).
  {
    const bus2=wire("b2",[0,0],[10,0]),leg=wire("l2",[6,0],[6,4]),legKeep=wire("l3",[4,0],[4,4]);
    const jImported={id:"ji",kind:"junction",x:8,y:0,schSource:{record:9}};
    const jOffPath={id:"joff",kind:"junction",x:6,y:2};
    const d=doc(bus2,leg,legKeep,jImported,jOffPath);
    const autoMade=W.autoJunctions(d,[leg,legKeep],{force:true});
    assert.equal(autoMade.length,2,"autoJunctions creates T-junctions at [6,0] and [4,0]");
    const jOrphan=autoMade.find(j=>j.x===6&&j.y===0), jAutoKeep=autoMade.find(j=>j.x===4&&j.y===0);
    const manualPlan=W.place(d,"junction",[2,0],.2);
    assert.equal(manualPlan.changed,true);
    const [jManual]=manualPlan.apply();
    // Move leg away from [6,0], orphaning jOrphan while keeping jAutoKeep (still 3 rays at [4,0]), jManual, jImported, and jOffPath.
    const before=W.wireSnapshot(d,rDefs,[leg]);
    leg.points=[[9,0],[9,4]];
    const oldPref=globalThis.WafflePref;
    globalThis.WafflePref={get:(k,fb)=>k==="schematic.autoJunctions"?false:fb};
    try {
      assert.deepEqual(W.finish(d,rDefs,[leg],{beforePolys:before}),[],"finish places and prunes nothing with schematic.autoJunctions off");
    } finally { globalThis.WafflePref=oldPref; }
    const out=W.finish(d,rDefs,[leg],{beforePolys:before,query:b=>d.items.filter(i=>i.kind==="junction"?i.x>=b[0]&&i.x<=b[2]&&i.y>=b[1]&&i.y<=b[3]:true)});
    const jNew=d.items.find(i=>i.kind==="junction"&&i.x===9);
    assert.deepEqual(out.map(j=>j.id),[jNew?.id,jOrphan.id],"the moved leg's new T gets a dot; only the orphaned auto dot on its old path goes");
    assert.deepEqual(d.items.filter(i=>i.kind==="junction").map(j=>j.id),["ji","joff",jAutoKeep.id,jManual.id,jNew.id],"manual, imported, off-path, and 3-ray auto junctions survive");
  }
}
const flag=process.argv.indexOf("--fixtures");
if(flag>=0){
  globalThis.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
  for(const m of ["source-file","sch-import","sch-patch","source-copy","io"])require(require("../support/app-source-paths.cjs").appFile(m));
  const name="Level.Shifter.SchDoc",bytes=fs.readFileSync(path.join(process.argv[flag+1],name));
  const {documents:[sheet],library}=WaffleAltiumIO.read(name,bytes),lib=new Map(library.map(d=>[d.id,d]));
  const partMap=new Map(sheet.items.filter(i=>i.kind==="part").map(i=>[i.id,i.ref]));
  const pins=()=>[...A.connectivity(sheet,lib).byPin].map(([id,n])=>[id.replace(/^[^/]+/,x=>partMap.get(x)),n]).sort();
  const expected=pins(),w=sheet.items.find(i=>i.kind==="wire" && i.points.length===2 && i.points[0][1]===i.points[1][1]);
  const m=w.points[0].map((n,k)=>(n+w.points[1][k])/2),g=W.begin(sheet,w,lib,m);
  w.points=g.pointsAt([m[0],m[1]-.254],.254);
  assert.equal(w.points.length,4);assert.deepEqual(pins(),expected);
  const {reopenAltium}=require("../support/altium-folder.cjs");
  const saved=reopenAltium({...Waffle.project("Level shifter",library),documents:[sheet]},{name,bytes}).project;
  const out=WaffleSourceCopy.prepare(saved.documents[0],saved.library,bytes);assert.deepEqual(out.records,[w.schSource.record]);
  const reread=WaffleAltiumIO.read(out.name,out.bytes).documents[0].items.find(i=>i.schSource.record===w.schSource.record);
  assert.ok(reread.points.every((p,i)=>p.every((v,j)=>Math.abs(v-w.points[i][j])<.00000131)));
  console.log("PASS real Level Shifter segment drag, preserved pin-net membership, save/reopen and one changed native wire record");
  const added=WaffleAltiumIO.read(name,bytes),sd=added.documents[0];
  const bus=sd.items.find(i=>i.kind==="wire"&&i.points.length===2&&Math.abs(i.points[0][0]-460*.254)<1e-6 && Math.abs(i.points[0][1]+340*.254)<1e-6);
  assert.ok(bus);const point=[475*.254,-340*.254];
  const split=W.place(sd,"split-wire",point,.001);assert.ok(split.changed);split.apply();
  const node=W.place(sd,"junction",point,.001);assert.ok(node.changed);node.apply();
  sd.items.push(wire("test-branch",point,[point[0],point[1]+1.27]));
  const output=WaffleSourceCopy.prepare(sd,added.library,bytes);
  assert.deepEqual(output.records,["FileHeader header",bus.schSource.record,334,335,336]);
  assert.deepEqual(output.changes.map(c=>c.field),["points","Added wire","Added junction","Added wire"]);
  assert.deepEqual(output.bytes,WaffleSourceCopy.prepare(sd,added.library,bytes).bytes);
  const second=WaffleAltiumIO.read(output.name,output.bytes);
  const tail=second.documents[0].items.filter(i=>i.schSource.record>=334).sort((a,b)=>a.schSource.record-b.schSource.record);
  assert.deepEqual(tail.map(i=>i.kind),["wire","junction","wire"]);
  assert.deepEqual(tail[0].schPaint,bus.schPaint);
  const noOp=WaffleSourceCopy.prepare(second.documents[0],second.library,output.bytes);
  assert.deepEqual(noOp.bytes,output.bytes);
  sd.items.push({id:"unsupported",kind:"netlabel",x:0,y:0,text:"UNSUPPORTED"});
  assert.throws(()=>WaffleSourceCopy.prepare(sd,added.library,bytes),/new or unlinked/);sd.items.pop();
  delete bus.schSource;
  assert.throws(()=>WaffleSourceCopy.prepare(sd,added.library,bytes),/added or removed/);
  const outputArg=process.argv.indexOf("--write-copy");
  if(outputArg>=0)fs.writeFileSync(process.argv[outputArg+1],output.bytes,{flag:"wx"});
  console.log("PASS native split with two wires and one junction appended, stable native IDs, paint, modified header count and atomic rejection");
}
console.log("PASS orthogonal segment dragging, preserved anchors, branch intervals, split wires and deliberate junction creation");
