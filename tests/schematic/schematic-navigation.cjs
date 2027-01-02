"use strict";
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/kernel/model/hierarchy.js");
require("../../app/kernel/model/counterparts.js");
require("../../app/shell/workbench/nav-common.js");
require("../../app/shell/navigation/crossprobe.js");
require("../../app/packages/onboarding-compat/altium-keys.js");
require("../../app/kernel/transactions/undo-store.js");

const A = Waffle, X = WaffleCounterparts, XP = WaffleCrossProbe, K = WaffleAltiumKeys, U = WaffleUndoStore, J = WaffleJournal;
const full = A.connectivity, mapDefs = lib => new Map(lib.map(d => [d.id, d]));
function sheet(id) {
  return {id, kind:"schematic", name:id, items:[
    {id:id+"j", kind:"junction", x:4.00002, y:0},
    {id:id+"mid", kind:"junction", x:2, y:0},
    {id:id+"w", kind:"wire", points:[[0,0],[4,0]]},
    {id:id+"p", kind:"part", def:"gate", ref:"U"+id, x:0, y:0, unit:1},
    {id:id+"n", kind:"netlabel", text:"SIGNAL", x:0, y:0},
    {id:id+"child", kind:"sheetsymbol", name:"Child", sheet:"B", x:2, y:-1, w:2, h:3,
      entries:[{name:"IN", side:"left", offset:1}]}
  ]};
}
const a = sheet("A"), b = sheet("B");
const board = {id:"pcb", kind:"pcb", name:"Board", items:[{id:"track", kind:"track", net:"SIGNAL", points:[[0,0],[4,0]]}],
  pcbDrawing:{pours:[{polygon:"pour", net:"SIGNAL", data:"a"}]}};
let project = {documents:[a,b,board], library:[{id:"gate", symbol:{parts:2, shapes:[],
  pins:[{part:1, number:"1", x:4, y:0}, {part:2, number:"2", x:8, y:0}]}}]};
let defs = mapDefs(project.library), rev = 0, highlight = "SIGNAL", active = a, drag = null;
const history = [], future = [], listeners = new Map(), renderers = [], builds = [];
const host = {project:() => project, doc:() => active, drag:() => drag, defs:() => defs, revision:() => rev, highlight:() => highlight,
  on(name, f) {if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(f);},
  registerAction() {}, addRenderer(f) {renderers.push(f);}};
WaffleKernelHost.provide("editor", host); XP.attach(host); K.attach(host);
const renderMask = renderers.at(-1);
U.mark(project);
A.connectivity = (doc, ds) => {if (project.documents.includes(doc)) builds.push(doc.id); return full(doc, ds);};
function changed() {
  rev++;
  for (const f of listeners.get("change") || []) f();
}
function edit(fn, pending = false) {
  const s = U.mark(project);
  fn(); U.checkpoint(history, future, s);
  if (pending) J.touch(project); else J.record(project);
  changed();
}
function go(n) {
  assert.ok(U.jump(history, future, U.mark(project), n));
  project = J.root(); J.record(project); changed();
}
function expectBuilds(ids, fn) {
  const pos = builds.length;
  fn();
  assert.deepEqual(builds.slice(pos), ids);
}
// The original mask joins a junction only at a vertex of a highlighted wire,
// including vertices equal after grid rounding. Preserve the fills' drawing order.
function referenceMask(d, ds, graph, net) {
  const fills = [], points = [];
  const onNet = w => w.kind === "wire" && graph.byWire.get(w.id) === net;
  for (const i of d.items) {
    if (onNet(i)) points.push(i.points);
    else if (i.kind === "part") {
      for (const pin of A.pins(i, ds.get(i.def), "schematic"))
        if (graph.byPin.get(i.id+"/"+pin.number) === net) fills.push({circle:[...pin.at, 1.1]});
    } else if ((i.kind === "netlabel" || WaffleSchObjects.KINDS.has(i.kind)) && i.text === net) {
      const r = WaffleNavCommon.itemBox(d, ds, i);
      if (r) fills.push({rect:[r[0]-.6, r[1]-.6, r[2]+.6, r[3]+.6]});
    } else if (i.kind === "junction" && d.items.some(w => onNet(w) && w.points.some(p => A.same(p, [i.x,i.y])))) {
      fills.push({circle:[i.x,i.y,1]});
    }
  }
  return {fills, strokes:points.length ? [[.6,points]] : []};
}
function check(doc) {
  const copy = A.clone(doc), ds = mapDefs(A.clone(project.library)), wanted = full(copy, ds);
  assert.deepEqual(X.schematicNets(doc, defs, {revisionHost: host}), wanted, doc.name + " matches a new full solve");
  for (const {name} of wanted.nets) {
    const expectedItems = copy.items.filter(i => (i.kind === "wire" && wanted.byWire.get(i.id) === name) ||
      (i.kind === "netlabel" && i.text === name)).map(i => i.id);
    assert.deepEqual(X.netObjects(doc, defs, name, undefined, undefined, {revisionHost: host}).ids, expectedItems);
    assert.deepEqual(K.maskShapes(doc, defs, name), referenceMask(copy, ds, wanted, name));
  }
}

