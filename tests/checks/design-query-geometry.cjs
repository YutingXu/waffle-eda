"use strict";
const assert = require("node:assert/strict");
for (const name of ["model", "parts", "spatial", "board-shape", "stackup", "viastack", "rules", "dfa", "undo-store", "panel", "design-query-geometry"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

const A = Waffle, G = WaffleDesignQueryGeometry, U = WaffleUndoStore, J = WaffleJournal, B = WaffleBoardShape;
const K = WaffleRules.kit;
const almost = (a, b) => assert.ok(Math.abs(a-b) < 1e-12, `${a} differs from ${b}`);
const at = (id, kind, x, y, extra = {}) => ({id, kind, x, y, ...extra});
const pad = (id,x,y,w=.4,h=w,extra={}) => at(id,"pad",x,y,{w,h,shape:"rect",layer:"Top",...extra});
const via = (id,x,y,diameter=.4) => at(id,"via",x,y,{diameter,drill:.15,layer:"Multi"});
const basePad = {number:"1", x:0, y:0, w:.4, h:.4, shape:"rect", layer:"Top"};
const part = (id,ref,def,x,y,extra={}) => at(id,"part",x,y,{ref,def,angle:0,layer:"Top",...extra});
const loop = (l,b,r,t) => [[l,b],[r,b],[r,t],[l,t]];

{
  const def = {id:"offset", footprint:{pads:[basePad], courtyard:[2,-1,4,1]}};
  const mirrored = part("bottom","U4",def.id,10,20,{angle:90,mirror:true,layer:"Bottom"});
  const doc = {id:"board",kind:"pcb",items:[part("anchor","U3",def.id,10,20,{angle:90}),mirrored,
    {id:"track",kind:"track",layer:"Top",width:1,points:[[9.5,25],[10.5,25]]},
    pad("pad",12,23,1,1,{shape:"round"}), via("mirror-adjacent",10,15.5,1), via("origin-adjacent",10,20.75,1)]};
  const defs = new Map([[def.id,def]]), g = G.create({doc,defs});
  const anchor = g.resolveRef({family:"anchor",name:"U3"}).target;
  assert.equal(anchor.id,"anchor");
  const near = g.prepareNear({anchor,mode:"body",radius:.5});
  assert.equal(near.basis,"courtyard");
  const clearance = WaffleRules.kit.extract(doc,defs,{physical:true});
  const feature = clearance.copper.find(f => f.id === "track");
  const court = WaffleDFA.record(doc.items[0],defs,{measure:"courtyard"});
  almost(g.distanceMm(feature,anchor), K.pieceGap(feature,K.feature({},court.poly,0),Infinity).d);
  almost(g.distanceMm({id:"track"},anchor), .5);
  assert.equal(near.matches(feature),true,"exact compound boundary is included");
  assert.equal(near.matches({id:"pad"}),true,"the copper edge reaches the radius while its centre does not");
  assert.equal(g.prepareNear({anchor,mode:"body",radius:.4999999}).matches(feature),false);
  assert.equal(g.prepareNear({anchor,mode:"origin",radius:.5}).matches(feature),false);
  assert.equal(g.prepareNear({anchor,mode:"origin",radius:.25}).matches({id:"origin-adjacent"}),true);
  assert.equal(g.prepareNear({anchor:{id:"bottom"},radius:0}).matches({id:"mirror-adjacent"}),true);
  assert.deepEqual(g.spatial(near.bounds).sort(),["anchor","pad","track"],"physical courtyard belongs to the broad phase");
  assert.equal(near.matches({...feature,docId:"different"}),null);

  // A rule already holds both the feature and the anchor from indexes. Measuring
  // the pair must never enumerate the board's owners or create a second index.
  const items = doc.items;
  const isolated = G.create({doc,defs,lookup:id => id === "anchor" ? items[0] : null});
  doc.items = new Proxy(items,{get(a,key) {
    if (key === "length") return a.length;
    throw Error("A direct clearance subject read unrelated owners");
  }});
  try { assert.equal(isolated.prepareNear({anchor,radius:.5}).matches(feature),true); }
  finally { doc.items = items; }
}

{
  const def = {id:"multiland", footprint:{pads:[basePad,{...basePad,id:"2a",number:"2",x:8,angle:90,w:1.2,h:.2},
    {...basePad,id:"2b",number:"2",x:-8}],
    shapes:[{layer:"Mechanical 13",points:loop(-1,-2,1,2)}]}};
  const missing = {id:"missing", footprint:{}};
  const doc = {id:"board",kind:"pcb",items:[part("a","U3",def.id,0,0),part("b","U5",missing.id,8,0),
    pad("stack",3,0,.2,.2,{layer:"Multi",drill:.12,stackMode:"tmb",padStack:{Top:{w:.2,h:.2},Bottom:{w:1,h:1},Mid:{w:.5,h:.5}}}),
    pad("slot",10,0,2.2,1,{layer:"Multi",drill:.4,slotLength:2}),
    pad("custom",10,2,2,2,{angle:90,shape:"custom",poly:[[-1,-1],[1,-1],[1,-.5],[0,-.5],[0,1],[-1,1]]}),
    via("by-cut",3.5,4.5,.4)]};
  B.apply(doc,{...B.rect({x:-4,y:6,width:20,height:12}),cutouts:[B.rect({x:4,y:5,width:2,height:2}).contour]});
  const g = G.create({doc,defs:new Map([[def.id,def],[missing.id,missing]])});
  const body = {id:"a"}, origin = {id:"b"};
  assert.equal(g.resolveRef({family:"anchor",name:"a"}).target.id,"a");
  assert.equal(g.prepareNear({anchor:body,radius:1}).basis,"body");
  assert.equal(g.prepareNear({anchor:origin,radius:1}).ok,false,"missing geometry cannot use DFA's generic placeholder");
  almost(g.distanceMm({id:"stack",kind:"pad",layer:"Top"},body),1.9);
  almost(g.distanceMm({id:"stack",kind:"pad",layer:"Bottom"},body),1.5);
  almost(g.distanceMm({id:"a",kind:"pad",pin:"2"},origin,"origin"),0);
  assert.ok(g.distanceMm({id:"a/2b",ownerId:"a",kind:"pad",pin:"2",item:{id:"2b"}},origin,"origin") > 15);
  // The older Filter projection identifies the row by an owner-qualified UI
  // ID. Its underlying authored pad and position in the footprint identify the land.
  const projected = (layer, padIndex, padId) => ({kind:"pad",sub:true,part:doc.items[0],
    item:{id:"a/2",sub:true,pin:"2",layer,padIndex,padId}});
  almost(g.distanceMm(projected("Top",1,"2a"),origin,"origin"),0);
  assert.ok(g.distanceMm(projected("Top",2),origin,"origin") > 15);
  assert.equal(g.distanceMm(projected("Bottom",1,"2a"),origin,"origin"),null);
  assert.ok(g.distanceMm({id:"a",kind:"pad",pin:"1"},origin,"origin") > 7);
  almost(g.distanceMm({id:"slot",kind:"hole"},origin,"origin"),1);
  almost(g.distanceMm({id:"by-cut"},{id:doc.id,kind:"cutout"}),.3);
  almost(g.distanceMm({id:"by-cut"},{id:doc.id,kind:"board-edge"}),.3);
  const custom = g.distanceMm({id:"custom"},origin,"origin");
  assert.ok(Number.isFinite(custom) && custom > 0);
  const cps = K.extract(doc,new Map(),{physical:true,items:[doc.items[4]]}).pads[0];
  almost(custom,K.pieceGap(cps,K.feature({},[[8,0]],0),Infinity).d);
}

{
  const def = {id:"def",footprint:{pads:[basePad],courtyard:[4,-.5,6,.5]}};
  const anchor = part("anchor","U3",def.id,0,0), other = part("other","U4",def.id,0,0);
  const doc = {id:"board",kind:"pcb",items:[anchor,other,pad("old",5,0),pad("new",15,0)]};
  const defs = new Map([[def.id,def]]), project = {id:"project",documents:[doc],library:[def]}, history = [], future = [];
  U.reset(); U.mark(project);
  const g = G.create({doc,defs,journal:J,projectId:project.id,occurrence:"panel/B",allows:r=>r.id !== "other"});
  const bound = {id:anchor.id,docId:doc.id};
  const read = id => ({id,docId:doc.id,occurrenceId:"panel/B"});
  const inspect = () => g.prepareNear({anchor:bound,radius:.02});
  const first = inspect(), indexed = () => g.spatial(inspect().bounds).filter(id => id !== anchor.id);
  assert.deepEqual(indexed(),["old"]);
  assert.equal(first.matches(read("old")),true);
  J.duringEdit(() => assert.equal(first.matches(read("old")),null,"an unsettled edit cannot issue a match"));
  assert.equal(first.matches({...read("old"),occurrenceId:"panel/A"}),null);
  assert.equal(g.resolveRef({family:"anchor",name:"U4"}).diagnostic.code,"broken-reference");
  assert.equal(g.prepareNear({anchor:{id:"other"},radius:1}).ok,false);

  const before = U.mark(project);
  anchor.x += 10; anchor.ref = "U8";
  U.checkpoint(history,future,before,"Move and rename"); J.record(project,{doc,items:[anchor]});
  assert.deepEqual([first.matches(read("old")),first.matches(read("new"))],[false,true],"a plan from another revision measures its anchor again");
  assert.deepEqual(indexed(),["new"]);
  assert.equal(inspect().matches(read("new")),true);
  assert.equal(g.resolveRef({family:"anchor",name:"U3"}).diagnostic.code,"broken-reference");
  assert.equal(g.resolveRef({family:"anchor",name:"U3",binding:{target:{...bound,itemId:anchor.id}}}).target.name,"U8");
  assert.ok(U.jump(history,future,U.mark(project),-1));
  assert.deepEqual(indexed(),["old"]);
  assert.equal(g.resolveRef({family:"anchor",name:"U3"}).target.id,anchor.id);
  assert.ok(U.jump(history,future,U.mark(project),1));
  assert.deepEqual(indexed(),["new"]);

  // An in-place definition replacement invalidates the old retained footprint.
  def.footprint.courtyard = [-1,-1,1,1];
  J.record(project,{library:true});
  assert.equal(inspect().matches(read("new")),false);
  U.reset();
}

{
  const definition = {id:"definition",footprint:{pads:[basePad]}};
  const defs = new Map([[definition.id,definition]]), anchor = part("anchor","U3",definition.id,0,0);
  const stack = via("via",1,0,.2);
  stack.stackMode = "tmb"; stack.padStack = {Mid:{diameter:2.2}};
  const doc = {id:"stack-board",kind:"pcb",items:[anchor,stack],pcbDrawing:{pours:[]}};
  let pours = 0;
  const journal = {documentVersions:() => ({seq:0,floor:0,outer:0,library:0,pours})};
  const g = G.create({doc,defs,journal});
  const near = () => g.prepareNear({anchor,mode:"origin",radius:0});
  const old = near(), subject = {id:"via"};
  assert.equal(old.matches(subject),false);
  doc.pcbDrawing.pours.push({layer:"Inner 1"}); pours++;
  assert.equal(old.matches(subject),true,"a scope held past it measures again");
  assert.equal(near().matches(subject),true,"derived copper layer changes refresh cached via lands");
}

{
  const definition = {id:"definition",footprint:{pads:[basePad],courtyard:[1,-.5,2,.5]}};
  const item = part("u","U3",definition.id,0,0), initial = pad("p",1.5,0), replacement = pad("q",6.5,0);
  const doc = {id:"native-board",kind:"pcb",items:[item,initial,replacement]};
  const project = {id:"native-project",documents:[doc],library:[definition]};
  U.reset(project); U.reconcile(project,() => {},{doc});
  try {
    assert.equal(J.root(),project);
    assert.equal(J.unrecorded(),false);
    assert.equal(J.documentVersions(doc,project,true),null);
    assert.equal(U.stats().shadow,0);
    const withoutRevision = G.context(project,doc);
    assert.equal(withoutRevision.prepareNear({anchor:item,radius:0}).ok,false);
    const g = G.context(project,doc,{revision:1});
    const old = g.prepareNear({anchor:item,radius:0});
    assert.equal(old.matches(initial),true);
    assert.equal(U.stats().shadow,0,"opening a query must not build an Undo baseline");
    J.duringEdit(() => assert.equal(old.matches(initial),null,"a transient edit cannot borrow a cold receipt"));

    U.reconcile(project,() => {
      item.x += 5;
      assert.equal(old.matches(initial),null,"the new disk view must finish adoption first");
    },{doc});
    assert.equal(old.matches(initial),false,"then the anchor is measured where it is");
    const current = g.prepareNear({anchor:item,radius:0});
    assert.equal(current.matches(replacement),true);
    assert.equal(J.documentVersions(doc,project,true),null);
    assert.equal(U.stats().shadow,0);
    U.mark(project);
    assert.ok(J.documentVersions(doc,project,true));
    assert.equal(current.matches(replacement),true);
    assert.equal(g.prepareNear({anchor:item,radius:0}).matches(replacement),true);
  } finally { U.reset(); }
}

{
  const definition = {id:"part",footprint:{pads:[basePad],courtyard:[0,-1,2,1]}};
  const doc = {id:"pcb",kind:"pcb",name:"Panel board",outline:loop(0,0,10,10),items:[
    part("u","U3",definition.id,3,5),pad("pad",5.8,5)]};
  const project = {id:"project",documents:[doc],library:[definition]}, defs = new Map([[definition.id,definition]]);
  const panel = WafflePanel.create(project,{board:doc.id,rows:1,cols:2,cells:{"0,1":{rotation:90}}});
  const {doc:flat} = WafflePanel.flatten(project,panel,defs);
  const g = G.create({doc:flat,defs,revision:1});
  const left = {id:"P1:u"}, right = {id:"P2:u"};
  almost(g.distanceMm({id:"P1:pad"},left),.6);
  almost(g.distanceMm({id:"P2:pad"},right),.6);
  assert.ok(g.distanceMm({id:"P2:pad"},left)>5);
  assert.equal(g.resolveRef({family:"anchor",name:"U3"}).diagnostic.code,"ambiguous-reference");
  assert.equal(g.resolveRef({family:"anchor",name:"U3",binding:{target:{itemId:right.id,docId:flat.id}}}).target.id,right.id);
}

{
  // Without a journal the revision, the list, its length and the library say whether the board is still the one read.
  const body = (reach,id = "body") => ({id,footprint:{pads:[basePad],courtyard:[-reach,-1,reach,1]}});
  const doc = {id:"loose",kind:"pcb",items:[part("u","U3","body",0,0),pad("a",5.5,0)]};
  const project = {id:"loose-project",documents:[doc],library:[body(1)]}, store = {};
  const g = G.context(project,doc,{store,revision:1}), near = () => g.prepareNear({anchor:{id:"u"},radius:1});
  const found = () => g.spatial(near().bounds).filter(id => near().matches({id})).sort();
  assert.deepEqual(found(),["u"]);
  doc.items.push(pad("b",1.5,0));
  assert.deepEqual(found(),["b","u"],"an object more");
  doc.items = [...doc.items.slice(0,2),pad("c",1.5,0)];
  assert.deepEqual(found(),["c","u"],"another list of the same length");
  project.library = [body(5)];
  assert.deepEqual(found(),["a","c","u"],"another library");
  assert.notEqual(G.context(project,doc,{store:{},revision:1}),g,"another journal reads the board for itself");
  assert.notEqual(G.context(project,doc,{store,revision:1,defs:new Map()}),G.context(project,doc,{store,revision:1,defs:new Map()}),
    "as does a reader with a map of definitions of its own");
}

{
  // What brings a copper layer changes the lands of the stacked vias on it, though they are not edited.
  const inner = {id:"inner",footprint:{pads:[{...basePad,layer:"Inner 3"}]}}, outer = {id:"outer",footprint:{pads:[basePad]}};
  const stack = {...via("stack",0,0,.2),stackMode:"full",padStack:{Top:{diameter:.2},"Inner 1":{diameter:2},"Inner 2":{diameter:4},"Inner 3":{diameter:6},Bottom:{diameter:.2}}};
  const other = part("other","U5",outer.id,50,0), blind = {...via("blind",60,0),fromLayer:"Top",toLayer:"Bottom"};
  const doc = {id:"layers",kind:"pcb",items:[part("u","U3",outer.id,8,0),stack,other,blind,
    {id:"wire",kind:"track",layer:"Top",width:.2,points:[[65,0],[66,0]]},{id:"flat",kind:"polygon",layer:"Top",points:[[70,0],[71,0]]}]};
  const project = {id:"layers-project",documents:[doc],library:[inner,outer]}, stackup = WaffleStackup.build(["Signal","Signal","Signal","Signal"]);
  U.reset(project); U.mark(project);
  try {
    const g = G.context(project,doc,{store:J}), reach = () => 8-g.distanceMm({id:"stack"},{id:"u"},"origin");
    const edit = (items,fn,fields) => { U.mark(project); fn(); J.record(project,[{doc,items},...(fields ? [{doc,fields}] : [])]); };
    const box = [45,-5,75,5], spatial = () => g.spatial(box).sort();
    almost(reach(),.1);
    assert.deepEqual(spatial(),["blind","flat","other","wire"]);
    const wire = doc.items.at(-2);
    for (const [item,key] of [[blind,"toLayer"],[blind,"fromLayer"],[wire,"layer"]]) {
      const was = item[key];
      edit([item],() => { item[key] = "Inner 1"; });
      almost(reach(),1);
      edit([item],() => { item[key] = was; });
      almost(reach(),.1);
    }
    edit([other],() => { other.def = inner.id; });
    almost(reach(),3);
    edit([other],() => { other.def = outer.id; });
    almost(reach(),.1);
    edit([],() => { doc.stackup = JSON.parse(JSON.stringify(stackup)); },["stackup"]);
    almost(reach(),2);
    edit([blind],() => { delete doc.stackup; blind.x++; },["stackup"]);
    almost(reach(),.1);

    // An object that leaves an area, or the board, is no candidate there any more, measured before or not.
    edit([other],() => { other.x = 20; });
    assert.deepEqual(spatial(),["blind","flat","wire"]);
    const flat = doc.items.at(-1);
    edit([flat],() => { flat.points = [[30,0],[31,0],[31,1]]; });
    assert.deepEqual(spatial(),["blind","wire"]);
    edit([wire],() => { doc.items.splice(doc.items.indexOf(wire),1); });
    assert.deepEqual(spatial(),["blind"]);
  } finally { U.reset(); }
}

require("../support/async-suite.cjs")(async () => {
  const definition = {id:"part", footprint:{pads:[basePad], courtyard:[1,-.5,2,.5]}};
  const anchor = part("anchor","U3",definition.id,0,0), firstPad = pad("first",1.5,0);
  const items = [anchor,firstPad,...Array.from({length:256},(_,i)=>pad("p"+i,i+10,0))];
  const doc = {id:"board",kind:"pcb",items}, project = {id:"p",documents:[doc],library:[definition]};
  const options = {documentId:doc.id,revision:1};
  const g = G.context(project,doc,options), bound = g.resolveRef({family:"anchor",name:"U3"}).target;
  const first = g.prepareNear({anchor:bound,radius:0});
  assert.equal(g,G.context(project,doc,{...options}));
  assert.equal(first.matches({id:firstPad.id}),true);
  firstPad.x = 3;
  assert.equal(G.context(project,doc,{...options,revision:2}),g);
  assert.equal(first.matches({id:firstPad.id}),false,"an old numeric revision is measured again after a headless edit");
  assert.equal(g.prepareNear({anchor:bound,radius:0}).matches({id:firstPad.id}),false);

  const allowed = {documentIds:new Set([doc.id])};
  const scoped = G.context(project,doc,{...options,authority:allowed,instanceId:"panel/A"});
  assert.notEqual(scoped,g);
  assert.notEqual(G.context(project,doc,{...options,authority:allowed}),g);
  assert.notEqual(scoped,G.context(project,doc,{...options,authority:allowed,instanceId:"panel/B"}));
  const scopedPlan = scoped.prepareNear({anchor:bound,radius:2});
  allowed.revoked = true;
  Object.defineProperty(doc,"items",{configurable:true,get() { throw Error("Denied geometry examined the board"); }});
  try {
    const denied = G.context(project,doc,{...options,authority:{documentIds:new Set()}});
    assert.equal(denied.resolveRef({family:"anchor",name:"U3"}).diagnostic.code,"broken-reference");
    assert.equal(await denied.prepareSpatial(),false);
    assert.equal(scopedPlan.matches({id:firstPad.id}),null);
    const already = new AbortController(); already.abort();
    assert.equal(await g.prepareSpatial({signal:already.signal}),false);
  } finally { Object.defineProperty(doc,"items",{value:items,configurable:true,writable:true}); }

  let borrowedReads = 0;
  const borrowed = G.context(project,doc,{...options,lookup:id => id === anchor.id ? anchor : null,
    searchOwners() { borrowedReads++; return borrowedReads === 1 ? [firstPad.id] : undefined; }});
  assert.equal(await borrowed.prepareSpatial(),true);
  assert.equal(borrowedReads,0);
  assert.deepEqual(borrowed.spatial(first.bounds),[firstPad.id]);
  assert.equal(borrowed.spatial(first.bounds),undefined);

  // The macOS jsc helper's timers fire only after its script returns, so a build pauses through the caller's function.
  const controller = new AbortController(), performance = Object.getOwnPropertyDescriptor(globalThis,"performance");
  const timer = globalThis.setTimeout;
  let ticks = 0, pauses = 0;
  const yieldTask = () => { pauses++; return Promise.resolve(); };
  Object.defineProperty(globalThis,"performance",{configurable:true,value:{now:() => (ticks += 5)}});
  globalThis.setTimeout = () => 0;
  try {
    const preparing = g.prepareSpatial({signal:controller.signal,yieldTask});
    controller.abort();
    assert.equal(await preparing,false,"interrupted work cannot accept a partial spatial projection");
    assert.equal(await g.prepareSpatial({yieldTask}),true);
    assert.ok(pauses > 1,"the build paused through the injected function");
  } finally {
    globalThis.setTimeout = timer;
    if (performance) Object.defineProperty(globalThis,"performance",performance);
    else delete globalThis.performance;
  }
  assert.deepEqual(g.spatial(first.bounds),[anchor.id]);

  // Another reader brings the geometry up to date while a build is paused: the build is not kept, for it read the
  // objects as they were before.
  {
    const late = {id:"late",kind:"pcb",items:[anchor,...items.slice(1).map(item => ({...item}))]}, owner = {id:"late-project",documents:[late],library:[definition]};
    U.reset(owner); U.mark(owner);
    const read = G.context(owner,late,{store:J}), moved = late.items[1], performance = Object.getOwnPropertyDescriptor(globalThis,"performance");
    let clock = 0, turns = 0;
    Object.defineProperty(globalThis,"performance",{configurable:true,value:{now:() => (clock += 5)}});
    try {
      assert.equal(await read.prepareSpatial({yieldTask() {
        if (++turns > 1) return;
        U.mark(owner); moved.x = 1.5; J.record(owner,{doc:late,items:[moved]});
        read.prepareNear({anchor:{id:anchor.id},radius:0});
      }}),false);
    } finally {
      if (performance) Object.defineProperty(globalThis,"performance",performance);
      else delete globalThis.performance;
    }
    assert.deepEqual(read.spatial([1,-.5,2,.5]).sort(),[anchor.id,moved.id].sort());
    U.reset();
  }

  // P0-5 & P1-4: padStack extremes fallback, arc/fill/region/polygon/keepout physical geometry, non-Map geoCache.
  const stackDef = {id:"stack-only", footprint:{pads:[{number:"1", x:0, y:0, w:.4, h:.4, shape:"rect", layer:"Multi",
    stackMode:"tmb", padStack:{Top:{w:.4, h:.4}, Bottom:{w:4, h:2}}}]}};
  assert.ok(WaffleDFA.outlineEvidence(stackDef, {}).boxes.body);
  assert.ok(WaffleDFA.outlines(stackDef, {}).courtyard);
  const shapesDoc = {id:"shapes", kind:"pcb", items:[
    part("su","U10",stackDef.id,0,0),
    pad("probe-stack",2.5,0,.4,.4),
    {id:"g-arc", kind:"graphic", layer:"Top", width:.2, arc:{kind:"arc", c:[10,0], r:2, start:0, end:90, ccw:true}},
    {id:"g-fill", kind:"graphic", layer:"Top", points:loop(20,-1,22,1), fill:true, closed:true, fillRect:true, width:0},
    {id:"g-region", kind:"region", layer:"Bottom", points:loop(30,-1,32,1), fill:true},
    {id:"g-poly", kind:"polygon", layer:"Top", name:"GND", points:loop(40,-2,44,2)},
    {id:"g-keepout", kind:"graphic", layer:"Keepout", keepout:true, points:loop(50,-1,52,1), fill:true}
  ]};
  const sg = G.create({doc:shapesDoc, defs:new Map([[stackDef.id, stackDef]]), revision:1});
  const stackNear = sg.prepareNear({anchor:{id:"su"}, mode:"body", radius:.3});
  assert.equal(stackNear.basis,"pad-bounds");
  assert.equal(stackNear.matches({id:"probe-stack"}),true,"padStack Bottom extreme [-2,-1,2,1] is 0.3 mm from probe at 2.5");
  almost(sg.distanceMm({id:"probe-stack"}, {id:"su"}), .3);
  almost(sg.distanceMm({id:"g-arc"}, {id:"su"}), Math.hypot(8, 1) - .1);
  almost(sg.distanceMm({id:"g-fill"}, {id:"su"}), 18);
  almost(sg.distanceMm({id:"g-region"}, {id:"su"}), 28);
  almost(sg.distanceMm({id:"g-poly"}, {id:"su"}), 38);
  almost(sg.distanceMm({id:"g-keepout"}, {id:"su"}), 48);
  assert.equal(sg.prepareNear({anchor:{id:"g-poly"}, mode:"body", radius:0}).matches({id:"g-poly"}), true);
  assert.equal(sg.prepareNear({anchor:{id:"g-keepout"}, mode:"body", radius:0}).matches({id:"g-keepout"}), true);
  assert.equal(sg.prepareNear({anchor:{id:"g-arc"}, mode:"body", radius:0}).matches({id:"g-arc"}), true);
  assert.ok(sg.spatial([19,-2,23,2]).includes("g-fill"));
  assert.ok(sg.spatial([39,-3,45,3]).includes("g-poly"));
  assert.ok(sg.spatial([49,-2,53,2]).includes("g-keepout"));

  // A filled keepout with a cutout measures 0 inside its material and the gap to the hole edge inside the cutout.
  const cutOuter = loop(60,-5,70,5), cutHole = loop(64,-1,66,1);
  const cutDoc = {id:"cut", kind:"pcb", items:[
    {id:"g-cut", kind:"graphic", layer:"Keepout", keepout:true, fill:true, points:cutOuter,
      regionShape:{version:1, contour:B.fromPolygon(cutOuter).contour, cutouts:[B.fromPolygon(cutHole).contour], sig:B.signature(cutOuter)}},
    pad("probe-in",62,0,.2,.2), pad("probe-hole",65,0,.2,.2), pad("probe-out",72,0,.2,.2)
  ]};
  const cg = G.create({doc:cutDoc, defs:new Map(), revision:1});
  assert.ok(B.regionOf(cutDoc.items[0])?.cutouts?.length, "fixture region keeps its cutout");
  almost(cg.distanceMm({id:"probe-in"}, {id:"g-cut"}), 0);
  almost(cg.distanceMm({id:"probe-hole"}, {id:"g-cut"}), .9);
  almost(cg.distanceMm({id:"probe-out"}, {id:"g-cut"}), 1.9);
  assert.equal(cg.prepareNear({anchor:{id:"g-cut"}, mode:"body", radius:0}).matches({id:"probe-in"}), true);
  assert.equal(cg.prepareNear({anchor:{id:"g-cut"}, mode:"body", radius:.5}).matches({id:"probe-hole"}), false);
  assert.ok(cg.spatial([59,-6,71,6]).includes("g-cut"));
  {
    const cutouts = [cutHole, loop(64.5,-.5,65.5,.5), loop(58,2,62,4)].map(p => B.fromPolygon(p).contour);
    const items = [{...cutDoc.items[0], regionShape:{...cutDoc.items[0].regionShape, cutouts}}, pad("nested",65,0,.2,.2), pad("beside",59,3,.2,.2)];
    const g = G.create({doc:{...cutDoc, items}, defs:new Map(), revision:1});
    almost(g.distanceMm({id:"nested"}, {id:"g-cut"}), .9);
    almost(g.distanceMm({id:"beside"}, {id:"g-cut"}), Math.hypot(.9,.9));
    // Implicitly filled region items (polygon/keepout/region) without fill: true still honor regionShape cutouts.
    const {fill: _omit, ...noFill} = items[0];
    for (const [id, extra] of [["poly-ko", {kind:"polygon", layer:"Keepout", keepout:true}], ["ko-no-fill", {kind:"graphic", layer:"Keepout", keepout:true}], ["reg-no-fill", {kind:"region", layer:"Top"}]]) {
      const gg = G.create({doc:{...cutDoc, items:[{...noFill, id, ...extra}, pad("nested",65,0,.2,.2)]}, defs:new Map(), revision:1});
      almost(gg.distanceMm({id:"nested"}, {id}), .9);
    }
  }

  // Without dfa.js the extent of an anchor cannot be worked out, and the answer is kept: a quiet null dropped the
  // near rule until the next edit (#776). It throws, keeps nothing, and answers once the module is there.
  {
    const def = {id:"late", footprint:{pads:[basePad], courtyard:[-1,-1,1,1]}}, D = globalThis.WaffleDFA;
    const g = G.create({doc:{id:"late-board", kind:"pcb", items:[part("u","U1",def.id,0,0), pad("p",1.5,0)]}, defs:new Map([[def.id,def]]), revision:1});
    const near = () => g.prepareNear({anchor:{id:"u"}, mode:"body", radius:.5});
    delete globalThis.WaffleDFA;
    try { assert.throws(near, TypeError); } finally { globalThis.WaffleDFA = D; }
    assert.equal(near().matches({id:"p"}), true);
  }
  // So every list that runs the geometry runs dfa.js first: the page's, the workers' and the headless table's.
  {
    const read = name => require("node:fs").readFileSync(require("node:path").join(__dirname, "../../app", name), "utf8");
    const lists = new Function("globalThis", "importScripts", read("packages/query/design-query-worker-modules.js") + "\nreturn globalThis;");
    const base = {}; lists(base, () => {});
    require("../../app/lazy.js");
    const all = {page:WaffleLazy.files(["WaffleDesignQuery"]), "query workers":base.WaffleDesignQueryWorkerModules.map(m => m[1])};
    const table = read("translator-worker-modules.js");
    for (const [name, files] of Object.entries(JSON.parse(table.slice(table.indexOf("{"), table.lastIndexOf("}") + 1)))) all["translator " + name] = files;
    let checked = 0;
    for (const [name, files] of Object.entries(all)) {
      const at = file => files.findIndex(f => String(f).endsWith(file)), geometry = at("query/design-query-geometry.js");
      if (geometry < 0) continue;
      checked++;
      assert.ok(at("dfm-dfa/dfa.js") >= 0 && at("dfm-dfa/dfa.js") < geometry, name + ": dfa.js runs before design-query-geometry.js");
    }
    assert.ok(checked > 10, "the lists were read: " + checked);
  }

  // Live drag and unrecorded edits must never read from or write into a cross-edit retained context (#779).
  {
    const def = {id:"drag-def", footprint:{pads:[basePad], courtyard:[-1,-1,1,1]}};
    const anchor = part("u","U1",def.id,0,0), probe = pad("p",10,0,.4,.4), other = pad("o",30,0,.4,.4);
    const ddoc = {id:"drag-board", kind:"pcb", items:[anchor, probe, other]};
    const dproj = {id:"drag-proj", documents:[ddoc], library:[def]}, ddefs = new Map([[def.id, def]]);
    const savedHost = globalThis.WaffleNavHost;
    let drag = null;
    U.reset(dproj); U.mark(dproj);
    globalThis.WaffleNavHost = {doc: () => ddoc, project: () => dproj, drag: () => drag};
    const savedEditorSlot = globalThis.WaffleKernelHost.provide("editor", globalThis.WaffleNavHost);
    try {
      const retained = G.context(dproj, ddoc, {defs:ddefs, store:J});
      const plan = retained.prepareNear({anchor:{id:"u"}, mode:"body", radius:1});
      assert.equal(plan.matches({id:"p"}), false);

      // Drag moves probe close to anchor: context() returns a fresh uncached geometry that sees the drag,
      // while the retained geometry returns unknown (null) and is not poisoned across Escape + later edit.
      const before = U.mark(dproj);
      drag = {kind:"move", before};
      probe.x = 1.5;
      const live = G.context(dproj, ddoc, {defs:ddefs, store:J});
      assert.notEqual(live, retained, "dragging context must not reuse retained geometry");
      assert.equal(live.prepareNear({anchor:{id:"u"}, mode:"body", radius:1}).matches({id:"p"}), true);
      assert.equal(plan.matches({id:"p"}), null, "retained geometry refuses to read/write while dragging");
      probe.x = 10; drag = null;
      U.rollback(before, {doc:ddoc, items:[probe]});
      other.x = 31; J.record(dproj, {doc:ddoc, items:[other]});
      assert.equal(G.context(dproj, ddoc, {defs:ddefs, store:J}), retained);
      assert.equal(plan.matches({id:"p"}), false, "retained geometry stays unpoisoned after drag cancel");

      // Unrecorded edit: context() also bypasses the retained cache without poisoning it.
      probe.x = 1.5; J.touch(dproj);
      const transient = G.context(dproj, ddoc, {defs:ddefs, store:J});
      assert.notEqual(transient, retained, "unrecorded context must not reuse retained geometry");
      assert.equal(transient.distanceMm({id:"p"}, {id:"u"}), null);
      probe.x = 10; J.record(dproj);
      assert.equal(G.context(dproj, ddoc, {defs:ddefs, store:J}), retained);
      assert.equal(plan.matches({id:"p"}), false, "retained geometry stays unpoisoned after unrecorded edit");
    } finally {
      globalThis.WaffleKernelHost.provide("editor", savedEditorSlot);
      if (savedHost === undefined) delete globalThis.WaffleNavHost;
      else globalThis.WaffleNavHost = savedHost;
      U.reset();
    }
  }

  console.log("PASS design-query clearance, transformed courtyards and panel copies, copper lands and cuts, authority, cancellation and indexed Undo");
});
