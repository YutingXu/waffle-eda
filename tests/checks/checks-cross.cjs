"use strict";
// Cross-domain checks and projection (app/packages/cross-checks/cross-findings.js, checks-cross.js):
// cross.sync (Update PCB differences), cross.pinMatrix (the ERC matrix on board nets the schematic keeps
// apart), cross.intent (signals missing on the board; the intent-source adapter seam),
// cross.footprintPins (pads without pins and the reverse), and board problems projected onto the sheet
// (and schematic problems onto the board) as one badge per net or component.
// Run: scripts/test-jsc.sh checks-cross   (or node tests/checks/checks-cross.cjs)
const assert = require("node:assert/strict");
globalThis.WafflePref = {get: (k, d) => d};
for (const m of ["i18n", "model", "parts", "nav-common", "sch-objects", "hierarchy", "net-ties", "multichannel", "messages", "erc", "net-intent", "signals", "eco", "undo-store", "project-session", "problem-marks", "drc-findings", "erc-findings", "checks", "erc-live", "sch-markers", "eco-findings", "checks-cross"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const K = WaffleChecks, X = WaffleChecksCross, E = WaffleERC;
require("../support/follow.cjs").page({runs: true});
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const pins = (n, type) => Array.from({length: n}, (_, i) => ({number: String(i + 1), name: "P" + (i + 1), x: 0, y: -i * 2.54, electrical: type}));
const pads = n => Array.from({length: n}, (_, i) => ({number: String(i + 1), x: i, y: 0, w: .5, h: .5, shape: "rect", layer: "Top"}));
const drv = {id: "drv", name: "Driver", prefix: "U", symbol: {shapes: [], pins: pins(2, 2)}, footprint: {name: "SOT23-3", shapes: [], pads: pads(3)}};
function design() {
  const sheet = {kind: "schematic", id: "s", name: "Sheet", items: [
    {kind: "part", id: "su1", def: "drv", ref: "U1", x: 0, y: 0, angle: 0, link: "L1"}, {kind: "part", id: "su2", def: "drv", ref: "U2", x: 40, y: 0, angle: 0, link: "L2"},
    {kind: "netlabel", id: "lab1", x: 0, y: 0, text: "OUT1"}, {kind: "netlabel", id: "lab2", x: 40, y: 0, text: "OUT2"}]};
  const board = {kind: "pcb", id: "b", name: "Board", outline: [[0, 0], [50, 0], [50, 50], [0, 50]], items: [
    {kind: "part", id: "bu1", def: "drv", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", link: "L1", pinNets: {"1": "OUT1", "2": "X", "3": ""}},
    {kind: "part", id: "bu2", def: "drv", ref: "U2", x: 30, y: 10, angle: 0, layer: "Top", link: "L2", pinNets: {"1": "OUT1", "2": "Y", "3": ""}},
    {kind: "track", id: "t1", net: "OUT1", layer: "Top", width: .2, points: [[10, 10], [30, 10]]}]};
  return {format: "atrium", name: "Cross", library: [drv], documents: [sheet, board]};
}

test("footprint pads without symbol pins, and the board net the schematic keeps apart", () => {
  const p = design();
  WaffleERCLive.compiled(p, E.run(p)); // the schematic nets the matrix check compares with
  const r = X.run(p), by = c => r.list.filter(v => v.check === c);
  const fp = by("cross.footprintPins");
  assert.equal(fp.length, 1, "one finding per symbol/footprint pair");
  assert.match(fp[0].text, /pad 3 has no symbol pin/);
  assert.deepEqual(fp[0].objects.map(o => o.doc).sort(), ["b", "s"], "one row with a place in each document");
  const pm = by("cross.pinMatrix");
  assert.equal(pm.length, 1); assert.match(pm[0].text, /Board net OUT1 connects multiple Output pins \(Output pin U1-1, Output pin U2-1\), which the schematic keeps apart/);
  assert.equal(pm[0].severity, "error"); assert.equal(pm[0].subject.net, "OUT1");
  // When the schematic joins them too, ERC reports it and the board check stays quiet.
  p.documents[0].items[3].text = "OUT1";
  WaffleERCLive.compiled(p, E.run(p));
  assert.equal(X.run(p).list.filter(v => v.check === "cross.pinMatrix").length, 0);
  for (const v of r.list) { assert.ok(WaffleFindings.check(v.check), v.check); assert.ok(v.key.startsWith(v.check + ":")); }
});

test("P0-9: cross.pinMatrix headless (without WaffleChecks UI state) compiles hierarchy and avoids false positives", () => {
  const prevChecks = globalThis.WaffleChecks;
  globalThis.WaffleChecks = undefined;
  try {
    const p = design();
    // Schematic keeps OUT1 and OUT2 apart, board shorts them -> 1 finding.
    assert.equal(WaffleCrossFindings.run(p, {checks: ["cross.pinMatrix"]}).list.length, 1, "board-only short detected headless");
    // Schematic joins both outputs on OUT1 -> ERC owns it, cross.pinMatrix must stay quiet (0 false positives).
    p.documents[0].items[3].text = "OUT1";
    assert.equal(WaffleCrossFindings.run(p, {checks: ["cross.pinMatrix"]}).list.length, 0, "schematic-joined outputs must not false-positive headless");
  } finally { globalThis.WaffleChecks = prevChecks; }
});

test("Review 3 #3: cross.pinMatrix guards missing WaffleHierarchy, catches pinConflicts errors, and passes publish:false", () => {
  const p = design();
  // 1. Missing WaffleHierarchy without precomputed conflicts records engine-failed instead of throwing.
  const prevH = globalThis.WaffleHierarchy;
  globalThis.WaffleHierarchy = undefined;
  try {
    const r = WaffleCrossFindings.run(p, {checks: ["cross.pinMatrix"]});
    assert.equal(r.list.length, 0);
    assert.ok(r.diagnostics.some(d => d.code === "engine-failed" && /hierarchy/i.test(d.message)), JSON.stringify(r.diagnostics));
  } finally { globalThis.WaffleHierarchy = prevH; }
  // 2. Throwing pinConflicts routes to fail(notes, diagnostics, ...) before resolveHierarchy.
  const prevClashes = WaffleERC.pinClashes;
  WaffleERC.pinClashes = () => { throw Error("clashes boom"); };
  try {
    const r = WaffleCrossFindings.run(p, {checks: ["cross.pinMatrix"]});
    assert.equal(r.list.length, 0);
    assert.ok(r.diagnostics.some(d => d.code === "engine-failed" && /clashes boom/.test(d.message)), JSON.stringify(r.diagnostics));
  } finally { WaffleERC.pinClashes = prevClashes; }
  // 3. Headless compileCached receives {publish: false} and never mutates published editor hierarchy cache.
  const origCompileCached = WaffleHierarchy.compileCached;
  let seenOpts = null;
  WaffleHierarchy.invalidatePublished?.(p);
  WaffleHierarchy.compileCached = (proj, opts) => { seenOpts = opts; return origCompileCached(proj, opts); };
  try {
    const r = WaffleCrossFindings.run(p, {checks: ["cross.pinMatrix"]});
    assert.equal(r.list.length, 1);
    assert.equal(seenOpts?.publish, false, "compileCached must be called with publish: false");
    assert.equal(WaffleHierarchy.peek?.(p), null, "headless pinMatrix must not publish into editor cache");
  } finally { WaffleHierarchy.compileCached = origCompileCached; }
});

test("sync differences: what Update PCB would change", () => {
  const p = design();
  p.documents[0].items.push({kind: "part", id: "su3", def: "drv", ref: "U3", x: 80, y: 0, angle: 0});
  const sync = X.run(p, {checks: ["cross.sync"]}).list;
  assert.ok(sync.some(v => /U3/.test(v.text) && /1 component on Sheet not on the board/.test(v.text)), sync.map(v => v.text).join("\n"));
  assert.ok(sync.every(v => v.check === "cross.sync" && v.severity === "warning"));
});

test("components not on the board: one finding per sheet, a marker off the part's body, one plan per change", () => {
  const p = design(), sheet = p.documents[0], board = p.documents[1];
  for (let k = 3; k < 43; k++) sheet.items.push({kind: "part", id: "su" + k, def: "drv", ref: "U" + k, x: 80 + 20 * k, y: 0, angle: 0});
  const U = WaffleUndoStore, J = WaffleJournal; U.reset(); J.touch(p); J.sync(p);
  const E2 = WaffleECO, plan0 = E2.plan; let plans = 0;
  const sync = () => X.run(p, {checks: ["cross.sync"]}).list;
  let list;
  try {
    E2.plan = (...a) => { plans++; return plan0(...a); };
    list = sync();
    const add = list.filter(v => /not on the board/.test(v.text) && /component/.test(v.text));
    assert.equal(add.length, 1, "40 components, one finding: " + list.map(v => v.text).join("\n"));
    assert.equal(add[0].objects.length, 40); assert.match(add[0].text, /40 components on Sheet not on the board \(U3, U4, .* and 32 more\)/);
    assert.ok(!list.some(v => /U(\d+)-\d pad net/.test(v.text) && +RegExp.$1 >= 3), "their pads come with them");
    // Routing on the board (copper, no component) does not plan again; a component edit does.
    board.items.push({kind: "track", id: "t9", net: "OUT1", layer: "Top", width: .2, points: [[1, 1], [2, 2]]}); J.touch(p); J.sync(p);
    sync(); assert.equal(plans, 1, "copper edits reuse the plan");
    board.items[0].value = "X"; J.touch(p); J.sync(p);
    sync(); assert.equal(plans, 2, "a component edit compares again");
    assert.ok(sync().some(v => /Y remove net/.test(v.text)), "an unused net without copper can be removed");
    board.items.push({kind:"track", id:"route-y", net:"Y", layer:"Top", width:.2, points:[[3, 3], [4, 4]]});
    J.touch(p); J.sync(p);
    assert.ok(!sync().some(v => /Y remove net/.test(v.text)), "routed copper makes removal opt-in");
    assert.equal(plans, 3, "the first copper on a net invalidates the plan");
  } finally { E2.plan = plan0; }
  // The marker sits at the first part's corner: a press on the part's centre selects the part.
  const host = {project: () => p, docById: id => p.documents.find(d => d.id === id), doc: () => sheet, defs: () => new Map(p.library.map(d => [d.id, d]))};
  K.clear(); K.publish("project", "cross", list, x => x);
  WaffleSchMarkers.attach(host);
  const pane = {docId: sheet.id, canvas: {getBoundingClientRect: () => ({left: 0, top: 0})}, view: {scale: 20, worldToScreen: q => [q[0] * 20, q[1] * 20]}};
  const u3 = sheet.items.find(i => i.id === "su3"), box = WaffleNavCommon.itemBox(sheet, host.defs(), u3);
  assert.equal(WaffleSchMarkers.markerAt(pane, u3.x * 20, u3.y * 20), null, "no marker on the part's origin");
  const m = WaffleSchMarkers.markerAt(pane, box[2] * 20, box[1] * 20);
  assert.ok(m && /not on the board/.test(m.text), "the marker at the part's corner");
  K.clear();
});

test("two boards, each implementing its own sheet: neither reports the other's components", () => {
  const p = design(), board2 = {kind: "pcb", id: "b2", name: "Board 2", outline: [], items: [
    {kind: "part", id: "bu3", def: "drv", ref: "U3", x: 10, y: 10, angle: 0, layer: "Top", link: "L3", pinNets: {"1": "", "2": "", "3": ""}}]};
  p.documents.push({kind: "schematic", id: "s2", name: "Sheet 2", items: [{kind: "part", id: "su3", def: "drv", ref: "U3", x: 0, y: 0, angle: 0, link: "L3"}]}, board2);
  const added = () => X.run(p, {checks: ["cross.sync"]}).list.filter(v => /not on the board/.test(v.text)).map(v => v.text).sort();
  // Without stored scopes the populated boards share every sheet (Waffle.boardExpects): neither asks for the other's components.
  assert.deepEqual(added(), ["Board out of sync: 1 net not on the board (OUT2)"], "boards without a stored scope share the sheets");
  // A component neither board holds is expected on each of them; once Board holds it, Board 2 stops asking,
  // with Board 2 itself unchanged (its remembered comparison is keyed on what it expects).
  const U = WaffleUndoStore, J = WaffleJournal, commit = () => { J.touch(p); J.sync(p); };
  U.reset(); commit();
  p.documents[2].items.push({kind: "part", id: "su9", def: "drv", ref: "U9", x: 40, y: 0, angle: 0, link: "L9"}); commit();
  const both = added();
  assert.ok(both.some(t => /^Board out of sync: 1 component on Sheet 2 not on the board \(U9\)$/.test(t)) && both.some(t => /^Board 2 out of sync: 1 component on Sheet 2 not on the board \(U9\)$/.test(t)), both.join("\n"));
  p.documents[1].items.push({kind: "part", id: "bu9", def: "drv", ref: "U9", x: 40, y: 10, angle: 0, layer: "Top", link: "L9", pinNets: {"1": "", "2": "", "3": ""}}); commit();
  assert.ok(!added().some(t => /U9/.test(t)), "another board taking the component updates this board's findings");
  p.documents[1].items.pop(); p.documents[2].items.pop(); commit(); U.reset();
  p.documents[1].sync = {scope: ["s"]}; board2.sync = {scope: ["s2"]};
  assert.deepEqual(added(), ["Board out of sync: 1 net not on the board (OUT2)"], "each board compares the sheet it implements (OUT2 is the design's own difference)");
  delete p.documents[1].sync;
  assert.deepEqual(added(), ["Board out of sync: 1 net not on the board (OUT2)"], "an unscoped board leaves out the sheet Board 2 claims");
});

test("intent: the adapter seam for other modules' intent checks", () => {
  const p = design();
  X.intentSource({id: "test", run: (pp, b) => [{text: "USB_D: 78 Ω on L1, target 90 Ω ± 10 %", signal: "USB_D", severity: "error", objects: [{doc: b.id, id: "t1"}], at: [{doc: b.id, point: [20, 10]}], measure: {actual: 78, required: 90, limit: "min", unit: "Ω"}}]});
  X.intentSource({id: "width", run: () => [{check: "cross.intent.width", text: "Width 0.1 mm for 90 Ω needs 0.12 mm", net: "OUT1", objects: [{doc: "b", id: "t1"}]}]});
  // Impedance profile findings are DRC's (layout.width, layout.diffPairsRouting): the impedance module adds no cross rows.
  globalThis.WaffleImpedanceChecks = {check: () => [{text: "a second copy of a DRC finding"}]};
  const list = X.run(p, {checks: ["cross.intent"]}).list;
  delete globalThis.WaffleImpedanceChecks;
  assert.equal(list.length, 2, list.map(v => v.text).join("; "));
  const a = list.find(v => v.subject?.signal === "USB_D");
  assert.equal(a.severity, "error"); assert.equal(a.measure.unit, "Ω"); assert.deepEqual(a.raw.origin, {kind: "intent", source: "test"});
  assert.equal(list.find(v => v.check === "cross.intent.width").subject.net, "OUT1");
  assert.equal(WaffleFindings.engineOf("cross.intent.width"), "cross", "a source's own kind is the cross checks', so its waiver can go stale");
  // A throwing intent source or ECO plan records an engine-failed diagnostic so MCP `check` reports passed: false.
  X.intentSource({id: "boom", run() { throw Error("intent broke"); }});
  try {
    const failed = K.headless("check", {checks: ["cross.intent"], hints: false}, {project: () => p, mutable: () => p, touched() {}, drcOf: () => ({violations: [], flexNotes: []})});
    assert.equal(failed.passed, false, "a throwing intent source must fail MCP check");
    assert.equal(failed.complete, false);
    assert.ok(failed.diagnostics.some(d => d.code === "engine-failed" && d.engine === "cross" && /intent broke/.test(d.message)), JSON.stringify(failed.diagnostics));
  } finally {
    X.intentSource({id: "boom", run: () => []});
  }
});

test("projection: board problems as one badge per net on the sheet, schematic problems on the footprint", () => {
  const p = design(), sheet = p.documents[0], board = p.documents[1];
  const host = {project: () => p, docById: id => p.documents.find(d => d.id === id), doc: () => sheet};
  K.clear(); WaffleERCLive.compiled(p, E.run(p));
  K.publish("b", "drc", [{type: "clearance", ruleName: "Clearance", id: "t1", at: [20, 10], actual: .1, required: .2, title: "Track ↔ Pad"},
    {type: "width", ruleName: "Width", id: "t1", at: [20, 10], actual: .1, required: .15, title: "Track"}], v => WaffleDRCFindings.fromDRC(v, "b"));
  const sch = X.projected(host, sheet);
  const net = sch.find(b => b.label === "OUT1");
  assert.ok(net, "a badge at the OUT1 label: " + JSON.stringify(sch.map(b => b.label)));
  assert.equal(net.count, 2); assert.deepEqual(net.at, [0, 0]); assert.match(net.text, /^OUT1: 2 problems on the board \(clearance, width\)$/i);
  const M = WaffleProblemMarks, scale = 10, origin = [100,50], v = {scale:() => scale, worldToScreen: q => q.map(n=>n*scale)};
  const pane = {docId:sheet.id,view:v,canvas:{getBoundingClientRect:()=>({left:origin[0],top:origin[1]})}};
  const expected = M.badgeAt(net.at,scale,"schematic"), pos = M.badgeDetail(net.at,scale,"schematic");
  assert.deepEqual(pos,{at:[expected.x,expected.y],radius:M.hit(expected.z.screen)});
  const hit = X.badgeAt(host,pane,origin[0]+pos.at[0]*scale,origin[1]+pos.at[1]*scale);
  assert.equal(hit.label,"OUT1");
  assert.equal(hit.count,2);
  const brd = X.projected(host, board);
  assert.ok(brd.length >= 1 && brd.every(b => b.problems.every(v => v.domain === "schematic")), "schematic problems at their footprints");
  K.clear();
});

// A repeated sheet places U1 as U1_CH1 and U1_CH2 (WaffleHierarchy.channelRefsFor): the pin check and both
// projections match the board designators to the one schematic symbol.
test("multichannel: channel designators find their schematic part in the pin check and both projections", () => {
  const p = design(), [sheet, board] = p.documents, host = {project: () => p, docById: id => p.documents.find(d => d.id === id), doc: () => sheet};
  p.documents.unshift({kind: "schematic", id: "top", name: "Top", items: [WaffleSchObjects.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,2)", sheet: "s"})]});
  sheet.items = sheet.items.filter(i => i.id !== "su2" && i.id !== "lab2");
  board.items = [{...board.items[0], id: "bu1", ref: "U1_CH1", link: undefined}, {...board.items[0], id: "bu2", ref: "U1_CH2", x: 30, link: undefined}];
  K.clear(); WaffleERCLive.compiled(p, E.run(p));
  try {
    const fp = X.run(p).list.filter(v => v.check === "cross.footprintPins");
    assert.equal(fp.length, 1, "U1_CH1's footprint is checked against U1's symbol");
    assert.deepEqual(fp[0].objects.map(o => o.id), ["su1", "bu1"]);
    K.publish("b", "drc", [{type: "clearance", ruleName: "Clearance", id: "bu2", at: [30, 10], actual: .1, required: .2, title: "Pad"}], v => WaffleDRCFindings.fromDRC(v, "b"));
    assert.deepEqual(X.projected(host, sheet).filter(b => b._partId).map(b => [b._partId, b.label]), [["su1", "U1_CH2"]], "a problem on U1_CH2 badges U1's symbol");
    K.publish("s", "erc", [{key: "erc|su1", check: "schematic.test", source: "erc", severity: "warning", domain: "schematic", doc: "s", objects: [{doc: "s", id: "su1"}], at: [], text: "U1 warning"}], v => v);
    assert.deepEqual(X.projected(host, board).map(b => b.label).sort(), ["U1_CH1", "U1_CH2"], "a problem on U1 badges every channel's footprint");
    // A board that keeps the plain designator still matches the repeated sheet's symbol (WaffleHierarchy.boardRefs).
    board.items = [{...board.items[0], ref: "U1"}];
    K.clear(); WaffleERCLive.compiled(p, E.run(p));
    assert.deepEqual(X.run(p).list.filter(v => v.check === "cross.footprintPins").map(v => v.objects.map(o => o.id)), [["su1", "bu1"]], "plain U1 is checked against U1's symbol");
  } finally { K.clear(); }
});

test("cross.footprintPins guards missing WaffleHierarchy and catches hierarchy errors without throwing", () => {
  const p = design();
  const savedH = globalThis.WaffleHierarchy;
  try {
    delete globalThis.WaffleHierarchy;
    const res = X.run(p);
    assert.ok(res.notes.some(n => n.includes("cross.footprintPins: sheet hierarchy is not loaded.")), "missing hierarchy noted for footprintPins: " + JSON.stringify(res.notes));
    assert.ok(res.diagnostics.some(d => d.message.includes("cross.footprintPins: sheet hierarchy is not loaded.")), "missing hierarchy diagnostic for footprintPins");

    globalThis.WaffleHierarchy = {projectChannels() { throw Error("broken channels"); }, boardRefs() { return []; }};
    const res2 = X.run(p, {checks: ["cross.footprintPins"]});
    assert.ok(res2.notes.some(n => n.includes("cross.footprintPins: broken channels")), "thrown error in footprintPins caught and surfaced in notes");
    assert.ok(res2.diagnostics.some(d => d.message.includes("cross.footprintPins: broken channels")), "thrown error in footprintPins surfaced in diagnostics");
  } finally {
    globalThis.WaffleHierarchy = savedH;
  }
});

test("PCB projection ignores board-owned ERC and pending schematic hints without removing findings", () => {
  const p = design(), [sheet, board] = p.documents, host = {project: () => p};
  board.items.push({...board.items[0], id:"orphan", ref:"U99", link:"orphan"});
  const result = E.run(p), orphan = result.messages.find(m => m.check === "boardMismatch" && m.objectId === "orphan");
  const own = result.messages.find(m => m.documentId === sheet.id && m.objectId === "su1" && m.class === "Warning");
  assert.ok(orphan && own, "the fixture generates a real board-owned mismatch and a real sheet warning");
  K.clear();
  try {
    K.publish("project", "erc", [orphan, own], m => WaffleERCFindings.fromERC(m, {live:true}));
    assert.deepEqual(K.violations({source:"erc"}).map(v => v.severity), ["hint", "hint"]);
    assert.deepEqual(X.projected(host, board), [], "pending findings do not draw error badges on the board");
    WaffleERCLive.compiled(p, {...result, messages:[orphan, own]});
    const compiled = K.violations({source:"erc"});
    assert.ok(compiled.some(v => v.doc === board.id && v.severity === "warning"), "board-owned warning remains in Problems");
    assert.deepEqual(X.projected(host,board).map(b => [b.label,b.severity,b.problems[0].doc]), [["U1","warning",sheet.id]]);
  } finally { K.clear(); }
});

test("coarse PCB badges preserve member labels, rank real findings and repair an offscreen winner", () => {
  const P = WaffleProblemMarks, p = design(), [sheet, board] = p.documents;
  const other = {...sheet,id:"other",items:[sheet.items[1]]};
  sheet.items = sheet.items.filter(i => i.id !== "su2");
  p.documents.push(other);
  board.items[0].x = 8.25; board.items[1].x = 10.75;
  let renderer;
  const host = {project:() => p,docById:id => p.documents.find(d => d.id === id), addRenderer:fn => {renderer = fn;}};
  const warning = WaffleERCFindings.fromERC({class:"Warning",check:"boardMismatch",documentId:sheet.id,objectId:"su1",text:"One warning"});
  const error = WaffleERCFindings.fromERC({class:"Error",check:"boardMismatch",documentId:sheet.id,objectId:"su1",text:"One error"});
  const shared = {...WaffleERCFindings.fromERC({class:"Warning",check:"boardMismatch",documentId:other.id,objectId:"su2",text:"Shared warning"}),
    objects:[{doc:other.id,id:"su2"},{doc:sheet.id,id:"su1"}]};
  const rect = {left:25,top:30,width:1200,height:650};
  const canvas = {getBoundingClientRect:() => rect};
  const frame = (scale, offset = 0) => ({canvas,scale,width:rect.width,height:rect.height,worldToScreen:([x,y]) => [x*scale+offset,y*scale]});
  const center = (b, f) => f.worldToScreen(P.badgeDetail(b.at,f.scale,"pcb").at);
  const pick = (b, f) => {
    const [x,y] = center(b,f);
    return X.badgeAt(host,{docId:board.id,canvas,view:f},rect.left+x,rect.top+y);
  };
  const drawn = (overlay, f) => {
    const ink = [], counts = [];
    const ctx = new Proxy({stroke() {ink.push(this.strokeStyle);}, fillText(text) {counts.push(text);}},
      {get:(t,k) => t[k] ?? (() => {})});
    overlay(ctx,f);
    return {ink,counts};
  };
  K.clear();
  try {
    K.publish("project","erc",[warning,error,shared],v => v);
    X.attach(host);
    const list = X.projected(host,board), u1 = list.find(b => b.label === "U1"), u2 = list.find(b => b.label === "U2");
    assert.equal(list.length,2);
    assert.deepEqual(u1.problems,[warning,error,shared]);
    assert.deepEqual(u2.problems,[shared]);
    const {overlay} = renderer(board), fit = frame(10), coarse = drawn(overlay,fit);
    assert.equal(coarse.ink.length,5,"the two projected groups emit only one existing badge symbol in overview");
    assert.deepEqual(coarse.counts,[],"a multi-footprint cell needs no count text");
    const picked = pick(u1,fit);
    assert.equal(picked.label,"U1");
    assert.equal(pick(u1,fit),picked,"repeated hover on the same camera reuses the assembled findings");
    assert.deepEqual(picked.problems,[error,warning,shared],"the cross-probe opens the real winning-component error");
    assert.deepEqual(picked.entries.map(e => e.labels),[["U1"],["U1"],["U1","U2"]]);
    assert.equal(picked.count,3,"shared underlying findings are counted once");
    assert.equal(pick(u2,fit),null,"the collapsed badge was not painted and is not a hit target");
    const cut = frame(10,-center(u1,fit)[0]-4);
    const proxy = pick(u2,cut);
    assert.equal(proxy.label,"U2");
    assert.equal(proxy.problems[0],shared,"clicking the proxy still opens a finding about that component");
    assert.equal(proxy.count,3);
    assert.notEqual(pick(u1,fit),picked,"the detail lives only as long as the pane's latest camera plan");
    assert.equal(overlay.panDamage(cut,-20,0).length,2,"repair bounds include both badge centers");
    assert.deepEqual(overlay.panDamage(fit,1,0),[],"unchanged representatives use ordinary pan strips");
    const split = frame(20), close = frame(48);
    assert.equal(pick(u1,split),u1);
    assert.equal(pick(u2,split),u2,"a finer band splits the group at the same world origin");
    assert.equal(pick(u2,close),u2,"close inspection returns the original projected badge");
    assert.equal(drawn(overlay,close).ink.length,10,"both close badges use the existing artwork");
  } finally { K.clear(); }
});

test("problem markers: one size for sheet and board, grown with zoom and clamped on screen; hits track it", () => {
  const M = globalThis.WaffleProblemMarks;
  for (const kind of ["schematic", "pcb"]) {
    let last = 0;
    for (const scale of [.5, 2, 8, 16, 32, 64, 400]) {
      const z = M.size(scale, kind), h = M.size(scale, kind, "hint");
      assert.ok(z.screen >= M.MIN && z.screen <= M.MAX, kind + " " + scale + ": " + z.screen);
      assert.ok(z.screen >= last, "never shrinks when zooming in"); last = z.screen;
      assert.ok(Math.abs(z.r * scale - z.screen) < 1e-9, "world radius");
      assert.ok(h.screen < z.screen, "a hint is quieter than an error");
    }
    assert.equal(M.size(.5, kind).screen, M.MIN); assert.equal(M.size(400, kind).screen, M.MAX);
    assert.ok(M.size(30, kind).screen > M.MIN, kind + " markers grow before the maximum");
  }
  // A badge is hit where it is drawn, at every zoom, and not far beyond.
  for (const scale of [2, 20, 200]) {
    const view = {scale: () => scale, worldToScreen: p => [p[0] * scale, p[1] * scale]}, b = {at: [10, 10]}, c = M.badgeAt(b.at, scale, "schematic");
    assert.equal(M.badgeUnder({view}, [b], "schematic", c.x * scale + c.z.screen * .7, c.y * scale), b);
    assert.equal(M.badgeUnder({view}, [b], "schematic", c.x * scale + c.z.screen + 8, c.y * scale), null);
  }
  // Markers that would overlap on screen merge: the worst rank stands for the group, placed at the first.
  {
    const rows = [{id: "w", at: [0, 0], rank: 1}, {id: "e", at: [.3, 0], rank: 0}, {id: "e2", at: [.6, 0], rank: 0}, {id: "far", at: [5, 0], rank: 0}];
    const at = r => r.at, rank = r => r.rank;
    const zoomedOut = M.cluster(rows, at, 10, "pcb", rank);    // markers 7 px: 0.3 mm = 3 px apart
    assert.deepEqual(zoomedOut.map(c => [c.rep.id, c.members.length, c.at]), [["e", 3, [0, 0]], ["far", 1, [5, 0]]]);
    const zoomedIn = M.cluster(rows, at, 400, "pcb", rank);    // markers 20 px: 0.3 mm = 120 px apart
    assert.equal(zoomedIn.length, 4, "apart once zoomed in");
    assert.deepEqual(M.cluster(rows, at, 10, "pcb", rank).map(c => c.rep.id), zoomedOut.map(c => c.rep.id), "the same groups every frame");
  }
  // The shared painter preserves badge order, halo, severity and count.
  const texts = [], strokes = [], fills = [];
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === "fillText") return text => texts.push(text);
      if (k === "stroke") return () => strokes.push(t.strokeStyle);
      if (k === "fill") return () => fills.push(t.fillStyle);
      return k in t ? t[k] : () => {};
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  ctx.getTransform = null;
  M.paintBadges(ctx,{scale:10},[{at:[0,0],severity:"error",count:1},{at:[1,0],severity:"warning",count:3}],
    "pcb",{error:"red",warning:"amber",halo:"black"});
  assert.deepEqual(texts,["3"]);
  assert.deepEqual(strokes,["black","red","black","red","red","black","amber","black","amber","amber"]);
  assert.deepEqual(fills,["black","black","black","black","amber"]);
  const angle = Math.PI * 2 / 3, c = Math.cos(angle), s = Math.sin(angle);
  const camera = flipped => ({worldToScreen: ([x, y]) => [c * flipped * x - s * y, s * flipped * x + c * y]});
  assert.equal(M.mirrored({}, camera(1)), false, "rotation keeps count text unmirrored");
  assert.equal(M.mirrored({}, camera(-1)), true, "a flipped camera corrects count text at the same rotation");
});

// The editor's passes, with the design worker's code behind a copy of each message: the ERC reply has no compiled project.
async function live() {
  for (const m of ["schematic-wire", "schematic-worker", "live-schematic"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const G = globalThis, U = WaffleUndoStore, J = WaffleJournal, p = design(), asked = [];
  const old = Object.fromEntries(["document", "Worker", "WaffleNavHost", "WafflePrefs", "WafflePower", "WaffleDesignWorker"].map(k => [k, G[k]]));
  let revision = 1, opened = p;
  const now = [], framed = [], host = {project: () => opened, revision: () => revision, authoredRevision: () => revision, defs: () => null, doc: () => opened.documents[0], panes: () => [], info() {}, registerAction() {},
    on(name, f, o) { if (name === "change") (o?.frame ? framed : now).push(f); return () => {}; }};
  const until = async (is, n = 2000) => { while (!is() && n--) await new Promise(done => setTimeout(done, 1)); }, say = list => { for (const f of list) f({}); };
  Object.assign(G, {document: {hidden: false, addEventListener() {}, getElementById: () => null, querySelector: () => null}, Worker: function () {}, WaffleNavHost: host,
    WafflePrefs: {registerPage() {}, on() {}}, WafflePower: {visible: () => true, efficient: () => false, onChange: () => () => {}},
    WaffleDesignWorker: {run: async (_, operation, args) => {
      if (operation !== "schematic-live") throw Error("not here");
      if (!args.check) asked.push(revision);
      return JSON.parse(JSON.stringify(await WaffleSchematicWorker.run(operation, args, {project: opened, generation: revision, store: {documentIndex: id => opened.documents.findIndex(d => d.id === id)}})));
    }}});
  const conflicts = async () => {
    for (const id of ["erc", "cross"]) {
      WaffleFollow.plan(id, {now: true});
      for (let k = 0; k < 2000 && WaffleFollow.pending(id, p); k++) await new Promise(done => setTimeout(done, 1));
    }
    assert.ok(K.state("erc") && !K.state("erc").hierarchy);
    return K.violations({source: "cross"}).filter(v => v.check === "cross.pinMatrix").length;
  };
  const edit = (doc, item) => { J.record(p, {doc, items: [item]}); revision++; };
  try {
    U.reset(); J.touch(p); J.sync(p); WaffleFollow.reset(); K.clear(); WaffleFollowHost.attach(host); WaffleNavCommon.hostReady(host);
    const [sheet, board] = p.documents;
    assert.equal(await conflicts(), 1, "the schematic keeps the pins apart");
    sheet.items[3].text = "OUT1"; edit(sheet, sheet.items[3]);
    assert.equal(await conflicts(), 0, "the schematic joins them: ERC reports it there");
    assert.deepEqual(asked, [1, 2]);
    board.items[1].pinNets["1"] = "Z"; edit(board, board.items[1]);
    assert.equal(await conflicts(), 0);
    assert.deepEqual(asked, [1, 2], "with no conflict on the board, the compiled project is not asked for");
    passed++; console.log("ok - live, the pin matrix reads the compiled project from the design worker, when a board net needs it");

    // The comparison of one board fails: the others are listed as they are now, that one as it was, and the status says so.
    const second = {kind: "pcb", id: "b2", name: "Board 2", outline: [], items: [{...board.items[0], id: "q1", pinNets: {"1": "Q", "2": "", "3": ""}}]};
    const {planAsync} = WaffleECO, warn = console.warn, sync = () => K.violations({source: "cross"}).filter(v => v.check === "cross.sync").map(v => v.doc + " " + v.text);
    p.documents.push(second); J.record(p, {doc: second, items: second.items}); revision++;
    await conflicts();
    const before = sync(), of = (list, id) => list.filter(row => row.startsWith(id + " "));
    assert.ok(of(before, "b2").length && of(before, board.id).length);
    WaffleECO.planAsync = (project, o, ...rest) => o.board === "b2" ? Promise.reject(Error("cannot compare")) : planAsync(project, o, ...rest);
    console.warn = () => {};
    try { second.items[0].pinNets["1"] = "Q2"; edit(second, second.items[0]); board.items[0].pinNets["2"] = "X2"; edit(board, board.items[0]); await conflicts(); }
    finally { WaffleECO.planAsync = planAsync; console.warn = warn; }
    assert.deepEqual(of(sync(), "b2"), of(before, "b2"));
    assert.ok(of(sync(), board.id).some(row => row.includes("X2")), "the board that can be compared");
    assert.equal(K.status(), "Cross checks (Board 2): results out of date");
    passed++; console.log("ok - live, a board that cannot be compared leaves the findings of the others");

    // A throwing intent source in live mode surfaces as a cross-check fault rather than silently marking current.
    X.intentSource({id: "boom", run() { throw Error("live intent broke"); }});
    console.warn = () => {};
    try { second.items[0].pinNets["1"] = "Q3"; edit(second, second.items[0]); await conflicts(); }
    finally { X.intentSource({id: "boom", run: () => []}); console.warn = warn; }
    assert.equal(K.status(), "Cross checks unavailable");
    passed++; console.log("ok - live, a failing intent source marks cross checks unavailable");

    // An edit of what ERC does not read, while its check is under way: the answer counts.
    const {check} = WaffleLiveSchematic, answers = [];
    globalThis.WaffleLiveSchematic = {...WaffleLiveSchematic, check: (...a) => new Promise(done => answers.push(() => done(check(...a))))};
    sheet.items[3].text = "OUT2"; edit(sheet, sheet.items[3]); say(now); await until(() => answers.length); say(framed);
    board.items.push({kind: "track", id: "t9", layer: "Top", width: .2, net: "Z", points: [[0, 0], [5, 0]]}); edit(board, board.items.at(-1)); say(now); await until(() => false, 20); say(framed);
    answers.shift()(); await until(() => answers.length || !WaffleFollow.pending("erc", p));
    assert.deepEqual([answers.length, WaffleFollow.state("erc", p)], [0, "current"], "asked once");
    passed++; console.log("ok - live, ERC keeps its answer over a track");

    // Another project comes with a plain change. Its check answers before the frame, which leaves the answer listed.
    const other = design(); for (const d of other.documents) d.id += "-other";
    WaffleFollow.edit(); opened = other; revision++; J.touch(other); J.sync(other); WaffleFollow.resume(); say(now); await until(() => answers.length);
    answers.shift()(); await until(() => !WaffleFollow.pending("erc", other));
    const found = K.violations({source: "erc"}).map(v => v.doc);
    assert.ok(found.length && found.every(id => id.endsWith("-other")));
    say(framed);
    assert.deepEqual(K.violations({source: "erc"}).map(v => v.doc), found);
    passed++; console.log("ok - live, the findings of a project that was swapped in stay after its frame");
  } finally { WaffleFollow.reset(); K.clear(); U.reset(); Object.assign(G, old); }
}
require("../support/async-suite.cjs")(async () => { await live(); console.log(passed + " cross-domain tests passed"); });