expectBuilds(["A","B"], () => {check(a); check(b);});
const original = X.schematicNets(a, defs);
assert.equal(X.pinNet(a, defs, a.items[3], "1"), "SIGNAL");
expectBuilds([], () => {
  edit(() => {board.items[0].points[1][0] += 1;});
  check(a); check(b);
  assert.equal(X.schematicNets(a, defs), original);
  board.pcbDrawing.pours[0].data = "b";
  J.touch(project); changed(); J.sync();
  check(a); check(b);
});
const label = a.items[4], wire = a.items[2], symbol = a.items[5];
const edits = [
  () => {label.text = "CLOCK";},
  () => {wire.points[1] = [3,2];},
  () => {a.items.push({id:"new",kind:"wire",points:[[3,2],[4,0]]});},
  () => {a.items.splice(a.items.indexOf(label), 1);},
  () => {a.sourceName = "Top.SchDoc";},
  () => {symbol.entries[0].offset = 2; symbol.sheet = "C";},
  () => {a.items[3].unit = 2;},
  () => {wire.id = "renamed-wire";}
];
for (const fn of edits) {
  expectBuilds([], () => edit(fn)); // no edit listener walks or rebuilds a closed sheet
  expectBuilds(["A"], () => {check(b); check(a);});
}
for (const n of [-1,-1,1,1]) expectBuilds(["A"], () => {go(n); check(b); check(a);});

// A pending edit gets a full answer immediately and leaves recording to idle.
// When the store later commits a changed definition, even the same host revision
// and same defs Map must observe the new pin array.
edit(() => {project.library[0].symbol.pins.splice(0, 1, {part:1, number:"new", x:4, y:0});}, true);
expectBuilds(["B"], () => check(b));
assert.equal(J.unrecorded(), true);
assert.equal(X.pinNet(b, defs, b.items[3], "new"), "SIGNAL");
J.sync();
expectBuilds(["A","B"], () => {check(a); check(b);});
project.library[0].symbol.pins[0].x = 20;
J.record(project); // even without a new paint/edit revision
expectBuilds(["B","A"], () => {check(b); check(a);});
assert.equal(X.pinNet(b, defs, b.items[3], "new"), "");

edit(() => {a.items = a.items.slice().reverse();});
expectBuilds(["A"], () => {check(a); check(b);});
edit(() => {project.documents.push(sheet("C"));});
expectBuilds(["B","A"], () => {check(b); check(a);}); // journal gap
active = project.documents[3];
drag = {before:U.mark(project)};
active.items[4].x = 50;
assert.notEqual(X.netOf(active, defs, active.items[2]), "SIGNAL");
active.items[4].x = 0;
U.rollback(drag.before); drag = null;
assert.equal(X.netOf(active, defs, active.items[2]), "SIGNAL", "a first lookup mid-drag cannot survive cancellation");
active = a;

// Exercise the actual overlay renderer and count Path2D allocations. Reuse its
// world-space paths on board edits; rebuild after a local change even at equal length.
let paths = 0;
globalThis.Path2D = class {constructor() {paths++;} arc() {} rect() {} moveTo() {} lineTo() {}};
const noop = () => {};
globalThis.document = {createElement:() => ({getContext:() => ({setTransform:noop, clearRect:noop, fillRect:noop, fill:noop, stroke:noop})})};
const ctx = {canvas:{width:80,height:60}, getTransform:() => ({a:1,b:0,c:0,d:1,e:0,f:0}),
  save:noop, restore:noop, setTransform:noop, drawImage:noop};
