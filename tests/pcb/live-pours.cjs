"use strict";
// Live pours: incremental repour after edits, one undo step per edit (copper
// is derived data), redo kept, manual mode, pour-on-commit, affected() and
// stateOf() and the main-thread budget.
const {assert, withOwnTime, withGlobals} = require("../support/kernel-test.cjs");
const {appFile} = require("../support/app-source-paths.cjs");

function load(names) {
  for (const name of names) require(appFile(name + ".js"));
}

load(["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "polygon-pour", "polygon-pour-ui", "job-host"]);
// The jobs handed to the status bar, the last one first.
const shownJobs = [];
globalThis.WaffleUIKit = {statusJob(job, words) { shownJobs.unshift({job, words}); }};
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {page: drive, listeners} = require("../support/follow.cjs"), page = drive({runs: true});
const PP = WafflePolygonPour, A = Waffle;
const rect = (x0, y0, x1, y1) => [[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
const rules = {format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.2,trackWidth:.15,viaDrill:.3},nets:{}};
const catalogue = new Map(WaffleParts.catalogue.map(p => [p.id,p]));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const regionsOf = (doc, id) => (doc.pcbDrawing?.pours || []).filter(region => region.polygon === id);

function itemIds(prefix) {
  let next = 0;
  return () => prefix + (++next);
}

function via(id, x, y, net, diameter = .6) {
  return {id, kind:"via", x, y, net, diameter, drill:.3, layer:"Multi"};
}

// The host keeps user history separate from derived copper and can hold a drag.
function editor(project, definitions = catalogue, {emitChanges = true} = {}) {
  let revision = 0, dirty = false, redraws = 0, drag = null, selection = [];
  const history = [], future = [], infos = [], listeners = new Map();
  const snapshot = () => JSON.stringify(project);
  const changed = () => {
    revision++;
    dirty = true;
    if (emitChanges) for (const listener of listeners.get("change") || []) listener();
  };
  return {
    project: () => project, doc: () => project.documents.find(d => d.kind === "pcb"), defs: () => definitions,
    revision: () => revision, isDirty: () => dirty, info: message => infos.push(message), infos,
    registerAction() {}, invalidate() {}, redraw() { redraws++; },
    get redraws() { return redraws; }, get history() { return history.length; }, get future() { return future.length; },
    on(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      return () => listeners.get(type).delete(listener);
    },
    onEdit(f, o) { return this.on("change", detail => { if (!detail?.shown) f(detail); }, o); },
    emit(type, detail) { for (const listener of listeners.get(type) || []) listener(detail); },
    selection: () => selection, drag: () => drag,
    setDrag(value, ids = []) { drag = value; selection = ids; },
    edit(fn) { const before = snapshot(); fn(); history.push(before); future.length = 0; changed(); },
    undo() { if (history.length) { future.push(snapshot()); project = JSON.parse(history.pop()); changed(); } },
    redo() { if (future.length) { history.push(snapshot()); project = JSON.parse(future.pop()); changed(); } },
    derive(fn) { const wasDirty = dirty; fn(); changed(); dirty = wasDirty; }
  };
}

async function until(check, description, {poll = 2, attempts = 4000, advance} = {}) {
  for (let k = 0; k < attempts && !check(); k++) {
    advance?.();
    await wait(poll);
  }
  assert.ok(check(), description);
}

const settled = () => !PP.live.busy && !PP.tiles.busy;
const settle = advance => until(settled, "live repour settles", {advance});

const TILE_FIXTURES = {
  hold: {title:"Fade hold", count:12, xStep:2.6, y:8, yStep:.5, pours:[["GND","Top",1,39]]},
  exact: {title:"Tiles live", count:16, xStep:2.2, y:6, yStep:.45, pours:[["GND","Top",1,25],["SIG","Top",15,39],["GND","Bottom",1,39]]}
};

async function tileEditor(name, id, {addItems, settleTiles = settle} = {}) {
  const {title, count, xStep, y, yStep, pours} = TILE_FIXTURES[name];
  const project = A.project(title, WaffleParts.catalogue), pcb = project.documents.find(d => d.kind === "pcb");
  pcb.outline = rect(0,0,40,25);
  pcb.rules = rules;
  pcb.items = Array.from({length:count}, (_, k) => via(id(), 3+k*xStep, y+(k%3)*yStep, k%2?"SIG":"GND"));
  addItems?.(pcb.items);
  pours.forEach(([net, layer, start, end], pourIndex) => pcb.items.push(PP.make(rect(start,1,end,24), {net,layer,pourIndex})));
  const defs = new Map(project.library.map(def => [def.id, def]));
  PP.apply(pcb, defs, {});
  const H = editor(project, defs);
  PP.tiles.enable(true);
  PP.live.setMode("live");
  WaffleFollowHost.attach(H); PP.live.attach(H);
  PP.tiles.schedule();
  await settleTiles();
  await until(() => PP.tiles.state, "tile sessions built");
  return {H, defs};
}

async function incremental() {
  const defs = catalogue, id = itemIds("o");
  const makeVia = (x,y,net) => via(id(), x,y,net);
  const track = (points,net,layer="Top") => ({id:id(),kind:"track",points,width:.25,layer,net});
  function covered(doc,pid,x,y){
    const pip=(r,x,y)=>{let ins=false;const n=r.length>>1;for(let i=0,j=n-1;i<n;j=i++){const x1=r[2*j],y1=r[2*j+1],x2=r[2*i],y2=r[2*i+1];if((y1>y)!==(y2>y)&&x<x1+(y-y1)*(x2-x1)/(y2-y1))ins=!ins;}return ins;};
    return regionsOf(doc,pid).some(g=>{const rs=PP.rings(g);return pip(rs[0],x,y)&&!rs.slice(1).some(h=>pip(h,x,y));});
  }
  function board(){
    const d=A.sheet("pcb","Live");d.outline=rect(0,0,40,30);d.rules=rules;
    d.items.push(makeVia(5,5,"GND"),makeVia(30,20,"VCC"),track([[2,15],[12,15]],"SIG"));
    const a=PP.make(rect(1,1,20,29),{net:"GND",layer:"Top",pourIndex:0}),b=PP.make(rect(18,1,39,29),{net:"VCC",layer:"Top",pourIndex:1}),c=PP.make(rect(1,1,39,29),{net:"GND",layer:"Bottom",pourIndex:2});
    d.items.push(a,b,c);
    PP.apply(d,defs,{});
    return {project:{name:"Live",documents:[d]},a:a.id,b:b.id,c:c.id};
  }

  // 1. An edit repours only the affected pours, after the edit, in one undo step.
  {
    const {project,a,b,c}=board(),H=editor(project);PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    const before=JSON.stringify(H.doc().pcbDrawing.pours.filter(r=>r.polygon===c));
    assert.ok(covered(H.doc(),a,10,10),"GND pours under the new via position at first");
    H.edit(()=>{H.doc().items.push(makeVia(10,10,"SIG"));});
    assert.deepEqual(PP.stale(H.doc(),defs).sort(),[a,c].sort(),"the via touches the Top GND pour and the Bottom pour");
    assert.equal(PP.displayState(H.doc(),defs),"source","live mode keeps the last copper visible until the repour lands");
    assert.equal(PP.stateOf(H.doc(),defs).polygons[b],"poured");
    await settle();
    assert.deepEqual(PP.stale(H.doc(),defs),[],"nothing stale after the live repour");
    assert.ok(!covered(H.doc(),a,10,10),"the new via is cleared in the GND pour");
    assert.notEqual(JSON.stringify(H.doc().pcbDrawing.pours.filter(r=>r.polygon===c)),before,"the Bottom pour was repoured (multilayer via)");
    assert.deepEqual(PP.live.last.ids.sort(),[a,c].sort(),"only the affected pours were repoured");
    assert.equal(H.history,1,"the repour adds no undo step");
    // Undo restores the geometry and its matching copper together; redo too.
    H.undo();assert.deepEqual(PP.stale(H.doc(),defs),[],"undo: copper matches the restored board");
    assert.ok(covered(H.doc(),a,10,10),"undo brings the old copper back");
    await settle();assert.equal(H.future,1,"redo survives the live engine");
    H.redo();assert.deepEqual(PP.stale(H.doc(),defs),[]);assert.ok(!covered(H.doc(),a,10,10),"redo brings the repoured copper back");
    await settle();assert.equal(H.history,1);
  }
  // 2. Undo before the repour finished: the job is discarded, redo is kept,
  // and redoing the not-yet-repoured state repours it again.
  {
    const {project,a}=board(),H=editor(project);PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    H.edit(()=>{H.doc().items.find(i=>i.kind==="track").points=[[2,12],[16,12]];});
    H.undo();
    await settle();
    assert.equal(H.future,1,"redo kept");
    assert.deepEqual(PP.stale(H.doc(),defs),[]);
    H.redo();
    assert.ok(PP.stale(H.doc(),defs).includes(a),"the redone state was saved before its repour");
    await settle();
    assert.deepEqual(PP.stale(H.doc(),defs),[],"and is repoured now");
    assert.equal(H.history,1);assert.equal(H.future,0);
    H.undo();assert.equal(H.future,1);await settle();assert.equal(H.future,1,"still redoable");
  }
  // A refill with stale pours loads the engine (WaffleLazy.engine) and pours the board as it is then; one with none does not.
  {
    const {project}=board(),H=editor(project),lazy=globalThis.WaffleLazy;PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    let ready=null,asked=0;await settle();
    const loading=new Promise(done=>{ready=done;});
    globalThis.WaffleLazy={engine:()=>()=>{asked++;return loading;}};
    try{
      H.edit(()=>{H.doc().title="Current copper";});await settle();
      assert.deepEqual([asked,PP.stale(H.doc(),defs)],[0,[]],"current copper needs no engine");
      const move=y=>H.edit(()=>{H.doc().items.find(i=>i.kind==="track").points=[[2,y],[16,y]];});
      PP.tiles.enable(false);
      move(12);
      await until(()=>asked,"the refill loads the engine");
      await wait(20);
      assert.ok(PP.stale(H.doc(),defs).length,"nothing is poured before it has loaded");
      move(11);ready();
      await settle();
      assert.deepEqual(PP.stale(H.doc(),defs),[]);
    }finally{PP.tiles.enable(true);if(lazy)globalThis.WaffleLazy=lazy;else delete globalThis.WaffleLazy;}
  }
  // 3. Several quick edits coalesce; the latest state is poured.
  {
    const {project,a}=board(),H=editor(project);PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    for(let k=0;k<4;k++)H.edit(()=>{H.doc().items.find(i=>i.kind==="via"&&i.net==="GND").x=5+k;});
    await settle();
    assert.deepEqual(PP.stale(H.doc(),defs),[]);assert.equal(H.history,4);
  }
  // 4. Manual mode leaves pours stale and the canvas says so.
  {
    const {project,a}=board(),H=editor(project);PP.live.reset();PP.live.setMode("manual");WaffleFollowHost.attach(H); PP.live.attach(H);
    H.edit(()=>{H.doc().items.push(makeVia(10,10,"SIG"));});
    await wait(20);await settle();
    assert.ok(PP.stale(H.doc(),defs).includes(a),"manual: still stale");
    assert.equal(PP.displayState(H.doc(),defs),"partial");
    assert.ok(!PP.displayPours(H.doc(),defs).some(r=>r.polygon===a)&&PP.displayPours(H.doc(),defs).length>0,"manual: hides only the stale pour");
    assert.equal(PP.stateOf(H.doc(),defs).mode,"manual");
    PP.live.setMode("live");await wait(5);await settle();
    assert.deepEqual(PP.stale(H.doc(),defs),[],"switching to live repours what is stale");
    PP.live.reset();
  }
  // 5. A drawn pour fills when its outline is committed, in the same undo step.
  {
    const {project}=board(),H=editor(project);PP.live.reset();PP.live.setMode("manual");
    let placed;
    H.edit(()=>{placed=PP.place(H.doc(),defs,rect(2,2,15,10),{layer:"Inner 1",net:"GND"});});
    assert.ok(placed.regions.length>0,"the new pour has copper at once");
    assert.equal(PP.stateOf(H.doc(),defs).polygons[placed.item.id],"poured");
    assert.deepEqual(PP.stale(H.doc(),defs),[]);
    H.undo();assert.ok(!H.doc().items.some(i=>i.id===placed.item.id),"undo removes the pour");assert.equal(regionsOf(H.doc(),placed.item.id).length,0,"and its copper");
    H.redo();assert.ok(regionsOf(H.doc(),placed.item.id).length>0,"redo restores both");
    assert.throws(()=>PP.place(H.doc(),defs,[[0,0],[1,1]],{}),/outline/);
  }
  // 6. affected(): objects bring the pours their area reaches and later ones on that layer.
  {
    const {project,a,b,c}=board(),d=project.documents[0];
    const v=d.items.find(i=>i.kind==="via"&&i.net==="GND");
    assert.deepEqual(PP.affected(d,[v.id],defs),[a,b,c],"a via near A on every layer: A, B after it on Top, and C");
    const t=d.items.find(i=>i.kind==="track");
    assert.deepEqual(PP.affected(d,[t.id],defs),[a,b],"a Top track: Top pours only");
    assert.deepEqual(PP.affected(d,[b],defs),[b],"a polygon: itself and later pours on its layer");
    assert.deepEqual(PP.affected(d,[a],defs),[a,b]);
    const s=PP.stateOf(d,defs);
    assert.deepEqual(Object.keys(s.polygons).sort(),[a,b,c].sort());
    assert.ok(["live","manual"].includes(s.mode)&&Array.isArray(s.pending)&&Array.isArray(s.stale));
  }
  // 7. A pour added after the board was first seen (a paste, a script) is poured at once, in
  // the same undo step; a polygon the board already had unpoured (an imported zone) is left alone.
  {
    const {project,c}=board(),d0=project.documents[0],zone=PP.make(rect(2,2,8,8),{net:"GND",layer:"Bottom",pourIndex:3});
    d0.items=d0.items.filter(i=>i.id!==c).concat(zone);d0.pcbDrawing.pours=d0.pcbDrawing.pours.filter(r=>r.polygon!==c);
    const H=editor(project);PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    const pasted=PP.make(rect(22,12,38,28),{net:"VCC",layer:"Bottom",pourIndex:4});
    H.edit(()=>{H.doc().items.push(pasted);});
    await settle();
    assert.ok(regionsOf(H.doc(),pasted.id).length,"the new pour filled without Repour All");
    assert.equal(regionsOf(H.doc(),zone.id).length,0,"the zone the board was opened with stays unpoured");
    assert.equal(H.history,1,"pouring the new pour adds no undo step");
    PP.live.reset();
  }
  // 8. current(): Repour All would change nothing (the editor then adds no undo step).
  {
    const {project}=board(),d=project.documents[0];
    assert.equal(PP.current(d,defs),true,"freshly poured copper is current");
    const before=JSON.stringify(d.pcbDrawing);PP.apply(d,defs,{});assert.equal(JSON.stringify(d.pcbDrawing),before,"a repour of current copper is byte-identical");
    d.items.push(makeVia(10,10,"SIG"));assert.equal(PP.current(d,defs),false,"an edit under a pour makes it stale");
    PP.apply(d,defs,{});d.items.push(PP.make(rect(2,2,6,6),{net:"GND",layer:"Bottom",pourIndex:5}));assert.equal(PP.current(d,defs),false,"a pour never poured");
    PP.apply(d,defs,{});const cu=d.pcbDrawing.pours.find(r=>r.net==="GND"),[x,y]=cu.bounds;d.pcbDrawing.pours.push(WafflePCBPours.region([rect(x+1,y+1,x+2,y+2)],cu.layer,"GND"));assert.equal(PP.current(d,defs),false,"imported copper is replaced by Repour All");
  }
  // Pours that change each other's islands without end (polygon-boolean-actions.cjs 9j): the refill in the page ends too.
  {
    const d=A.sheet("pcb","Endless");d.outline=rect(-20,-20,60,60);
    const pour=(name,net,pourIndex,points)=>PP.make(points,{id:name,net,layer:"Top",pourIndex});
    d.items.push(via("w",25,27,"W",.8),via("g",35,5,"G",.8),pour("held","G",0,rect(10,0,20,10)),pour("v_","V",1,[[13,-8],[17,-8],[17,12],[30,12],[30,16],[13,16]]),
      pour("w_","W",2,rect(24,-5,26,30)),pour("holds","G",3,rect(19.9,0,40,10)));
    PP.apply(d,defs,{});
    const H=editor({name:"Endless",documents:[d]});PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    const before=JSON.stringify(H.doc().pcbDrawing.pours),revision=H.revision();
    H.edit(()=>{H.doc().items.push(via("v",15,-6,"V",.8));});
    await until(settled,"the refill of pours that never agree ends",{attempts:500});
    assert.deepEqual([H.revision()-revision,JSON.stringify(H.doc().pcbDrawing.pours)],[2,before],"one edit, one refill, the copper there was");
    assert.deepEqual(Object.keys(PP.failures(H.doc())).sort(),["held","holds","v_","w_"]);
    PP.live.reset();
  }
  // 9. Main-thread budget on a 4-layer board with 10 pours: one track move.
  {
    const d=A.sheet("pcb","Budget");d.outline=rect(0,0,100,80);d.rules=rules;
    let seed=7;const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
    const nets=["GND","VCC","N1","N2","N3","N4"],L=["Top","Inner 1","Inner 2","Bottom"];
    for(let k=0;k<300;k++)d.items.push({id:id(),kind:"part",def:"std-r",x:5+rnd()*90,y:5+rnd()*70,angle:0,ref:"R"+k,pinNets:{"1":nets[k%6],"2":nets[(k+3)%6]}});
    for(let k=0;k<400;k++)d.items.push(makeVia(5+rnd()*90,5+rnd()*70,nets[k%6]));
    for(let k=0;k<1200;k++){const x=5+rnd()*85,y=5+rnd()*70;d.items.push(track([[x,y],[x+2,y+2],[x+6,y+2]],nets[k%6],L[k%4]));}
    [["Top","GND",rect(1,1,50,79)],["Top","VCC",rect(50,1,99,40)],["Top","N1",rect(50,40,99,79)],["Inner 1","GND",rect(-1,-1,101,81)],["Inner 2","VCC",rect(1,1,60,79)],
     ["Inner 2","N2",rect(60,1,99,79)],["Bottom","GND",rect(1,1,99,50)],["Bottom","N3",rect(1,50,40,79)],["Bottom","N4",rect(40,50,70,79)],["Bottom","N5",rect(70,50,99,79)]]
      .forEach(([layer,net,o],k)=>d.items.push(PP.make(o,{layer,net,pourIndex:k})));
    PP.apply(d,defs,{});
    const H=editor({name:"Budget",documents:[d]});PP.live.reset();PP.live.setMode("live");WaffleFollowHost.attach(H); PP.live.attach(H);
    const t=H.doc().items.find(i=>i.kind==="track"&&i.layer==="Top"&&i.points[0][0]<45);
    H.edit(()=>{t.points=t.points.map(p=>[p[0]+.7,p[1]+.4]);});
    await settle();
    assert.deepEqual(PP.stale(H.doc(),defs),[]);
    const last=PP.live.last;
    console.log("live repour of "+last.ids.length+" pour(s): main thread "+last.main.toFixed(1)+" ms (longest slice "+last.longest.toFixed(1)+" ms), wall "+last.ms.toFixed(0)+" ms");
    assert.ok(last.ids.length<10,"not every pour was repoured");
    assert.ok(last.longest<60,"no main-thread slice above 60 ms (budget 30 ms; slack for slow CI)");
  }
}

async function speculate() {
  const defs = catalogue, S = PP.speculation, id = itemIds("s");
  function board(){
    const d=A.sheet("pcb","Spec");d.outline=rect(0,0,40,30);
    d.rules=rules;
    for(let k=0;k<30;k++)d.items.push(via(id(),2+(k*7)%36,2+(k*5)%26,["GND","VCC","S"][k%3]));
    d.items.push(PP.make(rect(1,1,20,29),{net:"GND",layer:"Top",pourIndex:0}),PP.make(rect(18,1,39,29),{net:"VCC",layer:"Top",pourIndex:1}),
      PP.make(rect(1,1,39,29),{net:"GND",layer:"Bottom",pourIndex:2}),PP.make(rect(30,20,38,28),{net:"S",layer:"Bottom",pourIndex:3}));
    return d;
  }
  // A journal like the undo store's.
  const log=[];
  PP.reuse.journal({changed(doc,since){const seq=log.length;if(since==null)return {seq,ids:null,items:null};const ids=new Set(),items=new Map();for(let k=since;k<seq;k++)ids.add(log[k].id);for(const i of doc.items)if(ids.has(i.id))items.set(i.id,i);return {seq,ids,items};},outer:()=>0});
  const idle = () => until(() => !S.running, "speculation settles", {poll:1, attempts:3000});
  const full = d => JSON.stringify(PP.repourAll(d,defs,{reuse:false}).regions);
  const stored = d => JSON.stringify((d.pcbDrawing?.pours||[]).filter(r=>r.polygon!=null));

  const d=board(),project={format:"atrium",name:"P",library:[],documents:[d]},H=editor(project);
  PP.live.reset();PP.reuse.clear();S.reset();
  PP.live.setMode("manual");
  WaffleFollowHost.attach(H); PP.live.attach(H);
  H.edit(()=>PP.apply(d,defs,{}));
  // An edit leaves pours stale; the Polygon Pours submenu opens: the stale pours are solved ahead.
  const v=d.items.find(i=>i.kind==="via"&&i.x<15);
  H.edit(()=>{v.x+=.7;log.push(v);});
  const before=stored(d),rev=H.revision();
  S.intent("submenu",true);await idle();
  let s=S.stats;
  assert.equal(s.started,1,"started: "+JSON.stringify(s));assert.equal(s.completed,1);assert.ok(s.poursSolved>=1,"solved ahead: "+JSON.stringify(s));
  assert.equal(stored(d),before,"speculation does not touch the document");assert.equal(H.revision(),rev,"no edit, no undo step");
  // Repour All uses it: copper equals a full repour, nothing solved again.
  const solvedBefore=PP.reuse.stats.solved;
  PP.repour(d,defs,{project},fn=>H.edit(fn),m=>H.infos.push(m));
  for(let k=0;k<200&&H.infos.at(-1)!=="Polygon pours repoured";k++)await wait(2);
  assert.equal(stored(d),full(d),"Repour All after speculation equals a full repour");
  assert.equal(PP.reuse.stats.solved,solvedBefore,"Repour All solved nothing again: "+JSON.stringify(PP.reuse.stats));
  s=S.stats;assert.equal(s.used,s.poursSolved,"every speculative pour used: "+JSON.stringify(s));assert.equal(s.wasted,0);

  // An edit after speculation, near a pour: that pour's speculative copper is wasted, the others used.
  const w=d.items.find(i=>i.kind==="via"&&i.x>25);
  H.edit(()=>{w.y+=.6;log.push(w);});
  S.intent("palette",true);await idle();
  const solvedSpec=S.stats.poursSolved;
  const w2=d.items.find(i=>i.kind==="via"&&i.x>25&&i!==w)||w;
  H.edit(()=>{w2.x+=1.1;log.push(w2);});
  PP.repour(d,defs,{project},fn=>H.edit(fn),m=>H.infos.push(m));
  for(let k=0;k<400&&PP.state(d,defs)==="stale";k++)await wait(2);
  assert.equal(stored(d),full(d),"Repour All after a later edit equals a full repour");
  s=S.stats;assert.ok(s.poursSolved>solvedSpec-1&&s.used+s.wasted+s.pending>=s.poursSolved-0,"accounting: "+JSON.stringify(s));

  // An edit stops a run.
  H.edit(()=>{v.x-=.7;log.push(v);});
  S.intent("chord-tg",true);
  H.edit(()=>{v.y+=.2;log.push(v);});
  await idle();
  assert.ok(S.stats.stopped>=1,"an edit stops speculation: "+JSON.stringify(S.stats));

  // Weak intents wait SPEC_DWELL and are cancelled by an edit.
  const started=S.stats.started;
  S.intent("menu",false);H.edit(()=>{v.y-=.2;log.push(v);});await wait(400);
  assert.equal(S.stats.started,started,"a weak intent cancelled by an edit never starts");

  // Efficiency pauses speculation even when a saved preference opts in.
  globalThis.WafflePower = {efficient:()=>true}; globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  const sp=S.stats.skippedPower;S.intent("submenu",true);await idle();
  assert.equal(S.stats.started,started,"no speculation in Efficiency mode");assert.equal(S.stats.skippedPower,sp+1);
  S.setMode("always");S.intent("submenu",true);await idle();
  assert.equal(S.stats.started,started,"Efficiency still pauses opted-in speculation");
  S.setMode("off");S.intent("submenu",true);await idle();assert.equal(S.stats.started,started,"off");
  S.setMode(null);delete globalThis.WafflePower; globalThis.WaffleKernelHost?.provide?.("power", null);
  // Live mode: the live repour does this work already.
  PP.live.setMode("live");const st=S.stats.started;S.intent("submenu",true);await idle();assert.equal(S.stats.started,st,"not in live mode");
  console.log("repour-speculate: "+JSON.stringify(S.stats));
}

async function fadeHold() {
  // Animation frames run only when the test says so.
  let frames=[];
  const flush=()=>{const f=frames;frames=[];for(const cb of f)cb(performance.now());};
  const patched=doc=>PP.displayPours(doc).some(r=>r.patch);
  const patchRegion=()=>PP.tiles.patches.values().next().value?.region;
  const settleFrames = async () => { await settle(flush); flush(); };
  // An in-flight verification can publish the fresh retained result without a second worker reply.
  const arrival = before => until(() => patchRegion() && patchRegion() !== before, "a fresh tile patch was prepared", {poll:1, attempts:400});

  const fades=[];
  globalThis.WaffleMotion={level:()=>"full",animate(o){fades.push(o);return {cancel(){}};}};
  globalThis.WaffleCanvasFast={lastBoardMs:()=>20};
  globalThis.requestAnimationFrame=f=>{frames.push(f);return frames.length;};
  const {H} = await tileEditor("hold", itemIds("h"), {settleTiles: settleFrames});
  const v=H.doc().items.find(i=>i.kind==="via"&&i.net==="SIG");

  // 1. A slow board: the new patch is held for the frame already asked for, then shown; no fade.
  let last=patchRegion();H.edit(()=>{v.x+=.7;});await arrival(last);
  assert.ok(PP.tiles.patches.size>=1,"a patch arrived");
  assert.equal(patched(H.doc()),false,"held: the next frame draws the stored copper alone");
  const r0=H.redraws;flush();
  assert.equal(patched(H.doc()),true,"shown from the frame after");
  assert.ok(H.redraws>r0,"the release asks for a frame");
  assert.equal(fades.length,0,"no cross-fade on a slow board");

  // 2. Another edit while that patch is on screen: the new patch shows at once.
  last=patchRegion();H.edit(()=>{v.y+=.4;});await arrival(last);
  assert.equal(patched(H.doc()),true,"earlier patches stay on screen");
  // Once the exact copper is stored, patches still kept show that copper: the next edit holds again.
  await settleFrames();assert.equal(PP.tiles.patches.size,0,"the exact commit drops the patches");

  // 3. No animation frames (a hidden page): the patch shows after 150 ms anyway.
  last=patchRegion();H.edit(()=>{v.x-=.5;});await arrival(last);
  assert.equal(patched(H.doc()),false,"held");
  // (Unless the exact commit lands first and drops the patch.)
  const t0=performance.now();for(let k=0;k<400&&!patched(H.doc())&&PP.tiles.patches.size;k++)await wait(2);
  assert.ok(patched(H.doc())||!PP.tiles.patches.size,"released without frames");
  assert.ok(performance.now()-t0<600,"within about 150 ms");
  await settleFrames();

  // 4. A fast board fades as before (motion.js).
  globalThis.WaffleCanvasFast={lastBoardMs:()=>2};
  last=patchRegion();H.edit(()=>{v.x+=.3;});await arrival(last);
  assert.equal(fades.length,1,"a fast board cross-fades");
  assert.equal(fades[0].fromInput,true,"the first frame can show the time elapsed since the patch arrived");
  assert.equal(patched(H.doc()),true,"the fading patch is drawn");
  await settleFrames();
  console.log("pour-fade-hold: slow boards hold new patches one frame, earlier patches stay, fast boards fade");
}

async function exactTiles() {
  const {check} = require("../formats/gerber-check.cjs"), F = WaffleFabOutputs;
  function arcsOf(regs){const out=[];for(const r of regs)if(r.arcs)for(let k=0;k<r.arcs.length;k+=5)out.push({region:r,ring:r.arcs[k],i0:r.arcs[k+1],i1:r.arcs[k+2],c:[r.arcs[k+3],r.arcs[k+4]]});return out;}
  const radius=a=>{const ring=PP.rings(a.region)[a.ring],w=a.i0%(ring.length>>1);return Math.hypot(ring[2*w]-a.c[0],ring[2*w+1]-a.c[1]);};
  const strip=rs=>JSON.stringify(rs.map(r=>({layer:r.layer,net:r.net,polygon:r.polygon,count:r.count,data:r.data,arcs:r.arcs||null,links:r.links})));
  function fresh(doc,defs){const copy=JSON.parse(JSON.stringify(doc));return PP.repourAll(copy,defs,{}).regions;}
  function gerberArcs(project,pcb){
    const out=F.build(project,pcb,{date:new Date(2026,10,18)}),top=out.files.find(f=>f.kind==="gerber"&&/Copper,L1,Top/.test(f.content));
    for(const f of out.files.filter(f=>f.kind==="gerber"))assert.deepEqual(check(f.content,{x2:true}).issues,[],f.name);
    return (top.content.slice(top.content.indexOf("G36*")).match(/G0[23]X-?\d+Y-?\d+I-?\d+J-?\d+D01\*/g)||[]).length;
  }

  const id = itemIds("a");
  const makeVia = (x,y,net,diameter) => via(id(),x,y,net,diameter);
  const {H, defs} = await tileEditor("exact", id, {addItems(items) {
    items.push({id:id(),kind:"track",layer:"Top",net:"SIG",width:.25,points:[[2,14],[38,14]]},
      {id:id(),kind:"part",def:"std-r",x:20,y:19,angle:0,ref:"R1",pinNets:{"1":"GND","2":"SIG"}});
  }});
  assert.equal(PP.tiles.state.specs.length,3);
  const arcs0=arcsOf(H.doc().pcbDrawing.pours).length;assert.ok(arcs0>10,"true arcs before ("+arcs0+")");

  // 1. An edit: a tile patch at once (the exact repour waits for it), then the exact commit.
  const v=H.doc().items.find(i=>i.kind==="via"&&i.net==="SIG");
  const before=strip(H.doc().pcbDrawing.pours);
  H.edit(()=>{v.x+=.7;v.y+=.3;});
  await until(() => PP.tiles.patches.size, "the edited tiles receive a patch", {poll:1, attempts:200});
  assert.ok(PP.tiles.patches.size>=1,"a patch shows the changed tiles");
  assert.equal(strip(H.doc().pcbDrawing.pours),before,"the patch is display only: stored copper unchanged until the exact repour");
  const shown=PP.displayPours(H.doc());assert.ok(shown.length>H.doc().pcbDrawing.pours.length&&shown.some(r=>r.patch),"display pours carry the patch region");
  assert.ok(PP.tiles.last.tiles>0&&PP.tiles.last.tiles<40,"only the affected tiles re-solved ("+PP.tiles.last.tiles+")");
  await settle();
  assert.equal(PP.tiles.patches.size,0,"the patch is dropped once the exact copper lands");
  assert.equal(PP.stale(H.doc(),defs).length,0);
  const got=H.doc().pcbDrawing.pours,want=fresh(H.doc(),defs);
  assert.equal(strip(got),strip(want),"committed copper is byte-identical to a full repour (data, links and true arcs)");
  const arcs1=arcsOf(got);assert.ok(arcs1.length>10,"true arcs survive ("+arcs1.length+")");
  const wantArcs=arcsOf(want);assert.equal(arcs1.length,wantArcs.length);
  arcs1.forEach((a,k)=>{assert.ok(Math.abs(radius(a)-radius(wantArcs[k]))<1e-9,"radius "+k);assert.deepEqual(a.c,wantArcs[k].c);});
  assert.ok(gerberArcs(H.project(),H.doc())>10,"Gerber plots the pour arcs as G02/G03");

  // 1b. Imported fill (regions tagged source:"altium") is never patched: it stays until the exact
  //     repour of the first edit that touches the pour replaces it.
  {
    for(const r of H.doc().pcbDrawing.pours)if(r.polygon===H.doc().items.find(i=>i.kind==="polygon").id)r.source="altium";
    const pid=H.doc().items.find(i=>i.kind==="polygon").id;
    H.edit(()=>{v.x-=.2;});
    await until(() => PP.tiles.patches.size, "the edited tiles receive a patch", {poll:1, attempts:200});
    assert.ok(!PP.displayPours(H.doc()).some(r=>r.patch&&r.polygon===pid),"no patch over another tool's fill");
    await settle();
    assert.ok(!H.doc().pcbDrawing.pours.some(r=>r.source),"the exact repour replaced the imported fill");
    assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)));
  }
  // 1c. An in-place change (a point of a track edited inside its array, as some tools do): the quick
  //     pass misses it, the full pass in idle time finds it, and the copper is exact in the end.
  {
    const t=H.doc().items.find(i=>i.kind==="track"),c0=PP.tiles.corrections;
    H.edit(()=>{t.points[0][1]+=.6;});
    await settle();
    assert.ok(PP.tiles.corrections>c0,"the full pass corrected the tiles");
    assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)));
  }
  // 2. Undo and redo: each lands on the full repour of its board.
  H.undo();await settle();assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"undo");
  H.redo();await settle();assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"redo");

  // 3. A drag: items move in place each frame without an edit; the tiles follow (patches), the drop
  //    commits and repours exactly.
  {
    const part=H.doc().items.find(i=>i.kind==="part"),x0=part.x;
    H.setDrag({kind:"move",before:"snapshot"},[part.id]);
    globalThis.requestAnimationFrame=f=>setTimeout(()=>f(performance.now()),4);
    PP.tiles.schedule([part.id]);
    for(let k=1;k<=5;k++){part.x=x0+k*.4;PP.tiles.schedule([part.id]);await wait(10);}
    for(let k=0;k<200&&PP.tiles.busy;k++)await wait(2);
    assert.ok(PP.tiles.patches.size>=1,"the tiles follow the dragged part");
    assert.ok(PP.tiles.history.some(h=>h.drag),"drag frames diff only the moved items");
    assert.ok(PP.tiles.dragVisible(H.doc()),"pours stay visible while dragging");
    H.setDrag(null,[]);
    H.edit(()=>{part.x=x0+2;});await settle();
    assert.equal(PP.tiles.patches.size,0);
    assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"drop repours exactly");
    delete globalThis.requestAnimationFrame;
  }
  // 4. Repour on drop (preference): no drag patches, the pours hide while dragging as before.
  PP.tiles.setPref("drop");assert.equal(PP.tiles.dragVisible(H.doc()),false);PP.tiles.setPref("live");
  // 5. Manual mode: no tiles, no repour.
  PP.live.setMode("manual");const m0=strip(H.doc().pcbDrawing.pours);
  H.edit(()=>{v.x-=.5;});await settle();assert.equal(strip(H.doc().pcbDrawing.pours),m0,"manual mode leaves the copper");
  assert.equal(PP.tiles.patches.size,0);
  PP.live.setMode("live");H.edit(()=>{v.y+=.1;});await settle();
  assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"live again");

  // A recorded in-place edit goes straight to the affected tiles and needs no correction scan.
  {
    const track=H.doc().items.find(i=>i.kind==="track");
    let seq=1;
    const changes=(_doc,from)=>({seq,ids:from==null?null:from===seq?new Set():new Set([track.id]),items:new Map([[track.id,track]])});
    PP.reuse.journal({changed:changes,recordedChanges:changes,outer:()=>0});
    await PP.tiles.rebuild();
    const corrections=PP.tiles.corrections;
    const frames=[];
    const raf=globalThis.requestAnimationFrame,motion=globalThis.WaffleMotion;
    globalThis.requestAnimationFrame=fn=>frames.push(fn);
    globalThis.WaffleMotion={level:()=>"reduced",animate(){}};
    H.edit(()=>{track.points[0][1]+=.25;seq++;});
    assert.ok(!PP.displayPours(H.doc()).some(r=>r.patch),"the first edit frame retains the previous fill");
    const asked=frames.length;
    page.jobs.get("live-pour-tiles").run();
    await until(() => PP.tiles.patches.size, "the edited tiles receive a patch", {poll:1, attempts:200});
    assert.ok(PP.displayPours(H.doc()).some(r=>r.patch),"post-paint tile output appears in the next available draw");
    assert.equal(frames.length,asked,"the patch does not reserve an extra frame");
    globalThis.requestAnimationFrame=raf;
    globalThis.WaffleMotion=motion;
    await settle();
    assert.equal(PP.tiles.corrections,corrections,"known journal geometry skips the fallback scan");
    assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"targeted journal repour equals full copper");
    PP.reuse.journal(null);
  }
  {
    const settleSave=WaffleFollow.hold("derive",{owner:"save",reason:"test"});
    const previous=strip(H.doc().pcbDrawing.pours),track=H.doc().items.find(i=>i.kind==="track");
    H.edit(()=>{track.points[0][1]+=.2;});
    await wait(20);
    assert.ok(!page.asked&&page.jobs.has("exact-pour:"+H.doc().id),"a pending save does not schedule the queued pour");
    assert.equal(strip(H.doc().pcbDrawing.pours),previous,"the previously computed copper is retained");
    settleSave();
    await until(()=>settled()&&!page.asked,"nothing is left staged after the save");
    assert.equal(strip(H.doc().pcbDrawing.pours),strip(fresh(H.doc(),defs)),"the queued exact copper matches a full repour after save");
  }
  console.log("pour-tiles-live: patch then exact commit, "+arcs1.length+" true arcs kept, Gerber G02/G03, undo/redo/drag/manual");
}

