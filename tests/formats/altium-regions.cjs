"use strict";
// Altium saves editable region outlines and the last tessellation in parallel streams.
// Exercise the binary reader, footprint transforms, pour solver, film and ASCII re-import.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const name of ["model","board-shape","board-shape-sources","altium-ids","pcb-pours","pcb-import","io","pcb-appearance","spatial","stackup",
  "polygon-pour","rigid-flex","pcb-draw","pcb-text","rules","zip","fab-outputs","altium-rule-conversion","altium-export","ipc2581","source-file","sch-import","sch-patch","pcb-patch","source-copy"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
const A=Waffle, B=WaffleBoardShape, U=.00000254, none=65535;
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const tick=x=>Math.round(x/U);
function props(text) {
  const v=Buffer.from("|"+text+"\0","latin1"), n=Buffer.alloc(4);
  n.writeUInt32LE(v.length);return Buffer.concat([n,v]);
}
function vertices(points) {
  const b=Buffer.alloc(4+16*points.length);b.writeUInt32LE(points.length);
  points.forEach(([x,y],i)=>{b.writeDoubleLE(tick(x),4+16*i);b.writeDoubleLE(tick(y),12+16*i);});
  return b;
}
function raw(outer,holes=[],{shape=false,arc,layer=1,v7=layer,kind=0,cut=false,keep=false,scope,resolution,cavity,owner=none,polygon=none,net=none,teardrop=false}={}) {
  const h=Buffer.alloc(18);h[0]=layer;h[1]=teardrop?16:0;h[2]=keep?2:0;h.writeUInt16LE(net,3);h.writeUInt16LE(polygon,5);h.writeUInt16LE(owner,7);h.writeUInt16LE(holes.length,14);
  let edge=vertices(outer);
  if(shape){
    edge=Buffer.alloc(4+37*(outer.length+1));edge.writeUInt32LE(outer.length);
    [...outer,outer[0]].forEach(([x,y],j)=>{
      const k=4+37*j;edge.writeInt32LE(tick(x),k+1);edge.writeInt32LE(tick(y),k+5);
      if(arc&&j===0){edge[k]=1;edge.writeInt32LE(tick(arc.x),k+9);edge.writeInt32LE(tick(arc.y),k+13);
        edge.writeInt32LE(tick(arc.r),k+17);edge.writeDoubleLE(arc.sa,k+21);edge.writeDoubleLE(arc.ea,k+29);}
    });
  }
  const p=["V7_LAYER="+v7,"KIND="+kind,"ISSHAPEBASED="+(arc?"TRUE":"FALSE"),"SUBPOLYINDEX="+(polygon===none?-1:0)];
  if(cut)p.push("ISBOARDCUTOUT=TRUE");if(scope!=null)p.push("KEEPOUTRESTRICTIONS="+scope);
  if(resolution!=null)p.push("ARCRESOLUTION="+resolution);
  if(cavity!=null)p.push("CAVITYHEIGHT="+cavity);
  const data=Buffer.concat([h,props(p.join("|")),edge,...holes.map(vertices)]),head=Buffer.alloc(5);
  head[0]=11;head.writeUInt32LE(data.length,1);return Buffer.concat([head,data]);
}
const boardFields="VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=30mm|VX3=0mm|VY3=30mm";
function read(flat,shape,extra=[]) {
  const streams=new Map([["board6/data",props(boardFields)],["nets6/data",props("NAME=GND")],
    ["components6/data",props("SOURCEDESIGNATOR=U1|PATTERN=Test|X=6mm|Y=6mm|LAYER=TOP|ROTATION=90")],...extra]);
  if(flat.length)streams.set("regions6/data",Buffer.concat(flat));
  if(shape.length)streams.set("shapebasedregions6/data",Buffer.concat(shape));
  return WafflePCB.read("Regions.PcbDoc",streams,null);
}
function project(input) {const p=A.project("Regions",input.library);p.documents=input.documents;return p;}
function ascii(p) {const out=WaffleAltiumExport.exportBoard(p,p.documents[0]);return {out,back:project(WaffleAltiumIO.read("Regions.PcbDoc",out.bytes))};}

