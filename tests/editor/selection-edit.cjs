"use strict";
const assert=require("node:assert/strict");
const {setup}=require("../integration/integration.cjs");
async function run(){
  const {window,document,folders}=await setup({demo:false});
  const canvas=document.getElementById("canvas"),status=()=>document.getElementById("status").textContent;
  const action=name=>{const button=document.querySelector('[data-action="'+name+'"]');assert.ok(button&&!button.disabled,name);button.click();};
  async function until(test,msg){const end=Date.now()+4000;while(!test()){if(Date.now()>end)throw Error(msg+" · "+status());await new Promise(done=>setTimeout(done,5));}}
  const save=folders.save;
  const project=Waffle.project("Placement QA",WaffleParts.catalogue),[sheet,board]=project.documents;
  for(const [id,x] of [["Q1",10],["Q2",20],["Q3",30]])board.items.push({kind:"part",def:"std-r",id,link:"linked-"+id,ref:id,value:"10 kΩ",x,y:10,angle:0,pinNets:{"1":"GND"}});
  board.outline=[[0,0],[40,0],[40,30],[0,30]];project.documents=[board,sheet];
  await folders.openModel(project,"Selection.waffle");
  const coord=WaffleNavHost.view();
  function send(type,p,extra={}){
    const [clientX,clientY]=coord.worldToScreen(p),e=new window.Event(type,{bubbles:true,cancelable:true});
    Object.assign(e,{button:0,pointerId:1,clientX,clientY,...extra});canvas.dispatchEvent(e);
  }
  function click(p,shiftKey=false){send("pointerdown",p,{shiftKey});send("pointerup",p,{shiftKey});}
  function docOf(project){return project.documents.find(d=>d.id===board.id);}
  function count(n){assert.ok(document.querySelector("#inspector").textContent.includes(n+" objects selected"));}
  send("pointerdown",[6,7]);send("pointermove",[23,13]);send("pointerup",[23,13]);count(2);
  send("pointerdown",[10,10]);send("pointermove",[12,13]);send("pointerup",[12,13]);
  let moved=docOf(await save());assert.deepEqual(moved.items.map(i=>[i.x,i.y]),[[12,13],[22,13],[30,10]]);
  action("undo");assert.deepEqual(docOf(await save()).items,board.items);
  click([30,10],true);count(3);click([30,10],true);count(2);
  action("duplicate");click([10,20]);
  const added=docOf(await save()).items;assert.equal(added.length,5);assert.deepEqual(added.slice(3).map(i=>i.ref),["Q4","Q5"]);
  assert.deepEqual(added.slice(3).map(i=>[i.x,i.y]),[[10,20],[20,20]]);assert.equal(new Set(added.map(i=>i.id)).size,5);
  assert.deepEqual(added[3].pinNets,added[0].pinNets);assert.notEqual(added[3].link,added[0].link);
  action("delete");assert.equal(docOf(await save()).items.length,3);action("undo");count(2);
  let system=null;WaffleHost.writeSelection=async packet=>{system=packet;return true;};WaffleHost.readSelection=async()=>system;
  action("cut");await until(()=>status().includes("cut"),"cut");
  assert.equal(docOf(await save()).items.length,3);
  action("paste");await until(()=>status().startsWith("Click to place"),"paste");click([10,16]);
  const restored=docOf(await save());assert.deepEqual(restored.items.slice(3).map(i=>[i.id,i.ref,i.link]),added.slice(3).map(i=>[i.id,i.ref,i.link]));
  action("measure");click([2,2]);click([5,6]);
  assert.match(status(),/^Board distance 5 mm \(196\.85 mil\)\s+Δx 3 mm\s+Δy 4 mm$/);
  assert.deepEqual(docOf(await save()),restored);
  await WaffleNavHost.selectDocument(sheet.id);action("measure");assert.equal(status(),"Click the first measurement point.");
  const curves=Waffle.project("Arc properties",[]),arcBoard=curves.documents[1];
  curves.documents=[arcBoard,curves.documents[0]];arcBoard.outline=board.outline;
  const arc={kind:"arc",c:[12,12],r:4,start:0,end:90,ccw:true};
  arcBoard.items.push({id:"arc",kind:"track",layer:"Top",width:.4,net:"",arc,points:Waffle.arcProjection(arc)});
  const legacy={id:"legacy",kind:"graphic",layer:"Top",width:.25,arc:true,points:[[24,12],[25,11],[26,12]]};
  arcBoard.items.push(legacy);
  await folders.openModel(curves,"Curves.waffle");
  coord.fit(arcBoard,new Map());click([16,12]);
  const property=name=>[...document.querySelectorAll(".ui-prop-row")].find(label=>label.textContent.startsWith(name))?.querySelector("input,select");
  await until(()=>property("Radius"),"arc properties");
  const change=(label,v)=>{const input=property(label);assert.ok(input,label);input.value=v;input.dispatchEvent(new window.Event("change",{bubbles:true}));};
  change("Radius","5mm");change("Direction","cw");change("Centre X","14mm");
  const edited=(await save()).documents[0].items[0];
  assert.deepEqual(edited.arc,{...arc,c:[14,12],r:5,ccw:false});assert.ok(Waffle.pathArc(edited));
  action("undo");assert.deepEqual((await save()).documents[0].items[0].arc.c,[12,12]);
  click([25,11]);
  assert.deepEqual((await save()).documents[0].items[1],legacy,"inspecting a legacy arc keeps its saved vertices");
  change("Radius","2mm");
  const converted=(await save()).documents[0].items[1];
  assert.ok(Waffle.pathArc(converted));assert.equal(converted.arc.r,2);
  action("undo");assert.deepEqual((await save()).documents[0].items[1],legacy);

  // Cold-start WaffleWireEdit lazy-load races:
  // 1) split-wire/junction uses a single pending click token (second click supersedes first; Escape cancels; stale reject ignored).
  // 2) wireSegment clears "Loading…" on resolve, guards reject by current(), and beginStickyMove returns false when aborted.
  {
    const realWE = await WaffleLazy.need("WaffleWireEdit");
    const realLazy = globalThis.WaffleLazy;
    const wireProj = Waffle.project("Cold Wire", []), wireSheet = wireProj.documents[0], wireSheet2 = Waffle.sheet("schematic", "Sheet2");
    wireSheet.items.push({id: "w1", kind: "wire", points: [[0, 0], [40, 0]]});
    wireProj.documents.push(wireSheet2);
    await folders.openModel(wireProj, "ColdWire.waffle");
    coord.fit(wireSheet, new Map());
    const deferred = () => { let resolve, reject; const p = new Promise((res, rej) => { resolve = res; reject = rej; }); return {p, resolve, reject}; };
    const stubNeed = p => { globalThis.WaffleLazy = {...realLazy, need: name => name === "WaffleWireEdit" ? p : realLazy.need(name)}; };
    const keyEsc = () => { const e = new window.Event("keydown", {bubbles: true, cancelable: true}); Object.assign(e, {key: "Escape", code: "Escape"}); canvas.dispatchEvent(e); };
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    try {
      // 1a. Double-click while loading splits only at the second click (not both).
      let d = deferred();
      action("split-wire");
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      click([10, 0]);
      assert.equal(status(), "Loading…");
      click([30, 0]);
      globalThis.WaffleWireEdit = realWE;
      d.resolve(realWE);
      await flush();
      const splitWires = WaffleNavHost.doc().items.filter(i => i.kind === "wire");
      assert.equal(splitWires.length, 2, "only the latest click split the wire");
      const splitXs = splitWires.flatMap(w => w.points.map(pt => Math.round(pt[0])));
      assert.ok(splitXs.includes(30) && !splitXs.includes(10), "wire split at second click (30), not first (10): " + splitXs);
      WaffleNavHost.act("undo");

      // 1b. Escape cancels pending click before resolve AND clears "Loading…" back to "Ready".
      d = deferred();
      action("split-wire");
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      click([20, 0]);
      assert.equal(status(), "Loading…");
      keyEsc();
      assert.equal(status(), "Ready", "Escape cleared Loading… immediately via dropWirePlaceWait");
      globalThis.WaffleWireEdit = realWE;
      d.resolve(realWE);
      await flush();
      assert.equal(WaffleNavHost.doc().items.filter(i => i.kind === "wire").length, 1, "Escape cancelled pending cold-start click");

      // 1b2. Stale resolve (revision changed while loading) clears "Loading…" back to "Ready".
      d = deferred();
      action("split-wire");
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      click([20, 0]);
      assert.equal(status(), "Loading…");
      WaffleNavHost.edit(() => { WaffleNavHost.doc().notes.push({id: "n1", text: "bump"}); }, "Bump");
      assert.equal(status(), "Loading…");
      globalThis.WaffleWireEdit = realWE;
      d.resolve(realWE);
      await flush();
      assert.equal(status(), "Ready", "stale cold-start click resolve cleared Loading… back to Ready");
      WaffleNavHost.act("undo");

      // 1c. Reject after Escape/document switch must not clobber status.
      d = deferred();
      action("split-wire");
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      click([20, 0]);
      keyEsc();
      const statusBeforeReject = status();
      d.reject(Error("wire-edit failed"));
      await flush();
      assert.equal(status(), statusBeforeReject, "cancelled cold-start reject did not clobber status");

      // 2a. beginStickyMove on an unloaded wire returns false, sets "Loading…", then clears to "Ready" on resolve.
      d = deferred();
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      const wire = WaffleNavHost.doc().items.find(i => i.id === "w1");
      WaffleNavHost.select([wire.id], wire.id);
      assert.equal(WaffleNavHost.beginStickyMove(wire, [15, 0], {detach: false}), false, "beginStickyMove returns false when wireSegment aborts");
      assert.equal(status(), "Loading…");
      globalThis.WaffleWireEdit = realWE;
      d.resolve(realWE);
      await flush();
      assert.equal(status(), "Ready", "wireSegment cleared Loading… back to Ready on resolve");

      // 2b. wireSegment reject after switching documents does not clobber status.
      d = deferred();
      delete globalThis.WaffleWireEdit;
      stubNeed(d.p);
      assert.equal(WaffleNavHost.beginStickyMove(wire, [15, 0], {detach: false}), false);
      await WaffleNavHost.selectDocument(wireSheet2.id);
      const statusOnSheet2 = status();
      d.reject(Error("wire-edit segment failed"));
      await flush();
      assert.equal(status(), statusOnSheet2, "stale wireSegment reject did not clobber new document's status");
      assert.notEqual(status(), "wire-edit segment failed");

      // 2c. beginStickyMove returns true when WaffleWireEdit is loaded.
      await WaffleNavHost.selectDocument(wireSheet.id);
      globalThis.WaffleWireEdit = realWE;
      WaffleNavHost.select([wire.id], wire.id);
      assert.equal(WaffleNavHost.beginStickyMove(wire, [15, 0], {detach: false}), true, "beginStickyMove returns true when drag starts");
      keyEsc();
    } finally {
      globalThis.WaffleWireEdit = realWE;
      globalThis.WaffleLazy = realLazy;
    }

    // 3. Cold-start PCB route: useRouter requires WaffleRouteFeel and route-mode guards routeArm (no ReferenceError on Shift+Space).
    const realRouter = globalThis.WaffleRouter, realRouteFeel = globalThis.WaffleRouteFeel;
    const routeProj = Waffle.project("Cold Route", []), routeBoard = routeProj.documents[1];
    routeProj.documents = [routeBoard, routeProj.documents[0]];
    routeBoard.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    await folders.openModel(routeProj, "ColdRoute.waffle");
    try {
      // 3a. WaffleRouter loaded while WaffleRouteFeel is still undefined: route-mode (Shift+Space) must NOT throw ReferenceError.
      globalThis.WaffleRouter = realRouter || {corners: ["45", "90"], modes: ["walkaround"], cornerNames: {"45": "45°", "90": "90°"}, modeNames: {walkaround: "Walkaround"}, world() {}};
      delete globalThis.WaffleRouteFeel;
      globalThis.WaffleLazy = {...realLazy, has: name => name === "WaffleRouter" ? true : realLazy.has(name)};
      action("route");
      assert.doesNotThrow(() => WaffleNavHost.executeKey("route-mode"), "route-mode does not throw when WaffleRouteFeel is not yet loaded");
      keyEsc();
      // 3b. While routeArm is loading (WaffleLazy.has("WaffleRouter") is false), route-mode preserves "Loading…" and does not fall through.
      delete globalThis.WaffleRouter;
      delete globalThis.WaffleRouteFeel;
      const dr = deferred();
      globalThis.WaffleLazy = {...realLazy, has: name => name === "WaffleRouter" ? false : realLazy.has(name), need: name => name === "WaffleRouter" ? dr.p : realLazy.need(name)};
      action("route");
      assert.equal(status(), "Loading…");
      WaffleNavHost.executeKey("route-mode");
      assert.equal(status(), "Loading…", "route-mode while routeArm is active keeps Loading…");
      keyEsc();
      assert.equal(status(), "Ready", "Escape drops routeArm and clears Loading…");
      dr.resolve();
      await flush();
    } finally {
      globalThis.WaffleLazy = realLazy;
      if (realRouter !== undefined) globalThis.WaffleRouter = realRouter; else delete globalThis.WaffleRouter;
      if (realRouteFeel !== undefined) globalThis.WaffleRouteFeel = realRouteFeel; else delete globalThis.WaffleRouteFeel;
    }
  }
  console.log("PASS marquee / shift selection, group drag, undo, duplicate, cut and paste identities, and a 3–4–5 board measurement with no project edits.");
}
require("../support/async-suite.cjs")(run);