// A refill that is due starts whatever becomes of the tile pass it waits for. (No refill worker here: the
// boards that repour in the page, whose refill waits for the tiles.)
const refillStarts = () => withOwnTime(async () => {
  let pointerMoved;
  globalThis.document = {addEventListener(type, listener) { if (type === "pointermove") pointerMoved = listener; }};
  // What runs, in order: the tile pass and the refill.
  const F = WaffleFollow;
  let ran = [];
  globalThis.WaffleFollow = {...F, stage: (rank, key, fn, options) => F.stage(rank, key, (...a) => { ran.push(key); return fn(...a); }, options),
    client: spec => F.client({...spec, start(...a) { ran.push(spec.id); return spec.start(...a); }})};
  const {H, defs} = await tileEditor("exact", itemIds("r"));
  delete globalThis.document;
  const board = H.doc(), sheet = H.project().documents.find(d => d.kind === "schematic"), via = board.items.find(i => i.kind === "via");
  let shown = board;
  H.doc = () => shown;
  const paint = () => PP.displayState(board, defs);
  const ready = async () => {
    await until(() => !PP.stale(board, defs).length, "the board is at rest", {attempts:500});
    if (!PP.tiles.state) await PP.tiles.rebuild();
    await settle();
    assert.ok(PP.tiles.state, "with its tile sessions");
    ran = [];
  };
  const refilled = why => until(() => !PP.stale(board, defs).length && !PP.live.pendingSave(board), why, {attempts:500});

  const show = doc => { shown = doc; H.emit("document"); };

  // The sheet is in view before the edit's frame: the tile pass finds no board.
  await ready();
  H.edit(() => { via.x += .3; });
  show(sheet);
  await wait(30);
  show(board);
  await refilled("a sheet shown before the tile pass");

  // The project is shown again: the staged tile pass is dropped, and no edit follows.
  await ready();
  H.edit(() => { via.x += .3; });
  F.edit(); F.resume();
  H.emit("change", {shown:true});
  H.emit("reread");
  await refilled("a tile pass that was dropped");

  // More rows than the short stage takes: the tile pass is staged again, and still goes first.
  await ready();
  const seq = {now:1}, rows = new Map(board.items.map(i => [i.id, i]));
  const changes = (_doc, from) => ({seq:seq.now, ids:from == null ? null : new Set(from === seq.now ? [] : rows.keys()), items:rows});
  PP.reuse.journal({changed:changes, recordedChanges:changes, outer:() => 0});
  PP.tiles.reset();
  await ready();
  F.stage("base", "test", () => {});
  H.edit(() => { via.x += .3; seq.now++; });
  await refilled("a tile pass staged again");
  assert.deepEqual(ran.slice(0, 3), ["live-pour-tiles", "live-pour-tiles", "refill"], "the tile pass goes before the refill");
  PP.reuse.journal(null);

  // The tile worker never answers.
  PP.tiles.reset();
  await ready();
  const {live, tiles} = PP._internal.keptState(), {Worker} = globalThis;
  require(appFile("live-pour-client.js"));
  // Its stand-in, until run is null: this thread's engine has the sessions then, as before.
  const answers = run => {
    tiles.worker = run && {run, clear() {}, close() {}, running: true, waiting: 0, failed: false};
    globalThis.Worker = run ? class { constructor() { throw Error("the stand-in answers"); } } : Worker;
  };
  answers(() => new Promise(() => {}));
  H.edit(() => { via.x += .3; });
  await refilled("a tile worker that never answers");
  answers(null);
  PP.tiles.reset();

  // An ordinary edit: its tile pass, the patch, then the refill, however long the pass takes (within the limit).
  const slowTiles = ms => answers(m => wait(ms).then(() => PP.tiles.message(tiles.engine, m).msg));
  await ready();
  slowTiles(40);
  const patched = [];
  let running = live.running;
  Object.defineProperty(live, "running", {configurable:true, enumerable:true, get:() => running, set(value) {
    if (value && !running) patched.push(tiles.patches.size);
    running = value;
  }});
  H.edit(() => { via.x += .3; });
  await refilled("an ordinary edit");
  assert.deepEqual(ran.slice(0, 2), ["live-pour-tiles", "refill"], "the edit's tile pass goes before its refill");
  Object.defineProperty(live, "running", {configurable:true, enumerable:true, writable:true, value:running});
  assert.ok(patched[0] > 0, "the refill waits for the pass and its patch");

  // The refill does not wait out a slower pass: the pass that ends after it leaves no patch on the exact copper.
  await ready();
  slowTiles(320);
  for (let k = 0; k < 3; k++) { H.edit(() => { via.x += .3; }); await wait(60); }
  await until(() => settled() && !tiles.full && !PP.stale(board, defs).length, "slow tiles and the refill end", {attempts:2000});
  assert.equal(tiles.patches.size, 0, "no patch stays over the exact copper");
  // A second edit chained onto a pass whose 250 ms hold already expired gets a fresh hold of its own.
  await ready();
  slowTiles(280);
  H.edit(() => { via.x += .3; });
  await until(() => tiles.busy && F.stats().holds.length > 0, "first slow pass holds follow");
  await until(() => F.stats().holds.length === 0, "its 250 ms hold expired while still busy", {attempts:400});
  assert.equal(tiles.busy, true, "still solving the first pass");
  H.edit(() => { via.x -= .3; });
  await until(() => F.stats().holds.length > 0, "the chained second pass acquires a fresh hold", {attempts:200});
  await until(() => settled() && !tiles.full && !PP.stale(board, defs).length, "both slow passes settle", {attempts:2000});
  answers(null);
  PP.tiles.reset();

  // Another document comes into view.
  const current = why => until(() => settled() && !PP.stale(board, defs).length, why, {attempts:500});
  const move = () => H.edit(() => { via.x += via.x < 8 ? .3 : -3; });
  const started = () => until(() => PP.live.running, "the refill is under way");

  await ready();
  move();
  await started();
  show(sheet);
  await until(() => !PP.live.busy, "the refill stops when its board is left");
  assert.ok(PP.stale(board, defs).length, "and leaves the board stale");
  assert.equal(F.state("refill", board), "old", "a stopped refill is not marked current");
  assert.equal(ran.filter(k => k === "refill").length, 1, "leaving mid-refill does not start a second pass");
  show(board);
  await current("the board is shown again after its refill stopped");

  await ready();
  move();
  await started();
  show(sheet);
  await until(() => !PP.live.busy, "the refill stops");
  shown = board;
  H.emit("replace");
  H.emit("change", {shown:true});
  H.emit("reread");
  await current("the project is shown again at the board");

  await ready();
  show(sheet);
  await wait(20);
  move();
  show(board);
  await current("the board is shown before the refill staged under the sheet had its turn");

  // A drag that starts before the refill's turn and is then cancelled: no edit follows it.
  await ready();
  move();
  H.setDrag({kind:"move", before:"snapshot"}, [via.id]);
  pointerMoved();
  await wait(60);
  assert.ok(!ran.includes("refill") && WaffleFollow.pending("refill", board), "the refill waits for the drag to end");
  // Drawing the board starts nothing.
  ran = [];
  paint();
  await wait(30);
  assert.deepEqual(ran, [], "painting starts no refill");
  H.setDrag(null);
  H.emit("move-end");
  await current("the drag is cancelled");

  // The board is read again with no edit, as after a module that draws its text has loaded.
  await ready();
  shown = sheet;
  move();
  await wait(30);
  shown = board;
  paint();
  await wait(30);
  assert.ok(PP.stale(board, defs).length, "the board is stale and nothing asked");
  H.emit("reread");
  await current("the board is read again");

  // A Save asked for right after the board was left still gets its copper.
  await ready();
  move();
  show(sheet);
  const saving = PP.live.pendingSave(board);
  assert.ok(saving, "Save waits for the refill of the board just left");
  await saving;
  assert.deepEqual(PP.stale(board, defs, {project:H.project()}), [], "and stores its copper");

  // Editing a sheet does not leave live.unplanned stuck true.
  show(board);
  await ready();
  show(sheet);
  H.edit(() => { sheet.name = "Edited sheet"; });
  await wait(30);
  assert.equal(live.unplanned, false, "a sheet edit clears live.unplanned");
  show(board);

  // Two boards: editing board, switching to another board, then saving the whole project (or only board) refills board.
  const other = A.sheet("pcb", "Other");
  other.outline = rect(0, 0, 20, 20);
  other.items = [PP.make(rect(1, 1, 19, 19), {net:"GND", layer:"Top", pourIndex:0})];
  PP.apply(other, defs, {project:H.project()});
  H.project().documents.push(other);
  await ready();
  move();
  show(other);
  const wholeSave = PP.live.pendingSave();
  assert.ok(wholeSave, "whole-project Save waits for the board just edited");
  await wholeSave;
  assert.deepEqual(PP.stale(board, defs, {project:H.project()}), [], "the edited board's copper is stored");
  show(board);
  await ready();
  move();
  show(other);
  const onlySave = PP.live.pendingSave(undefined, [board.id]);
  assert.ok(onlySave, "partial Save naming the left board waits for its refill");
  await onlySave;
  assert.deepEqual(PP.stale(board, defs, {project:H.project()}), [], "partial Save stores the left board's copper");
  show(board);
});