{
  // Altium marks the regions it draws as teardrops. They join the teardrop tools and queries, one group each, and are
  // not taken for one of Waffle's own, which names its track. An ordinary region stays as it is.
  const drops=[rect(3,3,1,1),rect(8,3,1,1)],read1=()=>read([...drops,rect(3,8,1,1)].map((r,k)=>raw(r,[],{teardrop:k<2,net:0})),[]).documents[0].items.filter(i=>i.kind==="graphic");
  const items=read1(),groups=items.map(i=>i.groupId);
  assert.deepEqual(items.map(i=>[/^teardrop:/.test(i.groupId||""),i.teardrop]),[[true,undefined],[true,undefined],[false,undefined]]);
  assert.notEqual(groups[0],groups[1]);assert.deepEqual(read1().map(i=>i.groupId),groups,"the same file gives the same groups");
  assert.deepEqual(WaffleRules.staleTeardrops({items},new Map()),[]);
}
{
  // Synthetic source records using the independently documented binary
  // primitive layouts. Geometry and names are authored here.
  const formats = {arcs: [1, 56], tracks: [4, 45], fills: [6, 46]};
  function keepout(family, mask, layer = 1, flagged = true) {
    const [type, offset] = formats[family], legacy = mask === undefined;
    const data = Buffer.alloc(legacy ? offset : offset + 4);
    data[0] = layer;
    data[1] = 4;
    data[2] = flagged ? 2 : 0;
    for (const field of [3, 5, 7]) data.writeUInt16LE(none, field);
    data.writeInt32LE(tick(6), 13);
    data.writeInt32LE(tick(6), 17);
    if (type === 1) {
      data.writeInt32LE(tick(2), 21);
      data.writeDoubleLE(180, 33);
      data.writeInt32LE(tick(.2), 41);
    } else {
      data.writeInt32LE(tick(10), 21);
      data.writeInt32LE(tick(10), 25);
      if (type === 4) data.writeInt32LE(tick(.2), 29);
    }
    data.writeUInt32LE(layer === 56 ? 0x0103000d : 0x01000001, offset - 4);
    if (!legacy) data[offset] = mask;
    const header = Buffer.alloc(5);
    header[0] = type;
    header.writeUInt32LE(data.length, 1);
    return Buffer.concat([header, data]);
  }
  const board = (family, mask, layer, modern = true, active = true) => project(read([], [],
    [[family + (modern ? "6": "") + "/data", keepout(family, mask, layer, active)]]));
  const area = p => p.documents[0].items.find(i => i.keepout || i.layer === "Keepout");
  for (const family of Object.keys(formats)) {
    for (const mask of [0x10, 0x1f, 0]) {
      const p = board(family, mask);
      assert.equal(area(p).keepoutRestrictions, mask, family + " preserves the V7 restriction byte");
      assert.equal(area(ascii(p).back).keepoutRestrictions, mask, family + " preserves the restriction via ASCII export");
    }
    assert.equal(area(board(family, undefined)).keepoutRestrictions, undefined, family + " without a restriction byte");
    assert.equal(area(board(family, 0x90)).keepoutRestrictions, undefined, family + " with an unknown bit");
    assert.equal(area(board(family, 0x10, 1, false)).keepoutRestrictions, undefined, family + " in an unversioned stream");
    assert.equal(area(board(family, 0x10, 33)).keepoutRestrictions, undefined, family + " on a non-signal layer");
    assert.equal(area(board(family, 0, 56)).keepoutRestrictions, undefined, family + " on the dedicated Keep-Out layer");
    assert.equal(area(board(family, 0x10, 1, true, false)), undefined, family + " ordinary copper");
  }
  for (const m of ["sha256", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const C = WaffleFormat2, M = WaffleFormat2Model, R = WaffleRules;
  function restore(input) {
    const native = M.fromEditor(input);
    const {project: reopened, members} = M.manifest(M.parse(C.serialize(native.manifest)));
    for (const {path, file} of native.files) {
      const ref = members.find(m => m.path === path);
      if (ref?.kind === "pcb") reopened.documents.push(M.document(M.parse(C.serialize(file)), {name: ref.name}));
    }
    return reopened;
  }
  const track = {id:"track", kind:"track", layer:"Top", net:"SIG", points:[[5,-8], [11,-8]], width:.2};
  const through = {id:"through", kind:"pad", layer:"Multi", net:"SIG", number:"1", x:8, y:-8, drill:.3, w:.7, h:.7, shape:"round"};
  const smd = {...through, id:"smd", layer:"Top", drill:0};
  function forbidden(p, item) {
    const d = p.documents[0], doc = {...d, items: [...d.items, item]};
    return R.drc(doc, new Map(), R.create(), {types:["clearance"], project:p}).violations
      .filter(i => i.what === "Keep-out").map(i => i.id);
  }
  const p = board("fills", 0x10), reopened = restore(p);
  for (const subject of [p, reopened, ascii(reopened).back]) {
    assert.equal(area(subject).keepoutRestrictions, 0x10);
    assert.deepEqual(forbidden(subject, track), []);
    assert.deepEqual(forbidden(subject, through), ["through"]);
    assert.deepEqual(forbidden(subject, smd), []);
  }
  for (const fallback of [0x1f, undefined, 0x90]) {
    const p = board("fills", fallback);
    assert.deepEqual(forbidden(p, track), ["track"]);
    assert.deepEqual(forbidden(p, through), ["through"]);
  }
}

const curved=[[8,4],[8,12],[4,12],[4,4]],arc={x:8,y:8,r:4,sa:270,ea:90},hole=rect(6,7,1,1);
{
  const opts={arc,cut:true,keep:true,layer:74,resolution:"0.5mil"};
  for(const reverse of [false,true]){
    const points=reverse?[curved[1],curved[0],curved[3],curved[2]]:curved;
    const [start,...rest]=points;
    const onArc=degrees=>[arc.x+arc.r*Math.cos(A.rad(degrees)),arc.y+arc.r*Math.sin(A.rad(degrees))];
    const samples=(reverse?[45,0,315]:[315,0,45]).map(onArc);
    const flat=[[start[0]+2*U,start[1]],...samples,...rest];
    const shape=raw(points,[],{...opts,shape:true});
    const boardSource=read([raw(flat,[],opts)],[shape]);
    const board=B.fresh(boardSource.documents[0]);
    assert.equal(board.cutouts.length,1,"Native anchors with two ticks of rounding represent one cutout");
    assert.equal(board.cutouts[0].filter(segment=>segment.kind==="arc").length,1,"Keep the directed authored arc");
    assert.ok(boardSource.notes.some(s=>s.startsWith("1 paired region")));
    const requireBoth=(vertices,settings,message)=>{
      const other=read([raw(vertices,[],settings)],[shape]);
      assert.equal(B.fresh(other.documents[0]).cutouts.length,2,message);
    };
    requireBoth([flat[0],...samples.slice().reverse(),...rest],opts,"The same arc points in a different sweep order remain a separate path");
    requireBoth([flat[0],...samples.map(([x,y])=>[2*arc.x-x,y]),...rest],opts,"The complementary arc remains a separate path");
    requireBoth([flat[0],...samples.map(([x,y])=>[x+.020,y]),...rest],opts,"A distinct curve beyond the stated facet resolution remains a separate path");
    requireBoth(flat,{...opts,scope:2},"Different source purpose flags prevent merging");
    requireBoth(flat,{...opts,cavity:"0.1mm"},"An extra cavity depth property prevents merging");
  }
}
{
  // Stored silkscreen polygon faces are editable artwork. Flattened and
  // authored twins make one face, and a shelved owner contributes nothing.
  const outline=rect(2,3,9,8), opening=rect(4,5,1,1);
  const mark=props("POLYGONTYPE=Polygon|LAYER=TOPOVERLAY|HATCHSTYLE=Solid|SHELVED=FALSE|"+boardFields);
  const hidden=props("POLYGONTYPE=Polygon|LAYER=BOTTOMOVERLAY|HATCHSTYLE=Solid|SHELVED=TRUE|"+boardFields);
  const p=project(read([raw(outline,[opening],{polygon:0,layer:33}),raw(outline,[],{polygon:1,layer:34})],
    [raw(outline,[opening],{polygon:0,layer:33,shape:true})],[["polygons6/data",Buffer.concat([mark,hidden])]]));
  const d=p.documents[0], art=d.items.filter(item=>item.kind==="graphic");
  assert.equal(art.length,1);
  assert.equal(art[0].layer,"Silk");
  assert.equal(art[0].regionShape.cutouts.length,1);
  assert.equal(d.pcbDrawing.pours,undefined);
  const fab=WaffleFabOutputs.analyse(p,d.id);
  const [face]=fab.layers.get("Silk").filter(f=>f.t==="region");
  assert.equal(face.holes.length,1);
  // Solid polygons on solder mask and paste layers (an exposed-copper logo is a netless pour on copper
  // plus the same outline on the mask) are artwork too: their stored faces become mask and paste openings.
  const film=(name,layer)=>props("POLYGONTYPE=Polygon|LAYER="+name+"|HATCHSTYLE=Solid|SHELVED=FALSE|POUROVER=FALSE|POUROVERSTYLE=2|"+boardFields);
  const masked=read([raw(outline,[opening],{polygon:0,layer:37}),raw(outline,[],{polygon:1,layer:38}),raw(outline,[],{polygon:2,layer:35})],[],
    [["polygons6/data",Buffer.concat([film("TOPSOLDER"),film("BOTTOMSOLDER"),film("TOPPASTE")])]]);
  const md=project(masked).documents[0],faces=md.items.filter(item=>item.kind==="graphic"&&item.fill);
  assert.deepEqual(faces.map(f=>f.layer).sort(),["Bottom mask","Top mask","Top paste"]);
  assert.equal(md.items.filter(item=>item.kind==="polygon").length,0,"no electrical pour on a mask or paste layer");
  assert(masked.notes.includes("3 stored polygon regions on non-copper layers imported as artwork (Top mask 1, Bottom mask 1, Top paste 1)."),masked.notes.join(" | "));
  assert(!masked.notes.some(n=>/unsupported polygon record|polygon-owned regions omitted/i.test(n)),masked.notes.join(" | "));
  const openings=WaffleFabOutputs.analyse(project(masked),md.id).layers;
  assert.equal(openings.get("Top mask").filter(f=>f.t==="region")[0].holes.length,1,"the mask opening keeps its hole");
  assert.equal(openings.get("Top paste").filter(f=>f.t==="region").length,1);
  // Solid polygons on mechanical layers (Mechanical 1, Mechanical 2..16 and high mechanical >16)
  // import their stored fills as artwork on the exact mapped mechanical layer; hatched/shelved/keepout stay dropped.
  const mech=(extra)=>props("POLYGONTYPE=Polygon|HATCHSTYLE=Solid|SHELVED=FALSE|"+extra+"|"+boardFields);
  const mechBoard=read([
    raw(outline,[opening],{polygon:0,layer:57}),
    raw(outline,[],{polygon:1,layer:69}),
    raw(outline,[],{polygon:2,layer:72,v7:"MECHANICAL20"}),
    raw(outline,[],{polygon:3,layer:58})
  ],[],[["polygons6/data",Buffer.concat([
    mech("LAYER=MECHANICAL1"),
    mech("LAYER=MECHANICAL13"),
    mech("LAYER=MECHANICAL16|LAYER_V7=MECHANICAL20"),
    props("POLYGONTYPE=Polygon|LAYER=MECHANICAL2|HATCHSTYLE=90Degree|SHELVED=FALSE|"+boardFields)
  ])]]);
  const mechDoc=project(mechBoard).documents[0], mechFaces=mechDoc.items.filter(item=>item.kind==="graphic"&&item.fill);
  assert.deepEqual(mechFaces.map(f=>f.layer),["Mechanical","Mechanical 13","MECHANICAL20"]);
  assert.equal(mechFaces[0].regionShape.cutouts.length,1,"mechanical artwork polygon keeps its hole");
  assert.equal(mechDoc.items.filter(item=>item.kind==="polygon").length,0,"no electrical pour on a mechanical layer");
  assert(mechBoard.notes.includes("3 stored polygon regions on non-copper layers imported as artwork (Mechanical 1, Mechanical 13 1, MECHANICAL20 1)."),mechBoard.notes.join(" | "));
  assert(!mechBoard.notes.some(n=>/Omitted polygons6/i.test(n)),"polygons6 marked mapped when artwork regions are imported: "+mechBoard.notes.join(" | "));
}
{
  // ASCII PcbDoc non-copper solid polygons (silkscreen, solder mask, paste and mechanical layers)
  // share the same artwork import path as binary PcbDoc, including regions appearing before their owner.
  const outer=[[1000000,1000000],[2000000,1000000],[2000000,2000000],[1000000,2000000]];
  const hole=[[1200000,1200000],[1500000,1200000],[1200000,1500000]];
  const coords=(p,v)=>v.map(([x,y],j)=>p+"VX"+j+"="+x+"|"+p+"VY"+j+"="+y).join("|");
  const poly=(id,layerField,extra="")=>"RECORD=Polygon|ID="+id+"|POLYGONTYPE=Polygon|HATCHSTYLE=Solid|SHELVED=FALSE|"+layerField+(extra?"|"+extra:"")+"|"+boardFields;
  const reg=(id,layerField,sub,withHole=false)=>"RECORD=Region|KIND=0|"+layerField+"|POLYGON="+id+"|SUBPOLYINDEX="+sub+
    "|MAINCONTOURVERTEXCOUNT=4|"+coords("M",outer)+(withHole?"|HOLECOUNT=1|HOLE0VERTEXCOUNT=3|"+coords("H0",hole):"");
  const rows=[
    "RECORD=Board|"+boardFields,
    reg(10,"LAYER=TOPOVERLAY",0,true),
    poly(10,"LAYER=TOPOVERLAY"),
    poly(11,"LAYER=TOPSOLDER"),
    reg(11,"LAYER=TOPSOLDER|NET=-1|COMPONENT=-1",0),
    poly(12,"LAYER=BOTTOMPASTE"),
    reg(12,"LAYER=BOTTOMPASTE",0),
    poly(13,"LAYER=MECHANICAL1"),
    reg(13,"LAYER=MECHANICAL1",0,true),
    poly(14,"LAYER=MECHANICAL13"),
    reg(14,"LAYER=MECHANICAL13",0),
    poly(15,"LAYER=MECHANICAL16|LAYER_V7=MECHANICAL20"),
    reg(15,"LAYER=MECHANICAL16|V7_LAYER=MECHANICAL20",0),
    poly(16,"LAYER=TOPOVERLAY","SHELVED=TRUE"),
    reg(16,"LAYER=TOPOVERLAY",0),
    poly(17,"LAYER=MECHANICAL2","KEEPOUT=TRUE"),
    poly(18,"LAYER=MECHANICAL3") // valid solid artwork polygon with no stored fill region
  ];
  const entries=[], record=(kind,status,src,reason)=>entries.push({kind,status,src,reason});
  const res=WafflePCB.read("AsciiArtwork.PcbDoc",null,rows.join("\r\n"),{fidelity:{add:record,track:(kind,status,src,target,reason)=>record(kind,status,src,reason)}});
  const d=project(res).documents[0], faces=d.items.filter(i=>i.kind==="graphic"&&i.fill);
  assert.deepEqual(faces.map(f=>f.layer),["Silk","Top mask","Bottom paste","Mechanical","Mechanical 13","MECHANICAL20"]);
  assert.equal(faces[0].regionShape.cutouts.length,1,"ASCII silkscreen artwork polygon keeps its hole");
  assert.equal(faces[3].regionShape.cutouts.length,1,"ASCII mechanical artwork polygon keeps its hole");
  assert.equal(d.items.filter(i=>i.kind==="polygon").length,0,"no electrical pours created for non-copper ASCII polygons");
  assert(res.notes.includes("6 stored polygon regions on non-copper layers imported as artwork (Silk 1, Top mask 1, Bottom paste 1, Mechanical 1, Mechanical 13 1, MECHANICAL20 1)."),res.notes.join(" | "));
  assert.equal(entries.filter(e=>e.kind==="Artwork polygon"&&e.status==="approximated").length,6);
  assert.equal(entries.filter(e=>e.kind==="Artwork polygon"&&e.status==="dropped"&&e.reason==="No compatible stored fill was present.").length,1);
  assert.equal(entries.filter(e=>e.kind==="Artwork polygon region"&&e.status==="kept").length,6);
  assert.equal(entries.filter(e=>e.kind==="Polygon pour"&&e.status==="dropped").length,2,"shelved and keepout non-copper polygons stay dropped");
  // Duplicate ASCII polygon ID invalidates artwork ownership too.
  const dup=WafflePCB.read("DupArtwork.PcbDoc",null,["RECORD=Board|"+boardFields,poly(5,"LAYER=TOPOVERLAY"),poly(5,"LAYER=MECHANICAL1"),reg(5,"LAYER=TOPOVERLAY",0)].join("\r\n"));
  assert.equal(dup.documents[0].items.filter(i=>i.kind==="graphic"&&i.fill).length,0,"duplicate ASCII polygon ID cannot attach artwork regions");
}
{
  // Native ASCII uses explicit owner IDs and different coordinate fields for
  // authored edges and tessellated islands. An island can precede its owner.
  const header=["RECORD=Board|"+boardFields,"RECORD=Net|ID=7|NAME=Ground"];
  const top="RECORD=Polygon|ID=17|INDEXFORSAVE=17|NET=7|LAYER=TOP|NAME=71|POURINDEX=6|HATCHSTYLE=Solid|POUROVER=FALSE|POUROVERSTYLE=2|GRIDSIZE=20mil|TRACKWIDTH=8mil|"+
    "VX0=10mm|VY0=4mm|KIND0=1|CX0=10mm|CY0=8mm|SA0=270|EA0=90|R0=4mm|VX1=10mm|VY1=12mm|VX2=4mm|VY2=12mm|VX3=4mm|VY3=4mm|VX4=10mm|VY4=4mm";
  const bottom="RECORD=Polygon|ID=3|INDEXFORSAVE=3|NET=7|LAYER=BOTTOM|NAME=66|POURINDEX=1|HATCHSTYLE=Solid|"+boardFields;
  const outer=[[2100000.125,2100000.25],[3000000,2100000.25],[3000000,3200000],[2100000.125,3200000]];
  const hole=[[2300000.25,2200000],[2400000,2200000],[2300000.25,2400000]];
  const fields=(p,v)=>v.map(([x,y],j)=>p+"VX"+j+"="+x+"|"+p+"VY"+j+"="+y).join("|");
  const island=(id,side,sub)=>"RECORD=Region|KIND=0|LAYER="+side+"|POLYGON="+id+"|SUBPOLYINDEX="+sub+
    "|MAINCONTOURVERTEXCOUNT=4|"+fields("M",outer)+"|HOLECOUNT=1|HOLE0VERTEXCOUNT=3|"+fields("H0",hole);
  const topIsland=island(17,"TOP",9),bottomIsland=island(3,"BOTTOM",8);
  const free="RECORD=Region|LAYER=TOPOVERLAY|KIND=0|ISSHAPEBASED=TRUE|MAINCONTOURVERTEXCOUNT=4|"+boardFields+"|HOLECOUNT=1|HOLE0VERTEXCOUNT=3|"+fields("H0",hole);
  const legacy="RECORD=Region|LAYER=BOTTOMOVERLAY|KIND=0|"+boardFields+"|HOLECOUNT=1|HOLE0COUNT=3|HOLE0VX0=2mm|HOLE0VY0=2mm|HOLE0VX1=4mm|HOLE0VY1=2mm|HOLE0VX2=2mm|HOLE0VY2=4mm";
  const parse=rows=>project(WafflePCB.read("Exchange.PcbDoc",null,[...header,...rows].join("\r\n")));
  const p=parse([topIsland,bottom,free,bottomIsland,legacy,top,island(42,"TOP",1)]);
  const d=p.documents[0],clean=JSON.stringify(d),zones=d.items.filter(i=>i.kind==="polygon");
  assert.deepEqual(zones.map(i=>[i.name,i.layer,i.net,i.pourIndex]),[["B","Bottom","Ground",1],["G","Top","Ground",6]]);
  const G=zones[1],get=(board,name)=>board.pcbDrawing?.pours?.find(r=>r.polygon===board.items.find(i=>i.kind==="polygon"&&i.name===name).id);
  assert.equal(get(d,"G").subPolygonIndex,9);
  assert.deepEqual(WafflePCBPours.nativeContours(get(d,"G")),[outer,hole],"fractional native ticks survive exactly");
  assert.equal(d.items.filter(i=>i.kind==="graphic"&&i.regionShape?.cutouts?.length===1).length,2,"authored and prior Waffle hole names both decode");
  assert(d.notes.some(v=>v.includes("Omitted unsupported polygon-owned region")),"unresolved owner never becomes free artwork");
  const {out,back}=ascii(p),b=back.documents[0],again=b.items.find(i=>i.name==="G");
  assert.equal(out.counts.regions,4);assert.equal(JSON.stringify(d),clean,"export keeps the user's stored copper untouched");
  const flatRows=out.content.split("\r\n").filter(row=>row.includes("RECORD=Region|")&&row.includes("|MVX0="));
  assert.equal(flatRows.length,2);
  assert(flatRows.every(row=>!row.includes("|ISSHAPEBASED=")),"Designer reads the flat outer contour only when this key is absent");
  assert.equal(again.hatchWidth,.2032);assert.equal(again.hatchPitch,.508);
  assert.deepEqual(again.sourcePourOver,{style:2,sameNet:false});
  assert.equal(B.regionOf(again).contour.filter(g=>g.kind==="arc").length,1);
  assert.equal(B.regionOf(again).contour.length,4,"no artificial closing edge appears in the native curve");
  assert.deepEqual(get(b,"G").data,get(d,"G").data);
  G.pourOverSameNet=true;G.points=G.points.slice(0,-1);
  const edited=ascii(p).back.documents[0].items.find(i=>i.name==="G");
  assert.equal(edited.sourcePourOver,undefined);assert(!B.regionOf(edited),"editing the outline retires the source arc");
  const damaged=parse([top,bottom,topIsland,bottomIsland,island(17,"TOP",10).replace("MVY3=","TRUNCATED=")]).documents[0];
  assert.equal(get(damaged,"G"),undefined,"one truncated island invalidates its owner's complete copper");
  assert.equal(get(damaged,"B").subPolygonIndex,8,"another complete owner survives");
  // The rightmost hole vertex sits inside a straight wall by .01 native
  // tick. Rounding the hole to display nanometres would push it outside.
  const fineHole=[[6000,3000],[10000.99,5000],[6000,7000]];
  const fine="RECORD=Region|LAYER=TOPOVERLAY|KIND=0|ISSHAPEBASED=TRUE|MAINCONTOURVERTEXCOUNT=4|"+
    "VX0=0mil|VY0=0mil|VX1=1.0001mil|VY1=0mil|VX2=1.0001mil|VY2=1mil|VX3=0mil|VY3=1mil|HOLECOUNT=1|HOLE0VERTEXCOUNT=3|"+fields("H0",fineHole);
  const original=parse([fine]),micro=original.documents[0].items[0],returned=ascii(original).back.documents[0].items[0];
  assert.equal(micro.regionShape.cutouts.length,1);assert.deepEqual(returned.regionShape.cutouts,micro.regionShape.cutouts);
}
{
  const P=WafflePolygonPour;
  const p=A.project("Edit"),d=p.documents.find(d=>d.kind==="pcb"),defs=new Map();
  d.outline=rect(0,-30,30,30);
  const filled=P.make(rect(2,-12,20,9),{id:"filled",name:"Poured",layer:"Top",net:"GND",removeDeadCopper:false});
  const empty=P.make(rect(1,-25,6,6),{id:"unpoured",name:"Unpoured",layer:"Bottom",net:"GND",removeDeadCopper:false});
  const t={id:"track",kind:"track",points:[[10,-11],[10,-6]],width:.4,layer:"Top",net:"SIG"};
  d.items=[filled,empty,t];P.apply(d,defs,{project:p,only:[filled.id]});
  const old=d.pcbDrawing.pours[0].data;t.points=t.points.map(([x,y])=>[x+4,y]);
  const prior=JSON.stringify(d),copy=A.clone(p),fresh=copy.documents.find(d=>d.kind==="pcb");
  P.apply(fresh,defs,{project:copy,only:[filled.id],reuse:false});
  const expected=fresh.pcbDrawing.pours.map(r=>r.data);
  assert.notEqual(expected[0],old,"moving the obstacle changes actual copper");
  const out=WaffleAltiumExport.exportBoard(p,d),back=WaffleAltiumIO.read("Edit.PcbDoc",out.bytes).documents[0];
  assert.equal(JSON.stringify(d),prior,"exporting a stale design cannot repour the working document");
  assert.deepEqual(back.pcbDrawing.pours.map(r=>r.data),expected);
  assert.deepEqual(back.pcbDrawing.pours.map(r=>back.items.find(i=>i.id===r.polygon).name),["Poured"]);
  assert.equal(back.items.filter(i=>i.kind==="polygon").length,2,"the unpoured outline remains editable");
  d.items=[filled,empty];delete d.pcbDrawing;filled.removeDeadCopper=true;
  P.apply(d,defs,{project:p,only:[filled.id]});
  assert.equal(d.pcbDrawing.pours?.length||0,0,"an evaluated dead island has no region rows");
  d.items.push({...t,net:"GND"});
  const exposed=WaffleAltiumExport.exportBoard(p,d);
  assert.equal(exposed.counts.regions,1,"a new anchor exposes copper in a previously evaluated empty pour");
}
{
  const read=()=>project(WafflePCB.read("Hatch.PcbDoc",null,[
    "RECORD=Board|"+boardFields,"RECORD=Net|ID=7|NAME=GND",
    "RECORD=Track|POLYGON=21|LAYER=TOP|X1=1mm|Y1=3mm|X2=9mm|Y2=3mm|WIDTH=.2mm",
    "RECORD=Track|POLYGON=22|LAYER=TOP|X1=1mm|Y1=3mm|X2=9mm|Y2=3mm|WIDTH=.2mm",
    "RECORD=Polygon|ID=21|NET=7|LAYER=TOP|HATCHSTYLE=90Degree|REMOVEDEAD=FALSE|"+boardFields].join("\r\n")));
  const p=read(),d=p.documents[0],t=d.items.find(i=>i.kind==="track");
  assert.equal(t.net,"GND");assert.equal(d.items.filter(i=>i.kind==="track").length,1);
  assert.equal(ascii(p).out.counts.tracks,1,"an untouched native hatch remains a physical owned track");
  t.width+=.05;
  assert.equal(ascii(p).out.counts.tracks,0,"an edited hatch cannot emit an obsolete source stroke before first inspection");
  assert(d.items.includes(t),"verification keeps the original work-in-progress edit intact");
}
{
  const circle=[B.arc([0,0],5,0,0,true)],hole=B.polySegments(rect(0,0,1,1));
  const cut=B.cutInContours(circle,[hole]);
  assert(cut.some(g=>g.kind==="arc"&&Math.abs(B.sweep(g))===360),"a cut-in at a full circle's seam preserves the entire outer edge");
  assert(Math.abs(Math.abs(B.signedArea(cut))-(Math.PI*25-1))<1e-8);
}
{
  const opts={arc,layer:35,owner:0},poly=rect(14,12,4,5),ko=rect(19,4,3,3),ordinary=rect(3,22,3,3);
  const source=read([raw(curved,[hole],opts),raw(ordinary,[],{layer:57}),raw(poly,[],{kind:1,owner:0})],
    [raw(poly,[],{shape:true,kind:1,owner:0}),raw(curved,[hole],{...opts,shape:true}),raw(ko,[],{shape:true,keep:true,scope:2,layer:32}),
      raw(ordinary,[],{shape:true,layer:57}),raw(curved,[hole],{shape:true,layer:74,arc,cut:true})]);
  assert(source.notes.some(s=>s.startsWith("3 paired region")));
  const p=project(source),d=p.documents[0],fp=p.library[0].footprint,part=d.items.find(i=>i.kind==="part");
  assert.equal(fp.shapes.length,2);assert.equal(d.items.filter(i=>i.kind==="graphic").length,2);
  const paste=fp.shapes.find(s=>s.layer==="Top paste"),cut=fp.shapes.find(s=>s.cutout);
  assert.equal(paste.regionShape.contour.filter(s=>s.kind==="arc").length,1);assert.equal(paste.regionShape.cutouts.length,1);
  assert.equal(B.regionOf(paste),paste.regionShape);assert.equal(cut.layer,"Top");assert.equal(cut.fill,false);
  const keep=d.items.find(i=>i.keepout);assert.equal(keep.layer,"Bottom");assert.equal(keep.keepoutRestrictions,2);
  assert(A.keepoutBlocks(keep,"track"));assert(!A.keepoutBlocks(keep,"via"));
  const board=B.fresh(d);assert.equal(board.cutouts.length,1);assert.equal(B.profileContours(board).length,3);
  assert(!B.contains(board,[10,-8]));assert(B.contains(board,[6.5,-7.5]));assert(B.contains(board,[17,-20]));
  const saved=JSON.parse(JSON.stringify(p));A.validate(saved);
  assert.equal(B.profileContours(B.fresh(saved.documents[0])).length,3);
  const shifted=B.translate(board,1,1);
  assert.equal(B.profileContours(shifted).length,3);assert(B.contains(shifted,[7.5,-6.5]));
  const {out,back}=ascii(p);assert.equal(out.counts.regions,5);assert.equal(out.counts.tracks,0);
  const bp=back.library[0].footprint.shapes,bpPaste=bp.find(s=>s.layer==="Top paste");
  assert.equal(bpPaste.regionShape.contour.filter(s=>s.kind==="arc").length,1);assert.equal(bpPaste.regionShape.cutouts.length,1);
  assert.equal(bp.filter(s=>s.cutout).length,1);assert.equal(back.documents[0].items.find(i=>i.keepout).keepoutRestrictions,2);
  assert.equal(B.profileContours(B.fresh(back.documents[0])).length,3);
  for(const item of [bpPaste,paste]){
    const exact=B.placeContour(item.regionShape.contour,p=>A.world(p,part),part.angle),g=exact.find(s=>s.kind==="arc");
    assert(Math.hypot(g.c[0]-arc.x,g.c[1]+arc.y)<.00003);
  }
  const fab=WaffleFabOutputs.build(p,d),film=ext=>fab.files.find(f=>f.name.endsWith("."+ext))?.content;
  assert(/G36\*[\s\S]*?G0[23]X[\s\S]*?G37\*/.test(film("GTP")),"region keeps a Gerber circular edge and its hole");
  assert(!fab.model.layers.get("Top").some(f=>f.t==="region"),"polygon cutout adds no conductor");
  assert(!fab.model.layers.get("Bottom").some(f=>f.t==="region"),"keepout adds no conductor");
  assert((film("GM1").match(/D02\*/g)||[]).length===3,"profile mills three separate closed paths without a cut-in");
  const ipc=WaffleIPC2581.build(p,d).content;
  assert(/<Contour><Polygon>[\s\S]*?<PolyStepCurve[\s\S]*?<Cutout>/.test(ipc));
  const defs=new Map(p.library.map(x=>[x.id,x]));
  const zone=WafflePolygonPour.make(rect(13,-18,14,10),{layer:"Top",net:"GND",removeDeadCopper:false,clearance:0});
  const poured=WafflePolygonPour.pour({...d,items:[part,zone]},defs,zone);
  function hasCopper(q){return poured.some(r=>{const rings=WafflePCBPours.contours(r).map(a=>Array.from({length:a.length/2},(_,j)=>[a[2*j],a[2*j+1]]));return B.polyContains(rings[0],q)&&!rings.slice(1).some(h=>B.polyContains(h,q));});}
  assert(hasCopper([20,-14]));assert(!hasCopper([16,-14]),"footprint polygon cutout removes only its own area on its copper layer");
}
{
  const a=rect(3,3,5,5),b=rect(3,3,6,4);
  const x=read([raw(a)],[raw(b,[],{shape:true})]);assert.equal(x.documents[0].items.filter(i=>i.kind==="graphic").length,2,"distinct shapes sharing an anchor survive");
  const only=read([],[raw(a,[rect(4,4,1,1)],{shape:true,polygon:0})],[["polygons6/data",props(boardFields+"|LAYER=TOP|HATCHSTYLE=Solid|POLYGONTYPE=Polygon|NET=0")]]);
  const stored=only.documents[0].pcbDrawing.pours;assert.equal(stored.length,1);assert.equal(stored[0].count,2);
  const island=raw(a,[],{shape:true,polygon:0});
  const partial=read([],[island,island.subarray(0,island.length-1)],[["polygons6/data",props(boardFields+"|LAYER=TOP|HATCHSTYLE=Solid|POLYGONTYPE=Polygon|NET=0")]]);
  assert(!partial.documents[0].pcbDrawing?.pours?.length,"a truncated shape-only stream cannot certify partial copper as a complete source pour");
  const masks=read([raw(a,[],{keep:true,scope:1})],[raw(a,[],{shape:true,keep:true,scope:2})]).documents[0].items.filter(i=>i.keepout);
  assert.deepEqual(masks.map(i=>i.keepoutRestrictions),[1,2],"coincident regions with different object restrictions remain distinct");
  const malformed=raw(a,[],{shape:true});malformed[malformed.length-37+1]^=1;
  assert(read([],[malformed]).notes.some(s=>s.includes("Unclosed shape-based region")));
}
{
  const a=rect(14,14,4,4),p=project(read([],[raw(a,[],{shape:true,keep:true,scope:2,layer:1,owner:0})]));
  const d=p.documents[0],defs=new Map(p.library.map(x=>[x.id,x]));
  d.items.push({id:"top",kind:"track",points:[[15,-15],[16,-16]],width:.15,layer:"Top",net:"A"},
    {id:"bottom",kind:"track",points:[[15,-15],[16,-16]],width:.15,layer:"Bottom",net:"A"},
    {id:"via",kind:"via",x:15.5,y:-15.5,diameter:.5,drill:.25,layer:"Multi",net:"A"});
  assert.deepEqual(WafflePCBDraw.keepoutViolations(d,defs).map(v=>v.id),["top"],"component keepout restricts tracks on Top and permits vias and Bottom tracks");
  const poly=WafflePolygonPour.make(rect(12,-20,8,8),{layer:"Top",net:"GND",removeDeadCopper:false});
  const pdoc={...d,items:[d.items[0],poly]},rs=WafflePolygonPour.pour(pdoc,defs,poly);
  const inside=rs.some(r=>WafflePCBPours.contours(r).every((xy,j)=>{
    const ring=Array.from({length:xy.length/2},(_,k)=>[xy[2*k],xy[2*k+1]]);
    return B.polyContains(ring,[15,-15])===(j===0);
  }));
  assert(inside,"a track-only keepout permits polygon copper");
}
{
  const name="PiDP11IOExpander.PcbDoc",file=path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name);
  const p=project(WaffleAltiumIO.read(name,new Uint8Array(fs.readFileSync(file)))),d=p.documents[0];
  const source=d.items.filter(i=>i.sourceRecord?.startsWith("regions6/"));assert.equal(source.length,19);
  const {out,back}=ascii(p),copy=back.documents[0];assert.equal(out.counts.regions,24);
  const archived=doc=>(doc.pcbDrawing?.pours||[]).map(r=>[doc.items.find(i=>i.id===r.polygon)?.name,r.layer,r.net,r.subPolygonIndex,r.count,r.data]);
  assert.deepEqual(archived(copy),archived(d),"five native polygon-owned islands retain their full coordinate bytes, 45 holes and two owner names");
  assert.equal(copy.items.filter(i=>i.kind==="graphic"&&i.fill&&i.width===0).length,19);
  assert.equal(back.documents[0].items.filter(i=>i.regionShape?.cutouts.length).length,source.filter(i=>i.regionShape?.cutouts.length).length);
}
{
  // PcbLib/Data begins with the footprint's byte-counted name, followed by primitive frames.
  const name=Buffer.from([4,84,101,115,116]),length=Buffer.alloc(4);length.writeUInt32LE(name.length);
  const flat=raw(rect(0,0,3,3),[],{layer:35}),shape=raw(curved,[hole],{shape:true,arc,keep:true,scope:1});
  const fp=WafflePCB.read("Regions.PcbLib",new Map([["test/parameters",props("PATTERN=Test")],
    ["test/data",Buffer.concat([length,name,flat,shape])]]),null).library[0].footprint;
  assert.equal(fp.shapes.length,2);assert.equal(fp.shapes[0].layer,"Top paste");
  assert(fp.shapes[1].keepout);assert.equal(fp.shapes[1].keepoutRestrictions,1);
  assert.equal(fp.shapes[1].regionShape.contour.filter(g=>g.kind==="arc").length,1);
}
// Dense printed boards batch ordinary footprint paths. A polygon cutout is an editor
// guide, so it must not change the strokes printed for the footprint around it.
{
  for(const name of ["path-record","vectorize","pcb-text-rich","canvas","pdf","print"])require(require("../support/app-source-paths.cjs").appFile(name+".js"));
  const graphics=raw(rect(3,3,4,3),[],{layer:33,owner:0}),cut=raw(rect(4,4,1,1),[],{kind:1,owner:0,shape:true});
  const p=project(read([graphics],[cut])),d=p.documents[0];
  for(let n=0;n<1501;n++){
    const x=2+(n%46)*.5,y=-2-Math.floor(n/46)*.5;
    d.items.push({id:"r"+n,kind:"track",points:[[x,y],[x+.15,y]],width:.1,layer:"Top"});
  }
  const pdf=()=>WafflePrint.build(p,{date:new Date(Date.UTC(2025,0,1)),documents:[d.id],layerSets:["composite"],footer:false}).pages[0].list;
  const withGuide=pdf(),fp=p.library[0].footprint;
  assert(fp.shapes.some(s=>s.cutout));fp.shapes=fp.shapes.filter(s=>!s.cutout);
  assert(JSON.stringify(withGuide)===JSON.stringify(pdf()),"adding an editor cutout leaves printed assembly strokes identical");
}
// A polygon pour reads its vertices and arcs as the board outline does: the same points and exact
// shape, and an arc whose ends miss its vertices is the straight edge the outline reads.
{
  const rec=(cx=1000)=>({POLYGONTYPE:"Polygon",LAYER:"TOP",NET:"0",VX0:"0mil",VY0:"0mil",KIND0:"0",
    VX1:"1000mil",VY1:"0mil",KIND1:"1",CX1:cx+"mil",CY1:"500mil",SA1:"270",EA1:"90",R1:"500mil",VX2:"1000mil",VY2:"1000mil",KIND2:"0",VX3:"0mil",VY3:"1000mil",KIND3:"0"});
  for(const [cx,arcs] of [[1000,1],[1002,0]]){
    const q=WafflePCB.polygon(rec(cx),{toLayer:l=>l==="TOP"?"Top":l}),edge=WafflePCB.outline(rec(cx),false,true);
    assert.deepEqual(q.points,edge.points,"the pour's points are the outline's (centre at "+cx+" mil)");
    assert.equal((q.regionShape?.contour||[]).filter(g=>g.kind==="arc").length,arcs);
    assert.equal(q.minPrimLength,undefined,"an absent length sets nothing");
  }
  // Altium ends a pour with a copy of its first vertex, sometimes flagged as an arc about an unrelated
  // centre (antmicro-usp PCB.PcbDoc, AntmicroLogo). It is the same closed pour, with no loop out to that centre.
  const open=WafflePCB.polygon(rec(),{toLayer:()=>"Top"});
  for(const end of [{KIND4:"0"},{KIND4:"1",CX4:"200mil",CY4:"100mil",SA4:"63",EA4:"0",R4:"500mil"}]){
    const closed=WafflePCB.polygon({...rec(),VX4:"0mil",VY4:"0mil",...end},{toLayer:()=>"Top"});
    assert.deepEqual([closed.points,closed.regionShape.contour],[open.points,open.regionShape.contour],"closing vertex "+JSON.stringify(end));
  }
  // Repoured, that pour is one region inside its own outline, as Altium stored it (on main it reached
  // out to x -0.6 mm and y +3.1 mm).
  const arcEnd={...rec(),VX4:"0mil",VY4:"0mil",KIND4:"1",CX4:"200mil",CY4:"100mil",SA4:"63",EA4:"0",R4:"500mil"};
  const zone={id:"z",kind:"zone",...WafflePCB.polygon(arcEnd,{toLayer:()=>"Top",netName:()=>"GND"}),removeDeadCopper:false,clearance:0};
  const copper=WafflePolygonPour.pour({kind:"pcb",outline:rect(-60,-60,120,120),items:[zone]},new Map(),zone);
  assert.equal(copper.length,1);
  const [x0,y0,x1,y1]=copper[0].bounds;
  assert(x0>-1e-6&&y0>-25.4-1e-6&&x1<38.1+1e-6&&y1<1e-6,"repoured copper stays inside the pour: "+copper[0].bounds);
  // An unreadable vertex or arc centre is left out of the pour, as before, and counted.
  let lost=0;
  const unreadable=n=>{lost=n;},top=()=>"Top";
  for(const bad of [{VX3:"wide"},{VY3:""},{VX3:"1e999"}]){
    lost=0;
    const q=WafflePCB.polygon({...rec(),...bad},{toLayer:top,unreadable});
    assert.deepEqual(q.points,WafflePCB.outline({...rec(),VX3:undefined,VY3:undefined,KIND3:undefined},false,true).points,"left out: "+JSON.stringify(bad));
    assert.equal(lost,1);
  }
  // A vertex left out before an arc keeps the arc on the vertex that owns it.
  const before=WafflePCB.polygon({...rec(),VY0:"tall"},{toLayer:top});
  assert.deepEqual(before.regionShape.contour.filter(g=>g.kind==="arc").map(g=>[g.c,g.r]),[[[25.4,-12.7],12.7]]);
  // An unreadable arc centre leaves the straight edge to the next vertex, and counts too.
  lost=0;
  const chord=WafflePCB.polygon({...rec(),CX1:"far"},{toLayer:top,unreadable});
  assert.deepEqual([chord.points.length,chord.regionShape,lost],[4,undefined,1]);
  lost=0;
  WafflePCB.polygon({...rec(),CX1:"far",VX3:"wide",VX4:"oops",VY4:"0mil"},{toLayer:top,unreadable});
  assert.equal(lost,3,"two vertices and an arc centre");
  // The board outline is strict: it refuses an unreadable vertex and keeps what mm() reads (the import
  // scrub drops a non-finite outline later).
  assert.throws(()=>WafflePCB.outline({...rec(),VX3:"wide"}),/Unrecognised PCB dimension/,"the board outline still refuses it");
  assert(WafflePCB.outline({...rec(),VX3:"1e999"},false,true).points.some(q=>q[0]===Infinity),"the board outline leaves nothing out");
  // A pour's exact shape carries the signature of its points.
  const signed=WafflePCB.polygon(rec(),{toLayer:top});
  assert.equal(signed.regionShape.sig,B.signature(signed.points));
  // Imported, that pour is "approximated" with a reason, not "kept", and the import report counts what was left out.
  const pourRows=[],fidelity={add:()=>{},track:(kind,status,source,target,reason)=>{if(kind==="Polygon pour")pourRows.push([status,reason]);}};
  const pour="|VX0=0mil|VY0=0mil|VX1=1000mil|VY1=0mil|VX2=1000mil|VY2=1000mil|VX3=0mil|VY3=1000mil|LAYER=TOP|HATCHSTYLE=Solid|POLYGONTYPE=Polygon|NET=0";
  const imported=WafflePCB.read("Pours.PcbDoc",new Map([["board6/data",props(boardFields)],["nets6/data",props("NAME=GND")],
    ["polygons6/data",Buffer.concat([props(pour),props(pour+"|VX4=oops|VY4=0mil|KIND1=1|CX1=far|CY1=500mil|SA1=270|EA1=90")])]]),null,{fidelity});
  assert.deepEqual(pourRows.map(r=>r[0]),["kept","approximated"]);
  assert.match(pourRows[1][1],/^2 unreadable vertex or arc centre/);
  assert(imported.notes.some(n=>/Unreadable polygon vertices or arc centres left out of their pour/.test(n)&&/\b2\b/.test(n)),imported.notes.join(" | "));
  // The same from an ASCII PcbDoc.
  pourRows.length=0;
  const asciiDoc=["|RECORD=Board"+boardFields.replace(/^/,"|"),"|RECORD=Net|NAME=GND","|RECORD=Polygon"+pour,"|RECORD=Polygon"+pour+"|VX4=oops|VY4=0mil"].join("\n");
  WafflePCB.read("Pours.PcbDoc",null,asciiDoc,{fidelity});
  assert.deepEqual(pourRows,[["kept",undefined],["approximated","1 unreadable vertex or arc centre value left out; an arc without its centre is a straight edge."]]);
  // Lengths are read tick-exact (3 mil is 0.0762 mm, not 3 × 0.0254) and in any unit Altium writes.
  const units=WafflePCB.polygon({...rec(),VX1:"25400um",VX2:"25.4mm",VY2:"1in",VX3:"3mil",MINPRIMLENGTH:"3mil",TRACKWIDTH:"7mil",GRIDSIZE:"1270µm",HATCHSTYLE:"45Degree"},{toLayer:()=>"Top"});
  assert.deepEqual([units.points[0],units.points.at(-1),units.points.at(-2)],[[0,-0],[.0762,-25.4],[25.4,-25.4]]);
  assert.deepEqual([units.minPrimLength,units.hatchWidth,units.hatchPitch],[.0762,.1778,1.27]);
}
{
  // Rigid-flex PcbDoc: substacks, board regions and bending lines. The values are synthetic. Their keys, units and
  // corner-relative bend coordinates are those recorded at altium-stackup.js board().
  const RIGID="{11111111-0000-4000-8000-000000000001}",FLEX="{22222222-0000-4000-8000-000000000002}",SPARE="{33333333-0000-4000-8000-000000000003}";
  const both=[RIGID,FLEX],mm=v=>Math.round(v/U);
  const layers=[ // name, layer id, member stacks, other fields
    ["Top Solder",16973834,[RIGID],"DIELTYPE=3|DIELHEIGHT=0.4mil|DIELCONST=3.5|DIELMATERIAL=Solder Resist"],
    ["Top Cover",16973834,[FLEX],"DIELTYPE=4|DIELHEIGHT=0.5mil|DIELCONST=3.4|DIELMATERIAL=Polyimide"],
    ["Top Layer",16777217,both,"COPTHICK=0.7mil"],
    ["Dielectric 1",17039361,both,"DIELTYPE=4|DIELHEIGHT=1mil|DIELCONST=3.3|DIELMATERIAL=Polyimide"],
    ["Ground",16842753,both,"COPTHICK=0.7mil"],
    ["Dielectric 2",17039362,[RIGID],"DIELTYPE=1|DIELHEIGHT=40mil|DIELCONST=4.2|DIELMATERIAL=FR-4"],
    ["Bottom Layer",16842751,[RIGID],"COPTHICK=1.4mil"],
    ["Unused film",17039363,[SPARE],"DIELTYPE=1|DIELHEIGHT=9mil"]];
  const stacks=(flex="TRUE")=>[[RIGID,"Rigid part","FALSE"],[FLEX,"Tail",flex],[SPARE,"Spare","FALSE"]]
    .map(([id,name,f],i)=>`LAYERSUBSTACK_V8_${i}ID=${id}|LAYERSUBSTACK_V8_${i}NAME=${name}|LAYERSUBSTACK_V8_${i}ISFLEX=${f}`).join("|");
  const v8=(list=layers)=>list.map(([name,lid,members,fields],i)=>[`LAYER_V8_${i}ID={LAYER-${i}}`,`LAYER_V8_${i}NAME=${name}`,`LAYER_V8_${i}LAYERID=${lid}`,
    ...[RIGID,FLEX,SPARE].map(m=>`LAYER_V8_${i}_${m}CONTEXT=${members.includes(m)?0:1}`),...fields.split("|").map(f=>`LAYER_V8_${i}${f}`)].join("|")).join("|");
  const legacy="LAYER1NAME=Top Layer|LAYER1NEXT=39|LAYER1COPTHICK=0.7mil|LAYER1DIELTYPE=1|LAYER1DIELHEIGHT=1mil|LAYER39NAME=Ground|LAYER39NEXT=32|LAYER39COPTHICK=0.7mil|"+
    "LAYER39DIELHEIGHT=40mil|PLANE1NETNAME=GND|PLANE1PULLBACK=20mil|LAYER32NAME=Bottom Layer|LAYER32NEXT=0|LAYER32COPTHICK=1.4mil";
  function region(points,fields,damaged) {
    const h=Buffer.alloc(18);h[0]=56;for(const at of [3,5,7])h.writeUInt16LE(none,at);
    const data=Buffer.concat([h,props("V7_LAYER=MULTILAYER|LAYER=KEEPOUT|KEEPOUT=TRUE|KIND=0|SUBPOLYINDEX=-1|OBJECTKIND=BoardRegion|LOCKED3D="+(/NAME=Base/.test(fields)?"TRUE":"FALSE")+"|"+fields),vertices(points),damaged?Buffer.alloc(3):Buffer.alloc(0)]);
    const head=Buffer.alloc(5);head[0]=11;head.writeUInt32LE(data.length,1);return Buffer.concat([head,data]);
  }
  const bend=(n,...v)=>`BENDINGLINE${n}=${v.join(";")}`;
  // Altium's Y runs up: the tail spans x 12 to 30 and y 5 to 15 there, which is y -15 to -5 here.
  const left=region(rect(0,0,12,30),"NAME=Base|LAYERSTACKID="+RIGID+"|BENDINGLINECOUNT=0");
  const tail=(bends,count=bends.length,damaged)=>region(rect(12,5,18,10),["NAME=Arm","LAYERSTACKID="+FLEX,"BENDINGLINECOUNT="+count,...bends].join("|"),damaged);
  const good=[bend(0,"-4E1",mm(.7),2,mm(6),0,mm(6),mm(10)),bend(1,"9E1",mm(2),1,mm(12),0,mm(12),mm(10))];
  const load=(regions,board=[stacks(),v8(),legacy].join("|"),options)=>{
    const rows=[],fidelity={add:(kind,status,source,reason)=>rows.push([kind,status,source.object]),track:(kind,status,source)=>rows.push([kind,status,source.object])};
    const streams=new Map([["board6/data",props(boardFields+"|"+board)],["nets6/data",props("NAME=GND")],
      ["boardregions/data",Buffer.concat(regions)],["boardregions/header",Buffer.from([regions.length,0,0,0])]]);
    const out=WafflePCB.read("Flex.PcbDoc",streams,null,{fidelity,...options});
    return {rows,streams,doc:out.documents[0],notes:out.notes,flex:out.notes.filter(n=>/rigid-flex/i.test(n)),library:out.library};
  };
  const r=load([left,tail(good)]),s=r.doc.stackup,sub=s.substacks[0];
  A.validate(project({documents:[r.doc],library:r.library}));
  assert.deepEqual(s.main,{name:"Rigid part",flex:false});
  assert.deepEqual(s.layers.map(l=>[l.key||l.type,l.name]),[["Solder Mask","Top Solder"],["Top","Top Layer"],["Dielectric","Dielectric 1"],["Inner 1","Ground"],["Dielectric","Dielectric 2"],["Bottom","Bottom Layer"]]);
  assert.deepEqual([s.layers[3].type,s.layers[3].planeNet,s.layers[3].pullback],["Plane","GND",.508],"copper keeps what the older layer fields say");
  assert.deepEqual([s.substacks.length,sub.id,sub.name,sub.flex],[1,FLEX,"Tail",true],"the substack no region uses is left out");
  assert.deepEqual(sub.layers.map(l=>[l.key||l.type,l.material,l.dk]),[["Coverlay","Polyimide",3.4],["Top","Copper",undefined],["Dielectric","Polyimide",3.3],["Inner 1","Copper",undefined]],
    "a flexible film is a coverlay outside the copper and the core between copper");
  assert.deepEqual(s.regions.map(g=>[g.name,g.stack,A.bounds(g.points).map(v=>+v.toFixed(4))]),[["Base","main",[0,-30,12,0]],["Arm",FLEX,[12,-15,30,-5]]]);
  assert.deepEqual(s.regions.map(g=>!!g.fixed),[true,false],"3D Locked is the region that stays flat");
  const at=q=>q.map(v=>+v.toFixed(4));
  assert.deepEqual(s.bends.map(b=>[at(b.a),at(b.b),b.angle,b.radius,b.order,b.dynamic]),[[[18,-5],[18,-15],-40,.7,2,false],[[24,-5],[24,-15],90,2,1,false]],
    "bend ends count from the lower left corner of their region");
  assert.equal(r.doc.sourceFlexVersion,1);
  assert.match(r.flex[0],/^Rigid-flex data imported: 1 substack \(Tail, flex\), 2 board regions \(Base, Arm\), 2 bend lines .* which side a positive angle means\.$/);
  assert.match(r.flex[1],/not imported: 1 substack no board region uses\.$/);
  assert.equal(r.flex.length,2);
  assert(!r.notes.some(n=>/Omitted boardregions/.test(n)));
  assert.deepEqual(r.rows.filter(x=>x[0]==="Board region"),[["Board region","approximated","boardregions/data#0"],["Board region","approximated","boardregions/data#1"]]);
  assert.deepEqual(WaffleStackup.normalize(s),s,"a saved import compares equal to its source");

  // An import made before flex data was read asks for the older reading; so does every board without any.
  const older=load([left,tail(good)],undefined,{rigidFlex:false});
  assert.deepEqual([older.doc.stackup.substacks,older.doc.sourceFlexVersion,older.flex.length],[undefined,undefined,0]);
  assert(older.notes.some(n=>/Omitted boardregions \(2\)/.test(n)));
  const plainStacks=stacks("FALSE"),rigid=load([left,region(rect(12,5,18,10),"NAME=Arm|LAYERSTACKID="+RIGID+"|BENDINGLINECOUNT=0")],[plainStacks,v8(),legacy].join("|"));
  assert.deepEqual([rigid.doc.stackup,rigid.doc.sourceFlexVersion,rigid.flex.length],[older.doc.stackup,undefined,0],"one rigid substack in use changes nothing");

  // Odd fields are named and left out; the rest is kept.
  const odd=load([left,tail([good[0],bend(1,"sharp",mm(2),1,mm(12),0,mm(12),mm(10)),bend(2,45,0,1,mm(12),0,mm(12),mm(10)),bend(3,45,mm(2),1,mm(12),0,mm(12)),bend(4,45,mm(2),1,mm(80),0,mm(80),mm(10)),
    bend(5,45,mm(2),1,mm(12),0,mm(12),""),bend(6,45,mm(2),500,mm(12),0,mm(12),mm(10))],8)]);
  assert.deepEqual(odd.doc.stackup.bends.map(b=>[b.angle,b.order]),[[-40,2],[45,undefined]]);
  const why=odd.flex.at(-1);
  for(const part of ["1 bending line of region Arm that the record counts","BENDINGLINE1=sharp;","BENDINGLINE2=45;0;","BENDINGLINE3=45;","BENDINGLINE4=45;","BENDINGLINE5=45;","fold index of BENDINGLINE6 of region Arm (500)"])assert(why.includes(part),part+": "+why);
  const torn=load([left,tail(good,2,true)]);
  assert.deepEqual([torn.doc.stackup.regions.map(g=>g.name),torn.doc.stackup.bends,torn.doc.stackup.substacks.length],[["Base"],undefined,1]);
  assert.match(torn.flex.at(-1),/board region Arm and its 2 bending lines \(no readable outline: /);
  const lost=load([left,tail(good),Buffer.from([11,2,0,0,0,0,0])]);
  assert.equal(lost.doc.stackup.bends.length,2);
  assert.match(lost.flex.at(-1),/board region Region 3 \(no readable outline: Truncated region header\)/);
  const stray=load([left,region(rect(12,5,18,10),"NAME=Arm|LAYERSTACKID={404}|BENDINGLINECOUNT=1|"+good[0])]);
  assert.deepEqual(stray.doc.stackup.regions?.map(g=>g.stack),["main","main"]);
  assert.match(stray.flex.at(-1),/the substack "\{404\}" of board region Arm, which takes the main stack/);
  const context=load([left,tail(good)],[stacks(),v8().replace(`1_${FLEX}CONTEXT=0`,`1_${FLEX}CONTEXT=2`),legacy].join("|"));
  assert.match(context.flex.at(-1),/the CONTEXT setting of "Top Cover", whose meaning is not known/);
  const idle=load([left,tail(good)],[stacks(),v8([...layers,["Loose stiffener",17039364,[],"DIELTYPE=6|DIELHEIGHT=8mil"]]),legacy].join("|"));
  assert.deepEqual(idle.doc.stackup.layers,s.layers,"a layer every substack leaves out is in no stack");
  assert.match(idle.flex.at(-1),/the layer "Loose stiffener", which no substack uses/);
  const unordered=load([left,tail([bend(0,30,mm(2),0,mm(6),0,mm(6),mm(10))])]);
  assert.deepEqual([unordered.doc.stackup.bends[0].order,/fold index/.test(unordered.flex.join())],[undefined,false],"fold index 0 is a bend without an order");
  // The dielectric that bonds a rigid part runs on over the inner copper of the flex.
  const cover=load([left,tail(good)],[stacks(),v8(layers.map(l=>l[0]==="Dielectric 2"?[l[0],l[1],both,l[3]]:l)),legacy].join("|"));
  assert.deepEqual(cover.doc.stackup.substacks[0].layers.map(l=>[l.key||l.type,l.dielectric]).at(-1),["Coverlay",undefined]);
  assert(cover.notes.some(n=>/Dielectric 2 lies outside the copper of Tail and is imported as coverlay/.test(n)));
  assert.equal(cover.doc.stackup.layers.find(l=>l.name==="Dielectric 2").type,"Dielectric");

  // Newer files repeat the layers as V9 rows, which alone hold copper without thickness and mark a stiffener. The older
  // layer list of such a single-sided board ends at the top layer.
  const v9=list=>v8(list).replace(/LAYER_V8_(\d+)(_?)/g,"V9_STACK_LAYER$1_");
  const film=[["Cover",16973834,[FLEX],"DIELTYPE=4|DIELHEIGHT=0.5mil"],["Top Layer",16777217,[FLEX],"COPTHICK=1.4mil"],["Base film",17039361,[FLEX],"DIELTYPE=1|DIELHEIGHT=1mil"],
    ["Bottom Layer",16842751,[RIGID],"COPTHICK=0mil"],["Backing",17039362,[FLEX],"DIELTYPE=1|DIELHEIGHT=8mil|ISSTIFFENER=TRUE"]];
  const single="LAYER1NAME=Top Layer|LAYER1NEXT=0|LAYER1COPTHICK=1.4mil|LAYER32NAME=Bottom Layer|LAYER32PREV=1|LAYER32NEXT=0|LAYER32COPTHICK=0mil";
  const everywhere=region(rect(0,0,30,30),"NAME=All|LAYERSTACKID="+FLEX+"|BENDINGLINECOUNT=0");
  const oneSided=load([everywhere],[stacks(),v8(film.filter(l=>l[0]!=="Bottom Layer")),v9(film),single].join("|")), one=oneSided.doc.stackup.substacks[0];
  assert.deepEqual(one.layers.map(l=>[l.key||l.type,l.name,+l.thickness.toFixed(4)]),[["Coverlay","Cover",.0127],["Top","Top Layer",.0356],["Coverlay","Base film",.0254],["Stiffener","Backing",.2032]]);
  assert.deepEqual([one.flex,oneSided.doc.stackup.regions.map(g=>g.stack),oneSided.doc.stackup.layers.filter(l=>l.key).map(l=>l.key)],[true,[FLEX],["Top","Bottom"]]);
  A.validate(project({documents:[oneSided.doc],library:oneSided.library}));
  assert(load([everywhere],[stacks(),v8(film),single.replace("LAYER32PREV=1","LAYER32PREV=7")].join("|")).notes.some(n=>/The layer stack could not be read/.test(n)),"a layer list with a gap is named");
  // Copper that disagrees with the layer list the objects were read by keeps the older stack, and says what it holds.
  const short=load([left,tail(good)],[stacks(),v8(layers.filter(l=>!["Dielectric 2","Bottom Layer"].includes(l[0]))),legacy].join("|"));
  assert.deepEqual([short.doc.stackup,short.doc.sourceFlexVersion],[older.doc.stackup,undefined]);
  assert.match(short.flex[0],/not imported \(its copper layers differ .*2 substacks: "Rigid part", "Tail", 2 board regions and 2 bending lines\.$/);
  // A board that is flex throughout has one region, which needs no region record of its own.
  const whole=load([region(rect(0,0,30,30),["NAME=All","LAYERSTACKID="+FLEX,"BENDINGLINECOUNT=1",bend(0,90,mm(2),1,mm(12),0,mm(12),mm(30))].join("|"))],
    [stacks(),v8(layers.map(l=>["Dielectric 2","Bottom Layer"].includes(l[0])?[l[0],l[1],both,l[3]]:l)),legacy].join("|"));
  assert.deepEqual([whole.doc.stackup.main,whole.doc.stackup.regions,whole.doc.stackup.substacks,whole.doc.stackup.bends.length],[{name:"Tail",flex:true},undefined,undefined,1]);

  // Files of newer versions end a flat record with its authored contour. It is one region, drawn once.
  const authored=(rec,pts)=>{const e=raw(pts,[],{shape:true}),n=e.length-5,body=rec.subarray(5),at=22+body.readUInt32LE(18)+4+16*pts.length;
    const tail=e.subarray(5+22+e.subarray(5).readUInt32LE(18));assert(n>tail.length);const data=Buffer.concat([body.subarray(0,at),tail]),h=Buffer.alloc(5);h[0]=11;h.writeUInt32LE(data.length,1);return Buffer.concat([h,data]);};
  const armPoints=rect(12,5,18,10),newer=load([left,authored(tail(good),armPoints)]);
  assert.deepEqual([newer.doc.stackup,newer.flex],[s,r.flex],"the authored contour changes nothing");
  {
    const pts=rect(1,1,2,3),streams=new Map([["board6/data",props(boardFields)],["nets6/data",props("NAME=GND")],["regions6/data",authored(raw(pts),pts)],["shapebasedregions6/data",raw(pts,[],{shape:true})]]);
    const free=WafflePCB.read("Free.PcbDoc",streams),items=free.documents[0].items.filter(i=>i.kind==="graphic");
    assert.deepEqual(items.map(i=>i.sourceRecord),["shapebasedregions6/data#0"],"drawn once, under the record earlier imports named");
    assert(!free.notes.some(n=>/Unreadable region/.test(n)),free.notes.join("\n"));
    assert.deepEqual(WafflePCB.regionTwins(streams),[{flat:0,shape:0}],"a lock or union is written to both records");
  }
  // Two records whose rounded corner differs by more than one rounding are still one region, by their row, properties and
  // extent. An import from before that drew both, and its unions and locks are written as it read them.
  {
    const pts=rect(1,1,2,3),off=pts.map((q,i)=>i===3?[q[0]+3*U,q[1]]:q);
    const streams=(second,props2)=>new Map([["board6/data",props(boardFields)],["regions6/data",raw(second)],["shapebasedregions6/data",raw(pts,[],{shape:true,...props2})]]);
    const drawn=(s,o)=>WafflePCB.read("Free.PcbDoc",s,null,o).documents[0].items.filter(i=>i.kind==="graphic").length;
    assert.deepEqual([drawn(streams(off)),drawn(streams(off),{fullRecords:false})],[1,2]);
    assert.deepEqual([WafflePCB.regionTwins(streams(off)).length,WafflePCB.regionTwins(streams(off),false).length],[1,2]);
    assert.equal(drawn(streams(rect(1,1,2,3.1))),2,"another extent");
    assert.equal(drawn(streams([...pts.slice(0,2),[2,2.5],...pts.slice(2)])),2,"another shape of that extent");
    assert.equal(drawn(streams(off,{layer:32})),2,"another layer");
    // The file's own arc resolution does not let regions that differ be taken for one.
    const coarse=text=>{const s=streams(rect(1,1,2,3.1));s.set("regions6/data",raw(rect(1,1,2,3.1),[],{resolution:text}));s.set("shapebasedregions6/data",raw(pts,[],{shape:true,resolution:text}));return s;};
    for(const text of ["50mm","1e999mil"])assert.equal(drawn(coarse(text)),2,text);
    // Records that cannot be compared stay two regions, and the import says so.
    const unread=WafflePCB.read("Free.PcbDoc",coarse("wide"),null).documents[0];
    assert.equal(unread.items.filter(i=>i.kind==="graphic").length,2);assert.ok(unread.notes.some(n=>/^Region records that could not be compared: .*wide \(1\)\.$/.test(n)),unread.notes.join("\n"));
  }
  // Coverlay outlines have no Waffle counterpart, and are named.
  {
    const streams=new Map(r.streams);streams.set("polygons6/data",props("LAYER=UNKNOWN|LAYER_V7=MECHANICAL64532|POLYGONTYPE=CoverlayOutline|HATCHSTYLE=Solid|"+rect(0,0,9,9).map(([x,y],i)=>`KIND${i}=0|VX${i}=${x}mm|VY${i}=${y}mm`).join("|")));
    const notes=WafflePCB.read("Flex.PcbDoc",streams).notes;
    assert(notes.some(n=>/^Coverlay outlines not kept.*\(1\)\.$/.test(n)),notes.join("\n"));
    assert(!notes.some(n=>/unsupported polygon record/.test(n)));
  }

  // The exact Altium copy re-reads its source the way the board was imported, before and after this reader.
  const pack=streams=>{
    const file=CFB.utils.cfb_new();
    for(const [key,data] of streams)CFB.utils.cfb_add(file,"/"+key.replace("board6/data","Board6/Data").replace("nets6/data","Nets6/Data").replace("boardregions/data","BoardRegions/Data").replace("boardregions/header","BoardRegions/Header"),data);
    return Buffer.from(CFB.write(file,{type:"buffer"}));
  };
  const bytes=pack(r.streams);
  for(const rigidFlex of [true,false]){
    const p=project(WaffleAltiumIO.read("Flex.PcbDoc",bytes)),d=p.documents[0];
    if(!rigidFlex){d.stackup=A.clone(older.doc.stackup);delete d.sourceFlexVersion;}
    const saved=JSON.parse(JSON.stringify(p));A.validate(saved);
    assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(saved.documents[0],saved.library,bytes).bytes),bytes);
    if(rigidFlex){saved.documents[0].stackup.bends[0].angle=5;assert.throws(()=>WaffleSourceCopy.prepare(saved.documents[0],saved.library,bytes),/stackup/i);}
  }
  // Half a turn up and half a turn down are one orientation and two folds.
  {
    const half=pack(load([left,tail([bend(0,"1.8E2",mm(2),1,mm(12),0,mm(12),mm(10))])]).streams),p=project(WaffleAltiumIO.read("Flex.PcbDoc",half)),row=p.documents[0].stackup.bends[0];
    assert.equal(row.angle,180);WaffleSourceCopy.prepare(p.documents[0],p.library,half);
    row.angle=-180;assert.throws(()=>WaffleSourceCopy.prepare(p.documents[0],p.library,half),/stackup/i);
  }

  // The ASCII form carries the same fields. A region without its outline is named with its bends.
  const text=(...regions)=>["|RECORD=Board|"+boardFields+"|"+[stacks(),v8(),legacy].join("|"),...regions].join("\n")+"\n";
  const corners=pts=>pts.map(([x,y],i)=>`VX${i}=${x}mm|VY${i}=${y}mm`).join("|");
  const record=(name,id,pts,extra)=>`|RECORD=Region|OBJECTKIND=BoardRegion|NAME=${name}|LAYERSTACKID=${id}|LAYER=KEEPOUT|${pts?"MAINCONTOURVERTEXCOUNT=4|"+corners(pts)+"|":""}${extra}`;
  const parse=t=>WafflePCB.read("Flex.PcbDoc",null,t).documents[0];
  const base=record("Base",RIGID,rect(0,0,12,30),"BENDINGLINECOUNT=0"),arm=pts=>record("Arm",FLEX,pts,"BENDINGLINECOUNT=2|"+good.join("|"));
  const a=parse(text(base,arm(rect(12,5,18,10))));
  const near=b=>({...b,a:at(b.a),b:at(b.b)});
  assert.deepEqual([a.stackup.substacks,a.stackup.bends.map(near)],[s.substacks,s.bends.map(near)]);
  assert(!a.notes.some(n=>/Omitted region/.test(n)));
  const bare=parse(text(base,arm(null)));
  assert.deepEqual([bare.stackup.regions?.length,bare.stackup.bends],[1,undefined]);
  assert(bare.notes.some(n=>/board region Arm and its 2 bending lines/.test(n)),bare.notes.join("\n"));
}
{
  // Altium's regions meet the board edge along chords of their own, overlap by a few ticks, stop at cutouts, and can hold
  // slivers. After the import they tile the outline exactly. Each random board is a strip with arcs and slots in its long
  // sides and round holes, some of them on a split line; what the regions should cover is known from how it was cut.
  const F=WaffleAltiumStackup.fitRegions, R=WaffleRigidFlex;
  let state=20251;const rnd=()=>(state=Math.imul(state^state>>>15,1|state)+0x6d2b79f5|0,((state^state>>>14)>>>0)/4294967296), pick=(a,b)=>a+(b-a)*rnd();
  const areaOf=p=>Math.abs(p.reduce((t,a,i)=>{const b=p[(i+1)%p.length];return t+a[0]*b[1]-b[0]*a[1];},0)/2);
  const circle=(x,y,r,n,off)=>Array.from({length:n},(_,i)=>[x+r*Math.cos(2*Math.PI*(i+off)/n),y+r*Math.sin(2*Math.PI*(i+off)/n)]);
  let boards=0,holes=0;
  for(let seed=0;seed<150;seed++){
    // Two chordings of one half-round bump on the top and bottom edge between neighbouring cuts.
    const n=2+Math.floor(rnd()*4),w=20,h=10,bumps=Array.from({length:n},()=>[pick(.5,3),pick(.5,3)]),noise=()=>pick(-1,1)*2e-5;
    const arc=(cx,cy,r,from,to,k)=>Array.from({length:k-1},(_,i)=>{const t=(from+(to-from)*(i+1)/k)*Math.PI;return [cx+r*Math.cos(t),cy+r*Math.sin(t)];});
    const steps=(r,tol)=>Math.max(4,Math.ceil(Math.PI/(2*Math.acos(1-tol/r))));
    const top=(i,tol,back)=>{const a=arc(w*(i+.5),0,bumps[i][0],1,0,steps(bumps[i][0],tol)),b=[[w*(i+.5)-bumps[i][0],0],...a,[w*(i+.5)+bumps[i][0],0]];return back?b.reverse():b;};
    const bottom=(i,tol)=>[[w*(i+.5)+bumps[i][1],-h],...arc(w*(i+.5),-h,bumps[i][1],0,-1,steps(bumps[i][1],tol)),[w*(i+.5)-bumps[i][1],-h]];
    const all=[...Array(n).keys()],outline=[[0,0],...all.flatMap(i=>top(i,.005)),[n*w,0],[n*w,-h],...[...all].reverse().flatMap(i=>bottom(i,.005)),[0,-h]];
    // A hole on split line i is bounded by both neighbours; its two sides see it with their own chords.
    const cut=all.slice(1).map(()=>rnd()<.6?{r:pick(.5,2),y:pick(-7,-3)}:null);
    const cutouts=cut.flatMap((c,i)=>c?[circle(w*(i+1),c.y,c.r,4*Math.ceil(steps(c.r,.005)/2),0)]:[]);
    const regions=all.map(i=>{
      const l=w*i+noise(),e=w*(i+1)+noise(),lc=cut[i-1],rc=cut[i],p=[[l,0]];
      p.push(...top(i,.0127),[e,0]);
      if(rc)p.push([e,rc.y+rc.r],...arc(w*(i+1),rc.y,rc.r,.5,1.5,steps(rc.r,.0127)),[e,rc.y-rc.r]);
      p.push([e,-h],...bottom(i,.0127),[l,-h]);
      if(lc)p.push([l,lc.y-lc.r],...arc(w*i,lc.y,lc.r,-.5,.5,steps(lc.r,.0127)),[l,lc.y+lc.r]);
      const turn=Math.floor(rnd()*p.length),ring=[...p.slice(turn),...p.slice(0,turn)].map(([x,y])=>[x+noise()/4,y+noise()/4]);
      return {id:"region-"+(i+1),name:"R"+(i+1),stack:"main",points:rnd()<.5?ring.reverse():ring};
    });
    if(rnd()<.3)regions.splice(1,0,{id:"sliver",name:"Sliver",stack:"main",points:[[w,-2],[w+.01,-2.05],[w,-2.05]]});
    const slivers=regions.length-n, line={id:"b",a:[w/2,-1e-2],b:[w/2,-h+1e-2],angle:90,radius:1}, given=regions.map(g=>areaOf(g.points));
    const doc={kind:"pcb",items:[],outline,boardShape:{version:1,contour:[],cutouts:cutouts.map(c=>c.map((a,i)=>({kind:"line",a,b:c[(i+1)%c.length]})))},stackup:{regions,bends:[line]}};
    const say=F(doc),fit=doc.stackup.regions,cover=R.regionsResolved(doc,new Map()).coverage;
    assert(cover.ok,`board ${seed}: ${JSON.stringify(cover)}`);
    assert.deepEqual(R.regions(doc).map(g=>g.points),fit.map(g=>g.points),"the stored regions tile the board as they are");
    assert.deepEqual(say,slivers?["Board regions without area left out: 1."]:[],"board "+seed);
    assert.equal(fit.length,n);
    // Each hole went whole to one neighbour; nothing else moved by more than the two chordings differ.
    const taken=fit.reduce((t,g)=>t+areaOf(g.points),0)-given.reduce((t,a)=>t+a,0),cutArea=cutouts.reduce((t,c)=>t+areaOf(c),0);
    assert(Math.abs(taken-cutArea)<.03*areaOf(outline)/h,`board ${seed}: ${taken} for ${cutArea}`);
    // Splitting back gives neighbours one shared line: every corner of one on the other's edge is a corner of both.
    for(const [i,g] of fit.entries())for(const [j,q] of fit.entries())if(i!==j)for(const p of g.points)q.points.forEach((a,k)=>{
      const b=q.points[(k+1)%q.points.length],l=Math.hypot(b[0]-a[0],b[1]-a[1]),t=((p[0]-a[0])*(b[0]-a[0])+(p[1]-a[1])*(b[1]-a[1]))/l/l;
      if(t>0&&t<1&&l*t>2e-3&&l*(1-t)>2e-3)assert(Math.abs((p[0]-a[0])*(b[1]-a[1])-(p[1]-a[1])*(b[0]-a[0]))/l>5e-4,`board ${seed}: corner ${p} on an edge of region ${j}`);
    });
    boards++;holes+=cutouts.length;
  }
  assert(boards===150&&holes>150);
  // A slot whose arc ends a hair past, on or short of a split line cuts the lower side in two, or almost.
  for(let seed=0;seed<150;seed++){
    const w=30,h=12,split=-pick(3,8),r=pick(1,5),cx=pick(8,22),past=[pick(.001,.015),0,-pick(.001,.015)][seed%3],y=split+past-r,noise=()=>pick(-1,1)*2e-5;
    const top=(tol,from,to)=>{const k=Math.max(2,Math.ceil(Math.abs(to-from)*Math.PI/(2*Math.acos(1-tol/r))));return Array.from({length:k+1},(_,i)=>{const t=(from+(to-from)*i/k)*Math.PI;return [cx+r*Math.cos(t),y+r*Math.sin(t)];});};
    const outline=[[0,0],[w,0],[w,-h],[cx+r,-h],...top(.005,0,1),[cx-r,-h],[0,-h]],s=split+noise(),edge=past>0?Math.acos((split-y)/r)/Math.PI:0;
    const lower=past>0?[[[0,split],...top(.0127,.5+edge,1).map(([x,v],i)=>[x,i?v:split]),[cx-r,-h],[0,-h]],[[w,split],...top(.0127,.5-edge,0).map(([x,v],i)=>[x,i?v:split]),[cx+r,-h],[w,-h]]]
      :[[[0,split],[w,split],[w,-h],[cx+r,-h],...top(.0127,0,1),[cx-r,-h],[0,-h]]];
    const doc={kind:"pcb",items:[],outline,stackup:{regions:[[[0,0],[w,0],[w,s],[0,s]],...lower].map((points,i)=>({id:"r"+i,name:"R"+i,stack:"main",points}))}};
    const say=F(doc),cover=R.regionsResolved(doc,new Map()).coverage;
    assert(cover.ok&&!say.length,`slot ${seed}, ${past} past the line: ${JSON.stringify(cover)} ${say}`);
    assert.deepEqual(R.regions(doc).map(g=>g.points),doc.stackup.regions.map(g=>g.points));
  }
  // One region that fills the board is the outline, also where the outline runs back over itself for a hair.
  const back=[[0,0],[20,0],[20,10],[20.0000025,9.9984],[20,10],[0,10]],lone={kind:"pcb",items:[],outline:back,stackup:{regions:[{id:"a",stack:"main",points:[...back.slice(1),back[0]]}]}};
  assert.deepEqual([F(lone),lone.stackup.regions[0].points],[[],back]);
  // Regions that leave part of the board out stay as they are drawn, and that is said.
  const part={kind:"pcb",items:[],outline:rect(0,0,20,10),stackup:{regions:[{id:"a",stack:"main",points:rect(0,0,8,10)},{id:"b",stack:"main",points:rect(12,0,8,10)}]}};
  assert.match(F(part).join(),/do not fill the board outline: they cover 160\.00 of 200\.00 mm\u00b2/);
  assert.deepEqual(part.stackup.regions.map(g=>areaOf(g.points)),[80,80]);
}
console.log("PASS binary and ASCII regions, source twins, curved manufacturing artwork, scoped keepouts and footprint polygon cutouts.");
