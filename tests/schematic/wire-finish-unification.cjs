"use strict";
// Issue #364: unified schematic wire finish (WaffleWireEdit.finish), orphan auto-junction
// pruning on delete & transforms, collinear interior wire vertices at bare crossings,
// and secondary edit/transform/drop/paste paths (numeric-fields, pcb-edit, pcb-list,
// smart-guides, sch-place, sch-author, commands-headless, library-panel, generic-parts).
const assert = require("node:assert/strict");
const {load, defsOf, wire, nl} = require("./support/helpers.cjs");

load([
  "model", "parts", "theme", "prefs", "sch-objects", "sch-harness", "hierarchy", "erc",
  "wire-edit", "sch-place", "edit-selection", "sch-author",
  "pcb-appearance", "pcb-edit", "pcb-list", "smart-guides",
  "legacy-command-contract", "commands-headless",
  "library-panel", "generic-definitions", "footprint-wizard", "generic-parts", "rules", "atrium-api", "proposal", "ai",
  "paste-plan", "sha256", "source-file", "sexpr", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "collab-crdt"
]);

const A = Waffle, WE = WaffleWireEdit, SA = WaffleSchAuthor, PE = WafflePCBEdit, PL = WafflePCBList;
const G = WaffleGuides, CH = WaffleCommandsHeadless, GP = WaffleGenericParts, SP = WaffleSchPlace;
const R_DEF = WaffleParts.catalogue.find(d => d.prefix === "R");
assert.ok(R_DEF, "built-in resistor def available");

function makeSheet(name = "S1", items = []) {
  const p = A.project(name, [R_DEF]);
  const sch = p.documents[0];
  sch.grid = 1.27;
  sch.items = items;
  return {p, sch, defs: defsOf(p)};
}

function rAt(p, x, y, angle = 0) {
  return A.instantiate(p, R_DEF, [x, y], angle);
}

// ============================================================================
// 1. Collinear interior wire vertices do NOT short bare crossings in
//    connectivity, hierarchy, ERC, autoJunctions, or hop-overs
// ============================================================================
{
  const wH = wire([0, 0], [5.08, 0], [10.16, 0]);
  const wV = wire([5.08, -5.08], [5.08, 0], [5.08, 5.08]); // both wires have collinear vertex at (5.08, 0)
  const lA = nl(0, 0, "NET_A"), lB = nl(5.08, -5.08, "NET_B");
  const {p, sch, defs} = makeSheet("CollinearCrossing", [wH, wV, lA, lB]);
  sch.hopOvers = true;

  // Connectivity keeps NET_A and NET_B separate.
  const conn = A.connectivity(sch, defs);
  assert.equal(conn.byWire.get(wH.id), "NET_A");
  assert.equal(conn.byWire.get(wV.id), "NET_B");
  assert.equal(conn.nets.some(n => n.conflict), false, "no short conflict at bare crossing with collinear vertices");

  // Hierarchy compile keeps NET_A and NET_B separate.
  const h = WaffleHierarchy.compile(p);
  const netNames = h.nets.map(n => n.name).sort();
  assert.ok(netNames.includes("NET_A") && netNames.includes("NET_B"), "hierarchy preserves both nets separately");
  assert.equal(h.nets.some(n => n.names && n.names.size > 1), false, "hierarchy does not short bare crossing");

  // ERC reports no multipleNames conflict.
  const erc = WaffleERC.run(p);
  assert.equal((erc.messages || erc).filter(f => f.check === "multipleNames").length, 0, "ERC does not short bare crossing with collinear vertices");

  // autoJunctions & prefs.junctions emit no dot at bare crossing.
  assert.equal(WE.autoJunctions(sch, [wH, wV], {force: true}).length, 0, "autoJunctions emits no dot at collinear bare crossing");
  assert.equal(WafflePrefs.junctions(sch, wH, {force: true}).length, 0, "WafflePrefs.junctions emits no dot at collinear bare crossing");

  // Hop-overs still detect the crossing across the collinear vertex.
  const hops = WaffleSchObjects.hops(sch, true);
  assert.ok(hops && hops.size === 1, "hop-over still renders at bare crossing with collinear vertex");

  // A pin or T-wire at the collinear vertex STILL connects cleanly; explicit junction joins both wires.
  const tap = wire([5.08, 0], [5.08, 10.16]); // ends at (5.08, 0) — real T-tap on wH!
  const {sch: schT, defs: defsT} = makeSheet("CollinearTap", [wire([0, 0], [5.08, 0], [10.16, 0]), tap, nl(0, 0, "BUS")]);
  assert.equal(A.connectivity(schT, defsT).byWire.get(tap.id), "BUS", "T-endpoint on collinear vertex still connects");
  assert.equal(WE.autoJunctions(schT, [tap], {force: true}).length, 1, "T-endpoint on collinear vertex still gets a junction dot");

  // Explicit junction joins both wires cleanly.
  sch.items.push({id: A.id(), kind: "junction", x: 5.08, y: 0});
  assert.equal(A.connectivity(sch, defs).byWire.get(wH.id), A.connectivity(sch, defs).byWire.get(wV.id), "explicit junction still joins crossing");

  // 180° foldback preserves its tip vertex in wireVertices.
  assert.equal(A.wireVertices([[0, 0], [5.08, 0], [0, 0]]).length, 3, "180° foldback keeps its reversal tip");
  assert.equal(A.wireVertices([[0, 0], [5.08, 0], [10.16, 0]]).length, 2, "straight pass-through vertex is elided");
  // Long-wire perpendicular deviation exceeding wireContactTolerance is preserved so connectivity and autoJunctions stay aligned.
  assert.equal(A.wireVertices([[0, 0], [300, 0.00014], [600, 0]]).length, 3, "long wire bent past contact tolerance keeps midpoint vertex");
  assert.equal(A.wireVertices([[0, 0], [300, 0], [600, 0]]).length, 2, "long straight wire elides exact collinear midpoint");

  // A wire stretch keeps no stop where a stationary wire only passes a collinear vertex across it.
  const run = wire([0, 0], [20.32, 0]), across = wire([10.16, -5.08], [10.16, 0], [10.16, 5.08]);
  assert.deepEqual(A.wireTaps([run, across], new Map(), run, new Set()), [], "wireTaps: a collinear vertex crossing is no contact");
  const tee = wire([10.16, -5.08], [10.16, 0]);
  assert.equal(A.wireTaps([run, tee], new Map(), run, new Set()).length, 1, "wireTaps: a T end still is");

  // MCP add_wire routes over a collinear vertex of another wire (no longer a connection) instead of refusing.
  const {p: pr, sch: sr} = makeSheet("AddWireOverCollinear", [wire([0, 0], [5.08, 0], [10.16, 0]), nl(0, 0, "NET_A")]);
  const over = SA.addWire(pr, {sheet: sr.id, from: {x: 5.08, y: -5.08}, to: {x: 5.08, y: 5.08}, net: "NET_B"});
  assert.equal(over.junctions.length, 0);
  assert.equal(A.connectivity(sr, defsOf(pr)).nets.some(n => n.conflict), false, "add_wire across a collinear vertex keeps both nets");
}