// A Save and outputs that wait for copper look again when something happened to it, and never by the clock.
async function waits() {
  const {H, defs} = await tileEditor("exact", itemIds("w"));
  const board = H.doc(), via = board.items.find(i => i.kind === "via"), read = H.project;
  let looks = 0;
  H.project = () => { looks++; return read(); };
  // A refill that is due and has not had its turn.
  const release = WaffleFollow.hold("derive", {owner: "test", reason: "the refill keeps waiting"});
  H.edit(() => { via.x += .3; });
  const cancel = new AbortController(), ended = [];
  const saving = PP.live.pendingSave(board).then(() => ended.push("save"));
  const outputs = PP.settle(board, defs, {project: read(), signal: cancel.signal}).catch(error => ended.push(error.name));
  await wait(20);
  looks = 0;
  await wait(250);
  assert.equal(looks, 0, "nothing happened, nothing is looked at");
  cancel.abort();
  await outputs;
  assert.deepEqual(ended, ["AbortError"], "a cancel ends the wait of outputs and leaves the Save waiting");
  // Another project comes to the front: this one's copper is no longer waited for.
  H.project = () => ({documents: []});
  H.emit("replace");
  await saving;
  release();

  // A Save made while a reader of the stored copper holds the refill back waits for the refill too, before and after
  // the copper is worked out: what is stored is the copper of the edit.
  H.project = read;
  H.emit("replace");
  await until(() => settled() && !PP.stale(board, defs).length, "the board is at rest");
  let end;
  const reading = PP.live.readStored(board, () => new Promise(resolve => { end = resolve; }));
  H.edit(() => { via.x += .3; });
  await wait(30);
  assert.ok(PP.live.pendingSave(board), "the Save waits while the refill waits for the reader");
  let saved = false;
  const waited = PP.live.pendingSave(board).then(() => { saved = true; });
  await wait(30);
  assert.equal(saved, false, "for as long as the reader reads");
  end();
  await Promise.all([reading, waited]);
  assert.deepEqual(PP.stale(board, defs), [], "and stores the refilled copper");

  // A window that is hidden during a refill: the refill rests, and outputs fill the board themselves.
  const power = globalThis.WafflePower, hear = listeners();
  const pool = {size: 1, available: true, run: async task => PP._internal.core.solve(task), stats: () => ({workerMs: 0})};
  let visible = true;
  globalThis.WaffleWorkerPool = {get: () => pool, find: () => pool};
  globalThis.WafflePower = {visible: () => visible, efficient: () => false, idle: () => false, onChange: fn => hear.on("change", fn)}; globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  WaffleFollowHost.attach(H); PP.live.attach(H);
  await until(() => settled() && !PP.stale(board, defs).length, "the board is at rest");
  H.edit(() => { via.x += .3; });
  await until(() => PP.live.running, "the refill is under way");
  visible = false;
  hear.get("change")({visible});
  assert.equal(PP.live.busy, false, "a refill that rests is not one to wait for");
  assert.equal((await PP.settle(board, defs, {project: read()})).state, "current");
  visible = true;
  hear.get("change")({visible});
  delete globalThis.WaffleWorkerPool;
  if (power) { globalThis.WafflePower = power; globalThis.WaffleKernelHost?.provide?.("power", power); } else { delete globalThis.WafflePower; globalThis.WaffleKernelHost?.provide?.("power", null); }
  await until(settled, "nothing is left over when the window shows");
}

