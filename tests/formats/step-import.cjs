"use strict";
// STEP component models (step-import.js): the bounded reader (size, entity, nesting and
// reference caps), tessellation of planes, cylinders, faceted B-reps, B-spline and circle
// edges, colours, units and assemblies, checked by enclosed volume and bounding box; and
// Waffle's own STEP export read back.
const assert=require("node:assert/strict");
for(const m of ["model","parts","pcb-appearance","pcb-pours","stackup","board-shape","rigid-flex","zip","fab-outputs","step-export","step-import"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
const {StepModel}=require("../support/step-model.cjs");
const S=WaffleSTEP,SI=WaffleSTEPImport,A=Waffle;
const log=(...a)=>(globalThis.console?.log||globalThis.print||(()=>{}))(...a);
const near=(a,b,e,m)=>assert.ok(Math.abs(a-b)<=e,(m?m+": ":"")+a+" vs "+b);
const vol=r=>{let v=0;for(const p of r.parts){const P=p.positions,I=p.indices;for(let i=0;i<I.length;i+=3){const a=I[i]*3,b=I[i+1]*3,c=I[i+2]*3;
  v+=(P[a]*(P[b+1]*P[c+2]-P[b+2]*P[c+1])-P[a+1]*(P[b]*P[c+2]-P[b+2]*P[c])+P[a+2]*(P[b]*P[c+1]-P[b+1]*P[c]))/6;}}return v;};
const wrap=(data,unit="(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))")=>"ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('t','',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n#1="+unit+";\n"+data+"\nENDSEC;\nEND-ISO-10303-21;\n";

// A 10 mm board with one component, whose model is this STEP text.
function placed(stepText,at={x:0,y:0}){
  const doc=A.sheet("pcb","B"),{x,y}=at;doc.outline=[[x-5,y-5],[x+5,y-5],[x+5,y+5],[x-5,y+5]];
  doc.items.push({id:"u",kind:"part",def:"d",ref:"U1",angle:0,layer:"Top",...at});
  return {doc,project:{name:"B",documents:[doc],library:[{id:"d",name:"D",prefix:"U",pins:[],footprint:{name:"F",pads:[],shapes:[],model3d:{stepText}}}]}};
}

// 1. Round holes in an unplated substrate, measured independently of the exporter.
for(const authored of [false,true]){
  const doc=A.sheet("pcb","Plate");doc.outline=[[0,0],[40,0],[40,20],[0,20]];
  for(let k=0;k<4;k++)doc.items.push({id:"v"+k,kind:"via",x:5+k*10,y:10,diameter:2,drill:1.2});
  if(authored){
    doc.stackup=WaffleStackup.build(["Signal","Signal"]);
    doc.stackup.layers.find(l=>l.type==="Dielectric").thickness=1.8;
    doc.stackup.layers.find(l=>l.key==="Top").thickness=.07;
    doc.stackup.layers.find(l=>l.type==="Solder Mask").thickness=.015;
  }
  // Derived rigid stack: 1.51 dielectric + 0.07 copper + 0.02032 mask.
  // Explicit stack: 1.8 dielectric + 0.105 copper + 0.02516 mask.
  const height=authored?1.8:1.51, finished=authored?1.93016:1.60032;
  const p={name:"Plate",documents:[doc],library:[]}, before=S.model(p,doc);
  near(WaffleStackup.thickness(doc,new Map()),finished,1e-9,"finished stack thickness");
  const r=SI.tessellate(S.export(p,doc,{deterministic:true}));log(SI.summary(r));
  assert.equal(r.stats.solids,1);assert.equal(r.stats.approximated,0);assert.ok(r.stats.cylindrical>=8,"hole walls are cylinders");
  const want=(40*20-4*Math.PI*.36)*height;
  near(vol(r),want,want*2e-3,"volume of the dielectric plate with holes");
  assert.deepEqual(r.bbox.map(v=>+v.toFixed(4)),[0,-20,0,40,0,height]);
  assert.deepEqual(S.model(p,doc,{copper:true}).board.bodies,before.board.bodies,
    "including copper leaves the substrate envelope unchanged");
}
// 2. A faceted cube (FACETED_BREP, POLY_LOOP) in inches, red.
{
  const v=[[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
  const F=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]];
  let d="",n=10;const id=()=>++n,pts=v.map(p=>{const i=id();d+="#"+i+"=CARTESIAN_POINT('',("+p.join(".,")+".));\n";return i;});
  const faces=F.map(f=>{const l=id();d+="#"+l+"=POLY_LOOP('',("+f.map(k=>"#"+pts[k]).join(",")+"));\n";const b=id();d+="#"+b+"=FACE_OUTER_BOUND('',#"+l+",.T.);\n";const fc=id();d+="#"+fc+"=FACE('',(#"+b+"));\n";return fc;});
  const sh=id();d+="#"+sh+"=CLOSED_SHELL('',("+faces.map(x=>"#"+x).join(",")+"));\n";const so=id();d+="#"+so+"=FACETED_BREP('cube',#"+sh+");\n";
  d+="#"+id()+"=SHAPE_REPRESENTATION('',(#"+so+"),#2);\n#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);\n";
  d+="#"+id()+"=STYLED_ITEM('',(#5),#"+so+");\n#5=PRESENTATION_STYLE_ASSIGNMENT((#6));\n#6=SURFACE_STYLE_USAGE(.BOTH.,#7);\n#7=SURFACE_SIDE_STYLE('',(#8));\n#8=SURFACE_STYLE_FILL_AREA(#9);\n#9=FILL_AREA_STYLE('',(#3));\n#3=FILL_AREA_STYLE_COLOUR('',#4);\n#4=COLOUR_RGB('',1.,0.,0.);";
  const r=SI.tessellate(wrap(d,"(CONVERSION_BASED_UNIT('INCH',#99)LENGTH_UNIT()NAMED_UNIT(*));\n#99=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#98);\n#98=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))"));
  assert.equal(r.stats.faceted,6);near(vol(r),25.4**3,1e-3,"inch cube volume");assert.deepEqual(r.parts[0].color,[1,0,0]);
  // Every SI prefix scales by its power of ten, and a conversion-based unit by its stated factor.
  const si=p=>"(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT("+p+",.METRE.))";
  const sized=[[si(".DECI."),100],[si(".CENTI."),10],[si(".MILLI."),1],[si("$"),1000],[si(".MICRO."),.001],[si(".NANO."),1e-6],[si(".KILO."),1e6],
    ["(CONVERSION_BASED_UNIT('MIL',#99)LENGTH_UNIT()NAMED_UNIT(*));\n#99=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.001),#98);\n#98=(CONVERSION_BASED_UNIT('INCH',#97)LENGTH_UNIT()NAMED_UNIT(*));\n#97=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.0254),#96);\n#96="+si("$"),.0254],
    ["(CONVERSION_BASED_UNIT('FOOT',#99)LENGTH_UNIT()NAMED_UNIT(*));\n#99=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(304.8),#98);\n#98="+si(".MILLI."),304.8]];
  for(const [unit,mm] of sized){
    const box=SI.tessellate(wrap(d.replace(/#\d+=STYLED_ITEM[^]*$/,""),unit)).bbox;
    assert.deepEqual(box.map(v=>+(v/mm).toFixed(6)),[0,0,0,1,1,1],unit.split("\n")[0]+" scales a unit cube to "+mm+" mm");
  }
}
// 3. A cylinder (two full circles, no seam) between two planar discs, and a B-spline edge.
function cylinderModel(r=2,h=5){
  return wrap(`#10=CARTESIAN_POINT('',(0.,0.,0.));#11=DIRECTION('',(0.,0.,1.));#12=DIRECTION('',(1.,0.,0.));#13=AXIS2_PLACEMENT_3D('',#10,#11,#12);
#14=CARTESIAN_POINT('',(0.,0.,${h}.));#15=AXIS2_PLACEMENT_3D('',#14,#11,#12);#16=DIRECTION('',(0.,0.,-1.));#17=AXIS2_PLACEMENT_3D('',#10,#16,#12);
#20=CIRCLE('',#13,${r}.);#21=CIRCLE('',#15,${r}.);#22=CARTESIAN_POINT('',(${r}.,0.,0.));#23=CARTESIAN_POINT('',(${r}.,0.,${h}.));
#24=VERTEX_POINT('',#22);#25=VERTEX_POINT('',#23);#26=EDGE_CURVE('',#24,#24,#20,.T.);#27=EDGE_CURVE('',#25,#25,#21,.T.);
#30=ORIENTED_EDGE('',*,*,#26,.F.);#31=EDGE_LOOP('',(#30));#32=FACE_OUTER_BOUND('',#31,.T.);#33=PLANE('',#17);#34=ADVANCED_FACE('',(#32),#33,.T.);
#40=ORIENTED_EDGE('',*,*,#27,.T.);#41=EDGE_LOOP('',(#40));#42=FACE_OUTER_BOUND('',#41,.T.);#43=PLANE('',#15);#44=ADVANCED_FACE('',(#42),#43,.T.);
#50=ORIENTED_EDGE('',*,*,#26,.T.);#51=EDGE_LOOP('',(#50));#52=FACE_BOUND('',#51,.T.);#53=ORIENTED_EDGE('',*,*,#27,.F.);#54=EDGE_LOOP('',(#53));#55=FACE_BOUND('',#54,.T.);
#56=CYLINDRICAL_SURFACE('',#13,${r}.);#57=ADVANCED_FACE('',(#52,#55),#56,.T.);
#60=CLOSED_SHELL('',(#34,#44,#57));#61=MANIFOLD_SOLID_BREP('pin',#60);#62=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#61,#13),#2);#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);`);
}
{
  const r=SI.tessellate(cylinderModel(2,5));log(SI.summary(r));
  assert.equal(r.stats.cylindrical,1);assert.equal(r.stats.planar,2);near(vol(r),Math.PI*4*5,Math.PI*4*5*0.02,"cylinder volume (chords)");
  assert.deepEqual(r.bbox.map(v=>+v.toFixed(0)),[-2,-2,0,2,2,5]);
}
{
  // A planar quarter disc whose arc is a quadratic rational B-spline (exact circle), extruded nowhere: area check.
  const w=Math.SQRT1_2;
  const d=`#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(10.,0.,0.));#12=CARTESIAN_POINT('',(10.,10.,0.));#13=CARTESIAN_POINT('',(0.,10.,0.));
#20=VERTEX_POINT('',#10);#21=VERTEX_POINT('',#11);#22=VERTEX_POINT('',#13);
#30=DIRECTION('',(1.,0.,0.));#31=VECTOR('',#30,10.);#32=LINE('',#10,#31);#33=EDGE_CURVE('',#20,#21,#32,.T.);
#34=(BOUNDED_CURVE()B_SPLINE_CURVE(2,(#11,#12,#13),.CIRCULAR_ARC.,.F.,.F.)B_SPLINE_CURVE_WITH_KNOTS((3,3),(0.,1.),.UNSPECIFIED.)CURVE()GEOMETRIC_REPRESENTATION_ITEM()RATIONAL_B_SPLINE_CURVE((1.,${w},1.))REPRESENTATION_ITEM(''));
#35=EDGE_CURVE('',#21,#22,#34,.T.);#36=DIRECTION('',(0.,-1.,0.));#37=VECTOR('',#36,10.);#38=LINE('',#13,#37);#39=EDGE_CURVE('',#22,#20,#38,.T.);
#40=EDGE_LOOP('',(#41,#42,#43));#41=ORIENTED_EDGE('',*,*,#33,.T.);#42=ORIENTED_EDGE('',*,*,#35,.T.);#43=ORIENTED_EDGE('',*,*,#39,.T.);
#44=FACE_OUTER_BOUND('',#40,.T.);#45=DIRECTION('',(0.,0.,1.));#46=AXIS2_PLACEMENT_3D('',#10,#45,#30);#47=PLANE('',#46);#48=ADVANCED_FACE('',(#44),#47,.T.);
#49=OPEN_SHELL('',(#48));#50=SHELL_BASED_SURFACE_MODEL('',(#49));#51=SHAPE_REPRESENTATION('',(#50),#2);#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);`;
  const r=SI.tessellate(wrap(d));let area=0;
  for(const p of r.parts){const P=p.positions,I=p.indices;for(let i=0;i<I.length;i+=3){const a=I[i]*3,b=I[i+1]*3,c=I[i+2]*3;area+=((P[b]-P[a])*(P[c+1]-P[a+1])-(P[b+1]-P[a+1])*(P[c]-P[a]))/2;}}
  near(area,Math.PI*25,Math.PI*25*0.01,"quarter disc bounded by a rational B-spline");
}
// 4. An assembly: the cylinder placed twice through representation relationships.
{
  const base=cylinderModel(1,2),data=base.slice(base.indexOf("DATA;")+5,base.indexOf("ENDSEC;",base.indexOf("DATA;")));
  const asm=data+`#200=CARTESIAN_POINT('',(10.,0.,0.));#201=AXIS2_PLACEMENT_3D('',#200,#11,#12);#202=CARTESIAN_POINT('',(-10.,0.,0.));#203=AXIS2_PLACEMENT_3D('',#202,#11,#12);
#210=SHAPE_REPRESENTATION('asm',(#13,#201,#203),#2);
#211=(REPRESENTATION_RELATIONSHIP('','',#62,#210)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#212)SHAPE_REPRESENTATION_RELATIONSHIP());#212=ITEM_DEFINED_TRANSFORMATION('','',#13,#201);
#213=(REPRESENTATION_RELATIONSHIP('','',#62,#210)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#214)SHAPE_REPRESENTATION_RELATIONSHIP());#214=ITEM_DEFINED_TRANSFORMATION('','',#13,#203);`;
  const r=SI.tessellate("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n"+asm+"\nENDSEC;\nEND-ISO-10303-21;\n");
  assert.equal(r.stats.solids,2,"placed twice");assert.deepEqual(r.bbox.map(v=>+v.toFixed(1)),[-11,-1,0,11,1,2]);
}
// 5. Untrusted input: caps and errors, never a hang.
{
  assert.throws(()=>SI.tessellate("hello"),/Not an ISO 10303-21/);
  assert.throws(()=>SI.tessellate(wrap("#2=FOO(((((((((((((((((((((((((((((((((((((((1)))))))))))))))))))))))))))))))))))))));")),/deeper than/);
  let many="";for(let i=0;i<60;i++)many+="#"+(i+10)+"=CARTESIAN_POINT('',(0.,0.,0.));";
  assert.throws(()=>SI.tessellate(wrap(many),{limits:{entities:50}}),/more than 50 entities/);
  assert.throws(()=>SI.tessellate(wrap(many),{limits:{bytes:100}}),/larger than/);
  assert.throws(()=>SI.tessellate(wrap("#2=FOO(1,);")),/Expected|Unexpected/);
  assert.throws(()=>SI.tessellate("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1=FOO(1);"),/not terminated/);
  // A reference cycle in the representation tree terminates.
  const cyc=wrap(`#10=SHAPE_REPRESENTATION('',(),#2);#11=SHAPE_REPRESENTATION('',(),#2);#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);
#12=(REPRESENTATION_RELATIONSHIP('','',#10,#11)SHAPE_REPRESENTATION_RELATIONSHIP());#13=(REPRESENTATION_RELATIONSHIP('','',#11,#10)SHAPE_REPRESENTATION_RELATIONSHIP());`);
  const r=SI.tessellate(cyc);assert.equal(r.parts.length,0);assert.match(r.notes.join(" "),/bounding box/);
  // Colours: pre-defined ones, one on the shape or on a placed copy, an override, and a line style beside the surface's.
  {
    const style=(f,colour,also=[])=>f.add(`PRESENTATION_STYLE_ASSIGNMENT((${[...also,f.add(`SURFACE_STYLE_USAGE(.BOTH.,${f.add(`SURFACE_SIDE_STYLE('',(${f.add(`SURFACE_STYLE_FILL_AREA(${f.add(`FILL_AREA_STYLE('',(${f.add(`FILL_AREA_STYLE_COLOUR('',${colour})`)}))`)})`)}))`)})`)]}))`);
    const rgb=(f,...c)=>f.add(`COLOUR_RGB('',${c.map(v=>v+".")})`),named=(f,n)=>f.add(`DRAUGHTING_PRE_DEFINED_COLOUR('${n}')`),styled=(f,s,item)=>f.add(`STYLED_ITEM('',(${s}),${item})`);
    const shown=build=>{const f=new StepModel();build(f);return SI.tessellate(f.text()).parts.map(p=>p.color);};
    assert.deepEqual(shown(f=>{const c=f.cube();styled(f,style(f,named(f,"white"),[f.add(`CURVE_STYLE('',$,$,${rgb(f,1,0,0)})`)]),c);f.shape([c]);}),[[1,1,1]]);
    assert.deepEqual(shown(f=>styled(f,style(f,rgb(f,1,0,0)),f.shape([f.cube()]))),[[1,0,0]]);
    assert.deepEqual(shown(f=>{const part=f.shape([f.cube()]),[a,b]=f.mapped(part,[0,0,0],[5,0,0]);styled(f,style(f,rgb(f,0,0,1)),a);styled(f,style(f,named(f,"yellow")),b);f.shape([a,b]);}),[[0,0,1],[1,1,0]]);
    assert.deepEqual(shown(f=>{const c=f.cube(),s=styled(f,style(f,rgb(f,1,0,0)),c);f.add(`OVER_RIDING_STYLED_ITEM('',(${style(f,rgb(f,0,1,0))}),${c},${s})`);f.shape([c]);}),[[0,1,0]]);
  }
  // The box of a curved face is its surface's, not its boundary's.
  {
    const box=f=>SI.tessellate(f.text()).bbox,close=(got,want,name)=>got.forEach((v,i)=>assert.ok(Math.abs(v-want[i])<.03,name+": "+got+" != "+want));
    // A dome of r=2 on a circle, and the same circle run backwards: the rest of a sphere, below it, does not reach 2.
    for(const [edges,bounds] of [[["#e"],[-2,-2,0,2,2,2]],[["-#e"],[-2,-2,-2,2,2,0]]]){
      const f=new StepModel(),v=f.vertex([2,0,0]),e=f.edge(v,v,f.circle(2));
      f.shape([f.sheet([f.face(f.add(`SPHERICAL_SURFACE('',${f.axes()},2.)`),[f.loop(edges.map(x=>x.replace("#e",e)))])])]);
      close(box(f),bounds,"dome");
    }
    // Half a torus standing on its ends, with its seam: the top is at R+r.
    {
      const f=new StepModel(),ends=[-4,4].map(x=>f.vertex([x,0,0])),ring=[-3,3].map((x,i)=>f.edge(ends[i],ends[i],f.circle(1,[x,0,0],[0,0,1],[Math.sign(x),0,0])));
      const seam=f.edge(ends[0],ends[1],f.circle(4,[0,0,0],[0,1,0],[-1,0,0]));
      f.shape([f.sheet([f.face(f.add(`TOROIDAL_SURFACE('',${f.axes([0,0,0],[0,1,0],[1,0,0])},3.,1.)`),[f.loop([ring[0],seam,ring[1],"-"+seam])])])]);
      assert.ok(Math.abs(box(f)[5]-4)<.03,"torus top "+box(f));
    }
    // A bent patch: control points reach z=2, the surface z=1; a trim that leaves its middle out does not reach it.
    for(const x of [4,.4]){
      const f=new StepModel(),net=[[0,0],[2,2],[4,0]].map(([x,z])=>`(${[0,3].map(y=>f.point([x,y,z]))})`),z=x=>x-x*x/4;
      const s=f.add(`B_SPLINE_SURFACE_WITH_KNOTS('',2,1,(${net}),.UNSPECIFIED.,.F.,.F.,.F.,(3,3),(2,2),(0.,1.),(0.,1.),.UNSPECIFIED.)`);
      f.shape([f.sheet([f.face(s,[f.polygon([[0,0,0],[x,0,z(x)],[x,3,z(x)],[0,3,0]])])])]);
      assert.ok(Math.abs(box(f)[5]-(x===4?1:z(x)))<.05,"patch to "+x+": "+box(f));
    }
  }
  // A full cylinder wall drawn without a seam: one end cut at 45 degrees, and a wall with a window in it.
  {
    const wall=(top,window)=>{
      const f=new StepModel(),low=f.vertex([2,0,0]),loops=[f.loop([f.edge(low,low,f.circle(2))])];
      const high=f.vertex(top==="slope"?[2,0,7]:[2,0,10]);
      loops.push(f.loop(["-"+f.edge(high,high,top==="slope"?f.add(`ELLIPSE('',${f.axes([0,0,5],[-Math.SQRT1_2,0,Math.SQRT1_2],[Math.SQRT1_2,0,Math.SQRT1_2])},${2*Math.SQRT2},2.)`):f.circle(2,[0,0,10]))]));
      if(window!==undefined){
        const at=(d,z)=>[2*Math.cos(d*Math.PI/180),2*Math.sin(d*Math.PI/180),z],v=[[window-30,3],[window+30,3],[window+30,6],[window-30,6]].map(([d,z])=>f.vertex(at(d,z)));
        const lines=[[1,2],[0,3]].map(([a,b])=>f.edge(v[a],v[b],f.line(at(window+(a?30:-30),3),at(window+(a?30:-30),6)))),arcs=[[0,1,3],[3,2,6]].map(([a,b,z])=>f.edge(v[a],v[b],f.circle(2,[0,0,z])));
        loops.push(f.loop([lines[1],arcs[1],"-"+lines[0],"-"+arcs[0]]));
      }
      f.shape([f.sheet([f.face(f.add(`CYLINDRICAL_SURFACE('',${f.axes()},2.)`),loops)])]);
      const r=SI.tessellate(f.text());assert.equal(r.stats.cylindrical,1);
      let area=0;for(const {positions:P,indices:I} of r.parts)for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>P.slice(3*I[i+k],3*I[i+k]+3)),u=b.map((v,k)=>v-a[k]),w=c.map((v,k)=>v-a[k]);area+=Math.hypot(u[1]*w[2]-u[2]*w[1],u[2]*w[0]-u[0]*w[2],u[0]*w[1]-u[1]*w[0])/2;}
      return {area,top:r.bbox[5]};
    };
    const slope=wall("slope");
    assert.ok(Math.abs(slope.top-7)<.01&&Math.abs(slope.area-20*Math.PI)<1,"sloping end "+JSON.stringify(slope));
    // Away from the line where the angle starts over, across it, and with a corner on it.
    for(const middle of [180,0,10,30,-30]){const window=wall("flat",middle);assert.ok(Math.abs(window.area-(40*Math.PI-2*Math.PI))<1,"window at "+middle+" "+JSON.stringify(window));}
  }
  // Curved faces that no plane shows: [name, face, area]. Drawn to the tolerance, none of them a flat hull or left out.
  {
    const P=Math.PI,area=r=>{let sum=0;for(const {positions:Q,indices:I} of r.parts)for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>Q.slice(3*I[i+k],3*I[i+k]+3)),u=b.map((v,k)=>v-a[k]),w=c.map((v,k)=>v-a[k]);sum+=Math.hypot(u[1]*w[2]-u[2]*w[1],u[2]*w[0]-u[0]*w[2],u[0]*w[1]-u[1]*w[0])/2;}return sum;};
    const ring=(f,r,...axes)=>{const [o=[0,0,0],,x=[1,0,0]]=axes,v=f.vertex(o.map((c,k)=>c+r*x[k]));return f.edge(v,v,f.circle(r,...axes));};
    const drawn=make=>{const f=new StepModel();f.shape([f.sheet([make(f)])]);const r=SI.tessellate(f.text());assert.equal(r.stats.skipped,0);
      // The box is that of the triangles: a point none of them uses would hide a face drawn flat.
      const box=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];for(const {positions:Q,indices:I} of r.parts)for(const i of I)for(let k=0;k<3;k++){box[k]=Math.min(box[k],Q[3*i+k]);box[k+3]=Math.max(box[k+3],Q[3*i+k]);}
      box.forEach((v,k)=>near(r.bbox[k],v,1e-4,"box"));return r;};
    // A tube bent round 200 degrees: two end circles.
    const tube=f=>{const end=t=>ring(f,1,[5*Math.cos(t),5*Math.sin(t),0],[-Math.sin(t),Math.cos(t),0],[Math.cos(t),Math.sin(t),0]);return f.face(f.add(`TOROIDAL_SURFACE('',${f.axes()},5.,1.)`),[f.loop([end(0)]),f.loop(["-"+end(200*P/180)])]);};
    near(area(drawn(tube)),2*P*5*200*P/180,1,"bent tube");
    // A flat wire wound three times round a cylinder: a helix, up the end and back.
    const coil=f=>{
      const at=(t,z)=>[3*Math.cos(t),3*Math.sin(t),z],turn=2*P,line=(z,n=36*3)=>f.add(`POLYLINE('',(${Array.from({length:n+1},(_,i)=>f.point(at(turn*3*i/n,z+3*i/n)))}))`);
      const v=[at(0,0),at(turn*3,3),at(turn*3,3.4),at(0,.4)].map(p=>f.vertex(p)),low=f.edge(v[0],v[1],line(0)),top=f.edge(v[3],v[2],line(.4));
      return f.face(f.add(`CYLINDRICAL_SURFACE('',${f.axes()},3.)`),[f.loop([low,f.edge(v[1],v[2],f.line(at(0,3),at(0,3.4))),"-"+top,"-"+f.edge(v[0],v[3],f.line(at(0,0),at(0,.4)))])]);
    };
    near(area(drawn(coil)),3*2*P*3*.4,.2,"coil");
    // A cone down to its tip, bounded by the one circle where its radius is given.
    const cone=drawn(f=>f.face(f.add(`CONICAL_SURFACE('',${f.axes()},3.,${Math.atan(3/4)})`),[f.loop(["-"+ring(f,3)])]));
    near(cone.bbox[2],-4,1e-3,"the tip of a cone");near(area(cone),P*3*5,1.5,"cone");
    // Half a ball as a circle and a seam to the pole and back, either half, large and as small as a solder ball.
    for(const [r,off] of [[2,.6],[.25,.03]])for(const up of [1,-1]){
      const ball=drawn(f=>{const v=f.vertex([r,0,0]),pole=f.vertex([0,0,up*r]),seam=f.edge(v,pole,f.circle(r,[0,0,0],[0,-up,0])),c=f.edge(v,v,f.circle(r));
        return f.face(f.add(`SPHERICAL_SURFACE('',${f.axes()},${r}${r<1?"":"."})`),[f.loop([up>0?c:"-"+c,seam,"-"+seam])]);});
      near(area(ball),2*P*r*r,off,"half a ball of "+r);near(ball.bbox[up>0?5:2],up*r,1e-6,"its pole");
    }
    // More than half a ball, at a place where rounding leaves the seam a sliver wide: it was drawn as a flat disc.
    const most=drawn(f=>{const v=f.vertex([9.2,0,2.1]),seam=f.edge(f.vertex([8,0,-1.5]),v,f.circle(2,[8,0,.5],[-2.5e-16,-1,0],[1,-2.5e-16,0]));
      return f.face(f.add(`SPHERICAL_SURFACE('',${f.axes([8,0,.5])},2.)`),[f.loop(["-"+f.edge(v,v,f.circle(1.2,[8,0,2.1])),"-"+seam,seam])]);});
    near(area(most),2*P*2*3.6,1,"most of a ball");
    // A ball flattened at two sides, and a bent tube with a window across the line where its angle starts over.
    const sides=drawn(f=>{const c=Math.sqrt(4-1.8**2);return f.face(f.add(`SPHERICAL_SURFACE('',${f.axes()},2.)`),[f.loop(["-"+ring(f,c,[1.8,0,0],[1,0,0],[0,1,0])]),f.loop([ring(f,c,[-1.8,0,0],[1,0,0],[0,1,0])])]);});
    near(area(sides),2*P*2*3.6,1.5,"a ball without its sides");
    const patch=drawn(f=>{
      const at=(u,v)=>[(5+Math.cos(v))*Math.cos(u),(5+Math.cos(v))*Math.sin(u),Math.sin(v)],box=(a,b,c,d)=>{
        const v=[[a,c],[b,c],[b,d],[a,d]].map(q=>f.vertex(at(...q))),along=t=>f.circle(5+Math.cos(t),[0,0,Math.sin(t)]),round=u=>f.circle(1,[5*Math.cos(u),5*Math.sin(u),0],[Math.sin(u),-Math.cos(u),0],[Math.cos(u),Math.sin(u),0]);
        const low=f.edge(v[0],v[1],along(c)),right=f.edge(v[1],v[2],round(b)),top=f.edge(v[3],v[2],along(d)),left=f.edge(v[0],v[3],round(a));return [low,right,"-"+top,"-"+left];};
      const [left,top,right,low]=box(.8,1.2,2.8,3.6).reverse().map(e=>e[0]==="-"?e.slice(1):"-"+e); // the window starts past the line, its frame before it
      return f.face(f.add(`TOROIDAL_SURFACE('',${f.axes()},5.,1.)`),[f.loop(box(.2,1.8,1.5,5)),f.loop([top,right,low,left])]);
    });
    const part=(du,a,b)=>du*(5*(b-a)+Math.sin(b)-Math.sin(a));
    near(area(patch),part(1.6,1.5,5)-part(.4,2.8,3.6),.6,"a bent patch with a window");
    // A barrel as a spline surface, its two ends and the seam in one bound: no plane shows it, though its ends do not cross there.
    const barrel=drawn(f=>{
      const n=48,at=(i,r,z)=>[r*Math.cos(2*P*i/n),r*Math.sin(2*P*i/n),z],rim=(r,z)=>Array.from({length:n+1},(_,i)=>f.point(at(i%n,r,z)));
      const net=[rim(20.6,0),rim(22,6),rim(21,12)],ones=Array.from({length:n+1},(_,i)=>i&&i<n?1:2),s=f.add(`B_SPLINE_SURFACE_WITH_KNOTS('',2,1,(${net.map(r=>`(${r})`)}),.UNSPECIFIED.,.F.,.T.,.F.,(3,3),(${ones}),(0.,1.),(${ones.map((_,i)=>i+".")}),.UNSPECIFIED.)`);
      const [low,high]=[[20.6,0],[21,12]].map(q=>f.vertex(at(0,...q))),end=(v,r)=>f.edge(v,v,f.add(`POLYLINE('',(${r}))`)),seam=f.edge(low,high,f.add(`POLYLINE('',(${Array.from({length:25},(_,i)=>{const t=i/24;return f.point([20.6*(1-t)**2+44*t*(1-t)+21*t*t,0,12*t]);})}))`));
      return f.face(s,[f.loop([end(low,net[0]),seam,"-"+end(high,net[2]),"-"+seam])]);
    });
    near(area(barrel),1608.6,6,"a barrel");
    // A thin wire as a spline surface wound into a coil, one end cut far askew: no triangle folds over.
    const wire=drawn(f=>{
      const n=12,m=72,R=.047,at=(u,v)=>{const t=v/m*18,c=[Math.cos(t),Math.sin(t)],k=(.5+R*Math.cos(u/n*2*P));return [k*c[0],k*c[1],.02*t+R*Math.sin(u/n*2*P)];};
      const net=Array.from({length:n+1},(_,i)=>`(${Array.from({length:m+1},(_,j)=>f.point(at(i%n,j)))})`),knots=k=>[Array.from({length:k+1},(_,i)=>i&&i<k?1:2),Array.from({length:k+1},(_,i)=>i+".")];
      const [mu,ku]=knots(n),[mv,kv]=knots(m),s=f.add(`B_SPLINE_SURFACE_WITH_KNOTS('',1,1,(${net}),.UNSPECIFIED.,.T.,.F.,.F.,(${mu}),(${mv}),(${ku}),(${kv}),.UNSPECIFIED.)`);
      const end=rise=>{const pts=Array.from({length:n+1},(_,i)=>at(i%n,rise(i%n))),v=f.vertex(pts[0]);return f.edge(v,v,f.add(`POLYLINE('',(${pts.map(p=>f.point(p))}))`));};
      return f.face(s,[f.loop([end(i=>i<6?i:12-i)]),f.loop(["-"+end(()=>m)])]);
    });
    let folded=0;for(const {positions:Q,normals:N,indices:I} of wire.parts)for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>Q.slice(3*I[i+k],3*I[i+k]+3)),u=b.map((v,k)=>v-a[k]),w=c.map((v,k)=>v-a[k]),x=[u[1]*w[2]-u[2]*w[1],u[2]*w[0]-u[0]*w[2],u[0]*w[1]-u[1]*w[0]];if(x.reduce((sum,v,k)=>sum+v*(N[3*I[i]+k]+N[3*I[i+1]+k]+N[3*I[i+2]+k]),0)<0)folded+=Math.hypot(...x)/2;}
    assert.ok(folded<.005*area(wire),"folded over: "+folded);
    // A wall of radius 50 with one end cut askew: every chord within the tolerance.
    const wall=drawn(f=>{const v=f.vertex([50,0,60]),k=Math.hypot(50,10);return f.face(f.add(`CYLINDRICAL_SURFACE('',${f.axes()},50.)`),[f.loop([ring(f,50)]),f.loop(["-"+f.edge(v,v,f.add(`ELLIPSE('',${f.axes([0,0,50],[-10/k,0,50/k],[50/k,0,10/k])},${k},50.)`))])]);});
    let off=0;for(const {positions:Q,indices:I} of wall.parts)for(let i=0;i<I.length;i+=3)for(let k=0;k<3;k++){const a=3*I[i+k],b=3*I[i+(k+1)%3];off=Math.max(off,50-Math.hypot(Q[a]+Q[b],Q[a+1]+Q[b+1])/2);}
    assert.ok(off<.025,"chord error "+off);
    // An arc that the file runs the wrong way round in its loop.
    const half=drawn(f=>{
      const v=[[2,0,0],[-2,0,0],[-2,0,3],[2,0,3]].map(p=>f.vertex(p)),low=f.edge(v[1],v[0],f.circle(2,[0,0,0],[0,0,-1])),top=f.edge(v[2],v[3],f.circle(2,[0,0,3],[0,0,-1]));
      return f.face(f.add(`CYLINDRICAL_SURFACE('',${f.axes()},2.)`),[f.loop([f.edge(v[3],v[0],f.line([2,0,3],[2,0,0])),low,f.edge(v[1],v[2],f.line([-2,0,0],[-2,0,3])),top])]);
    });
    near(area(half),2*P*3,.2,"half a wall");
    // A loop too narrow to tell its inside by: a strip whose bound runs either way, a pinhole, an arc there and back.
    const globe=(f,r)=>f.add(`SPHERICAL_SURFACE('',${f.axes()},${r}.)`),at=(u,z)=>[Math.sqrt(1-z*z)*Math.cos(u),Math.sqrt(1-z*z)*Math.sin(u),z];
    const strip=(f,[a,b,c,d]=[at(0,-.001),at(1,-.001),at(1,.001),at(0,.001)].map(p=>f.vertex(p)))=>[f.edge(a,b,f.circle(Math.sqrt(1-1e-6),[0,0,-.001])),f.edge(b,c,f.line(at(1,-.001),at(1,.001))),f.edge(c,d,f.circle(Math.sqrt(1-1e-6),[0,0,.001],[0,0,-1])),f.edge(d,a,f.line(at(0,.001),at(0,-.001)))];
    near(area(drawn(f=>f.face(globe(f,1),[f.loop(strip(f))]))),.002,1e-4,"a strip");
    for(const [name,loop] of [["a strip outside in",f=>strip(f).reverse().map(e=>"-"+e)],["a pinhole",f=>["-"+ring(f,.002,[Math.sqrt(1-4e-6),0,0],[1,0,0],[0,1,0])]]])
      near(area(drawn(f=>f.face(globe(f,1),[f.loop(loop(f))]))),4*P,.3,name);
    const there=(f,a=f.vertex(at(0,0)),b=f.vertex(at(1,0)))=>f.face(globe(f,1),[f.loop([f.edge(a,b,f.circle(1)),"-"+f.edge(a,b,f.circle(1))])]);
    // A face that cannot be read costs that face and a note, not the model.
    for(const [name,bad] of [["an arc there and back",there],["a bound that is none",f=>f.face(f.plane(),[f.add("EDGE_LOOP('',5)")])]]){
      const f=new StepModel(),kinds=[];f.shape([f.sheet([bad(f)]),f.cube()]);const r=SI.tessellate(f.text(),{faceResult:(id,kind)=>kinds.push(kind)});
      near(area(r)>10?area(r)-4*P:area(r),6,.3,name);assert.equal(r.stats.faces,7,name);
      if(name!=="an arc there and back"){assert.equal(kinds.filter(k=>k==="skipped").length,1,name);assert.match(r.notes.join(" "),/^1 face could not be read or drawn/,name);}
    }
    // Balls with holes in their sides, up to one of 200 mm: no triangle folds over, and the ends join the middle without a crack.
    for(const r of [2,100,200]){
      const x=Math.sqrt(1-.436**2)*r,ball=drawn(f=>f.face(globe(f,r),[f.loop(["-"+ring(f,.436*r,[x,0,0],[1,0,0],[0,1,0])]),f.loop([ring(f,.436*r,[-x,0,0],[1,0,0],[0,1,0])])]));
      near(area(ball)/(4*P*r*x),1,.01,"a ball of "+r+" with holes");
      const open=new Map(),name=(Q,i)=>[0,1,2].map(k=>(Q[3*i+k]/r).toFixed(6)).join();
      for(const {positions:Q,indices:I} of ball.parts)for(let i=0;i<I.length;i+=3)for(let k=0;k<3;k++){const a=I[i+k],b=I[i+(k+1)%3],[u,v]=[name(Q,a),name(Q,b)];if(u===v)continue;const back=v+" "+u;if(open.get(back)>0)open.set(back,open.get(back)-1);else open.set(u+" "+v,(open.get(u+" "+v)||0)+1);}
      const loose=[...open].filter(([e,n])=>n&&e.split(" ").some(p=>Math.abs(p.split(",")[0])<.89));
      assert.equal(loose.length,0,"cracks in a ball of "+r+": "+loose.length);
    }
  }
  // A solid with a void: the walls of the void are drawn too, and face into it, also where the file's flag is wrong. The
  // void lies far from the origin and one of its walls may be missing: neither says which way the others face.
  for(const [flag,walls] of [["F",6],["T",6],["F",5]]){
    const f=new StepModel(),shell=c=>/CLOSED_SHELL\('',\(.*\)\)/.exec(f.lines.find(l=>l.startsWith(c+"=")))&&c,of=cube=>shell(/'',(#\d+)/.exec(f.lines.find(l=>l.startsWith(cube+"=")))[1]);
    const outer=of(f.cube(3,[-90,40,40])),inner=of(f.cube(1,[-89,41,41]));
    if(walls<6)f.lines=f.lines.map(l=>l.startsWith(inner+"=")?l.replace(/\((#\d+),/,"("):l);
    f.shape([f.add(`BREP_WITH_VOIDS('',${outer},(${f.add(`ORIENTED_CLOSED_SHELL('',*,${inner},.${flag}.)`)}))`)]);
    const r=SI.tessellate(f.text());assert.equal(r.stats.faces,6+walls);if(walls===6)near(vol(r),26,1e-2,"a void");
    for(const {positions:Q,normals:N,indices:I} of r.parts)for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>Q.slice(3*I[i+k],3*I[i+k]+3)),u=b.map((v,k)=>v-a[k]),w=c.map((v,k)=>v-a[k]),n=N.slice(3*I[i],3*I[i]+3);
      assert.ok((u[1]*w[2]-u[2]*w[1])*n[0]+(u[2]*w[0]-u[0]*w[2])*n[1]+(u[0]*w[1]-u[1]*w[0])*n[2]>0,"normals and triangles agree");
      const mid=[0,1,2].map(k=>(a[k]+b[k]+c[k])/3-[-88.5,41.5,41.5][k]),out=mid.reduce((sum,v,k)=>sum+v*n[k],0);assert.ok(Math.max(...mid.map(Math.abs))>1?out>0:out<0,"a wall faces into the void, "+flag+walls);}
  }
  // A trimmed curve that runs against its basis, an unknown curve, and a shape joined by the plain kind of relationship.
  {
    const cap=curve=>{const f=new StepModel(),a=f.vertex([1,0,0]),b=f.vertex([0,1,0]),o=f.vertex([0,0,0]),z=f.axes([0,0,0],[0,0,-1]);
      f.shape([f.sheet([f.face(f.plane(),[f.loop([f.edge(a,b,curve(f,z)),f.edge(b,o,f.line([0,1,0],[0,0,0])),f.edge(o,a,f.line([0,0,0],[1,0,0]))])])])]);
      const r=SI.tessellate(f.text()),{positions:P,indices:I}=r.parts[0]||{positions:[],indices:[]};let s=0;for(let i=0;i<I.length;i+=3){const [a,b,c]=[0,1,2].map(k=>3*I[i+k]);s+=((P[b]-P[a])*(P[c+1]-P[a+1])-(P[b+1]-P[a+1])*(P[c]-P[a]))/2;}
      return {area:s,notes:r.notes.join(" ")};};
    // The circle runs clockwise; trimmed the other way round it is the quarter from (1,0) to (0,1).
    assert.ok(Math.abs(cap((f,z)=>f.add(`TRIMMED_CURVE('',${f.add(`CIRCLE('',${z},1.)`)},(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(1.)),.F.,.PARAMETER.)`)).area-Math.PI/4)<.03);
    assert.match(cap(f=>f.add(`BEZIER_CURVE('',2,(${[[1,0,0],[1,1,0],[0,1,0]].map(p=>f.point(p))}),.UNSPECIFIED.,.F.,.F.)`)).notes,/1 BEZIER_CURVE could not be read/);
    const f=new StepModel(),frame=f.shape([f.axes()],"SHAPE_REPRESENTATION");f.product(frame,"part");
    f.add(`REPRESENTATION_RELATIONSHIP('','',${f.shape([f.cube()])},${frame})`);
    assert.equal(SI.tessellate(f.text()).stats.solids,1);
  }
  // Text that Part 21 allows: a comment first, DATA; inside a header string, and data sections that name their schema.
  {
    const f=new StepModel();f.product(f.shape([f.cube()]),"part");
    const text=f.text(),split=text.indexOf("#2=("),S=WaffleSTEP;
    for(const [name,t] of Object.entries({comment:"\ufeff/* made; by 'hand */ "+text,string:text.replace("FILE_NAME(''","FILE_NAME('it''s; DATA; here'"),
      sections:(text.slice(0,split)+"ENDSEC;\nDATA('b',('AUTOMOTIVE_DESIGN'));\n"+text.slice(split)).replace("DATA;","DATA /* a */ ('a',('AUTOMOTIVE_DESIGN'));")})){
      assert.equal(SI.tessellate(t).stats.faces,6,name);assert.equal(S.readModel(t).tops.length,1,name);
    }
    // A slip in the header does not hide the data: an apostrophe that is not doubled, an ENDSEC without its semicolon.
    for(const [name,t] of Object.entries({apostrophe:text.replace("FILE_NAME(''","FILE_NAME('Bob's part.step'"),semicolon:text.replace("ENDSEC;\nDATA;","ENDSEC\nDATA;")})){
      assert.equal(SI.tessellate(t).stats.faces,6,name);assert.equal(S.readModel(t).tops.length,1,name);
    }
    assert.throws(()=>SI.tessellate("/* ISO-10303-21; */ DATA;"),/Not an ISO 10303-21/);
    assert.throws(()=>SI.tessellate("ISO-10303-21;HEADER;FILE_NAME('DATA;');ENDSEC;"),/no DATA section/);
    assert.throws(()=>S.readModel("solid x"),/not an ISO 10303-21 file/);
  }
  // Shapes in shapes in shapes, and styles that share styles: a few kB that stand for billions of steps.
  {
    const nest=new StepModel();let shape=nest.shape([nest.axes()]);
    for(let level=0;level<7;level++)shape=nest.shape(nest.mapped(shape,...Array.from({length:30},(_,i)=>[i,0,level])));
    assert.throws(()=>SI.tessellate(nest.text()),/repeats its parts too often/);
    const deep=new StepModel(),cube=deep.cube();deep.shape([cube]);let style=deep.add("CURVE_STYLE('',$,$,$)");
    for(let level=0;level<10;level++)style=deep.add(`PRESENTATION_STYLE_ASSIGNMENT((${Array(30).fill(style)}))`);
    deep.add(`STYLED_ITEM('',(${style}),${cube})`);
    assert.equal(SI.tessellate(deep.text()).stats.faces,6);
  }
  // ensure() never throws: errors come back as a result for the bounding-box fallback.
  assert.match(SI.ensure("not a step").error,/not an ISO 10303-21/i);
  // The export's own model reader is capped too.
  assert.throws(()=>S.readModel("garbage"),/not an ISO 10303-21/i);
}
// Duplicate STEP instance numbers must not change the source geometry.
{
  const data = "#10=CARTESIAN_POINT('',(0.,0.,0.));\n" +
    "#10=CARTESIAN_POINT('',(4.,0.,0.));\n" +
    "#11=CARTESIAN_POINT('',(0.,1.,0.));\n" +
    "#12=CARTESIAN_POINT('',(0.,0.,1.));\n" +
    "#20=POLY_LOOP('',(#10,#11,#12));\n" +
    "#21=FACE_OUTER_BOUND('',#20,.T.);\n" +
    "#22=FACE('',(#21));\n" +
    "#23=CLOSED_SHELL('',(#22));\n" +
    "#24=FACETED_BREP('triangle',#23);\n" +
    "#25=SHAPE_REPRESENTATION('',(#24),#2);\n" +
    "#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);";
  assert.throws(() => SI.tessellate(wrap(data)), /Duplicate STEP instance #10/);
}

// Representation items it does not draw (a curve set) and a placement it cannot apply (a Cartesian
// transformation operator, which may scale or mirror) are named in the notes, not dropped silently.
{
  const data="#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(1.,0.,0.));#12=CARTESIAN_POINT('',(0.,1.,0.));#20=POLY_LOOP('',(#10,#11,#12));"+
    "#21=FACE_OUTER_BOUND('',#20,.T.);#22=FACE('',(#21));#23=CLOSED_SHELL('',(#22));#24=FACETED_BREP('t',#23);#25=SHAPE_REPRESENTATION('',(#24),#2);#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);"+
    "#31=DIRECTION('',(0.,0.,1.));#32=DIRECTION('',(1.,0.,0.));#33=AXIS2_PLACEMENT_3D('',#10,#31,#32);#34=REPRESENTATION_MAP(#33,#25);"+
    "#35=CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',$,$,#10,2.,$);#36=MAPPED_ITEM('',#34,#35);#40=POLYLINE('',(#10,#11));#41=GEOMETRIC_CURVE_SET('',(#40));"+
    "#50=SHAPE_REPRESENTATION('',(#36,#41),#2);";
  const notes=SI.tessellate(wrap(data)).notes.join(" ");
  assert.match(notes,/1 GEOMETRIC_CURVE_SET representation item was not drawn/);
  assert.match(notes,/1 placement uses a transformation other than an axis placement/);
}
// A shape an assembly places with MAPPED_ITEM is drawn there only, whether or not it is also a product of its own.
for(const products of [true,false]){
  const f=new StepModel(),part=f.shape([f.cube()]),top=f.shape(f.mapped(part,[5,0,0],[8,0,0]));
  if(products){f.product(top,"assembly");f.product(part,"part");}
  const r=SI.tessellate(f.text());
  assert.equal(r.stats.solids,2);near(vol(r),2,1e-6,"two unit cubes");assert.deepEqual(r.bbox,[5,0,0,9,1,1]);
}
// The same when an assembly places the shape that maps the part: the part has no copy of its own at the origin.
{
  const f=new StepModel(),part=f.shape([f.cube()]);f.product(part,"part");
  const pair=f.shape(f.mapped(part,[0,0,0],[5,0,0])),inner=f.product(pair,"pair"),from=f.axes(),to=f.axes([100,0,0]),top=f.shape([to],"SHAPE_REPRESENTATION"),use=f.add(`NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',${f.product(top,"top")},${inner},$)`);
  const relation=f.add(`(REPRESENTATION_RELATIONSHIP('','',${pair},${top})REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(${f.add(`ITEM_DEFINED_TRANSFORMATION('','',${from},${to})`)})SHAPE_REPRESENTATION_RELATIONSHIP())`);
  f.add(`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${relation},${f.add(`PRODUCT_DEFINITION_SHAPE('','',${use})`)})`);
  const r=SI.tessellate(f.text());assert.equal(r.stats.solids,2);assert.deepEqual(r.bbox,[100,0,0,106,1,1]);
}
// The work on a surface counts against the budget once, however many faces share it: a net of 100 by 100 points under 200 faces.
{
  const f=new StepModel(),n=100,p=f.point([0,0,0]),row=`(${Array(n).fill(p)})`,ends=Array.from({length:n},(_,i)=>i&&i<n-1?1:2),at=ends.map((_,i)=>i+".");
  const face=f.face(f.add(`B_SPLINE_SURFACE_WITH_KNOTS('',1,1,(${Array(n).fill(row)}),.UNSPECIFIED.,.F.,.F.,.F.,(${ends}),(${ends}),(${at}),(${at}),.UNSPECIFIED.)`),[f.polygon([[0,0,0],[1,0,0],[0,1,0]])]);
  f.shape([f.sheet(Array(200).fill(face))]);
  const text=f.text(),read=visits=>SI.tessellate(text,{limits:{visits}});
  assert.equal(read(40000).stats.faces,200);assert.throws(()=>read(9000),/repeats its parts too often/);
}
// A point of a surface counts by its degree: the same boundary, off a surface of degree 3 and one of degree 25.
{
  const read=(d,visits)=>{
    const f=new StepModel(),net=Array.from({length:d+1},(_,i)=>`(${Array.from({length:d+1},(_,j)=>f.point([10*i/d,10*j/d,3*Math.sin(9*i/d)*Math.cos(7*j/d)]))})`),k=d+1;
    const s=f.add(`B_SPLINE_SURFACE_WITH_KNOTS('',${d},${d},(${net}),.UNSPECIFIED.,.F.,.F.,.F.,(${k},${k}),(${k},${k}),(0.,1.),(0.,1.),.UNSPECIFIED.)`);
    const eight=Array.from({length:300},(_,i)=>{const t=i/300*2*Math.PI;return [5+4*Math.sin(t),5+4*Math.sin(2*t),20+i%2];});
    f.shape([f.sheet([f.face(s,[f.add(`POLY_LOOP('',(${eight.map(p=>f.point(p))}))`)])])]);return SI.tessellate(f.text(),{limits:{visits}});
  };
  assert.equal(read(3,40000).stats.faces,1);assert.throws(()=>read(25,40000),/repeats its parts too often/);
}
// Holes that touch at their corners like a chequerboard, more than a thousand: the region between them is still found.
{
  const n=50,rings=[[-1,-1,n+1,-1,n+1,n+1,-1,n+1]];
  for(let i=0;i<n;i++)for(let j=i%2;j<n;j+=2)rings.push([i,j,i,j+1,i+1,j+1,i+1,j]);
  const Q=rings.flat(),T=SI.core().triangulate(rings);let area=0;
  for(let i=0;i<T.length;i+=3){const [a,b,c]=[0,1,2].map(k=>2*T[i+k]);area+=((Q[b]-Q[a])*(Q[c+1]-Q[a+1])-(Q[b+1]-Q[a+1])*(Q[c]-Q[a]))/2;}
  near(area,(n+2)**2-n*n/2,1e-3,"chequerboard");
}
// A model of several products (a body and its marking, no assembly over them) keeps all of them on its component.
{
  const f=new StepModel();f.product(f.shape([f.cube(.5)]),"mark");f.product(f.shape([f.cube(2)]),"body");
  const {project,doc}=placed(f.text(),{x:50,y:0});
  const text=S.export(project,doc,{}),E=S.parse(text).entities,r=SI.tessellate(text);
  const used=new Set([...E.values()].filter(e=>e.type==="NEXT_ASSEMBLY_USAGE_OCCURRENCE").map(e=>e.args[4].ref));
  assert.equal([...E].filter(([id,e])=>e.type==="PRODUCT_DEFINITION"&&!used.has(id)).length,1,"only the board is a top product");
  assert.deepEqual(r.bbox.map(v=>+v.toFixed(3)),[45,-5,0,55,5,3.51],"nothing lies at the file's origin");
  near(vol(r),100*1.51+.125+8,1e-3,"board, body and marking");
}
// A whole sphere (a solder ball): no bound, a vertex loop, or its seam run both ways.
for(const bound of ["none","vertex","seam"]){
  const f=new StepModel(),ball=f.add(`SPHERICAL_SURFACE('',${f.axes([1,2,.25])},0.25)`),[south,north]=[[1,2,0],[1,2,.5]].map(p=>f.vertex(p));
  const seam=f.edge(south,north,f.circle(.25,[1,2,.25],[0,-1,0]));
  f.shape([f.solid([f.face(ball,bound==="none"?[]:[bound==="vertex"?f.add(`VERTEX_LOOP('',${north})`):f.loop([seam,"-"+seam])])])]);
  const r=SI.tessellate(f.text(),{tolerance:.001});
  assert.equal(r.stats.spherical,1,bound);assert.equal(r.stats.skipped,0,bound);near(vol(r),4/3*Math.PI*.25**3,1e-3,bound);
  assert.deepEqual([r.bbox[2],r.bbox[5]].map(v=>+v.toFixed(3)),[0,.5],bound);
}
// Surfaces a curve makes when it moves along a vector or turns about an axis, and hyperbola and parabola edges.
{
  const P=Math.PI,solid=(f,faces)=>{f.shape([f.solid(faces)]);return SI.tessellate(f.text(),{tolerance:.002});},whole=(r,want,name)=>{near(vol(r),want,want*.004,name);assert.equal(r.stats.skipped+r.stats.flat+r.stats.chords,0,name);};
  const vector=(f,d)=>f.add(`VECTOR('',${f.dir(d)},2.)`),moved=(f,c)=>f.add(`SURFACE_OF_LINEAR_EXTRUSION('',${c},${vector(f,[0,0,1])})`);
  const turned=(f,c)=>f.add(`SURFACE_OF_REVOLUTION('',${c},${f.add(`AXIS1_PLACEMENT('',${f.point([0,0,0])},${f.dir([0,0,1])})`)})`);
  const ring=(f,v,r,z)=>f.edge(v,v,f.circle(r,[0,0,z])),down=(f,z)=>f.plane([0,0,z],[0,0,-1]);
  // A wall between two equal closed curves, from z 0 to 5.
  const tube=(curve,from,surface)=>{
    const f=new StepModel(),a=[...from,0],b=[...from,5],v=f.vertex(a),w=f.vertex(b),c=curve(f,0),low=f.edge(v,v,c),high=f.edge(w,w,curve(f,5)),seam=f.edge(v,w,f.line(a,b));
    return solid(f,[f.face(surface(f,c),[f.loop([low,seam,"-"+high,"-"+seam])]),f.face(down(f,0),[f.loop(["-"+low])]),f.face(f.plane([0,0,5]),[f.loop([high])])]);
  };
  const circle=(f,z)=>f.circle(6,[0,0,z]);
  whole(tube((f,z)=>f.add(`ELLIPSE('',${f.axes([0,0,z])},10.,4.)`),[10,0],moved),P*40*5,"a moved ellipse");
  whole(tube(circle,[6,0],moved),P*36*5,"a moved circle");
  whole(tube(circle,[6,0],f=>turned(f,f.line([6,0,0],[6,0,5]))),P*36*5,"a turned line");
  // A surface that is not read is drawn flat or left out, and the result says so.
  const offset=tube(circle,[6,0],f=>f.add(`OFFSET_SURFACE('',${f.add(`CYLINDRICAL_SURFACE('',${f.axes()},5.)`)},1.,.F.)`));
  assert.equal(offset.stats.flat+offset.stats.skipped,1);
  {
    const f=new StepModel(),c=f.add(`OFFSET_SURFACE('',${f.plane()},1.,.F.)`);f.shape([f.sheet([f.face(c,[f.polygon([[0,0,0],[1,0,0],[1,1,0]])])])]);const r=SI.tessellate(f.text());
    assert.equal(r.stats.flat,1);assert.match(r.notes.join(),/1 OFFSET_SURFACE could not be followed; the faces on them are drawn flat/);
  }
  // Half an ellipsoid: the curve crosses the axis, and the seam tells which of its halves is meant.
  for(const side of [1,-1]){
    const f=new StepModel(),v=f.vertex([6*side,0,0]),top=f.vertex([0,0,3]),base=f.edge(v,v,f.circle(6,[0,0,0],[0,0,1],[side,0,0])),c=f.add(`ELLIPSE('',${f.axes([0,0,0],[0,-side,0],[side,0,0])},6.,3.)`),seam=f.edge(v,top,c);
    whole(solid(f,[f.face(turned(f,c),[f.loop([base,seam,"-"+seam])]),f.face(down(f,0),[f.loop(["-"+base])])]),2/3*P*36*3,"half an ellipsoid");
  }
  // Tori whose tube just reaches the axis, and goes past it.
  {
    const f=new StepModel(),v=f.vertex([4,0,0]),w=f.vertex([2,0,2]),big=ring(f,v,4,0),small=ring(f,w,2,2),seam=f.edge(v,w,f.circle(2,[2,0,0],[0,-1,0]));
    whole(solid(f,[f.face(f.add(`TOROIDAL_SURFACE('',${f.axes()},2.,2.)`),[f.loop([big,seam,"-"+small,"-"+seam])]),f.face(down(f,0),[f.loop(["-"+big])]),f.face(f.plane([0,0,2]),[f.loop([small])])]),P*(8+16/3+2*P*2),"a horn torus");
    const g=new StepModel(),z=Math.sqrt(21),[low,high]=[-z,z].map(z=>g.vertex([0,0,z])),out=g.edge(low,high,g.circle(5,[2,0,0],[0,-1,0]));
    // By Pappus, half of the tube's section on either side of its widest circle, less what lies past the axis.
    let want=0;for(let i=0,n=20000;i<n;i++){const h=5*(i+.5)/n,q=Math.sqrt(25-h*h);want+=2*P*((2+q)**2-(h>z?(2-q)**2:0))*5/n;}
    whole(solid(g,[g.face(g.add(`DEGENERATE_TOROIDAL_SURFACE('',${g.axes()},2.,5.,.T.)`),[g.loop([out,"-"+out])])]),want,"a spindle torus");
  }
  // A bead round a rod, its rims splines of 16 arcs as many tools write a circle: as many triangles as its shape needs.
  {
    const f=new StepModel(),n=16,k=4/3*Math.tan(P/n/2),at=(r,z,i,t=0)=>{const a=2*P*i/n;return [r*(Math.cos(a)-t*Math.sin(a)),r*(Math.sin(a)+t*Math.cos(a)),z];};
    const rim=(r,z)=>f.add(`B_SPLINE_CURVE_WITH_KNOTS('',3,(${[at(r,z,0),...Array.from({length:n},(_,i)=>[at(r,z,i,k),at(r,z,i+1,-k),at(r,z,i+1)]).flat()].map(p=>f.point(p))}),.UNSPECIFIED.,.T.,.F.,(${Array.from({length:n+1},(_,i)=>i%n?3:4)}),(${Array.from({length:n+1},(_,i)=>i+".")}),.UNSPECIFIED.)`);
    const [v,w]=[-.4,.4].map(z=>f.vertex([3.3,0,z])),low=f.edge(v,v,rim(3.3,-.4)),high=f.edge(w,w,rim(3.3,.4)),c=f.circle(.5,[3,0,0],[0,-1,0]),seam=f.edge(v,w,c);
    f.shape([f.solid([f.face(turned(f,c),[f.loop([low,seam,"-"+high,"-"+seam])]),f.face(down(f,-.4),[f.loop(["-"+low])]),f.face(f.plane([0,0,.4]),[f.loop([high])])])]);
    let want=0;for(let i=0;i<2000;i++)want+=P*(3+Math.sqrt(.25-(-.4+.8*(i+.5)/2000)**2))**2*.8/2000;
    const r=SI.tessellate(f.text());near(vol(r),want,want*.01,"a bead");assert.equal(r.stats.skipped,0);assert.ok(r.stats.triangles<600,"a bead takes "+r.stats.triangles+" triangles");
  }
  // A cone cut by a plane beside its axis, and a wall bent like a parabola, whichever way the edge says it runs.
  {
    const f=new StepModel(),x=Math.sqrt(32),a=f.vertex([x,2,0]),b=f.vertex([-x,2,0]),arc=f.edge(a,b,f.circle(6)),cut=f.edge(a,b,f.add(`HYPERBOLA('',${f.axes([0,2,8],[0,1,0],[0,0,-1])},${8/3},2.)`)),base=f.edge(b,a,f.line([-x,2,0],[x,2,0]));
    whole(solid(f,[f.face(f.add(`CONICAL_SURFACE('',${f.axes([0,0,0],[0,0,-1])},6.,${Math.atan(.75)})`),[f.loop([arc,"-"+cut])]),f.face(down(f,0),[f.loop(["-"+arc,"-"+base])]),f.face(f.plane([0,2,0],[0,-1,0]),[f.loop([base,cut])])]),64.0999,"a cone cut by a plane");
    const g=new StepModel(),at=[[6,0,0],[-6,0,0],[6,0,5],[-6,0,5]],v=at.map(p=>g.vertex(p)),bow=z=>g.add(`PARABOLA('',${g.axes([0,9,z],[0,0,-1],[0,-1,0])},1.)`);
    const p=[g.edge(v[0],v[1],bow(0)),g.edge(v[2],v[3],bow(5))],l=[[1,0],[3,2],[0,2],[1,3]].map(([i,j])=>g.edge(v[i],v[j],g.line(at[i],at[j])));
    whole(solid(g,[g.face(moved(g,bow(0)),[g.loop([p[0],l[3],"-"+p[1],"-"+l[2]])]),g.face(g.plane([0,0,0],[0,-1,0]),[g.loop([l[0],l[2],"-"+l[1],"-"+l[3]])]),g.face(down(g,0),[g.loop(["-"+p[0],"-"+l[0]])]),g.face(g.plane([0,0,5]),[g.loop([p[1],l[1]])])]),360,"a parabolic wall");
  }
}
// Damaged records: a coordinate past single precision costs its faces, a list that is none costs its items.
{
  const f=new StepModel();f.shape([f.solid([f.face(f.plane(),[f.polygon([[0,0,0],[1,0,0],[1,1,0]])]),f.face(f.plane(),[f.polygon([[0,0,0],[1e300,0,0],[1,1,0]])])])]);const r=SI.tessellate(f.text());
  assert.equal(r.stats.skipped,1);assert.deepEqual(r.bbox,[0,0,0,1,1,0]);assert.match(r.notes.join(),/1 face could not be read/);
  const g=new StepModel(),shell=/(#\d+)=CLOSED/.exec((g.solid([g.face(g.plane(),[g.polygon([[0,0,0],[1,0,0],[1,1,0]])])]),g.lines.join("\n")))[1];
  const top=g.shape([g.add(`SHELL_BASED_SURFACE_MODEL('',${shell})`),g.add(`BREP_WITH_VOIDS('',${shell},${shell})`),...g.mapped(g.add(`SHAPE_REPRESENTATION('',${shell},#2)`),[0,0,0])]);g.product(top,"part");
  assert.equal(SI.tessellate(g.text()).stats.faces,1);
}
// The byte cap bounds a real file, not the entity cap: a 23.6 MB board model holds 430,000 entities (55 bytes each).
assert.ok(SI.LIMITS.entities>=SI.LIMITS.bytes/40,"a file under the byte cap is not refused for its entity count");
// Every model of a board is read once, however many it has: a check over 100 models finds them all read by the one before.
{
  const texts=Array.from({length:100},(_,i)=>{const f=new StepModel();f.shape([f.cube(1+i/100)]);return f.text();});
  const first=texts.map(t=>SI.ensure(t));
  assert.ok(first.every(r=>r.parts.length));
  assert.ok(texts.every((t,i)=>SI.cached(t)===first[i]&&SI.ensure(t)===first[i]),"no result was dropped for another");
  // Large files are evicted by LRU once past 128 MB total (even with fewer than 64 entries), keeping recently accessed models warm.
  const large=Array.from({length:70},(_,i)=>("unread"+(i+10)+";").repeat(2.4e5));
  for(let i=0;i<large.length;i++){
    SI.ensure(large[i]);
    if(i===60)assert.ok(SI.cached(large[10]),"large[10] still warm before promotion");
  }
  assert.ok(texts.every(t=>!SI.cached(t)),"oldest entries evicted past 128 MB");
  assert.ok(!SI.cached(large[0]),"untouched oldest large entry evicted past 128 MB");
  assert.ok(SI.cached(large[10]),"recently accessed large[10] retained by LRU");
  assert.ok(large.slice(-40).every(t=>SI.cached(t)),"most recent entries stay cached within 128 MB");
  // Fewer than 64 very large entries (> 128 MB total) still enforce the 128 MB byte cap.
  const huge=Array.from({length:12},(_,i)=>("huge"+(i+10)+";").repeat(2.2e6));
  for(const t of huge)SI.ensure(t);
  assert.ok(!SI.cached(huge[0]),"128 MB cap enforced even below 64 entries");
  assert.ok(SI.cached(huge.at(-1)),"newest huge entry stays cached");
}
// 6. Speed: a 400-hole plate.
{
  const doc=A.sheet("pcb","Big");doc.outline=[[0,0],[200,0],[200,200],[0,200]];
  for(let i=0;i<20;i++)for(let j=0;j<20;j++)doc.items.push({id:"h"+i+"-"+j,kind:"via",x:5+i*10,y:5+j*10,diameter:1,drill:.5});
  const text=S.export({name:"Big",documents:[doc],library:[]},doc,{deterministic:true}),t0=Date.now(),r=SI.tessellate(text);
  log("400 holes:",(text.length/1024).toFixed(0)+" KB",Date.now()-t0+" ms",SI.summary(r));
  assert.ok(Date.now()-t0<3000);
}