const paint = () => renderMask(b, {active:false}).overlay(ctx, {scale:1});
paint(); const initialPaths = paths; assert.ok(initialPaths >= 2);
expectBuilds([], () => {edit(() => {board.items[0].net = "OTHER";}); paint();});
assert.equal(paths, initialPaths, "same schematic mask reuses its paths after a board edit");
expectBuilds(["B"], () => {edit(() => {b.items[2].points[1][0] += .5;}); paint();});
assert.ok(paths > initialPaths);
highlight = "";
assert.equal(renderMask(b, {active:false}), null, "no highlight does not query the graph");
delete globalThis.Path2D; delete globalThis.document;

const oldProject = project;
project = A.clone(project); defs = mapDefs(project.library);
project.documents[1].items[4].text = "REPLACEMENT";
J.record(project); changed();
expectBuilds(["B"], () => check(project.documents[1]));
assert.equal(X.netOf(project.documents[1], defs, project.documents[1].items[2]), "REPLACEMENT");
assert.notEqual(X.schematicNets(oldProject.documents[1], defs), X.schematicNets(project.documents[1], defs));
const preview = mapDefs([{id:"gate", symbol:{pins:[{number:"preview", x:0, y:0}]}}]);
const placed = project.documents[1].items[3];
assert.equal(X.pinNet(project.documents[1], preview, placed, "preview"), "REPLACEMENT");
preview.get("gate").symbol.pins[0].x = 20;
assert.equal(X.pinNet(project.documents[1], preview, placed, "preview"), "", "a preview library is outside the editor journal");

// Ports, power ports and off-sheet connectors resolve to their net across netOf, targetAt, resolve, mirror and highlightHit.
{
  const S = WaffleSchObjects;
  const sch = {id:"sch-net", kind:"schematic", name:"NetSources", items:[
    S.make("port", [0, 0], {text:"PORT_SIG", io:"input"}),
    S.make("power", [10, 0], {text:"VCC_3V3", style:"bar"}),
    S.make("offsheet", [20, 0], {text:"OFF_CLK", io:"output"}),
    S.make("port", [30, 0], {text:"D[0..7]", io:"bidirectional"}),
    {id:"p-empty", kind:"power", x:40, y:0, text:""},
  ]};
  sch.items[0].id = "p-port";
  sch.items[1].id = "p-power";
  sch.items[2].id = "p-off";
  sch.items[3].id = "p-bus";
  const pcb = {id:"pcb-net", kind:"pcb", name:"BoardNet", items:[
    {id:"t-port", kind:"track", net:"PORT_SIG", layer:"Top", width:.2, points:[[0,0],[5,0]]},
    {id:"v-power", kind:"via", net:"VCC_3V3", x:2, y:2, diameter:.6, drill:.3, layer:"Multi"},
    {id:"p-off-pad", kind:"pad", net:"OFF_CLK", x:4, y:4, w:1, h:1, layer:"Top"},
  ]};
  const netProj = {documents:[sch, pcb], library:[]};
  const ndefs = new Map();
  for (const [id, expected] of [["p-port", "PORT_SIG"], ["p-power", "VCC_3V3"], ["p-off", "OFF_CLK"]]) {
    const item = sch.items.find(i => i.id === id);
    assert.equal(X.netOf(sch, ndefs, item), expected);
    assert.deepEqual(X.targetAt(sch, ndefs, item, null), {kind:"net", net:expected, docId:sch.id});
    assert.deepEqual(X.targetForSelection(sch, ndefs, [id]), {kind:"net", net:expected, docId:sch.id});
    const res = X.resolve(netProj, ndefs, sch.id, X.targetAt(sch, ndefs, item, null));
    assert.equal(res.docId, pcb.id);
    assert.equal(res.net, expected);
    assert.equal(res.ids.length, 1);
  }
  assert.deepEqual(X.mirror(netProj, ndefs, sch.id, ["p-port", "p-power", "p-off"], pcb.id).sort(),
    ["p-off-pad", "t-port", "v-power"]);
  assert.equal(X.netOf(sch, ndefs, sch.items[3]), "", "bus port is not treated as a scalar net");
  assert.equal(X.netOf(sch, ndefs, sch.items[4]), "", "unnamed power port has no net");
  let litNet = "", infoMsg = "";
  const prevHost = {
    project:() => netProj, doc:() => sch, currentId:() => sch.id, defs:() => ndefs, drag:() => null, revision:() => 0, highlight:() => litNet,
    setHighlight:n => {litNet = n;}, clearHighlight:() => {const had = !!litNet; litNet = ""; return had;},
    info:m => {infoMsg = m;}, on() {}, registerAction() {}, addRenderer() {}
  };
  XP.attach(prevHost);
  assert.equal(XP.highlightHit({doc:sch, item:sch.items[1]}), true);
  assert.equal(litNet, "VCC_3V3");
  assert.match(infoMsg, /VCC_3V3/);
  XP.attach(host);
}