async function pooled() {
  require("./dense-board.js");
  let seed = 7, gate = null;
  const pool = {size: 4, available: true, jobs: 0, active: 0, peak: 0, run(task) {
    this.jobs++;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    return new Promise((ok, no) => {
      const go = () => setTimeout(() => { try { ok(PP._internal.core.solve(task)); } catch (e) { no(e); } finally { this.active--; } }, (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 4);
      if (gate) gate.then(go); else go();
    });
  }, stats: () => ({workerMs: 0})};
  globalThis.WaffleWorkerPool = {get: () => pool, find: () => pool};

  function board() {
    const {d, defs} = makeWaffleBenchmarkBoard(36), p = A.project("Pooled"); p.documents = [d]; p.library = [...defs.values()];
    let k = 0;
    for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 16), "2": "N" + ((k + 1) % 16)}; else if (i.kind !== "track") i.net = "N" + (k % 16); k++; }
    const b = A.bounds(d.outline), w = b[2] - b[0], h = b[3] - b[1];
    const rect = (x0, y0, x1, y1) => [[b[0] + x0 * w, b[1] + y0 * h], [b[0] + x1 * w, b[1] + y0 * h], [b[0] + x1 * w, b[1] + y1 * h], [b[0] + x0 * w, b[1] + y1 * h]];
    [["Top", "GND", [0, 0, .5, 1]], ["Top", "VCC", [.5, 0, 1, 1]], ["Bottom", "GND", [0, 0, 1, .5]], ["Bottom", "VCC", [0, .5, 1, 1]],
      ...[0, 1, 2, 3].map(j => [j % 2 ? "Top" : "Bottom", "N" + j, [.05 + j * .2, .05, .2 + j * .2, .2]])]
      .forEach(([layer, net, o], j) => d.items.push(PP.make(rect(...o), {layer, net, pourIndex: j, removeDeadCopper: j % 3 === 0})));
    return {p, d, defs};
  }
  const json = d => JSON.stringify(d.pcbDrawing);
  function expected(p) { const q = JSON.parse(JSON.stringify(p)), d = q.documents[0]; PP.apply(d, new Map(q.library.map(x => [x.id, x])), {project: q, reuse: false}); return json(d); }

  // Packed worker inputs must produce the same copper before and after refinement.
  const packedFixture = board(), core = PP._internal.core;
  for (const poly of PP.polygons(packedFixture.d)) {
    const {task, final} = PP._internal.prepare(packedFixture.d, packedFixture.defs, poly, {project:packedFixture.p});
    if (!task) continue;
    for (const input of [task, {...task,...final}]) {
      assert.deepEqual(core.solve(core.pack(input).task).islands,core.solve(input).islands,"packing preserves " + poly.net);
    }
  }
  // The first Repour Selected on a saved import verifies sibling artwork and publishes
  // exactly the signatures of the synchronous edit, even when the source stamp is stale.
  // So does one stamped over a layer name its file has in place of the key.
  for (const [verified, layer] of [[true, "Mechanical"], [false, "Mechanical"], [true, "Mechanical 1"]]) {
    const project = A.project("Imported polygons"), doc = project.documents.find(d => d.kind === "pcb");
    const defs = new Map(), selected = PP.make(rect(1,1,9,9), {net:"GND",layer:"Top"}),
      sibling = PP.make(rect(11,1,19,9), {net:"VCC",layer:"Bottom"});
    doc.outline = rect(0,0,20,10);
    doc.items = [selected, sibling, via("v1", 5, 5, "SIG"), via("v2", 15, 5, "VCC"),
      {id:"note", kind:"graphic", layer, width:.1, points:[[5,1],[6,1]]}];
    const pours = PP.repourAll(doc, defs, {project, reuse:false}).regions;
    assert.ok(pours.some(r => r.polygon === sibling.id));
    doc.pcbDrawing = {annotations:{}, sourceFill:true, pours:pours.map(r => ({...r, links:[]}))};
    WafflePCBPours.storeSignature(doc, defs, project);
    if (!verified) doc.items[2].x += .5;
    WaffleLayers.readProject(project);
    const ref = JSON.parse(JSON.stringify(project)), other = ref.documents.find(d => d.kind === "pcb");
    PP.apply(other, defs, {project:ref, only:[selected.id], reuse:false});
    const host = editor(project, defs, {emitChanges:false});
    host.setDrag(null, [selected.id]);
    PP.live.reset(); PP.live.setMode("manual"); WaffleFollowHost.attach(host); PP.live.attach(host);
    const jobs = pool.jobs;
    await WafflePolygonPourUI.repourSelected(host);
    assert.ok(pool.jobs > jobs);
    assert.equal(host.history, 1);
    assert.deepEqual(doc.pcbDrawing, other.pcbDrawing);
    assert.equal(doc.sourcePourSignature, other.sourcePourSignature);
    assert.deepEqual(selected.copperBasis, other.items[0].copperBasis);
    assert.equal(Object.hasOwn(doc.pcbDrawing.pourSignatures, sibling.id), verified);
  }
  // Repour All on a board whose copper was signed over such a name has nothing to pour.
  {
    const b = board(), host = editor(b.p, b.defs, {emitChanges:false});
    b.d.items.push({id:"note", kind:"graphic", layer:"Mechanical 1", width:.1, points:[[5,1],[6,1]]});
    PP.apply(b.d, b.defs, {project:b.p, reuse:false});
    WaffleLayers.readProject(b.p);
    PP.live.reset(); PP.live.setMode("manual"); WaffleFollowHost.attach(host); PP.live.attach(host);
    await PP.repour(b.d, b.defs, {project:b.p}, host.edit, host.info);
    assert.deepEqual([host.history, host.infos], [0, ["Polygon pours are up to date"]]);
  }
  // Undo can replace the project while Repour All yields before its first signature check.
  {
    const project = A.project("Switched"), doc = project.documents.find(d => d.kind === "pcb");
    doc.items = [PP.make(rect(1,1,9,9), {net:"GND", layer:"Top"})];
    const H = editor(project, new Map(), {emitChanges:false});
    PP.live.reset(); PP.live.setMode("manual"); WaffleFollowHost.attach(H); PP.live.attach(H);
    H.edit(() => {});
    const pending = PP.repour(doc, H.defs(), {project}, H.edit, H.info);
    H.undo();
    await pending;
    assert.notEqual(H.doc(), doc);
    assert.equal(H.history, 0);
    assert.deepEqual(H.infos, [], "the previous board cannot publish progress in the replacement");
  }
  // Repour All and Repour Selected are jobs: progress and Cancel, which leaves the copper and Undo as they were.
  for (const name of ["repour", "repour-selected"]) {
    const b = board(), host = editor(b.p, b.defs, {emitChanges:false}), before = json(b.d), told = [];
    host.setDrag(null, b.d.items.filter(i => i.kind === "polygon").map(i => i.id));
    PP.live.reset(); PP.live.setMode("manual"); WaffleFollowHost.attach(host); PP.live.attach(host);
    PP.reuse.clear();
    const start = () => name === "repour"
      ? WafflePolygonPourUI.command(name, {project:b.p, doc:b.d, defs:b.defs, edit:host.edit, info:host.info})
      : WafflePolygonPourUI.repourSelected(host);
    let release;
    gate = new Promise(resolve => { release = resolve; });
    const cancelled = start(), {job, words} = shownJobs[0];
    job.subscribe(p => told.push(p));
    assert.equal(words({done:0, total:0}), "Repouring polygon pours");
    await until(() => pool.active, "a pour is being solved");
    job.cancel();
    await cancelled;
    assert.deepEqual(host.infos, ["Repour cancelled."], "the job says that it began, the command what came of it");
    release(); gate = null;
    await until(() => !pool.active, "the cancelled jobs drained");
    await wait(20);
    assert.deepEqual([host.history, json(b.d)], [0, before], "a cancelled repour changes nothing");
    const done = start();
    shownJobs[0].job.subscribe(p => told.push(p));
    await done;
    assert.equal(host.history, 1);
    const pours = PP.polygons(b.d).length;
    assert.deepEqual(told.at(-1), {done:pours, total:pours}, "the job counts the pours");
  }
  // A Save shows the refill it waits for, once however often it is asked for. Cancel ends the Save, not the refill.
  {
    let filled;
    const copper = new Promise(resolve => { filled = resolve; }), shown = shownJobs.length;
    const first = WafflePolygonPourUI.finishPours(copper), again = WafflePolygonPourUI.finishPours(copper);
    assert.equal(shownJobs.length, shown + 1);
    assert.equal(shownJobs[0].words({}), "Updating copper pours");
    shownJobs[0].job.cancel();
    for (const save of [first, again]) await assert.rejects(save, error => error.cancelled);
    const next = WafflePolygonPourUI.finishPours(copper);
    filled();
    await next;
    assert.equal(shownJobs.length, shown + 2);
  }
  // A cancelled Repour All in live mode lets the live refill resume; a committed one does not spuriously queue one.
  {
    const b = board(), host = editor(b.p, b.defs, {emitChanges:false});
    PP.apply(b.d, b.defs, {project:b.p});
    PP.live.reset(); PP.live.setMode("live"); WaffleFollowHost.attach(host); PP.live.attach(host);
    PP.reuse.clear();
    const hold = WaffleFollow.hold("derive", {owner:"test", reason:"observe pending"});
    const via = b.d.items.find(i => i.kind === "via"); if (via) via.x += 0.5; else b.d.items.find(i => i.kind === "track").points[0][0] += 0.5;
    let release;
    gate = new Promise(resolve => { release = resolve; });
    const cancelled = WafflePolygonPourUI.command("repour", {project:b.p, doc:b.d, defs:b.defs, edit:host.edit, info:host.info});
    await until(() => pool.active, "Repour All in live mode reached the solver");
    shownJobs[0].job.cancel();
    await cancelled;
    release(); gate = null;
    await until(() => !pool.active, "cancelled jobs drained");
    assert.equal(WaffleFollow.pending("refill", b.d), true, "a cancelled Repour All hands stale pours back to live refill");
    WaffleFollow.cancel("refill");
    await PP.repour(b.d, b.defs, {project:b.p}, host.edit, host.info);
    assert.equal(WaffleFollow.pending("refill", b.d), false, "a committed Repour All does not spuriously schedule a refill");
    hold();
  }
  // A new draft can reuse the project and the board. It must never inherit a pending repour.
  {
    const b = board(), host = editor(b.p, b.defs, {emitChanges:false});
    b.p.revision = {id:"original"};
    WaffleFollowHost.attach(host); PP.live.attach(host);
    PP.reuse.clear();
    let release;
    gate = new Promise(resolve => { release = resolve; });
    const before = json(b.d);
    const pending = WafflePolygonPourUI.command("repour", {project:b.p, doc:b.d, defs:b.defs, edit:host.edit, info:host.info});
    await until(() => pool.active, "the original draft reached the solver");
    b.p.revision.id = "replacement";
    release(); gate = null;
    await pending;
    assert.equal(host.history, 0, "a pending repour cannot add an undo step in another draft");
    assert.equal(host.isDirty(), false);
    assert.equal(json(b.d), before);
    await until(() => !pool.active, "the old draft’s jobs drained");
  }

  const {p, defs} = board(), H = editor(p, defs, {emitChanges:false});
  PP.live.reset(); PP.live.setMode("manual"); PP.speculation?.setMode?.("off"); WaffleFollowHost.attach(H); PP.live.attach(H);
  let said = [];
  const repour = () => PP.repour(H.doc(), H.defs(), {project: H.project()}, fn => H.edit(fn), m => said.push(m));
  const vias = () => H.doc().items.filter(i => i.kind === "via");

  const fixtures = [
    {name:"cold Repour All"},
    {name:"current copper",fresh:true},
    {name:"small edit",edit:() => { vias()[3].x += .05; }},
    {name:"large edit",edit:() => { for (const via of vias()) via.x += .01; }}
  ];
  for (const {name, fresh, edit} of fixtures) {
    if (edit) H.edit(edit);
    const jobs = pool.jobs;
    said = [];
    await repour();
    assert.ok(said.includes(fresh ? "Polygon pours are up to date" : "Polygon pours repoured"), said.join("; "));
    assert.equal(json(H.doc()), expected(p), name);
    assert.equal(pool.jobs === jobs, !!fresh, name + ": worker use");
  }

  // Superseding a held solve cancels its own job and does not launch the prepared tail.
  {
    const b = board(), control = {};
    let sent = 0, cancelled = 0;
    const held = {size:1, run() {
      sent++;
      let reject;
      const promise = new Promise((_resolve, no) => { reject = no; });
      return Object.assign(promise, {cancel() { cancelled++; reject(Error("cancelled")); }});
    }};
    const pending = PP.repourParallel(b.d, b.defs, {project:b.p, control}, held);
    await until(() => sent, "a held job reached the pool", {poll:1, attempts:200});
    assert.equal(sent, 1);
    control.stopped = true; control.cancel();
    assert.equal(await pending, null);
    assert.equal(cancelled, 1);
    assert.equal(sent, 1, "cancel never posts the tail of the old pour queue");
  }

  // An edit while the solves are held: the run starts again on the new board.
  PP.reuse?.clear?.();
  let open; gate = new Promise(r => { open = r; });
  H.edit(() => { vias()[5].y += .05; });
  const run = repour();
  await until(() => pool.active, "an old solve is in flight before the next edit");
  H.edit(() => { vias()[9].x -= .05; });
  open(); gate = null;
  await run;
  assert.equal(json(H.doc()), expected(p), "an edit during the run");
  assert.ok(PP.reuse.last.restarts >= 1, "the run restarted: " + JSON.stringify(PP.reuse.last));

  // Live pours on the same pool (repourParallel with only the stale pours): the commit is apply()'s.
  PP.tiles?.enable?.(false); PP.live.setMode("live");
  const jobs0 = pool.jobs;
  for (const [what, fn] of [["a via moved", () => { vias()[7].x += .05; }], ["every via moved", () => { for (const v of vias()) v.y += .01; }]]) {
    H.edit(fn); PP.live.schedule();
    await until(() => !PP.live.busy && !PP.stale(H.doc(),H.defs(),{project:p}).length, "pooled live copper is current");
    assert.equal(json(H.doc()), expected(p), "live pours: " + what);
    assert.ok(PP.live.last?.slices?.some(x => x[0] === "pool"), "live pours ran on the pool: " + JSON.stringify(PP.live.last));
  }
  assert.ok(pool.jobs > jobs0, "solves on the pool");

  // Readers of the stored revision can overlap a live solve. It resumes the same
  // job after both readers finish, including when one check fails.
  gate = new Promise(r => {open = r;});
  H.edit(() => {vias()[7].x += .1;});
  PP.live.schedule();
  await until(() => pool.active, "live job reached the solver");
  const job = PP.live.running, revision = H.revision();
  let finishRead, failRead;
  const first = PP.live.readStored(H.doc(), () => new Promise(r => {finishRead = r;}));
  const second = PP.live.readStored(H.doc(), () => new Promise((_r, reject) => {failRead = reject;}));
  open(); gate = null;
  await until(() => !pool.active, "already submitted solves returned");
  finishRead(); await first;
  assert.equal(PP.live.running, job);
  assert.equal(H.revision(), revision);
  failRead(Error("check failed"));
  await assert.rejects(second, /check failed/);
  await until(() => !PP.live.busy && !PP.stale(H.doc(),H.defs(),{project:p}).length, "refill resumed after its last reader");
  assert.equal(json(H.doc()), expected(p));

  let visible = false;
  const power = listeners();
  globalThis.WafflePower = {visible: () => visible, efficient: () => true, onChange: fn => power.on("change", fn)}; globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  WaffleFollowHost.attach(H); PP.live.attach(H);
  const hiddenJobs = pool.jobs;
  H.edit(() => { for (const v of vias()) v.y += .01; });
  PP.live.schedule();
  await wait(10);
  assert.equal(pool.jobs, hiddenJobs, "hidden-window live edits wait");
  pool.peak=0;
  visible=true; power.get("change")({visible,efficient:true});
  await until(() => !PP.live.busy && !PP.stale(H.doc(),H.defs(),{project:p}).length, "pooled live copper is current");
  assert.equal(json(H.doc()), expected(p), "resuming from hidden preserves exact copper");
  assert.equal(pool.peak, 1, "Efficiency admits one live solve at a time");
  console.log("ok - live pours on the pool store apply()'s pcbDrawing");
  console.log("ok - an edit during the run restarts it; same pcbDrawing");
}