// ============================================================================
// 2. Orphaned auto-placed junction pruning on delete (sch-author & wireSnapshot+finish)
// ============================================================================
{
  // A wire ending on a bare crossing joins both wires through its junction; deleting it leaves two
  // wires that only cross, so the junction goes (Altium generates junctions only where a wire ends).
  const {p, sch, defs} = makeSheet("CrossPrune");
  const x = SA.addWire(p, {sheet: sch.id, points: [[0, 0], [10.16, 0]], allowJoin: true});
  const y = SA.addWire(p, {sheet: sch.id, points: [[5.08, -5.08], [5.08, 5.08]], allowJoin: true});
  const w = SA.addWire(p, {sheet: sch.id, points: [[10.16, 5.08], [7.62, 2.54], [5.08, 0]], allowJoin: true});
  assert.equal(w.junctions.length, 1, "the wire ending on the crossing gets its junction");
  const net = () => A.connectivity(sch, defs).byWire;
  assert.equal(net().get(x.id), net().get(y.id));
  SA.deleteItems(p, {document: sch.id, ids: [w.id]});
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 0, "the junction left on a bare crossing is pruned");
  assert.notEqual(net().get(x.id), net().get(y.id), "the crossing wires are separate again");
}
{
  const {p, sch, defs} = makeSheet("DeletePrune");
  const w1 = SA.addWire(p, {sheet: sch.id, points: [[0, 0], [10.16, 0]], allowJoin: true});
  const w2 = SA.addWire(p, {sheet: sch.id, points: [[5.08, 0], [5.08, 5.08]], allowJoin: true});
  assert.equal(w2.junctions.length, 1, "addWire creates auto-placed T-junction");
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 1);

  // Add a manual junction on the same bus that must NOT be pruned when w2 is deleted.
  const man = WE.place(sch, "junction", [2.54, 0], 0.2);
  assert.equal(man.changed, true);
  const [jManual] = man.apply();

  const del = SA.deleteItems(p, {document: sch.id, ids: [w2.id]});
  assert.deepEqual(del.removed.map(r => r.kind).sort(), ["junction", "wire"], "deleteItems reports the pruned junction it removed");
  assert.deepEqual(sch.items.filter(i => i.kind === "junction").map(j => j.id), [jManual.id],
    "sch-author.deleteItems prunes orphaned auto-junction while keeping manual junction");

  // Verify wireSnapshot + finish (editor deleteSelection path) prunes orphaned auto-junction on wire delete.
  const w3 = SA.addWire(p, {sheet: sch.id, points: [[7.62, 0], [7.62, 5.08]], allowJoin: true});
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 2);
  const w3Obj = sch.items.find(i => i.id === w3.id);
  const bp = WE.wireSnapshot(sch, defs, [w3Obj]);
  A.takeItems(sch, new Set([w3.id]));
  const pruned = WE.finish(sch, defs, [], {beforePolys: bp});
  assert.equal(pruned.length, 1, "deleteSelection finish path returns pruned auto-junction for undo touched");
  assert.deepEqual(sch.items.filter(i => i.kind === "junction").map(j => j.id), [jManual.id]);
}

// ============================================================================
// 3. Secondary edit/transform paths route through WaffleWireEdit.finish
// ============================================================================
// 3a. pcb-edit applyField (Set ids, x/y, angle, mirror, and sheetsymbol w/h includes symbol in touched)
{
  const {p, sch, defs} = makeSheet("PcbEditSplit");
  const w = wire([0, 0], [30.48, 0]);
  const r = rAt(p, 15.24, 10.16);
  const sym = WaffleSchObjects.make("sheetsymbol", [40, 10], {w: 15.24, h: 10.16, name: "U_Sub", entries: []});
  sch.items.push(w, r, sym);
  const touched = new Set();
  // Pass a Set (matching Properties inspector ctx.selection()) to verify s.size === 1 enables allowSplit.
  PE.applyField(sch, p, new Set([r.id]), "y", 0, defs, {touched});
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "pcb-edit applyField(Set, y) splits wire under 2-pin part");
  assert.ok(touched.has(w) && touched.size >= 3, "pcb-edit reports split wires in touched");
  const symTouched = new Set();
  PE.applyField(sch, p, new Set([sym.id]), "w", 20.32, defs, {touched: symTouched});
  assert.ok(symTouched.has(sym), "pcb-edit applyField(w) on sheetsymbol includes the symbol itself in touched");
}

// 3a2. WaffleWireEdit.finish allowSplit still splits when transformPart carried a pinTag on the part's pin
{
  const {p, sch, defs} = makeSheet("CarriedPinTagSplit");
  const w = wire([0, 0], [30.48, 0]);
  const r = rAt(p, 15.24, 0, 90); // vertical at x=15.24; rotating to 0 puts both pins on y=0 wire
  const [p1] = A.pins(r, R_DEF, "schematic").map(x => x.at);
  const tag = nl(p1[0], p1[1], "SIG_IN");
  sch.items.push(w, r, tag);
  const moved = A.transformPart(sch, r, R_DEF, {angle: 0}, undefined, {defs, avoidPinShorts: true});
  assert.ok(moved.includes(tag), "transformPart carried the lone pin netlabel");
  WE.finish(sch, defs, moved, {allowSplit: true});
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "carried pinTag does not suppress splitForPart");
}

// 3b. pcb-list apply (x/y, rotation, mirrored)
{
  const {p, sch, defs} = makeSheet("PcbListSplit");
  const w = wire([0, 0], [30.48, 0]);
  const r = rAt(p, 15.24, 10.16);
  sch.items.push(w, r);
  const touched = new Set();
  PL.apply(sch, defs, [r.id], "y", "0", {unit: "mm", touched});
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "pcb-list apply(y) splits wire under 2-pin part");
  assert.ok(touched.has(w) && touched.size >= 3, "pcb-list reports split wires in touched");
}

// 3c. smart-guides applyPlan (align resistor onto wire)
{
  const {p, sch, defs} = makeSheet("SmartGuidesSplit");
  const w = wire([0, 0], [30.48, 0]);
  const r = rAt(p, 15.24, 10.16);
  sch.items.push(w, r);
  const touched = new Set();
  G.applyPlan(sch, defs, {moves: [{id: r.id, dx: 0, dy: -10.16}]}, null, touched);
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "smart-guides applyPlan splits wire under 2-pin part");
  assert.ok(touched.has(w) && touched.size >= 3, "smart-guides reports split wires in touched");
}

