const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
globalThis.CFB=require('../../app/shared/encoding-crypto/vendor/cfb.min.js');
for(const module of ['model','altium-rules','pcb-import','io','pcb-patch'])require(require("../support/app-source-paths.cjs").appFile(module+'.js'));
const unit=.00000254;
function props(text){const p=Buffer.from('|'+text+'\0','latin1'),b=Buffer.alloc(4);b.writeUInt32LE(p.length);return Buffer.concat([b,p]);}
function frame(type,bytes){const b=Buffer.alloc(5);b[0]=type;b.writeUInt32LE(bytes.length,1);return Buffer.concat([b,bytes]);}
function sample(){
  const track=Buffer.alloc(49,0),via=Buffer.alloc(316,0xaa);
  track[0]=1;via[0]=74;for(const b of [track,via]){b[1]=12;b[2]=0;b.writeUInt16LE(0,3);b.writeUInt16LE(0xffff,5);b.writeUInt16LE(0xffff,7);b.writeInt32LE(1000000,13);b.writeInt32LE(2000000,17);}
  track.writeInt32LE(3000000,21);track.writeInt32LE(4000000,25);track.writeInt32LE(100000,29);track.writeUInt32LE(0x01000001,41);
  via.writeInt32LE(500000,21);via.writeInt32LE(200000,25);via[29]=1;via[30]=32;via[74]=0;for(let i=0;i<32;i++)via.writeInt32LE(500000,75+i*4);
  // Include a footprint-owned track first to catch accidental use of display order.
  const owned=Buffer.from(track);owned.writeUInt16LE(0,7);
  return new Map([['board6/data',props('VX0=0mil|VY0=0mil')],['components6/data',props('NAME=R1|PATTERN=R_0603')],['tracks6/data',Buffer.concat([frame(4,owned),frame(4,track)])],['vias6/data',frame(3,via)],['nets6/data',Buffer.concat([props('NAME=Signal'),props('NAME=GND')])]]);
}
const read=m=>WafflePCB.read('test.PcbDoc',m,null).documents[0];
const clone=v=>JSON.parse(JSON.stringify(v));
function check(streams,real=false){
  const original=read(streams), tracks=original.items.filter(i=>i.kind==='track'&&i.sourceRecord.startsWith('tracks6/data#'));
  const track=tracks.find(i=>i.layer==='Top'),via=original.items.find(i=>i.kind==='via');
  assert.ok(track&&via);assert.equal(new Set(original.items.map(i=>i.sourceRecord)).size,original.items.length);
  if(!real)assert.equal(track.sourceRecord,'tracks6/data#1');
  const nets=WafflePCB.netNames(streams),other=nets.find(n=>n!==track.net);
  const afterTrack={...clone(track),points:track.points.map(([x,y],i)=>[x+(i?0:.075),y+(i?.05:0)]),net:other,layer:'Bottom',width:track.width+.075};
  const afterVia={...clone(via),x:via.x+.12,y:via.y-.09,net:'',diameter:via.diameter+.25,drill:via.drill+.05};
  const originalTrack=Buffer.from(streams.get('tracks6/data')), originalVia=Buffer.from(streams.get('vias6/data'));
  const plan=WafflePCBPatch.plan(streams,[{before:track,after:afterTrack},{before:via,after:afterVia}]);
  assert.deepEqual(plan.records,[track.sourceRecord,via.sourceRecord]);
  const small=WafflePCBPatch.plan(streams,[{before:track,after:{...track,width:track.width+unit/100}}]);
  assert.deepEqual(small.records,[]);assert.equal(small.replacements.size,0);
  const mixed=WafflePCBPatch.plan(streams,[{before:via,after:{...via,x:via.x+unit/100}},{before:track,after:afterTrack}]);
  assert.deepEqual(mixed.records,[track.sourceRecord]);assert.deepEqual([...mixed.replacements.keys()],['tracks6/data']);
  assert.deepEqual([...plan.replacements.keys()],['tracks6/data','vias6/data']);
  assert.deepEqual(Buffer.from(streams.get('tracks6/data')),originalTrack);assert.deepEqual(Buffer.from(streams.get('vias6/data')),originalVia);
  assert(plan.changes.length>=8);
  const updated=new Map([...streams,...plan.replacements]),again=read(updated),t=again.items.find(i=>i.sourceRecord===track.sourceRecord),v=again.items.find(i=>i.sourceRecord===via.sourceRecord);
  for(const [a,b]of [[t.width,afterTrack.width],[v.x,afterVia.x],[v.y,afterVia.y],[v.drill,afterVia.drill],[v.diameter,afterVia.diameter],...t.points.flatMap((p,i)=>p.map((n,j)=>[n,afterTrack.points[i][j]]))])assert(Math.abs(a-b)<=unit*.51);
  assert.equal(t.net,other);assert.equal(t.layer,'Bottom');assert.equal(v.net,'');
  for(const [key,src,target,item,fields]of [['tracks6/data',originalTrack,Buffer.from(updated.get('tracks6/data')),track,[[0,1],[3,5],[13,33],[41,45]]],['vias6/data',originalVia,Buffer.from(updated.get('vias6/data')),via,[[3,5],[13,29],[75,203]]]]){
    const n=Number(item.sourceRecord.split('#')[1]);let pos=0;for(let i=0;i<n;i++)pos+=5+(src.readUInt32LE(pos+1)&0xffffff);pos+=5;
    const changed=k=>fields.some(([begin,end])=>k>=pos+begin&&k<pos+end);
    assert.equal(src.length,target.length);for(let i=0;i<src.length;i++)if(!changed(i))assert.equal(src[i],target[i],key+' unknown byte '+i);
    if(item===track)assert.equal(target.readUInt32LE(pos+41),0x0100ffff);
    else for(let i=0;i<32;i++)assert.equal(target.readInt32LE(pos+75+i*4),Math.round(afterVia.diameter/unit));
  }
  const reject=(before,patch,rx)=>assert.throws(()=>WafflePCBPatch.plan(streams,[{before,after:{...clone(before),...patch}}]),rx);
  reject(track,{net:'NoSuchNet'},/existing unambiguous/);reject(track,{points:[...track.points,...track.points]},/exactly two/);reject(track,{points:[track.points[0],track.points[0]]},/distinct/);
  reject(track,{width:1e-12},/representable/);reject(track,{width:0},/representable/);reject(track,{width:NaN},/representable/);
  reject(track,{points:[[1e10,0],[0,1]]},/range/);reject(track,{layer:'Inner 7'},/source mapping/);reject(via,{drill:via.diameter+.1},/exceed/);
  reject(via,{fromLayer:'Inner 1'},/Unsupported source edit/);reject(track,{sourceRecord:via.sourceRecord},/source identity/);
  reject(original.items.find(i=>i.kind==='part'),{angle:12},/explicit X and Y in mil/);reject(original.items.find(i=>i.kind==='part'),{ref:'R99'},/Only X\/Y translation, rotation, board-side flips/);reject(original.items.find(i=>i.kind==='part'),{layer:'Inner 1'},/Top or Bottom/);
  assert.throws(()=>WafflePCBPatch.plan(streams,[{before:{...track,width:track.width*2},after:afterTrack}]),/fields differ/);
  assert.equal(WafflePCBPatch.plan(streams,[{before:track,after:clone(track)}]).replacements.size,0);
  if(!real){
    const unsafe=(key,mutate,before,after,rx)=>{const m=new Map(streams),b=Buffer.from(m.get(key));mutate(b);m.set(key,b);assert.throws(()=>WafflePCBPatch.plan(m,[{before,after}]),rx);};
    const tv=5+49+5;
    // A locked source track is edited like any other (the editor asks first) and stays locked.
    {const m=new Map(streams),b=Buffer.from(m.get('tracks6/data'));b[tv+1]=0;m.set('tracks6/data',b);
      assert.equal(WafflePCBPatch.plan(m,[{before:track,after:afterTrack}]).replacements.get('tracks6/data')[tv+1],0);}
    unsafe('tracks6/data',b=>b.writeUInt16LE(0,tv+7),track,afterTrack,/Owned or polygon-generated/);unsafe('tracks6/data',b=>b[tv+2]=2,track,afterTrack,/keepout/);
    unsafe('vias6/data',b=>b[5+74]=1,via,afterVia,/per-layer/);unsafe('vias6/data',b=>b.writeInt32LE(20000,5+75+5*4),via,afterVia,/different per-layer/);
    const m=new Map(streams);m.set('nets6/data',Buffer.concat([props('NAME=Signal'),props('NAME=GND'),props('NAME=GND')]));
    assert.throws(()=>WafflePCBPatch.plan(m,[{before:track,after:afterTrack}]),/existing unambiguous/);
    // Renumbering across two streams in one plan keeps ExtendedPrimitiveInformation/Header and PrimitiveGuids/Header accurate.
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const freeTrack=Buffer.from(originalTrack.subarray(5+49));
      const freeVia=Buffer.from(originalVia);
      const twoTracks=Buffer.concat([freeTrack,Buffer.from(freeTrack)]);
      const twoVias=Buffer.concat([freeVia,Buffer.from(freeVia)]);
      const extInfo=Buffer.concat([
        props('PRIMITIVEOBJECTID=Track|PRIMITIVEINDEX=0|TYPE=Mask'),
        props('PRIMITIVEOBJECTID=Track|PRIMITIVEINDEX=1|TYPE=Mask'),
        props('PRIMITIVEOBJECTID=Via|PRIMITIVEINDEX=1|TYPE=Mask'),
      ]);
      const guidRow=(code,idx,tag)=>{const b=Buffer.alloc(24,tag);b.writeUInt32LE(code,0);b.writeUInt32LE(idx,4);return b;};
      const guids=Buffer.concat([guidRow(0x1004,0,1),guidRow(0x1004,1,2),guidRow(0x0f03,0,3),guidRow(0x0f03,1,4)]);
      const rm=new Map(streams);
      rm.set('tracks6/data',twoTracks);rm.set('tracks6/header',count(2));
      rm.set('vias6/data',twoVias);rm.set('vias6/header',count(2));
      rm.set('extendedprimitiveinformation/data',extInfo);rm.set('extendedprimitiveinformation/header',count(3));
      rm.set('primitiveguids/data',guids);rm.set('primitiveguids/header',count(4));
      const rmDoc=read(rm);
      const t0=rmDoc.items.find(i=>i.sourceRecord==='tracks6/data#0');
      const v0=rmDoc.items.find(i=>i.sourceRecord==='vias6/data#0');
      const p=WafflePCBPatch.plan(rm,[],{beforeDoc:rmDoc,afterDoc:rmDoc,removals:[t0,v0]});
      assert.equal(Buffer.from(p.replacements.get('extendedprimitiveinformation/header')).readUInt32LE(0),2);
      assert.equal(Buffer.from(p.replacements.get('primitiveguids/header')).readUInt32LE(0),2);
      const outGuids=Buffer.from(p.replacements.get('primitiveguids/data'));
      assert.equal(outGuids.length,48);
      assert.equal(outGuids.readUInt32LE(0),0x1004);assert.equal(outGuids.readUInt32LE(4),0);assert.equal(outGuids[8],2);
      assert.equal(outGuids.readUInt32LE(24),0x0f03);assert.equal(outGuids.readUInt32LE(28),0);assert.equal(outGuids[32],4);
    }
    // Replacing a pour fill updates PrimitiveGuids for both Regions6 (0x1359) and ShapeBasedRegions6 (0x1459).
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const rProps='|V7_LAYER=TOP|SUBPOLYINDEX=0|\0';
      const pts=[[0,0],[100000,0],[100000,100000],[0,100000]];
      const flatContour=Buffer.alloc(4+16*4);flatContour.writeUInt32LE(4,0);
      pts.forEach(([x,y],i)=>{flatContour.writeDoubleLE(x,4+16*i);flatContour.writeDoubleLE(y,4+16*i+8);});
      const shapeContour=Buffer.alloc(4+37*5);shapeContour.writeUInt32LE(4,0);
      for(let i=0;i<=4;i++){const [x,y]=pts[i%4];shapeContour.writeInt32LE(x,4+37*i+1);shapeContour.writeInt32LE(y,4+37*i+5);}
      const mkRegion=(poly,contour)=>{
        const header=Buffer.alloc(22,0);header[0]=1;header[1]=12;header.writeUInt16LE(0xffff,3);header.writeUInt16LE(poly,5);header.writeUInt16LE(0xffff,7);
        header.writeUInt16LE(0,14);header.writeUInt32LE(rProps.length,18);
        return frame(11,Buffer.concat([header,Buffer.from(rProps,'latin1'),contour]));
      };
      const guidRow=(code,idx,tag)=>{const b=Buffer.alloc(24,tag);b.writeUInt32LE(code,0);b.writeUInt32LE(idx,4);return b;};
      const pm=new Map(streams);
      pm.set('regions6/data',Buffer.concat([mkRegion(0,flatContour),mkRegion(0xffff,flatContour)]));
      pm.set('regions6/header',count(2));
      pm.set('shapebasedregions6/data',Buffer.concat([mkRegion(0,shapeContour),mkRegion(0xffff,shapeContour)]));
      pm.set('shapebasedregions6/header',count(2));
      pm.set('primitiveguids/data',Buffer.concat([guidRow(0x1359,0,1),guidRow(0x1459,0,2),guidRow(0x1359,1,3),guidRow(0x1459,1,4)]));
      pm.set('primitiveguids/header',count(4));
      const p=WafflePCBPatch.plan(pm,[],{fill:[{index:0,regions:[[[[0,0],[200000,0],[200000,200000],[0,200000]]]]}]});
      assert.equal(Buffer.from(p.replacements.get('primitiveguids/header')).readUInt32LE(0),2);
      const outGuids=Buffer.from(p.replacements.get('primitiveguids/data'));
      assert.equal(outGuids.length,48);
      assert.equal(outGuids.readUInt32LE(0),0x1359);assert.equal(outGuids.readUInt32LE(4),1);assert.equal(outGuids[8],3);
      assert.equal(outGuids.readUInt32LE(24),0x1459);assert.equal(outGuids.readUInt32LE(28),1);assert.equal(outGuids[32],4);
      // Altium rounds a stored island's double vertices to its shape-based ticks as Delphi rounds, ties to even
      // (0.5 → 0, 100000.5 → 100000, 100001.5 → 100002). The writer reproduces that layout and so can replace it.
      const half=[[.5,0],[100000.5,0],[100000.5,100001.5],[.5,100001.5]],even=[[0,0],[100000,0],[100000,100002],[0,100002]];
      const flatHalf=Buffer.alloc(4+16*4);flatHalf.writeUInt32LE(4,0);
      half.forEach(([x,y],i)=>{flatHalf.writeDoubleLE(x,4+16*i);flatHalf.writeDoubleLE(y,4+16*i+8);});
      const shapeEven=Buffer.alloc(4+37*5);shapeEven.writeUInt32LE(4,0);
      for(let i=0;i<=4;i++){const [x,y]=even[i%4];shapeEven.writeInt32LE(x,4+37*i+1);shapeEven.writeInt32LE(y,4+37*i+5);}
      const hm=new Map(pm);
      hm.set('regions6/data',Buffer.concat([mkRegion(0,flatHalf),mkRegion(0xffff,flatContour)]));
      hm.set('shapebasedregions6/data',Buffer.concat([mkRegion(0,shapeEven),mkRegion(0xffff,shapeContour)]));
      const hp=WafflePCBPatch.plan(hm,[],{fill:[{index:0,regions:[[[[2.5,-.5],[200001.5,-.5],[200001.5,200000],[2.5,200000]]]]}]});
      const written=Buffer.from(hp.replacements.get('shapebasedregions6/data')),at=5+22+rProps.length+4;
      assert.deepEqual([0,1,2,3].map(i=>[written.readInt32LE(at+37*i+1),written.readInt32LE(at+37*i+5)]),[[2,0],[200002,0],[200002,200000],[2,200000]]);
    }
    // Straight non-copper graphic lines in Tracks6 can be edited and added, while changing their layer stays refused.
    {
      const gTrack=Buffer.from(originalTrack.subarray(5+49));gTrack[5]=33;
      const gm=new Map(streams);gm.set('tracks6/data',gTrack);gm.set('tracks6/header',Buffer.from([1,0,0,0]));
      const gDoc=read(gm),line=gDoc.items.find(i=>i.sourceRecord==='tracks6/data#0');
      assert.equal(line.kind,'graphic');
      const editedLine={...clone(line),width:line.width+.05,points:[[0,0],[5,0]]};
      const ep=WafflePCBPatch.plan(gm,[{before:line,after:editedLine}],{beforeDoc:gDoc,afterDoc:gDoc});
      const eRead=read(new Map([...gm,...ep.replacements])).items.find(i=>i.sourceRecord==='tracks6/data#0');
      assert.ok(Math.abs(eRead.width-editedLine.width)<=unit*.51);
      assert.throws(()=>WafflePCBPatch.plan(gm,[{before:line,after:{...clone(line),layer:'Bottom'}}],{beforeDoc:gDoc,afterDoc:gDoc}),/Unsupported source edit/);
      const newLine={...clone(line),id:'new-line',points:[[1,1],[4,1]]};delete newLine.sourceRecord;
      const ap=WafflePCBPatch.plan(gm,[],{beforeDoc:gDoc,afterDoc:{...gDoc,items:[...gDoc.items,newLine]},additions:[newLine]});
      const aRead=read(new Map([...gm,...ap.replacements])).items.filter(i=>i.kind==='graphic');
      assert.equal(aRead.length,2);
    }
    // 90° and 270° turns of a footprint owning an opposite-parity Fills6 rectangle keep exact integer corners and round-trip.
    {
      const fill=Buffer.alloc(50,0);fill[0]=1;fill[1]=12;fill.writeUInt16LE(0xffff,3);fill.writeUInt16LE(0xffff,5);fill.writeUInt16LE(0,7);
      fill.writeInt32LE(100000,13);fill.writeInt32LE(200000,17);fill.writeInt32LE(200001,21);fill.writeInt32LE(400000,25);
      const fm=new Map(streams);
      fm.set('components6/data',props('X=0mil|Y=0mil|ROTATION= 0.00000000000000E+0000|SOURCEDESIGNATOR=U1|PATTERN=P|LOCKED=FALSE'));
      fm.set('fills6/data',frame(6,fill));
      const fDoc=read(fm),part=fDoc.items.find(i=>i.kind==='part');
      for(const turn of [90,270]){
        const p=WafflePCBPatch.plan(fm,[{before:part,after:{...part,angle:turn}}],{beforeDoc:fDoc,afterDoc:fDoc});
        const turnedMap=new Map([...fm,...p.replacements]),tRead=WafflePCB.read('test.PcbDoc',turnedMap,null),tDoc=tRead.documents[0],tPart=tDoc.items.find(i=>i.kind==='part');
        assert.equal(((tPart.angle-turn)%360+360)%360,0);
        const shape=tRead.library.find(d=>d.id===tPart.def).footprint.shapes.find(s=>s.fill);
        const xs=shape.points.slice(0,4).map(q=>q[0]),ys=shape.points.slice(0,4).map(q=>q[1]);
        const spanX=Math.max(...xs)-Math.min(...xs),spanY=Math.max(...ys)-Math.min(...ys);
        assert.ok(Math.abs(spanX-100001*unit)<1e-6&&Math.abs(spanY-200000*unit)<1e-6,String(turn));
        const back=WafflePCBPatch.plan(turnedMap,[{before:tPart,after:{...tPart,angle:0}}],{beforeDoc:tDoc,afterDoc:tDoc});
        assert.deepEqual(Buffer.from(back.replacements.get('fills6/data')),frame(6,fill));
      }
    }
    // Moving a footprint: records of older Altium versions (45-byte tracks, 46-byte fills, 321-byte vias), a
    // dimension measured to the board outline (object type 25, no primitive index) and an untextured body's
    // texture-centre noise do not block it; a textured body with a centre still does. A footprint via has no rotation.
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const head=(b,layer)=>{b[0]=layer;b[1]=12;b.writeUInt16LE(0xffff,3);b.writeUInt16LE(0xffff,5);b.writeUInt16LE(0,7);return b;};
      const oldTrack=head(Buffer.alloc(45,0),33);oldTrack.writeInt32LE(10000,13);oldTrack.writeInt32LE(0,17);oldTrack.writeInt32LE(30000,21);oldTrack.writeInt32LE(0,25);oldTrack.writeInt32LE(1000,29);
      const oldFill=head(Buffer.alloc(46,0),33);oldFill.writeInt32LE(0,13);oldFill.writeInt32LE(0,17);oldFill.writeInt32LE(20000,21);oldFill.writeInt32LE(10000,25);
      const via=head(Buffer.alloc(321,0),74);via.writeInt32LE(20000,13);via.writeInt32LE(10000,17);via.writeInt32LE(50000,21);via.writeInt32LE(20000,25);via[29]=1;via[30]=32;
      for(let i=0;i<32;i++)via.writeInt32LE(50000,75+i*4);
      const dim=t=>{const raw=Buffer.from(t+'\0','latin1'),h=Buffer.alloc(6);h.writeUInt16LE(1,0);h.writeUInt32LE(raw.length,2);return Buffer.concat([h,raw]);};
      const body=texture=>{const p='|V7_LAYER=MECHANICAL1|BODYPROJECTION=0|MODEL.2D.X=10mil|MODEL.2D.Y=20mil|MODEL.2D.ROTATION=0.000|TEXTURE='+texture+'|TEXTURECENTERX=0.0001mil|TEXTURECENTERY=0mil|\0';
        const h=head(Buffer.alloc(22,0),57);h.writeUInt32LE(p.length,18);const c=Buffer.alloc(4+16*3);c.writeUInt32LE(3,0);[[0,0],[10000,0],[0,10000]].forEach(([x,y],i)=>{c.writeDoubleLE(x,4+16*i);c.writeDoubleLE(y,12+16*i);});
        return frame(12,Buffer.concat([h,Buffer.from(p,'latin1'),c]));};
      const om=new Map(streams);
      om.set('components6/data',props('X=0mil|Y=0mil|ROTATION= 0.00000000000000E+0000|LAYER=TOP|SOURCEDESIGNATOR=U1|PATTERN=P|LOCKED=FALSE'));
      om.set('tracks6/data',frame(4,oldTrack));om.set('fills6/data',frame(6,oldFill));om.set('vias6/data',frame(3,via));
      om.set('dimensions6/data',dim('|REFERENCES_COUNT=1|REFERENCE0OBJECTID=25|REFERENCE0OBJECTSTRING=BoardOutline|REFERENCE0PRIM=0|LAYER=MECHANICAL1'));
      om.set('componentbodies6/data',body(''));om.set('componentbodies6/header',count(1));
      const oDoc=read(om),part=oDoc.items.find(i=>i.kind==='part'),moved={...clone(part),x:part.x+.254,angle:90};
      const op=WafflePCBPatch.plan(om,[{before:part,after:moved}],{beforeDoc:oDoc,afterDoc:oDoc});
      const oRead=WafflePCB.read('test.PcbDoc',new Map([...om,...op.replacements]),null),oPart=oRead.documents[0].items.find(i=>i.kind==='part');
      assert.ok(Math.abs(oPart.x-moved.x)<unit&&((oPart.angle-90)%360+360)%360===0);
      const fp=oRead.library.find(d=>d.id===oPart.def).footprint,was=WafflePCB.read('test.PcbDoc',om,null).library[0].footprint,v=fp.pads.find(q=>q.kind==='via');
      const flat=f=>f.shapes.flatMap(q=>q.points.flat()).concat(f.pads.flatMap(q=>[q.x,q.y]));
      assert.ok(flat(fp).every((n,k)=>Math.abs(n-flat(was)[k])<unit),'the old-version track and fill and the via move with their footprint');
      assert.equal(v.angle,0,'a footprint via takes no angle from its turned component');
      assert.ok(Buffer.from(op.replacements.get('componentbodies6/data')).toString('latin1').includes('TEXTURECENTERX=0.0001mil'),'an unused texture centre stays as it was');
      const tm=new Map(om);tm.set('componentbodies6/data',body('wood.png'));
      assert.throws(()=>WafflePCBPatch.plan(tm,[{before:part,after:moved}],{beforeDoc:oDoc,afterDoc:oDoc}),/texture/);
      // Flipping turns a through via over; a blind via would keep its span on the wrong side.
      const flipped={...clone(part),layer:'Bottom'};
      assert.ok(WafflePCBPatch.plan(om,[{before:part,after:flipped}],{beforeDoc:oDoc,afterDoc:oDoc}).replacements.has('vias6/data'));
      const blind=Buffer.from(via);blind[30]=2;const bm=new Map(om);bm.set('vias6/data',frame(3,blind));
      assert.throws(()=>WafflePCBPatch.plan(bm,[{before:part,after:flipped}],{beforeDoc:oDoc,afterDoc:oDoc}),/blind, buried or per-layer via/);
    }
    // Footprint flip mirrors owned Pads6 (TMB + slotted hole), Texts6, Fills6, Regions6, ShapeBasedRegions6 and ComponentBodies6, and flipping back restores exact bytes.
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const mkSub=buf=>{const l=Buffer.alloc(4);l.writeUInt32LE(buf.length,0);return Buffer.concat([l,buf]);};
      const mkPad=()=>{
        const name=Buffer.from('\x011','latin1'),z=Buffer.alloc(1),main=Buffer.alloc(120,0);
        main[0]=1;main[1]=12;main.writeUInt16LE(0xffff,3);main.writeUInt16LE(0xffff,5);main.writeUInt16LE(0,7);
        main.writeInt32LE(100000,13);main.writeInt32LE(50000,17);
        main.writeInt32LE(60000,21);main.writeInt32LE(60000,25);main.writeInt32LE(70000,29);main.writeInt32LE(70000,33);main.writeInt32LE(80000,37);main.writeInt32LE(80000,41);
        main.writeInt32LE(30000,45);main[49]=1;main[50]=1;main[51]=2;main.writeDoubleLE(15,52);main[62]=1;
        main.writeUInt32LE(0x01000001,114);main[1]|=0xa0;  // tented and a test point on top
        const det=Buffer.alloc(596,0);
        det[262]=2;det.writeInt32LE(20000,263);det.writeDoubleLE(30,267);
        det[532]=3;det[564]=4;
        return Buffer.concat([Buffer.from([2]),mkSub(name),mkSub(z),mkSub(z),mkSub(z),mkSub(main),mkSub(det)]);
      };
      const mkText=()=>{
        const geom=Buffer.alloc(240,0);
        geom[0]=33;geom[1]=12;geom.writeUInt16LE(0xffff,3);geom.writeUInt16LE(0xffff,5);geom.writeUInt16LE(0,7);
        geom.writeInt32LE(40000,13);geom.writeInt32LE(20000,17);geom.writeInt32LE(50000,21);
        geom.writeDoubleLE(45,27);geom[35]=0;geom[40]=1;geom.writeUInt32LE(0,115);
        geom.writeUInt32LE(0x01030006,226);
        return Buffer.concat([Buffer.from([5]),mkSub(geom),mkSub(Buffer.from('\x02U1','latin1'))]);
      };
      const ws=val=>{const u=Buffer.from(val+'\0','utf16le'),h=Buffer.alloc(8);h.writeUInt32LE(0,0);h.writeUInt32LE(u.length,4);return Buffer.concat([h,u]);};
      const fill=Buffer.alloc(50,0);fill[0]=1;fill[1]=12;fill.writeUInt16LE(0xffff,3);fill.writeUInt16LE(0xffff,5);fill.writeUInt16LE(0,7);
      fill.writeInt32LE(10000,13);fill.writeInt32LE(20000,17);fill.writeInt32LE(30001,21);fill.writeInt32LE(50000,25);
      const rProps='|V7_LAYER=TOPSOLDER|UNIONINDEX=0|\0';
      const pts=[[0,0],[100000,0],[100000,50000],[0,50000]];
      const flatC=Buffer.alloc(4+16*4);flatC.writeUInt32LE(4,0);pts.forEach(([x,y],i)=>{flatC.writeDoubleLE(x,4+16*i);flatC.writeDoubleLE(y,4+16*i+8);});
      const shapeC=Buffer.alloc(4+37*5);shapeC.writeUInt32LE(4,0);for(let i=0;i<=4;i++){const [x,y]=pts[i%4];shapeC.writeInt32LE(x,4+37*i+1);shapeC.writeInt32LE(y,4+37*i+5);}
      const mkReg=c=>{const h=Buffer.alloc(22,0);h[0]=1;h[1]=12;h.writeUInt16LE(0xffff,3);h.writeUInt16LE(0xffff,5);h.writeUInt16LE(0,7);h.writeUInt32LE(rProps.length,18);return frame(11,Buffer.concat([h,Buffer.from(rProps,'latin1'),c]));};
      const bProps='|V7_LAYER=MECHANICAL1|BODYPROJECTION=0|MODEL.2D.X=10mil|MODEL.2D.Y=20mil|MODEL.MODELTYPE=1|MODEL.2D.ROTATION=0.000|MODEL.3D.ROTX=10|MODEL.3D.ROTY=20|MODEL.3D.ROTZ=30.000|MODELID={11111111-1111-1111-1111-111111111111}|\0';
      const bh=Buffer.alloc(22,0);bh[0]=57;bh[1]=12;bh.writeUInt16LE(0xffff,3);bh.writeUInt16LE(0xffff,5);bh.writeUInt16LE(0,7);bh.writeUInt32LE(bProps.length,18);
      const bodyRec=frame(12,Buffer.concat([bh,Buffer.from(bProps,'latin1'),flatC]));
      const flipStreams=new Map(streams);
      flipStreams.set('components6/data',props('X=10mil|Y=20mil|ROTATION= 9.00000000000000E+0001|LAYER=TOP|SOURCEDESIGNATOR=U1|PATTERN=PKG|LOCKED=FALSE'));
      flipStreams.set('pads6/data',mkPad());flipStreams.set('pads6/header',count(1));
      flipStreams.set('texts6/data',mkText());flipStreams.set('texts6/header',count(1));
      flipStreams.set('widestrings6/data',ws('U1'));flipStreams.set('widestrings6/header',count(1));
      flipStreams.set('fills6/data',frame(6,fill));flipStreams.set('fills6/header',count(1));
      flipStreams.set('regions6/data',mkReg(flatC));flipStreams.set('regions6/header',count(1));
      flipStreams.set('shapebasedregions6/data',mkReg(shapeC));flipStreams.set('shapebasedregions6/header',count(1));
      flipStreams.set('componentbodies6/data',bodyRec);flipStreams.set('componentbodies6/header',count(1));
      const f0=WafflePCB.read('flip.PcbDoc',flipStreams,null),p0=f0.documents[0].items.find(i=>i.kind==='part');
      const flip1=WafflePCBPatch.plan(flipStreams,[{before:p0,after:{...clone(p0),layer:'Bottom',angle:-(p0.angle||0)}}],{beforeDoc:f0.documents[0],afterDoc:f0.documents[0]});
      const flippedMap=new Map([...flipStreams,...flip1.replacements]),f1=WafflePCB.read('flip.PcbDoc',flippedMap,null),p1=f1.documents[0].items.find(i=>i.kind==='part');
      assert.equal(p1.layer,'Bottom');assert.equal(((p1.angle%360)+360)%360,90);
      assert.ok(Buffer.from(flippedMap.get('regions6/data')).toString('latin1').includes('BOTTOMSOLDER'));
      assert.ok(Buffer.from(flippedMap.get('componentbodies6/data')).toString('latin1').includes('BODYPROJECTION=1'));
      assert.ok(Buffer.from(flippedMap.get('componentbodies6/data')).toString('latin1').includes('MECHANICAL1'));
      // The turn over takes the part's 90 degrees along: the model's own ROTZ holds it, as Altium writes it.
      assert.match(Buffer.from(flippedMap.get('componentbodies6/data')).toString('latin1'),/MODEL\.2D\.ROTATION=0\.000\|.*MODEL\.3D\.ROTZ=210\.000/);
      const padOut=Buffer.from(flippedMap.get('pads6/data')),padGeom=26;
      assert.deepEqual([padOut[padGeom+1],padOut[padGeom+2]],[12|0x40,1],'tenting and the test point change sides');
      assert.equal(padOut.readInt32LE(padGeom+21),80000);assert.equal(padOut.readInt32LE(padGeom+37),60000);
      assert.equal(padOut[padGeom+49],2);assert.equal(padOut[padGeom+51],1);
      const flip2=WafflePCBPatch.plan(flippedMap,[{before:p1,after:{...clone(p1),layer:'Top',angle:-(p1.angle||0)}}],{beforeDoc:f1.documents[0],afterDoc:f1.documents[0]});
      const backMap=new Map([...flippedMap,...flip2.replacements]);
      for(const k of ['components6/data','pads6/data','texts6/data','fills6/data','regions6/data','shapebasedregions6/data','componentbodies6/data']){
        assert.deepEqual(Buffer.from(backMap.get(k)),Buffer.from(flipStreams.get(k)),'roundtrip '+k);
      }
      // Justified non-role text on a non-paired layer (Mechanical 1, mirrored=0) is safely refused rather than corrupting writingOffset.
      const jg=Buffer.alloc(252,0);jg[0]=57;jg[1]=12;jg.writeUInt16LE(0xffff,3);jg.writeUInt16LE(0xffff,5);jg.writeUInt16LE(0,7);
      jg.writeInt32LE(40000,13);jg.writeInt32LE(20000,17);jg.writeInt32LE(50000,21);jg.writeUInt32LE(0,115);jg.writeUInt32LE(0x01030010,226);jg[240]=1;
      const jm=new Map(flipStreams);jm.set('texts6/data',Buffer.concat([Buffer.from([5]),mkSub(jg),mkSub(Buffer.from('\x02U1','latin1'))]));
      assert.throws(()=>WafflePCBPatch.plan(jm,[{before:p0,after:{...clone(p0),layer:'Bottom',angle:-(p0.angle||0)}}],{beforeDoc:f0.documents[0],afterDoc:f0.documents[0]}),/justified text on a non-paired layer/);
    }
    // Union member edits cover tracks, arcs, regions, components and polygons while refusing vias and SmartUnions.
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const freeTrack=Buffer.from(originalTrack.subarray(5+49));
      const arcGeom=Buffer.alloc(56,0);arcGeom[0]=1;arcGeom[1]=12;arcGeom.writeUInt16LE(0xffff,3);arcGeom.writeUInt16LE(0xffff,5);arcGeom.writeUInt16LE(0xffff,7);
      arcGeom.writeInt32LE(100000,13);arcGeom.writeInt32LE(100000,17);arcGeom.writeInt32LE(50000,21);arcGeom.writeDoubleLE(0,25);arcGeom.writeDoubleLE(180,33);arcGeom.writeInt32LE(10000,41);
      const rProps='|V7_LAYER=TOP|UNIONINDEX=2|\0',pts=[[0,0],[100000,0],[100000,50000],[0,50000]];
      const flatC=Buffer.alloc(4+16*4);flatC.writeUInt32LE(4,0);pts.forEach(([x,y],i)=>{flatC.writeDoubleLE(x,4+16*i);flatC.writeDoubleLE(y,4+16*i+8);});
      const shapeC=Buffer.alloc(4+37*5);shapeC.writeUInt32LE(4,0);for(let i=0;i<=4;i++){const [x,y]=pts[i%4];shapeC.writeInt32LE(x,4+37*i+1);shapeC.writeInt32LE(y,4+37*i+5);}
      const mkReg=c=>{const h=Buffer.alloc(22,0);h[0]=1;h[1]=12;h.writeUInt16LE(0xffff,3);h.writeUInt16LE(0xffff,5);h.writeUInt16LE(0xffff,7);h.writeUInt32LE(rProps.length,18);return frame(11,Buffer.concat([h,Buffer.from(rProps,'latin1'),c]));};
      const um=new Map(streams);
      um.set('tracks6/data',freeTrack);um.set('tracks6/header',count(1));
      um.set('arcs6/data',frame(1,arcGeom));um.set('arcs6/header',count(1));
      um.set('components6/data',props('X=10mil|Y=20mil|LAYER=TOP|SOURCEDESIGNATOR=R1|PATTERN=R|UNIONINDEX=2'));
      um.set('polygons6/data',props('LAYER=TOP|NET=GND|UNIONINDEX=2|KIND0=0|VX0=0mil|VY0=0mil|KIND1=0|VX1=100mil|VY1=0mil|KIND2=0|VX2=100mil|VY2=100mil'));
      um.set('regions6/data',mkReg(flatC));um.set('regions6/header',count(1));
      um.set('shapebasedregions6/data',mkReg(shapeC));um.set('shapebasedregions6/header',count(1));
      um.set('unionnames/data',count(0));um.set('unionnames/header',count(1));
      um.set('smartunions/data',props('UNIONINDEX=9'));
      const uDoc=read(um);
      const uTrack=uDoc.items.find(i=>i.sourceRecord==='tracks6/data#0'),uArc=uDoc.items.find(i=>i.sourceRecord==='arcs6/data#0');
      const uPart=uDoc.items.find(i=>i.sourceRecord==='components6/data#0'),uPoly=uDoc.items.find(i=>i.sourceRecord==='polygons6/data#0');
      const uReg=uDoc.items.find(i=>i.sourceRecord==='regions6/data#0'||i.sourceRecord==='shapebasedregions6/data#0'),uVia=uDoc.items.find(i=>i.sourceRecord==='vias6/data#0');
      const up=WafflePCBPatch.plan(um,[
        {before:uTrack,after:{...clone(uTrack),unionId:'union-new'}},
        {before:uArc,after:{...clone(uArc),unionId:'union-new'}},
        {before:uPart,after:{...clone(uPart),unionId:undefined}},
        {before:uPoly,after:{...clone(uPoly),unionId:'union-new'}},
        {before:uReg,after:{...clone(uReg),unionId:undefined}},
      ],{beforeDoc:uDoc,afterDoc:uDoc});
      const uOut=new Map([...um,...up.replacements]),uAfter=read(uOut);
      assert.equal(uAfter.items.find(i=>i.sourceRecord==='tracks6/data#0').unionId,uAfter.items.find(i=>i.sourceRecord==='arcs6/data#0').unionId);
      assert.equal(uAfter.items.find(i=>i.sourceRecord==='components6/data#0').unionId,undefined);
      assert.equal(uAfter.items.find(i=>i.sourceRecord==='regions6/data#0'||i.sourceRecord==='shapebasedregions6/data#0').unionId,undefined);
      assert.equal(Buffer.from(uOut.get('unionnames/data')).readUInt32LE(0),1);
      assert.throws(()=>WafflePCBPatch.plan(um,[{before:uVia,after:{...clone(uVia),unionId:'union-new'}}],{beforeDoc:uDoc,afterDoc:uDoc}),/Adding a source object to a union/);
      const sm=new Map(um);sm.set('tracks6/data',Buffer.from(freeTrack));sm.get('tracks6/data').writeUInt32LE(9,5+36);
      assert.throws(()=>WafflePCBPatch.plan(sm,[{before:{...uTrack,unionId:'u9'},after:{...clone(uTrack),unionId:undefined}}],{beforeDoc:uDoc,afterDoc:uDoc}),/SmartUnion/);
      // SmartUnions/Data records may repeat UNIONINDEX/FUNIONINDEX inside embedded sub-object property blocks.
      const suMulti=new Map(um);
      suMulti.set('smartunions/data',Buffer.concat([props('|UNIONINDEX=7|OBJECTKIND=LengthTuning|UNIONINDEX=42'),props('|FUNIONINDEX=99|UNIONINDEX=15')]));
      const upMulti=WafflePCBPatch.plan(suMulti,[{before:clone(uTrack),after:{...clone(uTrack),unionId:'new-u'}},{before:clone(uArc),after:{...clone(uArc),unionId:'new-u'}}],{beforeDoc:uDoc,afterDoc:uDoc});
      const unMulti=Buffer.from(upMulti.replacements.get('unionnames/data'));
      assert.equal(unMulti.readUInt32LE(4),100);
    }
    // Footprint deletion removes owned primitives and renumbers WideStrings6, LettersGeometry, PrimitiveParameters, DrillManager, Guid and Info streams.
    {
      const count=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
      const mkSub=buf=>{const l=Buffer.alloc(4);l.writeUInt32LE(buf.length,0);return Buffer.concat([l,buf]);};
      const mkText=(owner,wsIdx,txt)=>{
        const g=Buffer.alloc(240,0);g[0]=3;g[1]=12;g.writeUInt16LE(0xffff,3);g.writeUInt16LE(0xffff,5);g.writeUInt16LE(owner,7);g.writeUInt32LE(wsIdx,115);g.writeUInt32LE(0x01000001,226);
        return Buffer.concat([Buffer.from([5]),mkSub(g),mkSub(Buffer.from(String.fromCharCode(txt.length)+txt,'latin1'))]);
      };
      const ws=(idx,val)=>{const u=Buffer.from(val+'\0','utf16le'),h=Buffer.alloc(8);h.writeUInt32LE(idx,0);h.writeUInt32LE(u.length,4);return Buffer.concat([h,u]);};
      const mkPad=owner=>{
        const name=Buffer.from('\x011','latin1'),z=Buffer.alloc(1),main=Buffer.alloc(120,0);
        main[0]=1;main[1]=12;main.writeUInt16LE(0xffff,3);main.writeUInt16LE(0xffff,5);main.writeUInt16LE(owner,7);main.writeUInt32LE(0x01000001,114);
        return Buffer.concat([Buffer.from([2]),mkSub(name),mkSub(z),mkSub(z),mkSub(z),mkSub(main),mkSub(Buffer.alloc(275,0))]);
      };
      const guidRow=(code,idx,tag)=>{const b=Buffer.alloc(24,tag);b.writeUInt32LE(code,0);b.writeUInt32LE(idx,4);return b;};
      const letterRec=(ti,tag)=>{const g=Buffer.alloc(22+8,tag);g.writeUInt32LE(8,14);const o=Buffer.alloc(8);o.writeUInt32LE(1,0);o.writeUInt32LE(ti,4);return Buffer.concat([count(1),g,o]);};
      const drillData=Buffer.concat([Buffer.from([0xff,0xff,0xff,0xff]),count(1),props('DRILL=10mil'),count(2),count(0),count(1),count(0),count(0)]);
      const dm=new Map(streams);
      dm.set('components6/data',Buffer.concat([props('X=10mil|Y=20mil|LAYER=TOP|SOURCEDESIGNATOR=U1|PATTERN=P'),props('X=30mil|Y=40mil|LAYER=TOP|SOURCEDESIGNATOR=U2|PATTERN=P')]));
      dm.set('components6/header',count(2));
      dm.set('tracks6/data',Buffer.alloc(0));dm.set('tracks6/header',count(0));
      dm.set('vias6/data',Buffer.alloc(0));dm.set('vias6/header',count(0));
      dm.set('pads6/data',Buffer.concat([mkPad(0),mkPad(1)]));dm.set('pads6/header',count(2));
      dm.set('texts6/data',Buffer.concat([mkText(0,0,'U1'),mkText(1,1,'U2')]));dm.set('texts6/header',count(2));
      dm.set('widestrings6/data',Buffer.concat([ws(0,'U1'),ws(1,'U2')]));dm.set('widestrings6/header',count(2));
      dm.set('lettersgeometry/data',Buffer.concat([letterRec(0,1),letterRec(1,2)]));dm.set('lettersgeometry/header',count(2));
      dm.set('primitiveparameters/data',Buffer.concat([props('PRIMITIVEID=Component|ID=Component#0|COUNT=1'),props('KEY=A|VALUE=1'),props('PRIMITIVEID=Component|ID=Component#1|COUNT=1'),props('KEY=B|VALUE=2')]));
      dm.set('primitiveparameters/header',count(2));
      dm.set('drillmanager/data',drillData);dm.set('drillmanager/header',count(1));
      dm.set('primitiveguids/data',Buffer.concat([guidRow(0x1105,0,1),guidRow(0x1105,1,2),guidRow(0x0309,0,3),guidRow(0x0309,1,4),guidRow(0x0e02,0,5),guidRow(0x0e02,1,6)]));
      dm.set('primitiveguids/header',count(6));
      dm.set('uniqueidprimitiveinformation/data',Buffer.concat([props('PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Component|UNIQUEID=A'),props('PRIMITIVEINDEX=1|PRIMITIVEOBJECTID=Component|UNIQUEID=B'),props('PRIMITIVEINDEX=1|PRIMITIVEOBJECTID=Text|UNIQUEID=T2')]));
      dm.set('uniqueidprimitiveinformation/header',count(3));
      dm.set('sharedunion/data',props('OBJECTID=Component|PRIMITIVEINDEX=1|UNIONINDEX=4'));
      dm.set('sharedunion/header',count(1));
      dm.set('waivedviolations/data',Buffer.concat([props('PRIM1KIND=Text|PRIM1INDEX=1|PRIM2KIND=Pad|PRIM2INDEX=0'),props('PRIM1KIND=Component|PRIM1INDEX=1|PRIM2KIND=Pad|PRIM2INDEX=1')]));
      dm.set('waivedviolations/header',count(2));
      const dDoc=read(dm),u1=dDoc.items.find(i=>i.kind==='part'&&i.ref==='U1');
      const dp=WafflePCBPatch.plan(dm,[],{beforeDoc:dDoc,afterDoc:{...dDoc,items:dDoc.items.filter(i=>i!==u1)},removals:[u1]});
      const dOut=new Map([...dm,...dp.replacements]),dAfter=read(dOut);
      assert.equal(dAfter.items.filter(i=>i.kind==='part').length,1);
      assert.equal(dAfter.items.find(i=>i.kind==='part').ref,'U2');
      assert.equal(Buffer.from(dOut.get('widestrings6/header')).readUInt32LE(0),1);
      assert.equal(Buffer.from(dOut.get('widestrings6/data')).readUInt32LE(0),0);
      assert.equal(Buffer.from(dOut.get('texts6/data')).readUInt32LE(5+115),0);
      assert.equal(Buffer.from(dOut.get('lettersgeometry/header')).readUInt32LE(0),2);
      assert.equal(Buffer.from(dOut.get('lettersgeometry/data')).readUInt32LE(34),0);
      assert.equal(Buffer.from(dOut.get('lettersgeometry/data')).readUInt32LE(34+4+34+4),0);
      assert.equal(Buffer.from(dOut.get('primitiveparameters/header')).readUInt32LE(0),1);
      assert.ok(Buffer.from(dOut.get('primitiveparameters/data')).toString('latin1').includes('Component#0'));
      const dmOut=Buffer.from(dOut.get('drillmanager/data'));
      assert.equal(dmOut.readUInt32LE(8+props('DRILL=10mil').length),1);
      assert.equal(dmOut.readUInt32LE(8+props('DRILL=10mil').length+4),0);
      assert.equal(Buffer.from(dOut.get('uniqueidprimitiveinformation/header')).readUInt32LE(0),2);
      assert.ok(!Buffer.from(dOut.get('uniqueidprimitiveinformation/data')).toString('latin1').includes('UNIQUEID=A'));
      assert.ok(Buffer.from(dOut.get('uniqueidprimitiveinformation/data')).toString('latin1').includes('PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Component|UNIQUEID=B'));
      assert.ok(Buffer.from(dOut.get('uniqueidprimitiveinformation/data')).toString('latin1').includes('PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Text|UNIQUEID=T2'));
      assert.ok(Buffer.from(dOut.get('sharedunion/data')).toString('latin1').includes('PRIMITIVEINDEX=0'));
      assert.equal(Buffer.from(dOut.get('waivedviolations/header')).readUInt32LE(0),1);
      assert.ok(Buffer.from(dOut.get('waivedviolations/data')).toString('latin1').includes('PRIM1KIND=Component|PRIM1INDEX=0|PRIM2KIND=Pad|PRIM2INDEX=0'));
      assert.equal(Buffer.from(dOut.get('primitiveguids/header')).readUInt32LE(0),3);
      assert.equal(dp.renamed.get('components6/data#1'),'components6/data#0');
      // The row of an empty text is its length alone, with no bytes: here the text of the part that stays.
      {
        const empty=count(1),length=count(2),dmEmpty=new Map(dm);
        dmEmpty.set('texts6/data',Buffer.concat([mkText(0,0,'U1'),mkText(1,1,'')]));dmEmpty.set('widestrings6/data',Buffer.concat([ws(0,'U1'),empty,length]));
        const eDoc=read(dmEmpty),e1=eDoc.items.find(i=>i.kind==='part'&&i.ref==='U1');
        const plan=WafflePCBPatch.plan(dmEmpty,[],{beforeDoc:eDoc,afterDoc:{...eDoc,items:eDoc.items.filter(i=>i!==e1)},removals:[e1]});
        assert.deepEqual(Buffer.from(plan.replacements.get('widestrings6/data')),Buffer.concat([count(0),length]));
      }
      const dmDim=new Map(dm);dmDim.set('widestrings6/data',Buffer.concat([ws(0,'U1'),ws(1,'U2'),ws(2,'DIM')]));dmDim.set('widestrings6/header',count(3));
      assert.throws(()=>WafflePCBPatch.plan(dmDim,[],{beforeDoc:dDoc,afterDoc:dDoc,removals:[u1]}),/WideStrings6 contains entries referenced outside Texts6/);
      const dmLinks=new Map(dm);dmLinks.set('padviacachelibrarylinkssection/data',Buffer.alloc(10,0));dmLinks.set('padviacachelibrarylinkssection/header',count(1));
      assert.throws(()=>WafflePCBPatch.plan(dmLinks,[],{beforeDoc:dDoc,afterDoc:{...dDoc,items:dDoc.items.filter(i=>i!==u1)},removals:[u1]}),/padviacachelibrarylinkssection/);
      const pvLinks=new Map(streams);pvLinks.set('padviacachelibrarylinkssection/data',Buffer.alloc(10,0));pvLinks.set('padviacachelibrarylinkssection/header',count(1));
      assert.throws(()=>WafflePCBPatch.plan(pvLinks,[],{beforeDoc:original,afterDoc:original,removals:[via]}),/padviacachelibrarylinkssection/);
      const ufData=Buffer.concat([count(4),props('|DEADCOPPER=TRUE')]);
      const dpData=props('|SELECTION=FALSE|LAYER=TOP|LOCKED=FALSE|POLYGONOUTLINE=FALSE|USERROUTED=TRUE|KEEPOUT=FALSE|UNIONINDEX=0|POSITIVENETNAME=USB_P|NEGATIVENETNAME=USB_N|NAME=USB|GATHERCONTROL=FALSE|UNIQUEID=DP1');
      const dmMeta=new Map(dm);
      dmMeta.set('unionfeatures/data',ufData);dmMeta.set('unionfeatures/header',count(1));
      dmMeta.set('differentialpairs6/data',dpData);dmMeta.set('differentialpairs6/header',count(1));
      const dmMove=WafflePCBPatch.plan(dmMeta,[{before:u1,after:{...u1,x:u1.x+1}}],{beforeDoc:dDoc,afterDoc:dDoc});
      assert.ok(dmMove.records.includes('components6/data#0'));
      const dmDel=WafflePCBPatch.plan(dmMeta,[],{beforeDoc:dDoc,afterDoc:{...dDoc,items:dDoc.items.filter(i=>i!==u1)},removals:[u1]});
      assert.equal(dmDel.replacements.has('unionfeatures/data'),false);
      assert.equal(dmDel.replacements.has('differentialpairs6/data'),false);
      assert.equal(dmDel.renamed.get('components6/data#1'),'components6/data#0');
      const pvMeta=new Map(streams);
      pvMeta.set('unionfeatures/data',ufData);pvMeta.set('unionfeatures/header',count(1));
      pvMeta.set('differentialpairs6/data',dpData);pvMeta.set('differentialpairs6/header',count(1));
      const pvDel=WafflePCBPatch.plan(pvMeta,[],{beforeDoc:original,afterDoc:original,removals:[via],additions:[{...tracks[0],id:'meta-t',sourceRecord:undefined,points:[[1,1],[2,1]]}]});
      assert.ok(pvDel.records.some(r=>r.startsWith('vias6/data#')));
      assert.ok(pvDel.records.some(r=>r.startsWith('tracks6/data#')));
      // 186-byte Pads6 geometry records (185-byte layout + trailing byte) support move, quarter turn, and board-side flip.
      const mkPad186=owner=>{
        const name=Buffer.from('\x011','latin1'),z=Buffer.alloc(1),main=Buffer.alloc(186,0);
        main[0]=1;main[1]=12;main.writeUInt16LE(0xffff,3);main.writeUInt16LE(0xffff,5);main.writeUInt16LE(owner,7);
        main.writeInt32LE(200000,32);main.writeInt32LE(200000,36);main.writeInt32LE(400000,40);main.writeInt32LE(400000,44);
        main.writeUInt32LE(0x01000001,114);
        return Buffer.concat([Buffer.from([2]),mkSub(name),mkSub(z),mkSub(z),mkSub(z),mkSub(main),mkSub(Buffer.alloc(275,0))]);
      };
      const mkText186=(owner,wsIdx,txt)=>{
        const g=Buffer.alloc(240,0);g[0]=33;g[1]=12;g.writeUInt16LE(0xffff,3);g.writeUInt16LE(0xffff,5);g.writeUInt16LE(owner,7);g.writeUInt32LE(wsIdx,115);g.writeUInt32LE(0x01030006,226);
        return Buffer.concat([Buffer.from([5]),mkSub(g),mkSub(Buffer.from(String.fromCharCode(txt.length)+txt,'latin1'))]);
      };
      const dm186=new Map(dm);
      dm186.set('components6/data',Buffer.concat([props('X=10mil|Y=20mil|LAYER=TOP|ROTATION= 0.00000000000000E+0000|SOURCEDESIGNATOR=U1|PATTERN=P'),props('X=30mil|Y=40mil|LAYER=TOP|ROTATION= 0.00000000000000E+0000|SOURCEDESIGNATOR=U2|PATTERN=P')]));
      dm186.set('pads6/data',Buffer.concat([mkPad186(0),mkPad186(1)]));
      dm186.set('texts6/data',Buffer.concat([mkText186(0,0,'U1'),mkText186(1,1,'U2')]));
      const d186=read(dm186),p186=d186.items.find(i=>i.kind==='part'&&i.ref==='U1');
      const moved186=WafflePCBPatch.plan(dm186,[{before:p186,after:{...clone(p186),x:p186.x+.254,y:p186.y-.508,angle:((p186.angle||0)+90)%360,layer:'Bottom'}}],{beforeDoc:d186,afterDoc:d186});
      const out186=new Map([...dm186,...moved186.replacements]),r186=read(out186).items.find(i=>i.sourceRecord===p186.sourceRecord);
      assert.ok(Math.abs(r186.x-(p186.x+.254))<1e-6 && Math.abs(r186.y-(p186.y-.508))<1e-6);
      assert.equal(((r186.angle%360)+360)%360,90);
      assert.equal(r186.layer,'Bottom');

      // P0-20: secCount("widestrings6") without WideStrings6/Header must treat empty string (size=2) as 0 payload bytes, matching R.wideStringRows.
      const mkWs=(idx,str)=>{
        const sz=(str.length+1)*2,b=Buffer.alloc(8+(str?sz:0));
        b.writeUInt32LE(idx,0);b.writeUInt32LE(sz,4);
        for(let i=0;i<str.length;i++)b.writeUInt16LE(str.charCodeAt(i),8+i*2);
        return b;
      };
      const dmWs=new Map(dm186);
      dmWs.set('widestrings6/data',Buffer.concat([mkWs(0,''),mkWs(1,''),mkWs(2,'U1')]));
      dmWs.delete('widestrings6/header');
      const dWs=read(dmWs);
      const newDef={id:'def-ws',name:'WSFP',footprint:{name:'WSFP',pads:[{number:'1',x:0,y:0,w:1,h:1,shape:'rect',layer:'Top'}],shapes:[]}};
      const newPart={id:'part-ws',kind:'part',def:'def-ws',ref:'R99',value:'10k',x:5,y:5,angle:0,layer:'Top',pinNets:{}};
      const wsPlan=WafflePCBPatch.plan(dmWs,[],{beforeDoc:dWs,afterDoc:{...dWs,items:[...dWs.items,newPart]},additions:[newPart],afterDefs:new Map([[newDef.id,newDef]])});
      const decodedWs=WaffleAltiumRecords.wideStrings(wsPlan.replacements.get('widestrings6/data'));
      assert.ok(decodedWs,'WideStrings6/Data after adding footprint must remain valid without header');
      assert.equal(decodedWs.get(0),'','existing empty WideStrings6 entry preserved at index 0');
      assert.equal(decodedWs.get(1),'','existing empty WideStrings6 entry preserved at index 1');
      assert.equal(decodedWs.get(2),'U1','existing non-empty WideStrings6 entry preserved at index 2');
      assert.equal(decodedWs.get(3),'R99','added designator starts at index 3 without offset corruption');
      assert.equal(decodedWs.get(4),'10k','added comment follows at index 4');

      // S4-1: WideStrings6/Data must be validated even when WideStrings6/Header IS present (header count mismatch or malformed framing fails loudly).
      const dmWsMismatch=new Map(dm186);
      dmWsMismatch.set('widestrings6/data',Buffer.concat([mkWs(0,'U1'),mkWs(1,'U2')]));
      dmWsMismatch.set('widestrings6/header',count(5));
      assert.throws(()=>WafflePCBPatch.plan(dmWsMismatch,[],{beforeDoc:dWs,afterDoc:{...dWs,items:[...dWs.items,newPart]},additions:[newPart],afterDefs:new Map([[newDef.id,newDef]])}),/record count differs|WideStrings6/i,'header count mismatch in WideStrings6 fails loudly');
      const dmWsCorrupt=new Map(dm186);
      dmWsCorrupt.set('widestrings6/data',Buffer.concat([mkWs(0,'U1'),Buffer.from([0xde,0xad,0xbe])]));
      dmWsCorrupt.set('widestrings6/header',count(1));
      assert.throws(()=>WafflePCBPatch.plan(dmWsCorrupt,[],{beforeDoc:dWs,afterDoc:{...dWs,items:[...dWs.items,newPart]},additions:[newPart],afterDefs:new Map([[newDef.id,newDef]])}),/Unfamiliar WideStrings6/i,'malformed/trailing bytes in WideStrings6/Data fail loudly even when Header is present');
    }
  }
  return {tracks:tracks.length,vias:original.items.filter(i=>i.kind==='via').length,changed:plan.changes.length};
}
check(sample());
const idx=process.argv.indexOf('--fixtures');if(idx>=0){const bytes=fs.readFileSync(path.join(process.argv[idx+1],'qfsae-0.PcbDoc'));const out=check(WaffleAltiumIO.streams(bytes),true);assert.equal(out.tracks,501);assert.equal(out.vias,53);console.log('PDP V3:',out.tracks,'tracks,',out.vias,'vias;',out.changed,'fields verified.');}
console.log('PASS native copper edits, existing nets, fixed-point precision, both layer IDs, simple via pad stacks, source boundaries and rejection cases.');