async function taskLifetime() {
  const project = A.project("Pour task lifetime"), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(), core = PP._internal.core;
  doc.outline = rect(0, 0, 40, 25);
  const polygon = (id, net, pourIndex, box) =>
    PP.make(rect(...box), {id, layer:"Top", net, pourIndex, removeDeadCopper:false});
  doc.items = [
    polygon("owner", "GND", 0, [1, 1, 13, 24]),
    polygon("visible-a", "VCC", 1, [10, 2, 35, 20]),
    polygon("visible-b", "VCC", 2, [11, 4, 38, 23]),
    via("clearance", 21, 11, "SIG"),
    via("upstream", 12, 8, "GND")
  ];
  assert.deepEqual(PP.pourDependencies(doc, defs, PP.polygons(doc), {project}), [[], [0], [0]]);
  PP.noteView([16, 1, 37, 24], 14, doc);
  const control = {}, inputs = new Map(), dispatched = [], done = [], progress = [];
  let current, ownerReply, parked = false, cancelled = 0;
  const transfers = structuredClone(new Int32Array(1)) instanceof Int32Array;
  const pool = {size:1, run(task, transfer) {
    // The standalone JSC shell has a JSON clone shim. Copy the packed
    // buffers there so the simulated worker receives the same integer task.
    const input = transfers ? structuredClone(task, {transfer}) : {...task, head:task.head.slice(), data:task.data.slice()};
    let reject;
    const reply = new Promise((resolve, no) => {
      reject = no;
      const solve = () => resolve(core.solve(input));
      if (current[0] === "owner") ownerReply = solve;
      else solve();
    });
    return Object.assign(reply, {cancel() { cancelled++; reject(Error("cancelled")); }});
  }};
  const options = {project, control, reuse:false, limit:() => 4,
    onSolving(id, stage) { current = [id, stage]; dispatched.push(current); },
    preview(id, job, task) { assert.equal(job.task, task); inputs.set(id, job); },
    onDone(id) { done.push(id); },
    onProgress(entry) { progress.push(entry); },
    idle() { if (ownerReply) parked = true; return false; }
  };
  const pending = PP.repourParallel(doc, defs, options, pool);
  await until(() => parked, "visible stage-one results are parked while the offscreen prerequisite runs");
  try {
    assert.deepEqual(dispatched, [["visible-a", 1], ["visible-b", 1], ["owner", 1]]);
    assert.deepEqual(done, []);
    assert.deepEqual(progress, []);
    for (const id of ["visible-a", "visible-b"]) {
      assert.ok(inputs.get(id).task === null, id + " releases its solved stage-one input during the wait");
      assert.ok(inputs.get(id).nShapes > 1);
    }
    assert.ok(inputs.get("owner").task, "the running prerequisite still owns its recoverable input");
    assert.equal(doc.pcbDrawing?.pours?.length || 0, 0);
  } finally { ownerReply(); }
  const result = await pending;
  assert.deepEqual(dispatched.slice(3), [["visible-a", 2], ["visible-b", 2]]);
  assert.deepEqual(done, ["owner", "visible-a", "visible-b"]);
  assert.deepEqual(progress, [1, 2, 3].map(done => ({done, total:3})));
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.blocked, []);
  assert.equal(cancelled, 0);
  const cold = A.clone(project), ref = cold.documents.find(d => d.id === doc.id);
  PP.apply(ref, defs, {project:cold, reuse:false});
  PP.apply(doc, defs, {project, result});
  assert.deepEqual(doc.pcbDrawing, ref.pcbDrawing, "exact regions and published signatures match serial output");
}