// 3d. sch-place mirrorItems without `touched` argument still finishes stretched wires
{
  const {p, sch, defs} = makeSheet("MirrorNoTouched");
  const r = rAt(p, 10.16, 0);
  const [p1, p2] = A.pins(r, R_DEF, "schematic").map(x => x.at);
  const wPin = wire(p1.slice(), [p1[0] - 5.08, p1[1]]);
  // Place a vertical bus at p2.x so mirroring r across its centre stretches wPin across it or forms a T-join
  const wBus = wire([p1[0], -10.16], [p1[0], 10.16]);
  sch.items.push(r, wPin, wBus);
  // Create auto-junction where wPin meets wBus at p1, then mirror r so wPin moves off p1 without passing touched
  const jBefore = WE.autoJunctions(sch, [wPin], {force: true});
  assert.equal(jBefore.length, 1);
  // Shift pivot so wPin detaches its T-point along wBus
  SP.mirrorItems(sch, defs, new Set([r.id]), "y", [10.16, 5.08]); // no `touched` arg!
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 0,
    "sch-place.mirrorItems without touched still prunes orphaned auto-junction on stretched wire");
}
// 3d2. A mirror in the middle of a drag (split: false) leaves a wire the part passes over to the drop
{
  const {p, sch, defs} = makeSheet("MirrorMidDrag");
  const w = wire([0, 0], [30.48, 0]), r = rAt(p, 15.24, 0);
  sch.items.push(w, r);
  const pins = () => A.connectivity(sch, defs).byPin;
  SP.mirrorItems(sch, defs, new Set([r.id]), "x", undefined, new Set(), {split: false});
  assert.equal(sch.items.filter(i => i.kind === "wire").length, 1, "mid-drag mirror does not cut the wire");
  assert.equal(pins().get(r.id + "/1"), pins().get(r.id + "/2"));
  // A wire is cut only where a pin newly lands on it: mirroring in place over the wire the part
  // already sat on keeps the net whole; mirroring it onto another wire cuts that one.
  SP.mirrorItems(sch, defs, new Set([r.id]), "x");
  assert.equal(pins().get(r.id + "/1"), pins().get(r.id + "/2"), "a mirror in place over the wire it sat on does not cut it");
  const w2 = wire([0, 10.16], [30.48, 10.16]);
  sch.items.push(w2);
  SP.mirrorItems(sch, defs, new Set([r.id]), "y", [15.24, 5.08]);
  assert.equal(r.y, 10.16);
  assert.notEqual(pins().get(r.id + "/1"), pins().get(r.id + "/2"), "a mirror that lands the part across another wire cuts it");
}

// 3e. commands-headless edit_components & duplicate
{
  const {p, sch, defs} = makeSheet("HeadlessSplit");
  const w = wire([0, 0], [30.48, 0]);
  const r = rAt(p, 15.24, 10.16);
  sch.items.push(w, r);
  const pinNets = () => { const c = A.connectivity(sch, defs); return [c.byPin.get(r.id + "/1"), c.byPin.get(r.id + "/2")]; };
  // Headless transforms cut a wire only when asked (split_wire, as place_part) and say so.
  const kept = CH.run(p, "edit_components", {document_id: sch.id, changes: [{component_id: r.id, y: 0}]});
  assert.equal(kept.split_wire, undefined);
  assert.equal(new Set(pinNets()).size, 1, "edit_components leaves a wire under the part by default");
  for (const [cmd, args] of [["rotate", {ids: [r.id], angle: 180, split_wire: true}], ["mirror", {ids: [r.id], axis: "x", split_wire: true}],
    ["edit_components", {changes: [{component_id: r.id, angle: 0}], split_wire: true}]]) {
    const res = CH.run(p, cmd, {document_id: sch.id, ...args});
    assert.equal(res.split_wire, undefined, cmd + " in place over the wire it sat on does not cut it, even when asked");
    assert.equal(new Set(pinNets()).size, 1, cmd + " in place keeps the net whole");
  }
  CH.run(p, "edit_components", {document_id: sch.id, changes: [{component_id: r.id, y: 10.16}]});
  const cut = CH.run(p, "edit_components", {document_id: sch.id, changes: [{component_id: r.id, y: 0}], split_wire: true});
  assert.equal(cut.split_wire, true);
  const conn = A.connectivity(sch, defs);
  assert.notEqual(conn.byPin.get(r.id + "/1"), conn.byPin.get(r.id + "/2"), "edit_components with split_wire cuts the wire a part newly lands on");

  // duplicate a resistor onto a second wire
  const w2 = wire([0, 12.7], [30.48, 12.7]);
  sch.items.push(w2);
  const dup = CH.run(p, "duplicate", {document_id: sch.id, ids: [r.id], dx: 0, dy: 12.7});
  const r2Id = dup.items.find(x => x.ref)?.id;
  assert.ok(r2Id);
  const conn2 = A.connectivity(sch, defs);
  assert.notEqual(conn2.byPin.get(r2Id + "/1"), conn2.byPin.get(r2Id + "/2"), "commands-headless duplicate splits wire under 2-pin part");
}

// 3f. generic-parts place splits a wire under a 2-pin generic resistor only when asked (like sch-author placePart)
{
  const {p, sch} = makeSheet("GenericSplit");
  const w = wire([0, 0], [30.48, 0]);
  sch.items.push(w);
  const kept = GP.place(p, sch, [15.24, 10.16], {family: "resistor", value: "10k"});
  assert.equal(kept.wired, undefined);
  GP.place(p, sch, [15.24, 0], {family: "resistor", value: "10k"});
  assert.equal(sch.items.filter(i => i.kind === "wire").length, 1, "generic-parts.place leaves a wire under the part by default");
}
{
  const {p, sch} = makeSheet("GenericSplitAsked");
  const w = wire([0, 0], [30.48, 0]);
  sch.items.push(w);
  const {part} = GP.place(p, sch, [15.24, 0], {family: "resistor", value: "10k", splitWire: true});
  const conn = A.connectivity(sch, defsOf(p));
  assert.ok(conn.byPin.get(part.id + "/1") && conn.byPin.get(part.id + "/2"));
  assert.notEqual(conn.byPin.get(part.id + "/1"), conn.byPin.get(part.id + "/2"), "generic-parts.place splits wire under 2-pin resistor");
}

