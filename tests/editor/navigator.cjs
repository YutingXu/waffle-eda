"use strict";
// node tests/editor/navigator.cjs [--dom /path/to/linkedom.mjs]
const assert=require("node:assert/strict");
const path=require("node:path");
const {pathToFileURL}=require("node:url");


// Navigator panel model (navigator-panel.js): compiled sheets, components, nets with pins, ports.
function panelModel(){
  for(const m of ["model","parts","sch-objects","hierarchy","navigator-panel"])require(require("../support/app-source-paths.cjs").appFile(m+".js"));
  require("../pcb/dense-board.js");
  const N=WaffleNavigatorPanel,p=WaffleParts.example(),defs=new Map(p.library.map(d=>[d.id,d])),cache=new Map();
  const m=N.model(p,defs,cache);
  assert.deepEqual(m.sheets.map(s=>s.label),p.documents.map(d=>d.name));
  assert.equal(m.parts.length,p.documents[0].items.filter(i=>i.kind==="part").length,"schematic components");
  const gnd=m.nets.find(n=>n.name==="GND");
  assert.ok(gnd&&gnd.pins.length>=2,"compiled net with pins");
  assert.ok(gnd.pins.every(x=>/^[A-Z]+\d+-\w+$/.test(x.label)));
  let rows=N.flatten(m);
  assert.deepEqual(rows.filter(r=>r.type==="group").map(r=>r.label),["Sheets","Components","Nets / buses","Ports"]);
  rows=N.flatten(m,{expanded:new Set(["n:GND"])});
  assert.equal(rows.filter(r=>r.type==="pin").length,gnd.pins.length,"expanded net lists its pins");
  rows=N.flatten(m,{query:"u1"});
  assert.ok(rows.some(r=>r.type==="part"&&r.label==="U1"));
  assert.ok(rows.filter(r=>r.type==="pin").every(r=>/u1/i.test(r.label+r.detail)),"search reaches pins");
  assert.ok(!rows.some(r=>r.type==="group"&&r.label==="Sheets"),"empty groups drop out while searching");
  rows=N.flatten(m,{collapsed:new Set(["parts"])});
  assert.ok(!rows.some(r=>r.type==="part"));
  // Same items: cached rows are reused; an edit to one document rebuilds only that document.
  const before=cache.get(p.documents[1].id);N.model(p,defs,cache);assert.equal(cache.get(p.documents[1].id),before);
  p.documents[0].items.push({id:"extra",kind:"part",def:"std-r",x:0,y:0,ref:"R99",value:"1k"});
  const m2=N.model(p,defs,cache);assert.equal(cache.get(p.documents[1].id),before);assert.ok(m2.parts.some(x=>x.label==="R99"));
  // 25k-object board, board-only project: build then search well under a frame budget.
  const {d,defs:dd}=makeWaffleBenchmarkBoard(160),bp={name:"b",library:[...dd.values()],documents:[d]};
  let t=Date.now();const bm=N.model(bp,dd,new Map());const build=Date.now()-t;
  assert.equal(bm.parts.length,d.items.filter(i=>i.kind==="part").length);
  t=Date.now();for(let k=0;k<20;k++)N.flatten(bm,{query:"r1"+k});const search=(Date.now()-t)/20;
  assert.ok(build<1500&&search<50,"25k board model "+build+" ms, search "+search+" ms");
  console.log("PASS navigator panel model: 25k board build "+build+" ms, search "+search.toFixed(1)+" ms per keystroke");
}
panelModel();

