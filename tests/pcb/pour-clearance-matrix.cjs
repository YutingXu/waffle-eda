"use strict";
// Polygon pours read the Clearance rule's object-kind matrix (Polygon row: track-poly, via-poly,
// smd-poly, th-poly, ...). Boards without Polygon cells pour and fingerprint exactly as before, so
// their pours stay current; a board whose Polygon cells change the effective clearance goes stale.
// Also: stored (imported) fill adoption, and repouring one pour (WafflePolygonPour.repourOne).
const assert = require("node:assert/strict");
for (const m of ["model", "spatial", "pcb-appearance", "pcb-pours", "query", "stackup", "viastack", "polygon-pour", "rules", "connectivity", "drc-pours", "pour-manager"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
if (!globalThis.performance) globalThis.performance = require("node:perf_hooks").performance;
const PP = WafflePolygonPour, RU = WaffleRules;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
let nid = 0; const id = () => "o" + (++nid);
const via = (x, y, net) => ({id:id(), kind:"via", x, y, diameter:.6, drill:.3, layer:"Multi", net});
const track = (pts, net, width = .25) => ({id:id(), kind:"track", points:pts, width, layer:"Top", net});
function pip(x, y, r) {let ins = false; const n = r.length >> 1; for (let i = 0, j = n - 1; i < n; j = i++) {const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) ins = !ins;} return ins;}
const copperAt = (x, y, regs) => regs.some(g => {const rs = PP.rings(g); return pip(x, y, rs[0]) && !rs.slice(1).some(h => pip(x, y, h));});
// A rule set (version 2) with one Clearance rule: gap .2, optional matrix cells.
function rules(objects) {
  const set = RU.migrate(RU.defaults());
  const c = set.list.find(r => r.type === "clearance"); c.gap = .2;
  if (objects) c.objects = objects; else delete c.objects;
  return set;
}
function board(objects) {
  const p = PP.make(rect(0, 0, 40, 30), {net:"GND", layer:"Top"});
  const items = [via(5, 5, "GND"), track([[10, 15], [30, 15]], "SIG"), via(20, 25, "SIG"), p];
  return {doc:{id:"b", kind:"pcb", items, outline:rect(0, 0, 40, 30), rules:rules(objects)}, p};
}

// 1. No Polygon cells: same copper as the legacy single value; signature unchanged by matrix support.
{
  const a = board(null), b = board({"track-smd":.3});
  const ra = PP.pour(a.doc, null, a.p, {}), rb = PP.pour(b.doc, null, b.p, {});
  // The track edge is at y 15.125; the pour starts .2 beyond it.
  assert.ok(copperAt(20, 15.125 + .25, ra) && !copperAt(20, 15.125 + .15, ra), "single value .2 from the track");
  assert.ok(copperAt(20, 15.125 + .25, rb), "a cell without Polygon leaves the pour unchanged");
  // Fingerprints: the cell-free rules hash as before (no polygon-cells token).
  const before = PP.polygonSignatures(b.doc, null);
  b.doc.rules.list.find(r => r.type === "clearance").objects = {"track-smd":.31};
  assert.notEqual(PP.polygonSignatures(b.doc, null)[b.p.id], before[b.p.id], "rules still enter the fingerprint");
}
function scopedBoard(source){
  const {doc,p}=board(), trace=doc.items.find(i=>i.kind==="track");
  const base=doc.rules.list.find(r=>r.type==="clearance");
  base.priority=2;
  doc.rules.list.unshift({...base,id:"guarded-track",priority:1,gap:1,
    scope:WaffleDesignQueryRecord.create(source),
    scope2:WaffleDesignQueryRecord.create("polygon")});
  const project=Waffle.project("Query clearance",[]);project.documents=[doc];project.rules=doc.rules;delete doc.rules;
  return {doc,p,trace,project};
}
// A rule can depend on an editable field that is not itself a copper dimension.
{
  const {doc,p,project,trace}=scopedBoard('track where comment = "guard"');
  const other=PP.make(rect(1,1,8,8),{id:"bottom-guard",net:"GND",layer:"Bottom",removeDeadCopper:false});
  doc.items.push(other);
  PP.apply(doc,null,{project});
  const {nativeRoundTrip}=require("../support/native-cad.cjs"),saved=nativeRoundTrip(project);
  const reopened=saved.documents[0],edited=reopened.items.find(i=>i.id===trace.id),opts={project:saved};
  assert.ok(WaffleUUID.isV7(saved.rules.list.find(r=>r.type==="clearance"&&r.priority===1).id));
  assert.equal(reopened.pcbDrawing.pourSignatures,undefined);
  const before=PP.outputCopper(reopened,null,{...opts,solve:false});
  assert.equal(before.state,"current");
  assert.ok(copperAt(20,15.8,before.regions.filter(r=>r.layer==="Top")));
  edited.comment="guard";
  assert.deepEqual(PP.stale(reopened,null,opts),[p.id],"only the top zone reads the changed gap");
  const out=PP.outputCopper(reopened,null,opts);
  assert.deepEqual(out.filled,[p.id]);
  assert.ok(!copperAt(20,15.8,out.regions.filter(r=>r.layer==="Top")),"manufacturing clears the full millimetre");
  assert.deepEqual(out.regions.filter(r=>r.layer==="Bottom"),before.regions.filter(r=>r.layer==="Bottom"));
  delete edited.comment;
  assert.deepEqual(PP.stale(reopened,null,opts),[],"restoring the rule operand restores the original copper");
  trace.comment="guard";
  const staleSaved=nativeRoundTrip(project), pending=PP.outputCopper(staleSaved.documents[0],null,{project:staleSaved,solve:false});
  assert.equal(pending.state,"pending","assigning rule IDs preserves stale copper evidence");
  assert.deepEqual(pending.pending,[p.id]);
}
// A change made between source translation and adoption cannot certify old artwork.
{
  const {doc,p,project,trace}=scopedBoard('track where comment = "guard"'),defs=new Map(),opts={project};
  doc.pcbDrawing={annotations:{},sourceFill:true,pours:PP.pour(doc,defs,p,opts).map(r=>({...r,source:"altium",links:[]}))};
  try{
    globalThis.WafflePolygonPour=undefined;
    WafflePCBPours.storeSignature(doc,defs,project);
    assert.match(doc.sourcePourSignature,/^[0-9a-f]{16}$/);
    assert.equal(WafflePCBPours.matchesSignature(doc,defs,project),false,"the file reader alone cannot certify a physical query");
  }finally{globalThis.WafflePolygonPour=PP;}
  assert.equal(WafflePCBPours.matchesSignature(doc,defs,project),false,"an unstamped physical decision cannot be adopted later");
  WafflePCBPours.storeSignature(doc,defs,project);
  assert.ok(WafflePCBPours.matchesSignature(doc,defs,project));
  trace.comment="guard";
  assert.equal(WafflePCBPours.matchesSignature(doc,defs,project),false);
  const out=PP.outputCopper(doc,defs,opts);
  assert.deepEqual(out.filled,[p.id]);
  assert.ok(!copperAt(20,15.8,out.regions));
  delete trace.comment;
  assert.equal(PP.outputCopper(doc,defs,opts).state,"current","restoring the original input accepts the verified source artwork");
  assert.ok(WafflePCBPours.matchesSignature(doc,defs,project),"the adopted board retains its regular artwork stamp");
}
// A live editor journal owns the actual board, while fabrication calculates on a copy.
{
  const {doc,p,project}=scopedBoard("track near origin of U3 within 16 mm"),defs=new Map(),opts={project};
  const anchor={id:"external-anchor",kind:"part",ref:"U3",x:60,y:15,angle:0};doc.items.push(anchor);
  require("../../app/kernel/transactions/undo-store.js");const U=WaffleUndoStore, J = WaffleJournal;
  U.reset();J.touch(project);J.sync(project);
  PP.apply(doc,defs,opts);
  assert.ok(copperAt(20,15.8,doc.pcbDrawing.pours));
  anchor.x=45;J.touch(project);J.sync(project);
  assert.deepEqual(PP.stale(doc,defs,opts),[p.id]);
  const fresh=PP.pour(doc,defs,p,opts),out=PP.outputCopper(doc,defs,opts);
  assert.ok(!copperAt(20,15.8,fresh));assert.deepEqual(out.filled,[p.id]);
  assert.deepEqual(out.regions.map(r=>r.data),fresh.map(r=>r.data),"the spatially scoped copy emits the complete physical solve");
  assert.ok(copperAt(20,15.8,doc.pcbDrawing.pours),"a fabrication preview preserves the saved design");
  anchor.x=60;J.touch(project);J.sync(project);assert.deepEqual(PP.stale(doc,defs,opts),[]);
  U.reset();
}
// 2. Polygon cells: track-poly .5 and via-poly .8 (keys follow the kind order: track arc smd th via fill poly ...).
{
  const {doc, p} = board({"track-poly":.5, "via-poly":.8});
  const regs = PP.pour(doc, null, p, {});
  assert.ok(!copperAt(20, 15.125 + .45, regs) && copperAt(20, 15.125 + .55, regs), "track-poly cell .5");
  // Via at (20,25), radius .3: clear to .3 + .8 = 1.1.
  assert.ok(!copperAt(20, 25 - 1.05, regs) && copperAt(20, 25 - 1.15, regs), "via-poly cell .8");
  // A cell equal to the gap pours like the single value.
  const same = board({"track-poly":.2}), rs = PP.pour(same.doc, null, same.p, {});
  assert.ok(copperAt(20, 15.125 + .25, rs) && !copperAt(20, 15.125 + .15, rs));
}
// 3. Existing pours: a pour stored before matrix support stays current when no Polygon cell differs
//    from its rule's gap, and goes stale when one does (its effective clearance changed).
{
  const {doc, p} = board({"track-smd":.3});
  PP.apply(doc, null);
  assert.deepEqual(PP.stale(doc, null), [], "fresh after a repour");
  const c = doc.rules.list.find(r => r.type === "clearance");
  c.objects = {"track-smd":.3, "track-poly":.2};     // equal to the gap: no effective change
  const sig = doc.pcbDrawing.pourSignatures[p.id];
  doc.pcbDrawing.pourSignatures[p.id] = PP.polygonSignatures(doc, null)[p.id];
  assert.deepEqual(PP.stale(doc, null), []);
  c.objects = {"track-smd":.3, "track-poly":.4};     // effective clearance changes
  assert.deepEqual(PP.stale(doc, null), [p.id], "a Polygon cell that changes the gap makes the pour stale");
  assert.ok(sig);
}
// 4. Stored fill adoption: an imported island tagged with its pour, links:[], sourceFill.
{
  const p = PP.make(rect(0, 0, 20, 20), {net:"GND", layer:"Top"}), v = via(5, 5, "GND"), t = track([[10, 2], [10, 18]], "GND");
  const doc = {id:"s", kind:"pcb", items:[v, t, via(15, 15, "SIG"), p], outline:rect(0, 0, 20, 20)};
  const island = WafflePCBPours.region([rect(1, 1, 19, 19), [[14, 14], [16, 14], [16, 16], [14, 16]]], "Top", "GND", {polygon:p.id, links:[]});
  doc.pcbDrawing = {annotations:{}, pours:[island], sourceFill:true};
  doc.sourcePourSignature = WafflePCBPours.signature(doc, new Map());
  assert.ok(PP.adopt(doc,new Map(),{},false));
  assert.equal(PP.state(doc, null), "source");
  assert.ok(!doc.pcbDrawing.sourceFill && doc.pcbDrawing.pourSignatures[p.id], "adopted: signature recorded");
  assert.deepEqual(island.links.map(l => l[0]).sort(), [t.id, v.id].sort(), "the island links the GND via and track it covers, not the SIG via in its hole");
  t.points[0][0] = 11;
  assert.deepEqual(PP.stale(doc, null), [p.id], "an edit near the stored fill makes it stale");
}
// 5. Repour one pour: only that pour (and later pours on its layer) is repoured.
{
  const a = PP.make(rect(0, 0, 20, 30), {net:"GND", pourIndex:0}), b = PP.make(rect(20, 0, 40, 30), {net:"VCC", pourIndex:1}), c = PP.make(rect(0, 0, 40, 30), {net:"GND", layer:"Bottom", pourIndex:2});
  const doc = {id:"r", kind:"pcb", items:[via(5, 5, "GND"), via(35, 5, "VCC"), a, b, c], outline:rect(0, 0, 40, 30), rules:rules(null)};
  PP.apply(doc, null);
  const keep = doc.pcbDrawing.pours.filter(r => r.polygon === c.id);
  a.points[1][0] = 19;
  const r = PP.repourOne(doc, null, a.id);
  assert.deepEqual(r.repoured, [a.id, b.id], "the pour and the later pour on its layer");
  assert.ok(doc.pcbDrawing.pours.filter(x => x.polygon === c.id).every((x, i) => x === keep[i]), "other layers keep their copper");
  assert.deepEqual(PP.stale(doc, null), []);
  assert.throws(() => PP.repourOne(doc, null, "nope"), /not a polygon pour/);
}
// 6. clearanceMode "minimum" (a KiCad zone): the larger of the pour's own clearance and the rule for each neighbour,
//    holes and other pours included. Without it the pour's clearance replaces the rules'.
{
  const rs = rules({"poly-hole":.5}), base = rs.list.find(r => r.type === "clearance");
  base.priority = 2;
  rs.list.unshift({...base, id:"hv", name:"HV", priority:1, gap:.6, objects:null, scope:WaffleDesignQueryRecord.selector("net", "HV")});
  const p = PP.make(rect(0, 0, 40, 30), {net:"GND", layer:"Top", clearance:.3, clearanceMode:"minimum", pourIndex:1});
  const hole = {id:id(), kind:"pad", shape:"circle", x:30, y:25, w:1, h:1, drill:1, plated:false, holeOnly:true, layer:"Multi", net:""};
  const other = PP.make(rect(2, 20, 12, 26), {net:"X", layer:"Top", clearance:.8, clearanceMode:"minimum", pourIndex:0, removeDeadCopper:false});
  const doc = {id:"m", kind:"pcb", outline:rect(0, 0, 40, 30), rules:rs,
    items:[via(5, 5, "GND"), track([[10, 10], [30, 10]], "SIG"), track([[10, 15], [30, 15]], "HV"), hole, other, p]};
  const clear = (gap, x, y, dy, what) => {
    const regs = doc.pcbDrawing.pours.filter(r => r.polygon === p.id);
    assert.ok(!copperAt(x, y + dy * (gap - .03), regs) && copperAt(x, y + dy * (gap + .03), regs), what + " " + gap);
  };
  PP.apply(doc, null);
  clear(.3, 20, 10.125, 1, "its own clearance where the rule asks for less");
  clear(.6, 20, 15.125, 1, "the rule where it asks for more");
  clear(.5, 30, 24.5, -1, "the hole cell");
  clear(.8, 7, 20, -1, "the minimum of another pour");
  assert.deepEqual(WaffleDRCPours.verify(doc, new Map()).violations.map(v => v.title), [], "the check finds nothing, nor its own clearance below a rule");
  rs.list[0].gap = .9;
  assert.ok(PP.stale(doc, null).includes(p.id), "a changed rule makes the pour stale");
  PP.apply(doc, null);
  clear(.9, 20, 15.125, 1, "the changed rule");
  other.clearance = 1.5;
  assert.ok(PP.stale(doc, null).includes(p.id), "so does another pour's minimum");
  PP.apply(doc, null);
  clear(1.5, 7, 20, -1, "the changed minimum of another pour");
  assert.deepEqual(PP.stale(doc, null), []);
  delete p.clearanceMode;
  PP.apply(doc, null);
  for (const [x, y, dy] of [[20, 15.125, 1], [7, 20, -1]]) clear(.3, x, y, dy, "a clearance that replaces the rules");
  assert.deepEqual([PP.settings(p), PP.settings({...p, clearance:null, clearanceMode:"minimum"})].map(s => "clearanceMode" in s), [false, false], "no key where it says nothing");
  assert.throws(() => PP.validate({...p, clearanceMode:"most"}), /clearanceMode/);
  p.clearanceMode = "minimum";
  assert.equal(WafflePourManager.setField(doc, p.id, "clearance", .45).clearanceMode, "minimum", "an edited clearance keeps the field");
}
// 6b. A pour's own clearance leaves the rule's hole cell standing, also for a hole farther from the outline than that
//     clearance: it cuts the pour, and moving it makes the pour stale.
{
  const p = PP.make(rect(20, 5, 50, 35), {net:"GND", layer:"Top", clearance:.3, removeDeadCopper:false}), v = via(16, 20, "SIG");
  const doc = {id:"far", kind:"pcb", outline:rect(0, 0, 60, 40), rules:rules({"poly-hole":6}), items:[v, p]};
  const edge = x => {
    const regs = doc.pcbDrawing.pours, at = x + .15 + 6;
    assert.ok(!copperAt(at - .03, 20, regs) && copperAt(at + .03, 20, regs), "the hole cell from a via at " + x);
    assert.deepEqual(WaffleDRCPours.verify(doc, new Map()).violations.map(q => q.title), []);
  };
  PP.apply(doc, null);
  edge(16);
  assert.deepEqual(PP.stale(doc, null), []);
  v.x = 15;
  assert.deepEqual(PP.stale(doc, null), [p.id], "a hole that moved within its cell");
  PP.apply(doc, null);
  edge(15);
}
// 6c. So does an unplated hole, alone or in a land, inside the pour or outside it. Copper that an earlier build poured
//     up to its own clearance there reads stale.
for (const [x, land, was] of [[30, 3, "5:d98a7c6f8fe73cef"], [30, 3.4, "5:0f0e9f47fbc63b7f"], [17, 3, "5:8a168fe3e0054b9b"]]) {
  const hole = {id:"h", kind:"pad", shape:"circle", x, y:20, w:land, h:land, drill:3, layer:"Multi", plated:false, net:"", ...(land === 3 && {holeOnly:true})};
  const p = PP.make(rect(20, 5, 50, 35), {id:"p", net:"GND", layer:"Top", clearance:.3, removeDeadCopper:false});
  const doc = {id:"npth", kind:"pcb", outline:rect(0, 0, 60, 40), rules:rules({"poly-hole":2}), items:[hole, p]};
  PP.apply(doc, null);
  const regs = doc.pcbDrawing.pours, at = x + 1.5 + 2;
  assert.ok(!copperAt(at - .03, 20, regs) && copperAt(at + .03, 20, regs), "the hole cell from an unplated hole at " + x);
  assert.deepEqual(WaffleDRCPours.verify(doc, new Map()).violations.map(q => q.title), []);
  assert.deepEqual(PP.stale(doc, null), []);
  // (The board as its file has it from the build that signed this.)
  const read = () => { Object.assign(doc.pcbDrawing, {pourSignatures:{p:was}, pourSignatureVersion:5}); p.copperBasis.inputs = was; };
  read();
  assert.deepEqual(PP.stale(doc, null), ["p"], "copper from before");
  for (const r of regs) r.source = "altium";
  read();
  assert.deepEqual(PP.stale(doc, null), [], "copper that came with the board");
}
// 6d. A hole cell for one net leaves the holes of the others to the pour's own clearance.
{
  const p = PP.make(rect(5, 5, 55, 35), {net:"GND", layer:"Top", clearance:.3, removeDeadCopper:false}), set = rules(), base = set.list.find(r => r.type === "clearance");
  set.list.unshift({...base, id:"far", name:"Far", priority:1, objects:{"poly-hole":2}, scope:WaffleDesignQueryRecord.selector("net", "SIG"), scope2:WaffleDesignQueryRecord.selector("all")}); base.priority = 2;
  const doc = {id:"scoped", kind:"pcb", outline:rect(0, 0, 60, 40), rules:set, items:[via(20, 20, "SIG"), via(40, 20, "OTHER"), p]};
  PP.apply(doc, null);
  for (const [x, edge] of [[20, .15 + 2], [40, .3 + .3]]) assert.ok(!copperAt(x + edge - .03, 20, doc.pcbDrawing.pours) && copperAt(x + edge + .03, 20, doc.pcbDrawing.pours), "the hole at " + x);
}
// 6e. A power plane keeps its own clearance from every hole, and a hole beyond that does not make it stale.
{
  const relief = {expansion:.2, airGap:.25, width:.25, entries:4}, p = {...PP.make(rect(20, 5, 50, 35), {net:"GND", layer:"Inner 1", clearance:.3, removeDeadCopper:false}),
    powerPlane:{pad:{style:"relief", ...relief}, via:{style:"direct", ...relief}}}, v = via(16, 20, "SIG");
  const doc = {id:"plane", kind:"pcb", outline:rect(0, 0, 60, 40), rules:rules({"poly-hole":6}), items:[v, via(35, 20, "SIG"), p]};
  PP.apply(doc, null);
  assert.ok(copperAt(20.03, 20, doc.pcbDrawing.pours) && copperAt(35 + .15 + .33, 20, doc.pcbDrawing.pours) && !copperAt(35 + .15 + .27, 20, doc.pcbDrawing.pours));
  v.x = 15;
  assert.deepEqual(PP.stale(doc, null), []);
}
// 6f. An unplated pad with a net keeps the hole clearance of a rule for that net. Copper from before reads stale where
//     that changes it, and not where the land's own clearance covers the hole.
for (const [cells, gap, land, reach, was] of [[{"poly-hole":2}, .2, 1.4, .4 + 2, "5:545feb55ac698e9f"], [{}, 1, .8, .4 + 1, "5:b1946e65331a84ff"], [{}, 1, 1.4, .7 + 1, "5:edd6a027fb8c82d5"]]) {
  const hole = {id:"h", kind:"pad", shape:"circle", x:30, y:20, w:land, h:land, drill:.8, layer:"Multi", plated:false, net:"SIG", ...(land === .8 && {holeOnly:true})};
  const p = PP.make(rect(5, 5, 55, 35), {id:"p", net:"GND", layer:"Top", removeDeadCopper:false}), set = rules(), base = set.list.find(r => r.type === "clearance");
  set.list.unshift({...base, id:"sig", name:"Sig", priority:1, gap, objects:cells, scope:WaffleDesignQueryRecord.selector("net", "SIG"), scope2:WaffleDesignQueryRecord.selector("all")}); base.priority = 2;
  const doc = {id:"net", kind:"pcb", outline:rect(0, 0, 60, 40), rules:set, items:[hole, p]};
  PP.apply(doc, null);
  const regs = doc.pcbDrawing.pours, at = 30 + reach;
  assert.ok(!copperAt(at - .03, 20, regs) && copperAt(at + .03, 20, regs), "the net's clearance at an unplated pad");
  assert.deepEqual(WaffleDRCPours.verify(doc, new Map()).violations.map(q => q.title), []);
  doc.pcbDrawing.pourSignatures = {p:was}; doc.pcbDrawing.pourSignatureVersion = 5; p.copperBasis.inputs = was;
  assert.deepEqual(PP.stale(doc, null), land === 1.4 && gap === 1 ? [] : ["p"], "copper from before");
}
// 6g. A hole cell that a query gives makes a pour with its own clearance stale when a part far from the pour changes the
//     answer.
for (const hole of [{...via(20, 20, "SIG")}, {id:id(), kind:"pad", shape:"circle", x:20, y:20, w:1.6, h:1.6, drill:.8, layer:"Multi", plated:false, net:""}]) {
  const defs = new Map([["r", {id:"r", kind:"component", name:"r", footprint:{name:"r", shapes:[], pads:[{number:"1", kind:"pad", shape:"rect", x:0, y:0, w:1, h:1, layer:"Top"}]}}]]);
  const part = {id:id(), kind:"part", def:"r", ref:"R9", layer:"Top", x:59, y:20, angle:0}, p = PP.make(rect(10, 10, 30, 30), {net:"GND", layer:"Top", clearance:.3, removeDeadCopper:false});
  const set = rules(), base = set.list.find(r => r.type === "clearance"); base.priority = 2;
  set.list.unshift({...base, id:"near", name:"Near", priority:1, objects:{"poly-hole":2}, scope:WaffleDesignQueryRecord.create("object near R9 within 25 mm"), scope2:WaffleDesignQueryRecord.selector("all")});
  const doc = {id:"near", kind:"pcb", outline:rect(0, 0, 80, 40), rules:set, items:[hole, part, p]}, at = 20 + hole.drill / 2 + 2;
  PP.apply(doc, defs);
  assert.ok(copperAt(at - .03, 20, doc.pcbDrawing.pours));
  part.x = 42;
  assert.deepEqual(PP.stale(doc, defs), [p.id], "the rule reaches the hole now");
  PP.apply(doc, defs);
  assert.ok(!copperAt(at - .03, 20, doc.pcbDrawing.pours) && copperAt(at + .03, 20, doc.pcbDrawing.pours));
  assert.deepEqual(PP.stale(doc, defs), []);
}
// 6h. Copper that an earlier build poured across the hole cell of a via, which it had signed for a wide board clearance.
{
  const p = PP.make(rect(20, 5, 50, 35), {id:"p", net:"GND", layer:"Top", clearance:.3, boardClearance:3, removeDeadCopper:false});
  const doc = {id:"wide", kind:"pcb", outline:rect(0, 0, 60, 40), rules:rules({"poly-hole":6}), items:[{...via(15.5, 20, "SIG"), id:"v"}, p]}, was = "5:ab3eb901cc666d59";
  PP.apply(doc, null);
  assert.deepEqual(PP.stale(doc, null), []);
  doc.pcbDrawing.pourSignatures = {p:was}; doc.pcbDrawing.pourSignatureVersion = 5; p.copperBasis.inputs = was;
  assert.deepEqual(PP.stale(doc, null), ["p"], "copper from before");
}
// 6i. A rule for another layer does not hold the hole of a pad whose land is on the pour's layer alone, for the pour as for
//     the rule check: free or a part's, plated or not, of another net or (unplated) the pour's own. Copper from before that
//     kept another gap reads stale.
for (const [top, cell, was] of [[.4, 1.2, "5:da1ef1ff46a6a623"], [1.5, .6, "5:1da87cedd1510c95"]]) for (const [net, plated, part] of [["SIG", true], ["SIG", false], ["GND", false], ["SIG", true, true]]) {
  const land = {kind:"pad", shape:"circle", number:"1", w:1.4, h:1.4, drill:.8, layer:"Bottom", plated}, defs = new Map([["r", {id:"r", kind:"component", name:"r", footprint:{name:"r", shapes:[], pads:[{...land, x:0, y:0}]}}]]);
  const pad = part ? {id:"h", kind:"part", def:"r", ref:"R1", layer:"Top", x:30, y:20, angle:0, pinNets:{1:net}} : {...land, id:"h", x:30, y:20, net};
  const p = PP.make(rect(5, 5, 55, 35), {id:"p", net:"GND", layer:"Bottom", removeDeadCopper:false}), set = rules({"poly-hole":cell}), base = set.list.find(r => r.type === "clearance");
  set.list.unshift({...base, id:"top", name:"Top", priority:1, gap:top, objects:{}, scope:WaffleDesignQueryRecord.selector("layer", "Top"), scope2:WaffleDesignQueryRecord.selector("all")}); base.priority = 2;
  const doc = {id:"layer", kind:"pcb", outline:rect(0, 0, 60, 40), rules:set, items:[pad, p]}, at = 30 + .4 + cell;
  PP.apply(doc, defs);
  assert.ok(!copperAt(at - .03, 20, doc.pcbDrawing.pours) && copperAt(at + .03, 20, doc.pcbDrawing.pours), "the hole clearance of the rule for every layer");
  assert.deepEqual(WaffleDRCPours.verify(doc, defs).violations.map(q => q.title), []);
  assert.deepEqual(PP.stale(doc, defs), []);
  if (net === "SIG" && plated && !part) {
    doc.pcbDrawing.pourSignatures = {p:was}; p.copperBasis.inputs = was;
    assert.deepEqual(PP.stale(doc, defs), ["p"], "copper from before");
    for (const r of doc.pcbDrawing.pours) r.source = "altium";
    assert.deepEqual(PP.stale(doc, defs), [], "copper that came with the board");
  }
}
// 6j. The lands of a pad or via that may differ along the stack are each there to a rule by layer on their own layer alone,
//     for the pour as for the rule check, and so is the hole in them; one the same on every layer is one piece on all of
//     them. Copper from before that kept another gap reads stale.
{
  const none = {w:0, h:0}, full = padStack => ({stackMode:"full", padStack}), via = {kind:"via", diameter:1.6}, own = {plated:false, net:"GND"};
  const forms = {pad:{}, via, "sized pad":full({Top:{w:1.2, h:1.2}}), "pad without inner lands":full({"Inner 1":none, "Inner 2":none}), "unplated sized pad":{...full({Top:{w:1.2, h:1.2}}), plated:false},
    "unplated sized pad of the pour's net":{...full({Top:{w:1.2, h:1.2}}), ...own}, "sized via":{...via, ...full({Top:{diameter:1.2}})}, "square via":{...via, shape:"rect"}, "back-drilled via":{...via, backdrill:{top:{toLayer:"Inner 1", drill:1}}},
    "via with a land smaller than its drill":{...via, ...full({Top:{diameter:.6}})}, "via with such a land on the pour's layer":{...via, ...full({Bottom:{diameter:.6}})}};
  const through = ["pad", "via", "via with such a land on the pour's layer"]; // (to a rule by layer: one piece, or a hole without a land here)
  const before = {"sized pad":["5:e48cde89ba63b611", "5:c4ead767697c87f5"], "sized via":["5:0e26baab2bebb683", "5:77d7b1e55ef26d67"]};
  for (const [form, more] of Object.entries(forms)) for (const part of [false, true]) for (const [k, [top, all]] of [[.4, 1.2], [1.2, .4]].entries()) for (const holes of [false, true]) {
    const name = form + (part ? " of a part" : "") + ", " + top + " on Top and " + all + (holes ? " from holes" : ""), net = more.net || "SIG", hole = {kind:"pad", shape:more.kind ? "round" : "circle", number:"1", w:1.6, h:1.6, drill:.8, layer:"Multi", ...more};
    const defs = new Map([["r", {id:"r", kind:"component", name:"r", footprint:{name:"r", shapes:[], pads:[{...hole, x:0, y:0}]}}]]), set = rules(holes ? {"poly-hole":all} : {}), base = set.list.find(r => r.type === "clearance");
    const p = PP.make(rect(5, 5, 55, 35), {id:"p", net:"GND", layer:"Bottom", removeDeadCopper:false});
    base.gap = holes ? .1 : all; base.priority = 2;
    set.list.unshift({...base, id:"top", name:"Top", priority:1, gap:holes ? .1 : top, objects:holes ? {"poly-hole":top} : {}, scope:WaffleDesignQueryRecord.selector("layer", "Top"), scope2:WaffleDesignQueryRecord.selector("all")});
    const doc = {id:"apart", kind:"pcb", outline:rect(0, 0, 60, 40), stackup:WaffleStackup.preset(4), rules:set, items:[part ? {id:"h", kind:"part", def:"r", ref:"R1", layer:"Top", x:30, y:20, angle:0, pinNets:{1:net}} : {...hole, id:"h", x:30, y:20, net}, p]};
    PP.apply(doc, defs);
    const gap = through.includes(form) ? top : all, at = 30 + Math.max(.4 + gap, form === through[2] ? 0 : holes ? .9 : .8 + gap), copper = doc.pcbDrawing.pours;
    assert.ok(!copperAt(at - .03, 20, copper) && copperAt(at + .03, 20, copper), name);
    assert.deepEqual(WaffleDRCPours.verify(doc, defs).violations.map(q => q.title), [], name);
    assert.deepEqual(PP.stale(doc, defs), [], name);
    if (before[form] && !part && !k) {
      const was = before[form][+holes];
      doc.pcbDrawing.pourSignatures = {p:was}; p.copperBasis.inputs = was;
      assert.deepEqual(PP.stale(doc, defs), form === "sized via" && !holes ? [] : ["p"], name + ": copper from before");
      for (const r of doc.pcbDrawing.pours) r.source = "altium";
      assert.deepEqual(PP.stale(doc, defs), [], name + ": copper that came with the board");
    }
  }
}
// (A pour whose copper that leaves as it was, by a clearance of its own, signs as before.)
{
  const set = rules({"poly-hole":.6}), base = set.list.find(r => r.type === "clearance"), layer = l => WaffleDesignQueryRecord.selector("layer", l); base.priority = 2;
  set.list.unshift({...base, id:"bottom", name:"Bottom", priority:1, objects:{"poly-hole":.9}, scope:layer("Bottom"), scope2:WaffleDesignQueryRecord.selector("all")});
  const p = PP.make(rect(5, 5, 55, 35), {id:"p", net:"GND", layer:"Bottom", clearance:.3, removeDeadCopper:false}), doc = {id:"apart", kind:"pcb", outline:rect(0, 0, 60, 40), stackup:WaffleStackup.preset(4), rules:set,
    items:[{id:"h", kind:"pad", shape:"circle", number:"1", w:1.6, h:1.6, drill:.8, layer:"Multi", x:30, y:20, net:"SIG", stackMode:"full", padStack:{Top:{w:1.2, h:1.2}}}, p]};
  PP.apply(doc, new Map()); assert.equal(PP.polygonSignatures(doc, new Map(), {signatureVersion:5}).p, "5:9d9ec632725c64a4");
}
// 7. The same zone beside a rule that goes below another one, and beside keep-outs, as KiCad fills it.
{
  const Q = WaffleDesignQueryRecord, all = Q.selector("all"), net = n => Q.selector("net", n), cls = n => Q.create('object where net.class = "' + n + '"');
  const keep = (points, more) => ({id:id(), kind:"graphic", layer:"Top", keepout:true, fill:true, closed:true, width:0, points, ...more});
  const defs = new Map([["area", {id:"area", kind:"component", name:"area", footprint:{name:"area", pads:[], shapes:[
    {kind:"path", layer:"Top", fill:true, closed:true, keepout:true, width:0, points:rect(-1, -1, 1, 1)}, {kind:"circle", layer:"Top", fill:true, keepout:true, width:0, x:5, y:0, r:1}]}}]]);
  const p = PP.make(rect(0, 0, 40, 30), {net:"GND", layer:"Top", clearance:.4, clearanceMode:"minimum", removeDeadCopper:false});
  const set = rules(), base = set.list.find(r => r.type === "clearance");
  const low = {...base, id:"low", name:"Low", priority:1, gap:.15, scope:net("SIG"), scope2:all}; base.priority = 5; set.list.unshift(low);
  set.netClasses = {HV:["SIG", "GND"]};
  const doc = {id:"k", kind:"pcb", outline:rect(0, 0, 40, 30), rules:set, items:[track([[10, 15], [30, 15]], "SIG"), track([[10, 5], [30, 5]], "OTHER"), p,
    keep(rect(5, 20, 8, 24)), {id:id(), kind:"part", def:"area", ref:"K1", layer:"Top", x:15, y:22, angle:0}]};
  let last;
  const poured = why => {
    const sign = PP.polygonSignatures(doc, defs)[p.id];
    assert.notEqual(sign, last, why + ": another signature"); last = sign;
    PP.apply(doc, defs);
    assert.deepEqual(WaffleDRCPours.verify(doc, defs).violations.map(v => v.title), [], why + ": the check finds nothing");
    return doc.pcbDrawing.pours;
  };
  // The gap the pour keeps at a place whose edge is at y, looking up from it.
  const gap = (regs, x, y) => { let d = 0; while (!copperAt(x, y + d + .001, regs) && d < 2) d += .01; return +d.toFixed(2); };
  const gaps = (why, trace, other) => { const regs = poured(why); assert.deepEqual([gap(regs, 20, 15.125), gap(regs, 20, 5.125)], [trace, other], why); return regs; };
  const regs = gaps("a rule below another replaces the zone's clearance", .15, .4);
  for (const [what, x, y] of [["a region", 6.5, 24], ["a footprint's polygon", 15, 23], ["a footprint's circle", 20, 23]]) {
    assert.equal(gap(regs, x, y), 0, "the zone reaches the edge of " + what);
    assert.ok(!copperAt(x, y - .02, regs), "and not into it");
  }
  base.gap = .1; gaps("the lowest of the rules raises nothing and lowers nothing", .4, .4);
  const wide = {...base, id:"wide", name:"Wide", priority:4, gap:.3, scope:net("ELSE"), scope2:all, enabled:false}; set.list.push(wide);
  gaps("nor does it go below one that is off", .4, .4);
  wide.enabled = true; gaps("a rule turned on below it", .15, .4);
  set.list.splice(set.list.indexOf(wide), 1); base.gap = .2;
  Object.assign(low, {scope:cls("HV"), scope2:cls("HV")}); gaps("a class's own value below the board's", .4, .4);
  Object.assign(low, {scope:net("SIG"), scope2:all}); delete p.clearanceMode;
  const own = gaps("a pour that replaces the rules", .4, .4);
  assert.ok([[6.5, 24], [15, 23], [20, 23]].every(([x, y]) => gap(own, x, y) === .4), "and keeps its clearance around keep-outs");
}
console.log("PASS pour clearance matrix (Polygon cells, a minimum clearance, a rule below another, keep-outs, unchanged fingerprints without them), stored fill adoption, single-pour repour");