// 3g. Extension API transactions and AI proposals finish schematic transforms and removals
{
  const {p, sch, defs} = makeSheet("ApiTransform");
  const r = rAt(p, 15.24, 10.16), [p1] = A.pins(r, R_DEF, "schematic").map(x => x.at);
  const lead = wire(p1.slice(), [p1[0], 0]), bus = wire([0, 0], [30.48, 0]);
  sch.items.push(r, lead, bus);
  assert.equal(WE.autoJunctions(sch, [lead], {force: true}).length, 1);
  WaffleAPI.applyOps(p, [{op: "remove", id: lead.id}], sch.id);
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 0, "applyOps remove prunes the orphaned auto-junction");
  const lead2 = wire(p1.slice(), [p1[0], 0]);
  sch.items = sch.items.filter(i => i.kind !== "junction").concat(lead2);
  WaffleAPI.applyOps(p, [{op: "transform", id: r.id, set: {y: 5.08}}], sch.id);
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 1, "applyOps transform places the T-junction of the stretched lead");
  sch.items = sch.items.filter(i => i.kind !== "junction");
  const proposal = {format: "atrium-ai", version: 1, project: p.name, changes: [{id: r.id, document: sch.id, field: "y", before: r.y, after: 2.54}]};
  WaffleAI.apply({project: p, defs, edit: fn => fn()}, proposal);
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 1, "an AI proposal's transform finishes the stretched lead");
}