function panelCompilation(){
  require("../../app/kernel/transactions/undo-store.js");
  const A=Waffle,N=WaffleNavigatorPanel,H=WaffleHierarchy,U=WaffleUndoStore, J = WaffleJournal;
  const p=A.project("Navigator test",[A.clone(WaffleParts.catalogue.find(d=>d.id==="std-r"))]);
  const [top]=p.documents,child=A.sheet("schematic","Sensor"),[def]=p.library;
  const part={id:"sensor-r",kind:"part",def:def.id,ref:"R1",value:"10k",x:0,y:0};
  const pin=A.pins(part,def,"schematic")[0];
  const port=WaffleSchObjects.make("port",pin.at,{text:"SENSE",io:"output"});
  const symbol=WaffleSchObjects.make("sheetsymbol",[40,0],{name:"Sensor",sheet:child.id,
    entries:[{id:"sense",name:"SENSE",side:"left",offset:5.08,io:"output"}]});
  top.items.push(symbol);child.items.push(part,port);p.documents.push(child);
  p.erc={scope:"hierarchical"};
  const cache=new Map(),defs=new Map([[def.id,def]]),history=[],future=[];
  const compile=H.compileCached;
  let compiles=0;
  H.compileCached=(...args)=>{compiles++;return compile(...args);};
  function verify(expected,change){
    const at=compiles,model=N.model(p,defs,cache,J);
    assert.equal(compiles-at,expected,change);
    assert.deepEqual(model,N.model(p,defs),change+" matches fresh compile");
    return model;
  }
  function edit(fn){const before=U.mark(p);fn();U.checkpoint(history,future,before);J.record(p);}
  const jump=direction=>U.jump(history,future,U.mark(p),direction);
  const component=model=>model.parts.find(row=>row.id===part.id);
  try {
    J.record(p);
    const first=verify(1,"first open");
    assert.ok(first.nets.find(net=>net.name==="SENSE").pins.some(row=>row.partId===part.id));
    edit(()=>{part.value="Revised sensor";part.comment="Review";});
    assert.equal(component(verify(0,"comment edit")).detail,"Revised sensor · Sensor");
    jump(-1);
    assert.equal(component(verify(0,"comment undo")).detail,"10k · Sensor");
    jump(1);
    assert.equal(component(verify(0,"comment redo")).detail,"Revised sensor · Sensor");
    edit(()=>{p.parameters={...p.parameters,Revision:"B"};});
    edit(()=>{p.parameters.Revision="C";});
    verify(0,"project parameter edits");

    // Mixed edits, structural changes, library pins and compiler settings still rebuild.
    edit(()=>{part.value="Renumbered sensor";part.ref="R2";});
    assert.ok(verify(1,"comment and designator").nets.some(net=>net.pins.some(row=>row.label==="R2-1")));
    edit(()=>{port.text="SENSE_OUT";});
    assert.ok(verify(1,"port rename").nets.some(net=>net.name==="SENSE_OUT"));
    jump(-1);verify(1,"port undo");
    jump(1);verify(1,"port redo");
    edit(()=>{def.symbol.pins[0].name="Input sense";});
    assert.ok(verify(1,"library pin rename").nets.some(net=>net.pins.some(row=>row.detail.startsWith("Input sense"))));
    edit(()=>{child.name="Signal chain";});
    assert.equal(component(verify(1,"sheet rename")).detail,"Renumbered sensor · Signal chain");
    edit(()=>{symbol.entries[0].name="SENSE_OUT";});
    verify(1,"sheet entry name");
    edit(()=>{symbol.repeat={name:"CH",from:1,to:2};});
    assert.ok(verify(1,"hierarchy repeat").sheets.some(row=>row.detail==="Sheet ×2"));
    edit(()=>{p.erc.scope="flat";});
    verify(1,"project net-identifier scope");
    edit(()=>{child.items.splice(0,1,{...part,value:"Replacement"});});
    assert.equal(component(verify(1,"item replaced under the same ID")).detail,"Replacement · Signal chain");
    edit(()=>{p.documents.pop();});
    verify(1,"sheet removed");
    jump(-1);verify(1,"sheet removal undone");

    child.items[0].value="Pending sensor";J.touch(p);
    assert.equal(component(verify(1,"unrecorded edit")).detail,"Pending sensor · Signal chain");
    J.record(p);verify(1,"journal caught up");
    console.log("PASS Navigator reuses compiled nets for comments, undo and redo with fresh-build parity");
  } finally {H.compileCached=compile;U.reset();}
}
panelCompilation();