async function idleSolve() {
  const {core:CORE, MAIN} = PP._internal;
  const wasm = !!globalThis.WaffleEngine?.available && engineMode !== "js";
  function board() {
    const d = {kind: "pcb", name: "B", id: "b1", items: [], outline: rect(0, 0, 60, 40), rules};
    for (let k = 0; k < 40; k++) d.items.push(via("v" + k, 3 + (k % 10) * 5.5, 4 + Math.floor(k / 10) * 9, k % 3 ? "GND" : "SIG"));
    d.items.push(PP.make(rect(1, 1, 59, 39), {id: "pgnd", net: "GND", layer: "Top", name: "GND", pourIndex: 0}));
    d.items.push(PP.make(rect(1, 1, 59, 39), {id: "psig", net: "SIG", layer: "Bottom", name: "SIG", pourIndex: 1}));
    return d;
  }
  const defs = new Map();
  const copperOf = (d, id) => JSON.stringify(regionsOf(d, id).map(r => r.data));
  const clean = r => JSON.stringify(r.islands.map(i => [Array.from(i.ring), Array.from(i.tags), Array.from(i.links), i.holes.map(h => [Array.from(h.ring), Array.from(h.tags)])]));
  const taskOf = d => PP._internal.prepare(d, defs, d.items.find(i => i.id === "pgnd"), {}).task;

  // ---- 1. in a worker or a headless run: waits for the end of a drag, same answer
  {
    const t = taskOf(board()), want = clean(CORE.solve(t)), follow = WaffleFollow;
    delete globalThis.WaffleFollow;
    let busy = true, checks = 0;
    const p = PP.mainSolve(t, {interacting: () => { checks++; return busy; }});
    let done = false; p.then(() => { done = true; });
    await until(() => checks > 1, "idle solve checks again during a drag");
    assert.equal(done, false, "no step runs while the user drags");
    busy = false;
    const r = await p;
    globalThis.WaffleFollow = follow;
    assert.equal(clean(r), want, "the same islands as a direct solve");
    console.log("ok - no worker, no page: waits for the drag to end, then solves (" + (wasm ? "WebAssembly, one step" : "JS core in phases") + ")");
  }
  // ---- 2. in the page (WaffleFollow): an edit's re-plan neither drops nor restarts it
  {
    const S = WaffleFollow, handlers = {};
    S.reset();
    let dragging = true;
    const drag = () => dragging ? {kind: "move", before: {}} : null;
    WaffleFollowHost.attach({on: (ev, f) => { (handlers[ev] ||= []).push(f); }, project: () => null, drag});
    const dragHost = {drag};
    globalThis.WaffleNavHost = dragHost;
    const prevEditor = WaffleKernelHost.provide("editor", dragHost);
    const t = taskOf(board()), want = clean(CORE.solve(t));
    const p = PP.mainSolve(t);
    let done = false; p.then(() => { done = true; });
    await wait(120);
    assert.equal(done, false, "the editor's drag holds the solve");
    for (const f of handlers.change || []) f();  // an edit: every live check is re-planned
    assert.ok(S.stats().waiting.some(w => w.key.startsWith("pour-solve:")), "the edit did not drop the solve");
    dragging = false;
    for (const f of handlers["move-end"]) f();
    assert.equal(clean(await p), want);
    assert.ok(S.stats().last["pour-solve"], "it ran as a client");
    S.reset(); delete globalThis.WaffleNavHost; WaffleKernelHost.provide("editor", prevEditor);
    console.log("ok - no worker, WaffleFollow: held during the drag, kept across an edit, same answer");
  }
  // ---- 3. cancel
  {
    const p = PP.mainSolve(taskOf(board()), {interacting: () => true});
    p.cancel();
    await assert.rejects(p, e => e.cancelled === true);
  }
  // ---- 4. the budget: predicted past it (never started), and (JS core) a phase past it
  {
    const d = board(), rate = MAIN.rate;
    PP.apply(d, defs, {});
    const before = copperOf(d, "pgnd");
    for (const v of d.items) if (v.kind === "via") v.x += .05;
    MAIN.rate = 1e6; // as if the last main-thread solves were slow
    let result;
    try { result = await PP.repourParallel(d, defs, {reuse: false}, null); } finally { MAIN.rate = rate; }
    assert.equal(result.failed.length, 2, JSON.stringify(result.failed));
    assert.match(result.failed[0].reason, /no background worker is available and its solve would take about/);
    PP.apply(d, defs, {result});
    assert.equal(copperOf(d, "pgnd"), before, "the failed pour keeps its copper");
    assert.deepEqual(PP.stale(d, defs, {}).sort(), ["pgnd", "psig"], "and stays stale");
    assert.ok(PP.failures(d).pgnd, "failures() names it (Design Insights pourFailed)");
    const ok = await PP.repourParallel(d, defs, {reuse: false}, null);
    assert.equal(ok.failed.length, 0, "within the budget it pours");
    if (!wasm) {
      const t = taskOf(d);
      await assert.rejects(PP.mainSolve(t, {budgetMs: 1e-6, interacting: () => false}), e => e.budget && e.main && !e.predicted, "a phase past the budget stops the solve");
    }
    console.log("ok - no worker, budget: a predicted overrun fails the pour at once" + (wasm ? "" : ", a JS phase past it stops the solve") + "; old copper kept");
  }

  // ---- 5. real worker crashes (Node: Web Workers on worker_threads)
  let WT = null;
  try { WT = typeof process === "object" && process.versions?.node ? require("node:worker_threads") : null; } catch { WT = null; }
  const {resolveObjectURL} = WT ? require("node:buffer") : {};
  if (!WT || !resolveObjectURL || typeof Blob !== "function" || typeof URL.createObjectURL !== "function") { console.log("skip - real worker crashes need Node worker threads"); return; }
  // A job for the SIG pour makes its worker allocate past the worker's heap limit (a real crash:
  // ERR_WORKER_OUT_OF_MEMORY) while `crashes` > 0; every other job solves normally.
  let crashes = 0, started = 0;
  const sigShapes = new Set();
  const isSig = m => { const t = m && m.task; if (!t) return false; const n = t.packed ? t.nShapes : t.shapes.length; return sigShapes.has(n) && !(t.packed ? t.nAnchors : t.anchors.length); };
  const PRELUDE = 'const {parentPort} = require("node:worker_threads");\n' +
    'globalThis.postMessage = d => parentPort.postMessage(d);\n' +
    'parentPort.on("message", d => { if (d && d.oom) { const hog = []; for (;;) hog.push(new Array(1e6).fill(hog.length)); } globalThis.onmessage && globalThis.onmessage({data: d}); });\n';
  class NodeWebWorker {
    constructor(url) {
      this.onmessage = this.onerror = this.onmessageerror = null; this.queue = []; this.dead = false; started++;
      resolveObjectURL(url).text().then(src => {
        if (this.dead) return;
        this.w = new WT.Worker(PRELUDE + src, {eval: true, resourceLimits: {maxOldGenerationSizeMb: 48}});
        this.w.on("message", data => this.onmessage?.({data}));
        this.w.on("error", e => { if (!this.dead) { this.dead = true; this.onerror?.({message: String(e && e.message || e), preventDefault() {}}); } });
        for (const m of this.queue) this.send(m);
        this.queue = null;
      });
    }
    send(m) { if (crashes > 0 && isSig(m)) { crashes--; this.w.postMessage({oom: true}); } else this.w.postMessage(m); }
    postMessage(m) { if (this.queue) this.queue.push(m); else this.send(m); }
    terminate() { this.dead = true; this.w?.terminate(); }
  }
  globalThis.Worker = NodeWebWorker;
  try {
    const pool = PP._internal.pool();
    const d = board(), ref = board(), sig = () => d.items.find(i => i.id === "psig");
    const target = () => { sigShapes.clear(); sigShapes.add(PP._internal.prepare(d, defs, sig(), {}).task.shapes.length); };
    PP.apply(ref, defs, {reuse: false});
    let r = await PP.repourParallel(d, defs, {reuse: false});
    assert.equal(r.failed.length, 0);
    PP.apply(d, defs, {result: r});
    assert.equal(copperOf(d, "psig"), copperOf(ref, "psig"), "pooled equals serial");
    // One crash, then a fresh worker: the pour is poured, nothing ran on this thread.
    const move = x => { for (const v of x.items) if (v.kind === "via") v.y += .05; };
    move(d); move(ref); PP.apply(ref, defs, {reuse: false}); target();
    crashes = 1;
    r = await PP.repourParallel(d, defs, {reuse: false});
    assert.equal(crashes, 0, "the worker crashed");
    assert.equal(r.failed.length, 0, "a single crash is retried in a fresh worker: " + JSON.stringify(r.failed));
    assert.equal(pool.stats().local, 0, "never solved on this thread");
    PP.apply(d, defs, {result: r});
    assert.equal(copperOf(d, "psig"), copperOf(ref, "psig"));
    assert.equal(copperOf(d, "pgnd"), copperOf(ref, "pgnd"));
    // Two crashes: that pour fails (old copper kept), the other pours; never on this thread.
    const before = copperOf(d, "psig");
    move(d); move(ref); PP.apply(ref, defs, {reuse: false}); target();
    crashes = 2;
    r = await PP.repourParallel(d, defs, {reuse: false});
    assert.equal(crashes, 0, "both workers crashed");
    assert.equal(r.failed.length, 1, JSON.stringify(r.failed));
    assert.equal(r.failed[0].id, "psig");
    assert.match(r.failed[0].reason, /worker crashed/);
    assert.equal(pool.stats().local, 0, "a crashed solve never runs on this thread");
    PP.apply(d, defs, {result: r});
    assert.equal(copperOf(d, "psig"), before, "previous copper kept");
    assert.equal(copperOf(d, "pgnd"), copperOf(ref, "pgnd"), "the other pour is exact");
    assert.ok(PP.failures(d).psig, "pourFailed names it");
    assert.ok(pool.available, "the pool still runs other solves");
    console.log("ok - real worker crashes (out of memory): retried once in a fresh worker; a second crash fails that pour only; never on this thread");
  } finally { delete globalThis.Worker; PP._internal.pool()?.close?.(); }
}

async function tileCap() {
  const cap = require("../support/tile-cap.cjs"), project = A.project("Tile cap", WaffleParts.catalogue);
  cap.board(project.documents.find(d => d.kind === "pcb"));
  const H = editor(project, new Map(project.library.map(def => [def.id, def])));
  PP.apply(H.doc(), H.defs(), {});
  PP.tiles.enable(true);
  PP.live.setMode("live");
  WaffleFollowHost.attach(H); PP.live.attach(H);
  await cap.run({host:H, defs:H.defs(), options:{}, settled});
}