// ============================================================================
// 4. #382: an automatic junction is marked auto, so pruning finds it after a reload, a paste and a
//    collaboration round trip; a junction placed by hand or imported (no mark) stays. Placing and
//    pruning ask one rule.
// ============================================================================
{
  // A saved T with its auto junction, beside a manual junction on a bare crossing (tests/fixtures/format-2).
  const fs = require("node:fs"), path = require("node:path"), M = WaffleFormat2Model;
  const dir = path.join(__dirname, "../fixtures/format-2/auto-junctions"), read = f => new Uint8Array(fs.readFileSync(path.join(dir, f)));
  const {project: p, members} = M.manifest(M.parse(read("Auto Junctions.waffle")));
  for (const m of members) p.documents.push(M.document(M.parse(read(m.path)), {name: m.name}));
  A.validate(p);
  const sch = p.documents[0], id = n => "01900000-0000-7000-8000-0000000002" + n;
  for (const bad of ["yes", false, 1]) {
    const q = structuredClone(p); q.documents[0].items.find(i => i.id === id(12)).auto = bad;
    assert.throws(() => A.validate(q), undefined, "auto is true or absent, not " + JSON.stringify(bad));
  }
  assert.deepEqual(sch.items.filter(i => i.kind === "junction").map(j => [j.id, j.auto]), [[id(12), true], [id(14), undefined]]);
  SA.deleteItems(p, {document: sch.id, ids: [id(11)]});
  assert.deepEqual(sch.items.filter(i => i.kind === "junction").map(j => j.id), [id(14)],
    "after a reload, deleting the T wire prunes its auto junction and keeps the manual one");
  // The manual dot stays when a wire through it goes too: pruning removes automatic junctions only.
  SA.deleteItems(p, {document: sch.id, ids: [id(13)]});
  assert.deepEqual(sch.items.filter(i => i.kind === "junction").map(j => j.id), [id(14)], "a manual junction on an edited wire stays");
}
{
  const {p, sch, defs} = makeSheet("PastePrune");
  const h = SA.addWire(p, {sheet: sch.id, points: [[0, 0], [10.16, 0]], allowJoin: true});
  const v = SA.addWire(p, {sheet: sch.id, points: [[5.08, 0], [5.08, 5.08]], allowJoin: true});
  const dot = sch.items.find(i => i.kind === "junction");
  assert.equal(dot.auto, true, "an automatic junction is marked auto");
  assert.equal(WE.place(sch, "junction", [2.54, 0], .2).apply()[0].auto, undefined, "a junction placed by hand is not");
  // A collaboration record carries the mark to another replica.
  const R = WaffleCollabCRDT, a = R.create({replica: "a", project: makeSheet("Empty").p}), b = R.create({replica: "b", project: makeSheet("Empty").p});
  b.receive(JSON.parse(JSON.stringify(a.commit(JSON.parse(JSON.stringify(p))))));
  assert.equal(b.project().documents[0].items.find(i => i.id === dot.id)?.auto, true, "a collaboration record carries the auto mark");
  // A pasted copy of the T keeps the mark (the paste finishes as the editor's does), so deleting its stem
  // prunes the pasted junction.
  const clip = WaffleEditSelection.capture(sch, defs, new Set([h.id, v.id, dot.id]), false, null, p);
  const ids = WaffleEditSelection.prepare(p, sch, clip, defs).commit([20.32, 0]), pasted = new Set(ids);
  WafflePastePlan.finish(sch, {defs: () => defs}, ids);
  const copy = sch.items.find(i => pasted.has(i.id) && i.kind === "junction");
  assert.equal(copy?.auto, true, "a pasted auto junction with its wires stays auto");
  const stem = sch.items.find(i => pasted.has(i.id) && i.kind === "wire" && i.points[0][0] === i.points.at(-1)[0]);
  SA.deleteItems(p, {document: sch.id, ids: [stem.id]});
  assert.ok(!sch.items.includes(copy), "deleting the pasted T wire prunes the pasted junction");
  assert.ok(sch.items.includes(dot), "the original T keeps its junction");
  // A junction placed by hand on an automatic one replaces it with a manual one under a new id, in one
  // step and without a second dot.
  const [made, gone] = WE.place(sch, "junction", [5.08, 0], .2).apply();
  assert.deepEqual([gone === dot, sch.items.includes(dot), made.id !== dot.id, made.auto, sch.items.filter(i => i.kind === "junction" && A.same([i.x, i.y], [5.08, 0])).length], [true, false, true, undefined, 1]);
  SA.deleteItems(p, {document: sch.id, ids: [v.id]});
  assert.ok(sch.items.includes(made), "the manual junction stays when its T wire goes");
}
{
  // A junction the user's edit moved or pasted where the rule places none (a bare crossing) is their choice:
  // it becomes manual, so a later edit of a crossing wire does not prune it and split the net. One moved
  // or pasted with its wires, where the rule holds, stays automatic.
  const g = 2.54, ES = WaffleEditSelection;
  const sheet = () => {
    const s = makeSheet("Chosen", [wire([0, 0], [4 * g, 0]), wire([2 * g, 0], [2 * g, 2 * g]), wire([8 * g, 0], [12 * g, 0]), wire([10 * g, -2 * g], [10 * g, 2 * g])]);
    WE.finish(s.sch, s.defs, s.sch.items.slice(0, 2));
    const [bar, stem, H, V] = s.sch.items, dot = s.sch.items.find(i => i.kind === "junction");
    assert.equal(dot?.auto, true);
    return {...s, bar, stem, H, V, dot, joined: () => { const n = A.connectivity(s.sch, s.defs).wireGroup; return n.get(H.id) === n.get(V.id); }};
  };
  // The editor's move: snapshot, translate (with what is attached), finish.
  const move = (s, objects, dx, dy) => {
    const t = ES.translation(s.sch, s.defs, objects), before = WE.wireSnapshot(s.sch, s.defs, t.affected);
    t.apply(dx, dy); t.finish();
    return WE.finish(s.sch, s.defs, t.affected, {allowSplit: objects.length === 1, beforePolys: before});
  };
  const stretch = (s, w, points) => { const before = WE.wireSnapshot(s.sch, s.defs, [w]); w.points = points; WE.finish(s.sch, s.defs, [w], {beforePolys: before}); };
  const dotsAt = (s, p) => s.sch.items.filter(i => i.kind === "junction" && A.same([i.x, i.y], p));
  {
    const s = sheet();
    assert.equal(s.joined(), false, "the crossing is bare");
    const out = move(s, [s.dot], 8 * g, 0), [made] = dotsAt(s, [10 * g, 0]);
    assert.ok(out.includes(made) && out.includes(s.dot), "finish reports the junction it made and the one it replaced");
    assert.deepEqual([s.sch.items.includes(s.dot), made.id !== s.dot.id, made.auto, s.joined()], [false, true, undefined, true],
      "an automatic dot moved onto a bare crossing becomes a manual one under a new id and joins it");
    stretch(s, s.V, [[10 * g, -2 * g], [10 * g, 3 * g]]);
    assert.ok(s.sch.items.includes(made) && s.joined(), "stretching a crossing wire keeps the moved dot and the net");
  }
  {
    const s = sheet(), clip = ES.capture(s.sch, s.defs, new Set([s.dot.id]), false, null, s.p);
    const ids = ES.prepare(s.p, s.sch, clip, s.defs).commit([10 * g, 0]);
    WafflePastePlan.finish(s.sch, {defs: () => s.defs}, ids);
    const [copy] = dotsAt(s, [10 * g, 0]);
    assert.deepEqual([copy.auto, s.joined()], [undefined, true], "a dot pasted onto a bare crossing is manual");
    stretch(s, s.H, [[7 * g, 0], [12 * g, 0]]);
    assert.ok(s.sch.items.includes(copy) && s.joined(), "stretching a crossing wire keeps the pasted dot and the net");
    assert.equal(s.dot.auto, true, "the T's own dot is untouched");
  }
  // Moved or pasted where it joins nothing (a wire's end, a wire's interior, open space), an automatic dot is
  // removed as any dot that no longer marks a T: no stray dots, and no net changes.
  for (const [dx, dy, where] of [[10 * g, 0, "a wire end"], [7 * g, 0, "a wire's interior"], [0, -4 * g, "open space"]]) {
    const s = sheet(), nets = JSON.stringify([...A.connectivity(s.sch, s.defs).byWire.values()].sort());
    assert.ok(move(s, [s.dot], dx, dy).includes(s.dot));
    assert.deepEqual([s.sch.items.filter(i => i.kind === "junction").length, JSON.stringify([...A.connectivity(s.sch, s.defs).byWire.values()].sort())],
      [0, nets], "an automatic dot moved onto " + where + " is removed");
    const s2 = sheet(), clip = ES.capture(s2.sch, s2.defs, new Set([s2.dot.id]), false, null, s2.p);
    WafflePastePlan.finish(s2.sch, {defs: () => s2.defs}, ES.prepare(s2.p, s2.sch, clip, s2.defs).commit([2 * g + dx, dy]));
    assert.deepEqual(s2.sch.items.filter(i => i.kind === "junction"), [s2.dot], "an automatic dot pasted onto " + where + " is removed");
  }
  {
    // A crossing whose wires are joined elsewhere: the dot would join nothing new, so it goes too.
    const s = sheet(), loop = wire([12 * g, 0], [12 * g, 2 * g], [10 * g, 2 * g]);
    s.sch.items.push(loop); WE.finish(s.sch, s.defs, [loop]);
    assert.ok(s.joined());
    move(s, [s.dot], 8 * g, 0);
    assert.deepEqual([dotsAt(s, [10 * g, 0]).length, s.joined()], [0, true], "an automatic dot moved onto a crossing of one net is removed");
  }
  // Whether a dot joins is judged by connectivity groups, not net names: two unannotated parts give both
  // nets the generated name "Net-R?-1".
  {
    const s = sheet(), r1 = rAt(s.p, 40 * g, 40 * g), r2 = rAt(s.p, 60 * g, 40 * g);
    r1.ref = r2.ref = "R?";
    const [p1] = A.pins(r1, R_DEF, "schematic").map(q => q.at), [p2] = A.pins(r2, R_DEF, "schematic").map(q => q.at);
    s.H.points = [[8 * g, 0], [12 * g, 0], [12 * g, 30 * g], p1];
    s.V.points = [[10 * g, -2 * g], [10 * g, 2 * g], [70 * g, 2 * g], [70 * g, 30 * g], p2];
    s.sch.items.push(r1, r2);
    const n = A.connectivity(s.sch, s.defs).byWire;
    assert.deepEqual([n.get(s.H.id), n.get(s.V.id), s.joined()], ["Net-R?-1", "Net-R?-1", false]);
    move(s, [s.dot], 8 * g, 0);
    assert.deepEqual([dotsAt(s, [10 * g, 0]).map(j => j.auto), s.joined()], [[undefined], true], "a dot moved onto a crossing of two nets of one generated name joins them");
  }
  // Each moved dot is judged against the sheet without the other moved dots and without automatic dots, which
  // the same finish may remove: of dots joining the same wires the first is kept, and one is always kept.
  {
    const A_ = wire([0, 0], [20 * g, 0]), U = wire([2 * g, -5 * g], [2 * g, 5 * g], [6 * g, 5 * g], [6 * g, -5 * g]);
    const bar = wire([20 * g, 10 * g], [30 * g, 10 * g]), t1 = wire([22 * g, 10 * g], [22 * g, 13 * g]), t2 = wire([26 * g, 10 * g], [26 * g, 13 * g]);
    const s = makeSheet("TwoCrossings", [A_, U, bar, t1, t2]), auto = () => s.sch.items.filter(i => i.kind === "junction");
    WE.finish(s.sch, s.defs, [t1, t2]);
    assert.equal(auto().length, 2);
    move(s, auto(), -20 * g, -10 * g);
    const n = A.connectivity(s.sch, s.defs).wireGroup;
    assert.deepEqual([auto().map(j => [A.same([j.x, j.y], [2 * g, 0]), j.auto]), n.get(A_.id) === n.get(U.id)], [[[true, undefined]], true], "two dots onto two crossings of one pair: the first joins them");
  }
  {
    const A_ = wire([0, 0], [20 * g, 0]), W = wire([10 * g, 0], [10 * g, 6 * g], [16 * g, 6 * g], [16 * g, g]), T = wire([18 * g, 3 * g], [16 * g, 3 * g]);
    const s = makeSheet("PrunedLater", [A_, W, T]);
    WE.finish(s.sch, s.defs, [A_, W, T]);
    const j = dotsAt({sch: s.sch}, [16 * g, 3 * g])[0];
    move(s, [W, j], 0, -3 * g);
    const n = A.connectivity(s.sch, s.defs).wireGroup;
    assert.deepEqual([s.sch.items.filter(i => i.kind === "junction" && !i.auto).map(i => A.same([i.x, i.y], [16 * g, 0])), n.get(A_.id) === n.get(W.id)], [[true], true],
      "a moved dot is not judged against an automatic dot the same finish prunes");
  }
  // A junction bound to a record of an Altium source keeps its mark and stays, moved anywhere, as pruning leaves it.
  {
    const s = sheet(), bound = {id: A.id(), kind: "junction", x: 30 * g, y: 30 * g, schSource: {record: 9, role: "junction"}};
    s.sch.items.push(bound);
    move(s, [bound], -28 * g, -30 * g);
    move(s, [bound], 0, 20 * g);
    assert.deepEqual([s.sch.items.includes(bound), bound.auto], [true, undefined], "a source-bound junction moved onto a T and away stays manual");
  }
  // A wire inside an enabled compile mask is not in any net: a dot on its crossing with another wire joins nothing.
  {
    const s = sheet(), M = wire([10 * g, -g], [10 * g, g]);
    s.V.points = [[30 * g, 0], [30 * g, 2 * g]];
    s.sch.items.push(M, WaffleSchObjects.make("compilemask", [9 * g, -1.5 * g], {w: 2 * g, h: 3 * g}));
    assert.ok(WaffleSchObjects.maskedIds(s.sch, s.defs).has(M.id) && !WaffleSchObjects.maskedIds(s.sch, s.defs).has(s.H.id));
    move(s, [s.dot], 8 * g, 0);
    assert.deepEqual(dotsAt(s, [10 * g, 0]), [], "a dot moved onto a crossing with a masked wire is removed");
  }
  // 400 automatic dots moved at once onto the 400 bare crossings of a 20 x 20 grid: one connectivity run, and
  // the first dot joining each pair of groups is kept, 39 in all, joining the whole grid.
  {
    const K = 20, lines = [], tees = [];
    for (let k = 0; k < K; k++) lines.push(wire([0, k * 2 * g], [2 * K * g, k * 2 * g]), wire([(k * 2 + 1) * g, -g], [(k * 2 + 1) * g, 2 * K * g]));
    for (let r = 0; r < K; r++) {
      tees.push(wire([100 * g, (100 + r * 2) * g], [(100 + 2 * K) * g, (100 + r * 2) * g]));
      for (let c = 0; c < K; c++) tees.push(wire([(100 + c * 2 + 1) * g, (100 + r * 2) * g], [(100 + c * 2 + 1) * g, (101 + r * 2) * g]));
    }
    const s = makeSheet("Grid", [...lines, ...tees]);
    WE.finish(s.sch, s.defs, tees);
    const dots = s.sch.items.filter(i => i.kind === "junction"), run = A.connectivity;
    assert.equal(dots.length, K * K);
    const t = ES.translation(s.sch, s.defs, dots), before = WE.wireSnapshot(s.sch, s.defs, t.affected);
    t.apply(-100 * g, -100 * g); t.finish();
    let runs = 0;
    A.connectivity = (...args) => (runs++, run(...args));
    try { WE.finish(s.sch, s.defs, t.affected, {beforePolys: before}); } finally { A.connectivity = run; }
    const n = A.connectivity(s.sch, s.defs).wireGroup;
    assert.deepEqual([runs, s.sch.items.filter(i => i.kind === "junction").length, new Set(lines.map(w => n.get(w.id))).size], [1, 2 * K - 1, 1]);
  }
  // In collaboration a peer's concurrent edit may prune the automatic dot; the merge lets that delete win over
  // an edit, so the user's manual junction has its own id and survives it, in either order.
  {
    const R = WaffleCollabCRDT, clone = x => JSON.parse(JSON.stringify(x));
    const find = (q, id) => q.documents[0].items.find(i => i.id === id);
    const ops = {
      stemThrough(q, s) { const d = q.documents[0], w = find(q, s.stem.id), before = WE.wireSnapshot(d, s.defs, [w]); w.points = [[2 * g, -2 * g], [2 * g, 2 * g]]; WE.finish(d, s.defs, [w], {beforePolys: before}); },
      handDot(q) { WE.place(q.documents[0], "junction", [2 * g, 0], .1).apply(); },
      dotToCrossing(q, s) { const d = q.documents[0], t = ES.translation(d, s.defs, [find(q, s.dot.id)]), before = WE.wireSnapshot(d, s.defs, t.affected); t.apply(8 * g, 0); t.finish(); WE.finish(d, s.defs, t.affected, {allowSplit: true, beforePolys: before}); },
    };
    for (const [x, y, at] of [["stemThrough", "handDot", [2 * g, 0]], ["handDot", "stemThrough", [2 * g, 0]], ["stemThrough", "dotToCrossing", [10 * g, 0]], ["dotToCrossing", "stemThrough", [10 * g, 0]]]) {
      const s = sheet(), a = R.create({replica: "a", project: clone(s.p)}), b = R.create({replica: "b", project: clone(s.p)});
      const pa = clone(a.project()), pb = clone(b.project());
      ops[x](pa, s); ops[y](pb, s);
      const ca = clone(a.commit(pa)), cb = clone(b.commit(pb));
      a.receive(cb); b.receive(ca);
      for (const r of [a, b]) {
        const dots = r.project().documents[0].items.filter(i => i.kind === "junction" && A.same([i.x, i.y], at));
        assert.deepEqual(dots.map(j => j.auto), [undefined], x + " then " + y + ": the manual junction survives the merge");
      }
    }
  }
  {
    const s = sheet();
    move(s, [s.bar, s.stem, s.dot], 0, 4 * g);
    assert.deepEqual([s.dot.y, s.dot.auto], [4 * g, true], "a dot moved with its wires stays automatic");
    SA.deleteItems(s.p, {document: s.sch.id, ids: [s.stem.id]});
    assert.ok(!s.sch.items.includes(s.dot), "so deleting the moved T's stem prunes it");
  }
  {
    const s = sheet(), made = WE.place(s.sch, "junction", [9 * g, 0], .2).apply()[0];
    assert.equal(made.auto, undefined);
    move(s, [made], g, 0);
    A.takeItems(s.sch, new Set([s.dot.id]));
    assert.deepEqual([made.x, made.auto], [10 * g, undefined], "a manual dot moved onto a bare crossing stays manual");
    move(s, [made], -8 * g, 0);
    assert.deepEqual([A.same([made.x, made.y], [2 * g, 0]), made.auto], [true, true], "moved onto a T it becomes automatic");
  }
}
{
  // An edit dots only the junctions its wires take part in: a T elsewhere that has no dot (as imported)
  // gets none from a wire that only overlaps one of its arms.
  const g = 2.54, X = wire([0, 0], [2 * g, 0]), Y = wire([2 * g, -2 * g], [2 * g, 2 * g]), W = wire([g, 0], [4 * g, 0]);
  const {sch, defs} = makeSheet("OnlyTouched", [X, Y, W]);
  assert.deepEqual(WE.finish(sch, defs, [W]), [], "finishing W places no dot on the T of X and Y");
  assert.equal(WE.finish(sch, defs, [X]).length, 1, "finishing X does");
}
{
  // The rule's threshold: a dot stays only where three directions meet; each of these leaves two.
  for (const [name, wires, gone] of [
    ["T split into 3 wires, delete stem", [wire([0, 0], [5.08, 0]), wire([5.08, 0], [10.16, 0]), wire([5.08, 0], [5.08, 5.08])], 2],
    ["T with a bend at the dot, delete stem", [wire([0, 0], [5.08, 0], [5.08, -5.08]), wire([5.08, 0], [10.16, 0])], 1],
    ["end-to-end collinear wires and a stem, delete stem", [wire([0, 0], [5.08, 0]), wire([5.08, 0], [10.16, 0]), wire([5.08, 0], [5.08, 5.08])], 2]
  ]) {
    const {p, sch} = makeSheet("Threshold", wires);
    WE.autoJunctions(sch);
    assert.equal(sch.items.filter(i => i.kind === "junction").length, 1, name + ": the dot is placed");
    SA.deleteItems(p, {document: sch.id, ids: [wires[gone].id]});
    assert.equal(sch.items.filter(i => i.kind === "junction").length, 0, name + ": the dot goes");
  }
}
{
  // wireSnapshot records a junction's point and the wires that end there, so finish prunes along them.
  const w1 = wire([0, 0], [5.08, 0]), w2 = wire([5.08, 0], [5.08, 5.08]), w3 = wire([0, 2.54], [5.08, 2.54]), dot = {id: A.id(), kind: "junction", x: 5.08, y: 0};
  const {sch, defs} = makeSheet("Snap", [w1, w2, w3, dot]);
  assert.deepEqual(WE.wireSnapshot(sch, defs, [dot]), [[[5.08, 0], [5.08, 0]], w1.points, w2.points]);
}
{
  // Placing and pruning are one rule (needsJunction): a wire ending on a pin that a through-wire crosses
  // gets a dot; when the through-wire goes, the dot goes too, as the remaining wire would get none.
  const {p, sch, defs} = makeSheet("PinDot"), part = rAt(p, 20.32, 20.32), pin = A.pins(part, R_DEF, "schematic")[0].at;
  sch.items.push(part);
  const through = wire([pin[0], pin[1] - 5.08], [pin[0], pin[1] + 5.08]), lead = wire(pin, [pin[0] - 5.08, pin[1]]);
  sch.items.push(through, lead);
  WE.finish(sch, defs, [through, lead]);
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 1, "the lead ending on the through-wire gets a dot");
  SA.deleteItems(p, {document: sch.id, ids: [through.id]});
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 0, "with the through-wire gone the dot goes, as it would not be placed");
  WE.finish(sch, defs, [lead]);
  assert.equal(sch.items.filter(i => i.kind === "junction").length, 0, "and placement agrees");
}
{
  // Splitting a wire at a crossing where a power port, a port or an off-sheet connector already joins the
  // crossing wires adds no connection, so it is not refused as a bare crossing (#239).
  for (const kind of ["power", "port", "offsheet"]) {
    const a = wire([0, 0], [10.16, 0]), b = wire([5.08, -5.08], [5.08, 5.08]);
    const tag = {id: A.id(), kind, x: 5.08, y: 0, text: "VCC", ...(kind === "power" ? {style: "bar", direction: 0} : kind === "port" ? {io: "bidirectional"} : {})};
    const {sch, defs} = makeSheet("Split" + kind, [a, b, tag]);
    const nets = A.connectivity(sch, defs).byWire;
    assert.equal(nets.get(a.id), nets.get(b.id), kind + " at the crossing joins both wires");
    const plan = WE.place(sch, "split-wire", [5.08, 0], .1);
    assert.equal(plan.changed, true, kind + " on the crossing: the split is allowed (" + plan.message + ")");
  }
  // A part's pin on the crossing joins the wires too; the editor passes the library (editor.js).
  {
    const {p, sch, defs} = makeSheet("SplitPin"), part = rAt(p, 20.32, 20.32), at = A.pins(part, R_DEF, "schematic")[0].at;
    sch.items.push(part, wire([at[0] - 5.08, at[1]], [at[0] + 5.08, at[1]]), wire([at[0], at[1] - 5.08], [at[0], at[1] + 5.08]));
    const plan = WE.place(sch, "split-wire", at, .1, undefined, defs);
    assert.equal(plan.changed, true, "a pin on the crossing: the split is allowed (" + plan.message + ")");
  }
  const {sch} = makeSheet("SplitBare", [wire([0, 0], [10.16, 0]), wire([5.08, -5.08], [5.08, 5.08])]);
  assert.match(WE.place(sch, "split-wire", [5.08, 0], .1).message, /bare crossing/, "a bare crossing still refuses");
}