// Multi-channel part cross-probe and cross-select without hierarchy/multichannel loaded, plus underscore/number edge cases.
{
  const symDef = {id:"res", name:"R", symbol:{pins:[{number:"1", x:-2, y:0}, {number:"2", x:2, y:0}], shapes:[]},
    footprint:{pads:[{number:"1", x:-1, y:0, w:1, h:1}, {number:"2", x:1, y:0, w:1, h:1}], shapes:[]}};
  const sch = {id:"mc-sch", kind:"schematic", name:"Channel", items:[
    {id:"sr1", kind:"part", def:"res", ref:"R1", link:"link-r1", x:0, y:0},
    {id:"sr2", kind:"part", def:"res", ref:"R2", x:10, y:0},
    {id:"supwr", kind:"part", def:"res", ref:"U_PWR1", x:20, y:0},
    {id:"sr1u", kind:"part", def:"res", ref:"R_1", x:30, y:0},
    {id:"sr12", kind:"part", def:"res", ref:"R1_2", x:40, y:0},
    {id:"such1", kind:"part", def:"res", ref:"U_CH1", x:50, y:0},
    {id:"w1", kind:"wire", points:[[-2,0],[-6,0]]},
    {id:"nl1", kind:"netlabel", text:"VIN", x:-6, y:0},
  ]};
  const pcb = {id:"mc-pcb", kind:"pcb", name:"Board", items:[
    {id:"pr1-c1", kind:"part", def:"res", ref:"R1_CH1", link:"link-r1@inst1", x:0, y:0, pinNets:{"1":"VIN_CH1"}},
    {id:"pr1-c2", kind:"part", def:"res", ref:"R1_CH2", link:"link-r1@inst2", x:10, y:0, pinNets:{"1":"VIN_CH2"}},
    {id:"pr2-c1", kind:"part", def:"res", ref:"R2_CH1", x:20, y:0},
    {id:"pr2-c2", kind:"part", def:"res", ref:"R2_CH2", x:30, y:0},
    {id:"pupwr-c1", kind:"part", def:"res", ref:"U_PWR1_CH1", x:40, y:0},
    {id:"pupwr2", kind:"part", def:"res", ref:"U_PWR2", x:50, y:0},
    {id:"pr2u", kind:"part", def:"res", ref:"R_2", x:60, y:0},
    {id:"pr1base", kind:"part", def:"res", ref:"R1_ONLY", x:70, y:0},
    {id:"psuch2", kind:"part", def:"res", ref:"U_CH2", x:80, y:0},
  ]};
  const mcProj = {documents:[sch, pcb], library:[symDef]};
  const mdefs = mapDefs(mcProj.library);

  // Linked channel parts: both directions + cross-select mirror.
  assert.deepEqual(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[0], null)).ids, ["pr1-c1"]);
  assert.deepEqual(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items[1], null)).ids, ["sr1"]);
  assert.deepEqual(X.mirror(mcProj, mdefs, sch.id, ["sr1"], pcb.id).sort(), ["pr1-c1", "pr1-c2"]);
  assert.deepEqual(X.mirror(mcProj, mdefs, pcb.id, ["pr1-c2"], sch.id), ["sr1"]);
  // Pin cross-probe from PCB channel part back to schematic.
  const pinHit = X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items[1], [9, 0]));
  assert.deepEqual(pinHit.ids, ["sr1"]);
  assert.equal(pinHit.label, "R1-1");
  assert.equal(pinHit.net, "VIN");

  // Unlinked channel parts: both directions + cross-select mirror.
  assert.deepEqual(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[1], null)).ids, ["pr2-c1"]);
  assert.deepEqual(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items[3], null)).ids, ["sr2"]);
  assert.deepEqual(X.mirror(mcProj, mdefs, sch.id, ["sr2"], pcb.id).sort(), ["pr2-c1", "pr2-c2"]);
  assert.deepEqual(X.mirror(mcProj, mdefs, pcb.id, ["pr2-c2"], sch.id), ["sr2"]);

  // Regular parts with underscores/numbers in ref: U_PWR1 matches U_PWR1_CH1, NOT U_PWR2; R_1 does NOT match R_2; U_CH1 does NOT match U_CH2.
  assert.deepEqual(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[2], null)).ids, ["pupwr-c1"]);
  assert.deepEqual(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items[4], null)).ids, ["supwr"]);
  assert.equal(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[3], null)), null);
  assert.equal(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[4], null)), null);
  assert.equal(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items[5], null)), null);
  assert.deepEqual(X.mirror(mcProj, mdefs, sch.id, ["sr1u", "sr12", "such1"], pcb.id), []);

  // Room-named channel suffix (e.g. AMP_L) works when channel room is present, while plain rooms without channel do not strip.
  pcb.rooms = [{id:"rm1", name:"AMP_L", channel:"c1", points:[[0,0],[1,0],[1,1]]}, {id:"rm2", name:"ONLY", sheet:"other", points:[[0,0],[1,0],[1,1]]}];
  pcb.items.push({id:"pr-amp", kind:"part", def:"res", ref:"R2_AMP_L", x:90, y:0});
  assert.deepEqual(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items.at(-1), null)).ids, ["sr2"]);
  assert.equal(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items[7], null)), null, "plain non-channel room name is not treated as a channel suffix");

  // Mismatched non-empty links still fall back to ref matching; exact @instanceId match in mirror stops after byExactLink.
  sch.items.push({id:"sr-conf", kind:"part", def:"res", ref:"R99", link:"link-a", x:60, y:0});
  pcb.items.push({id:"pr-conf", kind:"part", def:"res", ref:"R99", link:"link-b", x:100, y:0});
  assert.deepEqual(X.resolve(mcProj, mdefs, sch.id, X.targetAt(sch, mdefs, sch.items.at(-1), null)).ids, ["pr-conf"]);
  assert.deepEqual(X.resolve(mcProj, mdefs, pcb.id, X.targetAt(pcb, mdefs, pcb.items.at(-1), null)).ids, ["sr-conf"]);
  assert.deepEqual(X.mirror(mcProj, mdefs, pcb.id, ["pr1-c2"], pcb.id), []); // same doc is no-op
  const otherBoard = {id:"mc-pcb-2", kind:"pcb", name:"Board2", items:[
    {id:"p2-c1", kind:"part", def:"res", ref:"R1_CH1", link:"link-r1@inst1", x:0, y:0},
    {id:"p2-c2", kind:"part", def:"res", ref:"R1_CH2", link:"link-r1@inst2", x:10, y:0},
  ]};
  assert.deepEqual(X.mirror({documents:[pcb, otherBoard], library:[symDef]}, mdefs, pcb.id, ["pr1-c2"], otherBoard.id), ["p2-c2"]);

  // Bus labels are excluded from scalar netObjects while i.net fallback still resolves.
  sch.items.push(
    {id:"bus-lbl", kind:"netlabel", text:"D[0..7]", x:70, y:0},
    {id:"net-fallback", kind:"netlabel", text:"", net:"ALT_NET", x:80, y:0}
  );
  assert.deepEqual(X.netObjects(sch, mdefs, "D[0..7]").ids, []);
  assert.deepEqual(X.netObjects(sch, mdefs, "ALT_NET").ids, ["net-fallback"]);
}

A.connectivity = full; U.reset(); WaffleKernelHost.provide("editor", null);
console.log("PASS schematic navigation: per-sheet graph and mask reuse, fresh solve parity, undo/redo, library pins and journal gaps");