function sharedHierarchyWork() {
  for (const name of ["multichannel", "erc"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
  const A=Waffle, N=WaffleNavigatorPanel, H=WaffleHierarchy, U=WaffleUndoStore, J = WaffleJournal, E=WaffleERC;
  const p=WaffleParts.example(), [main]=p.documents, child=A.sheet("schematic", "Child");
  const wire={kind:"wire", id:"child-wire", points:[[0,0],[12,0]]};
  const label={kind:"netlabel", id:"child-label", text:"TEST", x:0, y:0};
  child.items.push(wire, label);
  main.items.push(WaffleSchObjects.make("sheetsymbol", [55,0], {name:"Child", sheet:child.id}));
  p.documents.push(child);
  const defs=new Map(p.library.map(def=>[def.id,def])), navCache=new Map(), ercCache=new WeakMap();
  const near=A.nearSegment, decorate=WaffleMultichannel.decorate;
  let segments=0, instances=0;
  A.nearSegment=(...args)=>{segments++;return near(...args);};
  WaffleMultichannel.decorate=(...args)=>{instances++;return decorate(...args);};
  try {
    J.record(p);
    const erc=E.run(p,{cache:ercCache});
    assert.ok(segments>0);
    assert.equal(instances,1,"cold ERC and hierarchy compile share one instance traversal");
    instances=segments=0;
    const first=N.model(p,defs,navCache,J);
    assert.deepEqual([segments,instances],[0,0],"opening Navigator reuses the committed ERC topology and instances");
    assert.equal(N.model(p,defs,navCache,J).nets,first.nets);
    assert.deepEqual([segments,instances],[0,0],"unchanged refresh does not walk the hierarchy again");
    const before=U.mark(p), history=[], future=[];
    wire.points=[[0,0],[8,0]];U.checkpoint(history,future,before);J.record(p,{doc:child,items:[wire]});
    const changed=E.run(p,{cache:ercCache});
    assert.notEqual(changed.hierarchy,erc.hierarchy);
    instances=segments=0;
    const next=N.model(p,defs,navCache,J);
    assert.notEqual(next.nets,first.nets);
    assert.deepEqual([segments,instances],[0,0],"Navigator reuses the new topology without rebuilding the untouched sheet");
    assert.equal(H.compileCached(p,{defs}),changed.hierarchy);
    const rename = text => {
      const before=U.mark(p);
      label.text=text;U.checkpoint(history,future,before);J.record(p,{doc:child,items:[label]});
      return N.model(p,defs,navCache,J);
    };
    const workerCache=new Map(), viewArgs={query:"",expanded:[],collapsed:[],schematicsReady:true};
    const workerBefore=N.workerView(p,defs,changed.hierarchy,viewArgs,workerCache,1);
    const childRows=navCache.get(child.id).rows, renamed=rename("TEST_OUT");
    assert.equal(renamed.parts,next.parts,"changing a net name reuses the sorted component rows");
    assert.equal(navCache.get(child.id).rows,childRows,"renaming an ordinary net label leaves the document rows alone");
    assert.deepEqual(renamed,N.model(p,defs),"net-label rename agrees with a fresh model");
    assert.ok(N.flatten(renamed,{query:"TEST_OUT"}).some(row=>row.type==="net" && row.label==="TEST_OUT"));
    const workerAfter=N.workerView(p,defs,H.compileCached(p,{defs}),viewArgs,workerCache,2);
    assert.equal(workerAfter.rows.find(row=>row.type==="part").entry,workerBefore.rows.find(row=>row.type==="part").entry,
      "a new worker generation reuses the sorted component entries");
    assert.ok(workerAfter.rows.some(row=>row.type==="net" && row.label==="TEST_OUT"),"worker generation publishes the new net name");
    assert.ok(rename("DATA[0..3]").buses.some(row=>row.name==="DATA[0..3]"),"typing a bus range adds a Navigator row");
    assert.ok(!rename("DATA").buses.some(row=>row.name==="DATA[0..3]"),"removing the range clears the bus row");
  } finally {A.nearSegment=near;WaffleMultichannel.decorate=decorate;U.reset();}
}
sharedHierarchyWork();

function multichannelPinCounterpart() {
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const name of ["rooms", "nav-common", "counterparts", "crossprobe"]) require(appFile(name + ".js"));
  const A = Waffle, N = WaffleNavigatorPanel, H = WaffleHierarchy, M = WaffleMultichannel, CP = WaffleCounterparts;
  const p = WaffleParts.example(), child = p.documents[0], board = p.documents[1];
  const top = A.sheet("schematic", "Top"); p.documents.unshift(top);
  top.items.push(WaffleSchObjects.make("sheetsymbol", [40, 0], {name:"Repeat(CH,1,4)", sheet:child.id}));
  const defs = new Map(p.library.map(d => [d.id, d]));
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const r1Ch1 = board.items.find(i => i.kind === "part" && i.ref === "R1_CH1");
  const r1Ch3 = board.items.find(i => i.kind === "part" && i.ref === "R1_CH3");
  // Place R1_CH3 far away from R1_CH1 so the split camera assertion distinguishes them cleanly.
  r1Ch3.x = r1Ch1.x + 200; r1Ch3.y = r1Ch1.y + 150;
  const ch3Inst = H.instances(p).instances.find(i => i.doc === child && i.suffix === "_CH3");
  assert.ok(ch3Inst);

  const makeNode = (tag = "div") => {
    const listeners = new Map(), attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(), style: {}, dataset: {}, children: [], hidden: false,
      parentElement: null, textContent: "", className: "", id: "", value: "", scrollTop: 0, clientHeight: 2000,
      get childElementCount() { return this.children.length; },
      get lastElementChild() { return this.children[this.children.length - 1] || null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      classList: {
        toggle() {}, add() {}, remove() {}
      },
      append(...kids) {
        for (const k of kids) {
          if (k && typeof k === "object") { k.parentElement = node; node.children.push(k); }
        }
      },
      remove() {
        if (!node.parentElement) return;
        const list = node.parentElement.children;
        const idx = list.indexOf(node);
        if (idx >= 0) list.splice(idx, 1);
        node.parentElement = null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      closest(sel) {
        let cur = node;
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        while (cur) {
          if (cls && String(cur.className).split(/\s+/).includes(cls)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      focus() {}
    };
    return node;
  };
  const navRoot = makeNode("aside");
  const prevDoc = globalThis.document, prevQuery = globalThis.WaffleQueryView, prevPreview = globalThis.WaffleConnectionPreview;
  const prevResolve = CP.resolve;
  const resolvedTargets = [];
  let otherCam = {cx:0, cy:0, scale:1};
  const otherPane = {
    active: false, docId: board.id, canvas: {clientWidth:800, clientHeight:600},
    view: {camera: () => ({...otherCam}), restoreCamera(c) { otherCam = {...c}; }}
  };
  const activePane = {active: true, docId: child.id, canvas: {clientWidth:800, clientHeight:600}, view: {camera: () => ({cx:0, cy:0, scale:1}), restoreCamera() {}}};
  let curDoc = child;
  globalThis.document = {
    body: makeNode("body"),
    getElementById: id => id === "navigator" ? navRoot : null,
    createElement: tag => makeNode(tag),
    createElementNS: (_, tag) => makeNode(tag),
    querySelectorAll: () => []
  };
  globalThis.WaffleQueryView = {applyIds() {}, clear() {}};
  globalThis.WaffleConnectionPreview = {activateInstance() {}};
  CP.resolve = (proj, ds, fromId, target) => { resolvedTargets.push(target); return prevResolve(proj, ds, fromId, target); };
  try {
    N.attach({
      project: () => p, defs: () => defs, doc: () => curDoc, currentId: () => curDoc.id,
      docById: id => p.documents.find(d => d.id === id),
      selectDocument(id) { curDoc = p.documents.find(d => d.id === id); },
      panes: () => [activePane, otherPane],
      showInOther: id => id === board.id,
      setHighlight() {}, highlight: () => "", zoomTo() {}, invalidate() {},
      registerAction() {}, info() {}, canvas: () => null, focusMoved: () => false, on() {}
    });
    N.toggle(true);
    const rows = N.rows();
    const vinIdx = rows.findIndex(r => r.type === "net" && r.name === "VIN_CH3");
    assert.ok(vinIdx >= 0);
    const inner = navRoot.children[0].children[2].children[0];
    const rowEl = inner.children[vinIdx];
    const twisty = rowEl.children[0];
    inner.dispatch("click", {target: twisty});
    const pinIdx = N.rows().findIndex(r => r.type === "pin" && r.label === "R1_CH3-1");
    assert.ok(pinIdx >= 0);
    const pinEl = inner.children[pinIdx];
    inner.dispatch("click", {target: pinEl});
    assert.equal(resolvedTargets.length, 1);
    assert.equal(resolvedTargets[0].instanceId, ch3Inst.id, "Navigator passes pin row instanceId to counterpart()");
    const pad3 = A.pins(r1Ch3, defs.get(r1Ch3.def), "pcb")[0];
    assert.ok(Math.hypot(otherCam.cx - pad3.at[0], otherCam.cy - pad3.at[1]) < 1, "split board pane centers on CH3 pad, not CH1");
  } finally {
    CP.resolve = prevResolve;
    N.toggle(false);
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevQuery === undefined) delete globalThis.WaffleQueryView; else globalThis.WaffleQueryView = prevQuery;
    if (prevPreview === undefined) delete globalThis.WaffleConnectionPreview; else globalThis.WaffleConnectionPreview = prevPreview;
    // Reset module-scoped panel state so panelEdits (when linkedom is installed) gets a fresh panel.
    delete require.cache[require.resolve(appFile("navigator-panel.js"))];
    require(appFile("navigator-panel.js"));
  }
  console.log("PASS Navigator pin probe passes instanceId to counterpart() for multichannel split pan");
}
multichannelPinCounterpart();

async function panelEdits(parseHTML) {
  const {window,document}=parseHTML('<html><body><aside id="navigator"></aside></body></html>');
  for(const module of ["annotate","undo-store","nav-common"])require(require("../support/app-source-paths.cjs").appFile(module+".js"));
  require("../support/follow.cjs").page({runs: true});
  const N=WaffleNavigatorPanel,U=WaffleUndoStore, J = WaffleJournal,p=WaffleParts.example(),[main]=p.documents;
  const hidden=Waffle.sheet("schematic","Hidden sheet"),part=main.items.find(i=>i.ref==="R1");
  part.value="Review sensor AA";
  const other={...part,id:"hidden-part",link:"hidden-link",ref:"R?",value:"Review sensor AB"};
  hidden.items.push(other);p.documents.push(hidden);
  const defs=new Map(p.library.map(d=>[d.id,d])),history=[],future=[],events=new Map();
  let picked,reads=0;
  globalThis.document=document;
  globalThis.WaffleQueryView={applyIds(docId,ids){picked=[docId,ids];}};
  N.attach({project:()=>p,currentId:()=>main.id,defs:()=>{reads++;return defs;},docById:id=>p.documents.find(d=>d.id===id),
    registerAction(){},info(){},canvas:()=>null,focusMoved:()=>false,on:(name,callback)=>events.set(name,callback)});
  const edit=(fn,commit=true)=>{
    const before=U.mark(p,{current:main.id});fn();U.checkpoint(history,future,before);
    if(commit)J.record(p);else J.touch(p);
    events.get("change")();
  };
  const snapshot=rows=>rows.map(({entry,_k,...row})=>row);
  try {
    J.record(p);N.toggle(true);
    const search=document.querySelector('.navp-tools input');
    const expectFresh=async()=>{
      const expected=snapshot(N.flatten(N.model(p,defs),{query:search.value})), deadline=performance.now()+2000;
      while(JSON.stringify(snapshot(N.rows()))!==JSON.stringify(expected)&&performance.now()<deadline)await new Promise(requestAnimationFrame);
      assert.deepEqual(snapshot(N.rows()),expected);
    };
    search.value="review sensor AA";search.oninput();
    assert.ok(N.rows().some(r=>r.entry?.id===part.id) && !N.rows().some(r=>r.entry?.id===other.id), "typing filters the tree in the input event");
    assert.equal(document.querySelectorAll(".navp-row").length,N.rows().length,"only current matches are mounted for a small result");
    await expectFresh();
    search.value="review sensor AB";search.oninput();
    const enter=new window.Event("keydown",{bubbles:true,cancelable:true});enter.key="Enter";
    search.onkeydown(enter);
    assert.deepEqual(picked,[hidden.id,[other.id]],"Enter uses the newly pasted query");
    edit(()=>{other.value="Changed sensor";});
    picked=null;search.onkeydown(enter);
    assert.equal(picked,null,"Enter sees a pending model change before the scheduled refresh");
    edit(()=>{other.value="Review sensor AB";});

    search.value="";search.oninput();
    const group = N.rows().findIndex(r=>r.group==="parts");
    document.querySelector(`.navp-row[data-index="${group}"]`).dispatchEvent(new window.Event("click",{bubbles:true}));
    search.value="review sensor";search.oninput();search.value="";search.oninput();
    assert.ok(!N.rows().some(r=>r.type==="part"), "clearing a query preserves collapsed groups");
    document.querySelector(`.navp-row[data-index="${group}"]`).dispatchEvent(new window.Event("click",{bubbles:true}));
    assert.ok(N.rows().some(r=>r.entry?.id===other.id));

    search.value="review sensor";search.oninput();await expectFresh();
    const index=N.rows().findIndex(r=>r.entry?.id===other.id);
    document.querySelector(`.navp-row[data-index="${index}"]`).dispatchEvent(new window.Event("click",{bubbles:true}));
    assert.deepEqual(picked,[hidden.id,[other.id]]);

    // Annotate updates an unopened sheet in place while the main sheet stays active.
    edit(()=>WaffleAnnotate.apply(p,WaffleAnnotate.plan(p)));
    await expectFresh();
    assert.notEqual(other.ref,"R?");
    const active=document.querySelector("#navp-active");
    assert.equal(N.rows()[+active.dataset.index].entry.id,other.id,"the active Navigator row survives renumbering");

    N.toggle(false);
    const at=reads;
    edit(()=>{part.value="Review sensor revised AA";other.value="Review sensor revised AB";},false);
    assert.equal(reads,at,"edits with Navigator closed do not read the model");
    N.toggle(true);await expectFresh();
    for(let i=0;i<2;i++){
      U.jump(history,future,U.mark(p,{current:main.id}),-1);events.get("change")();
      await expectFresh();
    }
    assert.equal(other.ref,"R?");assert.equal(other.value,"Review sensor AB");
    const loaded=Waffle.sheet("schematic","Hydrated sheet");
    loaded.items.push({...part,id:"hydrated-part",value:"Review sensor late"});
    U.reconcile(p,()=>p.documents.push(loaded),{structureChanged:true});
    events.get("document")();
    await expectFresh();
    assert.ok(N.rows().some(r=>r.entry?.id==="hydrated-part"),"navigation sees an idle-loaded sheet");
    console.log("PASS Navigator refreshes queried rows for hidden-sheet annotation, closed-panel edits and undo");
  } finally {
    N.toggle(false);U.reset();delete globalThis.document;delete globalThis.WaffleQueryView;
  }
}

async function run(){
  const flag=process.argv.indexOf("--dom");
  const moduleName=flag<0?"linkedom":pathToFileURL(path.resolve(process.argv[flag+1])).href;
  let parseHTML;try{({parseHTML}=await import(moduleName));}catch{console.log("SKIP virtual list DOM test: linkedom is not installed");return;}
  const {window,document}=parseHTML('<body><div class="pane-scroll"><div id="parts"></div></div></body>');
  const list=document.querySelector("#parts"),scroller=list.parentElement;
  scroller.scrollTop=0;
  Object.defineProperty(scroller,"clientHeight",{value:620});
  scroller.getBoundingClientRect=()=>({top:15,height:620});
  list.getBoundingClientRect=()=>({top:15+140-scroller.scrollTop,height:parseInt(list.style.height)||620});
  global.requestAnimationFrame=cb=>setTimeout(cb,0);
  require("../../app/shell/navigation/navigator.js");
  let lastPick;
  const view=WaffleNavigator.create(list,(id,activate)=>{lastPick=[id,activate];view.select(id);});
  const parts=Array.from({length:20000},(_,i)=>{const n=(i*7919)%20000+1;return {id:"r"+n,kind:"part",ref:"R"+n,value:"1 kΩ"};});
  const board={id:"board",items:parts},defs=new Map();
  const start=performance.now();
  assert.equal(view.refresh(board,defs,null),20000);
  const firstPaint=performance.now()-start;
  const initial=[...list.querySelectorAll("button")];
  assert(initial.length<=96 && initial.length>=10,"visible rows only");
  assert.equal(initial[0].dataset.part,"r1","numeric ordering");
  const selectionStart=performance.now();
  for(let i=0;i<5000;i++)view.select("r"+(i%15+1));
  const selectionTime=performance.now()-selectionStart;
  assert.deepEqual([...list.querySelectorAll("button")],initial,"selection updates the existing rows in place");
  assert.equal(list.querySelectorAll('[aria-selected="true"]').length,1);

  function key(k){const e=new window.Event("keydown",{bubbles:true,cancelable:true});e.key=k;list.dispatchEvent(e);}
  key("End");
  assert.deepEqual(lastPick,["r20000",false]);
  const end=list.querySelector('[data-part="r20000"]');
  assert.equal(end.getAttribute("aria-posinset"),"20000");assert.equal(end.getAttribute("aria-setsize"),"20000");
  assert.equal(end.getAttribute("aria-selected"),"true");assert.equal(list.getAttribute("aria-activedescendant"),end.id);
  key("ArrowUp");assert.deepEqual(lastPick,["r19999",false]);
  key("Enter");assert.deepEqual(lastPick,["r19999",true]);
  key("PageUp");assert.deepEqual(lastPick,["r19980",false]);
  key("Home");assert.deepEqual(lastPick,["r1",false]);
  scroller.scrollTop=140+31*12345;
  scroller.dispatchEvent(new window.Event("scroll"));await new Promise(requestAnimationFrame);
  assert.ok(list.querySelector('[data-part="r12346"]'));assert.ok(list.querySelectorAll("button").length<=96);
  const savedScroll=scroller.scrollTop;
  const small={id:"small",items:parts.slice(-7)};
  assert.equal(view.refresh(small,defs,null),7);
  assert.equal(list.querySelectorAll("button").length,7);assert.equal(scroller.scrollTop,0);
  view.refresh(board,defs,null);assert.equal(scroller.scrollTop,savedScroll);
  view.refresh({id:"empty",items:[]},defs,null);assert.equal(list.querySelectorAll("button").length,0);assert.match(list.textContent,/No components/);
  console.log("PASS virtual navigator: 20,000 components, "+initial.length+" initial mounted rows; initial DOM model "+firstPaint.toFixed(2)+" ms; 5,000 selection updates "+selectionTime.toFixed(2)+" ms; preserved node identity, keyboard navigation and per-document scroll.");
  await panelEdits(parseHTML);
}
require("../support/async-suite.cjs")(run);