// ============================================================================
// 5. #239: a wire passing over a pin end, power port, port, off-sheet connector or sheet entry is joined to
//    it, and gets an automatic junction there (placed and pruned by the one rule). Nets never change.
// ============================================================================
{
  const g = 2.54, ES = WaffleEditSelection, SO = WaffleSchObjects;
  const nets = (sch, defs) => { const c = A.connectivity(sch, defs); return JSON.stringify([[...c.byPin].sort(), [...c.byWire].sort()]); };
  const dots = sch => sch.items.filter(i => i.kind === "junction");
  // A vertical wire through the point, and something whose terminal sits there.
  const cases = [
    ["a pin end", p => { const part = rAt(p, 20 * g, 20 * g), at = A.pins(part, R_DEF, "schematic")[0].at; return {items: [part], at}; }],
    ["a power port", () => ({items: [{id: A.id(), kind: "power", x: 10 * g, y: 10 * g, text: "VCC", style: "bar", direction: 0}], at: [10 * g, 10 * g]})],
    ["a port", () => ({items: [{id: A.id(), kind: "port", x: 10 * g, y: 10 * g, text: "IN", io: "input"}], at: [10 * g, 10 * g]})],
    ["an off-sheet connector", () => ({items: [{id: A.id(), kind: "offsheet", x: 10 * g, y: 10 * g, text: "OUT"}], at: [10 * g, 10 * g]})],
    ["a sheet entry", () => { const s = SO.make("sheetsymbol", [10 * g, 8 * g], {w: 6 * g, h: 6 * g, name: "Sub", entries: [{id: A.id(), name: "A", side: "left", offset: 2 * g, io: "input"}]}); return {items: [s], at: SO.entryPoint(s, s.entries[0])}; }]
  ];
  for (const [name, make] of cases) {
    const {p, sch, defs} = makeSheet("PassOver");
    const {items, at} = make(p);
    const w = wire([at[0], at[1] - 3 * g], [at[0], at[1] + 3 * g]);
    sch.items.push(...items, w);
    const before = nets(sch, defs);
    const [dot] = WE.finish(sch, defs, [w]);
    assert.deepEqual([dot?.kind, dot?.auto, !!dot && A.same([dot.x, dot.y], at)], ["junction", true, true], "a wire over " + name + " gets an automatic junction");
    assert.equal(nets(sch, defs), before, name + ": the dot changes no net");
    assert.deepEqual(WE.finish(sch, defs, [w]), [], name + ": finishing the wire again changes nothing");
    // The wire moved off the terminal: the dot goes, as it would not be placed.
    const snap = WE.wireSnapshot(sch, defs, [w]);
    w.points = w.points.map(([x, y]) => [x + g, y]);
    const moved = nets(sch, defs);
    WE.finish(sch, defs, [w], {beforePolys: snap});
    assert.deepEqual([dots(sch).length, nets(sch, defs)], [0, moved], name + ": moving the wire away prunes the dot and changes no net");
  }
  {
    // A net label names the wire under it: no dot.
    const w = wire([0, -3 * g], [0, 3 * g]), {sch, defs} = makeSheet("PassLabel", [{id: A.id(), kind: "netlabel", x: 0, y: 0, text: "N1"}, w]);
    assert.deepEqual(WE.finish(sch, defs, [w]), [], "a wire over a net label gets no dot");
  }
  {
    // A wire that ends on the pin gets no dot; the library is needed for pins (without it there is none).
    const {p, sch, defs} = makeSheet("PinEnd"), part = rAt(p, 20 * g, 20 * g), at = A.pins(part, R_DEF, "schematic")[0].at;
    const end = wire(at, [at[0] - 3 * g, at[1]]), over = wire([at[0], at[1] - 3 * g], [at[0], at[1] + 3 * g]);
    sch.items.push(part, end);
    assert.deepEqual(WE.finish(sch, defs, [end]), [], "a wire ending on a pin gets no dot");
    A.takeItems(sch, new Set([end.id])); sch.items.push(over);
    assert.deepEqual(WE.autoJunctions(sch, [over], {force: true}), [], "without the library a pin does not count");
    assert.equal(WE.autoJunctions(sch, [over], {force: true, defs}).length, 1, "with it, the wire over the pin gets its dot");
  }
  {
    // Moving parts (no wire) so that a pin lands on a wire's interior gives that pin its dot; nets as connectivity says.
    const {p, sch, defs} = makeSheet("PinMove"), a = rAt(p, 20 * g, 20 * g), b = rAt(p, 40 * g, 20 * g), at = A.pins(a, R_DEF, "schematic")[0].at;
    const w = wire([at[0] + 2 * g, at[1] - 3 * g], [at[0] + 2 * g, at[1] + 3 * g]);
    sch.items.push(a, b, w);
    const t = ES.translation(sch, defs, [a, b]), snap = WE.wireSnapshot(sch, defs, t.affected);
    t.apply(2 * g, 0); t.finish();
    const after = nets(sch, defs), out = WE.finish(sch, defs, t.affected, {beforePolys: snap});
    assert.deepEqual(out.filter(i => i.kind === "junction").map(j => [A.same([j.x, j.y], [at[0] + 2 * g, at[1]]), j.auto]), [[true, true]], "the moved pin on the wire gets a dot");
    assert.equal(nets(sch, defs), after, "and no net changes");
  }
  for (const [name, make] of cases.slice(0, 2)) {
    // A compile mask hides a terminal from connectivity: a wire over it is not joined to it and gets no dot.
    const {p, sch, defs} = makeSheet("PassMasked"), {items, at} = make(p);
    const w = wire([at[0], at[1] - 3 * g], [at[0], at[1] + 3 * g]);
    sch.items.push(...items, SO.make("compilemask", [at[0] - 7 * g, at[1] - 2 * g], {w: 14 * g, h: 4 * g}), w);
    assert.ok(items.every(i => SO.maskedIds(sch, defs).has(i.id)) && !SO.maskedIds(sch, defs).has(w.id));
    assert.deepEqual(WE.finish(sch, defs, [w]), [], "a wire over a masked " + name.replace(/^an? /, "") + " gets no dot");
  }
  {
    // Without the view's spatial query (MCP, channels, sheet sync) a finish reads the sheet's terminals once.
    const {p, sch, defs} = makeSheet("Count"), bar = wire([0, 0], [4 * g, 0]), stem = wire([2 * g, 0], [2 * g, 2 * g]);
    const parts = Array.from({length: 32}, (_, k) => rAt(p, (10 + 6 * (k % 8)) * g, (10 + 4 * Math.floor(k / 8)) * g));
    sch.items.push(...parts, bar, stem);
    WE.finish(sch, defs, [stem]);
    assert.equal(dots(sch).length, 1);
    const snap = WE.wireSnapshot(sch, defs, [stem]), read = A.terminalContacts;
    let calls = 0;
    A.terminalContacts = (...args) => (calls++, read(...args));
    try { stem.points = [[3 * g, 1 * g], [3 * g, 2 * g]]; WE.finish(sch, defs, [stem], {beforePolys: snap}); } finally { A.terminalContacts = read; }
    assert.deepEqual([dots(sch).length, calls], [0, parts.length], "one read of each part's terminals");
  }
}

console.log("PASS wire-finish-unification: collinear crossings, delete pruning, and all secondary schematic finish paths");