async function refillFaultDisplay() {
  const defs = catalogue, id = itemIds("f"), lazy = globalThis.WaffleLazy, views = [], warnings = [];
  const makeBoard = (name, pours, withArtwork = false) => {
    const d = A.sheet("pcb", name);
    d.outline = rect(0, 0, 44, 30);
    d.rules = rules;
    d.items.push(via(id(), 5, 10, "GND"), via(id(), 30, 10, "VCC"));
    for (const spec of pours) d.items.push(PP.make(rect(...spec.box), {id: spec.id, net: spec.net, layer: spec.layer || "Top", pourIndex: spec.pourIndex, removeDeadCopper: false}));
    PP.apply(d, defs, {});
    let artwork = null;
    if (withArtwork) {
      artwork = WafflePCBPours.region([rect(2, 24, 14, 28)], "Top", "ART", {});
      d.pcbDrawing.pours.push(artwork);
    }
    return {project: {format: "atrium", name, library: [], documents: [d]}, doc: d, artwork};
  };
  const makeView = doc => {
    let fills = 0;
    const ctx = new Proxy({fill(...args) { if (args.includes("evenodd")) fills++; }}, {get: (o, k) => o[k] ?? (() => {})});
    const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
    view.fit(doc, defs, "board");
    views.push(view);
    return {
      view,
      render(project, extra = {}) {
        fills = 0;
        view.render(doc, defs, {grid: false, layer: "Top", project, ...extra});
        return {fills, state: view.pourState(doc, defs, project, !!extra.print)};
      }
    };
  };

  await withGlobals({console: {...console, warn: (...a) => warnings.push(a)}}, async () => {
    try {
      // 1. Mixed board (current pour + ownerless artwork + stale pour whose live refill fails):
      //    fast path without fault, partial display on fault (active, parked, and print views),
      //    a dormant failure beside a refill that ends well, recovery via refill, zero-commit Undo
      //    invalidating secondary views, targeted PP.repour, and direct PP.repourOne/apply().
      {
        const {project, doc, artwork} = makeBoard("FaultMixed", [
          {id: "pourA", net: "GND", box: [2, 2, 18, 22], pourIndex: 0},
          {id: "pourB", net: "VCC", box: [22, 2, 42, 22], pourIndex: 1},
        ], true);
        const activeView = makeView(doc), parkedView = makeView(doc);
        const H = editor(project, defs);
        let faultInvalidations = 0, recoveryInvalidations = 0;
        H.docById = docId => project.documents.find(d => d.id === docId) || null;
        H.invalidateDocument = (docId, artworkFlag) => {
          if (docId === doc.id && artworkFlag) {
            if (WaffleFollow.fault("refill", doc)) faultInvalidations++;
            else recoveryInvalidations++;
            activeView.view.invalidate(doc);
          }
        };
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();

        // Pre-warm both canvas views BEFORE any fault so their pourCache holds "source".
        assert.deepEqual(activeView.render(project), {fills: 3, state: "source"}, "active view pre-warmed before fault");
        assert.deepEqual(parkedView.render(project), {fills: 3, state: "source"}, "parked view pre-warmed before fault");

        // Hold the refill to verify the live-mode fast path when no refill fault exists.
        const release = WaffleFollow.hold("derive", {owner: "test", reason: "check live fast path"});
        try {
          H.edit(() => { doc.items.push(via(id(), 10, 12, "SIG")); });
          assert.equal(WaffleFollow.fault("refill", doc), null, "no refill fault before the refill runs");
          assert.equal(PP.displayState(doc, defs), "source", "live mode without fault keeps displayState on fast path");
          assert.equal(PP.displayPours(doc, defs), doc.pcbDrawing.pours, "live mode without fault returns shown directly on fast path");
          globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("engine boom"))};
        } finally {
          release();
        }
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "live refill fails via WaffleFollow");

        assert.match(WaffleFollow.fault("refill", doc).message, /engine boom/);
        assert.match(PP.stateOf(doc, defs).failed || "", /engine boom/, "stateOf reports the refill fault");
        assert.equal(PP.verifying(doc, defs), false, "verifying stops once the refill has failed");
        assert.equal(PP.displayState(doc, defs), "partial", "displayState reports partial when current copper and a failed pour coexist");
        const shown = PP.displayPours(doc, defs);
        assert.ok(!shown.some(r => r.polygon === "pourA"), "displayPours hides the stale/failed pour after a live refill fault");
        assert.ok(shown.some(r => r.polygon === "pourB"), "displayPours keeps the current pour after a live refill fault");
        assert.ok(shown.includes(artwork), "displayPours keeps ownerless artwork after a live refill fault");
        assert.ok(faultInvalidations > 0, "a failed refill invalidates the document after WaffleFollow records the fault");

        assert.deepEqual(activeView.render(project), {fills: 2, state: "partial"}, "active view paints only current pour + artwork");
        assert.deepEqual(parkedView.render(project), {fills: 2, state: "partial"}, "uninvalidated parked view updates pourCache on refill fault");
        assert.deepEqual(parkedView.render(project, {print: true}), {fills: 2, state: "partial"}, "faulted board under print: true shows only current pours + artwork");

        // Cross-PR (PR 2 + PR 3): a WaffleVariants.apply copy of the faulted live board also hides the stale/failed pour.
        load(["variants"]);
        const vFault = WaffleVariants.create(project, {name: "FaultCheck"});
        const vFaultCopy = WaffleVariants.apply(project, vFault.id);
        const vFaultBrd = vFaultCopy.documents.find(d => d.kind === "pcb");
        const vFaultShown = PP.displayPours(vFaultBrd, defs, {project: vFaultCopy});
        assert.ok(!vFaultShown.some(r => r.polygon === "pourA"), "variant copy hides faulted live board's stale pourA");
        assert.ok(vFaultShown.some(r => r.polygon === "pourB"), "variant copy keeps current pourB");
        assert.ok(vFaultShown.some(r => r.polygon == null), "variant copy keeps ownerless artwork");
        assert.equal(PP.displayState(vFaultBrd, defs, {project: vFaultCopy}), "partial", "variant copy reports partial state during live refill fault");
        WaffleVariants.remove(project, vFault.id);

        // Partial edit touching only pourB while pourA remains dormant in failures(doc):
        // pourB refills cleanly and that refill ran to its end, so the whole-refill fault is over. pourA has a
        // failure of its own: its copper stays out of every view and of the outputs.
        delete globalThis.WaffleLazy;
        H.edit(() => { doc.items.push(via(id(), 32, 12, "SIG")); });
        await settle();
        assert.ok(PP.failures(doc).pourA, "pourA remains failed while untouched");
        assert.equal(WaffleFollow.fault("refill", doc), null, "a refill that ran to its end clears the whole-refill fault");
        assert.ok(WaffleCopper.unverified(doc.pcbDrawing)?.includes("pourA"), "pourA stays unverified");
        assert.deepEqual(PP.outputCopper(doc, defs, {project, solve: false}).pending, ["pourA"], "outputs do not take the copper of pourA");
        for (const [name, v] of [["active", activeView], ["parked", parkedView]]) assert.deepEqual(v.render(project), {fills: 2, state: "partial"}, name + " view still hides pourA");
        assert.equal(PP.displayState(doc, defs), "partial", "displayState remains partial while pourA is still failed");
        assert.ok(!PP.displayPours(doc, defs).some(r => r.polygon === "pourA"), "displayPours continues hiding still-failed pourA");
        assert.ok(PP.displayPours(doc, defs).some(r => r.polygon === "pourB"), "displayPours shows newly refilled pourB");

        // Real edit changing pourA's inputs -> live refill succeeds -> clears WaffleFollow fault automatically.
        H.edit(() => { doc.items.push(via(id(), 12, 14, "SIG")); });
        await settle();
        assert.deepEqual(Object.keys(PP.failures(doc)), [], "successful refill clears pourA failure");
        assert.equal(WaffleFollow.fault("refill", doc), null, "successful live refill clears WaffleFollow refill fault");
        assert.equal(PP.displayState(doc, defs), "source", "displayState returns to source after live refill recovery");
        assert.ok(PP.displayPours(doc, defs).some(r => r.polygon === "pourA"), "recovered pourA is displayed again");
        assert.deepEqual(parkedView.render(project), {fills: 3, state: "source"}, "parked view recovers to source without manual invalidate");

        // Zero-commit in-place Undo back to clean state on the same doc object clears the refill fault
        // and invalidates secondary views via the refill done() hook.
        const cleanItems = JSON.parse(JSON.stringify(doc.items));
        const cleanDrawing = JSON.parse(JSON.stringify(doc.pcbDrawing));
        const cleanStamp = doc.sourcePourSignature;
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("undo boom"))};
        H.edit(() => { doc.items.push(via(id(), 8, 16, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "second live refill fails");
        assert.equal(PP.displayState(doc, defs), "partial");
        delete globalThis.WaffleLazy;
        const revBeforeUndo = recoveryInvalidations;
        H.edit(() => {
          doc.items = cleanItems;
          doc.pcbDrawing = cleanDrawing;
          doc.sourcePourSignature = cleanStamp;
        });
        await settle();
        assert.equal(WaffleFollow.fault("refill", doc), null, "in-place Undo back to clean copper clears WaffleFollow refill fault");
        assert.ok(recoveryInvalidations > revBeforeUndo, "zero-commit recovery invalidates secondary views via done() hook");
        assert.equal(PP.displayState(doc, defs), "source");
        assert.ok(PP.displayPours(doc, defs).some(r => r.polygon === "pourA"), "displayPours restores pourA after Undo recovery");

        // Targeted PP.repour(only: ["pourA"]) clears the fault when no failed pours remain.
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("repour boom"))};
        H.edit(() => { doc.items.push(via(id(), 9, 17, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "third live refill fails");
        delete globalThis.WaffleLazy;
        await PP.repour(doc, defs, {project, only: ["pourA"]}, fn => H.edit(fn), () => {});
        await settle();
        assert.equal(WaffleFollow.fault("refill", doc), null, "PP.repour clearing the failed pour clears WaffleFollow refill fault");
        assert.equal(PP.displayState(doc, defs), "source");
        assert.ok(PP.displayPours(doc, defs).some(r => r.polygon === "pourA"));

        // Direct PP.repourOne / PP.apply() clears WaffleFollow refill fault via the single syncRefillFault owner.
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("one boom"))};
        H.edit(() => { doc.items.push(via(id(), 11, 17, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "fourth live refill fails");
        delete globalThis.WaffleLazy;
        H.edit(() => { PP.repourOne(doc, defs, "pourA", {project}); });
        assert.equal(WaffleFollow.fault("refill", doc), null, "direct PP.repourOne/apply() clears WaffleFollow refill fault");
        assert.equal(PP.displayState(doc, defs), "source");

        PP.live.reset();
      }

      // 2. Per-pour failures(doc) WITHOUT WaffleFollow.fault("refill", doc) hides failed pour in live mode
      //    alone: the others are drawn, during an edit and a drag too, and their tiles follow it.
      {
        const {project, doc} = makeBoard("PerPourFailure", [
          {id: "pourA", net: "GND", box: [2, 2, 18, 22], pourIndex: 0},
          {id: "pourB", net: "VCC", box: [22, 2, 42, 22], pourIndex: 1},
        ], false);
        const H = editor(project, defs);
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.tiles.enable(true); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        PP.tiles.schedule();
        await settle();
        await until(() => PP.tiles.state, "tile sessions ready for per-pour failure test");
        // Commit a single-pour failure result through H.edit + apply() while WaffleFollow has no fault.
        const prevRegions = doc.pcbDrawing.pours.slice();
        const partialResult = {
          regions: prevRegions, only: ["pourA"],
          failed: [{id: "pourA", reason: "budget"}], blocked: [], unverified: ["pourA"],
          stats: {polygons: {pourA: {failed: "budget"}}}
        };
        H.edit(() => {
          doc.items.push(via(id(), 10, 10, "SIG"));
          PP.apply(doc, defs, {project, only: ["pourA"], result: partialResult});
        });
        await settle();
        assert.equal(WaffleFollow.fault("refill", doc), null, "WaffleFollow has no whole-refill fault");
        assert.ok(PP.failures(doc).pourA, "per-pour failure is recorded in failures(doc)");
        assert.equal(PP.displayState(doc, defs), "partial", "hasRefillFault drops out of live fast path for per-pour failures");
        assert.ok(!PP.displayPours(doc, defs).some(r => r.polygon === "pourA"), "per-pour failed pourA is hidden in live mode");
        assert.ok(PP.displayPours(doc, defs).some(r => r.polygon === "pourB"), "healthy pourB stays visible in live mode");
        const shown = () => PP.displayPours(doc, defs, {project}), ids = () => [...new Set(shown().map(r => r.polygon))];
        const watch = async what => { do { assert.deepEqual(ids(), ["pourB"], what); assert.equal(PP.displayState(doc, defs), "partial", what); await wait(1); } while (!settled()); };
        const moved = via(id(), 32, 12, "SIG");
        H.edit(() => { doc.items.push(moved); });
        await watch("an edit under pourB keeps it on view until its refill lands");
        await until(() => PP.tiles.state, "tile sessions beside a failed pour");
        H.setDrag({kind: "move", before: {}}, [moved.id]);
        for (let k = 0; k < 3; k++) {
          assert.equal(PP.tiles.dragVisible(doc), true, "the canvas keeps the pours while an object is dragged");
          moved.x += .5; doc.items[0].x += .1; PP.tiles.schedule([moved.id, doc.items[0].id]);
          await watch("an object dragged under both pours");
        }
        assert.deepEqual(shown().filter(r => r.patch).map(r => r.polygon), ["pourB"], "the tiles of pourB follow the drag, and pourA shows none");
        H.setDrag(null); H.edit(() => {}); await settle();
        assert.deepEqual(ids(), ["pourA", "pourB"], "its own edit fills pourA again");
        PP.live.reset();
      }

      // 2a. A pour that waits for a failed one stays hidden when the failed one alone is filled again.
      {
        const {project, doc} = makeBoard("WaitingPour", [
          {id: "firstP", net: "GND", box: [2, 2, 24, 22], pourIndex: 0},
          {id: "waiting", net: "VCC", box: [10, 2, 34, 22], pourIndex: 1},
          {id: "late", net: "SIG", box: [36, 2, 43, 22], pourIndex: 2},
        ], false);
        const H = editor(project, defs), core = PP._internal.core, {solve} = core, shown = () => [...new Set(PP.displayPours(doc, defs, {project}).map(r => r.polygon))];
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();
        let failing = true;
        core.solve = task => { if (failing) { failing = false; throw Error("no copper"); } return solve(task); };
        try { H.edit(() => { doc.items.push(via(id(), 14, 12, "SIG")); PP.apply(doc, defs, {project}); }); } finally { core.solve = solve; }
        assert.deepEqual([Object.keys(PP.failures(doc)), WaffleCopper.unverified(doc.pcbDrawing), shown()], [["firstP"], ["firstP", "waiting"], ["late"]]);
        // An edit that makes another pour wait for the failed one: it is not drawn from then on, nor during the next edit.
        H.edit(() => { doc.items.find(i => i.id === "late").points = rect(20, 2, 43, 22); });
        await settle();
        assert.deepEqual([Object.keys(PP.failures(doc)), shown()], [["firstP"], []], "the pour that now waits is not drawn");
        H.edit(() => { doc.items.push(via(id(), 40, 26, "SIG")); });
        assert.deepEqual(shown(), [], "nor while a refill that cannot fill it is on its way");
        await settle();
        H.edit(() => PP.apply(doc, defs, {project, only: ["firstP"]}));
        assert.deepEqual([PP.failures(doc), WaffleCopper.unverified(doc.pcbDrawing), shown()], [{}, ["waiting", "late"], ["firstP"]], "the waiting pours are not filled yet, so they are not drawn");
        await settle();
        assert.deepEqual([WaffleCopper.unverified(doc.pcbDrawing) ?? [], shown()], [[], ["firstP", "waiting", "late"]]);
        PP.live.reset();
      }

      // 2c. A whole refill that fails before it could mark what it was to fill: stale copper is hidden all the same.
      {
        const {project, doc} = makeBoard("UnmarkedFault", [
          {id: "pourA", net: "GND", box: [2, 2, 18, 22], pourIndex: 0},
          {id: "pourB", net: "VCC", box: [22, 2, 42, 22], pourIndex: 1},
        ], false);
        const H = editor(project, defs), {derive} = H, shown = () => PP.displayPours(doc, defs, {project}).map(r => r.polygon);
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();
        H.derive = () => { throw Error("no mark is written"); };
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("no engine"))};
        H.edit(() => { doc.items.push(via(id(), 10, 12, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "the refill fails");
        H.derive = derive; delete globalThis.WaffleLazy;
        assert.deepEqual([WaffleCopper.unverified(doc.pcbDrawing) ?? [], shown()], [[], ["pourB"]]);
        H.setDrag({kind: "move", before: {}}, []);
        assert.deepEqual(shown(), ["pourB"], "a drag signs nothing and shows the same");
        H.setDrag(null);
        PP.live.reset();
      }

      // 2b. Partial apply({only}) after a "lost" (service-failed) refill fault must NOT clear WaffleFollow.fault
      //     while other pours remain unverified in WaffleCopper.unverified(doc.pcbDrawing).
      {
        const {project, doc} = makeBoard("LostFaultPartialApply", [
          {id: "pourA", net: "GND", box: [2, 2, 18, 22], pourIndex: 0},
          {id: "pourB", net: "VCC", box: [22, 2, 42, 22], pourIndex: 1},
        ], false);
        const H = editor(project, defs);
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();

        // Trigger a "lost" refill fault (code: "service-failed") so interruptedRefill marks both pours
        // unverified WITHOUT recording them in failures(doc).
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Object.assign(Error("worker lost"), {code: "service-failed"}))};
        H.edit(() => { doc.items.push(via(id(), 10, 12, "SIG"), via(id(), 32, 12, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "lost refill fault recorded");
        delete globalThis.WaffleLazy;
        assert.deepEqual(Object.keys(PP.failures(doc)), [], "lost fault leaves failures(doc) empty");
        assert.ok(WaffleCopper.unverified(doc.pcbDrawing)?.includes("pourA"), "pourA is marked unverified");
        assert.ok(WaffleCopper.unverified(doc.pcbDrawing)?.includes("pourB"), "pourB is marked unverified");

        // Repouring only pourB via apply() must keep WaffleFollow.fault("refill", doc) while pourA is still unverified.
        H.edit(() => { PP.apply(doc, defs, {project, only: ["pourB"]}); });
        assert.ok(WaffleFollow.fault("refill", doc), "partial apply({only}) after lost fault keeps refill fault while unverified pours remain");
        assert.ok(WaffleCopper.unverified(doc.pcbDrawing)?.includes("pourA"), "pourA remains unverified");

        // Repouring the remaining pourA clears unverified and clears WaffleFollow.fault("refill", doc).
        H.edit(() => { PP.apply(doc, defs, {project, only: ["pourA"]}); });
        assert.equal(WaffleFollow.fault("refill", doc), null, "clearing last unverified pour clears lost refill fault");
        PP.live.reset();
      }

      // 3. repourPooled abort/cancel preserves WaffleFollow fault, passes hadFault to WafflePourAnim.begin
      //    (no stale-copper flash), stops animation when applied.blocked is non-empty, and isolates faults across boards.
      {
        const b1 = makeBoard("FaultBoard1", [
          {id: "pourA", net: "GND", box: [2, 2, 18, 22], pourIndex: 0},
          {id: "pourB", net: "VCC", box: [22, 2, 42, 22], pourIndex: 1},
        ], false);
        const b2 = makeBoard("HealthyBoard2", [
          {id: "pourC", net: "GND", box: [2, 2, 38, 22], pourIndex: 0},
        ], false);
        const project = {format: "atrium", name: "MultiBoard", library: [], documents: [b1.doc, b2.doc]};
        let activeDoc = b1.doc;
        const H = editor(project, defs);
        H.doc = () => activeDoc;
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();

        // Fail live refill on b1.doc (pourA becomes failed, pourB stays current).
        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("board1 boom"))};
        H.edit(() => { b1.doc.items.push(via(id(), 10, 12, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", b1.doc) && !PP.live.busy, "board1 refill fails");
        delete globalThis.WaffleLazy;

        // Start repourPooled on b1.doc with a mock pool and WafflePourAnim, then abort before completion.
        const animCalls = [];
        const ac = new AbortController();
        let currentAc = ac, poolRuns = 0;
        const prevAnim = globalThis.WafflePourAnim;
        const prevPool = globalThis.WaffleWorkerPool;
        try {
          globalThis.WafflePourAnim = {
            begin(o) {
              animCalls.push({fn: "begin", hadFault: o.hadFault, faultAtBegin: !!WaffleFollow.fault("refill", b1.doc)});
              return true;
            },
            solving() {}, done() {},
            end(_tok, o) { animCalls.push({fn: "end", committed: o.committed}); },
            active: () => false, stop() {}
          };
          globalThis.WaffleWorkerPool = {
            get: () => ({
              available: true, size: 1, busy: false, stats: () => ({workerMs: 0}),
              run() {
                poolRuns++;
                const p = new Promise((_, rej) => { setTimeout(() => rej(Object.assign(Error("cancelled"), {cancelled: true})), 30); });
                p.cancel = () => {};
                setTimeout(() => currentAc.abort(), 5);
                return p;
              },
              close() {}
            })
          };
          await PP.repour(b1.doc, defs, {project, signal: ac.signal}, fn => H.edit(fn), () => {});
          assert.ok(animCalls.some(c => c.fn === "begin" && c.hadFault === true && c.faultAtBegin === true),
            "repourPooled passes hadFault: true and preserves WaffleFollow fault before WafflePourAnim.begin");
          assert.ok(WaffleFollow.fault("refill", b1.doc), "aborting repourPooled does NOT wipe board1's refill fault");
          assert.equal(PP.displayState(b1.doc, defs), "partial", "board1 remains partial after aborted repourPooled");
          assert.ok(!PP.displayPours(b1.doc, defs).some(r => r.polygon === "pourA"), "failed pourA stays hidden after aborted repourPooled");

          // Cross-board isolation: running repourPooled on b2.doc must enter pool.run() and NOT clear b1.doc's fault.
          activeDoc = b2.doc;
          b2.doc.items.push(via(id(), 10, 12, "SIG"));
          const ac2 = new AbortController();
          currentAc = ac2;
          const runsBeforeB2 = poolRuns;
          await PP.repour(b2.doc, defs, {project, signal: ac2.signal}, fn => H.edit(fn), () => {});
          assert.ok(poolRuns > runsBeforeB2, "repourPooled entered pool.run() for board2");
          assert.ok(WaffleFollow.fault("refill", b1.doc), "repourPooled on board2 never wipes board1's refill fault");

          // Blocked pour in repourPooled (options.only on a pour whose overlapping prerequisite is unverified):
          // committed must be false so stale/blocked copper never flashes during reveal tail.
          const overlap = makeBoard("BlockedOverlap", [
            {id: "firstP", net: "GND", box: [2, 2, 24, 22], pourIndex: 0},
            {id: "secondP", net: "VCC", box: [10, 2, 34, 22], pourIndex: 1},
          ], false);
          overlap.project.documents.push(b1.doc);
          const Hblock = editor(overlap.project, defs);
          Hblock.doc = () => overlap.doc;
          globalThis.WaffleNavHost = Hblock;
          PP.live.reset(); PP.live.setMode("live");
          WaffleFollowHost.attach(Hblock); PP.live.attach(Hblock);
          await settle();
          // Mark firstP unverified so repouring only secondP leaves secondP blocked.
          Hblock.edit(() => {
            overlap.doc.items.push(via(id(), 14, 12, "SIG"));
            WaffleCopper.setUnverified(overlap.doc.pcbDrawing, ["firstP"]);
          });
          const blockEnds = [];
          globalThis.WafflePourAnim = {
            begin: () => true, solving() {}, done() {},
            end(_tok, o) { blockEnds.push(o.committed); },
            active: () => false, stop() {}
          };
          globalThis.WaffleWorkerPool = {
            get: () => ({
              available: true, size: 1, busy: false, stats: () => ({workerMs: 0}),
              run: task => PP.mainSolve(task),
              close() {}
            })
          };
          const blockedRes = await PP.repour(overlap.doc, defs, {project: overlap.project, only: ["secondP"]}, fn => Hblock.edit(fn), () => {});
          assert.ok(blockedRes?.blocked?.includes("secondP"), "secondP is blocked by unverified prerequisite firstP");
          assert.ok(blockEnds.length > 0 && blockEnds.every(c => c === false),
            "repourPooled ends WafflePourAnim with committed: false when applied.blocked is non-empty");
        } finally {
          if (prevAnim === undefined) delete globalThis.WafflePourAnim; else globalThis.WafflePourAnim = prevAnim;
          if (prevPool === undefined) delete globalThis.WaffleWorkerPool; else globalThis.WaffleWorkerPool = prevPool;
        }
        PP.live.reset();
      }

      // 4. Last-polygon Undo clearing fault via refillDue -> syncRefillFault(doc).
      {
        const {project, doc} = makeBoard("LastPolyUndo", [
          {id: "onlyPoly", net: "GND", box: [2, 2, 38, 22], pourIndex: 0},
        ], false);
        const H = editor(project, defs);
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        await settle();

        globalThis.WaffleLazy = {engine: () => () => Promise.reject(Error("last poly boom"))};
        H.edit(() => { doc.items.push(via(id(), 15, 12, "SIG")); });
        await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "last-poly board refill fails");
        delete globalThis.WaffleLazy;

        // Undo removes the last polygon and restores empty pcbDrawing.
        H.edit(() => {
          doc.items = doc.items.filter(i => i.kind !== "polygon");
          doc.pcbDrawing = {annotations: {}, pours: []};
        });
        await settle();
        assert.equal(WaffleFollow.fault("refill", doc), null, "undoing the last polygon clears WaffleFollow refill fault");
        PP.live.reset();
      }

      // 5. All pours stale (no ownerless artwork) + real tile patch + active WafflePourAnim when live refill fails:
      //    failed(d) clears tiles.patches, stops WafflePourAnim, hides stale pours & patches, and recovers cleanly.
      {
        const {project, doc} = makeBoard("FaultAllStale", [
          {id: "pourOnly", net: "GND", box: [2, 2, 38, 22], pourIndex: 0},
        ], false);
        const parkedView = makeView(doc);
        const H = editor(project, defs);
        let faultRedraws = 0, animStops = 0;
        const origRedraw = H.redraw;
        H.redraw = () => { if (WaffleFollow.fault("refill", doc)) faultRedraws++; origRedraw(); };
        globalThis.WaffleNavHost = H;
        PP.live.reset(); PP.tiles.enable(true); PP.live.setMode("live");
        WaffleFollowHost.attach(H); PP.live.attach(H);
        PP.tiles.schedule();
        await settle();
        await until(() => PP.tiles.state, "tile sessions ready");
        assert.deepEqual(parkedView.render(project), {fills: 1, state: "source"}, "all-stale parked view pre-warmed");

        const prevAnim = globalThis.WafflePourAnim;
        let animActive = false;
        globalThis.WafflePourAnim = {active: d => animActive && d === doc, stop() { animActive = false; animStops++; }, display: (_d, l) => l};
        try {
          // Gate the refill engine load until the tile preview has published a real patch, then reject it.
          let rejectEngine;
          globalThis.WaffleLazy = {engine: () => () => new Promise((_, reject) => { rejectEngine = reject; })};
          H.edit(() => { doc.items.push(via(id(), 15, 12, "SIG")); });
          await until(() => !!rejectEngine && PP.tiles.patches.size > 0, "real tile patch shown while refill awaits engine");
          assert.ok(PP.displayPours(doc).some(r => r.patch), "tile patch visible before refill fails");
          // While WafflePourAnim is active on doc, currentTilePreview hides tile patches so they don't punch holes in old copper.
          animActive = true;
          assert.ok(!PP.displayPours(doc).some(r => r.patch), "tile patch hidden while WafflePourAnim is active");
          rejectEngine(Error("worker boom"));
          await until(() => !!WaffleFollow.fault("refill", doc) && !PP.live.busy, "all-stale live refill fails via WaffleFollow");

          assert.equal(animStops, 1, "failed(d) stops active WafflePourAnim for the faulted doc");
          assert.equal(PP.tiles.patches.size, 0, "failed(d) clears unsettled tile patches for the faulted doc");
          assert.equal(PP.displayState(doc, defs), "stale", "displayState reports stale when all pours failed");
          assert.deepEqual(PP.displayPours(doc, defs), [], "displayPours returns [] when all pours are stale after a refill fault");
          assert.ok(!PP.displayPours(doc).some(r => r.patch), "displayPours shows no tile patches while refill is faulted");
          H.setDrag({kind: "move", before: {}}, []);
          assert.deepEqual(PP.displayPours(doc, defs), [], "nor does a drag bring them back");
          H.setDrag(null);
          assert.equal(PP.verifying(doc, defs), false, "verifying is false when all pours failed");
          assert.ok(faultRedraws > 0, "host without invalidateDocument receives redraw after refill fault");
          assert.deepEqual(parkedView.render(project), {fills: 0, state: "stale"}, "uninvalidated canvas paints 0 fills when all pours failed");

          // Recovering via PP.repour clears the fault and does NOT resurrect any cleared tile patch.
          delete globalThis.WaffleLazy;
          await PP.repour(doc, defs, {project}, fn => H.edit(fn), () => {});
          await settle();
          assert.equal(WaffleFollow.fault("refill", doc), null, "PP.repour clears all-stale refill fault");
          assert.equal(PP.tiles.patches.size, 0, "cleared tile patches are not resurrected after fault clears");
          assert.equal(PP.displayState(doc, defs), "source");
          assert.deepEqual(parkedView.render(project), {fills: 1, state: "source"});
        } finally {
          if (prevAnim === undefined) delete globalThis.WafflePourAnim; else globalThis.WafflePourAnim = prevAnim;
        }
        PP.live.reset();
      }
      assert.ok(warnings.length > 0, "injected refill faults reported warnings through console.warn");
    } finally {
      for (const v of views) v.dispose?.();
      if (lazy) globalThis.WaffleLazy = lazy;
      else delete globalThis.WaffleLazy;
    }
  });
}

const engineMode = globalThis.ATRIUM_ENGINE ?? globalThis.process?.env?.ATRIUM_ENGINE;
const tileModules = ["zip", "vectorize", "pcb-text-rich", "pcb-text", "stackup", "rules", "viastack"];
const CASES = {
  incremental: {run: incremental},
  "repour-speculate": {run: speculate, modules:["rules"]},
  "pour-fade-hold": {run: fadeHold, modules:tileModules, engine:true},
  "pour-tiles-live": {run: exactTiles, modules:[...tileModules, "bom", "fab-outputs"], engine:true},
  "pour-refill-starts": {run: refillStarts, modules:tileModules, engine:true},
  "pour-waits": {run: waits, modules:tileModules, engine:true},
  "pour-tiles-cap": {run: tileCap, modules:tileModules, engine:true},
  "pour-refill-fault": {run: refillFaultDisplay, modules:[...tileModules, "copper", "pour-paint", "canvas"]},
  "repour-pooled": {run: pooled, modules:tileModules, engine:true},
  "pour-task-lifetime": {run: taskLifetime, modules:["copper"]},
  "pour-idle-solve": {run: idleSolve, modules:[...tileModules, "worker-pool", "drc-findings", "checks"], engine:true}
};

async function run(cases = Object.keys(CASES)) {
  const mocked = ["WaffleCanvasFast", "WaffleMotion", "WaffleNavHost", "WafflePower", "WaffleWorkerPool", "WaffleFollow", "requestAnimationFrame"];
  for (const name of cases) {
    assert.ok(Object.hasOwn(CASES, name), "Unknown live pour case: " + name);
    const {run, modules = [], engine} = CASES[name];
    load(modules);
    if (engine && engineMode !== "js") {
      try { require("../../app/engine-core.js"); } catch { /* Optional WebAssembly engine. */ }
    }
    const original = mocked.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    const savedPowerSlot = globalThis.WaffleKernelHost?.get?.("power") ?? null;
    try {
      await run();
      console.log("live-pours: " + name + " passed");
    } finally {
      PP.live.reset();
      PP.tiles.enable(true);
      PP.tiles.setPref("live");
      PP.speculation.reset();
      PP.speculation.setMode(null);
      PP.reuse.journal(null);
      PP.reuse.clear();
      mocked.forEach((key, i) => {
        if (original[i]) Object.defineProperty(globalThis, key, original[i]);
        else delete globalThis[key];
      });
      globalThis.WaffleKernelHost?.provide?.("power", savedPowerSlot);
    }
  }
}

module.exports = run;
if (require.main === module) {
  const selected = process.argv.slice(2);
  require("../support/async-suite.cjs")(() => run(selected.length ? selected : undefined));
}
